import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './themes.css'
import './tokens.css'
import type { ApprovalRecord, PromptAttachment, PromptCapability, Task, Workspace } from '../shared/types.ts'
import type { HandoffState } from '../main/services/HumanHandoff.ts'
import { foldersOf } from '../shared/types.ts'
import { lastUsedModel, lastUsedPermissionMode } from '../shared/recentModel.ts'
import {
  addWorkspace,
  archiveWorkspace,
  bootstrap,
  cancelTask,
  requestCompact,
  createTask,
  createPlan,
  createGoal,
  decideApproval,
  exportTrace,
  branchTask,
  initStore,
  invoke,
  logoutBackend,
  pickFiles,
  refreshSettings,
  resendTask,
  sendPrompt,
  selectTask,
  startTask,
  steerQueued,
  switchModel,
  setPermissionMode as setTaskPermissionMode,
  markTaskSeen,
  onScheduleOpen,
  updateQueue,
  updateWorkspace,
  useAppState,
  CMD,
  type PublicSettings,
} from './store.ts'
import { displayRows, pendingApprovals } from './format.ts'
import { chatScaleOf } from './fontScale.ts'
import { Sidebar } from './Sidebar.tsx'
import { LoginDialog } from './AccountMenu.tsx'
import { TimelineView, type UserEditTarget } from './TimelineView.tsx'
import { DetachHost } from './files/DetachHost.tsx'
import { OhChatHost } from './ohchat/OhChatHost.tsx'
import { Icon } from './Icons.tsx'
import { SettingsView } from './SettingsView.tsx'
import { newTaskModelChoices, modelChoicesErrorText, type ModelChoice } from './modelOptions.ts'
import { ModelSelect, decodeModelRef, valueOfModel } from './ModelSelect.tsx'
import { PermissionSelect } from './PermissionSelect.tsx'
import { AttachMenu } from './AttachMenu.tsx'
import { CapabilityChips, capabilityKeys } from './CapabilityChips.tsx'
import { CapabilitiesView } from './CapabilitiesView.tsx'
import { KnowledgeView } from './KnowledgeView.tsx'
import { reloadFavorites } from './favorites.ts'
import { PlanGateCard } from './PlanGateCard.tsx'
import {
  GoalGateCard,
  goalCardFingerprint,
  readGoalCardDismissals,
  saveGoalCardDismissals,
} from './GoalGateCard.tsx'
import { GitBranchBadge } from './GitBranchBadge.tsx'
import { StubView } from './StubView.tsx'
import { PluginsView } from './PluginsView.tsx'
import { ScheduledView } from './ScheduledView.tsx'
import { NewSessionView } from './NewSessionView.tsx'
import { QueueList } from './QueueList.tsx'
import { useTheme } from './useTheme.ts'
import { useModalOverlay } from './modalLayer.ts'
import { ContextMeter } from './ContextMeter.tsx'
import { ImageLightbox, ImageThumb } from './ImageAttachments.tsx'
import {
  basenameOf,
  filesFromTransfer,
  mergeAttachments,
  resolveFiles,
  type AttachmentInput,
} from './attachments.ts'
import { sweepStreams, useStream } from './streamStore.ts'
import { patchDraft, useComposerDraft, type ComposerDraft } from './composerDrafts.ts'
import {
  SIDEBAR_MIN,
  SIDEBAR_DEFAULT,
  SIDEBAR_COLLAPSE_AT,
  PANEL_MIN,
  PANEL_DEFAULT,
  resolveWidths,
} from '../shared/layout.ts'
import { TopActions, TrailActions, type FilterState } from './TopActions.tsx'
import { providerModelAcceptsImages } from '../shared/modelVision.ts'
import { WorkspaceDialog } from './WorkspaceDialog.tsx'
import { SidePanel } from './SidePanel.tsx'
import { DeleteSessionDialog, RenameSessionDialog } from './SessionMenu.tsx'
import { DeleteWorkspaceDialog } from './WorkspaceMenu.tsx'
import { WorkspaceIcon, workspaceColor } from './workspaceStyle.tsx'
import { CursorOverlayHost } from './CursorOverlayHost.tsx'

declare global {
  interface Window {
    api: {
      invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
      getPathForFile: (file: File) => string
      onTimeline: (handler: (payload: unknown) => void) => () => void
      onTimelineReset: (handler: (payload: unknown) => void) => () => void
      onTaskChanged: (handler: (payload: unknown) => void) => () => void
      onTaskDeleted: (handler: (payload: unknown) => void) => () => void
      onApproval: (handler: (payload: unknown) => void) => () => void
      onStream: (handler: (payload: unknown) => void) => () => void
      onTerminal: (handler: (payload: unknown) => void) => () => void
      onOpenLink: (handler: (payload: unknown) => void) => () => void
      onBrowser: (handler: (payload: unknown) => void) => () => void
      onAgentPane: (handler: (payload: unknown) => void) => () => void
      onHandoff: (handler: (payload: unknown) => void) => () => void
      onCommunityProgress: (handler: (payload: unknown) => void) => () => void
      onCommunityUpdated: (handler: (payload: unknown) => void) => () => void
      onPluginInstallProgress: (handler: (payload: unknown) => void) => () => void
      onScheduleChanged: (handler: (payload: unknown) => void) => () => void
      onScheduleRun: (handler: (payload: unknown) => void) => () => void
      onScheduleUnread: (handler: (payload: unknown) => void) => () => void
      onScheduleOpen: (handler: (payload: unknown) => void) => () => void
      onPlan: (handler: (payload: unknown) => void) => () => void
      onAuth: (handler: (payload: unknown) => void) => () => void
      onConfigSynced: (handler: (payload: unknown) => void) => () => void
      onFileWindow: (handler: (payload: unknown) => void) => () => void
      onFileDetached: (handler: (payload: unknown) => void) => () => void
      onFileReturn: (handler: (payload: unknown) => void) => () => void
      onFileChanged: (handler: (payload: unknown) => void) => () => void
      onUpdateProgress: (handler: (payload: unknown) => void) => () => void
      onOhChatRun: (handler: (payload: unknown) => void) => () => void
      onOhChatRunState: (handler: (payload: unknown) => void) => () => void
      onTheme: (handler: (payload: unknown) => void) => () => void
    }
    __ipcPong?: string
  }
}

function readWidth(key: string, fallback: number, min: number): number {
  const saved = Number(localStorage.getItem(key))
  return Number.isFinite(saved) && saved >= min ? saved : fallback
}

/** Drag handle between chat and the right panel; persists width locally. */
function PanelResizer(props: {
  width: number
  max: number
  onResize: (width: number) => void
  onDragging: (dragging: boolean) => void
}): React.JSX.Element {
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = props.width
    props.onDragging(true)
    const move = (e: PointerEvent): void => {
      const next = Math.max(PANEL_MIN, Math.min(props.max, startWidth - (e.clientX - startX)))
      props.onResize(next)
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
      className="panel-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整右侧面板宽度"
      onPointerDown={onPointerDown}
      onDoubleClick={() => props.onResize(Math.min(PANEL_DEFAULT, props.max))}
    />
  )
}

/** Drag handle on the rail's right edge. Crossing the collapse threshold while
 *  dragging folds the rail immediately, so the chat column takes the space. */
function SidebarResizer(props: {
  width: number
  max: number
  onResize: (width: number) => void
  /** Receives the width the drag began with so it survives the collapse. */
  onCollapse: (restoreWidth: number) => void
  onDragging: (dragging: boolean) => void
}): React.JSX.Element {
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = props.width
    props.onDragging(true)
    const move = (e: PointerEvent): void => {
      const next = startWidth + (e.clientX - startX)
      if (next < SIDEBAR_COLLAPSE_AT) {
        // Fold and keep the width the drag began with, so re-expanding restores
        // the rail instead of the tiny value it was being squeezed toward.
        finish()
        props.onCollapse(startWidth)
        return
      }
      props.onResize(Math.min(next, props.max))
    }
    const finish = (): void => {
      props.onDragging(false)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
    }
    const up = (): void => finish()
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  return (
    <div
      className="sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整侧边栏宽度"
      onPointerDown={onPointerDown}
      onDoubleClick={() => props.onResize(Math.min(SIDEBAR_DEFAULT, props.max))}
    />
  )
}

function App(): React.JSX.Element {
  const state = useAppState()
  const { theme, setTheme } = useTheme()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  // A delivered-file card asks the pane to open a file; the nonce lets a
  // second click on the same file still reach the pane.
  const [fileRequest, setFileRequest] = useState<{ path: string; nonce: number } | null>(null)
  // The detached window's file: the panel hides it while it is out, and the
  // window's own "移回" button asks for it back.
  const [detachedPath, setDetachedPath] = useState<string | null>(null)
  const openFileInPanel = (path: string): void => {
    setFileRequest((current) => ({ path, nonce: (current?.nonce ?? 0) + 1 }))
    setDrawerOpen(true)
  }
  const detachFile = (path: string): void => {
    void invoke(CMD.fileWindowOpen, path)
  }
  const [link, setLink] = useState<{ url: string; nonce: number } | null>(null)
  const [panelWidth, setPanelWidth] = useState<number>(() =>
    readWidth('oh.panelWidth', PANEL_DEFAULT, PANEL_MIN),
  )
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    readWidth('oh.sidebarWidth', SIDEBAR_DEFAULT, SIDEBAR_MIN),
  )
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const [resizingPanel, setResizingPanel] = useState(false)
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const modalOpen = useModalOverlay()

  useEffect(() => {
    localStorage.setItem('oh.panelWidth', String(panelWidth))
  }, [panelWidth])
  useEffect(() => {
    localStorage.setItem('oh.sidebarWidth', String(sidebarWidth))
  }, [sidebarWidth])
  useEffect(() => {
    const onResize = (): void => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // Saved widths are preferences, not promises: when the window shrinks the
  // displayed columns give way so the chat column never drops below MAIN_MIN
  // and nothing bleeds under the rail. Saved values are left untouched.
  const [stub, setStub] = useState<string | null>(null)
  const [pluginsOpen, setPluginsOpen] = useState(false)
  const [scheduledOpen, setScheduledOpen] = useState(false)
  const [newSession, setNewSession] = useState(false)
  const [newSessionPlanMode, setNewSessionPlanMode] = useState(false)
  const [newSessionGoalMode, setNewSessionGoalMode] = useState(false)
  const [newSessionGoalRounds, setNewSessionGoalRounds] = useState(3)
  // Workspace preselected on the new-session screen; derived from the session
  // the user came from, and overwritten when they create one inline.
  const [newSessionWorkspaceId, setNewSessionWorkspaceId] = useState<string | null>(null)
  const [choices, setChoices] = useState<ModelChoice[]>([])
  const [choicesError, setChoicesError] = useState<string | null>(null)
  const [wsDialog, setWsDialog] = useState(false)
  const [wsDialogFromNewSession, setWsDialogFromNewSession] = useState(false)
  const [editingWorkspace, setEditingWorkspace] = useState<Workspace | null>(null)
  const [loginOpen, setLoginOpen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<FilterState>({ status: 'all', time: 'all' })
  const [renaming, setRenaming] = useState<Task | null>(null)
  const [deleting, setDeleting] = useState<Task | null>(null)
  const [deletingWorkspace, setDeletingWorkspace] = useState<Workspace | null>(null)

  // Saved widths are preferences, not promises: the resolver caps the rendered
  // columns to the current window and leaves the saved values untouched, so a
  // wide window restores them. Chat keeps at least MAIN_MIN in every case.
  const { sidebar: shownSidebar, panel: shownPanel, panelMax, sidebarMax } = resolveWidths({
    viewport: viewportWidth,
    sidebarOpen,
    drawerOpen,
    sidebarWidth,
    panelWidth,
  })

  useEffect(() => {
    const dispose = initStore()
    void bootstrap()
    void invoke<string>(CMD.ping)
      .then((pong) => {
        window.__ipcPong = pong
      })
      .catch(() => undefined)
    const offLink = window.api.onOpenLink((payload) => {
      if (typeof payload === 'string') {
        setLink({ url: payload, nonce: Date.now() })
        setDrawerOpen(true)
      }
    })
    const offConfigSynced = window.api.onConfigSynced(() => {
      void reloadFavorites()
    })
    // A preview whose committed message never arrives (abandoned attempt) must
    // not linger under the composer forever.
    const sweep = setInterval(() => sweepStreams(), 5000)
    // A scheduled-run notification was clicked: jump into its session.
    const offScheduleOpen = onScheduleOpen((taskId) => {
      setStub(null)
      setPluginsOpen(false)
      setNewSession(false)
      setScheduledOpen(taskId === null)
      if (taskId) void selectTask(taskId)
    })
    // The detached window gained or lost a file (null = it closed), and it can
    // hand one back: the panel mirrors that so a document is never in two
    // places at once.
    const offDetached = window.api.onFileDetached((payload) => {
      const event = payload as { path?: string | null }
      setDetachedPath(event.path ?? null)
    })
    const offReturn = window.api.onFileReturn((payload) => {
      const event = payload as { path?: string }
      if (!event.path) return
      openFileInPanel(event.path)
    })
    // A renderer reload (dev HMR, Cmd+R) remounts this tree while the window
    // survives; native browser views from the previous session would linger
    // with stale bounds and no tab to own them.
    void invoke(CMD.browserClose)
    return () => {
      dispose()
      offLink()
      offConfigSynced()
      offScheduleOpen()
      offDetached()
      offReturn()
      clearInterval(sweep)
    }
  }, [])

  // The backend model catalog can change while we run; bootstrap bumps
  // modelsRevision when its startup refresh finds a different list.
  const loadChoices = async (): Promise<void> => {
    try {
      const next = await newTaskModelChoices()
      setChoices(next)
      setChoicesError(null)
    } catch (error) {
      setChoices([])
      setChoicesError(modelChoicesErrorText(error))
    }
  }

  useEffect(() => {
    void loadChoices()
  }, [state.modelsRevision])

  // 模型管理 saved prefs: re-read settings and re-query the filtered catalog.
  const refreshChoices = async (): Promise<void> => {
    await refreshSettings()
    await loadChoices()
  }

  const task = useMemo(
    () => state.tasks.find((entry) => entry.id === state.selectedTaskId) ?? null,
    [state.tasks, state.selectedTaskId],
  )
  // Archived sessions only appear under 设置 · 会话归档.
  const visibleTasks = useMemo(() => state.tasks.filter((entry) => !entry.archivedAt), [state.tasks])
  // Archived workspaces (and their sessions) drop out of the rail and pickers.
  const activeWorkspaces = useMemo(
    () => state.workspaces.filter((entry) => !entry.archivedAt),
    [state.workspaces],
  )
  const activeWorkspaceIds = useMemo(
    () => new Set(activeWorkspaces.map((entry) => entry.id)),
    [activeWorkspaces],
  )
  const railTasks = useMemo(
    () => visibleTasks.filter((entry) => !entry.workspaceId || activeWorkspaceIds.has(entry.workspaceId)),
    [visibleTasks, activeWorkspaceIds],
  )
  const timeline = state.selectedTaskId ? (state.timelines[state.selectedTaskId] ?? []) : []
  const rows = useMemo(() => displayRows(timeline), [timeline])
  const approvals = pendingApprovals(state.approvals, state.selectedTaskId)

  const openNewWorkspace = (): void => {
    setEditingWorkspace(null)
    setWsDialogFromNewSession(false)
    setWsDialog(true)
  }

  // Creating from the new-session composer adopts the new group right away.
  const openNewWorkspaceForSession = (): void => {
    setEditingWorkspace(null)
    setWsDialogFromNewSession(true)
    setWsDialog(true)
  }

  const openEditWorkspace = (workspace: Workspace): void => {
    setEditingWorkspace(workspace)
    setWsDialog(true)
  }

  const closeWorkspaceDialog = (): void => {
    setWsDialog(false)
    setEditingWorkspace(null)
    setWsDialogFromNewSession(false)
  }

  const topActionsNode = (
    <TopActions
      sidebarOpen={sidebarOpen}
      onToggleSidebar={() => setSidebarOpen((v) => !v)}
      search={search}
      onSearch={setSearch}
      filter={filter}
      onFilter={setFilter}
    />
  )

  const openNewSession = (): void => {
    setStub(null)
    setPluginsOpen(false)
    setScheduledOpen(false)
    // Carry the current session's workspace over; an ungrouped session (or an
    // archived group) starts the new one on the default, workspace-less route.
    setNewSessionWorkspaceId(
      task?.workspaceId && activeWorkspaceIds.has(task.workspaceId) ? task.workspaceId : null,
    )
    setNewSession(true)
  }

  const openNewSessionInWorkspace = (workspace: Workspace): void => {
    setStub(null)
    setPluginsOpen(false)
    setScheduledOpen(false)
    setNewSessionWorkspaceId(workspace.id)
    setNewSession(true)
  }

  // The right panel is session-scoped: a conversation pins it to its own
  // workspace (null = none, so git/terminal stay disabled), the new-session
  // screen pins it to the picked group, and the idle home falls back to the
  // first group.
  const panelWorkspace = newSession
    ? activeWorkspaces.find((entry) => entry.id === newSessionWorkspaceId) ?? null
    : task
      ? (task.workspaceId
          ? state.workspaces.find((entry) => entry.id === task.workspaceId) ?? null
          : null)
      : activeWorkspaces[0] ?? null
  const panelFolders = panelWorkspace
    ? foldersOf(panelWorkspace)
    : !newSession && task?.workspaceId
      ? [task.cwd]
      : []

  return (
    <div
      className={[
        'app-shell',
        sidebarOpen ? '' : 'no-sidebar',
        drawerOpen ? 'with-drawer' : '',
        resizingPanel ? 'resizing' : '',
        resizingSidebar ? 'resizing-sidebar' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        ['--panel-width' as string]: `${shownPanel}px`,
        ['--sidebar-width' as string]: `${shownSidebar}px`,
        ['--chat-scale' as string]: String(chatScaleOf(state.settings?.general.fontScale ?? 3)),
      }}
    >
      {sidebarOpen && (
      <aside className="sidebar">
        <Sidebar
          workspaces={activeWorkspaces}
          tasks={filteredTasks(railTasks, search, filter)}
          allTasks={railTasks}
          selectedTaskId={newSession || stub || pluginsOpen || scheduledOpen ? null : state.selectedTaskId}
          onSelect={(taskId) => {
            setNewSession(false)
            setStub(null)
            setPluginsOpen(false)
            setScheduledOpen(false)
            void selectTask(taskId)
          }}
          onNewTask={openNewSession}
          onNewTaskInWorkspace={openNewSessionInWorkspace}
          onAddWorkspace={openNewWorkspace}
          onEditWorkspace={openEditWorkspace}
          onDeleteWorkspace={setDeletingWorkspace}
          onArchiveWorkspace={(workspace) => void archiveWorkspace(workspace.id)}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenStub={(label) => {
            setNewSession(false)
            setPluginsOpen(false)
            setScheduledOpen(false)
            setStub(label)
          }}
          onOpenPlugins={() => {
            setNewSession(false)
            setStub(null)
            setScheduledOpen(false)
            setPluginsOpen(true)
          }}
          onOpenScheduled={() => {
            setNewSession(false)
            setStub(null)
            setPluginsOpen(false)
            setScheduledOpen(true)
          }}
          scheduleUnread={state.scheduleUnread}
          onRenameTask={setRenaming}
          onDeleteTask={setDeleting}
          auth={state.auth}
          onLogin={() => setLoginOpen(true)}
          onLogout={() => {
            void logoutBackend().then(() => loadChoices())
          }}
        />
      </aside>
      )}

      {sidebarOpen && !modalOpen && (
        <SidebarResizer
          width={shownSidebar}
          max={sidebarMax}
          onResize={setSidebarWidth}
          onCollapse={(restoreWidth) => {
            setSidebarWidth(restoreWidth)
            setSidebarOpen(false)
          }}
          onDragging={setResizingSidebar}
        />
      )}

      {stub === '技能 · 工具' ? (
        <main className="main">
          <header className="topbar">{topActionsNode}<span className="doc-title">技能 · 工具</span></header>
          <CapabilitiesView key={state.auth?.apiKeyId ?? 'local'} />
        </main>
      ) : stub === '知识库' ? (
        <main className="main">
          <header className="topbar">{topActionsNode}<span className="doc-title">知识库</span></header>
          <KnowledgeView key={state.auth?.apiKeyId ?? 'local'} />
        </main>
      ) : stub ? (
        <StubView
          label={stub}
          onBack={() => setStub(null)}
          topActions={topActionsNode}
          trailActions={<TrailActions open={drawerOpen} onToggle={() => setDrawerOpen((v) => !v)} />}
        />
      ) : pluginsOpen ? (
        <PluginsView
          topActions={topActionsNode}
          trailActions={<TrailActions open={drawerOpen} onToggle={() => setDrawerOpen((v) => !v)} />}
        />
      ) : scheduledOpen ? (
        <ScheduledView
          schedules={state.schedules}
          unread={state.scheduleUnread}
          workspaces={activeWorkspaces}
          choices={choices}
          choicesError={choicesError}
          settings={state.settings}
          onModelsManaged={refreshChoices}
          onNewWorkspace={openNewWorkspaceForSession}
          onOpenTask={(taskId) => {
            setScheduledOpen(false)
            void selectTask(taskId)
          }}
          topActions={topActionsNode}
          trailActions={<TrailActions open={drawerOpen} onToggle={() => setDrawerOpen((v) => !v)} />}
        />
      ) : newSession ? (
        <NewSessionView
          workspaces={activeWorkspaces}
          workspaceId={newSessionWorkspaceId}
          onWorkspaceChange={setNewSessionWorkspaceId}
          choices={choices}
          choicesError={choicesError}
          preferred={lastUsedModel(task, state.tasks)}
          fallback={state.settings?.defaultModel ?? null}
          preferredPermission={lastUsedPermissionMode(task, state.tasks)}
          settings={state.settings}
          onModelsManaged={refreshChoices}
          onCancel={() => setNewSession(false)}
          onAddWorkspace={openNewWorkspace}
          onNewWorkspace={openNewWorkspaceForSession}
          topActions={topActionsNode}
          trailActions={<TrailActions open={drawerOpen} onToggle={() => setDrawerOpen((v) => !v)} />}
          planMode={newSessionPlanMode}
          onTogglePlan={() => {
            setNewSessionPlanMode((v) => !v)
            setNewSessionGoalMode(false)
          }}
          goalMode={newSessionGoalMode}
          goalRounds={newSessionGoalRounds}
          onToggleGoal={() => {
            setNewSessionGoalMode((v) => !v)
            setNewSessionPlanMode(false)
          }}
          onGoalRounds={setNewSessionGoalRounds}
          onCreate={async (input) => {
            if (input.planMode) {
              await createPlan({
                workspaceId: input.workspaceId,
                goal: input.goal,
                model: input.model,
                permissionMode: input.permissionMode,
              })
              setNewSession(false)
              setNewSessionPlanMode(false)
              return
            }
            if (input.goalMode) {
              await createGoal({
                workspaceId: input.workspaceId,
                goal: input.goal,
                model: input.model,
                permissionMode: input.permissionMode,
                maxRounds: input.goalRounds ?? 3,
              })
              setNewSession(false)
              setNewSessionGoalMode(false)
              return
            }
            const created = await createTask({
              workspaceId: input.workspaceId,
              title: input.title,
              goal: input.goal,
              model: input.model,
              mcpServerIds: input.mcpServerIds,
              permissionMode: input.permissionMode,
              ...(input.attachments && input.attachments.length > 0
                ? { attachments: input.attachments }
                : {}),
              ...(input.capabilities && input.capabilities.length > 0
                ? { capabilities: input.capabilities }
                : {}),
            })
            setNewSession(false)
            await startTask(created.id)
          }}
        />
      ) : (
        <ChatArea
          task={task}
          rows={rows}
          approvals={approvals}
          choices={choices}
          choicesError={choicesError}
          workspaces={activeWorkspaces}
          settings={state.settings}
          onModelsManaged={refreshChoices}
          topActions={topActionsNode}
          hasWorkspace={activeWorkspaces.length > 0}
          onAddWorkspace={openNewWorkspace}
          drawerOpen={drawerOpen}
          onToggleDrawer={() => setDrawerOpen((open) => !open)}
          onNewSession={openNewSession}
          onOpenFile={openFileInPanel}
          onDetachFile={(path) => void detachFile(path)}
        />
      )}

      {drawerOpen && !modalOpen && (
        <PanelResizer
          width={shownPanel}
          max={panelMax}
          onResize={setPanelWidth}
          onDragging={setResizingPanel}
        />
      )}
      {/* Kept mounted while collapsed: tabs, PTYs and native browser views must
          survive a collapse/expand cycle. */}
      <SidePanel
        session={newSession || stub || pluginsOpen || scheduledOpen || !task ? null : { id: task.id, cwd: task.cwd, timeline, kind: task.kind, goalState: task.goalState }}
        onOpenFile={openFileInPanel}
        visible={drawerOpen}
        workspacePath={panelFolders[0] ?? null}
        workspaceFolders={panelFolders}
        workspaceId={panelWorkspace?.id ?? null}
        initialUrl={link?.url ?? null}
        initialNonce={link?.nonce ?? 0}
        suspended={resizingPanel}
        parked={modalOpen}
        onAgentPane={() => setDrawerOpen(true)}
        fileRequest={fileRequest}
        detachedPath={detachedPath}
        onDetachFile={(path) => void detachFile(path)}
        knownSessionIds={state.tasks.map((entry) => entry.id)}
        onClose={() => {
          setDrawerOpen(false)
          setLink(null)
        }}
      />

      {wsDialog && (
        <WorkspaceDialog
          initial={editingWorkspace ?? undefined}
          onClose={closeWorkspaceDialog}
          onSubmit={async (input) => {
            if (editingWorkspace) {
              await updateWorkspace(editingWorkspace.id, {
                name: input.name,
                paths: input.paths,
                icon: input.icon,
                color: input.color,
              })
            } else {
              const created = await addWorkspace(input.name, input.paths, {
                icon: input.icon,
                color: input.color,
              })
              if (wsDialogFromNewSession) setNewSessionWorkspaceId(created.id)
            }
            closeWorkspaceDialog()
          }}
        />
      )}

      {settingsOpen && (
        <SettingsView
          settings={state.settings}
          theme={theme}
          onTheme={setTheme}
          archivedTasks={state.tasks.filter((entry) => entry.archivedAt)}
          archivedWorkspaces={state.workspaces.filter((entry) => entry.archivedAt)}
          workspaces={state.workspaces}
          auth={state.auth}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {renaming && <RenameSessionDialog task={renaming} onClose={() => setRenaming(null)} />}
      {deleting && <DeleteSessionDialog task={deleting} onClose={() => setDeleting(null)} />}
      {deletingWorkspace && (
        <DeleteWorkspaceDialog workspace={deletingWorkspace} onClose={() => setDeletingWorkspace(null)} />
      )}

      {loginOpen && (
        <LoginDialog
          onClose={() => setLoginOpen(false)}
          onLoggedIn={() => {
            setLoginOpen(false)
            void loadChoices()
          }}
        />
      )}
    </div>
  )
}

function ChatArea(props: {
  task: Task | null
  rows: ReturnType<typeof displayRows>
  approvals: ApprovalRecord[]
  choices: ModelChoice[]
  /** Why the model catalog failed to load; replaces the "please login" hint. */
  choicesError?: string | null
  workspaces: Workspace[]
  settings: PublicSettings | null
  onModelsManaged: () => Promise<void>
  drawerOpen: boolean
  onToggleDrawer: () => void
  onNewSession: () => void
  onAddWorkspace: () => void
  hasWorkspace: boolean
  topActions: React.ReactNode
  /** Ask the file pane to open this file (a delivered-file card was clicked). */
  onOpenFile: (path: string) => void
  /** Open a file in a window of its own. */
  onDetachFile: (path: string) => void
}): React.JSX.Element {
  const { task } = props
  const taskId = task?.id ?? null
  // Composer contents live per session outside this component, so switching
  // to another session or a full-page view never drops or leaks a draft.
  const stored = useComposerDraft(taskId)
  const draft = stored.text
  const attachments = stored.attachments
  const capabilities = stored.capabilities
  const planMode = stored.planMode
  const updateDraft = (mutate: (prev: ComposerDraft) => Partial<ComposerDraft>): void => {
    patchDraft(taskId, mutate)
  }
  const setDraft = (text: string): void => updateDraft(() => ({ text }))
  const setAttachments = (
    update: PromptAttachment[] | ((prev: PromptAttachment[]) => PromptAttachment[]),
  ): void => updateDraft((prev) => ({ attachments: typeof update === 'function' ? update(prev.attachments) : update }))
  const setCapabilities = (
    update: PromptCapability[] | ((prev: PromptCapability[]) => PromptCapability[]),
  ): void => updateDraft((prev) => ({ capabilities: typeof update === 'function' ? update(prev.capabilities) : update }))
  const setPlanMode = (value: boolean | ((prev: boolean) => boolean)): void =>
    updateDraft((prev) => ({ planMode: typeof value === 'function' ? value(prev.planMode) : value, goalMode: false }))
  const goalMode = stored.goalMode
  const goalRounds = stored.goalRounds
  const setGoalMode = (value: boolean | ((prev: boolean) => boolean)): void =>
    updateDraft((prev) => ({ goalMode: typeof value === 'function' ? value(prev.goalMode) : value, planMode: false }))
  const setGoalRounds = (rounds: number): void => updateDraft(() => ({ goalRounds: rounds }))
  // Index into the image-only list while the lightbox is open; null when closed.
  const [viewerIndex, setViewerIndex] = useState<number | null>(null)
  const [modelError, setModelError] = useState<string | null>(null)
  const [sendError, setSendError] = useState<string | null>(null)
  const [handoffs, setHandoffs] = useState<HandoffState[]>([])
  const [dismissedGoals, setDismissedGoals] = useState<Record<string, string>>(readGoalCardDismissals)
  const dismissGoalCard = (): void => {
    if (!task?.goalState) return
    const next = { ...readGoalCardDismissals(), [task.id]: goalCardFingerprint(task.goalState) }
    saveGoalCardDismissals(next)
    setDismissedGoals(next)
  }

  // The agent parked on a pane and needs the user to act there.
  useEffect(() => {
    return window.api.onHandoff((payload) => {
      const state = payload as HandoffState
      setHandoffs((list) => [...list.filter((h) => h.waitToken !== state.waitToken), state])
    })
  }, [])

  // A handoff belongs to one task; drop it when the user switches away.
  useEffect(() => {
    setHandoffs((list) => list.filter((h) => h.taskId === taskId))
  }, [taskId])

  useEffect(() => {
    setModelError(null)
    setSendError(null)
    setViewerIndex(null)
  }, [taskId])

  const scrollRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  // Follow new content only while the user is already at the bottom; scrolling
  // up to read history must not be yanked back by an incoming chunk.
  const stuckRef = useRef(true)
  const onScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    stuckRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
  }
  // Reading the transcript is engagement, even for a boot auto-select whose
  // bubble a plain click never consumed. Listen to real gestures only: the
  // programmatic jump-to-end on open also fires `scroll` and must not count.
  const engage = (): void => {
    if (taskId) markTaskSeen(taskId)
  }
  // Jump to the end on session switch, before the follow rule applies.
  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
    stuckRef.current = true
  }, [taskId])
  const rowCount = props.rows.length
  const lastRow = props.rows[rowCount - 1]
  const lastText =
    lastRow && (lastRow.kind === 'assistant' || lastRow.kind === 'thought' || lastRow.kind === 'partial')
      ? lastRow.text.length
      : 0
  // Live previews are not in `rows`; fold their length in so the view keeps
  // following a streaming answer the same way it follows committed rows.
  const stream = useStream(taskId)
  const streamLen = stream.text.length + stream.thought.length
  useEffect(() => {
    const el = scrollRef.current
    if (el && stuckRef.current) el.scrollTop = el.scrollHeight
  }, [rowCount, lastText, streamLen])

  if (!task) {
    return (
      <main className="main">
        <header className="topbar">
          {props.topActions}
          <span className="doc-title">{props.hasWorkspace ? '会话' : 'WorkStation'}</span>
          <span style={{ flex: 1 }} />
          <TrailActions open={props.drawerOpen} onToggle={props.onToggleDrawer} />
        </header>
        <div className="empty-state">
          <h2>WorkStation, 我帮你</h2>
          <p>
            {props.hasWorkspace
              ? '从左侧选择会话，或开始一个新的。'
              : '直接从一句话开始，或先新建工作区把项目交给智能体。'}
          </p>
          <div className="empty-actions">
            <button className="primary" onClick={props.onNewSession}>
              新建会话
            </button>
            <button className="outline" onClick={props.onAddWorkspace}>
              新建工作区
            </button>
          </div>
        </div>
      </main>
    )
  }

  const running = task.status === 'running'
  const usage = [...props.rows].reverse().find((row) => row.kind === 'usage')
  // Source folders of this session's workspace, for the git branch badge.
  const taskFolders = (() => {
    const ws = task.workspaceId ? props.workspaces.find((w) => w.id === task.workspaceId) : undefined
    return ws ? foldersOf(ws) : []
  })()
  // Where the file dialog starts: the primary project, or its parent when every
  // project folder sits under one common directory (so all are visible at once).
  const filesDefaultPath = (): string | null => {
    if (taskFolders.length === 0) return null
    if (taskFolders.length === 1) return taskFolders[0]
    const parents = new Set(taskFolders.map(dirnameOf))
    return parents.size === 1 ? dirnameOf(taskFolders[0]) : taskFolders[0]
  }
  // Tasks created before models became mandatory carry null; show the model they
  // will fall back to so the dropdown is never blank.
  const modelValue = valueOfModel(task.model) || (props.choices[0]?.value ?? '')
  const changeModel = async (value: string): Promise<void> => {
    if (!value || value === modelValue) return
    setModelError(null)
    try {
      await switchModel(task.id, decodeModelRef(value))
    } catch (error) {
      setModelError(error instanceof Error ? error.message : String(error))
    }
  }
  const changePermission = async (mode: 'ask' | 'auto' | 'full'): Promise<void> => {
    setSendError(null)
    try {
      await setTaskPermissionMode(task.id, mode)
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error))
    }
  }
  const addPaths = (items: AttachmentInput[]): void => {
    if (items.length === 0) return
    setAttachments((prev) => mergeAttachments(prev, items))
    setSendError(null)
  }

  const addFiles = async (files: File[]): Promise<void> => {
    const { items, error } = await resolveFiles(files, window.api.getPathForFile)
    addPaths(items)
    if (error) setSendError(error.message)
  }

  const chooseFiles = async (defaultPath?: string): Promise<void> => {
    try {
      const paths = await pickFiles(defaultPath)
      addPaths(paths.map((path) => ({ path, name: basenameOf(path) })))
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error))
    }
  }

  const send = async (): Promise<void> => {
    const text = draft.trim()
    if (!text && attachments.length === 0 && capabilities.length === 0) return
    // A brand-new question always lands at the bottom, even if history was
    // scrolled up; otherwise the user cannot see what they just sent.
    stuckRef.current = true
    if (task.status === 'queued') {
      setSendError('任务正在启动中，请稍候。')
      return
    }
    if (task.kind === 'plan' && task.plan?.gate && (task.status === 'needs_you' || task.status === 'cancelled')) {
      setSendError('这个计划正停在人工关口，请在输入框上方的选项里作答。')
      return
    }
    if (task.kind === 'goal' && task.goalState?.gate && (task.status === 'needs_you' || task.status === 'cancelled')) {
      setSendError('这个目标正停在关口，请在输入框上方的卡片里选择继续或结束。')
      return
    }
    // Images on a model not declared vision-capable are refused by DSH before
    // any request; explain now instead of burning a turn on a guaranteed failure.
    const hasImage = attachments.some((att) => att.kind === 'image')
    const currentRef = modelValue ? decodeModelRef(modelValue) : null
    if (hasImage && props.settings && !providerModelAcceptsImages(props.settings.providers, currentRef)) {
      setSendError('当前模型不支持图片输入。请切换到支持图片的模型，或在模型管理里为该模型开启图片输入。')
      return
    }
    const pending = attachments
    const pinned = capabilities
    const targetId = task.id
    patchDraft(targetId, () => ({ text: '', attachments: [], capabilities: [] }))
    setViewerIndex(null)
    setSendError(null)
    try {
      // Typing is the continue: a message settles any browser handoff waiting on
      // this task, then lands as a normal (possibly queued) prompt.
      const waiting = handoffs.filter((handoff) => handoff.taskId === task.id)
      if (waiting.length > 0) {
        setHandoffs((list) => list.filter((handoff) => handoff.taskId !== task.id))
        for (const handoff of waiting) {
          await invoke(CMD.handoffResume, handoff.waitToken).catch(() => undefined)
        }
      }
      if (task.kind === 'plan' && !task.plan?.gate && (task.status === 'needs_you' || task.status === 'cancelled')) {
        // 计划阶段由编排器驱动，消息不能改写阶段提示词；发一条消息即视为「继续」。
        await invoke(CMD.planResume, task.id)
        return
      }
      if (task.kind === 'goal' && !task.goalState?.gate && (task.status === 'needs_you' || task.status === 'cancelled')) {
        // 目标轮次由编排器驱动；停着时发一条消息即视为「继续」。
        await invoke(CMD.goalResume, task.id)
        return
      }
      if (planMode) {
        // 计划模式：基于当前会话的工作区另起一个计划任务。
        patchDraft(targetId, () => ({ planMode: false }))
        await createPlan({
          workspaceId: task.workspaceId,
          goal: text,
          model: modelValue ? decodeModelRef(modelValue) : null,
          permissionMode: task.permissionMode,
        })
        return
      }
      if (goalMode) {
        // 目标模式：基于当前会话的工作区另起一个目标任务。
        patchDraft(targetId, () => ({ goalMode: false }))
        await createGoal({
          workspaceId: task.workspaceId,
          goal: text,
          model: modelValue ? decodeModelRef(modelValue) : null,
          permissionMode: task.permissionMode,
          maxRounds: goalRounds,
        })
        return
      }
      // While a turn is running the main process queues this instead of prompting.
      await sendPrompt(task.id, text, pending, pinned)
      // A finished goal's status bar has done its job once the user moves on.
      if (task.kind === 'goal' && (task.goalState?.status === 'done' || task.goalState?.status === 'stopped')) {
        dismissGoalCard()
      }
    } catch (error) {
      patchDraft(targetId, () => ({ text, attachments: pending, capabilities: pinned }))
      setSendError(error instanceof Error ? error.message : String(error))
    }
  }

  const stop = async (): Promise<void> => {
    setSendError(null)
    try {
      await cancelTask(task.id)
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error))
    }
  }

  const queueAction = async (run: () => Promise<void>): Promise<void> => {
    setSendError(null)
    try {
      await run()
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error))
    }
  }

  const queued = task.queued ?? []
  const hasDraft = draft.trim().length > 0 || attachments.length > 0 || capabilities.length > 0
  // Empty composer during a turn means the button stops the turn; typing turns it back into send.
  const stopping = running && !hasDraft
  const copyMessage = (text: string): void => {
    void invoke(CMD.copyText, text)
  }
  const editMessage = async (target: UserEditTarget): Promise<void> => {
    setSendError(null)
    await resendTask(task.id, target.seq, target.text, target.attachments, target.capabilities)
  }
  const pinCapability = (capability: PromptCapability): void => {
    setCapabilities((prev) => {
      const key = `${capability.kind}:${capability.id}`
      if (prev.some((item) => `${item.kind}:${item.id}` === key)) return prev
      return [...prev, capability]
    })
    setSendError(null)
  }
  const unpinCapability = (key: string): void => {
    setCapabilities((prev) => prev.filter((item) => `${item.kind}:${item.id}` !== key))
  }

  return (
    <main className="main">
      <header className="topbar">
        {props.topActions}
        <span className="doc-title">{task.title}</span>
        <span style={{ flex: 1 }} />
        <TrailActions open={props.drawerOpen} onToggle={props.onToggleDrawer} />
      </header>

      {handoffs.length > 0 && (
        <div className="banner approval">
          {handoffs.map((handoff) => (
            <div key={handoff.waitToken} className="approval-row">
              <span>
                智能体请求你操作浏览器：<strong>{handoff.reason}</strong>
                <ApprovalCountdown expiresAt={handoff.deadline} label="后超时" />
                <span className="dim small"> · 请在右侧面板里完成操作，完成后无需在输入框发消息，智能体会自动继续</span>
              </span>
            </div>
          ))}
        </div>
      )}

      <div
        className="scroll"
        ref={scrollRef}
        onScroll={onScroll}
        onWheel={engage}
        onTouchMove={engage}
        onPointerDown={engage}
        onKeyDown={engage}
      >
        <TimelineView
          task={task}
          events={props.rows}
          stream={stream}
          onBranchFrom={
            task.status === 'running' || task.status === 'queued'
              ? undefined
              : (messageId) => void branchFromAction(task.id, messageId, setSendError)
          }
          onExport={
            task.status === 'running' || task.status === 'queued'
              ? undefined
              : () => exportTraceAction(task.id)
          }
          onCopy={copyMessage}
          onEditUserMessage={editMessage}
          onOpenFile={props.onOpenFile}
          onDetachFile={props.onDetachFile}
        />
      </div>

      <div className="composer">
        {task.kind === 'plan' && task.plan && (
          <PlanGateCard taskId={task.id} plan={task.plan} />
        )}
        {task.kind === 'goal' && task.goalState &&
          dismissedGoals[task.id] !== goalCardFingerprint(task.goalState) && (
          <GoalGateCard taskId={task.id} goal={task.goalState} onDismiss={dismissGoalCard} />
        )}
        {props.approvals.length > 0 && (
          <div className="banner approval inline">
            {props.approvals.map((approval) => (
              <div key={approval.id} className="approval-row">
                <span>
                  智能体想要执行：<strong>{approval.title}</strong>
                  {approval.expiresAt && <ApprovalCountdown expiresAt={approval.expiresAt} />}
                </span>
                <span className="actions">
                  <button className="primary small" onClick={() => void decideApproval(approval.id, 'allow-once')}>
                    允许一次
                  </button>
                  <button className="outline small" onClick={() => void decideApproval(approval.id, 'reject-once')}>
                    拒绝
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}
        {queued.length > 0 && (
          <QueueList
            queue={queued}
            running={running}
            onSteer={(id) => void queueAction(() => steerQueued(task.id, id))}
            onEdit={(id, text) => void queueAction(() => updateQueue(task.id, id, { kind: 'edit', text }))}
            onRemove={(id) => void queueAction(() => updateQueue(task.id, id, { kind: 'remove' }))}
            onMove={(id, toIndex) => void queueAction(() => updateQueue(task.id, id, { kind: 'move', toIndex }))}
          />
        )}
        <div className="composer-card">
          {attachments.length > 0 && (
            <div className="composer-attachments">
              {attachments.map((att) =>
                att.kind === 'image' ? (
                  <ImageThumb
                    key={att.path}
                    att={att}
                    onOpen={() =>
                      setViewerIndex(imageOnly(attachments).findIndex((entry) => entry.path === att.path))
                    }
                    onRemove={() =>
                      setAttachments((prev) => prev.filter((entry) => entry.path !== att.path))
                    }
                  />
                ) : (
                  <span className="attachment-chip" key={att.path} title={att.path}>
                    <span className="attachment-icon">
                      {att.kind === 'directory' ? '▤' : '▢'}
                    </span>
                    <span className="attachment-name">{att.name}</span>
                    <button
                      type="button"
                      className="attachment-remove"
                      title="移除"
                      onClick={() =>
                        setAttachments((prev) => prev.filter((entry) => entry.path !== att.path))
                      }
                    >
                      ×
                    </button>
                  </span>
                ),
              )}
            </div>
          )}
          {capabilities.length > 0 && (
            <CapabilityChips capabilities={capabilities} onRemove={unpinCapability} />
          )}
          <textarea
            ref={composerRef}
            rows={3}
            value={draft}
            placeholder={
              running ? '任务运行中：发送会排队，等本轮结束后依次执行' : '今天帮你做些什么？（可粘贴或拖入文件）'
            }
            onChange={(event) => {
              setDraft(event.target.value)
              engage()
            }}
            onPaste={(event) => {
              const files = filesFromTransfer(event.clipboardData)
              if (files.length === 0) return
              event.preventDefault()
              void addFiles(files)
            }}
            onDragOver={(event) => {
              if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
            }}
            onDrop={(event) => {
              const files = filesFromTransfer(event.dataTransfer)
              if (files.length === 0) return
              event.preventDefault()
              void addFiles(files)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                if (event.nativeEvent.isComposing) return
                event.preventDefault()
                void send()
              }
            }}
          />
          {planMode && (
            <div className="plan-chip-row">
              <span className="plan-chip">
                <Icon name="calendar" size={13} />
                计划
                <button className="plan-chip-x" title="关闭计划模式" onClick={() => setPlanMode(false)}>
                  <Icon name="close" size={12} />
                </button>
              </span>
              <span className="dim small">发送后基于当前工作区创建计划任务</span>
            </div>
          )}
          {goalMode && (
            <div className="plan-chip-row">
              <span className="plan-chip">
                <Icon name="target" size={13} />
                目标
                <button className="plan-chip-x" title="关闭目标模式" onClick={() => setGoalMode(false)}>
                  <Icon name="close" size={12} />
                </button>
              </span>
              <label className="dim small goal-rounds-label">
                最多循环
                <input
                  className="goal-rounds-input"
                  type="number"
                  min={1}
                  max={100}
                  value={goalRounds}
                  onChange={(event) => {
                    const n = Math.floor(Number(event.target.value))
                    setGoalRounds(Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 3)
                  }}
                />
                轮 · 发送后另起目标任务
              </label>
            </div>
          )}
          <div className="composer-bar">
            <AttachMenu
              filesDefaultPath={filesDefaultPath}
              onPickFiles={(path) => void chooseFiles(path)}
              onTogglePlan={() => setPlanMode((v) => !v)}
              onToggleGoal={() => setGoalMode((v) => !v)}
              onPinCapability={pinCapability}
              pinnedKeys={capabilityKeys(capabilities)}
              planActive={planMode}
              goalActive={goalMode}
            />
            <PermissionSelect
              value={task.permissionMode ?? 'auto'}
              onChange={(mode) => void changePermission(mode)}
              title="权限设置（本轮结束后对新一轮生效）"
            />
            <span className="grow" />
            <ModelSelect
              value={modelValue}
              onChange={(value) => void changeModel(value)}
              choices={props.choices}
              disabled={running}
              placement="up"
              settings={props.settings}
              onManaged={props.onModelsManaged}
              error={props.choicesError}
              title={running ? '本轮运行中，结束后可切换模型' : '切换模型（下一轮生效，保留上下文）'}
            />
            {stopping ? (
              <button
                className="icon-btn stop"
                onClick={() => void stop()}
                title="停止本轮"
                aria-label="停止本轮"
              >
                <Icon name="stop" size={18} />
              </button>
            ) : (
              <button
                className="icon-btn send"
                disabled={!hasDraft}
                onClick={() => void send()}
                title={running ? '排队发送（本轮结束后执行）' : '发送'}
                aria-label={running ? '排队发送' : '发送'}
              >
                <Icon name="arrow-up" size={19} />
              </button>
            )}
          </div>
        </div>
        {modelError && (
          <div className="field-error" style={{ padding: '6px 4px 0' }}>
            {modelError}
          </div>
        )}
        {sendError && (
          <div className="field-error" style={{ padding: '6px 4px 0' }}>
            {sendError}
          </div>
        )}
        {usage && usage.kind === 'usage' ? (
          <div className="composer-foot">
            <span className="foot-left">
              <WorkspaceBadge task={task} workspaces={props.workspaces} />
              <GitBranchBadge folders={taskFolders} />
            </span>
            <ContextMeter
              used={usage.used}
              size={usage.size}
              breakdown={usage.breakdown}
              running={running}
              onCompact={() => {
                setSendError(null)
                return requestCompact(task.id).catch((error: unknown) => {
                  setSendError(error instanceof Error ? error.message : String(error))
                })
              }}
            />
          </div>
        ) : (
          <div className="composer-foot">
            <span className="foot-left">
              <WorkspaceBadge task={task} workspaces={props.workspaces} />
              <GitBranchBadge folders={taskFolders} />
            </span>
          </div>
        )}
      </div>
      {viewerIndex !== null && (
        <ImageLightbox
          images={imageOnly(attachments)}
          index={viewerIndex}
          onChange={setViewerIndex}
          onClose={() => setViewerIndex(null)}
        />
      )}
    </main>
  )
}

function dirnameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return index > 0 ? trimmed.slice(0, index) : trimmed
}

/** Branch at one assistant reply and land on the new session. */
async function branchFromAction(
  taskId: string,
  fromMessageId: string | null,
  onError: (message: string | null) => void,
): Promise<void> {
  onError(null)
  try {
    const created = await branchTask(taskId, fromMessageId)
    await selectTask(created.id, { acknowledge: false })
  } catch (error) {
    onError(error instanceof Error ? error.message : String(error))
  }
}

/** Export this session's trace; resolves to a summary line for the reply row. */
async function exportTraceAction(taskId: string): Promise<string> {
  const result = await exportTrace(taskId)
  const missing = result.missing.length > 0 ? `，${result.missing.length} 个本地资源缺失未导出` : ''
  return `已导出 ${result.files.length} 个文件、${result.resources} 个资源${missing} → ${result.dir}`
}

/** The composer's images in display order; the lightbox pages through this. */
function imageOnly(attachments: PromptAttachment[]): PromptAttachment[] {
  return attachments.filter((att) => att.kind === 'image')
}

/** Which workspace this session writes into; display-only, next to the composer. */
function WorkspaceBadge(props: { task: Task; workspaces: Workspace[] }): React.JSX.Element {
  const workspace = props.task.workspaceId
    ? props.workspaces.find((entry) => entry.id === props.task.workspaceId)
    : undefined
  if (!workspace) {
    return (
      <span className="ws-badge empty" title="该会话不使用工作区">
        未使用工作区
      </span>
    )
  }
  return (
    <span className="ws-badge" title={foldersOf(workspace).join('\n')}>
      <span className="ws-icon">
        <WorkspaceIcon icon={workspace.icon} color={workspaceColor(workspace)} size={16} />
      </span>
      <span className="ws-badge-name">{workspace.name}</span>
    </span>
  )
}

function ApprovalCountdown({
  expiresAt,
  label = '后自动拒绝',
}: {
  expiresAt: number
  label?: string
}): React.JSX.Element {
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [])
  const left = Math.max(0, expiresAt - Date.now())
  const minutes = Math.floor(left / 60000)
  const seconds = Math.floor((left % 60000) / 1000)
  return (
    <span className="dim small">
      {' '}
      · {minutes}:{String(seconds).padStart(2, '0')} {label}
    </span>
  )
}

// Test hook: lets the headless UI harness exercise real store paths.
;(window as unknown as Record<string, unknown>).__ohAddWorkspace = addWorkspace

function filteredTasks(
  tasks: Task[],
  search: string,
  filter: FilterState,
): Task[] {
  const query = search.trim().toLowerCase()
  const now = Date.now()
  const windowMs =
    filter.time === 'today' ? 86_400_000 : filter.time === '7d' ? 7 * 86_400_000 : filter.time === '30d' ? 30 * 86_400_000 : 0

  return tasks.filter((task) => {
    if (query && !task.title.toLowerCase().includes(query) && !task.goal.toLowerCase().includes(query)) {
      return false
    }
    if (filter.status !== 'all') {
      const match =
        filter.status === 'failed'
          ? task.status === 'cancelled' || Boolean(task.lastError)
          : task.status === filter.status
      if (!match) return false
    }
    if (windowMs > 0 && now - task.updatedAt > windowMs) return false
    return true
  })
}

// The detached file window loads this same bundle with `#detach`; it shows one
// viewer and nothing else, so the app shell must not mount for it. OhChat is
// the second detached surface (`#ohchat`): backend account chat, own window.
// `#overlay` is the transparent cursor overlay for computer-use markers.
const detached = window.location.hash.includes('detach')
const ohchat = window.location.hash.includes('ohchat')
const overlay = window.location.hash.includes('overlay')
if (overlay) document.documentElement.classList.add('overlay-mode')
createRoot(document.getElementById('root') as HTMLElement).render(
  overlay ? <CursorOverlayHost /> : ohchat ? <OhChatHost /> : detached ? <DetachHost /> : <App />,
)
