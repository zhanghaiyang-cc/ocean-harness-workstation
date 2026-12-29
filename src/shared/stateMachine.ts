/**
 * Task state machine. Pure functions only, so both processes can share it and
 * tests need no Electron runtime.
 *
 * Invariant: illegal transitions throw. We would rather surface a bug than
 * silently move a task into a status the UI cannot reason about.
 */
import type { TaskStatus } from './types.ts'

export type TaskEvent =
  | { type: 'start' }
  | { type: 'prompt-settled' }
  | { type: 'prompt-failed'; error?: string }
  | { type: 'approval-asked' }
  | { type: 'approval-resolved' }
  | { type: 'cancel' }
  | { type: 'cancel-settled' }
  | { type: 'accept' }
  | { type: 'reopen' }
  | { type: 'child-exited'; error?: string }

const TRANSITIONS: Record<TaskStatus, Partial<Record<TaskEvent['type'], TaskStatus>>> = {
  // A queued task can fail before it ever starts (spawn/connect errors), so it
  // must accept prompt-failed as well as child-exited.
  queued: {
    start: 'running',
    cancel: 'cancelled',
    'child-exited': 'needs_you',
    'prompt-failed': 'needs_you',
  },
  running: {
    'prompt-settled': 'review',
    'prompt-failed': 'needs_you',
    'approval-asked': 'needs_you',
    cancel: 'cancelled',
    'child-exited': 'needs_you',
  },
  needs_you: {
    'approval-resolved': 'running',
    start: 'running',
    // "继续" from a parked task is a reopen, same as from review.
    reopen: 'running',
    cancel: 'cancelled',
    'child-exited': 'needs_you',
  },
  review: { accept: 'accepted', reopen: 'running', cancel: 'cancelled', 'child-exited': 'needs_you' },
  accepted: { reopen: 'running' },
  cancelled: { start: 'running', reopen: 'running' },
}

export class IllegalTransitionError extends Error {
  readonly from: TaskStatus
  readonly event: TaskEvent['type']

  constructor(from: TaskStatus, event: TaskEvent['type']) {
    super(`任务状态 ${from} 不接受事件 ${event}`)
    this.name = 'IllegalTransitionError'
    this.from = from
    this.event = event
  }
}

export function transition(from: TaskStatus, event: TaskEvent): TaskStatus {
  const next = TRANSITIONS[from][event.type]
  if (!next) throw new IllegalTransitionError(from, event.type)
  return next
}

/** Idempotent variant for event replays: returns the same status when illegal. */
export function tryTransition(from: TaskStatus, event: TaskEvent): TaskStatus {
  return TRANSITIONS[from][event.type] ?? from
}

/**
 * Event for opening a new turn from `from`, or null when the task is already
 * `running` and needs no status move. Orchestrators mark a task running before
 * driving a turn, so a blind `reopen` (or `start` on a cold boot) would be
 * rejected by the table above.
 */
export function turnStartEvent(from: TaskStatus): TaskEvent | null {
  if (from === 'running') return null
  if (TRANSITIONS[from].reopen) return { type: 'reopen' }
  if (TRANSITIONS[from].start) return { type: 'start' }
  throw new IllegalTransitionError(from, 'reopen')
}

/** Statuses where the UI must surface a decision to the human. */
export function needsHuman(status: TaskStatus): boolean {
  return status === 'needs_you' || status === 'review'
}

export function isTerminal(status: TaskStatus): boolean {
  return status === 'accepted' || status === 'cancelled'
}