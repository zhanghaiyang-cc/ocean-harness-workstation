/**
 * Git for the right-hand panel: per-folder status, branch list, recent
 * commits, branch switching and commit/push. Fixed argv, no shell — the
 * renderer only supplies a path that must be one of the workspace's folders.
 */
import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

export interface GitStatus {
  ok: boolean
  /** False when the folder is not inside a git work tree. */
  repo: boolean
  branch: string | null
  /** Commits on the branch that the upstream does not have yet. */
  ahead: number
  /** Commits on the upstream that the branch does not have yet. */
  behind: number
  /** True when the branch has no upstream configured. */
  noUpstream: boolean
  /** Tracked changes (staged + unstaged) and untracked files. */
  changed: number
  untracked: number
  /** Line totals a commit would include: tracked diff plus untracked file lines. */
  additions: number
  deletions: number
  error?: string
}

export interface GitBranch {
  name: string
  current: boolean
}

export interface GitCommit {
  hash: string
  short: string
  subject: string
  author: string
  /** Absolute commit time in local timezone, e.g. "2026-12-08 13:42". */
  date: string
  /** Full parent hashes, in git's order (first parent first). */
  parents: string[]
  /** Raw `%D` decorations, parsed in the renderer. */
  refs: string[]
}

export interface GitRef {
  name: string
  kind: 'local' | 'remote'
}

export interface GitResult {
  ok: boolean
  error?: string
}

export interface GitCommitDetail {
  ok: boolean
  hash: string
  short: string
  subject: string
  body: string
  author: string
  email: string
  /** Absolute time, e.g. "2026-12-07 14:28:01 +0800". */
  date: string
  parents: string[]
  files: GitFileChange[]
  error?: string
}

export interface GitFileChange {
  path: string
  /** Single-letter status: A/M/D/R/C/U/T. */
  status: string
  additions: number
  deletions: number
  binary: boolean
}

export interface GitDiff {
  ok: boolean
  path: string
  /** Unified diff text; empty for binary files. */
  patch: string
  binary: boolean
  error?: string
}

/** Compact snapshot of what a commit would contain, for message generation. */
export interface GitCommitDigest {
  ok: boolean
  branch: string | null
  /** `git status --porcelain` lines, possibly capped. */
  files: string[]
  /** Unified diff of the changes, per-file and total length capped. */
  diff: string
  untracked: string[]
  /** Recent subject lines, so the model can follow repo style. */
  recent: string[]
  truncated: boolean
  error?: string
}

const TIMEOUT = 20_000

function run(path: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', path, ...args],
      { timeout: TIMEOUT, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => {
        resolve({ ok: !error, stdout, stderr: (stderr || (error ? error.message : '')).trim() })
      },
    )
  })
}

// Avoid slurping huge generated artifacts just to show a line count.
const MAX_COUNT_BYTES = 8 * 1024 * 1024

/** Lines an untracked file would add on commit; binaries count 0. */
async function countFileLines(filePath: string): Promise<{ lines: number; binary: boolean }> {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size > MAX_COUNT_BYTES) return { lines: 0, binary: false }
    const buf = await readFile(filePath)
    if (buf.includes(0)) return { lines: 0, binary: true }
    if (buf.length === 0) return { lines: 0, binary: false }
    let lines = 0
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 10) lines += 1
    }
    if (buf[buf.length - 1] !== 10) lines += 1
    return { lines, binary: false }
  } catch {
    return { lines: 0, binary: false }
  }
}

/** Line counts for every non-ignored untracked file, keyed by repo-relative path. */
async function untrackedLineCounts(path: string): Promise<Map<string, { lines: number; binary: boolean }>> {
  const counts = new Map<string, { lines: number; binary: boolean }>()
  const list = await run(path, ['ls-files', '--others', '--exclude-standard', '-z'])
  if (!list.ok) return counts
  const rootRes = await run(path, ['rev-parse', '--show-toplevel'])
  const root = rootRes.ok && rootRes.stdout.trim() ? rootRes.stdout.trim() : path
  for (const rel of list.stdout.split('\0').filter(Boolean)) {
    counts.set(rel, await countFileLines(resolve(root, rel)))
  }
  return counts
}

export async function gitStatus(path: string): Promise<GitStatus> {
  const empty: GitStatus = {
    ok: true,
    repo: false,
    branch: null,
    ahead: 0,
    behind: 0,
    noUpstream: false,
    changed: 0,
    untracked: 0,
    additions: 0,
    deletions: 0,
  }
  const inside = await run(path, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.stdout.trim() !== 'true') return empty

  const [branchRes, numstat, untrackedCounts] = await Promise.all([
    run(path, ['status', '--porcelain=v2', '--branch', '--untracked-files=normal']),
    run(path, ['diff', 'HEAD', '--numstat', '-z']),
    untrackedLineCounts(path),
  ])
  if (!branchRes.ok) return { ...empty, repo: true, ok: false, error: branchRes.stderr || 'git status 失败' }

  const status: GitStatus = { ...empty, repo: true }
  for (const line of branchRes.stdout.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim()
      status.branch = head === '(detached)' ? null : head
    } else if (line.startsWith('# branch.ab ')) {
      const match = line.match(/\+(\d+)\s+-(\d+)/)
      if (match) {
        status.ahead = Number(match[1])
        status.behind = Number(match[2])
      }
    } else if (line.startsWith('? ')) {
      status.untracked += 1
    } else if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('u ')) {
      status.changed += 1
    }
  }
  if (numstat.ok) {
    for (const file of parseNumstat(numstat.stdout)) {
      status.additions += file.additions
      status.deletions += file.deletions
    }
  }
  for (const counted of untrackedCounts.values()) status.additions += counted.lines
  // porcelain v2 only prints branch.upstream when one is configured.
  status.noUpstream = !branchRes.stdout.includes('# branch.upstream ')
  return status
}

export async function gitBranches(path: string): Promise<{ ok: boolean; branches: GitBranch[]; error?: string }> {
  const res = await run(path, ['for-each-ref', '--format=%(refname:short)%09%(HEAD)', 'refs/heads'])
  if (!res.ok) return { ok: false, branches: [], error: res.stderr || '读取分支失败' }
  const branches = res.stdout
    .split('\n')
    .map((line) => line.split('\t'))
    .filter((parts) => parts[0])
    .map(([name, head]) => ({ name, current: head === '*' }))
  return { ok: true, branches }
}

/** All local and remote-tracking branches, remote ones flagged. */
export async function gitRefs(path: string): Promise<{ ok: boolean; refs: GitRef[]; error?: string }> {
  const res = await run(path, ['for-each-ref', '--format=%(refname:short)%09%(refname)', 'refs/heads', 'refs/remotes'])
  if (!res.ok) return { ok: false, refs: [], error: res.stderr || '读取分支失败' }
  const refs = res.stdout
    .split('\n')
    .map((line) => line.split('\t'))
    .filter((parts) => parts[0])
    .map(([name, full]) => ({
      name,
      kind: (full ?? '').startsWith('refs/remotes/') ? ('remote' as const) : ('local' as const),
    }))
  return { ok: true, refs }
}

/**
 * Recent commits. With no `branches` this walks every ref (HEAD, local and
 * remote-tracking); otherwise it walks only the named refs.
 */
export async function gitCommits(
  path: string,
  branches?: string[] | null,
  limit = 60,
): Promise<{ ok: boolean; commits: GitCommit[]; error?: string }> {
  const targets = [...new Set((branches ?? []).map((branch) => branch.trim()).filter(Boolean))]
  if (targets.some((target) => target.startsWith('-') || /\s/.test(target))) {
    return { ok: false, commits: [], error: '分支名无效' }
  }
  const rev = targets.length > 0 ? targets : ['--all']
  const res = await run(path, [
    'log',
    ...rev,
    // A branch graph needs parents after their children; commit time alone
    // interleaves branches that share a timestamp.
    '--topo-order',
    `-n${limit}`,
    '--date=format:%Y-%m-%d %H:%M',
    '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ad%x1f%P%x1f%D%x1e',
  ])
  if (!res.ok) return { ok: false, commits: [], error: res.stderr || '读取提交失败' }
  const commits = res.stdout
    .split('\x1e')
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [hash, short, subject, author, date, parents, refs] = chunk.split('\x1f')
      return {
        hash,
        short,
        subject,
        author,
        date,
        parents: (parents ?? '').split(' ').filter(Boolean),
        refs: refs ? refs.split(',').map((ref) => ref.trim()).filter(Boolean) : [],
      }
    })
  return { ok: true, commits }
}

export async function gitCheckout(path: string, branch: string): Promise<GitResult> {
  if (!branch || branch.startsWith('-')) return { ok: false, error: '分支名无效' }
  const res = await run(path, ['checkout', branch])
  return res.ok ? { ok: true } : { ok: false, error: res.stderr || '切换分支失败' }
}

export async function gitCreateBranch(path: string, branch: string): Promise<GitResult> {
  if (!branch || branch.startsWith('-') || /\s/.test(branch)) return { ok: false, error: '分支名无效' }
  const res = await run(path, ['checkout', '-b', branch])
  return res.ok ? { ok: true } : { ok: false, error: res.stderr || '新建分支失败' }
}

export async function gitCommit(
  path: string,
  message: string,
  includeUnstaged: boolean,
): Promise<GitResult> {
  const text = message.trim()
  if (!text) return { ok: false, error: '提交说明不能为空' }
  if (includeUnstaged) {
    const add = await run(path, ['add', '-A'])
    if (!add.ok) return { ok: false, error: add.stderr || '暂存失败' }
  }
  const res = await run(path, ['commit', '-m', text])
  return res.ok ? { ok: true } : { ok: false, error: res.stderr || '提交失败' }
}

export async function gitPush(path: string): Promise<GitResult> {
  const res = await run(path, ['push'])
  return res.ok ? { ok: true } : { ok: false, error: res.stderr || '推送失败' }
}

const HASH_RE = /^[0-9a-f]{4,40}$/i

/** Parse `--numstat -z` output: "add\tdel\tpath\0" (renames carry two paths). */
function parseNumstat(stdout: string): GitFileChange[] {
  const parts = stdout.split('\0')
  const files: GitFileChange[] = []
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i]
    if (!entry) continue
    const [add, del, ...rest] = entry.split('\t')
    let filePath = rest.join('\t')
    // Rename/copy entries put the old path in the next NUL-separated chunk.
    if (filePath === '' && i + 1 < parts.length) {
      i += 1
      filePath = parts[i]
    }
    if (!filePath) continue
    const binary = add === '-' || del === '-'
    files.push({
      path: filePath,
      status: 'M',
      additions: binary ? 0 : Number(add) || 0,
      deletions: binary ? 0 : Number(del) || 0,
      binary,
    })
  }
  return files
}

/** Attach the porcelain status letter to each numstat entry. */
function mergeStatus(files: GitFileChange[], statusOut: string): GitFileChange[] {
  const byPath = new Map<string, string>()
  for (const line of statusOut.split('\n')) {
    if (line.length < 4) continue
    const code = line.slice(0, 2)
    const filePath = line.slice(3).trim()
    const letter = code.includes('R')
      ? 'R'
      : code.includes('C')
        ? 'C'
        : code.includes('A')
          ? 'A'
          : code.includes('D')
            ? 'D'
            : code.includes('U')
              ? 'U'
              : 'M'
    byPath.set(filePath, letter)
  }
  return files.map((file) => ({ ...file, status: byPath.get(file.path) ?? file.status }))
}

export async function gitCommitDetail(path: string, hash: string): Promise<GitCommitDetail> {
  const empty: GitCommitDetail = {
    ok: false,
    hash,
    short: hash.slice(0, 7),
    subject: '',
    body: '',
    author: '',
    email: '',
    date: '',
    parents: [],
    files: [],
  }
  if (!HASH_RE.test(hash)) return { ...empty, error: '提交号无效' }
  const meta = await run(path, [
    'show',
    '-s',
    '--format=%H%x1f%h%x1f%s%x1f%b%x1f%an%x1f%ae%x1f%ad%x1f%P',
    '--date=format:%Y-%m-%d %H:%M:%S %z',
    hash,
  ])
  if (!meta.ok) return { ...empty, error: meta.stderr || '读取提交失败' }
  const [full, short, subject, body, author, email, date, parents] = meta.stdout.split('\x1f')
  const [numstat, status] = await Promise.all([
    run(path, ['show', '--numstat', '-z', '--format=', hash]),
    run(path, ['show', '--name-status', '--format=', hash]),
  ])
  const files = numstat.ok ? mergeStatus(parseNumstat(numstat.stdout), status.ok ? status.stdout : '') : []
  return {
    ok: true,
    hash: full,
    short,
    subject,
    body: (body ?? '').trim(),
    author,
    email,
    date,
    parents: parents ? parents.split(' ').filter(Boolean) : [],
    files,
  }
}

/** Uncommitted changes: staged + unstaged against HEAD, plus untracked files. */
export async function gitWorkingChanges(path: string): Promise<{ ok: boolean; files: GitFileChange[]; error?: string }> {
  const [numstat, status, untrackedCounts] = await Promise.all([
    run(path, ['diff', 'HEAD', '--numstat', '-z']),
    run(path, ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all']),
    untrackedLineCounts(path),
  ])
  if (!status.ok) return { ok: false, files: [], error: status.stderr || '读取变更失败' }
  const tracked = numstat.ok ? mergeStatus(parseNumstat(numstat.stdout), status.stdout) : []
  const seen = new Set(tracked.map((file) => file.path))
  const untracked: GitFileChange[] = []
  for (const line of status.stdout.split('\n')) {
    if (!line.startsWith('?? ')) continue
    const filePath = line.slice(3).trim()
    if (!filePath || seen.has(filePath)) continue
    const counted = untrackedCounts.get(filePath)
    untracked.push({
      path: filePath,
      status: 'A',
      additions: counted?.lines ?? 0,
      deletions: 0,
      binary: counted?.binary ?? false,
    })
  }
  return { ok: true, files: [...tracked, ...untracked] }
}

export async function gitDiff(
  path: string,
  filePath: string,
  hash: string | null,
): Promise<GitDiff> {
  if (!filePath || filePath.startsWith('-')) return { ok: false, path: filePath, patch: '', binary: false, error: '路径无效' }
  if (hash !== null && !HASH_RE.test(hash)) {
    return { ok: false, path: filePath, patch: '', binary: false, error: '提交号无效' }
  }
  const args =
    hash !== null
      ? ['show', '--format=', '--no-color', hash, '--', filePath]
      : ['diff', 'HEAD', '--no-color', '--', filePath]
  const res = await run(path, args)
  if (!res.ok) return { ok: false, path: filePath, patch: '', binary: false, error: res.stderr || '读取差异失败' }
  const binary = res.stdout.includes('Binary files') || res.stdout.includes('GIT binary patch')
  return { ok: true, path: filePath, patch: res.stdout, binary }
}

const DIFF_CAP = 24_000
const MAX_FILES = 120

/**
 * What a commit would contain, packaged for message generation: the porcelain
 * file list, the unified diff (staged + unstaged against HEAD) and the recent
 * subject lines so the model can imitate the repo's own style. With
 * `stagedOnly` it describes just the index, matching an unticked
 * "include unstaged" checkbox.
 */
export async function gitCommitDigest(
  path: string,
  stagedOnly = false,
): Promise<GitCommitDigest> {
  const empty: GitCommitDigest = {
    ok: false,
    branch: null,
    files: [],
    diff: '',
    untracked: [],
    recent: [],
    truncated: false,
  }
  const [status, diff, recent, branch] = await Promise.all([
    run(path, stagedOnly ? ['diff', '--cached', '--name-status'] : ['status', '--porcelain', '--untracked-files=normal']),
    run(path, stagedOnly ? ['diff', '--cached', '--no-color', '--unified=3'] : ['diff', 'HEAD', '--no-color', '--unified=3']),
    run(path, ['log', '-n8', '--format=%s']),
    run(path, ['rev-parse', '--abbrev-ref', 'HEAD']),
  ])
  if (!status.ok) return { ...empty, error: status.stderr || '读取变更失败' }

  const lines = status.stdout.split('\n').map((line) => line.trimEnd()).filter(Boolean)
  const untracked: string[] = []
  if (!stagedOnly) {
    // Untracked files carry no diff, so their paths are the only signal; list
    // them separately and let the model mention them by name.
    for (const line of lines) {
      if (line.startsWith('?? ')) untracked.push(line.slice(3).trim())
    }
  }
  const files = lines.slice(0, MAX_FILES)
  let patch = diff.ok ? diff.stdout : ''
  let truncated = lines.length > MAX_FILES
  if (patch.length > DIFF_CAP) {
    patch = patch.slice(0, DIFF_CAP)
    truncated = true
  }
  const head = branch.ok ? branch.stdout.trim() : ''
  return {
    ok: true,
    branch: head && head !== 'HEAD' ? head : null,
    files,
    diff: patch,
    untracked,
    recent: recent.ok ? recent.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : [],
    truncated,
  }
}
