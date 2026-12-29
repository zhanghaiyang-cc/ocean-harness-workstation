/**
 * Desktop notifications for finished scheduled runs.
 *
 * Held at module level on purpose: an Electron Notification is garbage
 * collected as soon as nothing references it, and a collected instance never
 * fires its `click` handler.
 */
import { Notification, app, type BrowserWindow } from 'electron'
import { EVT, broadcast } from '../ipc.ts'
import type { Schedule, ScheduleRun } from '../../shared/types.ts'

/** Keep instances alive until they close. */
const alive = new Set<Notification>()

const MUTE_AFTER_FAILURES = 3
const MUTE_WINDOW_MS = 24 * 60 * 60 * 1000

let consecutiveFailures = 0
let mutedUntil = 0

export interface NotifyDeps {
  getWindow: () => BrowserWindow | null
}

function shouldMute(run: ScheduleRun, now: number): boolean {
  if (run.status === 'succeeded') {
    consecutiveFailures = 0
    return false
  }
  consecutiveFailures += 1
  if (consecutiveFailures < MUTE_AFTER_FAILURES) return false
  if (now < mutedUntil) return true
  // Start a fresh mute window once the previous one lapsed.
  mutedUntil = now + MUTE_WINDOW_MS
  consecutiveFailures = 0
  return true
}

export function createNotifier(deps: NotifyDeps) {
  return (run: ScheduleRun, schedule: Schedule): void => {
    if (!Notification.isSupported()) return
    const win = deps.getWindow()
    // A focused window is already showing the session that finished.
    if (win && !win.isDestroyed() && win.isFocused()) return
    if (shouldMute(run, Date.now())) return

    const success = run.status === 'succeeded'
    const title = success ? `定时任务完成 · ${schedule.name}` : `定时任务失败 · ${schedule.name}`
    const body = success
      ? (run.summary || '执行完成，点击查看结果')
      : (run.error || '执行失败，点击查看详情')

    const notification = new Notification({ title, body, silent: false })
    notification.on('click', () => {
      const current = deps.getWindow()
      if (current && !current.isDestroyed()) {
        if (current.isMinimized()) current.restore()
        current.show()
        current.focus()
        broadcast(current, EVT.scheduleOpen, { scheduleId: schedule.id, taskId: run.taskId ?? null })
      }
    })
    notification.on('close', () => alive.delete(notification))
    alive.add(notification)
    notification.show()
  }
}

/** Windows needs this to match the installer's AppUserModelID, or toasts drop. */
export function ensureAppUserModelId(): void {
  if (process.platform === 'win32') app.setAppUserModelId('com.oceanharness.workstation')
}