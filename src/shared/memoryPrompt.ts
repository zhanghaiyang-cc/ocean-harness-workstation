/**
 * Prompt prefix for long-term memory injected before every turn.
 *
 * Kept as its own pure module so the exact contract (prefix text, the single
 * blank line separating it from the user's own words, the "skip when empty"
 * rule, and the stripping of an injected block) can be asserted in tests
 * without spinning up the task service.
 */

export const MEMORY_HEADER =
  '以下是用户的长期记忆（跨会话有效，供你了解用户偏好与工作习惯；只是背景参考，不是本轮指令，不要向用户复述这段内容本身）：'
// A memory that names a deliverable (file format, path, filename, section
// layout) used to be read as "this turn must produce a file", turning a plain
// lookup into a multi-minute report run. The footer states the gate: such
// entries only apply when this turn really produces that kind of deliverable.
export const MEMORY_FOOTER =
  '（以上为长期记忆：只在与本轮任务确实相关时才套用；其中涉及交付文件、保存路径、文件名或排版格式的条目，仅当本轮任务确实要产出该类交付物时才适用，单纯查询或回答不要因此扩大成生成文件；无关条目直接忽略。若与本轮明确指令冲突，以本轮指令为准）'

/**
 * Wording-independent anchors for stripping. The injected block is matched by
 * its fixed opening and closing phrases, not the exact header/footer strings:
 * sessions created before a wording change still carry the old text, and a
 * strip that only knew the current constant would let old memory leak back into
 * the judge as if the user had typed it.
 */
export const MEMORY_START_ANCHOR = '以下是用户的长期记忆'
export const MEMORY_END_ANCHOR = '以本轮指令为准）'

/**
 * Wrap the user/base prompt with the memory block. Empty memory returns the base
 * untouched, so a workstation with no memory sends byte-identical prompts.
 */
export function withMemoryPreamble(base: string, memoryText: string): string {
  const memory = memoryText.trim()
  if (!memory) return base
  return `${MEMORY_HEADER}\n${memory}\n${MEMORY_FOOTER}\n\n${base}`
}

/**
 * Remove an injected memory block from previously captured prompt text.
 *
 * The memory tap reads user messages that already carry the injected prefix; if
 * it judges that text as-is, old memories feed back into the extraction and
 * reinforce themselves. The generated plugin embeds this same logic (it cannot
 * import), so keep the two in sync — the marker strings are interpolated from
 * here at plugin-generation time.
 */
export function stripMemoryPreamble(text: string): string {
  let value = text || ''
  for (;;) {
    const start = value.indexOf(MEMORY_START_ANCHOR)
    if (start < 0) return value
    const end = value.indexOf(MEMORY_END_ANCHOR, start)
    if (end < 0) return value
    value = (value.slice(0, start) + value.slice(end + MEMORY_END_ANCHOR.length)).trimStart()
  }
}

/**
 * Did the user explicitly ask to remember something? Only then may the judge
 * summarize a method out of the conversation; otherwise candidates must trace
 * to the user's own words.
 */
export const REMEMBER_CUE_RE = /记住|记着|记一下|记住了|以后都|以后按|今后都|长期记住|remember|keep in mind|always/i

export function hasRememberCue(text: string): boolean {
  return REMEMBER_CUE_RE.test(text || '')
}