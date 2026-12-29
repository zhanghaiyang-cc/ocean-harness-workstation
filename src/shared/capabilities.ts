/**
 * Composer-pinned capabilities (技能 / 工具 picked from the「+」menu).
 *
 * A chip is not a promise that the agent must use it, it is an explicit
 * per-turn instruction: "prefer this capability for this request". Kept as a
 * pure module so the exact prompt wording can be asserted in tests without a
 * task service, and so both processes parse the IPC payload the same way.
 */
import type { PromptCapability } from './types.ts'

const MAX_ITEMS = 12
const MAX_NAME = 120
const MAX_DESCRIPTION = 300

function clean(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : ''
}

/** Parse the renderer payload; malformed entries are dropped, not trusted. */
export function normalizeCapabilities(input: unknown): PromptCapability[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const result: PromptCapability[] = []
  for (const item of input) {
    const value = item as Partial<PromptCapability>
    const kind = value?.kind === 'skill' || value?.kind === 'tool' ? value.kind : null
    const id = clean(value?.id, MAX_NAME)
    const name = clean(value?.name, MAX_NAME) || id
    if (!kind || !id) continue
    const key = `${kind}:${id}`
    if (seen.has(key)) continue
    seen.add(key)
    const description = clean(value?.description, MAX_DESCRIPTION)
    result.push({ kind, id, name, ...(description ? { description } : {}) })
    if (result.length >= MAX_ITEMS) break
  }
  return result
}

/**
 * The prompt block that tells the agent which capabilities this turn asks for.
 * Empty input returns '' so an ordinary turn stays byte-identical.
 */
export function renderCapabilityPreamble(capabilities: PromptCapability[]): string {
  if (capabilities.length === 0) return ''
  const skills = capabilities.filter((item) => item.kind === 'skill')
  const tools = capabilities.filter((item) => item.kind === 'tool')
  const lines = ['本轮用户从输入框显式指定优先使用以下能力（属于本轮指令，优先于默认选择）：']
  if (skills.length > 0) {
    lines.push('技能（先 read 对应的 SKILL.md 再按其中步骤执行）：')
    for (const item of skills) {
      lines.push(`- ${item.id}${item.description ? `：${item.description}` : ''}`)
    }
  }
  if (tools.length > 0) {
    lines.push('工具（可用时通过对应 MCP 工具完成相关步骤）：')
    for (const item of tools) {
      lines.push(`- ${item.id}${item.description ? `：${item.description}` : ''}`)
    }
  }
  lines.push('若该能力无法满足当前请求，说明原因后再改用其他方式，不要静默忽略。')
  return lines.join('\n')
}

/**
 * Prepend the capability block to the outgoing prompt. It sits after any
 * memory preamble but before the user's own words, so the newest instruction
 * stays closest to the request text.
 */
export function withCapabilityPreamble(base: string, capabilities: PromptCapability[]): string {
  const block = renderCapabilityPreamble(capabilities)
  return block ? `${block}\n\n${base}` : base
}
