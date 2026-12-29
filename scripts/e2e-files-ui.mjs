/**
 * UI check for the file pane: drives the real renderer over CDP and asserts
 * what a user would see — tree rows, viewer content, the annotation toolbar,
 * and the detached window.
 *
 * Run: node scripts/e2e-files-ui.mjs
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const electron = join(root, 'node_modules', '.bin', 'electron')
const port = 9700 + Math.floor(Math.random() * 200)
const userDataDir = mkdtempSync(join(tmpdir(), 'oh-files-ui-'))
const fixture = mkdtempSync(join(tmpdir(), 'oh-files-uiws-'))

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`)
}

function png() {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf) => {
    let c = 0xffffffff
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, sum])
  }
  const size = 96
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((size * 3 + 1) * size)
  for (let y = 0; y < size; y += 1) {
    const base = y * (size * 3 + 1)
    for (let x = 0; x < size; x += 1) {
      raw[base + 1 + x * 3] = (x * 2) % 256
      raw[base + 2 + x * 3] = (y * 2) % 256
      raw[base + 3 + x * 3] = 160
    }
  }
  // zlib stored blocks
  const blocks = []
  for (let off = 0; off < raw.length; off += 65535) {
    const slice = raw.subarray(off, Math.min(off + 65535, raw.length))
    const head = Buffer.alloc(5)
    head[0] = off + slice.length >= raw.length ? 1 : 0
    head.writeUInt16LE(slice.length, 1)
    head.writeUInt16LE(~slice.length & 0xffff, 3)
    blocks.push(head, slice)
  }
  let a = 1
  let b = 0
  for (const byte of raw) {
    a = (a + byte) % 65521
    b = (b + a) % 65521
  }
  const adler = Buffer.alloc(4)
  adler.writeUInt32BE(((b << 16) | a) >>> 0)
  const idat = Buffer.concat([Buffer.from([0x78, 0x01]), ...blocks, adler])
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function seed() {
  mkdirSync(join(fixture, 'src'), { recursive: true })
  writeFileSync(join(fixture, 'readme.md'), '# 标题\n\n正文 **加粗**\n')
  writeFileSync(join(fixture, 'data.json'), '{"a":1,"b":[2,3]}')
  writeFileSync(join(fixture, 'notes.txt'), 'plain text\n')
  writeFileSync(join(fixture, 'src', 'index.ts'), 'export const a = 1\n')
  writeFileSync(join(fixture, 'pic.png'), png())
  const require = createRequire(import.meta.url)
  const XLSX = require('xlsx')
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['名称', '数量'], ['苹果', 3]]), 'Sheet1')
  XLSX.writeFile(book, join(fixture, 'sheet.xlsx'))
}

async function waitForDebugger() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await res.json()
      const page = targets.find((t) => t.type === 'page')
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

// The panel keeps every tab mounted and hides the inactive ones, so a bare
// document query can land on a hidden pane from an earlier step.
const VISIBLE = `(() => {
  const body = [...document.querySelectorAll('.panel-body')].find((el) => !el.classList.contains('panel-hidden'))
  return body ?? document
})()`

async function main() {
  seed()
  const child = spawn(electron, [root, `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`], {
    stdio: 'pipe',
    env: { ...process.env, WORKSTATION_FAKE_API_KEY: 'test-only' },
  })
  let stderr = ''
  child.stderr.on('data', (d) => {
    stderr += d
  })

  try {
    const ws = new WebSocket(await waitForDebugger())
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve)
      ws.addEventListener('error', reject)
    })
    const cdp = new Cdp(ws)
    await cdp.send('Runtime.enable')
    await cdp.eval(`window.__e2eErrors = []; window.addEventListener('error', (e) => window.__e2eErrors.push(String(e.message))); window.addEventListener('unhandledrejection', (e) => window.__e2eErrors.push('rejection: ' + String(e.reason))); true`)
    // React logs render errors through console.error, which the window error
    // event does not see.
    await cdp.send('Log.enable')
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data)
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        console.log('  [console.error]', msg.params.entry.text.slice(0, 300))
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        console.log('  [exception]', JSON.stringify(msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text).slice(0, 300))
      }
    })
    await sleep(1500)

    await cdp.eval(`window.api.invoke('settings:update', { providers: [{ id: 'fake', displayName: 'Fake', api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'WORKSTATION_FAKE_API_KEY', models: ['fake-model'] }] })`)
    const workspace = await cdp.eval(`window.api.invoke('ws:add', 'ui-e2e', ${JSON.stringify([fixture])})`)
    await cdp.eval(`window.api.invoke('task:create', ${JSON.stringify({ workspaceId: workspace.id, title: '空会话', goal: '空会话', model: null })})`)
    const task = await cdp.eval(`window.api.invoke('task:create', ${JSON.stringify({ workspaceId: workspace.id, title: '产物测试', goal: '查看文件', model: null })})`)
    const dir = join(userDataDir, 'data', 'timelines')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${task.id}.jsonl`), JSON.stringify({
      seq: 1, at: Date.now(), kind: 'deliverables', source: 'present', files: [{ path: join(fixture, 'notes.txt') }],
    }) + '\n' + JSON.stringify({ seq: 2, at: Date.now(), kind: 'tool', title: 'draw', toolCallId: 'draw1', status: 'completed',
      content: [{ type: 'image', mimeType: 'image/png', data: png().toString('base64') }],
    }) + '\n')
    // The workspace list lives in the main process; the renderer's store only
    // sees it after a bootstrap, so reload to pick the new workspace up.
    await cdp.eval(`location.reload()`)
    await sleep(2500)

    // Open the drawer, then the file tab, the way a user would.
    const opened = await cdp.eval(`(() => {
      const btns = [...document.querySelectorAll('.topbar button, .top-actions button')]
      const toggle = btns.find((b) => b.title?.includes('面板') || b.getAttribute('aria-label')?.includes('面板'))
      if (toggle) { toggle.click(); return 'toggled' }
      return 'not-found:' + btns.map((b) => b.title || b.textContent).join('|')
    })()`)
    await sleep(500)

    const panel = await cdp.eval(`!!document.querySelector('.side-panel')`)
    check('右侧面板存在', panel, opened)

    await cdp.eval(`[...document.querySelectorAll('.panel-menu-item')].find(b => b.textContent.trim() === '产物')?.click()`)
    await sleep(400)
    const artifacts = await cdp.eval(`[...document.querySelectorAll('.artifacts-pane .file-card-name')].map(el => el.textContent)`)
    check('产物只显示本会话交付的文件', artifacts.join() === 'notes.txt', JSON.stringify(artifacts))
    check('产物显示图片素材', await cdp.eval(`(async () => {
      const image = document.querySelector('.artifact-images img')
      if (!image) return false
      image.scrollIntoView()
      await image.decode()
      return image.naturalWidth === 96
    })()`))
    const switchSession = async (name) => {
      await cdp.eval(`[...document.querySelectorAll('.task-row .task-title')].find(el => el.textContent === ${JSON.stringify(name)})?.click()`)
      await sleep(400)
    }
    await switchSession('空会话')
    // Each session owns its panel: the empty session starts on the launcher,
    // not on the previous session's artifacts, and the previous tabs are kept
    // (hidden) rather than dropped.
    check('切换到空会话显示空面板', await cdp.eval(`(() => {
      const panel = document.querySelector('.side-panel')
      if (!panel) return false
      const tabs = [...panel.querySelectorAll('.panel-tab-name')].map((t) => t.textContent)
      return tabs.length === 0 && !!panel.querySelector('.panel-menu')
    })()`))
    await switchSession('产物测试')
    const backState = await cdp.eval(`(() => {
      const panel = document.querySelector('.side-panel')
      return {
        tabs: [...document.querySelectorAll('.side-panel .panel-tab-name')].map((t) => t.textContent),
        active: panel?.querySelector('.panel-tab.active .panel-tab-name')?.textContent ?? null,
        menu: !!panel?.querySelector('.panel-menu'),
      }
    })()`)
    check(
      '切回会话恢复原标签页',
      backState.tabs.includes('产物') && !backState.menu,
      JSON.stringify(backState),
    )
    await cdp.eval(`document.querySelector('.artifacts-pane .file-card-main')?.click()`)
    await sleep(500)
    check('产物打开文件阅读器', await cdp.eval(`document.querySelector('.panel-tab.active .panel-tab-name')?.textContent === '文件'`))
    // The file tab button is disabled without a workspace; with one it opens.
    const filesTab = await cdp.eval(`(() => {
      const btn = [...document.querySelectorAll('.panel-menu-item, .panel-tabs .icon-btn')]
        .find((b) => b.title?.includes('文件') || b.textContent?.includes('打开文件'))
      if (!btn) return 'missing'
      if (btn.disabled) return 'disabled'
      btn.click()
      return 'clicked'
    })()`)
    check('文件入口可点击', filesTab === 'clicked', filesTab)
    await sleep(800)

    const treeRows = await cdp.eval(`[...document.querySelectorAll('.file-row-name')].map((n) => n.textContent)`)
    check('文件树渲染出条目', treeRows.length > 0, treeRows.join(','))

    // Collapse the file list: the tree column disappears entirely and the
    // expand button moves into the viewer head, to the left of the file name.
    const collapsed = await cdp.eval(`(async () => {
      const col = document.querySelector('.files-tree-col')
      const before = col.getBoundingClientRect().width
      col.querySelector('.file-tree-collapse')?.click()
      await new Promise((r) => setTimeout(r, 200))
      const after = col.getBoundingClientRect().width
      const expand = document.querySelector('.viewer-head .viewer-tree-expand')
      const name = document.querySelector('.viewer-head .viewer-name')
      const eb = expand?.getBoundingClientRect()
      const nb = name?.getBoundingClientRect()
      return {
        isCollapsed: col.classList.contains('collapsed'),
        before,
        after,
        expand: Boolean(expand),
        expandBeforeName: Boolean(eb && nb && eb.right <= nb.left),
      }
    })()`)
    check('折叠按钮收起文件列表', collapsed.isCollapsed && collapsed.after === 0 && collapsed.expand, JSON.stringify(collapsed))
    check('展开按钮位于文件头且文件名在其右侧', collapsed.expandBeforeName === true, JSON.stringify(collapsed))
    const expanded = await cdp.eval(`(async () => {
      const col = document.querySelector('.files-tree-col')
      document.querySelector('.viewer-tree-expand')?.click()
      await new Promise((r) => setTimeout(r, 200))
      return {
        isCollapsed: col.classList.contains('collapsed'),
        width: col.getBoundingClientRect().width,
        rows: col.querySelectorAll('.file-row-name').length,
        expandLeft: Boolean(document.querySelector('.viewer-tree-expand')),
      }
    })()`)
    check('展开按钮恢复文件列表', !expanded.isCollapsed && expanded.rows > 0 && !expanded.expandLeft, JSON.stringify(expanded))

    // Open the markdown file.
    await cdp.eval(`(() => {
      const row = [...document.querySelectorAll('.file-row-main')].find((b) => b.textContent.includes('readme.md'))
      row?.click()
    })()`)
    await sleep(900)

    const md = await cdp.eval(`(() => {
      const root = ${VISIBLE}
      const preview = root.querySelector('.viewer-scroll.markdown')
      const editor = root.querySelector('.viewer-editor')
      return { preview: preview?.textContent?.slice(0, 40) ?? null, editor: editor?.value ?? null }
    })()`)
    check('markdown 预览渲染', md.preview !== null && md.preview.includes('标题'), JSON.stringify(md))

    // Switch to edit mode and type, then save.
    const edited = await cdp.eval(`(async () => {
      const btn = [...${VISIBLE}.querySelectorAll('.viewer-bar button')].find((b) => b.textContent.includes('编辑'))
      btn?.click()
      await new Promise((r) => setTimeout(r, 300))
      const root = ${VISIBLE}
      const area = root.querySelector('.viewer-editor')
      if (!area) return { error: 'no editor' }
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(area, '# 改过了\\n')
      area.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 200))
      const save = [...root.querySelectorAll('.viewer-bar button')].find((b) => b.textContent.trim() === '保存')
      const disabledBefore = save?.disabled
      save?.click()
      await new Promise((r) => setTimeout(r, 700))
      return { disabledBefore, status: root.querySelector('.viewer-status')?.textContent ?? null }
    })()`)
    check('保存按钮在有修改时可用', edited.disabledBefore === false, JSON.stringify(edited))
    check('保存成功提示', edited.status === '已保存', String(edited.status))
    check('磁盘内容已更新', readFileSync(join(fixture, 'readme.md'), 'utf8').includes('改过了'))

    // Image viewer with the annotation toolbar.
    const clickedPic = await cdp.eval(`(() => {
      const rows = [...document.querySelectorAll('.file-row-main')]
      const row = rows.find((b) => b.textContent.includes('pic.png'))
      if (!row) return 'missing:' + rows.map((r) => r.textContent).join('|')
      row.click()
      return 'clicked'
    })()`)
    console.log('  点击图片行:', clickedPic)
    await sleep(1500)
    const viewerState = await cdp.eval(`(() => {
      const root = ${VISIBLE}
      return {
        classes: [...root.querySelectorAll('.viewer')].map((v) => v.className),
        note: root.querySelector('.viewer-note')?.textContent ?? null,
        name: root.querySelector('.viewer-name')?.textContent ?? null,
        image: root.querySelector('img.viewer-image')?.src ?? null,
      }
    })()`)
    console.log('  查看器状态:', JSON.stringify(viewerState))
    const img = await cdp.eval(`(async () => {
      const root = ${VISIBLE}
      const el = root.querySelector('img.viewer-image')
      const canvasEl = root.querySelector('.viewer-draw')
      const boxEl = root.querySelector('.viewer-canvas-box')
      const wrapEl = root.querySelector('.viewer-canvas-wrap')
      const geom = {
        img: el ? [el.clientWidth, el.clientHeight, el.naturalWidth] : null,
        canvas: canvasEl ? [canvasEl.width, canvasEl.height, canvasEl.clientWidth] : null,
        box: boxEl ? [boxEl.clientWidth, boxEl.clientHeight] : null,
        wrap: wrapEl ? [wrapEl.clientWidth, wrapEl.clientHeight] : null,
      }
      const tools = [...root.querySelectorAll('.viewer-bar button')].map((b) => b.textContent.trim())
      // Probe both ways so a failure says which factor is responsible.
      const probe = (crossOrigin) => new Promise((resolve) => {
        const probeImg = new Image()
        if (crossOrigin) probeImg.crossOrigin = 'anonymous'
        probeImg.onload = () => resolve({ ok: true, w: probeImg.naturalWidth })
        probeImg.onerror = () => resolve({ ok: false })
        probeImg.src = el?.src ?? ''
        setTimeout(() => resolve({ ok: false, timeout: true }), 3000)
      })
      return {
        loaded: el?.complete && el.naturalWidth > 0,
        w: el?.naturalWidth ?? 0,
        src: el?.src ?? null,
        crossOriginAttr: el?.getAttribute('crossorigin') ?? null,
        plain: await probe(false),
        cors: await probe(true),
        geom,
        tools,
      }
    })()`)
    console.log('  图片诊断:', JSON.stringify({ plain: img.plain, cors: img.cors, geom: img.geom }))
    check('图片加载成功', img.loaded === true, `w=${img.w}`)
    check('标注工具齐全（画笔/裁剪/下载）', ['画笔', '裁剪', '下载'].every((t) => img.tools.some((x) => x.includes(t))), img.tools.join('|'))

    const beforeDraw = await cdp.eval(`(() => ({
      rootChildren: document.getElementById('root')?.children.length ?? -1,
      panel: !!document.querySelector('.side-panel'),
    }))()`)
    console.log('  涂鸦前:', JSON.stringify(beforeDraw))
    // Draw a stroke and export.
    const annotated = await cdp.eval(`(async () => {
      const root = ${VISIBLE}
      const pen = [...root.querySelectorAll('.viewer-bar button')].find((b) => b.textContent.includes('画笔'))
      pen?.click()
      await new Promise((r) => setTimeout(r, 200))
      const canvas = root.querySelector('.viewer-draw')
      if (!canvas) return { error: 'no canvas' }
      const rect = canvas.getBoundingClientRect()
      const steps = []
      const fire = (type, x, y) => {
        canvas.dispatchEvent(new PointerEvent(type, {
          bubbles: true, clientX: rect.left + x, clientY: rect.top + y, pointerId: 1,
        }))
        steps.push(type + ':' + (document.getElementById('root')?.children.length ?? -1))
      }
      fire('pointerdown', 10, 10)
      fire('pointermove', 40, 40)
      fire('pointerup', 60, 60)
      const afterUp = document.getElementById('root')?.children.length ?? -1
      await new Promise((r) => setTimeout(r, 300))
      const afterWait = document.getElementById('root')?.children.length ?? -1
      const download = [...root.querySelectorAll('.viewer-bar button')].find((b) => b.textContent.includes('下载'))
      const foundDownload = Boolean(download)
      const beforeClick = document.getElementById('root')?.children.length ?? -1
      download?.click()
      await new Promise((r) => setTimeout(r, 1500))
      const afterClick = document.getElementById('root')?.children.length ?? -1
      return {
        foundDownload,
        status: root.querySelector('.viewer-status')?.textContent ?? null,
        allStatus: [...root.querySelectorAll('.viewer-status')].map((n) => n.textContent),
        canvasSize: canvas.width + 'x' + canvas.height,
        beforeClick,
        afterClick,
        steps,
        afterUp,
        afterWait,
        errors: window.__e2eErrors ?? null,
      }
    })()`)
    console.log('  涂鸦诊断:', JSON.stringify(annotated))
    const afterDraw = await cdp.eval(`(() => ({
      shell: document.querySelector('.app-shell')?.className ?? null,
      panel: !!document.querySelector('.side-panel'),
      panelClass: document.querySelector('.side-panel')?.className ?? null,
      tabs: [...document.querySelectorAll('.panel-tab-name')].map((t) => t.textContent),
      mainText: document.querySelector('.main')?.textContent?.slice(0, 80) ?? null,
    }))()`)
    console.log('  涂鸦后面板:', JSON.stringify(afterDraw))
    const pageState = await cdp.eval(`(() => ({
      url: location.href,
      rootChildren: document.getElementById('root')?.children.length ?? -1,
      bodyText: document.body.textContent?.slice(0, 120) ?? null,
    }))()`)
    console.log('  页面状态:', JSON.stringify(pageState))
    const errs = await cdp.eval(`window.__e2eErrors ?? 'none'`)
    console.log('  页面错误:', JSON.stringify(errs))
    console.log('  主进程 stderr 尾部:', stderr.split('\n').filter(Boolean).slice(-12).join(' | '))
    check('涂鸦后下载成功', annotated.status?.includes('已保存到') === true, String(annotated.status))

    // Spreadsheet.
    const treeState = await cdp.eval(`(() => ({
      rows: [...document.querySelectorAll('.file-row-main')].map((r) => r.textContent),
      treeExists: !!document.querySelector('.file-tree'),
      paneExists: !!document.querySelector('.files-pane'),
      panelBodies: [...document.querySelectorAll('.panel-body')].map((b) => b.className),
      tabs: [...document.querySelectorAll('.panel-tab-name')].map((t) => t.textContent),
    }))()`)
    console.log('  树状态:', JSON.stringify(treeState))
    const clickedSheet = await cdp.eval(`(() => {
      const rows = [...document.querySelectorAll('.file-row-main')]
      const row = rows.find((b) => b.textContent.includes('sheet.xlsx'))
      if (!row) return 'missing'
      row.click()
      return 'clicked'
    })()`)
    console.log('  点击表格行:', clickedSheet)
    await sleep(4000)
    const sheet = await cdp.eval(`(() => {
      const root = ${VISIBLE}
      const cells = [...root.querySelectorAll('.sheet-grid input')].map((i) => i.value)
      return {
        count: cells.length,
        first: cells.slice(0, 4),
        note: root.querySelector('.viewer-note')?.textContent ?? null,
        name: root.querySelector('.viewer-name')?.textContent ?? null,
        classes: [...root.querySelectorAll('.viewer')].map((v) => v.className),
        errors: [...root.querySelectorAll('.viewer-status.error')].map((n) => n.textContent),
      }
    })()`)
    console.log('  表格诊断:', JSON.stringify(sheet))
    check('表格渲染出单元格', sheet.count > 0 && sheet.first[0] === '名称', JSON.stringify(sheet))

    // Detached window. Open the same file in the panel first so the two views
    // claim the same document — the case where a duplicate could show up.
    await cdp.eval(`(() => {
      const row = [...document.querySelectorAll('.file-row-main')].find((b) => b.textContent.includes('notes.txt'))
      row?.click()
    })()`)
    await sleep(700)
    const detach = await cdp.eval(`(async () => {
      await window.api.invoke('filewin:open', ${JSON.stringify(join(fixture, 'notes.txt'))})
      await new Promise((r) => setTimeout(r, 1500))
      return true
    })()`)
    check('外置窗口打开调用成功', detach === true)
    await sleep(1200)
    const detachDup = await cdp.eval(`(async () => {
      const root = ${VISIBLE}
      for (let i = 0; i < 30 && !root.querySelector('.viewer-detached-note'); i += 1) {
        await new Promise((r) => setTimeout(r, 200))
      }
      const note = root.querySelector('.viewer-detached-note')
      const host = root.querySelector('.viewer-host')
      if (!note || !host) return { ok: false, reason: 'no-note' }
      const nb = note.getBoundingClientRect()
      const hb = host.getBoundingClientRect()
      // The note must cover the whole column, head row included, so neither the
      // file name nor its content shows a second time.
      const covers = Math.round(nb.width) === Math.round(hb.width) && Math.round(nb.height) === Math.round(hb.height)
      const overHead = note.contains(document.elementFromPoint(hb.left + 12, hb.top + 12))
      const overBody = note.contains(document.elementFromPoint(nb.left + nb.width / 2, nb.top + nb.height / 2))
      return { ok: covers && overHead && overBody, covers, overHead, overBody, noteText: note.innerText.replace(/\\n/g, ' | ') }
    })()`)
    check('外置后侧边栏不再重复显示该文件', detachDup.ok === true, JSON.stringify(detachDup))

    const schedule = await cdp.eval(`window.api.invoke('schedule:create', ${JSON.stringify({
      workspaceId: workspace.id, name: '目录测试', instruction: '测试目录', enabled: false,
      model: { provider: 'fake', model: 'fake-model' }, rule: { type: 'daily', time: '08:00' }, writableDirectory: fixture,
    })})`)
    await cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '定时任务')?.click()`)
    await sleep(400)
    await cdp.eval(`document.querySelector('button[title="编辑"]')?.click()`)
    await sleep(300)
    check('编辑时显示已授权目录', await cdp.eval(`document.querySelector('.schedule-writable-directory-value')?.textContent === ${JSON.stringify(fixture)}`))
    await cdp.eval(`document.querySelector('.schedule-writable-directory .link-btn')?.click()`)
    await sleep(100)
    await cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '确定')?.click()`)
    await sleep(400)
    const saved = await cdp.eval(`window.api.invoke('schedule:list')`)
    check('保存后撤销目录授权', saved.some(s => s.id === schedule.id && !s.writableDirectory), JSON.stringify([schedule.id,saved,await cdp.eval(`document.body.innerText.slice(-280)`)]))
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const pages = targets.filter((t) => t.type === 'page')
    const detachPage = pages.find((p) => p.url.includes('detach'))
    check('存在外置窗口页面', Boolean(detachPage), pages.map((p) => p.url).join(' | '))

    if (detachPage) {
      const ws2 = new WebSocket(detachPage.webSocketDebuggerUrl)
      await new Promise((resolve, reject) => {
        ws2.addEventListener('open', resolve)
        ws2.addEventListener('error', reject)
      })
      const cdp2 = new Cdp(ws2)
      await cdp2.send('Runtime.enable')
      await sleep(1500)
      const inDetach = await cdp2.eval(`(() => {
        const area = document.querySelector('.viewer-editor')
        const name = document.querySelector('.viewer-name')?.textContent
        const headButtons = [...document.querySelectorAll('.viewer-head button')].map((b) => b.title)
        return { hasApp: !!document.querySelector('.app-shell'), name, value: area?.value ?? null, headButtons }
      })()`)
      check('外置窗口只挂载查看器', inDetach.hasApp === false, JSON.stringify(inDetach))
      check('外置窗口显示目标文件', inDetach.name === 'notes.txt' && inDetach.value?.includes('plain text'), JSON.stringify(inDetach))
      check('外置窗口不再出现无效的“独立窗口”按钮', !inDetach.headButtons.some((t) => t.includes('独立窗口')), JSON.stringify(inDetach.headButtons))
      check('外置窗口提供“移回右侧边栏”', inDetach.headButtons.includes('移回右侧边栏'), JSON.stringify(inDetach.headButtons))

      // Hand the file back: the panel must take it over again and the window
      // must go away.
      await cdp2.eval(`(() => {
        const btn = [...document.querySelectorAll('.viewer-head button')].find((b) => b.title === '移回右侧边栏')
        btn?.click()
        return Boolean(btn)
      })()`)
      await sleep(1500)
      const afterReturn = await cdp.eval(`(() => {
        const root = ${VISIBLE}
        return {
          note: Boolean(root.querySelector('.viewer-detached-note')),
          name: root.querySelector('.viewer-name')?.textContent ?? null,
          editor: root.querySelector('.viewer-editor')?.value ?? null,
        }
      })()`)
      check('移回后侧边栏重新显示该文件', afterReturn.note === false && afterReturn.name === 'notes.txt' && afterReturn.editor?.includes('plain text'), JSON.stringify(afterReturn))
      const remaining = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter((t) => t.type === 'page' && t.url.includes('detach'))
      check('移回后独立窗口关闭', remaining.length === 0, `剩余 ${remaining.length} 个外置页面`)
    }
  } catch (error) {
    check('ui e2e 运行', false, error instanceof Error ? error.message : String(error))
    if (stderr) console.error(stderr.split('\n').slice(-20).join('\n'))
  } finally {
    child.kill('SIGTERM')
    await sleep(600)
    rmSync(userDataDir, { recursive: true, force: true })
    rmSync(fixture, { recursive: true, force: true })
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  process.exit(failed.length === 0 ? 0 : 1)
}

await main()
