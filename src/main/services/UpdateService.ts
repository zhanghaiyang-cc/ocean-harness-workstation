/**
 * Workstation self-update: check the backend for a newer release, then either
 * download a small hot-update zip (`out/` snapshot) or the full installer.
 *
 * There is no electron-updater here on purpose: the installer is unsigned, so
 * the package is fetched from the fixed backend link and installed by hand.
 *
 * Two update modes:
 * - hot: download `out/` zip (~1.5MB), extract under userData/hot/<versionCode>,
 *   relaunch (bootstrap loads it). Only for packaged macOS apps whose installer
 *   version is >= the hot package's minBaseVersionCode.
 * - full: download the dmg, mount it and replace the installed .app.
 *
 * Updates only run in packaged builds: a dev run (`electron-vite dev`) lives
 * under node_modules/electron/dist, which is neither the install directory nor
 * writable without tripping macOS TCC's App Management / Desktop protections.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { app, shell } from 'electron'
import { BACKEND_BASE_URL } from '../../shared/backend.ts'
import { BackendClient, BackendHttpError } from './BackendClient.ts'
import {
  chooseUpdateMode,
  effectiveVersion,
  semverToCode,
  type UpdateMode,
} from '../../shared/updateVersion.ts'
import { currentUpdatePlatform, type UpdatePlatform } from './UpdatePlatform.ts'
import {
  clearActiveHot,
  extractHotZip,
  pruneStaleHot,
  readActiveHot,
} from './HotUpdatePackage.ts'

export interface HotReleaseInfo {
  fileName: string
  sizeBytes: number
  sha256: string
  downloadUrl: string
  minBaseVersionCode: number
}

export interface ReleaseInfo {
  available: boolean
  platform: string
  arch: string
  versionCode: number
  versionName: string
  releaseNotes: string
  fileName: string
  sizeBytes: number
  sha256: string
  downloadUrl: string
  publishedAt: string | null
  hotUpdate?: HotReleaseInfo | null
}

export interface UpdateProgress {
  loaded: number
  total: number | null
}

export type UpdateStage =
  | 'idle'
  | 'checking'
  | 'ready'
  | 'downloading'
  | 'paused'
  | 'downloaded'
  | 'installing'
  | 'manual'
  | 'error'

/** Snapshot shared with the renderer so switching settings pages keeps state. */
export interface UpdateStatus {
  stage: UpdateStage
  supported: boolean
  reason: string
  currentVersion: string
  currentVersionCode: number
  /** Installer version baked into the app bundle (before any hot update). */
  baseVersionCode: number
  latest: ReleaseInfo | null
  hasUpdate: boolean
  /** How the pending update will be applied: hot zip or full installer. */
  mode: UpdateMode | null
  progress: UpdateProgress | null
  error: string
  message: string
  downloadedPath: string
}

export interface UpdateCheckResult {
  supported: boolean
  reason: string
  currentVersion: string
  currentVersionCode: number
  baseVersionCode: number
  latest: ReleaseInfo | null
  hasUpdate: boolean
  mode: UpdateMode | null
}

const COMMAND_TIMEOUT = 10 * 60 * 1000
export const DEV_MODE_REASON = '开发模式（npm run dev）不支持应用内更新，请使用打包后的应用，或手动安装后台下载的安装包。'

export { semverToCode }

function run(command: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: COMMAND_TIMEOUT, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({ ok: !error, stdout: stdout || '', stderr: (stderr || (error ? error.message : '')).trim() })
      },
    )
  })
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** Directories where replacing a running .app needs no TCC-elevated copy. */
function isStandardInstallRoot(dir: string): boolean {
  return dir === '/Applications' || dir === join(homedir(), 'Applications')
}

export interface UpdateServiceDeps {
  /** Optional shared transport; update endpoints are public so no signature is attached. */
  client?: BackendClient
}

export class UpdateService {
  private readonly platform: UpdatePlatform
  private readonly dir: string
  private readonly client: BackendClient
  private downloaded: string | null = null
  private mode: UpdateMode | null = null
  private statusValue: UpdateStatus
  private onChange: ((status: UpdateStatus) => void) | null = null
  private activeDownload: {
    controller: AbortController
    temp: string
    path: string
    mode: UpdateMode
    sha256: string
    total: number | null
    loaded: number
    paused: boolean
    cancelled: boolean
    settled: Promise<void>
    settle: () => void
  } | null = null
  private pausedDownload: {
    temp: string
    path: string
    mode: UpdateMode
    release: ReleaseInfo
    loaded: number
    total: number | null
  } | null = null

  constructor(deps: UpdateServiceDeps = {}) {
    this.client = deps.client ?? new BackendClient()
    this.platform = currentUpdatePlatform()
    this.dir = join(app.getPath('temp'), 'ocean-harness-updates')
    const base = this.baseVersion()
    const version = effectiveVersion(base.code, base.name, readActiveHot(app.getPath('userData')))
    this.statusValue = {
      stage: 'idle',
      supported: this.platform.supported && app.isPackaged,
      reason: app.isPackaged ? this.platform.reason : DEV_MODE_REASON,
      currentVersion: version.versionName,
      currentVersionCode: version.versionCode,
      baseVersionCode: base.code,
      latest: null,
      hasUpdate: false,
      mode: null,
      progress: null,
      error: '',
      message: '',
      downloadedPath: '',
    }
  }

  private baseVersion(): { name: string; code: number } {
    const name = app.getVersion()
    return { name, code: semverToCode(name) ?? 0 }
  }

  setListener(listener: ((status: UpdateStatus) => void) | null): void {
    this.onChange = listener
  }

  status(): UpdateStatus {
    return { ...this.statusValue, progress: this.statusValue.progress ? { ...this.statusValue.progress } : null }
  }

  private publish(patch: Partial<UpdateStatus>): void {
    this.statusValue = { ...this.statusValue, ...patch }
    this.onChange?.(this.status())
  }

  private currentVersions(): { currentVersion: string; currentVersionCode: number; baseVersionCode: number } {
    const base = this.baseVersion()
    const active = readActiveHot(app.getPath('userData'))
    const effective = effectiveVersion(base.code, base.name, active)
    return {
      currentVersion: effective.versionName,
      currentVersionCode: effective.versionCode,
      baseVersionCode: base.code,
    }
  }

  async check(): Promise<UpdateCheckResult> {
    if (this.activeDownload || this.statusValue.stage === 'paused') {
      throw new Error('更新正在下载中，请先暂停或取消')
    }
    const { currentVersion, currentVersionCode, baseVersionCode } = this.currentVersions()
    if (!app.isPackaged) {
      this.publish({
        stage: 'ready',
        supported: false,
        reason: DEV_MODE_REASON,
        currentVersion,
        currentVersionCode,
        baseVersionCode,
        latest: null,
        hasUpdate: false,
        mode: null,
        progress: null,
        error: '',
        message: '',
      })
      return {
        supported: false,
        reason: DEV_MODE_REASON,
        currentVersion,
        currentVersionCode,
        baseVersionCode,
        latest: null,
        hasUpdate: false,
        mode: null,
      }
    }
    if (!this.platform.supported) {
      this.publish({
        stage: 'ready',
        supported: false,
        reason: this.platform.reason,
        currentVersion,
        currentVersionCode,
        baseVersionCode,
        latest: null,
        hasUpdate: false,
        mode: null,
        progress: null,
        error: '',
        message: '',
      })
      return {
        supported: false,
        reason: this.platform.reason,
        currentVersion,
        currentVersionCode,
        baseVersionCode,
        latest: null,
        hasUpdate: false,
        mode: null,
      }
    }

    this.publish({ stage: 'checking', supported: true, reason: '', error: '', message: '' })
    let latest: ReleaseInfo
    try {
      latest = await this.client.backendRequest<ReleaseInfo>(
        BACKEND_BASE_URL,
        `/open/v1/workstation/latest?arch=${this.platform.arch}`,
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          signed: false,
          auth: false,
          timeoutMs: 15000,
        },
      )
    } catch (error) {
      const status = error instanceof BackendHttpError ? error.status : 0
      const message = status
        ? `检查更新失败：HTTP ${status}`
        : `检查更新失败：${error instanceof Error ? error.message : String(error)}`
      this.publish({ stage: 'error', error: message })
      throw new Error(message)
    }
    if (!latest.available) {
      this.publish({
        stage: 'ready',
        currentVersion,
        currentVersionCode,
        baseVersionCode,
        latest: null,
        hasUpdate: false,
        mode: null,
        progress: null,
      })
      return {
        supported: true,
        reason: '',
        currentVersion,
        currentVersionCode,
        baseVersionCode,
        latest: null,
        hasUpdate: false,
        mode: null,
      }
    }
    const hot = latest.hotUpdate ?? null
    const mode = chooseUpdateMode({
      platform: this.platform.platform,
      packaged: app.isPackaged,
      baseVersionCode,
      hot: hasHotFields(hot) ? hot : null,
    })
    const hasUpdate = latest.versionCode > currentVersionCode
    const cached = hasUpdate ? this.cachedPath(latest, mode) : ''
    const reusable = hasUpdate && cached ? await this.isValidDownload(cached, this.checksum(latest, mode)) : false
    if (reusable) {
      this.downloaded = cached
      this.mode = mode
    } else {
      this.downloaded = null
      this.mode = null
    }
    this.publish({
      stage: reusable ? 'downloaded' : 'ready',
      currentVersion,
      currentVersionCode,
      baseVersionCode,
      latest,
      hasUpdate,
      mode: hasUpdate ? mode : null,
      progress: null,
      downloadedPath: reusable ? cached : '',
    })
    return {
      supported: true,
      reason: '',
      currentVersion,
      currentVersionCode,
      baseVersionCode,
      latest,
      hasUpdate,
      mode: hasUpdate ? mode : null,
    }
  }

  private cachedPath(release: ReleaseInfo, mode: UpdateMode): string {
    if (mode === 'hot' && release.hotUpdate) {
      const suffix = (release.hotUpdate.sha256 || '').slice(0, 8)
      return join(this.dir, `hot-${release.versionCode}-${suffix}.zip`)
    }
    return join(this.dir, release.fileName || `workstation-${release.versionCode}.${this.platform.ext}`)
  }

  private checksum(release: ReleaseInfo, mode: UpdateMode): string {
    if (mode === 'hot' && release.hotUpdate) return release.hotUpdate.sha256
    return release.sha256
  }

  private async isValidDownload(path: string, sha256: string): Promise<boolean> {
    if (!(await exists(path))) return false
    if (!sha256) return true
    try {
      const actual = await sha256Of(path)
      return actual.toLowerCase() === sha256.toLowerCase()
    } catch {
      return false
    }
  }

  /** Streams to disk; reuses a verified cached package when one is already on disk. */
  async download(release?: ReleaseInfo): Promise<string> {
    if (!app.isPackaged) throw new Error(DEV_MODE_REASON)
    if (this.activeDownload) throw new Error('正在下载中')
    if (this.statusValue.stage === 'paused' && this.pausedDownload) return this.resumeDownload()
    const info = release ?? this.statusValue.latest
    if (!info) throw new Error('请先检查更新')
    const base = this.baseVersion()
    const mode = chooseUpdateMode({
      platform: this.platform.platform,
      packaged: app.isPackaged,
      baseVersionCode: base.code,
      hot: hasHotFields(info.hotUpdate ?? null) ? info.hotUpdate ?? null : null,
    })
    const hot = mode === 'hot' ? info.hotUpdate : null
    const urlPath = hot ? hot.downloadUrl : info.downloadUrl
    const sha256 = hot ? hot.sha256 : info.sha256
    const sizeBytes = hot ? hot.sizeBytes : info.sizeBytes
    this.mode = mode

    await mkdir(this.dir, { recursive: true })
    const path = this.cachedPath(info, mode)
    if (await this.isValidDownload(path, sha256)) {
      this.downloaded = path
      this.publish({ stage: 'downloaded', mode, downloadedPath: path, progress: null, error: '', message: '' })
      return path
    }
    const temp = `${path}.part`
    await rm(temp, { force: true }).catch(() => {})
    const url = urlPath.startsWith('http') ? urlPath : `${BACKEND_BASE_URL}${urlPath}`
    this.pausedDownload = null
    return this.streamIntoFile({
      url,
      temp,
      path,
      mode,
      sha256,
      sizeBytes,
      startLoaded: 0,
      totalHint: sizeBytes || null,
      release: info,
    })
  }

  /** Pause the in-flight download; the partial file is kept for resumeDownload(). */
  pauseDownload(): void {
    const active = this.activeDownload
    if (!active || active.paused || active.cancelled) return
    active.paused = true
    active.controller.abort()
  }

  /** Resume a paused download, using HTTP Range when the server supports it. */
  async resumeDownload(): Promise<string> {
    if (!app.isPackaged) throw new Error(DEV_MODE_REASON)
    if (this.activeDownload) throw new Error('正在下载中')
    const paused = this.pausedDownload
    if (!paused || this.statusValue.stage !== 'paused') {
      throw new Error('没有可恢复的下载')
    }
    const hot = paused.mode === 'hot' ? paused.release.hotUpdate : null
    const urlPath = hot ? hot.downloadUrl : paused.release.downloadUrl
    const sha256 = hot ? hot.sha256 : paused.release.sha256
    const sizeBytes = hot ? hot.sizeBytes : paused.release.sizeBytes
    let startLoaded = paused.loaded
    try {
      const info = await stat(paused.temp)
      startLoaded = sizeBytes > 0 ? Math.min(info.size, sizeBytes) : info.size
    } catch {
      startLoaded = 0
    }
    const url = urlPath.startsWith('http') ? urlPath : `${BACKEND_BASE_URL}${urlPath}`
    return this.streamIntoFile({
      url,
      temp: paused.temp,
      path: paused.path,
      mode: paused.mode,
      sha256,
      sizeBytes,
      startLoaded,
      totalHint: paused.total ?? (sizeBytes || null),
      release: paused.release,
    })
  }

  /** Abort the current download or discard a paused one, deleting the partial file. */
  async cancelDownload(): Promise<void> {
    const active = this.activeDownload
    if (active) {
      active.cancelled = true
      active.controller.abort()
      await active.settled
      return
    }
    const paused = this.pausedDownload
    if (paused) {
      await rm(paused.temp, { force: true }).catch(() => {})
    }
    this.pausedDownload = null
    if (this.statusValue.stage === 'downloading' || this.statusValue.stage === 'paused') {
      this.publish({ stage: 'ready', downloadedPath: '', progress: null, error: '', message: '' })
    }
  }

  private async streamIntoFile(opts: {
    url: string
    temp: string
    path: string
    mode: UpdateMode
    sha256: string
    sizeBytes: number
    startLoaded: number
    totalHint: number | null
    release: ReleaseInfo
  }): Promise<string> {
    const controller = new AbortController()
    let settle!: () => void
    const settled = new Promise<void>((resolve) => {
      settle = resolve
    })
    const active: NonNullable<UpdateService['activeDownload']> = {
      controller,
      temp: opts.temp,
      path: opts.path,
      mode: opts.mode,
      sha256: opts.sha256,
      total: opts.totalHint,
      loaded: opts.startLoaded,
      paused: false,
      cancelled: false,
      settled,
      settle,
    }
    this.activeDownload = active
    this.pausedDownload = null
    this.publish({
      stage: 'downloading',
      mode: opts.mode,
      progress: { loaded: active.loaded, total: active.total },
      error: '',
      message: '',
    })
    let sink: ReturnType<typeof createWriteStream> | null = null
    try {
      const headers: Record<string, string> = {}
      const resumeFrom = opts.startLoaded
      if (resumeFrom > 0) headers.Range = `bytes=${resumeFrom}-`
      const response = await this.client.backendRequest<Response>(opts.url, '', {
        method: 'GET',
        rawResponse: true,
        signed: false,
        auth: false,
        headers,
        signal: controller.signal,
      })
      if (!response.ok || !response.body) {
        throw new Error(`下载失败：HTTP ${response.status}`)
      }
      let append = false
      let loaded = resumeFrom
      if (resumeFrom > 0) {
        if (response.status === 206) {
          append = true
        } else {
          loaded = 0
          active.loaded = 0
        }
      }
      const declared = Number(response.headers.get('content-length'))
      const total = Number.isFinite(declared) && declared > 0
        ? (append ? resumeFrom + declared : declared)
        : opts.sizeBytes || opts.totalHint || null
      active.total = total
      this.publish({ progress: { loaded, total } })
      const reader = response.body.getReader()
      sink = createWriteStream(opts.temp, { flags: append ? 'a' : 'w' })
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        loaded += value.byteLength
        active.loaded = loaded
        if (!sink.write(value)) {
          await new Promise<void>((resolve) => sink!.once('drain', () => resolve()))
        }
        this.publish({ progress: { loaded, total } })
      }
      sink.end()
      await new Promise<void>((resolve, reject) => {
        sink!.on('close', () => resolve())
        sink!.on('error', reject)
      })
      sink = null
      if (opts.sha256) {
        const actual = await sha256Of(opts.temp)
        if (actual.toLowerCase() !== opts.sha256.toLowerCase()) {
          throw new Error('更新包校验失败，请重试')
        }
      }
      await rm(opts.path, { force: true })
      await rename(opts.temp, opts.path)
      this.downloaded = opts.path
      this.activeDownload = null
      this.pausedDownload = null
      this.publish({ stage: 'downloaded', mode: opts.mode, downloadedPath: opts.path, progress: null, error: '', message: '' })
      return opts.path
    } catch (error) {
      if (sink) {
        try {
          sink.end()
        } catch {
          /* ignore */
        }
        await new Promise<void>((resolve) => {
          sink!.once('close', () => resolve())
          sink!.once('error', () => resolve())
        })
        sink = null
      }
      if (active.paused) {
        this.activeDownload = null
        this.pausedDownload = {
          temp: opts.temp,
          path: opts.path,
          mode: opts.mode,
          release: opts.release,
          loaded: active.loaded,
          total: active.total,
        }
        this.publish({
          stage: 'paused',
          mode: opts.mode,
          progress: { loaded: active.loaded, total: active.total },
          error: '',
          message: '',
        })
        return ''
      }
      if (active.cancelled) {
        this.activeDownload = null
        this.pausedDownload = null
        await rm(opts.temp, { force: true }).catch(() => {})
        this.publish({ stage: 'ready', downloadedPath: '', progress: null, error: '', message: '' })
        return ''
      }
      this.activeDownload = null
      await rm(opts.temp, { force: true }).catch(() => {})
      const rawMessage = error instanceof Error ? error.message : String(error)
      const message = rawMessage.startsWith('下载失败') || rawMessage.includes('更新包校验失败')
        ? rawMessage
        : `下载失败：${rawMessage}`
      this.publish({ stage: 'error', error: message, progress: null })
      throw error
    } finally {
      active.settle()
    }
  }

  /**
   * Applies the downloaded update. Hot mode extracts the `out/` snapshot under
   * userData/hot and relaunches; full mode mounts the dmg and replaces the
   * installed app. Only a packaged app inside a standard install root is
   * overwritten in place; anything else (dev run, app moved to Desktop/Downloads)
   * opens the dmg in Finder for a manual drag instead of fighting macOS TCC.
   */
  async install(): Promise<UpdateStatus> {
    if (!app.isPackaged) {
      const message = DEV_MODE_REASON
      this.publish({ stage: 'error', error: message })
      throw new Error(message)
    }
    if (!this.downloaded) throw new Error('请先下载安装包')
    if (this.platform.platform !== 'mac') {
      const message = this.platform.reason || '当前系统暂不支持自动安装'
      this.publish({ stage: 'error', error: message })
      throw new Error(message)
    }

    const latest = this.statusValue.latest
    const mode = this.mode ?? 'full'
    if (mode === 'hot' && latest?.hotUpdate) {
      return this.installHot(latest)
    }

    this.publish({ stage: 'installing', error: '', message: '正在安装更新…' })
    const target = this.resolveInstallTarget()
    if (!target) {
      await this.openInstallerForManualInstall()
      return this.status()
    }

    const mounted = await run('hdiutil', ['attach', '-nobrowse', '-readonly', this.downloaded])
    if (!mounted.ok) {
      await this.openInstallerForManualInstall()
      return this.status()
    }
    const mountPoint = mounted.stdout
      .split('\n')
      .map((line) => line.trim().split('\t').pop() || '')
      .filter((line) => line.startsWith('/'))
      .pop()
    if (!mountPoint) {
      await run('hdiutil', ['detach', this.downloaded])
      await this.openInstallerForManualInstall()
      return this.status()
    }

    let copied = false
    try {
      const entries = await readdir(mountPoint)
      const source = entries.find((name) => name.endsWith('.app'))
      if (source) {
        const direct = await run('ditto', [join(mountPoint, source), target])
        copied = direct.ok
      }
    } finally {
      await run('hdiutil', ['detach', mountPoint])
    }

    if (!copied) {
      await this.openInstallerForManualInstall()
      return this.status()
    }

    // A full install supersedes any hot package that was active.
    clearActiveHot(app.getPath('userData'))
    pruneStaleHot(app.getPath('userData'), 0)
    app.relaunch()
    app.exit(0)
    return this.status()
  }

  private async installHot(latest: ReleaseInfo): Promise<UpdateStatus> {
    const hot = latest.hotUpdate
    if (!hot) throw new Error('缺少热更包信息')
    this.publish({ stage: 'installing', error: '', message: '正在应用增量更新…' })
    try {
      const nodeModulesTarget = join(process.resourcesPath, 'app.asar.unpacked', 'node_modules')
      await extractHotZip(
        this.downloaded as string,
        {
          versionCode: latest.versionCode,
          versionName: latest.versionName,
          baseVersionCode: this.baseVersion().code,
          minBaseVersionCode: hot.minBaseVersionCode,
        },
        { userDataDir: app.getPath('userData'), nodeModulesTarget },
      )
    } catch (error) {
      const message = `应用增量更新失败：${error instanceof Error ? error.message : String(error)}`
      this.publish({ stage: 'error', error: message, progress: null })
      throw new Error(message)
    }
    app.relaunch()
    app.exit(0)
    return this.status()
  }

  private async openInstallerForManualInstall(): Promise<void> {
    if (!this.downloaded) return
    await shell.openPath(this.downloaded).catch(() => '')
    this.publish({
      stage: 'manual',
      progress: null,
      error: '',
      message: '已为你打开安装包，请将其中的「Ocean Harness」拖入「应用程序」完成安装，然后重新打开应用。',
    })
  }

  /**
   * Absolute path of the .app to overwrite, or null when the running app is
   * not in a standard install location (auto-replace would fail or be denied).
   */
  private resolveInstallTarget(): string | null {
    const exe = app.getPath('exe')
    const marker = join('Contents', 'MacOS')
    const index = exe.indexOf(marker)
    if (index < 0) return null
    const appPath = exe.slice(0, index).replace(/\/$/, '')
    if (!isStandardInstallRoot(dirname(appPath))) return null
    return appPath
  }

  /** Surface a pre-flight refusal (e.g. a running task) in the shared panel. */
  reportError(message: string): void {
    this.publish({ error: message })
  }

  async clearDownload(): Promise<void> {
    if (this.downloaded) await rm(this.downloaded, { force: true }).catch(() => {})
    this.downloaded = null
    this.publish({ stage: 'ready', downloadedPath: '', progress: null })
  }
}

function hasHotFields(hot: HotReleaseInfo | null): hot is HotReleaseInfo {
  return Boolean(
    hot &&
      hot.downloadUrl &&
      hot.fileName &&
      hot.sizeBytes > 0 &&
      hot.sha256 &&
      Number.isInteger(hot.minBaseVersionCode) &&
      hot.minBaseVersionCode > 0,
  )
}

function sha256Of(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}
