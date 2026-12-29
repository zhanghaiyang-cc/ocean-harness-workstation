/**
 * PDF preview with paging and zoom. Read-only.
 *
 * The worker is bundled by Vite rather than fetched from a CDN: the renderer
 * CSP only allows `self` scripts, and a document must not be able to make the
 * app load third-party code.
 */
import { useEffect, useRef, useState } from 'react'
import * as pdfjs from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { errorText, fsApi, type FileStat } from '../fsApi.ts'

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl

export function PdfViewer({ file }: { file: FileStat }): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const docRef = useRef<pdfjs.PDFDocumentProxy | null>(null)
  // The loading task owns the worker; destroying the document alone would leak it.
  const taskRef = useRef<pdfjs.PDFDocumentLoadingTask | null>(null)
  const [page, setPage] = useState(1)
  const [pages, setPages] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    setPage(1)
    const task = (async () => {
      const payload = await fsApi.readBinary(file.path)
      const bytes = Uint8Array.from(atob(payload.base64), (ch) => ch.charCodeAt(0))
      const loading = pdfjs.getDocument({ data: bytes })
      taskRef.current = loading
      const doc = await loading.promise
      if (!alive) return
      docRef.current = doc
      setPages(doc.numPages)
      setLoading(false)
    })()
    void task.catch((cause: unknown) => {
      if (alive) {
        setError(errorText(cause))
        setLoading(false)
      }
    })
    return () => {
      alive = false
      docRef.current = null
      void taskRef.current?.destroy()
      taskRef.current = null
    }
  }, [file.path])

  useEffect(() => {
    const doc = docRef.current
    const canvas = canvasRef.current
    if (!doc || !canvas || pages === 0) return
    let cancelled = false
    let rendered: pdfjs.RenderTask | null = null
    void (async () => {
      try {
        const target = await doc.getPage(page)
        if (cancelled) return
        const viewport = target.getViewport({ scale: zoom })
        canvas.width = Math.floor(viewport.width)
        canvas.height = Math.floor(viewport.height)
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        rendered = target.render({ canvasContext: ctx, viewport, canvas })
        await rendered.promise
      } catch (cause) {
        if (!cancelled) setError(errorText(cause))
      }
    })()
    return () => {
      cancelled = true
      rendered?.cancel()
    }
  }, [page, zoom, pages])

  return (
    <div className="viewer viewer-pdf">
      <div className="viewer-bar">
        <button className="ghost small" onClick={() => setPage((n) => Math.max(1, n - 1))} disabled={page <= 1}>
          上一页
        </button>
        <span className="viewer-meta">
          {page} / {pages || '…'}
        </span>
        <button className="ghost small" onClick={() => setPage((n) => Math.min(pages, n + 1))} disabled={page >= pages}>
          下一页
        </button>
        <span className="viewer-spacer" />
        <button className="ghost small" onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}>
          −
        </button>
        <span className="viewer-meta">{Math.round(zoom * 100)}%</span>
        <button className="ghost small" onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}>
          +
        </button>
      </div>
      {loading && <div className="viewer-note">加载中…</div>}
      {error && <div className="viewer-note error">{error}</div>}
      <div className="viewer-scroll pdf-scroll">
        <canvas ref={canvasRef} className="pdf-canvas" />
      </div>
    </div>
  )
}
