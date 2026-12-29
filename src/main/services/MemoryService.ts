/**
 * Workstation long-term memory client.
 *
 * The backend owns the truth; this service only calls `/v1/workstation/memory*`
 * with the logged-in key and mirrors the snapshot into a local, read-only pair
 * of files that the prompt builder and the settings page read:
 * - `memory/workstation_memory.txt`  rendered text, appended to every prompt
 * - `memory/workstation_memory.json` structured items for the settings page
 *
 * Deleting the files harms nothing: the next sync rebuilds them from the cloud.
 *
 * Credentials arrive as a callback so this module stays free of Electron and the
 * auth/secret plumbing; the runtime closes over those and hands in a base+key.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryList, WorkstationMemoryItem } from '../../shared/types.ts'
import type { MemoryReport } from './MemoryBridge.ts'
import { BackendHttpError, type BackendClient } from './BackendClient.ts'

const REQUEST_TIMEOUT_MS = 15_000

export interface MemoryCredentials {
  /** Backend base already including `/v1`, e.g. `https://host/v1`. */
  base: string
}

export interface MemoryServiceDeps {
  /** Returns null when signed out; the service then stays inert. */
  credentials: () => MemoryCredentials | null
  /** Signed backend transport (device key + access token). */
  client: Pick<BackendClient, 'backendRequest'>
  /** `<userData>/data`; files land under `<dataDir>/memory/`. */
  dataDir: string
}

interface FileSnapshot {
  updatedAt: string
  items: WorkstationMemoryItem[]
}

const EMPTY: MemoryList = { profileText: '', items: [], updatedAt: '' }

export class MemoryService {
  private readonly credentials: () => MemoryCredentials | null
  private readonly client: Pick<BackendClient, 'backendRequest'>
  private readonly dir: string
  private readonly txtPath: string
  private readonly jsonPath: string
  private cached = ''
  /** Serialize file writes so a sync and a report never interleave. */
  private writeChain: Promise<void> = Promise.resolve()

  constructor(deps: MemoryServiceDeps) {
    this.credentials = deps.credentials
    this.client = deps.client
    this.dir = join(deps.dataDir, 'memory')
    this.txtPath = join(this.dir, 'workstation_memory.txt')
    this.jsonPath = join(this.dir, 'workstation_memory.json')
  }

  /** Rendered memory text for the prompt prefix; empty when signed out or blank. */
  cachedText(): string {
    if (this.cached) return this.cached
    try {
      this.cached = readFileSync(this.txtPath, 'utf8')
    } catch {
      this.cached = ''
    }
    return this.cached
  }

  /** Full GET /v1/workstation/memory and mirror it to disk. */
  async sync(): Promise<MemoryList> {
    const creds = this.credentials()
    if (!creds) return EMPTY
    const body = await this.request<Record<string, unknown>>(creds, 'GET', '/workstation/memory')
    if (!body) return EMPTY
    return this.persist(parseList(body))
  }

  /** POST /v1/workstation/memory/candidates for one turn's verdict. */
  async report(taskId: string, payload: MemoryReport): Promise<void> {
    const creds = this.credentials()
    if (!creds) return
    try {
      const body = await this.request<Record<string, unknown>>(
        creds,
        'POST',
        '/workstation/memory/candidates',
        {
          sessionId: payload.sessionId,
          turn: payload.turn,
          candidates: payload.candidates,
          contextDigest: payload.contextDigest,
        },
      )
      if (body) this.persist(parseList(body))
    } catch (error) {
      // Reporting is best effort: a failed sync must never block a conversation.
      console.error(
        `workstation memory report failed (task ${taskId})`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /** Create (no id) or edit (with id) one entry, then mirror the result. */
  async upsert(content: string, category = 'none', memoryId?: string): Promise<MemoryList> {
    const creds = this.credentials()
    if (!creds) throw new Error('请先登录工作站')
    const body = memoryId
      ? await this.request<Record<string, unknown>>(
          creds,
          'PATCH',
          `/workstation/memory/items/${encodeURIComponent(memoryId)}`,
          { content, category },
        )
      : await this.request<Record<string, unknown>>(
          creds,
          'POST',
          '/workstation/memory/items',
          { content, category },
        )
    if (!body) throw new Error('记忆保存失败')
    return this.persist(parseList(body))
  }

  async remove(memoryId: string): Promise<MemoryList> {
    const creds = this.credentials()
    if (!creds) throw new Error('请先登录工作站')
    const body = await this.request<Record<string, unknown>>(
      creds,
      'DELETE',
      `/workstation/memory/items/${encodeURIComponent(memoryId)}`,
    )
    if (!body) throw new Error('记忆删除失败')
    return this.persist(parseList(body))
  }

  async clear(): Promise<MemoryList> {
    const creds = this.credentials()
    if (!creds) throw new Error('请先登录工作站')
    const body = await this.request<Record<string, unknown>>(creds, 'DELETE', '/workstation/memory')
    if (!body) throw new Error('记忆清空失败')
    return this.persist(parseList(body))
  }

  private async request<T>(
    creds: MemoryCredentials,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T | null> {
    try {
      return await this.client.backendRequest<T>(creds.base, path, {
        method,
        ...(body !== undefined ? { json: body } : {}),
        timeoutMs: REQUEST_TIMEOUT_MS,
      })
    } catch (error) {
      if (error instanceof BackendHttpError) {
        if (error.status === 401) throw new Error('登录已失效，请重新登录')
        if (error.status === 403) throw new Error('该账号未开启工作站权限')
        throw new Error(`记忆接口失败 (${error.status}) ${error.detail.slice(0, 200)}`)
      }
      throw error
    }
  }

  private persist(list: MemoryList): MemoryList {
    this.cached = list.profileText
    const snapshot: FileSnapshot = { updatedAt: list.updatedAt, items: list.items }
    this.writeChain = this.writeChain.then(() => {
      try {
        mkdirSync(this.dir, { recursive: true })
        writeFileSync(this.txtPath, list.profileText, 'utf8')
        writeFileSync(this.jsonPath, JSON.stringify(snapshot, null, 2), 'utf8')
      } catch (error) {
        console.error(
          'workstation memory file write failed',
          error instanceof Error ? error.message : String(error),
        )
      }
    })
    return list
  }
}

function parseList(body: Record<string, unknown>): MemoryList {
  const items = Array.isArray(body.items) ? body.items : []
  return {
    profileText: typeof body.profileText === 'string' ? body.profileText : '',
    items: items
      .filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null)
      .map((row) => ({
        id: String(row.id ?? ''),
        content: String(row.content ?? ''),
        manual: row.manual === true,
        createdAt: String(row.createdAt ?? ''),
        updatedAt: String(row.updatedAt ?? ''),
      })),
    updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : '',
  }
}