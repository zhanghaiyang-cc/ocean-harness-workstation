import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, dirname, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { crc32, deflateRawSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { SkillPackages } from '../src/main/services/SkillPackages.ts'

const md = '---\nname: demo\ndescription: >-\n  示例\n  工具\n---\n内部正文'
// Build small ZIPs directly so tests can control modes, names and false sizes.
function zip(entries) {
  const local = [], central = []
  let offset = 0
  for (const [name, value, mode = 0o100644, declared] of entries) {
    const path = Buffer.from(name), bytes = Buffer.from(value), data = deflateRawSync(bytes)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x800, 6)
    header.writeUInt16LE(8, 8)
    header.writeUInt32LE(crc32(bytes), 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(declared ?? bytes.length, 22)
    header.writeUInt16LE(path.length, 26)
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50)
    record.writeUInt16LE(0x314, 4)
    header.copy(record, 6, 4)
    record.writeUInt32LE(mode * 65536, 38)
    record.writeUInt32LE(offset, 42)
    local.push(header, path, data)
    central.push(record, path)
    offset += header.length + path.length + data.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(Buffer.concat(central).length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'skill test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const service = new SkillPackages(dir)
  function install(entries, ext = 'zip') {
    const path = join(dir, `test.${ext}`)
    writeFileSync(path, zip(entries))
    return service.install(path)
  }
  return { dir, service, install }
}

test('DSH reads an enabled skill outside cwd, resources survive, state persists per user', async t => {
  const { dir, service, install } = setup(t)
  const entries = [['demo/', '', 0o40755], ['demo/SKILL.md', md], ['demo/assets/图.bin', [0, 255]]]
  const info = await install(entries, 'skill')
  assert.deepEqual(info, { id: 'demo', description: '示例 工具', version: '', enabled: true })
  assert.deepEqual(service.list(), [info])
  assert.equal(new SkillPackages(join(dir, 'other')).prompt(), '')
  assert.doesNotMatch(service.prompt(), /内部正文/)
  const { path } = JSON.parse(service.prompt().split('\n')[1])
  assert.ok(isAbsolute(path))
  const fs = new LocalFileSystem(new Context(), { cwd: join(dir, 'other'), diffBasisMaxBytes: 1024 })
  assert.equal(await fs.readText(await fs.resolve(path), new AbortController().signal), md)
  assert.deepEqual(readFileSync(join(dirname(path), 'assets/图.bin')), Buffer.from([0, 255]))
  service.toggle('demo', false)
  await assert.rejects(install(entries), /已安装/)
  const next = new SkillPackages(dir)
  assert.equal(next.prompt(), '')
  assert.equal(next.list()[0].enabled, false)
  next.toggle('demo', true)
  assert.match(service.prompt(), /demo/)
  next.remove('demo')
  assert.deepEqual(service.list(), [])
  assert.deepEqual(readdirSync(join(dir, 'skills')), [])
})

test('rejects traversal, aliases, links, duplicate paths and compression bombs without residue', async t => {
  const { dir, install } = setup(t)
  for (const entry of [['../x', ''], ['/x', ''], ['a\\b', ''], ['C:/x', ''], ['aux.txt', ''], ['skill.md', md],
    ['link', '../../x', 0o120777], ['other/SKILL.md', md], ['bomb', Buffer.alloc(1024 * 1024)],
    ['fake', 'longer', undefined, 1], ['huge', '', undefined, 11 * 1024 * 1024]]) {
    await assert.rejects(install([['SKILL.md', md], entry]), entry[0])
  }
  await assert.rejects(install(Array.from({ length: 501 }, (_, i) => [String(i), ''])), /500/)
  assert.deepEqual(readdirSync(join(dir, 'skills')), [])
})

test('requires valid YAML metadata and a single skill root', async t => {
  const { install, service } = setup(t)
  for (const bad of ['missing', md.replace('demo', '../bad'), md.replace('demo', '[a'), md.replace('demo', 'demo\nname: again'), md.replace('description', 'other')]) {
    await assert.rejects(install([['SKILL.md', bad]]))
  }
  await assert.rejects(install([['root/SKILL.md', md], ['extra', '']]))
  assert.deepEqual(service.list(), [])
})

test('HTTPS only, no redirects or credentials, bounded response', async t => {
  const { service } = setup(t)
  const fetch = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.redirect, 'error')
    if (url.pathname === '/large') return new Response('x', { headers: { 'content-length': '99999999' } })
    return new Response(zip([['SKILL.md', md]]))
  })
  await assert.rejects(service.install('http://example.org/a.zip'))
  await assert.rejects(service.install('https://user:pass@example.org/a.zip'))
  assert.equal(fetch.mock.callCount(), 0)
  await assert.rejects(service.install('https://example.org/large'))
  assert.equal((await service.install('https://example.org/download')).id, 'demo')
})

test('cannot redirect storage via symlinks or untrusted ids', t => {
  const { dir, service } = setup(t)
  symlinkSync(dir, join(dir, 'skills/demo'), 'junction')
  assert.throws(() => service.remove('demo'))
  assert.throws(() => service.toggle('../demo', true))
  assert.throws(() => service.remove('..'))
  assert.equal(service.prompt(), '')
})

test('upgrade replaces same id and preserves enabled state; versions() reads frontmatter', async t => {
  const { service, dir } = setup(t)
  const v1 = '---\nname: demo\ndescription: 第一版\nversion: 1.0.0\n---\n旧正文'
  const v2 = '---\nname: demo\ndescription: 第二版\nversion: 2.0.0\n---\n新正文'
  const path = join(dir, 'pkg.zip')
  writeFileSync(path, zip([['SKILL.md', v1]]))
  await service.install(path)
  assert.deepEqual(service.versions(), { demo: '1.0.0' })

  service.toggle('demo', false)
  writeFileSync(path, zip([['SKILL.md', v2]]))
  const updated = await service.install(path, { upgrade: true })
  assert.equal(updated.version, '2.0.0')
  assert.equal(updated.enabled, false) // preserved from before the upgrade
  assert.deepEqual(service.versions(), { demo: '2.0.0' })
  const state = readFileSync(join(dir, 'skills/demo/state'), 'utf8')
  assert.equal(state, 'off')
  // Old directory cleaned up, only the package remains.
  const leftovers = readdirSync(join(dir, 'skills')).filter(name => name.startsWith('.old-'))
  assert.deepEqual(leftovers, [])
})

test('upgrade rejects mismatched expected sha256', async t => {
  const { service, dir } = setup(t)
  const path = join(dir, 'pkg.zip')
  writeFileSync(path, zip([['SKILL.md', md]]))
  await assert.rejects(
    service.install(path, { upgrade: true, expectedSha256: '0'.repeat(64) }),
    /校验值/,
  )
  assert.deepEqual(service.list(), [])
})

test('records market version on install and keeps it across upgrade', async t => {
  const { dir, install } = setup(t)
  const path = join(dir, 'pkg.zip')
  writeFileSync(path, zip([['SKILL.md', md.replace('---\n', '---\n')]]))
  const service = new SkillPackages(dir)
  await service.install(path, { version: '1.2.0' })
  assert.equal(service.list()[0].version, '1.2.0')
  await service.install(path, { version: '1.3.0', upgrade: true })
  assert.equal(service.list()[0].version, '1.3.0')
})
