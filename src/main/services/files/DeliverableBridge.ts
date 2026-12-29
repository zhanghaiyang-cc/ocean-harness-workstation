/**
 * Loopback HTTP sink for files the agent declared with `present`.
 *
 * Mirrors StreamBridge's security posture: loopback only, ephemeral port, one
 * bearer token per task, tokens in memory. The task comes from the token, never
 * from the body — a payload claiming another task's id is diagnostics only.
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

const MAX_BODY_BYTES = 256 * 1024

/** One declared file; `description` is the model's own label for the user. */
export interface DeliverableFile {
  path: string
  description?: string
}

export interface DeliverableEvent {
  sessionId: string | null
  turn: number
  files: DeliverableFile[]
}

export class DeliverableBridge {
  private server: Server | null = null
  private port = 0
  private readonly grants = new Map<string, { taskId: string }>()
  private onEvent: (taskId: string, event: DeliverableEvent) => void = () => {}

  setSink(sink: (taskId: string, event: DeliverableEvent) => void): void {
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
    for (const [token, grant] of [...this.grants]) {
      if (grant.taskId === taskId) this.grants.delete(token)
    }
  }

  /** POST target the plugin is configured with. */
  urlFor(): string {
    return `http://127.0.0.1:${this.port}/deliverables`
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

    const event = parseDeliverableEvent(body)
    if (!event) {
      res.writeHead(400).end()
      return
    }
    this.onEvent(grant.taskId, event)
    res.writeHead(202).end()
  }
}

/** Validate a plugin payload; anything malformed is dropped, not reported. */
export function parseDeliverableEvent(body: string): DeliverableEvent | null {
  let raw: unknown
  try {
    raw = JSON.parse(body || '{}')
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as { type?: unknown; sessionId?: unknown; turn?: unknown; files?: unknown }
  if (value.type !== 'deliverables' || !Array.isArray(value.files)) return null
  const files: DeliverableFile[] = []
  for (const item of value.files) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as { path?: unknown; description?: unknown }
    if (typeof entry.path !== 'string' || entry.path.length === 0) continue
    files.push({
      path: entry.path,
      ...(typeof entry.description === 'string' && entry.description
        ? { description: entry.description.slice(0, 500) }
        : {}),
    })
  }
  if (files.length === 0) return null
  return {
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
    turn: typeof value.turn === 'number' ? value.turn : 0,
    files,
  }
}
