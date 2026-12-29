/**
 * 模型族推断：异质性看族不看通道。同一网关里 qwen/glm/deepseek 三家并存时，
 * 跨族双审依然成立。表移植自 hdr-gate tools/llm.py 的 FAMILY_HINTS。
 */
const FAMILY_HINTS: Array<[string, string]> = [
  ['qwen', 'qwen'],
  ['glm', 'zhipu'],
  ['chatglm', 'zhipu'],
  ['deepseek', 'deepseek'],
  ['claude', 'anthropic'],
  ['gpt', 'openai'],
  ['o1', 'openai'],
  ['o3', 'openai'],
  ['kimi', 'moonshot'],
  ['moonshot', 'moonshot'],
  ['hunyuan', 'tencent'],
  ['ernie', 'baidu'],
  ['doubao', 'bytedance'],
  ['minimax', 'minimax'],
  ['decision-model', 'domain'],
]

export function inferFamily(model: string): string {
  const m = model.toLowerCase()
  for (const [prefix, family] of FAMILY_HINTS) {
    if (m.startsWith(prefix) || m.includes(`/${prefix}`) || m.includes(`-${prefix}`)) {
      return family
    }
  }
  return m.split('-')[0].split(':')[0]
}

/** 两位审稿人是否跨族（full）还是同族（session，降级为多会话复核）。 */
export function reviewHeterogeneity(modelA: string, modelB: string): 'full' | 'session' {
  return inferFamily(modelA) === inferFamily(modelB) ? 'session' : 'full'
}