import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-workspace'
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
  ctx.effect(() => ctx.connection.fetch.register({
    path: HISTORY_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const sessionId = new URL(request.url).searchParams.get('sessionId') as SessionId | null
      if (!sessionId || sessionId !== sessionId.trim() || sessionId.includes('\0')) {
        return Response.json({ error: 'invalid-session-id' }, { status: 400, headers })
      }
      const signal = AbortSignal.any([request.signal, lifetime.signal])
      try {
        if (request.method === 'GET') {
          return Response.json({ history: await history.read(sessionId, signal), canEdit: true }, { headers })
        }
        const type = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
        if (type !== 'application/json') {
          return Response.json({ error: 'invalid-edit' }, { status: 415, headers })
        }
        const input: unknown = await request.json().catch(() => null)
        if (input === null || typeof input !== 'object' || !('seq' in input) || !isTitleSequence(input.seq)
          || !('title' in input) || typeof input.title !== 'string') {
          return Response.json({ error: 'invalid-edit' }, { status: 400, headers })
        }
        const title = await history.edit(sessionId, { seq: input.seq, title: input.title }, signal)
        return Response.json({ title }, { headers })
      } catch (error) {
        if (signal.aborted) return new Response(null, { status: 503, headers })
        if (error instanceof HistoryEditError) {
          return Response.json({ error: error.reason }, { status: error.reason === 'title-invalid' ? 400 : 404, headers })
        }
        if (typeof error === 'object' && error !== null && 'code' in error
          && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
          return Response.json({ error: 'session-not-found' }, { status: 404, headers })
        }
        return Response.json({ error: 'history-unavailable' }, { status: 500, headers })
      }
    },
  }), 'session-title-history: authenticated history route')
  ctx.effect(() => ctx.connection.fetch.register({
    path: TITLE_SEARCH_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const params = new URL(request.url).searchParams
      const query = params.get('q')?.trim()
      const archive = params.get('archive') ?? 'all'
      if (!query || query.length > TITLE_SEARCH_QUERY_MAX || query.includes('\0') || !isSearchArchive(archive)) {
        return Response.json({ error: 'invalid-query' }, { status: 400, headers })
      }
      const signal = AbortSignal.any([request.signal, lifetime.signal])
      const deadline = AbortSignal.timeout(SEARCH_DEADLINE_MS)
      try {
        signal.throwIfAborted()
        const registry = archive === 'all' ? undefined : ctx.get('workspaceRegistry') as Context['workspaceRegistry'] | undefined
        const archivedIds = registry === undefined ? undefined : new Set(registry.archivedSessionIds)
        const includes = (id: SessionId) => archivedIds === undefined || archivedIds.has(id) === (archive === 'archived')
        const page = index.ready ? index.search(query, includes) : await index.searchWhenAvailable(
          query, includes, AbortSignal.any([signal, deadline]), reconcile(),
        )
        return Response.json(page, { headers })
      } catch {
        if (signal.aborted) return new Response(null, { status: 503, headers })
        if (deadline.aborted) return Response.json({ error: 'history-search-timeout' }, { status: 504, headers })
        return Response.json({ error: 'history-search-unavailable' }, { status: 500, headers })
      }
    },
  }), 'session-title-history: authenticated search route')
}
