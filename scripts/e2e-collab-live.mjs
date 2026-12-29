/**
 * Live collaboration E2E: real workstation ↔ real backend over WebSocket.
 *
 * Requires a running backend (default http://127.0.0.1:8099) and a
 * workstation-enabled key passed via COLLAB_E2E_KEY. Boots the built app in an
 * isolated user-data-dir, logs in, enables collaboration, then drives the App
 * side over HTTP: devices → state → send_message → summary events.
 *
 *   COLLAB_E2E_KEY=<key> node scripts/e2e-collab-live.mjs
 */
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(import.meta.url), '../..')
const BACKEND = process.env.COLLAB_E2E_BACKEND || 'http://127.0.0.1:8099'
const KEY = process.env.COLLAB_E2E_KEY || ''
const CDP = 9336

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

async function app(path, { method = 'GET', body } = {}) {
  const response = await fetch(`${BACKEND}/open/v1/collab${path}`, {
    method,
    headers: { 'X-API-Key': KEY, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.status, body: await response.json().catch(() => ({})) }
}

async function main() {
  if (!KEY) { console.log('COLLABLIVE {"ok":false,"error":"COLLAB_E2E_KEY required"}'); process.exit(1) }
  const me = await (await fetch(`${BACKEND}/v1/me`, { headers: { 'X-API-Key': KEY } })).json()
  const userId = me.userId
  const userData = mkdtempSync(join(tmpdir(), 'collab-live-'))
  const child = spawn(
    join(root, 'node_modules/.bin/electron'),
    ['.', `--remote-debugging-port=${CDP}`, `--user-data-dir=${userData}`],
    { cwd: root, env: { ...process.env, WORKSTATION_BACKEND_URL: BACKEND }, stdio: 'ignore' },
  )
  const steps = []
  const step = (name, ok, extra) => steps.push({ name, ok, ...(extra !== undefined ? { extra } : {}) })
  try {
    const wsUrl = await cdpPage()
    const login = await evaluate(wsUrl, `window.api.invoke('auth:login', ${JSON.stringify(KEY)}).then(r => !!r?.profile?.userId).catch(e => 'ERR:' + e.message)`)
    step('workstation-login', login === true, login)
    await evaluate(wsUrl, `window.api.invoke('settings:setCollaboration', { enabled: true }).then(() => true)`)
    // Wait for the WS to register with the backend.
    let devices = []
    for (let i = 0; i < 30; i += 1) {
      const res = await app(`/devices?userId=${encodeURIComponent(userId)}`)
      devices = res.body.items || []
      if (devices.some((d) => d.online)) break
      await sleep(500)
    }
    step('device-online', devices.some((d) => d.online), devices.map((d) => ({ id: d.deviceId?.slice(0, 8), online: d.online })))
    const target = devices.find((d) => d.online && d.collaboration?.allowSendTask)
    const deviceId = target?.deviceId
    if (!deviceId) throw new Error('no device registered')

    const state = await app(`/state?userId=${encodeURIComponent(userId)}&deviceId=${deviceId}`)
    step('list-state', state.status === 200 && state.body.online === true && !!state.body.state, state.body.state ? Object.keys(state.body.state) : state.body)

    // Create a workspace + task locally so send_message has a target.
    const created = await evaluate(wsUrl, `(async () => {
      const ws = await window.api.invoke('ws:add', 'collab-live', [${JSON.stringify(userData)}])
      const task = await window.api.invoke('task:create', { workspaceId: ws.id, title: '协作直播测试', goal: '等待 App 消息', model: null })
      return task.id
    })()`)
    step('local-task-created', typeof created === 'string' && created.length > 0, created)

    const sent = await app(`/sessions/${created}/messages`, { method: 'POST', body: { userId, deviceId, text: '来自 App 的协作消息' } })
    step('send-message-done', sent.status === 200 && sent.body.status === 'done', sent.body.status || sent.body)

    // While the first turn is in flight the message queues (workstation
    // semantics); it lands in the timeline once the turn settles. Accept either.
    let accepted = false
    let detail = null
    for (let i = 0; i < 20; i += 1) {
      detail = await evaluate(wsUrl, `window.api.invoke('task:get', ${JSON.stringify(created)}).then(r => ({
        users: (r.timeline || []).filter(x => x.kind === 'user').map(x => x.text),
        queued: (r.task?.queued || []).map(q => q.text),
      }))`)
      if (detail.users.includes('来自 App 的协作消息') || detail.queued.includes('来自 App 的协作消息')) { accepted = true; break }
      await sleep(300)
    }
    step('message-accepted', accepted, detail)

    // Switch enforcement: disable send, App must get 403.
    await evaluate(wsUrl, `window.api.invoke('settings:setCollaboration', { allowSendTask: false }).then(() => true)`)
    await sleep(300)
    const blocked = await app(`/sessions/${created}/messages`, { method: 'POST', body: { userId, deviceId, text: '应被拒绝' } })
    step('switch-off-403', blocked.status === 403, blocked.status)
  } catch (error) {
    step('fatal', false, String(error))
  } finally {
    child.kill('SIGKILL')
    try {
      execFileSync('pkill', ['-f', `user-data-dir=${userData}`])
      execFileSync('pkill', ['-f', `user-data-dir=/private${userData}`])
    } catch { /* gone */ }
    rmSync(userData, { recursive: true, force: true })
  }
  const ok = steps.every((s) => s.ok)
  console.log(`COLLABLIVE ${JSON.stringify({ ok, steps })}`)
  process.exit(ok ? 0 : 1)
}

main()