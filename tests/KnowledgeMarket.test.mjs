import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { KnowledgeMarket, KNOWLEDGE_SERVER_NAME, knowledgeToolName, renderKnowledgePrompt } from '../src/main/services/KnowledgeMarket.ts'

test('knowledge market mounts enabled bases for current key and isolates keys', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oh-knowledge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let account = { apiKeyId: 'one', backendBase: 'https://test.invalid/v1', key: 'fake-credential' }
  let items = [
    { id: 'kb1', name: '退款库', description: '售后与退款政策', tool_id: 'kb_aaaa1111' },
    { id: 'kb2', name: '产品库', description: '', tool_id: 'kb_bbbb2222' },
  ]
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, account.backendBase + '/workstation/knowledge')
    assert.equal(options.headers.authorization, 'Bearer ' + account.key)
    return Response.json({ items })
  })
  const market = new KnowledgeMarket(dir, () => account)
  await market.list()
  assert.equal(market.prompt(), '')
  assert.deepEqual(market.entries(), [])

  await market.toggle('kb1', true)
  const listed = await market.list()
  assert.deepEqual(listed.map((row) => row.enabled), [true, false])

  const entries = market.entries()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, KNOWLEDGE_SERVER_NAME)
  assert.equal(entries[0].url, account.backendBase + '/mcp/knowledge')
  assert.equal(entries[0].headers[0].value, 'Bearer ' + account.key)
  assert.equal(entries[0].headers[1].value, 'kb_aaaa1111')
  assert.ok(!readFileSync(join(dir, 'knowledge.json'), 'utf8').includes(account.key))

  const prompt = market.prompt()
  assert.ok(prompt.includes('退款库'))
  assert.ok(prompt.includes('售后与退款政策'))
  assert.ok(prompt.includes(knowledgeToolName('kb_aaaa1111')))
  assert.ok(prompt.includes('不相关不要调用'))

  // Switching key hides the other key's enabled bases.
  account = { ...account, apiKeyId: 'two' }
  assert.equal(market.prompt(), '')
  assert.deepEqual(market.entries(), [])

  // Back to the first key; a revoked base is pruned on refresh and untoggle still works.
  account = { ...account, apiKeyId: 'one' }
  items = [items[1]]
  await market.list()
  assert.equal(market.prompt(), '')
  assert.deepEqual(market.entries(), [])
  await assert.rejects(market.toggle('kb1', true))
  await market.toggle('kb2', true)
  await market.toggle('kb2', false)

  account = null
  assert.equal(market.prompt(), '')
  assert.deepEqual(market.entries(), [])
})

test('knowledge prompt trims empty descriptions and lists rules', () => {
  assert.equal(renderKnowledgePrompt([]), '')
  const text = renderKnowledgePrompt([
    { id: 'kb1', name: 'A', description: '  ', tool_id: 'kb_1' },
  ])
  assert.ok(text.includes('（暂无介绍）'))
  assert.ok(text.includes('mcp__ohknowledge__kb_1'))
})
