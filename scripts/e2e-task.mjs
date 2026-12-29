#!/usr/bin/env node
/**
 * Full-stack end-to-end gate over the REAL TaskService (the path the UI uses).
 *
 * Boots a fake OpenAI-compatible provider, injects it through settings exactly
 * like a user would, then drives a task to completion inside the real Electron
 * main process. Asserts the timeline records the full round and that the
 * approval decision actually governs a side effect on disk.
 *
 * Usage: node scripts/e2e-task.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const probe = '/tmp/oh-task-e2e.txt'
const electron = (await import('node:module')).createRequire(import.meta.url)('electron')
const SCHEMA =
  '{"type":"object","properties":{"file_path":{"type":"string"},"content":{"type":"string"},"sandbox_permissions":{"type":"string"},"justification":{"type":"string"}},"required":["file_path","content"]}'

/**
 * Each scenario runs against a throwaway Electron profile (`--user-data-dir`),
 * so the real app state under ~/Library/Application Support is never touched and
 * a dev instance's single-instance lock cannot collide with the run.
 */
const tempDirs = []
let userDataDir = ''

function resetUserData() {
  userDataDir = mkdtempSync(join(tmpdir(), 'oh-e2e-task-'))
  tempDirs.push(userDataDir)
  return userDataDir
}

function spawnApp(env) {
  if (!userDataDir) resetUserData()
  return spawn(electron, ['.', `--user-data-dir=${userDataDir}`], {
    cwd: root,
    env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function startFake(pagePort) {
  const child = spawn(process.execPath, [join(root, 'scripts', 'fake-llm.mjs')], {
    env: {
      ...process.env,
      FAKE_TOOL: 'write',
      FAKE_ARGS: JSON.stringify({ file_path: probe, content: 'x' }),
      FAKE_SCHEMA: SCHEMA,
      FAKE_LLM_PORT: String(pagePort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return new Promise((ready, fail) => {
    const timer = setTimeout(() => fail(new Error('假模型服务启动超时')), 10_000)
    child.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('listening')) {
        clearTimeout(timer)
        ready(child)
      }
    })
  })
}

function runTask(decision, port, mode = 'task') {
  return new Promise((resolveRun) => {
    const envName =
      mode === 'continue' ? 'WORKSTATION_CONTINUETEST'
        : mode === 'send' ? 'WORKSTATION_SENDTEST'
          : 'WORKSTATION_TASKTEST'
    const child = spawnApp({
      [envName]: '1',
      WORKSTATION_FAKE_PROVIDER: `http://127.0.0.1:${port}/v1`,
      WORKSTATION_FAKE_MODEL: 'fake-model',
      WORKSTATION_FAKE_APPROVAL: decision,
      DSH_PERMISSION_MODE: 'read-only',
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000)
    child.on('exit', () => {
      clearTimeout(timer)
      const prefix = mode === 'continue' ? 'CONTINUETEST' : mode === 'send' ? 'SENDTEST' : 'TASKTEST'
      const line = out.split('\n').find((l) => l.startsWith(prefix))
      resolveRun(line ? JSON.parse(line.slice(prefix.length + 1)) : { ok: false, raw: out.slice(-400) })
    })
  })
}

function runAuthFailure() {
  resetUserData()
  return new Promise((resolveRun) => {
    const errorServer = spawn(process.execPath, ['-e', `
      require('node:http').createServer((req,res)=>{
        if(req.url.endsWith('/models')){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[{"id":"m"}]}');return}
        res.writeHead(401,{'content-type':'application/json'});
        res.end(JSON.stringify({error:{message:'Incorrect API key provided',code:'invalid_api_key'}}))
      }).listen(4401,'127.0.0.1')
    `], { stdio: 'ignore' })
    setTimeout(() => {
      const child = spawnApp({
        WORKSTATION_TASKTEST: '1',
        WORKSTATION_FAKE_PROVIDER: 'http://127.0.0.1:4401/v1',
        WORKSTATION_FAKE_MODEL: 'm',
        WORKSTATION_FAKE_SECRET: 'sk-bad',
      })
      let out = ''
      child.stdout.on('data', (d) => (out += d))
      const timer = setTimeout(() => child.kill('SIGKILL'), 90_000)
      child.on('exit', () => {
        clearTimeout(timer)
        errorServer.kill('SIGKILL')
        const line = out.split('\n').find((l) => l.startsWith('TASKTEST'))
        const parsed = line ? JSON.parse(line.slice('TASKTEST '.length)) : {}
        resolveRun({ status: parsed.statusAfter, error: parsed.lastError })
      })
    }, 800)
  })
}

function runIpcScenario() {
  resetUserData()
  return new Promise((resolveRun) => {
    const child = spawnApp({ WORKSTATION_IPCTEST: '1' })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
    child.on('exit', () => {
      clearTimeout(timer)
      const line = out.split('\n').find((l) => l.startsWith('IPCTEST'))
      resolveRun(line ? JSON.parse(line.slice('IPCTEST '.length)) : { ok: false })
    })
  })
}

function assert(condition, message) {
  if (!condition) {
    console.error(`  ✗ ${message}`)
    process.exitCode = 1
    throw new Error(message)
  }
  console.log(`  ✓ ${message}`)
}

let fake
try {
  const port = 4321
  fake = await startFake(port)

  console.log('\n[场景 1] 允许升级 → 任务跑到待验收，文件写入')
  resetUserData()
  rmSync(probe, { force: true })
  const allowed = await runTask('allow-once', port)
  assert(allowed.statusAfter === 'review', `任务到达 review（实际 ${allowed.statusAfter}）`)
  assert(allowed.timelineKinds?.includes('user'), '时间线含用户目标')
  assert(allowed.timelineKinds?.includes('tool'), '时间线含工具调用')
  assert(allowed.timelineKinds?.includes('approval'), '时间线含审批记录')
  assert(allowed.timelineKinds?.includes('assistant'), '时间线含助手结论')
  assert(existsSync(probe), '允许后文件被写入')

  console.log('\n[场景 2] 拒绝升级 → 文件不写入')
  resetUserData()
  rmSync(probe, { force: true })
  const denied = await runTask('reject-once', port)
  assert(denied.statusAfter === 'review', `任务到达 review（实际 ${denied.statusAfter}）`)
  assert(!(denied.timelineKinds ?? []).includes('approval'), '被拒绝时不产生审批记录')
  assert(!existsSync(probe), '拒绝后文件未被写入')

  console.log('\n[场景 3] 停下的任务「继续」→ 恢复原会话')
  const statePath = join(userDataDir, 'data', 'tasks.json')
  if (existsSync(statePath)) {
    const { readFileSync, writeFileSync } = await import('node:fs')
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    for (const t of state.tasks) t.status = 'needs_you'
    writeFileSync(statePath, JSON.stringify(state, null, 2))
    const cont = await runTask('allow-once', port, 'continue')
    assert(cont.before === 'needs_you', '继续前任务处于等你处理')
    assert(cont.mode === 'resumed', `继续时复用原会话（实际 ${cont.mode}）`)
    assert(cont.statusAfter === 'review', `继续后回到待验收（实际 ${cont.statusAfter}）`)
  }

  console.log('\n[场景 4] 重启后直接给已完成会话发消息 → 自动重新接入原会话')
  // Same userDataDir as scenario 3: the task is `review` on disk and this fresh
  // process has no live session, exactly the state a restarted app is in.
  const sent = await runTask('allow-once', port, 'send')
  assert(sent.before === 'review' || sent.before === 'accepted', `发送前任务已完成（实际 ${sent.before}）`)
  assert(sent.ok, `消息落库且未走新建会话（lastUser=${sent.lastUser} recreated=${sent.recreated}）`)
  assert(sent.usersAfter === sent.usersBefore + 1, '时间线恰好多一条用户消息')
  assert(!sent.recreated, '重启后应复用原会话，而不是新建')
  assert(sent.statusAfter === 'review', `发送后回到待验收（实际 ${sent.statusAfter}）`)

  console.log('\n[场景 5] 凭证失效的错误点名厂商且任务落回待处理')
  const authFail = await runAuthFailure()
  assert(authFail.status === 'needs_you', `任务落回 needs_you（实际 ${authFail.status}）`)
  assert(/\[fake\//.test(authFail.error ?? ''), '错误标注了模型 route')
  assert(/密钥无效或缺失/.test(authFail.error ?? ''), '错误提示指向密钥问题')

  console.log('\n[场景 6] 渲染进程走真实 IPC 全链路')
  const ipc = await runIpcScenario()
  assert(ipc.ok && ipc.wsCreated, '通过 IPC 创建工作区')
  assert(ipc.taskCreated, '通过 IPC 创建任务')
  assert(ipc.settingsShape, '通过 IPC 读设置')
  assert(ipc.timelineArray, '通过 IPC 读时间线')

  console.log('\n✓ TaskService 全链路验证通过（含继续/恢复 + IPC）')
} catch (error) {
  console.error('\n✗ 全链路验证失败:', error?.message ?? error)
  process.exitCode = 1
} finally {
  fake?.kill('SIGKILL')
  rmSync(probe, { force: true })
  // DSH children can outlive their Electron parent by a beat and recreate
  // dsh-home after the first rm; retry briefly so the run leaves no litter.
  await cleanupTempDirs()
  process.exit(process.exitCode ?? 0)
}

async function cleanupTempDirs() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let remaining = 0
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
      if (existsSync(dir)) remaining += 1
    }
    if (remaining === 0) return
    await sleep(200)
  }
}