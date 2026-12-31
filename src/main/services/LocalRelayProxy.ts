/**
 * Loopback relay for DSH child processes.
 *
 * DSH speaks plain OpenAI/Anthropic HTTP and can only read a static bearer
 * token from env. It must never receive the real account access token, so the
 * main process exposes this 127.0.0.1 proxy: children authenticate with a
 * per-process random localToken, and the proxy re-signs each `/v1/*` request
 * through BackendClient (device signature + 401 refresh/retry) before piping
 * the response — including SSE — back without buffering.
 */
import { CU_HEADER, computerOptions, limitComputerImages, type RequestTiming } from './ComputerPerformance.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { isSessionInvalidMessage, type BackendClient } from './BackendClient.ts'

export interface LocalRelayProxyDeps {
  client: BackendClient
  /** Backend root URL (no /v1 suffix). */
  getBaseUrl: () => string
  onTiming?: (session: string, timing: RequestTiming) => void
  onAuthExpired?: () => void
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) {
    res.end()
    return
  }
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function bearerOf(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value
  if (!raw) return ''
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return match ? match[1].trim() : ''
}

function headerValue(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value
  return (raw ?? '').trim()
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    req.on('end', () => resolve(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)))
    req.on('error', reject)
  })
}

const SKIPPED_REQUEST_HEADERS = new Set([
  CU_HEADER,
  'host',
  'authorization',
  'x-api-key',
  'api-key',
  'content-length',
  'connection',
  'transfer-encoding',
  'accept-encoding',
])

export class LocalRelayProxy {
  private readonly deps: LocalRelayProxyDeps
  private server: Server | null = null
  private port = 0
  private localToken = ''
  private starting: Promise<void> | null = null

  constructor(deps: LocalRelayProxyDeps) {
    this.deps = deps
  }

  /** http://127.0.0.1:<port>/v1, or '' before start() resolves. */
  baseUrl(): string {
    return this.port ? `http://127.0.0.1:${this.port}/v1` : ''
  }

  /** Current loopback bearer token injected into child process env. */
  token(): string {
    if (!this.localToken) this.resetToken()
    return this.localToken
  }

  /** Replace the loopback token (e.g. on logout) without changing the port. */
  resetToken(): string {
    this.localToken = randomBytes(32).toString('base64url')
    return this.localToken
  }

  async start(): Promise<void> {
    if (this.server && this.port) return
    if (this.starting) return this.starting
    if (!this.localToken) this.resetToken()
    const server = createServer((req, res) => {
      void this.handle(req, res)
    })
    this.server = server
    const task = new Promise<void>((resolve, reject) => {
      server.once('error', (error) => {
        if (this.server === server) {
          this.server = null
          this.port = 0
        }
        reject(error)
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (address && typeof address === 'object') this.port = address.port
        resolve()
      })
    })
    this.starting = task.finally(() => {
      this.starting = null
    })
    return this.starting
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.port = 0
    this.localToken = ''
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  private authorized(req: IncomingMessage): boolean {
    const expected = this.localToken
    if (!expected) return false
    const candidates = [
      bearerOf(req.headers.authorization),
      headerValue(req.headers['x-api-key']),
      headerValue(req.headers['api-key']),
    ].filter(Boolean)
    return candidates.some((candidate) => safeEqual(candidate, expected))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const receivedAt = Date.now()
    let timing: RequestTiming | undefined
    let session = ''
    try {
      const rawUrl = req.url || '/'
      const rawPath = rawUrl.split('?')[0]
      if (rawPath !== '/v1' && !rawPath.startsWith('/v1/')) {
        sendJson(res, 404, { detail: 'relay only serves /v1/*' })
        return
      }
      if (!this.authorized(req)) {
        sendJson(res, 401, { detail: 'invalid relay token' })
        return
      }
      const method = (req.method || 'GET').toUpperCase()
      let body = await readBody(req)
      const route = /^([a-zA-Z0-9_-]{1,128}):([0-9]+):([0-9]+):([cut]{0,512})$/.exec(headerValue(req.headers[CU_HEADER]))
      if (route && method === 'POST') {
        const [, id, turn, step, mask] = route
        session = id
        const originalBytes = body.length
        const result = limitComputerImages(body, mask, computerOptions().keep)
        body = result.body
        timing = {
          turn: Number(turn), step: Number(step), receivedAt, forwardedAt: Date.now(),
          originalBytes, requestBytes: body.length, imageCount: mask.length - result.removed, removedImages: result.removed,
        }
      }
      const headers: Record<string, string> = {}
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue
        if (SKIPPED_REQUEST_HEADERS.has(name.toLowerCase())) continue
        headers[name] = Array.isArray(value) ? value.join(', ') : value
      }
      const controller = new AbortController()
      res.on('close', () => {
        if (!res.writableEnded) controller.abort()
      })

      const response = await this.deps.client.backendRequest<Response>(
        this.deps.getBaseUrl(),
        rawUrl,
        {
          method,
          headers,
          ...(body.length > 0 ? { body } : {}),
          rawResponse: true,
          stream: true,
          signal: controller.signal,
        },
      )

      if (timing) {
        timing.headersAt = Date.now()
        timing.status = response.status
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        // A bare 401 can be a signature/timestamp rejection; only token-level
        // failures mean the session is gone.
        if (isSessionInvalidMessage(text)) {
          this.deps.onAuthExpired?.()
        }
        const contentType = response.headers.get('content-type') || 'application/json'
        res.writeHead(response.status, { 'content-type': contentType })
        res.end(text)
        return
      }

      const outHeaders: Record<string, string> = {}
      const contentType = response.headers.get('content-type')
      if (contentType) outHeaders['content-type'] = contentType
      const cacheControl = response.headers.get('cache-control')
      if (cacheControl) outHeaders['cache-control'] = cacheControl
      res.writeHead(response.status, outHeaders)
      res.flushHeaders()
      if (!response.body) {
        res.end()
        return
      }
      const reader = response.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          if (timing) timing.firstByteAt ??= Date.now()
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          if (!res.write(chunk)) {
            await new Promise<void>((resolve) => res.once('drain', () => resolve()))
          }
        }
      } finally {
        reader.releaseLock()
      }
      res.end()
    } catch (error) {
      const status = (error as { status?: unknown }).status
      const message = error instanceof Error ? error.message : String(error)
      if (isSessionInvalidMessage(message)) {
        this.deps.onAuthExpired?.()
      }
      if (res.headersSent) {
        res.destroy()
        return
      }
      sendJson(res, typeof status === 'number' && status >= 400 ? status : 502, { detail: message })
    } finally {
      if (timing) {
        try { this.deps.onTiming?.(session, timing) } catch { /* best effort */ }
      }
    }
  }
}
