/**
 * Task orchestration: owns the task table, binds tasks to ACP sessions, and
 * turns agent updates into persisted timeline rows.
 *
 * Design rules:
 * - Only this service mutates task state; the renderer gets copies.
 * - A task is one ACP session. Cancel keeps the session; reopen reuses it.
 * - On any doubt (child exit, resume failure) we park the task at `needs_you`
 *   rather than guessing it succeeded.
 */
import { randomUUID } from 'node:crypto'
import {
  existsSync as existsSyncSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { AppSettings, ApprovalRecord, ConfigOption, DeliverableFile, GoalState, ModelRef, PermissionMode, PlanRoleKey, PlanState, PromptAttachment, PromptCapability, QueuedPrompt, Task, TaskStatus, TimelineEvent, Workspace } from '../../shared/types.ts'
import { foldersOf } from '../../shared/types.ts'
import { normalizeCapabilities, withCapabilityPreamble } from '../../shared/capabilities.ts'
import { snapContext } from '../../shared/contextWindow.ts'
import {
  editQueued,
  enqueuePrompt,
  findQueued,
  moveQueued,
  removeQueued,
  shiftQueued,
} from '../../shared/queue.ts'
import type { PendingEvent } from '../../shared/projection.ts'
import { transition, tryTransition, turnStartEvent, type TaskEvent } from '../../shared/stateMachine.ts'
import {
  projectUpdate,
  projectUsage,
  projectConfig,
  marker,
  type RawUpdate,
} from '../../shared/projection.ts'
import type { StreamEvent } from '../../shared/streamMerge.ts'
import { describeTurnFailure, isModerationError, isOutputModerationError } from '../../shared/failureText.ts'
import { withMemoryPreamble } from '../../shared/memoryPrompt.ts'
import { withWorkspaceMemory, resolveMemoryWorkspaceId } from '../../shared/workspaceMemory.ts'
import { AcpBridge, type OpenSession } from '../acp/AcpBridge.ts'
import { buildPromptBlocks, normalizeAttachments } from '../acp/promptContent.ts'
import { DSH_ENTRY } from '../acp/DshLauncher.ts'
import { encodeModelValue, decodeModelValue, filterModelProviders } from '../acp/modelControl.ts'
import { writeBranchSession, writeRewindSession } from './SessionFork.ts'
import { JsonFile, JsonlFile } from '../storage/JsonStore.ts'
import { enabledMcpServers, ensureHome, permissionEnv, renderBudgetPatch, renderContextGuardPatch, renderContextPatch, renderDeliverableTapPatch, renderGrantPatch, renderMemoryTapPatch, renderStreamTapPatch, writePatch } from './DshHome.ts'
import { ensureDefaultWorkspace, resolveDefaultWorkspaceRoot } from './DefaultWorkspace.ts'
import type { BudgetConfig } from './BudgetPlugin.ts'
import { effectiveProviders, pickDefaultModel } from './BackendModels.ts'

export interface TaskServiceDeps {
  dataDir: string
  dshHome: string
  getSettings: () => AppSettings
  /** Resolve a provider's apiKeyEnv name to its real value (never logged). */
  resolveCredential: (apiKeyEnv: string) => string | undefined
  /** Loopback relay token injected for the managed provider instead of the real access token. */
  resolveRelayToken?: () => string | undefined
  /** Loopback relay base URL (http://127.0.0.1:<port>/v1). */
  relayBaseUrl?: () => string | undefined
  onTaskChanged: (task: Task) => void
  /** A task row and its logs are gone; the renderer must drop it from its list. */
  onTaskDeleted?: (taskId: string) => void
  onTimeline: (taskId: string, events: TimelineEvent[]) => void
  /** Replace a task's whole timeline (an edit-resend drops its tail). */
  onTimelineReset?: (taskId: string, events: TimelineEvent[]) => void
  onApproval: (approval: ApprovalRecord) => void
  /**
   * Ask the human. Resolves 'expired' on timeout. The ApprovalService owns the
   * deadline so there is exactly one timeout policy in the app.
   */
  askApproval: (approval: ApprovalRecord) => Promise<'allow-once' | 'reject-once' | 'expired'>
  /** Settle a deleted task's unanswered approvals so they stop waiting forever. */
  rejectApprovals?: (taskId: string) => void
  /** Answer every pending approval of a task in the user's favor (full access). */
  approveAll?: (taskId: string) => void
  /**
   * Built-in panel bridge entries for one task, or `[]` when the bridge is not
   * running. Kept as a callback so the bridge can mint a fresh token per session.
   */
  skillPrompt?: () => string
  /** Enabled knowledge bases' name + description injected into the system prompt. */
  knowledgePrompt?: () => string
  extensionEntries?: () => unknown[]
  paneBridgeEntries?: (taskId: string) => unknown[]
  /** Revoke a finished task's bridge token and release the panes it opened. */
  releasePaneBridge?: (taskId: string) => void
  /**
   * Live-streaming sink for one task, or null when the tap plugin cannot be
   * mounted. Resolves to the absolute plugin entry path plus the loopback
   * target/token the plugin POSTs to.
   */
  streamTap?: (taskId: string) => { pluginEntry: string; url: string; token: string } | null
  /** Revoke a finished task's stream token. */
  releaseStreamTap?: (taskId: string) => void
  /**
   * Deliverable tap for one task, or null when the bridge is not running. The
   * patch also mounts DSH's `present` tool, which the ACP profile lacks.
   */
  deliverableTap?: (taskId: string) => { pluginEntry: string; url: string; token: string } | null
  /** Revoke a finished task's deliverable token. */
  releaseDeliverableTap?: (taskId: string) => void
  /**
   * Grant the file pane read access to a path the agent touched but never
   * declared with `present` (a bare `write` under budget pressure). Without
   * this the deliverable card shows「文件已被删除」for a file that exists.
   */
  grantFileAccess?: (path: string) => void
  /**
   * Turn-budget guard for one task, or null when it cannot be mounted. Same
   * loopback channel as the stream tap, with its own token.
   */
  budget?: (taskId: string) => {
    pluginEntry: string
    url: string
    token: string
    config: BudgetConfig
  } | null
  /** Revoke a finished task's budget token. */
  releaseBudget?: (taskId: string) => void
  /**
   * Context guard for one task, or null when it cannot be mounted. Same
   * loopback channel as the stream tap; it polls for queued manual compactions.
   */
  contextGuard?: (taskId: string) => {
    pluginEntry: string
    url: string
    token: string
    config: { softRatio: number; bandRatio: number; autoRatio: number }
  } | null
  /** Revoke a finished task's context-guard token and any queued compaction. */
  releaseContextGuard?: (taskId: string) => void
  /** Queue a manual compaction for a task; ignored when it cannot be mounted. */
  requestCompact?: (taskId: string) => void
  /**
   * Long-term memory plugin for one task, or null when it cannot be mounted.
   * The plugin judges each finished turn and reports candidates over loopback.
   */
  memoryTap?: (taskId: string) => {
    pluginEntry: string
    url: string
    token: string
    maxContextChars: number
  } | null
  /** Revoke a finished task's memory token. */
  releaseMemoryTap?: (taskId: string) => void
  /** Local mirror of the backend memory, prefixed onto every prompt. */
  memoryText?: () => string
  /** Workspace-scoped memory text, prefixed for tasks in that workspace. */
  workspaceMemoryText?: (workspaceId: string) => string
}

/** Approval auto-expiry window, shared with ApprovalService. */
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000

/** A running task with no child events for this long is treated as stalled. */
const STALL_THRESHOLD_MS = 10 * 60 * 1000

/** Concurrency ceiling: one DSH child per running task. */
export const MAX_CONCURRENT_TASKS = 3

/** 一个计划内同时运行的角色子会话上限；不占 MAX_CONCURRENT_TASKS。 */
const PLAN_ROLE_CONCURRENCY = 3

interface TaskRecord {
  task: Task
  session: OpenSession | null
  /** Wall-clock of the last event from this task's child, for stall detection. */
  lastActivityAt: number
  bridge: AcpBridge | null
  /**
   * Identifies the newest prompt. A cancelled or replaced turn still settles
   * later; only the current epoch may move the status machine or drain the queue.
   */
  promptEpoch: number
  /** Settles when the in-flight prompt returns, so a replacement can wait for ACP's slot. */
  inFlight: Promise<unknown> | null
  /**
   * Prompts this task still owes ACP (the current one plus any chained behind a
   * cancel). This — not `task.status` — decides queueing: an approval parks the
   * status at `needs_you` while the turn keeps running, so a new message must
   * still wait instead of prompting over the live one.
   */
  outstanding: number
  /** In-flight reattach, so two quick sends cannot spawn two children for one task. */
  resuming: Promise<'resumed' | 'recreated'> | null
  /** In-flight first launch/reattach, so double clicks cannot spawn two children. */
  starting: Promise<unknown> | null
  /**
   * Text/thought the live tap has delivered for the current turn. ACP only
   * commits a whole message at the end, so when the turn dies mid-stream (a
   * moderation cutoff, a dead child) this is the only copy of what the model
   * already showed. Reset at each turn start, flushed to the timeline on failure.
   */
  partialText: string
  partialThought: string
  /**
   * One automatic retry after an output-moderation cutoff. The cutoff is
   * probabilistic (the identical answer streamed through on a resend), so a
   * single silent retry usually recovers. Cleared when a turn starts clean.
   */
  moderationRetried: boolean
  /** Timeline seq of the current turn's user row; 0 before the first turn. */
  turnStartSeq: number
  /** Goal mode: the budget guard signalled round exhaustion for the live turn. */
  goalExhausted?: boolean
}

export class TaskService {
  private readonly deps: TaskServiceDeps
  private readonly tasksFile: JsonFile<{ workspaces: Workspace[]; tasks: Task[] }>
  private readonly records = new Map<string, TaskRecord>()
  private readonly bridges = new Set<AcpBridge>()
  private readonly timelines = new Map<string, JsonlFile>()
  private readonly seqs = new Map<string, number>()
  /** Live ACP session id → task id, for the stream sink's consistency check. */
  private readonly bySession = new Map<string, string>()
  /**
   * Task ids deleted this process. Late callbacks from the killed child (a
   * prompt rejection, a stream update, a child exit) must never write the row,
   * timeline or a renderer event back — that resurrects the session as a row
   * the user then cannot delete ("任务不存在").
   */
  private readonly deletedIds = new Set<string>()
  /**
   * Paths already surfaced as deliverables per task, so a `write` the model
   * later declares with `present` does not produce a second card.
   */
  private readonly deliveredPaths = new Map<string, Set<string>>()
  /**
   * toolCallId → file_path, learned when a `write`/`edit` call first arrives.
   * The settlement update repeats neither the name nor the path, and the
   * fallback deliverable card needs both.
   */
  private readonly writtenByCall = new Map<string, Map<string, string>>()

  constructor(deps: TaskServiceDeps) {
    this.deps = deps
    ensureHome(deps.dshHome)
    this.tasksFile = new JsonFile(join(deps.dataDir, 'tasks.json'), { workspaces: [], tasks: [] })
    for (const task of this.tasksFile.read().tasks) {
      this.records.set(task.id, { task, session: null, lastActivityAt: 0, bridge: null, promptEpoch: 0, inFlight: null, outstanding: 0, resuming: null, starting: null, partialText: '', partialThought: '', moderationRetried: false, turnStartSeq: 0 })
      this.loadTimeline(task.id)
    }
  }

  listWorkspaces(): Workspace[] {
    return this.tasksFile.read().workspaces
  }

  addWorkspace(
    name: string,
    paths: string[],
    options?: { icon?: string; color?: string },
  ): Workspace {
    const store = this.tasksFile.read()
    const normalized = normalizeFolders(paths)
    if (normalized.length === 0) throw new Error('工作区至少需要一个源文件夹')
    const workspace: Workspace = {
      id: `ws_${randomUUID().slice(0, 8)}`,
      name,
      path: normalized[0],
      paths: normalized,
      icon: options?.icon,
      color: options?.color,
      addedAt: Date.now(),
    }
    store.workspaces.push(workspace)
    this.tasksFile.write(store)
    return workspace
  }

  updateWorkspace(
    id: string,
    patch: { name?: string; icon?: string; color?: string; paths?: string[] },
  ): Workspace {
    const store = this.tasksFile.read()
    const index = store.workspaces.findIndex((workspace) => workspace.id === id)
    if (index < 0) throw new Error(`工作区不存在: ${id}`)
    const next: Workspace = { ...store.workspaces[index] }
    if (patch.name !== undefined) next.name = patch.name
    if (patch.icon !== undefined) next.icon = patch.icon
    if (patch.color !== undefined) next.color = patch.color
    if (patch.paths !== undefined) {
      const normalized = normalizeFolders(patch.paths)
      if (normalized.length === 0) throw new Error('工作区至少需要一个源文件夹')
      next.paths = normalized
      next.path = normalized[0]
    }
    store.workspaces[index] = next
    this.tasksFile.write(store)
    return next
  }

  /** Hide a workspace (and thus its sessions) from the rail without deleting data. */
  archiveWorkspace(id: string): Workspace {
    return this.patchWorkspace(id, { archivedAt: Date.now() })
  }

  restoreWorkspace(id: string): Workspace {
    return this.patchWorkspace(id, { archivedAt: null })
  }

  pinWorkspace(id: string, pinned: boolean): Workspace {
    return this.patchWorkspace(id, { pinnedAt: pinned ? Date.now() : null })
  }

  /**
   * Permanently delete a workspace and every session inside it. Irreversible, so
   * the caller must have confirmed; a live session blocks it instead of being
   * silently killed mid-turn.
   */
  async deleteWorkspace(id: string): Promise<void> {
    const store = this.tasksFile.read()
    if (!store.workspaces.some((workspace) => workspace.id === id)) {
      throw new Error(`工作区不存在: ${id}`)
    }
    const sessions = store.tasks.filter((task) => task.workspaceId === id)
    if (sessions.some((task) => this.records.get(task.id)?.task.status === 'running')) {
      throw new Error('该工作区有会话正在运行，先等它结束或叫停后再删除')
    }
    for (const task of sessions) await this.deleteTask(task.id)
    const next = this.tasksFile.read()
    next.workspaces = next.workspaces.filter((workspace) => workspace.id !== id)
    this.tasksFile.write(next)
    this.tasksFile.flush()
  }

  private patchWorkspace(
    id: string,
    patch: { archivedAt?: number | null; pinnedAt?: number | null },
  ): Workspace {
    const store = this.tasksFile.read()
    const index = store.workspaces.findIndex((workspace) => workspace.id === id)
    if (index < 0) throw new Error(`工作区不存在: ${id}`)
    const next: Workspace = { ...store.workspaces[index], ...patch }
    store.workspaces[index] = next
    this.tasksFile.write(store)
    this.tasksFile.flush()
    return next
  }

  listTasks(): Task[] {
    return this.tasksFile.read().tasks
      .filter((task) => task.kind !== 'plan-role')
      .map((task) => this.records.get(task.id)?.task ?? task)
  }

  getTask(taskId: string): Task | undefined {
    return this.records.get(taskId)?.task
  }

  /** Absolute directory holding the DSH session log for this task, if any. */
  sessionLogDir(taskId: string): string | null {
    const record = this.records.get(taskId)
    const stored = this.tasksFile.read().tasks.find((task) => task.id === taskId)
    return this.locateSessionLog(record?.task.sessionId ?? stored?.sessionId)
  }

  private locateSessionLog(sessionId: string | null | undefined): string | null {
    if (!sessionId) return null
    const root = join(this.deps.dshHome, 'sessions')
    try {
      for (const project of readdirSync(root, { withFileTypes: true })) {
        if (!project.isDirectory()) continue
        const candidate = join(root, project.name, sessionId)
        if (existsSyncSync(candidate)) return candidate
      }
    } catch {
      /* sessions root may not exist yet */
    }
    return null
  }

  activeSessionDir(sessionId: string): string | null {
    return this.bySession.has(sessionId) ? this.locateSessionLog(sessionId) : null
  }

  getTimeline(taskId: string): TimelineEvent[] {
    return this.timelineFor(taskId).readAll<TimelineEvent>()
  }

  /**
   * Return the model options DSH advertises, using a throwaway session that is
   * closed immediately. Costs no tokens: `session/new` never calls a model.
   */
  async listModelChoices(): Promise<Array<{ id: string; options: unknown[] }>> {
    const settings = this.withEffectiveProviders()
    const allowed = this.allowedProviderIds(settings)
    const probeBridge = new AcpBridge({
      dshHome: this.deps.dshHome,
      patches: [join(this.deps.dshHome, 'workstation.patch.yml')],
      nodePath: settings.nodePath,
      env: this.credentialEnv(settings),
    })
    try {
      writePatch(this.deps.dshHome, settings, this.personaExtras())
      await probeBridge.connect()
      const session = await probeBridge.openSession({ cwd: process.cwd(), mcpServers: [] })
      const options = (session.response.configOptions ?? []) as ConfigOption[]
      session.dispose()
      await probeBridge.closeSession(session.sessionId)
      return options.map((option) => ({
        id: option.id,
        options: option.id === 'model' ? filterModelProviders(option, allowed).options : option.options ?? [],
      }))
    } finally {
      probeBridge.dispose()
    }
  }

  /**
   * Prove the current configuration can actually start DSH and handshake.
   * Returns the advertised capabilities so the settings page can show them.
   */
  async testConnection(): Promise<{
    ok: boolean
    nodeVersion?: string
    dshEntry?: string
    capabilities?: unknown
    error?: string
  }> {
    const settings = this.withEffectiveProviders()
    writePatch(this.deps.dshHome, settings, this.personaExtras())
    const probe = new AcpBridge({
      dshHome: this.deps.dshHome,
      patches: [join(this.deps.dshHome, 'workstation.patch.yml')],
      nodePath: settings.nodePath,
      env: this.credentialEnv(settings),
    })
    try {
      const init = await probe.connect()
      return {
        ok: true,
        dshEntry: DSH_ENTRY,
        capabilities: init.agentCapabilities ?? {},
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      probe.dispose()
    }
  }

  /** Settings with the managed provider swapped in for the default catalog. */
  private withEffectiveProviders(): AppSettings {
    const settings = this.deps.getSettings()
    const relayBase = this.deps.relayBaseUrl?.()
    const providers = effectiveProviders(settings).map((provider) =>
      provider.managed && relayBase ? { ...provider, baseURL: relayBase } : provider,
    )
    return { ...settings, providers }
  }

  /** Providers the picker may offer: exactly the ones this app can serve. */
  private allowedProviderIds(settings: AppSettings): Set<string> {
    return new Set(effectiveProviders(settings).map((provider) => provider.id))
  }

  /** The model a task falls back to; refuses to inherit DSH's built-in route. */
  private resolveTaskModel(settings: AppSettings, model: ModelRef | null): ModelRef {
    const chosen = pickDefaultModel(settings.defaultModel, effectiveProviders(settings))
    const picked = model ?? chosen
    if (!picked) {
      throw new Error('没有可用模型：请先登录 ocean_harness 或添加自定义模型')
    }
    return picked
  }

  private selectedMcp(record: TaskRecord, settings: AppSettings): unknown[] {
    const ids = record.task.mcpServerIds
    if (ids === null) return [...enabledMcpServers(settings.mcpServers), ...(this.deps.extensionEntries?.() ?? [])]
    const known = new Set(settings.mcpServers.map((server) => server.id))
    const missing = ids.filter((id) => !known.has(id))
    if (missing.length > 0) {
      // A deleted or renamed server must be reported, not silently skipped.
      this.appendEvents(record.task.id, [
        ...marker('warn', `以下 MCP 服务已不存在，已跳过：${missing.join('、')}`),
      ])
    }
    return enabledMcpServers(settings.mcpServers.filter((server) => ids.includes(server.id)))
  }

  /** Extra system-prompt sections: local skills, then enabled knowledge bases. */
  private personaExtras(): string {
    return [this.deps.skillPrompt?.(), this.deps.knowledgePrompt?.()]
      .filter((text): text is string => Boolean(text && text.trim()))
      .join('\n\n')
  }

  private credentialEnv(settings: AppSettings): Record<string, string> {
    const env: Record<string, string> = {}
    for (const provider of effectiveProviders(settings)) {
      if (provider.managed) {
        // Children only ever see the loopback relay token; the real access token
        // never enters a child process environment.
        const token = this.deps.resolveRelayToken?.()
        if (token) env[provider.apiKeyEnv] = token
        continue
      }
      // Defence in depth: backend session secrets must never be forwarded even
      // if a custom provider happens to reference a reserved env name.
      if (provider.apiKeyEnv === 'WORKSTATION_BACKEND_API_KEY') {
        const relayToken = this.deps.resolveRelayToken?.()
        if (relayToken) env[provider.apiKeyEnv] = relayToken
        continue
      }
      if (provider.apiKeyEnv === 'WORKSTATION_REFRESH_TOKEN' || provider.apiKeyEnv === 'OH_DEVICE_PRIVATE_KEY') {
        continue
      }
      const value = this.deps.resolveCredential(provider.apiKeyEnv)
      if (value) env[provider.apiKeyEnv] = value
    }
    return env
  }

  /** Child env for one task: provider credentials plus its permission mode. */
  private childEnv(record: TaskRecord, settings: AppSettings): Record<string, string> {
    return {
      ...this.credentialEnv(settings), ...permissionEnv(record.task.permissionMode),
      OH_CU_RELAY: settings.general?.computerControl ? this.deps.relayBaseUrl?.() ?? '' : '',
    }
  }

  /**
   * Change how much this session may do without asking.
   *
   * DSH reads its sandbox and approval policy from the child's environment at
   * spawn time and ACP has no runtime switch, so a new mode reaches a live
   * child only on the next start/resume. `full` (never ask) is honored live:
   * pending and future approvals are answered automatically, which is the
   * behavior the user picks the mode for.
   */
  setPermissionMode(taskId: string, mode: PermissionMode): Task {
    const record = this.requireRecord(taskId)
    if (record.task.permissionMode === mode) return record.task
    record.task.permissionMode = mode
    record.task.updatedAt = Date.now()
    this.persistTask(record.task)
    this.emitTask(record.task)
    // Full access means "do not ask"; requests already shown must not strand
    // the turn, so settle them in the user's favor right away.
    if (mode === 'full') this.deps.approveAll?.(taskId)
    return record.task
  }

  createTask(input: {
    workspaceId: string | null
    title: string
    goal: string
    model: ModelRef | null
    mcpServerIds?: string[] | null
    permissionMode?: PermissionMode
    scheduleId?: string
    writableDirectory?: string
    attachments?: PromptAttachment[]
    capabilities?: PromptCapability[]
    kind?: 'plan' | 'plan-role' | 'goal'
    parentTaskId?: string
    planRole?: PlanRoleKey
    plan?: PlanState
    goalState?: GoalState
  }): Task {
    const store = this.tasksFile.read()
    // A task may run without a workspace (a one-off conversation). It then works
    // in the fixed default workspace instead of the user's home directory, so
    // documents, downloads and generated media stay in one predictable place.
    const workspace = input.workspaceId
      ? store.workspaces.find((ws) => ws.id === input.workspaceId)
      : undefined
    if (input.workspaceId && !workspace) throw new Error(`工作区不存在: ${input.workspaceId}`)
    const cwd = workspace?.path ?? ensureDefaultWorkspace(
      resolveDefaultWorkspaceRoot(this.deps.getSettings().general.workspaceRoot),
    )
    const model = this.resolveTaskModel(this.withEffectiveProviders(), input.model)

    const now = Date.now()
    const task: Task = {
      id: `task_${randomUUID().slice(0, 8)}`,
      workspaceId: workspace?.id ?? null,
      title: input.title.trim() || input.goal.slice(0, 40),
      goal: input.goal,
      model,
      status: 'queued',
      sessionId: null,
      cwd,
      mcpServerIds: input.mcpServerIds ?? null,
      attempt: 0,
      createdAt: now,
      updatedAt: now,
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
      ...(input.writableDirectory ? { writableDirectory: input.writableDirectory } : {}),
      ...(input.attachments && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
      ...(input.capabilities && input.capabilities.length > 0
        ? { capabilities: input.capabilities }
        : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      ...(input.planRole ? { planRole: input.planRole } : {}),
      ...(input.plan ? { plan: input.plan } : {}),
      ...(input.goalState ? { goalState: input.goalState } : {}),
    }
    store.tasks.push(task)
    this.records.set(task.id, { task, session: null, lastActivityAt: 0, bridge: null, promptEpoch: 0, inFlight: null, outstanding: 0, resuming: null, starting: null, partialText: '', partialThought: '', moderationRetried: false, turnStartSeq: 0 })
    this.tasksFile.write(store)
    this.emitTask(task)
    return task
  }

  // ---- 计划模式（PlanService 编排器专用） ----

  /**
   * Boot the plan task's session without dispatching task.goal: the orchestrator
   * drives every turn itself via runPlanTurn. Concurrency cap still applies.
   */
  async startPlanSession(taskId: string): Promise<Task> {
    const record = this.requireRecord(taskId)
    if (record.session) return record.task
    if (record.starting) {
      await record.starting.catch(() => undefined)
      return record.task
    }
    const running = this.runningCount()
    if (running >= MAX_CONCURRENT_TASKS) {
      const message = `同时运行的任务已达上限（${MAX_CONCURRENT_TASKS}）。请先验收或叫停其中一个再开始新的。`
      this.recordFailure(record, new Error(message))
      throw new Error(message)
    }
    const launching = this.launch(record, { skipGoal: true }).finally(() => {
      record.starting = null
    })
    record.starting = launching
    await launching
    if (!record.session) throw new Error(record.task.lastError ?? '计划会话启动失败')
    return record.task
  }

  /**
   * Run one orchestrator turn and settle when the prompt returns. Resolves with
   * the task status after the turn ('review' = settled, 'needs_you' = failed,
   * 'cancelled' = user stopped). Throws only when the turn cannot start.
   */
  async runPlanTurn(taskId: string, text: string): Promise<TaskStatus> {
    const record = this.requireRecord(taskId)
    if (!record.session) await this.startPlanSession(taskId)
    if (record.outstanding > 0) throw new Error('计划任务上一轮尚未结束')
    this.runPrompt(record, text, [], turnStartEvent(record.task.status))
    await record.inFlight
    return record.task.status
  }

  /** Persist orchestrator state (PlanService owns the state machine). */
  updatePlanState(taskId: string, plan: PlanState): Task {
    const record = this.requireRecord(taskId)
    record.task.plan = plan
    this.persistAndEmit(record)
    return record.task
  }

  /**
   * 角色的独立只读子会话：审稿人 / 合并 / 冷读B 各是一个完整 agent，能按需读仓库，
   * 但彼此上下文隔离。只读由 DSH 沙箱强制（permissionMode='ask' → read-only），
   * 不靠 prompt 约束；文档正文随 prompt 传入，所以子会话不需要产物目录权限。
   */
  async runPlanRoleTurn(
    parentTaskId: string,
    role: PlanRoleKey,
    model: ModelRef,
    prompt: string,
  ): Promise<{ text: string; model: ModelRef }> {
    const parent = this.requireRecord(parentTaskId).task
    const taskId = await this.ensurePlanRoleSession(parent, role, model)
    const record = this.requireRecord(taskId)
    if (record.task.model?.provider !== model.provider || record.task.model?.model !== model.model) {
      await this.switchModel(taskId, model)
    }
    if (record.outstanding > 0) throw new Error(`角色 ${role} 上一轮尚未结束`)
    const before = this.seqs.get(taskId) ?? 0
    this.runPrompt(record, prompt, [], turnStartEvent(record.task.status))
    await record.inFlight
    if (record.task.status === 'cancelled') throw new Error('计划已取消')
    if (record.task.status !== 'review') {
      throw new Error(record.task.lastError ?? `角色 ${role} 本轮失败`)
    }
    // 只读沙箱下角色不能写文件，产出只能从会话正文取回，由编排器落盘。
    const text = this.assistantTextSince(taskId, before)
    if (text.trim().length <= 2) throw new Error(`角色 ${role} 返回空正文，请在 设置 · 计划 里抬高该角色的 max_tokens。`)
    return { text, model }
  }

  /** 建或复用某角色的子会话；计划内并发另有上限，不占全局额度。 */
  private async ensurePlanRoleSession(parent: Task, role: PlanRoleKey, model: ModelRef): Promise<string> {
    const existing = parent.plan?.roleTaskIds?.[role]
    if (existing && this.records.has(existing)) {
      const record = this.requireRecord(existing)
      if (!record.session) await this.launch(record, { skipGoal: true })
      return existing
    }
    let running = 0
    for (const record of this.records.values()) {
      if (record.task.kind === 'plan-role' && record.task.parentTaskId === parent.id && record.task.status === 'running') running += 1
    }
    if (running >= PLAN_ROLE_CONCURRENCY) {
      throw new Error(`计划内同时运行的角色会话已达上限（${PLAN_ROLE_CONCURRENCY}），请稍后重试。`)
    }
    const child = this.createTask({
      workspaceId: parent.workspaceId,
      title: `计划角色 · ${role}`,
      goal: `计划角色子会话：${role}`,
      model,
      // 'ask' → DSH read-only 沙箱：写操作由沙箱拒绝，读仓库放行。
      permissionMode: 'ask',
      kind: 'plan-role',
      parentTaskId: parent.id,
      planRole: role,
    })
    const record = this.requireRecord(child.id)
    await this.launch(record, { skipGoal: true })
    if (!record.session) throw new Error(record.task.lastError ?? `角色 ${role} 会话启动失败`)
    const plan = parent.plan
    if (plan) {
      plan.roleTaskIds = { ...plan.roleTaskIds, [role]: child.id }
      this.updatePlanState(parent.id, plan)
    }
    return child.id
  }

  /** 本轮新增的助手正文（角色产出）。 */
  private assistantTextSince(taskId: string, seq: number): string {
    const rows = this.timelineFor(taskId).readAll<{ seq?: number; kind?: string; text?: string }>()
    return rows
      .filter((row) => (row.seq ?? 0) > seq && row.kind === 'assistant' && row.text)
      .map((row) => row.text)
      .join('\n\n')
  }

  /** 计划收尾：关掉所有角色子会话，释放子进程。 */
  async closePlanRoles(parentTaskId: string): Promise<void> {
    const ids = this.getTask(parentTaskId)?.plan?.roleTaskIds ?? {}
    for (const id of Object.values(ids)) {
      if (!id) continue
      const record = this.records.get(id)
      if (!record) continue
      await record.bridge?.dispose()
      record.session = null
      record.bridge = null
    }
  }

  /** Park a plan task on a human gate / failure without a state-machine event. */
  parkPlanTask(taskId: string, error?: string): Task {
    const record = this.requireRecord(taskId)
    record.task.status = 'needs_you'
    if (error) record.task.lastError = error
    this.persistAndEmit(record)
    return record.task
  }

  /** Move a parked plan task back to running (orchestrator resumes advancing). */
  resumePlanTask(taskId: string): Task {
    const record = this.requireRecord(taskId)
    record.task.status = 'running'
    record.lastActivityAt = Date.now()
    record.task.lastError = undefined
    this.persistAndEmit(record)
    return record.task
  }

  /** Plan finished: park at review so the user can accept the deliverable. */
  finishPlanTask(taskId: string): Task {
    const record = this.requireRecord(taskId)
    record.task.status = 'review'
    this.persistAndEmit(record)
    return record.task
  }

  /** Write an orchestrator marker into the task timeline. */
  planMarker(taskId: string, level: 'info' | 'note' | 'warn' | 'error', text: string): void {
    this.appendEvents(taskId, [...marker(level, text)])
  }

  /** Write an API-role artifact into the timeline as a committed assistant row. */
  planAssistantRow(taskId: string, text: string): void {
    this.appendEvents(taskId, [{ kind: 'assistant', messageId: `plan_${randomUUID().slice(0, 8)}`, text }])
  }

  /** Rename after the clarify stage picked the plan name. */
  renamePlanTask(taskId: string, title: string): void {
    const record = this.requireRecord(taskId)
    record.task.title = title
    this.persistAndEmit(record)
  }

  // ---- 目标模式（GoalService 编排器专用） ----

  /** Persist orchestrator state (GoalService owns the goal state machine). */
  updateGoalState(taskId: string, goalState: GoalState): Task {
    const record = this.requireRecord(taskId)
    record.task.goalState = goalState
    this.persistAndEmit(record)
    return record.task
  }

  /** Budget-guard round-exhausted signal; consumed by the next runGoalTurn. */
  noteGoalBudget(taskId: string): void {
    const record = this.records.get(taskId)
    if (record) record.goalExhausted = true
  }

  /**
   * Run one goal round. Unlike runPlanTurn this waits for queued user messages
   * to drain first (interjections keep their order), then sends the round
   * prompt and waits for the whole chain to settle. A steer cancel bumps the
   * epoch and chains a replacement, so the wait loop simply follows it.
   */
  async runGoalTurn(taskId: string, text: string): Promise<{ status: TaskStatus; exhausted: boolean; text: string }> {
    const record = this.requireRecord(taskId)
    if (!record.session) await this.startPlanSession(taskId)
    while (record.outstanding > 0) {
      await record.inFlight?.catch(() => undefined)
    }
    if (record.task.status === 'cancelled') return { status: 'cancelled', exhausted: false, text: '' }
    record.goalExhausted = false
    const before = this.seqs.get(taskId) ?? 0
    this.runPrompt(record, text, [], turnStartEvent(record.task.status))
    while (record.outstanding > 0) {
      await record.inFlight?.catch(() => undefined)
    }
    const exhausted = Boolean(record.goalExhausted)
    record.goalExhausted = false
    return { status: record.task.status, exhausted, text: this.assistantTextSince(taskId, before) }
  }

  async startTask(taskId: string): Promise<Task> {
    const record = this.requireRecord(taskId)
    // Double clicks arrive before the status flips: share the first launch.
    if (record.starting) {
      await record.starting.catch(() => undefined)
      return record.task
    }
    if (record.task.status === 'running') return record.task
    // Each running task owns a DSH child process. Without a cap, clicking many
    // tasks would spawn an unbounded number of runtimes and starve the machine.
    const running = this.runningCount()
    if (running >= MAX_CONCURRENT_TASKS) {
      // There is no manual dispatch button anymore: park the task so its
      // "继续" button offers the retry once a slot frees up.
      const message = `同时运行的任务已达上限（${MAX_CONCURRENT_TASKS}）。请先验收或叫停其中一个再开始新的。`
      this.recordFailure(record, new Error(message))
      throw new Error(message)
    }

    const launching = this.launch(record).finally(() => {
      record.starting = null
    })
    record.starting = launching
    await launching
    return record.task
  }

  /**
   * Boot the runtime for a queued task.
   *
   * The status flips to `running` and the goal lands in the timeline BEFORE the
   * child is spawned: a cold DSH start takes seconds, and the UI must show the
   * turn started instead of waiting on an invisible handshake.
   */
  private async launch(record: TaskRecord, opts?: { skipGoal?: boolean }): Promise<Task> {
    const taskId = record.task.id
    const epoch = this.beginTurn(record, record.task.goal, record.task.attachments ?? [], turnStartEvent(record.task.status), record.task.capabilities ?? [])

    const settings = this.withEffectiveProviders()
    writePatch(this.deps.dshHome, settings, this.personaExtras())
    const patchPath = join(this.deps.dshHome, 'workstation.patch.yml')

    const credentialEnv = this.childEnv(record, settings)
    const grant = this.writeGrantPatch(taskId, record.task.workspaceId)
    if (grant.skipped.length > 0) {
      this.appendEvents(taskId, [
        ...marker('warn', `以下源文件夹不可用（不存在、非目录或符号链接），已跳过授权：${grant.skipped.join('、')}`),
      ])
    }
    const streamPatch = this.writeStreamPatch(taskId)
    const budgetPatch = this.writeBudgetPatch(taskId)
    const memoryPatch = this.writeMemoryPatch(taskId)
    const deliverablePatch = this.writeDeliverablePatch(taskId)
    const contextPatch = this.writeRoleContextPatch(taskId, settings)
    const guardPatch = this.writeContextGuardPatch(taskId)

    const patches = [patchPath]
    if (grant.path) patches.push(grant.path)
    if (streamPatch.path) patches.push(streamPatch.path)
    if (budgetPatch.path) patches.push(budgetPatch.path)
    if (memoryPatch.path) patches.push(memoryPatch.path)
    if (deliverablePatch.path) patches.push(deliverablePatch.path)
    if (contextPatch.path) patches.push(contextPatch.path)
    if (guardPatch.path) patches.push(guardPatch.path)

    const bridge = new AcpBridge({
      dshHome: this.deps.dshHome,
      patches,
      nodePath: settings.nodePath,
      env: credentialEnv,
      onUpdate: (notification) => this.handleUpdate(taskId, notification),
      onPermission: async (params) => {
        const decision = await this.askForApproval(taskId, params)
        return { outcome: { outcome: 'selected', optionId: decision } }
      },
      onExit: (info) => this.handleChildExit(taskId, bridge, info),
    })

    try {
      await bridge.connect()
      discardGrantPatch(grant.path)
      discardGrantPatch(streamPatch.path)
      discardGrantPatch(budgetPatch.path)
      discardGrantPatch(memoryPatch.path)
      discardGrantPatch(guardPatch.path)
      this.bridges.add(bridge)
      const session = await bridge.openSession({
        cwd: record.task.cwd,
        mcpServers: [
          ...this.selectedMcp(record, settings),
          ...(this.deps.paneBridgeEntries?.(record.task.id) ?? []),
        ] as never,
      })
      record.session = session
      record.bridge = bridge
      record.task.sessionId = session.sessionId
      this.bySession.set(session.sessionId, record.task.id)

      await this.applyModel(record, session)

      // A cancel can land during the cold start. The epoch already guards the
      // prompt, but the child would otherwise idle until the app exits.
      if (record.task.status !== 'running') {
        this.bySession.delete(session.sessionId)
        record.session = null
        record.bridge = null
        bridge.dispose()
        this.bridges.delete(bridge)
        return record.task
      }

      // The user row and `running` status were already written by beginTurn;
      // only the ACP prompt is left to send. Plan sessions skip the goal: the
      // orchestrator sends its own stage prompts via runPlanTurn.
      if (!opts?.skipGoal) {
        this.dispatchPrompt(record, epoch, record.task.goal, record.task.attachments ?? [], undefined, false, record.task.capabilities ?? [])
      }

      return record.task
    } catch (error) {
      discardGrantPatch(grant.path)
      discardGrantPatch(streamPatch.path)
      discardGrantPatch(budgetPatch.path)
      discardGrantPatch(memoryPatch.path)
      discardGrantPatch(guardPatch.path)
      record.session = null
      record.bridge = null
      // A cancel or a child exit may already have parked the task; recording a
      // failure then would be an illegal transition and mask the real cause.
      if (record.task.status === 'running') {
        this.recordFailure(record, error)
      } else {
        const raw = error instanceof Error ? error.message : String(error)
        this.appendEvents(taskId, [...marker('error', raw)])
      }
      bridge.dispose()
      this.bridges.delete(bridge)
      throw error
    }
  }

  /**
   * Continue a parked task. Tries to reattach to the original session first;
   * if that fails (log deleted, cwd changed) it degrades to a fresh session that
   * carries the original goal and the most recent user messages as context.
   *
   * Returns which path was taken so the UI can explain it.
   */
  async continueTask(
    taskId: string,
    text?: string,
  ): Promise<{ mode: 'resumed' | 'recreated'; task: Task }> {
    const record = this.requireRecord(taskId)
    // Launching a second runtime over this one is worse than a no-op: share it.
    if (record.starting) {
      await record.starting.catch(() => undefined)
      return { mode: 'resumed', task: record.task }
    }
    // The instruction must be built before the user row is written, or it would
    // echo the message it is about to send.
    const instruction = text ?? this.buildContinuationPrompt(taskId)
    // Show the turn immediately; the reattach takes seconds on a cold child.
    const attachments = text ? [] : (record.task.attachments ?? [])
    // Replaying the original goal also replays the capabilities pinned at creation.
    const capabilities = text ? [] : (record.task.capabilities ?? [])
    const epoch = this.beginTurn(record, text ?? '继续', attachments, turnStartEvent(record.task.status), capabilities)
    const reattaching = this.reattach(record, epoch, text, instruction, capabilities).finally(() => {
      record.starting = null
    })
    record.starting = reattaching
    const mode = await reattaching
    return { mode, task: record.task }
  }

  /** Reattach the runtime for a turn whose user row is already written. */
  private async reattach(
    record: TaskRecord,
    epoch: number,
    text: string | undefined,
    instruction: string,
    capabilities: PromptCapability[] = [],
  ): Promise<'resumed' | 'recreated'> {
    let mode: 'resumed' | 'recreated'
    try {
      mode = await this.reopenSession(record)
    } catch (error) {
      this.recordFailure(record, error)
      throw error
    }
    // A cancel during the cold start already parked the task; the epoch guards
    // the prompt, so do not send it into a turn the user stopped.
    if (record.task.status !== 'running') return mode
    const attachments = text ? [] : (record.task.attachments ?? [])
    this.dispatchPrompt(record, epoch, text ?? '继续', attachments, instruction, false, capabilities)
    return mode
  }

  /**
   * Bring back a live session for a parked or restarted task: reattach to the
   * persisted ACP session, and fall back to a fresh one when that is impossible
   * (session log deleted, cwd gone, DSH refused). Leaves record.session set.
   */
  private async reopenSession(
    record: TaskRecord,
    opts: { recreate?: boolean } = {},
  ): Promise<'resumed' | 'recreated'> {
    const taskId = record.task.id
    const settings = this.withEffectiveProviders()
    writePatch(this.deps.dshHome, settings, this.personaExtras())
    const patchPath = join(this.deps.dshHome, 'workstation.patch.yml')

    // A previous child may still hold the session; start from a clean bridge.
    if (record.session) {
      record.session.dispose()
      record.session = null
    }
    // A replaced child must be reaped, or every reopen leaks a DSH process.
    if (record.bridge) {
      record.bridge.dispose()
      this.bridges.delete(record.bridge)
      record.bridge = null
    }

    // Grants are runtime-only in DSH; after a resume or recreate the extra
    // source folders must be re-granted or the next write outside the cwd fails.
    const grant = this.writeGrantPatch(taskId, record.task.workspaceId)
    if (grant.skipped.length > 0) {
      this.appendEvents(taskId, [
        ...marker('warn', `以下源文件夹不可用（不存在、非目录或符号链接），已跳过授权：${grant.skipped.join('、')}`),
      ])
    }
    const streamPatch = this.writeStreamPatch(taskId)
    const budgetPatch = this.writeBudgetPatch(taskId)
    const memoryPatch = this.writeMemoryPatch(taskId)
    const deliverablePatch = this.writeDeliverablePatch(taskId)
    const contextPatch = this.writeRoleContextPatch(taskId, settings)
    const guardPatch = this.writeContextGuardPatch(taskId)

    const patches = [patchPath]
    if (grant.path) patches.push(grant.path)
    if (streamPatch.path) patches.push(streamPatch.path)
    if (budgetPatch.path) patches.push(budgetPatch.path)
    if (memoryPatch.path) patches.push(memoryPatch.path)
    if (deliverablePatch.path) patches.push(deliverablePatch.path)
    if (contextPatch.path) patches.push(contextPatch.path)
    if (guardPatch.path) patches.push(guardPatch.path)

    const bridge = new AcpBridge({
      dshHome: this.deps.dshHome,
      patches,
      nodePath: settings.nodePath,
      env: this.childEnv(record, settings),
      onUpdate: (notification) => this.handleUpdate(taskId, notification),
      onPermission: async (params) => {
        const decision = await this.askForApproval(taskId, params)
        return { outcome: { outcome: 'selected', optionId: decision } }
      },
      onExit: (info) => this.handleChildExit(taskId, bridge, info),
    })

    try {
      await bridge.connect()
    } catch (error) {
      discardGrantPatch(grant.path)
      discardGrantPatch(streamPatch.path)
      discardGrantPatch(budgetPatch.path)
      discardGrantPatch(memoryPatch.path)
      discardGrantPatch(guardPatch.path)
      bridge.dispose()
      throw error
    }
    discardGrantPatch(grant.path)
    discardGrantPatch(streamPatch.path)
    discardGrantPatch(budgetPatch.path)
    discardGrantPatch(memoryPatch.path)
    discardGrantPatch(guardPatch.path)
    this.bridges.add(bridge)

    let mode: 'resumed' | 'recreated' = 'resumed'
    let session: OpenSession
    try {
      if (!record.task.sessionId) throw new Error('没有可恢复的会话')
      await bridge.resumeSession({
        sessionId: record.task.sessionId,
        cwd: record.task.cwd,
        // A resumed session must re-mount the MCP servers it had; otherwise the
        // browser tools vanish after every continue/restart.
        mcpServers: [
          ...this.selectedMcp(record, settings),
          ...(this.deps.paneBridgeEntries?.(record.task.id) ?? []),
        ] as never,
      })
      session = await bridge.attachResumed({
        sessionId: record.task.sessionId,
        cwd: record.task.cwd,
      })
      // A resumed session restores the model it was parked with; re-apply in
      // case the user switched models while the task was parked.
      if (record.task.model) await this.applyModel(record, session)
    } catch (error) {
      if (opts.recreate === false) {
        bridge.dispose()
        this.bridges.delete(bridge)
        throw error
      }
      mode = 'recreated'
      record.task.attempt += 1
      // A recreate is a silent fallback: the continuation prompt re-injects the
      // goal and recent instructions, so the turn proceeds normally. Log it as
      // info (hidden from the timeline) instead of alarming the user.
      const reason = error instanceof Error ? error.message : String(error)
      this.appendEvents(taskId, [
        ...marker('info', `无法恢复原会话（${reason}），已新建会话继续。`),
      ])
      try {
        session = await bridge.openSession({
          cwd: record.task.cwd,
          mcpServers: [
            ...this.selectedMcp(record, settings),
            ...(this.deps.paneBridgeEntries?.(record.task.id) ?? []),
          ] as never,
        })
        record.task.sessionId = session.sessionId
        // A fresh session boots with DSH's default model, which may have no
        // credentials. Re-apply the task's chosen model before prompting.
        await this.applyModel(record, session)
      } catch (fatal) {
        // Neither the original nor a new session came up: drop the child so a
        // later retry does not stack a second runtime on top of this one.
        bridge.dispose()
        this.bridges.delete(bridge)
        throw fatal
      }
    }

    record.session = session
    record.bridge = bridge
    this.bySession.set(session.sessionId, record.task.id)
    return mode
  }

  /** Goal + recent instructions, for the recreate-fallback path. */
  private buildContinuationPrompt(taskId: string): string {
    const record = this.requireRecord(taskId)
    const recent = this.getTimeline(taskId)
      .filter((event) => event.kind === 'user')
      .slice(-3)
      .map((event) => (event.kind === 'user' ? `- ${event.text}` : ''))
      .join('\n')
    return `继续此前未完成的任务。\n\n原始目标：\n${record.task.goal}\n\n最近的指令：\n${recent}\n\n请继续推进。`
  }

  /**
   * Append a message to an existing conversation. If the runtime is gone
   * (app restarted, child exited) this reattaches to the persisted session
   * first, so typing into an old session just works instead of failing with
   * "no session". A turn already in flight still queues behind it.
   */
  async sendPrompt(taskId: string, text: string, attachments: PromptAttachment[] = [], capabilities: PromptCapability[] = []): Promise<Task> {
    const record = this.requireRecord(taskId)
    const pending = normalizeAttachments(attachments)
    const caps = normalizeCapabilities(capabilities)
    if (record.session) {
      // Recheck after the await inside the queue: a second message racing this
      // one sees the first turn still in flight and queues.
      if (record.outstanding > 0) return this.enqueuePrompt(taskId, text, pending, caps)
      this.runPrompt(record, text, pending, turnStartEvent(record.task.status), undefined, false, caps)
      return record.task
    }
    if (record.task.status === 'queued') {
      throw new Error('任务正在启动中，请稍候再发送')
    }
    // Another send is already opening the runtime: wait for it, then go behind
    // whatever it produced instead of spawning a second child.
    if (record.starting) {
      await record.starting.catch(() => undefined)
      if (!record.session) throw new Error('运行时连接已失效，请重发一次以重新接入会话')
      if (record.outstanding > 0) return this.enqueuePrompt(taskId, text, pending, caps)
      this.runPrompt(record, text, pending, turnStartEvent(record.task.status), undefined, false, caps)
      return record.task
    }
    // The recreated-session prompt must not include the message we are about to
    // append, so snapshot the prior context before writing the user row.
    const priorContext = this.buildContinuationPrompt(taskId)
    // Show the turn immediately; the reattach takes seconds on a cold child.
    const epoch = this.beginTurn(record, text, pending, turnStartEvent(record.task.status), caps)
    record.starting = this.sendAfterAttach(record, epoch, text, pending, priorContext, caps).finally(() => {
      record.starting = null
    })
    await record.starting
    return record.task
  }

  /** Reattach for an already-visible turn, then send its prompt. */
  private async sendAfterAttach(
    record: TaskRecord,
    epoch: number,
    text: string,
    attachments: PromptAttachment[],
    priorContext: string,
    capabilities: PromptCapability[] = [],
  ): Promise<Task> {
    let mode: 'resumed' | 'recreated'
    try {
      mode = await this.ensureSession(record)
    } catch (error) {
      this.recordFailure(record, error)
      throw error
    }
    // The user may cancel or the child may die during the cold reattach; the
    // epoch already guards the prompt, so just leave the reopened runtime be.
    if (record.task.status !== 'running') return record.task
    // A recreated session has no history, so the new message alone would drop
    // the old context; prepend the goal and recent instructions for the model.
    const instruction = mode === 'recreated'
      ? `${priorContext}\n\n用户最新指令：\n${text}`
      : undefined
    this.dispatchPrompt(record, epoch, text, attachments, instruction, false, capabilities)
    return record.task
  }

  /** Reattach at most once per task even if several sends arrive together. */
  private ensureSession(
    record: TaskRecord,
    opts: { recreate?: boolean } = {},
  ): Promise<'resumed' | 'recreated'> {
    if (record.session) return Promise.resolve('resumed')
    if (!record.resuming) {
      record.resuming = this.reopenSession(record, opts).finally(() => {
        record.resuming = null
      })
    }
    return record.resuming
  }

  /** Append one message behind the running turn; it is sent in order later. */
  enqueuePrompt(taskId: string, text: string, attachments: PromptAttachment[] = [], capabilities: PromptCapability[] = []): Task {
    const record = this.requireRecord(taskId)
    if (!record.session) throw new Error('运行时连接已失效，请重发一次以重新接入会话')
    // A prompt is still with ACP (possibly parked on an approval): queue it so
    // it is not rejected as "already in flight" and is not lost.
    if (record.outstanding > 0) {
      const entry: QueuedPrompt = {
        id: `q_${randomUUID().slice(0, 8)}`,
        text,
        attachments: normalizeAttachments(attachments),
        capabilities: normalizeCapabilities(capabilities),
        createdAt: Date.now(),
      }
      record.task.queued = enqueuePrompt(record.task.queued ?? [], entry)
      this.persistAndEmit(record)
      return record.task
    }
    this.runPrompt(record, text, normalizeAttachments(attachments), turnStartEvent(record.task.status), undefined, false, capabilities)
    return record.task
  }

  /** Edit or drop one waiting message, or move it to another slot. */
  updateQueue(
    taskId: string,
    queueId: string,
    action:
      | { kind: 'edit'; text: string }
      | { kind: 'remove' }
      | { kind: 'move'; toIndex: number },
  ): Task {
    const record = this.requireRecord(taskId)
    const queue = record.task.queued ?? []
    const next =
      action.kind === 'edit'
        ? editQueued(queue, queueId, action.text)
        : action.kind === 'remove'
          ? removeQueued(queue, queueId)
          : moveQueued(queue, queueId, action.toIndex)
    record.task.queued = next
    this.persistAndEmit(record)
    return record.task
  }

  /**
   * Send one waiting message right now. ACP cannot inject a message into a
   * running turn, so this interrupts the current turn and prompts with it.
   */
  async steerQueued(taskId: string, queueId: string): Promise<Task> {
    const record = this.requireRecord(taskId)
    const entry = findQueued(record.task.queued ?? [], queueId)
    if (!entry) return record.task
    record.task.queued = removeQueued(record.task.queued ?? [], queueId)
    this.persistAndEmit(record)
    try {
      await record.session?.cancel()
    } catch {
      // A dead session cannot be cancelled; the prompt below still reports the real error.
    }
    // `reopen` needs a status that accepts it; a running turn, or one parked on
// an approval (needs_you) whose prompt is still in flight, is cancelled first.
    if (record.task.status === 'running' || record.task.status === 'needs_you') {
      this.setStatus(record, { type: 'cancel' })
    }
    this.appendEvents(taskId, [...marker('warn', '已插话：打断本轮并立即发送')])
    this.runPrompt(record, entry.text, entry.attachments, turnStartEvent(record.task.status), undefined, true, entry.capabilities ?? [])
    return record.task
  }

  /**
   * Start one turn: append the user row, move the status machine, prompt, and
   * route the outcome. Only the newest epoch may settle the task or drain the
   * queue, so a cancelled turn cannot clobber the turn that replaced it.
   */
  private runPrompt(
    record: TaskRecord,
    text: string,
    attachments: PromptAttachment[],
    event: TaskEvent | null,
    instruction?: string,
    afterInFlight = false,
    capabilities: PromptCapability[] = [],
  ): void {
    if (!record.session) throw new Error('任务尚未建立会话，无法追加指令')
    const epoch = this.beginTurn(record, text, attachments, event, capabilities)
    this.dispatchPrompt(record, epoch, text, attachments, instruction, afterInFlight, capabilities)
  }

  /**
   * Open a new turn: bump the epoch, write the user row, move the status.
   * Split from dispatchPrompt so a cold start can show the turn immediately
   * and only send the ACP prompt once the child has finished handshaking.
   * A null event means the task is already `running` (orchestrator-managed
   * turn, e.g. cold boot with skipGoal), so no transition is applied.
   */
  private beginTurn(
    record: TaskRecord,
    text: string,
    attachments: PromptAttachment[],
    event: TaskEvent | null,
    capabilities: PromptCapability[] = [],
  ): number {
    record.promptEpoch += 1
    const epoch = record.promptEpoch
    // A new turn owns a fresh stream buffer and a fresh retry budget.
    record.partialText = ''
    record.partialThought = ''
    record.moderationRetried = false
    // A previous turn's failure no longer describes this task; keep it from
    // painting a stale 失败 bubble or a false match in the failed filter.
    record.task.lastError = undefined
    this.appendEvents(record.task.id, [
      {
        kind: 'user',
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(capabilities.length > 0 ? { capabilities } : {}),
      },
    ])
    // Mark where this turn begins so a silent settlement can name its own rows.
    record.turnStartSeq = this.seqs.get(record.task.id) ?? 0
    this.setStatus(record, event)
    return epoch
  }

  /** Send the ACP prompt for an opened turn and route its outcome. */
  private dispatchPrompt(
    record: TaskRecord,
    epoch: number,
    text: string,
    attachments: PromptAttachment[],
    instruction?: string,
    afterInFlight = false,
    capabilities: PromptCapability[] = [],
  ): void {
    // ACP admits one prompt per session: after a cancel the slot frees only when
    // the previous request returns, so a replacement waits for it.
    const pending = afterInFlight ? record.inFlight : null
    const start = pending ? pending.then(() => undefined, () => undefined) : Promise.resolve()
    record.outstanding += 1
    const run = start
      .then(() => {
        if (record.promptEpoch !== epoch) return null
        if (!record.session) throw new Error('任务尚未建立会话，无法追加指令')
        return record.session.prompt(buildPromptBlocks(this.turnPrompt(record, instruction ?? text, capabilities), attachments))
      })
      .then(
        (response) => {
          record.outstanding -= 1
          if (response === null || record.promptEpoch !== epoch) return
          this.noteSilentTurn(record)
          this.setStatus(record, { type: 'prompt-settled' })
          this.drainQueue(record)
        },
        (error: unknown) => {
          record.outstanding -= 1
          if (record.promptEpoch !== epoch) return
          // Output moderation is probabilistic — the identical answer streamed
          // through on a resend — so retry the same turn once, silently. The
          // half-written text from the cut-off attempt is dropped; the retry
          // restarts the buffer via its own stream `start`.
          if (!record.moderationRetried && isOutputModerationError(error instanceof Error ? error.message : String(error))) {
            record.moderationRetried = true
            record.partialText = ''
            record.partialThought = ''
            this.retryPrompt(record, epoch, text, attachments, instruction, capabilities)
            return
          }
          this.recordFailure(record, error)
        },
      )
    record.inFlight = run
  }

  /**
   * Re-send the current turn's prompt after a retryable failure. Stays inside
   * the same turn (no new user row, no status change): the original prompt has
   * already returned, so ACP's one-prompt slot is free. A failure here falls
   * through to the normal failure path.
   */
  private retryPrompt(
    record: TaskRecord,
    epoch: number,
    text: string,
    attachments: PromptAttachment[],
    instruction?: string,
    capabilities: PromptCapability[] = [],
  ): void {
    // Leave a trace so a recovered turn is not a silent mystery in the log.
    this.appendEvents(record.task.id, [...marker('info', '输出内容审查未通过，已自动重试一次')])
    record.outstanding += 1
    const run = Promise.resolve()
      .then(() => {
        if (record.promptEpoch !== epoch) return null
        if (!record.session) throw new Error('任务尚未建立会话，无法追加指令')
        return record.session.prompt(buildPromptBlocks(this.turnPrompt(record, instruction ?? text, capabilities), attachments))
      })
      .then(
        (response) => {
          record.outstanding -= 1
          if (response === null || record.promptEpoch !== epoch) return
          this.noteSilentTurn(record)
          this.setStatus(record, { type: 'prompt-settled' })
          this.drainQueue(record)
        },
        (error: unknown) => {
          record.outstanding -= 1
          if (record.promptEpoch !== epoch) return
          this.recordFailure(record, error)
        },
      )
    record.inFlight = run
  }

  /** After a turn settles, send the next waiting message if any. */
  private drainQueue(record: TaskRecord): void {
    const { head, rest } = shiftQueued(record.task.queued ?? [])
    if (!head) return
    if (!record.session) {
      // The child died while the turn was running; keep the message queued and
      // let the failure path park the task instead of dropping it.
      return
    }
    record.task.queued = rest
    this.persistAndEmit(record)
    try {
      this.runPrompt(record, head.text, head.attachments, turnStartEvent(record.task.status), undefined, false, head.capabilities ?? [])
    } catch (error) {
      this.recordFailure(record, error)
    }
  }

  private persistAndEmit(record: TaskRecord): void {
    record.task.updatedAt = Date.now()
    this.persistTask(record.task)
    this.emitTask(record.task)
  }

  async cancelTask(taskId: string): Promise<Task> {
    const record = this.requireRecord(taskId)
    // A cancelled turn settles later; it must not report success or drain the queue.
    record.promptEpoch += 1
    if (record.session) {
      try {
        await record.session.cancel()
      } catch {
        // A dead session cannot be cancelled; the state change below still holds.
      }
    }
    // A user stop is the same cutoff as a crash for the answer: salvage what
    // already streamed, otherwise the turn vanishes without a trace.
    this.flushPartial(record)
    this.setStatus(record, { type: 'cancel' })
    this.appendEvents(taskId, [...marker('warn', '已请求取消')])
    // Stopping the turn also drops what the user queued for it; keeping those
    // messages would send them the moment the task is resumed.
    if ((record.task.queued ?? []).length > 0) {
      record.task.queued = []
      this.persistAndEmit(record)
    }
    return record.task
  }

  /**
   * Switch the model of a live session between turns.
   *
   * ACP sessions keep their config options for the whole lifetime, so a model
   * picked before the task started can still be changed mid-conversation; the
   * next prompt uses the new model and earlier context is preserved. Refused
   * while a turn is in flight because setConfigOption is not meant to race a
   * running prompt.
   */
  async switchModel(taskId: string, model: ModelRef): Promise<Task> {
    const record = this.requireRecord(taskId)
    if (record.task.status === 'running') {
      throw new Error('任务运行中，等本轮结束后再切换模型')
    }
    // Reject providers the workstation does not serve, so a stale caller cannot
    // drag DSH's built-in route back into the session.
    if (!this.allowedProviderIds(this.withEffectiveProviders()).has(model.provider)) {
      throw new Error(`未知或不授权的厂商: ${model.provider}`)
    }
    if (!record.session) {
      // No live session (never started / parked with a dead child): just record
      // the choice; it is applied when the task starts or is resumed.
      record.task.model = model
      this.persistTask(record.task)
      this.emitTask(record.task)
      return record.task
    }

    const value = encodeModelValue(model.provider, model.model)
    const applied = await record.session.setModel(value)
    const current = applied.configOptions?.find((opt) => opt.id === 'model')?.currentValue
    if (current !== value) {
      throw new Error(`模型切换未生效：期望 ${value}，实际 ${current ?? '(无)'}`)
    }
    // The option set can change with the model (e.g. reasoning support), so the
    // timeline records the authoritative post-switch snapshot.
    this.appendEvents(taskId, [
      ...projectConfig(this.filteredConfig(toConfigOptions(applied.configOptions), this.allowedProviderIds(this.withEffectiveProviders()))),
    ])
    record.task.model = decodeModelValue(current)
    record.task.updatedAt = Date.now()
    this.persistTask(record.task)
    this.emitTask(record.task)
    return record.task
  }

  acceptTask(taskId: string): Task {
    const record = this.requireRecord(taskId)
    this.setStatus(record, { type: 'accept' })
    return record.task
  }

  /** Rename a session; only the display title changes, the goal stays. */
  renameTask(taskId: string, title: string): Task {
    const record = this.requireRecord(taskId)
    const next = title.trim()
    if (!next) throw new Error('会话名称不能为空')
    record.task.title = next
    record.task.updatedAt = Date.now()
    this.persistTask(record.task)
    this.emitTask(record.task)
    return record.task
  }

  /** Hide a session from the list without touching its data. */
  archiveTask(taskId: string): Task {
    const record = this.requireRecord(taskId)
    record.task.archivedAt = Date.now()
    this.persistTask(record.task)
    this.emitTask(record.task)
    return record.task
  }

  /** Float a session to the top of 最近 (or its workspace group). */
  pinTask(taskId: string, pinned: boolean): Task {
    const record = this.requireRecord(taskId)
    record.task.pinnedAt = pinned ? Date.now() : null
    this.persistTask(record.task)
    this.emitTask(record.task)
    return record.task
  }

  /** Flag a session as having new output nobody has seen yet. */
  markTaskUnread(taskId: string): Task {
    const record = this.requireRecord(taskId)
    if (record.task.unread) return record.task
    record.task.unread = true
    this.persistTask(record.task)
    this.emitTask(record.task)
    return record.task
  }

  /** Clear the unread flag (opened from the App or viewed on the desktop). */
  markTaskRead(taskId: string): Task {
    const record = this.requireRecord(taskId)
    if (!record.task.unread) return record.task
    record.task.unread = false
    this.persistTask(record.task)
    this.emitTask(record.task)
    return record.task
  }

  /** True when the provider belongs to the providers this app can serve. */
  isProviderAllowed(provider: string): boolean {
    return this.allowedProviderIds(this.withEffectiveProviders()).has(provider)
  }

  /**
   * Copy a session into a new branch at the chosen assistant reply.
   *
   * The new Task carries the forked DSH session id but no live child: it is
   * created parked (`accepted`) and the first message in it reuses the normal
   * reopen path, which resumes the seeded session with full inherited context.
   *
   * Throws when the source never started, its log is gone, or the session is
   * running (a branch needs a settled boundary).
   */
  branchTask(taskId: string, fromMessageId: string | null): Task {
    const record = this.requireRecord(taskId)
    if (record.task.status === 'running' || record.task.status === 'queued') {
      throw new Error('会话正在运行，等这一轮结束后再分支')
    }
    const logDir = this.sessionLogDir(taskId)
    if (!logDir) throw new Error('该会话没有可用的 DSH 日志，无法分支（可能还没开始过）')

    const result = writeBranchSession({ sourceLogDir: logDir, fromMessageId })

    const store = this.tasksFile.read()
    const now = Date.now()
    const child: Task = {
      id: `task_${randomUUID().slice(0, 8)}`,
      workspaceId: record.task.workspaceId,
      title: nextBranchTitle(this.listTasks().map((task) => task.title), record.task.title),
      goal: record.task.goal,
      model: record.task.model,
      status: 'accepted',
      sessionId: result.childSessionId,
      cwd: record.task.cwd,
      mcpServerIds: record.task.mcpServerIds,
      permissionMode: record.task.permissionMode,
      attempt: 0,
      createdAt: now,
      updatedAt: now,
    }
    store.tasks.push(child)
    this.records.set(child.id, {
      task: child,
      session: null,
      lastActivityAt: 0,
      bridge: null,
      promptEpoch: 0,
      inFlight: null,
      outstanding: 0,
      resuming: null,
      starting: null,
      partialText: '',
      partialThought: '',
      moderationRetried: false,
      turnStartSeq: 0,
    })
    // The branch's visible transcript mirrors what it inherited, so the new
    // session does not look empty before its first message.
    this.seedBranchTimeline(child.id, record.task.id, fromMessageId)
    this.tasksFile.write(store)
    this.tasksFile.flush()
    this.emitTask(child)
    return child
  }

  /**
   * Copy the inherited portion of the source timeline into the branch.
   *
   * Timeline seq and DSH event seq are independent numbering, so the cut is
   * found by the assistant message id the user branched from (inclusive), or
   * the whole transcript when branching from the end.
   */
  private seedBranchTimeline(childId: string, sourceId: string, fromMessageId: string | null): void {
    const rows = this.getTimeline(sourceId).filter((event) => event.kind !== 'usage')
    let cut = rows.length
    if (fromMessageId) {
      const index = rows.findIndex(
        (event) => event.kind === 'assistant' && event.messageId === fromMessageId,
      )
      if (index >= 0) cut = index + 1
    }
    const inherited = rows.slice(0, cut)
    this.appendEvents(childId, [...marker('info', '已从此前会话分叉，继续对话即可')])
    for (const event of inherited) {
      this.appendEvents(childId, [pendingOf(event)] as PendingEvent[])
    }
  }

  /**
   * Rewind a task to just before one of its user messages, then send the
   * edited text as that message's replacement.
   *
   * The ACP session is not editable in place, so the rewind builds a seeded
   * session holding only the turns before the edited prompt (same technique as
   * branch), drops the live child, and lets the normal send path resume it. The
   * timeline is truncated at that message so the transcript matches the model.
   * `seq` is the timeline seq of the user row being replaced.
   */
  async resendTask(
    taskId: string,
    seq: number,
    text: string,
    attachments: PromptAttachment[] = [],
    capabilities: PromptCapability[] = [],
  ): Promise<Task> {
    const record = this.requireRecord(taskId)
    if (record.task.kind === 'plan' || record.task.kind === 'plan-role') {
      throw new Error('计划任务的流程由计划驱动，不能直接编辑消息')
    }
    if (record.task.status === 'running' || record.task.status === 'queued') {
      throw new Error('任务正在运行，等这一轮结束后再编辑发送')
    }
    if (record.outstanding > 0) throw new Error('还有一轮正在收尾，请稍后再编辑发送')

    const rows = this.getTimeline(taskId)
    const targetIndex = rows.findIndex((event) => event.seq === seq)
    if (targetIndex < 0 || rows[targetIndex].kind !== 'user') {
      throw new Error('找不到要编辑的消息')
    }
    const target = rows[targetIndex]
    if (target.kind !== 'user') throw new Error('找不到要编辑的消息')
    const priorUserMessages = rows
      .slice(0, targetIndex)
      .filter((event) => event.kind === 'user').length
    // The edited message's own attachments and capabilities survive unless the
    // caller replaced them: an edit changes the wording, not the pinned choice.
    const pending = normalizeAttachments(
      attachments.length > 0 ? attachments : target.attachments ?? [],
    )
    const caps = normalizeCapabilities(capabilities.length > 0 ? capabilities : target.capabilities ?? [])

    // The live child holds the full history in memory; drop it before pivoting.
    this.releaseRuntime(record)
    this.deps.rejectApprovals?.(taskId)
    record.partialText = ''
    record.partialThought = ''
    record.moderationRetried = false

    const logDir = this.sessionLogDir(taskId)
    let rewindWarning: string | null = null
    if (logDir) {
      try {
        if (priorUserMessages > 0) {
          const rewind = writeRewindSession({ sourceLogDir: logDir, beforeUserOrdinal: priorUserMessages })
          record.task.sessionId = rewind.childSessionId
        } else {
          // Editing the very first message discards all context: start clean.
          record.task.sessionId = null
        }
        rmSync(logDir, { recursive: true, force: true })
      } catch (error) {
        // A missing/odd log cannot be cut; fall back to a fresh session so the
        // edit still sends, and say so instead of failing the resend outright.
        const reason = error instanceof Error ? error.message : String(error)
        rewindWarning = `无法回退原会话（${reason}），已新建会话继续`
        record.task.sessionId = null
      }
    }

    const kept = rows.slice(0, targetIndex)
    this.rewriteTimeline(taskId, kept)
    // The warning must be appended after the rewrite, or the truncation drops it.
    if (rewindWarning) this.appendEvents(taskId, [...marker('warn', rewindWarning)])
    this.persistTask(record.task)
    this.emitTask(record.task)
    this.deps.onTimelineReset?.(taskId, rewindWarning ? this.getTimeline(taskId) : kept)

    return this.sendPrompt(taskId, text, pending, caps)
  }

  /** Tear down the live ACP child without touching persisted state. */
  private releaseRuntime(record: TaskRecord): void {
    if (record.session) {
      try {
        record.session.dispose()
      } catch {
        /* a dead session cannot be disposed; the rebind below still holds */
      }
      this.bySession.delete(record.session.sessionId)
      record.session = null
    }
    if (record.bridge) {
      record.bridge.dispose()
      this.bridges.delete(record.bridge)
      record.bridge = null
    }
    record.inFlight = null
    record.outstanding = 0
  }

  private rewriteTimeline(taskId: string, rows: TimelineEvent[]): void {
    this.timelineFor(taskId).rewrite(rows)
    const last = rows[rows.length - 1]
    this.seqs.set(taskId, last?.seq ?? 0)
  }

  restoreTask(taskId: string): Task {
    const record = this.requireRecord(taskId)
    record.task.archivedAt = null
    record.task.updatedAt = Date.now()
    this.persistTask(record.task)
    this.emitTask(record.task)
    return record.task
  }

  /**
   * Permanently delete a session from this machine: stop its child, drop the
   * timeline log, the DSH session log and the task row. Irreversible by design,
   * so the caller must have confirmed.
   */
  async deleteTask(taskId: string): Promise<void> {
    // The row can outlive its runtime record (a resumed app, or a stale row);
    // deleting by what is on disk keeps such a session removable instead of
    // failing with 任务不存在.
    const record = this.records.get(taskId)
    const stored = this.tasksFile.read().tasks.find((task) => task.id === taskId)
    if (!record && !stored) throw new Error(`任务不存在: ${taskId}`)
    // Tombstone first: everything below is async (cancel) or can race a late
    // child callback, and any of those paths would otherwise write the row back.
    this.deletedIds.add(taskId)
    this.deliveredPaths.delete(taskId)
    if (record && record.task.status === 'running') {
      try {
        await record.session?.cancel()
      } catch {
        /* a dead session cannot be cancelled; we kill the child below anyway */
      }
    }
    if (record) {
      record.session?.dispose()
      record.session = null
      const bridge = record.bridge
      if (bridge) {
        bridge.dispose()
        this.bridges.delete(bridge)
      }
    }
    this.deps.rejectApprovals?.(taskId)
    this.deps.releaseStreamTap?.(taskId)
    this.deps.releaseBudget?.(taskId)
    this.deps.releaseContextGuard?.(taskId)
    this.deps.releaseMemoryTap?.(taskId)
    const sessionId = record?.task.sessionId ?? stored?.sessionId
    if (sessionId) this.bySession.delete(sessionId)

    const logDir = this.locateSessionLog(sessionId)
    if (logDir) rmSync(logDir, { recursive: true, force: true })

    const timelinePath = join(this.deps.dataDir, 'timelines', `${taskId}.jsonl`)
    rmSync(timelinePath, { force: true })
    this.timelines.delete(taskId)
    this.seqs.delete(taskId)

    const store = this.tasksFile.read()
    store.tasks = store.tasks.filter((task) => task.id !== taskId)
    this.tasksFile.write(store)
    this.tasksFile.flush()
    this.records.delete(taskId)
    this.deps.onTaskDeleted?.(taskId)
  }

  /**
   * Rewrite stored task models that point at a provider this app no longer serves
   * (null from before models were mandatory, or DSH's built-in `deepseek-official`
   * never authorized by the user). Such a task would otherwise surface a model
   * the picker cannot offer and fail with MISSING_CREDENTIAL on its next turn.
   */
  private migrateLegacyModels(): void {
    const settings = this.deps.getSettings()
    const allowed = this.allowedProviderIds(settings)
    let changed = false
    for (const record of this.records.values()) {
      if (record.task.model && allowed.has(record.task.model.provider)) continue
      const fallback = pickDefaultModel(settings.defaultModel, effectiveProviders(settings))
      if (!fallback) continue
      record.task.model = fallback
      record.task.updatedAt = Date.now()
      this.persistTask(record.task)
      changed = true
      this.emitTask(record.task)
    }
    if (changed) this.tasksFile.flush()
  }

  /**
   * Mark tasks interrupted by a previous app exit. Called once at startup.
   */
  recoverOnStartup(): void {
    this.migrateLegacyModels()
    // Approvals that were pending when the process died can never be answered;
    // close them so the timeline stops claiming they are still waiting.
    for (const record of this.records.values()) {
      const events = this.getTimeline(record.task.id)
      // The grant for a deliverable outside every workspace folder lived only
      // in memory, so a restart left those cards「无权读取」for a file that is
      // still on disk. Replaying the recorded deliverables restores it without
      // persisting a second copy of the allowlist.
      for (const event of events) {
        if (event.kind !== 'deliverables') continue
        for (const file of event.files) this.deps.grantFileAccess?.(file.path)
      }
      const pending = new Map<string, ApprovalRecord>()
      for (const event of events) {
        if (event.kind !== 'approval') continue
        if (event.approval.outcome === 'pending') pending.set(event.approval.id, event.approval)
        else pending.delete(event.approval.id)
      }
      for (const approval of pending.values()) {
        this.appendEvents(record.task.id, [
          { kind: 'approval', approval: { ...approval, outcome: 'expired', decidedAt: Date.now() } },
        ])
      }
    }
    for (const record of this.records.values()) {
      if (record.task.status !== 'running' && record.task.status !== 'queued') continue
      record.task.status = 'needs_you'
      record.task.updatedAt = Date.now()
      // Persist BEFORE appending the marker: a crash between the two must not
      // leave disk saying "running" for a task whose process is gone.
      this.persistTask(record.task)
      this.appendEvents(record.task.id, [
        ...marker('warn', '上次退出时仍在运行，已停止。直接发一条消息即可恢复。'),
      ])
      this.emitTask(record.task)
    }
    this.tasksFile.flush()
  }

  /**
   * Detect a wedged child: a running task with no activity for a long time is
   * more likely a hung process than a slow model. We surface it as a warning
   * marker and park the task, rather than letting it sit in "running" forever.
   * Returns the ids that were flagged.
   */
  /**
   * Replay approvals persisted from a previous crash as expired timeline facts,
   * so the record shows the request existed and was never answered.
   */
  adoptOrphanApprovals(orphans: ApprovalRecord[]): void {
    for (const approval of orphans) {
      if (!this.records.has(approval.taskId)) continue
      this.appendEvents(approval.taskId, [
        { kind: 'approval', approval: { ...approval, outcome: 'expired', decidedAt: Date.now() } },
      ])
    }
  }

  sweepStalled(now = Date.now()): string[] {
    const flagged: string[] = []
    for (const record of this.records.values()) {
      if (record.task.status !== 'running') continue
      const last = record.lastActivityAt || record.task.updatedAt
      if (now - last < STALL_THRESHOLD_MS) continue
      record.task.status = 'needs_you'
      record.task.updatedAt = now
      record.task.lastError = '长时间无响应，已暂停（可能是模型或进程卡住）'
      this.persistTask(record.task)
      this.appendEvents(record.task.id, [
        ...marker('warn', `已超过 ${Math.round(STALL_THRESHOLD_MS / 60000)} 分钟没有进展，已暂停。直接发一条消息即可重试。`),
      ])
      this.emitTask(record.task)
      flagged.push(record.task.id)
    }
    return flagged
  }

  shutdown(): void {
    for (const record of this.records.values()) {
      record.session?.dispose()
      record.session = null
    }
    for (const bridge of this.bridges) bridge.dispose()
    this.bridges.clear()
    this.bySession.clear()
    for (const record of this.records.values()) {
      this.deps.releasePaneBridge?.(record.task.id)
      this.deps.releaseStreamTap?.(record.task.id)
      this.deps.releaseBudget?.(record.task.id)
      this.deps.releaseContextGuard?.(record.task.id)
    }
    for (const file of this.timelines.values()) {
      // JSONL appends are already flushed; nothing buffered.
      void file
    }
    this.tasksFile.flush()
  }

  // ---- internals ----

  /**
   * Write a task-scoped patch that grants every source folder beyond the cwd as
   * an additional writable root. The cwd (folders[0]) is already the session
   * workspace, so only the rest are listed. Missing / non-directory / symlinked
   * entries are skipped and reported: the sandbox host rejects them per call,
   * which would otherwise fail the whole boot.
   */
  private writeGrantPatch(taskId: string, workspaceId: string | null): {
    path: string | null
    skipped: string[]
  } {
    const settings = this.deps.getSettings()
    const task = this.tasksFile.read().tasks.find((entry) => entry.id === taskId)
    const workspace = workspaceId
      ? this.tasksFile.read().workspaces.find((entry) => entry.id === workspaceId)
      : undefined
    const extras = workspace ? foldersOf(workspace).slice(1) : []
    if (task?.writableDirectory) extras.push(task.writableDirectory)
    // 计划任务的产物目录在 cwd 外，作者会话要往里写文件，必须一并授权。
    if (task?.plan?.dir) extras.push(task.plan.dir)
    // 通用输出目录（如简报目录）对所有任务生效，避免每次常规交付都弹审批。
    // 它们来自设置而非本次任务的源文件夹，失效时静默跳过，不进 skipped 告警。
    const globalDirs = settings.general.extraWritableDirs ?? []
    if (extras.length === 0 && globalDirs.length === 0) return { path: null, skipped: [] }
    const usable: string[] = []
    const skipped: string[] = []
    const seen = new Set<string>()
    for (const folder of extras) {
      if (isGrantableDirectory(folder)) {
        const real = realpathSync.native(folder)
        if (!seen.has(real)) {
          seen.add(real)
          usable.push(real)
        }
      } else {
        skipped.push(folder)
      }
    }
    for (const folder of globalDirs) {
      if (!isGrantableDirectory(folder)) continue
      const real = realpathSync.native(folder)
      if (seen.has(real)) continue
      seen.add(real)
      usable.push(real)
    }
    if (usable.length === 0) return { path: null, skipped }
    const dir = join(this.deps.dataDir, 'grants')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${taskId}.patch.yml`)
    writeFileSync(path, renderGrantPatch(usable))
    return { path, skipped }
  }

  /**
   * Mount the streaming tap for this task's child process. Returns null when
   * the bridge is not running, so a failed sink degrades to committed-only
   * updates instead of blocking the task.
   */
  private writeStreamPatch(taskId: string): { path: string | null } {
    const tap = this.deps.streamTap?.(taskId)
    if (!tap) return { path: null }
    const dir = join(this.deps.dataDir, 'grants')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${taskId}.stream.patch.yml`)
    writeFileSync(path, renderStreamTapPatch(tap.pluginEntry, tap.url, tap.token))
    return { path }
  }

  /** Mount `present` and the tap that reports it; null when the bridge is down. */
  private writeDeliverablePatch(taskId: string): { path: string | null } {
    const tap = this.deps.deliverableTap?.(taskId)
    if (!tap) return { path: null }
    const dir = join(this.deps.dataDir, 'grants')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${taskId}.deliverable.patch.yml`)
    writeFileSync(path, renderDeliverableTapPatch(tap.pluginEntry, tap.url, tap.token))
    return { path }
  }

  /**
   * 角色子 agent 的上下文窗口覆盖：只对该角色选中的模型生效，缺省不写 overlay，
   * 跟随「模型管理」里该模型的全局值。
   */
  private writeRoleContextPatch(taskId: string, settings: AppSettings): { path: string | null } {
    const task = this.records.get(taskId)?.task
    if (task?.kind !== 'plan-role' || !task.planRole || !task.model) return { path: null }
    const window = settings.plan.roles[task.planRole].contextWindow
    if (!window || window <= 0) return { path: null }
    const dir = join(this.deps.dataDir, 'grants')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${taskId}.context.patch.yml`)
    writeFileSync(path, renderContextPatch(settings, task.model, snapContext(window)))
    return { path }
  }

  /** Mount the long-term memory plugin; null when the bridge is down. */
  private writeMemoryPatch(taskId: string): { path: string | null } {
    const tap = this.deps.memoryTap?.(taskId)
    if (!tap) return { path: null }
    const dir = join(this.deps.dataDir, 'grants')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${taskId}.memory.patch.yml`)
    writeFileSync(
      path,
      renderMemoryTapPatch(tap.pluginEntry, tap.url, tap.token, tap.maxContextChars),
    )
    return { path }
  }

  /**
   * One outgoing prompt: capability instructions first (they are this turn's
   * explicit "use this" request), then memory (general then workspace), then
   * the base text.
   */
  private turnPrompt(record: TaskRecord, base: string, capabilities: PromptCapability[] = []): string {
    return this.memoryPrompt(record, withCapabilityPreamble(base, normalizeCapabilities(capabilities)))
  }

  /**
   * Prefix memory onto a prompt, from most general to most specific: the
   * server-side user memory (applies everywhere) first, then the workspace
   * memory (only this workspace), then the user's own words. Both are no-ops
   * when empty.
   */
  private memoryPrompt(record: TaskRecord, base: string): string {
    const bucket = resolveMemoryWorkspaceId(record.task)
    const workspaceText = bucket ? (this.deps.workspaceMemoryText?.(bucket) ?? '') : ''
    return withMemoryPreamble(
      withWorkspaceMemory(base, workspaceText),
      this.deps.memoryText?.() ?? '',
    )
  }

  /** Mount the turn-budget guard; null when the bridge is down or it is off. */
  private writeBudgetPatch(taskId: string): { path: string | null } {
    const guard = this.deps.budget?.(taskId)
    if (!guard) return { path: null }
    const dir = join(this.deps.dataDir, 'grants')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${taskId}.budget.patch.yml`)
    writeFileSync(
      path,
      renderBudgetPatch(guard.pluginEntry, { url: guard.url, token: guard.token }, guard.config),
    )
    return { path }
  }

  /** Mount the context guard; null when the bridge is down. */
  private writeContextGuardPatch(taskId: string): { path: string | null } {
    const guard = this.deps.contextGuard?.(taskId)
    if (!guard) return { path: null }
    const dir = join(this.deps.dataDir, 'grants')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${taskId}.context-guard.patch.yml`)
    writeFileSync(
      path,
      renderContextGuardPatch(guard.pluginEntry, { url: guard.url, token: guard.token }, guard.config),
    )
    return { path }
  }

  /**
   * Ask the context guard to compact this idle task now, waking a parked
   * session's runtime first when its DSH child is gone (app restart / exit).
   */
  async requestCompact(taskId: string): Promise<void> {
    const record = this.records.get(taskId)
    if (!record) throw new Error(`任务不存在: ${taskId}`)
    if (!record.task.sessionId) throw new Error('会话尚未开始，无法压缩上下文')
    if (record.task.status === 'queued' || record.starting) throw new Error('会话正在启动，请稍候再压缩上下文')
    if (record.task.status === 'running' || record.outstanding > 0) {
      throw new Error('本轮运行中，结束后再压缩上下文')
    }
    // The guard plugin that consumes the pending flag lives inside the DSH
    // child, so a parked task must reattach to its persisted session before the
    // request has a consumer. A fresh session has nothing to compact, hence no
    // recreate fallback here.
    if (!record.session) await this.ensureSession(record, { recreate: false })
    if (this.deletedIds.has(taskId)) return
    // Waking takes seconds; the task may have moved on meanwhile, so re-read
    // the live status rather than the value narrowed before the await.
    const status = this.getTask(taskId)?.status
    if (status === 'running' || status === 'queued' || record.outstanding > 0) {
      throw new Error('本轮运行中，结束后再压缩上下文')
    }
    if (!record.session) throw new Error('会话唤醒失败，无法压缩上下文')
    this.deps.requestCompact?.(taskId)
    this.appendAuditMarker(taskId, 'note', '已请求压缩上下文')
  }

  private async applyModel(record: TaskRecord, session: OpenSession): Promise<void> {
    const settings = this.withEffectiveProviders()
    const allowed = this.allowedProviderIds(settings)
    // Legacy tasks may carry a model from a provider we no longer serve (or null);
    // resolve both to a concrete authorized route instead of inheriting DSH's
    // built-in default, which has no credentials here.
    const desired = record.task.model && allowed.has(record.task.model.provider)
      ? record.task.model
      : this.resolveTaskModel(settings, null)
    record.task.model = desired
    const value = encodeModelValue(desired.provider, desired.model)
    const applied = await session.setModel(value)
    const current = applied.configOptions?.find((opt) => opt.id === 'model')?.currentValue
    if (current !== value) {
      throw new Error(`模型切换未生效：期望 ${value}，实际 ${current ?? '(无)'}`)
    }
    // Re-read the returned options: switching models can change reasoning support.
    let options = applied.configOptions
    const level = this.thinkingLevelFor(desired)
    if (level && applied.configOptions?.some((opt) => opt.id === 'reasoning_effort')) {
      try {
        options = (await session.setReasoningEffort(level)).configOptions ?? options
      } catch {
        // The model's advertised efforts may not include this level; leave the
        // provider default rather than failing the whole turn over a preference.
      }
    }
    this.appendEvents(record.task.id, [...projectConfig(this.filteredConfig(toConfigOptions(options), allowed))])
    record.task.model = decodeModelValue(current)
  }

  /** The configured effort for a model, or null when thinking is off/unset. */
  private thinkingLevelFor(model: ModelRef): string | null {
    const providers = this.withEffectiveProviders().providers
    const provider = providers.find((entry) => entry.id === model.provider)
    const pref = provider?.modelPrefs?.[model.model]
    if (!pref?.thinking) return null
    return pref.thinkingLevel ?? 'medium'
  }

  /** Strip providers the workstation does not serve from a config snapshot. */
  private filteredConfig(options: ConfigOption[] | undefined, allowed: Set<string>): ConfigOption[] {
    return (options ?? []).map((option) =>
      option.id === 'model' ? filterModelProviders(option, allowed) : option,
    )
  }

  private handleUpdate(taskId: string, notification: { update?: unknown }): void {
    const update = notification?.update as RawUpdate | undefined
    if (!update) return
    const rec = this.records.get(taskId)
    if (rec) rec.lastActivityAt = Date.now()

    // Remember which file each write/edit call targets on its first sighting;
    // the settlement update repeats neither the name nor the path.
    if (update.sessionUpdate === 'tool_call' && update.toolCallId) {
      const callPath = writtenPath(update.title, update.rawInput)
      if (callPath) {
        let known = this.writtenByCall.get(taskId)
        if (!known) {
          known = new Map<string, string>()
          this.writtenByCall.set(taskId, known)
        }
        known.set(update.toolCallId, callPath)
      }
    }

    // A completed write/edit names the file it touched. `present` is the
    // authoritative signal; this only catches the case where the model never
    // declared its output, and it is deduplicated against what present already
    // reported for this task.
    if (update.sessionUpdate === 'tool_call_update' && update.status === 'completed') {
      const path = this.writtenPathFor(taskId, update)
      if (path) {
        // Grant read access here too: a bare write outside every workspace
        // folder would otherwise render as「文件已被删除」in the pane.
        this.deps.grantFileAccess?.(path)
        this.appendDeliverables(taskId, [{ path }], 'tool')
      }
    }

    if (update.sessionUpdate === 'usage_update') {
      this.appendEvents(taskId, projectUsage(update as { size?: unknown; used?: unknown }))
      return
    }
    const projected = projectUpdate(update)
    // Tool lifecycle updates are appended, never rewritten: the log stays
    // append-only and foldTimeline collapses them into one row on read.
    if (projected.appended.length) this.appendEvents(taskId, projected.appended)
    if (projected.replaced.length) {
      this.appendEvents(
        taskId,
        projected.replaced.map((row) => row.event),
      )
    }
  }

  private async askForApproval(
    taskId: string,
    params: {
      toolCall?: { toolCallId?: string | null; title?: string | null; rawInput?: unknown } | null
    },
  ): Promise<'allow-once' | 'reject-once'> {
    const record = this.requireRecord(taskId)
    // Full access never asks: the user already accepted that this session may
    // act freely, so answer inline and keep the turn's status untouched.
    if (record.task.permissionMode === 'full') return 'allow-once'
    // 计划的角色子会话无人值守：只读沙箱已经挡住写操作，放行读类请求即可。
    if (record.task.kind === 'plan-role') return 'allow-once'
    const approval: ApprovalRecord = {
      id: `ap_${randomUUID().slice(0, 8)}`,
      taskId,
      sessionId: record.task.sessionId ?? '',
      toolCallId: params.toolCall?.toolCallId ?? '',
      title: params.toolCall?.title ?? '需要确认',
      rawInput: params.toolCall?.rawInput,
      outcome: 'pending',
      askedAt: Date.now(),
      expiresAt: Date.now() + APPROVAL_TIMEOUT_MS,
    }
    // A late or duplicate request cannot park this turn. Don't leave it queued.
    if (tryTransition(record.task.status, { type: 'approval-asked' }) === record.task.status) return 'reject-once'
    // Register with ApprovalService before publishing needs_you. The scheduler
    // observes onTaskChanged synchronously and must see the pending approval.
    const epoch = record.promptEpoch
    const decisionPromise = this.deps.askApproval(approval)
    this.setStatus(record, { type: 'approval-asked' })
    this.appendEvents(taskId, [{ kind: 'approval', approval }])
    this.deps.onApproval(approval)

    // The ApprovalService owns the deadline; 'expired' means it already timed out.
    const decision = await decisionPromise
    // Record the outcome so the timeline does not keep showing "pending" forever.
    const resolved: ApprovalRecord = {
      ...approval,
      outcome: decision === 'expired' ? 'expired' : decision,
      decidedAt: Date.now(),
    }
    this.appendEvents(taskId, [{ kind: 'approval', approval: resolved }])

    if (record.promptEpoch !== epoch || record.task.status !== 'needs_you' || this.deletedIds.has(taskId)) {
      return 'reject-once'
    }
    if (decision !== 'allow-once') {
      const reason = decision === 'expired' ? '审批超时，已自动拒绝' : '用户已拒绝审批'
      this.appendEvents(taskId, [...marker('warn', reason)])
      if (record.task.scheduleId) {
        // The queue is now empty. Settle the scheduled run before ACP resumes
        // and potentially reports a normal end of turn despite the denied tool.
        record.task.lastError = `${reason}：${approval.title}`
        this.emitTask(record.task)
      }
    }
    this.setStatus(record, { type: 'approval-resolved' })
    return decision === 'expired' ? 'reject-once' : decision
  }

  private handleChildExit(
    taskId: string,
    bridge: AcpBridge,
    info: { code: number | null; signal: NodeJS.Signals | null; stderr: string; expected: boolean },
  ): void {
    const record = this.records.get(taskId)
    if (!record) return
    // A replaced bridge's late exit must not disturb the live runtime that took
    // its place (the fresh child opened by a reopen/resume).
    if (record.bridge && record.bridge !== bridge) return

    record.session = null
    // The in-flight prompt can never settle now; zeroing lets the next reopen
    // accept a message instead of queueing behind a turn that will never end.
    record.outstanding = 0
    // The child is gone; drop our handle so the bridge set does not grow with
    // dead entries, and so reopen starts clean instead of disposing twice.
    if (record.bridge === bridge) {
      this.bridges.delete(bridge)
      record.bridge = null
    }

    // A dead child can never call the bridge again; drop its token and panes.
    // This runs for routine exits too, so a reopen never inherits a stale token.
    this.deps.releasePaneBridge?.(taskId)
    this.deps.releaseStreamTap?.(taskId)
    this.deps.releaseBudget?.(taskId)
    this.deps.releaseContextGuard?.(taskId)
    this.deps.releaseMemoryTap?.(taskId)
    if (record.task.sessionId) this.bySession.delete(record.task.sessionId)

    // We ended the child ourselves (cancel, continue, quit): routine teardown,
    // not a failure worth a red marker or a status flip.
    if (info.expected) return

    // An unexpected exit only needs the human when a turn was actually in
    // flight; a parked/done task just loses its runtime and reopens on demand.
    const active = record.task.status === 'running' || record.task.status === 'queued'
    if (!active) {
      this.emitTask(record.task)
      return
    }

    const detail = info.stderr.trim().slice(-400)
    const message = `DSH 进程退出 (code=${info.code})${detail ? `: ${detail}` : ''}`
    // A child that dies mid-answer leaves the same half-written text as a
    // moderation cutoff; salvage it before the status flips to needs_you.
    this.flushPartial(record)
    this.setStatus(record, { type: 'child-exited', error: message })
    this.appendEvents(taskId, [...marker('error', message)])
  }

  private setStatus(record: TaskRecord, event: TaskEvent | null): void {
    if (event) record.task.status = transition(record.task.status, event)
    // A task entering `running` starts a fresh stall window; a resume after a
    // long pause/approval must not inherit the stale mark and get swept at once.
    if (record.task.status === 'running') record.lastActivityAt = Date.now()
    record.task.updatedAt = Date.now()
    if (event && 'error' in event && event.error) record.task.lastError = event.error
    this.persistTask(record.task)
    this.emitTask(record.task)
  }

  private persistTask(task: Task): void {
    // A deleted task must stay deleted; a late callback writing it back would
    // resurrect a row the user cannot then remove.
    if (this.deletedIds.has(task.id)) return
    const store = this.tasksFile.read()
    const index = store.tasks.findIndex((entry) => entry.id === task.id)
    if (index >= 0) store.tasks[index] = task
    else store.tasks.push(task)
    this.tasksFile.write(store)
  }

  private writtenPathFor(taskId: string, update: RawUpdate): string | null {
    let known = this.writtenByCall.get(taskId)
    if (!known) {
      known = new Map<string, string>()
      this.writtenByCall.set(taskId, known)
    }
    return writtenPathOf(update, known)
  }

  private emitTask(task: Task): void {
    if (this.deletedIds.has(task.id)) return
    this.deps.onTaskChanged({ ...task })
  }

  /** Timeline entry from a service outside the task loop (e.g. the panel bridge). */
  appendAuditMarker(taskId: string, level: 'info' | 'note' | 'warn' | 'error', text: string): void {
    this.appendEvents(taskId, [...marker(level, text)])
  }

  /**
   * Record a context breakdown + occupancy snapshot reported by the guard
   * plugin (the same measurement ACP's usage_update carries, plus the
   * system/tools/messages split). Written as a normal usage row so the meter
   * picks up the newest figure and its breakdown together.
   */
  appendContextUsage(
    taskId: string,
    payload: { used: number; size: number; breakdown: { system: number; tools: number; messages: number } },
  ): void {
    this.appendEvents(taskId, projectUsage(payload))
  }

  /**
   * Record files the agent handed over. The row is append-only, so a reopened
   * session still shows what was delivered in an earlier turn.
   */
  appendDeliverables(
    taskId: string,
    files: DeliverableFile[],
    source: 'present' | 'tool',
  ): void {
    if (files.length === 0) return
    const fresh = files.filter((file) => this.markDelivered(taskId, file.path))
    if (fresh.length === 0) return
    this.appendEvents(taskId, [{ kind: 'deliverables', files: fresh, source }])
  }

  /**
   * Remember a path for this task. Returns false when it was already recorded,
   * which is how a tool-call fallback and a later `present` collapse into one
   * card instead of two.
   */
  private markDelivered(taskId: string, path: string): boolean {
    let seen = this.deliveredPaths.get(taskId)
    if (!seen) {
      seen = new Set<string>()
      this.deliveredPaths.set(taskId, seen)
    }
    if (seen.has(path)) return false
    seen.add(path)
    return true
  }

  /**
   * Fold one live stream frame into this turn's buffer.
   *
   * The tap plugin is the only source of text mid-stream (ACP commits a whole
   * message at the end). A `start` resets the buffer; deltas accumulate. The
   * sink also broadcasts the frame to the renderer for the live preview — this
   * just keeps the main-process copy a failed turn needs to salvage.
   */
  ingestStream(taskId: string, event: StreamEvent): void {
    const record = this.records.get(taskId)
    if (!record) return
    // Streaming tokens are activity too: a long answer commits only at the end,
    // so without this a healthy turn looks stalled to the sweep.
    record.lastActivityAt = Date.now()
    if (event.type === 'start') {
      record.partialText = ''
      record.partialThought = ''
      return
    }
    if (event.type === 'delta') {
      if (event.text) record.partialText += event.text
      if (event.thought) record.partialThought += event.thought
    }
  }

  /**
   * Salvage the answer a turn already streamed before it died. Appends the
   * partial text (and, when there is no answer text, the thought) so the user
   * sees what the model produced instead of an empty row, then clears the
   * buffer so a later failure cannot duplicate it.
   */
  private flushPartial(record: TaskRecord): void {
    const text = record.partialText.trim()
    const thought = record.partialThought.trim()
    record.partialText = ''
    record.partialThought = ''
    if (!text && !thought) return
    if (text) {
      this.appendEvents(record.task.id, [{ kind: 'partial', text }])
    } else {
      // No answer text yet: keep the reasoning rather than losing the turn.
      this.appendEvents(record.task.id, [{ kind: 'thought', messageId: 'partial', text: thought }])
    }
  }

  /**
   * A turn can settle with no assistant text at all: the budget guard rejects
   * it, or the model ends on a tool call with nothing said. The list then looks
   * like the task did nothing. Append one row that states what was written and
   * that no summary was produced, so the record is never silently empty.
   */
  private noteSilentTurn(record: TaskRecord): void {
    const id = record.task.id
    const rows = this.getTimeline(id).filter((row) => row.seq > record.turnStartSeq)
    const note = silentTurnNote(rows)
    if (note) this.appendEvents(id, [...marker('warn', note)])
  }

  private appendEvents(taskId: string, events: PendingEvent[]): void {
    if (events.length === 0) return
    // Appending would recreate the timeline file that deleteTask removed and
    // push rows to a renderer session the user already closed.
    if (this.deletedIds.has(taskId)) return
    const file = this.timelineFor(taskId)
    let seq = this.seqs.get(taskId) ?? 0
    const stamped: TimelineEvent[] = []
    for (const event of events) {
      seq += 1
      const row = { ...event, seq, at: Date.now() } as TimelineEvent
      file.append(row)
      stamped.push(row)
    }
    this.seqs.set(taskId, seq)
    this.deps.onTimeline(taskId, stamped)
  }

  private timelineFor(taskId: string): JsonlFile {
    let file = this.timelines.get(taskId)
    if (!file) {
      file = new JsonlFile(join(this.deps.dataDir, 'timelines', `${taskId}.jsonl`))
      this.timelines.set(taskId, file)
    }
    return file
  }

  private loadTimeline(taskId: string): void {
    const rows = this.timelineFor(taskId).readAll<TimelineEvent>()
    const last = rows[rows.length - 1]
    this.seqs.set(taskId, last?.seq ?? 0)
  }

  /**
   * Record a turn failure: attribute it to the current model route (so the user
   * knows WHICH provider failed) and surface it in the timeline, not just
   * lastError which the list view may not show.
   */
  private recordFailure(record: TaskRecord, error: unknown): void {
    const raw = error instanceof Error ? error.message : String(error)
    const route = record.task.model
      ? `${record.task.model.provider}/${record.task.model.model}`
      : '默认模型'
    const looksLikeAuth = /401|403|api key|credential|unauthor|invalid_api_key/i.test(raw)
    const hint = looksLikeAuth ? `（疑似 ${route} 的密钥无效或缺失）` : ''
    const message = `[${route}] ${describeTurnFailure(raw)}${hint}`
    record.task.lastError = message
    // Salvage whatever the model streamed before it died; without this the
    // timeline shows an empty turn when the cutoff lands mid-answer.
    this.flushPartial(record)
    // A cancel landing mid-launch has already parked the task; forcing the
    // status again would throw and hide the real error behind a transition bug.
    if (tryTransition(record.task.status, { type: 'prompt-failed' }) === 'needs_you') {
      this.setStatus(record, { type: 'prompt-failed', error: message })
    } else {
      record.task.updatedAt = Date.now()
      this.persistTask(record.task)
      this.emitTask(record.task)
    }
    this.appendEvents(record.task.id, marker('error', message, isModerationError(raw) ? raw : undefined))
  }

    /** Running-task count, also used by the scheduler to avoid oversubscription.
     *  计划的角色子会话不占这个额度：它们属于一个计划任务，另有计划内上限。 */
  runningCount(): number {
    let count = 0
    for (const record of this.records.values()) {
      if (record.task.status === 'running' && record.task.kind !== 'plan-role') count += 1
    }
    return count
  }

  private requireRecord(taskId: string): TaskRecord {
    const record = this.records.get(taskId)
    if (!record) throw new Error(`任务不存在: ${taskId}`)
    return record
  }

  /** Test seam: drive the approval path and inspect the live record without IO. */
  askForApprovalForTest(taskId: string, params: Parameters<TaskService['askForApproval']>[1]) {
    return this.askForApproval(taskId, params)
  }

  getRecordForTest(taskId: string): TaskRecord {
    return this.requireRecord(taskId)
  }

  /** Test seam: simulate a child exit without spawning a real DSH process. */
  childExitForTest(
    taskId: string,
    bridge: AcpBridge,
    info: { code: number | null; signal: NodeJS.Signals | null; stderr: string; expected: boolean },
  ): void {
    this.handleChildExit(taskId, bridge, info)
  }
}

/**
 * Project ACP's `SessionConfigOption` union down to the select-shaped ones we
 * render. Boolean options exist in the protocol but DSH does not emit them for
 * model/reasoning, so dropping them is lossless in practice.
 */
function toConfigOptions(options: unknown): ConfigOption[] {
  if (!Array.isArray(options)) return []
  return options.filter(
    (opt): opt is ConfigOption =>
      typeof opt === 'object' &&
      opt !== null &&
      (opt as { type?: unknown }).type === 'select' &&
      Array.isArray((opt as { options?: unknown }).options),
  )
}

/** Strip the store-assigned stamps so a copied event can be re-appended. */
function pendingOf(event: TimelineEvent): PendingEvent {
  const { seq: _seq, at: _at, ...rest } = event
  return rest as unknown as PendingEvent
}

/**
 * Branch titles read「原名(备份)」、「原名(备份1)」…: the first copy is unnumbered,
 * later copies count up from 1, skipping names already taken.
 */
function nextBranchTitle(existing: string[], sourceTitle: string): string {
  const taken = new Set(existing)
  const base = `${sourceTitle}(备份)`
  if (!taken.has(base)) return base
  for (let index = 1; index < 1000; index += 1) {
    const candidate = `${sourceTitle}(备份${index})`
    if (!taken.has(candidate)) return candidate
  }
  return `${sourceTitle}(备份${Date.now()})`
}

/** Drop empty duplicates, preserving the user's order (first folder is the cwd). */
function normalizeFolders(paths: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of paths) {
    const path = raw.trim()
    if (!path || seen.has(path)) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

/** A grant target must be a real directory reachable at its own spelling (no symlink aliases). */
function isGrantableDirectory(path: string): boolean {
  try {
    if (!statSync(path).isDirectory()) return false
    return realpathSync.native(path) === path
  } catch {
    return false
  }
}

/** Remove a task-scoped grant patch once the child has read it; it is per-boot input. */
function discardGrantPatch(path: string | null): void {
  if (!path) return
  try {
    rmSync(path, { force: true })
  } catch {
    /* best effort: a leftover patch is harmless, it just is not re-read */
  }
}

/**
 * The file a finished `write` or `edit` tool call touched, or null.
 *
 * Both tools name it `file_path` (see @deepseek-ai/dsh-tool-fs). Anything else
 * — bash, MCP, a tool whose arguments we do not model — yields null rather
 * than a guess: a wrong path would open the wrong file in the viewer.
 */
export function writtenPath(title: unknown, rawInput: unknown): string | null {
  const name = typeof title === 'string' ? title.replace(/^mcp__[A-Za-z0-9_-]+__/, '') : ''
  if (name !== 'write' && name !== 'edit') return null
  if (typeof rawInput !== 'object' || rawInput === null) return null
  const value = (rawInput as { file_path?: unknown }).file_path
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Warn text for a turn that settled without any spoken answer, or null when it
 * did produce one. Naming the files (if any) keeps a budget-cut turn from
 * looking empty; the marker is the closest thing to a summary we can offer
 * without a fresh model call.
 */
export function silentTurnNote(rows: TimelineEvent[]): string | null {
  const spoke = rows.some(
    (row) => (row.kind === 'assistant' || row.kind === 'partial') && row.text.trim().length > 0,
  )
  if (spoke) return null
  const files = rows.flatMap((row) => (row.kind === 'deliverables' ? row.files : []))
  const produced =
    files.length > 0
      ? `；本轮写入的文件：${files.map((file) => file.path).join('、')}`
      : '；本轮未写入任何文件'
  return `本轮没有产出文字总结（可能因预算耗尽被中止）${produced}`
}

/**
 * The file a `write` or `edit` tool call targeted, learned from the call's
 * first sighting (the settlement update usually carries only the status).
 * Settlements are deduped downstream, so the map is a cheap lookup, not a log.
 */
export function writtenPathOf(
  update: RawUpdate,
  known: Map<string, string>,
): string | null {
  const direct = writtenPath(update.title, update.rawInput)
  if (direct) {
    if (update.toolCallId) known.set(update.toolCallId, direct)
    return direct
  }
  return update.toolCallId ? known.get(update.toolCallId) ?? null : null
}
