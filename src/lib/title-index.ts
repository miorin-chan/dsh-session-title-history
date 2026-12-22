import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence, SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { editKey, isTitleSequence, type TitleRevision } from './history.js'
import { TITLE_SEARCH_LIMIT, type TitleSearchHit, type TitleSearchPage } from './search.js'

const READ_PARALLELISM = 8
const READ_DEADLINE_MS = 10_000
export const TITLE_INDEX_CACHE_VERSION = 1

type StoredTitle = Pick<TitleRevision, 'seq' | 'time' | 'title'>
type Title = StoredTitle & { readonly editKey: string }
interface IndexedSession {
  readonly header: SessionHeader
  readonly titles: Title[]
  readonly revision?: SessionPersistenceRevision
}

export interface TitleIndexCache {
  get(): unknown
  set(value: unknown): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeCached(
  header: SessionHeader,
  raw: unknown,
  revision: SessionPersistenceRevision,
): IndexedSession | undefined {
  if (!isRecord(raw) || raw.version !== TITLE_INDEX_CACHE_VERSION || raw.revision !== revision || !Array.isArray(raw.titles)) {
    return undefined
  }
  const titles: Title[] = []
  for (const item of raw.titles) {
    if (!isRecord(item) || !isTitleSequence(item.seq)
      || typeof item.time !== 'number' || !Number.isFinite(item.time)
      || typeof item.title !== 'string') {
      return undefined
    }
    const previous = titles.at(-1)
    if (previous !== undefined && (item.seq <= previous.seq || item.title === previous.title)) return undefined
    const stored = { seq: item.seq, time: item.time, title: item.title }
    titles.push({ ...stored, editKey: editKey(header.id, stored) })
  }
  return { header, titles, revision }
}

function serializeCache(entries: ReadonlyMap<SessionId, IndexedSession>) {
  const sessions: Record<string, { version: number; revision: string; titles: StoredTitle[] }> = {}
  for (const [id, entry] of entries) {
    if (entry.revision === undefined) continue
    sessions[id] = {
      version: TITLE_INDEX_CACHE_VERSION,
      revision: entry.revision,
      titles: entry.titles.map(({ seq, time, title }) => ({ seq, time, title })),
    }
  }
  return { sessions }
}

function nextProgress() {
  let resolve: () => void = () => {}
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function compareHeaders(a: SessionHeader, b: SessionHeader): number {
  return b.createdAt - a.createdAt || a.id.localeCompare(b.id)
}

function eligible(header: SessionHeader): boolean {
  return header.cwd !== undefined && header.origin !== 'subagent'
}

function append(entry: IndexedSession, event: SessionEvent<'session/title'>): void {
  const previous = entry.titles.at(-1)
  const { seq, time, data: { title } } = event
  // An initial live snapshot can already include the rest of an append batch.
  if (previous !== undefined && (seq <= previous.seq || title === previous.title)) return
  const revision = { seq, time, title }
  entry.titles.push({ ...revision, editKey: editKey(entry.header.id, revision) })
}

function collect(header: SessionHeader, events: readonly SessionEvent[], revision?: SessionPersistenceRevision): IndexedSession {
  const entry: IndexedSession = { header, titles: [], revision }
  for (const event of events) if (event.type === 'session/title') append(entry, event)
  return entry
}

/** Keep only title writes, never retain a Session or its message log. Cold reconciliation runs off the query path. */
export function createTitleIndex(
  persistence: Pick<SessionPersistence, 'list' | 'open'>,
  readEdit: (key: string) => string | undefined,
  readLive: (id: SessionId) => Promise<readonly SessionEvent[]>,
  cache?: TitleIndexCache,
) {
  let cold = new Map<SessionId, IndexedSession>()
  const live = new Map<SessionId, IndexedSession>()
  const detached = new Map<SessionId, number>()
  let detachGeneration = 0
  let ordered: IndexedSession[] | undefined
  let refreshInFlight: Promise<void> | undefined
  let ready = false
  let cacheSynced = false
  let progress = nextProgress()

  function publish(): void {
    ordered = undefined
    const previous = progress
    progress = nextProgress()
    previous.resolve()
  }

  const initializing = new Map<SessionId, SessionEvent<'session/title'>[]>()

  async function track(session: Session): Promise<void> {
    const { header } = session
    if (!eligible(header)) return
    const pending: SessionEvent<'session/title'>[] = []
    initializing.set(header.id, pending)
    detached.delete(header.id)
    try {
      const snapshot = await readLive(header.id)
      if (initializing.get(header.id) !== pending) return
      const entry = collect(header, snapshot)
      for (const event of pending) append(entry, event)
      live.set(header.id, entry)
      publish()
    } catch {
      // A disposed or unreadable session must not interrupt creation of any agent.
    } finally {
      if (initializing.get(header.id) === pending) initializing.delete(header.id)
    }
  }

  function onEvent(session: Session, event: SessionEvent): void {
    if (event.type !== 'session/title') return
    const pending = initializing.get(session.id)
    if (pending !== undefined) {
      pending.push(event)
    } else {
      const indexed = live.get(session.id)
      if (indexed === undefined || detached.has(session.id)) void track(session)
      else {
        append(indexed, event)
        if (!ready) publish()
      }
    }
  }

  function detach(sessionId: SessionId): void {
    initializing.delete(sessionId)
    if (live.has(sessionId)) detached.set(sessionId, ++detachGeneration)
  }

  async function reconcile(signal: AbortSignal): Promise<void> {
    const generation = detachGeneration
    const records = (await persistence.list({ signal })).filter(({ header, formatStatus }) =>
      eligible(header) && formatStatus !== 'migration-required')
      .sort((a, b) => compareHeaders(a.header, b.header))
    signal.throwIfAborted()
    const previousCold = cold
    const rawCache = cache?.get()
    const cachedSessions = isRecord(rawCache) && isRecord(rawCache.sessions) ? rawCache.sessions : undefined
    const cachedOf = (header: SessionHeader, revision: SessionPersistenceRevision) =>
      cachedSessions !== undefined && Object.hasOwn(cachedSessions, header.id)
        ? decodeCached(header, cachedSessions[header.id], revision)
        : undefined
    let cacheDirty = cache !== undefined && cachedSessions === undefined
    const next = new Map<SessionId, IndexedSession>()
    if (!ready) cold = next
    const toRead: typeof records = []
    for (const record of records) {
      const { header, revision } = record
      const previous = previousCold.get(header.id)
      if (previous?.revision === revision) {
        next.set(header.id, previous)
        if (cache !== undefined && !cacheSynced && !cacheDirty && cachedOf(header, revision) === undefined) {
          cacheDirty = true
        }
        continue
      }
      const cached = cachedOf(header, revision)
      if (cached !== undefined) {
        next.set(header.id, cached)
        continue
      }
      // Live entries already reflect committed title events. Reconcile the durable copy when they detach.
      const gone = detached.get(header.id)
      if (live.has(header.id) && (gone === undefined || gone > generation)) continue
      toRead.push(record)
    }
    if (!ready && next.size > 0 && toRead.length > 0) publish()
    for (let offset = 0; offset < toRead.length; offset += READ_PARALLELISM) {
      await Promise.all(toRead.slice(offset, offset + READ_PARALLELISM).map(async ({ header, revision }) => {
        signal.throwIfAborted()
        const previous = previousCold.get(header.id)
        try {
          const readSignal = AbortSignal.any([signal, AbortSignal.timeout(READ_DEADLINE_MS)])
          const entry = await awaitIndex((async () => {
            const handle = await persistence.open(header.id, 'read', { signal: readSignal })
            try {
              const { events } = await handle.read(0, undefined, { signal: readSignal })
              readSignal.throwIfAborted()
              return collect(header, events, revision)
            } finally {
              await handle.close()
            }
          })(), readSignal)
          next.set(header.id, entry)
          cacheDirty = true
          if (!ready) publish()
        } catch {
          signal.throwIfAborted()
          // An unreadable log is isolated; a later reconciliation can retry it.
          if (previous) next.set(header.id, previous)
        }
      }))
      if (!ready) publish()
    }
    signal.throwIfAborted()
    cold = next
    for (const [id, value] of detached) if (value <= generation) {
      detached.delete(id)
      live.delete(id)
    }
    ready = true
    publish()
    if (cache === undefined) return
    if (!cacheDirty && cachedSessions !== undefined) {
      cacheDirty = Object.keys(cachedSessions).some(id => !next.has(id as SessionId))
    }
    if (!cacheDirty) {
      cacheSynced = true
      return
    }
    try {
      await cache.set(serializeCache(next))
      cacheSynced = true
    } catch {
      cacheSynced = false
    }
  }

  function refresh(signal: AbortSignal): Promise<void> {
    return refreshInFlight ??= reconcile(signal).finally(() => { refreshInFlight = undefined })
  }

  function search(query: string, includesSession: (id: SessionId) => boolean = () => true): TitleSearchPage {
    const needle = query.trim().toLowerCase()
    const items: TitleSearchHit[] = []
    if (!needle) return { items, hasMore: false }
    ordered ??= [...new Map([...cold, ...live]).values()].sort((a, b) => compareHeaders(a.header, b.header))
    for (const { header, titles } of ordered) {
      if (titles.length < 2 || !includesSession(header.id)) continue
      const current = titles.at(-1)!.title.toLowerCase()
      for (let i = titles.length - 2; i >= 0; i--) {
        const revision = titles[i]
        const title = readEdit(revision.editKey) ?? revision.title
        const lower = title.toLowerCase()
        if (lower === current || !lower.includes(needle)) continue
        if (items.length === TITLE_SEARCH_LIMIT) return { items, hasMore: true }
        items.push({ sessionId: header.id, title })
        break
      }
    }
    return { items, hasMore: false }
  }

  async function searchWhenAvailable(query: string, includesSession: (id: SessionId) => boolean, signal: AbortSignal, work: Promise<void>): Promise<TitleSearchPage> {
    for (;;) {
      signal.throwIfAborted()
      const page = search(query, includesSession)
      if (ready) return page
      if (page.items.length > 0) return { ...page, hasMore: true }
      await awaitIndex(Promise.race([progress.promise, work]), signal)
    }
  }

  return { track, onEvent, detach, refresh, search, searchWhenAvailable, get ready() { return ready } }
}

/** Requests may stop waiting for shared backfill without cancelling work for other callers. */
export async function awaitIndex<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let abort: () => void = () => {}
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([work, cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
