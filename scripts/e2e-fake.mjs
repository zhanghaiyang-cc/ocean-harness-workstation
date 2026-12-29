#!/usr/bin/env node
/**
 * End-to-end protocol gate — no API key required.
 *
 * Boots a fake OpenAI-compatible endpoint, points DSH at it, and drives one full
 * session through the real ACP path. This proves the workstation handles
 * streaming text, tool lifecycle, the approval seam, and allow/deny outcomes.
 *
 * Two scenarios:
 *   allow  → escalated write is approved → file exists on disk
 *   reject → escalated write is denied   → file must NOT exist
 *
 * Usage: node scripts/e2e-fake.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { AcpBridge, encodeModelValue } from '../src/main/acp/AcpBridge.ts'
import { StreamBridge } from '../src/main/services/StreamBridge.ts'
import { ensureStreamPlugin } from '../src/main/services/StreamTapPlugin.ts'
import { renderStreamTapPatch } from '../src/main/services/DshHome.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const probeFile = '/tmp/oh-ws-e2e-probe.txt'
const home = join(tmpdir(), `oh-e2e-${process.pid}-dsh`)
const patchPath = join(home, 'e2e.patch.yml')

const SLOW_PORT = 4320
const SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    file_path: { type: 'string' },
    content: { type: 'string' },
    sandbox_permissions: { type: 'string' },
    justification: { type: 'string' },
  },
  required: ['file_path', 'content'],
})

async function startFakeLlm() {
  const child = spawn(process.execPath, [join(root, 'scripts', 'fake-llm.mjs')], {
    env: {
      ...process.env,
      FAKE_TOOL: 'write',
      FAKE_ARGS: JSON.stringify({ file_path: probeFile, content: 'probe' }),
      FAKE_SCHEMA: SCHEMA,
      FAKE_LLM_PORT: '4319',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  // Wait until it prints its listening banner.
  await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('假模型服务启动超时')), 10_000)
    child.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('listening')) {
        clearTimeout(timer)
        resolveReady()
      }
    })
    child.on('exit', (code) => rejectReady(new Error(`假模型服务退出 code=${code}`)))
  })
  return child
}

function writePatch() {
  mkdirSync(home, { recursive: true })
  writeFileSync(
    patchPath,
    [
      '- id: llm-pi-ai',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
      '      fake:',
      '        displayName: Fake',
      '        apiKeyEnv: FAKE_KEY',
      '        api: openai-completions',
      '        baseURL: http://127.0.0.1:4319/v1',
      '        models:',
      '          - id: fake-model',
      '        defaultContextWindow: 200000',
      '        defaultMaxTokens: 8192',
      '',
    ].join('\n'),
  )
}

async function runScenario(scenario) {
  rmSync(probeFile, { force: true })
  rmSync(join(home, 'sessions'), { recursive: true, force: true })

  const approvals = []
  const seen = { assistant: 0, tool: 0, text: '' }
  const bridge = new AcpBridge({
    dshHome: home,
    patches: [patchPath],
    // read-only forces the sandbox to deny the write, which is what raises the
    // escalation approval prompt inside DSH.
    env: { FAKE_KEY: 'fake-key', DSH_PERMISSION_MODE: 'read-only' },
    onPermission: async (params) => {
      approvals.push({ toolCallId: params.toolCall?.toolCallId ?? null })
      return {
        outcome: { outcome: 'selected', optionId: scenario === 'allow' ? 'allow-once' : 'reject-once' },
      }
    },
  })

  await bridge.connect()
  const session = await bridge.openSession({ cwd: '/tmp', mcpServers: [] })
  await session.setModel(encodeModelValue('fake', 'fake-model'))
  session.prompt('执行验证')
  let stopReason = null
  for (;;) {
    const msg = await session.nextUpdate()
    if (msg.kind === 'stop') {
      stopReason = msg.stopReason
      break
    }
    const update = msg.update
    if (update.sessionUpdate === 'agent_message_chunk') {
      seen.assistant += 1
      if (update.content?.type === 'text') seen.text += update.content.text
    } else if (String(update.sessionUpdate).startsWith('tool_call')) {
      seen.tool += 1
    }
  }
  session.dispose()
  await bridge.closeSession(session.sessionId)
  bridge.dispose()

  return { approvals, seen, stopReason, fileExists: existsSync(probeFile) }
}

async function runCancelScenario() {
  const slowHome = join(tmpdir(), `oh-e2e-${process.pid}-cancel`)
  mkdirSync(slowHome, { recursive: true })
  writeFileSync(
    join(slowHome, 'p.yml'),
    ['- id: llm-pi-ai', "  name: '@deepseek-ai/dsh-llm-pi-ai'", '  config:', '    providers:',
     '      fake:', '        apiKeyEnv: FAKE_KEY', '        api: openai-completions',
     `        baseURL: http://127.0.0.1:${SLOW_PORT}/v1`, '        models: [{ id: fake-model }]',
     '        defaultContextWindow: 200000', ''].join('\n'),
  )
  const fake = spawn(process.execPath, [join(root, 'scripts', 'fake-llm.mjs')], {
    env: { ...process.env, FAKE_SLOW_MS: '6000', FAKE_LLM_PORT: String(SLOW_PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await new Promise((ready, fail) => {
    const timer = setTimeout(() => fail(new Error('慢速假模型启动超时')), 10_000)
    fake.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('listening')) { clearTimeout(timer); ready() }
    })
  })
  const bridge = new AcpBridge({
    dshHome: slowHome,
    patches: [join(slowHome, 'p.yml')],
    env: { FAKE_KEY: 'fake-key' },
  })
  try {
    await bridge.connect()
    const session = await bridge.openSession({ cwd: '/tmp', mcpServers: [] })
    await session.setModel(encodeModelValue('fake', 'fake-model'))
    const started = Date.now()
    session.prompt('go')
    const loop = (async () => {
      for (;;) {
        const msg = await session.nextUpdate()
        if (msg.kind === 'stop') return { stopReason: msg.stopReason, ms: Date.now() - started }
      }
    })()
    setTimeout(() => void session.cancel(), 1200)
    const result = await Promise.race([
      loop,
      new Promise((r) => setTimeout(() => r({ stopReason: 'timeout', ms: Date.now() - started }), 25_000)),
    ])
    session.dispose()
    return result
  } finally {
    bridge.dispose()
    fake.kill('SIGKILL')
    rmSync(slowHome, { recursive: true, force: true })
  }
}

async function runMcpScenario() {
  const mcpHome = join(tmpdir(), `oh-e2e-${process.pid}-mcp`)
  mkdirSync(mcpHome, { recursive: true })
  writeFileSync(
    join(mcpHome, 'p.yml'),
    ['- id: llm-pi-ai', "  name: '@deepseek-ai/dsh-llm-pi-ai'", '  config:', '    providers:',
     '      fake:', '        apiKeyEnv: FAKE_KEY', '        api: openai-completions',
     `        baseURL: http://127.0.0.1:4330/v1`, '        models: [{ id: fake-model }]',
     '        defaultContextWindow: 200000', ''].join('\n'),
  )
  const dump = join(mcpHome, 'tools.json')
  const fake = spawn(process.execPath, [join(root, 'scripts', 'fake-llm.mjs')], {
    env: { ...process.env, FAKE_LLM_PORT: '4330', FAKE_DUMP: dump },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await new Promise((ready, fail) => {
    const timer = setTimeout(() => fail(new Error('假模型启动超时')), 10_000)
    fake.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('listening')) { clearTimeout(timer); ready() }
    })
  })
  const bridge = new AcpBridge({
    dshHome: mcpHome,
    patches: [join(mcpHome, 'p.yml')],
    env: { FAKE_KEY: 'fake-key' },
  })
  try {
    await bridge.connect()
    const session = await bridge.openSession({
      cwd: '/tmp',
      mcpServers: [
        {
          type: 'stdio',
          name: 'fake',
          command: process.execPath,
          args: [join(root, 'scripts', 'fake-mcp.mjs')],
          env: [],
        },
      ],
    })
    await session.setModel(encodeModelValue('fake', 'fake-model'))
    session.prompt('ping')
    for (;;) {
      const msg = await session.nextUpdate()
      if (msg.kind === 'stop') break
    }
    session.dispose()
    const { readFileSync } = await import('node:fs')
    const tools = JSON.parse(readFileSync(dump, 'utf8')).map((t) => t.name)
    return { tools }
  } finally {
    bridge.dispose()
    fake.kill('SIGKILL')
    // The DSH child may still be flushing when we clean up; retry briefly.
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(mcpHome, { recursive: true, force: true })
        break
      } catch {
        await new Promise((r) => setTimeout(r, 200))
      }
    }
  }
}

/**
 * Live streaming: mount the real tap plugin + StreamBridge and prove deltas
 * cross the loopback sink before ACP commits the message.
 */
async function runStreamScenario() {
  const home = join(tmpdir(), `oh-e2e-${process.pid}-stream`)
  mkdirSync(home, { recursive: true })
  const sink = new StreamBridge()
  const frames = []
  sink.setSink((_taskId, event) => frames.push(event))
  await sink.start()
  const pluginEntry = ensureStreamPlugin(home)
  const streamPatch = join(home, 'stream.patch.yml')
  writeFileSync(streamPatch, renderStreamTapPatch(pluginEntry, sink.urlFor(), sink.mintToken('stream-task')))
  writeFileSync(
    join(home, 'p.yml'),
    ['- id: llm-pi-ai', "  name: '@deepseek-ai/dsh-llm-pi-ai'", '  config:', '    providers:',
     '      fake:',
     '        apiKeyEnv: FAKE_KEY',
     '        api: openai-completions',
     '        baseURL: http://127.0.0.1:4331/v1',
     '        models: [{ id: fake-model }]', ''].join('\n'),
  )
  const fake = spawn(process.execPath, [join(root, 'scripts', 'fake-llm.mjs')], {
    env: { ...process.env, FAKE_LLM_PORT: '4331' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await new Promise((ready, fail) => {
    const timer = setTimeout(() => fail(new Error('假模型启动超时')), 10_000)
    fake.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('listening')) { clearTimeout(timer); ready() }
    })
  })
  const bridge = new AcpBridge({
    dshHome: home,
    patches: [join(home, 'p.yml'), streamPatch],
    env: { FAKE_KEY: 'fake-key' },
    onPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'allow-once' } }),
  })
  try {
    await bridge.connect()
    const session = await bridge.openSession({ cwd: '/tmp', mcpServers: [] })
    await session.setModel(encodeModelValue('fake', 'fake-model'))
    session.prompt('执行验证')
    for (;;) {
      const msg = await session.nextUpdate()
      if (msg.kind === 'stop') break
    }
    // Give the plugin's 50ms coalescer time to flush the final delta.
    await new Promise((r) => setTimeout(r, 600))
    session.dispose()
    return {
      hasStart: frames.some((f) => f.type === 'start'),
      hasEnd: frames.some((f) => f.type === 'end'),
      deltaBytes: frames.filter((f) => f.type === 'delta' && f.text).map((f) => f.text).join('').length,
    }
  } finally {
    bridge.dispose()
    fake.kill('SIGKILL')
    await sink.stop()
    for (let i = 0; i < 10; i++) {
      try { rmSync(home, { recursive: true, force: true }); break } catch { await new Promise((r) => setTimeout(r, 200)) }
    }
  }
}

async function runCredentialGateScenario() {
  const homeDir = join(tmpdir(), `oh-e2e-${process.pid}-cred`)
  mkdirSync(homeDir, { recursive: true })
  writeFileSync(
    join(homeDir, 'p.yml'),
    ['- id: llm-pi-ai', "  name: '@deepseek-ai/dsh-llm-pi-ai'", '  config:', '    providers:',
     '      vendor-x:', '        displayName: VendorX', '        apiKeyEnv: VENDOR_X_KEY',
     '        api: openai-completions', "        baseURL: 'http://127.0.0.1:9/v1'",
     '        models: [{ id: mx }]', '        defaultContextWindow: 200000', ''].join('\n'),
  )
  const listGroups = async (env) => {
    const bridge = new AcpBridge({ dshHome: homeDir, patches: [join(homeDir, 'p.yml')], env })
    try {
      await bridge.connect()
      const session = await bridge.openSession({ cwd: '/tmp', mcpServers: [] })
      const opt = (session.response.configOptions ?? []).find((o) => o.id === 'model')
      const groups = (opt?.options ?? []).map((g) => g.group)
      session.dispose()
      return groups
    } finally {
      bridge.dispose()
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  const withoutKey = await listGroups({})
  const withKey = await listGroups({ VENDOR_X_KEY: 'k' })
  for (let i = 0; i < 10; i++) {
    try {
      rmSync(homeDir, { recursive: true, force: true })
      break
    } catch {
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  return { withoutKey, withKey }
}

async function runConcurrencyScenario() {
  const homeDir = join(tmpdir(), `oh-e2e-${process.pid}-conc`)
  mkdirSync(homeDir, { recursive: true })
  writeFileSync(
    join(homeDir, 'p.yml'),
    ['- id: llm-pi-ai', "  name: '@deepseek-ai/dsh-llm-pi-ai'", '  config:', '    providers:',
     '      fake:', '        apiKeyEnv: FAKE_KEY', '        api: openai-completions',
     '        baseURL: http://127.0.0.1:4331/v1', '        models: [{ id: fake-model }]',
     '        defaultContextWindow: 200000', ''].join('\n'),
  )
  const fake = spawn(process.execPath, [join(root, 'scripts', 'fake-llm.mjs')], {
    env: { ...process.env, FAKE_LLM_PORT: '4331' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await new Promise((ready, fail) => {
    const timer = setTimeout(() => fail(new Error('并发场景假模型启动超时')), 10_000)
    fake.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('listening')) { clearTimeout(timer); ready() }
    })
  })
  const bridges = [0, 1, 2].map(
    () => new AcpBridge({ dshHome: homeDir, patches: [join(homeDir, 'p.yml')], env: { FAKE_KEY: 'k' } }),
  )
  try {
    await Promise.all(bridges.map((b) => b.connect()))
    const sessions = await Promise.all(bridges.map((b) => b.openSession({ cwd: '/tmp', mcpServers: [] })))
    await Promise.all(sessions.map((s) => s.setModel(encodeModelValue('fake', 'fake-model'))))
    sessions.forEach((s, i) => s.prompt(`run ${i}`))
    const updates = await Promise.all(
      sessions.map(async (s) => {
        let n = 0
        for (;;) {
          const msg = await s.nextUpdate()
          if (msg.kind === 'stop') return n
          n += 1
        }
      }),
    )
    sessions.forEach((s) => s.dispose())
    return { sessions: sessions.length, updates, ids: sessions.map((s) => s.sessionId) }
  } finally {
    bridges.forEach((b) => b.dispose())
    fake.kill('SIGKILL')
    for (let i = 0; i < 10; i++) {
      try { rmSync(homeDir, { recursive: true, force: true }); break } catch { await new Promise((r) => setTimeout(r, 200)) }
    }
  }
}

function assert(condition, message) {
  if (!condition) {
    console.error(`\n✗ ${message}`)
    process.exitCode = 1
    throw new Error(message)
  }
  console.log(`  ✓ ${message}`)
}

let fake
try {
  writePatch()
  fake = await startFakeLlm()

  console.log('\n[场景 1] 用户允许升级 → 写盘成功')
  const allowed = await runScenario('allow')
  assert(allowed.stopReason === 'end_turn', '本轮以 end_turn 结束')
  assert(allowed.seen.assistant > 0, '收到流式助手文本')
  assert(allowed.seen.tool > 0, '收到工具调用生命周期更新')
  assert(allowed.approvals.length >= 1, '触发了审批请求')
  assert(allowed.fileExists, '允许后文件被创建')

  console.log('\n[场景 2] 用户拒绝升级 → 不写盘')
  const denied = await runScenario('reject')
  assert(denied.stopReason === 'end_turn', '本轮以 end_turn 结束')
  assert(!denied.fileExists, '拒绝后文件未被创建')

  console.log('\n[场景 3] 取消运行中的回合 → 以 cancelled 结束')
  const cancelled = await runCancelScenario()
  assert(cancelled.stopReason === 'cancelled', '取消后以 cancelled 结束')
  assert(cancelled.ms < 8000, `取消在 8s 内生效（实际 ${cancelled.ms}ms）`)

  console.log('\n[场景 4] MCP 服务下发给会话 → 工具出现在模型工具表')
  const mcpResult = await runMcpScenario()
  assert(
    (mcpResult.tools ?? []).some((n) => String(n).includes('probe_echo')),
    'MCP 工具已暴露给模型',
  )

  console.log('\n[场景 5] 缺密钥的厂商不出现在模型选项里')
  const gate = await runCredentialGateScenario()
  assert(!gate.withoutKey.includes('vendor-x'), '缺 Key 时厂商被隐藏')
  assert(gate.withKey.includes('vendor-x'), '有 Key 时厂商出现')

  console.log('\n[场景 6] 三个任务并发运行且互不干扰')
  const conc = await runConcurrencyScenario()
  assert(conc.sessions === 3, '三个会话同时建立')
  assert(conc.updates.every((n) => n > 0), '每个会话都产出更新')
  assert(new Set(conc.ids).size === 3, '会话 id 互不相同')

  console.log('\n[场景 7] 流式插件 → 回环桥收到 start/delta/end')
  const stream = await runStreamScenario()
  assert(stream.hasStart, '收到流式 start 帧')
  assert(stream.deltaBytes > 0, `收到流式正文增量（${stream.deltaBytes} 字节）`)
  assert(stream.hasEnd, '收到流式 end 帧')

  console.log('\n✓ 端到端验证通过（流式 + 工具 + 审批 + 取消 + MCP + 凭证门禁 + 并发 + 流式插件）')
} catch (error) {
  console.error('\n✗ 端到端验证失败:', error?.message ?? error)
  process.exitCode = 1
} finally {
  fake?.kill('SIGKILL')
  rmSync(probeFile, { force: true })
  setTimeout(() => process.exit(process.exitCode ?? 0), 200)
}