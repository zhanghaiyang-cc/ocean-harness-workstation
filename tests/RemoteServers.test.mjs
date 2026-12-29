import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { RemoteServers } from '../src/main/services/RemoteServers.ts'

const config = server => JSON.stringify({ mcpServers: { remote: server } })

async function fixture(t) {
  const seen = []
  const streams = new Map()
  let count = 0
  const upstream = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer top-secret') return res.writeHead(401).end()
    if (req.url === '/sse') {
      const endpoint = `/post/${++count}`
      streams.set(endpoint, res)
      res.on('close', () => streams.delete(endpoint))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      return res.write(`event: endpoint\r\ndata: ${endpoint}\r\n\r\n`)
    }
    if (req.method !== 'POST') return res.writeHead(405).end()
    let body = ''
    for await (const chunk of req) body += chunk
    const { method, id, params } = JSON.parse(body)
    seen.push([req.url, method])
    const stream = streams.get(req.url)
    if (!stream && method !== 'initialize' && req.headers['mcp-session-id'] !== 'sid') return res.writeHead(400).end()
    if (method === 'initialize' && !stream) res.setHeader('mcp-session-id', 'sid')
    if (id == null) return res.writeHead(202).end()
    const result = method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : method === 'tools/call' ? { content: [{ type: 'text', text: 'ok' }] }
      : { tools: [{ name: params?.cursor ? 'write' : 'search', inputSchema: { type: 'object' } }], nextCursor: params?.cursor ? undefined : 'page2' }
    const data = JSON.stringify({ jsonrpc: '2.0', id, result })
    if (stream) {
      stream.write(`event: message\r\ndata: ${data}\r\n\r\n`)
      res.writeHead(202).end()
    } else if (method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${data}\n\n`)
    } else res.writeHead(200, { 'content-type': 'application/json' }).end(data)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.close(); upstream.closeAllConnections() })
  return { base: `http://127.0.0.1:${upstream.address().port}`, seen }
}

test('HTTP handshake, SSE responses, pagination, safe persistence and atomic replacement', async t => {
  const { base, seen } = await fixture(t)
  const url = base + '/mcp?key=hidden'
  const secrets = new Map()
  const servers = new RemoteServers(secrets)
  const summary = await servers.importJson(config({ url, headers: { authorization: 'Bearer top-secret' } }))
  assert.deepEqual(summary, [{ id: 'remote', enabled: true, transport: 'streamable-http', tools: ['search', 'write'] }])
  assert.deepEqual(seen.map(x => x[1]), ['initialize', 'notifications/initialized', 'tools/list', 'tools/list'])
  await assert.rejects(servers.importJson(config({ url, bearerToken: 'wrong' })), /探测失败/)
  assert.deepEqual(servers.entries(), [{ type: 'http', name: 'remote', url, headers: [{ name: 'authorization', value: 'Bearer top-secret' }] }])
  servers.toggle('remote', false)
  const restored = new RemoteServers(secrets)
  assert.deepEqual(restored.entries(), [])
  restored.toggle('remote', true)
  assert.deepEqual(restored.list(), summary)
  restored.remove('remote')
  assert.equal(secrets.size, 0)
})

test('legacy SSE bridge supports authenticated Streamable HTTP tool calls on one session', async t => {
  const { base, seen } = await fixture(t)
  const servers = new RemoteServers(new Map())
  t.after(() => servers.remove('remote'))
  await servers.importJson(config({ url: base + '/sse', type: 'sse', auth: { type: 'bearer', token: 'top-secret' } }))
  assert.deepEqual(servers.list()[0].tools, ['search', 'write'])
  const [entry] = servers.entries()
  assert.equal(entry.type, 'http')
  assert.doesNotMatch(JSON.stringify(entry), /top-secret|\/sse/)
  assert.equal((await fetch(entry.url)).status, 403)
  const headers = Object.fromEntries(entry.headers.map(h => [h.name, h.value]))
  const transport = new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers } })
  const client = new Client({ name: 'test', version: '1' })
  try {
    await client.connect(transport)
    assert.equal((await client.listTools()).tools[0].name, 'search')
    assert.equal((await client.callTool({ name: 'search', arguments: {} })).content[0].text, 'ok')
    assert.equal(seen.at(-1)[0], '/post/2')
    await transport.terminateSession()
  } finally { await client.close() }
})

test('invalid declarations, reserved names and stdio fail without persisting or exposing input', async () => {
  const secrets = new Map()
  const servers = new RemoteServers(secrets)
  for (const id of ['oh_internal', 'OH_test', 'pane', 'panel', 'pane_browser']) {
    await assert.rejects(servers.importJson(JSON.stringify({ mcpServers: { [id]: {} } })), /reserved/)
  }
  for (const raw of ['{private-key', config({ command: 'node' }), config({ type: 'stdio' }), config({ url: 'file:///private-key' })]) {
    await assert.rejects(servers.importJson(raw), err => !err.message.includes('private-key'))
  }
  assert.equal(secrets.size, 0)
})
