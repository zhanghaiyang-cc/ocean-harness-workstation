/**
 * Resolve and spawn a `dsh` child process.
 *
 * Decisions worth knowing (all verified against dsh 0.2.2-rc.5):
 * - Runtime: DSH must run on a standalone Node >= 24.9, NOT on Electron's Node.
 *   Its native module `node-addon-require-builtin` pins a fixed allowlist of
 *   Electron fingerprints; Electron 45.6.1 is not on it, so re-entering the app
 *   binary with ELECTRON_RUN_AS_NODE fails at boot. A settings `nodePath` wins;
 *   otherwise we locate a system Node and fail loudly with instructions.
 * - Entry path: a child process cannot read from inside `app.asar`, so the
 *   packaged build unpacks `node_modules` and we rewrite the path there.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, dirname, join, sep } from 'node:path'
import { execFileSync } from 'node:child_process'

const requireFromModule = createRequire(import.meta.url)

export const DSH_ENTRY = resolveDshEntry()

function resolveDshEntry(): string {
  const resolved = requireFromModule.resolve('@deepseek-ai/dsh/lib/bin.js')
  const marker = `${sep}app.asar${sep}`
  if (!resolved.includes(marker)) return resolved
  const unpacked = resolved.split(marker).join(`${sep}app.asar.unpacked${sep}`)
  if (!existsSync(unpacked)) {
    throw new Error(
      `打包产物缺少解包的 DSH 运行时（node_modules 需要放入 asarUnpack）。期望路径: ${unpacked}`,
    )
  }
  return unpacked
}

export interface LaunchOptions {
  /** Absolute path to a standalone Node >= 24.9. Defaults to a PATH lookup. */
  nodePath?: string
  /** Override DSH_HOME. Defaults to the OS config dir provided by the caller. */
  dshHome: string
  /** Extra env for the child (provider credentials are injected here). */
  env?: Record<string, string>
  /** Ordered `--patch` overlay files. */
  patches?: string[]
  /** Extra argv forwarded after the profile. */
  args?: string[]
}

export const DSH_PROFILE = 'acp'
const MIN_NODE_MAJOR = 24
const MIN_NODE_MINOR = 9

/** Locate a standalone Node that satisfies DSH's engine range. */
export function resolveNodeBinary(explicit?: string): string {
  const candidate = explicit ?? findSystemNode()
  if (!candidate) {
    throw new Error(
      '未找到可用的 Node（需 >= 24.9）。请在设置中指定 node 可执行文件路径。' +
        '注意：不能使用 Electron 内置的 Node，DSH 的原生模块只支持特定的 Electron 版本。',
    )
  }
  assertExecutable(candidate)
  const version = readNodeVersion(candidate)
  if (!meetsMinimum(version)) {
    throw new Error(`Node ${version} 太低，DSH 需要 >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}。路径: ${candidate}`)
  }
  return candidate
}

/**
 * Common Node install locations that are missing from the minimal PATH of an
 * app launched from Finder/Launchpad (usually /usr/bin:/bin:/usr/sbin:/sbin).
 */
export function fallbackNodeDirs(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles || 'C:\\Program Files'
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return [
      join(programFiles, 'nodejs'),
      join(appData, 'nvm'),
      join(localAppData, 'fnm', 'aliases', 'default'),
    ]
  }
  const dirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.volta', 'bin'),
    join(home, '.local', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.fnm', 'aliases', 'default', 'bin'),
    join(home, '.nodenv', 'shims'),
  ]
  // nvm keeps each version in its own directory; probe newest first.
  const nvmRoot = join(home, '.nvm', 'versions', 'node')
  try {
    const versions = readdirSync(nvmRoot).sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true }),
    )
    for (const version of versions) dirs.push(join(nvmRoot, version, 'bin'))
  } catch {
    /* no nvm install */
  }
  return dirs
}

export function findSystemNode(): string | null {
  const name = process.platform === 'win32' ? 'node.exe' : 'node'
  const dirs = [...(process.env.PATH ?? '').split(delimiter), ...fallbackNodeDirs()]
  const seen = new Set<string>()
  let firstExecutable: string | null = null
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
    } catch {
      continue
    }
    firstExecutable ??= candidate
    // A PATH may hold an outdated node (e.g. system /usr/local/bin/node 18);
    // keep looking so a newer Homebrew/nvm install is not shadowed.
    if (meetsMinimum(readNodeVersion(candidate))) return candidate
  }
  return firstExecutable
}

function readNodeVersion(binary: string): string {
  try {
    return execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim().replace(/^v/, '')
  } catch {
    return '0.0.0'
  }
}

function meetsMinimum(version: string): boolean {
  const [major, minor] = version.split('.').map((part) => Number(part))
  if (!Number.isFinite(major)) return false
  if (major > MIN_NODE_MAJOR) return true
  if (major < MIN_NODE_MAJOR) return false
  return (minor ?? 0) >= MIN_NODE_MINOR
}

function assertExecutable(path: string): void {
  try {
    accessSync(path, constants.X_OK)
  } catch {
    throw new Error(`Node 路径不可执行: ${path}`)
  }
}

export function buildArgv(options: LaunchOptions): string[] {
  const argv = [DSH_ENTRY, '--profile', DSH_PROFILE]
  for (const patch of options.patches ?? []) argv.push('--patch', patch)
  argv.push(...(options.args ?? []))
  return argv
}

export function spawnDsh(options: LaunchOptions): ChildProcess {
  const binary = resolveNodeBinary(options.nodePath)
  const pathEnv = [dirname(binary), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? '']
    .filter(Boolean)
    .join(delimiter)
  // Never inherit backend session secrets from the parent environment. The
  // managed provider's apiKeyEnv is allowed through options.env only, where
  // TaskService fills it with the loopback relay token (never the real token).
  const baseEnv: Record<string, string | undefined> = { ...process.env }
  delete baseEnv.WORKSTATION_BACKEND_API_KEY
  delete baseEnv.WORKSTATION_REFRESH_TOKEN
  delete baseEnv.OH_DEVICE_PRIVATE_KEY
  const childEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') childEnv[key] = value
  }
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (key === 'WORKSTATION_REFRESH_TOKEN' || key === 'OH_DEVICE_PRIVATE_KEY') continue
    childEnv[key] = value
  }
  return spawn(binary, buildArgv(options), {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...childEnv,
      PATH: pathEnv,
      DSH_HOME: options.dshHome,
      // stdout belongs to the ACP protocol; keep diagnostics quiet by default.
      DSH_TELEMETRY_DISABLED: options.env?.DSH_TELEMETRY_DISABLED ?? '1',
    },
  })
}