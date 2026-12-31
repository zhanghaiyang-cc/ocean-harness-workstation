/**
 * Built-in MCP server over StreamableHTTP, bound to loopback only.
 *
 * DSH mounts it per session through ACP `mcpServers`, so the model can drive the
 * panel's browser panes. Hand-written because the tree ships only
 * `@modelcontextprotocol/client` and `core` (pure schemas) — no server SDK.
 *
 * Security posture: loopback + ephemeral port + one bearer token per task.
 * Tokens live in memory only, never reach disk, and never reach a log line.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'

/** ACP requires `headers` as an ordered `{name,value}` array, not a record. */
export interface AcpMcpServerEntry {
  type: 'http'
  name: string
  url: string
  headers: Array<{ name: string; value: string }>
}

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** MCP `CallToolResult`. */
export interface ToolResult {
  content: Array<
    { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
  >
  isError?: boolean
}

export interface ToolContext {
  taskId: string
  /** Records a tool call on the timeline; the bridge itself never logs tokens. */
  audit: (tool: string, summary: string) => void
}

export type ToolHandler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>

interface Grant {
  taskId: string
}

const MAX_BODY_BYTES = 4 * 1024 * 1024

export class PaneBridge {
  private server: Server | null = null
  private port = 0
  private readonly grants = new Map<string, Grant>()
  private readonly tools = new Map<string, { definition: ToolDefinition; handler: ToolHandler }>()
  private onAudit: (taskId: string, tool: string, summary: string) => void = () => {}
  /** ACP `name` (tool prefix `mcp__<serverName>__`); one bridge instance per feature. */
  readonly serverName: string

  constructor(serverName = 'panel') {
    this.serverName = serverName
  }

  /** Keep tokens out of every log sink the bridge owns. */
  setAuditSink(sink: (taskId: string, tool: string, summary: string) => void): void {
    this.onAudit = sink
  }

  register(definition: ToolDefinition, handler: ToolHandler): void {
    this.tools.set(definition.name, { definition, handler })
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

  revokeToken(token: string): void {
    this.grants.delete(token)
  }

  revokeTask(taskId: string): void {
    for (const [token, grant] of [...this.grants]) {
      if (grant.taskId === taskId) this.grants.delete(token)
    }
  }

  /** The ACP `mcpServers` entry for one task. */
  mcpServerEntry(token: string): AcpMcpServerEntry {
    return {
      type: 'http',
      name: this.serverName,
      url: `http://127.0.0.1:${this.port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    }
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

    let message: { id?: unknown; method?: string; params?: Record<string, unknown> }
    try {
      message = JSON.parse(body || '{}')
    } catch {
      res.writeHead(400).end()
      return
    }

    const { id, method } = message
    // Notifications carry no id and expect no body.
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }

    const result = await this.dispatch(method ?? '', message.params ?? {}, grant.taskId)
    const payload = JSON.stringify(
      result === undefined ? { jsonrpc: '2.0', id, result: {} } : { jsonrpc: '2.0', id, result },
    )
    // StreamableHTTP: answer as SSE when the client accepts it.
    if ((req.headers.accept ?? '').includes('text/event-stream')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write(`data: ${payload}\n\n`)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(payload)
  }

  private async dispatch(
    method: string,
    params: Record<string, unknown>,
    taskId: string,
  ): Promise<unknown> {
    if (method === 'initialize') {
      // Echo the client's version: the client supports several and pins its own.
      return {
        protocolVersion: params.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: this.serverName, version: '0.1.0' },
      }
    }
    // dsh probes this before initialize; an empty result keeps it on the legacy path.
    if (method === 'server/discover') return {}
    if (method === 'tools/list') {
      return { tools: [...this.tools.values()].map((t) => t.definition) }
    }
    if (method === 'tools/call') {
      const name = String(params.name ?? '')
      const entry = this.tools.get(name)
      if (!entry) {
        return { content: [{ type: 'text', text: `未知工具: ${name}` }], isError: true }
      }
      const args = (params.arguments ?? {}) as Record<string, unknown>
      try {
        const result = await entry.handler(args, {
          taskId,
          audit: (tool, summary) => this.onAudit(taskId, tool, summary),
        })
        return result
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        return { content: [{ type: 'text', text }], isError: true }
      }
    }
    return {}
  }
}
