/**
 * Turn user attachments into ACP prompt content blocks.
 *
 * Pure Node (fs + path), shared by the prompt path and tests. Images travel
 * inline as base64 for DSH's attachment store; files and folders travel as
 * `resource_link` blocks whose path the agent opens with its own tools.
 */
import { readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { PromptAttachment } from '../../shared/types.ts'

/** Image extensions DSH accepts inline; everything else travels as a resource link. */
const IMAGE_MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** Images above this size go as a resource link instead of inline base64. */
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024

/**
 * Re-stat every attachment so the persisted timeline and the ACP prompt agree:
 * the renderer only guessed the kind from the extension, the host decides.
 */
export function normalizeAttachments(input: PromptAttachment[]): PromptAttachment[] {
  return input.map((att) => {
    try {
      const info = statSync(att.path)
      const name = att.name || basename(att.path)
      if (info.isDirectory()) return { path: att.path, name, kind: 'directory' }
      const mimeType = IMAGE_MEDIA_TYPES[extname(att.path).toLowerCase()]
      return mimeType
        ? { path: att.path, name, kind: 'image', mimeType }
        : { path: att.path, name, kind: 'file' }
    } catch {
      return att
    }
  })
}

/**
 * One text block plus one block per attachment. DSH renders a resource link as
 * `[resource_link name=… uri=…]` text that the model feeds straight into
 * read/glob/grep, so the uri stays the plain absolute path — a percent-encoded
 * `file://` URL would not resolve there.
 */
export function buildPromptBlocks(text: string, attachments: PromptAttachment[]): ContentBlock[] {
  const blocks: ContentBlock[] = [{ type: 'text', text }]
  for (const att of attachments) {
    let inline = att.kind === 'image' && att.mimeType !== undefined
    if (inline) {
      try {
        if (statSync(att.path).size > MAX_INLINE_IMAGE_BYTES) inline = false
      } catch {
        inline = false
      }
    }
    if (inline && att.mimeType) {
      try {
        blocks.push({
          type: 'image',
          data: readFileSync(att.path).toString('base64'),
          mimeType: att.mimeType,
        })
        continue
      } catch {
        // Fall through to a resource link: the agent can still try read_image.
      }
    }
    blocks.push({ type: 'resource_link', name: att.name, uri: att.path })
  }
  return blocks
}