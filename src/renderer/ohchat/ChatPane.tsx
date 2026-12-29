/**
 * The chat side of OhChat: history + the live run, composer with attachments.
 * History comes from /sessions/{id}/messages; the live turn is assembled from
 * forwarded SSE frames and replaced by the persisted page once the run ends.
 */
import { useEffect, useRef, useState } from 'react'
import { CMD, invoke } from '../store.ts'
import { MarkdownDoc } from '../MarkdownDoc.tsx'
import { Icon } from '../Icons.tsx'
import type {
  OhChatMessage,
  OhChatRevealItem,
  OhChatRole,
  OhChatRunEvent,
  OhChatUploaded,
} from '../../shared/ohchat.ts'
import { AttachmentList, OhChatMarkdownImage } from './media.tsx'

export interface LiveSegment {
  segmentId: string
  text: string
  committed: boolean
}

export interface LiveStep {
  stepKey: string
  title: string
  status: string
  summary: string
}

export interface LiveTurn {
  runId: string
  segments: LiveSegment[]
  steps: LiveStep[]
  thoughts: string[]
  statusText: string
  error: string | null
  finished: boolean
  stopped: boolean
}

export function emptyLiveTurn(runId: string): LiveTurn {
  return { runId, segments: [], steps: [], thoughts: [], statusText: '', error: null, finished: false, stopped: false }
}

/** Fold one SSE frame into the live turn (pure, so it can be unit-tested). */
export function applyLiveFrame(turn: LiveTurn, frame: OhChatRunEvent): LiveTurn {
  const data = frame.data
  const next: LiveTurn = {
    ...turn,
    segments: [...turn.segments],
    steps: [...turn.steps],
    thoughts: [...turn.thoughts],
  }
  switch (frame.event) {
    case 'status':
      next.statusText = typeof data.message === 'string' ? data.message : ''
      break
    case 'delta': {
      const segmentId = String(data.segmentId ?? '')
      const text = String(data.text ?? '')
      const hit = next.segments.find((segment) => segment.segmentId === segmentId && !segment.committed)
      if (hit) hit.text += text
      else next.segments.push({ segmentId, text, committed: false })
      break
    }
    case 'message': {
      const segmentId = String(data.segmentId ?? '')
      const content = String(data.content ?? '')
      const hit = next.segments.find((segment) => segment.segmentId === segmentId)
      if (hit) {
        hit.text = content
        hit.committed = true
      } else {
        next.segments.push({ segmentId, text: content, committed: true })
      }
      break
    }
    case 'step': {
      const stepKey = String(data.stepKey ?? '')
      const step: LiveStep = {
        stepKey,
        title: String(data.title ?? ''),
        status: String(data.status ?? ''),
        summary: String(data.summary ?? ''),
      }
      const index = next.steps.findIndex((item) => item.stepKey === stepKey && stepKey !== '')
      if (index >= 0) next.steps[index] = step
      else next.steps.push(step)
      break
    }
    case 'thinking': {
      const text = String(data.text ?? '')
      if (text && data.suppressed !== true) next.thoughts.push(text)
      break
    }
    case 'error':
      next.error = String(data.message ?? '本轮执行失败')
      next.finished = true
      break
    case 'done':
      next.finished = true
      next.stopped = data.status === 'aborted'
      break
  }
  return next
}

const VAULT_TOKEN = /<(IDCARD|PHONENUM|BANKCARD|NAME|ADDR):([A-Za-z0-9_-]+)>/g

/** Split text into plain parts and clickable vault tokens. */
function VaultText({
  text,
  revealed,
  onReveal,
}: {
  text: string
  revealed: Map<string, OhChatRevealItem>
  onReveal: (vaultId: string) => void
}): React.JSX.Element {
  const parts: React.ReactNode[] = []
  let last = 0
  for (const match of text.matchAll(VAULT_TOKEN)) {
    const index = match.index ?? 0
    if (index > last) parts.push(text.slice(last, index))
    const vaultId = match[2]
    const hit = revealed.get(vaultId)
    parts.push(
      <button
        key={`${vaultId}-${index}`}
        className="ohchat-vault-token"
        title={hit?.revealed ? '已揭示' : '点击揭示明文'}
        onClick={() => onReveal(vaultId)}
      >
        {hit ? (hit.revealed ? hit.value : hit.mask || '******') : '••••••'}
      </button>,
    )
    last = index + match[0].length
  }
  if (last < text.length) parts.push(text.slice(last))
  return <>{parts}</>
}

function hasVaultToken(text: string): boolean {
  VAULT_TOKEN.lastIndex = 0
  return VAULT_TOKEN.test(text)
}

const THINKING_OPEN_KEY = 'ohchat.thinkingOpen'

/** null until the user first toggles: streaming blocks open by default. */
function readThinkingPreference(): boolean | null {
  try {
    const raw = localStorage.getItem(THINKING_OPEN_KEY)
    if (raw === '1') return true
    if (raw === '0') return false
  } catch {
    /* storage unavailable: fall back to the default */
  }
  return null
}

function saveThinkingPreference(open: boolean): void {
  try {
    localStorage.setItem(THINKING_OPEN_KEY, open ? '1' : '0')
  } catch {
    /* storage unavailable: the in-memory preference still applies */
  }
}

function ThinkingBlock({
  steps,
  thoughts,
  open,
  onToggle,
}: {
  steps: LiveStep[]
  thoughts: string[]
  open: boolean
  onToggle: (open: boolean) => void
}): React.JSX.Element | null {
  if (steps.length === 0 && thoughts.length === 0) return null
  return (
    <details
      className="ohchat-thinking"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open
        if (next !== open) onToggle(next)
      }}
    >
      <summary>思考与执行过程（{steps.length} 步）</summary>
      <div className="inner">
        {steps.map((step, index) => (
          <div key={index} className="ohchat-step">
            <span className={`dot ${step.status === 'error' ? 'error' : ''}`} />
            <span>
              {step.title || step.stepKey}
              {step.summary ? ` · ${step.summary}` : ''}
            </span>
          </div>
        ))}
        {thoughts.length > 0 && <div className="ohchat-thought">{thoughts.join('')}</div>}
      </div>
    </details>
  )
}

function MessageBody({
  content,
  revealed,
  onReveal,
}: {
  content: string
  revealed: Map<string, OhChatRevealItem>
  onReveal: (vaultId: string) => void
}): React.JSX.Element {
  if (hasVaultToken(content)) {
    return (
      <div style={{ whiteSpace: 'pre-wrap' }}>
        <VaultText text={content} revealed={revealed} onReveal={onReveal} />
      </div>
    )
  }
  return <MarkdownDoc renderImage={OhChatMarkdownImage}>{content}</MarkdownDoc>
}

interface Props {
  sessionId: string | null
  title: string
  agentName: string
  roleName: string
  role: OhChatRole | null
  messages: OhChatMessage[]
  hasMore: boolean
  loadingMore: boolean
  onLoadMore: () => void
  live: LiveTurn | null
  pendingUserText: string | null
  connState: string | null
  running: boolean
  draft: string
  onDraftChange: (value: string) => void
  onSend: (text: string, attachments: OhChatUploaded[]) => Promise<void>
  /** Edit the stopped last user message in place and resend it. */
  onEditMessage: (messageId: number, text: string) => Promise<void>
  onCancel: () => void
  onZoom: (dataUrl: string) => void
}

export function ChatPane(props: Props): React.JSX.Element {
  const { live, running, draft } = props
  const [attachments, setAttachments] = useState<OhChatUploaded[]>([])
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [revealed, setRevealed] = useState<Map<string, OhChatRevealItem>>(() => new Map())
  const [thinkingOpen, setThinkingOpenState] = useState<boolean | null>(readThinkingPreference)
  const [thinkingOverrides, setThinkingOverrides] = useState<Map<string, boolean>>(() => new Map())
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editText, setEditText] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)

  // A manual toggle is remembered per block and becomes the default for later
  // streaming blocks, so collapsing once keeps later replies folded too.
  const setThinkingOpen = (key: string, open: boolean): void => {
    setThinkingOverrides((prev) => {
      if (prev.get(key) === open) return prev
      const next = new Map(prev)
      next.set(key, open)
      return next
    })
    setThinkingOpenState(open)
    saveThinkingPreference(open)
  }

  const reveal = (vaultId: string): void => {
    if (revealed.has(vaultId)) return
    void invoke<OhChatRevealItem[]>(CMD.ohchatReveal, [vaultId])
      .then((items) => {
        setRevealed((prev) => {
          const next = new Map(prev)
          for (const item of items) next.set(item.vaultId, item)
          return next
        })
      })
      .catch(() => undefined)
  }

  useEffect(() => {
    setRevealed(new Map())
    setAttachments([])
    setSendError(null)
    setEditingId(null)
    setEditError(null)
    stickToBottom.current = true
  }, [props.sessionId])

  const liveText = live?.segments.map((segment) => segment.text).join('\n\n') ?? ''
  useEffect(() => {
    const node = scrollRef.current
    if (node && stickToBottom.current) node.scrollTop = node.scrollHeight
  }, [props.messages, liveText, live?.steps.length, live?.thoughts.length, props.pendingUserText])

  const onScroll = (): void => {
    const node = scrollRef.current
    if (!node) return
    stickToBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 60
  }

  const send = async (): Promise<void> => {
    const text = draft.trim()
    if ((!text && attachments.length === 0) || sending || running) return
    setSending(true)
    setSendError(null)
    try {
      await props.onSend(text, attachments)
      setAttachments([])
      stickToBottom.current = true
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error))
    } finally {
      setSending(false)
    }
  }

  const pickFiles = async (): Promise<void> => {
    try {
      const uploaded = await invoke<OhChatUploaded[]>(CMD.ohchatUpload)
      if (uploaded.length > 0) setAttachments((prev) => [...prev, ...uploaded])
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error))
    }
  }

  const copyMessage = (text: string): void => {
    void invoke(CMD.copyText, text)
  }

  const startEdit = (message: OhChatMessage): void => {
    setEditingId(message.messageId)
    setEditText(message.content)
    setEditError(null)
  }

  const cancelEdit = (): void => {
    if (editBusy) return
    setEditingId(null)
    setEditError(null)
  }

  const submitEdit = async (): Promise<void> => {
    if (editingId === null || editBusy || running) return
    const next = editText.trim()
    if (!next) {
      setEditError('消息不能为空')
      return
    }
    setEditBusy(true)
    setEditError(null)
    try {
      await props.onEditMessage(editingId, next)
      setEditingId(null)
    } catch (error) {
      setEditError(error instanceof Error ? error.message : String(error))
    } finally {
      setEditBusy(false)
    }
  }

  const lastMessage = props.messages[props.messages.length - 1]
  // Only the last, still unanswered user message whose run was manually
  // stopped can be edited in place.
  const stoppedMessageId =
    lastMessage &&
    lastMessage.role === 'user' &&
    !running &&
    lastMessage.runStatus === 'aborted'
      ? lastMessage.messageId
      : null
  const showPending =
    Boolean(props.pendingUserText) &&
    !(lastMessage && lastMessage.role === 'user' && lastMessage.content === props.pendingUserText)
  const empty = props.messages.length === 0 && !live && !showPending
  const headTitle = props.title || '新会话'
  const sub = [props.agentName, props.roleName].filter(Boolean).join(' · ')

  return (
    <div className="ohchat-chat">
      <div className="ohchat-chat-head">
        <span className="title">{headTitle}</span>
        {sub && <span className="sub">{sub}</span>}
        <span className="spacer" />
        {props.connState === 'reconnecting' && <span className="ohchat-conn">连接中断，正在续传…</span>}
      </div>

      <div className="ohchat-timeline" ref={scrollRef} onScroll={onScroll}>
        {props.hasMore && (
          <button className="ohchat-load-more" disabled={props.loadingMore} onClick={props.onLoadMore}>
            {props.loadingMore ? '加载中…' : '加载更早的消息'}
          </button>
        )}
        {empty && (
          <div className="ohchat-welcome">
            <span className="big">OhChat</span>
            <span>选择左侧会话继续聊天，或点 + 开始新会话</span>
            {props.role?.welcomeMessage && <span className="role-welcome">{props.role.welcomeMessage}</span>}
          </div>
        )}
        {props.messages.map((message) => {
          const stopped = message.role === 'user' && message.messageId === stoppedMessageId
          const editing = stopped && editingId === message.messageId
          return (
            <div key={message.messageId} className={`ohchat-msg ${message.role === 'user' ? 'user' : 'assistant'}`}>
              {message.role !== 'user' && message.displayTrace && (
                <ThinkingBlock
                  steps={(message.displayTrace.steps ?? []).map((step) => ({
                    stepKey: String(step.stepKey ?? ''),
                    title: String(step.title ?? ''),
                    status: String(step.status ?? ''),
                    summary: String(step.summary ?? ''),
                  }))}
                  thoughts={(message.displayTrace.thinking ?? []).map((item) => String(item.text ?? ''))}
                  open={thinkingOverrides.get(`m-${message.messageId}`) ?? false}
                  onToggle={(open) => setThinkingOpen(`m-${message.messageId}`, open)}
                />
              )}
              {message.attachments.length > 0 && (
                <AttachmentList attachments={message.attachments} onZoom={props.onZoom} />
              )}
              {editing ? (
                <div className="ohchat-edit">
                  <textarea
                    className="ohchat-edit-input"
                    value={editText}
                    autoFocus
                    disabled={editBusy}
                    rows={Math.min(8, Math.max(2, editText.split('\n').length))}
                    onChange={(event) => setEditText(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelEdit()
                      } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault()
                        void submitEdit()
                      }
                    }}
                  />
                  <div className="ohchat-edit-actions">
                    {editError && <span className="ohchat-edit-error">{editError}</span>}
                    <span className="dim small">修改后将重新发送这条消息</span>
                    <span className="spacer" />
                    <button className="outline small" disabled={editBusy} onClick={cancelEdit}>
                      取消
                    </button>
                    <button className="primary small" disabled={editBusy} onClick={() => void submitEdit()}>
                      {editBusy ? '发送中…' : '发送'}
                    </button>
                  </div>
                </div>
              ) : (
                message.content && (
                  <div className="bubble">
                    <MessageBody content={message.content} revealed={revealed} onReveal={reveal} />
                  </div>
                )
              )}
              {stopped && !editing && (
                <>
                  <span className="dim small ohchat-stopped">已手动停止生成</span>
                  <div className="ohchat-msg-actions">
                    {message.content && (
                      <button
                        className="icon-btn"
                        title="复制这条消息"
                        aria-label="复制"
                        onClick={() => copyMessage(message.content)}
                      >
                        <Icon name="copy" size={16} />
                      </button>
                    )}
                    <button
                      className="icon-btn"
                      title="修改这条消息，保存后重新发送"
                      aria-label="修改"
                      onClick={() => startEdit(message)}
                    >
                      <Icon name="pencil" size={16} />
                    </button>
                  </div>
                </>
              )}
            </div>
          )
        })}
        {showPending && (
          <div className="ohchat-msg user">
            <div className="bubble" style={{ whiteSpace: 'pre-wrap' }}>{props.pendingUserText}</div>
            {live?.stopped && <span className="dim small ohchat-stopped">已手动停止生成</span>}
          </div>
        )}
        {live && (
          <div className="ohchat-msg assistant">
            <ThinkingBlock
              steps={live.steps}
              thoughts={live.thoughts}
              open={
                thinkingOverrides.get(`run-${live.runId}`) ??
                (live.finished ? false : (thinkingOpen ?? true))
              }
              onToggle={(open) => setThinkingOpen(`run-${live.runId}`, open)}
            />
            {liveText && (
              <div className="bubble">
                <MessageBody content={liveText} revealed={revealed} onReveal={reveal} />
              </div>
            )}
            {!live.finished && !liveText && live.statusText && (
              <span className="dim small">{live.statusText}</span>
            )}
            {live.error && <span className="error-text">{live.error}</span>}
          </div>
        )}
      </div>

      <div className="ohchat-composer">
        {attachments.length > 0 && (
          <div className="ohchat-composer-attachments">
            {attachments.map((item, index) => (
              <span key={index} className="ohchat-chip">
                <Icon name={item.kind === 'image' ? 'search' : 'download'} size={13} />
                {item.name || '附件'}
                <button
                  title="移除"
                  onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== index))}
                >
                  <Icon name="close" size={13} />
                </button>
              </span>
            ))}
          </div>
        )}
        {sendError && <span className="error">{sendError}</span>}
        <div className="ohchat-composer-row">
          <button className="ohchat-icon-btn" title="添加附件" disabled={running || sending} onClick={() => void pickFiles()}>
            <Icon name="plus" size={18} />
          </button>
          <textarea
            rows={Math.min(6, Math.max(1, draft.split('\n').length))}
            placeholder={running ? '回复生成中…' : '输入消息，回车发送，Shift+回车换行'}
            value={draft}
            onChange={(event) => props.onDraftChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void send()
              }
            }}
          />
          {running ? (
            <button className="ohchat-send-btn stop" title="停止生成" onClick={props.onCancel}>
              <Icon name="stop" size={15} />
            </button>
          ) : (
            <button
              className="ohchat-send-btn"
              title="发送"
              disabled={sending || (!draft.trim() && attachments.length === 0)}
              onClick={() => void send()}
            >
              <Icon name="arrow-up" size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}