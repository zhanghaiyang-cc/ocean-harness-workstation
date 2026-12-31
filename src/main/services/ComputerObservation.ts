import { ComputerError, type ScreenBounds } from './ComputerService.ts'

export interface AppWindow {
  windowId: number
  bounds: ScreenBounds
  cacheOnly?: boolean
  isOnScreen?: boolean
  onCurrentSpace?: boolean | null
}

export function windowsOf(raw: unknown): AppWindow[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (w) =>
      w &&
      Number.isInteger(w.windowId) &&
      w.windowId > 0 &&
      w.bounds &&
      [w.bounds.x, w.bounds.y, w.bounds.width, w.bounds.height].every(Number.isFinite) &&
      w.bounds.width > 0 &&
      w.bounds.height > 0,
  )
}

function overlaps(a: ScreenBounds, b: ScreenBounds) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return width > 0 && height > 0 && width * height >= b.width * b.height * 0.2
}

// macOS lists frontmost windows first. A popup can already exist before typing,
// or be reported offscreen for one sample. Never capture the whole display.
// Unknown / competing candidates stay metadata until explicitly selected.
export function panelCandidates(windows: AppWindow[], target: number, before?: AppWindow[]) {
  const index = windows.findIndex((w) => w.windowId === target)
  const main = windows[index]?.bounds
  if (!main) return []
  return windows.filter((w, i) => {
    if (w.windowId === target || w.cacheOnly || w.onCurrentSpace === false) return false
    const b = w.bounds
    if (b.width < 48 || b.height < 36 || b.width * b.height >= main.width * main.height || !overlaps(main, b))
      return false
    const old = before?.find((v) => v.windowId === w.windowId)
    const appeared = before && (!old || (w.isOnScreen && !old.isOnScreen))
    return appeared || (i < index && w.isOnScreen)
  })
}

export function focusedInput(state: Record<string, unknown>, windowId: number, point: { x: number; y: number }) {
  if (
    state.focusedWindowId !== windowId ||
    state.windowId !== windowId ||
    !Array.isArray(state.elements) ||
    typeof state.tree !== 'string'
  )
    return false
  const tree = state.tree
  const fields = state.elements.filter((el) => {
    if (
      !el ||
      !['AXTextField', 'AXTextArea', 'AXComboBox'].includes(el.role) ||
      el.enabled === false ||
      el.valueWritable === false ||
      !Array.isArray(el.bounds)
    )
      return false
    const [x, y, width, height] = el.bounds
    if (
      ![x, y, width, height].every(Number.isFinite) ||
      !(point.x >= x && point.x < x + width && point.y >= y && point.y < y + height)
    )
      return false
    // Only trust the AX formatter's flag before quoted app-controlled content.
    const prefix = '- [' + el.elementId + '] ' + el.role
    return tree.split('\n').some((line) => {
      const value = line.trimStart()
      return (
        value.startsWith(prefix + ' ') &&
        /^(?: subrole=AX(?!Secure)\w+)? focused(?: |$)/.test(value.slice(prefix.length))
      )
    })
  })
  return fields.length === 1
}

export function checkWindowFocus(state: Record<string, unknown>, expected?: number): number {
  const id = state.focusedWindowId
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || (expected !== undefined && expected !== id)) {
    throw new ComputerError('FOREGROUND_REQUIRED', '未确认目标窗口焦点，未输入。')
  }
  return id
}

// Compare downsampled pixels, ignoring small changes such as blinking carets.
// This is a progress hint, never proof that a side effect succeeded.
export function compareFrames(previous: Buffer | undefined, current: Buffer, point?: { x: number; y: number }) {
  if (!previous || current.length !== 64 * 64 * 4 || current.length !== previous.length) return undefined
  let changed = 0
  let pixels = 0
  for (let i = 0; i < current.length; i += 4) {
    if (
      point &&
      (Math.abs(((i / 4) % 64) - point.x * 64) > 15 || Math.abs(Math.floor(i / 256) - point.y * 64) > 15)
    )
      continue
    pixels++
    if (
      Math.abs(current[i] - previous[i]) +
        Math.abs(current[i + 1] - previous[i + 1]) +
        Math.abs(current[i + 2] - previous[i + 2]) >
      45
    )
      changed++
  }
  return pixels ? changed / pixels > 0.01 : undefined
}
