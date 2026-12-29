import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icons.tsx'

interface Props {
  /** Tokens used in the current session context. */
  used: number
  /** Model context window in tokens. */
  size: number
  /** Optional heuristic split of the next request, reported by the context guard. */
  breakdown?: { system: number; tools: number; messages: number }
  /** True while the task's turn is running. */
  running?: boolean
  /** Called when the human asks for a compaction. */
  onCompact?: () => void | Promise<void>
}

/**
 * Context occupancy badge under the composer (images: "63%"). Shows a bar plus
 * a hover/popover card explaining usage and offering compact.
 */
export function ContextMeter({ used, size, breakdown, running, onCompact }: Props): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const handler = (event: MouseEvent): void => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('click', handler)
    return () => document.removeEventListener('click', handler)
  }, [open])
  const pct = size > 0 ? Math.min(100, Math.round((used / size) * 100)) : 0
  const level = pct >= 85 ? 'danger' : pct >= 60 ? 'warn' : 'ok'
  const canCompact = Boolean(onCompact) && size > 0 && used > 0 && !busy && !running

  const triggerCompact = (): void => {
    if (!canCompact || !onCompact) return
    setBusy(true)
    void Promise.resolve()
      .then(() => onCompact())
      .catch(() => undefined)
      .finally(() => setBusy(false))
  }

  return (
    <div className="ctx-meter" ref={ref}>
      <button
        className="ctx-trigger"
        onClick={(event) => {
          event.stopPropagation()
          setOpen((v) => !v)
        }}
        title="上下文窗口占用"
      >
        <span className="ctx-bar">
          <span className={`ctx-fill ${level}`} style={{ width: `${pct}%` }} />
        </span>
        <span className="ctx-pct">{pct}%</span>
      </button>

      {open && (
        <div className="ctx-card">
          <div className="ctx-card-head">
            <strong>上下文窗口</strong>
            <span className="dim">{pct}%</span>
          </div>
          <p className="dim small">
            达到窗口 80% 时会在本轮结束后自动压缩；也可以在本轮结束后手动压缩，摘要早期内容后保留最近原文，需等待片刻并消耗少量积分。
          </p>
          <div className="ctx-card-bar">
            <span className={`ctx-fill ${level}`} style={{ width: `${pct}%` }} />
          </div>
          <p className="dim small">
            {used.toLocaleString()} / {size.toLocaleString()} tokens
          </p>
          {breakdown ? <BreakdownBar breakdown={breakdown} /> : null}
          <button
            className="outline block"
            disabled={!canCompact}
            onClick={triggerCompact}
            title={!onCompact ? '当前会话不支持压缩' : running ? '本轮运行中，结束后再压缩' : '压缩上下文'}
          >
            <Icon name="archive" size={15} /> {busy ? '已请求…' : running ? '本轮结束后可压缩' : '压缩上下文'}
          </button>
        </div>
      )}
    </div>
  )
}

/** System prompt / tool schema / conversation split, as a stacked bar with a legend. */
function BreakdownBar({
  breakdown,
}: {
  breakdown: { system: number; tools: number; messages: number }
}): React.JSX.Element {
  const rows = [
    { key: 'system', label: '系统提示词', value: breakdown.system },
    { key: 'tools', label: '工具 schema', value: breakdown.tools },
    { key: 'messages', label: '对话消息', value: breakdown.messages },
  ]
  const total = rows.reduce((sum, row) => sum + Math.max(0, row.value), 0)
  const share = (value: number): string => (total > 0 ? `${(Math.max(0, value) / total) * 100}%` : '0%')
  return (
    <div className="ctx-breakdown">
      <div className="ctx-breakdown-bar" aria-hidden="true">
        {rows.map((row) =>
          total > 0 && row.value > 0 ? (
            <span
              key={row.key}
              className={`ctx-seg seg-${row.key}`}
              style={{ width: share(row.value) }}
              title={`${row.label} ${Math.round(row.value).toLocaleString()}`}
            />
          ) : null,
        )}
      </div>
      <div className="ctx-breakdown-legend">
        {rows.map((row) => (
          <span key={row.key} className="ctx-legend-item">
            <span className={`ctx-legend-dot seg-${row.key}`} />
            {row.label} {share(row.value)}
          </span>
        ))}
      </div>
    </div>
  )
}
