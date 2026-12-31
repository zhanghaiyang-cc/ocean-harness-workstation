/**
 * Transparent overlay page (#overlay): draws the simulated pointer markers the
 * workstation sends for computer-use actions. Renders into a per-display
 * window; global screen points are converted to window-local CSS pixels by
 * subtracting the origin attached to every payload. Purely presentational:
 * never listens for input, never takes focus.
 */
import { useEffect, useState } from 'react'

interface Point { x: number; y: number }

interface Marker {
  kind: 'click' | 'drag' | 'scroll'
  x: number
  y: number
  points?: Point[]
  button?: 'left' | 'right' | 'middle'
  clickCount?: number
  direction?: 'up' | 'down' | 'left' | 'right'
  at: number
}

const MAX_MARKERS = 8
const TTL_MS: Record<Marker['kind'], number> = { click: 1500, drag: 2000, scroll: 1500 }

let markerSeq = 0

export function CursorOverlayHost(): React.JSX.Element {
  const [markers, setMarkers] = useState<Array<Marker & { id: number }>>([])

  useEffect(() => {
    const api = (window as unknown as { api?: { onOverlay?: (handler: (payload: unknown) => void) => () => void } }).api
    if (!api?.onOverlay) return
    const add = (payload: unknown): void => {
      if (!payload || typeof payload !== 'object') return
      const raw = payload as Record<string, unknown>
      const origin = raw.origin as Point | undefined
      const kind = raw.kind
      if (!origin || (kind !== 'click' && kind !== 'drag' && kind !== 'scroll')) return
      const local = (point: Point): Point => ({ x: point.x - origin.x, y: point.y - origin.y })
      let marker: Marker
      if (kind === 'drag') {
        const points = Array.isArray(raw.points) ? (raw.points as Point[]) : []
        if (points.length < 2) return
        marker = { kind, x: 0, y: 0, points: points.map(local), at: Date.now() }
      } else {
        if (typeof raw.x !== 'number' || typeof raw.y !== 'number') return
        const point = local({ x: raw.x, y: raw.y })
        marker = {
          kind,
          x: point.x,
          y: point.y,
          button: raw.button as Marker['button'],
          clickCount: typeof raw.clickCount === 'number' ? raw.clickCount : 1,
          direction: raw.direction as Marker['direction'],
          at: Date.now(),
        }
      }
      const id = ++markerSeq
      setMarkers((list) => [...list, { ...marker, id }].slice(-MAX_MARKERS))
      window.setTimeout(() => {
        setMarkers((list) => list.filter((entry) => entry.id !== id))
      }, TTL_MS[kind])
    }
    return api.onOverlay(add)
  }, [])

  return (
    <div className="cursor-overlay">
      {markers.map((marker) => (
        <MarkerView key={marker.id} marker={marker} />
      ))}
    </div>
  )
}

function MarkerView({ marker }: { marker: Marker }): React.JSX.Element {
  if (marker.kind === 'drag') {
    const points = marker.points ?? []
    const start = points[0]
    const end = points[points.length - 1]
    const d = points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${point.y}`).join(' ')
    return (
      <>
        <svg className="cursor-overlay-trail" width="100%" height="100%">
          <defs>
            <linearGradient id={`trail-${marker.at}`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="rgba(61,75,99,.25)" />
              <stop offset="100%" stopColor="rgba(61,75,99,.9)" />
            </linearGradient>
          </defs>
          <path d={d} fill="none" stroke={`url(#trail-${marker.at})`} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx={end.x} cy={end.y} r="4" fill="#3D4B63" stroke="#E8EDF5" strokeWidth="1.2" />
        </svg>
        <CursorArrow x={start.x} y={start.y} opacity={0.55} />
        <CursorArrow x={end.x} y={end.y} />
      </>
    )
  }
  return (
    <>
      <CursorArrow x={marker.x} y={marker.y} />
      {marker.kind === 'click' && <ClickRipple x={marker.x} y={marker.y} clickCount={marker.clickCount ?? 1} button={marker.button} />}
      {marker.kind === 'scroll' && <ScrollHint x={marker.x} y={marker.y} direction={marker.direction} />}
    </>
  )
}

/** Dark blue-gray mouse pointer arrow (tip anchored at its point). */
function CursorArrow({ x, y, opacity = 1 }: { x: number; y: number; opacity?: number }): React.JSX.Element {
  return (
    <svg
      className="cursor-overlay-pointer"
      style={{ left: x, top: y, opacity }}
      width="26"
      height="26"
      viewBox="0 0 26 26"
    >
      <path
        d="M2 2 L2 21 L7.2 16.4 L10.6 23.6 L13.8 22.2 L10.4 15.2 L17.2 15.2 Z"
        fill="#3D4B63"
        stroke="#E8EDF5"
        strokeWidth="1.2"
        strokeLinejoin="round"
        style={{ filter: 'drop-shadow(0 1px 3px rgba(15,23,42,.35))' }}
      />
    </svg>
  )
}

function ClickRipple({ x, y, clickCount, button }: { x: number; y: number; clickCount: number; button?: string }): React.JSX.Element {
  const color = button === 'right' ? '#3D4B63' : button === 'middle' ? '#5A6B85' : '#4A5A78'
  const rings = Array.from({ length: Math.min(2, Math.max(1, clickCount)) }, (_, index) => index)
  return (
    <>
      {rings.map((index) => (
        <span
          key={index}
          className="cursor-overlay-ripple"
          style={{
            left: x,
            top: y,
            borderColor: color,
            animationDelay: `${index * 80}ms`,
          }}
        />
      ))}
    </>
  )
}

function ScrollHint({ x, y, direction }: { x: number; y: number; direction?: string }): React.JSX.Element {
  const arrow = direction === 'up' ? '↑' : direction === 'down' ? '↓' : direction === 'left' ? '←' : '→'
  return (
    <span className="cursor-overlay-scroll" style={{ left: x + 18, top: y + 18 }}>
      {arrow}
    </span>
  )
}
