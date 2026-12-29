/**
 * The file pane: workspace tree on the left, viewer on the right.
 *
 * Kept mounted while the panel is collapsed so an unsaved edit survives a
 * collapse/expand cycle — the same rule the browser and terminal panes follow.
 */
import { useCallback, useEffect, useState } from 'react'
import { CMD, invoke } from '../store.ts'
import { FileTree } from './FileTree.tsx'
import { FileViewer } from './FileViewer.tsx'

interface Props {
  folders: string[]
  /** Paths the agent delivered this session; shown as their own group. */
  deliverables: string[]
  /** File to open when the pane mounts or when a message card is clicked. */
  requestedPath: string | null
  requestedNonce: number
  /** The file the detached window shows; the pane covers it instead of
   *  showing a second copy. */
  detachedPath?: string | null
  onDetach: (path: string) => void
}

export function FilesPane({
  folders,
  deliverables,
  requestedPath,
  requestedNonce,
  detachedPath = null,
  onDetach,
}: Props): React.JSX.Element {
  const [activePath, setActivePath] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [showIgnored, setShowIgnored] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  const [treeCollapsed, setTreeCollapsed] = useState(false)

  // A card click must open its file even when the same file is already open,
  // so the nonce (not the path) decides whether this is a new request.
  useEffect(() => {
    if (!requestedPath) return
    if (dirty && activePath !== requestedPath) setPending(requestedPath)
    else {
      setPending(null)
      setActivePath(requestedPath)
    }
    // Changes to dirty or activePath must not replay a previous card click.
  }, [requestedPath, requestedNonce])

  const open = (path: string): void => {
    if (path === activePath) return
    if (dirty) {
      setPending(path)
      return
    }
    setActivePath(path)
  }

  const reveal = (path: string): void => {
    void invoke(CMD.revealPath, path)
  }

  const discardAndOpen = useCallback((path: string) => {
    setDirty(false)
    setPending(null)
    setActivePath(path)
  }, [])

  return (
    <div className="files-pane">
      <div className={`files-tree-col ${treeCollapsed ? 'collapsed' : ''}`}>
        <FileTree
          folders={folders}
          deliverables={deliverables}
          activePath={activePath}
          onOpen={open}
          onDetach={onDetach}
          showIgnored={showIgnored}
          onToggleIgnored={() => setShowIgnored((value) => !value)}
          onCollapse={() => setTreeCollapsed(true)}
        />
      </div>
      <div className="files-view-col">
        {pending && (
          <div className="files-confirm">
            <span>当前文件有未保存的修改</span>
            <span className="viewer-spacer" />
            <button className="ghost small" onClick={() => setPending(null)}>取消</button>
            <button className="ghost small danger" onClick={() => discardAndOpen(pending)}>放弃修改并打开</button>
          </div>
        )}
        <FileViewer
          path={activePath}
          onDirtyChange={setDirty}
          onDetach={onDetach}
          detachedPath={detachedPath}
          onReveal={reveal}
          treeCollapsed={treeCollapsed}
          onExpandTree={() => setTreeCollapsed(false)}
        />
      </div>
    </div>
  )
}
