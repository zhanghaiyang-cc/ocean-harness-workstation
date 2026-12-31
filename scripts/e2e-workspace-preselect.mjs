#!/usr/bin/env node
// Verifies new-session workspace preselection rules against a real Electron UI.
// The native folder picker and the model catalog are stubbed from the MAIN
// process inspector (no DSH runtime is needed), so product code stays untouched
// and the real renderer/IPC path is exercised.
//
// Usage: node scripts/e2e-workspace-preselect.mjs
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(root, 'package.json'))
const electron = require('electron')
const WebSocket = require('ws')

const userDataDir = mkdtempSync(join(tmpdir(), 'oh-wsverify-'))
const pagePort = 9333
const mainPort = 9335
const child = spawn(
  electron,
  [`--inspect=${mainPort}`, '.', `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${pagePort}`],
  { cwd: root, env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] },
)
let appOut = ''
child.stdout.on('data', (d) => (appOut += d))
child.stderr.on('data', (d) => (appOut += d))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function findTarget(port) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = list.find((t) => t.webSocketDebuggerUrl && (t.type === 'page' || t.type === 'node' || !t.type))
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
  const ready = new Promise((res, rej) => {
    ws.once('open', res)
    ws.once('error', rej)
  })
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
  results.push({ name, pass, detail })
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
  const label = () => (q('.ws-trigger')?.textContent ?? '').replace(/[⌄⌃]/g, '').trim();
  const clickText = (sel, text) => {
    const el = [...document.querySelectorAll(sel)].find((n) => n.textContent?.includes(text));
    el?.click(); return !!el;
  };
  const rowByTitle = (t) => [...document.querySelectorAll('.task-item')]
    .find((n) => n.querySelector('.task-title')?.textContent?.trim() === t);
  const setVal = (el, v) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const waitFor = async (fn, ms = 6000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); }
    return null;
  };
`

try {
  // --- Wait for the first window (runtime already registered its handlers),
  // then replace the model catalog and stub the native folder dialog.
  const t = await findTarget(pagePort)
  page = connect(t.webSocketDebuggerUrl)
  await page.ready
  await page.send('Runtime.enable')

  const mainTarget = await findTarget(mainPort)
  const mainCdp = connect(mainTarget.webSocketDebuggerUrl)
  await mainCdp.ready
  await mainCdp.send('Runtime.enable')
  const stub = await mainCdp.send('Runtime.evaluate', {
    expression: `(async () => {
      const { createRequire } = process.getBuiltinModule('module');
      const electron = createRequire(process.cwd() + '/package.json')('electron');
      globalThis.__pickQueue = [];
      Object.defineProperty(electron.dialog, 'showOpenDialog', {
        configurable: true, writable: true,
        value: async () => {
          const next = globalThis.__pickQueue?.shift();
          const paths = Array.isArray(next) ? next : [next ?? '/tmp/oh-ws-x'];
          return { canceled: false, filePaths: paths };
        },
      });
      electron.ipcMain.removeHandler('task:modelChoices');
      electron.ipcMain.handle('task:modelChoices', () => [{
        id: 'model',
        options: [{ group: 'fake', name: 'Fake', options: [{ value: JSON.stringify(['fake', 'fake-model']), name: 'fake-model' }] }],
      }]);
      return true;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })
  if (stub.exceptionDetails) throw new Error(stub.exceptionDetails.exception?.description)

  const setQueue = async (paths) => {
    const r = await mainCdp.send('Runtime.evaluate', {
      expression: `(globalThis.__pickQueue = ${JSON.stringify(paths)}, globalThis.__pickQueue.join(','))`,
      returnByValue: true,
    })
    return r.result.value
  }

  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await sleep(1000); return true })()`)

  // ---------- Scenario 1: 空态新建会话 → 默认工作区（空）
  const s1 = await evaluate(`(async () => { ${HELPERS}
    clickText('.empty-state .primary', '新建会话');
    await waitFor(() => q('.ws-picker'));
    await sleep(300);
    return { label: label() };
  })()`)
  check('空态新建会话 → 默认工作区（空）', s1.label === '选择工作区', `实际 "${s1.label}"`)

  // ---------- Scenario 2: 新会话页弹层新建工作区 → 自动切到新建项
  await setQueue(['/tmp/oh-ws-a'])
  const s2 = await evaluate(`(async () => { ${HELPERS}
    q('.ws-trigger')?.click();
    await sleep(250);
    clickText('.ws-menu-row', '新建工作区');
    await waitFor(() => q('.sheet'));
    clickText('.folder-drop', '点击添加');
    const named = await waitFor(() => q('.sheet .field input')?.value === 'oh-ws-a' && q('.sheet .field input'));
    setVal(q('.sheet .field input'), 'ocean_harness');
    await sleep(200);
    clickText('.sheet-actions button', '创建');
    const closed = await waitFor(() => !q('.sheet'));
    await sleep(300);
    return { named: !!named, closed: !!closed, label: label() };
  })()`)
  check('弹层创建后自动选中新工作区', s2.label === 'ocean_harness', `触发按钮 "${s2.label}"`)
  check('创建弹窗已关闭', s2.closed)

  await setQueue(['/tmp/oh-ws-b'])
  const s3 = await evaluate(`(async () => { ${HELPERS}
    q('.ws-trigger')?.click();
    await sleep(250);
    clickText('.ws-menu-row', '新建工作区');
    await waitFor(() => q('.sheet'));
    clickText('.folder-drop', '点击添加');
    const filled = await waitFor(() => q('.sheet .field input')?.value);
    const rawName = q('.sheet .field input')?.value ?? null;
    clickText('.sheet-actions button', '创建');
    const closed = await waitFor(() => !q('.sheet'));
    await sleep(400);
    const after = [...document.querySelectorAll('.ws-menu-row')].map((n) => n.textContent?.trim());
    return { filled: !!filled, rawName, closed: !!closed, label: label(),
      triggerRaw: q('.ws-trigger')?.textContent ?? null,
      wsNames: (await window.api.invoke('ws:list')).map((w) => w.name) };
  })()`)
  check('再次创建 → 切到最新的工作区', s3.label === 'oh-ws-b',
    `触发按钮 "${s3.label}" 输入 "${s3.rawName}" 列表 ${JSON.stringify(s3.wsNames)}`)

  // ---------- Scenario 3b: 多选文件夹一次添加多个，重复项被跳过
  await setQueue([['/tmp/oh-ws-m1', '/tmp/oh-ws-m2', '/tmp/oh-ws-m1']])
  const s3b = await evaluate(`(async () => { ${HELPERS}
    q('.ws-trigger')?.click();
    await sleep(250);
    clickText('.ws-menu-row', '新建工作区');
    await waitFor(() => q('.sheet'));
    clickText('.folder-drop', '点击添加');
    await waitFor(() => document.querySelectorAll('.sheet .source-row').length === 2);
    const titles = [...document.querySelectorAll('.sheet .source-row .task-title')].map((n) => n.textContent?.trim());
    const autoName = q('.sheet .field input')?.value ?? null;
    setVal(q('.sheet .field input'), 'oh-ws-multi');
    await sleep(150);
    clickText('.sheet-actions button', '创建');
    const closed = await waitFor(() => !q('.sheet'));
    await sleep(400);
    const saved = (await window.api.invoke('ws:list')).find((w) => w.name === 'oh-ws-multi') ?? null;
    return { titles, autoName, closed: !!closed, paths: saved?.paths ?? null };
  })()`)
  check('多选文件夹 → 一次添加多个且去重', s3b.closed &&
    JSON.stringify(s3b.titles) === JSON.stringify(['oh-ws-m1', 'oh-ws-m2']) &&
    s3b.autoName === 'oh-ws-m1' &&
    JSON.stringify(s3b.paths) === JSON.stringify(['/tmp/oh-ws-m1', '/tmp/oh-ws-m2']),
    `行 ${JSON.stringify(s3b.titles)}，自动命名 "${s3b.autoName}"，落库 ${JSON.stringify(s3b.paths)}`)

  // ---------- Seed a model provider so task creation can resolve a route.
  await evaluate(`(async () => window.api.invoke('settings:update', { providers: [{ id: 'fake', displayName: 'Fake', api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'WORKSTATION_FAKE_API_KEY', models: ['fake-model'] }] }))()`)

  // ---------- Seed sessions and reload so the rail reflects them.
  await evaluate(`(async () => { ${HELPERS}
    const list = await window.api.invoke('ws:list');
    const a = list.find((w) => w.name === 'ocean_harness');
    const b = list.find((w) => w.name === 'oh-ws-b');
    const mk = (workspaceId, title) => window.api.invoke('task:create', {
      workspaceId, title, goal: 'g', model: null, mcpServerIds: [],
    });
    await mk(a.id, '会话A'); await sleep(250);
    await mk(b.id, '会话B'); await sleep(250);
    await mk(null, '无工作区会话'); await sleep(250);
    return (await window.api.invoke('task:list')).length;
  })()`)
  await evaluate('location.reload(); true')
  await sleep(1500)
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await waitFor(() => q('.task-item')); await sleep(600); return true })()`)

  // ---------- Scenario 4: 当前会话 B → 新建会话继承 B 的工作区
  const s4 = await evaluate(`(async () => { ${HELPERS}
    rowByTitle('会话B')?.querySelector('.task-main')?.click();
    await sleep(900);
    clickText('.nav-item', '新建任务');
    await waitFor(() => q('.ws-picker'));
    await sleep(400);
    return { label: label() };
  })()`)
  check('当前会话属于 B → 新建会话预选 B', s4.label === 'oh-ws-b', `实际 "${s4.label}"`)

  // ---------- Scenario 5: 当前会话无工作区 → 新建会话为默认工作区
  const s5 = await evaluate(`(async () => { ${HELPERS}
    clickText('.topbar .doc-title', '会话')?.valueOf;
    rowByTitle('无工作区会话')?.querySelector('.task-main')?.click();
    await sleep(900);
    clickText('.nav-item', '新建任务');
    await waitFor(() => q('.ws-picker'));
    await sleep(400);
    return { label: label() };
  })()`)
  check('当前会话无工作区 → 新建会话为默认工作区', s5.label === '选择工作区', `实际 "${s5.label}"`)

  // ---------- Scenario 6: 侧栏新建工作区不改变后续“继承当前会话”规则
  // (当前在一个无工作区会话上；从侧栏建工作区后，新建会话仍应为空)
  await setQueue(['/tmp/oh-ws-c'])
  const s6 = await evaluate(`(async () => { ${HELPERS}
    clickText('.sidebar-body .nav-item', '＋新建工作区');
    await waitFor(() => q('.sheet'));
    clickText('.folder-drop', '点击添加');
    await waitFor(() => q('.sheet .field input')?.value);
    clickText('.sheet-actions button', '创建');
    const closed = await waitFor(() => !q('.sheet'));
    await sleep(400);
    clickText('.nav-item', '新建任务');
    await waitFor(() => q('.ws-picker'));
    await sleep(400);
    return { closed: !!closed, label: label() };
  })()`)
  check('侧栏新建工作区 → 新建会话仍继承当前会话（空）', s6.label === '选择工作区', `实际 "${s6.label}"`)

  // ---------- Scenario 7: 手动切换后创建，按所选工作区落库
  const s7 = await evaluate(`(async () => { ${HELPERS}
    q('.ws-trigger')?.click();
    await sleep(250);
    const pick = [...document.querySelectorAll('.ws-menu-row')].find((n) => n.textContent?.includes('oh-ws-c'));
    pick?.click();
    await sleep(300);
    const picked = label();
    const before = (await window.api.invoke('task:list')).map((t) => t.id);
    const goal = q('.composer-card textarea');
    setVal(goal, '验证工作区落库');
    await sleep(200);
    const sendBtn = q('.composer-bar .icon-btn.send');
    const sendDisabled = sendBtn?.disabled ?? null;
    sendBtn?.click();
    const cleared = await waitFor(() => !q('.ws-picker'), 8000);
    await sleep(800);
    const tasks = await window.api.invoke('task:list');
    const fresh = tasks.find((t) => !before.includes(t.id)) ?? null;
    const ws = fresh ? (await window.api.invoke('ws:list')).find((w) => w.id === fresh.workspaceId) : null;
    return { picked, sendDisabled, leftNewSession: !!cleared,
      freshTitle: fresh?.title ?? null, freshWs: fresh?.workspaceId ?? null, wsName: ws?.name ?? null };
  })()`)
  check('手动选择的工作区随新会话落库', s7.wsName === 'oh-ws-c',
    `实际 "${s7.wsName}"（选择时 "${s7.picked}"，新任务 "${s7.freshTitle}", 发送禁用=${s7.sendDisabled}, 离开新会话页=${s7.leftNewSession}）`)

  // ---------- Scenario 8: 当前会话的工作区被归档 → 新建会话落回默认工作区
  // Archiving goes through the real workspace menu so the renderer state (not
  // just the store file) reflects it, matching what a user experiences.
  const s8 = await evaluate(`(async () => { ${HELPERS}
    rowByTitle('会话A')?.querySelector('.task-main')?.click();
    await sleep(900);
    const group = [...document.querySelectorAll('.ws-group')]
      .find((n) => n.querySelector('.ws-group-row .task-title')?.textContent?.trim() === 'ocean_harness');
    group?.querySelector('.ws-edit')?.click();
    await sleep(300);
    clickText('.session-menu .menu-row', '归档');
    await waitFor(() => ![...document.querySelectorAll('.ws-group')]
      .some((n) => n.querySelector('.task-title')?.textContent?.trim() === 'ocean_harness'), 6000);
    await sleep(400);
    clickText('.sidebar-body .nav-item', '新建任务');
    await waitFor(() => q('.ws-picker'));
    await sleep(400);
    q('.ws-trigger')?.click();
    await sleep(250);
    const menuNames = [...document.querySelectorAll('.ws-menu-row')].map((n) => n.textContent?.trim());
    q('.ws-trigger')?.click();
    await sleep(150);
    return { label: label(), menuNames };
  })()`)
  check('当前会话的工作区被归档 → 新建会话落回默认工作区',
    s8.label === '选择工作区' && !s8.menuNames.some((n) => n?.includes('ocean_harness')),
    `实际 "${s8.label}"，菜单 ${JSON.stringify(s8.menuNames)}`)

  const failed = results.filter((r) => !r.pass)
  console.log(failed.length ? `\n✗ ${failed.length} 项失败` : '\n✓ 全部通过')
  process.exitCode = failed.length ? 1 : 0
} catch (error) {
  console.error('脚本异常:', error?.message ?? error)
  console.error(appOut.slice(-2000))
  process.exitCode = 1
} finally {
  try { await evaluate('window.close()') } catch {}
  child.kill('SIGKILL')
  await sleep(500)
  rmSync(userDataDir, { recursive: true, force: true })
  process.exit(process.exitCode ?? 0)
}