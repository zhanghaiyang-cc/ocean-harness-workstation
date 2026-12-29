import { useCallback, useEffect, useState } from 'react'
import { CMD, invoke, useAppState } from './store.ts'

interface KnowledgeRow {
  id: string
  name: string
  description: string
  tool_id: string
  enabled: boolean
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/login|logged|auth|unauthor/i.test(message)) return '请先登录 ocean_harness 后再管理知识库。'
  return message.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
}

function Switch({ enabled, busy, onChange }: { enabled: boolean; busy: boolean; onChange: () => void }): React.JSX.Element {
  return (
    <button className={`switch small${enabled ? ' on' : ''}`} disabled={busy} onClick={onChange} aria-label={enabled ? '停用' : '启用'}>
      <span />
    </button>
  )
}

export function KnowledgeView(): React.JSX.Element {
  const [rows, setRows] = useState<KnowledgeRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const appState = useAppState()
  const account = appState.auth?.apiKeyId

  const load = useCallback(async (): Promise<void> => {
    setError(null)
    try {
      setRows(await invoke<KnowledgeRow[]>(CMD.knowledgeList))
    } catch (caught) {
      setRows([])
      setError(errorText(caught))
    }
  }, [])

  useEffect(() => {
    setRows(null)
    void load()
  }, [load, account, appState.configRevision])

  const toggle = async (row: KnowledgeRow): Promise<void> => {
    if (busy) return
    setBusy(row.id)
    setError(null)
    try {
      await invoke(CMD.knowledgeToggle, row.id, !row.enabled)
      await load()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <div className="capability-bar">
        <span className="dim small">按当前账号授权下发</span>
      </div>
      <div className="scroll plugins-scroll">
        <div className="plugins-panel">
          <p className="dim small plugins-intro">启用的知识库会在执行任务时把介绍提供给模型，由模型按需调用检索获取补充信息。启停改动对后续启动或恢复的会话生效。</p>
          {error && <div className="banner error capability-error">{error}</div>}
          <section className="settings-group">
            {rows === null ? <p className="dim small">加载中…</p> : rows.length === 0 ? (
              <div className="empty-state capability-empty">
                <h2>还没有可启用的知识库</h2>
                <p>请在后台 API Key 中授权知识库，并在知识库中开启「暴露为 MCP 工具」。</p>
              </div>
            ) : (
              <div className="plugin-list">
                {rows.map((row) => (
                  <div className="plugin-row" key={row.id}>
                    <div className="plugin-main">
                      <span className="plugin-name">{row.name}</span>
                      <p className="dim small plugin-desc">{row.description || '暂无介绍'}</p>
                      <span className="dim small mono">{row.tool_id}</span>
                    </div>
                    <Switch enabled={row.enabled} busy={busy === row.id} onChange={() => void toggle(row)} />
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </>
  )
}
