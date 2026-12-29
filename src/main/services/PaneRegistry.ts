/**
 * Which pane belongs to whom.
 *
 * The renderer mints `b<n>` ids for tabs the user opens by hand, so the main
 * process cannot tell an agent's tab from the user's. Every browser tool routes
 * through `assertAgentPane`, which is the single authorization gate: an agent
 * may only touch panes this registry created for its own task.
 */
import { randomUUID } from 'node:crypto'

export type PaneOwner = 'user' | 'agent'

export interface PaneRecord {
  tabId: string
  owner: PaneOwner
  /** null for panes the user opened by hand. */
  taskId: string | null
  createdAt: number
}

export class PaneRegistry {
  private readonly panes = new Map<string, PaneRecord>()

  /**
   * Agent panes get an unguessable id: a reused `b1` counter would let a stale
   * tool call land on a tab the user has since opened.
   */
  createAgentPane(taskId: string): string {
    const tabId = `agent_${randomUUID().slice(0, 8)}`
    this.panes.set(tabId, { tabId, owner: 'agent', taskId, createdAt: Date.now() })
    return tabId
  }

  /** User panes keep the renderer's ids; recorded so tools can refuse them. */
  adoptUserPane(tabId: string): void {
    if (!this.panes.has(tabId)) {
      this.panes.set(tabId, { tabId, owner: 'user', taskId: null, createdAt: Date.now() })
    }
  }

  /** The one gate every browser tool must pass. Throws with a user-facing reason. */
  assertAgentPane(tabId: string, taskId: string): PaneRecord {
    const record = this.panes.get(tabId)
    if (!record) throw new Error(`标签页不存在: ${tabId}`)
    if (record.owner !== 'agent') {
      throw new Error('拒绝操作：这是用户手动打开的标签页，智能体只能操作自己的专属标签页')
    }
    if (record.taskId !== taskId) throw new Error('拒绝操作：该标签页属于另一个任务')
    return record
  }

  listAgentPanes(taskId: string): PaneRecord[] {
    return [...this.panes.values()].filter((p) => p.owner === 'agent' && p.taskId === taskId)
  }

  /** Record a pane the agent opened inside an already-authorized tab (popups). */
  adoptAgentPane(tabId: string, taskId: string): void {
    if (!this.panes.has(tabId)) {
      this.panes.set(tabId, { tabId, owner: 'agent', taskId, createdAt: Date.now() })
    }
  }

  release(tabId: string): void {
    this.panes.delete(tabId)
  }

  /** Drop every pane of one task; returns the ids so views can be closed too. */
  releaseTask(taskId: string): string[] {
    const released: string[] = []
    for (const [tabId, record] of [...this.panes]) {
      if (record.taskId === taskId) {
        this.panes.delete(tabId)
        released.push(tabId)
      }
    }
    return released
  }

  clear(): void {
    this.panes.clear()
  }
}
