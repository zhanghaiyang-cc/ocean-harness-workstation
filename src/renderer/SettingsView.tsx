import { useEffect, useState } from 'react'
import type { GeneralSettings, ProviderProtocol, Task, Workspace } from '../shared/types.ts'
import {
  invoke,
  refreshSettings,
  restoreTask,
  restoreWorkspace,
  useAppState,
  CMD,
  type PublicSettings,
  type UpdateStatus,
} from './store.ts'
import { THEMES, type ThemeKey } from './useTheme.ts'
import { ModelConfigDialog } from './ModelConfigDialog.tsx'
import { GeneralSettingsPanel } from './GeneralSettings.tsx'
import { CollaborationSettingsPanel } from './CollaborationSettings.tsx'
import { MemorySettings } from './MemorySettings.tsx'
import { UpdatePanel } from './UpdateSettings.tsx'
import { PlanSettingsPanel } from './PlanSettingsPanel.tsx'
import { relativeTime } from './format.ts'
import { WorkspaceIcon, workspaceColor } from './workspaceStyle.tsx'
import { DeleteSessionDialog } from './SessionMenu.tsx'
import { DeleteWorkspaceDialog } from './WorkspaceMenu.tsx'
import { Icon, type IconName } from './Icons.tsx'
import { AccountSettingsPanel } from './AccountSettings.tsx'
import { BrandMark } from './BrandMark.tsx'
import type { AuthProfile } from '../shared/types.ts'

interface Props {
  settings: PublicSettings | null
  theme: ThemeKey
  onTheme: (key: ThemeKey) => void
  /** Sessions the user archived; each can be restored to the list. */
  archivedTasks: Task[]
  /** Workspaces the user archived; restoring brings their sessions back too. */
  archivedWorkspaces: Workspace[]
  /** Active workspaces, for the per-workspace memory panel. */
  workspaces?: Workspace[]
  /** Login state for the account & security panel. */
  auth?: AuthProfile | null
  onClose: () => void
}

type Section = 'general' | 'appearance' | 'models' | 'plan' | 'memory' | 'collaboration' | 'archive' | 'update' | 'about' | 'account'

const NAV: Array<{ key: Section; label: string; icon: IconName }> = [
  { key: 'general', label: '通用', icon: 'settings' },
  { key: 'appearance', label: '外观', icon: 'theme' },
  { key: 'models', label: '模型', icon: 'tools' },
  { key: 'plan', label: '计划', icon: 'calendar' },
  { key: 'memory', label: '记忆', icon: 'target' },
  { key: 'collaboration', label: '协作', icon: 'tools' },
  { key: 'account', label: '账号与安全', icon: 'settings' },
  { key: 'archive', label: '会话归档', icon: 'archive' },
  { key: 'update', label: '检查更新', icon: 'download' },
  { key: 'about', label: '关于', icon: 'info' },
]

/**
 * Settings window with a left navigation rail (image 1/2). Only 通用, 外观,
 * 模型, 会话归档 and 关于 are built; the rest of the app's categories are not listed.
 */
export function SettingsView({ settings, theme, onTheme, archivedTasks, archivedWorkspaces, workspaces, auth, onClose }: Props): React.JSX.Element {
  const [section, setSection] = useState<Section>('general')
  const update = useAppState().update

  return (
    <div className="overlay" onClick={onClose}>
      <div className="settings-window" onClick={(event) => event.stopPropagation()}>
        <aside className="settings-nav">
          <div className="settings-nav-title">设置</div>
          {NAV.map((item) => (
            <button
              key={item.key}
              className={`settings-nav-item ${section === item.key ? 'active' : ''}`}
              onClick={() => setSection(item.key)}
            >
              <span className="ico"><Icon name={item.icon} size={17} /></span>
              <span>{item.label}</span>
              {item.key === 'update' && update?.hasUpdate ? (
                <span
                  className="settings-nav-bubble"
                  title={update.latest?.versionName ? `发现新版本 ${update.latest.versionName}` : '发现新版本'}
                />
              ) : null}
            </button>
          ))}
        </aside>

        <div className="settings-content">
          <div className="settings-content-head">
            <h3>{NAV.find((item) => item.key === section)?.label}</h3>
            <button className="ghost small" onClick={onClose} title="关闭"><Icon name="close" size={16} /></button>
          </div>

          {section === 'general' && (
            <GeneralSettingsPanel
              general={settings?.general ?? defaultGeneral()}
              onChange={async (patch) => {
                await invoke(CMD.setGeneral, patch)
                await refreshSettings()
              }}
            />
          )}

          {section === 'appearance' && (
            <div className="settings-panel">
              <p className="dim small">与 App 一致的六套配色，随时切换。</p>
              <div className="theme-grid">
                {THEMES.map((item) => (
                  <button
                    key={item.key}
                    className={`theme-card ${theme === item.key ? 'active' : ''}`}
                    onClick={() => onTheme(item.key)}
                  >
                    <span className="theme-swatch">
                      {item.swatch.map((color) => (<span key={color} style={{ background: color }} />))}
                    </span>
                    <span className="theme-name">{item.label}</span>
                    <span className="theme-desc">{item.desc}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {section === 'models' && <ModelsPanel settings={settings} />}

          {section === 'plan' && <PlanSettingsPanel settings={settings} />}

          {section === 'memory' && (
            <MemorySettings workspaces={(workspaces ?? []).filter((w) => !w.archivedAt)} />
          )}

          {section === 'archive' && (
            <ArchivePanel archivedTasks={archivedTasks} archivedWorkspaces={archivedWorkspaces} />
          )}

          {section === 'collaboration' && (
            <CollaborationSettingsPanel
              collaboration={settings?.collaboration ?? { enabled: false, allowCreateSession: true, allowDeleteSession: true, allowSendTask: true }}
              signedIn={!!auth}
              onChange={async (patch) => {
                await invoke(CMD.setCollaboration, patch)
                await refreshSettings()
              }}
            />
          )}

          {section === 'account' && <AccountSettingsPanel auth={auth ?? null} />}

          {section === 'update' && <UpdatePanel />}

          {section === 'about' && <AboutPanel />}
        </div>
      </div>
    </div>
  )
}

type ArchiveFilter = 'session' | 'workspace'

/** Archived sessions and workspaces in one place, filterable, restorable or deletable. */
function ArchivePanel(props: {
  archivedTasks: Task[]
  archivedWorkspaces: Workspace[]
}): React.JSX.Element {
  const [filter, setFilter] = useState<ArchiveFilter>('session')
  const [deletingTask, setDeletingTask] = useState<Task | null>(null)
  const [deletingWorkspace, setDeletingWorkspace] = useState<Workspace | null>(null)
  const sessions = [...props.archivedTasks].sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
  const workspaces = [...props.archivedWorkspaces].sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))

  return (
    <div className="settings-panel">
      <section className="settings-group">
        <div className="archive-filter">
          <button
            className={`segment ${filter === 'session' ? 'active' : ''}`}
            onClick={() => setFilter('session')}
          >
            会话 {sessions.length}
          </button>
          <button
            className={`segment ${filter === 'workspace' ? 'active' : ''}`}
            onClick={() => setFilter('workspace')}
          >
            工作区 {workspaces.length}
          </button>
        </div>

        {filter === 'session' ? (
          sessions.length === 0 ? (
            <p className="dim small">还没有归档的会话。</p>
          ) : (
            sessions.map((task) => (
              <div key={task.id} className="archive-row">
                <span className="task-title" title={task.title}>{task.title}</span>
                <span className="dim small">{relativeTime(task.archivedAt ?? task.updatedAt)}归档</span>
                <button className="outline small" onClick={() => void restoreTask(task.id)}>
                  恢复
                </button>
                <button className="ghost danger small" onClick={() => setDeletingTask(task)}>
                  删除
                </button>
              </div>
            ))
          )
        ) : workspaces.length === 0 ? (
          <p className="dim small">还没有归档的工作区。</p>
        ) : (
          workspaces.map((workspace) => (
            <div key={workspace.id} className="archive-row">
              <span className="ws-icon">
                <WorkspaceIcon icon={workspace.icon} color={workspaceColor(workspace)} size={16} />
              </span>
              <span className="task-title" title={workspace.name}>{workspace.name}</span>
              <span className="dim small">{relativeTime(workspace.archivedAt ?? workspace.addedAt)}归档</span>
              <button className="outline small" onClick={() => void restoreWorkspace(workspace.id)}>
                恢复
              </button>
              <button className="ghost danger small" onClick={() => setDeletingWorkspace(workspace)}>
                删除
              </button>
            </div>
          ))
        )}
      </section>

      {deletingTask && (
        <DeleteSessionDialog task={deletingTask} onClose={() => setDeletingTask(null)} />
      )}
      {deletingWorkspace && (
        <DeleteWorkspaceDialog workspace={deletingWorkspace} onClose={() => setDeletingWorkspace(null)} />
      )}
    </div>
  )
}

/** 关于：产品定位、核心能力、运行方式与版本信息。 */
function AboutPanel(): React.JSX.Element {
  const storeUpdate = useAppState().update
  const [version, setVersion] = useState<string>(storeUpdate?.currentVersion ?? '')

  useEffect(() => {
    if (version) return
    let alive = true
    void invoke<UpdateStatus>(CMD.updateStatus)
      .then((status) => {
        if (alive && status?.currentVersion) setVersion(status.currentVersion)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [version])

  return (
    <div className="settings-panel">
      <section className="settings-group">
        <div className="about-head">
          <BrandMark size={40} />
          <div>
            <h4 className="about-name">Ocean Harness 工作站</h4>
            <p className="dim small">版本 {version || '—'} · 个人长期使用的 AI 开发工作台</p>
          </div>
        </div>
        <p className="small about-lead">
          以本地项目目录为工作区，把任务交给智能体持续执行：过程全程可见、可随时插手、结果可追溯，跨天也能接着干。
          它不是面向普通用户的聊天产品，只为这一台机器上的你服务。
        </p>
      </section>

      <section className="settings-group">
        <h5 className="group-title">能做什么</h5>
        <ul className="about-list">
          <li><strong>会话与任务</strong>：每个任务独立会话、独立运行，状态清晰（待排队 / 进行中 / 待验收 / 等你处理 / 已取消），支持继续、叫停、分支与归档。</li>
          <li><strong>工作区</strong>：以真实目录为边界，可选多个源文件夹；右侧面板随会话切换文件、Git 与终端。</li>
          <li><strong>模型</strong>：登录后台后自动使用授权的模型池，也可在「设置 · 模型」添加自己的 OpenAI 兼容 / Anthropic 协议模型。</li>
          <li><strong>技能 · 工具</strong>：从授权技能市场安装技能包，启用工具市场里的平台 MCP 工具，或接入自己的 MCP 服务。</li>
          <li><strong>知识库</strong>：启用已授权并暴露为 MCP 工具的知识库，任务中由模型按需检索补充信息。</li>
          <li><strong>计划模式</strong>：异构模型双审、可配置角色与上下文窗口，产出可交接的计划文档与验收关口。</li>
          <li><strong>定时任务</strong>、<strong>插件</strong>与<strong>长期记忆</strong>：按计划自动发起任务，按需扩展或停用能力，跨会话记住你的偏好与工作区约定。</li>
        </ul>
      </section>

      <section className="settings-group">
        <h5 className="group-title">运行方式</h5>
        <ul className="about-list">
          <li>桌面端为 Electron 客户端，任务的执行、工具与沙箱由本地 DeepSeek Harness 子进程完成；模型请求走你授权的服务端转发或自定义模型。</li>
          <li>执行真相留在 DSH 会话日志，意图与决策留在本机数据目录，两边以会话 ID 关联，不复制对方状态。</li>
          <li>密钥用系统钥匙串加密保存，只注入子进程环境，不写入配置文件。</li>
          <li>审批默认 10 分钟未处理自动拒绝；重启时正在运行的任务统一降级为「等你处理」，不会偷偷重放。</li>
        </ul>
      </section>
    </div>
  )
}

function ModelsPanel({ settings }: { settings: PublicSettings | null }): React.JSX.Element {
  const [adding, setAdding] = useState(false)
  // Only the user's own providers belong here; the managed ocean_harness relay
  // is configured automatically at login (fixed backend + the auth key), so the
  // settings page never asks for a backend URL or API key.
  const providers = (settings?.providers ?? []).filter((provider) => !provider.managed)

  const setDefault = async (provider: string, model: string): Promise<void> => {
    await invoke(CMD.updateSettings, { defaultModel: { provider, model } })
    await refreshSettings()
  }

  return (
    <div className="settings-panel">
      <section className="settings-group">
        <div className="row-between">
          <div>
            <h5 className="group-title">自定义模型</h5>
            <p className="dim small">按 OpenAI Chat Completions 或 Anthropic Messages 协议接入。</p>
          </div>
          <button className="primary small" onClick={() => setAdding(true)}><Icon name="plus" size={14} /> 添加模型</button>
        </div>
        {providers.length === 0 && <p className="dim small">还没有自定义模型。</p>}
        {providers.map((provider) => (
          <div key={provider.id} className="provider-row">
            <div className="provider-head">
              <strong>{provider.displayName ?? provider.id}</strong>
              <span className="badge">{protocolLabel(provider.api)}</span>
              <span className="dim small mono">{provider.models?.join(', ') || '无模型'}</span>
              <span style={{ flex: 1 }} />
              <button
                className="small"
                disabled={!provider.models?.length}
                onClick={() => void setDefault(provider.id, provider.models?.[0] ?? '')}
              >
                设为新会话默认
              </button>
              <button
                className="ghost small"
                onClick={() => void invoke(CMD.removeProvider, provider.id).then(() => refreshSettings())}
              >
                删除
              </button>
            </div>
          </div>
        ))}
      </section>

      <section className="settings-group">
        <h5 className="group-title">运行环境</h5>
        <NodePathField current={settings?.nodePath ?? ''} />
      </section>

      {adding && (
        <ModelConfigDialog
          onClose={() => setAdding(false)}
          onSaved={async () => { setAdding(false); await refreshSettings() }}
        />
      )}
    </div>
  )
}

function protocolLabel(api: ProviderProtocol | undefined): string {
  return api === 'anthropic-messages' ? 'Anthropic Messages' : 'OpenAI 兼容'
}

function NodePathField({ current }: { current: string }): React.JSX.Element {
  const [value, setValue] = useState(current)
  return (
    <div className="provider-grid">
      <input placeholder="/usr/local/bin/node（需 ≥ 24.9）" value={value} onChange={(e) => setValue(e.target.value)} />
      <button className="small" onClick={() => { void invoke(CMD.updateSettings, { nodePath: value }).then(() => refreshSettings()) }}>
        保存
      </button>
    </div>
  )
}

function defaultGeneral(): GeneralSettings {
  return { language: 'zh-CN', fontScale: 3, linkOpen: 'embedded', skillAutoUpdate: true, bundleAutoUpdate: true, computerControl: false }
}
