import { useState } from 'react'
import type { NavItemId, NavPrefs } from '../shared/navPrefs.ts'
import { Icon, type IconName } from './Icons.tsx'

export interface NavItemMeta {
  id: NavItemId
  icon: IconName
  label: string
}

interface Props {
  /** Anchor rect of the ⋯ trigger; the panel hangs below its bottom-right. */
  anchor: { right: number; bottom: number }
  prefs: NavPrefs
  items: ReadonlyArray<NavItemMeta>
  onChange: (next: NavPrefs) => void
  onReset: () => void
  onClose: () => void
}

const GAP = 6
const EDGE = 8
const WIDTH = 268

/**
 * Rail menu settings: reorder primary entries and toggle their visibility.
 * Hiding the last visible entry is blocked so the rail can always be restored.
 */
export function NavMenuPanel(props: Props): React.JSX.Element {
  const { prefs, items, onChange, anchor } = props
  const [dragId, setDragId] = useState<NavItemId | null>(null)
  const [overId, setOverId] = useState<NavItemId | null>(null)

  const hidden = new Set(prefs.hidden)
  const visibleCount = prefs.order.length - hidden.size
  const top = anchor.bottom + GAP
  const left = Math.max(EDGE, Math.min(anchor.right - WIDTH, window.innerWidth - WIDTH - EDGE))

  const move = (id: NavItemId, delta: number): void => {
    const index = prefs.order.indexOf(id)
    const next = index + delta
    if (index < 0 || next < 0 || next >= prefs.order.length) return
    const order = [...prefs.order]
    ;[order[index], order[next]] = [order[next], order[index]]
    onChange({ ...prefs, order })
  }

  const moveTo = (from: NavItemId, to: NavItemId): void => {
    if (from === to) return
    const order = prefs.order.filter((id) => id !== from)
    const at = order.indexOf(to)
    if (at < 0) return
    order.splice(at, 0, from)
    onChange({ ...prefs, order })
  }

  const toggleVisible = (id: NavItemId, visible: boolean): void => {
    if (!visible && visibleCount <= 1) return
    const next = new Set(prefs.hidden)
    if (visible) next.delete(id)
    else next.add(id)
    onChange({ ...prefs, hidden: [...next] })
  }

  return (
    <>
      <div className="account-backdrop" onClick={props.onClose} />
      <div className="nav-settings-panel" style={{ top, left, width: WIDTH }}>
        <div className="nav-settings-head">
          <span>菜单设置</span>
          <button className="ghost small" onClick={props.onReset}>恢复默认</button>
        </div>

        <div className="nav-settings-label">显示与排序</div>
        <div className="nav-settings-list">
          {prefs.order.map((id, index) => {
            const meta = items.find((item) => item.id === id)
            if (!meta) return null
            const shown = !hidden.has(id)
            return (
              <div
                key={id}
                className={`nav-settings-row ${dragId === id ? 'dragging' : ''} ${overId === id && dragId !== id ? 'drop-target' : ''}`}
                onDragOver={(event) => {
                  if (!dragId || dragId === id) return
                  event.preventDefault()
                  if (overId !== id) setOverId(id)
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  if (dragId) moveTo(dragId, id)
                  setDragId(null)
                  setOverId(null)
                }}
              >
                <span
                  className="nav-settings-grip"
                  title="拖动排序"
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = 'move'
                    event.dataTransfer.setData('text/plain', id)
                    setDragId(id)
                  }}
                  onDragEnd={() => {
                    setDragId(null)
                    setOverId(null)
                  }}
                >
                  <Icon name="grip" size={15} />
                </span>
                <span className="ico"><Icon name={meta.icon} size={16} /></span>
                <span className="nav-settings-name">{meta.label}</span>
                <span className="nav-settings-order">
                  <button className="ghost small" title="上移" disabled={index === 0} onClick={() => move(id, -1)}><Icon name="arrow-up" size={15} /></button>
                  <button
                    className="ghost small"
                    title="下移"
                    disabled={index === prefs.order.length - 1}
                    onClick={() => move(id, 1)}
                  >
                    <Icon name="arrow-down" size={15} />
                  </button>
                </span>
                <button
                  className={`switch small ${shown ? 'on' : ''}`}
                  title={shown ? '隐藏' : '显示'}
                  disabled={shown && visibleCount <= 1}
                  onClick={() => toggleVisible(id, !shown)}
                >
                  <span />
                </button>
              </div>
            )
          })}
        </div>

        <div className="nav-settings-label">区块</div>
        <div className="nav-settings-row">
          <span className="ico"><Icon name="clock" size={16} /></span>
          <span className="nav-settings-name">最近</span>
          <button
            className={`switch small ${prefs.hideRecent ? '' : 'on'}`}
            title={prefs.hideRecent ? '显示' : '隐藏'}
            onClick={() => onChange({ ...prefs, hideRecent: !prefs.hideRecent })}
          >
            <span />
          </button>
        </div>
        <div className="nav-settings-row">
          <span className="ico"><Icon name="library" size={16} /></span>
          <span className="nav-settings-name">工作区</span>
          <button
            className={`switch small ${prefs.hideWorkspaces ? '' : 'on'}`}
            title={prefs.hideWorkspaces ? '显示' : '隐藏'}
            onClick={() => onChange({ ...prefs, hideWorkspaces: !prefs.hideWorkspaces })}
          >
            <span />
          </button>
        </div>
      </div>
    </>
  )
}