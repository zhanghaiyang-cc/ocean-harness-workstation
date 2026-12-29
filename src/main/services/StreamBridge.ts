/**
 * Loopback HTTP sink for live assistant-stream frames.
 *
 * The `oh-stream-tap` dsh plugin POSTs coalesced deltas here; the main process
 * turns each token into a broadcast. Mirrors PaneBridge's security posture:
 * loopback only, ephemeral port, one bearer token per task, tokens in memory.
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { StreamEvent } from '../../shared/streamMerge.ts'

const MAX_BODY_BYTES = 1024 * 1024

export class StreamBridge {
  private server: Server | null = null
  private port = 0
  private readonly grants = new Map<string, { taskId: string }>()
  /** Tasks whose human asked for a manual compaction; consumed by GET /pending. */
  private readonly pendingCompact = new Set<string>()
  private onEvent: (taskId: string, event: StreamEvent) => void = () => {}

  setSink(sink: (taskId: string, event: StreamEvent) => void): void {
    this.onEvent = sink
  }

  get started(): boolean {
    return this.server !== null
  }

  /** Bind 127.0.0.1 on an ephemeral port. Never 0.0.0.0. */
  async start(): Promise<{ port: number }> {
    if (this.server) return { port: this.port }
    const server = createServer((req, res) => {
      void this.handle(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    this.server = server
    this.port = (server.address() as { port: number }).port
    return { port: this.port }
  }

  /** One bearer token per task; minted before session/new, revoked when it ends. */
  mintToken(taskId: string): string {
    const token = randomBytes(32).toString('hex')
    this.grants.set(token, { taskId })
    return token
  }

  revokeTask(taskId: string): void {
    this.pendingCompact.delete(taskId)
    for (const [token, grant] of [...this.grants]) {
      if (grant.taskId === taskId) this.grants.delete(token)
    }
  }

  /** Queue a manual compaction; the context guard picks it up on its next idle poll. */
  requestCompact(taskId: string): void {
    this.pendingCompact.add(taskId)
  }

  /** Clear any queued compaction for a task (used by tests and on task teardown). */
  clearCompact(taskId: string): void {
    this.pendingCompact.delete(taskId)
  }

  /** POST target the plugin is configured with. */
  urlFor(): string {
    return `http://127.0.0.1:${this.port}/stream`
  }

  async stop(): Promise<void> {
    this.grants.clear()
    const server = this.server
    this.server = null
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    const grant = this.grants.get(token)
    if (!grant) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (req.method === 'GET') {
      // Context-guard poll: 204 when nothing is queued, 200 {compact:true} once.
      // The flag is consumed here — the plugin only calls GET when the agent is
      // idle, so a pending request can never be lost by a busy agent.
      if (!req.url?.startsWith('/pending')) {
        res.writeHead(404).end()
        return
      }
      const wanted = this.pendingCompact.has(grant.taskId)
      if (wanted) this.pendingCompact.delete(grant.taskId)
      res.writeHead(wanted ? 200 : 204, { 'content-type': 'application/json' })
      res.end(wanted ? JSON.stringify({ compact: true }) : '')
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }

    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > MAX_BODY_BYTES) {
        res.writeHead(413).end()
        return
      }
    }

    const event = parseStreamEvent(body)
    if (!event) {
      res.writeHead(400).end()
      return
    }
    // The task comes from the token, never from the body: a session id in the
    // payload is diagnostics only.
    this.onEvent(grant.taskId, event)
    res.writeHead(202).end()
  }
}

export function parseStreamEvent(body: string): StreamEvent | null {
  let raw: unknown
  try {
    raw = JSON.parse(body || '{}')
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as { type?: unknown; text?: unknown; thought?: unknown; level?: unknown; kind?: unknown; steps?: unknown }
  if (value.type === 'start') return { type: 'start' }
  if (value.type === 'end') return { type: 'end' }
  if (value.type === 'budget') {
    const level = value.level
    const text = typeof value.text === 'string' ? value.text.trim() : ''
    if (level !== 'info' && level !== 'warn' && level !== 'error') return null
    if (!text) return null
    const kind = value.kind === 'round-exhausted' ? ('round-exhausted' as const) : undefined
    const steps = Number.isFinite(Number(value.steps)) ? Number(value.steps) : undefined
    return { type: 'budget', level, text: text.slice(0, 500), ...(kind ? { kind } : {}), ...(steps !== undefined ? { steps } : {}) }
  }
  if (value.type === 'delta') {
    const text = typeof value.text === 'string' ? value.text : undefined
    const thought = typeof value.thought === 'string' ? value.thought : undefined
    if (!text && !thought) return null
    return { type: 'delta', ...(text ? { text } : {}), ...(thought ? { thought } : {}) }
  }
  if (value.type === 'context') return parseContextEvent(raw)
  return null
}

function finite(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

function parseContextEvent(raw: unknown): StreamEvent | null {
  const value = raw as {
    op?: unknown
    used?: unknown
    size?: unknown
    calls?: unknown
    charsRemoved?: unknown
    breakdown?: { system?: unknown; tools?: unknown; messages?: unknown }
    ok?: unknown
    shadowedTokens?: unknown
    error?: unknown
  }
  if (value.op === 'prune') {
    return {
      type: 'context',
      op: 'prune',
      used: finite(value.used),
      size: finite(value.size),
      calls: finite(value.calls),
      charsRemoved: finite(value.charsRemoved),
    }
  }
  if (value.op === 'usage') {
    const b = value.breakdown
    if (!b || typeof b !== 'object') return null
    return {
      type: 'context',
      op: 'usage',
      used: finite(value.used),
      size: finite(value.size),
      breakdown: { system: finite(b.system), tools: finite(b.tools), messages: finite(b.messages) },
    }
  }
  if (value.op === 'compact-done') {
    const ok = value.ok === true
    return {
      type: 'context',
      op: 'compact-done',
      ok,
      ...(value.size === undefined ? {} : { size: finite(value.size) }),
      ...(value.shadowedTokens === undefined ? {} : { shadowedTokens: finite(value.shadowedTokens) }),
      ...(typeof value.error === 'string' && value.error ? { error: value.error.slice(0, 300) } : {}),
    }
  }
  return null
}