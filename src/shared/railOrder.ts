/**
 * Ordering for the rail's workspace and 最近 lists: pinned entries float to the
 * top. Several pinned entries sort by name (zh-CN collation); everything else
 * keeps its natural order (workspaces as stored, sessions by newest first).
 */
import type { Task, Workspace } from './types.ts'

type PinnableWorkspace = Pick<Workspace, 'name' | 'pinnedAt'>
type PinnableTask = Pick<Task, 'title' | 'updatedAt' | 'pinnedAt'>

function byName(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN')
}

export function orderWorkspaces<T extends PinnableWorkspace>(workspaces: readonly T[]): T[] {
  const pinned = workspaces
    .filter((workspace) => Boolean(workspace.pinnedAt))
    .sort((a, b) => byName(a.name, b.name))
  const rest = workspaces.filter((workspace) => !workspace.pinnedAt)
  return [...pinned, ...rest]
}

export function orderRecentTasks<T extends PinnableTask>(tasks: readonly T[]): T[] {
  const pinned = tasks
    .filter((task) => Boolean(task.pinnedAt))
    .sort((a, b) => byName(a.title, b.title))
  const rest = tasks
    .filter((task) => !task.pinnedAt)
    .sort((a, b) => b.updatedAt - a.updatedAt)
  return [...pinned, ...rest]
}
