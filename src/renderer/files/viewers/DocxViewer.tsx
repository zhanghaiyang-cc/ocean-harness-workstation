/**
 * Word document preview. Read-only by design: writing a .docx back means
 * rewriting OOXML, which reliably breaks styles, numbering and embedded
 * charts — a broken document is worse than a read-only one.
 */
import { useEffect, useRef, useState } from 'react'
import { renderAsync } from 'docx-preview'
import { errorText, fsApi, type FileStat } from '../fsApi.ts'

export function DocxViewer({ file }: { file: FileStat }): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    void fsApi
      .readBinary(file.path)
      .then(async (payload) => {
        if (!alive || !host.current) return
        const bytes = Uint8Array.from(atob(payload.base64), (ch) => ch.charCodeAt(0))
        host.current.replaceChildren()
        await renderAsync(bytes.buffer as ArrayBuffer, host.current, undefined, {
          className: 'docx-body',
          inWrapper: true,
          ignoreWidth: true,
          ignoreHeight: true,
          breakPages: false,
        })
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
  }, [file.path])

  return (
    <div className="viewer viewer-docx">
      <div className="viewer-bar">
        <span className="viewer-meta">只读预览</span>
      </div>
      {loading && <div className="viewer-note">加载中…</div>}
      {error && <div className="viewer-note error">{error}</div>}
      <div className="viewer-scroll docx-scroll" ref={host} />
    </div>
  )
}
