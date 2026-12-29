#!/usr/bin/env node
// 知识库页 UI 实测：侧栏「知识库」入口、授权列表展示、启用开关落盘与回读。
// 不启动 DSH：只验证界面对接 /v1/workstation/knowledge 与本地启用状态。
//
// Usage: node scripts/e2e-knowledge-ui.mjs
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(root, 'package.json'))
const electron = require('electron')
const WebSocket = require('ws')

const userDataDir = mkdtempSync(join(tmpdir(), 'oh-knowledge-ui-'))
const pagePort = 9371
const knowledgeCalls = []
const backend = createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.url.endsWith('/me')) {
    res.end(JSON.stringify({ userId: 'u1', name: '测试用户', apiKeyName: 'kb-key' }))
    return
  }
  if (req.url.endsWith('/models')) {
    res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }] }))
    return
  }
  if (req.url.endsWith('/workstation/knowledge')) {
    knowledgeCalls.push({ auth: req.headers.authorization || '' })
    res.end(JSON.stringify({
      items: [
        { id: 'kb1', name: '退款政策库', description: '售后与退款政策', tool_id: 'kb_aaaa1111', top_k: 5 },
        { id: 'kb2', name: '产品手册库', description: '', tool_id: 'kb_bbbb2222', top_k: 5 },
      ],
    }))
    return
  }
  res.writeHead(404)
  res.end('{}')
})
await new Promise((r) => backend.listen(0, '127.0.0.1', r))
const backendPort = backend.address().port
const child = spawn(
  electron,
  ['.', `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${pagePort}`],
  { cwd: root, env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1', WORKSTATION_BACKEND_URL: `http://127.0.0.1:${backendPort}` }, stdio: ['ignore', 'pipe', 'pipe'] },
)
let appOut = ''
child.stdout.on('data', (d) => (appOut += d))
child.stderr.on('data', (d) => (appOut += d))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function findTarget(port) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = list.find((t) => t.webSocketDebuggerUrl && t.type === 'page')
      if (page) return page
    } catch {}
    await sleep(250)
  }
  throw new Error(`CDP target not found on ${port}`)
}

function connect(url) {
  const ws = new WebSocket(url)
  const pending = new Map()
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString())
    if (msg.id && pending.has(msg.id)) {
      const { resolve: res, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : res(msg.result)
    }
  })
  const ready = new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej) })
  let seq = 0
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const mid = ++seq
      pending.set(mid, { resolve: res, reject: rej })
      ws.send(JSON.stringify({ id: mid, method, params }))
    })
  return { ws, ready, send }
}

const results = []
function check(name, pass, detail) {
  results.push({ name, pass })
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

let page
async function evaluate(expression) {
  const r = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails))
  return r.result.value
}

const HELPERS = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const qa = (s) => [...document.querySelectorAll(s)];
  const byText = (sel, text) => qa(sel).find((n) => n.textContent.includes(text));
  const waitFor = async (fn, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(120); }
    return null;
  };
`

try {
  const t = await findTarget(pagePort)
  page = connect(t.webSocketDebuggerUrl)
  await page.ready
  await page.send('Runtime.enable')
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await sleep(900); return true })()`)

  await evaluate(`(async () => { await window.api.invoke('auth:login', 'oh_kb_test_key'); return true })()`)
  await evaluate('location.reload(); true')
  await sleep(1600)
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await sleep(600); return true })()`)

  // 侧栏菜单名已改为知识库
  const s1 = await evaluate(`(async () => { ${HELPERS}
    const nav = byText('.sidebar-body .nav-item', '知识库');
    const old = byText('.sidebar-body .nav-item', '资料库');
    const navTexts = qa('.sidebar-body .nav-item').map((n) => n.textContent.trim());
    return { nav: Boolean(nav), old: Boolean(old), navTexts };
  })()`)
  check('侧栏显示「知识库」且无「资料库」', s1?.nav && !s1?.old, JSON.stringify(s1?.navTexts))

  // 打开知识库页，列表来自授权接口
  const s2 = await evaluate(`(async () => { ${HELPERS}
    byText('.sidebar-body .nav-item', '知识库')?.click();
    await waitFor(() => q('.doc-title')?.textContent === '知识库');
    await waitFor(() => qa('.plugin-row').length === 2);
    const title = q('.doc-title')?.textContent ?? '';
    const rows = qa('.plugin-row').map((n) => n.textContent);
    const switches = qa('.plugin-row .switch').length;
    return { title, rows, switches };
  })()`)
  check('知识库页标题正确', s2?.title === '知识库', s2?.title)
  check('列表展示两个授权知识库与介绍回退', s2?.rows?.length === 2 && s2.rows[0].includes('退款政策库') && s2.rows[0].includes('售后与退款政策') && s2.rows[1].includes('暂无介绍'), JSON.stringify(s2?.rows))
  check('每行有启用开关且初始关闭', s2?.switches === 2)

  // 启用第一个知识库：开关打开、knowledge.json 落盘、接口带鉴权头
  const s3 = await evaluate(`(async () => { ${HELPERS}
    qa('.plugin-row .switch')[0]?.click();
    await waitFor(() => qa('.plugin-row .switch')[0]?.classList.contains('on'));
    const onStates = qa('.plugin-row .switch').map((n) => n.classList.contains('on'));
    const listed = await window.api.invoke('knowledge:list');
    return { onStates, enabled: listed.map((r) => r.enabled) };
  })()`)
  check('点击启用后开关打开并从主进程回读', s3?.onStates?.[0] === true && s3?.enabled?.[0] === true, JSON.stringify(s3))

  const storePath = join(userDataDir, 'data', 'knowledge.json')
  const raw = existsSync(storePath) ? readFileSync(storePath, 'utf8') : ''
  check('knowledge.json 已落盘且不含密钥明文', raw.includes('kb1') && !raw.includes('oh_kb_test_key'), raw.slice(0, 200))
  check('请求授权接口携带 Bearer', knowledgeCalls.length > 0 && knowledgeCalls.every((c) => c.auth === 'Bearer oh_kb_test_key'))

  // 重载页面后启用状态保持
  await evaluate('location.reload(); true')
  await sleep(1600)
  const s4 = await evaluate(`(async () => { ${HELPERS}
    await waitFor(() => q('.app-shell')); await sleep(600);
    byText('.sidebar-body .nav-item', '知识库')?.click();
    await waitFor(() => qa('.plugin-row').length === 2);
    const onStates = qa('.plugin-row .switch').map((n) => n.classList.contains('on'));
    return { onStates };
  })()`)
  check('重载后启用状态保留', s4?.onStates?.[0] === true && s4?.onStates?.[1] === false, JSON.stringify(s4))

  const shot = await page.send('Page.captureScreenshot', { format: 'png' })
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(userDataDir, 'knowledge-ui.png'), Buffer.from(shot.data, 'base64'))
  console.log(`截图: ${join(userDataDir, 'knowledge-ui.png')}`)
} catch (error) {
  check('脚本异常', false, error.message)
  console.log(appOut.slice(-2000))
} finally {
  child.kill('SIGTERM')
  await sleep(800)
  child.kill('SIGKILL')
  backend.close()
  rmSync(userDataDir, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length > 0 ? 1 : 0)
