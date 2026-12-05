import { fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { BlockEditorService } from '@biu/core-editor/web'
import { PickService, readPickClipboard } from '@biu/core-pick/web'
import {
  PageBlocksView,
  PageBlockContent,
  buildBlockPickRef,
  clearPageNameCache,
  openSourcePage,
  openBlockInInspector,
  pageLabelOf,
  pageNameFromRecord,
} from './page-blocks-view.tsx'

afterEach(() => {
  clearPageNameCache()
  vi.unstubAllGlobals()
})

test('page-blocks view paints the registered block View', async () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  ctx.blockEditor.registerBlock({
    kind: 'sandbox',
    plugin: 'page-sandbox',
    label: '静态HTML',
    View: ({ data }) => <div data-testid="html-ui">{String(data.html ?? '')}</div>,
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('pages%2Fp1') || url.includes('/pages/p1')) return { ok: true, json: async () => ({ value: { id: 'p1', title: '首页' } }) }
      return { ok: true, json: async () => ({}) }
    }),
  )
  const opened: string[] = []
  const { container } = render(
    <PageBlocksView
      path="/editor-blocks"
      rows={[
        { id: 'p1::a1', title: '刊头', pageId: 'p1', blockKind: 'sandbox', plugin: 'page-sandbox', data: '{"html":"<b>hi</b>"}' },
        { id: 'p1::a2', title: '缺插件', blockKind: 'gone', plugin: 'missing-plugin', data: '{}' },
      ]}
      onOpen={(row) => opened.push(String(row.id))}
    />,
  )
  assert.equal(container.querySelector('[data-testid="html-ui"]')?.textContent, '<b>hi</b>')
  assert.equal(container.querySelector('[data-testid="html-ui"]')?.getAttribute('data-biu-plugin'), 'page-sandbox')
  assert.ok(container.querySelector('[data-testid="page-block-missing"]'))
  await waitFor(() => assert.equal(container.querySelector('[data-testid="page-blocks-view-page"]')?.textContent, '首页'))
  fireEvent.click(container.querySelector('[data-testid="page-blocks-view-zoom"]')!)
  assert.deepEqual(opened, ['p1::a1'])
  const seen: unknown[] = []
  const onReveal = (event: Event) => seen.push((event as CustomEvent).detail)
  window.addEventListener('biu:inspector-reveal', onReveal)
  fireEvent.click(container.querySelector('[data-testid="page-blocks-view-inspector"]')!)
  window.removeEventListener('biu:inspector-reveal', onReveal)
  assert.deepEqual(seen, [{ collection: '/editor-blocks', recordId: 'p1::a1', unique: true }])
  const title = container.querySelector('[data-testid="page-blocks-view-title"]') as HTMLInputElement
  fireEvent.change(title, { target: { value: '新刊头' } })
  fireEvent.blur(title)
  await waitFor(() => {
    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    assert.ok(
      calls.some((item) => String(item[0]).includes('/api/db/update') && String(item[1]?.body ?? '').includes('新刊头')),
    )
  })
})

test('gallery page label is the page title, never the id', () => {
  assert.equal(pageLabelOf({ id: 'p1::a', pageId: 'p1', pageTitle: '首页' }), '首页')
  assert.equal(pageLabelOf({ id: 'p1::a', pageId: 'p1', pageTitle: 'p1' }), '')
  assert.equal(pageLabelOf({ id: 'p1::a', pageId: 'p1' }, '手册'), '手册')
  assert.equal(pageNameFromRecord({ id: 'p1', title: '首页' }, 'p1'), '首页')
  assert.equal(pageNameFromRecord({ id: 'p1', title: 'p1' }, 'p1'), '')
})

test('opening a block in the inspector reveals /editor-blocks', () => {
  const seen: unknown[] = []
  const onReveal = (event: Event) => seen.push((event as CustomEvent).detail)
  window.addEventListener('biu:inspector-reveal', onReveal)
  openBlockInInspector('p1::a1')
  window.removeEventListener('biu:inspector-reveal', onReveal)
  assert.deepEqual(seen, [{ collection: '/editor-blocks', recordId: 'p1::a1', unique: true }])
})

test('opening the source page reveals /pages in the inspector', () => {
  const seen: unknown[] = []
  const onReveal = (event: Event) => seen.push((event as CustomEvent).detail)
  window.addEventListener('biu:inspector-reveal', onReveal)
  openSourcePage('p1')
  window.removeEventListener('biu:inspector-reveal', onReveal)
  assert.deepEqual(seen, [{ collection: '/pages', recordId: 'p1', unique: true }])
})

test('page-block detail content paints the registered View', () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  ctx.blockEditor.registerBlock({
    kind: 'sandbox',
    plugin: 'page-sandbox',
    label: '静态HTML',
    View: ({ data }) => <div data-testid="html-detail">{String(data.html ?? '')}</div>,
  })
  const { container } = render(
    <PageBlockContent
      record={{ id: 'p1::a1', title: '刊头', blockKind: 'sandbox', plugin: 'page-sandbox' }}
      field="data"
      spec={{ type: 'string', writable: true }}
      value={{ html: '<i>detail</i>' }}
      writable
    />,
  )
  assert.ok(container.querySelector('[data-testid="page-blocks-detail"]'))
  assert.equal(container.querySelector('[data-testid="html-detail"]')?.textContent, '<i>detail</i>')
})

test('block gallery cards support quoting to chat and copying structured pick ref', () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  const pick = new PickService(ctx)
  const { container } = render(
    <PageBlocksView
      path="/editor-blocks"
      rows={[
        { id: '/pages::p1::a1b2c3d4', title: '进度看板', pageId: 'p1', blockKind: 'sandbox', plugin: 'page-sandbox', data: '{}' },
      ]}
      onOpen={() => undefined}
    />,
  )

  fireEvent.click(container.querySelector('[data-testid="page-blocks-view-quote"]')!)
  assert.equal(pick.refs.length, 1)
  assert.deepEqual(pick.refs[0], buildBlockPickRef({ id: '/pages::p1::a1b2c3d4', title: '进度看板', plugin: 'page-sandbox' }))

  fireEvent.click(container.querySelector('[data-testid="page-blocks-view-copy-ref"]')!)
  const copiedUrl = `${window.location.origin}/database/editor-blocks/record/${encodeURIComponent('/pages::p1::a1b2c3d4')}`
  const restored = readPickClipboard(undefined, copiedUrl)
  assert.equal(restored?.length, 1)
  assert.equal(restored?.[0]?.path, '/editor-blocks//pages::p1::a1b2c3d4')
})

test('usePageNames skips rows with pageTitle, batches missing ids via /api/db/list $ids, and caches results', async () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  const fetchMock = vi.fn(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/api/db/list')) {
      return {
        ok: true,
        json: async () => ({
          items: [
            { id: 'p2', title: '页面二' },
            { id: 'p3', title: '页面三' },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  })
  vi.stubGlobal('fetch', fetchMock)

  const rows = [
    { id: 'p1::a1', title: '块1', pageId: 'p1', pageTitle: '已有标题', blockKind: 'gone', data: '{}' },
    { id: 'p2::a1', title: '块2', pageId: 'p2', blockKind: 'gone', data: '{}' },
    { id: 'p3::a1', title: '块3', pageId: 'p3', blockKind: 'gone', data: '{}' },
    { id: 'p2::a2', title: '块4', pageId: 'p2', blockKind: 'gone', data: '{}' },
  ]
  const { container, rerender } = render(<PageBlocksView path="/editor-blocks" rows={rows} onOpen={() => undefined} />)

  await waitFor(() => {
    const labels = [...container.querySelectorAll('[data-testid="page-blocks-view-page"]')].map((el) => el.textContent)
    assert.deepEqual(labels, ['已有标题', '页面二', '页面三', '页面二'])
  })

  const listCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/db/list'))
  const readCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/db/read'))
  assert.equal(listCalls.length, 1)
  assert.equal(readCalls.length, 0)
  const listUrl = decodeURIComponent(String(listCalls[0]?.[0] ?? ''))
  assert.match(listUrl, /"\$ids":\["p2","p3"\]/)
  assert.doesNotMatch(listUrl, /"p1"/)

  // Re-rendering with the same ids hits the bounded cache with zero additional fetches
  rerender(<PageBlocksView path="/editor-blocks" rows={[...rows]} onOpen={() => undefined} />)
  assert.equal(fetchMock.mock.calls.length, 1)
})

test('PageBlocksView virtualizes large block collections via @tanstack/react-virtual', () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  const rows = Array.from({ length: 50 }, (_, i) => ({
    id: `p1::blk-${i}`,
    title: `组件 ${i}`,
    pageId: 'p1',
    pageTitle: '首页',
    blockKind: 'gone',
    data: '{}',
  }))
  const prevClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  const prevGetRect = HTMLElement.prototype.getBoundingClientRect
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 })
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const h = this.dataset?.testid === 'page-blocks-view' ? 600 : 260
    return { top: 0, bottom: h, left: 0, right: 800, width: 800, height: h, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
  }
  try {
    const { container } = render(
      <PageBlocksView path="/editor-blocks" rows={rows} onOpen={() => undefined} forceVirtualize />,
    )
    const root = container.querySelector('[data-testid="page-blocks-view"]')
    assert.equal(root?.getAttribute('data-blocks-virtual'), '1')
    assert.ok(container.querySelector('[data-testid="page-blocks-virtual-list"]'))
    const mountedCards = container.querySelectorAll('[data-testid="page-blocks-view-card"]').length
    assert.ok(mountedCards > 0 && mountedCards < 20, `expected bounded virtualized cards (<20), got ${mountedCards}`)
  } finally {
    if (prevClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', prevClientHeight)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight
    HTMLElement.prototype.getBoundingClientRect = prevGetRect
  }
})
