/**
 * Drives the macOS Computer Use helper that ships inside the dsh installation.
 *
 * The helper (`DSH Computer Use.app/Contents/MacOS/dsh-cua-native`, signed by
 * the dsh distributor) speaks newline-delimited JSON over stdio. Its stdio
 * entry is a diagnostic proxy: each spawned proxy connects to one shared
 * daemon keyed by the executable hash, and the daemon exits after the last
 * client disconnects. That maps cleanly onto this workstation: one helper
 * connection per task, torn down when the task's bridge token is revoked.
 *
 * This module owns no policy: it turns a task id into a helper client and keeps
 * the observation cache (element bounds, window frames, application names) the
 * tool layer uses for coordinate conversion and on-screen cursor markers.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DSH_ENTRY } from '../acp/DshLauncher.ts'

/** Error carrying the helper's stable machine-readable code (e.g. FOREGROUND_REQUIRED). */
export class ComputerError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'ComputerError'
    this.code = code
  }
}

const HELPER_DIR = 'dsh-experimental-cua-macos'
const APP_NAME = 'DSH Computer Use.app'

/**
 * Absolute path of the helper executable inside the dsh install scope, or the
 * reason it cannot be used (non-macOS host, missing package, missing receipt).
 */
export function resolveCuaHelper(): { executable: string } | { reason: string } {
  if (process.platform !== 'darwin') return { reason: '当前系统不支持电脑控制（仅 macOS 可用）' }
  const arch = process.arch === 'x64' ? 'darwin-x64' : 'darwin-arm64'
  const scopeDir = dirname(dirname(dirname(DSH_ENTRY)))
  const root = join(scopeDir, HELPER_DIR, 'native', 'bin', arch)
  try {
    const receipt = JSON.parse(readFileSync(join(root, 'current.json'), 'utf8')) as { bundle?: unknown }
    if (typeof receipt.bundle !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.bundle)) {
      return { reason: '电脑控制组件清单无效（current.json）' }
    }
    const executable = join(root, receipt.bundle, APP_NAME, 'Contents', 'MacOS', 'dsh-cua-native')
    if (!existsSync(executable)) return { reason: `电脑控制组件缺失: ${executable}` }
    return { executable }
  } catch (error) {
    return { reason: `未找到电脑控制组件（${error instanceof Error ? error.message : String(error)}）` }
  }
}

/** One helper connection: single in-flight request, per-request timeout with cancel. */
export class ComputerClient {
  private readonly child: ChildProcess
  private buffer = ''
  private pending: {
    id: string
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
  } | null = null
  private closed = false
  private stderr = ''

  constructor(executable: string) {
    this.child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stdout?.setEncoding('utf8')
    this.child.stdout?.on('data', (chunk: string) => this.onData(chunk))
    this.child.stderr?.setEncoding('utf8')
    this.child.stderr?.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4000)
    })
    this.child.on('exit', (code, signal) => {
      this.fail(new ComputerError('NATIVE_EXITED', `电脑控制组件已退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）${this.stderr ? `: ${this.stderr.slice(-500)}` : ''}`))
    })
    this.child.on('error', (error) => {
      this.fail(new ComputerError('NATIVE_STARTUP', `无法启动电脑控制组件: ${error.message}`))
    })
  }

  get disposed(): boolean {
    return this.closed
  }

  /** Send one operation. `timeoutMs` bounds how long the caller waits. */
  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new ComputerError('NATIVE_CLOSED', '电脑控制连接已关闭'))
    }
    if (this.pending) {
      return Promise.reject(new ComputerError('NATIVE_BUSY', '上一条电脑控制指令尚未完成，请等待后再试'))
    }
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.id !== id) return
        this.pending = null
        // Ask the helper to stop; the connection survives a cancelled request.
        try {
          this.child.stdin?.write(`${JSON.stringify({ type: 'cancel', id })}\n`)
        } catch { /* the exit handler reports a dead connection */ }
        reject(new ComputerError('NATIVE_TIMEOUT', `操作超过 ${Math.round(timeoutMs / 1000)} 秒未响应`))
      }, timeoutMs)
      this.pending = { id, resolve, reject, timer }
      try {
        this.child.stdin?.write(`${JSON.stringify({ id, method, params })}\n`)
      } catch (error) {
        clearTimeout(timer)
        this.pending = null
        reject(new ComputerError('NATIVE_IO', `写入电脑控制指令失败: ${error instanceof Error ? error.message : String(error)}`))
      }
    })
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    for (;;) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) break
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      let frame: { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } }
      try {
        frame = JSON.parse(line) as typeof frame
      } catch {
        continue
      }
      const pending = this.pending
      if (!pending || frame.id !== pending.id) continue
      this.pending = null
      clearTimeout(pending.timer)
      if (frame.error) {
        const code = typeof frame.error.code === 'string' ? frame.error.code : 'NATIVE_ERROR'
        const message = typeof frame.error.message === 'string' ? frame.error.message : '电脑控制组件返回错误'
        pending.reject(new ComputerError(code, message))
      } else {
        pending.resolve(frame.result ?? {})
      }
    }
  }

  private fail(error: ComputerError): void {
    if (this.closed) return
    this.closed = true
    const pending = this.pending
    this.pending = null
    if (pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    try {
      this.child.stdin?.end()
    } catch { /* already gone */ }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    const pending = this.pending
    this.pending = null
    if (pending) {
      clearTimeout(pending.timer)
      pending.reject(new ComputerError('NATIVE_CLOSED', '电脑控制连接已关闭'))
    }
    try {
      this.child.stdin?.end()
    } catch { /* already gone */ }
    // The proxy exits on stdin EOF; kill it if it lingers.
    const child = this.child
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill()
      } catch { /* already gone */ }
    }, 2000)
    timer.unref?.()
  }
}

// ---------------------------------------------------------------------------
// Geometry (pure; unit-tested)
// ---------------------------------------------------------------------------

export interface ScreenBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowFrame {
  /** Global screen points (top-left origin, same space as AX element bounds). */
  bounds: ScreenBounds
  /** Pixel dimensions of the latest image delivered to the model for this window. */
  image?: { width: number; height: number }
}

export interface Point { x: number; y: number }

const SCREENSHOT_REQUIRED = 'SCREENSHOT_REQUIRED: 该窗口尚未截图，绝对像素坐标需要先调用 screenshot'
const STALE_FRAME = 'STALE_SNAPSHOT: 该窗口还没有观察记录，请先调用 get_state 或 screenshot'

/**
 * Convert a model coordinate (screenshot pixels, or integer thousandths when
 * `relative`) into native window-local points.
 */
export function toLocalPoint(frame: WindowFrame, target: { x: number; y: number; relative?: boolean }): Point {
  const { width, height } = frame.bounds
  if (width <= 0 || height <= 0) throw new ComputerError('STALE_SNAPSHOT', STALE_FRAME)
  const clamp = (value: number, extent: number): number => Math.min(Math.max(0, value), Math.max(0, extent - 1))
  if (target.relative === true) {
    return {
      x: clamp((target.x / 1000) * width, width),
      y: clamp((target.y / 1000) * height, height),
    }
  }
  const image = frame.image
  if (!image) throw new ComputerError('SCREENSHOT_REQUIRED', SCREENSHOT_REQUIRED)
  if (target.x < 0 || target.y < 0 || target.x >= image.width || target.y >= image.height) {
    throw new ComputerError('INVALID_ARGUMENT', `坐标超出最近一次截图（${image.width}x${image.height}）`)
  }
  return {
    x: Math.min((target.x * width) / image.width, Math.max(0, width - 1)),
    y: Math.min((target.y * height) / image.height, Math.max(0, height - 1)),
  }
}

/** Window-local point → global screen point (where the cursor marker is drawn). */
export function toGlobalPoint(frame: WindowFrame, local: Point): Point {
  return { x: frame.bounds.x + local.x, y: frame.bounds.y + local.y }
}

/** Center of an AX element `[x, y, width, height]` global bounds, in screen points. */
export function elementCenter(bounds: readonly number[] | null | undefined): Point | null {
  if (!bounds || bounds.length < 4) return null
  const [x, y, width, height] = bounds
  if (![x, y, width, height].every((value) => typeof value === 'number' && Number.isFinite(value))) return null
  return { x: x + width / 2, y: y + height / 2 }
}

// ---------------------------------------------------------------------------
// Per-task observation cache
// ---------------------------------------------------------------------------

export interface SnapshotElement {
  bounds: number[] | null
  role: string
  title: string | null
}

export interface SnapshotRecord {
  snapshotId: string
  appHandle: string
  windowId: number | null
  elements: Map<string, SnapshotElement>
}

const MAX_SNAPSHOTS = 4

export interface AppRecord {
  name: string
  bundleId?: string
  pid?: number
}

/** Cache one task accumulates while its model drives the desktop. */
export class TaskObservation {
  snapshots: SnapshotRecord[] = []
  readonly previews = new Map<string, Buffer>()
  readonly inputWindows = new Map<string, number>()
  readonly frames = new Map<number, WindowFrame>()
  readonly apps = new Map<string, AppRecord>()

  rememberSnapshot(record: SnapshotRecord): void {
    this.snapshots = [record, ...this.snapshots.filter((entry) => entry.snapshotId !== record.snapshotId)].slice(0, MAX_SNAPSHOTS)
  }

  snapshot(snapshotId: string): SnapshotRecord | null {
    return this.snapshots.find((entry) => entry.snapshotId === snapshotId) ?? null
  }

  latestSnapshot(): SnapshotRecord | null {
    return this.snapshots[0] ?? null
  }

  frame(windowId: number): WindowFrame | null {
    return this.frames.get(windowId) ?? null
  }

  rememberWindows(windows: unknown): void {
    if (!Array.isArray(windows)) return
    for (const raw of windows) {
      if (!raw || typeof raw !== 'object') continue
      const row = raw as { windowId?: unknown; bounds?: unknown }
      if (typeof row.windowId !== 'number') continue
      const bounds = row.bounds as ScreenBounds | undefined
      if (!bounds || typeof bounds.width !== 'number' || typeof bounds.height !== 'number') continue
      const previous = this.frames.get(row.windowId)
      if (previous && previous.bounds.width === bounds.width && previous.bounds.height === bounds.height) {
        previous.bounds = { ...bounds }
        continue
      }
      // Geometry changed: the previous screenshot mapping no longer applies.
      this.frames.set(row.windowId, { bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } })
    }
  }

  recordScreenshot(windowId: number, bounds: ScreenBounds, image: { width: number; height: number }): void {
    this.frames.set(windowId, { bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, image })
  }
}

// ---------------------------------------------------------------------------
// Permission guide copy (Chinese; matches the provider's zh strings)
// ---------------------------------------------------------------------------

const PERMISSION_NAMES: Record<string, string> = {
  accessibility: '辅助功能',
  screenRecording: '屏幕录制',
}

const PERMISSION_GUIDE = {
  instruction: '将 {application} 拖入上方列表以允许{permission}',
  backLabel: '返回',
  finderLabel: '在 Finder 中显示',
  unavailableMessage: '找不到此应用。请重新启用电脑控制后重试',
  settingsMessage: '请手动打开系统设置 > 隐私与安全性 > {permission}',
  pollIntervalMs: 1000,
}

export interface ComputerStatus {
  available: boolean
  reason?: string
  platform?: string
  accessibility?: boolean
  screenRecording?: boolean
  sessionLocked?: boolean | null
  /** The application the user must grant permissions to (DSH Computer Use). */
  launchApplication?: { name?: string; path?: string }
}

export class ComputerService {
  private readonly helper: { executable: string } | { reason: string }
  private readonly clients = new Map<string, ComputerClient>()
  private readonly observations = new Map<string, TaskObservation>()
  private control: ComputerClient | null = null
  private statusCache: { value: ComputerStatus; at: number } | null = null

  constructor(helper: { executable: string } | { reason: string } = resolveCuaHelper()) {
    this.helper = helper
  }

  get available(): boolean {
    return 'executable' in this.helper
  }

  /** Lazily open the task's helper connection. */
  private client(taskId: string): ComputerClient {
    if (!('executable' in this.helper)) throw new ComputerError('NATIVE_STARTUP', this.helper.reason)
    let client = this.clients.get(taskId)
    if (!client || client.disposed) {
      client = new ComputerClient(this.helper.executable)
      this.clients.set(taskId, client)
    }
    return client
  }

  observation(taskId: string): TaskObservation {
    let obs = this.observations.get(taskId)
    if (!obs) {
      obs = new TaskObservation()
      this.observations.set(taskId, obs)
    }
    return obs
  }

  isCurrent(taskId: string, observation: TaskObservation): boolean {
    return this.observations.get(taskId) === observation
  }

  /** Issue one helper operation for a task. Timeouts stay under the 60s MCP ceiling. */
  async call(taskId: string, method: string, params: Record<string, unknown>, timeoutMs = 35000): Promise<unknown> {
    return this.client(taskId).request(method, params, timeoutMs)
  }

  releaseTask(taskId: string): void {
    const client = this.clients.get(taskId)
    if (client) {
      client.dispose()
      this.clients.delete(taskId)
    }
    this.observations.delete(taskId)
  }

  shutdown(): void {
    for (const client of this.clients.values()) client.dispose()
    this.clients.clear()
    this.observations.clear()
    this.control?.dispose()
    this.control = null
    this.statusCache = null
  }

  private controlClient(): ComputerClient {
    if (!('executable' in this.helper)) throw new ComputerError('NATIVE_STARTUP', this.helper.reason)
    if (!this.control || this.control.disposed) this.control = new ComputerClient(this.helper.executable)
    return this.control
  }

  /** Permission observations for the settings page (cached 3s). */
  async status(): Promise<ComputerStatus> {
    if (!this.available) return { available: false, reason: (this.helper as { reason: string }).reason }
    const cached = this.statusCache
    if (cached && Date.now() - cached.at < 3000) return cached.value
    try {
      const raw = (await this.controlClient().request('permissionStatus', {}, 5000)) as {
        platform?: string
        accessibility?: boolean
        screenRecording?: boolean
        launchApplication?: { name?: string; path?: string }
      }
      const value: ComputerStatus = {
        available: true,
        platform: raw.platform,
        accessibility: raw.accessibility === true,
        screenRecording: raw.screenRecording === true,
        sessionLocked: null,
        launchApplication: raw.launchApplication,
      }
      this.statusCache = { value, at: Date.now() }
      return value
    } catch (error) {
      return {
        available: true,
        accessibility: false,
        screenRecording: false,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Open the system permission guide for one privilege. */
  async requestPermission(permission: string): Promise<ComputerStatus> {
    const name = PERMISSION_NAMES[permission]
    if (!name) throw new Error('参数错误：permission 只能是 accessibility 或 screenRecording')
    if (!this.available) throw new Error((this.helper as { reason: string }).reason)
    try {
      await this.controlClient().request(
        'requestPermission',
        {
          permission,
          instruction: PERMISSION_GUIDE.instruction.replaceAll('{permission}', name),
          backLabel: PERMISSION_GUIDE.backLabel,
          finderLabel: PERMISSION_GUIDE.finderLabel,
          unavailableMessage: PERMISSION_GUIDE.unavailableMessage,
          settingsMessage: PERMISSION_GUIDE.settingsMessage.replaceAll('{permission}', name),
          pollIntervalMs: PERMISSION_GUIDE.pollIntervalMs,
        },
        8000,
      )
    } finally {
      this.statusCache = null
    }
    return this.status()
  }
}
