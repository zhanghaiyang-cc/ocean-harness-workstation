/**
 * Write an annotated image as a NEW file.
 *
 * The source is never overwritten: annotation is a derivative, and a user who
 * crops a screenshot must still be able to get the original back. The default
 * target sits next to the source so the result is visible in the workspace.
 */
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { resolveSafe, type FileAllow } from './FileService.ts'

/** Directory annotations land in, relative to the source file's folder. */
const ANNOTATION_DIR = '.oh-annotations'

function stampOf(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/** `<dir>/.oh-annotations/<name>-<stamp>.png` — never collides with the source. */
export function defaultExportPath(sourcePath: string): string {
  const dir = join(sourcePath, '..')
  const stem = basename(sourcePath, extname(sourcePath))
  return join(dir, ANNOTATION_DIR, `${stem}-${stampOf(new Date())}.png`)
}

export function writeExport(
  sourcePath: string,
  allow: FileAllow,
  bytes: Uint8Array,
  targetPath?: string,
): { path: string; size: number } {
  // The source must be readable; the target is chosen by us or by the user
  // through a save dialog, so it is written without the allowlist check.
  const real = resolveSafe(sourcePath, allow)
  const target = targetPath ?? defaultExportPath(real)
  if (target === real) throw new Error('不能覆盖原图')
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, bytes)
  return { path: target, size: statSync(target).size }
}
