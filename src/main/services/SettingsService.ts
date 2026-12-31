/**
 * App settings: providers, default model, MCP servers, path overrides.
 *
 * Stored as plain JSON because none of these are secrets. Credentials live in
 * SecretStore and are referenced by `apiKeyEnv` name only.
 */
import { join } from 'node:path'
import type {
  AppSettings,
  CollaborationSettings,
  GeneralSettings,
  McpServerConfig,
  ModelRef,
  PlanRoleConfig,
  PlanRoleKey,
  PlanSettings,
  ProviderSetting,
} from '../../shared/types.ts'
import { PLAN_ROLE_KEYS } from '../../shared/types.ts'
import { snapContext } from '../../shared/contextWindow.ts'
import { JsonFile } from '../storage/JsonStore.ts'

const DEFAULT_GENERAL: GeneralSettings = {
  language: 'zh-CN',
  fontScale: 3,
  linkOpen: 'embedded',
  extraWritableDirs: [],
  skillAutoUpdate: true,
  bundleAutoUpdate: true,
  computerControl: false,
}

export const DEFAULT_PLAN: PlanSettings = {
  roles: Object.fromEntries(
    PLAN_ROLE_KEYS.map((key) => [key, { model: null } satisfies PlanRoleConfig]),
  ) as Record<PlanRoleKey, PlanRoleConfig>,
  keepArtifacts: true,
  deliverTarget: 'default',
}

/** 旧文件可能没有 plan 或缺角色行；逐角色补默认，保留已配置的值。 */
export function normalizePlan(raw: Partial<PlanSettings> | undefined): PlanSettings {
  const roles = { ...DEFAULT_PLAN.roles }
  for (const key of PLAN_ROLE_KEYS) {
    const entry = raw?.roles?.[key]
    if (entry) roles[key] = { ...roles[key], ...entry }
  }
  const next: PlanSettings = {
    roles,
    keepArtifacts: raw?.keepArtifacts ?? DEFAULT_PLAN.keepArtifacts,
    deliverTarget: raw?.deliverTarget ?? DEFAULT_PLAN.deliverTarget,
  }
  if (raw?.customDir) next.customDir = raw.customDir
  return next
}

export const DEFAULT_COLLABORATION: CollaborationSettings = {
  enabled: false,
  allowCreateSession: true,
  allowDeleteSession: true,
  allowSendTask: true,
}

const DEFAULT_SETTINGS: AppSettings = {
  general: DEFAULT_GENERAL,
  defaultModel: null,
  providers: [],
  mcpServers: [],
  plan: DEFAULT_PLAN,
  collaboration: DEFAULT_COLLABORATION,
}

/** Migrate legacy free-drag context windows (e.g. 350K) onto a tick on read. */
function normalizeProviderContext(provider: ProviderSetting): ProviderSetting {
  if (!provider.contextWindows) return provider
  const contextWindows: Record<string, number> = {}
  for (const [model, value] of Object.entries(provider.contextWindows)) {
    contextWindows[model] = value > 0 ? snapContext(value) : value
  }
  return { ...provider, contextWindows }
}

export class SettingsService {
  private readonly file: JsonFile<AppSettings>

  constructor(dataDir: string) {
    this.file = new JsonFile<AppSettings>(join(dataDir, 'settings.json'), DEFAULT_SETTINGS)
  }

  read(): AppSettings {
    const raw = this.file.read()
    // Defensive: older files may miss arrays.
    const general = { ...DEFAULT_GENERAL, ...(raw.general ?? {}) }
    if (!Array.isArray(general.extraWritableDirs)) general.extraWritableDirs = []
    return {
      general,
      defaultModel: raw.defaultModel ?? null,
      nodePath: raw.nodePath,
      dshHome: raw.dshHome,
      backendBase: raw.backendBase,
      providers: Array.isArray(raw.providers) ? raw.providers.map(normalizeProviderContext) : [],
      mcpServers: Array.isArray(raw.mcpServers) ? raw.mcpServers : [],
      plan: normalizePlan(raw.plan),
      collaboration: { ...DEFAULT_COLLABORATION, ...(raw.collaboration ?? {}) },
    }
  }

  setCollaboration(patch: Partial<CollaborationSettings>): AppSettings {
    const current = this.read()
    return this.write({
      ...current,
      collaboration: { ...current.collaboration, ...patch },
    })
  }

  write(next: AppSettings): AppSettings {
    this.file.write(next)
    this.file.flush()
    return next
  }

  setGeneral(patch: Partial<GeneralSettings>): AppSettings {
    const current = this.read()
    return this.write({ ...current, general: { ...current.general, ...patch } })
  }

  patch(update: Partial<AppSettings>): AppSettings {
    return this.write({ ...this.read(), ...update })
  }

  upsertProvider(provider: ProviderSetting): AppSettings {
    const settings = this.read()
    const index = settings.providers.findIndex((entry) => entry.id === provider.id)
    if (index >= 0) settings.providers[index] = provider
    else settings.providers.push(provider)
    return this.write(settings)
  }

  removeProvider(id: string): AppSettings {
    const settings = this.read()
    settings.providers = settings.providers.filter((entry) => entry.id !== id)
    if (settings.defaultModel?.provider === id) settings.defaultModel = null
    return this.write(settings)
  }

  setDefaultModel(model: ModelRef | null): AppSettings {
    const settings = this.read()
    settings.defaultModel = model
    return this.write(settings)
  }

  setMcpServers(servers: McpServerConfig[]): AppSettings {
    const settings = this.read()
    settings.mcpServers = servers
    return this.write(settings)
  }

  setPaths(paths: { nodePath?: string; dshHome?: string }): AppSettings {
    const settings = this.read()
    if (paths.nodePath !== undefined) settings.nodePath = paths.nodePath || undefined
    if (paths.dshHome !== undefined) settings.dshHome = paths.dshHome || undefined
    return this.write(settings)
  }
}