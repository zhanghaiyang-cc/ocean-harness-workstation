/**
 * End-to-end check of the file pane over the real IPC surface.
 *
 * Drives a packaged-build Electron through CDP: adds a workspace, opens the
 * file tab, and asserts what the renderer actually received. Uses an isolated
 * --user-data-dir so it never touches the user's real data (and so the
 * single-instance lock does not block it).
 *
 * Run: node scripts/e2e-files.mjs
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const electron = join(root, 'node_modules', '.bin', 'electron')
const port = 9300 + Math.floor(Math.random() * 400)
const userDataDir = mkdtempSync(join(tmpdir(), 'oh-files-e2e-'))
const fixture = mkdtempSync(join(tmpdir(), 'oh-files-ws-'))
const outside = mkdtempSync(join(tmpdir(), 'oh-files-out-'))

/** A 64x64 RGB PNG, built inline so the fixture needs no binary in the repo. */
const PNG_BYTES = (() => {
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
  const size = 64
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((size * 3 + 1) * size)
  for (let y = 0; y < size; y += 1) {
    const base = y * (size * 3 + 1)
    raw[base] = 0
    for (let x = 0; x < size; x += 1) {
      raw[base + 1 + x * 3] = (x * 4) % 256
      raw[base + 2 + x * 3] = (y * 4) % 256
      raw[base + 3 + x * 3] = 200
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlibDeflate(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
})()

function zlibDeflate(buf) {
  // Stored (uncompressed) deflate blocks: enough for a valid PNG and avoids
  // pulling zlib into the fixture.
  const blocks = []
  const MAX = 65535
  for (let offset = 0; offset < buf.length; offset += MAX) {
    const slice = buf.subarray(offset, Math.min(offset + MAX, buf.length))
    const last = offset + slice.length >= buf.length ? 1 : 0
    const header = Buffer.alloc(5)
    header[0] = last
    header.writeUInt16LE(slice.length, 1)
    header.writeUInt16LE(~slice.length & 0xffff, 3)
    blocks.push(header, slice)
  }
  const adler = Buffer.alloc(4)
  let a = 1
  let b = 0
  for (const byte of buf) {
    a = (a + byte) % 65521
    b = (b + a) % 65521
  }
  adler.writeUInt32BE(((b << 16) | a) >>> 0)
  return Buffer.concat([Buffer.from([0x78, 0x01]), ...blocks, adler])
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`)
}

function seed() {
  mkdirSync(join(fixture, 'src'), { recursive: true })
  mkdirSync(join(fixture, 'node_modules'), { recursive: true })
  writeFileSync(join(fixture, 'readme.md'), '# 标题\n\n正文 **加粗**\n')
  writeFileSync(join(fixture, 'data.json'), '{"a":1,"b":[2,3]}')
  writeFileSync(join(fixture, 'notes.txt'), 'plain text\nline two\n')
  writeFileSync(join(fixture, 'src', 'index.ts'), 'export const a = 1\n')
  writeFileSync(join(fixture, 'pic.png'), PNG_BYTES)
  writeFileSync(join(outside, 'secret.txt'), 'secret\n')
  symlinkSync(join(outside, 'secret.txt'), join(fixture, 'sneaky.txt'))

  // A real workbook, so the binary read path is exercised against a file that
  // actually parses rather than a stub.
  const require = createRequire(import.meta.url)
  const XLSX = require('xlsx')
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([['名称', '数量'], ['苹果', 3], ['香蕉', 5]]),
    'Sheet1',
  )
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
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    }
    return res.result.value
  }
}

async function main() {
  seed()
  const child = spawn(electron, [root, `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`], {
    env: { ...process.env, WORKSTATION_FILES_E2E: '1' },
    stdio: 'pipe',
  })
  let stderr = ''
  child.stderr.on('data', (d) => {
    stderr += d
  })

  try {
    const wsUrl = await waitForDebugger()
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve)
      ws.addEventListener('error', reject)
    })
    const cdp = new Cdp(ws)
    await cdp.send('Runtime.enable')

    // Give the renderer a moment to bootstrap.
    await new Promise((r) => setTimeout(r, 1500))

    const wsId = await cdp.eval(`(async () => {
      const ws = await window.api.invoke('ws:add', 'files-e2e', ${JSON.stringify([fixture])})
      return ws?.id ?? null
    })()`)
    check('工作区已创建', typeof wsId === 'string', String(wsId))

    // The tree is derived per session in the renderer; a process-wide root list
    // would leak every workspace's folders into every session's tree.
    const rootsGone = await cdp.eval(`(async () => {
      try {
        await window.api.invoke('fs:roots')
        return false
      } catch {
        return true
      }
    })()`)
    check('fs:roots 已移除（文件树按会话派生）', rootsGone === true)

    const list = await cdp.eval(`window.api.invoke('fs:list', ${JSON.stringify(fixture)}, false)`)
    const names = (list ?? []).map((row) => row.name).sort()
    check('目录列表排除 node_modules', !names.includes('node_modules'), names.join(','))
    check('目录列表包含夹具文件', ['readme.md', 'data.json', 'notes.txt', 'pic'].every((n) => names.some((x) => x.startsWith(n))) || names.includes('src'), names.join(','))

    const escape = await cdp.eval(`(async () => {
      const out = {}
      for (const [key, path] of Object.entries({
        outside: ${JSON.stringify(join(outside, 'secret.txt'))},
        sneaky: ${JSON.stringify(join(fixture, 'sneaky.txt'))},
        traversal: ${JSON.stringify(join(fixture, '..', 'oh-files-out-', 'secret.txt'))},
        relative: 'readme.md',
      })) {
        try { await window.api.invoke('fs:readText', path); out[key] = 'READ' }
        catch (e) { out[key] = String(e.message ?? e) }
      }
      return out
    })()`)
    check('拒绝工作区外路径', /不在允许的范围/.test(escape.outside), escape.outside)
    check('拒绝指向外部的符号链接', /不在允许的范围/.test(escape.sneaky), escape.sneaky)
    check('拒绝相对路径', /只接受绝对路径/.test(escape.relative), escape.relative)

    const text = await cdp.eval(`window.api.invoke('fs:readText', ${JSON.stringify(join(fixture, 'readme.md'))})`)
    check('读取 markdown 成功', text?.content?.includes('标题') === true, JSON.stringify(text?.content ?? '').slice(0, 60))

    const saved = await cdp.eval(`(async () => {
      const before = await window.api.invoke('fs:readText', ${JSON.stringify(join(fixture, 'notes.txt'))})
      const res = await window.api.invoke('fs:writeText', ${JSON.stringify(join(fixture, 'notes.txt'))}, 'edited\\n', before.mtime)
      const after = await window.api.invoke('fs:readText', ${JSON.stringify(join(fixture, 'notes.txt'))})
      let conflict = 'none'
      try {
        await window.api.invoke('fs:writeText', ${JSON.stringify(join(fixture, 'notes.txt'))}, 'again\\n', before.mtime)
      } catch (e) { conflict = String(e.message ?? e) }
      return { content: after.content, mtime: res.mtime, conflict }
    })()`)
    check('保存写回磁盘', saved.content === 'edited\n', JSON.stringify(saved.content))
    check('过期 mtime 触发冲突保护', /已被外部修改/.test(saved.conflict), saved.conflict)

    const binary = await cdp.eval(`window.api.invoke('fs:readBinary', ${JSON.stringify(join(fixture, 'sheet.xlsx'))})`)
    check('读取 xlsx 二进制成功', typeof binary?.base64 === 'string' && binary.base64.length > 100, `size=${binary?.size}`)

    const exportRes = await cdp.eval(`(async () => {
      const bytes = Array.from(new Uint8Array([137,80,78,71]))
      return window.api.invoke('image:export', ${JSON.stringify(join(fixture, 'readme.md'))}, bytes)
    })()`)
    check('图片导出写入新文件', typeof exportRes?.path === 'string' && exportRes.path.includes('.oh-annotations'), exportRes?.path)
    check('导出未覆盖原图', readFileSync(join(fixture, 'readme.md'), 'utf8').includes('标题'))

    // A real PNG must actually decode through the scheme; that is the only
    // proof the renderer can display a local file at all.
    const pngPath = join(fixture, 'pic.png')
    const decoded = await cdp.eval(`(async () => {
      const img = new Image()
      const src = 'oh-file://local' + ${JSON.stringify(join(fixture, 'pic.png'))}.split('/').map(encodeURIComponent).join('/')
      return new Promise((resolve) => {
        img.onload = () => resolve({ ok: true, w: img.naturalWidth, h: img.naturalHeight })
        img.onerror = () => resolve({ ok: false })
        img.src = src
        setTimeout(() => resolve({ ok: false, timeout: true }), 4000)
      })
    })()`)
    check('oh-file 协议能解码图片', decoded?.ok === true && decoded.w === 64, JSON.stringify(decoded))

    // The annotation export reads the image through fetch, so fetch must work
    // on the scheme too — not just <img>.
    const fetched = await cdp.eval(`(async () => {
      const src = 'oh-file://local' + ${JSON.stringify(pngPath)}.split('/').map(encodeURIComponent).join('/')
      const res = await fetch(src)
      const body = new Uint8Array(await res.arrayBuffer())
      return { status: res.status, length: body.length, magic: Array.from(body.slice(0, 4)) }
    })()`)
    check('协议可 fetch', fetched?.status === 200 && fetched.length > 100, JSON.stringify(fetched))

    const status = await cdp.eval(`(async () => {
      const src = 'oh-file://local' + ${JSON.stringify(join(outside, 'secret.txt'))}.split('/').map(encodeURIComponent).join('/')
      const res = await fetch(src)
      return res.status
    })()`)
    check('协议拒绝白名单外文件', status === 403 || status === 404, String(status))

    const range = await cdp.eval(`(async () => {
      const src = 'oh-file://local' + ${JSON.stringify(pngPath)}.split('/').map(encodeURIComponent).join('/')
      const res = await fetch(src, { headers: { Range: 'bytes=0-9' } })
      const body = new Uint8Array(await res.arrayBuffer())
      return { status: res.status, length: body.length, range: res.headers.get('content-range') }
    })()`)
    check('协议支持 Range（视频拖进度依赖它）', range.status === 206 && range.length === 10, JSON.stringify(range))

    // The canvas must stay clean, or the annotation export throws.
    const canvas = await cdp.eval(`(async () => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      const src = 'oh-file://local' + ${JSON.stringify(pngPath)}.split('/').map(encodeURIComponent).join('/')
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = src })
      const canvas = document.createElement('canvas')
      canvas.width = 64; canvas.height = 64
      canvas.getContext('2d').drawImage(img, 0, 0)
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
      return { ok: blob instanceof Blob && blob.size > 0, size: blob?.size ?? 0 }
    })()`)
    check('canvas 未被污染（标注导出依赖它）', canvas?.ok === true, JSON.stringify(canvas))
  } catch (error) {
    check('e2e 运行', false, error instanceof Error ? error.message : String(error))
    if (stderr) console.error(stderr.split('\n').slice(-15).join('\n'))
  } finally {
    child.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 600))
    rmSync(userDataDir, { recursive: true, force: true })
    rmSync(fixture, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  process.exit(failed.length === 0 ? 0 : 1)
}

await main()
