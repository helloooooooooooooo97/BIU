/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createRef, useState } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, test } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BrowserListChrome, type BrowserListChromeProps } from './browser-toolbar.tsx'
import { normalizeSavedView, type SavedView } from './saved-view.ts'

afterEach(() => {
  cleanup()
})

function noop() {}

function makeProps(
  activeView: SavedView,
  overrides: Partial<BrowserListChromeProps> = {},
): BrowserListChromeProps {
  return {
    sheet: true,
    collectionPath: '/pages',
    title: '页面',
    activeViewId: activeView.id,
    activeView,
    views: [activeView],
    viewBanner: null,
    setViewBanner: noop,
    commitViewName: noop,
    bindToolbar: noop,
    viewRef: createRef<HTMLDivElement>(),
    viewMenuOpen: false,
    setViewMenuOpen: noop,
    toggleMenu: noop,
    selectView: noop,
    copyView: noop,
    deleteView: noop,
    persistViewOrder: noop,
    addEmptyView: noop,
    pickedIds: [],
    setPickedIds: noop,
    sendPickedRowsToChat: noop,
    canBulkDelete: false,
    inTrash: false,
    items: [],
    setDlg: noop,
    bulkRef: createRef<HTMLDivElement>(),
    bulkMenuRef: createRef<HTMLDivElement>(),
    bulkMenuOpen: false,
    setBulkMenuOpen: noop,
    bulkMenuBox: { top: 0, left: 0 },
    canTag: false,
    setBulkTagIds: noop,
    exportPicked: noop,
    toolbarRightRef: createRef<HTMLDivElement>(),
    searchExpanded: false,
    viewsSaveError: '',
    setViewsSaveError: noop,
    query: '',
    setQuery: noop,
    setSearchOpen: noop,
    searchRef: createRef<HTMLDivElement>(),
    searchInputRef: createRef<HTMLInputElement>(),
    modeRef: createRef<HTMLDivElement>(),
    modeMenuOpen: false,
    setModeMenuOpen: noop,
    mode: 'table',
    setMode: noop,
    extraViews: [],
    extraRows: [],
    patchActiveView: noop,
    sortRef: createRef<HTMLDivElement>(),
    sortMenuOpen: false,
    setSortMenuOpen: noop,
    sortCustom: false,
    sorts: [],
    sortFields: [],
    applySorts: noop,
    filterRef: createRef<HTMLDivElement>(),
    filterOpen: false,
    setFilterOpen: noop,
    filterActive: false,
    filterTree: { kind: 'group', id: 'root', combinator: 'and', children: [] },
    filterFields: [],
    filterValueOptions: () => [],
    applyFilterTree: noop,
    groupRef: createRef<HTMLDivElement>(),
    groupOpen: false,
    setGroupOpen: noop,
    grouping: false,
    groupBy: '',
    panelGroups: [],
    groupFields: [],
    setGroupKey: noop,
    setGroupSettings: noop,
    columnRef: createRef<HTMLDivElement>(),
    columnMenuOpen: false,
    setColumnMenuOpen: noop,
    renderVisibleColumnsFlyout: () => <div />,
    configRef: createRef<HTMLDivElement>(),
    configOpen: false,
    setConfigOpen: noop,
    wrapCells: false,
    setWrap: noop,
    truncateCells: true,
    setTruncate: noop,
    showRowNumbers: false,
    setRowNumbers: noop,
    freezeTitle: false,
    setFreezeTitleCol: noop,
    showTree: false,
    setTree: noop,
    pageSize: 20,
    changePageSize: noop,
    refreshing: false,
    refreshNow: noop,
    notice: '',
    canCreate: true,
    canAskNewPlugin: false,
    createRecord: noop,
    isDataOverview: false,
    createTypeOpen: false,
    setCreateTypeOpen: noop,
    createTypePath: '/pages',
    setCreateTypePath: noop,
    overviewCreateTables: [],
    createScopeOpen: false,
    setCreateScopeOpen: noop,
    createScope: 'workspace',
    setCreateScope: noop,
    localData: false,
    ...overrides,
  }
}

for (const domain of ['workspace', 'personal', 'all'] as const) {
  test(`clicking create-scope icon switches scope instead of creating a record in ${domain} view`, () => {
    let created = 0
    const initialScope = domain === 'personal' ? 'personal' : 'workspace'
    const view = normalizeSavedView({
      id: `v-${domain}`,
      name: '全部页面',
      mode: 'table',
      filters: domain === 'all' ? {} : { $scope: domain },
      sortField: '',
      sortDir: 'asc',
      columns: [],
    })

    function Harness() {
      const [scopeOpen, setScopeOpen] = useState(false)
      const [scope, setScope] = useState<'personal' | 'workspace' | 'shared' | 'local'>(initialScope)
      return (
        <BrowserListChrome
          {...makeProps(view, {
            createRecord: () => {
              created += 1
            },
            createScopeOpen: scopeOpen,
            setCreateScopeOpen: setScopeOpen,
            createScope: scope,
            setCreateScope: setScope,
          })}
        />
      )
    }

    render(<Harness />)

    const getScopeBtn = () => screen.getByRole('button', { name: '新建归属' })
    assert.equal(screen.queryByTestId('fsdb-create-scope-badge'), null)

    fireEvent.click(getScopeBtn())
    assert.equal(created, 0)
    assert.equal(getScopeBtn().getAttribute('aria-expanded'), 'true')

    const nextOption = initialScope === 'workspace' ? '私人' : '空间'
    fireEvent.click(screen.getByRole('menuitem', { name: nextOption }))
    assert.equal(created, 0)
    assert.equal(getScopeBtn().getAttribute('aria-expanded'), 'false')
    assert.equal(
      getScopeBtn().querySelector('.fsdb-ui-glyph')?.getAttribute('data-icon'),
      initialScope === 'workspace' ? 'user' : 'user-group',
    )

    fireEvent.click(screen.getByRole('button', { name: '新建记录' }))
    assert.equal(created, 1)
  })
}

test('view title icon opens RecordEmojiBoard and persists chosen emoji to view', async () => {
  const patches: Array<Partial<SavedView>> = []
  const updatedEmojis: string[] = []
  const requests: Array<{ url: string; body?: string }> = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), body: typeof init?.body === 'string' ? init.body : undefined })
    return new Response(JSON.stringify({ value: { emoji: '🚀' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const view = normalizeSavedView({
      id: 'all',
      name: '全部页面',
      mode: 'table',
      sortField: 'updatedAt',
      sortDir: 'desc',
      filters: {},
      columns: [],
    })

    function Harness() {
      const [emoji, setEmoji] = useState('')
      return (
        <BrowserListChrome
          {...makeProps(view, {
            sheet: false,
            viewEmoji: emoji,
            setViewEmoji: (next) => {
              updatedEmojis.push(next)
              setEmoji(next)
            },
            patchActiveView: (patch) => {
              patches.push(patch)
            },
          })}
        />
      )
    }

    render(<Harness />)
    const iconBtn = screen.getByTestId('fsdb-view-title-icon')
    fireEvent.click(iconBtn)

    const rocketBtn = await waitFor(() => screen.getByRole('button', { name: '🚀' }))
    fireEvent.click(rocketBtn)

    await waitFor(() => {
      assert.ok(updatedEmojis.includes('🚀'))
    })
    assert.equal(patches.some((p) => p.emoji === '🚀'), true)
    assert.ok(requests.some((r) => r.url === '/api/db/update' && r.body?.includes('/views/pages::all') && r.body?.includes('🚀')))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('view toolbar star button toggles view favorite and syncs to /api/account/starred', async () => {
  const originalFetch = globalThis.fetch
  const starredPosts: Array<Record<string, unknown>> = []
  globalThis.fetch = (async (input, init) => {
    const url = String(input)
    if (url.includes('/api/account/starred') && init?.method === 'POST') {
      starredPosts.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ starredViews: [], starredRecords: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const view = normalizeSavedView({
      id: 'star-view-1',
      name: '核心视图',
      mode: 'table',
      sortField: 'updatedAt',
      sortDir: 'desc',
      filters: {},
      columns: [],
    })
    render(<BrowserListChrome {...makeProps(view, { sheet: false })} />)
    const starBtn = screen.getByTestId('fsdb-view-star-btn')
    assert.equal(starBtn.getAttribute('aria-pressed'), 'false')
    assert.equal(starBtn.querySelector('svg')?.getAttribute('fill'), 'currentColor', 'unstarred toolbar star uses solid StarIcon matching Home')
    fireEvent.click(starBtn)
    await waitFor(() => {
      assert.equal(starBtn.getAttribute('aria-pressed'), 'true')
    })
    assert.ok(
      starredPosts.some(
        (p) =>
          Array.isArray(p.starredViews) &&
          p.starredViews.some((v: { viewId?: string; path?: string }) => v.viewId === 'star-view-1' && v.path === '/pages'),
      ),
    )
    fireEvent.click(starBtn)
    await waitFor(() => {
      assert.equal(starBtn.getAttribute('aria-pressed'), 'false')
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fsdb.css styles toolbar star button as solid grey unstarred and yellow starred matching Home', () => {
  const css = readFileSync(resolve(process.cwd(), 'packages/core-file-system/src/web/fsdb.css'), 'utf8')
  const baseIdx = css.indexOf('.fsdb-page .tasks-toolbar-right .tasks-refresh:not(.is-active)')
  const starIdx = css.indexOf('.fsdb-page .tasks-toolbar-right .tasks-refresh.fsdb-star-btn.is-starred')
  assert.ok(baseIdx >= 0 && starIdx > baseIdx)
  assert.match(
    css,
    /\.fsdb-page \.tasks-toolbar-right \.tasks-refresh\.fsdb-star-btn:not\(\.is-starred\) svg\{fill:currentColor\}/,
  )
  assert.match(
    css,
    /\.fsdb-page \.tasks-toolbar-right \.tasks-refresh\.fsdb-star-btn\.is-starred svg\{color:var\(--biu-color-warning-on-surface\);fill:currentColor\}/,
  )
})

test('clicking 新建 in /comments toolbar emits biu:start-ui-annotator instead of creating a blank record', () => {
  let created = 0
  let started = 0
  const onStart = () => {
    started += 1
  }
  window.addEventListener('biu:start-ui-annotator', onStart)

  try {
    const view = render(
      <BrowserListChrome
        {...makeProps(
          normalizeSavedView({
            id: 'all',
            name: '全部批注',
            mode: 'table',
            sortField: 'updatedAt',
            sortDir: 'desc',
            filters: {},
            columns: [],
          }),
          {
            collectionPath: '/comments',
            title: '批注',
            createRecord: () => {
              created += 1
            },
          },
        )}
      />,
    )

    assert.equal(view.queryByRole('button', { name: '新建归属' }), null)
    fireEvent.click(view.getByRole('button', { name: '新建记录' }))
    assert.equal(started, 1)
    assert.equal(created, 0)
  } finally {
    window.removeEventListener('biu:start-ui-annotator', onStart)
  }
})
