/**
 * Where a link inside a message should go.
 *
 * The agent writes delivered artifacts as `file:///abs/path` links. Those must
 * reach the file pane; sending them to the embedded browser only produces a
 * blank tab. Bare relative paths are accepted as files only when they carry an
 * extension the viewer can display, so `example.com` still opens as a URL.
 */

export type LinkTarget = { kind: 'file'; path: string } | { kind: 'url'; href: string }

const VIEWER_EXT =
  /\.(?:md|markdown|txt|log|json|jsonc|ya?ml|toml|ini|csv|xlsx|xls|docx|pdf|png|jpe?g|webp|gif|bmp|svg|mp4|mov|webm|mkv|mp3|wav|m4a|flac|ogg|py|ts|tsx|js|jsx|mjs|cjs|css|scss|less|html?|xml|sh|zsh|bash|go|rs|java|c|h|cpp|rb|php|sql|graphql|vue|svelte|ipynb)$/i

const URL_SCHEME = /^(?:https?|mailto|ircs?|xmpp):/i
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i
const FILE_SCHEME = /^(?:file|oh-file):/i
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/

export function classifyLink(href: string, cwd?: string | null): LinkTarget | null {
  const value = href.trim()
  if (!value || value.startsWith('#') || value.startsWith('?')) return null
  if (FILE_SCHEME.test(value)) {
    const path = pathFromFileUrl(value)
    return path ? { kind: 'file', path } : null
  }
  if (URL_SCHEME.test(value)) return { kind: 'url', href: value }
  // javascript:, data: and friends were already stripped by the sanitizer;
  // honouring one here would turn the link handler into an escape hatch.
  if (ANY_SCHEME.test(value)) return null
  if (ABSOLUTE.test(value)) return { kind: 'file', path: value }
  if (cwd && VIEWER_EXT.test(value)) {
    const base = cwd.replace(/[\\/]$/, '')
    return { kind: 'file', path: `${base}/${value.replace(/^\.\//, '')}` }
  }
  return { kind: 'url', href: value }
}

/** `file:///a/b.md`, `file://localhost/a/b.md`, `oh-file://local/a/b.md`, `file:/a/b.md`. */
function pathFromFileUrl(value: string): string | null {
  const withHost = /^[a-z][a-z0-9+.-]*:\/\/([^/]*)(\/.*)$/i.exec(value)
  const bare = /^[a-z][a-z0-9+.-]*:(\/.*)$/i.exec(value)
  const match = withHost ?? bare
  if (!match) return null
  if (withHost && match[1] && match[1] !== 'local' && match[1] !== 'localhost') return null
  const raw = withHost ? match[2] : match[1]
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    decoded = raw
  }
  if (decoded.includes('\0')) return null
  // Windows URLs spell the drive as `/C:/...`; the filesystem wants `C:/...`.
  if (/^\/[A-Za-z]:[\\/]/.test(decoded)) return decoded.slice(1)
  return decoded.startsWith('/') ? decoded : `/${decoded}`
}
