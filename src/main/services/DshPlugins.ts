/**
 * Inspect and modify the DSH profile the workstation boots (`acp`).
 *
 * A plugin is an entry in the profile manifest's own `dependencies`; install and
 * removal are delegated to `dsh plugin`, which forwards to pnpm inside the
 * profile directory. Bundles ship with the installation and cannot be removed.
 * Nothing here touches `workstation.patch.yml` — that file is regenerated on
 * every task start and must stay free of plugin wiring.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join } from 'node:path'
import type { DshPluginInfo, PluginInstallProgress } from '../../shared/types.ts'
import { DSH_ENTRY, findSystemNode } from '../acp/DshLauncher.ts'
import { BOOT_BUNDLE_LABELS, BOOT_BUNDLES, bundleMeta, readmeDoc } from './DshCatalog.ts'
import { clearStaleRunLock, killProcessTree } from './PluginRunLock.ts'
import { PnpmInstallProgressReader, nameFromSpec } from './PluginInstallProgress.ts'

export const PLUGIN_PROFILE = 'acp'

/** Package names we are willing to hand to pnpm, so a crafted name cannot become a flag. */
const SAFE_PACKAGE = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i

/** npm spec (`name@version`) or pinned git spec (`git+<url>.git#<sha>[&path:/dir]`). */
const NPM_INSTALL_SPEC = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*@[0-9][\w.+-]*$/i
const GIT_INSTALL_SPEC = /^git\+https:\/\/[^\s#]+\.git#[0-9a-f]{40}(&path:\/[^\s]+)?$/

export function profileDir(dshHome: string): string {
  return join(dshHome, 'profiles', PLUGIN_PROFILE)
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function installedManifest(dir: string, name: string): Record<string, unknown> | null {
  return readJson(join(dir, 'node_modules', name, 'package.json'))
}

/** The `dsh.profile.bundles` list the profile currently selects (boot order). */
export function readProfileBundles(dshHome: string): string[] {
  const manifest = readJson(join(profileDir(dshHome), 'package.json'))
  const bundles = (manifest?.dsh as { profile?: { bundles?: unknown } } | undefined)?.profile?.bundles
  return Array.isArray(bundles) ? bundles.filter((entry): entry is string => typeof entry === 'string') : []
}

/**
 * Names in `dsh.profile.bundles` that resolve to nothing: not a profile
 * dependency and not a bundle shipped with the dsh install.
 *
 * `dsh plugin remove` normally drops the name from bundles too, but a plugin
 * removed outside that path (a hand-edited manifest, a failed pnpm run, an
 * older dsh) leaves the name behind. dsh itself skips such bundles at boot, so
 * they are inert — but the installed list used to show them as an enabled
 * tool plugin nothing could turn off, and the store marked them installed.
 */
export function orphanBundles(dshHome: string, scopeDir: string): string[] {
  const manifest = readJson(join(profileDir(dshHome), 'package.json'))
  if (!manifest) return []
  const profile = manifest.dsh as { profile?: { bundles?: unknown } } | undefined
  const bundles = Array.isArray(profile?.profile?.bundles)
    ? profile.profile.bundles.filter((entry): entry is string => typeof entry === 'string')
    : []
  const dependencies = (manifest.dependencies ?? {}) as Record<string, unknown>
  return bundles.filter((name) => {
    if (name in dependencies) return false
    return !existsSync(join(scopeDir, name.slice(name.lastIndexOf('/') + 1), 'package.json'))
  })
}

/**
 * Drop the given names from `dsh.profile.bundles`, preserving order. Returns
 * whether the manifest changed, so a caller can skip the write.
 */
export function pruneProfileBundles(dshHome: string, names: readonly string[]): boolean {
  if (names.length === 0) return false
  const current = readProfileBundles(dshHome)
  const drop = new Set(names)
  const next = current.filter((name) => !drop.has(name))
  if (next.length === current.length) return false
  writeProfileBundles(dshHome, next)
  return true
}

/**
 * Replace `dsh.profile.bundles` in the profile manifest, keeping every other
 * field. Written atomically (temp + rename) so a crash cannot truncate the file.
 */
export function writeProfileBundles(dshHome: string, bundles: string[]): void {
  const dir = profileDir(dshHome)
  const path = join(dir, 'package.json')
  const manifest = readJson(path)
  if (!manifest) throw new Error(`无法读取 profile 清单: ${path}`)
  const dsh = (manifest.dsh ?? {}) as Record<string, unknown>
  const profile = (dsh.profile ?? {}) as Record<string, unknown>
  const next = { ...manifest, dsh: { ...dsh, profile: { ...profile, bundles } } }
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(tmp, path)
}

/** Bundles then plugins, each sorted; bundles report no version (they ship with dsh). */
export function listPlugins(dshHome: string, scopeDir?: string): DshPluginInfo[] {
  const dir = profileDir(dshHome)
  const manifest = readJson(join(dir, 'package.json'))
  if (!manifest) return []

  const profile = manifest.dsh as { profile?: { bundles?: unknown } } | undefined
  const bundles = Array.isArray(profile?.profile?.bundles)
    ? (profile.profile.bundles.filter((entry): entry is string => typeof entry === 'string'))
    : []
  const dependencies = (manifest.dependencies ?? {}) as Record<string, unknown>

  const rows: DshPluginInfo[] = []
  for (const name of bundles) {
    // A third-party plugin is both a profile dependency and an enabled bundle;
    // its package (and metadata) live in the profile, not the dsh install scope.
    if (name in dependencies) continue
    // Bundles live in the dsh install scope, not the profile's node_modules.
    const bundleDir = scopeDir ? join(scopeDir, name.slice(name.lastIndexOf('/') + 1)) : null
    const pkg = bundleDir ? readJson(join(bundleDir, 'package.json')) : null
    // A name whose package is gone from the install scope is an orphan left by
    // an out-of-band removal; dsh skips it at boot too, so showing it as
    // enabled would be a lie. Only judged when a scope was supplied.
    if (scopeDir && !pkg) continue
    const meta = bundleDir ? bundleMeta(bundleDir) : { title: null, description: null, detail: null }
    rows.push({
      name,
      spec: null,
      version: null,
      description: meta.description ?? (typeof pkg?.description === 'string' ? pkg.description : null),
      title: BOOT_BUNDLE_LABELS[name] ?? meta.title,
      detail: meta.detail,
      kind: 'bundle',
      removable: false,
      essential: BOOT_BUNDLES.includes(name),
    })
  }
  for (const name of Object.keys(dependencies)) {
    const spec = typeof dependencies[name] === 'string' ? (dependencies[name] as string) : null
    const pkgDir = join(dir, 'node_modules', name)
    const pkg = installedManifest(dir, name)
    // Third-party packages usually ship no locale/, so their README is the detail.
    const meta = bundleMeta(pkgDir)
    rows.push({
      name,
      spec,
      version: typeof pkg?.version === 'string' ? pkg.version : null,
      description: meta.description ?? (typeof pkg?.description === 'string' ? pkg.description : null),
      title: meta.title,
      detail: readmeDoc(pkgDir) ?? meta.detail,
      kind: 'plugin',
      removable: true,
      essential: false,
    })
  }
  return rows
}

/** PATH for the child: the system Node's dir plus the usual package-manager homes. */
function childPath(nodeDir: string): string {
  const parts = [nodeDir, '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? ''].filter(Boolean)
  return parts.join(delimiter)
}

export interface PluginCommandResult {
  ok: boolean
  /** Combined stdout/stderr tail, for the UI to show on failure. */
  output: string
}

/**
 * Run `dsh plugin <args>` (forwarded to pnpm in the profile) and collect output.
 * Shared by install and remove so both use the same node/PATH resolution.
 */
async function runPluginCommand(
  dshHome: string,
  args: string[],
  nodePath: string | undefined,
  timeoutMs: number,
  timeoutLabel: string,
  onOutput?: (chunk: string) => void,
): Promise<PluginCommandResult> {
  // A settings override may point at a specific node binary; otherwise use PATH.
  const bin = nodePath && existsSync(nodePath) ? nodePath : findSystemNode()
  if (!bin || !existsSync(bin)) throw new Error('未找到可用的 Node（需 >= 24.9），无法运行 dsh plugin')
  const dir = profileDir(dshHome)
  // A record left by an operation that died mid-pnpm blocks every later run;
  // clear it when it provably names this profile's orphaned pnpm.
  await clearStaleRunLock(dir)
  // Own process group so a timeout can kill pnpm and its lifecycle scripts too,
  // instead of orphaning them with the profile run record still pointing at them.
  const grouped = process.platform !== 'win32'

  return await new Promise<PluginCommandResult>((resolve, reject) => {
    const child = spawn(bin, [DSH_ENTRY, 'plugin', '--profile', PLUGIN_PROFILE, ...args], {
      cwd: dir,
      env: { ...process.env, DSH_HOME: dshHome, PATH: childPath(dirname(bin)) },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: grouped,
    })

    let output = ''
    const collect = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      output = (output + text).slice(-8000)
      onOutput?.(text)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)

    const abortTree = (): void => {
      if (child.pid !== undefined) killProcessTree(child.pid, grouped)
    }
    // Quitting the app mid-install must not leave the tree behind either.
    const killOnExit = (): void => {
      if (child.exitCode === null) abortTree()
    }
    process.once('exit', killOnExit)

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      abortTree()
      reject(new Error(`${timeoutLabel}超时（${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)
    timer.unref?.()

    child.on('error', (error) => {
      clearTimeout(timer)
      process.removeListener('exit', killOnExit)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      process.removeListener('exit', killOnExit)
      if (timedOut) return
      resolve({ ok: code === 0, output: output.trim() })
    })
  })
}

/**
 * Remove a plugin by editing the profile manifest through pnpm. Only profile
 * dependencies are removable; bundles are rejected before anything runs.
 */
export async function removePlugin(
  dshHome: string,
  name: string,
  nodePath?: string,
  timeoutMs = 180_000,
): Promise<PluginCommandResult> {
  if (!SAFE_PACKAGE.test(name)) throw new Error(`非法插件名: ${name}`)
  if (!listPlugins(dshHome).some((row) => row.name === name && row.removable)) {
    throw new Error(`只能卸载已安装的插件: ${name}`)
  }
  return await runPluginCommand(dshHome, ['remove', name], nodePath, timeoutMs, '卸载')
}

const NPM_REGISTRY = (process.env.npm_config_registry || 'https://registry.npmjs.org').replace(/\/+$/, '')

function requireFromDsh<T>(id: string): T {
  const loader = createRequire(DSH_ENTRY)
  return loader(id) as T
}

let compatibilityEvaluator: ((manifest: Record<string, unknown>) => unknown) | null | undefined

/**
 * dsh's own compatibility gate (it rejects plugins whose engines.dsh or
 * @deepseek-ai/dsh* peer ranges do not match the running dsh before pnpm
 * runs). Reuse the exact evaluator rather than restating its rules.
 */
function isCompatibleWithRuntime(manifest: Record<string, unknown>): boolean {
  if (compatibilityEvaluator === undefined) {
    try {
      const mod = requireFromDsh<{ evaluatePluginCompatibility?: (m: Record<string, unknown>) => unknown }>(
        '@deepseek-ai/dsh-app-boot',
      )
      compatibilityEvaluator = typeof mod.evaluatePluginCompatibility === 'function' ? mod.evaluatePluginCompatibility : null
    } catch {
      compatibilityEvaluator = null
    }
  }
  if (!compatibilityEvaluator) return true
  return compatibilityEvaluator(manifest) === undefined
}

let semverImpl: { rcompare(a: string, b: string): number; valid(v: string): string | null } | null | undefined

function semver(): { rcompare(a: string, b: string): number; valid(v: string): string | null } | null {
  if (semverImpl === undefined) {
    try {
      semverImpl = requireFromDsh('semver')
    } catch {
      semverImpl = null
    }
  }
  return semverImpl ?? null
}

/** `git+<url>.git#<sha>&path:/dir` is a monorepo sub-package. */
function isMonorepoGitSpec(spec: string): boolean {
  return GIT_INSTALL_SPEC.test(spec) && spec.includes('&path:/')
}

export interface IndexedNpmRelease {
  /** npm spec to install, e.g. `@scope/name@0.2.2-rc.5`. */
  spec: string
  version: string
  /** True when the index's newest version was incompatible and an older one was chosen. */
  downgraded: boolean
}

/**
 * A monorepo package's git source declares its sibling dependencies with the
 * `workspace:` protocol, which pnpm does not rewrite when installing from git
 * — it then fails with ERR_PNPM_WORKSPACE_PKG_NOT_FOUND because the profile's
 * workspace has none of those packages. The same package published to npm has
 * concrete versions, so use `name@version` when it exists on npm.
 *
 * The index's newest version may target a newer dsh than the one installed
 * (dsh refuses it at install time), so fall back to the newest npm version
 * that passes dsh's compatibility check.
 */
export async function resolveNpmRelease(
  spec: string,
  meta?: { name?: string; version?: string },
  fetchImpl: typeof fetch = fetch,
  isCompatible: (manifest: Record<string, unknown>) => boolean = isCompatibleWithRuntime,
): Promise<IndexedNpmRelease | null> {
  if (!isMonorepoGitSpec(spec)) return null
  const name = meta?.name
  const version = meta?.version
  if (!name || !version || !SAFE_PACKAGE.test(name) || !/^[0-9][\w.+-]*$/.test(version)) return null
  const url = `${NPM_REGISTRY}/${encodeURIComponent(name)}`
  let packument: { versions?: Record<string, unknown> }
  try {
    const response = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return null
    packument = (await response.json()) as { versions?: Record<string, unknown> }
  } catch {
    return null
  }
  const versions = packument.versions
  if (!versions || typeof versions !== 'object') return null

  const manifestOf = (key: string): Record<string, unknown> | null => {
    const value = versions[key]
    return value && typeof value === 'object' ? { name, version: key, ...(value as Record<string, unknown>) } : null
  }
  const newest = manifestOf(version)
  if (newest && isCompatible(newest)) {
    return { spec: `${name}@${version}`, version, downgraded: false }
  }

  const cmp = semver()
  let keys = Object.keys(versions).filter((key) => /^[0-9][\w.+-]*$/.test(key))
  if (cmp) keys = keys.filter((key) => cmp.valid(key) !== null).sort((a, b) => cmp.rcompare(a, b))
  else keys = keys.reverse()
  for (const key of keys) {
    if (key === version) continue
    const manifest = manifestOf(key)
    if (manifest && isCompatible(manifest)) {
      return { spec: `${name}@${key}`, version: key, downgraded: true }
    }
  }
  return null
}

export interface InstallPluginMeta {
  /** Package name from the community index, used to probe npm for a monorepo spec. */
  name?: string
  version?: string
}

/**
 * Install a third-party plugin from a community index. The spec is either
 * `name@version` (npm) or a pinned `git+<url>.git#<commit>` URL; both are
 * validated so a crafted index cannot smuggle pnpm flags.
 *
 * A git monorepo sub-package is swapped for an npm release when one exists
 * (see resolveNpmRelease); progress events keep the original `spec` so the
 * UI's pending row still matches the entry the user clicked.
 *
 * With an `onProgress` sink the command switches to pnpm's ndjson reporter and
 * each visible milestone is pushed as a `PluginInstallProgress` (see
 * PluginInstallProgress.ts). The final event is always `done` or `failed`.
 */
export async function installPlugin(
  dshHome: string,
  spec: string,
  nodePath?: string,
  timeoutMs = 300_000,
  onProgress?: (progress: PluginInstallProgress) => void,
  meta?: InstallPluginMeta,
): Promise<PluginCommandResult & { errorSummary?: string }> {
  const isNpm = NPM_INSTALL_SPEC.test(spec)
  const isGit = GIT_INSTALL_SPEC.test(spec)
  if (!isNpm && !isGit) throw new Error(`非法安装来源: ${spec}`)

  let effectiveSpec = spec
  let notice: string | null = null
  if (isGit) {
    const release = await resolveNpmRelease(spec, meta)
    if (release) {
      effectiveSpec = release.spec
      notice = release.downgraded
        ? `该插件来自 monorepo 源码，已改用兼容当前 dsh 的 npm 版本 ${release.version} 安装…`
        : '该插件来自 monorepo 源码，改用 npm 发布版本安装…'
    }
  }

  if (!onProgress) {
    return await runPluginCommand(dshHome, ['add', effectiveSpec], nodePath, timeoutMs, '安装')
  }

  const reader = new PnpmInstallProgressReader(spec, meta?.name)
  onProgress({
    name: meta?.name ?? nameFromSpec(spec),
    spec,
    phase: 'resolving',
    percent: 0,
    message: notice ?? '准备安装…',
  })
  try {
    const result = await runPluginCommand(
      dshHome,
      ['add', '--reporter=ndjson', effectiveSpec],
      nodePath,
      timeoutMs,
      '安装',
      (chunk) => {
        const snapshot = reader.push(chunk)
        if (snapshot) onProgress(snapshot)
      },
    )
    const final = reader.finish(result.ok, result.output)
    onProgress(final)
    return { ...result, errorSummary: result.ok ? undefined : final.message }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    onProgress(reader.finish(false, message))
    throw error
  }
}
