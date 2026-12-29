/**
 * Cloud backup/restore of the workstation's per-user configuration.
 *
 * The backend keeps one JSON snapshot per account (`oh_workstation_config`).
 * This service packs the five local-only sections (plugin favorites, schedule
 * definitions, market skills, enabled MCP tools, enabled knowledge bases),
 * uploads after user-visible changes, and restores them on a fresh install or
 * another machine. It never imports Electron: the conflict dialog, refresh
 * broadcast and relay-token hook are injected by the runtime so the sync state
 * machine stays unit-testable.
 *
 * Schedules always travel disabled and without run history/workspace/paths:
 * restoring a backup must never start running tasks on its own.
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type {
  ConfigSyncMeta,
  FavoritePlugin,
  ModelRef,
  SyncedSchedule,
  SyncedSkill,
  WorkstationConfigSnapshot,
} from '../../shared/types.ts'
import { JsonFile } from '../storage/JsonStore.ts'
import { normalizeBackendBase } from './BackendModels.ts'
import { BackendHttpError, type BackendClient } from './BackendClient.ts'
import type { AuthProfile } from './AuthService.ts'
import type { KnowledgeMarket } from './KnowledgeMarket.ts'
import type { PluginFavorites } from './PluginFavorites.ts'
import type { ScheduleService } from './ScheduleService.ts'
import type { SkillMarket, SkillMarketEntry } from './SkillMarket.ts'
import type { ToolMarket } from './ToolMarket.ts'

export const CONFIG_SCHEMA_VERSION = 1
const REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_DEBOUNCE_MS = 1500

export type ConflictChoice = 'local' | 'cloud' | 'cancel'

export interface RemoteConfig {
  revision: number
  schemaVersion: number
  config: WorkstationConfigSnapshot | null
  updatedAt: string | null
}

/** 技能服务的最小接口（便于单测注入替身）。 */
export interface ConfigSyncSkills {
  list(): { id: string; version: string; enabled: boolean }[]
  install(
    source: string,
    options?: { upgrade?: boolean; expectedSha256?: string; version?: string; market?: { id: string; slug: string } },
  ): Promise<{ id: string; enabled: boolean }>
  toggle(id: string, enabled: boolean): void
  sourceOf(id: string): { source: 'market' | 'local'; marketId: string; slug: string }
}

export interface ConfigSyncDeps {
  dataDir: string
  auth: {
    status(): AuthProfile | null
    backendClient: Pick<BackendClient, 'backendRequest'>
  }
  favorites: Pick<PluginFavorites, 'list' | 'replaceAll'>
  schedules: Pick<ScheduleService, 'list' | 'importMany'>
  skills: ConfigSyncSkills
  skillMarket: Pick<SkillMarket, 'list'>
  market: Pick<ToolMarket, 'exportSelection' | 'replaceSelection'>
  knowledge: Pick<KnowledgeMarket, 'exportEnabled' | 'replaceEnabled'>
  localMcpServerIds: () => string[]
  modelAvailable: (ref: ModelRef) => boolean
  /** 等待本地 relay 就绪并返回 token：技能恢复拉取市场列表需要。 */
  ensureRelayToken: () => Promise<string | undefined>
  /** 冲突时询问用户；'cancel' 表示本次两边都不动。 */
  confirm: (message: string) => Promise<ConflictChoice>
  /** 本地快照被写入后通知渲染层刷新；skillsDone 标记技能恢复阶段结束。 */
  onApplied: (skillsDone: boolean) => void
  clientVersion?: string
  debounceMs?: number
  logger?: (message: string, error?: unknown) => void
}

export function emptySnapshot(): WorkstationConfigSnapshot {
  return { pluginFavorites: [], schedules: [], skills: [], mcpTools: {}, knowledgeBases: [] }
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function snapshotHash(snapshot: WorkstationConfigSnapshot): string {
  return createHash('sha256').update(stableStringify(snapshot)).digest('hex')
}

export function isEmptySnapshot(snapshot: WorkstationConfigSnapshot): boolean {
  return (
    snapshot.pluginFavorites.length === 0 &&
    snapshot.schedules.length === 0 &&
    snapshot.skills.length === 0 &&
    Object.keys(snapshot.mcpTools).length === 0 &&
    snapshot.knowledgeBases.length === 0
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeSnapshot(raw: unknown): WorkstationConfigSnapshot {
  const record = isRecord(raw) ? raw : {}
  const favorites = Array.isArray(record.pluginFavorites)
    ? (record.pluginFavorites as unknown[]).filter(
        (row): row is FavoritePlugin => isRecord(row) && typeof row.name === 'string' && row.name.length > 0,
      )
    : []
  const schedules = Array.isArray(record.schedules)
    ? (record.schedules as unknown[]).filter(isRecord)
    : []
  const skills = Array.isArray(record.skills)
    ? (record.skills as unknown[]).filter(isRecord)
    : []
  const mcpTools: Record<string, string[]> = {}
  if (isRecord(record.mcpTools)) {
    for (const [groupId, ids] of Object.entries(record.mcpTools)) {
      if (!Array.isArray(ids)) continue
      const clean = ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
      if (clean.length > 0) mcpTools[groupId] = clean
    }
  }
  const knowledgeBases = Array.isArray(record.knowledgeBases)
    ? record.knowledgeBases.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []
  return {
    pluginFavorites: favorites,
    schedules: schedules as unknown as SyncedSchedule[],
    skills: skills as unknown as SyncedSkill[],
    mcpTools,
    knowledgeBases,
  }
}

export class ConfigSyncService {
  private readonly deps: ConfigSyncDeps
  private readonly file: JsonFile<ConfigSyncMeta | null>
  private readonly debounceMs: number
  private queue: Promise<void> = Promise.resolve()
  private pendingTimer: NodeJS.Timeout | null = null
  private pendingDirty = false

  constructor(deps: ConfigSyncDeps) {
    this.deps = deps
    this.file = new JsonFile<ConfigSyncMeta | null>(join(deps.dataDir, 'config-sync.json'), null)
    this.debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS
  }

  /** Five-section snapshot cleaned for transport; volatile schedule fields never appear. */
  snapshot(): WorkstationConfigSnapshot {
    return {
      pluginFavorites: this.deps.favorites.list().map((row) => ({ ...row })),
      schedules: this.deps.schedules.list().map((row) => this.sanitizeSchedule(row)),
      skills: this.marketSkills(),
      mcpTools: this.deps.market.exportSelection(),
      knowledgeBases: this.deps.knowledge.exportEnabled(),
    }
  }

  private sanitizeSchedule(row: ReturnType<ScheduleService['list']>[number]): SyncedSchedule {
    const localServers = new Set(this.deps.localMcpServerIds())
    const serverIds = Array.isArray(row.mcpServerIds)
      ? row.mcpServerIds.filter((id) => localServers.has(id))
      : []
    const model =
      row.model && this.deps.modelAvailable(row.model)
        ? { provider: row.model.provider, model: row.model.model }
        : null
    const capabilities = Array.isArray(row.capabilities) && row.capabilities.length > 0 ? row.capabilities : undefined
    return {
      id: row.id,
      name: row.name,
      instruction: row.instruction,
      rule: row.rule,
      validUntil: typeof row.validUntil === 'number' ? row.validUntil : null,
      model,
      permissionMode: row.permissionMode,
      mcpServerIds: serverIds.length > 0 ? serverIds : null,
      ...(capabilities ? { capabilities } : {}),
    }
  }

  private marketSkills(): SyncedSkill[] {
    const rows: SyncedSkill[] = []
    for (const skill of this.deps.skills.list()) {
      let source: { source: 'market' | 'local'; marketId: string; slug: string }
      try {
        source = this.deps.skills.sourceOf(skill.id)
      } catch {
        continue
      }
      if (source.source !== 'market') continue
      rows.push({
        id: skill.id,
        marketId: source.marketId,
        slug: source.slug,
        version: skill.version,
        enabled: skill.enabled,
      })
    }
    return rows
  }

  private profile(): AuthProfile | null {
    const profile = this.deps.auth.status()
    if (!profile || !profile.userId) return null
    return profile
  }

  private readMarker(): ConfigSyncMeta | null {
    const marker = this.file.read()
    return marker && typeof marker.ownerUserId === 'string' && marker.ownerUserId ? marker : null
  }

  private writeMarker(marker: ConfigSyncMeta): void {
    this.file.write(marker)
    this.file.flush()
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private log(message: string, error?: unknown): void {
    if (this.deps.logger) {
      this.deps.logger(message, error)
      return
    }
    const detail = error instanceof Error ? error.message : error === undefined ? '' : String(error)
    console.error(detail ? `${message}: ${detail}` : message)
  }

  /** 登录/启动入口：进入串行队列与云端对齐。 */
  bootstrap(): Promise<void> {
    if (!this.profile()) return Promise.resolve()
    return this.enqueue(() => this.reconcile()).catch((error) => this.log('工作台配置同步失败', error))
  }

  /** 手动/测试触发一次完整对账。 */
  syncNow(): Promise<void> {
    return this.enqueue(() => this.reconcile())
  }

  onSessionChange(profile: AuthProfile | null): void {
    if (!profile) {
      if (this.pendingTimer) {
        clearTimeout(this.pendingTimer)
        this.pendingTimer = null
      }
      this.pendingDirty = false
      return
    }
    void this.enqueue(() => this.reconcile()).catch((error) => this.log('工作台配置同步失败', error))
  }

  /** 用户可见的状态变更后调用（防抖上报）。 */
  markDirty(): void {
    const profile = this.profile()
    if (!profile) return
    const marker = this.readMarker()
    if (marker && marker.ownerUserId !== profile.userId) return
    this.pendingDirty = true
    if (this.pendingTimer) return
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null
      if (!this.pendingDirty) return
      this.pendingDirty = false
      void this.enqueue(() => this.pushLocal()).catch((error) => this.log('工作台配置上报失败', error))
    }, this.debounceMs)
    this.pendingTimer.unref?.()
  }

  private async remoteGet(profile: AuthProfile): Promise<RemoteConfig> {
    const base = normalizeBackendBase(profile.backendBase)
    const body = await this.deps.auth.backendClient.backendRequest<Record<string, unknown>>(
      base,
      '/workstation/config',
      { method: 'GET', timeoutMs: REQUEST_TIMEOUT_MS },
    )
    const rawConfig = body?.config
    return {
      revision: typeof body?.revision === 'number' ? body.revision : 0,
      schemaVersion: typeof body?.schemaVersion === 'number' ? body.schemaVersion : 0,
      config: isRecord(rawConfig) ? normalizeSnapshot(rawConfig) : null,
      updatedAt: typeof body?.updatedAt === 'string' ? body.updatedAt : null,
    }
  }

  private async remotePut(
    profile: AuthProfile,
    baseRevision: number,
    snapshot: WorkstationConfigSnapshot,
  ): Promise<number> {
    const base = normalizeBackendBase(profile.backendBase)
    const body = await this.deps.auth.backendClient.backendRequest<{ revision?: unknown }>(
      base,
      '/workstation/config',
      {
        method: 'PUT',
        json: {
          baseRevision,
          schemaVersion: CONFIG_SCHEMA_VERSION,
          config: snapshot,
          deviceId: profile.deviceId ?? '',
          deviceName: profile.nickname || profile.name || '',
          clientVersion: this.deps.clientVersion ?? '',
        },
        timeoutMs: REQUEST_TIMEOUT_MS,
      },
    )
    return typeof body?.revision === 'number' ? body.revision : baseRevision + 1
  }

  private async pushLocal(): Promise<void> {
    const profile = this.profile()
    if (!profile) return
    const marker = this.readMarker()
    if (!marker) {
      await this.reconcile()
      return
    }
    if (marker.ownerUserId !== profile.userId) return
    const local = this.snapshot()
    if (snapshotHash(local) === marker.lastHash) return
    try {
      const revision = await this.remotePut(profile, marker.revision, local)
      if (this.profile()?.userId !== profile.userId) return
      this.writeMarker({
        ownerUserId: profile.userId,
        revision,
        schemaVersion: CONFIG_SCHEMA_VERSION,
        lastHash: snapshotHash(local),
        syncedAt: Date.now(),
      })
    } catch (error) {
      if (error instanceof BackendHttpError && error.status === 409) {
        // 另一台机器先写了；重新对账（可能询问用户保留哪份）。
        await this.reconcile(true)
        return
      }
      throw error
    }
  }

  private async upload(
    profile: AuthProfile,
    snapshot: WorkstationConfigSnapshot,
    baseRevision: number,
    retried: boolean,
  ): Promise<void> {
    const localHash = snapshotHash(snapshot)
    try {
      const revision = await this.remotePut(profile, baseRevision, snapshot)
      if (this.profile()?.userId !== profile.userId) return
      this.writeMarker({
        ownerUserId: profile.userId,
        revision,
        schemaVersion: CONFIG_SCHEMA_VERSION,
        lastHash: localHash,
        syncedAt: Date.now(),
      })
    } catch (error) {
      if (error instanceof BackendHttpError && error.status === 409 && !retried) {
        await this.reconcile(true)
        return
      }
      throw error
    }
  }

  /** 快照落到本机后的规范形态（按本机可用的 MCP 服务与模型裁剪）。 */
  private appliedView(snapshot: WorkstationConfigSnapshot): WorkstationConfigSnapshot {
    const normalized = normalizeSnapshot(snapshot)
    const localServers = new Set(this.deps.localMcpServerIds())
    const schedules = normalized.schedules.map((row) => {
      const serverIds = Array.isArray(row.mcpServerIds)
        ? row.mcpServerIds.filter((id) => localServers.has(id))
        : []
      const model =
        row.model && this.deps.modelAvailable(row.model)
          ? { provider: row.model.provider, model: row.model.model }
          : null
      return { ...row, model, mcpServerIds: serverIds.length > 0 ? serverIds : null }
    })
    return { ...normalized, schedules }
  }

  /** 把快照写回本地；任何分区都整体替换（技能只补装/纠正启用，不删除本地已有包）。 */
  apply(snapshot: WorkstationConfigSnapshot): void {
    const view = this.appliedView(snapshot)
    this.deps.favorites.replaceAll(view.pluginFavorites)
    this.deps.schedules.importMany(view.schedules, { replace: true })
    this.deps.market.replaceSelection(view.mcpTools)
    this.deps.knowledge.replaceEnabled(view.knowledgeBases)
  }

  private async restoreSkills(profile: AuthProfile, entries: SyncedSkill[]): Promise<void> {
    if (entries.length === 0) return
    const token = await this.deps.ensureRelayToken().catch(() => undefined)
    if (!token) {
      this.log('无法获取技能市场凭证，跳过技能恢复')
      return
    }
    let market: SkillMarketEntry[]
    try {
      market = await this.deps.skillMarket.list()
    } catch (error) {
      this.log('技能市场列表获取失败，跳过技能恢复', error)
      return
    }
    for (const entry of entries) {
      if (this.profile()?.userId !== profile.userId) return
      try {
        const match = market.find(
          (item) =>
            (entry.marketId && item.id === entry.marketId) ||
            (entry.slug && (item.slug === entry.slug || item.name === entry.slug)) ||
            item.id === entry.id ||
            item.slug === entry.id ||
            item.name === entry.id,
        )
        if (!match) {
          this.log(`技能 ${entry.id} 不在当前市场授权范围内，已跳过恢复`)
          continue
        }
        const installed = await this.deps.skills.install(match.download_url, {
          upgrade: true,
          expectedSha256: match.sha256,
          version: match.version,
          market: { id: match.id, slug: match.slug || match.name || '' },
        })
        this.deps.skills.toggle(installed.id, entry.enabled !== false)
      } catch (error) {
        this.log(`技能 ${entry.id} 恢复失败，已跳过`, error)
      }
    }
  }

  private async download(profile: AuthProfile, remote: RemoteConfig): Promise<void> {
    if (!remote.config) return
    if (this.profile()?.userId !== profile.userId) return
    this.apply(remote.config)
    this.deps.onApplied(false)
    await this.restoreSkills(profile, remote.config.skills)
    if (this.profile()?.userId !== profile.userId) return
    this.writeMarker({
      ownerUserId: profile.userId,
      revision: remote.revision,
      schemaVersion: remote.schemaVersion || CONFIG_SCHEMA_VERSION,
      lastHash: snapshotHash(this.appliedView(remote.config)),
      syncedAt: Date.now(),
    })
    this.deps.onApplied(true)
  }

  private async reconcileOwnerMismatch(profile: AuthProfile): Promise<void> {
    const remote = await this.remoteGet(profile)
    if (this.profile()?.userId !== profile.userId) return
    if (!remote.config) {
      // 绝不把上一个账号的本机配置上传给当前账号。
      this.log('本机工作台配置属于其他账号，当前账号暂无云端配置，已跳过同步')
      return
    }
    if (remote.schemaVersion > CONFIG_SCHEMA_VERSION) {
      this.log('云端工作台配置版本高于本机，请升级工作台后再同步')
      return
    }
    const choice = await this.deps.confirm(
      '这台电脑上的工作台配置属于其他账号。要使用当前账号的云端配置覆盖本机吗？',
    )
    if (choice === 'cloud') await this.download(profile, remote)
  }

  private async reconcile(retried = false): Promise<void> {
    const profile = this.profile()
    if (!profile) return
    const marker = this.readMarker()
    if (marker && marker.ownerUserId !== profile.userId) {
      await this.reconcileOwnerMismatch(profile)
      return
    }
    const local = this.snapshot()
    const localHash = snapshotHash(local)
    const remote = await this.remoteGet(profile)
    if (this.profile()?.userId !== profile.userId) return
    if (remote.config && remote.schemaVersion > CONFIG_SCHEMA_VERSION) {
      this.log('云端工作台配置版本高于本机，请升级工作台后再同步')
      return
    }

    if (!remote.config) {
      // 云端没有记录：上传本机建立基线（baseRevision 0 只在无行时成立）。
      const baseRevision = marker ? remote.revision : 0
      await this.upload(profile, local, baseRevision, retried)
      return
    }

    if (!marker) {
      if (isEmptySnapshot(local)) {
        await this.download(profile, remote)
        return
      }
      const choice = await this.deps.confirm('云端已有工作台配置，本机也有本地配置。要使用哪一份？')
      if (choice === 'cloud') await this.download(profile, remote)
      else if (choice === 'local') await this.upload(profile, local, remote.revision, retried)
      return
    }

    const localChanged = localHash !== marker.lastHash
    const remoteChanged = remote.revision !== marker.revision
    if (!localChanged && !remoteChanged) return
    if (!localChanged) {
      await this.download(profile, remote)
      return
    }
    if (!remoteChanged) {
      await this.upload(profile, local, remote.revision, retried)
      return
    }
    const remoteHash = snapshotHash(remote.config)
    if (remoteHash === localHash) {
      this.writeMarker({
        ownerUserId: profile.userId,
        revision: remote.revision,
        schemaVersion: remote.schemaVersion || CONFIG_SCHEMA_VERSION,
        lastHash: remoteHash,
        syncedAt: Date.now(),
      })
      return
    }
    const choice = await this.deps.confirm('云端配置与本机配置都有新修改。要保留哪一份？')
    if (choice === 'cloud') await this.download(profile, remote)
    else if (choice === 'local') await this.upload(profile, local, remote.revision, retried)
  }
}
