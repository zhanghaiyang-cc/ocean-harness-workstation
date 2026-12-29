/**
 * AI-generated commit messages for the git panel. Runs in the main process so
 * the key never reaches the renderer; uses the user's default model when the
 * commit box is left empty.
 */
import type { AppSettings, ModelRef } from '../../shared/types.ts'
import { effectiveProviders, pickDefaultModel } from './BackendModels.ts'
import { BackendClient, BackendHttpError } from './BackendClient.ts'
import type { GitCommitDigest } from './GitGraph.ts'

export interface CommitMessageDeps {
  getSettings: () => AppSettings
  resolveCredential: (apiKeyEnv: string) => string | undefined
  /** Signed transport for the managed ocean_harness provider. */
  backendClient?: BackendClient
  /** Backend API base including /v1. */
  backendBase?: () => string
}

const TIMEOUT_MS = 90_000
const MAX_DIFF_CHARS = 24_000
const MAX_MESSAGE_CHARS = 2_000

export function buildCommitPrompt(digest: GitCommitDigest): string {
  const parts: string[] = []
  if (digest.branch) parts.push(`当前分支：${digest.branch}`)
  if (digest.files.length > 0) {
    parts.push(`变更文件（git status）：\n${digest.files.join('\n')}`)
  }
  if (digest.untracked.length > 0) {
    parts.push(`新增未跟踪文件：\n${digest.untracked.join('\n')}`)
  }
  if (digest.diff.trim()) {
    const diff = digest.diff.length > MAX_DIFF_CHARS ? `${digest.diff.slice(0, MAX_DIFF_CHARS)}\n…（diff 已截断）` : digest.diff
    parts.push(`差异（git diff HEAD）：\n${diff}`)
  }
  if (digest.recent.length > 0) {
    parts.push(`仓库近期提交标题（用于模仿风格，不要照抄）：\n${digest.recent.join('\n')}`)
  }
  if (digest.truncated) parts.push('（注意：本次变更过大，以上内容有截断，请依据可见部分概括）')
  return parts.join('\n\n')
}

/**
 * Models love wrapping output in fences or prefacing it with a label. Strip
 * that so the textarea holds exactly the message the user would type.
 */
export function cleanCommitMessage(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').trim()
  const fence = text.match(/^```[^\n]*\n([\s\S]*?)\n?```$/)
  if (fence) text = fence[1].trim()
  text = text.replace(/^(提交说明|commit message|message)\s*[:：]\s*/i, '')
  text = text.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '').trim()
  return text.slice(0, MAX_MESSAGE_CHARS)
}

export async function generateCommitMessage(
  deps: CommitMessageDeps,
  digest: GitCommitDigest,
): Promise<{ ok: boolean; message?: string; model?: string; error?: string }> {
  if (!digest.ok) return { ok: false, error: digest.error ?? '读取变更失败' }
  if (digest.files.length === 0) return { ok: false, error: '没有可提交的变更' }

  const settings = deps.getSettings()
  // The generator speaks OpenAI /chat/completions only, so never pick an
  // anthropic-messages route: it would 404 on every request.
  const providers = effectiveProviders(settings).filter(
    (entry) => (entry.api ?? 'openai-completions') === 'openai-completions',
  )
  const picked: ModelRef | null = pickDefaultModel(settings.defaultModel, providers)
  if (!picked) return { ok: false, error: '没有可用的 OpenAI 兼容模型：请先登录 ocean_harness 或添加自定义模型' }
  const provider = providers.find((entry) => entry.id === picked.provider)
  const managed = provider?.managed === true
  let baseURL = ''
  let apiKey = ''
  if (managed) {
    if (!deps.backendClient || !deps.backendBase) {
      return { ok: false, error: '托管提供方需要已登录的工作站会话' }
    }
    baseURL = deps.backendBase()
  } else {
    if (!provider?.baseURL) return { ok: false, error: `提供方 ${picked.provider} 缺少 Base URL` }
    baseURL = provider.baseURL
    apiKey = deps.resolveCredential(provider.apiKeyEnv) ?? ''
    if (!apiKey) return { ok: false, error: `提供方 ${picked.provider} 的密钥缺失，请重新登录或填写 Key` }
  }
  const client = deps.backendClient ?? new BackendClient()

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    let body: {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>
    }
    try {
      body = await client.backendRequest(baseURL, '/chat/completions', {
        method: 'POST',
        json: {
          model: picked.model,
          temperature: 0.2,
          max_tokens: 1024,
          messages: [
            { role: 'system', content: systemPrompt() },
            { role: 'user', content: buildCommitPrompt(digest) },
          ],
        },
        ...(managed
          ? {}
          : {
              headers: { authorization: `Bearer ${apiKey}` },
              signed: false,
              auth: false,
            }),
        signal: controller.signal,
      })
    } catch (error) {
      if (error instanceof BackendHttpError) {
        if (error.status === 401) return { ok: false, error: '密钥无效或缺失 (401)' }
        return { ok: false, error: `生成失败 (${error.status}) ${error.detail.slice(0, 200)}` }
      }
      throw error
    }
    const content = body.choices?.[0]?.message?.content ?? ''
    const message = cleanCommitMessage(content)
    if (!message) {
      const reason = body.choices?.[0]?.finish_reason ?? 'unknown'
      return { ok: false, error: `模型返回空内容（finish_reason=${reason}）` }
    }
    return { ok: true, message, model: picked.model }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return { ok: false, error: `生成超时（${TIMEOUT_MS / 1000}s）` }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }
}

function systemPrompt(): string {
  return [
    '你是资深工程师，负责为一次代码变更撰写 Git 提交说明。',
    '要求：',
    '1. 第一行是标题：形如 `feat(scope): 中文描述` / `fix(scope): …` / `refactor(scope): …`，不超过 72 个字符；scope 取自最相关的模块或目录。',
    '2. 若变更不止一处，在标题下空一行写正文，用 `- ` 列 1–5 条要点，说明改了什么、为什么。',
    '3. 使用中文描述；技术标识（文件名、函数名、命令）保留原样。',
    '4. 只输出提交说明本身，不要代码围栏、不要“提交说明：”前缀、不要任何解释或客套话。',
    '5. 若提供近期提交标题，模仿其语言与格式习惯，但不要照抄文字。',
  ].join('\n')
}
