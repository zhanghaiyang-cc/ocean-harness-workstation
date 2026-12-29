/**
 * File-access failures, carried across IPC without depending on the wording.
 *
 * `ipcMain.handle` rejects with an `Error` whose message is all the renderer
 * receives, so the code travels as a stable prefix: the viewer decides between
 * 「已被删除」and「无权读取」from the code, and a copy change cannot reclassify
 * a missing file as a forbidden one.
 */

export type FsErrorCode = 'invalid' | 'missing' | 'denied'

export interface FsError {
  code: FsErrorCode
  message: string
}

const MARKER = 'oh-fs'

/** Wrap a message for the IPC boundary; Electron keeps the string, not the class. */
export function encodeFsError(code: FsErrorCode, message: string): string {
  return `${MARKER}:${code}: ${message}`
}

/**
 * Split a message back into code and text. Electron prefixes its own wrapper
 * (`Error invoking remote method 'fs:stat': Error: …`), so the marker is found
 * anywhere and everything before it is dropped.
 */
export function decodeFsError(error: unknown): FsError {
  const raw = error instanceof Error ? error.message : String(error)
  const match = /oh-fs:(invalid|missing|denied): ?/.exec(raw)
  if (!match) return { code: 'invalid', message: raw }
  const at = match.index + match[0].length
  return { code: match[1] as FsErrorCode, message: raw.slice(at).trim() || raw }
}
