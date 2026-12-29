#!/usr/bin/env node
// Verifies the composer "+" menu against a real Electron UI: the six entries,
// the 敬请期待 placeholders, and where the file dialog opens. The native file
// dialog is stubbed from the MAIN process inspector so the real renderer/IPC
// path is exercised without any DSH runtime.
//
// Usage: node scripts/e2e-attach-menu.mjs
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

const userDataDir = mkdtempSync(join(tmpdir(), 'oh-attach-verify-'))
const pagePort = 9343
const mainPort = 9345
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
  const rowByTitle = (t) => [...document.querySelectorAll('.task-item')]
    .find((n) => n.querySelector('.task-title')?.textContent?.trim() === t);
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

  // Stub the native file dialog in the main process and record every call.
  const mainTarget = await findTarget(mainPort)
  const mainCdp = connect(mainTarget.webSocketDebuggerUrl)
  await mainCdp.ready
  await mainCdp.send('Runtime.enable')
  const stub = await mainCdp.send('Runtime.evaluate', {
    expression: `(() => {
      const { createRequire } = process.getBuiltinModule('module');
      const electron = createRequire(process.cwd() + '/package.json')('electron');
      globalThis.__dialogCalls = [];
      globalThis.__pickQueue = [];
      Object.defineProperty(electron.dialog, 'showOpenDialog', {
        configurable: true, writable: true,
        value: async (options) => {
          globalThis.__dialogCalls.push(options ?? null);
          const next = globalThis.__pickQueue.shift();
          return next ? { canceled: false, filePaths: [next] } : { canceled: true, filePaths: [] };
        },
      });
      return true;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })
  if (stub.exceptionDetails) throw new Error(stub.exceptionDetails.exception?.description)

  const dialogCalls = async () => {
    const r = await mainCdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify(globalThis.__dialogCalls)',
      returnByValue: true,
    })
    return JSON.parse(r.result.value ?? '[]')
  }
  const setQueue = async (path) => {
    await mainCdp.send('Runtime.evaluate', {
      expression: `(globalThis.__pickQueue = [${JSON.stringify(path)}], true)`,
      returnByValue: true,
    })
  }
  const resetCalls = async () => {
    await mainCdp.send('Runtime.evaluate', {
      expression: '(globalThis.__dialogCalls = [], true)',
      returnByValue: true,
    })
  }

  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await sleep(900); return true })()`)

  // Seed: a fake provider so tasks resolve a model, one two-folder workspace
  // (shared parent) and one single-folder one.
  await evaluate(`(async () => window.api.invoke('settings:update', { providers: [{ id: 'fake', displayName: 'Fake', api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'WORKSTATION_FAKE_API_KEY', models: ['fake-model'] }] }))()`)
  await evaluate(`(async () => {
    const fake = { provider: 'fake', model: 'fake-model' };
    const multi = await window.api.invoke('ws:add', '多项目', ['/tmp/oh-attach/proj-a', '/tmp/oh-attach/proj-b']);
    const single = await window.api.invoke('ws:add', '单项目', ['/tmp/oh-attach/solo']);
    await window.api.invoke('task:create', { workspaceId: multi.id, title: '多项目会话', goal: 'g', model: fake, mcpServerIds: [] });
    await window.api.invoke('task:create', { workspaceId: single.id, title: '单项目会话', goal: 'g', model: fake, mcpServerIds: [] });
    await window.api.invoke('task:create', { workspaceId: null, title: '无工作区会话', goal: 'g', model: fake, mcpServerIds: [] });
    return true;
  })()`)
  await evaluate('location.reload(); true')
  await sleep(1500)
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.task-item')); await sleep(400); return true })()`)

  // ---------- Scenario 1: the menu lists the five entries.
  const s1 = await evaluate(`(async () => { ${HELPERS}
    rowByTitle('多项目会话')?.querySelector('.task-main')?.click();
    await waitFor(() => q('.attach-picker'));
    await sleep(400);
    q('.attach-picker .icon-btn')?.click();
    const rows = await waitFor(() => {
      const list = [...document.querySelectorAll('.attach-panel .attach-row')];
      return list.length === 5 ? list : null;
    });
    return { labels: (rows ?? []).map((n) => n.textContent?.trim()), open: !!q('.attach-panel') };
  })()`)
  check('「+」弹出五项菜单', s1.open && JSON.stringify(s1.labels) === JSON.stringify(['目标', '计划', '文件', '技能', '工具']),
    `实际 ${JSON.stringify(s1.labels)}`)

  // ---------- Scenario 2: placeholders show 敬请期待 and keep the menu open.
  const s2 = await evaluate(`(async () => { ${HELPERS}
    [...document.querySelectorAll('.attach-panel .attach-row')].find((n) => n.textContent?.includes('目标'))?.click();
    const tip = await waitFor(() => q('.attach-soon'));
    const stillOpen = !!q('.attach-panel');
    return { tip: tip?.textContent?.trim() ?? null, stillOpen };
  })()`)
  check('点击未上线项提示「敬请期待」', s2.tip?.includes('敬请期待') === true && s2.stillOpen,
    `提示 "${s2.tip}"，菜单保持=${s2.stillOpen}`)

  // ---------- Scenario 2b: 技能 / 工具 drill into a pickable list, not a manage sheet.
  const drill = async (label) => evaluate(`(async () => { ${HELPERS}
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await sleep(200);
    q('.attach-picker .icon-btn')?.click();
    await waitFor(() => q('.attach-panel .attach-row'));
    const rows = [...document.querySelectorAll('.attach-panel .attach-row')];
    rows.find((n) => n.textContent?.trim() === ${JSON.stringify(label)})?.click();
    const titleEl = await waitFor(() => q('.attach-list-title'));
    const title = titleEl?.textContent?.trim() ?? null;
    const emptyEl = await waitFor(() => q('.attach-list-empty'));
    const menuOpen = !!q('.attach-panel');
    const hasBack = !!q('.attach-list-head button');
    const empty = emptyEl?.textContent?.trim() ?? null;
    const items = document.querySelectorAll('.attach-item').length;
    return { title, menuOpen, hasBack, empty, items, sheet: !!q('.capability-sheet') };
  })()`)
  const s2b = await drill('技能')
  check('点击「技能」在菜单内打开技能列表',
    s2b.title === '选择技能' && s2b.menuOpen && s2b.hasBack && s2b.sheet === false,
    `标题="${s2b.title}"，菜单开=${s2b.menuOpen}，返回=${s2b.hasBack}，条目=${s2b.items}，旧弹层=${s2b.sheet}`)
  const s2c = await drill('工具')
  check('点击「工具」在菜单内打开工具列表',
    s2c.title === '选择工具' && s2c.menuOpen && s2c.hasBack && s2c.sheet === false,
    `标题="${s2c.title}"，菜单开=${s2c.menuOpen}，返回=${s2c.hasBack}，条目=${s2c.items}，旧弹层=${s2c.sheet}`)
  // 返回回到主菜单的五项。
  const s2d = await evaluate(`(async () => { ${HELPERS}
    q('.attach-list-head button')?.click();
    await sleep(200);
    return { rows: document.querySelectorAll('.attach-panel .attach-row').length };
  })()`)
  check('列表内「返回」回到五项主菜单', s2d.rows === 5, `行=${s2d.rows}`)
  await evaluate(`(document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })), true)`)
  await sleep(250)
  await evaluate(`(document.querySelector('.attach-picker .icon-btn')?.click(), true)`)
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.attach-panel .attach-row')); return true })()`)

  // ---------- Scenario 3: 文件 opens the dialog at the shared parent of two projects.
  await resetCalls()
  await setQueue('/tmp/oh-attach/proj-a/main.ts')
  const s3 = await evaluate(`(async () => { ${HELPERS}
    [...document.querySelectorAll('.attach-panel .attach-row')].find((n) => n.textContent?.includes('文件'))?.click();
    const chip = await waitFor(() => q('.attachment-chip'), 4000);
    await sleep(200);
    return { chip: chip?.textContent?.trim() ?? null, menuOpen: !!q('.attach-panel'),
      chips: document.querySelectorAll('.attachment-chip').length };
  })()`)
  const calls3 = await dialogCalls()
  check('多项目同上级目录 → 从该上级目录打开',
    calls3.length === 1 && calls3[0]?.defaultPath === '/tmp/oh-attach',
    `defaultPath=${JSON.stringify(calls3[0]?.defaultPath ?? null)}`)
  check('选中文件成为附件并收起菜单',
    s3.chips === 1 && s3.menuOpen === false,
    `附件 "${s3.chip}"，菜单仍开=${s3.menuOpen}`)

  // ---------- Scenario 4: a single-folder workspace opens at that folder.
  await resetCalls()
  await setQueue('/tmp/oh-attach/solo/a.md')
  const s4 = await evaluate(`(async () => { ${HELPERS}
    rowByTitle('单项目会话')?.querySelector('.task-main')?.click();
    await waitFor(() => q('.attach-picker'));
    await sleep(500);
    q('.attach-picker .icon-btn')?.click();
    await waitFor(() => q('.attach-panel .attach-row'));
    [...document.querySelectorAll('.attach-panel .attach-row')].find((n) => n.textContent?.includes('文件'))?.click();
    const chip = await waitFor(() => q('.attachment-chip'));
    return { chip: chip?.textContent?.trim() ?? null };
  })()`)
  const calls4 = await dialogCalls()
  check('单项目 → 从该项目文件夹打开',
    calls4.length === 1 && calls4[0]?.defaultPath === '/tmp/oh-attach/solo',
    `defaultPath=${JSON.stringify(calls4[0]?.defaultPath ?? null)}`)
  check('单项目选中文件成为附件', s4.chip?.includes('a.md') === true, `附件 "${s4.chip}"`)

  // ---------- Scenario 5: a workspace-less session leaves the location to the OS.
  await resetCalls()
  await setQueue('/tmp/oh-attach/free.txt')
  const s5 = await evaluate(`(async () => { ${HELPERS}
    rowByTitle('无工作区会话')?.querySelector('.task-main')?.click();
    await waitFor(() => q('.attach-picker'));
    await sleep(500);
    q('.attach-picker .icon-btn')?.click();
    await waitFor(() => q('.attach-panel .attach-row'));
    [...document.querySelectorAll('.attach-panel .attach-row')].find((n) => n.textContent?.includes('文件'))?.click();
    await waitFor(() => q('.attachment-chip'));
    return true;
  })()`)
  const calls5 = await dialogCalls()
  check('无工作区 → 不指定默认目录',
    calls5.length === 1 && calls5[0]?.defaultPath === undefined,
    `defaultPath=${JSON.stringify(calls5[0]?.defaultPath ?? null)}`)

  // ---------- Scenario 6: an outside click closes the menu.
  const s6 = await evaluate(`(async () => { ${HELPERS}
    q('.attach-picker .icon-btn')?.click();
    await waitFor(() => q('.attach-panel'));
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await sleep(300);
    return { open: !!q('.attach-panel') };
  })()`)
  check('点击空白处收起菜单', s6.open === false)

  const { execFileSync } = await import('node:child_process')
  const fixture = join(userDataDir, 'demo.skill')
  execFileSync('python3', ['-c', `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('SKILL.md', '''---
name: demo
description: demo skill
---
Hello''')`, fixture])
  const installed = await evaluate(`(async () => { ${HELPERS}
    const nav = [...document.querySelectorAll('.nav-item')].find(n => n.textContent.includes('技能'));
    nav?.click();
    const open = await waitFor(() => [...document.querySelectorAll('.capability-head-action')].find(b => b.textContent === '自定义技能'));
    if (!open) return document.body.innerText.slice(0,300);
    open.click();
    const input = await waitFor(() => q('.capability-install input:not([type=file])'));
    if (!input) return document.body.innerText.slice(0,300);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input, ${JSON.stringify(fixture)});
    input.dispatchEvent(new Event('input', {bubbles:true}));
    await waitFor(() => q('.capability-install button:not(:disabled)'));
    q('.capability-install button').click();
    const toggle = await waitFor(() => q('.plugin-row button[aria-label="停用"]'));
    if (!toggle) return document.body.innerText.slice(0,300);
    toggle.click();
    return !!await waitFor(() => q('.plugin-row button[aria-label="启用"]'));
  })()`)
  check('未登录时从侧栏安装并停用本地技能', installed === true, String(installed))

  const tools = await evaluate(`(async () => { ${HELPERS}
    const tab = label => [...document.querySelectorAll('.plugins-tabs button')].find(b => b.textContent === label);
    const tabs = [...document.querySelectorAll('.plugins-tabs button')].map(b => b.textContent);
    tab('工具市场')?.click();
    const login = !!await waitFor(() => q('.capability-error')?.textContent.includes('登录'));
    const custom = [...document.querySelectorAll('.capability-head-action')].find(b => b.textContent === '自定义工具');
    if (!custom) return { tabs, login, custom: false };
    custom.click();
    const form = !!await waitFor(() => q('.capability-add-trigger'));
    return { tabs, login, custom: form };
  })()`)
  check('仅两个市场 tab', JSON.stringify(tools.tabs) === JSON.stringify(['技能市场', '工具市场']), JSON.stringify(tools.tabs))
  check('未登录时市场提示登录', tools.login)
  check('自定义工具进入 MCP 服务管理子页', tools.custom === true)

  // ---------- Scenario 7: picking a skill pins it as a composer chip.
  // The install scenario above left demo disabled; re-enable it so the picker
  // has an entry (the picker only lists enabled capabilities).
  await evaluate(`window.api.invoke('skills:toggle', 'demo', true)`)
  await evaluate(`(async () => { ${HELPERS}
    const row = rowByTitle('多项目会话');
    row?.querySelector('.task-main')?.click();
    await waitFor(() => q('.attach-picker'));
    await sleep(400);
    return true;
  })()`)
  const pin = await evaluate(`(async () => { ${HELPERS}
    q('.attach-picker .icon-btn')?.click();
    await waitFor(() => q('.attach-panel .attach-row'));
    [...document.querySelectorAll('.attach-panel .attach-row')].find((n) => n.textContent?.trim() === '技能')?.click();
    const item = await waitFor(() => [...document.querySelectorAll('.attach-item')].find((n) => n.textContent?.includes('demo')));
    if (!item) return { chip: null, empty: q('.attach-list-empty')?.textContent?.trim() ?? null };
    item.click();
    const chip = await waitFor(() => q('.capability-chips .capability-chip'));
    return {
      chip: chip?.textContent?.replace('×', '').trim() ?? null,
      menuOpen: !!q('.attach-panel'),
      kind: chip?.className ?? '',
    };
  })()`)
  check('选中技能在输入框生成能力 chip',
    pin.chip === 'demo' && pin.menuOpen === false && pin.kind.includes('skill'),
    `chip="${pin.chip}"，菜单仍开=${pin.menuOpen}，类=${pin.kind}${pin.empty ? `，空态="${pin.empty}"` : ''}`)

  const removeCheck = await evaluate(`(async () => { ${HELPERS}
    q('.capability-chips .capability-chip button')?.click();
    await sleep(150);
    return { gone: document.querySelectorAll('.capability-chips .capability-chip').length };
  })()`)
  check('chip 上的 × 可移除能力', removeCheck.gone === 0, `剩余 chip=${removeCheck.gone}`)

  // Already-pinned entries are greyed out in the picker so the same skill
  // cannot be added twice.
  const dup = await evaluate(`(async () => { ${HELPERS}
    q('.attach-picker .icon-btn')?.click();
    await waitFor(() => q('.attach-panel .attach-row'));
    [...document.querySelectorAll('.attach-panel .attach-row')].find((n) => n.textContent?.trim() === '技能')?.click();
    const item = await waitFor(() => [...document.querySelectorAll('.attach-item')].find((n) => n.textContent?.includes('demo')));
    item?.click();
    await waitFor(() => q('.capability-chips .capability-chip'));
    q('.attach-picker .icon-btn')?.click();
    await waitFor(() => q('.attach-panel .attach-row'));
    [...document.querySelectorAll('.attach-panel .attach-row')].find((n) => n.textContent?.trim() === '技能')?.click();
    const pinned = await waitFor(() => q('.attach-item.pinned'));
    const result = { pinned: !!pinned, disabled: pinned?.disabled === true };
    q('.attach-list-head button')?.click();
    await sleep(100);
    q('.capability-chips .capability-chip button')?.click();
    return result;
  })()`)
  check('已选能力在列表中置灰不可重复添加', dup.pinned && dup.disabled, `置灰=${dup.pinned}，禁用=${dup.disabled}`)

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