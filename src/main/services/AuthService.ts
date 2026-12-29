/**
 * Backend authentication for the workstation.
 *
 * Only the device flow is supported: the account password authenticates the
 * user, and a locally generated P-256 device key signs every subsequent
 * request. A fresh device must verify an email code before enrolling; a known
 * device signs the login challenge directly. Tokens live only in SecretStore:
 * - `WORKSTATION_BACKEND_API_KEY` holds the short-lived access token
 * - `WORKSTATION_REFRESH_TOKEN` holds the rotating refresh token
 * `auth.json` carries the non-secret profile, including `mode: 'device'`.
 */
import { join } from 'node:path'
import type { AppSettings, ProviderSetting } from '../../shared/types.ts'
import { BACKEND_BASE_URL } from '../../shared/backend.ts'
import { JsonFile } from '../storage/JsonStore.ts'
import type { SecretStore } from './SecretStore.ts'
import type { SettingsService } from './SettingsService.ts'
import { BackendClient, BackendHttpError, isSessionInvalidMessage } from './BackendClient.ts'
import { DeviceKeyService } from './DeviceKeyService.ts'
import { fetchBackendModels, managedProvider, normalizeBackendBase } from './BackendModels.ts'

export const BACKEND_KEY_ENV = 'WORKSTATION_BACKEND_API_KEY'
export const REFRESH_TOKEN_ENV = 'WORKSTATION_REFRESH_TOKEN'
/** Refresh the access token when fewer than 5 minutes remain. */
export const ACCOUNT_REFRESH_THRESHOLD_MS = 5 * 60 * 1000

export type AuthMode = 'device' | 'account' | 'key'

export interface AuthProfile {
  userId: string
  /** Terminal-user basic_info.name; empty until the user fills it in. */
  name: string
  apiKeyId: string
  apiKeyName: string
  backendBase: string
  loggedInAt: number
  /** New profiles always carry 'device'; older values only exist on disk. */
  mode?: AuthMode
  nickname?: string
  email?: string
  phone?: string
  expiresAt?: string
  refreshExpiresAt?: string
  deviceId?: string
}

interface AuthFile {
  profile: AuthProfile | null
}

export interface LoginResult {
  status: 'ok'
  profile: AuthProfile
  modelCount: number
}

export interface EnrollRequiredResult {
  status: 'enroll_required'
  enrollId: string
  emailHint: string
  expiresAt?: string
}

export type AccountLoginOutcome = LoginResult | EnrollRequiredResult

interface AccountUser {
  userId: string
  nickname?: string
  email?: string
  phone?: string
}

interface DeviceOut {
  id: string
  deviceName?: string
  platform?: string
  [key: string]: unknown
}

interface TokenPairResponse {
  token?: string
  expiresAt?: string
  accessToken?: string
  accessExpiresAt?: string
  refreshToken?: string
  refreshExpiresAt?: string
  user?: AccountUser
  device?: DeviceOut
  serverTime?: number
}

interface RefreshResponse {
  token?: string
  expiresAt?: string
  accessToken?: string
  accessExpiresAt?: string
  refreshToken?: string
  refreshExpiresAt?: string
}

interface DeviceLoginResponse {
  knownDevice?: boolean
  challengeId?: string
  nonce?: string
  expiresAt?: string
  serverTime?: number
  deviceId?: string
  user?: AccountUser
  enrollId?: string
  emailHint?: string
}

interface DeviceChallengeResponse {
  challengeId: string
  nonce: string
  expiresAt?: string
  serverTime?: number
  client?: string
}

interface RegisterResponse {
  enrollRequired?: boolean
  enrollId?: string
  expiresAt?: string
  serverTime?: number
  user?: AccountUser
  token?: string
  accessToken?: string
}

export interface DeviceRecordView {
  id: string
  client?: string
  platform?: string
  deviceName?: string
  model?: string
  osVersion?: string
  appVersion?: string
  appVersionCode?: number
  packageName?: string
  certSha256?: string
  installSha256?: string
  installHashMatch?: boolean
  attestationLevel?: string
  attestationStatus?: string
  riskLevel?: string
  riskFlags?: string[]
  status?: string
  lastSeenAt?: string | null
  lastIp?: string | null
  createdAt?: string | null
  current?: boolean
}

export interface DeviceListView {
  items: DeviceRecordView[]
  total: number
}

export interface DeviceEventView {
  id: string
  deviceId?: string | null
  kind: string
  title: string
  body?: string
  read?: boolean
  createdAt?: string
}

export interface DeviceEventsView {
  items: DeviceEventView[]
}

export interface AuthServiceOptions {
  deviceKey?: DeviceKeyService
  client?: BackendClient
  fetch?: typeof fetch
}

export interface AuthRelayBridge {
  baseUrl: () => string | undefined
  ready?: () => Promise<string | undefined>
}

function backendRootOf(raw: string): string {
  let trimmed = (raw || '').trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/open/v1')) trimmed = trimmed.slice(0, -'/open/v1'.length)
  else if (trimmed.endsWith('/v1')) trimmed = trimmed.slice(0, -'/v1'.length)
  return trimmed.replace(/\/+$/, '')
}

export class AuthService {
  private readonly file: JsonFile<AuthFile>
  private readonly settings: SettingsService
  private readonly secrets: SecretStore
  private readonly backendBase: string
  readonly deviceKey: DeviceKeyService
  readonly backendClient: BackendClient
  private refreshing: Promise<RefreshResponse | null> | null = null
  private relay: AuthRelayBridge | null = null
  private readonly sessionListeners = new Set<(profile: AuthProfile | null) => void>()

  constructor(
    dataDir: string,
    settings: SettingsService,
    secrets: SecretStore,
    backendBase: string = BACKEND_BASE_URL,
    options: AuthServiceOptions = {},
  ) {
    this.file = new JsonFile<AuthFile>(join(dataDir, 'auth.json'), { profile: null })
    this.settings = settings
    this.secrets = secrets
    this.backendBase = backendBase
    this.deviceKey = options.deviceKey ?? new DeviceKeyService(dataDir, secrets)
    this.backendClient = options.client ?? new BackendClient({
      deviceKey: this.deviceKey,
      getAccessToken: () => this.secrets.get(BACKEND_KEY_ENV),
      accountRefresh: () => this.accountRefresh(),
      onAuthExpired: () => this.handleAuthExpired(),
      ...(options.fetch ? { fetchImpl: options.fetch } : {}),
    })
  }

  /** Wire the local relay so managed providers point at its base URL. */
  setRelay(relay: AuthRelayBridge): void {
    this.relay = relay
  }

  /** Subscribe to sign-in/sign-out transitions (used to rotate relay tokens). */
  onSessionChange(listener: (profile: AuthProfile | null) => void): () => void {
    this.sessionListeners.add(listener)
    return () => {
      this.sessionListeners.delete(listener)
    }
  }

  private emitSession(profile: AuthProfile | null): void {
    for (const listener of [...this.sessionListeners]) {
      try {
        listener(profile)
      } catch {
        /* listeners are best-effort */
      }
    }
  }

  /** Logged-in profile, or null when signed out (or the stored credential vanished). */
  status(): AuthProfile | null {
    if (!this.secrets.has(BACKEND_KEY_ENV)) return null
    const profile = this.file.read().profile
    if (!profile) return null
    // Legacy raw-key profiles are no longer valid: the workstation only signs in
    // through the device flow.
    if (profile.mode !== 'device') return null
    return profile
  }

  /** Raw access token (only for internal/legacy callers; prefer backendClient). */
  accessToken(): string | undefined {
    return this.secrets.get(BACKEND_KEY_ENV)
  }

  refreshToken(): string | undefined {
    return this.secrets.get(REFRESH_TOKEN_ENV)
  }

  /** Access token while signed in. */
  credential(): string | undefined {
    if (!this.status()) return undefined
    return this.secrets.get(BACKEND_KEY_ENV)
  }

  /** Backend root without /v1 or /open/v1. */
  backendRoot(): string {
    return backendRootOf(this.status()?.backendBase || this.backendBase)
  }

  /** Backend API base including /v1. */
  apiBase(): string {
    return normalizeBackendBase(this.status()?.backendBase || this.backendBase)
  }

  async sendCode(
    email: string,
    scene: 'register' | 'reset_password' | 'device_enroll',
  ): Promise<{ sent: boolean; cooldownSeconds: number }> {
    const result = await this.accountPublicRequest<{
      sent?: boolean
      cooldownSeconds?: number
      cooldown_seconds?: number
    }>('/auth/code', { email: email.trim(), scene })
    return {
      sent: result.sent ?? true,
      cooldownSeconds: result.cooldownSeconds ?? result.cooldown_seconds ?? 60,
    }
  }

  async resetPassword(email: string, code: string, newPassword: string): Promise<{ ok: boolean }> {
    return this.accountPublicRequest('/auth/password/reset', {
      email: email.trim(),
      code: code.trim(),
      newPassword,
    })
  }

  async accountRegister(input: {
    email: string
    code: string
    password: string
    nickname?: string
  }): Promise<LoginResult> {
    const result = await this.accountPublicRequest<RegisterResponse>('/auth/register', {
      email: input.email.trim(),
      code: input.code.trim(),
      password: input.password,
      nickname: input.nickname?.trim() ?? '',
      client: 'workstation',
    })
    this.recordServerTime(result)
    if (result.enrollRequired && result.enrollId) {
      return this.completeDeviceEnroll(result.enrollId, '')
    }
    if (result.accessToken || result.token) {
      return this.completeLogin(result as TokenPairResponse, result.user)
    }
    throw new Error('服务器未返回设备入网信息')
  }

  /**
   * Password login:
   * - known device: sign the challenge with the local key and exchange it for
   *   tokens directly (no email code needed);
   * - unknown device: return `enroll_required` so the UI can collect the email
   *   verification code and call `completeDeviceEnroll`.
   */
  async accountLogin(account: string, password: string): Promise<AccountLoginOutcome> {
    const localDeviceId = this.deviceKey.hasKey() && this.deviceKey.deviceId()
      ? this.deviceKey.deviceId()
      : ''
    const result = await this.accountPublicRequest<DeviceLoginResponse>('/device/login', {
      account: account.trim(),
      password,
      client: 'workstation',
      ...(localDeviceId ? { deviceId: localDeviceId } : {}),
    })
    this.recordServerTime(result)
    if (result.knownDevice) {
      const challengeId = result.challengeId || ''
      const nonce = result.nonce || ''
      const deviceId = result.deviceId || localDeviceId
      if (!challengeId || !nonce || !deviceId) {
        throw new Error('服务器返回的登录挑战不完整')
      }
      if (!this.deviceKey.hasKey() || this.deviceKey.deviceId() !== deviceId) {
        throw new Error('本机设备密钥与已登记设备不匹配，请重新验证设备')
      }
      const signature = this.deviceKey.signEnroll(nonce, 'workstation', deviceId)
      const tokens = await this.accountPublicRequest<TokenPairResponse>('/device/token', {
        challengeId,
        deviceId,
        signature,
      })
      this.recordServerTime(tokens)
      this.deviceKey.saveDevice({
        deviceId: tokens.device?.id ?? deviceId,
        pubkeyB64: this.deviceKey.publicKeyB64(),
        deviceName: tokens.device?.deviceName || this.deviceKey.deviceName(),
        enrolledAt: this.deviceKey.device()?.enrolledAt,
      })
      return this.completeLogin(tokens, result.user)
    }
    if (!result.enrollId) throw new Error('服务器未返回设备验证会话')
    return {
      status: 'enroll_required',
      enrollId: result.enrollId,
      emailHint: result.emailHint ?? '',
      expiresAt: result.expiresAt,
    }
  }

  /** Send the new-device email verification code for an enroll session. */
  async sendDeviceCode(enrollId: string): Promise<{ sent: boolean; cooldownSeconds: number }> {
    const result = await this.accountPublicRequest<{
      sent?: boolean
      cooldownSeconds?: number
      cooldown_seconds?: number
    }>('/device/code', { enrollId: enrollId.trim() })
    return {
      sent: result.sent ?? true,
      cooldownSeconds: result.cooldownSeconds ?? result.cooldown_seconds ?? 60,
    }
  }

  /**
   * Exchange an enroll session (+ email code, empty for registration) for a
   * device challenge, generate/save the local key if needed, register the
   * device and finish signing in.
   */
  async completeDeviceEnroll(enrollId: string, code: string): Promise<LoginResult> {
    const challenge = await this.accountPublicRequest<DeviceChallengeResponse>('/device/challenge', {
      enrollId: enrollId.trim(),
      code: code.trim(),
    })
    this.recordServerTime(challenge)
    if (!challenge.challengeId || !challenge.nonce) throw new Error('服务器返回的设备挑战不完整')
    this.deviceKey.ensureKeyPair()
    const pubkey = this.deviceKey.publicKeyB64()
    const client = challenge.client || 'workstation'
    // Registration signs with an empty deviceId; /device/token signs with the
    // registered id instead.
    const signature = this.deviceKey.signEnroll(challenge.nonce, client, '')
    const info = this.deviceKey.getDeviceInfo()
    const tokens = await this.accountPublicRequest<TokenPairResponse>('/device/register', {
      challengeId: challenge.challengeId,
      pubkey,
      keyAlg: 'ES256',
      signature,
      device: info,
      attestationChain: [],
    })
    this.recordServerTime(tokens)
    const device = tokens.device
    if (!device?.id) throw new Error('服务器未返回设备信息')
    this.deviceKey.saveDevice({
      deviceId: device.id,
      pubkeyB64: pubkey,
      deviceName: device.deviceName || info.deviceName,
      enrolledAt: new Date().toISOString(),
    })
    return this.completeLogin(tokens)
  }

  async changePassword(oldPassword: string, newPassword: string): Promise<{ ok: boolean }> {
    if (!this.status()) throw new Error('请先登录工作站')
    const result = await this.accountSigned<{ ok: boolean }>('/auth/password', {
      method: 'POST',
      json: { oldPassword, newPassword },
    })
    // The backend revoked every token for this account; drop local state too.
    this.logout()
    return result
  }

  async sendCancelCode(): Promise<{ sent: boolean; cooldownSeconds: number }> {
    if (!this.status()) throw new Error('请先登录工作站')
    const result = await this.accountSigned<{
      sent?: boolean
      cooldownSeconds?: number
      cooldown_seconds?: number
    }>('/auth/cancel/code', { method: 'POST' })
    return {
      sent: result.sent ?? true,
      cooldownSeconds: result.cooldownSeconds ?? result.cooldown_seconds ?? 60,
    }
  }

  async cancelAccount(code: string): Promise<{ ok: boolean }> {
    if (!this.status()) throw new Error('请先登录工作站')
    const result = await this.accountSigned<{ ok: boolean }>('/auth/cancel', {
      method: 'POST',
      json: { code: code.trim() },
    })
    this.logout()
    return result
  }

  /** Rotate the access/refresh pair using the refresh token + device signature. */
  async accountRefresh(): Promise<RefreshResponse | null> {
    if (this.refreshing) return this.refreshing
    const task = (async (): Promise<RefreshResponse | null> => {
      const profile = this.status()
      const refresh = this.secrets.get(REFRESH_TOKEN_ENV)
      if (!profile || !refresh) return null
      if (!this.deviceKey.hasDevice()) return null
      try {
        const result = await this.backendClient.backendRequest<RefreshResponse>(
          this.backendRoot(),
          '/account/v1/auth/refresh',
          {
            method: 'POST',
            json: { client: 'workstation' },
            bearerToken: refresh,
            skipRefresh: true,
            timeoutMs: 12000,
          },
        )
        const access = result?.accessToken || result?.token
        if (!access) return null
        this.secrets.set(BACKEND_KEY_ENV, access)
        if (result.refreshToken) this.secrets.set(REFRESH_TOKEN_ENV, result.refreshToken)
        const updated: AuthProfile = {
          ...profile,
          expiresAt: result.accessExpiresAt || result.expiresAt || profile.expiresAt || '',
          ...(result.refreshExpiresAt ? { refreshExpiresAt: result.refreshExpiresAt } : {}),
        }
        this.file.write({ profile: updated })
        this.file.flush()
        return result
      } catch (error) {
        // Explicit rejection (refresh_reused / expired token / blocked account)
        // means the session is gone; network, timeout and 5xx errors keep the
        // stored credentials and are rethrown for the caller to surface.
        if (
          error instanceof BackendHttpError &&
          (error.status === 403 ||
            (error.status === 401 && isSessionInvalidMessage(error.detail || '')))
        ) {
          return null
        }
        throw error
      }
    })()
    this.refreshing = task.finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  async accountMe(): Promise<{ profile: AuthProfile | null }> {
    const profile = this.status()
    if (!profile) return { profile: null }
    try {
      const me = await this.accountSigned<{
        userId: string
        nickname?: string
        email?: string
        phone?: string
        expiresAt?: string
        deviceId?: string
      }>('/auth/me', { method: 'GET' })
      const updated: AuthProfile = {
        ...profile,
        userId: me.userId || profile.userId,
        name: me.nickname ?? profile.name,
        nickname: me.nickname ?? profile.nickname,
        email: me.email ?? profile.email,
        phone: me.phone ?? profile.phone,
        expiresAt: me.expiresAt || profile.expiresAt,
        deviceId: me.deviceId || profile.deviceId,
      }
      this.file.write({ profile: updated })
      this.file.flush()
      return { profile: updated }
    } catch (error) {
      if (error instanceof AuthHttpError && (error.status === 401 || error.status === 403)) {
        this.handleAuthExpired()
        return { profile: null }
      }
      return { profile }
    }
  }

  /**
   * Sign out locally and ask the backend to revoke the token family. The device
   * private key and `device.json` are intentionally kept so the next login is a
   * known-device login without an email code.
   */
  logout(): void {
    const profile = this.status()
    const token = this.secrets.get(BACKEND_KEY_ENV)
    const root = backendRootOf(profile?.backendBase || this.backendBase)
    this.clearLocalSession()
    if (profile && token) {
      // Best effort server-side revocation; local state is cleared either way.
      void this.backendClient
        .backendRequest(root, '/account/v1/auth/logout', {
          method: 'POST',
          bearerToken: token,
          skipRefresh: true,
          timeoutMs: 5000,
        })
        .catch(() => undefined)
    }
  }

  /** Auth-expired callback from BackendClient: clear local state, no server call. */
  handleAuthExpired(): void {
    const hadSession = Boolean(
      this.file.read().profile ||
        this.secrets.has(BACKEND_KEY_ENV) ||
        this.secrets.has(REFRESH_TOKEN_ENV),
    )
    this.clearLocalSession()
    if (!hadSession) return
  }

  private clearLocalSession(): void {
    const hadProfile = this.file.read().profile !== null
    const hadTokens = this.secrets.has(BACKEND_KEY_ENV) || this.secrets.has(REFRESH_TOKEN_ENV)
    this.secrets.delete(BACKEND_KEY_ENV)
    this.secrets.delete(REFRESH_TOKEN_ENV)
    const current = this.settings.read()
    const wasManagedDefault = current.defaultModel?.provider === 'ocean-harness'
    this.settings.write({
      ...current,
      providers: current.providers.filter((provider) => !provider.managed),
      defaultModel: wasManagedDefault ? null : current.defaultModel,
    })
    this.file.write({ profile: null })
    this.file.flush()
    if (hadProfile || hadTokens) this.emitSession(null)
  }

  /**
   * Re-read the profile and the authorized model list from the backend at
   * startup so models added there show up without re-entering credentials.
   * Near-expiry access tokens are rotated first; explicit 401/403 rejections
   * sign out while network failures throw and leave the stored session intact.
   */
  async refresh(): Promise<{ profile: AuthProfile | null; modelsChanged: boolean }> {
    let profile = this.status()
    if (!profile) return { profile: null, modelsChanged: false }

    if (this.needsRefresh(profile)) {
      const rotated = await this.rotateSession()
      if (!rotated) {
        this.handleAuthExpired()
        return { profile: null, modelsChanged: false }
      }
      // Pick up the rotated expiry; the stale snapshot would otherwise be
      // written back below and trigger a second rotation in the same call.
      profile = this.status() ?? profile
    }

    const apiBase = normalizeBackendBase(profile.backendBase || this.backendBase)
    let me: MeResponse | null = null
    try {
      me = await this.fetchMe(apiBase)
    } catch (error) {
      if (error instanceof AuthHttpError && (error.status === 401 || error.status === 403)) {
        this.handleAuthExpired()
        return { profile: null, modelsChanged: false }
      }
    }

    let updated = profile
    if (me) {
      updated = {
        ...profile,
        name: me.name ?? profile.name,
        apiKeyId: me.apiKeyId ?? profile.apiKeyId,
        apiKeyName: me.apiKeyName ?? profile.apiKeyName,
        nickname: me.nickname ?? profile.nickname,
        email: me.email ?? profile.email,
        phone: me.phone ?? profile.phone,
        expiresAt: me.expiresAt || profile.expiresAt,
      }
      this.file.write({ profile: updated })
      this.file.flush()
      if (this.needsRefresh(updated)) {
        const rotated = await this.rotateSession()
        if (!rotated) {
          this.handleAuthExpired()
          return { profile: null, modelsChanged: false }
        }
        updated = this.status() ?? updated
      }
    }

    let models: Awaited<ReturnType<typeof fetchBackendModels>> | null = null
    try {
      models = await fetchBackendModels(this.backendClient, apiBase)
    } catch {
      // Keep the stored snapshot on network errors.
    }

    let modelsChanged = false
    if (models && models.length > 0) {
      const current = this.settings.read()
      const managed = current.providers.find((provider) => provider.managed)
      const relayBase = await this.relayBase()
      const expectedURL = relayBase
        ? relayBase.replace(/\/+$/, '')
        : normalizeBackendBase(profile.backendBase)
      // Vision flags ride along, so a model toggled to accept images in admin
      // must refresh even when the id list is unchanged.
      const nextVision = models.filter((model) => model.vision === true).map((model) => model.id).sort()
      const prevVision = [...(managed?.visionModels ?? [])].sort()
      const sameOrder =
        managed?.models?.length === models.length &&
        managed.models.every((id, index) => id === models[index].id) &&
        nextVision.length === prevVision.length &&
        nextVision.every((id, index) => id === prevVision[index]) &&
        managed?.baseURL === expectedURL &&
        managed?.apiKeyEnv === BACKEND_KEY_ENV
      if (!sameOrder) {
        this.settings.write({
          ...current,
          providers: [
            ...current.providers.filter((provider) => !provider.managed),
            managedProvider(
              profile.backendBase,
              models,
              managed,
              relayBase ? { baseURL: relayBase } : undefined,
            ),
          ],
        })
        modelsChanged = true
      }
    }

    return { profile: updated, modelsChanged }
  }

  /** Rotation for refresh(): transport failures keep the session and surface a readable error. */
  private async rotateSession(): Promise<RefreshResponse | null> {
    try {
      return await this.accountRefresh()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`无法连接服务器：${detail}`)
    }
  }

  // ---- device management / collaboration ticket ----------------------------

  async devicesList(): Promise<DeviceListView> {
    return this.accountSigned<DeviceListView>('/devices', { method: 'GET' })
  }

  async devicesRevoke(deviceId: string): Promise<{ ok: boolean; deviceId: string }> {
    return this.accountSigned<{ ok: boolean; deviceId: string }>(
      `/devices/${encodeURIComponent(deviceId)}`,
      { method: 'DELETE' },
    )
  }

  async devicesEvents(limit = 50): Promise<DeviceEventsView> {
    const clamped = Math.max(1, Math.min(100, Math.trunc(limit) || 50))
    return this.accountSigned<DeviceEventsView>(`/devices/events?limit=${clamped}`, { method: 'GET' })
  }

  async devicesRead(): Promise<{ ok: boolean }> {
    return this.accountSigned<{ ok: boolean }>('/devices/read', { method: 'POST' })
  }

  async wsTicket(): Promise<{ ticket: string; expiresAt?: string }> {
    // The endpoint declares no body; sending `{}` made strict signature
    // checks hash an empty body and reject the request.
    return this.accountSigned<{ ticket: string; expiresAt?: string }>('/ws-ticket', {
      method: 'POST',
    })
  }

  private needsRefresh(profile: AuthProfile): boolean {
    if (!profile.expiresAt) return false
    const expires = Date.parse(profile.expiresAt)
    if (!Number.isFinite(expires)) return false
    return expires - Date.now() < ACCOUNT_REFRESH_THRESHOLD_MS
  }

  private async relayBase(): Promise<string | undefined> {
    if (!this.relay) return undefined
    try {
      const ready = await this.relay.ready?.()
      return ready ?? this.relay.baseUrl()
    } catch {
      return this.relay.baseUrl()
    }
  }

  /** Rebuild the settings provider list around the new authorized catalog. */
  private applyModels(base: string, models: Awaited<ReturnType<typeof fetchBackendModels>>, relayBase?: string): void {
    const current = this.settings.read()
    const custom = current.providers.filter((provider) => !provider.managed)
    const providers: ProviderSetting[] = [
      ...custom,
      managedProvider(base, models, undefined, relayBase ? { baseURL: relayBase } : undefined),
    ]
    const next: AppSettings = {
      ...current,
      backendBase: base,
      providers,
    }
    const managedDefault = providers.find((provider) => provider.managed)?.id
    this.settings.write({
      ...next,
      defaultModel:
        current.defaultModel ??
        (managedDefault ? { provider: managedDefault, model: models[0].id } : null),
    })
  }

  private recordServerTime(value: unknown): void {
    if (!value || typeof value !== 'object') return
    const record = value as { serverTime?: unknown }
    if (typeof record.serverTime === 'number' || typeof record.serverTime === 'string') {
      this.deviceKey.recordServerTime(record.serverTime as number | string)
    }
  }

  private async completeLogin(auth: TokenPairResponse, fallbackUser?: AccountUser): Promise<LoginResult> {
    const access = auth.accessToken || auth.token || ''
    if (!access) throw new Error('服务器未返回登录凭证')
    const base = normalizeBackendBase(this.backendBase)
    this.secrets.set(BACKEND_KEY_ENV, access)
    if (auth.refreshToken) this.secrets.set(REFRESH_TOKEN_ENV, auth.refreshToken)
    try {
      const me = await this.fetchMe(base, true)
      const models = await fetchBackendModels(this.backendClient, base)
      if (models.length === 0) throw new Error('该账号在后台没有授权任何模型')

      const relayBase = await this.relayBase()
      this.applyModels(base, models, relayBase)

      const user = auth.user ?? fallbackUser
      const nickname = user?.nickname ?? ''
      const existing = this.file.read().profile
      const profile: AuthProfile = {
        userId: user?.userId ?? me.userId,
        name: nickname || me.name || '',
        apiKeyId: me.apiKeyId ?? '',
        apiKeyName: me.apiKeyName ?? '',
        backendBase: base,
        loggedInAt: Date.now(),
        mode: 'device',
        nickname,
        email: user?.email ?? me.email ?? '',
        phone: user?.phone ?? me.phone ?? '',
        expiresAt: auth.accessExpiresAt || auth.expiresAt || me.expiresAt || '',
        ...(auth.refreshExpiresAt ? { refreshExpiresAt: auth.refreshExpiresAt } : {}),
        deviceId: auth.device?.id || existing?.deviceId || this.deviceKey.deviceId() || undefined,
      }
      this.file.write({ profile })
      this.file.flush()
      this.emitSession(profile)
      return { status: 'ok', profile, modelCount: models.length }
    } catch (error) {
      // Never leave half-issued tokens behind when catalog fetch fails.
      this.secrets.delete(BACKEND_KEY_ENV)
      this.secrets.delete(REFRESH_TOKEN_ENV)
      throw error
    }
  }

  private async fetchMe(apiBase: string, skipRefresh = false): Promise<MeResponse> {
    let body: MeResponse
    try {
      body = await this.backendClient.backendRequest<MeResponse>(apiBase, '/me', {
        method: 'GET',
        ...(skipRefresh ? { skipRefresh: true } : {}),
      })
    } catch (error) {
      if (error instanceof AuthHttpError) throw error
      if (error instanceof BackendHttpError) {
        if (error.status === 401) throw new AuthHttpError(401, '登录已失效或凭证无效')
        if (error.status === 403) throw new AuthHttpError(403, error.detail || '该账号未开启工作站权限')
        throw new AuthHttpError(error.status, error.detail || `登录失败 (${error.status})`)
      }
      throw new Error(`无法连接服务器：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!body?.userId) throw new Error('服务器未返回用户身份')
    return body
  }

  private mapAccountError(error: unknown): Error {
    if (error instanceof AuthHttpError) return error
    if (error instanceof BackendHttpError) {
      if (error.status === 426) {
        const detail = error.detail || '客户端版本过低，请升级到最新版本'
        return new AuthHttpError(426, detail.includes('升级') ? detail : `${detail}（请升级工作站）`)
      }
      return new AuthHttpError(error.status, error.detail || `请求失败 (${error.status})`)
    }
    if (error instanceof Error && error.message === '请先登录工作站') return error
    return new Error(`无法连接服务器：${error instanceof Error ? error.message : String(error)}`)
  }

  /** Unauthenticated account endpoint (code/register/device login/enroll...). */
  private async accountPublicRequest<T>(
    path: string,
    body?: unknown,
    method: 'GET' | 'POST' = 'POST',
  ): Promise<T> {
    let result: T
    try {
      result = await this.backendClient.backendRequest<T>(this.backendRoot(), `/account/v1${path}`, {
        method,
        ...(body !== undefined ? { json: body } : {}),
        signed: false,
        auth: false,
        timeoutMs: 12000,
      })
    } catch (error) {
      throw this.mapAccountError(error)
    }
    this.recordServerTime(result)
    return result
  }

  /** Signed account endpoint (me/devices/logout/password/refresh/ws-ticket). */
  private async accountSigned<T>(
    path: string,
    options: {
      method?: string
      json?: unknown
      body?: BodyInit | Buffer | Uint8Array | string | null
      skipRefresh?: boolean
      timeoutMs?: number
    } = {},
  ): Promise<T> {
    try {
      return await this.backendClient.backendRequest<T>(this.backendRoot(), `/account/v1${path}`, {
        method: options.method ?? 'POST',
        ...(options.json !== undefined ? { json: options.json } : {}),
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(options.skipRefresh !== undefined ? { skipRefresh: options.skipRefresh } : {}),
        timeoutMs: options.timeoutMs ?? 12000,
      })
    } catch (error) {
      if (
        error instanceof BackendHttpError &&
        error.status === 403 &&
        (error.detail || '').includes('当前账号不存在')
      ) {
        this.handleAuthExpired()
        throw new AuthHttpError(403, error.detail || '当前账号不存在')
      }
      throw this.mapAccountError(error)
    }
  }
}

export class AuthHttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'AuthHttpError'
    this.status = status
  }
}

interface MeResponse {
  userId: string
  name?: string
  apiKeyId?: string
  apiKeyName?: string
  nickname?: string
  email?: string
  phone?: string
  expiresAt?: string
}
