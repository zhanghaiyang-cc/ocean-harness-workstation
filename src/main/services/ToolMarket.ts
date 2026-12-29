import { join } from 'node:path'
import { JsonFile } from '../storage/JsonStore.ts'
import { normalizeBackendBase } from './BackendModels.ts'
import { BackendClient } from './BackendClient.ts'

type Credentials = { apiKeyId: string; backendBase: string; key?: string; mcpBase?: string }
type Group = { id: string; name: string; tools: { id: string; name: string; description: string }[] }

export class ToolMarket {
  private readonly file: JsonFile<Record<string, Record<string, string[]>>>
  private readonly credentials: () => Credentials | null
  private readonly client: Pick<BackendClient, 'backendRequest'> | null

  constructor(
    dataDir: string,
    credentials: () => Credentials | null,
    client?: Pick<BackendClient, 'backendRequest'>,
  ) {
    this.file = new JsonFile(join(dataDir, 'tool-market.json'), {})
    this.credentials = credentials
    this.client = client ?? null
  }

  async list() {
    const account = this.credentials()
    if (!account) throw new Error('请先登录工作台以获取已授权工具')
    const client = this.client ?? new BackendClient()
    const signed = this.client !== null
    const response = await client.backendRequest<Response>(
      normalizeBackendBase(account.backendBase),
      '/workstation/mcp-tools',
      {
        method: 'GET',
        headers: signed
          ? { accept: 'application/json' }
          : { accept: 'application/json', authorization: `Bearer ${account.key ?? ''}` },
        rawResponse: true,
        signed,
        auth: signed,
        redirect: 'error',
        timeoutMs: 12000,
      },
    )
    if (!response.ok) throw new Error(`无法获取工具商店 (${response.status})，请检查工作台授权`)
    const { items } = await response.json() as { items: Group[] }
    if (account.apiKeyId !== this.credentials()?.apiKeyId) throw new Error('账号已切换，请刷新')
    const selected = this.file.read()[account.apiKeyId] ?? {}
    const valid: Record<string, string[]> = {}
    const groups = items.map(({ id, name, tools }) => {
      const ids = tools.filter(t => selected[id]?.includes(t.id)).map(t => t.id)
      if (ids.length) valid[id] = ids
      return { id, name, tools: tools.map(t => ({ ...t, enabled: ids.includes(t.id) })) }
    })
    this.save(account.apiKeyId, valid)
    return groups
  }

  private save(key: string, selection: Record<string, string[]>) {
    this.file.write({ ...this.file.read(), [key]: selection })
    this.file.flush()
  }

  async toggle(group: string, tool: string, enabled: boolean) {
    const account = this.credentials()
    if (!account) throw new Error('请先登录')
    if (enabled) {
      const groups = await this.list()
      if (!groups.find(g => g.id === group)?.tools.some(t => t.id === tool)) throw new Error('工具已下架或未授权')
    }
    const selected = this.file.read()[account.apiKeyId] ?? {}
    const ids = new Set(selected[group] ?? [])
    if (enabled) ids.add(tool)
    else ids.delete(tool)
    this.save(account.apiKeyId, { ...selected, [group]: [...ids] })
  }

  /** 整组开关：启用时挂上该组全部可用工具，关闭时整组移除。 */
  async setGroup(group: string, enabled: boolean) {
    const account = this.credentials()
    if (!account) throw new Error('请先登录')
    const selected = { ...(this.file.read()[account.apiKeyId] ?? {}) }
    if (!enabled) {
      delete selected[group]
      this.save(account.apiKeyId, selected)
      return
    }
    const ids = (await this.list()).find(g => g.id === group)?.tools.map(t => t.id) ?? []
    if (!ids.length) throw new Error('该分组暂无可用的工具')
    this.save(account.apiKeyId, { ...selected, [group]: ids })
  }

  entries() {
    const account = this.credentials()
    if (!account) return []
    const mcpBase = account.mcpBase ?? normalizeBackendBase(account.backendBase)
    return Object.entries(this.file.read()[account.apiKeyId] ?? {}).filter(([, ids]) => ids.length).map(([id, ids]) => ({
      type: 'http', name: `oh_${id.replaceAll('-', '').slice(0, 12)}`,
      url: `${mcpBase}/mcp/${encodeURIComponent(id)}`,
      headers: [ { name: 'Authorization', value: `Bearer ${account.key ?? ''}` }, { name: 'X-OH-Tools', value: ids.join(',') } ],
    }))
  }

  /** 当前账号已启用工具的选择（分组 → 工具 ID），供云端配置快照上报。 */
  exportSelection(): Record<string, string[]> {
    const account = this.credentials()
    if (!account) return {}
    const bucket = this.file.read()[account.apiKeyId] ?? {}
    const result: Record<string, string[]> = {}
    for (const [groupId, ids] of Object.entries(bucket)) {
      if (!Array.isArray(ids)) continue
      const clean = ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
      if (clean.length > 0) result[groupId] = clean
    }
    return result
  }

  /** 用云端快照恢复当前账号的工具选择；授权范围由随后的 list() 过滤。 */
  replaceSelection(selection: Record<string, unknown>): void {
    const account = this.credentials()
    if (!account) return
    const clean: Record<string, string[]> = {}
    for (const [groupId, ids] of Object.entries(selection ?? {})) {
      if (typeof groupId !== 'string' || !groupId || !Array.isArray(ids)) continue
      const tools = ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
      if (tools.length > 0) clean[groupId] = [...new Set(tools)]
    }
    this.save(account.apiKeyId, clean)
  }
}
