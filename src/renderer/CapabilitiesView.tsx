import { useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from './Icons.tsx'
import { CMD, invoke, useAppState } from './store.ts'

export interface SkillRow {
  id: string
  description: string
  version: string
  enabled: boolean
}

export interface SkillMarketRow {
  id: string
  slug: string
  name: string
  display_name?: string
  description: string
  version: string
  size_bytes: number
  download_url: string
}

function compareVersions(a: string, b: string): number {
  const parse = (value: string): number[] => {
    const parts = (value || '').trim().replace(/^v/i, '').split('.')
    const nums = parts.slice(0, 3).map((part) => (/^\d+$/.test(part) ? Number(part) : 0))
    while (nums.length < 3) nums.push(0)
    return nums
  }
  const left = parse(a)
  const right = parse(b)
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1
  }
  return 0
}

export interface RemoteRow {
  id: string
  enabled: boolean
  transport: string
  tools: string[]
}

export interface MarketTool {
  id: string
  name: string
  description: string
  enabled: boolean
}

export interface MarketGroup {
  id: string
  name: string
  tools: MarketTool[]
}

/** The two market tabs; the composer's "+" menu maps 技能/工具 onto them. */
type Tab = 'skills' | 'tools'
type ToolView = 'market' | 'custom'

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/login|logged|auth|unauthor/i.test(message)) return '请先登录 ocean_harness 后再管理技能和工具。'
  return message.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
}

function Switch({ enabled, busy, onChange }: { enabled: boolean; busy: boolean; onChange: () => void }): React.JSX.Element {
  return (
    <button className={`switch small${enabled ? ' on' : ''}`} disabled={busy} onClick={onChange} aria-label={enabled ? '停用' : '启用'}>
      <span />
    </button>
  )
}

const AVATAR_TINTS = ['#4f8cff', '#8b5cf6', '#3b82f6', '#f43f5e', '#22c55e', '#f59e0b']

function avatarTint(id: string): string {
  let hash = 0
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return AVATAR_TINTS[hash % AVATAR_TINTS.length]!
}

interface Draft {
  name: string
  url: string
  token: string
  advanced: boolean
  json: string
}

const EMPTY_DRAFT: Draft = { name: '', url: '', token: '', advanced: false, json: '' }

export function CapabilitiesView(): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('skills')
  const [toolView, setToolView] = useState<ToolView>('market')
  const [skills, setSkills] = useState<SkillRow[] | null>(null)
  const [skillMarket, setSkillMarket] = useState<SkillMarketRow[] | null>(null)
  const [skillMarketError, setSkillMarketError] = useState<string | null>(null)
  const [remotes, setRemotes] = useState<RemoteRow[] | null>(null)
  const [market, setMarket] = useState<MarketGroup[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [marketError, setMarketError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set())
  const [installOpen, setInstallOpen] = useState(false)
  const [installValue, setInstallValue] = useState('')
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [adding, setAdding] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const load = useCallback(async (): Promise<void> => {
    setError(null)
    setMarketError(null)
    try {
      if (tab === 'skills') {
        setSkills(await invoke<SkillRow[]>(CMD.skillsList))
        // 商店列表单独容错：未登录或未授权不应让本机列表报错。
        try {
          setSkillMarket(await invoke<SkillMarketRow[]>(CMD.skillsMarket))
          setSkillMarketError(null)
        } catch (caught) {
          setSkillMarket([])
          setSkillMarketError(errorText(caught))
        }
        return
      }
      setRemotes(await invoke<RemoteRow[]>(CMD.remoteList))
      // 市场工具单独容错：未登录或后端不可用不应让本机服务列表报错。
      try {
        setMarket(await invoke<MarketGroup[]>(CMD.marketList))
      } catch (caught) {
        setMarket([])
        setMarketError(errorText(caught))
      }
    } catch (caught) {
      if (tab === 'tools') setRemotes([])
      setError(errorText(caught))
    }
  }, [tab])

  const appState = useAppState()
  const account = appState.auth?.apiKeyId
  useEffect(() => {
    setMarket(null)
    void load()
  }, [load, account, appState.configRevision])

  const run = async (key: string, command: string, ...args: unknown[]): Promise<boolean> => {
    if (busy) return false
    setBusy(key)
    setError(null)
    try {
      await invoke(command, ...args)
      await load()
      return true
    } catch (caught) {
      setError(errorText(caught))
      return false
    } finally {
      setBusy(null)
    }
  }

  const install = async (source: string): Promise<void> => {
    const value = source.trim()
    if (!value) return
    if (/^https?:\/\//i.test(value) && !/^https:\/\//i.test(value)) {
      setError('仅支持可信的 HTTPS 技能包 URL。')
      return
    }
    if (/^https:\/\//i.test(value) && !window.confirm('请确认这个 HTTPS 技能包来源可信，继续安装？')) return
    if (await run('install', CMD.skillsInstall, value)) {
      setInstallValue('')
      setInstallOpen(false)
    }
  }

  const removeSkill = (id: string): void => {
    if (window.confirm(`确认卸载技能「${id}」？`)) void run(`skill:${id}`, CMD.skillsRemove, id)
  }

  const installFromMarket = (row: SkillMarketRow): void => {
    void run(`market:${row.id}`, CMD.skillsInstallMarket, row.id)
  }

  const removeRemote = (id: string): void => {
    if (window.confirm(`确认移除 MCP 服务「${id}」？`)) void run(`remote:${id}`, CMD.remoteRemove, id)
  }

  const addRemote = async (): Promise<void> => {
    let servers: Record<string, unknown>
    if (draft.advanced) {
      if (!draft.json.trim()) return
      try {
        const parsed = JSON.parse(draft.json) as Record<string, unknown>
        servers = (parsed.mcpServers ?? parsed) as Record<string, unknown>
      } catch {
        setError('MCP JSON 格式错误')
        return
      }
    } else {
      const name = draft.name.trim()
      const url = draft.url.trim()
      if (!name || !url) {
        setError('请填写服务名和 MCP 地址')
        return
      }
      const token = draft.token.trim()
      servers = { [name]: token ? { url, bearerToken: token } : { url } }
    }
    if (await run('remote:add', CMD.remoteImport, JSON.stringify({ mcpServers: servers }))) {
      setDraft(EMPTY_DRAFT)
      setAdding(false)
    }
  }

  const tabs = (
    <div className="plugins-tabs">
      <button className={`plugins-tab${tab === 'skills' ? ' active' : ''}`} onClick={() => setTab('skills')}>技能市场</button>
      <button className={`plugins-tab${tab === 'tools' ? ' active' : ''}`} onClick={() => setTab('tools')}>工具市场</button>
    </div>
  )

  const headAction = tab === 'skills' ? (
    <button className="outline small capability-head-action" onClick={() => setInstallOpen((value) => !value)}>
      {installOpen ? '收起' : '自定义技能'}
    </button>
  ) : toolView === 'custom' ? null : (
    <button className="outline small capability-head-action" onClick={() => { setError(null); setToolView('custom') }}>自定义工具</button>
  )

  const bar = (
    <div className="capability-bar">
      {tabs}
      {headAction}
    </div>
  )

  const skillsBody = (
    <section className="settings-group">
      {installOpen && (
        <div className="capability-install-panel">
          <div className="capability-install">
            <input value={installValue} onChange={(event) => setInstallValue(event.target.value)} placeholder="本地技能包绝对路径或 HTTPS 包 URL" />
            <button className="outline" disabled={!installValue.trim() || Boolean(busy)} onClick={() => void install(installValue)}>安装</button>
            <input ref={fileRef} type="file" hidden onChange={(event) => {
              const file = event.target.files?.[0]
              const path = file ? window.api.getPathForFile(file) : null
              if (path) void install(path)
              event.target.value = ''
            }} />
            <button className="outline" disabled={Boolean(busy)} onClick={() => fileRef.current?.click()}>选择文件</button>
          </div>
          <p className="dim small">导入技能包（含 SKILL.md 的 .skill/.zip）后会自动启用，可随时停用。</p>
        </div>
      )}
      {skills === null ? <p className="dim small">加载中…</p> : skills.length === 0 ? <div className="empty-state capability-empty"><h2>还没有安装技能</h2><p>可从下方「可下载」安装，或用右上角「自定义技能」导入本地技能包。</p></div> : (
        <div className="plugin-list">{skills.map((row) => <div className="plugin-row" key={row.id}>
          <div className="plugin-main"><span className="plugin-name">{row.id}{row.version ? <span className="dim small">{` · v${row.version}`}</span> : null}</span><p className="dim small plugin-desc">{row.description || '暂无描述'}</p></div>
          <Switch enabled={row.enabled} busy={busy === `skill:${row.id}`} onChange={() => void run(`skill:${row.id}`, CMD.skillsToggle, row.id, !row.enabled)} />
          <button className="ghost danger small plugin-action" disabled={Boolean(busy)} onClick={() => removeSkill(row.id)}>卸载</button>
        </div>)}</div>
      )}

      <div className="subsection-title" style={{ marginTop: 20 }}><h5>可下载</h5></div>
      {skillMarketError ? <p className="dim small">{skillMarketError}</p> : skillMarket === null ? <p className="dim small">加载中…</p> : skillMarket.length === 0 ? <p className="dim small">暂无可下载技能，请确认 Key 已授权技能包。</p> : (
        <div className="plugin-list">{skillMarket.map((row) => {
          const installed = skills?.find((item) => item.id === (row.slug || row.name))
          const newer = installed ? compareVersions(row.version, installed.version) > 0 : false
          const label = !installed ? '安装' : newer ? '更新' : '已下载'
          const title = row.name || row.slug
          return <div className="plugin-row" key={row.id}>
            <div className="plugin-main"><span className="plugin-name">{title}{row.version ? <span className="dim small">{` · v${row.version}`}</span> : null}{row.slug && row.slug !== title ? <span className="dim small">{` · ${row.slug}`}</span> : null}</span><p className="dim small plugin-desc">{row.description || '暂无描述'}</p></div>
            <button className="outline small plugin-action" disabled={Boolean(busy) || (installed ? !newer : false)} onClick={() => installFromMarket(row)}>{label}</button>
          </div>
        })}</div>
      )}
    </section>
  )

  const flipGroup = (id: string): void => {
    setOpenGroups((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const marketBody = (
    <section className="settings-group">
      <div className="capability-group">
        <div className="capability-group-head"><strong>工具市场</strong><span className="dim small">按当前账号授权下发</span></div>
        {marketError ? <div className="banner error capability-error">{marketError}</div> : market === null ? <p className="dim small">加载中…</p> : market.length === 0 ? <div className="plugin-list"><div className="plugin-row"><div className="plugin-main"><p className="dim small plugin-desc">暂无可用的平台工具。</p></div></div></div> : market.map((group) => {
          const open = openGroups.has(group.id)
          const enabledCount = group.tools.filter((tool) => tool.enabled).length
          const allOn = group.tools.length > 0 && enabledCount === group.tools.length
          const groupBusy = busy === `group:${group.id}`
          return <div className={`capability-group market-group${open ? ' open' : ''}`} key={group.id}>
            <div className="capability-group-head market-group-head">
              <button className="market-group-toggle" onClick={() => flipGroup(group.id)} aria-expanded={open}>
                <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
                <strong>{group.name}</strong>
                <span className="mono dim small market-group-id">{group.id}</span>
                <span className="dim small">{enabledCount ? `${enabledCount}/${group.tools.length} 个启用` : `${group.tools.length} 个工具`}</span>
              </button>
              <Switch enabled={allOn} busy={groupBusy} onChange={() => void run(`group:${group.id}`, CMD.marketSetGroup, group.id, !allOn)} />
            </div>
            {open && <div className="plugin-list">{group.tools.map((tool) => <div className="plugin-row" key={`${group.id}:${tool.id}`}><div className="plugin-main"><span className="plugin-name">{tool.name}</span><p className="dim small plugin-desc">{tool.description || '暂无描述'}</p></div><Switch enabled={tool.enabled} busy={busy === `market:${group.id}:${tool.id}`} onChange={() => void run(`market:${group.id}:${tool.id}`, CMD.marketToggle, group.id, tool.id, !tool.enabled)} /></div>)}</div>}
          </div>
        })}
      </div>
      <div className="capability-group">
        <div className="capability-group-head"><strong>我的 MCP 服务</strong><span className="dim small">{remotes?.filter((row) => row.enabled).length ?? 0} 个启用</span></div>
        <div className="plugin-list">
          {remotes === null ? <div className="plugin-row"><span className="dim small">加载中…</span></div> : remotes.length === 0 ? (
            <div className="plugin-row"><div className="plugin-main"><p className="dim small plugin-desc">还没有自定义 MCP 服务，点击右上角「自定义工具」添加。</p></div></div>
          ) : remotes.map((row) => <div className="plugin-row" key={row.id}>
            <div className="plugin-main"><div className="plugin-head"><span className="plugin-name">{row.id}</span><span className="chip-ok">{row.transport}</span></div><p className="dim small plugin-desc">{row.tools.length ? `${row.tools.length} 个工具` : '暂无工具'}</p></div>
            <Switch enabled={row.enabled} busy={busy === `remote:${row.id}`} onChange={() => void run(`remote:${row.id}`, CMD.remoteToggle, row.id, !row.enabled)} />
          </div>)}
        </div>
      </div>
    </section>
  )

  const customBody = (
    <section className="settings-group">
      <div className="capability-subhead">
        <button className="ghost small" onClick={() => { setAdding(false); setError(null); setToolView('market') }}>← 返回工具市场</button>
        <strong>MCP 服务管理</strong>
        <span className="grow" />
        <span className="dim small">{remotes?.length ?? 0} 个服务</span>
      </div>
      {adding ? (
        <div className="capability-add-form">
          {draft.advanced ? (
            <textarea rows={6} value={draft.json} onChange={(event) => setDraft({ ...draft, json: event.target.value })} placeholder={'粘贴标准 MCP 配置 JSON，例如 {"mcpServers":{"demo":{"url":"https://…","headers":{}}}}'} />
          ) : (
            <>
              <input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} placeholder="服务名，例如 demo（字母、数字、- 或 _）" />
              <input value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })} placeholder="MCP 地址，例如 https://example.com/mcp" />
              <input value={draft.token} onChange={(event) => setDraft({ ...draft, token: event.target.value })} placeholder="访问令牌（可选，以 Bearer 方式发送）" />
            </>
          )}
          <div className="capability-actions">
            <button className="ghost small" onClick={() => setDraft({ ...draft, advanced: !draft.advanced })}>{draft.advanced ? '简单模式' : '高级：粘贴 JSON'}</button>
            <span className="grow" />
            <button className="ghost small" onClick={() => { setAdding(false); setDraft(EMPTY_DRAFT) }}>取消</button>
            <button className="primary" disabled={Boolean(busy)} onClick={() => void addRemote()}>导入并启用</button>
          </div>
        </div>
      ) : (
        <button className="outline capability-add-trigger" disabled={Boolean(busy)} onClick={() => setAdding(true)}>+ 添加 MCP 服务</button>
      )}
      {remotes === null ? <p className="dim small">加载中…</p> : remotes.length === 0 ? <div className="empty-state capability-empty"><h2>还没有 MCP 服务</h2><p>添加 Streamable HTTP 或 SSE 服务后立即生效，无需重启会话。</p></div> : (
        <div className="plugin-list">{remotes.map((row) => <div className="plugin-row mcp-row" key={row.id}>
          <span className="mcp-avatar" style={{ background: avatarTint(row.id) }}>{row.id.slice(0, 1).toUpperCase()}</span>
          <div className="plugin-main">
            <div className="plugin-head"><span className="plugin-name">{row.id}</span><span className={`dot${row.enabled ? ' ok' : ''}`} /></div>
            <p className="dim small plugin-desc">{row.transport} · {row.tools.length ? `${row.tools.length} 个工具` : '暂无工具'}</p>
          </div>
          <Switch enabled={row.enabled} busy={busy === `remote:${row.id}`} onChange={() => void run(`remote:${row.id}`, CMD.remoteToggle, row.id, !row.enabled)} />
          <button className="ghost danger small plugin-action" disabled={Boolean(busy)} onClick={() => removeRemote(row.id)}>移除</button>
        </div>)}</div>
      )}
    </section>
  )

  const body = (
    <>
      <p className="dim small plugins-intro">技能和工具的改动会在新会话中生效。当前会话会继续使用已加载的能力。</p>
      {error && <div className="banner error capability-error">{error}</div>}
      {tab === 'skills' ? skillsBody : toolView === 'market' ? marketBody : customBody}
    </>
  )

  return (
    <>
      {bar}
      <div className="scroll plugins-scroll">
        <div className="plugins-panel">{body}</div>
      </div>
    </>
  )
}
