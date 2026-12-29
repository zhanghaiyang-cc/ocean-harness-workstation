import { useEffect, useState } from 'react'
import type { CollaborationSettings } from '../shared/types.ts'
import { invoke, CMD } from './store.ts'

interface Props {
  collaboration: CollaborationSettings
  /** Whether a backend account is signed in; drives the connection hint. */
  signedIn: boolean
  onChange: (patch: Partial<CollaborationSettings>) => Promise<void>
}

interface CollabStatus {
  connected: boolean
  deviceId: string
}

function Switch({ on, disabled, onToggle }: { on: boolean; disabled?: boolean; onToggle: () => void }): React.JSX.Element {
  return (
    <button
      className={`switch ${on ? 'on' : ''}`}
      disabled={disabled}
      onClick={onToggle}
      aria-pressed={on}
    >
      <span />
    </button>
  )
}

function Row({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <strong>{title}</strong>
        <p className="dim small">{hint}</p>
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  )
}

/**
 * 协作：允许同一账号的 App 远程操作本工作站。总开关默认关闭；
 * 三个子权限分别控制 App 的新建会话 / 删除会话 / 发送新任务。
 */
export function CollaborationSettingsPanel({ collaboration, signedIn, onChange }: Props): React.JSX.Element {
  const [status, setStatus] = useState<CollabStatus | null>(null)

  useEffect(() => {
    let alive = true
    const load = (): void => {
      void invoke<CollabStatus>(CMD.collabStatus)
        .then((next) => { if (alive) setStatus(next) })
        .catch(() => { if (alive) setStatus(null) })
    }
    load()
    const timer = setInterval(load, 5000)
    return () => { alive = false; clearInterval(timer) }
  }, [])

  const enabled = collaboration.enabled
  return (
    <div className="settings-panel">
      <p className="dim small">
        开启后，同一账号登录的 App 可以远程查看工作区与任务执行摘要、发送消息、新建会话，并按需查看任务产物。
      </p>

      <Row title="允许 App 协作" hint="总开关。关闭时 App 的一切操作都会被拒绝。">
        <Switch on={enabled} onToggle={() => void onChange({ enabled: !enabled })} />
      </Row>

      <Row title="允许新建会话" hint="App 可以选择工作区并下发新任务。">
        <Switch
          on={collaboration.allowCreateSession}
          disabled={!enabled}
          onToggle={() => void onChange({ allowCreateSession: !collaboration.allowCreateSession })}
        />
      </Row>

      <Row title="允许删除会话" hint="App 可以删除会话（不可逆，App 侧会二次确认）。">
        <Switch
          on={collaboration.allowDeleteSession}
          disabled={!enabled}
          onToggle={() => void onChange({ allowDeleteSession: !collaboration.allowDeleteSession })}
        />
      </Row>

      <Row title="允许发送新任务" hint="App 可以给已有会话发送新消息。">
        <Switch
          on={collaboration.allowSendTask}
          disabled={!enabled}
          onToggle={() => void onChange({ allowSendTask: !collaboration.allowSendTask })}
        />
      </Row>

      <Row
        title="连接状态"
        hint={
          status?.connected
            ? `已连接后端协作通道（设备 ${status.deviceId.slice(0, 8)}…）`
            : !enabled
              ? '协作未开启。'
              : !signedIn
                ? '未连接：登录后自动建立连接，请先登录工作台账号。'
                : '正在连接后端协作通道，稍候片刻会自动重试。'
        }
      >
        <span className={`dot ${status?.connected ? 'ok' : ''}`} />
      </Row>
    </div>
  )
}