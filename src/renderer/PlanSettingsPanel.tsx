import { useEffect, useState } from 'react'
import type { PlanRoleConfig, PlanRoleKey, PlanSettings } from '../shared/types.ts'
import { PLAN_ROLE_KEYS } from '../shared/types.ts'
import { inferFamily } from '../shared/planFamily.ts'
import { CTX_TICKS, snapContext } from '../shared/contextWindow.ts'
import { invoke, refreshSettings, CMD, type PublicSettings } from './store.ts'
import { newTaskModelChoices, modelChoicesErrorText, type ModelChoice } from './modelOptions.ts'
import { ModelSelect, valueOfModel, decodeModelRef } from './ModelSelect.tsx'
import { SelectMenu } from './SelectMenu.tsx'
import { ContextSlider } from './ModelManagerDialog.tsx'
import { PlanFlowDiagram } from './PlanFlowDiagram.tsx'
import { Icon } from './Icons.tsx'

interface Props {
  settings: PublicSettings | null
}

const ROLE_META: Record<PlanRoleKey, { label: string; desc: string; stages: string; maxTokens: number; temperature: number; apiOnly?: boolean }> = {
  author: { label: '作者', desc: '勘查/澄清/需求文档/起草/定级/修复/定稿（走发起计划的会话，可读写仓库）', stages: '澄清 · 需求文档 · 起草 · 定级 · 修复 · 定稿', maxTokens: 32000, temperature: 0.3 },
  reviewFeasibility: { label: '可行性审稿人', desc: '能不能照着落地 + 信息完备性 + 假设核验（独立只读会话，可读仓库）', stages: '双审 · 双签', maxTokens: 32000, temperature: 0.2 },
  reviewCorrectness: { label: '正确性审稿人', desc: '做出来会不会错：边界/异常/并发/破坏面（独立只读会话，可读仓库）', stages: '双审 · 双签', maxTokens: 32000, temperature: 0.2 },
  merge: { label: '合并去重', desc: '机械归并两份评审清单，不定级（独立只读会话，可读仓库）', stages: '合并', maxTokens: 24000, temperature: 0 },
  coldreadA: { label: '冷读 A', desc: '纯文本冷读：字面歧义与信息缺口（纯 API，无仓库权限）', stages: '冷读', maxTokens: 40000, temperature: 0.1, apiOnly: true },
  coldreadB: { label: '冷读 B', desc: '逐卡核对文档对仓库的事实断言（独立只读会话）', stages: '冷读', maxTokens: 40000, temperature: 0.1 },
}

const DELIVER_OPTIONS = [
  { value: 'default', label: '默认（工作台数据目录 plans/）' },
  { value: 'custom', label: '自定义目录' },
  { value: 'project', label: '项目中（docs/openspec/日期-计划名/）' },
] as const

/** 设置 · 计划：为异构双审的各角色配置模型，以及产物落点。 */
export function PlanSettingsPanel({ settings }: Props): React.JSX.Element {
  const [choices, setChoices] = useState<ModelChoice[]>([])
  const [choicesError, setChoicesError] = useState<string | null>(null)
  const [draft, setDraft] = useState<PlanSettings | null>(settings?.plan ?? null)
  const [expanded, setExpanded] = useState<PlanRoleKey | null>(null)
  const [saving, setSaving] = useState(false)
  const [savedTip, setSavedTip] = useState(false)

  const loadChoices = async (): Promise<void> => {
    try {
      const next = await newTaskModelChoices()
      setChoices(next)
      setChoicesError(null)
    } catch (error) {
      setChoices([])
      setChoicesError(modelChoicesErrorText(error))
    }
  }

  useEffect(() => {
    void loadChoices()
  }, [settings?.providers])

  // 挂载时 useState 已取最新 settings.plan；不再用 effect 同步，
  // 否则切页签重挂载会把未保存的草稿覆盖回旧值。

  if (!draft) {
    return <div className="settings-panel"><p className="dim small">设置加载中…</p></div>
  }

  const setRole = (key: PlanRoleKey, patch: Partial<PlanRoleConfig>): void => {
    setDraft({ ...draft, roles: { ...draft.roles, [key]: { ...draft.roles[key], ...patch } } })
  }

  const familyA = draft.roles.reviewFeasibility.model?.model
  const familyB = draft.roles.reviewCorrectness.model?.model
  const sameFamily = familyA && familyB && inferFamily(familyA) === inferFamily(familyB)

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      await invoke(CMD.updateSettings, { plan: draft })
      await refreshSettings()
      setSavedTip(true)
      setTimeout(() => setSavedTip(false), 1800)
    } finally {
      setSaving(false)
    }
  }

  const pickDir = async (): Promise<void> => {
    const dir = await invoke<string | null>(CMD.pickDirectory)
    if (dir) setDraft({ ...draft, customDir: dir })
  }

  // 作者模型由发起计划时的输入框决定，不参与「未配置」校验。
  const unconfigured = PLAN_ROLE_KEYS.filter((key) => key !== 'author' && !draft.roles[key].model)

  return (
    <div className="settings-panel">
      <p className="dim small">
        计划模式用多个模型背对背双审，产出一份可交给其他智能体独立执行的开发文档。作者用发起计划时输入框选的模型；其余角色在这里配置，复审双签复用两位审稿人的模型。
      </p>

      <section className="settings-group">
        <h5 className="group-title">执行流程</h5>
        <PlanFlowDiagram />
      </section>

      {unconfigured.length > 0 && (
        <div className="plan-warn">
          <Icon name="warning" size={15} />
          <span>还有 {unconfigured.length} 个角色未配置模型，配置齐全后才能发起计划任务。</span>
        </div>
      )}
      {sameFamily && (
        <div className="plan-warn">
          <Icon name="warning" size={15} />
          <span>
            两位审稿人同模型族（{inferFamily(familyA!)}），盲区重合，只能算「多会话复核」而非双审；建议选跨族模型（如 GLM + DeepSeek）。
          </span>
        </div>
      )}

      <section className="settings-group">
        <h5 className="group-title">角色模型</h5>
        {PLAN_ROLE_KEYS.map((key) => {
          const meta = ROLE_META[key]
          const role = draft.roles[key]
          const open = expanded === key
          const followsComposer = key === 'author'
          // 未覆盖时跟随该模型在「模型管理」里配的全局上下文。
          const provider = settings?.providers?.find((entry) => entry.id === role.model?.provider)
          const globalContext = snapContext(
            (role.model && provider?.contextWindows?.[role.model.model]) || CTX_TICKS[0],
          )
          return (
            <div key={key} className="plan-role">
              <div className="plan-role-head">
                <div className="plan-role-info">
                  <span className="plan-role-name">
                    {meta.label}
                    <span className="plan-role-stages">{meta.stages}</span>
                    {followsComposer
                      ? <span className="plan-role-follow">跟随输入框</span>
                      : !role.model && <span className="plan-role-badge">未配置</span>}
                  </span>
                  <span className="dim small">{meta.desc}</span>
                </div>
                {followsComposer ? (
                  <span className="dim small plan-role-fixed">发起计划时在输入框选择</span>
                ) : (
                  <ModelSelect
                    value={valueOfModel(role.model)}
                    onChange={(value) => setRole(key, { model: value ? decodeModelRef(value) : null })}
                    choices={choices}
                    placement="down"
                    settings={settings}
                    error={choicesError}
                    onManaged={async () => {
                      await loadChoices()
                    }}
                  />
                )}
                {!followsComposer && (
                <button
                  className="ghost small"
                  onClick={() => setExpanded(open ? null : key)}
                  title="高级参数"
                >
                  <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
                  高级
                </button>
                )}
              </div>
              {open && !followsComposer && (
                meta.apiOnly ? (
                  <div className="plan-role-advanced">
                    <label>
                      <span>temperature</span>
                      <input
                        type="number"
                        min={0}
                        max={2}
                        step={0.1}
                        placeholder={String(meta.temperature)}
                        value={role.temperature ?? ''}
                        onChange={(event) => {
                          const raw = event.target.value
                          setRole(key, { temperature: raw === '' ? undefined : Number(raw) })
                        }}
                      />
                    </label>
                    <label>
                      <span>max_tokens</span>
                      <input
                        type="number"
                        min={1000}
                        step={1000}
                        placeholder={String(meta.maxTokens)}
                        value={role.maxTokens ?? ''}
                        onChange={(event) => {
                          const raw = event.target.value
                          setRole(key, { maxTokens: raw === '' ? undefined : Number(raw) })
                        }}
                      />
                    </label>
                    <span className="dim small">
                      冷读 A 是单次 API 调用，留空用默认值。推理模型的配额是「思维链+正文」共用，配低了会返回空正文。
                    </span>
                  </div>
                ) : (
                  <div className="plan-role-advanced column">
                    <div className="plan-role-ctx">
                      <span>上下文窗口</span>
                      <ContextSlider
                        value={role.contextWindow ?? globalContext}
                        onChange={(next) => setRole(key, { contextWindow: next })}
                      />
                    </div>
                    <span className="dim small">
                      该角色是独立 agent，这里限制它整轮最多吃多少上下文。
                      {role.contextWindow
                        ? `已覆盖为 ${Math.round(role.contextWindow / 1000)}K。`
                        : `未覆盖，跟随该模型的全局值（${Math.round(globalContext / 1000)}K）。`}
                      {role.contextWindow && (
                        <button className="ghost small" onClick={() => setRole(key, { contextWindow: undefined })}>
                          恢复跟随
                        </button>
                      )}
                    </span>
                  </div>
                )
              )}
            </div>
          )
        })}
      </section>

      <section className="settings-group">
        <h5 className="group-title">产物</h5>
        <div className="plan-artifact-row">
          <div className="plan-role-info">
            <span className="plan-role-name">保留中间产物</span>
            <span className="dim small">关闭后交付时只保留最终开发文档，中间产物移入废纸篓。</span>
          </div>
          <button
            className={`switch ${draft.keepArtifacts ? 'on' : ''}`}
            role="switch"
            aria-checked={draft.keepArtifacts}
            onClick={() => setDraft({ ...draft, keepArtifacts: !draft.keepArtifacts })}
          >
            <span />
          </button>
        </div>
        <div className="plan-artifact-row">
          <div className="plan-role-info">
            <span className="plan-role-name">文档存放位置</span>
            <span className="dim small">
              {draft.deliverTarget === 'default' && '最终文档落在工作台数据目录的 plans/ 文件夹，不碰项目仓库。'}
              {draft.deliverTarget === 'custom' && (draft.customDir ? `落在 ${draft.customDir}` : '请选择一个目录。')}
              {draft.deliverTarget === 'project' && '落在工作区主项目 docs/openspec/yyyyMMdd-计划名/yyyyMMdd-计划名.md。'}
            </span>
          </div>
          <SelectMenu
            value={draft.deliverTarget}
            options={DELIVER_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
            onChange={(value) => setDraft({ ...draft, deliverTarget: value })}
            minWidth={220}
          />
        </div>
        {draft.deliverTarget === 'custom' && (
          <div className="plan-artifact-row">
            <span className="dim small">{draft.customDir ?? '未选择'}</span>
            <button className="ghost small" onClick={() => void pickDir()}>选择目录…</button>
          </div>
        )}
      </section>

      <div className="sheet-actions">
        <button className="primary" disabled={saving} onClick={() => void save()}>
          {saving ? '保存中…' : savedTip ? '已保存' : '保存'}
        </button>
      </div>
    </div>
  )
}