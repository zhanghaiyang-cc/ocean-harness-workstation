/**
 * Side store for live assistant/thought previews.
 *
 * Kept out of AppState on purpose: deltas arrive at chat speed, and every
 * AppState write re-renders the whole shell. This store notifies only the
 * components that subscribe to one task, and coalesces bursts per animation
 * frame so a fast stream cannot flood React.
 */
import { useSyncExternalStore } from 'react'
import {
  EMPTY_STREAM,
  clearText,
  clearThought,
  foldStreamFrame,
  shouldKeepStream,
  type StreamEvent,
  type StreamState,
} from '../shared/streamMerge.ts'

type Streams = Record<string, StreamState>

let streams: Streams = {}
const listeners = new Set<() => void>()
const pending = new Map<string, StreamState>()
let frame: number | null = null

function notify(): void {
  for (const listener of listeners) listener()
}

function flush(): void {
  frame = null
  if (pending.size === 0) return
  const next = { ...streams }
  for (const [taskId, state] of pending) next[taskId] = state
  pending.clear()
  streams = next
  notify()
}

function schedule(): void {
  if (frame !== null) return
  if (typeof requestAnimationFrame === 'function') {
    frame = requestAnimationFrame(flush)
  } else {
    frame = setTimeout(flush, 16) as unknown as number
  }
}

function write(taskId: string, state: StreamState): void {
  pending.set(taskId, state)
  schedule()
}

/** Fold one frame for a task. */
export function applyFrame(taskId: string, event: StreamEvent): void {
  const current = pending.get(taskId) ?? streams[taskId]
  write(taskId, foldStreamFrame(current, event))
}

/** Drop only the answer text once its durable message arrives. */
export function clearStreamText(taskId: string): void {
  const current = pending.get(taskId) ?? streams[taskId]
  if (!current) return
  if (!current.text) return
  write(taskId, clearText(current))
}

/** Drop only the thought text once its durable message arrives. */
export function clearStreamThought(taskId: string): void {
  const current = pending.get(taskId) ?? streams[taskId]
  if (!current) return
  if (!current.thought) return
  write(taskId, clearThought(current))
}

/** Drop everything for a task (status left running, session deleted). */
export function clearStream(taskId: string): void {
  if (!streams[taskId] && !pending.has(taskId)) return
  pending.delete(taskId)
  const { [taskId]: _dropped, ...rest } = streams
  streams = rest
  notify()
}

/** Sweep stale previews whose durable message never came (abandoned turns). */
export function sweepStreams(now = Date.now()): void {
  let changed = false
  const next: Streams = {}
  for (const [taskId, state] of Object.entries(streams)) {
    if (shouldKeepStream(state, now)) next[taskId] = state
    else changed = true
  }
  if (!changed) return
  streams = next
  notify()
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Current preview for one task; EMPTY_STREAM keeps the identity stable. */
export function streamFor(taskId: string | null): StreamState {
  if (!taskId) return EMPTY_STREAM
  return streams[taskId] ?? EMPTY_STREAM
}

export function useStream(taskId: string | null): StreamState {
  return useSyncExternalStore(subscribe, () => streamFor(taskId))
}