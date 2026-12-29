/**
 * Backend account chat for the OhChat window.
 *
 * All HTTP lives here in main: the renderer never touches the credential, and
 * EventSource cannot carry an Authorization header, so SSE is consumed with
 * fetch + ReadableStream and forwarded to the window as IPC events. Runs are
 * started via POST /agent/runs and watched via /agent/runs/{id}/events, so a
 * dropped connection (or a closed and reopened window) resumes from the last
 * persisted seq instead of losing the reply.
 */
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { AuthService } from '../AuthService.ts'
import { BackendHttpError } from '../BackendClient.ts'
import type {
  OhChatAgent,
  OhChatBootstrap,
  OhChatMessagePage,
  OhChatRevealItem,
  OhChatRole,
  OhChatRunEvent,
  OhChatRunStart,
  OhChatRunState,
  OhChatSendInput,
  OhChatSessionPage,
  OhChatUploaded,
} from '../../../shared/ohchat.ts'

const OPEN_BASE = '/open/v1'
const RECONNECT_DELAY_MS = 1500
const MAX_RECONNECT_DELAY_MS = 15_000
/** Remote images are proxied to data URLs: the renderer CSP blocks remote src. */
const MEDIA_PROXY_MAX_BYTES = 25 * 1024 * 1024

interface RunWatch {
  controller: AbortController
  sessionId: string
  lastSeq: number
  finished: boolean
}

export interface OhChatServiceDeps {
  auth: AuthService
  /** Push one SSE frame / state change to the OhChat window. */
  emit: (channel: 'evt:ohchatRun' | 'evt:ohchatRunState', payload: OhChatRunEvent | OhChatRunState) => void
}

export class OhChatService {
  private readonly auth: AuthService
  private readonly emit: OhChatServiceDeps['emit']
  private readonly watches = new Map<string, RunWatch>()
  private disposed = false

  constructor(deps: OhChatServiceDeps) {
    this.auth = deps.auth
    this.emit = deps.emit
  }

  bootstrap(): OhChatBootstrap {
    const profile = this.auth.status()
    return {
      loggedIn: Boolean(profile),
      userId: profile?.userId ?? '',
      name: profile?.name || profile?.nickname || profile?.apiKeyName || '',
    }
  }

  private base(): string {
    if (!this.auth.status()) throw new Error('请先在工作站登录')
    return this.auth.backendRoot()
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    try {
      return await this.auth.backendClient.backendRequest<T>(
        this.base(),
        `${OPEN_BASE}${path}`,
        {
          method,
          ...(body !== undefined ? { json: body } : {}),
        },
      )
    } catch (error) {
      if (error instanceof BackendHttpError) {
        throw new Error(readableError(error.status, error.detail))
      }
      throw error
    }
  }

  async sessions(offset = 0, limit = 50): Promise<OhChatSessionPage> {
    const { userId } = this.requireUser()
    return this.request('GET', `/users/${encodeURIComponent(userId)}/sessions?offset=${offset}&limit=${limit}`)
  }

  async messages(sessionId: string, offset = 0, limit = 50): Promise<OhChatMessagePage> {
    return this.request(
      'GET',
      `/sessions/${encodeURIComponent(sessionId)}/messages?offset=${offset}&limit=${limit}`,
    )
  }

  async agents(): Promise<OhChatAgent[]> {
    const body = await this.request<{ items: OhChatAgent[] }>('GET', '/agents')
    return body.items ?? []
  }

  async roles(agentId: string): Promise<OhChatRole[]> {
    const body = await this.request<{ items: OhChatRole[] }>(
      'GET',
      `/agents/${encodeURIComponent(agentId)}/roles`,
    )
    return body.items ?? []
  }

  async rename(sessionId: string, title: string): Promise<void> {
    await this.request('PATCH', `/sessions/${encodeURIComponent(sessionId)}/title`, { title })
  }

  async pin(sessionId: string, pinned: boolean): Promise<void> {
    await this.request('PUT', `/sessions/${encodeURIComponent(sessionId)}/pin`, { pinned })
  }

  async batchDelete(sessionIds: string[]): Promise<void> {
    await this.request('POST', '/sessions/batch-delete', { sessionIds })
  }

  async delete(sessionId: string): Promise<void> {
    await this.request('DELETE', `/sessions/${encodeURIComponent(sessionId)}`)
  }

  async reveal(vaultIds: string[]): Promise<OhChatRevealItem[]> {
    const { userId } = this.requireUser()
    const body = await this.request<{ items: OhChatRevealItem[] }>('POST', '/vault/reveal', {
      userId,
      vaultIds,
    })
    return body.items ?? []
  }

  async resignUrls(keys: string[]): Promise<Array<{ key: string; url: string }>> {
    const { userId } = this.requireUser()
    const body = await this.request<{ items: Array<{ key: string; url: string }> }>(
      'POST',
      '/files/sign',
      { userId, keys },
    )
    return body.items ?? []
  }

  async upload(paths: string[]): Promise<OhChatUploaded[]> {
    const { userId } = this.requireUser()
    const out: OhChatUploaded[] = []
    for (const path of paths) {
      const data = await readFile(path)
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(data)]), basename(path))
      form.append('userId', userId)
      try {
        out.push(
          await this.auth.backendClient.backendRequest<OhChatUploaded>(
            this.base(),
            `${OPEN_BASE}/agent/attachments`,
            { method: 'POST', body: form },
          ),
        )
      } catch (error) {
        if (error instanceof BackendHttpError) {
          throw new Error(readableError(error.status, error.detail))
        }
        throw error
      }
    }
    return out
  }

  /** Start a run and watch its events; resolves once the run is persisted. */
  async send(input: OhChatSendInput): Promise<OhChatRunStart> {
    const { userId } = this.requireUser()
    const start = await this.request<OhChatRunStart>('POST', '/agent/runs', {
      agentId: input.agentId,
      roleId: input.roleId,
      userId,
      message: input.message,
      sessionId: input.sessionId,
      attachments: input.attachments,
      ...(input.replaceMessageId ? { replaceMessageId: input.replaceMessageId } : {}),
    })
    this.watch(start.runId, start.sessionId, 0)
    return start
  }

  async cancel(runId: string): Promise<void> {
    await this.request('POST', `/agent/runs/${encodeURIComponent(runId)}/cancel`)
  }

  /** Re-attach to a run (window reopened, or a session with runningRunId). */
  resume(runId: string, sessionId: string, lastSeq = 0): void {
    this.watch(runId, sessionId, lastSeq)
  }

  stopWatch(runId: string): void {
    const watch = this.watches.get(runId)
    if (!watch) return
    watch.finished = true
    watch.controller.abort()
    this.watches.delete(runId)
  }

  /** The OhChat window closed: drop live streams, runs stay alive server-side. */
  stopAllWatches(): void {
    for (const runId of [...this.watches.keys()]) this.stopWatch(runId)
  }

  dispose(): void {
    this.disposed = true
    this.stopAllWatches()
  }

  private requireUser(): { userId: string } {
    const profile = this.auth.status()
    if (!profile?.userId) throw new Error('请先在工作站登录')
    return { userId: profile.userId }
  }

  private watch(runId: string, sessionId: string, lastSeq: number): void {
    if (this.disposed) return
    this.stopWatch(runId)
    const watch: RunWatch = {
      controller: new AbortController(),
      sessionId,
      lastSeq,
      finished: false,
    }
    this.watches.set(runId, watch)
    void this.consume(runId, watch)
  }

  private async consume(runId: string, watch: RunWatch): Promise<void> {
    let delay = RECONNECT_DELAY_MS
    while (!watch.finished && !this.disposed) {
      try {
        const path =
          `${OPEN_BASE}/agent/runs/${encodeURIComponent(runId)}/events?lastEventId=${watch.lastSeq}`
        const response = await this.auth.backendClient.backendRequest<Response>(
          this.base(),
          path,
          {
            method: 'GET',
            headers: { accept: 'text/event-stream' },
            rawResponse: true,
            stream: true,
            signal: watch.controller.signal,
          },
        )
        if (!response.ok || !response.body) {
          throw new Error(`事件流连接失败 (${response.status})`)
        }
        this.emit('evt:ohchatRunState', { runId, state: 'connected' })
        delay = RECONNECT_DELAY_MS
        await this.readFrames(runId, watch, response.body)
        if (watch.finished || this.disposed) return
        // Stream ended without a terminal frame: the run may still be alive
        // server-side; reconnect from the last persisted seq.
        this.emit('evt:ohchatRunState', { runId, state: 'reconnecting' })
      } catch (error) {
        if (watch.finished || this.disposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.emit('evt:ohchatRunState', { runId, state: 'reconnecting', message })
      }
      await sleep(delay, watch.controller.signal)
      delay = Math.min(delay * 2, MAX_RECONNECT_DELAY_MS)
    }
  }

  private async readFrames(
    runId: string,
    watch: RunWatch,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        let split: number
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, split)
          buffer = buffer.slice(split + 2)
          this.handleFrame(runId, watch, frame)
          if (watch.finished) return
        }
      }
    } finally {
      reader.releaseLock()
    }
  }

  private handleFrame(runId: string, watch: RunWatch, frame: string): void {
    let event = 'message'
    let seq = 0
    const dataLines: string[] = []
    for (const line of frame.split('\n')) {
      if (line.startsWith(':')) continue
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('id:')) seq = Number(line.slice(3).trim()) || 0
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    if (dataLines.length === 0) return
    if (seq > 0 && seq <= watch.lastSeq) return
    let data: Record<string, unknown>
    try {
      data = JSON.parse(dataLines.join('\n')) as Record<string, unknown>
    } catch {
      return
    }
    if (seq > 0) watch.lastSeq = seq
    const sessionId = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : watch.sessionId
    watch.sessionId = sessionId
    this.emit('evt:ohchatRun', { runId, sessionId, seq, event, data })
    if (event === 'done' || event === 'error') {
      watch.finished = true
      this.watches.delete(runId)
      this.emit('evt:ohchatRunState', { runId, state: 'closed' })
    }
  }

  /** Fetch a signed OSS image/video poster into a data URL for the CSP'd page. */
  async mediaDataUrl(url: string): Promise<string> {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('不支持的媒体地址')
    }
    const response = await this.auth.backendClient.backendRequest<Response>(url, '', {
      method: 'GET',
      rawResponse: true,
      signed: false,
      auth: false,
    })
    if (!response.ok) throw new Error(`媒体加载失败 (${response.status})`)
    const data = await response.arrayBuffer()
    if (data.byteLength > MEDIA_PROXY_MAX_BYTES) throw new Error('媒体文件过大')
    const type = response.headers.get('content-type') || guessMime(parsed.pathname)
    return `data:${type};base64,${Buffer.from(data).toString('base64')}`
  }
}

function readableError(status: number, detail: string): string {
  try {
    const parsed = JSON.parse(detail) as { detail?: unknown }
    if (typeof parsed.detail === 'string') return parsed.detail
  } catch {
    // fall through to the raw body
  }
  return `请求失败 (${status}) ${detail.slice(0, 200)}`
}

function guessMime(path: string): string {
  const ext = extname(path).toLowerCase()
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
  }
  return map[ext] ?? 'application/octet-stream'
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}