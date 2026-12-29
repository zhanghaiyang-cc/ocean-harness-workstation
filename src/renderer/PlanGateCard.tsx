import { useState } from 'react'
import type { PlanGate, PlanState } from '../shared/types.ts'
import { invoke, CMD } from './store.ts'
import { Icon } from './Icons.tsx'

interface Props {
  taskId: string
  plan: PlanState
}

const STAGE_TEXT: Record<string, string> = {
  clarify: '澄清', requirement: '需求文档', 'recon-draft': '起草', review: '双审', merge: '合并', grade: '定级',
  fix: '修复', adjudicate: '裁定', sign: '双签', coldread: '冷读', finalize: '定稿',
  deliver: '交付', done: '完成',
}

/**
 * 计划任务的人工关口：判定确认 / P0 分歧裁定 / 双签僵局 / 重启续跑。
 * 渲染在消息区 composer 上方，与审批横幅同一位置语义。
 */
export function PlanGateCard({ taskId, plan }: Props): React.JSX.Element | null {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showArtifacts, setShowArtifacts] = useState(false)
  const [artifacts, setArtifacts] = useState<Array<{ name: string; size: number }> | null>(null)
  /** 澄清/修复待决：每题选一个选项，或自己写。 */
  const [answers, setAnswers] = useState<Record<string, string>>({})

  const gate: PlanGate | null = plan.gate

  const choose = async (optionId: string): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await invoke(CMD.planGateResolve, taskId, optionId, answers)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const openArtifacts = async (): Promise<void> => {
    if (showArtifacts) {
      setShowArtifacts(false)
      return
    }
    const list = await invoke<Array<{ name: string; size: number }>>(CMD.planArtifacts, taskId).catch(() => [])
    setArtifacts(list)
    setShowArtifacts(true)
  }

  return (
    <div className="plan-gate-wrap">
      <div className="plan-stage-bar">
        <Icon name="calendar" size={14} />
        <span>计划 · {plan.name}</span>
        <span className="dim small">阶段：{STAGE_TEXT[plan.stage] ?? plan.stage}{plan.signRound > 0 ? ` · 双签第 ${plan.signRound} 轮` : ''}</span>
        {plan.reviewMode === 'session' && <span className="plan-role-badge">同族复核</span>}
        <span style={{ flex: 1 }} />
        <button className="ghost small" onClick={() => void openArtifacts()}>产物</button>
      </div>

      {showArtifacts && artifacts && (
        <div className="plan-artifact-list">
          {artifacts.length === 0 && <span className="dim small">暂无产物</span>}
          {artifacts.map((artifact) => (
            <button
              key={artifact.name}
              className="plan-artifact-item"
              onClick={() => void invoke(CMD.planOpenArtifact, taskId, artifact.name)}
              title="在 Finder 中显示"
            >
              <Icon name="library" size={13} />
              <span>{artifact.name}</span>
              <span className="dim small">{(artifact.size / 1024).toFixed(1)}K</span>
            </button>
          ))}
        </div>
      )}

      {gate && (
        <div className="choice-card">
          <div className="choice-head">
            <span><Icon name="warning" size={15} /></span>
            <span>{gate.title}</span>
          </div>
          {gate.detail && <pre className="plan-gate-detail">{gate.detail}</pre>}
          {gate.questions && gate.questions.length > 0 && (
            <div className="plan-gate-questions">
              {gate.questions.map((question) => (
                <div key={question.id} className="plan-gate-question">
                  <div className="plan-gate-q-title">{question.title}</div>
                  {question.detail && <div className="dim small">{question.detail}</div>}
                  <div className="plan-gate-q-options">
                    {question.options.map((option) => (
                      <button
                        key={option.id}
                        className={`plan-gate-q-option ${answers[question.id] === option.id ? 'active' : ''}`}
                        disabled={busy}
                        onClick={() => setAnswers({ ...answers, [question.id]: option.id })}
                      >
                        <span className="plan-gate-q-key">{option.id}</span>
                        {option.label}
                      </button>
                    ))}
                  </div>
                  <input
                    className="plan-gate-q-custom"
                    placeholder="或自己写一个答复…"
                    value={question.options.some((option) => option.id === answers[question.id]) ? '' : answers[question.id] ?? ''}
                    disabled={busy}
                    onChange={(event) => setAnswers({ ...answers, [question.id]: event.target.value })}
                  />
                </div>
              ))}
            </div>
          )}
          <div className="choice-list">
            {gate.options.map((option, index) => (
              <button
                key={option.id}
                className="choice-option"
                disabled={busy}
                onClick={() => void choose(option.id)}
              >
                <span className="idx">{index + 1}</span>
                <span>{option.label}</span>
                <span className="arrow"><Icon name="arrow-right" size={15} /></span>
              </button>
            ))}
          </div>
        </div>
      )}

      {!gate && plan.error && (
        <div className="plan-gate-error">
          <span>{plan.error}</span>
          <span className="dim small">在下方输入框发一条消息即可继续</span>
        </div>
      )}
      {error && <div className="field-error">{error}</div>}
    </div>
  )
}