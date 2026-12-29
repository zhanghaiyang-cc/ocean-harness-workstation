/**
 * Left column of the file pane: the workspace tree plus the deliverables of
 * the current session.
 *
 * Directories load one level at a time. A workspace can hold a repository with
 * tens of thousands of files, and reading the whole tree up front would stall
 * the panel on every open.
 */
import { useCallback, useEffect, useState } from 'react'
import { Icon, type IconName } from '../Icons.tsx'
import { baseName, errorText, fsApi, type DirEntry, type FileKind } from './fsApi.ts'

const KIND_GLYPH: Record<FileKind, IconName> = {
  directory: 'folder',
  markdown: 'pencil',
  json: 'tools',
  text: 'pencil',
  sheet: 'library',
  docx: 'library',
  pdf: 'library',
  image: 'target',
  video: 'bolt',
  audio: 'bolt',
  binary: 'archive',
}

interface TreeNode {
  entry: DirEntry
  /** null until the directory is expanded for the first time. */
  children: TreeNode[] | null
  loading: boolean
  error: string | null
}

interface Props {
  folders: string[]
  deliverables: string[]
  /** Paths that must appear expanded (the file open in the viewer). */
  activePath: string | null
  onOpen: (path: string) => void
  onDetach: (path: string) => void
  showIgnored: boolean
  onToggleIgnored: () => void
  onCollapse: () => void
}

export function FileTree({
  folders,
  deliverables,
  activePath,
  onOpen,
  onDetach,
  showIgnored,
  onToggleIgnored,
  onCollapse,
}: Props): React.JSX.Element {
  const [roots, setRoots] = useState<TreeNode[]>([])
  const [rootError, setRootError] = useState<string | null>(null)
  // Bumped to re-read every directory that is currently expanded.
  const [reloadToken, setReloadToken] = useState(0)

  const loadRoot = useCallback(
    async (dir: string): Promise<TreeNode> => {
      try {
        const rows = await fsApi.list(dir, showIgnored)
        return { entry: { name: baseName(dir), path: dir, kind: 'directory', size: 0, mtime: 0, ignored: false }, children: rows.map(toNode), loading: false, error: null }
      } catch (error) {
        return { entry: { name: baseName(dir), path: dir, kind: 'directory', size: 0, mtime: 0, ignored: false }, children: [], loading: false, error: errorText(error) }
      }
    },
    [showIgnored],
  )

  useEffect(() => {
    let alive = true
    setRootError(null)
    void (async () => {
      try {
        const loaded = await Promise.all(folders.map(loadRoot))
        if (alive) setRoots(loaded)
      } catch (error) {
        if (alive) setRootError(errorText(error))
      }
    })()
    return () => {
      alive = false
    }
  }, [folders, loadRoot])

  // Flipping the ignore filter changes what `listDir` returns, so every open
  // directory must be re-read; collapsing them all would lose the user's place.
  useEffect(() => {
    setReloadToken((token) => token + 1)
  }, [showIgnored])

  useEffect(() => {
    if (reloadToken === 0) return
    let alive = true
    void (async () => {
      const openPaths: string[] = []
      collectOpenPaths(roots, openPaths)
      if (openPaths.length === 0) return
      const listings = await Promise.all(
        openPaths.map(async (path) => {
          try {
            return { path, rows: await fsApi.list(path, showIgnored), error: null as string | null }
          } catch (error) {
            return { path, rows: [] as DirEntry[], error: errorText(error) }
          }
        }),
      )
      if (!alive) return
      setRoots((current) => {
        let next = current
        for (const listing of listings) {
          next = patchNode(next, listing.path, (node) => ({
            ...node,
            children: listing.rows.map(toNode),
            error: listing.error,
          }))
        }
        return next
      })
    })()
    return () => {
      alive = false
    }
    // `roots` is read for the open-path snapshot but must not retrigger the
    // effect, or the reload would loop on its own output.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadToken, showIgnored])

  const toggle = (path: string): void => {
    let open = false
    setRoots((current) => patchNode(current, path, (node) => {
      if (node.children !== null) return { ...node, children: null }
      open = true
      return { ...node, loading: true, error: null }
    }))
    // Only an expand needs a listing; collapsing must not re-read the disk.
    if (!open) return
    void (async () => {
      try {
        const rows = await fsApi.list(path, showIgnored)
        setRoots((current) => patchNode(current, path, (node) => ({ ...node, children: rows.map(toNode), loading: false, error: null })))
      } catch (error) {
        setRoots((current) => patchNode(current, path, (node) => ({ ...node, children: [], loading: false, error: errorText(error) })))
      }
    })()
  }

  if (folders.length === 0 && deliverables.length === 0) {
    return (
      <div className="file-tree">
        <p className="file-tree-empty">请先选择工作区</p>
      </div>
    )
  }
  if (folders.length === 0) {
    // A session with no workspace can still deliver files outside every
    // folder; the tree is then just that one group.
    return (
      <div className="file-tree">
        <div className="file-tree-bar">
          <span className="file-tree-title">文件</span>
          <button
            className="icon-btn file-tree-collapse"
            title="折叠文件列表"
            aria-label="折叠文件列表"
            onClick={onCollapse}
          >
            <Icon name="chevron-left" size={14} />
          </button>
        </div>
        {deliverablesGroup(deliverables, activePath, onOpen, onDetach)}
      </div>
    )
  }

  return (
    <div className="file-tree">
      <div className="file-tree-bar">
        <span className="file-tree-title">文件</span>
        <span className="file-tree-actions">
          <button
            className={`icon-btn ${showIgnored ? 'active' : ''}`}
            title={showIgnored ? '隐藏构建产物与依赖目录' : '显示构建产物与依赖目录'}
            onClick={onToggleIgnored}
          >
            <Icon name="filter" size={14} />
          </button>
          <button
            className="icon-btn file-tree-collapse"
            title="折叠文件列表"
            aria-label="折叠文件列表"
            onClick={onCollapse}
          >
            <Icon name="chevron-left" size={14} />
          </button>
        </span>
      </div>

      {rootError && <p className="file-tree-error">{rootError}</p>}

      {roots.map((node) => (
        <TreeBranch
          key={node.entry.path}
          node={node}
          depth={0}
          activePath={activePath}
          onToggle={toggle}
          onOpen={onOpen}
          onDetach={onDetach}
        />
      ))}

      {deliverablesGroup(deliverables, activePath, onOpen, onDetach)}
    </div>
  )
}

function deliverablesGroup(
  deliverables: string[],
  activePath: string | null,
  onOpen: (path: string) => void,
  onDetach: (path: string) => void,
): React.JSX.Element | null {
  if (deliverables.length === 0) return null
  return (
    <div className="file-tree-group">
      <div className="file-tree-group-title">本轮产出</div>
      {deliverables.map((path) => (
        <button
          key={path}
          className={`file-row ${activePath === path ? 'active' : ''}`}
          style={{ paddingLeft: 8 }}
          title={path}
          onClick={() => onOpen(path)}
          onDoubleClick={() => onDetach(path)}
        >
          <span className="file-row-ico"><Icon name="archive" size={13} /></span>
          <span className="file-row-name">{baseName(path)}</span>
        </button>
      ))}
    </div>
  )
}

function TreeBranch(props: {
  node: TreeNode
  depth: number
  activePath: string | null
  onToggle: (path: string) => void
  onOpen: (path: string) => void
  onDetach: (path: string) => void
}): React.JSX.Element {
  const { node, depth } = props
  const isDir = node.entry.kind === 'directory'
  const expanded = node.children !== null
  const indent = 8 + depth * 12
  return (
    <>
      <div
        className={`file-row ${props.activePath === node.entry.path ? 'active' : ''} ${node.entry.ignored ? 'ignored' : ''}`}
        style={{ paddingLeft: indent }}
        title={node.entry.path}
      >
        {isDir ? (
          <button
            className="file-row-caret"
            onClick={() => props.onToggle(node.entry.path)}
            aria-label={expanded ? '折叠' : '展开'}
          >
            <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />
          </button>
        ) : (
          <span className="file-row-caret" />
        )}
        <button
          className="file-row-main"
          onClick={() => (isDir ? props.onToggle(node.entry.path) : props.onOpen(node.entry.path))}
          onDoubleClick={() => {
            if (!isDir) props.onDetach(node.entry.path)
          }}
        >
          <span className="file-row-ico"><Icon name={KIND_GLYPH[node.entry.kind]} size={13} /></span>
          <span className="file-row-name">{node.entry.name}</span>
        </button>
        {node.loading && <span className="file-row-spin" />}
      </div>
      {isDir && expanded && (
        <>
          {node.error && <p className="file-tree-error" style={{ paddingLeft: indent + 12 }}>{node.error}</p>}
          {node.children!.length === 0 && !node.error && (
            <p className="file-tree-empty" style={{ paddingLeft: indent + 12 }}>空文件夹</p>
          )}
          {node.children!.map((child) => (
            <TreeBranch
              key={child.entry.path}
              node={child}
              depth={depth + 1}
              activePath={props.activePath}
              onToggle={props.onToggle}
              onOpen={props.onOpen}
              onDetach={props.onDetach}
            />
          ))}
        </>
      )}
    </>
  )
}

function toNode(entry: DirEntry): TreeNode {
  return { entry, children: entry.kind === 'directory' ? null : [], loading: false, error: null }
}

/** Replace one node by path, keeping every other branch's state untouched. */
function patchNode(nodes: TreeNode[], path: string, patch: (node: TreeNode) => TreeNode): TreeNode[] {
  return nodes.map((node) => {
    if (node.entry.path === path) return patch(node)
    if (node.children === null) return node
    const next = patchNode(node.children, path, patch)
    return next === node.children ? node : { ...node, children: next }
  })
}

/** Every directory currently expanded, so a reload can re-read each one. */
function collectOpenPaths(nodes: TreeNode[], out: string[]): void {
  for (const node of nodes) {
    if (node.children === null) continue
    if (node.entry.kind === 'directory') out.push(node.entry.path)
    collectOpenPaths(node.children, out)
  }
}
