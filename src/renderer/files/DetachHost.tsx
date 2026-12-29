/**
 * The detached file window's whole UI: one viewer, no tree, no chat.
 *
 * The window is retargeted rather than recreated, so the page must survive a
 * file change and just reload the viewer.
 */
import { useEffect, useRef, useState } from 'react'
import { CMD, invoke } from '../store.ts'
import { FileViewer } from './FileViewer.tsx'

export function DetachHost(): React.JSX.Element {
  const [path, setPath] = useState<string | null>(null)
  const [dirty, setDirtyState] = useState(false)
  // The unload guard is registered once, so it reads the ref rather than the
  // render-scoped state; handing the file back also flips it to skip the prompt
  // this window has already asked about.
  const dirtyRef = useRef(false)
  const setDirty = (value: boolean): void => {
    dirtyRef.current = value
    setDirtyState(value)
  }

  useEffect(() => {
    let alive = true
    // The window may have been opened before the page finished loading, so ask
    // for the current file once and then follow pushes.
    void invoke<{ path: string | null }>(CMD.fileWindowState)
      .then((state) => {
        if (alive && state.path) setPath(state.path)
      })
      .catch(() => undefined)
    const off = window.api.onFileWindow((payload) => {
      const event = payload as { path?: string }
      if (alive && event.path) setPath(event.path)
    })
    return () => {
      alive = false
      off()
    }
  }, [])

  // Closing the window with unsaved work would lose it silently.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!dirtyRef.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  // Hand the file back to the side panel, then close this window: leaving it
  // open on an empty state is just a second place to stare at.
  const returnToPanel = async (target: string): Promise<void> => {
    if (dirty && !window.confirm('此文件有未保存的修改，移回右侧边栏会丢弃这些修改。确定吗？')) return
    setDirty(false)
    try {
      await invoke(CMD.fileWindowReturn, target)
    } catch {
      setDirty(dirty)
      return
    }
    window.close()
  }

  return (
    <div className="detach-shell">
      <FileViewer
        path={path}
        onDirtyChange={setDirty}
        onReturn={(target) => void returnToPanel(target)}
        onReveal={(target) => void invoke(CMD.revealPath, target)}
      />
    </div>
  )
}
