/**
 * Shapes shared by the main process and the renderer.
 *
 * These mirror the ACP wire types loosely on purpose: we only model what the
 * workstation actually stores or renders, so a protocol bump surfaces here.
 */

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'needs_you'
  | 'review'
  | 'accepted'
  | 'cancelled'

export interface Workspace {
  id: string
  name: string
  /** Primary source folder (equals `paths[0]`); older rows may lack `paths`. */
  path: string
  /**
   * All source folders in order; the first is the session cwd, the rest are
   * granted as additional writable roots. Rows saved before multi-folder
   * support only carry `path` — read them through `foldersOf`.
   */
  paths?: string[]
  /** Icon key from the picker (e.g. 'folder', 'flask'); optional for older rows. */
  icon?: string
  /** Hex accent color for the icon chip. */
  color?: string
  /** Set when archived: hidden from the rail, listed under 设置 · 会话归档. */
  archivedAt?: number | null
  /** Set when pinned: floats to the top of the rail's 工作区 list. */
  pinnedAt?: number | null
  addedAt: number
}

/** Source folders of a workspace, normalizing legacy single-path rows. */
export function foldersOf(workspace: Pick<Workspace, 'path' | 'paths'>): string[] {
  const paths = (workspace.paths ?? []).filter((entry) => entry.length > 0)
  if (paths.length > 0) return paths
  return [workspace.path]
}

export interface ModelRef {
  provider: string
  model: string
}

/**
 * One message the user submitted while a turn was still running. It waits in
 * `Task.queued` until the current turn settles, then goes out in order.
 */
export interface QueuedPrompt {
  id: string
  text: string
  attachments: PromptAttachment[]
  /** Capabilities pinned for this message (see PromptCapability). */
  capabilities: PromptCapability[]
  createdAt: number
}

/**
 * How much the agent may do without asking. Maps onto DSH's sandbox modes:
 * `ask` = read-only (writes/commands need approval), `auto` = workspace-write
 * (asks only when it must widen), `full` = danger-full-access (never asks).
 */
export type PermissionMode = 'ask' | 'auto' | 'full'

export interface Task {
  id: string
  /** null = 不属于任何工作区（直接创建的会话）。 */
  workspaceId: string | null
  title: string
  goal: string
  /** null means "inherit whatever DSH boots with". */
  model: ModelRef | null
  status: TaskStatus
  sessionId: string | null
  /** Equals the workspace path in phase one; kept separate for worktrees. */
  cwd: string
  /** MCP server ids to mount; null = every enabled server. */
  mcpServerIds: string[] | null
  /**
   * Permission mode chosen for this session. Absent falls back to DSH's own
   * workspace-write default; the boot env reads it before the child spawns.
   */
  permissionMode?: PermissionMode
  /** Bumped whenever a session has to be recreated. */
  attempt: number
  createdAt: number
  updatedAt: number
  /** Set when archived: hidden from the session list, listed under 设置 · 会话归档. */
  archivedAt?: number | null
  /** Set when pinned: floats to the top of the rail's 最近 list. */
  pinnedAt?: number | null
  /** True when new output arrived that neither the App nor desktop has read yet. */
  unread?: boolean
  lastError?: string
  /** Messages typed while a turn was running, oldest first. */
  queued?: QueuedPrompt[]
  /** Set when a scheduler created this task; absent for manually started ones. */
  scheduleId?: string
  /** Optional directory explicitly pre-authorized for this task's writes. */
  writableDirectory?: string
  /** Files attached at creation, sent with the first turn. */
  attachments?: PromptAttachment[]
  /** Capabilities pinned at creation (composer「+」chips), sent with the first turn. */
  capabilities?: PromptCapability[]
  /** 'plan' = 计划模式任务（异构双审门禁）；'plan-role' = 计划的角色子会话（不在会话列表里出现）；'goal' = 目标模式任务（多轮循环执行）；缺省普通会话。 */
  kind?: 'plan' | 'plan-role' | 'goal'
  /** 仅 kind='plan-role'：所属计划任务 id。 */
  parentTaskId?: string
  /** 仅 kind='plan-role'：该子会话扮演的角色。 */
  planRole?: PlanRoleKey
  /** 仅 kind='plan' 时存在：阶段编排状态。 */
  plan?: PlanState
  /** 仅 kind='goal' 时存在：目标与多轮循环状态。 */
  goalState?: GoalState
}

export type RepeatType = 'interval' | 'once' | 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'yearly'

/**
 * Wall-clock schedule fields interpreted in the host's local timezone. A
 * `weekdays` of [1..5] is the 「工作日」 preset; biweekly alternates weeks.
 */
export interface ScheduleRule {
  type: RepeatType
  /** interval only, minutes. */
  intervalMinutes?: number
  /** daily/weekly/biweekly/monthly/yearly, "HH:MM". */
  time?: string
  /** weekly/biweekly, ISO 1=Mon … 7=Sun. */
  weekdays?: number[]
  /** monthly/yearly, day of month 1..31 (skipped in months without it). */
  day?: number
  /** yearly, month 1..12. */
  month?: number
  /** once, epoch milliseconds. */
  at?: number
}

/** A saved automatic task. Execution spawns a real session, so it is local-only. */
export interface Schedule {
  id: string
  name: string
  instruction: string
  workspaceId: string | null
  model: ModelRef | null
  permissionMode: PermissionMode
  mcpServerIds: string[] | null
  rule: ScheduleRule
  /** Stop scheduling after this instant; null = no end. */
  validUntil: number | null
  enabled: boolean
  nextRunAt: number | null
  lastRunAt: number | null
  attachments?: PromptAttachment[]
  /** Skills / tools pinned to every run of this schedule. */
  capabilities?: PromptCapability[]
  /** Optional directory explicitly pre-authorized for this scheduled task's writes. */
  writableDirectory?: string
  createdAt: number
  updatedAt: number
}

export type RunStatus =
  | 'running'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'skipped'

export interface ScheduleRun {
  id: string
  scheduleId: string
  scheduleName: string
  /** The slot this run belongs to; unique per (scheduleId, scheduledFor). */
  scheduledFor: number
  status: RunStatus
  taskId?: string
  summary?: string
  error?: string
  startedAt?: number
  finishedAt?: number
  readAt?: number
  /** True when this slot was picked up after being missed (≤24h late). */
  compensated?: boolean
}

/**
 * ACP `session/config` options come in two shapes:
 * grouped (model, keyed by provider) and flat (reasoning effort).
 * Modeling the union here keeps the renderer from branching on raw payloads.
 */
export type ConfigOptionEntry =
  | { value: string; name?: string; description?: string }
  | {
      group: string
      name?: string
      description?: string
      options: Array<{ value: string; name?: string; description?: string }>
    }

export interface ConfigOption {
  id: string
  name: string
  category?: string
  type: 'select'
  currentValue: string
  options: ConfigOptionEntry[]
}

export type ApprovalOutcome = 'pending' | 'allow-once' | 'reject-once' | 'expired'

export interface ApprovalRecord {
  id: string
  taskId: string
  sessionId: string
  toolCallId: string
  title: string
  rawInput?: unknown
  outcome: ApprovalOutcome
  askedAt: number
  /** When an unanswered request auto-expires (askedAt + policy timeout). */
  expiresAt?: number
  decidedAt?: number
}

export type ToolStatus = 'in_progress' | 'completed' | 'failed'

/** ACP content block, narrowed to what dsh-acp actually emits (text | image). */
export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource_link'; name?: string; uri: string }

/** ACP ToolCallContent wrapper: dsh-acp emits `{type:'content', content:<block>}`. */
export type AcpToolCallContent =
  | { type: 'content'; content: AcpContentBlock }
  | { type: 'diff'; path?: string; oldText?: string | null; newText: string }
  | { type: 'terminal'; terminalId: string }

/**
 * A file the user attached to a prompt. Images travel as inline ACP `image`
 * blocks; everything else (files and folders) travels as a `resource_link`
 * the agent opens with its own tools.
 */
export interface PromptAttachment {
  /** Absolute path on the host. */
  path: string
  /** Display name (basename). */
  name: string
  /** 'image' | 'file' | 'directory' */
  kind: 'image' | 'file' | 'directory'
  /** MIME type for images, e.g. image/png. */
  mimeType?: string
}

/**
 * A capability the user pinned to this turn from the composer's「+」menu: a
 * local skill package or a tool (MCP server / market tool). It travels with the
 * prompt as an instruction so the agent knows to use it, and it is shown as a
 * chip both in the composer and in the user's timeline row.
 */
export interface PromptCapability {
  /** 'skill' = 本机技能包；'tool' = MCP 服务或工具市场里的工具。 */
  kind: 'skill' | 'tool'
  /** Stable identifier: skill id, MCP server id, or `<group>:<tool>` for market tools. */
  id: string
  /** Display label shown on the chip. */
  name: string
  /** Optional one-line description forwarded to the agent for tool selection. */
  description?: string
}

/** One file handed over by the agent; `path` is absolute on the host. */
export interface DeliverableFile {
  path: string
  description?: string
}

export type TimelineEvent =
  | {
      seq: number
      at: number
      kind: 'user'
      text: string
      attachments?: PromptAttachment[]
      capabilities?: PromptCapability[]
    }
  | { seq: number; at: number; kind: 'assistant'; messageId: string; text: string }
  | { seq: number; at: number; kind: 'thought'; messageId: string; text: string }
  | {
      seq: number
      at: number
      kind: 'tool'
      toolCallId: string
      title: string
      status: ToolStatus
      rawInput?: unknown
      content?: unknown
    }
  | {
      seq: number
      at: number
      kind: 'usage'
      size: number
      used: number
      /** Optional heuristic split of the next request, reported by the context guard. */
      breakdown?: { system: number; tools: number; messages: number }
    }
  | { seq: number; at: number; kind: 'config'; configOptions: ConfigOption[] }
  | { seq: number; at: number; kind: 'approval'; approval: ApprovalRecord }
  | { seq: number; at: number; kind: 'marker'; level: 'info' | 'note' | 'warn' | 'error'; text: string; detail?: string }
  /**
   * Files the agent finished and handed over. `source` tells the user how the
   * row was recognised: the model declared it with `present`, or the workstation
   * saw a write/edit tool call touch the path.
   */
  | {
      seq: number
      at: number
      kind: 'deliverables'
      files: DeliverableFile[]
      source: 'present' | 'tool'
    }
  /**
   * Answer text the model already streamed before the turn died mid-stream
   * (output moderation cutoff, dead child). Kept distinct from a committed
   * `assistant` row: it is incomplete, so it carries no message id to branch
   * from and renders as a warning, not a finished reply.
   */
  | { seq: number; at: number; kind: 'partial'; text: string }

export interface McpServerConfig {
  id: string
  enabled: boolean
  transport: 'http' | 'stdio'
  url?: string
  headers?: Record<string, string>
  command?: string
  args?: string[]
  env?: Record<string, string>
}

export type ProviderProtocol = 'openai-completions' | 'anthropic-messages'

export type ThinkingLevel = 'low' | 'medium' | 'high'

/** Per-model preferences the 模型管理 screen edits. */
export interface ModelPref {
  /** Send a reasoning effort for this model (else the provider default applies). */
  thinking?: boolean
  /** Default effort used when `thinking` is on. */
  thinkingLevel?: ThinkingLevel
  /** false hides it from the model picker without deleting the route. */
  visible?: boolean
}

export interface ProviderSetting {
  id: string
  displayName?: string
  api?: ProviderProtocol
  baseURL?: string
  apiKeyEnv: string
  /** Explicit model catalog; a route with none advertises no models. */
  models?: string[]
  /** Per-model display overrides, keyed by model id. */
  modelNames?: Record<string, string>
  /** Per-model context window (tokens) selection. */
  contextWindows?: Record<string, number>
  /** Per-model thinking/visibility preferences, keyed by model id. */
  modelPrefs?: Record<string, ModelPref>
  /**
   * Model ids that accept image input. Declared into DSH's patch so the ACP
   * layer admits inline images; models absent here are treated as text-only.
   */
  visionModels?: string[]
  /** Provider is the managed ocean_harness relay (uses the same key for all). */
  managed?: boolean
}

export interface GeneralSettings {
  /** UI language; only zh-CN is translated in this build. */
  language: string
  /** Chat text scale, 1–6 (5/6 apply to the conversation area only). */
  fontScale: number
  /** Where chat links open: embedded side browser or the OS browser. */
  linkOpen: 'embedded' | 'external'
  /** Default workspace root for new tasks/groups. */
  workspaceRoot?: string
  /** Directory trace exports are written to; empty prompts each time. */
  exportTraceDir?: string
  /**
   * Folders every task may write to in addition to its workspace, e.g. a
   * brief/output directory that lives outside any project. Granted as extra
   * sandbox writable roots, so routine delivery does not need an approval.
   */
  extraWritableDirs?: string[]
  /** Auto-update toggles (features not implemented yet). */
  skillAutoUpdate: boolean
  bundleAutoUpdate: boolean
  /** Master switch for system-level mouse/keyboard control (Computer Use). Default off. */
  computerControl: boolean
}

export interface CollaborationSettings {
  /** Master switch: App may operate this workstation at all. */
  enabled: boolean
  allowCreateSession: boolean
  allowDeleteSession: boolean
  allowSendTask: boolean
}

export interface AppSettings {
  general: GeneralSettings
  defaultModel: ModelRef | null
  nodePath?: string
  dshHome?: string
  /** ocean_harness backend base URL, e.g. https://server.example.com */
  backendBase?: string
  providers: ProviderSetting[]
  mcpServers: McpServerConfig[]
  plan: PlanSettings
  collaboration: CollaborationSettings
}

// ---------------------------------------------------------------------------
// 计划模式（异构双审门禁）
// ---------------------------------------------------------------------------

export type PlanRoleKey =
  | 'author'
  | 'reviewFeasibility'
  | 'reviewCorrectness'
  | 'merge'
  | 'coldreadA'
  | 'coldreadB'

export const PLAN_ROLE_KEYS: PlanRoleKey[] = [
  'author',
  'reviewFeasibility',
  'reviewCorrectness',
  'merge',
  'coldreadA',
  'coldreadB',
]

export interface PlanRoleConfig {
  /** null = 未配置；创建计划任务时校验并提示去设置·计划。 */
  model: ModelRef | null
  /** 仅纯 API 角色（冷读A）生效：单次调用参数。 */
  temperature?: number
  /** 推理模型的配额是「思维链+正文」共用；默认值来自 hdr-gate 实测。 */
  maxTokens?: number
  /**
   * 仅独立会话角色生效：该角色子 agent 的上下文窗口覆盖值。
   * 缺省跟随该模型在「模型管理」里配的全局值。
   */
  contextWindow?: number
}

export interface PlanSettings {
  roles: Record<PlanRoleKey, PlanRoleConfig>
  /** false = 交付后只保留最终开发文档，中间产物移入废纸篓。 */
  keepArtifacts: boolean
  /** default = userData/plans；custom = customDir；project = 主项目 docs/openspec。 */
  deliverTarget: 'default' | 'custom' | 'project'
  customDir?: string
}

export type PlanStage =
  | 'clarify'
  | 'requirement'
  | 'recon-draft'
  | 'review'
  | 'merge'
  | 'grade'
  | 'fix'
  | 'adjudicate'
  | 'sign'
  | 'coldread'
  | 'finalize'
  | 'deliver'
  | 'done'

/** 澄清/修复关口里的一道待决问题：选项卡 + 自由补充。 */
export interface PlanGateQuestion {
  id: string
  title: string
  detail?: string
  options: Array<{ id: string; label: string }>
}

export interface PlanGate {
  id: string
  kind: 'clarify' | 'fix-decision' | 'adjudicate' | 'sign-deadlock' | 'deliver' | 'resume'
  title: string
  /** Markdown 正文：勘查结论/待决事项/分歧条目。 */
  detail?: string
  options: Array<{ id: string; label: string }>
  /** clarify / fix-decision：一次问完的多道题，每题可选可自由补充。 */
  questions?: PlanGateQuestion[]
  createdAt: number
}

export interface PlanState {
  taskId: string
  name: string
  stage: PlanStage
  /** fix→sign 记 1 轮；冷读暴露方案缺陷回 fix 也计入。 */
  signRound: number
  /** userData/plans/<name>/ 绝对路径，过程产物与断点落点。 */
  dir: string
  /** 最终文档路径；双签一过就写入（不等定稿）。 */
  deliverPath: string | null
  /** 非空 = 等用户决策，task.status = needs_you。 */
  gate: PlanGate | null
  stageModels: Partial<Record<PlanStage, ModelRef>>
  /** 各角色的只读子会话 id，跨阶段复用；交付时一并收尾。 */
  roleTaskIds?: Partial<Record<PlanRoleKey, string>>
  /** full = 两审稿人跨模型族；session = 同族（降级，交付时声明）。 */
  reviewMode: 'full' | 'session' | null
  error?: string
}

/** 目标模式关口：continue = 跑满轮数问是否继续；resume = 重启后恢复。 */
export interface GoalGate {
  id: string
  kind: 'continue' | 'resume'
  title: string
  detail?: string
  /** 「继续执行」默认再跑的轮数（= 用户最初设定的轮数）。 */
  defaultRounds: number
  createdAt: number
}

export interface GoalState {
  taskId: string
  /** 模型设定的最终目标；设定后只读，纠偏靠执行中插话。 */
  objective: string | null
  /** 已完成轮数。 */
  round: number
  /** 总轮数上限（已用 + 剩余），1..100 的增量语义由服务层保证。 */
  maxRounds: number
  /** 用户设定的每批轮数（continue 关口的默认值）。 */
  batchRounds: number
  done: string[]
  todo: string[]
  status: 'running' | 'gate' | 'done' | 'stopped' | 'failed'
  /** 非空 = 等用户决策，task.status = needs_you。 */
  gate: GoalGate | null
  lastNote?: string
  /** 连续未输出进度块的次数；≥2 时下一轮强提醒。 */
  parseMisses: number
  error?: string
}

/**
 * One entry from the DSH profile the workstation boots. Bundles ship with the
 * installation (dsh-base, dsh-acp-app) and cannot be removed; plugins are the
 * profile manifest's own dependencies.
 */
export interface DshPluginInfo {
  name: string
  /** Declared range from the manifest, e.g. "^1.2.3"; null for bundles. */
  spec: string | null
  /** Resolved version from node_modules, null when the package is missing. */
  version: string | null
  description: string | null
  /** Chinese title from the bundle's own locale files; null when it ships none. */
  title: string | null
  /** Full Markdown detail document from the bundle; null when absent. */
  detail: string | null
  kind: 'bundle' | 'plugin'
  removable: boolean
  /** Boot bundles the workstation cannot run without; never toggleable. */
  essential: boolean
}

/**
 * One row of the plugin store shelf: a tool-class bundle that ships with the
 * dsh installation and can be switched on/off for the ACP profile. No network,
 * no pnpm — install/remove just edits `dsh.profile.bundles`.
 */
export interface PluginShelfEntry {
  name: string
  title: string
  description: string
  version: string | null
  /** Inline `data:` SVG icon, or null when the bundle ships none. */
  icon: string | null
  /** Full Markdown detail document, for the entry page; null when absent. */
  detail: string | null
  /** Host platforms the bundle restricts itself to; empty means all. */
  platforms: string[]
  installed: boolean
  /** False when the current Host platform is not supported. */
  installable: boolean
}

/**
 * One plugin from the community index (third-party, tagged `dsh-plugin`).
 * Listing is not review: the UI shows the source before installing.
 */
export interface CommunityPluginEntry {
  name: string
  title: string
  description: string
  icon: string | null
  author: string | null
  homepage: string | null
  repository: string | null
  /** Exact pnpm spec: `name@version` or a pinned `git+<url>.git#<commit>`. */
  installSpec: string
  version: string | null
  /** Unix seconds of the newest version. */
  updatedAt: number
  stars: number | null
  installed: boolean
  /** Whether the user starred it; the 收藏 tab lists these. */
  starred: boolean
}

/**
 * A starred plugin. The whole card is snapshotted because the community index
 * only carries live metadata: a package can be renamed or unpublished and the
 * 收藏 page must still show what was starred. `name` (npm package) is the id.
 */
export interface FavoritePlugin {
  name: string
  title: string
  description: string
  icon: string | null
  author: string | null
  homepage: string | null
  repository: string | null
  /**
   * Exact pnpm spec at star time, so the row can still install. `null` for a
   * store bundle: those ship with dsh and are toggled through the profile
   * manifest, never installed with pnpm.
   */
  installSpec: string | null
  version: string | null
  stars: number | null
  /** Unix ms when it was starred; the list sorts newest first. */
  starredAt: number
  /** 'store' entries are toggled on/off; 'community' entries are installed. */
  source?: 'store' | 'community'
  /** Store-only: false when the host platform is not supported. */
  installable?: boolean
}

/** Where a pnpm install currently is, as reported to the page. */
export interface PluginInstallProgress {
  /** Package the row belongs to (`name@version` spec minus the version). */
  name: string
  /** Whole-payload spec the install was started with. */
  spec: string
  phase: 'resolving' | 'downloading' | 'installing' | 'done' | 'failed'
  /** 0–100; null while the phase cannot be quantified yet. */
  percent: number | null
  /** Human sentence for the phase, e.g. 已下载 12/48 个依赖包. */
  message: string
}

/** Non-secret login state; tokens and the device private key stay in the main process. */
export interface AuthProfile {
  userId: string
  /** Terminal-user basic_info.name; empty until filled in. */
  name: string
  apiKeyId: string
  apiKeyName: string
  backendBase: string
  loggedInAt: number
  /** Login mode; new profiles always use the signed device flow. */
  mode?: 'key' | 'account' | 'device'
  nickname?: string
  email?: string
  phone?: string
  /** Access token expiry (ISO), used to refresh near expiry. */
  expiresAt?: string
  /** Refresh token expiry (ISO). */
  refreshExpiresAt?: string
  /** Enrolled device id on this machine. */
  deviceId?: string
}

/** One device row returned by GET /account/v1/devices. */
export interface DeviceRecordView {
  id: string
  client?: string
  platform?: string
  deviceName?: string
  model?: string
  osVersion?: string
  appVersion?: string
  appVersionCode?: number
  packageName?: string
  certSha256?: string
  installSha256?: string
  installHashMatch?: boolean
  attestationLevel?: string
  attestationStatus?: string
  riskLevel?: string
  riskFlags?: string[]
  status?: string
  lastSeenAt?: string | null
  lastIp?: string | null
  createdAt?: string | null
  current?: boolean
}

export interface DeviceListView {
  items: DeviceRecordView[]
  total: number
}

export interface DeviceEventView {
  id: string
  deviceId?: string | null
  kind: string
  title: string
  body?: string
  read?: boolean
  createdAt?: string
}

export interface DeviceEventsView {
  items: DeviceEventView[]
}

export interface AccountLoginOk {
  status: 'ok'
  profile: AuthProfile
  modelCount: number
}

export interface AccountLoginEnrollRequired {
  status: 'enroll_required'
  enrollId: string
  emailHint: string
  expiresAt?: string
}

export type AccountLoginOutcome = AccountLoginOk | AccountLoginEnrollRequired

/** One long-term memory entry kept on the backend for this workstation key. */
export interface WorkstationMemoryItem {
  id: string
  content: string
  /** True when the user added/edited it by hand (not an auto-extracted line). */
  manual: boolean
  createdAt: string
  updatedAt: string
}

/** Backend memory snapshot mirrored to the renderer and the local file. */
export interface MemoryList {
  profileText: string
  items: WorkstationMemoryItem[]
  updatedAt: string
}

/** One entry in a workspace's local memory (kept on this machine only). */
export interface WorkspaceMemoryItem {
  id: string
  content: string
  manual: boolean
  createdAt: string
  updatedAt: string
}

/** A workspace's local memory snapshot. Never leaves this machine. */
export interface WorkspaceMemoryList {
  workspaceId: string
  /** Rendered text appended to every prompt of a task in this workspace. */
  text: string
  items: WorkspaceMemoryItem[]
  updatedAt: string
}
// ---------------------------------------------------------------------------
// 用户配置云同步（单表快照）
// ---------------------------------------------------------------------------

/** 云端快照里的定时任务定义：不含启用状态、运行时间与本机绑定。 */
export interface SyncedSchedule {
  id: string
  name: string
  instruction: string
  rule: ScheduleRule
  validUntil: number | null
  model: ModelRef | null
  permissionMode: PermissionMode
  mcpServerIds: string[] | null
  capabilities?: PromptCapability[]
}

/** 市场安装技能的同步元数据；本地导入的技能不进快照。 */
export interface SyncedSkill {
  id: string
  marketId: string
  slug: string
  version: string
  enabled: boolean
}

/** 工作台配置快照的分区结构（schemaVersion 1）。 */
export interface WorkstationConfigSnapshot {
  pluginFavorites: FavoritePlugin[]
  schedules: SyncedSchedule[]
  skills: SyncedSkill[]
  mcpTools: Record<string, string[]>
  knowledgeBases: string[]
}

/** 本机记录的上次同步基线。 */
export interface ConfigSyncMeta {
  ownerUserId: string
  revision: number
  schemaVersion: number
  lastHash: string
  syncedAt: number
}
