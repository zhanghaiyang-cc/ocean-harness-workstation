import { useEffect, useState } from 'react'
import type { ApprovalRecord, Task, TimelineEvent } from '../shared/types.ts'
import { decideApproval, invoke, CMD } from './store.ts'
import { Icon } from './Icons.tsx'

interface Props {
  task: Task
  events: TimelineEvent[]
  approvals: ApprovalRecord[]
  onClose: () => void
}

type Tab = 'tools' | 'approvals' | 'session'

/**
 * The "process" drawer: everything about how the task ran, as opposed to the
 * chat-shaped timeline. It answers "what did it actually touch" and "where did
 * it stop", which is the reviewable work record the user asked for.
 */
export function ProcessDrawer({ task, events, approvals, onClose }: Props): React.JSX.Element {
  const [tab, setTab] = useState<Tab>(approvals.length > 0 ? 'approvals' : 'tools')
  const tools = events.filter((event) => event.kind === 'tool')

  return (
    <aside className="drawer">
      <div className="drawer-head">
        <div className="tabs">
          <TabButton active={tab === 'tools'} onClick={() => setTab('tools')}>
            工具 {tools.length > 0 && <span className="dim">({tools.length})</span>}
          </TabButton>
          <TabButton active={tab === 'approvals'} onClick={() => setTab('approvals')}>
            审批 {approvals.length > 0 && <span className="warn-dot">{approvals.length}</span>}
          </TabButton>
          <TabButton active={tab === 'session'} onClick={() => setTab('session')}>
            会话
          </TabButton>
        </div>
        <button className="ghost small" onClick={onClose} title="收起">
          <Icon name="close" size={16} />
        </button>
      </div>

      <div className="drawer-body">
        {tab === 'tools' && <ToolsTab tools={tools} />}
        {tab === 'approvals' && <ApprovalsTab approvals={approvals} />}
        {tab === 'session' && <SessionTab task={task} />}
      </div>
    </aside>
  )
}

function TabButton(props: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <button className={`tab ${props.active ? 'active' : ''}`} onClick={props.onClick}>
      {props.children}
    </button>
  )
}

function ToolsTab({ tools }: { tools: TimelineEvent[] }): React.JSX.Element {
  if (tools.length === 0) {
    return <p className="dim small pad">还没有工具调用。</p>
  }
  return (
    <div className="tool-list">
      {tools.map((event) => {
        if (event.kind !== 'tool') return null
        return (
          <div key={event.seq} className={`tool-item tool-${event.status}`}>
            <div className="tool-line">
              <span className={`dot ${event.status === 'completed' ? 'ok' : event.status === 'failed' ? 'err' : 'warn'}`} />
              <span className="mono">{event.title}</span>
              <span className="dim small">
                {event.status === 'completed' ? '完成' : event.status === 'failed' ? '失败' : '执行中'}
              </span>
            </div>
            {event.rawInput !== undefined && <pre className="small">{safeJson(event.rawInput)}</pre>}
            {event.content !== undefined && <pre className="small dim">{safeJson(event.content)}</pre>}
          </div>
        )
      })}
    </div>
  )
}

function ApprovalsTab({ approvals }: { approvals: ApprovalRecord[] }): React.JSX.Element {
  if (approvals.length === 0) {
    return <p className="dim small pad">没有待处理的审批。</p>
  }
  return (
    <div className="approval-list">
      {approvals.map((approval) => (
        <div key={approval.id} className="approval-card">
          <div className="approval-title">
            {approval.title}
            {approval.expiresAt && (
              <span className="dim small">
                {' '}
                · {Math.max(0, Math.ceil((approval.expiresAt - Date.now()) / 60000))} 分钟后自动拒绝
              </span>
            )}
          </div>
          {approval.rawInput !== undefined && <pre className="small">{safeJson(approval.rawInput)}</pre>}
          <div className="actions">
            <button
              className="primary small"
              onClick={() => void decideApproval(approval.id, 'allow-once')}
            >
              允许一次
            </button>
            <button className="small" onClick={() => void decideApproval(approval.id, 'reject-once')}>
              拒绝
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

function SessionTab({ task }: { task: Task }): React.JSX.Element {
  const [logDir, setLogDir] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void invoke<string | null>(CMD.sessionLogDir, task.id).then((dir) => {
      if (alive) setLogDir(dir)
    })
    return () => {
      alive = false
    }
  }, [task.id, task.sessionId])

  return (
    <dl className="kv">
      <dt>会话 ID</dt>
      <dd className="mono small">{task.sessionId ?? '（尚未建立）'}</dd>
      <dt>工作目录</dt>
      <dd className="mono small">{task.cwd}</dd>
      <dt>尝试次数</dt>
      <dd className="small">{task.attempt}</dd>
      <dt>模型</dt>
      <dd className="mono small">{task.model ? `${task.model.provider}/${task.model.model}` : '继承默认'}</dd>
      {task.lastError && (
        <>
          <dt>最近错误</dt>
          <dd className="small err-text">{task.lastError}</dd>
        </>
      )}
      <dt>会话日志</dt>
      <dd className="mono small">{logDir ?? '（尚未生成）'}</dd>
      <dt>操作</dt>
      <dd className="actions">
        <button
          className="small"
          disabled={!logDir}
          onClick={() => logDir && void invoke(CMD.revealPath, logDir)}
          title="在文件管理器中打开会话日志目录"
        >
          打开日志目录
        </button>
        <button className="small" onClick={() => void invoke(CMD.revealPath, task.cwd)}>
          打开工作目录
        </button>
      </dd>
    </dl>
  )
}

function safeJson(value: unknown): string {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}