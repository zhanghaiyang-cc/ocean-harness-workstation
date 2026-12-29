/**
 * Pure schedule maths. Mirrors the semantics of the backend's schedule_rules
 * (interval / once / daily / weekly / biweekly / monthly / yearly) minus the
 * timezone library: every rule is wall-clock fields interpreted in the host's
 * local timezone, and every timestamp crossing this module is epoch millis.
 *
 * A slot must never fire twice, so callers pass the last handled instant and
 * this module answers "what comes strictly after it".
 */
import type { RepeatType, ScheduleRule } from './types.ts'

const MIN_INTERVAL_MINUTES = 5
const MAX_INTERVAL_MINUTES = 60 * 24 * 30
/** Enumerating calendar days must terminate; ~40 years covers every rule. */
const MAX_SCAN = 366 * 40

export class ScheduleRuleError extends Error {}

/** ISO weekday: Monday=1 … Sunday=7 (JS Date gives Sunday=0). */
export function weekdayOf(date: Date): number {
  return date.getDay() === 0 ? 7 : date.getDay()
}

/** Local civil day as a counter (UTC midnight of the Y/M/D triple). */
function civilDay(date: Date): number {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000)
}

/** Monday-based week index; stable across DST because it uses civil days. */
function weekIndexOf(date: Date): number {
  // 1970-01-01 (civil day 0) was a Thursday, so Monday of that week is −3.
  return Math.floor((civilDay(date) + 3) / 7)
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function parseTime(value: string | undefined): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec((value ?? '').trim())
  if (!match) throw new ScheduleRuleError('时间格式必须是 HH:MM')
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) throw new ScheduleRuleError('时间超出范围')
  return { hour, minute }
}

function positiveInt(value: unknown, field: string, low: number, high: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(parsed) || parsed < low || parsed > high) {
    throw new ScheduleRuleError(`${field} 超出范围`)
  }
  return parsed
}

function atLocal(year: number, monthIndex: number, day: number, hour: number, minute: number): number {
  return new Date(year, monthIndex, day, hour, minute, 0, 0).getTime()
}

function daysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate()
}

/** Drop empty fields and enforce per-type invariants. Throws on invalid rules. */
export function normalizeRule(rule: ScheduleRule): ScheduleRule {
  switch (rule.type) {
    case 'interval':
      return {
        type: 'interval',
        intervalMinutes: positiveInt(
          rule.intervalMinutes,
          '间隔分钟',
          MIN_INTERVAL_MINUTES,
          MAX_INTERVAL_MINUTES,
        ),
      }
    case 'once':
      if (typeof rule.at !== 'number' || !Number.isFinite(rule.at)) {
        throw new ScheduleRuleError('单次任务必须指定执行时间')
      }
      return { type: 'once', at: Math.floor(rule.at) }
    case 'daily': {
      const { hour, minute } = parseTime(rule.time)
      return { type: 'daily', time: `${pad(hour)}:${pad(minute)}` }
    }
    case 'weekly':
    case 'biweekly': {
      const { hour, minute } = parseTime(rule.time)
      const days = Array.isArray(rule.weekdays) ? [...new Set(rule.weekdays)] : []
      if (days.length === 0) throw new ScheduleRuleError('每周/每双周至少要选一天')
      const weekdays = days.map((day) => positiveInt(day, '星期', 1, 7)).sort((a, b) => a - b)
      return { type: rule.type, time: `${pad(hour)}:${pad(minute)}`, weekdays }
    }
    case 'monthly': {
      const { hour, minute } = parseTime(rule.time)
      return { type: 'monthly', time: `${pad(hour)}:${pad(minute)}`, day: positiveInt(rule.day, '日期', 1, 31) }
    }
    case 'yearly': {
      const { hour, minute } = parseTime(rule.time)
      return {
        type: 'yearly',
        time: `${pad(hour)}:${pad(minute)}`,
        month: positiveInt(rule.month, '月份', 1, 12),
        day: positiveInt(rule.day, '日期', 1, 31),
      }
    }
    default:
      throw new ScheduleRuleError('不支持的重复类型')
  }
}

/**
 * The first instant matching the rule strictly after `after` (or equal to it
 * when `inclusive`). Returns null when a one-shot already passed or `validUntil`
 * cuts it off. Month-end rules simply skip months that lack the day.
 */
export function nextRunAt(
  rule: ScheduleRule,
  after: number,
  options: { inclusive?: boolean; validUntil?: number | null } = {},
): number | null {
  const normalized = normalizeRule(rule)
  const inclusive = options.inclusive === true
  const cutoff = options.validUntil ?? null
  const ok = (candidate: number): boolean =>
    (candidate > after || (inclusive && candidate === after)) && (cutoff === null || candidate < cutoff)

  if (normalized.type === 'interval') {
    const candidate = after + normalized.intervalMinutes! * 60_000
    return cutoff !== null && candidate >= cutoff ? null : candidate
  }
  if (normalized.type === 'once') {
    return ok(normalized.at!) ? normalized.at! : null
  }

  const { hour, minute } = parseTime(normalized.time)
  const start = new Date(after)

  if (normalized.type === 'daily') {
    for (let offset = 0; offset <= 2; offset += 1) {
      const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset)
      const candidate = atLocal(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute)
      if (ok(candidate)) return candidate
    }
    return null
  }

  if (normalized.type === 'weekly' || normalized.type === 'biweekly') {
    const days = new Set(normalized.weekdays!)
    const everyOther = normalized.type === 'biweekly'
    // Two full weeks of scanning finds every weekday pattern.
    for (let offset = 0; offset <= 14; offset += 1) {
      const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset)
      if (!days.has(weekdayOf(day))) continue
      if (everyOther && ((weekIndexOf(day) % 2) + 2) % 2 !== 0) continue
      const candidate = atLocal(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute)
      if (ok(candidate)) return candidate
    }
    return null
  }

  if (normalized.type === 'monthly') {
    const wanted = normalized.day!
    for (let scan = 0; scan < MAX_SCAN; scan += 1) {
      const cursor = new Date(start.getFullYear(), start.getMonth() + scan, 1)
      if (wanted > daysInMonth(cursor.getFullYear(), cursor.getMonth())) continue
      const candidate = atLocal(cursor.getFullYear(), cursor.getMonth(), wanted, hour, minute)
      if (ok(candidate)) return candidate
      if (cutoff !== null && candidate >= cutoff) return null
    }
    return null
  }

  // yearly
  const wantedMonth = normalized.month! - 1
  const wantedDay = normalized.day!
  for (let scan = 0; scan < MAX_SCAN / 12; scan += 1) {
    const year = start.getFullYear() + scan
    if (wantedDay > daysInMonth(year, wantedMonth)) continue
    const candidate = atLocal(year, wantedMonth, wantedDay, hour, minute)
    if (ok(candidate)) return candidate
    if (cutoff !== null && candidate >= cutoff) return null
  }
  return null
}

/** The next `count` runs after `from`, for previews. */
export function upcomingRuns(
  rule: ScheduleRule,
  from: number,
  options: { count?: number; validUntil?: number | null } = {},
): number[] {
  const count = options.count ?? 3
  const result: number[] = []
  let cursor = nextRunAt(rule, from, { validUntil: options.validUntil })
  let guard = 0
  while (cursor !== null && result.length < count && guard < 1000) {
    result.push(cursor)
    if (rule.type === 'once') break
    cursor = nextRunAt(rule, cursor, { validUntil: options.validUntil })
    guard += 1
  }
  return result
}

/**
 * One tick's worth of due work, given the known pending instant `pendingAt`.
 *
 * Interval rules cannot look backwards (an offset has no phase), so this takes
 * the pending instant itself rather than re-deriving it. At most one slot is
 * handed back for execution; anything older than `compensateMs` is reported as
 * skipped so a laptop waking from sleep does not replay an afternoon of runs.
 */
export function dueSlots(
  rule: ScheduleRule,
  pendingAt: number,
  now: number,
  compensateMs = 86_400_000,
): { due: number | null; skipped: number[] } {
  const skipped: number[] = []
  if (pendingAt > now) return { due: null, skipped }
  let cursor: number | null = pendingAt
  let due: number | null = null
  let guard = 0
  while (cursor !== null && cursor <= now && guard < 1000) {
    if (now - cursor > compensateMs) skipped.push(cursor)
    else if (due === null) due = cursor
    else skipped.push(cursor)
    if (rule.type === 'once') break
    cursor = nextRunAt(rule, cursor)
    guard += 1
  }
  return { due, skipped }
}

const WEEKDAY_NAMES = ['一', '二', '三', '四', '五', '六', '日']

const REPEAT_LABELS: Record<RepeatType, string> = {
  interval: '间隔',
  once: '单次',
  daily: '每天',
  weekly: '每周',
  biweekly: '每双周',
  monthly: '每月',
  yearly: '每年',
}

export const REPEAT_OPTIONS: Array<{ value: RepeatType; label: string }> = (
  Object.keys(REPEAT_LABELS) as RepeatType[]
).map((value) => ({ value, label: REPEAT_LABELS[value] }))

export const WORKDAY_WEEKDAYS = [1, 2, 3, 4, 5]
export const WEEKDAY_LABELS = WEEKDAY_NAMES.map((name, index) => ({ value: index + 1, label: `周${name}` }))

/** One-line summary for cards and lists, e.g. 「工作日 04:00」. */
export function describeRule(rule: ScheduleRule): string {
  let normalized: ScheduleRule
  try {
    normalized = normalizeRule(rule)
  } catch {
    return '规则无效'
  }
  const clock = normalized.time ?? ''
  switch (normalized.type) {
    case 'interval': {
      const minutes = normalized.intervalMinutes ?? 0
      return minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`
    }
    case 'once':
      return `单次 ${formatRunTime(normalized.at ?? 0)}`
    case 'daily':
      return `每天 ${clock}`
    case 'weekly': {
      const days = normalized.weekdays ?? []
      if (days.length === 5 && WORKDAY_WEEKDAYS.every((day) => days.includes(day))) {
        return `工作日 ${clock}`
      }
      return `每周${days.map((day) => WEEKDAY_NAMES[day - 1]).join('、')} ${clock}`
    }
    case 'biweekly':
      return `每双周${(normalized.weekdays ?? []).map((day) => WEEKDAY_NAMES[day - 1]).join('、')} ${clock}`
    case 'monthly':
      return `每月 ${normalized.day} 日 ${clock}`
    case 'yearly':
      return `每年 ${normalized.month} 月 ${normalized.day} 日 ${clock}`
    default:
      return '规则无效'
  }
}

export function formatRunTime(at: number): string {
  const date = new Date(at)
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 「2 天后执行」 / 「3 小时后执行」 / 「即将执行」. */
export function describeCountdown(nextRunAt: number | null, now: number): string {
  if (nextRunAt === null) return '未排期'
  const delta = nextRunAt - now
  if (delta <= 0) return '即将执行'
  const minutes = Math.round(delta / 60_000)
  if (minutes < 60) return `${minutes} 分钟后执行`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时后执行`
  return `${Math.round(hours / 24)} 天后执行`
}

export { MIN_INTERVAL_MINUTES }