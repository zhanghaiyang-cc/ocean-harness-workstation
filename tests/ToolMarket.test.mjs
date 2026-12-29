import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ToolMarket } from '../src/main/services/ToolMarket.ts'

test('market mounts only selected tools for current key and prunes revoked tools', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oh-market-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  let account = {apiKeyId:'one', backendBase:'https://test.invalid/v1', key:'fake-credential'}
  let items = [{id:'group', name:'test', tools:[{id:'a'}, {id:'b'}]}]
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, account.backendBase + '/workstation/mcp-tools')
    assert.equal(options.headers.authorization, 'Bearer ' + account.key)
    return Response.json({items})
  })
  const store = new ToolMarket(dir, () => account)
  await store.toggle('group','b',true)
  assert.deepEqual((await store.list())[0].tools.map(tool => tool.enabled), [false,true])
  assert.equal(store.entries()[0].headers[1].value,'b')
  assert.equal(store.entries()[0].url,account.backendBase + '/mcp/group')
  assert.ok(!readFileSync(join(dir,'tool-market.json'),'utf8').includes(account.key))
  account.apiKeyId = 'two'
  assert.deepEqual(store.entries(),[])
  account.apiKeyId = 'one'
  items = []
  await store.list()
  assert.deepEqual(store.entries(),[])
  await assert.rejects(store.toggle('group','b',true))
  account = null
  assert.deepEqual(store.entries(),[])
})

test('market group switch enables every available tool and clears the group', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oh-market-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const account = {apiKeyId:'one', backendBase:'https://test.invalid/v1', key:'fake-credential'}
  const items = [{id:'group', name:'test', tools:[{id:'a'}, {id:'b'}]}]
  t.mock.method(globalThis, 'fetch', async () => Response.json({items}))
  const store = new ToolMarket(dir, () => account)
  await store.setGroup('group', true)
  assert.deepEqual((await store.list())[0].tools.map(tool => tool.enabled), [true,true])
  assert.equal(store.entries()[0].headers[1].value,'a,b')
  await store.setGroup('group', false)
  assert.deepEqual(store.entries(),[])
  await assert.rejects(store.setGroup('missing', true))
})
