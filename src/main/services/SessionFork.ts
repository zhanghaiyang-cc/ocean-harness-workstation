/**
 * Session branching, implemented at the DSH storage layer.
 *
 * Why not ACP: `dsh --profile acp` advertises only `close/list/resume`
 * capabilities, and its README states forks are unsupported. The protocol's
 * `session/fork` therefore cannot be used here.
 *
 * What we do instead: build the same durable artifact the DSH web controller
 * builds — a *seeded* session log (`isSeeded: true`, an inherited prefix and an
 * `session/end-seed` marker) via the shipped `buildForkSeed` primitive, encoded
 * with the installed v4 encodeCurrentEvent/encodeCurrentHeader codecs. The
 * next prompt on the new task goes through the existing
 * `reopenSession → session/resume` path, so the model really sees the branch's
 * inherited history (messages, reasoning, tool calls and results).
 *
 * Invariants this module relies on (verified against dsh 0.2.2-rc.5):
 * - Event seqs are dense from 0; `buildForkSeed` keeps them so.
 * - The child header must carry `inheritedEventCount = boundary + 1` and match
 *   the last inherited `session/end-seed` index exactly.
 * - A child session id is a UUID, so its directory name needs no escaping.
 * - The child lives beside its source in the same project directory, which is
 *   derived from the source path instead of re-implementing DSH's slug rules.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'

interface DshHeaderLine extends Record<string, unknown> {
  type: 'session'
  version: number
  id: string
  createdAt: number
  cwd?: string
  isSeeded?: boolean
  delegationDepth?: number
}

export interface BranchRequest {
  /** Directory holding the source `session.v4.jsonl` (see TaskService.sessionLogDir). */
  sourceLogDir: string
  /**
   * Cut point: the assistant message the user branched from. When omitted the
   * latest completed turn is used, which is the "branch from the end" default.
   */
  fromMessageId?: string | null
}

export interface BranchResult {
  childSessionId: string
  /** Inclusive source seq the child inherits through. */
  boundarySeq: number
  inheritedEventCount: number
  /** Absolute path of the new session directory. */
  dir: string
}

export interface RewindRequest {
  /** Directory holding the source `session.v4.jsonl` (see TaskService.sessionLogDir). */
  sourceLogDir: string
  /**
   * Zero-based index (among the user's own prompts, oldest first) of the message
   * the user is editing. The rewind keeps everything before that prompt's turn.
   */
  beforeUserOrdinal: number
}

/** The user's own prompts; runtime context, budget guards and reminders are not turns. */
function isUserPrompt(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const data = event.data as { source?: { kind?: unknown } } | undefined
  return data?.source?.kind === 'user'
}

/**
 * Locate a session's JSONL log. Newer DSH versions write `session.v4.jsonl`;
 * older ones keep `session.jsonl` (v0). Fall back rather than fail on format.
 */
export function resolveLogFile(logDir: string): string {
  const current = join(logDir, 'session.v4.jsonl')
  if (existsSync(current)) return current
  const legacy = join(logDir, 'session.jsonl')
  if (existsSync(legacy)) return legacy
  throw new Error(`找不到会话日志（目录：${logDir}）`)
}

/**
 * Read the durable log, cutting at `fromMessageId`'s turn end. Returns the
 * parsed header and events so callers can compute counts without a second read.
 */
export function readSessionLog(logDir: string): { header: DshHeaderLine; events: SessionEvent[] } {
  const file = resolveLogFile(logDir)
  const rows: Record<string, unknown>[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>)
      }
    } catch {
      // A live log can end in a half-written line; everything before it is valid.
      break
    }
  }
  if (rows.length === 0) throw new Error('会话日志为空，无法分支')
  const [first, ...rest] = rows
  const header = first as DshHeaderLine
  if (header.type !== 'session' || typeof header.id !== 'string') {
    throw new Error('会话日志首行不是合法的 session header')
  }
  const events = rest as unknown as SessionEvent[]
  for (let index = 0; index < events.length; index += 1) {
    if (events[index]?.seq !== index) {
      throw new Error(`会话日志事件序号不连续（第 ${index} 条），无法分支`)
    }
  }
  return { header, events }
}

/**
 * Resolve the inclusive cut seq for a branch.
 *
 * The UI branches from an assistant message: the branch should contain that
 * reply and its whole turn, so the cut is the turn's `turn/end`. A message in
 * a still-open last turn (cancelled, crashed) cuts at the log's end and the
 * seed closes that turn with `forked` markers.
 */
export function resolveBranchBoundary(events: SessionEvent[], fromMessageId?: string | null): number {
  if (events.length === 0) throw new Error('会话还没有任何事件，无法分支')
  const lastSeq = events.length - 1
  if (!fromMessageId) {
    // "Branch from the end" must include an open last turn (a cancelled or
    // crashed turn never writes `turn/end`). Cutting at the previous turn/end
    // would silently drop exactly the work the user stopped on.
    const lastStart = events.findLastIndex((event) => event.type === 'turn/start')
    const lastEnd = events.findLast((event) => event.type === 'turn/end')
    if (lastEnd && (lastStart < 0 || lastEnd.seq > lastStart)) return lastEnd.seq
    return lastSeq
  }
  const messageSeq = events.findIndex((event) => {
    if (event.type !== 'assistant/message') return false
    const message = (event.data as { message?: { id?: unknown } }).message
    return message?.id === fromMessageId
  })
  if (messageSeq < 0) {
    throw new Error('在会话日志中找不到该条回复，无法从它分支（可能已被截断或来自旧分支）')
  }
  const turnEnd = events.find((event) => event.type === 'turn/end' && event.seq >= messageSeq)
  return turnEnd ? turnEnd.seq : lastSeq
}

/**
 * Write a seeded child session next to its source and return its identity.
 * The source log is only read; the child gets a fresh id and directory.
 */
export function writeBranchSession(request: BranchRequest): BranchResult {
  const { header, events } = readSessionLog(request.sourceLogDir)
  const boundarySeq = resolveBranchBoundary(events, request.fromMessageId)
  const seed = buildForkSeed(events, SessionSeq(boundarySeq))
  const inheritedEventCount = boundarySeq + 1
  const childSessionId = randomUUID()

  const projectDir = dirname(request.sourceLogDir)
  const dir = join(projectDir, childSessionId)
  const encodedHeader = sessionFormatCatalog.encodeCurrentHeader(
    {
      version: sessionFormatCatalog.currentVersion,
      id: childSessionId,
      createdAt: Date.now(),
      ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
      isSeeded: true,
      delegationDepth: 0,
    },
    inheritedEventCount,
  )
  const encodedEvents = seed.map((event) =>
    sessionFormatCatalog.encodeCurrentEvent(event as unknown as Parameters<typeof sessionFormatCatalog.encodeCurrentEvent>[0]),
  )
  const target = join(dir, 'session.v4.jsonl')

  mkdirSync(dir, { recursive: true })
  writeFileSync(target, `${[encodedHeader, ...encodedEvents].map((row) => JSON.stringify(row)).join('\n')}\n`)

  // Prove the artifact loads under the same fail-closed validator DSH uses, so
  // a bad write fails here with a precise message instead of the first resume.
  validateWrittenSession(target)

  return { childSessionId, boundarySeq, inheritedEventCount, dir }
}

/**
 * Rewind a session to just before one of the user's own prompts, so that
 * prompt (and everything after it) can be replaced. Same durable-artifact
 * technique as a branch, but the cut is the `turn/end` that precedes the
 * prompt: the rewind keeps the conversation up to the previous turn only.
 */
export function writeRewindSession(request: RewindRequest): BranchResult {
  const { header, events } = readSessionLog(request.sourceLogDir)
  const prompts = events.filter(isUserPrompt)
  if (request.beforeUserOrdinal < 0 || request.beforeUserOrdinal >= prompts.length) {
    throw new Error('找不到要编辑的消息对应的轮次，无法回退会话')
  }
  const targetPromptSeq = prompts[request.beforeUserOrdinal].seq
  // The prompt's own turn, then the turn immediately before it.
  const promptTurnStart = events.findLast(
    (event) => event.type === 'turn/start' && event.seq <= targetPromptSeq,
  )
  const priorTurnStart = promptTurnStart
    ? events.findLast((event) => event.type === 'turn/start' && event.seq < promptTurnStart.seq)
    : undefined
  if (!priorTurnStart) {
    // Editing the very first prompt: there is no earlier turn to keep.
    throw new Error('这是第一条消息，没有可回退的前文')
  }
  const priorTurnEnd = events.find(
    (event) =>
      event.type === 'turn/end' &&
      event.seq >= priorTurnStart.seq &&
      event.seq < (promptTurnStart?.seq ?? targetPromptSeq),
  )
  const boundarySeq = priorTurnEnd ? priorTurnEnd.seq : (promptTurnStart?.seq ?? targetPromptSeq) - 1
  const seed = buildForkSeed(events, SessionSeq(boundarySeq))
  const inheritedEventCount = boundarySeq + 1
  const childSessionId = randomUUID()

  const projectDir = dirname(request.sourceLogDir)
  const dir = join(projectDir, childSessionId)
  const encodedHeader = sessionFormatCatalog.encodeCurrentHeader(
    {
      version: sessionFormatCatalog.currentVersion,
      id: childSessionId,
      createdAt: Date.now(),
      ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
      isSeeded: true,
      delegationDepth: 0,
    },
    inheritedEventCount,
  )
  const encodedEvents = seed.map((event) =>
    sessionFormatCatalog.encodeCurrentEvent(event as unknown as Parameters<typeof sessionFormatCatalog.encodeCurrentEvent>[0]),
  )
  const target = join(dir, 'session.v4.jsonl')
  mkdirSync(dir, { recursive: true })
  writeFileSync(target, `${[encodedHeader, ...encodedEvents].map((row) => JSON.stringify(row)).join('\n')}\n`)
  validateWrittenSession(target)

  return { childSessionId, boundarySeq, inheritedEventCount, dir }
}

function validateWrittenSession(path: string): void {
  const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim().length > 0)
  const restore = sessionFormatCatalog.createRestore(JSON.parse(lines[0]), {
    recovery: 'strict',
    validation: 'current',
  })
  for (let index = 1; index < lines.length; index += 1) {
    restore.decodeRow(JSON.parse(lines[index]))
  }
  const artifact = restore.finish()
  if (!artifact.header.isSeeded) throw new Error('分支会话未被标记为 seeded')
}