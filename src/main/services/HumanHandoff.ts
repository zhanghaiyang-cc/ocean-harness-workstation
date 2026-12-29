/**
 * Human handoff: the agent parks on a pane and waits for the user to act.
 *
 * DSH arms a 60s deadline on every MCP tool call and the workstation cannot
 * raise it, so a handoff cannot block for minutes. Instead `request` returns a
 * token immediately and the agent polls `wait`, each call bounded well under
 * 60s. A cumulative deadline still bounds the whole handoff, and every exit
 * resolves — an unanswered handoff must never wedge a task.
 */
import { randomUUID } from 'node:crypto'

export type HandoffStatus = 'waiting' | 'resumed' | 'timeout' | 'cancelled'

export interface HandoffState {
  waitToken: string
  taskId: string
  tabId: string
  reason: string
  askedAt: number
  /** askedAt + timeoutMs; matches ApprovalService's window. */
  deadline: number
  status: HandoffStatus
}

export interface WaitResult {
  status: HandoffStatus | 'still_waiting'
  elapsedSeconds: number
  reason?: string
  /** Filled once the user resumes, so the agent can pick up where it stopped. */
  url?: string
  title?: string
}

interface Handoff extends HandoffState {
  waiters: Array<(status: HandoffStatus) => void>
}

/** One wait call may block at most this long; leaves headroom under dsh's 60s. */
export const MAX_WAIT_SECONDS = 50

/** Whole-handoff budget, aligned with the approval window. */
export const HANDOFF_TIMEOUT_MS = 10 * 60 * 1000

export class HumanHandoff {
  private readonly pending = new Map<string, Handoff>()
  private readonly timeoutMs: number

  constructor(timeoutMs = HANDOFF_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs
  }

  /** Non-blocking: records the request and returns its token immediately. */
  request(taskId: string, tabId: string, reason: string): string {
    const waitToken = `ho_${randomUUID().slice(0, 8)}`
    const now = Date.now()
    this.pending.set(waitToken, {
      waitToken,
      taskId,
      tabId,
      reason,
      askedAt: now,
      deadline: now + this.timeoutMs,
      status: 'waiting',
      waiters: [],
    })
    return waitToken
  }

  list(taskId?: string): HandoffState[] {
    return [...this.pending.values()]
      .filter((h) => (taskId ? h.taskId === taskId : true))
      .map(({ waiters: _waiters, ...state }) => state)
  }

  /**
   * Block until the user resumes, the handoff times out, or this call's own
   * budget runs out. Never rejects: an agent must always get a usable status.
   */
  async wait(
    waitToken: string,
    maxSeconds: number,
    readState?: (tabId: string) => { url: string; title: string } | null,
  ): Promise<WaitResult> {
    const handoff = this.pending.get(waitToken)
    if (!handoff) {
      return { status: 'cancelled', elapsedSeconds: 0, reason: '交接请求已失效' }
    }
    const elapsedSeconds = (): number =>
      Math.round((Date.now() - handoff.askedAt) / 1000)

    if (handoff.status !== 'waiting') return this.settled(handoff, readState)
    if (Date.now() >= handoff.deadline) {
      this.settle(waitToken, 'timeout')
      return this.settled(handoff, readState)
    }

    const budgetMs = Math.min(Math.max(1, maxSeconds), MAX_WAIT_SECONDS) * 1000
    const status = await new Promise<HandoffStatus | 'still_waiting'>((resolve) => {
      const timer = setTimeout(() => resolve('still_waiting'), budgetMs)
      // An unref'd timer must not keep Electron alive.
      timer.unref?.()
      handoff.waiters.push((next) => {
        clearTimeout(timer)
        resolve(next)
      })
    })

    if (status === 'still_waiting') {
      if (Date.now() >= handoff.deadline) {
        this.settle(waitToken, 'timeout')
        return this.settled(handoff, readState)
      }
      return { status: 'still_waiting', elapsedSeconds: elapsedSeconds() }
    }
    return this.settled(handoff, readState)
  }

  /** The user clicked 「继续」. */
  resume(waitToken: string): boolean {
    return this.settle(waitToken, 'resumed')
  }

  /** While a task waits on a human, every other browser tool must refuse. */
  isWaiting(taskId: string): boolean {
    for (const handoff of this.pending.values()) {
      if (handoff.taskId === taskId && handoff.status === 'waiting') return true
    }
    return false
  }

  /** Task cancelled or its child exited: wake every waiter so nothing hangs. */
  cancelTask(taskId: string): void {
    for (const [token, handoff] of [...this.pending]) {
      if (handoff.taskId === taskId) this.settle(token, 'cancelled')
    }
  }

  /** Startup: a restored handoff can never be answered, so fail closed. */
  expireAll(): void {
    for (const token of [...this.pending.keys()]) this.settle(token, 'timeout')
  }

  private settle(waitToken: string, status: HandoffStatus): boolean {
    const handoff = this.pending.get(waitToken)
    if (!handoff || handoff.status !== 'waiting') return false
    handoff.status = status
    this.pending.delete(waitToken)
    for (const resolve of handoff.waiters.splice(0)) resolve(status)
    return true
  }

  private settled(
    handoff: Handoff,
    readState?: (tabId: string) => { url: string; title: string } | null,
  ): WaitResult {
    const state = handoff.status === 'resumed' ? readState?.(handoff.tabId) : null
    return {
      status: handoff.status,
      elapsedSeconds: Math.round((Date.now() - handoff.askedAt) / 1000),
      url: state?.url,
      title: state?.title,
    }
  }
}
