import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement as h } from 'react'
import type { ReactNode } from 'react'
import { getOverlayManager, OVERLAY_MODAL } from '@miorin/dsh-global-overlay'

const dom = new JSDOM('<!doctype html><html><body><button id="trigger">trigger</button></body></html>', {
  url: 'https://example.invalid/',
})
const { window } = dom
const { document } = window
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  Node: window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

let nextFrame = 1
const frames = new Map()
const requestFrame = (callback: () => void) => {
  const id = nextFrame++
  frames.set(id, callback)
  return id
}
const cancelFrame = (id: number) => { frames.delete(id) }
window.requestAnimationFrame = requestFrame
window.cancelAnimationFrame = cancelFrame
globalThis.requestAnimationFrame = requestFrame
globalThis.cancelAnimationFrame = cancelFrame
const { createRoot } = await import('react-dom/client')

async function flushFrames() {
  await act(async () => {
    while (frames.size > 0) {
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback()
    }
  })
}

async function settle() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

let registration
window.__ModuleLoader__ = { load(entry) { registration = entry } }
await import('../client.js')

const ID = 'dsh-session-title-history'
const require = createRequire(import.meta.url)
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
const plugin = registration.factory(name => name === '@deepseek-ai/dsh-client-ui-primitives'
  ? { IconClockOutlineRegular: () => null, Modal }
  : require(name))

const historyRows = [
  { seq: 3, time: 1003, title: 'Current title', previousTitle: 'Initial', source: { kind: 'user' }, inherited: false },
  { seq: 1, time: 1001, title: 'Initial', previousTitle: null, source: { kind: 'fallback' }, inherited: false },
]

function mountClient() {
  const entries = new Map()
  const services = new Map()
  const disposers = []
  let dictionaries
  let contribution
  const translate = (key: string, params: { title?: string } = {}) => params.title === undefined ? key : `${key}:${params.title}`
  const locale = {
    register(namespace: string, copy: unknown) {
      assert.equal(namespace, ID)
      dictionaries = copy
      return () => { dictionaries = undefined }
    },
    bind(namespace: string) {
      assert.equal(namespace, ID)
      return translate
    },
    getLocale() { return { active: 'en' } },
  }
  plugin.apply({
    effect: (effect: () => () => void) => disposers.push(effect()),
    provide(name: string, value: unknown) {
      services.set(name, value)
      disposers.push(() => services.delete(name))
    },
    locale,
    sessions: {},
    slots: {
      inject(_slot: string, register: () => () => void) { return register() },
      register(options: { id?: string, key?: string, name: string }, component: () => unknown) {
        assert.equal(options.id ?? options.key, ID)
        assert.equal(typeof component, 'function')
        entries.set(options.name, component)
        return () => entries.delete(options.name)
      },
    },
    contextMenus: {
      register(menu: unknown) {
        assert.equal(contribution, undefined)
        contribution = menu
        return () => { contribution = undefined }
      },
    },
  })
  return {
    entries,
    services,
    get contribution() { return contribution as { resolve(selected: unknown): { run(): void }[] } },
    dispose() { for (const dispose of disposers.reverse()) dispose() },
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
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const manager = getOverlayManager()
  const other = manager.register('test-other')
  t.after(async () => {
    other.dispose()
    await act(async () => { root.unmount() })
    container.remove()
    client.dispose()
  })

  const Overlay = client.entries.get('shell.overlay') as (props: typeof overlayProps) => unknown
  await act(async () => { root.render(h(Overlay as never, overlayProps)) })
  const trigger = document.getElementById('trigger') as HTMLButtonElement
  const action = client.contribution.resolve({ sessionId: 'session-one', displayTitle: 'Example' })[0]

  trigger.focus()
  action.run()
  await flushFrames()
  assert.equal(manager.getSnapshot(), ID)
  await settle()
  await settle()

  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
  assert.notEqual(dialog(), null)
  assert.equal(dialog()?.getAttribute('data-shortcut-modal'), OVERLAY_MODAL)

  const edit = [...dialog()!.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.getAttribute('aria-label') === 'editCurrentTitle')
  assert.notEqual(edit, undefined)
  await act(async () => { edit!.click() })
  assert.notEqual(dialog()?.querySelector('input'), null)
  assert.equal(dialog()?.hasAttribute('data-shortcut-modal'), false)

  const cancel = [...dialog()!.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent === 'cancel')
  assert.notEqual(cancel, undefined)
  await act(async () => { cancel!.click() })
  assert.equal(dialog()?.getAttribute('data-shortcut-modal'), OVERLAY_MODAL)

  await act(async () => { other.open() })
  assert.equal(manager.getSnapshot(), 'test-other')
  assert.equal(dialog(), null)
  await act(async () => { other.close() })
  assert.equal(manager.getSnapshot(), null)
  assert.equal(dialog(), null)

  trigger.focus()
  action.run()
  await flushFrames()
  await settle()
  await settle()
  assert.equal(manager.getSnapshot(), ID)
  const close = dialog()!.querySelector<HTMLButtonElement>('[data-test-close]')!
  close.focus()
  await act(async () => { close.click() })
  await flushFrames()
  assert.equal(manager.getSnapshot(), null)
  assert.equal(dialog(), null)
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
