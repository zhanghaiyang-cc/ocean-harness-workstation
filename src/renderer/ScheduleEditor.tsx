import { useEffect, useMemo, useState } from 'react'
import type {
  PermissionMode,
  PromptAttachment,
  PromptCapability,
  Schedule,
  ScheduleRule,
  Workspace,
} from '../shared/types.ts'
import {
  MIN_INTERVAL_MINUTES,
  REPEAT_OPTIONS,
  WEEKDAY_LABELS,
  WORKDAY_WEEKDAYS,
  describeRule,
  formatRunTime,
} from '../shared/scheduleRules.ts'
import type { ModelChoice } from './modelOptions.ts'
import { ModelSelect, decodeModelRef, valueOfModel } from './ModelSelect.tsx'
import { PermissionSelect } from './PermissionSelect.tsx'
import { WorkspacePicker } from './WorkspacePicker.tsx'
import { SelectMenu } from './SelectMenu.tsx'
import { AttachMenu } from './AttachMenu.tsx'
import { CapabilityChips, capabilityKeys } from './CapabilityChips.tsx'
import { Icon } from './Icons.tsx'
import type { PublicSettings } from './store.ts'

export interface ScheduleDraft {
  name: string
  instruction: string
  workspaceId: string | null
  model: Schedule['model']
  permissionMode: PermissionMode
  rule: ScheduleRule
  validUntil: number | null
  enabled: boolean
  attachments: PromptAttachment[]
  capabilities: PromptCapability[]
  writableDirectory: string | null
}

interface Props {
  initial: Schedule | null
  workspaces: Workspace[]
  choices: ModelChoice[]
  /** Why the model catalog failed to load; replaces the "please login" hint. */
  choicesError?: string | null
  settings: PublicSettings | null
  onModelsManaged: () => Promise<void>
  onNewWorkspace: () => void
  onPreview: (rule: ScheduleRule, validUntil: number | null) => Promise<number[]>
  onClose: () => void
  onSubmit: (draft: ScheduleDraft) => Promise<void>
}

/** Hours and minutes are chosen separately so the step is 1 minute, not 30. */
const HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => ({
  value: String(hour).padStart(2, '0'),
  label: String(hour).padStart(2, '0'),
}))
const MINUTE_OPTIONS = Array.from({ length: 60 }, (_, minute) => ({
  value: String(minute).padStart(2, '0'),
  label: String(minute).padStart(2, '0'),
}))

const INTERVAL_OPTIONS = [5, 10, 15, 30, 60, 120, 240, 480, 720, 1440].map((minutes) => ({
  value: minutes,
  label: minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`,
}))

const VALIDITY_OPTIONS = [
  { value: 'forever', label: '长期有效' },
  { value: '1d', label: '1 天后结束' },
  { value: '7d', label: '7 天后结束' },
  { value: '30d', label: '30 天后结束' },
  { value: '90d', label: '90 天后结束' },
  { value: 'date', label: '指定日期' },
] as const

type ValidityKey = (typeof VALIDITY_OPTIONS)[number]['value']

const DAY_MS = 86_400_000

function defaultRule(): ScheduleRule {
  return { type: 'weekly', time: '09:00', weekdays: [...WORKDAY_WEEKDAYS] }
}

function toTimeInput(value: string | undefined): string {
  return value && /^\d{2}:\d{2}$/.test(value) ? value : '09:00'
}

function timeParts(value: string | undefined): { hour: string; minute: string } {
  const [hour, minute] = toTimeInput(value).split(':')
  return { hour, minute }
}

function joinTime(hour: string, minute: string): string {
  return `${hour}:${minute}`
}

function defaultDraft(): ScheduleDraft {
  return {
    name: '',
    instruction: '',
    workspaceId: null,
    model: null,
    permissionMode: 'auto',
    rule: defaultRule(),
    validUntil: null,
    enabled: true,
    attachments: [],
    capabilities: [],
    writableDirectory: null,
  }
}

function draftOf(schedule: Schedule): ScheduleDraft {
  return {
    name: schedule.name,
    instruction: schedule.instruction,
    workspaceId: schedule.workspaceId,
    model: schedule.model,
    permissionMode: schedule.permissionMode,
    rule: { ...schedule.rule },
    validUntil: schedule.validUntil,
    enabled: schedule.enabled,
    attachments: schedule.attachments ?? [],
    capabilities: schedule.capabilities ?? [],
    writableDirectory: schedule.writableDirectory ?? null,
  }
}

function draftError(draft: ScheduleDraft, modelValid: boolean): string | null {
  if (!draft.name.trim()) return '请填写任务名称'
  if (draft.name.trim().length > 60) return '任务名称不能超过 60 字'
  if (!draft.instruction.trim()) return '请填写任务指令'
  if (!modelValid) return '请选择一个可用的执行模型'
  const rule = draft.rule
  if (rule.type === 'interval' && (rule.intervalMinutes ?? 0) < MIN_INTERVAL_MINUTES) {
    return `间隔不能小于 ${MIN_INTERVAL_MINUTES} 分钟`
  }
  if (rule.type === 'once' && (rule.at ?? 0) <= Date.now()) return '单次任务时间必须晚于现在'
  if ((rule.type === 'weekly' || rule.type === 'biweekly') && (rule.weekdays ?? []).length === 0) {
    return '请至少选择一个星期'
  }
  return null
}

export function ScheduleEditor(props: Props): React.JSX.Element {
  const [draft, setDraft] = useState<ScheduleDraft>(() =>
    props.initial ? draftOf(props.initial) : defaultDraft(),
  )
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<number[]>([])
  const [validityKey, setValidityKey] = useState<ValidityKey>('forever')
  const [validityDate, setValidityDate] = useState('')
  const [onceAt, setOnceAt] = useState(() => isoLocal(new Date(Date.now() + 3600_000)))

  const patch = (next: Partial<ScheduleDraft>): void => setDraft((prev) => ({ ...prev, ...next }))

  const patchRule = (next: Partial<ScheduleRule>): void =>
    setDraft((prev) => ({ ...prev, rule: { ...prev.rule, ...next } }))

  const pinCapability = (capability: PromptCapability): void => {
    setDraft((prev) => {
      const key = `${capability.kind}:${capability.id}`
      if (prev.capabilities.some((item) => `${item.kind}:${item.id}` === key)) return prev
      return { ...prev, capabilities: [...prev.capabilities, capability] }
    })
  }

  const unpinCapability = (key: string): void => {
    setDraft((prev) => ({
      ...prev,
      capabilities: prev.capabilities.filter((item) => `${item.kind}:${item.id}` !== key),
    }))
  }

  const modelValue = useMemo(() => valueOfModel(draft.model), [draft.model])
  const knownWorkspace = draft.workspaceId
    ? props.workspaces.find((workspace) => workspace.id === draft.workspaceId)
    : null
  const workspaceMissing = Boolean(draft.workspaceId && !knownWorkspace)

  const modelValid = useMemo(() => {
    if (!modelValue) return false
    return props.choices.some((choice) => choice.value === modelValue)
  }, [modelValue, props.choices])

  // Adopt the first available model when none is chosen (new tasks).
  useEffect(() => {
    if (!modelValue && props.choices.length > 0) {
      patch({ model: decodeModelRef(props.choices[0].value) })
    }
  }, [modelValue, props.choices])

  // Preview the next runs whenever the rule or validity changes.
  useEffect(() => {
    let alive = true
    const rule = draft.rule.type === 'once' && onceAt ? { ...draft.rule, at: new Date(onceAt).getTime() } : draft.rule
    void props
      .onPreview(rule, draft.validUntil)
      .then((runs) => {
        if (alive) setPreview(runs)
      })
      .catch(() => setPreview([]))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(draft.rule), draft.validUntil, onceAt])

  const submit = async (): Promise<void> => {
    const rule = draft.rule.type === 'once' ? { ...draft.rule, at: new Date(onceAt).getTime() } : draft.rule
    const finalDraft = { ...draft, rule }
    const problem = draftError(finalDraft, modelValid)
    if (problem) {
      setError(problem)
      return
    }
    setBusy(true)
    setError(null)
    try {
      await props.onSubmit(finalDraft)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const chooseValidity = (key: ValidityKey): void => {
    setValidityKey(key)
    if (key === 'forever') patch({ validUntil: null })
    else if (key === 'date') {
      if (validityDate) patch({ validUntil: new Date(`${validityDate}T23:59:59`).getTime() })
    } else {
      const days = Number(key.replace('d', ''))
      patch({ validUntil: Date.now() + days * DAY_MS })
    }
  }

  const toggleWeekday = (day: number): void => {
    const current = new Set(draft.rule.weekdays ?? [])
    if (current.has(day)) current.delete(day)
    else current.add(day)
    patchRule({ weekdays: [...current].sort((a, b) => a - b) })
  }

  return (
    <div className="overlay" onMouseDown={(event) => event.target === event.currentTarget && props.onClose()}>
      <div className="sheet wide schedule-editor" role="dialog" aria-label="编辑定时任务">
        <div className="sheet-head">
          <h3>{props.initial ? '编辑定时任务' : '新建定时任务'}</h3>
          <button className="ghost small" onClick={props.onClose} title="关闭">
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="schedule-editor-body">
          <input
            className="field schedule-name"
            value={draft.name}
            maxLength={60}
            placeholder="任务名称，例如「每日新闻推送」"
            onChange={(event) => patch({ name: event.target.value })}
          />

          <div className="composer-card schedule-instruction">
            {draft.attachments.length > 0 && (
              <div className="schedule-attachments">
                {draft.attachments.map((file, index) => (
                  <span key={`${file.path}-${index}`} className="attachment-chip">
                    {file.name}
                    <button
                      className="icon-btn"
                      onClick={() => patch({ attachments: draft.attachments.filter((_, i) => i !== index) })}
                      aria-label="移除附件"
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <CapabilityChips capabilities={draft.capabilities} onRemove={unpinCapability} />
            <textarea
              rows={4}
              value={draft.instruction}
              placeholder="描述任务目标，到点后智能体会照此执行…"
              onChange={(event) => patch({ instruction: event.target.value })}
            />
            <div className="composer-bar">
              <AttachMenu
                filesDefaultPath={() => null}
                onPickFiles={async () => {
                  const paths = await window.api.invoke('app:pickFiles') as string[] | undefined
                  const files = Array.isArray(paths) ? paths : []
                  if (files.length === 0) return
                  const added: PromptAttachment[] = files.map((path) => ({
                    path,
                    name: path.split('/').pop() || path,
                    kind: 'file',
                  }))
                  patch({ attachments: [...draft.attachments, ...added] })
                }}
                onPinCapability={pinCapability}
                pinnedKeys={capabilityKeys(draft.capabilities)}
                omit={['goal', 'plan']}
                placement="down"
              />
              <span className="grow" />
              <ModelSelect
                value={modelValue}
                onChange={(value) => patch({ model: decodeModelRef(value) })}
                choices={props.choices}
                placement="up"
                settings={props.settings}
                onManaged={props.onModelsManaged}
                error={props.choicesError}
              />
            </div>
          </div>

          <div className="schedule-chips">
            <WorkspacePicker
              workspaces={props.workspaces}
              value={draft.workspaceId}
              onChange={(id) => patch({ workspaceId: id })}
              onNewWorkspace={props.onNewWorkspace}
              onClear={() => patch({ workspaceId: null })}
            />
            <PermissionSelect value={draft.permissionMode} onChange={(mode) => patch({ permissionMode: mode })} />
            {workspaceMissing && <span className="field-error">原工作区已删除，请重新选择</span>}
          </div>

          <div className="schedule-writable-directory">
            <span className="schedule-field-label">额外写入目录</span>
            <span className="dim">
              允许此定时任务写入所选目录。清除后，下次运行不再额外授权。
            </span>
            <div className="schedule-writable-directory-row">
              <span className="field schedule-writable-directory-value">
                {draft.writableDirectory ?? '未选择'}
              </span>
              <button
                className="ghost small"
                onClick={async () => {
                  const picked = await window.api.invoke('app:pickDirectory') as string | null
                  if (picked) patch({ writableDirectory: picked })
                }}
              >
                选择目录…
              </button>
              {draft.writableDirectory && (
                <button className="link-btn" onClick={() => patch({ writableDirectory: null })}>
                  清除
                </button>
              )}
            </div>
          </div>

          <div className="schedule-rule-row">
            <label className="schedule-field">
              <span className="schedule-field-label">重复</span>
              <SelectMenu
                value={draft.rule.type}
                options={REPEAT_OPTIONS}
                onChange={(type) => {
                  if (type === draft.rule.type) return
                  setDraft((prev) => ({
                    ...prev,
                    rule: { ...defaultRule(), type, ...(type === 'once' ? { at: Date.now() + 3600_000 } : {}) },
                  }))
                }}
              />
            </label>

            {draft.rule.type === 'interval' && (
              <label className="schedule-field">
                <span className="schedule-field-label">间隔</span>
                <SelectMenu
                  value={draft.rule.intervalMinutes ?? 30}
                  options={INTERVAL_OPTIONS}
                  onChange={(minutes) => patchRule({ intervalMinutes: minutes })}
                />
              </label>
            )}

            {draft.rule.type === 'once' && (
              <label className="schedule-field grow-field">
                <span className="schedule-field-label">执行时间</span>
                <input
                  className="field"
                  type="datetime-local"
                  value={onceAt}
                  onChange={(event) => setOnceAt(event.target.value)}
                />
              </label>
            )}

            {(draft.rule.type === 'daily' ||
              draft.rule.type === 'weekly' ||
              draft.rule.type === 'biweekly' ||
              draft.rule.type === 'monthly' ||
              draft.rule.type === 'yearly') && (
              <div className="schedule-field">
                <span className="schedule-field-label">时间</span>
                <div className="time-split" role="group" aria-label="执行时间">
                  <SelectMenu
                    value={timeParts(draft.rule.time).hour}
                    options={HOUR_OPTIONS}
                    ariaLabel="时"
                    onChange={(hour) =>
                      patchRule({ time: joinTime(hour, timeParts(draft.rule.time).minute) })
                    }
                  />
                  <span className="time-split-colon">:</span>
                  <SelectMenu
                    value={timeParts(draft.rule.time).minute}
                    options={MINUTE_OPTIONS}
                    ariaLabel="分"
                    onChange={(minute) =>
                      patchRule({ time: joinTime(timeParts(draft.rule.time).hour, minute) })
                    }
                  />
                </div>
              </div>
            )}

            {draft.rule.type === 'monthly' && (
              <label className="schedule-field">
                <span className="schedule-field-label">日期</span>
                <SelectMenu
                  value={draft.rule.day ?? 1}
                  options={Array.from({ length: 31 }, (_, i) => ({ value: i + 1, label: `${i + 1} 日` }))}
                  onChange={(day) => patchRule({ day })}
                />
              </label>
            )}

            {draft.rule.type === 'yearly' && (
              <>
                <label className="schedule-field">
                  <span className="schedule-field-label">月份</span>
                  <SelectMenu
                    value={draft.rule.month ?? 1}
                    options={Array.from({ length: 12 }, (_, i) => ({ value: i + 1, label: `${i + 1} 月` }))}
                    onChange={(month) => patchRule({ month })}
                  />
                </label>
                <label className="schedule-field">
                  <span className="schedule-field-label">日期</span>
                  <SelectMenu
                    value={draft.rule.day ?? 1}
                    options={Array.from({ length: 31 }, (_, i) => ({ value: i + 1, label: `${i + 1} 日` }))}
                    onChange={(day) => patchRule({ day })}
                  />
                </label>
              </>
            )}

            <label className="schedule-field">
              <span className="schedule-field-label">有效期</span>
              <SelectMenu
                value={validityKey}
                options={VALIDITY_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
                onChange={(key) => chooseValidity(key as ValidityKey)}
              />
            </label>
            {validityKey === 'date' && (
              <input
                className="field"
                type="date"
                value={validityDate}
                onChange={(event) => {
                  setValidityDate(event.target.value)
                  if (event.target.value) patch({ validUntil: new Date(`${event.target.value}T23:59:59`).getTime() })
                }}
              />
            )}
          </div>

          {(draft.rule.type === 'weekly' || draft.rule.type === 'biweekly') && (
            <div className="schedule-weekdays">
              <span className="schedule-field-label">星期</span>
              {WEEKDAY_LABELS.map((day) => (
                <button
                  key={day.value}
                  className={`weekday-chip ${(draft.rule.weekdays ?? []).includes(day.value) ? 'active' : ''}`}
                  onClick={() => toggleWeekday(day.value)}
                >
                  {day.label}
                </button>
              ))}
              <button
                className="link-btn"
                onClick={() => patchRule({ weekdays: [...WORKDAY_WEEKDAYS] })}
              >
                工作日
              </button>
            </div>
          )}

          <div className="schedule-preview">
            <Icon name="clock" size={14} />
            <span>{describeRule(draft.rule)}</span>
            {preview.length > 0 && (
              <span className="dim">
                下次：{preview.slice(0, 3).map((at) => formatRunTime(at)).join(' · ')}
              </span>
            )}
          </div>

          {draft.permissionMode !== 'full' && (
            <p className="schedule-hint">
              无人值守时若触发审批，会在 10 分钟后按超时拒绝并记为失败。需要自动执行到底建议选择「完全访问」。
            </p>
          )}
          {error && <div className="field-error">{error}</div>}
        </div>

        <div className="sheet-actions">
          <button className="ghost" onClick={props.onClose}>
            取消
          </button>
          <button className="primary" disabled={busy} onClick={() => void submit()}>
            {busy ? '保存中…' : '确定'}
          </button>
        </div>
      </div>
    </div>
  )
}

function isoLocal(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}