/**
 * Workspace memory: facts that only hold inside one workspace (a project's
 * conventions, delivery specs, verified steps) and must not leak into tasks of
 * other workspaces, unlike the server-side user memory that applies everywhere.
 *
 * Kept as pure helpers so the prompt format and the judge routing rules can be
 * asserted without a filesystem or the task service.
 */

export const WORKSPACE_MEMORY_HEADER =
  '以下是当前工作区的记忆（只在本工作区、与之直接相关的任务中有效；跨工作区或与用户通用偏好无关时不要套用）：'
export const WORKSPACE_MEMORY_FOOTER = '（以上为工作区记忆，若与用户本轮明确指令冲突，以本轮指令为准）'

/**
 * Wording-independent anchors, so a block injected by an older build is still
 * recognized and stripped instead of leaking back into the judge.
 */
export const WORKSPACE_MEMORY_START_ANCHOR = '以下是当前工作区的记忆'
export const WORKSPACE_MEMORY_END_ANCHOR = '以本轮指令为准）'

/**
 * Memory bucket for scheduled tasks that bind no workspace: they run in the
 * default folder, and their delivery specs are task-family facts rather than
 * cross-workspace user preferences. Not a real Workspace row.
 */
export const SCHEDULED_MEMORY_SCOPE = 'scheduled'

/**
 * Which memory bucket a task's facts belong to, if any:
 * - a task with a workspace uses that workspace's bucket;
 * - a workspace-less scheduled task falls into the shared scheduled bucket;
 * - any other workspace-less task has no bucket (null).
 */
export function resolveMemoryWorkspaceId(task: {
  workspaceId: string | null
  scheduleId?: string
}): string | null {
  if (task.workspaceId) return task.workspaceId
  if (task.scheduleId) return SCHEDULED_MEMORY_SCOPE
  return null
}

/** One entry the judge attributed to the current workspace. */
export interface WorkspaceMemoryCandidate {
  content: string
  category: string
  confidence: number
}

/**
 * Wrap the base prompt with the workspace memory block. Empty memory returns
 * the base untouched, so a workspace without memory sends byte-identical
 * prompts.
 */
export function withWorkspaceMemory(base: string, memoryText: string): string {
  const memory = memoryText.trim()
  if (!memory) return base
  return `${WORKSPACE_MEMORY_HEADER}\n${memory}\n${WORKSPACE_MEMORY_FOOTER}\n\n${base}`
}

/**
 * Remove an injected workspace-memory block from previously captured prompt
 * text, so it never feeds back into the judge as if the user had said it.
 */
export function stripWorkspaceMemory(text: string): string {
  let value = text || ''
  for (;;) {
    const start = value.indexOf(WORKSPACE_MEMORY_START_ANCHOR)
    if (start < 0) return value
    const end = value.indexOf(WORKSPACE_MEMORY_END_ANCHOR, start)
    if (end < 0) return value
    value = (value.slice(0, start) + value.slice(end + WORKSPACE_MEMORY_END_ANCHOR.length)).trimStart()
  }
}

/** Render items as a numbered list; matches the server profile's `"1. ..."` shape. */
export function renderWorkspaceMemory(items: ReadonlyArray<{ content: string }>): string {
  return items
    .map((item) => item.content.trim())
    .filter(Boolean)
    .map((content, index) => `${index + 1}. ${content}`)
    .join('\n')
}
