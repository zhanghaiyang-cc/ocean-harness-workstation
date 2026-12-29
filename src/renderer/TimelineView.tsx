import { useState } from 'react'
import type { PromptAttachment, PromptCapability, Task, TimelineEvent } from '../shared/types.ts'
import { innerBlock, normalizeToolContent } from '../shared/toolContent.ts'
import { groupToolRuns, toolRunRunning, toolRunsFoldedByText } from '../shared/timelineGroups.ts'
import { relativeTime, formatStamp } from './format.ts'
import { Icon } from './Icons.tsx'
import { BrandMark } from './BrandMark.tsx'
import { MarkdownDoc } from './MarkdownDoc.tsx'
import { ImageLightbox, ImageThumb } from './ImageAttachments.tsx'
import { FileCards } from './FileCards.tsx'

interface Props {
  task: Task | null
  events: TimelineEvent[]
  /** Live preview text from the streaming tap, shown until it is committed. */
  stream?: { text: string; thought: string } | null
  /**
   * Branch the session at this assistant reply. `null` means "from the end":
   * a cancelled or crashed turn has no committed reply to cut at, so the fork
   * starts at the session end. Rides the turn's closing line. Absent while the
   * task runs, which hides the affordance.
   */
  onBranchFrom?: (messageId: string | null) => void
  /**
   * Export the whole session trace; resolves to a summary line. This is a
   * session-level action, shown only on the final「任务结束」line. Absent
   * while the task runs.
   */
  onExport?: () => Promise<string>
  /** Copy a string (the user's message) to the system clipboard. */
  onCopy?: (text: string) => void
  /**
   * Edit a user message in place and resend it. `seq` locates the timeline row
   * so the main process can rewind the conversation to just before it.
   */
  onEditUserMessage?: (target: UserEditTarget) => Promise<void>
  /** Open a delivered file in the right-hand pane. */
  onOpenFile?: (path: string) => void
  /** Open a delivered file in a window of its own. */
  onDetachFile?: (path: string) => void
}

export interface UserEditTarget {
  /** Timeline seq of the user row being replaced. */
  seq: number
  text: string
  attachments: PromptAttachment[]
  /** Capabilities pinned on the original message; kept unless replaced. */
  capabilities: PromptCapability[]
}

export function TimelineView({
  task,
  events,
  stream,
  onBranchFrom,
  onExport,
  onCopy,
  onEditUserMessage,
  onOpenFile,
  onDetachFile,
}: Props): React.JSX.Element {
  if (!task) {
    return (
      <div className="empty-state">
        <h2>选择一个任务</h2>
        <p>从左侧选择任务查看过程，或点击「新任务」把活派给智能体。</p>
      </div>
    )
  }

  const liveText = stream?.text ?? ''
  const liveThought = stream?.thought ?? ''
  // Plan tasks drive their own turns through PlanService; editing a message
  // there would bypass the plan state machine, so hide the edit affordance.
  const editUserMessage =
    task.kind === 'plan' || task.kind === 'plan-role' ? undefined : onEditUserMessage
  const streaming = liveText.length > 0 || liveThought.length > 0
  const items = groupToolRuns(events)
  // The speaker header marks where the agent starts talking, so it sits above
  // the first agent output (below the user's bubbles) rather than the task top.
  const firstAgentIndex = items.findIndex(
    (item) => item.type === 'tools' || item.event.kind !== 'user',
  )
  // A run folds once the agent starts writing the answer after it: that text
  // is the signal the run is over. Reasoning never folds it — it is part of the
  // run. Until the answer lands a run stays open, even between calls (folding
  // on "no call running" made one block flap per call).
  const foldedRuns = toolRunsFoldedByText(items, liveText.length > 0)
  // While the agent reasons inside the open last run, that preview belongs in
  // the block with the calls rather than as a row of its own below it.
  const lastIndex = items.length - 1
  const thoughtInGroup =
    liveThought.length > 0 && lastIndex >= 0 && items[lastIndex].type === 'tools' && !foldedRuns[lastIndex]
  // A "turn" is one user message plus the agent work it triggers. Each turn is
  // closed on its own, so an earlier turn keeps its end line and actions even
  // after the user sends a new message. A turn closes when a later user row
  // follows it, or when the whole task has settled.
  const outputKinds = new Set(['assistant', 'thought', 'partial'])
  const settled =
    task.status === 'review' || task.status === 'accepted' || task.status === 'cancelled'
  const turnStarts: number[] = []
  items.forEach((item, index) => {
    if (item.type === 'event' && item.event.kind === 'user') turnStarts.push(index)
  })
  if (turnStarts.length === 0) turnStarts.push(0)
  const rowEndAt = (item: (typeof items)[number] | undefined): number | null => {
    if (!item) return null
    if (item.type === 'event') return item.event.at
    return item.events[item.events.length - 1]?.at ?? null
  }
  // A turn's closing line is「本轮结束」or「任务结束」. Both actions ride it so
  // they always sit in the same place, right under the message: branch forks at
  // the turn's last committed reply (from the end when that reply is missing,
  // e.g. a cancelled turn), export is session-level and only on the final line.
  const closeAfter = new Map<
    number,
    { at: number; cancelled: boolean; final: boolean; branch: string | null }
  >()
  turnStarts.forEach((start, turnIndex) => {
    const end = turnIndex + 1 < turnStarts.length ? turnStarts[turnIndex + 1] : items.length
    const isLastTurn = turnIndex === turnStarts.length - 1
    if (isLastTurn && !settled) return
    let lastOutput = -1
    for (let index = end - 1; index >= start; index -= 1) {
      const item = items[index]
      if (item.type === 'event' && outputKinds.has(item.event.kind)) {
        lastOutput = index
        break
      }
    }
    const last = lastOutput >= 0 ? items[lastOutput] : null
    const branch =
      last?.type === 'event' && last.event.kind === 'assistant' ? last.event.messageId : null
    const at = rowEndAt(items[end - 1])
    if (at !== null) {
      const final = isLastTurn
      const cancelled = final && task.status === 'cancelled'
      closeAfter.set(Math.max(start, end - 1), { at, cancelled, final, branch })
    }
  })

  return (
    <div className="timeline">
      {items.map((item, index) => {
        const close = closeAfter.get(index)
        return (
          <div className="timeline-item" key={item.type === 'tools' ? item.key : item.event.seq}>
            {index === firstAgentIndex && <Speaker />}
            {item.type === 'tools' ? (
              <ToolGroup
                events={item.events}
                folded={foldedRuns[index]}
                liveThought={thoughtInGroup && index === lastIndex ? liveThought : ''}
              />
            ) : (
              <Row
                event={item.event}
                cwd={task.cwd}
                onCopy={onCopy}
                onEditUserMessage={editUserMessage}
                onOpenFile={onOpenFile}
                onDetachFile={onDetachFile}
              />
            )}
            {close && (
              <EndLine
                at={close.at}
                cancelled={close.cancelled}
                final={close.final}
                branch={close.branch}
                onBranchFrom={onBranchFrom}
                onExport={close.final ? onExport : undefined}
              />
            )}
          </div>
        )
      })}
      {streaming && firstAgentIndex === -1 && <Speaker />}
      {/* Live preview: ACP commits a whole message at the end, so these rows
          carry the in-progress text/thought until that commit replaces them. */}
      {liveThought && !thoughtInGroup && <LiveThought text={liveThought} />}
      {liveText && <LiveAnswer text={liveText} cwd={task.cwd} onOpenFile={onOpenFile} />}
      {task.status === 'running' && !streaming && (
        <div className="row row-working">
          <span className="dot run" />
          <span className="small dim">正在执行…</span>
        </div>
      )}
      {events.length === 0 && task.status !== 'running' && !streaming && (
        <div className="empty-state" style={{ padding: '60px 20px' }}>
          <p>还没有消息，直接在下方输入框里说点什么。</p>
        </div>
      )}
    </div>
  )
}

/** Attachments already sent: images open in the same lightbox as the composer. */
function UserAttachments({ attachments }: { attachments: PromptAttachment[] }): React.JSX.Element {
  const images = attachments.filter((att) => att.kind === 'image')
  const [viewerIndex, setViewerIndex] = useState<number | null>(null)
  return (
    <div className="row-user-attachments">
      {attachments.map((att) =>
        att.kind === 'image' ? (
          <ImageThumb
            key={att.path}
            att={att}
            onOpen={() => setViewerIndex(images.findIndex((entry) => entry.path === att.path))}
          />
        ) : (
          <span className="attachment-chip" key={att.path} title={att.path}>
            <span className="attachment-icon">{att.kind === 'directory' ? '▤' : '▢'}</span>
            <span className="attachment-name">{att.name}</span>
          </span>
        ),
      )}
      {viewerIndex !== null && (
        <ImageLightbox
          images={images}
          index={viewerIndex}
          onChange={setViewerIndex}
          onClose={() => setViewerIndex(null)}
        />
      )}
    </div>
  )
}

/** One speaker header per task, rendered where the agent's first output begins. */
function Speaker(): React.JSX.Element {
  return (
    <div className="timeline-speaker">
      <BrandMark className="avatar" size={26} />
      <span className="who">WorkStation</span>
    </div>
  )
}

/** In-progress reasoning; same fold UI as a committed thought, always open. */
function LiveThought({ text }: { text: string }): React.JSX.Element {
  return (
    <div className="row row-thought streaming">
      <div className="link as-label">
        <span className="dot run" />
        <span>思考过程 · {text.length} 字</span>
        <span className="stream-tag">生成中</span>
      </div>
      <div className="row-body pre dim">{text}</div>
    </div>
  )
}

/** In-progress answer; same Markdown path as a committed assistant message. */
function LiveAnswer({
  text,
  cwd,
  onOpenFile,
}: {
  text: string
  cwd: string | null
  onOpenFile?: (path: string) => void
}): React.JSX.Element {
  return (
    <div className="row row-assistant streaming">
      <div className="row-body markdown">
        <MarkdownDoc cwd={cwd} onOpenFile={onOpenFile}>{text}</MarkdownDoc>
        <span className="stream-tag">生成中</span>
      </div>
    </div>
  )
}

/**
 * One turn's closing line:「本轮结束」or「任务结束」plus its time. The turn's
 * actions (branch from here, and — on the final line — trace export) float in
 * the gap right under the message, revealed on hover, so they land in the same
 * spot whether the turn ends on a reply or on a tool run.
 */
function EndLine({
  at,
  cancelled,
  final,
  branch,
  onBranchFrom,
  onExport,
}: {
  at: number
  cancelled: boolean
  final: boolean
  /** Fork target: last committed reply id, or null to fork from the end. */
  branch: string | null
  onBranchFrom?: (messageId: string | null) => void
  onExport?: () => Promise<string>
}): React.JSX.Element {
  const [exporting, setExporting] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const showBranch = onBranchFrom !== undefined
  const showExport = onExport !== undefined
  return (
    <div className="turn-end">
      <div className="timeline-ended">
        <span className="timeline-ended-rule" />
        <span className="timeline-ended-label">
          {cancelled ? '已取消' : final ? '任务结束' : '本轮结束'} · {formatStamp(at)}
        </span>
        <span className="timeline-ended-rule" />
      </div>
      {(showBranch || showExport) && (
        <div className="turn-actions">
          {showBranch && (
            <button
              className="icon-btn row-branch-btn"
              data-tip="从这里新建任务"
              aria-label="从这里新建任务"
              onClick={() => onBranchFrom?.(branch)}
            >
              <Icon name="branch" size={16} />
            </button>
          )}
          {showExport && (
            <button
              className="icon-btn row-branch-btn"
              data-tip="导出trace"
              aria-label="导出trace"
              disabled={exporting}
              onClick={async () => {
                setNote(null)
                setExporting(true)
                try {
                  setNote(await onExport?.())
                } catch (error) {
                  setNote(error instanceof Error ? error.message : String(error))
                } finally {
                  setExporting(false)
                }
              }}
            >
              <Icon name="download" size={16} />
            </button>
          )}
        </div>
      )}
      {note && <div className="timeline-end-note">{note}</div>}
    </div>
  )
}

function Row({
  event,
  cwd,
  onCopy,
  onEditUserMessage,
  onOpenFile,
  onDetachFile,
}: {
  event: TimelineEvent
  /** Base relative artifact links in this session resolve against. */
  cwd: string | null
  onCopy?: (text: string) => void
  onEditUserMessage?: (target: UserEditTarget) => Promise<void>
  onOpenFile?: (path: string) => void
  onDetachFile?: (path: string) => void
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  // Inline edit of a user message: local draft + busy flag while the resend
  // rewinds the session and prompts again.
  const [editing, setEditing] = useState(false)
  const [editText, setEditText] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)

  switch (event.kind) {
    case 'deliverables':
      return (
        <div className="row row-deliverables">
          <FileCards
            files={event.files}
            source={event.source}
            onOpen={(path) => onOpenFile?.(path)}
            onDetach={(path) => onDetachFile?.(path)}
          />
        </div>
      )
    case 'tool':
      return <ToolRow event={event} />
    case 'user': {
      const attachments = event.attachments ?? []
      const capabilities = event.capabilities ?? []
      const canEdit = onEditUserMessage !== undefined && event.text.length > 0
      const startEdit = (): void => {
        setEditText(event.text)
        setEditError(null)
        setEditing(true)
      }
      const submitEdit = async (): Promise<void> => {
        const next = editText.trim()
        if (!onEditUserMessage) return
        if (!next && attachments.length === 0) {
          setEditError('消息不能为空')
          return
        }
        setEditBusy(true)
        setEditError(null)
        try {
          await onEditUserMessage({ seq: event.seq, text: next, attachments, capabilities })
          setEditing(false)
        } catch (error) {
          setEditError(error instanceof Error ? error.message : String(error))
        } finally {
          setEditBusy(false)
        }
      }
      return (
        <div className={`row-user-wrap ${editing ? 'editing' : ''}`}>
          {editing ? (
            <div className="row-user-edit">
              <textarea
                className="row-user-edit-input"
                value={editText}
                autoFocus
                disabled={editBusy}
                rows={Math.min(10, Math.max(2, editText.split('\n').length))}
                onChange={(e) => setEditText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    if (!editBusy) setEditing(false)
                  } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault()
                    void submitEdit()
                  }
                }}
              />
              {attachments.length > 0 && (
                <div className="row-user-edit-attachments">
                  <UserAttachments attachments={attachments} />
                </div>
              )}
              <div className="row-user-edit-actions">
                {editError && <span className="row-user-edit-error">{editError}</span>}
                <span className="dim small">编辑后将从此处重新开始对话</span>
                <span style={{ flex: 1 }} />
                <button className="outline small" disabled={editBusy} onClick={() => setEditing(false)}>
                  取消
                </button>
                <button className="primary small" disabled={editBusy} onClick={() => void submitEdit()}>
                  {editBusy ? '发送中…' : '发送'}
                </button>
              </div>
            </div>
          ) : (
            <div className="row-user pre">
              {capabilities.length > 0 && (
                <div className="row-user-capabilities">
                  {capabilities.map((item) => (
                    <span
                      key={`${item.kind}:${item.id}`}
                      className={`capability-chip ${item.kind}`}
                      title={item.description || item.name}
                    >
                      <Icon name={item.kind === 'skill' ? 'assistant' : 'tools'} size={12} />
                      <span className="capability-chip-name">{item.name}</span>
                    </span>
                  ))}
                </div>
              )}
              {event.text}
              {attachments.length > 0 && <UserAttachments attachments={attachments} />}
            </div>
          )}
          {!editing && (
            <div className="row-user-actions">
              {onCopy && event.text.length > 0 && (
                <button
                  className="icon-btn row-branch-btn"
                  title="复制这条消息"
                  aria-label="复制"
                  onClick={() => onCopy(event.text)}
                >
                  <Icon name="copy" size={16} />
                </button>
              )}
              {canEdit && (
                <button
                  className="icon-btn row-branch-btn"
                  title="编辑这条消息，保存后从这里重新发送"
                  aria-label="编辑"
                  onClick={startEdit}
                >
                  <Icon name="pencil" size={16} />
                </button>
              )}
              <span className="row-stamp">{formatStamp(event.at)}</span>
            </div>
          )}
        </div>
      )
    }

    case 'assistant':
      return (
        <div className="row row-assistant">
          <div className="row-body markdown">
            <MarkdownDoc cwd={cwd} onOpenFile={onOpenFile}>{event.text}</MarkdownDoc>
          </div>
        </div>
      )

    case 'thought':
      return (
        <div className="row row-thought">
          <button className="link" onClick={() => setOpen(!open)}>
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} /> 思考过程 · {event.text.length} 字
          </button>
          {open && <div className="row-body pre dim">{event.text}</div>}
        </div>
      )

    case 'usage':
      // Occupancy is shown once, under the composer; repeating it in the
      // timeline adds a row per turn without adding information.
      return null

    case 'config':
      return (
        <div className="row row-config">
          <span className="dim small">
            配置 ·{' '}
            {event.configOptions
              .map((opt) => `${opt.name}=${prettyValue(opt.id, opt.currentValue)}`)
              .join(' · ')}
          </span>
        </div>
      )

    case 'approval':
      return (
        <div className={`row row-approval ${event.approval.outcome}`}>
          <span className={`dot ${event.approval.outcome === 'pending' ? 'warn' : event.approval.outcome === 'allow-once' ? 'ok' : 'err'}`} />
          <span className="small">
            {' '}
            审批：{event.approval.title} ·{' '}
            {event.approval.outcome === 'pending'
              ? '等待你的决定'
              : event.approval.outcome === 'allow-once'
                ? '已允许'
                : event.approval.outcome === 'expired'
                  ? '已超时'
                  : '已拒绝'}
          </span>
        </div>
      )

    case 'marker':
      return (
        <div className={`row row-marker marker-${event.level}`}>
          <span className="small">{event.text}</span>
          <span className="dim small"> · {relativeTime(event.at)}</span>
          {event.detail && (
            <details className="small">
              <summary>错误详情</summary>
              <div style={{ overflowWrap: 'anywhere' }}>{event.detail}</div>
            </details>
          )}
        </div>
      )

    case 'partial':
      return (
        <div className="row row-assistant row-partial">
          <div className="row-body markdown">
            <MarkdownDoc cwd={cwd} onOpenFile={onOpenFile}>{event.text}</MarkdownDoc>
          </div>
          <div className="row-partial-note dim small">以上回答未完成，本轮已中断</div>
        </div>
      )

    default:
      return null
  }
}

function statusLabel(status: 'in_progress' | 'completed' | 'failed'): string {
  return status === 'in_progress' ? '执行中' : status === 'completed' ? '完成' : '失败'
}

/** One tool call: a one-line header, expanded only while the call is running. */
function ToolRow({ event }: { event: TimelineEvent & { kind: 'tool' } }): React.JSX.Element {
  // Derived from status instead of seeded once: when the call settles the row
  // folds itself, leaving only the call that is still running open. A manual
  // toggle wins from then on (override), so the user can still inspect output.
  const [override, setOverride] = useState<boolean | null>(null)
  const open = override ?? event.status === 'in_progress'
  const summary = toolSummary(event.rawInput, event.content)
  return (
    <div className={`row row-tool tool-${event.status}`}>
      <button className="link" onClick={() => setOverride(!open)}>
        <span className={`dot ${event.status === 'completed' ? 'ok' : event.status === 'failed' ? 'err' : 'warn'}`} />
        <span className="mono"> {event.title}</span>
        <span className="dim"> · {statusLabel(event.status)}</span>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
      </button>
      {!open && summary && <div className="tool-summary mono">{summary}</div>}
      {open && <ToolBody event={event} />}
    </div>
  )
}

function ToolBody({ event }: { event: TimelineEvent & { kind: 'tool' } }): React.JSX.Element {
  return (
    <div className="row-body mono small">
      {event.rawInput !== undefined && (
        <>
          <div className="dim">入参</div>
          <pre>{safeJson(event.rawInput)}</pre>
        </>
      )}
      {event.content !== undefined && (
        <>
          <div className="dim">结果</div>
          <ToolResult content={event.content} />
        </>
      )}
    </div>
  )
}

/**
 * A run of work as one「执行工具 N 次」block: the calls plus the reasoning
 * between them. It stays open while it is the agent's live work, and folds as
 * soon as the answer shows up after it — that answer is what ends the run. A
 * manual toggle wins after that.
 */
function ToolGroup({
  events,
  folded,
  liveThought = '',
}: {
  events: TimelineEvent[]
  folded: boolean
  /** Streaming reasoning that belongs inside this open run. */
  liveThought?: string
}): React.JSX.Element {
  const running = toolRunRunning(events)
  const [override, setOverride] = useState<boolean | null>(null)
  const open = override ?? !folded
  const count = events.filter((event) => event.kind === 'tool').length
  return (
    <div className="row row-toolgroup">
      <button className="tool-group-head" onClick={() => setOverride(!open)}>
        <span className={`tool-group-caret ${open ? 'open' : ''}`}><Icon name="chevron-right" size={14} /></span>
        <span className="tool-group-title">
          执行工具 {count} 次
          {running && <span className="tool-group-live"> · 运行中</span>}
        </span>
      </button>
      {open && (
        <div className="tool-group-list">
          {events.map((event) =>
            event.kind === 'tool' ? (
              <ToolRow key={event.seq} event={event} />
            ) : event.kind === 'thought' ? (
              <GroupThought key={event.seq} text={event.text} />
            ) : null,
          )}
          {liveThought && <LiveGroupThought text={liveThought} />}
        </div>
      )}
    </div>
  )
}

/** Reasoning inside a run, folded to one line until the user opens it. */
function GroupThought({ text }: { text: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="row-toolthought">
      <button className="link" onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} /> 思考过程 · {text.length} 字
      </button>
      {open && <div className="row-body pre dim">{text}</div>}
    </div>
  )
}

/** The still-streaming reasoning inside an open run: always expanded. */
function LiveGroupThought({ text }: { text: string }): React.JSX.Element {
  return (
    <div className="row-toolthought streaming">
      <div className="link as-label">
        <span className="dot run" />
        <span>思考过程 · {text.length} 字</span>
        <span className="stream-tag">生成中</span>
      </div>
      <div className="row-body pre dim">{text}</div>
    </div>
  )
}

function safeJson(value: unknown): string {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** Long tool output is folded to this many lines until the user expands it. */
const RESULT_LINE_LIMIT = 20

/**
 * One tool result, block by block: images render as pictures instead of a wall
 * of base64, text folds past a line limit, anything else stays inspectable.
 */
function ToolResult({ content }: { content: unknown }): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const items = normalizeToolContent(content)
  if (items.length === 0) return <pre>{safeJson(content)}</pre>

  return (
    <>
      {items.map((item, index) => {
        const block = innerBlock(item)
        if (block?.type === 'image') {
          return (
            <img
              key={index}
              className="tool-shot"
              src={`data:${block.mimeType};base64,${block.data}`}
              alt="智能体截图"
            />
          )
        }
        if (block?.type === 'text') {
          const lines = block.text.split('\n')
          const folded = !expanded && lines.length > RESULT_LINE_LIMIT
          return (
            <div key={index}>
              <pre>{folded ? lines.slice(0, RESULT_LINE_LIMIT).join('\n') : block.text}</pre>
              {lines.length > RESULT_LINE_LIMIT && (
                <button className="link tool-more" onClick={() => setExpanded(!expanded)}>
                  {expanded ? '收起' : `展开全部 ${lines.length} 行`}
                </button>
              )}
            </div>
          )
        }
        return <pre key={index}>{safeJson(item)}</pre>
      })}
    </>
  )
}

/**
 * A one-line gist of what a tool call did: its command or first input field,
 * paired with the first line of its result. Keeps the collapsed row readable
 * without expanding the full payload.
 */
function toolSummary(rawInput: unknown, content: unknown): string | null {
  const input = firstFieldOf(rawInput)
  const result = resultTextOf(content)
  const parts = [input, result].filter((part): part is string => Boolean(part))
  return parts.length > 0 ? parts.join('  →  ') : null
}

function firstFieldOf(rawInput: unknown): string | null {
  if (rawInput === undefined || rawInput === null) return null
  if (typeof rawInput === 'string') return clip(rawInput)
  if (typeof rawInput === 'object') {
    const record = rawInput as Record<string, unknown>
    for (const key of ['command', 'path', 'file_path', 'url', 'query', 'pattern', 'name']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return clip(value)
    }
    for (const value of Object.values(record)) {
      if (typeof value === 'string' && value.trim()) return clip(value)
    }
  }
  return clip(safeJson(rawInput))
}

/** Tool results arrive as ACP content blocks; pull the first text block. */
function resultTextOf(content: unknown): string | null {
  if (content === undefined || content === null) return null
  if (typeof content === 'string') return clip(content)
  if (Array.isArray(content)) {
    for (const block of content) {
      const text = resultTextOf(block)
      if (text) return text
    }
    return null
  }
  if (typeof content === 'object') {
    const record = content as { text?: unknown; content?: unknown }
    if (typeof record.text === 'string' && record.text.trim()) return clip(record.text)
    if (record.content !== undefined) return resultTextOf(record.content)
  }
  return null
}

function clip(text: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > 120 ? `${line.slice(0, 120)}…` : line
}

function prettyValue(id: string, value: string): string {
  if (id === 'model') {
    try {
      const parsed = JSON.parse(value) as string[]
      return `${parsed[0]}/${parsed[1]}`
    } catch {
      return value
    }
  }
  return value
}