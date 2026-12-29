/**
 * Loopback HTTP sink for the `oh-memory-tap` plugin's turn-end verdicts.
 *
 * Mirrors StreamBridge's security posture: loopback only, ephemeral port, one
 * bearer token per task, tokens in memory. The payload is lightly validated
 * here so a malformed report never reaches the backend client.
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

const MAX_BODY_BYTES = 512 * 1024
const MAX_CANDIDATES = 20
const MAX_CONTENT_CHARS = 500
const MAX_DIGEST_CHARS = 6000

export interface MemoryReport {
  sessionId: string
  turn: number | null
  candidates: Array<{ content: string; scope: 'user' | 'workspace'; category: string; confidence: number }>
  contextDigest: string
}

export class MemoryBridge {
  private server: Server | null = null
  private port = 0
  private readonly grants = new Map<string, { taskId: string }>()
  private onReport: (taskId: string, payload: MemoryReport) => void = () => {}

  setSink(sink: (taskId: string, payload: MemoryReport) => void): void {
    this.onReport = sink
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
    for (const [token, grant] of [...this.grants]) {
      if (grant.taskId === taskId) this.grants.delete(token)
    }
  }

  /** POST target the plugin is configured with. */
  urlFor(): string {
    return `http://127.0.0.1:${this.port}/memory`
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

    const report = parseMemoryReport(body)
    if (!report) {
      res.writeHead(400).end()
      return
    }
    // The task comes from the token, never from the body.
    this.onReport(grant.taskId, report)
    res.writeHead(202).end()
  }
}

export function parseMemoryReport(body: string): MemoryReport | null {
  let raw: unknown
  try {
    raw = JSON.parse(body || '{}')
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as {
    sessionId?: unknown
    turn?: unknown
    candidates?: unknown
    contextDigest?: unknown
  }
  if (!Array.isArray(value.candidates) || value.candidates.length === 0) return null
  if (value.candidates.length > MAX_CANDIDATES) return null
  const candidates: MemoryReport['candidates'] = []
  for (const entry of value.candidates) {
    if (typeof entry !== 'object' || entry === null) return null
    const item = entry as { content?: unknown; scope?: unknown; category?: unknown; confidence?: unknown }
    if (typeof item.content !== 'string') return null
    const content = item.content.trim()
    if (!content || content.length > MAX_CONTENT_CHARS) return null
    candidates.push({
      content,
      scope: item.scope === 'workspace' ? 'workspace' : 'user',
      category: typeof item.category === 'string' ? item.category : 'none',
      confidence: typeof item.confidence === 'number' ? item.confidence : 1,
    })
  }
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId : ''
  const turn = typeof value.turn === 'number' && Number.isFinite(value.turn) ? value.turn : null
  const contextDigest =
    typeof value.contextDigest === 'string' ? value.contextDigest.slice(0, MAX_DIGEST_CHARS) : ''
  return { sessionId, turn, candidates, contextDigest }
}