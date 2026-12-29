#!/usr/bin/env node
// 验证修复：设置·计划页模型选择器
// 1) 点击后保持打开（含长时间等待）
// 2) 无关区域滚动不关闭，且面板跟随触发器重定位
// 3) 触发器被滚出容器/视口后关闭
// 4) SelectMenu（文档存放位置）同样行为
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(root, 'package.json'))
const electron = require('electron')
const WebSocket = require('ws')

const userDataDir = mkdtempSync(join(tmpdir(), 'oh-verify-'))
const pagePort = 9371
const backend = createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.url.endsWith('/me')) return res.end(JSON.stringify({ userId: 'u1', name: '测试用户', apiKeyName: 'k' }))
  if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }, { id: 'deepseek-v4' }, { id: 'qwen3.8-max' }] }))
  res.writeHead(404); res.end('{}')
})
await new Promise((r) => backend.listen(0, '127.0.0.1', r))
const backendPort = backend.address().port

const child = spawn(electron, ['.', `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${pagePort}`, '--window-size=1180,760'], {
  cwd: root,
  env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1', WORKSTATION_BACKEND_URL: `http://127.0.0.1:${backendPort}` },
  stdio: ['ignore', 'pipe', 'pipe'],
})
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
  throw new Error('no target')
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
  const send = (method, params = {}) => new Promise((res, rej) => {
    const mid = ++seq
    pending.set(mid, { resolve: res, reject: rej })
    ws.send(JSON.stringify({ id: mid, method, params }))
  })
  return { ready, send }
}

const results = []
const check = (name, pass, detail) => {
  results.push({ name, pass })
  console.log(`${pass ? '✓' : '✗'} ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`)
}

try {
  const t = await findTarget(pagePort)
  const page = connect(t.webSocketDebuggerUrl)
  await page.ready
  await page.send('Runtime.enable')
  const evaluate = async (expression) => {
    const r = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails))
    return r.result.value
  }
  const mouse = async (type, x, y, clickCount = 1) =>
    page.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount })
  const HELPERS = `
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const q = (s) => document.querySelector(s);
    const qa = (s) => [...document.querySelectorAll(s)];
    const byText = (sel, text) => qa(sel).find((n) => n.textContent.includes(text));
    const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(120); } return null; };
  `
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); return true })()`)
  await evaluate(`(async () => { await window.api.invoke('auth:login', 'oh_plan_test_key'); return true })()`)
  await evaluate('location.reload(); true')
  await sleep(1800)
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await sleep(600); return true })()`)

  // 进入 设置·计划
  await evaluate(`(async () => { ${HELPERS}
    q('.foot-user')?.click();
    (await waitFor(() => byText('.account-menu .menu-row', '设置')))?.click();
    await waitFor(() => byText('.settings-nav-item', '计划'));
    byText('.settings-nav-item', '计划')?.click();
    await sleep(700);
    return { ok: Boolean(q('.settings-window')) };
  })()`)

  // ---- 1. 点击后保持打开
  const s1 = await evaluate(`(async () => { ${HELPERS}
    const trig = qa('.plan-role .model-picker-trigger').find((n) => n.closest('.plan-role').textContent.includes('正确性审稿人'));
    trig.scrollIntoView({ block: 'center' });
    await sleep(300);
    const r = trig.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`)
  await mouse('mousePressed', s1.x, s1.y)
  await mouse('mouseReleased', s1.x, s1.y)
  await sleep(120)
  const openNow = await evaluate(`Boolean(document.querySelector('.model-picker-panel'))`)
  await sleep(3000)
  const openAfter3s = await evaluate(`Boolean(document.querySelector('.model-picker-panel'))`)
  check('点击后立即打开', openNow === true)
  check('3 秒后仍保持打开', openAfter3s === true)

  // ---- 2. 触发器所在容器滚动：面板保持打开并跟随触发器重定位
  const s2 = await evaluate(`(async () => { ${HELPERS}
    // 收尾上一阶段：Esc 关掉仍开着的面板
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await sleep(100);
    const openTrig = qa('.plan-role .model-picker-trigger').find((n) => n.closest('.plan-role').textContent.includes('正确性审稿人'));
    const sc = q('.settings-content');
    openTrig.scrollIntoView({ block: 'center' });
    await sleep(300);
    openTrig.click();
    await sleep(200);
    const p0 = q('.model-picker-panel');
    if (!p0) return { opened: false };
    const before = Math.round(p0.getBoundingClientRect().top);
    const trigBefore = Math.round(openTrig.getBoundingClientRect().bottom);
    sc.scrollTop += 40;
    await sleep(300);
    const p1 = q('.model-picker-panel');
    const panelAfter = p1 ? Math.round(p1.getBoundingClientRect().top) : null;
    const trigAfter = Math.round(openTrig.getBoundingClientRect().bottom);
    // 无关区域（左侧导航）伪造滚动：不应关闭
    q('.settings-nav').dispatchEvent(new Event('scroll'));
    await sleep(150);
    const afterUnrelated = Boolean(q('.model-picker-panel'));
    return { opened: true, before, panelAfter, trigBefore, trigAfter, afterUnrelated };
  })()`)
  check('触发器滚动后保持打开', s2?.opened === true && s2?.panelAfter !== null, s2)
  check('面板跟随触发器重定位', s2?.panelAfter === s2?.before - 40, { before: s2?.before, after: s2?.panelAfter })
  check('无关区域滚动不关闭', s2?.afterUnrelated === true)

  // ---- 3. 触发器被滚出可见区后关闭
  const s3 = await evaluate(`(async () => { ${HELPERS}
    const sc = q('.settings-content');
    // 滚回顶部：该行（位于中部的第三行）会被裁出内容区
    sc.scrollTop = 0;
    await sleep(300);
    const trig = qa('.plan-role .model-picker-trigger').find((n) => n.closest('.plan-role').textContent.includes('正确性审稿人'));
    const box = sc.getBoundingClientRect();
    const r = trig.getBoundingClientRect();
    return { open: Boolean(q('.model-picker-panel')), trigTop: Math.round(r.top), containerBottom: Math.round(box.bottom) };
  })()`)
  check('触发器滚出可见区后面板关闭', s3.open === false, s3)

  // ---- 4. SelectMenu（文档存放位置）
  const s4 = await evaluate(`(async () => { ${HELPERS}
    const sc = q('.settings-content');
    sc.scrollTop = sc.scrollHeight;
    await sleep(300);
    const sel = q('.plan-artifact-row .select-trigger');
    if (!sel) return { ok: false, why: 'no select trigger' };
    sel.scrollIntoView({ block: 'center' });
    await sleep(250);
    sel.click();
    await sleep(150);
    const opened = Boolean(q('.select-panel'));
    const nav = q('.settings-nav');
    nav.dispatchEvent(new Event('scroll'));
    await sleep(120);
    const afterUnrelated = Boolean(q('.select-panel'));
    // 点到选项：应选中并关闭
    const opt = qa('.select-option').find((n) => n.textContent.includes('项目中'));
    opt?.click();
    await sleep(200);
    const closed = !q('.select-panel');
    const label = q('.plan-artifact-row .select-trigger')?.textContent ?? '';
    return { ok: true, opened, afterUnrelated, closed, label };
  })()`)
  check('SelectMenu 打开保持', s4?.opened === true, s4)
  check('SelectMenu 无关滚动不关闭', s4?.afterUnrelated === true)
  check('SelectMenu 选中后关闭并更新', s4?.closed === true && s4?.label?.includes('项目中'), s4?.label)
} catch (e) {
  check('脚本异常', false, e.message)
  console.log(appOut.slice(-2000))
} finally {
  child.kill('SIGTERM')
  await sleep(700)
  child.kill('SIGKILL')
  backend.close()
  rmSync(userDataDir, { recursive: true, force: true })
}
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length > 0 ? 1 : 0)
