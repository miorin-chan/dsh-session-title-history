import type { HistorySearchOutcome, SearchArchive } from '@miorin/dsh-session-list/search'
import { TITLE_SEARCH_LIMIT, TITLE_SEARCH_PATH, type TitleSearchHit, type TitleSearchPage } from './search.js'

type LoadHistoryHits = (query: string, signal: AbortSignal, archive: SearchArchive) => Promise<TitleSearchPage | 'timeout' | 'unavailable'>
type TransportFetch = (input: string, init?: RequestInit) => Promise<Response>

const CLIENT_DEADLINE_MS = 5000

function titleHit(value: unknown): value is TitleSearchHit {
  return value !== null && typeof value === 'object' && 'sessionId' in value && 'title' in value
    && typeof value.sessionId === 'string' && value.sessionId.length > 0 && typeof value.title === 'string'
}

async function loadHistoryHits(
  query: string,
  signal: AbortSignal,
  archive: SearchArchive,
  send: TransportFetch = fetch,
): ReturnType<LoadHistoryHits> {
  const url = new URL(TITLE_SEARCH_PATH.slice(1), document.baseURI)
  url.searchParams.set('q', query)
  if (archive !== 'all') url.searchParams.set('archive', archive)
  const response = await send(url.href, { signal })
  if (response.status === 504) return 'timeout'
  if (!response.ok) return 'unavailable'
  const data: unknown = await response.json()
  if (data === null || typeof data !== 'object' || !('items' in data) || !Array.isArray(data.items)
    || data.items.length > TITLE_SEARCH_LIMIT || !data.items.every(titleHit)
    || !('hasMore' in data) || typeof data.hasMore !== 'boolean') return 'unavailable'
  return { items: data.items, hasMore: data.hasMore }
}

/** A separate lane: the consumer can paint native results without awaiting us. */
export function createHistorySearch(
  label: (title: string) => string,
  lifetime: AbortSignal,
  load?: LoadHistoryHits,
  deadlineAfter: () => AbortSignal = () => AbortSignal.timeout(CLIENT_DEADLINE_MS),
  send: TransportFetch = fetch,
) {
  const runLoad = load ?? ((query, signal, archive) => loadHistoryHits(query, signal, archive, send))
  return async (query: string, signal: AbortSignal, archive: SearchArchive = 'all'): Promise<HistorySearchOutcome> => {
    signal.throwIfAborted()
    if (lifetime.aborted) return { status: 'unavailable' }
    const deadline = deadlineAfter()
    const combined = AbortSignal.any([signal, lifetime, deadline])
    let history: Awaited<ReturnType<LoadHistoryHits>>
    try {
      history = await runLoad(query, combined, archive)
    } catch {
      history = 'unavailable'
    }
    signal.throwIfAborted()
    if (lifetime.aborted) return { status: 'unavailable' }
    if (deadline.aborted) return { status: 'timeout' }
    if (typeof history === 'string') return { status: history }
    return {
      status: 'ready', hasMore: history.hasMore,
      items: history.items.map(({ sessionId, title }) => ({ sessionId, snippet: label(title) })),
    }
  }
}
