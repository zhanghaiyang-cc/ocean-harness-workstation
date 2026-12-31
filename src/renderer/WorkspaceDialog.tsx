import { useState } from 'react'
import { foldersOf, type Workspace } from '../shared/types.ts'
import { WORKSPACE_COLORS, WORKSPACE_ICONS, WorkspaceIcon } from './workspaceStyle.tsx'
import { invoke, CMD } from './store.ts'
import { Icon } from './Icons.tsx'

interface Props {
  /** Existing workspace to edit; omit to create a new one. */
  initial?: Workspace
  onClose: () => void
  onSubmit: (input: { name: string; paths: string[]; icon: string; color: string }) => Promise<void>
}

/**
 * Create/edit workspace dialog: one or more source folders, a name, an icon and
 * a color. The first folder is the session cwd ("主要"); the rest are granted to
 * the session as additional writable roots at task start.
 */
export function WorkspaceDialog({ initial, onClose, onSubmit }: Props): React.JSX.Element {
  const editing = initial !== undefined
  const [paths, setPaths] = useState<string[]>(initial ? foldersOf(initial) : [])
  const [name, setName] = useState(initial?.name ?? '')
  const [icon, setIcon] = useState(initial?.icon ?? 'folder')
  const [color, setColor] = useState(initial?.color ?? WORKSPACE_COLORS[0])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const addFolder = async (): Promise<void> => {
    const picked = await invoke<unknown>(CMD.pickDirectories)
    const folders = Array.isArray(picked)
      ? picked.filter((path): path is string => typeof path === 'string' && path.length > 0)
      : []
    if (folders.length === 0) return
    const known = new Set(paths)
    const fresh: string[] = []
    const dupes: string[] = []
    for (const folder of folders) {
      if (known.has(folder)) {
        dupes.push(folder)
        continue
      }
      known.add(folder)
      fresh.push(folder)
    }
    if (fresh.length === 0) {
      setError('该文件夹已添加')
      return
    }
    setError(dupes.length > 0 ? `已跳过已添加的文件夹：${dupes.map(baseName).join('、')}` : null)
    setPaths((list) => [...list, ...fresh])
    if (!name.trim()) setName(baseName(fresh[0]))
  }

  const removeFolder = (index: number): void => {
    setPaths((list) => list.filter((_, i) => i !== index))
  }

  /** The first folder is the session cwd, so promoting means moving it to the front. */
  const makePrimary = (index: number): void => {
    setPaths((list) => {
      if (index <= 0 || index >= list.length) return list
      const next = [...list]
      const [picked] = next.splice(index, 1)
      return [picked, ...next]
    })
  }

  const submit = async (): Promise<void> => {
    if (paths.length === 0 || !name.trim()) return
    setBusy(true)
    setError(null)
    try {
      await onSubmit({ name: name.trim(), paths, icon, color })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="overlay" onClick={onClose}>
      <div className="sheet wide" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <h3>{editing ? '编辑工作区' : '新建工作区'}</h3>
          <button className="ghost small" onClick={onClose} title="关闭">
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="field">
          <div className="row-between">
            <span>源文件夹</span>
            <button className="link-btn" onClick={() => void addFolder()}>
              <Icon name="plus" size={14} /> 添加
            </button>
          </div>
          {paths.length === 0 ? (
            <button className="folder-drop" onClick={() => void addFolder()}>
              <span className="mono small"><Icon name="plus" size={14} /> 点击添加可读写文件夹（可多选）</span>
            </button>
          ) : (
            <div className="source-list">
              {paths.map((path, index) => (
                <div key={path} className="source-row">
                  <span className="source-glyph"><Icon name="folder" size={15} /></span>
                  <span className="task-title" title={path}>
                    {baseName(path)}
                  </span>
                  {index === 0 && <span className="primary-badge">主要</span>}
                  <span className="source-actions">
                    {index > 0 && (
                      <button className="link-btn source-primary" onClick={() => makePrimary(index)}>
                        设为主要
                      </button>
                    )}
                    {paths.length > 1 && (
                      <button
                        className="ghost small source-remove"
                        title="移除"
                        onClick={() => removeFolder(index)}
                      >
                        <Icon name="close" size={14} />
                      </button>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <label className="field">
          <span>工作区名称</span>
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder="输入名称…" />
        </label>

        <div className="field">
          <span>工作区图标</span>
          <div className="icon-grid">
            {WORKSPACE_ICONS.map((item) => (
              <button
                key={item.key}
                className={`icon-cell ${icon === item.key ? 'active' : ''}`}
                title={item.label}
                onClick={() => setIcon(item.key)}
              >
                <WorkspaceIcon icon={item.key} color={color} open={false} size={22} />
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <span>工作区颜色</span>
          <div className="color-grid">
            {WORKSPACE_COLORS.map((value) => (
              <button
                key={value}
                className={`color-cell ${color === value ? 'active' : ''}`}
                style={{ background: value }}
                onClick={() => setColor(value)}
                title={value}
              />
            ))}
          </div>
        </div>

        {error && <div className="field-error">{error}</div>}

        <div className="sheet-actions">
          <span className="grow" />
          <button className="outline" onClick={onClose}>
            取消
          </button>
          <button
            className="primary"
            disabled={paths.length === 0 || !name.trim() || busy}
            onClick={() => void submit()}
          >
            {busy ? '保存中…' : editing ? '保存' : '创建'}
          </button>
        </div>
      </div>
    </div>
  )
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}