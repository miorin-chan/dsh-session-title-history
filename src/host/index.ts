import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-workspace'
import { jsonResponse, registerFetchRoutes } from '@miorin/dsh-http-bridge/host'
import { isSearchArchive } from '@miorin/dsh-session-list/search'
import type { ZodType } from 'zod'
import { createHistory, HistoryEditError, HISTORY_PATH, isTitleSequence } from '../lib/history.js'
import { titleHistoryTool } from '../lib/tool.js'
import { TITLE_SEARCH_PATH, TITLE_SEARCH_QUERY_MAX } from '../lib/search.js'
import { createTitleIndex } from '../lib/title-index.js'

export const inject = ['connection', 'sessionQuery', 'sessionController', 'storageDomain', 'tools', 'sessionPersistence', 'sessions']

const headers = { 'Cache-Control': 'no-store' }
const SEARCH_DEADLINE_MS = 4500
const RECONCILE_INTERVAL_MS = 30_000

const nonEmptyStringSchema = {
  parse(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0) {
      throw new TypeError('Expected non-empty string')
    }
    return value
  },
  safeParse(value: unknown) {
    if (typeof value !== 'string' || value.length === 0) {
      return { success: false as const, error: new TypeError('Expected non-empty string') }
    }
    return { success: true as const, data: value }
  },
} as unknown as ZodType<string>

const titleIndexCacheSchema = {
  parse(value: unknown): unknown {
    if (value === null) throw new TypeError('Expected non-null cache value')
    return value
  },
  safeParse(value: unknown) {
    if (value === null) {
      return { success: false as const, error: new TypeError('Expected non-null cache value') }
    }
    return { success: true as const, data: value }
  },
} as unknown as ZodType<unknown>

export async function apply(ctx: Context): Promise<void> {
  const domain = await ctx.storageDomain.open({
    name: 'session_title_history',
    version: 1,
    global: { schema: titleIndexCacheSchema, initial: { sessions: {} } },
    tables: { edits: { valueSchema: nonEmptyStringSchema } },
  })
  const lifetime = new AbortController()
  const edits = domain.table('edits')
  const history = createHistory(ctx.sessionQuery, edits)
  const index = createTitleIndex(ctx.sessionPersistence, key => edits.get(key), async id => {
    const observed = await ctx.sessionQuery.observeSession(id, { signal: lifetime.signal, projectionMode: 'none' })
    try {
      return observed.events.filter(event => event.type === 'session/title')
    } finally {
      observed[Symbol.dispose]()
    }
  }, domain.global)
  let refresh: Promise<void> | undefined
  function reconcile(): Promise<void> {
    if (refresh !== undefined) return refresh
    refresh = index.refresh(lifetime.signal).finally(() => { refresh = undefined })
    return refresh
  }
  const refreshInBackground = () => { void reconcile().catch(() => {}) }
  const timer = setInterval(refreshInBackground, RECONCILE_INTERVAL_MS)
  timer.unref()
  ctx.effect(() => async () => {
    clearInterval(timer)
    lifetime.abort()
    await refresh?.catch(() => {})
    await domain.close()
  })
  ctx.on('session/created', session => { void index.track(session) })
  ctx.on('session/event', index.onEvent)
  ctx.on('session/disposed', session => index.detach(session.id))
  // The same Cordis key has distinct Host and Client declarations in this bundle.
  const sessions = ctx.get('sessions') as unknown as Pick<SessionStore, 'list'>
  for (const session of sessions.list()) void index.track(session)
  refreshInBackground()
  ctx.effect(() => ctx.tools.register(titleHistoryTool({
    history,
    sessionController: ctx.sessionController,
  })), 'session-title-history: title tool')
  // Connection admits its exact Fetch routes only for the profile owner.
  registerFetchRoutes(ctx, [
    {
      path: HISTORY_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      async handle(request, { url, signal }) {
        const sessionId = url.searchParams.get('sessionId') as SessionId | null
        if (!sessionId || sessionId !== sessionId.trim() || sessionId.includes('\0')) {
          return jsonResponse({ error: 'invalid-session-id' }, 400)
        }
        try {
          if (request.method === 'GET') {
            return jsonResponse({ history: await history.read(sessionId, signal), canEdit: true })
          }
          const type = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
          if (type !== 'application/json') {
            return jsonResponse({ error: 'invalid-edit' }, 415)
          }
          const input: unknown = await request.json().catch(() => null)
          if (input === null || typeof input !== 'object' || !('seq' in input) || !isTitleSequence(input.seq)
            || !('title' in input) || typeof input.title !== 'string') {
            return jsonResponse({ error: 'invalid-edit' }, 400)
          }
          const title = await history.edit(sessionId, { seq: input.seq, title: input.title }, signal)
          return jsonResponse({ title })
        } catch (error) {
          if (signal.aborted) return new Response(null, { status: 503, headers })
          if (error instanceof HistoryEditError) {
            return jsonResponse({ error: error.reason }, error.reason === 'title-invalid' ? 400 : 404)
          }
          if (typeof error === 'object' && error !== null && 'code' in error
            && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
            return jsonResponse({ error: 'session-not-found' }, 404)
          }
          return jsonResponse({ error: 'history-unavailable' }, 500)
        }
      },
    },
    {
      path: TITLE_SEARCH_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      async handle(_request, { url, signal }) {
        const params = url.searchParams
        const query = params.get('q')?.trim()
        const archive = params.get('archive') ?? 'all'
        if (!query || query.length > TITLE_SEARCH_QUERY_MAX || query.includes('\0') || !isSearchArchive(archive)) {
          return jsonResponse({ error: 'invalid-query' }, 400)
        }
        const deadline = AbortSignal.timeout(SEARCH_DEADLINE_MS)
        try {
          signal.throwIfAborted()
          const registry = archive === 'all' ? undefined : ctx.get('workspaceRegistry') as Context['workspaceRegistry'] | undefined
          const archivedIds = registry === undefined ? undefined : new Set(registry.archivedSessionIds)
          const includes = (id: SessionId) => archivedIds === undefined || archivedIds.has(id) === (archive === 'archived')
          const page = index.ready ? index.search(query, includes) : await index.searchWhenAvailable(
            query, includes, AbortSignal.any([signal, deadline]), reconcile(),
          )
          return jsonResponse(page)
        } catch {
          if (signal.aborted) return new Response(null, { status: 503, headers })
          if (deadline.aborted) return jsonResponse({ error: 'history-search-timeout' }, 504)
          return jsonResponse({ error: 'history-search-unavailable' }, 500)
        }
      },
    },
  ], { signal: lifetime.signal, description: 'session-title-history: authenticated routes' })
}
