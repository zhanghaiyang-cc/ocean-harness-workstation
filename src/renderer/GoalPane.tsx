import { useState } from 'react'
import type { GoalState } from '../shared/types.ts'
import { invoke, CMD } from './store.ts'
import { Icon } from './Icons.tsx'

interface Props {
  taskId: string
  goal: GoalState
}

const STATUS_TEXT: Record<GoalState['status'], string> = {
  running: '执行中',
  gate: '等待决策',
  done: '已达成',
  stopped: '已结束',
  failed: '失败',
}

/**
 * 右侧面板的目标页签：只读目标 + 已做/待做清单 + 轮数进度。
 * 目标不允许在这里改——纠偏靠执行中插话；这里只能重设剩余轮数。
 */
export function GoalPane({ taskId, goal }: Props): React.JSX.Element {
  const [rounds, setRounds] = useState(3)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  const apply = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      await invoke(CMD.goalSetMaxRounds, taskId, rounds)
      setSaved(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const percent = goal.maxRounds > 0 ? Math.min(100, Math.round((goal.round / goal.maxRounds) * 100)) : 0

  return (
    <div className="panel-body goal-pane">
      <div className="goal-pane-section">
        <div className="goal-pane-head">
          <Icon name="target" size={15} />
          <span>最终目标</span>
          <span className="dim small goal-pane-status">{STATUS_TEXT[goal.status]}</span>
        </div>
        <div className="goal-pane-objective">{goal.objective ?? '模型尚未设定目标…'}</div>
        <div className="dim small">目标由模型设定，如需纠偏请在执行中直接插话。</div>
      </div>

      <div className="goal-pane-section">
        <div className="goal-pane-head">
          <span>循环进度</span>
          <span className="dim small">第 {goal.round} / {goal.maxRounds} 轮 · 每轮 80 步</span>
        </div>
        <div className="goal-progress-track">
          <div className="goal-progress-fill" style={{ width: `${percent}%` }} />
        </div>
        {goal.lastNote && <div className="dim small goal-pane-note">上轮小结：{goal.lastNote}</div>}
      </div>

      <div className="goal-pane-section">
        <div className="goal-pane-head"><span>已做（{goal.done.length}）</span></div>
        {goal.done.length === 0 ? (
          <div className="dim small">暂无记录</div>
        ) : (
          <ul className="goal-list">
            {goal.done.map((item, index) => (
              <li key={index}><Icon name="check" size={13} /><span>{item}</span></li>
            ))}
          </ul>
        )}
      </div>

      <div className="goal-pane-section">
        <div className="goal-pane-head"><span>待做（{goal.todo.length}）</span></div>
        {goal.todo.length === 0 ? (
          <div className="dim small">暂无记录</div>
        ) : (
          <ul className="goal-list">
            {goal.todo.map((item, index) => (
              <li key={index}><Icon name="arrow-right" size={13} /><span>{item}</span></li>
            ))}
          </ul>
        )}
      </div>

      <div className="goal-pane-section">
        <div className="goal-pane-head"><span>重设轮数</span></div>
        <div className="goal-pane-reset">
          <label className="dim small goal-rounds-label">
            再跑
            <input
              className="goal-rounds-input"
              type="number"
              min={1}
              max={100}
              value={rounds}
              disabled={busy}
              onChange={(event) => {
                const n = Math.floor(Number(event.target.value))
                setRounds(Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 1)
                setSaved(false)
              }}
            />
            轮
          </label>
          <button className="primary small" disabled={busy} onClick={() => void apply()}>
            {busy ? '保存中…' : '应用'}
          </button>
        </div>
        <div className="dim small">总上限将变为 {goal.round + rounds} 轮（已用 {goal.round} + 新填 {rounds}）。停在继续关口时应用即视为继续。</div>
        {saved && <div className="dim small goal-pane-saved">已更新。</div>}
        {error && <div className="field-error">{error}</div>}
      </div>
    </div>
  )
}