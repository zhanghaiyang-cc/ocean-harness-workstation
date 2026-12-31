/**
 * Trace export: copy one session's DSH log, workstation timeline and metadata
 * into a self-contained folder, pulling locally stored media into `resources/`.
 *
 * Sources of truth differ by layer, so both are exported side by side:
 * - `trace.jsonl` is the DSH session log (request headers, reasoning, tool
 *   calls/results, turn boundaries) — the authoritative model-facing record.
 * - `timeline.jsonl` is what the workstation rendered (chunks folded into rows,
 *   including live-only markers such as cancelled turns).
 *
 * Media policy: files that live on this machine are copied under `resources/`
 * and referenced by a relative path, so the folder stays portable. Remote URLs
 * are left untouched. A live session log may end in a torn line; the tail is
 * dropped here (DSH repairs it itself on the next resume).
 */
import { stepTimings, TIMINGS_FILE } from './ComputerPerformance.ts'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { extname, join, basename } from 'node:path'
import type { Task, TimelineEvent } from '../../shared/types.ts'

export interface TraceExportInput {
  task: Task
  /** Absolute dir of the DSH session log, or null when the task never started. */
  dshLogDir: string | null
  /** Root of DSH attachments (`<dshHome>/attachments/v1`). */
  attachmentRoot: string
  /** Workstation timeline rows for this task. */
  timeline: TimelineEvent[]
  /** Directory the user picked in settings. */
  targetRoot: string
}

export interface TraceExportResult {
  /** Absolute folder written. */
  dir: string
  files: string[]
  /** Media files copied into `resources/`. */
  resources: number
  /** Local media that could not be read (reported, not fatal). */
  missing: string[]
}

/** Extensions treated as exportable media; anything else stays a plain path. */
const MEDIA_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.avif',
  '.mp4', '.mov', '.webm', '.mkv', '.avi',
  '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg',
])

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
}

interface ResourceWriter {
  (file: { bytes: Buffer; name: string }): string
}

export function exportTaskTrace(input: TraceExportInput): TraceExportResult {
  const root = input.targetRoot.trim()
  if (!root) throw new Error('请先在 设置 · 通用 中配置 trace 导出目录')
  if (!existsSync(root)) throw new Error(`导出目录不存在：${root}`)
  if (!statSync(root).isDirectory()) throw new Error(`导出目录不是文件夹：${root}`)

  const dir = join(root, folderName(input.task))
  mkdirSync(dir, { recursive: true })
  const folder = basename(dir)
  const resourcesDir = join(dir, 'resources')
  const missing: string[] = []
  let resources = 0
  const written = new Set<string>()

  const writeResource: ResourceWriter = ({ bytes, name }) => {
    mkdirSync(resourcesDir, { recursive: true })
    const digest = createHash('sha1').update(bytes).digest('hex').slice(0, 16)
    const ext = safeExtension(name)
    const filename = `${digest}${ext}`
    const target = join(resourcesDir, filename)
    if (!existsSync(target)) writeFileSync(target, bytes)
    resources += 1
    return `resources/${filename}`
  }

  const copyLocal = (sourcePath: string): string | null => {
    const ext = extname(sourcePath).toLowerCase()
    if (!MEDIA_EXTENSIONS.has(ext)) return null
    try {
      if (!statSync(sourcePath).isFile()) return null
      return writeResource({ bytes: readFileSync(sourcePath), name: basename(sourcePath) })
    } catch {
      missing.push(sourcePath)
      return null
    }
  }

  const files: string[] = []
  const emit = (name: string, text: string): void => {
    writeFileSync(join(dir, name), text, 'utf8')
    written.add(name)
    files.push(name)
  }

  const dshRows = input.dshLogDir ? readJsonl(locateSessionLog(input.dshLogDir)) : []
  const dshExport = dshRows.map((row) =>
    rewriteDeep(row, (value) => rewriteDshMedia(value, input.attachmentRoot, copyLocal)),
  ) as Record<string, unknown>[]
  if (dshExport.length > 0) emit('trace.jsonl', toJsonl(dshExport))

  if (input.dshLogDir && dshRows.some(row => row.type === 'step/start')) {
    const timings = stepTimings(dshRows, readJsonl(join(input.dshLogDir, TIMINGS_FILE)))
    if (timings.length) emit('performance.jsonl', toJsonl(timings))
  }

  const timelineExport = input.timeline.map((row) =>
    rewriteDeep(row, (value) => rewriteTimelineMedia(value, copyLocal, writeResource)),
  ) as TimelineEvent[]
  emit('timeline.jsonl', toJsonl(timelineExport))

  emit('trace.md', renderMarkdown(input.task, dshExport, timelineExport, input))
  emit('meta.json', `${JSON.stringify(metaOf(input, folder, dshRows.length, input.timeline.length, resources, missing), null, 2)}\n`)

  return { dir, files, resources, missing }
}

/** `标题-任务id-时间戳`, safe on every filesystem. */
function folderName(task: Task): string {
  const title = task.title.trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^[.\s]+|[.\s]+$/g, '')
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..+$/, '')
  const head = (title || task.id).slice(0, 60)
  return `${head}-${task.id}-${stamp}`
}

function safeExtension(name: string): string {
  const ext = extname(name).toLowerCase()
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : ''
}

/** Current-format log name, with the legacy v0 name as a fallback. */
function locateSessionLog(logDir: string): string {
  const current = join(logDir, 'session.v4.jsonl')
  return existsSync(current) ? current : join(logDir, 'session.jsonl')
}

/** Parse JSONL, dropping a torn or unparsable tail line. */
function readJsonl(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return []
  const text = readFileSync(path, 'utf8')
  const rows: Record<string, unknown>[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>)
      }
    } catch {
      // A live log's last line can be half-written; stop at the first break.
      break
    }
  }
  return rows
}

function toJsonl(rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '')
}

/**
 * Walk a parsed JSON value, letting the rewriter replace any object it claims.
 * Parsed JSON is acyclic, so a plain recursion is enough.
 */
function rewriteDeep(value: unknown, rewriter: (value: Record<string, unknown>) => unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => rewriteDeep(entry, rewriter))
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const replaced = rewriter(record)
    if (replaced !== record) return replaced
    const next: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(record)) next[key] = rewriteDeep(entry, rewriter)
    return next
  }
  return value
}

/**
 * DSH stores images as `{ type:'image', attachment:{ attachmentId:'sha256:…' } }`
 * under its attachment root; copy the stored object and add a relative path.
 */
function rewriteDshMedia(
  value: Record<string, unknown>,
  attachmentRoot: string,
  copyLocal: (path: string) => string | null,
): unknown {
  if (value.type !== 'image') return value
  const attachment = value.attachment as Record<string, unknown> | undefined
  if (!attachment || typeof attachment.attachmentId !== 'string') return value
  const digest = attachment.attachmentId.replace(/^sha256:/, '')
  if (!/^[a-f0-9]{64}$/i.test(digest)) return value
  const source = join(attachmentRoot, 'objects', digest.slice(0, 2), digest)
  const exportedPath = copyLocal(source)
  if (!exportedPath) return value
  return { ...value, attachment: { ...attachment, exportedPath } }
}

/**
 * Workstation tool results can carry inline base64 images; user rows carry
 * absolute attachment paths. Both become `resources/…` references.
 */
function rewriteTimelineMedia(
  value: Record<string, unknown>,
  copyLocal: (path: string) => string | null,
  writeResource: ResourceWriter,
): unknown {
  if (value.type === 'image' && typeof value.data === 'string' && typeof value.mimeType === 'string') {
    const bytes = Buffer.from(value.data, 'base64')
    const ext = extensionOfMime(value.mimeType)
    const path = writeResource({ bytes, name: `inline${ext}` })
    const { data: _data, ...rest } = value
    return { ...rest, path }
  }
  if (typeof value.path === 'string' && typeof value.kind === 'string' && typeof value.name === 'string') {
    const exportedPath = copyLocal(value.path)
    return exportedPath ? { ...value, path: exportedPath, sourcePath: value.path } : value
  }
  return value
}

function extensionOfMime(mime: string): string {
  const found = Object.entries(MIME_BY_EXTENSION).find(([, type]) => type === mime)
  return found ? found[0] : ''
}

/** One human-readable transcript, good enough for a bug report attachment. */
function renderMarkdown(
  task: Task,
  dshExport: Record<string, unknown>[],
  timelineExport: TimelineEvent[],
  input: TraceExportInput,
): string {
  const lines: string[] = []
  lines.push(`# ${task.title}`, '')
  lines.push(`- 会话：\`${task.id}\`（DSH \`${task.sessionId ?? '未启动'}\`）`)
  lines.push(`- 模型：${task.model ? `${task.model.provider}/${task.model.model}` : '默认'}`)
  lines.push(`- 地点：${task.cwd}`)
  lines.push(`- 时间：${new Date(task.createdAt).toISOString()} → ${new Date(task.updatedAt).toISOString()}`)
  lines.push(`- 原始数据：${input.dshLogDir ? 'trace.jsonl' : '（无 DSH 日志）'} + timeline.jsonl`, '')

  if (dshExport.length > 0) {
    lines.push('## 会话记录', '')
    for (const row of dshExport) {
      const rendered = renderDshRow(row)
      if (rendered) lines.push(rendered, '')
    }
  } else {
    lines.push('## 会话记录（工作站时间线）', '')
    for (const row of timelineExport) {
      const rendered = renderTimelineRow(row)
      if (rendered) lines.push(rendered, '')
    }
  }
  return `${lines.join('\n')}\n`
}

function renderDshRow(row: Record<string, unknown>): string | null {
  const type = row.type
  const data = (row.data ?? {}) as Record<string, unknown>
  if (type === 'user/message') return renderMessage('用户', data)
  if (type === 'assistant/message') {
    const message = (data.message ?? {}) as Record<string, unknown>
    const content = Array.isArray(message.content) ? message.content : []
    const parts: string[] = []
    for (const block of content) {
      const entry = block as Record<string, unknown>
      if (entry.type === 'reasoning' && typeof entry.text === 'string') {
        parts.push(`> 思考：${entry.text.replace(/\n/g, '\n> ')}`)
      } else if (entry.type === 'text' && typeof entry.text === 'string') {
        parts.push(entry.text)
      } else if (entry.type === 'image') {
        const attachment = (entry.attachment ?? {}) as Record<string, unknown>
        parts.push(`![图片](${String(attachment.exportedPath ?? '[未导出]')})`)
      }
    }
    return parts.length > 0 ? `### 助手\n\n${parts.join('\n\n')}` : null
  }
  if (type === 'tool/call') {
    return `- 工具调用 \`${String(data.name ?? '')}\`：\`${clip(String(data.arguments ?? ''), 300)}\``
  }
  if (type === 'tool/result') {
    const message = (data.message ?? {}) as Record<string, unknown>
    const content = Array.isArray(message.content) ? message.content : []
    const text = content
      .map((block) => {
        const entry = block as Record<string, unknown>
        if (entry.type === 'text') return String(entry.text ?? '')
        if (entry.type === 'image') return '[图片]'
        return ''
      })
      .join('\n')
    const failed = message.isError === true
    return `  - 结果${failed ? '（失败）' : ''}：\`${clip(text, 400).replace(/\n/g, ' ')}\``
  }
  if (type === 'turn/end') {
    const reason = (data.reason ?? {}) as Record<string, unknown>
    return `---\n_回合结束：${String(reason.kind ?? 'unknown')}_`
  }
  return null
}

function renderMessage(who: string, data: Record<string, unknown>): string | null {
  const content = Array.isArray(data.content) ? data.content : []
  const text = content
    .map((block) => {
      const entry = block as Record<string, unknown>
      if (entry.type === 'text') return String(entry.text ?? '')
      if (entry.type === 'image') {
        const attachment = (entry.attachment ?? {}) as Record<string, unknown>
        return `![图片](${String(attachment.exportedPath ?? '[未导出]')})`
      }
      return ''
    })
    .join('\n')
  if (!text.trim()) return null
  return `### ${who}\n\n${text}`
}

function renderTimelineRow(row: TimelineEvent): string | null {
  switch (row.kind) {
    case 'user':
      return `### 用户\n\n${row.text}`
    case 'assistant':
      return `### 助手\n\n${row.text}`
    case 'partial':
      return `### 助手（未完成，本轮中断）\n\n${row.text}`
    case 'thought':
      return `> 思考：${row.text.replace(/\n/g, '\n> ')}`
    case 'tool':
      return `- 工具 \`${row.title}\`：${row.status}`
    case 'marker':
      return `- [${row.level}] ${row.text}`
    default:
      return null
  }
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function metaOf(
  input: TraceExportInput,
  folder: string,
  dshRows: number,
  timelineRows: number,
  resources: number,
  missing: string[],
): Record<string, unknown> {
  return {
    exportedAt: new Date().toISOString(),
    task: {
      id: input.task.id,
      title: input.task.title,
      goal: input.task.goal,
      workspaceId: input.task.workspaceId,
      cwd: input.task.cwd,
      status: input.task.status,
      model: input.task.model,
      permissionMode: input.task.permissionMode ?? 'auto',
      sessionId: input.task.sessionId,
      createdAt: input.task.createdAt,
      updatedAt: input.task.updatedAt,
    },
    counts: { dshEvents: dshRows, timelineRows, resources },
    missingMedia: missing,
    relativeDir: folder,
  }
}