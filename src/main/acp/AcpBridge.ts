/**
 * Minimal ACP bridge over a spawned `dsh --profile acp` child.
 *
 * First phase stays deliberately thin: one connection, a session builder per
 * task, and a notification tap. Task orchestration lives in TaskService later.
 */
import type { ChildProcess } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { spawnDsh, type LaunchOptions } from './DshLauncher.ts'

export { decodeModelValue, encodeModelValue } from './modelControl.ts'

export interface BridgeOptions extends LaunchOptions {
  /** Called for every session/update notification the agent emits. */
  onUpdate?: (notification: acp.SessionNotification) => void
  /** Called when the agent asks the human to approve a tool call. */
  onPermission?: (
    params: acp.RequestPermissionRequest,
  ) => Promise<acp.RequestPermissionResponse>
  /**
   * Called when the child exits or errors. `expected` is true when we ended it
   * ourselves (dispose), so the caller can stay quiet about a routine shutdown.
   */
  onExit?: (info: {
    code: number | null
    signal: NodeJS.Signals | null
    stderr: string
    expected: boolean
  }) => void
}

export interface OpenSession {
  sessionId: string
  response: acp.NewSessionResponse
  /** Accepts plain text or pre-built ACP content blocks (text/image/resource_link). */
  prompt: (content: string | acp.ContentBlock[]) => Promise<acp.PromptResponse>
  nextUpdate: () => Promise<acp.ActiveSessionMessage>
  cancel: () => Promise<void>
  setModel: (value: string) => Promise<acp.SetSessionConfigOptionResponse>
  setReasoningEffort: (value: string) => Promise<acp.SetSessionConfigOptionResponse>
  dispose: () => void
}

/**
 * Owns one DSH child process and the ACP connection to it.
 *
 * `connect()` must be called once; `openSession()` can be called afterwards for
 * each task. `dispose()` reaps the child.
 */
export class AcpBridge {
  private child: ChildProcess | null = null
  private ctx: acp.ClientContext | null = null
  private stderr = ''
  private closed = false
  private disposing = false
  private releaseLifetime: (() => void) | null = null
  readonly options: BridgeOptions

  constructor(options: BridgeOptions) {
    this.options = options
  }

  async connect(): Promise<acp.InitializeResponse> {
    if (this.child || this.closed) throw new Error('AcpBridge 已连接或已关闭')

    const child = spawnDsh(this.options)
    this.child = child
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-8000)
    })
    child.on('exit', (code, signal) => {
      this.closed = true
      // Unblock connectWith so the pending lifetime promise settles.
      this.releaseLifetime?.()
      this.options.onExit?.({ code, signal, stderr: this.stderr, expected: this.disposing })
    })

    if (!child.stdin || !child.stdout) throw new Error('DSH 子进程缺少 stdio 管道')
    const input = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>
    const output = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
    const stream = acp.ndJsonStream(input, output)

    // The connection only lives as long as the connectWith callback is pending,
    // so we hold it open on a lifetime promise released by dispose()/child exit.
    const lifetime = new Promise<void>((resolve) => {
      this.releaseLifetime = resolve
    })

    let initResult: acp.InitializeResponse | null = null
    let initError: unknown = null
    const handshake = new Promise<void>((resolve, reject) => {
      acp
        .client({ name: 'ocean-harness-workstation' })
        .onRequest(acp.methods.client.session.requestPermission, async (reqCtx) => {
          if (!this.options.onPermission) {
            return {
              outcome: { outcome: 'selected', optionId: 'reject-once' },
            } satisfies acp.RequestPermissionResponse
          }
          return this.options.onPermission(reqCtx.params)
        })
        .onNotification(acp.methods.client.session.update, (reqCtx) => {
          this.options.onUpdate?.(reqCtx.params)
        })
        .connectWith(stream, async (ctx) => {
          this.ctx = ctx
          try {
            initResult = await ctx.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
              clientCapabilities: {},
            })
            resolve()
          } catch (error) {
            initError = error
            reject(error)
            return
          }
          await lifetime
        })
        .catch((error: unknown) => {
          if (!initError) reject(error)
        })
    })

    await handshake
    if (initError) throw initError
    if (!initResult) throw new Error('ACP initialize 未返回结果')
    return initResult
  }

  async openSession(request: acp.NewSessionRequest): Promise<OpenSession> {
    const ctx = this.requireCtx()
    const active = await ctx.buildSession(request).start()
    const sessionId = active.sessionId

    return {
      sessionId,
      response: active.newSessionResponse,
      prompt: (content) => active.prompt(content),
      nextUpdate: () => active.nextUpdate(),
      cancel: async () => {
        await ctx.notify(acp.methods.agent.session.cancel, { sessionId })
      },
      setModel: (value) =>
        ctx.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'model',
          value,
        }),
      setReasoningEffort: (value) =>
        ctx.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'reasoning_effort',
          value,
        }),
      dispose: () => active.dispose(),
    }
  }

  /**
   * Reattach to a persisted session so work can continue where it stopped.
   *
   * Updates for a resumed session still arrive through the bridge-level
   * `onUpdate` tap, so callers drive it with `prompt` + `waitForIdle` rather
   * than a per-session update queue. Returns the session id on success.
   */
  async resumeSession(request: {
    sessionId: string;
    cwd: string;
    mcpServers?: unknown[];
  }): Promise<{ sessionId: string; configOptions: unknown[] }> {
    const ctx = this.requireCtx()
    const response = (await ctx.request(acp.methods.agent.session.resume, request)) as {
      sessionId?: string
      configOptions?: unknown[]
    }
    return {
      sessionId: response.sessionId ?? request.sessionId,
      configOptions: response.configOptions ?? [],
    }
  }

  /**
   * Wrap a resumed session id in the same handle shape as a fresh one.
   * Updates still flow through the bridge-level tap; `nextUpdate` is a no-op
   * poll that resolves on stop so callers can await the turn uniformly.
   */
  async attachResumed(request: { sessionId: string; cwd: string }): Promise<OpenSession> {
    const ctx = this.requireCtx()
    const sessionId = request.sessionId
    const emptyResponse = { sessionId, configOptions: [] } as unknown as acp.NewSessionResponse
    return {
      sessionId,
      response: emptyResponse,
      prompt: (content) =>
        ctx.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
        }),
      nextUpdate: () =>
        new Promise((resolve) => {
          const timer = setTimeout(
            () => resolve({ kind: 'stop', stopReason: 'unknown', response: { stopReason: 'unknown' } } as never),
            60_000,
          )
          timer.unref?.()
        }),
      cancel: () => ctx.notify(acp.methods.agent.session.cancel, { sessionId }),
      setModel: (value) =>
        ctx.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: 'model', value }),
      setReasoningEffort: (value) =>
        ctx.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: 'reasoning_effort', value }),
      dispose: () => undefined,
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.requireCtx().request(acp.methods.agent.session.close, { sessionId })
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    // We are ending the child on purpose; the exit callback uses this to skip
    // surfacing a routine shutdown as a failure.
    this.disposing = true
    this.releaseLifetime?.()
    const child = this.child
    this.child = null
    if (!child) return
    child.stdin?.end()
    setTimeout(() => {
      if (child.exitCode === null && !child.killed) child.kill('SIGTERM')
    }, 500).unref()
  }

  get stderrTail(): string {
    return this.stderr
  }

  private requireCtx(): acp.ClientContext {
    if (!this.ctx) throw new Error('AcpBridge 尚未连接，请先调用 connect()')
    return this.ctx
  }
}