import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { WorkbenchHome } from './workbench-home.tsx'
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'
import { inspectorCollectionMeta } from './inspector-panels.ts'

function makeOffer(path: string, label: string): WorkbenchTabMeta {
  return {
    entry: null,
    id: `database:${path}`,
    label,
    Icon: undefined,
    iconName: '',
    description: '',
    Tab: undefined,
    ensureTrajectory: false,
    focusOnCall: false,
    common: false,
    repeatable: true,
    action: '',
  }
}

const SAMPLE_OFFERS: WorkbenchTabMeta[] = [
  makeOffer('/data', '数据'),
  makeOffer('/agents', '代理'),
  makeOffer('/pages', '页面'),
  makeOffer('/tags', '标签'),
  makeOffer('/plugins', '插件'),
  makeOffer('/mcp', 'MCP'),
]

const SAMPLE_CATALOG_ITEMS = SAMPLE_OFFERS.map((item) => {
  const meta = inspectorCollectionMeta(item.id, item.label, item.description)
  return {
    id: item.id,
    label: item.label,
    path: meta.path,
    group: meta.group,
    description: meta.description,
  }
})

beforeEach(() => {
  window.localStorage.clear()
  HTMLElement.prototype.scrollIntoView = () => {}
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.restoreAllMocks()
})

test('renders centered global search and all data directory cards without firing network requests on mount', () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  const picked: Array<{ id: string; opts?: { newTab?: boolean; split?: 'right' }; leafId: string }> = []
  const view = render(
    <WorkbenchHome
      leafId="leaf-1"
      homeOffers={SAMPLE_OFFERS}
      homeCatalogItems={SAMPLE_CATALOG_ITEMS}
      sessions={[]}
      onPickOffer={(item, opts, leafId) => picked.push({ id: item.id, opts, leafId })}
    />,
  )

  expect(view.getByTestId('workbench-home-search-input')).toBeTruthy()
  expect(view.getByTestId('workbench-home-grid')).toBeTruthy()
  expect(fetchSpy).not.toHaveBeenCalled()

  for (const offer of SAMPLE_OFFERS) {
    expect(view.getByTestId(`inspector-empty-${offer.id}`)).toBeTruthy()
  }

  // Normal click opens in current tab
  fireEvent.click(view.getByTestId('inspector-empty-database:/pages'))
  // Cmd/Ctrl+click opens in new tab
  fireEvent.click(view.getByTestId('inspector-empty-database:/tags'), { metaKey: true })
  // Split button opens in right split pane
  fireEvent.click(view.getByLabelText('在右侧分栏打开 MCP'))

  expect(picked).toEqual([
    { id: 'database:/pages', opts: undefined, leafId: 'leaf-1' },
    { id: 'database:/tags', opts: { newTab: true }, leafId: 'leaf-1' },
    { id: 'database:/mcp', opts: { split: 'right' }, leafId: 'leaf-1' },
  ])
})

test('supports global search across directory collections and remote records with keyboard navigation and Escape reset', async () => {
  const revealed: Array<Record<string, unknown>> = []
  const onReveal = (event: Event) => {
    revealed.push((event as CustomEvent).detail as Record<string, unknown>)
  }
  window.addEventListener('biu:inspector-reveal', onReveal)

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/api/db/list') && url.includes('path=%2Fpages')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'p-google', title: 'Google 模式笔记设计', updatedAt: 2000 }],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/channels/search')) {
      return new Response(JSON.stringify({ hits: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const picked: string[] = []
  try {
    const view = render(
      <WorkbenchHome
        leafId="leaf-1"
        homeOffers={SAMPLE_OFFERS}
        homeCatalogItems={SAMPLE_CATALOG_ITEMS}
        sessions={[{ id: 's-1', title: '产品设计代理', updatedAt: 3000 }]}
        onPickOffer={(item) => picked.push(item.id)}
      />,
    )

    const input = view.getByTestId('workbench-home-search-input') as HTMLInputElement

    // 1. Query matching a data directory item + remote page
    fireEvent.change(input, { target: { value: '笔记' } })
    expect(view.getByTestId('workbench-home-results')).toBeTruthy()
    // Instant local catalog match ("页面" description contains "笔记")
    expect(view.getByTestId('workbench-home-catalog-hit-database:/pages')).toBeTruthy()

    await waitFor(() => {
      expect(view.getByTestId('workbench-home-results').textContent).toContain('Google 模式笔记设计')
    })

    // ArrowDown moves from catalog hit (index 0) to page hit (index 1), Enter reveals record
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(revealed).toEqual([{ collection: '/pages', recordId: 'p-google', unique: true }])

    // ArrowUp returns to catalog hit (index 0), Enter opens the collection
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(picked).toEqual(['database:/pages'])

    // Escape clears search and restores the directory grid
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input.value).toBe('')
    expect(view.queryByTestId('workbench-home-results')).toBeNull()
    expect(view.getByTestId('workbench-home-grid')).toBeTruthy()
  } finally {
    window.removeEventListener('biu:inspector-reveal', onReveal)
  }
})

test('scope chip switches into scoped global listing and view switch toggles grid/table modes', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/api/db/list') && url.includes('path=%2Ftags')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'tag-10', title: '代码提交', updatedAt: 1000 }],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const view = render(
    <WorkbenchHome
      leafId="leaf-1"
      homeOffers={SAMPLE_OFFERS}
      homeCatalogItems={SAMPLE_CATALOG_ITEMS}
      sessions={[]}
      onPickOffer={() => {}}
    />,
  )

  // Click scope chip "标签"
  const scopeTablist = view.getByRole('tablist', { name: '搜索范围' })
  const tagScopeBtn = [...scopeTablist.querySelectorAll('button')].find((btn) => btn.textContent?.includes('标签'))
  expect(tagScopeBtn).toBeTruthy()
  fireEvent.click(tagScopeBtn!)

  await waitFor(() => {
    expect(view.getByTestId('workbench-home-results').textContent).toContain('代码提交')
  })

  // Click "全部" returns to directory
  const allScopeBtn = [...scopeTablist.querySelectorAll('button')].find((btn) => btn.textContent?.includes('全部'))
  fireEvent.click(allScopeBtn!)
  expect(view.queryByTestId('workbench-home-results')).toBeNull()
  expect(view.getByTestId('workbench-home-grid')).toBeTruthy()

  // Switch to table view and verify persistence
  fireEvent.click(view.getByTestId('workbench-home-view-table'))
  expect(view.getByTestId('workbench-home-table-host')).toBeTruthy()
  expect(window.localStorage.getItem('biu:workbench-home-view')).toBe('table')

  // Switch back to grid view
  fireEvent.click(view.getByTestId('workbench-home-view-grid'))
  expect(view.getByTestId('workbench-home-grid')).toBeTruthy()
  expect(window.localStorage.getItem('biu:workbench-home-view')).toBe('grid')
})
