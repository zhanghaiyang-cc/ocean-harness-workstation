/**
 * Approval queue: bridges DSH's `session/request_permission` to the human.
 *
 * DSH blocks its turn on the response, so a request that is never answered
 * wedges the whole task. Every pending approval therefore carries a deadline
 * and resolves to `expired` (treated as reject) on timeout.
 */
import { join } from 'node:path'
import type { ApprovalRecord } from '../../shared/types.ts'
import { JsonFile } from '../storage/JsonStore.ts'

type Decision = 'allow-once' | 'reject-once' | 'expired'

interface Pending {
  record: ApprovalRecord
  resolve: (decision: Decision) => void
  timer: NodeJS.Timeout
}

export class ApprovalService {
  private readonly pending = new Map<string, Pending>()
  private readonly timeoutMs: number
  private readonly file: JsonFile<ApprovalRecord[]> | null
  private readonly onSettled: (record: ApprovalRecord) => void

  constructor(timeoutMs = 10 * 60 * 1000, dataDir?: string, onSettled?: (record: ApprovalRecord) => void) {
    this.timeoutMs = timeoutMs
    // Persisting lets the UI re-surface a still-pending approval after a crash;
    // on startup those records are expired rather than silently dropped.
    this.file = dataDir ? new JsonFile<ApprovalRecord[]>(join(dataDir, 'approvals.json'), []) : null
    // Every settlement must reach the UI, including ones no click caused
    // (timeout, full-access auto-allow, cancel, restart). Otherwise the
    // approval banner outlives the request it was showing.
    this.onSettled = onSettled ?? (() => undefined)
  }

  /** Records persisted from a previous run that were never answered. */
  loadOrphans(): ApprovalRecord[] {
    if (!this.file) return []
    return this.file.read().filter((record) => record.outcome === 'pending')
  }

  private persist(): void {
    if (!this.file) return
    // Approvals are the one place where losing the last write is dangerous (a
    // crash would hide a request the human needed to see), so flush synchronously.
    this.file.write(this.pending.size > 0 ? [...this.pending.values()].map((e) => e.record) : [])
    this.file.flush()
  }

  list(taskId?: string): ApprovalRecord[] {
    return [...this.pending.values()]
      .map((entry) => entry.record)
      .filter((record) => (taskId ? record.taskId === taskId : true))
  }

  /** Called by TaskService when DSH asks. Resolves once answered or timed out. */
  request(record: ApprovalRecord): Promise<Decision> {
    return new Promise<Decision>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(record.id, 'expired')
      }, this.timeoutMs)
      timer.unref?.()
      record.expiresAt = record.askedAt + this.timeoutMs
      this.pending.set(record.id, { record, resolve, timer })
      this.persist()
    })
  }

  /** Called by IPC when the human clicks allow/reject. */
  decide(id: string, decision: 'allow-once' | 'reject-once'): boolean {
    return this.settle(id, decision)
  }

  /** On restart, anything still pending can never be answered: fail closed. */
  expireAll(): ApprovalRecord[] {
    const expired: ApprovalRecord[] = []
    for (const id of [...this.pending.keys()]) {
      const entry = this.pending.get(id)
      if (!entry) continue
      clearTimeout(entry.timer)
      entry.record.outcome = 'expired'
      entry.record.decidedAt = Date.now()
      entry.resolve('expired')
      this.pending.delete(id)
      expired.push(entry.record)
      this.persist()
    }
    for (const record of expired) this.onSettled(record)
    return expired
  }

  private settle(id: string, decision: Decision): boolean {
    const entry = this.pending.get(id)
    if (!entry) return false
    clearTimeout(entry.timer)
    entry.record.outcome = decision
    entry.record.decidedAt = Date.now()
    entry.resolve(decision)
    this.pending.delete(id)
    this.persist()
    this.onSettled(entry.record)
    return true
  }
}