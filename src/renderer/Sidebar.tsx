import type { AuthProfile, Task, Workspace } from '../shared/types.ts'
import { foldersOf } from '../shared/types.ts'
import { useEffect, useRef, useState } from 'react'
import { DEFAULT_NAV_PREFS, normalizeNavPrefs, type NavItemId, type NavPrefs } from '../shared/navPrefs.ts'
import { recentPreviewCount } from '../shared/recentPreview.ts'
import { orderRecentTasks, orderWorkspaces } from '../shared/railOrder.ts'
import { relativeTime } from './format.ts'
import { WorkspaceIcon, workspaceColor } from './workspaceStyle.tsx'
import { AccountMenu } from './AccountMenu.tsx'
import { BrandMark } from './BrandMark.tsx'
import { NavMenuPanel, type NavItemMeta } from './NavMenuPanel.tsx'
import { SessionMenu } from './SessionMenu.tsx'
import { WorkspaceMenu } from './WorkspaceMenu.tsx'
import { Icon } from './Icons.tsx'
import { batchSessions, CMD, invoke } from './store.ts'
import type { MenuAnchor } from './menuPlacement.ts'

interface Props {
  workspaces: Workspace[]
  /** Tasks after the search/filter pass, for rendering. */
  tasks: Task[]
  /** Unfiltered tasks, so workspace counts do not jump while searching. */
  allTasks: Task[]
  selectedTaskId: string | null
  onSelect: (taskId: string) => void
  onNewTask: () => void
  onNewTaskInWorkspace: (workspace: Workspace) => void
  onAddWorkspace: () => void
  onEditWorkspace: (workspace: Workspace) => void
  onDeleteWorkspace: (workspace: Workspace) => void
  onArchiveWorkspace: (workspace: Workspace) => void
  onOpenSettings: () => void
  onOpenStub: (label: string) => void
  onOpenPlugins: () => void
  onOpenScheduled: () => void
  /** Unread finished-run count; rendered as a badge on the rail entry. */
  scheduleUnread: number
  onRenameTask: (task: Task) => void
  onDeleteTask: (task: Task) => void
  auth: AuthProfile | null
  onLogin: () => void
  onLogout: () => void
}

const COLLAPSED_KEY = 'oh.wsCollapsed'
const NAV_OPEN_KEY = 'oh.navOpen'
const NAV_PREFS_KEY = 'oh.navPrefs'

/** Primary rail entries. `onClick` is wired below so order stays data-driven. */
const NAV_ITEMS: ReadonlyArray<NavItemMeta> = [
  { id: 'new-task', icon: 'plus', label: '新建任务' },
  { id: 'ohchat', icon: 'chat', label: 'OhChat' },
  { id: 'assistant', icon: 'assistant', label: '助理' },
  { id: 'skills', icon: 'tools', label: '技能 · 工具' },
  { id: 'plugins', icon: 'plugins', label: '插件' },
  { id: 'scheduled', icon: 'clock', label: '定时任务' },
  { id: 'library', icon: 'library', label: '知识库' },
]

/**
 * WorkStation-style rail. Sessions live under their workspace (fold by clicking
 * the workspace row); sessions created without a workspace stay in 最近.
 */
export function Sidebar(props: Props): React.JSX.Element {
  const { tasks, allTasks, selectedTaskId } = props
  const [menuOpen, setMenuOpen] = useState(false)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(COLLAPSED_KEY)
      return new Set(raw ? (JSON.parse(raw) as string[]) : [])
    } catch {
      return new Set()
    }
  })
  const [navOpen, setNavOpen] = useState<boolean>(() => localStorage.getItem(NAV_OPEN_KEY) !== '0')
  const [navPrefs, setNavPrefs] = useState<NavPrefs>(() => {
    try {
      return normalizeNavPrefs(JSON.parse(localStorage.getItem(NAV_PREFS_KEY) ?? 'null'))
    } catch {
      return DEFAULT_NAV_PREFS
    }
  })
  const [navMenu, setNavMenu] = useState<{ right: number; bottom: number } | null>(null)
  const [taskMenu, setTaskMenu] = useState<{ task: Task; anchor: MenuAnchor; bulkAllowed: boolean } | null>(null)
  const [wsMenu, setWsMenu] = useState<{ workspace: Workspace; anchor: MenuAnchor } | null>(null)
  // Batch mode is scoped to 最近 (non-workspace sessions); workspace sessions are
  // never selectable here, so they cannot be bulk-archived or bulk-deleted.
  const [bulkMode, setBulkMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [recentExpanded, setRecentExpanded] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkError, setBulkError] = useState<string | null>(null)
  // A delete needs an explicit confirmation because it is irreversible.
  const [confirmDelete, setConfirmDelete] = useState(false)
  const displayName = props.auth ? props.auth.name || props.auth.apiKeyName || '已登录用户' : '未登录'
  // Archived workspaces leave the rail along with their sessions; pinned rows
  // float to the top of their section (see railOrder).
  const workspaces = orderWorkspaces(props.workspaces.filter((workspace) => !workspace.archivedAt))
  const ungrouped = orderRecentTasks(tasks.filter((task) => !task.workspaceId))

  // The menu owns vertical placement (down, or up when short on room); the rail
  // only hands it the trigger's rect so it can measure itself.
  const anchorOf = (rect: DOMRect): MenuAnchor => ({
    top: rect.top,
    bottom: rect.bottom,
    right: rect.right,
  })

  const openTaskMenu = (task: Task, rect: DOMRect, bulkAllowed: boolean): void => {
    setWsMenu(null)
    setTaskMenu({ task, anchor: anchorOf(rect), bulkAllowed })
  }

  const openWsMenu = (workspace: Workspace, rect: DOMRect): void => {
    setTaskMenu(null)
    setWsMenu({ workspace, anchor: anchorOf(rect) })
  }

  useEffect(() => {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]))
  }, [collapsed])

  useEffect(() => {
    localStorage.setItem(NAV_OPEN_KEY, navOpen ? '1' : '0')
  }, [navOpen])

  useEffect(() => {
    localStorage.setItem(NAV_PREFS_KEY, JSON.stringify(navPrefs))
  }, [navPrefs])

  // Selecting a session must reveal it, but only on selection changes: a task
  // status update must not re-open a workspace the user just folded.
  const lastSelected = useRef<string | null>(null)
  useEffect(() => {
    if (selectedTaskId === lastSelected.current) return
    lastSelected.current = selectedTaskId
    const workspaceId = allTasks.find((task) => task.id === selectedTaskId)?.workspaceId
    if (!workspaceId) return
    setCollapsed((prev) => {
      if (!prev.has(workspaceId)) return prev
      const next = new Set(prev)
      next.delete(workspaceId)
      return next
    })
  }, [selectedTaskId, allTasks])

  const toggle = (workspaceId: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(workspaceId)) next.delete(workspaceId)
      else next.add(workspaceId)
      return next
    })
  }

  // 最近 folds past the preview count (see recentPreview): 0–6 all show, 7+ show
  // five plus a 查看更多 toggle for the rest.
  const previewCount = recentPreviewCount(ungrouped.length)
  const recentVisible = recentExpanded ? ungrouped : ungrouped.slice(0, previewCount)
  const recentHiddenCount = ungrouped.length - previewCount

  // Selecting a session folded behind 查看更多 should reveal it, or the rail
  // would look like nothing happened; only on selection changes, as above.
  const lastRecentSelected = useRef<string | null>(null)
  useEffect(() => {
    if (selectedTaskId === lastRecentSelected.current) return
    lastRecentSelected.current = selectedTaskId
    if (!selectedTaskId) return
    const index = ungrouped.findIndex((task) => task.id === selectedTaskId)
    if (index >= previewCount && !recentExpanded) setRecentExpanded(true)
  }, [selectedTaskId, ungrouped, previewCount, recentExpanded])

  // Only 最近 rows are selectable; prune ids that left the list so a bulk action
  // never touches a workspace session or a now-archived one.
  const ungroupedIds = new Set(ungrouped.map((task) => task.id))
  useEffect(() => {
    setSelectedIds((prev) => {
      const next = new Set([...prev].filter((id) => ungroupedIds.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [ungrouped.map((task) => task.id).join(',')])

  const exitBulk = (): void => {
    setBulkMode(false)
    setSelectedIds(new Set())
    setConfirmDelete(false)
    setBulkError(null)
  }

  const toggleSelected = (taskId: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(taskId)) next.delete(taskId)
      else next.add(taskId)
      return next
    })
  }

  const runBulk = async (action: 'archive' | 'delete'): Promise<void> => {
    setBulkBusy(true)
    setBulkError(null)
    try {
      const { done, errors } = await batchSessions([...selectedIds], action)
      if (errors.length > 0) {
        setBulkError(`${errors.length} 个会话${action === 'archive' ? '归档' : '删除'}失败：${errors[0]}`)
      }
      if (done > 0 && errors.length === 0) exitBulk()
      else setSelectedIds(new Set())
    } finally {
      setBulkBusy(false)
      setConfirmDelete(false)
    }
  }

  const navAction = (id: NavItemId): (() => void) => {
    switch (id) {
      case 'new-task':
        return props.onNewTask
      case 'ohchat':
        return () => {
          void invoke(CMD.ohchatOpen).catch(() => undefined)
        }
      case 'plugins':
        return props.onOpenPlugins
      case 'assistant':
        return () => props.onOpenStub('助理')
      case 'skills':
        return () => props.onOpenStub('技能 · 工具')
      case 'scheduled':
        return props.onOpenScheduled
      case 'library':
        return () => props.onOpenStub('知识库')
    }
  }

  const openNavMenu = (rect: DOMRect): void => {
    setNavMenu({ right: rect.right, bottom: rect.bottom })
  }

  const visibleNav = navPrefs.order
    .filter((id) => !navPrefs.hidden.includes(id))
    .map((id) => NAV_ITEMS.find((item) => item.id === id))
    .filter((item): item is NavItemMeta => Boolean(item))

  return (
    <>
      <div className="sidebar-brand">
        <BrandMark className="logo" size={26} />
        <span className="name">WorkStation</span>
        <span className="ver">0.1.0</span>
      </div>

      <div className="sidebar-search">
        <input placeholder="搜索任务…" disabled title="功能开发中" />
      </div>

      <div className="sidebar-body">
        <div className="nav-group-head">
          <button
            className="nav-group-toggle"
            title={navOpen ? '收起菜单' : '展开菜单'}
            onClick={() => setNavOpen((open) => !open)}
          >
            <span className={`ws-chevron ${navOpen ? 'open' : ''}`}>
              <Icon name="chevron-right" size={14} />
            </span>
            <span>菜单</span>
          </button>
          <button
            className="nav-settings-trigger"
            title="菜单设置"
            aria-haspopup="dialog"
            onClick={(event) => openNavMenu((event.currentTarget as HTMLElement).getBoundingClientRect())}
          >
            <Icon name="more" size={18} />
          </button>
        </div>
        {navOpen && (
          <>
            {visibleNav.map((item) => (
              <button key={item.id} className="nav-item" onClick={navAction(item.id)}>
                <span className="ico"><Icon name={item.icon} size={17} /></span>
                <span>{item.label}</span>
                {item.id === 'assistant' && <span className="beta">BETA</span>}
                {item.id === 'scheduled' && props.scheduleUnread > 0 && (
                  <span className="nav-badge">{props.scheduleUnread > 99 ? '99+' : props.scheduleUnread}</span>
                )}
              </button>
            ))}
          </>
        )}

        {!navPrefs.hideRecent && ungrouped.length > 0 && (
          <>
            <div className="section-label">最近</div>
            {recentVisible.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                active={task.id === selectedTaskId}
                onSelect={props.onSelect}
                onMenu={(rect) => openTaskMenu(task, rect, true)}
                bulkMode={bulkMode}
                checked={selectedIds.has(task.id)}
                onToggle={toggleSelected}
              />
            ))}
            {recentHiddenCount > 0 && (
              <button
                className="recent-more"
                onClick={() => setRecentExpanded((open) => !open)}
              >
                {recentExpanded ? '收起' : `查看更多 (${recentHiddenCount})`}
                <Icon name={recentExpanded ? 'chevron-up' : 'chevron-down'} size={14} />
              </button>
            )}
          </>
        )}

        {!navPrefs.hideWorkspaces && (
          <>
            <div className="section-label">工作区</div>
            {workspaces.map((workspace) => {
              const sessions = orderRecentTasks(
                tasks.filter((task) => task.workspaceId === workspace.id),
              )
              const open = !collapsed.has(workspace.id)
              return (
                <div key={workspace.id} className="ws-group">
                  <div className={`ws-group-head ${workspace.pinnedAt ? 'pinned' : ''}`}>
                    <button
                      className="nav-item ws-group-row"
                      title={foldersOf(workspace).join('\n')}
                      onClick={() => toggle(workspace.id)}
                    >
                      <span className={`ws-chevron ${open ? 'open' : ''}`}>
                        <Icon name="chevron-right" size={14} />
                      </span>
                      <span className="ws-icon">
                        <WorkspaceIcon icon={workspace.icon} color={workspaceColor(workspace)} open={open} />
                      </span>
                      <span className="task-title">{workspace.name}</span>
                    </button>
                    <button
                      className="ws-edit"
                      title="工作区操作"
                      onClick={(event) => {
                        event.stopPropagation()
                        openWsMenu(workspace, (event.currentTarget as HTMLElement).getBoundingClientRect())
                      }}
                    >
                      <Icon name="more" size={18} />
                    </button>
                  </div>
                  {open &&
                    sessions.map((task) => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        active={task.id === selectedTaskId}
                        onSelect={props.onSelect}
                        onMenu={(rect) => openTaskMenu(task, rect, false)}
                        nested
                      />
                    ))}
                </div>
              )
            })}
            <button className="nav-item" onClick={props.onAddWorkspace}>
              <span className="ico"><Icon name="plus" size={17} /></span>
              <span className="dim">新建工作区</span>
            </button>
          </>
        )}
      </div>

      {!bulkMode && (
        <div className="sidebar-foot">
          <button className="foot-user" onClick={() => setMenuOpen((open) => !open)} title="点击查看账号">
            <span className="avatar">{displayName.slice(0, 1)}</span>
            <span className="avatar-name">{displayName}</span>
            <span className={`foot-chevron ${menuOpen ? 'up' : ''}`}>
              <Icon name="chevron-up" size={16} />
            </span>
          </button>

          {menuOpen && (
            <>
              <div className="account-backdrop" onClick={() => setMenuOpen(false)} />
              <AccountMenu
                profile={props.auth}
                onOpenSettings={() => { setMenuOpen(false); props.onOpenSettings() }}
                onLogin={() => { setMenuOpen(false); props.onLogin() }}
                onLogout={() => { setMenuOpen(false); props.onLogout() }}
              />
            </>
          )}
        </div>
      )}

      {taskMenu && (
        <SessionMenu
          task={taskMenu.task}
          anchor={taskMenu.anchor}
          onClose={() => setTaskMenu(null)}
          onRename={props.onRenameTask}
          onDelete={props.onDeleteTask}
          onBulkSelect={taskMenu.bulkAllowed
            ? () => {
                setTaskMenu(null)
                setBulkMode(true)
                setBulkError(null)
                setSelectedIds(new Set([taskMenu.task.id]))
              }
            : undefined}
        />
      )}

      {wsMenu && (
        <WorkspaceMenu
          workspace={wsMenu.workspace}
          anchor={wsMenu.anchor}
          onClose={() => setWsMenu(null)}
          onNewSession={props.onNewTaskInWorkspace}
          onEdit={props.onEditWorkspace}
          onDelete={props.onDeleteWorkspace}
          onArchive={props.onArchiveWorkspace}
        />
      )}

      {navMenu && (
        <NavMenuPanel
          anchor={navMenu}
          prefs={navPrefs}
          items={NAV_ITEMS}
          onChange={setNavPrefs}
          onReset={() => setNavPrefs(DEFAULT_NAV_PREFS)}
          onClose={() => setNavMenu(null)}
        />
      )}

      {bulkMode && (
        <div className="bulk-bar">
          <div className="bulk-bar-main">
            <button
              className={`bulk-check-all ${selectedIds.size === ungrouped.length ? 'on' : ''}`}
              title={selectedIds.size === ungrouped.length ? '取消全选' : '全选'}
              disabled={ungrouped.length === 0 || bulkBusy}
              onClick={() =>
                setSelectedIds(
                  selectedIds.size === ungrouped.length
                    ? new Set()
                    : new Set(ungrouped.map((task) => task.id)),
                )
              }
            >
              <Icon name={selectedIds.size === ungrouped.length ? 'minus' : 'check'} size={14} />
            </button>
            <span className="bulk-count">全选 {selectedIds.size ? `(${selectedIds.size})` : ''}</span>
            <span style={{ flex: 1 }} />
            <button className="ghost small bulk-exit" title="退出批量" onClick={exitBulk}>
              <Icon name="close" size={16} />
            </button>
          </div>
          {bulkError && <div className="field-error bulk-error">{bulkError}</div>}
          <div className="bulk-actions">
            <button
              className="outline bulk-delete"
              disabled={selectedIds.size === 0 || bulkBusy}
              onClick={() => setConfirmDelete(true)}
            >
              <Icon name="trash" size={15} /> 永久删除
            </button>
            <button
              className="outline"
              disabled={selectedIds.size === 0 || bulkBusy}
              onClick={() => void runBulk('archive')}
            >
              <Icon name="archive" size={15} /> 归档
            </button>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div className="overlay" onClick={() => setConfirmDelete(false)}>
          <div className="sheet narrow" onClick={(event) => event.stopPropagation()}>
            <div className="sheet-head">
              <h3>永久删除 {selectedIds.size} 个会话？</h3>
            </div>
            <p className="dim small">此操作会从本机永久删除选中的会话，之后不能恢复，请谨慎操作</p>
            {bulkError && <div className="field-error">{bulkError}</div>}
            <div className="sheet-actions">
              <button className="outline" disabled={bulkBusy} onClick={() => setConfirmDelete(false)}>取消</button>
              <button className="danger" disabled={bulkBusy} onClick={() => void runBulk('delete')}>
                {bulkBusy ? '删除中…' : '删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function TaskRow(props: {
  task: Task
  active: boolean
  nested?: boolean
  onSelect: (taskId: string) => void
  onMenu: (rect: DOMRect) => void
  /** In bulk mode the row becomes a toggle instead of opening the session. */
  bulkMode?: boolean
  checked?: boolean
  onToggle?: (taskId: string) => void
}): React.JSX.Element {
  const { task } = props
  if (props.bulkMode) {
    return (
      <button
        className={`task-item bulk-row ${props.checked ? 'checked' : ''} ${task.pinnedAt ? 'pinned' : ''}`}
        role="checkbox"
        aria-checked={Boolean(props.checked)}
        onClick={() => props.onToggle?.(task.id)}
      >
        <span className={`bulk-box ${props.checked ? 'on' : ''}`}>
          {props.checked && <Icon name="check" size={13} />}
        </span>
        <span className="task-row">
          <span className="task-title">{task.title}</span>
          <span className="task-time">{relativeTime(task.updatedAt)}</span>
        </span>
      </button>
    )
  }
  return (
    <div className={`task-item ${props.active ? 'active' : ''} ${props.nested ? 'nested' : ''} ${task.pinnedAt ? 'pinned' : ''}`}>
      <button className="task-main" onClick={() => props.onSelect(task.id)}>
        <span className="task-row">
          {task.unread && <span className="task-unread-dot" title="有新消息" aria-label="未读" />}
          <span className="task-title">{task.title}</span>
          <span className="task-time">{relativeTime(task.updatedAt)}</span>
          <TaskStatusMark task={task} />
        </span>
      </button>
      <button
        className="task-more"
        title="会话操作"
        onClick={(event) => {
          event.stopPropagation()
          props.onMenu((event.currentTarget as HTMLElement).getBoundingClientRect())
        }}
      >
        <Icon name="more" size={18} />
      </button>
    </div>
  )
}

/**
 * Trailing status mark on a session row: a spinning ring while the task runs,
 * a red 失败 bubble when a turn failed (needs_you with lastError), a dot once
 * it is done. Approval waits and gates stay unmarked.
 */
function TaskStatusMark({ task }: { task: Task }): React.JSX.Element | null {
  if (task.status === 'running' || task.status === 'queued') {
    return <span className="task-spinner" title="正在执行" aria-label="正在执行" />
  }
  if (task.status === 'needs_you' && task.lastError) {
    return (
      <span className="task-failed" title={task.lastError} aria-label="执行失败">
        失败
      </span>
    )
  }
  if (task.status === 'review') {
    return <span className="task-done" title="已完成" aria-label="已完成" />
  }
  return null
}