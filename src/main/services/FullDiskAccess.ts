import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Deep link into System Settings → Privacy & Security → Full Disk Access. */
export const FDA_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'

export interface FullDiskAccessStatus {
  supported: boolean
  granted: boolean
}

/**
 * Reading the user's TCC database is gated by Full Disk Access itself, so a
 * plain read probe doubles as the permission check without prompting.
 */
function tccDatabasePath(home: string = homedir()): string {
  return join(home, 'Library', 'Application Support', 'com.apple.TCC', 'TCC.db')
}

export function fullDiskAccessStatus(
  platform: string = process.platform,
  home: string = homedir(),
): FullDiskAccessStatus {
  if (platform !== 'darwin') return { supported: false, granted: false }
  try {
    accessSync(tccDatabasePath(home), constants.R_OK)
    return { supported: true, granted: true }
  } catch {
    return { supported: true, granted: false }
  }
}

export async function openFullDiskAccessSettings(platform: string = process.platform): Promise<void> {
  if (platform !== 'darwin') throw new Error('完全磁盘访问权限仅 macOS 可用')
  const { shell } = await import('electron')
  await shell.openExternal(FDA_SETTINGS_URL)
}
