import { useState } from 'react'
import type { GoalState } from '../shared/types.ts'
import { invoke, CMD } from './store.ts'
import { Icon } from './Icons.tsx'

interface Props {
  taskId: string
  goal: GoalState
  /** Hide the bar for the current goal state; omitted when it cannot be closed. */
  onDismiss?: () => void
}

const DISMISS_STORAGE_KEY = 'oh.goalCardDismissals'

/** Snapshot of the goal state a dismissal applies to: a later round/gate reopens the bar. */
export function goalCardFingerprint(goal: GoalState): string {
  return [goal.status, goal.round, goal.gate?.id ?? '', goal.error ?? ''].join('|')
}

export function readGoalCardDismissals(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(DISMISS_STORAGE_KEY) ?? 'null') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, string> = {}
    for (const [taskId, fingerprint] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof fingerprint === 'string') result[taskId] = fingerprint
    }
    return result
  } catch {
    return {}
  }
}

export function saveGoalCardDismissals(value: Record<string, string>): void {
  try {
    localStorage.setItem(DISMISS_STORAGE_KEY, JSON.stringify(value))
  } catch {
    /* ignore */
  }
}

/**
 * 目标任务的人工关口：跑满轮数问是否继续 / 失败与重启续跑。
 * 渲染在消息区 composer 上方，与计划关口同一位置语义。
 */
export function GoalGateCard({ taskId, goal, onDismiss }: Props): React.JSX.Element | null {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rounds, setRounds] = useState<number | null>(null)

  const gate = goal.gate
  const wanted = rounds ?? gate?.defaultRounds ?? 3

  const resolve = async (optionId: 'continue' | 'finish'): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await invoke(CMD.goalGateResolve, taskId, optionId, wanted)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="plan-gate-wrap">
      <div className="plan-stage-bar">
        <Icon name="target" size={14} />
        <span>目标 · {goal.objective ?? '设定中'}</span>
        <span className="dim small">第 {goal.round} / {goal.maxRounds} 轮{goal.status === 'done' ? ' · 已达成' : goal.status === 'stopped' ? ' · 已结束' : ''}</span>
        {onDismiss && !gate ? (
          <>
            <span style={{ flex: 1 }} />
            <button
              className="ghost small goal-bar-dismiss"
              title="关闭目标提示"
              aria-label="关闭目标提示"
              onClick={onDismiss}
            >
              <Icon name="close" size={13} />
            </button>
          </>
        ) : null}
      </div>

      {gate && (
        <div className="choice-card">
          <div className="choice-head">
            <span><Icon name="warning" size={15} /></span>
            <span>{gate.title}</span>
          </div>
          {gate.detail && <pre className="plan-gate-detail">{gate.detail}</pre>}
          <div className="goal-gate-rounds">
            <label className="dim small goal-rounds-label">
              继续执行再跑
              <input
                className="goal-rounds-input"
                type="number"
                min={1}
                max={100}
                value={wanted}
                disabled={busy}
                onChange={(event) => {
                  const n = Math.floor(Number(event.target.value))
                  setRounds(Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 1)
                }}
              />
              轮（每轮 80 步）
            </label>
          </div>
          <div className="choice-list">
            <button className="choice-option" disabled={busy} onClick={() => void resolve('continue')}>
              <span className="idx">1</span>
              <span>继续执行（再跑 {wanted} 轮）</span>
              <span className="arrow"><Icon name="arrow-right" size={15} /></span>
            </button>
            <button className="choice-option" disabled={busy} onClick={() => void resolve('finish')}>
              <span className="idx">2</span>
              <span>结束任务</span>
              <span className="arrow"><Icon name="arrow-right" size={15} /></span>
            </button>
          </div>
        </div>
      )}

      {!gate && goal.error && (
        <div className="plan-gate-error">
          <span>{goal.error}</span>
          <span className="dim small">在下方输入框发一条消息即可继续</span>
        </div>
      )}
      {error && <div className="field-error">{error}</div>}
    </div>
  )
}