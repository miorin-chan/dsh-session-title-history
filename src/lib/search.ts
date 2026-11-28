import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import { displayTitleOf, groupTitleHistory, HISTORY_PATH, type TitleHistory, type TitleRevision } from './history.js'

export const TITLE_SEARCH_PATH = `${HISTORY_PATH}/search`
export const TITLE_SEARCH_SERVICE = 'sessionTitleHistorySearch'
export const TITLE_SEARCH_LIMIT = 20
export const TITLE_SEARCH_QUERY_MAX = 500
export type TitleSearchArchive = 'all' | 'archived' | 'unarchived'
const READ_PARALLELISM = 8

export function isTitleSearchArchive(value: unknown): value is TitleSearchArchive {
  return value === 'all' || value === 'archived' || value === 'unarchived'
}

export interface TitleSearchHit {
  readonly sessionId: SessionId
  readonly title: string
}

export interface TitleSearchPage {
  readonly items: readonly TitleSearchHit[]
  readonly hasMore: boolean
}

/** Use exactly the titles shown by the history dialog, including scoped edits. */
export function matchingPastTitle(rows: readonly TitleRevision[], needle: string): string | undefined {
  const [current, ...past] = groupTitleHistory(rows)
  if (!current) return undefined
  const currentTitle = displayTitleOf(current.revision).toLowerCase()
  return past.map(({ revision }) => displayTitleOf(revision)).find(title => {
    const lower = title.toLowerCase()
    return lower !== currentTitle && lower.includes(needle)
  })
}

/** Match cold and live sessions without resuming them. Keep catalog order, not I/O completion order. */
export async function searchTitleHistory(
  sessionQuery: Pick<Context['sessionQuery'], 'listSessions'>,
  history: Pick<TitleHistory, 'read'>,
  query: string,
  signal: AbortSignal,
  includesSession: (id: SessionId) => boolean = () => true,
): Promise<TitleSearchPage> {
  signal.throwIfAborted()
  const needle = query.trim().toLowerCase()
  if (needle === '') return { items: [], hasMore: false }
  const records = await sessionQuery.listSessions(signal)
  signal.throwIfAborted()
  const candidates = records.filter(({ header, formatStatus }) =>
    header.cwd !== undefined && header.origin !== 'subagent' && formatStatus !== 'migration-required'
    && includesSession(header.id))
  const items: TitleSearchHit[] = []
  for (let offset = 0; offset < candidates.length; offset += READ_PARALLELISM) {
    const batch = await Promise.all(candidates.slice(offset, offset + READ_PARALLELISM).map(async ({ header }) => {
      signal.throwIfAborted()
      try {
        const title = matchingPastTitle(await history.read(header.id, signal), needle)
        return title === undefined ? undefined : { sessionId: header.id, title }
      } catch {
        signal.throwIfAborted()
        // A removed or unreadable log must not hide matches in other sessions.
        return undefined
      }
    }))
    signal.throwIfAborted()
    for (const hit of batch) if (hit !== undefined) items.push(hit)
    if (items.length > TITLE_SEARCH_LIMIT) return { items: items.slice(0, TITLE_SEARCH_LIMIT), hasMore: true }
  }
  return { items, hasMore: false }
}
