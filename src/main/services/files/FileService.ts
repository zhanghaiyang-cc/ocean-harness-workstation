/**
 * The single file-access seam for the renderer.
 *
 * The renderer never touches disk: it asks for a directory listing, a text
 * body, or a media URL. Every path is resolved through `resolveSafe`, so a
 * crafted `../../` or a symlink pointing outside the allowed roots is rejected
 * before any read happens.
 */
import { realpathSync, statSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { basename, extname, isAbsolute, join, sep } from 'node:path'

/** Directories the tree hides: build output and VCS metadata, never user work. */
export const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'out',
  'dist',
  'build',
  'release',
  '.next',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
])

/** Text above this size is opened read-only: a textarea would freeze on it. */
export const MAX_EDITABLE_BYTES = 5 * 1024 * 1024
/** Hard ceiling for a text read, so a mistaken binary cannot exhaust memory. */
export const MAX_TEXT_BYTES = 20 * 1024 * 1024
/** Sheet/docx/pdf bodies are parsed in the renderer, so they arrive as base64. */
export const MAX_BINARY_BYTES = 64 * 1024 * 1024

export type FileKind =
  | 'directory'
  | 'text'
  | 'markdown'
  | 'json'
  | 'sheet'
  | 'docx'
  | 'pdf'
  | 'image'
  | 'video'
  | 'audio'
  | 'binary'

export interface DirEntry {
  name: string
  path: string
  kind: FileKind
  /** Bytes; 0 for directories. */
  size: number
  /** Epoch millis, so the viewer can detect an external edit. */
  mtime: number
  /** Directories the tree collapses by default. */
  ignored: boolean
}

const EXT_KIND: Record<string, FileKind> = {
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.json': 'json',
  '.jsonc': 'json',
  '.xlsx': 'sheet',
  '.xls': 'sheet',
  '.csv': 'sheet',
  '.docx': 'docx',
  '.pdf': 'pdf',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.webp': 'image',
  '.gif': 'image',
  '.bmp': 'image',
  '.svg': 'image',
  '.mp4': 'video',
  '.mov': 'video',
  '.webm': 'video',
  '.mkv': 'video',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.m4a': 'audio',
  '.flac': 'audio',
  '.ogg': 'audio',
}

/** Text extensions beyond the structured ones above; anything else is probed. */
const TEXT_EXT = new Set([
  '.txt', '.log', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.env',
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.scss', '.html', '.htm',
  '.xml', '.sh', '.zsh', '.bash', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp',
  '.rb', '.php', '.sql', '.graphql', '.vue', '.svelte', '.gitignore', '.editorconfig',
])

export function kindOf(path: string, isDirectory: boolean): FileKind {
  if (isDirectory) return 'directory'
  const ext = extname(path).toLowerCase()
  const known = EXT_KIND[ext]
  if (known) return known
  return TEXT_EXT.has(ext) ? 'text' : 'binary'
}

/** True when the kind is edited as plain text in the viewer. */
export function isTextKind(kind: FileKind): boolean {
  return kind === 'text' || kind === 'markdown' || kind === 'json'
}

export interface FileAllow {
  /** Directories whose whole subtree is readable. */
  dirs: string[]
  /** Individual files outside those directories — an agent may deliver a file
   *  from `/tmp` or Downloads, which must be openable without widening the
   *  directory allowlist to those roots. */
  files: string[]
}

/**
 * Why a path was refused, so callers map a status code instead of matching
 * message text: the viewer says「已被删除」for `missing` and「无权读取」for
 * `denied`, and the `oh-file:` protocol answers 404 vs 403.
 */
export type FileErrorCode = 'invalid' | 'missing' | 'denied'

export class FileAccessError extends Error {
  readonly code: FileErrorCode
  constructor(code: FileErrorCode, message: string) {
    super(message)
    this.name = 'FileAccessError'
    this.code = code
  }
}

/**
 * Resolve a path and prove it stays inside the allowlist.
 *
 * `realpathSync` resolves symlinks, so a link inside the workspace pointing at
 * `/etc` is rejected rather than followed. The path itself must be absolute:
 * a relative one has no defined base.
 */
export function resolveSafe(path: string, allow: FileAllow): string {
  if (typeof path !== 'string' || path.length === 0) throw new FileAccessError('invalid', '路径不能为空')
  if (!isAbsolute(path)) throw new FileAccessError('invalid', '只接受绝对路径')
  let real: string
  try {
    real = realpathSync(path)
  } catch (error) {
    // A gone path and an OS-level refusal are different facts; only the first
    // may be called「已删除」.
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') throw new FileAccessError('denied', '没有权限访问这个文件')
    throw new FileAccessError('missing', '文件不存在')
  }
  for (const exact of allow.files) {
    try {
      if (realpathSync(exact) === real) return real
    } catch {
      // A registered deliverable that has since been deleted grants nothing.
    }
  }
  for (const root of allow.dirs) {
    let realRoot: string
    try {
      realRoot = realpathSync(root)
    } catch {
      continue
    }
    if (real === realRoot || real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) {
      return real
    }
  }
  throw new FileAccessError('denied', '路径不在允许的范围内')
}

/** One directory level, sorted directories-first then by name. */
export function listDir(dir: string, allow: FileAllow, opts?: { showIgnored?: boolean }): DirEntry[] {
  const real = resolveSafe(dir, allow)
  const names = readdirSync(real, { withFileTypes: true })
  const entries: DirEntry[] = []
  for (const item of names) {
    const isDir = item.isDirectory()
    if (isDir && IGNORED_DIRS.has(item.name) && !opts?.showIgnored) continue
    const full = join(real, item.name)
    let size = 0
    let mtime = 0
    try {
      const info = statSync(full)
      size = isDir ? 0 : info.size
      mtime = info.mtimeMs
    } catch {
      // A dangling symlink or a file removed mid-listing: keep the row so the
      // tree does not silently lose entries, but with no metadata.
    }
    entries.push({
      name: item.name,
      path: full,
      kind: kindOf(full, isDir),
      size,
      mtime,
      ignored: isDir && IGNORED_DIRS.has(item.name),
    })
  }
  entries.sort((a, b) => {
    if ((a.kind === 'directory') !== (b.kind === 'directory')) return a.kind === 'directory' ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
  return entries
}

export interface FileStat {
  path: string
  name: string
  kind: FileKind
  size: number
  mtime: number
  /** False when the file is too large to edit; the viewer then opens it read-only. */
  editable: boolean
}

export function statFile(path: string, allow: FileAllow): FileStat {
  const real = resolveSafe(path, allow)
  const info = statSync(real)
  if (!info.isFile()) throw new Error('不是普通文件')
  const kind = kindOf(real, false)
  return {
    path: real,
    name: basename(real),
    kind,
    size: info.size,
    mtime: info.mtimeMs,
    editable: isTextKind(kind) && info.size <= MAX_EDITABLE_BYTES,
  }
}

export interface TextRead {
  content: string
  mtime: number
  /** The file is readable but too large to edit. */
  readOnly: boolean
}

/**
 * Read a text file. Binary content is refused rather than shown as mojibake:
 * the caller is a text editor, so a wrong answer is worse than an error.
 */
export function readText(path: string, allow: FileAllow): TextRead {
  const real = resolveSafe(path, allow)
  const info = statSync(real)
  if (!info.isFile()) throw new Error('不是普通文件')
  if (info.size > MAX_TEXT_BYTES) throw new Error('文件过大，无法读取')
  const buffer = readFileSync(real)
  if (buffer.includes(0)) throw new Error('这是二进制文件，无法以文本方式打开')
  return {
    content: buffer.toString('utf8'),
    mtime: info.mtimeMs,
    readOnly: info.size > MAX_EDITABLE_BYTES,
  }
}

/**
 * Overwrite a text file, refusing when the file changed since it was read.
 *
 * `expectedMtime` is the value the editor loaded. Without it two windows (or a
 * user and the agent) would silently clobber each other.
 */
export function writeText(
  path: string,
  allow: FileAllow,
  content: string,
  expectedMtime?: number,
): { mtime: number } {
  const real = resolveSafe(path, allow)
  const info = statSync(real)
  if (!info.isFile()) throw new Error('不是普通文件')
  if (expectedMtime !== undefined && Math.abs(info.mtimeMs - expectedMtime) > 1) {
    throw new Error('文件已被外部修改，请重新载入后再保存')
  }
  writeFileSync(real, content, 'utf8')
  return { mtime: statSync(real).mtimeMs }
}

