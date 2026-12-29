/**
 * Per-platform update mechanics. The update service only talks to this shape,
 * so adding Windows later means adding one entry here instead of branching on
 * `process.platform` throughout the download/install code.
 */

export type UpdateArch = 'arm64' | 'x64'

export interface UpdatePlatform {
  /** Backend `platform` value. */
  platform: string
  arch: UpdateArch
  /** Installer extension expected from the backend. */
  ext: string
  /** False when this OS has no update path yet. */
  supported: boolean
  /** Why updates are unavailable, shown in the settings panel. */
  reason: string
}

export function currentUpdatePlatform(): UpdatePlatform {
  const arch: UpdateArch = process.arch === 'arm64' ? 'arm64' : 'x64'
  if (process.platform === 'darwin') {
    return { platform: 'mac', arch, ext: 'dmg', supported: true, reason: '' }
  }
  if (process.platform === 'win32') {
    return {
      platform: 'win',
      arch,
      ext: 'exe',
      supported: false,
      reason: 'Windows 版本暂不支持自动更新，请在后台下载最新安装包手动安装。',
    }
  }
  return {
    platform: process.platform,
    arch,
    ext: '',
    supported: false,
    reason: '当前系统暂不支持自动更新。',
  }
}
