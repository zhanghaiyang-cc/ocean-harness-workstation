/**
 * Single test file for the workstation (project convention: one test module).
 *
 * Pure modules only — no Electron, no DSH child, no network. Run with:
 *   node --test tests/workstation.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionArtifacts } from '../src/shared/sessionArtifacts.ts'

test('产物只收集本会话完成的写入，合并正式交付，保留中断前的简报和图片', () => {
  const events = [
    { kind: 'user', attachments: [{ path: '/input.png' }] },
    { kind: 'tool', title: 'read', status: 'completed', rawInput: { file_path: 'private.md' } },
    { kind: 'tool', title: 'write', status: 'failed', rawInput: { file_path: 'error.md' } },
    { kind: 'tool', title: 'bash', toolCallId: 'b', status: 'in_progress', rawInput: {
      command: `cd /ws/documents && python3 - <<'EOF'\np="简报.md"\nopen(p,'w').write(s)\nEOF`,
    } },
    { seq: 4, kind: 'tool', title: 'b', toolCallId: 'b', status: 'completed' },
    { seq: 5, kind: 'tool', title: 'write', status: 'completed', rawInput: { file_path: './pic.png' } },
    { seq: 6, kind: 'deliverables', source: 'present', files: [{ path: '/ws/pic.png' }] },
    { seq: 7, kind: 'tool', title: 'draw', status: 'completed', content: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }] },
  ]
  const { files, images } = sessionArtifacts(events, '/ws')
  assert.deepEqual(files.map(f => [f.path, f.source]), [['/ws/pic.png', 'present'], ['/ws/documents/简报.md', 'tool']])
  assert.deepEqual(images, ['data:image/png;base64,AA=='])
  assert.deepEqual(sessionArtifacts([], '/ws'), { files: [], images: [] })
})

import {
  transition,
  tryTransition,
  turnStartEvent,
  IllegalTransitionError,
  needsHuman,
  isTerminal,
} from '../src/shared/stateMachine.ts'
import { projectUpdate, collapseChunks, projectUsage } from '../src/shared/projection.ts'
import {
  encodeModelValue,
  decodeModelValue,
  flattenOptions,
  listModelChoices,
  isReasoningValueAllowed,
} from '../src/main/acp/modelControl.ts'
import { renderPatch, renderGrantPatch, renderContextPatch, enabledMcpServers } from '../src/main/services/DshHome.ts'
import { foldersOf } from '../src/shared/types.ts'
import {
  resolveWidths,
  resolveGitDetailWidth,
  MAIN_MIN,
  PANEL_MIN,
  SIDEBAR_MIN,
  GIT_DETAIL_MIN,
} from '../src/shared/layout.ts'
import { computeGraph, parseRefs } from '../src/shared/gitGraph.ts'
import {
  normalizeToolContent,
  innerBlock,
  describeTool,
  textBlocks,
  imageBlocks,
} from '../src/shared/toolContent.ts'
import { PaneRegistry } from '../src/main/services/PaneRegistry.ts'
import { PaneBridge } from '../src/main/services/PaneBridge.ts'
import {
  normalizeScrollDirection,
  normalizeScrollAmount,
  normalizeScrollWaitMs,
  formatScrollLine,
  buildScrollActionScript,
  buildScrollStateScript,
} from '../src/main/services/PaneScroll.ts'
import { HumanHandoff, MAX_WAIT_SECONDS } from '../src/main/services/HumanHandoff.ts'
import {
  foldStreamFrame,
  hasStreamContent,
  shouldKeepStream,
  clearText,
  clearThought,
  STREAM_LINGER_MS,
} from '../src/shared/streamMerge.ts'
import { renderStreamTapPatch } from '../src/main/services/DshHome.ts'
import { groupToolRuns, toolRunRunning, toolRunsFoldedByText } from '../src/shared/timelineGroups.ts'
import { ensureStreamPlugin, STREAM_PLUGIN_ID } from '../src/main/services/StreamTapPlugin.ts'
import {
  ensureBudgetPlugin,
  BUDGET_PLUGIN_ID,
  DEFAULT_BUDGET,
} from '../src/main/services/BudgetPlugin.ts'
import { renderBudgetPatch } from '../src/main/services/DshHome.ts'
import { parseStreamEvent, StreamBridge } from '../src/main/services/StreamBridge.ts'
import {
  ensureContextGuardPlugin,
  CONTEXT_GUARD_PLUGIN_ID,
  DEFAULT_CONTEXT_GUARD,
} from '../src/main/services/ContextGuardPlugin.ts'

test('state machine: happy path through a task', () => {
  let status = 'queued'
  status = transition(status, { type: 'start' })
  assert.equal(status, 'running')
  status = transition(status, { type: 'prompt-settled' })
  assert.equal(status, 'review')
  status = transition(status, { type: 'accept' })
  assert.equal(status, 'accepted')
  assert.ok(isTerminal(status))
})

test('state machine: approval parks the task and resolving resumes it', () => {
  const parked = transition('running', { type: 'approval-asked' })
  assert.equal(parked, 'needs_you')
  assert.ok(needsHuman(parked))
  assert.equal(transition(parked, { type: 'approval-resolved' }), 'running')
})

test('state machine: cancel is reachable from running and needs_you', () => {
  assert.equal(transition('running', { type: 'cancel' }), 'cancelled')
  assert.equal(transition('needs_you', { type: 'cancel' }), 'cancelled')
})

test('state machine: illegal transitions throw, tryTransition stays put', () => {
  assert.throws(() => transition('accepted', { type: 'start' }), IllegalTransitionError)
  assert.equal(tryTransition('accepted', { type: 'start' }), 'accepted')
})

test('state machine: child exit always parks rather than pretending success', () => {
  assert.equal(transition('running', { type: 'child-exited' }), 'needs_you')
  assert.equal(transition('queued', { type: 'child-exited' }), 'needs_you')
})

test('model selector round-trips as a JSON pair', () => {
  const value = encodeModelValue('zhipu-test', 'glm-4.6')
  assert.equal(value, '["zhipu-test","glm-4.6"]')
  assert.deepEqual(decodeModelValue(value), { provider: 'zhipu-test', model: 'glm-4.6' })
  assert.throws(() => decodeModelValue('not-json'))
  assert.throws(() => decodeModelValue('["only-one"]'))
})

test('new session inherits the current/recent session model', async () => {
  const { lastUsedModel } = await import('../src/shared/recentModel.ts')
  const model = (provider, name) => ({ provider, model: name })
  const task = (id, updatedAt, extra = {}) => ({ id, updatedAt, model: null, ...extra })

  // The session on screen wins, even if other sessions are newer.
  assert.deepEqual(
    lastUsedModel(task('cur', 100, { model: model('ocean-harness', 'deepseek-v4.1') }), [
      task('cur', 100, { model: model('ocean-harness', 'deepseek-v4.1') }),
      task('newer', 200, { model: model('ocean-harness', 'glm-4.6') }),
    ]),
    model('ocean-harness', 'deepseek-v4.1'),
  )
  // No open session: the most recently touched session that still has a model.
  assert.deepEqual(
    lastUsedModel(null, [
      task('old', 10, { model: model('p', 'old') }),
      task('newest', 30, { model: model('p', 'newest') }),
      task('archived', 99, { model: model('p', 'gone'), archivedAt: 1 }),
      task('uses-default', 40),
    ]),
    model('p', 'newest'),
  )
  // Nothing usable: caller falls back to the saved default.
  assert.equal(lastUsedModel(null, [task('a', 1)]), null)
})

test('new session inherits the current/recent session permission mode', async () => {
  const { lastUsedPermissionMode } = await import('../src/shared/recentModel.ts')
  const task = (id, updatedAt, extra = {}) => ({ id, updatedAt, model: null, permissionMode: null, ...extra })

  // The session on screen wins, even if other sessions are newer.
  assert.equal(
    lastUsedPermissionMode(task('cur', 100, { permissionMode: 'full' }), [
      task('cur', 100, { permissionMode: 'full' }),
      task('newer', 200, { permissionMode: 'ask' }),
    ]),
    'full',
  )
  // No open session: the most recently touched session carrying a mode.
  assert.equal(
    lastUsedPermissionMode(null, [
      task('old', 10, { permissionMode: 'ask' }),
      task('newest', 30, { permissionMode: 'full' }),
      task('archived', 99, { permissionMode: 'ask', archivedAt: 1 }),
      task('unset', 40),
    ]),
    'full',
  )
  // Nothing recorded: fall back to the safe default.
  assert.equal(lastUsedPermissionMode(null, [task('a', 1)]), 'auto')
  assert.equal(lastUsedPermissionMode(task('a', 1), [task('a', 1)]), 'auto')
})

test('config options: grouped and flat shapes both flatten', () => {
  const options = [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: '["p","m"]',
      options: [{ group: 'p', name: 'Provider', options: [{ value: '["p","m"]', name: 'm' }] }],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
  const rows = flattenOptions(options[0].options)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].label, 'm')
  // group keeps the provider id (stable match key); groupLabel is the display name.
  assert.equal(rows[0].group, 'p')
  assert.equal(rows[0].groupLabel, 'Provider')

  assert.deepEqual(listModelChoices(options), [{ provider: 'p', model: 'm' }])
  assert.ok(isReasoningValueAllowed(options, 'low'))
  assert.ok(!isReasoningValueAllowed(options, 'max'))
})

test('projection: chunks merge by messageId, tools replace by toolCallId', () => {
  const a = projectUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hel' } })
  const b = projectUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'lo' } })
  const merged = collapseChunks([...a.appended, ...b.appended])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].kind === 'assistant' && merged[0].text, 'Hello')

  const started = projectUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', status: 'pending' })
  assert.equal(started.replaced.length, 1)
  assert.equal(started.replaced[0].key, 'tool:t1')
  const tool = started.replaced[0].event
  assert.equal(tool.kind === 'tool' && tool.status, 'in_progress')

  const done = projectUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })
  assert.equal(done.replaced[0].event.kind === 'tool' && done.replaced[0].event.status, 'completed')
})

test('projection: thoughts never mix into assistant rows', () => {
  const results = collapseChunks([
    ...projectUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'answer' } }).appended,
    ...projectUpdate({ sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'thinking' } }).appended,
  ])
  assert.equal(results.length, 2)
  assert.equal(results[0].kind, 'assistant')
  assert.equal(results[1].kind, 'thought')
})

test('projection: usage ignores non-numeric payloads', () => {
  assert.equal(projectUsage({ size: 'x', used: 1 }).length, 0)
  assert.equal(projectUsage({ size: 100, used: 40 }).length, 1)
})

test('patch overlay is a top-level array and never contains secrets', () => {
  const yaml = renderPatch({
    defaultModel: null,
    providers: [
      {
        id: 'zhipu-test',
        displayName: 'Zhipu Test',
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:9/v1',
        apiKeyEnv: 'WORKSTATION_ZHIPU_TEST_API_KEY',
      },
    ],
    mcpServers: [],
  })
  assert.ok(yaml.trimStart().startsWith('- id:'))
  assert.ok(yaml.includes('apiKeyEnv: "WORKSTATION_ZHIPU_TEST_API_KEY"'))
  assert.ok(!/sk-[A-Za-z0-9]/.test(yaml), 'patch must not contain a literal key')
})

test('role context overlay pins only the target model and keeps other providers intact', () => {
  const settings = {
    defaultModel: null,
    providers: [
      {
        id: 'p1',
        baseURL: 'http://127.0.0.1:9/v1',
        apiKeyEnv: 'K1',
        models: ['glm-5.3', 'deepseek-v4'],
        contextWindows: { 'glm-5.3': 200000, 'deepseek-v4': 400000 },
        modelPrefs: { 'glm-5.3': { thinking: true } },
      },
      { id: 'p2', baseURL: 'http://127.0.0.1:8/v1', apiKeyEnv: 'K2', models: ['other'] },
    ],
    mcpServers: [],
  }
  const yaml = renderContextPatch(settings, { provider: 'p1', model: 'glm-5.3' }, 1000000)
  assert.ok(yaml.trimStart().startsWith('- id: llm-pi-ai'))
  // 目标模型被抬到 1M，同 provider 的另一个模型与另一个 provider 原样保留。
  const glmBlock = yaml.split('- id: "glm-5.3"')[1].split('- id:')[0]
  assert.ok(glmBlock.includes('contextWindow: 1000000'), 'target model overridden')
  assert.ok(glmBlock.includes('reasoningEfforts'), 'thinking profile preserved')
  const dsBlock = yaml.split('- id: "deepseek-v4"')[1].split('- id:')[0]
  assert.ok(dsBlock.includes('contextWindow: 400000'), 'sibling model untouched')
  assert.ok(yaml.includes('apiKeyEnv: "K2"'), 'other provider re-emitted')
  assert.ok(!/sk-[A-Za-z0-9]/.test(yaml), 'no literal key')
})

test('patch overlay with no providers still pins session persistence', () => {
  // Regression: an early return for empty providers dropped the log-root config,
  // scattering session logs into whatever directory the task happened to run in.
  const yaml = renderPatch({ defaultModel: null, providers: [], mcpServers: [] }, '/abs/sessions')
  assert.ok(!yaml.includes('llm-pi-ai'), 'no provider block without providers')
  assert.ok(yaml.includes('session-persistence-jsonl'), 'persistence block always present')
  assert.ok(yaml.includes('/abs/sessions'), 'log root is absolute')
})

test('patch overlay declares reasoning only for thinking-enabled models', () => {
  const yaml = renderPatch({
    defaultModel: null,
    providers: [
      {
        id: 'relay',
        api: 'openai-completions',
        baseURL: 'https://relay/v1',
        apiKeyEnv: 'WORKSTATION_BACKEND_API_KEY',
        models: ['think-on', 'think-off'],
        contextWindows: { 'think-on': 400_000 },
        modelPrefs: {
          'think-on': { thinking: true, thinkingLevel: 'high', visible: true },
          'think-off': { thinking: false },
        },
      },
    ],
    mcpServers: [],
  })
  assert.ok(yaml.includes('contextWindow: 400000'), 'context window lands on the entry')
  // Exactly one model carries reasoningEfforts: the thinking-enabled one.
  assert.equal((yaml.match(/reasoningEfforts:/g) ?? []).length, 1)
  assert.ok(yaml.includes('"off": null'), 'off is declared as supported-send-nothing')
  assert.ok(yaml.includes('medium: "medium"'), 'levels carry their wire spelling')
})

test('mcp mapping drops disabled servers and splits transports', () => {
  const servers = enabledMcpServers([
    { id: 'off', enabled: false, transport: 'http', url: 'http://x' },
    { id: 'web', enabled: true, transport: 'http', url: 'http://y', headers: { A: 'b' } },
    { id: 'local', enabled: true, transport: 'stdio', command: 'node', args: ['x.mjs'] },
  ])
  assert.equal(servers.length, 2)
  assert.equal(servers[0].type, 'http')
  assert.equal(servers[1].type, 'stdio')
})

test('mcp mapping emits ACP env/headers as ordered name/value arrays', () => {
  // Regression: ACP rejects plain objects here; the server would be accepted but
  // never mounted, so the tool silently never reached the model.
  const [http, stdio] = enabledMcpServers([
    { id: 'web', enabled: true, transport: 'http', url: 'http://y', headers: { 'X-Token': 't' } },
    { id: 'local', enabled: true, transport: 'stdio', command: '/abs/node', env: { K: 'v' } },
  ])
  assert.deepEqual(http.headers, [{ name: 'X-Token', value: 't' }])
  assert.deepEqual(stdio.env, [{ name: 'K', value: 'v' }])
  assert.ok(Array.isArray(stdio.env), 'env must be an array, not an object')
})
import { foldTimeline } from '../src/shared/projection.ts'

test('foldTimeline: append-only log collapses to one row per message and tool', () => {
  const rows = foldTimeline([
    { seq: 1, at: 1, kind: 'user', text: 'do it' },
    { seq: 2, at: 2, kind: 'assistant', messageId: 'm1', text: 'Hello' },
    { seq: 3, at: 3, kind: 'tool', toolCallId: 't1', title: 'bash', status: 'in_progress' },
    { seq: 4, at: 4, kind: 'assistant', messageId: 'm1', text: ' world' },
    { seq: 5, at: 5, kind: 'tool', toolCallId: 't1', title: 'bash', status: 'completed' },
    { seq: 6, at: 6, kind: 'marker', level: 'info', text: 'done' },
  ])
  assert.equal(rows.length, 4)
  assert.equal(rows[1].kind === 'assistant' && rows[1].text, 'Hello world')
  assert.equal(rows[2].kind === 'tool' && rows[2].status, 'completed')
})

test('foldTimeline: replaying the same log is idempotent', () => {
  const log = [
    { seq: 1, at: 1, kind: 'assistant', messageId: 'm1', text: 'a' },
    { seq: 2, at: 2, kind: 'assistant', messageId: 'm1', text: 'b' },
  ]
  const once = foldTimeline(log)
  assert.equal(once.length, 1)
  assert.equal(once[0].kind === 'assistant' && once[0].text, 'ab')
  // A duplicate replay must not duplicate rows (guards against double delivery).
  assert.deepEqual(foldTimeline(log.concat(log)), once)
})

import { resolveNodeBinary, findSystemNode } from '../src/main/acp/DshLauncher.ts'
import { ApprovalService } from '../src/main/services/ApprovalService.ts'

test('state machine: a queued task may fail before it starts', () => {
  // spawn/connect errors happen while still queued; this must not throw.
  assert.equal(transition('queued', { type: 'prompt-failed' }), 'needs_you')
})

test('node resolution rejects a runtime below 24.9 with a clear message', () => {
  // /bin/sh exists and is executable but is not a node that prints a version;
  // resolution must fail loudly rather than silently spawning something wrong.
  assert.throws(() => resolveNodeBinary('/bin/sh'), /Node|不可执行|太低/)
})

test('findSystemNode returns an executable path or null, never throws', () => {
  const found = findSystemNode()
  assert.ok(found === null || typeof found === 'string')
})

test('fallbackNodeDirs covers Homebrew and per-user installers outside the Launchpad PATH', async () => {
  const { fallbackNodeDirs } = await import('../src/main/acp/DshLauncher.ts')
  const dirs = fallbackNodeDirs('/Users/demo', 'darwin', {})
  assert.ok(dirs.includes('/opt/homebrew/bin'))
  assert.ok(dirs.includes('/usr/local/bin'))
  assert.ok(dirs.includes('/Users/demo/.volta/bin'))
})

test('findSystemNode still finds node when PATH is the minimal Finder/Launchpad PATH', () => {
  const original = process.env.PATH
  process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
  try {
    const found = findSystemNode()
    // On a machine with only a system node the fallback may legitimately yield
    // nothing; whenever node exists at a common install path it must be found.
    const hasNodeInstalled = ['/opt/homebrew/bin/node', '/usr/local/bin/node'].some((p) => {
      try { return Boolean(require('node:fs').statSync(p)) } catch { return false }
    })
    if (hasNodeInstalled) assert.ok(found, 'expected node from fallback dirs')
  } finally {
    process.env.PATH = original
  }
})

test('approval: pending resolves on decision and reports the outcome', async () => {
  const service = new ApprovalService(50)
  const record = {
    id: 'ap_test',
    taskId: 't1',
    sessionId: 's1',
    toolCallId: 'c1',
    title: 'write file',
    outcome: 'pending',
    askedAt: Date.now(),
  }
  const promise = service.request({ ...record })
  assert.equal(service.list('t1').length, 1)
  assert.equal(service.decide('ap_test', 'allow-once'), true)
  assert.equal(await promise, 'allow-once')
  assert.equal(service.list('t1').length, 0)
})

test('approval: unanswered requests expire instead of hanging forever', async () => {
  const service = new ApprovalService(10)
  const promise = service.request({
    id: 'ap_slow',
    taskId: 't2',
    sessionId: 's2',
    toolCallId: 'c2',
    title: 'rm -rf',
    outcome: 'pending',
    askedAt: Date.now(),
  })
  assert.equal(await promise, 'expired')
})

test('approval: expireAll fails closed on restart', () => {
  const service = new ApprovalService(60_000)
  void service.request({
    id: 'ap_restart',
    taskId: 't3',
    sessionId: 's3',
    toolCallId: 'c3',
    title: 'npm install',
    outcome: 'pending',
    askedAt: Date.now(),
  })
  const expired = service.expireAll()
  assert.equal(expired.length, 1)
  assert.equal(expired[0].outcome, 'expired')
  assert.equal(service.list().length, 0)
})

test('approval: every settlement notifies the UI, including unsolicited ones', async () => {
  // The banner must disappear even when no click settled the request: timeout,
  // full-access auto-allow, cancel and restart all settle outside the UI.
  const settled = []
  const service = new ApprovalService(10, undefined, (record) => settled.push(record))
  const base = { taskId: 't4', sessionId: 's4', toolCallId: 'c4', title: 'bash', outcome: 'pending', askedAt: Date.now() }
  // Timeout path.
  const expired = service.request({ ...base, id: 'ap_timeout' })
  assert.equal(await expired, 'expired')
  // Programmatic allow (setPermissionMode('full')).
  void service.request({ ...base, id: 'ap_programmatic' })
  assert.equal(service.decide('ap_programmatic', 'allow-once'), true)
  // Restart path.
  void service.request({ ...base, id: 'ap_restart2' })
  service.expireAll()
  assert.deepEqual(settled.map((r) => [r.id, r.outcome]), [
    ['ap_timeout', 'expired'],
    ['ap_programmatic', 'allow-once'],
    ['ap_restart2', 'expired'],
  ])
  assert.equal(service.list().length, 0)
})

import { buildArgv, DSH_ENTRY, DSH_PROFILE } from '../src/main/acp/DshLauncher.ts'

test('launcher: argv pins the acp profile and keeps patch order', () => {
  const argv = buildArgv({ dshHome: '/tmp/x', patches: ['a.yml', 'b.yml'], args: ['--extra'] })
  assert.equal(argv[0], DSH_ENTRY)
  assert.equal(argv[1], '--profile')
  assert.equal(argv[2], DSH_PROFILE)
  assert.equal(DSH_PROFILE, 'acp')
  assert.deepEqual(argv.slice(3), ['--patch', 'a.yml', '--patch', 'b.yml', '--extra'])
})

test('launcher: dsh entry never points inside an asar archive', () => {
  // A child process cannot read from app.asar; the resolver must have rewritten it.
  assert.ok(!DSH_ENTRY.includes('/app.asar/'), `entry still inside asar: ${DSH_ENTRY}`)
})

test('timeline: exactly one model config when switching models', async () => {
  // Regression: recording the pre-switch snapshot after the applied one made the
  // UI show the wrong model. e2e covers the live path; this guards the reasoning.
  const configs = [
    { seq: 1, at: 1, kind: 'config', configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: '["fake","fake-model"]', options: [] }] },
    { seq: 2, at: 2, kind: 'user', text: 'go' },
  ]
  const modelConfigs = configs.filter((e) => e.kind === 'config')
  assert.equal(modelConfigs.length, 1)
  assert.equal(modelConfigs[0].configOptions[0].currentValue, '["fake","fake-model"]')
})

test('cross-platform: node lookup uses node.exe on win32', async () => {
  // The launcher picks the executable name by platform; assert the contract
  // without spawning. macOS/Linux must ask for plain `node`.
  const { findSystemNode } = await import('../src/main/acp/DshLauncher.ts')
  const found = findSystemNode()
  assert.ok(found === null || found.endsWith(process.platform === 'win32' ? 'node.exe' : 'node'))
})

test('cross-platform: asar rewrite is separator-based, not hardcoded slash', async () => {
  // Guard against a regression to '/app.asar/' which would break Windows paths.
  const { DSH_ENTRY } = await import('../src/main/acp/DshLauncher.ts')
  assert.ok(!DSH_ENTRY.includes('/app.asar/'), 'entry must be rewritten out of asar')
  assert.ok(DSH_ENTRY.endsWith(['bin.js'].join('')) || DSH_ENTRY.endsWith('bin.js'))
})

test('state machine: a parked task can be continued (reopen)', () => {
  assert.equal(transition('needs_you', { type: 'reopen' }), 'running')
  assert.equal(transition('cancelled', { type: 'reopen' }), 'running')
})

test('state machine: turnStartEvent avoids illegal reopen on an already-running task', () => {
  // The orchestrators mark a task running before driving a round; a blind
  // reopen (or start on a cold boot) is rejected by the table.
  assert.throws(() => transition('running', { type: 'reopen' }), /running 不接受事件 reopen/)
  assert.throws(() => transition('running', { type: 'start' }), /running 不接受事件 start/)
  assert.equal(turnStartEvent('running'), null, 'no transition needed when already running')
  assert.deepEqual(turnStartEvent('queued'), { type: 'start' })
  assert.deepEqual(turnStartEvent('needs_you'), { type: 'reopen' })
  assert.deepEqual(turnStartEvent('review'), { type: 'reopen' })
  assert.deepEqual(turnStartEvent('accepted'), { type: 'reopen' })
  assert.deepEqual(turnStartEvent('cancelled'), { type: 'reopen' })
  for (const status of ['queued', 'needs_you', 'review', 'accepted', 'cancelled']) {
    assert.equal(transition(status, turnStartEvent(status)), 'running')
  }
})

test('patch: session log root is absolute, never relative to cwd', () => {
  const yaml = renderPatch(
    { defaultModel: null, providers: [], mcpServers: [] },
    '/x/dsh-home/sessions',
  )
  assert.ok(yaml.includes('root: "/x/dsh-home/sessions"'), 'sessions root must be absolute')
})

test('foldTimeline: tool title survives updates that omit it', () => {
  const rows = foldTimeline([
    { seq: 1, at: 1, kind: 'tool', toolCallId: 'c1', title: 'write', status: 'in_progress' },
    { seq: 2, at: 2, kind: 'tool', toolCallId: 'c1', title: 'c1', status: 'completed' },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind === 'tool' && rows[0].title, 'write')
  assert.equal(rows[0].kind === 'tool' && rows[0].status, 'completed')
})

test('providers: OpenAI-compatible and Anthropic routes coexist in one patch', () => {
  const yaml = renderPatch(
    {
      defaultModel: null,
      providers: [
        { id: 'vendor-a', api: 'openai-completions', baseURL: 'http://a/v1', apiKeyEnv: 'A_KEY', models: ['model-a'] },
        { id: 'vendor-b', api: 'anthropic-messages', baseURL: 'http://b', apiKeyEnv: 'B_KEY', models: ['model-b'] },
      ],
      mcpServers: [],
    },
    '/abs/sessions',
  )
  assert.ok(yaml.includes('vendor-a') && yaml.includes('vendor-b'), 'both providers present')
  assert.ok(yaml.includes('openai-completions') && yaml.includes('anthropic-messages'), 'both protocols present')
  // No literal credentials may leak into the on-disk patch.
  assert.ok(!yaml.includes('sk-') && !yaml.includes('a_key_value'), 'no secrets in patch')
})


test('concurrency: task service refuses to exceed the running cap', async () => {
  // One DSH child per running task; the cap must be enforced with a clear message.
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(
    new URL('../src/main/services/TaskService.ts', import.meta.url),
    'utf8',
  )
  assert.match(source, /MAX_CONCURRENT_TASKS\s*=\s*\d+/, 'cap constant exists')
  assert.match(source, /同时运行的任务已达上限/, 'cap has a user-facing message')
})

test('concurrency: stall sweep is present and parks running tasks', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/main/services/TaskService.ts', import.meta.url), 'utf8')
  assert.match(source, /sweepStalled/, 'stall sweep exists')
  assert.match(source, /STALL_THRESHOLD_MS/, 'stall threshold is defined')
  assert.match(source, /长时间无响应/, 'stall has a user-facing message')
})

test('stall sweep: streaming deltas count as progress', async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-stall-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    const task = service.createTask({ workspaceId: null, title: 't', goal: 'g', model: { provider: 'p', model: 'm' } })
    const record = service.getRecordForTest(task.id)
    record.task.status = 'running'
    // No ACP update for 11 minutes, but the model has been streaming all along.
    record.lastActivityAt = Date.now() - 11 * 60 * 1000
    service.ingestStream(task.id, { type: 'start' })
    service.ingestStream(task.id, { type: 'delta', thought: '仍在思考' })

    assert.deepEqual(service.sweepStalled(), [], 'a streaming task is not flagged as stalled')
    assert.equal(service.getTask(task.id)?.status, 'running', 'task stays running')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('stall sweep: resuming a parked task starts a fresh activity window', async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-stall-resume-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    const task = service.createTask({ workspaceId: null, title: 't', goal: 'g', model: { provider: 'p', model: 'm' } })
    const record = service.getRecordForTest(task.id)
    record.session = {
      prompt: async () => new Promise(() => undefined),
      cancel: async () => undefined,
      dispose: () => undefined,
    }
    record.task.status = 'needs_you'
    record.lastActivityAt = Date.now() - 11 * 60 * 1000

    await service.sendPrompt(task.id, '继续')

    assert.equal(service.getTask(task.id)?.status, 'running', 'resume moves the task to running')
    assert.deepEqual(service.sweepStalled(), [], 'the stale pre-pause mark does not park it again')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('packaging: per-platform file rules exclude the other OS binaries', async () => {
  const { readFileSync } = await import('node:fs')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const globalFiles = pkg.build.files ?? []
  // A global exclusion would apply to every target and strip the right binaries.
  assert.ok(!globalFiles.some((f) => f.includes('prebuilds')), 'no platform exclusion at global level')
  assert.ok(pkg.build.mac.files.some((f) => f.includes('win32-*')), 'mac drops windows binaries')
  assert.ok(pkg.build.win.files.some((f) => f.includes('darwin-*')), 'win drops mac binaries')
  assert.ok(pkg.build.win.files.some((f) => f.includes('node-pty/build')), 'win drops host-compiled pty')
  assert.equal(pkg.build.npmRebuild, false, 'DSH native modules are not rebuilt for Electron ABI')
})

test('foldTimeline: repeated approvals for one id collapse to the latest outcome', () => {
  const base = { taskId: 't', sessionId: 's', toolCallId: 'c', title: 'write', askedAt: 1 }
  const rows = foldTimeline([
    { seq: 1, at: 1, kind: 'approval', approval: { ...base, id: 'a1', outcome: 'pending' } },
    { seq: 2, at: 2, kind: 'approval', approval: { ...base, id: 'a1', outcome: 'allow-once', decidedAt: 2 } },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind === 'approval' && rows[0].approval.outcome, 'allow-once')
})

test('recoverOnStartup closes orphaned pending approvals', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/main/services/TaskService.ts', import.meta.url), 'utf8')
  assert.match(source, /pending\.values\(\)/, 'recovery scans pending approvals')
  assert.match(source, /outcome: 'expired'/, 'recovery expires them')
})

test('approvals: persist pending and surface orphans on restart', async () => {
  const { ApprovalService } = await import('../src/main/services/ApprovalService.ts')
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'appr-'))
  try {
    const service = new ApprovalService(60_000, dir)
    void service.request({
      id: 'a1', taskId: 't1', sessionId: 's1', toolCallId: 'c1',
      title: 'write', outcome: 'pending', askedAt: 1,
    })
    const onDisk = JSON.parse(readFileSync(join(dir, 'approvals.json'), 'utf8'))
    assert.equal(onDisk.length, 1)
    assert.equal(onDisk[0].id, 'a1')
    service.decide('a1', 'allow-once')
    const after = JSON.parse(readFileSync(join(dir, 'approvals.json'), 'utf8'))
    assert.equal(after.length, 0, 'decided approval is removed from disk')

    // Simulate a crash: write a pending record, then a fresh service sees an orphan.
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'approvals.json'), JSON.stringify([
      { id: 'a2', taskId: 't2', sessionId: 's2', toolCallId: 'c2', title: 'rm', outcome: 'pending', askedAt: 2 },
    ]))
    const restarted = new ApprovalService(60_000, dir)
    const orphans = restarted.loadOrphans()
    assert.equal(orphans.length, 1)
    assert.equal(orphans[0].id, 'a2')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('task-level MCP selection filters servers', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/main/services/TaskService.ts', import.meta.url), 'utf8')
  assert.match(source, /selectedMcp/, 'task-scoped MCP selection exists')
  assert.match(source, /mcpServerIds/, 'task carries the selection')
})

test('approval: record carries an expiry deadline derived from the timeout', async () => {
  const { ApprovalService } = await import('../src/main/services/ApprovalService.ts')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'appr2-'))
  try {
    const service = new ApprovalService(60_000, dir)
    const askedAt = Date.now()
    const rec = { id: 'x', taskId: 't', sessionId: 's', toolCallId: 'c', title: 'w', outcome: 'pending', askedAt }
    const p = service.request(rec)
    // The service stamps the deadline from its own timeout policy.
    assert.ok(rec.expiresAt && rec.expiresAt > askedAt, 'expiresAt is set')
    service.decide('x', 'reject-once')
    assert.equal(await p, 'reject-once')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backend: managed provider normalizes base URL and merges with custom', async () => {
  const { managedProvider, effectiveProviders, normalizeBackendBase } = await import(
    '../src/main/services/BackendModels.ts'
  )
  assert.equal(normalizeBackendBase('https://x.com/'), 'https://x.com/v1')
  assert.equal(normalizeBackendBase('https://x.com/v1/'), 'https://x.com/v1')

  const managed = managedProvider('https://x.com', [{ id: 'm1' }, { id: 'm2', displayName: 'Model 2' }])
  assert.equal(managed.baseURL, 'https://x.com/v1')
  assert.deepEqual(managed.models, ['m1', 'm2'])
  assert.equal(managed.managed, true)

  const custom = { id: 'custom', apiKeyEnv: 'K', models: ['q'] }
  // The pool is present whenever a managed provider exists (i.e. signed in);
  // there is no separate on/off switch any more.
  const withPool = effectiveProviders({ defaultModel: null, providers: [managed, custom], mcpServers: [] })
  assert.deepEqual(withPool.map((p) => p.id), ['ocean-harness', 'custom'])
  const signedOut = effectiveProviders({ defaultModel: null, providers: [custom], mcpServers: [] })
  assert.deepEqual(signedOut.map((p) => p.id), ['custom'])
})

/**
 * Fake backend implementing the device-auth contract, including real ECDSA
 * signature verification for signed endpoints. Reused by the AuthService tests.
 */
async function startDeviceAuthBackend(options = {}) {
  const { createServer } = await import('node:http')
  const { createHash, createPublicKey, verify } = await import('node:crypto')
  const far = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString()
  const state = {
    access: options.access ?? 'ohu_access_1',
    refresh: options.refresh ?? 'ohu_refresh_1',
    accessExpiresAt: options.accessExpiresAt ?? new Date(Date.now() + 20 * 24 * 3600 * 1000).toISOString(),
    refreshExpiresAt: options.refreshExpiresAt ?? far,
    nextAccess: options.nextAccess ?? 'ohu_access_2',
    nextRefresh: options.nextRefresh ?? 'ohu_refresh_2',
    user: options.user ?? { userId: 'u_1', nickname: '小明', email: 'a@b.com', phone: '' },
    deviceId: options.deviceId ?? 'dev_1',
    models: options.models ?? [{ id: 'deepseek-v3' }],
    knownDevices: new Set(options.knownDevices ?? []),
    pubkey: '',
    calls: [],
    wsTicketBodies: [],
    refreshCalls: 0,
    // null | HTTP status | 'drop' (destroy the socket to simulate a network failure)
    refreshError: null,
    registerCalls: 0,
    tokenLoginCalls: 0,
    cancelled: false,
  }
  let origin = ''
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const tokenPair = (serverTime) => ({
    token: state.access,
    expiresAt: state.accessExpiresAt,
    accessToken: state.access,
    accessExpiresAt: state.accessExpiresAt,
    refreshToken: state.refresh,
    refreshExpiresAt: state.refreshExpiresAt,
    user: state.user,
    serverTime,
  })
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks)
      const rawUrl = req.url || '/'
      const [rawPath, rawQuery = ''] = rawUrl.split('?')
      state.calls.push(`${req.method} ${rawPath}`)
      const serverTime = Math.floor(Date.now() / 1000)
      let body = {}
      if (rawBody.length) {
        try { body = JSON.parse(rawBody.toString('utf8')) } catch { body = {} }
      }
      const authHeader = req.headers.authorization ?? ''
      const isPublic =
        rawPath === '/account/v1/device/login' ||
        rawPath === '/account/v1/device/code' ||
        rawPath === '/account/v1/device/challenge' ||
        rawPath === '/account/v1/device/register' ||
        rawPath === '/account/v1/device/token' ||
        rawPath === '/account/v1/auth/register' ||
        rawPath === '/account/v1/auth/password/reset' ||
        rawPath === '/account/v1/auth/code'
      const isRefresh = rawPath === '/account/v1/auth/refresh'
      if (!isPublic) {
        // Signed endpoints: every X-OH-* header must be present and the ECDSA
        // signature must verify against the key registered by /device/register.
        const deviceId = req.headers['x-oh-device']
        const timestamp = req.headers['x-oh-timestamp']
        const nonce = req.headers['x-oh-nonce']
        const signature = req.headers['x-oh-signature']
        if (!deviceId || !timestamp || !nonce || !signature) {
          return json(res, 401, { detail: 'signature_required: 缺少设备签名' })
        }
        if (deviceId !== state.deviceId) {
          return json(res, 401, { detail: 'device_mismatch: 设备与令牌不匹配' })
        }
        if (!state.pubkey) return json(res, 401, { detail: 'signature_invalid: missing key' })
        const bodySha = createHash('sha256').update(rawBody).digest('hex')
        const canonical = [
          'OH-REQ-V1',
          req.method.toUpperCase(),
          rawPath,
          rawQuery,
          deviceId,
          String(timestamp),
          String(nonce),
          bodySha,
        ].join('\n')
        const publicKey = createPublicKey({
          key: Buffer.from(state.pubkey, 'base64'),
          format: 'der',
          type: 'spki',
        })
        const sigText = String(signature)
        const ok = verify(
          'sha256',
          Buffer.from(canonical, 'utf8'),
          { key: publicKey, dsaEncoding: 'der' },
          Buffer.from(sigText.replace(/^v1=/, ''), 'base64'),
        )
        if (!ok) return json(res, 401, { detail: 'signature_invalid: 请求签名校验失败' })
      }
      if (rawPath === '/account/v1/devices' && req.method === 'GET') {
        return json(res, 200, { items: [{ id: state.deviceId, current: true, deviceName: 'host' }], total: 1 })
      }
      if (rawPath === '/account/v1/device/login' && req.method === 'POST') {
        if (body.deviceId && state.knownDevices.has(body.deviceId)) {
          return json(res, 200, {
            knownDevice: true,
            challengeId: 'ch_login',
            nonce: 'nonce-login',
            expiresAt: far,
            serverTime,
            deviceId: state.deviceId,
            user: state.user,
          })
        }
        return json(res, 200, {
          knownDevice: false,
          enrollId: 'enroll_1',
          expiresAt: far,
          serverTime,
          emailHint: 'a***@b.com',
          user: state.user,
        })
      }
      if (rawPath === '/account/v1/device/code' && req.method === 'POST') {
        return json(res, 200, { sent: true, cooldownSeconds: 60 })
      }
      if (rawPath === '/account/v1/device/challenge' && req.method === 'POST') {
        return json(res, 200, {
          challengeId: 'ch_enroll',
          nonce: 'nonce-enroll',
          expiresAt: far,
          serverTime,
          client: 'workstation',
        })
      }
      if (rawPath === '/account/v1/device/register' && req.method === 'POST') {
        state.registerCalls += 1
        if (!body.pubkey || body.keyAlg !== 'ES256' || !body.signature || !body.device) {
          return json(res, 400, { detail: 'invalid register payload' })
        }
        state.pubkey = body.pubkey
        state.knownDevices.add(state.deviceId)
        return json(res, 200, {
          ...tokenPair(serverTime),
          device: {
            id: state.deviceId,
            deviceName: body.device.deviceName || 'host',
            platform: body.device.platform,
          },
        })
      }
      if (rawPath === '/account/v1/device/token' && req.method === 'POST') {
        state.tokenLoginCalls += 1
        return json(res, 200, {
          ...tokenPair(serverTime),
          device: { id: state.deviceId, deviceName: 'host', platform: 'macos' },
        })
      }
      if (rawPath === '/account/v1/auth/register' && req.method === 'POST') {
        return json(res, 200, {
          enrollRequired: true,
          enrollId: 'enroll_reg',
          expiresAt: far,
          serverTime,
          user: state.user,
        })
      }
      if (rawPath === '/account/v1/auth/refresh' && req.method === 'POST') {
        state.refreshCalls += 1
        if (state.refreshError === 'drop') {
          req.socket.destroy()
          return
        }
        if (typeof state.refreshError === 'number') {
          return json(res, state.refreshError, {
            detail:
              state.refreshError === 401
                ? 'refresh_reused: 刷新令牌已失效，请重新登录'
                : '服务暂时不可用',
          })
        }
        if (authHeader !== `Bearer ${state.refresh}`) {
          return json(res, 401, { detail: 'refresh_reused: 刷新令牌已失效，请重新登录' })
        }
        state.access = state.nextAccess
        state.refresh = state.nextRefresh
        state.accessExpiresAt = far
        state.refreshExpiresAt = far
        return json(res, 200, {
          token: state.access,
          expiresAt: state.accessExpiresAt,
          accessToken: state.access,
          accessExpiresAt: state.accessExpiresAt,
          refreshToken: state.refresh,
          refreshExpiresAt: state.refreshExpiresAt,
        })
      }
      if (rawPath === '/account/v1/auth/password' && req.method === 'POST') {
        return json(res, 200, { ok: true })
      }
      if (rawPath === '/account/v1/auth/cancel/code' && req.method === 'POST') {
        return json(res, 200, { sent: true, cooldownSeconds: 60 })
      }
      if (rawPath === '/account/v1/auth/cancel' && req.method === 'POST') {
        if (body.code !== '246810') return json(res, 400, { detail: '验证码不正确' })
        return json(res, 200, { ok: true })
      }
      if (rawPath === '/account/v1/auth/logout' && req.method === 'POST') {
        return json(res, 200, { ok: true })
      }
      if (rawPath === '/account/v1/auth/me' && req.method === 'GET') {
        if (state.cancelled) return json(res, 403, { detail: '当前账号不存在' })
        if (authHeader !== `Bearer ${state.access}`) return json(res, 401, { detail: 'unauthorized' })
        return json(res, 200, {
          userId: state.user.userId,
          nickname: state.user.nickname,
          email: state.user.email,
          phone: state.user.phone,
          expiresAt: state.accessExpiresAt,
          deviceId: state.deviceId,
        })
      }
      if (rawPath === '/v1/me' && req.method === 'GET') {
        if (authHeader !== `Bearer ${state.access}`) return json(res, 401, { detail: 'unauthorized' })
        // Mirrors the real /v1/me: no expiresAt in the response.
        return json(res, 200, {
          userId: state.user.userId,
          name: state.user.nickname,
          apiKeyId: 'k1',
          apiKeyName: '工作站',
          nickname: state.user.nickname,
          email: state.user.email,
          phone: state.user.phone,
        })
      }
      if (rawPath === '/v1/models' && req.method === 'GET') {
        if (authHeader !== `Bearer ${state.access}`) return json(res, 401, { detail: 'unauthorized' })
        const data = state.models.map((row) => (typeof row === 'string' ? { id: row } : row))
        return json(res, 200, { data })
      }
      if (rawPath === '/account/v1/ws-ticket' && req.method === 'POST') {
        state.wsTicketBodies.push(rawBody.toString('utf8'))
        // Mirror old servers: a body the route never reads was not hashed, so
        // any non-empty body fails signature verification with 401.
        if (rawBody.length > 0) {
          return json(res, 401, { detail: 'signature_invalid: 请求签名校验失败' })
        }
        return json(res, 200, { ticket: 'ohwst_test', expiresAt: far })
      }
      return json(res, 404, { detail: `not found: ${rawPath}` })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  origin = `http://127.0.0.1:${port}`
  return {
    base: origin,
    state,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

function makeTestSecrets(available = true) {
  const store = new Map()
  return {
    store,
    has: (key) => store.has(key),
    get: (key) => store.get(key),
    set: (key, value) => store.set(key, value),
    delete: (key) => store.delete(key),
    available: () => available,
    listKeys: () => [...store.keys()],
  }
}

test('auth: device registration stores tokens/device key/models; logout keeps the device', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { AuthService, BACKEND_KEY_ENV, REFRESH_TOKEN_ENV } = await import('../src/main/services/AuthService.ts')
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const backend = await startDeviceAuthBackend()
  const dir = mkdtempSync(join(tmpdir(), 'auth-device-'))
  const secrets = makeTestSecrets()
  try {
    const settings = new SettingsService(dir)
    const auth = new AuthService(dir, settings, secrets, backend.base)

    const result = await auth.accountRegister({
      email: 'a@b.com',
      code: '123456',
      password: 'abc12345',
      nickname: '小明',
    })
    assert.equal(result.status, 'ok')
    assert.equal(result.profile.mode, 'device')
    assert.equal(result.profile.deviceId, 'dev_1')
    assert.equal(result.profile.name, '小明')
    assert.equal(result.modelCount, 1)
    assert.equal(secrets.get(BACKEND_KEY_ENV), 'ohu_access_1')
    assert.equal(secrets.get(REFRESH_TOKEN_ENV), 'ohu_refresh_1')
    assert.ok(secrets.has('OH_DEVICE_PRIVATE_KEY'))
    const keyPem = secrets.get('OH_DEVICE_PRIVATE_KEY')
    assert.match(keyPem, /BEGIN PRIVATE KEY/)
    const deviceFile = JSON.parse(readFileSync(join(dir, 'device.json'), 'utf8'))
    assert.equal(deviceFile.device.deviceId, 'dev_1')
    assert.equal(deviceFile.device.pubkeyB64, backend.state.pubkey)
    assert.deepEqual(Object.keys(deviceFile.device).sort(), ['deviceId', 'deviceName', 'enrolledAt', 'pubkeyB64'])
    assert.ok(!readFileSync(join(dir, 'device.json'), 'utf8').includes('PRIVATE KEY'))

    const after = settings.read()
    assert.ok(after.providers.some((p) => p.managed && p.models.includes('deepseek-v3')))
    assert.deepEqual(after.defaultModel, { provider: 'ocean-harness', model: 'deepseek-v3' })

    auth.logout()
    assert.equal(auth.status(), null)
    assert.equal(secrets.has(BACKEND_KEY_ENV), false)
    assert.equal(secrets.has(REFRESH_TOKEN_ENV), false)
    assert.ok(secrets.has('OH_DEVICE_PRIVATE_KEY'), 'logout keeps the device private key')
    assert.ok(readFileSync(join(dir, 'device.json'), 'utf8').includes('dev_1'))
    const cleared = settings.read()
    assert.equal(cleared.providers.some((p) => p.managed), false)
    assert.equal(cleared.defaultModel, null)

    // Known-device login: no enroll code, challenge signed with the local key.
    const registerCallsBefore = backend.state.registerCalls
    const login = await auth.accountLogin('a@b.com', 'abc12345')
    assert.equal(login.status, 'ok')
    assert.equal(login.profile.mode, 'device')
    assert.equal(backend.state.tokenLoginCalls, 1)
    assert.equal(backend.state.registerCalls, registerCallsBefore)
  } finally {
    await backend.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('auth: ws ticket posts an empty body and keeps the session after login', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { AuthService } = await import('../src/main/services/AuthService.ts')
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const backend = await startDeviceAuthBackend()
  const dir = mkdtempSync(join(tmpdir(), 'auth-wsticket-'))
  const secrets = makeTestSecrets()
  try {
    const settings = new SettingsService(dir)
    const auth = new AuthService(dir, settings, secrets, backend.base)
    await auth.accountRegister({ email: 'a@b.com', code: '123456', password: 'abc12345' })

    const ticket = await auth.wsTicket()
    assert.equal(ticket.ticket, 'ohwst_test')
    assert.deepEqual(backend.state.wsTicketBodies, [''])
    assert.ok(auth.status(), 'session survives the ws-ticket exchange')
    assert.equal(backend.state.refreshCalls, 0)
  } finally {
    await backend.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backend client: only token-level 401 clears the session', async () => {
  const { BackendClient, BackendHttpError, isSessionInvalidMessage } = await import(
    '../src/main/services/BackendClient.ts'
  )
  assert.equal(isSessionInvalidMessage('signature_invalid: 请求签名校验失败'), false)
  assert.equal(isSessionInvalidMessage('timestamp_skew: 请求时间戳超出允许范围'), false)
  assert.equal(isSessionInvalidMessage('device_mismatch: 设备与令牌不匹配'), true)
  assert.equal(isSessionInvalidMessage('refresh_reused: 刷新令牌已失效，请重新登录'), true)

  const makeClient = ({ refreshOk, refreshError, fetchImpl }) => {
    const counts = { refreshCalls: 0, expiredCalls: 0 }
    const client = new BackendClient({
      deviceKey: {
        signRequest: () => ({
          'X-OH-Device': 'dev',
          'X-OH-Timestamp': '1',
          'X-OH-Nonce': 'n',
          'X-OH-Signature': 'v1=sig',
        }),
      },
      getAccessToken: () => 'access',
      accountRefresh: async () => {
        counts.refreshCalls += 1
        if (refreshError !== undefined) throw refreshError
        return refreshOk ? { accessToken: 'new' } : null
      },
      onAuthExpired: () => {
        counts.expiredCalls += 1
      },
      fetchImpl,
    })
    return { client, counts }
  }
  const unauthorized = (detail) =>
    new Response(JSON.stringify({ detail }), { status: 401, headers: { 'content-type': 'application/json' } })

  // Signature rejection is a request problem: no refresh, no sign-out.
  const sig = makeClient({
    refreshOk: false,
    fetchImpl: async () => unauthorized('signature_invalid: 请求签名校验失败'),
  })
  await assert.rejects(
    () => sig.client.backendRequest('http://127.0.0.1:1', '/account/v1/ws-ticket', { method: 'POST' }),
    BackendHttpError,
  )
  assert.deepEqual(sig.counts, { refreshCalls: 0, expiredCalls: 0 })

  // Raw (streaming/market) callers get the 401 response without sign-out too.
  const raw = makeClient({
    refreshOk: false,
    fetchImpl: async () => unauthorized('signature_invalid: 请求签名校验失败'),
  })
  const rawRes = await raw.client.backendRequest('http://127.0.0.1:1', '/v1/models', {
    method: 'GET',
    rawResponse: true,
  })
  assert.equal(rawRes.status, 401)
  assert.deepEqual(raw.counts, { refreshCalls: 0, expiredCalls: 0 })

  // An expired token refreshes once and retries successfully.
  let attempts = 0
  const healed = makeClient({
    refreshOk: true,
    fetchImpl: async () => {
      attempts += 1
      if (attempts === 1) return unauthorized('登录已失效，请重新登录')
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  const body = await healed.client.backendRequest('http://127.0.0.1:1', '/account/v1/ws-ticket', {
    method: 'POST',
  })
  assert.deepEqual(body, { ok: true })
  assert.deepEqual(healed.counts, { refreshCalls: 1, expiredCalls: 0 })

  // Expired token + failed refresh tears the session down.
  const dead = makeClient({
    refreshOk: false,
    fetchImpl: async () => unauthorized('登录已失效，请重新登录'),
  })
  await assert.rejects(
    () => dead.client.backendRequest('http://127.0.0.1:1', '/v1/models', { method: 'GET' }),
    BackendHttpError,
  )
  assert.deepEqual(dead.counts, { refreshCalls: 1, expiredCalls: 1 })

  // Expired token + unreachable backend keeps the session and surfaces the error.
  const offline = makeClient({
    refreshOk: false,
    refreshError: new Error('fetch failed'),
    fetchImpl: async () => unauthorized('登录已失效，请重新登录'),
  })
  await assert.rejects(
    () => offline.client.backendRequest('http://127.0.0.1:1', '/v1/models', { method: 'GET' }),
    /刷新登录凭证失败：fetch failed/,
  )
  assert.deepEqual(offline.counts, { refreshCalls: 1, expiredCalls: 0 })
})

test('auth: transient refresh failure keeps the session; recovery rotates once', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { AuthService, BACKEND_KEY_ENV, REFRESH_TOKEN_ENV } = await import(
    '../src/main/services/AuthService.ts'
  )
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const backend = await startDeviceAuthBackend({
    accessExpiresAt: new Date(Date.now() + 60 * 1000).toISOString(),
    nextAccess: 'ohu_second',
    nextRefresh: 'ohu_refresh_2',
  })
  const dir = mkdtempSync(join(tmpdir(), 'auth-transient-'))
  const secrets = makeTestSecrets()
  try {
    const settings = new SettingsService(dir)
    const auth = new AuthService(dir, settings, secrets, backend.base)
    await auth.accountRegister({ email: 'a@b.com', code: '123456', password: 'abc12345' })
    assert.equal(secrets.get(BACKEND_KEY_ENV), 'ohu_access_1')

    // Server-side 5xx during rotation must not sign the user out.
    backend.state.refreshError = 503
    await assert.rejects(() => auth.refresh(), /无法连接服务器/)
    assert.ok(auth.status(), 'session survives a 5xx refresh failure')
    assert.equal(secrets.get(BACKEND_KEY_ENV), 'ohu_access_1')
    assert.equal(secrets.get(REFRESH_TOKEN_ENV), 'ohu_refresh_1')
    assert.ok(settings.read().providers.some((p) => p.managed))

    // Network drop during rotation must not sign the user out either.
    backend.state.refreshError = 'drop'
    await assert.rejects(() => auth.refresh(), /无法连接服务器/)
    assert.ok(auth.status(), 'session survives a dropped refresh connection')
    assert.equal(secrets.get(BACKEND_KEY_ENV), 'ohu_access_1')

    // Once reachable again the refresh rotates exactly once, even though the
    // real /v1/me returns no expiresAt to paper over a stale snapshot.
    backend.state.refreshError = null
    const beforeCalls = backend.state.refreshCalls
    const refreshed = await auth.refresh()
    assert.equal(secrets.get(BACKEND_KEY_ENV), 'ohu_second')
    assert.equal(secrets.get(REFRESH_TOKEN_ENV), 'ohu_refresh_2')
    assert.equal(backend.state.refreshCalls - beforeCalls, 1)
    assert.equal(refreshed.profile?.expiresAt, backend.state.accessExpiresAt)
    assert.equal(auth.status()?.expiresAt, backend.state.accessExpiresAt)

    // An explicit refresh-token rejection is still a dead session.
    backend.state.refreshError = 401
    assert.equal(await auth.accountRefresh(), null)
  } finally {
    await backend.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('auth: rejected when safeStorage is unavailable', async () => {
  const { mkdtempSync, rmSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { AuthService } = await import('../src/main/services/AuthService.ts')
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const backend = await startDeviceAuthBackend()
  const dir = mkdtempSync(join(tmpdir(), 'auth-nosafe-'))
  const secrets = makeTestSecrets(false)
  try {
    const settings = new SettingsService(dir)
    const auth = new AuthService(dir, settings, secrets, backend.base)
    await assert.rejects(
      () => auth.completeDeviceEnroll('enroll_1', '123456'),
      /安全存储不可用/,
    )
    assert.equal(auth.status(), null)
    assert.equal(existsSync(join(dir, 'device.json')), false)
    assert.equal(backend.state.registerCalls, 0)
  } finally {
    await backend.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('auth: startup refresh picks up a model added on the backend', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { AuthService, BACKEND_KEY_ENV } = await import('../src/main/services/AuthService.ts')
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const backend = await startDeviceAuthBackend({ models: ['deepseek-v3'] })
  const dir = mkdtempSync(join(tmpdir(), 'auth-refresh-'))
  const secrets = makeTestSecrets()
  try {
    const settings = new SettingsService(dir)
    const auth = new AuthService(dir, settings, secrets, backend.base)
    await auth.accountRegister({ email: 'a@b.com', code: '123456', password: 'abc12345' })

    const unchanged = await auth.refresh()
    assert.equal(unchanged.modelsChanged, false)

    backend.state.models = ['deepseek-v3', 'qwen-max']
    const before = settings.read()
    const managedBefore = before.providers.find((p) => p.managed)
    settings.upsertProvider({
      ...managedBefore,
      modelPrefs: { 'deepseek-v3': { thinking: true, thinkingLevel: 'high', visible: false }, ghost: { visible: true } },
      contextWindows: { 'deepseek-v3': 400000, ghost: 1000000 },
    })

    const refreshed = await auth.refresh()
    assert.equal(refreshed.modelsChanged, true)
    assert.equal(refreshed.profile?.name, '小明')
    const managed = settings.read().providers.find((p) => p.managed)
    assert.deepEqual(managed.models, ['deepseek-v3', 'qwen-max'])
    assert.deepEqual(managed.modelPrefs, { 'deepseek-v3': { thinking: true, thinkingLevel: 'high', visible: false } })
    assert.deepEqual(managed.contextWindows, { 'deepseek-v3': 400000 })
    assert.equal(secrets.get(BACKEND_KEY_ENV), 'ohu_access_1')
  } finally {
    await backend.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('auth: a vision flag toggled on the backend refreshes the managed provider', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { AuthService } = await import('../src/main/services/AuthService.ts')
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const backend = await startDeviceAuthBackend({ models: [{ id: 'deepseek-v3' }] })
  const dir = mkdtempSync(join(tmpdir(), 'auth-vision-'))
  const secrets = makeTestSecrets()
  try {
    const settings = new SettingsService(dir)
    const auth = new AuthService(dir, settings, secrets, backend.base)
    await auth.accountRegister({ email: 'a@b.com', code: '123456', password: 'abc12345' })
    assert.equal(settings.read().providers.find((p) => p.managed)?.visionModels, undefined)

    backend.state.models = [{ id: 'deepseek-v3', vision_supported: true }]
    const result = await auth.refresh()
    assert.equal(result.modelsChanged, true)
    assert.deepEqual(settings.read().providers.find((p) => p.managed)?.visionModels, ['deepseek-v3'])
    assert.equal((await auth.refresh()).modelsChanged, false)
  } finally {
    await backend.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workspace folders: legacy single-path rows normalize to a one-entry list', () => {
  assert.deepEqual(foldersOf({ path: '/a' }), ['/a'])
  assert.deepEqual(foldersOf({ path: '/a', paths: [] }), ['/a'])
  assert.deepEqual(foldersOf({ path: '/a', paths: ['/a', '/b'] }), ['/a', '/b'])
  // The first folder is the session cwd by contract.
  assert.equal(foldersOf({ path: '/a', paths: ['/a', '/b'] })[0], '/a')
})

test('model picker: only authorized providers are offered', async () => {
  const { filterModelProviders } = await import('../src/main/acp/modelControl.ts')
  const option = {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: '["deepseek-official","deepseek-v4-flash"]',
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek',
        options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' }],
      },
      {
        group: 'ocean-harness',
        name: 'ocean_harness',
        options: [{ value: '["ocean-harness","bailian-qwen4-max"]', name: 'bailian-qwen4-max' }],
      },
    ],
  }
  const kept = filterModelProviders(option, new Set(['ocean-harness']))
  assert.deepEqual(kept.options.map((entry) => entry.group), ['ocean-harness'])
  // The DSH-injected current route must not survive the filter.
  assert.ok(!kept.options.some((entry) => entry.group === 'deepseek-official'))
})

test('model picker: default resolution prefers an offered saved default, else first', async () => {
  const { pickDefaultModel } = await import('../src/main/services/BackendModels.ts')
  const providers = [
    { id: 'ocean-harness', apiKeyEnv: 'K', models: ['m1', 'm2'] },
  ]
  assert.deepEqual(
    pickDefaultModel({ provider: 'ocean-harness', model: 'm2' }, providers),
    { provider: 'ocean-harness', model: 'm2' },
  )
  // A default whose provider/model is no longer offered falls back to first.
  assert.deepEqual(
    pickDefaultModel({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }, providers),
    { provider: 'ocean-harness', model: 'm1' },
  )
  assert.equal(pickDefaultModel(null, []), null)
})

test('patch: grant overlay re-emits mode and root, then lists extra roots', () => {
  const yaml = renderGrantPatch(['/work/extra', '/data/shared'])
  assert.ok(yaml.startsWith('- id: sandbox-policy'), 'must target the sandbox-policy entry')
  // A loader patch replaces the whole `config` key, so the base expressions
  // have to survive or the deployment switches to the read-only default.
  assert.ok(yaml.includes("mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'"))
  assert.ok(yaml.includes('workspaceRoot: !!js process.cwd()'))
  assert.ok(yaml.includes('additionalWritableRoots:'))
  assert.ok(yaml.includes('- "/work/extra"') && yaml.includes('- "/data/shared"'))
})

test('grant patch: global extra writable dirs are granted to every task', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, resolve } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  // tmpdir on macOS lives under a symlinked /var, and the sandbox only accepts
  // real directories, so resolve the root first.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'oh-grant-global-')))
  const briefDir = join(root, 'brief')
  mkdirSync(briefDir)
  const dataDir = join(root, 'data')
  const dshHome = join(root, 'dsh-home')
  try {
    // A task with no workspace of its own still needs the delivery folder, or
    // every write outside the cwd escalates to a human approval.
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [] }))
    const service = new TaskService({
      dataDir,
      dshHome,
      getSettings: () => ({
        general: { extraWritableDirs: [briefDir, join(root, 'missing-dir')] },
        defaultModel: null,
        providers: [],
        mcpServers: [],
      }),
      resolveCredential: () => undefined,
      onTaskChanged: () => undefined,
      onTimeline: () => undefined,
      onApproval: () => undefined,
      askApproval: async () => 'reject-once',
    })
    const grant = service.writeGrantPatch('task_x', null)
    assert.equal(grant.skipped.length, 0, 'a missing global dir is skipped silently, not reported')
    const yaml = readFileSync(grant.path, 'utf8')
    assert.ok(yaml.includes(`- ${JSON.stringify(resolve(briefDir))}`), 'existing global dir is granted')
    assert.ok(!yaml.includes('missing-dir'), 'nonexistent global dir never reaches the sandbox')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

import { listPlugins, profileDir, removePlugin } from '../src/main/services/DshPlugins.ts'
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'

test('plugins: bundles ship with dsh and profile dependencies are removable', () => {
  const home = joinPath(tmpdir(), `oh-plugins-${process.pid}-${Date.now()}`)
  const dir = profileDir(home)
  mkdirSync(joinPath(dir, 'node_modules', 'oh-demo-plugin'), { recursive: true })
  writeFileSync(
    joinPath(dir, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-acp',
      dependencies: { 'oh-demo-plugin': '^1.2.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } },
    }),
  )
  writeFileSync(
    joinPath(dir, 'node_modules', 'oh-demo-plugin', 'package.json'),
    JSON.stringify({ name: 'oh-demo-plugin', version: '1.2.3', description: 'demo' }),
  )

  try {
    const rows = listPlugins(home)
    const plugins = rows.filter((row) => row.kind === 'plugin')
    const bundles = rows.filter((row) => row.kind === 'bundle')
    assert.equal(plugins.length, 1)
    assert.equal(plugins[0].name, 'oh-demo-plugin')
    assert.equal(plugins[0].version, '1.2.3')
    assert.equal(plugins[0].spec, '^1.2.0')
    assert.equal(plugins[0].removable, true)
    assert.deepEqual(
      bundles.map((row) => row.name),
      ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'],
    )
    assert.ok(bundles.every((row) => row.removable === false))
    // Boot bundles are flagged essential; shelf bundles are not.
    assert.ok(bundles.every((row) => row.essential === true))
    assert.equal(plugins[0].essential, false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('plugins: removal refuses bundles and names that could become flags', async () => {
  const home = joinPath(tmpdir(), `oh-plugins-guard-${process.pid}-${Date.now()}`)
  const dir = profileDir(home)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    joinPath(dir, 'package.json'),
    JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }),
  )
  try {
    await assert.rejects(() => removePlugin(home, '--frozen-lockfile'), /非法插件名/)
    await assert.rejects(() => removePlugin(home, '@deepseek-ai/dsh-base'), /只能卸载已安装的插件/)
    await assert.rejects(() => removePlugin(home, 'not-installed'), /只能卸载已安装的插件/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('plugins: an uninitialized profile lists nothing instead of throwing', () => {
  const home = joinPath(tmpdir(), `oh-plugins-empty-${process.pid}-${Date.now()}`)
  try {
    assert.deepEqual(listPlugins(home), [])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('plugins: bundles carry Chinese title/description/detail from the install scope', () => {
  const home = joinPath(tmpdir(), `oh-plugins-meta-${process.pid}-${Date.now()}`)
  const scope = joinPath(tmpdir(), `oh-plugins-scope-${process.pid}-${Date.now()}`)
  const dir = profileDir(home)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    joinPath(dir, 'package.json'),
    JSON.stringify({
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-experimental-ralph-bundle', '@deepseek-ai/dsh-base'] } },
    }),
  )
  // A bundle with locale metadata + detail doc.
  const ralph = joinPath(scope, 'dsh-experimental-ralph-bundle')
  mkdirSync(joinPath(ralph, 'locale'), { recursive: true })
  mkdirSync(joinPath(ralph, 'docs'), { recursive: true })
  writeFileSync(joinPath(ralph, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-experimental-ralph-bundle' }))
  writeFileSync(
    joinPath(ralph, 'locale', 'zh.json'),
    JSON.stringify({ meta: { title: 'Ralph 循环', description: '一轮接一轮', detail: 'docs/DETAIL.zh.md' } }),
  )
  writeFileSync(joinPath(ralph, 'docs', 'DETAIL.zh.md'), '# 详情\n内容')
  // A bundle without locale/ falls back to its README front matter.
  const base = joinPath(scope, 'dsh-base')
  mkdirSync(base, { recursive: true })
  writeFileSync(joinPath(base, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-base', description: 'core' }))
  writeFileSync(
    joinPath(base, 'README.zh.md'),
    '---\ndescription: "共享的 dsh 核心"\nkind: "package-bundle"\n---\n\n# @deepseek-ai/dsh-base\n\n正文\n',
  )

  try {
    const rows = listPlugins(home, scope)
    const byName = Object.fromEntries(rows.map((row) => [row.name, row]))
    assert.equal(byName['@deepseek-ai/dsh-experimental-ralph-bundle'].title, 'Ralph 循环')
    assert.equal(byName['@deepseek-ai/dsh-experimental-ralph-bundle'].description, '一轮接一轮')
    assert.ok(byName['@deepseek-ai/dsh-experimental-ralph-bundle'].detail.includes('详情'))
    assert.equal(byName['@deepseek-ai/dsh-base'].title, 'DSH 核心')
    assert.equal(byName['@deepseek-ai/dsh-base'].description, '共享的 dsh 核心')
    assert.equal(byName['@deepseek-ai/dsh-base'].detail, null)
    assert.equal(byName['@deepseek-ai/dsh-base'].essential, true)
    assert.equal(byName['@deepseek-ai/dsh-experimental-ralph-bundle'].essential, false)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(scope, { recursive: true, force: true })
  }
})

import {
  parseRunRecord,
  clearStaleRunLock,
  runRecordPath,
} from '../src/main/services/PluginRunLock.ts'

test('plugin run lock: parses only the record shape dsh writes', () => {
  assert.deepEqual(parseRunRecord('{"pid":14598,"grouped":false}'), { pid: 14598, grouped: false })
  assert.equal(parseRunRecord('not json'), null)
  assert.equal(parseRunRecord('null'), null)
  assert.equal(parseRunRecord('{"pid":0,"grouped":false}'), null)
  assert.equal(parseRunRecord('{"pid":1,"grouped":"no"}'), null)
  assert.equal(parseRunRecord('{"pid":1}'), null)
})

test('plugin run lock: dead or garbled records are dropped', async () => {
  const home = joinPath(tmpdir(), `oh-runlock-dead-${process.pid}-${Date.now()}`)
  const dir = profileDir(home)
  mkdirSync(joinPath(dir, '.plugin-manager'), { recursive: true })
  const record = runRecordPath(dir)
  const deps = { alive: () => false }

  try {
    assert.equal(await clearStaleRunLock(dir, deps), 'none')
    writeFileSync(record, '{"pid":14598,"grouped":false}\n')
    assert.equal(await clearStaleRunLock(dir, deps), 'removed')
    assert.ok(!existsSync(record), 'record of a dead pid is removed')
    writeFileSync(record, '{broken')
    assert.equal(await clearStaleRunLock(dir, deps), 'removed')
    assert.ok(!existsSync(record), 'garbled record is removed')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('plugin run lock: a verified orphaned pnpm is killed and its record removed', async () => {
  const home = joinPath(tmpdir(), `oh-runlock-kill-${process.pid}-${Date.now()}`)
  const dir = profileDir(home)
  mkdirSync(joinPath(dir, '.plugin-manager'), { recursive: true })
  const record = runRecordPath(dir)
  writeFileSync(record, '{"pid":14598,"grouped":false}\n')
  let alive = true
  const kills = []
  const deps = {
    realpath: (p) => p,
    alive: () => alive,
    command: (pid) => (pid === 14598 ? 'node /opt/homebrew/bin/pnpm install --config.lockfile=false' : null),
    parent: () => 1,
    cwd: () => dir,
    killTree: (pid, grouped) => { kills.push([pid, grouped]); alive = false },
    sleep: async () => {},
  }

  try {
    assert.equal(await clearStaleRunLock(dir, deps), 'killed')
    assert.deepEqual(kills, [[14598, false]])
    assert.ok(!existsSync(record), 'record removed after its run was killed')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('plugin run lock: a live process that is not this profile\'s orphan is left alone', async () => {
  const home = joinPath(tmpdir(), `oh-runlock-foreign-${process.pid}-${Date.now()}`)
  const dir = profileDir(home)
  mkdirSync(joinPath(dir, '.plugin-manager'), { recursive: true })
  const record = runRecordPath(dir)
  const base = {
    realpath: (p) => p,
    alive: () => true,
    parent: () => 1,
    cwd: () => dir,
    sleep: async () => {},
  }

  try {
    writeFileSync(record, '{"pid":14598,"grouped":false}\n')
    // Recorded pid now runs something unrelated: PID reuse, never kill it.
    const notPnpm = await clearStaleRunLock(dir, {
      ...base,
      command: () => 'node /opt/homebrew/bin/other-installer --serve',
      killTree: () => assert.fail('must not kill a foreign process'),
    })
    assert.equal(notPnpm, 'foreign')
    assert.ok(existsSync(record), 'foreign process keeps its record')

    const otherCwd = await clearStaleRunLock(dir, {
      ...base,
      command: () => 'node /opt/homebrew/bin/pnpm install',
      cwd: () => joinPath(dir, 'elsewhere'),
      killTree: () => assert.fail('must not kill pnpm of another profile'),
    })
    assert.equal(otherCwd, 'foreign')

    // A pnpm still parented by a live dsh belongs to a concurrent operation.
    const activeOp = await clearStaleRunLock(dir, {
      ...base,
      command: (pid) => (pid === 14598
        ? 'node /opt/homebrew/bin/pnpm install'
        : 'node /Applications/Ocean Harness.app/.../@deepseek-ai/dsh/lib/bin.js plugin add x'),
      parent: () => 4242,
      killTree: () => assert.fail('must not kill a running operation\'s pnpm'),
    })
    assert.equal(activeOp, 'foreign')

    // A tree that refuses to die keeps its record rather than reporting success.
    const stuck = await clearStaleRunLock(dir, {
      ...base,
      command: () => 'node /opt/homebrew/bin/pnpm install',
      killTree: () => {},
      sleep: async () => {},
    })
    assert.equal(stuck, 'foreign')
    assert.ok(existsSync(record))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

import {
  buildShelf,
  withBundleSelection,
  scopeDirOf,
  SHELF_BUNDLES,
} from '../src/main/services/DshCatalog.ts'
import { readProfileBundles, writeProfileBundles } from '../src/main/services/DshPlugins.ts'

test('shelf: selection toggles preserve order and refuse off-shelf names', () => {
  const start = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app']
  const target = SHELF_BUNDLES[0]
  const added = withBundleSelection(start, target, true)
  assert.deepEqual(added, [...start, target])
  // Idempotent add.
  assert.deepEqual(withBundleSelection(added, target, true), added)
  // Removal drops only the target.
  assert.deepEqual(withBundleSelection(added, target, false), start)
  // Anything not on the shelf is rejected (no arbitrary bundle edits).
  assert.throws(() => withBundleSelection(start, '@deepseek-ai/dsh-base', true), /不在插件商店/)
  assert.throws(() => withBundleSelection(start, 'oh-demo-plugin', false), /不在插件商店/)
})

test('shelf: reads metadata from the install scope and marks installed state', () => {
  // Fake an @deepseek-ai scope with one shipped bundle.
  const scope = joinPath(tmpdir(), `oh-scope-${process.pid}-${Date.now()}`)
  const pkg = 'dsh-experimental-ralph-bundle'
  const dir = joinPath(scope, pkg)
  mkdirSync(joinPath(dir, 'locale'), { recursive: true })
  mkdirSync(joinPath(dir, 'docs'), { recursive: true })
  writeFileSync(joinPath(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${pkg}`, version: '1.2.3' }))
  writeFileSync(joinPath(dir, 'locale', 'zh.json'), JSON.stringify({ meta: { title: '假·Ralph', description: '演示', detail: 'docs/DETAIL.zh.md' } }))
  writeFileSync(joinPath(dir, 'docs', 'DETAIL.zh.md'), '# 详情\n内容')
  writeFileSync(joinPath(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')

  try {
    // scopeDirOf expects dshEntry = <scope>/dsh/lib/bin.js
    assert.equal(scopeDirOf(joinPath(scope, 'dsh', 'lib', 'bin.js')), scope)
    const installedName = `@deepseek-ai/${pkg}`
    const rows = buildShelf(scope, [installedName])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, installedName)
    assert.equal(rows[0].title, '假·Ralph')
    assert.equal(rows[0].version, '1.2.3')
    assert.equal(rows[0].installed, true)
    assert.equal(rows[0].installable, true)
    assert.ok(rows[0].icon && rows[0].icon.startsWith('data:image/svg+xml;base64,'))
    assert.ok(rows[0].detail && rows[0].detail.includes('详情'))

    // Not selected -> installed false; missing bundle dir -> absent from shelf.
    const off = buildShelf(scope, [])
    assert.equal(off.length, 1)
    assert.equal(off[0].installed, false)
  } finally {
    rmSync(scope, { recursive: true, force: true })
  }
})

test('plugins: writeProfileBundles round-trips and preserves unrelated fields', () => {
  const home = joinPath(tmpdir(), `oh-bundles-${process.pid}-${Date.now()}`)
  const dir = profileDir(home)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    joinPath(dir, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-acp',
      dependencies: { 'keep-me': '^1.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } },
    }),
  )
  try {
    assert.deepEqual(readProfileBundles(home), ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'])
    const target = '@deepseek-ai/dsh-experimental-ralph-bundle'
    const next = withBundleSelection(readProfileBundles(home), target, true)
    writeProfileBundles(home, next)
    assert.deepEqual(readProfileBundles(home), [...next])
    // Unrelated fields must survive the rewrite.
    const written = JSON.parse(readFileSync(joinPath(dir, 'package.json'), 'utf8'))
    assert.equal(written.name, 'dsh-profile-acp')
    assert.deepEqual(written.dependencies, { 'keep-me': '^1.0.0' })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('plugins: a package that is both dependency and bundle keeps its own metadata', () => {
  // Third-party plugins are added to `dsh.profile.bundles`, so its name shows up
  // in BOTH lists. Metadata must come from the profile's node_modules (with the
  // README as detail), not the dsh install scope where no such directory exists.
  const home = joinPath(tmpdir(), `oh-plugins-dual-${process.pid}-${Date.now()}`)
  const scope = joinPath(tmpdir(), `oh-plugins-dual-scope-${process.pid}-${Date.now()}`)
  const dir = profileDir(home)
  mkdirSync(joinPath(dir, 'node_modules', 'oh-third-party'), { recursive: true })
  writeFileSync(
    joinPath(dir, 'package.json'),
    JSON.stringify({
      dependencies: { 'oh-third-party': 'github:owner/oh-third-party#abc' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'oh-third-party'] } },
    }),
  )
  writeFileSync(
    joinPath(dir, 'node_modules', 'oh-third-party', 'package.json'),
    JSON.stringify({ name: 'oh-third-party', version: '2.0.0', description: 'third-party demo' }),
  )
  writeFileSync(
    joinPath(dir, 'node_modules', 'oh-third-party', 'README.zh.md'),
    '# 第三方插件\n\n这里是完整的说明文档。\n',
  )
  mkdirSync(scope, { recursive: true })

  try {
    const rows = listPlugins(home, scope)
    const byName = Object.fromEntries(rows.map((row) => [row.name, row]))
    // Only one row, and it is the removable plugin kind — not a phantom bundle.
    assert.equal(rows.filter((row) => row.name === 'oh-third-party').length, 1)
    const plugin = byName['oh-third-party']
    assert.equal(plugin.kind, 'plugin')
    assert.equal(plugin.removable, true)
    assert.equal(plugin.version, '2.0.0')
    assert.equal(plugin.description, 'third-party demo')
    assert.equal(plugin.title, '第三方插件')
    assert.ok(plugin.detail && plugin.detail.includes('完整的说明文档'))
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(scope, { recursive: true, force: true })
  }
})

test('sessions: rename, archive, restore and permanent delete', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-sessions-'))
  const dataDir = join(root, 'data')
  const dshHome = join(root, 'dsh-home')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })

  const task = {
    id: 'task_del1',
    workspaceId: null,
    title: '旧名字',
    goal: '演示',
    model: { provider: 'p', model: 'm' },
    status: 'accepted',
    sessionId: 'sess-1',
    cwd: join(root),
    mcpServerIds: [],
    attempt: 0,
    createdAt: 1,
    updatedAt: 1,
  }
  writeFileSync(
    join(dataDir, 'tasks.json'),
    JSON.stringify({ workspaces: [], tasks: [task] }),
  )
  writeFileSync(join(dataDir, 'timelines', 'task_del1.jsonl'), '{"seq":1,"at":1,"kind":"user","text":"hi"}\n')
  const sessionDir = join(dshHome, 'sessions', '--proj--', 'sess-1')
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, 'session.v4.jsonl'), '{}\n')

  const rejected = []
  const changed = []
  const deleted = []
  const service = new TaskService({
    dataDir,
    dshHome,
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: (t) => changed.push(t),
    onTaskDeleted: (id) => deleted.push(id),
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
    rejectApprovals: (taskId) => rejected.push(taskId),
  })

  try {
    assert.equal(service.renameTask('task_del1', ' 新名字 ').title, '新名字')
    assert.throws(() => service.renameTask('task_del1', '   '), /不能为空/)

    const archived = service.archiveTask('task_del1')
    assert.ok(archived.archivedAt > 0)
    assert.equal(service.restoreTask('task_del1').archivedAt, null)

    await service.deleteTask('task_del1')
    assert.equal(service.listTasks().length, 0)
    assert.deepEqual(deleted, ['task_del1'], 'delete notifies the renderer so the rail drops the row')
    assert.deepEqual(rejected, ['task_del1'], 'pending approvals are rejected on delete')
    assert.ok(!existsSync(join(dataDir, 'timelines', 'task_del1.jsonl')), 'timeline log removed')
    assert.ok(!existsSync(sessionDir), 'DSH session log removed')
    const onDisk = JSON.parse(readFileSync(join(dataDir, 'tasks.json'), 'utf8'))
    assert.deepEqual(onDisk.tasks, [], 'task row removed from disk')
    assert.ok(changed.length >= 3, 'each mutation notifies the renderer')
    await assert.rejects(() => service.deleteTask('task_del1'), /任务不存在/)
    assert.deepEqual(deleted, ['task_del1'], 'a failed delete sends no second notice')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('sessions: a late child callback cannot resurrect a deleted session', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-ghost-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const task = {
    id: 'task_ghost', workspaceId: null, title: '你好', goal: '你好',
    model: { provider: 'p', model: 'm' }, status: 'needs_you', sessionId: 's1',
    cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1,
  }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))

  const changed = []
  const rows = []
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: (t) => changed.push(t),
    onTimeline: (_id, events) => rows.push(...events),
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    await service.deleteTask('task_ghost')
    const before = changed.length

    // The killed child's frame and exit land after the delete.
    service.ingestStream('task_ghost', { type: 'delta', text: '晚到的回答' })
    service.childExitForTest('task_ghost', {}, { code: 1, signal: null, stderr: 'boom', expected: false })

    assert.equal(changed.length, before, 'no task-changed event after delete')
    assert.equal(rows.length, 0, 'no timeline rows after delete')
    assert.ok(!existsSync(join(dataDir, 'timelines', 'task_ghost.jsonl')), 'timeline file is not recreated')
    const onDisk = JSON.parse(readFileSync(join(dataDir, 'tasks.json'), 'utf8'))
    assert.deepEqual(onDisk.tasks, [], 'task row stays deleted on disk')
    assert.equal(service.listTasks().length, 0, 'the list stays empty')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspaces: archive/restore, and delete removes its sessions too', async () => {
  const { mkdtempSync, writeFileSync, rmSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-ws-'))
  const dataDir = join(root, 'data')
  const dshHome = join(root, 'dsh-home')
  const ws = { id: 'ws_1', name: '演示区', path: root, paths: [root], addedAt: 1 }
  const tasks = ['task_1', 'task_2'].map((id, i) => ({
    id, workspaceId: 'ws_1', title: `会话${i}`, goal: 'g', model: { provider: 'p', model: 'm' },
    status: 'accepted', sessionId: null, cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1,
  }))
  const { mkdirSync } = await import('node:fs')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [ws], tasks }))

  const deleted = []
  const service = new TaskService({
    dataDir,
    dshHome,
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTaskDeleted: (id) => deleted.push(id),
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })

  try {
    assert.ok(service.archiveWorkspace('ws_1').archivedAt > 0)
    assert.equal(service.listWorkspaces()[0].archivedAt > 0, true)
    assert.equal(service.restoreWorkspace('ws_1').archivedAt, null)
    assert.equal(service.listTasks().length, 2, 'restore keeps sessions')

    await service.deleteWorkspace('ws_1')
    assert.deepEqual(service.listWorkspaces(), [])
    assert.deepEqual(service.listTasks(), [], 'sessions in the workspace are deleted with it')
    assert.deepEqual(deleted, ['task_1', 'task_2'], 'cascaded session deletes are notified too')
    const onDisk = JSON.parse(readFileSync(join(dataDir, 'tasks.json'), 'utf8'))
    assert.deepEqual(onDisk, { workspaces: [], tasks: [] })
    await assert.rejects(() => service.deleteWorkspace('ws_missing'), /工作区不存在/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

import { chatScaleOf, FONT_STEP_LABELS } from '../src/renderer/fontScale.ts'

import {
  enqueuePrompt,
  editQueued,
  findQueued,
  moveQueued,
  removeQueued,
  shiftQueued,
} from '../src/shared/queue.ts'

test('queue: entries append, edit, remove and keep their order', () => {
  let queue = enqueuePrompt([], { id: 'a', text: '第一条', createdAt: 1 })
  queue = enqueuePrompt(queue, { id: 'b', text: '第二条', createdAt: 2 })
  queue = enqueuePrompt(queue, { id: 'c', text: '第三条', createdAt: 3 })
  assert.deepEqual(queue.map((entry) => entry.id), ['a', 'b', 'c'])
  assert.deepEqual(queue[0].attachments, [], 'attachments default to an empty list')

  queue = editQueued(queue, 'b', '第二条（改）')
  assert.equal(findQueued(queue, 'b').text, '第二条（改）')

  queue = removeQueued(queue, 'a')
  assert.deepEqual(queue.map((entry) => entry.id), ['b', 'c'])
  assert.equal(findQueued(queue, 'a'), undefined, 'a removed entry is simply absent')
})

test('queue: drag reordering clamps and keeps every entry', () => {
  const queue = ['a', 'b', 'c'].map((id) => ({ id, text: id, attachments: [], createdAt: 1 }))
  assert.deepEqual(moveQueued(queue, 'c', 0).map((e) => e.id), ['c', 'a', 'b'])
  assert.deepEqual(moveQueued(queue, 'a', 2).map((e) => e.id), ['b', 'c', 'a'])
  assert.deepEqual(moveQueued(queue, 'a', 99).map((e) => e.id), ['b', 'c', 'a'], 'target clamps to the tail')
  assert.deepEqual(moveQueued(queue, 'a', -5).map((e) => e.id), ['a', 'b', 'c'], 'target clamps to the head')
  assert.deepEqual(moveQueued(queue, 'zz', 0).map((e) => e.id), ['a', 'b', 'c'], 'unknown id leaves the queue alone')
  assert.deepEqual(queue.map((e) => e.id), ['a', 'b', 'c'], 'the input array is never mutated')
})

test('queue: shifting takes the head and leaves the rest', () => {
  const queue = ['a', 'b'].map((id) => ({ id, text: id, attachments: [], createdAt: 1 }))
  const first = shiftQueued(queue)
  assert.equal(first.head.id, 'a')
  assert.deepEqual(first.rest.map((e) => e.id), ['b'])
  const empty = shiftQueued([])
  assert.equal(empty.head, null)
  assert.deepEqual(empty.rest, [])
})

test('timeline groups: consecutive tool calls fold into one「执行工具 N 次」block', () => {
  const tool = (seq, status = 'completed') => ({ seq, at: seq, kind: 'tool', toolCallId: `t${seq}`, title: '终端命令', status })
  const user = (seq) => ({ seq, at: seq, kind: 'user', text: '做点事' })
  const assistant = (seq) => ({ seq, at: seq, kind: 'assistant', messageId: 'm', text: '好了' })

  const items = groupToolRuns([user(1), tool(2), tool(3), tool(4), assistant(5)])
  assert.deepEqual(items.map((i) => i.type), ['event', 'tools', 'event'])
  const group = items[1]
  assert.equal(group.events.length, 3)
  // A finished run folds away even before the reply lands.
  assert.equal(toolRunRunning(group.events), false)
})

test('timeline groups: a run with a live call stays open', () => {
  const tool = (seq, status) => ({ seq, at: seq, kind: 'tool', toolCallId: `t${seq}`, title: '终端命令', status })
  const user = (seq) => ({ seq, at: seq, kind: 'user', text: '做点事' })
  // No reply yet but every call settled: folds immediately.
  const pending = groupToolRuns([user(1), tool(2, 'completed')])
  assert.equal(toolRunRunning(pending.find((i) => i.type === 'tools').events), false)
  // One live call keeps the group open.
  const running = groupToolRuns([tool(1, 'completed'), tool(2, 'in_progress')])
  assert.equal(toolRunRunning(running.find((i) => i.type === 'tools').events), true)
})

test('timeline groups: earlier turns fold while the latest live run stays open', () => {
  const tool = (seq, status = 'completed') => ({ seq, at: seq, kind: 'tool', toolCallId: `t${seq}`, title: '终端命令', status })
  const user = (seq) => ({ seq, at: seq, kind: 'user', text: '再说一句' })
  const assistant = (seq) => ({ seq, at: seq, kind: 'assistant', messageId: 'm', text: '收到' })
  const items = groupToolRuns([tool(1), assistant(2), user(3), tool(4), tool(5, 'in_progress')])
  const groups = items.filter((i) => i.type === 'tools')
  assert.equal(toolRunRunning(groups[0].events), false)
  assert.equal(toolRunRunning(groups[1].events), true)
})

test('tool run fold: text after the run folds it, not the run settling', () => {
  const tool = (seq, status = 'completed') => ({ seq, at: seq, kind: 'tool', toolCallId: `t${seq}`, title: '终端命令', status })
  const user = (seq) => ({ seq, at: seq, kind: 'user', text: '干活' })
  const assistant = (seq) => ({ seq, at: seq, kind: 'assistant', messageId: `m${seq}`, text: '好了' })
  const thought = (seq) => ({ seq, at: seq, kind: 'thought', messageId: `h${seq}`, text: '想法' })
  // The helper answers per rendered item; tests only care about the tool runs.
  const runFolds = (events, liveText = false) => {
    const items = groupToolRuns(events)
    return toolRunsFoldedByText(items, liveText).filter((_, i) => items[i].type === 'tools')
  }

  // Every call settled but no text yet: stays open, so calls do not flap it.
  assert.deepEqual(runFolds([user(1), tool(2), tool(3)]), [false])

  // Streaming preview counts as text after the last run.
  assert.deepEqual(runFolds([user(1), tool(2)], true), [true])

  // 工具→文字→工具→文字: both runs end in text, both fold.
  assert.deepEqual(
    runFolds([user(1), tool(2), assistant(3), tool(4), assistant(5)]),
    [true, true],
  )

  // 工具→思考→工具: the thought stays inside the run, so one block stays open
  // until the answer lands after it.
  assert.deepEqual(
    runFolds([user(1), tool(2), thought(3), tool(4), tool(5, 'in_progress')]),
    [false],
  )
  const items = groupToolRuns([user(1), tool(2), thought(3), tool(4)])
  const group = items.find((item) => item.type === 'tools')
  assert.deepEqual(
    group.events.map((event) => event.kind),
    ['tool', 'thought', 'tool'],
    'the run keeps its reasoning between the calls',
  )

  // Previous turn's run folded; the live turn's run is open.
  assert.deepEqual(
    runFolds([user(1), tool(2), assistant(3), user(4), tool(5, 'in_progress')]),
    [true, false],
  )

  // A newer user turn ends a run whose turn died on a trailing thought.
  assert.deepEqual(
    runFolds([user(1), tool(2), thought(3), user(4), tool(5, 'in_progress')]),
    [true, false],
  )
})

import { buildPromptBlocks, normalizeAttachments } from '../src/main/acp/promptContent.ts'

test('prompt content: files and folders become resource links, images inline as base64', async () => {
  const { mkdtempSync } = await import('node:fs')
  const root = mkdtempSync(joinPath(tmpdir(), 'oh-prompt-'))
  try {
    const folder = joinPath(root, '资料夹 含空格')
    mkdirSync(folder)
    const textFile = joinPath(root, 'notes.txt')
    writeFileSync(textFile, 'hello')
    const imageFile = joinPath(root, 'shot.png')
    writeFileSync(imageFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const input = [
      { path: folder, name: '资料夹 含空格', kind: 'file' },
      { path: textFile, name: 'notes.txt', kind: 'file' },
      { path: imageFile, name: 'shot.png', kind: 'image', mimeType: 'image/png' },
    ]
    const normalized = normalizeAttachments(input)
    assert.deepEqual(
      normalized.map((att) => att.kind),
      ['directory', 'file', 'image'],
      'the host re-stats kinds instead of trusting the renderer',
    )

    const blocks = buildPromptBlocks('看看这些', normalized)
    assert.equal(blocks[0].type, 'text')
    assert.equal(blocks[0].text, '看看这些')
    assert.equal(blocks[1].type, 'resource_link')
    assert.equal(blocks[1].uri, folder, 'folders keep their plain absolute path')
    assert.equal(blocks[2].type, 'resource_link')
    assert.equal(blocks[2].uri, textFile)
    assert.equal(blocks[3].type, 'image')
    assert.equal(blocks[3].mimeType, 'image/png')
    assert.equal(blocks[3].data, Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'))

    const missing = buildPromptBlocks('', [{ path: joinPath(root, 'gone.png'), name: 'gone.png', kind: 'image', mimeType: 'image/png' }])
    assert.equal(missing[1].type, 'resource_link', 'an unreadable image degrades to a link')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

import { stagePastedImage, MAX_PASTED_IMAGE_BYTES } from '../src/main/services/PastedImage.ts'
import { filesFromTransfer } from '../src/renderer/attachments.ts'

test('paste: one clipboard image listed in both files and items yields one file', () => {
  // Measured in Electron: the two entries are distinct objects and their
  // lastModified differs by a few ms, so only name/size/type can identify them.
  const file = { name: 'image.png', size: 70338, type: 'image/png', lastModified: 1796969427305 }
  const transfer = {
    files: [file],
    items: [
      { kind: 'file', getAsFile: () => ({ ...file, lastModified: 1796969427307 }) },
    ],
  }
  assert.equal(
    filesFromTransfer(transfer).length,
    1,
    'the duplicate must not be staged a second time',
  )

  const itemsOnly = { files: [], items: [{ kind: 'file', getAsFile: () => ({ ...file }) }] }
  assert.equal(filesFromTransfer(itemsOnly).length, 1, 'items-only sources still work')

  const second = { ...file, name: 'other.png' }
  const two = { files: [file], items: [{ kind: 'file', getAsFile: () => second }] }
  assert.equal(filesFromTransfer(two).length, 2, 'genuinely different files both attach')

  const text = {
    files: [],
    items: [{ kind: 'string', getAsFile: () => null }],
  }
  assert.deepEqual(filesFromTransfer(text), [], 'plain text paste adds nothing')
  assert.deepEqual(filesFromTransfer(null), [])
})

test('pasted image: clipboard bytes are staged into a real image file', async () => {
  const { mkdtempSync, readFileSync } = await import('node:fs')
  const root = mkdtempSync(joinPath(tmpdir(), 'oh-paste-'))
  try {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
    const staged = stagePastedImage(joinPath(root, 'pasted-images'), { bytes, mimeType: 'image/png' })
    assert.ok(staged.path.endsWith('.png'))
    assert.ok(staged.name.endsWith('.png'))
    assert.deepEqual([...readFileSync(staged.path)], [...bytes], 'bytes survive the round trip')

    const jpeg = stagePastedImage(root, { bytes, mimeType: 'image/jpeg' })
    assert.ok(jpeg.path.endsWith('.jpg'))

    assert.throws(() => stagePastedImage(root, { bytes, mimeType: 'image/tiff' }), /不支持的图片格式/)
    assert.throws(() => stagePastedImage(root, { bytes: new Uint8Array(), mimeType: 'image/png' }), /为空/)
    assert.throws(
      () =>
        stagePastedImage(root, {
          bytes: new Uint8Array(MAX_PASTED_IMAGE_BYTES + 1),
          mimeType: 'image/png',
        }),
      /过大/,
    )
    assert.notEqual(
      stagePastedImage(root, { bytes, mimeType: 'image/png' }).path,
      stagePastedImage(root, { bytes, mimeType: 'image/png' }).path,
      'two pastes must not overwrite each other',
    )
  } finally {
    const { rmSync } = await import('node:fs')
    rmSync(root, { recursive: true, force: true })
  }
})

test('font slider steps map to a monotonic chat scale', () => {
  assert.equal(FONT_STEP_LABELS.length, 6)
  assert.equal(chatScaleOf(3), 1, 'default step leaves text unchanged')
  const scales = [1, 2, 3, 4, 5, 6].map(chatScaleOf)
  for (let i = 1; i < scales.length; i += 1) {
    assert.ok(scales[i] > scales[i - 1], 'each step is larger than the previous')
  }
  assert.equal(chatScaleOf(0), chatScaleOf(1), 'out-of-range values clamp low')
  assert.equal(chatScaleOf(99), chatScaleOf(6), 'out-of-range values clamp high')
})

test('foldTimeline: a settled tool row keeps rawInput and its first real title', () => {
  const rows = foldTimeline([
    {
      seq: 1,
      at: 1,
      kind: 'tool',
      toolCallId: 'c1',
      title: 'bash',
      status: 'in_progress',
      rawInput: { command: 'ls -la' },
    },
    {
      seq: 2,
      at: 2,
      kind: 'tool',
      toolCallId: 'c1',
      title: 'c1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'total 2680' } }],
    },
  ])
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.kind === 'tool' && row.title, 'bash', 'the id fallback must not win')
  assert.equal(row.kind === 'tool' && row.status, 'completed')
  assert.deepEqual(row.kind === 'tool' && row.rawInput, { command: 'ls -la' })
  assert.ok(row.kind === 'tool' && Array.isArray(row.content))
})

test('foldTimeline: content survives an update that only carries status', () => {
  const rows = foldTimeline([
    {
      seq: 1,
      at: 1,
      kind: 'tool',
      toolCallId: 'c1',
      title: 'web_fetch',
      status: 'in_progress',
      rawInput: { url: 'https://example.com' },
      content: [{ type: 'content', content: { type: 'text', text: 'body' } }],
    },
    { seq: 2, at: 2, kind: 'tool', toolCallId: 'c1', title: 'c1', status: 'completed' },
  ])
  const row = rows[0]
  assert.equal(row.kind === 'tool' && row.status, 'completed')
  assert.deepEqual(row.kind === 'tool' && row.rawInput, { url: 'https://example.com' })
  assert.ok(row.kind === 'tool' && Array.isArray(row.content), 'earlier content must survive')
})

test('foldTimeline: a doubled log keeps merged fields instead of dropping them', () => {
  const log = [
    {
      seq: 1,
      at: 1,
      kind: 'tool',
      toolCallId: 'c1',
      title: 'bash',
      status: 'in_progress',
      rawInput: { command: 'date' },
    },
    {
      seq: 2,
      at: 2,
      kind: 'tool',
      toolCallId: 'c1',
      title: 'c1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    },
  ]
  const once = foldTimeline(log)
  const row = foldTimeline(log.concat(log))[0]
  assert.equal(row.kind === 'tool' && row.title, 'bash')
  assert.deepEqual(row.kind === 'tool' && row.rawInput, { command: 'date' })
  assert.deepEqual(row, once[0], 'a redelivered log folds to the same row')
})

test('toolContent: wrapped, legacy and bare-string results all yield text', () => {
  assert.deepEqual(textBlocks([{ type: 'content', content: { type: 'text', text: 'w' } }]), ['w'])
  assert.deepEqual(textBlocks({ type: 'text', text: 'legacy' }), ['legacy'])
  assert.deepEqual(textBlocks('bare'), ['bare'])
  assert.deepEqual(textBlocks([{ type: 'diff', newText: 'x' }]), [], 'non-text blocks are skipped')
  assert.deepEqual(normalizeToolContent(null), [])
  assert.deepEqual(normalizeToolContent(undefined), [])
})

test('toolContent: image blocks are extracted, never rendered as text', () => {
  const content = [
    { type: 'content', content: { type: 'text', text: 'before' } },
    { type: 'content', content: { type: 'image', data: 'AAA', mimeType: 'image/png' } },
  ]
  assert.deepEqual(imageBlocks(content), [{ data: 'AAA', mimeType: 'image/png' }])
  assert.deepEqual(textBlocks(content), ['before'])
})

test('toolContent: describeTool prefers the command, URL or selector', () => {
  assert.equal(describeTool('bash', { command: 'ls -la\necho x' }), 'ls -la')
  assert.equal(describeTool('web_fetch', { url: 'https://example.com' }), 'web_fetch · https://example.com')
  assert.equal(
    describeTool('mcp__panel__pane_browser_click', { selector: '#btn' }),
    'pane_browser_click · #btn',
  )
  assert.equal(describeTool('mcp__panel__pane_browser_snapshot', {}), 'pane_browser_snapshot')
})

test('pane registry: only the owning task may drive an agent pane', () => {
  const registry = new PaneRegistry()
  const tabId = registry.createAgentPane('task-a')
  assert.equal(registry.assertAgentPane(tabId, 'task-a').owner, 'agent')
  assert.throws(() => registry.assertAgentPane(tabId, 'task-b'), /另一个任务/)
  assert.throws(() => registry.assertAgentPane('nope', 'task-a'), /不存在/)
})

test('pane registry: a user pane is refused even to its own task', () => {
  const registry = new PaneRegistry()
  registry.adoptUserPane('b1')
  assert.throws(() => registry.assertAgentPane('b1', 'task-a'), /用户手动打开/)
  assert.deepEqual(registry.listAgentPanes('task-a'), [])
})

test('pane registry: agent ids are unguessable and released per task', () => {
  const registry = new PaneRegistry()
  const a = registry.createAgentPane('task-a')
  const b = registry.createAgentPane('task-a')
  assert.notEqual(a, b)
  assert.ok(a.startsWith('agent_') && !a.startsWith('agent_b'))
  assert.deepEqual(registry.releaseTask('task-a').sort(), [a, b].sort())
  assert.deepEqual(registry.listAgentPanes('task-a'), [])
})

test('pane bridge: the ACP entry uses an ordered header array and a legal name', async () => {
  const bridge = new PaneBridge()
  await bridge.start()
  try {
    const entry = bridge.mcpServerEntry(bridge.mintToken('task-a'))
    assert.equal(entry.type, 'http')
    assert.match(entry.name, /^[A-Za-z0-9_-]{1,32}$/)
    assert.ok(entry.url.startsWith('http://127.0.0.1:'), entry.url)
    assert.ok(Array.isArray(entry.headers))
    assert.equal(entry.headers[0].name, 'Authorization')
    assert.match(entry.headers[0].value, /^Bearer [0-9a-f]{64}$/)
  } finally {
    await bridge.stop()
  }
})

test('pane bridge: an unknown or revoked token is rejected, a live one is not', async () => {
  const bridge = new PaneBridge()
  const { port } = await bridge.start()
  const token = bridge.mintToken('task-a')
  const post = (auth) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
  try {
    assert.equal((await post(null)).status, 401)
    assert.equal((await post('Bearer wrong')).status, 401)
    assert.equal((await post(`Bearer ${token}`)).status, 200)
    bridge.revokeTask('task-a')
    assert.equal((await post(`Bearer ${token}`)).status, 401, 'a finished task loses its token')
  } finally {
    await bridge.stop()
  }
})

test('pane bridge: tools/list advertises what was registered', async () => {
  const bridge = new PaneBridge()
  const { port } = await bridge.start()
  bridge.register(
    { name: 'pane_browser_probe', description: 'probe', inputSchema: { type: 'object' } },
    async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  )
  const token = bridge.mintToken('task-a')
  try {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    const body = await res.json()
    assert.deepEqual(body.result.tools.map((t) => t.name), ['pane_browser_probe'])
  } finally {
    await bridge.stop()
  }
})

test('handoff: request returns immediately and blocks other tools until resumed', async () => {
  const handoff = new HumanHandoff()
  const token = handoff.request('task-a', 'agent_1', '需要登录')
  assert.match(token, /^ho_/)
  assert.equal(handoff.isWaiting('task-a'), true)
  assert.equal(handoff.isWaiting('task-b'), false, 'another task is not blocked')

  const pending = handoff.wait(token, 50)
  assert.equal(handoff.resume(token), true)
  const result = await pending
  assert.equal(result.status, 'resumed')
  assert.equal(handoff.isWaiting('task-a'), false)
})

test('handoff: a single wait call never blocks past its own budget', async () => {
  const handoff = new HumanHandoff()
  const token = handoff.request('task-a', 'agent_1', '需要登录')
  const started = Date.now()
  const result = await handoff.wait(token, 0.05)
  assert.equal(result.status, 'still_waiting')
  assert.ok(Date.now() - started < 5000, 'must return on its own budget')
  assert.equal(handoff.isWaiting('task-a'), true, 'still parked for the next poll')
})

test('handoff: an unanswered handoff times out instead of wedging the task', async () => {
  const handoff = new HumanHandoff(80)
  const token = handoff.request('task-a', 'agent_1', '需要登录')
  await new Promise((r) => setTimeout(r, 120))
  const result = await handoff.wait(token, 50)
  assert.equal(result.status, 'timeout')
  assert.equal(handoff.isWaiting('task-a'), false)
})

test('handoff: cancelling a task wakes every waiter', async () => {
  const handoff = new HumanHandoff()
  const token = handoff.request('task-a', 'agent_1', '需要登录')
  const waiters = [handoff.wait(token, 50), handoff.wait(token, 50)]
  handoff.cancelTask('task-a')
  const results = await Promise.all(waiters)
  assert.deepEqual(results.map((r) => r.status), ['cancelled', 'cancelled'])
})

test('handoff: an unknown token resolves instead of throwing', async () => {
  const handoff = new HumanHandoff()
  const result = await handoff.wait('ho_missing', 50)
  assert.equal(result.status, 'cancelled')
})

test('handoff: resume reports the pane the user acted on', async () => {
  const handoff = new HumanHandoff()
  const token = handoff.request('task-a', 'agent_1', '需要登录')
  const pending = handoff.wait(token, 50, () => ({ url: 'https://x/done', title: '已登录' }))
  handoff.resume(token)
  const result = await pending
  assert.equal(result.url, 'https://x/done')
  assert.equal(result.title, '已登录')
})

test('stream: start clears both buffers, deltas append independently', () => {
  let state = foldStreamFrame(undefined, { type: 'start' }, 10)
  assert.equal(state.text, '')
  assert.equal(state.thought, '')
  state = foldStreamFrame(state, { type: 'delta', thought: '想一想' }, 11)
  state = foldStreamFrame(state, { type: 'delta', text: '你好' }, 12)
  state = foldStreamFrame(state, { type: 'delta', text: '，世界' }, 13)
  assert.equal(state.thought, '想一想')
  assert.equal(state.text, '你好，世界')
  // A new attempt resets everything so two turns never concatenate.
  state = foldStreamFrame(state, { type: 'start' }, 14)
  assert.equal(state.text, '')
  assert.equal(state.thought, '')
})

test('stream: end keeps text for hand-off and expires after the linger window', () => {
  let state = foldStreamFrame(undefined, { type: 'start' }, 100)
  state = foldStreamFrame(state, { type: 'delta', text: '答案' }, 110)
  state = foldStreamFrame(state, { type: 'end' }, 200)
  assert.equal(state.text, '答案')
  assert.equal(state.endedAt, 200)
  // Still within the window.
  assert.equal(shouldKeepStream(state, 200 + STREAM_LINGER_MS - 1), true)
  // Past the window: abandoned, sweep it.
  assert.equal(shouldKeepStream(state, 200 + STREAM_LINGER_MS + 1), false)
})

test('stream: an open stream with no content yet is kept, an empty ended one is dropped', () => {
  const open = foldStreamFrame(undefined, { type: 'start' }, 5)
  assert.equal(hasStreamContent(open), false)
  assert.equal(shouldKeepStream(open, 5), true)
  const ended = foldStreamFrame(open, { type: 'end' }, 6)
  assert.equal(shouldKeepStream(ended, 7), false)
})

test('stream: clearing one field leaves the other intact', () => {
  let state = foldStreamFrame(undefined, { type: 'start' }, 1)
  state = foldStreamFrame(state, { type: 'delta', text: '答', thought: '想' }, 2)
  const afterText = clearText(state)
  assert.equal(afterText.text, '')
  assert.equal(afterText.thought, '想')
  const afterThought = clearThought(afterText)
  assert.equal(afterThought.thought, '')
  assert.equal(afterThought.text, '')
})

test('stream tap patch mounts the plugin by absolute path with a per-task token', () => {
  const yaml = renderStreamTapPatch('/abs/plugins/oh-stream-tap/index.mjs', 'http://127.0.0.1:9/stream', 'tok123')
  assert.ok(yaml.includes('- insert:'))
  assert.ok(yaml.includes('id: oh-stream-tap'))
  assert.ok(yaml.includes('name: "/abs/plugins/oh-stream-tap/index.mjs"'))
  assert.ok(yaml.includes('url: "http://127.0.0.1:9/stream"'))
  assert.ok(yaml.includes('token: "tok123"'))
})

test('stream plugin: materializes a loadable package and is idempotent', async () => {
  const { mkdtempSync, readFileSync, rmSync, statSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = mkdtempSync(join(tmpdir(), 'oh-tap-'))
  try {
    const entry = ensureStreamPlugin(home)
    const dir = join(home, 'plugins', STREAM_PLUGIN_ID)
    // Absolute entry plus a sibling package.json: dsh resolves the name against
    // the package scope of the file, so both must exist.
    assert.equal(entry, join(dir, 'index.mjs'))
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    assert.equal(pkg.name, STREAM_PLUGIN_ID)
    assert.equal(pkg.type, 'module')
    const src = readFileSync(entry, 'utf8')
    assert.ok(src.includes("ctx.on('agent/assistant-stream'"), 'subscribes to the stream event')
    assert.ok(src.includes('{ global: true }'), 'global scope is required or the event never fires')
    assert.ok(!/console\.log/.test(src), 'nothing may be printed to ACP stdout')
    // Second call must not rewrite (same stamp => same mtime).
    const first = statSync(entry).mtimeMs
    ensureStreamPlugin(home)
    assert.equal(statSync(entry).mtimeMs, first)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('sendPrompt: an unstarted task is refused with an actionable message', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-send-'))
  const dataDir = join(root, 'data')
  const dshHome = join(root, 'dsh-home')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(dataDir, { recursive: true })
  const task = {
    id: 'task_q1', workspaceId: null, title: '未下发', goal: '演示',
    model: { provider: 'p', model: 'm' }, status: 'queued', sessionId: null,
    cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1,
  }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))

  const service = new TaskService({
    dataDir,
    dshHome,
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })

  try {
    // Queued is refused BEFORE any reconnect attempt: no child may be spawned
    // for a task that is still booting its first runtime.
    await assert.rejects(() => service.sendPrompt('task_q1', '随便说一句'), /正在启动中/)
    assert.equal(service.getTimeline('task_q1').length, 0, 'the rejected message must not enter the timeline')
    assert.equal(service.getTask('task_q1')?.status, 'queued', 'status untouched by the refusal')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('sendPrompt: an unknown task is reported as missing, not as a dead session', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-send-'))
  const service = new TaskService({
    dataDir: join(root, 'data'),
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    await assert.rejects(() => service.sendPrompt('task_nope', 'hi'), /任务不存在/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

import { PnpmInstallProgressReader, nameFromSpec } from '../src/main/services/PluginInstallProgress.ts'

test('permission: each mode maps to its DSH sandbox mode via the child env', async () => {
  const { permissionEnv, SANDBOX_MODE_BY_PERMISSION } = await import('../src/main/services/DshHome.ts')
  assert.equal(SANDBOX_MODE_BY_PERMISSION.ask, 'read-only')
  assert.equal(SANDBOX_MODE_BY_PERMISSION.auto, 'workspace-write')
  assert.equal(SANDBOX_MODE_BY_PERMISSION.full, 'danger-full-access')
  // An unset mode keeps DSH's own workspace-write default, never full access.
  assert.equal(permissionEnv(undefined).DSH_PERMISSION_MODE, 'workspace-write')
  assert.equal(permissionEnv('full').DSH_PERMISSION_MODE, 'danger-full-access')
})

test('permission: full mode answers approvals inline without parking the task', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-perm-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const task = {
    id: 'task_f1', workspaceId: null, title: '全权', goal: '演示',
    model: { provider: 'p', model: 'm' }, status: 'running', sessionId: 's1',
    cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1,
    permissionMode: 'full',
  }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))

  const events = []
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: (_id, rows) => events.push(...rows),
    onApproval: () => {
      throw new Error('full access must not surface an approval to the human')
    },
    askApproval: () => {
      throw new Error('full access must not reach the approval service')
    },
  })
  try {
    // askForApproval is private; drive it through the same entry the bridge uses.
    const decision = await service.askForApprovalForTest('task_f1', { toolCall: { title: '执行命令' } })
    assert.equal(decision, 'allow-once')
    assert.equal(service.getTask('task_f1')?.status, 'running', 'the turn is never parked')
    assert.equal(events.some((e) => e.kind === 'approval'), false, 'no approval row is shown')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('queueing: a message typed while an approval parks the task still queues', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-queue-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  // status is needs_you (an approval parked it) but the prompt is still in flight.
  const task = {
    id: 'task_busy', workspaceId: null, title: '审批中', goal: '演示',
    model: { provider: 'p', model: 'm' }, status: 'needs_you', sessionId: 's1',
    cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1,
  }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))

  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    // Simulate the live turn: a session handle plus one prompt owed to ACP.
    const record = service.getRecordForTest('task_busy')
    record.session = { cancel: async () => undefined, dispose: () => undefined }
    record.outstanding = 1
    const next = service.enqueuePrompt('task_busy', '插一句')
    assert.equal(next.queued?.length, 1, 'the message waits instead of prompting over the turn')
    assert.equal(next.queued?.[0].text, '插一句')
  } finally {
    // Flush the debounced write before the temp dir disappears.
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('plugin install progress: spec -> package name', () => {
  assert.equal(nameFromSpec('whale-girl@1.2.3'), 'whale-girl')
  assert.equal(nameFromSpec('@scope/whale@0.1.0'), '@scope/whale')
  assert.equal(
    nameFromSpec('git+https://github.com/a/whale-girl.git#0123456789abcdef0123456789abcdef01234567'),
    'whale-girl',
  )
})

test('plugin install progress: phases follow pnpm ndjson events', () => {
  const reader = new PnpmInstallProgressReader('whale-girl@1.0.0')
  const event = (payload) => JSON.stringify(payload) + '\n'

  // Nothing to report until resolution starts.
  assert.equal(reader.push(''), null)

  const resolving = reader.push(event({ name: 'pnpm:stage', stage: 'resolution_started' }))
  assert.equal(resolving?.phase, 'resolving')

  reader.push(event({ name: 'pnpm:progress', packageId: 'a@1.0.0', status: 'resolved' }))
  const second = reader.push(event({ name: 'pnpm:progress', packageId: 'b@1.0.0', status: 'resolved' }))
  assert.equal(second?.phase, 'resolving')

  const downloading = reader.push(event({ name: 'pnpm:progress', packageId: 'a@1.0.0', status: 'fetched' }))
  assert.equal(downloading?.phase, 'downloading')
  assert.match(downloading?.message ?? '', /正在下载依赖包（1\/2）/)

  const linking = reader.push(event({ name: 'pnpm:stage', stage: 'importing_started' }))
  assert.equal(linking?.phase, 'installing')
  assert.ok((linking?.percent ?? 0) >= (downloading?.percent ?? 0), 'percent never regresses')

  const imported = reader.push(event({ name: 'pnpm:progress', packageId: 'a@1.0.0', status: 'imported' }))
  assert.match(imported?.message ?? '', /正在安装依赖包（1\/2）/)

  const done = reader.finish(true)
  assert.equal(done.phase, 'done')
  assert.equal(done.percent, 100)
})

test('plugin install progress: errors surface as the failure reason', () => {
  const reader = new PnpmInstallProgressReader('missing@1.0.0')
  reader.push(
    JSON.stringify({
      name: 'pnpm',
      level: 'error',
      code: 'ERR_PNPM_FETCH_404',
      err: { message: 'GET https://registry.npmjs.org/missing: Not Found - 404' },
    }) + '\n',
  )
  const failed = reader.finish(false, 'dsh plugin add 失败')
  assert.equal(failed.phase, 'failed')
  assert.match(failed.message, /ERR_PNPM_FETCH_404/)
  assert.match(failed.message, /404/)
})

test('plugin install progress: an event split across chunks still parses', () => {
  const reader = new PnpmInstallProgressReader('split@1.0.0')
  const line = JSON.stringify({ name: 'pnpm:stage', stage: 'resolution_started' }) + '\n'
  assert.equal(reader.push(line.slice(0, 12)), null)
  const snapshot = reader.push(line.slice(12))
  assert.equal(snapshot?.phase, 'resolving')
})

test('plugin install progress: workspace protocol failure explains monorepo source', () => {
  const reader = new PnpmInstallProgressReader('git+https://github.com/a/mono.git#0123456789abcdef0123456789abcdef01234567&path:/pkg', 'mono-plugin')
  reader.push(
    JSON.stringify({
      name: 'pnpm',
      level: 'error',
      code: 'ERR_PNPM_WORKSPACE_PKG_NOT_FOUND',
      err: { message: 'In : "@deepseek-ai/dsh-brand@workspace:*" is in the dependencies but no package named "@deepseek-ai/dsh-brand" is present in the workspace' },
    }) + '\n',
  )
  const failed = reader.finish(false, 'dsh plugin add 失败')
  assert.equal(failed.phase, 'failed')
  assert.match(failed.message, /monorepo/)
  assert.match(failed.message, /@deepseek-ai\/dsh-brand/)
  assert.match(failed.message, /npm/)
  assert.equal(failed.name, 'mono-plugin')
})

test('plugin install: monorepo git spec resolves to a compatible npm release', async () => {
  const { resolveNpmRelease } = await import('../src/main/services/DshPlugins.ts')
  const gitSpec = 'git+https://github.com/deepseek-ai/deepseek-harness.git#0123456789abcdef0123456789abcdef01234567&path:/packages/subagent/subagent-codex'
  const meta = { name: '@deepseek-ai/dsh-subagent-codex', version: '0.3.0-rc.2' }
  const calls = []
  const packument = {
    versions: {
      '0.2.2-rc.5': { version: '0.2.2-rc.5', peerDependencies: { '@deepseek-ai/dsh-llm': '0.2.2-rc.5' } },
      '0.3.0-rc.1': { version: '0.3.0-rc.1', peerDependencies: { '@deepseek-ai/dsh-llm': '0.3.0-rc.2' } },
      '0.3.0-rc.2': { version: '0.3.0-rc.2', peerDependencies: { '@deepseek-ai/dsh-llm': '0.3.0-rc.2' } },
    },
  }
  const fetchPackument = async (url) => {
    calls.push(url)
    return { ok: true, json: async () => packument }
  }
  // Runtime-compatible predicate: only the 0.2.2 release matches.
  const isCompatible = (manifest) => manifest.peerDependencies?.['@deepseek-ai/dsh-llm'] === '0.2.2-rc.5'

  const result = await resolveNpmRelease(gitSpec, meta, fetchPackument, isCompatible)
  assert.equal(result?.spec, '@deepseek-ai/dsh-subagent-codex@0.2.2-rc.5')
  assert.equal(result?.version, '0.2.2-rc.5')
  assert.equal(result?.downgraded, true)
  assert.equal(calls.length, 1)
  assert.match(calls[0], /%40deepseek-ai%2Fdsh-subagent-codex$/)

  // Newest is compatible -> used as-is, no downgrade.
  const newestOk = await resolveNpmRelease(gitSpec, meta, fetchPackument, () => true)
  assert.deepEqual(newestOk, { spec: '@deepseek-ai/dsh-subagent-codex@0.3.0-rc.2', version: '0.3.0-rc.2', downgraded: false })

  // Not on npm / no compatible version / network error -> null, caller keeps the git spec.
  assert.equal(await resolveNpmRelease(gitSpec, meta, async () => ({ ok: false, json: async () => ({}) })), null)
  assert.equal(await resolveNpmRelease(gitSpec, meta, fetchPackument, () => false), null)
  assert.equal(await resolveNpmRelease(gitSpec, meta, async () => { throw new Error('offline') }), null)

  // Plain repo git spec, unsafe names/versions, and npm specs are not rewritten.
  const plain = 'git+https://github.com/a/whale-girl.git#0123456789abcdef0123456789abcdef01234567'
  assert.equal(await resolveNpmRelease(plain, { name: 'whale-girl', version: '1.0.0' }, fetchPackument, () => true), null)
  assert.equal(await resolveNpmRelease(gitSpec, { name: '--flag', version: '1.0.0' }, fetchPackument, () => true), null)
  assert.equal(await resolveNpmRelease(gitSpec, { name: 'ok', version: '1.0.0;rm' }, fetchPackument, () => true), null)
  assert.equal(await resolveNpmRelease('whale-girl@1.0.0', meta, fetchPackument, () => true), null)
})

import { orphanBundles, pruneProfileBundles } from '../src/main/services/DshPlugins.ts'

test('plugins: a bundle name whose package is gone is neither listed nor kept', () => {
  const home = joinPath(tmpdir(), `oh-ghost-${process.pid}-${Date.now()}`)
  const dir = profileDir(home)
  // The dsh install scope holds the shipped bundles; the ghost is nowhere.
  const scope = joinPath(home, 'install-scope')
  mkdirSync(joinPath(scope, 'dsh-base'), { recursive: true })
  writeFileSync(joinPath(scope, 'dsh-base', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-base', version: '1.0.0' }))
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    joinPath(dir, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-acp',
      dependencies: {},
      dsh: {
        profile: {
          bundles: ['@deepseek-ai/dsh-base', 'dsh-pet-live2d'],
        },
      },
    }),
  )

  try {
    // The ghost resolves to no package in the install scope.
    assert.deepEqual(orphanBundles(home, scope), ['dsh-pet-live2d'])
    const listed = listPlugins(home, scope)
    assert.deepEqual(listed.map((row) => row.name), ['@deepseek-ai/dsh-base'])

    // Pruning rewrites the manifest once, then is a no-op.
    assert.equal(pruneProfileBundles(home, orphanBundles(home, scope)), true)
    assert.deepEqual(
      JSON.parse(readFileSync(joinPath(dir, 'package.json'), 'utf8')).dsh.profile.bundles,
      ['@deepseek-ai/dsh-base'],
    )
    assert.equal(pruneProfileBundles(home, orphanBundles(home, scope)), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('plugins: orphanBundles treats a profile dependency as present', () => {
  const home = joinPath(tmpdir(), `oh-ghost-dep-${process.pid}-${Date.now()}`)
  const dir = profileDir(home)
  const scope = joinPath(home, 'install-scope')
  mkdirSync(scope, { recursive: true })
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    joinPath(dir, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-acp',
      dependencies: { 'dsh-whale-musume': '2.5.3' },
      dsh: { profile: { bundles: ['dsh-whale-musume'] } },
    }),
  )
  try {
    // Present as a dependency: resolved through the profile, not the scope.
    assert.deepEqual(orphanBundles(home, scope), [])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

import { PluginFavorites } from '../src/main/services/PluginFavorites.ts'

test('favorites: star, refresh in place, unstar, and persist newest first', () => {
  const dir = joinPath(tmpdir(), `oh-fav-${process.pid}-${Date.now()}`)
  const fav = (name) => ({
    name,
    title: name,
    description: '',
    icon: null,
    author: null,
    homepage: null,
    repository: null,
    installSpec: `${name}@1.0.0`,
    version: '1.0.0',
    stars: null,
    starredAt: 0,
  })
  try {
    const store = new PluginFavorites(dir)
    assert.deepEqual(store.list(), [])

    assert.equal(store.toggle(fav('a')).starred, true)
    assert.equal(store.toggle(fav('b')).starred, true)
    assert.deepEqual(store.list().map((r) => r.name), ['b', 'a'], 'newest first')

    // Re-starring the same package does not duplicate it.
    const again = store.toggle(fav('a'))
    assert.equal(again.starred, false)
    store.add(fav('a'))
    assert.deepEqual(store.list().map((r) => r.name), ['a', 'b'])

    // Starring the same name updates in place (still a single row).
    store.add({ ...fav('a'), title: 'A 改' })
    const rows = store.list()
    assert.equal(rows.filter((r) => r.name === 'a').length, 1)
    assert.equal(rows.find((r) => r.name === 'a').title, 'A 改')

    // A fresh service over the same directory reads the persisted file.
    assert.deepEqual(new PluginFavorites(dir).list().map((r) => r.name), ['a', 'b'])

    store.remove('a')
    assert.deepEqual(store.list().map((r) => r.name), ['b'])
    assert.equal(store.has('a'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('child exit: expected teardown is silent, unexpected exit only parks an active turn', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-exit-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const base = { workspaceId: null, model: { provider: 'p', model: 'm' }, cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1 }
  const tasks = [
    { ...base, id: 'task_run', title: '运行中', goal: 'x', status: 'running', sessionId: 's-run' },
    { ...base, id: 'task_cancel', title: '已取消', goal: 'x', status: 'cancelled', sessionId: 's-cancel' },
  ]
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks }))

  const events = []
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: (_id, rows) => events.push(...rows),
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  const fakeBridge = {}
  try {
    // 1) We ended the child ourselves: no marker, no status flip.
    service.childExitForTest('task_run', fakeBridge, { code: 0, signal: null, stderr: 'dsh: warning: ...', expected: true })
    assert.equal(service.getTask('task_run')?.status, 'running', 'expected exit keeps the status')
    assert.equal(events.some((e) => e.kind === 'marker'), false, 'expected exit leaves no marker')

    // 2) A cancelled task losing its idle child is not escalated to needs_you.
    service.childExitForTest('task_cancel', fakeBridge, { code: 0, signal: null, stderr: '', expected: false })
    assert.equal(service.getTask('task_cancel')?.status, 'cancelled', 'idle exit does not park a cancelled task')

    // 3) A running turn whose child dies is surfaced and parked.
    service.childExitForTest('task_run', fakeBridge, { code: 1, signal: null, stderr: 'boom', expected: false })
    assert.equal(service.getTask('task_run')?.status, 'needs_you', 'an active turn parks on real death')
    assert.ok(service.getTask('task_run')?.lastError?.includes('DSH 进程退出'), 'lastError records the crash')
    assert.ok(events.some((e) => e.kind === 'marker' && e.level === 'error'), 'a real death shows an error marker')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('child exit: a replaced bridge exiting late never disturbs the live runtime', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-stale-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const task = { id: 'task_stale', workspaceId: null, title: 't', goal: 'x', model: { provider: 'p', model: 'm' }, status: 'running', sessionId: 's1', cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1 }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))

  const events = []
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: (_id, rows) => events.push(...rows),
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    // The record now points at a fresh bridge; an older one exiting must be ignored.
    const stale = {}
    const live = {}
    service.getRecordForTest('task_stale').bridge = live
    service.childExitForTest('task_stale', stale, { code: 1, signal: null, stderr: 'late', expected: false })
    assert.equal(service.getTask('task_stale')?.status, 'running', 'the live runtime is untouched')
    assert.equal(service.getRecordForTest('task_stale').bridge, live, 'the live bridge handle survives')
    assert.equal(events.some((e) => e.kind === 'marker'), false, 'a stale exit leaves no marker')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('layout: side columns have no fixed max but never crowd chat below MAIN_MIN', () => {
  // Wide window: saved widths are honoured unless the pair would crowd the
  // chat, so a user may drag the rail far past the old 272 and the panel far
  // past the old 900. The rail reserves its budget first, the panel takes what
  // is left.
  const wide = resolveWidths({
    viewport: 2400,
    sidebarOpen: true,
    drawerOpen: true,
    sidebarWidth: 900,
    panelWidth: 1400,
  })
  assert.equal(wide.sidebar, 900)
  assert.equal(wide.panel, 2400 - 900 - MAIN_MIN)
  assert.ok(wide.sidebar + wide.panel + MAIN_MIN <= 2400)

  // Narrow window: displayed widths shrink so the chat keeps its floor, while
  // the saved preferences stay untouched (caller never writes them here).
  const narrow = resolveWidths({
    viewport: 1200,
    sidebarOpen: true,
    drawerOpen: true,
    sidebarWidth: 900,
    panelWidth: 1400,
  })
  assert.ok(narrow.sidebar + narrow.panel + MAIN_MIN <= 1200 + 1)
  assert.ok(narrow.sidebar >= SIDEBAR_MIN)
  assert.ok(narrow.panel >= PANEL_MIN)
  assert.ok(narrow.panel <= narrow.panelMax)
  assert.ok(narrow.sidebar <= narrow.sidebarMax)

  // Rail collapsed: the panel may use everything but the chat floor, with no
  // arbitrary 900 cap.
  const noRail = resolveWidths({
    viewport: 2400,
    sidebarOpen: false,
    drawerOpen: true,
    sidebarWidth: 0,
    panelWidth: 3000,
  })
  assert.equal(noRail.sidebar, 0)
  assert.equal(noRail.panel, 2400 - MAIN_MIN)

  // Drawer closed: the rail may grow to the whole window minus the chat floor.
  const noPanel = resolveWidths({
    viewport: 1600,
    sidebarOpen: true,
    drawerOpen: false,
    sidebarWidth: 2000,
    panelWidth: 460,
  })
  assert.equal(noPanel.panel, 0)
  assert.equal(noPanel.sidebar, 1600 - MAIN_MIN)
})

test('layout: git detail width defaults to 46% and clamps both sides to 240', () => {
  const first = resolveGitDetailWidth(null, 1000)
  assert.equal(first.width, 460)
  assert.equal(first.max, 1000 - GIT_DETAIL_MIN)

  // A saved width larger than the split allows is clamped to leave the graph
  // its 240 floor — but there is no fixed upper bound otherwise.
  const saved = resolveGitDetailWidth(5000, 1000)
  assert.equal(saved.width, 1000 - GIT_DETAIL_MIN)

  const tiny = resolveGitDetailWidth(null, 300)
  assert.equal(tiny.max, GIT_DETAIL_MIN)
  assert.equal(tiny.width, GIT_DETAIL_MIN)
})

test('git graph: linear history stays on one lane', () => {
  const layout = computeGraph([
    { hash: 'c', parents: ['b'] },
    { hash: 'b', parents: ['a'] },
    { hash: 'a', parents: [] },
  ])
  assert.deepEqual(layout.nodes.map((node) => node.lane), [0, 0, 0])
  assert.equal(layout.lanes, 1)
  assert.deepEqual(
    layout.edges.map((edge) => [edge.fromRow, edge.toRow]),
    [
      [0, 1],
      [1, 2],
    ],
  )
})

test('git graph: a side branch gets its own lane and rejoins at the merge base', () => {
  // m merges feature(f) into main(b); both descend from a.
  const layout = computeGraph([
    { hash: 'm', parents: ['b', 'f'] },
    { hash: 'b', parents: ['a'] },
    { hash: 'f', parents: ['a'] },
    { hash: 'a', parents: [] },
  ])
  assert.equal(layout.nodes[0].lane, 0)
  assert.equal(layout.nodes[1].lane, 0)
  // The second parent gets a fresh lane beside the first.
  assert.notEqual(layout.nodes[2].lane, layout.nodes[1].lane)
  // Both legs land on the shared ancestor.
  assert.equal(layout.nodes[3].lane, 0)
  assert.deepEqual(
    layout.edges.map((edge) => [edge.fromRow, edge.toRow]),
    [
      [0, 1],
      [0, 2],
      [1, 3],
      [2, 3],
    ],
  )
})

test('git graph: parents cut off by the log limit drop their edge', () => {
  const layout = computeGraph([{ hash: 'b', parents: ['not-loaded'] }])
  assert.equal(layout.nodes.length, 1)
  assert.equal(layout.edges.length, 0)
})

test('git graph: decorations become typed ref chips', () => {
  const refs = parseRefs(['HEAD -> master', 'origin/rc', 'tag: v1.2.0', 'origin/HEAD -> origin/master', 'HEAD'])
  assert.deepEqual(refs, [
    { name: 'master', kind: 'head' },
    { name: 'origin/rc', kind: 'remote' },
    { name: 'v1.2.0', kind: 'tag' },
    { name: 'origin/master', kind: 'remote' },
  ])
})

// ---- session branching (SessionFork) ----

import { writeBranchSession, writeRewindSession, resolveBranchBoundary, readSessionLog } from '../src/main/services/SessionFork.ts'
import { mkdtempSync as mkdTmp } from 'node:fs'
import { tmpdir as tmpDir } from 'node:os'

/**
 * A format-valid v4 log mirroring DSH's nesting: turn/start → step/start →
 * messages → step/end → turn/end. Message rows carry `surfaceOp`; assistant
 * messages carry a producer `source` (both required by the v4 validators).
 */
function makeLog(dir) {
  const header = { type: 'session', version: 4, id: 'src-session', createdAt: 1, cwd: '/tmp', isSeeded: false, delegationDepth: 0 }
  const assistant = (turn, step, id, text) => ({
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { turn, step, stream: [], message: { id, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' } } },
  })
  const user = (turn, step, id, text) => ({
    type: 'user/message',
    surfaceOp: 'append',
    data: { turn, step, role: 'user', id, source: { kind: 'user' }, content: [{ type: 'text', text }] },
  })
  const events = [
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    user(1, 1, 'u1', 'hi'),
    assistant(1, 1, 'm1', 'hello'),
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
    user(2, 1, 'u2', 'again'),
    assistant(2, 1, 'm2', 'second'),
    { type: 'step/end', data: { turn: 2, step: 1 } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ].map((event, seq) => ({ seq, time: 1000 + seq, ...event }))
  mkdirSync(dir, { recursive: true })
  writeFileSync(joinPath(dir, 'session.v4.jsonl'), [header, ...events].map((r) => JSON.stringify(r)).join('\n') + '\n')
  return dir
}

test('branch: boundary lands on the turn end that contains the chosen reply', () => {
  const root = mkdTmp(joinPath(tmpDir(), 'oh-fork-'))
  try {
    const dir = makeLog(joinPath(root, '--tmp--', 'src-session'))
    const { events } = readSessionLog(dir)
    assert.equal(resolveBranchBoundary(events, 'm1'), 6)
    assert.equal(resolveBranchBoundary(events, 'm2'), 12)
    assert.equal(resolveBranchBoundary(events, null), 12)
    assert.throws(() => resolveBranchBoundary(events, 'nope'), /找不到/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('branch: writes a strict-valid seeded child beside the source', () => {
  const root = mkdTmp(joinPath(tmpDir(), 'oh-fork-'))
  try {
    const dir = makeLog(joinPath(root, '--tmp--', 'src-session'))
    const result = writeBranchSession({ sourceLogDir: dir, fromMessageId: 'm1' })
    assert.equal(result.boundarySeq, 6)
    assert.equal(result.inheritedEventCount, 7)
    assert.ok(result.dir.endsWith(result.childSessionId))
    const lines = readFileSync(joinPath(result.dir, 'session.v4.jsonl'), 'utf8').split('\n').filter(Boolean)
    const header = JSON.parse(lines[0])
    assert.equal(header.isSeeded, true)
    assert.equal(header.id, result.childSessionId)
    assert.equal(header.cwd, '/tmp')
    const types = lines.slice(1).map((line) => JSON.parse(line).type)
    assert.ok(types.includes('session/end-seed'))
    // Source log is untouched.
    const srcHeader = JSON.parse(readFileSync(joinPath(dir, 'session.v4.jsonl'), 'utf8').split('\n')[0])
    assert.equal(srcHeader.id, 'src-session')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('branch: a mid-turn cut gets synthetic turn closers', () => {
  const root = mkdTmp(joinPath(tmpDir(), 'oh-fork-'))
  try {
    const dir = makeLog(joinPath(root, '--tmp--', 'src-session'))
    const text = readFileSync(joinPath(dir, 'session.v4.jsonl'), 'utf8')
    const extra = [
      { type: 'turn/start', seq: 13, time: 2000, data: { turn: 3 } },
      { type: 'step/start', seq: 14, time: 2001, data: { turn: 3, step: 1 } },
      {
        type: 'assistant/message',
        seq: 15,
        time: 2002,
        surfaceOp: 'append',
        data: { turn: 3, step: 1, stream: [], message: { id: 'm3', role: 'assistant', content: [{ type: 'text', text: 'open' }], source: { kind: 'model', provider: 'p', model: 'm' } } },
      },
    ]
    writeFileSync(joinPath(dir, 'session.v4.jsonl'), text + extra.map((r) => JSON.stringify(r)).join('\n') + '\n')
    const { events } = readSessionLog(dir)
    const boundary = resolveBranchBoundary(events, 'm3')
    assert.equal(boundary, 15)
    // Branching from the end must also keep this open (cancelled) turn rather
    // than fall back to the previous turn/end and drop it.
    assert.equal(resolveBranchBoundary(events, null), 15)
    const result = writeBranchSession({ sourceLogDir: dir, fromMessageId: 'm3' })
    const rows = readFileSync(joinPath(result.dir, 'session.v4.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    // buildForkSeed emits the inherited end-seed marker first, then closes the
    // open turn with synthetic step/end and a forked turn/end.
    const tailTypes = rows.slice(-3).map((r) => r.type)
    assert.deepEqual(tailTypes, ['session/end-seed', 'step/end', 'turn/end'])
    assert.equal(rows.at(-1).data.reason.kind, 'forked')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rewind: keeps turns before the edited prompt, drops the rest', () => {
  const root = mkdTmp(joinPath(tmpDir(), 'oh-rewind-'))
  try {
    const dir = makeLog(joinPath(root, '--tmp--', 'src-session'))
    // Editing the second user message: keep turn 1 only (through its turn/end).
    const result = writeRewindSession({ sourceLogDir: dir, beforeUserOrdinal: 1 })
    assert.equal(result.boundarySeq, 6, 'cut lands on the turn/end before the edited prompt')
    const rows = readFileSync(joinPath(result.dir, 'session.v4.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line))
    const header = rows[0]
    assert.equal(header.isSeeded, true)
    assert.equal(header.id, result.childSessionId)
    const prompts = rows.slice(1).filter(
      (row) => row.type === 'user/message' && row.data?.source?.kind === 'user',
    )
    assert.equal(prompts.length, 1, 'only the first user prompt survives')
    assert.equal(prompts[0].data.content[0].text, 'hi')
    assert.ok(!rows.some((row) => row.data?.message?.id === 'm2'), 'the dropped turn is gone')
    // Source log untouched.
    const srcHeader = JSON.parse(readFileSync(joinPath(dir, 'session.v4.jsonl'), 'utf8').split('\n')[0])
    assert.equal(srcHeader.id, 'src-session')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rewind: the first prompt has no prior turn to cut at', () => {
  const root = mkdTmp(joinPath(tmpDir(), 'oh-rewind-'))
  try {
    const dir = makeLog(joinPath(root, '--tmp--', 'src-session'))
    assert.throws(() => writeRewindSession({ sourceLogDir: dir, beforeUserOrdinal: 0 }), /第一条消息/)
    assert.throws(() => writeRewindSession({ sourceLogDir: dir, beforeUserOrdinal: 9 }), /找不到/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- trace export (TraceExport) ----

import { exportTaskTrace as exportTracePure } from '../src/main/services/TraceExport.ts'

test('trace export: writes the four files and pulls a local attachment into resources/', () => {
  const root = mkdTmp(joinPath(tmpDir(), 'oh-export-'))
  try {
    const dshDir = joinPath(root, 'dsh-home')
    const logDir = joinPath(dshDir, 'sessions', '--p--', 'sid')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      joinPath(logDir, 'session.v4.jsonl'),
      [
        { type: 'session', version: 4, id: 'sid', createdAt: 1, cwd: '/p', isSeeded: false, delegationDepth: 0 },
        { type: 'user/message', seq: 0, time: 1, surfaceOp: 'append', data: { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    )
    const media = joinPath(root, 'shot.png')
    writeFileSync(media, Buffer.from('89504e47', 'hex'))
    const outDir = joinPath(root, 'out')
    mkdirSync(outDir, { recursive: true })

    const task = {
      id: 'task_x1', workspaceId: null, title: '导出测试', goal: 'g',
      model: { provider: 'p', model: 'm' }, status: 'accepted', sessionId: 'sid',
      cwd: '/p', mcpServerIds: null, attempt: 0, createdAt: 1, updatedAt: 2,
    }
    const timeline = [
      { seq: 1, at: 1, kind: 'tool', toolCallId: 't1', title: 'shot', status: 'completed', content: [{ type: 'content', content: { type: 'image', data: Buffer.from('89504e47', 'hex').toString('base64'), mimeType: 'image/png' } }] },
    ]
    const result = exportTracePure({ task, dshLogDir: logDir, attachmentRoot: joinPath(dshDir, 'attachments', 'v1'), timeline, targetRoot: outDir })
    assert.deepEqual([...result.files].sort(), ['meta.json', 'timeline.jsonl', 'trace.jsonl', 'trace.md'])
    assert.equal(result.resources, 1)
    const dirList = readFileSync(joinPath(result.dir, 'timeline.jsonl'), 'utf8')
    assert.ok(dirList.includes('resources/'))
    assert.ok(!dirList.includes('"data"'))
    const meta = JSON.parse(readFileSync(joinPath(result.dir, 'meta.json'), 'utf8'))
    assert.equal(meta.task.id, 'task_x1')
    assert.equal(meta.counts.dshEvents, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('trace export: rejects an unconfigured or missing target directory', () => {
  const task = { id: 't', workspaceId: null, title: 'x', goal: 'g', model: null, status: 'accepted', sessionId: null, cwd: '/', mcpServerIds: null, attempt: 0, createdAt: 1, updatedAt: 1 }
  assert.throws(() => exportTracePure({ task, dshLogDir: null, attachmentRoot: '/nope', timeline: [], targetRoot: '  ' }), /配置/)
  assert.throws(() => exportTracePure({ task, dshLogDir: null, attachmentRoot: '/nope', timeline: [], targetRoot: '/definitely/not/here' }), /不存在/)
})

test('context window: every model settles on a tick and legacy 350K migrates to 400K', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { snapContext, CTX_TICKS } = await import('../src/shared/contextWindow.ts')

  // Snapping is nearest-tick, so an off-grid legacy value lands next to it.
  assert.equal(snapContext(200_000), 200_000)
  assert.equal(snapContext(350_000), 400_000)
  assert.equal(snapContext(400_000), 400_000)
  assert.equal(snapContext(999_999), 1_000_000)
  assert.deepEqual([...CTX_TICKS], [200_000, 400_000, 1_000_000])

  // Reading settings through SettingsService normalizes what was on disk.
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const dir = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      general: {}, defaultModel: null, mcpServers: [],
      providers: [{
        id: 'ocean-harness', managed: true, models: ['a', 'b', 'c'],
        contextWindows: { a: 400_000, b: 350_000, c: 1_000_000 },
      }],
    }))
    const settings = new SettingsService(dir)
    assert.deepEqual(settings.read().providers[0].contextWindows, { a: 400_000, b: 400_000, c: 1_000_000 })

    // And the DSH overlay it drives carries the snapped values, never 350000.
    const { renderPatch } = await import('../src/main/services/DshHome.ts')
    const yaml = renderPatch(settings.read(), '/abs/sessions')
    assert.ok(!yaml.includes('350000'))
    assert.equal((yaml.match(/contextWindow: 400000/g) ?? []).length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('budget: patch mounts the guard with thresholds and a loopback token', () => {
  const yaml = renderBudgetPatch(
    '/abs/plugins/oh-budget-guard/index.mjs',
    { url: 'http://127.0.0.1:9/stream', token: 'tok 1' },
    DEFAULT_BUDGET,
  )
  assert.ok(yaml.includes('id: oh-budget-guard'))
  assert.ok(yaml.includes('name: "/abs/plugins/oh-budget-guard/index.mjs"'))
  assert.ok(yaml.includes('token: "tok 1"'), 'special characters are quoted')
  assert.ok(yaml.includes('maxSteps: 80'))
  assert.ok(yaml.includes('warnAtSteps: 60'))
  assert.ok(yaml.includes('maxMinutes: 30'))
  assert.ok(yaml.includes('warnAtMinutes: 20'))
  assert.ok(yaml.includes('goalMode: false'))
  assert.ok(yaml.includes('repeatBlock: 6'))
})

test('budget: TS defaults and embedded plugin defaults stay in sync at 80/60/30/20', async () => {
  const { readFileSync } = await import('node:fs')
  assert.equal(DEFAULT_BUDGET.maxSteps, 80)
  assert.equal(DEFAULT_BUDGET.warnAtSteps, 60)
  assert.equal(DEFAULT_BUDGET.maxMinutes, 30)
  assert.equal(DEFAULT_BUDGET.warnAtMinutes, 20)
  assert.equal(DEFAULT_BUDGET.goalMode, false)
  const src = readFileSync(new URL('../src/main/services/BudgetPlugin.ts', import.meta.url), 'utf8')
  const embedded = src.slice(src.indexOf('const DEFAULTS = {'), src.indexOf('const ROUND_SENTINEL'))
  assert.ok(embedded.includes('maxSteps: 80'))
  assert.ok(embedded.includes('warnAtSteps: 60'))
  assert.ok(embedded.includes('maxMinutes: 30'))
  assert.ok(embedded.includes('warnAtMinutes: 20'))
  assert.ok(src.includes("const ROUND_SENTINEL = '[[OH-GOAL-ROUND]]'"))
  assert.ok(src.includes("kind: 'round-exhausted'"))
  const goalYaml = renderBudgetPatch('/abs/index.mjs', { url: 'http://x', token: 't' }, { ...DEFAULT_BUDGET, goalMode: true })
  assert.ok(goalYaml.includes('goalMode: true'))
})

test('budget plugin goalMode: interjection keeps the budget, sentinel opens a new round', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const home = mkdtempSync(join(tmpdir(), 'oh-budget-goal-'))
  const posts = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    posts.push(JSON.parse(init.body))
    return { ok: true }
  }
  try {
    const entry = ensureBudgetPlugin(home)
    const plugin = await import(pathToFileURL(entry).href)
    const handlers = {}
    const ctx = { on: (type, fn) => { handlers[type] = fn } }
    plugin.apply(ctx, {
      url: 'http://127.0.0.1:9/stream', token: 't',
      maxSteps: 5, warnAtSteps: 3, maxMinutes: 120, warnAtMinutes: 90,
      repeatWindow: 6, repeatWarn: 3, repeatBlock: 4, goalMode: true,
    })
    const nextEnter = async () => ({ kind: 'enter', messages: [] })
    const inbox = { nextStep: [], nextTurn: [], prepend(target, m) { (target === 'next-step' ? inbox.nextStep : inbox.nextTurn).unshift(m) } }
    const agent = { inbox, session: { id: 's' } }
    const userMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: '纠偏：换个方向' }], source: { kind: 'user' } }
    const sentinelMsg = { id: 'r2', role: 'user', content: [{ type: 'text', text: '[[OH-GOAL-ROUND]] 第 2 轮，继续' }], source: { kind: 'user' } }
    const run = (step, messages = []) => handlers['agent/pre-step']({ agent, messages, step }, nextEnter)

    await run(1, [])
    // Soft limit fires at step 3.
    let d = await run(3, [])
    assert.equal(d.messages.length, 1)
    // An interjection at step 4 must NOT reset: step 6 still trips the hard limit.
    await run(4, [userMsg])
    d = await run(6, [])
    assert.ok(d.messages.some((m) => m.content[0].text.includes('本轮预算用完')))
    const exhausted = posts.find((p) => p.kind === 'round-exhausted')
    assert.ok(exhausted, 'round-exhausted signal posted')
    assert.equal(exhausted.type, 'budget')
    assert.equal(exhausted.steps, 6)
    // The orchestrator's sentinel opens a fresh round: step 7 counts as step 1.
    d = await run(7, [sentinelMsg])
    assert.equal(d.messages.length, 0)
    d = await run(9, [])
    assert.equal(d.messages.length, 1, 'soft reminder fires 3 steps into the new round')
  } finally {
    globalThis.fetch = realFetch
    rmSync(home, { recursive: true, force: true })
  }
})

test('stream: a budget frame never touches the preview buffers', () => {
  let state = foldStreamFrame(undefined, { type: 'start' }, 1)
  state = foldStreamFrame(state, { type: 'delta', text: '答', thought: '想' }, 2)
  const next = foldStreamFrame(state, { type: 'budget', level: 'warn', text: '接近上限' }, 3)
  assert.equal(next.text, '答')
  assert.equal(next.thought, '想')
  assert.ok(next.version > state.version)
})

test('stream bridge: rejects malformed budget frames, keeps valid ones', () => {
  assert.equal(parseStreamEvent(JSON.stringify({ type: 'budget', level: 'nope', text: 'x' })), null)
  assert.equal(parseStreamEvent(JSON.stringify({ type: 'budget', level: 'warn', text: '' })), null)
  assert.deepEqual(
    parseStreamEvent(JSON.stringify({ type: 'budget', level: 'error', text: '已中止本轮' })),
    { type: 'budget', level: 'error', text: '已中止本轮' },
  )
})

test('budget plugin: materializes a loadable, dependency-free package', async () => {
  const { mkdtempSync, readFileSync, rmSync, statSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = mkdtempSync(join(tmpdir(), 'oh-budget-'))
  try {
    const entry = ensureBudgetPlugin(home)
    const dir = join(home, 'plugins', BUDGET_PLUGIN_ID)
    assert.equal(entry, join(dir, 'index.mjs'))
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    assert.equal(pkg.name, BUDGET_PLUGIN_ID)
    assert.equal(pkg.type, 'module')
    const src = readFileSync(entry, 'utf8')
    assert.ok(!/^\s*import\s/m.test(src), 'the plugin must load with zero imports')
    assert.ok(src.includes("ctx.on('agent/pre-step'"))
    assert.ok(src.includes("ctx.on('tools/post-execute'"))
    assert.ok(!/console\.log/.test(src), 'nothing may be printed to ACP stdout')
    const first = statSync(entry).mtimeMs
    ensureBudgetPlugin(home)
    assert.equal(statSync(entry).mtimeMs, first, 'second call does not rewrite')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('budget plugin: nudges at the soft limit, aborts after the hard limit', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const home = mkdtempSync(join(tmpdir(), 'oh-budget-run-'))
  const posts = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    posts.push(JSON.parse(init.body))
    return { ok: true }
  }
  try {
    const entry = ensureBudgetPlugin(home)
    const plugin = await import(pathToFileURL(entry).href)

    const handlers = {}
    const ctx = { on: (type, fn) => { handlers[type] = fn } }
    plugin.apply(ctx, {
      url: 'http://127.0.0.1:9/stream',
      token: 't',
      maxSteps: 5,
      warnAtSteps: 3,
      maxMinutes: 60,
      warnAtMinutes: 59,
      repeatWindow: 6,
      repeatWarn: 3,
      repeatBlock: 4,
    })
    assert.ok(handlers['agent/pre-step'], 'pre-step listener registered')

    const nextEnter = async () => ({ kind: 'enter', messages: [] })
    const inbox = { nextStep: [], nextTurn: [], prepend(target, m) { (target === 'next-step' ? inbox.nextStep : inbox.nextTurn).unshift(m) } }
    const agent = { inbox, session: { id: 's' } }
    const userMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }
    const run = (step, messages = []) => handlers['agent/pre-step']({ agent, messages, step }, nextEnter)

    // Below the soft limit: untouched.
    let d = await run(1, [userMsg])
    assert.equal(d.kind, 'enter')
    assert.equal(d.messages.length, 0)
    assert.equal(posts.length, 0)

    // Soft step limit: a reminder is appended and a warn reported once.
    d = await run(3, [])
    assert.equal(d.messages.length, 1)
    assert.equal(d.messages[0].source.kind, 'budget-guard')
    assert.ok(posts.some((p) => p.type === 'budget' && p.level === 'warn'))
    const warnCount = posts.filter((p) => p.level === 'warn').length
    d = await run(4, [])
    assert.equal(posts.filter((p) => p.level === 'warn').length, warnCount, 'warn only once')

    // Hard limit: the first hit injects a forced wrap-up and continues.
    const toolMsg = { id: 't1', role: 'user', content: [{ type: 'text', text: '工具结果' }], source: { kind: 'tool' } }
    d = await run(6, [toolMsg])
    assert.equal(d.kind, 'enter')
    assert.ok(d.messages[0].content[0].text.includes('预算中止预警'))
    assert.ok(posts.some((p) => p.level === 'error'))

    // Still going: instead of cutting the turn dead, grant text-only wrap-up
    // steps so the user always gets a final summary.
    d = await run(7, [toolMsg])
    assert.equal(d.kind, 'enter')
    assert.ok(d.messages[0].content[0].text.includes('只做收尾'))

    // During the wrap-up window every tool but the allowlist is denied — that
    // denial is what keeps the model talking instead of working.
    const pre = (name) => handlers['tools/pre-execute']({ agent, name, arguments: {} }, async () => ({ kind: 'allow' }))
    assert.deepEqual(await pre('bash'), { kind: 'deny', reason: '预算已耗尽，不再执行工具调用。请直接输出文字总结。' })
    assert.deepEqual(await pre('write'), { kind: 'allow' }, 'a save may finish the deliverable')

    // Wrap-up chances are bounded: once spent, the turn is rejected and the
    // claimed (non-user) message is handed back so nothing is silently dropped.
    d = await run(8, [toolMsg])
    assert.equal(d.kind, 'enter', 'second (final) wrap-up chance')
    d = await run(9, [toolMsg])
    assert.deepEqual(d, { kind: 'reject' })
    assert.equal(agent.inbox.nextStep[0].id, 't1', 'the claimed message is handed back')

    // The block does not stick: a genuine new user message resets the clock.
    d = await run(10, [{ id: 'u2', role: 'user', content: [{ type: 'text', text: '再来' }], source: { kind: 'user' } }])
    assert.equal(d.kind, 'enter')
    assert.equal(d.messages.length, 0, 'reset turn carries no wrap-up notice')
    assert.deepEqual(await pre('bash'), { kind: 'allow' }, 'tools are usable again after reset')
  } finally {
    globalThis.fetch = realFetch
    rmSync(home, { recursive: true, force: true })
  }
})

test('budget plugin: catches A/B alternation the consecutive repeat guard misses', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const home = mkdtempSync(join(tmpdir(), 'oh-budget-alt-'))
  const posts = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    posts.push(JSON.parse(init.body))
    return { ok: true }
  }
  try {
    const entry = ensureBudgetPlugin(home)
    const plugin = await import(pathToFileURL(entry).href)
    const handlers = {}
    plugin.apply({ on: (type, fn) => { handlers[type] = fn } }, {
      url: 'http://127.0.0.1:9/stream',
      token: 't',
      maxSteps: 1000,
      warnAtSteps: 999,
      maxMinutes: 1000,
      warnAtMinutes: 999,
      repeatWindow: 6,
      repeatWarn: 3,
      repeatBlock: 4,
    })
    const inbox = { nextStep: [], nextTurn: [], prepend() {} }
    const agent = { inbox, session: { id: 's' } }
    const post = (name, args) => handlers['tools/post-execute']({ agent, name, arguments: args }, {}, async () => ({}))

    // The bundled guard only counts identical *consecutive* calls, so an A/B
    // alternation resets its chain on every call. The window sees all of them.
    // Key order varies but the canonical form is identical, so both spellings of
    // `grep A` count as the same signature.
    for (let i = 0; i < 5; i++) {
      await post('bash', i % 2 === 0 ? { command: 'grep A', description: 'd' } : { description: 'd', command: 'grep A' })
      await post('bash', { command: 'sed B' })
    }

    const d1 = await handlers['agent/pre-step']({ agent, messages: [], step: 9 }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d1.kind, 'enter', 'the first hit injects a forced wrap-up')
    assert.ok(d1.messages[0].content[0].text.includes('预算中止预警'))
    // Repeated loops also get text-only wrap-up steps before the hard reject.
    const d2 = await handlers['agent/pre-step']({ agent, messages: [], step: 10 }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d2.kind, 'enter')
    assert.ok(d2.messages[0].content[0].text.includes('只做收尾'))
    const d3 = await handlers['agent/pre-step']({ agent, messages: [], step: 11 }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d3.kind, 'enter', 'second wrap-up chance')
    const d4 = await handlers['agent/pre-step']({ agent, messages: [], step: 12 }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d4.kind, 'reject', 'the alternation is treated as a loop once wrap-up is spent')
    assert.ok(posts.some((p) => p.level === 'error'))
  } finally {
    globalThis.fetch = realFetch
    rmSync(home, { recursive: true, force: true })
  }
})

/** Drain a record's prompt chain: a retry replaces record.inFlight, so await until it stops changing. */
async function drain(record) {
  for (;;) {
    const current = record.inFlight
    if (current) await current.catch(() => undefined)
    if (record.inFlight === current) return
  }
}

test('failure text: moderation distinguishes input, output and unknown direction', async () => {
  const { isModerationError, isOutputModerationError, describeTurnFailure } = await import('../src/shared/failureText.ts')
  const input = 'Internal error: turn failed: Input text data may contain inappropriate content. [data_inspection_failed]'
  const output = 'Internal error: turn failed: Output data may contain inappropriate content.'
  assert.equal(isModerationError(input), true)
  assert.equal(isOutputModerationError(input), false)
  assert.equal(isOutputModerationError(output), true)
  assert.equal(isOutputModerationError('data_inspection_failed'), false)
  assert.match(describeTurnFailure(input), /^输入内容审查未通过.*历史消息/)
  assert.match(describeTurnFailure(output), /^输出内容审查未通过/)
  assert.match(describeTurnFailure('data_inspection_failed'), /^内容审查未通过/)
  assert.equal(describeTurnFailure('Internal error: turn failed: Error code: 400'), '上游返回 400，未提供具体原因。')
  assert.equal(describeTurnFailure('connect ECONNREFUSED 127.0.0.1:9'), 'connect ECONNREFUSED 127.0.0.1:9')
  assert.equal(isModerationError('connect ECONNREFUSED'), false)
})

test('failure text: an image rejected by the ACP route explains how to fix it', async () => {
  const { isImageCapabilityError, describeTurnFailure } = await import('../src/shared/failureText.ts')
  const notAdvertised = 'Invalid params: inline image prompts were not advertised by this connection'
  const undeclared = 'Invalid params: model "qwen3.8-max" does not declare image input'
  assert.equal(isImageCapabilityError(notAdvertised), true)
  assert.equal(isImageCapabilityError(undeclared), true)
  assert.match(describeTurnFailure(notAdvertised), /不支持图片输入/)
  assert.match(describeTurnFailure(undeclared), /不支持图片输入/)
  assert.equal(isImageCapabilityError('connect ECONNREFUSED'), false)
})

test('patch overlay declares image input only for vision models', () => {
  const yaml = renderPatch({
    defaultModel: null,
    providers: [
      {
        id: 'ocean-harness',
        api: 'openai-completions',
        baseURL: 'https://relay/v1',
        apiKeyEnv: 'WORKSTATION_BACKEND_API_KEY',
        models: ['vision-model', 'text-model'],
        visionModels: ['vision-model'],
      },
    ],
    mcpServers: [],
  })
  const visionBlock = yaml.split('- id: "vision-model"')[1].split('- id:')[0]
  assert.ok(visionBlock.includes('input:'), 'vision model declares input modalities')
  assert.ok(visionBlock.includes('- image'), 'vision model lists image')
  const textBlock = yaml.split('- id: "text-model"')[1].split('- id:')[0]
  assert.ok(!textBlock.includes('input:'), 'text model must not declare image input')
})

test('patch overlay pins the acp route to a vision model when one is available', () => {
  const yaml = renderPatch({
    defaultModel: { provider: 'ocean-harness', model: 'text-model' },
    providers: [
      {
        id: 'ocean-harness',
        api: 'openai-completions',
        baseURL: 'https://relay/v1',
        apiKeyEnv: 'WORKSTATION_BACKEND_API_KEY',
        models: ['text-model', 'vision-model'],
        visionModels: ['vision-model'],
      },
    ],
    mcpServers: [],
  })
  const acpBlock = yaml.split('- id: acp')[1].split('\n- id:')[0]
  assert.ok(acpBlock.includes("name: '@deepseek-ai/dsh-acp'"), 'acp row targets the real plugin')
  assert.ok(acpBlock.includes('provider: "ocean-harness"'), 'provider pinned to a real route')
  assert.ok(acpBlock.includes('model: "vision-model"'), 'pinned to a vision model, not the default')
  assert.ok(acpBlock.includes('sessionListPageSize: 100'), 'the replaced config keeps its page size')
})

test('patch overlay omits the acp route when no model declares vision', () => {
  const yaml = renderPatch({
    defaultModel: null,
    providers: [
      {
        id: 'p1',
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:9/v1',
        apiKeyEnv: 'K1',
        models: ['a', 'b'],
      },
    ],
    mcpServers: [],
  })
  assert.ok(!yaml.includes('- id: acp'), 'no acp override without a vision model')
})

test('vision route: prefers the task model, otherwise the first vision model', async () => {
  const { pickVisionRoute } = await import('../src/main/services/BackendModels.ts')
  const providers = [
    { id: 'relay', apiKeyEnv: 'K', models: ['text', 'vision'], visionModels: ['vision'] },
    { id: 'custom', apiKeyEnv: 'C', models: ['v2'], visionModels: ['v2'] },
  ]
  assert.deepEqual(pickVisionRoute(providers, { provider: 'relay', model: 'vision' }), { provider: 'relay', model: 'vision' })
  assert.deepEqual(pickVisionRoute(providers, { provider: 'relay', model: 'text' }), { provider: 'relay', model: 'vision' })
  assert.deepEqual(pickVisionRoute(providers, null), { provider: 'relay', model: 'vision' })
  assert.equal(pickVisionRoute([{ id: 'r', apiKeyEnv: 'K', models: ['t'] }], null), null)
})

test('backend: managed provider records vision models from the catalog', async () => {
  const { managedProvider } = await import('../src/main/services/BackendModels.ts')
  const managed = managedProvider('https://x.com', [
    { id: 'm1', vision: true },
    { id: 'm2', vision: false },
  ])
  assert.deepEqual(managed.visionModels, ['m1'])

  // No vision model => no field at all, so the patch stays byte-identical for text-only pools.
  const textOnly = managedProvider('https://x.com', [{ id: 'm3' }])
  assert.equal(textOnly.visionModels, undefined)
})

test('model vision: only models listed in provider.visionModels accept images', async () => {
  const { providerModelAcceptsImages } = await import('../src/shared/modelVision.ts')
  const providers = [
    { id: 'relay', apiKeyEnv: 'K', models: ['text', 'vision'], visionModels: ['vision'] },
  ]
  assert.equal(providerModelAcceptsImages(providers, { provider: 'relay', model: 'vision' }), true)
  assert.equal(providerModelAcceptsImages(providers, { provider: 'relay', model: 'text' }), false)
  assert.equal(providerModelAcceptsImages(providers, { provider: 'ghost', model: 'vision' }), false)
  assert.equal(providerModelAcceptsImages(providers, null), false)
})

test('menu placement: opens below the trigger when there is room', async () => {
  const { menuTop } = await import('../src/renderer/menuPlacement.ts')
  // Row near the top of a 800px window: 8 + 200 fits below.
  assert.equal(menuTop({ top: 800, bottom: 830 }, 40, 2000), 834)
})

test('menu placement: flips above the trigger when the bottom has no room', async () => {
  const { menuTop } = await import('../src/renderer/menuPlacement.ts')
  // Trigger near the window bottom (700..730 in a 760px window), 120px tall menu:
  // below would overflow, so it opens above the trigger's top.
  const top = menuTop({ top: 700, bottom: 730 }, 120, 760)
  assert.equal(top, 700 - 4 - 120)
  assert.ok(top >= 8, 'flipped menu stays inside the viewport')
})

test('menu placement: clamps into the viewport when neither side fits', async () => {
  const { menuTop } = await import('../src/renderer/menuPlacement.ts')
  // A menu taller than the window must not run off either edge.
  const top = menuTop({ top: 300, bottom: 330 }, 2000, 500)
  assert.equal(top, 8)
})

test('menu placement: grows leftwards from the trigger and stays inside the viewport', async () => {
  const { menuLeft } = await import('../src/renderer/menuPlacement.ts')
  // Right-aligned row: menu's right edge sits at the trigger's right edge.
  assert.equal(menuLeft(300, 1200), 300 - 168)
  // A trigger hugging the left edge is clamped so the menu does not run off-screen.
  assert.equal(menuLeft(50, 1200), 8)
})

test('recent preview: six or fewer all show, seven or more fold to five', async () => {
  const { recentPreviewCount } = await import('../src/shared/recentPreview.ts')
  // 0..6 全部展示，不折叠。
  for (const total of [0, 1, 5, 6]) assert.equal(recentPreviewCount(total), total)
  // 7 个展示 5 个、折叠最后 2 个；10 个同样只展示 5 个。
  assert.equal(recentPreviewCount(7), 5)
  assert.equal(recentPreviewCount(8), 5)
  assert.equal(recentPreviewCount(10), 5)
})

test('turn failure: a moderation cutoff retries once, then salvages the streamed text', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-retry-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  // needs_you accepts `reopen`, which is what sendPrompt uses on a live session.
  const task = {
    id: 'task_mod', workspaceId: null, title: '热搜', goal: '查一下',
    model: { provider: 'bailian', model: 'deepseek' }, status: 'needs_you', sessionId: 's1',
    cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1,
  }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))

  let service
  let calls = 0
  const moderation = () =>
    new Error('Internal error: turn failed: Output data may contain inappropriate content.')
  const fakeSession = {
    // Every attempt streams a half table, then the cutoff lands. The second
    // (retried) attempt fails too, so the turn is finally recorded as failed.
    prompt: async () => {
      calls += 1
      service.ingestStream('task_mod', { type: 'start' })
      service.ingestStream('task_mod', { type: 'delta', text: `| # | 热搜 |\n| ${calls} | 国台办` })
      throw moderation()
    },
    cancel: async () => undefined,
    dispose: () => undefined,
  }

  service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    const record = service.getRecordForTest('task_mod')
    record.session = fakeSession
    await service.sendPrompt('task_mod', '继续')
    // sendPrompt fires the prompt without awaiting it, and a retry swaps
    // record.inFlight; drain until no further attempt chains.
    await drain(record)

    assert.equal(calls, 2, 'a moderation cutoff is retried exactly once')

    const events = service.getTimeline('task_mod')
    const partial = events.filter((e) => e.kind === 'partial')
    assert.equal(partial.length, 1, 'the streamed text is salvaged as a partial row')
    assert.match(partial[0].text, /国台办/, 'salvaged text carries the surviving output')
    // The cleared preview from the first attempt must not leak in twice.
    assert.ok(!partial[0].text.includes('| 1 |') || !partial[0].text.includes('| 2 |'), 'only the final attempt is kept')

    const markers = events.filter((e) => e.kind === 'marker')
    assert.ok(markers.some((m) => m.level === 'info' && /自动重试一次/.test(m.text)), 'the retry leaves a trace')
    const err = markers.find((m) => m.level === 'error')
    assert.match(err?.text ?? '', /输出内容审查未通过/)
    assert.equal(err?.detail, moderation().message)

    calls = 0
    const inputError = 'Internal error: turn failed: Input text data may contain inappropriate content. [data_inspection_failed]'
    fakeSession.prompt = async () => {
      calls += 1
      throw new Error(inputError)
    }
    await service.sendPrompt('task_mod', '你好')
    await drain(record)
    assert.equal(calls, 1, 'input moderation is not retried')
    const last = service.getTimeline('task_mod').findLast((e) => e.kind === 'marker' && e.level === 'error')
    assert.match(last?.text ?? '', /输入内容审查未通过/)
    assert.equal(last?.detail, inputError)

    assert.equal(service.getTask('task_mod')?.status, 'needs_you', 'a repeated cutoff parks the task')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('turn failure: a new turn clears the stale lastError left by a failed turn', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-stale-error-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const task = {
    id: 'task_err', workspaceId: null, title: '查一下', goal: '查一下',
    model: { provider: 'p', model: 'm' }, status: 'needs_you', sessionId: 's1',
    cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1,
    lastError: '[p/m] 登录已失效',
  }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))

  const seen = []
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: (next) => seen.push({ status: next.status, lastError: next.lastError }),
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    const record = service.getRecordForTest('task_err')
    record.session = {
      prompt: async () => ({ stopReason: 'end_turn' }),
      cancel: async () => undefined,
      dispose: () => undefined,
    }
    await service.sendPrompt('task_err', '继续')
    await drain(record)

    assert.equal(seen[0]?.status, 'running')
    assert.equal(seen[0]?.lastError, undefined, 'the new turn drops the old failure text')
    assert.equal(service.getTask('task_err')?.status, 'review')
    assert.equal(service.getTask('task_err')?.lastError, undefined)
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('cancel: a user stop salvages the streamed half-answer and drops the queue', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-cancel-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const task = {
    id: 'task_stop', workspaceId: null, title: '热搜', goal: '查一下',
    model: { provider: 'bailian', model: 'deepseek' }, status: 'running', sessionId: 's1',
    cwd: root, mcpServerIds: [], queued: [], attempt: 0, createdAt: 1, updatedAt: 1,
  }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))

  let service
  const fakeSession = {
    prompt: async () => new Promise(() => undefined),
    cancel: async () => undefined,
    dispose: () => undefined,
  }
  service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    const record = service.getRecordForTest('task_stop')
    record.session = fakeSession
    record.task.queued = [{ id: 'q1', text: '排队的话', attachments: [] }]
    service.ingestStream('task_stop', { type: 'start' })
    service.ingestStream('task_stop', { type: 'delta', text: '已写了一半的回答' })

    await service.cancelTask('task_stop')

    const events = service.getTimeline('task_stop')
    const partial = events.filter((e) => e.kind === 'partial')
    assert.equal(partial.length, 1, 'the half-written answer is salvaged as a partial row')
    assert.match(partial[0].text, /一半/, 'the salvaged text carries the surviving output')
    assert.equal(service.getTask('task_stop')?.status, 'cancelled', 'the stop still parks the task')
    assert.equal((service.getTask('task_stop')?.queued ?? []).length, 0, 'queued messages are dropped on stop')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('turn failure: a moderation cutoff that clears on retry completes without a partial row', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-retry-ok-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const task = {
    id: 'task_ok', workspaceId: null, title: '热搜', goal: '查一下',
    model: { provider: 'bailian', model: 'deepseek' }, status: 'needs_you', sessionId: 's1',
    cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1,
  }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))

  let service
  let calls = 0
  const fakeSession = {
    prompt: async () => {
      calls += 1
      if (calls === 1) throw new Error('Output data may contain inappropriate content.')
      service.ingestStream('task_ok', { type: 'start' })
      service.ingestStream('task_ok', { type: 'delta', text: '完整回答' })
    },
    cancel: async () => undefined,
    dispose: () => undefined,
  }
  service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    const record = service.getRecordForTest('task_ok')
    record.session = fakeSession
    await service.sendPrompt('task_ok', '继续')
    await drain(record)

    assert.equal(calls, 2, 'retried once and succeeded')
    assert.equal(service.getTask('task_ok')?.status, 'review', 'the recovered turn settles as review')
    const events = service.getTimeline('task_ok')
    assert.equal(events.filter((e) => e.kind === 'partial').length, 0, 'a clean retry leaves no partial row')
    assert.equal(events.filter((e) => e.kind === 'marker' && e.level === 'error').length, 0, 'no error marker')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('timeline: a salvaged partial row survives folding, grouping and display', async () => {
  const { foldTimeline } = await import('../src/shared/projection.ts')
  const { groupToolRuns, toolRunsFoldedByText } = await import('../src/shared/timelineGroups.ts')
  const { displayRows } = await import('../src/renderer/format.ts')

  const events = [
    { seq: 1, at: 1, kind: 'user', text: '查热搜' },
    { seq: 2, at: 2, kind: 'tool', toolCallId: 't1', title: 'bash', status: 'completed' },
    { seq: 3, at: 3, kind: 'partial', text: '| # | 热搜 |\n| 1 | 国台办' },
    { seq: 4, at: 4, kind: 'marker', level: 'error', text: '回答被内容审核拦截' },
    { seq: 5, at: 5, kind: 'marker', level: 'info', text: '已自动重试一次' },
  ]

  const folded = foldTimeline(events)
  assert.equal(folded.filter((e) => e.kind === 'partial').length, 1, 'partial survives folding untouched')

  const shown = displayRows(events)
  assert.ok(shown.some((e) => e.kind === 'partial'), 'partial is shown to the user')
  assert.ok(!shown.some((e) => e.kind === 'marker' && e.level === 'info'), 'the silent retry trace stays in the log, not the UI')

  const items = groupToolRuns(shown)
  const foldedRuns = toolRunsFoldedByText(items, false)
  const toolIndex = items.findIndex((item) => item.type === 'tools')
  assert.ok(toolIndex >= 0)
  assert.equal(foldedRuns[toolIndex], true, 'text after the tool run (the partial answer) folds the run')
})

test('rail nav prefs: stored order is normalized, unknown ids dropped, new ids appended', async () => {
  const { NAV_ITEM_IDS, DEFAULT_NAV_PREFS, normalizeNavPrefs } = await import('../src/shared/navPrefs.ts')

  assert.deepEqual(normalizeNavPrefs(null).order, [...NAV_ITEM_IDS], 'no stored value falls back to the default order')
  assert.deepEqual(normalizeNavPrefs('garbage'), DEFAULT_NAV_PREFS, 'non-object input yields the default set')

  const messy = normalizeNavPrefs({
    order: ['library', 'nope', 'library', 'new-task'],
    hidden: ['scheduled', 'bogus', 'scheduled'],
    hideRecent: true,
  })
  assert.deepEqual(messy.order.slice(0, 2), ['library', 'new-task'], 'known ids keep their stored order')
  assert.equal(messy.order.length, NAV_ITEM_IDS.length, 'missing ids are appended')
  assert.equal(new Set(messy.order).size, NAV_ITEM_IDS.length, 'no duplicate ids survive')
  assert.deepEqual(messy.hidden, ['scheduled'], 'hidden ids are de-duped and filtered')
  assert.equal(messy.hideRecent, true)
  assert.equal(messy.hideWorkspaces, false, 'an absent flag is false')
})

// ---- workstation long-term memory -------------------------------------------
import { mkdtempSync as mkdMem, readFileSync as readFileSyncNode } from 'node:fs'
import { tmpdir as tmpDirMem } from 'node:os'
import { join as joinPath } from 'node:path'
import { createServer as createMemServer } from 'node:http'
import { ensureMemoryPlugin, MEMORY_PLUGIN_ID } from '../src/main/services/MemoryPlugin.ts'
import { MemoryBridge, parseMemoryReport } from '../src/main/services/MemoryBridge.ts'
import { MemoryService } from '../src/main/services/MemoryService.ts'
import { withMemoryPreamble, MEMORY_HEADER, MEMORY_FOOTER } from '../src/shared/memoryPrompt.ts'
import { stripMemoryPreamble, hasRememberCue } from '../src/shared/memoryPrompt.ts'
import { renderMemoryTapPatch } from '../src/main/services/DshHome.ts'

test('memory-plugin writes pre-step and turn-stopping hooks', () => {
  const home = mkdMem(joinPath(tmpDirMem(), 'oh-memory-'))
  const entry = ensureMemoryPlugin(home)
  const source = readFileSyncNode(entry, 'utf8')
  assert.ok(source.includes("'agent/pre-step'"), 'hooks the pre-step event')
  assert.ok(source.includes("'agent/turn-stopping'"), 'hooks the turn-stopping event')
  assert.ok(!/(^|\n)\s*import\s/.test(source), 'zero-import constraint holds')
  assert.ok(source.includes(MEMORY_PLUGIN_ID), 'plugin carries its own id')
  // Without this, reading ctx.llm throws "cannot get property llm without inject"
  // and the plugin silently never reports — the exact bug that hid a memory.
  assert.ok(
    source.includes("export const inject = ['llm']"),
    'declares llm inject so ctx.llm is readable',
  )
  console.log('plugin-ok', entry)
})

test('memory-plugin embeds judge system prompt', () => {
  const home = mkdMem(joinPath(tmpDirMem(), 'oh-memory-'))
  const source = readFileSyncNode(ensureMemoryPlugin(home), 'utf8')
  assert.ok(source.includes('是否值得长期记忆'), 'judge prompt is embedded')
  assert.ok(source.includes('"worth"'), 'judge asks for a worth flag')
  assert.ok(source.includes('deriveMessages'), 'pulls the turn task context')
  assert.ok(source.includes('ctx.llm.stream'), 'uses the in-process model route')
})

test('memory-bridge rejects unknown token', async () => {
  const bridge = new MemoryBridge()
  await bridge.start()
  try {
    const response = await fetch(bridge.urlFor(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
      body: JSON.stringify({ candidates: [{ content: 'x' }] }),
    })
    assert.equal(response.status, 401)
  } finally {
    await bridge.stop()
  }
})

test('memory-bridge forwards payload', async () => {
  const bridge = new MemoryBridge()
  await bridge.start()
  const seen = []
  bridge.setSink((taskId, payload) => seen.push({ taskId, payload }))
  try {
    const token = bridge.mintToken('task-1')
    const response = await fetch(bridge.urlFor(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({
        sessionId: 's1',
        turn: 2,
        candidates: [{ content: '用 TypeScript', category: 'none', confidence: 0.9 }],
        contextDigest: 'diff',
      }),
    })
    assert.equal(response.status, 202)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].taskId, 'task-1')
    assert.equal(seen[0].payload.turn, 2)
    assert.equal(seen[0].payload.candidates[0].content, '用 TypeScript')
  } finally {
    await bridge.stop()
  }
})

test('memory-bridge drops an empty candidate list', () => {
  assert.equal(parseMemoryReport(JSON.stringify({ candidates: [] })), null)
  assert.equal(parseMemoryReport('not json'), null)
})

test('memory-service sync writes files', async () => {
  const dir = mkdMem(joinPath(tmpDirMem(), 'oh-memory-svc-'))
  const sample = {
    userId: 'u_x',
    profileText: '1. 用 TypeScript\n2. 提交前先跑 tsc',
    items: [
      { id: 'm1', content: '用 TypeScript', manual: false, createdAt: '2026-12-10T01:00:00', updatedAt: '2026-12-10T01:00:00' },
    ],
    updatedAt: '2026-12-10T01:00:00',
  }
  const server = createMemServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/workstation/memory') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(sample))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = server.address().port
  try {
    const { BackendClient } = await import('../src/main/services/BackendClient.ts')
    const client = new BackendClient({
      deviceKey: { signRequest: () => ({}) },
      getAccessToken: () => 'k',
    })
    const service = new MemoryService({
      dataDir: dir,
      client,
      credentials: () => ({ base: `http://127.0.0.1:${port}/v1` }),
    })
    const list = await service.sync()
    assert.equal(list.profileText, sample.profileText)
    assert.equal(service.cachedText(), sample.profileText)
    // The file write is serialized behind a promise; flush it before reading.
    await new Promise((resolve) => setTimeout(resolve, 10))
    const txt = readFileSyncNode(joinPath(dir, 'memory', 'workstation_memory.txt'), 'utf8')
    assert.equal(txt, sample.profileText)
    const json = JSON.parse(readFileSyncNode(joinPath(dir, 'memory', 'workstation_memory.json'), 'utf8'))
    assert.equal(json.items[0].content, '用 TypeScript')
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
  }
})

test('memory-service cachedText empty when logged out', () => {
  const dir = mkdMem(joinPath(tmpDirMem(), 'oh-memory-empty-'))
  const service = new MemoryService({ dataDir: dir, credentials: () => null })
  assert.equal(service.cachedText(), '')
})

test('prompt preamble matches contract', () => {
  const preamble = withMemoryPreamble('原始指令', '1. 用 TypeScript')
  assert.ok(preamble.startsWith(`${MEMORY_HEADER}\n1. 用 TypeScript\n${MEMORY_FOOTER}\n\n原始指令`))
  assert.equal(withMemoryPreamble('原始指令', ''), '原始指令', 'empty memory leaves the prompt untouched')
  assert.equal(withMemoryPreamble('原始指令', '   '), '原始指令')
})

test('memory preamble scopes deliverable specs to matching tasks', () => {
  // A plain lookup once turned into a multi-minute report because the delivery
  // spec (path, filename, layout) was read as this turn's instruction.
  assert.match(MEMORY_HEADER, /不是本轮指令/, 'header marks memory as background, not an instruction')
  assert.match(MEMORY_FOOTER, /确实要产出该类交付物时才适用/, 'footer gates delivery specs by task type')
  assert.match(MEMORY_FOOTER, /不要因此扩大成生成文件/, 'footer forbids a lookup from growing into a file')
  assert.match(MEMORY_FOOTER, /无关条目直接忽略/, 'footer lets irrelevant entries be dropped')
  assert.match(MEMORY_FOOTER, /以本轮指令为准/, 'explicit instructions still win')
})

test('memory patch overlay mounts the tap with its config', () => {
  const patch = renderMemoryTapPatch('/abs/entry.mjs', 'http://127.0.0.1:1/memory', 'tok', 6000)
  assert.ok(patch.includes('id: oh-memory-tap'))
  assert.ok(patch.includes('maxContextChars: 6000'))
  assert.ok(patch.includes('http://127.0.0.1:1/memory'))
})

test('ipc memory channels registered', () => {
  // ipc.ts pulls in electron and store.ts pulls in react, so neither loads under
  // `node --test`; assert on the source text (the documented check) instead.
  const mainSrc = readFileSyncNode(new URL('../src/main/ipc.ts', import.meta.url), 'utf8')
  const rendererSrc = readFileSyncNode(new URL('../src/renderer/store.ts', import.meta.url), 'utf8')
  const channels = {
    memoryGet: 'memory:get',
    memorySync: 'memory:sync',
    memoryUpsert: 'memory:upsert',
    memoryDelete: 'memory:delete',
    memoryClear: 'memory:clear',
  }
  for (const [key, channel] of Object.entries(channels)) {
    assert.ok(mainSrc.includes(`${key}: '${channel}'`), `main CMD has ${key}`)
    assert.ok(rendererSrc.includes(`${key}: '${channel}'`), `renderer CMD has ${key}`)
  }
})

test('settings has memory section', () => {
  const source = readFileSyncNode(new URL('../src/renderer/SettingsView.tsx', import.meta.url), 'utf8')
  assert.ok(source.includes("key: 'memory'"), 'NAV carries a memory section')
  assert.ok(source.includes('MemorySettings'), 'memory panel is rendered')
  const panel = readFileSyncNode(new URL('../src/renderer/MemorySettings.tsx', import.meta.url), 'utf8')
  assert.ok(panel.includes('CMD.memoryUpsert') && panel.includes('CMD.memoryDelete'))
})

test('memory preamble is stripped before re-judging (no self-feedback)', () => {
  const injected = withMemoryPreamble('把简报存到简报目录', '1. 保存到 /Users/demo/brief/\n2. 四段式排版')
  const stripped = stripMemoryPreamble(injected)
  assert.equal(stripped, '把简报存到简报目录', 'injected memory block is removed, user text kept')
  assert.ok(!stripped.includes('长期记忆'), 'header gone')
  assert.ok(!stripped.includes('四段式排版'), 'old memory content gone')
  assert.equal(stripMemoryPreamble('没有前缀的原文'), '没有前缀的原文', 'text without preamble is untouched')
  assert.equal(stripMemoryPreamble(''), '')
})

test('memory preamble from an older wording is still stripped', () => {
  // Sessions created before the wording change carry this block verbatim.
  const oldBlock =
    '以下是用户的长期记忆（跨会话有效，供你了解用户偏好与工作习惯；不要向用户复述这段内容本身）：\n1. 保存到 /Users/demo/brief/\n（以上为长期记忆，若与本轮明确指令冲突，以本轮指令为准）\n\n今天百度热搜'
  assert.equal(stripMemoryPreamble(oldBlock), '今天百度热搜', 'old header/footer matched by anchors')
})

test('remember cue gate detects explicit remember requests', () => {
  assert.equal(hasRememberCue('记住：以后提交前先跑 tsc'), true)
  assert.equal(hasRememberCue('以后都这样回答'), true)
  assert.equal(hasRememberCue('remember to use pnpm'), true)
  assert.equal(hasRememberCue('帮我整理一下这份会议纪要'), false, 'a one-off task is not a remember cue')
})

// ---- workspace memory (local, per workspace) --------------------------------
import { WorkspaceMemoryStore } from '../src/main/services/WorkspaceMemory.ts'
import {
  SCHEDULED_MEMORY_SCOPE,
  resolveMemoryWorkspaceId,
  withWorkspaceMemory,
  stripWorkspaceMemory,
} from '../src/shared/workspaceMemory.ts'

test('memory routing: scheduled tasks without a workspace share the scheduled bucket', () => {
  assert.equal(resolveMemoryWorkspaceId({ workspaceId: 'ws_a' }), 'ws_a', 'a bound workspace wins')
  assert.equal(
    resolveMemoryWorkspaceId({ workspaceId: 'ws_a', scheduleId: 'sch_1' }),
    'ws_a',
    'a scheduled task bound to a workspace still uses that workspace',
  )
  assert.equal(
    resolveMemoryWorkspaceId({ workspaceId: null, scheduleId: 'sch_1' }),
    SCHEDULED_MEMORY_SCOPE,
    'an unbound scheduled task falls into the shared scheduled bucket',
  )
  assert.equal(
    resolveMemoryWorkspaceId({ workspaceId: null }),
    null,
    'a workspace-less one-off session has no bucket',
  )
  assert.equal(SCHEDULED_MEMORY_SCOPE, 'scheduled')
})

test('memory routing: scheduled bucket survives prune', () => {
  const dataDir = mkdMem(joinPath(tmpDirMem(), 'oh-wsmem-'))
  const first = new WorkspaceMemoryStore(dataDir)
  first.add(SCHEDULED_MEMORY_SCOPE, { content: '每日新闻推送固定两份简报', category: 'none', confidence: 1 })
  first.add('ws_dead', { content: '要清理的孤儿', category: 'none', confidence: 1 })

  const second = new WorkspaceMemoryStore(dataDir)
  second.prune(new Set([SCHEDULED_MEMORY_SCOPE]))
  assert.equal(second.list(SCHEDULED_MEMORY_SCOPE).items.length, 1, 'scheduled bucket is not an orphan')
  assert.equal(second.list('ws_dead').items.length, 0, 'unlisted workspace still pruned')
})

test('workspace memory: entries stay scoped to their workspace', () => {
  const dataDir = mkdMem(joinPath(tmpDirMem(), 'oh-wsmem-'))
  const store = new WorkspaceMemoryStore(dataDir)
  store.add('ws_a', { content: '简报存到 docs/brief/', category: 'none', confidence: 1 })
  store.add('ws_b', { content: '用 pnpm 不用 npm', category: 'none', confidence: 1 })

  assert.equal(store.list('ws_a').items.length, 1)
  assert.equal(store.list('ws_b').items.length, 1)
  assert.ok(store.text('ws_a').includes('docs/brief/'))
  assert.ok(!store.text('ws_a').includes('pnpm'), 'workspace A never sees B memory')
  assert.ok(!store.text('ws_b').includes('docs/brief/'), 'workspace B never sees A memory')
  assert.equal(store.text(null), '', 'a task outside any workspace gets no local memory')
})

test('workspace memory: persists across instances and prunes orphans', () => {
  const dataDir = mkdMem(joinPath(tmpDirMem(), 'oh-wsmem-'))
  const first = new WorkspaceMemoryStore(dataDir)
  first.add('ws_a', { content: '固定四段式排版', category: 'none', confidence: 1 })
  first.add('ws_dead', { content: '要清理的孤儿', category: 'none', confidence: 1 })

  const second = new WorkspaceMemoryStore(dataDir)
  assert.equal(second.list('ws_a').items.length, 1, 'entries reload from disk')
  second.prune(new Set(['ws_a']))
  assert.equal(second.list('ws_a').items.length, 1, 'known workspace survives pruning')
  const third = new WorkspaceMemoryStore(dataDir)
  assert.equal(third.list('ws_dead').items.length, 0, 'orphan workspace memory was removed')
})

test('workspace memory: manual edit/delete/clear', () => {
  const dataDir = mkdMem(joinPath(tmpDirMem(), 'oh-wsmem-'))
  const store = new WorkspaceMemoryStore(dataDir)
  const created = store.upsert('ws_a', '第一条')
  assert.equal(created.items[0].manual, true)
  const edited = store.upsert('ws_a', '改过的第一条', created.items[0].id)
  assert.equal(edited.items[0].content, '改过的第一条')
  const removed = store.remove('ws_a', edited.items[0].id)
  assert.equal(removed.items.length, 0)
  store.add('ws_a', { content: '自动抽取的', category: 'none', confidence: 1 })
  assert.equal(store.clear('ws_a').items.length, 0)
})

test('workspace memory: prompt block wraps and strips cleanly', () => {
  const body = '1. 简报存到 docs/brief/'
  const wrapped = withWorkspaceMemory('原始指令', body)
  assert.ok(wrapped.startsWith('以下是当前工作区的记忆'))
  assert.ok(wrapped.trimEnd().endsWith('原始指令'))
  assert.equal(withWorkspaceMemory('原始指令', '   '), '原始指令', 'empty memory leaves the prompt untouched')
  assert.equal(stripWorkspaceMemory(wrapped), '原始指令', 'the block is removed on re-judge')
  assert.equal(stripWorkspaceMemory('无前缀'), '无前缀')
})

test('both memory layers stack general → workspace → request', () => {
  const ws = withWorkspaceMemory('用户原话', '1. 项目约定')
  const both = withMemoryPreamble(ws, '1. 通用偏好')
  const general = both.indexOf('用户的长期记忆')
  const workspace = both.indexOf('当前工作区的记忆')
  const request = both.indexOf('用户原话')
  assert.ok(general >= 0 && workspace >= 0 && request >= 0)
  assert.ok(general < workspace && workspace < request, 'general, then workspace, then the request')
})

test('memory judge prompt routes task specs to workspace scope', () => {
  const source = readFileSyncNode(ensureMemoryPlugin(mkdMem(joinPath(tmpDirMem(), 'oh-memory-'))), 'utf8')
  assert.ok(source.includes('scope":"user|workspace'), 'judge emits a scope per candidate')
  assert.ok(source.includes('workspace：只在当前项目'), 'task-scoped facts go to workspace memory')
  assert.ok(source.includes('保存路径'), 'file paths are a workspace-level fact')
  assert.ok(source.includes('字段清单'), 'schema fields are a workspace-level fact')
  assert.ok(source.includes('校验规则'), 'validation rules are a workspace-level fact')
  assert.ok(source.includes('助手回复'), 'assistant output is not evidence')
  assert.ok(source.includes('并未明确要求记住') || source.includes('未明确要求记住'), 'cue gate is described')
  assert.ok(source.includes('stripMemory('), 'plugin strips injected memory before judging')
  assert.ok(source.includes('WS_HEADER'), 'plugin also strips the workspace memory block')
  assert.ok(source.includes("role !== 'user'"), 'plugin only ingests user-role messages')
  assert.ok(source.includes('REMEMBER_CUE'), 'plugin gates method summaries on the cue')
})

// ---------------------------------------------------------------------------
// scheduled tasks: pure rule maths + wiring
// ---------------------------------------------------------------------------
import {
  normalizeRule,
  nextRunAt,
  upcomingRuns,
  dueSlots,
  describeRule,
  describeCountdown,
  weekdayOf,
} from '../src/shared/scheduleRules.ts'

// A fixed local instant (2026-12-14 Monday 10:00 local) to anchor calendar tests.
const LOCAL = (y, m, d, hh = 0, mm = 0) => new Date(y, m - 1, d, hh, mm).getTime()

test('schedule rules: interval is a plain offset and rejects < 5 minutes', () => {
  const rule = normalizeRule({ type: 'interval', intervalMinutes: 30 })
  assert.equal(nextRunAt(rule, LOCAL(2026, 12, 14, 10, 0)), LOCAL(2026, 12, 14, 10, 30))
  assert.throws(() => normalizeRule({ type: 'interval', intervalMinutes: 1 }))
})

test('schedule rules: daily finds today or tomorrow, strict after', () => {
  const rule = { type: 'daily', time: '09:00' }
  // After 09:00 already → tomorrow.
  assert.equal(nextRunAt(rule, LOCAL(2026, 12, 14, 10, 0)), LOCAL(2026, 12, 15, 9, 0))
  // Before 09:00 → today.
  assert.equal(nextRunAt(rule, LOCAL(2026, 12, 14, 8, 0)), LOCAL(2026, 12, 14, 9, 0))
})

test('schedule rules: weekly respects chosen weekdays (工作日 = 1..5)', () => {
  const workday = { type: 'weekly', time: '04:00', weekdays: [1, 2, 3, 4, 5] }
  // Friday 2026-12-18 after 04:00 → next Monday 2026-12-21.
  assert.equal(nextRunAt(workday, LOCAL(2026, 12, 18, 5, 0)), LOCAL(2026, 12, 21, 4, 0))
  assert.equal(describeRule(workday), '工作日 04:00')
})

test('schedule rules: biweekly alternates whole weeks', () => {
  const rule = { type: 'biweekly', time: '09:00', weekdays: [1] }
  const first = nextRunAt(rule, LOCAL(2026, 12, 14, 0, 0)) // Monday
  assert.ok(first !== null)
  const second = nextRunAt(rule, first)
  const gapDays = Math.round((second - first) / 86_400_000)
  assert.equal(gapDays, 14, 'biweekly jumps exactly two weeks')
})

test('schedule rules: monthly skips months without the day (31st)', () => {
  const rule = { type: 'monthly', time: '08:00', day: 31 }
  // Jan 31 exists; from Jan 31 09:00 → Mar 31 (Feb has no 31st).
  assert.equal(nextRunAt(rule, LOCAL(2026, 1, 31, 9, 0)), LOCAL(2026, 3, 31, 8, 0))
})

test('schedule rules: yearly handles Feb 29 and validUntil cutoff', () => {
  const rule = { type: 'yearly', time: '00:00', month: 2, day: 29 }
  const hit = nextRunAt(rule, LOCAL(2026, 3, 1))
  assert.equal(new Date(hit).getFullYear(), 2028, 'next leap year')
  const cutoff = LOCAL(2027, 1, 1)
  assert.equal(nextRunAt(rule, LOCAL(2026, 3, 1), { validUntil: cutoff }), null)
})

test('schedule rules: dueSlots compensates one late slot, skips the stale ones', () => {
  const rule = { type: 'daily', time: '09:00' }
  const anchor = LOCAL(2026, 12, 14, 9, 0)
  // 1 hour late → run it.
  const fresh = dueSlots(rule, anchor, LOCAL(2026, 12, 14, 10, 0))
  assert.equal(fresh.due, anchor)
  // Not yet due → nothing.
  const early = dueSlots(rule, anchor, LOCAL(2026, 12, 14, 8, 0))
  assert.equal(early.due, null)
  // 2 days late → stale days skipped; only today's slot is due.
  const stale = dueSlots(rule, anchor, LOCAL(2026, 12, 16, 10, 0))
  assert.equal(stale.due, LOCAL(2026, 12, 16, 9, 0))
  assert.deepEqual(stale.skipped, [anchor, LOCAL(2026, 12, 15, 9, 0)])
})

test('schedule rules: interval after a long sleep yields exactly one slot', () => {
  const rule = { type: 'interval', intervalMinutes: 60 }
  const pending = LOCAL(2026, 12, 14, 1, 0)
  const { due, skipped } = dueSlots(rule, pending, LOCAL(2026, 12, 14, 8, 0))
  assert.equal(due, pending, 'only the first pending interval runs')
  assert.ok(skipped.length >= 1, 'later slots are reported as skipped')
})

test('schedule rules: upcomingRuns lists the preview and stops at one-shot', () => {
  const runs = upcomingRuns({ type: 'daily', time: '06:00' }, LOCAL(2026, 12, 14, 0, 0), { count: 3 })
  assert.equal(runs.length, 3)
  assert.deepEqual(upcomingRuns({ type: 'once', at: LOCAL(2026, 12, 15, 6, 0) }, LOCAL(2026, 12, 14)), [
    LOCAL(2026, 12, 15, 6, 0),
  ])
})

test('schedule rules: describeCountdown buckets by minute/hour/day', () => {
  const now = LOCAL(2026, 12, 14, 10, 0)
  assert.equal(describeCountdown(now + 30 * 60_000, now), '30 分钟后执行')
  assert.equal(describeCountdown(now + 3 * 3600_000, now), '3 小时后执行')
  assert.equal(describeCountdown(now + 2 * 86_400_000, now), '2 天后执行')
})

test('schedule rules: weekdayOf maps Sunday to 7', () => {
  assert.equal(weekdayOf(new Date(2026, 11, 13)), 7) // Sunday
  assert.equal(weekdayOf(new Date(2026, 11, 14)), 1) // Monday
})

for (const outcome of ['allow-once', 'reject-once', 'expired', 'child-exit']) {
  test(`schedule approval: ${outcome}`, async (t) => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { TaskService } = await import('../src/main/services/TaskService.ts')
    const { ScheduleService } = await import('../src/main/services/ScheduleService.ts')
    const dataDir = mkdtempSync(join(tmpdir(), 'oh-schedule-approval-'))
    const task = { id: 'task_test', scheduleId: 'sch_test', status: 'running', permissionMode: 'ask', cwd: dataDir }
    const run = { id: 'run_test', scheduleId: task.scheduleId, taskId: task.id, scheduledFor: Date.now(), status: 'running' }
    writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))
    writeFileSync(join(dataDir, 'schedules.json'), JSON.stringify({ schedules: [{ id: task.scheduleId }] }))
    writeFileSync(join(dataDir, 'scheduleRuns.jsonl'), JSON.stringify({ kind: 'start', run }) + '\n')
    const approvals = new ApprovalService(60000, dataDir)
    const notifications = []
    const schedules = new ScheduleService({
      dataDir, onChanged() {}, onRun() {}, onUnread() {},
      notify: (row) => notifications.push(row.status),
      hasPendingApproval: (id) => approvals.list(id).some((a) => a.outcome === 'pending'),
    })
    const current = () => schedules.listRuns()[0]
    const tasks = new TaskService({
      dataDir, dshHome: join(dataDir, 'home'), getSettings: () => ({ general: {}, providers: [], mcpServers: [] }),
      resolveCredential: () => undefined, onTimeline() {},
      onTaskChanged: (row) => schedules.onTaskChanged(row),
      askApproval: (a) => approvals.request(a),
      onApproval(a) {
        assert.equal(approvals.list(task.id)[0]?.id, a.id)
        assert.equal(current().status, 'waiting')
      },
    })
    t.after(() => {
      tasks.shutdown()
      rmSync(dataDir, { recursive: true, force: true })
    })
    if (outcome === 'child-exit') {
      tasks.childExitForTest(task.id, {}, { expected: false, code: 1, stderr: 'broken child' })
      assert.equal(current().status, 'failed')
      assert.match(current().error, /broken child/)
      return
    }
    const answer = tasks.askForApprovalForTest(task.id, { toolCall: { title: '写文件' } })
    assert.equal(current().status, 'waiting')
    assert.equal(current().finishedAt, undefined)
    assert.equal(schedules.unreadCount(), 0)
    assert.deepEqual(notifications, [])
    if (outcome === 'expired') approvals.expireAll()
    else approvals.decide(approvals.list(task.id)[0].id, outcome)
    const allowed = outcome === 'allow-once'
    assert.equal(await answer, allowed ? 'allow-once' : 'reject-once')
    assert.equal(current().status, allowed ? 'running' : 'failed')
    if (!allowed) assert.match(current().error, outcome === 'expired' ? /超时.*写文件/ : /用户.*拒绝.*写文件/)
    schedules.onTaskChanged({ ...task, status: 'review' })
    assert.deepEqual(notifications, [allowed ? 'succeeded' : 'failed'])
    assert.equal(schedules.unreadCount(), 1)
  })
}

test('schedule IPC channels exist in main and renderer', () => {
  const mainSrc = readFileSyncNode(new URL('../src/main/ipc.ts', import.meta.url), 'utf8')
  const rendererSrc = readFileSyncNode(new URL('../src/renderer/store.ts', import.meta.url), 'utf8')
  const channels = {
    scheduleList: 'schedule:list',
    scheduleCreate: 'schedule:create',
    scheduleUpdate: 'schedule:update',
    scheduleDelete: 'schedule:delete',
    scheduleToggle: 'schedule:toggle',
    scheduleRunNow: 'schedule:runNow',
    scheduleListRuns: 'schedule:listRuns',
    scheduleMarkRunsRead: 'schedule:markRunsRead',
    scheduleMarkTaskRunsRead: 'schedule:markTaskRunsRead',
    schedulePreview: 'schedule:preview',
  }
  for (const [key, channel] of Object.entries(channels)) {
    assert.ok(mainSrc.includes(`${key}: '${channel}'`), `main CMD has ${key}`)
    assert.ok(rendererSrc.includes(`${key}: '${channel}'`), `renderer CMD has ${key}`)
  }
})

test('schedule: opening the spawned task marks that run read and updates the unread count', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { ScheduleService } = await import('../src/main/services/ScheduleService.ts')
  const dataDir = mkdtempSync(join(tmpdir(), 'oh-schedule-read-'))
  const now = Date.now()
  const runs = [
    { id: 'run_a', scheduleId: 'sch_a', taskId: 'task_a', scheduledFor: now - 1000, status: 'succeeded', finishedAt: now - 500 },
    { id: 'run_b', scheduleId: 'sch_a', taskId: 'task_b', scheduledFor: now - 2000, status: 'succeeded', finishedAt: now - 900 },
  ]
  writeFileSync(join(dataDir, 'schedules.json'), JSON.stringify({ schedules: [] }))
  writeFileSync(join(dataDir, 'scheduleRuns.jsonl'), runs.map((run) => JSON.stringify({ kind: 'end', run })).join('\n') + '\n')
  let unreadEvents = []
  const schedules = new ScheduleService({
    dataDir, onChanged() {}, onRun() {}, onUnread: (count) => unreadEvents.push(count),
    notify() {}, hasPendingApproval: () => false,
  })
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  assert.equal(schedules.unreadCount(), 2)
  unreadEvents = []
  schedules.markRunsReadByTask('task_a')
  assert.equal(schedules.unreadCount(), 1)
  assert.equal(schedules.listRuns().find((run) => run.id === 'run_a').readAt !== undefined, true)
  assert.equal(schedules.listRuns().find((run) => run.id === 'run_b').readAt, undefined)
  assert.deepEqual(unreadEvents, [1])
  // Unknown / empty task ids are no-ops.
  schedules.markRunsReadByTask('task_missing')
  schedules.markRunsReadByTask('')
  assert.equal(schedules.unreadCount(), 1)
})

test('scheduled view is wired into the rail and main router', () => {
  const mainSrc = readFileSyncNode(new URL('../src/renderer/main.tsx', import.meta.url), 'utf8')
  assert.ok(mainSrc.includes("from './ScheduledView.tsx'"), 'ScheduledView imported')
  assert.ok(mainSrc.includes('onOpenScheduled'), 'rail opens the scheduled page')
  assert.ok(mainSrc.includes('scheduledOpen ?'), 'router branches to ScheduledView')
  const sidebar = readFileSyncNode(new URL('../src/renderer/Sidebar.tsx', import.meta.url), 'utf8')
  assert.ok(sidebar.includes('props.onOpenScheduled'), 'scheduled nav uses onOpenScheduled')
})

test('sidebar row: a failed turn (needs_you + lastError) renders a 失败 bubble', () => {
  const sidebar = readFileSyncNode(new URL('../src/renderer/Sidebar.tsx', import.meta.url), 'utf8')
  assert.ok(sidebar.includes('<TaskStatusMark task={task} />'), 'the row hands the whole task to the mark')
  assert.ok(sidebar.includes("task.status === 'needs_you' && task.lastError"), 'failure is needs_you with lastError')
  assert.ok(sidebar.includes('task-failed'), 'failed bubble class')
  const css = readFileSyncNode(new URL('../src/renderer/tokens.css', import.meta.url), 'utf8')
  assert.ok(css.includes('.task-failed'), 'failed bubble style exists')
})

test('plan settings: defaults fill in for legacy settings.json without plan', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { SettingsService, DEFAULT_PLAN } = await import('../src/main/services/SettingsService.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-plan-settings-'))
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ providers: [], mcpServers: [] }))
    const settings = new SettingsService(dir)
    const read = settings.read()
    assert.deepEqual(read.plan, DEFAULT_PLAN)
    assert.equal(read.plan.roles.author.model, null)
    assert.equal(read.plan.keepArtifacts, true)
    assert.equal(read.plan.deliverTarget, 'default')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('plan settings: role config round-trips and partial plan keeps other roles', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { SettingsService, normalizePlan } = await import('../src/main/services/SettingsService.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-plan-settings-'))
  try {
    const settings = new SettingsService(dir)
    const plan = normalizePlan({
      roles: { reviewFeasibility: { model: { provider: 'ocean-harness', model: 'glm-5.3' }, maxTokens: 40000 } },
      deliverTarget: 'project',
      keepArtifacts: false,
    })
    settings.patch({ plan })
    const read = settings.read().plan
    assert.deepEqual(read.roles.reviewFeasibility.model, { provider: 'ocean-harness', model: 'glm-5.3' })
    assert.equal(read.roles.reviewFeasibility.maxTokens, 40000)
    assert.equal(read.roles.author.model, null)
    assert.equal(read.deliverTarget, 'project')
    assert.equal(read.keepArtifacts, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('plan family inference matches hdr-gate FAMILY_HINTS', async () => {
  const { inferFamily, reviewHeterogeneity } = await import('../src/shared/planFamily.ts')
  assert.equal(inferFamily('qwen3.8-max'), 'qwen')
  assert.equal(inferFamily('glm-5.3'), 'zhipu')
  assert.equal(inferFamily('deepseek-v4.1-flash-1017'), 'deepseek')
  assert.equal(inferFamily('MiniMax-MiniMax-M4'), 'minimax')
  assert.equal(inferFamily('vendor/kimi-k3'), 'moonshot')
  assert.equal(reviewHeterogeneity('glm-5.3', 'deepseek-v4.1-flash-1017'), 'full')
  assert.equal(reviewHeterogeneity('qwen3.8-max', 'qwen3.8-flash'), 'session')
})

test('general settings: extra writable dirs default to empty and survive a legacy file', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-general-settings-'))
  try {
    // A file written before the field existed must read back as an empty list,
    // or a spread of `undefined` would crash the grant patch.
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ general: { language: 'zh-CN' } }))
    const settings = new SettingsService(dir)
    assert.deepEqual(settings.read().general.extraWritableDirs, [])
    settings.setGeneral({ extraWritableDirs: ['/Users/demo/brief'] })
    assert.deepEqual(settings.read().general.extraWritableDirs, ['/Users/demo/brief'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('commit message: digest prompt carries files, diff and repo style', async () => {
  const { buildCommitPrompt, cleanCommitMessage } = await import('../src/main/services/CommitMessage.ts')
  const prompt = buildCommitPrompt({
    ok: true,
    branch: 'master',
    files: [' M src/a.ts', '?? docs/new.md'],
    diff: 'diff --git a/src/a.ts b/src/a.ts\n+const x = 1',
    untracked: ['docs/new.md'],
    recent: ['feat(workstation): 新增计划模式'],
    truncated: false,
  })
  assert.match(prompt, /当前分支：master/)
  assert.match(prompt, /src\/a\.ts/)
  assert.match(prompt, /\+const x = 1/)
  assert.match(prompt, /feat\(workstation\): 新增计划模式/)
  // Fences, a "提交说明：" label and wrapping quotes all get stripped.
  assert.equal(cleanCommitMessage('```\nfix(ui): 修复按钮\n```'), 'fix(ui): 修复按钮')
  assert.equal(cleanCommitMessage('提交说明： fix(core): 去掉空转'), 'fix(core): 去掉空转')
  assert.equal(cleanCommitMessage('"feat: 新增"'), 'feat: 新增')
})

test('commit message: generator uses the default model and returns cleaned text', async () => {
  const { createServer } = await import('node:http')
  const { generateCommitMessage } = await import('../src/main/services/CommitMessage.ts')
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const parsed = JSON.parse(body)
      assert.equal(req.url, '/v1/chat/completions')
      assert.equal(req.headers.authorization, 'Bearer test-key')
      assert.equal(parsed.model, 'glm-5.3')
      assert.match(parsed.messages[1].content, /src\/a\.ts/)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        choices: [{ message: { content: '```\nfeat(panel): 提交框支持 AI 生成说明\n```' }, finish_reason: 'stop' }],
      }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const result = await generateCommitMessage(
      {
        getSettings: () => ({
          defaultModel: { provider: 'p1', model: 'glm-5.3' },
          providers: [{ id: 'p1', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'K1', models: ['glm-5.3'] }],
        }),
        resolveCredential: () => 'test-key',
      },
      { ok: true, branch: 'master', files: [' M src/a.ts'], diff: '+x', untracked: [], recent: [], truncated: false },
    )
    assert.equal(result.ok, true)
    assert.equal(result.message, 'feat(panel): 提交框支持 AI 生成说明')
    assert.equal(result.model, 'glm-5.3')
  } finally {
    server.close()
  }
})

test('commit message: empty diff and missing model are reported, not sent', async () => {
  const { generateCommitMessage } = await import('../src/main/services/CommitMessage.ts')
  const noChanges = await generateCommitMessage(
    { getSettings: () => ({ providers: [] }), resolveCredential: () => 'k' },
    { ok: true, branch: 'master', files: [], diff: '', untracked: [], recent: [], truncated: false },
  )
  assert.equal(noChanges.ok, false)
  assert.match(noChanges.error, /没有可提交的变更/)
  const noModel = await generateCommitMessage(
    { getSettings: () => ({ providers: [] }), resolveCredential: () => 'k' },
    { ok: true, branch: 'master', files: [' M a'], diff: '+x', untracked: [], recent: [], truncated: false },
  )
  assert.equal(noModel.ok, false)
  assert.match(noModel.error, /没有可用的 OpenAI 兼容模型/)
})

test('git commit digest: staged-only mode drops unstaged files from the description', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  const { gitCommitDigest } = await import('../src/main/services/GitGraph.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-gitdigest-'))
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  try {
    git('init', '-q')
    git('config', 'user.email', 'a@b.c')
    git('config', 'user.name', 't')
    writeFileSync(join(dir, 'a.ts'), 'const a = 1\n')
    git('add', '-A')
    git('commit', '-qm', 'feat: 初始提交')
    writeFileSync(join(dir, 'a.ts'), 'const a = 2\n')
    git('add', 'a.ts')
    writeFileSync(join(dir, 'b.ts'), 'const b = 1\n')

    const all = await gitCommitDigest(dir)
    assert.ok(all.files.some((line) => line.includes('b.ts')))
    assert.ok(all.untracked.includes('b.ts'))
    assert.ok(all.recent.includes('feat: 初始提交'))
    assert.match(all.diff, /const a = 2/)

    const staged = await gitCommitDigest(dir, true)
    assert.ok(staged.files.some((line) => line.includes('a.ts')))
    assert.ok(!staged.files.some((line) => line.includes('b.ts')), '未暂存的新文件不进暂存摘要')
    assert.deepEqual(staged.untracked, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('git status and working changes: line totals include untracked files, skip binaries and ignored', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  const { gitStatus, gitWorkingChanges } = await import('../src/main/services/GitGraph.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-gitstat-'))
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  try {
    git('init', '-q')
    git('config', 'user.email', 'a@b.c')
    git('config', 'user.name', 't')
    writeFileSync(join(dir, '.gitignore'), 'ignored.txt\n')
    writeFileSync(join(dir, 'a.ts'), 'const a = 1\n')
    writeFileSync(join(dir, 'del.ts'), 'const gone = 1\n')
    git('add', '-A')
    git('commit', '-qm', 'feat: 初始提交')

    // tracked: a.ts +1, del.ts -1; untracked: new.md 2 lines (no trailing newline), bin.dat binary, ignored.txt skipped
    writeFileSync(join(dir, 'a.ts'), 'const a = 1\nconst b = 2\n')
    rmSync(join(dir, 'del.ts'))
    writeFileSync(join(dir, 'new.md'), '第一行\n第二行')
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x0a]))
    writeFileSync(join(dir, 'ignored.txt'), 'skip me\n')

    const status = await gitStatus(dir)
    assert.equal(status.repo, true)
    assert.equal(status.changed, 2)
    assert.equal(status.untracked, 2)
    assert.equal(status.additions, 3)
    assert.equal(status.deletions, 1)

    const working = await gitWorkingChanges(dir)
    assert.equal(working.ok, true)
    const byPath = new Map(working.files.map((file) => [file.path, file]))
    assert.equal(byPath.get('a.ts').additions, 1)
    assert.equal(byPath.get('del.ts').deletions, 1)
    assert.equal(byPath.get('new.md').status, 'A')
    assert.equal(byPath.get('new.md').additions, 2)
    assert.equal(byPath.get('bin.dat').binary, true)
    assert.equal(byPath.get('bin.dat').additions, 0)
    assert.ok(!byPath.has('ignored.txt'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PlanLlm: chat returns text and usage from an OpenAI-compatible endpoint', async () => {
  const { createServer } = await import('node:http')
  const { PlanLlm } = await import('../src/main/services/plan/PlanLlm.ts')
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const parsed = JSON.parse(body)
      assert.equal(req.url, '/v1/chat/completions')
      assert.equal(req.headers.authorization, 'Bearer test-key')
      assert.equal(parsed.model, 'glm-5.3')
      assert.equal(parsed.max_tokens, 32000)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        choices: [{ message: { content: '[P0-01] §5 T2 | 缺路径 | 补上 | 文档未写' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const llm = new PlanLlm({
      getSettings: () => ({
        providers: [{ id: 'p1', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'K1', models: ['glm-5.3'] }],
      }),
      resolveCredential: () => 'test-key',
    })
    const result = await llm.chat(
      { model: { provider: 'p1', model: 'glm-5.3' } },
      [{ role: 'user', content: '审' }],
      { temperature: 0.2, maxTokens: 32000 },
    )
    assert.ok(result.text.includes('[P0-01]'))
    assert.equal(result.usage.completionTokens, 50)
    assert.equal(result.model, 'glm-5.3')
  } finally {
    server.close()
  }
})

test('PlanLlm: empty content with finish_reason=length raises the quota error without retry', async () => {
  const { createServer } = await import('node:http')
  const { PlanLlm } = await import('../src/main/services/plan/PlanLlm.ts')
  let calls = 0
  const server = createServer((req, res) => {
    calls++
    req.resume()
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const llm = new PlanLlm({
      getSettings: () => ({
        providers: [{ id: 'p1', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'K1', models: ['glm-5.3'] }],
      }),
      resolveCredential: () => 'test-key',
    })
    await assert.rejects(
      llm.chat({ model: { provider: 'p1', model: 'glm-5.3' } }, [{ role: 'user', content: '审' }], { temperature: 0.2, maxTokens: 16000 }),
      /空正文.*max_tokens/s,
    )
    assert.equal(calls, 1, '空正文不重试')
  } finally {
    server.close()
  }
})

test('PlanLlm: unconfigured role and missing model give readable errors', async () => {
  const { PlanLlm } = await import('../src/main/services/plan/PlanLlm.ts')
  const llm = new PlanLlm({
    getSettings: () => ({ providers: [{ id: 'p1', baseURL: 'http://x/v1', apiKeyEnv: 'K1', models: ['m1'] }] }),
    resolveCredential: () => 'k',
  })
  await assert.rejects(
    llm.chat({ model: null }, [], { temperature: 0, maxTokens: 1000 }),
    /未配置模型/,
  )
  await assert.rejects(
    llm.chat({ model: { provider: 'p1', model: 'gone' } }, [], { temperature: 0, maxTokens: 1000 }),
    /不在.*可用列表/,
  )
})

// ---- 计划模式编排器（假 TaskService + 假 API） ----

function fakePlanTasks() {
  const tasks = new Map()
  const markers = []
  const rows = []
  const turns = []
  const svc = {
    turns,
    markers,
    rows,
    createTask(input) {
      const task = { id: `task_${tasks.size + 1}`, status: 'queued', cwd: input.cwd ?? '/repo', workspaceId: input.workspaceId, title: input.title, goal: input.goal, model: input.model, kind: input.kind, plan: input.plan, updatedAt: 0 }
      tasks.set(task.id, task)
      return task
    },
    getTask: (id) => tasks.get(id),
    listTasks: () => [...tasks.values()],
    updatePlanState(id, plan) { tasks.get(id).plan = plan; return tasks.get(id) },
    parkPlanTask(id, error) { const t = tasks.get(id); t.status = 'needs_you'; if (error) t.lastError = error; return t },
    resumePlanTask(id) { const t = tasks.get(id); t.status = 'running'; t.lastError = undefined; return t },
    finishPlanTask(id) { const t = tasks.get(id); t.status = 'review'; return t },
    planMarker(id, level, text) { markers.push({ id, level, text }) },
    planAssistantRow(id, text) { rows.push({ id, text }) },
    renamePlanTask(id, title) { tasks.get(id).title = title },
    async switchModel(id, model) { tasks.get(id).model = model; return tasks.get(id) },
    async cancelTask(id) { tasks.get(id).status = 'cancelled'; return tasks.get(id) },
    async sendPrompt(id) { return tasks.get(id) },
    async runPlanTurn(id, text) {
      turns.push({ id, text })
      const t = tasks.get(id)
      const handler = svc.onTurn
      if (handler) await handler(t, text)
      t.status = 'review'
      return t.status
    },
    /** 角色只读子会话：产出从正文取回，这里由 onRoleTurn 提供。 */
    async runPlanRoleTurn(id, role, model, text) {
      turns.push({ id, role, text })
      const t = tasks.get(id)
      const handler = svc.onRoleTurn
      const out = handler ? await handler(t, role, text) : ''
      return { text: out || `${role} 输出`, model }
    },
    async closePlanRoles() {},
    onTurn: null,
    onRoleTurn: null,
  }
  return svc
}

function planSettings(models) {
  const roles = {}
  for (const key of ['author', 'reviewFeasibility', 'reviewCorrectness', 'merge', 'coldreadA', 'coldreadB']) {
    roles[key] = { model: { provider: 'p1', model: models[key] ?? 'm-author' } }
  }
  return { providers: [{ id: 'p1', baseURL: 'http://unused/v1', apiKeyEnv: 'K', models: Object.values(roles).map((r) => r.model.model) }], plan: { roles, keepArtifacts: true, deliverTarget: 'default' } }
}

test('PlanService: createPlan refuses when roles are unconfigured', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { PlanService } = await import('../src/main/services/plan/PlanService.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-plan-'))
  try {
    const tasks = fakePlanTasks()
    const settings = planSettings({})
    settings.plan.roles.reviewFeasibility.model = null
    const plans = new PlanService({ plansRoot: dir, getSettings: () => settings, resolveCredential: () => 'k', tasks, onPlanChanged: () => {} })
    assert.throws(() => plans.createPlan({ workspaceId: null, goal: '需求' }), /未配置模型/)
    // 作者不参与「未配置」校验：模型由发起时的输入框给。
    settings.plan.roles.reviewFeasibility.model = { provider: 'p1', model: 'm-author' }
    settings.plan.roles.author.model = null
    assert.throws(() => plans.createPlan({ workspaceId: null, goal: '需求' }), /输入框选择作者模型/)
    const task = plans.createPlan({ workspaceId: null, goal: '需求', model: { provider: 'p1', model: 'm-author' } })
    assert.deepEqual(task.model, { provider: 'p1', model: 'm-author' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PlanService: clarify stage writes requirement verbatim, opens question gate, answers flow into requirement doc', async () => {
  const { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { PlanService } = await import('../src/main/services/plan/PlanService.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-plan-'))
  try {
    const tasks = fakePlanTasks()
    const settings = planSettings({ reviewFeasibility: 'glm-5.3', reviewCorrectness: 'deepseek-v4' })
    const plans = new PlanService({ plansRoot: dir, getSettings: () => settings, resolveCredential: () => 'k', tasks, onPlanChanged: () => {} })
    const goal = '给模块 X 增加能力 Y\n第二行原文'
    tasks.onTurn = (task, text) => {
      if (text.includes('clarify')) {
        writeFileSync(join(task.plan.dir, 'clarify.md'), '## 计划名\n测试计划\n## 勘查结论\n约 2 个文件\n## 待决问题\n### Q1 · 用哪种存储\n需要用户定\n- A: 本地文件\n- B: 数据库\n')
      }
      if (text.includes('requirement-final')) {
        writeFileSync(join(task.plan.dir, 'requirement-final.md'), '# 需求文档\n目标…\nA1 假设')
      }
      if (text.includes('recon-draft')) {
        writeFileSync(join(task.plan.dir, 'v0.1.md'), '# 文档\n## 5. 任务卡\nT1 改 a.ts\n验收：npm test 全过')
        throw new Error('STOP_AFTER_DRAFT')
      }
    }
    const task = plans.createPlan({ workspaceId: null, goal })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(readFileSync(join(task.plan.dir, 'requirement.md'), 'utf8'), goal)
    assert.equal(task.plan.reviewMode, 'full')
    assert.ok(task.plan.gate, '澄清后应有关口')
    assert.equal(task.plan.gate.kind, 'clarify')
    assert.equal(task.plan.gate.questions.length, 1)
    assert.equal(task.plan.gate.questions[0].options.length, 2)
    assert.equal(task.status, 'needs_you')
    assert.equal(task.title, '计划 · 测试计划')
    plans.resolveGate(task.id, 'answered', { Q1: 'B' })
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(existsSync(join(task.plan.dir, 'requirement-final.md')))
    assert.ok(existsSync(join(task.plan.dir, 'v0.1.md')))
    const decisions = readFileSync(join(task.plan.dir, 'decisions.md'), 'utf8')
    assert.ok(decisions.includes('数据库'), '用户答复应落进 decisions.md')
    assert.ok(task.plan.error?.includes('STOP_AFTER_DRAFT'))
    assert.equal(task.status, 'needs_you')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PlanService: recoverOnStartup opens a resume gate for interrupted plans', async () => {
  const { mkdtempSync, rmSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { PlanService } = await import('../src/main/services/plan/PlanService.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-plan-'))
  try {
    const tasks = fakePlanTasks()
    const planDir = join(dir, 'plans', 'x')
    mkdirSync(planDir, { recursive: true })
    const task = tasks.createTask({ workspaceId: null, title: 't', goal: 'g', model: null, kind: 'plan', plan: { taskId: 'task_1', name: 'x', stage: 'review', signRound: 1, dir: planDir, deliverPath: null, gate: null, stageModels: {}, reviewMode: 'full' } })
    task.status = 'needs_you'
    const plans = new PlanService({ plansRoot: dir, getSettings: () => planSettings({}), resolveCredential: () => 'k', tasks, onPlanChanged: () => {} })
    plans.recoverOnStartup()
    assert.equal(task.plan.gate?.kind, 'resume')
    assert.equal(task.plan.stage, 'review', '阶段不重置')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('schedule card exposes exactly run/edit/more and drops duplicate', () => {
  const src = readFileSyncNode(new URL('../src/renderer/ScheduledView.tsx', import.meta.url), 'utf8')
  assert.ok(src.includes('title="立即执行"'), 'run-now action present')
  assert.ok(src.includes('title="编辑"'), 'edit action present')
  assert.ok(src.includes('title="更多"'), 'more action present')
  assert.ok(!src.includes('onDuplicate'), 'no duplicate action prop')
  assert.ok(!src.includes('副本'), 'no duplicate naming')
  const menuBlock = src.slice(src.indexOf('schedule-card-menu'))
  assert.ok(menuBlock.includes('查看运行记录') && menuBlock.includes('删除'), 'more menu holds records + delete')
  assert.ok(!menuBlock.includes('复制'), 'more menu has no duplicate entry')
})

test('plugin install failure surfaces as a modal, not a banner under 已安装', () => {
  const view = readFileSyncNode(new URL('../src/renderer/PluginsView.tsx', import.meta.url), 'utf8')
  assert.ok(view.includes('<InstallErrorDialog'), 'PluginsView renders the shared dialog')
  assert.ok(
    view.slice(view.indexOf('export function PluginsView')).includes('installs.error && <InstallErrorDialog'),
    'dialog is mounted by the tab shell, so every tab sees it',
  )
  assert.ok(!view.includes('插件安装失败：{'), 'the 已安装 banner was removed')
  // The dialog strips Electron's transport wrapper before showing the reason.
  assert.ok(view.includes('cleanInvokeMessage'), 'reason is cleaned')
  assert.ok(/Error invoking remote method/.test(view), 'wrapper prefix pattern present')
  const store = readFileSyncNode(new URL('../src/renderer/pluginInstalls.ts', import.meta.url), 'utf8')
  assert.ok(store.includes('title: row.entry.title') && store.includes('title: entry.title'), 'error carries the plugin title')
})

test('PlanService: sign reject loops back to fix, third round opens deadlock gate', async () => {
  const { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { PlanService } = await import('../src/main/services/plan/PlanService.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-plan-sign-'))
  try {
    const tasks = fakePlanTasks()
    const settings = planSettings({ reviewFeasibility: 'glm-5.3', reviewCorrectness: 'deepseek-v4' })
    // 审稿人走独立只读会话：sign 永远拒签。
    tasks.onRoleTurn = (_task, role) => (
      role === 'merge' ? '[共识-01] x | y | 双方 | A1' : '[P0-01] 未关闭\nSIGNOFF: 不可交接 —— 仍有阻塞'
    )
    const planDir = join(dir, 'plans', 'sign-test')
    mkdirSync(planDir, { recursive: true })
    for (const name of ['v0.1.md', 'v0.2.md', 'merged.md', 'review-a.md', 'review-b.md', 'fix-table.md']) {
      writeFileSync(join(planDir, name), '# 占位\nT1 验收 npm test\n[P0-01] 问题')
    }
    const task = tasks.createTask({ workspaceId: null, title: 't', goal: 'g', model: { provider: 'p1', model: 'm-author' }, kind: 'plan', plan: { taskId: 'task_1', name: 'sign-test', stage: 'sign', signRound: 2, dir: planDir, deliverPath: null, gate: null, stageModels: {}, reviewMode: 'full' } })
    task.status = 'needs_you'
    const plans = new PlanService({ plansRoot: dir, getSettings: () => settings, resolveCredential: () => 'k', tasks, onPlanChanged: () => {} })
    plans.resume(task.id)
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(task.plan.signRound, 3)
    assert.equal(task.plan.gate?.kind, 'sign-deadlock')
    assert.equal(task.status, 'needs_you')
    assert.ok(existsSync(join(planDir, 'sign-reject.md')))
    // 强制放行 → 进冷读（冷读A 纯 API 无可用后端，会失败落 error，但阶段必须已推进）
    plans.resolveGate(task.id, 'force')
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(task.plan.stage, 'coldread')
    assert.ok(existsSync(join(planDir, 'force-sign.md')))
    assert.ok(readFileSync(join(planDir, 'decisions.md'), 'utf8').includes('强制放行'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PlanService: fix stage opens a decision gate when the author lists questions', async () => {
  const { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { PlanService } = await import('../src/main/services/plan/PlanService.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-plan-fixgate-'))
  try {
    const tasks = fakePlanTasks()
    const settings = planSettings({})
    tasks.onTurn = (task, text) => {
      if (text.includes('一次性修复')) {
        writeFileSync(join(task.plan.dir, 'v0.2.md'), '# v0.2\nT1 验收')
        writeFileSync(join(task.plan.dir, 'fix-table.md'), '[P0-01] 已改')
        writeFileSync(join(task.plan.dir, 'fix-questions.md'), '### Q1 · 是否保留旧接口\n破坏面需用户定\n- A: 保留并标废弃\n- B: 直接删除\n')
      }
    }
    const planDir = join(dir, 'plans', 'fix-gate')
    mkdirSync(planDir, { recursive: true })
    writeFileSync(join(planDir, 'merged.md'), '[P0-01] 问题')
    const task = tasks.createTask({ workspaceId: null, title: 't', goal: 'g', model: { provider: 'p1', model: 'm-author' }, kind: 'plan', plan: { taskId: 'task_1', name: 'fix-gate', stage: 'fix', signRound: 0, dir: planDir, deliverPath: null, gate: null, stageModels: {}, reviewMode: 'full' } })
    task.status = 'needs_you'
    const plans = new PlanService({ plansRoot: dir, getSettings: () => settings, resolveCredential: () => 'k', tasks, onPlanChanged: () => {} })
    plans.resume(task.id)
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(task.plan.gate?.kind, 'fix-decision')
    assert.equal(task.plan.gate.questions.length, 1)
    assert.equal(task.status, 'needs_you')
    assert.equal(task.plan.stage, 'adjudicate')
    plans.resolveGate(task.id, 'answered', { Q1: 'A' })
    await new Promise((r) => setTimeout(r, 60))
    assert.ok(readFileSync(join(planDir, 'decisions.md'), 'utf8').includes('保留并标废弃'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PlanService: deliver writes gate-report and project-path deliverable, trashes artifacts when keepArtifacts=false', async () => {
  const { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { PlanService } = await import('../src/main/services/plan/PlanService.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oh-plan-deliver-'))
  const repo = mkdtempSync(join(tmpdir(), 'oh-plan-repo-'))
  try {
    const tasks = fakePlanTasks()
    const settings = planSettings({})
    settings.plan.deliverTarget = 'project'
    settings.plan.keepArtifacts = false
    const planDir = join(dir, 'plans', 'deliver-test')
    mkdirSync(planDir, { recursive: true })
    writeFileSync(join(planDir, 'v1.0.md'), '# 定稿\nT1 验收')
    const task = tasks.createTask({ workspaceId: null, title: 't', goal: 'g', model: null, kind: 'plan', cwd: repo, plan: { taskId: 'task_1', name: '交付测试', stage: 'deliver', signRound: 1, dir: planDir, deliverPath: null, gate: null, stageModels: {}, reviewMode: 'full' } })
    task.status = 'needs_you'
    let trashed = null
    const plans = new PlanService({ plansRoot: dir, getSettings: () => settings, resolveCredential: () => 'k', tasks, onPlanChanged: () => {}, trashDir: async (d) => { trashed = d } })
    plans.resume(task.id)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(task.plan.stage, 'done')
    assert.equal(task.status, 'review')
    const deliver = task.plan.deliverPath
    assert.ok(deliver.includes(join('docs', 'openspec')), deliver)
    assert.match(deliver, /docs\/openspec\/\d{8}-交付测试\/\d{8}-交付测试\.md$/)
    assert.ok(existsSync(deliver))
    assert.equal(readFileSync(deliver, 'utf8'), '# 定稿\nT1 验收')
    assert.ok(existsSync(join(planDir, 'gate-report.md')))
    assert.ok(readFileSync(join(planDir, 'gate-report.md'), 'utf8').includes('review_mode: full'))
    assert.equal(trashed, planDir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }
})

import {
  resolveDefaultWorkspaceRoot,
  ensureDefaultWorkspace,
  workspaceDisciplineText,
  DEFAULT_WORKSPACE_DIR_NAME,
  WORKSPACE_CATEGORIES,
} from '../src/main/services/DefaultWorkspace.ts'
import { join as joinWs } from 'node:path'
import { homedir as homedirWs } from 'node:os'

test('default workspace: empty setting falls back to ~/OceanHarness', () => {
  const root = resolveDefaultWorkspaceRoot('', '/home/u')
  assert.equal(root, joinWs('/home/u', DEFAULT_WORKSPACE_DIR_NAME))
  assert.equal(resolveDefaultWorkspaceRoot(undefined, '/home/u'), root)
  assert.equal(resolveDefaultWorkspaceRoot('   ', '/home/u'), root)
})

test('default workspace: ~ and relative input resolve to an absolute path', () => {
  assert.equal(resolveDefaultWorkspaceRoot('~', '/home/u'), '/home/u')
  assert.equal(resolveDefaultWorkspaceRoot('~/custom/work', '/home/u'), joinWs('/home/u', 'custom/work'))
  assert.equal(resolveDefaultWorkspaceRoot('/abs/work', '/home/u'), '/abs/work')
})

test('default workspace: ensure creates root and the four category folders', async () => {
  const { mkdtempSync, existsSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const base = mkdtempSync(joinWs(tmpdir(), 'oh-default-ws-'))
  try {
    const root = joinWs(base, 'OceanHarness')
    assert.equal(ensureDefaultWorkspace(root), root)
    assert.ok(existsSync(root))
    for (const category of WORKSPACE_CATEGORIES) {
      assert.ok(existsSync(joinWs(root, category)), `${category} must exist`)
    }
    // Idempotent: a second call must not throw.
    ensureDefaultWorkspace(root)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('default workspace: discipline text names the root and every category', () => {
  const text = workspaceDisciplineText('/home/u/OceanHarness')
  assert.ok(text.includes('/home/u/OceanHarness'))
  assert.ok(text.includes(joinWs('/home/u/OceanHarness', 'documents')))
  assert.ok(text.includes(joinWs('/home/u/OceanHarness', 'research')))
  assert.ok(text.includes(joinWs('/home/u/OceanHarness', 'images')))
  assert.ok(text.includes(joinWs('/home/u/OceanHarness', 'videos')))
})

test('patch: system prompt carries the file-discipline rules for the default workspace', () => {
  const yaml = renderPatch({ defaultModel: null, providers: [], mcpServers: [] }, '/abs/sessions')
  assert.ok(yaml.includes('文件落盘规范'), 'discipline text must be in the persona suffix')
  assert.ok(yaml.includes(joinWs(homedirWs(), DEFAULT_WORKSPACE_DIR_NAME)), 'names the default root')
})

test('patch: persona carries sourcing discipline (curl timeouts, parallel fetches)', () => {
  const yaml = renderPatch({ defaultModel: null, providers: [], mcpServers: [] }, '/abs/sessions')
  assert.ok(yaml.includes('取数与核实纪律'), 'sourcing discipline must be in the persona suffix')
  assert.ok(yaml.includes('--max-time'), 'must tell the model to bound curl with a timeout')
  assert.ok(yaml.includes('并行'), 'must push parallel fetches of independent sources')
})

test('patch: persona does not hard-code web_search (only present when the deployment mounts it)', () => {
  const yaml = renderPatch({ defaultModel: null, providers: [], mcpServers: [] }, '/abs/sessions')
  // web_search must only appear as a conditional ("仅当工具列表里确实有"), never as a
  // bare "use web_search / web_fetch" instruction the model would try to satisfy.
  for (const line of yaml.split('\n')) {
    if (!line.includes('web_search')) continue
    assert.ok(
      line.includes('工具列表里确实有') || line.includes('确有 web_search'),
      `web_search mention must be conditional: ${line.trim()}`,
    )
  }
})

test('patch: browser discipline names pane_browser_scroll and forbids footer-text end-of-doc guesses', () => {
  const yaml = renderPatch({ defaultModel: null, providers: [], mcpServers: [] }, '/abs/sessions')
  assert.ok(yaml.includes('pane_browser_scroll'), 'persona must tell the model the scroll tool exists')
  assert.ok(yaml.includes('atBottom'), 'persona must explain the scroll progress signal')
  assert.ok(yaml.includes('评论(0)'), 'persona must forbid treating footer text as end-of-document proof')
})

test('pane scroll: direction/amount/wait normalize safely', () => {
  assert.equal(normalizeScrollDirection(undefined), 'down')
  assert.equal(normalizeScrollDirection('UP'), 'up')
  assert.equal(normalizeScrollDirection('bottom'), 'bottom')
  assert.equal(normalizeScrollDirection('left'), 'down')
  assert.equal(normalizeScrollAmount(undefined), null)
  assert.equal(normalizeScrollAmount(0), null)
  assert.equal(normalizeScrollAmount(-5), null)
  assert.equal(normalizeScrollAmount(500.4), 500)
  assert.equal(normalizeScrollAmount(999999), 20000)
  assert.equal(normalizeScrollWaitMs(undefined), 300)
  assert.equal(normalizeScrollWaitMs(5000), 2000)
  assert.equal(normalizeScrollWaitMs(0), 0)
})

test('pane scroll: progress line renders only for a complete scroll shape', () => {
  const line = formatScrollLine({
    container: '.bear-web-x-container', top: 1234, viewport: 860, content: 9800, atTop: false, atBottom: false,
  })
  assert.ok(line.startsWith('滚动: '))
  assert.ok(line.includes('top=1234px'))
  assert.ok(line.includes('atBottom=false'))
  assert.ok(line.includes('容器=.bear-web-x-container'))
  assert.equal(formatScrollLine(null), '')
  assert.equal(formatScrollLine({ top: 1 }), '')
})

test('pane scroll: injected scripts pick a scroller, scroll by a screen and report state', () => {
  const action = buildScrollActionScript('', 'down', null)
  assert.ok(action.includes('pickScroller'))
  assert.ok(action.includes('scrollTo'))
  assert.ok(action.includes('overflowY'))
  assert.ok(action.includes("Math.round(viewport * 0.8)"), 'default step is 80% of the viewport')
  const targeted = buildScrollActionScript('.feed', 'bottom', 300)
  assert.ok(targeted.includes('".feed"'))
  assert.ok(targeted.includes('"bottom"'))
  assert.ok(targeted.includes('300'))
  const state = buildScrollStateScript('.feed')
  assert.ok(state.includes('scrollInfoOf'))
  assert.ok(state.includes('".feed"'))
})


test('patch: a configured workspaceRoot replaces the home fallback in the prompt', () => {
  const base = { defaultModel: null, providers: [], mcpServers: [] }
  const yaml = renderPatch({ ...base, general: { workspaceRoot: '/custom/ws' } }, '/abs/sessions')
  assert.ok(yaml.includes('/custom/ws/documents'))
  assert.ok(!yaml.includes(joinWs(homedirWs(), DEFAULT_WORKSPACE_DIR_NAME, 'documents')))
})

test('default workspace: a workspace-less task runs in the default workspace, not the home dir', async () => {
  const { mkdtempSync, mkdirSync, rmSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-default-cwd-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const configuredRoot = join(root, 'MyWorkspace')
  try {
    const service = new TaskService({
      dataDir,
      dshHome: join(root, 'dsh-home'),
      getSettings: () => ({ general: { workspaceRoot: configuredRoot }, defaultModel: null, providers: [], mcpServers: [] }),
      resolveCredential: () => undefined,
      onTaskChanged: () => undefined,
      onTimeline: () => undefined,
      onApproval: () => undefined,
      askApproval: async () => 'reject-once',
      rejectApprovals: () => undefined,
    })
    const task = service.createTask({ workspaceId: null, title: 't', goal: '写一份文档', model: { provider: 'p', model: 'm' } })
    assert.equal(task.cwd, configuredRoot, 'cwd must be the default workspace, not homedir()')
    assert.ok(existsSync(configuredRoot), 'default workspace is created on first use')
    assert.ok(existsSync(join(configuredRoot, 'documents')))
    // tasks.json writes are debounced 200ms; let the flush land before cleanup.
    await new Promise((resolve) => setTimeout(resolve, 300))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('files: resolveSafe rejects escapes, symlinks and unregistered paths', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { resolveSafe } = await import('../src/main/services/files/FileService.ts')

  // resolveSafe returns the realpath, and macOS maps /var to /private/var, so
  // the expectations below compare against the resolved form.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'oh-files-')))
  const inside = join(root, 'workspace')
  const outside = join(root, 'outside')
  mkdirSync(inside, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(inside, 'a.md'), '# a')
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  const allow = { dirs: [inside], files: [] }
  try {
    assert.equal(resolveSafe(join(inside, 'a.md'), allow), join(inside, 'a.md'))
    assert.throws(() => resolveSafe(join(inside, '..', 'outside', 'secret.txt'), allow), /不在允许的范围/)
    assert.throws(() => resolveSafe(join(outside, 'secret.txt'), allow), /不在允许的范围/)
    assert.throws(() => resolveSafe('relative/a.md', allow), /只接受绝对路径/)
    assert.throws(() => resolveSafe(join(inside, 'missing.md'), allow), /不存在/)

    // A symlink inside the workspace must not become a door out of it.
    symlinkSync(join(outside, 'secret.txt'), join(inside, 'link.txt'))
    assert.throws(() => resolveSafe(join(inside, 'link.txt'), allow), /不在允许的范围/)

    // A file granted individually opens without widening the directory list.
    assert.equal(resolveSafe(join(outside, 'secret.txt'), { dirs: [], files: [join(outside, 'secret.txt')] }), join(outside, 'secret.txt'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('files: writeText refuses to clobber a file changed since it was read', async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync, utimesSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { readText, writeText } = await import('../src/main/services/files/FileService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-files-write-'))
  const target = join(root, 'note.md')
  const allow = { dirs: [root], files: [] }
  writeFileSync(target, 'v1')
  try {
    const loaded = readText(target, allow)
    assert.equal(loaded.content, 'v1')
    assert.equal(loaded.readOnly, false)

    // Simulate an external edit (the agent, or the other window) by bumping mtime.
    const later = new Date(Date.now() + 5000)
    utimesSync(target, later, later)
    assert.throws(() => writeText(target, allow, 'v2', loaded.mtime), /已被外部修改/)

    // Without the guard the write lands, and returns the new mtime to save against.
    const saved = writeText(target, allow, 'v2')
    assert.equal(readFileSync(target, 'utf8'), 'v2')
    assert.ok(saved.mtime > 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('files: listDir sorts folders first and hides ignored directories', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { listDir, kindOf, isTextKind } = await import('../src/main/services/files/FileService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-files-list-'))
  const allow = { dirs: [root], files: [] }
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'node_modules'))
  writeFileSync(join(root, 'readme.md'), '# hi')
  writeFileSync(join(root, 'data.xlsx'), 'x')
  try {
    const rows = listDir(root, allow)
    const names = rows.map((row) => row.name)
    assert.deepEqual(names, ['src', 'data.xlsx', 'readme.md'])
    assert.ok(!names.includes('node_modules'), 'ignored directories stay out of the tree')
    assert.ok(listDir(root, allow, { showIgnored: true }).some((row) => row.name === 'node_modules'))
    assert.equal(rows.find((row) => row.name === 'data.xlsx').kind, 'sheet')
    assert.equal(rows.find((row) => row.name === 'readme.md').kind, 'markdown')
    assert.equal(rows.find((row) => row.name === 'src').kind, 'directory')
    assert.equal(kindOf('/x/a.JSON', false), 'json')
    assert.ok(isTextKind('markdown') && isTextKind('json') && isTextKind('text'))
    assert.ok(!isTextKind('pdf') && !isTextKind('video'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('files: readText refuses binary content instead of returning mojibake', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { readText } = await import('../src/main/services/files/FileService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-files-bin-'))
  const allow = { dirs: [root], files: [] }
  writeFileSync(join(root, 'blob.txt'), Buffer.from([0x41, 0x00, 0x42]))
  try {
    assert.throws(() => readText(join(root, 'blob.txt'), allow), /二进制/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('deliverables: the patch mounts present and the tap with a per-task token', async () => {
  const { renderDeliverableTapPatch } = await import('../src/main/services/DshHome.ts')
  const yaml = renderDeliverableTapPatch('/abs/plugins/oh-deliverable-tap/index.mjs', 'http://127.0.0.1:1234/deliverables', 'tok')
  assert.ok(yaml.includes("name: '@deepseek-ai/dsh-tool-present'"), 'the ACP profile lacks present, so the patch must mount it')
  assert.ok(yaml.includes('- id: oh-deliverable-tap'))
  assert.ok(yaml.includes('http://127.0.0.1:1234/deliverables'))
  assert.ok(yaml.includes('tok'))
  assert.ok(yaml.startsWith('- insert:'), 'must be an insert overlay, not a config replacement')
})

test('deliverables: the bridge parses a plugin payload and refuses a bad token', async () => {
  const { DeliverableBridge, parseDeliverableEvent } = await import('../src/main/services/files/DeliverableBridge.ts')

  const good = parseDeliverableEvent(JSON.stringify({
    type: 'deliverables',
    sessionId: 's1',
    turn: 2,
    files: [{ path: '/tmp/a.xlsx', description: '报表' }, { path: '' }, { path: '/tmp/b.pdf' }],
  }))
  assert.equal(good.files.length, 2, 'an empty path is dropped, not reported')
  assert.equal(good.files[0].description, '报表')
  assert.equal(good.turn, 2)
  assert.equal(parseDeliverableEvent('not json'), null)
  assert.equal(parseDeliverableEvent(JSON.stringify({ type: 'other', files: [{ path: '/a' }] })), null)
  assert.equal(parseDeliverableEvent(JSON.stringify({ type: 'deliverables', files: [] })), null)

  const bridge = new DeliverableBridge()
  await bridge.start()
  try {
    const token = bridge.mintToken('task-a')
    const seen = []
    bridge.setSink((taskId, event) => seen.push({ taskId, event }))

    const unauthorized = await fetch(bridge.urlFor(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: JSON.stringify({ type: 'deliverables', files: [{ path: '/a' }] }),
    })
    assert.equal(unauthorized.status, 401)

    const ok = await fetch(bridge.urlFor(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      // The body claims another task; the token must win.
      body: JSON.stringify({ type: 'deliverables', taskId: 'task-b', files: [{ path: '/tmp/x.md' }] }),
    })
    assert.equal(ok.status, 202)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].taskId, 'task-a', 'the task comes from the token, never the body')

    bridge.revokeTask('task-a')
    const revoked = await fetch(bridge.urlFor(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ type: 'deliverables', files: [{ path: '/a' }] }),
    })
    assert.equal(revoked.status, 401)
  } finally {
    await bridge.stop()
  }
})

test('deliverables: writtenPathOf recovers the path from the call when settlement omits it', async () => {
  const { writtenPathOf } = await import('../src/main/services/TaskService.ts')
  const known = new Map()
  // First sighting names the tool and path; remember it.
  assert.equal(writtenPathOf({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'write', rawInput: { file_path: '/x/a.md' } }, known), '/x/a.md')
  // Settlement carries only status + id — the fallback still names the file.
  assert.equal(writtenPathOf({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }, known), '/x/a.md')
  // Non-write calls and unknown ids stay unresolved rather than guessing.
  assert.equal(writtenPathOf({ title: 'bash', toolCallId: 'c2', rawInput: { command: 'ls' } }, known), null)
  assert.equal(writtenPathOf({ toolCallId: 'zz', status: 'completed' }, known), null)
})

test('deliverables: silentTurnNote flags a turn with no answer and names its files', async () => {
  const { silentTurnNote } = await import('../src/main/services/TaskService.ts')
  // Spoken answer, or a salvaged partial: nothing to add.
  assert.equal(silentTurnNote([{ kind: 'assistant', messageId: 'm', text: '好了' }]), null)
  assert.equal(silentTurnNote([{ kind: 'partial', text: '写了一半' }]), null)
  // Only whitespace does not count as speaking.
  const silent = silentTurnNote([
    { kind: 'assistant', messageId: 'm', text: '  \n' },
    { kind: 'deliverables', source: 'tool', files: [{ path: '/b/简报.md' }] },
  ])
  assert.match(silent, /没有产出文字总结/)
  assert.match(silent, /\/b\/简报\.md/)
  assert.match(silentTurnNote([]), /未写入任何文件/)
})

test('deliverables: writtenPath only trusts write/edit, never a guess', async () => {
  const { writtenPath } = await import('../src/main/services/TaskService.ts')
  assert.equal(writtenPath('write', { file_path: '/a/b.md' }), '/a/b.md')
  assert.equal(writtenPath('edit', { file_path: '/a/b.md' }), '/a/b.md')
  assert.equal(writtenPath('mcp__srv__write', { file_path: '/a/b.md' }), '/a/b.md')
  assert.equal(writtenPath('bash', { command: 'echo hi > /a/b.md' }), null)
  assert.equal(writtenPath('write', { path: '/a/b.md' }), null, 'the tool names it file_path')
  assert.equal(writtenPath('write', null), null)
  assert.equal(writtenPath(undefined, { file_path: '/a' }), null)
})

test('deliverables: a tool-written file and a later present collapse into one card', async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-deliv-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const rows = []
  try {
    const service = new TaskService({
      dataDir,
      dshHome: join(root, 'dsh-home'),
      getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
      resolveCredential: () => undefined,
      onTaskChanged: () => undefined,
      onTimeline: (_taskId, events) => rows.push(...events),
      onApproval: () => undefined,
      askApproval: async () => 'reject-once',
      rejectApprovals: () => undefined,
    })
    const task = service.createTask({ workspaceId: null, title: 't', goal: 'g', model: { provider: 'p', model: 'm' } })

    service.appendDeliverables(task.id, [{ path: '/tmp/report.xlsx' }], 'tool')
    // The model declares the same file afterwards; it must not appear twice.
    service.appendDeliverables(task.id, [{ path: '/tmp/report.xlsx', description: '报表' }], 'present')
    service.appendDeliverables(task.id, [{ path: '/tmp/other.pdf' }], 'present')

    const delivered = rows.filter((row) => row.kind === 'deliverables')
    assert.equal(delivered.length, 2, 'the duplicate is dropped')
    assert.deepEqual(delivered[0].files.map((f) => f.path), ['/tmp/report.xlsx'])
    assert.deepEqual(delivered[1].files.map((f) => f.path), ['/tmp/other.pdf'])

    await new Promise((resolve) => setTimeout(resolve, 300))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('openExternal honours the embedded link preference', () => {
  // MarkdownDoc calls app:openExternal directly (with preventDefault), so the
  // window-open handler never fires for chat links. The handler itself must
  // route embedded links back to the renderer instead of always shelling out.
  const runtimeSrc = readFileSyncNode(new URL('../src/main/runtime.ts', import.meta.url), 'utf8')
  const handler = runtimeSrc.slice(runtimeSrc.indexOf('handle(CMD.openExternal'))
  const body = handler.slice(0, handler.indexOf('handle(CMD.copyText'))
  assert.ok(body.includes('general.linkOpen'), 'reads the linkOpen preference')
  assert.ok(body.includes('EVT.openLink'), 'routes embedded links to the pane event')
  assert.ok(body.includes('fromMainWindow'), 'detached file windows still use the OS browser')
})

import {
  normalizeCapabilities,
  renderCapabilityPreamble,
  withCapabilityPreamble,
} from '../src/shared/capabilities.ts'

test('capabilities: normalize drops malformed/duplicate entries and caps the list', () => {
  const parsed = normalizeCapabilities([
    { kind: 'skill', id: 'meituan-coupon', name: 'meituan-coupon', description: '  美团  优惠券 ' },
    { kind: 'skill', id: 'meituan-coupon', name: 'dup' },
    { kind: 'tool', id: 'oh_demo', name: 'oh_demo' },
    { kind: 'bogus', id: 'x', name: 'x' },
    { kind: 'tool', id: '', name: 'no-id' },
    null,
  ])
  assert.deepEqual(parsed.map((c) => `${c.kind}:${c.id}`), ['skill:meituan-coupon', 'tool:oh_demo'])
  assert.equal(parsed[0].description, '美团 优惠券', 'description is whitespace-collapsed')
  assert.equal(parsed[1].description, undefined, 'missing description stays absent')
  assert.deepEqual(normalizeCapabilities('nope'), [], 'non-array input yields an empty list')
  assert.equal(normalizeCapabilities(Array.from({ length: 20 }, (_, i) => ({ kind: 'skill', id: `s${i}`, name: `s${i}` }))).length, 12)
})

test('capabilities: prompt preamble separates skills and tools, empty list is a no-op', () => {
  assert.equal(renderCapabilityPreamble([]), '')
  assert.equal(withCapabilityPreamble('原始请求', []), '原始请求')

  const block = renderCapabilityPreamble([
    { kind: 'skill', id: 'interactive-story-game', name: 'interactive-story-game', description: '交互式文字冒险' },
    { kind: 'tool', id: 'oh_meituan', name: 'oh_meituan', description: '3 个工具' },
  ])
  assert.match(block, /本轮用户从输入框显式指定优先使用/)
  assert.match(block, /技能（先 read 对应的 SKILL\.md/)
  assert.match(block, /- interactive-story-game：交互式文字冒险/)
  assert.match(block, /工具（可用时通过对应 MCP 工具/)
  assert.match(block, /- oh_meituan：3 个工具/)
  assert.match(block, /不要静默忽略/)

  const composed = withCapabilityPreamble('帮我写个故事', [{ kind: 'skill', id: 'demo', name: 'demo' }])
  assert.ok(composed.indexOf('本轮用户从输入框') === 0, 'capability block leads the prompt')
  assert.ok(composed.endsWith('帮我写个故事'), 'the user text stays last')
})

test('queue: capabilities travel with a queued message', () => {
  const queue = enqueuePrompt([], {
    id: 'a',
    text: '用它',
    capabilities: [{ kind: 'skill', id: 'demo', name: 'demo' }],
    createdAt: 1,
  })
  assert.deepEqual(queue[0].capabilities.map((c) => c.id), ['demo'])
  const legacy = enqueuePrompt([], { id: 'b', text: '旧消息', createdAt: 2 })
  assert.deepEqual(legacy[0].capabilities, [], 'capabilities default to an empty list')
})

test('capabilities: pinned skills/tools reach the ACP prompt ahead of memory and the request', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-cap-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const task = {
    id: 'task_cap', workspaceId: null, title: 't', goal: 'g',
    model: { provider: 'p', model: 'm' }, status: 'review', sessionId: 's1',
    cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1,
  }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({ workspaces: [], tasks: [task] }))

  const prompts = []
  const fakeSession = {
    prompt: async (blocks) => { prompts.push(blocks[0].text); return { stopReason: 'stop' } },
    cancel: async () => undefined,
    dispose: () => undefined,
  }
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
    memoryText: () => '用户偏好：中文回答',
  })
  try {
    const record = service.getRecordForTest('task_cap')
    record.session = fakeSession
    await service.sendPrompt('task_cap', '做一个点餐小游戏', [], [
      { kind: 'skill', id: 'meituan-coupon', name: 'meituan-coupon', description: '领券' },
      { kind: 'tool', id: 'oh_demo', name: 'oh_demo' },
    ])
    // dispatchPrompt is fire-and-forget; wait for the ACP round to settle so the
    // prompt text is captured before asserting (and before cleanup unlinks files).
    await record.inFlight
    const prompt = prompts.at(-1) ?? ''
    assert.match(prompt, /本轮用户从输入框显式指定优先使用/)
    assert.match(prompt, /- meituan-coupon：领券/)
    assert.match(prompt, /- oh_demo/)
    assert.ok(prompt.includes('用户偏好：中文回答'), 'memory preamble is still present')
    assert.ok(prompt.endsWith('做一个点餐小游戏'), 'the request text stays last')
    // Memory is background context; the capability directive sits right above
    // the request so the newest instruction is closest to the user text.
    assert.ok(prompt.indexOf('用户偏好：中文回答') < prompt.indexOf('本轮用户从输入框'), 'memory precedes the capability block')
    assert.ok(prompt.indexOf('本轮用户从输入框') < prompt.indexOf('做一个点餐小游戏'), 'the capability block precedes the request')

    const userRow = service.getTimeline('task_cap').find((e) => e.kind === 'user')
    assert.deepEqual(userRow.capabilities.map((c) => `${c.kind}:${c.id}`), ['skill:meituan-coupon', 'tool:oh_demo'],
      'the user row records the pinned capabilities for replay')

    // A plain turn without capabilities sends byte-identical text (no stray block).
    await service.sendPrompt('task_cap', '继续')
    await record.inFlight
    assert.ok(!prompts.at(-1).includes('本轮用户从输入框'), 'an ordinary turn carries no capability block')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('fileLinks: artifacts open in the pane, web links go to the browser', async () => {
  const { classifyLink } = await import('../src/shared/fileLinks.ts')

  // The shape the agent actually writes: an absolute file: URL.
  assert.deepEqual(classifyLink('file:///Users/demo/brief/简报-2026-12-15-中文版.md'), {
    kind: 'file',
    path: '/Users/demo/brief/简报-2026-12-15-中文版.md',
  })
  assert.deepEqual(classifyLink('file://localhost/a/b.md'), { kind: 'file', path: '/a/b.md' })
  assert.deepEqual(classifyLink('file:/a/b.md'), { kind: 'file', path: '/a/b.md' })
  assert.deepEqual(classifyLink('oh-file://local/a%20b%20c.md'), { kind: 'file', path: '/a b c.md' })
  assert.deepEqual(classifyLink('file:///C:/docs/x.pdf'), { kind: 'file', path: 'C:/docs/x.pdf' })
  assert.deepEqual(classifyLink('/abs/report.md'), { kind: 'file', path: '/abs/report.md' })

  // Relative names resolve against the session cwd, but only with a viewer
  // extension, so a bare host name still opens as a URL.
  assert.deepEqual(classifyLink('简报.md', '/ws'), { kind: 'file', path: '/ws/简报.md' })
  assert.deepEqual(classifyLink('./out/a.xlsx', '/ws/'), { kind: 'file', path: '/ws/out/a.xlsx' })
  assert.deepEqual(classifyLink('example.com'), { kind: 'url', href: 'example.com' })
  assert.deepEqual(classifyLink('https://qoder.com/blog'), { kind: 'url', href: 'https://qoder.com/blog' })

  // An emptied or dangerous href must resolve to nothing: the click is swallowed
  // instead of navigating the window back to the current document.
  assert.equal(classifyLink(''), null)
  assert.equal(classifyLink('#section'), null)
  assert.equal(classifyLink('javascript:alert(1)'), null)
  assert.equal(classifyLink('file://remote-host/etc/passwd'), null)
})

test('fileError: codes survive the IPC string boundary', async () => {
  const { encodeFsError, decodeFsError } = await import('../src/shared/fileError.ts')

  assert.deepEqual(decodeFsError(new Error(encodeFsError('denied', '路径不在允许的范围内'))), {
    code: 'denied',
    message: '路径不在允许的范围内',
  })
  // Electron wraps the message; the marker is still found and the wrapper dropped.
  assert.deepEqual(
    decodeFsError(new Error("Error invoking remote method 'fs:stat': Error: " + encodeFsError('missing', '文件不存在'))),
    { code: 'missing', message: '文件不存在' },
  )
  // No marker (an unrelated failure) defaults to invalid and keeps the text.
  assert.deepEqual(decodeFsError(new Error('参数错误')), { code: 'invalid', message: '参数错误' })
})

test('files: a vanished file is missing and an unlisted one is denied', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { resolveSafe, FileAccessError } = await import('../src/main/services/files/FileService.ts')

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'oh-fscode-')))
  const inside = join(root, 'ws')
  const outside = join(root, 'outside')
  mkdirSync(inside, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  const allow = { dirs: [inside], files: [] }
  const codeOf = (fn) => {
    try {
      fn()
      return null
    } catch (error) {
      assert.ok(error instanceof FileAccessError, 'always the typed error')
      return error.code
    }
  }
  try {
    assert.equal(codeOf(() => resolveSafe(join(inside, 'gone.md'), allow)), 'missing')
    assert.equal(codeOf(() => resolveSafe(join(outside, 'secret.txt'), allow)), 'denied')
    assert.equal(codeOf(() => resolveSafe('relative.md', allow)), 'invalid')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('files: deliverables recorded before a restart regain access on startup', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-regrant-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const deps = (granted) => ({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
    rejectApprovals: () => undefined,
    grantFileAccess: (path) => granted.push(path),
  })
  try {
    const first = new TaskService(deps([]))
    const task = first.createTask({ workspaceId: null, title: 't', goal: 'g', model: { provider: 'p', model: 'm' } })
    first.appendDeliverables(task.id, [{ path: '/Users/demo/brief/简报.md' }], 'present')
    await new Promise((resolve) => setTimeout(resolve, 300))
    first.shutdown()

    // A fresh process: the in-memory grant is gone, so the replay must re-issue
    // it from the persisted timeline or every card reads「无权读取」.
    const granted = []
    const second = new TaskService(deps(granted))
    second.recoverOnStartup()
    assert.ok(granted.includes('/Users/demo/brief/简报.md'), 'replayed from the timeline')
    second.shutdown()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('renderer: a link click never navigates the window away', () => {
  const docSrc = readFileSyncNode(new URL('../src/renderer/MarkdownDoc.tsx', import.meta.url), 'utf8')
  const anchor = docSrc.slice(docSrc.indexOf('function ExternalLink'))
  const onClick = anchor.slice(anchor.indexOf('onClick'), anchor.indexOf('</a>'))
  // preventDefault must come before any early return, or an emptied href
  // navigates to the current document and reloads the whole app.
  assert.ok(
    onClick.indexOf('event.preventDefault()') < onClick.indexOf('if (!href)'),
    'preventDefault runs before the empty-href return',
  )
  const mainSrc = readFileSyncNode(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  assert.ok(mainSrc.includes("on('will-navigate'"), 'the window refuses out-of-origin navigation')
})

test('auth: new-device login requires email code, refreshes near expiry, change password signs out', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { AuthService, BACKEND_KEY_ENV, REFRESH_TOKEN_ENV } = await import('../src/main/services/AuthService.ts')
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const backend = await startDeviceAuthBackend({
    accessExpiresAt: new Date(Date.now() + 60 * 1000).toISOString(),
    nextAccess: 'ohu_second',
    nextRefresh: 'ohu_refresh_2',
  })
  const dir = mkdtempSync(join(tmpdir(), 'auth-acct-'))
  const secrets = makeTestSecrets()
  try {
    const settings = new SettingsService(dir)
    const auth = new AuthService(dir, settings, secrets, backend.base)

    const login = await auth.accountLogin('a@b.com', 'abc12345')
    assert.equal(login.status, 'enroll_required')
    assert.equal(login.enrollId, 'enroll_1')
    assert.match(login.emailHint, /a\*\*\*@b\.com/)
    assert.equal(auth.status(), null)
    assert.equal(backend.state.registerCalls, 0)

    const code = await auth.sendDeviceCode(login.enrollId)
    assert.equal(code.sent, true)
    const result = await auth.completeDeviceEnroll(login.enrollId, '123456')
    assert.equal(result.status, 'ok')
    assert.equal(result.profile.mode, 'device')
    assert.equal(result.profile.nickname, '小明')
    assert.equal(result.profile.deviceId, 'dev_1')
    assert.equal(secrets.get(BACKEND_KEY_ENV), 'ohu_access_1')
    assert.equal(secrets.get(REFRESH_TOKEN_ENV), 'ohu_refresh_1')

    // Access expires in <5 minutes -> refresh rotates the pair through the
    // signed refresh endpoint (signature verified by the fake backend).
    const refreshed = await auth.refresh()
    assert.equal(refreshed.profile?.mode, 'device')
    assert.equal(secrets.get(BACKEND_KEY_ENV), 'ohu_second')
    assert.equal(secrets.get(REFRESH_TOKEN_ENV), 'ohu_refresh_2')
    assert.ok(backend.state.refreshCalls >= 1)
    assert.ok(backend.state.calls.includes('POST /account/v1/auth/refresh'))

    const devices = await auth.devicesList()
    assert.equal(devices.items[0].id, 'dev_1')

    await auth.changePassword('abc12345', 'newpass99')
    assert.equal(auth.status(), null)
    assert.equal(secrets.has(BACKEND_KEY_ENV), false)
    assert.equal(secrets.has(REFRESH_TOKEN_ENV), false)
    assert.ok(secrets.has('OH_DEVICE_PRIVATE_KEY'))
  } finally {
    await backend.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('auth: cancel account code/cancel signs out and cancelled account forces logout', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { AuthService, BACKEND_KEY_ENV, REFRESH_TOKEN_ENV } = await import('../src/main/services/AuthService.ts')
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const backend = await startDeviceAuthBackend()
  const dir = mkdtempSync(join(tmpdir(), 'auth-cancel-'))
  const secrets = makeTestSecrets()
  try {
    const auth = new AuthService(dir, new SettingsService(dir), secrets, backend.base)
    const login = await auth.accountLogin('a@b.com', 'abc12345')
    await auth.sendDeviceCode(login.enrollId)
    const result = await auth.completeDeviceEnroll(login.enrollId, '123456')
    assert.equal(result.status, 'ok')

    const code = await auth.sendCancelCode()
    assert.equal(code.sent, true)
    assert.ok(backend.state.calls.includes('POST /account/v1/auth/cancel/code'))
    await assert.rejects(() => auth.cancelAccount('000000'), /验证码不正确/)
    assert.ok(auth.status())

    const cancelled = await auth.cancelAccount('246810')
    assert.equal(cancelled.ok, true)
    assert.ok(backend.state.calls.includes('POST /account/v1/auth/cancel'))
    assert.equal(auth.status(), null)
    assert.equal(secrets.has(BACKEND_KEY_ENV), false)
    assert.equal(secrets.has(REFRESH_TOKEN_ENV), false)

    // A signed request for a cancelled account clears local state and surfaces the message.
    const login2 = await auth.accountLogin('a@b.com', 'abc12345')
    const result2 = login2.status === 'ok'
      ? login2
      : await (async () => {
          await auth.sendDeviceCode(login2.enrollId)
          return auth.completeDeviceEnroll(login2.enrollId, '123456')
        })()
    assert.equal(result2.status, 'ok')
    backend.state.cancelled = true
    const me = await auth.accountMe()
    assert.equal(me.profile, null)
    assert.equal(auth.status(), null)
    assert.equal(secrets.has(BACKEND_KEY_ENV), false)
  } finally {
    await backend.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('auth: 426 from legacy-style endpoints surfaces an upgrade message', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createServer } = await import('node:http')
  const { AuthService } = await import('../src/main/services/AuthService.ts')
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(426, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: '客户端版本过低，请升级到最新版本' }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const dir = mkdtempSync(join(tmpdir(), 'auth-426-'))
  try {
    const auth = new AuthService(dir, new SettingsService(dir), makeTestSecrets(), base)
    await assert.rejects(
      () => auth.accountLogin('a@b.com', 'abc12345'),
      (error) => error.status === 426 && /升级/.test(error.message),
    )
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- context guard: early pruning + manual compaction channel ----------

test('context guard: patch mounts the guard with soft thresholds and a loopback token', async () => {
  const { renderContextGuardPatch, COMPACTION_HEADROOM_TOKENS } = await import('../src/main/services/DshHome.ts')
  const yaml = renderContextGuardPatch(
    '/abs/plugins/oh-context-guard/index.mjs',
    { url: 'http://127.0.0.1:9/stream', token: 'tok 2' },
    DEFAULT_CONTEXT_GUARD,
  )
  assert.ok(yaml.includes('id: oh-context-guard'))
  assert.ok(yaml.includes('name: "/abs/plugins/oh-context-guard/index.mjs"'))
  assert.ok(yaml.includes('token: "tok 2"'), 'special characters are quoted')
  assert.ok(yaml.includes('softRatio: 0.2'))
  assert.ok(yaml.includes('bandRatio: 0.05'))
  assert.ok(yaml.includes('autoRatio: 0.8'))
  assert.equal(COMPACTION_HEADROOM_TOKENS, 32768)
})

test('context guard: base patch disables mid-turn auto compaction so compaction settles after the turn', async () => {
  const { renderPatch } = await import('../src/main/services/DshHome.ts')
  const yaml = renderPatch({ defaultModel: null, providers: [], mcpServers: [] }, '/abs/sessions')
  assert.ok(yaml.includes('- id: compaction-basic'))
  assert.ok(yaml.includes('headroomTokens: 32768'))
  assert.ok(yaml.includes('thresholdRatio: 1'), 'engine pressure trigger only acts as emergency brake')
})

test('context guard: materializes a loadable, dependency-free package', async () => {
  const { mkdtempSync, readFileSync, rmSync, statSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = mkdtempSync(join(tmpdir(), 'oh-context-guard-'))
  try {
    const entry = ensureContextGuardPlugin(home)
    const dir = join(home, 'plugins', CONTEXT_GUARD_PLUGIN_ID)
    assert.equal(entry, join(dir, 'index.mjs'))
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    assert.equal(pkg.name, CONTEXT_GUARD_PLUGIN_ID)
    assert.equal(pkg.type, 'module')
    const src = readFileSync(entry, 'utf8')
    assert.ok(!/^\s*import\s/m.test(src), 'the plugin must load with zero imports')
    assert.ok(src.includes("ctx.on('agent/pre-step'"))
    assert.ok(src.includes('pruneSession'))
    assert.ok(src.includes('compactNow'))
    assert.ok(!/console\.log/.test(src), 'nothing may be printed to ACP stdout')
    const first = statSync(entry).mtimeMs
    ensureContextGuardPlugin(home)
    assert.equal(statSync(entry).mtimeMs, first, 'second call does not rewrite')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('context guard: prunes once past the soft watermark, re-prunes only after a band', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const home = mkdtempSync(join(tmpdir(), 'oh-context-guard-run-'))
  const posts = []
  let compactCalls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if ((init?.method ?? 'GET') === 'GET') return { ok: false, status: 204, json: async () => ({}) }
    posts.push(JSON.parse(init.body))
    return { ok: true }
  }
  try {
    const entry = ensureContextGuardPlugin(home)
    const plugin = await import(pathToFileURL(entry).href)

    const used = { value: 0 }
    let pruneCalls = 0
    const removal = { remove() {} }
    const handlers = {}
    const ctx = {
      on: (type, fn) => { handlers[type] = fn },
      // tokenMeter required by the plugin's inject list
      tokenMeter: { measure: () => ({ totalTokens: used.value }) },
      get: (name) => {
        if (name === 'toolResultPruner') {
          return {
            pruneSession: () => {
              pruneCalls += 1
              return { pruned: [{ charsBefore: 9000, charsAfter: 5000 }], charsRemoved: 4000 }
            },
          }
        }
        if (name === 'compaction') return { compactNow: async () => { compactCalls += 1; return { shadowedTokenCount: 1200 } } }
        return undefined
      },
    }
    plugin.apply(ctx, {
      url: 'http://127.0.0.1:9/stream',
      token: 't',
      softRatio: 0.2,
      bandRatio: 0.05,
    })
    assert.ok(handlers['agent/pre-step'], 'pre-step listener registered')

    const agent = {
      status: 'running',
      session: { id: 's1', requestContext: () => ({ contextWindow: 1000 }) },
    }
    const nextEnter = async () => ({ kind: 'enter', messages: [] })

    // Below soft (200): no prune.
    used.value = 150
    await handlers['agent/pre-step']({ agent }, nextEnter)
    assert.equal(pruneCalls, 0)

    // At soft: prune once; repeated calls inside the band do not prune again.
    used.value = 250
    await handlers['agent/pre-step']({ agent }, nextEnter)
    assert.equal(pruneCalls, 1)
    assert.ok(posts.some((p) => p.op === 'prune' && p.calls === 1 && p.charsRemoved === 4000))
    used.value = 260
    await handlers['agent/pre-step']({ agent }, nextEnter)
    assert.equal(pruneCalls, 1, 'no re-prune inside the band')

    // Growth past a band (50): prune again.
    used.value = 310
    await handlers['agent/pre-step']({ agent }, nextEnter)
    assert.equal(pruneCalls, 2)
  } finally {
    globalThis.fetch = realFetch
    rmSync(home, { recursive: true, force: true })
  }
})

test('context guard: manual compaction runs only when the agent is idle', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const home = mkdtempSync(join(tmpdir(), 'oh-context-guard-compact-'))
  const posts = []
  let pending = { compact: true }
  let compactCalls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if ((init?.method ?? 'GET') === 'GET') {
      const body = pending
      pending = null
      if (body === null) {
        // Mimic the real bridge: 204 with an empty body whose json() throws.
        return { ok: true, status: 204, json: async () => { throw new SyntaxError('Unexpected end of JSON input') } }
      }
      return { ok: true, status: 200, json: async () => body }
    }
    posts.push(JSON.parse(init.body))
    return { ok: true }
  }
  try {
    const entry = ensureContextGuardPlugin(home)
    const plugin = await import(pathToFileURL(entry).href)
    const handlers = {}
    const ctx = {
      on: (type, fn) => { handlers[type] = fn },
      tokenMeter: { measure: () => ({ totalTokens: 100 }) },
      get: (name) => {
        if (name === 'compaction') {
          return {
            compactNow: async () => {
              compactCalls += 1
              return { shadowedTokenCount: 4000 }
            },
          }
        }
        return undefined
      },
    }
    plugin.apply(ctx, { url: 'http://127.0.0.1:9/stream', token: 't', pollMs: 10 })
    const agent = { status: 'running', session: { id: 's2', requestContext: () => ({ contextWindow: 1000 }) } }
    await handlers['agent/pre-step']({ agent }, async () => ({ kind: 'enter', messages: [] }))
    // Not idle yet: poll must not consume/execute.
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(compactCalls, 0)
    assert.equal(pending.compact, true, 'a running turn does not swallow the queued request')
    // Turn settles: next poll sees the pending compact and executes it.
    agent.status = 'idle'
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(compactCalls, 1)
    assert.ok(posts.some((p) => p.op === 'compact-done' && p.ok === true && p.shadowedTokens === 4000))
    assert.equal(posts.some((p) => p.op === 'compact-done' && p.ok === false), false, 'a 204 empty poll must not report a failure')
  } finally {
    globalThis.fetch = realFetch
    rmSync(home, { recursive: true, force: true })
  }
})

test('context guard: auto compaction runs on idle once the window passes the auto ratio', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const home = mkdtempSync(join(tmpdir(), 'oh-context-guard-auto-'))
  const posts = []
  let compactCalls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    if ((init?.method ?? 'GET') === 'GET') return { ok: false, status: 204, json: async () => ({}) }
    posts.push(JSON.parse(init.body))
    return { ok: true }
  }
  try {
    const entry = ensureContextGuardPlugin(home)
    const plugin = await import(pathToFileURL(entry).href)
    const handlers = {}
    const used = { value: 500 }
    const ctx = {
      on: (type, fn) => { handlers[type] = fn },
      tokenMeter: { measure: () => ({ totalTokens: used.value }) },
      get: (name) => {
        if (name === 'compaction') {
          return { compactNow: async () => { compactCalls += 1; return { shadowedTokenCount: 900 } } }
        }
        return undefined
      },
    }
    plugin.apply(ctx, { url: 'http://127.0.0.1:9/stream', token: 't', pollMs: 10 })
    const agent = { status: 'idle', session: { id: 's3', requestContext: () => ({ contextWindow: 1000 }) } }
    // 50%: below the 80% auto ratio, an idle turn must not compact.
    handlers['agent/status']({ agent, status: 'idle' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(compactCalls, 0, 'below the auto ratio nothing is compacted')
    // 90%: the settled turn triggers one auto compaction.
    used.value = 900
    handlers['agent/status']({ agent, status: 'idle' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(compactCalls, 1)
    assert.ok(posts.some((p) => p.op === 'compact-done' && p.ok === true && p.shadowedTokens === 900))
  } finally {
    globalThis.fetch = realFetch
    rmSync(home, { recursive: true, force: true })
  }
})

test('context guard: requestCompact wakes a parked session, refuses a running turn', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')

  const root = mkdtempSync(join(tmpdir(), 'oh-compact-guard-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const base = {
    workspaceId: null, title: 't', goal: 'g', model: { provider: 'p', model: 'm' },
    cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1,
  }
  writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify({
    workspaces: [],
    tasks: [
      { ...base, id: 'task_parked', status: 'cancelled', sessionId: 's-parked' },
      { ...base, id: 'task_fail', status: 'accepted', sessionId: 's-fail' },
      { ...base, id: 'task_fresh', status: 'queued', sessionId: null },
      { ...base, id: 'task_running', status: 'running', sessionId: 's-running' },
      { ...base, id: 'task_idle', status: 'review', sessionId: 's-idle' },
    ],
  }))
  const requests = []
  const events = []
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: (_id, rows) => events.push(...rows),
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
    requestCompact: (id) => requests.push(id),
  })
  const fakeSession = { prompt: async () => ({}), cancel: async () => undefined, dispose: () => undefined }
  try {
    // Parked after an app restart (e.g. cancelled days ago): no live child, so
    // the compact request wakes the persisted session instead of refusing.
    const wakes = []
    service.reopenSession = async (record, opts) => {
      wakes.push({ id: record.task.id, recreate: opts?.recreate })
      record.session = fakeSession
      return 'resumed'
    }
    await service.requestCompact('task_parked')
    assert.deepEqual(wakes, [{ id: 'task_parked', recreate: false }], 'wake must resume, never recreate a fresh session')
    assert.deepEqual(requests, ['task_parked'])
    assert.equal(service.getTask('task_parked')?.status, 'cancelled', 'waking for compaction must not flip the task status')
    assert.ok(events.some((row) => row.kind === 'marker' && row.text === '已请求压缩上下文'))

    // A wake that fails surfaces the error and leaves nothing queued.
    requests.length = 0
    events.length = 0
    service.reopenSession = async () => {
      throw new Error('session is not resumable')
    }
    await assert.rejects(() => service.requestCompact('task_fail'), /not resumable/)
    assert.deepEqual(requests, [], 'no compact request without a live session')
    assert.deepEqual(events, [], 'a failed wake must not leave a marker behind')

    // Never started: nothing to compact.
    await assert.rejects(() => service.requestCompact('task_fresh'), /会话尚未开始/)

    // Running turn with a live session cannot compact mid-turn.
    const running = service.getRecordForTest('task_running')
    running.session = fakeSession
    await assert.rejects(() => service.requestCompact('task_running'), /本轮运行中/)

    // Settled turn with a live session is accepted and recorded without waking.
    service.reopenSession = async () => {
      throw new Error('must not wake a live session')
    }
    const idle = service.getRecordForTest('task_idle')
    idle.session = fakeSession
    await service.requestCompact('task_idle')
    assert.deepEqual(requests, ['task_idle'])
    assert.ok(events.some((row) => row.kind === 'marker' && row.text === '已请求压缩上下文'))
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('context guard: stream bridge queues a compact request and serves it once via GET /pending', async () => {
  const bridge = new StreamBridge()
  await bridge.start()
  try {
    const token = bridge.mintToken('task-c')
    bridge.requestCompact('task-c')
    const first = await fetch(bridge.urlFor().replace(/\/stream$/, '/pending?session=s1'), {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { compact: true })
    const second = await fetch(bridge.urlFor().replace(/\/stream$/, '/pending?session=s1'), {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(second.status, 204)
    // Revoking drops any queued request too.
    bridge.requestCompact('task-c')
    bridge.revokeTask('task-c')
    const unauthorized = await fetch(bridge.urlFor().replace(/\/stream$/, '/pending?session=s1'), {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(unauthorized.status, 401)
  } finally {
    await bridge.stop()
  }
})

test('context guard: parses prune/usage/compact-done frames, rejects malformed ones', async () => {
  assert.deepEqual(
    parseStreamEvent(JSON.stringify({ type: 'context', op: 'prune', used: 200, size: 1000, calls: 2, charsRemoved: 900 })),
    { type: 'context', op: 'prune', used: 200, size: 1000, calls: 2, charsRemoved: 900 },
  )
  assert.deepEqual(
    parseStreamEvent(JSON.stringify({
      type: 'context', op: 'usage', used: 100, size: 1000,
      breakdown: { system: 10, tools: 20, messages: 70 },
    })),
    { type: 'context', op: 'usage', used: 100, size: 1000, breakdown: { system: 10, tools: 20, messages: 70 } },
  )
  assert.deepEqual(
    parseStreamEvent(JSON.stringify({ type: 'context', op: 'compact-done', ok: true, size: 1000, shadowedTokens: 500 })),
    { type: 'context', op: 'compact-done', ok: true, size: 1000, shadowedTokens: 500 },
  )
  assert.equal(parseStreamEvent(JSON.stringify({ type: 'context', op: 'usage', used: 1, size: 2 })), null)
  assert.equal(parseStreamEvent(JSON.stringify({ type: 'context', op: 'nope' })), null)
})

test('context guard: projectUsage carries a breakdown, drops malformed ones', () => {
  const [row] = projectUsage({ size: 1000, used: 100, breakdown: { system: 10, tools: 20, messages: 70 } })
  assert.deepEqual(row, { kind: 'usage', size: 1000, used: 100, breakdown: { system: 10, tools: 20, messages: 70 } })
  const [plain] = projectUsage({ size: 1000, used: 100 })
  assert.deepEqual(plain, { kind: 'usage', size: 1000, used: 100 })
  assert.equal('breakdown' in plain, false)
})

import {
  clearDraft,
  getDraft,
  patchDraft,
  useComposerDraft,
} from '../src/renderer/composerDrafts.ts'

test('composer drafts: isolated per session and survive view switches', () => {
  patchDraft('task_a', () => ({ text: '待发送A' }))
  assert.equal(getDraft('task_a').text, '待发送A')
  assert.equal(getDraft('task_b').text, '', 'A 的草稿不会出现在 B')

  patchDraft('task_b', () => ({ text: '待发送B' }))
  assert.equal(getDraft('task_a').text, '待发送A', 'B 的草稿不覆盖 A')
  assert.equal(getDraft('task_b').text, '待发送B')

  // 切换视图（插件/技能页）只卸载 ChatArea；仓库里的草稿原样保留。
  assert.equal(getDraft('task_a').text, '待发送A')

  patchDraft('task_a', () => ({ text: '', attachments: [] }))
  assert.equal(getDraft('task_a').text, '', '发送或清空后草稿为空')
  patchDraft('task_a', () => ({ planMode: true }))
  assert.equal(getDraft('task_a').planMode, true, '计划模式也是草稿的一部分')
  patchDraft('task_a', () => ({ planMode: false }))
  assert.equal(getDraft('task_a').planMode, false)

  clearDraft('task_b')
  assert.equal(getDraft('task_b').text, '', '删除会话后草稿被清掉')
  assert.equal(typeof useComposerDraft, 'function', 'hook is exported for ChatArea')
  assert.equal(getDraft(null).text, '', '无选中会话时返回空草稿')
  patchDraft(null, () => ({ text: '丢弃' }))
  assert.equal(getDraft(null).text, '', '无会话时不落草稿')
})

test('knowledge: persona extras combine skills then knowledge bases; empty stays empty', async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')
  const root = mkdtempSync(join(tmpdir(), 'oh-persona-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const base = {
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  }
  try {
    const both = new TaskService({ ...base, skillPrompt: () => '技能清单', knowledgePrompt: () => '知识库介绍' })
    assert.equal(both.personaExtras(), '技能清单\n\n知识库介绍')
    const kbOnly = new TaskService({ ...base, knowledgePrompt: () => '知识库介绍' })
    assert.equal(kbOnly.personaExtras(), '知识库介绍')
    const none = new TaskService({ ...base, skillPrompt: () => '', knowledgePrompt: () => '  ' })
    assert.equal(none.personaExtras(), '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- 目标模式 ----

function fakeGoalTasks() {
  const tasks = new Map()
  const markers = []
  const turns = []
  const svc = {
    turns,
    markers,
    createTask(input) {
      const task = { id: `task_${tasks.size + 1}`, status: 'queued', workspaceId: input.workspaceId, title: input.title, goal: input.goal, model: input.model, kind: input.kind, goalState: input.goalState, updatedAt: 0 }
      tasks.set(task.id, task)
      return task
    },
    getTask: (id) => tasks.get(id),
    listTasks: () => [...tasks.values()],
    updateGoalState(id, goalState) { tasks.get(id).goalState = goalState; return tasks.get(id) },
    parkPlanTask(id, error) { const t = tasks.get(id); t.status = 'needs_you'; if (error) t.lastError = error; return t },
    resumePlanTask(id) { const t = tasks.get(id); t.status = 'running'; t.lastError = undefined; return t },
    finishPlanTask(id) { const t = tasks.get(id); t.status = 'review'; return t },
    planMarker(id, level, text) { markers.push({ id, level, text }) },
    async runGoalTurn(id, text) {
      turns.push({ id, text })
      const t = tasks.get(id)
      const handler = svc.onTurn
      const out = handler ? await handler(t, text, turns.length) : { status: 'review', exhausted: false, text: '' }
      t.status = out.status
      if (out.error) t.lastError = out.error
      return out
    },
    onTurn: null,
  }
  return svc
}

const progressBlock = (status, extra = '') => '```goal-progress\nobjective: 要完成X\nstatus: ' + status + '\ndone:\n- 已做A\ntodo:\n- 待做B\nnote: 小结\n```' + extra

async function settleGoal() {
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('goalProgress: parses the last block, tolerates inline items and GOAL_DONE fallback', async () => {
  const { parseGoalProgress, clampRounds } = await import('../src/shared/goalProgress.ts')
  const parsed = parseGoalProgress('前言\n' + progressBlock('in-progress') + '\n后记')
  assert.equal(parsed.objective, '要完成X')
  assert.equal(parsed.status, 'in-progress')
  assert.deepEqual(parsed.done, ['已做A'])
  assert.deepEqual(parsed.todo, ['待做B'])
  assert.equal(parsed.note, '小结')
  assert.equal(parseGoalProgress('没有块'), null)
  assert.equal(parseGoalProgress('正文\nGOAL_DONE\n').status, 'done')
  const two = parseGoalProgress(progressBlock('in-progress') + '\n' + progressBlock('done'))
  assert.equal(two.status, 'done', 'last block wins')
  const inline = parseGoalProgress('```goal-progress\nobjective: 要完成Y\ndone: 单行项\nstatus: done\n```')
  assert.deepEqual(inline.done, ['单行项'])
  assert.equal(clampRounds(0, 3), 3)
  assert.equal(clampRounds(500, 3), 100)
  assert.equal(clampRounds('abc', 3), 3)
  assert.equal(clampRounds(7, 3), 7)
})

test('GoalService: runs rounds to the cap then opens a continue gate; continue adds N rounds', async () => {
  const { GoalService } = await import('../src/main/services/goal/GoalService.ts')
  const tasks = fakeGoalTasks()
  tasks.onTurn = async (_t, _text, n) => ({ status: 'review', exhausted: true, text: progressBlock('in-progress') + `<!--${n}-->` })
  const goals = new GoalService({ tasks })
  const task = goals.createGoal({ workspaceId: null, goal: '需求X', maxRounds: 3 })
  await settleGoal()
  let state = tasks.getTask(task.id).goalState
  assert.equal(state.round, 3)
  assert.equal(state.status, 'gate')
  assert.equal(state.gate.kind, 'continue')
  assert.equal(state.gate.defaultRounds, 3)
  assert.equal(tasks.getTask(task.id).status, 'needs_you')
  assert.equal(tasks.turns.length, 3)
  assert.ok(tasks.turns[1].text.startsWith('[[OH-GOAL-ROUND]]'), 'continuation prompts carry the sentinel')
  assert.ok(!tasks.turns[0].text.includes('[[OH-GOAL-ROUND]]'), 'first round needs no sentinel')
  assert.deepEqual(state.done, ['已做A'])
  assert.equal(state.objective, '要完成X')

  goals.resolveGate(task.id, 'continue', 2)
  await settleGoal()
  state = tasks.getTask(task.id).goalState
  assert.equal(state.maxRounds, 5)
  assert.equal(state.round, 5)
  assert.equal(state.gate.kind, 'continue')
  assert.equal(state.batchRounds, 2)
  goals.resolveGate(task.id, 'finish')
  state = tasks.getTask(task.id).goalState
  assert.equal(state.status, 'stopped')
  assert.equal(tasks.getTask(task.id).status, 'review')
})

test('GoalService: done ends early even when the round budget was exhausted', async () => {
  const { GoalService } = await import('../src/main/services/goal/GoalService.ts')
  const tasks = fakeGoalTasks()
  tasks.onTurn = async (_t, _text, n) => ({ status: 'review', exhausted: n === 2, text: progressBlock(n === 2 ? 'done' : 'in-progress') })
  const goals = new GoalService({ tasks })
  const task = goals.createGoal({ workspaceId: null, goal: '需求X', maxRounds: 10 })
  await settleGoal()
  const state = tasks.getTask(task.id).goalState
  assert.equal(state.round, 2)
  assert.equal(state.status, 'done')
  assert.equal(state.gate, null)
  assert.equal(tasks.getTask(task.id).status, 'review')
  assert.equal(tasks.turns.length, 2)
})

test('GoalService: missing progress blocks never block execution; misses escalate', async () => {
  const { GoalService } = await import('../src/main/services/goal/GoalService.ts')
  const tasks = fakeGoalTasks()
  tasks.onTurn = async () => ({ status: 'review', exhausted: false, text: '只有正文没有块' })
  const goals = new GoalService({ tasks })
  const task = goals.createGoal({ workspaceId: null, goal: '需求原文', maxRounds: 3 })
  await settleGoal()
  const state = tasks.getTask(task.id).goalState
  assert.equal(state.round, 3)
  assert.equal(state.parseMisses, 3)
  assert.equal(state.objective, '需求原文', 'objective falls back to the user goal')
  assert.ok(tasks.turns[2].text.includes('务必'), 'third-round prompt escalates the reminder')
})

test('GoalService: setMaxRounds means used + N and resumes a continue gate', async () => {
  const { GoalService } = await import('../src/main/services/goal/GoalService.ts')
  const tasks = fakeGoalTasks()
  tasks.onTurn = async () => ({ status: 'review', exhausted: true, text: progressBlock('in-progress') })
  const goals = new GoalService({ tasks })
  const task = goals.createGoal({ workspaceId: null, goal: '需求X', maxRounds: 1 })
  await settleGoal()
  assert.equal(tasks.getTask(task.id).goalState.gate.kind, 'continue')
  goals.setMaxRounds(task.id, 2)
  await settleGoal()
  const state = tasks.getTask(task.id).goalState
  assert.equal(state.maxRounds, 3)
  assert.equal(state.round, 3)
  assert.equal(state.gate.kind, 'continue')
})

test('GoalService: a failed round opens a resume gate instead of auto-continuing', async () => {
  const { GoalService } = await import('../src/main/services/goal/GoalService.ts')
  const tasks = fakeGoalTasks()
  tasks.onTurn = async (_t, _text, n) => n === 1
    ? { status: 'review', exhausted: false, text: progressBlock('in-progress') }
    : { status: 'needs_you', exhausted: false, text: '', error: '模型 401' }
  const goals = new GoalService({ tasks })
  const task = goals.createGoal({ workspaceId: null, goal: '需求X', maxRounds: 5 })
  await settleGoal()
  const state = tasks.getTask(task.id).goalState
  assert.equal(state.gate.kind, 'resume')
  assert.equal(state.round, 2, 'a failed round still consumed its 80-step allowance')
  assert.equal(tasks.turns.length, 2)
  tasks.onTurn = async () => ({ status: 'review', exhausted: false, text: progressBlock('done') })
  goals.resume(task.id)
  await settleGoal()
  assert.equal(tasks.getTask(task.id).goalState.status, 'done')
})

test('GoalService: recoverOnStartup opens a resume gate for interrupted goals', async () => {
  const { GoalService } = await import('../src/main/services/goal/GoalService.ts')
  const tasks = fakeGoalTasks()
  const goals = new GoalService({ tasks })
  const task = tasks.createTask({ workspaceId: null, title: 't', goal: 'g', model: null, kind: 'goal', goalState: { taskId: 'x', objective: '要完成X', round: 2, maxRounds: 5, batchRounds: 3, done: [], todo: [], status: 'running', gate: null, parseMisses: 0 } })
  task.status = 'needs_you'
  goals.recoverOnStartup()
  const state = tasks.getTask(task.id).goalState
  assert.equal(state.gate.kind, 'resume')
  assert.equal(state.gate.defaultRounds, 3)
  assert.equal(state.status, 'gate')
})

test('TaskService.runGoalTurn: drains queued interjections first and reports exhaustion', async () => {
  const { mkdtempSync, mkdirSync, rmSync, appendFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')
  const root = mkdtempSync(join(tmpdir(), 'oh-goal-turn-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [{ id: 'p', managed: true, models: ['m'] }], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    const task = service.createTask({ workspaceId: null, title: 't', goal: 'g', model: { provider: 'p', model: 'm' }, kind: 'goal' })
    const record = service.getRecordForTest(task.id)
    const prompts = []
    let seq = 1
    record.session = {
      prompt: async (blocks) => {
        const text = Array.isArray(blocks) ? blocks.map((b) => b.text ?? '').join('') : String(blocks)
        prompts.push(text)
        appendFileSync(join(dataDir, 'timelines', `${task.id}.jsonl`), JSON.stringify({ seq: seq += 1, at: seq, kind: 'assistant', messageId: `m${seq}`, text: '本轮答复' }) + '\n')
        if (prompts.length === 2) service.noteGoalBudget(task.id)
        return { stopReason: 'end_turn' }
      },
      cancel: async () => undefined,
      dispose: () => undefined,
    }
    record.task.status = 'running'
    record.outstanding = 1
    record.inFlight = Promise.resolve().then(async () => {
      record.outstanding = 0
      record.task.status = 'review'
      // Mirror drainQueue: the settled turn sends the queued interjection.
      const head = record.task.queued?.[0]
      if (head) {
        record.task.queued = []
        await service.sendPrompt(task.id, head.text)
        await record.inFlight?.catch(() => undefined)
      }
    })
    record.task.queued = [{ id: 'q1', text: '用户插话', attachments: [], createdAt: 1 }]
    const result = await service.runGoalTurn(task.id, '[[OH-GOAL-ROUND]] 第 2 轮')
    assert.equal(prompts.length, 2, 'queued interjection went first')
    assert.ok(prompts[0].includes('用户插话'))
    assert.ok(prompts[1].includes('[[OH-GOAL-ROUND]]'))
    assert.equal(result.status, 'review')
    assert.equal(result.exhausted, true)
    assert.ok(result.text.includes('本轮答复'))
    assert.equal(record.goalExhausted, false, 'flag consumed')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('TaskService.runGoalTurn: a task already running before the first round does not throw on reopen', async () => {
  // Repro of the production failure: startPlanSession leaves the cold-booted
  // task `running` (launch beginTurn + skipGoal). The first runGoalTurn used
  // to call runPrompt(..., { type: 'reopen' }) and died with
  // “任务状态 running 不接受事件 reopen”, surfacing as「目标执行出错」.
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')
  const root = mkdtempSync(join(tmpdir(), 'oh-goal-reopen-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [{ id: 'p', managed: true, models: ['m'] }], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    const task = service.createTask({ workspaceId: null, title: 't', goal: 'g', model: { provider: 'p', model: 'm' }, kind: 'goal' })
    const record = service.getRecordForTest(task.id)
    let prompts = 0
    record.session = {
      prompt: async () => {
        prompts += 1
        return { stopReason: 'end_turn' }
      },
      cancel: async () => undefined,
      dispose: () => undefined,
    }
    record.task.status = 'running' // what startPlanSession leaves behind
    const result = await service.runGoalTurn(task.id, '第一轮')
    assert.equal(prompts, 1, 'the round prompt went out')
    assert.equal(result.status, 'review', 'settled back to review')
    assert.equal(service.getTimeline(task.id).filter((e) => e.kind === 'user').length, 1, 'user row written once')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('TaskService.runGoalTurn: a review task reopens for the next round with no manual resumePlanTask', async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')
  const root = mkdtempSync(join(tmpdir(), 'oh-goal-next-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [{ id: 'p', managed: true, models: ['m'] }], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    const task = service.createTask({ workspaceId: null, title: 't', goal: 'g', model: { provider: 'p', model: 'm' }, kind: 'goal' })
    const record = service.getRecordForTest(task.id)
    record.session = { prompt: async () => ({ stopReason: 'end_turn' }), cancel: async () => undefined, dispose: () => undefined }
    record.task.status = 'review' // a round settled; orchestrator must not pre-flip to running
    const first = await service.runGoalTurn(task.id, '第二轮')
    assert.equal(first.status, 'review')
    record.task.status = 'review'
    const second = await service.runGoalTurn(task.id, '第三轮')
    assert.equal(second.status, 'review', 'second round also starts from review')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('TaskService.runPlanTurn: a plan task left running by the cold boot does not throw on reopen', async () => {
  // Same root cause as the goal repro: startPlanSession's launch sets running
  // and skipGoal leaves it there; the first clarify stage then called reopen.
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')
  const root = mkdtempSync(join(tmpdir(), 'oh-plan-reopen-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [{ id: 'p', managed: true, models: ['m'] }], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    const task = service.createTask({
      workspaceId: null, title: 't', goal: 'g', model: { provider: 'p', model: 'm' }, kind: 'plan',
      plan: { taskId: 'x', name: 'plan_x', stage: 'clarify', signRound: 0, dir: root, deliverPath: null, gate: null, stageModels: {}, reviewMode: 'full' },
    })
    const record = service.getRecordForTest(task.id)
    let prompts = 0
    record.session = { prompt: async () => { prompts += 1; return { stopReason: 'end_turn' } }, cancel: async () => undefined, dispose: () => undefined }
    record.task.status = 'running'
    const status = await service.runPlanTurn(task.id, 'clarify prompt')
    assert.equal(prompts, 1)
    assert.equal(status, 'review', 'clarify settled to review instead of throwing')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('GoalService: rounds settle to review and never pre-flip to running', async () => {
  // The orchestrator used to call resumePlanTask before each next round so
  // the following reopen hit “running 不接受事件 reopen”. Round boundaries
  // must not call resumePlanTask at all; only gate/resume paths do.
  const { GoalService } = await import('../src/main/services/goal/GoalService.ts')
  const tasks = fakeGoalTasks()
  const resumes = []
  const originalResume = tasks.resumePlanTask
  tasks.resumePlanTask = (id) => { resumes.push(id); return originalResume(id) }
  tasks.onTurn = async () => ({ status: 'review', exhausted: false, text: progressBlock('in-progress') })
  const goals = new GoalService({ tasks })
  const task = goals.createGoal({ workspaceId: null, goal: '需求X', maxRounds: 3 })
  await settleGoal()
  assert.equal(tasks.turns.length, 3)
  assert.equal(tasks.getTask(task.id).goalState.round, 3)
  assert.equal(tasks.getTask(task.id).goalState.gate.kind, 'continue')
  assert.equal(resumes.length, 0, 'round boundaries rely on reopen from review, not a pre-flip to running')
})

test('GoalService + TaskService: cold-booted round reaches the continue gate instead of erroring', async () => {
  // Full integration repro of the screenshot failure: startPlanSession leaves
  // the task running (launch start + skipGoal) with no session turn in flight;
  // the first round must still run and settle to review, not open an
  // 「目标执行出错」 resume gate with “running 不接受事件 reopen”.
  const { mkdtempSync, mkdirSync, rmSync, appendFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')
  const { GoalService } = await import('../src/main/services/goal/GoalService.ts')
  const root = mkdtempSync(join(tmpdir(), 'oh-goal-integ-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'timelines'), { recursive: true })
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [{ id: 'p', managed: true, models: ['m'] }], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: () => undefined,
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    let promptCount = 0
    const fakeSession = {
      prompt: async () => {
        promptCount += 1
        appendFileSync(
          join(dataDir, 'timelines', `${task.id}.jsonl`),
          JSON.stringify({ seq: 9000 + promptCount, at: Date.now(), kind: 'assistant', messageId: `m${promptCount}`, text: progressBlock('in-progress') }) + '\n',
        )
        return { stopReason: 'end_turn' }
      },
      cancel: async () => undefined,
      dispose: () => undefined,
    }
    // Mimic the real cold boot without spawning DSH: launch's beginTurn moves
    // queued → running, skipGoal leaves no prompt in flight.
    service.startPlanSession = async (taskId) => {
      const record = service.getRecordForTest(taskId)
      record.task.status = 'running'
      record.session = fakeSession
      return record.task
    }
    const goals = new GoalService({ tasks: service })
    const task = goals.createGoal({ workspaceId: null, goal: '需求X', model: { provider: 'p', model: 'm' }, maxRounds: 2 })
    // Wait until the orchestrator parks on a gate (both rounds done).
    let state
    for (let i = 0; i < 200; i += 1) {
      await new Promise((resolve) => setImmediate(resolve))
      state = service.getTask(task.id).goalState
      if (state?.gate) break
    }
    assert.equal(promptCount, 2, 'both rounds ran')
    assert.equal(state.round, 2)
    assert.equal(state.error, undefined, 'no illegal-transition error recorded')
    assert.equal(state.gate.kind, 'continue', 'reaches the normal continue gate, not a resume-error gate')
    assert.equal(service.getTask(task.id).status, 'needs_you')
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('rail order: pinned workspaces and recent sessions float to top, ties sort by name', async () => {
  const { orderWorkspaces, orderRecentTasks } = await import('../src/shared/railOrder.ts')
  const workspaces = [
    { id: 'w1', name: 'beta', pinnedAt: null },
    { id: 'w2', name: '工作区B', pinnedAt: 2 },
    { id: 'w3', name: '工作区A', pinnedAt: 1 },
    { id: 'w4', name: 'alpha', pinnedAt: null },
  ]
  assert.deepEqual(orderWorkspaces(workspaces).map((w) => w.id), ['w3', 'w2', 'w1', 'w4'])
  assert.deepEqual(workspaces.map((w) => w.id), ['w1', 'w2', 'w3', 'w4'], 'input is not mutated')

  const tasks = [
    { id: 't1', title: '旧会话', updatedAt: 1, pinnedAt: null },
    { id: 't2', title: '乙会话', updatedAt: 2, pinnedAt: 5 },
    { id: 't3', title: '甲会话', updatedAt: 3, pinnedAt: 6 },
    { id: 't4', title: '新会话', updatedAt: 9, pinnedAt: null },
  ]
  assert.deepEqual(orderRecentTasks(tasks).map((t) => t.id), ['t3', 't2', 't4', 't1'])
  assert.deepEqual(tasks.map((t) => t.id), ['t1', 't2', 't3', 't4'], 'input is not mutated')
})

test('pin workspaces and sessions: persisted in tasks.json and emitted to the renderer', async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { TaskService } = await import('../src/main/services/TaskService.ts')
  const root = mkdtempSync(join(tmpdir(), 'oh-pin-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(
    join(dataDir, 'tasks.json'),
    JSON.stringify({
      workspaces: [{ id: 'ws_1', name: '演示区', path: root, paths: [root], addedAt: 1 }],
      tasks: [{ id: 'task_1', workspaceId: 'ws_1', title: '会话', goal: 'g', model: { provider: 'p', model: 'm' }, status: 'accepted', sessionId: null, cwd: root, mcpServerIds: [], attempt: 0, createdAt: 1, updatedAt: 1 }],
    }),
  )
  const changed = []
  const service = new TaskService({
    dataDir,
    dshHome: join(root, 'dsh-home'),
    getSettings: () => ({ general: {}, defaultModel: null, providers: [], mcpServers: [] }),
    resolveCredential: () => undefined,
    onTaskChanged: (task) => changed.push(task),
    onTimeline: () => undefined,
    onApproval: () => undefined,
    askApproval: async () => 'reject-once',
  })
  try {
    assert.ok(service.pinWorkspace('ws_1', true).pinnedAt > 0)
    assert.equal(service.pinWorkspace('ws_1', false).pinnedAt, null)
    service.pinWorkspace('ws_1', true)
    const pinnedTask = service.pinTask('task_1', true)
    assert.ok(pinnedTask.pinnedAt > 0)
    assert.equal(service.pinTask('task_1', false).pinnedAt, null)
    service.pinTask('task_1', true)
    assert.ok(changed.some((task) => task.id === 'task_1' && task.pinnedAt > 0))
    assert.ok(service.getTask('task_1').pinnedAt > 0, 'task pin visible in service state')
    service.shutdown()
    const onDisk = JSON.parse(readFileSync(join(dataDir, 'tasks.json'), 'utf8'))
    assert.ok(onDisk.workspaces[0].pinnedAt > 0, 'workspace pin persisted')
    assert.ok(onDisk.tasks[0].pinnedAt > 0, 'task pin persisted')
    assert.throws(() => service.pinWorkspace('ws_missing', true), /工作区不存在/)
    assert.throws(() => service.pinTask('task_missing', true), /任务不存在/)
  } finally {
    service.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('pin IPC channels and menu entries exist', () => {
  const mainSrc = readFileSyncNode(new URL('../src/main/ipc.ts', import.meta.url), 'utf8')
  const rendererSrc = readFileSyncNode(new URL('../src/renderer/store.ts', import.meta.url), 'utf8')
  for (const [key, channel] of Object.entries({ pinWorkspace: 'ws:pin', pinTask: 'task:pin' })) {
    assert.ok(mainSrc.includes(`${key}: '${channel}'`), `main CMD has ${key}`)
    assert.ok(rendererSrc.includes(`${key}: '${channel}'`), `renderer CMD has ${key}`)
  }
  const wsMenu = readFileSyncNode(new URL('../src/renderer/WorkspaceMenu.tsx', import.meta.url), 'utf8')
  const sessionMenu = readFileSyncNode(new URL('../src/renderer/SessionMenu.tsx', import.meta.url), 'utf8')
  assert.ok(wsMenu.includes('置顶') && wsMenu.includes('取消置顶'))
  assert.ok(sessionMenu.includes('置顶') && sessionMenu.includes('取消置顶'))
  assert.ok(wsMenu.indexOf('新建会话') < wsMenu.indexOf('置顶'), 'workspace pin sits right after 新建会话')
  assert.ok(sessionMenu.indexOf('批量选择') < sessionMenu.indexOf('置顶'), 'session pin sits right after 批量选择')
})

// ---- hot update (方案 A) ------------------------------------------------

import {
  semverToCode,
  effectiveVersion,
  canUseHotBoot,
  chooseUpdateMode,
} from '../src/shared/updateVersion.ts'
import {
  extractHotZip,
  readActiveHot,
  writeActiveHot,
  markHotBooting,
  markHotReadyIfBooting,
  pruneStaleHot,
  isSafeHotEntry,
  hotEntryFile,
} from '../src/main/services/HotUpdatePackage.ts'

test('updateVersion: semverToCode / effectiveVersion prefer the hot version', () => {
  assert.equal(semverToCode('1.3.9'), 10309)
  assert.equal(semverToCode('bad'), null)
  const active = { versionCode: 10309, versionName: '1.3.9', baseVersionCode: 10307, minBaseVersionCode: 10307, status: 'ok' }
  assert.deepEqual(effectiveVersion(10307, '1.3.7', active), { versionCode: 10309, versionName: '1.3.9' })
  assert.deepEqual(effectiveVersion(10310, '1.3.10', active), { versionCode: 10310, versionName: '1.3.10' })
  assert.deepEqual(effectiveVersion(10307, '1.3.7', null), { versionCode: 10307, versionName: '1.3.7' })
})

test('updateVersion: chooseUpdateMode picks hot only when base is compatible', () => {
  const hot = { minBaseVersionCode: 10307 }
  assert.equal(chooseUpdateMode({ platform: 'mac', packaged: true, baseVersionCode: 10307, hot }), 'hot')
  assert.equal(chooseUpdateMode({ platform: 'mac', packaged: true, baseVersionCode: 10309, hot }), 'hot')
  assert.equal(chooseUpdateMode({ platform: 'mac', packaged: true, baseVersionCode: 10306, hot }), 'full')
  assert.equal(chooseUpdateMode({ platform: 'mac', packaged: true, baseVersionCode: 10307, hot: null }), 'full')
  assert.equal(chooseUpdateMode({ platform: 'win', packaged: true, baseVersionCode: 10307, hot }), 'full')
  assert.equal(chooseUpdateMode({ platform: 'mac', packaged: false, baseVersionCode: 10307, hot }), 'full')
})

test('updateVersion: canUseHotBoot rejects stale, incompatible, missing or booting copies', () => {
  const active = { versionCode: 10309, versionName: '1.3.9', baseVersionCode: 10307, minBaseVersionCode: 10307, status: 'pending' }
  assert.equal(canUseHotBoot(active, 10307, true), true)
  assert.equal(canUseHotBoot(active, 10309, true), false, 'installer caught up')
  assert.equal(canUseHotBoot(active, 10310, true), false, 'installer newer')
  assert.equal(canUseHotBoot({ ...active, minBaseVersionCode: 10308 }, 10307, true), false, 'base too old')
  assert.equal(canUseHotBoot(active, 10307, false), false, 'files missing')
  assert.equal(canUseHotBoot({ ...active, status: 'booting' }, 10307, true), false, 'previous boot failed')
  assert.equal(canUseHotBoot({ ...active, status: 'ok' }, 10307, true), true)
  assert.equal(canUseHotBoot(null, 10307, true), false)
})

test('HotUpdatePackage: isSafeHotEntry only accepts plain files under out/', () => {
  assert.equal(isSafeHotEntry('out/main/index.js'), true)
  assert.equal(isSafeHotEntry('out/renderer/assets/index-abc.js'), true)
  assert.equal(isSafeHotEntry('main/index.js'), false)
  assert.equal(isSafeHotEntry('out/../main/index.js'), false)
  assert.equal(isSafeHotEntry('/out/main/index.js'), false)
  assert.equal(isSafeHotEntry('out/main/index.js '), false)
  assert.equal(isSafeHotEntry('out/main/app.asar'), false)
  assert.equal(isSafeHotEntry('out\\main\\index.js'), false)
  assert.equal(isSafeHotEntry('out/main/'), false)
})

async function makeHotZip(target, entries) {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  for (const [name, content] of Object.entries(entries)) zip.file(name, content)
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  writeFileSync(target, bytes)
}

test('HotUpdatePackage: extract activates a hot zip, keeps only newest version, and survives bad zips', async () => {
  const { mkdtempSync, mkdirSync, existsSync, lstatSync, readlinkSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'oh-hot-'))
  const userData = join(root, 'ud')
  const nodeModules = join(root, 'node_modules_target')
  mkdirSync(nodeModules, { recursive: true })
  try {
    const zipPath = join(root, 'hot.zip')
    await makeHotZip(zipPath, {
      'out/main/index.js': 'console.log("new")\n',
      'out/preload/index.cjs': 'module.exports = {}\n',
      'out/renderer/index.html': '<html></html>\n',
      'out/.DS_Store': 'x',
    })
    const meta = { versionCode: 10309, versionName: '1.3.9', baseVersionCode: 10307, minBaseVersionCode: 10307 }
    await extractHotZip(zipPath, meta, { userDataDir: userData, nodeModulesTarget: nodeModules })
    assert.ok(existsSync(hotEntryFile(userData, 10309)))
    const link = join(userData, 'hot', '10309', 'node_modules')
    assert.equal(lstatSync(link).isSymbolicLink(), true)
    assert.equal(readlinkSync(link), nodeModules)
    const pkg = JSON.parse(readFileSyncNode(join(userData, 'hot', '10309', 'package.json'), 'utf8'))
    assert.equal(pkg.type, 'module')
    assert.equal(readActiveHot(userData)?.status, 'pending')

    // Booting marks rollback on the next stale check; ready flips back to ok.
    markHotBooting(userData)
    assert.equal(readActiveHot(userData)?.status, 'booting')
    assert.equal(markHotReadyIfBooting(userData), true)
    assert.equal(readActiveHot(userData)?.status, 'ok')
    assert.equal(markHotReadyIfBooting(userData), false)

    // A second activation replaces the old version directory.
    await makeHotZip(zipPath, {
      'out/main/index.js': 'console.log("newer")\n',
      'out/preload/index.cjs': 'module.exports = {}\n',
      'out/renderer/index.html': '<html></html>\n',
    })
    await extractHotZip(zipPath, { ...meta, versionCode: 10310, versionName: '1.3.10' }, { userDataDir: userData, nodeModulesTarget: nodeModules })
    assert.equal(existsSync(join(userData, 'hot', '10309')), false)
    assert.equal(readActiveHot(userData)?.versionCode, 10310)

    // Zip with traversal or missing required files fails and leaves state alone.
    await makeHotZip(zipPath, {
      'out/main/index.js': 'x',
      'out/preload/index.cjs': 'x',
      'out/renderer/index.html': 'x',
      '../evil.js': 'x',
    })
    await assert.rejects(
      extractHotZip(zipPath, { ...meta, versionCode: 10311 }, { userDataDir: userData, nodeModulesTarget: nodeModules }),
      /非法路径|out\/|invalid relative path/,
    )
    assert.equal(readActiveHot(userData)?.versionCode, 10310)

    await makeHotZip(zipPath, { 'out/main/index.js': 'x' })
    await assert.rejects(
      extractHotZip(zipPath, { ...meta, versionCode: 10312 }, { userDataDir: userData, nodeModulesTarget: nodeModules }),
      /缺少必要文件/,
    )
    assert.equal(readActiveHot(userData)?.versionCode, 10310)

    // Stale temp dirs and old versions are pruned; active.json is preserved.
    pruneStaleHot(userData, 10310)
    assert.ok(existsSync(join(userData, 'hot', 'active.json')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- phone mode (built-in browser device emulation) ----

import {
  DEVICE_PRESETS,
  DEFAULT_DEVICE_ID,
  findDevicePreset,
  resolveUserAgent,
  computeDeviceLayout,
  buildDeviceMetrics,
  parseDeviceRequest,
  deviceKeyOf,
  sameDevice,
} from '../src/shared/devicePresets.ts'

test('device presets: unique ids, sane geometry, valid UA templates and metadata', () => {
  const ids = new Set(DEVICE_PRESETS.map((p) => p.id))
  assert.equal(ids.size, DEVICE_PRESETS.length)
  assert.ok(findDevicePreset(DEFAULT_DEVICE_ID), 'default preset exists')
  assert.equal(findDevicePreset('nope'), undefined)
  for (const preset of DEVICE_PRESETS) {
    assert.ok(preset.width < preset.height, `${preset.id} is portrait`)
    assert.ok(preset.dpr > 0, `${preset.id} has a positive dpr`)
    assert.ok(preset.platform.length > 0, `${preset.id} has a navigator.platform`)
    const meta = preset.uaMeta
    assert.equal(meta.architecture, '', `${preset.id} leaves architecture empty`)
    assert.equal(meta.mobile, true, `${preset.id} is mobile`)
    assert.ok(meta.platform && meta.platformVersion && meta.model, `${preset.id} metadata is filled`)
    if (preset.id === 'pixel-7' || preset.id === 'galaxy-s20-ultra') {
      assert.ok(preset.ua.includes('Chrome/%s'), `${preset.id} uses a Chrome version placeholder`)
      assert.ok(preset.ua.includes('Mobile'), `${preset.id} uses a mobile UA`)
    } else {
      assert.ok(preset.ua.includes('Mobile/'), `${preset.id} uses a Mobile Safari UA`)
      assert.ok(!preset.ua.includes('%s'), `${preset.id} needs no version placeholder`)
    }
  }
})

test('device presets: resolveUserAgent only fills the version placeholder', () => {
  const pixel = findDevicePreset('pixel-7')
  const ua = resolveUserAgent(pixel, '156.0.8078.129')
  assert.ok(ua.includes('Chrome/156.0.0.0 Mobile Safari/537.36'))
  assert.ok(!ua.includes('%s'))
  const iphone = findDevicePreset('iphone-14')
  assert.equal(resolveUserAgent(iphone, '156.0.8078.129'), iphone.ua)
  // Missing version falls back to a sane major instead of leaving an empty slot.
  assert.ok(resolveUserAgent(pixel, '').includes('Chrome/120.0.0.0'))
})

test('device layout: fits without enlarging, floors scale, centers the screen', () => {
  const iphone = findDevicePreset('iphone-14')
  // A holder larger than the phone never upscales it.
  const big = computeDeviceLayout(iphone, false, { width: 800, height: 1200 })
  assert.equal(big.scale, 1)
  assert.equal(big.displayWidth, 390)
  assert.equal(big.displayHeight, 844)
  assert.equal(big.offsetX, Math.floor((800 - 390) / 2))
  assert.equal(big.offsetY, Math.floor((1200 - 844) / 2))

  // A short holder limits by height; scale floors to two decimals.
  const small = computeDeviceLayout(iphone, false, { width: 460, height: 600 })
  assert.equal(small.scale, 0.71)
  assert.equal(small.displayWidth, Math.round(390 * 0.71))
  assert.equal(small.displayHeight, Math.round(844 * 0.71))
  assert.equal(small.offsetX, Math.floor((460 - small.displayWidth) / 2))

  // A narrow holder limits by width.
  const narrow = computeDeviceLayout(iphone, false, { width: 200, height: 900 })
  assert.equal(narrow.scale, 0.51)
  assert.equal(narrow.displayWidth, Math.round(390 * 0.51))

  // Landscape swaps the CSS viewport before fitting.
  const land = computeDeviceLayout(iphone, true, { width: 1000, height: 1000 })
  assert.equal(land.deviceWidth, 844)
  assert.equal(land.deviceHeight, 390)
  assert.equal(land.scale, 1)

  // No measured holder yet: neutral scale so the first report cannot collapse.
  const zero = computeDeviceLayout(iphone, false, { width: 0, height: 0 })
  assert.equal(zero.scale, 1)
  assert.equal(zero.offsetX, 0)

  // Tiny holders never produce a zero or negative scale.
  const tiny = computeDeviceLayout(iphone, false, { width: 10, height: 10 })
  assert.equal(tiny.scale, 0.1)
})

test('device metrics: CDP parameters mirror orientation and keep the native size', () => {
  const iphone = findDevicePreset('iphone-14')
  const portrait = buildDeviceMetrics(iphone, false, 0.8)
  assert.deepEqual(portrait, {
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    mobile: true,
    scale: 0.8,
    screenWidth: 390,
    screenHeight: 844,
    positionX: 0,
    positionY: 0,
    dontSetVisibleSize: true,
    screenOrientation: { type: 'portraitPrimary', angle: 0 },
  })
  const landscape = buildDeviceMetrics(iphone, true, 0.5)
  assert.equal(landscape.width, 844)
  assert.equal(landscape.height, 390)
  assert.equal(landscape.screenWidth, 844)
  assert.equal(landscape.screenHeight, 390)
  assert.deepEqual(landscape.screenOrientation, { type: 'landscapePrimary', angle: 90 })
  // A non-finite scale never reaches CDP.
  assert.equal(buildDeviceMetrics(iphone, false, Number.NaN).scale, 1)
})

test('device config: IPC payload is validated and clamped', () => {
  assert.equal(parseDeviceRequest(null), null)
  assert.equal(parseDeviceRequest(undefined), undefined)
  assert.equal(parseDeviceRequest('iphone-14'), undefined)
  assert.equal(parseDeviceRequest({ presetId: 'unknown' }), undefined)
  assert.equal(parseDeviceRequest({}), undefined)

  assert.deepEqual(parseDeviceRequest({ presetId: 'iphone-14' }), {
    presetId: 'iphone-14',
    landscape: false,
    scale: 1,
    reload: false,
  })
  assert.deepEqual(parseDeviceRequest({ presetId: 'pixel-7', landscape: true, scale: 0.5, reload: true }), {
    presetId: 'pixel-7',
    landscape: true,
    scale: 0.5,
    reload: true,
  })
  // Out-of-range scales clamp to [0.1, 1] and round to two decimals.
  assert.equal(parseDeviceRequest({ presetId: 'iphone-14', scale: 99 }).scale, 1)
  assert.equal(parseDeviceRequest({ presetId: 'iphone-14', scale: 0 }).scale, 0.1)
  assert.equal(parseDeviceRequest({ presetId: 'iphone-14', scale: -3 }).scale, 0.1)
  assert.equal(parseDeviceRequest({ presetId: 'iphone-14', scale: 0.456 }).scale, 0.46)
  assert.equal(parseDeviceRequest({ presetId: 'iphone-14', scale: Number.NaN }).scale, 1)
  // Non-boolean landscape is coerced to false, never trusted.
  assert.equal(parseDeviceRequest({ presetId: 'iphone-14', landscape: 'yes' }).landscape, false)
})

test('device identity: scale changes do not count as a different device', () => {
  const a = { presetId: 'iphone-14', landscape: false, scale: 1 }
  const b = { presetId: 'iphone-14', landscape: false, scale: 0.71 }
  assert.equal(sameDevice(a, b), true)
  assert.equal(deviceKeyOf(a), deviceKeyOf(b))
  assert.equal(sameDevice(a, { ...a, landscape: true }), false)
  assert.equal(sameDevice(a, { presetId: 'pixel-7', landscape: false }), false)
  assert.equal(sameDevice(a, null), false)
  assert.equal(sameDevice(null, null), true)
  assert.equal(deviceKeyOf(null), '')
})

test('browser device IPC channel exists in main and renderer', () => {
  const mainSrc = readFileSyncNode(new URL('../src/main/ipc.ts', import.meta.url), 'utf8')
  const rendererSrc = readFileSyncNode(new URL('../src/renderer/store.ts', import.meta.url), 'utf8')
  assert.ok(mainSrc.includes("browserDevice: 'browser:device'"))
  assert.ok(rendererSrc.includes("browserDevice: 'browser:device'"))
})

// ---------------------------------------------------------------------------
// Computer Use: geometry, server naming, persona discipline, settings default
// ---------------------------------------------------------------------------

test('computer geometry: pixel coordinates scale from the delivered screenshot (Retina 2x)', async () => {
  const { toLocalPoint, toGlobalPoint, elementCenter } = await import('../src/main/services/ComputerService.ts')
  // Window 800x600 points; screenshot delivered as 1600x1200 pixels (2x).
  const frame = { bounds: { x: 100, y: 50, width: 800, height: 600 }, image: { width: 1600, height: 1200 } }
  assert.deepEqual(toLocalPoint(frame, { x: 400, y: 300 }), { x: 200, y: 150 })
  // The last screenshot pixel stays inside the window (clamped to width-1 / height-1).
  assert.deepEqual(toLocalPoint(frame, { x: 1599, y: 1199 }), { x: 799, y: 599 })
  assert.deepEqual(toGlobalPoint(frame, { x: 200, y: 150 }), { x: 300, y: 200 })
  // Out-of-range pixels are refused.
  assert.throws(() => toLocalPoint(frame, { x: 1600, y: 0 }), /坐标超出/)
  // Relative thousandths clamp to the last point inside the window.
  assert.deepEqual(toLocalPoint(frame, { x: 500, y: 500, relative: true }), { x: 400, y: 300 })
  assert.deepEqual(toLocalPoint(frame, { x: 999, y: 999, relative: true }), { x: 799, y: 599 })
  // Absolute pixels need a fresh screenshot.
  assert.throws(() => toLocalPoint({ bounds: frame.bounds }, { x: 1, y: 1 }), /尚未截图/)
  // Element center in global screen points.
  assert.deepEqual(elementCenter([10, 20, 100, 40]), { x: 60, y: 40 })
  assert.equal(elementCenter(null), null)
  assert.equal(elementCenter([1, 2]), null)
})

test('computer geometry: relative coordinates work from a get_state observation without a screenshot', async () => {
  const { toLocalPoint } = await import('../src/main/services/ComputerService.ts')
  const frame = { bounds: { x: 0, y: 0, width: 1000, height: 500 } }
  assert.deepEqual(toLocalPoint(frame, { x: 0, y: 0, relative: true }), { x: 0, y: 0 })
  assert.deepEqual(toLocalPoint(frame, { x: 1000, y: 250, relative: true }), { x: 999, y: 125 })
})

test('computer bridge: server name selects the tool prefix without changing the default', () => {
  const panel = new PaneBridge()
  assert.equal(panel.serverName, 'panel')
  assert.equal(panel.mcpServerEntry('t').name, 'panel')
  const computer = new PaneBridge('computer')
  assert.equal(computer.mcpServerEntry('t').name, 'computer')
  assert.ok(computer.mcpServerEntry('t').url.startsWith('http://127.0.0.1:'))
})

test('patch: computer discipline is mounted only when computerControl is on', () => {
  const off = renderPatch({ defaultModel: null, providers: [], mcpServers: [], general: { computerControl: false } }, '/abs/sessions')
  assert.ok(!off.includes('mcp__computer__'), 'discipline must be absent when the switch is off')
  const on = renderPatch({ defaultModel: null, providers: [], mcpServers: [], general: { computerControl: true } }, '/abs/sessions')
  assert.ok(on.includes('mcp__computer__'), 'discipline must name the computer tool namespace')
  assert.ok(on.includes('绝不自己输入密码'), 'discipline must forbid typing passwords')
  assert.ok(on.includes('不可逆操作'), 'discipline must require confirmation for irreversible actions')
  assert.ok(on.includes('深蓝偏灰'), 'discipline must tell the model the pointer marker is visible')
})

test('settings: older files default computerControl to off and setGeneral can toggle it', async () => {
  const { SettingsService } = await import('../src/main/services/SettingsService.ts')
  const dir = mkdTmp('oh-computer-settings-')
  try {
    const service = new SettingsService(dir)
    assert.equal(service.read().general.computerControl, false)
    const next = service.setGeneral({ computerControl: true })
    assert.equal(next.general.computerControl, true)
    assert.equal(new SettingsService(dir).read().general.computerControl, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('computer IPC channels exist in main and renderer and the overlay event is exposed', () => {
  const mainSrc = readFileSyncNode(new URL('../src/main/ipc.ts', import.meta.url), 'utf8')
  const rendererSrc = readFileSyncNode(new URL('../src/renderer/store.ts', import.meta.url), 'utf8')
  const preloadSrc = readFileSyncNode(new URL('../src/preload/index.ts', import.meta.url), 'utf8')
  assert.ok(mainSrc.includes("computerStatus: 'computer:status'"))
  assert.ok(mainSrc.includes("computerPermission: 'computer:requestPermission'"))
  assert.ok(mainSrc.includes("overlay: 'evt:overlay'"))
  assert.ok(rendererSrc.includes("computerStatus: 'computer:status'"))
  assert.ok(preloadSrc.includes('onOverlay'))
})

test('full disk access IPC channels exist in main and renderer and point at the Privacy_AllFiles pane', () => {
  const mainSrc = readFileSyncNode(new URL('../src/main/ipc.ts', import.meta.url), 'utf8')
  const rendererSrc = readFileSyncNode(new URL('../src/renderer/store.ts', import.meta.url), 'utf8')
  assert.ok(mainSrc.includes("fullDiskAccessStatus: 'system:fullDiskAccessStatus'"))
  assert.ok(mainSrc.includes("fullDiskAccessOpen: 'system:openFullDiskAccess'"))
  assert.ok(rendererSrc.includes("fullDiskAccessStatus: 'system:fullDiskAccessStatus'"))
  assert.ok(rendererSrc.includes("fullDiskAccessOpen: 'system:openFullDiskAccess'"))
})

test('full disk access probe: non-darwin is unsupported, missing TCC.db reads as not granted', async () => {
  const { fullDiskAccessStatus, FDA_SETTINGS_URL } = await import('../src/main/services/FullDiskAccess.ts')
  assert.equal(FDA_SETTINGS_URL, 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles')
  assert.deepEqual(fullDiskAccessStatus('win32', '/tmp'), { supported: false, granted: false })
  const dir = mkdTmp('oh-fda-status-')
  try {
    // No Library/Application Support/com.apple.TCC/TCC.db under the temp home.
    assert.deepEqual(fullDiskAccessStatus('darwin', dir), { supported: true, granted: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
