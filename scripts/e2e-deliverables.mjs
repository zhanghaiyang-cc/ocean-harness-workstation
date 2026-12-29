/**
 * End-to-end proof of the deliverable path, with no API key.
 *
 * ACP's wire carries only text and image blocks, so a file the agent produced
 * never reaches the workstation on its own. This drives the real DSH child with
 * the repo's fake LLM calling `present`, and asserts the tap plugin reports the
 * declared file over the loopback sink.
 *
 * Run: node scripts/e2e-deliverables.mjs
 */
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const home = mkdtempSync(join(tmpdir(), 'oh-p4-home-'))
const cwd = mkdtempSync(join(tmpdir(), 'oh-p4-ws-'))
writeFileSync(join(cwd, 'report.md'), '# 报表\n')

const seen = []
const sink = createServer((req, res) => {
  let body = ''
  req.on('data', (d) => { body += d })
  req.on('end', () => { seen.push({ auth: req.headers.authorization, body }); res.writeHead(202).end() })
})
await new Promise((r) => sink.listen(0, '127.0.0.1', r))
const sinkPort = sink.address().port

mkdirSync(join(home, 'plugins', 'oh-deliverable-tap'), { recursive: true })
writeFileSync(join(home, 'plugins', 'oh-deliverable-tap', 'package.json'), JSON.stringify({ name: 'oh-deliverable-tap', version: '0.1.0', private: true, type: 'module', main: 'index.mjs' }))
// Reuse the exact generated plugin source the app ships.
const { ensureDeliverablePlugin } = await import(join(root, 'src/main/services/files/DeliverableTapPlugin.ts'))
const entry = ensureDeliverablePlugin(home)

const llmPort = 4390 + Math.floor(Math.random() * 50)
const llm = spawn(process.execPath, [join(root, 'scripts/fake-llm.mjs')], {
  env: {
    ...process.env,
    FAKE_LLM_PORT: String(llmPort),
    FAKE_TOOL: 'present',
    FAKE_ARGS: JSON.stringify({ files: [{ path: 'report.md', description: '报表' }] }),
    FAKE_SCHEMA: JSON.stringify({ type: 'object', properties: { files: { type: 'array' } } }),
  },
  stdio: 'pipe',
})
let llmErr = ''
llm.stderr.on('data', (d) => { llmErr += d })
await new Promise((r) => setTimeout(r, 1200))

const patch = join(home, 'probe.patch.yml')
writeFileSync(patch, `- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      fake:
        displayName: Fake
        api: openai-completions
        baseURL: 'http://127.0.0.1:${llmPort}/v1'
        apiKeyEnv: FAKE_KEY
        models:
          - id: fake-model
- insert:
    - id: present
      name: '@deepseek-ai/dsh-tool-present'
    - id: oh-deliverable-tap
      name: '${entry}'
      config:
        url: 'http://127.0.0.1:${sinkPort}/deliverables'
        token: 'probe-token'
`)
const child = spawn(process.execPath, [join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), '--profile', 'acp', '--patch', patch], {
  cwd, env: { ...process.env, DSH_HOME: home, FAKE_KEY: 'fake' }, stdio: ['pipe', 'pipe', 'pipe'],
})
let out = '', err = ''
child.stdout.on('data', (d) => { out += d })
child.stderr.on('data', (d) => { err += d })
const send = (o) => child.stdin.write(JSON.stringify(o) + '\n')
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
/** Wait until `test` passes, so the probe never races the child's cold start. */
async function until(test, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (test()) return true
    await new Promise((r) => setTimeout(r, 150))
  }
  console.log(`✖ 等待超时：${label}`)
  return false
}

let sessionId = null
await until(() => out.includes('"id":1'), 'initialize 回复')
send({ jsonrpc: '2.0', id: 9, method: 'session/new', params: { cwd, mcpServers: [] } })
await until(() => /"sessionId":"([^"]+)"/.test(out), 'session/new 回复')
sessionId = /"sessionId":"([^"]+)"/.exec(out)[1]
// The ACP default route has no key here; switch to the fake provider first.
send({ jsonrpc: '2.0', id: 2, method: 'session/set_config_option', params: { sessionId, configId: 'model', value: JSON.stringify(['fake', 'fake-model']) } })
await until(() => out.includes('"id":2'), '模型切换回复')
send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: '交付 report.md' }] } })
await until(() => out.includes('"id":3') || seen.length > 0, '本轮结束', 30000)
// The tap posts asynchronously; give the loopback request a moment to land.
await new Promise((r) => setTimeout(r, 800))
{
  const results = []
  const check = (name, ok, detail = '') => {
    results.push(ok)
    console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`)
  }
  try {
    check('present 出现在 ACP 工具调用里', out.includes('"title":"present"'))
    check('工具调用完成', out.includes('"status":"completed"') && out.includes('Presented '))
    check('插件上报了交付事件', seen.length === 1, `${seen.length} 条`)
    const payload = seen[0] ? JSON.parse(seen[0].body) : null
    check('上报携带 bearer token', seen[0]?.auth === 'Bearer probe-token')
    check('事件类型为 deliverables', payload?.type === 'deliverables')
    check('文件路径已解析为绝对路径', payload?.files?.[0]?.path?.startsWith('/') === true, payload?.files?.[0]?.path)
    check('保留模型给的描述', payload?.files?.[0]?.description === '报表')
    check('会话 id 与 ACP 一致', payload?.sessionId === sessionId)
  } finally {
    child.kill('SIGTERM'); llm.kill('SIGTERM'); sink.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
  const failed = results.filter((ok) => !ok).length
  console.log(`\n${results.length - failed}/${results.length} 通过`)
  if (failed > 0) {
    console.log('--- stdout tail ---')
    console.log(out.slice(-1500))
    console.log('--- stderr tail ---')
    console.log(err.split('\n').filter(Boolean).slice(-8).join('\n'))
  }
  process.exit(failed === 0 ? 0 : 1)
}
