export const TITLE_SEARCH_PATH = '/api/session-title-history/search'
export const TITLE_SEARCH_LIMIT = 20
export const TITLE_SEARCH_QUERY_MAX = 500

export interface TitleSearchHit {
  readonly sessionId: import('@deepseek-ai/dsh-session').SessionId
  readonly title: string
}

export interface TitleSearchPage {
  readonly items: readonly TitleSearchHit[]
  readonly hasMore: boolean
}
