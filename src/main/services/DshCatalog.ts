/**
 * The plugin "store" shelf for the workstation.
 *
 * Two sources feed the shelf:
 *
 * 1. Curated bundles that ship with the dsh installation (SHELF_BUNDLES). These
 *    are already on disk, so install/remove is a pure edit of the profile
 *    manifest's `dsh.profile.bundles` list — no network, no pnpm.
 * 2. A community-maintained plugin index (COMMUNITY_INDEX_URL) covering every
 *    bundle tagged `dsh-plugin` on GitHub/npm. dsh's own "Discover" tab is
 *    Web-only and ships no index, so the workstation reads this index directly.
 *    Installing one of these runs `dsh plugin add <spec>` (pnpm) in the profile.
 *
 * A running task keeps the old child (its dsh process already booted); the
 * change is picked up the next time a task starts or resumes.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PluginShelfEntry } from '../../shared/types.ts'

/**
 * Curated bundles that are effective in an ACP session.
 *
 * Excluded on purpose: Web-only UI bundles (voice input, CoT translation,
 * personalized recommendations, LiveShare, dev-tools inspector, forge panel,
 * persistent-terminal sidebar), permission-preset review (needs the Web
 * permission picker), Computer Use (PTC-session only — ACP runs the native
 * executor), and the on-demand Codex/Claude-Code subagents (not shipped, need
 * a network pnpm install plus the vendor CLI).
 *
 * Order here is the shelf order.
 */
export const SHELF_BUNDLES: readonly string[] = [
  '@deepseek-ai/dsh-experimental-ralph-bundle',
  '@deepseek-ai/dsh-experimental-session-search',
  '@deepseek-ai/dsh-experimental-tool-worktree',
  '@deepseek-ai/dsh-experimental-terminal-bundle',
  '@deepseek-ai/dsh-experimental-session-titles-bundle',
  '@deepseek-ai/dsh-experimental-badge-skill-bundle',
]

/** Bundles the workstation itself boots; a shelf entry is never one of these. */
export const BOOT_BUNDLES: readonly string[] = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app']
const RESERVED = new Set(BOOT_BUNDLES)

/**
 * Readable names for the boot bundles in the 基础插件 group. `dsh-base` ships
 * no locale/ and its README H1 is the bare package name, so without this the
 * row would show `@deepseek-ai/dsh-base` as both title and package line.
 */
export const BOOT_BUNDLE_LABELS: Readonly<Record<string, string>> = {
  '@deepseek-ai/dsh-base': 'DSH 核心',
  '@deepseek-ai/dsh-acp-app': 'ACP 运行配置',
}

/**
 * Community index of every installable bundle tagged `dsh-plugin` on GitHub or
 * npm, regenerated daily with dsh's official generator. Third-party content:
 * listing is not review, so the UI must show the source before installing.
 */
export const COMMUNITY_INDEX_URL = 'https://whoishuhu.github.io/dsh-plugin-index/index.json'

/** `@deepseek-ai/<pkg>` -> `<pkg>`-style readable id for the UI. */
function shortName(name: string): string {
  const slash = name.lastIndexOf('/')
  return slash >= 0 ? name.slice(slash + 1) : name
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function localized(meta: unknown): { title: string | null; description: string | null; detail: string | null } {
  if (!meta || typeof meta !== 'object') return { title: null, description: null, detail: null }
  const record = meta as { title?: unknown; description?: unknown; detail?: unknown }
  // dsh locale files are keyed by concrete strings; older shapes may nest per-language maps.
  const pick = (value: unknown): string | null => {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object') {
      const map = value as Record<string, unknown>
      const zh = map.zh ?? map['zh-CN'] ?? map.en
      if (typeof zh === 'string') return zh
    }
    return null
  }
  return { title: pick(record.title), description: pick(record.description), detail: pick(record.detail) }
}

/**
 * Locale metadata for a bundle directory, preferring Chinese then English.
 * Bundles without `locale/` (e.g. dsh-base) fall back to their bilingual
 * README: front-matter description plus the 概述/Overview section as detail.
 *
 * `detail` is the resolved Markdown body (locale files point at a relative
 * doc, which is read here); null when the bundle ships none.
 */
export function bundleMeta(dir: string): { title: string | null; description: string | null; detail: string | null } {
  for (const lang of ['zh', 'en']) {
    const locale = readJson(join(dir, 'locale', `${lang}.json`))
    const meta = locale?.meta
    if (!meta) continue
    const text = localized(meta)
    if (text.title || text.description) return { ...text, detail: readDetail(dir, text.detail) }
  }
  for (const file of ['README.zh.md', 'README.md']) {
    const text = readmeMeta(join(dir, file))
    if (text.title || text.description) return text
  }
  return { title: null, description: null, detail: null }
}

/** README fallback: front-matter description, H1 title, 概述/Overview body as detail. */
function readmeMeta(path: string): { title: string | null; description: string | null; detail: string | null } {
  const empty = { title: null, description: null, detail: null }
  if (!existsSync(path)) return empty
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return empty
  }
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  const description = front ? /^description:\s*"?(.+?)"?\s*$/m.exec(front[1])?.[1] ?? null : null
  const heading = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? null
  const overview = /^##\s+(?:概述|Overview)\s*\n([\s\S]*?)(?=\n##\s|$)/m.exec(text)?.[1]?.trim() ?? null
  return { title: heading, description, detail: overview }
}

/**
 * Resolve a bundle's install directory from the dsh installation anchor (the
 * `@deepseek-ai` scope that holds `dsh`), not the profile's node_modules, so a
 * bundle the user cannot install (paths, not pnpm) still shows its metadata.
 */
function bundleDir(scopeDir: string, name: string): string {
  return join(scopeDir, shortName(name))
}

/** Assets referenced by a bundle for embedding into the renderer. */
function iconDataUrl(dir: string): string | null {
  const iconPath = join(dir, 'icon.svg')
  if (!existsSync(iconPath)) return null
  try {
    const svg = readFileSync(iconPath, 'utf8')
    return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
  } catch {
    return null
  }
}

function readDetail(dir: string, detail: string | null): string | null {
  if (!detail) return null
  // Guard against `..` in a hand-edited locale file escaping the bundle.
  const target = join(dir, detail)
  if (!target.startsWith(dir + '/')) return null
  if (!existsSync(target)) return null
  try {
    return inlineImages(dir, readFileSync(target, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Full README body of an installed package, Chinese preferred. Third-party
 * plugins usually ship no `locale/`, so the README is their only detail doc.
 */
export function readmeDoc(dir: string): string | null {
  for (const file of ['README.zh.md', 'README.md']) {
    const target = join(dir, file)
    if (!existsSync(target)) continue
    try {
      return inlineImages(dir, readFileSync(target, 'utf8'))
    } catch {
      return null
    }
  }
  return null
}

/**
 * Detail docs reference sibling assets (`preview.zh.svg`) that the renderer
 * cannot resolve; inline them as data URLs so the detail page shows them.
 *
 * Two syntaxes appear in the wild: Markdown `![](rel/path)` and raw HTML
 * `<img src="rel/path">` (what badge rows and README hero images use). An
 * asset the package did not ship (npm `files` omissions are common) cannot be
 * shown at all, so that tag is dropped instead of rendering a broken icon.
 */
function inlineImages(dir: string, markdown: string): string {
  const dataUrl = (src: string): string | null => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return null // absolute URL: leave alone
    const target = join(dir, src)
    if (!target.startsWith(dir + '/') || !existsSync(target)) return null
    try {
      const mime = target.endsWith('.svg')
        ? 'image/svg+xml'
        : target.endsWith('.png')
          ? 'image/png'
          : target.endsWith('.gif')
            ? 'image/gif'
            : target.endsWith('.webp')
              ? 'image/webp'
              : 'image/jpeg'
      return `data:${mime};base64,${readFileSync(target).toString('base64')}`
    } catch {
      return null
    }
  }

  const withMarkdown = markdown.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (whole, alt: string, src: string) => {
    const url = dataUrl(src)
    return url ? `![${alt}](${url})` : whole
  })

  return withMarkdown.replace(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi, (whole, src: string) => {
    // An absolute URL stays as-is (the badge services live on the web); a
    // missing local file is dropped so the page shows no broken icon.
    if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return whole
    const url = dataUrl(src)
    return url ? whole.replace(src, url) : ''
  })
}

/** The platform a bundle restricts itself to (`dsh.bundle.platforms`), if any. */
function platformsOf(manifest: Record<string, unknown> | null): string[] {
  const bundle = (manifest?.dsh as { bundle?: { platforms?: unknown } } | undefined)?.bundle
  const platforms = bundle?.platforms
  return Array.isArray(platforms) ? platforms.filter((p): p is string => typeof p === 'string') : []
}

/**
 * Build the store shelf: one row per curated bundle, with the fields the plugin
 * page needs to render a card, a detail view, and the install button state.
 *
 * @param scopeDir absolute path of the `@deepseek-ai` scope inside the dsh install
 * @param enabled bundle names the profile currently selects (`dsh.profile.bundles`)
 */
export function buildShelf(scopeDir: string, enabled: readonly string[]): PluginShelfEntry[] {
  const selected = new Set(enabled)
  const rows: PluginShelfEntry[] = []
  for (const name of SHELF_BUNDLES) {
    if (RESERVED.has(name)) continue
    const dir = bundleDir(scopeDir, name)
    const manifest = readJson(join(dir, 'package.json'))
    // A bundle absent from this dsh install simply cannot be offered.
    if (!manifest) continue
    const meta = bundleMeta(dir)
    const platforms = platformsOf(manifest)
    rows.push({
      name,
      title: meta.title ?? shortName(name),
      description: meta.description ?? (typeof manifest.description === 'string' ? manifest.description : ''),
      version: typeof manifest.version === 'string' ? manifest.version : null,
      icon: iconDataUrl(dir),
      detail: meta.detail,
      platforms,
      installed: selected.has(name),
      // No-network bundles: the only reason install is blocked is a platform mismatch.
      installable: platforms.length === 0 || platforms.includes(process.platform),
    })
  }
  return rows
}

/**
 * Pure edit of an `dsh.profile.bundles` list: add or drop one bundle, preserving
 * order and the profile's boot bundles. Returns a new array; the caller persists.
 */
export function withBundleSelection(
  enabled: readonly string[],
  name: string,
  on: boolean,
): string[] {
  if (!SHELF_BUNDLES.includes(name)) throw new Error(`不在插件商店中的包: ${name}`)
  const has = enabled.includes(name)
  if (on) return has ? [...enabled] : [...enabled, name]
  return enabled.filter((entry) => entry !== name)
}

/**
 * Absolute path of the `@deepseek-ai` scope holding the dsh package, so callers
 * can read bundle directories without depending on the profile's node_modules.
 */
export function scopeDirOf(dshEntry: string): string {
  // dshEntry is .../@deepseek-ai/dsh/lib/bin.js -> scope is dirname(dirname(dir))
  return dirname(dirname(dirname(dshEntry)))
}

/** One plugin as listed in a community index (format 1). */
export interface CommunityPlugin {
  name: string
  title: string
  description: string
  icon: string | null
  author: string | null
  homepage: string | null
  repository: string | null
  /** Highest version's exact pnpm spec, e.g. `name@1.2.3` or a pinned git URL. */
  installSpec: string
  version: string | null
  /** Unix seconds of the newest version, for sorting. */
  updatedAt: number
  stars: number | null
}

/** Pick a localized string, preferring Chinese then English. */
function pickText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const map = value as Record<string, unknown>
    for (const key of ['zh', 'zh-CN', 'en']) {
      if (typeof map[key] === 'string') return map[key] as string
    }
  }
  return ''
}

/** The pnpm spec for one index version: npm `name@version`, or a pinned git URL. */
function installSpecOf(name: string, version: Record<string, unknown>): string {
  const source = version.source as { type?: unknown; url?: unknown; commit?: unknown; path?: unknown } | undefined
  if (source?.type === 'git' && typeof source.url === 'string' && typeof source.commit === 'string') {
    const base = `git+${source.url.replace(/\.git$/, '')}.git#${source.commit}`
    return typeof source.path === 'string' && source.path ? `${base}&path:/${source.path}` : base
  }
  return `${name}@${String(version.version)}`
}

/**
 * Parse a community index document into shelf rows. Malformed entries are
 * skipped rather than failing the whole index, so one bad plugin cannot hide
 * the rest. `installed` is decided by the caller against the profile.
 */
export function parseCommunityIndex(raw: unknown): CommunityPlugin[] {
  const doc = raw as { plugins?: unknown } | null
  if (!doc || !Array.isArray(doc.plugins)) return []
  const rows: CommunityPlugin[] = []
  for (const entry of doc.plugins) {
    if (!entry || typeof entry !== 'object') continue
    const plugin = entry as Record<string, unknown>
    const name = typeof plugin.name === 'string' ? plugin.name : ''
    const versions = Array.isArray(plugin.versions) ? (plugin.versions as Record<string, unknown>[]) : []
    if (!name || versions.length === 0) continue
    // Index versions are unordered; the newest publishTimestamp is the default.
    const newest = versions.reduce((best, v) =>
      Number(v.publishTimestamp ?? 0) > Number(best.publishTimestamp ?? 0) ? v : best,
    )
    const sortKeys = (plugin.metadata as { sortKeys?: Record<string, unknown> } | undefined)?.sortKeys
    const stars = typeof sortKeys?.['github-stars'] === 'number' ? (sortKeys['github-stars'] as number) : null
    const repository = plugin.repository as { url?: unknown } | undefined
    rows.push({
      name,
      title: pickText(plugin.title) || name,
      description: pickText(plugin.description),
      icon: typeof plugin.icon === 'string' ? plugin.icon : null,
      author: typeof plugin.author === 'string' ? plugin.author : null,
      homepage: typeof plugin.homepage === 'string' ? plugin.homepage : null,
      repository: typeof repository?.url === 'string' ? repository.url : null,
      installSpec: installSpecOf(name, newest),
      version: typeof newest.version === 'string' ? newest.version : null,
      updatedAt: Number(newest.publishTimestamp ?? 0),
      stars,
    })
  }
  return rows
}

/** Bytes downloaded so far and, when the server declares it, the total. */
export interface IndexProgress {
  loaded: number
  total: number | null
}

/**
 * Fetch and parse the community index, reporting download progress. The body
 * (~40 MB) is read in chunks so the UI can show a real progress bar instead of
 * a spinner; `total` is null when the response has no content-length.
 */
export async function fetchCommunityIndex(
  url = COMMUNITY_INDEX_URL,
  onProgress?: (progress: IndexProgress) => void,
): Promise<CommunityPlugin[]> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`插件索引请求失败：HTTP ${response.status}`)
  // With a compressed body content-length counts compressed bytes while the
  // reader yields decompressed ones, so it cannot drive a percentage bar.
  const compressed = Boolean(response.headers.get('content-encoding'))
  const declared = Number(response.headers.get('content-length'))
  const total = !compressed && Number.isFinite(declared) && declared > 0 ? declared : null
  if (!response.body) {
    const plugins = parseCommunityIndex(await response.json())
    onProgress?.({ loaded: total ?? 0, total })
    return plugins
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.byteLength
    onProgress?.({ loaded, total })
  }
  const merged = new Uint8Array(loaded)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return parseCommunityIndex(JSON.parse(new TextDecoder('utf-8').decode(merged)))
}

/** Cache lifetime: the index regenerates daily, so a day-old copy is fine. */
export const COMMUNITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000

interface CommunityCacheFile {
  fetchedAt: number
  plugins: CommunityPlugin[]
}

/**
 * Disk-backed cache for the community index. The raw index is ~40 MB and takes
 * ~20 s to fetch and parse, so the parsed rows are persisted and reused for a
 * day. A stale copy is still returned (with `stale: true`) so the UI opens
 * instantly while a background refresh replaces it.
 */
export class CommunityIndexCache {
  private memory: CommunityCacheFile | null = null
  private refreshing: Promise<CommunityPlugin[]> | null = null
  private readonly cachePath: string

  constructor(cachePath: string) {
    this.cachePath = cachePath
  }

  private readDisk(): CommunityCacheFile | null {
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as CommunityCacheFile
      if (!parsed || !Array.isArray(parsed.plugins) || typeof parsed.fetchedAt !== 'number') return null
      return parsed
    } catch {
      return null
    }
  }

  private writeDisk(file: CommunityCacheFile): void {
    try {
      const tmp = `${this.cachePath}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(file), 'utf8')
      renameSync(tmp, this.cachePath)
    } catch {
      // A cache write failure must not break the feature; next open refetches.
    }
  }

  private async refresh(onProgress?: (progress: IndexProgress) => void): Promise<CommunityPlugin[]> {
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      try {
        const plugins = await fetchCommunityIndex(COMMUNITY_INDEX_URL, onProgress)
        const file = { fetchedAt: Date.now(), plugins }
        this.memory = file
        this.writeDisk(file)
        return plugins
      } finally {
        this.refreshing = null
      }
    })()
    return this.refreshing
  }

  /**
   * Return the index, refreshing in the background when the cached copy is
   * older than the TTL. `stale` tells the caller a refresh is in flight;
   * `refreshed` settles when that refresh ends, so the caller can notify the
   * page that newer data is on disk. Without a cache this blocks, reporting
   * download progress through `onProgress`.
   */
  async get(
    onProgress?: (progress: IndexProgress) => void,
  ): Promise<{ plugins: CommunityPlugin[]; stale: boolean; refreshed: Promise<void> | null }> {
    const cached = this.memory ?? this.readDisk()
    if (!cached) {
      return { plugins: await this.refresh(onProgress), stale: false, refreshed: null }
    }
    this.memory = cached
    const expired = Date.now() - cached.fetchedAt > COMMUNITY_CACHE_TTL_MS
    if (!expired) return { plugins: cached.plugins, stale: false, refreshed: null }
    // Stale copy goes out now; the refresh keeps running in the background.
    const refreshed = this.refresh()
      .then(() => undefined)
      .catch(() => undefined)
    return { plugins: cached.plugins, stale: true, refreshed }
  }
}