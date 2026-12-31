import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerComputerTools } from '../src/main/services/ComputerTools.ts'
import { ComputerService } from '../src/main/services/ComputerService.ts'
import { compareFrames, panelCandidates, focusedInput } from '../src/main/services/ComputerObservation.ts'
import { computerOptions, limitComputerImages, stepTimings } from '../src/main/services/ComputerPerformance.ts'
import { ensureBudgetPlugin } from '../src/main/services/BudgetPlugin.ts'

const appHandle = 'test:app:1'
const main = { windowId: 770, bounds: { x: 10, y: 231, width: 834, height: 754 }, isOnScreen: true }
const popup = { windowId: 813, bounds: { x: 82, y: 274, width: 320, height: 300 }, isOnScreen: true }
const other = { windowId: 6444, bounds: { x: 770, y: 274, width: 700, height: 640 }, isOnScreen: true }
const desktop = { windowId: 29509, bounds: { x: 0, y: 0, width: 2240, height: 1260 }, isOnScreen: true }
const input = { appHandle, windowId: 770, x: 100, y: 100, text: 'demo' }
const meta = (r) => JSON.parse(r.content[0].text)
function fixture(overrides = {}) {
  const handlers = {}
  const calls = []
  const service = new ComputerService({ reason: 'test' })
  const obs = service.observation('test')
  obs.recordScreenshot(770, main.bounds, { width: 834, height: 754 })
  const state = {
    windows: [main, other, desktop],
    focusedWindowId: 770,
    tree: '- [2] AXTextField focused valueWritable=true',
    elements: [
      { elementId: '2', role: 'AXTextField', enabled: true, valueWritable: true, bounds: [80, 300, 200, 60] },
    ],
  }
  service.call = async (_, method, args) => {
    calls.push({ method, args })
    if (overrides[method]) return overrides[method](args, state)
    switch (method) {
      case 'getCapabilities':
        return { permissions: { accessibility: true, screenRecording: true }, sessionLocked: false }
      case 'getApp':
        return { appHandle, running: true, name: 'test' }
      case 'getState':
        return { ...state, windowId: args.windowId }
      case 'listWindows':
        return state.windows
      case 'screenshot':
        return {
          windowId: args.windowId,
          data: 'YWJj',
          bounds: state.windows.find((w) => w.windowId === args.windowId)?.bounds,
        }
      default:
        return { dispatched: true }
    }
  }
  const image = {
    isEmpty: () => false,
    getSize: () => ({ width: 834, height: 754 }),
    resize: () => image,
    toBitmap: () => Buffer.alloc(64 * 64 * 4),
  }
  registerComputerTools(
    {
      register: (def, fn) => {
        handlers[def.name] = fn
      },
    },
    {
      service,
      overlay: { mark() {} },
      decode: () => image,
      options: computerOptions({}),
    },
  )
  return {
    calls,
    state,
    obs,
    service,
    run: (name, args = input) => handlers[name](args, { taskId: 'test', audit() {} }),
  }
}

test('manual observation discovers a pre-existing search panel, keeps separate coordinates and avoids desktop capture', async () => {
  const f = fixture()
  f.state.windows.unshift(popup)
  const r = await f.run('screenshot')
  assert.equal(meta(r).panel.windowId, 813)
  assert.equal(r.content.length, 3)
  assert.deepEqual(
    f.calls.filter((c) => c.method === 'screenshot').map((c) => c.args.windowId),
    [770, 813],
  )
  assert.deepEqual(f.obs.frame(813).bounds, popup.bounds)
  const only = await f.run('screenshot', { ...input, includePanels: false })
  assert.equal(only.content.length, 2)
})
test('typing observes suggestions that appear asynchronously and never passes windowId to native keyboard', async () => {
  const f = fixture({
    typeText: (_, state) => {
      state.windows = [popup, main, other]
      return { dispatched: true }
    },
  })
  const r = await f.run('type_text')
  assert.equal(meta(r).panel.windowId, 813)
  assert.deepEqual(f.calls.find((c) => c.method === 'typeText').args, { appHandle, text: 'demo' })
  for (const name of ['press_key', 'paste_text']) {
    await f.run(name, { ...input, key: 'a', observeAfter: false })
    assert.equal(f.calls.at(-1).args.windowId, undefined)
  }
})
test('profile card may be partially outside the window and have a stale visibility flag', () => {
  const owner = { ...main, bounds: { x: 10, y: 583, width: 739, height: 408 } }
  const card = { windowId: 28752, bounds: { x: 595, y: 708, width: 328, height: 478 }, isOnScreen: false }
  assert.deepEqual(panelCandidates([owner, card], 770, [owner]), [card])
  assert.deepEqual(panelCandidates([owner, card], 770, [owner, card]), [])
})
test('ambiguous or transient panels stay candidates, without replaying the click', async () => {
  const f = fixture({
    click: (_, state) => {
      state.windows = [popup, { ...popup, windowId: 814 }, main]
      return { dispatched: true }
    },
  })
  const r = await f.run('click')
  assert.equal(meta(r).panelCandidates.length, 2)
  assert.equal(r.content.length, 2)
  assert.equal(f.calls.filter((c) => c.method === 'click').length, 1)
})
test('focus mismatch prevents dispatch, failed post-action capture cannot trigger another input', async () => {
  const f = fixture({
    screenshot: () => {
      throw Error('closed')
    },
  })
  f.state.focusedWindowId = 811
  assert.equal((await f.run('type_text')).isError, true)
  assert.equal(f.calls.length, 1)
  f.state.focusedWindowId = 770
  const r = await f.run('type_text')
  assert.equal(meta(r).observationFailed, true)
  assert.equal(meta(r).dispatched, true)
  assert.equal(f.calls.filter((c) => c.method === 'typeText').length, 1)
})
test('open_app checks permissions before activation and returns a focused image', async () => {
  const denied = fixture({ getCapabilities: () => ({ permissions: {} }) })
  assert.equal((await denied.run('open_app', { selector: 'Editor' })).isError, true)
  assert.ok(!denied.calls.some((c) => c.method === 'activate'))
  const f = fixture()
  const r = await f.run('open_app', { selector: 'Editor' })
  assert.equal(meta(r).appHandle, appHandle)
  assert.equal(meta(r).windowId, 770)
  assert.equal(r.content[1].type, 'image')
})
test('click_and_type rejects submit keys, stops on unsafe focus, accepts a matching editable field', async () => {
  const f = fixture()
  assert.equal((await f.run('click_and_type', { ...input, text: 'x\n' })).isError, true)
  assert.equal(f.calls.length, 0)
  assert.equal(meta(await f.run('click_and_type')).typed, true)
  f.state.tree = '- [2] AXTextField subrole=AXSecureTextField focused'
  assert.equal(meta(await f.run('click_and_type')).typed, false)
  assert.equal(f.calls.filter((c) => c.method === 'typeText').length, 1)
  assert.equal(
    focusedInput({ ...f.state, windowId: 770, tree: '- [2] AXTextField " focused "' }, 770, { x: 110, y: 331 }),
    false,
  )
})
test('cancel during compound action never opens a new helper or sends text', async () => {
  const f = fixture({
    click: () => {
      f.service.releaseTask('test')
      return { dispatched: true }
    },
  })
  await f.run('click_and_type')
  assert.ok(!f.calls.some((c) => c.method === 'typeText'))
})
test('progress measurement ignores a blinking cursor and changes outside the target region', () => {
  const a = Buffer.alloc(64 * 64 * 4),
    b = Buffer.from(a)
  b.fill(250, 0, 8)
  assert.equal(compareFrames(a, b), false)
  b.fill(250, 0, 64 * 4 * 12)
  assert.equal(compareFrames(a, b), true)
  assert.equal(compareFrames(a, b, { x: 0.5, y: 0.8 }), false)
})
test('guard allows progress, warns once then blocks the stalled region, preserves other tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cu-guard-'))
  try {
    const mod = await import(ensureBudgetPlugin(dir))
    const hooks = {}
    mod.apply(
      {
        on: (k, v) => {
          hooks[k] = v
        },
      },
      { url: 'http://127.0.0.1:9/stream', token: 't' },
    )
    const agent = {}
    const exec = {
      agent,
      name: 'mcp__computer__scroll',
      arguments: { ...input, deltaLinesY: -10, deltaLinesX: 0 },
    }
    const post = (changed, name = exec.name) =>
      hooks['tools/post-execute'](
        { ...exec, name },
        { isError: false, content: [{ text: JSON.stringify({ dispatched: true, screenChanged: changed }) }] },
        async () => ({}),
      )
    const step = () =>
      hooks['agent/pre-step']({ agent, messages: [], step: 10 }, async () => ({ kind: 'enter', messages: [] }))
    for (let i = 0; i < 10; i++) {
      await post(true)
      await post(true, 'mcp__computer__screenshot')
    }
    assert.equal((await step()).messages.length, 0)
    await post(false)
    await post(false)
    assert.match((await step()).messages[0].content[0].text, /停止滚动/)
    assert.equal((await step()).messages.length, 0)
    assert.equal((await hooks['tools/pre-execute'](exec, async () => ({ kind: 'allow' }))).kind, 'deny')
    await post(true, 'mcp__computer__screenshot')
    assert.equal((await hooks['tools/pre-execute'](exec, async () => ({ kind: 'allow' }))).kind, 'allow')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('image limits preserve user and non-computer tools, malformed envelopes and the source body', () => {
  const block = (n) => ({ type: 'image', source: { data: String(n) } })
  const messages = [
    {
      role: 'user',
      content: [block(1), { type: 'tool_result', content: [block(2), block(3), block(4), block(5)] }],
    },
  ]
  const raw = Buffer.from(JSON.stringify({ messages }))
  const r = limitComputerImages(raw, 'uctcc', 2)
  assert.equal(r.removed, 1)
  const out = JSON.parse(r.body).messages[0].content
  assert.deepEqual(out[0], block(1))
  assert.deepEqual(out[1].content.slice(1), [block(3), block(4), block(5)])
  assert.equal(limitComputerImages(raw, 'cccc', 2).body, raw)
  assert.equal(limitComputerImages(raw, 'ccccc', 2).body, raw)
  assert.equal(limitComputerImages(raw, 'uctcc', Infinity).body, raw)
  assert.deepEqual(JSON.parse(raw).messages, messages)
  assert.equal(computerOptions({ OH_CU_FAST: '0' }).observe, false)
})
test('trace links relay timings to the correct step and measures tools and first events separately', () => {
  const evt = (type, time, data) => ({ type, time, data: { turn: 2, step: 1, ...data } })
  const events = [
    evt('step/start', 1),
    evt('assistant/message', 110, { stream: [{ time0: 101 }], usage: { inputTokens: 12 } }),
    evt('tool/call', 112, { callId: 'a' }),
    evt('tool/result', 117, { message: { toolCallId: 'a' } }),
    evt('step/end', 120),
  ]
  const row = stepTimings(events, [
    { turn: 1, step: 1 },
    { turn: 2, step: 1 },
  ])[0]
  assert.equal(row.requests.length, 1)
  assert.equal(row.firstEventMs, 100)
  assert.equal(row.inputTokens, 12)
  assert.equal(row.toolMs, 5)
  assert.equal(row.elapsedMs, 119)
})

test('delayed menu is discovered after typing; closing it falls back to the main window', async () => {
  let calls = 0
  const f = fixture({
    listWindows: (_, state) => {
      if (++calls === 2) state.windows = [popup, main]
      return state.windows
    },
    click: (_, state) => {
      state.windows = [main]
      return { dispatched: true }
    },
  })
  const r = await f.run('type_text')
  assert.equal(meta(r).panel.windowId, 813)
  const after = await f.run('click', { appHandle, windowId: 813, x: 70, y: 130 })
  assert.equal(meta(after).windowId, 770)
  assert.equal(f.calls.filter((c) => c.method === 'click').length, 1)
})

test('failed popup capture keeps the main image, panel id and a warning', async () => {
  const f = fixture({
    screenshot: (args) => {
      if (args.windowId === 813) throw Error('panel closed')
      return { windowId: 770, data: 'YWJj', bounds: main.bounds }
    },
  })
  f.state.windows.unshift(popup)
  const result = await f.run('screenshot')
  assert.ok(meta(result).panelError)
  assert.equal(meta(result).panelCandidates[0].windowId, 813)
  assert.equal(result.content[1].type, 'image')
})

test('Responses API prunes only function output images and leaves ordinary inputs unchanged', () => {
  const block = (i) => ({ type: 'input_image', image_url: 'image' + i })
  const body = Buffer.from(
    JSON.stringify({
      input: [
        { role: 'user', content: [block(1)] },
        { type: 'function_call_output', output: [block(2), block(3), block(4)] },
      ],
    }),
  )
  const result = limitComputerImages(body, 'uccc', 2)
  assert.equal(result.removed, 1)
  const { input } = JSON.parse(result.body)
  assert.deepEqual(input[0].content, [block(1)])
  assert.equal(input[1].output[0].type, 'input_text')
})

test('a new focused suggestion panel stays paired with its main window; cache-only entries are ignored', async () => {
  const f = fixture({
    typeText: (_, state) => {
      state.windows = [{ ...popup, windowId: 999, cacheOnly: true }, popup, main]
      state.focusedWindowId = popup.windowId
      return { dispatched: true }
    },
  })
  const r = await f.run('type_text')
  assert.equal(meta(r).windowId, main.windowId)
  assert.equal(meta(r).panel.windowId, popup.windowId)
  assert.equal(meta(r).scope, 'window+panel')
})

test('interrupted steps retain request measurements without inventing an end time', () => {
  const step = { turn: 1, step: 2 }
  const [row] = stepTimings([{ type: 'step/start', time: 8, data: step }], [step, step])
  assert.equal(row.requests.length, 2)
  assert.equal(row.elapsedMs, null)
  assert.equal(row.firstEventMs, undefined)
})
