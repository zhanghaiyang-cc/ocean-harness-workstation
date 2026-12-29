/**
 * Renderer-side bindings for the file pane: typed wrappers over the `fs:*`
 * IPC channels and the `oh-file://` URL scheme.
 */
import { CMD, invoke } from '../store.ts'
import { decodeFsError } from '../../shared/fileError.ts'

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
  size: number
  mtime: number
  ignored: boolean
}

export interface FileStat {
  path: string
  name: string
  kind: FileKind
  size: number
  mtime: number
  editable: boolean
}

export interface TextRead {
  content: string
  mtime: number
  readOnly: boolean
}

/** A file the viewer can display, or null when its kind has no viewer. */
export function viewerKind(kind: FileKind): FileKind | null {
  return kind === 'binary' ? null : kind
}

export function fileUrl(path: string): string {
  // Per-segment encoding: `encodeURI` would leave `#` and `?` to the URL parser.
  const encoded = path.split('/').map((segment) => encodeURIComponent(segment)).join('/')
  return `oh-file://local${encoded.startsWith('/') ? encoded : `/${encoded}`}`
}

export function baseName(path: string): string {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return at === -1 ? path : path.slice(at + 1)
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

export const fsApi = {
  list: (dir: string, showIgnored = false): Promise<DirEntry[]> =>
    invoke<DirEntry[]>(CMD.fsList, dir, showIgnored),
  stat: (path: string): Promise<FileStat> => invoke<FileStat>(CMD.fsStat, path),
  readText: (path: string): Promise<TextRead> => invoke<TextRead>(CMD.fsReadText, path),
  writeText: (path: string, content: string, expectedMtime?: number): Promise<{ mtime: number }> =>
    invoke<{ mtime: number }>(CMD.fsWriteText, path, content, expectedMtime),
  readBinary: (path: string): Promise<{ base64: string; size: number; mtime: number }> =>
    invoke<{ base64: string; size: number; mtime: number }>(CMD.fsReadBinary, path),
  writeBinary: (path: string, base64: string, expectedMtime?: number): Promise<{ mtime: number }> =>
    invoke<{ mtime: number }>(CMD.fsWriteBinary, path, base64, expectedMtime),
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The human-facing reason a file could not be read, decoded from IPC. */
export function fileProblem(error: unknown): string {
  const { code, message } = decodeFsError(error)
  if (code === 'missing') return '文件已被删除'
  if (code === 'denied') return '无权读取'
  return message
}
