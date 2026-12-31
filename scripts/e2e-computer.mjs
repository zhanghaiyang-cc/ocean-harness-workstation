// Real DSH + ACP + MCP + relay. No external model requests or native input.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpBridge, encodeModelValue } from '../src/main/acp/AcpBridge.ts'
import { imageBlocks } from '../src/shared/toolContent.ts'
import { registerComputerTools } from '../src/main/services/ComputerTools.ts'
import { ComputerService } from '../src/main/services/ComputerService.ts'
import { PaneBridge } from '../src/main/services/PaneBridge.ts'
import { computerOptions } from '../src/main/services/ComputerPerformance.ts'
import { LocalRelayProxy } from '../src/main/services/LocalRelayProxy.ts'
import { writePatch, renderContextGuardPatch } from '../src/main/services/DshHome.ts'
import { ensureContextGuardPlugin, DEFAULT_CONTEXT_GUARD } from '../src/main/services/ContextGuardPlugin.ts'
import { StreamBridge } from '../src/main/services/StreamBridge.ts'

const home = mkdtempSync(join(tmpdir(), 'oh-cu-'))
const computer = new PaneBridge('computer')
const stream = new StreamBridge()
const image = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAANklEQVRIie3WuQkAQAwDwem/aV0VhgsWnAuMnsWOTwJ6kVy0gqaqWG2qwVmTKaoQeAkdfUzXDzpL/C66vH+aAAAAAElFTkSuQmCC',
}
const timings = []
const requests = []
const relay = new LocalRelayProxy({
  onTiming: (_, timing) => timings.push(timing),
  getBaseUrl: () => 'http://unused.invalid',
  client: {
    async backendRequest(_url, _path, { body, headers }) {
      assert.equal(headers['x-oh-cu-step'], undefined)
      const req = JSON.parse(body)
      const main = req.tools?.some((t) => t.function.name === 'mcp__computer__screenshot')
      if (main) requests.push(req.messages)
      const i = requests.length
      const call = main && i <= 3
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_' + i,
                type: 'function',
                function: {
                  name: 'mcp__computer__screenshot',
                  arguments: JSON.stringify({ appHandle: 'test', windowId: 1 }),
                },
              },
            ],
          }
        : { role: 'assistant', content: 'ok' }
      const chunks = [delta, {}].map(
        (item, k) =>
          'data: ' +
          JSON.stringify({
            id: 'chatcmpl-fake-' + i,
            object: 'chat.completion.chunk',
            model: 'fake-model',
            created: 100,
            choices: [{ index: 0, delta: item, finish_reason: k === 0 ? null : call ? 'tool_calls' : 'stop' }],
          }) +
          '\n\n',
      )
      return new Response(chunks.join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  },
})
let bridge
const timer = setTimeout(() => {
  console.error('ACP timed out', bridge?.stderrTail)
  bridge?.dispose()
}, 45000)
try {
  await Promise.all([relay.start(), computer.start(), stream.start()])
  const service = new ComputerService({ reason: 'fixture' })
  const windows = [
    { windowId: 2, bounds: { x: 40, y: 30, width: 120, height: 80 }, isOnScreen: true },
    { windowId: 1, bounds: { x: 10, y: 10, width: 400, height: 300 }, isOnScreen: true },
  ]
  service.call = async (_, method, args) => {
    if (method === 'listWindows') return windows
    assert.equal(method, 'screenshot')
    return { ...windows.find((w) => w.windowId === args.windowId), data: image.data }
  }
  const decoded = {
    isEmpty: () => false,
    getSize: () => ({ width: 32, height: 32 }),
    resize: () => decoded,
    toBitmap: () => Buffer.alloc(64 * 64 * 4),
  }
  registerComputerTools(computer, { service, overlay: { mark() {} }, decode: () => decoded })
  const provider = {
    id: 'fake',
    apiKeyEnv: 'FAKE_KEY',
    api: 'openai-completions',
    baseURL: relay.baseUrl(),
    models: ['fake-model'],
    visionModels: ['fake-model'],
  }
  const patch = writePatch(home, {
    providers: [provider],
    general: { computerControl: true },
    defaultModel: { provider: 'fake', model: 'fake-model' },
  })
  const guard = join(home, 'context.patch.yml')
  writeFileSync(
    guard,
    renderContextGuardPatch(
      ensureContextGuardPlugin(home),
      { url: stream.urlFor(), token: stream.mintToken('test') },
      DEFAULT_CONTEXT_GUARD,
    ),
  )
  bridge = new AcpBridge({
    dshHome: home,
    patches: [patch, guard],
    env: { OH_CU_RELAY: relay.baseUrl(), FAKE_KEY: relay.token(), DSH_PERMISSION_MODE: 'danger-full-access' },
  })
  await bridge.connect()
  const session = await bridge.openSession({
    cwd: home,
    mcpServers: [computer.mcpServerEntry(computer.mintToken('test'))],
  })
  await session.setModel(encodeModelValue('fake', 'fake-model'))
  session.prompt([{ type: 'text', text: 'check window observations' }, image])
  const imagesPerResult = []
  for (;;) {
    const msg = await session.nextUpdate()
    if (msg.kind === 'stop') break
    if (msg.update.sessionUpdate === 'tool_call_update' && msg.update.status === 'completed') {
      imagesPerResult.push(imageBlocks(msg.update.content).length)
    }
  }
  const perShot = computerOptions().panels ? 2 : 1
  assert.deepEqual(imagesPerResult, [perShot, perShot, perShot])
  const counts = requests.map(
    (msgs) => msgs.flatMap((m) => m.content).filter((b) => b?.type === 'image_url').length,
  )
  console.log(
    'Request image counts',
    counts,
    'Omitted by step',
    timings.map((t) => [t.step, t.removedImages]),
  )
  const original = [0, 1, 2, 3].map((n) => 1 + n * perShot)
  const expected = original.map((n) => Math.min(n, 1 + computerOptions().keep))
  assert.deepEqual(counts, expected)
  assert.deepEqual(
    timings.map((t) => t.removedImages),
    original.map((n, i) => n - expected[i]),
  )
  assert.ok(timings.every((t) => t.firstByteAt >= t.forwardedAt))
  assert.ok(
    requests.every((messages) =>
      messages.some(
        (m) =>
          m.role === 'user' &&
          Array.isArray(m.content) &&
          m.content.some((b) => b.text?.includes('check window observations')) &&
          m.content.some((b) => b.type === 'image_url'),
      ),
    ),
  )
} catch (error) {
  console.error(
    bridge?.stderrTail?.slice(-1200),
    requests
      .at(-1)
      ?.filter((m) => m.role === 'tool')
      .map((m) => m.content.slice(0, 180)),
  )
  throw error
} finally {
  clearTimeout(timer)
  bridge?.dispose()
  await Promise.all([stream.stop(), computer.stop(), relay.stop()])
  rmSync(home, { recursive: true, force: true, maxRetries: 4 })
}
