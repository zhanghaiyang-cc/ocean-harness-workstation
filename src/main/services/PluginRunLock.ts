/**
 * Clear a failed plugin operation's leftover run record so the next install is not
 * blocked forever.
 *
 * `dsh plugin` records the pnpm PID it starts in `.plugin-manager/run.json` and
 * refuses to run again while that PID is alive (deliberately: it cannot tell a
 * stale record from a recycled PID). If the operation dies mid-pnpm, the orphan
 * keeps the record alive and every later install fails with a diagnostic asking
 * the user to kill the process by hand. Before starting a run, prove the recorded
 * PID is this profile's own orphaned pnpm and kill its tree; anything else is
 * left untouched for dsh to report.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export interface RunRecord {
  pid: number
  grouped: boolean
}

/** Same shape dsh writes and validates: a positive integer PID and the group flag. */
export function parseRunRecord(text: string | null): RunRecord | null {
  if (text === null) return null
  try {
    const value = JSON.parse(text) as unknown
    if (typeof value !== 'object' || value === null) return null
    const { pid, grouped } = value as { pid?: unknown; grouped?: unknown }
    if (!Number.isSafeInteger(pid) || (pid as number) <= 0 || typeof grouped !== 'boolean') return null
    return { pid: pid as number, grouped }
  } catch {
    return null
  }
}

export function runRecordPath(dir: string): string {
  return join(dir, '.plugin-manager', 'run.json')
}

export interface RunLockDeps {
  read(path: string): string | null
  remove(path: string): void
  realpath(path: string): string
  alive(pid: number): boolean
  /** Full command line of a process, or null when there is none. */
  command(pid: number): string | null
  /** Parent PID, or null when unknown. */
  parent(pid: number): number | null
  /** Working directory, or null when unknown. */
  cwd(pid: number): string | null
  /** SIGKILL a process tree; `groupLeader` when the root leads its own process group. */
  killTree(pid: number, groupLeader: boolean): void
  sleep(ms: number): Promise<void>
}

function psField(pid: number, field: string): string | null {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', `${field}=`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return out === '' ? null : out
  } catch {
    return null
  }
}

function lsofCwd(pid: number): string | null {
  if (process.platform === 'win32') return null
  try {
    const out = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const line = out.split('\n').find((entry) => entry.startsWith('n'))
    return line ? line.slice(1) : null
  } catch {
    return null
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Descendants of `pid`, deepest first, so a tree is killed bottom-up. */
function descendants(pid: number): number[] {
  let out: string
  try {
    out = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return []
  }
  const children = new Map<number, number[]>()
  for (const line of out.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length !== 2) continue
    const id = Number(parts[0])
    const ppid = Number(parts[1])
    if (!Number.isInteger(id) || !Number.isInteger(ppid)) continue
    const siblings = children.get(ppid)
    if (siblings) siblings.push(id)
    else children.set(ppid, [id])
  }
  const result: number[] = []
  const walk = (parent: number): void => {
    for (const child of children.get(parent) ?? []) {
      walk(child)
      result.push(child)
    }
  }
  walk(pid)
  return result
}

export function killProcessTree(pid: number, groupLeader: boolean): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  if (groupLeader) {
    try {
      process.kill(-pid, 'SIGKILL')
      return
    } catch {
      // The group may be gone already; fall through to the tree walk.
    }
  }
  for (const child of descendants(pid)) {
    try {
      process.kill(child, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

const defaultDeps: RunLockDeps = {
  read: (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  },
  remove: (path) => {
    rmSync(path, { force: true })
  },
  realpath: (path) => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  },
  alive: isAlive,
  command: (pid) => psField(pid, 'command'),
  parent: (pid) => {
    const raw = psField(pid, 'ppid')
    const ppid = raw === null ? NaN : Number(raw)
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null
  },
  cwd: lsofCwd,
  killTree: killProcessTree,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

/**
 * Whether a live recorded PID is this profile's own orphaned pnpm run: the
 * command is pnpm, its cwd is the profile, and no live dsh operation owns it.
 * A pnpm still parented by a running dsh belongs to a concurrent operation and
 * must not be pulled out from under it.
 */
function isOwnOrphan(pid: number, dir: string, deps: RunLockDeps): boolean {
  const command = deps.command(pid)
  if (command === null || !/\bpnpm\b/.test(command)) return false
  if (deps.cwd(pid) !== deps.realpath(dir)) return false
  const parent = deps.parent(pid)
  if (parent !== null && parent > 1) {
    const parentCommand = deps.command(parent)
    if (parentCommand !== null && parentCommand.includes('dsh')) return false
  }
  return true
}

export type StaleRunOutcome = 'none' | 'removed' | 'killed' | 'foreign'

/**
 * Clear `.plugin-manager/run.json` when it cannot belong to a live operation:
 * a dead PID or an unparsable record is dropped, and a live PID proven to be
 * this profile's orphaned pnpm has its tree killed first so the next dsh start
 * does not see it alive. A record naming some other live process is left alone.
 */
export async function clearStaleRunLock(dir: string, overrides: Partial<RunLockDeps> = {}): Promise<StaleRunOutcome> {
  const deps: RunLockDeps = { ...defaultDeps, ...overrides }
  const path = runRecordPath(dir)
  const text = deps.read(path)
  if (text === null) return 'none'
  const record = parseRunRecord(text)
  if (record === null) {
    deps.remove(path)
    return 'removed'
  }
  if (!deps.alive(record.pid)) {
    deps.remove(path)
    return 'removed'
  }
  if (!isOwnOrphan(record.pid, dir, deps)) return 'foreign'
  deps.killTree(record.pid, record.grouped)
  for (let attempt = 0; attempt < 20 && deps.alive(record.pid); attempt++) {
    await deps.sleep(50)
  }
  if (deps.alive(record.pid)) return 'foreign'
  deps.remove(path)
  return 'killed'
}
