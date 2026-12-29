/**
 * In-flight community plugin installs, shared by the 已安装 and 社区 tabs.
 *
 * pnpm installs can take minutes; the row must show up under 已安装 the moment
 * the user clicks 安装, ahead of everything else, with a live progress bar.
 * Progress arrives on `evt:pluginInstallProgress` from the main process (see
 * PluginInstallProgress.ts) and is keyed by the exact install spec, because a
 * git-hosted package's repo name need not match its package name.
 */
import { useSyncExternalStore } from 'react'
import type { CommunityPluginEntry, PluginInstallProgress } from '../shared/types.ts'

export interface PendingPluginInstall {
  spec: string
  entry: CommunityPluginEntry
  phase: PluginInstallProgress['phase']
  percent: number | null
  message: string
  /** Newest first in the list, so this is the sort key. */
  startedAt: number
}

export interface PluginInstallError {
  name: string
  title: string
  message: string
}

interface InstallState {
  pending: PendingPluginInstall[]
  /** Bumped whenever an install settles, so 已安装 can refetch. */
  revision: number
  error: PluginInstallError | null
}

let state: InstallState = { pending: [], revision: 0, error: null }
const listeners = new Set<() => void>()
let listening = false

function emit(): void {
  for (const listener of listeners) listener()
}

function set(next: Partial<InstallState>): void {
  state = { ...state, ...next }
  emit()
}

function applyProgress(progress: PluginInstallProgress): void {
  const row = state.pending.find((item) => item.spec === progress.spec)
  if (!row) return
  if (progress.phase === 'done') {
    set({
      pending: state.pending.filter((item) => item.spec !== progress.spec),
      revision: state.revision + 1,
      error: null,
    })
    return
  }
  if (progress.phase === 'failed') {
    set({
      pending: state.pending.filter((item) => item.spec !== progress.spec),
      revision: state.revision + 1,
      error: {
        name: row.entry.name,
        title: row.entry.title,
        message: progress.message || '安装失败',
      },
    })
    return
  }
  set({
    pending: state.pending.map((item) =>
      item.spec === progress.spec
        ? { ...item, phase: progress.phase, percent: progress.percent, message: progress.message }
        : item,
    ),
  })
}

/** Bind the IPC event once, on the first install of the app run. */
function ensureListening(): void {
  if (listening) return
  listening = true
  window.api.onPluginInstallProgress((payload) => {
    const progress = payload as PluginInstallProgress | null
    if (!progress || typeof progress.spec !== 'string') return
    applyProgress(progress)
  })
}

export function startPluginInstall(entry: CommunityPluginEntry): void {
  ensureListening()
  if (state.pending.some((item) => item.spec === entry.installSpec)) return
  set({
    pending: [
      {
        spec: entry.installSpec,
        entry,
        phase: 'resolving',
        percent: 0,
        message: '准备安装…',
        startedAt: Date.now(),
      },
      ...state.pending,
    ],
    error: state.error?.name === entry.name ? null : state.error,
  })
}

/** A failed install surfaces its reason, not a bar stuck at 0%. */
export function failPluginInstall(entry: CommunityPluginEntry, message: string): void {
  set({
    pending: state.pending.filter((item) => item.spec !== entry.installSpec),
    revision: state.revision + 1,
    error: { name: entry.name, title: entry.title, message },
  })
}

export function clearInstallError(): void {
  if (state.error) set({ error: null })
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function usePluginInstalls(): InstallState {
  return useSyncExternalStore(subscribe, () => state)
}