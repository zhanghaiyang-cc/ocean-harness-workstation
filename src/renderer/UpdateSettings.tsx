import { useCallback, useEffect, useState } from 'react'
import { invoke, useAppState, CMD, type UpdateStatus } from './store.ts'
import { Icon } from './Icons.tsx'

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`
}

/**
 * 检查更新：当前版本、最新版本号与更新内容、下载并安装。
 *
 * All stage/progress state lives in the main-process UpdateService and is
 * mirrored into the global store via `evt:updateProgress`, so switching to
 * another settings section and back never resets a finished download.
 */
export function UpdatePanel(): React.JSX.Element {
  const status = useAppState().update
  const [error, setError] = useState('')

  const refresh = useCallback(async () => {
    try {
      const current = await invoke<UpdateStatus>(CMD.updateStatus)
      if (current.stage === 'idle') {
        await invoke(CMD.updateCheck)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const check = async (): Promise<void> => {
    setError('')
    try {
      await invoke(CMD.updateCheck)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const download = async (): Promise<void> => {
    setError('')
    try {
      await invoke(CMD.updateDownload)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const install = async (): Promise<void> => {
    setError('')
    try {
      await invoke(CMD.updateInstall)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const pause = async (): Promise<void> => {
    setError('')
    try {
      await invoke(CMD.updatePauseDownload)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const resume = async (): Promise<void> => {
    setError('')
    try {
      await invoke(CMD.updateResumeDownload)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const cancel = async (): Promise<void> => {
    setError('')
    try {
      await invoke(CMD.updateCancelDownload)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const stage = status?.stage ?? 'idle'
  const latest = status?.latest ?? null
  const hasUpdate = Boolean(status?.hasUpdate && latest)
  const busy = stage === 'checking' || stage === 'downloading' || stage === 'paused' || stage === 'installing'
  const progress = status?.progress ?? null
  const mode = status?.mode ?? 'full'
  const hot = mode === 'hot' ? latest?.hotUpdate ?? null : null
  const pkgSize = hot ? hot.sizeBytes : latest?.sizeBytes ?? 0
  const total = progress?.total ?? pkgSize
  const percent = total > 0 && progress ? Math.min(100, Math.round((progress.loaded / total) * 100)) : 0
  const shownError = error || status?.error || ''

  return (
    <div className="settings-panel">
      <section className="settings-group">
        <h5 className="group-title">当前版本</h5>
        <div className="storage-card">
          <div className="row-between">
            <div>
              <strong>Ocean Harness</strong>
              <p className="dim small">版本 {status?.currentVersion || '加载中…'}</p>
            </div>
            <button className="outline small" disabled={busy} onClick={() => void check()}>
              <Icon name="refresh" size={13} /> 重新检查
            </button>
          </div>
        </div>
      </section>

      {status && !status.supported ? (
        <section className="settings-group">
          <p className="dim small">{status.reason}</p>
        </section>
      ) : null}

      {hasUpdate && latest ? (
        <section className="settings-group">
          <h5 className="group-title">发现新版本 {latest.versionName}</h5>
          <div className="storage-card">
            <p className="small" style={{ whiteSpace: 'pre-wrap' }}>
              {latest.releaseNotes || '本次更新没有说明'}
            </p>
            <p className="dim small">
              {hot
                ? `增量更新包 ${formatBytes(pkgSize)}（仅更新应用代码，无需下载完整安装包）`
                : `安装包 ${formatBytes(pkgSize)}`}
            </p>

            {stage === 'downloading' || stage === 'paused' ? (
              <>
                <div className="storage-bar">
                  <span style={{ width: `${percent}%` }} />
                </div>
                <p className="dim small">
                  {stage === 'paused' ? '已暂停 · ' : ''}
                  {progress
                    ? `${formatBytes(progress.loaded)} / ${formatBytes(total)}（${percent}%）`
                    : stage === 'paused' ? '已暂停下载' : '正在下载…'}
                </p>
              </>
            ) : null}

            {stage === 'installing' ? (
              <p className="dim small">{status?.message || '正在安装更新…'}</p>
            ) : null}

            {stage === 'downloaded' || stage === 'installing' ? (
              <>
                <button className="primary small" disabled={stage === 'installing'} onClick={() => void install()}>
                  <Icon name="download" size={13} /> {stage === 'installing' ? '安装中…' : '安装并重启'}
                </button>
                {hot ? (
                  <p className="dim small">重启后自动应用增量更新。</p>
                ) : (
                  <p className="dim small">
                    安装包未签名：若系统拦截启动，请到「系统设置 → 隐私与安全性」点「仍要打开」。
                  </p>
                )}
              </>
            ) : stage === 'downloading' || stage === 'paused' ? (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {stage === 'downloading' ? (
                  <button className="outline small" onClick={() => void pause()}>
                    暂停下载
                  </button>
                ) : (
                  <button className="primary small" onClick={() => void resume()}>
                    继续下载
                  </button>
                )}
                <button className="outline small" onClick={() => void cancel()}>
                  取消下载
                </button>
              </div>
            ) : (
              <button
                className="primary small"
                disabled={busy}
                onClick={() => void download()}
              >
                <Icon name="download" size={13} /> 下载并安装
              </button>
            )}
          </div>
        </section>
      ) : null}

      {stage === 'manual' && status?.message ? (
        <section className="settings-group">
          <p className="small">{status.message}</p>
        </section>
      ) : null}

      {status && status.supported && !hasUpdate && stage === 'ready' ? (
        <section className="settings-group">
          <p className="dim small">已是最新版本。</p>
        </section>
      ) : null}

      {shownError ? (
        <section className="settings-group">
          <p className="small" style={{ color: 'var(--danger, #d33)' }}>{shownError}</p>
          <button className="outline small" onClick={() => void check()}>重试</button>
        </section>
      ) : null}
    </div>
  )
}
