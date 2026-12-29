import type { ApprovalRecord, Task, TaskStatus, TimelineEvent } from '../shared/types.ts'
import { foldTimeline } from '../shared/projection.ts'

const STATUS_LABEL: Record<TaskStatus, string> = {
  queued: '待排队',
  running: '进行中',
  needs_you: '等你处理',
  review: '已完成',
  accepted: '已完成',
  cancelled: '已取消',
}

const STATUS_DOT: Record<TaskStatus, string> = {
  queued: '',
  running: 'run',
  needs_you: 'warn',
  review: 'ok',
  accepted: 'ok',
  cancelled: 'err',
}

export function statusLabel(status: TaskStatus): string {
  return STATUS_LABEL[status]
}

export function statusDot(status: TaskStatus): string {
  return STATUS_DOT[status]
}

export function shortModel(model: Task['model']): string {
  return model ? model.model : '默认'
}

export function relativeTime(at: number): string {
  const delta = Date.now() - at
  const minutes = Math.floor(delta / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

/** Absolute moment for the per-message stamp: `12月8日 16:22`, year only if not this year. */
export function formatStamp(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const sameYear = date.getFullYear() === new Date().getFullYear()
  const day = `${date.getMonth() + 1}月${date.getDate()}日`
  return sameYear ? `${day} ${clock}` : `${date.getFullYear()}年${day} ${clock}`
}

/** Render-ready rows: folded, so a live stream and a replayed log look identical. */
export function displayRows(events: TimelineEvent[]): TimelineEvent[] {
  // Info markers are turn-boundary noise (kept in old logs); only warn/error rows matter.
  return foldTimeline(events).filter((event) => !(event.kind === 'marker' && event.level === 'info'))
}

export function pendingApprovals(approvals: ApprovalRecord[], taskId: string | null): ApprovalRecord[] {
  return approvals.filter((entry) => entry.taskId === taskId && entry.outcome === 'pending')
}