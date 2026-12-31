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

interface ComputerStatus {
  available: boolean
  reason?: string
  platform?: string
  accessibility?: boolean
  screenRecording?: boolean
  launchApplication?: { name?: string; path?: string }
}

interface FullDiskAccessStatus {
  supported: boolean
  granted: boolean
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
  const [computer, setComputer] = useState<ComputerStatus | null>(null)
  const [fda, setFda] = useState<FullDiskAccessStatus | null>(null)
  const [granting, setGranting] = useState<string | null>(null)

  useEffect(() => {
    void invoke<StorageInfo>(CMD.storageInfo).then(setStorage).catch(() => setStorage(null))
  }, [])

  useEffect(() => {
    let alive = true
    const load = (): void => {
      void invoke<ComputerStatus>(CMD.computerStatus)
        .then((next) => { if (alive) setComputer(next) })
        .catch(() => { if (alive) setComputer(null) })
    }
    load()
    const timer = setInterval(load, 5000)
    return () => { alive = false; clearInterval(timer) }
  }, [])

  useEffect(() => {
    let alive = true
    const load = (): void => {
      void invoke<FullDiskAccessStatus>(CMD.fullDiskAccessStatus)
        .then((next) => { if (alive) setFda(next) })
        .catch(() => { if (alive) setFda(null) })
    }
    load()
    const timer = setInterval(load, 3000)
    return () => { alive = false; clearInterval(timer) }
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

      {fda?.supported ? (
        <section className="settings-group">
          <h5 className="group-title">系统权限</h5>
          <div className="settings-row">
            <div className="settings-row-text">
              <strong>完全磁盘访问权限</strong>
              <p className="dim small">
                {fda.granted
                  ? '已授权。任务可读取其他 App 的数据，不会再反复弹出「访问其他 App 的数据」授权框。'
                  : '未授权。授予后任务读取其他 App 数据时不再反复弹窗；点击「去授权」会打开系统设置的完全磁盘访问权限页，把 Ocean Harness 加入列表并打开开关。'}
              </p>
            </div>
            <div className="settings-row-control">
              <span className={`dot ${fda.granted ? 'ok' : ''}`} />
              <button
                className="outline small"
                disabled={granting !== null}
                onClick={() => {
                  setGranting('fda')
                  void invoke(CMD.fullDiskAccessOpen)
                    .catch(() => undefined)
                    .finally(() => setGranting(null))
                }}
              >
                {granting === 'fda' ? '已打开设置…' : '去授权'}
              </button>
            </div>
          </div>
        </section>
      ) : null}

      <section className="settings-group">
        <h5 className="group-title">电脑控制</h5>
        <Row
          title="启用电脑控制"
          hint="开启后，任务可用 mcp__computer__ 工具模拟鼠标键盘操控整台电脑（点击、拖拽、输入等）；操作时屏幕上会显示深蓝偏灰的光标与拖拽轨迹。仅 macOS 可用。"
        >
          <button
            className={`switch ${general.computerControl ? 'on' : ''}`}
            disabled={computer?.available === false}
            onClick={() => void onChange({ computerControl: !general.computerControl })}
            aria-pressed={general.computerControl}
          >
            <span />
          </button>
        </Row>
        {computer === null ? (
          <p className="dim small">正在检查电脑控制组件…</p>
        ) : !computer.available ? (
          <p className="dim small">{computer.reason ?? '当前环境不支持电脑控制。'}</p>
        ) : (
          <>
            <p className="dim small">
              需要为 <strong>{computer.launchApplication?.name ?? 'DSH Computer Use'}</strong> 授予系统权限（辅助功能用于读控件与输入，屏幕录制用于截图）。点击「去授权」会打开系统设置并显示拖拽引导。
            </p>
            <div className="settings-row">
              <div className="settings-row-text">
                <strong>辅助功能</strong>
                <p className="dim small">{computer.accessibility ? '已授权' : '未授权'}</p>
              </div>
              <div className="settings-row-control">
                <span className={`dot ${computer.accessibility ? 'ok' : ''}`} />
                <button
                  className="outline small"
                  disabled={granting !== null}
                  onClick={() => {
                    setGranting('accessibility')
                    void invoke(CMD.computerPermission, 'accessibility')
                      .then((next) => setComputer(next as ComputerStatus))
                      .catch(() => undefined)
                      .finally(() => setGranting(null))
                  }}
                >
                  {granting === 'accessibility' ? '已打开设置…' : '去授权'}
                </button>
              </div>
            </div>
            <div className="settings-row">
              <div className="settings-row-text">
                <strong>屏幕录制</strong>
                <p className="dim small">{computer.screenRecording ? '已授权' : '未授权'}</p>
              </div>
              <div className="settings-row-control">
                <span className={`dot ${computer.screenRecording ? 'ok' : ''}`} />
                <button
                  className="outline small"
                  disabled={granting !== null}
                  onClick={() => {
                    setGranting('screenRecording')
                    void invoke(CMD.computerPermission, 'screenRecording')
                      .then((next) => setComputer(next as ComputerStatus))
                      .catch(() => undefined)
                      .finally(() => setGranting(null))
                  }}
                >
                  {granting === 'screenRecording' ? '已打开设置…' : '去授权'}
                </button>
              </div>
            </div>
          </>
        )}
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
