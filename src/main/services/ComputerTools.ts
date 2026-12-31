/**
 * The agent-facing computer-use tools, served over their own MCP bridge
 * (server name `computer`, tool names `mcp__computer__*`).
 *
 * Every tool validates its arguments here, converts model coordinates to native
 * window-local points, triggers the on-screen pointer marker BEFORE dispatch,
 * calls the per-task helper, and maps native error codes to next-step guidance.
 */
import { setTimeout as delay } from 'node:timers/promises'
import { computerOptions } from './ComputerPerformance.ts'
import { checkWindowFocus, compareFrames, focusedInput, panelCandidates, windowsOf, type AppWindow } from './ComputerObservation.ts'
import type { PaneBridge, ToolDefinition, ToolResult, ToolContext, ToolHandler } from './PaneBridge.ts'
import {
  ComputerError,
  elementCenter,
  toGlobalPoint,
  toLocalPoint,
  type ComputerService,
  type SnapshotRecord,
  type TaskObservation,
  type WindowFrame,
} from './ComputerService.ts'
import type { CursorOverlay } from './CursorOverlay.ts'

export interface ComputerToolsDeps {
  service: ComputerService
  overlay: CursorOverlay
  options?: ReturnType<typeof computerOptions>
  decode?: (raw: Buffer) => Electron.NativeImage
}

/** Native defaults the Host is expected to supply (protocol requires them). */
const GET_STATE_MAX_ELEMENTS = 5000
const GET_STATE_MAX_DEPTH = 50
const DRAG_DURATION_MS = 400
const DRAG_STEPS = 20
const MAX_APP_MATCHES = 20
const PASTE_MAX_CLIPBOARD_BYTES = 32 * 1024 * 1024
const PASTE_READ_TIMEOUT_MS = 1000
const MAX_CLICK_HOLD_MS = 5000
const SHOT_MAX_WIDTH = 1400
const SHOT_MAX_BYTES = Math.floor(1.5 * 1024 * 1024)
const GET_STATE_TIMEOUT_MS = 45000

const MOUSE_BUTTONS = ['left', 'right', 'middle'] as const
const MODIFIERS = ['command', 'shift', 'option', 'control', 'fn'] as const

/** Next-step guidance keyed by the helper's stable error codes. */
const HINTS: Record<string, string> = {
  FOREGROUND_REQUIRED:
    '目标窗口不在前台或被遮挡。先调用 activate_app 把应用切到前台，再重新 get_state / screenshot 后重试。',
  STALE_SNAPSHOT: '快照已过期或不存在。重新调用 get_state 获取新的 snapshotId 与元素编号后再操作。',
  STALE_APP: '应用句柄已失效（应用可能已退出）。重新调用 get_app 获取新的 appHandle。',
  WINDOW_CHANGED: '窗口已移动或大小变化。重新 get_state 或 screenshot 后再操作。',
  WINDOW_UNAVAILABLE: '窗口已不存在。重新 list_windows 确认窗口。',
  SCREENSHOT_REQUIRED: '绝对像素坐标需要先对目标窗口调用 screenshot（或改用 relative:true 千分比坐标）。',
  PERMISSION_DENIED:
    'macOS 未授予权限。请提示用户打开 工作台 设置 → 通用 → 电脑控制，点击「去授权」，为 DSH Computer Use 开启辅助功能和屏幕录制。',
  SESSION_LOCKED: 'Mac 处于锁屏状态，请提示用户解锁后继续。',
  NATIVE_TIMEOUT: '操作超时。先重新观察当前状态，再决定是否重试。',
  NATIVE_BUSY: '上一条电脑控制指令尚未完成，稍等片刻再调用。',
  INVALID_ARGUMENT: '参数不合法，按提示修正参数。',
  APP_UNAVAILABLE: '应用不存在或已退出，重新 list_apps / find_apps 确认。',
  APP_PATH_UNAVAILABLE: '无法定位目标应用，换一个选择器（名称 / Bundle ID / 路径）。',
  AMBIGUOUS_APP: '匹配到多个应用，请用更完整的名称、Bundle ID 或绝对路径。',
  NATIVE_CLOSED: '电脑控制连接已关闭，重试一次即可重新建立连接。',
  NATIVE_EXITED: '电脑控制组件意外退出，重试一次即可重新建立连接。',
  NATIVE_STARTUP: '电脑控制组件无法启动，检查安装是否完整。',
  INVALID_REQUEST: '请求格式错误。',
  UNSUPPORTED: '当前平台不支持该操作。',
}

const bad = (message: string): ComputerError => new ComputerError('INVALID_ARGUMENT', message)

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.length === 0) throw bad(`缺少参数 ${key}（非空字符串）`)
  return value
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw bad(`参数 ${key} 必须是字符串`)
  return value
}

function requireInt(args: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = args[key]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw bad(`参数 ${key} 必须是 ${min}–${max} 的整数`)
  }
  return value
}

function optionalInt(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  if (args[key] === undefined || args[key] === null) return undefined
  return requireInt(args, key, min, max)
}

function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw bad(`参数 ${key} 必须是数字`)
  return value
}

function requireNumber(args: Record<string, unknown>, key: string): number {
  const value = optionalNumber(args, key)
  if (value === undefined) throw bad(`缺少参数 ${key}`)
  return value
}

function requireEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[], fallback?: T): T {
  const value = args[key]
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback
    throw bad(`缺少参数 ${key}（可选值：${allowed.join(' / ')}）`)
  }
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw bad(`参数 ${key} 必须是 ${allowed.join(' / ')} 之一`)
  }
  return value as T
}

function optionalModifiers(args: Record<string, unknown>): string[] | undefined {
  const value = args.modifiers
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw bad('参数 modifiers 必须是字符串数组')
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !(MODIFIERS as readonly string[]).includes(entry)) {
      throw bad(`modifiers 只能包含 ${MODIFIERS.join(' / ')}`)
    }
    if (!out.includes(entry)) out.push(entry)
  }
  return out
}

function text(content: string): ToolResult['content'][number] {
  return { type: 'text', text: content }
}

function ok(value: unknown): ToolResult {
  return { content: [text(JSON.stringify(value))] }
}

/** Turn a thrown error into a model-readable refusal with the next step. */
function fail(error: unknown): ToolResult {
  if (error instanceof ComputerError) {
    const hint = HINTS[error.code]
    return {
      content: [text(`${error.code}: ${error.message}${hint ? `\n下一步：${hint}` : ''}`)],
      isError: true,
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { content: [text(message)], isError: true }
}

function cleanWindows(windows: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(windows)) return []
  const out: Array<Record<string, unknown>> = []
  for (const raw of windows) {
    const row = asRecord(raw)
    if (typeof row.windowId !== 'number') continue
    out.push({
      windowId: row.windowId,
      appName: row.appName,
      title: row.title,
      bounds: row.bounds,
      isOnScreen: row.isOnScreen,
      onCurrentSpace: row.onCurrentSpace,
    })
  }
  return out
}

interface SnapshotMeta {
  appHandle?: string
  windowId?: number | null
  title?: string | null
  role?: string
  bounds?: number[] | null
}

function snapshotElement(obs: TaskObservation, snapshotId: string, elementId: string): SnapshotMeta | null {
  const record: SnapshotRecord | null = obs.snapshot(snapshotId)
  const element = record?.elements.get(elementId)
  if (!record || !element) return null
  return { appHandle: record.appHandle, windowId: record.windowId, role: element.role, title: element.title, bounds: element.bounds }
}

function frameFor(obs: TaskObservation, windowId: number): WindowFrame {
  const frame = obs.frame(windowId)
  if (!frame) throw new ComputerError('STALE_SNAPSHOT', '该窗口还没有观察记录，请先调用 get_state 或 screenshot')
  return frame
}

function markerTargetFromElement(obs: TaskObservation, snapshotId: string, elementId: string): { x: number; y: number } | null {
  const element = obs.snapshot(snapshotId)?.elements.get(elementId)
  return elementCenter(element?.bounds)
}

/** A compact human summary for the timeline audit marker. */
function describeElement(meta: SnapshotMeta | null): string {
  if (!meta) return ''
  const title = meta.title ? `「${meta.title}」` : ''
  const role = meta.role ? meta.role.replace(/^AX/, '') : ''
  return `${role}${title}`.trim()
}

export function registerComputerTools(bridge: PaneBridge, deps: ComputerToolsDeps): void {
  const { service } = deps
  const overlay = deps.overlay
  const options = deps.options ?? computerOptions()
  // Keep multi-call operations atomic with respect to other calls on this bridge.
  const active = new Map<string, { obs: TaskObservation; deadline: number }>()
  // Share a single deadline across the whole operation, including follow-up
  // observations. Leave room for serialization before MCP's 60 s timeout.
  function call(ctx: ToolContext, method: string, params: Record<string, unknown>, timeout = 35000) {
    const op = active.get(ctx.taskId)!
    current(ctx, op.obs)
    const remaining = Math.floor(op.deadline - performance.now())
    if (remaining < 250) throw new ComputerError('NATIVE_TIMEOUT', '操作超时，未派发下一步')
    return service.call(ctx.taskId, method, params, Math.min(timeout, remaining))
  }

  function register(definition: ToolDefinition, handler: ToolHandler) {
    bridge.register(definition, async (args, ctx) => {
      if (active.has(ctx.taskId)) return fail(new ComputerError('NATIVE_BUSY', '操作尚未完成'))
      active.set(ctx.taskId, { obs: service.observation(ctx.taskId), deadline: performance.now() + 55000 })
      try {
        return await handler(args, ctx)
      } catch (error) {
        return fail(error)
      } finally {
        active.delete(ctx.taskId)
      }
    })
  }

  // 1 ---------------------------------------------------------------------
  const capabilities: ToolDefinition = {
    name: 'capabilities',
    description:
      '查看电脑控制能力与系统权限状态：辅助功能 / 屏幕录制是否已授权、是否锁屏、需要授权的应用（DSH Computer Use）。手动准备时调用，组合打开应用时已检查权限。',
    inputSchema: { type: 'object', properties: {} },
  }

  // 2 ---------------------------------------------------------------------
  const listApps: ToolDefinition = {
    name: 'list_apps',
    description: '列出当前正在运行的应用（pid、名称、bundleId）。',
    inputSchema: { type: 'object', properties: {} },
  }

  // 3 ---------------------------------------------------------------------
  const findApps: ToolDefinition = {
    name: 'find_apps',
    description: '按关键词搜索已安装的应用（含未运行的），可用名称、Bundle ID 或路径片段。返回应用标识、路径与是否运行中。',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: '应用名称 / Bundle ID / 路径片段（非空）' } },
      required: ['query'],
    },
  }

  // 4 ---------------------------------------------------------------------
  const getApp: ToolDefinition = {
    name: 'get_app',
    description:
      '选择一个应用并获得 appHandle（后续所有应用操作都要传它）。selector 可为应用名称、Bundle ID、绝对路径或运行中的 PID 字符串。应用未运行时会在后台拉起（不激活）。',
    inputSchema: {
      type: 'object',
      properties: { selector: { type: 'string', description: '应用名称 / Bundle ID / 绝对路径 / PID' } },
      required: ['selector'],
    },
  }

  // 5 ---------------------------------------------------------------------
  const activateApp: ToolDefinition = {
    name: 'activate_app',
    description: '请求把应用切到前台。仅在目标窗口被遮挡、输入需要前台（FOREGROUND_REQUIRED）时使用；调用后要重新 get_state / screenshot 观察。',
    inputSchema: {
      type: 'object',
      properties: { appHandle: { type: 'string' } },
      required: ['appHandle'],
    },
  }

  // 6 ---------------------------------------------------------------------
  const listWindows: ToolDefinition = {
    name: 'list_windows',
    description: '列出某个应用的窗口（windowId、标题、屏幕坐标 bounds、是否在屏）。windowId 是后续坐标操作与截图的目标。',
    inputSchema: {
      type: 'object',
      properties: { appHandle: { type: 'string' } },
      required: ['appHandle'],
    },
  }

  // 7 ---------------------------------------------------------------------
  const getState: ToolDefinition = {
    name: 'get_state',
    description:
      '读取应用（或指定窗口）的无障碍树与可交互元素列表：树行首的 [n] 就是 elementId，行尾 actions=[...] 是可用动作。返回 snapshotId，元素操作必须带上它。操作前先观察，每次输入后重新观察确认结果。',
    inputSchema: {
      type: 'object',
      properties: {
        appHandle: { type: 'string' },
        windowId: { type: 'integer', description: '可选：只看某个窗口' },
        includeMenus: { type: 'boolean', description: '展开菜单栏内容（默认 false）' },
        details: { type: 'boolean', description: '附带元素 bounds 与完整动作名（默认 false）' },
        maxElements: { type: 'integer', description: '最多访问的元素数（默认 5000）' },
        maxDepth: { type: 'integer', description: '最大深度（默认 50）' },
      },
      required: ['appHandle'],
    },
  }

  // 8 ---------------------------------------------------------------------
  const screenshot: ToolDefinition = {
    name: 'screenshot',
    description:
      '截取指定窗口的屏幕图像（PNG，回传像素尺寸可能被缩小）。拿到图像后再用像素坐标 click / drag / scroll；绝对像素坐标必须基于最近一次截图。',
    inputSchema: {
      type: 'object',
      properties: { appHandle: { type: 'string' }, windowId: { type: 'integer' },
        includePanels: { type: 'boolean', description: '同时检查同应用浮窗，默认开启。图2使用独立 windowId 和坐标。' } },
      required: ['appHandle', 'windowId'],
    },
  }

  // 9 ---------------------------------------------------------------------
  const invoke: ToolDefinition = {
    name: 'invoke',
    description: '触发元素（elementId + snapshotId）的默认无障碍动作，不移动鼠标。优先用它点击按钮类控件。',
    inputSchema: {
      type: 'object',
      properties: {
        appHandle: { type: 'string' },
        snapshotId: { type: 'string' },
        elementId: { type: 'string' },
        windowId: { type: 'integer', description: '可选：元素所在窗口' },
      },
      required: ['appHandle', 'snapshotId', 'elementId'],
    },
  }

  // 10 --------------------------------------------------------------------
  const performAction: ToolDefinition = {
    name: 'perform_action',
    description: '对元素执行一个命名的无障碍动作（动作名见 get_state 树行的 actions=[...]），可带 JSON argument。',
    inputSchema: {
      type: 'object',
      properties: {
        appHandle: { type: 'string' },
        snapshotId: { type: 'string' },
        elementId: { type: 'string' },
        action: { type: 'string' },
        argument: { description: '可选：传给动作的 JSON 值（对象/字符串/数字等）' },
        windowId: { type: 'integer' },
      },
      required: ['appHandle', 'snapshotId', 'elementId', 'action'],
    },
  }

  // 11 --------------------------------------------------------------------
  const setValue: ToolDefinition = {
    name: 'set_value',
    description: '直接写入控件（elementId + snapshotId）的值，适合输入框/滑块/复选框，比逐键输入更稳。若控件不可写会返回 dispatched=false。',
    inputSchema: {
      type: 'object',
      properties: {
        appHandle: { type: 'string' },
        snapshotId: { type: 'string' },
        elementId: { type: 'string' },
        value: { description: '要写入的 JSON 值（通常为字符串）' },
        windowId: { type: 'integer' },
      },
      required: ['appHandle', 'snapshotId', 'elementId', 'value'],
    },
  }

  // 12 --------------------------------------------------------------------
  const click: ToolDefinition = {
    name: 'click',
    description:
      '模拟鼠标点击：点元素（elementId + snapshotId）或点坐标（windowId + x + y，像素基于最近一次 screenshot；relative:true 时用 0–999 千分比）。可指定 mouseButton、clickCount（左键 1 或 2）、modifiers、holdMs。用户屏幕上会显示光标与点击涟漪。',
    inputSchema: {
      type: 'object',
      properties: {
        appHandle: { type: 'string' },
        elementId: { type: 'string', description: '元素编号（来自 get_state，与 snapshotId 配对）' },
        snapshotId: { type: 'string' },
        windowId: { type: 'integer' },
        x: { type: 'number' },
        y: { type: 'number' },
        relative: { type: 'boolean', description: 'true 时 x/y 为窗口宽高的千分比 0–999' },
        mouseButton: { type: 'string', enum: [...MOUSE_BUTTONS] },
        clickCount: { type: 'integer', enum: [1, 2] },
        modifiers: { type: 'array', items: { type: 'string', enum: [...MODIFIERS] } },
        holdMs: { type: 'integer', description: '按下保持毫秒（0–5000）' },
      },
      required: ['appHandle'],
    },
  }

  // 13 --------------------------------------------------------------------
  const drag: ToolDefinition = {
    name: 'drag',
    description:
      '在窗口内从 (fromX, fromY) 拖拽到 (toX, toY)；坐标是最近一次 screenshot 的像素（relative:true 时 0–999 千分比）。可指定 mouseButton 与 modifiers。用户屏幕上会显示拖拽轨迹线。',
    inputSchema: {
      type: 'object',
      properties: {
        appHandle: { type: 'string' },
        windowId: { type: 'integer' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        relative: { type: 'boolean' },
        mouseButton: { type: 'string', enum: [...MOUSE_BUTTONS] },
        modifiers: { type: 'array', items: { type: 'string', enum: [...MODIFIERS] } },
      },
      required: ['appHandle', 'windowId', 'fromX', 'fromY', 'toX', 'toY'],
    },
  }

  // 14 --------------------------------------------------------------------
  const scroll: ToolDefinition = {
    name: 'scroll',
    description:
      '在窗口内某点滚动：x/y 为最近一次 screenshot 像素（relative:true 时 0–999 千分比）。deltaLinesX / deltaLinesY 取 -10–10 的整数且至少一个非零；deltaLinesY 为正向上滚（露出上方内容），为负向下滚。',
    inputSchema: {
      type: 'object',
      properties: {
        appHandle: { type: 'string' },
        windowId: { type: 'integer' },
        x: { type: 'number' },
        y: { type: 'number' },
        relative: { type: 'boolean' },
        deltaLinesX: { type: 'integer' },
        deltaLinesY: { type: 'integer' },
        snapshotId: { type: 'string' },
      },
      required: ['appHandle', 'windowId', 'x', 'y', 'deltaLinesX', 'deltaLinesY'],
    },
  }

  // 15 --------------------------------------------------------------------
  const typeText: ToolDefinition = {
    name: 'type_text',
    description: '向应用当前焦点逐字符输入字面文本（换行=回车，Tab=制表符）。很长的文本请分段；输入前先确认焦点在目标输入框。绝不用于密码。',
    inputSchema: {
      type: 'object',
      properties: {
        appHandle: { type: 'string' },
        text: { type: 'string' },
        windowId: { type: 'integer' },
      },
      required: ['appHandle', 'text'],
    },
  }

  // 16 --------------------------------------------------------------------
  const pressKey: ToolDefinition = {
    name: 'press_key',
    description:
      '按下并释放一个按键，可带修饰键。key 名称：a–z、0–9、return/enter、tab、space、delete、escape、home、end、pageup、pagedown、left/right/up/down、f1–f12、kp_0–kp_9、kp_enter 等；修饰键 command/shift/option/control/fn（例：press_key key="v" modifiers=["command"]）。',
    inputSchema: {
      type: 'object',
      properties: {
        appHandle: { type: 'string' },
        key: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string', enum: [...MODIFIERS] } },
        windowId: { type: 'integer' },
      },
      required: ['appHandle', 'key'],
    },
  }

  // 17 --------------------------------------------------------------------
  const pasteText: ToolDefinition = {
    name: 'paste_text',
    description: '通过应用的「粘贴」菜单命令注入文本或 HTML（临时占用剪贴板并在之后恢复原内容）。不支持粘贴的应用会报错，此时改用 type_text。',
    inputSchema: {
      type: 'object',
      properties: {
        appHandle: { type: 'string' },
        text: { type: 'string' },
        format: { type: 'string', enum: ['text', 'html'] },
        windowId: { type: 'integer' },
      },
      required: ['appHandle', 'text'],
    },
  }

  // -----------------------------------------------------------------------
  // Handlers
  // -----------------------------------------------------------------------
  if (options.observe) {
    for (const tool of [click, scroll, drag, pressKey, typeText, pasteText]) {
      asRecord(tool.inputSchema.properties).observeAfter = { type: 'boolean', description: '默认返回操作后截图，需要单独观察时传 false。' }
    }
  }
  for (const tool of [pressKey, typeText, pasteText]) {
    asRecord(tool.inputSchema.properties).windowId = { type: 'integer', description: '仅校验焦点窗口，不会切换焦点。' }
  }

  const capabilitiesHandler: ToolHandler = async (_args, ctx) => {
    try {
      const caps = asRecord(await call(ctx, 'getCapabilities', {}, 3000))
      let status: Record<string, unknown> = {}
      try {
        status = asRecord(await call(ctx, 'permissionStatus', {}, 3000))
      } catch { /* permissionStatus is best-effort */ }
      const permissions = asRecord(caps.permissions)
      const out = {
        platform: 'macos',
        permissions: {
          accessibility: status.accessibility === true || permissions.accessibility === true,
          screenRecording: status.screenRecording === true || permissions.screenRecording === true,
        },
        sessionLocked: typeof caps.sessionLocked === 'boolean' ? caps.sessionLocked : null,
        appLevelAccessibility: true,
        systemPointer: false,
        keyboard: ['app'],
        browser: false,
        coordinateSpace: 'screenshot-pixels',
        helperApp: asRecord(status.launchApplication).name ?? 'DSH Computer Use',
        methods: [
          'activate', 'click', 'drag', 'findApps', 'getApp', 'getCapabilities', 'getState', 'invoke',
          'listActions', 'listApps', 'listWindows', 'performAction', 'pressKey', 'screenshot', 'scroll',
          'selectText', 'setValue', 'show', 'typeText', 'paste',
        ],
      }
      ctx.audit('capabilities', `辅助功能=${out.permissions.accessibility ? '已授权' : '未授权'} 屏幕录制=${out.permissions.screenRecording ? '已授权' : '未授权'}`)
      return ok(out)
    } catch (error) {
      return fail(error)
    }
  }
  register(capabilities, capabilitiesHandler)

  register(listApps, async (_args, ctx) => {
    try {
      const result = await call(ctx, 'listApps', {})
      const apps = (Array.isArray(result) ? result : []).map((raw) => {
        const row = asRecord(raw)
        return { pid: row.pid, name: row.name, bundleId: row.bundleId }
      })
      return ok(apps)
    } catch (error) {
      return fail(error)
    }
  })

  register(findApps, async (args, ctx) => {
    try {
      const query = requireString(args, 'query').trim()
      if (!query) throw bad('query 不能为空')
      const result = await call(ctx, 'findApps', { query, maxAppMatches: MAX_APP_MATCHES })
      const apps = (Array.isArray(result) ? result : []).map((raw) => {
        const row = asRecord(raw)
        return { id: row.id, displayName: row.displayName, path: row.path, isRunning: row.isRunning, pid: row.pid }
      })
      return ok(apps)
    } catch (error) {
      return fail(error)
    }
  })

  const getAppHandler: ToolHandler = async (args, ctx) => {
    try {
      const selector = requireString(args, 'selector').trim()
      if (!selector) throw bad('selector 不能为空')
      const obs = active.get(ctx.taskId)!.obs
      let result = asRecord(await call(ctx, 'getApp', { selector }, 45000))
      if (result.running !== true) {
        current(ctx, obs)
        // The app is installed but stopped. Launch without activating.
        result = asRecord(await call(ctx, 'launchApp', { appHandle: result.appHandle }, 45000))
      }
      const appHandle = requireString(result, 'appHandle')
      const info = {
        appHandle,
        name: typeof result.name === 'string' ? result.name : selector,
        bundleId: typeof result.bundleId === 'string' ? result.bundleId : undefined,
        running: true as const,
        pid: typeof result.pid === 'number' ? result.pid : undefined,
      }
      obs.apps.set(appHandle, { name: info.name, bundleId: info.bundleId, pid: info.pid })
      ctx.audit('get_app', info.name)
      return ok(info)
    } catch (error) {
      return fail(error)
    }
  }
  register(getApp, getAppHandler)

  const activateAppHandler: ToolHandler = async (args, ctx) => {
    try {
      const appHandle = requireString(args, 'appHandle')
      const result = asRecord(await call(ctx, 'activate', { appHandle }))
      const name = active.get(ctx.taskId)!.obs.apps.get(appHandle)?.name ?? appHandle.slice(0, 8)
      ctx.audit('activate_app', name)
      return ok({ dispatched: result.dispatched === true, foregroundChanged: result.foregroundChanged ?? null })
    } catch (error) {
      return fail(error)
    }
  }
  register(activateApp, activateAppHandler)

  register(listWindows, async (args, ctx) => {
    try {
      const appHandle = requireString(args, 'appHandle')
      const result = await call(ctx, 'listWindows', { appHandle })
      active.get(ctx.taskId)!.obs.rememberWindows(result)
      return ok(cleanWindows(result))
    } catch (error) {
      return fail(error)
    }
  })

  register(getState, async (args, ctx) => {
    try {
      const appHandle = requireString(args, 'appHandle')
      const params: Record<string, unknown> = {
        appHandle,
        maxElements: optionalInt(args, 'maxElements', 1, 100000) ?? GET_STATE_MAX_ELEMENTS,
        maxDepth: optionalInt(args, 'maxDepth', 1, 512) ?? GET_STATE_MAX_DEPTH,
      }
      const windowId = optionalInt(args, 'windowId', 1, 4294967295)
      if (windowId !== undefined) params.windowId = windowId
      if (args.includeMenus === true) params.includeMenus = true
      if (args.details === true) params.details = true
      const result = asRecord(await call(ctx, 'getState', params, GET_STATE_TIMEOUT_MS))
      const obs = active.get(ctx.taskId)!.obs
      const snapshotId = requireString(result, 'snapshotId')
      const elements = new Map<string, { bounds: number[] | null; role: string; title: string | null }>()
      if (Array.isArray(result.elements)) {
        for (const raw of result.elements) {
          const row = asRecord(raw)
          if (row.elementId === undefined) continue
          const bounds = Array.isArray(row.bounds) && row.bounds.length === 4
            ? row.bounds.map((value) => Number(value))
            : null
          elements.set(String(row.elementId), {
            bounds,
            role: typeof row.role === 'string' ? row.role : '',
            title: typeof row.title === 'string' ? row.title : null,
          })
        }
      }
      const scopedWindowId = typeof result.windowId === 'number' ? result.windowId : null
      obs.rememberSnapshot({ snapshotId, appHandle, windowId: scopedWindowId, elements })
      obs.rememberWindows(result.windows)
      const out = {
        appHandle,
        snapshotId,
        windowId: scopedWindowId,
        focusedWindowId: result.focusedWindowId ?? null,
        truncated: result.truncated === true,
        tree: typeof result.tree === 'string' ? result.tree : '',
        windows: cleanWindows(result.windows),
      }
      ctx.audit('get_state', `${elements.size} 个可交互元素`)
      return ok(out)
    } catch (error) {
      return fail(error)
    }
  })

  const capture: ToolHandler = async (args, ctx) => {
    try {
      const appHandle = requireString(args, 'appHandle')
      const windowId = requireInt(args, 'windowId', 1, 4294967295)
      const obs = active.get(ctx.taskId)!.obs
      current(ctx, obs)
      const result = asRecord(await call(ctx, 'screenshot', { appHandle, windowId }, 6000))
      if (result.windowId !== windowId) throw new ComputerError('NATIVE_PROTOCOL', '截图不属于请求的窗口')
      if (typeof result.data !== 'string' || result.data.length === 0) throw new ComputerError('NATIVE_ERROR', '截图数据为空')
      const raw: Buffer = Buffer.from(result.data, 'base64')
      let image = deps.decode ? deps.decode(raw) : (await import('electron')).nativeImage.createFromBuffer(raw)
      if (image.isEmpty()) throw new ComputerError('NATIVE_ERROR', '截图解码失败')
      let size = image.getSize()
      let png: Buffer = raw
      if (size.width > SHOT_MAX_WIDTH) {
        image = image.resize({ width: SHOT_MAX_WIDTH })
        size = image.getSize()
        png = image.toPNG()
      }
      // dsh spills oversized tool results; shrink until the PNG fits comfortably.
      while (png.byteLength > SHOT_MAX_BYTES && size.width > 320) {
        image = image.resize({ width: Math.max(320, Math.floor(size.width * 0.8)) })
        size = image.getSize()
        png = image.toPNG()
      }
      const bounds = asRecord(result.bounds)
      const frameBounds = {
        x: Number(bounds.x) || 0,
        y: Number(bounds.y) || 0,
        width: Number(bounds.width) || size.width,
        height: Number(bounds.height) || size.height,
      }
      current(ctx, obs)
      obs.recordScreenshot(windowId, frameBounds, { width: size.width, height: size.height })
      const key = appHandle + ':' + windowId
      const thumb = image.resize({ width: 64, height: 64 }).toBitmap()
      const point = typeof args.localX === 'number' && typeof args.localY === 'number'
        ? { x: args.localX / frameBounds.width, y: args.localY / frameBounds.height } : undefined
      const screenChanged = compareFrames(obs.previews.get(key), thumb, point)
      if (obs.previews.size >= 12 && !obs.previews.has(key)) obs.previews.delete(obs.previews.keys().next().value!)
      obs.previews.set(key, thumb)
      const meta = {
        screenChanged,
        windowId,
        pixelWidth: size.width,
        pixelHeight: size.height,
        bounds: frameBounds,
        coordinateSpace: 'screenshot-pixels',
        note: '坐标请以回传像素 (pixelWidth × pixelHeight) 为准；relative:true 可用 0–999 千分比。',
      }
      ctx.audit('screenshot', `${size.width}×${size.height} 窗口 ${windowId}`)
      return {
        content: [
          text(JSON.stringify(meta)),
          // Node's base64 is canonical (no line folds), which dsh's image admission requires.
          { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        ],
      }
    } catch (error) {
      return fail(error)
    }
  }

  const unpack = (result: ToolResult) => {
    const first = result.content[0]
    if (first?.type !== 'text' || result.isError)
      throw new Error(first?.type === 'text' ? first.text : '未收到窗口信息')
    return asRecord(JSON.parse(first.text))
  }

  const list = async (ctx: ToolContext, appHandle: string) =>
    windowsOf(await call(ctx, 'listWindows', { appHandle }, 2000))

  function current(ctx: ToolContext, obs: TaskObservation) {
    if (active.get(ctx.taskId)?.obs !== obs || !service.isCurrent(ctx.taskId, obs))
      throw new ComputerError('NATIVE_CLOSED', '任务已结束')
  }

  async function observeWindow(
    ctx: ToolContext,
    appHandle: string,
    windowId: number,
    before?: AppWindow[],
    point?: { x: number; y: number },
    panels = true,
    waitForPanel = false,
  ): Promise<ToolResult> {
    const obs = active.get(ctx.taskId)!.obs
    const primary = await capture({ appHandle, windowId, localX: point?.x, localY: point?.y }, ctx)
    if (primary.isError) return primary
    obs.inputWindows.set(appHandle, windowId)
    if (!options.panels || !panels) return primary
    const meta = unpack(primary)
    meta.scope = 'window'
    try {
      current(ctx, obs)
      // Query *after* the main capture so asynchronous suggestions have time to appear.
      let windows = await list(ctx, appHandle)
      let candidates = panelCandidates(windows, windowId, before)
      if (!candidates.length && waitForPanel) {
        await delay(120)
        current(ctx, obs)
        windows = await list(ctx, appHandle)
        candidates = panelCandidates(windows, windowId, before)
      }
      if (before && !candidates.length) {
        const added = windows.filter(
          (w) => w.windowId !== windowId && !before.some((old) => old.windowId === w.windowId),
        )
        if (added.length) meta.newWindowIds = added.slice(0, 6).map((w) => w.windowId)
      }
      if (candidates.length === 1) {
        current(ctx, obs)
        const panelId = candidates[0].windowId
        const panel = await capture({ appHandle, windowId: panelId }, ctx)
        if (!panel.isError) {
          const second = unpack(panel)
          return {
            content: [
              text(
                JSON.stringify({
                  ...meta,
                  scope: 'window+panel',
                  panel: second,
                  screenChanged: meta.screenChanged !== false || second.screenChanged !== false,
                  note: '图1为主窗口，图2为同应用浮窗。操作浮窗请用 panel.windowId 和图2内的像素坐标。',
                }),
              ),
              ...primary.content.slice(1),
              ...panel.content.slice(1),
            ],
          }
        }
        meta.panelError = '浮窗已关闭或无法截取，先重新观察。'
      }
      if (candidates.length) meta.panelCandidates = candidates.slice(0, 6)
    } catch {
      meta.panelError = '未能检查浮窗。'
    }
    meta.note = '仅主窗口。未显示下拉层不代表搜索无结果。必要时检查窗口列表，勿盲按回车。'
    return { content: [text(JSON.stringify(meta)), ...primary.content.slice(1)] }
  }

  register(screenshot, (args, ctx) =>
    observeWindow(
      ctx,
      requireString(args, 'appHandle'),
      requireInt(args, 'windowId', 1, 4294967295),
      undefined,
      undefined,
      args.includePanels !== false,
    ),
  )

  async function focus(ctx: ToolContext, appHandle: string, windowId?: number) {
    return asRecord(
      await call(
        ctx,
        'getState',
        {
          appHandle,
          ...(windowId ? { windowId } : {}),
          maxElements: windowId ? GET_STATE_MAX_ELEMENTS : 1,
          maxDepth: windowId ? GET_STATE_MAX_DEPTH : 1,
        },
        windowId ? 4000 : 2000,
      ),
    )
  }

  // Once input has been sent, an observation failure must never turn into a retryable action failure.
  async function after(
    ctx: ToolContext,
    args: Record<string, unknown>,
    result: Record<string, unknown>,
    windowId?: number,
    before?: AppWindow[],
    point?: { x: number; y: number },
    waitMs = 90,
  ): Promise<ToolResult> {
    const status = { dispatched: result.dispatched === true }
    if (!status.dispatched || !options.observe || args.observeAfter === false) return ok(status)
    const appHandle = requireString(args, 'appHandle')
    const obs = active.get(ctx.taskId)!.obs
    try {
      await delay(waitMs)
      current(ctx, obs)
      let id = windowId
      // Clicking a suggestion can close its own window. Follow a verified focus
      // change in the same application; never guess a different app's window.
      if (id === undefined || before) {
        const state = await focus(ctx, appHandle).catch(() => undefined)
        if (state) {
          const windows = windowsOf(state.windows)
          const focused = windows.find((w) => w.windowId === state.focusedWindowId)
          const target = windows.find((w) => w.windowId === id)
          const isPanel =
            target &&
            panelCandidates(windows, target.windowId, before).some((w) => w.windowId === focused?.windowId)
          if (
            focused &&
            (!target ||
              (target.isOnScreen === false && focused.isOnScreen) ||
              (!isPanel && focused.isOnScreen && !before?.some((w) => w.windowId === focused.windowId)))
          ) {
            id = focused.windowId
          }
        }
      }
      if (id === undefined) throw bad('无焦点窗口')
      current(ctx, obs)
      const shot = await observeWindow(ctx, appHandle, id, before, point, true, waitMs >= 200)
      if (!shot.isError)
        return { content: [text(JSON.stringify({ ...status, ...unpack(shot) })), ...shot.content.slice(1)] }
    } catch {
      /* already dispatched */
    }
    return ok({ ...status, observationFailed: true, note: '动作已派发，仅重新观察，不要重放动作。' })
  }

  if (options.combine)
    register(
      {
        ...getApp,
        name: 'open_app',
        description:
          '首选。检查权限，按名称、Bundle ID 或路径打开并激活应用，返回 appHandle 和焦点窗口截图。窗口不明确时返回候选。',
      },
      async (args, ctx) => {
        const obs = active.get(ctx.taskId)!.obs
        const caps = unpack(await capabilitiesHandler({}, ctx))
        const perms = asRecord(caps.permissions)
        if (!perms.accessibility || !perms.screenRecording)
          throw new ComputerError('PERMISSION_DENIED', '需要辅助功能与屏幕录制权限')
        if (caps.sessionLocked) throw new ComputerError('SESSION_LOCKED', '屏幕已锁定')
        current(ctx, obs)
        const info = unpack(await getAppHandler(args, ctx))
        const appHandle = requireString(info, 'appHandle')
        current(ctx, obs)
        const activation = await activateAppHandler({ appHandle }, ctx)
        if (activation.isError || !unpack(activation).dispatched) return activation
        try {
          await delay(100)
          current(ctx, obs)
          const state = await focus(ctx, appHandle)
          const windows = windowsOf(state.windows)
          const id = windows.find((w) => w.windowId === state.focusedWindowId)?.windowId
          if (!id) return ok({ ...info, windows: cleanWindows(state.windows), note: '窗口未确定，请选择并截图。' })
          current(ctx, obs)
          const shot = await observeWindow(ctx, appHandle, id)
          return { content: [text(JSON.stringify({ ...info, ...unpack(shot) })), ...shot.content.slice(1)] }
        } catch {
          return ok({ ...info, observationFailed: true, note: '应用已打开。调用 list_windows 确认窗口后观察。' })
        }
      },
    )

  register(invoke, async (args, ctx) => {
    try {
      const appHandle = requireString(args, 'appHandle')
      const snapshotId = requireString(args, 'snapshotId')
      const elementId = String(args.elementId ?? '')
      if (!elementId) throw bad('缺少参数 elementId')
      const params: Record<string, unknown> = { appHandle, snapshotId, elementId }
      const windowId = optionalInt(args, 'windowId', 1, 4294967295)
      if (windowId !== undefined) params.windowId = windowId
      const result = asRecord(await call(ctx, 'invoke', params))
      const meta = snapshotElement(active.get(ctx.taskId)!.obs, snapshotId, elementId)
      ctx.audit('invoke', describeElement(meta) || elementId)
      return ok({ dispatched: result.dispatched === true })
    } catch (error) {
      return fail(error)
    }
  })

  register(performAction, async (args, ctx) => {
    try {
      const appHandle = requireString(args, 'appHandle')
      const snapshotId = requireString(args, 'snapshotId')
      const elementId = String(args.elementId ?? '')
      if (!elementId) throw bad('缺少参数 elementId')
      const action = requireString(args, 'action')
      const params: Record<string, unknown> = { appHandle, snapshotId, elementId, action }
      if (args.argument !== undefined) params.argument = args.argument
      const windowId = optionalInt(args, 'windowId', 1, 4294967295)
      if (windowId !== undefined) params.windowId = windowId
      const result = asRecord(await call(ctx, 'performAction', params))
      const meta = snapshotElement(active.get(ctx.taskId)!.obs, snapshotId, elementId)
      ctx.audit('perform_action', `${action}${meta ? ` · ${describeElement(meta)}` : ''}`)
      return ok({ dispatched: result.dispatched === true })
    } catch (error) {
      return fail(error)
    }
  })

  register(setValue, async (args, ctx) => {
    try {
      const appHandle = requireString(args, 'appHandle')
      const snapshotId = requireString(args, 'snapshotId')
      const elementId = String(args.elementId ?? '')
      if (!elementId) throw bad('缺少参数 elementId')
      if (args.value === undefined) throw bad('缺少参数 value')
      const params: Record<string, unknown> = { appHandle, snapshotId, elementId, value: args.value }
      const windowId = optionalInt(args, 'windowId', 1, 4294967295)
      if (windowId !== undefined) params.windowId = windowId
      const result = asRecord(await call(ctx, 'setValue', params))
      const meta = snapshotElement(active.get(ctx.taskId)!.obs, snapshotId, elementId)
      ctx.audit('set_value', describeElement(meta) || elementId)
      return ok({ dispatched: result.dispatched === true })
    } catch (error) {
      return fail(error)
    }
  })

  const clickHandler: ToolHandler = async (args, ctx) => {
    try {
      const appHandle = requireString(args, 'appHandle')
      const mouseButton = requireEnum(args, 'mouseButton', MOUSE_BUTTONS, 'left')
      const clickCount = optionalInt(args, 'clickCount', 1, 2) ?? 1
      if (mouseButton !== 'left' && clickCount > 1) throw bad('右键/中键只支持单击（clickCount=1）')
      const modifiers = optionalModifiers(args)
      const holdMs = optionalInt(args, 'holdMs', 0, MAX_CLICK_HOLD_MS)
      const elementIdRaw = args.elementId
      const hasElement = elementIdRaw !== undefined && elementIdRaw !== null && String(elementIdRaw) !== ''
      const hasCoords = args.x !== undefined || args.y !== undefined
      if (hasElement && hasCoords) throw bad('elementId 与 x/y 不能同时提供')
      const obs = active.get(ctx.taskId)!.obs
      const params: Record<string, unknown> = { appHandle, mouseButton, clickCount }
      if (modifiers !== undefined) params.modifiers = modifiers
      if (holdMs !== undefined) params.holdMs = holdMs
      let marker: { x: number; y: number } | null = null
      let summary = ''
      if (hasElement) {
        const snapshotId = requireString(args, 'snapshotId')
        const elementId = String(elementIdRaw)
        params.snapshotId = snapshotId
        params.elementId = elementId
        const windowId = optionalInt(args, 'windowId', 1, 4294967295)
        if (windowId !== undefined) params.windowId = windowId
        marker = markerTargetFromElement(obs, snapshotId, elementId)
        summary = describeElement(snapshotElement(obs, snapshotId, elementId)) || elementId
      } else {
        const windowId = requireInt(args, 'windowId', 1, 4294967295)
        const x = requireNumber(args, 'x')
        const y = requireNumber(args, 'y')
        const frame = frameFor(obs, windowId)
        const local = toLocalPoint(frame, { x, y, relative: args.relative === true })
        params.windowId = windowId
        params.x = local.x
        params.y = local.y
        const snapshotId = optionalString(args, 'snapshotId')
        if (snapshotId !== undefined) params.snapshotId = snapshotId
        marker = toGlobalPoint(frame, local)
        summary = `坐标 (${Math.round(marker.x)}, ${Math.round(marker.y)})`
      }
      const before = options.panels && options.observe && args.observeAfter !== false
        ? await list(ctx, appHandle).catch(() => undefined) : undefined
      current(ctx, obs)
      if (marker) overlay.mark({ kind: 'click', x: marker.x, y: marker.y, button: mouseButton, clickCount })
      const result = asRecord(await call(ctx, 'click', params))
      ctx.audit('click', summary)
      const id = typeof params.windowId === 'number' ? params.windowId
        : obs.snapshot(String(params.snapshotId))?.windowId ?? undefined
      if (result.dispatched && id) obs.inputWindows.set(appHandle, id)
      return after(ctx, args, result, id, before)
    } catch (error) {
      return fail(error)
    }
  }
  register(click, clickHandler)

  register(drag, async (args, ctx) => {
    try {
      const appHandle = requireString(args, 'appHandle')
      const windowId = requireInt(args, 'windowId', 1, 4294967295)
      const mouseButton = requireEnum(args, 'mouseButton', MOUSE_BUTTONS, 'left')
      const modifiers = optionalModifiers(args)
      const relative = args.relative === true
      const obs = active.get(ctx.taskId)!.obs
      const frame = frameFor(obs, windowId)
      const from = toLocalPoint(frame, { x: requireNumber(args, 'fromX'), y: requireNumber(args, 'fromY'), relative })
      const to = toLocalPoint(frame, { x: requireNumber(args, 'toX'), y: requireNumber(args, 'toY'), relative })
      const params: Record<string, unknown> = {
        appHandle,
        windowId,
        fromX: from.x,
        fromY: from.y,
        toX: to.x,
        toY: to.y,
        durationMs: DRAG_DURATION_MS,
        steps: DRAG_STEPS,
        mouseButton,
      }
      if (modifiers !== undefined) params.modifiers = modifiers
      const snapshotId = optionalString(args, 'snapshotId')
      if (snapshotId !== undefined) params.snapshotId = snapshotId
      const globalFrom = toGlobalPoint(frame, from)
      const globalTo = toGlobalPoint(frame, to)
      overlay.mark({ kind: 'drag', points: [globalFrom, globalTo] })
      const result = asRecord(await call(ctx, 'drag', params))
      ctx.audit('drag', `(${Math.round(globalFrom.x)}, ${Math.round(globalFrom.y)}) → (${Math.round(globalTo.x)}, ${Math.round(globalTo.y)})`)
      return after(ctx, args, result, windowId)
    } catch (error) {
      return fail(error)
    }
  })

  register(scroll, async (args, ctx) => {
    try {
      const appHandle = requireString(args, 'appHandle')
      const windowId = requireInt(args, 'windowId', 1, 4294967295)
      const dx = requireInt(args, 'deltaLinesX', -10, 10)
      const dy = requireInt(args, 'deltaLinesY', -10, 10)
      if (dx === 0 && dy === 0) throw bad('deltaLinesX 与 deltaLinesY 不能同时为 0')
      const obs = active.get(ctx.taskId)!.obs
      const frame = frameFor(obs, windowId)
      const local = toLocalPoint(frame, { x: requireNumber(args, 'x'), y: requireNumber(args, 'y'), relative: args.relative === true })
      const params: Record<string, unknown> = {
        appHandle,
        windowId,
        x: local.x,
        y: local.y,
        deltaLinesX: dx,
        deltaLinesY: dy,
      }
      const snapshotId = optionalString(args, 'snapshotId')
      if (snapshotId !== undefined) params.snapshotId = snapshotId
      const global = toGlobalPoint(frame, local)
      const direction = dy > 0 ? 'up' : dy < 0 ? 'down' : dx > 0 ? 'left' : 'right'
      overlay.mark({ kind: 'scroll', x: global.x, y: global.y, direction })
      const result = asRecord(await call(ctx, 'scroll', params))
      ctx.audit('scroll', `${direction} ${dx !== 0 ? `x${dx}` : ''}${dy !== 0 ? `y${dy}` : ''}`.trim())
      return after(ctx, args, result, windowId, undefined, local)
    } catch (error) {
      return fail(error)
    }
  })

  async function keyboard(
    ctx: ToolContext,
    args: Record<string, unknown>,
    method: 'typeText' | 'pressKey' | 'paste',
    params: Record<string, unknown>,
    audit: string,
    summary: string,
    timeout: number,
  ) {
    const appHandle = requireString(args, 'appHandle')
    const obs = active.get(ctx.taskId)!.obs
    const expected = optionalInt(args, 'windowId', 1, 4294967295) ?? obs.inputWindows.get(appHandle)
    const state = await focus(ctx, appHandle)
    const id = checkWindowFocus(state, expected)
    current(ctx, obs)
    // Native keyboard operations follow application focus and reject a windowId.
    const result = asRecord(await call(ctx, method, { appHandle, ...params }, timeout))
    ctx.audit(audit, summary)
    return after(ctx, args, result, id, windowsOf(state.windows), undefined, method === 'pressKey' ? 110 : 220)
  }

  register(typeText, async (args, ctx) => {
    const value = requireString(args, 'text')
    return keyboard(ctx, args, 'typeText', { text: value }, 'type_text', value.length + ' 字', 30000)
  })

  register(pressKey, async (args, ctx) => {
    const key = requireString(args, 'key')
    const modifiers = optionalModifiers(args)
    return keyboard(
      ctx,
      args,
      'pressKey',
      { key, modifiers },
      'press_key',
      [...(modifiers ?? []), key].join('+'),
      10000,
    )
  })

  register(pasteText, async (args, ctx) => {
    const value = requireString(args, 'text')
    return keyboard(
      ctx,
      args,
      'paste',
      {
        text: value,
        format: requireEnum(args, 'format', ['text', 'html'] as const, 'text'),
        maxClipboardBytes: PASTE_MAX_CLIPBOARD_BYTES,
        pasteReadTimeoutMs: PASTE_READ_TIMEOUT_MS,
        maxElements: GET_STATE_MAX_ELEMENTS,
        maxDepth: GET_STATE_MAX_DEPTH,
      },
      'paste_text',
      value.length + ' 字',
      24000,
    )
  })

  if (options.combine)
    register(
      {
        name: 'click_and_type',
        description:
          '点击最近截图中明确的普通输入框，验证可编辑控件焦点，输入单行文本并观察。无法验证时仅点击，不输入。不用于密码或发送。',
        inputSchema: {
          type: 'object',
          properties: {
            appHandle: { type: 'string' },
            windowId: { type: 'integer' },
            x: { type: 'number' },
            y: { type: 'number' },
            text: { type: 'string' },
          },
          required: ['appHandle', 'windowId', 'x', 'y', 'text'],
        },
      },
      async (args, ctx) => {
        const appHandle = requireString(args, 'appHandle')
        const windowId = requireInt(args, 'windowId', 1, 4294967295)
        const value = requireString(args, 'text')
        if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) throw bad('仅允许普通单行文字')
        const obs = active.get(ctx.taskId)!.obs
        const frame = frameFor(obs, windowId)
        const x = requireNumber(args, 'x')
        const y = requireNumber(args, 'y')
        const point = toGlobalPoint(frame, toLocalPoint(frame, { x, y }))
        const clicked = await clickHandler({ appHandle, windowId, x, y, observeAfter: false }, ctx)
        if (clicked.isError || !unpack(clicked).dispatched) return clicked
        let state: Record<string, unknown>
        try {
          await delay(70)
          current(ctx, obs)
          state = await focus(ctx, appHandle, windowId)
          current(ctx, obs)
          if (!focusedInput(state, windowId, point)) throw bad('输入框焦点不明确')
        } catch {
          if (!service.isCurrent(ctx.taskId, obs)) return ok({ dispatched: true, typed: false })
          const shot = await after(ctx, args, { dispatched: true }, windowId)
          return {
            content: [
              text(
                JSON.stringify({
                  ...unpack(shot),
                  typed: false,
                  note: '已点击，无法验证输入框。先核对焦点，再单独输入。',
                }),
              ),
              ...shot.content.slice(1),
            ],
          }
        }
        try {
          const result = asRecord(await call(ctx, 'typeText', { appHandle, text: value }, 16000))
          ctx.audit('type_text', value.length + ' 字')
          const shot = await after(ctx, args, result, windowId, windowsOf(state.windows), undefined, 220)
          return {
            content: [
              text(JSON.stringify({ ...unpack(shot), typed: result.dispatched === true })),
              ...shot.content.slice(1),
            ],
          }
        } catch {
          return ok({ dispatched: true, typed: null, note: '点击已执行，输入结果未知。先核对内容，不要重放。' })
        }
      },
    )
}
