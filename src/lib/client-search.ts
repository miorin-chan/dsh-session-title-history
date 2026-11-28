import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { TITLE_SEARCH_LIMIT, TITLE_SEARCH_PATH, TITLE_SEARCH_QUERY_MAX, type TitleSearchArchive, type TitleSearchHit, type TitleSearchPage } from './search.js'

type NativeSearch = Context['sessions']['search']
type TitleSearch = (query: string, signal: AbortSignal, archive?: TitleSearchArchive) => ReturnType<NativeSearch>
type LoadHistoryHits = (query: string, signal: AbortSignal, archive: TitleSearchArchive) => Promise<TitleSearchPage>
const EMPTY_PAGE: TitleSearchPage = { items: [], hasMore: false }

function titleHit(value: unknown): value is TitleSearchHit {
  return value !== null && typeof value === 'object' && 'sessionId' in value && 'title' in value
    && typeof value.sessionId === 'string' && value.sessionId.length > 0 && typeof value.title === 'string'
}

export async function loadHistoryHits(query: string, signal: AbortSignal, archive: TitleSearchArchive): Promise<TitleSearchPage> {
  const url = new URL(TITLE_SEARCH_PATH.slice(1), document.baseURI)
  url.searchParams.set('q', query)
  if (archive !== 'all') url.searchParams.set('archive', archive)
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
  if (!response.ok) return EMPTY_PAGE
  const data: unknown = await response.json()
  if (data === null || typeof data !== 'object' || !('items' in data) || !Array.isArray(data.items)
    || data.items.length > TITLE_SEARCH_LIMIT || !data.items.every(titleHit)
    || !('hasMore' in data) || typeof data.hasMore !== 'boolean') return EMPTY_PAGE
  return { items: data.items, hasMore: data.hasMore }
}

/** Preserve the native body page; enrich its duplicates and append history-only hits. */
export function createTitleSearch(
  native: NativeSearch,
  label: (title: string) => string,
  lifetime: AbortSignal,
  load: LoadHistoryHits = loadHistoryHits,
): TitleSearch {
  return async (query, signal, archive = 'all') => {
    signal.throwIfAborted()
    const phrase = query.trim()
    if (lifetime.aborted || phrase === '' || phrase.length > TITLE_SEARCH_QUERY_MAX || phrase.includes('\0')) {
      return native(query, signal)
    }
    const historySignal = AbortSignal.any([signal, lifetime])
    const [bodyOutcome, history] = await Promise.all([
      Promise.resolve().then(() => native(query, signal)).then(result => ({ result }), (error: unknown) => ({ error })),
      load(phrase, historySignal, archive).catch(() => EMPTY_PAGE),
    ])
    signal.throwIfAborted()
    if (lifetime.aborted || history.items.length === 0) {
      if ('error' in bodyOutcome) throw bodyOutcome.error
      return bodyOutcome.result
    }
    const body = 'result' in bodyOutcome ? bodyOutcome.result : undefined
    const items = new Map<SessionId, { sessionId: SessionId; snippet: string }>()
    if (body?.ok) for (const hit of body.value.items) items.set(hit.sessionId, hit)
    const matched = new Set<SessionId>()
    for (const hit of history.items) {
      if (matched.has(hit.sessionId)) continue
      matched.add(hit.sessionId)
      const bodySnippet = items.get(hit.sessionId)?.snippet
      const oldTitle = label(hit.title)
      items.set(hit.sessionId, {
        sessionId: hit.sessionId,
        snippet: bodySnippet ? `${oldTitle} · ${bodySnippet}` : oldTitle,
      })
    }
    return { ok: true, value: { items: [...items.values()], hasMore: history.hasMore || (body?.ok === true && body.value.hasMore) } }
  }
}
