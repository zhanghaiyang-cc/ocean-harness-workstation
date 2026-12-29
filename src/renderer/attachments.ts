/**
 * Attachment plumbing shared by every composer (new session, running session).
 *
 * Files with a host path (dropped from Finder) attach directly. Clipboard
 * images have no path at all, so their bytes are staged into a real file first.
 */
import type { PromptAttachment } from '../shared/types.ts'
import { CMD, invoke } from './store.ts'

const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

export interface AttachmentInput {
  path: string
  name: string
}

export interface ResolvedFiles {
  items: AttachmentInput[]
  /** First staging failure; every file that did resolve still attaches. */
  error: Error | null
}

/**
 * Every file carried by a paste or drop. A clipboard image surfaces through
 * both `files` and `items` as two distinct `File` objects whose `lastModified`
 * differs by a few milliseconds, so identity is name + size + type — reference
 * equality would let one paste stage two copies of the same image.
 */
export function filesFromTransfer(data: DataTransfer | null): File[] {
  const files = Array.from(data?.files ?? [])
  const keyOf = (file: File): string => `${file.name}|${file.size}|${file.type}`
  const seen = new Set(files.map(keyOf))
  for (const item of Array.from(data?.items ?? [])) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (!file) continue
    const key = keyOf(file)
    if (seen.has(key)) continue
    seen.add(key)
    files.push(file)
  }
  return files
}

/** Resolve pasted/dropped files to host paths, staging the pathless ones. */
export async function resolveFiles(
  files: File[],
  getPathForFile: (file: File) => string,
): Promise<ResolvedFiles> {
  const items: AttachmentInput[] = []
  const staged: Promise<{ item: AttachmentInput | null; error: Error | null }>[] = []
  for (const file of files) {
    const path = getPathForFile(file)
    if (path) {
      items.push({ path, name: file.name || basenameOf(path) })
      continue
    }
    const mimeType =
      file.type || IMAGE_MIME_TYPES[file.name.slice(file.name.lastIndexOf('.')).toLowerCase()]
    if (!mimeType?.startsWith('image/')) continue
    staged.push(
      file
        .arrayBuffer()
        .then((buffer) =>
          invoke<AttachmentInput>(CMD.stagePastedImage, mimeType, new Uint8Array(buffer)),
        )
        .then(
          (item) => ({ item, error: null }),
          (error: unknown) => ({
            item: null,
            error: error instanceof Error ? error : new Error(String(error)),
          }),
        ),
    )
  }
  const results = await Promise.all(staged)
  return {
    items: items.concat(
      results.map((entry) => entry.item).filter((item): item is AttachmentInput => item !== null),
    ),
    error: results.find((entry) => entry.error)?.error ?? null,
  }
}

export function basenameOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index >= 0 ? path.slice(index + 1) : path
}

/** Display-only guess; the main process re-stats every attachment before prompting. */
export function describeAttachment(path: string, name: string): PromptAttachment {
  const mimeType = IMAGE_MIME_TYPES[path.slice(path.lastIndexOf('.')).toLowerCase()]
  return mimeType ? { path, name, kind: 'image', mimeType } : { path, name, kind: 'file' }
}

/** Append items, skipping paths already attached. Returns the new list. */
export function mergeAttachments(
  prev: PromptAttachment[],
  items: AttachmentInput[],
): PromptAttachment[] {
  const seen = new Set(prev.map((att) => att.path))
  const next = [...prev]
  for (const item of items) {
    if (seen.has(item.path)) continue
    seen.add(item.path)
    next.push(describeAttachment(item.path, item.name))
  }
  return next
}
