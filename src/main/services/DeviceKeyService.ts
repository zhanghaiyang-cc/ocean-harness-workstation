/**
 * Device identity for the workstation: a locally generated ECDSA P-256 key
 * pair plus the non-sensitive metadata the backend assigns on enrollment.
 *
 * The private key (PKCS8 PEM) is stored only in SecretStore (OS-encrypted).
 * `device.json` under the data dir carries no secret, so it is safe to read
 * from tests or diagnostics. Every authenticated backend call is signed with
 * this key: the backend accepts nothing from the workstation without it.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { hostname as osHostname, release as osRelease } from 'node:os'
import { join } from 'node:path'
import { JsonFile } from '../storage/JsonStore.ts'

export const DEVICE_KEY_SECRET = 'OH_DEVICE_PRIVATE_KEY'
export const DEVICE_KEY_ALG = 'ES256'
export const EMPTY_BODY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

export interface DeviceKeySecrets {
  has(key: string): boolean
  get(key: string): string | undefined
  set(key: string, value: string): void
  delete?(key: string): void
  available?(): boolean
}

export interface DeviceRecord {
  deviceId: string
  pubkeyB64: string
  deviceName: string
  enrolledAt: string
}

export interface DeviceSignatureHeaders {
  'X-OH-Device': string
  'X-OH-Timestamp': string
  'X-OH-Nonce': string
  'X-OH-Signature': string
}

export interface DeviceInfoPayload {
  deviceName: string
  platform: 'macos' | 'windows' | string
  model: string
  osVersion: string
  appVersion: string
  appVersionCode: number
  packageName: string
  certSha256: string
  installSha256: string
}

export interface DeviceKeyOptions {
  /** Test hooks; production reads Electron's app and the real process paths. */
  appVersion?: string
  appVersionCode?: number
  appPath?: string
  execPath?: string
  hostname?: string
  platform?: string
}

/** Canonical string signed for an authenticated API request (OH-REQ-V1). */
export function canonicalRequest(input: {
  method: string
  rawPath: string
  rawQuery: string
  deviceId: string
  timestamp: string
  nonce: string
  bodySha256: string
}): string {
  return [
    'OH-REQ-V1',
    (input.method || '').toUpperCase(),
    input.rawPath,
    input.rawQuery || '',
    input.deviceId,
    input.timestamp,
    input.nonce,
    input.bodySha256 || EMPTY_BODY_SHA256,
  ].join('\n')
}

/** Canonical string signed for device enrollment / device-token exchange. */
export function canonicalEnroll(input: {
  nonce: string
  pubkeyFingerprint: string
  client: string
  deviceId?: string
}): string {
  return ['OH-ENROLL-V1', input.nonce, input.pubkeyFingerprint, input.client, input.deviceId || ''].join('\n')
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function splitPathQuery(pathWithQuery: string): { rawPath: string; rawQuery: string } {
  const value = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`
  const index = value.indexOf('?')
  if (index < 0) return { rawPath: value, rawQuery: '' }
  return { rawPath: value.slice(0, index), rawQuery: value.slice(index + 1) }
}

function toBodyBuffer(body: Buffer | string | Uint8Array | undefined | null): Buffer {
  if (body === undefined || body === null) return Buffer.alloc(0)
  if (Buffer.isBuffer(body)) return body
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
}

function semverCode(version: string): number {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return 0
  const [major, minor, patch] = match.slice(1).map(Number)
  return major * 10000 + minor * 100 + patch
}

export class DeviceKeyService {
  private readonly secrets: DeviceKeySecrets
  private readonly file: JsonFile<{ device: DeviceRecord | null }>
  private readonly options: DeviceKeyOptions
  private clockOffsetSeconds = 0
  private cachedInfo: DeviceInfoPayload | null = null

  constructor(dataDir: string, secrets: DeviceKeySecrets, options: DeviceKeyOptions = {}) {
    this.secrets = secrets
    this.options = options
    this.file = new JsonFile<{ device: DeviceRecord | null }>(join(dataDir, 'device.json'), { device: null })
  }

  /** True when a private key exists in SecretStore. */
  hasKey(): boolean {
    return this.secrets.has(DEVICE_KEY_SECRET)
  }

  /** Non-sensitive device metadata, or null before enrollment completes. */
  device(): DeviceRecord | null {
    const stored = this.file.read().device
    if (!stored || !stored.deviceId) return null
    return stored
  }

  deviceId(): string {
    return this.device()?.deviceId ?? ''
  }

  deviceName(): string {
    const stored = this.device()
    if (stored?.deviceName) return stored.deviceName
    return this.options.hostname ?? osHostname()
  }

  /** True when this machine can sign as an already-enrolled device. */
  hasDevice(): boolean {
    return Boolean(this.deviceId() && this.hasKey())
  }

  /** Generate and persist a P-256 key pair when none exists yet. */
  ensureKeyPair(): { publicKeyB64: string; created: boolean } {
    if (this.hasKey()) {
      return { publicKeyB64: this.publicKeyB64(), created: false }
    }
    if (typeof this.secrets.available === 'function' && !this.secrets.available()) {
      throw new Error('系统安全存储不可用，无法安全保存设备密钥，请检查系统钥匙串后重试')
    }
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    // SecretStore.set itself refuses when safeStorage is unavailable; the explicit
    // check above also covers test doubles that do not implement set-time guards.
    this.secrets.set(DEVICE_KEY_SECRET, pem)
    const pubkeyB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    return { publicKeyB64: pubkeyB64, created: true }
  }

  private loadPrivateKey() {
    const pem = this.secrets.get(DEVICE_KEY_SECRET)
    if (!pem) throw new Error('本机设备密钥不存在，请重新登录并完成设备验证')
    try {
      return createPrivateKey(pem)
    } catch {
      throw new Error('本机设备密钥已损坏，请重新登录并完成设备验证')
    }
  }

  /** SPKI DER base64 of the device public key. */
  publicKeyB64(): string {
    const stored = this.device()
    // Derive from the private key when available so device.json can never drift
    // from the key that actually signs requests.
    if (this.hasKey()) {
      const publicKey = createPublicKey(this.loadPrivateKey())
      return publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    }
    if (stored?.pubkeyB64) return stored.pubkeyB64
    throw new Error('本机设备密钥不存在，请重新登录并完成设备验证')
  }

  /** SHA-256 hex of the SPKI DER public key (backend `pubkey_fp`). */
  pubkeyFingerprint(): string {
    return sha256Hex(Buffer.from(this.publicKeyB64(), 'base64'))
  }

  saveDevice(input: {
    deviceId: string
    pubkeyB64?: string
    deviceName?: string
    enrolledAt?: string
  }): DeviceRecord {
    const previous = this.device()
    const record: DeviceRecord = {
      deviceId: input.deviceId,
      pubkeyB64: input.pubkeyB64 || this.publicKeyB64(),
      deviceName: input.deviceName || previous?.deviceName || this.deviceName(),
      enrolledAt: input.enrolledAt || previous?.enrolledAt || new Date().toISOString(),
    }
    this.file.write({ device: record })
    this.file.flush()
    return record
  }

  /** Forget the enrolled device metadata (private key stays in SecretStore). */
  clearDevice(): void {
    this.file.write({ device: null })
    this.file.flush()
  }

  /**
   * Record the backend's clock so signature timestamps stay inside the ±300s
   * window even when the local clock drifts.
   */
  recordServerTime(serverTime: number | string | undefined | null): void {
    const value =
      typeof serverTime === 'string' && serverTime.trim() !== ''
        ? Number(serverTime)
        : typeof serverTime === 'number'
          ? serverTime
          : NaN
    if (!Number.isFinite(value) || value <= 0) return
    // Backend sends Unix seconds; tolerate milliseconds just in case.
    const seconds = value > 1e12 ? Math.floor(value / 1000) : Math.floor(value)
    this.clockOffsetSeconds = seconds - Math.floor(Date.now() / 1000)
  }

  clockOffset(): number {
    return this.clockOffsetSeconds
  }

  timestamp(): string {
    return String(Math.floor(Date.now() / 1000) + this.clockOffsetSeconds)
  }

  nonce(byteLength = 18): string {
    const size = Math.min(24, Math.max(16, Math.trunc(byteLength)))
    return randomBytes(size).toString('base64url')
  }

  private sign(message: string): string {
    const privateKey = this.loadPrivateKey()
    const signature = cryptoSign('sha256', Buffer.from(message, 'utf8'), {
      key: privateKey,
      dsaEncoding: 'der',
    })
    return signature.toString('base64')
  }

  /**
   * Sign one request and return the four X-OH-* headers.
   * `pathWithQuery` is the exact path+query sent on the wire (including /v1).
   */
  signRequest(
    method: string,
    pathWithQuery: string,
    body?: Buffer | string | Uint8Array | null,
  ): DeviceSignatureHeaders {
    const record = this.device()
    if (!record || !record.deviceId) {
      throw new Error('本机尚未完成设备入网，请重新登录并验证设备')
    }
    if (!this.hasKey()) {
      throw new Error('本机设备密钥不存在，请重新登录并完成设备验证')
    }
    const { rawPath, rawQuery } = splitPathQuery(pathWithQuery)
    const bodySha256 = body === undefined || body === null
      ? EMPTY_BODY_SHA256
      : sha256Hex(toBodyBuffer(body))
    const timestamp = this.timestamp()
    const nonce = this.nonce()
    const canonical = canonicalRequest({
      method,
      rawPath,
      rawQuery,
      deviceId: record.deviceId,
      timestamp,
      nonce,
      bodySha256,
    })
    return {
      'X-OH-Device': record.deviceId,
      'X-OH-Timestamp': timestamp,
      'X-OH-Nonce': nonce,
      'X-OH-Signature': `v1=${this.sign(canonical)}`,
    }
  }

  /** Sign an enrollment challenge; returns Base64 DER signature. */
  signEnroll(nonce: string, client = 'workstation', deviceId = ''): string {
    this.ensureKeyPair()
    const canonical = canonicalEnroll({
      nonce,
      pubkeyFingerprint: this.pubkeyFingerprint(),
      client,
      deviceId,
    })
    return this.sign(canonical)
  }

  /** Metadata sent to POST /device/register. */
  getDeviceInfo(): DeviceInfoPayload {
    if (this.cachedInfo) return { ...this.cachedInfo }
    const app = this.electronApp()
    const appVersion = this.options.appVersion ?? app.version ?? '0.0.0'
    const appVersionCode = this.options.appVersionCode ?? semverCode(appVersion)
    const execPath = this.options.execPath ?? process.execPath
    const appPath = this.options.appPath ?? app.appPath ?? ''
    const hostname = this.options.hostname ?? osHostname()
    let platform = this.options.platform ?? process.platform
    if (platform === 'darwin') platform = 'macos'
    else if (platform === 'win32') platform = 'windows'
    this.cachedInfo = {
      deviceName: hostname,
      platform,
      model: `${osRelease()} ${process.arch}`.trim(),
      osVersion: osRelease(),
      appVersion,
      appVersionCode,
      packageName: '',
      certSha256: '',
      installSha256: installFingerprint(execPath, appPath),
    }
    return { ...this.cachedInfo }
  }

  private electronApp(): { version?: string; appPath?: string } {
    try {
      // Lazy require keeps this module importable from pure Node tests.
      const electron = require('electron') as typeof import('electron')
      return {
        version: electron.app?.getVersion?.(),
        appPath: electron.app?.getAppPath?.(),
      }
    } catch {
      return {}
    }
  }
}

let cachedFingerprint: { key: string; value: string } | null = null

function hashFile(path: string): string | null {
  try {
    if (!path || !existsSync(path)) return null
    const info = statSync(path)
    if (!info.isFile()) return null
    const hash = createHash('sha256')
    hash.update(readFileSync(path))
    return hash.digest('hex')
  } catch {
    return null
  }
}

/**
 * Stable installation fingerprint: hash the running executable, plus the
 * application archive/directory entry when it is a real file (app.asar).
 */
function installFingerprint(execPath: string, appPath: string): string {
  const key = `${execPath}\u0000${appPath}`
  if (cachedFingerprint?.key === key) return cachedFingerprint.value
  const hash = createHash('sha256')
  const execHash = hashFile(execPath)
  if (execHash) hash.update(execHash, 'utf8')
  if (appPath && appPath !== execPath) {
    const appHash = hashFile(appPath)
    if (appHash) hash.update(appHash, 'utf8')
  }
  // Include path names only as a last-resort discriminator (e.g. dev runs where
  // app.getAppPath() is a directory and neither hash exists).
  if (!execHash) hash.update(execPath, 'utf8')
  const value = hash.digest('hex')
  cachedFingerprint = { key, value }
  return value
}

export { splitPathQuery }
