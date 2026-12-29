import { useEffect, useRef, useState } from 'react'
import type { QueuedPrompt } from '../shared/types.ts'

interface Props {
  queue: QueuedPrompt[]
  /** Interrupting a turn is only meaningful while one is running. */
  running: boolean
  onSteer: (id: string) => void
  onEdit: (id: string, text: string) => void
  onRemove: (id: string) => void
  onMove: (id: string, toIndex: number) => void
}

/**
 * Messages waiting behind the running turn. Rows reorder by dragging the grip on
 * the left; the three actions on the right are 插话 / 修改 / 删除.
 */
export function QueueList(props: Props): React.JSX.Element {
  const { queue } = props
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)
  const rows = useRef(new Map<string, HTMLDivElement>())

  // An entry can leave the queue (sent, steered, deleted) while being edited.
  useEffect(() => {
    if (editingId && !queue.some((entry) => entry.id === editingId)) setEditingId(null)
  }, [queue, editingId])

  const commitEdit = (id: string): void => {
    const text = editingText.trim()
    if (text) props.onEdit(id, text)
    setEditingId(null)
  }

  const indexAt = (clientY: number): number => {
    let index = queue.length
    for (let i = 0; i < queue.length; i += 1) {
      const rect = rows.current.get(queue[i].id)?.getBoundingClientRect()
      if (rect && clientY < rect.top + rect.height / 2) {
        index = i
        break
      }
    }
    return index
  }

  return (
    <div className="queue-list" role="list" aria-label="排队消息">
      {queue.map((entry, index) => {
        const editing = editingId === entry.id
        return (
          <div
            key={entry.id}
            role="listitem"
            ref={(node) => {
              if (node) rows.current.set(entry.id, node)
              else rows.current.delete(entry.id)
            }}
            className={[
              'queue-row',
              dragId === entry.id ? 'dragging' : '',
              dropIndex === index && dragId && dragId !== entry.id ? 'drop-before' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            draggable={!editing}
            onDragStart={(event) => {
              setDragId(entry.id)
              event.dataTransfer.effectAllowed = 'move'
              // Firefox refuses to start a drag without payload.
              event.dataTransfer.setData('text/plain', entry.id)
            }}
            onDragOver={(event) => {
              if (!dragId) return
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
              setDropIndex(indexAt(event.clientY))
            }}
            onDrop={(event) => {
              event.preventDefault()
              const id = dragId ?? event.dataTransfer.getData('text/plain')
              const to = dropIndex ?? index
              setDragId(null)
              setDropIndex(null)
              if (id && id !== entry.id) props.onMove(id, to)
            }}
            onDragEnd={() => {
              setDragId(null)
              setDropIndex(null)
            }}
          >
            <span className="queue-grip" title="拖动调整顺序" aria-hidden="true">
              ⋮⋮
            </span>
            {editing ? (
              <textarea
                className="queue-edit"
                rows={1}
                autoFocus
                value={editingText}
                onChange={(event) => setEditingText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    if (event.nativeEvent.isComposing) return
                    event.preventDefault()
                    commitEdit(entry.id)
                  } else if (event.key === 'Escape') {
                    setEditingId(null)
                  }
                }}
                onBlur={() => commitEdit(entry.id)}
              />
            ) : (
              <span className="queue-text" title={entry.text}>
                {entry.text}
              </span>
            )}
            <span className="queue-actions">
              <button
                type="button"
                className="queue-action"
                disabled={!props.running}
                title={props.running ? '插话：打断本轮并立即发送' : '仅运行中可插话'}
                onClick={() => props.onSteer(entry.id)}
              >
                ↵ 插话
              </button>
              <button
                type="button"
                className="queue-action icon"
                title="修改"
                onClick={() => {
                  setEditingId(entry.id)
                  setEditingText(entry.text)
                }}
              >
                ✎
              </button>
              <button
                type="button"
                className="queue-action icon"
                title="删除"
                onClick={() => props.onRemove(entry.id)}
              >
                🗑
              </button>
            </span>
          </div>
        )
      })}
    </div>
  )
}
