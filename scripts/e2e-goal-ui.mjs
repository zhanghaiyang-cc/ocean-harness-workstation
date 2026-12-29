#!/usr/bin/env node
// 目标模式 UI 实测：「+」→目标 chip（轮数钳制）、新会话发送建 goal 任务、
// 对话页 chip 另起目标任务、右侧「目标」页签（仅 goal 会话可点）、
// 面板重设轮数、续跑关口卡片（继续/结束）、重启后 resume 关口。
// 不依赖真实模型：无 DSH 环境时首轮失败落 resume 关口，同样验证编排链路。
//
// Usage: node scripts/e2e-goal-ui.mjs
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(root, 'package.json'))
const electron = require('electron')
const WebSocket = require('ws')

const userDataDir = mkdtempSync(join(tmpdir(), 'oh-goal-ui-'))
const pagePort = 9354
const backend = createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.url.endsWith('/me')) {
    res.end(JSON.stringify({ userId: 'u1', name: '测试用户', apiKeyName: 'goal-key' }))
    return
  }
  if (req.url.endsWith('/models')) {
    res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }, { id: 'deepseek-v4' }] }))
    return
  }
  res.writeHead(404)
  res.end('{}')
})
await new Promise((r) => backend.listen(0, '127.0.0.1', r))
const backendPort = backend.address().port

function launch() {
  return spawn(
    electron,
    ['.', `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${pagePort}`],
    { cwd: root, env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1', WORKSTATION_BACKEND_URL: `http://127.0.0.1:${backendPort}` }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
}
let child = launch()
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
  const setInput = (el, value) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, String(value));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const setTextarea = (el, value) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
`

async function boot() {
  const t = await findTarget(pagePort)
  page = connect(t.webSocketDebuggerUrl)
  await page.ready
  await page.send('Runtime.enable')
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await sleep(900); return true })()`)
}

try {
  await boot()
  await evaluate(`(async () => { await window.api.invoke('auth:login', 'oh_goal_test_key'); return true })()`)
  await evaluate('location.reload(); true')
  await sleep(1500)
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await sleep(600); return true })()`)

  // ---------- 1. 新会话「+」→ 目标 chip + 轮数钳制
  const s1 = await evaluate(`(async () => { ${HELPERS}
    byText('.nav-item, button', '新建任务')?.click();
    const plus = await waitFor(() => q('.hero .attach-picker .icon-btn'));
    if (!plus) return { ok: false, why: 'no attach picker' };
    plus.click(); await sleep(200);
    const goalRow = byText('.attach-row', '目标');
    const soon = goalRow?.classList.contains('soon');
    goalRow?.click(); await sleep(300);
    const chip = q('.plan-chip');
    const chipText = chip?.textContent ?? '';
    const roundsInput = q('.goal-rounds-input');
    setInput(roundsInput, 500); await sleep(150);
    const clampedHigh = q('.goal-rounds-input').value;
    setInput(roundsInput, 0); await sleep(150);
    const clampedLow = q('.goal-rounds-input').value;
    setInput(roundsInput, 3); await sleep(150);
    chip?.querySelector('.plan-chip-x')?.click(); await sleep(200);
    const chipGone = !q('.plan-chip');
    plus.click(); await sleep(200);
    byText('.attach-row', '目标')?.click(); await sleep(200);
    return { ok: true, soon, chipText, clampedHigh, clampedLow, chipGone, chipBack: Boolean(q('.plan-chip')) };
  })()`)
  check('「目标」行已点亮（无 soon 占位）', s1?.ok && s1.soon === false, JSON.stringify(s1))
  check('目标 chip 出现且含轮数输入', s1?.chipText?.includes('目标') && s1?.clampedHigh !== undefined)
  check('轮数钳制 1..100', s1?.clampedHigh === '100' && s1?.clampedLow === '1', JSON.stringify({ high: s1?.clampedHigh, low: s1?.clampedLow }))
  check('chip × 关闭 / 再开启', s1?.chipGone === true && s1?.chipBack === true)

  // ---------- 2. 发送 → 创建 goal 任务（无 DSH 环境首轮失败落 resume 关口）
  const s2 = await evaluate(`(async () => { ${HELPERS}
    setTextarea(q('.hero textarea'), '给测试模块增加一个导出功能');
    await sleep(200);
    q('.hero .icon-btn.send')?.click();
    const stageBar = await waitFor(() => q('.plan-stage-bar'), 20000);
    const gateCard = await waitFor(() => q('.choice-card'), 60000);
    const tasks = await window.api.invoke('task:list');
    const goalTask = tasks.find((t) => t.kind === 'goal');
    return {
      stageBar: Boolean(stageBar),
      stageText: stageBar?.textContent ?? '',
      gateCard: Boolean(gateCard),
      gateText: gateCard?.textContent ?? '',
      goalTask: goalTask ? { id: goalTask.id, kind: goalTask.kind, status: goalTask.status, round: goalTask.goalState?.round, maxRounds: goalTask.goalState?.maxRounds, gateKind: goalTask.goalState?.gate?.kind } : null,
    };
  })()`)
  check('goal 任务已创建（kind=goal + GoalState）', s2?.goalTask?.kind === 'goal' && s2?.goalTask?.maxRounds === 3, JSON.stringify(s2?.goalTask))
  check('时间线出现目标阶段条', s2?.stageBar === true && s2.stageText.includes('目标'))
  check('首轮失败落 resume 关口卡片（无 DSH 环境的预期降级）', s2?.gateCard === true && s2?.goalTask?.gateKind === 'resume', JSON.stringify({ gate: s2?.goalTask?.gateKind }))

  // ---------- 3. 右侧「目标」页签：goal 会话可点，面板展示目标与轮数
  const s3 = await evaluate(`(async () => { ${HELPERS}
    // 展开右侧面板
    const trail = qa('.topbar .icon-btn').find((b) => (b.title ?? '').includes('右侧面板'));
    trail?.click(); await sleep(400);
    const goalBtn = await waitFor(() => qa('.panel-menu-item').find((b) => b.textContent.includes('目标')));
    const disabled = goalBtn?.disabled;
    goalBtn?.click(); await sleep(400);
    const pane = await waitFor(() => q('.goal-pane'));
    const objective = q('.goal-pane-objective')?.textContent ?? '';
    const progress = q('.goal-progress-track') !== null;
    const resetInput = q('.goal-pane-reset .goal-rounds-input');
    setInput(resetInput, 5); await sleep(150);
    byText('.goal-pane-reset button', '应用')?.click(); await sleep(600);
    const tasks = await window.api.invoke('task:list');
    const goalTask = tasks.find((t) => t.kind === 'goal');
    return { disabled, pane: Boolean(pane), objective, progress, maxRounds: goalTask?.goalState?.maxRounds, round: goalTask?.goalState?.round };
  })()`)
  check('目标页签可点且面板渲染', s3?.disabled === false && s3?.pane === true, JSON.stringify(s3))
  check('面板显示目标与进度条', s3?.objective?.length > 0 && s3?.progress === true)
  check('面板重设轮数 = 已用 + 新填', s3?.maxRounds === (s3?.round ?? 0) + 5, JSON.stringify({ max: s3?.maxRounds, round: s3?.round }))

  // ---------- 4. 关口卡片：继续（改轮数）→ 再跑；结束 → stopped
  const s4 = await evaluate(`(async () => { ${HELPERS}
    // 面板重设后若停在 resume 关口仍在；用卡片继续 2 轮
    const card = await waitFor(() => q('.choice-card'), 60000);
    if (!card) return { ok: false, why: 'no gate card' };
    const roundsInput = card.querySelector('.goal-rounds-input');
    setInput(roundsInput, 2); await sleep(150);
    byText('.choice-option', '继续执行')?.click();
    // 等卡片消失（关口已清）再等新一轮失败重新落关口（DSH 冷启动可能较慢）
    await waitFor(() => !q('.choice-card'), 15000);
    const card2 = await waitFor(() => q('.choice-card'), 60000);
    const tasks = await window.api.invoke('task:list');
    let goalTask = tasks.find((t) => t.kind === 'goal');
    const afterContinue = { maxRounds: goalTask?.goalState?.maxRounds, round: goalTask?.goalState?.round, gateKind: goalTask?.goalState?.gate?.kind };
    // 结束任务
    byText('.choice-option', '结束任务')?.click();
    for (let i = 0; i < 60; i += 1) {
      const list = await window.api.invoke('task:list');
      if (list.find((x) => x.kind === 'goal')?.goalState?.status === 'stopped') break;
      await sleep(250);
    }
    const tasks2 = await window.api.invoke('task:list');
    goalTask = tasks2.find((t) => t.kind === 'goal');
    return { ok: true, card2: Boolean(card2), afterContinue, finalStatus: goalTask?.goalState?.status, taskStatus: goalTask?.status, id: goalTask?.id };
  })()`)
  check('继续执行按新轮数推进', s4?.ok && s4?.afterContinue?.maxRounds === (s4?.afterContinue?.round ?? 0) + 2, JSON.stringify(s4?.afterContinue))
  check('结束任务 → stopped（review 或被自动验收 accepted）', s4?.finalStatus === 'stopped' && (s4?.taskStatus === 'review' || s4?.taskStatus === 'accepted'), JSON.stringify({ final: s4?.finalStatus, task: s4?.taskStatus }))

  // ---------- 5. 对话页 chip 另起目标任务
  const s5 = await evaluate(`(async () => { ${HELPERS}
    const plus = await waitFor(() => q('.composer .attach-picker .icon-btn'));
    plus?.click(); await sleep(200);
    byText('.attach-row', '目标')?.click(); await sleep(300);
    const chip = q('.composer .plan-chip');
    setTextarea(q('.composer textarea'), '另一个目标需求');
    await sleep(200);
    q('.composer .icon-btn.send')?.click();
    for (let i = 0; i < 60; i += 1) {
      const list = await window.api.invoke('task:list');
      if (list.filter((t) => t.kind === 'goal').length >= 2) break;
      await sleep(250);
    }
    const tasks = await window.api.invoke('task:list');
    const goalTasks = tasks.filter((t) => t.kind === 'goal');
    const sendError = q('.composer .field-error')?.textContent ?? null;
    return { chip: Boolean(chip), count: goalTasks.length, sendError, newest: goalTasks[goalTasks.length - 1]?.goal?.slice(0, 10) };
  })()`)
  check('对话页 chip 另起目标任务', s5?.chip === true && s5?.count === 2, JSON.stringify(s5))

  // ---------- 6. 普通会话的目标页签禁用
  const s6 = await evaluate(`(async () => { ${HELPERS}
    let createError = null;
    let createdId = null;
    try {
      const created = await window.api.invoke('task:create', { workspaceId: null, title: '普通会话', goal: '普通需求', model: null });
      createdId = created?.id;
    } catch (e) { createError = String(e); }
    await sleep(500);
    const tasks = await window.api.invoke('task:list');
    const plain = tasks.find((t) => t.id === createdId);
    // 通过侧栏会话行切换
    const row = qa('.task-main').find((n) => n.textContent.includes('普通会话'));
    row?.click(); await sleep(800);
    const goalBtn = qa('.panel-menu-item, .panel-tabs .icon-btn').find((b) => (b.title ?? '').includes('目标') || b.textContent.includes('目标'));
    return { createError, createdId, listCount: tasks.length, plainCreated: Boolean(plain), rowFound: Boolean(row), btnDisabled: goalBtn?.disabled, found: Boolean(goalBtn) };
  })()`)
  check('普通会话目标入口禁用', s6?.plainCreated === true && s6?.rowFound === true && s6?.found === true && s6?.btnDisabled === true, JSON.stringify(s6))

  // ---------- 7. 重启后 resume 关口（用第二个 goal 任务：仍在执行/失败态）
  child.kill('SIGTERM')
  await sleep(1200)
  child.kill('SIGKILL')
  await sleep(500)
  child = launch()
  child.stdout.on('data', (d) => (appOut += d))
  child.stderr.on('data', (d) => (appOut += d))
  await boot()
  const s7 = await evaluate(`(async () => { ${HELPERS}
    const tasks = await window.api.invoke('task:list');
    const goalTasks = tasks.filter((t) => t.kind === 'goal');
    const second = goalTasks[goalTasks.length - 1];
    return { count: goalTasks.length, secondGate: second?.goalState?.gate?.kind, secondStatus: second?.status };
  })()`)
  check('重启后未完成任务挂 resume 关口', s7?.secondGate === 'resume' && s7?.secondStatus === 'needs_you', JSON.stringify(s7))

  // ---------- 8. 截图留档
  const shot = await page.send('Page.captureScreenshot', { format: 'png' })
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(userDataDir, 'goal-ui.png'), Buffer.from(shot.data, 'base64'))
  console.log(`截图: ${join(userDataDir, 'goal-ui.png')}`)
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