import { TITLE_SEARCH_LIMIT, TITLE_SEARCH_PATH, type TitleSearchArchive, type TitleSearchHit, type TitleSearchPage } from './search.js'

type LoadHistoryHits = (query: string, signal: AbortSignal, archive: TitleSearchArchive) => Promise<TitleSearchPage | 'timeout' | 'unavailable'>
export type HistorySearchOutcome = {
  readonly status: 'ready'
  readonly items: readonly { sessionId: TitleSearchHit['sessionId']; snippet: string }[]
  readonly hasMore: boolean
} | { readonly status: 'timeout' | 'unavailable' }

const CLIENT_DEADLINE_MS = 5000

function titleHit(value: unknown): value is TitleSearchHit {
  return value !== null && typeof value === 'object' && 'sessionId' in value && 'title' in value
    && typeof value.sessionId === 'string' && value.sessionId.length > 0 && typeof value.title === 'string'
}

async function loadHistoryHits(query: string, signal: AbortSignal, archive: TitleSearchArchive): ReturnType<LoadHistoryHits> {
  const url = new URL(TITLE_SEARCH_PATH.slice(1), document.baseURI)
  url.searchParams.set('q', query)
  if (archive !== 'all') url.searchParams.set('archive', archive)
  const response = await fetch(url, { signal })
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
  load: LoadHistoryHits = loadHistoryHits,
  deadlineAfter: () => AbortSignal = () => AbortSignal.timeout(CLIENT_DEADLINE_MS),
) {
  return async (query: string, signal: AbortSignal, archive: TitleSearchArchive = 'all'): Promise<HistorySearchOutcome> => {
    signal.throwIfAborted()
    if (lifetime.aborted) return { status: 'unavailable' }
    const deadline = deadlineAfter()
    const combined = AbortSignal.any([signal, lifetime, deadline])
    let history: Awaited<ReturnType<LoadHistoryHits>>
    try {
      history = await load(query, combined, archive)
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
