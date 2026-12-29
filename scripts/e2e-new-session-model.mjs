#!/usr/bin/env node
// Verifies that a new session preselects the model the current (or most recent)
// session used, instead of the saved default. The model catalog is stubbed from
// the MAIN process inspector, so no DSH runtime is needed.
//
// Usage: node scripts/e2e-new-session-model.mjs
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

const userDataDir = mkdtempSync(join(tmpdir(), 'oh-modelverify-'))
const pagePort = 9343
const mainPort = 9345
const child = spawn(
  electron,
  [`.`, `--inspect=${mainPort}`, `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${pagePort}`],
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
  const picked = () => q('.model-picker-name')?.textContent?.trim() ?? '';
  const pickedPerm = () => q('.perm-trigger-name')?.textContent?.trim() ?? '';
  const rowByTitle = (t) => [...document.querySelectorAll('.task-item')]
    .find((n) => n.querySelector('.task-title')?.textContent?.trim() === t);
  const clickText = (sel, text) => {
    const el = [...document.querySelectorAll(sel)].find((n) => n.textContent?.includes(text));
    el?.click(); return !!el;
  };
  const waitFor = async (fn, ms = 6000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); }
    return null;
  };
`

try {
  const t = await findTarget(pagePort)
  page = connect(t.webSocketDebuggerUrl)
  await page.ready
  await page.send('Runtime.enable')

  const mainTarget = await findTarget(mainPort)
  const mainCdp = connect(mainTarget.webSocketDebuggerUrl)
  await mainCdp.ready
  await mainCdp.send('Runtime.enable')
  const stub = await mainCdp.send('Runtime.evaluate', {
    expression: `(() => {
      const { createRequire } = process.getBuiltinModule('module');
      const electron = createRequire(process.cwd() + '/package.json')('electron');
      electron.ipcMain.removeHandler('task:modelChoices');
      electron.ipcMain.handle('task:modelChoices', () => [{
        id: 'model',
        options: [{ group: 'ocean-harness', name: 'ocean_harness', options: [
          { value: JSON.stringify(['ocean-harness', 'glm-4.6']), name: 'glm-4.6' },
          { value: JSON.stringify(['ocean-harness', 'deepseek-v4.1']), name: 'deepseek-v4.1' },
        ] }],
      }]);
      return true;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })
  if (stub.exceptionDetails) throw new Error(stub.exceptionDetails.exception?.description)

  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await sleep(800); return true })()`)

  // Seed: pool models + a saved default of glm-4.6, then two sessions.
  await evaluate(`(async () => window.api.invoke('settings:update', {
    providers: [{ id: 'ocean-harness', displayName: 'ocean_harness', api: 'openai-completions',
      baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'WORKSTATION_BACKEND_API_KEY',
      models: ['glm-4.6', 'deepseek-v4.1'], managed: true }],
    defaultModel: { provider: 'ocean-harness', model: 'glm-4.6' },
  }))()`)
  const seeded = await evaluate(`(async () => {
    const a = await window.api.invoke('task:create', { workspaceId: null, title: '旧会话', goal: 'g',
      model: { provider: 'ocean-harness', model: 'glm-4.6' }, mcpServerIds: [], permissionMode: 'ask' });
    await new Promise((r) => setTimeout(r, 400));
    const b = await window.api.invoke('task:create', { workspaceId: null, title: 'deepseek 会话', goal: 'g',
      model: { provider: 'ocean-harness', model: 'deepseek-v4.1' }, mcpServerIds: [], permissionMode: 'full' });
    return [a.id, b.id];
  })()`)
  if (seeded.length !== 2) throw new Error('seed failed')
  // tasks.json writes are debounced (200ms); let them land before the reload.
  await sleep(900)
  await evaluate('location.reload(); true')
  await sleep(1500)
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await waitFor(() => q('.task-item')); await sleep(800); return true })()`)

  // Scenario 1: the newest session (deepseek-v4.1) is the one on screen; a new
  // session must inherit it, not the saved default glm-4.6.
  const s1 = await evaluate(`(async () => { ${HELPERS}
    rowByTitle('deepseek 会话')?.querySelector('.task-main')?.click();
    await sleep(1200);
    clickText('.nav-item', '新建任务');
    await waitFor(() => q('.ws-picker'));
    await sleep(600);
    return { model: picked(), perm: pickedPerm() };
  })()`)
  check('新会话继承当前会话模型（deepseek-v4.1）', s1.model === 'deepseek-v4.1', `实际 "${s1.model}"`)
  check('新会话继承当前会话权限（完全访问）', s1.perm === '完全访问', `实际 "${s1.perm}"`)

  // Scenario 2: create it and confirm the task really stores that model.
  const s2 = await evaluate(`(async () => { ${HELPERS}
    const before = (await window.api.invoke('task:list')).map((x) => x.id);
    const box = q('.composer-card textarea');
    const setVal = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setVal(box, '继承模型验证');
    await sleep(200);
    q('.composer-bar .icon-btn.send')?.click();
    await waitFor(() => !q('.ws-picker'), 8000);
    await sleep(1000);
    const fresh = (await window.api.invoke('task:list')).find((x) => !before.includes(x.id));
    return { model: fresh?.model ?? null, perm: fresh?.permissionMode ?? null };
  })()`)
  check('用继承模型创建的会话落库正确',
    s2.model?.provider === 'ocean-harness' && s2.model?.model === 'deepseek-v4.1',
    `实际 ${JSON.stringify(s2.model)}`)
  check('用继承权限创建的会话落库正确', s2.perm === 'full', `实际 ${JSON.stringify(s2.perm)}`)

  // Scenario 3: with the glm session open, inheritance follows the screen.
  const s3 = await evaluate(`(async () => { ${HELPERS}
    rowByTitle('旧会话')?.querySelector('.task-main')?.click();
    await sleep(1200);
    clickText('.nav-item', '新建任务');
    await waitFor(() => q('.ws-picker'));
    await sleep(600);
    return { model: picked(), perm: pickedPerm() };
  })()`)
  check('切到另一会话后新会话跟随它（glm-4.6）', s3.model === 'glm-4.6', `实际 "${s3.model}"`)
  check('切到另一会话后新会话权限跟随它（每次询问）', s3.perm === '每次询问', `实际 "${s3.perm}"`)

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