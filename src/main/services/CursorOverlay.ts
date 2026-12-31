/**
 * Transparent, click-through, always-on-top overlay windows that draw the
 * simulated pointer (dark blue-gray cursor arrow, click ripple, drag trail).
 *
 * One borderless window per display, positioned over that display's bounds.
 * The windows ignore all mouse input, never take focus, and are only created
 * once the agent actually drives the desktop. Coordinates travel in global
 * screen points (the same space as AX element bounds / CG window bounds); each
 * window's renderer subtracts its own origin from the payload it receives.
 */
import { BrowserWindow, screen } from 'electron'

export interface OverlayMarker {
  kind: 'click' | 'drag' | 'scroll'
  /** Global screen point (top-left origin) for click / scroll markers. */
  x?: number
  y?: number
  /** Global screen points for a drag trail (start, may include intermediate points). */
  points?: Array<{ x: number; y: number }>
  button?: 'left' | 'right' | 'middle'
  clickCount?: number
  direction?: 'up' | 'down' | 'left' | 'right'
  at?: number
}

export interface CursorOverlayDeps {
  /** Preload bundle; supplies `window.api.onOverlay` to the overlay page. */
  preloadPath: string
  resolveRenderer: () => { url?: string; file?: string }
}

interface OverlayWindow {
  displayId: number
  win: BrowserWindow
  ready: boolean
}

export class CursorOverlay {
  private windows: OverlayWindow[] = []
  private pending: OverlayMarker[] = []
  private listening = false
  private readonly deps: CursorOverlayDeps

  constructor(deps: CursorOverlayDeps) {
    this.deps = deps
  }

  /** Draw one marker on every display (windows are created on first use). */
  mark(marker: OverlayMarker): void {
    this.ensureWindows()
    const ready = this.windows.filter((entry) => entry.ready)
    if (ready.length === 0) {
      this.pending = [...this.pending, marker].slice(-8)
      return
    }
    for (const entry of this.windows) {
      if (entry.ready) this.send(entry, marker)
    }
  }

  /** Close every overlay window (app shutdown). */
  destroy(): void {
    this.pending = []
    for (const entry of this.windows) {
      if (!entry.win.isDestroyed()) entry.win.close()
    }
    this.windows = []
  }

  private send(entry: OverlayWindow, marker: OverlayMarker): void {
    if (entry.win.isDestroyed()) return
    const origin = entry.win.getBounds()
    entry.win.webContents.send('evt:overlay', { ...marker, origin: { x: origin.x, y: origin.y } })
  }

  private flushPending(): void {
    for (const marker of this.pending) {
      for (const entry of this.windows) {
        if (entry.ready) this.send(entry, marker)
      }
    }
    this.pending = []
  }

  private ensureWindows(): void {
    if (!this.listening) {
      this.listening = true
      screen.on('display-added', () => this.rebuild())
      screen.on('display-removed', () => this.rebuild())
      screen.on('display-metrics-changed', () => this.rebuild())
    }
    // Drop windows whose display vanished; add windows for new displays.
    const displays = screen.getAllDisplays()
    const ids = new Set(displays.map((display) => display.id))
    this.windows = this.windows.filter((entry) => {
      if (ids.has(entry.displayId)) return true
      if (!entry.win.isDestroyed()) entry.win.close()
      return false
    })
    for (const display of displays) {
      if (this.windows.some((entry) => entry.displayId === display.id)) continue
      this.windows.push(this.create(display))
    }
  }

  /** Display layout changed: re-position/rebuild all windows. */
  private rebuild(): void {
    if (this.windows.length === 0) return
    this.destroy()
    this.ensureWindows()
  }

  private create(display: ReturnType<typeof screen.getAllDisplays>[number]): OverlayWindow {
    const win = new BrowserWindow({
      ...display.bounds,
      transparent: true,
      backgroundColor: '#00000000',
      frame: false,
      hasShadow: false,
      focusable: false,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      acceptFirstMouse: false,
      enableLargerThanScreen: true,
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    })
    win.setIgnoreMouseEvents(true)
    win.setFocusable(false)
    win.setAlwaysOnTop(true, 'floating')
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    // Keep the window pinned to its display's bounds even if macOS repositions it.
    win.setBounds(display.bounds)
    const entry: OverlayWindow = { displayId: display.id, win, ready: false }
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.showInactive()
    })
    win.webContents.once('did-finish-load', () => {
      entry.ready = true
      if (!win.isDestroyed()) win.showInactive()
      this.flushPending()
    })
    win.on('closed', () => {
      this.windows = this.windows.filter((item) => item !== entry)
    })
    const target = this.deps.resolveRenderer()
    if (target.url) void win.loadURL(`${target.url}#overlay`)
    else if (target.file) void win.loadFile(target.file, { hash: 'overlay' })
    return entry
  }
}
