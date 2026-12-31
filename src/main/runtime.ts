/**
 * Composition root for the main process: wires storage, settings, secrets,
 * approvals and the task service, then exposes them over a fixed IPC surface.
 */
import { app, powerMonitor, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { CMD, EVT, broadcast, registerIpc } from './ipc.ts'
import type { AppSettings, FavoritePlugin, ModelRef, PermissionMode, PromptAttachment, PromptCapability, Schedule, ScheduleRule, Task, TimelineEvent, McpServerConfig } from '../shared/types.ts'
import { normalizeCapabilities } from '../shared/capabilities.ts'
import { parseDeviceRequest } from '../shared/devicePresets.ts'
import { foldersOf } from '../shared/types.ts'
import { ApprovalService } from './services/ApprovalService.ts'
import { AuthService, BACKEND_KEY_ENV } from './services/AuthService.ts'
import { recordRequest } from './services/ComputerPerformance.ts'
import { LocalRelayProxy } from './services/LocalRelayProxy.ts'
import { ToolMarket } from './services/ToolMarket.ts'
import { SkillPackages } from './services/SkillPackages.ts'
import { SkillMarket } from './services/SkillMarket.ts'
import { KnowledgeMarket } from './services/KnowledgeMarket.ts'
import { RemoteServers } from './services/RemoteServers.ts'
import { SecretStore } from './services/SecretStore.ts'
import { SettingsService, normalizePlan } from './services/SettingsService.ts'
import { TaskService } from './services/TaskService.ts'
import { CommunityIndexCache } from './services/DshCatalog.ts'
import { PluginFavorites } from './services/PluginFavorites.ts'
import { StreamBridge } from './services/StreamBridge.ts'
import { ensureStreamPlugin } from './services/StreamTapPlugin.ts'
import { MemoryBridge } from './services/MemoryBridge.ts'
import { MemoryService } from './services/MemoryService.ts'
import { CollaborationService, electronThumbnail } from './services/CollaborationService.ts'
import { ConfigSyncService, type ConflictChoice } from './services/ConfigSyncService.ts'
import { ensureMemoryPlugin } from './services/MemoryPlugin.ts'
import { WorkspaceMemoryStore } from './services/WorkspaceMemory.ts'
import { SCHEDULED_MEMORY_SCOPE, resolveMemoryWorkspaceId } from '../shared/workspaceMemory.ts'
import { normalizeBackendBase } from './services/BackendModels.ts'
import { DEFAULT_BUDGET, ensureBudgetPlugin } from './services/BudgetPlugin.ts'
import { DEFAULT_CONTEXT_GUARD, ensureContextGuardPlugin } from './services/ContextGuardPlugin.ts'
import * as browser from './services/EmbeddedBrowser.ts'
import * as terminal from './services/TerminalService.ts'
import { PaneBridge } from './services/PaneBridge.ts'
import { PaneRegistry } from './services/PaneRegistry.ts'
import { registerPaneTools } from './services/PaneTools.ts'
import { ComputerService } from './services/ComputerService.ts'
import { registerComputerTools } from './services/ComputerTools.ts'
import { CursorOverlay } from './services/CursorOverlay.ts'
import { HumanHandoff } from './services/HumanHandoff.ts'
import { stagePastedImage } from './services/PastedImage.ts'
import { ensureDefaultWorkspace, resolveDefaultWorkspaceRoot } from './services/DefaultWorkspace.ts'
import { readImageDataUrl } from './services/ImagePreview.ts'
import { FileAccess } from './services/files/FileAccess.ts'
import { registerFileProtocol } from './services/files/FileProtocol.ts'
import { ensureDeliverablePlugin } from './services/files/DeliverableTapPlugin.ts'
import { DeliverableBridge } from './services/files/DeliverableBridge.ts'
import { FileWindow, preloadPathFor } from './services/files/FileWindow.ts'
import { OhChatWindow } from './services/ohchat/OhChatWindow.ts'
import { OhChatService } from './services/ohchat/OhChatService.ts'
import type { OhChatSendInput } from '../shared/ohchat.ts'
import { defaultExportPath, writeExport } from './services/files/ImageExport.ts'
import {
  listDir,
  readText,
  resolveSafe,
  statFile,
  writeText,
  FileAccessError,
  MAX_BINARY_BYTES,
} from './services/files/FileService.ts'
import { ScheduleService } from './services/ScheduleService.ts'
import { PlanService } from './services/plan/PlanService.ts'
import { GoalService } from './services/goal/GoalService.ts'
import { createNotifier, ensureAppUserModelId } from './services/ScheduleNotify.ts'
import { encodeFsError } from '../shared/fileError.ts'

export interface Runtime {
  settings: SettingsService
  secrets: SecretStore
  auth: AuthService
  approvals: ApprovalService
  tasks: TaskService
  schedules: ScheduleService
  plans: PlanService
  shutdown: () => void
}

export function createRuntime(getWindow: () => BrowserWindow | null): Runtime {
  const dataDir = join(app.getPath('userData'), 'data')
  const settings = new SettingsService(dataDir)
  // Create the default workspace up front so the user can find it before the
  // first workspace-less session needs it. Failures stay non-fatal: a bad path
  // is reported when a task actually tries to use it.
  try {
    ensureDefaultWorkspace(resolveDefaultWorkspaceRoot(settings.read().general.workspaceRoot))
  } catch (error) {
    console.error('默认工作空间创建失败', error instanceof Error ? error.message : String(error))
  }
  const secrets = new SecretStore(dataDir)
  const auth = new AuthService(
    dataDir,
    settings,
    secrets,
    // Test hook only: point login at a local fake backend.
    process.env.WORKSTATION_BACKEND_URL || undefined,
  )
  // Loopback relay: DSH children receive a random local token and the proxy
  // re-signs every /v1 request through the device key.
  const relay = new LocalRelayProxy({
    client: auth.backendClient,
    onTiming: (id, timing) => recordRequest(tasks.activeSessionDir(id), timing),
    getBaseUrl: () => auth.backendRoot(),
    onAuthExpired: () => auth.handleAuthExpired(),
  })
  const relayReady = relay.start().catch((error: unknown) => {
    console.error('本地代理启动失败', error instanceof Error ? error.message : String(error))
  })
  auth.setRelay({
    baseUrl: () => relay.baseUrl(),
    ready: async () => {
      await relayReady
      return relay.baseUrl()
    },
  })
  const currentSettings = (): AppSettings => {
    const snapshot = settings.read()
    const relayBase = relay.baseUrl()
    if (!relayBase) return snapshot
    return {
      ...snapshot,
      providers: snapshot.providers.map((provider) =>
        provider.managed ? { ...provider, baseURL: relayBase } : provider,
      ),
    }
  }
  const resolveProviderCredential = (apiKeyEnv: string): string | undefined => {
    if (apiKeyEnv === BACKEND_KEY_ENV) return relay.token() || undefined
    if (apiKeyEnv === 'WORKSTATION_REFRESH_TOKEN' || apiKeyEnv === 'OH_DEVICE_PRIVATE_KEY') return undefined
    return secrets.get(apiKeyEnv)
  }
  const devicesKey = (): string => {
    const profile = auth.status()
    if (!profile) return ''
    return profile.userId || profile.apiKeyId
  }
  const relayBaseOrUndefined = (): string | undefined => relay.baseUrl() || undefined
  const skills = new SkillPackages(dataDir)
  const skillMarket = new SkillMarket(() => {
    const profile = auth.status()
    if (!profile) return null
    return {
      apiKeyId: devicesKey(),
      backendBase: profile.backendBase,
      key: relay.token(),
    }
  }, auth.backendClient)
  const remote = new RemoteServers(secrets)
  const market = new ToolMarket(dataDir, () => {
    const profile = auth.status()
    if (!profile) return null
    return {
      apiKeyId: devicesKey(),
      backendBase: profile.backendBase,
      key: relay.token(),
      mcpBase: relayBaseOrUndefined(),
    }
  }, auth.backendClient)
  const knowledge = new KnowledgeMarket(dataDir, () => {
    const profile = auth.status()
    if (!profile) return null
    return {
      apiKeyId: devicesKey(),
      backendBase: profile.backendBase,
      key: relay.token(),
      mcpBase: relayBaseOrUndefined(),
    }
  }, auth.backendClient)
  const approvals = new ApprovalService(10 * 60 * 1000, dataDir, (record) =>
    broadcast(getWindow(), EVT.approval, record),
  )
  const dshHome = join(app.getPath('userData'), 'dsh-home')
  // Parsed community index, persisted for a day so the tab opens instantly.
  const communityCache = new CommunityIndexCache(join(app.getPath('userData'), 'plugin-index-cache.json'))
  const favorites = new PluginFavorites(dataDir)
  // Built on first use: it reads app paths and the OS, both unavailable at import time.
  let updates: InstanceType<typeof import('./services/UpdateService.ts').UpdateService> | null = null

  // Built-in panel bridge: the agent drives panes the user can see. It is on by
  // default for every task; the user can opt a task out via mcpServerIds.
  const paneRegistry = new PaneRegistry()
  const paneBridge = new PaneBridge()
  const handoff = new HumanHandoff()
  // Live streaming sink: the tap plugin forwards per-token deltas here so the
  // renderer can show text/thoughts before ACP commits the whole message.
  // Declared before the task service: the deliverable sink grants file access
  // the moment a file is handed over, and that must work for the first task.
  const fileAccess = new FileAccess()
  const allWorkspaceFolders = (): string[] => {
    const folders = new Set<string>()
    for (const workspace of tasks.listWorkspaces()) {
      for (const folder of foldersOf(workspace)) folders.add(folder)
    }
    return [...folders]
  }

  const fileWindow = new FileWindow({
    preloadPath: preloadPathFor(__dirname),
    resolveRenderer: () =>
      process.env.ELECTRON_RENDERER_URL
        ? { url: process.env.ELECTRON_RENDERER_URL }
        : { file: join(__dirname, '../renderer/index.html') },
    // The panel and the detached window never show the same document: the
    // panel clears the file while it is out, and restores it on the way back.
    onDetachedChange: (path) => broadcast(getWindow(), EVT.fileDetached, { path }),
    onReturn: (path) => broadcast(getWindow(), EVT.fileReturn, { path }),
  })

  const ohChatWindow = new OhChatWindow({
    preloadPath: preloadPathFor(__dirname),
    resolveRenderer: () =>
      process.env.ELECTRON_RENDERER_URL
        ? { url: process.env.ELECTRON_RENDERER_URL }
        : { file: join(__dirname, '../renderer/index.html') },
    // Closing the window drops live streams; a run keeps going server-side and
    // is replayed from seq 0 when the window is opened again.
    onClosed: () => ohChat.stopAllWatches(),
  })
  const ohChat = new OhChatService({
    auth,
    emit: (channel, payload) => ohChatWindow.send(channel, payload),
  })

  const deliverableBridge = new DeliverableBridge()
  const deliverablePluginEntry = ensureDeliverablePlugin(dshHome)
  deliverableBridge.setSink((taskId, event) => {
    // A file outside every workspace folder (the agent may deliver from /tmp)
    // is granted individually, so the viewer can open it without widening the
    // directory allowlist.
    for (const file of event.files) fileAccess.allowFile(file.path)
    tasks.appendDeliverables(taskId, event.files, 'present')
  })

  const streamBridge = new StreamBridge()
  const streamPluginEntry = ensureStreamPlugin(dshHome)
  const budgetPluginEntry = ensureBudgetPlugin(dshHome)
  const contextGuardPluginEntry = ensureContextGuardPlugin(dshHome)

  // Long-term memory: like the stream tap, the plugin reports over a loopback
  // bridge and the service mirrors the cloud snapshot into a local file that the
  // prompt builder reads. It is independent of the stream sink on purpose.
  const memoryBridge = new MemoryBridge()
  const memoryService = new MemoryService({
    dataDir,
    client: auth.backendClient,
    credentials: () => {
      const profile = auth.status()
      if (!profile) return null
      return { base: normalizeBackendBase(profile.backendBase) }
    },
  })
  const memoryPluginEntry = ensureMemoryPlugin(dshHome)
  const workspaceMemory = new WorkspaceMemoryStore(dataDir)
  memoryBridge.setSink((taskId, payload) => {
    // Route each candidate: workspace-scoped ones stay local to the task's
    // bucket (its workspace, or the shared scheduled bucket for a
    // workspace-less scheduled task); everything else flows to the server-side
    // profile. A workspace-less one-off session has no bucket, so its
    // workspace candidates are dropped instead of polluting general memory.
    const task = tasks.getTask(taskId)
    const bucket = task ? resolveMemoryWorkspaceId(task) : null
    const userCandidates = payload.candidates.filter((c) => c.scope !== 'workspace')
    const localCandidates = payload.candidates.filter((c) => c.scope === 'workspace')
    if (bucket) {
      for (const candidate of localCandidates) workspaceMemory.add(bucket, candidate)
    }
    if (userCandidates.length === 0) return
    void memoryService.report(taskId, { ...payload, candidates: userCandidates })
  })
  streamBridge.setSink((taskId, event) => {
    // Budget signals become durable markers; they never enter the live preview.
    if (event.type === 'budget') {
      tasks.appendAuditMarker(taskId, event.level, event.text)
      if (event.kind === 'round-exhausted') tasks.noteGoalBudget(taskId)
      return
    }
    if (event.type === 'context') {
      if (event.op === 'prune') {
        const calls = event.calls > 0 ? event.calls : 0
        if (calls > 0) {
          tasks.appendAuditMarker(taskId, 'note', `已自动裁剪 ${calls} 条工具输出，释放约 ${Math.round(event.charsRemoved / 4)} tokens`)
        }
        return
      }
      if (event.op === 'usage') {
        tasks.appendContextUsage(taskId, { used: event.used, size: event.size, breakdown: event.breakdown })
        return
      }
      if (event.op === 'compact-done') {
        if (event.ok) {
          const tokens = event.shadowedTokens ? `，压缩约 ${Math.round(event.shadowedTokens)} tokens` : ''
          tasks.appendAuditMarker(taskId, 'note', `上下文压缩完成${tokens}`)
        } else {
          tasks.appendAuditMarker(taskId, 'warn', `上下文压缩未执行：${event.error ?? '未知原因'}`)
        }
        return
      }
      return
    }
    // Keep a main-process copy of the live text: if the turn dies mid-stream,
    // this is the only copy of what the model already showed.
    tasks.ingestStream(taskId, event)
    broadcast(getWindow(), EVT.stream, { taskId, event })
  })
  registerPaneTools(paneBridge, {
    registry: paneRegistry,
    getWindow,
    notifyPane: (payload) => broadcast(getWindow(), EVT.agentPane, payload),
    focusPane: (payload) => broadcast(getWindow(), EVT.agentPane, { ...payload, focus: true }),
    handoff,
    notifyHandoff: (state) => broadcast(getWindow(), EVT.handoff, state),
  })
  paneBridge.setAuditSink((taskId, tool, summary) => {
    tasks.appendAuditMarker(taskId, 'info', `浏览器工具 ${tool} · ${summary}`)
  })

  // System-level computer use: its own MCP bridge (`mcp__computer__*`), a
  // direct JSONL connection to the signed helper shipped in the dsh install,
  // and a click-through overlay that draws the simulated pointer on screen.
  const resolveRenderer = (): { url?: string; file?: string } =>
    process.env.ELECTRON_RENDERER_URL
      ? { url: process.env.ELECTRON_RENDERER_URL }
      : { file: join(__dirname, '../renderer/index.html') }
  const computerBridge = new PaneBridge('computer')
  const cursorOverlay = new CursorOverlay({ preloadPath: preloadPathFor(__dirname), resolveRenderer })
  const computerService = new ComputerService()
  registerComputerTools(computerBridge, { service: computerService, overlay: cursorOverlay })
  computerBridge.setAuditSink((taskId, tool, summary) => {
    tasks.appendAuditMarker(taskId, 'info', `电脑操作 ${tool}${summary ? ` · ${summary}` : ''}`)
  })

  // Local-only automatic tasks. Execution reuses TaskService, so the scheduler is
// constructed first and attached to the task service just below.
  ensureAppUserModelId()
  const schedules = new ScheduleService({
    dataDir,
    onChanged: (list) => broadcast(getWindow(), EVT.scheduleChanged, list),
    onRun: (run) => broadcast(getWindow(), EVT.scheduleRun, run),
    onUnread: (count) => broadcast(getWindow(), EVT.scheduleUnread, count),
    notify: createNotifier({ getWindow }),
    hasPendingApproval: (taskId) => approvals.list(taskId).some((record) => record.outcome === 'pending'),
  })

  // Cloud backup/restore of the five local-only config sections. Favorites,
  // market tools/knowledge/skills land above; schedules were just built.
  const confirmConfigChoice = async (message: string): Promise<ConflictChoice> => {
    const { dialog } = await import('electron')
    const options = {
      type: 'question' as const,
      noLink: true,
      message,
      detail: '选择「使用云端配置」会覆盖本机对应配置；选择本机侧不会上传到云端之外的任何地方。',
      buttons: ['使用云端配置', '保留本机配置', '暂不处理'],
      defaultId: 0,
      cancelId: 2,
    }
    const win = getWindow()
    const result = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
    if (result.response === 0) return 'cloud'
    if (result.response === 1) return 'local'
    return 'cancel'
  }
  const modelAvailable = (ref: ModelRef): boolean => {
    const provider = currentSettings().providers.find((entry) => entry.id === ref.provider)
    return !!provider && (provider.models ?? []).includes(ref.model)
  }
  const configSync = new ConfigSyncService({
    dataDir,
    auth: {
      status: () => auth.status(),
      backendClient: auth.backendClient,
    },
    favorites,
    schedules,
    skills,
    skillMarket,
    market,
    knowledge,
    localMcpServerIds: () => (settings.read().mcpServers ?? []).map((server) => server.id),
    modelAvailable,
    ensureRelayToken: async () => {
      await relayReady
      return relay.token() || undefined
    },
    confirm: confirmConfigChoice,
    onApplied: (skillsDone) => broadcast(getWindow(), EVT.configSynced, { at: Date.now(), skillsDone }),
    clientVersion: app.getVersion(),
    logger: (message, error) =>
      console.error(error === undefined ? message : `${message}: ${error instanceof Error ? error.message : String(error)}`),
  })

  // Collaboration: outbound WS to the backend so the same-account App can
  // operate this workstation. Declared before TaskService because the task
  // callbacks below reference it; they only fire after construction.
  const collaboration = new CollaborationService({
    dataDir,
    getSettings: () => currentSettings(),
    credentials: () => {
      const profile = auth.status()
      if (!profile) return null
      return { base: normalizeBackendBase(profile.backendBase) }
    },
    client: auth.backendClient,
    getWsTicket: () => auth.wsTicket(),
    tasks: {
      listWorkspaces: () => tasks.listWorkspaces(),
      listTasks: () => tasks.listTasks(),
      getTask: (id) => tasks.getTask(id),
      getTimeline: (id) => tasks.getTimeline(id),
      createTask: (input) => tasks.createTask(input),
      startTask: (id) => tasks.startTask(id),
      sendPrompt: (id, text) => tasks.sendPrompt(id, text),
      deleteTask: (id) => tasks.deleteTask(id),
      renameTask: (id, title) => tasks.renameTask(id, title),
      pinTask: (id, pinned) => tasks.pinTask(id, pinned),
      archiveTask: (id) => tasks.archiveTask(id),
      markTaskUnread: (id) => tasks.markTaskUnread(id),
      markTaskRead: (id) => tasks.markTaskRead(id),
      listModelChoices: () => tasks.listModelChoices(),
      isModelAllowed: (provider) => tasks.isProviderAllowed(provider),
    },
    makeThumbnail: electronThumbnail,
  })

  const tasks = new TaskService({
    dataDir,
    dshHome,
    getSettings: () => currentSettings(),
    resolveCredential: resolveProviderCredential,
    resolveRelayToken: () => relay.token() || undefined,
    relayBaseUrl: relayBaseOrUndefined,
    onTaskChanged: (task) => {
      broadcast(getWindow(), EVT.taskChanged, task)
      // Runs mirror the task they spawned; settling here needs no pull loop.
      schedules.onTaskChanged(task)
      collaboration.onTaskChanged(task)
    },
    onTaskDeleted: (taskId) => broadcast(getWindow(), EVT.taskDeleted, { taskId }),
    onTimeline: (taskId, events) => {
      broadcast(getWindow(), EVT.timeline, { taskId, events })
      collaboration.onTimeline(taskId, events)
    },
    onTimelineReset: (taskId, events) => broadcast(getWindow(), EVT.timelineReset, { taskId, events }),
    onApproval: (approval) => broadcast(getWindow(), EVT.approval, approval),
    askApproval: (approval) => approvals.request(approval),
    rejectApprovals: (taskId) => {
      for (const pending of approvals.list(taskId)) approvals.decide(pending.id, 'reject-once')
    },
    approveAll: (taskId) => {
      for (const pending of approvals.list(taskId)) approvals.decide(pending.id, 'allow-once')
    },
    paneBridgeEntries: (taskId) => {
      const entries: unknown[] = []
      if (paneBridge.started) entries.push(paneBridge.mcpServerEntry(paneBridge.mintToken(taskId)))
      if (computerBridge.started && currentSettings().general.computerControl) {
        entries.push(computerBridge.mcpServerEntry(computerBridge.mintToken(taskId)))
      }
      return entries
    },
    releasePaneBridge: (taskId) => {
      handoff.cancelTask(taskId)
      paneBridge.revokeTask(taskId)
      computerBridge.revokeTask(taskId)
      computerService.releaseTask(taskId)
      for (const tabId of paneRegistry.releaseTask(taskId)) {
        const win = getWindow()
        if (win) browser.closeBrowserTab(win, tabId)
      }
    },
    streamTap: (taskId) => {
      if (!streamBridge.started) return null
      return { pluginEntry: streamPluginEntry, url: streamBridge.urlFor(), token: streamBridge.mintToken(taskId) }
    },
    releaseStreamTap: (taskId) => streamBridge.revokeTask(taskId),
    budget: (taskId) => {
      if (!streamBridge.started) return null
      const isGoal = tasks.getTask(taskId)?.kind === 'goal'
      return {
        pluginEntry: budgetPluginEntry,
        url: streamBridge.urlFor(),
        token: streamBridge.mintToken(taskId),
        // Goal rounds are step-driven: the wall clock is only a hang backstop.
        config: isGoal
          ? { ...DEFAULT_BUDGET, goalMode: true, maxMinutes: 120, warnAtMinutes: 90 }
          : DEFAULT_BUDGET,
      }
    },
    releaseBudget: (taskId) => streamBridge.revokeTask(taskId),
    contextGuard: (taskId) => {
      if (!streamBridge.started) return null
      return {
        pluginEntry: contextGuardPluginEntry,
        url: streamBridge.urlFor(),
        token: streamBridge.mintToken(taskId),
        config: DEFAULT_CONTEXT_GUARD,
      }
    },
    releaseContextGuard: (taskId) => {
      streamBridge.clearCompact(taskId)
      streamBridge.revokeTask(taskId)
    },
    requestCompact: (taskId) => streamBridge.requestCompact(taskId),
    memoryTap: (taskId) => {
      if (!memoryBridge.started) return null
      return {
        pluginEntry: memoryPluginEntry,
        url: memoryBridge.urlFor(),
        token: memoryBridge.mintToken(taskId),
        maxContextChars: 6000,
      }
    },
    releaseMemoryTap: (taskId) => memoryBridge.revokeTask(taskId),
    extensionEntries: () => [...remote.entries(), ...market.entries(), ...knowledge.entries()],
    skillPrompt: () => skills.prompt(),
    knowledgePrompt: () => knowledge.prompt(),
    memoryText: () => memoryService.cachedText(),
    workspaceMemoryText: (workspaceId) => workspaceMemory.text(workspaceId),
    deliverableTap: (taskId) => {
      if (!deliverableBridge.started) return null
      return {
        pluginEntry: deliverablePluginEntry,
        url: deliverableBridge.urlFor(),
        token: deliverableBridge.mintToken(taskId),
      }
    },
    releaseDeliverableTap: (taskId) => deliverableBridge.revokeTask(taskId),
    grantFileAccess: (path) => fileAccess.allowFile(path),
  })

  auth.onSessionChange((profile) => {
    broadcast(getWindow(), EVT.auth, profile)
    if (!profile) {
      relay.resetToken()
    } else {
      void relay.start().catch(() => undefined)
    }
    collaboration.refresh()
    configSync.onSessionChange(profile)
  })

  const plans = new PlanService({
    plansRoot: app.getPath('userData'),
    getSettings: () => currentSettings(),
    resolveCredential: resolveProviderCredential,
    backendClient: auth.backendClient,
    backendBase: () => auth.apiBase(),
    tasks,
    onPlanChanged: (task) => broadcast(getWindow(), EVT.plan, task),
    trashDir: async (dir) => {
      const { shell } = await import('electron')
      await shell.trashItem(dir)
    },
  })

  const goals = new GoalService({ tasks })

  // The bridge must be listening before any session/new: dsh mounts MCP servers
  // with failOnStartupError, so a late bridge would fail the whole session.
  void paneBridge.start().catch((error: unknown) => {
    console.error('panel bridge 启动失败', error instanceof Error ? error.message : String(error))
  })
  void computerBridge.start().catch((error: unknown) => {
    console.error('computer bridge 启动失败', error instanceof Error ? error.message : String(error))
  })

  // The stream sink may fail without blocking anything: the plugin then cannot
  // connect and the app degrades to committed-only updates.
  void deliverableBridge.start().catch((error: unknown) => {
    console.error('交付文件通道启动失败', error instanceof Error ? error.message : error)
  })
  void streamBridge.start().catch((error: unknown) => {
    console.error('stream bridge 启动失败', error instanceof Error ? error.message : String(error))
  })

  // Same posture for memory: a dead bridge just means auto-extraction is off
  // for this session; manual memory management still works over IPC.
  void memoryBridge.start().catch((error: unknown) => {
    console.error('memory bridge 启动失败', error instanceof Error ? error.message : String(error))
  })
  void memoryService.sync().catch((error: unknown) => {
    console.error('memory sync 失败', error instanceof Error ? error.message : String(error))
  })
  if (auth.status()) void configSync.bootstrap()
  // Workspace memory files outlive a crashed delete; drop the orphans on boot.
  // The scheduled bucket is not a Workspace row, so keep it whitelisted.
  workspaceMemory.prune(
    new Set([...tasks.listWorkspaces().map((workspace) => workspace.id), SCHEDULED_MEMORY_SCOPE]),
  )

  // Fail closed: an approval nobody can answer must not wedge a restored task.
  approvals.expireAll()
  // Settle runs left mid-flight BEFORE recoverOnStartup rewrites task status,
  // so an interrupted run is not mistaken for a fresh failure event.
  schedules.reconcile(tasks.listTasks())
  tasks.recoverOnStartup()
  plans.recoverOnStartup()
  goals.recoverOnStartup()
  tasks.adoptOrphanApprovals(approvals.loadOrphans())

  // Scheduled execution is local: start the loop and refresh on wake, when the
  // machine may have slept through several slots.
  schedules.attach(tasks)
  schedules.start()
  collaboration.start()
  powerMonitor.on('resume', () => {
    schedules.wake()
    collaboration.wake()
  })
  powerMonitor.on('unlock-screen', () => {
    schedules.wake()
    collaboration.wake()
  })

  // Periodic stall sweep: a wedged child should not leave a task "running" forever.
  const sweep = setInterval(() => tasks.sweepStalled(), 60_000)
  sweep.unref?.()

  registerIpc({
    getWindow,
    pickDirectory: async () => {
      const { dialog } = await import('electron')
      const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
      return result.canceled ? null : (result.filePaths[0] ?? null)
    },
    pickDirectories: async () => {
      const { dialog } = await import('electron')
      const result = await dialog.showOpenDialog({
        properties: ['openDirectory', 'createDirectory', 'multiSelections'],
        title: '添加文件夹',
      })
      return result.canceled ? [] : result.filePaths
    },
    pickFiles: async (defaultPath?: string) => {
      const { dialog } = await import('electron')
      const result = await dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections'],
        title: '添加附件',
        ...(defaultPath ? { defaultPath } : {}),
      })
      return result.canceled ? [] : result.filePaths
    },
    revealPath: (path) => {
      const { shell } = require('electron') as typeof import('electron')
      shell.showItemInFolder(path)
    },
  })

  // ---- command handlers ----

  handle(CMD.ping, () => 'pong')

  handle(CMD.listWorkspaces, () => tasks.listWorkspaces())
  handle(CMD.addWorkspace, (_e, name: unknown, paths: unknown, options: unknown) => {
    if (typeof name !== 'string' || !isStringArray(paths)) throw new Error('参数错误')
    const opts = options as { icon?: unknown; color?: unknown } | undefined
    return tasks.addWorkspace(name, paths, {
      icon: typeof opts?.icon === 'string' ? opts.icon : undefined,
      color: typeof opts?.color === 'string' ? opts.color : undefined,
    })
  })
  handle(CMD.updateWorkspace, (_e, id: unknown, patch: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    const p = (patch ?? {}) as { name?: unknown; icon?: unknown; color?: unknown; paths?: unknown }
    return tasks.updateWorkspace(id, {
      name: typeof p.name === 'string' ? p.name : undefined,
      icon: typeof p.icon === 'string' ? p.icon : undefined,
      color: typeof p.color === 'string' ? p.color : undefined,
      paths: Array.isArray(p.paths) ? p.paths.filter((entry): entry is string => typeof entry === 'string') : undefined,
    })
  })
  handle(CMD.archiveWorkspace, (_e, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return tasks.archiveWorkspace(id)
  })
  handle(CMD.restoreWorkspace, (_e, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return tasks.restoreWorkspace(id)
  })
  handle(CMD.pinWorkspace, (_e, id: unknown, pinned: unknown) => {
    if (typeof id !== 'string' || typeof pinned !== 'boolean') throw new Error('参数错误')
    return tasks.pinWorkspace(id, pinned)
  })
  handle(CMD.deleteWorkspace, (_e, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    const result = tasks.deleteWorkspace(id)
    workspaceMemory.drop(id)
    return result
  })

  handle(CMD.listTasks, () => tasks.listTasks())
  handle(CMD.getTask, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return {
      task: tasks.getTask(taskId) ?? null,
      timeline: tasks.getTimeline(taskId),
    }
  })
  handle(CMD.createTask, (_e, input: unknown) => {
    const parsed = parseCreateTask(input)
    return tasks.createTask(parsed)
  })

  // ---- scheduled tasks ----
  handle(CMD.scheduleList, () => schedules.list())
  handle(CMD.scheduleListRuns, (_e, scheduleId: unknown) =>
    schedules.listRuns(typeof scheduleId === 'string' ? scheduleId : undefined),
  )
  handle(CMD.scheduleCreate, (_e, input: unknown) => {
    const created = schedules.create(parseSchedule(input))
    configSync.markDirty()
    return created
  })
  handle(CMD.scheduleUpdate, (_e, id: unknown, patch: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    const updated = schedules.update(id, parseSchedulePatch(patch))
    configSync.markDirty()
    return updated
  })
  handle(CMD.scheduleDelete, (_e, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    schedules.remove(id)
    configSync.markDirty()
  })
  handle(CMD.scheduleToggle, (_e, id: unknown, enabled: unknown) => {
    if (typeof id !== 'string' || typeof enabled !== 'boolean') throw new Error('参数错误')
    const updated = schedules.toggle(id, enabled)
    configSync.markDirty()
    return updated
  })
  handle(CMD.scheduleRunNow, (_e, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return schedules.runNow(id)
  })
  handle(CMD.scheduleMarkRunsRead, (_e, ids: unknown) => {
    const parsed = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : undefined
    return schedules.markRunsRead(parsed)
  })
  handle(CMD.scheduleMarkTaskRunsRead, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('参数错误')
    schedules.markRunsReadByTask(taskId)
    return schedules.unreadCount()
  })
  handle(CMD.schedulePreview, (_e, rule: unknown, validUntil: unknown) => {
    const parsed = parseScheduleRule(rule)
    const until = typeof validUntil === 'number' && Number.isFinite(validUntil) ? validUntil : null
    return schedules.preview(parsed, until)
  })
  handle(CMD.startTask, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return tasks.startTask(taskId)
  })
  handle(CMD.sendPrompt, (_e, taskId: unknown, text: unknown, attachments: unknown, capabilities: unknown) => {
    if (typeof taskId !== 'string' || typeof text !== 'string') throw new Error('参数错误')
    return tasks.sendPrompt(taskId, text, parseAttachments(attachments), normalizeCapabilities(capabilities))
  })
  handle(CMD.resendTask, (_e, taskId: unknown, seq: unknown, text: unknown, attachments: unknown, capabilities: unknown) => {
    if (typeof taskId !== 'string' || typeof seq !== 'number' || typeof text !== 'string') throw new Error('参数错误')
    return tasks.resendTask(taskId, seq, text, parseAttachments(attachments), normalizeCapabilities(capabilities))
  })
  handle(CMD.updateQueue, (_e, taskId: unknown, queueId: unknown, action: unknown) => {
    if (typeof taskId !== 'string' || typeof queueId !== 'string') throw new Error('参数错误')
    return tasks.updateQueue(taskId, queueId, parseQueueAction(action))
  })
  handle(CMD.steerQueued, (_e, taskId: unknown, queueId: unknown) => {
    if (typeof taskId !== 'string' || typeof queueId !== 'string') throw new Error('参数错误')
    return tasks.steerQueued(taskId, queueId)
  })
  handle(CMD.switchModel, (_e, taskId: unknown, model: unknown) => {
    if (typeof taskId !== 'string' || !isModelRef(model)) throw new Error('参数错误')
    return tasks.switchModel(taskId, model)
  })
  handle(CMD.setPermissionMode, (_e, taskId: unknown, mode: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    if (mode !== 'ask' && mode !== 'auto' && mode !== 'full') throw new Error('参数错误')
    return tasks.setPermissionMode(taskId, mode)
  })
  handle(CMD.cancelTask, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return tasks.cancelTask(taskId)
  })
  handle(CMD.requestCompact, async (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    await tasks.requestCompact(taskId)
    return tasks.getTask(taskId)
  })
  handle(CMD.acceptTask, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return tasks.acceptTask(taskId)
  })
  handle(CMD.sessionLogDir, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return tasks.sessionLogDir(taskId)
  })
  handle(CMD.continueTask, (_e, taskId: unknown, text: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return tasks.continueTask(taskId, typeof text === 'string' ? text : undefined)
  })
  handle(CMD.renameTask, (_e, taskId: unknown, title: unknown) => {
    if (typeof taskId !== 'string' || typeof title !== 'string') throw new Error('参数错误')
    return tasks.renameTask(taskId, title)
  })
  handle(CMD.archiveTask, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return tasks.archiveTask(taskId)
  })
  handle(CMD.restoreTask, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return tasks.restoreTask(taskId)
  })
  handle(CMD.pinTask, (_e, taskId: unknown, pinned: unknown) => {
    if (typeof taskId !== 'string' || typeof pinned !== 'boolean') throw new Error('参数错误')
    return tasks.pinTask(taskId, pinned)
  })
  handle(CMD.markTaskRead, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return tasks.markTaskRead(taskId)
  })
  handle(CMD.deleteTask, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    const task = tasks.getTask(taskId)
    if (task?.scheduleId) schedules.onTaskDeleted(task)
    return tasks.deleteTask(taskId)
  })
  handle(CMD.exportTrace, async (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    const task = tasks.getTask(taskId)
    if (!task) throw new Error(`任务不存在: ${taskId}`)
    const targetRoot = settings.read().general.exportTraceDir?.trim()
    if (!targetRoot) throw new Error('请先在 设置 · 通用 中配置 trace 导出目录')
    const { exportTaskTrace } = await import('./services/TraceExport.ts')
    const result = exportTaskTrace({
      task,
      dshLogDir: tasks.sessionLogDir(taskId),
      attachmentRoot: join(dshHome, 'attachments', 'v1'),
      timeline: tasks.getTimeline(taskId),
      targetRoot,
    })
    const { shell } = await import('electron')
    shell.showItemInFolder(join(result.dir, 'meta.json'))
    return result
  })

  handle(CMD.listApprovals, (_e, taskId: unknown) =>
    approvals.list(typeof taskId === 'string' ? taskId : undefined),
  )
  handle(CMD.branchTask, (_e, taskId: unknown, fromMessageId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    if (fromMessageId !== null && fromMessageId !== undefined && typeof fromMessageId !== 'string') {
      throw new Error('参数错误')
    }
    return tasks.branchTask(taskId, typeof fromMessageId === 'string' ? fromMessageId : null)
  })
  handle(CMD.modelChoices, () => tasks.listModelChoices())
  handle(CMD.decideApproval, (_e, id: unknown, decision: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    if (decision !== 'allow-once' && decision !== 'reject-once') throw new Error('参数错误')
    return approvals.decide(id, decision)
  })
  handle(CMD.handoffResume, (_e, waitToken: unknown) => {
    if (typeof waitToken !== 'string') throw new Error('参数错误')
    return handoff.resume(waitToken)
  })

  handle(CMD.getSettings, () => publicSettings(settings.read(), secrets))
  const textArg = (value: unknown): string => {
    if (typeof value !== 'string' || !value.trim()) throw new Error('参数错误')
    return value
  }
  const flagArg = (value: unknown): boolean => {
    if (typeof value !== 'boolean') throw new Error('开关参数错误')
    return value
  }
  handle(CMD.skillsList, () => skills.list())
  handle(CMD.skillsInstall, async (_e, source) => { await skills.install(textArg(source)); configSync.markDirty() })
  handle(CMD.skillsToggle, (_e, id, enabled) => { skills.toggle(textArg(id), flagArg(enabled)); configSync.markDirty() })
  handle(CMD.skillsRemove, (_e, id) => { skills.remove(textArg(id)); configSync.markDirty() })
  handle(CMD.skillsMarket, () => skillMarket.list())
  handle(CMD.skillsInstallMarket, async (_e, id) => {
    const target = textArg(id)
    const entry = (await skillMarket.list()).find((item) => item.id === target)
    if (!entry) throw new Error('技能已下架或未授权')
    await skills.install(entry.download_url, {
      upgrade: true,
      expectedSha256: entry.sha256,
      version: entry.version,
      market: { id: entry.id, slug: entry.slug || entry.name },
    })
    configSync.markDirty()
    return { id: entry.slug || entry.name, version: entry.version }
  })
  handle(CMD.remoteList, () => remote.list())
  handle(CMD.remoteImport, async (_e, json) => { await remote.importJson(textArg(json)) })
  handle(CMD.remoteToggle, (_e, id, enabled) => remote.toggle(textArg(id), flagArg(enabled)))
  handle(CMD.remoteRemove, (_e, id) => remote.remove(textArg(id)))
  handle(CMD.marketList, () => market.list())
  handle(CMD.marketToggle, async (_e, group, tool, enabled) => {
    await market.toggle(textArg(group), textArg(tool), flagArg(enabled))
    configSync.markDirty()
  })
  handle(CMD.marketSetGroup, async (_e, group, enabled) => {
    await market.setGroup(textArg(group), flagArg(enabled))
    configSync.markDirty()
  })
  handle(CMD.knowledgeList, () => knowledge.list())
  handle(CMD.knowledgeToggle, async (_e, id, enabled) => {
    await knowledge.toggle(textArg(id), flagArg(enabled))
    configSync.markDirty()
  })
  handle(CMD.authStatus, () => auth.status())
  handle(CMD.themeSet, (_e, key: unknown) => {
    if (typeof key !== 'string' || !key) return
    broadcast(getWindow(), EVT.theme, key)
    ohChatWindow.send(EVT.theme, key)
  })
  handle(CMD.authLogin, async (_e, account: unknown, password: unknown) => {
    // API Key login was removed: this channel now only accepts account + password.
    if (typeof account !== 'string' || typeof password !== 'string') {
      throw new Error('工作台已移除 API Key 登录，请使用账号密码登录')
    }
    const result = await auth.accountLogin(account, password)
    if (result.status === 'ok') collaboration.refresh()
    return result
  })
  handle(CMD.authLogout, () => {
    auth.logout()
    collaboration.refresh()
    return { profile: null }
  })
  handle(CMD.authRefresh, async () => auth.refresh())
  handle(CMD.authSendCode, (_e, email: unknown, scene: unknown) => {
    if (
      typeof email !== 'string' ||
      (scene !== 'register' && scene !== 'reset_password' && scene !== 'device_enroll')
    ) {
      throw new Error('参数错误')
    }
    return auth.sendCode(email, scene)
  })
  handle(CMD.authRegister, (_e, input: unknown) => {
    const data = (input ?? {}) as Record<string, unknown>
    if (typeof data.email !== 'string' || typeof data.code !== 'string' || typeof data.password !== 'string') {
      throw new Error('参数错误')
    }
    return auth
      .accountRegister({
        email: data.email,
        code: data.code,
        password: data.password,
        nickname: typeof data.nickname === 'string' ? data.nickname : '',
      })
      .then((result) => {
        collaboration.refresh()
        return result
      })
  })
  handle(CMD.authAccountLogin, async (_e, account: unknown, password: unknown) => {
    if (typeof account !== 'string' || typeof password !== 'string') throw new Error('参数错误')
    const result = await auth.accountLogin(account, password)
    if (result.status === 'ok') collaboration.refresh()
    return result
  })
  handle(CMD.authSendDeviceCode, (_e, enrollId: unknown) => {
    if (typeof enrollId !== 'string' || !enrollId.trim()) throw new Error('参数错误')
    return auth.sendDeviceCode(enrollId)
  })
  handle(CMD.authCompleteDeviceEnroll, async (_e, enrollId: unknown, code: unknown) => {
    if (typeof enrollId !== 'string' || typeof code !== 'string') throw new Error('参数错误')
    const result = await auth.completeDeviceEnroll(enrollId, code)
    collaboration.refresh()
    return result
  })
  handle(CMD.devicesList, () => auth.devicesList())
  handle(CMD.devicesRevoke, (_e, deviceId: unknown) => {
    if (typeof deviceId !== 'string' || !deviceId) throw new Error('参数错误')
    return auth.devicesRevoke(deviceId)
  })
  handle(CMD.devicesEvents, (_e, limit: unknown) => {
    const value = typeof limit === 'number' && Number.isFinite(limit) ? limit : 50
    return auth.devicesEvents(value)
  })
  handle(CMD.devicesRead, () => auth.devicesRead())
  handle(CMD.authResetPassword, (_e, email: unknown, code: unknown, newPassword: unknown) => {
    if (typeof email !== 'string' || typeof code !== 'string' || typeof newPassword !== 'string') {
      throw new Error('参数错误')
    }
    return auth.resetPassword(email, code, newPassword)
  })
  handle(CMD.authChangePassword, (_e, oldPassword: unknown, newPassword: unknown) => {
    if (typeof oldPassword !== 'string' || typeof newPassword !== 'string') throw new Error('参数错误')
    return auth.changePassword(oldPassword, newPassword)
  })
  handle(CMD.authSendCancelCode, () => auth.sendCancelCode())
  handle(CMD.authCancelAccount, async (_e, code: unknown) => {
    if (typeof code !== 'string' || !code.trim()) throw new Error('参数错误')
    const result = await auth.cancelAccount(code.trim())
    collaboration.refresh()
    return result
  })
  handle(CMD.authAccountMe, () => auth.accountMe())
  handle(CMD.updateSettings, (_e, patch: unknown) => {
    const incoming = patch as Partial<AppSettings>
    if (incoming.providers) {
      for (const provider of incoming.providers) settings.upsertProvider(provider)
    }
    if (incoming.defaultModel !== undefined) settings.setDefaultModel(incoming.defaultModel)
    if (incoming.mcpServers) settings.setMcpServers(incoming.mcpServers)
    if (incoming.nodePath !== undefined || incoming.dshHome !== undefined) {
      settings.setPaths({ nodePath: incoming.nodePath, dshHome: incoming.dshHome })
    }
    if (incoming.backendBase !== undefined) {
      settings.patch({ backendBase: incoming.backendBase })
    }
    if (incoming.plan !== undefined) {
      settings.patch({ plan: normalizePlan(incoming.plan) })
    }
    return publicSettings(settings.read(), secrets)
  })
  handle(CMD.removeProvider, (_e, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return publicSettings(settings.removeProvider(id), secrets)
  })
  handle(CMD.setSecret, (_e, key: unknown, value: unknown) => {
    if (typeof key !== 'string' || typeof value !== 'string') throw new Error('参数错误')
    secrets.set(key, value)
    return { hasKey: secrets.has(key) }
  })
  handle(CMD.setCollaboration, (_e, patch: unknown) => {
    const p = (patch ?? {}) as Record<string, unknown>
    const allowed: Record<string, boolean> = {}
    for (const key of ['enabled', 'allowCreateSession', 'allowDeleteSession', 'allowSendTask']) {
      if (typeof p[key] === 'boolean') allowed[key] = p[key] as boolean
    }
    const next = settings.setCollaboration(allowed)
    collaboration.refresh()
    return publicSettings(next, secrets)
  })
  handle(CMD.collabStatus, () => collaboration.status())
  handle(CMD.setGeneral, (_e, patch: unknown) => {
    const p = (patch ?? {}) as Record<string, unknown>
    const allowed: Record<string, unknown> = {}
    if (typeof p.language === 'string') allowed.language = p.language
    if (typeof p.fontScale === 'number') allowed.fontScale = Math.min(6, Math.max(1, Math.round(p.fontScale)))
    if (p.linkOpen === 'embedded' || p.linkOpen === 'external') allowed.linkOpen = p.linkOpen
    if (typeof p.workspaceRoot === 'string') allowed.workspaceRoot = p.workspaceRoot
    if (typeof p.exportTraceDir === 'string') allowed.exportTraceDir = p.exportTraceDir
    if (Array.isArray(p.extraWritableDirs)) {
      const dirs: string[] = []
      for (const entry of p.extraWritableDirs) {
        if (typeof entry !== 'string') continue
        const dir = entry.trim()
        if (dir && !dirs.includes(dir)) dirs.push(dir)
      }
      allowed.extraWritableDirs = dirs
    }
    if (typeof p.skillAutoUpdate === 'boolean') allowed.skillAutoUpdate = p.skillAutoUpdate
    if (typeof p.bundleAutoUpdate === 'boolean') allowed.bundleAutoUpdate = p.bundleAutoUpdate
    if (typeof p.computerControl === 'boolean') allowed.computerControl = p.computerControl
    const next = settings.setGeneral(allowed)
    // Materialize the (possibly new) default workspace immediately so the user
    // sees the folder they just pointed the app at.
    if (typeof allowed.workspaceRoot === 'string') {
      ensureDefaultWorkspace(resolveDefaultWorkspaceRoot(allowed.workspaceRoot))
    }
    return publicSettings(next, secrets)
  })
  handle(CMD.defaultWorkspace, () => {
    const root = ensureDefaultWorkspace(
      resolveDefaultWorkspaceRoot(settings.read().general.workspaceRoot),
    )
    return { root }
  })
  handle(CMD.storageInfo, async () => {
    const { getStorageInfo } = await import('./services/StorageInfo.ts')
    return getStorageInfo(dshHome)
  })
  handle(CMD.computerStatus, () => computerService.status())
  handle(CMD.computerPermission, (_e, permission: unknown) => {
    if (permission !== 'accessibility' && permission !== 'screenRecording') throw new Error('参数错误')
    return computerService.requestPermission(permission)
  })
  handle(CMD.fullDiskAccessStatus, async () => {
    const { fullDiskAccessStatus } = await import('./services/FullDiskAccess.ts')
    return fullDiskAccessStatus()
  })
  handle(CMD.fullDiskAccessOpen, async () => {
    const { openFullDiskAccessSettings } = await import('./services/FullDiskAccess.ts')
    await openFullDiskAccessSettings()
  })
  handle(CMD.openExternal, async (event, url: unknown) => {
    if (typeof url !== 'string') throw new Error('参数错误')
    // Honour the "link open" preference. Links rendered by MarkdownDoc call
    // this directly (with preventDefault), so the window-open handler in
    // index.ts never sees them — the routing decision must happen here too.
    // The detached file window has no side panel to show a tab in, so links
    // there always go to the OS browser, as its own window-open handler does.
    const main = getWindow()
    const fromMainWindow = main !== null && event.sender === main.webContents
    if (fromMainWindow && (settings.read().general.linkOpen ?? 'embedded') === 'embedded') {
      main.webContents.send(EVT.openLink, url)
      return
    }
    const { shell } = await import('electron')
    await shell.openExternal(url)
  })
  handle(CMD.copyText, async (_e, text: unknown) => {
    if (typeof text !== 'string') throw new Error('参数错误')
    const { clipboard } = await import('electron')
    clipboard.writeText(text)
  })
  handle(CMD.stagePastedImage, (_e, mimeType: unknown, bytes: unknown) => {
    if (typeof mimeType !== 'string' || bytes === null || bytes === undefined) {
      throw new Error('参数错误')
    }
    const data =
      bytes instanceof Uint8Array
        ? bytes
        : bytes instanceof ArrayBuffer
          ? new Uint8Array(bytes)
          : null
    if (!data) throw new Error('参数错误')
    return stagePastedImage(join(dataDir, 'pasted-images'), { bytes: data, mimeType })
  })
  handle(CMD.readImagePreview, (_e, path: unknown) => {
    if (typeof path !== 'string' || path.length === 0) throw new Error('参数错误')
    return readImageDataUrl(path)
  })

  // ---- file pane ----
  // The pane is session-scoped, but the allowlist is not: every workspace
  // folder stays readable so a detached window can outlive the session that
  // opened it. Deliverables outside the folders are granted one file at a time.
  registerFileProtocol(() => fileAccess.allow(allWorkspaceFolders()))
  const fileArg = (value: unknown): string => {
    if (typeof value !== 'string' || value.length === 0) throw new Error('参数错误')
    return value
  }
  handle(CMD.fsList, (_e, dir: unknown, showIgnored: unknown) =>
    listDir(fileArg(dir), fileAccess.allow(allWorkspaceFolders()), { showIgnored: showIgnored === true }),
  )
  handle(CMD.fsStat, (_e, path: unknown) => statFile(fileArg(path), fileAccess.allow(allWorkspaceFolders())))
  handle(CMD.fsReadText, (_e, path: unknown) => readText(fileArg(path), fileAccess.allow(allWorkspaceFolders())))
  handle(CMD.fsWriteText, (_e, path: unknown, content: unknown, expectedMtime: unknown) => {
    if (typeof content !== 'string') throw new Error('参数错误')
    const mtime = typeof expectedMtime === 'number' ? expectedMtime : undefined
    const target = fileArg(path)
    const result = writeText(target, fileAccess.allow(allWorkspaceFolders()), content, mtime)
    // The other view of this file (panel or detached window) may be showing a
    // stale body; tell both so neither silently overwrites the new content.
    broadcast(getWindow(), EVT.fileChanged, { path: target })
    fileWindow.webContents?.send(EVT.fileChanged, { path: target })
    return result
  })
  handle(CMD.fsReadBinary, (_e, path: unknown) => {
    const real = resolveSafe(fileArg(path), fileAccess.allow(allWorkspaceFolders()))
    const info = statSync(real)
    if (!info.isFile()) throw new Error('不是普通文件')
    if (info.size > MAX_BINARY_BYTES) throw new Error('文件过大，无法载入')
    return { base64: readFileSync(real).toString('base64'), size: info.size, mtime: info.mtimeMs }
  })
  handle(CMD.fsWriteBinary, (_e, path: unknown, base64: unknown, expectedMtime: unknown) => {
    if (typeof base64 !== 'string') throw new Error('参数错误')
    const target = fileArg(path)
    const allow = fileAccess.allow(allWorkspaceFolders())
    const real = resolveSafe(target, allow)
    const info = statSync(real)
    if (!info.isFile()) throw new Error('不是普通文件')
    if (typeof expectedMtime === 'number' && Math.abs(info.mtimeMs - expectedMtime) > 1) {
      throw new Error('文件已被外部修改，请重新载入后再保存')
    }
    const bytes = Buffer.from(base64, 'base64')
    if (bytes.byteLength > MAX_BINARY_BYTES) throw new Error('文件过大，无法保存')
    writeFileSync(real, bytes)
    const next = statSync(real)
    broadcast(getWindow(), EVT.fileChanged, { path: target })
    fileWindow.webContents?.send(EVT.fileChanged, { path: target })
    return { mtime: next.mtimeMs }
  })
  const exportBytes = (value: unknown): Uint8Array => {
    if (!Array.isArray(value)) throw new Error('参数错误')
    return Uint8Array.from(value as number[])
  }
  handle(CMD.fileWindowOpen, async (_e, path: unknown) => {
    // Open only what the allowlist already accepts: a detached window must not
    // become a way to read a path the pane would refuse. The resolved path is
    // what the window keeps, so it matches the canonical path the panel stats
    // (a `/var` vs `/private/var` symlink would otherwise look like a
    // different file and the two views would both show it).
    const real = resolveSafe(fileArg(path), fileAccess.allow(allWorkspaceFolders()))
    await fileWindow.open(real)
  })
  handle(CMD.fileWindowState, () => ({ path: fileWindow.openPath }))

  handle(CMD.ohchatOpen, () => ohChatWindow.open())
  handle(CMD.ohchatBootstrap, () => ohChat.bootstrap())
  handle(CMD.ohchatSessions, (_e, offset: unknown, limit: unknown) =>
    ohChat.sessions(intArg(offset, 0), intArg(limit, 50)),
  )
  handle(CMD.ohchatMessages, (_e, sessionId: unknown, offset: unknown, limit: unknown) =>
    ohChat.messages(strArg(sessionId), intArg(offset, 0), intArg(limit, 50)),
  )
  handle(CMD.ohchatAgents, () => ohChat.agents())
  handle(CMD.ohchatRoles, (_e, agentId: unknown) => ohChat.roles(strArg(agentId)))
  handle(CMD.ohchatRename, (_e, sessionId: unknown, title: unknown) =>
    ohChat.rename(strArg(sessionId), strArg(title)),
  )
  handle(CMD.ohchatPin, (_e, sessionId: unknown, pinned: unknown) =>
    ohChat.pin(strArg(sessionId), pinned === true),
  )
  handle(CMD.ohchatDelete, (_e, sessionId: unknown) => ohChat.delete(strArg(sessionId)))
  handle(CMD.ohchatBatchDelete, (_e, sessionIds: unknown) =>
    ohChat.batchDelete(strListArg(sessionIds)),
  )
  handle(CMD.ohchatSend, (_e, input: unknown) => ohChat.send(parseOhChatSend(input)))
  handle(CMD.ohchatCancel, (_e, runId: unknown) => ohChat.cancel(strArg(runId)))
  handle(CMD.ohchatResume, (_e, runId: unknown, sessionId: unknown, lastSeq: unknown) =>
    ohChat.resume(strArg(runId), strArg(sessionId), intArg(lastSeq, 0)),
  )
  handle(CMD.ohchatStopWatch, (_e, runId: unknown) => ohChat.stopWatch(strArg(runId)))
  handle(CMD.ohchatUpload, async () => {
    const { dialog } = await import('electron')
    const result = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
      title: '添加附件',
    })
    if (result.canceled || result.filePaths.length === 0) return []
    return ohChat.upload(result.filePaths)
  })
  handle(CMD.ohchatReveal, (_e, vaultIds: unknown) => ohChat.reveal(strListArg(vaultIds)))
  handle(CMD.ohchatResignUrls, (_e, keys: unknown) => ohChat.resignUrls(strListArg(keys)))
  handle(CMD.ohchatMedia, (_e, url: unknown) => ohChat.mediaDataUrl(strArg(url)))
  handle(CMD.fileWindowReturn, (_e, path: unknown) => {
    fileWindow.handBack(fileArg(path))
  })

  handle(CMD.imageExport, (_e, path: unknown, bytes: unknown) =>
    writeExport(fileArg(path), fileAccess.allow(allWorkspaceFolders()), exportBytes(bytes)),
  )
  handle(CMD.imageExportAs, async (_e, path: unknown, bytes: unknown) => {
    const source = fileArg(path)
    const { dialog } = await import('electron')
    const result = await dialog.showSaveDialog({
      title: '保存标注图片',
      defaultPath: defaultExportPath(source),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    })
    if (result.canceled || !result.filePath) throw new Error('已取消')
    return writeExport(source, fileAccess.allow(allWorkspaceFolders()), exportBytes(bytes), result.filePath)
  })

  browser.setBrowserEvents((event) => broadcast(getWindow(), EVT.browser, event))
  handle(CMD.browserOpen, (_e, id: unknown, url: unknown, device: unknown) => {
    const win = getWindow()
    if (!win) throw new Error('窗口未就绪')
    const paneId = typeof id === 'string' && id ? id : 'b1'
    // A pane the renderer opens by hand belongs to the user, so agent tools
    // must be able to recognize and refuse it.
    if (!paneId.startsWith('agent_')) paneRegistry.adoptUserPane(paneId)
    const parsed = device === undefined || device === null ? null : parseDeviceRequest(device)
    return browser.openBrowser(
      win,
      paneId,
      typeof url === 'string' ? url : '',
      parsed === undefined ? null : parsed,
    )
  })
  handle(CMD.browserDevice, async (_e, id: unknown, config: unknown, shouldReload: unknown) => {
    const win = getWindow()
    if (!win) return { ok: false, error: '窗口未就绪' }
    if (typeof id !== 'string' || !id) return { ok: false, error: '参数错误' }
    const parsed = parseDeviceRequest(config)
    if (parsed === undefined) return { ok: false, error: '设备配置无效' }
    return browser.applyDevice(win, id, parsed, {
      reload: shouldReload === true || parsed?.reload === true,
    })
  })
  handle(CMD.browserBounds, (_e, id: unknown, rect: unknown) => {
    const win = getWindow()
    if (!win || typeof id !== 'string') return
    if (rect === null) {
      browser.setBrowserBounds(win, id, null)
      return
    }
    const r = rect as { x: number; y: number; width: number; height: number }
    if (typeof r?.x === 'number' && typeof r?.width === 'number') browser.setBrowserBounds(win, id, r)
  })
  handle(CMD.browserFreeze, (_e, id: unknown) => {
    if (typeof id !== 'string' || !id) return null
    return browser.freezePane(id)
  })
  handle(CMD.browserReload, (_e, id: unknown) => {
    if (typeof id === 'string' && id) browser.reloadPane(id)
  })
  handle(CMD.browserClose, (_e, id: unknown) => {
    const win = getWindow()
    if (!win) return
    if (typeof id === 'string' && id) {
      browser.closeBrowserTab(win, id)
      paneRegistry.release(id)
    } else {
      browser.closeAllBrowsers(win)
      paneRegistry.clear()
    }
  })
  const gitPath = (path: unknown): string => {
    if (typeof path !== 'string' || path.length === 0) throw new Error('参数错误')
    return path
  }
  handle(CMD.gitStatus, async (_e, path: unknown) => {
    const { gitStatus } = await import('./services/GitGraph.ts')
    return gitStatus(gitPath(path))
  })
  handle(CMD.gitBranches, async (_e, path: unknown) => {
    const { gitBranches } = await import('./services/GitGraph.ts')
    return gitBranches(gitPath(path))
  })
  handle(CMD.gitRefs, async (_e, path: unknown) => {
    const { gitRefs } = await import('./services/GitGraph.ts')
    return gitRefs(gitPath(path))
  })
  handle(CMD.gitCommits, async (_e, path: unknown, branches: unknown) => {
    const { gitCommits } = await import('./services/GitGraph.ts')
    const list = Array.isArray(branches) ? branches.filter((b): b is string => typeof b === 'string') : null
    return gitCommits(gitPath(path), list)
  })
  handle(CMD.gitCheckout, async (_e, path: unknown, branch: unknown) => {
    const { gitCheckout } = await import('./services/GitGraph.ts')
    return gitCheckout(gitPath(path), typeof branch === 'string' ? branch : '')
  })
  handle(CMD.gitCreateBranch, async (_e, path: unknown, branch: unknown) => {
    const { gitCreateBranch } = await import('./services/GitGraph.ts')
    return gitCreateBranch(gitPath(path), typeof branch === 'string' ? branch : '')
  })
  handle(CMD.gitCommit, async (_e, path: unknown, message: unknown, includeUnstaged: unknown) => {
    const folder = gitPath(path)
    const { gitCommit, gitCommitDigest } = await import('./services/GitGraph.ts')
    const include = includeUnstaged === true
    let text = typeof message === 'string' ? message.trim() : ''
    // 说明留空 = 让 AI 读当前改动生成，与输入框提示一致。
    if (!text) {
      const { generateCommitMessage } = await import('./services/CommitMessage.ts')
      const digest = await gitCommitDigest(folder, !include)
      const generated = await generateCommitMessage(
        {
          getSettings: () => currentSettings(),
          resolveCredential: resolveProviderCredential,
          backendClient: auth.backendClient,
          backendBase: () => auth.apiBase(),
        },
        digest,
      )
      if (!generated.ok || !generated.message) {
        return { ok: false, error: generated.error ?? '生成提交说明失败' }
      }
      text = generated.message
    }
    const result = await gitCommit(folder, text, include)
    return { ...result, message: text }
  })
  handle(CMD.gitGenerateCommitMessage, async (_e, path: unknown, includeUnstaged: unknown) => {
    const { gitCommitDigest } = await import('./services/GitGraph.ts')
    const { generateCommitMessage } = await import('./services/CommitMessage.ts')
    const digest = await gitCommitDigest(gitPath(path), includeUnstaged !== true)
    return generateCommitMessage(
      {
        getSettings: () => currentSettings(),
        resolveCredential: resolveProviderCredential,
        backendClient: auth.backendClient,
        backendBase: () => auth.apiBase(),
      },
      digest,
    )
  })
  handle(CMD.gitPush, async (_e, path: unknown) => {
    const { gitPush } = await import('./services/GitGraph.ts')
    return gitPush(gitPath(path))
  })
  handle(CMD.gitCommitDetail, async (_e, path: unknown, hash: unknown) => {
    const { gitCommitDetail } = await import('./services/GitGraph.ts')
    return gitCommitDetail(gitPath(path), typeof hash === 'string' ? hash : '')
  })
  handle(CMD.gitWorkingChanges, async (_e, path: unknown) => {
    const { gitWorkingChanges } = await import('./services/GitGraph.ts')
    return gitWorkingChanges(gitPath(path))
  })
  handle(CMD.gitDiff, async (_e, path: unknown, filePath: unknown, hash: unknown) => {
    const { gitDiff } = await import('./services/GitGraph.ts')
    return gitDiff(gitPath(path), typeof filePath === 'string' ? filePath : '', typeof hash === 'string' ? hash : null)
  })
  handle(CMD.terminalOpen, (_e, cwd: unknown) =>
    terminal.createTerminal(getWindow, typeof cwd === 'string' ? cwd : undefined),
  )
  handle(CMD.terminalBuffer, (_e, id: unknown) =>
    typeof id === 'string' ? terminal.terminalBuffer(id) : '',
  )
  handle(CMD.terminalWrite, (_e, id: unknown, data: unknown) => {
    if (typeof id === 'string' && typeof data === 'string') terminal.writeTerminal(id, data)
  })
  handle(CMD.terminalResize, (_e, id: unknown, cols: unknown, rows: unknown) => {
    if (typeof id === 'string' && typeof cols === 'number' && typeof rows === 'number') {
      terminal.resizeTerminal(id, cols, rows)
    }
  })
  handle(CMD.terminalClose, (_e, id: unknown) => {
    if (typeof id === 'string') terminal.closeTerminal(id)
  })
  handle(CMD.testConnection, () => tasks.testConnection())
  handle(CMD.deleteSecret, (_e, key: unknown) => {
    if (typeof key !== 'string') throw new Error('参数错误')
    secrets.delete(key)
    return { hasKey: false }
  })

  handle(CMD.listPlugins, async () => {
    const { listPlugins, orphanBundles, pruneProfileBundles } = await import('./services/DshPlugins.ts')
    const { scopeDirOf } = await import('./services/DshCatalog.ts')
    const { DSH_ENTRY } = await import('./acp/DshLauncher.ts')
    const scopeDir = scopeDirOf(DSH_ENTRY)
    // Heal names left behind by an out-of-band removal so the page and dsh's own
    // boot view agree; a running task keeps the old child either way.
    pruneProfileBundles(dshHome, orphanBundles(dshHome, scopeDir))
    return listPlugins(dshHome, scopeDir)
  })
  handle(CMD.removePlugin, async (_e, name: unknown) => {
    if (typeof name !== 'string') throw new Error('参数错误')
    // A removal rewrites the profile pnpm tree; running children hold it open.
    // Refuse instead of corrupting sessions mid-run — the user can retry after.
    if (tasks.listTasks().some((task) => task.status === 'running')) {
      throw new Error('有任务正在运行，先等它结束或叫停后再卸载插件')
    }
    const { removePlugin, orphanBundles, pruneProfileBundles } = await import('./services/DshPlugins.ts')
    const { scopeDirOf } = await import('./services/DshCatalog.ts')
    const { DSH_ENTRY } = await import('./acp/DshLauncher.ts')
    const result = await removePlugin(dshHome, name, settings.read().nodePath)
    if (!result.ok) {
      throw new Error(result.output || 'dsh plugin remove 失败')
    }
    // dsh plugin remove normally drops the name from bundles as well; prune
    // anyway so a dependency-only removal cannot leave a ghost in the list.
    pruneProfileBundles(dshHome, orphanBundles(dshHome, scopeDirOf(DSH_ENTRY)))
    return { ok: true }
  })

  handle(CMD.listShelf, async () => {
    const { buildShelf, scopeDirOf } = await import('./services/DshCatalog.ts')
    const { readProfileBundles, orphanBundles, pruneProfileBundles } = await import('./services/DshPlugins.ts')
    const { DSH_ENTRY } = await import('./acp/DshLauncher.ts')
    const scopeDir = scopeDirOf(DSH_ENTRY)
    pruneProfileBundles(dshHome, orphanBundles(dshHome, scopeDir))
    return buildShelf(scopeDir, readProfileBundles(dshHome))
  })
  handle(CMD.setShelfBundle, async (_e, name: unknown, on: unknown) => {
    if (typeof name !== 'string' || typeof on !== 'boolean') throw new Error('参数错误')
    // Editing bundles while a task runs would desync that task's live child from
    // the profile on disk; the change applies to the next start/resume instead.
    if (tasks.listTasks().some((task) => task.status === 'running')) {
      throw new Error('有任务正在运行，先等它结束或叫停后再安装/停用插件')
    }
    const { withBundleSelection, buildShelf, scopeDirOf } = await import('./services/DshCatalog.ts')
    const { readProfileBundles, writeProfileBundles } = await import('./services/DshPlugins.ts')
    const { DSH_ENTRY } = await import('./acp/DshLauncher.ts')
    const next = withBundleSelection(readProfileBundles(dshHome), name, on)
    writeProfileBundles(dshHome, next)
    // Return the refreshed shelf so the renderer re-renders every card at once.
    return buildShelf(scopeDirOf(DSH_ENTRY), next)
  })

  handle(CMD.listCommunityPlugins, async (event) => {
    const { listPlugins } = await import('./services/DshPlugins.ts')
    // Same source as the installed list, so a pruned ghost never reports as
    // installed here after it vanished from that page.
    const installed = new Set(listPlugins(dshHome).map((row) => row.name))
    const starred = new Set(favorites.list().map((row) => row.name))
    const mark = (rows: { name: string }[]): unknown[] =>
      rows.map((row) => ({ ...row, installed: installed.has(row.name), starred: starred.has(row.name) }))
    const send = (channel: string, payload?: unknown): void => {
      if (!event.sender.isDestroyed()) event.sender.send(channel, payload)
    }

    // Cold cache: stream download progress so the page shows a real bar.
    const { plugins, stale, refreshed } = await communityCache.get((progress) => {
      send(EVT.communityProgress, progress)
    })
    if (refreshed) {
      // Stale copy was served; tell the page when newer data has landed.
      void refreshed.then(() => send(EVT.communityUpdated))
    }
    return { plugins: mark(plugins), stale }
  })
  handle(CMD.installCommunityPlugin, async (event, spec: unknown, meta: unknown) => {
    if (typeof spec !== 'string') throw new Error('参数错误')
    // pnpm rewrites the profile tree; a running child holds it open.
    if (tasks.listTasks().some((task) => task.status === 'running')) {
      throw new Error('有任务正在运行，先等它结束或叫停后再安装插件')
    }
    const { installPlugin } = await import('./services/DshPlugins.ts')
    const send = (payload: unknown): void => {
      if (!event.sender.isDestroyed()) event.sender.send(EVT.pluginInstallProgress, payload)
    }
    const info = (meta ?? {}) as { name?: unknown; version?: unknown }
    const result = await installPlugin(
      dshHome,
      spec,
      settings.read().nodePath,
      undefined,
      (progress) => send(progress),
      {
        name: typeof info.name === 'string' ? info.name : undefined,
        version: typeof info.version === 'string' ? info.version : undefined,
      },
    )
    if (!result.ok) throw new Error(result.errorSummary || result.output || 'dsh plugin add 失败')
    return { ok: true }
  })

  handle(CMD.listFavorites, () => favorites.list())
  handle(CMD.memoryGet, async () => memoryService.sync())
  handle(CMD.memorySync, async () => memoryService.sync())
  handle(CMD.memoryUpsert, async (_e, content: unknown, category: unknown, memoryId: unknown) => {
    if (typeof content !== 'string') throw new Error('参数错误')
    const cat = typeof category === 'string' && category ? category : 'none'
    const id = typeof memoryId === 'string' && memoryId ? memoryId : undefined
    return memoryService.upsert(content, cat, id)
  })
  handle(CMD.memoryDelete, async (_e, memoryId: unknown) => {
    if (typeof memoryId !== 'string' || !memoryId) throw new Error('参数错误')
    return memoryService.remove(memoryId)
  })
  handle(CMD.memoryClear, async () => memoryService.clear())

  handle(CMD.workspaceMemoryGet, (_e, workspaceId: unknown) => {
    if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('参数错误')
    return workspaceMemory.list(workspaceId)
  })
  handle(CMD.workspaceMemoryUpsert, (_e, workspaceId: unknown, content: unknown, itemId: unknown) => {
    if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('参数错误')
    if (typeof content !== 'string') throw new Error('参数错误')
    const id = typeof itemId === 'string' && itemId ? itemId : undefined
    return workspaceMemory.upsert(workspaceId, content, id)
  })
  handle(CMD.workspaceMemoryDelete, (_e, workspaceId: unknown, itemId: unknown) => {
    if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('参数错误')
    if (typeof itemId !== 'string' || !itemId) throw new Error('参数错误')
    return workspaceMemory.remove(workspaceId, itemId)
  })
  handle(CMD.workspaceMemoryClear, (_e, workspaceId: unknown) => {
    if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('参数错误')
    return workspaceMemory.clear(workspaceId)
  })
  handle(CMD.memoryMoveToWorkspace, async (_e, workspaceId: unknown, memoryId: unknown) => {
    if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('参数错误')
    if (typeof memoryId !== 'string' || !memoryId) throw new Error('参数错误')
    // Read the entry from the server snapshot, write it into the workspace, then
    // delete it server-side. A failed delete keeps the server copy (safer).
    const current = await memoryService.sync()
    const entry = current.items.find((item) => item.id === memoryId)
    if (!entry) throw new Error('记忆不存在')
    workspaceMemory.upsert(workspaceId, entry.content)
    return memoryService.remove(memoryId)
  })
  handle(CMD.toggleFavorite, (_e, entry: unknown) => {
    if (!entry || typeof entry !== 'object') throw new Error('参数错误')
    const value = entry as Record<string, unknown>
    if (typeof value.name !== 'string' || !value.name) throw new Error('参数错误')
    const source = value.source === 'store' ? 'store' : 'community'
    const snapshot: FavoritePlugin = {
      name: value.name,
      title: typeof value.title === 'string' ? value.title : value.name,
      description: typeof value.description === 'string' ? value.description : '',
      icon: typeof value.icon === 'string' ? value.icon : null,
      author: typeof value.author === 'string' ? value.author : null,
      homepage: typeof value.homepage === 'string' ? value.homepage : null,
      repository: typeof value.repository === 'string' ? value.repository : null,
      // Store bundles have no pnpm spec; only community rows carry one.
      installSpec: source === 'store' ? null : typeof value.installSpec === 'string' ? value.installSpec : value.name,
      version: typeof value.version === 'string' ? value.version : null,
      stars: typeof value.stars === 'number' ? value.stars : null,
      starredAt: Date.now(),
      source,
      installable: typeof value.installable === 'boolean' ? value.installable : undefined,
    }
    const result = favorites.toggle(snapshot)
    configSync.markDirty()
    return result
  })

  handle(CMD.planCreate, (_e, input: unknown) => {
    const value = (input ?? {}) as Record<string, unknown>
    if (typeof value.goal !== 'string' || !value.goal.trim()) throw new Error('请输入需求')
    const workspaceId = typeof value.workspaceId === 'string' && value.workspaceId ? value.workspaceId : null
    const raw = value.model as { provider?: unknown; model?: unknown } | null | undefined
    const model = raw && typeof raw.provider === 'string' && typeof raw.model === 'string'
      ? { provider: raw.provider, model: raw.model }
      : null
    const mode = value.permissionMode
    const permissionMode =
      mode === 'ask' || mode === 'auto' || mode === 'full' ? (mode as PermissionMode) : undefined
    return plans.createPlan({ workspaceId, goal: value.goal, model, permissionMode })
  })
  handle(CMD.planGateResolve, (_e, taskId: unknown, optionId: unknown, answers: unknown) => {
    if (typeof taskId !== 'string' || typeof optionId !== 'string') throw new Error('参数错误')
    const parsed: Record<string, string> = {}
    if (answers && typeof answers === 'object') {
      for (const [key, value] of Object.entries(answers as Record<string, unknown>)) {
        if (typeof value === 'string') parsed[key] = value
      }
    }
    return plans.resolveGate(taskId, optionId, parsed)
  })
  handle(CMD.planResume, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return plans.resume(taskId)
  })
  handle(CMD.planArtifacts, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return plans.listArtifacts(taskId)
  })
  handle(CMD.planOpenArtifact, async (_e, taskId: unknown, name: unknown) => {
    if (typeof taskId !== 'string' || typeof name !== 'string') throw new Error('参数错误')
    const artifact = plans.listArtifacts(taskId).find((entry) => entry.name === name)
    if (!artifact) throw new Error(`产物不存在: ${name}`)
    const { shell } = await import('electron')
    shell.showItemInFolder(artifact.path)
  })

  handle(CMD.goalCreate, (_e, input: unknown) => {
    const value = (input ?? {}) as Record<string, unknown>
    if (typeof value.goal !== 'string' || !value.goal.trim()) throw new Error('请输入需求')
    const workspaceId = typeof value.workspaceId === 'string' && value.workspaceId ? value.workspaceId : null
    const raw = value.model as { provider?: unknown; model?: unknown } | null | undefined
    const model = raw && typeof raw.provider === 'string' && typeof raw.model === 'string'
      ? { provider: raw.provider, model: raw.model }
      : null
    const mode = value.permissionMode
    const permissionMode =
      mode === 'ask' || mode === 'auto' || mode === 'full' ? (mode as PermissionMode) : undefined
    const maxRounds = typeof value.maxRounds === 'number' ? value.maxRounds : undefined
    return goals.createGoal({ workspaceId, goal: value.goal, model, permissionMode, maxRounds })
  })
  handle(CMD.goalGateResolve, (_e, taskId: unknown, optionId: unknown, rounds: unknown) => {
    if (typeof taskId !== 'string' || (optionId !== 'continue' && optionId !== 'finish')) throw new Error('参数错误')
    return goals.resolveGate(taskId, optionId, typeof rounds === 'number' ? rounds : undefined)
  })
  handle(CMD.goalResume, (_e, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('参数错误')
    return goals.resume(taskId)
  })
  handle(CMD.goalSetMaxRounds, (_e, taskId: unknown, rounds: unknown) => {
    if (typeof taskId !== 'string' || typeof rounds !== 'number') throw new Error('参数错误')
    return goals.setMaxRounds(taskId, rounds)
  })

  const ensureUpdates = async () => {
    const { UpdateService } = await import('./services/UpdateService.ts')
    if (!updates) {
      updates = new UpdateService({ client: auth.backendClient })
      // Progress is pushed through the same status event the renderer keeps
      // across settings-page switches, so a remount never loses the stage.
      updates.setListener((status) => broadcast(getWindow(), EVT.updateProgress, status))
    }
    return updates
  }
  handle(CMD.updateStatus, async () => (await ensureUpdates()).status())
  handle(CMD.updateCheck, async () => (await ensureUpdates()).check())
  // Auto-check so the settings entry can show a new-version bubble without the
  // user opening the check-update panel first; re-check periodically.
  const checkUpdatesInBackground = (): void => {
    void ensureUpdates()
      .then((service) => {
        const stage = service.status().stage
        if (stage === 'downloading' || stage === 'paused' || stage === 'installing') return
        return service.check()
      })
      .catch(() => undefined)
  }
  const updateCheckKickoff = setTimeout(checkUpdatesInBackground, 1500)
  const updateCheckTimer = setInterval(checkUpdatesInBackground, 6 * 60 * 60 * 1000)
  updateCheckKickoff.unref?.()
  updateCheckTimer.unref?.()
  handle(CMD.updateDownload, async () => {
    const service = await ensureUpdates()
    if (service.status().stage === 'paused') {
      await service.resumeDownload()
      return { ok: true }
    }
    const result = await service.check()
    if (!result.latest || !result.hasUpdate) throw new Error('当前没有可用的新版本')
    await service.download(result.latest)
    return { ok: true }
  })
  handle(CMD.updatePauseDownload, async () => {
    const service = await ensureUpdates()
    service.pauseDownload()
    return service.status()
  })
  handle(CMD.updateResumeDownload, async () => {
    const service = await ensureUpdates()
    await service.resumeDownload()
    return { ok: true }
  })
  handle(CMD.updateCancelDownload, async () => {
    const service = await ensureUpdates()
    await service.cancelDownload()
    return service.status()
  })
  handle(CMD.updateInstall, async () => {
    const service = await ensureUpdates()
    // Replacing the app kills its child processes, so no session may be mid-run.
    if (tasks.listTasks().some((task) => task.status === 'running' || task.status === 'queued')) {
      const message = '当前还有任务正在执行，请在任务执行结束之后再进行更新'
      service.reportError(message)
      throw new Error(message)
    }
    await service.install()
    return { ok: true }
  })

  return {
    settings,
    secrets,
    auth,
    approvals,
    tasks,
    schedules,
    plans,
    shutdown: () => {
      clearTimeout(updateCheckKickoff)
      clearInterval(updateCheckTimer)
      clearInterval(sweep)
      schedules.stop()
      collaboration.stop()
      void relay.stop()
      const win = getWindow()
      if (win) browser.closeAllBrowsers(win)
      terminal.closeAllTerminals()
      tasks.shutdown()
      handoff.expireAll()
      paneRegistry.clear()
      void paneBridge.stop()
      void computerBridge.stop()
      computerService.shutdown()
      cursorOverlay.destroy()
      void streamBridge.stop()
      void memoryBridge.stop()
      void deliverableBridge.stop()
      fileWindow.close()
      ohChat.dispose()
      ohChatWindow.close()
    },
  }
}

function strArg(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('参数错误')
  return value
}

function intArg(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback
}

function strListArg(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new Error('参数错误')
  return value as string[]
}

function parseOhChatSend(input: unknown): OhChatSendInput {
  const value = input as Partial<OhChatSendInput>
  if (typeof value?.agentId !== 'string' || !value.agentId) throw new Error('参数错误')
  if (typeof value.roleId !== 'string' || !value.roleId) throw new Error('参数错误')
  return {
    agentId: value.agentId,
    roleId: value.roleId,
    message: typeof value.message === 'string' ? value.message : '',
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : '',
    attachments: Array.isArray(value.attachments)
      ? value.attachments.filter(
          (item): item is OhChatSendInput['attachments'][number] =>
            Boolean(item) && typeof item.key === 'string' && item.key.length > 0,
        )
      : [],
    ...(typeof value.replaceMessageId === 'number' &&
    Number.isInteger(value.replaceMessageId) &&
    value.replaceMessageId > 0
      ? { replaceMessageId: value.replaceMessageId }
      : {}),
  }
}

function handle(channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  const { ipcMain } = require('electron') as typeof import('electron')
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await fn(event, ...args)
    } catch (error) {
      // Only the message survives the IPC boundary, so tag file-access
      // failures with their code; the viewer words「已删除」vs「无权读取」
      // from it instead of matching what the resolver happened to say.
      if (error instanceof FileAccessError) throw new Error(encodeFsError(error.code, error.message))
      throw error
    }
  })
}

function parseCreateTask(input: unknown): {
  workspaceId: string | null
  title: string
  goal: string
  model: ModelRef | null
  mcpServerIds: string[] | null
  permissionMode?: PermissionMode
  attachments: PromptAttachment[]
  capabilities: PromptCapability[]
} {
  const value = input as {
    workspaceId?: unknown
    title?: unknown
    goal?: unknown
    model?: unknown
    permissionMode?: unknown
  }
  if (typeof value?.goal !== 'string') throw new Error('参数错误')
  if (value.workspaceId !== null && typeof value.workspaceId !== 'string') {
    throw new Error('参数错误')
  }
  const mcp = (value as { mcpServerIds?: unknown }).mcpServerIds
  const mode = value.permissionMode
  return {
    workspaceId: typeof value.workspaceId === 'string' ? value.workspaceId : null,
    title: typeof value.title === 'string' ? value.title : '',
    goal: value.goal,
    model: isModelRef(value.model) ? value.model : null,
    mcpServerIds: Array.isArray(mcp) ? mcp.filter((x): x is string => typeof x === 'string') : null,
    ...(mode === 'ask' || mode === 'auto' || mode === 'full' ? { permissionMode: mode } : {}),
    attachments: parseAttachments((value as { attachments?: unknown }).attachments),
    capabilities: normalizeCapabilities((value as { capabilities?: unknown }).capabilities),
  }
}

function parseScheduleRule(input: unknown): ScheduleRule {
  const value = input as Record<string, unknown>
  if (!value || typeof value.type !== 'string') throw new Error('参数错误：缺少重复类型')
  const number = (key: string): number | undefined => {
    const raw = value[key]
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
  }
  const rule: ScheduleRule = { type: value.type as ScheduleRule['type'] }
  const interval = number('intervalMinutes')
  if (interval !== undefined) rule.intervalMinutes = interval
  if (typeof value.time === 'string') rule.time = value.time
  if (Array.isArray(value.weekdays)) {
    rule.weekdays = value.weekdays.filter((day): day is number => typeof day === 'number')
  }
  const day = number('day')
  if (day !== undefined) rule.day = day
  const month = number('month')
  if (month !== undefined) rule.month = month
  const at = number('at')
  if (at !== undefined) rule.at = at
  return rule
}

function parseSchedule(input: unknown): Omit<Schedule, 'id' | 'nextRunAt' | 'lastRunAt' | 'createdAt' | 'updatedAt'> {
  const value = input as Record<string, unknown>
  if (typeof value?.name !== 'string' || !value.name.trim()) throw new Error('请填写任务名称')
  if (typeof value.instruction !== 'string' || !value.instruction.trim()) {
    throw new Error('请填写任务指令')
  }
  if (value.workspaceId !== null && typeof value.workspaceId !== 'string') {
    throw new Error('参数错误')
  }
  const mode = value.permissionMode
  const permissionMode: PermissionMode =
    mode === 'ask' || mode === 'auto' || mode === 'full' ? mode : 'auto'
  return {
    name: value.name.trim(),
    instruction: value.instruction,
    workspaceId: typeof value.workspaceId === 'string' ? value.workspaceId : null,
    model: isModelRef(value.model) ? value.model : null,
    permissionMode,
    mcpServerIds: Array.isArray(value.mcpServerIds)
      ? value.mcpServerIds.filter((id): id is string => typeof id === 'string')
      : null,
    rule: parseScheduleRule(value.rule),
    validUntil: typeof value.validUntil === 'number' && Number.isFinite(value.validUntil) ? value.validUntil : null,
    enabled: value.enabled !== false,
    attachments: parseAttachments(value.attachments),
    capabilities: normalizeCapabilities(value.capabilities),
    ...(typeof value.writableDirectory === 'string' && value.writableDirectory.trim()
      ? { writableDirectory: value.writableDirectory.trim() }
      : {}),
  }
}

function parseSchedulePatch(input: unknown): Partial<Omit<Schedule, 'id' | 'createdAt'>> {
  const value = input as Record<string, unknown>
  const patch: Partial<Omit<Schedule, 'id' | 'createdAt'>> = {}
  if (typeof value?.name === 'string') patch.name = value.name.trim()
  if (typeof value?.instruction === 'string') patch.instruction = value.instruction
  if (value?.workspaceId === null || typeof value.workspaceId === 'string') {
    patch.workspaceId = value.workspaceId as string | null
  }
  if (value?.model === null || isModelRef(value.model)) patch.model = (value.model as ModelRef | null)
  if (value?.permissionMode === 'ask' || value?.permissionMode === 'auto' || value?.permissionMode === 'full') {
    patch.permissionMode = value.permissionMode as PermissionMode
  }
  if (Array.isArray(value?.mcpServerIds)) {
    patch.mcpServerIds = value.mcpServerIds.filter((id): id is string => typeof id === 'string')
  }
  if (value?.rule !== undefined) patch.rule = parseScheduleRule(value.rule)
  if (value?.validUntil === null || typeof value.validUntil === 'number') {
    patch.validUntil = value.validUntil as number | null
  }
  if (typeof value?.enabled === 'boolean') patch.enabled = value.enabled
  if (value?.attachments !== undefined) patch.attachments = parseAttachments(value.attachments)
  if (value?.capabilities !== undefined) patch.capabilities = normalizeCapabilities(value.capabilities)
  if (value?.writableDirectory === null) patch.writableDirectory = undefined
  else if (typeof value?.writableDirectory === 'string' && value.writableDirectory.trim()) {
    patch.writableDirectory = value.writableDirectory.trim()
  }
  return patch
}

function parseAttachments(input: unknown): PromptAttachment[] {
  if (!Array.isArray(input)) return []
  const result: PromptAttachment[] = []
  for (const item of input) {
    const value = item as Partial<PromptAttachment>
    if (typeof value?.path !== 'string' || value.path.length === 0) continue
    if (typeof value.name !== 'string' || value.name.length === 0) continue
    const kind =
      value.kind === 'image' || value.kind === 'directory' || value.kind === 'file'
        ? value.kind
        : 'file'
    result.push({
      path: value.path,
      name: value.name,
      kind,
      ...(typeof value.mimeType === 'string' ? { mimeType: value.mimeType } : {}),
    })
  }
  return result
}

function parseQueueAction(
  input: unknown,
): { kind: 'edit'; text: string } | { kind: 'remove' } | { kind: 'move'; toIndex: number } {
  const value = input as { kind?: unknown; text?: unknown; toIndex?: unknown } | undefined
  if (value?.kind === 'edit' && typeof value.text === 'string') {
    return { kind: 'edit', text: value.text }
  }
  if (value?.kind === 'remove') return { kind: 'remove' }
  if (value?.kind === 'move' && typeof value.toIndex === 'number' && Number.isFinite(value.toIndex)) {
    return { kind: 'move', toIndex: Math.trunc(value.toIndex) }
  }
  throw new Error('参数错误')
}

function isModelRef(value: unknown): value is ModelRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ModelRef).provider === 'string' &&
    typeof (value as ModelRef).model === 'string'
  )
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

/** Strip secrets: the renderer only learns whether a key exists. */
function publicSettings(settings: AppSettings, secrets: SecretStore): AppSettings & {
  providerKeyStatus: Record<string, boolean>
} {
  const providerKeyStatus: Record<string, boolean> = {}
  for (const provider of settings.providers) {
    providerKeyStatus[provider.apiKeyEnv] = secrets.has(provider.apiKeyEnv)
  }
  return { ...settings, providerKeyStatus }
}

export type { McpServerConfig, Task, TimelineEvent }