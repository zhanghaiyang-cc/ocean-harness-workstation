import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icons.tsx'

export type StatusFilter = 'all' | 'running' | 'review' | 'needs_you' | 'failed'
export type TimeFilter = 'all' | 'today' | '7d' | '30d'

export interface FilterState {
  status: StatusFilter
  time: TimeFilter
}

interface Props {
  sidebarOpen: boolean
  onToggleSidebar: () => void
  search: string
  onSearch: (value: string) => void
  filter: FilterState
  onFilter: (next: FilterState) => void
}

const STATUS_OPTIONS: Array<{ key: StatusFilter; label: string }> = [
  { key: 'all', label: '全部状态' },
  { key: 'running', label: '进行中' },
  { key: 'review', label: '已完成' },
  { key: 'failed', label: '失败' },
  { key: 'needs_you', label: '待处理' },
]

const TIME_OPTIONS: Array<{ key: TimeFilter; label: string }> = [
  { key: 'all', label: '全部时间' },
  { key: 'today', label: '今天' },
  { key: '7d', label: '最近 7 天' },
  { key: '30d', label: '最近 30 天' },
]

/**
 * Leading controls (top-left, next to the rail): collapse sidebar, search, and
 * the status/time filter (images 2/3).
 */
export function TopActions(props: Props): React.JSX.Element {
  const [searching, setSearching] = useState(false)
  const [menu, setMenu] = useState<'none' | 'search' | 'filter'>('none')
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (menu === 'none') return
    const handler = (event: MouseEvent): void => {
      if (ref.current && !ref.current.contains(event.target as Node)) {
        setMenu('none')
        setSearching(false)
      }
    }
    document.addEventListener('click', handler)
    return () => document.removeEventListener('click', handler)
  }, [menu])

  return (
    <div className="top-actions" ref={ref}>
      {searching && (
        <input
          autoFocus
          className="top-search"
          placeholder="搜索会话…"
          value={props.search}
          onChange={(event) => props.onSearch(event.target.value)}
        />
      )}

      <button
        className="icon-btn"
        title={props.sidebarOpen ? '收起侧边栏' : '展开侧边栏'}
        onClick={props.onToggleSidebar}
      >
        <SidebarIcon />
      </button>
      <button
        className={`icon-btn ${searching ? 'on' : ''}`}
        title="搜索"
        onClick={(event) => {
          event.stopPropagation()
          const next = !searching
          setSearching(next)
          setMenu(next ? 'search' : 'none')
          if (!next) props.onSearch('')
        }}
      >
        <Icon name="search" size={19} />
      </button>
      <button
        className={`icon-btn ${menu === 'filter' ? 'on' : ''}`}
        title="筛选"
        onClick={(event) => {
          event.stopPropagation()
          setMenu(menu === 'filter' ? 'none' : 'filter')
        }}
      >
        <Icon name="filter" size={19} />
      </button>

      {menu === 'filter' && (
        <div className="filter-menu" onClick={(event) => event.stopPropagation()}>
          <div className="filter-label">筛选状态</div>
          {STATUS_OPTIONS.map((option) => (
            <button
              key={option.key}
              className={`filter-row ${props.filter.status === option.key ? 'active' : ''}`}
              onClick={() => props.onFilter({ ...props.filter, status: option.key })}
            >
              <span>{option.label}</span>
              {props.filter.status === option.key && <span className="tick"><Icon name="check" size={15} /></span>}
            </button>
          ))}
          <div className="filter-divider" />
          <div className="filter-label">筛选时间</div>
          {TIME_OPTIONS.map((option) => (
            <button
              key={option.key}
              className={`filter-row ${props.filter.time === option.key ? 'active' : ''}`}
              onClick={() => props.onFilter({ ...props.filter, time: option.key })}
            >
              <span>{option.label}</span>
              {props.filter.time === option.key && <span className="tick"><Icon name="check" size={15} /></span>}
            </button>
          ))}
          <div className="filter-divider" />
          <button
            className="filter-reset"
            onClick={() => props.onFilter({ status: 'all', time: 'all' })}
          >
            重置筛选条件
          </button>
        </div>
      )}
    </div>
  )
}

function SidebarIcon({ mirrored }: { mirrored?: boolean }): React.JSX.Element {
  // Divider sits left for the sidebar toggle, right for the mirrored pane toggle.
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={mirrored ? { transform: 'scaleX(-1)' } : undefined}
      aria-hidden="true"
    >
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <line x1="9" y1="4.5" x2="9" y2="19.5" />
    </svg>
  )
}


/**
 * Trailing control (top-right): a mirrored collapse button for the right pane
 * (process drawer / embedded browser), matching the leading sidebar toggle.
 */
export function TrailActions(props: {
  open: boolean
  onToggle: () => void
}): React.JSX.Element {
  return (
    <div className="top-actions trail">
      <button
        className="icon-btn"
        title={props.open ? '收起右侧面板' : '展开右侧面板'}
        onClick={props.onToggle}
      >
        <SidebarIcon mirrored />
      </button>
    </div>
  )
}
