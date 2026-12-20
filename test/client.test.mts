import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { createHistorySearch as connectHistorySearch, TITLE_SEARCH_SERVICE } from '@miorin/dsh-session-list/search'
import { renameSession } from '../src/client/rename.ts'
import { createHistorySearch } from '../lib/client-search.js'

let registration
globalThis.window = { __ModuleLoader__: { load(entry) { registration = entry } } }
await import('../client.js')
delete globalThis.window

const id = 'dsh-session-title-history'
const require = createRequire(import.meta.url)
const plugin = registration.factory(name => name === '@deepseek-ai/dsh-client-ui-primitives'
  ? { IconClockOutlineRegular: () => null }
  : require(name))

function mountClient() {
  const entries = new Map()
  const services = new Map()
  const disposers = []
  let dictionaries
  let contribution
  const locale = {
    register(namespace, copy) {
      assert.equal(namespace, id)
      dictionaries = copy
      return () => { dictionaries = undefined }
    },
    bind(namespace) {
      assert.equal(namespace, id)
      return (key, params) => dictionaries.en[key].replace('{title}', () => params.title)
    },
  }
  plugin.apply({
    effect: effect => disposers.push(effect()),
    provide(name, value) {
      services.set(name, value)
      disposers.push(() => services.delete(name))
    },
    locale,
    sessions: {},
    slots: {
      inject(slot, register) { return register() },
      register(options, component) {
        assert.equal(options.id ?? options.key, id)
        assert.equal(typeof component, 'function')
        entries.set(options.name, component)
        return () => entries.delete(options.name)
      },
    },
    contextMenus: {
      register(menu) {
        assert.equal(contribution, undefined)
        contribution = menu
        return () => { contribution = undefined }
      },
    },
  })
  return {
    entries, services, locale,
    get dictionaries() { return dictionaries },
    get contribution() { return contribution },
    dispose() { for (const dispose of disposers.reverse()) dispose() },
  }
}

test('registers one native session action with a keyed icon and disposes its resources', () => {
  assert.equal(registration.id, `@miorin/${id}`)
  assert.deepEqual(plugin.inject, ['locale', 'slots', 'contextMenus', 'sessions'])
  const client = mountClient()
  const { entries, services, dictionaries, contribution, locale } = client
  assert.deepEqual([...services.keys()], ['sessionTitleHistorySearch'])
  assert.deepEqual([...entries.keys()], ['shell.overlay', 'contextMenu.icon'])
  assert.equal(contribution.target, 'session')
  assert.equal(contribution.order, 449)
  assert.deepEqual(contribution.observe(), [locale])
  const [{ run, ...action }] = contribution.resolve({ sessionId: 'session-one', displayTitle: 'Example' })
  assert.deepEqual(action, { id: 'open', label: 'Title history', icon: { key: id }, separatorBefore: true })
  assert.equal(typeof run, 'function')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  for (const copy of Object.values(dictionaries)) assert.deepEqual(Object.keys(copy), Object.keys(dictionaries.en))
  client.dispose()
  assert.equal(entries.size, 0)
  assert.equal(client.dictionaries, undefined)
  assert.equal(client.contribution, undefined)
  assert.equal(services.size, 0)
})

test('the shared list can query the registered service in every archive scope until disposal', async t => {
  globalThis.document = { baseURI: 'https://example.test/profile/' }
  t.after(() => { delete globalThis.document })
  const requests = []
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url.pathname + url.search)
    return Response.json({ items: [{ sessionId: 'history', title: 'Old label' }], hasMore: false })
  })
  const client = mountClient()
  const search = connectHistorySearch(client.services)
  const service = client.services.get(TITLE_SEARCH_SERVICE)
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
