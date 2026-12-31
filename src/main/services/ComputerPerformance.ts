import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

// Restart-only rollout switches. A control run still collects the same timings.
export function computerOptions(env: NodeJS.ProcessEnv = process.env) {
  const enabled = env.OH_CU_FAST !== '0'
  return {
    observe: enabled && env.OH_CU_OBSERVE !== '0',
    panels: enabled && env.OH_CU_PANELS !== '0',
    combine: enabled && env.OH_CU_COMBINE !== '0',
    keep: !enabled || env.OH_CU_HISTORY === 'all' ? Infinity : env.OH_CU_HISTORY === '4' ? 4 : 2,
  }
}

export const CU_HEADER = 'x-oh-cu-step'
export const TIMINGS_FILE = 'computer-requests.jsonl'
export interface RequestTiming {
  turn: number
  step: number
  receivedAt: number
  forwardedAt: number
  headersAt?: number
  firstByteAt?: number
  status?: number
  originalBytes: number
  requestBytes: number
  imageCount: number
  removedImages: number
}

export function recordRequest(dir: string | null, timing: RequestTiming) {
  if (dir) appendFileSync(join(dir, TIMINGS_FILE), JSON.stringify(timing) + '\n', { mode: 0o600 })
}

// DSH freezes request history. Change only the local relay's outgoing copy.
// Match both the image order from DSH and the provider's tool-image envelope.
// An unfamiliar serialization, grouped result or missing image must fail open.
export function limitComputerImages(body: Buffer, mask: string, keep: number) {
  const unchanged = { body, removed: 0 }
  if (!/^[cut]+$/.test(mask) || mask.split('c').length - 1 <= keep) return unchanged
  try {
    const request = JSON.parse(body.toString('utf8'))
    const messages = request.messages ?? request.input
    if (!Array.isArray(messages)) return unchanged
    const candidates: { parts: unknown[]; index: number }[] = []
    let count = 0
    function visit(parts: unknown[], tool: boolean) {
      for (const [index, item] of parts.entries()) {
        const block = item as { type?: string; content?: unknown }
        if (block?.type === 'tool_result' && Array.isArray(block.content)) visit(block.content, true)
        if (block?.type !== 'image_url' && block?.type !== 'image' && block?.type !== 'input_image') continue
        const source = mask[count++]
        if (source === 'c' && tool) candidates.push({ parts, index })
      }
    }
    for (const [i, msg] of messages.entries()) {
      const parts = msg.type === 'function_call_output' ? msg.output : msg.content
      if (!Array.isArray(parts)) continue
      // pi-ai moves consecutive OpenAI tool images to a synthetic user message.
      const prev = messages[i - 1]
      const detached =
        msg.role === 'user' &&
        parts[0]?.text === 'Attached image(s) from tool result:' &&
        (prev?.role === 'tool' ||
          (prev?.role === 'assistant' &&
            prev.content === 'I have processed the tool results.' &&
            messages[i - 2]?.role === 'tool'))
      visit(parts, detached || msg.role === 'tool' || msg.type === 'function_call_output')
    }
    if (count !== mask.length || candidates.length !== mask.split('c').length - 1) return unchanged
    const removed = candidates.length - keep
    for (const { parts, index } of candidates.slice(0, removed)) {
      parts[index] = { type: request.input ? 'input_text' : 'text', text: '[旧窗口截图已省略，以最新观察为准]' }
    }
    return { body: Buffer.from(JSON.stringify(request)), removed }
  } catch {
    return unchanged
  }
}

// Export derived numbers only. Keep retries as separate requests on the same step.
export function stepTimings(events: Record<string, unknown>[], requests: Record<string, unknown>[]) {
  const byStep = new Map<string, Record<string, unknown>[]>()
  for (const request of requests) {
    const key = request.turn + ':' + request.step
    const list = byStep.get(key) ?? []
    list.push(request)
    byStep.set(key, list)
  }
  const rows: Array<{
    turn: number
    step: number
    start: number
    toolMs: number
    inputTokens?: number
    firstEventMs?: number
    elapsedMs: number | null
    requests: Record<string, unknown>[]
  }> = []
  const calls = new Map<string, number>()
  for (const event of events) {
    const data = event.data as
      | {
          turn: number
          step: number
          callId: string
          message?: { toolCallId?: string }
          usage?: { inputTokens: number }
          stream?: { time?: number; time0?: number }[]
        }
      | undefined
    const at = Number(event.time)
    if (!data || !Number.isFinite(at)) continue
    if (event.type === 'step/start') {
      calls.clear()
      rows.push({
        turn: data.turn,
        step: data.step,
        start: at,
        toolMs: 0,
        elapsedMs: null,
        requests: byStep.get(data.turn + ':' + data.step) ?? [],
      })
      continue
    }
    const row = rows.at(-1)
    if (!row || row.elapsedMs !== null) continue
    if (event.type === 'tool/call') calls.set(data.callId, at)
    if (event.type === 'tool/result') row.toolMs += at - (calls.get(data.message?.toolCallId ?? '') ?? at)
    if (event.type === 'assistant/message') {
      const first = data.stream?.[0]?.time ?? data.stream?.[0]?.time0
      row.inputTokens = data.usage?.inputTokens
      if (first !== undefined) row.firstEventMs = first - row.start
    }
    if (event.type === 'step/end') row.elapsedMs = at - row.start
  }
  return rows
}
