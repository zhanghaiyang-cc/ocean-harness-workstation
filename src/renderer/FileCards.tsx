/**
 * Files the agent handed over, rendered at the end of the turn.
 *
 * A card opens the file in the right-hand pane; the icon beside it opens a
 * window of its own. A file that has since been deleted stays visible but
 * disabled — the record of what was delivered should not vanish because the
 * disk changed.
 */
import { useEffect, useState } from 'react'
import { Icon } from './Icons.tsx'
import { baseName, errorText, formatSize, fsApi, type FileStat } from './files/fsApi.ts'
import { decodeFsError } from '../shared/fileError.ts'
import type { DeliverableFile } from '../shared/types.ts'
interface Props {
  files: DeliverableFile[]
  /** How the row was recognised; a tool-call guess is styled as secondary. */
  source: 'present' | 'tool'
  onOpen: (path: string) => void
  onDetach: (path: string) => void
}

export function FileCards({ files, source, onOpen, onDetach }: Props): React.JSX.Element {
  return (
    <div className="file-cards">
      <div className="file-cards-title">
        {source === 'present' ? '交付的文件' : '生成的文件'}
      </div>
      {files.map((file) => (
        <FileCard key={file.path} file={file} source={source} onOpen={onOpen} onDetach={onDetach} />
      ))}
    </div>
  )
}

function FileCard({
  file,
  source,
  onOpen,
  onDetach,
}: {
  file: DeliverableFile
  source: 'present' | 'tool'
  onOpen: (path: string) => void
  onDetach: (path: string) => void
}): React.JSX.Element {
  const [stat, setStat] = useState<FileStat | null>(null)
  // A missing file and an unreadable one are different facts: the first is
  // gone, the second still exists but sits outside the allowlisted roots. Only
  // the first may claim「已被删除」; the second stays closed but says why.
  const [problem, setProblem] = useState<string | null>(null)

  // Stat once per path: the card must not claim a size or offer a viewer for
  // a file that is gone.
  useEffect(() => {
    let alive = true
    setProblem(null)
    setStat(null)
    void fsApi
      .stat(file.path)
      .then((result) => {
        if (alive) setStat(result)
      })
      .catch((error: unknown) => {
        if (!alive) return
        setProblem(problemText(error))
        console.error('读取交付文件失败', errorText(error))
      })
    return () => {
      alive = false
    }
  }, [file.path])

  const name = baseName(file.path)
  return (
    <div className={`file-card ${source} ${problem ? 'missing' : ''}`}>
      <button
        className="file-card-main"
        disabled={problem !== null}
        onClick={() => onOpen(file.path)}
        title={file.path}
      >
        <span className="file-card-ico"><Icon name="archive" size={15} /></span>
        <span className="file-card-text">
          <span className="file-card-name">{name}</span>
          <span className="file-card-meta">
            {problem ?? (stat ? formatSize(stat.size) : '…')}
            {file.description ? ` · ${file.description}` : ''}
          </span>
        </span>
      </button>
      <button
        className="icon-btn"
        disabled={problem !== null}
        title="在新窗口中打开"
        onClick={() => onDetach(file.path)}
      >
        <Icon name="arrow-up" size={14} />
      </button>
    </div>
  )
}

/** A missing file and a forbidden one read differently to the user. */
function problemText(error: unknown): string {
  return decodeFsError(error).code === 'denied' ? '无权读取' : '文件已被删除'
}
