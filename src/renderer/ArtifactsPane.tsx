import { useMemo, useState } from 'react'
import { sessionArtifacts } from '../shared/sessionArtifacts.ts'
import type { TimelineEvent } from '../shared/types.ts'
import { FileCards } from './FileCards.tsx'
import { Icon } from './Icons.tsx'

export interface ArtifactSession {
  id: string
  cwd: string | null
  timeline: TimelineEvent[]
}

export function ArtifactsPane({ session, onOpen, onDetach }: {
  session: ArtifactSession | null
  onOpen: (path: string) => void
  onDetach: (path: string) => void
}): React.JSX.Element {
  const [expanded, setExpanded] = useState<string | null>(null)
  const { files, images } = useMemo(() => sessionArtifacts(session?.timeline ?? [], session?.cwd ?? ''),
    [session?.timeline, session?.cwd])
  if (!files.length && !images.length) return (
    <div className="panel-empty">
      <Icon name="library" size={24} />
      <p>{session ? '当前会话暂无产物' : '选择一个会话查看产物'}</p>
    </div>
  )
  return (
    <div className="panel-body artifacts-pane">
      {(['present', 'tool'] as const).map((source) => {
        const group = files.filter((file) => file.source === source)
        return group.length ? <FileCards key={source} files={group} source={source} onOpen={onOpen} onDetach={onDetach} /> : null
      })}
      {images.length > 0 && <div className="file-cards">
        <div className="file-cards-title">图片素材 · {images.length}</div>
        <div className="artifact-images">
          {images.map((src, i) => (
            <button key={i} aria-pressed={expanded === src} onClick={() => setExpanded(expanded === src ? null : src)}>
              <img loading="lazy" src={src} alt={`图片素材 ${i + 1}`} />
            </button>
          ))}
        </div>
      </div>}
    </div>
  )
}
