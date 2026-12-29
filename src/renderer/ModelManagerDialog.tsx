import { useState } from 'react'
import type { ModelPref, ProviderSetting, ThinkingLevel } from '../shared/types.ts'
import { CTX_MARKS, CTX_TICKS, snapContext } from '../shared/contextWindow.ts'
import { invoke, refreshSettings, syncBackendModels, CMD, type PublicSettings } from './store.ts'
import { ModelConfigDialog } from './ModelConfigDialog.tsx'
import { SelectMenu } from './SelectMenu.tsx'
import { Icon } from './Icons.tsx'

interface Props {
  settings: PublicSettings | null
  onClose: () => void
  /** Reload the pickers after a save so hidden/renamed models take effect. */
  onSaved: () => Promise<void>
}

const LEVEL_OPTIONS: Array<{ label: string; value: ThinkingLevel }> = [
  { label: '低', value: 'low' },
  { label: '中', value: 'medium' },
  { label: '高', value: 'high' },
]

interface Row {
  providerId: string
  model: string
}

type Tab = 'default' | 'custom'

/** One editable row's local copy, flattened across providers. */
interface Draft {
  thinking: boolean
  level: ThinkingLevel
  visible: boolean
  context: number
}

function defaultContext(provider: ProviderSetting, model: string): number {
  const saved = provider.contextWindows?.[model]
  if (saved && saved > 0) return snapContext(saved)
  return CTX_TICKS[0]
}

function baseDraft(provider: ProviderSetting, model: string): Draft {
  const pref: ModelPref = provider.modelPrefs?.[model] ?? {}
  return {
    thinking: pref.thinking === true,
    level: pref.thinkingLevel ?? 'medium',
    visible: pref.visible !== false,
    context: defaultContext(provider, model),
  }
}

/**
 * 模型管理 (model management): one row per model with the same four controls as
 * the app — 思考 / 思考强度 / 显示状态 / 上下文窗口. Saved into each provider's
 * `modelPrefs`/`contextWindows`; the DSH patch and the pickers both read them.
 */
export function ModelManagerDialog({ settings, onClose, onSaved }: Props): React.JSX.Element {
  const providers = (settings?.providers ?? []).filter((provider) => (provider.models?.length ?? 0) > 0)
  const [tab, setTab] = useState<Tab>('default')
  const [adding, setAdding] = useState(false)

  // 「默认」= the OceanHarness backend's forwarded models (managed provider);
  // 「自定义」= providers the user added with their own URL + key + model id.
  const rowsOf = (wantManaged: boolean): Row[] => {
    const rows: Row[] = []
    for (const provider of providers) {
      if (Boolean(provider.managed) !== wantManaged) continue
      for (const model of provider.models ?? []) rows.push({ providerId: provider.id, model })
    }
    return rows
  }
  const defaultRows = rowsOf(true)
  const customRows = rowsOf(false)
  const rows = tab === 'default' ? defaultRows : customRows

  // Edits layer over the base draft, so a provider added while the sheet is
  // open (via 添加模型) shows up with its own row without remounting.
  const [edits, setEdits] = useState<Record<string, Partial<Draft>>>({})
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [syncNote, setSyncNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const signedIn = (settings?.providers ?? []).some((provider) => provider.managed)

  /** Re-pull the backend's authorized list; saved prefs survive the rebuild. */
  const syncModels = async (): Promise<void> => {
    if (syncing) return
    setSyncing(true)
    setSyncNote(null)
    setError(null)
    try {
      const result = await syncBackendModels()
      if (result.signedIn) {
        setSyncNote(
          result.modelsChanged
            ? `已同步：后台现有 ${result.modelCount} 个可用模型`
            : `已是最新：后台现有 ${result.modelCount} 个可用模型`,
        )
      } else {
        setError('登录已失效，请重新登录')
      }
      await onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSyncing(false)
    }
  }

  const keyOf = (row: Row): string => `${row.providerId}\n${row.model}`
  const draftFor = (row: Row): Draft => {
    const provider = providers.find((entry) => entry.id === row.providerId)
    const base = provider ? baseDraft(provider, row.model) : baseDraft({ id: row.providerId, apiKeyEnv: '' }, row.model)
    return { ...base, ...edits[keyOf(row)] }
  }
  const patch = (row: Row, next: Partial<Draft>): void => {
    const key = keyOf(row)
    setEdits((prev) => ({ ...prev, [key]: { ...prev[key], ...next } }))
  }

  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      // Rebuild each provider with the edited preferences merged in.
      const updated = providers.map((provider) => {
        const modelPrefs: Record<string, ModelPref> = { ...(provider.modelPrefs ?? {}) }
        const contextWindows: Record<string, number> = { ...(provider.contextWindows ?? {}) }
        for (const model of provider.models ?? []) {
          const draft = draftFor({ providerId: provider.id, model })
          modelPrefs[model] = {
            thinking: draft.thinking,
            thinkingLevel: draft.level,
            visible: draft.visible,
          }
          contextWindows[model] = draft.context
        }
        return { ...provider, modelPrefs, contextWindows }
      })
      await invoke(CMD.updateSettings, { providers: updated })
      await refreshSettings()
      await onSaved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setSaving(false)
    }
  }

  return (
    <div className="overlay" onClick={onClose}>
      <div className="sheet wide model-manager" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <h3>模型管理</h3>
          <span style={{ flex: 1 }} />
          {signedIn && (
            <button
              className="ghost small model-sync-btn"
              disabled={syncing}
              onClick={() => void syncModels()}
              title="重新从 OceanHarness 后台获取可用模型列表"
            >
              <Icon name="refresh" size={14} className={syncing ? 'spin' : undefined} />
              {syncing ? '同步中…' : '同步'}
            </button>
          )}
          {tab === 'custom' && (
            <button className="add-model-btn" onClick={() => setAdding(true)}>
              ＋ 添加模型
            </button>
          )}
          <button className="ghost small" onClick={onClose} title="关闭"><Icon name="close" size={16} /></button>
        </div>

        <div className="model-picker-tabs model-manager-tabs">
          <button className={`model-picker-tab ${tab === 'default' ? 'active' : ''}`} onClick={() => setTab('default')}>
            默认 {defaultRows.length}
          </button>
          <button className={`model-picker-tab ${tab === 'custom' ? 'active' : ''}`} onClick={() => setTab('custom')}>
            自定义 {customRows.length}
          </button>
        </div>

        {rows.length === 0 ? (
          <div className="model-manager-empty">
            <p className="dim small">
              {tab === 'default'
                ? '还没有默认模型：登录 OceanHarness 并拉取模型后会出现在这里。'
                : '还没有自定义模型：点右上角「添加模型」，填 URL + Key + 模型 ID 添加。'}
            </p>
          </div>
        ) : (
          <div className="model-table">
            <div className="model-table-head">
              <span>模型名称</span>
              <span>思考</span>
              <span>思考强度</span>
              <span>显示状态</span>
              <span>上下文窗口</span>
            </div>
            {rows.map((row) => {
              const draft = draftFor(row)
              return (
                <div className="model-table-row" key={keyOf(row)}>
                  <span className="model-name mono" title={row.model}>
                    <span className="model-chip"><Icon name="bolt" size={13} /></span>
                    {row.model}
                  </span>
                  <span>
                    <button
                      className={`switch ${draft.thinking ? 'on' : ''}`}
                      role="switch"
                      aria-checked={draft.thinking}
                      onClick={() => patch(row, { thinking: !draft.thinking })}
                    >
                      <span />
                    </button>
                  </span>
                  <span>
                    <SelectMenu
                      className="mini-select"
                      value={draft.level}
                      options={LEVEL_OPTIONS}
                      disabled={!draft.thinking}
                      onChange={(level) => patch(row, { level })}
                      title="思考强度"
                      minWidth={72}
                    />
                  </span>
                  <span>
                    <button
                      className={`switch ${draft.visible ? 'on' : ''}`}
                      role="switch"
                      aria-checked={draft.visible}
                      onClick={() => patch(row, { visible: !draft.visible })}
                    >
                      <span />
                    </button>
                  </span>
                  <span>
                    <ContextSlider value={draft.context} onChange={(next) => patch(row, { context: next })} />
                  </span>
                </div>
              )
            })}
          </div>
        )}

        {error && <div className="field-error">{error}</div>}
        {syncNote && <div className="dim small model-sync-note">{syncNote}</div>}
        <div className="sheet-actions">
          <span className="dim small model-manager-hint">
            这些偏好对所有任务生效；运行中的回复保持当前设置，下一轮开始使用新设置。
          </span>
          <button className="outline" onClick={onClose}>取消</button>
          <button className="primary" disabled={saving || providers.length === 0} onClick={() => void save()}>
            {saving ? '保存中…' : '保存设置'}
          </button>
        </div>

        {adding && (
          <ModelConfigDialog
            onClose={() => setAdding(false)}
            onSaved={async () => {
              setAdding(false)
              await onSaved()
            }}
          />
        )}
      </div>
    </div>
  )
}

/** Three-stop slider for the context window; it never rests between ticks. */
export function ContextSlider({ value, onChange }: { value: number; onChange: (next: number) => void }): React.JSX.Element {
  const index = Math.max(0, CTX_TICKS.indexOf(snapContext(value) as (typeof CTX_TICKS)[number]))
  const pct = (index / (CTX_TICKS.length - 1)) * 100
  return (
    <div className="ctx-slider">
      <div className="ctx-slider-track">
        <div className="ctx-slider-fill" style={{ width: `${pct}%` }} />
        <div className="ctx-slider-thumb" style={{ left: `${pct}%` }} />
        <input
          type="range"
          min={0}
          max={CTX_TICKS.length - 1}
          step={1}
          value={index}
          aria-label="上下文窗口"
          onChange={(event) => onChange(CTX_TICKS[Number(event.target.value)])}
        />
      </div>
      <div className="ctx-slider-marks">
        {CTX_MARKS.map((mark, position) => (
          <span
            key={mark.value}
            className={`ctx-slider-mark ${CTX_TICKS[index] === mark.value ? 'active' : ''}`}
            style={{ left: `${(position / (CTX_MARKS.length - 1)) * 100}%` }}
          >
            {mark.label}
          </span>
        ))}
      </div>
    </div>
  )
}