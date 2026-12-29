/**
 * Timeline → collaboration summary projection.
 *
 * The App mirrors the conversation: user prompts, reasoning, tool calls (what
 * ran and what came back), assistant answers, deliverables and warn/error
 * markers. Background state-machine rows (task status transitions, usage,
 * config, approvals, info notes) are excluded from the visible timeline; task
 * status still travels as a `status` row so the App's session list stays live.
 */
import type { Task, TimelineEvent } from './types.ts'
import { foldTimeline } from './projection.ts'
import { textBlocks } from './toolContent.ts'

/** Conversation text (user/assistant/thought) is kept up to this many chars. */
export const SUMMARY_TEXT_LIMIT = 20_000
/** Tool input/output can be verbose; keep a generous prefix for the App. */
export const SUMMARY_TOOL_LIMIT = 8_000

export interface CollabSummaryFile {
  path: string
  name: string
  description?: string
  isImage: boolean
}

export type CollabSummaryRow =
  | {
      kind: 'status'
      taskId: string
      seq?: number
      status: string
      title: string
      lastError?: string
      pinnedAt?: number | null
      unread?: boolean
      archivedAt?: number | null
    }
  | { kind: 'user'; taskId: string; seq?: number; text: string; attachments?: string[]; truncated?: boolean }
  | { kind: 'thought'; taskId: string; seq?: number; messageId: string; text: string; truncated?: boolean }
  | {
      kind: 'tool'
      taskId: string
      seq?: number
      toolCallId: string
      title: string
      status: string
      input?: string
      result?: string
      truncated?: boolean
    }
  | { kind: 'assistant'; taskId: string; seq?: number; messageId: string; text: string; truncated: boolean }
  | { kind: 'deliverables'; taskId: string; seq?: number; files: CollabSummaryFile[] }

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|svg)$/i

export function isImagePath(path: string): boolean {
  return IMAGE_EXT.test(path)
}

export function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

function clipText(raw: string, limit: number): { text: string; truncated: boolean } {
  const text = raw || ''
  if (text.length <= limit) return { text, truncated: false }
  return { text: text.slice(0, limit), truncated: true }
}

function formatToolInput(rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) return ''
  if (typeof rawInput === 'string') return rawInput
  if (typeof rawInput === 'object') {
    const record = rawInput as Record<string, unknown>
    for (const key of ['command', 'path', 'file_path', 'url', 'query', 'pattern', 'name', 'description']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return value
    }
  }
  try {
    return JSON.stringify(rawInput, null, 2) ?? String(rawInput)
  } catch {
    return String(rawInput)
  }
}

function extractToolResult(content: unknown): string {
  if (content === undefined || content === null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(extractToolResult).filter((part) => part.trim()).join('\n')
  }
  const blocks = textBlocks(content).filter((block) => block.trim())
  if (blocks.length > 0) return blocks.join('\n')
  if (typeof content === 'object') {
    const record = content as { text?: unknown; content?: unknown; type?: unknown }
    if (record.type === 'image') return '[图片]'
    if (typeof record.text === 'string') return record.text
    if (record.content !== undefined) return extractToolResult(record.content)
  }
  try {
    return JSON.stringify(content) ?? String(content)
  } catch {
    return String(content)
  }
}

/** Project timeline events into App-facing rows, dropping background noise. */
export function projectSummaryRows(taskId: string, events: TimelineEvent[]): CollabSummaryRow[] {
  const rows: CollabSummaryRow[] = []
  for (const event of events) {
    if (event.kind === 'user') {
      const clipped = clipText(event.text || '', SUMMARY_TEXT_LIMIT)
      const attachments = (event.attachments ?? []).map((file) => file.name || fileName(file.path))
      rows.push({
        kind: 'user',
        taskId,
        seq: event.seq,
        text: clipped.text,
        ...(clipped.truncated ? { truncated: true } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      })
    } else if (event.kind === 'thought') {
      const clipped = clipText(event.text || '', SUMMARY_TEXT_LIMIT)
      rows.push({
        kind: 'thought',
        taskId,
        seq: event.seq,
        messageId: event.messageId,
        text: clipped.text,
        ...(clipped.truncated ? { truncated: true } : {}),
      })
    } else if (event.kind === 'assistant') {
      const clipped = clipText(event.text || '', SUMMARY_TEXT_LIMIT)
      rows.push({
        kind: 'assistant',
        taskId,
        seq: event.seq,
        messageId: event.messageId,
        text: clipped.text,
        truncated: clipped.truncated,
      })
    } else if (event.kind === 'partial') {
      const clipped = clipText(event.text || '', SUMMARY_TEXT_LIMIT)
      rows.push({
        kind: 'assistant',
        taskId,
        seq: event.seq,
        messageId: `partial_${event.seq}`,
        text: clipped.text,
        truncated: clipped.truncated,
      })
    } else if (event.kind === 'tool') {
      const input = clipText(formatToolInput(event.rawInput), SUMMARY_TOOL_LIMIT)
      const result = clipText(extractToolResult(event.content), SUMMARY_TOOL_LIMIT)
      rows.push({
        kind: 'tool',
        taskId,
        seq: event.seq,
        toolCallId: event.toolCallId,
        title: event.title || event.toolCallId,
        status: event.status,
        ...(input.text ? { input: input.text } : {}),
        ...(result.text ? { result: result.text } : {}),
        ...(input.truncated || result.truncated ? { truncated: true } : {}),
      })
    } else if (event.kind === 'deliverables') {
      rows.push({
        kind: 'deliverables',
        taskId,
        seq: event.seq,
        files: event.files.map((file) => ({
          path: file.path,
          name: fileName(file.path),
          description: file.description,
          isImage: isImagePath(file.path),
        })),
      })
    } else if (event.kind === 'marker' && (event.level === 'warn' || event.level === 'error')) {
      rows.push({
        kind: 'status',
        taskId,
        seq: event.seq,
        status: 'marker',
        title: event.text.slice(0, SUMMARY_TEXT_LIMIT),
      })
    }
  }
  return rows
}

/** Full existing timeline folded the same way the workstation renders it. */
export function projectHistoryRows(taskId: string, events: TimelineEvent[]): CollabSummaryRow[] {
  return projectSummaryRows(taskId, foldTimeline(events))
}

export function statusRow(task: Task): CollabSummaryRow {
  return {
    kind: 'status',
    taskId: task.id,
    status: task.status,
    title: task.title,
    lastError: task.lastError ? task.lastError.slice(0, 200) : undefined,
    pinnedAt: task.pinnedAt ?? null,
    unread: task.unread === true,
    archivedAt: task.archivedAt ?? null,
  }
}
