import { useState } from 'react'
import type { AuthProfile } from '../shared/types.ts'
import { cancelAccount, changeAccountPassword, logoutBackend, sendCancelCode } from './store.ts'
import { ResetPasswordForm } from './AccountMenu.tsx'
import { Icon } from './Icons.tsx'

interface Props {
  auth: AuthProfile | null
}

/** 账号与安全：账号信息展示、修改密码按钮（弹窗内完成修改或邮箱找回）、绑定手机号占位。 */
export function AccountSettingsPanel({ auth }: Props): React.JSX.Element {
  const [dialogOpen, setDialogOpen] = useState(false)
  const [cancelOpen, setCancelOpen] = useState(false)

  if (!auth) {
    return (
      <div className="settings-panel">
        <section className="settings-group">
          <p className="dim small">尚未登录。</p>
        </section>
      </div>
    )
  }

  const isAccount = auth.mode === 'device' || auth.mode === 'account'
  const displayName = auth.nickname || auth.name || '未设置'

  return (
    <div className="settings-panel">
      <section className="settings-group">
        <h5 className="group-title">账号信息</h5>
        <div className="settings-row">
          <div className="settings-row-text"><strong>昵称</strong></div>
          <div className="settings-row-control dim small">{displayName}</div>
        </div>
        <div className="settings-row">
          <div className="settings-row-text"><strong>邮箱</strong></div>
          <div className="settings-row-control dim small">{auth.email || '未绑定'}</div>
        </div>
        <div className="settings-row">
          <div className="settings-row-text"><strong>手机号</strong></div>
          <div className="settings-row-control dim small">{auth.phone || '未绑定'}</div>
        </div>
        <div className="settings-row">
          <div className="settings-row-text"><strong>用户 ID</strong></div>
          <div className="settings-row-control dim small">{auth.userId}</div>
        </div>
        {auth.deviceId ? (
          <div className="settings-row">
            <div className="settings-row-text"><strong>当前设备 ID</strong></div>
            <div className="settings-row-control dim small">{auth.deviceId}</div>
          </div>
        ) : null}

        <div className="settings-row">
          <div className="settings-row-text">
            <strong>密码</strong>
            {isAccount
              ? <p className="dim small">修改成功后将退出当前登录，需要使用新密码重新登录。</p>
              : <p className="dim small">请先使用账号密码登录。</p>}
          </div>
          <div className="settings-row-control">
            <button className="outline small" disabled={!isAccount} onClick={() => setDialogOpen(true)}>
              修改密码
            </button>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-text">
            <strong>注销账号</strong>
            <p className="dim small">注销后当前账号数据将被永久删除!!</p>
          </div>
          <div className="settings-row-control">
            <button className="outline small danger" disabled={!isAccount} onClick={() => setCancelOpen(true)}>
              注销账号
            </button>
          </div>
        </div>

        <div className="settings-row muted">
          <div className="settings-row-text">
            <strong>绑定手机号</strong>
            <p className="dim small">敬请期待</p>
          </div>
          <div className="settings-row-control">
            <button className="outline small" disabled>敬请期待</button>
          </div>
        </div>
      </section>

      {dialogOpen && isAccount && (
        <ChangePasswordDialog
          email={auth.email ?? ''}
          onClose={() => setDialogOpen(false)}
        />
      )}
      {cancelOpen && isAccount && (
        <CancelAccountDialog
          email={auth.email ?? ''}
          onClose={() => setCancelOpen(false)}
        />
      )}
    </div>
  )
}

function CancelAccountDialog(props: { email: string; onClose: () => void }): React.JSX.Element {
  const [stage, setStage] = useState<'confirm' | 'code' | 'done'>('confirm')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [codeBusy, setCodeBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [codeHint, setCodeHint] = useState('')

  const sendCode = async (): Promise<void> => {
    setCodeBusy(true)
    setError(null)
    try {
      await sendCancelCode()
      setCodeHint(`验证码已发送至 ${props.email}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCodeBusy(false)
    }
  }

  const submit = async (): Promise<void> => {
    if (!code.trim()) return
    setBusy(true)
    setError(null)
    try {
      await cancelAccount(code.trim())
      setStage('done')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="overlay" onClick={props.onClose}>
      <div className="sheet narrow" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <h3>注销账号</h3>
          <button className="ghost small" onClick={props.onClose} title="关闭"><Icon name="close" size={16} /></button>
        </div>

        {stage === 'confirm' && (
          <>
            <p className="dim small">注销后当前账号数据将被永久删除!!</p>
            {error && <div className="field-error">{error}</div>}
            <div className="sheet-actions">
              <button className="outline small" onClick={props.onClose}>取消</button>
              <button className="danger small" onClick={() => setStage('code')}>我已知晓，继续注销</button>
            </div>
          </>
        )}

        {stage === 'code' && (
          <>
            <p className="dim small">请输入发送至 {props.email || '当前账号邮箱'} 的验证码以确认注销。</p>
            <label className="field">
              <span>邮箱验证码</span>
              <div className="code-row">
                <input
                  type="text"
                  placeholder="6 位验证码"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  autoFocus
                />
                <button className="outline small" disabled={codeBusy || !props.email} onClick={() => void sendCode()}>
                  {codeBusy ? '发送中…' : '获取验证码'}
                </button>
              </div>
            </label>
            {codeHint && <div className="dim small">{codeHint}</div>}
            {error && <div className="field-error">{error}</div>}
            <div className="sheet-actions">
              <button className="outline small" onClick={() => setStage('confirm')}>返回</button>
              <button className="danger small" disabled={busy || !code.trim()} onClick={() => void submit()}>
                {busy ? '注销中…' : '确认注销'}
              </button>
            </div>
          </>
        )}

        {stage === 'done' && (
          <>
            <p>账号已注销，请重新登录。</p>
            <div className="sheet-actions">
              <span className="grow" />
              <button className="primary small" onClick={props.onClose}>知道了</button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function ChangePasswordDialog(props: { email: string; onClose: () => void }): React.JSX.Element {
  const [view, setView] = useState<'change' | 'reset'>('change')

  return (
    <div className="overlay" onClick={props.onClose}>
      <div className="sheet narrow" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <h3>
            {view === 'reset' && (
              <button className="ghost small login-back" onClick={() => setView('change')} title="返回修改密码">
                <Icon name="chevron-left" size={16} />
              </button>
            )}
            {view === 'change' ? '修改密码' : '忘记密码'}
          </h3>
          <button className="ghost small" onClick={props.onClose} title="关闭"><Icon name="close" size={16} /></button>
        </div>

        {view === 'change' ? (
          <ChangePasswordForm onForgot={() => setView('reset')} onClose={props.onClose} />
        ) : (
          <ResetPasswordForm
            initialEmail={props.email}
            backLabel="返回修改密码"
            onBack={() => setView('change')}
            onSuccess={() => {
              // Backend reset revoked every token for this account; drop local state too.
              void logoutBackend().finally(props.onClose)
            }}
          />
        )}
      </div>
    </div>
  )
}

function ChangePasswordForm(props: { onForgot: () => void; onClose: () => void }): React.JSX.Element {
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const mismatch = confirmPassword.length > 0 && confirmPassword !== newPassword

  const submit = async (): Promise<void> => {
    if (!oldPassword || !newPassword || !confirmPassword) return
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await changeAccountPassword(oldPassword, newPassword)
      props.onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <label className="field">
        <span>当前密码</span>
        <input
          type="password"
          value={oldPassword}
          onChange={(event) => setOldPassword(event.target.value)}
          autoFocus
        />
      </label>
      <label className="field">
        <span>新密码（8-64 位，含字母和数字）</span>
        <input
          type="password"
          value={newPassword}
          onChange={(event) => setNewPassword(event.target.value)}
        />
      </label>
      <label className="field">
        <span>确认新密码</span>
        <input
          type="password"
          value={confirmPassword}
          onChange={(event) => setConfirmPassword(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') void submit() }}
        />
      </label>
      {mismatch && <div className="field-error">两次输入的新密码不一致</div>}
      {error && <div className="field-error">{error}</div>}
      <div className="sheet-actions">
        <button className="link-button" onClick={props.onForgot}>忘记密码</button>
        <span className="grow" />
        <button className="outline small" onClick={props.onClose}>取消</button>
        <button
          className="primary small"
          disabled={busy || !oldPassword || !newPassword || !confirmPassword || mismatch}
          onClick={() => void submit()}
        >
          {busy ? '提交中…' : '修改密码'}
        </button>
      </div>
      <p className="dim small">修改成功后将退出当前登录，需要使用新密码重新登录。</p>
    </>
  )
}
