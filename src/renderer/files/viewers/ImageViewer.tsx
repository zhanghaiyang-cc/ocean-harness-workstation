/**
 * Image viewer with crop, freehand pen and download.
 *
 * Two layers: the image itself and a canvas the same size that collects
 * strokes. Export composites both, applies the crop rectangle, and writes a
 * NEW file — the original is never modified.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from '../../Icons.tsx'
import { CMD, invoke } from '../../store.ts'
import { errorText, fileUrl, formatSize, type FileStat } from '../fsApi.ts'

const PEN_COLORS = ['#e5484d', '#f5a524', '#30a46c', '#3e63dd', '#8e4ec6', '#111111', '#ffffff']
const PEN_SIZES = [3, 6, 12]

type Tool = 'view' | 'pen' | 'crop'

interface Stroke {
  color: string
  size: number
  points: Array<{ x: number; y: number }>
}

export function ImageViewer({ file }: { file: FileStat }): React.JSX.Element {
  const imgRef = useRef<HTMLImageElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [tool, setTool] = useState<Tool>('view')
  const [color, setColor] = useState(PEN_COLORS[0])
  const [size, setSize] = useState(PEN_SIZES[1])
  const [strokes, setStrokes] = useState<Stroke[]>([])
  const [undone, setUndone] = useState<Stroke[]>([])
  const [crop, setCrop] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const drawing = useRef<{ stroke: Stroke; start?: { x: number; y: number } } | null>(null)

  const redraw = useCallback(() => {
    const canvas = canvasRef.current
    const img = imgRef.current
    if (!canvas || !img) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    for (const stroke of strokes) {
      if (stroke.points.length === 0) continue
      ctx.strokeStyle = stroke.color
      ctx.lineWidth = stroke.size
      ctx.beginPath()
      ctx.moveTo(stroke.points[0].x, stroke.points[0].y)
      for (const point of stroke.points.slice(1)) ctx.lineTo(point.x, point.y)
      ctx.stroke()
    }
    if (crop) {
      ctx.save()
      ctx.fillStyle = 'rgba(0,0,0,.45)'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.clearRect(crop.x, crop.y, crop.w, crop.h)
      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = 1.5
      ctx.strokeRect(crop.x, crop.y, crop.w, crop.h)
      ctx.restore()
    }
  }, [strokes, crop])

  // Canvas backing size must match the displayed size, or strokes land off
  // the pixels they were drawn on when the pane is resized.
  //
  // The observer alone is not enough: an image that has not decoded yet reports
  // a zero box, and once it decodes the element's box may not change again, so
  // no resize callback fires and the canvas stays 0x0. `onLoad` syncs too.
  const syncCanvas = useCallback((): void => {
    const img = imgRef.current
    const canvas = canvasRef.current
    if (!img || !canvas) return
    const width = img.clientWidth
    const height = img.clientHeight
    if (width === 0 || height === 0) return
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    setNatural({ w: img.naturalWidth, h: img.naturalHeight })
    redraw()
  }, [redraw])

  useEffect(() => {
    const img = imgRef.current
    if (!img) return
    syncCanvas()
    const observer = new ResizeObserver(syncCanvas)
    observer.observe(img)
    return () => observer.disconnect()
  }, [syncCanvas])

  useEffect(() => {
    redraw()
  }, [redraw])

  const toCanvasPoint = (event: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    if (tool === 'view') return
    event.currentTarget.setPointerCapture(event.pointerId)
    const point = toCanvasPoint(event)
    if (tool === 'pen') {
      const stroke: Stroke = { color, size, points: [point] }
      drawing.current = { stroke }
      // Capture the stroke, not the ref: React may run this updater after
      // pointerup has already cleared `drawing.current`.
      setStrokes((current) => [...current, stroke])
      // A new stroke invalidates anything that was undone.
      setUndone([])
    } else {
      drawing.current = { stroke: { color, size, points: [] }, start: point }
      setCrop({ x: point.x, y: point.y, w: 0, h: 0 })
    }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const active = drawing.current
    if (!active) return
    const point = toCanvasPoint(event)
    if (tool === 'pen') {
      active.stroke.points.push(point)
      redraw()
    } else if (active.start) {
      const x = Math.min(active.start.x, point.x)
      const y = Math.min(active.start.y, point.y)
      const w = Math.abs(point.x - active.start.x)
      const h = Math.abs(point.y - active.start.y)
      setCrop({ x, y, w, h })
    }
  }

  const onPointerUp = (): void => {
    const active = drawing.current
    drawing.current = null
    if (tool === 'crop' && crop && (crop.w < 4 || crop.h < 4)) setCrop(null)
    if (tool === 'pen' && active && active.stroke.points.length === 1) {
      // A single click should still leave a dot.
      active.stroke.points.push(active.stroke.points[0])
      redraw()
    }
  }

  const undo = (): void => {
    const last = strokes[strokes.length - 1]
    if (!last) return
    setStrokes((current) => current.slice(0, -1))
    setUndone((current) => [...current, last])
  }

  const redo = (): void => {
    const last = undone[undone.length - 1]
    if (!last) return
    setUndone((current) => current.slice(0, -1))
    setStrokes((current) => [...current, last])
  }

  const clear = (): void => {
    setStrokes([])
    setUndone([])
    setCrop(null)
    setStatus(null)
  }

  /** Composite image + strokes, apply the crop, and hand back PNG bytes. */
  const renderExport = async (): Promise<Uint8Array | null> => {
    const img = imgRef.current
    if (!img || !natural) return null
    const scaleX = natural.w / img.clientWidth
    const scaleY = natural.h / img.clientHeight
    const region = crop && crop.w > 0 && crop.h > 0
      ? { x: Math.round(crop.x * scaleX), y: Math.round(crop.y * scaleY), w: Math.round(crop.w * scaleX), h: Math.round(crop.h * scaleY) }
      : { x: 0, y: 0, w: natural.w, h: natural.h }
    const out = document.createElement('canvas')
    out.width = Math.max(1, region.w)
    out.height = Math.max(1, region.h)
    const ctx = out.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(img, region.x, region.y, region.w, region.h, 0, 0, region.w, region.h)
    // Strokes were drawn in display coordinates; scale them into source space.
    ctx.save()
    ctx.scale(scaleX, scaleY)
    ctx.translate(-(region.x / scaleX), -(region.y / scaleY))
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    for (const stroke of strokes) {
      if (stroke.points.length === 0) continue
      ctx.strokeStyle = stroke.color
      ctx.lineWidth = stroke.size
      ctx.beginPath()
      ctx.moveTo(stroke.points[0].x, stroke.points[0].y)
      for (const point of stroke.points.slice(1)) ctx.lineTo(point.x, point.y)
      ctx.stroke()
    }
    ctx.restore()
    const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/png'))
    if (!blob) return null
    return new Uint8Array(await blob.arrayBuffer())
  }

  const exportImage = async (as: boolean): Promise<void> => {
    setError(null)
    setStatus(null)
    try {
      const bytes = await renderExport()
      if (!bytes) throw new Error('无法生成图片')
      const channel = as ? CMD.imageExportAs : CMD.imageExport
      const result = await invoke<{ path: string }>(channel, file.path, Array.from(bytes))
      setStatus(`已保存到 ${result.path}`)
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  return (
    <div className="viewer viewer-image">
      <div className="viewer-bar">
        <button className={`ghost small ${tool === 'pen' ? 'active' : ''}`} onClick={() => setTool(tool === 'pen' ? 'view' : 'pen')} title="画笔">
          <Icon name="pencil" size={13} />画笔
        </button>
        <button className={`ghost small ${tool === 'crop' ? 'active' : ''}`} onClick={() => setTool(tool === 'crop' ? 'view' : 'crop')} title="裁剪">
          <Icon name="filter" size={13} />裁剪
        </button>
        {tool === 'pen' && (
          <>
            <span className="pen-colors">
              {PEN_COLORS.map((value) => (
                <button
                  key={value}
                  className={`pen-color ${value === color ? 'active' : ''}`}
                  style={{ background: value }}
                  onClick={() => setColor(value)}
                  aria-label={`画笔颜色 ${value}`}
                />
              ))}
            </span>
            <span className="pen-sizes">
              {PEN_SIZES.map((value) => (
                <button
                  key={value}
                  className={`ghost small ${value === size ? 'active' : ''}`}
                  onClick={() => setSize(value)}
                >
                  {value}
                </button>
              ))}
            </span>
          </>
        )}
        <span className="viewer-spacer" />
        {natural && <span className="viewer-meta">{natural.w}×{natural.h} · {formatSize(file.size)}</span>}
        <button className="ghost small" onClick={undo} disabled={strokes.length === 0} title="撤销">
          撤销
        </button>
        <button className="ghost small" onClick={redo} disabled={undone.length === 0} title="重做">
          重做
        </button>
        <button className="ghost small" onClick={clear} disabled={strokes.length === 0 && !crop}>清空</button>
        <button className="ghost small" onClick={() => void exportImage(true)} title="另存为…">
          <Icon name="download" size={13} />另存为
        </button>
        <button className="primary small" onClick={() => void exportImage(false)} title="保存为新文件，不改动原图">
          <Icon name="download" size={13} />下载
        </button>
      </div>
      {status && <div className="viewer-status">{status}</div>}
      {error && <div className="viewer-status error">{error}</div>}
      {loadFailed && <div className="viewer-status error">图片无法加载</div>}
      <div className="viewer-canvas-wrap">
        <div className="viewer-canvas-box">
          <img
            ref={imgRef}
            className="viewer-image"
            src={fileUrl(file.path)}
            alt={file.name}
            draggable={false}
            // The scheme is its own origin, so without CORS the canvas would be
            // tainted and the annotation export would throw.
            crossOrigin="anonymous"
            onLoad={() => {
              setLoadFailed(false)
              syncCanvas()
            }}
            onError={() => setLoadFailed(true)}
          />
          <canvas
            ref={canvasRef}
            className={`viewer-draw ${tool === 'view' ? 'passthrough' : ''}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          />
        </div>
      </div>
    </div>
  )
}
