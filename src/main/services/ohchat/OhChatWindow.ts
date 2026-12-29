/**
 * The OhChat window: backend account chat in its own window.
 *
 * One window, reused: opening OhChat again focuses the existing one. It is
 * independent of the main window (either can close without the other), but
 * runtime.shutdown() closes it so quitting the workstation takes it along.
 */
import { BrowserWindow, type WebContents } from 'electron'

export interface OhChatWindowDeps {
  preloadPath: string
  resolveRenderer: () => { url?: string; file?: string }
  iconPath?: string
  onClosed?: () => void
}

export class OhChatWindow {
  private window: BrowserWindow | null = null
  private readonly deps: OhChatWindowDeps

  constructor(deps: OhChatWindowDeps) {
    this.deps = deps
  }

  get webContents(): WebContents | null {
    return this.window && !this.window.isDestroyed() ? this.window.webContents : null
  }

  async open(): Promise<void> {
    if (!this.window || this.window.isDestroyed()) {
      await this.create()
    }
    const win = this.window
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  }

  send(channel: string, payload: unknown): void {
    this.webContents?.send(channel, payload)
  }

  close(): void {
    if (this.window && !this.window.isDestroyed()) this.window.close()
    this.window = null
  }

  private async create(): Promise<void> {
    const win = new BrowserWindow({
      width: 1080,
      height: 760,
      minWidth: 640,
      minHeight: 480,
      show: false,
      title: 'OhChat',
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
      this.deps.onClosed?.()
    })
    win.webContents.setWindowOpenHandler(({ url }) => {
      void import('electron').then(({ shell }) => shell.openExternal(url))
      return { action: 'deny' }
    })

    const target = this.deps.resolveRenderer()
    if (target.url) await win.loadURL(`${target.url}#ohchat`)
    else if (target.file) await win.loadFile(target.file, { hash: 'ohchat' })
  }
}