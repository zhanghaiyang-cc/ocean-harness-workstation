/**
 * Per-session composer contents, kept outside ChatArea so a draft survives
 * switching to another session or to a full-page view (plugins, skills) and
 * never leaks from one session into another.
 */
import { useSyncExternalStore } from 'react'
import type { PromptAttachment, PromptCapability } from '../shared/types.ts'

export interface ComposerDraft {
  text: string
  attachments: PromptAttachment[]
  capabilities: PromptCapability[]
  planMode: boolean
  goalMode: boolean
  /** 目标模式最大循环轮数（1..100）。 */
  goalRounds: number
}

const EMPTY_DRAFT: ComposerDraft = {
  text: '',
  attachments: [],
  capabilities: [],
  planMode: false,
  goalMode: false,
  goalRounds: 3,
}

let drafts: Record<string, ComposerDraft> = {}
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function isBlank(draft: ComposerDraft): boolean {
  return (
    draft.text === '' &&
    draft.attachments.length === 0 &&
    draft.capabilities.length === 0 &&
    !draft.planMode &&
    !draft.goalMode
  )
}

export function getDraft(taskId: string | null): ComposerDraft {
  if (!taskId) return EMPTY_DRAFT
  return drafts[taskId] ?? EMPTY_DRAFT
}

export function useComposerDraft(taskId: string | null): ComposerDraft {
  return useSyncExternalStore(subscribe, () => getDraft(taskId))
}

/** Merge one patch into a session's draft; a blank draft drops its entry. */
export function patchDraft(
  taskId: string | null,
  mutate: (prev: ComposerDraft) => Partial<ComposerDraft>,
): void {
  if (!taskId) return
  const prev = drafts[taskId] ?? EMPTY_DRAFT
  const next = { ...prev, ...mutate(prev) }
  if (isBlank(next)) {
    if (!drafts[taskId]) return
    const { [taskId]: _dropped, ...rest } = drafts
    drafts = rest
  } else {
    drafts = { ...drafts, [taskId]: next }
  }
  notify()
}

export function clearDraft(taskId: string): void {
  if (!drafts[taskId]) return
  const { [taskId]: _dropped, ...rest } = drafts
  drafts = rest
  notify()
}
