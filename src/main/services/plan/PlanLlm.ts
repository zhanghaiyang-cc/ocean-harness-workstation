/**
 * 计划模式的 API 角色调用：主进程直连 OpenAI 兼容 /chat/completions。
 * 审稿/合并/冷读A 没有仓库权限，只拿文档正文；密钥从 SecretStore 取，
 * 永不进 settings 或渲染层。
 */
import type { AppSettings, ModelRef, PlanRoleConfig } from '../../../shared/types.ts'
import { effectiveProviders } from '../BackendModels.ts'
import { BackendClient, BackendHttpError } from '../BackendClient.ts'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ChatResult {
  text: string
  usage: { promptTokens: number; completionTokens: number }
  model: string
  provider: string
  elapsedMs: number
}

export interface PlanLlmDeps {
  getSettings: () => AppSettings
  resolveCredential: (apiKeyEnv: string) => string | undefined
  /** 托管提供方走签名 BackendClient；自定义提供方仍用其自身 Key。 */
  backendClient?: BackendClient
  backendBase?: () => string
  /** 进度回调（重试/空正文），写进时间线 marker。 */
  onEvent?: (message: string) => void
}

const TIMEOUT_MS = 600_000
const RETRIES = 1

export class PlanLlm {
  private readonly deps: PlanLlmDeps

  constructor(deps: PlanLlmDeps) {
    this.deps = deps
  }

  /** 解析角色绑定；模型不在当前可用池里时给出可读错误。 */
  resolve(role: PlanRoleConfig, defaults: { temperature: number; maxTokens: number }): {
    model: ModelRef
    baseURL: string
    apiKey: string
    managed: boolean
    temperature: number
    maxTokens: number
  } {
    if (!role.model) throw new Error('该角色未配置模型，请到 设置 · 计划 中选择')
    const providers = effectiveProviders(this.deps.getSettings())
    const provider = providers.find((entry) => entry.id === role.model!.provider)
    if (!provider) throw new Error(`模型提供方 ${role.model.provider} 不可用（未登录或已删除）`)
    if (!(provider.models ?? []).includes(role.model.model)) {
      throw new Error(`模型 ${role.model.model} 不在 ${provider.id} 的可用列表里，请到 设置 · 计划 重新选择`)
    }
    const managed = provider.managed === true
    if (managed) {
      if (!this.deps.backendClient || !this.deps.backendBase) {
        throw new Error(`提供方 ${provider.id} 需要已登录的工作站会话`)
      }
      return {
        model: role.model,
        baseURL: this.deps.backendBase(),
        apiKey: '',
        managed: true,
        temperature: role.temperature ?? defaults.temperature,
        maxTokens: role.maxTokens ?? defaults.maxTokens,
      }
    }
    if (!provider.baseURL) throw new Error(`提供方 ${provider.id} 缺少 Base URL`)
    const apiKey = this.deps.resolveCredential(provider.apiKeyEnv)
    if (!apiKey) throw new Error(`提供方 ${provider.id} 的密钥缺失，请重新登录或重新填写 Key`)
    return {
      model: role.model,
      baseURL: provider.baseURL.replace(/\/+$/, ''),
      apiKey,
      managed: false,
      temperature: role.temperature ?? defaults.temperature,
      maxTokens: role.maxTokens ?? defaults.maxTokens,
    }
  }

  async chat(
    role: PlanRoleConfig,
    messages: ChatMessage[],
    defaults: { temperature: number; maxTokens: number },
  ): Promise<ChatResult> {
    const bound = this.resolve(role, defaults)
    let lastError: Error | null = null
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      if (attempt > 0) this.deps.onEvent?.(`重试第 ${attempt} 次（${bound.model.model}）`)
      const started = Date.now()
      try {
        return await this.post(bound, messages, started)
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        // 空正文（配额被思维链吃满）重试也没用，直接报给用户抬配额。
        if (lastError.message.includes('空正文')) throw lastError
        this.deps.onEvent?.(`调用失败：${lastError.message}`)
      }
    }
    throw lastError ?? new Error('调用失败')
  }

  private async post(
    bound: {
      model: ModelRef
      baseURL: string
      apiKey: string
      managed: boolean
      temperature: number
      maxTokens: number
    },
    messages: ChatMessage[],
    started: number,
  ): Promise<ChatResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const client = this.deps.backendClient ?? new BackendClient()
      let body: {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }
      try {
        body = await client.backendRequest(bound.baseURL, '/chat/completions', {
          method: 'POST',
          json: {
            model: bound.model.model,
            messages,
            temperature: bound.temperature,
            max_tokens: bound.maxTokens,
          },
          ...(bound.managed
            ? {}
            : {
                headers: { authorization: `Bearer ${bound.apiKey}` },
                signed: false,
                auth: false,
              }),
          signal: controller.signal,
        })
      } catch (error) {
        if (error instanceof BackendHttpError) {
          if (error.status === 401) {
            throw new Error(`[${bound.model.provider}/${bound.model.model}] 密钥无效或缺失 (401)`)
          }
          throw new Error(
            `[${bound.model.provider}/${bound.model.model}] 调用失败 (${error.status}) ${error.detail.slice(0, 200)}`,
          )
        }
        throw error
      }
      const choice = body.choices?.[0]
      const text = choice?.message?.content ?? ''
      // hdr-gate 实测：推理模型把 max_tokens 花在思维链上时正文为空，
      // 静默落盘会让下一阶段拿空清单继续——必须在这里拦住。
      if (text.trim().length <= 2) {
        const reason = choice?.finish_reason ?? 'unknown'
        throw new Error(
          `[${bound.model.provider}/${bound.model.model}] 返回空正文（finish_reason=${reason}）。` +
          (reason === 'length'
            ? '模型把配额花在思维链上了，请在 设置 · 计划 里抬高该角色的 max_tokens。'
            : '请检查模型是否可用。'),
        )
      }
      return {
        text,
        usage: {
          promptTokens: body.usage?.prompt_tokens ?? 0,
          completionTokens: body.usage?.completion_tokens ?? 0,
        },
        model: bound.model.model,
        provider: bound.model.provider,
        elapsedMs: Date.now() - started,
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`[${bound.model.provider}/${bound.model.model}] 调用超时（${TIMEOUT_MS / 1000}s）`)
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
}