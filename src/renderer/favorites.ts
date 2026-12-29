/**
 * Starred plugins, mirrored in the renderer so every tab shows the same state.
 *
 * Starring is a local preference (persisted by PluginFavorites in the main
 * process), so it never depends on the network or on a package still existing
 * in the community index. The store keeps the snapshots the 收藏 tab renders.
 */
import { useSyncExternalStore } from 'react'
import type { FavoritePlugin } from '../shared/types.ts'
import { CMD, invoke } from './store.ts'

interface FavoriteState {
  rows: FavoritePlugin[] | null
  pending: string | null
  error: string | null
}

let state: FavoriteState = { rows: null, pending: null, error: null }
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function set(next: Partial<FavoriteState>): void {
  state = { ...state, ...next }
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useFavorites(): FavoriteState {
  return useSyncExternalStore(subscribe, () => state)
}

export function isStarred(name: string): boolean {
  return (state.rows ?? []).some((row) => row.name === name)
}

let loading: Promise<void> | null = null

/** Load once per app run; callers can await the in-flight request. */
export function loadFavorites(): Promise<void> {
  if (state.rows !== null) return Promise.resolve()
  if (loading) return loading
  loading = invoke<FavoritePlugin[]>(CMD.listFavorites)
    .then((rows) => set({ rows, error: null }))
    .catch((caught) => set({ rows: [], error: caught instanceof Error ? caught.message : String(caught) }))
    .finally(() => {
      loading = null
    })
  return loading
}

/** Force a fresh read from the main process (e.g. after a cloud config restore). */
export function reloadFavorites(): Promise<void> {
  return invoke<FavoritePlugin[]>(CMD.listFavorites)
    .then((rows) => set({ rows, error: null }))
    .catch((caught) => set({ error: caught instanceof Error ? caught.message : String(caught) }))
}

/** Toggle and apply the main process's authoritative list. */
export async function toggleFavorite(entry: FavoritePlugin): Promise<void> {
  if (state.pending) return
  set({ pending: entry.name, error: null })
  try {
    const result = await invoke<{ favorites: FavoritePlugin[]; starred: boolean }>(CMD.toggleFavorite, entry)
    set({ rows: result.favorites, pending: null })
  } catch (caught) {
    set({ pending: null, error: caught instanceof Error ? caught.message : String(caught) })
  }
}