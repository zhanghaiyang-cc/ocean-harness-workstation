/**
 * Read ACP tool-call content without trusting its shape.
 *
 * Tool results reach the timeline as `unknown`: a settled row carries an ACP
 * `ToolCallContent[]`, but older persisted rows hold a single block or a bare
 * string. These helpers narrow that union once so the renderer and the tests
 * agree on what a block is.
 */
import type { AcpContentBlock, AcpToolCallContent } from './types.ts'

/** Narrow one unknown payload into ACP tool-call content items. */
export function normalizeToolContent(value: unknown): AcpToolCallContent[] {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') {
    return [{ type: 'content', content: { type: 'text', text: value } }]
  }
  const list = Array.isArray(value) ? value : [value]
  return list.filter(
    (item): item is AcpToolCallContent =>
      typeof item === 'object' && item !== null && 'type' in item,
  )
}

/** Unwrap `{type:'content', content}` to the inner block; anything else yields null. */
export function innerBlock(item: AcpToolCallContent | AcpContentBlock): AcpContentBlock | null {
  if (item.type === 'content') return item.content
  // Older persisted rows stored the block itself instead of wrapping it.
  if (item.type === 'text' || item.type === 'image' || item.type === 'resource_link') {
    return item
  }
  return null
}

/** Strip the `mcp__<server>__` prefix dsh adds to MCP tool names. */
export function stripMcpPrefix(title: string): string {
  return title.replace(/^mcp__[A-Za-z0-9_-]+__/, '')
}

/** A human-readable one-liner for a tool row: command, URL, or target. */
export function describeTool(title: string, rawInput: unknown): string {
  const input = (
    typeof rawInput === 'object' && rawInput !== null ? rawInput : {}
  ) as Record<string, unknown>
  const name = stripMcpPrefix(title)
  if (name === 'bash' && typeof input.command === 'string') {
    return input.command.split('\n')[0]
  }
  if (typeof input.url === 'string') return `${name} · ${input.url}`
  if (typeof input.selector === 'string') return `${name} · ${input.selector}`
  if (typeof input.description === 'string' && input.description) {
    return `${name} · ${input.description}`
  }
  return name
}

/** Text of every text block, in order; images and other blocks are skipped. */
export function textBlocks(value: unknown): string[] {
  const out: string[] = []
  for (const item of normalizeToolContent(value)) {
    const block = innerBlock(item)
    if (block?.type === 'text') out.push(block.text)
  }
  return out
}

/** Every image block, in order. */
export function imageBlocks(value: unknown): Array<{ data: string; mimeType: string }> {
  const out: Array<{ data: string; mimeType: string }> = []
  for (const item of normalizeToolContent(value)) {
    const block = innerBlock(item)
    if (block?.type === 'image') out.push({ data: block.data, mimeType: block.mimeType })
  }
  return out
}
