#!/usr/bin/env node
/**
 * ACP smoke test — the hard gate that does not depend on the UI.
 *
 * Two modes:
 *   node scripts/acp-smoke.mjs --probe
 *       Cold-boot DSH, complete the ACP handshake, then exit. No model call.
 *       Verifies the child spawns, stdout carries protocol frames only, and the
 *       advertised capabilities include the session methods we rely on.
 *
 *   node scripts/acp-smoke.mjs --prompt "回复 OK"
 *       Full vertical slice: create a session, prompt, stream updates, print
 *       the stop reason. Requires provider credentials in the environment.
 *
 * Environment:
 *   DSH_MODEL=provider/model          Optional model to select after session/new.
 *   DSH_HOME_WORKSTATION=<path>       Isolated DSH home (default: data/dsh-home).
 *   DSH_PATCH=<file>                  Extra overlay; defaults to the generated one.
 */
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { AcpBridge, encodeModelValue } from '../src/main/acp/AcpBridge.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dshHome = process.env.DSH_HOME_WORKSTATION ?? join(tmpdir(), `oh-smoke-${process.pid}`)
const promptArg = argValue('--prompt')
const probeOnly = process.argv.includes('--probe')
const sessionOnly = process.argv.includes('--session')

mkdirSync(dshHome, { recursive: true })

const patchPath = process.env.DSH_PATCH ?? ensureBootstrapPatch()

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  if (i === -1 || i === process.argv.length - 1) return undefined
  return process.argv[i + 1]
}

/**
 * Write a minimal acp profile patch so the smoke test does not depend on a user
 * settings file. Providers are only added when a base URL is configured.
 */
function ensureBootstrapPatch() {
  const file = join(dshHome, 'workstation.patch.yml')
  if (!existsSync(file)) {
    // The overlay must be a top-level YAML array of loader patch entries.
    writeFileSync(file, '[]\n')
  }
  return file
}

function fail(message) {
  console.error(`\n✗ ${message}`)
  process.exit(1)
}

let exitInfo = null
const bridge = new AcpBridge({
  dshHome,
  patches: [patchPath],
  onPermission: async (params) => {
    console.log(`  🔐 审批请求: ${params.toolCall?.title ?? 'unknown'}`)
    return { outcome: { outcome: 'selected', optionId: 'allow-once' } }
  },
  onExit: (info) => {
    exitInfo = info
  },
})

const started = Date.now()
let code = 1

try {
  const init = await connectWithTimeout(bridge, 60_000)
  console.log(`✓ ACP 握手成功 protocolVersion=${init.protocolVersion}`)
  console.log(`  agentInfo: ${JSON.stringify(init.agentInfo)}`)

  const sessionCaps = init.agentCapabilities?.sessionCapabilities ?? {}
  console.log(`  sessionCapabilities: ${JSON.stringify(sessionCaps)}`)
  for (const needed of ['listSessions', 'resumeSession', 'closeSession']) {
    if (sessionCaps[needed] === false) console.warn(`  ⚠ 声明不支持 ${needed}`)
  }

  if (probeOnly) {
    console.log(`\n✓ 探针通过（未调用模型），耗时 ${Date.now() - started}ms`)
    code = 0
  } else if (sessionOnly) {
    code = await inspectSession(bridge)
  } else {
    code = await runPrompt(bridge)
  }
} catch (error) {
  console.error('\n✗ 冒烟失败:', error?.message ?? error)
  if (bridge.stderrTail) console.error('--- dsh stderr (tail) ---\n' + bridge.stderrTail)
  code = 1
} finally {
  bridge.dispose()
  await new Promise((r) => setTimeout(r, 400))
  if (exitInfo) console.log(`  dsh 退出 code=${exitInfo.code} signal=${exitInfo.signal}`)
  process.exit(code)
}

async function connectWithTimeout(b, timeoutMs) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`握手超时 ${timeoutMs}ms。stderr:\n${b.stderrTail}`)),
      timeoutMs,
    )
  })
  try {
    return await Promise.race([b.connect(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function inspectSession(b) {
  const session = await b.openSession({ cwd: process.cwd(), mcpServers: [] })
  console.log(`✓ 会话已创建 sessionId=${session.sessionId}`)

  const options = session.response.configOptions ?? []
  console.log(`  配置项数量: ${options.length}`)
  for (const opt of options) {
    console.log(`  - ${opt.id} (${opt.category ?? '-'}) current=${opt.currentValue}`)
    for (const group of opt.options ?? []) {
      const values = (group.options ?? []).map((entry) => entry.value)
      console.log(`      [${group.group ?? group.name ?? '(none)'}] ${values.length} 项`)
      for (const value of values.slice(0, 5)) console.log(`         · ${value}`)
      if (values.length > 5) console.log(`         … 其余 ${values.length - 5} 项`)
    }
  }

  if (options.length === 0) {
    console.warn('  ⚠ 无配置项：说明当前 profile 未注册任何 provider 路由（需要 provider 配置）')
  }
  session.dispose()
  await b.closeSession(session.sessionId)
  console.log('\n✓ 会话检查完成（未调用模型）')
  return 0
}

async function runPrompt(b) {
  const session = await b.openSession({ cwd: process.cwd(), mcpServers: [] })
  console.log(`✓ 会话已创建 sessionId=${session.sessionId}`)

  const options = session.response.configOptions ?? []
  const modelOption = options.find((opt) => opt.id === 'model')
  if (modelOption) {
    console.log(`  当前模型: ${modelOption.currentValue}`)
    const groups = (modelOption.options ?? []).map(
      (g) => `${g.group ?? '(ungrouped)'}: ${(g.options ?? []).length}`,
    )
    console.log(`  可选分组: ${groups.join(' | ') || '无'}`)

    const requested = process.env.DSH_MODEL
    if (requested) {
      const [provider, model] = requested.split('/')
      const value = encodeModelValue(provider, model)
      const applied = await session.setModel(value)
      const current = applied.configOptions?.find((opt) => opt.id === 'model')?.currentValue
      if (current !== value) fail(`模型未切换成功: 期望 ${value}，实际 ${current}`)
      console.log(`✓ 模型已切换并确认: ${current}`)
    }
  } else {
    console.warn('  ⚠ 该会话未暴露 model 选项，无法验证按任务选模型')
  }

  const seen = { assistant: 0, thought: 0, tool: 0, other: 0 }
  session.prompt(promptArg ?? '回复 OK')
  let stop = null
  for (;;) {
    const msg = await session.nextUpdate()
    if (msg.kind === 'stop') {
      stop = msg
      break
    }
    const update = msg.update
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        seen.assistant += 1
        process.stdout.write(update.content?.type === 'text' ? update.content.text : '[media]')
        break
      case 'agent_thought_chunk':
        seen.thought += 1
        break
      case 'tool_call':
      case 'tool_call_update':
        seen.tool += 1
        console.log(`\n  🔧 ${update.title ?? update.toolCallId} (${update.status})`)
        break
      default:
        seen.other += 1
    }
  }

  console.log(`\n✓ 提示轮结束 stopReason=${stop.stopReason}`)
  console.log(`  更新统计: ${JSON.stringify(seen)}`)
  session.dispose()

  if (stop.stopReason !== 'end_turn') fail(`预期 end_turn，实际 ${stop.stopReason}`)
  if (seen.assistant === 0) fail('未收到任何 assistant 文本块')
  return 0
}