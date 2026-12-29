/**
 * Signed OSS media for the OhChat page. The renderer CSP only allows data:
 * images, so main fetches the signed URL and hands back a data URL; videos
 * stream from a blob: object URL instead of being base64'd whole.
 */
import { useEffect, useState } from 'react'
import { CMD, invoke } from '../store.ts'
import type { OhChatAttachment } from '../../shared/ohchat.ts'
import { Icon } from '../Icons.tsx'

const dataUrlCache = new Map<string, string>()

export function useMediaDataUrl(url: string): { dataUrl: string | null; error: string | null } {
  const [dataUrl, setDataUrl] = useState<string | null>(() => dataUrlCache.get(url) ?? null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const cached = dataUrlCache.get(url)
    if (cached) {
      setDataUrl(cached)
      return
    }
    let alive = true
    setDataUrl(null)
    setError(null)
    void invoke<string>(CMD.ohchatMedia, url)
      .then((value) => {
        dataUrlCache.set(url, value)
        if (alive) setDataUrl(value)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
    }
  }, [url])
  return { dataUrl, error }
}

export function AttachmentImage({
  url,
  alt,
  onZoom,
}: {
  url: string
  alt: string
  onZoom: (dataUrl: string) => void
}): React.JSX.Element {
  const { dataUrl, error } = useMediaDataUrl(url)
  if (error) return <span className="dim small">图片加载失败：{error}</span>
  if (!dataUrl) return <span className="dim small">图片加载中…</span>
  return (
    <img
      className="ohchat-attachment-img"
      src={dataUrl}
      alt={alt}
      loading="lazy"
      onClick={() => onZoom(dataUrl)}
    />
  )
}

export function AttachmentVideo({ url }: { url: string }): React.JSX.Element {
  const [objectUrl, setObjectUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    let created: string | null = null
    void fetch(url)
      .then(async (response) => {
        if (!response.ok) throw new Error(`视频加载失败 (${response.status})`)
        return response.blob()
      })
      .then((blob) => {
        if (!alive) return
        created = URL.createObjectURL(blob)
        setObjectUrl(created)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
      if (created) URL.revokeObjectURL(created)
    }
  }, [url])
  if (error) return <span className="dim small">{error}</span>
  if (!objectUrl) return <span className="dim small">视频加载中…</span>
  return <video className="ohchat-video" src={objectUrl} controls preload="metadata" />
}

export function AttachmentList({
  attachments,
  onZoom,
}: {
  attachments: OhChatAttachment[]
  onZoom: (dataUrl: string) => void
}): React.JSX.Element | null {
  if (attachments.length === 0) return null
  return (
    <div className="ohchat-attachments">
      {attachments.map((item, index) => {
        if (item.kind === 'image' || item.contentType.startsWith('image/')) {
          return <AttachmentImage key={index} url={item.url} alt={item.name} onZoom={onZoom} />
        }
        if (item.kind === 'video' || item.contentType.startsWith('video/')) {
          return <AttachmentVideo key={index} url={item.url} />
        }
        return (
          <button
            key={index}
            className="ohchat-attachment-file"
            title="在浏览器中打开"
            onClick={() => void invoke(CMD.openExternal, item.url)}
          >
            <Icon name="download" size={15} />
            <span>{item.name || '附件'}</span>
          </button>
        )
      })}
    </div>
  )
}

/** Markdown image override: remote signed URLs render through the main proxy. */
export function OhChatMarkdownImage({
  src,
  alt,
}: React.ImgHTMLAttributes<HTMLImageElement>): React.JSX.Element | null {
  if (typeof src !== 'string' || !src) return null
  if (src.startsWith('data:')) return <img src={src} alt={alt ?? ''} loading="lazy" />
  if (!/^https?:/i.test(src)) return null
  return <MarkdownRemoteImage url={src} alt={alt ?? ''} />
}

function MarkdownRemoteImage({ url, alt }: { url: string; alt: string }): React.JSX.Element {
  const { dataUrl, error } = useMediaDataUrl(url)
  if (error || !dataUrl) return <span className="dim small">{error ? '图片加载失败' : '图片加载中…'}</span>
  return <img className="ohchat-attachment-img" src={dataUrl} alt={alt} loading="lazy" />
}