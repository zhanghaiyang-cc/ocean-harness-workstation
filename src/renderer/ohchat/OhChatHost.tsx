/**
 * OhChat window root: session rail on the left, backend chat on the right.
 * State is local to this window — nothing here touches the main window store.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CMD, invoke } from '../store.ts'
import { Icon } from '../Icons.tsx'
import { SelectMenu } from '../SelectMenu.tsx'
import { useAnchoredMenu, type MenuAnchor } from '../menuPlacement.ts'
import { useTheme } from '../useTheme.ts'
import { relativeTime } from '../format.ts'
import type {
  OhChatAgent,
  OhChatBootstrap,
  OhChatMessage,
  OhChatMessagePage,
  OhChatRole,
  OhChatRunEvent,
  OhChatRunStart,
  OhChatRunState,
  OhChatSession,
  OhChatSessionPage,
  OhChatUploaded,
} from '../../shared/ohchat.ts'
import { ChatPane, applyLiveFrame, emptyLiveTurn, type LiveTurn } from './ChatPane.tsx'
import './ohchat.css'

const PAGE_SIZE = 50

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface RowMenuState {
  session: OhChatSession
  anchor: MenuAnchor
}

export function OhChatHost(): React.JSX.Element {
  useTheme()
  const [bootstrap, setBootstrap] = useState<OhChatBootstrap | null>(null)
  const [sessions, setSessions] = useState<OhChatSession[]>([])
  const [hasMoreSessions, setHasMoreSessions] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [agents, setAgents] = useState<OhChatAgent[]>([])
  const [roles, setRoles] = useState<OhChatRole[]>([])
  const [agentId, setAgentId] = useState('')
  const [roleId, setRoleId] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [messages, setMessages] = useState<OhChatMessage[]>([])
  const [hasMoreMessages, setHasMoreMessages] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [liveTurns, setLiveTurns] = useState<Record<string, LiveTurn>>({})
  const [pendingUsers, setPendingUsers] = useState<Record<string, string>>({})
  const [connStates, setConnStates] = useState<Record<string, string>>({})
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [rowMenu, setRowMenu] = useState<RowMenuState | null>(null)
  const [bulkMode, setBulkMode] = useState(false)
  const [checked, setChecked] = useState<Set<string>>(() => new Set())
  const [renameTarget, setRenameTarget] = useState<OhChatSession | null>(null)
  const [renameText, setRenameText] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<OhChatSession[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [zoom, setZoom] = useState<string | null>(null)

  const selectedRef = useRef<string | null>(null)
  selectedRef.current = selectedId
  const sessionsRef = useRef<OhChatSession[]>([])
  sessionsRef.current = sessions
  const messagesRef = useRef<OhChatMessage[]>([])
  messagesRef.current = messages
  const liveTurnsRef = useRef<Record<string, LiveTurn>>({})
  const pendingUsersRef = useRef<Record<string, string>>({})
  const connStatesRef = useRef<Record<string, string>>({})
  /** runId -> sessionId for runs this window is watching. */
  const runSessionRef = useRef<Map<string, string>>(new Map())
  /** Last applied SSE seq per run, so replayed frames are not folded twice. */
  const runSeqRef = useRef<Map<string, number>>(new Map())
  /** Message ids that existed before the in-flight run, per session. */
  const baselineIdsRef = useRef<Map<string, Set<number>>>(new Map())

  const updateLiveTurn = useCallback(
    (sessionId: string, updater: (current: LiveTurn | null) => LiveTurn | null): void => {
      const current = liveTurnsRef.current[sessionId] ?? null
      const next = updater(current)
      if (next === current) return
      const map = { ...liveTurnsRef.current }
      if (next) map[sessionId] = next
      else delete map[sessionId]
      liveTurnsRef.current = map
      setLiveTurns(map)
    },
    [],
  )

  const setPendingUser = useCallback((sessionId: string, text: string | null): void => {
    if ((pendingUsersRef.current[sessionId] ?? null) === text) return
    const map = { ...pendingUsersRef.current }
    if (text === null) delete map[sessionId]
    else map[sessionId] = text
    pendingUsersRef.current = map
    setPendingUsers(map)
  }, [])

  const setSessionConn = useCallback((sessionId: string, state: string | null): void => {
    if ((connStatesRef.current[sessionId] ?? null) === state) return
    const map = { ...connStatesRef.current }
    if (state === null) delete map[sessionId]
    else map[sessionId] = state
    connStatesRef.current = map
    setConnStates(map)
  }, [])

  const selected = useMemo(
    () => sessions.find((session) => session.sessionId === selectedId) ?? null,
    [sessions, selectedId],
  )
  const live = selectedId ? liveTurns[selectedId] ?? null : null
  const pendingUserText = selectedId ? pendingUsers[selectedId] ?? null : null
  const connState = selectedId ? connStates[selectedId] ?? null : null
  const running = Boolean(live && !live.finished)

  const refreshSessions = useCallback(async (): Promise<OhChatSession[]> => {
    try {
      const page = await invoke<OhChatSessionPage>(CMD.ohchatSessions, 0, PAGE_SIZE)
      setSessions(page.items)
      setHasMoreSessions(page.hasMore)
      setListError(null)
      return page.items
    } catch (error) {
      setListError(error instanceof Error ? error.message : String(error))
      return []
    }
  }, [])

  const loadMessages = useCallback(async (sessionId: string): Promise<OhChatMessage[] | null> => {
    try {
      const page = await invoke<OhChatMessagePage>(CMD.ohchatMessages, sessionId, 0, PAGE_SIZE)
      if (selectedRef.current !== sessionId) return null
      setMessages(page.items)
      setHasMoreMessages(page.hasMore)
      return page.items
    } catch (error) {
      setListError(error instanceof Error ? error.message : String(error))
      return null
    }
  }, [])

  /** Re-attach to a running run by replaying its events from the first frame. */
  const resumeRun = useCallback(
    async (runId: string, sessionId: string): Promise<void> => {
      if (liveTurnsRef.current[sessionId]?.runId === runId) return
      if (!baselineIdsRef.current.has(sessionId)) {
        try {
          const page = await invoke<OhChatMessagePage>(CMD.ohchatMessages, sessionId, 0, PAGE_SIZE)
          baselineIdsRef.current.set(sessionId, new Set(page.items.map((message) => message.messageId)))
        } catch {
          baselineIdsRef.current.set(sessionId, new Set())
        }
      }
      if (liveTurnsRef.current[sessionId]?.runId === runId) return
      runSeqRef.current.delete(runId)
      runSessionRef.current.set(runId, sessionId)
      updateLiveTurn(sessionId, (current) => (current?.runId === runId ? current : emptyLiveTurn(runId)))
      try {
        await invoke(CMD.ohchatResume, runId, sessionId, 0)
      } catch (error) {
        setListError(error instanceof Error ? error.message : String(error))
      }
    },
    [updateLiveTurn],
  )

  /** Drop the finished live turn once the persisted reply shows up in history. */
  const finishRun = useCallback(
    async (runId: string, sessionId: string): Promise<void> => {
      setPendingUser(sessionId, null)
      void refreshSessions()
      const baseline = baselineIdsRef.current.get(sessionId) ?? new Set<number>()
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (liveTurnsRef.current[sessionId]?.runId !== runId) return
        let page: OhChatMessagePage
        try {
          page = await invoke<OhChatMessagePage>(CMD.ohchatMessages, sessionId, 0, PAGE_SIZE)
        } catch {
          return
        }
        if (liveTurnsRef.current[sessionId]?.runId !== runId) return
        const committed = new Set(
          (liveTurnsRef.current[sessionId]?.segments ?? [])
            .filter((segment) => segment.committed && segment.text.trim())
            .map((segment) => segment.text.trim()),
        )
        const persisted = page.items.some(
          (message) =>
            message.role !== 'user' &&
            (!baseline.has(message.messageId) || committed.has(message.content.trim())),
        )
        if (persisted) {
          if (selectedRef.current === sessionId) {
            setMessages(page.items)
            setHasMoreMessages(page.hasMore)
          }
          updateLiveTurn(sessionId, (current) => (current?.runId === runId ? null : current))
          runSessionRef.current.delete(runId)
          runSeqRef.current.delete(runId)
          baselineIdsRef.current.delete(sessionId)
          setSessionConn(sessionId, null)
          // The list fetched at `done` may still carry runningRunId; refresh now
          // that the persisted reply has landed so a later click does not resume it.
          void refreshSessions()
          return
        }
        if (attempt < 4) await wait(400 * (attempt + 1))
      }
    },
    [refreshSessions, updateLiveTurn, setPendingUser, setSessionConn],
  )

  /**
   * Settle a finish that will never persist an assistant reply (manual stop or
   * run error): reload history so the persisted user message replaces the
   * pending bubble, and keep the finished live turn on screen.
   */
  const settleWithoutReply = useCallback(
    async (runId: string, sessionId: string): Promise<void> => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (liveTurnsRef.current[sessionId]?.runId !== runId) return
        try {
          const page = await invoke<OhChatMessagePage>(CMD.ohchatMessages, sessionId, 0, PAGE_SIZE)
          if (liveTurnsRef.current[sessionId]?.runId !== runId) return
          if (selectedRef.current === sessionId) {
            setMessages(page.items)
            setHasMoreMessages(page.hasMore)
          }
          setPendingUser(sessionId, null)
          runSessionRef.current.delete(runId)
          runSeqRef.current.delete(runId)
          baselineIdsRef.current.delete(sessionId)
          setSessionConn(sessionId, null)
          void refreshSessions()
          return
        } catch {
          await wait(400 * (attempt + 1))
        }
      }
      // History could not be reloaded: keep the pending bubble so the sent
      // message stays visible.
      setSessionConn(sessionId, null)
    },
    [refreshSessions, setPendingUser, setSessionConn],
  )

  // Bootstrap + catalogs + first page.
  useEffect(() => {
    let alive = true
    void (async () => {
      const info = await invoke<OhChatBootstrap>(CMD.ohchatBootstrap)
      if (!alive) return
      setBootstrap(info)
      if (!info.loggedIn) return
      const items = await refreshSessions()
      if (!alive) return
      try {
        const list = await invoke<OhChatAgent[]>(CMD.ohchatAgents)
        if (!alive) return
        setAgents(list)
        const first = items[0]
        const initialAgent = first?.agentId || list[0]?.agentId || ''
        if (initialAgent) setAgentId(initialAgent)
        if (first) {
          setSelectedId(first.sessionId)
          setRoleId(first.roleId)
          void loadMessages(first.sessionId)
        }
        for (const session of items) {
          if (session.runningRunId) void resumeRun(session.runningRunId, session.sessionId)
        }
      } catch (error) {
        if (alive) setListError(error instanceof Error ? error.message : String(error))
      }
    })()
    return () => {
      alive = false
    }
  }, [refreshSessions, loadMessages, resumeRun])

  // Roles follow the picked agent.
  useEffect(() => {
    if (!agentId) {
      setRoles([])
      return
    }
    let alive = true
    void invoke<OhChatRole[]>(CMD.ohchatRoles, agentId)
      .then((list) => {
        if (!alive) return
        setRoles(list)
        setRoleId((current) => {
          if (list.some((role) => role.roleId === current)) return current
          const session = sessionsRef.current.find((item) => item.sessionId === selectedRef.current)
          if (session && session.agentId === agentId && list.some((role) => role.roleId === session.roleId)) {
            return session.roleId
          }
          return list[0]?.roleId ?? ''
        })
      })
      .catch(() => {
        if (alive) setRoles([])
      })
    return () => {
      alive = false
    }
  }, [agentId])

  // SSE frames forwarded from main; live turns are kept per session so a reply
  // keeps streaming in the background while another session is on screen.
  useEffect(() => {
    const offFrame = window.api.onOhChatRun((payload) => {
      const frame = payload as OhChatRunEvent
      const sessionId = frame.sessionId || runSessionRef.current.get(frame.runId) || ''
      if (!sessionId) return
      const seenSeq = runSeqRef.current.get(frame.runId) ?? 0
      if (frame.seq > 0 && frame.seq <= seenSeq) return
      if (frame.seq > 0) runSeqRef.current.set(frame.runId, frame.seq)
      const current = liveTurnsRef.current[sessionId] ?? null
      if (current && current.runId !== frame.runId && !current.finished) return
      const base = current && current.runId === frame.runId ? current : emptyLiveTurn(frame.runId)
      runSessionRef.current.set(frame.runId, sessionId)
      const next = applyLiveFrame(base, frame)
      updateLiveTurn(sessionId, () => next)
      if (frame.event === 'done' || frame.event === 'error') {
        const aborted = frame.event === 'done' && frame.data.status === 'aborted'
        if (frame.event === 'error' || aborted) void settleWithoutReply(frame.runId, sessionId)
        else void finishRun(frame.runId, sessionId)
      }
    })
    const offState = window.api.onOhChatRunState((payload) => {
      const state = payload as OhChatRunState
      const sessionId = runSessionRef.current.get(state.runId)
      if (!sessionId) return
      setSessionConn(sessionId, state.state)
    })
    return () => {
      offFrame()
      offState()
    }
  }, [finishRun, settleWithoutReply, setSessionConn, updateLiveTurn])

  const openSession = (session: OhChatSession): void => {
    if (bulkMode) {
      toggleChecked(session.sessionId)
      return
    }
    if (session.sessionId === selectedId) return
    const existing = liveTurnsRef.current[session.sessionId] ?? null
    if (existing?.finished && !session.runningRunId) {
      updateLiveTurn(session.sessionId, (current) => (current?.runId === existing.runId ? null : current))
      runSessionRef.current.delete(existing.runId)
      runSeqRef.current.delete(existing.runId)
      baselineIdsRef.current.delete(session.sessionId)
      setSessionConn(session.sessionId, null)
    }
    setSelectedId(session.sessionId)
    setAgentId(session.agentId)
    setRoleId(session.roleId)
    setMessages([])
    setHasMoreMessages(false)
    void loadMessages(session.sessionId)
    if (session.runningRunId && liveTurnsRef.current[session.sessionId]?.runId !== session.runningRunId) {
      void resumeRun(session.runningRunId, session.sessionId)
    }
  }

  const newChat = (): void => {
    setSelectedId(null)
    setMessages([])
    setHasMoreMessages(false)
    setBulkMode(false)
    setChecked(new Set())
  }

  // Switching agent or role away from the current session starts a new chat,
  // mirroring the app; switching is blocked while a reply is generating.
  const pickAgent = (nextAgentId: string): void => {
    if (running || nextAgentId === agentId) return
    setAgentId(nextAgentId)
    if (selected && selected.agentId !== nextAgentId) newChat()
  }
  const pickRole = (nextRoleId: string): void => {
    if (running || nextRoleId === roleId) return
    setRoleId(nextRoleId)
    if (selected && selected.roleId !== nextRoleId) newChat()
  }

  const send = async (text: string, attachments: OhChatUploaded[]): Promise<void> => {
    if (!agentId || !roleId) throw new Error('请先选择 Agent 与场景')
    const draftKey = selectedId ?? ''
    const existingIds = selectedId
      ? new Set(messagesRef.current.map((message) => message.messageId))
      : new Set<number>()
    const start = await invoke<OhChatRunStart>(CMD.ohchatSend, {
      agentId,
      roleId,
      message: text,
      sessionId: selectedId ?? '',
      attachments: attachments.map((item) => ({
        key: item.key,
        name: item.name,
        size: item.size,
        contentType: item.contentType,
      })),
    })
    setDrafts((prev) => {
      if (!(draftKey in prev)) return prev
      const next = { ...prev }
      delete next[draftKey]
      return next
    })
    const sessionId = start.sessionId
    baselineIdsRef.current.set(sessionId, existingIds)
    runSessionRef.current.set(start.runId, sessionId)
    setPendingUser(sessionId, text)
    updateLiveTurn(sessionId, (current) => (current?.runId === start.runId ? current : emptyLiveTurn(start.runId)))
    setSessionConn(sessionId, 'connected')
    if (!selectedId) setSelectedId(sessionId)
    void refreshSessions()
  }

  /** Edit the stopped last user message in place and resend it. */
  const editMessage = async (messageId: number, text: string): Promise<void> => {
    if (!selectedId) throw new Error('会话不存在')
    const liveTurn = liveTurnsRef.current[selectedId]
    if (liveTurn && !liveTurn.finished) throw new Error('回复生成中，请稍候')
    const agent = selected?.agentId || agentId
    const role = selected?.roleId || roleId
    if (!agent || !role) throw new Error('请先选择 Agent 与场景')
    const current = messagesRef.current.find((message) => message.messageId === messageId)
    if (!current) throw new Error('消息不存在，请刷新后重试')
    const previousContent = current.content
    const previousRunStatus = current.runStatus
    const existingIds = new Set(messagesRef.current.map((message) => message.messageId))
    setMessages((prev) =>
      prev.map((message) =>
        message.messageId === messageId ? { ...message, content: text, runStatus: '' } : message,
      ),
    )
    try {
      const start = await invoke<OhChatRunStart>(CMD.ohchatSend, {
        agentId: agent,
        roleId: role,
        message: text,
        sessionId: selectedId,
        attachments: [],
        replaceMessageId: messageId,
      })
      baselineIdsRef.current.set(start.sessionId, existingIds)
      runSessionRef.current.set(start.runId, start.sessionId)
      updateLiveTurn(start.sessionId, (currentTurn) =>
        currentTurn?.runId === start.runId ? currentTurn : emptyLiveTurn(start.runId),
      )
      setSessionConn(start.sessionId, 'connected')
      void refreshSessions()
    } catch (error) {
      setMessages((prev) =>
        prev.map((message) =>
          message.messageId === messageId
            ? { ...message, content: previousContent, runStatus: previousRunStatus }
            : message,
        ),
      )
      throw error
    }
  }

  const cancel = (): void => {
    const current = selectedId ? liveTurnsRef.current[selectedId] ?? null : null
    if (!current || current.finished) return
    void invoke(CMD.ohchatCancel, current.runId).catch((error: unknown) => {
      setListError(error instanceof Error ? error.message : String(error))
    })
  }

  const loadMoreSessions = async (): Promise<void> => {
    const page = await invoke<OhChatSessionPage>(CMD.ohchatSessions, sessions.length, PAGE_SIZE)
    setSessions((prev) => [...prev, ...page.items])
    setHasMoreSessions(page.hasMore)
  }

  const loadMoreMessages = async (): Promise<void> => {
    if (!selectedId || loadingMore) return
    setLoadingMore(true)
    try {
      const page = await invoke<OhChatMessagePage>(CMD.ohchatMessages, selectedId, messages.length, PAGE_SIZE)
      setMessages((prev) => [...page.items, ...prev])
      setHasMoreMessages(page.hasMore)
    } finally {
      setLoadingMore(false)
    }
  }

  const toggleChecked = (sessionId: string): void => {
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }

  const exitBulk = (): void => {
    setBulkMode(false)
    setChecked(new Set())
  }

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget || busy) return
    setBusy(true)
    try {
      const ids = deleteTarget.map((session) => session.sessionId)
      if (ids.length === 1) await invoke(CMD.ohchatDelete, ids[0])
      else await invoke(CMD.ohchatBatchDelete, ids)
      for (const id of ids) {
        const turn = liveTurnsRef.current[id]
        if (turn) {
          updateLiveTurn(id, () => null)
          runSessionRef.current.delete(turn.runId)
          runSeqRef.current.delete(turn.runId)
        }
        baselineIdsRef.current.delete(id)
        setSessionConn(id, null)
      }
      if (selectedId && ids.includes(selectedId)) newChat()
      exitBulk()
      setDeleteTarget(null)
      await refreshSessions()
    } catch (error) {
      setListError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const submitRename = async (): Promise<void> => {
    if (!renameTarget || !renameText.trim()) return
    try {
      await invoke(CMD.ohchatRename, renameTarget.sessionId, renameText.trim())
      setRenameTarget(null)
      await refreshSessions()
    } catch (error) {
      setListError(error instanceof Error ? error.message : String(error))
    }
  }

  const agentName = agents.find((agent) => agent.agentId === (selected?.agentId ?? agentId))?.name ?? ''
  const roleName = roles.find((role) => role.roleId === (selected?.roleId ?? roleId))?.name ?? ''
  const currentRole = roles.find((role) => role.roleId === roleId) ?? null

  const draftKey = selectedId ?? ''
  const draft = drafts[draftKey] ?? ''
  const changeDraft = (value: string): void => {
    setDrafts((prev) => {
      if ((prev[draftKey] ?? '') === value) return prev
      const next = { ...prev }
      if (value) next[draftKey] = value
      else delete next[draftKey]
      return next
    })
  }

  if (bootstrap && !bootstrap.loggedIn) {
    return (
      <div className="ohchat-login-gate">
        <span className="big">OhChat</span>
        <span>请先在工作站主窗口登录账号，再打开 OhChat。</span>
      </div>
    )
  }

  return (
    <div className="ohchat-root">
      <div className="ohchat-rail">
        <div className="ohchat-rail-head">
          <div className="ohchat-rail-title">
            <span className="ico"><Icon name="chat" size={18} /></span>
            <span>OhChat</span>
          </div>
          <div className="ohchat-picker-row">
            <SelectMenu
              value={agentId}
              options={agents.map((agent) => ({ value: agent.agentId, label: agent.name || agent.agentId }))}
              onChange={pickAgent}
              disabled={running || agents.length === 0}
              ariaLabel="选择 Agent"
              minWidth={120}
            />
            <SelectMenu
              value={roleId}
              options={roles.map((role) => ({ value: role.roleId, label: role.name || role.roleId }))}
              onChange={pickRole}
              disabled={running || roles.length === 0}
              ariaLabel="选择场景"
              minWidth={100}
            />
          </div>
          <div className="ohchat-list-actions">
            <button className="ohchat-icon-btn" title="新建会话" onClick={newChat}>
              <Icon name="plus" size={18} />
            </button>
            <span className="spacer" />
            <button className="ohchat-icon-btn" title="刷新" onClick={() => void refreshSessions()}>
              <Icon name="refresh" size={16} />
            </button>
          </div>
        </div>

        <div className="ohchat-sessions">
          {listError && <div className="ohchat-empty-list">{listError}</div>}
          {!listError && sessions.length === 0 && (
            <div className="ohchat-empty-list">暂无会话，点 + 开始新会话</div>
          )}
          {sessions.map((session) => {
            const meta = [
              agents.find((agent) => agent.agentId === session.agentId)?.name,
              session.lastMessageAt ? relativeTime(Date.parse(session.lastMessageAt)) : null,
            ].filter(Boolean).join(' · ')
            return (
              <div
                key={session.sessionId}
                className={`ohchat-session-row ${session.sessionId === selectedId ? 'active' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => openSession(session)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') openSession(session)
                }}
              >
                {bulkMode && (
                  <input
                    className="check"
                    type="checkbox"
                    checked={checked.has(session.sessionId)}
                    onChange={() => toggleChecked(session.sessionId)}
                    onClick={(event) => event.stopPropagation()}
                  />
                )}
                {session.runningRunId && <span className="ohchat-running-dot" title="回复生成中" />}
                <div className="body">
                  <div className="title">
                    {session.pinned && <span className="pin-mark"><Icon name="pin" size={13} /></span>}
                    <span>{session.title || '未命名会话'}</span>
                  </div>
                  <div className="meta">{meta}</div>
                </div>
                {!bulkMode && (
                  <button
                    className={`ohchat-icon-btn row-more ${rowMenu?.session.sessionId === session.sessionId ? 'open' : ''}`}
                    title="会话操作"
                    onClick={(event) => {
                      event.stopPropagation()
                      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
                      setRowMenu({ session, anchor: { top: rect.top, bottom: rect.bottom, right: rect.right } })
                    }}
                  >
                    <Icon name="more" size={16} />
                  </button>
                )}
              </div>
            )
          })}
          {hasMoreSessions && (
            <button className="ohchat-load-more" onClick={() => void loadMoreSessions()}>
              加载更多会话
            </button>
          )}
        </div>

        {bulkMode && (
          <div className="ohchat-bulk-bar">
            <span>已选 {checked.size} 项</span>
            <span className="spacer" />
            <button className="ghost" onClick={exitBulk}>取消</button>
            <button
              className="ghost danger"
              disabled={checked.size === 0 || busy}
              onClick={() => setDeleteTarget(sessions.filter((session) => checked.has(session.sessionId)))}
            >
              删除
            </button>
          </div>
        )}
      </div>

      <ChatPane
        sessionId={selectedId}
        title={selected?.title ?? ''}
        agentName={agentName}
        roleName={roleName}
        role={currentRole}
        messages={messages}
        hasMore={hasMoreMessages}
        loadingMore={loadingMore}
        onLoadMore={() => void loadMoreMessages()}
        live={live}
        pendingUserText={pendingUserText}
        connState={connState}
        running={running}
        draft={draft}
        onDraftChange={changeDraft}
        onSend={send}
        onEditMessage={editMessage}
        onCancel={cancel}
        onZoom={setZoom}
      />

      {rowMenu && (
        <SessionRowMenuHost
          state={rowMenu}
          onClose={() => setRowMenu(null)}
          onBulk={() => {
            setBulkMode(true)
            setChecked(new Set([rowMenu.session.sessionId]))
          }}
          onPin={() => {
            void invoke(CMD.ohchatPin, rowMenu.session.sessionId, !rowMenu.session.pinned)
              .then(() => refreshSessions())
              .catch((error: unknown) => setListError(error instanceof Error ? error.message : String(error)))
          }}
          onRename={() => {
            setRenameTarget(rowMenu.session)
            setRenameText(rowMenu.session.title)
          }}
          onDelete={() => setDeleteTarget([rowMenu.session])}
        />
      )}

      {renameTarget && (
        <div className="ohchat-modal-backdrop" onClick={() => setRenameTarget(null)}>
          <div className="ohchat-modal" onClick={(event) => event.stopPropagation()}>
            <span className="title">重命名会话</span>
            <input
              autoFocus
              value={renameText}
              maxLength={200}
              onChange={(event) => setRenameText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) void submitRename()
              }}
            />
            <div className="actions">
              <button className="ghost" onClick={() => setRenameTarget(null)}>取消</button>
              <button disabled={!renameText.trim()} onClick={() => void submitRename()}>保存</button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="ohchat-modal-backdrop" onClick={() => setDeleteTarget(null)}>
          <div className="ohchat-modal" onClick={(event) => event.stopPropagation()}>
            <span className="title">要删除{deleteTarget.length > 1 ? ` ${deleteTarget.length} 个` : ''}会话？</span>
            <span className="desc">删除后会话不再出现在列表中，App 与工作站同步生效，此操作不能恢复，请谨慎操作。</span>
            <div className="actions">
              <button className="ghost" onClick={() => setDeleteTarget(null)}>取消</button>
              <button className="danger" disabled={busy} onClick={() => void confirmDelete()}>
                {busy ? '删除中…' : '删除'}
              </button>
            </div>
          </div>
        </div>
      )}

      {zoom && (
        <div className="ohchat-image-lightbox" onClick={() => setZoom(null)}>
          <img src={zoom} alt="附件大图" />
        </div>
      )}
    </div>
  )
}

function SessionRowMenuHost({
  state,
  onClose,
  onBulk,
  onPin,
  onRename,
  onDelete,
}: {
  state: RowMenuState
  onClose: () => void
  onBulk: () => void
  onPin: () => void
  onRename: () => void
  onDelete: () => void
}): React.JSX.Element {
  const { menuRef, style } = useAnchoredMenu(state.anchor)
  const { session } = state
  return (
    <>
      <div className="account-backdrop" onClick={onClose} />
      <div ref={menuRef} className="session-menu" style={style}>
        <button className="menu-row" onClick={() => { onClose(); onBulk() }}>
          <span className="ico"><Icon name="check" /></span>
          <span>批量管理</span>
        </button>
        <button className="menu-row" onClick={() => { onClose(); onPin() }}>
          <span className="ico"><Icon name="pin" /></span>
          <span>{session.pinned ? '取消置顶' : '置顶'}</span>
        </button>
        <button className="menu-row" onClick={() => { onClose(); onRename() }}>
          <span className="ico"><Icon name="pencil" /></span>
          <span>重命名</span>
        </button>
        <button className="menu-row danger" onClick={() => { onClose(); onDelete() }}>
          <span className="ico"><Icon name="trash" /></span>
          <span>删除会话</span>
        </button>
      </div>
    </>
  )
}