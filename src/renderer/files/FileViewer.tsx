/**
 * Right column of the file pane: picks a viewer for the selected file.
 *
 * The file is re-stat'd on every selection so a kind change (a `.txt` renamed
 * to `.md`, a file replaced by the agent) opens in the right viewer instead of
 * reusing the previous one's state.
 */
import { useEffect, useState } from 'react'
import { Icon } from '../Icons.tsx'
import { baseName, fileProblem, formatSize, fsApi, type FileStat } from './fsApi.ts'
import { Suspense, lazy } from 'react'
import { TextViewer } from './viewers/TextViewer.tsx'
import { MediaViewer } from './viewers/MediaViewer.tsx'
import { ImageViewer } from './viewers/ImageViewer.tsx'

// The Office and PDF viewers carry most of the bundle (pdf.js alone is ~1.3MB
// with its worker). Loading them on demand keeps the app's first paint fast for
// the common case of opening a text or image file.
const SheetViewer = lazy(() => import('./viewers/SheetViewer.tsx').then((m) => ({ default: m.SheetViewer })))
const DocxViewer = lazy(() => import('./viewers/DocxViewer.tsx').then((m) => ({ default: m.DocxViewer })))
const PdfViewer = lazy(() => import('./viewers/PdfViewer.tsx').then((m) => ({ default: m.PdfViewer })))

interface Props {
  path: string | null
  onDirtyChange: (dirty: boolean) => void
  /** Omitted inside the detached window, where detaching again is a no-op. */
  onDetach?: (path: string) => void
  /** Only passed inside the detached window: hands the file back to the panel. */
  onReturn?: (path: string) => void
  /** The file currently shown by the detached window; the panel shows a
   *  placeholder for it instead of a second copy. */
  detachedPath?: string | null
  onReveal: (path: string) => void
  /** True while the workspace tree column is hidden in the file pane. */
  treeCollapsed?: boolean
  onExpandTree?: () => void
}

export function FileViewer({
  path,
  onDirtyChange,
  onDetach,
  onReturn,
  detachedPath = null,
  onReveal,
  treeCollapsed = false,
  onExpandTree,
}: Props): React.JSX.Element {
  const [file, setFile] = useState<FileStat | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!path) {
      setFile(null)
      setError(null)
      return
    }
    let alive = true
    const load = (): void => {
      setError(null)
      void fsApi
        .stat(path)
        .then((result) => {
          if (alive) setFile(result)
        })
        .catch((cause: unknown) => {
          if (!alive) return
          setFile(null)
          setError(fileProblem(cause))
        })    }
    load()
    // Another view (the panel, or the detached window) saved this file: the
    // size and mtime shown here are stale, and the viewer must re-read.
    const off = window.api.onFileChanged((payload) => {
      const event = payload as { path?: string }
      if (alive && event.path === path) load()
    })
    return () => {
      alive = false
      off()
    }
  }, [path])

  const expandButton = treeCollapsed && onExpandTree ? (
    <button
      className="icon-btn viewer-tree-expand"
      title="展开文件列表"
      aria-label="展开文件列表"
      onClick={onExpandTree}
    >
      <Icon name="chevron-right" size={14} />
    </button>
  ) : null

  if (!path) {
    return (
      <div className="viewer-host">
        {expandButton && <div className="viewer-head">{expandButton}</div>}
        <div className="viewer viewer-empty">
          <p>从左侧选择一个文件</p>
          <p className="dim small">双击文件可在独立窗口中打开</p>
        </div>
      </div>
    )
  }
  if (error) {
    return (
      <div className="viewer-host">
        {expandButton && <div className="viewer-head">{expandButton}</div>}
        <div className="viewer viewer-empty"><p className="error">{error}</p></div>
      </div>
    )
  }
  if (!file) {
    return (
      <div className="viewer-host">
        {expandButton && <div className="viewer-head">{expandButton}</div>}
        <div className="viewer-note">加载中…</div>
      </div>
    )
  }

  // The file is open in the detached window: the inner viewer stays mounted (an
  // unsaved buffer must survive) but the whole column is covered, so the same
  // document — name included — is never shown twice.
  const detached = detachedPath === file.path

  return (
    <div className="viewer-host">
      <div className="viewer-head">
        {expandButton}
        <span className="viewer-name" title={file.path}>{file.name}</span>
        <span className="viewer-spacer" />
        {onDetach && (
          <button className="icon-btn" title="在独立窗口中打开" onClick={() => onDetach(file.path)}>
            <Icon name="arrow-up" size={14} />
          </button>
        )}
        {onReturn && (
          <button className="icon-btn" title="移回右侧边栏" onClick={() => onReturn(file.path)}>
            <Icon name="arrow-down" size={14} />
          </button>
        )}
        <button className="icon-btn" title="在访达/资源管理器中显示" onClick={() => onReveal(file.path)}>
          <Icon name="folder" size={14} />
        </button>
      </div>
      <ViewerBody file={file} onDirtyChange={onDirtyChange} />
      {detached && (
        <div className="viewer-detached-note">
          <p>此文件正在独立窗口中打开</p>
          <p className="dim small">在独立窗口点「移回右侧边栏」即可回到这里</p>
        </div>
      )}
    </div>
  )
}

function ViewerBody({
  file,
  onDirtyChange,
}: {
  file: FileStat
  onDirtyChange: (dirty: boolean) => void
}): React.JSX.Element {
  switch (file.kind) {
    case 'markdown':
    case 'json':
    case 'text':
      return <TextViewer key={file.path} file={file} onDirtyChange={onDirtyChange} />
    case 'image':
      return <ImageViewer key={file.path} file={file} />
    case 'video':
    case 'audio':
      return <MediaViewer key={file.path} file={file} />
    case 'sheet':
      return (
        <Suspense fallback={<div className="viewer-note">加载中…</div>}>
          <SheetViewer key={file.path} file={file} onDirtyChange={onDirtyChange} />
        </Suspense>
      )
    case 'docx':
      return (
        <Suspense fallback={<div className="viewer-note">加载中…</div>}>
          <DocxViewer key={file.path} file={file} />
        </Suspense>
      )
    case 'pdf':
      return (
        <Suspense fallback={<div className="viewer-note">加载中…</div>}>
          <PdfViewer key={file.path} file={file} />
        </Suspense>
      )
    default:
      return (
        <div className="viewer viewer-empty">
          <p>暂不支持这种格式</p>
          <p className="dim small">{baseName(file.path)} · {formatSize(file.size)}</p>
        </div>
      )
  }
}
