/**
 * Hot-update package runtime: validates/extracts the `out/` zip into
 * `userData/hot/<versionCode>/` and owns the active-hot state file.
 *
 * Deliberately electron-free so unit tests can run it under plain Node.
 * Layout of an activated hot package:
 *   <userDataDir>/hot/active.json
 *   <userDataDir>/hot/<versionCode>/out/...
 *   <userDataDir>/hot/<versionCode>/package.json   (type: module)
 *   <userDataDir>/hot/<versionCode>/node_modules   -> app.asar.unpacked/node_modules
 */
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { crc32 } from 'node:zlib'
import { fromBufferPromise, type Entry, type ZipFile } from 'yauzl'
import type { ActiveHotInfo } from '../../shared/updateVersion.ts'

const MAX_ZIP_BYTES = 64 * 1024 * 1024
const MAX_ENTRY_BYTES = 64 * 1024 * 1024
const MAX_TOTAL_BYTES = 128 * 1024 * 1024
const MAX_ENTRIES = 2000
const REQUIRED_ENTRIES = ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html']

export interface HotExtractMeta {
  versionCode: number
  versionName: string
  baseVersionCode: number
  minBaseVersionCode: number
}

export interface HotExtractOptions {
  userDataDir: string
  nodeModulesTarget: string
}

export function hotRoot(userDataDir: string): string {
  return join(userDataDir, 'hot')
}

export function hotDirectory(userDataDir: string, versionCode: number): string {
  return join(hotRoot(userDataDir), String(versionCode))
}

export function hotEntryFile(userDataDir: string, versionCode: number): string {
  return join(hotDirectory(userDataDir, versionCode), 'out', 'main', 'index.js')
}

export function activeHotFile(userDataDir: string): string {
  return join(hotRoot(userDataDir), 'active.json')
}

export function readActiveHot(userDataDir: string): ActiveHotInfo | null {
  try {
    const raw = JSON.parse(readFileSync(activeHotFile(userDataDir), 'utf8')) as Record<string, unknown>
    const versionCode = raw.versionCode
    const versionName = raw.versionName
    const baseVersionCode = raw.baseVersionCode
    const minBaseVersionCode = raw.minBaseVersionCode
    const status = raw.status
    if (typeof versionCode !== 'number' || !Number.isInteger(versionCode) || versionCode <= 0) return null
    if (typeof versionName !== 'string' || !versionName) return null
    if (typeof baseVersionCode !== 'number' || !Number.isInteger(baseVersionCode)) return null
    if (typeof minBaseVersionCode !== 'number' || !Number.isInteger(minBaseVersionCode)) return null
    if (status !== 'pending' && status !== 'booting' && status !== 'ok') return null
    return { versionCode, versionName, baseVersionCode, minBaseVersionCode, status }
  } catch {
    return null
  }
}

export function writeActiveHot(userDataDir: string, active: ActiveHotInfo): void {
  mkdirSync(hotRoot(userDataDir), { recursive: true })
  const target = activeHotFile(userDataDir)
  const temp = `${target}.tmp-${process.pid}`
  writeFileSync(temp, JSON.stringify(active, null, 2))
  renameSync(temp, target)
}

export function clearActiveHot(userDataDir: string): void {
  rmSync(activeHotFile(userDataDir), { force: true })
}

export function markHotBooting(userDataDir: string): ActiveHotInfo | null {
  const active = readActiveHot(userDataDir)
  if (!active) return null
  const next: ActiveHotInfo = { ...active, status: 'booting' }
  writeActiveHot(userDataDir, next)
  return next
}

/** Called by the running app once the window finished loading; confirms a hot boot. */
export function markHotReadyIfBooting(userDataDir: string): boolean {
  const active = readActiveHot(userDataDir)
  if (!active || active.status !== 'booting') return false
  writeActiveHot(userDataDir, { ...active, status: 'ok' })
  return true
}

/** Point `<hot>/<versionCode>/node_modules` at the installed app's unpacked modules. */
export function ensureNodeModulesLink(userDataDir: string, versionCode: number, target: string): void {
  const dir = hotDirectory(userDataDir, versionCode)
  if (!existsSync(dir)) throw new Error(`热更目录不存在：${dir}`)
  const link = join(dir, 'node_modules')
  try {
    const stat = lstatSync(link)
    if (stat.isSymbolicLink()) {
      if (readlinkSync(link) === target) return
      unlinkSync(link)
    } else {
      return
    }
  } catch {
    // missing — create below
  }
  symlinkSync(target, link, 'dir')
}

/** Remove every hot version directory except `keepVersionCode` (0 removes all). */
export function pruneStaleHot(userDataDir: string, keepVersionCode: number): void {
  const root = hotRoot(userDataDir)
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return
  }
  for (const name of names) {
    if (name === 'active.json' || name === String(keepVersionCode)) continue
    if (/^\d+$/.test(name) || name.includes('.tmp-')) {
      rmSync(join(root, name), { recursive: true, force: true })
    }
  }
}

/** Pure path rule for zip entries: only files under `out/`, no traversal or odd chars. */
export function isSafeHotEntry(fileName: string): boolean {
  if (!fileName.startsWith('out/')) return false
  if (fileName.length > 512) return false
  if (/[\\\x00-\x1f]/.test(fileName)) return false
  if (fileName.endsWith('/')) return false
  const parts = fileName.split('/').slice(1)
  if (parts.length > 16) return false
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.endsWith(' ')) return false
    if (part.endsWith('.asar')) return false
  }
  return true
}

async function readZipBytes(zipPath: string): Promise<Buffer> {
  const stat = lstatSync(zipPath)
  if (!stat.isFile() || stat.size > MAX_ZIP_BYTES) throw new Error('热更包无效或大小超限')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of createReadStream(zipPath)) {
    size += (chunk as Buffer).byteLength
    if (size > MAX_ZIP_BYTES) throw new Error('热更包大小超限')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks, size)
}

/**
 * Validate and activate a hot zip. Nothing visible to the bootstrap changes
 * until the new directory is fully extracted and `active.json` is replaced.
 */
export async function extractHotZip(
  zipPath: string,
  meta: HotExtractMeta,
  options: HotExtractOptions,
): Promise<void> {
  if (!Number.isInteger(meta.versionCode) || meta.versionCode <= 0) throw new Error('热更版本号无效')
  const bytes = await readZipBytes(zipPath)
  const zip = await fromBufferPromise(bytes, { strictFileNames: true, validateEntrySizes: true })
  const root = hotRoot(options.userDataDir)
  await mkdir(root, { recursive: true })
  const staging = join(root, `${meta.versionCode}.tmp-${randomUUID().slice(0, 8)}`)
  const finalDir = join(root, String(meta.versionCode))
  try {
    await mkdir(staging, { recursive: true })
    const seen = new Set<string>()
    let total = 0
    let count = 0
    for await (const entry of zip.eachEntry()) {
      count += 1
      if (count > MAX_ENTRIES) throw new Error('热更包条目过多')
      const name = entry.fileName
      const directory = name.endsWith('/')
      const path = directory ? name.slice(0, -1) : name
      if (directory) {
        if (!path.startsWith('out/') && path !== 'out') throw new Error('热更包包含 out/ 以外的条目')
        continue
      }
      if (!isSafeHotEntry(path)) throw new Error(`热更包包含非法路径：${path}`)
      if (path.endsWith('.DS_Store')) continue
      if (seen.has(path)) throw new Error(`热更包路径重复：${path}`)
      seen.add(path)
      const kind = (entry.externalFileAttributes >>> 16) & 0xf000
      if ((kind && kind !== 0x8000) || (entry.externalFileAttributes & 0x400) || entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) {
        throw new Error('热更包不支持链接、特殊文件、加密或未知压缩格式')
      }
      const size = entry.uncompressedSize
      total += size
      if (size > MAX_ENTRY_BYTES || total > MAX_TOTAL_BYTES) throw new Error('热更包展开大小超限')
      const target = join(staging, path)
      await mkdir(dirname(target), { recursive: true })
      const data = await readEntry(zip, entry)
      if (data.length !== size || crc32(data) !== entry.crc32) throw new Error('热更包文件损坏')
      await writeFile(target, data)
    }
    for (const required of REQUIRED_ENTRIES) {
      if (!seen.has(required)) throw new Error(`热更包缺少必要文件：${required}`)
    }
    const pkg = {
      name: 'ocean-harness-workstation',
      version: meta.versionName,
      type: 'module',
      private: true,
      main: 'out/main/index.js',
    }
    await writeFile(join(staging, 'package.json'), JSON.stringify(pkg, null, 2))
    await symlink(options.nodeModulesTarget, join(staging, 'node_modules'), 'dir')
    await rm(finalDir, { recursive: true, force: true })
    await rename(staging, finalDir)
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    throw error
  } finally {
    zip.close()
  }
  pruneStaleHot(options.userDataDir, meta.versionCode)
  writeActiveHot(options.userDataDir, {
    versionCode: meta.versionCode,
    versionName: meta.versionName,
    baseVersionCode: meta.baseVersionCode,
    minBaseVersionCode: meta.minBaseVersionCode,
    status: 'pending',
  })
}

async function readEntry(zip: ZipFile, entry: Entry): Promise<Buffer> {
  const stream = await zip.openReadStreamPromise(entry)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    const data = Buffer.from(chunk as Uint8Array)
    size += data.byteLength
    if (size > MAX_ENTRY_BYTES) throw new Error('热更包条目大小超限')
    chunks.push(data)
  }
  return Buffer.concat(chunks, size)
}
