/** @vitest-environment jsdom */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { computePosition, type VirtualElement } from '@floating-ui/dom'
import { createSuggestionFloatingMiddleware, createSuggestionMenuRenderer } from './slash.ts'
import { PAGE_EDITOR_STYLE } from './style.ts'

async function placeWithFloatingUi(args: {
  caret: { top: number; bottom: number; left: number }
  menu: { width: number; height: number }
  viewport: { width: number; height: number }
}) {
  const prevWidth = window.innerWidth
  const prevHeight = window.innerHeight
  const prevClientWidth = Object.getOwnPropertyDescriptor(document.documentElement, 'clientWidth')
  const prevClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight')
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: args.viewport.width })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: args.viewport.height })
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: args.viewport.width })
  Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: args.viewport.height })

  const floating = document.createElement('div')
  document.body.appendChild(floating)
  Object.defineProperty(floating, 'offsetWidth', { configurable: true, value: args.menu.width })
  Object.defineProperty(floating, 'offsetHeight', { configurable: true, value: args.menu.height })
  Object.defineProperty(floating, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: args.menu.width,
      bottom: args.menu.height,
      width: args.menu.width,
      height: args.menu.height,
      toJSON() {},
    }),
  })

  const reference: VirtualElement = {
    getBoundingClientRect: () => ({
      x: args.caret.left,
      y: args.caret.top,
      top: args.caret.top,
      bottom: args.caret.bottom,
      left: args.caret.left,
      right: args.caret.left,
      width: 0,
      height: args.caret.bottom - args.caret.top,
      toJSON() {},
    }),
  }

  try {
    const res = await computePosition(reference, floating, {
      placement: 'bottom-start',
      strategy: 'fixed',
      middleware: createSuggestionFloatingMiddleware(),
    })
    return {
      left: res.x,
      top: res.y,
      placement: res.placement,
      maxHeight: Number.parseFloat(floating.style.maxHeight) || 0,
    }
  } finally {
    floating.remove()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
    if (prevClientWidth) Object.defineProperty(document.documentElement, 'clientWidth', prevClientWidth)
    else delete (document.documentElement as unknown as Record<string, unknown>).clientWidth
    if (prevClientHeight) Object.defineProperty(document.documentElement, 'clientHeight', prevClientHeight)
    else delete (document.documentElement as unknown as Record<string, unknown>).clientHeight
  }
}

test('slash menu stays below when the window has room', async () => {
  const placed = await placeWithFloatingUi({
    caret: { top: 80, bottom: 100, left: 40 },
    menu: { width: 240, height: 280 },
    viewport: { width: 1200, height: 800 },
  })
  assert.equal(placed.placement, 'bottom-start')
  assert.equal(placed.top, 104)
  assert.equal(placed.left, 40)
  assert.equal(placed.maxHeight, 280)
})

test('slash menu flips above when the window would clip the bottom', async () => {
  const placed = await placeWithFloatingUi({
    caret: { top: 620, bottom: 640, left: 40 },
    menu: { width: 240, height: 280 },
    viewport: { width: 1200, height: 700 },
  })
  assert.equal(placed.placement, 'top-start')
  assert.ok(placed.top < 620)
  assert.ok(placed.top + placed.maxHeight <= 700)
})

test('slash menu shifts horizontally inside the right viewport edge', async () => {
  const placed = await placeWithFloatingUi({
    caret: { top: 80, bottom: 100, left: 1120 },
    menu: { width: 240, height: 200 },
    viewport: { width: 1200, height: 800 },
  })
  assert.equal(placed.placement, 'bottom-start')
  assert.ok(placed.left + 240 <= 1200 - 8)
})

test('slash menu clamps maxHeight inside a short window', async () => {
  const placed = await placeWithFloatingUi({
    caret: { top: 200, bottom: 220, left: 40 },
    menu: { width: 240, height: 280 },
    viewport: { width: 1200, height: 400 },
  })
  assert.ok(placed.maxHeight >= 120 && placed.maxHeight <= 280)
})

test('mention/slash menu flips above immediately at bottom even while loading (short height)', async () => {
  const placed = await placeWithFloatingUi({
    caret: { top: 620, bottom: 640, left: 40 },
    menu: { width: 240, height: 56 },
    viewport: { width: 1200, height: 700 },
  })
  assert.equal(placed.placement, 'top-start')
  assert.ok(placed.top < 620)
  assert.equal(placed.maxHeight, 280)
})

test('mention/slash menu flips below and clamps maxHeight when top space is tight', async () => {
  const placed = await placeWithFloatingUi({
    caret: { top: 20, bottom: 40, left: 40 },
    menu: { width: 240, height: 280 },
    viewport: { width: 1200, height: 220 },
  })
  assert.equal(placed.placement, 'bottom-start')
  assert.equal(placed.top, 44)
  assert.ok(placed.maxHeight <= 220 - 44 - 8)
  assert.ok(placed.top + placed.maxHeight <= 220 - 8)
})

test('mention/slash menu shifts horizontally inside the left viewport edge', async () => {
  const placed = await placeWithFloatingUi({
    caret: { top: 80, bottom: 100, left: -24 },
    menu: { width: 240, height: 200 },
    viewport: { width: 1200, height: 800 },
  })
  assert.equal(placed.placement, 'bottom-start')
  assert.ok(placed.left >= 8)
})

test('suggestion host keeps .page-slash in normal flow so Floating UI measures real size', async () => {
  assert.match(PAGE_EDITOR_STYLE, /\.page-slash-host\{[^}]*display:flex;flex-direction:column/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-slash-host>\.page-slash\{[^}]*position:static/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-slash-host>\.page-slash\{[^}]*max-height:inherit/)

  let mountedEl: HTMLElement | null = null
  const renderer = createSuggestionMenuRenderer(() => null)()
  renderer.onStart?.({
    editor: {
      isEditable: true,
      isFocused: true,
      isDestroyed: false,
      isEditorContentInitialized: false,
      view: { dom: document.body },
      contentComponent: { setRenderer: () => {} },
    } as never,
    range: { from: 1, to: 2 },
    query: '',
    text: '@',
    items: [],
    command: () => {},
    decorationNode: null,
    clientRect: () => new DOMRect(40, 620, 0, 20),
    mount: (el: HTMLElement) => {
      mountedEl = el
      return () => {}
    },
  } as never)
  await Promise.resolve()
  assert.ok(mountedEl, 'expected mount to receive renderer element')
  assert.ok((mountedEl as HTMLElement).classList.contains('page-slash-host'))
})
