/**
 * Default workspace: a fixed, user-visible folder that holds artifacts with
 * nothing to do with the current project (documents, research, generated
 * images and videos). Sessions that pick no workspace also run here, so the
 * agent never scatters files across the home directory or a random cwd.
 *
 * Lives in the main process: it touches the filesystem and Node builtins.
 */
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Folder created under the user's home when no custom root is configured. */
export const DEFAULT_WORKSPACE_DIR_NAME = 'OceanHarness'

/** Sub-folders artifacts are sorted into; the prompt below names them. */
export const WORKSPACE_CATEGORIES = ['documents', 'research', 'images', 'videos'] as const

/**
 * Resolve the effective default workspace root. An empty setting falls back to
 * `~/OceanHarness`; `~` is expanded and relative input is made absolute.
 */
export function resolveDefaultWorkspaceRoot(configured?: string, home = homedir()): string {
  const raw = (configured ?? '').trim()
  if (!raw) return join(home, DEFAULT_WORKSPACE_DIR_NAME)
  if (raw === '~') return home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return resolve(home, raw.slice(2))
  return resolve(raw)
}

/**
 * Create the root and its category folders on demand. Idempotent: an existing
 * set of folders is left untouched.
 */
export function ensureDefaultWorkspace(root: string): string {
  mkdirSync(root, { recursive: true })
  for (const category of WORKSPACE_CATEGORIES) {
    mkdirSync(join(root, category), { recursive: true })
  }
  return root
}

/**
 * Rules injected into every session's system prompt so the model knows where
 * non-project artifacts belong. Paths are absolute so the model never has to
 * guess relative to its cwd.
 */
export function workspaceDisciplineText(root: string): string {
  return `文件落盘规范：凡是与当前项目无关的产物，一律保存到默认工作空间，不要写到桌面、下载目录、用户主目录或项目目录里的随机位置。默认工作空间的绝对路径是 ${root}，按产物类型存入对应子目录：
- 文档、报告、表格（.md/.docx/.pdf/.xlsx 等）：${join(root, 'documents')}
- 信息收集、搜索资料、网页存档：${join(root, 'research')}
- 图片（搜索下载或生成的图片）：${join(root, 'images')}
- 视频（生成或下载的视频）：${join(root, 'videos')}
子目录不存在时直接创建即可。与当前项目直接相关的代码和文件仍写在项目工作目录内，不要放进默认工作空间。`
}