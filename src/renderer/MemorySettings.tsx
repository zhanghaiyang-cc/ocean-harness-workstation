import { useCallback, useEffect, useState } from 'react'
import type { MemoryList, Workspace, WorkspaceMemoryItem, WorkspaceMemoryList, WorkstationMemoryItem } from '../shared/types.ts'
import { invoke, CMD } from './store.ts'
import { Icon } from './Icons.tsx'
import { SelectMenu } from './SelectMenu.tsx'
import { SCHEDULED_MEMORY_SCOPE } from '../shared/workspaceMemory.ts'

const SCHEDULED_MEMORY_LABEL = '定时任务（默认）'

interface Draft {
  /** Memory id when editing an existing entry, undefined when adding. */
  id?: string
  content: string
}

/**
 * Settings · Memory, split into two layers:
 * - 通用记忆: server-side, one profile shared by every task on this key.
 * - 工作区记忆: local to this machine, scoped to one workspace.
 * Each server entry can be moved into a workspace when it only made sense there.
 */
export function MemorySettings({ workspaces = [] }: { workspaces?: Workspace[] }): React.JSX.Element {
  return (
    <div className="settings-panel">
      <GeneralMemorySection workspaces={workspaces} />
      <WorkspaceMemorySection workspaces={workspaces} />
    </div>
  )
}

function GeneralMemorySection({ workspaces }: { workspaces: Workspace[] }): React.JSX.Element {
  const [list, setList] = useState<MemoryList | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setList(await invoke<MemoryList>(CMD.memoryGet))
    } catch (err) {
      setError(errText(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const run = async (action: () => Promise<MemoryList>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      setList(await action())
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(false)
    }
  }

  const save = async (): Promise<void> => {
    if (!draft) return
    const content = draft.content.trim()
    if (!content) {
      setError('记忆内容不能为空')
      return
    }
    await run(() => invoke<MemoryList>(CMD.memoryUpsert, content, 'none', draft.id))
    setDraft(null)
  }

  const items = list?.items ?? []

  const moveToWorkspace = async (itemId: string, workspaceId: string): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      setList(await invoke<MemoryList>(CMD.memoryMoveToWorkspace, workspaceId, itemId))
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="settings-group">
      <div className="row-between">
        <div>
          <h5 className="group-title">通用记忆（服务器）</h5>
          <p className="dim small">
            跨工作区、任何任务都成立的偏好与身份信息。保存在服务器，换机器登录后仍在；会注入每一轮对话。
          </p>
        </div>
        <div className="memory-actions">
          <button className="ghost small" disabled={busy} onClick={() => void run(() => invoke<MemoryList>(CMD.memorySync))}>
            同步
          </button>
          <button className="primary small" disabled={busy} onClick={() => setDraft({ content: '' })}>
            <Icon name="plus" size={14} /> 新增
          </button>
        </div>
      </div>

      {error && <p className="dim small" style={{ color: 'var(--danger, #d33)' }}>{error}</p>}

      {draft && (
        <div className="provider-row">
          <textarea
            autoFocus
            rows={3}
            placeholder="例如：以后回答都用中文"
            value={draft.content}
            onChange={(event) => setDraft({ ...draft, content: event.target.value })}
          />
          <div className="row-between">
            <span className="dim small">{draft.id ? '编辑记忆' : '新增记忆'}</span>
            <div className="memory-actions">
              <button className="ghost small" onClick={() => setDraft(null)}>取消</button>
              <button className="primary small" disabled={busy} onClick={() => void save()}>保存</button>
            </div>
          </div>
        </div>
      )}

      {loading ? (
        <p className="dim small">加载中…</p>
      ) : items.length === 0 ? (
        <p className="dim small">还没有通用记忆。与具体任务无关的偏好会自动积累到这里，也可以手动新增。</p>
      ) : (
        items.map((item) => (
          <GeneralMemoryRow
            key={item.id}
            item={item}
            busy={busy}
            workspaces={workspaces}
            onMoveToWorkspace={(workspaceId) => void moveToWorkspace(item.id, workspaceId)}
            onEdit={() => setDraft({ id: item.id, content: item.content })}
            onDelete={() => void run(() => invoke<MemoryList>(CMD.memoryDelete, item.id))}
          />
        ))
      )}

      {items.length > 0 && (
        <div className="row-between">
          <span className="dim small">仅清空服务器的通用记忆，不影响工作区记忆。</span>
          {confirmClear ? (
            <div className="memory-actions">
              <button className="ghost small" onClick={() => setConfirmClear(false)}>取消</button>
              <button
                className="ghost danger small"
                disabled={busy}
                onClick={() => {
                  setConfirmClear(false)
                  void run(() => invoke<MemoryList>(CMD.memoryClear))
                }}
              >
                确认清空
              </button>
            </div>
          ) : (
            <button className="ghost danger small" disabled={busy} onClick={() => setConfirmClear(true)}>
              清空
            </button>
          )}
        </div>
      )}
    </section>
  )
}

function WorkspaceMemorySection({ workspaces }: { workspaces: Workspace[] }): React.JSX.Element {
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? SCHEDULED_MEMORY_SCOPE)
  const [list, setList] = useState<WorkspaceMemoryList | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)

  const load = useCallback(async (id: string) => {
    if (!id) {
      setList(null)
      return
    }
    setLoading(true)
    setError('')
    try {
      setList(await invoke<WorkspaceMemoryList>(CMD.workspaceMemoryGet, id))
    } catch (err) {
      setError(errText(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!workspaceId) setWorkspaceId(workspaces[0]?.id ?? SCHEDULED_MEMORY_SCOPE)
  }, [workspaces, workspaceId])

  useEffect(() => {
    void load(workspaceId)
  }, [load, workspaceId])

  const run = async (action: () => Promise<WorkspaceMemoryList>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      setList(await action())
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(false)
    }
  }

  const save = async (): Promise<void> => {
    if (!draft || !workspaceId) return
    const content = draft.content.trim()
    if (!content) {
      setError('记忆内容不能为空')
      return
    }
    await run(() => invoke<WorkspaceMemoryList>(CMD.workspaceMemoryUpsert, workspaceId, content, draft.id))
    setDraft(null)
  }

  const items = list?.items ?? []

  return (
    <section className="settings-group">
      <div className="row-between">
        <div>
          <h5 className="group-title">工作区记忆（本机）</h5>
          <p className="dim small">
            只属于某个工作区的经验：交付规格、项目约定、可复用的步骤。保存在本机、按工作区隔离，只注入该工作区的任务，不会影响其它任务。未绑定工作区的定时任务归入「定时任务（默认）」。
          </p>
        </div>
        <div className="memory-actions">
          {workspaceId && (
            <button
              className="primary small"
              disabled={busy}
              onClick={() => {
                setError('')
                setDraft({ content: '' })
              }}
            >
              <Icon name="plus" size={14} /> 新增
            </button>
          )}
        </div>
      </div>

      {workspaces.length === 0 && (
        <p className="dim small">还没有工作区。新建工作区后，这里可以为每个工作区单独维护记忆。</p>
      )}
      <div className="memory-ws-picker">
        <SelectMenu
          value={workspaceId}
          options={[
            { value: SCHEDULED_MEMORY_SCOPE, label: SCHEDULED_MEMORY_LABEL },
            ...workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name })),
          ]}
          onChange={(value) => {
            setDraft(null)
            setWorkspaceId(value)
          }}
        />
      </div>

      {error && <p className="dim small" style={{ color: 'var(--danger, #d33)' }}>{error}</p>}

      {draft && workspaceId && (
        <div className="provider-row">
          <textarea
            autoFocus
            rows={3}
            placeholder="例如：这个项目的简报固定保存到 docs/brief/，按四段式排版"
            value={draft.content}
            onChange={(event) => setDraft({ ...draft, content: event.target.value })}
          />
          <div className="row-between">
            <span className="dim small">{draft.id ? '编辑工作区记忆' : '新增工作区记忆'}</span>
            <div className="memory-actions">
              <button className="ghost small" onClick={() => setDraft(null)}>取消</button>
              <button className="primary small" disabled={busy} onClick={() => void save()}>保存</button>
            </div>
          </div>
        </div>
      )}

      {loading ? (
        <p className="dim small">加载中…</p>
      ) : !workspaceId ? (
        <p className="dim small">选择一个工作区查看它的记忆。</p>
      ) : items.length === 0 ? (
        <p className="dim small">这个工作区还没有记忆。与它相关、可复用的经验会自动积累到这里。</p>
      ) : (
        items.map((item) => (
          <WorkspaceMemoryRow
            key={item.id}
            item={item}
            busy={busy}
            onEdit={() => setDraft({ id: item.id, content: item.content })}
            onDelete={() =>
              void run(() => invoke<WorkspaceMemoryList>(CMD.workspaceMemoryDelete, workspaceId, item.id))
            }
          />
        ))
      )}

      {workspaceId && items.length > 0 && (
        <div className="row-between">
          <span className="dim small">仅删除本机这份工作区记忆，不影响服务器的通用记忆。</span>
          {confirmClear ? (
            <div className="memory-actions">
              <button className="ghost small" onClick={() => setConfirmClear(false)}>取消</button>
              <button
                className="ghost danger small"
                disabled={busy}
                onClick={() => {
                  setConfirmClear(false)
                  void run(() => invoke<WorkspaceMemoryList>(CMD.workspaceMemoryClear, workspaceId))
                }}
              >
                确认清空
              </button>
            </div>
          ) : (
            <button className="ghost danger small" disabled={busy} onClick={() => setConfirmClear(true)}>
              清空本工作区记忆
            </button>
          )}
        </div>
      )}
    </section>
  )
}

function GeneralMemoryRow(props: {
  item: WorkstationMemoryItem
  busy: boolean
  workspaces: Workspace[]
  onEdit: () => void
  onDelete: () => void
  onMoveToWorkspace: (workspaceId: string) => void
}): React.JSX.Element {
  return (
    <div className="memory-row provider-row">
      <div className="memory-row-head">
        <span className="memory-content">{props.item.content}</span>
        {props.item.manual && <span className="badge">手动</span>}
      </div>
      <div className="memory-actions">
        <SelectMenu
          value=""
          ariaLabel="移到工作区"
          className="compact"
          options={[
            { value: '', label: '移到工作区…' },
            { value: SCHEDULED_MEMORY_SCOPE, label: SCHEDULED_MEMORY_LABEL },
            ...props.workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name })),
          ]}
          onChange={(value) => {
            if (value) props.onMoveToWorkspace(value)
          }}
          disabled={props.busy}
        />
        <button className="ghost small" disabled={props.busy} onClick={props.onEdit}>
          <Icon name="pencil" size={13} /> 编辑
        </button>
        <button className="ghost danger small" disabled={props.busy} onClick={props.onDelete}>
          删除
        </button>
      </div>
    </div>
  )
}

function WorkspaceMemoryRow(props: {
  item: WorkspaceMemoryItem
  busy: boolean
  onEdit: () => void
  onDelete: () => void
}): React.JSX.Element {
  return (
    <div className="memory-row provider-row">
      <div className="memory-row-head">
        <span className="memory-content">{props.item.content}</span>
        {props.item.manual && <span className="badge">手动</span>}
      </div>
      <div className="memory-actions">
        <button className="ghost small" disabled={props.busy} onClick={props.onEdit}>
          <Icon name="pencil" size={13} /> 编辑
        </button>
        <button className="ghost danger small" disabled={props.busy} onClick={props.onDelete}>
          删除
        </button>
      </div>
    </div>
  )
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
