/**
 * Native browser views for the right-hand panel's tabs (images 1–2).
 *
 * One WebContentsView per browser tab, layered over the window. The renderer
 * reports each tab's DOM rectangle; the view is shown only for the active,
 * non-empty tab, so views never stack over the chat column.
 */
import { WebContentsView, type BrowserWindow, type WebContents } from 'electron'
import {
  buildDeviceMetrics,
  findDevicePreset,
  resolveUserAgent,
  type DeviceConfig,
} from '../../shared/devicePresets.ts'

type BrowserEvent = { id?: string; url?: string; title?: string; openUrl?: string; deviceLost?: boolean }
let emit: (event: BrowserEvent) => void = () => {}

/** The runtime supplies the broadcast sink (keeps this module Electron-agnostic). */
export function setBrowserEvents(sink: (event: BrowserEvent) => void): void {
  emit = sink
}

interface Pane {
  view: WebContentsView
  bounds: { x: number; y: number; width: number; height: number } | null
  /** Phone-mode emulation currently applied to this pane, if any. */
  device: DeviceConfig | null
  /** Serializes CDP calls per pane so quick toggles cannot interleave. */
  queue: Promise<unknown>
  /** One-shot guard for phone-mode reloads blocked by beforeunload. */
  forceUnloadOnce: boolean
}

const CDP_TIMEOUT_MS = 3000

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP 调用超时')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function sendCdp(wc: WebContents, method: string, params?: Record<string, unknown>): Promise<void> {
  await withTimeout(wc.debugger.sendCommand(method, params), CDP_TIMEOUT_MS)
}

function attachDebugger(wc: WebContents): void {
  if (wc.debugger.isAttached()) return
  wc.debugger.attach('1.3')
}

const panes = new Map<string, Pane>()
// The renderer measures its DOM rect as soon as a tab renders, which can be
// before the native pane exists. Remember the last rect so the first paint is
// already aligned (and visible) instead of waiting for the next resize.
const pending = new Map<string, { x: number; y: number; width: number; height: number } | null>()
let host: BrowserWindow | null = null

function ensure(win: BrowserWindow, tabId: string): WebContentsView {
  if (host !== win) {
    closeAll(win)
    host = win
  }
  let pane = panes.get(tabId)
  if (!pane) {
    const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true } })
    win.contentView.addChildView(view)
    view.setVisible(false)
    pane = {
      view,
      bounds: pending.get(tabId) ?? null,
      device: null,
      queue: Promise.resolve(),
      forceUnloadOnce: false,
    }
    panes.set(tabId, pane)

    const wc = view.webContents
    // In-page navigations update the tab's title/url in the renderer.
    wc.on('did-navigate', () => {
      pane!.forceUnloadOnce = false
      emit({ id: tabId, url: wc.getURL() })
    })
    wc.on('page-title-updated', (_e, title) => emit({ id: tabId, title }))
    // Links that would open a new window become a new panel tab instead.
    wc.setWindowOpenHandler(({ url }) => {
      // Carry the opener's id so the renderer files the popup under the same
      // session the page belongs to, not whichever session is in front.
      emit({ id: tabId, openUrl: url })
      return { action: 'deny' }
    })
    // A phone-mode reload must not be held hostage by a beforeunload prompt:
    // the user just toggled the toolbar, so allow exactly that one unload.
    wc.on('will-prevent-unload', (event) => {
      if (!pane!.forceUnloadOnce) return
      pane!.forceUnloadOnce = false
      event.preventDefault()
    })
    // DevTools or an external debugger taking over drops our emulation state;
    // tell the renderer so the phone-mode UI falls back to desktop.
    wc.debugger.on('detach', () => {
      const current = panes.get(tabId)
      if (!current || !current.device) return
      current.device = null
      emit({ id: tabId, deviceLost: true })
    })
  }
  return pane.view
}

function apply(tabId: string): void {
  const pane = panes.get(tabId)
  if (!pane) return
  const b = pane.bounds
  if (!b || b.width <= 0 || b.height <= 0) {
    pane.view.setVisible(false)
    return
  }
  pane.view.setBounds(b)
  pane.view.setVisible(true)
}

export type DeviceApplyResult = { ok: true } | { ok: false; error: string }

/**
 * Attach the debugger and put the CDP emulation in the requested shape.
 * `desktop -> phone` installs touch emulation, `phone -> phone` only refreshes
 * metrics and UA, `phone -> desktop` clears everything and detaches.
 */
async function applyDeviceNow(
  pane: Pane,
  wc: WebContents,
  config: DeviceConfig | null,
  reload: boolean,
): Promise<DeviceApplyResult> {
  if (wc.isDestroyed()) return { ok: false, error: '标签页已关闭' }
  const wasPhone = pane.device !== null
  const toPhone = config !== null
  try {
    if (toPhone) {
      attachDebugger(wc)
      // Electron's debugger hangs when sendCommand runs before the target has
      // navigated (documented in webContents.debugger.sendCommand); a brand-new
      // view has never loaded anything, so give it an empty document first.
      if (!wc.getURL()) {
        await wc.loadURL('about:blank').catch(() => {})
      }
      const preset = findDevicePreset(config.presetId)
      if (!preset) return { ok: false, error: `未知设备: ${config.presetId}` }
      const scale = config.scale ?? 1
      await sendCdp(wc, 'Emulation.setUserAgentOverride', {
        userAgent: resolveUserAgent(preset, process.versions.chrome),
        platform: preset.platform,
        userAgentMetadata: preset.uaMeta,
      })
      await sendCdp(wc, 'Emulation.setDeviceMetricsOverride', buildDeviceMetrics(preset, config.landscape === true, scale))
      if (!wasPhone) {
        await sendCdp(wc, 'Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
        await sendCdp(wc, 'Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' })
      }
      pane.device = config
    } else if (wc.debugger.isAttached()) {
      // Order matters: turn input/UA overrides off before clearing metrics so
      // no touch or mobile UA leaks past the detach.
      await sendCdp(wc, 'Emulation.setEmitTouchEventsForMouse', { enabled: false, configuration: 'mobile' }).catch(() => {})
      await sendCdp(wc, 'Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {})
      await sendCdp(wc, 'Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {})
      await sendCdp(wc, 'Emulation.clearDeviceMetricsOverride').catch(() => {})
      pane.device = null
      wc.debugger.detach()
    } else {
      // Nothing attached (e.g. external DevTools took over and already reset
      // emulation): stay idempotent instead of re-attaching and fighting it.
      pane.device = null
    }
    if (reload) {
      pane.forceUnloadOnce = true
      wc.reload()
    }
    return { ok: true }
  } catch (error) {
    // A desktop -> phone attempt that failed halfway may have left UA or
    // metrics overrides behind; clear them so the page matches the UI's
    // rolled-back desktop state. Previous phone state is left as-is (the
    // caller rolls its UI back to the same preset and the next call retries).
    if (!wasPhone && wc.debugger.isAttached()) {
      await sendCdp(wc, 'Emulation.setEmitTouchEventsForMouse', { enabled: false, configuration: 'mobile' }).catch(() => {})
      await sendCdp(wc, 'Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {})
      await sendCdp(wc, 'Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {})
      await sendCdp(wc, 'Emulation.clearDeviceMetricsOverride').catch(() => {})
      try {
        wc.debugger.detach()
      } catch {
        /* already detached */
      }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Apply (or clear, with `null`) phone-mode emulation on one pane. Calls are
 * queued per pane: the renderer fires several in quick succession while
 * dragging the panel edge, and CDP commands must not interleave.
 */
export function applyDevice(
  win: BrowserWindow,
  tabId: string,
  config: DeviceConfig | null,
  options: { reload?: boolean } = {},
): Promise<DeviceApplyResult> {
  let pane: Pane | undefined
  try {
    ensure(win, tabId)
    pane = panes.get(tabId)
  } catch (error) {
    return Promise.resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
  }
  if (!pane) return Promise.resolve({ ok: false, error: '标签页创建失败' })
  const target = pane
  const task = target.queue.then(() => applyDeviceNow(target, target.view.webContents, config, options.reload === true))
  target.queue = task.catch(() => {})
  return task
}

export async function openBrowser(
  win: BrowserWindow,
  tabId: string,
  url: string,
  device?: DeviceConfig | null,
): Promise<string> {
  const view = ensure(win, tabId)
  apply(tabId)
  // Apply phone emulation before the first request so the server sees the
  // mobile UA on this very load, not only after a later reload.
  if (device) await applyDevice(win, tabId, device, { reload: false })
  const live = panes.get(tabId)?.view.webContents ?? view.webContents
  try {
    await live.loadURL(url)
  } catch {
    // A failed load (bad port, offline) still leaves a usable pane; report the
    // URL it ended up on rather than throwing into the IPC handler.
  }
  return live.getURL()
}

export function setBrowserBounds(
  _win: BrowserWindow,
  tabId: string,
  rect: { x: number; y: number; width: number; height: number } | null,
): void {
  pending.set(tabId, rect)
  const pane = panes.get(tabId)
  if (!pane) return
  pane.bounds = rect
  if (!rect) {
    // Only this pane hides. A tab losing its rect (it just went inactive) must
    // not hide the pane that is taking over: both reports travel over IPC and
    // can arrive in either order, so "hide everyone but me" would race the
    // incoming tab's bounds and leave the panel blank after a switch.
    pane.view.setVisible(false)
    return
  }
  // Exactly one pane has a rect at a time, so the others are stale.
  for (const [id, other] of panes) if (id !== tabId) other.view.setVisible(false)
  apply(tabId)
}

/** Reload one pane's page. Throws when the tab is gone. */
export function reloadPane(tabId: string): void {
  const pane = panes.get(tabId)
  if (!pane) throw new Error(`标签页不存在: ${tabId}`)
  pane.view.webContents.reload()
}

export function closeBrowserTab(win: BrowserWindow, tabId: string): void {
  const pane = panes.get(tabId)
  if (!pane) return
  try {
    win.contentView.removeChildView(pane.view)
  } catch {
    /* already detached */
  }
  try {
    pane.device = null
    if (!pane.view.webContents.isDestroyed() && pane.view.webContents.debugger.isAttached()) {
      pane.view.webContents.debugger.detach()
    }
  } catch {
    /* already detached */
  }
  if (!pane.view.webContents.isDestroyed()) pane.view.webContents.close()
  panes.delete(tabId)
  pending.delete(tabId)
}

export function closeAllBrowsers(win: BrowserWindow): void {
  closeAll(win)
}

export function closeAll(win: BrowserWindow): void {
  for (const [id] of [...panes]) closeBrowserTab(win, id)
}


/** Screenshot one pane as a PNG buffer. Throws when the tab is gone. */
export async function capturePane(tabId: string): Promise<Buffer> {
  const pane = panes.get(tabId)
  if (!pane) throw new Error(`标签页不存在: ${tabId}`)
  const image = await pane.view.webContents.capturePage()
  return image.toPNG()
}

/** True when the renderer has reported a usable rectangle for this pane. */
export function hasBounds(tabId: string): boolean {
  const b = panes.get(tabId)?.bounds
  return !!b && b.width > 0 && b.height > 0
}

/**
 * Freeze a pane for the duration of a panel drag: capture the painted frame,
 * then hide the native view — all in one round trip so the renderer always has
 * an image to show instead of an empty pane. Hiding is unavoidable: the view
 * sits above the page and would swallow the pointer once the drag crosses it.
 * Returns a data URL, or null when the pane is absent or already hidden.
 */
export async function freezePane(tabId: string): Promise<string | null> {
  const pane = panes.get(tabId)
  if (!pane || !pane.bounds) return null
  if (!(pane.view.getVisible?.() ?? true)) return null
  try {
    const image = await pane.view.webContents.capturePage()
    pane.view.setVisible(false)
    return image.isEmpty() ? null : `data:image/png;base64,${image.toPNG().toString('base64')}`
  } catch {
    // capturePage can throw if the page is mid-navigation; hiding still frees
    // the pointer, which is the functional requirement here.
    pane.view.setVisible(false)
    return null
  }
}

/** Current URL + title without waiting for a navigation event. */
export function paneState(tabId: string): { url: string; title: string } | null {
  const pane = panes.get(tabId)
  if (!pane) return null
  return { url: pane.view.webContents.getURL(), title: pane.view.webContents.getTitle() }
}

/** Run code inside a pane's page. Production counterpart of debugRun. */
export async function runInPane(tabId: string, code: string): Promise<unknown> {
  const pane = panes.get(tabId)
  if (!pane) throw new Error(`标签页不存在: ${tabId}`)
  return pane.view.webContents.executeJavaScript(code)
}

/** Bring one pane to the front; every other pane is hidden. */
export function focusPane(tabId: string): boolean {
  const pane = panes.get(tabId)
  if (!pane) return false
  for (const [id, other] of panes) if (id !== tabId) other.view.setVisible(false)
  apply(tabId)
  return true
}

/** Inject a real key press (isTrusted), which synthetic DOM events are not. */
export function sendKey(tabId: string, key: string): void {
  const pane = panes.get(tabId)
  if (!pane) throw new Error(`标签页不存在: ${tabId}`)
  const wc = pane.view.webContents
  // Keyboard events go to the focused webContents, not to a view object. A
  // pane that never received focus (e.g. opened by an agent while the user is
  // typing in the chat column) silently drops every sendInputEvent, which
  // looks like PageDown/End "not working" on the page.
  wc.focus()
  wc.sendInputEvent({ type: 'keyDown', keyCode: key })
  wc.sendInputEvent({ type: 'keyUp', keyCode: key })
}

/** Test helper: report which panes exist and which are visible. */
export function debugVisibility(): { total: number; visible: number; ids: string[] } {
  let visible = 0
  for (const pane of panes.values()) {
    if (pane.view.getVisible?.() ?? true) visible += 1
  }
  return { total: panes.size, visible, ids: [...panes.keys()] }
}

/** Test helper: run code inside a pane's page (used by env-gated self-checks). */
export async function debugRun(tabId: string, code: string): Promise<unknown> {
  const pane = panes.get(tabId)
  if (!pane) return null
  return pane.view.webContents.executeJavaScript(code)
}

/** Test helper: the native view's current bounds, if any. */
export function debugBounds(tabId: string): { x: number; y: number; width: number; height: number } | null {
  return panes.get(tabId)?.bounds ?? null
}

/** Test helper: phone-mode state and whether the debugger is still attached. */
export function debugDevice(tabId: string): { attached: boolean; device: DeviceConfig | null } {
  const pane = panes.get(tabId)
  if (!pane) return { attached: false, device: null }
  let attached = false
  try {
    attached = pane.view.webContents.debugger.isAttached()
  } catch {
    /* destroyed */
  }
  return { attached, device: pane.device }
}

/** Test helper: click at pane coordinates (input goes through emulated touch). */
export function debugClick(tabId: string, x: number, y: number): void {
  const pane = panes.get(tabId)
  if (!pane) throw new Error(`标签页不存在: ${tabId}`)
  const wc = pane.view.webContents
  wc.sendInputEvent({ type: 'mouseMove', x, y })
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
}

