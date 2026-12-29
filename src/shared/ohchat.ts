/**
 * OhChat: the backend account chat, shared shapes between main and renderer.
 * These mirror the backend `/open/v1` camelCase payloads; unlike the local DSH
 * tasks, everything here lives on the server and is shared with the Android app.
 */

export interface OhChatSession {
  sessionId: string
  title: string
  agentId: string
  roleId: string
  userId: string
  status: string
  pinned: boolean
  messageCount: number
  runningRunId: string
  lastMessageAt: string | null
  createdAt: string
}

export interface OhChatSessionPage {
  items: OhChatSession[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
}

export interface OhChatAttachment {
  name: string
  contentType: string
  size: number
  kind: string
  url: string
  expiresAt: string | null
}

export interface OhChatDisplayTrace {
  steps: Array<Record<string, unknown>>
  thinking: Array<Record<string, unknown>>
  suppressed: boolean
  suppressedReason: string
}

export interface OhChatMessage {
  messageId: number
  role: string
  content: string
  contentType: string
  terminal: Record<string, unknown> | null
  attachments: OhChatAttachment[]
  displayTrace: OhChatDisplayTrace | null
  /** Latest run status for user messages (running/done/error/aborted); empty otherwise. */
  runStatus?: string
  createdAt: string
}

export interface OhChatMessagePage {
  items: OhChatMessage[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
}

export interface OhChatAgent {
  agentId: string
  name: string
  description: string
  isActive: boolean
}

export interface OhChatRole {
  roleId: string
  agentId: string
  name: string
  description: string
  welcomeMessage: string
  isActive: boolean
}

/** Attachment reference returned by the upload endpoint, fed back into send. */
export interface OhChatUploaded {
  key: string
  name: string
  contentType: string
  size: number
  kind: string
  url: string
  expiresAt: string | null
}

export interface OhChatSendInput {
  agentId: string
  roleId: string
  message: string
  sessionId: string
  attachments: Array<{ key: string; name: string; size: number; contentType: string }>
  /** Edit-and-resend: overwrite this last unanswered user message in place. */
  replaceMessageId?: number
}

export interface OhChatRunStart {
  runId: string
  sessionId: string
  userId: string
  status: string
  lastSeq: number
}

/** One SSE frame forwarded from main; `data` keeps the backend camelCase body. */
export interface OhChatRunEvent {
  runId: string
  sessionId: string
  seq: number
  event: string
  data: Record<string, unknown>
}

export interface OhChatRunState {
  runId: string
  state: 'connected' | 'reconnecting' | 'closed' | 'error'
  message?: string
}

export interface OhChatRevealItem {
  vaultId: string
  sort: number
  mask: string
  value: string
  revealed: boolean
}

export interface OhChatBootstrap {
  loggedIn: boolean
  userId: string
  name: string
}