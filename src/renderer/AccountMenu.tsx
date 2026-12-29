import { useEffect, useState } from 'react'
import type {
  AuthProfile,
  DeviceEventView,
  DeviceRecordView,
} from '../shared/types.ts'
import {
  accountLoginBackend,
  completeDeviceEnroll,
  listDeviceEvents,
  listDevices,
  markDeviceEventsRead,
  registerBackend,
  resetAccountPassword,
  revokeDevice,
  sendAuthCode,
  sendDeviceCode,
} from './store.ts'
import { Icon } from './Icons.tsx'

interface Props {
  profile: AuthProfile | null
  onOpenSettings: () => void
  onLogin: () => void
  onLogout: () => void
}

/**
 * WorkStation-style account panel anchored above the rail footer. Signed in it
 * shows the account name plus settings/logout; signed out it shows a single
 * 登录 entry that opens the login dialog.
 */
export function AccountMenu(props: Props): React.JSX.Element {
  const { profile } = props
  const [devicesOpen, setDevicesOpen] = useState(false)
  const displayName = profile
    ? profile.nickname || profile.name || profile.apiKeyName || '已登录用户'
    : '未登录'
  const subtitle = profile?.email || profile?.phone || ''

  return (
    <div className="account-menu">
      <div className="account-card">
        <span className="avatar">{displayName.slice(0, 1)}</span>
        <div className="account-meta">
          <span className="account-name">{displayName}</span>
          {subtitle ? <span className="dim small">{subtitle}</span> : null}
        </div>
        {profile && <span className="chip-ok">已登录</span>}
      </div>

      {profile ? (
        <>
          <button className="menu-row" onClick={() => setDevicesOpen(true)}>
            <span className="ico"><Icon name="shield" /></span>
            <span>设备管理</span>
          </button>
          <button className="menu-row" onClick={props.onOpenSettings}>
            <span className="ico"><Icon name="settings" /></span>
            <span>设置</span>
            <span className="menu-hint">⌘,</span>
          </button>
          <button className="menu-row" onClick={props.onLogout}>
            <span className="ico"><Icon name="logout" /></span>
            <span>退出登录</span>
          </button>
        </>
      ) : (
        <button className="menu-row primary-row" onClick={props.onLogin}>
          <span className="ico"><Icon name="login" /></span>
          <span>登录</span>
          <span className="menu-hint">账号密码</span>
        </button>
      )}
      {devicesOpen && <DeviceManagerDialog onClose={() => setDevicesOpen(false)} />}
    </div>
  )
}

function formatDeviceTime(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString()
}

/** Device list + security events; opened from the account menu. */
export function DeviceManagerDialog(props: { onClose: () => void }): React.JSX.Element {
  const [devices, setDevices] = useState<DeviceRecordView[]>([])
  const [events, setEvents] = useState<DeviceEventView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const [list, eventList] = await Promise.all([listDevices(), listDeviceEvents(50)])
      setDevices(list.items ?? [])
      setEvents(eventList.items ?? [])
      if ((eventList.items ?? []).some((event) => event.read === false)) {
        void markDeviceEventsRead().catch(() => undefined)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const revoke = async (device: DeviceRecordView): Promise<void> => {
    setBusyId(device.id)
    setError(null)
    try {
      await revokeDevice(device.id)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const unread = events.filter((event) => event.read === false).length

  return (
    <div className="overlay" style={{ zIndex: 60 }} onClick={props.onClose}>
      <div className="sheet wide" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <h3>设备管理</h3>
          <button className="ghost small" onClick={props.onClose} title="关闭"><Icon name="close" size={16} /></button>
        </div>

        {events.length > 0 && (
          <section className="settings-group device-events">
            <h5 className="group-title">
              安全通知{unread > 0 ? `（${unread} 条未读）` : ''}
            </h5>
            {events.slice(0, 8).map((event) => (
              <div className="settings-row" key={event.id}>
                <div className="settings-row-text">
                  <strong>{event.title}</strong>
                  {event.body ? <p className="dim small">{event.body}</p> : null}
                </div>
                <div className="settings-row-control dim small">{formatDeviceTime(event.createdAt)}</div>
              </div>
            ))}
          </section>
        )}

        {error && <div className="field-error">{error}</div>}
        {loading ? (
          <p className="dim small">正在加载设备列表…</p>
        ) : devices.length === 0 ? (
          <p className="dim small">暂无设备。</p>
        ) : (
          <section className="settings-group">
            <h5 className="group-title">已登录设备</h5>
            {devices.map((device) => {
              const revoked = device.status === 'revoked'
              return (
                <div className="settings-row" key={device.id}>
                  <div className="settings-row-text">
                    <strong>
                      {device.deviceName || device.model || device.platform || '未知设备'}
                      {device.current ? '（当前设备）' : ''}
                    </strong>
                    <p className="dim small">
                      {device.platform || '未知平台'} · {device.osVersion || '—'} · 最近活跃 {formatDeviceTime(device.lastSeenAt)}
                    </p>
                    <p className="dim small">
                      证明：{device.attestationStatus || device.attestationLevel || '未验证'} · 风险：
                      {device.riskLevel || 'normal'}
                      {device.riskFlags && device.riskFlags.length > 0 ? `（${device.riskFlags.join('、')}）` : ''}
                      {revoked ? ' · 已下线' : ''}
                    </p>
                  </div>
                  <div className="settings-row-control">
                    <button
                      className="outline small"
                      disabled={device.current === true || revoked || busyId === device.id}
                      onClick={() => void revoke(device)}
                    >
                      {busyId === device.id ? '下线中…' : revoked ? '已下线' : '下线'}
                    </button>
                  </div>
                </div>
              )
            })}
          </section>
        )}
      </div>
    </div>
  )
}

interface LoginDialogProps {
  onClose: () => void
  onLoggedIn: (modelCount: number) => void
}

type Page = 'login' | 'register' | 'reset'

/** 账号登录主界面；注册 / 忘记密码各自进入独立页面。 */
export function LoginDialog({ onClose, onLoggedIn }: LoginDialogProps): React.JSX.Element {
  const [page, setPage] = useState<Page>('login')

  const title = page === 'login' ? '登录 Ocean Harness' : page === 'register' ? '注册账号' : '找回密码'

  return (
    <div className="overlay" onClick={onClose}>
      <div className="sheet login-sheet" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <h3>
            {page !== 'login' && (
              <button className="ghost small login-back" onClick={() => setPage('login')} title="返回登录">
                <Icon name="chevron-left" size={16} />
              </button>
            )}
            {title}
          </h3>
          <button className="ghost small" onClick={onClose} title="关闭"><Icon name="close" size={16} /></button>
        </div>
        {page === 'login' && (
          <AccountLoginForm
            onClose={onClose}
            onLoggedIn={onLoggedIn}
            onGoRegister={() => setPage('register')}
            onGoReset={() => setPage('reset')}
          />
        )}
        {page === 'register' && <RegisterForm onClose={onClose} onLoggedIn={onLoggedIn} onBack={() => setPage('login')} />}
        {page === 'reset' && <ResetPasswordForm onBack={() => setPage('login')} />}
      </div>
    </div>
  )
}

function AccountLoginForm(props: {
  onClose: () => void
  onLoggedIn: (modelCount: number) => void
  onGoRegister: () => void
  onGoReset: () => void
}): React.JSX.Element {
  const [account, setAccount] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [enroll, setEnroll] = useState<{ enrollId: string; emailHint: string } | null>(null)
  const [code, setCode] = useState('')
  const [codeBusy, setCodeBusy] = useState(false)
  const [codeHint, setCodeHint] = useState('')

  const submit = async (): Promise<void> => {
    if (!account.trim() || !password) return
    setBusy(true)
    setError(null)
    try {
      const result = await accountLoginBackend(account.trim(), password)
      if (result.status === 'enroll_required') {
        setEnroll({ enrollId: result.enrollId, emailHint: result.emailHint || '' })
        setCode('')
        setCodeHint('')
        return
      }
      props.onLoggedIn(result.modelCount)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const requestCode = async (): Promise<void> => {
    if (!enroll) return
    setCodeBusy(true)
    setCodeHint('')
    setError(null)
    try {
      const result = await sendDeviceCode(enroll.enrollId)
      setCodeHint(`验证码已发送${enroll.emailHint ? `至 ${enroll.emailHint}` : ''}，${result.cooldownSeconds} 秒后可重发`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCodeBusy(false)
    }
  }

  const submitEnroll = async (): Promise<void> => {
    if (!enroll || !code.trim()) return
    setBusy(true)
    setError(null)
    try {
      const result = await completeDeviceEnroll(enroll.enrollId, code.trim())
      props.onLoggedIn(result.modelCount)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (enroll) {
    return (
      <>
        <p className="dim small">
          检测到新设备，需验证邮箱{enroll.emailHint ? `（${enroll.emailHint}）` : ''}后才能在此设备登录。
        </p>
        <label className="field">
          <span>邮箱验证码</span>
          <div className="code-row">
            <input
              type="text"
              placeholder="6 位验证码"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') void submitEnroll() }}
              autoFocus
            />
            <button className="outline small" disabled={codeBusy} onClick={() => void requestCode()}>
              {codeBusy ? '发送中…' : '获取验证码'}
            </button>
          </div>
        </label>
        {codeHint && <div className="dim small">{codeHint}</div>}
        {error && <div className="field-error">{error}</div>}
        <div className="sheet-actions">
          <button
            className="outline small"
            onClick={() => {
              setEnroll(null)
              setCode('')
              setError(null)
              setCodeHint('')
            }}
          >
            返回
          </button>
          <button
            className="primary small"
            disabled={busy || !code.trim()}
            onClick={() => void submitEnroll()}
          >
            {busy ? '验证中…' : '验证并登录'}
          </button>
        </div>
      </>
    )
  }

  return (
    <>
      <label className="field">
        <span>账号</span>
        <input
          type="text"
          placeholder="手机号或邮箱"
          value={account}
          onChange={(event) => setAccount(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') void submit() }}
          autoFocus
        />
      </label>
      <label className="field">
        <span>密码</span>
        <input
          type="password"
          placeholder="请输入密码"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') void submit() }}
        />
      </label>
      {error && <div className="field-error">{error}</div>}
      <div className="sheet-actions">
        <button className="outline small" onClick={props.onClose}>取消</button>
        <button className="primary small" disabled={busy || !account.trim() || !password} onClick={() => void submit()}>
          {busy ? '登录中…' : '登录'}
        </button>
      </div>
      <div className="login-links">
        <button className="link-button" onClick={props.onGoRegister}>注册账号</button>
        <button className="link-button" onClick={props.onGoReset}>忘记密码</button>
      </div>
    </>
  )
}

function RegisterForm(props: {
  onClose: () => void
  onLoggedIn: (modelCount: number) => void
  onBack: () => void
}): React.JSX.Element {
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [nickname, setNickname] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [codeBusy, setCodeBusy] = useState(false)
  const [codeHint, setCodeHint] = useState('')

  const sendCode = async (): Promise<void> => {
    if (!email.includes('@')) return
    setCodeBusy(true)
    setCodeHint('')
    setError(null)
    try {
      await sendAuthCode(email.trim(), 'register')
      setCodeHint('验证码已发送，请查收邮箱')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCodeBusy(false)
    }
  }

  const submit = async (): Promise<void> => {
    if (!email.trim() || !code.trim() || !password) return
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const result = await registerBackend({ email: email.trim(), code: code.trim(), password, nickname: nickname.trim() })
      props.onLoggedIn(result.modelCount)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const mismatch = confirmPassword.length > 0 && confirmPassword !== password

  return (
    <>
      <p className="dim small">使用邮箱注册，验证码将发送到该邮箱。</p>
      <label className="field">
        <span>邮箱</span>
        <input type="email" placeholder="name@example.com" value={email} onChange={(event) => setEmail(event.target.value)} autoFocus />
      </label>
      <label className="field">
        <span>邮箱验证码</span>
        <div className="code-row">
          <input type="text" placeholder="6 位验证码" value={code} onChange={(event) => setCode(event.target.value)} />
          <button className="outline small" disabled={codeBusy || !email.includes('@')} onClick={() => void sendCode()}>
            {codeBusy ? '发送中…' : '获取验证码'}
          </button>
        </div>
      </label>
      {codeHint && <div className="dim small">{codeHint}</div>}
      <label className="field">
        <span>密码（8-64 位，含字母和数字）</span>
        <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
      </label>
      <label className="field">
        <span>确认密码</span>
        <input type="password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} />
      </label>
      {mismatch && <div className="field-error">两次输入的密码不一致</div>}
      <label className="field">
        <span>昵称（选填）</span>
        <input type="text" value={nickname} onChange={(event) => setNickname(event.target.value)} />
      </label>
      {error && <div className="field-error">{error}</div>}
      <div className="sheet-actions">
        <button className="outline small" onClick={props.onBack}>返回登录</button>
        <button
          className="primary small"
          disabled={busy || !email.trim() || !code.trim() || !password || !confirmPassword || mismatch}
          onClick={() => void submit()}
        >
          {busy ? '注册中…' : '注册并登录'}
        </button>
      </div>
    </>
  )
}

export function ResetPasswordForm(props: {
  onBack: () => void
  backLabel?: string
  initialEmail?: string
  onSuccess?: () => void
}): React.JSX.Element {
  const [email, setEmail] = useState(props.initialEmail ?? '')
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const [codeBusy, setCodeBusy] = useState(false)
  const [codeHint, setCodeHint] = useState('')

  const sendCode = async (): Promise<void> => {
    if (!email.includes('@')) return
    setCodeBusy(true)
    setCodeHint('')
    setError(null)
    try {
      await sendAuthCode(email.trim(), 'reset_password')
      setCodeHint('如该邮箱已注册，验证码将发送到邮箱')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCodeBusy(false)
    }
  }

  const submit = async (): Promise<void> => {
    if (!email.trim() || !code.trim() || !password) return
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await resetAccountPassword(email.trim(), code.trim(), password)
      setDone(true)
      props.onSuccess?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    return (
      <>
        <p className="dim small">密码已重置，请使用新密码登录。</p>
        <div className="sheet-actions">
          <button className="primary small" onClick={props.onBack}>{props.backLabel ?? '返回登录'}</button>
        </div>
      </>
    )
  }

  const mismatch = confirmPassword.length > 0 && confirmPassword !== password

  return (
    <>
      <p className="dim small">通过注册邮箱验证码重置密码。</p>
      <label className="field">
        <span>注册邮箱</span>
        <input type="email" placeholder="name@example.com" value={email} onChange={(event) => setEmail(event.target.value)} autoFocus />
      </label>
      <label className="field">
        <span>邮箱验证码</span>
        <div className="code-row">
          <input type="text" placeholder="6 位验证码" value={code} onChange={(event) => setCode(event.target.value)} />
          <button className="outline small" disabled={codeBusy || !email.includes('@')} onClick={() => void sendCode()}>
            {codeBusy ? '发送中…' : '获取验证码'}
          </button>
        </div>
      </label>
      {codeHint && <div className="dim small">{codeHint}</div>}
      <label className="field">
        <span>新密码（8-64 位，含字母和数字）</span>
        <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
      </label>
      <label className="field">
        <span>确认新密码</span>
        <input type="password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} />
      </label>
      {mismatch && <div className="field-error">两次输入的密码不一致</div>}
      {error && <div className="field-error">{error}</div>}
      <div className="sheet-actions">
        <button className="outline small" onClick={props.onBack}>{props.backLabel ?? '返回登录'}</button>
        <button
          className="primary small"
          disabled={busy || !email.trim() || !code.trim() || !password || !confirmPassword || mismatch}
          onClick={() => void submit()}
        >
          {busy ? '提交中…' : '重置密码'}
        </button>
      </div>
    </>
  )
}
