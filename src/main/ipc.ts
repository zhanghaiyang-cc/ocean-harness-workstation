/**
 * The IPC surface. Every command the renderer may call is declared here and
 * nowhere else; anything absent from this list is unreachable from the page.
 */
import { ipcMain, type BrowserWindow } from 'electron'

export interface IpcDeps {
  getWindow: () => BrowserWindow | null
  pickDirectory: () => Promise<string | null>
  pickDirectories: () => Promise<string[]>
  /** `defaultPath` seeds the dialog: a directory or an existing file path. */
  pickFiles: (defaultPath?: string) => Promise<string[]>
  revealPath: (path: string) => void
}

export const CMD = {
  ping: 'app:ping',
  pickDirectory: 'app:pickDirectory',
  pickDirectories: 'app:pickDirectories',
  pickFiles: 'app:pickFiles',
  revealPath: 'app:revealPath',
  /** Local image as a data URL, for composer thumbnails and the viewer. */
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
  /** Clipboard image bytes have no host path; stage them into a real file. */
  stagePastedImage: 'app:stagePastedImage',
  /** The user finished acting in the pane and wants the agent to continue. */
  handoffResume: 'handoff:resume',

  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  /** Relay a theme change to every window (main + OhChat). */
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
  setGeneral: 'settings:setGeneral',
  setCollaboration: 'settings:setCollaboration',
  collabStatus: 'collab:status',
  storageInfo: 'app:storageInfo',
  computerStatus: 'computer:status',
  computerPermission: 'computer:requestPermission',
  fullDiskAccessStatus: 'system:fullDiskAccessStatus',
  fullDiskAccessOpen: 'system:openFullDiskAccess',
  /** Absolute path of the effective default workspace; created on demand. */
  defaultWorkspace: 'app:defaultWorkspace',
  openExternal: 'app:openExternal',
  copyText: 'app:copyText',
  browserOpen: 'browser:open',
  browserBounds: 'browser:bounds',
  /** Apply or clear phone-mode device emulation on one browser pane. */
  browserDevice: 'browser:device',
  /** Snapshot the pane and hide it in one round trip, for panel drags. */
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
  /** Draft a commit message from the working tree with the default model. */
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
  listPlugins: 'plugin:list',
  removePlugin: 'plugin:remove',
  listShelf: 'shelf:list',
  setShelfBundle: 'shelf:set',
  listCommunityPlugins: 'shelf:community',
  installCommunityPlugin: 'shelf:install',
  listFavorites: 'shelf:favorites',
  toggleFavorite: 'shelf:toggleFavorite',

  memoryGet: 'memory:get',
  memorySync: 'memory:sync',
  memoryUpsert: 'memory:upsert',
  memoryDelete: 'memory:delete',
  memoryClear: 'memory:clear',

  workspaceMemoryGet: 'wsmemory:get',
  workspaceMemoryUpsert: 'wsmemory:upsert',
  workspaceMemoryDelete: 'wsmemory:delete',
  workspaceMemoryClear: 'wsmemory:clear',
  /** Move a server-side memory entry into a workspace's local memory. */
  memoryMoveToWorkspace: 'memory:moveToWorkspace',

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
  planArtifacts: 'plan:artifacts',
  planOpenArtifact: 'plan:openArtifact',

  goalCreate: 'goal:create',
  goalGateResolve: 'goal:gateResolve',
  goalResume: 'goal:resume',
  goalSetMaxRounds: 'goal:setMaxRounds',

  /** One directory level of the workspace tree. */
  fsList: 'fs:list',
  /** Size/kind/mtime of one file; decides which viewer the renderer opens. */
  fsStat: 'fs:stat',
  /** UTF-8 body of a text file, plus the mtime the editor must save against. */
  fsReadText: 'fs:readText',
  /** Overwrite a text file; refuses when the file changed since it was read. */
  fsWriteText: 'fs:writeText',
  /** Binary body as base64, for viewers that parse formats in the renderer. */
  fsReadBinary: 'fs:readBinary',
  /** Overwrite a binary file (a rewritten workbook), same mtime guard as text. */
  fsWriteBinary: 'fs:writeBinary',
  /** Write an annotated image next to its source (never over the original). */
  imageExport: 'image:export',
  /** Save-dialog export of an annotated image. */
  imageExportAs: 'image:exportAs',
  /** Open a file in the detached window (creating it on first use). */
  fileWindowOpen: 'filewin:open',
  /** The file the detached window should show; asked once on mount. */
  fileWindowState: 'filewin:state',
  /** The detached window saved a file: the main pane must refresh it. */
  fileWindowSaved: 'filewin:saved',
  /** The detached window hands its file back to the side panel. */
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

export function registerIpc(deps: IpcDeps): void {
  // `app:ping` is owned by the runtime module (kept here as a name only).
  ipcMain.handle(CMD.pickDirectory, () => deps.pickDirectory())
  ipcMain.handle(CMD.pickDirectories, () => deps.pickDirectories())
  ipcMain.handle(CMD.pickFiles, (_event, defaultPath: unknown) =>
    deps.pickFiles(typeof defaultPath === 'string' && defaultPath.length > 0 ? defaultPath : undefined),
  )
  ipcMain.handle(CMD.revealPath, (_event, path: unknown) => {
    if (typeof path === 'string' && path.length > 0) deps.revealPath(path)
  })
}

/** Push an event to the renderer. Centralized so the channel names stay in one place. */
export function broadcast(window: BrowserWindow | null, channel: string, payload: unknown): void {
  if (!window || window.isDestroyed()) return
  window.webContents.send(channel, payload)
}

export const EVT = {
  timeline: 'evt:timeline',
  timelineReset: 'evt:timelineReset',
  taskChanged: 'evt:taskChanged',
  /** A task was removed (locally or remotely via collaboration). */
  taskDeleted: 'evt:taskDeleted',
  approval: 'evt:approval',
  /** Live assistant-stream deltas from the tap plugin, before the message commits. */
  stream: 'evt:stream',
  browser: 'evt:browser',
  /** The agent opened a pane; the renderer must create and focus its tab. */
  agentPane: 'evt:agent-pane',
  /** The agent asked the user to act; the renderer shows the handoff banner. */
  handoff: 'evt:handoff',
  communityProgress: 'evt:communityProgress',
  communityUpdated: 'evt:communityUpdated',
  /** Live install progress for one community plugin, keyed by its spec. */
  pluginInstallProgress: 'evt:pluginInstallProgress',
  /** The schedule table changed (create/update/delete/toggle/advance). */
  scheduleChanged: 'evt:scheduleChanged',
  /** One run row changed status; the record page patches it in place. */
  scheduleRun: 'evt:scheduleRun',
  /** Unread finished-run badge count. */
  scheduleUnread: 'evt:scheduleUnread',
  /** A notification was clicked: open the schedule page on its task. */
  scheduleOpen: 'evt:scheduleOpen',
  /** 计划任务阶段/关口变化。 */
  plan: 'evt:plan',
  /** 登录态变化（登录、主动退出或主进程会话失效）。 */
  auth: 'evt:auth',
  /** 云端配置已载入本地（登录恢复/其他设备更新），页面需重新加载列表。 */
  configSynced: 'evt:configSynced',
  /** The detached window should show this file. */
  fileWindow: 'evt:filewin',
  /** Which file the detached window shows (null once it closes); the panel
   *  hides that file so it never shows the same document twice. */
  fileDetached: 'evt:fileDetached',
  /** The detached window hands its file back to the side panel. */
  fileReturn: 'evt:fileReturn',
  /** A file changed on disk: every view of it must reload. */
  fileChanged: 'evt:file-changed',
  /** A link should open in the built-in browser pane instead of the OS browser. */
  openLink: 'evt:open-link',
  /** Installer download progress while an update is being fetched. */
  updateProgress: 'evt:updateProgress',
  /** One backend SSE frame, pushed only to the OhChat window. */
  ohchatRun: 'evt:ohchatRun',
  /** Watch connection state for one run (connected/reconnecting/closed). */
  ohchatRunState: 'evt:ohchatRunState',
  /** Theme key changed in another window. */
  theme: 'evt:theme',
  /** One simulated-input marker for the transparent cursor overlay. */
  overlay: 'evt:overlay',
} as const