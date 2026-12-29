import { useEffect, useRef, useState } from 'react'
import type { PermissionMode } from '../shared/types.ts'
import { Icon, type IconName } from './Icons.tsx'

interface Props {
  value: PermissionMode
  onChange: (mode: PermissionMode) => void
  /** A mode switch only reaches a live child on the next turn; surface that. */
  title?: string
}

interface Row {
  mode: PermissionMode
  label: string
  hint: string
  danger?: boolean
}

/**
 * Where the agent may act without asking. `ask` is the safe default (every
 * write or command prompts); `auto` lets it work inside the workspace and only
 * asks to widen; `full` never asks. Picking `full` confirms first because it
 * removes the last guardrail.
 */
const ROWS: Row[] = [
  { mode: 'ask', label: '每次询问', hint: '执行命令、修改 Workspace 外文件或访问网络前，始终询问' },
  { mode: 'auto', label: '自动审批', hint: '仅在检测到潜在风险时询问' },
  { mode: 'full', label: '完全访问', hint: '不再询问，可自由访问你的文件、终端和网络', danger: true },
]

const ICON: Record<PermissionMode, IconName> = { ask: 'shield', auto: 'clock', full: 'warning' }

export function PermissionSelect(props: Props): React.JSX.Element {
  const { value, onChange, title } = props
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const current = ROWS.find((row) => row.mode === value) ?? ROWS[0]

  useEffect(() => {
    const onDocClick = (event: MouseEvent): void => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    if (!open) return
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  const choose = (mode: PermissionMode): void => {
    setOpen(false)
    if (mode === value) return
    if (mode === 'full') {
      const ok = window.confirm(
        '启用完全访问？\n\n智能体将不再询问，可直接修改文件、执行命令和访问网络。仅在你信任当前任务时使用。',
      )
      if (!ok) return
    }
    onChange(mode)
  }

  return (
    <div className="perm-picker" ref={wrapRef}>
      <button
        className={`perm-trigger ${current.danger ? 'danger' : ''}`}
        title={title ?? `权限设置，当前：${current.label}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="perm-trigger-ico"><Icon name={ICON[current.mode]} size={15} /></span>
        <span className="perm-trigger-name">{current.label}</span>
        <span className="perm-trigger-caret"><Icon name="chevron-down" size={14} /></span>
      </button>

      {open && (
        <div className="perm-panel">
          {ROWS.map((row) => (
            <button
              key={row.mode}
              className={`perm-row ${row.danger ? 'danger' : ''} ${row.mode === value ? 'active' : ''}`}
              onClick={() => choose(row.mode)}
            >
              <span className="perm-row-ico"><Icon name={ICON[row.mode]} size={15} /></span>
              <span className="perm-row-body">
                <span className="perm-row-label">{row.label}</span>
                <span className="perm-row-hint">{row.hint}</span>
              </span>
              {row.mode === value && <span className="perm-row-tick"><Icon name="check" size={15} /></span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}