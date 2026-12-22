import assert from 'node:assert/strict'
import { appendFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { byLabel, bySel, byText, click, fixtureText, pointerAway, type Pilot, type SceneContext } from '@miorin/dsh-plugin-shots'

const sessionId = '01950000-0000-7000-8000-000000000001'
const titlesFor = ({ locale, pick }: SceneContext) => ({
  prompt: pick('帮我梳理界面验收和发布说明', 'Help me plan interface checks and release notes'),
  generated: fixtureText(locale).title,
  priorManual: pick('交互验收清单', 'Interaction checklist'),
  final: pick('交互验收与发布清单', 'Interaction and release checklist'),
})
const dialog = bySel('.title-history-modal, dialog.title-history-dialog[open]')
const editor = '.title-history-editor input'
const rows = '.title-history-group'

interface StoredWorkspace {
  path: string
  title: string
  sessionIds: string[]
  createdAt: string
  updatedAt: string
}

interface PreparedStorage {
  unit: { name: string; version: number }
  global: { defaultWorkspaceId: string; workspaceIds: string[] }
  tables: { workspaces: Record<string, StoredWorkspace> }
}

// Matches @deepseek-ai/dsh-session-persistence-jsonl projectKey(cwd).
function projectKey(cwd: string) {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/u, '') || 'root').slice(0, 251)}--`
}

const pilot: Pilot = {
  locales: ['zh', 'en'],
  async seed({ home, workspace }, context) {
    const titles = titlesFor(context)
    const storagePath = join(home, 'storages', 'workspace.json')
    const storage = JSON.parse(await readFile(storagePath, 'utf8')) as PreparedStorage
    const root = await realpath(workspace)
    const target = storage.tables.workspaces[storage.global.defaultWorkspaceId]
    if (storage.unit.name !== 'workspace' || storage.unit.version !== 2 || target?.path !== root) {
      throw new Error('Session title history requires the prepared single-workspace fixture (storage v2)')
    }

    const sessionsRoot = join(home, 'sessions')
    await appendFile(
      join(home, 'profiles/web/cordis.patch.yml'),
      `- id: session-persistence-jsonl\n  config:\n    root: ${JSON.stringify(sessionsRoot)}\n    compression: none\n`,
    )

    // Seed three prior title writes at realistic intervals; the fourth edit happens live in the UI.
    const now = Date.now()
    const t0 = now - 47 * 60_000 - 19_000
    const t1 = t0 + 27_000
    const t2 = now - 14 * 60_000 - 11_000
    const sessionDir = join(sessionsRoot, projectKey(root), sessionId)
    await mkdir(sessionDir, { recursive: true })
    const records = [
      { type: 'session', version: 4, id: sessionId, createdAt: t0 - 2_000, cwd: root, isSeeded: false, delegationDepth: 0 },
      {
        type: 'user/message',
        seq: 0,
        time: t0 - 1_000,
        surfaceOp: 'append',
        data: {
          id: '01950000-0000-7000-8000-000000000002',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: `${titles.prompt}${context.pick('。', '.')}` }],
        },
      },
      { type: 'session/title', seq: 1, time: t0, data: { title: titles.prompt, source: { kind: 'fallback' }, messageSeqs: [0] } },
      {
        type: 'session/title',
        seq: 2,
        time: t1,
        data: {
          title: titles.generated,
          source: { kind: 'provider', provider: 'session-title-first-prompt-llm', model: { provider: 'mock', model: 'mock/fixture' } },
          messageSeqs: [0],
        },
      },
      { type: 'session/title', seq: 3, time: t2, data: { title: titles.priorManual, source: { kind: 'user' }, messageSeqs: [] } },
    ]
    await writeFile(join(sessionDir, 'session.v4.jsonl'), `${records.map(row => JSON.stringify(row)).join('\n')}\n`)
    target.sessionIds = [sessionId]
    target.updatedAt = new Date(t2).toISOString()
    await writeFile(storagePath, `${JSON.stringify(storage, null, 2)}\n`)
  },
  scenes: [{
    id: 'main',
    async capture(page, context) {
      const { pick } = context
      const { prompt, generated: fixtureTitle, priorManual: priorManualTitle, final: finalTitle } = titlesFor(context)
      const manual = pick('手动修改', 'Manual edit')
      const row = bySel(`[data-row-key="session:${sessionId}"]`)
      await click(page, row, 'seeded session')
      await page.waitFor(`(${row})?.innerText.includes(${JSON.stringify(priorManualTitle)})`, 30_000)
      assert.notEqual(await page.hover(row), 'not-found')
      await click(page, byLabel(pick('会话“', 'Session actions for')), 'session actions')
      await click(page, byText(pick('标题历史', 'Title history'), '[role="menuitem"]'), 'title history')
      await page.waitFor(`Boolean((${dialog})?.querySelector('.title-history-edit'))`)
      await click(page, bySel('.title-history-edit:enabled'), 'edit current title')
      assert.equal(await page.typeInto(editor, finalTitle), 'input')
      await click(page, bySel('.title-history-editor button[type="submit"]:enabled'), 'save title')
      await page.waitFor(`document.querySelector('${rows} .title-history-title')?.textContent === ${JSON.stringify(finalTitle)}`)
      await pointerAway(page)
      const witness = await page.waitFor(`(() => {
        const modal = ${dialog}
        const list = modal?.querySelector('.title-history-list[aria-busy="false"]')
        if (!list || modal.querySelector('[role="alert"]')) return false
        const times = [...list.querySelectorAll('${rows} time')].map(el => Date.parse(el.dateTime))
        const groups = [...list.querySelectorAll('${rows}')].map(row => ({
          title: row.querySelector('.title-history-title')?.innerText,
          source: row.querySelector('.title-history-meta')?.firstElementChild?.textContent,
          first: row.querySelector('.title-history-meta')?.innerText.includes(${JSON.stringify(pick('首次命名', 'First title'))}),
          timeShown: Boolean(row.querySelector('time')?.innerText && row.querySelector('time')?.dateTime),
          edit: row.querySelector('.title-history-edit')?.getAttribute('aria-label') ?? null,
          restore: row.querySelector('.title-history-restore')?.getAttribute('aria-label') ?? null,
        }))
        const spread = times.length === 4 && times.every(Number.isFinite)
          && times[0] - times[1] >= 60_000 && times[1] - times[2] >= 60_000 && times[2] - times[3] >= 10_000
        if (JSON.stringify(groups.map(group => group.title)) !== ${JSON.stringify(JSON.stringify([finalTitle, priorManualTitle, fixtureTitle, prompt]))}
          || groups[0].source !== ${JSON.stringify(manual)} || groups[1].source !== ${JSON.stringify(manual)}
          || groups[2].source !== ${JSON.stringify(pick('自动生成', 'Automatically generated'))} || groups[3].source !== ${JSON.stringify(pick('内置规则生成', 'Built-in title'))} || !groups[3].first
          || !groups.every(group => group.timeShown) || !spread || !groups[0].edit || !groups.slice(1).every(group => group.restore)) return false
        const notice = modal.querySelector('[role="status"]')?.innerText
        if (!notice?.includes(${JSON.stringify(finalTitle)})) return false
        return { heading: modal.querySelector('h2')?.innerText, notice, timestampsSpread: true, groups }
      })()`)
      return { finder: dialog, padding: 24, isolate: true, witness }
    },
  }],
}

export default pilot
