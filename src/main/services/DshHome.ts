/**
 * Owns the isolated DSH home: profile patch overlay + session log location.
 *
 * Key rule: provider credentials are NEVER written here. The patch only carries
 * `apiKeyEnv` references; real values are injected into the child process env by
 * DshLauncher. This keeps the on-disk config safe to inspect and share.
 */
import { computerOptions } from './ComputerPerformance.ts'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AppSettings, McpServerConfig, ModelRef, PermissionMode, ProviderSetting } from '../../shared/types.ts'
import type { BudgetConfig } from './BudgetPlugin.ts'
import { pickVisionRoute } from './BackendModels.ts'
import { resolveDefaultWorkspaceRoot, workspaceDisciplineText } from './DefaultWorkspace.ts'

export const PROFILE_NAME = 'acp'
export const PATCH_FILE = 'workstation.patch.yml'
/** Mirrors dsh-acp's own default; re-emitted because a patch replaces the whole `config`. */
const ACP_SESSION_LIST_PAGE_SIZE = 100

/**
 * DSH sandbox mode that realizes each permission mode. DSH derives its
 * approval policy from the same `DSH_PERMISSION_MODE` value (never for
 * danger-full-access, ask otherwise), so one env var sets both knobs.
 */
export const SANDBOX_MODE_BY_PERMISSION: Record<PermissionMode, string> = {
  ask: 'read-only',
  auto: 'workspace-write',
  full: 'danger-full-access',
}

/**
 * Environment overrides that seed a child's sandbox/approval from a mode. An
 * unset mode keeps DSH's own default (workspace-write), so existing tasks are
 * not silently downgraded to read-only.
 */
export function permissionEnv(mode: PermissionMode | undefined): Record<string, string> {
  return { DSH_PERMISSION_MODE: SANDBOX_MODE_BY_PERMISSION[mode ?? 'auto'] }
}

/**
 * Rules the model must follow when it drives the panel browser. Phrased against
 * the public tool names dsh advertises (`mcp__panel__…`), so a task without the
 * browser tools simply never matches and is unaffected.
 */
const BROWSER_DISCIPLINE = `你可以操作右侧面板的浏览器（工具名以 mcp__panel__pane_browser_ 开头），用户能实时看到同一个页面。

什么时候用浏览器工具：只在必须真实操作网页时才用，例如登录、填表、上传文件、点击/翻页等交互，或页面依赖登录态 / JavaScript 渲染导致 web_fetch 读不到内容。只是读取网页正文、看搜索结果、查资料时，直接用网页抓取工具（web_fetch；仅当工具列表里确实有 web_search 时才用它），不要打开面板浏览器。web_fetch 已能读到的内容再去打开浏览器页面属于多余操作。切勿调用工具列表里不存在的工具，也不要因为某个"更理想"的工具缺失就改用 curl 硬抓搜索引擎。

必须遵守：
1. 绝不自己输入密码，绝不自己过人机验证或验证码。遇到登录页、扫码、验证码、图形验证，立即调用 mcp__panel__pane_browser_request_human 并说明原因，等用户操作。
2. 涉及提交订单、付款、删除数据等不可逆操作前，先调用 request_human 让用户确认。
3. 调用 request_human 之后只调用 mcp__panel__pane_browser_wait_human 等待，不要调用任何其它浏览器工具，也不要执行别的命令。
4. wait_human 返回 still_waiting 就继续调用它；返回 timeout 就停下并向用户汇报卡在哪里，不要重试或绕过。
5. 只操作你自己打开的标签页（pane_browser_open 返回的 tabId）。用户手动打开的标签页会被拒绝。
6. 每次操作前先调用 pane_browser_snapshot 看当前页面，不要凭记忆点。
7. 要翻阅长页面或虚拟滚动页面（如飞书文档、Feed、聊天记录）时，用 pane_browser_scroll 逐屏滚动（direction=down/up/top/bottom），不要用 pane_browser_key 的 PageDown/End，也不要点空白处「碰运气滚动」。
8. snapshot 返回的「滚动:」行给出滚动进度（top/viewport/content/atTop/atBottom）。虚拟滚动页面只渲染视口附近的区块，snapshot 文本只代表当前渲染区，不代表全文；判断「文档里没有某内容」之前，必须用 pane_browser_scroll 从头滚到尾（直到 atBottom=true 且再向 down 滚 moved=false），并确认 content 不再增长，不能凭页脚文字（如「评论(0)」）就认定已到底。
9. 找不到滚动容器时，先 snapshot 看页面文本确认是否已到底，必要时给 pane_browser_scroll 传 selector 指定容器。`

/**
 * System-level computer-use discipline. Only mounted into the persona when the
 * user turned on「启用电脑控制」— phrased against the tool names under
 * `mcp__computer__*`, so a task without that MCP server never matches.
 */
const computerDiscipline = () => `你可以用电脑控制工具（工具名以 mcp__computer__ 开头）直接操控这台 Mac：读应用窗口的无障碍树、截图、模拟鼠标点击/拖拽/滚动与键盘输入。操作时用户屏幕上会实时显示一个深蓝偏灰的光标与拖拽轨迹，所以动作要稳、可理解，不要连点乱点。

标准流程：
${computerOptions().combine ? '已知应用时首选 open_app 一步检查权限、打开、激活并观察。成功后直接使用返回结果，跳过下面的准备步骤。清楚可见的普通单行输入框可用 click_and_type，若 typed=false，先核对焦点，不要再次点击。' : ''}
1. 手动准备时先调用 capabilities 查看辅助功能 / 屏幕录制权限与锁屏状态；权限不足时告诉用户去「设置 → 通用 → 电脑控制」点击「去授权」，为 DSH Computer Use 开启权限后重试，不要反复重试到超时。
2. list_apps 或 find_apps 找到目标应用，get_app 拿到 appHandle（未运行会后台拉起）。
3. list_windows 看窗口；先 get_state（拿到 tree 文本、元素编号与 snapshotId）和/或 screenshot（拿到图像与像素坐标）。
4. 用 elementId（配合 snapshotId）或截图像素坐标操作：click / drag / scroll / invoke / set_value / perform_action / type_text / press_key / paste_text。
5. 优先检查动作返回的最新图像，已有结果时不要再单独截图。动作未返回图像时再用 get_state 或 screenshot。动作已派发但观察失败时仅观察，禁止重复执行。
6. 浮窗和搜索结果可能是独立窗口，按 panel.windowId 及对应图片内坐标操作。没有看到下拉层时先核实窗口变化，不要盲按回车或断言查无结果。
7. 读屏任务只从目标应用界面获取信息，不自行查找数据库。目标内容已确认就结束。连续两次同方向滚动画面无变化时停止滚动。screenChanged 只提示画面变化，不能代替核对实际结果。

坐标与规则：
- 绝对像素坐标必须基于最近一次 screenshot 回传的像素尺寸（pixelWidth × pixelHeight）；也可以传 relative:true 用 0–999 千分比；元素用 get_state 树行首的 [n] 编号作 elementId。
- 返回 FOREGROUND_REQUIRED 时先 activate_app 再重新观察；返回 STALE_SNAPSHOT / WINDOW_CHANGED 时重新 get_state 或 screenshot；返回 SCREENSHOT_REQUIRED 时先 screenshot；不要原样重复失败调用。
- 只操作当前任务需要的窗口，不要动其它无关应用或用户正在编辑的内容。

必须遵守：
1. 绝不自己输入密码、银行卡号、验证码等敏感信息；需要登录/验证时停下来请用户亲自操作。
2. 发送消息、提交订单、付款、删除或覆盖数据等不可逆操作之前，先用正文向用户说明并等用户确认。
3. 不知道某个控件是什么就不要点；每次输入后检查是否生效，出错就停下向用户汇报，不要盲目重试。`

/** Effort levels a thinking-enabled model advertises, in escalation order. */
const THINKING_LEVELS = ['low', 'medium', 'high'] as const

/**
 * Network/sourcing discipline appended to the persona suffix. Two independent
 * failure modes motivate it: (a) a curl without `--max-time` hit Google News
 * RSS and stalled the foreground turn for 60s before being backgrounded for
 * another 5min; (b) independent sources (GitHub, npm, HN, vendor blog) were
 * fetched one-per-step, serializing ~230s of wall time. Both are pure latency
 * with no effect on answer quality, so the rules are stated unconditionally.
 */
const SOURCING_DISCIPLINE = `取数与核实纪律：
- 每个网络命令都必须带超时，默认给 curl 加 \`-sL --max-time 15 --connect-timeout 5\`；对搜索引擎、news.google.com、RSS 这类经常超时的源尤其重要。不要发出没有 max-time 的 curl。
- 一个源超时或返回空，最多重试一次（换 URL 或换参数），仍失败就换别的信源，不要反复抓同一个不可达地址，也不要靠延长/去掉超时去"抢救"它。
- 多个互不依赖的数据源（如 GitHub、npm、Hacker News、厂商博客、新闻站）要在同一条消息里并行发起，而不是一步一个串行等待；只有在后一步依赖前一步结果时才串行。
- 简单事实性问题给到能支撑结论的证据就收敛作答，不要为了"更全"持续挖 sitemap、翻历史博文。`

/**
 * Emit one provider entry's `models` entries. `contextWindowOverride` pins one
 * model's window (task-scoped context overlay); everything else reads settings.
 *
 * Images: a model listed in `provider.visionModels` declares `input: [text,
 * image]`. Absent, pi-ai falls back to `[text]`, so the ACP layer would refuse
 * every inline image even when admin marks the upstream model as vision-capable.
 */
function pushProviderModels(
  lines: string[],
  provider: ProviderSetting,
  contextWindowOverride?: { model: string; value: number },
): void {
  const models = provider.models ?? []
  if (models.length === 0) return
  lines.push('        models:')
  for (const model of models) {
    lines.push(`          - id: ${yamlScalar(model)}`)
    const name = provider.modelNames?.[model]
    if (name) lines.push(`            name: ${yamlScalar(name)}`)
    const window = contextWindowOverride?.model === model
      ? contextWindowOverride.value
      : provider.contextWindows?.[model]
    if (window && window > 0) lines.push(`            contextWindow: ${window}`)
    if ((provider.visionModels ?? []).includes(model)) {
      lines.push('            input:')
      lines.push('              - text')
      lines.push('              - image')
    }
    // Declaring efforts is what makes the model reason at all: pi-ai reads
    // an absent profile as a non-reasoning model and never sends
    // `reasoning_effort`, so upstream returns no reasoning_content.
    if (provider.modelPrefs?.[model]?.thinking) {
      lines.push('            reasoningEfforts:')
      // "off" with no wire value means "supported, send nothing".
      lines.push('              "off": null')
      for (const level of THINKING_LEVELS) {
        lines.push(`              ${level}: ${yamlScalar(level)}`)
      }
    }
  }
}

/**
 * Overlay the ACP plugin's route.
 *
 * 图片准入只在 initialize 时按 `acp` 插件配置的那一个 provider/model 算一次，
 * 与之后会话里切的模型无关。不覆盖就会用它自带的 `deepseek-official/
 * deepseek-v4-flash`——DSH 目录里根本没这个 id，于是整条连接被声明成纯文本，
 * 所有 inline 图片都被拒。`config` 是整体替换，因此 `sessionListPageSize`
 * 必须原样补回。
 */
function pushAcpRoute(lines: string[], route: ModelRef | null): void {
  if (!route) return
  lines.push('- id: acp')
  lines.push("  name: '@deepseek-ai/dsh-acp'")
  lines.push('  config:')
  lines.push(`    provider: ${yamlScalar(route.provider)}`)
  lines.push(`    model: ${yamlScalar(route.model)}`)
  lines.push(`    sessionListPageSize: ${ACP_SESSION_LIST_PAGE_SIZE}`)
}

export interface DshHomeLayout {
  root: string
  profilesDir: string
  patchPath: string
  sessionsDir: string
}

export function layoutFor(root: string): DshHomeLayout {
  return {
    root,
    profilesDir: join(root, 'profiles'),
    patchPath: join(root, PATCH_FILE),
    sessionsDir: join(root, 'sessions'),
  }
}

export function ensureHome(root: string): DshHomeLayout {
  const layout = layoutFor(root)
  mkdirSync(layout.profilesDir, { recursive: true })
  mkdirSync(layout.sessionsDir, { recursive: true })
  if (!existsSync(layout.patchPath)) {
    writeFileSync(layout.patchPath, '[]\n')
  }
  return layout
}

/**
 * Render the YAML overlay. Hand-written rather than a YAML library because the
 * shape is fixed and we must never risk emitting a credential value.
 */
export function renderPatch(settings: AppSettings, sessionsDir?: string, skills = ''): string {
  const providers = settings.providers ?? []
  const lines: string[] = []

  // The provider block is optional, but the persistence block below must always
  // be emitted so session logs have a known absolute home from the first run.
  if (providers.length > 0) {
    lines.push('- id: llm-pi-ai')
    lines.push("  name: '@deepseek-ai/dsh-llm-pi-ai'")
    lines.push('  config:')
    lines.push('    providers:')
  }
  for (const provider of providers) {
    lines.push(`      ${yamlKey(provider.id)}:`)
    if (provider.displayName) lines.push(`        displayName: ${yamlScalar(provider.displayName)}`)
    if (provider.api) lines.push(`        api: ${yamlScalar(provider.api)}`)
    if (provider.baseURL) lines.push(`        baseURL: ${yamlScalar(provider.baseURL)}`)
    lines.push(`        apiKeyEnv: ${yamlScalar(provider.apiKeyEnv)}`)
    // Without an explicit catalog the route advertises nothing, so a provider
    // added in the UI would never appear in the model picker.
    pushProviderModels(lines, provider)
  }

  // Pin the ACP connection's route to a vision model (when one exists) so its
  // one-shot image advertisement is truthful for the models we may run.
  pushAcpRoute(lines, pickVisionRoute(providers, settings.defaultModel))

  // Session logs are the audit trail: store them uncompressed so they can be
  // read with grep/jq without a decompression step.
  lines.push('- id: session-persistence-jsonl')
  lines.push("  name: '@deepseek-ai/dsh-session-persistence-jsonl'")
  lines.push('  config:')
  lines.push("    compression: 'none'")
  // Absolute path: a relative root resolves against the child's cwd, which
  // would scatter logs into whatever directory the task ran in.
  lines.push(`    root: ${yamlScalar(sessionsDir ?? 'sessions')}`)

  // Browser-tool discipline. personaSuffix is an appended fragment, so it is
  // safe to set here; personaPrefix belongs to dsh-acp-app and must NOT be
  // re-emitted, because a patch's `config` key replaces the whole object.
  lines.push('- id: system-prompt')
  lines.push('  config:')
  lines.push('    personaSuffix: |-')
  const computer = settings.general?.computerControl === true ? `\n\n${computerDiscipline()}` : ''
  const persona = `${BROWSER_DISCIPLINE}${computer}\n\n${SOURCING_DISCIPLINE}\n\n${workspaceDisciplineText(
    resolveDefaultWorkspaceRoot(settings.general?.workspaceRoot),
  )}`
  for (const line of [persona, skills].filter(Boolean).join('\n\n').split('\n')) lines.push(`      ${line}`)

  // Compaction threshold: the base default reserves 65536 headroom tokens, which
  // caps the 200K window's trigger at 67% instead of 80%. 32768 keeps all three
  // window ticks (200K/400K/1M) at exactly 80%.
  //
  // Automatic compaction normally happens in the context guard once a turn
  // settles (idle, >= 80%); the engine's mid-turn pressure trigger is pushed
  // to thresholdRatio 1 (window minus headroom) so it only acts as an
  // emergency brake near the limit. Overflow recovery stays active.
  lines.push('- id: compaction-basic')
  lines.push("  name: '@deepseek-ai/dsh-compaction-basic'")
  lines.push('  config:')
  lines.push(`    headroomTokens: ${COMPACTION_HEADROOM_TOKENS}`)
  lines.push('    thresholdRatio: 1')
  lines.push('')
  return lines.join('\n')
}

export function writePatch(root: string, settings: AppSettings, skills = ''): string {
  const layout = ensureHome(root)
  writeFileSync(layout.patchPath, renderPatch(settings, layout.sessionsDir, skills))
  return layout.patchPath
}

/**
 * Render a task-scoped overlay that grants extra writable directories.
 *
 * DSH's ACP layer refuses the protocol's `additionalDirectories`, so a
 * workspace's extra source folders can only be opened through the
 * sandbox-policy deployment config. A loader patch replaces the whole `config`
 * key, which would drop the base mode/root expressions — so they are re-emitted
 * verbatim here.
 */
export function renderGrantPatch(additionalRoots: string[]): string {
  const lines: string[] = []
  lines.push('- id: sandbox-policy')
  lines.push('  config:')
  lines.push("    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'")
  lines.push('    workspaceRoot: !!js process.cwd()')
  lines.push('    additionalWritableRoots:')
  for (const root of additionalRoots) lines.push(`      - ${yamlScalar(root)}`)
  lines.push('')
  return lines.join('\n')
}

/**
 * Task-scoped overlay pinning one model's context window.
 *
 * 计划的角色子会话是独立 agent，能配的是「这个 agent 最多吃多少上下文」，
 * 而不是单次调用的 max_tokens。基础 profile 里的 contextWindow 是按模型全局配的，
 * 所有子进程共用，所以角色级覆盖只能走任务级 overlay。loader patch 会整体替换
 * `config` 键，因此这里把 providers 块原样重发一遍，只改目标模型那一行。
 */
export function renderContextPatch(settings: AppSettings, model: ModelRef, contextWindow: number): string {
  const providers = settings.providers ?? []
  const lines: string[] = []
  lines.push('- id: llm-pi-ai')
  lines.push("  name: '@deepseek-ai/dsh-llm-pi-ai'")
  lines.push('  config:')
  lines.push('    providers:')
  for (const provider of providers) {
    lines.push(`      ${yamlKey(provider.id)}:`)
    if (provider.displayName) lines.push(`        displayName: ${yamlScalar(provider.displayName)}`)
    if (provider.api) lines.push(`        api: ${yamlScalar(provider.api)}`)
    if (provider.baseURL) lines.push(`        baseURL: ${yamlScalar(provider.baseURL)}`)
    lines.push(`        apiKeyEnv: ${yamlScalar(provider.apiKeyEnv)}`)
    pushProviderModels(lines, provider, { model: model.model, value: contextWindow })
  }
  lines.push('')
  return lines.join('\n')
}

export function readPatch(root: string): string {
  const layout = layoutFor(root)
  return existsSync(layout.patchPath) ? readFileSync(layout.patchPath, 'utf8') : ''
}

/**
 * Overlay that mounts the streaming tap plugin for one task.
 *
 * `name` is the plugin's absolute entry path: dsh rewrites absolute insert
 * names to `file:` URLs, so the plugin resolves without being installed into
 * the profile's pnpm tree. The per-task token keeps other tasks out of the sink.
 */
export function renderStreamTapPatch(pluginEntry: string, url: string, token: string): string {
  const lines: string[] = []
  lines.push('- insert:')
  lines.push('    - id: oh-stream-tap')
  lines.push(`      name: ${yamlScalar(pluginEntry)}`)
  lines.push('      config:')
  lines.push(`        url: ${yamlScalar(url)}`)
  lines.push(`        token: ${yamlScalar(token)}`)
  lines.push('')
  return lines.join('\n')
}

/**
 * Overlay that mounts the long-term memory plugin for one task.
 *
 * Same loopback channel as the stream tap, with its own token. The plugin judges
 * each finished turn locally and reports candidates; prompt injection itself is
 * done in the main process, so this row carries only the sink and a context cap.
 */
export function renderMemoryTapPatch(
  pluginEntry: string,
  url: string,
  token: string,
  maxContextChars: number,
): string {
  const lines: string[] = []
  lines.push('- insert:')
  lines.push('    - id: oh-memory-tap')
  lines.push(`      name: ${yamlScalar(pluginEntry)}`)
  lines.push('      config:')
  lines.push(`        url: ${yamlScalar(url)}`)
  lines.push(`        token: ${yamlScalar(token)}`)
  lines.push(`        maxContextChars: ${Math.max(1, Math.trunc(maxContextChars))}`)
  lines.push('')
  return lines.join('\n')
}

/**
 * Overlay that mounts DSH's own `present` tool plus the tap that reports it.
 *
 * The ACP profile does not mount `present` (only the web and SDK presets do),
 * and `dsh-acp` composes no agent preset — it reads model-facing rows from the
 * host plane — so the tool is inserted directly rather than through a preset.
 * The tap forwards the resulting `deliverables/presented` event, which ACP's
 * wire would otherwise drop.
 */
export function renderDeliverableTapPatch(pluginEntry: string, url: string, token: string): string {
  const lines: string[] = []
  lines.push('- insert:')
  lines.push('    - id: present')
  lines.push("      name: '@deepseek-ai/dsh-tool-present'")
  lines.push('    - id: oh-deliverable-tap')
  lines.push(`      name: ${yamlScalar(pluginEntry)}`)
  lines.push('      config:')
  lines.push(`        url: ${yamlScalar(url)}`)
  lines.push(`        token: ${yamlScalar(token)}`)
  lines.push('')
  return lines.join('\n')
}

/**
 * Overlay that mounts the turn-budget guard for one task.
 *
 * Like the stream tap, the real work lives in the plugin; this row only carries
 * the loopback target/token and the thresholds, so tuning never needs a rebuild.
 * The `config` object is written whole — a later patch naming the same id would
 * replace every field, so this row must not be restated elsewhere.
 */
export function renderBudgetPatch(
  pluginEntry: string,
  loopback: { url: string; token: string },
  budget: BudgetConfig,
): string {
  const lines: string[] = []
  lines.push('- insert:')
  lines.push(`    - id: oh-budget-guard`)
  lines.push(`      name: ${yamlScalar(pluginEntry)}`)
  lines.push('      config:')
  lines.push(`        url: ${yamlScalar(loopback.url)}`)
  lines.push(`        token: ${yamlScalar(loopback.token)}`)
  lines.push(`        maxSteps: ${budget.maxSteps}`)
  lines.push(`        warnAtSteps: ${budget.warnAtSteps}`)
  lines.push(`        maxMinutes: ${budget.maxMinutes}`)
  lines.push(`        warnAtMinutes: ${budget.warnAtMinutes}`)
  lines.push(`        repeatWindow: ${budget.repeatWindow}`)
  lines.push(`        repeatWarn: ${budget.repeatWarn}`)
  lines.push(`        repeatBlock: ${budget.repeatBlock}`)
  lines.push(`        wrapupSteps: ${budget.wrapupSteps}`)
  lines.push(`        goalMode: ${budget.goalMode ? 'true' : 'false'}`)
  lines.push('')
  return lines.join('\n')
}

/** Headroom tokens for compaction-basic so all three window ticks trigger at 80%. */
export const COMPACTION_HEADROOM_TOKENS = 32768

/**
 * Overlay that mounts the context guard for one task.
 *
 * Same loopback channel as the stream tap, with its own token. The plugin does
 * the early tool-result pruning and executes queued manual compactions.
 */
export function renderContextGuardPatch(
  pluginEntry: string,
  loopback: { url: string; token: string },
  guard: { softRatio: number; bandRatio: number; autoRatio: number },
): string {
  const lines: string[] = []
  lines.push('- insert:')
  lines.push(`    - id: oh-context-guard`)
  lines.push(`      name: ${yamlScalar(pluginEntry)}`)
  lines.push('      config:')
  lines.push(`        url: ${yamlScalar(loopback.url)}`)
  lines.push(`        token: ${yamlScalar(loopback.token)}`)
  lines.push(`        softRatio: ${guard.softRatio}`)
  lines.push(`        bandRatio: ${guard.bandRatio}`)
  lines.push(`        autoRatio: ${guard.autoRatio}`)
  lines.push('')
  return lines.join('\n')
}

/** Map the UI MCP entries into the ACP `mcpServers` array (disabled ones dropped). */
/**
 * Map UI MCP entries to the ACP `mcpServers` array.
 *
 * ACP types `env` and `headers` as ordered `{ name, value }` arrays, not plain
 * records — passing an object silently fails validation, so the server is
 * accepted but never mounted. Also note ACP requires stdio `command` to be an
 * absolute path.
 */
export function enabledMcpServers(mcpServers: McpServerConfig[]): unknown[] {
  const enabled = mcpServers.filter((server) => server.enabled)
  return enabled.map((server) => {
    if (server.transport === 'http') {
      return {
        type: 'http',
        name: server.id,
        url: server.url,
        headers: toEntries(server.headers),
      }
    }
    return {
      type: 'stdio',
      name: server.id,
      command: server.command,
      args: server.args ?? [],
      env: toEntries(server.env),
    }
  })
}

function toEntries(record: Record<string, string> | undefined): Array<{ name: string; value: string }> {
  if (!record) return []
  return Object.entries(record).map(([name, value]) => ({ name, value }))
}

function yamlKey(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : yamlScalar(value)
}

function yamlScalar(value: string): string {
  return JSON.stringify(value)
}