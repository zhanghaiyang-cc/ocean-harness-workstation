import type { TimelineEvent } from './types.ts'

/**
 * A timeline row after folding: either a single event or one run of work —
 * tool calls with the reasoning between them — shown as「执行工具 N 次」.
 */
export type TimelineItem =
  | { type: 'event'; event: TimelineEvent }
  | { type: 'tools'; key: string; events: TimelineEvent[] }

/**
 * Collapse each uninterrupted run of tool calls into one group so a turn that
 * fired a dozen commands does not bury the answer. Thoughts belong to the run:
 * the agent reasons, calls a tool, reasons again, so letting a thought break
 * the run would scatter one piece of work across several blocks. Whether a
 * group is open is decided by the renderer, not stored here.
 */
export function groupToolRuns(events: TimelineEvent[]): TimelineItem[] {
  const items: TimelineItem[] = []
  let buffer: TimelineEvent[] = []
  const flush = (): void => {
    if (buffer.length === 0) return
    // Reasoning with no tool call is not a run — it stays a plain row.
    if (buffer.some((event) => event.kind === 'tool')) {
      items.push({ type: 'tools', key: `g-${buffer[0].seq}`, events: buffer })
    } else {
      for (const event of buffer) items.push({ type: 'event', event })
    }
    buffer = []
  }
  for (const event of events) {
    if (event.kind === 'tool' || event.kind === 'thought') {
      buffer.push(event)
      continue
    }
    // `usage` renders under the composer rather than in the timeline.
    if (event.kind === 'usage') continue
    flush()
    items.push({ type: 'event', event })
  }
  flush()
  return items
}

/**
 * Whether a tool run should be open by default: only while one of its calls is
 * still running, so finished work folds away and just the live call shows.
 */
export function toolRunRunning(events: TimelineEvent[]): boolean {
  return events.some((event) => event.kind === 'tool' && event.status === 'in_progress')
}

/**
 * Per-run fold flags: a run folds once the agent writes its answer after it,
 * because that answer is what ends the run. Reasoning does not fold the run —
 * it is part of it. A newer user turn also ends it, so a run whose turn died
 * on a trailing thought still folds once the user moves on. Until then the
 * block stays open, even between calls — folding on "no call running" made one
 * block flap once per call. `liveText` is the streaming answer preview, which
 * counts as text after the last run.
 */
export function toolRunsFoldedByText(items: TimelineItem[], liveText = false): boolean[] {
  return items.map((item, index) => {
    if (item.type !== 'tools') return false
    const textAfter = items
      .slice(index + 1)
      .some(
        (next) =>
          next.type === 'event' &&
          (next.event.kind === 'assistant' ||
            next.event.kind === 'partial' ||
            next.event.kind === 'user'),
      )
    return textAfter || (liveText && index === items.length - 1)
  })
}