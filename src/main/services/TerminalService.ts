/**
 * PTY-backed terminal sessions for the right-hand panel (image 3).
 *
 * Each session is a real shell (zsh/sh). Output is streamed to the renderer via
 * `evt:terminal`; input and resize come back over IPC. Node-pty's prebuilt
 * binary loads inside Electron on this build, so no rebuild is needed.
 */
import { spawn, type IPty } from 'node-pty'
import { homedir } from 'node:os'
import type { BrowserWindow } from 'electron'
import { broadcast } from '../ipc.ts'

interface Session {
  id: string
  pty: IPty
  buffer: string
}

const sessions = new Map<string, Session>()
let counter = 0

function shell(): string {
  if (process.platform === 'win32') return process.env.COMSPEC ?? 'powershell.exe'
  return process.env.SHELL ?? '/bin/zsh'
}

export function createTerminal(getWindow: () => BrowserWindow | null, cwd?: string): string {
  const id = `term${++counter}`
  // GUI-launched Electron has no LANG in env; a C-locale shell makes zsh's
  // line editor echo multibyte input as <0xNN> placeholders.
  const env = {
    ...process.env,
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    LC_CTYPE: process.env.LC_CTYPE ?? 'en_US.UTF-8',
  } as Record<string, string>
  const pty = spawn(shell(), [], {
    name: 'xterm-256color',
    cols: 100,
    rows: 30,
    cwd: cwd && cwd.length > 0 ? cwd : homedir(),
    env,
  })
  const session: Session = { id, pty, buffer: '' }

  pty.onData((data) => {
    // Keep a bounded replay buffer so a late-mounting view can catch up.
    session.buffer = (session.buffer + data).slice(-64_000)
    broadcast(getWindow(), 'evt:terminal', { id, data })
  })
  pty.onExit(() => {
    sessions.delete(id)
    broadcast(getWindow(), 'evt:terminal', { id, data: '', exited: true })
  })

  sessions.set(id, session)
  return id
}

export function terminalBuffer(id: string): string {
  return sessions.get(id)?.buffer ?? ''
}

export function writeTerminal(id: string, data: string): void {
  sessions.get(id)?.pty.write(data)
}

export function resizeTerminal(id: string, cols: number, rows: number): void {
  const session = sessions.get(id)
  if (!session) return
  try {
    session.pty.resize(Math.max(2, cols), Math.max(2, rows))
  } catch {
    /* pty may already be gone */
  }
}

export function closeTerminal(id: string): void {
  const session = sessions.get(id)
  if (!session) return
  try {
    session.pty.kill()
  } catch {
    /* already dead */
  }
  sessions.delete(id)
}

export function closeAllTerminals(): void {
  for (const id of [...sessions.keys()]) closeTerminal(id)
}
