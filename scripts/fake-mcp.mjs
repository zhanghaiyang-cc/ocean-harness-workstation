#!/usr/bin/env node
/**
 * Minimal MCP stdio server used to verify the workstation actually hands MCP
 * configuration to DSH (rather than only storing it).
 *
 * Implements just enough of MCP over stdio: initialize + tools/list, so a
 * session that mounts it will see one tool. Never shipped in the app.
 */
let buffer = ''

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line) handle(line)
    newline = buffer.indexOf('\n')
  }
})

function handle(line) {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  const { id, method } = request
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-mcp', version: '0.0.1' },
      },
    })
    return
  }
  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'probe_echo',
            description: 'Echo a string back (verification fixture)',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
        ],
      },
    })
    return
  }
  if (method === 'notifications/initialized' || id === undefined) return
  send({ jsonrpc: '2.0', id, result: {} })
}

console.error('fake-mcp ready')