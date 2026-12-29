#!/usr/bin/env node
// 计划设置页 UI 实测：流程图渲染、角色阶段标签、模型下拉向下展开（被设置窗口裁切则失败）。
// Usage: node scripts/e2e-plan-settings.mjs
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(root, 'package.json'))
const electron = require('electron')
const WebSocket = require('ws')

const userDataDir = mkdtempSync(join(tmpdir(), 'oh-plan-settings-'))
const pagePort = 9354
const backend = createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.url.endsWith('/me')) {
    res.end(JSON.stringify({ userId: 'u1', name: '测试用户', apiKeyName: 'plan-key' }))
    return
  }
  if (req.url.endsWith('/models')) {
    res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }, { id: 'deepseek-v4' }, { id: 'qwen3.8-max' }] }))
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
  await evaluate(`(async () => { await window.api.invoke('auth:login', 'oh_plan_test_key'); return true })()`)
  await evaluate('location.reload(); true')
  await sleep(1500)
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await sleep(600); return true })()`)

  // ---------- 1. 流程图与角色阶段标签
  const s1 = await evaluate(`(async () => { ${HELPERS}
    q('.foot-user')?.click();
    const settingsBtn = await waitFor(() => byText('.account-menu .menu-row', '设置'));
    settingsBtn?.click();
    const nav = await waitFor(() => byText('.settings-nav-item', '计划'));
    if (!nav) return { ok: false, why: 'no plan nav' };
    nav.click();
    await sleep(500);
    return {
      ok: true,
      phases: qa('.plan-flow-phase-title').map((n) => n.textContent),
      steps: qa('.plan-flow-step-name').map((n) => n.textContent),
      roles: qa('.plan-flow-role').length,
      parallel: qa('.plan-flow-par').length,
      gates: qa('.plan-flow-gate').length,
      loopTag: qa('.plan-flow-loop-tag').length,
      legend: qa('.plan-flow-legend-item').length,
      stageTags: qa('.plan-role-stages').map((n) => n.textContent),
      roleRows: qa('.plan-role').length,
      authorFollow: qa('.plan-role-follow').length,
      authorPicker: qa('.plan-role')[0]?.querySelector('.model-picker-trigger') ? 1 : 0,
      otherPickers: qa('.plan-role').slice(1).filter((n) => n.querySelector('.model-picker-trigger')).length,
    };
  })()`)
  check('流程图渲染 4 个阶段', s1?.ok && s1.phases.length === 4, JSON.stringify(s1?.phases))
  check('流程图含 12 个步骤', s1?.steps?.length === 12, JSON.stringify(s1?.steps))
  check('三处并行（双审/双签/冷读）', s1?.parallel === 3, `parallel=${s1?.parallel}`)
  check('3 处需你决策标记 + 1 个回环标记', s1?.gates === 3 && s1?.loopTag === 1, JSON.stringify({ gates: s1?.gates, loop: s1?.loopTag }))
  check('图例 6 项（5 类执行主体 + 需你决策）', s1?.legend === 6, `legend=${s1?.legend}`)
  check('6 个角色行都有阶段标签', s1?.stageTags?.length === 6 && s1.stageTags.every((t) => t.length > 0), JSON.stringify(s1?.stageTags))
  check('作者行只读跟随输入框，其余 5 行可选模型', s1?.authorFollow === 1 && s1?.authorPicker === 0 && s1?.otherPickers === 5, JSON.stringify({ follow: s1?.authorFollow, authorPicker: s1?.authorPicker, others: s1?.otherPickers }))

  // ---------- 2. 模型下拉向下展开，且不被设置窗口裁切
  const s2 = await evaluate(`(async () => { ${HELPERS}
    const role = qa('.plan-role')[1];
    role.scrollIntoView({ block: 'center' });
    await sleep(200);
    const trigger = role.querySelector('.model-picker-trigger');
    const tr = trigger.getBoundingClientRect();
    trigger.click();
    const panel = await waitFor(() => q('.model-picker-panel'), 3000);
    if (!panel) return { ok: false, why: 'no panel' };
    const pr = panel.getBoundingClientRect();
    const win = q('.settings-window').getBoundingClientRect();
    const content = q('.settings-content');
    const rows = qa('.model-picker-row').length;
    const empty = q('.model-picker-empty')?.textContent ?? '';
    // 面板渲染在 portal 里，点 body 空白处（触发器之外）应关闭。
    const closed = !q('.model-picker-panel');
    const stillOpen = q('.model-picker-panel') !== null;
    document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await sleep(200);
    const closedByOutside = !q('.model-picker-panel');
    return {
      ok: true,
      triggerBottom: Math.round(tr.bottom),
      panelTop: Math.round(pr.top),
      panelBottom: Math.round(pr.bottom),
      winBottom: Math.round(win.bottom),
      contentBottom: Math.round(content.getBoundingClientRect().bottom),
      below: pr.top >= tr.bottom,
      withinWindow: pr.bottom <= win.bottom + 1,
      rows,
      empty,
      stillOpen,
      closedByOutside,
    };
  })()`)
  check('模型面板在触发器下方展开', s2?.ok && s2.below === true, JSON.stringify(s2))
  check('面板未被设置窗口裁切', s2?.withinWindow === true, `panelBottom=${s2?.panelBottom} winBottom=${s2?.winBottom}`)
  check('面板可交互且点外部关闭', s2?.stillOpen === true && s2?.closedByOutside === true && (s2?.rows > 0 || s2?.empty.length > 0))

  // ---------- 3. 最底部角色行也能向下展开（空间不足时自动上翻）
  const s3 = await evaluate(`(async () => { ${HELPERS}
    const role = qa('.plan-role')[5];
    role.scrollIntoView({ block: 'end' });
    await sleep(300);
    const trigger = role.querySelector('.model-picker-trigger');
    const tr = trigger.getBoundingClientRect();
    trigger.click();
    const panel = await waitFor(() => q('.model-picker-panel'), 3000);
    if (!panel) return { ok: false, why: 'no panel' };
    await sleep(200);
    const pr = panel.getBoundingClientRect();
    const inView = pr.top >= 0 && pr.bottom <= window.innerHeight + 1;
    document.body.click();
    await sleep(150);
    return { ok: true, panelTop: Math.round(pr.top), panelBottom: Math.round(pr.bottom), vh: window.innerHeight, inView, triggerTop: Math.round(tr.top) };
  })()`)
  check('末尾角色行的面板完整可见（自动上翻）', s3?.ok && s3.inView === true, JSON.stringify(s3))

  // ---------- 4. 截图留档
  await evaluate(`(async () => { ${HELPERS}
    q('.settings-content').scrollTop = 0;
    await sleep(300);
    return true;
  })()`)
  const shot = await page.send('Page.captureScreenshot', { format: 'png' })
  const shotPath = join(tmpdir(), 'oh-plan-settings.png')
  writeFileSync(shotPath, Buffer.from(shot.data, 'base64'))
  console.log(`截图: ${shotPath}`)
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
