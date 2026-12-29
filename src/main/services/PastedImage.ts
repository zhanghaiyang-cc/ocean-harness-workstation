/**
 * Clipboard images (screenshots, copied pictures) arrive as raw bytes with no
 * host path, so `webUtils.getPathForFile` cannot resolve them. Stage the bytes
 * into a real file and let the normal attachment pipeline (stat + base64
 * inline) take over from there.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

export const MAX_PASTED_IMAGE_BYTES = 30 * 1024 * 1024

function stampOf(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

export function stagePastedImage(
  dir: string,
  input: { bytes: Uint8Array; mimeType: string },
): { path: string; name: string } {
  const ext = EXT_BY_MIME[input.mimeType.toLowerCase()]
  if (!ext) throw new Error(`不支持的图片格式：${input.mimeType || '未知'}`)
  if (input.bytes.byteLength === 0) throw new Error('剪贴板图片为空')
  if (input.bytes.byteLength > MAX_PASTED_IMAGE_BYTES) {
    throw new Error(`图片过大（上限 ${MAX_PASTED_IMAGE_BYTES / 1024 / 1024}MB）`)
  }
  const stamp = stampOf(new Date())
  const rand = Math.random().toString(36).slice(2, 6)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `paste-${stamp}-${rand}${ext}`)
  writeFileSync(path, input.bytes)
  return { path, name: `粘贴图片 ${stamp}${ext}` }
}