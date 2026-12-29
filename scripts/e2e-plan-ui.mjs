#!/usr/bin/env node
// 计划模式 UI 实测：设置·计划页（角色配置/异族警告/落点切换/保存回读）、
// 新会话「+」→计划 chip、未配置角色时创建报错、配置后创建出关口卡。
// 不依赖 DSH：judge 阶段启动失败会落 error 横幅，同样验证了计划任务链路。
//
// Usage: node scripts/e2e-plan-ui.mjs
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

const userDataDir = mkdtempSync(join(tmpdir(), 'oh-plan-ui-'))
const pagePort = 9353
// 假后端：只实现登录所需的 /v1/me 与 /v1/models（设置入口要求已登录）。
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

  // 登录假后端：managed 模型池就位，账号菜单出现「设置」。
  await evaluate(`(async () => { await window.api.invoke('auth:login', 'oh_plan_test_key'); return true })()`)
  await evaluate('location.reload(); true')
  await sleep(1500)
  await evaluate(`(async () => { ${HELPERS} await waitFor(() => q('.app-shell')); await sleep(600); return true })()`)

  // ---------- 1. 设置 · 计划分区存在且可进入
  const s1 = await evaluate(`(async () => { ${HELPERS}
    q('.foot-user')?.click();
    const settingsBtn = await waitFor(() => byText('.account-menu .menu-row', '设置'));
    settingsBtn?.click();
    const nav = await waitFor(() => byText('.settings-nav-item', '计划'));
    if (!nav) return { ok: false, why: 'no plan nav' };
    nav.click();
    await sleep(500);
    const roles = qa('.plan-role').length;
    const warns = qa('.plan-warn').map((n) => n.textContent);
    return { ok: true, roles, warns };
  })()`)
  check('设置·计划分区：6 个角色行', s1?.ok && s1.roles === 6, JSON.stringify(s1))
  check('未配置警告可见', s1?.warns?.some((w) => w.includes('未配置')))

  // ---------- 2. 配置角色（直接写 settings 再回读 UI），同族警告出现
  const s2 = await evaluate(`(async () => { ${HELPERS}
    const model = (m) => ({ provider: 'ocean-harness', model: m });
    const roles = {
      author: { model: model('qwen3.8-max') },
      reviewFeasibility: { model: model('glm-5.3') },
      reviewCorrectness: { model: model('glm-5.3') },
      merge: { model: model('qwen3.8-max') },
      coldreadA: { model: model('qwen3.8-max') },
      coldreadB: { model: model('deepseek-v4') },
    };
    await window.api.invoke('settings:update', { plan: { roles, keepArtifacts: true, deliverTarget: 'default' } });
    // 直接 IPC 不刷新渲染层 store：重载页面让 bootstrap 重拉 settings。
    location.reload();
    return { reloaded: true };
  })()`)
  await sleep(1800)
  const s2b = await evaluate(`(async () => { ${HELPERS}
    await waitFor(() => q('.app-shell')); await sleep(600);
    q('.foot-user')?.click(); await sleep(200);
    byText('.account-menu .menu-row', '设置')?.click(); await sleep(300);
    byText('.settings-nav-item', '计划')?.click(); await sleep(500);
    const sameFamilyWarn = qa('.plan-warn').some((n) => n.textContent.includes('同模型族'));
    const unconfigured = qa('.plan-role-badge').filter((n) => n.textContent.includes('未配置')).length;
    // 高级折叠：第一个带「高级」的是可行性审稿人（agent 角色）→ 上下文滑块
    const advBtn = qa('.plan-role button').find((b) => b.textContent.includes('高级'));
    advBtn?.click(); await sleep(200);
    const ctxSlider = qa('.plan-role-advanced .ctx-slider input[type=range]').length;
    const advInputs = qa('.plan-role-advanced input[type=number]').length;
    // 冷读 A 是纯 API 角色 → 仍是 temperature + max_tokens
    const coldARow = qa('.plan-role').find((n) => n.textContent.includes('冷读 A'));
    const coldABtn = [...(coldARow?.querySelectorAll('button') ?? [])].find((b) => b.textContent.includes('高级'));
    coldABtn?.click(); await sleep(250);
    const coldAInputs = qa('.plan-role-advanced input[type=number]').length;
    // 落点切换到项目中
    const trigger = q('.plan-artifact-row .select-menu-trigger, .plan-artifact-row [class*=select]');
    return { sameFamilyWarn, unconfigured, advInputs, ctxSlider, coldAInputs, hasDeliver: Boolean(trigger) };
  })()`)
  check('同族双审黄色警告', s2b?.sameFamilyWarn === true, JSON.stringify(s2b))
  check('配置后无未配置徽标', s2b?.unconfigured === 0)
  check('agent 角色高级只给上下文滑块', s2b?.ctxSlider === 1 && s2b?.advInputs === 0, JSON.stringify({ slider: s2b?.ctxSlider, num: s2b?.advInputs }))
  check('冷读 A 高级仍是 temperature + max_tokens', s2b?.coldAInputs === 2, `coldAInputs=${s2b?.coldAInputs}`)

  // ---------- 3. 保存回读 + 异族改配
  const s3 = await evaluate(`(async () => { ${HELPERS}
    const settings = await window.api.invoke('settings:get');
    const ok1 = settings.plan.roles.reviewFeasibility.model.model === 'glm-5.3';
    const model = (m) => ({ provider: 'ocean-harness', model: m });
    await window.api.invoke('settings:update', { plan: { ...settings.plan, roles: { ...settings.plan.roles, reviewCorrectness: { model: model('deepseek-v4') } } } });
    location.reload();
    return { ok1, reloaded: true };
  })()`)
  await sleep(1800)
  const s3b = await evaluate(`(async () => { ${HELPERS}
    await waitFor(() => q('.app-shell')); await sleep(600);
    q('.foot-user')?.click(); await sleep(200);
    byText('.account-menu .menu-row', '设置')?.click(); await sleep(300);
    byText('.settings-nav-item', '计划')?.click(); await sleep(500);
    const warnGone = !qa('.plan-warn').some((n) => n.textContent.includes('同模型族'));
    return { warnGone };
  })()`)
  check('角色配置持久化回读', s3?.ok1 === true)
  check('改跨族后警告消失', s3b?.warnGone === true)

  // ---------- 4. 关闭设置 → 新会话「+」→ 计划 chip
  const s4 = await evaluate(`(async () => { ${HELPERS}
    q('.settings-content-head button')?.click(); await sleep(300);
    byText('.nav-item, button', '新建任务')?.click();
    const plus = await waitFor(() => q('.hero .attach-picker .icon-btn'));
    if (!plus) return { ok: false, why: 'no attach picker on new session' };
    plus.click(); await sleep(200);
    const planRow = byText('.attach-row', '计划');
    planRow?.click(); await sleep(300);
    const chip = q('.plan-chip');
    const chipText = chip?.textContent ?? '';
    chip?.querySelector('.plan-chip-x')?.click(); await sleep(200);
    const chipGone = !q('.plan-chip');
    plus.click(); await sleep(200);
    byText('.attach-row', '计划')?.click(); await sleep(200);
    return { ok: true, chipText, chipGone, chipBack: Boolean(q('.plan-chip')) };
  })()`)
  check('新会话「+」→计划 chip 出现', s4?.ok && s4.chipText.includes('计划'), JSON.stringify(s4))
  check('chip × 关闭 / 再开启', s4?.chipGone === true && s4?.chipBack === true)

  // ---------- 5. 计划模式发送 → 创建计划任务（judge 启动失败落 error 横幅也算链路通）
  const s5 = await evaluate(`(async () => { ${HELPERS}
    const ta = q('.hero textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '给测试模块增加一个导出功能');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(200);
    q('.hero .icon-btn.send')?.click();
    const stageBar = await waitFor(() => q('.plan-stage-bar'), 15000);
    const errBanner = await waitFor(() => q('.plan-gate-error'), 15000);
    const tasks = await window.api.invoke('task:list');
    const planTask = tasks.find((t) => t.kind === 'plan');
    return {
      stageBar: Boolean(stageBar),
      errBanner: Boolean(errBanner),
      planTask: planTask ? { kind: planTask.kind, stage: planTask.plan?.stage, status: planTask.status, hasDir: Boolean(planTask.plan?.dir) } : null,
    };
  })()`)
  check('计划任务已创建（kind=plan + PlanState）', s5?.planTask?.kind === 'plan' && s5?.planTask?.hasDir, JSON.stringify(s5))
  check('时间线出现计划阶段条', s5?.stageBar === true)
  check('clarify 失败落 error 横幅（无 DSH 环境的预期降级）', s5?.errBanner === true)

  // ---------- 6. 截图留档
  const shot = await page.send('Page.captureScreenshot', { format: 'png' })
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(userDataDir, 'plan-ui.png'), Buffer.from(shot.data, 'base64'))
  console.log(`截图: ${join(userDataDir, 'plan-ui.png')}`)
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