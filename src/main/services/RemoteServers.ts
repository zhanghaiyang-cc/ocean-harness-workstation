import { randomInt, randomUUID } from 'node:crypto'
import { createServer, validateHeaderName, validateHeaderValue, type IncomingMessage, type ServerResponse } from 'node:http'
import { SSEClientTransport, StreamableHTTPClientTransport, parseJSONRPCMessage } from '@modelcontextprotocol/client'
import type { SecretStore } from './SecretStore.ts'

const KEY = 'workstation.remote-mcp.v1'
type Summary = { id: string; enabled: boolean; transport: string; tools: string[] }
type Remote = Summary & { url: string; headers: Record<string, string>; transport: 'streamable-http' | 'sse' }
type Rpc = ReturnType<typeof parseJSONRPCMessage>

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('MCP 配置或协议响应无效')
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function declaration(id: string, value: unknown): Remote {
  if (!/^[\w-]{1,32}$/.test(id) || /^(oh_|panel$|pane$|pane[_-])/i.test(id)) {
    throw new Error('Invalid or reserved MCP server id')
  }
  check(object(value))
  if (['command', 'args', 'env', 'cwd'].some(k => k in value) || [value.type, value.transport].includes('stdio')) {
    throw new Error('MCP forbidden stdio transport')
  }
  check(typeof value.url === 'string' && URL.canParse(value.url))
  const url = new URL(value.url)
  check(/^https?:$/.test(url.protocol) && !url.username && !url.password && !url.hash)
  const types = [value.type, value.transport].filter(t => t !== undefined).map(t => {
    check(typeof t === 'string' && /^(sse|http|streamable[-_]?http)$/i.test(t))
    return t.toLowerCase() === 'sse' ? 'sse' : 'streamable-http'
  })
  check(new Set(types).size <= 1)
  const transport = types[0] ?? (/\/sse\/?$/i.test(url.pathname) ? 'sse' : 'streamable-http')
  const headers: Record<string, string> = Object.create(null)
  const names = new Set<string>()
  function add(name: string, content: unknown) {
    const key = name.toLowerCase()
    check(typeof content === 'string' && !names.has(key))
    check(!/^(host|connection|content-length|transfer-encoding|mcp-session-id|mcp-protocol-version|upgrade)$/i.test(name))
    try {
      validateHeaderName(name)
      validateHeaderValue(name, content)
    } catch { throw new Error('MCP 请求头无效') }
    headers[name] = content
    names.add(key)
  }
  if (value.headers !== undefined) {
    check(object(value.headers))
    for (const [name, content] of Object.entries(value.headers)) add(name, content)
  }
  const auth = value.auth
  if (object(auth)) check(auth.type === undefined || String(auth.type).toLowerCase() === 'bearer')
  const bearer = object(auth) ? auth.token ?? auth.bearer ?? auth.bearerToken : auth
  const tokens = [bearer, value.bearerToken, value.bearer, value.token].filter(t => t !== undefined)
  if (auth !== undefined || tokens.length) {
    const token = tokens[0]
    check(tokens.length === 1 && typeof token === 'string' && /^(?:Bearer )?\S+$/i.test(token))
    add('Authorization', /^Bearer /i.test(token) ? token : `Bearer ${token}`)
  }
  check(value.enabled === undefined || typeof value.enabled === 'boolean')
  return { id, transport, url: value.url, headers, enabled: value.enabled ?? true, tools: [] }
}

// Both the probe and the bridge use one upstream connection per MCP session.
class Connection {
  private readonly wire: SSEClientTransport | StreamableHTTPClientTransport
  private readonly pending = new Map<string | number, (reply?: Rpc) => void>()

  constructor(server: Remote) {
    const url = new URL(server.url)
    const options = {
      requestInit: { headers: server.headers },
      fetch: (input: string | URL | Request, init?: RequestInit) => fetch(input, { ...init, redirect: 'error' }),
    }
    this.wire = server.transport === 'sse' ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options)
    this.wire.onmessage = message => {
      if ('method' in message) {
        if ('id' in message) {
          const reply = message.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Unsupported method' } }
          void this.wire.send({ jsonrpc: '2.0', id: message.id, ...reply }).catch(() => {})
        }
      } else if (message.id != null) this.pending.get(message.id)?.(message)
    }
    this.wire.onclose = () => { for (const finish of this.pending.values()) finish() }
  }

  async send(message: Rpc): Promise<Rpc | undefined> {
    const id = 'id' in message ? message.id : undefined
    const timeout = AbortSignal.timeout('method' in message && message.method === 'tools/call' ? 300_000 : 15_000)
    const expired = new Promise<never>((_, reject) => {
      timeout.onabort = () => reject(new Error('MCP 请求超时'))
    })
    try {
      if ('method' in message && message.method === 'initialize') await Promise.race([this.wire.start(), expired])
      if (id == null) {
        await Promise.race([this.wire.send(message), expired])
        return
      }
      check(!this.pending.has(id))
      const reply = new Promise<Rpc | undefined>(resolve => this.pending.set(id, resolve))
      try {
        await Promise.race([this.wire.send(message), expired])
        const result = await Promise.race([reply, expired])
        check(result)
        if ('method' in message && message.method === 'initialize' && 'result' in result) {
          const version = result.result.protocolVersion
          check(typeof version === 'string')
          this.wire.setProtocolVersion(version)
        }
        return result
      } finally { this.pending.delete(id) }
    } finally { timeout.onabort = null }
  }

  close() {
    if (this.wire instanceof StreamableHTTPClientTransport && this.wire.sessionId) {
      void this.wire.terminateSession().catch(() => {})
    }
    void this.wire.close().catch(() => {})
  }
}

async function probe(server: Remote) {
  const connection = new Connection(server)
  let id = 0
  async function request(method: string, params: Record<string, unknown>) {
    const reply = await connection.send({ jsonrpc: '2.0', id: ++id, method, params })
    check(reply && 'result' in reply)
    return reply.result
  }
  try {
    await request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'workstation', version: '1' },
    })
    await connection.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await request('tools/list', cursor ? { cursor } : {})
      check(Array.isArray(page.tools))
      for (const tool of page.tools) {
        check(object(tool) && typeof tool.name === 'string' && /^[\w.-]{1,128}$/.test(tool.name))
        check(!Object.values(server.headers).some(v => v === tool.name || v === `Bearer ${tool.name}`))
        server.tools.push(tool.name)
      }
      if (page.nextCursor == null) break
      check(typeof page.nextCursor === 'string' && page.nextCursor && !seen.has(page.nextCursor) && seen.size < 100)
      cursor = page.nextCursor
      seen.add(cursor)
    } while (cursor)
  } catch { throw new Error(`MCP ${server.id} 连接或 tools/list 探测失败`) }
  finally { connection.close() }
}

// DSH 0.2.2-rc.5 dsh-acp/src/mcp.ts rejects type=sse. Give each legacy
// endpoint a private loopback capability and each DSH client a separate session.
class Bridge {
  private readonly token = randomUUID()
  private readonly sessions = new Map<string, Connection>()
  private readonly listener = createServer((req, res) => {
    void this.handle(req, res).catch(() => res.writeHead(502).end())
  })
  private readonly remote: Remote
  private readonly port = randomInt(49152, 65536)
  readonly ready: Promise<void>
  private failed = false

  constructor(remote: Remote) {
    this.remote = remote
    // entries() is synchronous, including immediately after a restart.
    this.ready = new Promise<void>((resolve, reject) => {
      this.listener.once('error', () => {
        this.failed = true
        reject(new Error('MCP SSE 桥接启动失败'))
      })
      this.listener.listen(this.port, '127.0.0.1', resolve).unref()
    })
    void this.ready.catch(() => {})
  }

  entry() {
    check(!this.failed)
    return { type: 'http', name: this.remote.id, url: `http://127.0.0.1:${this.port}/mcp`, headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }] }
  }

  private drop(key: string) {
    this.sessions.get(key)?.close()
    this.sessions.delete(key)
  }

  close() {
    for (const key of this.sessions.keys()) this.drop(key)
    void this.ready.then(() => this.listener.close(), () => {})
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== '/mcp' || req.headers.origin || req.headers.authorization !== `Bearer ${this.token}`) {
      return res.writeHead(403).end()
    }
    const session = req.headers['mcp-session-id']
    check(!Array.isArray(session))
    if (req.method === 'DELETE' && session) {
      this.drop(session)
      return res.writeHead(204).end()
    }
    if (req.method !== 'POST') return res.writeHead(405).end()
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      body += chunk
      if (body.length > 8_388_608) return res.writeHead(413).end()
    }
    const rpc = parseJSONRPCMessage(JSON.parse(body))
    check('method' in rpc)
    const key = session ?? randomUUID()
    if (rpc.method === 'initialize') {
      check(!session && 'id' in rpc)
      this.sessions.set(key, new Connection(this.remote))
      res.setHeader('mcp-session-id', key)
    }
    const connection = this.sessions.get(key)
    if (!connection) return res.writeHead(404).end()
    try {
      const result = await connection.send(rpc)
      if (!result) return res.writeHead(202).end()
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
    } catch {
      this.drop(key)
      res.writeHead(502).end()
    }
  }
}

export class RemoteServers {
  private readonly secrets: SecretStore
  private readonly bridges = new Map<string, Bridge>()

  constructor(secrets: SecretStore) {
    this.secrets = secrets
    for (const item of this.read()) if (item.enabled && item.transport === 'sse') this.bridges.set(item.id, new Bridge(item))
  }

  private read(): Remote[] {
    const raw = this.secrets.get(KEY)
    if (!raw && !this.secrets.has?.(KEY)) return []
    try { return JSON.parse(raw!) }
    catch { throw new Error('无法读取远程 MCP 配置') }
  }

  private save(items: Remote[]) {
    if (items.length) this.secrets.set(KEY, JSON.stringify(items))
    else this.secrets.delete(KEY)
  }

  list(): Summary[] {
    return this.read().map(({ id, enabled, transport, tools }) => ({ id, enabled, transport, tools }))
  }

  async importJson(raw: string): Promise<Summary[]> {
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { throw new Error('MCP JSON 格式错误') }
    check(object(parsed) && object(parsed.mcpServers))
    const updates = Object.entries(parsed.mcpServers).map(([id, config]) => declaration(id, config))
    check(updates.length)
    for (const item of updates) await probe(item)
    const staged = new Map<string, Bridge>()
    try {
      for (const item of updates) {
        if (item.enabled && item.transport === 'sse') {
          const bridge = new Bridge(item)
          staged.set(item.id, bridge)
          await bridge.ready
        }
      }
      const all = new Map(this.read().map(item => [item.id, item]))
      for (const item of updates) all.set(item.id, item)
      this.save([...all.values()])
    } catch (err) {
      for (const bridge of staged.values()) bridge.close()
      throw err
    }
    for (const item of updates) this.stop(item.id)
    for (const [id, bridge] of staged) this.bridges.set(id, bridge)
    return this.list()
  }

  private stop(id: string) {
    this.bridges.get(id)?.close()
    this.bridges.delete(id)
  }

  toggle(id: string, enabled: boolean): void {
    const items = this.read()
    const item = items.find(s => s.id === id)
    check(item && typeof enabled === 'boolean')
    if (item.enabled === enabled) return
    item.enabled = enabled
    this.save(items)
    if (!enabled) this.stop(id)
    else if (item.transport === 'sse') this.bridges.set(id, new Bridge(item))
  }

  remove(id: string): void {
    this.save(this.read().filter(s => s.id !== id))
    this.stop(id)
  }

  /** Main process only. Never send ACP declarations to the renderer. */
  entries(): unknown[] {
    return this.read().filter(s => s.enabled).map(s => {
      if (s.transport === 'sse') return this.bridges.get(s.id)!.entry()
      return { type: 'http', name: s.id, url: s.url, headers: Object.entries(s.headers).map(([name, value]) => ({ name, value })) }
    })
  }
}
