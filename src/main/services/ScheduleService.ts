/**
 * Local-only scheduler for automatic tasks.
 *
 * Owns the schedule table and the run log, computes due slots with the pure
 * helpers in `shared/scheduleRules`, and hands each due slot to TaskService as a
 * brand-new session. It never talks to DSH directly: one trigger = one real
 * task the user can open, approve and read like any other.
 *
 * At-most-once is the invariant that matters. Every entry point (tick, wake,
 * runNow) funnels through `dispatch`, which appends a `run-start` row before the
 * task exists; a restart dedupes on `scheduleId@scheduledFor`, so a crash
 * replays nothing.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Schedule, ScheduleRule, ScheduleRun, RunStatus, SyncedSchedule, Task } from '../../shared/types.ts'
import { dueSlots, nextRunAt, normalizeRule, upcomingRuns } from '../../shared/scheduleRules.ts'
import { JsonFile, JsonlFile } from '../storage/JsonStore.ts'
import { MAX_CONCURRENT_TASKS, type TaskService } from './TaskService.ts'

const TICK_MS = 30_000
const RETRY_MS = 60_000
const COMPENSATE_MS = 86_400_000
const TERMINAL: ReadonlySet<RunStatus> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
  'skipped',
])

interface Store {
  schedules: Schedule[]
}

/** One append-only line in scheduleRuns.jsonl. */
type RunEvent =
  | { kind: 'start'; run: ScheduleRun }
  | { kind: 'end'; run: ScheduleRun }
  | { kind: 'read'; at: number; ids: string[] }

export interface ScheduleDeps {
  dataDir: string
  /** Broadcast the new schedule table to the renderer. */
  onChanged: (schedules: Schedule[]) => void
  onRun: (run: ScheduleRun) => void
  onUnread: (count: number) => void
  /** Surface a finished run to the OS so an unattended user still learns of it. */
  notify: (run: ScheduleRun, schedule: Schedule) => void
  /** True when a task currently has an unanswered approval request. */
  hasPendingApproval: (taskId: string) => boolean
}

type DueResult = { due: number | null; skipped: number[] }

export class ScheduleService {
  private readonly deps: ScheduleDeps
  private readonly file: JsonFile<Store>
  private readonly runsFile: JsonlFile
  private runs: ScheduleRun[] = []
  private timer: NodeJS.Timeout | null = null
  private tasks: TaskService | null = null
  private readonly retryAt = new Map<string, number>()
  /** Serialize dispatch per schedule so tick and runNow cannot double-fire. */
  private readonly dispatching = new Set<string>()

  constructor(deps: ScheduleDeps) {
    this.deps = deps
    this.file = new JsonFile<Store>(join(deps.dataDir, 'schedules.json'), { schedules: [] })
    this.runsFile = new JsonlFile(join(deps.dataDir, 'scheduleRuns.jsonl'))
    this.loadRuns()
  }

  attach(tasks: TaskService): void {
    this.tasks = tasks
  }

  list(): Schedule[] {
    return this.file.read().schedules
  }

  listRuns(scheduleId?: string): ScheduleRun[] {
    const rows = scheduleId ? this.runs.filter((run) => run.scheduleId === scheduleId) : [...this.runs]
    return rows.sort((a, b) => b.scheduledFor - a.scheduledFor)
  }

  unreadCount(): number {
    return this.runs.filter(isUnread).length
  }

  private loadRuns(): void {
    const rows = this.runsFile.readAll<RunEvent>()
    const byId = new Map<string, ScheduleRun>()
    const order: string[] = []
    for (const row of rows) {
      if (row.kind === 'read') {
        for (const id of row.ids) {
          const run = byId.get(id)
          if (run) run.readAt = row.at
        }
        continue
      }
      const run = row.run
      if (!byId.has(run.id)) order.push(run.id)
      byId.set(run.id, { ...byId.get(run.id), ...run })
    }
    // Keep only the last 30 days so the file cannot grow without bound.
    const cutoff = Date.now() - 30 * 86_400_000
    this.runs = order.map((id) => byId.get(id)!).filter((run) => run.scheduledFor >= cutoff)
  }

  private persist(schedules: Schedule[]): void {
    this.file.write({ schedules })
    this.file.flush()
    this.deps.onChanged(schedules)
  }

  private persistRuns(event: RunEvent): void {
    if (event.kind === 'read') {
      for (const id of event.ids) {
        const run = this.runs.find((entry) => entry.id === id)
        if (run) run.readAt = event.at
      }
    } else {
      const index = this.runs.findIndex((run) => run.id === event.run.id)
      if (index >= 0) this.runs[index] = event.run
      else this.runs.push(event.run)
      this.deps.onRun(event.run)
    }
    this.runsFile.append(event)
    this.deps.onUnread(this.unreadCount())
  }

  // ---- CRUD ----

  create(input: Omit<Schedule, 'id' | 'nextRunAt' | 'lastRunAt' | 'createdAt' | 'updatedAt'>): Schedule {
    const now = Date.now()
    const rule = normalizeRule(input.rule)
    this.assertModelShape(input.model)
    const schedule: Schedule = {
      ...input,
      rule,
      id: `sch_${randomUUID().slice(0, 8)}`,
      nextRunAt: input.enabled ? nextRunAt(rule, now, { validUntil: input.validUntil }) : null,
      lastRunAt: null,
      createdAt: now,
      updatedAt: now,
    }
    const schedules = this.list()
    schedules.push(schedule)
    this.persist(schedules)
    return schedule
  }

  update(id: string, patch: Partial<Omit<Schedule, 'id' | 'createdAt'>>): Schedule {
    const schedules = this.list()
    const index = schedules.findIndex((entry) => entry.id === id)
    if (index < 0) throw new Error('定时任务不存在')
    const merged: Schedule = {
      ...schedules[index],
      ...patch,
      id,
      createdAt: schedules[index].createdAt,
      updatedAt: Date.now(),
    }
    merged.rule = normalizeRule(merged.rule)
    if (patch.model !== undefined) this.assertModelShape(merged.model)
    merged.nextRunAt = merged.enabled
      ? nextRunAt(merged.rule, Date.now(), { validUntil: merged.validUntil })
      : null
    schedules[index] = merged
    this.persist(schedules)
    return merged
  }

  toggle(id: string, enabled: boolean): Schedule {
    return this.update(id, { enabled })
  }

  /**
   * Import schedule definitions from a cloud snapshot. Entries always land
   * disabled with no run history and no workspace/local-path bindings; a
   * malformed entry is skipped on its own instead of rejecting the batch.
   */
  importMany(
    entries: readonly SyncedSchedule[],
    options: { replace?: boolean } = {},
  ): { imported: number; skipped: number } {
    const now = Date.now()
    const schedules = options.replace ? [] : this.list()
    const existing = new Set(schedules.map((entry) => entry.id))
    let imported = 0
    let skipped = 0
    for (const raw of entries) {
      try {
        if (!raw || typeof raw !== 'object') throw new Error('invalid schedule')
        const name = typeof raw.name === 'string' ? raw.name.trim() : ''
        const instruction = typeof raw.instruction === 'string' ? raw.instruction.trim() : ''
        if (!name || !instruction) throw new Error('missing schedule fields')
        const rule = normalizeRule(raw.rule)
        const model = raw.model ?? null
        this.assertModelShape(model)
        const permissionMode: Schedule['permissionMode'] =
          raw.permissionMode === 'ask' || raw.permissionMode === 'full' ? raw.permissionMode : 'auto'
        const validUntil =
          typeof raw.validUntil === 'number' && Number.isFinite(raw.validUntil) ? raw.validUntil : null
        const rawId = typeof raw.id === 'string' ? raw.id : ''
        const validRawId = /^[\w-]{1,64}$/.test(rawId)
        if (validRawId && existing.has(rawId)) {
          skipped++
          continue
        }
        const id = validRawId ? rawId : `sch_${randomUUID().slice(0, 8)}`
        const ids = Array.isArray(raw.mcpServerIds)
          ? raw.mcpServerIds.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
          : []
        const capabilities = Array.isArray(raw.capabilities) ? raw.capabilities : undefined
        const schedule: Schedule = {
          id,
          name,
          instruction,
          workspaceId: null,
          model,
          permissionMode,
          mcpServerIds: ids.length > 0 ? ids : null,
          rule,
          validUntil,
          enabled: false,
          nextRunAt: null,
          lastRunAt: null,
          ...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
          createdAt: now,
          updatedAt: now,
        }
        schedules.push(schedule)
        existing.add(id)
        imported++
      } catch {
        skipped++
      }
    }
    if (imported > 0 || options.replace) this.persist(schedules)
    return { imported, skipped }
  }

  remove(id: string): void {
    this.persist(this.list().filter((entry) => entry.id !== id))
    this.retryAt.delete(id)
  }

  /** Preview the next few runs for the editor; no side effects. */
  preview(rule: ScheduleRule, validUntil: number | null, from = Date.now()): number[] {
    try {
      return upcomingRuns(rule, from, { count: 3, validUntil })
    } catch {
      return []
    }
  }

  markRunsRead(ids?: string[]): void {
    const unread = (ids ?? this.runs.filter(isUnread).map((run) => run.id)).filter((id) =>
      this.runs.some((run) => run.id === id && isUnread(run)),
    )
    if (unread.length === 0) return
    this.persistRuns({ kind: 'read', at: Date.now(), ids: unread })
  }

  /** Opening the session a run spawned counts as reading that run's record. */
  markRunsReadByTask(taskId: string): void {
    if (!taskId) return
    const ids = this.runs
      .filter((run) => run.taskId === taskId && isUnread(run))
      .map((run) => run.id)
    if (ids.length === 0) return
    this.markRunsRead(ids)
  }

  // ---- execution ----

  /** Startup pass: park runs left mid-flight by a previous exit. */
  reconcile(tasks: Task[]): void {
    const byTask = new Map(tasks.map((task) => [task.id, task]))
    for (const run of this.runs) {
      if (run.status !== 'running' && run.status !== 'waiting') continue
      const status = taskStatusToRun(byTask.get(run.taskId ?? ''), false)
      if (status === null || status === 'running' || status === 'waiting') {
        run.status = 'interrupted'
        run.error = run.error || '应用退出导致执行中断'
        run.finishedAt = run.finishedAt ?? Date.now()
        this.persistRuns({ kind: 'end', run: { ...run } })
        continue
      }
      run.status = status
      run.finishedAt = run.finishedAt ?? Date.now()
      if (status !== 'succeeded' && !run.error) run.error = '应用退出导致执行中断'
      this.persistRuns({ kind: 'end', run: { ...run } })
    }
  }

  start(): void {
    if (this.timer) return
    this.tick()
    this.timer = setInterval(() => this.tick(), TICK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Wake-up path: sleeping does not make the calendar authoritative again. */
  wake(): void {
    this.tick()
  }

  tick(now = Date.now()): void {
    if (!this.tasks) return
    for (const schedule of this.list()) {
      if (!schedule.enabled || this.dispatching.has(schedule.id)) continue
      if ((this.retryAt.get(schedule.id) ?? 0) > now) continue
      const due = this.collectDue(schedule, now)
      if (due.due === null) continue
      if (this.tasks.runningCount() >= MAX_CONCURRENT_TASKS) {
        // No free slot: leave nextRunAt put and retry shortly.
        this.retryAt.set(schedule.id, now + RETRY_MS)
        continue
      }
      this.retryAt.delete(schedule.id)
      void this.dispatch(schedule, due.due, now, false)
    }
  }

  /** Manual 「立即执行」: run an extra turn without moving the calendar. */
  runNow(id: string, now = Date.now()): void {
    const schedule = this.list().find((entry) => entry.id === id)
    if (!schedule) throw new Error('定时任务不存在')
    if (!this.tasks) throw new Error('调度器尚未就绪')
    if (this.tasks.runningCount() >= MAX_CONCURRENT_TASKS) {
      this.retryAt.set(id, now + RETRY_MS)
      return
    }
    void this.dispatch(schedule, now, now, true)
  }

  /**
   * Decide what the next tick owes this schedule. Persists the schedule when it
   * advances past skipped slots, so a restart cannot replay them.
   */
  private collectDue(schedule: Schedule, now: number): DueResult {
    const anchor = schedule.nextRunAt
    if (anchor === null) {
      const next = nextRunAt(schedule.rule, now, { validUntil: schedule.validUntil })
      this.replaceSchedule({ ...schedule, nextRunAt: next, updatedAt: now })
      return { due: null, skipped: [] }
    }
    const window = dueSlots(schedule.rule, anchor, now, COMPENSATE_MS)
    if (window.due === null && window.skipped.length === 0) return { due: null, skipped: [] }
    for (const slot of window.skipped) this.recordSkipped(schedule, slot)
    if (window.due === null) {
      // Nothing runnable; jump past everything that is due.
      const next = nextRunAt(schedule.rule, now, { validUntil: schedule.validUntil })
      this.replaceSchedule({ ...schedule, nextRunAt: next, updatedAt: now })
      return { due: null, skipped: window.skipped }
    }
    return { due: window.due, skipped: window.skipped }
  }

  private replaceSchedule(next: Schedule): void {
    const schedules = this.list()
    const index = schedules.findIndex((entry) => entry.id === next.id)
    if (index < 0) return
    schedules[index] = next
    this.persist(schedules)
  }

  private recordSkipped(schedule: Schedule, scheduledFor: number): void {
    if (this.hasRun(schedule.id, scheduledFor)) return
    this.persistRuns({
      kind: 'end',
      run: {
        id: `run_${randomUUID().slice(0, 8)}`,
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        scheduledFor,
        status: 'skipped',
        finishedAt: Date.now(),
        error: '错过执行（应用未运行超过 24 小时）',
      },
    })
  }

  private async dispatch(
    schedule: Schedule,
    scheduledFor: number,
    now: number,
    manual: boolean,
  ): Promise<void> {
    if (!this.tasks || (!manual && this.hasRun(schedule.id, scheduledFor))) return
    this.dispatching.add(schedule.id)
    try {
      const run: ScheduleRun = {
        id: `run_${randomUUID().slice(0, 8)}`,
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        scheduledFor,
        status: 'running',
        startedAt: now,
      }
      // Claim the slot before spawning anything: a crash here replays nothing.
      this.persistRuns({ kind: 'start', run })

      // The calendar only moves for real slots. A manual 「立即执行」 is extra
      // work: it must not reset the phase of an interval or skip a calendar day.
      const current = this.list().find((entry) => entry.id === schedule.id)
      if (current && !manual) {
        const advanced: Schedule = { ...current, lastRunAt: now, updatedAt: now }
        if (current.rule.type === 'once') {
          advanced.enabled = false
          advanced.nextRunAt = null
        } else {
          advanced.nextRunAt = nextRunAt(current.rule, scheduledFor, { validUntil: current.validUntil })
        }
        this.replaceSchedule(advanced)
      }

      let task: Task
      try {
        task = this.tasks.createTask({
          workspaceId: schedule.workspaceId,
          title: schedule.name,
          goal: schedule.instruction,
          model: schedule.model,
          mcpServerIds: schedule.mcpServerIds,
          permissionMode: schedule.permissionMode,
          scheduleId: schedule.id,
          ...(schedule.writableDirectory ? { writableDirectory: schedule.writableDirectory } : {}),
          ...(schedule.attachments && schedule.attachments.length > 0
            ? { attachments: schedule.attachments }
            : {}),
          ...(schedule.capabilities && schedule.capabilities.length > 0
            ? { capabilities: schedule.capabilities }
            : {}),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.persistRuns({
          kind: 'end',
          run: { ...run, status: 'failed', error: message, finishedAt: Date.now() },
        })
        this.notifyFinish(run.scheduleId, run.id)
        return
      }

      run.taskId = task.id
      this.persistRuns({ kind: 'end', run: { ...run } })

      try {
        await this.tasks.startTask(task.id)
      } catch {
        // A racing slot can park the task; onTaskChanged settles the run.
      }
    } finally {
      this.dispatching.delete(schedule.id)
    }
  }

  /**
   * Map a task's status changes onto its run. Called by runtime on every
   * onTaskChanged; idempotent because a terminal run returns at once.
   */
  onTaskChanged(task: Task): void {
    if (!task.scheduleId) return
    const run = this.runs.find((entry) => entry.taskId === task.id)
    if (!run || TERMINAL.has(run.status)) return
    const next = taskStatusToRun(task, this.deps.hasPendingApproval(task.id))
    if (next === null || next === run.status) return
    run.status = next
    if (TERMINAL.has(next)) {
      run.finishedAt = Date.now()
      if (next === 'succeeded') run.summary = this.summaryOf(task.id)
      if (next === 'failed') run.error = task.lastError || '执行未能完成'
      if (next === 'succeeded' || next === 'failed') this.notifyFinish(run.scheduleId, run.id)
    } else {
      run.error = undefined
    }
    this.persistRuns({ kind: 'end', run: { ...run } })
  }

  /** Called when a task is deleted: its run must not wait forever. */
  onTaskDeleted(task: Task): void {
    if (!task.scheduleId) return
    const run = this.runs.find((entry) => entry.taskId === task.id)
    if (!run || TERMINAL.has(run.status)) return
    run.status = 'cancelled'
    run.finishedAt = run.finishedAt ?? Date.now()
    this.persistRuns({ kind: 'end', run: { ...run } })
  }

  private summaryOf(taskId: string): string {
    if (!this.tasks) return ''
    const events = this.tasks.getTimeline(taskId)
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if ((event.kind === 'assistant' || event.kind === 'partial') && event.text.trim()) {
        return truncate(event.text)
      }
    }
    return ''
  }

  private hasRun(scheduleId: string, scheduledFor: number): boolean {
    return this.runs.some((run) => run.scheduleId === scheduleId && run.scheduledFor === scheduledFor)
  }

  private notifyFinish(scheduleId: string, runId: string): void {
    const run = this.runs.find((entry) => entry.id === runId)
    const schedule = this.list().find((entry) => entry.id === scheduleId)
    if (run && schedule) this.deps.notify(run, schedule)
  }

  private assertModelShape(model: Schedule['model']): void {
    if (model === null) return
    if (!model.provider || !model.model) throw new Error('模型参数不完整')
  }
}

function truncate(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function isUnread(run: ScheduleRun): boolean {
  return (
    run.finishedAt !== undefined &&
    run.readAt === undefined &&
    (run.status === 'succeeded' ||
      run.status === 'failed' ||
      run.status === 'cancelled' ||
      run.status === 'interrupted')
  )
}

/**
 * Translate a task status into a run status. An absent task means it never
 * landed (or the app restarted), which counts as an interruption.
 */
function taskStatusToRun(task: Task | undefined, pendingApproval: boolean): RunStatus | null {
  if (!task) return 'interrupted'
  if (task.archivedAt) return 'cancelled'
  switch (task.status) {
    case 'queued':
    case 'running':
      return 'running'
    case 'needs_you':
      // Only a real failure when no approval is keeping the turn alive.
      return pendingApproval ? 'waiting' : 'failed'
    case 'review':
    case 'accepted':
      return 'succeeded'
    case 'cancelled':
      return 'cancelled'
    default:
      return null
  }
}