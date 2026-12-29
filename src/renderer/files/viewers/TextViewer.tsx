/**
 * Text editor for md / json / plain text.
 *
 * A plain textarea, deliberately: the requirement is "simple editing", and a
 * full code editor costs megabytes of bundle plus a worker/CSP configuration
 * for a pane that mostly shows documents. Markdown gets a preview toggle that
 * reuses the timeline's renderer.
 */
import { useEffect, useState } from 'react'
import { Icon } from '../../Icons.tsx'
import { MarkdownDoc } from '../../MarkdownDoc.tsx'
import { errorText, formatSize, fsApi, type FileStat } from '../fsApi.ts'

interface Props {
  file: FileStat
  /** Reports unsaved state so the pane can guard a file switch or a close. */
  onDirtyChange: (dirty: boolean) => void
}

export function TextViewer({ file, onDirtyChange }: Props): React.JSX.Element {
  const [content, setContent] = useState('')
  const [saved, setSaved] = useState('')
  const [mtime, setMtime] = useState<number>(0)
  const [readOnly, setReadOnly] = useState(false)
  const [preview, setPreview] = useState(file.kind === 'markdown')
  const [status, setStatus] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const dirty = content !== saved
  // A read-only markdown file has nothing to edit, so it always renders.
  const showPreview = preview || readOnly

  useEffect(() => {
    onDirtyChange(dirty)
  }, [dirty, onDirtyChange])

  // The other view of this file saved it. Reloading silently would discard a
  // local edit, so an unsaved buffer is kept and only a clean one refreshes.
  useEffect(() => {
    const off = window.api.onFileChanged((payload) => {
      const event = payload as { path?: string }
      if (event.path !== file.path) return
      if (content !== saved) {
        setError('文件已在别处保存，当前修改未丢弃；保存会提示冲突')
        return
      }
      void fsApi
        .readText(file.path)
        .then((result) => {
          setContent(result.content)
          setSaved(result.content)
          setMtime(result.mtime)
          setReadOnly(result.readOnly)
          setError(null)
        })
        .catch((cause: unknown) => setError(errorText(cause)))
    })
    return off
    // `content`/`saved` are read inside the handler; re-subscribing on every
    // keystroke would thrash the listener, so the effect keys on the path only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.path])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    setStatus(null)
    setPreview(file.kind === 'markdown')
    void fsApi
      .readText(file.path)
      .then((result) => {
        if (!alive) return
        setContent(result.content)
        setSaved(result.content)
        setMtime(result.mtime)
        setReadOnly(result.readOnly)
      })
      .catch((cause: unknown) => {
        if (alive) setError(errorText(cause))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [file.path, file.kind])

  const jsonError = file.kind === 'json' ? validateJson(content) : null

  const save = async (): Promise<void> => {
    if (readOnly || !dirty) return
    setStatus(null)
    try {
      const result = await fsApi.writeText(file.path, content, mtime)
      setSaved(content)
      setMtime(result.mtime)
      setStatus('已保存')
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  const reload = async (): Promise<void> => {
    setStatus(null)
    setError(null)
    try {
      const result = await fsApi.readText(file.path)
      setContent(result.content)
      setSaved(result.content)
      setMtime(result.mtime)
      setReadOnly(result.readOnly)
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  if (loading) return <div className="viewer-note">加载中…</div>
  if (error && !content) return <div className="viewer-note error">{error}</div>

  return (
    <div className="viewer viewer-text">
      <div className="viewer-bar">
        {file.kind === 'markdown' && !readOnly && (
          <button className="ghost small" onClick={() => setPreview((value) => !value)}>
            <Icon name={preview ? 'pencil' : 'search'} size={13} />
            {preview ? '编辑' : '预览'}
          </button>
        )}
        <span className="viewer-meta">
          {formatSize(file.size)}
          {readOnly && ' · 只读（文件过大）'}
          {jsonError && ` · JSON 第 ${jsonError.line} 行有误`}
        </span>
        <span className="viewer-spacer" />
        {status && <span className="viewer-status">{status}</span>}
        {error && <span className="viewer-status error">{error}</span>}
        <button className="ghost small" onClick={() => void reload()} title="放弃未保存的修改并重新读取">
          重新载入
        </button>
        <button className="primary small" onClick={() => void save()} disabled={!dirty || readOnly}>
          保存
        </button>
      </div>
      {showPreview ? (
        <div className="viewer-scroll markdown">
          <MarkdownDoc>{content}</MarkdownDoc>
        </div>
      ) : (
        <textarea
          className="viewer-editor"
          value={content}
          readOnly={readOnly}
          spellCheck={false}
          onChange={(event) => setContent(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
              event.preventDefault()
              void save()
            }
          }}
        />
      )}
    </div>
  )
}

/** Locate the first JSON syntax error so the bar can point at a line. */
function validateJson(text: string): { line: number; message: string } | null {
  if (text.trim().length === 0) return null
  try {
    JSON.parse(text)
    return null
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const at = /position (\d+)/.exec(message)
    if (!at) return { line: 1, message }
    const offset = Number(at[1])
    return { line: text.slice(0, offset).split('\n').length, message }
  }
}
