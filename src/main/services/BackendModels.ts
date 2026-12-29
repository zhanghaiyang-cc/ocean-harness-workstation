/**
 * Fetch the model catalog a workstation key is authorized for from the
 * ocean_harness backend, and turn it into DSH provider routes.
 *
 * The backend exposes an OpenAI-compatible `/v1/models` gated by the key; the
 * same key authorizes `/v1/chat/completions` (OpenAI) and `/v1/messages`
 * (Anthropic). We register each authorized model on the matching protocol so
 * DSH can route to it, and keep credentials purely in the child env.
 */
import type { AppSettings, ModelRef, ProviderSetting } from '../../shared/types.ts'
import type { BackendClient } from './BackendClient.ts'

export interface BackendModel {
  id: string
  displayName?: string
  /** Upstream accepts image input; declared into DSH so image prompts are admitted. */
  vision?: boolean
}

function normalizeBase(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, '')
  // Tolerate a pasted open-API prefix; the relay endpoints live at the root.
  if (trimmed.endsWith('/open/v1')) trimmed = trimmed.slice(0, -'/open/v1'.length).replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`
}

/** GET /v1/models with the signed device session. Throws with a readable message. */
export async function fetchBackendModels(
  client: BackendClient,
  base: string,
): Promise<BackendModel[]> {
  let body: {
    data?: Array<{ id?: string; display_name?: string; vision_supported?: unknown }>
  }
  try {
    body = await client.backendRequest(base, '/models', { method: 'GET' })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (typeof (error as { status?: unknown }).status === 'number') {
      const status = (error as { status: number }).status
      throw new Error(`拉取模型失败 (${status}) ${message.slice(0, 200)}`)
    }
    throw new Error(`拉取模型失败 ${message.slice(0, 200)}`)
  }
  const rows = body.data ?? []
  return rows
    .filter((row): row is { id: string; display_name?: string; vision_supported?: unknown } =>
      typeof row.id === 'string' && row.id.length > 0)
    .map((row) => ({
      id: row.id,
      displayName: row.display_name,
      vision: row.vision_supported === true,
    }))
}

export interface ManagedProviderOptions {
  /** Local signed relay base URL (http://127.0.0.1:<port>/v1). */
  baseURL?: string
}

/**
 * Build the managed provider that routes every authorized model through the
 * backend relay. One provider keeps a single credential for all of them.
 * Per-model preferences the user already saved survive a catalog resync.
 */
export function managedProvider(
  base: string,
  models: BackendModel[],
  previous?: ProviderSetting,
  options?: ManagedProviderOptions,
): ProviderSetting {
  const provider: ProviderSetting = {
    id: 'ocean-harness',
    displayName: 'ocean_harness',
    api: 'openai-completions',
    baseURL: options?.baseURL?.replace(/\/+$/, '') ?? normalizeBase(base),
    apiKeyEnv: 'WORKSTATION_BACKEND_API_KEY',
    models: models.map((model) => model.id),
    modelNames: Object.fromEntries(models.map((model) => [model.id, model.displayName ?? model.id])),
    managed: true,
  }
  const visionModels = models.filter((model) => model.vision === true).map((model) => model.id)
  if (visionModels.length > 0) provider.visionModels = visionModels
  const keep = <T>(map: Record<string, T> | undefined): Record<string, T> => {
    const next: Record<string, T> = {}
    for (const model of provider.models ?? []) {
      if (map?.[model] !== undefined) next[model] = map[model]
    }
    return next
  }
  const modelPrefs = keep(previous?.modelPrefs)
  const contextWindows = keep(previous?.contextWindows)
  if (Object.keys(modelPrefs).length > 0) provider.modelPrefs = modelPrefs
  if (Object.keys(contextWindows).length > 0) provider.contextWindows = contextWindows
  return provider
}

/**
 * Effective provider list: the managed backend pool (present only when signed
 * in) plus the user's own providers. The pool is not something the user can
 * switch off — its existence is the login state.
 */
export function effectiveProviders(settings: AppSettings): ProviderSetting[] {
  const custom = settings.providers.filter((provider) => !provider.managed)
  const managed = settings.providers.find((provider) => provider.managed)
  if (managed && managed.models?.length) return [managed, ...custom]
  return custom
}

/**
 * Pick the route the ACP layer evaluates for its connection-level image gate.
 *
 * 图片准入只在 ACP initialize 时算一次，用的是 ACP 插件配置里的那一个
 * provider/model。优先用任务自身模型（它真的会用图片），否则退到池中第一个
 * 声明视觉的模型，让切换到视觉模型后的会话仍能收图；都没有则不钉，保持
 * 纯文本连接。
 */
export function pickVisionRoute(
  providers: ProviderSetting[],
  preferred?: ModelRef | null,
): ModelRef | null {
  const isVision = (provider: ProviderSetting, model: string): boolean =>
    (provider.visionModels ?? []).includes(model)
  if (preferred) {
    const provider = providers.find((entry) => entry.id === preferred.provider)
    if (provider && (provider.models ?? []).includes(preferred.model) && isVision(provider, preferred.model)) {
      return preferred
    }
  }
  for (const provider of providers) {
    for (const model of provider.models ?? []) {
      if (isVision(provider, model)) return { provider: provider.id, model }
    }
  }
  return null
}

/**
 * Pick the model a task should run when the caller gave none. The saved default
 * wins only while it is still offered; otherwise fall back to the first model of
 * the first usable provider. Null means no provider can serve a request, so the
 * caller should refuse to start rather than inherit DSH's built-in route.
 */
export function pickDefaultModel(
  preferred: ModelRef | null,
  providers: ProviderSetting[],
): ModelRef | null {
  const available: Array<{ provider: ProviderSetting; models: string[] }> = []
  for (const provider of providers) {
    const models = provider.models ?? []
    if (models.length > 0) available.push({ provider, models })
  }
  if (preferred) {
    const hit = available.find(
      (entry) => entry.provider.id === preferred.provider && entry.models.includes(preferred.model),
    )
    if (hit) return { provider: hit.provider.id, model: preferred.model }
  }
  const first = available[0]
  return first ? { provider: first.provider.id, model: first.models[0] } : null
}

export { normalizeBase as normalizeBackendBase }
