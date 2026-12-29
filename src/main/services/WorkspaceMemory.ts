/**
 * Per-workspace memory store, local to this machine.
 *
 * Unlike the server-side user memory (one profile for every task), a workspace
 * memory only applies inside its own workspace: delivery specs, project
 * conventions and verified steps that would be noise in unrelated tasks. The
 * judge routes each candidate either here or to the server, so the split
 * survives without the user sorting by hand.
 *
 * Files:
 * - `<dataDir>/workspace-memory/<workspaceId>.json`  structured entries
 * - `<dataDir>/workspace-memory/<workspaceId>.txt`   rendered prompt text
 *
 * Deletion is local-only; nothing here is mirrored to the backend.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  WORKSPACE_MEMORY_HEADER,
  renderWorkspaceMemory,
} from '../../shared/workspaceMemory.ts'
import type { WorkspaceMemoryCandidate } from '../../shared/workspaceMemory.ts'
import type { WorkspaceMemoryItem, WorkspaceMemoryList } from '../../shared/types.ts'

/** Bump when the on-disk shape changes; older files are read leniently. */
const MAX_ITEMS = 200
const MAX_ITEM_CHARS = 500

interface FileSnapshot {
  workspaceId: string
  updatedAt: string
  items: WorkspaceMemoryItem[]
}

const EMPTY_TEXT = ''

/**
 * In-memory cache shard per workspace so that prompt building never hits disk
 * on the hot path; the file is the source of truth on cold start.
 */
export class WorkspaceMemoryStore {
  private readonly dir: string
  private readonly cache = new Map<string, WorkspaceMemoryList>()

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'workspace-memory')
  }

  private pathFor(workspaceId: string, ext: 'json' | 'txt'): string {
    return join(this.dir, `${safeId(workspaceId)}.${ext}`)
  }

  list(workspaceId: string): WorkspaceMemoryList {
    const cached = this.cache.get(workspaceId)
    if (cached) return cached
    const loaded = this.loadFromDisk(workspaceId)
    this.cache.set(workspaceId, loaded)
    return loaded
  }

  /** Rendered memory text for prompt prefixing; empty when none. */
  text(workspaceId: string | null | undefined): string {
    if (!workspaceId) return EMPTY_TEXT
    return this.list(workspaceId).text
  }

  add(workspaceId: string, candidate: WorkspaceMemoryCandidate): WorkspaceMemoryList {
    const current = this.list(workspaceId)
    const content = candidate.content.trim()
    if (!content) return current
    const now = new Date().toISOString()
    const item: WorkspaceMemoryItem = {
      id: randomUUID(),
      content: content.slice(0, MAX_ITEM_CHARS),
      manual: false,
      createdAt: now,
      updatedAt: now,
    }
    return this.persist(workspaceId, [...current.items, item])
  }

  upsert(workspaceId: string, content: string, itemId?: string): WorkspaceMemoryList {
    const text = content.trim().slice(0, MAX_ITEM_CHARS)
    if (!text) throw new Error('记忆内容不能为空')
    const current = this.list(workspaceId)
    const now = new Date().toISOString()
    if (itemId) {
      const index = current.items.findIndex((item) => item.id === itemId)
      if (index < 0) throw new Error('记忆不存在')
      const next = current.items.slice()
      next[index] = { ...next[index], content: text, manual: true, updatedAt: now }
      return this.persist(workspaceId, next)
    }
    const item: WorkspaceMemoryItem = {
      id: randomUUID(),
      content: text,
      manual: true,
      createdAt: now,
      updatedAt: now,
    }
    return this.persist(workspaceId, [...current.items, item])
  }

  remove(workspaceId: string, itemId: string): WorkspaceMemoryList {
    const current = this.list(workspaceId)
    return this.persist(
      workspaceId,
      current.items.filter((item) => item.id !== itemId),
    )
  }

  clear(workspaceId: string): WorkspaceMemoryList {
    return this.persist(workspaceId, [])
  }

  /** Drop a workspace's memory entirely (called when the workspace is deleted). */
  drop(workspaceId: string): void {
    this.cache.delete(workspaceId)
    const json = this.pathFor(workspaceId, 'json')
    const txt = this.pathFor(workspaceId, 'txt')
    for (const path of [json, txt]) {
      try {
        rmSync(path, { force: true })
      } catch {
        /* best effort: a missing file is already the desired state */
      }
    }
  }

  /** Remove orphan files whose workspace no longer exists. */
  prune(knownIds: ReadonlySet<string>): void {
    let names: string[]
    try {
      names = readdirSync(this.dir)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      if (knownIds.has(id)) continue
      this.drop(id)
    }
  }

  private loadFromDisk(workspaceId: string): WorkspaceMemoryList {
    const jsonPath = this.pathFor(workspaceId, 'json')
    try {
      const raw = JSON.parse(readFileSync(jsonPath, 'utf8')) as Partial<FileSnapshot>
      const items = Array.isArray(raw.items)
        ? raw.items
            .filter((row): row is WorkspaceMemoryItem => !!row && typeof row === 'object' && typeof row.content === 'string')
            .map(normalizeItem)
        : []
      return {
        workspaceId,
        items,
        text: renderPromptText(items),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
      }
    } catch {
      return { workspaceId, items: [], text: EMPTY_TEXT, updatedAt: new Date().toISOString() }
    }
  }

  private persist(workspaceId: string, items: WorkspaceMemoryItem[]): WorkspaceMemoryList {
    const trimmed = items.slice(-MAX_ITEMS)
    const updatedAt = new Date().toISOString()
    const text = renderPromptText(trimmed)
    try {
      mkdirSync(this.dir, { recursive: true })
      const snapshot: FileSnapshot = { workspaceId, updatedAt, items: trimmed }
      writeFileSync(this.pathFor(workspaceId, 'json'), JSON.stringify(snapshot, null, 2), 'utf8')
      writeFileSync(this.pathFor(workspaceId, 'txt'), text, 'utf8')
    } catch (error) {
      console.error(
        'workspace memory write failed',
        error instanceof Error ? error.message : String(error),
      )
    }
    const next: WorkspaceMemoryList = { workspaceId, items: trimmed, text, updatedAt }
    this.cache.set(workspaceId, next)
    return next
  }
}

/** Render items into the block body (without the header/footer wrapper). */
function renderPromptText(items: ReadonlyArray<{ content: string }>): string {
  return renderWorkspaceMemory(items)
}

function normalizeItem(raw: WorkspaceMemoryItem): WorkspaceMemoryItem {
  const now = new Date().toISOString()
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : randomUUID(),
    content: String(raw.content ?? '').slice(0, MAX_ITEM_CHARS),
    manual: raw.manual === true,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now,
  }
}

/** Defensive file name for an id that may contain slashes from a worktree path. */
function safeId(workspaceId: string): string {
  return workspaceId.replace(/[^A-Za-z0-9_.-]/g, '_')
}

export { WORKSPACE_MEMORY_HEADER }
