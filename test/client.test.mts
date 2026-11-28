import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { renameSession } from '../src/client/rename.ts'
import { createTitleSearch } from '../lib/client-search.js'

let registration
globalThis.window = { __ModuleLoader__: { load(entry) { registration = entry } } }
await import('../client.js')
delete globalThis.window

const id = 'dsh-session-title-history'
const require = createRequire(import.meta.url)
const plugin = registration.factory(name => name === '@deepseek-ai/dsh-client-ui-primitives'
  ? { IconClockOutlineRegular: () => null }
  : require(name))

test('registers one native session action with a keyed icon and disposes its resources', () => {
  assert.equal(registration.id, `@miorin/${id}`)
  assert.deepEqual(plugin.inject, ['locale', 'slots', 'contextMenus', 'sessions'])
  const entries = new Map()
  const disposers = []
  let dictionaries
  let contribution
  let searchService
  const locale = {
    register(namespace, copy) {
      assert.equal(namespace, id)
      dictionaries = copy
      return () => { dictionaries = undefined }
    },
    bind(namespace) {
      assert.equal(namespace, id)
      return key => dictionaries.en[key]
    },
  }
  plugin.apply({
    effect: effect => disposers.push(effect()),
    provide(name, value) {
      assert.equal(name, 'sessionTitleHistorySearch')
      searchService = value
      disposers.push(() => { searchService = undefined })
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
  assert.equal(typeof searchService.search, 'function')
  assert.deepEqual([...entries.keys()], ['shell.overlay', 'contextMenu.icon'])
  assert.equal(contribution.target, 'session')
  assert.equal(contribution.order, 449)
  assert.deepEqual(contribution.observe(), [locale])
  const [{ run, ...action }] = contribution.resolve({ sessionId: 'session-one', displayTitle: 'Example' })
  assert.deepEqual(action, { id: 'open', label: 'Title history', icon: { key: id }, separatorBefore: true })
  assert.equal(typeof run, 'function')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  for (const copy of Object.values(dictionaries)) assert.deepEqual(Object.keys(copy), Object.keys(dictionaries.en))
  for (const dispose of disposers.reverse()) dispose()
  assert.equal(entries.size, 0)
  assert.equal(dictionaries, undefined)
  assert.equal(contribution, undefined)
  assert.equal(searchService, undefined)
})

test('unified search deduplicates, retains native order and snippets, and falls back while unplugged', async () => {
  const request = new AbortController()
  const lifetime = new AbortController()
  const body = { ok: true, value: { items: [
    { sessionId: 'both', snippet: 'body match' },
    { sessionId: 'body', snippet: 'body only' },
  ], hasMore: true } }
  let calls = 0
  let available = true
  const search = createTitleSearch(async (query, signal) => {
    assert.equal(query, ' old ')
    assert.equal(signal, request.signal)
    return body
  }, title => `Matched past title: ${title}`, lifetime.signal, async (query, signal, archive) => {
    calls++
    assert.equal(query, 'old')
    assert.equal(archive, 'archived')
    signal.throwIfAborted()
    if (!available) throw new Error('history unavailable')
    return { items: [
      { sessionId: 'both', title: 'Old label' },
      { sessionId: 'history', title: 'Older label' },
      { sessionId: 'history', title: 'Repeated label' },
    ], hasMore: false }
  })
  assert.deepEqual(await search(' old ', request.signal, 'archived'), { ok: true, value: { items: [
    { sessionId: 'both', snippet: 'Matched past title: Old label · body match' },
    { sessionId: 'body', snippet: 'body only' },
    { sessionId: 'history', snippet: 'Matched past title: Older label' },
  ], hasMore: true } })
  available = false
  assert.equal(await search(' old ', request.signal, 'archived'), body)
  lifetime.abort()
  assert.equal(await search(' old ', request.signal, 'archived'), body)
  assert.equal(calls, 2)
  request.abort()
  await assert.rejects(search(' old ', request.signal, 'archived'), { name: 'AbortError' })
})

test('a native transport failure does not suppress a history hit or disappear when neither search works', async () => {
  const signal = new AbortController().signal
  const broken = new Error('body transport failed')
  let items = [{ sessionId: 'history', title: 'Old label' }]
  const search = createTitleSearch(async () => { throw broken }, title => title, signal, async () => ({ items, hasMore: false }))
  assert.deepEqual(await search('old', signal), { ok: true, value: {
    items: [{ sessionId: 'history', snippet: 'Old label' }], hasMore: false,
  } })
  items = []
  await assert.rejects(search('old', signal), error => error === broken)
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
