/**
 * Queue of user messages waiting behind the running turn.
 *
 * Pure functions over `QueuedPrompt[]` so both processes and the tests share
 * one definition of "the queue". Every operation returns a new array; a missing
 * id leaves the queue untouched instead of throwing, because the entry may have
 * been flushed in the same tick the user clicked.
 */
import type { PromptAttachment, PromptCapability, QueuedPrompt } from './types.ts'

/** Append one message at the tail. */
export function enqueuePrompt(
  queue: readonly QueuedPrompt[],
  entry: { id: string; text: string; attachments?: PromptAttachment[]; capabilities?: PromptCapability[]; createdAt: number },
): QueuedPrompt[] {
  return [
    ...queue,
    {
      id: entry.id,
      text: entry.text,
      attachments: entry.attachments ?? [],
      capabilities: entry.capabilities ?? [],
      createdAt: entry.createdAt,
    },
  ]
}

export function findQueued(queue: readonly QueuedPrompt[], id: string): QueuedPrompt | undefined {
  return queue.find((entry) => entry.id === id)
}

/** Replace the text of one waiting message; attachments are kept as they were. */
export function editQueued(queue: readonly QueuedPrompt[], id: string, text: string): QueuedPrompt[] {
  return queue.map((entry) => (entry.id === id ? { ...entry, text } : entry))
}

export function removeQueued(queue: readonly QueuedPrompt[], id: string): QueuedPrompt[] {
  return queue.filter((entry) => entry.id !== id)
}

/** Move one message to another index; out-of-range targets clamp to the ends. */
export function moveQueued(queue: readonly QueuedPrompt[], id: string, toIndex: number): QueuedPrompt[] {
  const from = queue.findIndex((entry) => entry.id === id)
  if (from < 0) return [...queue]
  const to = Math.min(queue.length - 1, Math.max(0, toIndex))
  if (to === from) return [...queue]
  const next = [...queue]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

/** Remove and return the head; the caller sends it as the next prompt. */
export function shiftQueued(queue: readonly QueuedPrompt[]): {
  head: QueuedPrompt | null
  rest: QueuedPrompt[]
} {
  if (queue.length === 0) return { head: null, rest: [] }
  return { head: queue[0], rest: queue.slice(1) }
}
