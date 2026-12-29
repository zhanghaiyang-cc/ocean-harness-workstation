/**
 * Turn pnpm's ndjson reporter stream into a human progress snapshot.
 *
 * `dsh plugin add` forwards extra args to pnpm verbatim, so passing
 * `--reporter=ndjson` yields one JSON event per line. The events that matter:
 *
 * - `pnpm:stage` — `resolution_started|done`, `importing_started|done`.
 * - `pnpm:progress` — per package `resolved`, then `fetched` / `found_in_store`,
 *   then `imported`.
 *
 * Counts per package id are the only real progress signal available (pnpm
 * reports sizes only for the package currently fetching), so a percentage is
 * derived from "how many of the resolved packages are downloaded / linked".
 */
import type { PluginInstallProgress } from '../../shared/types.ts'

/** `@scope/name@1.2.3` -> `@scope/name`; git specs fall back to the repo name. */
export function nameFromSpec(spec: string): string {
  if (spec.startsWith('git+')) {
    const repo = /([^/#]+?)(?:\.git)?(?:#|$)/.exec(spec.replace(/^git\+/, ''))
    return repo?.[1] ?? spec
  }
  const at = spec.lastIndexOf('@')
  return at > 0 ? spec.slice(0, at) : spec
}

interface Event {
  name?: unknown
  stage?: unknown
  status?: unknown
  packageId?: unknown
  level?: unknown
  code?: unknown
  err?: { message?: unknown }
  hint?: unknown
}

/**
 * A monorepo git source declares sibling deps as `workspace:*`; pnpm does not
 * rewrite those when installing from git, so it fails looking for them in the
 * profile's single-package workspace. Explain the cause instead of surfacing
 * the cryptic pnpm code, and point at the npm-published release.
 */
function explainWorkspaceProtocol(message: string): string {
  const dep = /"?([@\w./-]+)@workspace:\*"?/.exec(message)?.[1]
  const target = dep ? `（它依赖工作区内的 ${dep}）` : ''
  return `该插件以 monorepo 的 git 源码目录为来源，依赖里使用 workspace:* 协议，无法直接安装${target}。可改用 npm 上同名版本安装`
}

/** Downloading covers 5–60% and linking 60–99%, so the bar never jumps back. */
const DOWNLOAD_FLOOR = 5
const DOWNLOAD_CEIL = 60
const LINK_CEIL = 99

export class PnpmInstallProgressReader {
  private readonly spec: string
  private readonly name: string
  private resolved = new Set<string>()
  private downloaded = new Set<string>()
  private imported = new Set<string>()
  private stage: 'resolving' | 'downloading' | 'installing' = 'resolving'
  private percent: number | null = null
  private started = false
  private rest = ''
  private readonly errors: string[] = []
  private last: PluginInstallProgress | null = null

  constructor(spec: string, displayName?: string) {
    this.spec = spec
    this.name = displayName ?? nameFromSpec(spec)
  }

  /** Feed raw output; returns a snapshot only when something visible changed. */
  push(chunk: string): PluginInstallProgress | null {
    this.rest += chunk
    const lines = this.rest.split(/\r?\n/)
    this.rest = lines.pop() ?? ''
    let changed = false
    for (const line of lines) changed = this.consume(line) || changed
    return changed ? this.snapshot() : null
  }

  /** End of the stream: settle the bar at 100 on success. */
  finish(ok: boolean, fallbackError = ''): PluginInstallProgress {
    if (ok) {
      this.stage = 'installing'
      this.percent = 100
      this.last = {
        name: this.name,
        spec: this.spec,
        phase: 'done',
        percent: 100,
        message: '安装完成',
      }
      return this.last
    }
    this.last = {
      name: this.name,
      spec: this.spec,
      phase: 'failed',
      percent: this.percent,
      message: this.errors[0] ?? (fallbackError ? fallbackError.slice(-400) : '安装失败'),
    }
    return this.last
  }

  private consume(line: string): boolean {
    const text = line.trim()
    if (!text.startsWith('{')) return false
    let event: Event
    try {
      event = JSON.parse(text) as Event
    } catch {
      return false
    }

    if (event.name === 'pnpm' && event.level === 'error') {
      const message = typeof event.err?.message === 'string' ? event.err.message : ''
      const hint = typeof event.hint === 'string' ? event.hint.split('\n')[0] : ''
      const code = typeof event.code === 'string' ? event.code : ''
      const summary =
        code === 'ERR_PNPM_WORKSPACE_PKG_NOT_FOUND'
          ? explainWorkspaceProtocol(message)
          : [code, message, hint].filter(Boolean).join(' · ')
      if (summary && !this.errors.includes(summary)) this.errors.push(summary)
      return false
    }

    if (event.name === 'pnpm:stage') {
      const stage = event.stage
      if (stage === 'resolution_started') {
        if (this.started) return false
        this.started = true
        return true
      }
      if (stage === 'importing_started') {
        if (this.stage === 'installing') return false
        this.stage = 'installing'
        this.percent = this.percent === null ? LINK_CEIL - 39 : Math.max(this.percent, LINK_CEIL - 39)
        return true
      }
      return false
    }

    if (event.name === 'pnpm:progress' && typeof event.packageId === 'string') {
      const id = event.packageId
      if (event.status === 'resolved') {
        if (this.resolved.has(id)) return false
        this.resolved.add(id)
        return true
      }
      if (event.status === 'fetched' || event.status === 'found_in_store') {
        if (this.downloaded.has(id)) return false
        this.downloaded.add(id)
        if (this.stage === 'resolving') this.stage = 'downloading'
        return true
      }
      if (event.status === 'imported') {
        if (this.imported.has(id)) return false
        this.imported.add(id)
        this.stage = 'installing'
        return true
      }
    }
    return false
  }

  private snapshot(): PluginInstallProgress {
    const total = Math.max(this.resolved.size, this.downloaded.size, this.imported.size, 1)
    let percent: number
    let message: string
    if (this.stage === 'resolving') {
      percent = DOWNLOAD_FLOOR
      message = total > 1 ? `正在解析依赖（${this.resolved.size} 个）` : '正在解析依赖…'
    } else if (this.stage === 'downloading') {
      const ratio = Math.min(1, this.downloaded.size / total)
      percent = Math.round(DOWNLOAD_FLOOR + (DOWNLOAD_CEIL - DOWNLOAD_FLOOR) * ratio)
      message = `正在下载依赖包（${this.downloaded.size}/${total}）`
    } else {
      const ratio = this.imported.size / total
      percent = Math.round(DOWNLOAD_CEIL + (LINK_CEIL - DOWNLOAD_CEIL) * Math.min(1, ratio))
      message =
        this.imported.size > 0
          ? `正在安装依赖包（${this.imported.size}/${total}）`
          : '正在安装依赖包…'
    }
    // pnpm resolves lazily: totals can grow, which would lower the ratio; the
    // bar must never move backwards.
    if (this.percent !== null && percent < this.percent) percent = this.percent
    this.percent = percent
    this.last = { name: this.name, spec: this.spec, phase: this.stage, percent, message }
    return this.last
  }
}