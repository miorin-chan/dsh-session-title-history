import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { test } from 'node:test'
import { apply, inject } from '../index.js'
import { groupTitleHistory, HISTORY_PATH, titleHistory } from '../lib/history.js'
import { TITLE_SEARCH_LIMIT, TITLE_SEARCH_PATH } from '../lib/search.js'
import { awaitIndex, createTitleIndex, TITLE_INDEX_CACHE_VERSION } from '../lib/title-index.js'

const user = { kind: 'user' }
const provider = { kind: 'provider', provider: 'title-provider', model: { provider: 'fixture', model: 'model' } }
const fallback = { kind: 'fallback' }
const title = (seq, text, source) => ({ type: 'session/title', seq, time: 1000 + seq, data: { title: text, source, messageSeqs: [] } })
const events = [
  title(1, 'Initial', fallback),
  { type: 'turn/start', seq: 2, time: 1002, data: { turn: 1 } },
  title(3, 'Generated', provider),
  title(4, 'Renamed', user),
  title(5, 'Renamed', user),
]

test('the shipped JavaScript has no runtime imports from the shared session list', () => {
  const root = new URL('../', import.meta.url)
  const modules = readdirSync(new URL('lib/', root), { recursive: true }).filter(path => path.endsWith('.js'))
  for (const path of ['index.js', 'client.js', ...modules.map(name => `lib/${name}`)]) {
    assert.doesNotMatch(readFileSync(new URL(path, root), 'utf8'), /['"]@miorin\/dsh-session-list(?:\/|['"])/, path)
  }
})

test('keeps accepted title writes in sequence order, including identical and inherited titles', () => {
  assert.deepEqual(titleHistory(events, 4), [
    { seq: 5, time: 1005, title: 'Renamed', previousTitle: 'Renamed', source: user, inherited: false },
    { seq: 4, time: 1004, title: 'Renamed', previousTitle: 'Generated', source: user, inherited: false },
    { seq: 3, time: 1003, title: 'Generated', previousTitle: 'Initial', source: provider, inherited: true },
    { seq: 1, time: 1001, title: 'Initial', previousTitle: null, source: fallback, inherited: true },
  ])
  assert.deepEqual(titleHistory([events[1]], 0), [])
})

test('groups adjacent same-title writes without merging distinct revisions that return to the same title', () => {
  const revisions = titleHistory([
    ...events,
    title(6, 'Renamed', provider),
    title(7, 'Different', user),
    title(8, 'Renamed', user),
  ], 6)
  const groups = groupTitleHistory(revisions)
  assert.deepEqual(groups.map(({ revision, unchanged }) => [revision.seq, unchanged.map(row => row.seq)]), [
    [8, []], [7, []], [4, [6, 5]], [3, []], [1, []],
  ])
  assert.equal(groups[2].unchanged[1].inherited, true)
  assert.equal(groups[2].unchanged[0].source, provider)
  assert.deepEqual(groupTitleHistory([]), [])
})

test('the route and tool share history edits and release their storage, observations and registrations', async () => {
  const disposers = []
  const routes = new Map()
  let tool
  let reads = 0
  let released = 0
  let readSignal
  let closed = false
  let writeFailure = false
  const edits = new Map()
  let persistedGlobal
  let persistenceOpens = 0
  await apply({
    effect: effect => disposers.push(effect()),
    on: () => {},
    sessionPersistence: {
      async list() { return [{ header: { id: 'example-session', cwd: '/example', createdAt: 1 }, revision: 'v1' }] },
      async open() { persistenceOpens++; return { async read() { return { events } }, async close() {} } },
    },
    get(name) {
      if (name === 'sessions') return { list: () => [] }
      assert.equal(name, 'workspaceRegistry')
      return { archivedSessionIds: ['example-session'] }
    },
    storageDomain: {
      async open(spec) {
        assert.equal(spec.name, 'session_title_history')
        assert.equal(spec.version, 1)
        const { valueSchema } = spec.tables.edits
        assert.equal(valueSchema.parse('Title'), 'Title')
        assert.equal(valueSchema.safeParse('Title').success, true)
        assert.equal(valueSchema.safeParse('').success, false)
        assert.equal(valueSchema.safeParse(null).success, false)
        assert.throws(() => valueSchema.parse(''), TypeError)
        assert.throws(() => valueSchema.parse(42), TypeError)
        assert.equal(spec.global.schema.safeParse(null).success, false)
        assert.throws(() => spec.global.schema.parse(null), TypeError)
        assert.deepEqual(spec.global.schema.parse({ sessions: {} }), { sessions: {} })
        assert.equal(spec.global.schema.parse('corrupted'), 'corrupted')
        assert.deepEqual(spec.global.initial, { sessions: {} })
        persistedGlobal ??= spec.global.initial
        assert.ok(statSync(new URL('../index.js', import.meta.url)).size < 15_000)
        return {
          global: {
            get: () => persistedGlobal,
            async set(value) { persistedGlobal = value },
          },
          table(name) {
            assert.equal(name, 'edits')
            return {
              get: key => edits.get(key),
              async put(key, value) {
                if (writeFailure) throw new Error('Storage write failed')
                edits.set(key, value)
              },
              async delete(key) { return edits.delete(key) },
            }
          },
          async close() { closed = true },
        }
      },
    },
    connection: { fetch: { register(next) { routes.set(next.path, next); return () => { routes.delete(next.path) } } } },
    sessionController: {},
    tools: { register(definition) { tool = definition; return () => { tool = undefined } } },
    sessionQuery: {
      async listSessions() { return [{ header: { id: 'example-session', cwd: '/example' } }] },
      observeSession(id, options) {
        reads++
        if (id === 'missing') throw Object.assign(new Error('Missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        assert.ok(id === 'example-session' || id === 'other-session')
        assert.equal(options.projectionMode, 'none')
        readSignal = options.signal
        return { events, inheritedEventCount: 4, [Symbol.dispose]() { released++ } }
      },
    },
  })
  assert.deepEqual(inject, ['connection', 'sessionQuery', 'sessionController', 'storageDomain', 'tools', 'sessionPersistence', 'sessions'])
  assert.equal(tool.name, 'session_title_history')
  const route = routes.get(HISTORY_PATH)
  assert.deepEqual(route.methods, ['GET', 'POST'])
  const searchRoute = routes.get(TITLE_SEARCH_PATH)
  assert.deepEqual(searchRoute.methods, ['GET'])
  const search = async (query, archive = 'all') => searchRoute.fetch(new Request(
    `http://localhost${TITLE_SEARCH_PATH}?${new URLSearchParams({ q: query, archive })}`,
  ))
  const request = (id, init) => route.fetch(new Request(`http://localhost${HISTORY_PATH}?sessionId=${id}`, init))
  const post = (seq, title) => request('example-session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seq, title }),
  })
  assert.equal((await request('%00')).status, 400)
  assert.equal((await request('example-session', { method: 'POST', body: '{}' })).status, 415)
  assert.deepEqual(await (await post(-1, 'Text')).json(), { error: 'invalid-edit' })
  assert.deepEqual(await (await post(3, ' \u200B ')).json(), { error: 'title-invalid' })
  for (const invalid of ['', '\0', 'x'.repeat(501)]) assert.equal((await search(invalid)).status, 400)
  assert.equal(reads, 0)
  assert.equal((await request('missing')).status, 404)
  const response = await request('example-session')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  const original = titleHistory(events, 4)
  assert.deepEqual(await response.json(), { history: original, canEdit: true })
  assert.equal(released, 1)

  for (const seq of [4, 5, 99]) {
    const rejected = await post(seq, 'Text')
    assert.equal(rejected.status, 404)
    assert.deepEqual(await rejected.json(), { error: 'past-title-not-found' })
  }
  assert.equal(edits.size, 0)
  const saved = await post(3, '  历\u200B史\t标题  ')
  assert.equal(saved.status, 200)
  assert.deepEqual(await saved.json(), { title: '历史 标题' })
  const read = async (id = 'example-session') => (await (await request(id)).json()).history
  assert.deepEqual(await read(), original.map(row => row.seq === 3 ? { ...row, editedTitle: '历史 标题' } : row))
  assert.deepEqual(await read('other-session'), original)
  assert.deepEqual(await (await search(' 历史 ')).json(), {
    items: [{ sessionId: 'example-session', title: '历史 标题' }], hasMore: false,
  })
  assert.deepEqual(await (await search('Generated')).json(), { items: [], hasMore: false }, 'only the displayed title matches')
  assert.deepEqual(await (await search('renamed')).json(), { items: [], hasMore: false }, 'the current title is not historical')
  assert.deepEqual(await (await search('iNITIAL', 'archived')).json(), {
    items: [{ sessionId: 'example-session', title: 'Initial' }], hasMore: false,
  })
  assert.deepEqual(await (await search('iNITIAL', 'unarchived')).json(), { items: [], hasMore: false })
  for (const scope of ['', 'only', 'unsupported']) {
    const rejected = await search('iNITIAL', scope)
    assert.equal(rejected.status, 400)
    assert.deepEqual(await rejected.json(), { error: 'invalid-query' })
  }
  writeFailure = true
  assert.equal((await post(3, 'Failed')).status, 500)
  assert.equal((await read()).find(row => row.seq === 3).editedTitle, '历史 标题')
  writeFailure = false

  const context = { signal: new AbortController().signal }
  const edit = await tool.execute({ action: 'edit', seq: 3, title: 'From tool', sessionId: 'example-session' }, context)
  assert.deepEqual(edit, { ok: true, action: 'edit', seq: 3, title: 'From tool', sessionId: 'example-session' })
  assert.equal((await read()).find(row => row.seq === 3).editedTitle, 'From tool')
  assert.equal((await post(3, 'Generated')).status, 200)
  assert.deepEqual(await read(), original)
  assert.deepEqual(titleHistory(events, 4), original, 'editing preserves the original log')
  assert.equal(released, reads - 1, 'every successful observation was released')
  for (const dispose of disposers.reverse()) await dispose()
  assert.equal(routes.size, 0)
  assert.equal(tool, undefined)
  assert.equal(readSignal.aborted, true)
  assert.equal(closed, true)
  assert.equal(persistenceOpens, 1)
  assert.ok(persistedGlobal.sessions['example-session'])

  // Restarting apply against the same storage domain reuses the persisted cache without reopening logs.
  const restartDisposers = []
  const restartRoutes = new Map()
  await apply({
    effect: effect => restartDisposers.push(effect()),
    on: () => {},
    sessionPersistence: {
      async list() { return [{ header: { id: 'example-session', cwd: '/example', createdAt: 1 }, revision: 'v1' }] },
      async open() { assert.fail('reopened an unchanged cached session across restart') },
    },
    get(name) {
      if (name === 'sessions') return { list: () => [] }
      assert.equal(name, 'workspaceRegistry')
      return { archivedSessionIds: ['example-session'] }
    },
    storageDomain: {
      async open(spec) {
        assert.equal(spec.name, 'session_title_history')
        assert.equal(spec.version, 1)
        return {
          global: { get: () => persistedGlobal, async set(value) { persistedGlobal = value } },
          table: () => ({ get: key => edits.get(key), async put(k, v) { edits.set(k, v) }, async delete(k) { return edits.delete(k) } }),
          async close() {},
        }
      },
    },
    connection: { fetch: { register(next) { restartRoutes.set(next.path, next); return () => { restartRoutes.delete(next.path) } } } },
    sessionController: {},
    tools: { register() { return () => {} } },
    sessionQuery: { observeSession() { assert.fail('observed a cold session') } },
  })
  const restartedSearch = await restartRoutes.get(TITLE_SEARCH_PATH).fetch(
    new Request(`http://localhost${TITLE_SEARCH_PATH}?q=initial`),
  )
  assert.deepEqual(await restartedSearch.json(), {
    items: [{ sessionId: 'example-session', title: 'Initial' }], hasMore: false,
  })
  for (const dispose of restartDisposers.reverse()) await dispose()
})

test('persisted cold index reuses cached sessions across restart without re-reading unchanged logs', async () => {
  const signal = new AbortController().signal
  const logs = new Map([
    ['history-session', events],
    ['single-title', [title(1, 'Only', fallback)]],
    ['untitled', [events[1]]],
  ])
  const records = [
    { header: { id: 'history-session', cwd: '/example', createdAt: 3 }, revision: 'rev-1' },
    { header: { id: 'single-title', cwd: '/example', createdAt: 2 }, revision: 'rev-1' },
    { header: { id: 'untitled', cwd: '/example', createdAt: 1 }, revision: 'rev-1' },
  ]
  const edits = new Map([[JSON.stringify(['history-session', 3, 1003, 'Generated']), 'Edited Past']])
  let stored = { sessions: {} }
  let writes = 0
  const cache = {
    get: () => stored,
    async set(value) { writes++; stored = structuredClone(value) },
  }
  const reads = []
  const persistence = {
    async list() { return records },
    async open(id) {
      reads.push(id)
      return { async read() { return { events: logs.get(id) } }, async close() {} }
    },
  }

  const first = createTitleIndex(persistence, key => edits.get(key), async () => [], cache)
  await first.refresh(signal)
  assert.deepEqual(reads, ['history-session', 'single-title', 'untitled'])
  assert.equal(writes, 1)
  assert.deepEqual(first.search('edited'), {
    items: [{ sessionId: 'history-session', title: 'Edited Past' }], hasMore: false,
  })

  // Simulate Host restart: fresh index instance over the same persisted cache.
  reads.length = 0
  const second = createTitleIndex(persistence, key => edits.get(key), async () => [], cache)
  await second.refresh(signal)
  assert.deepEqual(reads, [])
  assert.equal(writes, 1, 'warm restart with no changes performs no cache writes')
  assert.deepEqual(second.search('edited'), {
    items: [{ sessionId: 'history-session', title: 'Edited Past' }], hasMore: false,
  })
  assert.deepEqual(second.search('initial'), {
    items: [{ sessionId: 'history-session', title: 'Initial' }], hasMore: false,
  })
})

test('persisted cold index rebuilds only sessions whose revision changed', async () => {
  const signal = new AbortController().signal
  const logs = new Map([
    ['unchanged', events],
    ['changed', [title(1, 'Alpha', fallback), title(2, 'Beta', user)]],
  ])
  let records = [
    { header: { id: 'unchanged', cwd: '/example', createdAt: 2 }, revision: 'v1' },
    { header: { id: 'changed', cwd: '/example', createdAt: 1 }, revision: 'v1' },
  ]
  let stored = { sessions: {} }
  let writes = 0
  const cache = {
    get: () => stored,
    async set(value) { writes++; stored = structuredClone(value) },
  }
  const reads = []
  const persistence = {
    async list() { return records },
    async open(id) {
      reads.push(id)
      return { async read() { return { events: logs.get(id) } }, async close() {} }
    },
  }

  await createTitleIndex(persistence, () => undefined, async () => [], cache).refresh(signal)
  assert.equal(writes, 1)

  logs.set('changed', [title(1, 'Alpha', fallback), title(2, 'Beta', user), title(3, 'Gamma', user)])
  records = [
    records[0],
    { ...records[1], revision: 'v2' },
  ]
  reads.length = 0
  const restarted = createTitleIndex(persistence, () => undefined, async () => [], cache)
  await restarted.refresh(signal)
  assert.deepEqual(reads, ['changed'])
  assert.equal(writes, 2)
  assert.deepEqual(restarted.search('beta'), {
    items: [{ sessionId: 'changed', title: 'Beta' }], hasMore: false,
  })

  // Subsequent restart reuses the updated v2 cache without reading any logs.
  reads.length = 0
  const afterRestart = createTitleIndex(persistence, () => undefined, async () => [], cache)
  await afterRestart.refresh(signal)
  assert.deepEqual(reads, [])
  assert.equal(writes, 2)
  assert.deepEqual(afterRestart.search('beta'), {
    items: [{ sessionId: 'changed', title: 'Beta' }], hasMore: false,
  })
})

test('persisted cold index removes entries for deleted sessions without re-reading remaining ones', async () => {
  const signal = new AbortController().signal
  let records = [
    { header: { id: 'kept', cwd: '/example', createdAt: 2 }, revision: 'v1' },
    { header: { id: 'deleted', cwd: '/example', createdAt: 1 }, revision: 'v1' },
  ]
  let stored = { sessions: {} }
  let writes = 0
  const cache = {
    get: () => stored,
    async set(value) { writes++; stored = structuredClone(value) },
  }
  const reads = []
  const persistence = {
    async list() { return records },
    async open(id) {
      reads.push(id)
      return { async read() { return { events } }, async close() {} }
    },
  }

  const index = createTitleIndex(persistence, () => undefined, async () => [], cache)
  await index.refresh(signal)
  assert.deepEqual(Object.keys(stored.sessions).sort(), ['deleted', 'kept'])
  assert.equal(writes, 1)

  records = [records[0]]
  reads.length = 0
  await index.refresh(signal)
  assert.deepEqual(reads, [])
  assert.equal(writes, 2)
  assert.deepEqual(Object.keys(stored.sessions), ['kept'])
  assert.deepEqual(index.search('initial'), {
    items: [{ sessionId: 'kept', title: 'Initial' }], hasMore: false,
  })

  // Deletion occurring while Host is offline is also cleaned up on restart.
  stored.sessions['offline-deleted'] = { version: TITLE_INDEX_CACHE_VERSION, revision: 'v1', titles: [] }
  reads.length = 0
  const restarted = createTitleIndex(persistence, () => undefined, async () => [], cache)
  await restarted.refresh(signal)
  assert.deepEqual(reads, [])
  assert.equal(writes, 3)
  assert.deepEqual(Object.keys(stored.sessions), ['kept'])
})

test('corrupted, invalid, or version-mismatched cached entries rebuild per-session without breaking valid ones', async () => {
  const signal = new AbortController().signal
  const records = [
    { header: { id: 'valid', cwd: '/example', createdAt: 5 }, revision: 'v1' },
    { header: { id: 'wrong-version', cwd: '/example', createdAt: 4 }, revision: 'v1' },
    { header: { id: 'malformed', cwd: '/example', createdAt: 3 }, revision: 'v1' },
    { header: { id: 'bad-seq', cwd: '/example', createdAt: 2 }, revision: 'v1' },
    { header: { id: 'duplicate-title', cwd: '/example', createdAt: 1 }, revision: 'v1' },
  ]
  let stored = {
    sessions: {
      valid: {
        version: TITLE_INDEX_CACHE_VERSION,
        revision: 'v1',
        titles: [
          { seq: 1, time: 1001, title: 'Cached Past' },
          { seq: 2, time: 1002, title: 'Cached Current' },
        ],
      },
      'wrong-version': {
        version: TITLE_INDEX_CACHE_VERSION + 1,
        revision: 'v1',
        titles: [{ seq: 1, time: 1001, title: 'Stale Version' }],
      },
      malformed: 'corrupted-entry',
      'bad-seq': {
        version: TITLE_INDEX_CACHE_VERSION,
        revision: 'v1',
        titles: [
          { seq: 4, time: 1004, title: 'Out Of Order' },
          { seq: 2, time: 1002, title: 'Earlier Seq' },
        ],
      },
      'duplicate-title': {
        version: TITLE_INDEX_CACHE_VERSION,
        revision: 'v1',
        titles: [
          { seq: 1, time: 1001, title: 'Same' },
          { seq: 2, time: 1002, title: 'Same' },
        ],
      },
    },
  }
  let writes = 0
  const cache = {
    get: () => stored,
    async set(value) { writes++; stored = structuredClone(value) },
  }
  const reads = []
  const persistence = {
    async list() { return records },
    async open(id) {
      reads.push(id)
      return { async read() { return { events } }, async close() {} }
    },
  }

  const repaired = createTitleIndex(persistence, () => undefined, async () => [], cache)
  await repaired.refresh(signal)
  assert.deepEqual(reads, ['wrong-version', 'malformed', 'bad-seq', 'duplicate-title'])
  assert.equal(writes, 1)
  assert.deepEqual(repaired.search('cached past'), {
    items: [{ sessionId: 'valid', title: 'Cached Past' }], hasMore: false,
  })
  assert.deepEqual(repaired.search('initial').items.map(item => item.sessionId), [
    'wrong-version', 'malformed', 'bad-seq', 'duplicate-title',
  ])

  // After repair, a subsequent restart skips reading all sessions.
  reads.length = 0
  await createTitleIndex(persistence, () => undefined, async () => [], cache).refresh(signal)
  assert.deepEqual(reads, [])
  assert.equal(writes, 1)

  // Whole-cache corruption also degrades cleanly and self-heals.
  stored = 'not-an-object'
  reads.length = 0
  const rebuiltAll = createTitleIndex(persistence, () => undefined, async () => [], cache)
  await rebuiltAll.refresh(signal)
  assert.deepEqual(reads, ['valid', 'wrong-version', 'malformed', 'bad-seq', 'duplicate-title'])
  assert.equal(writes, 2)
  assert.equal(stored.sessions.valid.version, TITLE_INDEX_CACHE_VERSION)
})

test('a transient cache write failure does not block indexing and retries on the next reconciliation', async () => {
  const signal = new AbortController().signal
  const records = [{ header: { id: 'session-1', cwd: '/example', createdAt: 1 }, revision: 'v1' }]
  let stored = { sessions: {} }
  let failWrite = true
  let writes = 0
  const cache = {
    get: () => stored,
    async set(value) {
      writes++
      if (failWrite) throw new Error('disk full')
      stored = structuredClone(value)
    },
  }
  const reads = []
  const index = createTitleIndex({
    async list() { return records },
    async open(id) { reads.push(id); return { async read() { return { events } }, async close() {} } },
  }, () => undefined, async () => [], cache)

  await index.refresh(signal)
  assert.equal(index.ready, true)
  assert.equal(writes, 1)
  assert.deepEqual(index.search('initial'), { items: [{ sessionId: 'session-1', title: 'Initial' }], hasMore: false })
  assert.deepEqual(stored, { sessions: {} })

  failWrite = false
  await index.refresh(signal)
  assert.deepEqual(reads, ['session-1'], 'did not re-read unchanged log while retrying cache write')
  assert.equal(writes, 2)
  assert.ok(stored.sessions['session-1'])
})

test('320 cold sessions are read once; searches make no storage calls and reconciliation reads only changed revisions', async () => {
  const record = (id, createdAt, header = {}, formatStatus = undefined) => ({
    header: { id, cwd: '/example', createdAt, ...header }, formatStatus, revision: `revision-${id}`,
  })
  const ordinary = Array.from({ length: 320 }, (_, i) => record(`session-${i}`, -i))
  let records = [record('subagent', 1, { origin: 'subagent' }), record('no-cwd', 2, { cwd: undefined }),
    record('old-format', 3, {}, 'migration-required'), ...ordinary]
  const reads = []
  let lists = 0
  const index = createTitleIndex({
    async list() { lists++; return records },
    async open(id) { reads.push(id); return { async read() { return { events } }, async close() {} } },
  }, () => undefined, async () => assert.fail('observed a cold session'))
  const signal = new AbortController().signal
  assert.equal(index.ready, false)
  await index.refresh(signal)
  assert.equal(index.ready, true)
  for (let i = 0; i < 40; i++) {
    assert.deepEqual(index.search('initial'), {
      items: ordinary.slice(0, TITLE_SEARCH_LIMIT).map(({ header }) => ({ sessionId: header.id, title: 'Initial' })),
      hasMore: true,
    })
    assert.deepEqual(index.search('missing'), { items: [], hasMore: false })
  }
  assert.equal(lists, 1)
  assert.deepEqual(reads, ordinary.map(({ header }) => header.id))
  assert.deepEqual(index.search('initial', id => id === ordinary.at(-1).header.id), {
    items: [{ sessionId: ordinary.at(-1).header.id, title: 'Initial' }], hasMore: false,
  }, 'archive scope applies before truncation')
  records = records.filter(entry => entry !== ordinary[0]).map(entry => entry === ordinary[1] ? { ...entry, revision: 'new' } : entry)
  await index.refresh(signal)
  assert.equal(lists, 2)
  assert.deepEqual(reads.slice(ordinary.length), [ordinary[1].header.id])
  assert.equal(index.search('initial').items[0].sessionId, ordinary[1].header.id)
})

test('live append updates the renamed title without reopening or rescanning the log', async () => {
  const header = { id: 'example-session', cwd: '/example', createdAt: 1 }
  const edits = new Map()
  let snapshots = 0
  const index = createTitleIndex({ async list() { return [] }, async open() { assert.fail('opened a live session') } },
    key => edits.get(key), async () => { snapshots++; return events })
  const session = { id: header.id, header }
  await index.track(session)
  assert.deepEqual(index.search('renamed'), { items: [], hasMore: false })
  index.onEvent(session, title(6, 'New current', user))
  index.onEvent(session, title(6, 'New current', user))
  assert.deepEqual(index.search('renamed').items, [{ sessionId: header.id, title: 'Renamed' }])
  edits.set(JSON.stringify([header.id, 4, 1004, 'Renamed']), 'Edited past')
  assert.deepEqual(index.search('renamed').items, [])
  assert.deepEqual(index.search('edited').items, [{ sessionId: header.id, title: 'Edited past' }])
  assert.equal(snapshots, 1)
})

test('initial queries return indexed hits while a slow cold session is still loading', async () => {
  const slow = Promise.withResolvers()
  const header = (id, createdAt) => ({ id, createdAt, cwd: '/example' })
  const index = createTitleIndex({
    async list() { return [
      { header: header('quick', 2), revision: 'v1' }, { header: header('slow', 1), revision: 'v1' },
    ] },
    async open(id) { return { async read() { if (id === 'slow') await slow.promise; return { events } }, async close() {} } },
  }, () => undefined, async () => [])
  const signal = new AbortController().signal
  const building = index.refresh(signal)
  const first = await index.searchWhenAvailable('initial', () => true, signal, building)
  assert.equal(index.ready, false)
  assert.deepEqual(first, { items: [{ sessionId: 'quick', title: 'Initial' }], hasMore: true })
  const empty = index.searchWhenAvailable('not present', () => true, signal, building)
  slow.resolve()
  await building
  assert.deepEqual(await empty, { items: [], hasMore: false })
})

test('one cancelled startup waiter neither hangs nor cancels the shared backfill', async () => {
  const caller = new AbortController()
  const backfill = Promise.withResolvers()
  const first = awaitIndex(backfill.promise, caller.signal)
  const second = awaitIndex(backfill.promise, new AbortController().signal)
  caller.abort(new DOMException('Timed out', 'TimeoutError'))
  await assert.rejects(first, { name: 'TimeoutError' })
  backfill.resolve()
  await second
})
