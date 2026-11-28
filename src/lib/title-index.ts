import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence, SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { editKey, type TitleRevision } from './history.js'
import { TITLE_SEARCH_LIMIT, type TitleSearchHit, type TitleSearchPage } from './search.js'

const READ_PARALLELISM = 8
const READ_DEADLINE_MS = 10_000

type Title = Pick<TitleRevision, 'seq' | 'time' | 'title'> & { readonly editKey: string }
interface IndexedSession {
  readonly header: SessionHeader
  readonly titles: Title[]
  readonly revision?: SessionPersistenceRevision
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
) {
  let cold = new Map<SessionId, IndexedSession>()
  const live = new Map<SessionId, IndexedSession>()
  const detached = new Map<SessionId, number>()
  let detachGeneration = 0
  let ordered: IndexedSession[] | undefined
  let refreshInFlight: Promise<void> | undefined
  let ready = false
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
    const next = new Map<SessionId, IndexedSession>()
    if (!ready) cold = next
    for (let offset = 0; offset < records.length; offset += READ_PARALLELISM) {
      await Promise.all(records.slice(offset, offset + READ_PARALLELISM).map(async ({ header, revision }) => {
        signal.throwIfAborted()
        const previous = previousCold.get(header.id)
        if (previous?.revision === revision) {
          next.set(header.id, previous)
          return
        }
        // Live entries already reflect committed title events. Reconcile the durable copy when they detach.
        const gone = detached.get(header.id)
        if (live.has(header.id) && (gone === undefined || gone > generation)) return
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
