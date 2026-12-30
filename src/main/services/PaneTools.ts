/**
 * The agent-facing browser tools.
 *
 * Read-only for now: open a page and read it back. Everything here runs behind
 * `PaneRegistry.assertAgentPane`, so a tool can only ever touch a pane its own
 * task created.
 */
import type { BrowserWindow } from 'electron'
import * as browser from './EmbeddedBrowser.ts'
import type { PaneRegistry } from './PaneRegistry.ts'
import type { PaneBridge, ToolDefinition, ToolResult } from './PaneBridge.ts'
import { MAX_WAIT_SECONDS, type HandoffState, type HumanHandoff } from './HumanHandoff.ts'
import {
  SCROLL_DETECT_FRAGMENT,
  buildScrollActionScript,
  buildScrollStateScript,
  formatScrollLine,
  normalizeScrollAmount,
  normalizeScrollDirection,
  normalizeScrollWaitMs,
} from './PaneScroll.ts'

/** DOM snapshot injected into the page; no DOM library, no network. */
const SNAPSHOT_SCRIPT = `(() => {
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'
  }
  const selectorOf = (el) => {
    if (el.id) return '#' + CSS.escape(el.id)
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-test')
    if (testId) return '[data-testid="' + CSS.escape(testId) + '"]'
    const parts = []
    let node = el
    while (node && node.nodeType === 1 && parts.length < 6) {
      const tag = node.tagName.toLowerCase()
      if (node.id) { parts.unshift('#' + CSS.escape(node.id)); break }
      const parent = node.parentElement
      if (!parent) { parts.unshift(tag); break }
      const sibs = [...parent.children].filter((c) => c.tagName === node.tagName)
      parts.unshift(sibs.length > 1 ? tag + ':nth-of-type(' + (sibs.indexOf(node) + 1) + ')' : tag)
      node = parent
    }
    return parts.join(' > ')
  }
  ${SCROLL_DETECT_FRAGMENT}
  const candidates = [...document.querySelectorAll(
    'a[href], button, input, select, textarea, [role=button], [role=link], [onclick]'
  )].filter(visible).slice(0, 150)
  return {
    url: location.href,
    title: document.title,
    text: (document.body ? document.body.innerText : '').slice(0, 20000),
    scroll: scrollInfoOf(pickScroller()),
    elements: candidates.map((el, index) => ({
      index,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || undefined,
      text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 120),
      selector: selectorOf(el),
    })),
  }
})()`

/** Above this a PNG is re-encoded smaller; dsh spills results past ~12.5k tokens. */
const MAX_SHOT_BYTES = 1.5 * 1024 * 1024

export interface PaneToolsDeps {
  registry: PaneRegistry
  getWindow: () => BrowserWindow | null
  /** Tells the renderer to open a tab for a pane the agent just created. */
  notifyPane: (payload: { tabId: string; taskId: string; url: string; title: string }) => void
  /** Tells the renderer to focus an existing tab (handoff brings it forward). */
  focusPane: (payload: { tabId: string; taskId: string }) => void
  handoff: HumanHandoff
  /** Asks the renderer to show the handoff banner. */
  notifyHandoff: (state: HandoffState) => void
}

function text(value: string): ToolResult['content'][number] {
  return { type: 'text', text: value }
}

function httpUrlOnly(raw: unknown): string {
  const url = String(raw ?? '')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`无效 URL: ${url}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('只允许 http/https URL')
  }
  return parsed.toString()
}

export function registerPaneTools(bridge: PaneBridge, deps: PaneToolsDeps): void {
  const open: ToolDefinition = {
    name: 'pane_browser_open',
    description:
      '在右侧面板打开一个网页，供你真实操作页面（登录、填表、上传、点击翻页等），用户能实时看到同一页面。' +
      '只读取网页内容、查资料、看搜索结果时请用网页抓取工具（web_fetch，或工具列表里确有 web_search 时用它），不要调用本工具。返回 tabId、最终 URL 与标题。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '绝对 http(s) URL' } },
      required: ['url'],
    },
  }

  const snapshot: ToolDefinition = {
    name: 'pane_browser_snapshot',
    description:
      '读取当前页面：可读文本（当前渲染区）+ 滚动进度 + 可点击元素列表（带 selector），并附一张截图。' +
      '虚拟滚动页面（如飞书文档）只渲染视口附近的区块，文本只代表当前渲染区；' +
      'atBottom=true 且再滚 top 不变才可判定到底，不要靠页脚文字判断。截图不可用时自动降级为仅文本，不报错。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        includeScreenshot: { type: 'boolean', description: '默认 true；纯文本模型可设 false 省 token' },
      },
      required: ['tabId'],
    },
  }

  bridge.register(open, async (args, ctx) => {
    const url = httpUrlOnly(args.url)
    const win = deps.getWindow()
    if (!win) throw new Error('窗口未就绪')
    const tabId = deps.registry.createAgentPane(ctx.taskId)
    const finalUrl = await browser.openBrowser(win, tabId, url)
    const state = browser.paneState(tabId)
    deps.notifyPane({ tabId, taskId: ctx.taskId, url: finalUrl, title: state?.title ?? '' })
    ctx.audit('pane_browser_open', finalUrl)
    return {
      content: [
        text(
          JSON.stringify(
            { tabId, url: finalUrl, title: state?.title ?? '' },
            null,
            2,
          ),
        ),
      ],
    }
  })

  bridge.register(snapshot, async (args, ctx) => {
    const tabId = String(args.tabId ?? '')
    deps.registry.assertAgentPane(tabId, ctx.taskId)

    const dom = (await browser.runInPane(tabId, SNAPSHOT_SCRIPT)) as {
      url?: string
      title?: string
      text?: string
      scroll?: unknown
      elements?: unknown[]
    } | null
    if (!dom) throw new Error('无法读取页面内容')

    const scrollLine = formatScrollLine(dom.scroll)
    const header = `URL: ${dom.url ?? ''}\n标题: ${dom.title ?? ''}\n${scrollLine ? `${scrollLine}\n` : ''}\n`
    const body = `${header}${dom.text ?? ''}\n\n可交互元素:\n${JSON.stringify(dom.elements ?? [], null, 2)}`
    const content: ToolResult['content'] = [text(body)]
    ctx.audit('pane_browser_snapshot', dom.url ?? tabId)

    if (args.includeScreenshot === false) return { content }

    try {
      if (!browser.hasBounds(tabId)) {
        content.push(text('[截图不可用：标签页当前不可见]'))
        return { content }
      }
      const png = await browser.capturePane(tabId)
      if (png.byteLength > MAX_SHOT_BYTES) {
        // dsh spills results past ~12.5k tokens, so an oversized shot is
        // reported rather than sent; the DOM text above stays usable.
        content.push(
          text(`[截图过大已省略：${Math.round(png.byteLength / 1024)}KB，请用 includeScreenshot:false 或缩小面板]`),
        )
        return { content }
      }
      content.push({
        type: 'image',
        // Node's base64 has no line breaks; dsh rejects folded base64.
        data: png.toString('base64'),
        mimeType: 'image/png',
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      content.push(text(`[截图不可用：${reason}]`))
    }
    return { content }
  })

  // --- Phase 3: actions -------------------------------------------------

  /**
   * Every action tool passes this gate: the pane must belong to the task, and
   * the task must not be parked on a human. Refusals are results, not throws,
   * so the model reads the reason instead of seeing a transport error.
   */
  const gate = (tabId: string, taskId: string): ToolResult | null => {
    try {
      deps.registry.assertAgentPane(tabId, taskId)
    } catch (error) {
      return { content: [text(error instanceof Error ? error.message : String(error))], isError: true }
    }
    if (deps.handoff.isWaiting(taskId)) {
      return {
        content: [
          text('当前正在等待用户操作，请只调用 pane_browser_wait_human 直到用户完成。'),
        ],
        isError: true,
      }
    }
    return null
  }

  /** Password fields are off limits: the tool layer refuses, not the prompt. */
  const isPasswordField = async (tabId: string, selector: string): Promise<boolean> =>
    (await browser.runInPane(
      tabId,
      `(() => { const el = document.querySelector(${JSON.stringify(selector)});
         return !!el && el.tagName === 'INPUT' && el.type === 'password' })()`,
    )) === true

  const click: ToolDefinition = {
    name: 'pane_browser_click',
    description: '点击页面上的一个元素（用 selector）。目标是密码框时会被拒绝，请改用 request_human。',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string' }, selector: { type: 'string' } },
      required: ['tabId', 'selector'],
    },
  }

  bridge.register(click, async (args, ctx) => {
    const tabId = String(args.tabId ?? '')
    const selector = String(args.selector ?? '')
    const refused = gate(tabId, ctx.taskId)
    if (refused) return refused
    if (await isPasswordField(tabId, selector)) {
      return {
        content: [text('拒绝执行：目标是密码输入框。请调用 pane_browser_request_human 让用户自己输入。')],
        isError: true,
      }
    }
    const clicked = await browser.runInPane(
      tabId,
      `(() => { const el = document.querySelector(${JSON.stringify(selector)});
         if (!el) return false; el.scrollIntoView({block:'center'});
         el.click();
         // A DOM click does not move keyboard focus; focus the target so a
         // following pane_browser_key / typing reaches it.
         if (typeof el.focus === 'function') { try { el.focus({ preventScroll: true }) } catch {} }
         return true })()`,
    )
    if (clicked !== true) {
      return { content: [text(`未找到元素: ${selector}`)], isError: true }
    }
    const state = browser.paneState(tabId)
    ctx.audit('pane_browser_click', selector)
    return { content: [text(JSON.stringify({ ok: true, url: state?.url ?? '', title: state?.title ?? '' }))] }
  })

  const type: ToolDefinition = {
    name: 'pane_browser_type',
    description:
      '向输入框填入文本。禁止向密码框输入——遇到密码框请改用 pane_browser_request_human。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        selector: { type: 'string' },
        text: { type: 'string' },
        submit: { type: 'boolean', description: '填完是否回车提交' },
      },
      required: ['tabId', 'selector', 'text'],
    },
  }

  bridge.register(type, async (args, ctx) => {
    const tabId = String(args.tabId ?? '')
    const selector = String(args.selector ?? '')
    const value = String(args.text ?? '')
    const refused = gate(tabId, ctx.taskId)
    if (refused) return refused
    if (await isPasswordField(tabId, selector)) {
      return {
        content: [text('拒绝执行：目标是密码输入框。请调用 pane_browser_request_human 让用户自己输入。')],
        isError: true,
      }
    }
    const filled = await browser.runInPane(
      tabId,
      `(() => { const el = document.querySelector(${JSON.stringify(selector)});
         if (!el) return false;
         // React keeps its own value; the native setter is what fires onChange.
         const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
         const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
         setter.call(el, ${JSON.stringify(value)});
         el.dispatchEvent(new Event('input', { bubbles: true }));
         el.dispatchEvent(new Event('change', { bubbles: true }));
         ${args.submit === true ? "el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));" : ''}
         return true })()`,
    )
    if (filled !== true) {
      return { content: [text(`未找到元素: ${selector}`)], isError: true }
    }
    ctx.audit('pane_browser_type', selector)
    return { content: [text(JSON.stringify({ ok: true }))] }
  })

  const key: ToolDefinition = {
    name: 'pane_browser_key',
    description: '向页面发送一个键盘按键（如 Enter、Escape、Tab、ArrowDown）。',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string' }, key: { type: 'string' } },
      required: ['tabId', 'key'],
    },
  }

  bridge.register(key, async (args, ctx) => {
    const tabId = String(args.tabId ?? '')
    const keyName = String(args.key ?? '')
    const refused = gate(tabId, ctx.taskId)
    if (refused) return refused
    await browser.sendKey(tabId, keyName)
    ctx.audit('pane_browser_key', keyName)
    return { content: [text(JSON.stringify({ ok: true }))] }
  })

  const scroll: ToolDefinition = {
    name: 'pane_browser_scroll',
    description:
      '滚动页面或指定滚动容器，并返回滚动进度（top/viewport/content/atTop/atBottom）。' +
      '虚拟滚动页面（如飞书文档、Feed）必须用它逐屏滚动：direction 默认 down，' +
      'amount 为像素（默认视口高度的 80%），direction=top/bottom 直达顶/底；' +
      '可选 selector 指定滚动容器，默认自动探测页面主滚动容器。' +
      '每次滚动后会等待 waitMs（默认 300ms）让懒加载内容渲染，返回的 content 变大说明有新内容加载。' +
      '滚动后如需读取新内容，再调用 pane_browser_snapshot。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        direction: {
          type: 'string',
          enum: ['down', 'up', 'top', 'bottom'],
          description: '滚动方向，默认 down',
        },
        amount: { type: 'number', description: '滚动像素，默认视口高度的 80%' },
        selector: { type: 'string', description: '可选：滚动容器的 CSS selector，默认自动探测' },
        waitMs: { type: 'number', description: '滚动后等待懒加载渲染的毫秒数，默认 300，上限 2000' },
      },
      required: ['tabId'],
    },
  }

  bridge.register(scroll, async (args, ctx) => {
    const tabId = String(args.tabId ?? '')
    const refused = gate(tabId, ctx.taskId)
    if (refused) return refused
    const direction = normalizeScrollDirection(args.direction)
    const amount = normalizeScrollAmount(args.amount)
    const waitMs = normalizeScrollWaitMs(args.waitMs)
    const selector = typeof args.selector === 'string' ? args.selector.trim() : ''

    const acted = (await browser.runInPane(tabId, buildScrollActionScript(selector, direction, amount))) as {
      ok?: boolean
      error?: string
      before?: number
      top?: number
      viewport?: number
      content?: number
    } | null
    if (!acted || acted.ok !== true) {
      return { content: [text(acted?.error ?? '滚动失败')], isError: true }
    }

    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    const settled = (await browser.runInPane(tabId, buildScrollStateScript(selector))) as Record<string, unknown> | null
    const afterTop = typeof settled?.top === 'number' ? settled.top : acted.top ?? 0
    const afterContent = typeof settled?.content === 'number' ? settled.content : acted.content ?? 0
    const before = acted.before ?? 0
    const result = {
      ok: true,
      direction,
      moved: afterTop !== before,
      grew: afterContent > (acted.content ?? 0),
      before,
      ...(settled ?? {}),
    }
    ctx.audit('pane_browser_scroll', `${direction}${selector ? ` ${selector}` : ''}`)
    return { content: [text(JSON.stringify(result, null, 2))] }
  })

  const navigate: ToolDefinition = {
    name: 'pane_browser_navigate',
    description: '让当前标签页跳转到新 URL（不新建标签）。',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string' }, url: { type: 'string' } },
      required: ['tabId', 'url'],
    },
  }

  bridge.register(navigate, async (args, ctx) => {
    const tabId = String(args.tabId ?? '')
    const refused = gate(tabId, ctx.taskId)
    if (refused) return refused
    const url = httpUrlOnly(args.url)
    const win = deps.getWindow()
    if (!win) throw new Error('窗口未就绪')
    const finalUrl = await browser.openBrowser(win, tabId, url)
    ctx.audit('pane_browser_navigate', finalUrl)
    return { content: [text(JSON.stringify({ ok: true, url: finalUrl }))] }
  })

  // --- Phase 3: handoff ------------------------------------------------

  const requestHuman: ToolDefinition = {
    name: 'pane_browser_request_human',
    description:
      '请用户亲自操作浏览器（登录、扫码、过人机验证、确认付款）。立即返回 waitToken；之后只调用 pane_browser_wait_human 等待，不要做别的操作。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        reason: { type: 'string', description: '给用户看的原因' },
      },
      required: ['tabId', 'reason'],
    },
  }

  bridge.register(requestHuman, async (args, ctx) => {
    const tabId = String(args.tabId ?? '')
    const reason = String(args.reason ?? '需要你操作')
    try {
      deps.registry.assertAgentPane(tabId, ctx.taskId)
    } catch (error) {
      return { content: [text(error instanceof Error ? error.message : String(error))], isError: true }
    }
    const waitToken = deps.handoff.request(ctx.taskId, tabId, reason)
    browser.focusPane(tabId)
    deps.focusPane({ tabId, taskId: ctx.taskId })
    const state = deps.handoff.list(ctx.taskId).find((h) => h.waitToken === waitToken)
    if (state) deps.notifyHandoff(state)
    ctx.audit('pane_browser_request_human', reason)
    return {
      content: [
        text(
          `已请求用户操作：${reason}\n请调用 pane_browser_wait_human 等待（waitToken=${waitToken}）。` +
            '等待期间不要调用其它浏览器工具。',
        ),
      ],
    }
  })

  const waitHuman: ToolDefinition = {
    name: 'pane_browser_wait_human',
    description:
      '等待用户完成操作。每次最多阻塞 50 秒；返回 still_waiting 时继续调用，直到 resumed 或 timeout。',
    inputSchema: {
      type: 'object',
      properties: {
        waitToken: { type: 'string' },
        maxSeconds: { type: 'number', description: '默认 50，上限 50' },
      },
      required: ['waitToken'],
    },
  }

  bridge.register(waitHuman, async (args) => {
    const waitToken = String(args.waitToken ?? '')
    const requested = Number(args.maxSeconds ?? MAX_WAIT_SECONDS)
    // Clamp rather than reject: an over-eager value must not fail the call.
    const seconds = Number.isFinite(requested) ? requested : MAX_WAIT_SECONDS
    const result = await deps.handoff.wait(waitToken, seconds, (tabId) => browser.paneState(tabId))
    const tail =
      result.status === 'resumed'
        ? `\n用户已完成。当前 URL: ${result.url ?? ''}，标题: ${result.title ?? ''}。请继续。`
        : result.status === 'timeout'
          ? '\n用户未响应，交接已超时。请停下并向用户汇报卡在哪里，不要重试或绕过。'
          : result.status === 'cancelled'
            ? '\n任务已取消。'
            : '\n仍在等待，请继续调用本工具。'
    return { content: [text(JSON.stringify({ ...result }, null, 2) + tail)] }
  })
}
