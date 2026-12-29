import { useState } from 'react'
import type { Workspace } from '../shared/types.ts'
import { deleteWorkspace, pinWorkspace } from './store.ts'
import { Icon } from './Icons.tsx'
import { useAnchoredMenu, type MenuAnchor } from './menuPlacement.ts'

interface MenuProps {
  workspace: Workspace
  /** Rect of the row's ⋯ button; the menu opens below it, or above when short on room. */
  anchor: MenuAnchor
  onClose: () => void
  onNewSession: (workspace: Workspace) => void
  onEdit: (workspace: Workspace) => void
  onDelete: (workspace: Workspace) => void
  onArchive: (workspace: Workspace) => void
}

/** Workspace row actions; mirrors the session menu beside it. */
export function WorkspaceMenu(props: MenuProps): React.JSX.Element {
  const { workspace } = props
  const { menuRef, style } = useAnchoredMenu(props.anchor)
  return (
    <>
      <div className="account-backdrop" onClick={props.onClose} />
      <div ref={menuRef} className="session-menu" style={style}>
        <button
          className="menu-row"
          onClick={() => {
            props.onClose()
            props.onNewSession(workspace)
          }}
        >
          <span className="ico"><Icon name="plus" /></span>
          <span>新建会话</span>
        </button>
        <button
          className="menu-row"
          onClick={() => {
            props.onClose()
            void pinWorkspace(workspace.id, !workspace.pinnedAt)
          }}
        >
          <span className="ico"><Icon name="pin" /></span>
          <span>{workspace.pinnedAt ? '取消置顶' : '置顶'}</span>
        </button>
        <button
          className="menu-row"
          onClick={() => {
            props.onClose()
            props.onEdit(workspace)
          }}
        >
          <span className="ico"><Icon name="pencil" /></span>
          <span>编辑</span>
        </button>
        <button
          className="menu-row"
          onClick={() => {
            props.onClose()
            props.onArchive(workspace)
          }}
        >
          <span className="ico"><Icon name="archive" /></span>
          <span>归档</span>
        </button>
        <button
          className="menu-row danger"
          onClick={() => {
            props.onClose()
            props.onDelete(workspace)
          }}
        >
          <span className="ico"><Icon name="trash" /></span>
          <span>删除</span>
        </button>
      </div>
    </>
  )
}

/** Irreversible: the workspace and every session inside it are removed. */
export function DeleteWorkspaceDialog(props: {
  workspace: Workspace
  onClose: () => void
}): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await deleteWorkspace(props.workspace.id)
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
          <h3>要删除工作区？</h3>
        </div>
        <p className="dim small">此操作会从本机永久删除这个工作区，之后不能恢复，请谨慎操作</p>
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