import { useEffect, useRef, useState } from 'react'
import type { Workspace } from '../shared/types.ts'
import { WorkspaceIcon, workspaceColor } from './workspaceStyle.tsx'
import { Icon } from './Icons.tsx'

interface Props {
  workspaces: Workspace[]
  value: string | null
  onChange: (id: string | null) => void
  onNewWorkspace: () => void
  /** When true the session runs without any grouped workspace. */
  onClear?: () => void
}

/**
 * Composer-level workspace selector (image 1). Lists groups with their icon and
 * color, offers "新建工作区" and "选择本地文件夹", and closes on outside click.
 */
export function WorkspacePicker({
  workspaces,
  value,
  onChange,
  onNewWorkspace,
  onClear,
}: Props): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const boxRef = useRef<HTMLDivElement>(null)
  const current = workspaces.find((workspace) => workspace.id === value) ?? null

  useEffect(() => {
    if (!open) return
    const handler = (event: MouseEvent): void => {
      if (boxRef.current && !boxRef.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  const filtered = workspaces.filter((workspace) =>
    workspace.name.toLowerCase().includes(query.trim().toLowerCase()),
  )

  return (
    <div className="ws-picker" ref={boxRef}>
      <button className="ws-trigger" onClick={() => setOpen((prev) => !prev)}>
        <span className="ws-icon">
          <WorkspaceIcon
            icon={current?.icon}
            color={current ? workspaceColor(current) : 'var(--text-faint)'}
            size={18}
          />
        </span>
        <span>{current?.name ?? '选择工作区'}</span>
        <span className="chev"><Icon name={open ? 'chevron-up' : 'chevron-down'} size={14} /></span>
      </button>

      {open && (
        <div className="ws-menu">
          <div className="ws-menu-search">
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索工作区"
            />
          </div>
          <div className="ws-menu-list">
            {filtered.map((workspace) => (
              <button
                key={workspace.id}
                className={`ws-menu-row ${workspace.id === value ? 'active' : ''}`}
                onClick={() => {
                  onChange(workspace.id)
                  setOpen(false)
                }}
              >
                <span className="ws-icon">
                  <WorkspaceIcon icon={workspace.icon} color={workspaceColor(workspace)} size={18} />
                </span>
                <span className="task-title">{workspace.name}</span>
                {workspace.id === value && <span className="tick"><Icon name="check" size={15} /></span>}
              </button>
            ))}
            {filtered.length === 0 && <div className="hint">没有匹配的工作区</div>}
          </div>
          <div className="ws-menu-foot">
            <button
              className="ws-menu-row"
              onClick={() => {
                setOpen(false)
                onNewWorkspace()
              }}
            >
              <span className="ws-icon plain"><Icon name="plus" size={16} /></span>
              <span>新建工作区</span>
            </button>
            <button
              className="ws-menu-row"
              onClick={() => {
                setOpen(false)
                onNewWorkspace()
              }}
            >
              <span className="ws-icon plain">
                <WorkspaceIcon icon="folder" color="var(--text-dim)" size={18} />
              </span>
              <span>选择本地文件夹</span>
            </button>
            {onClear && (
              <button
                className="ws-menu-row"
                onClick={() => {
                  setOpen(false)
                  onClear()
                }}
              >
                <span className="ws-icon plain"><Icon name="close" size={15} /></span>
                <span>不使用工作区</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
