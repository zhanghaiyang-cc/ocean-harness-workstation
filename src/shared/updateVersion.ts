/**
 * Version arithmetic shared by the bootstrap loader, UpdateService and tests.
 *
 * A packaged app has two version layers: the installer version baked into
 * Info.plist, and an optional hot-update version living under userData/hot.
 * The effective version is whichever is newer.
 */

export interface ActiveHotInfo {
  versionCode: number
  versionName: string
  baseVersionCode: number
  minBaseVersionCode: number
  status: 'pending' | 'booting' | 'ok'
}

export interface HotUpdateDescriptor {
  minBaseVersionCode: number
}

export type UpdateMode = 'hot' | 'full'

/** major*10000 + minor*100 + patch — the rule the backend enforces. */
export function semverToCode(versionName: string): number | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(versionName.trim())
  if (!match) return null
  const [major, minor, patch] = match.slice(1).map(Number)
  return major * 10000 + minor * 100 + patch
}

export function effectiveVersion(
  baseVersionCode: number,
  baseVersionName: string,
  active: ActiveHotInfo | null,
): { versionCode: number; versionName: string } {
  if (active && active.versionCode > baseVersionCode) {
    return { versionCode: active.versionCode, versionName: active.versionName }
  }
  return { versionCode: baseVersionCode, versionName: baseVersionName }
}

/**
 * Whether the bootstrap may run the hot copy. A `booting` status means the
 * previous launch never reached ready, so this boot falls back to the built-in
 * copy instead of retrying the same broken package.
 */
export function canUseHotBoot(
  active: ActiveHotInfo | null,
  baseVersionCode: number,
  mainExists: boolean,
): boolean {
  if (!active) return false
  if (active.versionCode <= baseVersionCode) return false
  if (active.minBaseVersionCode > baseVersionCode) return false
  if (active.status === 'booting') return false
  return mainExists
}

export function chooseUpdateMode(input: {
  platform: string
  packaged: boolean
  baseVersionCode: number
  hot: HotUpdateDescriptor | null
}): UpdateMode {
  if (!input.packaged || input.platform !== 'mac' || !input.hot) return 'full'
  if (input.baseVersionCode < input.hot.minBaseVersionCode) return 'full'
  return 'hot'
}
