/**
 * Phone-mode device presets and pure layout math for the built-in browser.
 *
 * The main process feeds these values to the Chrome DevTools Protocol
 * (Emulation / Network domains) so a pane can act like a real phone: mobile
 * viewport meta, touch events, coarse pointer, overlay scrollbars and a mobile
 * user agent. The renderer only uses the layout helpers to fit the emulated
 * screen into the panel and to keep the native view aligned with it.
 */

export interface DeviceUserAgentMeta {
  platform: string
  platformVersion: string
  architecture: string
  model: string
  mobile: boolean
}

export interface DevicePreset {
  id: string
  label: string
  /** CSS viewport in portrait orientation. */
  width: number
  height: number
  dpr: number
  /** UA template; `%s` is replaced with the Chromium version. */
  ua: string
  /** Value returned by `navigator.platform`. */
  platform: string
  uaMeta: DeviceUserAgentMeta
}

const IOS_UA_18 =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1'

const IOS_META: DeviceUserAgentMeta = {
  platform: 'iOS',
  platformVersion: '18.5',
  architecture: '',
  model: 'iPhone',
  mobile: true,
}

export const DEVICE_PRESETS: readonly DevicePreset[] = [
  {
    id: 'iphone-14',
    label: 'iPhone 14',
    width: 390,
    height: 844,
    dpr: 3,
    ua: IOS_UA_18,
    platform: 'iPhone',
    uaMeta: { ...IOS_META },
  },
  {
    id: 'iphone-14-pro-max',
    label: 'iPhone 14 Pro Max',
    width: 430,
    height: 932,
    dpr: 3,
    ua: IOS_UA_18,
    platform: 'iPhone',
    uaMeta: { ...IOS_META },
  },
  {
    id: 'iphone-se',
    label: 'iPhone SE',
    width: 375,
    height: 667,
    dpr: 2,
    ua: IOS_UA_18,
    platform: 'iPhone',
    uaMeta: { ...IOS_META },
  },
  {
    id: 'pixel-7',
    label: 'Pixel 7',
    width: 412,
    height: 915,
    dpr: 2.625,
    ua: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/%s Mobile Safari/537.36',
    platform: 'Linux armv8l',
    uaMeta: {
      platform: 'Android',
      platformVersion: '13',
      architecture: '',
      model: 'Pixel 7',
      mobile: true,
    },
  },
  {
    id: 'galaxy-s20-ultra',
    label: 'Samsung Galaxy S20 Ultra',
    width: 412,
    height: 915,
    dpr: 3.5,
    ua: 'Mozilla/5.0 (Linux; Android 13; SM-G981B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/%s Mobile Safari/537.36',
    platform: 'Linux armv8l',
    uaMeta: {
      platform: 'Android',
      platformVersion: '13',
      architecture: '',
      model: 'SM-G981B',
      mobile: true,
    },
  },
]

export const DEFAULT_DEVICE_ID = 'iphone-14'

export function findDevicePreset(id: string | null | undefined): DevicePreset | undefined {
  if (!id) return undefined
  return DEVICE_PRESETS.find((preset) => preset.id === id)
}

/**
 * Fill the UA template with the running Chromium version. The version is
 * shortened to `major.0.0.0` like Chrome's own reduced UA so it never lies
 * about a specific build.
 */
export function resolveUserAgent(preset: DevicePreset, chromeVersion: string): string {
  if (!preset.ua.includes('%s')) return preset.ua
  const major = String(chromeVersion ?? '').split('.')[0] || '120'
  return preset.ua.replace('%s', `${major}.0.0.0`)
}

export interface HolderSize {
  width: number
  height: number
}

export interface DeviceLayout {
  /** Visual scale applied to the emulated screen inside the pane (0.1–1). */
  scale: number
  deviceWidth: number
  deviceHeight: number
  displayWidth: number
  displayHeight: number
  /** Offset of the scaled screen inside the holder, centering it (floored). */
  offsetX: number
  offsetY: number
}

const MIN_SCALE = 0.1

/**
 * Fit the emulated screen into the holder without ever enlarging it: the
 * scale is floored to two decimals (matching the cached `lastScaleRef`
 * comparisons) and clamped to 10%. A holder with no size yet reports scale 1
 * so the first measurement cannot produce a degenerate view.
 */
export function computeDeviceLayout(
  preset: DevicePreset,
  landscape: boolean,
  holder: HolderSize,
): DeviceLayout {
  const deviceWidth = landscape ? preset.height : preset.width
  const deviceHeight = landscape ? preset.width : preset.height
  const hw = Math.max(0, holder?.width ?? 0)
  const hh = Math.max(0, holder?.height ?? 0)
  let scale = 1
  if (hw > 0 && hh > 0) {
    const raw = Math.min(1, hw / deviceWidth, hh / deviceHeight)
    scale = Math.min(1, Math.max(MIN_SCALE, Math.floor(raw * 100) / 100))
  }
  const displayWidth = Math.max(1, Math.round(deviceWidth * scale))
  const displayHeight = Math.max(1, Math.round(deviceHeight * scale))
  const offsetX = Math.max(0, Math.floor((hw - displayWidth) / 2))
  const offsetY = Math.max(0, Math.floor((hh - displayHeight) / 2))
  return { scale, deviceWidth, deviceHeight, displayWidth, displayHeight, offsetX, offsetY }
}

/** `Emulation.setDeviceMetricsOverride` parameters for one preset. */
export function buildDeviceMetrics(
  preset: DevicePreset,
  landscape: boolean,
  scale: number,
): Record<string, unknown> {
  const width = landscape ? preset.height : preset.width
  const height = landscape ? preset.width : preset.height
  return {
    width,
    height,
    deviceScaleFactor: preset.dpr,
    mobile: true,
    scale: Number.isFinite(scale) ? scale : 1,
    screenWidth: width,
    screenHeight: height,
    positionX: 0,
    positionY: 0,
    // Keep the native view at the bounds the renderer reports; only the page
    // inside is scaled (DevTools passes the same flag).
    dontSetVisibleSize: true,
    screenOrientation: landscape
      ? { type: 'landscapePrimary', angle: 90 }
      : { type: 'portraitPrimary', angle: 0 },
  }
}

export interface DeviceConfig {
  presetId: string
  landscape?: boolean
  /** Fit scale reported by the renderer; defaults to 1. */
  scale?: number
  /** Reload the page after applying (used when crossing desktop ↔ phone). */
  reload?: boolean
}

const MIN_CONFIG_SCALE = 0.1

/**
 * Validate a device request coming over IPC. Returns `null` when the input is
 * literally `null` (the caller means "turn phone mode off"), `undefined` when
 * the payload is malformed or names an unknown preset, or a normalized
 * `DeviceConfig` otherwise. Scale is clamped to [0.1, 1] and rounded to two
 * decimals, matching `computeDeviceLayout`.
 */
export function parseDeviceRequest(input: unknown): DeviceConfig | null | undefined {
  if (input === null) return null
  if (!input || typeof input !== 'object') return undefined
  const raw = input as Record<string, unknown>
  const presetId = typeof raw.presetId === 'string' ? raw.presetId : ''
  if (!findDevicePreset(presetId)) return undefined
  const landscape = raw.landscape === true
  const scaleIn = typeof raw.scale === 'number' && Number.isFinite(raw.scale) ? raw.scale : 1
  const scale = Math.min(1, Math.max(MIN_CONFIG_SCALE, Math.round(scaleIn * 100) / 100))
  return { presetId, landscape, scale, reload: raw.reload === true }
}

/** Which parts of a device config require a CDP round trip (scale is derived). */
export function deviceKeyOf(device: DeviceConfig | null | undefined): string {
  if (!device) return ''
  return `${device.presetId}|${device.landscape === true ? 1 : 0}`
}

/** Same preset and orientation; scale changes are handled separately. */
export function sameDevice(
  a: DeviceConfig | null | undefined,
  b: DeviceConfig | null | undefined,
): boolean {
  return deviceKeyOf(a) === deviceKeyOf(b)
}
