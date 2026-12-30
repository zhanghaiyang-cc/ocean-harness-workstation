/**
 * OhChat window self-check.
 *
 * Boots the built app against a fake backend (isolated user-data-dir), logs in
 * with a key, opens OhChat from the rail, then drives the real window: session
 * list, pin/rename/delete, new chat with implicit session creation, SSE reply,
 * agent switch → new chat, and window lifecycle (close alone / quit together).
 * Prints OHCHATTEST JSON.
 *
 *   node scripts/e2e-ohchat.mjs
 */
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(import.meta.url), '../..')
const PORT = 4479
const CDP = 9335
const USER = 'x_ohchat_test'

// ---- fake backend state ----
const agents = [
  { agentId: 'agent-a', name: '测试助手A', description: '', isActive: true },
  { agentId: 'agent-b', name: '测试助手B', description: '', isActive: true },
]
const roles = {
  'agent-a': [
    { roleId: 'role-a1', agentId: 'agent-a', name: '场景A1', description: '', welcomeMessage: '欢迎来到场景A1', isActive: true },
    { roleId: 'role-a2', agentId: 'agent-a', name: '场景A2', description: '', welcomeMessage: '', isActive: true },
  ],
  'agent-b': [
    { roleId: 'role-b1', agentId: 'agent-b', name: '场景B1', description: '', welcomeMessage: '', isActive: true },
  ],
}
let seqCounter = 0
let messageIdSeq = 100
const sessions = [
  {
    sessionId: 's-older', title: '旧会话', agentId: 'agent-a', roleId: 'role-a1', userId: USER,
    status: 'active', pinned: false, messageCount: 2, runningRunId: '',
    lastMessageAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z',
  },
  {
    sessionId: 's-newer', title: '新会话', agentId: 'agent-a', roleId: 'role-a1', userId: USER,
    status: 'active', pinned: false, messageCount: 2, runningRunId: '',
    lastMessageAt: '2026-12-20T00:00:00Z', createdAt: '2026-12-20T00:00:00Z',
  },
]
const messages = {
  's-older': [
    { messageId: 1, role: 'user', content: '你好', contentType: 'text', terminal: null, attachments: [], displayTrace: null, createdAt: '2026-12-01T00:00:00Z' },
    { messageId: 2, role: 'assistant', content: '你好，有什么可以帮你？', contentType: 'text', terminal: null, attachments: [], displayTrace: null, createdAt: '2026-12-01T00:00:01Z' },
  ],
  's-newer': [
    { messageId: 3, role: 'user', content: '最近的消息', contentType: 'text', terminal: null, attachments: [], displayTrace: null, createdAt: '2026-12-20T00:00:00Z' },
    { messageId: 4, role: 'assistant', content: '这是新会话的回复', contentType: 'text', terminal: null, attachments: [], displayTrace: null, createdAt: '2026-12-20T00:00:01Z' },
  ],
}
const runs = new Map() // runId -> { sessionId, events: [{seq,event,data}], done }
const runStatusByMsg = new Map() // user messageId -> latest run status
const apiLog = []

function sortedSessions() {
  return [...sessions]
    .filter((s) => s.status !== 'deleted')
    .sort((a, b) => (b.pinned - a.pinned) || String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)))
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}) } catch { resolve({}) }
    })
  })
}

const backend = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const path = url.pathname
  apiLog.push(`${req.method} ${path}`)
  const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }

  if (path === '/account/v1/device/login' && req.method === 'POST') {
    await readBody(req)
    return json(200, {
      knownDevice: false,
      enrollId: 'enroll-ohchat',
      emailHint: 'ohc***@example.com',
      expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    })
  }
  if (path === '/account/v1/device/code' && req.method === 'POST') {
    await readBody(req)
    return json(200, { sent: true, cooldownSeconds: 0 })
  }
  if (path === '/account/v1/device/challenge' && req.method === 'POST') {
    await readBody(req)
    return json(200, {
      challengeId: 'ch-ohchat',
      nonce: 'nonce-ohchat',
      client: 'workstation',
      expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    })
  }
  if (path === '/account/v1/device/register' && req.method === 'POST') {
    await readBody(req)
    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString()
    return json(200, {
      accessToken: 'ohu_ohchat_test',
      refreshToken: 'refresh_ohchat_test',
      accessExpiresAt: expiresAt,
      expiresAt,
      device: { id: 'device-ohchat', deviceName: 'ohchat-test' },
      user: { userId: USER, nickname: 'OhChat测试', email: 'ohchat@example.com', phone: '' },
    })
  }
  if (path === '/account/v1/auth/logout') return json(200, { ok: true })
  if (path === '/v1/me') {
    return json(200, { userId: USER, externalRef: 'ohapp_ohchat', name: 'OhChat测试', apiKeyId: 'k1', apiKeyName: 'ohchat-key', created: false })
  }
  if (path === '/v1/models') return json(200, { data: [{ id: 'test-model' }] })

  if (path === `/open/v1/users/${USER}/sessions`) {
    const items = sortedSessions()
    return json(200, { items, total: items.length, offset: 0, limit: 50, hasMore: false })
  }
  const msgMatch = path.match(/^\/open\/v1\/sessions\/([^/]+)\/messages$/)
  if (msgMatch) {
    const items = (messages[msgMatch[1]] ?? []).map((item) => ({
      ...item,
      runStatus: item.role === 'user' ? (runStatusByMsg.get(item.messageId) ?? '') : '',
    }))
    return json(200, { items, total: items.length, offset: 0, limit: 50, hasMore: false })
  }
  const titleMatch = path.match(/^\/open\/v1\/sessions\/([^/]+)\/title$/)
  if (titleMatch && req.method === 'PATCH') {
    const body = await readBody(req)
    const session = sessions.find((s) => s.sessionId === titleMatch[1])
    if (!session) return json(404, { detail: 'session not found' })
    session.title = String(body.title ?? '').trim().slice(0, 200)
    return json(200, { sessionId: session.sessionId, title: session.title })
  }
  const pinMatch = path.match(/^\/open\/v1\/sessions\/([^/]+)\/pin$/)
  if (pinMatch && req.method === 'PUT') {
    const body = await readBody(req)
    const session = sessions.find((s) => s.sessionId === pinMatch[1])
    if (!session) return json(404, { detail: 'session not found' })
    session.pinned = body.pinned === true
    return json(200, { sessionId: session.sessionId, pinned: session.pinned })
  }
  if (path === '/open/v1/sessions/batch-delete' && req.method === 'POST') {
    const body = await readBody(req)
    const results = (body.sessionIds ?? []).map((id) => {
      const session = sessions.find((s) => s.sessionId === id)
      if (!session) return { sessionId: id, deleted: false }
      const deleted = session.status !== 'deleted'
      session.status = 'deleted'
      return { sessionId: id, deleted }
    })
    return json(200, { results })
  }
  const delMatch = path.match(/^\/open\/v1\/sessions\/([^/]+)$/)
  if (delMatch && req.method === 'DELETE') {
    const session = sessions.find((s) => s.sessionId === delMatch[1])
    if (session) session.status = 'deleted'
    return json(200, { sessionId: delMatch[1], deleted: true })
  }
  if (path === '/open/v1/agents') return json(200, { items: agents, total: agents.length })
  const rolesMatch = path.match(/^\/open\/v1\/agents\/([^/]+)\/roles$/)
  if (rolesMatch) {
    const items = roles[rolesMatch[1]] ?? []
    return json(200, { items, total: items.length })
  }
  if (path === '/open/v1/agent/runs' && req.method === 'POST') {
    const body = await readBody(req)
    let sessionId = body.sessionId
    if (!sessionId) {
      sessionId = `s-created-${sessions.length + 1}`
      sessions.push({
        sessionId, title: String(body.message ?? '').slice(0, 50), agentId: body.agentId, roleId: body.roleId,
        userId: USER, status: 'active', pinned: false, messageCount: 0, runningRunId: '',
        lastMessageAt: new Date().toISOString(), createdAt: new Date().toISOString(),
      })
      messages[sessionId] = []
    }
    const runId = `run-${++seqCounter}`
    const session = sessions.find((s) => s.sessionId === sessionId)
    const replaceId = Number(body.replaceMessageId ?? 0) || 0
    if (replaceId > 0) {
      const list = messages[sessionId] ?? []
      const last = list[list.length - 1]
      if (!last || last.role !== 'user' || last.messageId !== replaceId) {
        return json(400, { detail: '只能修改最后一条未回复的用户消息' })
      }
      last.content = String(body.message ?? '')
      runStatusByMsg.set(replaceId, 'running')
    }
    if (session) session.runningRunId = runId
    const slow = String(body.message ?? '').includes('慢速流式')
    const stoppable = String(body.message ?? '').includes('可停止')
    const events = stoppable
      ? [
          { seq: 1, event: 'run', data: { runId, sessionId } },
          { seq: 2, event: 'status', data: { stage: 'context', message: '已加载上下文', sessionId } },
          { seq: 3, event: 'step', data: { stepKey: 'plan', title: '计划器', status: 'running', summary: '' } },
          ...Array.from({ length: 60 }, (_, i) => ({
            seq: 4 + i,
            event: 'delta',
            data: { text: '处理中', segmentId: 'seg-0', index: i },
          })),
        ]
      : slow
      ? [
          { seq: 1, event: 'run', data: { runId, sessionId } },
          { seq: 2, event: 'status', data: { stage: 'context', message: '已加载上下文', sessionId } },
          { seq: 3, event: 'step', data: { stepKey: 'plan', title: '计划器', status: 'running', summary: '' } },
          { seq: 4, event: 'delta', data: { text: '慢速', segmentId: 'seg-0', index: 0 } },
          { seq: 5, event: 'delta', data: { text: '流式', segmentId: 'seg-0', index: 1 } },
          { seq: 6, event: 'delta', data: { text: '回复', segmentId: 'seg-0', index: 2 } },
          { seq: 7, event: 'message', data: { sessionId, content: '慢速流式回复', segmentId: 'seg-0', action: 'reply' } },
          { seq: 8, event: 'done', data: { sessionId, runId } },
        ]
      : [
          { seq: 1, event: 'run', data: { runId, sessionId } },
          { seq: 2, event: 'status', data: { stage: 'context', message: '已加载上下文', sessionId } },
          { seq: 3, event: 'delta', data: { text: '你好', segmentId: 'seg-0', index: 0 } },
          { seq: 4, event: 'delta', data: { text: '，这是流式回复', segmentId: 'seg-0', index: 1 } },
          { seq: 5, event: 'message', data: { sessionId, content: '你好，这是流式回复', segmentId: 'seg-0', action: 'reply' } },
          { seq: 6, event: 'done', data: { sessionId, runId } },
        ]
    const replyText = slow ? '慢速流式回复' : '你好，这是流式回复'
    const entry = {
      sessionId,
      events,
      done: false,
      cancelled: false,
      interval: stoppable ? 300 : slow ? 400 : 150,
      userMessage: String(body.message ?? ''),
      replaceId,
      timer: null,
    }
    runs.set(runId, entry)
    // Finish the run shortly after: persist messages, clear runningRunId.
    if (!stoppable) {
      entry.timer = setTimeout(() => {
        const run = runs.get(runId)
        if (!run || run.cancelled) return
        run.done = true
        const list = messages[sessionId] ?? (messages[sessionId] = [])
        if (run.replaceId > 0) {
          runStatusByMsg.set(run.replaceId, 'done')
        } else {
          const userId = ++messageIdSeq
          list.push({ messageId: userId, role: 'user', content: String(body.message ?? ''), contentType: 'text', terminal: null, attachments: [], displayTrace: null, createdAt: new Date().toISOString() })
          runStatusByMsg.set(userId, 'done')
        }
        list.push({ messageId: ++messageIdSeq, role: 'assistant', content: replyText, contentType: 'text', terminal: null, attachments: [], displayTrace: null, createdAt: new Date().toISOString() })
        const s = sessions.find((item) => item.sessionId === sessionId)
        if (s) { s.runningRunId = ''; s.messageCount = list.length; s.lastMessageAt = new Date().toISOString() }
      }, slow ? 3600 : 1200)
    }
    return json(200, { runId, sessionId, userId: USER, status: 'running', lastSeq: 1 })
  }
  const eventsMatch = path.match(/^\/open\/v1\/agent\/runs\/([^/]+)\/events$/)
  if (eventsMatch) {
    const run = runs.get(eventsMatch[1])
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (!run) { res.end(); return }
    const from = Number(url.searchParams.get('lastEventId') ?? 0)
    let index = 0
    const timer = setInterval(() => {
      if (run.cancelled) {
        clearInterval(timer)
        res.write(`id: 9999\nevent: done\ndata: ${JSON.stringify({ runId: eventsMatch[1], sessionId: run.sessionId, status: 'aborted', messageIds: [] })}\n\n`)
        res.end()
        return
      }
      while (index < run.events.length && run.events[index].seq <= from) index += 1
      if (index < run.events.length) {
        const frame = run.events[index++]
        res.write(`id: ${frame.seq}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`)
        if (frame.event === 'done' || frame.event === 'error') {
          clearInterval(timer)
          res.end()
        }
      } else if (run.done) {
        clearInterval(timer)
        res.end()
      }
    }, run.interval)
    req.on('close', () => clearInterval(timer))
    return
  }
  const cancelMatch = path.match(/^\/open\/v1\/agent\/runs\/([^/]+)\/cancel$/)
  if (cancelMatch) {
    const run = runs.get(cancelMatch[1])
    if (run && !run.done) {
      run.cancelled = true
      run.done = true
      if (run.timer) clearTimeout(run.timer)
      // Aborted runs persist the user message only; no assistant reply lands.
      const list = messages[run.sessionId] ?? (messages[run.sessionId] = [])
      if (run.replaceId > 0) {
        runStatusByMsg.set(run.replaceId, 'aborted')
      } else {
        const userId = ++messageIdSeq
        list.push({ messageId: userId, role: 'user', content: run.userMessage, contentType: 'text', terminal: null, attachments: [], displayTrace: null, createdAt: new Date().toISOString() })
        runStatusByMsg.set(userId, 'aborted')
      }
      const s = sessions.find((item) => item.sessionId === run.sessionId)
      if (s) { s.runningRunId = ''; s.messageCount = list.length; s.lastMessageAt = new Date().toISOString() }
    }
    return json(200, { runId: cancelMatch[1], status: 'aborted' })
  }
  if (path === '/open/v1/vault/reveal') return json(200, { items: [] })
  if (path === '/open/v1/files/sign') return json(200, { items: [] })
  return json(200, {})
})

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function cdpPages() {
  const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
  return list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
}

async function cdpPage(match) {
  for (let i = 0; i < 60; i += 1) {
    try {
      const pages = await cdpPages()
      const page = pages.find(match)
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
    const timer = setTimeout(() => reject(new Error('evaluate timeout')), 120_000)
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
  const login = await window.api.invoke('auth:login', 'ohchat@example.com', 'abc12345')
  if (login?.status === 'ok' && login?.profile?.userId) return { ok: true }
  const enrollId = login?.enrollId
  if (!enrollId) return { ok: false, reason: 'login returned ' + JSON.stringify(login) }
  await window.api.invoke('auth:sendDeviceCode', enrollId)
  const result = await window.api.invoke('auth:completeDeviceEnroll', enrollId, '123456')
  return { ok: result?.status === 'ok' && !!result?.profile?.userId, status: result?.status }
})()`

const OPEN_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  await sleep(900)
  const rows = [...document.querySelectorAll('.nav-item, .rail-item, button')]
  const entry = rows.find((n) => n.textContent?.trim() === 'OhChat')
  if (!entry) return { ok: false, reason: 'no OhChat rail entry', labels: rows.slice(0, 30).map((n) => n.textContent?.trim()) }
  entry.click()
  await sleep(600)
  return { ok: true }
})()`

const OHCHAT_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const out = { steps: [] }
  const step = (name, ok, extra) => out.steps.push({ name, ok, ...(extra !== undefined ? { extra } : {}) })
  const rows = () => [...document.querySelectorAll('.ohchat-session-row')]
  const rowByTitle = (t) => rows().find((r) => r.querySelector('.title')?.textContent?.includes(t))
  await sleep(1200)

  step('rail-mounted', !!document.querySelector('.ohchat-root'))
  // Theme changes broadcast from settings apply without reopening the window.
  const themeBefore = document.documentElement.dataset.theme
  await window.api.invoke('theme:set', 'night')
  await sleep(200)
  const themeAfter = document.documentElement.dataset.theme
  step('theme-live-sync', themeAfter === 'night' && themeBefore !== 'night', { themeBefore, themeAfter })
  await window.api.invoke('theme:set', 'clear')
  await sleep(150)
  step('sessions-listed', rows().length === 2, rows().map((r) => r.querySelector('.title')?.textContent))
  step('newest-first', rows()[0]?.querySelector('.title')?.textContent?.includes('新会话'))
  step('history-loaded', document.querySelectorAll('.ohchat-msg').length >= 2)

  // Composer draft survives switching sessions without sending.
  const ta = () => document.querySelector('.ohchat-composer textarea')
  const setTextarea = (node, value) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(node, value)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  }
  setTextarea(ta(), '尚未发送的草稿')
  await sleep(150)
  rowByTitle('旧会话')?.click()
  await sleep(500)
  step('draft-other-session-empty', ta()?.value === '', ta()?.value)
  rowByTitle('新会话')?.click()
  await sleep(500)
  step('draft-restored', ta()?.value === '尚未发送的草稿', ta()?.value)
  setTextarea(ta(), '')
  await sleep(150)

  // Pin the older session via its ⋯ menu.
  const older = rowByTitle('旧会话')
  older?.querySelector('.row-more')?.click()
  await sleep(300)
  const menuRows = [...document.querySelectorAll('.session-menu .menu-row')]
  step('row-menu-items', menuRows.length === 4, menuRows.map((n) => n.textContent?.trim()))
  menuRows.find((n) => n.textContent?.includes('置顶'))?.click()
  await sleep(600)
  step('pinned-first', rows()[0]?.querySelector('.title')?.textContent?.includes('旧会话'))
  step('pin-mark', !!rows()[0]?.querySelector('.pin-mark'))

  // Rename it.
  rows()[0]?.querySelector('.row-more')?.click()
  await sleep(300)
  ;[...document.querySelectorAll('.session-menu .menu-row')].find((n) => n.textContent?.includes('重命名'))?.click()
  await sleep(300)
  const input = document.querySelector('.ohchat-modal input')
  step('rename-modal', !!input)
  if (input) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, '置顶的旧会话')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(150)
    ;[...document.querySelectorAll('.ohchat-modal .actions button')].find((n) => n.textContent?.includes('保存'))?.click()
    await sleep(600)
  }
  step('renamed', !!rowByTitle('置顶的旧会话'))

  // New chat: + then send; session is created implicitly on first message.
  document.querySelector('.ohchat-list-actions .ohchat-icon-btn')?.click()
  await sleep(300)
  step('new-chat-empty', !!document.querySelector('.ohchat-welcome'))
  const textarea = document.querySelector('.ohchat-composer textarea')
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  setter.call(textarea, '新建会话的第一条消息')
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
  await sleep(150)
  document.querySelector('.ohchat-send-btn')?.click()
  await sleep(2500)
  step('stream-reply', [...document.querySelectorAll('.ohchat-msg .bubble')].some((n) => n.textContent?.includes('流式回复')))
  step('implicit-session-created', rows().some((r) => r.querySelector('.title')?.textContent?.includes('新建会话的第一条消息')))

  // A reply keeps streaming (thinking + deltas) while switching away and back.
  const slowRow = () => rowByTitle('新建会话的第一条消息')
  setTextarea(ta(), '慢速流式测试')
  await sleep(150)
  document.querySelector('.ohchat-send-btn')?.click()
  await sleep(500)
  rowByTitle('新会话')?.click()
  await sleep(400)
  slowRow()?.click()
  await sleep(1200)
  const midLive = [...document.querySelectorAll('.ohchat-msg.assistant .bubble')].some((n) => n.textContent?.includes('慢速流式'))
  step('switch-back-live-stream', midLive)
  step('switch-back-thinking', !!document.querySelector('.ohchat-thinking'))
  // Let it finish in the background, then return: the persisted reply shows once.
  rowByTitle('新会话')?.click()
  await sleep(2800)
  slowRow()?.click()
  await sleep(900)
  const slowReplies = [...document.querySelectorAll('.ohchat-msg.assistant .bubble')].filter((n) => n.textContent?.includes('慢速流式回复'))
  step('background-finish-persisted', slowReplies.length === 1, slowReplies.length)
  step('background-finish-no-live', !document.querySelector('.ohchat-thinking'))

  // Collapsing a thinking block is remembered: it stays folded as the run
  // streams on, and the next reply's thinking block starts folded too.
  const liveThinking = () => document.querySelector('.ohchat-thinking')
  setTextarea(ta(), '慢速流式折叠测试')
  await sleep(150)
  document.querySelector('.ohchat-send-btn')?.click()
  await sleep(1500)
  step('live-thinking-open-default', liveThinking()?.open === true)
  const openSamples = []
  const observer = new MutationObserver(() => {
    const node = liveThinking()
    if (node) openSamples.push(node.open ? 'open' : 'closed')
  })
  observer.observe(document.querySelector('.ohchat-timeline'), {
    attributes: true,
    subtree: true,
    childList: true,
    characterData: true,
  })
  liveThinking()?.querySelector('summary')?.click()
  await sleep(300)
  step('thinking-collapsed-by-click', liveThinking()?.open === false)
  await sleep(900)
  observer.disconnect()
  step(
    'thinking-stays-collapsed-while-streaming',
    openSamples.length > 0 && !openSamples.includes('open'),
    openSamples.slice(-12),
  )
  // Let the slow run finish and persist, then send another reply.
  await sleep(3200)
  setTextarea(ta(), '慢速流式折叠测试二')
  await sleep(150)
  document.querySelector('.ohchat-send-btn')?.click()
  await sleep(1500)
  step('next-thinking-starts-collapsed', liveThinking()?.open === false)
  // Let it finish so later assertions start from a settled session.
  await sleep(3200)

  // Manual stop: the sent message stays, a stopped hint appears, and both
  // survive leaving and re-entering the session.
  setTextarea(ta(), '可停止的长任务')
  await sleep(150)
  document.querySelector('.ohchat-send-btn')?.click()
  await sleep(1500)
  step('stop-button-visible', !!document.querySelector('.ohchat-send-btn.stop'))
  document.querySelector('.ohchat-send-btn.stop')?.click()
  await sleep(1500)
  const stoppedBubble = () =>
    [...document.querySelectorAll('.ohchat-msg.user .bubble')].filter((n) =>
      n.textContent?.includes('可停止的长任务'),
    )
  const stoppedNotes = () => [...document.querySelectorAll('.ohchat-stopped')]
  step('stopped-message-kept', stoppedBubble().length === 1, stoppedBubble().length)
  step(
    'stopped-hint-shown',
    stoppedNotes().length === 1 && stoppedNotes()[0].textContent?.includes('已手动停止'),
    stoppedNotes().map((n) => n.textContent),
  )
  step('stopped-run-not-running', !document.querySelector('.ohchat-send-btn.stop'))
  rowByTitle('新会话')?.click()
  await sleep(600)
  slowRow()?.click()
  await sleep(1200)
  step('stopped-message-persisted', stoppedBubble().length === 1, stoppedBubble().length)
  step(
    'stopped-hint-persisted',
    stoppedNotes().length === 1 && stoppedNotes()[0].textContent?.includes('已手动停止'),
    stoppedNotes().map((n) => n.textContent),
  )

  // Stopped message exposes copy/edit actions; editing resends in place.
  const stopActions = [...document.querySelectorAll('.ohchat-msg-actions .icon-btn')]
  step('stopped-actions-present', stopActions.length === 2, stopActions.map((n) => n.getAttribute('title')))
  stopActions[0]?.click()
  await sleep(200)
  stopActions[1]?.click()
  await sleep(300)
  const editBox = () => document.querySelector('.ohchat-edit textarea')
  step('edit-box-prefilled', editBox()?.value === '可停止的长任务', editBox()?.value)
  setTextarea(editBox(), '修改后重新发送')
  await sleep(150)
  document.querySelector('.ohchat-edit .primary')?.click()
  await sleep(2600)
  const editedBubbles = [...document.querySelectorAll('.ohchat-msg.user .bubble')].filter((n) =>
    n.textContent?.includes('修改后重新发送'),
  )
  const oldBubbles = [...document.querySelectorAll('.ohchat-msg.user .bubble')].filter((n) =>
    n.textContent?.includes('可停止的长任务'),
  )
  step(
    'edited-in-place',
    editedBubbles.length === 1 && oldBubbles.length === 0,
    { edited: editedBubbles.length, old: oldBubbles.length },
  )
  step(
    'edit-reply-arrived',
    [...document.querySelectorAll('.ohchat-msg.assistant .bubble')].some((n) =>
      n.textContent?.includes('你好，这是流式回复'),
    ),
  )
  step('edited-actions-gone', document.querySelectorAll('.ohchat-msg-actions').length === 0)

  // Agent switch away from the current session starts a new chat.
  const triggers = [...document.querySelectorAll('.ohchat-picker-row .select-trigger')]
  step('agent-picker', triggers.length === 2, triggers.map((t) => t.textContent?.trim()))
  triggers[0]?.click()
  await sleep(300)
  const option = [...document.querySelectorAll('.select-panel .select-option, .select-option')].find((n) => n.textContent?.includes('测试助手B'))
  step('agent-options', !!option, {
    panels: document.querySelectorAll('.select-panel').length,
    options: [...document.querySelectorAll('.select-option')].map((n) => n.textContent?.trim()),
    disabled: triggers[0]?.disabled,
  })
  option?.click()
  await sleep(500)
  step('switch-agent-new-chat', !!document.querySelector('.ohchat-welcome'))

  // Bulk manage: enter via ⋯ menu, select all, delete.
  const target = rowByTitle('置顶的旧会话')
  target?.querySelector('.row-more')?.click()
  await sleep(300)
  ;[...document.querySelectorAll('.session-menu .menu-row')].find((n) => n.textContent?.includes('批量管理'))?.click()
  await sleep(300)
  step('bulk-bar', !!document.querySelector('.ohchat-bulk-bar'))
  step(
    'bulk-titles-visible',
    rows().length > 0 && rows().every((r) => (r.querySelector('.title')?.getBoundingClientRect().width ?? 0) > 80),
    rows().map((r) => r.querySelector('.title')?.getBoundingClientRect().width),
  )
  for (const check of [...document.querySelectorAll('.ohchat-session-row .check')]) {
    if (!check.checked) check.click()
  }
  await sleep(200)
  ;[...document.querySelectorAll('.ohchat-bulk-bar button')].find((n) => n.textContent?.trim() === '删除')?.click()
  await sleep(300)
  step('delete-confirm', !!document.querySelector('.ohchat-modal'))
  ;[...document.querySelectorAll('.ohchat-modal .actions button')].find((n) => n.textContent?.includes('删除'))?.click()
  await sleep(700)
  step('bulk-deleted', rows().length === 0, rows().map((r) => r.querySelector('.title')?.textContent))

  out.ok = out.steps.every((s) => s.ok)
  return out
})()`

async function main() {
  await new Promise((resolve) => backend.listen(PORT, '127.0.0.1', resolve))
  const userData = mkdtempSync(join(tmpdir(), 'ohchat-ui-'))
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
    const mainWs = await cdpPage((t) => !t.url.includes('#ohchat'))
    const login = await evaluate(mainWs, LOGIN_SCRIPT)
    await evaluate(mainWs, 'setTimeout(() => location.reload(), 50); true')
    await sleep(2500)
    const opened = await evaluate(await cdpPage((t) => !t.url.includes('#ohchat')), OPEN_SCRIPT)
    if (!opened.ok) throw new Error(`open failed: ${JSON.stringify(opened)}`)
    const ohchatWs = await cdpPage((t) => t.url.includes('#ohchat'))
    const ui = await evaluate(ohchatWs, OHCHAT_SCRIPT)
    const steps = [{ name: 'login', ok: login.ok }, { name: 'window-opened', ok: true }, ...ui.steps]

    // Close OhChat alone: main window must survive.
    await evaluate(ohchatWs, 'window.close(); true').catch(() => undefined)
    await sleep(800)
    let pages = await cdpPages()
    steps.push({ name: 'close-ohchat-main-survives', ok: !pages.some((t) => t.url.includes('#ohchat')) && pages.length >= 1 })

    // Reopen, then quit the main window: OhChat must go with it.
    await evaluate(await cdpPage((t) => !t.url.includes('#ohchat')), OPEN_SCRIPT)
    await sleep(800)
    pages = await cdpPages()
    steps.push({ name: 'reopen', ok: pages.some((t) => t.url.includes('#ohchat')) })
    const mainAgain = await cdpPage((t) => !t.url.includes('#ohchat'))
    await evaluate(mainAgain, 'window.close(); true').catch(() => undefined)
    await sleep(1500)
    let gone = false
    try {
      pages = await cdpPages()
      gone = pages.length === 0
    } catch {
      gone = true // CDP port down = app quit
    }
    steps.push({ name: 'quit-closes-ohchat', ok: gone })

    result = { ok: steps.every((s) => s.ok), steps }
  } catch (error) {
    result = { ok: false, error: String(error), apiLog: apiLog.slice(-30) }
  } finally {
    child.kill('SIGKILL')
    try {
      execFileSync('pkill', ['-f', `user-data-dir=${userData}`])
      execFileSync('pkill', ['-f', `user-data-dir=/private${userData}`])
    } catch { /* already gone */ }
    backend.close()
    rmSync(userData, { recursive: true, force: true })
  }
  console.log(`OHCHATTEST ${JSON.stringify(result)}`)
  process.exit(result.ok ? 0 : 1)
}

main()