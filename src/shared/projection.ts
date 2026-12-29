/**
 * Project ACP `session/update` payloads into our timeline events.
 *
 * This is a pure reducer over a list: the caller owns seq assignment and
 * persistence. Merging rules matter because ACP delivers committed blocks, not
 * token deltas — several chunks can belong to the same message or tool call.
 */
import type { ConfigOption, TimelineEvent, ToolStatus } from './types.ts'

/** A timeline event before seq/at are stamped by the store. */
export type PendingEvent = TimelineEvent extends infer T
  ? T extends { seq: number; at: number }
    ? Omit<T, 'seq' | 'at'>
    : never
  : never

/** Loose shape: the ACP SDK's union is wide and versioned; we only read a few keys. */
export interface RawUpdate {
  sessionUpdate: string
  messageId?: string
  /** A single block for message chunks; a ToolCallContent[] for tool_call_update. */
  content?: { type?: string; text?: string } | unknown[]
  toolCallId?: string
  title?: string
  status?: string
  rawInput?: unknown
  [key: string]: unknown
}

export interface ProjectionResult {
  /** Events to append, in order. */
  appended: PendingEvent[]
  /** Existing events that must be replaced in place (keyed by correlation id). */
  replaced: Array<{ key: string; event: PendingEvent }>
}

const EMPTY = (): ProjectionResult => ({ appended: [], replaced: [] })

function asToolStatus(status: unknown): ToolStatus {
  if (status === 'completed' || status === 'failed') return status
  return 'in_progress'
}

/**
 * Map one update. Text chunks for the same messageId are expected to be merged by
 * the caller's store under key `assistant:<messageId>`; tool updates replace under
 * key `tool:<toolCallId>`.
 */
export function projectUpdate(update: RawUpdate): ProjectionResult {
  const result = EMPTY()
  // Only message chunks carry a single block; a tool result is an array and has
  // no `type` of its own, so it must not be read as one.
  const block = Array.isArray(update.content) ? undefined : update.content
  const text = block?.type === 'text' ? (block.text ?? '') : ''

  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      if (!text) return result
      result.appended.push({
        kind: 'assistant',
        messageId: update.messageId ?? 'anonymous',
        text,
      })
      return result
    }
    case 'agent_thought_chunk': {
      if (!text) return result
      result.appended.push({ kind: 'thought', messageId: update.messageId ?? 'anonymous', text })
      return result
    }
    case 'tool_call':
    case 'tool_call_update': {
      const toolCallId = update.toolCallId
      if (!toolCallId) return result
      const event = {
        kind: 'tool' as const,
        toolCallId,
        title: update.title ?? toolCallId,
        status: asToolStatus(update.status),
        rawInput: update.rawInput,
        content: update.content,
      }
      // First sighting appends; later updates replace the same row in place.
      result.replaced.push({ key: `tool:${toolCallId}`, event })
      return result
    }
    default:
      return result
  }
}

/** Usage and config carry whole snapshots rather than incremental text. */
export function projectUsage(update: { size?: unknown; used?: unknown; breakdown?: unknown }): PendingEvent[] {
  const size = Number(update.size)
  const used = Number(update.used)
  if (!Number.isFinite(size) || !Number.isFinite(used)) return []
  const breakdown = parseBreakdown(update.breakdown)
  return [breakdown ? { kind: 'usage', size, used, breakdown } : { kind: 'usage', size, used }]
}

function parseBreakdown(raw: unknown): { system: number; tools: number; messages: number } | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = raw as { system?: unknown; tools?: unknown; messages?: unknown }
  const system = Number(value.system)
  const tools = Number(value.tools)
  const messages = Number(value.messages)
  if (!Number.isFinite(system) || !Number.isFinite(tools) || !Number.isFinite(messages)) return undefined
  return { system, tools, messages }
}

export function projectConfig(options: ConfigOption[]): PendingEvent[] {
  return [{ kind: 'config', configOptions: options }]
}

export function marker(level: 'info' | 'note' | 'warn' | 'error', text: string, detail?: string): PendingEvent[] {
  return [{ kind: 'marker', level, text, ...(detail ? { detail } : {}) }]
}

/**
 * Fold a batch of chunks into display rows. Consecutive chunks sharing a
 * messageId collapse into one row, which is what the timeline renders.
 */
export function collapseChunks(
  events: PendingEvent[],
): PendingEvent[] {
  const rows: PendingEvent[] = []
  for (const event of events) {
    const last = rows[rows.length - 1]
    if (
      last &&
      (event.kind === 'assistant' || event.kind === 'thought') &&
      last.kind === event.kind &&
      'messageId' in last &&
      last.messageId === event.messageId
    ) {
      last.text += event.text
      continue
    }
    rows.push(event)
  }
  return rows
}

/**
 * Reduce a full append-only timeline into display rows.
 *
 * The log keeps every fact (including repeated tool updates) so it stays a
 * faithful audit trail. Rendering needs the folded view: one row per message,
 * one row per tool call holding its latest status. This runs on every read, so
 * replaying a persisted timeline and a live stream converge to the same view.
 */
export function foldTimeline(events: TimelineEvent[]): TimelineEvent[] {
  const rows: TimelineEvent[] = []
  const indexByKey = new Map<string, number>()
  // A duplicated delivery would otherwise double-concatenate text, so seq
  // (monotonic and persisted) is the dedupe key.
  const seenSeq = new Set<number>()

  for (const event of events) {
    if (seenSeq.has(event.seq)) continue
    seenSeq.add(event.seq)

    if (event.kind === 'assistant' || event.kind === 'thought') {
      const key = `${event.kind}:${event.messageId}`
      const existing = indexByKey.get(key)
      if (existing !== undefined) {
        const prev = rows[existing]
        if (prev.kind === 'assistant' || prev.kind === 'thought') {
          rows[existing] = { ...prev, text: prev.text + event.text, at: event.at, seq: event.seq }
          continue
        }
      }
      indexByKey.set(key, rows.length)
      rows.push(event)
      continue
    }

    if (event.kind === 'approval') {
      // Approvals are appended twice (asked, then decided); show only the latest.
      const key = `approval:${event.approval.id}`
      const existing = indexByKey.get(key)
      if (existing !== undefined) {
        rows[existing] = { ...event, seq: event.seq }
        continue
      }
      indexByKey.set(key, rows.length)
      rows.push(event)
      continue
    }

    if (event.kind === 'tool') {
      const key = `tool:${event.toolCallId}`
      const existing = indexByKey.get(key)
      if (existing !== undefined) {
        const prev = rows[existing]
        if (prev.kind === 'tool') {
          // A settled tool_call_update carries status/content but usually omits
          // title and rawInput, so replacing the row wholesale dropped the input
          // that makes the row readable. Merge per field instead.
          rows[existing] = {
            ...prev,
            title: prev.title !== prev.toolCallId ? prev.title : event.title,
            status: event.status,
            rawInput: event.rawInput ?? prev.rawInput,
            content: event.content ?? prev.content,
            at: event.at,
            seq: event.seq,
          }
          continue
        }
      }
      indexByKey.set(key, rows.length)
      rows.push(event)
      continue
    }

    rows.push(event)
  }
  return rows
}