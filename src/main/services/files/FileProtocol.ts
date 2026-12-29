/**
 * The `oh-file://` scheme: the only way the renderer can load a local file.
 *
 * Why a custom scheme: the renderer CSP is `img-src 'self' data:`, so `file://`
 * is blocked, and the existing escape (base64 data URL) cannot carry a video or
 * a large PDF. A registered scheme is same-origin for CSP purposes and, unlike
 * `file://`, can be restricted to an allowlist.
 *
 * The scheme is read-only. Writes go through `fs:writeText` so they can be
 * checked against the mtime the editor loaded.
 */
import { createReadStream, statSync } from 'node:fs'
import { Readable } from 'node:stream'
import { protocol } from 'electron'
import { resolveSafe, FileAccessError, type FileAllow } from './FileService.ts'

export const FILE_SCHEME = 'oh-file'

/**
 * Must run before `app.whenReady()`: a scheme that is not privileged at
 * registration time cannot later be made `standard`/`secure`.
 */
export function registerFileSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: FILE_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        // Required, not optional: the scheme is its own origin, so without CORS
        // an <img> loads but taints the canvas, and the annotation export
        // (drawImage → toBlob) would throw a SecurityError.
        corsEnabled: true,
      },
    },
  ])
}

/**
 * Host component of every `oh-file://` URL.
 *
 * A standard scheme needs an authority, so the path cannot be smuggled into the
 * host position; it rides in the pathname where the URL parser escapes it.
 */
const FILE_HOST = 'local'

/**
 * Path of a file as a renderer-loadable URL.
 *
 * Each segment is encoded on its own: `encodeURI` leaves `#` and `?` intact,
 * and a file named `a?b.txt` would then be parsed as a query string.
 */
export function fileUrl(path: string): string {
  const encoded = path.split('/').map((segment) => encodeURIComponent(segment)).join('/')
  return `${FILE_SCHEME}://${FILE_HOST}${encoded.startsWith('/') ? encoded : `/${encoded}`}`
}

/** Decode the path out of an `oh-file://local/<path>` request URL. */
export function pathFromUrl(url: string): string {
  const parsed = new URL(url)
  if (parsed.protocol !== `${FILE_SCHEME}:`) throw new Error('协议不匹配')
  if (parsed.hostname !== FILE_HOST) throw new Error('主机不匹配')
  const path = decodeURIComponent(parsed.pathname)
  if (path.length === 0 || path === '/') throw new Error('路径为空')
  return path
}

/** MIME type by extension; the renderer sniffs nothing on its own. */
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
}

function mimeOf(path: string): string {
  const dot = path.lastIndexOf('.')
  const ext = dot === -1 ? '' : path.slice(dot).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

/**
 * Build the response for one file, honouring a single `Range` header.
 *
 * Range support is not a nicety: without a 206 the media element cannot seek,
 * so dragging a video's progress bar would restart the download from zero.
 * `net.fetch` on a `file://` URL ignores Range, so the slices are produced here.
 */
function rangeResponse(
  rangeHeader: string | null,
  size: number,
  open: (start: number, end: number) => NodeJS.ReadableStream,
  path = '',
): Response {
  const base: Record<string, string> = {
    'access-control-allow-origin': '*',
    'accept-ranges': 'bytes',
    'content-type': mimeOf(path),
    'cache-control': 'no-cache',
  }
  const toWeb = (start: number, end: number): ReadableStream =>
    Readable.toWeb(open(start, end) as Readable) as ReadableStream

  const match = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim()) : null
  if (!match || (match[1] === '' && match[2] === '')) {
    return new Response(toWeb(0, size - 1), {
      status: 200,
      headers: { ...base, 'content-length': String(size) },
    })
  }

  let start: number
  let end: number
  if (match[1] === '') {
    // Suffix form `bytes=-N`: the last N bytes.
    const suffix = Number(match[2])
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return new Response(null, { status: 416, headers: { ...base, 'content-range': `bytes */${size}` } })
  }
  const length = end - start + 1
  return new Response(toWeb(start, end), {
    status: 206,
    headers: {
      ...base,
      'content-range': `bytes ${start}-${end}/${size}`,
      'content-length': String(length),
    },
  })
}

/**
 * Serve one file. `getAllow` is read per request so a workspace or a
 * deliverable registered later is served without re-registering the handler.
 */
export function registerFileProtocol(getAllow: () => FileAllow): void {
  protocol.handle(FILE_SCHEME, async (request) => {
    try {
      const path = pathFromUrl(request.url)
      // resolveSafe throws for a non-absolute path, a missing file, a symlink
      // that escapes, or anything outside the allowlist — all of which are 403s.
      const real = resolveSafe(path, getAllow())
      const info = statSync(real)
      if (!info.isFile()) throw new Error('不是普通文件')
      return rangeResponse(
        request.headers.get('range'),
        info.size,
        (start, end) => createReadStream(real, { start, end }),
        real,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // By code, not by message text: only a vanished path is a 404, everything
      // else the resolver refused (allowlist, symlink escape) is a 403.
      const status = error instanceof FileAccessError && error.code === 'missing' ? 404 : 403
      return new Response(message, {
        status,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' },
      })
    }
  })
}
