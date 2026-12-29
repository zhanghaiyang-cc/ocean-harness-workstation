/**
 * Image attachments render as real thumbnails instead of filename chips.
 *
 * The renderer cannot load `file://` URLs, so each path is fetched once over
 * IPC as a data URL and cached for the rest of the session; the same cache
 * feeds the full-size lightbox.
 */
import { useEffect, useState } from 'react'
import type { PromptAttachment } from '../shared/types.ts'
import { CMD, invoke } from './store.ts'
import { Icon } from './Icons.tsx'

const cache = new Map<string, string>()
const inflight = new Map<string, Promise<string>>()

function loadImage(path: string): Promise<string> {
  const cached = cache.get(path)
  if (cached) return Promise.resolve(cached)
  const pending = inflight.get(path)
  if (pending) return pending
  const task = invoke<string>(CMD.readImagePreview, path)
    .then((url) => {
      cache.set(path, url)
      inflight.delete(path)
      return url
    })
    .catch((error: unknown) => {
      inflight.delete(path)
      throw error
    })
  inflight.set(path, task)
  return task
}

export function useImageDataUrl(path: string): string | null {
  const [url, setUrl] = useState<string | null>(() => cache.get(path) ?? null)
  useEffect(() => {
    const cached = cache.get(path)
    if (cached) {
      setUrl(cached)
      return
    }
    setUrl(null)
    let alive = true
    loadImage(path)
      .then((value) => {
        if (alive) setUrl(value)
      })
      .catch(() => {
        // Keep the placeholder; the tooltip still carries name and path.
      })
    return () => {
      alive = false
    }
  }, [path])
  return url
}

export function ImageThumb(props: {
  att: PromptAttachment
  onOpen: () => void
  onRemove?: () => void
}): React.JSX.Element {
  const url = useImageDataUrl(props.att.path)
  return (
    <span className="attachment-thumb" title={`${props.att.name}\n${props.att.path}`}>
      <button
        type="button"
        className="attachment-thumb-btn"
        onClick={props.onOpen}
        aria-label={`放大查看 ${props.att.name}`}
      >
        {url ? (
          <img src={url} alt={props.att.name} draggable={false} />
        ) : (
          <span className="attachment-thumb-loading" />
        )}
      </button>
      {props.onRemove && (
        <button
          type="button"
          className="attachment-thumb-remove"
          title="移除"
          aria-label="移除"
          onClick={props.onRemove}
        >
          <Icon name="close" size={11} strokeWidth={2.4} />
        </button>
      )}
    </span>
  )
}

/** Full-window preview; ← → page through the composer's images, Esc closes. */
export function ImageLightbox(props: {
  images: PromptAttachment[]
  index: number
  onChange: (index: number) => void
  onClose: () => void
}): React.JSX.Element | null {
  const { images, onChange, onClose } = props
  const count = images.length
  // Clamp: the composer can shrink the list while the viewer is still mounted.
  const index = count === 0 ? 0 : Math.min(Math.max(props.index, 0), count - 1)
  const att = images[index]
  const url = useImageDataUrl(att?.path ?? '')

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
      }
      if (count <= 1) return
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        event.stopPropagation()
        onChange((index - 1 + count) % count)
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        event.stopPropagation()
        onChange((index + 1) % count)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [index, count, onChange, onClose])

  if (!att) return null
  const go = (delta: number): void => onChange((index + delta + count) % count)

  return (
    <div className="overlay image-lightbox" onClick={onClose}>
      <div className="image-lightbox-body" onClick={(event) => event.stopPropagation()}>
        {url ? (
          <img className="image-lightbox-img" src={url} alt={att.name} draggable={false} />
        ) : (
          <div className="image-lightbox-loading">加载中…</div>
        )}
        <div className="image-lightbox-caption">
          <span className="image-lightbox-name">{att.name}</span>
          <span className="image-lightbox-path" title={att.path}>
            {att.path}
          </span>
          {count > 1 && (
            <span className="image-lightbox-count">
              {index + 1} / {count}
            </span>
          )}
        </div>
        {count > 1 && (
          <>
            <button
              type="button"
              className="image-lightbox-nav prev"
              title="上一张（←）"
              aria-label="上一张"
              onClick={() => go(-1)}
            >
              <Icon name="chevron-right" size={22} />
            </button>
            <button
              type="button"
              className="image-lightbox-nav next"
              title="下一张（→）"
              aria-label="下一张"
              onClick={() => go(1)}
            >
              <Icon name="chevron-right" size={22} />
            </button>
          </>
        )}
        <button
          type="button"
          className="image-lightbox-close"
          title="关闭（Esc）"
          aria-label="关闭"
          onClick={onClose}
        >
          <Icon name="close" size={18} />
        </button>
      </div>
    </div>
  )
}