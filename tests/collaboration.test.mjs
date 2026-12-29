/**
 * Collaboration: summary projection, switch enforcement, artifact path guard.
 * Pure modules + injected fakes — no Electron, no network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  projectHistoryRows,
  projectSummaryRows,
  statusRow,
  isImagePath,
} from '../src/shared/collabSummary.ts'
import { CollaborationService, collabWsUrl } from '../src/main/services/CollaborationService.ts'
import { DEFAULT_COLLABORATION } from '../src/main/services/SettingsService.ts'

test('摘要投影：保留用户/思考/工具命令与结果/助手正文，过滤后台状态', () => {
  const long = 'x'.repeat(500)
  const events = [
    { seq: 1, at: 1, kind: 'user', text: '看看目录', attachments: [{ path: '/ws/a.txt', name: 'a.txt', kind: 'file' }] },
    { seq: 2, at: 2, kind: 'thought', messageId: 'm1', text: '内部思考' },
    { seq: 3, at: 3, kind: 'usage', size: 100, used: 10 },
    { seq: 4, at: 4, kind: 'config', configOptions: [] },
    { seq: 5, at: 5, kind: 'approval', approval: {} },
    { seq: 6, at: 6, kind: 'partial', text: '半截回答' },
    { seq: 7, at: 7, kind: 'assistant', messageId: 'm2', text: long },
    {
      seq: 8, at: 8, kind: 'tool', toolCallId: 't1', title: 'bash', status: 'completed',
      rawInput: { command: 'ls -la' },
      content: [{ type: 'content', content: { type: 'text', text: 'a.txt\nb.txt' } }],
    },
    { seq: 9, at: 9, kind: 'deliverables', source: 'present', files: [{ path: '/ws/报告.md' }, { path: '/ws/图.png', description: '截图' }] },
    { seq: 10, at: 10, kind: 'marker', level: 'info', text: '普通提示' },
    { seq: 11, at: 11, kind: 'marker', level: 'error', text: '出错了' },
  ]
  const rows = projectSummaryRows('task-1', events)
  assert.deepEqual(rows.map((r) => r.kind), [
    'user', 'thought', 'assistant', 'assistant', 'tool', 'deliverables', 'status',
  ])
  assert.equal(rows[0].text, '看看目录')
  assert.deepEqual(rows[0].attachments, ['a.txt'])
  assert.equal(rows[1].text, '内部思考')
  assert.equal(rows[2].text, '半截回答', 'a salvaged partial answer stays visible')
  assert.equal(rows[3].text, long, 'assistant text is not truncated at 200 chars')
  assert.equal(rows[3].truncated, false)
  assert.equal(rows[4].title, 'bash')
  assert.equal(rows[4].input, 'ls -la')
  assert.equal(rows[4].result, 'a.txt\nb.txt')
  assert.deepEqual(rows[5].files.map((f) => [f.name, f.isImage]), [['报告.md', false], ['图.png', true]])
  assert.equal(rows[6].status, 'marker')
  assert.equal(rows[6].title, '出错了')
})

test('历史投影：折叠同一消息/工具更新后返回完整时间线', () => {
  const events = [
    { seq: 1, at: 1, kind: 'user', text: '在哪个目录' },
    { seq: 2, at: 2, kind: 'assistant', messageId: 'm1', text: '我先' },
    { seq: 3, at: 3, kind: 'assistant', messageId: 'm1', text: '检查一下' },
    { seq: 4, at: 4, kind: 'tool', toolCallId: 't1', title: 'bash', status: 'in_progress', rawInput: { command: 'pwd' } },
    { seq: 5, at: 5, kind: 'tool', toolCallId: 't1', title: 't1', status: 'completed', content: '/tmp' },
  ]
  const rows = projectHistoryRows('task-h', events)
  assert.deepEqual(rows.map((r) => r.kind), ['user', 'assistant', 'tool'])
  assert.equal(rows[1].text, '我先检查一下')
  assert.equal(rows[2].title, 'bash')
  assert.equal(rows[2].status, 'completed')
  assert.equal(rows[2].input, 'pwd')
  assert.equal(rows[2].result, '/tmp')
})

test('状态行携带任务状态与错误摘要', () => {
  const row = statusRow({ id: 't', title: '任务', status: 'needs_you', lastError: 'e'.repeat(400) })
  assert.equal(row.kind, 'status')
  assert.equal(row.status, 'needs_you')
  assert.equal(row.lastError.length, 200)
  assert.equal(isImagePath('/a/b.JPG'), true)
  assert.equal(isImagePath('/a/b.md'), false)
})

// -- service-level fakes ------------------------------------------------------

class FakeSocket {
  static instances = []
  readyState = 0
  sent = []
  constructor(url) {
    this.url = url
    FakeSocket.instances.push(this)
  }
  send(data) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = 3; this.onclose?.() }
  open() { this.readyState = 1; this.onopen?.() }
  receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }) }
}

function makeService({ flags = {}, tasks = {}, dir, ticket = 'ohwst_test_ticket', providers = [] } = {}) {
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), `collab-test-${process.pid}-`))
  const settings = {
    collaboration: { ...DEFAULT_COLLABORATION, enabled: true, ...flags },
    providers,
  }
  const calls = []
  const ticketCalls = []
  const task = {
    id: 'task-1', workspaceId: 'ws-1', title: '测试任务', status: 'running',
    cwd: dataDir, updatedAt: 1, archivedAt: null, lastError: null,
  }
  const timeline = [
    { seq: 1, at: 1, kind: 'deliverables', source: 'present', files: [{ path: join(dataDir, 'out.txt') }] },
  ]
  writeFileSync(join(dataDir, 'out.txt'), '产物内容')
  const service = new CollaborationService({
    dataDir,
    getSettings: () => settings,
    credentials: () => ({ base: 'https://backend.test/v1' }),
    client: { backendRequest: async () => ({}) },
    getWsTicket: async () => {
      ticketCalls.push(Date.now())
      return { ticket }
    },
    socketFactory: (url) => new FakeSocket(url),
    tasks: {
      listWorkspaces: () => [{ id: 'ws-1', name: '工作区', path: dataDir, paths: [dataDir] }],
      listTasks: () => [task],
      getTask: (id) => (id === 'task-1' ? task : undefined),
      getTimeline: () => timeline,
      createTask: (input) => { calls.push(['createTask', input]); return task },
      startTask: async (id) => { calls.push(['startTask', id]); return task },
      sendPrompt: async (id, text) => { calls.push(['sendPrompt', id, text]); return task },
      deleteTask: async (id) => { calls.push(['deleteTask', id]) },
      renameTask: (id, title) => { calls.push(['renameTask', id, title]); task.title = title; return task },
      pinTask: (id, pinned) => { calls.push(['pinTask', id, pinned]); task.pinnedAt = pinned ? 1000 : null; return task },
      archiveTask: (id) => { calls.push(['archiveTask', id]); task.archivedAt = 1000; return task },
      markTaskUnread: (id) => { calls.push(['markTaskUnread', id]); task.unread = true; return task },
      markTaskRead: (id) => { calls.push(['markTaskRead', id]); task.unread = false; return task },
      listModelChoices: async () => [],
      isModelAllowed: () => true,
      ...tasks,
    },
  })
  return { service, calls, settings, dataDir, ticketCalls }
}

async function connectedService(opts) {
  const ctx = makeService(opts)
  const before = FakeSocket.instances.length
  ctx.service.start()
  for (let i = 0; i < 10 && FakeSocket.instances.length <= before; i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  const socket = FakeSocket.instances.at(-1)
  assert.ok(socket, 'socket should be created after ticket exchange')
  socket.open()
  await new Promise((resolve) => setImmediate(resolve))
  return { ...ctx, socket }
}

test('注册帧携带设备 ID 与协作开关；心跳周期发送', async () => {
  const { service, socket } = await connectedService()
  const register = socket.sent.find((f) => f.type === 'register')
  assert.ok(register)
  assert.equal(register.deviceId, service.deviceId)
  assert.equal(register.collaboration.enabled, true)
  assert.equal(service.status().connected, true)
  service.stop()
})

test('总开关关闭时拒绝一切写指令并回报失败', async () => {
  const { service, socket, calls } = await connectedService({ flags: { enabled: false } })
  socket.receive({ type: 'command', commandId: 1, kind: 'send_message', payload: { taskId: 'task-1', text: 'hi' } })
  await new Promise((resolve) => setImmediate(resolve))
  const result = socket.sent.find((f) => f.type === 'command_result')
  assert.equal(result.ok, false)
  assert.match(result.error, /未开启协作/)
  assert.equal(calls.length, 0)
  service.stop()
})

test('子开关分别拦截新建/删除/发消息', async () => {
  const { service, socket } = await connectedService({
    flags: { allowCreateSession: false, allowDeleteSession: false, allowSendTask: false },
  })
  for (const [commandId, kind, payload] of [
    [1, 'create_session', { workspaceId: 'ws-1', goal: 'g' }],
    [2, 'delete_session', { taskId: 'task-1' }],
    [3, 'send_message', { taskId: 'task-1', text: 't' }],
  ]) {
    socket.receive({ type: 'command', commandId, kind, payload })
  }
  await new Promise((resolve) => setImmediate(resolve))
  const results = socket.sent.filter((f) => f.type === 'command_result')
  assert.equal(results.length, 3)
  assert.ok(results.every((r) => r.ok === false))
  service.stop()
})

test('create_session 走 createTask+startTask，模型为 null（工作站默认）', async () => {
  const { service, socket, calls } = await connectedService()
  socket.receive({ type: 'command', commandId: 9, kind: 'create_session', payload: { workspaceId: 'ws-1', goal: '写个脚本', title: '' } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls[0], ['createTask', { workspaceId: 'ws-1', title: '写个脚本', goal: '写个脚本', model: null }])
  assert.deepEqual(calls[1], ['startTask', 'task-1'])
  const result = socket.sent.find((f) => f.type === 'command_result' && f.commandId === 9)
  assert.equal(result.ok, true)
  assert.equal(result.result.task.id, 'task-1')
  service.stop()
})

test('产物路径必须属于该会话产物清单，越界路径拒绝', async () => {
  const { service, socket } = await connectedService()
  socket.receive({ type: 'command', commandId: 5, kind: 'artifact_request', payload: { taskId: 'task-1', path: '/etc/passwd', kind: 'original' } })
  await new Promise((resolve) => setImmediate(resolve))
  const result = socket.sent.find((f) => f.type === 'command_result' && f.commandId === 5)
  assert.equal(result.ok, false)
  assert.match(result.error, /产物清单/)
  service.stop()
})

test('时间线摘要经 WS 上报且保留用户/思考/助手行', async () => {
  const { service, socket } = await connectedService()
  service.onTimeline('task-1', [
    { seq: 1, at: 1, kind: 'user', text: '问题' },
    { seq: 2, at: 2, kind: 'thought', messageId: 'm', text: '思考' },
    { seq: 3, at: 3, kind: 'assistant', messageId: 'm2', text: '回答' },
  ])
  const summary = socket.sent.find((f) => f.type === 'summary')
  assert.ok(summary)
  assert.deepEqual(summary.rows.map((row) => row.kind), ['user', 'thought', 'assistant'])
  service.stop()
})

test('session_history 返回折叠后的历史会话摘要，不受子权限开关限制', async () => {
  const timeline = [
    { seq: 1, at: 1, kind: 'user', text: '历史问题' },
    { seq: 2, at: 2, kind: 'thought', messageId: 'm1', text: '历史思考' },
    { seq: 3, at: 3, kind: 'assistant', messageId: 'm2', text: '历史回答' },
    { seq: 4, at: 4, kind: 'tool', toolCallId: 't1', title: 'bash', status: 'completed', rawInput: { command: 'ls' }, content: 'a.txt' },
  ]
  const { service, socket } = await connectedService({
    flags: { allowCreateSession: false, allowDeleteSession: false, allowSendTask: false },
    tasks: { getTimeline: () => timeline },
  })
  socket.receive({ type: 'command', commandId: 13, kind: 'session_history', payload: { taskId: 'task-1' } })
  await new Promise((resolve) => setImmediate(resolve))
  const result = socket.sent.find((f) => f.type === 'command_result' && f.commandId === 13)
  assert.ok(result)
  assert.equal(result.ok, true)
  assert.deepEqual(result.result.rows.map((row) => row.kind), ['user', 'thought', 'assistant', 'tool'])
  assert.equal(result.result.rows[2].text, '历史回答')
  assert.equal(result.result.rows[3].input, 'ls')
  assert.equal(result.result.rows[3].result, 'a.txt')
  service.stop()
})

test('设备 ID 持久化：同目录重建服务保持不变', () => {
  const dir = mkdtempSync(join(tmpdir(), `collab-device-${process.pid}-`))
  const first = makeService({ dir })
  const second = makeService({ dir })
  assert.equal(first.service.deviceId, second.service.deviceId)
})

test('WS 连接使用一次性 ticket 鉴权，URL 不再携带 token/apiKey', async () => {
  const { service, socket } = await connectedService({ ticket: 'ohwst_one_time' })
  const url = new URL(socket.url)
  assert.equal(url.protocol, 'wss:')
  assert.equal(url.pathname, '/v1/workstation/collab')
  assert.equal(url.searchParams.get('ticket'), 'ohwst_one_time')
  assert.equal(url.searchParams.get('deviceId'), service.deviceId)
  assert.equal(url.searchParams.get('token'), null)
  assert.equal(url.searchParams.get('apiKey'), null)
  assert.ok(!socket.url.includes('ohu_') && !socket.url.includes('oh_'))
  service.stop()

  const pure = new URL(collabWsUrl('https://backend.test/v1', 'ohwst_abc', 'device-1'))
  assert.equal(pure.protocol, 'wss:')
  assert.equal(pure.searchParams.get('ticket'), 'ohwst_abc')
  assert.equal(pure.searchParams.get('deviceId'), 'device-1')
  assert.equal(pure.searchParams.get('token'), null)
  assert.equal(pure.searchParams.get('apiKey'), null)
})

test('重连重新换取 ws ticket', async () => {
  const { service, socket, ticketCalls } = await connectedService({ ticket: 'ohwst_reconnect_1' })
  const firstUrl = new URL(socket.url)
  assert.equal(firstUrl.searchParams.get('ticket'), 'ohwst_reconnect_1')
  assert.equal(ticketCalls.length, 1)
  // Drop the socket: the service must fetch a fresh ticket before reconnecting.
  socket.close()
  service.wake()
  for (let i = 0; i < 10 && ticketCalls.length < 2; i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.ok(ticketCalls.length >= 2, 'reconnect exchanges a new ticket')
  service.stop()
})

test('rename/pin/archive/mark_read 管理指令返回 taskBrief，list_models 过滤隐藏模型', async () => {
  const modelValue = JSON.stringify(['p', 'm1'])
  const hiddenValue = JSON.stringify(['p', 'hidden'])
  const { service, socket, calls } = await connectedService({
    providers: [{ id: 'p', modelPrefs: { hidden: { visible: false } } }],
    tasks: {
      listModelChoices: async () => [
        {
          id: 'model',
          options: [
            {
              group: 'p',
              name: 'P',
              options: [
                { value: modelValue, name: 'm1' },
                { value: hiddenValue, name: 'hidden' },
              ],
            },
          ],
        },
      ],
    },
  })
  for (const [commandId, kind, payload] of [
    [21, 'rename_session', { taskId: 'task-1', title: '新名字' }],
    [22, 'pin_session', { taskId: 'task-1', pinned: true }],
    [23, 'archive_session', { taskId: 'task-1' }],
    [24, 'mark_read', { taskId: 'task-1' }],
    [25, 'list_models', {}],
  ]) {
    socket.receive({ type: 'command', commandId, kind, payload })
  }
  await new Promise((resolve) => setImmediate(resolve))
  const results = socket.sent.filter((f) => f.type === 'command_result')
  assert.equal(results.length, 5)
  assert.ok(results.every((r) => r.ok === true), JSON.stringify(results))
  assert.equal(results.find((r) => r.commandId === 21).result.task.title, '新名字')
  assert.ok(results.find((r) => r.commandId === 22).result.task.pinnedAt)
  assert.ok(results.find((r) => r.commandId === 23).result.task.archivedAt)
  assert.equal(results.find((r) => r.commandId === 24).result.task.unread, false)
  assert.deepEqual(
    results.find((r) => r.commandId === 25).result.models.map((m) => m.value),
    [modelValue],
  )
  assert.ok(calls.some((c) => c[0] === 'renameTask' && c[2] === '新名字'))
  service.stop()
})

test('管理指令受 allowDeleteSession 开关限制，list_models 只读不受限', async () => {
  const { service, socket } = await connectedService({
    flags: { allowDeleteSession: false },
    tasks: { listModelChoices: async () => [{ id: 'model', options: [] }] },
  })
  for (const [commandId, kind, payload] of [
    [31, 'rename_session', { taskId: 'task-1', title: 'x' }],
    [32, 'pin_session', { taskId: 'task-1', pinned: true }],
    [33, 'archive_session', { taskId: 'task-1' }],
    [34, 'mark_read', { taskId: 'task-1' }],
    [35, 'list_models', {}],
  ]) {
    socket.receive({ type: 'command', commandId, kind, payload })
  }
  await new Promise((resolve) => setImmediate(resolve))
  const results = socket.sent.filter((f) => f.type === 'command_result')
  const blocked = results.filter((r) => r.commandId <= 34)
  assert.equal(blocked.length, 4)
  assert.ok(blocked.every((r) => r.ok === false && /未允许管理会话/.test(r.error)))
  assert.equal(results.find((r) => r.commandId === 35).ok, true)
  service.stop()
})

test('create_session 校验并透传所选模型，非法模型拒绝', async () => {
  const { service, socket, calls } = await connectedService({
    tasks: { isModelAllowed: (provider) => provider === 'p' },
  })
  socket.receive({
    type: 'command',
    commandId: 41,
    kind: 'create_session',
    payload: { workspaceId: 'ws-1', goal: 'g', title: '', model: JSON.stringify(['p', 'm']) },
  })
  socket.receive({
    type: 'command',
    commandId: 42,
    kind: 'create_session',
    payload: { workspaceId: 'ws-1', goal: 'g', title: '', model: JSON.stringify(['bad', 'm']) },
  })
  await new Promise((resolve) => setImmediate(resolve))
  const ok = socket.sent.find((f) => f.type === 'command_result' && f.commandId === 41)
  assert.equal(ok.ok, true)
  assert.deepEqual(calls[0], [
    'createTask',
    { workspaceId: 'ws-1', title: 'g', goal: 'g', model: { provider: 'p', model: 'm' } },
  ])
  const bad = socket.sent.find((f) => f.type === 'command_result' && f.commandId === 42)
  assert.equal(bad.ok, false)
  assert.match(bad.error, /模型不可用/)
  service.stop()
})

test('助手输出会把任务标为未读，状态摘要携带置顶/未读/归档元数据', async () => {
  const { service, socket, calls } = await connectedService()
  service.onTimeline('task-1', [
    { seq: 1, at: 1, kind: 'assistant', messageId: 'm1', text: '回答' },
  ])
  assert.ok(calls.some((c) => c[0] === 'markTaskUnread' && c[1] === 'task-1'))

  service.onTaskChanged({
    id: 'task-1', title: '新名', status: 'review', pinnedAt: 123, unread: true, archivedAt: null,
  })
  const statusSummary = socket.sent.filter((f) => f.type === 'summary').at(-1)
  assert.equal(statusSummary.rows[0].title, '新名')
  assert.equal(statusSummary.rows[0].pinnedAt, 123)
  assert.equal(statusSummary.rows[0].unread, true)

  service.onTaskChanged({
    id: 'task-1', title: '新名', status: 'review', pinnedAt: 123, unread: true, archivedAt: 999,
  })
  const archivedSummary = socket.sent.filter((f) => f.type === 'summary').at(-1)
  assert.equal(archivedSummary.rows[0].archivedAt, 999)
  service.stop()
})
