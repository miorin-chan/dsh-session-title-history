import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { test } from 'node:test'
import { apply, inject } from '../index.js'
import { groupTitleHistory, HISTORY_PATH, titleHistory } from '../lib/history.js'
import { TITLE_SEARCH_LIMIT, TITLE_SEARCH_PATH } from '../lib/search.js'
import { awaitIndex, createTitleIndex } from '../lib/title-index.js'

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
  await apply({
    effect: effect => disposers.push(effect()),
    on: () => {},
    sessionPersistence: {
      async list() { return [{ header: { id: 'example-session', cwd: '/example', createdAt: 1 }, revision: 'v1' }] },
      async open() { return { async read() { return { events } }, async close() {} } },
    },
    get(name) {
      if (name === 'sessions') return { list: () => [] }
      assert.equal(name, 'workspaceRegistry')
      return { archivedSessionIds: ['example-session'] }
    },
    storageDomain: {
      async open(spec) {
        assert.equal(spec.name, 'session_title_history')
        const { valueSchema } = spec.tables.edits
        assert.equal(valueSchema.parse('Title'), 'Title')
        assert.equal(valueSchema.safeParse('Title').success, true)
        assert.equal(valueSchema.safeParse('').success, false)
        assert.equal(valueSchema.safeParse(null).success, false)
        assert.throws(() => valueSchema.parse(''), TypeError)
        assert.throws(() => valueSchema.parse(42), TypeError)
        assert.ok(statSync(new URL('../index.js', import.meta.url)).size < 15_000)
        return {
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
