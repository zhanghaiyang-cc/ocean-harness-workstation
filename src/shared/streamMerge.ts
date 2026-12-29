/**
 * Pure fold for live assistant/thought preview text.
 *
 * The plugin forwards start/delta/end frames over a loopback bridge; the
 * renderer keeps them in a small side store so the durable timeline stays the
 * single source of truth. This module holds the state machine so it can be
 * tested without Electron, timers or IPC.
 */

export type StreamEvent =
  | { type: 'start' }
  | { type: 'delta'; text?: string; thought?: string }
  | { type: 'end' }
  /**
   * One budget-guard signal. It is not preview text: the sink turns it into a
   * timeline marker instead of folding it into the live stream.
   */
  | { type: 'budget'; level: 'info' | 'warn' | 'error'; text: string; kind?: 'round-exhausted'; steps?: number }
  /**
   * One context-guard signal: prune result, usage breakdown, or manual
   * compaction outcome. Never preview text either.
   */
  | { type: 'context'; op: 'prune'; used: number; size: number; calls: number; charsRemoved: number }
  | { type: 'context'; op: 'usage'; used: number; size: number; breakdown: { system: number; tools: number; messages: number } }
  | { type: 'context'; op: 'compact-done'; ok: boolean; size?: number; shadowedTokens?: number; error?: string }

export interface StreamState {
  text: string
  thought: string
  /** Bumped on every accepted frame so consumers can diff cheaply. */
  version: number
  /** Wall clock of `end`; null while the turn is still streaming. */
  endedAt: number | null
  /** Timestamp of the last accepted frame, for the orphan sweep. */
  at: number
}

export const EMPTY_STREAM: StreamState = { text: '', thought: '', version: 0, endedAt: null, at: 0 }

/** How long an ended-but-unclaimed stream may linger before a sweep drops it. */
export const STREAM_LINGER_MS = 3000

/** Fold one frame. `start` resets both buffers; `end` keeps text for the hand-off. */
export function foldStreamFrame(
  state: StreamState | undefined,
  event: StreamEvent,
  now = Date.now(),
): StreamState {
  const base = state ?? EMPTY_STREAM
  switch (event.type) {
    case 'start':
      return { text: '', thought: '', version: base.version + 1, endedAt: null, at: now }
    case 'delta':
      return {
        text: base.text + (event.text ?? ''),
        thought: base.thought + (event.thought ?? ''),
        version: base.version + 1,
        endedAt: base.endedAt,
        at: now,
      }
    case 'end':
      return { ...base, version: base.version + 1, endedAt: now, at: now }
    case 'budget':
      // A budget signal never touches the preview buffers; the durable marker
      // is written elsewhere.
      return { ...base, version: base.version + 1, at: now }
    case 'context':
      // Same for a context-guard signal.
      return { ...base, version: base.version + 1, at: now }
  }
}

/** True while the stream still carries something worth rendering. */
export function hasStreamContent(state: StreamState | undefined): boolean {
  return Boolean(state && (state.text.length > 0 || state.thought.length > 0))
}

/**
 * Keep a stream until its durable message claims it. A stream that ended and
 * was never claimed (abandoned attempt, cancelled turn) expires on its own so
 * it cannot hang under the composer forever.
 */
export function shouldKeepStream(
  state: StreamState | undefined,
  now = Date.now(),
  lingerMs = STREAM_LINGER_MS,
): boolean {
  if (!state) return false
  if (!hasStreamContent(state)) return state.endedAt === null
  if (state.endedAt === null) return true
  return now - state.endedAt < lingerMs
}

/** Clear only the answer text, leaving any in-progress thought intact. */
export function clearText(state: StreamState): StreamState {
  return { ...state, text: '', version: state.version + 1, endedAt: null, at: Date.now() }
}

/** Clear only the thought buffer, leaving the answer text intact. */
export function clearThought(state: StreamState): StreamState {
  return { ...state, thought: '', version: state.version + 1, endedAt: null, at: Date.now() }
}