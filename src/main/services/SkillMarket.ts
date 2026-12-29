/**
 * Skill store: the workstation reads the downloadable skill-package list from
 * the backend, then installs one by downloading its signed OSS URL through the
 * existing local SkillPackages pipeline.
 */
import { normalizeBackendBase } from './BackendModels.ts'
import { BackendClient } from './BackendClient.ts'

type Credentials = { apiKeyId: string; backendBase: string; key?: string }

export interface SkillMarketEntry {
  id: string
  slug: string
  name: string
  description: string
  version: string
  size_bytes: number
  sha256: string
  download_url: string
  expires_at: string | null
}

export class SkillMarket {
  private readonly credentials: () => Credentials | null
  private readonly client: Pick<BackendClient, 'backendRequest'> | null

  constructor(credentials: () => Credentials | null, client?: Pick<BackendClient, 'backendRequest'>) {
    this.credentials = credentials
    this.client = client ?? null
  }

  async list(): Promise<SkillMarketEntry[]> {
    const account = this.credentials()
    if (!account) throw new Error('请先登录工作台以获取可下载技能')
    const client = this.client ?? new BackendClient()
    const signed = this.client !== null
    const response = await client.backendRequest<Response>(
      normalizeBackendBase(account.backendBase),
      '/workstation/skills',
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
    if (!response.ok) throw new Error(`无法获取技能商店 (${response.status})，请检查工作台授权`)
    const { items } = (await response.json()) as { items: SkillMarketEntry[] }
    if (account.apiKeyId !== this.credentials()?.apiKeyId) throw new Error('账号已切换，请刷新')
    return items
  }
}
