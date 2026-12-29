import { useEffect, useState } from 'react'
import type { GeneralSettings as General } from '../shared/types.ts'
import { FONT_STEP_LABELS } from './fontScale.ts'
import { SelectMenu, type SelectOption } from './SelectMenu.tsx'
import { invoke, CMD } from './store.ts'

interface Props {
  general: General
  onChange: (patch: Partial<General>) => Promise<void>
}

interface StorageInfo {
  cacheDir: string
  usedBytes: number
  totalBytes: number
  freeBytes: number
}

const LANGUAGE_OPTIONS: ReadonlyArray<SelectOption<string>> = [{ value: 'zh-CN', label: '简体中文' }]

const LINK_OPEN_OPTIONS: ReadonlyArray<SelectOption<General['linkOpen']>> = [
  { value: 'embedded', label: '内置打开' },
  { value: 'external', label: '外置打开' },
]

/**
 * General settings (images 1 & 2): language, chat font size, link target, and
 * storage. Update toggles are shown but marked as not implemented.
 */
export function GeneralSettingsPanel({ general, onChange }: Props): React.JSX.Element {
  const [storage, setStorage] = useState<StorageInfo | null>(null)
  const [defaultWorkspace, setDefaultWorkspace] = useState<string | null>(null)

  useEffect(() => {
    void invoke<StorageInfo>(CMD.storageInfo).then(setStorage).catch(() => setStorage(null))
  }, [])

  useEffect(() => {
    void invoke<{ root: string }>(CMD.defaultWorkspace)
      .then((info) => setDefaultWorkspace(info.root))
      .catch(() => setDefaultWorkspace(null))
  }, [general.workspaceRoot])

  const usedPct =
    storage && storage.totalBytes > 0
      ? Math.min(100, (storage.usedBytes / storage.totalBytes) * 100)
      : 0

  return (
    <div className="settings-panel">
      <section className="settings-group">
        <Row title="语言" hint="当前仅提供简体中文。">
          <SelectMenu
            value={general.language}
            options={LANGUAGE_OPTIONS}
            onChange={(language) => void onChange({ language })}
            title="语言"
          />
        </Row>

        <Row title="字体大小" hint="仅调整对话区域的字号。">
          <div className="font-slider">
            <input
              type="range"
              min={1}
              max={6}
              step={1}
              value={general.fontScale}
              onChange={(event) => void onChange({ fontScale: Number(event.target.value) })}
            />
            <span className="font-slider-label">{FONT_STEP_LABELS[general.fontScale - 1]}</span>
          </div>
        </Row>

        <Row title="链接打开方式" hint="设置在对话中点击链接时的默认打开策略。">
          <SelectMenu
            value={general.linkOpen}
            options={LINK_OPEN_OPTIONS}
            onChange={(linkOpen) => void onChange({ linkOpen })}
            title="链接打开方式"
          />
        </Row>
      </section>

      <section className="settings-group">
        <h5 className="group-title">存储</h5>
        <div className="storage-card">
          <div className="row-between">
            <div>
              <strong>系统缓存目录</strong>
              <p className="dim small">{storage?.cacheDir ?? '加载中…'} · 存放对话记录、运行缓存与临时文件。</p>
            </div>
            <button
              className="outline small"
              onClick={() => storage && void invoke(CMD.revealPath, storage.cacheDir)}
            >
              打开目录
            </button>
          </div>
          <div className="storage-bar">
            <span style={{ width: `${usedPct}%` }} />
          </div>
          <div className="row-between dim small">
            <span>已用 {formatBytes(storage?.usedBytes ?? 0)} / 共 {formatBytes(storage?.totalBytes ?? 0)}</span>
            <span>可用 {formatBytes(storage?.freeBytes ?? 0)}</span>
          </div>
        </div>

        <div className="storage-card">
          <strong>默认工作空间存储路径</strong>
          <p className="dim small">
            不设置时自动使用固定目录{' '}
            <code>{defaultWorkspace ?? '~/OceanHarness'}</code>
            。文档、资料、生成的图片和视频都存到这里，不再散落到桌面或用户主目录；修改后新建任务生效，不影响已有数据。
          </p>
          <div className="provider-grid">
            <input
              value={general.workspaceRoot ?? ''}
              placeholder={defaultWorkspace ?? '~/OceanHarness（默认）'}
              onChange={(event) => void onChange({ workspaceRoot: event.target.value })}
            />
            <button
              className="outline small"
              onClick={async () => {
                const picked = await invoke<string | null>(CMD.pickDirectory)
                if (picked) await onChange({ workspaceRoot: picked })
              }}
            >
              更改
            </button>
            <button
              className="outline small"
              onClick={() => {
                if (defaultWorkspace) void invoke(CMD.revealPath, defaultWorkspace)
              }}
              disabled={!defaultWorkspace}
            >
              打开目录
            </button>
          </div>
        </div>

        <div className="storage-card">
          <strong>Trace 导出目录</strong>
          <p className="dim small">导出会话 trace 时写入该目录，每次生成一个子文件夹；未配置时导出会提示先设置。</p>
          <div className="provider-grid">
            <input
              value={general.exportTraceDir ?? ''}
              placeholder="选择或输入目录…"
              onChange={(event) => void onChange({ exportTraceDir: event.target.value })}
            />
            <button
              className="outline small"
              onClick={async () => {
                const picked = await invoke<string | null>(CMD.pickDirectory)
                if (picked) await onChange({ exportTraceDir: picked })
              }}
            >
              更改
            </button>
          </div>
        </div>

        <div className="storage-card">
          <strong>额外可写目录</strong>
          <p className="dim small">
            所有任务都可以直接写入这些目录（工作区之外），适合存放简报、导出等固定产出。加入后常规写文件不再逐次弹审批；只能授权已存在的真实目录，符号链接会被忽略。
          </p>
          <div className="extra-dirs">
            {(general.extraWritableDirs ?? []).length === 0 && <p className="dim small">尚未添加。</p>}
            {(general.extraWritableDirs ?? []).map((dir, index) => (
              <div className="row-between extra-dir-row" key={`${dir}-${index}`}>
                <code className="extra-dir-path">{dir}</code>
                <button
                  className="link-btn"
                  onClick={() => {
                    const next = (general.extraWritableDirs ?? []).filter((_, i) => i !== index)
                    void onChange({ extraWritableDirs: next })
                  }}
                >
                  移除
                </button>
              </div>
            ))}
          </div>
          <button
            className="outline small"
            onClick={async () => {
              const picked = await invoke<string | null>(CMD.pickDirectory)
              if (!picked) return
              const current = general.extraWritableDirs ?? []
              if (current.includes(picked)) return
              await onChange({ extraWritableDirs: [...current, picked] })
            }}
          >
            添加目录
          </button>
        </div>
      </section>

      <section className="settings-group">
        <h5 className="group-title">更新（暂未实现）</h5>
        <Row title="技能自动更新" hint="开启后将自动更新已安装的技能。" muted>
          <button className="switch on" disabled>
            <span />
          </button>
        </Row>
        <Row title="套件自动更新" hint="开启后将自动更新已安装的套件。" muted>
          <button className="switch on" disabled>
            <span />
          </button>
        </Row>
      </section>
    </div>
  )
}

function Row(props: {
  title: string
  hint?: string
  muted?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className={`settings-row ${props.muted ? 'muted' : ''}`}>
      <div className="settings-row-text">
        <strong>{props.title}</strong>
        {props.hint && <p className="dim small">{props.hint}</p>}
      </div>
      <div className="settings-row-control">{props.children}</div>
    </div>
  )
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / 1024 ** index
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`
}
