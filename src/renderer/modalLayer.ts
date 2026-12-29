import { useSyncExternalStore } from 'react'

/**
 * True while any full-screen dialog (`.overlay`) is in the DOM.
 *
 * The right panel's browsers are native WebContentsViews painted ABOVE the
 * page, so no z-index can lift a dialog over them: while one is up, the native
 * views must hide (SidePanel's `parked`). Detection watches the class instead
 * of asking every dialog to register with a counter, so a dialog that simply
 * renders `<div className="overlay">` — the app's one dialog container — is
 * covered without remembering anything.
 */
let open = false
let observer: MutationObserver | null = null
const listeners = new Set<() => void>()

function refresh(): void {
  const next = document.querySelector('.overlay') !== null
  if (next === open) return
  open = next
  for (const listener of listeners) listener()
}

// The observer callback already batches a frame's worth of records into one
// microtask, so it needs no extra coalescing — and deliberately avoids
// requestAnimationFrame, which macOS throttles when the window is occluded
// (the headless self-checks would never see the flag flip).
function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!observer) {
    observer = new MutationObserver(refresh)
    observer.observe(document.body, { childList: true, subtree: true })
    refresh()
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && observer) {
      observer.disconnect()
      observer = null
    }
  }
}

function snapshot(): boolean {
  return open
}

export function useModalOverlay(): boolean {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}
