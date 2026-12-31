/**
 * Renderer-side store over IPC. The main process is the only writer; this store
 * mirrors its state and applies incremental timeline deltas.
 */
import { useSyncExternalStore } from 'react'
import type {
  ApprovalRecord,
  AppSettings,
  AccountLoginOk,
  AccountLoginOutcome,
  AuthProfile,
  DeviceEventsView,
  DeviceListView,
  ModelRef,
  PermissionMode,
  PromptAttachment,
  PromptCapability,
  Schedule,
  ScheduleRun,
  Task,
  TimelineEvent,
  Workspace,
} from '../shared/types.ts'
import {
  applyFrame,
  clearStream,
  clearStreamText,
  clearStreamThought,
} from './streamStore.ts'
import type { StreamEvent } from '../shared/streamMerge.ts'
import { clearDraft } from './composerDrafts.ts'

export const CMD = {
  ping: 'app:ping',
  pickDirectory: 'app:pickDirectory',
  pickDirectories: 'app:pickDirectories',
  pickFiles: 'app:pickFiles',
  revealPath: 'app:revealPath',
  readImagePreview: 'app:readImagePreview',
  listWorkspaces: 'ws:list',
  addWorkspace: 'ws:add',
  updateWorkspace: 'ws:update',
  archiveWorkspace: 'ws:archive',
  restoreWorkspace: 'ws:restore',
  pinWorkspace: 'ws:pin',
  deleteWorkspace: 'ws:delete',
  listTasks: 'task:list',
  getTask: 'task:get',
  createTask: 'task:create',
  startTask: 'task:start',
  sendPrompt: 'task:sendPrompt',
  resendTask: 'task:resend',
  updateQueue: 'task:updateQueue',
  steerQueued: 'task:steerQueued',
  switchModel: 'task:switchModel',
  setPermissionMode: 'task:setPermissionMode',
  cancelTask: 'task:cancel',
  requestCompact: 'task:compact',
  acceptTask: 'task:accept',
  continueTask: 'task:continue',
  sessionLogDir: 'task:sessionLogDir',
  modelChoices: 'task:modelChoices',
  renameTask: 'task:rename',
  archiveTask: 'task:archive',
  restoreTask: 'task:restore',
  pinTask: 'task:pin',
  markTaskRead: 'task:markRead',
  deleteTask: 'task:delete',
  exportTrace: 'task:exportTrace',
  branchTask: 'task:branch',
  listApprovals: 'approval:list',
  decideApproval: 'approval:decide',
  stagePastedImage: 'app:stagePastedImage',
  handoffResume: 'handoff:resume',
  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  themeSet: 'theme:set',
  authStatus: 'auth:status',
  authLogin: 'auth:login',
  authLogout: 'auth:logout',
  authRefresh: 'auth:refresh',
  authSendCode: 'auth:sendCode',
  authRegister: 'auth:register',
  authAccountLogin: 'auth:accountLogin',
  authResetPassword: 'auth:resetPassword',
  authChangePassword: 'auth:changePassword',
  authSendCancelCode: 'auth:sendCancelCode',
  authCancelAccount: 'auth:cancelAccount',
  authAccountMe: 'auth:accountMe',
  authSendDeviceCode: 'auth:sendDeviceCode',
  authCompleteDeviceEnroll: 'auth:completeDeviceEnroll',
  devicesList: 'devices:list',
  devicesRevoke: 'devices:revoke',
  devicesEvents: 'devices:events',
  devicesRead: 'devices:read',
  removeProvider: 'settings:removeProvider',
  setSecret: 'settings:setSecret',
  deleteSecret: 'settings:deleteSecret',
  testConnection: 'settings:testConnection',
  listPlugins: 'plugin:list',
  removePlugin: 'plugin:remove',
  skillsList: 'skills:list',
  skillsInstall: 'skills:install',
  skillsToggle: 'skills:toggle',
  skillsRemove: 'skills:remove',
  skillsMarket: 'skills:market',
  skillsInstallMarket: 'skills:install-market',
  remoteList: 'remote:list',
  remoteImport: 'remote:import',
  remoteToggle: 'remote:toggle',
  remoteRemove: 'remote:remove',
  marketList: 'market:list',
  marketToggle: 'market:toggle',
  marketSetGroup: 'market:setGroup',
  knowledgeList: 'knowledge:list',
  knowledgeToggle: 'knowledge:toggle',
  listShelf: 'shelf:list',
  setShelfBundle: 'shelf:set',
  listCommunityPlugins: 'shelf:community',
  installCommunityPlugin: 'shelf:install',
  listFavorites: 'shelf:favorites',
  toggleFavorite: 'shelf:toggleFavorite',
  setGeneral: 'settings:setGeneral',
  setCollaboration: 'settings:setCollaboration',
  collabStatus: 'collab:status',
  storageInfo: 'app:storageInfo',
  computerStatus: 'computer:status',
  computerPermission: 'computer:requestPermission',
  fullDiskAccessStatus: 'system:fullDiskAccessStatus',
  fullDiskAccessOpen: 'system:openFullDiskAccess',
  defaultWorkspace: 'app:defaultWorkspace',
  openExternal: 'app:openExternal',
  copyText: 'app:copyText',
  browserOpen: 'browser:open',
  browserBounds: 'browser:bounds',
  browserDevice: 'browser:device',
  browserFreeze: 'browser:freeze',
  browserReload: 'browser:reload',
  browserClose: 'browser:close',
  gitStatus: 'git:status',
  gitBranches: 'git:branches',
  gitRefs: 'git:refs',
  gitCommits: 'git:commits',
  gitCheckout: 'git:checkout',
  gitCreateBranch: 'git:createBranch',
  gitCommit: 'git:commit',
  gitGenerateCommitMessage: 'git:generateCommitMessage',
  gitPush: 'git:push',
  gitCommitDetail: 'git:commitDetail',
  gitWorkingChanges: 'git:workingChanges',
  gitDiff: 'git:diff',
  terminalOpen: 'terminal:open',
  terminalBuffer: 'terminal:buffer',
  terminalWrite: 'terminal:write',
  terminalResize: 'terminal:resize',
  terminalClose: 'terminal:close',
  memoryGet: 'memory:get',
  memorySync: 'memory:sync',
  memoryUpsert: 'memory:upsert',
  memoryDelete: 'memory:delete',
  memoryClear: 'memory:clear',
  memoryMoveToWorkspace: 'memory:moveToWorkspace',
  workspaceMemoryGet: 'wsmemory:get',
  workspaceMemoryUpsert: 'wsmemory:upsert',
  workspaceMemoryDelete: 'wsmemory:delete',
  workspaceMemoryClear: 'wsmemory:clear',
  scheduleList: 'schedule:list',
  scheduleCreate: 'schedule:create',
  scheduleUpdate: 'schedule:update',
  scheduleDelete: 'schedule:delete',
  scheduleToggle: 'schedule:toggle',
  scheduleRunNow: 'schedule:runNow',
  scheduleListRuns: 'schedule:listRuns',
  scheduleMarkRunsRead: 'schedule:markRunsRead',
  scheduleMarkTaskRunsRead: 'schedule:markTaskRunsRead',
  schedulePreview: 'schedule:preview',
  planCreate: 'plan:create',
  planGateResolve: 'plan:gateResolve',
  planResume: 'plan:resume',
  goalCreate: 'goal:create',
  goalGateResolve: 'goal:gateResolve',
  goalResume: 'goal:resume',
  goalSetMaxRounds: 'goal:setMaxRounds',
  planArtifacts: 'plan:artifacts',
  planOpenArtifact: 'plan:openArtifact',
  fsList: 'fs:list',
  fsStat: 'fs:stat',
  fsReadText: 'fs:readText',
  fsWriteText: 'fs:writeText',
  fsReadBinary: 'fs:readBinary',
  fsWriteBinary: 'fs:writeBinary',
  imageExport: 'image:export',
  imageExportAs: 'image:exportAs',
  fileWindowOpen: 'filewin:open',
  fileWindowState: 'filewin:state',
  fileWindowSaved: 'filewin:saved',
  /** The detached window hands its file back to the panel. */
  fileWindowReturn: 'filewin:return',
  ohchatOpen: 'ohchat:open',
  ohchatBootstrap: 'ohchat:bootstrap',
  ohchatSessions: 'ohchat:sessions',
  ohchatMessages: 'ohchat:messages',
  ohchatAgents: 'ohchat:agents',
  ohchatRoles: 'ohchat:roles',
  ohchatRename: 'ohchat:rename',
  ohchatPin: 'ohchat:pin',
  ohchatDelete: 'ohchat:delete',
  ohchatBatchDelete: 'ohchat:batchDelete',
  ohchatSend: 'ohchat:send',
  ohchatCancel: 'ohchat:cancel',
  ohchatResume: 'ohchat:resume',
  ohchatStopWatch: 'ohchat:stopWatch',
  ohchatUpload: 'ohchat:upload',
  ohchatReveal: 'ohchat:reveal',
  ohchatResignUrls: 'ohchat:resignUrls',
  ohchatMedia: 'ohchat:media',
  updateStatus: 'update:status',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updatePauseDownload: 'update:pauseDownload',
  updateResumeDownload: 'update:resumeDownload',
  updateCancelDownload: 'update:cancelDownload',
  updateInstall: 'update:install',
} as const

export type PublicSettings = AppSettings & { providerKeyStatus: Record<string, boolean> }

/** Mirrors main/services/UpdateService.ts UpdateStatus; kept in the store so
 * switching settings pages (which unmounts the panel) loses nothing. */
export interface UpdateStatus {
  stage: 'idle' | 'checking' | 'ready' | 'downloading' | 'paused' | 'downloaded' | 'installing' | 'manual' | 'error'
  supported: boolean
  reason: string
  currentVersion: string
  currentVersionCode: number
  baseVersionCode: number
  latest: {
    versionCode: number
    versionName: string
    releaseNotes: string
    fileName: string
    sizeBytes: number
    sha256: string
    downloadUrl: string
    hotUpdate?: {
      fileName: string
      sizeBytes: number
      sha256: string
      downloadUrl: string
      minBaseVersionCode: number
    } | null
  } | null
  hasUpdate: boolean
  mode: 'hot' | 'full' | null
  progress: { loaded: number; total: number | null } | null
  error: string
  message: string
  downloadedPath: string
}

export interface AppState {
  workspaces: Workspace[]
  tasks: Task[]
  selectedTaskId: string | null
  timelines: Record<string, TimelineEvent[]>
  approvals: ApprovalRecord[]
  settings: PublicSettings | null
  auth: AuthProfile | null
  booted: boolean
  error: string | null
  /** Bumped when the backend's model catalog changed, so pickers refetch. */
  modelsRevision: number
  /** Bumped after a cloud config snapshot is applied to local storage. */
  configRevision: number
  /** Saved automatic tasks, newest-updated first is applied at render time. */
  schedules: Schedule[]
  /** Finished-run unread count, for the rail badge. */
  scheduleUnread: number
  /** Self-update status owned by the main process; survives panel remounts. */
  update: UpdateStatus | null
}

let state: AppState = {
  workspaces: [],
  tasks: [],
  selectedTaskId: null,
  timelines: {},
  approvals: [],
  settings: null,
  auth: null,
  booted: false,
  error: null,
  modelsRevision: 0,
  configRevision: 0,
  schedules: [],
  scheduleUnread: 0,
  update: null,
}

/**
 * Session auto-selected at boot and never clicked by the user. It is open in
 * the window but unseen, so finishing must not silently mark it acknowledged.
 */
let unseenAutoSelect: string | null = null

const listeners = new Set<() => void>()

/** Notification clicks ask the app to open a schedule's task; App subscribes. */
const scheduleOpenListeners = new Set<(taskId: string | null) => void>()

export function onScheduleOpen(listener: (taskId: string | null) => void): () => void {
  scheduleOpenListeners.add(listener)
  return () => scheduleOpenListeners.delete(listener)
}

function set(patch: Partial<AppState>): void {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useAppState(): AppState {
  return useSyncExternalStore(subscribe, () => state)
}

export const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  window.api.invoke(channel, ...args) as Promise<T>

/**
 * Insert-or-replace by id. Both the push event and the IPC reply carry the
 * same task, so insertion must be idempotent or the list shows it twice.
 */
function upsertTask(tasks: Task[], task: Task): Task[] {
  if (!tasks.some((entry) => entry.id === task.id)) return [task, ...tasks]
  return tasks.map((entry) => (entry.id === task.id ? task : entry))
}

/** Drop a deleted session from the renderer mirror (local click or remote App). */
function forgetTask(taskId: string): void {
  if (unseenAutoSelect === taskId) unseenAutoSelect = null
  clearDraft(taskId)
  clearStream(taskId)
  const timelines = { ...state.timelines }
  delete timelines[taskId]
  set({
    tasks: state.tasks.filter((entry) => entry.id !== taskId),
    timelines,
    approvals: state.approvals.filter((entry) => entry.taskId !== taskId),
    selectedTaskId: state.selectedTaskId === taskId ? null : state.selectedTaskId,
  })
}

/** Wire push events once at startup. */
export function initStore(): () => void {
  const offTimeline = window.api.onTimeline((payload) => {
    const data = payload as { taskId: string; events: TimelineEvent[] }
    if (!data?.taskId) return
    const existing = state.timelines[data.taskId] ?? []
    const seen = new Set(existing.map((event) => event.seq))
    const merged = existing.concat(data.events.filter((event) => !seen.has(event.seq)))
    set({ timelines: { ...state.timelines, [data.taskId]: merged } })
    // A committed answer/thought supersedes its live preview. Clear per field:
    // a turn can commit the thought before the answer (or vice versa). A
    // salvaged `partial` row claims the preview the same way a full answer does.
    if (data.events.some((event) => event.kind === 'assistant' || event.kind === 'partial')) {
      clearStreamText(data.taskId)
    }
    if (data.events.some((event) => event.kind === 'thought')) clearStreamThought(data.taskId)
  })

  // An edit-resend rewinds the conversation: the tail is gone, not appended.
  const offTimelineReset = window.api.onTimelineReset((payload) => {
    const data = payload as { taskId: string; events: TimelineEvent[] }
    if (!data?.taskId) return
    set({ timelines: { ...state.timelines, [data.taskId]: data.events } })
    clearStream(data.taskId)
  })

  const offStream = window.api.onStream((payload) => {
    const data = payload as { taskId?: string; event?: StreamEvent }
    if (!data?.taskId || !data.event) return
    applyFrame(data.taskId, data.event)
  })

  const offTask = window.api.onTaskChanged((payload) => {
    const task = payload as Task
    if (!task?.id) return
    set({ tasks: upsertTask(state.tasks, task) })
    // A turn that stopped can no longer deliver a committed message to claim
    // its preview; the timeline marker/error is the durable record now.
    if (task.status !== 'running') clearStream(task.id)
    // A task finishing while the user is looking at it needs no acknowledgement —
// unless it was only auto-selected at boot and never actually viewed.
    if (task.status === 'review' && state.selectedTaskId === task.id && unseenAutoSelect !== task.id) {
      void acknowledgeReview(task.id)
      void markTaskScheduleRunsRead(task.id)
    }
    // Viewing a session consumes its unread flag as soon as new output lands.
    if (task.unread && state.selectedTaskId === task.id && unseenAutoSelect !== task.id) {
      void markTaskRead(task.id)
    }
  })

  // Deletions coming from elsewhere (e.g. the App via collaboration) must leave
  // the rail too, otherwise the stale row only fails on send.
  const offTaskDeleted =
    window.api.onTaskDeleted?.((payload) => {
      const data = payload as { taskId?: string } | null
      if (data?.taskId) forgetTask(data.taskId)
    }) ?? (() => undefined)

  const offApproval = window.api.onApproval((payload) => {
    const approval = payload as ApprovalRecord
    if (!approval?.id) return
    // A settled record is a removal notice, not an update: the banner must go
    // even when the settlement had no clicking user (timeout, full access).
    if (approval.outcome !== 'pending') {
      if (state.approvals.some((entry) => entry.id === approval.id)) {
        set({ approvals: state.approvals.filter((entry) => entry.id !== approval.id) })
      }
      return
    }
    const exists = state.approvals.some((entry) => entry.id === approval.id)
    const approvals = exists
      ? state.approvals.map((entry) => (entry.id === approval.id ? approval : entry))
      : [approval, ...state.approvals]
    set({ approvals })
  })

  const offPlan = window.api.onPlan((payload) => {
    const task = payload as Task
    if (!task?.id) return
    set({ tasks: upsertTask(state.tasks, task) })
  })

  const offAuth = window.api.onAuth((payload) => {
    const profile = (payload as AuthProfile | null) ?? null
    set({ auth: profile })
    if (!profile) {
      // 主进程会话失效时模型池也被移除，同步设置并让模型选择立刻刷新。
      void invoke<PublicSettings>(CMD.getSettings)
        .then((settings) => set({ settings, modelsRevision: state.modelsRevision + 1 }))
        .catch(() => undefined)
    }
  })

  const offScheduleChanged = window.api.onScheduleChanged((payload) => {
    const schedules = payload as Schedule[]
    if (!Array.isArray(schedules)) return
    set({ schedules })
  })

  const offConfigSynced = window.api.onConfigSynced(() => {
    set({ configRevision: state.configRevision + 1 })
  })

  const offScheduleUnread = window.api.onScheduleUnread((payload) => {
    if (typeof payload === 'number') set({ scheduleUnread: payload })
  })

  const offScheduleOpen = window.api.onScheduleOpen((payload) => {
    const data = payload as { taskId?: string | null } | null
    for (const listener of scheduleOpenListeners) listener(data?.taskId ?? null)
  })

  const offUpdateProgress = window.api.onUpdateProgress((payload) => {
    const status = payload as UpdateStatus | null
    if (!status || typeof status.stage !== 'string') return
    set({ update: status })
  })

  return () => {
    offUpdateProgress()
    offTimeline()
    offTimelineReset()
    offStream()
    offTask()
    offTaskDeleted()
    offApproval()
    offPlan()
    offAuth()
    offScheduleChanged()
    offScheduleUnread()
    offScheduleOpen()
    offConfigSynced()
  }
}

export async function bootstrap(): Promise<void> {
  try {
    const [workspaces, tasks, settings, auth] = await Promise.all([
      invoke<Workspace[]>(CMD.listWorkspaces),
      invoke<Task[]>(CMD.listTasks),
      invoke<PublicSettings>(CMD.getSettings),
      invoke<AuthProfile | null>(CMD.authStatus),
    ])
    set({ workspaces, tasks, settings, auth, booted: true, error: null })
    // Scheduled tasks are independent of the session list; fetch without
    // blocking the first paint on them.
    void invoke<Schedule[]>(CMD.scheduleList).then((schedules) => set({ schedules })).catch(() => undefined)
    // Pick up a check that finished before the renderer subscribed to events.
    void invoke<UpdateStatus>(CMD.updateStatus).then((update) => set({ update })).catch(() => undefined)
    void invoke<ScheduleRun[]>(CMD.scheduleListRuns)
      .then((runs) => {
        const unread = runs.filter((run) => run.readAt === undefined && run.status !== 'skipped' && run.status !== 'running' && run.status !== 'waiting').length
        set({ scheduleUnread: unread })
      })
      .catch(() => undefined)
    // Land on the most recently touched session, not whichever row came first.
    const newest = [...tasks]
      .filter((task) => !task.archivedAt)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0]
    if (newest) await selectTask(newest.id, { acknowledge: false })
    // Signed-in name can be edited elsewhere; pick it up without blocking boot.
    // The same call re-syncs the authorized model list, so a model added on the
    // backend shows up on next launch without re-entering the key.
    if (auth) {
      void invoke<{ profile: AuthProfile | null; modelsChanged: boolean }>(CMD.authRefresh)
        .then((result) => {
          const next: Partial<AppState> = { auth: result.profile }
          if (result.modelsChanged) {
            next.modelsRevision = state.modelsRevision + 1
            void invoke<PublicSettings>(CMD.getSettings).then((settings) => set({ settings }))
          }
          set(next)
        })
        .catch(() => undefined)
    }
  } catch (error) {
    set({ booted: true, error: error instanceof Error ? error.message : String(error) })
  }
}

export async function sendAuthCode(
  email: string,
  scene: 'register' | 'reset_password' | 'device_enroll',
): Promise<{ sent: boolean; cooldownSeconds: number }> {
  return invoke(CMD.authSendCode, email, scene)
}

export async function registerBackend(input: {
  email: string
  code: string
  password: string
  nickname?: string
}): Promise<AccountLoginOk> {
  const result = await invoke<AccountLoginOk>(CMD.authRegister, input)
  const settings = await invoke<PublicSettings>(CMD.getSettings)
  set({ auth: result.profile, settings })
  return result
}

export async function accountLoginBackend(
  account: string,
  password: string,
): Promise<AccountLoginOutcome> {
  const result = await invoke<AccountLoginOutcome>(CMD.authAccountLogin, account, password)
  if (result.status === 'ok') {
    const settings = await invoke<PublicSettings>(CMD.getSettings)
    set({ auth: result.profile, settings })
  }
  return result
}

/** Send the new-device email verification code for an enroll session. */
export async function sendDeviceCode(
  enrollId: string,
): Promise<{ sent: boolean; cooldownSeconds: number }> {
  return invoke(CMD.authSendDeviceCode, enrollId)
}

/** Complete enrollment with the email code and finish signing in. */
export async function completeDeviceEnroll(
  enrollId: string,
  code: string,
): Promise<AccountLoginOk> {
  const result = await invoke<AccountLoginOk>(CMD.authCompleteDeviceEnroll, enrollId, code)
  const settings = await invoke<PublicSettings>(CMD.getSettings)
  set({ auth: result.profile, settings })
  return result
}

export async function listDevices(): Promise<DeviceListView> {
  return invoke<DeviceListView>(CMD.devicesList)
}

export async function revokeDevice(deviceId: string): Promise<{ ok: boolean; deviceId: string }> {
  return invoke<{ ok: boolean; deviceId: string }>(CMD.devicesRevoke, deviceId)
}

export async function listDeviceEvents(limit = 50): Promise<DeviceEventsView> {
  return invoke<DeviceEventsView>(CMD.devicesEvents, limit)
}

export async function markDeviceEventsRead(): Promise<{ ok: boolean }> {
  return invoke<{ ok: boolean }>(CMD.devicesRead)
}

export async function resetAccountPassword(
  email: string,
  code: string,
  newPassword: string,
): Promise<{ ok: boolean }> {
  return invoke(CMD.authResetPassword, email, code, newPassword)
}

export async function changeAccountPassword(
  oldPassword: string,
  newPassword: string,
): Promise<{ ok: boolean }> {
  const result = await invoke<{ ok: boolean }>(CMD.authChangePassword, oldPassword, newPassword)
  const settings = await invoke<PublicSettings>(CMD.getSettings)
  set({ auth: null, settings })
  return result
}

export async function sendCancelCode(): Promise<{ sent: boolean; cooldownSeconds: number }> {
  return invoke(CMD.authSendCancelCode)
}

export async function cancelAccount(code: string): Promise<{ ok: boolean }> {
  const result = await invoke<{ ok: boolean }>(CMD.authCancelAccount, code)
  const settings = await invoke<PublicSettings>(CMD.getSettings)
  set({ auth: null, settings })
  return result
}

export async function logoutBackend(): Promise<void> {
  await invoke(CMD.authLogout)
  const settings = await invoke<PublicSettings>(CMD.getSettings)
  set({ auth: null, settings })
}

export async function refreshSettings(): Promise<void> {
  const settings = await invoke<PublicSettings>(CMD.getSettings)
  set({ settings })
}

/**
 * Re-pull the authorized model list from the backend (模型管理 · 同步). The
 * managed provider is rebuilt and its per-model preferences are kept; pickers
 * refetch when the catalog actually moved.
 */
export async function syncBackendModels(): Promise<{
  modelsChanged: boolean
  modelCount: number
  signedIn: boolean
}> {
  const result = await invoke<{ profile: AuthProfile | null; modelsChanged: boolean }>(CMD.authRefresh)
  const settings = await invoke<PublicSettings>(CMD.getSettings)
  const managed = settings.providers.find((provider) => provider.managed)
  const next: Partial<AppState> = { auth: result.profile, settings }
  if (result.modelsChanged) next.modelsRevision = state.modelsRevision + 1
  set(next)
  return {
    modelsChanged: result.modelsChanged,
    modelCount: managed?.models?.length ?? 0,
    signedIn: result.profile !== null,
  }
}

export async function addWorkspace(
  name: string,
  paths: string[],
  options?: { icon?: string; color?: string },
): Promise<Workspace> {
  const workspace = await invoke<Workspace>(CMD.addWorkspace, name, paths, options ?? {})
  set({ workspaces: [...state.workspaces, workspace] })
  return workspace
}

export async function updateWorkspace(
  id: string,
  patch: { name?: string; icon?: string; color?: string; paths?: string[] },
): Promise<Workspace> {
  const workspace = await invoke<Workspace>(CMD.updateWorkspace, id, patch)
  set({ workspaces: state.workspaces.map((w) => (w.id === id ? workspace : w)) })
  return workspace
}

export async function archiveWorkspace(id: string): Promise<void> {
  const workspace = await invoke<Workspace>(CMD.archiveWorkspace, id)
  set({
    workspaces: state.workspaces.map((w) => (w.id === id ? workspace : w)),
    // Its sessions leave the rail too, so none of them can stay open.
    selectedTaskId:
      state.tasks.find((task) => task.id === state.selectedTaskId)?.workspaceId === id
        ? null
        : state.selectedTaskId,
  })
}

export async function restoreWorkspace(id: string): Promise<void> {
  const workspace = await invoke<Workspace>(CMD.restoreWorkspace, id)
  set({ workspaces: state.workspaces.map((w) => (w.id === id ? workspace : w)) })
}

export async function pinWorkspace(id: string, pinned: boolean): Promise<void> {
  const workspace = await invoke<Workspace>(CMD.pinWorkspace, id, pinned)
  set({ workspaces: state.workspaces.map((w) => (w.id === id ? workspace : w)) })
}

/** Permanent, confirmed by the user: the workspace and all its sessions go. */
export async function deleteWorkspace(id: string): Promise<void> {
  await invoke(CMD.deleteWorkspace, id)
  const removed = new Set(state.tasks.filter((task) => task.workspaceId === id).map((task) => task.id))
  const timelines = { ...state.timelines }
  for (const taskId of removed) {
    delete timelines[taskId]
    clearDraft(taskId)
  }
  set({
    workspaces: state.workspaces.filter((w) => w.id !== id),
    tasks: state.tasks.filter((task) => task.workspaceId !== id),
    timelines,
    approvals: state.approvals.filter((entry) => !removed.has(entry.taskId)),
    selectedTaskId: removed.has(state.selectedTaskId ?? '') ? null : state.selectedTaskId,
  })
}

/**
 * Select a session. `acknowledge` is false for the boot-time auto-select: landing
 * on a finished session at startup must not consume its unread bubble, which the
 * user has not actually seen yet.
 */
export async function selectTask(taskId: string, options?: { acknowledge?: boolean }): Promise<void> {
  set({ selectedTaskId: taskId })
  // Only an explicit click counts as "seen"; the boot auto-select does not.
  unseenAutoSelect = options?.acknowledge === false ? taskId : null
  if (!state.timelines[taskId]) {
    const detail = await invoke<{ task: Task | null; timeline: TimelineEvent[] }>(CMD.getTask, taskId)
    if (detail?.task) {
      set({
        tasks: upsertTask(state.tasks, detail.task),
        timelines: { ...state.timelines, [taskId]: detail.timeline },
      })
    }
  }
  // Clicking a finished session is the acknowledgement; no explicit 验收 click.
  if (options?.acknowledge !== false) {
    void markTaskRead(taskId)
    await acknowledgeReview(taskId)
    await markTaskScheduleRunsRead(taskId)
  }
}

/** Opening the session a scheduled run spawned marks that run's record as read. */
async function markTaskScheduleRunsRead(taskId: string): Promise<void> {
  try {
    const unread = await invoke<number>(CMD.scheduleMarkTaskRunsRead, taskId)
    if (typeof unread === 'number') set({ scheduleUnread: unread })
  } catch {
    // Best-effort: the scheduled page still clears the badge when opened.
  }
}

/** In-flight accepts, so repeated scroll/click events don't double-fire the IPC. */
const acknowledging = new Set<string>()

async function acknowledgeReview(taskId: string): Promise<void> {
  const task = state.tasks.find((entry) => entry.id === taskId)
  if (task?.status !== 'review' || acknowledging.has(taskId)) return
  acknowledging.add(taskId)
  try {
    await acceptTask(taskId)
  } catch {
    // The task may have been reopened/cancelled underneath; nothing to clear.
  } finally {
    acknowledging.delete(taskId)
  }
}

/**
 * The user actually engaged with the open session (scrolled, clicked, typed).
 * The boot auto-select only put it on screen; this is the first real look, so
 * it consumes the unread bubble the same way clicking the row does.
 */
export function markTaskSeen(taskId: string): void {
  if (state.selectedTaskId !== taskId) return
  unseenAutoSelect = null
  void markTaskRead(taskId)
  void acknowledgeReview(taskId)
  void markTaskScheduleRunsRead(taskId)
}

export async function createTask(input: {
  workspaceId: string | null
  title: string
  goal: string
  model: { provider: string; model: string } | null
  mcpServerIds?: string[] | null
  permissionMode?: PermissionMode
  attachments?: PromptAttachment[]
  capabilities?: PromptCapability[]
}): Promise<Task> {
  const task = await invoke<Task>(CMD.createTask, input)
  unseenAutoSelect = null
  set({
    tasks: upsertTask(state.tasks, task),
    selectedTaskId: task.id,
    timelines: { ...state.timelines, [task.id]: [] },
  })
  return task
}

/** 计划模式：创建即开始编排（主进程 PlanService 自动推进）。 */
export async function createPlan(input: {
  workspaceId: string | null
  goal: string
  model?: ModelRef | null
  permissionMode?: PermissionMode
}): Promise<Task> {
  const task = await invoke<Task>(CMD.planCreate, input)
  unseenAutoSelect = null
  set({
    tasks: upsertTask(state.tasks, task),
    selectedTaskId: task.id,
    timelines: { ...state.timelines, [task.id]: [] },
  })
  return task
}

/** 目标模式：创建即开始多轮循环（主进程 GoalService 自动推进）。 */
export async function createGoal(input: {
  workspaceId: string | null
  goal: string
  model?: ModelRef | null
  permissionMode?: PermissionMode
  maxRounds?: number
}): Promise<Task> {
  const task = await invoke<Task>(CMD.goalCreate, input)
  unseenAutoSelect = null
  set({
    tasks: upsertTask(state.tasks, task),
    selectedTaskId: task.id,
    timelines: { ...state.timelines, [task.id]: [] },
  })
  return task
}

export async function startTask(taskId: string): Promise<void> {
  try {
    const task = await invoke<Task>(CMD.startTask, taskId)
    set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
  } catch (error) {
    set({ error: error instanceof Error ? error.message : String(error) })
  }
}

export async function sendPrompt(
  taskId: string,
  text: string,
  attachments: PromptAttachment[] = [],
  capabilities: PromptCapability[] = [],
): Promise<void> {
  const task = await invoke<Task>(CMD.sendPrompt, taskId, text, attachments, capabilities)
  if (unseenAutoSelect === taskId) unseenAutoSelect = null
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

/** Rewind a task to one of its user messages and resend it edited. */
export async function resendTask(
  taskId: string,
  seq: number,
  text: string,
  attachments: PromptAttachment[] = [],
  capabilities: PromptCapability[] = [],
): Promise<void> {
  const task = await invoke<Task>(CMD.resendTask, taskId, seq, text, attachments, capabilities)
  if (unseenAutoSelect === taskId) unseenAutoSelect = null
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

export type QueueAction =
  | { kind: 'edit'; text: string }
  | { kind: 'remove' }
  | { kind: 'move'; toIndex: number }

export async function updateQueue(
  taskId: string,
  queueId: string,
  action: QueueAction,
): Promise<void> {
  const task = await invoke<Task>(CMD.updateQueue, taskId, queueId, action)
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

/** Interrupt the running turn and send one queued message immediately. */
export async function steerQueued(taskId: string, queueId: string): Promise<void> {
  const task = await invoke<Task>(CMD.steerQueued, taskId, queueId)
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

/** Open the host file picker; `defaultPath` seeds the initial folder. Empty when the user cancels. */
export async function pickFiles(defaultPath?: string): Promise<string[]> {
  const paths = await invoke<unknown>(CMD.pickFiles, defaultPath)
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : []
}

export async function listSchedules(): Promise<Schedule[]> {
  const schedules = await invoke<Schedule[]>(CMD.scheduleList)
  set({ schedules })
  return schedules
}

export async function listScheduleRuns(scheduleId?: string): Promise<ScheduleRun[]> {
  return invoke<ScheduleRun[]>(CMD.scheduleListRuns, scheduleId ?? null)
}

export async function markScheduleRunsRead(ids?: string[]): Promise<void> {
  await invoke(CMD.scheduleMarkRunsRead, ids ?? null)
  if (!ids) set({ scheduleUnread: 0 })
}

export async function deleteSchedule(id: string): Promise<void> {
  await invoke(CMD.scheduleDelete, id)
}

export async function switchModel(
  taskId: string,
  model: { provider: string; model: string },
): Promise<void> {
  const task = await invoke<Task>(CMD.switchModel, taskId, model)
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

export async function setPermissionMode(
  taskId: string,
  mode: 'ask' | 'auto' | 'full',
): Promise<void> {
  const task = await invoke<Task>(CMD.setPermissionMode, taskId, mode)
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

export async function cancelTask(taskId: string): Promise<void> {
  const task = await invoke<Task>(CMD.cancelTask, taskId)
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

/** Ask the context guard to compress older history now (or once this turn settles). */
export async function requestCompact(taskId: string): Promise<void> {
  await invoke<Task>(CMD.requestCompact, taskId)
}

export async function acceptTask(taskId: string): Promise<void> {
  const task = await invoke<Task>(CMD.acceptTask, taskId)
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

export async function renameTask(taskId: string, title: string): Promise<void> {
  const task = await invoke<Task>(CMD.renameTask, taskId, title)
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

export async function archiveTask(taskId: string): Promise<void> {
  const task = await invoke<Task>(CMD.archiveTask, taskId)
  set({
    tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)),
    // An archived session leaves the list, so it cannot stay the open one.
    selectedTaskId: state.selectedTaskId === taskId ? null : state.selectedTaskId,
  })
}

export async function restoreTask(taskId: string): Promise<void> {
  const task = await invoke<Task>(CMD.restoreTask, taskId)
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

export async function pinTask(taskId: string, pinned: boolean): Promise<void> {
  const task = await invoke<Task>(CMD.pinTask, taskId, pinned)
  set({ tasks: state.tasks.map((entry) => (entry.id === task.id ? task : entry)) })
}

/** Clear a session's unread flag (viewing it, or explicitly marking it read). */
export async function markTaskRead(taskId: string): Promise<void> {
  const task = state.tasks.find((entry) => entry.id === taskId)
  if (!task?.unread) return
  try {
    const next = await invoke<Task>(CMD.markTaskRead, taskId)
    set({ tasks: state.tasks.map((entry) => (entry.id === next.id ? next : entry)) })
  } catch {
    // Best effort: unread is a hint, not a lock.
  }
}

/** Permanent, confirmed by the user beforehand. Leaves no row or log behind. */
export async function deleteTask(taskId: string): Promise<void> {
  await invoke(CMD.deleteTask, taskId)
  forgetTask(taskId)
}

/**
 * Archive or delete several sessions at once (the rail's 最近 batch mode).
 *
 * Runs one task at a time so a single failure leaves the rest untouched, and
 * applies each result to the store as it lands — the caller reports the errors.
 */
export async function batchSessions(
  taskIds: string[],
  action: 'archive' | 'delete',
): Promise<{ done: number; errors: string[] }> {
  const errors: string[] = []
  let done = 0
  for (const id of taskIds) {
    try {
      await (action === 'archive' ? archiveTask(id) : deleteTask(id))
      done += 1
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }
  return { done, errors }
}

/**
 * Copy the session's DSH log, workstation timeline and metadata into the
 * configured export folder. Thrown errors carry the reason the main process
 * refused (missing folder, unwritable path).
 */
export async function exportTrace(taskId: string): Promise<{
  dir: string
  files: string[]
  resources: number
  missing: string[]
}> {
  return invoke(CMD.exportTrace, taskId)
}

/**
 * Branch a session at one assistant reply (or the end when `fromMessageId` is
 * null). The new task starts parked with the inherited transcript; the caller
 * selects it right after.
 */
export async function branchTask(taskId: string, fromMessageId: string | null): Promise<Task> {
  const task = await invoke<Task>(CMD.branchTask, taskId, fromMessageId)
  set({
    tasks: upsertTask(state.tasks, task),
    selectedTaskId: task.id,
    timelines: { ...state.timelines, [task.id]: state.timelines[task.id] ?? [] },
  })
  return task
}

export async function decideApproval(id: string, decision: 'allow-once' | 'reject-once'): Promise<void> {
  await invoke(CMD.decideApproval, id, decision)
  set({ approvals: state.approvals.filter((entry) => entry.id !== id) })
}

export function clearError(): void {
  set({ error: null })
}