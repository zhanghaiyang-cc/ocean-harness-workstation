/**
 * Video and audio playback.
 *
 * The src is an `oh-file://` URL, so the element streams from disk with Range
 * support — seeking a large video does not re-download it. Annotation is
 * image-only by design; a media file here is for viewing.
 */
import { fileUrl, type FileStat } from '../fsApi.ts'

export function MediaViewer({ file }: { file: FileStat }): React.JSX.Element {
  const src = fileUrl(file.path)
  return (
    <div className="viewer viewer-media">
      {file.kind === 'video' ? (
        <video className="viewer-video" src={src} controls preload="metadata" />
      ) : (
        <div className="viewer-audio-wrap">
          <audio className="viewer-audio" src={src} controls preload="metadata" />
        </div>
      )}
    </div>
  )
}
