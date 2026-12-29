#!/usr/bin/env node
/**
 * Fake OpenAI-compatible endpoint for end-to-end verification WITHOUT credentials.
 *
 * It exercises the real protocol path (streaming SSE, tool calls, tool results)
 * so we can prove the workstation handles them, while spending nothing. It is
 * a test fixture: never ship it inside the app.
 *
 * Behaviour: the first assistant turn asks to run one `bash` command; after it
 * sees the tool result it answers with plain text. That single round is enough
 * to trigger DSH's approval seam and stream real updates back to the client.
 */
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

const PORT = Number(process.env.FAKE_LLM_PORT ?? 4318)
let turns = 0

const TOOL_SPEC = [
  {
    type: 'function',
    function: {
      name: process.env.FAKE_TOOL ?? 'bash',
      description: 'Tool for verification',
      parameters: JSON.parse(process.env.FAKE_SCHEMA ?? '{}'),
    },
  },
]

function sseChunks(res, chunks) {
  // FAKE_SLOW holds the turn open before any byte is written: the workstation
  // sees a running turn long enough to queue behind it, and the payload below
  // is the one already proven to settle a DSH prompt.
  const hold = Number(process.env.FAKE_SLOW_MS ?? 0)
  const send = () => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  }
  if (hold > 0) {
    const timer = setTimeout(send, hold)
    res.on('close', () => clearTimeout(timer))
  } else send()
}

function base(id, extra) {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'fake-model',
    ...extra,
  }
}

createServer((req, res) => {
  if (req.url?.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'fake-model', object: 'model' }] }))
    return
  }
  if (!req.url?.endsWith('/chat/completions')) {
    res.writeHead(404).end('not found')
    return
  }

  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    let parsed = {}
    // Trace every request so verification can prove the model route was real.
    console.log(`REQ ${req.method} ${req.url} body=${body.length}b tools=${(() => { try { return (JSON.parse(body || '{}').tools ?? []).length } catch { return '?' } })()}`)
    try {
      parsed = JSON.parse(body || '{}')
    } catch {
      /* ignore */
    }
    if (process.env.FAKE_DUMP) {
      const fs = require('node:fs')
      const tools = (parsed.tools ?? []).map((t) => ({
        name: t.function?.name,
        params: t.function?.parameters,
      }))
      fs.writeFileSync(process.env.FAKE_DUMP, JSON.stringify(tools, null, 2))
    }
    const messages = parsed.messages ?? []
    // A tool result means the tool already ran: now produce the final answer.
    const toolMsgs = messages.filter((m) => m.role === 'tool')
    const sawTool = toolMsgs.length > 0
    // If the sandbox denied the write, retry once with escalated permissions —
    // that retry is what raises the human approval prompt inside DSH.
    const denied = toolMsgs.some((m) => String(m.content ?? '').includes('escalation available'))
    const id = `chatcmpl-fake-${++turns}`

    if (denied && !process.env.FAKE_RETRIED) {
      process.env.FAKE_RETRIED = '1'
      const args = JSON.parse(process.env.FAKE_ARGS ?? '{}')
      args.sandbox_permissions = 'workspace-write'
      args.justification = 'verify approval flow'
      sseChunks(res, [
        base(id, { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_2', type: 'function', function: { name: process.env.FAKE_TOOL ?? 'bash', arguments: '' } }] }, finish_reason: null }] }),
        base(id, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }, finish_reason: null }] }),
        base(id, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      ])
      return
    }

    if (!sawTool) {
      // Same assistant shape OpenAI uses: a tool_calls delta with finish_reason.
      sseChunks(res, [
        base(id, { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: process.env.FAKE_TOOL ?? 'bash', arguments: '' } }] }, finish_reason: null }] }),
        base(id, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: process.env.FAKE_ARGS ?? '{"command":"echo hi","description":"demo"}' } }] }, finish_reason: null }] }),
        base(id, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }),
      ])
      return
    }
    sseChunks(res, [
      base(id, { choices: [{ index: 0, delta: { role: 'assistant', content: '已完成本轮演示：' }, finish_reason: null }] }),
      base(id, { choices: [{ index: 0, delta: { content: '工具执行成功，命令已返回。' }, finish_reason: null }] }),
      base(id, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 } }),
    ])
  })
}).listen(PORT, '127.0.0.1', () => {
  console.log(`FAKE_LLM listening on http://127.0.0.1:${PORT}/v1`)
})

export const FAKE_TOOL_SPEC = TOOL_SPEC