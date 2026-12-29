import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  ConfigSyncService,
  CONFIG_SCHEMA_VERSION,
  emptySnapshot,
  isEmptySnapshot,
  normalizeSnapshot,
  snapshotHash,
} from '../src/main/services/ConfigSyncService.ts'
import { PluginFavorites } from '../src/main/services/PluginFavorites.ts'
import { ScheduleService } from '../src/main/services/ScheduleService.ts'
import { ToolMarket } from '../src/main/services/ToolMarket.ts'
import { KnowledgeMarket } from '../src/main/services/KnowledgeMarket.ts'
import { SkillPackages } from '../src/main/services/SkillPackages.ts'
import { BackendHttpError } from '../src/main/services/BackendClient.ts'

function zip(entries) {
  const local = []
  const central = []
  let offset = 0
  for (const [name, value] of entries) {
    const path = Buffer.from(name)
    const bytes = Buffer.from(value)
    const data = deflateRawSync(bytes)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x800, 6)
    header.writeUInt16LE(8, 8)
    header.writeUInt32LE(crc32(bytes), 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(bytes.length, 22)
    header.writeUInt16LE(path.length, 26)
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50)
    record.writeUInt16LE(0x314, 4)
    header.copy(record, 6, 4)
    record.writeUInt32LE(0o100644 * 65536, 38)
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

function skillFile(dir, name) {
  const md = `---\nname: ${name}\ndescription: 示例技能\nversion: 1.0.0\n---\n正文`
  const path = join(dir, `${name}.zip`)
  writeFileSync(path, zip([['SKILL.md', md]]))
  return path
}

const FAVORITE = {
  name: 'dsh-demo',
  title: 'Demo',
  description: '演示插件',
  icon: null,
  author: 'tester',
  homepage: null,
  repository: null,
  installSpec: 'dsh-demo@1.0.0',
  version: '1.0.0',
  stars: 3,
  starredAt: 1767000000000,
  source: 'community',
}

function makeScheduleInput(overrides = {}) {
  return {
    name: '每日巡检',
    instruction: '检查内存占用',
    workspaceId: 'ws-local',
    model: { provider: 'p', model: 'm' },
    permissionMode: 'auto',
    mcpServerIds: ['srv-1', 'srv-2'],
    rule: { type: 'daily', time: '09:00' },
    validUntil: null,
    enabled: true,
    attachments: [{ kind: 'file', path: '/tmp/local-attachment.txt' }],
    writableDirectory: '/tmp/local-write',
    ...overrides,
  }
}

function createEnv(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oh-config-sync-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const favorites = new PluginFavorites(dir)
  const schedules = new ScheduleService({
    dataDir: dir,
    onChanged: () => undefined,
    onRun: () => undefined,
    onUnread: () => undefined,
    notify: () => undefined,
    hasPendingApproval: () => false,
  })
  const skills = new SkillPackages(dir)
  const market = new ToolMarket(dir, () => ({ apiKeyId: 'u-1', backendBase: 'https://test.invalid/v1', key: 'token' }))
  const knowledge = new KnowledgeMarket(dir, () => ({ apiKeyId: 'u-1', backendBase: 'https://test.invalid/v1', key: 'token' }))

  let profile = {
    userId: 'u-1',
    name: '测试',
    apiKeyId: 'k-1',
    apiKeyName: '工作站',
    backendBase: 'https://test.invalid/v1',
    loggedInAt: Date.now(),
    mode: 'device',
    deviceId: 'dev-1',
    nickname: '测试',
  }
  let remote = null
  const calls = []
  let conflictOnPut = false
  const client = {
    async backendRequest(_base, path, opts = {}) {
      assert.equal(path, '/workstation/config')
      calls.push(opts.method)
      if (opts.method === 'GET') {
        if (!remote) return { revision: 0, schemaVersion: 0, config: null, updatedAt: null }
        return { ...remote }
      }
      if (opts.method === 'PUT') {
        if (conflictOnPut) {
          conflictOnPut = false
          // Simulate another machine writing in the same window: the retry's
          // GET must see the advanced revision and surface the conflict.
          remote = {
            revision: (remote?.revision ?? 0) + 1,
            schemaVersion: CONFIG_SCHEMA_VERSION,
            config: { ...remote.config, knowledgeBases: ['kb-other'] },
            updatedAt: '2026-12-29T00:01:00.000Z',
          }
          throw new BackendHttpError(409, '配置版本冲突，请重新拉取')
        }
        const body = opts.json
        if ((remote?.revision ?? 0) !== body.baseRevision) {
          throw new BackendHttpError(409, '配置版本冲突，请重新拉取')
        }
        remote = {
          revision: (remote?.revision ?? 0) + 1,
          schemaVersion: body.schemaVersion,
          config: body.config,
          updatedAt: '2026-12-29T00:00:00.000Z',
        }
        return { revision: remote.revision, schemaVersion: remote.schemaVersion, updatedAt: remote.updatedAt }
      }
      throw new Error(`unexpected method ${opts.method}`)
    },
  }

  const confirmMessages = []
  let confirmChoice = 'cancel'
  const applied = []
  const logs = []
  let relayToken = 'token'
  let enabledModels = new Set(['p/m'])
  let localServers = ['srv-1']
  let marketEntries = []
  const confirm = async (message) => {
    confirmMessages.push(message)
    return confirmChoice
  }
  const service = new ConfigSyncService({
    dataDir: dir,
    auth: { status: () => profile, backendClient: client },
    favorites,
    schedules,
    skills,
    skillMarket: { list: async () => marketEntries },
    market,
    knowledge,
    localMcpServerIds: () => localServers,
    modelAvailable: (ref) => enabledModels.has(`${ref.provider}/${ref.model}`),
    ensureRelayToken: async () => relayToken,
    confirm,
    onApplied: (skillsDone) => applied.push(skillsDone),
    clientVersion: '1.0.0',
    debounceMs: 5,
    logger: (message, error) => logs.push(error ? `${message}: ${error.message ?? error}` : message),
  })

  return {
    dir,
    favorites,
    schedules,
    skills,
    market,
    knowledge,
    service,
    calls,
    applied,
    logs,
    confirmMessages,
    get profile() {
      return profile
    },
    setProfile(next) {
      profile = next
    },
    get remote() {
      return remote
    },
    setRemote(next) {
      remote = next
    },
    setConfirmChoice(choice) {
      confirmChoice = choice
    },
    setConflictOnPut(value) {
      conflictOnPut = value
    },
    setModels(list) {
      enabledModels = new Set(list)
    },
    setLocalServers(list) {
      localServers = list
    },
    setMarketEntries(entries) {
      marketEntries = entries
    },
    setRelayToken(value) {
      relayToken = value
    },
  }
}

test('snapshot strips volatile/local schedule fields and only includes market skills', async (t) => {
  const env = createEnv(t)
  env.favorites.replaceAll([FAVORITE])
  const created = env.schedules.create(makeScheduleInput())
  await env.skills.install(skillFile(env.dir, 'demo'), { version: '1.0.0', market: { id: 'mk-demo', slug: 'demo' } })
  await env.skills.install(skillFile(env.dir, 'local-one'))

  const snapshot = env.service.snapshot()
  assert.deepEqual(snapshot.pluginFavorites, [FAVORITE])
  assert.equal(snapshot.schedules.length, 1)
  const schedule = snapshot.schedules[0]
  assert.equal(schedule.id, created.id)
  assert.equal(schedule.name, '每日巡检')
  assert.equal(schedule.workspaceId, undefined)
  assert.equal(schedule.enabled, undefined)
  assert.equal(schedule.nextRunAt, undefined)
  assert.equal(schedule.lastRunAt, undefined)
  assert.equal(schedule.createdAt, undefined)
  assert.equal(schedule.updatedAt, undefined)
  assert.equal(schedule.writableDirectory, undefined)
  assert.equal(schedule.attachments, undefined)
  assert.deepEqual(schedule.mcpServerIds, ['srv-1'])
  assert.deepEqual(schedule.model, { provider: 'p', model: 'm' })

  assert.equal(snapshot.skills.length, 1)
  assert.deepEqual(snapshot.skills[0], {
    id: 'demo',
    marketId: 'mk-demo',
    slug: 'demo',
    version: '1.0.0',
    enabled: true,
  })

  const before = snapshotHash(snapshot)
  // A scheduler tick / update only rewrites volatile fields; the hash must stay put.
  env.schedules.update(created.id, {})
  assert.equal(snapshotHash(env.service.snapshot()), before)

  env.setModels([])
  assert.equal(env.service.snapshot().schedules[0].model, null)

  env.skills.toggle('demo', false)
  assert.equal(env.service.snapshot().skills[0].enabled, false)
})

test('first sync uploads local config when cloud is empty', async (t) => {
  const env = createEnv(t)
  env.favorites.replaceAll([FAVORITE])
  env.schedules.create(makeScheduleInput())
  await env.market.list().catch(() => undefined)
  // Seed a selection directly through the public restore hook.
  env.knowledge.replaceEnabled(['kb-1'])
  env.market.replaceSelection({ g1: ['t1'] })

  await env.service.syncNow()

  assert.equal(env.remote.revision, 1)
  assert.deepEqual(env.calls, ['GET', 'PUT'])
  assert.deepEqual(env.remote.config.pluginFavorites, [FAVORITE])
  assert.equal(env.remote.config.schedules.length, 1)
  assert.equal(env.remote.config.schedules[0].enabled, undefined)
  assert.deepEqual(env.remote.config.mcpTools, { g1: ['t1'] })
  assert.deepEqual(env.remote.config.knowledgeBases, ['kb-1'])
  const marker = JSON.parse(readFileSync(join(env.dir, 'config-sync.json'), 'utf8'))
  assert.equal(marker.ownerUserId, 'u-1')
  assert.equal(marker.revision, 1)
  assert.equal(marker.schemaVersion, CONFIG_SCHEMA_VERSION)
})

test('fresh install restores cloud snapshot: schedules disabled, skills reinstalled, tools/kb restored', async (t) => {
  const env = createEnv(t)
  const zipPath = skillFile(env.dir, 'demo')
  const bytes = readFileSync(zipPath)
  env.setMarketEntries([
    {
      id: 'mk-demo',
      slug: 'demo',
      name: 'Demo',
      description: '示例',
      version: '1.0.0',
      size_bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      download_url: zipPath,
      expires_at: null,
    },
  ])
  env.setRemote({
    revision: 3,
    schemaVersion: 1,
    updatedAt: '2026-12-29T00:00:00.000Z',
    config: {
      pluginFavorites: [FAVORITE],
      schedules: [
        {
          id: 'sch_remote1',
          name: '云端巡检',
          instruction: '检查磁盘',
          rule: { type: 'interval', intervalMinutes: 30 },
          validUntil: null,
          model: { provider: 'p', model: 'm' },
          permissionMode: 'ask',
          mcpServerIds: ['srv-1', 'srv-gone'],
        },
      ],
      skills: [{ id: 'demo', marketId: 'mk-demo', slug: 'demo', version: '1.0.0', enabled: false }],
      mcpTools: { g1: ['t1'] },
      knowledgeBases: ['kb-1'],
    },
  })

  await env.service.syncNow()

  assert.deepEqual(env.calls, ['GET'])
  assert.deepEqual(env.favorites.list(), [FAVORITE])
  const schedules = env.schedules.list()
  assert.equal(schedules.length, 1)
  assert.equal(schedules[0].id, 'sch_remote1')
  assert.equal(schedules[0].enabled, false)
  assert.equal(schedules[0].nextRunAt, null)
  assert.equal(schedules[0].lastRunAt, null)
  assert.equal(schedules[0].workspaceId, null)
  assert.deepEqual(schedules[0].mcpServerIds, ['srv-1'])
  assert.equal(schedules[0].writableDirectory, undefined)
  assert.equal(schedules[0].attachments, undefined)
  assert.deepEqual(env.schedules.listRuns(), [])
  assert.deepEqual(env.market.exportSelection(), { g1: ['t1'] })
  assert.deepEqual(env.knowledge.exportEnabled(), ['kb-1'])
  const skills = env.skills.list()
  assert.equal(skills.length, 1)
  assert.equal(skills[0].id, 'demo')
  assert.equal(skills[0].enabled, false)
  assert.equal(env.skills.sourceOf('demo').marketId, 'mk-demo')
  assert.deepEqual(env.applied, [false, true])

  const marker = JSON.parse(readFileSync(join(env.dir, 'config-sync.json'), 'utf8'))
  assert.equal(marker.ownerUserId, 'u-1')
  assert.equal(marker.revision, 3)
  // Baseline hash matches what landed locally (remote entries were sanitized for this device).
  assert.equal(marker.lastHash, snapshotHash(env.service.snapshot()))

  // A second pass with nothing changed must be a no-op (no extra PUT).
  await env.service.syncNow()
  assert.deepEqual(env.calls, ['GET', 'GET'])
})

test('both sides non-empty without marker asks the user and honours the choice', async (t) => {
  const cloud = {
    revision: 2,
    schemaVersion: 1,
    updatedAt: '2026-12-29T00:00:00.000Z',
    config: {
      pluginFavorites: [FAVORITE],
      schedules: [],
      skills: [],
      mcpTools: {},
      knowledgeBases: ['kb-cloud'],
    },
  }
  t.test('cloud wins', async (t2) => {
    const env = createEnv(t2)
    env.setRemote(cloud)
    env.favorites.replaceAll([{ ...FAVORITE, name: 'local-only' }])
    env.setConfirmChoice('cloud')
    await env.service.syncNow()
    assert.equal(env.confirmMessages.length, 1)
    assert.deepEqual(env.favorites.list().map((row) => row.name), ['dsh-demo'])
    assert.deepEqual(env.knowledge.exportEnabled(), ['kb-cloud'])
  })
  t.test('local wins overwrites cloud with baseRevision', async (t2) => {
    const env = createEnv(t2)
    env.setRemote(cloud)
    env.favorites.replaceAll([{ ...FAVORITE, name: 'local-only' }])
    env.setConfirmChoice('local')
    await env.service.syncNow()
    assert.equal(env.remote.revision, 3)
    assert.deepEqual(env.remote.config.pluginFavorites.map((row) => row.name), ['local-only'])
    assert.deepEqual(env.calls, ['GET', 'PUT'])
  })
  t.test('cancel leaves both sides untouched', async (t2) => {
    const env = createEnv(t2)
    env.setRemote(cloud)
    env.favorites.replaceAll([{ ...FAVORITE, name: 'local-only' }])
    env.setConfirmChoice('cancel')
    await env.service.syncNow()
    assert.equal(env.remote.revision, 2)
    assert.deepEqual(env.favorites.list().map((row) => row.name), ['local-only'])
    assert.deepEqual(env.calls, ['GET'])
  })
})

test('marker flow: remote update downloads, local update pushes, 409 reconciles', async (t) => {
  const env = createEnv(t)
  env.favorites.replaceAll([FAVORITE])
  await env.service.syncNow() // baseline revision 1
  assert.equal(env.remote.revision, 1)

  // Another machine writes: local untouched -> pull and apply.
  env.setRemote({
    revision: 2,
    schemaVersion: 1,
    updatedAt: '2026-12-29T00:00:00.000Z',
    config: { ...env.remote.config, knowledgeBases: ['kb-remote'] },
  })
  env.calls.length = 0
  await env.service.syncNow()
  assert.deepEqual(env.knowledge.exportEnabled(), ['kb-remote'])
  assert.deepEqual(env.calls, ['GET'])

  // Local mutation -> debounced push uses marker revision as base.
  env.knowledge.replaceEnabled(['kb-local'])
  env.service.markDirty()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(env.remote.revision, 3)
  assert.deepEqual(env.remote.config.knowledgeBases, ['kb-local'])

  // 409 from a racing PUT falls back to GET + conflict prompt.
  env.knowledge.replaceEnabled(['kb-local-2'])
  env.setConflictOnPut(true)
  env.setConfirmChoice('cloud')
  env.service.markDirty()
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.ok(env.confirmMessages.length >= 1)
  // Cloud wins the race: the other writer's snapshot replaced our pending local change.
  assert.deepEqual(env.knowledge.exportEnabled(), ['kb-other'])
})

test('higher remote schemaVersion is read-only: no apply and no push', async (t) => {
  const env = createEnv(t)
  env.favorites.replaceAll([FAVORITE])
  env.setRemote({
    revision: 1,
    schemaVersion: CONFIG_SCHEMA_VERSION + 1,
    updatedAt: '2026-12-29T00:00:00.000Z',
    config: { ...emptySnapshot(), knowledgeBases: ['kb-future'] },
  })
  await env.service.syncNow()
  assert.deepEqual(env.calls, ['GET'])
  assert.deepEqual(env.favorites.list(), [FAVORITE])
  assert.deepEqual(env.knowledge.exportEnabled(), [])
  assert.equal(env.logs.some((line) => line.includes('版本高于本机')), true)
})

test('marker owned by another account never uploads local data', async (t) => {
  const env = createEnv(t)
  env.favorites.replaceAll([FAVORITE])
  writeFileSync(
    join(env.dir, 'config-sync.json'),
    JSON.stringify({ ownerUserId: 'u-old', revision: 4, schemaVersion: 1, lastHash: 'old', syncedAt: 1 }),
  )

  // New account has no cloud config: skip entirely, local data stays put.
  await env.service.syncNow()
  assert.deepEqual(env.calls, ['GET'])
  assert.equal(env.remote, null)
  assert.deepEqual(env.favorites.list(), [FAVORITE])

  // New account has cloud data: only an explicit "cloud" answer overwrites local.
  env.setRemote({
    revision: 1,
    schemaVersion: 1,
    updatedAt: '2026-12-29T00:00:00.000Z',
    config: { ...emptySnapshot(), knowledgeBases: ['kb-new-account'] },
  })
  env.setConfirmChoice('cancel')
  await env.service.syncNow()
  assert.deepEqual(env.favorites.list(), [FAVORITE])

  env.setConfirmChoice('cloud')
  await env.service.syncNow()
  assert.deepEqual(env.favorites.list(), [])
  assert.deepEqual(env.knowledge.exportEnabled(), ['kb-new-account'])
  const marker = JSON.parse(readFileSync(join(env.dir, 'config-sync.json'), 'utf8'))
  assert.equal(marker.ownerUserId, 'u-1')
  assert.equal(marker.revision, 1)
})

test('missing relay token or market entry skips skills without blocking other sections', async (t) => {
  const env = createEnv(t)
  env.favorites.replaceAll([FAVORITE])
  env.setRelayToken(undefined)
  env.setRemote({
    revision: 1,
    schemaVersion: 1,
    updatedAt: '2026-12-29T00:00:00.000Z',
    config: {
      ...emptySnapshot(),
      schedules: [
        {
          id: 'sch_1',
          name: 'A',
          instruction: 'B',
          rule: { type: 'interval', intervalMinutes: 10 },
          validUntil: null,
          model: null,
          permissionMode: 'auto',
          mcpServerIds: null,
        },
      ],
      skills: [{ id: 'demo', marketId: 'mk-demo', slug: 'demo', version: '1', enabled: true }],
    },
  })
  // Marker absent + local non-empty => confirm cloud to apply.
  env.setConfirmChoice('cloud')
  await env.service.syncNow()
  assert.equal(env.schedules.list().length, 1)
  assert.equal(env.skills.list().length, 0)
  assert.equal(env.logs.some((line) => line.includes('跳过技能恢复')), true)
})

test('service helpers: replaceAll/importMany/export-import selection', async (t) => {
  const env = createEnv(t)

  env.favorites.replaceAll([FAVORITE, { name: '' }])
  assert.equal(env.favorites.list().length, 1)
  env.favorites.replaceAll([])
  assert.deepEqual(env.favorites.list(), [])

  const existing = env.schedules.create(makeScheduleInput())
  const result = env.schedules.importMany(
    [
      { id: 'bad', name: '缺指令', instruction: '', rule: { type: 'daily', time: '09:00' }, permissionMode: 'auto' },
      { id: 'bad-rule', name: '坏规则', instruction: 'x', rule: { type: 'nope' }, permissionMode: 'auto' },
      {
        id: 'sch_ok',
        name: '恢复任务',
        instruction: '做点事',
        rule: { type: 'daily', time: '08:00' },
        validUntil: null,
        model: null,
        permissionMode: 'weird',
        mcpServerIds: ['srv-1', ''],
      },
      {
        id: existing.id,
        name: '重复 id',
        instruction: '应跳过',
        rule: { type: 'daily', time: '07:00' },
        validUntil: null,
        model: null,
        permissionMode: 'auto',
        mcpServerIds: null,
      },
    ],
    { replace: true },
  )
  assert.deepEqual(result, { imported: 2, skipped: 2 })
  const rows = env.schedules.list()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].id, 'sch_ok')
  assert.equal(rows[0].name, '恢复任务')
  assert.equal(rows[0].enabled, false)
  assert.equal(rows[0].permissionMode, 'auto')
  assert.deepEqual(rows[0].mcpServerIds, ['srv-1'])
  assert.equal(rows[0].workspaceId, null)
  // Without replace, an id that already exists is skipped instead of clobbered.
  const duplicate = env.schedules.importMany([
    {
      id: 'sch_ok',
      name: '再次导入',
      instruction: '应跳过',
      rule: { type: 'daily', time: '07:00' },
      validUntil: null,
      model: null,
      permissionMode: 'auto',
      mcpServerIds: null,
    },
  ])
  assert.deepEqual(duplicate, { imported: 0, skipped: 1 })
  assert.equal(env.schedules.list().length, 2)

  env.market.replaceSelection({ g1: ['t1', 't1', ''], g2: [], bad: 'x' })
  assert.deepEqual(env.market.exportSelection(), { g1: ['t1'] })
  env.market.replaceSelection({})

  env.knowledge.replaceEnabled(['kb-1', 'kb-1', 3])
  assert.deepEqual(env.knowledge.exportEnabled(), ['kb-1'])
  env.knowledge.replaceEnabled([])
  assert.deepEqual(env.knowledge.exportEnabled(), [])
})

test('SkillPackages sourceOf: meta wins, legacy version file counts as market, else local', async (t) => {
  const env = createEnv(t)
  await env.skills.install(skillFile(env.dir, 'demo'), { version: '1.0.0', market: { id: 'mk-demo', slug: 'demo' } })
  assert.deepEqual(env.skills.sourceOf('demo'), { source: 'market', marketId: 'mk-demo', slug: 'demo' })

  // Simulate a legacy market install: version file, no meta.json.
  const legacyPath = skillFile(env.dir, 'legacy-skill')
  await env.skills.install(legacyPath, { version: '2.0.0' })
  const dir = join(env.dir, 'skills', 'legacy-skill')
  rmSync(join(dir, 'meta.json'), { force: true })
  assert.deepEqual(env.skills.sourceOf('legacy-skill'), { source: 'market', marketId: '', slug: '' })

  await env.skills.install(skillFile(env.dir, 'local-skill'))
  assert.deepEqual(env.skills.sourceOf('local-skill'), { source: 'local', marketId: '', slug: '' })
})

test('snapshot helpers normalize arbitrary payloads and detect emptiness', () => {
  const empty = emptySnapshot()
  assert.equal(isEmptySnapshot(empty), true)
  assert.equal(isEmptySnapshot({ ...empty, knowledgeBases: ['kb'] }), false)
  assert.deepEqual(normalizeSnapshot({ pluginFavorites: [{ name: 'ok' }, { name: '' }, 1] }), {
    pluginFavorites: [{ name: 'ok' }],
    schedules: [],
    skills: [],
    mcpTools: {},
    knowledgeBases: [],
  })
  assert.deepEqual(normalizeSnapshot(null), empty)
})
