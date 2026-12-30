/**
 * Scroll support for the panel browser tools.
 *
 * Virtualized documents (e.g. Feishu docs) only mount blocks near the
 * viewport, so a single innerText snapshot can never represent the whole
 * page. These scripts give the agent a real scroll step plus measurable
 * progress (scrollTop / viewport / content and atBottom) instead of letting
 * it guess "end of document" from footer text.
 */

export type ScrollDirection = 'down' | 'up' | 'top' | 'bottom'

export interface ScrollInfo {
  container?: string
  top: number
  viewport: number
  content: number
  scrollable?: boolean
  atTop: boolean
  atBottom: boolean
}

export function normalizeScrollDirection(value: unknown): ScrollDirection {
  const raw = String(value ?? '').trim().toLowerCase()
  if (raw === 'up' || raw === 'top' || raw === 'bottom') return raw
  return 'down'
}

/** Positive pixel amount, or null when the caller wants the default screen step. */
export function normalizeScrollAmount(value: unknown): number | null {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.min(20000, Math.max(1, Math.round(n)))
}

export function normalizeScrollWaitMs(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 300
  return Math.min(2000, Math.max(0, Math.round(n)))
}

/** One-line scroll state for the snapshot header; empty when the shape is off. */
export function formatScrollLine(value: unknown): string {
  if (!value || typeof value !== 'object') return ''
  const v = value as Partial<ScrollInfo>
  if (typeof v.top !== 'number' || typeof v.viewport !== 'number' || typeof v.content !== 'number') {
    return ''
  }
  const container = typeof v.container === 'string' && v.container ? v.container : '?'
  return `滚动: top=${v.top}px 视口=${v.viewport}px 内容=${v.content}px atTop=${v.atTop === true} atBottom=${v.atBottom === true} 容器=${container}`
}

const SELECTOR_OF_JS = `
  const selectorOf = (el) => {
    if (!el || el.nodeType !== 1) return ''
    if (el === document.documentElement) return 'html'
    if (el === document.body) return 'body'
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
`

/**
 * Scroll-container detection fragment. Assumes `selectorOf(el)` exists in the
 * enclosing script scope; exposes `pickScroller()` and `scrollInfoOf(el)`.
 */
export const SCROLL_DETECT_FRAGMENT = `
  const isScrollable = (el) => {
    if (!el || el.nodeType !== 1) return false
    if (el.scrollHeight <= el.clientHeight + 2) return false
    const s = getComputedStyle(el)
    if (s.display === 'none' || s.visibility === 'hidden') return false
    const oy = s.overflowY
    return oy === 'auto' || oy === 'scroll' || oy === 'overlay'
  }
  const pickScroller = () => {
    const doc = document.scrollingElement || document.documentElement
    let best = null
    let bestScore = 0
    const consider = (el, areaRatio) => {
      if (!isScrollable(el)) return
      const span = el.scrollHeight - el.clientHeight
      const score = span * (0.25 + areaRatio)
      if (score > bestScore) { best = el; bestScore = score }
    }
    if (doc && doc.scrollHeight > doc.clientHeight + 2) consider(doc, 1)
    for (const el of document.querySelectorAll('body *')) {
      if (!isScrollable(el)) continue
      const r = el.getBoundingClientRect()
      if (r.width < 80 || r.height < 80) continue
      consider(el, Math.min(1, (r.width * r.height) / Math.max(1, innerWidth * innerHeight)))
    }
    return best || doc
  }
  const scrollInfoOf = (el) => {
    if (!el) return null
    const top = Math.max(0, Number(el.scrollTop) || 0)
    const viewport = Math.max(0, Number(el.clientHeight) || 0)
    const content = Math.max(0, Number(el.scrollHeight) || 0)
    return {
      container: selectorOf(el),
      top: Math.round(top),
      viewport: Math.round(viewport),
      content: Math.round(content),
      scrollable: content > viewport + 2,
      atTop: top <= 1,
      atBottom: top + viewport >= content - 2,
    }
  }
`

export function buildScrollStateScript(selector?: string): string {
  return `(() => {
    ${SELECTOR_OF_JS}
    ${SCROLL_DETECT_FRAGMENT}
    const sel = ${JSON.stringify(selector ?? '')}
    const el = sel ? document.querySelector(sel) : pickScroller()
    return scrollInfoOf(el)
  })()`
}

/**
 * Scroll one container (or the auto-picked scroller) and return the immediate
 * position. Main waits for lazy content, then calls buildScrollStateScript for
 * the settled numbers.
 */
export function buildScrollActionScript(
  selector: string,
  direction: ScrollDirection,
  amount: number | null,
): string {
  const step = amount === null ? 'Math.max(1, Math.round(viewport * 0.8))' : String(amount)
  return `(() => {
    ${SELECTOR_OF_JS}
    ${SCROLL_DETECT_FRAGMENT}
    const sel = ${JSON.stringify(selector)}
    const el = sel ? document.querySelector(sel) : pickScroller()
    if (!el) return { ok: false, error: ${JSON.stringify(selector ? `未找到滚动容器: ${selector}` : '未找到滚动容器')} }
    const before = Math.max(0, Number(el.scrollTop) || 0)
    const viewport = el.clientHeight || innerHeight || 0
    const step = ${step}
    const dir = ${JSON.stringify(direction)}
    let target = before
    if (dir === 'top') target = 0
    else if (dir === 'bottom') target = el.scrollHeight
    else if (dir === 'up') target = Math.max(0, before - step)
    else target = before + step
    try {
      el.scrollTo({ top: target, left: Math.max(0, Number(el.scrollLeft) || 0), behavior: 'instant' })
    } catch (error) {
      el.scrollTop = target
    }
    return {
      ok: true,
      before: Math.round(before),
      top: Math.round(Number(el.scrollTop) || 0),
      viewport: Math.round(viewport),
      content: Math.round(el.scrollHeight || 0),
    }
  })()`
}
