import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createElement as h, type ReactNode } from 'react'
import { getOverlayManager, OVERLAY_MODAL } from '@miorin/dsh-global-overlay'
import { createTestContext, installDomEnvironment, loadClientBundle } from '@miorin/dsh-plugin-test-kit'

const domEnv = installDomEnvironment({
  url: 'https://example.invalid/',
  html: '<!doctype html><html><body><button id="trigger">trigger</button></body></html>',
  fromUrl: import.meta.url,
})
const { window, document } = domEnv

let nextFrame = 1
const frames = new Map<number, () => void>()
const requestFrame = (callback: () => void) => {
  const id = nextFrame++
  frames.set(id, callback)
  return id
}
const cancelFrame = (id: number) => { frames.delete(id) }
const prevGlobalRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
const prevGlobalCaf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame')
window.requestAnimationFrame = requestFrame
window.cancelAnimationFrame = cancelFrame
globalThis.requestAnimationFrame = requestFrame
globalThis.cancelAnimationFrame = cancelFrame

after(() => {
  if (prevGlobalRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', prevGlobalRaf)
  else delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame
  if (prevGlobalCaf) Object.defineProperty(globalThis, 'cancelAnimationFrame', prevGlobalCaf)
  else delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame
  domEnv.restore()
})

const ID = 'dsh-session-title-history'
const Modal = ({ open, onClose, shortcutModal, children }: {
  open: boolean
  onClose: () => void
  shortcutModal?: string
  children: ReactNode
}) => open
  ? h('div', { role: 'dialog', 'data-shortcut-modal': shortcutModal },
    h('button', { type: 'button', 'data-test-close': '', onClick: onClose }, 'close'),
    children)
  : null

const loaded = loadClientBundle(new URL('../client.js', import.meta.url), {
  expectedId: `@miorin/${ID}`,
  primitiveOverrides: { Modal },
})
const roots = loaded.createRootManager()

async function flushFrames() {
  await roots.act(async () => {
    while (frames.size > 0) {
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback()
    }
  })
}

async function settle() {
  await roots.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

const historyRows = [
  { seq: 3, time: 1003, title: 'Current title', previousTitle: 'Initial', source: { kind: 'user' }, inherited: false },
  { seq: 1, time: 1001, title: 'Initial', previousTitle: null, source: { kind: 'fallback' }, inherited: false },
]

function mountClient() {
  let contribution: { resolve(selected: unknown): { run(): void }[] } | undefined
  const ctx = createTestContext({
    activeLocale: 'en',
    services: {
      sessions: {},
      contextMenus: {
        register(menu: typeof contribution) {
          assert.equal(contribution, undefined)
          contribution = menu
          return () => { contribution = undefined }
        },
      },
    },
  })
  loaded.plugin.apply(ctx)
  return {
    ctx,
    get contribution() { return contribution! },
    dispose() {
      ctx.disposeSync()
      ctx.assertClean()
    },
  }
}

const overlayProps = {
  t: (key: string) => key,
  useSessionAccess: () => true,
  useSessions: (selector: (snapshot: unknown) => unknown) => selector({
    byId: { 'session-one': { title: 'Current title' } },
  }),
}

test('shares the global overlay, restores focus and leaves shortcuts disabled while editing', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ history: historyRows }))
  const client = mountClient()
  const manager = getOverlayManager()
  const other = manager.register('test-other')
  const mounted = roots.mountSlot(client.ctx.slots.require('shell.overlay'), { ownerProps: overlayProps })
  t.after(async () => {
    other.dispose()
    await mounted.unmountAsync()
    client.dispose()
  })

  const trigger = document.getElementById('trigger') as HTMLButtonElement
  const action = client.contribution.resolve({ sessionId: 'session-one', displayTitle: 'Example' })[0]

  trigger.focus()
  action.run()
  await flushFrames()
  assert.equal(manager.getSnapshot(), ID)
  await settle()
  await settle()

  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
  assert.ok(dialog())
  assert.equal(dialog()?.getAttribute('data-shortcut-modal'), OVERLAY_MODAL)

  const edit = [...dialog()!.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.getAttribute('aria-label') === 'editCurrentTitle')
  assert.ok(edit)
  await roots.act(async () => { edit!.click() })
  assert.ok(dialog()?.querySelector('input'))
  assert.equal(dialog()?.hasAttribute('data-shortcut-modal'), false)

  const cancel = [...dialog()!.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent === 'cancel')
  assert.ok(cancel)
  await roots.act(async () => { cancel!.click() })
  assert.equal(dialog()?.getAttribute('data-shortcut-modal'), OVERLAY_MODAL)

  await roots.act(async () => { other.open() })
  assert.equal(manager.getSnapshot(), 'test-other')
  assert.ok(!dialog())
  await roots.act(async () => { other.close() })
  assert.equal(manager.getSnapshot(), null)
  assert.ok(!dialog())

  trigger.focus()
  action.run()
  await flushFrames()
  await settle()
  await settle()
  assert.equal(manager.getSnapshot(), ID)
  const close = dialog()!.querySelector<HTMLButtonElement>('[data-test-close]')!
  close.focus()
  await roots.act(async () => { close.click() })
  await flushFrames()
  assert.equal(manager.getSnapshot(), null)
  assert.ok(!dialog())
  assert.equal(document.activeElement, trigger)
})

test('registers one shared overlay provider and releases it on dispose', async () => {
  const client = mountClient()
  try {
    const action = client.contribution.resolve({ sessionId: 'session-one', displayTitle: 'Example' })[0]
    action.run()
    await flushFrames()
    assert.equal(getOverlayManager().getSnapshot(), ID)
  } finally {
    client.dispose()
  }
  assert.equal(getOverlayManager().getSnapshot(), null)
})
