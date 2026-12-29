/**
 * Workspace for phase one: one DSH child, one connection, tasks bound to
 * workspaces. This is the single place that owns process lifetime.
 */
import { app, BrowserWindow, Menu, shell, nativeImage } from 'electron'
import { join } from 'node:path'
import { createRuntime, type Runtime } from './runtime.ts'
import { EVT } from './ipc.ts'
import { registerFileSchemePrivileges } from './services/files/FileProtocol.ts'
import { markHotReadyIfBooting } from './services/HotUpdatePackage.ts'

// Must precede `app.whenReady()`: a scheme that is not privileged at
// registration time can never be made `standard`/`secure` afterwards.
registerFileSchemePrivileges()

let mainWindow: BrowserWindow | null = null
let runtime: Runtime | null = null
let loginTestPort = 0
let loginTestServer: import('node:http').Server | null = null

/**
 * Brand icon shared with the Android app. Packaged builds get it from
 * extraResources; a dev run reads it straight from the repo.
 */
function brandIcon(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'resources', 'icon.png')
    : join(__dirname, '../../resources/icon.png')
}

/** Local fake backend for the LOGINTEST self-check; never used in real runs. */
function startLoginTestServer(): Promise<void> {
  return new Promise((resolve) => {
    const http = require('node:http') as typeof import('node:http')
    loginTestServer = http.createServer((req, res) => {
      if (req.url === '/account/v1/auth/login' && req.method === 'POST') {
        let raw = ''
        req.on('data', (chunk) => { raw += chunk })
        req.on('end', () => {
          let body: { account?: string; password?: string } = {}
          try { body = JSON.parse(raw) } catch { /* invalid json */ }
          if (body.account === 'test@example.com' && body.password === 'abc12345') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              token: 'ohu_login_test',
              expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
              user: { userId: 'u_1', nickname: '张海洋', email: 'test@example.com', phone: '' },
            }))
          } else {
            res.writeHead(401, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ detail: '账号或密码错误' }))
          }
        })
        return
      }
      if (req.url === '/account/v1/auth/logout') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      const token = req.headers.authorization ?? ''
      if (token !== 'Bearer ohu_login_test' && token !== 'Bearer oh_login_test') {
        res.writeHead(401).end('{}')
        return
      }
      if (req.url === '/v1/me') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ userId: 'u_1', name: '张海洋', nickname: '张海洋', email: 'test@example.com', apiKeyId: 'k1', apiKeyName: '工作站', expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString() }))
        return
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'deepseek-v3' }] }))
        return
      }
      res.writeHead(404).end()
    })
    loginTestServer.listen(0, '127.0.0.1', () => {
      loginTestPort = (loginTestServer!.address() as { port: number }).port
      resolve()
    })
  })
}

// Single-instance guard: DSH sessions hold a lock per home, two apps would fight.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    icon: process.platform === 'darwin' ? undefined : nativeImage.createFromPath(brandIcon()),
    // Keep the traffic lights inset but push them clear of the sidebar brand:
    // `trafficLightPosition` reserves vertical space at the very top so the
    // brand row starts below them instead of overlapping.
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 16, y: 18 },
        }
      : {}),
    backgroundColor: '#0d0d0f',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())
  // A hot boot is only confirmed after the window actually loaded its UI.
  mainWindow.webContents.once('did-finish-load', () => markHotReadyIfBooting(app.getPath('userData')))
  mainWindow.on('closed', () => {
    mainWindow = null
    // Closing the workstation quits the app: detached windows (OhChat, file
    // viewer) must not outlive it, and before-quit reaps the DSH children.
    app.quit()
  })

  // Headless self-check: runs only when explicitly enabled, so normal use is
  // untouched. Used by `npm run verify:app` and CI.
  if (process.env.WORKSTATION_SELFTEST === '1') {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        void mainWindow?.webContents
          .executeJavaScript('window.__ipcPong ?? null')
          .then(async (pong) => {
            const dom = await mainWindow?.webContents.executeJavaScript(
              `(() => {
                const shell = document.querySelector('.app-shell')
                const sidebar = document.querySelector('.sidebar')
                const top = document.querySelector('.topbar')
                const empty = document.querySelector('.empty-state')
                const bg = getComputedStyle(document.body).backgroundColor
                return {
                  shell: !!shell,
                  sidebar: !!sidebar,
                  topbar: !!top,
                  emptyText: empty ? empty.textContent.trim().slice(0, 40) : null,
                  title: document.title,
                  bg,
                  text: (document.querySelector('.main')?.innerText ?? '').slice(0, 220),
                  taskCount: document.querySelectorAll('.task-item').length,
                  composer: !!document.querySelector('.composer'),
                  drawer: !!document.querySelector('.drawer'),
                  brand: document.querySelector('.sidebar-brand .name')?.textContent,
                  navItems: [...document.querySelectorAll('.nav-item')].map((n) => n.textContent?.trim()).slice(0, 8),
                  hero: document.querySelector('.hero h1')?.textContent ?? null,
                  theme: document.documentElement.dataset.theme,
                  toolTitles: [...document.querySelectorAll('.tool-line .mono')].map((n) => n.textContent),
                  hasMarkdown: !!document.querySelector('.markdown'),
                  tabs: [...document.querySelectorAll('.tab')].map((t) => t.textContent?.trim()),
                }
              })()`,
            )
            console.log(`SELFTEST ${JSON.stringify({ pong, dom })}`)

          })
          .finally(() => app.quit())
      }, 700)
    })
  }

  // Drive the app through the SAME IPC surface the renderer uses, from inside
  // the page. This is the path a real user exercises and nothing else covers.
  if (process.env.WORKSTATION_LOGINTEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await mainWindow?.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        await sleep(700)
        const setVal = (el, v) => {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
          const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value').set
          setter.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true }))
        }
        const footLabel = () => document.querySelector('.sidebar-foot .avatar-name')?.textContent?.trim()
        // Start from a signed-out state even if a previous run left a session.
        if (footLabel() !== '未登录') {
          document.querySelector('.sidebar-foot .foot-user')?.click()
          await sleep(250)
          ;[...document.querySelectorAll('.account-menu .menu-row')].find((n) => n.textContent?.includes('退出登录'))?.click()
          await sleep(600)
        }
        const before = footLabel()
        document.querySelector('.sidebar-foot .foot-user')?.click()
        await sleep(250)
        const menuSignedOut = !!document.querySelector('.account-menu .primary-row')
        document.querySelector('.account-menu .primary-row')?.click()
        await sleep(250)
        const dialogOpen = !!document.querySelector('.login-sheet')
        const inputs = document.querySelectorAll('.login-sheet input')
        if (inputs.length >= 2) {
          setVal(inputs[0], 'test@example.com')
          setVal(inputs[1], 'abc12345')
          inputs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        }
        await sleep(1200)
        const after = footLabel()
        const profile = await window.api.invoke('auth:status')
        document.querySelector('.sidebar-foot .foot-user')?.click()
        await sleep(250)
        const hasLogout = [...document.querySelectorAll('.account-menu .menu-row')].some((n) => n.textContent?.includes('退出登录'))
        ;[...document.querySelectorAll('.account-menu .menu-row')].find((n) => n.textContent?.includes('退出登录'))?.click()
        await sleep(500)
        const afterLogout = footLabel()
        document.querySelector('.sidebar-foot .foot-user')?.click()
        await sleep(250)
        const loginRowAgain = !!document.querySelector('.account-menu .primary-row')
        const status = await window.api.invoke('auth:status')
        return { before, menuSignedOut, dialogOpen, after, profileName: profile?.name ?? null, hasLogout, afterLogout, loginRowAgain, statusAfterLogout: status }
      })()`)
      console.log(`LOGINTEST ${JSON.stringify(result)}`)
      loginTestServer?.close()
      app.quit()
    })
  }

  if (process.env.WORKSTATION_PANELTEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
      await sleep(600)
      const drive = (code: string): Promise<unknown> => mainWindow!.webContents.executeJavaScript(code)
      const browser = await import('./services/EmbeddedBrowser.ts')
      const log = (step: string, data: unknown): void => console.log(`PANELTEST ${step} ${JSON.stringify(data)}`)
      const openPanelWith = (url: string): Promise<unknown> =>
        drive(`(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
          const setVal = (el, v) => {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
            setter.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true }))
          }
          // The panel is always mounted; only a collapsed one needs opening.
          if (document.querySelector('.side-panel.panel-collapsed')) {
            document.querySelector('.top-actions.trail .icon-btn')?.click()
            await sleep(400)
          }
          // The panel starts empty; the browser tab is created on demand.
          ;[...document.querySelectorAll('.panel-menu-item')].find((b) => b.textContent?.includes('打开浏览器'))?.click()
          await sleep(400)
          // Menu items are only shown while the panel is empty; once a tab is
          // open, the '+' button in the tab strip is the way to add a browser.
          if (!document.querySelector('.browser-bar input')) {
            ;[...document.querySelectorAll('.panel-tabs .icon-btn')].find((b) => b.title === '新建标签页')?.click()
            await sleep(400)
          }
          const scope = document.querySelector('.panel-body:not(.panel-hidden)') ?? document
          const input = scope.querySelector('.browser-bar input')
          if (input) { setVal(input, '${url}'); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) }
          await sleep(1200)
          return true
        })()`)

      // 0) the panel opens empty with a launcher, and Git Graph renders
      const menu = await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        document.querySelector('.top-actions.trail .icon-btn')?.click()
        await sleep(500)
        return {
          tabs: document.querySelectorAll('.panel-tab').length,
          items: [...document.querySelectorAll('.panel-menu-item')].map((n) => n.textContent?.trim()),
        }
      })()`)
      log('menu', menu)
      await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        ;[...document.querySelectorAll('.panel-menu-item')].find((n) => n.textContent?.includes('Git Graph'))?.click()
        await sleep(1500)
      })()`)
      log('git', await drive(`(() => {
        const rows = [...document.querySelectorAll('.git-ws .git-row-label')].map((n) => n.textContent)
        return {
          tab: document.querySelector('.panel-tab.active .panel-tab-name')?.textContent,
          workspaces: document.querySelectorAll('.git-ws').length,
          rows,
          inlineCommits: document.querySelectorAll('.git-commit').length,
          empty: document.querySelector('.panel-empty')?.textContent?.slice(0, 160) ?? null,
        }
      })()`))

      // 1) one browser tab → exactly one visible pane, aligned with its holder
      await openPanelWith('https://example.com')
      const holder = await drive(`(() => {
        const el = document.querySelector('.panel-body:not(.panel-hidden) .browser-holder')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
      })()`)
      const view = browser.debugBounds('b1')
      log('open', {
        tabs: await drive(`document.querySelectorAll('.panel-tab').length`),
        title: await drive(`document.querySelector('.panel-tab.active .panel-tab-name')?.textContent`),
        visibility: browser.debugVisibility(),
        aligned: !!view && !!holder && Math.abs((view as { x: number }).x - (holder as { x: number }).x) <= 1,
      })

      // 1b) the pane has a refresh button that really reloads its page
      const markerSet = await browser.debugRun('b1', `(() => { window.__ohReloadMarker = 'alive'; return window.__ohReloadMarker })()`)
      const reloadProbe = await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const btn = [...document.querySelectorAll('.browser-bar .icon-btn')].find((b) => b.title === '刷新')
        btn?.click()
        await sleep(1200)
        return { button: !!btn }
      })()`)
      const markerAfter = await browser.debugRun('b1', 'window.__ohReloadMarker ?? null')
      log('reload', {
        ...(reloadProbe as Record<string, unknown>),
        markerSet,
        // A real reload wipes the page's globals; a no-op would keep them.
        markerAfter,
        state: browser.paneState('b1'),
      })

      // 2) a second tab: both views exist, only the active one is visible
      await drive(`[...document.querySelectorAll('.panel-tabs .icon-btn')].find((b) => b.title === '新建标签页')?.click()`)
      await sleep(300)
      await openPanelWith('https://www.iana.org/domains/reserved')
      const popupClick = await browser.debugRun(
        'b1',
        `(() => { const a = document.createElement('a'); a.href = 'https://www.iana.org/help/example-domains'; a.target = '_blank'; document.body.appendChild(a); a.click(); return true })()`,
      )
      await sleep(1500)
      log('tabs', {
        count: await drive(`document.querySelectorAll('.panel-tab').length`),
        names: await drive(`[...document.querySelectorAll('.panel-tab .panel-tab-name')].map((n) => n.textContent)`),
        popupClick,
        windows: BrowserWindow.getAllWindows().length,
        visibility: browser.debugVisibility(),
      })

      // 3) the terminal tab mounts alongside browser tabs
      await drive(`[...document.querySelectorAll('.panel-tabs .icon-btn')].find((b) => b.textContent.includes('❯'))?.click()`)
      await sleep(900)
      log('terminal', {
        xterm: await drive(`!!document.querySelector('.xterm')`),
        visibility: browser.debugVisibility(),
      })

      // 3b) collapsing and re-expanding keeps tabs, the terminal and the panes
      log('collapse', await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const names = () => [...document.querySelectorAll('.panel-tab .panel-tab-name')].map((n) => n.textContent)
        const before = names()
        document.querySelector('.top-actions.trail .icon-btn')?.click()
        await sleep(400)
        const collapsed = {
          hidden: !!document.querySelector('.side-panel.panel-collapsed'),
          displayed: getComputedStyle(document.querySelector('.side-panel')).display,
          grid: getComputedStyle(document.querySelector('.app-shell')).gridTemplateColumns,
          xtermKept: !!document.querySelector('.xterm'),
        }
        document.querySelector('.top-actions.trail .icon-btn')?.click()
        await sleep(500)
        return {
          before,
          collapsed,
          after: names(),
          xtermAfter: !!document.querySelector('.xterm'),
        }
      })()`))
      log('collapse-visibility', browser.debugVisibility())

      // 3c) A full-screen dialog must hide the native panes: they are painted
      // above the page, so no z-index can lift the dialog over them. Pick a real
      // browser tab (Git Graph shares the strip but has no native pane) and
      // prove it is visible first, or the assertion passes vacuously.
      const selectBrowserTab = (): Promise<unknown> =>
        drive(`(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
          const tab = [...document.querySelectorAll('.panel-tab')]
            .find((n) => n.textContent?.includes('example') || n.textContent?.includes('Example'))
          tab?.click()
          await sleep(500)
          return { picked: tab?.querySelector('.panel-tab-name')?.textContent ?? null }
        })()`)
      const openModal = (): Promise<unknown> =>
        drive(`(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
          const nav = [...document.querySelectorAll('.nav-item')].find((n) => n.textContent?.includes('新建工作区'))
          nav?.click()
          await sleep(600)
          return {
            navFound: !!nav,
            overlays: document.querySelectorAll('.overlay').length,
            dialog: !!document.querySelector('.overlay .icon-grid'),
          }
        })()`)
      const closeModal = (): Promise<unknown> =>
        drive(`(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
          ;[...document.querySelectorAll('.sheet-actions button')].find((b) => b.textContent?.includes('取消'))?.click()
          await sleep(800)
          return { overlays: document.querySelectorAll('.overlay').length }
        })()`)
      const picked = await selectBrowserTab()
      await sleep(400)
      const beforeModal = browser.debugVisibility()
      const modalOpened = (await openModal()) as { overlays: number; dialog: boolean }
      await sleep(600)
      const whileOpen = browser.debugVisibility()
      const modalClosed = (await closeModal()) as { overlays: number }
      await sleep(600)
      const afterClose = browser.debugVisibility()
      log('modal-park', {
        picked,
        beforeModal,
        navFound: modalOpened.dialog,
        overlaysWhileOpen: modalOpened.overlays,
        visibilityWhileOpen: whileOpen,
        overlaysAfterClose: modalClosed.overlays,
        visibilityAfterClose: afterClose,
        ok: beforeModal.visible === 1 && whileOpen.visible === 0 && afterClose.visible === 1,
      })

      // 4) dragging the panel edge resizes it and persists the width
      log('resize', await drive(`(async () => {
        try {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
          const shell = document.querySelector('.app-shell')
          const handle = document.querySelector('.panel-resizer')
          if (!shell || !handle) return { error: 'missing shell or handle' }
          const before = getComputedStyle(shell).gridTemplateColumns
          const rect = handle.getBoundingClientRect()
          const left = Math.round(rect.left)
          const top = Math.round(rect.top + 100)
          handle.dispatchEvent(new PointerEvent('pointerdown', { clientX: left, clientY: top, bubbles: true }))
          window.dispatchEvent(new PointerEvent('pointermove', { clientX: left - 120, clientY: top, bubbles: true }))
          window.dispatchEvent(new PointerEvent('pointerup', { clientX: left - 120, clientY: top, bubbles: true }))
          await sleep(300)
          return { before, after: getComputedStyle(shell).gridTemplateColumns, saved: String(localStorage.getItem('oh.panelWidth')) }
        } catch (err) {
          return { error: String(err).slice(0, 200) }
        }
      })()`))

      // Git panel: branch picker and commit dialog open from their rows.
      log('gitui', await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        ;[...document.querySelectorAll('.panel-menu-item')].find((n) => n.textContent?.includes('Git Graph'))?.click()
        await sleep(1200)
        const rows = [...document.querySelectorAll('.git-row-btn')]
        rows.find((n) => n.textContent?.includes('提交或推送'))?.click()
        await sleep(300)
        const commit = {
          open: !!document.querySelector('.git-commit-sheet'),
          branch: document.querySelector('.git-commit-branch')?.textContent,
          buttons: [...document.querySelectorAll('.git-commit-sheet .sheet-actions button')].map((b) => b.textContent),
        }
        document.querySelector('.git-commit-sheet .sheet-head .ghost')?.click()
        await sleep(200)
        ;[...document.querySelectorAll('.git-row-btn')].find((n) => n.title === '切换分支')?.click()
        await sleep(500)
        const picker = {
          open: !!document.querySelector('.git-branch-menu'),
          items: [...document.querySelectorAll('.git-branch-item')].map((n) => n.textContent?.trim()),
        }
        return { commit, picker }
      })()`))

      // Git detail pane: 本地 → commit list → commit → file diff; header diff → changes.
      log('gitdetail', await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        ;[...document.querySelectorAll('.panel-menu-item')].find((n) => n.textContent?.includes('Git Graph'))?.click()
        await sleep(1200)
        const out = {}
        ;[...document.querySelectorAll('.git-row-btn')].find((n) => n.textContent?.includes('本地'))?.click()
        await sleep(400)
        out.list = { open: !!document.querySelector('.git-detail'), rows: document.querySelectorAll('.git-detail-row').length }
        document.querySelector('.git-detail-row')?.click()
        await sleep(800)
        out.commit = { title: document.querySelector('.git-commit-title')?.textContent, files: document.querySelectorAll('.git-file-row').length }
        document.querySelector('.git-file-row')?.click()
        await sleep(800)
        out.diff = { lines: document.querySelectorAll('.diff-line').length, adds: document.querySelectorAll('.diff-line.add').length }
        document.querySelector('.git-detail-close')?.click()
        await sleep(200)
        document.querySelector('.git-diff-btn')?.click()
        await sleep(800)
        out.changes = { open: !!document.querySelector('.git-detail'), files: document.querySelectorAll('.git-file-row').length }
        return out
      })()`))

      // Review button files a chat task in the workspace with the audit goal.
      log('gitreview', await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        ;[...document.querySelectorAll('.panel-menu-item')].find((n) => n.textContent?.includes('Git Graph'))?.click()
        await sleep(1200)
        await window.api.invoke('settings:update', {
          providers: [{ id: 'fake', displayName: 'fake', api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'FAKE_KEY', models: ['fake-model'] }],
          defaultModel: { provider: 'fake', model: 'fake-model' },
        })
        await sleep(400)
        const btn = document.querySelector('.git-review-btn')
        const before = (await window.api.invoke('task:list')).length
        btn?.click()
        await sleep(1500)
        const notice = document.querySelector('.git-notice')?.textContent ?? null
        const tasks = await window.api.invoke('task:list')
        const created = tasks.find((t) => t.title?.includes('审查'))
        return {
          button: btn?.textContent,
          notice,
          created: created ? { title: created.title, status: created.status, workspaceId: created.workspaceId } : null,
          delta: tasks.length - before,
        }
      })()`))

      console.log('PANELTEST done')
      app.quit()
    })
  }

  // Phone mode: drives the real toolbar against a local server that only
  // answers mobile user agents, and checks what the page actually sees
  // (viewport, DPR, UA, touch capability, pointer media queries) as well as
  // the native view geometry, popup inheritance, and restoring desktop.
  if (process.env.WORKSTATION_BROWSERDEVICETEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
      await sleep(600)
      const drive = (code: string): Promise<unknown> => mainWindow!.webContents.executeJavaScript(code)
      const browser = await import('./services/EmbeddedBrowser.ts')
      const http = await import('node:http')
      const checks: Record<string, boolean> = {}
      const detail: Record<string, unknown> = {}
      type LogEntry = { path: string; ua: string }
      const requests: LogEntry[] = []
      const bdlog = (step: string, data: unknown): void => console.log(`BDTEST ${step} ${JSON.stringify(data)}`)
      // Never let a failed assertion hang the run: always print and quit.
      const finish = (error?: unknown): void => {
        if (error) detail.error = error instanceof Error ? error.stack ?? error.message : String(error)
        console.log(`BROWSERDEVICETEST ${JSON.stringify({ ok: false, checks, detail })}`)
        try {
          server.close()
        } catch {
          /* not started yet */
        }
        app.quit()
      }
      let server: import('node:http').Server
      try {

      const pageHtml = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PROBE</title></head><body style="margin:0">
<button id="tap" style="position:absolute;left:20px;top:20px;width:200px;height:100px">tap</button>
<script>
window.__tapLog = { touchstart: 0, pointerdown: 0, click: 0, pointerType: '' }
document.getElementById('tap').addEventListener('touchstart', () => { window.__tapLog.touchstart += 1 })
document.getElementById('tap').addEventListener('pointerdown', (e) => { window.__tapLog.pointerdown += 1; window.__tapLog.pointerType = e.pointerType })
document.getElementById('tap').addEventListener('click', () => { window.__tapLog.click += 1 })
window.__probe = {
  iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio,
  ua: navigator.userAgent, platform: navigator.platform,
  mtp: navigator.maxTouchPoints,
  coarse: matchMedia('(pointer: coarse)').matches,
  hoverNone: matchMedia('(hover: none)').matches,
  chMobile: navigator.userAgentData ? navigator.userAgentData.mobile : null,
  chPlatform: navigator.userAgentData ? navigator.userAgentData.platform : null,
  sw: screen.width, sh: screen.height,
}
</script></body></html>`

      server = http.createServer((req, res) => {
        const ua = String(req.headers['user-agent'] ?? '')
        requests.push({ path: req.url ?? '', ua })
        if (req.url === '/page') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(pageHtml)
          return
        }
        if (req.url === '/ua' || req.url === '/popup') {
          if (/iPhone|Android/.test(ua)) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>MOBILE-OK</title></head><body>ok</body></html>`)
          } else {
            res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' })
            res.end(`<!doctype html><title>DESKTOP-DENIED</title><body>denied</body>`)
          }
          return
        }
        if (req.url === '/log') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(requests))
          return
        }
        res.writeHead(404).end()
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const port = (server.address() as { port: number }).port
      const base = `http://127.0.0.1:${port}`
      const uaLine = (path: string): string =>
        [...requests].reverse().find((r) => r.path === path)?.ua ?? ''
      // Live probe: innerWidth and friends change without a reload when the
      // device metrics override changes, so never cache the snapshot in the page.
      const liveProbe = (tabId: string, id = 'tap'): Promise<Record<string, unknown> | null> =>
        browser.debugRun(
          tabId,
          `(() => ({
            iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio,
            ua: navigator.userAgent, platform: navigator.platform,
            mtp: navigator.maxTouchPoints,
            coarse: matchMedia('(pointer: coarse)').matches,
            hoverNone: matchMedia('(hover: none)').matches,
            chMobile: navigator.userAgentData ? navigator.userAgentData.mobile : null,
            chPlatform: navigator.userAgentData ? navigator.userAgentData.platform : null,
            sw: screen.width, sh: screen.height,
            tap: (() => { const el = document.getElementById('${id}'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })(),
          }))()`,
        ) as Promise<Record<string, unknown> | null>

      const openWith = (url: string): Promise<unknown> =>
        drive(`(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
          const setVal = (el, v) => {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
            setter.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true }))
          }
          if (document.querySelector('.side-panel.panel-collapsed')) {
            document.querySelector('.top-actions.trail .icon-btn')?.click()
            await sleep(400)
          }
          ;[...document.querySelectorAll('.panel-menu-item')].find((b) => b.textContent?.includes('打开浏览器'))?.click()
          await sleep(400)
          if (!document.querySelector('.browser-bar input')) {
            ;[...document.querySelectorAll('.panel-tabs .icon-btn')].find((b) => b.title === '新建标签页')?.click()
            await sleep(400)
          }
          const scope = document.querySelector('.panel-body:not(.panel-hidden)') ?? document
          const input = scope.querySelector('.browser-bar input')
          if (input) { setVal(input, '${url}'); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) }
          await sleep(1400)
          return true
        })()`)

      await openWith(`${base}/page`)
      bdlog('opened', { requests: requests.map((r) => ({ path: r.path, mobile: /iPhone|Android/.test(r.ua) })), state: browser.paneState('b1'), bounds: browser.debugBounds('b1') })
      const probeDesktop = (await browser.debugRun('b1', 'window.__probe')) as Record<string, unknown>
      if (!probeDesktop) {
        bdlog('no-probe', { url: browser.paneState('b1'), html: await browser.debugRun('b1', 'document.documentElement.outerHTML.slice(0, 600)').catch((e) => String(e)) })
      }
      const boundsDesktop = browser.debugBounds('b1')
      detail.desktop = probeDesktop

      // 1) desktop baseline: full-width viewport, no touch, desktop UA.
      checks.desktopViewport = Math.abs(Number(probeDesktop.iw) - (boundsDesktop?.width ?? -1)) <= 2
      checks.desktopNoTouch = Number(probeDesktop.mtp) === 0
      checks.desktopUa = !/iPhone|Android/.test(String(probeDesktop.ua))

      // 2) turn on phone mode on /page: the page must reload with a mobile UA
      // and expose mobile viewport/DPR/UA/touch/media-query/client-hints.
      await browser.debugRun('b1', 'window.__mark = 1')
      await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const scope = document.querySelector('.panel-body:not(.panel-hidden)') ?? document
        scope.querySelector('.browser-bar [title="手机模式"]')?.click()
        await sleep(1800)
      })()`)
      const probePhone = (await browser.debugRun('b1', 'window.__probe')) as Record<string, unknown> | null
      const markAfterToggle = await browser.debugRun('b1', 'window.__mark ?? null')
      const boundsPhone = browser.debugBounds('b1')
      const devPhone = browser.debugDevice('b1')
      detail.phone = { probePhone, markAfterToggle, boundsPhone, devPhone }
      checks.phoneReloadHappened = markAfterToggle === null
      checks.phoneReloadUa = /iPhone/.test(uaLine('/page'))
      if (probePhone) {
        checks.phoneViewport = probePhone.iw === 390 && probePhone.ih === 844
        checks.phoneDpr = probePhone.dpr === 3
        checks.phoneUa = /iPhone/.test(String(probePhone.ua)) && probePhone.platform === 'iPhone'
        checks.phoneTouch = Number(probePhone.mtp) >= 1 && probePhone.coarse === true && probePhone.hoverNone === true
        checks.phoneClientHints = probePhone.chMobile === true && probePhone.chPlatform === 'iOS'
        checks.phoneScreen = probePhone.sw === 390 && probePhone.sh === 844
      }
      checks.phoneDebuggerAttached = devPhone.attached === true && devPhone.device?.presetId === 'iphone-14'
      // The native view covers the scaled device rect, not the whole holder.
      const holderPhone = (await drive(`(() => {
        const el = document.querySelector('.panel-body:not(.panel-hidden) .browser-holder')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
      })()`)) as { x: number; y: number; width: number; height: number } | null
      const scale = devPhone.device?.scale ?? 0
      const expW = Math.round(390 * scale)
      const expH = Math.round(844 * scale)
      checks.phoneBoundsSize = !!boundsPhone && boundsPhone.width === expW && boundsPhone.height === expH
      checks.phoneBoundsCentered =
        !!boundsPhone && !!holderPhone &&
        Math.abs(boundsPhone.x - (holderPhone.x + Math.floor((holderPhone.width - boundsPhone.width) / 2))) <= 1 &&
        Math.abs(boundsPhone.y - (holderPhone.y + Math.floor((holderPhone.height - boundsPhone.height) / 2))) <= 1

      // 3) server-side detection: /ua opens only for the mobile UA now.
      const navTo = (path: string): Promise<unknown> =>
        drive(`(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
          const setVal = (el, v) => {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
            setter.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true }))
          }
          const scope = document.querySelector('.panel-body:not(.panel-hidden)') ?? document
          const input = scope.querySelector('.browser-bar input')
          setVal(input, '${base}${path}'); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
          await sleep(1100)
        })()`)
      await navTo('/ua')
      const uaMobileTitle = await browser.debugRun('b1', 'document.title')
      checks.uaAllowsMobile = uaMobileTitle === 'MOBILE-OK'
      checks.uaMobileRequest = /iPhone/.test(uaLine('/ua'))

      // 4) back to /page in phone mode, rotate: swaps viewport, keeps the
      // page (no reload), and the debugged state follows.
      await navTo('/page')
      await browser.debugRun('b1', 'window.__mark = 42')
      await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const scope = document.querySelector('.panel-body:not(.panel-hidden)') ?? document
        scope.querySelector('.browser-device-bar [title="旋转屏幕"]')?.click()
        await sleep(1300)
      })()`)
      const probeLand = (await liveProbe('b1')) as Record<string, unknown>
      const markLand = await browser.debugRun('b1', 'window.__mark ?? null')
      const devLand = browser.debugDevice('b1')
      detail.landscape = { probeLand, markLand, devLand }
      checks.rotateViewport = probeLand.iw === 844 && probeLand.ih === 390 && probeLand.sw === 844 && probeLand.sh === 390
      checks.rotateNoReload = markLand === 42
      checks.rotateState = devLand.device?.landscape === true

      // 5) switch to Pixel 7: Android UA / platform / CH, still landscape size.
      await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const scope = document.querySelector('.panel-body:not(.panel-hidden)') ?? document
        scope.querySelector('.browser-device-select')?.click()
        await sleep(250)
        ;[...document.querySelectorAll('.select-option')].find((b) => b.textContent?.includes('Pixel 7'))?.click()
        await sleep(1300)
      })()`)
      const probePixel = (await liveProbe('b1')) as Record<string, unknown>
      const markPixel = await browser.debugRun('b1', 'window.__mark ?? null')
      const devPixel = browser.debugDevice('b1')
      const uiDimPixel = await drive(
        `document.querySelector('.panel-body:not(.panel-hidden) .browser-device-dim')?.textContent ?? null`,
      )
      detail.pixel = { probePixel, markPixel, devPixel, uiDimPixel }
      checks.pixelUa = /Pixel 7/.test(String(probePixel.ua)) && /Chrome\//.test(String(probePixel.ua))
      checks.pixelCh = probePixel.chPlatform === 'Android' && probePixel.chMobile === true
      checks.pixelViewport = probePixel.iw === 915 && probePixel.ih === 412
      checks.pixelNoReload = markPixel === 42

      // 6) touch input: click the button through sendInputEvent and expect
      // pointerType 'touch' (mouse input is converted by the touch emulator).
      const tapInfo = probePixel.tap as { x: number; y: number } | null
      const scaleNow = (browser.debugDevice('b1').device?.scale ?? 1) || 1
      if (tapInfo) {
        browser.debugClick('b1', Math.round(tapInfo.x * scaleNow), Math.round(tapInfo.y * scaleNow))
      }
      await sleep(600)
      const tapLog = (await browser.debugRun('b1', 'window.__tapLog')) as
        | { touchstart: number; pointerdown: number; click: number; pointerType: string }
        | null
      detail.touch = { tapInfo, scaleNow, tapLog }
      checks.touchEmulated =
        !!tapLog &&
        tapLog.touchstart >= 1 &&
        tapLog.pointerType === 'touch' &&
        tapLog.click >= 1

      // 7) popup inherits phone mode: first request is mobile, same preset.
      await browser.debugRun(
        'b1',
        `(() => { window.open('${base}/popup', '_blank'); return true })()`,
      )
      await sleep(1700)
      const popupTitle = await browser.debugRun('b2', 'document.title')
      const popupDev = browser.debugDevice('b2')
      const popupProbe = await browser.debugRun(
        'b2',
        `(() => ({ iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, ua: navigator.userAgent }))()`,
      ) as Record<string, unknown> | null
      detail.popup = { popupTitle, popupDev, popupProbe }
      checks.popupInherited = popupDev.device?.presetId === devPixel.device?.presetId
      checks.popupInheritedLandscape = popupDev.device?.landscape === true
      checks.popupMobileUa = /iPhone|Android/.test(uaLine('/popup'))
      checks.popupTitle = popupTitle === 'MOBILE-OK'
      checks.popupViewport = !!popupProbe && popupProbe.iw === 915 && popupProbe.ih === 412

      // 8) modal overlay still hides native views in phone mode.
      const modalOpen = (await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        ;[...document.querySelectorAll('.panel-tab')].find((n) => n.textContent?.includes('PROBE'))?.click()
        await sleep(500)
        const nav = [...document.querySelectorAll('.nav-item')].find((n) => n.textContent?.includes('新建工作区'))
        nav?.click()
        await sleep(600)
        return { overlays: document.querySelectorAll('.overlay').length }
      })()`)) as { overlays: number }
      const visibilityWhileModal = browser.debugVisibility()
      await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        ;[...document.querySelectorAll('.sheet-actions button')].find((b) => b.textContent?.includes('取消'))?.click()
        await sleep(700)
      })()`)
      const visibilityAfterModal = browser.debugVisibility()
      detail.modalPark = { modalOpen, visibilityWhileModal, visibilityAfterModal }
      checks.modalParkHides = modalOpen.overlays >= 1 && visibilityWhileModal.visible === 0
      checks.modalParkRestores = visibilityAfterModal.visible === 1

      // 8b) shrinking the panel refits the emulated screen without a reload.
      const scaleBeforeShrink = browser.debugDevice('b1').device?.scale ?? 0
      await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const handle = document.querySelector('.panel-resizer')
        if (!handle) return false
        const rect = handle.getBoundingClientRect()
        const left = Math.round(rect.left)
        const top = Math.round(rect.top + 100)
        handle.dispatchEvent(new PointerEvent('pointerdown', { clientX: left, clientY: top, bubbles: true }))
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: left + 80, clientY: top, bubbles: true }))
        window.dispatchEvent(new PointerEvent('pointerup', { clientX: left + 80, clientY: top, bubbles: true }))
        await sleep(900)
        return true
      })()`)
      const devShrunk = browser.debugDevice('b1')
      const markShrunk = await browser.debugRun('b1', 'window.__mark ?? null')
      const probeShrunk = (await liveProbe('b1')) as Record<string, unknown>
      const boundsShrunk = browser.debugBounds('b1')
      detail.shrink = { scaleBeforeShrink, devShrunk, markShrunk, boundsShrunk }
      checks.shrinkScaleFollows =
        (devShrunk.device?.scale ?? 1) < scaleBeforeShrink &&
        !!boundsShrunk &&
        boundsShrunk.width === Math.round(915 * (devShrunk.device?.scale ?? 0))
      checks.shrinkNoReload = markShrunk === 42 && probeShrunk.iw === 915 && probeShrunk.ih === 412

      // 9) turn phone mode off: debugger detaches, desktop viewport/UA return,
      // and the reload request carries a desktop UA.
      await drive(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const scope = document.querySelector('.panel-body:not(.panel-hidden)') ?? document
        scope.querySelector('.browser-bar [title="手机模式"]')?.click()
        await sleep(1800)
      })()`)
      const probeBack = (await browser.debugRun('b1', 'window.__probe')) as Record<string, unknown>
      const devBack = browser.debugDevice('b1')
      const boundsBack = browser.debugBounds('b1')
      detail.back = { probeBack, devBack, boundsBack, lastPageUa: uaLine('/page') }
      checks.offDetached = devBack.attached === false && devBack.device === null
      checks.offViewport = Number(probeBack?.iw) === (boundsBack?.width ?? -2)
      checks.offNoTouch = Number(probeBack?.mtp) === 0
      checks.offDesktopUa = !/iPhone|Android/.test(String(probeBack?.ua)) && !/iPhone|Android/.test(uaLine('/page'))

      const allOk = Object.values(checks).every(Boolean)
      console.log(`BROWSERDEVICETEST ${JSON.stringify({ ok: allOk, checks, detail })}`)
      server.close()
      app.quit()
      } catch (error) {
        finish(error)
      }
    })
  }

  // No workspaces at all: the panel must offer the browser but grey out Git and
  // the terminal, since neither has a folder to work in.
  if (process.env.WORKSTATION_PANELTEST_EMPTY === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await mainWindow!.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        await sleep(600)
        document.querySelector('.top-actions.trail .icon-btn')?.click()
        await sleep(500)
        const items = [...document.querySelectorAll('.panel-menu-item')].map((n) => ({
          text: n.textContent?.trim(),
          disabled: n.disabled === true,
        }))
        const before = document.querySelectorAll('.panel-tab').length
        // Disabled entries must not open a tab even when clicked programmatically.
        ;[...document.querySelectorAll('.panel-menu-item')].find((n) => n.textContent?.includes('Git Graph'))?.click()
        ;[...document.querySelectorAll('.panel-menu-item')].find((n) => n.textContent?.includes('打开终端'))?.click()
        await sleep(300)
        return { items, tabsBefore: before, tabsAfter: document.querySelectorAll('.panel-tab').length }
      })()`)
      console.log(`PANELTEST-EMPTY ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  if (process.env.WORKSTATION_UITEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await mainWindow?.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const q = (s) => document.querySelector(s)
        const clickText = (sel, text) => {
          const el = [...document.querySelectorAll(sel)].find((n) => n.textContent?.includes(text))
          el?.click(); return !!el
        }
        // seed a styled workspace through the real store path
        const ws = await window.__ohAddWorkspace('ocean_harness', ['/tmp'], { icon: 'flask', color: '#356a43' })
        await sleep(350)
        const railStyled = !!q('.sidebar .ws-icon')
        // open new session
        clickText('.sidebar-body .nav-item', '新建任务')
        await sleep(350)
        const picker = !!q('.ws-picker')
        const pickerLabel = q('.ws-trigger')?.textContent ?? null
        // open the create-workspace dialog from the picker
        q('.ws-trigger')?.click()
        await sleep(200)
        const menuOpen = !!q('.ws-menu')
        const menuHasNew = clickText('.ws-menu-row', '新建分组')
        await sleep(300)
        const dialogOpen = !!q('.sheet .icon-grid')
        const iconCells = document.querySelectorAll('.icon-cell').length
        const colorCells = document.querySelectorAll('.color-cell').length

        // The composer bar must give way in a narrow chat column instead of
        // pushing the model name out of the input box: the permission label
        // collapses to its icon, then the model name ellipsizes.
        clickText('.sheet-actions button', '取消')
        await sleep(300)
        const card = q('.composer-card')
        const frame = card?.parentElement
        const bar = q('.composer-bar')
        const permName = q('.perm-trigger-name')
        const modelName = q('.model-picker-name')
        const modelTrigger = q('.model-picker-trigger')
        // The catalog may be empty in a fresh profile; a long literal makes the
        // ellipsis measurable (React does not re-render unless state changes).
        if (modelName) modelName.textContent = 'bailian-deepseek-v3-extremely-long-model-name'
        const squeeze = {}
        if (frame && bar && permName && modelName && modelTrigger) {
          const measure = async (width) => {
            frame.style.width = width
            await sleep(450)
            return {
              card: Math.round(card.getBoundingClientRect().width),
              permLabel: getComputedStyle(permName).display,
              modelTrigger: Math.round(modelTrigger.getBoundingClientRect().width),
              nameClipped: modelName.scrollWidth > modelName.clientWidth + 1,
              overflow: bar.scrollWidth - bar.clientWidth,
            }
          }
          squeeze.wide = await measure('620px')
          squeeze.mid = await measure('430px')
          squeeze.narrow = await measure('330px')
          frame.style.width = ''
          await sleep(300)
        }
        return {
          seeded: !!ws?.id, railStyled, picker, pickerLabel,
          menuOpen, menuHasNew, dialogOpen, iconCells, colorCells,
          composerSqueeze: squeeze,
        }
      })()`)
      console.log(`UITEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  // Click the rail's "插件" entry and assert only user-managed plugins render
  // (dsh-shipped bundles are hidden). Read-only: no install/remove is triggered.
  if (process.env.WORKSTATION_PLUGINTEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await mainWindow?.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const q = (s) => document.querySelector(s)
        // The nav renders after first paint; poll briefly instead of clicking too early.
        let nav = null
        for (let i = 0; i < 30 && !nav; i++) {
          nav = [...document.querySelectorAll('.sidebar-body .nav-item')].find((n) => n.textContent?.includes('插件')) ?? null
          if (!nav) await sleep(200)
        }
        nav?.click()
        await sleep(800)
        const backButtons = [...document.querySelectorAll('.plugins-panel button')]
          .filter((n) => n.textContent?.includes('返回对话')).length
        // Row titles per group, so the 基础插件 rows (dsh-base / acp-app) are checkable.
        const groups = [...document.querySelectorAll('.settings-group')].map((g) => ({
          title: g.querySelector('.group-title')?.textContent ?? null,
          rows: [...g.querySelectorAll('.plugin-head .plugin-name')].map((n) => n.textContent),
        }))
        return {
          navFound: !!nav,
          title: q('.topbar .doc-title')?.textContent ?? null,
          hasPanel: !!q('.plugins-panel'),
          rows: document.querySelectorAll('.plugin-row').length,
          groupTitles: [...document.querySelectorAll('.group-title')].map((n) => n.textContent),
          groups,
          backButtons,
        }
      })()`)
      console.log(`PLUGINTEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  if (process.env.WORKSTATION_IPCTEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await mainWindow?.webContents.executeJavaScript(`(async () => {
        const call = (ch, ...args) => window.api.invoke(ch, ...args)
        const ws = await call('ws:add', 'ipctest', ['/tmp'])
        // Models are mandatory now: register one provider so a null-model task
        // resolves to it instead of inheriting DSH's built-in route.
        await call('settings:update', { providers: [{ id: 'fake', displayName: 'Fake', api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'WORKSTATION_FAKE_API_KEY', models: ['fake-model'] }] })
        const created = await call('task:create', { workspaceId: ws.id, title: 'ipc', goal: 'ping', model: null, mcpServerIds: [] })
        const settings = await call('settings:get')
        const listed = await call('task:list')
        const detail = await call('task:get', created.id)
        const plugins = await call('plugin:list')
        return {
          ok: true,
          wsCreated: !!ws.id,
          taskCreated: !!created.id && created.status === 'queued',
          modelResolved: created.model?.provider === 'fake',
          settingsShape: !!(settings && Array.isArray(settings.providers)),
          listed: listed.length,
          timelineArray: Array.isArray(detail.timeline),
          pluginsListed: Array.isArray(plugins),
          bundleCount: plugins.filter((p) => p.kind === 'bundle').length,
          logDir: await call('task:sessionLogDir', created.id),
        }
      })()`)
      console.log(`IPCTEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  // Queue while a turn runs: enqueue → auto-send on settle → edit / reorder / steer.
  if (process.env.WORKSTATION_QUEUETEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await runQueueTest(runtime)
      console.log(`QUEUETEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  if (process.env.WORKSTATION_STEERTEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await runSteerTest(runtime)
      console.log(`STEERTEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  if (process.env.WORKSTATION_CONTINUETEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await runContinueTest(runtime)
      console.log(`CONTINUETEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  if (process.env.WORKSTATION_SENDTEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await runSendTest(runtime)
      console.log(`SENDTEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  // Task-flow self-check: exercises the service layer against real DSH. Without
  // credentials it must fail closed (task parks at needs_you with an error).
  if (process.env.WORKSTATION_TASKTEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await runTaskSelfTest(runtime)
      console.log(`TASKTEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  // Session row actions (rename / delete-with-confirm / archive + restore in
  // settings) driven through the real DOM, the same clicks a user makes.
  if (process.env.WORKSTATION_SESSIONTEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await mainWindow?.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const q = (s) => document.querySelector(s)
        const clickText = (sel, text) => {
          const el = [...document.querySelectorAll(sel)].find((n) => n.textContent?.includes(text))
          el?.click(); return !!el
        }
        const setVal = (el, v) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true }))
        }
        await sleep(800)
        // The account menu only carries 设置 while signed in, so sign in through
        // the real dialog first — same path a user takes to reach settings.
        q('.sidebar-foot .foot-user')?.click()
        await sleep(250)
        clickText('.account-menu .menu-row', '登录')
        await sleep(300)
        const loginInputs = document.querySelectorAll('.login-sheet input')
        if (loginInputs.length >= 2) {
          setVal(loginInputs[0], 'test@example.com')
          setVal(loginInputs[1], 'abc12345')
          loginInputs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        }
        await sleep(1200)
        const rows = () => [...document.querySelectorAll('.task-item')]
        const rowTitle = (i) => rows()[i]?.querySelector('.task-title')?.textContent ?? null
        const hasMore = rows().every((r) => !!r.querySelector('.task-more'))

        // 1) open the ⋯ menu on the first row
        rows()[0]?.querySelector('.task-more')?.click()
        await sleep(250)
        const menuItems = [...document.querySelectorAll('.session-menu .menu-row')].map((n) => n.textContent?.trim())
        const menuFloating = !!q('.session-menu')
        // Regression guards: the delete row must not be painted as a filled red
        // button, and the trigger's glyph must be centred in its 24px hit area.
        const dangerStyle = (() => {
          const row = [...document.querySelectorAll('.session-menu .menu-row')].find((n) => n.textContent?.includes('删除'))
          const more = rows()[0]?.querySelector('.task-more')
          if (!row || !more) return null
          const rowStyle = getComputedStyle(row)
          const moreStyle = getComputedStyle(more)
          const moreRect = more.getBoundingClientRect()
          const menuRect = q('.session-menu').getBoundingClientRect()
          return {
            redFill: rowStyle.backgroundColor !== 'rgba(0, 0, 0, 0)',
            morePadding: moreStyle.padding,
            moreSize: [Math.round(moreRect.width), Math.round(moreRect.height)],
            anchorGap: Math.round(menuRect.top - moreRect.bottom),
            anchorRightDelta: Math.round(menuRect.right - moreRect.right),
          }
        })()

        // 2) rename through the dialog
        clickText('.session-menu .menu-row', '重命名')
        await sleep(300)
        const renameOpen = !!q('.sheet input')
        const input = q('.sheet input')
        if (input) setVal(input, '改名后的会话')
        await sleep(100)
        clickText('.sheet-actions button', '保存')
        await sleep(600)
        const renamed = rowTitle(0)

        // 3) archive it, then confirm it leaves the list
        rows()[0]?.querySelector('.task-more')?.click()
        await sleep(250)
        clickText('.session-menu .menu-row', '归档')
        await sleep(600)
        const afterArchive = rows().length

        // 4) restore from 设置 · 会话归档
        q('.sidebar-foot .foot-user')?.click()
        await sleep(250)
        clickText('.account-menu .menu-row', '设置')
        await sleep(400)
        clickText('.settings-nav-item', '会话归档')
        await sleep(400)
        const archiveRows = [...document.querySelectorAll('.archive-row .task-title')].map((n) => n.textContent)
        clickText('.archive-row button', '恢复')
        await sleep(600)
        const archiveEmpty = !!q('.settings-panel') && document.body.innerText.includes('还没有归档的会话')
        const settingsClose = q('.settings-content-head button')
        settingsClose?.click()
        await sleep(300)
        const afterRestore = rows().length

        // 4b) archived rows also offer a delete action: archive one, delete it
        // from settings, and confirm it is gone from the store.
        rows()[0]?.querySelector('.task-more')?.click()
        await sleep(250)
        clickText('.session-menu .menu-row', '归档')
        await sleep(500)
        const beforeSettings = (await window.api.invoke('task:list')).length
        q('.sidebar-foot .foot-user')?.click()
        await sleep(250)
        clickText('.account-menu .menu-row', '设置')
        await sleep(400)
        clickText('.settings-nav-item', '会话归档')
        await sleep(400)
        const archiveDeleteButtons = [...document.querySelectorAll('.archive-row button')]
          .filter((n) => n.textContent?.trim() === '删除').length
        clickText('.archive-row button', '删除')
        await sleep(350)
        const archiveDeleteCopy = q('.overlay .sheet')?.innerText ?? ''
        clickText('.overlay .sheet-actions button', '取消')
        await sleep(300)
        const afterArchiveDeleteCancel = (await window.api.invoke('task:list')).length
        clickText('.archive-row button', '删除')
        await sleep(350)
        clickText('.overlay .sheet-actions button', '删除')
        await sleep(700)
        const afterArchiveDelete = (await window.api.invoke('task:list')).length
        q('.settings-content-head button')?.click()
        await sleep(300)

        // 5) delete: dialog copy first, cancel must not remove anything
        rows()[0]?.querySelector('.task-more')?.click()
        await sleep(250)
        clickText('.session-menu .menu-row', '删除会话')
        await sleep(300)
        const deleteCopy = q('.sheet')?.innerText ?? ''
        clickText('.sheet-actions button', '取消')
        await sleep(300)
        const afterCancel = rows().length
        rows()[0]?.querySelector('.task-more')?.click()
        await sleep(250)
        clickText('.session-menu .menu-row', '删除会话')
        await sleep(300)
        clickText('.sheet-actions button', '删除')
        await sleep(700)
        const afterDelete = rows().length
        const listed = await window.api.invoke('task:list')

        return { hasMore, menuFloating, menuItems, dangerStyle, renameOpen, renamed, afterArchive,
          archiveRows, archiveEmpty, afterRestore, beforeSettings, archiveDeleteButtons,
          archiveDeleteCopy, afterArchiveDeleteCancel, afterArchiveDelete,
          deleteCopy, afterCancel, afterDelete, listedCount: listed.length }
      })()`)
      console.log(`SESSIONTEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  // Workspace row actions: 编辑 / 删除(确认) / 归档, archive filter and restore.
  if (process.env.WORKSTATION_WSTEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await mainWindow?.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const q = (s) => document.querySelector(s)
        const clickText = (sel, text) => {
          const el = [...document.querySelectorAll(sel)].find((n) => n.textContent?.includes(text))
          el?.click(); return !!el
        }
        const setVal = (el, v) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true }))
        }
        await sleep(800)
        // Sign in so the account menu exposes 设置.
        q('.sidebar-foot .foot-user')?.click()
        await sleep(250)
        clickText('.account-menu .menu-row', '登录')
        await sleep(300)
        const loginInputs = document.querySelectorAll('.login-sheet input')
        if (loginInputs.length >= 2) {
          setVal(loginInputs[0], 'test@example.com')
          setVal(loginInputs[1], 'abc12345')
          loginInputs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        }
        await sleep(1200)

        const wsRows = () => [...document.querySelectorAll('.ws-group')]
        const taskRows = () => [...document.querySelectorAll('.task-item')]

        // 1) ⋯ opens 编辑 / 删除 / 归档
        wsRows()[0]?.querySelector('.ws-edit')?.click()
        await sleep(250)
        const wsMenu = [...document.querySelectorAll('.session-menu .menu-row')].map((n) => n.textContent?.trim())

        // 2) 编辑 opens the workspace dialog
        clickText('.session-menu .menu-row', '编辑')
        await sleep(350)
        const editOpen = !!q('.sheet .icon-grid')
        clickText('.sheet-actions button', '取消')
        await sleep(300)

        // 3) 归档 removes the workspace (and its sessions) from the rail
        wsRows()[0]?.querySelector('.ws-edit')?.click()
        await sleep(250)
        clickText('.session-menu .menu-row', '归档')
        await sleep(600)
        const afterArchive = { ws: wsRows().length, tasks: taskRows().length }

        // 4) settings archive: workspace filter lists it, restore brings it back
        q('.sidebar-foot .foot-user')?.click()
        await sleep(250)
        clickText('.account-menu .menu-row', '设置')
        await sleep(400)
        clickText('.settings-nav-item', '会话归档')
        await sleep(400)
        const segments = [...document.querySelectorAll('.archive-filter .segment')].map((n) => n.textContent?.trim())
        clickText('.archive-filter .segment', '工作区')
        await sleep(300)
        const archivedWsNames = [...document.querySelectorAll('.archive-row .task-title')].map((n) => n.textContent)
        // Archived workspaces also offer 删除: cancel keeps it, confirm removes it.
        const wsArchiveDeleteButtons = [...document.querySelectorAll('.archive-row button')]
          .filter((n) => n.textContent?.trim() === '删除').length
        clickText('.archive-row button', '删除')
        await sleep(350)
        const wsArchiveDeleteCopy = q('.overlay .sheet')?.innerText ?? ''
        clickText('.overlay .sheet-actions button', '取消')
        await sleep(300)
        const wsAfterCancel = (await window.api.invoke('ws:list')).length
        clickText('.archive-row button', '删除')
        await sleep(350)
        clickText('.overlay .sheet-actions button', '删除')
        await sleep(800)
        const wsAfterDelete = (await window.api.invoke('ws:list')).length
        q('.settings-content-head button')?.click()
        await sleep(300)
        const afterRestore = { ws: wsRows().length, tasks: taskRows().length }

        // 5) delete: copy, cancel keeps it, confirm removes workspace + sessions
        wsRows()[0]?.querySelector('.ws-edit')?.click()
        await sleep(250)
        clickText('.session-menu .menu-row', '删除')
        await sleep(300)
        const deleteCopy = q('.sheet')?.innerText ?? ''
        clickText('.sheet-actions button', '取消')
        await sleep(300)
        const afterCancel = wsRows().length
        wsRows()[0]?.querySelector('.ws-edit')?.click()
        await sleep(250)
        clickText('.session-menu .menu-row', '删除')
        await sleep(300)
        clickText('.sheet-actions button', '删除')
        await sleep(800)
        const afterDelete = { ws: wsRows().length, tasks: taskRows().length,
          stores: (await window.api.invoke('ws:list')).length, tasksStore: (await window.api.invoke('task:list')).length }

        return { wsMenu, editOpen, afterArchive, segments, archivedWsNames,
          wsArchiveDeleteButtons, wsArchiveDeleteCopy, wsAfterCancel, wsAfterDelete, afterRestore,
          deleteCopy, afterCancel, afterDelete }
      })()`)
      console.log(`WSTEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  // Font-size slider: moving it must resize the conversation area and must not
  // shift the slider itself (label width is fixed).
  if (process.env.WORKSTATION_FONTTEST === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const result = await mainWindow?.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const q = (s) => document.querySelector(s)
        const clickText = (sel, text) => {
          const el = [...document.querySelectorAll(sel)].find((n) => n.textContent?.includes(text))
          el?.click(); return !!el
        }
        await sleep(800)
        const footLabel = () => q('.sidebar-foot .avatar-name')?.textContent?.trim() ?? null
        const step0 = { foot: footLabel() }
        q('.sidebar-foot .foot-user')?.click()
        await sleep(250)
        const menuItems = [...document.querySelectorAll('.account-menu .menu-row')].map((n) => n.textContent?.trim())
        const clickedLogin = clickText('.account-menu .menu-row', '登录')
        await sleep(300)
        const loginOpen = !!q('.login-sheet input')
        const loginInputs = document.querySelectorAll('.login-sheet input')
        if (loginInputs.length >= 2) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(loginInputs[0], 'test@example.com')
          loginInputs[0].dispatchEvent(new Event('input', { bubbles: true }))
          setter.call(loginInputs[1], 'abc12345')
          loginInputs[1].dispatchEvent(new Event('input', { bubbles: true }))
        }
        await sleep(200)
        clickText('.login-sheet .sheet-actions button', '登录')
        await sleep(1600)
        const step1 = { foot: footLabel(), status: await window.api.invoke('auth:status') }
        q('.sidebar-foot .foot-user')?.click()
        await sleep(250)
        const menu2 = [...document.querySelectorAll('.account-menu .menu-row')].map((n) => n.textContent?.trim())
        const opened = clickText('.account-menu .menu-row', '设置')
        await sleep(500)
        const slider = q('.font-slider input[type=range]')
        const label = q('.font-slider-label')
        if (!slider) return { ok: false, reason: 'no slider', step0, menuItems, clickedLogin, loginOpen, step1, menu2, opened }
        const feedSize = () => {
          const main = q('.main')
          if (!main) return null
          const host = document.createElement('div')
          host.className = 'scroll'
          const probe = document.createElement('div')
          probe.className = 'row-user'
          probe.textContent = 'x'
          host.appendChild(probe)
          main.appendChild(host)
          const size = getComputedStyle(probe).fontSize
          host.remove()
          return size
        }
        const sliderPos = () => Math.round(slider.getBoundingClientRect().left)
        const setSlider = async (v) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(slider, String(v))
          slider.dispatchEvent(new Event('input', { bubbles: true }))
          slider.dispatchEvent(new Event('change', { bubbles: true }))
          await sleep(450)
        }
        const before = { size: feedSize(), pos: sliderPos(), step: Number(slider.value) }
        await setSlider(6)
        const max = { label: label?.textContent, size: feedSize(), pos: sliderPos() }
        await setSlider(1)
        const min = { label: label?.textContent, size: feedSize(), pos: sliderPos() }
        const scale = getComputedStyle(q('.app-shell')).getPropertyValue('--chat-scale').trim()
        // Leave the user's setting as it was.
        await setSlider(before.step)
        return { ok: true, before, max, min, scale }
      })()`)
      console.log(`FONTTEST ${JSON.stringify(result)}`)
      app.quit()
    })
  }

  // Links honour the user's "link open" preference: embedded pane or OS browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const linkOpen = runtime?.settings.read().general.linkOpen ?? 'embedded'
    if (linkOpen === 'embedded' && mainWindow) {
      // The panel must be showing the browser tab for the view to be visible;
      // tell the renderer to open it there.
      mainWindow.webContents.send(EVT.openLink, url)
    } else {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  // In-page navigation must never replace the app: an anchor whose href the
  // sanitizer emptied still navigates to the current document, which would
  // reload the renderer and drop the user back at the end of the transcript.
  const appOrigin = process.env.ELECTRON_RENDERER_URL
    ? new URL(process.env.ELECTRON_RENDERER_URL).origin
    : 'file://'
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const target = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : appOrigin
    if (target.startsWith(appOrigin)) return
    event.preventDefault()
    if (/^(?:https?|mailto):/i.test(url)) void shell.openExternal(url)
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function buildMenu(): void {
  // Roles keep the accelerator platform-correct (Cmd on macOS, Ctrl on Windows).
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin'
      ? [{ role: 'appMenu' as const }]
      : []),
    { role: 'editMenu' },
    {
      label: '视图',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

app.whenReady().then(async () => {
  buildMenu()
  // Unpackaged runs keep Electron's stock Dock icon, so override it explicitly.
  if (process.platform === 'darwin' && !app.isPackaged) {
    const icon = nativeImage.createFromPath(brandIcon())
    if (!icon.isEmpty()) app.dock?.setIcon(icon)
  }
  if (
    process.env.WORKSTATION_LOGINTEST === '1' ||
    process.env.WORKSTATION_SESSIONTEST === '1' ||
    process.env.WORKSTATION_WSTEST === '1' ||
    process.env.WORKSTATION_FONTTEST === '1'
  ) {
    await startLoginTestServer()
    process.env.WORKSTATION_BACKEND_URL = `http://127.0.0.1:${loginTestPort}`
  }
  runtime = createRuntime(() => mainWindow)
  // Panel test needs a real workspace so Git Graph has a folder to read.
  if (process.env.WORKSTATION_PANELTEST === '1' && runtime.tasks.listWorkspaces().length === 0) {
    runtime.tasks.addWorkspace('panel-test', [process.cwd()])
  }
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// Reap DSH children before exiting so no session lock lingers on disk.
app.on('before-quit', () => {
  runtime?.shutdown()
  runtime = null
})

/**
 * Drive the service layer end to end inside the real main process.
 * With no credentials this is expected to fail closed; the assertions below
 * check that the task lands in `needs_you` with a recorded error.
 */
async function runTaskSelfTest(rt: Runtime | null): Promise<Record<string, unknown>> {
  if (!rt) return { ok: false, reason: 'runtime missing' }

  // Optional fake-provider wiring for a full run without credentials.
  const fakeBase = process.env.WORKSTATION_FAKE_PROVIDER
  const fakeModel = process.env.WORKSTATION_FAKE_MODEL
  if (fakeBase && fakeModel) {
    rt.settings.write({
      ...rt.settings.read(),
      defaultModel: { provider: 'fake', model: fakeModel },
      providers: [
        {
          id: 'fake',
          displayName: 'Fake',
          api: 'openai-completions',
          baseURL: fakeBase,
          apiKeyEnv: 'WORKSTATION_FAKE_API_KEY',
          models: [fakeModel],
        },
      ],
    })
    rt.secrets.set('WORKSTATION_FAKE_API_KEY', process.env.WORKSTATION_FAKE_SECRET ?? 'fake-key')
  }

  const answer = process.env.WORKSTATION_FAKE_APPROVAL ?? 'allow-once'
  const ws = rt.tasks.addWorkspace('selftest', [process.cwd()])
  const task = rt.tasks.createTask({
    workspaceId: ws.id,
    title: 'selftest',
    goal: '执行验证',
    model: fakeBase && fakeModel ? { provider: 'fake', model: fakeModel } : null,
  })
  const created = task.status
  let startError: string | null = null
  try {
    await rt.tasks.startTask(task.id)
  } catch (error) {
    startError = error instanceof Error ? error.message : String(error)
  }
  // The prompt runs async; give the fake model time to finish and approve any
  // escalation it requests so the timeline records the full round.
  await new Promise((resolve) => setTimeout(resolve, 4000))
  for (const approval of rt.approvals.list(task.id)) {
    rt.approvals.decide(approval.id, answer === 'reject-once' ? 'reject-once' : 'allow-once')
  }
  await new Promise((resolve) => setTimeout(resolve, 2500))

  const after = rt.tasks.getTask(task.id)
  const timeline = rt.tasks.getTimeline(task.id)
  return {
    ok: after?.status !== 'queued',
    created,
    statusAfter: after?.status,
    startError: startError?.slice(0, 200) ?? null,
    lastError: after?.lastError?.slice(0, 200) ?? null,
    timelineKinds: timeline.map((event) => event.kind),
    timelineCount: timeline.length,
  }
}

/**
 * Queue verification against real DSH: a slow fake model keeps the first turn
 * running while two messages are queued, then the queue must drain in order
 * after the turn settles, and a steered message must interrupt and go out.
 */
async function runQueueTest(rt: Runtime | null): Promise<Record<string, unknown>> {
  if (!rt) return { ok: false, reason: 'runtime missing' }
  const fakeBase = process.env.WORKSTATION_FAKE_PROVIDER
  const fakeModel = process.env.WORKSTATION_FAKE_MODEL
  if (!fakeBase || !fakeModel) return { ok: false, reason: '需要 WORKSTATION_FAKE_PROVIDER / MODEL' }
  rt.settings.write({
    ...rt.settings.read(),
    defaultModel: { provider: 'fake', model: fakeModel },
    providers: [
      {
        id: 'fake',
        displayName: 'Fake',
        api: 'openai-completions',
        baseURL: fakeBase,
        apiKeyEnv: 'WORKSTATION_FAKE_API_KEY',
        models: [fakeModel],
      },
    ],
  })
  rt.secrets.set('WORKSTATION_FAKE_API_KEY', process.env.WORKSTATION_FAKE_SECRET ?? 'fake-key')

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const userTexts = (taskId: string): string[] =>
    rt.tasks
      .getTimeline(taskId)
      .filter((event) => event.kind === 'user')
      .map((event) => (event.kind === 'user' ? event.text : ''))

  const ws = rt.tasks.addWorkspace('queuetest', [process.cwd()])
  const task = rt.tasks.createTask({
    workspaceId: ws.id,
    title: 'queuetest',
    goal: '第一轮',
    model: { provider: 'fake', model: fakeModel },
  })
  await rt.tasks.startTask(task.id)
  await sleep(1500)
  const runningBeforeQueue = rt.tasks.getTask(task.id)?.status

  await rt.tasks.sendPrompt(task.id, '排队二')
  await rt.tasks.sendPrompt(task.id, '排队三')
  const queuedIds = (rt.tasks.getTask(task.id)?.queued ?? []).map((entry) => entry.id)
  const queuedTexts = (rt.tasks.getTask(task.id)?.queued ?? []).map((entry) => entry.text)
  // Not sent yet: the timeline must still show only the goal.
  const textsWhileRunning = userTexts(task.id)

  rt.tasks.updateQueue(task.id, queuedIds[0], { kind: 'edit', text: '排队二（改）' })
  rt.tasks.updateQueue(task.id, queuedIds[1], { kind: 'move', toIndex: 0 })
  const afterReorder = (rt.tasks.getTask(task.id)?.queued ?? []).map((entry) => entry.text)
  rt.tasks.updateQueue(task.id, queuedIds[0], { kind: 'remove' })
  const afterRemove = (rt.tasks.getTask(task.id)?.queued ?? []).map((entry) => entry.text)

  // The slow turn streams ticks at 300ms; sample while it drains so a stalled
  // turn is visible instead of just a final snapshot.
  const drainWaitMs = Number(process.env.WORKSTATION_QUEUE_WAIT_MS ?? 70_000)
  const samples: string[] = []
  for (let waited = 0; waited < drainWaitMs; waited += 2000) {
    await sleep(2000)
    const now = rt.tasks.getTask(task.id)
    samples.push(
      `${waited + 2000}ms status=${now?.status} queue=${(now?.queued ?? []).length} users=${userTexts(task.id).length}`,
    )
  }
  const afterDrain = rt.tasks.getTask(task.id)
  const textsAfterDrain = userTexts(task.id)

  return {
    ok: true,
    runningBeforeQueue,
    queuedCount: queuedIds.length,
    queuedTexts,
    textsWhileRunning,
    afterReorder,
    afterRemove,
    queueAfterDrain: (afterDrain?.queued ?? []).length,
    textsAfterDrain,
    samples,
    statusAfterDrain: afterDrain?.status,
    lastError: afterDrain?.lastError?.slice(0, 200) ?? null,
  }
}

/** Steer verification: a queued message interrupts the running turn and goes out at once. */
async function runSteerTest(rt: Runtime | null): Promise<Record<string, unknown>> {
  if (!rt) return { ok: false, reason: 'runtime missing' }
  const fakeBase = process.env.WORKSTATION_FAKE_PROVIDER
  const fakeModel = process.env.WORKSTATION_FAKE_MODEL
  if (!fakeBase || !fakeModel) return { ok: false, reason: '需要 WORKSTATION_FAKE_PROVIDER / MODEL' }
  rt.settings.write({
    ...rt.settings.read(),
    defaultModel: { provider: 'fake', model: fakeModel },
    providers: [
      {
        id: 'fake',
        displayName: 'Fake',
        api: 'openai-completions',
        baseURL: fakeBase,
        apiKeyEnv: 'WORKSTATION_FAKE_API_KEY',
        models: [fakeModel],
      },
    ],
  })
  rt.secrets.set('WORKSTATION_FAKE_API_KEY', process.env.WORKSTATION_FAKE_SECRET ?? 'fake-key')
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  const ws = rt.tasks.addWorkspace('steertest', [process.cwd()])
  const task = rt.tasks.createTask({
    workspaceId: ws.id,
    title: 'steertest',
    goal: '慢轮',
    model: { provider: 'fake', model: fakeModel },
  })
  await rt.tasks.startTask(task.id)
  await sleep(1500)
  await rt.tasks.sendPrompt(task.id, '插话内容')
  const queuedId = rt.tasks.getTask(task.id)?.queued?.[0]?.id
  if (!queuedId) return { ok: false, reason: '没有排上队' }

  const startedAt = Date.now()
  let steerError: string | null = null
  try {
    await rt.tasks.steerQueued(task.id, queuedId)
  } catch (error) {
    steerError = error instanceof Error ? error.message : String(error)
  }
  await sleep(Number(process.env.WORKSTATION_STEER_WAIT_MS ?? 8000))
  const after = rt.tasks.getTask(task.id)
  const texts = rt.tasks
    .getTimeline(task.id)
    .filter((event) => event.kind === 'user')
    .map((event) => (event.kind === 'user' ? event.text : ''))
  return {
    ok: true,
    steerError,
    steerMs: Date.now() - startedAt,
    queueAfterSteer: (after?.queued ?? []).length,
    texts,
    statusAfterSteer: after?.status,
    lastError: after?.lastError?.slice(0, 200) ?? null,
  }
}

/**
 * Resume verification: find a parked task and continue it, reporting which path
 * (resume vs recreate) was taken and whether it settled.
 */
async function runContinueTest(rt: Runtime | null): Promise<Record<string, unknown>> {
  if (!rt) return { ok: false, reason: 'runtime missing' }
  const parked = rt.tasks.listTasks().find((t) => t.status === 'needs_you' || t.status === 'cancelled')
  if (!parked) return { ok: false, reason: '没有可继续的任务' }
  const before = parked.status
  try {
    const { mode } = await rt.tasks.continueTask(parked.id, '继续')
    await new Promise((resolve) => setTimeout(resolve, 3000))
    for (const approval of rt.approvals.list(parked.id)) {
      rt.approvals.decide(approval.id, 'allow-once')
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const after = rt.tasks.getTask(parked.id)
    return {
      ok: after?.status !== 'needs_you' || mode === 'recreated',
      before,
      mode,
      statusAfter: after?.status,
      attempts: after?.attempt,
      timelineCount: rt.tasks.getTimeline(parked.id).length,
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Send-to-finished verification: after a restart every task has no live
 * session, and typing into it used to fail with "no session". This drives the
 * exact user path (sendPrompt on a finished task) and reports whether the
 * runtime was reattached and the new message landed.
 */
async function runSendTest(rt: Runtime | null): Promise<Record<string, unknown>> {
  if (!rt) return { ok: false, reason: 'runtime missing' }
  const target = rt.tasks.listTasks().find((t) => t.status === 'review' || t.status === 'accepted')
  if (!target) return { ok: false, reason: '没有已完成的会话' }
  const before = target.status
  const usersBefore = rt.tasks.getTimeline(target.id).filter((e) => e.kind === 'user').length
  const text = '特斯拉那条再多说两句'
  try {
    await rt.tasks.sendPrompt(target.id, text)
  } catch (error) {
    return { ok: false, before, error: error instanceof Error ? error.message : String(error) }
  }
  await new Promise((resolve) => setTimeout(resolve, 3000))
  for (const approval of rt.approvals.list(target.id)) {
    rt.approvals.decide(approval.id, 'allow-once')
  }
  await new Promise((resolve) => setTimeout(resolve, 2000))
  const after = rt.tasks.getTask(target.id)
  const events = rt.tasks.getTimeline(target.id)
  const users = events.filter((e) => e.kind === 'user')
  const recreated = events.some(
    (e) => e.kind === 'marker' && typeof e.text === 'string' && e.text.includes('已新建会话继续'),
  )
  return {
    ok: users.length === usersBefore + 1 && users.at(-1)?.text === text && !recreated,
    before,
    statusAfter: after?.status,
    usersBefore,
    usersAfter: users.length,
    lastUser: users.at(-1)?.text,
    recreated,
  }
}
