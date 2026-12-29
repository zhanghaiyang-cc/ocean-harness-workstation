/**
 * The detached file window.
 *
 * One window, reused: a second "open in new window" replaces the file shown
 * rather than stacking windows. Only the viewer is detached — the tree stays in
 * the main window so the user can keep switching files.
 *
 * The file lives in exactly one place at a time: while the window holds a file
 * it reports that upward, and the panel stops showing the same document. The
 * window's own button hands it back, which is the only way the state can move
 * in reverse.
 *
 * Closing the window never touches the main window's pane: an unsaved edit
 * there is still there when the panel comes back.
 */
import { BrowserWindow, type WebContents } from 'electron'
import { join } from 'node:path'
import { basename } from 'node:path'

export interface FileWindowDeps {
  /** Absolute entry of the preload bundle, shared with the main window. */
  preloadPath: string
  /** Resolves the renderer document to load (dev server or built file). */
  resolveRenderer: () => { url?: string; file?: string }
  iconPath?: string
  /** The file in the window changed (a path, or null when it closed). */
  onDetachedChange: (path: string | null) => void
  /** The window asked to hand its file back to the side panel. */
  onReturn: (path: string) => void
}

export class FileWindow {
  private window: BrowserWindow | null = null
  private path: string | null = null
  private readonly deps: FileWindowDeps

  constructor(deps: FileWindowDeps) {
    this.deps = deps
  }

  get openPath(): string | null {
    return this.path
  }

  get webContents(): WebContents | null {
    return this.window && !this.window.isDestroyed() ? this.window.webContents : null
  }

  /** Open (or retarget) the window at `path`. */
  async open(path: string): Promise<void> {
    this.path = path
    if (!this.window || this.window.isDestroyed()) {
      await this.create()
    }
    const win = this.window
    if (!win) return
    win.setTitle(`${basename(path)} — Ocean Harness`)
    // The page may still be loading; send once it is ready and once more after
    // it settles, so an open that races the load is not lost.
    this.push()
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => this.push())
    }
    if (win.isMinimized()) win.restore()
    win.focus()
    // The caller resolves the path, so a re-open of the same file is a no-op
    // here even when the two calls spelled it differently.
    this.deps.onDetachedChange(path)
  }

  /** Hand the file back to the side panel. The detached page closes itself
   *  afterwards, so its own unsaved-work guard still runs before the window
   *  goes; the close event then reports the window as empty through
   *  `onDetachedChange(null)`. */
  handBack(path: string): void {
    if (path !== this.path) return
    this.deps.onReturn(path)
  }

  /** Tell the detached page which file to show. */
  push(): void {
    const contents = this.webContents
    if (!contents || !this.path) return
    contents.send('evt:filewin', { path: this.path })
  }

  close(): void {
    if (this.window && !this.window.isDestroyed()) this.window.close()
    this.window = null
    this.path = null
    this.deps.onDetachedChange(null)
  }

  private async create(): Promise<void> {
    const win = new BrowserWindow({
      width: 980,
      height: 760,
      minWidth: 480,
      minHeight: 360,
      show: false,
      title: 'Ocean Harness',
      ...(process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 18 } }
        : {}),
      ...(this.deps.iconPath && process.platform !== 'darwin' ? { icon: this.deps.iconPath } : {}),
      backgroundColor: '#0d0d0f',
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    })
    this.window = win
    win.once('ready-to-show', () => win.show())
    win.on('closed', () => {
      this.window = null
      this.path = null
      this.deps.onDetachedChange(null)
    })
    // A link inside a viewed document opens in the OS browser, never as a
    // second app window.
    win.webContents.setWindowOpenHandler(({ url }) => {
      void import('electron').then(({ shell }) => shell.openExternal(url))
      return { action: 'deny' }
    })

    const target = this.deps.resolveRenderer()
    // The hash is what tells the renderer to mount the detached host instead of
    // the whole app; it survives both the dev server and the built file.
    if (target.url) await win.loadURL(`${target.url}#detach`)
    else if (target.file) await win.loadFile(target.file, { hash: 'detach' })
  }
}

/** Where the renderer's preload bundle lives, relative to the main bundle. */
export function preloadPathFor(mainDir: string): string {
  return join(mainDir, '../preload/index.cjs')
}
