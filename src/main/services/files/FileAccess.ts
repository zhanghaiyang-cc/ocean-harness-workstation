/**
 * Allowlist for everything the file pane and the `oh-file://` protocol may read.
 *
 * Roots come from two places: every workspace's source folders (the whole
 * subtree is browsable) and individually registered deliverables (a file the
 * agent declared from `/tmp` or Downloads, which must open without widening
 * the directory allowlist to those roots).
 *
 * The allowlist is deliberately process-wide: a detached window can outlive
 * the session that opened it, and the protocol has no session to ask. What a
 * tree *shows* is a separate question the renderer answers from the session's
 * own workspace folders and timeline, so files never leak between sessions.
 */
import type { FileAllow } from './FileService.ts'

export class FileAccess {
  private extraFiles = new Set<string>()

  /** Register a file the agent delivered outside every workspace folder. */
  allowFile(path: string): void {
    this.extraFiles.add(path)
  }

  allow(workspaceFolders: string[]): FileAllow {
    return { dirs: workspaceFolders, files: [...this.extraFiles] }
  }
}
