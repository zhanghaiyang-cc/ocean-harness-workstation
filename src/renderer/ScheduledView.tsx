import { useEffect, useMemo, useRef, useState } from 'react'
import type { Schedule, ScheduleRule, ScheduleRun, Workspace } from '../shared/types.ts'
import { describeCountdown, describeRule, formatRunTime } from '../shared/scheduleRules.ts'
import type { ModelChoice } from './modelOptions.ts'
import type { PublicSettings } from './store.ts'
import { CMD, invoke, listScheduleRuns, markScheduleRunsRead } from './store.ts'
import { Icon } from './Icons.tsx'
import { ScheduleEditor, type ScheduleDraft } from './ScheduleEditor.tsx'

type Tab = 'schedules' | 'runs'
type Filter = 'all' | 'active' | 'paused'

interface Props {
  schedules: Schedule[]
  unread: number
  workspaces: Workspace[]
  choices: ModelChoice[]
  /** Why the model catalog failed to load; replaces the "please login" hint. */
  choicesError?: string | null
  settings: PublicSettings | null
  topActions?: React.ReactNode
  trailActions?: React.ReactNode
  onModelsManaged: () => Promise<void>
  onNewWorkspace: () => void
  /** Open a run's task in the normal chat view. */
  onOpenTask: (taskId: string) => void
}

const RUN_STATUS_LABEL: Record<ScheduleRun['status'], string> = {
  running: '执行中',
  waiting: '等待审批',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
  skipped: '已跳过',
}

export function ScheduledView(props: Props): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('schedules')
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [runs, setRuns] = useState<ScheduleRun[]>([])
  /** When set, the record tab is filtered to one schedule (opened from its ⋯). */
  const [runScope, setRunScope] = useState<Schedule | null>(null)
  const [editing, setEditing] = useState<Schedule | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())

  // A minute tick keeps the 「N 小时后执行」 labels honest.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  const loadRuns = async (scheduleId?: string): Promise<void> => {
    const rows = await listScheduleRuns(scheduleId)
    setRuns(rows)
  }

  useEffect(() => {
    if (tab === 'runs') {
      void loadRuns()
      void markScheduleRunsRead()
    }
  }, [tab])

  // Patch a single run when the main process reports a status change.
  useEffect(() => {
    return window.api.onScheduleRun((payload) => {
      const run = payload as ScheduleRun
      if (!run?.id) return
      setRuns((prev) => {
        const exists = prev.some((entry) => entry.id === run.id)
        const next = exists ? prev.map((entry) => (entry.id === run.id ? run : entry)) : [run, ...prev]
        return next.sort((a, b) => b.scheduledFor - a.scheduledFor)
      })
    })
  }, [])

  const counts = useMemo(() => {
    const active = props.schedules.filter((entry) => entry.enabled).length
    return { all: props.schedules.length, active, paused: props.schedules.length - active }
  }, [props.schedules])

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return [...props.schedules]
      .filter((entry) => {
        if (filter === 'active' && !entry.enabled) return false
        if (filter === 'paused' && entry.enabled) return false
        if (needle && !`${entry.name} ${entry.instruction}`.toLowerCase().includes(needle)) return false
        return true
      })
      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity))
  }, [props.schedules, filter, query])

  const openCreate = (): void => {
    setEditing(null)
    setEditorOpen(true)
  }

  const openEdit = (schedule: Schedule): void => {
    setEditing(schedule)
    setEditorOpen(true)
  }

  const submit = async (draft: ScheduleDraft): Promise<void> => {
    const payload = {
      name: draft.name,
      instruction: draft.instruction,
      workspaceId: draft.workspaceId,
      model: draft.model,
      permissionMode: draft.permissionMode,
      rule: draft.rule,
      validUntil: draft.validUntil,
      enabled: draft.enabled,
      attachments: draft.attachments,
      capabilities: draft.capabilities,
      writableDirectory: draft.writableDirectory,
    }
    if (editing) await invoke(CMD.scheduleUpdate, editing.id, payload)
    else await invoke(CMD.scheduleCreate, payload)
    setEditorOpen(false)
    setEditing(null)
  }

  /** Jump to the run-record tab scoped to one schedule. */
  const viewRuns = async (schedule: Schedule): Promise<void> => {
    await loadRuns(schedule.id)
    setRunScope(schedule)
    setTab('runs')
    void markScheduleRunsRead()
  }

  const toggle = async (schedule: Schedule): Promise<void> => {
    setBusyId(schedule.id)
    try {
      await invoke(CMD.scheduleToggle, schedule.id, !schedule.enabled)
    } finally {
      setBusyId(null)
    }
  }

  const runNow = async (schedule: Schedule): Promise<void> => {
    setBusyId(schedule.id)
    try {
      await invoke(CMD.scheduleRunNow, schedule.id)
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (schedule: Schedule): Promise<void> => {
    if (!window.confirm(`删除定时任务「${schedule.name}」？已产生的运行记录会保留。`)) return
    await invoke(CMD.scheduleDelete, schedule.id)
  }

  const preview = async (rule: ScheduleRule, validUntil: number | null): Promise<number[]> =>
    invoke<number[]>(CMD.schedulePreview, rule, validUntil)

  return (
    <main className="main">
      <header className="topbar">
        {props.topActions}
        <span className="doc-title">定时任务</span>
        <span style={{ flex: 1 }} />
        {props.trailActions}
      </header>

      <div className="scheduled-page">
        <div className="scheduled-toolbar">
          <div className="scheduled-tabs">
            <button className={`tab ${tab === 'schedules' ? 'active' : ''}`} onClick={() => setTab('schedules')}>
              定时任务
            </button>
            <button className={`tab ${tab === 'runs' ? 'active' : ''}`} onClick={() => setTab('runs')}>
              运行记录
              {props.unread > 0 && <span className="tab-badge">{props.unread > 99 ? '99+' : props.unread}</span>}
            </button>
          </div>
          <span className="grow" />
          <label className="scheduled-search">
            <Icon name="search" size={15} />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索定时任务" />
          </label>
          <button className="primary" onClick={openCreate}>
            <Icon name="plus" size={15} /> 新建
          </button>
        </div>

        {tab === 'schedules' ? (
          <>
            <div className="segmented">
              <button className={filter === 'all' ? 'active' : ''} onClick={() => setFilter('all')}>
                全部 ({counts.all})
              </button>
              <button className={filter === 'active' ? 'active' : ''} onClick={() => setFilter('active')}>
                进行中 ({counts.active})
              </button>
              <button className={filter === 'paused' ? 'active' : ''} onClick={() => setFilter('paused')}>
                已暂停 ({counts.paused})
              </button>
            </div>

            {visible.length === 0 ? (
              <div className="empty-state">
                <h2>还没有定时任务</h2>
                <p>到点自动新建会话并执行。新建后即使关闭窗口，下次打开也会按计划补跑（24 小时内）。</p>
                <button className="primary" onClick={openCreate}>
                  新建定时任务
                </button>
              </div>
            ) : (
              <div className="schedule-grid">
                {visible.map((schedule) => (
                  <ScheduleCard
                    key={schedule.id}
                    schedule={schedule}
                    now={now}
                    busy={busyId === schedule.id}
                    onRunNow={() => void runNow(schedule)}
                    onEdit={() => openEdit(schedule)}
                    onViewRuns={() => void viewRuns(schedule)}
                    onToggle={() => void toggle(schedule)}
                    onDelete={() => void remove(schedule)}
                  />
                ))}
              </div>
            )}
          </>
        ) : (
          <>
            {runScope && (
              <div className="run-scope">
                <span>
                  仅显示「{runScope.name}」的运行记录
                </span>
                <button
                  className="link-btn"
                  onClick={() => {
                    setRunScope(null)
                    void loadRuns()
                  }}
                >
                  显示全部
                </button>
              </div>
            )}
            <RunList runs={runs} schedules={props.schedules} onOpenTask={props.onOpenTask} />
          </>
        )}
      </div>

      {editorOpen && (
        <ScheduleEditor
          initial={editing}
          workspaces={props.workspaces}
          choices={props.choices}
          choicesError={props.choicesError}
          settings={props.settings}
          onModelsManaged={props.onModelsManaged}
          onNewWorkspace={props.onNewWorkspace}
          onPreview={preview}
          onClose={() => {
            setEditorOpen(false)
            setEditing(null)
          }}
          onSubmit={submit}
        />
      )}
    </main>
  )
}

function ScheduleCard(props: {
  schedule: Schedule
  now: number
  busy: boolean
  onRunNow: () => void
  onEdit: () => void
  onViewRuns: () => void
  onToggle: () => void
  onDelete: () => void
}): React.JSX.Element {
  const { schedule } = props
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  return (
    <div className={`schedule-card ${schedule.enabled ? '' : 'paused'}`}>
      <div className="schedule-card-head">
        <h3 className="schedule-card-title" title={schedule.name}>
          {schedule.name}
        </h3>
        <div className="schedule-card-actions">
          <button className="icon-btn" title="立即执行" disabled={props.busy} onClick={props.onRunNow}>
            <Icon name="bolt" size={15} />
          </button>
          <button className="icon-btn" title="编辑" onClick={props.onEdit}>
            <Icon name="pencil" size={15} />
          </button>
          <button
            ref={moreRef}
            className="icon-btn"
            title="更多"
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            onClick={() => {
              if (menu) {
                setMenu(null)
                return
              }
              const rect = moreRef.current?.getBoundingClientRect()
              if (rect) setMenu({ x: rect.right - 168, y: rect.bottom + 4 })
            }}
          >
            <Icon name="more" size={15} />
          </button>
          <button
            className={`switch ${schedule.enabled ? 'on' : ''}`}
            title={schedule.enabled ? '已启用，点击暂停' : '已暂停，点击启用'}
            disabled={props.busy}
            onClick={props.onToggle}
            aria-pressed={schedule.enabled}
          >
            <span />
          </button>
        </div>
      </div>
      <p className="schedule-card-instruction">{schedule.instruction}</p>
      <div className="schedule-card-foot">
        <span className="schedule-card-sched">
          <Icon name="clock" size={14} /> {describeRule(schedule.rule)}
        </span>
        <span className="schedule-card-next">
          {schedule.enabled ? describeCountdown(schedule.nextRunAt, props.now) : '已暂停'}
        </span>
      </div>

      {menu && (
        <>
          <div className="account-backdrop" onClick={() => setMenu(null)} />
          <div className="session-menu schedule-card-menu" role="menu" style={{ top: menu.y, left: menu.x }}>
            <button
              className="menu-row"
              role="menuitem"
              onClick={() => {
                setMenu(null)
                props.onViewRuns()
              }}
            >
              <span className="ico"><Icon name="clock" /></span>
              <span>查看运行记录</span>
            </button>
            <button
              className="menu-row danger"
              role="menuitem"
              onClick={() => {
                setMenu(null)
                props.onDelete()
              }}
            >
              <span className="ico"><Icon name="trash" /></span>
              <span>删除</span>
            </button>
          </div>
        </>
      )}
    </div>
  )
}

function RunList(props: {
  runs: ScheduleRun[]
  schedules: Schedule[]
  onOpenTask: (taskId: string) => void
}): React.JSX.Element {
  if (props.runs.length === 0) {
    return (
      <div className="empty-state">
        <h2>暂无运行记录</h2>
        <p>定时任务触发后会在这里留下结果；也可以点卡片上的「立即执行」手动跑一次。</p>
      </div>
    )
  }
  return (
    <div className="run-list">
      {props.runs.map((run) => (
        <button
          key={run.id}
          className={`run-row ${run.readAt === undefined ? 'unread' : ''}`}
          onClick={() => run.taskId && props.onOpenTask(run.taskId)}
          disabled={!run.taskId}
        >
          <span className={`run-status ${run.status}`}>{RUN_STATUS_LABEL[run.status]}</span>
          <span className="run-body">
            <span className="run-name">{run.scheduleName}</span>
            <span className="run-summary">
              {run.status === 'failed' || run.status === 'interrupted'
                ? run.error || '执行失败'
                : run.summary || (run.status === 'running' || run.status === 'waiting' ? '正在进行…' : '无输出摘要')}
            </span>
          </span>
          <span className="run-meta">
            <span>{formatRunTime(run.scheduledFor)}</span>
            {run.compensated && <span className="run-tag">补跑</span>}
          </span>
        </button>
      ))}
    </div>
  )
}