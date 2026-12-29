/**
 * Collaboration settings UI self-check.
 *
 * Boots the built app against a fake backend (isolated user-data-dir), logs in
 * with a key via the real IPC surface, opens 设置 → 协作, toggles the switches
 * and asserts persistence + the collab:status channel. Prints COLLABUITEST JSON.
 *
 *   node scripts/e2e-collab-ui.mjs
 */
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(import.meta.url), '../..')
const PORT = 4477
const CDP = 9333

const backend = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  if (req.url.endsWith('/me')) {
    res.end(JSON.stringify({
      userId: 'x_collab_ui_test', externalRef: 'ohapp_collab', name: '协作测试',
      apiKeyId: 'k1', apiKeyName: 'collab-key', created: false,
    }))
    return
  }
  if (req.url.endsWith('/models')) {
    res.end('{"data":[{"id":"test-model"}]}')
    return
  }
  res.end('{}')
})

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function cdpPage() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) return page.webSocketDebuggerUrl
    } catch { /* not up yet */ }
    await sleep(300)
  }
  throw new Error('CDP page not found')
}

async function evaluate(wsUrl, expression) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('evaluate timeout')), 30_000)
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id === 1) {
        clearTimeout(timer)
        if (msg.result?.exceptionDetails) reject(new Error(JSON.stringify(msg.result.exceptionDetails)))
        else resolve(msg.result?.result?.value)
      }
    }
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
  })
  ws.close()
  return result
}

const LOGIN_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  await sleep(900)
  const login = await window.api.invoke('auth:login', 'collab-ui-test-key')
  return { ok: !!login?.profile?.userId, userId: login?.profile?.userId }
})()`

const SCRIPT = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const out = { steps: [] }
  const step = (name, ok, extra) => out.steps.push({ name, ok, ...(extra ? { extra } : {}) })
  await sleep(900)
  // Open settings via the account menu (bottom-left user row → 设置).
  document.querySelector('.sidebar-foot .foot-user')?.click()
  await sleep(300)
  step('account-menu-open', !!document.querySelector('.account-menu'), [...document.querySelectorAll('.account-menu .menu-row')].map((n) => n.textContent?.trim()))
  ;[...document.querySelectorAll('.account-menu .menu-row')].find((n) => n.textContent?.includes('设置'))?.click()
  await sleep(400)
  step('settings-window-open', !!document.querySelector('.settings-window'), [...document.querySelectorAll('.settings-nav-item')].map((n) => n.textContent?.trim()))
  const navItems = [...document.querySelectorAll('.settings-nav-item')]
  const collabNav = navItems.find((n) => n.textContent?.includes('协作'))
  step('collab-nav-present', !!collabNav)
  collabNav?.click()
  await sleep(300)
  const rows = [...document.querySelectorAll('.settings-panel .settings-row')]
  const rowByTitle = (t) => rows.find((r) => r.querySelector('strong')?.textContent === t)
  const master = rowByTitle('允许 App 协作')
  step('master-row', !!master)
  const masterSwitch = master?.querySelector('.switch')
  step('master-default-off', !!masterSwitch && !masterSwitch.classList.contains('on'))
  masterSwitch?.click()
  await sleep(400)
  const afterOn = await window.api.invoke('settings:get')
  step('master-persisted-on', afterOn?.collaboration?.enabled === true)
  const createRow = rowByTitle('允许新建会话')
  const createSwitch = createRow?.querySelector('.switch')
  step('create-default-on', !!createSwitch && createSwitch.classList.contains('on'))
  createSwitch?.click()
  await sleep(400)
  const afterCreate = await window.api.invoke('settings:get')
  step('create-persisted-off', afterCreate?.collaboration?.allowCreateSession === false)
  const status = await window.api.invoke('collab:status')
  step('collab-status-channel', !!status && typeof status.deviceId === 'string' && status.deviceId.length > 0, status)
  // Restore defaults for a clean slate.
  await window.api.invoke('settings:setCollaboration', { enabled: false, allowCreateSession: true })
  out.ok = out.steps.every((s) => s.ok)
  return out
})()`

async function main() {
  await new Promise((resolve) => backend.listen(PORT, '127.0.0.1', resolve))
  const userData = mkdtempSync(join(tmpdir(), 'collab-ui-'))
  const child = spawn(
    join(root, 'node_modules/.bin/electron'),
    ['.', `--remote-debugging-port=${CDP}`, `--user-data-dir=${userData}`],
    {
      cwd: root,
      env: { ...process.env, WORKSTATION_BACKEND_URL: `http://127.0.0.1:${PORT}` },
      stdio: 'ignore',
    },
  )
  let result = { ok: false, error: 'no result' }
  try {
    const wsUrl = await cdpPage()
    const login = await evaluate(wsUrl, LOGIN_SCRIPT)
    // IPC login does not refresh the renderer store; reload like a real restart.
    await evaluate(wsUrl, 'setTimeout(() => location.reload(), 50); true')
    await sleep(2500)
    const ui = await evaluate(await cdpPage(), SCRIPT)
    result = { ...ui, steps: [{ name: 'login', ok: login.ok, extra: login.userId }, ...ui.steps] }
    result.ok = result.steps.every((s) => s.ok)
  } catch (error) {
    result = { ok: false, error: String(error) }
  } finally {
    child.kill('SIGKILL')
    // The .bin/electron launcher execs Electron.app; killing the launcher alone
    // leaves the real app alive holding the CDP port. Match by user-data-dir.
    try {
      execFileSync('pkill', ['-f', `user-data-dir=${userData}`])
      execFileSync('pkill', ['-f', `user-data-dir=/private${userData}`])
    } catch { /* already gone */ }
    backend.close()
    rmSync(userData, { recursive: true, force: true })
  }
  console.log(`COLLABUITEST ${JSON.stringify(result)}`)
  process.exit(result.ok ? 0 : 1)
}

main()