/**
 * Single transport for every backend call made by the main process.
 *
 * Responsibilities:
 * - attach `Authorization: Bearer <access>` (or an explicit bearer such as the
 *   refresh token or a custom provider key),
 * - attach DeviceKeyService's X-OH-* signature headers over the exact wire
 *   path, query string and body bytes,
 * - on 401 perform a single-flight `AuthService.accountRefresh()` and retry
 *   once; when the refresh fails (or reports `refresh_reused`) notify the auth
 *   layer so the local session is cleared,
 * - return parsed JSON by default, or the raw `Response` for SSE / binary
 *   streams without buffering.
 */
import type { DeviceKeyService } from './DeviceKeyService.ts'

export interface BackendClientDeps {
  deviceKey?: DeviceKeyService
  getAccessToken?: () => string | undefined
  /**
   * Calls AuthService.accountRefresh(). Truthy means a fresh token is stored,
   * null means the server rejected the refresh token (session gone), and a
   * thrown error means the refresh could not complete (session kept).
   */
  accountRefresh?: () => Promise<unknown>
  /** Called after a refresh failure so the auth layer can sign out. */
  onAuthExpired?: () => void
  fetchImpl?: typeof fetch
}

export interface BackendRequestOptions {
  method?: string
  /** JSON payload; serialized once so the signature covers these exact bytes. */
  json?: unknown
  body?: BodyInit | Buffer | Uint8Array | string | null
  headers?: Record<string, string>
  /** Return the raw Response (SSE, binary, streaming). */
  rawResponse?: boolean
  /** Alias of rawResponse used by streaming call sites. */
  stream?: boolean
  /** Attach device signature headers. Defaults to true. */
  signed?: boolean
  /** Attach Authorization from the session/bearerToken. Defaults to true. */
  auth?: boolean
  /** Explicit bearer token (refresh token, custom provider key). */
  bearerToken?: string
  /** Do not attempt the 401 -> accountRefresh -> retry cycle. */
  skipRefresh?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  redirect?: RequestRedirect
}

export class BackendHttpError extends Error {
  readonly status: number
  readonly detail: string

  constructor(status: number, detail: string) {
    super(detail || `请求失败 (${status})`)
    this.name = 'BackendHttpError'
    this.status = status
    this.detail = detail
  }
}

/**
 * The backend could not be reached while refreshing the session (network,
 * timeout or 5xx). Stored credentials are kept; callers surface the error.
 */
export class BackendUnavailableError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause ?? '')
    super(detail ? `刷新登录凭证失败：${detail}` : '刷新登录凭证失败，请检查网络后重试')
    this.name = 'BackendUnavailableError'
  }
}

/**
 * 401/403 details that mean the stored session itself is invalid. Signature,
 * timestamp and nonce failures are also 401 but are fixed by re-signing, not
 * by signing the user out.
 */
const SESSION_INVALID_DETAIL =
  /登录已失效|登录已过期|登录端不匹配|invalid account token|refresh_reused|设备已失效|设备与令牌不匹配|device_invalid|unauthorized/i

export function isSessionInvalidMessage(text: string): boolean {
  return SESSION_INVALID_DETAIL.test(text)
}

export interface ResolvedTarget {
  url: string
  rawPath: string
  rawQuery: string
}

function splitPathQuery(value: string): { path: string; query: string; hasQuery: boolean } {
  const index = value.indexOf('?')
  if (index < 0) return { path: value, query: '', hasQuery: false }
  return { path: value.slice(0, index), query: value.slice(index + 1), hasQuery: true }
}

/**
 * Join a base URL and a path while preserving the exact query string (order
 * matters for signing). An empty path requests the base URL verbatim, which is
 * used for signed OSS media URLs.
 */
export function resolveTarget(baseUrl: string, path: string): ResolvedTarget {
  if (!path) {
    const parsed = new URL(baseUrl)
    const query = parsed.search.startsWith('?') ? parsed.search.slice(1) : ''
    return { url: baseUrl, rawPath: parsed.pathname || '/', rawQuery: query }
  }
  const base = new URL(baseUrl)
  const basePath = base.pathname.replace(/\/+$/, '')
  const { path: rawPathPart, query, hasQuery } = splitPathQuery(path)
  const withSlash = rawPathPart.startsWith('/') ? rawPathPart : `/${rawPathPart}`
  let finalPath: string
  if (basePath && (withSlash === basePath || withSlash.startsWith(`${basePath}/`))) {
    finalPath = withSlash
  } else {
    finalPath = `${basePath}${withSlash}`
  }
  if (!finalPath.startsWith('/')) finalPath = `/${finalPath}`
  const url = `${base.protocol}//${base.host}${finalPath}${hasQuery ? `?${query}` : ''}`
  return { url, rawPath: finalPath, rawQuery: hasQuery ? query : '' }
}

function headersFrom(optionsHeaders?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(optionsHeaders ?? {})) {
    if (typeof value === 'string') headers[key] = value
  }
  return headers
}

function upsertHeader(headers: Record<string, string>, name: string, value: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) delete headers[key]
  }
  headers[name] = value
}

interface SerializedBody {
  bytes?: Buffer
  contentType?: string
}

async function serializeBody(options: BackendRequestOptions): Promise<SerializedBody> {
  if (options.json !== undefined) {
    return {
      bytes: Buffer.from(JSON.stringify(options.json), 'utf8'),
      contentType: 'application/json',
    }
  }
  const body = options.body
  if (body === undefined || body === null) return {}
  if (typeof body === 'string') return { bytes: Buffer.from(body, 'utf8') }
  if (Buffer.isBuffer(body)) return { bytes: body }
  if (body instanceof Uint8Array) return { bytes: Buffer.from(body.buffer, body.byteOffset, body.byteLength) }
  if (body instanceof ArrayBuffer) return { bytes: Buffer.from(body) }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    // Use Request's multipart encoder so we sign the exact bytes (including the
    // boundary) that the server receives.
    const encoded = new Request('http://localhost/', { method: 'POST', body })
    const contentType = encoded.headers.get('content-type') ?? undefined
    return { bytes: Buffer.from(await encoded.arrayBuffer()), contentType }
  }
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return {
      bytes: Buffer.from(body.toString(), 'utf8'),
      contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
    }
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return {
      bytes: Buffer.from(await body.arrayBuffer()),
      contentType: body.type || undefined,
    }
  }
  throw new Error('不支持的请求体类型')
}

async function readErrorDetail(response: Response): Promise<string> {
  const text = await response.text().catch(() => '')
  if (!text) return ''
  try {
    const parsed = JSON.parse(text) as { detail?: unknown; message?: unknown; error?: unknown }
    const detail = parsed.detail ?? parsed.message ?? parsed.error
    if (typeof detail === 'string') return detail
    if (detail !== undefined) return JSON.stringify(detail)
  } catch {
    // fall through to raw text
  }
  return text.slice(0, 300)
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
  const timeout = timeoutMs && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
  if (signal && timeout) return AbortSignal.any([signal, timeout])
  return signal ?? timeout
}

type RefreshAttempt =
  | { ok: true }
  | { ok: false; kind: 'invalid' }
  | { ok: false; kind: 'unavailable'; error: unknown }

export class BackendClient {
  private readonly deps: BackendClientDeps
  private refreshing: Promise<RefreshAttempt> | null = null

  constructor(deps: BackendClientDeps = {}) {
    this.deps = deps
  }

  private fetchImpl(): typeof fetch {
    if (this.deps.fetchImpl) return this.deps.fetchImpl
    return ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init)) as typeof fetch
  }

  /** Single-flight token refresh; concurrent 401s share one refresh call. */
  private refreshAccessToken(): Promise<RefreshAttempt> {
    if (this.refreshing) return this.refreshing
    const task = (async (): Promise<RefreshAttempt> => {
      try {
        if (!this.deps.accountRefresh) return { ok: false, kind: 'invalid' }
        const result = await this.deps.accountRefresh()
        return result ? { ok: true } : { ok: false, kind: 'invalid' }
      } catch (error) {
        return { ok: false, kind: 'unavailable', error }
      }
    })()
    this.refreshing = task.finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private notifyAuthExpired(): void {
    try {
      this.deps.onAuthExpired?.()
    } catch {
      /* logout callbacks must never break request error handling */
    }
  }

  async backendRequest<T = unknown>(
    baseUrl: string,
    path: string,
    options: BackendRequestOptions = {},
  ): Promise<T> {
    const wantsRaw = Boolean(options.rawResponse || options.stream)
    const method = (options.method ?? 'GET').toUpperCase()
    const target = resolveTarget(baseUrl, path)
    const serialized = await serializeBody(options)
    const baseHeaders = headersFrom(options.headers)
    if (serialized.contentType && !Object.keys(baseHeaders).some((key) => key.toLowerCase() === 'content-type')) {
      upsertHeader(baseHeaders, 'content-type', serialized.contentType)
    }

    const buildInit = (): RequestInit => {
      const headers = { ...baseHeaders }
      if (options.auth !== false) {
        const bearer = options.bearerToken !== undefined
          ? options.bearerToken
          : this.deps.getAccessToken?.()
        if (bearer) {
          upsertHeader(headers, 'Authorization', `Bearer ${bearer}`)
        } else if (options.bearerToken === undefined && options.signed !== false) {
          throw new Error('请先登录工作站')
        }
      } else if (options.bearerToken) {
        upsertHeader(headers, 'Authorization', `Bearer ${options.bearerToken}`)
      }
      if (options.signed !== false) {
        if (!this.deps.deviceKey) throw new Error('缺少设备签名服务')
        const signatureHeaders = this.deps.deviceKey.signRequest(
          method,
          `${target.rawPath}${target.rawQuery ? `?${target.rawQuery}` : ''}`,
          serialized.bytes,
        )
        for (const [name, value] of Object.entries(signatureHeaders)) upsertHeader(headers, name, value)
      }
      const init: RequestInit = {
        method,
        headers,
        signal: combineSignals(options.signal, options.timeoutMs),
        ...(options.redirect ? { redirect: options.redirect } : {}),
      }
      if (serialized.bytes !== undefined && method !== 'GET' && method !== 'HEAD') {
        init.body = serialized.bytes as unknown as BodyInit
      }
      return init
    }

    const attempt = async (): Promise<Response> => {
      const response = await this.fetchImpl()(target.url, buildInit())
      return response
    }

    let response = await attempt()

    if (
      response.status === 401 &&
      options.signed !== false &&
      !options.skipRefresh &&
      this.deps.accountRefresh
    ) {
      // Keep the 401 body for callers/errors while draining the original.
      const failure = response.clone()
      const detail = await readErrorDetail(response)
      if (SESSION_INVALID_DETAIL.test(detail)) {
        const refreshed = await this.refreshAccessToken()
        if (refreshed.ok) {
          response = await attempt()
        } else if (refreshed.kind === 'unavailable') {
          throw new BackendUnavailableError(refreshed.error)
        } else {
          this.notifyAuthExpired()
          if (wantsRaw) return failure as unknown as T
          throw new BackendHttpError(401, detail || '登录已失效，请重新登录')
        }
      } else {
        response = failure
      }
    }

    if (wantsRaw) return response as unknown as T

    if (!response.ok) {
      const detail = await readErrorDetail(response)
      if (response.status === 401 && SESSION_INVALID_DETAIL.test(detail)) this.notifyAuthExpired()
      throw new BackendHttpError(response.status, detail || `请求失败 (${response.status})`)
    }
    const text = await response.text().catch(() => '')
    if (!text) return {} as T
    try {
      return JSON.parse(text) as T
    } catch {
      throw new Error('服务器返回了无法解析的响应')
    }
  }

  /** Alias matching the service-layer call sites. */
  request<T = unknown>(baseUrl: string, path: string, options: BackendRequestOptions = {}): Promise<T> {
    return this.backendRequest<T>(baseUrl, path, options)
  }

  /** Raw Response convenience wrapper (SSE, downloads, binary). */
  raw(baseUrl: string, path: string, options: BackendRequestOptions = {}): Promise<Response> {
    return this.backendRequest<Response>(baseUrl, path, { ...options, rawResponse: true })
  }
}

/** Parse a BackendHttpError detail as JSON `{detail}` when possible. */
export function backendErrorDetail(error: unknown): { status: number; detail: string } | null {
  if (error instanceof BackendHttpError) return { status: error.status, detail: error.detail }
  if (error instanceof Error) {
    const match = /\((\d{3})\)/.exec(error.message)
    if (match) return { status: Number(match[1]), detail: error.message }
  }
  return null
}
