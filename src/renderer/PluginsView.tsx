/**
 * DSH plugins for the profile the workstation boots (`acp`). Three tabs:
 *
 * - 已安装: the profile's own plugins — shelf bundles (toggled via
 *   `dsh.profile.bundles`) and pnpm plugins (`dsh plugin remove`).
 * - 商店: curated tool-class bundles that ship with dsh and do something real
 *   inside an ACP session (see DshCatalog.ts). No network, no pnpm.
 * - 社区: the community index of every bundle tagged `dsh-plugin` on GitHub/npm
 *   (third-party; installing runs `dsh plugin add`). Listing is not review.
 *
 * Changes never need an app restart: each task start/resume spawns a fresh dsh
 * child that rereads the profile. Only a task already running keeps its old
 * child, so install/disable is refused while any task runs.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CommunityPluginEntry, DshPluginInfo, FavoritePlugin, PluginShelfEntry } from '../shared/types.ts'
import { invoke, CMD } from './store.ts'
import { MarkdownDoc } from './MarkdownDoc.tsx'
import { Icon } from './Icons.tsx'
import {
  isStarred,
  loadFavorites,
  toggleFavorite,
  useFavorites,
} from './favorites.ts'
import {
  clearInstallError,
  failPluginInstall,
  startPluginInstall,
  usePluginInstalls,
  type PendingPluginInstall,
  type PluginInstallError,
} from './pluginInstalls.ts'

type Tab = 'installed' | 'shelf' | 'community' | 'favorites'

/** A drag-select that ends inside a clickable row also fires click; opening the
 *  detail then would throw away the selection the user just made. Chromium
 *  collapses an earlier selection only after mousedown handlers run, so the row
 *  records the selection text on mousedown and only navigates when the click
 *  left a *different*, non-empty selection — i.e. this click was a drag tail. */
function useRowOpen(onOpen: () => void): {
  onMouseDown: () => void
  onClick: () => void
} {
  const before = useRef('')
  return {
    onMouseDown: () => {
      before.current = window.getSelection()?.toString() ?? ''
    },
    onClick: () => {
      const current = window.getSelection()?.toString() ?? ''
      if (!(current.length > 0 && current !== before.current)) onOpen()
    },
  }
}

function CardRow({
  onOpen,
  children,
}: {
  onOpen: () => void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="shelf-card" {...useRowOpen(onOpen)}>
      {children}
    </div>
  )
}

export function PluginsView({
  topActions,
  trailActions,
}: {
  topActions?: React.ReactNode
  trailActions?: React.ReactNode
}): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('installed')
  const favorites = useFavorites()
  const installs = usePluginInstalls()

  useEffect(() => {
    void loadFavorites()
  }, [])

  return (
    <main className="main">
      <header className="topbar">
        {topActions}
        <span className="doc-title">插件</span>
        <span style={{ flex: 1 }} />
        {trailActions}
      </header>

      <div className="plugins-tabs">
        <button className={`plugins-tab${tab === 'installed' ? ' active' : ''}`} onClick={() => setTab('installed')}>
          已安装
        </button>
        <button className={`plugins-tab${tab === 'shelf' ? ' active' : ''}`} onClick={() => setTab('shelf')}>
          商店
        </button>
        <button className={`plugins-tab${tab === 'community' ? ' active' : ''}`} onClick={() => setTab('community')}>
          社区
        </button>
        <button className={`plugins-tab${tab === 'favorites' ? ' active' : ''}`} onClick={() => setTab('favorites')}>
          收藏
          {favorites.rows !== null && favorites.rows.length > 0 && (
            <span className="plugins-tab-count">{favorites.rows.length}</span>
          )}
        </button>
      </div>

      {tab === 'installed' ? (
        <InstalledTab />
      ) : tab === 'shelf' ? (
        <ShelfTab />
      ) : tab === 'community' ? (
        <CommunityTab />
      ) : (
        <FavoritesTab />
      )}

      {installs.error && <InstallErrorDialog error={installs.error} onClose={clearInstallError} />}
    </main>
  )
}

/** Electron wraps thrown IPC errors as `Error invoking remote method 'x': Error: …`;
 *  the dialog should show the reason, not the transport. */
function cleanInvokeMessage(message: string): string {
  return message.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
}

/** Install failures surface where 安装 was clicked, not only under 已安装. */
function InstallErrorDialog({
  error,
  onClose,
}: {
  error: PluginInstallError
  onClose: () => void
}): React.JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="overlay" onClick={onClose}>
      <div className="sheet narrow" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <h3>插件安装失败</h3>
          <button className="ghost small" onClick={onClose} title="关闭">
            <Icon name="close" size={16} />
          </button>
        </div>
        <p className="dim small install-error-target">
          {error.title || error.name}
          <span className="mono">{error.name}</span>
        </p>
        <p className="field-error install-error-message">{cleanInvokeMessage(error.message)}</p>
        <div className="sheet-actions">
          <button className="primary" onClick={onClose}>
            知道了
          </button>
        </div>
      </div>
    </div>
  )
}

function InstalledTab(): React.JSX.Element {
  const [plugins, setPlugins] = useState<DshPluginInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [open, setOpen] = useState<DshPluginInfo | null>(null)
  const installs = usePluginInstalls()

  const load = useCallback(async (): Promise<void> => {
    try {
      const rows = await invoke<DshPluginInfo[]>(CMD.listPlugins)
      setPlugins(rows)
      setError(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // A community install settles in the 社区 tab; this one must then refresh so
  // the row moves from “安装中” into the real list.
  useEffect(() => {
    if (installs.revision > 0) void load()
  }, [installs.revision, load])

  const remove = async (name: string): Promise<void> => {
    if (busy) return
    setBusy(name)
    setError(null)
    try {
      await invoke(CMD.removePlugin, name)
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  // Shelf bundles are switched off by dropping them from the profile's bundle
  // list — the same edit the store's 停用 button makes.
  const disableBundle = async (name: string): Promise<void> => {
    if (busy) return
    setBusy(name)
    setError(null)
    try {
      await invoke(CMD.setShelfBundle, name, false)
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  // Bundles are user-managed too (the shelf toggles them), so list them here
  // alongside pnpm plugins; only the removal path differs. Boot bundles
  // (dsh-base/dsh-acp-app) get their own group and no action at all.
  const removable = sortByName((plugins ?? []).filter((row) => row.removable))
  const bundles = sortByName((plugins ?? []).filter((row) => row.kind === 'bundle' && !row.essential))
  const essential = (plugins ?? []).filter((row) => row.essential)
  // Installs in flight render at the very top, ahead of the packed list, so a
  // multi-minute pnpm run is visible the moment the user clicks 安装.
  const pending = installs.pending

  if (open) {
    const action = open.essential ? undefined : open.removable ? '卸载' : '停用'
    return (
      <InstalledDetail
        row={open}
        busy={busy === open.name}
        action={action}
        onAction={
          open.essential
            ? undefined
            : () => void (open.removable ? remove(open.name) : disableBundle(open.name))
        }
        onBack={() => setOpen(null)}
      />
    )
  }

  return (
    <div className="scroll plugins-scroll">
      <div className="plugins-panel">
        <p className="dim small plugins-intro">
          这些是当前工作台启动的 DSH profile（<span className="mono">acp</span>）里已启用的插件。停用或卸载后，
          新开或继续任务即生效。最下方的「基础插件」是工作台运行所必需，不能停用或卸载。
        </p>

        {error && <div className="banner error">{error}</div>}

        {plugins === null && !error && <p className="dim small">加载中…</p>}

        {plugins !== null && pending.length === 0 && removable.length === 0 && bundles.length === 0 && (
          <div className="empty-state plugins-empty">
            <h2>还没有安装其他插件</h2>
            <p>到「商店」页挑选并安装随 DSH 自带的工具类插件；也可用命令行安装其他插件。</p>
            <code className="mono plugins-cmd">
              DSH_HOME=&lt;数据目录&gt;/dsh-home dsh plugin --profile acp add &lt;包名&gt;
            </code>
          </div>
        )}

        {pending.length > 0 && (
          <section className="settings-group">
            <h5 className="group-title">正在安装</h5>
            <div className="plugin-list">
              {pending.map((row) => (
                <PendingPluginRow key={row.spec} row={row} />
              ))}
            </div>
          </section>
        )}

        {bundles.length > 0 && (
          <section className="settings-group">
            <h5 className="group-title">已启用的工具插件</h5>
            <div className="plugin-list">
              {bundles.map((row) => (
                <PluginRow
                  key={row.name}
                  row={row}
                  busy={busy === row.name}
                  action="停用"
                  onAction={() => void disableBundle(row.name)}
                  onOpen={() => setOpen(row)}
                />
              ))}
            </div>
          </section>
        )}

        {removable.length > 0 && (
          <section className="settings-group">
            <h5 className="group-title">已安装插件</h5>
            <div className="plugin-list">
              {removable.map((row) => (
                <PluginRow
                  key={row.name}
                  row={row}
                  busy={busy === row.name}
                  action="卸载"
                  onAction={() => void remove(row.name)}
                  onOpen={() => setOpen(row)}
                />
              ))}
            </div>
          </section>
        )}

        {essential.length > 0 && (
          <section className="settings-group">
            <h5 className="group-title">基础插件</h5>
            <div className="plugin-list">
              {essential.map((row) => (
                <PluginRow key={row.name} row={row} busy={false} onOpen={() => setOpen(row)} />
              ))}
            </div>
          </section>
        )}

      </div>
    </div>
  )
}

function sortByName(rows: DshPluginInfo[]): DshPluginInfo[] {
  return [...rows].sort((a, b) =>
    (a.title ?? a.name).localeCompare(b.title ?? b.name, 'zh-Hans-CN'),
  )
}

/**
 * A row for an install that is still running: same shape as PluginRow plus a
 * live bar under the description, so the phase (下载/安装) and percentage are
 * visible without opening anything.
 */
function PendingPluginRow({ row }: { row: PendingPluginInstall }): React.JSX.Element {
  const entry = row.entry
  return (
    <div className="plugin-row plugin-pending">
      <ShelfIcon entry={{ icon: entry.icon, title: entry.title }} />
      <div className="plugin-main">
        <div className="plugin-head">
          <span className="plugin-name">{entry.title}</span>
          <span className="plugin-badge">安装中</span>
        </div>
        {entry.description && <p className="dim small plugin-desc">{entry.description}</p>}
        <InstallProgressLine row={row} />
      </div>
    </div>
  )
}

/** Bar + phase sentence; `percent === null` sweeps until pnpm reports counts. */
function InstallProgressLine({ row }: { row: PendingPluginInstall }): React.JSX.Element {
  const percent = row.percent === null ? null : Math.max(0, Math.min(100, row.percent))
  return (
    <div className="plugin-progress">
      <div className={`community-progress${percent === null ? ' indeterminate' : ''}`}>
        <span style={percent === null ? undefined : { width: `${percent}%` }} />
      </div>
      <span className="plugin-progress-label">
        {row.message}
        {percent !== null && ` · ${percent}%`}
      </span>
    </div>
  )
}

function PluginRow({
  row,
  busy,
  action,
  onAction,
  onOpen,
}: {
  row: DshPluginInfo
  busy: boolean
  /** Omitted for boot bundles: they have no toggle at all. */
  action?: string
  onAction?: () => void
  onOpen: () => void
}): React.JSX.Element {
  const rowOpen = useRowOpen(onOpen)
  return (
    <div className="plugin-row plugin-row-clickable" {...rowOpen}>
      <div className="plugin-main">
        <div className="plugin-head">
          <span className="plugin-name">{row.title ?? row.name}</span>
          {row.version && <span className="chip-ok">{row.version}</span>}
        </div>
        {row.description && <p className="dim small plugin-desc">{row.description}</p>}
        {row.title && <span className="plugin-pkg mono">{row.name}</span>}
      </div>
      {action && onAction && (
        <button
          className="ghost danger small plugin-action"
          disabled={busy}
          onClick={(event) => {
            event.stopPropagation()
            onAction()
          }}
        >
          {busy ? '处理中…' : action}
        </button>
      )}
    </div>
  )
}

function InstalledDetail({
  row,
  busy,
  action,
  onAction,
  onBack,
}: {
  row: DshPluginInfo
  busy: boolean
  action?: string
  onAction?: () => void
  onBack: () => void
}): React.JSX.Element {
  return (
    <div className="scroll plugins-scroll">
      <div className="plugins-panel shelf-detail">
        <button className="link shelf-back" onClick={onBack}>
          ← 返回已安装
        </button>

        <div className="shelf-detail-head">
          <div className="shelf-detail-heading">
            <h2 className="shelf-detail-title">{row.title ?? row.name}</h2>
            <p className="dim small shelf-detail-sub">
              <span className="mono">{row.name}</span>
              {row.version && <span className="chip-ok">{row.version}</span>}
              <span className="chip-ok">
                {row.essential ? '基础插件' : row.kind === 'bundle' ? '工具插件' : '已安装插件'}
              </span>
            </p>
          </div>
          {action && onAction && (
            <button className="ghost danger small plugin-action" disabled={busy} onClick={onAction}>
              {busy ? '处理中…' : action}
            </button>
          )}
        </div>

        {row.detail ? (
          <div className="shelf-detail-md">
            <MarkdownDoc rawHtml>{row.detail}</MarkdownDoc>
          </div>
        ) : (
          <p className="dim small shelf-card-desc">{row.description ?? '该插件没有提供详细说明。'}</p>
        )}
      </div>
    </div>
  )
}

function ShelfTab(): React.JSX.Element {
  const [entries, setEntries] = useState<PluginShelfEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<PluginShelfEntry | null>(null)
  const favorites = useFavorites()

  const load = useCallback(async (): Promise<void> => {
    try {
      const rows = await invoke<PluginShelfEntry[]>(CMD.listShelf)
      setEntries(rows)
      setError(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const toggle = async (entry: PluginShelfEntry): Promise<void> => {
    if (busy) return
    setBusy(entry.name)
    setError(null)
    try {
      const rows = await invoke<PluginShelfEntry[]>(CMD.setShelfBundle, entry.name, !entry.installed)
      setEntries(rows)
      // Keep the open detail view in sync with the new state.
      setOpen((current) => (current && current.name === entry.name ? rows.find((row) => row.name === entry.name) ?? current : current))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const filtered = useMemo(() => {
    const list = entries ?? []
    const q = query.trim().toLowerCase()
    if (!q) return list
    return list.filter((entry) => {
      const hay = `${entry.title} ${entry.description} ${entry.name}`.toLowerCase()
      return hay.includes(q)
    })
  }, [entries, query])

  if (open) {
    return (
      <ShelfDetail
        entry={open}
        busy={busy === open.name}
        starred={isStarred(open.name)}
        starPending={favorites.pending === open.name}
        onToggleStar={() => void toggleFavorite(favoriteOfShelf(open))}
        onToggle={() => void toggle(open)}
        onBack={() => setOpen(null)}
      />
    )
  }

  return (
    <div className="scroll plugins-scroll">
      <div className="plugins-panel">
        <p className="dim small plugins-intro">
          这些是随 DSH 自带、在「工作台」会话里真正可用的工具类插件。安装只是把它启用到当前 profile，无需联网；
          新开或继续任务即生效，正在运行的任务要等结束后再生效。
        </p>

        {error && <div className="banner error">{error}</div>}

        <input
          className="shelf-search"
          placeholder="搜索插件…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />

        {entries === null && !error && <p className="dim small">加载中…</p>}

        {entries !== null && filtered.length === 0 && (
          <p className="dim small">没有匹配的插件。</p>
        )}

        {filtered.length > 0 && (
          <div className="shelf-list">
            {filtered.map((entry) => (
              <CardRow key={entry.name} onOpen={() => setOpen(entry)}>
                <ShelfIcon entry={entry} />
                <div className="shelf-card-main">
                  <div className="shelf-card-head">
                    <span className="shelf-card-title">{entry.title}</span>
                    {entry.installed && <span className="chip-ok">已安装</span>}
                    {!entry.installable && <span className="plugin-badge">当前平台不支持</span>}
                  </div>
                  <p className="dim small shelf-card-desc">{entry.description}</p>
                </div>
                <StarButton
                  starred={isStarred(entry.name)}
                  pending={favorites.pending === entry.name}
                  onToggle={() => void toggleFavorite(favoriteOfShelf(entry))}
                />
                <ShelfAction entry={entry} busy={busy === entry.name} onToggle={() => void toggle(entry)} />
              </CardRow>
            ))}
          </div>
        )}

      </div>
    </div>
  )
}

function ShelfDetail({
  entry,
  busy,
  starred,
  starPending,
  onToggleStar,
  onToggle,
  onBack,
}: {
  entry: PluginShelfEntry
  busy: boolean
  starred: boolean
  starPending: boolean
  onToggleStar: () => void
  onToggle: () => void
  onBack: () => void
}): React.JSX.Element {
  return (
    <div className="scroll plugins-scroll">
      <div className="plugins-panel shelf-detail">
        <button className="link shelf-back" onClick={onBack}>
          ← 返回商店
        </button>

        <div className="shelf-detail-head">
          <ShelfIcon entry={entry} large />
          <div className="shelf-detail-heading">
            <h2 className="shelf-detail-title">{entry.title}</h2>
            <p className="dim small shelf-detail-sub">
              <span className="mono">{entry.name}</span>
              {entry.version && <span className="chip-ok">{entry.version}</span>}
              {entry.installed && <span className="chip-ok">已安装</span>}
            </p>
          </div>
          <StarButton starred={starred} pending={starPending} onToggle={onToggleStar} size="large" />
          <ShelfAction entry={entry} busy={busy} onToggle={onToggle} />
        </div>

        {!entry.installable && (
          <div className="banner error">当前操作系统不支持该插件。</div>
        )}

        {entry.detail ? (
          <div className="shelf-detail-md">
            <MarkdownDoc rawHtml>{entry.detail}</MarkdownDoc>
          </div>
        ) : (
          <p className="dim small shelf-card-desc">{entry.description}</p>
        )}
      </div>
    </div>
  )
}

function ShelfIcon({
  entry,
  large,
}: {
  entry: Pick<PluginShelfEntry, 'icon' | 'title'>
  large?: boolean
}): React.JSX.Element {
  const cls = large ? 'shelf-icon shelf-icon-lg' : 'shelf-icon'
  if (entry.icon) return <img className={cls} src={entry.icon} alt="" />
  return <span className={`${cls} shelf-icon-fallback`}>{entry.title.slice(0, 1)}</span>
}

function ShelfAction({
  entry,
  busy,
  onToggle,
}: {
  entry: PluginShelfEntry
  busy: boolean
  onToggle: () => void
}): React.JSX.Element {
  if (entry.installed) {
    return (
      <button
        className="ghost danger small plugin-action"
        disabled={busy}
        onClick={(event) => {
          event.stopPropagation()
          onToggle()
        }}
      >
        {busy ? '处理中…' : '停用'}
      </button>
    )
  }
  return (
    <button
      className="primary small plugin-action"
      disabled={busy || !entry.installable}
      onClick={(event) => {
        event.stopPropagation()
        onToggle()
      }}
    >
      {busy ? '安装中…' : '安装'}
    </button>
  )
}
/**
 * Community index tab: every bundle tagged `dsh-plugin` on GitHub/npm. The
 * index is ~40 MB, so it loads on demand and the list is capped — search
 * narrows it, and the cap keeps the DOM small.
 */
const COMMUNITY_PAGE = 60

function CommunityTab(): React.JSX.Element {
  const [entries, setEntries] = useState<CommunityPluginEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(COMMUNITY_PAGE)
  const [progress, setProgress] = useState<{ loaded: number; total: number | null } | null>(null)
  const [open, setOpen] = useState<CommunityPluginEntry | null>(null)
  const installs = usePluginInstalls()
  const favorites = useFavorites()

  const load = useCallback(async (): Promise<CommunityPluginEntry[] | null> => {
    setError(null)
    try {
      const result = await invoke<{ plugins: CommunityPluginEntry[]; stale: boolean }>(CMD.listCommunityPlugins)
      setEntries(result.plugins)
      return result.plugins
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      return null
    } finally {
      setProgress(null)
    }
  }, [])

  useEffect(() => {
    // Real download progress streams from the main process on a cold cache.
    const offProgress = window.api.onCommunityProgress((payload) => {
      const p = payload as { loaded?: unknown; total?: unknown } | null
      if (!p || typeof p.loaded !== 'number') return
      setProgress({ loaded: p.loaded, total: typeof p.total === 'number' ? p.total : null })
    })
    // A background refresh finished: pull the newer rows.
    const offUpdated = window.api.onCommunityUpdated(() => void load())
    return () => {
      offProgress()
      offUpdated()
    }
  }, [load])

  useEffect(() => {
    void load()
  }, [load])

  const install = async (entry: CommunityPluginEntry): Promise<void> => {
    if (busy) return
    // Register before the IPC call so 已安装 shows the row (and its bar) the
    // moment the user clicks, not when pnpm finishes minutes later.
    startPluginInstall(entry)
    setBusy(entry.name)
    setError(null)
    try {
      await invoke(CMD.installCommunityPlugin, entry.installSpec, {
        name: entry.name,
        version: entry.version,
      })
      const plugins = await load()
      setOpen((current) =>
        current && current.name === entry.name
          ? plugins?.find((row) => row.name === entry.name) ?? { ...current, installed: true }
          : current,
      )
    } catch (caught) {
      // The shared dialog renders this reason; `open` short-circuits the list
      // so a local banner would often be invisible.
      failPluginInstall(entry, caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const filtered = useMemo(() => {
    const list = entries ?? []
    const q = query.trim().toLowerCase()
    if (!q) return list
    return list.filter((entry) =>
      `${entry.name} ${entry.title} ${entry.description} ${entry.author ?? ''}`.toLowerCase().includes(q),
    )
  }, [entries, query])

  const shown = filtered.slice(0, limit)

  if (open) {
    return (
      <CommunityDetail
        entry={open}
        busy={busy === open.name}
        onInstall={() => void install(open)}
        onBack={() => setOpen(null)}
      />
    )
  }

  return (
    <div className="scroll plugins-scroll">
      <div className="plugins-panel">
        <p className="dim small plugins-intro">
          来自社区维护的插件索引（GitHub / npm 上打了 <span className="mono">dsh-plugin</span> 标签的插件，每日更新）。
          收录不代表审核，安装前请核对来源。
        </p>

        {error && <div className="banner error">{error}</div>}

        <input
          className="shelf-search"
          placeholder="搜索社区插件…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setLimit(COMMUNITY_PAGE)
          }}
        />

        {entries === null && !error && (
          <div className="community-loading">
            <div className={`community-progress${progress?.total ? '' : ' indeterminate'}`}>
              <span
                style={
                  progress?.total
                    ? { width: `${Math.min(99, Math.round((progress.loaded / progress.total) * 100))}%` }
                    : undefined
                }
              />
            </div>
            <p className="dim small">
              {progress?.total
                ? `正在下载社区索引：${(progress.loaded / 1048576).toFixed(1)} / ${(progress.total / 1048576).toFixed(1)} MB`
                : `正在下载社区索引：${((progress?.loaded ?? 0) / 1048576).toFixed(1)} MB…`}
              ，首次加载后缓存一天，之后秒开。
            </p>
          </div>
        )}

        {entries !== null && filtered.length === 0 && <p className="dim small">没有匹配的插件。</p>}

        {shown.length > 0 && (
          <div className="shelf-list">
            {shown.map((entry) => {
              const pending = installs.pending.find((item) => item.spec === entry.installSpec)
              return (
                <CardRow key={entry.name} onOpen={() => setOpen(entry)}>
                  <ShelfIcon entry={{ icon: entry.icon, title: entry.title }} />
                  <div className="shelf-card-main">
                    <div className="shelf-card-head">
                      <span className="shelf-card-title">{entry.title}</span>
                      {entry.installed && <span className="chip-ok">已安装</span>}
                      {pending && <span className="plugin-badge">安装中</span>}
                      {entry.author && !pending && <span className="plugin-badge">{entry.author}</span>}
                    </div>
                    <p className="dim small shelf-card-desc">{entry.description || entry.name}</p>
                    {pending && <InstallProgressLine row={pending} />}
                  </div>
                  <StarButton
                    starred={isStarred(entry.name)}
                    pending={favorites.pending === entry.name}
                    onToggle={() => void toggleFavorite(favoriteOf(entry))}
                  />
                  {entry.installed ? (
                    <span className="dim small plugin-action">已安装</span>
                  ) : (
                    <button
                      className="primary small plugin-action"
                      disabled={Boolean(pending) || busy === entry.name}
                      onClick={(event) => {
                        event.stopPropagation()
                        void install(entry)
                      }}
                    >
                      {pending ? '安装中…' : '安装'}
                    </button>
                  )}
                </CardRow>
              )
            })}
          </div>
        )}

        {filtered.length > shown.length && (
          <button className="outline small" onClick={() => setLimit((n) => n + COMMUNITY_PAGE)}>
            显示更多（还有 {filtered.length - shown.length} 个）
          </button>
        )}
      </div>
    </div>
  )
}

function openUrl(url: string | null): void {
  if (url) void invoke(CMD.openExternal, url)
}

/** Star snapshot of a community row; the 收藏 tab renders these later. */
export function favoriteOf(entry: CommunityPluginEntry): FavoritePlugin {
  return {
    name: entry.name,
    title: entry.title,
    description: entry.description,
    icon: entry.icon,
    author: entry.author,
    homepage: entry.homepage,
    repository: entry.repository,
    installSpec: entry.installSpec,
    version: entry.version,
    stars: entry.stars,
    starredAt: 0,
    source: 'community',
  }
}

/** Star snapshot of a store row. Store bundles ship with dsh, so there is no
 *  pnpm spec — the 收藏 tab toggles them through the profile instead. */
export function favoriteOfShelf(entry: PluginShelfEntry): FavoritePlugin {
  return {
    name: entry.name,
    title: entry.title,
    description: entry.description,
    icon: entry.icon,
    author: null,
    homepage: null,
    repository: null,
    installSpec: null,
    version: entry.version,
    stars: null,
    starredAt: 0,
    source: 'store',
    installable: entry.installable,
  }
}

/**
 * The star toggle. Kept as its own button so the click does not open the
 * detail page; `filled` marks an existing favourite yellow.
 */
function StarButton({
  starred,
  pending,
  onToggle,
  size = 'normal',
}: {
  starred: boolean
  pending: boolean
  onToggle: () => void
  size?: 'normal' | 'large'
}): React.JSX.Element {
  return (
    <button
      className={`star-btn${starred ? ' starred' : ''}${size === 'large' ? ' star-btn-lg' : ''}`}
      aria-pressed={starred}
      aria-label={starred ? '取消收藏' : '收藏'}
      title={starred ? '取消收藏' : '收藏'}
      disabled={pending}
      onClick={(event) => {
        event.stopPropagation()
        onToggle()
      }}
    >
      {starred ? '★' : '☆'}
    </button>
  )
}

/**
 * Community index rows carry no Markdown body — the index only lists metadata.
 * The detail page therefore shows everything the index does know (版本、来源、
 * star、更新时间、主页与仓库链接) and hands the source links to the browser.
 */
function CommunityDetail({
  entry,
  busy,
  onInstall,
  onBack,
}: {
  entry: CommunityPluginEntry
  busy: boolean
  onInstall: () => void
  onBack: () => void
}): React.JSX.Element {
  const favorites = useFavorites()
  const updated = entry.updatedAt > 0 ? new Date(entry.updatedAt * 1000).toLocaleString() : null
  return (
    <div className="scroll plugins-scroll">
      <div className="plugins-panel shelf-detail">
        <button className="link shelf-back" onClick={onBack}>
          ← 返回社区
        </button>

        <div className="shelf-detail-head">
          <ShelfIcon entry={{ icon: entry.icon, title: entry.title }} large />
          <div className="shelf-detail-heading">
            <h2 className="shelf-detail-title">{entry.title}</h2>
            <p className="dim small shelf-detail-sub">
              <span className="mono">{entry.name}</span>
              {entry.version && <span className="chip-ok">{entry.version}</span>}
              {entry.installed && <span className="chip-ok">已安装</span>}
            </p>
          </div>
          <StarButton
            starred={isStarred(entry.name)}
            pending={favorites.pending === entry.name}
            onToggle={() => void toggleFavorite(favoriteOf(entry))}
            size="large"
          />
          {!entry.installed && (
            <button className="primary small plugin-action" disabled={busy} onClick={onInstall}>
              {busy ? '安装中…' : '安装'}
            </button>
          )}
        </div>

        {entry.description && <p className="shelf-card-desc">{entry.description}</p>}

        <dl className="plugin-facts">
          {entry.author && (
            <>
              <dt>作者</dt>
              <dd>{entry.author}</dd>
            </>
          )}
          {entry.stars !== null && (
            <>
              <dt>Star</dt>
              <dd>{entry.stars.toLocaleString()}</dd>
            </>
          )}
          {updated && (
            <>
              <dt>最近更新</dt>
              <dd>{updated}</dd>
            </>
          )}
          {entry.homepage && (
            <>
              <dt>主页</dt>
              <dd>
                <button className="link" onClick={() => openUrl(entry.homepage)}>
                  {entry.homepage}
                </button>
              </dd>
            </>
          )}
          {entry.repository && (
            <>
              <dt>源代码</dt>
              <dd>
                <button className="link" onClick={() => openUrl(entry.repository)}>
                  {entry.repository}
                </button>
              </dd>
            </>
          )}
          <dt>安装来源</dt>
          <dd className="mono plugin-facts-spec">{entry.installSpec}</dd>
        </dl>

        <p className="dim small shelf-card-desc">
          社区索引只收录元数据，不提供插件详情文档。安装前请到主页或仓库核对来源。
        </p>
      </div>
    </div>
  )
}

/**
 * Starred plugins, newest first. A favourite is a snapshot, so a package the
 * index dropped still appears here; installing uses the stored spec. The
 * installed set comes from the profile so a starred-and-installed plugin shows
 * its real state rather than the state at star time.
 */
function FavoritesTab(): React.JSX.Element {
  const favorites = useFavorites()
  const [installed, setInstalled] = useState<Set<string> | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<FavoritePlugin | null>(null)
  const installState = usePluginInstalls()

  const loadInstalled = useCallback(async (): Promise<void> => {
    try {
      const rows = await invoke<DshPluginInfo[]>(CMD.listPlugins)
      setInstalled(new Set(rows.map((row) => row.name)))
      setError(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [])

  useEffect(() => {
    void loadInstalled()
  }, [loadInstalled])

  useEffect(() => {
    if (installState.revision > 0) void loadInstalled()
  }, [installState.revision, loadInstalled])

  // Unstarring from the detail drops the row; close the page instead of
  // silently rewinding to the list while `open` still points at the name.
  useEffect(() => {
    if (!open || favorites.rows === null) return
    if (!favorites.rows.some((row) => row.name === open.name)) setOpen(null)
  }, [open, favorites.rows])

  const install = async (row: FavoritePlugin): Promise<void> => {
    if (busy || !row.installSpec) return
    startPluginInstall({
      name: row.name,
      title: row.title,
      description: row.description,
      icon: row.icon,
      author: row.author,
      homepage: row.homepage,
      repository: row.repository,
      installSpec: row.installSpec,
      version: row.version,
      updatedAt: 0,
      stars: row.stars,
      installed: false,
      starred: true,
    })
    setBusy(row.name)
    setError(null)
    try {
      await invoke(CMD.installCommunityPlugin, row.installSpec, {
        name: row.name,
        version: row.version,
      })
      await loadInstalled()
    } catch (caught) {
      failPluginInstall(
        {
          name: row.name,
          title: row.title,
          description: row.description,
          icon: row.icon,
          author: row.author,
          homepage: row.homepage,
          repository: row.repository,
          installSpec: row.installSpec,
          version: row.version,
          updatedAt: 0,
          stars: row.stars,
          installed: false,
          starred: true,
        },
        caught instanceof Error ? caught.message : String(caught),
      )
    } finally {
      setBusy(null)
    }
  }

  /** Store rows: flip the bundle on/off in the profile, no pnpm involved. */
  const toggleStore = async (row: FavoritePlugin): Promise<void> => {
    if (busy) return
    setBusy(row.name)
    setError(null)
    try {
      await invoke(CMD.setShelfBundle, row.name, !(installed?.has(row.name) ?? false))
      await loadInstalled()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const rows = favorites.rows
  const progressFor = (spec: string | null): PendingPluginInstall | undefined =>
    spec ? installState.pending.find((item) => item.spec === spec) : undefined

  // The open page follows the live list: unstarring from the detail removes the
  // row, so look the name up again and fall back to the list when it is gone.
  const openRow = open ? rows?.find((row) => row.name === open.name) ?? null : null

  if (openRow) {
    const pending = progressFor(openRow.installSpec)
    return (
      <FavoriteDetail
        row={openRow}
        installed={installed?.has(openRow.name) ?? false}
        pending={pending}
        busy={busy === openRow.name}
        starPending={favorites.pending === openRow.name}
        onInstall={() => void install(openRow)}
        onToggleStore={() => void toggleStore(openRow)}
        onToggleStar={() => void toggleFavorite({ ...openRow, starredAt: 0 })}
        onBack={() => setOpen(null)}
      />
    )
  }

  return (
    <div className="scroll plugins-scroll">
      <div className="plugins-panel">
        <p className="dim small plugins-intro">
          你收藏的插件。收藏保存在本机，社区索引里找不到的插件也会留在这里；商店插件在此可启用/停用，
          社区插件已安装的直接可用、未安装的可在此安装。
        </p>

        {(error ?? favorites.error) && <div className="banner error">{error ?? favorites.error}</div>}

        {rows === null && <p className="dim small">加载中…</p>}

        {rows !== null && rows.length === 0 && (
          <div className="empty-state plugins-empty">
            <h2>还没有收藏的插件</h2>
            <p>在「商店」或「社区」页点插件右侧的 ☆ 即可收藏，收藏的插件会出现在这里。</p>
          </div>
        )}

        {rows !== null && rows.length > 0 && (
          <div className="shelf-list">
            {rows.map((row) => {
              const pending = progressFor(row.installSpec)
              const isInstalled = installed?.has(row.name) ?? false
              const isStore = row.source === 'store'
              return (
                <CardRow key={row.name} onOpen={() => setOpen(row)}>
                  <ShelfIcon entry={{ icon: row.icon, title: row.title }} />
                  <div className="shelf-card-main">
                    <div className="shelf-card-head">
                      <span className="shelf-card-title">{row.title || row.name}</span>
                      {isInstalled && <span className="chip-ok">{isStore ? '已启用' : '已安装'}</span>}
                      {pending && <span className="plugin-badge">安装中</span>}
                      {row.author && !pending && <span className="plugin-badge">{row.author}</span>}
                    </div>
                    <p className="dim small shelf-card-desc">{row.description || row.name}</p>
                    {pending && <InstallProgressLine row={pending} />}
                    {!row.title || row.title !== row.name ? (
                      <span className="plugin-pkg mono">{row.name}</span>
                    ) : null}
                  </div>
                  <StarButton
                    starred
                    pending={favorites.pending === row.name}
                    onToggle={() => void toggleFavorite({ ...row, starredAt: 0 })}
                  />
                  {isStore ? (
                    <button
                      className={isInstalled ? 'ghost danger small plugin-action' : 'primary small plugin-action'}
                      disabled={busy === row.name || (!isInstalled && row.installable === false)}
                      onClick={(event) => {
                        event.stopPropagation()
                        void toggleStore(row)
                      }}
                    >
                      {busy === row.name ? '处理中…' : isInstalled ? '停用' : '启用'}
                    </button>
                  ) : isInstalled ? (
                    <span className="dim small plugin-action">已安装</span>
                  ) : (
                    <button
                      className="primary small plugin-action"
                      disabled={Boolean(pending) || busy === row.name}
                      onClick={(event) => {
                        event.stopPropagation()
                        void install(row)
                      }}
                    >
                      {pending ? '安装中…' : '安装'}
                    </button>
                  )}
                </CardRow>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Favourite detail. A favourite is a snapshot, so this page shows exactly what
 * was starred — no 最近更新 (the snapshot carries no timestamp) and no Markdown
 * body (the community index has none) — plus the snapshot's own links and spec.
 */
function FavoriteDetail({
  row,
  installed,
  pending,
  busy,
  starPending,
  onInstall,
  onToggleStore,
  onToggleStar,
  onBack,
}: {
  row: FavoritePlugin
  installed: boolean
  pending?: PendingPluginInstall
  busy: boolean
  starPending: boolean
  onInstall: () => void
  onToggleStore: () => void
  onToggleStar: () => void
  onBack: () => void
}): React.JSX.Element {
  const isStore = row.source === 'store'
  return (
    <div className="scroll plugins-scroll">
      <div className="plugins-panel shelf-detail">
        <button className="link shelf-back" onClick={onBack}>
          ← 返回收藏
        </button>

        <div className="shelf-detail-head">
          <ShelfIcon entry={{ icon: row.icon, title: row.title }} large />
          <div className="shelf-detail-heading">
            <h2 className="shelf-detail-title">{row.title || row.name}</h2>
            <p className="dim small shelf-detail-sub">
              <span className="mono">{row.name}</span>
              {row.version && <span className="chip-ok">{row.version}</span>}
              {installed && <span className="chip-ok">{isStore ? '已启用' : '已安装'}</span>}
              {pending && <span className="plugin-badge">安装中</span>}
            </p>
          </div>
          <StarButton starred pending={starPending} onToggle={onToggleStar} size="large" />
          {isStore ? (
            <button
              className={installed ? 'ghost danger small plugin-action' : 'primary small plugin-action'}
              disabled={busy || (!installed && row.installable === false)}
              onClick={onToggleStore}
            >
              {busy ? '处理中…' : installed ? '停用' : '启用'}
            </button>
          ) : (
            !installed && (
              <button
                className="primary small plugin-action"
                disabled={Boolean(pending) || busy}
                onClick={onInstall}
              >
                {pending ? '安装中…' : '安装'}
              </button>
            )
          )}
        </div>

        <p className="shelf-card-desc">{row.description || row.name}</p>

        {pending && <InstallProgressLine row={pending} />}

        <dl className="plugin-facts">
          {row.author && (
            <>
              <dt>作者</dt>
              <dd>{row.author}</dd>
            </>
          )}
          {row.stars !== null && (
            <>
              <dt>Star</dt>
              <dd>{row.stars.toLocaleString()}</dd>
            </>
          )}
          {row.homepage && (
            <>
              <dt>主页</dt>
              <dd>
                <button className="link" onClick={() => openUrl(row.homepage)}>
                  {row.homepage}
                </button>
              </dd>
            </>
          )}
          {row.repository && (
            <>
              <dt>源代码</dt>
              <dd>
                <button className="link" onClick={() => openUrl(row.repository)}>
                  {row.repository}
                </button>
              </dd>
            </>
          )}
          {row.installSpec && (
            <>
              <dt>安装来源</dt>
              <dd className="mono plugin-facts-spec">{row.installSpec}</dd>
            </>
          )}
        </dl>

        <p className="dim small shelf-card-desc">
          {isStore
            ? '这是随 DSH 自带的商店插件，收藏不随索引更新；启用/停用只改当前 profile，新开或继续任务即生效。'
            : '收藏保存的是收藏当时的快照，不随社区索引更新；取消收藏或卸载插件后，这里会相应变化。'}
        </p>
      </div>
    </div>
  )
}
