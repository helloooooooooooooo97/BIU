/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { CollectionBrowser } from './browser.tsx'
import { PagerSizeControl } from './pager-size.tsx'
import { RecordDetail } from './record-detail.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test('PagerSizeControl manages its own HeadlessPopover menu and only fires onChange when size changes', () => {
  const onChange = vi.fn()
  const view = render(createElement(PagerSizeControl, { pageSize: 20, onChange }))

  const trigger = view.container.querySelector<HTMLButtonElement>('button.fsdb-pager-size-btn')
  assert.ok(trigger)
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  assert.equal(document.body.querySelector('.fsdb-pager-size-menu'), null)

  fireEvent.click(trigger)
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  const menu = document.body.querySelector('.fsdb-pager-size-menu[role="menu"]')
  assert.ok(menu)

  // Clicking the active page size closes the menu without firing onChange
  const activeOption = Array.from(menu.querySelectorAll<HTMLButtonElement>('.fsdb-pager-size-option')).find(
    (btn) => btn.textContent === '20',
  )
  assert.ok(activeOption?.classList.contains('is-active'))
  fireEvent.click(activeOption!)
  assert.equal(onChange.mock.calls.length, 0)
  assert.equal(document.body.querySelector('.fsdb-pager-size-menu'), null)

  // Selecting a different size invokes onChange with the normalized value
  fireEvent.click(trigger)
  const option50 = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.fsdb-pager-size-option')).find(
    (btn) => btn.textContent === '50',
  )
  assert.ok(option50)
  fireEvent.click(option50!)
  assert.deepEqual(onChange.mock.calls, [[50]])
})

test('CollectionBrowser disables next page on the last page and keeps disabled pager CSS', async () => {
  const prevRO = globalThis.ResizeObserver
  const prevCSS = globalThis.CSS
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  globalThis.CSS = { ...prevCSS, escape: (s: string) => s } as unknown as typeof CSS
  try {
  const staticItems = Array.from({ length: 25 }, (_, i) => ({
    id: `p${i + 1}`,
    title: `条目 ${i + 1}`,
    createdAt: i + 1,
    updatedAt: i + 1,
  }))

  const view = render(
    createElement(CollectionBrowser, {
      collectionPath: '/pager-last-test',
      title: '测试表',
      blurb: '',
      staticSource: {
        stat: {
          schema: {
            fields: {
              title: { type: 'string', label: '标题', writable: true },
              createdAt: { type: 'datetime' },
              updatedAt: { type: 'datetime' },
            },
          },
        },
        items: staticItems,
      },
      externalViews: {
        views: [
          {
            id: 'v1',
            name: '全部',
            mode: 'table',
            sortField: 'updatedAt',
            sortDir: 'desc',
            filters: {},
            columns: ['title'],
            pageSize: 20,
          },
        ],
        activeViewId: 'v1',
      },
    }),
  )
  await waitFor(() => {
    assert.ok(view.container.querySelector('.fsdb-page[data-list-ready="1"]'))
    const nextBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="下一页"]')
    assert.ok(nextBtn)
    assert.equal(nextBtn.disabled, false)
  })
  fireEvent.click(view.container.querySelector<HTMLButtonElement>('button[aria-label="下一页"]')!)
  await waitFor(() => {
    const prevBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="上一页"]')
    const nextBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="下一页"]')
    assert.ok(prevBtn && nextBtn)
    assert.equal(prevBtn.disabled, false)
    assert.equal(nextBtn.disabled, true)
  })

  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(css, /\.fsdb-page \.tasks-icon-btn:hover:not\(:disabled\)/)
  assert.match(css, /\.fsdb-pager \.tasks-icon-btn:disabled\{[^}]*opacity:\.4/)
  assert.match(css, /\.fsdb-detail-float-btn:disabled\{[^}]*opacity:\.35/)
  } finally {
    globalThis.ResizeObserver = prevRO
    globalThis.CSS = prevCSS
  }
})

test('RecordFloatNav resolves portal host when canPrev/canNext becomes active', () => {
  const prevMatchMedia = window.matchMedia
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
  try {
  const onNext = vi.fn()
  const baseProps = {
    selected: { id: 'r1', title: '记录一' },
    schema: { fields: { title: { type: 'string' as const, label: '标题', writable: true } } },
    draft: { title: '记录一' },
    detailBody: '',
    labelOf: (row: Record<string, unknown>) => String(row.title ?? row.id ?? ''),
    renderCell: () => null,
    setDraft: () => undefined,
    setDetailBody: () => undefined,
    onTitle: () => undefined,
    onDelete: () => undefined,
    onSave: () => undefined,
    onSaveBody: () => undefined,
    saving: false,
    onBack: () => undefined,
    onNext,
  }

  const view = render(
    createElement(
      'div',
      { className: 'fsdb-right', 'data-testid': 'right-host' },
      createElement(RecordDetail, Object.assign({}, baseProps, { canPrev: false, canNext: false }) as never),
    ),
  )
  const rightHost = view.getByTestId('right-host')
  assert.equal(rightHost.querySelector('.fsdb-detail-float-host'), null)

  view.rerender(
    createElement(
      'div',
      { className: 'fsdb-right', 'data-testid': 'right-host' },
      createElement(RecordDetail, Object.assign({}, baseProps, { canPrev: false, canNext: true }) as never),
    ),
  )
  const floatHost = rightHost.querySelector(':scope > .fsdb-detail-float-host')
  assert.ok(floatHost, 'RecordFloatNav should portal into .fsdb-right once active')
  const nextBtn = floatHost.querySelector<HTMLButtonElement>('button[aria-label="下一条"]')
  assert.ok(nextBtn)
  fireEvent.click(nextBtn)
  assert.equal(onNext.mock.calls.length, 1)
  } finally {
    window.matchMedia = prevMatchMedia
  }
})
