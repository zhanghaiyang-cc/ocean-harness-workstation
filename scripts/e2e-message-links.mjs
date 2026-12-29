/**
 * Regression check for two reported defects, driven through the real renderer:
 *
 *  1. Clicking an artifact link in a reply (`[简报.md](file:///abs/简报.md)`)
 *     must open the file pane. Before, the sanitizer emptied the href, the
 *     empty anchor navigated to the current document, the app reloaded, and
 *     the chat jumped to the bottom.
 *  2. A deliverable outside every workspace folder kept its read grant only in
 *     memory, so after an app restart its card read「无权读取」. The grant is
 *     now replayed from the persisted timeline at startup.
 *
 * The session is seeded before the second launch so startup replay runs, which
 * is the shape of the real report (an old session reopened after a restart).
 *
 * Run: node scripts/e2e-message-links.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const electron = join(root, 'node_modules', '.bin', 'electron')
const port = 9900 + Math.floor(Math.random() * 90)
const userDataDir = mkdtempSync(join(tmpdir(), 'oh-links-'))
// Deliberately not a workspace: the agent wrote its brief here.
const deliverDir = mkdtempSync(join(tmpdir(), 'oh-brief-'))
const briefPath = join(deliverDir, '简报-2026-12-15-中文版.md')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`)
}

async function waitForDebugger() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const page = (await res.json()).find((t) => t.type === 'page')
      if (page) return page.webSocketDebuggerUrl
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('devtools never came up')
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data)
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (msg.error) entry.reject(new Error(msg.error.message))
      else entry.resolve(msg.result)
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    }
    return res.result.value
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const VISIBLE = `(() => [...document.querySelectorAll('.panel-body')].find((el) => !el.classList.contains('panel-hidden')) ?? document)()`

/** Poll until `expr` is truthy, so a slow bootstrap cannot fail a real pass. */
async function until(cdp, expr, timeout = 8000) {
  for (let waited = 0; waited < timeout; waited += 250) {
    if (await cdp.eval(expr)) return true
    await sleep(250)
  }
  return false
}

async function launch() {
  const child = spawn(electron, [root, `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`], {
    stdio: 'pipe',
    env: { ...process.env, WORKSTATION_FAKE_API_KEY: 'test-only' },
  })
  let stderr = ''
  child.stderr.on('data', (d) => {
    stderr += d
  })
  const ws = new WebSocket(await waitForDebugger())
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })
  const cdp = new Cdp(ws)
  await cdp.send('Runtime.enable')
  await cdp.eval(`window.__e2eErrors = []; window.addEventListener('error', (e) => window.__e2eErrors.push(String(e.message))); true`)
  await sleep(1500)
  return { child, cdp, getStderr: () => stderr }
}

async function stop(app) {
  app.child.kill('SIGTERM')
  await sleep(900)
}

async function seedSession() {
  // First run only exists to create the task row through the real service, so
  // the second (measured) launch sees the session the way a user would.
  const app = await launch()
  try {
    await app.cdp.eval(
      `window.api.invoke('settings:update', { providers: [{ id: 'fake', displayName: 'Fake', api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'WORKSTATION_FAKE_API_KEY', models: ['fake-model'] }] })`,
    )
    const task = await app.cdp.eval(
      `window.api.invoke('task:create', ${JSON.stringify({ workspaceId: null, title: '每日新闻推送', goal: 'g', model: null })})`,
    )
    const dir = join(userDataDir, 'data', 'timelines')
    mkdirSync(dir, { recursive: true })
    const url = `file://${briefPath}`
    writeFileSync(
      join(dir, `${task.id}.jsonl`),
      [
        JSON.stringify({ seq: 1, at: Date.now(), kind: 'user', text: '做个简报' }),
        JSON.stringify({
          seq: 2,
          at: Date.now(),
          kind: 'assistant',
          text: `两份简报已生成：\n\n- [简报-2026-12-15-中文版.md](${url})：26 条\n\n参考 https://example.com 也可以。`,
        }),
        JSON.stringify({ seq: 3, at: Date.now(), kind: 'deliverables', source: 'present', files: [{ path: briefPath }] }),
      ].join('\n') + '\n',
    )
  } finally {
    await stop(app)
  }
}

async function main() {
  writeFileSync(briefPath, '# 简报\n\n本期共 26 条。\n')
  await seedSession()

  const app = await launch()
  try {
    // A reload would clear this; that is exactly the old failure mode.
    await app.cdp.eval(`window.__e2eMark = 'before-click'`)
    await app.cdp.eval(
      `window.api.invoke('settings:update', { providers: [{ id: 'fake', displayName: 'Fake', api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'WORKSTATION_FAKE_API_KEY', models: ['fake-model'] }] })`,
    )
    await app.cdp.eval(
      `[...document.querySelectorAll('.task-row .task-title')].find((el) => el.textContent === '每日新闻推送')?.click()`,
    )
    check(
      '会话记录已载入',
      await until(app.cdp, `!!document.querySelector('.row-assistant a')`),
    )
    await sleep(400)

    const link = await app.cdp.eval(
      `[...document.querySelectorAll('.row-assistant a')].map((a) => ({ text: a.textContent, href: a.getAttribute('href') }))`,
    )
    check('回复里的 file: 链接保留了 href', link.some((a) => a.href?.startsWith('file://')), JSON.stringify(link))
    check('普通网页链接保持 URL', link.some((a) => a.href === 'https://example.com'), JSON.stringify(link))

    const clicked = await app.cdp.eval(`(() => {
      const a = [...document.querySelectorAll('.row-assistant a')].find((x) => x.textContent.includes('简报'))
      if (!a) return 'missing'
      a.click()
      return 'clicked'
    })()`)
    check('产物链接可点击', clicked === 'clicked', clicked)
    await sleep(1500)

    const state = await app.cdp.eval(`(() => ({
      mark: window.__e2eMark ?? null,
      tabs: [...document.querySelectorAll('.panel-tab.active .panel-tab-name')].map((t) => t.textContent),
      viewerName: document.querySelector('.panel-body:not(.panel-hidden) .viewer-name')?.textContent ?? null,
    }))()`)
    check('点击后页面没有重载', state.mark === 'before-click', JSON.stringify(state.mark))
    check(
      '点击后打开了文件阅读器',
      state.tabs.includes('文件') && state.viewerName === '简报-2026-12-15-中文版.md',
      JSON.stringify(state),
    )
    const body = await app.cdp.eval(`(${VISIBLE}).textContent ?? ''`)
    check('阅读器显示简报正文', body.includes('本期共 26 条'), body.slice(0, 60))

    const errs = await app.cdp.eval(`window.__e2eErrors ?? 'none'`)
    check('渲染端没有报错', JSON.stringify(errs) === '[]' || errs === 'none', JSON.stringify(errs))

    // The artifacts card (same session, restarted process) must be readable,
    // since the read grant only ever lived in memory until this fix.
    // Opening the link already expanded the drawer, so only toggle when shut.
    await app.cdp.eval(`(() => {
      const panel = document.querySelector('.side-panel')
      if (panel && !panel.classList.contains('panel-collapsed')) return
      const toggle = [...document.querySelectorAll('.topbar button, .top-actions button')]
        .find((b) => b.title?.includes('面板') || b.getAttribute('aria-label')?.includes('面板'))
      toggle?.click()
    })()`)
    await sleep(500)
    await app.cdp.eval(`(() => {
      const tab = [...document.querySelectorAll('.panel-tab')].find((t) => t.textContent.includes('产物'))
      if (tab) { tab.click(); return }
      ;[...document.querySelectorAll('.icon-btn')].find((b) => b.title === '产物')?.click()
    })()`)
    check(
      '产物面板渲染出卡片',
      await until(app.cdp, `!!document.querySelector('.artifacts-pane .file-card-main')`),
    )
    const card = await app.cdp.eval(`(() => {
      const c = document.querySelector('.artifacts-pane .file-card')
      return { meta: c?.querySelector('.file-card-meta')?.textContent ?? null, disabled: c?.querySelector('.file-card-main')?.disabled ?? null }
    })()`)
    check('重启后产物不再显示「无权读取」', Boolean(card.meta) && !card.meta.includes('无权读取'), JSON.stringify(card))
    check('重启后产物卡片可点击', card.disabled === false, JSON.stringify(card))
  } catch (error) {
    check('e2e 运行', false, error instanceof Error ? error.message : String(error))
    const stderr = app.getStderr()
    if (stderr) console.error(stderr.split('\n').slice(-20).join('\n'))
  } finally {
    await stop(app)
    rmSync(userDataDir, { recursive: true, force: true })
    rmSync(deliverDir, { recursive: true, force: true })
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  if (failed.length) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
