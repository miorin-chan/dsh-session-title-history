export const TITLE_SEARCH_PATH = '/api/session-title-history/search'
export const TITLE_SEARCH_SERVICE = 'sessionTitleHistorySearch'
export const TITLE_SEARCH_LIMIT = 20
export const TITLE_SEARCH_QUERY_MAX = 500
export type TitleSearchArchive = 'all' | 'archived' | 'unarchived'

export function isTitleSearchArchive(value: unknown): value is TitleSearchArchive {
  return value === 'all' || value === 'archived' || value === 'unarchived'
}

export interface TitleSearchHit {
  readonly sessionId: import('@deepseek-ai/dsh-session').SessionId
  readonly title: string
}

export interface TitleSearchPage {
  readonly items: readonly TitleSearchHit[]
  readonly hasMore: boolean
}
