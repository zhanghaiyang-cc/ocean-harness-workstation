import { useEffect, useMemo, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { invoke, CMD, createTask, startTask } from './store.ts'
import { ArtifactsPane, type ArtifactSession } from './ArtifactsPane.tsx'
import { GoalPane } from './GoalPane.tsx'
import type { GoalState } from '../shared/types.ts'
import { Icon, type IconName } from './Icons.tsx'
import { FilesPane } from './files/FilesPane.tsx'
import { sessionArtifacts } from '../shared/sessionArtifacts.ts'
import { GIT_DETAIL_MIN, resolveGitDetailWidth } from '../shared/layout.ts'
import { computeGraph, parseRefs } from '../shared/gitGraph.ts'
import { SelectMenu } from './SelectMenu.tsx'
import {
  computeDeviceLayout,
  DEFAULT_DEVICE_ID,
  DEVICE_PRESETS,
  deviceKeyOf,
  findDevicePreset,
  type DeviceConfig,
} from '../shared/devicePresets.ts'

type BrowserTab = {
  id: string
  kind: 'browser'
  url: string
  title: string
  /** 'agent' panes are driven by the model and refuse user-side tool access. */
  owner?: 'user' | 'agent'
  taskId?: string | null
  /** Phone-mode emulation for this tab; absent/null means desktop. */
  device?: DeviceConfig | null
}
type TerminalTab = { id: string; kind: 'terminal'; title: string }
type GitTab = { id: 'git'; kind: 'git'; title: string }
type FilesTab = { id: 'files'; kind: 'files'; title: string }
type GoalTab = { id: 'goal'; kind: 'goal'; title: string }
type Tab = BrowserTab | TerminalTab | GitTab | FilesTab | GoalTab | { id: 'artifacts'; kind: 'artifacts'; title: string }

/**
 * The panel is scoped to the open session: each one owns its tabs and active
 * tab, and non-current sessions stay mounted (native browser views, PTYs and
 * unsaved file edits survive a switch). `cwd`/`folders` are the workspace the
 * session had last time it was shown, so its terminal and file tree keep their
 * working directory while another session owns the panel.
 */
interface SessionPanes {
  tabs: Tab[]
  activeId: string | null
  cwd: string | null
  folders: string[]
  /** Files this session's turns produced; kept per bucket so a hidden
   *  session's tree still shows its own material when re-shown. */
  deliverables: string[]
}

/** Bucket for the new-session / plugins / idle screens, which have no session. */
const HOME_KEY = '__home__'
const EMPTY_PANES: SessionPanes = { tabs: [], activeId: null, cwd: null, folders: [], deliverables: [] }

interface Props {
  session: (ArtifactSession & { kind?: string; goalState?: GoalState }) | null
  onOpenFile: (path: string) => void
  workspacePath: string | null
  /** All source folders of the active workspace; the graph can pick any. */
  workspaceFolders?: string[]
  /** Workspace the folders belong to; review tasks are filed under it. */
  workspaceId?: string | null
  onClose: () => void
  /** False while the drawer is collapsed: the panel stays mounted (tabs, PTYs
   *  and native views survive) but is hidden and parks its native surfaces. */
  visible: boolean
  initialUrl?: string | null
  /** Bumped on every link request so an identical URL still opens a tab. */
  initialNonce?: number
  /** True while the panel edge is being dragged: native views would eat the
   *  pointer once it crosses into their rect, so they are hidden meanwhile. */
  suspended?: boolean
  /** A full-screen dialog is up. Native views are painted above the page, so no
   *  z-index can lift the dialog over them: they must hide until it closes. */
  parked?: boolean
  /** The agent opened a pane: the caller expands the drawer so the user sees it. */
  onAgentPane?: () => void
  /** File a message card asked to open, plus a nonce so a repeat click reopens it. */
  fileRequest?: { path: string; nonce: number } | null
  /** Open a file in a window of its own. */
  onDetachFile?: (path: string) => void
  /** The file the detached window shows; the file pane covers it. */
  detachedPath?: string | null
  /** Every session that still exists; buckets of deleted ones are dropped. */
  knownSessionIds?: string[]
}

let tabCounter = 0
const nextBrowserId = (): string => `b${++tabCounter}`

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function newBrowserTab(url = '', device: DeviceConfig | null = null): BrowserTab {
  return {
    id: nextBrowserId(),
    kind: 'browser',
    url,
    title: url ? hostOf(url) : '新标签页',
    ...(device ? { device } : {}),
  }
}

function searchUrl(query: string): string {
  return `https://www.baidu.com/s?wd=${encodeURIComponent(query)}`
}

function normalize(input: string): string {
  const target = input.trim()
  if (/^https?:\/\//i.test(target)) return target
  // A bare word is a search, anything dot-shaped is treated as a host.
  if (!target.includes('.') || /\s/.test(target)) return searchUrl(target)
  return `https://${target}`
}

/**
 * Right side panel: a tab strip where browser tabs and a terminal coexist.
 * Every browser tab is backed by its own native view in the main process and
 * only the active one is visible, so views never stack over each other.
 */
export function SidePanel({
  session,
  onOpenFile,
  workspacePath,
  workspaceFolders = [],
  workspaceId = null,
  onClose,
  visible,
  initialUrl,
  initialNonce = 0,
  suspended = false,
  parked = false,
  onAgentPane,
  fileRequest = null,
  onDetachFile,
  detachedPath = null,
  knownSessionIds = [],
}: Props): React.JSX.Element {
  // Tabs are scoped per session: each session's strip, active tab and workspace
  // live in its own bucket. Every bucket stays mounted, so a switch hides one
  // set of panes (browser views, PTYs, file edits) and reveals the other intact.
  const [panes, setPanes] = useState<Record<string, SessionPanes>>({})
  const sessionKey = session?.id ?? HOME_KEY
  const bucket = panes[sessionKey] ?? EMPTY_PANES
  const { tabs, activeId } = bucket
  // The single browser/agent subscriptions live for the panel's lifetime, so
  // they read the latest buckets and current key through refs instead of
  // re-subscribing on every change.
  const panesRef = useRef(panes)
  panesRef.current = panes
  const sessionKeyRef = useRef(sessionKey)
  sessionKeyRef.current = sessionKey
  // Git and the terminal need a working directory; without a workspace they are
  // offered but disabled, and any that were open are dropped.
  const hasWorkspace = workspaceFolders.length > 0 || Boolean(workspacePath)
  // null (not initialNonce) so a link that is already waiting when the panel
  // mounts still opens its tab.
  const seenNonce = useRef<number | null>(null)

  const setBucket = (
    key: string,
    updater: (current: SessionPanes) => SessionPanes,
  ): void => {
    setPanes((prev) => {
      const next = updater(prev[key] ?? EMPTY_PANES)
      return next === (prev[key] ?? EMPTY_PANES) ? prev : { ...prev, [key]: next }
    })
  }

  // The tree must show only this session's own material: its workspace folders
  // and the files its own turns produced. Both come from the session, never
  // from a process-wide list, so sessions cannot leak each other's files.
  const deliverables = useMemo(
    () => (session ? sessionArtifacts(session.timeline, session.cwd ?? '').files.map((file) => file.path) : []),
    [session?.timeline, session?.cwd],
  )

  // A session that no longer exists must not keep native views and PTYs alive:
  // close its browser tabs and drop the bucket (unmounting its PTY panes).
  const knownKey = knownSessionIds.join('\n')
  useEffect(() => {
    const alive = new Set(knownSessionIds)
    const stale = Object.keys(panesRef.current).filter(
      (key) => key !== HOME_KEY && key !== sessionKeyRef.current && !alive.has(key),
    )
    if (stale.length === 0) return
    for (const key of stale) {
      for (const tab of panesRef.current[key].tabs) {
        if (tab.kind === 'browser') void invoke(CMD.browserClose, tab.id)
      }
    }
    setPanes((prev) => {
      const next = { ...prev }
      for (const key of stale) delete next[key]
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [knownKey])

  // Remember the workspace this session is looking at, so its terminal and file
  // tree keep the same working directory while another session owns the panel.
  const foldersKey = workspaceFolders.join('\n')
  const deliverablesKey = deliverables.join('\n')
  useEffect(() => {
    const folders = workspaceFolders.length > 0
      ? workspaceFolders
      : workspacePath
        ? [workspacePath]
        : []
    const cwd = workspacePath ?? null
    setBucket(sessionKey, (current) =>
      current.cwd === cwd &&
      current.folders.join('\n') === folders.join('\n') &&
      current.deliverables.join('\n') === deliverables.join('\n')
        ? current
        : { ...current, cwd, folders, deliverables },
    )
  }, [sessionKey, workspacePath, foldersKey, deliverablesKey])

  useEffect(() => {
    if (hasWorkspace) return
    setBucket(sessionKey, (current) => {
      // A files tab survives without a workspace: deliverables outside every
      // folder still need the viewer, and the tree shows「本轮产出」alone.
      const keep = (tab: Tab) => tab.kind === 'browser' || tab.kind === 'artifacts' || tab.kind === 'files' || tab.kind === 'goal'
      const kept = current.tabs.filter(keep)
      const active = current.activeId
      const activeKept =
        !active ||
        active.startsWith('b') ||
        active === 'artifacts' ||
        kept.some((tab) => tab.id === active)
      return {
        ...current,
        tabs: kept,
        activeId: activeKept ? active : kept.length > 0 ? kept[kept.length - 1].id : null,
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasWorkspace, sessionKey])

  const openTab = (url: string, key = sessionKey, device: DeviceConfig | null = null): void => {
    setBucket(key, (current) => {
      const existing = current.tabs.find(
        (tab): tab is BrowserTab => tab.kind === 'browser' && tab.url === url,
      )
      if (existing) return { ...current, activeId: existing.id }
      const tab = newBrowserTab(url, device)
      return { ...current, tabs: [...current.tabs, tab], activeId: tab.id }
    })
  }

  useEffect(() => {
    if (!initialUrl || initialNonce === seenNonce.current) return
    seenNonce.current = initialNonce
    openTab(initialUrl)
  }, [initialUrl, initialNonce])

  // Popups (target=_blank / window.open inside a pane) become panel tabs of the
  // session that owns the page, and in-page navigation keeps the tab title in
  // sync. Both events carry the tab id, so they land in the right bucket even
  // when the user has switched sessions meanwhile. Refs keep the single
  // subscription reading the latest state without re-subscribing per change.
  useEffect(() => {
    const ownerOf = (tabId: string): string | undefined =>
      Object.entries(panesRef.current).find(([, entry]) =>
        entry.tabs.some((tab) => tab.id === tabId),
      )?.[0]
    return window.api.onBrowser((payload) => {
      const event = payload as { id?: string; openUrl?: string; url?: string; title?: string; deviceLost?: boolean }
      if (event.deviceLost) {
        // The main process lost the debugger (e.g. DevTools took over), so the
        // page is back to desktop; mirror that in the tab's toolbar state.
        if (event.id) updateTab(event.id, { device: null })
        return
      }
      if (event.openUrl) {
        const owner = event.id ? ownerOf(event.id) : undefined
        // A popup from a phone-mode page stays in phone mode, and the native
        // tab is created with that device before its first request.
        const opener = event.id
          ? Object.entries(panesRef.current)
              .flatMap(([, entry]) => entry.tabs)
              .find((tab): tab is BrowserTab => tab.kind === 'browser' && tab.id === event.id)
          : undefined
        openTab(event.openUrl, owner ?? sessionKeyRef.current, opener?.device ?? null)
        return
      }
      if (!event.id) return
      // Only the title follows in-page navigation; the address bar keeps the
      // URL the user (or a popup) asked for, so no reload loop can form.
      if (!event.title) return
      setPanes((prev) => {
        let changed = false
        const next: Record<string, SessionPanes> = {}
        for (const [key, entry] of Object.entries(prev)) {
          if (!entry.tabs.some((tab) => tab.kind === 'browser' && tab.id === event.id)) {
            next[key] = entry
            continue
          }
          changed = true
          next[key] = {
            ...entry,
            tabs: entry.tabs.map((tab) =>
              tab.kind === 'browser' && tab.id === event.id ? { ...tab, title: event.title! } : tab,
            ),
          }
        }
        return changed ? next : prev
      })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const updateTab = (id: string, patch: Partial<BrowserTab>): void => {
    setPanes((prev) => {
      let changed = false
      const next: Record<string, SessionPanes> = {}
      for (const [key, entry] of Object.entries(prev)) {
        if (!entry.tabs.some((tab) => tab.id === id)) {
          next[key] = entry
          continue
        }
        changed = true
        next[key] = {
          ...entry,
          tabs: entry.tabs.map((tab) =>
            tab.kind === 'browser' && tab.id === id ? { ...tab, ...patch } : tab,
          ),
        }
      }
      return changed ? next : prev
    })
  }

  // The agent opens panes in the main process; mirror them as tabs of the task
  // that owns them and show the newest one, so what the model drives is what the
  // user is looking at. A pane opened by another session stays in its own bucket
  // and does not pull the drawer over the session the user is in.
  const onAgentPaneRef = useRef(onAgentPane)
  onAgentPaneRef.current = onAgentPane
  useEffect(() => {
    return window.api.onAgentPane((payload) => {
      const pane = payload as { tabId?: string; taskId?: string; url?: string; title?: string }
      if (!pane.tabId) return
      const url = pane.url ?? ''
      const next: BrowserTab = {
        id: pane.tabId,
        kind: 'browser',
        url,
        title: pane.title || hostOf(url) || '智能体标签页',
        owner: 'agent',
        taskId: pane.taskId ?? null,
      }
      const key = pane.taskId ?? sessionKeyRef.current
      setBucket(key, (current) => {
        const existing = current.tabs.find(
          (t): t is BrowserTab => t.id === next.id && t.kind === 'browser',
        )
        if (!existing) return { ...current, tabs: [...current.tabs, next], activeId: next.id }
        // A focus-only signal carries no url/title: keep what the tab already has.
        return {
          ...current,
          tabs: current.tabs.map((t) =>
            t.id === next.id && t.kind === 'browser'
              ? {
                  ...t,
                  url: url || t.url,
                  title: pane.title || t.title,
                  owner: 'agent',
                  taskId: pane.taskId ?? t.taskId ?? null,
                }
              : t,
          ),
          activeId: next.id,
        }
      })
      // A collapsed drawer would hide the pane (and blank its screenshot), so
      // bring the panel up when the agent touches the current session's pane.
      if (key === sessionKeyRef.current) onAgentPaneRef.current?.()
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const addTab = (): void => {
    const tab = newBrowserTab()
    setBucket(sessionKey, (current) => ({ ...current, tabs: [...current.tabs, tab], activeId: tab.id }))
  }

  const addTerminal = (): void => {
    if (!hasWorkspace) return
    if (tabs.some((tab) => tab.kind === 'terminal')) {
      setBucket(sessionKey, (current) => ({ ...current, activeId: 'term' }))
      return
    }
    const tab: TerminalTab = { id: 'term', kind: 'terminal', title: '终端' }
    setBucket(sessionKey, (current) => ({ ...current, tabs: [...current.tabs, tab], activeId: tab.id }))
  }

  const addGit = (): void => {
    if (!hasWorkspace) return
    const tab: GitTab = { id: 'git', kind: 'git', title: 'Git Graph' }
    setBucket(sessionKey, (current) => ({
      ...current,
      tabs: current.tabs.some((t) => t.id === 'git') ? current.tabs : [...current.tabs, tab],
      activeId: 'git',
    }))
  }

  const addArtifacts = (): void => {
    setBucket(sessionKey, (current) => ({
      ...current,
      tabs: current.tabs.some((tab) => tab.kind === 'artifacts')
        ? current.tabs
        : [...current.tabs, { id: 'artifacts', kind: 'artifacts', title: '产物' }],
      activeId: 'artifacts',
    }))
  }

  const isGoalSession = session?.kind === 'goal' && Boolean(session.goalState)
  const addGoal = (): void => {
    if (!isGoalSession) return
    const tab: GoalTab = { id: 'goal', kind: 'goal', title: '目标' }
    setBucket(sessionKey, (current) => ({
      ...current,
      tabs: current.tabs.some((t) => t.id === 'goal') ? current.tabs : [...current.tabs, tab],
      activeId: 'goal',
    }))
  }

  const currentFolders =
    workspaceFolders.length > 0 ? workspaceFolders : workspacePath ? [workspacePath] : []
  // Deliverables outside every workspace folder still make the pane useful with
  // no workspace at all; its tree then shows「本轮产出」alone.
  const filePaneUsable = hasWorkspace || deliverables.length > 0

  const addFiles = (): void => {
    if (!filePaneUsable) return
    const tab: FilesTab = { id: 'files', kind: 'files', title: '文件' }
    setBucket(sessionKey, (current) => ({
      ...current,
      tabs: current.tabs.some((t) => t.id === 'files') ? current.tabs : [...current.tabs, tab],
      activeId: 'files',
    }))
  }

  // A message card asks for a file: open the tab and let the pane load it.
  const seenFileNonce = useRef<number | null>(null)
  useEffect(() => {
    if (!fileRequest || fileRequest.nonce === seenFileNonce.current) return
    // The deliverable list loads asynchronously: leave the request unconsumed
    // until the pane can actually accept it, or a click landing first is lost.
    if (!filePaneUsable) return
    seenFileNonce.current = fileRequest.nonce
    setBucket(sessionKey, (current) => ({
      ...current,
      tabs: current.tabs.some((t) => t.id === 'files')
        ? current.tabs
        : [...current.tabs, { id: 'files', kind: 'files', title: '文件' }],
      activeId: 'files',
    }))
  }, [fileRequest, filePaneUsable, sessionKey])

  const closePanel = (): void => {
    // Collapse only: tabs, PTYs and native views stay alive for the next expand.
    onClose()
  }

  const closeTab = (id: string): void => {
    const target = tabs.find((tab) => tab.id === id)
    if (target?.kind === 'browser') void invoke(CMD.browserClose, id)
    const remaining = tabs.filter((tab) => tab.id !== id)
    if (remaining.length === 0) {
      // Last tab closed: fall back to the launcher instead of collapsing.
      setBucket(sessionKey, (current) => ({ ...current, tabs: [], activeId: null }))
      return
    }
    setBucket(sessionKey, (current) => ({
      ...current,
      tabs: remaining,
      activeId: current.activeId === id ? remaining[remaining.length - 1].id : current.activeId,
    }))
  }

  return (
    <aside className={`side-panel ${visible ? '' : 'panel-collapsed'}`} aria-hidden={!visible}>
      <div className="panel-tabs">
        <div className="panel-tab-list">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`panel-tab ${tab.id === activeId ? 'active' : ''}`}
              onClick={() => setBucket(sessionKey, (current) => ({ ...current, activeId: tab.id }))}
              title={tab.kind === 'browser' ? tab.url || tab.title : tab.title}
            >
              <span className="panel-tab-ico"><Icon name={TAB_GLYPH[tab.kind]} size={15} /></span>
              {tab.kind === 'browser' && tab.owner === 'agent' && (
                <span className="panel-tab-agent" title="智能体正在操作这个标签页"><Icon name="assistant" size={13} /></span>
              )}
              <span className="panel-tab-name">{tab.title || '新标签页'}</span>
              <button
                className="panel-tab-close"
                title="关闭标签页"
                onClick={(event) => {
                  event.stopPropagation()
                  closeTab(tab.id)
                }}
              >
                ×
              </button>
            </div>
          ))}
          {tabs.length > 0 && (
            <>
              <button className="icon-btn" title="新建标签页" onClick={addTab}>
                <Icon name="plus" size={18} />
              </button>
              <button className="icon-btn" title="打开终端" onClick={addTerminal} disabled={!hasWorkspace}>
                <Icon name="terminal" size={18} />
              </button>
              <button className="icon-btn" title="查看 Git Graph" onClick={addGit} disabled={!hasWorkspace}>
                <Icon name="branch" size={18} />
              </button>
              <button className="icon-btn" title="打开文件" onClick={addFiles} disabled={!filePaneUsable}>
                <Icon name="folder" size={18} />
              </button>
              <button className="icon-btn" title="查看目标" onClick={addGoal} disabled={!isGoalSession}>
                <Icon name="target" size={18} />
              </button>
            </>
          )}
        </div>
        {tabs.length > 0 && <button className="icon-btn" title="产物" onClick={addArtifacts}>
          <Icon name="library" size={18} />
        </button>}
        <button className="icon-btn" onClick={closePanel} title="收起面板">
          <Icon name="close" size={18} />
        </button>
      </div>

      {tabs.length === 0 && (
        <div className="panel-menu">
          <button className="panel-menu-item" onClick={addTab}>
            <span className="ico"><Icon name="globe" size={17} /></span>打开浏览器
          </button>
          <button
            className="panel-menu-item"
            onClick={addGit}
            disabled={!hasWorkspace}
            title={hasWorkspace ? undefined : '请先选择工作区'}
          >
            <span className="ico"><Icon name="branch" size={17} /></span>查看 Git Graph
          </button>
          <button
            className="panel-menu-item"
            onClick={addTerminal}
            disabled={!hasWorkspace}
            title={hasWorkspace ? undefined : '请先选择工作区'}
          >
            <span className="ico"><Icon name="terminal" size={17} /></span>打开终端
          </button>
          <button
            className="panel-menu-item"
            onClick={addFiles}
            disabled={!filePaneUsable}
            title={filePaneUsable ? undefined : '请先选择工作区'}
          >
            <span className="ico"><Icon name="folder" size={17} /></span>打开文件
          </button>
          <button className="panel-menu-item" onClick={addArtifacts}>
            <span className="ico"><Icon name="library" size={17} /></span>产物
          </button>
          <button
            className="panel-menu-item"
            onClick={addGoal}
            disabled={!isGoalSession}
            title={isGoalSession ? undefined : '当前会话不是目标模式'}
          >
            <span className="ico"><Icon name="target" size={17} /></span>目标
          </button>
        </div>
      )}

      {/**
       * Every session's panes stay mounted (that is what keeps native browser
       * views, PTYs and unsaved file edits alive across a switch); only the
       * current session's group is shown, the rest are hidden and park their
       * native surfaces.
       */}
      {Object.entries(panes).map(([key, entry]) => {
        const shown = key === sessionKey && visible
        return (
          <div
            key={key}
            className={`panel-group ${key === sessionKey ? '' : 'panel-hidden'}`}
            aria-hidden={key !== sessionKey}
          >
            {entry.tabs.map((tab) =>
              tab.kind === 'browser' ? (
                <BrowserPane
                  key={tab.id}
                  tab={tab}
                  active={shown && tab.id === entry.activeId}
                  suspended={suspended || parked || !shown}
                  dragging={suspended}
                  onNavigate={(url, title) => updateTab(tab.id, { url, title })}
                  onSetDevice={(device) => updateTab(tab.id, { device })}
                />
              ) : tab.kind === 'git' ? (
                <GitGraphPane
                  key={tab.id}
                  active={shown && tab.id === entry.activeId}
                  folders={entry.folders.length > 0 ? entry.folders : currentFolders}
                  workspaceId={workspaceId}
                />
              ) : tab.kind === 'artifacts' ? (
                shown && tab.id === entry.activeId && (
                  <ArtifactsPane
                    key={session?.id ?? tab.id}
                    session={session}
                    onOpen={hasWorkspace ? onOpenFile : (path) => onDetachFile?.(path)}
                    onDetach={(path) => onDetachFile?.(path)}
                  />
                )
              ) : tab.kind === 'goal' ? (
                shown && tab.id === entry.activeId && session?.goalState && (
                  <GoalPane key={session.id} taskId={session.id} goal={session.goalState} />
                )
              ) : tab.kind === 'files' ? (
                <div key={tab.id} className={`panel-body ${shown && tab.id === entry.activeId ? '' : 'panel-hidden'}`}>
                  <FilesPane
                    folders={entry.folders}
                    deliverables={entry.deliverables}
                    requestedPath={key === sessionKey ? fileRequest?.path ?? null : null}
                    requestedNonce={key === sessionKey ? fileRequest?.nonce ?? 0 : 0}
                    detachedPath={detachedPath}
                    onDetach={(path) => onDetachFile?.(path)}
                  />
                </div>
              ) : (
                <TerminalView
                  key={tab.id}
                  cwd={entry.cwd}
                  active={shown && tab.id === entry.activeId}
                />
              ),
            )}
          </div>
        )
      })}
    </aside>
  )
}

const TAB_GLYPH: Record<Tab['kind'], IconName> = { browser: 'globe', terminal: 'terminal', git: 'branch', files: 'folder', artifacts: 'library', goal: 'target' }

function BrowserPane(props: {
  tab: BrowserTab
  active: boolean
  suspended: boolean
  /** True only while the panel edge is being dragged (a subset of suspended). */
  dragging: boolean
  onNavigate: (url: string, title: string) => void
  onSetDevice: (device: DeviceConfig | null) => void
}): React.JSX.Element {
  const { tab, active, suspended, dragging } = props
  const holder = useRef<HTMLDivElement>(null)
  const [draft, setDraft] = useState(tab.url)
  const [frozen, setFrozen] = useState<string | null>(null)
  const [deviceError, setDeviceError] = useState<string | null>(null)
  const loaded = useRef<string>('')
  // Read by effects and resize observers without re-subscribing on each change.
  const deviceRef = useRef<DeviceConfig | null>(tab.device ?? null)
  deviceRef.current = tab.device ?? null
  // `undefined` means the pane has not loaded a URL yet; `null` means the pane
  // is known to be in desktop mode. Distinguishing the two keeps the device
  // effect from firing before the loading effect has created the pane.
  const appliedRef = useRef<DeviceConfig | null | undefined>(undefined)
  const lastScaleRef = useRef(1)
  const deviceKey = deviceKeyOf(tab.device)

  useEffect(() => {
    setDraft(tab.url)
  }, [tab.url])

  const holderSize = (): { width: number; height: number } => {
    const rect = holder.current?.getBoundingClientRect()
    return { width: rect?.width ?? 0, height: rect?.height ?? 0 }
  }

  // Fit scale for the emulated screen; 1 when there is no device or the holder
  // has not been laid out yet.
  const layoutScaleFor = (device: DeviceConfig | null): number => {
    if (!device) return 1
    const preset = findDevicePreset(device.presetId)
    if (!preset) return 1
    return computeDeviceLayout(preset, device.landscape === true, holderSize()).scale
  }

  // Loading lives here, not in the address bar, so tabs born from a popup or a
  // chat link get a real pane too. The device is read from a ref: switching
  // phone mode later must not re-run this effect and reload the page by itself.
  useEffect(() => {
    if (!tab.url || loaded.current === tab.url) return
    loaded.current = tab.url
    const device = deviceRef.current
    const scale = layoutScaleFor(device)
    appliedRef.current = device
    lastScaleRef.current = scale
    void invoke(
      CMD.browserOpen,
      tab.id,
      tab.url,
      device ? { ...device, scale } : null,
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.url, tab.id])

  // Apply device changes made from the toolbar (toggle, preset switch, rotate).
  // Only crossing desktop ↔ phone reloads the page; rotating or switching
  // devices between phones just refreshes the emulation.
  useEffect(() => {
    if (!tab.url || appliedRef.current === undefined) return
    if (deviceKey === deviceKeyOf(appliedRef.current)) return
    const prev = appliedRef.current
    const next = deviceRef.current
    const reload = (prev == null) !== (next == null)
    const scale = layoutScaleFor(next)
    appliedRef.current = next
    if (next) lastScaleRef.current = scale
    setDeviceError(null)
    void invoke<{ ok: boolean; error?: string }>(
      CMD.browserDevice,
      tab.id,
      next ? { ...next, scale } : null,
      reload,
    )
      .then((result) => {
        if (result?.ok) return
        // Roll the toolbar state back so the UI never claims emulation the page
        // is not actually running; the next tick sees sameDevice and stops.
        appliedRef.current = prev
        setDeviceError(result?.error ?? '无法应用设备模拟')
        props.onSetDevice(prev)
      })
      .catch((error: unknown) => {
        appliedRef.current = prev
        setDeviceError(error instanceof Error ? error.message : '无法应用设备模拟')
        props.onSetDevice(prev)
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceKey, tab.url, tab.id])

  // A panel drag forces the native view to hide (it sits above the page and
  // would swallow the pointer). The main process captures the last painted
  // frame and hides the view in one round trip; we show that snapshot so the
  // pane isn't blank mid-drag, and the real view returns when the drag ends.
  useEffect(() => {
    if (!dragging || !active || !tab.url) return
    let cancelled = false
    void invoke<string | null>(CMD.browserFreeze, tab.id).then((snap) => {
      if (!cancelled && snap) setFrozen(snap)
    })
    return () => {
      cancelled = true
    }
  }, [dragging, active, tab.url, tab.id])

  // Drop the snapshot only after the native view has been re-shown (the bounds
  // IPC round trip); clearing it the moment the drag ends flashes white.
  useEffect(() => {
    if (dragging) return
    const timer = setTimeout(() => setFrozen(null), 120)
    return () => clearTimeout(timer)
  }, [dragging])

  // Keep the native view aligned with this DOM region. Inactive or empty tabs
  // report null so their view is hidden instead of covering the panel. In
  // phone mode the view covers only the centered, scaled device rectangle;
  // resizing the holder recomputes the fit scale and refreshes the emulation.
  useEffect(() => {
    const el = holder.current
    if (!el) return
    const report = (): void => {
      if (!active || !tab.url) {
        void invoke(CMD.browserBounds, tab.id, null)
        return
      }
      if (suspended) {
        // A drag-free hide (collapsed panel) hides right away; a drag hides in
        // freezePane after the snapshot, so sending null here would blank it.
        if (!dragging) void invoke(CMD.browserBounds, tab.id, null)
        return
      }
      const r = el.getBoundingClientRect()
      if (!r.width || !r.height) {
        void invoke(CMD.browserBounds, tab.id, null)
        return
      }
      const device = deviceRef.current
      if (!device) {
        void invoke(CMD.browserBounds, tab.id, {
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        })
        return
      }
      const preset = findDevicePreset(device.presetId)
      if (!preset) return
      const layout = computeDeviceLayout(preset, device.landscape === true, {
        width: r.width,
        height: r.height,
      })
      void invoke(CMD.browserBounds, tab.id, {
        x: Math.round(r.left) + layout.offsetX,
        y: Math.round(r.top) + layout.offsetY,
        width: layout.displayWidth,
        height: layout.displayHeight,
      })
      if (layout.scale !== lastScaleRef.current) {
        lastScaleRef.current = layout.scale
        // Same preset and orientation, so the device effect will not race this.
        void invoke(CMD.browserDevice, tab.id, { ...device, scale: layout.scale }, false)
      }
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    window.addEventListener('resize', report)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', report)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, dragging, suspended, tab.url, tab.id, deviceKey])

  // Hide the native view when this pane unmounts; doing it in the alignment
  // effect's cleanup would fire on every dependency change — including the
  // drag start, which must stay visible until the freeze snapshot is taken.
  useEffect(() => {
    return () => {
      void invoke(CMD.browserBounds, tab.id, null)
    }
  }, [tab.id])

  const go = (): void => {
    if (!draft.trim()) return
    const url = normalize(draft)
    props.onNavigate(url, hostOf(url))
  }

  const toggleDevice = (): void => {
    setDeviceError(null)
    if (tab.device) {
      props.onSetDevice(null)
      return
    }
    props.onSetDevice({ presetId: DEFAULT_DEVICE_ID, landscape: false, scale: 1 })
  }

  const activeDevice = tab.device ?? null
  const activePreset = activeDevice ? findDevicePreset(activeDevice.presetId) : undefined

  return (
    <div className={`panel-body ${active ? '' : 'panel-hidden'}`}>
      <div className="browser-bar">
        <input
          value={draft}
          placeholder="搜索或输入网址"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') go()
          }}
        />
        <button className="icon-btn" onClick={go} title="打开">
          →
        </button>
        <button
          className="icon-btn"
          title="刷新"
          disabled={!tab.url}
          onClick={() => void invoke(CMD.browserReload, tab.id)}
        >
          <Icon name="refresh" size={15} />
        </button>
        <button
          className={`icon-btn ${activeDevice ? 'on' : ''}`}
          title="手机模式"
          aria-label="手机模式"
          aria-pressed={!!activeDevice}
          disabled={!tab.url}
          onClick={toggleDevice}
        >
          <Icon name="smartphone" size={15} />
        </button>
      </div>
      {activeDevice && activePreset && (
        <div className="browser-device-bar">
          <SelectMenu
            className="mini-select browser-device-select"
            minWidth={160}
            ariaLabel="设备机型"
            value={activeDevice.presetId}
            options={DEVICE_PRESETS.map((preset) => ({
              value: preset.id,
              label: `${preset.label} · ${preset.width}×${preset.height}`,
            }))}
            onChange={(presetId) =>
              props.onSetDevice({ ...activeDevice, presetId })
            }
          />
          <button
            className="icon-btn"
            title="旋转屏幕"
            aria-label="旋转屏幕"
            onClick={() =>
              props.onSetDevice({ ...activeDevice, landscape: !activeDevice.landscape })
            }
          >
            <Icon name="rotate" size={15} />
          </button>
          <span className="browser-device-dim">
            {activeDevice.landscape ? activePreset.height : activePreset.width} ×{' '}
            {activeDevice.landscape ? activePreset.width : activePreset.height} · {activePreset.dpr}x
          </span>
        </div>
      )}
      {deviceError && <div className="browser-device-error">{deviceError}</div>}
      {tab.url ? (
        <div className="browser-holder" ref={holder}>
          {/* Placeholder while a drag forces the native view to hide. */}
          {frozen && (
            <img
              className={`browser-frozen ${activeDevice ? 'browser-frozen-contain' : ''}`}
              src={frozen}
              alt=""
            />
          )}
        </div>
      ) : (
        <div className="panel-empty">
          <p>在上方输入网址或搜索内容</p>
          <p className="dim small">页面里新开的链接会以标签页形式出现在这里。</p>
        </div>
      )}
    </div>
  )
}

interface GitStatus {
  ok: boolean
  repo: boolean
  branch: string | null
  ahead: number
  behind: number
  noUpstream: boolean
  changed: number
  untracked: number
  additions: number
  deletions: number
  error?: string
}

interface GitBranch {
  name: string
  current: boolean
}

interface GitCommit {
  hash: string
  short: string
  subject: string
  author: string
  date: string
  parents: string[]
  refs: string[]
}

interface GitRef {
  name: string
  kind: 'local' | 'remote'
}

interface GitFolderState {
  status: GitStatus | null
  commits: GitCommit[]
  refs: GitRef[]
  /** null = all branches; names limit the graph to those refs. */
  branchFilter: string[] | null
  error?: string
}

interface GitFileChange {
  path: string
  status: string
  additions: number
  deletions: number
  binary: boolean
}

interface GitCommitDetail {
  ok: boolean
  hash: string
  short: string
  subject: string
  body: string
  author: string
  email: string
  date: string
  parents: string[]
  files: GitFileChange[]
  error?: string
}

/** What the detail pane on the right of the graph is showing. */
type GitDetail =
  | { kind: 'commits'; folder: string }
  | { kind: 'commit'; folder: string; hash: string }
  | { kind: 'changes'; folder: string }
  | { kind: 'file'; folder: string; path: string; hash: string | null }

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path
const fmtCount = (n: number): string => n.toLocaleString('en-US')

/** Drag handle between the graph and the commit detail; drags the detail's
 *  left edge, so moving right widens the graph and narrows the detail. */
function GitDetailResizer(props: {
  onDrag: (deltaX: number) => void
  onDragging: (dragging: boolean) => void
}): React.JSX.Element {
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    let last = startX
    props.onDragging(true)
    const move = (e: PointerEvent): void => {
      props.onDrag(e.clientX - last)
      last = e.clientX
    }
    const up = (): void => {
      props.onDragging(false)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  return (
    <div
      className="git-detail-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整提交详情宽度"
      onPointerDown={onPointerDown}
    />
  )
}

const STATUS_LETTER: Record<string, string> = { A: 'A', M: 'M', D: 'D', R: 'R', C: 'C', U: 'U', T: 'T' }

function ReviewIcon(): React.JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 8.5V4.2A1.2 1.2 0 0 1 3.2 3h9.6A1.2 1.2 0 0 1 14 4.2v5.6a1.2 1.2 0 0 1-1.2 1.2H6.5L3.5 13.5V11H3.2A1.2 1.2 0 0 1 2 9.8z" />
      <path d="M5.2 6.2h5.6M5.2 8.4h3.4" />
    </svg>
  )
}

function sameDetail(a: GitDetail, b: GitDetail): boolean {
  if (a.kind !== b.kind || a.folder !== b.folder) return false
  if (a.kind === 'commit' && b.kind === 'commit') return a.hash === b.hash
  if (a.kind === 'file' && b.kind === 'file') return a.path === b.path && a.hash === b.hash
  return true
}

/** Right-hand pane of the Git tab: commit list, one commit, or uncommitted changes. */
function GitDetailPane(props: {
  detail: GitDetail
  commits: GitCommit[]
  refs: GitRef[]
  branchFilter: string[] | null
  status: GitStatus | null
  error?: string
  onFilter: (branches: string[] | null) => void
  onClose: () => void
  onOpen: (next: GitDetail) => void
}): React.JSX.Element {
  const { detail } = props
  const title =
    detail.kind === 'commits'
      ? '提交记录'
      : detail.kind === 'commit'
        ? '提交详情'
        : detail.kind === 'changes'
          ? '未提交的变更'
          : '文件变更'
  return (
    <aside className="git-detail">
      <div className="git-detail-head">
        <span className="git-detail-title">{title}</span>
        <span className="git-detail-ws">{baseName(detail.folder)}</span>
        <button className="icon-btn git-detail-close" title="关闭" onClick={props.onClose}>
          <Icon name="close" size={16} />
        </button>
      </div>
      <div className="git-detail-body">
        {detail.kind === 'commits' && (
          <CommitList
            commits={props.commits}
            refs={props.refs}
            branchFilter={props.branchFilter}
            error={props.error}
            folder={detail.folder}
            onFilter={props.onFilter}
            onOpen={props.onOpen}
          />
        )}
        {detail.kind === 'commit' && (
          <CommitView
            folder={detail.folder}
            hash={detail.hash}
            onOpen={props.onOpen}
            onBack={() => props.onOpen({ kind: 'commits', folder: detail.folder })}
          />
        )}
        {detail.kind === 'changes' && <ChangesView folder={detail.folder} status={props.status} onOpen={props.onOpen} />}
        {detail.kind === 'file' && (
          <FileDiffView
            folder={detail.folder}
            path={detail.path}
            hash={detail.hash}
            onBack={() =>
              props.onOpen(
                detail.hash ? { kind: 'commit', folder: detail.folder, hash: detail.hash } : { kind: 'changes', folder: detail.folder },
              )
            }
          />
        )}
      </div>
    </aside>
  )
}

function CommitList(props: {
  folder: string
  commits: GitCommit[]
  refs: GitRef[]
  branchFilter: string[] | null
  error?: string
  onFilter: (branches: string[] | null) => void
  onOpen: (next: GitDetail) => void
}): React.JSX.Element {
  const [filterOpen, setFilterOpen] = useState(false)
  const filtered = props.branchFilter
  const label =
    filtered === null
      ? '全部分支'
      : filtered.length === 1
        ? filtered[0]
        : `${filtered[0]} 等 ${filtered.length} 个分支`
  return (
    <div className="git-detail-list-wrap">
      <div className="git-graph-bar">
        <button
          className="git-graph-filter"
          title="按分支筛选提交（可多选）"
          onClick={() => setFilterOpen((open) => !open)}
        >
          <span className="git-graph-filter-ico"><Icon name="branch" size={15} /></span>
          <span className="git-graph-filter-name">{label}</span>
          <span className="git-graph-filter-caret"><Icon name="chevron-down" size={14} /></span>
        </button>
        {filterOpen && (
          <BranchFilterMenu
            refs={props.refs}
            value={filtered}
            onClose={() => setFilterOpen(false)}
            onPick={props.onFilter}
          />
        )}
      </div>
      {props.commits.length === 0 ? (
        <div className="git-hint">{props.error ?? '还没有提交'}</div>
      ) : (
        <CommitGraph rows={props.commits} folder={props.folder} onOpen={props.onOpen} />
      )}
    </div>
  )
}

const GRAPH_LANE_W = 14
const GRAPH_ROW_H = 46
const GRAPH_PAD_X = 10
const GRAPH_COLORS = 8

function CommitGraph(props: {
  rows: GitCommit[]
  folder: string
  onOpen: (next: GitDetail) => void
}): React.JSX.Element {
  const layout = computeGraph(props.rows.map((row) => ({ hash: row.hash, parents: row.parents })))
  const width = Math.max(GRAPH_PAD_X * 2, GRAPH_PAD_X * 2 + (layout.lanes - 1) * GRAPH_LANE_W)
  const laneX = (lane: number): number => GRAPH_PAD_X + lane * GRAPH_LANE_W + GRAPH_LANE_W / 2
  const colorOf = (slot: number): string => `var(--git-lane-${slot % GRAPH_COLORS})`
  const mid = GRAPH_ROW_H / 2
  return (
    <div className="git-graph-list" style={{ ['--git-graph-w' as string]: `${width}px` }}>
      {props.rows.map((commit, row) => {
        const node = layout.nodes[row]
        const nodeRefs = parseRefs(commit.refs)
        const isHead = nodeRefs.some((ref) => ref.kind === 'head')
        // Half-edges touching this row: a parent link leaving the node downward,
        // and child links entering the node from the row above.
        const outgoing = layout.edges.filter((edge) => edge.fromRow === row)
        const incoming = layout.edges.filter((edge) => edge.toRow === row)
        // Edges that skip this row still need a vertical line so lanes stay
        // continuous through the gap.
        const passing = layout.edges.filter((edge) => edge.fromRow < row && edge.toRow > row)
        return (
          <button
            key={commit.hash}
            className={`git-graph-row ${isHead ? 'head' : ''}`}
            style={{ height: GRAPH_ROW_H }}
            onClick={() => props.onOpen({ kind: 'commit', folder: props.folder, hash: commit.hash })}
          >
            <svg className="git-graph-cell" width={width} height={GRAPH_ROW_H} aria-hidden="true">
              {passing.map((edge, index) => (
                <line
                  key={`p-${index}`}
                  x1={laneX(edge.toLane)}
                  y1={0}
                  x2={laneX(edge.toLane)}
                  y2={GRAPH_ROW_H}
                  stroke={colorOf(edge.color)}
                />
              ))}
              {incoming.map((edge, index) => (
                <line
                  key={`i-${index}`}
                  x1={laneX(edge.toLane)}
                  y1={0}
                  x2={laneX(edge.toLane)}
                  y2={mid}
                  stroke={colorOf(edge.color)}
                />
              ))}
              {outgoing.map((edge, index) => {
                const curve = Math.min(mid, 12)
                if (edge.fromLane === edge.toLane) {
                  return (
                    <line
                      key={`o-${index}`}
                      x1={laneX(node.lane)}
                      y1={mid}
                      x2={laneX(node.lane)}
                      y2={GRAPH_ROW_H}
                      stroke={colorOf(edge.color)}
                    />
                  )
                }
                return (
                  <path
                    key={`o-${index}`}
                    d={`M ${laneX(node.lane)} ${mid} C ${laneX(node.lane)} ${mid + curve}, ${laneX(edge.toLane)} ${mid + curve}, ${laneX(edge.toLane)} ${GRAPH_ROW_H}`}
                    stroke={colorOf(edge.color)}
                    fill="none"
                  />
                )
              })}
              <circle cx={laneX(node.lane)} cy={mid} r={4} fill={colorOf(node.color)} />
            </svg>
            <span className="git-graph-main">
              <span className="git-graph-title-row">
                {nodeRefs.length > 0 && (
                  <span className="git-graph-refs">
                    {nodeRefs.map((ref) => (
                      <span key={`${ref.kind}-${ref.name}`} className={`git-ref git-ref-${ref.kind}`} title={ref.name}>
                        {ref.name}
                      </span>
                    ))}
                  </span>
                )}
                <span className="git-graph-subject">{commit.subject}</span>
              </span>
              <span className="git-graph-sub">
                <span className="mono">{commit.short}</span>
                <span>{commit.author}</span>
                <span className="git-graph-date">{commit.date}</span>
              </span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

function BranchFilterMenu(props: {
  refs: GitRef[]
  value: string[] | null
  onClose: () => void
  onPick: (branches: string[] | null) => void
}): React.JSX.Element {
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const locals = props.refs.filter((ref) => ref.kind === 'local' && ref.name.toLowerCase().includes(needle))
  const remotes = props.refs.filter((ref) => ref.kind === 'remote' && ref.name.toLowerCase().includes(needle))
  const selected = props.value ?? []
  const toggle = (name: string): void => {
    const next = selected.includes(name) ? selected.filter((item) => item !== name) : [...selected, name]
    // Unchecking the last branch falls back to showing everything.
    props.onPick(next.length > 0 ? next : null)
  }
  const renderRef = (ref: GitRef, prefix: string): React.JSX.Element => (
    <button
      key={`${prefix}-${ref.name}`}
      className={`git-branch-item ${selected.includes(ref.name) ? 'active' : ''}`}
      onClick={() => toggle(ref.name)}
    >
      <span className="git-row-ico"><Icon name="branch" size={15} /></span>
      <span className="git-branch-name">{ref.name}</span>
      {selected.includes(ref.name) && <span className="tick"><Icon name="check" size={15} /></span>}
    </button>
  )
  return (
    <>
      <div className="account-backdrop" onClick={props.onClose} />
      <div className="git-branch-menu git-filter-menu">
        <div className="git-branch-search">
          <span><Icon name="search" size={15} /></span>
          <input autoFocus value={query} placeholder="筛选分支（可多选）" onChange={(event) => setQuery(event.target.value)} />
        </div>
        <button className={`git-branch-item ${props.value === null ? 'active' : ''}`} onClick={() => props.onPick(null)}>
          <span className="git-row-ico"><Icon name="globe" size={15} /></span>
          <span className="git-branch-name">全部分支</span>
          {props.value === null && <span className="tick"><Icon name="check" size={15} /></span>}
        </button>
        {locals.length > 0 && <div className="git-branch-label">本地分支</div>}
        {locals.map((ref) => renderRef(ref, 'l'))}
        {remotes.length > 0 && <div className="git-branch-label">远程分支</div>}
        {remotes.map((ref) => renderRef(ref, 'r'))}
        {locals.length === 0 && remotes.length === 0 && <div className="git-hint">没有匹配的分支</div>}
      </div>
    </>
  )
}

function CommitView(props: {
  folder: string
  hash: string
  onOpen: (next: GitDetail) => void
  onBack: () => void
}): React.JSX.Element {
  const [state, setState] = useState<{ loading: boolean; detail: GitCommitDetail | null }>({ loading: true, detail: null })

  useEffect(() => {
    let cancelled = false
    setState({ loading: true, detail: null })
    void invoke<GitCommitDetail>(CMD.gitCommitDetail, props.folder, props.hash)
      .then((detail) => {
        if (!cancelled) setState({ loading: false, detail })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setState({
          loading: false,
          detail: {
            ok: false,
            hash: props.hash,
            short: props.hash.slice(0, 7),
            subject: '',
            body: '',
            author: '',
            email: '',
            date: '',
            parents: [],
            files: [],
            error: error instanceof Error ? error.message : String(error),
          },
        })
      })
    return () => {
      cancelled = true
    }
  }, [props.folder, props.hash])

  if (state.loading) return <div className="git-hint">正在读取提交…</div>
  const detail = state.detail
  if (!detail?.ok) return <div className="git-hint">{detail?.error ?? '读取提交失败'}</div>
  return (
    <div className="git-detail-stack">
      <button className="git-back" onClick={props.onBack}>
        ‹ 提交记录
      </button>
      <div className="git-commit-meta">
        <div className="git-commit-title">{detail.subject}</div>
        {detail.body && <pre className="git-commit-body">{detail.body}</pre>}
        <div className="git-commit-info">
          <span>{detail.author}</span>
          <span>{detail.date}</span>
          <span className="mono">{detail.short}</span>
        </div>
      </div>
      <div className="git-file-list">
        {detail.files.length === 0 ? (
          <div className="git-hint">没有文件变更</div>
        ) : (
          detail.files.map((file) => (
            <button
              key={file.path}
              className="git-file-row"
              onClick={() => props.onOpen({ kind: 'file', folder: props.folder, path: file.path, hash: detail.hash })}
            >
              <span className={`git-file-status s-${file.status}`}>{STATUS_LETTER[file.status] ?? 'M'}</span>
              <span className="git-file-path">{file.path}</span>
              <span className="git-file-stat">
                {file.binary ? (
                  <span className="dim">二进制</span>
                ) : (
                  <>
                    <span className="add">+{fmtCount(file.additions)}</span>
                    <span className="del">−{fmtCount(file.deletions)}</span>
                  </>
                )}
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  )
}

function ChangesView(props: {
  folder: string
  status: GitStatus | null
  onOpen: (next: GitDetail) => void
}): React.JSX.Element {
  const [state, setState] = useState<{ loading: boolean; files: GitFileChange[]; error?: string }>({
    loading: true,
    files: [],
  })

  useEffect(() => {
    let cancelled = false
    setState({ loading: true, files: [] })
    void invoke<{ ok: boolean; files: GitFileChange[]; error?: string }>(CMD.gitWorkingChanges, props.folder)
      .then((result) => {
        if (!cancelled) setState({ loading: false, files: result.files, error: result.error })
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ loading: false, files: [], error: error instanceof Error ? error.message : String(error) })
      })
    return () => {
      cancelled = true
    }
  }, [props.folder])

  if (state.loading) return <div className="git-hint">正在读取变更…</div>
  if (state.error) return <div className="git-hint">{state.error}</div>
  if (state.files.length === 0) return <div className="git-hint">没有未提交的变更</div>
  return (
    <div className="git-file-list">
      {state.files.map((file) => (
        <button
          key={file.path}
          className="git-file-row"
          onClick={() => props.onOpen({ kind: 'file', folder: props.folder, path: file.path, hash: null })}
        >
          <span className={`git-file-status s-${file.status}`}>{STATUS_LETTER[file.status] ?? 'M'}</span>
          <span className="git-file-path">{file.path}</span>
          <span className="git-file-stat">
            {file.binary ? (
              <span className="dim">二进制</span>
            ) : (
              <>
                <span className="add">+{fmtCount(file.additions)}</span>
                <span className="del">−{fmtCount(file.deletions)}</span>
              </>
            )}
          </span>
        </button>
      ))}
    </div>
  )
}

function FileDiffView(props: {
  folder: string
  path: string
  hash: string | null
  onBack: () => void
}): React.JSX.Element {
  const [state, setState] = useState<{ loading: boolean; patch: string; binary: boolean; error?: string }>({
    loading: true,
    patch: '',
    binary: false,
  })

  useEffect(() => {
    let cancelled = false
    setState({ loading: true, patch: '', binary: false })
    void invoke<{ ok: boolean; patch: string; binary: boolean; error?: string }>(CMD.gitDiff, props.folder, props.path, props.hash)
      .then((result) => {
        if (!cancelled) setState({ loading: false, patch: result.patch, binary: result.binary, error: result.ok ? undefined : result.error })
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ loading: false, patch: '', binary: false, error: error instanceof Error ? error.message : String(error) })
      })
    return () => {
      cancelled = true
    }
  }, [props.folder, props.path, props.hash])

  return (
    <div className="git-detail-stack">
      <button className="git-back" onClick={props.onBack}>
        ‹ 返回
      </button>
      <div className="git-file-head">{props.path}</div>
      {state.loading ? (
        <div className="git-hint">正在读取差异…</div>
      ) : state.error ? (
        <div className="git-hint">{state.error}</div>
      ) : state.binary ? (
        <div className="git-hint">二进制文件，无法显示差异</div>
      ) : (
        <DiffView patch={state.patch} />
      )}
    </div>
  )
}

/** Unified diff with line numbers and add/remove tinting. */
function DiffView({ patch }: { patch: string }): React.JSX.Element {
  const lines = patch.split('\n')
  let oldNo = 0
  let newNo = 0
  return (
    <div className="git-diff-view">
      {lines.map((line, index) => {
        if (line.startsWith('@@')) {
          const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
          if (match) {
            oldNo = Number(match[1])
            newNo = Number(match[2])
          }
          return (
            <div className="diff-line hunk" key={index}>
              <span className="diff-no" />
              <span className="diff-no" />
              <span className="diff-text">{line}</span>
            </div>
          )
        }
        if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
          return (
            <div className="diff-line meta" key={index}>
              <span className="diff-no" />
              <span className="diff-no" />
              <span className="diff-text">{line}</span>
            </div>
          )
        }
        const kind = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx'
        const oldLabel = kind === 'add' ? '' : String(oldNo)
        const newLabel = kind === 'del' ? '' : String(newNo)
        if (kind !== 'add') oldNo += 1
        if (kind !== 'del') newNo += 1
        return (
          <div className={`diff-line ${kind}`} key={index}>
            <span className="diff-no">{oldLabel}</span>
            <span className="diff-no">{newLabel}</span>
            <span className="diff-text">{line || ' '}</span>
          </div>
        )
      })}
    </div>
  )
}

function GitGraphPane({
  active,
  folders,
  workspaceId,
}: {
  active: boolean
  folders: string[]
  workspaceId: string | null
}): React.JSX.Element {
  const [states, setStates] = useState<Record<string, GitFolderState>>({})
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [branchMenu, setBranchMenu] = useState<string | null>(null)
  const [commitFor, setCommitFor] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ folder: string; text: string; error: boolean } | null>(null)
  const [detail, setDetail] = useState<GitDetail | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const [detailWidth, setDetailWidth] = useState<number | null>(() => {
    const saved = Number(localStorage.getItem('oh.gitDetailWidth'))
    return Number.isFinite(saved) && saved >= GIT_DETAIL_MIN ? saved : null
  })
  const [resizingDetail, setResizingDetail] = useState(false)
  const [splitWidth, setSplitWidth] = useState(0)
  const splitRef = useRef<HTMLDivElement>(null)
  const statesRef = useRef<Record<string, GitFolderState>>({})
  statesRef.current = states
  const foldersKey = folders.join('\n')

  useEffect(() => {
    if (detailWidth) localStorage.setItem('oh.gitDetailWidth', String(detailWidth))
  }, [detailWidth])

  // Track the split's width so the detail pane can flex with the panel while
  // the graph keeps GIT_DETAIL_MIN for itself.
  useEffect(() => {
    const el = splitRef.current
    if (!el) return
    const observer = new ResizeObserver(() => setSplitWidth(el.clientWidth))
    observer.observe(el)
    setSplitWidth(el.clientWidth)
    return () => observer.disconnect()
  }, [])

  const { width: defaultDetailWidth, max: detailMax } = resolveGitDetailWidth(null, splitWidth)
  const shownDetail = detail ? (detailWidth === null ? defaultDetailWidth : Math.min(detailWidth, detailMax)) : null

  // First open with no saved width: start at the old 46% and remember it.
  useEffect(() => {
    if (!detail || detailWidth !== null || splitWidth === 0) return
    setDetailWidth(Math.min(detailMax, Math.max(GIT_DETAIL_MIN, Math.round(splitWidth * 0.46))))
  }, [detail, detailWidth, splitWidth, detailMax])

  // A folder that leaves the workspace must not keep its detail pane open.
  useEffect(() => {
    if (detail && !folders.includes(detail.folder)) setDetail(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [foldersKey])

  const load = async (folder: string, branchFilter?: string[] | null): Promise<void> => {
    const filter = branchFilter === undefined ? statesRef.current[folder]?.branchFilter ?? null : branchFilter
    try {
      const [status, refs, commits] = await Promise.all([
        invoke<GitStatus>(CMD.gitStatus, folder),
        invoke<{ ok: boolean; refs: GitRef[] }>(CMD.gitRefs, folder),
        invoke<{ ok: boolean; commits: GitCommit[]; error?: string }>(CMD.gitCommits, folder, filter),
      ])
      setStates((prev) => ({
        ...prev,
        [folder]: {
          status,
          refs: refs.ok ? refs.refs : [],
          commits: commits.ok ? commits.commits : [],
          branchFilter: filter,
          error: commits.error,
        },
      }))
    } catch (error) {
      setStates((prev) => ({
        ...prev,
        [folder]: {
          status: null,
          refs: [],
          commits: [],
          branchFilter: filter,
          error: error instanceof Error ? error.message : String(error),
        },
      }))
    }
  }

  const refreshAll = (): void => {
    for (const folder of folders) void load(folder)
  }

  const setFilter = (folder: string, branches: string[] | null): void => {
    void load(folder, branches)
  }

  useEffect(() => {
    refreshAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [foldersKey])

  // Keep ahead/behind and dirty counts fresh while the tab is visible.
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(refreshAll, 15_000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, foldersKey])

  const act = async (folder: string, label: string, task: () => Promise<{ ok: boolean; error?: string }>): Promise<void> => {
    setBusy(folder)
    setNotice(null)
    try {
      const result = await task()
      setNotice({ folder, text: result.ok ? label : result.error || `${label}失败`, error: !result.ok })
      await load(folder)
    } catch (error) {
      setNotice({ folder, text: error instanceof Error ? error.message : String(error), error: true })
    } finally {
      setBusy(null)
    }
  }

  if (folders.length === 0) {
    return (
      <div className={`panel-body ${active ? '' : 'panel-hidden'}`}>
        <div className="panel-empty">
          <p>没有可查看的工作区文件夹</p>
        </div>
      </div>
    )
  }

  const toggleDetail = (next: GitDetail): void => {
    setDetail((prev) => (prev && sameDetail(prev, next) ? null : next))
  }

  // Review = a normal chat task in this workspace whose goal is to audit the
  // uncommitted diff; the agent reads the files itself, so no diff is inlined.
  const startReview = async (): Promise<void> => {
    const folder = detail?.folder ?? folders[0]
    if (!folder || reviewing) return
    setReviewing(true)
    try {
      const task = await createTask({
        workspaceId,
        title: `审查 ${baseName(folder)} 的未提交变更`,
        goal: [
          `请审查工作区 ${folder} 中尚未提交的变更（git status / git diff HEAD）。`,
          '',
          '要求：',
          '1. 先列出变更文件清单，再逐个看 diff；',
          '2. 指出真实缺陷：逻辑错误、边界条件、安全风险、破坏兼容性的改动；',
          '3. 区分「必须修」和「建议」，每条给出文件与行号；',
          '4. 没有问题的部分不要凑数，最后给一句总体结论。',
        ].join('\n'),
        model: null,
      })
      await startTask(task.id)
    } catch (error) {
      setNotice({ folder, text: error instanceof Error ? error.message : String(error), error: true })
    } finally {
      setReviewing(false)
    }
  }

  return (
    <div className={`panel-body git-pane ${active ? '' : 'panel-hidden'}`}>
      <div className="git-toolbar">
        <span className="git-toolbar-title">Git</span>
        <button
          className="git-review-btn"
          title="让 Agent 审查未提交的变更"
          disabled={reviewing || folders.length === 0}
          onClick={() => void startReview()}
        >
          <ReviewIcon />
          {reviewing ? '创建中…' : '审查'}
        </button>
      </div>
      <div
        className={`git-split ${resizingDetail ? 'resizing' : ''}`}
        ref={splitRef}
        style={{ ['--git-detail-width' as string]: `${shownDetail ?? 0}px` }}
      >
      <div className="git-scroll">
        {folders.map((folder) => {
          const state = states[folder]
          const status = state?.status
          const isCollapsed = collapsed[folder] === true
          const dirty = status ? status.changed + status.untracked : 0
          return (
            <section className="git-ws" key={folder}>
              <button
                className="git-ws-head"
                title={folder}
                onClick={() => setCollapsed((prev) => ({ ...prev, [folder]: !isCollapsed }))}
              >
                <span className={`git-caret ${isCollapsed ? '' : 'open'}`}><Icon name="chevron-right" size={14} /></span>
                <span className="git-ws-name">{baseName(folder)}</span>
                {status?.repo && (
                  <span
                    className={`git-diff git-diff-btn ${detail?.kind === 'changes' && detail.folder === folder ? 'on' : ''}`}
                    role="button"
                    title="查看未提交的变更"
                    onClick={(event) => {
                      event.stopPropagation()
                      toggleDetail({ kind: 'changes', folder })
                    }}
                  >
                    <span className="add">+{fmtCount(status.additions)}</span>
                    <span className="del">−{fmtCount(status.deletions)}</span>
                  </span>
                )}
              </button>

              {!isCollapsed && (
                <div className="git-ws-body">
                  {!state ? (
                    <div className="git-hint">正在读取…</div>
                  ) : !status?.repo ? (
                    <div className="git-hint">{status?.error ?? '不是 Git 仓库'}</div>
                  ) : (
                    <>
                      <button
                        className={`git-row git-row-btn ${detail?.kind === 'commits' && detail.folder === folder ? 'on' : ''}`}
                        title="查看提交记录"
                        onClick={() => toggleDetail({ kind: 'commits', folder })}
                      >
                        <span className="git-row-ico"><Icon name="clock" size={15} /></span>
                        <span className="git-row-label">
                          本地{state?.branchFilter?.length
                            ? ` · ${state.branchFilter.length === 1 ? state.branchFilter[0] : `${state.branchFilter.length} 个分支`}`
                            : ''}
                        </span>
                        <span className="git-row-meta">
                          {status.ahead > 0 && <span className="add"><Icon name="arrow-up" size={12} />{status.ahead}</span>}
                          {status.behind > 0 && <span className="del"><Icon name="arrow-down" size={12} />{status.behind}</span>}
                          {status.ahead === 0 && status.behind === 0 && (
                            <span className="dim">{status.noUpstream ? '未关联远程' : '已同步'}</span>
                          )}
                        </span>
                      </button>

                      <div className="git-branch-wrap">
                        <button
                          className="git-row git-row-btn"
                          title="切换分支"
                          onClick={() => setBranchMenu(branchMenu === folder ? null : folder)}
                        >
                          <span className="git-row-ico"><Icon name="branch" size={15} /></span>
                          <span className="git-row-label">{status.branch ?? '游离 HEAD'}</span>
                          <span className="git-row-meta dim"><Icon name="chevron-down" size={14} /></span>
                        </button>
                        {branchMenu === folder && (
                          <BranchPicker
                            folder={folder}
                            current={status.branch}
                            onClose={() => setBranchMenu(null)}
                            onPick={(branch) => {
                              setBranchMenu(null)
                              void act(folder, `已切换到 ${branch}`, () => invoke(CMD.gitCheckout, folder, branch))
                            }}
                            onCreate={(branch) => {
                              setBranchMenu(null)
                              void act(folder, `已新建并切换到 ${branch}`, () =>
                                invoke(CMD.gitCreateBranch, folder, branch),
                              )
                            }}
                          />
                        )}
                      </div>

                      <button
                        className="git-row git-row-btn"
                        onClick={() => setCommitFor(folder)}
                        disabled={busy === folder}
                      >
                        <span className="git-row-ico"><Icon name="arrow-up" size={15} /></span>
                        <span className="git-row-label">提交或推送</span>
                        {dirty > 0 && <span className="git-row-meta add">+{fmtCount(status.additions)} −{fmtCount(status.deletions)}</span>}
                      </button>

                      {notice?.folder === folder && (
                        <div className={`git-notice ${notice.error ? 'err' : ''}`}>{notice.text}</div>
                      )}
                    </>
                  )}
                </div>
              )}
            </section>
          )
        })}
      </div>

      {detail && shownDetail !== null && (
        <>
          <GitDetailResizer
            onDrag={(deltaX) => setDetailWidth((prev) => Math.max(GIT_DETAIL_MIN, Math.min(detailMax, (prev ?? shownDetail) - deltaX)))}
            onDragging={setResizingDetail}
          />
          <GitDetailPane
            detail={detail}
            commits={states[detail.folder]?.commits ?? []}
            refs={states[detail.folder]?.refs ?? []}
            branchFilter={states[detail.folder]?.branchFilter ?? null}
            status={states[detail.folder]?.status ?? null}
            error={states[detail.folder]?.error}
            onFilter={(branches) => setFilter(detail.folder, branches)}
            onClose={() => setDetail(null)}
            onOpen={(next) => setDetail(next)}
          />
        </>
      )}
      </div>

      {commitFor && (
        <CommitDialog
          folder={commitFor}
          status={states[commitFor]?.status ?? null}
          onClose={() => setCommitFor(null)}
          onDone={(text, error) => {
            setNotice({ folder: commitFor, text, error })
            void load(commitFor)
          }}
        />
      )}
    </div>
  )
}

function BranchPicker(props: {
  folder: string
  current: string | null
  onClose: () => void
  onPick: (branch: string) => void
  onCreate: (branch: string) => void
}): React.JSX.Element {
  const [branches, setBranches] = useState<GitBranch[] | null>(null)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [draft, setDraft] = useState('')

  useEffect(() => {
    void invoke<{ ok: boolean; branches: GitBranch[] }>(CMD.gitBranches, props.folder)
      .then((result) => setBranches(result.ok ? result.branches : []))
      .catch(() => setBranches([]))
  }, [props.folder])

  const filtered = (branches ?? []).filter((entry) =>
    entry.name.toLowerCase().includes(query.trim().toLowerCase()),
  )

  return (
    <>
      <div className="account-backdrop" onClick={props.onClose} />
      <div className="git-branch-menu">
        <div className="git-branch-search">
          <span><Icon name="search" size={15} /></span>
          <input
            autoFocus
            value={query}
            placeholder="搜索分支"
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="git-branch-label">本地分支</div>
        <div className="git-branch-list">
          {branches === null ? (
            <div className="git-hint">正在读取…</div>
          ) : filtered.length === 0 ? (
            <div className="git-hint">没有匹配的分支</div>
          ) : (
            filtered.map((entry) => (
              <button
                key={entry.name}
                className="git-branch-item"
                onClick={() => {
                  if (entry.current) props.onClose()
                  else props.onPick(entry.name)
                }}
              >
                <span className="git-row-ico"><Icon name="branch" size={15} /></span>
                <span className="git-branch-name">{entry.name}</span>
                {entry.current && <span className="tick"><Icon name="check" size={15} /></span>}
              </button>
            ))
          )}
        </div>
        <div className="git-branch-sep" />
        {creating ? (
          <div className="git-branch-create">
            <input
              autoFocus
              value={draft}
              placeholder="新分支名称"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && draft.trim()) props.onCreate(draft.trim())
                if (event.key === 'Escape') setCreating(false)
              }}
            />
            <button className="primary" disabled={!draft.trim()} onClick={() => props.onCreate(draft.trim())}>
              创建
            </button>
          </div>
        ) : (
          <button className="git-branch-item" onClick={() => setCreating(true)}>
            <span className="git-row-ico"><Icon name="plus" size={15} /></span>
            <span className="git-branch-name">新建分支</span>
          </button>
        )}
      </div>
    </>
  )
}

function CommitDialog(props: {
  folder: string
  status: GitStatus | null
  onClose: () => void
  onDone: (text: string, error: boolean) => void
}): React.JSX.Element {
  const [message, setMessage] = useState('')
  const [includeUnstaged, setIncludeUnstaged] = useState(true)
  const [busy, setBusy] = useState<'commit' | 'push' | 'both' | null>(null)
  const [generating, setGenerating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const status = props.status
  const dirty = status ? status.changed + status.untracked : 0
  const ahead = status?.ahead ?? 0
  const blocked = busy !== null || generating

  const generate = async (): Promise<void> => {
    setGenerating(true)
    setError(null)
    try {
      const result = await invoke<{ ok: boolean; message?: string; error?: string }>(
        CMD.gitGenerateCommitMessage,
        props.folder,
        includeUnstaged,
      )
      if (!result.ok || !result.message) {
        setError(result.error ?? '生成提交说明失败')
        return
      }
      setMessage(result.message)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setGenerating(false)
    }
  }

  const run = async (mode: 'commit' | 'push' | 'both'): Promise<void> => {
    setBusy(mode)
    setError(null)
    try {
      if (mode !== 'push') {
        // 留空时主进程会依据当前改动让 AI 生成说明。
        const result = await invoke<{ ok: boolean; error?: string; message?: string }>(
          CMD.gitCommit,
          props.folder,
          message,
          includeUnstaged,
        )
        if (!result.ok) {
          setError(result.error ?? '提交失败')
          return
        }
        if (result.message) setMessage(result.message)
      }
      if (mode !== 'commit') {
        const result = await invoke<{ ok: boolean; error?: string }>(CMD.gitPush, props.folder)
        if (!result.ok) {
          setError(result.error ?? '推送失败')
          props.onDone(mode === 'both' ? '已提交，推送失败' : '推送失败', true)
          return
        }
      }
      props.onDone(mode === 'push' ? '已推送' : mode === 'both' ? '已提交并推送' : '已提交', false)
      props.onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="overlay" onClick={props.onClose}>
      <div className="sheet git-commit-sheet" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <h3>提交或推送</h3>
          <button className="ghost small" onClick={props.onClose}><Icon name="close" size={16} /></button>
        </div>
        <p className="dim small git-commit-sub">提交 {baseName(props.folder)} 中的变更。</p>
        <div className="git-commit-branch">
          <span className="git-row-ico"><Icon name="branch" size={15} /></span>
          <span>{status?.branch ?? '游离 HEAD'}</span>
        </div>
        <textarea
          className="git-commit-msg"
          value={message}
          placeholder="输入提交说明（留空则由 AI 生成）…"
          onChange={(event) => setMessage(event.target.value)}
        />
        <div className="git-commit-tools">
          <button
            className="ghost small"
            disabled={blocked || dirty === 0}
            title="根据当前改动让 AI 生成提交说明"
            onClick={() => void generate()}
          >
            <Icon name="bolt" size={14} />
            <span>{generating ? '生成中…' : 'AI 生成'}</span>
          </button>
          {!message.trim() && dirty > 0 && (
            <span className="dim small">留空直接提交，将由 AI 自动生成说明</span>
          )}
        </div>
        <label className="git-commit-include">
          <input
            type="checkbox"
            checked={includeUnstaged}
            onChange={(event) => setIncludeUnstaged(event.target.checked)}
          />
          <span>包含未暂存变更</span>
          <span className="git-diff">
            <span className="add">+{fmtCount(status?.additions ?? 0)}</span>
            <span className="del">−{fmtCount(status?.deletions ?? 0)}</span>
          </span>
        </label>
        {error && <div className="field-error">{error}</div>}
        <div className="sheet-actions">
          <button
            className="ghost"
            disabled={blocked || ahead === 0}
            title={ahead === 0 ? '没有待推送的提交' : undefined}
            onClick={() => void run('push')}
          >
            {busy === 'push' ? '推送中…' : '推送'}
          </button>
          <button
            className="outline"
            disabled={blocked || dirty === 0}
            onClick={() => void run('both')}
          >
            {busy === 'both' ? '处理中…' : '提交并推送'}
          </button>
          <button
            className="primary"
            disabled={blocked || dirty === 0}
            onClick={() => void run('commit')}
          >
            {busy === 'commit' ? '提交中…' : '提交'}
          </button>
        </div>
      </div>
    </div>
  )
}

function TerminalView({ cwd, active }: { cwd: string | null; active: boolean }): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const idRef = useRef<string | null>(null)

  const fitTerm = (): void => {
    const term = termRef.current
    const fit = fitRef.current
    const el = host.current
    if (!term || !fit || !el || el.offsetWidth === 0 || el.offsetHeight === 0) return
    try {
      fit.fit()
      if (idRef.current) void invoke(CMD.terminalResize, idRef.current, term.cols, term.rows)
    } catch {
      /* pty may already be gone */
    }
  }

  useEffect(() => {
    if (!host.current) return
    const term = new Terminal({
      fontSize: 12.5,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      theme: { background: '#ffffff', foreground: '#1d1d1f', cursor: '#356a43' },
      cursorBlink: true,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host.current)
    termRef.current = term
    fitRef.current = fit

    let disposed = false
    void (async () => {
      const id = await invoke<string>(CMD.terminalOpen, cwd ?? undefined)
      if (disposed) {
        void invoke(CMD.terminalClose, id)
        return
      }
      idRef.current = id
      const buffer = await invoke<string>(CMD.terminalBuffer, id)
      if (buffer) term.write(buffer)
      fitTerm()
      term.onData((data) => void invoke(CMD.terminalWrite, id, data))
    })()

    const unsubscribe = window.api.onTerminal((payload) => {
      const p = payload as { id: string; data: string; exited?: boolean }
      if (p.id !== idRef.current) return
      if (p.data) term.write(p.data)
      if (p.exited) term.write('\r\n[进程已退出]\r\n')
    })

    // Reflow to the pane's own width so dragging the panel resize works.
    const observer = new ResizeObserver(() => fitTerm())
    if (host.current) observer.observe(host.current)

    return () => {
      disposed = true
      unsubscribe()
      observer.disconnect()
      if (idRef.current) void invoke(CMD.terminalClose, idRef.current)
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd])

  useEffect(() => {
    if (active) requestAnimationFrame(fitTerm)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  return (
    <div className={`panel-body ${active ? '' : 'panel-hidden'}`}>
      <div className="terminal-host" ref={host} />
    </div>
  )
}