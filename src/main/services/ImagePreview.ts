/**
 * Inline image data for the renderer, which cannot load `file://` URLs under
 * its CSP. Reads one local image and hands it back as a data URL.
 */
import { readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

export const MAX_PREVIEW_BYTES = 40 * 1024 * 1024

export function readImageDataUrl(path: string): string {
  const mimeType = MIME_BY_EXT[extname(path).toLowerCase()]
  if (!mimeType) throw new Error('不支持的图片格式')
  let size = 0
  try {
    size = statSync(path).size
  } catch {
    throw new Error('图片不存在或无法读取')
  }
  if (size === 0) throw new Error('图片为空')
  if (size > MAX_PREVIEW_BYTES) throw new Error('图片过大，无法预览')
  return `data:${mimeType};base64,${readFileSync(path).toString('base64')}`
}