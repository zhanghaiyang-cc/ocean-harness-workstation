import { Icon } from './Icons.tsx'

type Kind = 'author' | 'review' | 'cold' | 'api' | 'host'

interface Step {
  n: number
  name: string
  /** 执行角色；两个 = 并行。 */
  roles: Array<{ label: string; kind: Kind }>
  /** 会停下来等用户决策。 */
  gate?: boolean
}

const AUTHOR = { label: '作者', kind: 'author' as Kind }
const FEASIBILITY = { label: '可行性审稿人', kind: 'review' as Kind }
const CORRECTNESS = { label: '正确性审稿人', kind: 'review' as Kind }

const LEGEND: Array<{ kind: Kind; label: string }> = [
  { kind: 'author', label: '作者会话' },
  { kind: 'review', label: '审稿 / 合并 · 只读会话' },
  { kind: 'cold', label: '冷读 B · 只读会话' },
  { kind: 'api', label: '冷读 A · 纯 API' },
  { kind: 'host', label: '主进程' },
]

const PHASES: Array<{ title: string; loop?: boolean; steps: Step[] }> = [
  {
    title: '① 澄清与起草',
    steps: [
      { n: 1, name: '勘查 + 澄清', roles: [AUTHOR], gate: true },
      { n: 2, name: '需求文档', roles: [AUTHOR] },
      { n: 3, name: '起草 v0.1', roles: [AUTHOR] },
    ],
  },
  {
    title: '② 背对背双审',
    steps: [
      { n: 4, name: '背对背双审', roles: [FEASIBILITY, CORRECTNESS] },
      { n: 5, name: '合并去重', roles: [{ label: '合并去重', kind: 'review' }] },
      { n: 6, name: '主持定级', roles: [AUTHOR] },
    ],
  },
  {
    title: '③ 修复与双签',
    loop: true,
    steps: [
      { n: 7, name: '一次性修复 v0.2', roles: [AUTHOR], gate: true },
      { n: 8, name: '分歧裁定', roles: [AUTHOR], gate: true },
      { n: 9, name: '复审双签', roles: [FEASIBILITY, CORRECTNESS] },
      { n: 10, name: '双冷读试跑', roles: [{ label: '冷读 A', kind: 'api' }, { label: '冷读 B', kind: 'cold' }] },
    ],
  },
  {
    title: '④ 定稿与交付',
    steps: [
      { n: 11, name: '补齐定稿 v1.0', roles: [AUTHOR] },
      { n: 12, name: '交付', roles: [{ label: '主进程', kind: 'host' }] },
    ],
  },
]

/** 计划模式流程图：12 步主干，标出执行角色、并行、人工关口与回环。 */
export function PlanFlowDiagram(): React.JSX.Element {
  return (
    <div className="plan-flow">
      <div className="plan-flow-legend">
        {LEGEND.map((item) => (
          <span key={item.kind} className="plan-flow-legend-item">
            <span className={`plan-flow-swatch ${item.kind}`} />
            {item.label}
          </span>
        ))}
        <span className="plan-flow-legend-item">
          <Icon name="warning" size={12} />
          需你决策
        </span>
      </div>

      {PHASES.map((phase) => (
        <div key={phase.title} className="plan-flow-phase">
          <div className="plan-flow-phase-title">
            {phase.title}
            {phase.loop && <span className="plan-flow-loop-tag">拒签 / 冷读阻断 → 回第 7 步</span>}
          </div>
          <div className={`plan-flow-steps ${phase.loop ? 'loop' : ''}`}>
            {phase.steps.map((step) => (
              <div key={step.n} className="plan-flow-step">
                <span className="plan-flow-idx">{step.n}</span>
                <span className="plan-flow-step-name">{step.name}</span>
                <span className="plan-flow-roles">
                  {step.roles.map((role, index) => (
                    <span key={role.label} className="plan-flow-role-wrap">
                      {index > 0 && <span className="plan-flow-par">∥</span>}
                      <span className={`plan-flow-role ${role.kind}`}>{role.label}</span>
                    </span>
                  ))}
                </span>
                {step.gate && (
                  <span className="plan-flow-gate" title="会停下来等你决策">
                    <Icon name="warning" size={13} />
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
