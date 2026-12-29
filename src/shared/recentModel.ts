import type { ModelRef, PermissionMode, Task } from './types.ts'

/**
 * The model a new session should start on: the session the user is looking at,
 * else the most recently touched session that still has one. Null means no
 * session carries a model, so the caller falls back to its saved default.
 */
export function lastUsedModel(current: Task | null, tasks: Task[]): ModelRef | null {
  if (current?.model) return current.model
  let newest: Task | null = null
  for (const task of tasks) {
    if (!task.model || task.archivedAt) continue
    if (!newest || task.updatedAt > newest.updatedAt) newest = task
  }
  return newest?.model ?? null
}

/**
 * 新会话默认沿用的权限模式：当前会话优先，其次是最近更新时间中带权限记录的会话；
 * 都没有时兜底 auto，与历史会话缺省行为保持一致。
 */
export function lastUsedPermissionMode(current: Task | null, tasks: Task[]): PermissionMode {
  if (current?.permissionMode) return current.permissionMode
  let newest: Task | null = null
  for (const task of tasks) {
    if (!task.permissionMode || task.archivedAt) continue
    if (!newest || task.updatedAt > newest.updatedAt) newest = task
  }
  return newest?.permissionMode ?? 'auto'
}
