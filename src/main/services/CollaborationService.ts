/**
 * Collaboration channel: lets the same-account Android App operate this
 * workstation through the backend.
 *
 * One outbound WebSocket to `/v1/workstation/collab` carries heartbeats,
 * incoming commands and outgoing execution summaries. Commands execute against
 * TaskService only after the local collaboration switches allow them; the
 * backend pre-checks the same switches, this is the enforcing side.
 *
 * Artifacts are lazy: image thumbnails upload proactively when a deliverable
 * appears, originals only when the App explicitly requests them. Upload paths
 * must belong to the task's artifact set (sessionArtifacts), never arbitrary
 * host paths.
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type {
  AppSettings,
  CollaborationSettings,
  ModelRef,
  Task,
  TimelineEvent,
  Workspace,
} from '../../shared/types.ts'
import { decodeModelValue, flattenOptions } from '../acp/modelControl.ts'
import {
  projectHistoryRows,
  projectSummaryRows,
  statusRow,
  isImagePath,
  fileName,
} from '../../shared/collabSummary.ts'
import { sessionArtifacts } from '../../shared/sessionArtifacts.ts'
import { JsonFile } from '../storage/JsonStore.ts'
import { BackendHttpError, type BackendClient } from './BackendClient.ts'

const HEARTBEAT_MS = 30_000
const RECONNECT_BASE_MS = 2_000
const RECONNECT_MAX_MS = 60_000
const THUMB_MAX_EDGE = 512
const UPLOAD_MAX_BYTES = 50 * 1024 * 1024

export interface CollabCredentials {
  /** Backend base including `/v1`. */
  base: string
}

export interface CollabTasks {
  listWorkspaces(): Workspace[]
  listTasks(): Task[]
  getTask(id: string): Task | undefined
  getTimeline(id: string): TimelineEvent[]
  createTask(input: {
    workspaceId: string | null
    title: string
    goal: string
    model: ModelRef | null
  }): Task
  startTask(id: string): Promise<Task>
  sendPrompt(id: string, text: string): Promise<Task>
  deleteTask(id: string): Promise<void>
  renameTask(id: string, title: string): Task
  pinTask(id: string, pinned: boolean): Task
  archiveTask(id: string): Task
  markTaskUnread(id: string): Task
  markTaskRead(id: string): Task
  listModelChoices(): Promise<Array<{ id: string; options: unknown[] }>>
  isModelAllowed(provider: string): boolean
}

export interface CollaborationDeps {
  /** Null when signed out; the service stays inert. */
  credentials: () => CollabCredentials | null
  /** Signed transport for artifact uploads. */
  client?: Pick<BackendClient, 'backendRequest'>
  /** Exchanges the signed session for a one-time WS ticket. */
  getWsTicket?: () => Promise<{ ticket: string; expiresAt?: string }>
  getSettings: () => AppSettings
  tasks: CollabTasks
  dataDir: string
  /** Electron nativeImage for thumbnails; injected to keep tests Electron-free. */
  makeThumbnail?: (data: Buffer) => Buffer | null
  /** Override the WebSocket constructor in tests. */
  socketFactory?: (url: string) => WebSocket
  onStateChange?: (connected: boolean) => void
}

interface CommandFrame {
  type: 'command'
  commandId: number
  kind: string
  payload: Record<string, unknown>
}

/**
 * WebSocket URL for the workstation collaboration channel. Credentials never
 * appear in the query string: the caller first exchanges the signed session for
 * a one-time `ohwst_` ticket, and the query carries only that ticket + deviceId.
 */
export function collabWsUrl(base: string, ticket: string, deviceId: string): string {
  const url = new URL(base)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/workstation/collab`
  url.search = ''
  url.searchParams.set('ticket', ticket)
  url.searchParams.set('deviceId', deviceId)
  return url.toString()
}

function taskBrief(task: Task): Record<string, unknown> {
  return {
    id: task.id,
    workspaceId: task.workspaceId,
    title: task.title,
    status: task.status,
    updatedAt: task.updatedAt,
    archivedAt: task.archivedAt ?? null,
    pinnedAt: task.pinnedAt ?? null,
    unread: task.unread === true,
    lastError: task.lastError ? task.lastError.slice(0, 200) : null,
  }
}

export class CollaborationService {
  private readonly deps: CollaborationDeps
  private readonly deviceFile: JsonFile<{ deviceId: string }>
  readonly deviceId: string
  private socket: WebSocket | null = null
  private connected = false
  private stopped = false
  private connecting = false
  private connectGeneration = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private attempts = 0
  private seq = 0
  private lastMeta = new Map<string, string>()
  private thumbSent = new Set<string>()
  private executing = new Set<number>()

  constructor(deps: CollaborationDeps) {
    this.deps = deps
    this.deviceFile = new JsonFile<{ deviceId: string }>(
      `${deps.dataDir}/collab-device.json`,
      { deviceId: '' },
    )
    const stored = this.deviceFile.read()
    this.deviceId = stored.deviceId || randomUUID()
    if (!stored.deviceId) {
      this.deviceFile.write({ deviceId: this.deviceId })
      this.deviceFile.flush()
    }
  }

  status(): { connected: boolean; deviceId: string } {
    return { connected: this.connected, deviceId: this.deviceId }
  }

  /** Idempotent: starts the connect loop when signed in. */
  start(): void {
    this.stopped = false
    this.ensureConnection()
  }

  stop(): void {
    this.stopped = true
    this.connecting = false
    this.connectGeneration += 1
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.reconnectTimer = null
    this.heartbeatTimer = null
    const socket = this.socket
    this.socket = null
    this.setConnected(false)
    try {
      socket?.close()
    } catch {
      /* already closed */
    }
  }

  /** Call after login/logout or collaboration switch changes. */
  refresh(): void {
    if (this.stopped) return
    if (!this.deps.credentials()) {
      this.stop()
      this.stopped = false
      return
    }
    if (this.socket && this.connected) {
      this.sendRegister()
      return
    }
    this.ensureConnection()
  }

  /** Wake from sleep: reconnect immediately instead of waiting out backoff. */
  wake(): void {
    if (this.stopped || !this.deps.credentials()) return
    if (!this.connected) {
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
      this.ensureConnection()
    }
  }

  private taskMetaKey(task: Task): string {
    return [
      task.status,
      task.title,
      task.pinnedAt ?? '',
      task.unread ? 1 : 0,
      task.archivedAt ?? '',
    ].join('|')
  }

  onTaskChanged(task: Task): void {
    if (!this.connected) return
    const key = this.taskMetaKey(task)
    if (this.lastMeta.get(task.id) === key) return
    this.lastMeta.set(task.id, key)
    this.sendSummary(task.id, [statusRow(task)])
  }

  onTimeline(taskId: string, events: TimelineEvent[]): void {
    if (!this.connected) return
    const rows = projectSummaryRows(taskId, events)
    if (rows.some((row) => row.kind === 'assistant' || row.kind === 'deliverables')) {
      const task = this.deps.tasks.getTask(taskId)
      if (task && !task.archivedAt) this.deps.tasks.markTaskUnread(taskId)
    }
    if (rows.length) this.sendSummary(taskId, rows)
    for (const event of events) {
      if (event.kind !== 'deliverables') continue
      for (const file of event.files) {
        if (isImagePath(file.path)) void this.uploadThumbnail(taskId, file.path)
      }
    }
  }

  // -- internals -------------------------------------------------------------

  private collaboration(): CollaborationSettings {
    return this.deps.getSettings().collaboration
  }

  private setConnected(value: boolean): void {
    if (this.connected === value) return
    this.connected = value
    this.deps.onStateChange?.(value)
  }

  private async fetchWsTicket(creds: CollabCredentials): Promise<string> {
    if (this.deps.getWsTicket) {
      const result = await this.deps.getWsTicket()
      if (!result?.ticket) throw new Error('服务器未返回 ws ticket')
      return result.ticket
    }
    if (this.deps.client) {
      const root = creds.base.replace(/\/+$/, '').replace(/\/v1$/, '')
      const result = await this.deps.client.backendRequest<{ ticket?: string }>(
        root,
        '/account/v1/ws-ticket',
        { method: 'POST' },
      )
      if (!result?.ticket) throw new Error('服务器未返回 ws ticket')
      return result.ticket
    }
    throw new Error('缺少 ws ticket 获取方式')
  }

  private ensureConnection(): void {
    if (this.stopped || this.socket || this.connecting) return
    const creds = this.deps.credentials()
    if (!creds) return
    this.connecting = true
    const generation = ++this.connectGeneration
    void this.fetchWsTicket(creds)
      .then((ticket) => {
        if (generation !== this.connectGeneration) return
        this.connecting = false
        if (this.stopped || this.socket) return
        this.openSocket(creds, ticket)
      })
      .catch((error: unknown) => {
        if (generation !== this.connectGeneration) return
        this.connecting = false
        console.error(
          '[collab] ws ticket failed',
          error instanceof Error ? error.message : String(error),
        )
        this.scheduleReconnect()
      })
  }

  private openSocket(creds: CollabCredentials, ticket: string): void {
    let socket: WebSocket
    try {
      const url = collabWsUrl(creds.base, ticket, this.deviceId)
      socket = this.deps.socketFactory ? this.deps.socketFactory(url) : new WebSocket(url)
    } catch {
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    socket.onopen = () => {
      this.attempts = 0
      this.setConnected(true)
      this.sendRegister()
      this.heartbeatTimer = setInterval(() => {
        this.send({ type: 'heartbeat', deviceId: this.deviceId })
      }, HEARTBEAT_MS)
      this.heartbeatTimer.unref?.()
    }
    socket.onmessage = (event: MessageEvent) => {
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(String(event.data)) as Record<string, unknown>
      } catch {
        return
      }
      if (frame.type === 'command') void this.executeCommand(frame as unknown as CommandFrame)
    }
    socket.onclose = () => this.handleDisconnect(socket)
    socket.onerror = () => {
      try {
        socket.close()
      } catch {
        /* noop */
      }
    }
  }

  private handleDisconnect(socket: WebSocket): void {
    if (this.socket !== socket) return
    this.socket = null
    this.setConnected(false)
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.attempts)
    this.attempts += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.ensureConnection()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private send(frame: Record<string, unknown>): void {
    const socket = this.socket
    if (!socket || socket.readyState !== 1) return
    try {
      socket.send(JSON.stringify(frame))
    } catch {
      /* closing */
    }
  }

  private sendRegister(): void {
    const flags = this.collaboration()
    this.send({
      type: 'register',
      deviceId: this.deviceId,
      name: this.deviceName(),
      collaboration: {
        enabled: flags.enabled,
        allowCreateSession: flags.allowCreateSession,
        allowDeleteSession: flags.allowDeleteSession,
        allowSendTask: flags.allowSendTask,
      },
    })
  }

  private deviceName(): string {
    try {
      const os = require('node:os') as typeof import('node:os')
      return os.hostname()
    } catch {
      return '工作站'
    }
  }

  private sendSummary(taskId: string, rows: unknown[]): void {
    this.seq += 1
    this.send({ type: 'summary', deviceId: this.deviceId, taskId, seq: this.seq, rows })
  }

  private stateSnapshot(): Record<string, unknown> {
    const workspaces = this.deps.tasks
      .listWorkspaces()
      .filter((workspace) => !workspace.archivedAt)
      .map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        icon: workspace.icon,
        color: workspace.color,
        paths: workspace.paths ?? [workspace.path],
      }))
    const tasks = this.deps.tasks
      .listTasks()
      .filter((task) => !task.archivedAt)
      .map(taskBrief)
    return { workspaces, tasks }
  }

  private async executeCommand(frame: CommandFrame): Promise<void> {
    if (this.executing.has(frame.commandId)) return
    this.executing.add(frame.commandId)
    try {
      const result = await this.runCommand(frame.kind, frame.payload ?? {})
      this.send({
        type: 'command_result',
        deviceId: this.deviceId,
        commandId: frame.commandId,
        ok: true,
        result,
      })
    } catch (error) {
      this.send({
        type: 'command_result',
        deviceId: this.deviceId,
        commandId: frame.commandId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.executing.delete(frame.commandId)
    }
  }

  private assertAllowed(kind: string): void {
    const flags = this.collaboration()
    if (!flags.enabled) throw new Error('工作站未开启协作')
    if (kind === 'create_session' && !flags.allowCreateSession) throw new Error('工作站未允许新建会话')
    if (kind === 'delete_session' && !flags.allowDeleteSession) throw new Error('工作站未允许删除会话')
    if (kind === 'send_message' && !flags.allowSendTask) throw new Error('工作站未允许发送新任务')
    if (
      (kind === 'rename_session' || kind === 'pin_session' || kind === 'archive_session' || kind === 'mark_read') &&
      !flags.allowDeleteSession
    ) {
      throw new Error('工作站未允许管理会话')
    }
  }

  private async listVisibleModels(): Promise<
    Array<{ value: string; label: string; group?: string; groupLabel?: string }>
  > {
    const options = await this.deps.tasks.listModelChoices()
    const model = options.find((option) => option.id === 'model')
    if (!model) return []
    const settings = this.deps.getSettings()
    const hidden = new Set<string>()
    for (const provider of settings.providers ?? []) {
      for (const [name, pref] of Object.entries(provider.modelPrefs ?? {})) {
        if ((pref as { visible?: boolean } | undefined)?.visible === false) {
          hidden.add(JSON.stringify([provider.id, name]))
        }
      }
    }
    return flattenOptions(model.options as Parameters<typeof flattenOptions>[0])
      .filter((row) => !hidden.has(row.value))
      .map((row) => ({
        value: row.value,
        label: row.label,
        ...(row.group ? { group: row.group } : {}),
        ...(row.groupLabel ? { groupLabel: row.groupLabel } : {}),
      }))
  }

  private async runCommand(kind: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.assertAllowed(kind)
    const tasks = this.deps.tasks
    if (kind === 'list_state') {
      return { state: this.stateSnapshot() }
    }
    if (kind === 'session_history') {
      const taskId = String(payload.taskId ?? '')
      if (!taskId) throw new Error('taskId 不能为空')
      // Only known tasks may be read: never resolve a timeline path for an
      // arbitrary taskId supplied by the remote side.
      const task = tasks.getTask(taskId)
      if (!task) throw new Error(`会话不存在: ${taskId}`)
      return { taskId, rows: projectHistoryRows(taskId, tasks.getTimeline(taskId)) }
    }
    if (kind === 'create_session') {
      const goal = String(payload.goal ?? '').trim()
      if (!goal) throw new Error('任务目标不能为空')
      const workspaceId = String(payload.workspaceId ?? '') || null
      const title = String(payload.title ?? '').trim() || goal.slice(0, 50)
      const modelValue = String(payload.model ?? '').trim()
      let model: ModelRef | null = null
      if (modelValue) {
        let decoded: ModelRef
        try {
          decoded = decodeModelValue(modelValue)
        } catch {
          throw new Error('模型选项无效')
        }
        if (!decoded.provider || !decoded.model || !tasks.isModelAllowed(decoded.provider)) {
          throw new Error('模型不可用')
        }
        model = decoded
      }
      const task = tasks.createTask({ workspaceId, title, goal, model })
      const started = await tasks.startTask(task.id)
      return { task: taskBrief(started) }
    }
    if (kind === 'send_message') {
      const taskId = String(payload.taskId ?? '')
      const text = String(payload.text ?? '').trim()
      if (!taskId || !text) throw new Error('taskId/text 不能为空')
      // A never-dispatched task is still queued; sendPrompt refuses those, so
      // boot it first — the App messaging a fresh session is a normal flow.
      const existing = tasks.getTask(taskId)
      if (existing && existing.status === 'queued') await tasks.startTask(taskId)
      const task = await tasks.sendPrompt(taskId, text)
      return { task: taskBrief(task) }
    }
    if (kind === 'delete_session') {
      const taskId = String(payload.taskId ?? '')
      if (!taskId) throw new Error('taskId 不能为空')
      await tasks.deleteTask(taskId)
      this.lastMeta.delete(taskId)
      return { deleted: taskId }
    }
    if (kind === 'rename_session') {
      const taskId = String(payload.taskId ?? '')
      const title = String(payload.title ?? '').trim()
      if (!taskId || !title) throw new Error('taskId/title 不能为空')
      const task = tasks.renameTask(taskId, title)
      return { task: taskBrief(task) }
    }
    if (kind === 'pin_session') {
      const taskId = String(payload.taskId ?? '')
      if (!taskId) throw new Error('taskId 不能为空')
      const task = tasks.pinTask(taskId, Boolean(payload.pinned))
      return { task: taskBrief(task) }
    }
    if (kind === 'archive_session') {
      const taskId = String(payload.taskId ?? '')
      if (!taskId) throw new Error('taskId 不能为空')
      const task = tasks.archiveTask(taskId)
      return { task: taskBrief(task) }
    }
    if (kind === 'mark_read') {
      const taskId = String(payload.taskId ?? '')
      if (!taskId) throw new Error('taskId 不能为空')
      const task = tasks.markTaskRead(taskId)
      return { task: taskBrief(task) }
    }
    if (kind === 'list_models') {
      return { models: await this.listVisibleModels() }
    }
    if (kind === 'artifact_request') {
      const taskId = String(payload.taskId ?? '')
      const path = String(payload.path ?? '')
      const kindArg = String(payload.kind ?? 'original')
      if (!taskId || !path) throw new Error('taskId/path 不能为空')
      if (kindArg === 'thumbnail') {
        await this.uploadThumbnail(taskId, path, true)
      } else {
        await this.uploadOriginal(taskId, path)
      }
      return { requested: { taskId, path, kind: kindArg } }
    }
    throw new Error(`未知指令: ${kind}`)
  }

  /** The path must be a known artifact of this task; never arbitrary host files. */
  private assertArtifactPath(taskId: string, path: string): Task {
    const task = this.deps.tasks.getTask(taskId)
    if (!task) throw new Error(`会话不存在: ${taskId}`)
    const artifacts = sessionArtifacts(this.deps.tasks.getTimeline(taskId), task.cwd)
    const normalized = path.replaceAll('\\', '/')
    const known = artifacts.files.some(
      (file) => file.path.replaceAll('\\', '/') === normalized,
    )
    if (!known) throw new Error('路径不在该会话的产物清单内')
    return task
  }

  private async uploadOriginal(taskId: string, path: string): Promise<void> {
    this.assertArtifactPath(taskId, path)
    const data = await readFile(path)
    if (data.byteLength > UPLOAD_MAX_BYTES) throw new Error('产物超过 50MB 上限')
    await this.upload(taskId, path, 'original', fileName(path), data)
  }

  private async uploadThumbnail(taskId: string, path: string, force = false): Promise<void> {
    const key = `${taskId}:${path}`
    if (!force && this.thumbSent.has(key)) return
    try {
      this.assertArtifactPath(taskId, path)
      const data = await readFile(path)
      const thumb = this.deps.makeThumbnail?.(data) ?? null
      if (!thumb) return
      const name = fileName(path).replace(/\.[^.]+$/, '') + '.thumb.jpg'
      await this.upload(taskId, path, 'thumbnail', name, thumb, 'image/jpeg')
      this.thumbSent.add(key)
    } catch (error) {
      console.error(
        `[collab] thumbnail upload failed (task ${taskId})`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private async upload(
    taskId: string,
    path: string,
    kind: 'original' | 'thumbnail',
    name: string,
    data: Buffer,
    mime?: string,
  ): Promise<void> {
    const creds = this.deps.credentials()
    if (!creds) throw new Error('未登录')
    const form = new FormData()
    const bytes = new Uint8Array(data.byteLength)
    bytes.set(data)
    form.append('file', new Blob([bytes], { type: mime ?? 'application/octet-stream' }), name)
    form.append('deviceId', this.deviceId)
    form.append('taskId', taskId)
    form.append('path', path)
    form.append('kind', kind)
    form.append('name', name)
    if (!this.deps.client) throw new Error('缺少后端传输，无法上传产物')
    try {
      await this.deps.client.backendRequest(creds.base, '/workstation/collab/artifacts', {
        method: 'POST',
        body: form,
        timeoutMs: 60_000,
      })
    } catch (error) {
      if (error instanceof BackendHttpError) {
        throw new Error(`产物上传失败 (${error.status}) ${error.detail.slice(0, 200)}`)
      }
      throw error
    }
  }
}

/** Default thumbnail renderer using Electron nativeImage (main process only). */
export function electronThumbnail(data: Buffer): Buffer | null {
  try {
    const { nativeImage } = require('electron') as typeof import('electron')
    const image = nativeImage.createFromBuffer(data)
    if (image.isEmpty()) return null
    const size = image.getSize()
    const scale = Math.min(1, THUMB_MAX_EDGE / Math.max(size.width, size.height))
    const resized =
      scale < 1
        ? image.resize({
            width: Math.max(1, Math.round(size.width * scale)),
            height: Math.max(1, Math.round(size.height * scale)),
          })
        : image
    return resized.toJPEG(80)
  } catch {
    return null
  }
}

