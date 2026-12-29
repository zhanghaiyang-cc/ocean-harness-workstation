import { useCallback, useEffect, useRef, useState } from 'react'
import type { PromptCapability } from '../shared/types.ts'
import { Icon, type IconName } from './Icons.tsx'
import { CMD, invoke } from './store.ts'

interface SkillOption {
  id: string
  description: string
  enabled: boolean
}

interface RemoteOption {
  id: string
  enabled: boolean
  tools: string[]
}

interface MarketTool {
  id: string
  name: string
  description: string
  enabled: boolean
}

interface MarketGroup {
  id: string
  name: string
  tools: MarketTool[]
}

interface Props {
  /** Seeds the file dialog; null lets the OS decide where to start. */
  filesDefaultPath: () => string | null
  onPickFiles: (defaultPath?: string) => void
  /** 计划模式开关；缺省时「计划」行仍是占位。 */
  onTogglePlan?: () => void
  planActive?: boolean
  /** 目标模式开关；缺省时「目标」行仍是占位。 */
  onToggleGoal?: () => void
  goalActive?: boolean
  /** Pin a capability (skill or tool) to the next message. */
  onPinCapability?: (capability: PromptCapability) => void
  /** Keys already pinned this turn (`skill:<id>` / `tool:<id>`), shown as chosen. */
  pinnedKeys?: ReadonlySet<string>
  /** Rows to leave out (the schedule editor drops 目标 and 计划). */
  omit?: ReadonlyArray<Row['key']>
  /** Which side of the "+" button the panel opens on. */
  placement?: 'up' | 'down'
}

interface Row {
  key: string
  label: string
  icon: IconName
  ready?: boolean
}

const ROWS: Row[] = [
  { key: 'goal', label: '目标', icon: 'target', ready: true },
  { key: 'plan', label: '计划', icon: 'calendar', ready: true },
  { key: 'files', label: '文件', icon: 'folder', ready: true },
  { key: 'skills', label: '技能', icon: 'assistant', ready: true },
  { key: 'tools', label: '工具', icon: 'tools', ready: true },
]

type View = 'main' | 'skills' | 'tools'

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/login|logged|auth|unauthor|登录|授权/i.test(message)) return '登录后可查看工具'
  return message.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
}

/**
 * The composer's "+" menu. Selecting 技能 or 工具 drills into that list and a
 * click pins the entry to the current message as a chip; managing (install /
 * enable / uninstall) stays in the 技能 · 工具 page, not here.
 */
export function AttachMenu(props: Props): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<View>('main')
  const [soonTip, setSoonTip] = useState<string | null>(null)
  const [skills, setSkills] = useState<SkillOption[] | null>(null)
  const [remotes, setRemotes] = useState<RemoteOption[] | null>(null)
  const [market, setMarket] = useState<MarketGroup[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const tipTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const onDocClick = (event: MouseEvent): void => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setOpen(false)
        setView('main')
      }
    }
    if (!open) return
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  useEffect(() => () => {
    if (tipTimer.current) clearTimeout(tipTimer.current)
  }, [])

  const loadSkills = useCallback(async (): Promise<void> => {
    setListError(null)
    try {
      setSkills(await invoke<SkillOption[]>(CMD.skillsList))
    } catch (error) {
      setSkills([])
      setListError(errorText(error))
    }
  }, [])

  const loadTools = useCallback(async (): Promise<void> => {
    setListError(null)
    try {
      setRemotes(await invoke<RemoteOption[]>(CMD.remoteList))
    } catch (error) {
      setRemotes([])
      setListError(errorText(error))
    }
    // Market tools need a backend login; a signed-out user still gets the local
    // MCP list, so a failure here must not blank the whole view.
    try {
      setMarket(await invoke<MarketGroup[]>(CMD.marketList))
    } catch {
      setMarket([])
    }
  }, [])

  useEffect(() => {
    if (!open) return
    if (view === 'skills' && skills === null) void loadSkills()
    if (view === 'tools' && (remotes === null || market === null)) void loadTools()
  }, [open, view, skills, remotes, market, loadSkills, loadTools])

  const flash = (message: string): void => {
    setSoonTip(message)
    if (tipTimer.current) clearTimeout(tipTimer.current)
    tipTimer.current = setTimeout(() => setSoonTip(null), 1800)
  }

  const choose = (row: Row): void => {
    if (row.key === 'skills' || row.key === 'tools') {
      setListError(null)
      setView(row.key === 'skills' ? 'skills' : 'tools')
      return
    }
    if (row.key === 'plan' && props.onTogglePlan) {
      setOpen(false)
      props.onTogglePlan()
      return
    }
    if (row.key === 'goal' && props.onToggleGoal) {
      setOpen(false)
      props.onToggleGoal()
      return
    }
    if (!row.ready || row.key === 'plan' || row.key === 'goal') {
      flash(`「${row.label}」敬请期待`)
      return
    }
    setOpen(false)
    props.onPickFiles(props.filesDefaultPath() ?? undefined)
  }

  const pin = (capability: PromptCapability): void => {
    if (!props.onPinCapability) return
    props.onPinCapability(capability)
    setOpen(false)
    setView('main')
  }

  const toggleOpen = (): void => {
    setOpen((value) => {
      if (value) setView('main')
      return !value
    })
  }

  const skillRows = (skills ?? []).filter((row) => row.enabled)
  const remoteRows = (remotes ?? []).filter((row) => row.enabled)
  const marketRows = (market ?? []).flatMap((group) =>
    group.tools
      .filter((tool) => tool.enabled)
      .map((tool) => ({ group, tool })),
  )
  const toolCount = remoteRows.length + marketRows.length

  return (
    <div className="attach-picker" ref={wrapRef}>
      <button
        className="icon-btn"
        title="添加附件、技能或工具"
        onClick={toggleOpen}
        aria-expanded={open}
      >
        <Icon name="plus" size={19} />
      </button>

      {open && view === 'main' && (
        <div className={`attach-panel ${props.placement ?? 'up'}`}>
          {ROWS.filter((row) => !props.omit?.includes(row.key)).map((row) => (
            <button
              key={row.key}
              className={`attach-row ${row.ready ? '' : 'soon'}`}
              onClick={() => choose(row)}
            >
              <span className="attach-row-ico"><Icon name={row.icon} size={16} /></span>
              <span className="attach-row-label">{row.label}</span>
              {(row.key === 'skills' || row.key === 'tools') && (
                <span className="attach-row-caret"><Icon name="chevron-right" size={14} /></span>
              )}
              {row.key === 'plan' && props.planActive && (
                <span className="tick" style={{ marginLeft: 'auto' }}><Icon name="check" size={15} /></span>
              )}
              {row.key === 'goal' && props.goalActive && (
                <span className="tick" style={{ marginLeft: 'auto' }}><Icon name="check" size={15} /></span>
              )}
            </button>
          ))}
          {soonTip && <div className="attach-soon">{soonTip}</div>}
        </div>
      )}

      {open && view === 'skills' && (
        <div className={`attach-panel wide ${props.placement ?? 'up'}`}>
          <div className="attach-list-head">
            <button className="ghost small" onClick={() => setView('main')}>
              <Icon name="chevron-right" size={14} className="flip" /> 返回
            </button>
            <span className="attach-list-title">选择技能</span>
          </div>
          {listError && <div className="attach-list-error">{listError}</div>}
          {skills === null ? (
            <p className="dim small attach-list-empty">加载中…</p>
          ) : skillRows.length === 0 ? (
            <p className="dim small attach-list-empty">还没有已启用的技能，请在「技能 · 工具」里安装并启用。</p>
          ) : (
            <div className="attach-list">
              {skillRows.map((row) => {
                const pinned = props.pinnedKeys?.has(`skill:${row.id}`) ?? false
                return (
                  <button
                    key={row.id}
                    className={`attach-item${pinned ? ' pinned' : ''}`}
                    disabled={pinned}
                    title={pinned ? '本轮已选择' : row.description || row.id}
                    onClick={() => pin({ kind: 'skill', id: row.id, name: row.id, description: row.description })}
                  >
                    <span className="attach-item-ico"><Icon name="assistant" size={15} /></span>
                    <span className="attach-item-body">
                      <span className="attach-item-name">{row.id}</span>
                      {row.description && <span className="attach-item-desc">{row.description}</span>}
                    </span>
                    {pinned && <span className="tick"><Icon name="check" size={15} /></span>}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {open && view === 'tools' && (
        <div className={`attach-panel wide ${props.placement ?? 'up'}`}>
          <div className="attach-list-head">
            <button className="ghost small" onClick={() => setView('main')}>
              <Icon name="chevron-right" size={14} className="flip" /> 返回
            </button>
            <span className="attach-list-title">选择工具</span>
          </div>
          {remotes === null || market === null ? (
            <p className="dim small attach-list-empty">加载中…</p>
          ) : toolCount === 0 ? (
            <p className="dim small attach-list-empty">
              {listError ?? '还没有已启用的工具，请在「技能 · 工具」里导入 MCP 服务或启用工具市场上的工具。'}
            </p>
          ) : (
            <div className="attach-list">
              {remoteRows.length > 0 && (
                <div className="attach-list-group">MCP 服务</div>
              )}
              {remoteRows.map((row) => {
                const pinned = props.pinnedKeys?.has(`tool:${row.id}`) ?? false
                return (
                  <button
                    key={`remote:${row.id}`}
                    className={`attach-item${pinned ? ' pinned' : ''}`}
                    disabled={pinned}
                    title={pinned ? '本轮已选择' : row.tools.join('\n')}
                    onClick={() =>
                      pin({
                        kind: 'tool',
                        id: row.id,
                        name: row.id,
                        description: row.tools.length > 0 ? `${row.tools.length} 个工具` : undefined,
                      })
                    }
                  >
                    <span className="attach-item-ico"><Icon name="tools" size={15} /></span>
                    <span className="attach-item-body">
                      <span className="attach-item-name">{row.id}</span>
                      <span className="attach-item-desc">
                        {row.tools.length > 0 ? `${row.tools.length} 个工具` : '暂无工具'}
                      </span>
                    </span>
                    {pinned && <span className="tick"><Icon name="check" size={15} /></span>}
                  </button>
                )
              })}
              {marketRows.length > 0 && (
                <div className="attach-list-group">工具市场</div>
              )}
              {marketRows.map(({ group, tool }) => {
                const id = `${group.id}:${tool.id}`
                const pinned = props.pinnedKeys?.has(`tool:${id}`) ?? false
                return (
                  <button
                    key={`market:${id}`}
                    className={`attach-item${pinned ? ' pinned' : ''}`}
                    disabled={pinned}
                    title={pinned ? '本轮已选择' : tool.description || tool.name}
                    onClick={() =>
                      pin({ kind: 'tool', id, name: tool.name, description: tool.description })
                    }
                  >
                    <span className="attach-item-ico"><Icon name="tools" size={15} /></span>
                    <span className="attach-item-body">
                      <span className="attach-item-name">{tool.name}</span>
                      <span className="attach-item-desc">{tool.description || group.name}</span>
                    </span>
                    {pinned && <span className="tick"><Icon name="check" size={15} /></span>}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
