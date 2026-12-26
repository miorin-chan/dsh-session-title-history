import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertEightLocaleParity, createTestContext, loadClientBundle } from '@miorin/dsh-plugin-test-kit'
import { createHistorySearch as connectHistorySearch, TITLE_SEARCH_SERVICE } from '@miorin/dsh-session-list/search'
import { renameSession } from '../src/client/rename.ts'
import { createHistorySearch } from '../lib/client-search.js'

const id = 'dsh-session-title-history'
const loaded = loadClientBundle(new URL('../client.js', import.meta.url), {
  expectedId: `@miorin/${id}`,
})
const { plugin } = loaded

function mountClient() {
  let contribution
  const contextMenus = {
    register(menu) {
      assert.equal(contribution, undefined)
      contribution = menu
      return () => { contribution = undefined }
    },
  }
  const ctx = createTestContext({
    activeLocale: 'en',
    services: {
      sessions: {},
      contextMenus,
    },
  })
  const rawProvide = ctx.provide.bind(ctx)
  ctx.provide = (name, value) => {
    rawProvide(name, value)
    ctx.effect(() => () => ctx.removeService(name))
  }
  plugin.apply(ctx)
  return {
    ctx,
    get contribution() { return contribution },
    dispose() {
      ctx.disposeSync()
      ctx.assertClean()
    },
  }
}

test('registers one native session action with a keyed icon and disposes its resources', () => {
  assert.equal(loaded.id, `@miorin/${id}`)
  assert.deepEqual(plugin.inject, ['locale', 'slots', 'contextMenus', 'sessions'])
  const client = mountClient()
  const { ctx, contribution } = client
  assert.ok(ctx.get(TITLE_SEARCH_SERVICE))
  assert.equal(ctx.slots.size, 2)
  assert.ok(ctx.slots.has('shell.overlay'))
  assert.ok(ctx.slots.has('contextMenu.icon'))
  assert.equal(ctx.slots.require('shell.overlay').options.id, id)
  assert.equal(ctx.slots.require('contextMenu.icon').options.key, id)
  assert.equal(typeof ctx.slots.require('shell.overlay').component, 'function')
  assert.equal(typeof ctx.slots.require('contextMenu.icon').component, 'function')
  assert.equal(contribution.target, 'session')
  assert.equal(contribution.order, 449)
  assert.deepEqual(contribution.observe(), [ctx.locale])
  const [{ run, ...action }] = contribution.resolve({ sessionId: 'session-one', displayTitle: 'Example' })
  assert.deepEqual(action, { id: 'open', label: 'Title history', icon: { key: id }, separatorBefore: true })
  assert.equal(typeof run, 'function')
  assertEightLocaleParity(ctx.locale.getNamespace(id))
  client.dispose()
  assert.equal(client.contribution, undefined)
  assert.equal(ctx.get(TITLE_SEARCH_SERVICE), undefined)
})

test('the shared list can query the registered service in every archive scope until disposal', async t => {
  globalThis.document = { baseURI: 'https://example.test/profile/' }
  t.after(() => { delete globalThis.document })
  const requests = []
  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = new URL(String(url))
    requests.push(parsed.pathname + parsed.search)
    return Response.json({ items: [{ sessionId: 'history', title: 'Old label' }], hasMore: false })
  })
  const client = mountClient()
  const search = connectHistorySearch(client.ctx)
  const service = client.ctx.get(TITLE_SEARCH_SERVICE)
  const signal = new AbortController().signal
  const expected = { status: 'ready', items: [{ sessionId: 'history', snippet: 'Matched past title: Old label' }], hasMore: false }
  for (const scope of ['archived', 'unarchived', 'all']) {
    assert.deepEqual(await search('old', signal, scope), expected)
  }
  assert.deepEqual(await service.searchHistory('old', signal), expected)
  client.dispose()
  assert.equal(search('old', signal, 'all'), undefined)
  assert.deepEqual(await service.searchHistory('old', signal), { status: 'unavailable' })
  const path = '/profile/api/session-title-history/search?q=old'
  assert.deepEqual(requests, [`${path}&archive=archived`, `${path}&archive=unarchived`, path, path])
})

test('history search retains archive scope, localizes hits and distinguishes empty, timeout and unavailable', async () => {
  const request = new AbortController()
  const lifetime = new AbortController()
  const deadline = new AbortController()
  let response = { items: [{ sessionId: 'history', title: 'Old label' }], hasMore: true }
  const search = createHistorySearch(title => `Matched past title: ${title}`, lifetime.signal, async (query, signal, archive) => {
    assert.equal(query, 'old')
    assert.equal(archive, 'archived')
    signal.throwIfAborted()
    return response
  }, () => deadline.signal)
  const run = () => search('old', request.signal, 'archived')
  assert.deepEqual(await run(), { status: 'ready', items: [{ sessionId: 'history', snippet: 'Matched past title: Old label' }], hasMore: true })
  response = { items: [], hasMore: false }
  assert.deepEqual(await run(), { status: 'ready', items: [], hasMore: false })
  response = 'timeout'
  assert.deepEqual(await run(), { status: 'timeout' })
  response = 'unavailable'
  assert.deepEqual(await run(), { status: 'unavailable' })
  deadline.abort()
  assert.deepEqual(await run(), { status: 'timeout' })
  lifetime.abort()
  assert.deepEqual(await run(), { status: 'unavailable' })
  request.abort()
  await assert.rejects(run(), { name: 'AbortError' })
})

/** A sessions service whose retained reference exposes the given `rename`. */
function sessionsWith(rename) {
  const acquisitions = []
  return {
    acquisitions,
    async using(target, options, operation) {
      acquisitions.push({ target, options })
      return operation({ binding: { session: { rename } } })
    },
  }
}

test('uses the native rename path for a new title or a restored title', async () => {
  const renames = []
  const sessions = sessionsWith(async title => {
    renames.push(title)
    return { ok: true, value: { title: title.trim(), seq: 9 } }
  })
  assert.equal(await renameSession(sessions, 'session-one', '  New title  '), 'New title')
  assert.equal(await renameSession(sessions, 'session-one', 'Past title'), 'Past title')
  assert.deepEqual(sessions.acquisitions, [
    { target: 'session-one', options: { source: id } },
    { target: 'session-one', options: { source: id } },
  ])
  assert.deepEqual(renames, ['  New title  ', 'Past title'])
})

test('surfaces the Host reason when the rename is refused, and the failure when the Session cannot be acquired', async () => {
  const refused = sessionsWith(async () => ({ ok: false, error: { code: 'session/title-invalid', message: 'Title is too long' } }))
  await assert.rejects(renameSession(refused, 'session-one', 'Past title'), /Title is too long/)
  const unreachable = { async using() { throw new Error('Session is unavailable') } }
  await assert.rejects(renameSession(unreachable, 'session-one', 'Past title'), /Session is unavailable/)
})
