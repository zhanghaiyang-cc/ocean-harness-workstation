import { useState } from 'react'
import type { Task } from '../shared/types.ts'
import { archiveTask, deleteTask, pinTask, renameTask } from './store.ts'
import { Icon } from './Icons.tsx'
import { useAnchoredMenu, type MenuAnchor } from './menuPlacement.ts'

interface MenuProps {
  task: Task
  /** Rect of the row's ⋯ button; the menu opens below it, or above when short on room. */
  anchor: MenuAnchor
  onClose: () => void
  onRename: (task: Task) => void
  onDelete: (task: Task) => void
  /** Enter the rail's 最近 batch mode; only offered for non-workspace sessions. */
  onBulkSelect?: () => void
}

/** Session row actions: rename, archive, delete (with confirmation). */
export function SessionMenu(props: MenuProps): React.JSX.Element {
  const { task } = props
  const { menuRef, style } = useAnchoredMenu(props.anchor)
  return (
    <>
      <div className="account-backdrop" onClick={props.onClose} />
      <div ref={menuRef} className="session-menu" style={style}>
        {props.onBulkSelect && (
          <button
            className="menu-row"
            onClick={() => {
              props.onClose()
              props.onBulkSelect?.()
            }}
          >
            <span className="ico"><Icon name="check" /></span>
            <span>批量选择</span>
          </button>
        )}
        <button
          className="menu-row"
          onClick={() => {
            props.onClose()
            void pinTask(task.id, !task.pinnedAt)
          }}
        >
          <span className="ico"><Icon name="pin" /></span>
          <span>{task.pinnedAt ? '取消置顶' : '置顶'}</span>
        </button>
        <button
          className="menu-row"
          onClick={() => {
            props.onClose()
            props.onRename(task)
          }}
        >
          <span className="ico"><Icon name="pencil" /></span>
          <span>重命名</span>
        </button>
        <button
          className="menu-row"
          onClick={() => {
            props.onClose()
            void archiveTask(task.id)
          }}
        >
          <span className="ico"><Icon name="archive" /></span>
          <span>归档</span>
        </button>
        <button
          className="menu-row danger"
          onClick={() => {
            props.onClose()
            props.onDelete(task)
          }}
        >
          <span className="ico"><Icon name="trash" /></span>
          <span>删除会话</span>
        </button>
      </div>
    </>
  )
}

export function RenameSessionDialog(props: {
  task: Task
  onClose: () => void
}): React.JSX.Element {
  const [title, setTitle] = useState(props.task.title)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (): Promise<void> => {
    const next = title.trim()
    if (!next) return
    setBusy(true)
    setError(null)
    try {
      await renameTask(props.task.id, next)
      props.onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="overlay" onClick={props.onClose}>
      <div className="sheet narrow" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <h3>重命名会话</h3>
          <button className="ghost small" onClick={props.onClose} title="关闭"><Icon name="close" size={16} /></button>
        </div>
        <label className="field">
          <span>会话名称</span>
          <input
            value={title}
            autoFocus
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submit()
            }}
          />
        </label>
        {error && <div className="field-error">{error}</div>}
        <div className="sheet-actions">
          <button className="outline" onClick={props.onClose}>取消</button>
          <button className="primary" disabled={busy || !title.trim()} onClick={() => void submit()}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Irreversible delete; the wording matches the confirmation copy exactly. */
export function DeleteSessionDialog(props: {
  task: Task
  onClose: () => void
}): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await deleteTask(props.task.id)
      props.onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="overlay" onClick={props.onClose}>
      <div className="sheet narrow" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <h3>要删除会话？</h3>
        </div>
        <p className="dim small">此操作会从本机永久删除这个会话，之后不能恢复，请谨慎操作</p>
        {error && <div className="field-error">{error}</div>}
        <div className="sheet-actions">
          <button className="outline" onClick={props.onClose}>取消</button>
          <button className="danger" disabled={busy} onClick={() => void submit()}>
            {busy ? '删除中…' : '删除'}
          </button>
        </div>
      </div>
    </div>
  )
}