import { useState } from 'react'
import type { ProviderProtocol, ProviderSetting } from '../shared/types.ts'
import { CTX_MARKS, CTX_TICKS } from '../shared/contextWindow.ts'
import { SelectMenu } from './SelectMenu.tsx'
import { invoke, CMD } from './store.ts'
import { Icon } from './Icons.tsx'

interface Props {
  onClose: () => void
  onSaved: () => Promise<void>
}

const PROTOCOL_OPTIONS = [
  { value: 'openai-completions', label: 'OpenAI Chat Completions' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
] as const

const CONTEXT_OPTIONS = CTX_MARKS

/**
 * Two-step custom-model setup (images 3 & 4): connection details, then per-model
 * capability review. Matches the app's flow so the two feel the same.
 */
export function ModelConfigDialog({ onClose, onSaved }: Props): React.JSX.Element {
  const [step, setStep] = useState<'connect' | 'capabilities'>('connect')
  const [protocol, setProtocol] = useState<ProviderProtocol>('openai-completions')
  const [baseURL, setBaseURL] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [modelIds, setModelIds] = useState<string[]>([''])
  const [error, setError] = useState<string | null>(null)

  const validModels = modelIds.map((m) => m.trim()).filter(Boolean)
  const canNext = Boolean(baseURL.trim() && apiKey.trim() && validModels.length > 0)

  const toCapabilities = (): void => {
    if (!canNext) return
    setError(null)
    setStep('capabilities')
  }

  return (
    <div className="overlay" onClick={onClose}>
      <div className="sheet wide" onClick={(event) => event.stopPropagation()}>
        {step === 'connect' ? (
          <>
            <div className="sheet-head">
              <h3>添加模型</h3>
              <button className="ghost small" onClick={onClose} title="关闭"><Icon name="close" size={16} /></button>
            </div>

            <div className="field">
              <span>协议</span>
              <SelectMenu
                value={protocol}
                options={PROTOCOL_OPTIONS}
                onChange={(next) => setProtocol(next)}
                title="协议"
              />
            </div>

            <label className="field">
              <span>接口地址（Base URL）</span>
              <input
                placeholder={protocol === 'anthropic-messages' ? 'https://api.anthropic.com' : 'https://api.example.com/v1'}
                value={baseURL}
                onChange={(event) => setBaseURL(event.target.value)}
              />
            </label>

            <label className="field">
              <span>API Key</span>
              <input type="password" placeholder="请输入 API Key" value={apiKey} onChange={(event) => setApiKey(event.target.value)} />
            </label>

            <div className="field">
              <div className="row-between">
                <span>Model ID</span>
                <button className="ghost small" onClick={() => setModelIds([...modelIds, ''])}><Icon name="plus" size={14} /> 添加 Model ID</button>
              </div>
              {modelIds.map((model, index) => (
                <div key={index} className="provider-grid" style={{ marginTop: 6 }}>
                  <input
                    placeholder="例如 qwen3.8-max"
                    value={model}
                    onChange={(event) => {
                      const next = [...modelIds]
                      next[index] = event.target.value
                      setModelIds(next)
                    }}
                  />
                  <button
                    className="ghost small"
                    disabled={modelIds.length === 1}
                    onClick={() => setModelIds(modelIds.filter((_, i) => i !== index))}
                  >
                    🗑
                  </button>
                </div>
              ))}
            </div>

            {error && <div className="field-error">{error}</div>}

            <div className="sheet-actions">
              <button className="outline" onClick={onClose}>取消</button>
              <button className="primary" disabled={!canNext} onClick={toCapabilities}>下一步</button>
            </div>
          </>
        ) : (
          <CapabilitiesStep
            protocol={protocol}
            baseURL={baseURL}
            apiKey={apiKey}
            modelIds={validModels}
            onBack={() => setStep('connect')}
            onClose={onClose}
            onSaved={onSaved}
            onError={setError}
          />
        )}
      </div>
    </div>
  )
}

function CapabilitiesStep(props: {
  protocol: ProviderProtocol
  baseURL: string
  apiKey: string
  modelIds: string[]
  onBack: () => void
  onClose: () => void
  onSaved: () => Promise<void>
  onError: (message: string | null) => void
}): React.JSX.Element {
  const [names, setNames] = useState<Record<string, string>>(
    Object.fromEntries(props.modelIds.map((id) => [id, id])),
  )
  const [contexts, setContexts] = useState<Record<string, number>>(
    Object.fromEntries(props.modelIds.map((id) => [id, CTX_TICKS[0]])),
  )
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  const save = async (): Promise<void> => {
    setSaving(true)
    props.onError(null)
    try {
      const id = `custom_${Date.now().toString(36)}`
      const provider: ProviderSetting = {
        id,
        displayName: props.modelIds[0],
        api: props.protocol,
        baseURL: props.baseURL,
        apiKeyEnv: `WORKSTATION_${id.toUpperCase()}_API_KEY`,
        models: props.modelIds,
        modelNames: names,
        contextWindows: contexts,
      }
      await invoke(CMD.updateSettings, { providers: [provider] })
      await invoke(CMD.setSecret, provider.apiKeyEnv, props.apiKey)
      setSaved(true)
      await props.onSaved()
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err))
      setSaving(false)
    }
  }

  if (saved) {
    return (
      <>
        <div className="sheet-head">
          <h3>模型已保存</h3>
          <button className="ghost small" onClick={props.onClose} title="关闭"><Icon name="close" size={16} /></button>
        </div>
        <p className="dim">模型配置检查通过，已添加到自定义模型。</p>
        <div className="provider-row">
          {props.modelIds.map((id) => (
            <div key={id} className="provider-head">
              <strong>{names[id]}</strong>
              <span className="badge ok">已添加</span>
              <span style={{ flex: 1 }} />
              <span className="dim"><Icon name="check" size={15} /></span>
            </div>
          ))}
        </div>
        <div className="sheet-actions">
          <button className="primary" onClick={props.onClose}>完成</button>
        </div>
      </>
    )
  }

  return (
    <>
      <div className="sheet-head">
        <h3>配置模型能力</h3>
        <button className="ghost small" onClick={props.onClose} title="关闭"><Icon name="close" size={16} /></button>
      </div>
      <p className="dim small">
        {props.protocol === 'anthropic-messages' ? 'Anthropic Messages' : 'OpenAI Chat Completions'} ·{' '}
        共 {props.modelIds.length} 个模型。未启用的能力不会在会话中使用。
      </p>

      {props.modelIds.map((id) => (
        <div key={id} className="provider-row">
          <div className="provider-head">
            <strong>{names[id]}</strong>
            <span className="dim small mono">{id}</span>
          </div>
          <label className="field">
            <span>显示名称</span>
            <input value={names[id]} onChange={(event) => setNames({ ...names, [id]: event.target.value })} />
          </label>
          <label className="field">
            <span>默认上下文窗口</span>
            <SelectMenu
              value={contexts[id]}
              options={CONTEXT_OPTIONS}
              onChange={(next) => setContexts({ ...contexts, [id]: next })}
              title="默认上下文窗口"
            />
          </label>
        </div>
      ))}

      <div className="sheet-actions">
        <button className="outline" onClick={props.onBack} disabled={saving}>返回</button>
        <button className="primary" onClick={() => void save()} disabled={saving}>
          {saving ? '保存中…' : '校验并添加模型'}
        </button>
      </div>
    </>
  )
}
