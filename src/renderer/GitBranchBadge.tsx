import { useEffect, useState } from 'react'
import { invoke, CMD } from './store.ts'
import { Icon } from './Icons.tsx'

interface GitStatus {
  ok: boolean
  repo: boolean
  branch: string | null
  ahead: number
  behind: number
  noUpstream: boolean
  changed: number
  untracked: number
  additions: number
  deletions: number
  error?: string
}

interface GitBranch {
  name: string
  current: boolean
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

/**
 * Branch indicator for the composer's lower-left. Shows the workspace's primary
 * project branch; clicking opens a panel to inspect or switch any of the
 * workspace's other projects. Renders nothing when the primary folder is not a
 * git repository, so non-repo conversations keep the footer clean.
 */
export function GitBranchBadge({ folders }: { folders: string[] }): React.JSX.Element | null {
  const primary = folders[0] ?? null
  const foldersKey = folders.join('\n')
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!primary) {
      setStatus(null)
      return
    }
    let cancelled = false
    void invoke<GitStatus>(CMD.gitStatus, primary)
      .then((next) => {
        if (!cancelled) setStatus(next)
      })
      .catch(() => {
        if (!cancelled) setStatus(null)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primary, foldersKey])

  if (!primary || !status?.repo) return null
  const branch = status.branch ?? '游离 HEAD'

  return (
    <div className="git-badge-wrap">
      <button
        className="git-badge"
        title={`${primary}\n点击查看或切换分支`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="git-badge-ico"><Icon name="branch" size={14} /></span>
        <span className="git-badge-name">{branch}</span>
      </button>
      {open && (
        <GitBranchPanel
          folders={folders}
          onClose={() => setOpen(false)}
          onChanged={() => {
            void invoke<GitStatus>(CMD.gitStatus, primary).then(setStatus).catch(() => undefined)
          }}
        />
      )}
    </div>
  )
}

/** Project tabs + branch list for one workspace; mirrors the Git tab's picker. */
function GitBranchPanel(props: {
  folders: string[]
  onClose: () => void
  onChanged: () => void
}): React.JSX.Element {
  const [active, setActive] = useState(props.folders[0] ?? '')
  const [branches, setBranches] = useState<GitBranch[] | null>(null)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = (): void => {
    if (!active) return
    setBranches(null)
    setError(null)
    void invoke<{ ok: boolean; branches: GitBranch[]; error?: string }>(CMD.gitBranches, active)
      .then((result) => {
        setBranches(result.ok ? result.branches : [])
        if (!result.ok) setError(result.error ?? '读取分支失败')
      })
      .catch((err: unknown) => {
        setBranches([])
        setError(err instanceof Error ? err.message : String(err))
      })
  }

  useEffect(load, [active])

  const pick = async (name: string): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const result = await invoke<{ ok: boolean; error?: string }>(CMD.gitCheckout, active, name)
      if (!result.ok) {
        setError(result.error ?? '切换分支失败')
        return
      }
      load()
      props.onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const create = async (): Promise<void> => {
    const name = draft.trim()
    if (!name) return
    setBusy(true)
    setError(null)
    try {
      const result = await invoke<{ ok: boolean; error?: string }>(CMD.gitCreateBranch, active, name)
      if (!result.ok) {
        setError(result.error ?? '新建分支失败')
        return
      }
      setCreating(false)
      setDraft('')
      load()
      props.onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const filtered = (branches ?? []).filter((entry) =>
    entry.name.toLowerCase().includes(query.trim().toLowerCase()),
  )

  return (
    <>
      <div className="account-backdrop" onClick={props.onClose} />
      <div className="git-ctx-panel">
        <div className="git-ctx-tabs">
          {props.folders.map((folder, index) => (
            <button
              key={folder}
              className={`git-ctx-tab ${folder === active ? 'active' : ''}`}
              title={folder}
              onClick={() => setActive(folder)}
            >
              {baseName(folder)}
              {index === 0 && <span className="git-ctx-primary">主要</span>}
            </button>
          ))}
        </div>
        <div className="git-branch-search">
          <span><Icon name="search" size={15} /></span>
          <input
            autoFocus
            value={query}
            placeholder="搜索分支"
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="git-branch-label">本地分支</div>
        <div className="git-branch-list">
          {branches === null ? (
            <div className="git-hint">正在读取…</div>
          ) : filtered.length === 0 ? (
            <div className="git-hint">{error ?? '没有匹配的分支'}</div>
          ) : (
            filtered.map((entry) => (
              <button
                key={entry.name}
                className="git-branch-item"
                disabled={busy}
                onClick={() => {
                  if (entry.current) props.onClose()
                  else void pick(entry.name)
                }}
              >
                <span className="git-row-ico"><Icon name="branch" size={15} /></span>
                <span className="git-branch-name">{entry.name}</span>
                {entry.current && <span className="tick"><Icon name="check" size={15} /></span>}
              </button>
            ))
          )}
        </div>
        <div className="git-branch-sep" />
        {creating ? (
          <div className="git-branch-create">
            <input
              autoFocus
              value={draft}
              placeholder="新分支名称"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void create()
                if (event.key === 'Escape') setCreating(false)
              }}
            />
            <button className="primary" disabled={!draft.trim() || busy} onClick={() => void create()}>
              创建
            </button>
          </div>
        ) : (
          <button className="git-branch-item" onClick={() => setCreating(true)}>
            <span className="git-row-ico"><Icon name="plus" size={15} /></span>
            <span className="git-branch-name">新建分支</span>
          </button>
        )}
        {error && branches !== null && <div className="field-error">{error}</div>}
      </div>
    </>
  )
}