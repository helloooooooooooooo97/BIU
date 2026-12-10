import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { RecordDetailBar } from './record-detail-bar.tsx'
import { DEFAULT_RECORD_LAYOUT_ID, DEFAULT_RECORD_PROP_VIEW_ID } from '@biu/type-file-system/record-views'
import { getRecordViewCatalog, patchRecordViewCatalog } from '@biu/core-file-system/record-view-catalog'
import { getPageFind, patchPageFind } from './editor-view-state.ts'
import { getActiveRecordLayout, persistRecordLayoutDisplay } from '@biu/core-file-system/record-layouts'
import { ExternalDetailViewProvider, resetDetailSessionOverrides, type ExternalDetailViewContextValue } from '@biu/core-file-system/view-detail-template'

function ensureSettingsOpen(queries: ReturnType<typeof render>) {
  if (!queries.queryByTestId('fsdb-detail-view-settings')) {
    fireEvent.click(queries.getByTestId('fsdb-detail-view-settings-btn'))
  }
  return queries.getByTestId('fsdb-detail-view-settings')
}

function openSettingsTab(queries: ReturnType<typeof render>, tabName: string) {
  const dlg = ensureSettingsOpen(queries)
  fireEvent.click(within(dlg).getByRole('tab', { name: tabName }))
  return dlg
}

function openAccordion(queries: ReturnType<typeof render>, accTestId: 'fsdb-detail-prop-acc' | 'fsdb-detail-content-acc') {
  const dlg = openSettingsTab(queries, '视图')
  const acc = within(dlg).getByTestId(accTestId)
  const trigger = acc.querySelector<HTMLButtonElement>('button.fsdb-group-acc-btn')!
  if (trigger.getAttribute('aria-expanded') !== 'true') {
    fireEvent.click(trigger)
  }
  return acc
}

afterEach(() => {
  cleanup()
  patchPageFind('p0133', { open: false, query: '', index: 0, total: 0 })
  persistRecordLayoutDisplay('/pages', 'p0133', DEFAULT_RECORD_LAYOUT_ID, { name: '默认视图' })
  patchRecordViewCatalog('/pages', 'p0133', {
    views: [],
    propViews: [],
    layouts: [],
    activeLayoutId: '',
    contentViewId: 'doc',
    propViewId: DEFAULT_RECORD_PROP_VIEW_ID,
  })
})

test('builtin default layout can be renamed', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 200 })
  try {
    const { getByText, getByLabelText, getByTestId, findByDisplayValue } = render(<RecordDetailBar record={{ id: 'p0133', title: '演示' }} collectionPath="/pages" />)
    fireEvent.click(getByTestId('page-layout-tab'))
    fireEvent.click(getByLabelText('重命名 默认视图'))
    const input = await findByDisplayValue('默认视图')
    fireEvent.change(input, { target: { value: '工作台' } })
    fireEvent.blur(input)
    await waitFor(() => {
      assert.ok(getByTestId('page-layout-tab').textContent?.includes('工作台'))
      assert.equal(getByTestId('page-layout-builtin-default').textContent, '工作台')
    })
  } finally {
    globalThis.fetch = original
  }
})

test('copying a layout uses unique 副本 names like table views', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 200 })
  try {
    const { getByText, getAllByTitle, findByText, getByTestId } = render(<RecordDetailBar record={{ id: 'p0133', title: '演示' }} collectionPath="/pages" />)
    fireEvent.click(getByTestId('page-layout-tab'))
    fireEvent.click(getAllByTitle('拷贝视图')[0])
    assert.ok(await findByText('默认视图 副本'))
    fireEvent.click(getAllByTitle('拷贝视图')[0])
    assert.ok(await findByText('默认视图 副本 2'))
  } finally {
    globalThis.fetch = original
  }
})

test('left view menu composes layouts and does not list content modes', () => {
  patchRecordViewCatalog('/pages', 'p0133', { contentViewId: 'doc' })
  patchRecordViewCatalog('/pages', 'p0133', {
    views: [{ id: 'site1', name: '官网', kind: 'sandbox', file: 'view-p0133-site1.jsx', dataFile: 'view-data-p0133-site1.json' }],
  })
  const view = render(<RecordDetailBar record={{ id: 'p0133', title: '演示' }} collectionPath="/pages" />)
  const { getByText, getByTestId, queryByText } = view
  fireEvent.click(getByTestId('page-layout-tab'))
  assert.ok(getByText('添加视图'))
  assert.equal(queryByText('新建沙盒视图'), null)
  assert.equal(queryByText('新建内容视图'), null)
  assert.equal(queryByText('大纲'), null)
  assert.equal(queryByText('源码'), null)
  const contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  assert.ok(within(contentAcc).getByText('新建内容视图'))
  fireEvent.click(within(contentAcc).getByTestId('page-view-site1'))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').contentViewId || 'doc', 'site1')
})

test('detail bar deletes a content sandbox from the present-mode menu', async () => {
  patchRecordViewCatalog('/pages', 'p0133', { contentViewId: 'site1' })
  patchRecordViewCatalog('/pages', 'p0133', {
    views: [{ id: 'site1', name: '官网', kind: 'sandbox', file: 'view-p0133-site1.jsx', dataFile: 'view-data-p0133-site1.json' }],
  })
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 200 })
  try {
    const view = render(<RecordDetailBar record={{ id: 'p0133', title: '演示' }} collectionPath="/pages" />)
    fireEvent.click(view.getByLabelText('查看模式'))
    const contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
    assert.ok(within(contentAcc).getByTestId('page-view-site1').textContent?.includes('官网'))
    fireEvent.click(within(contentAcc).getByLabelText('删除 官网'))
    await waitFor(() => {
      assert.equal(getRecordViewCatalog('/pages', 'p0133').views.length, 0)
    })
    assert.equal(getRecordViewCatalog('/pages', 'p0133').contentViewId || 'doc', 'doc')
  } finally {
    globalThis.fetch = original
  }
})

test('detail bar switches document and source modes from the content icon', async () => {
  patchRecordViewCatalog('/pages', 'p0133', { contentViewId: 'doc' })
  const view = render(<RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" />)
  const { getByLabelText, queryByText, getByTestId } = view
  fireEvent.click(getByTestId('page-layout-tab'))
  assert.equal(queryByText('大纲'), null)
  let contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  fireEvent.click(within(contentAcc).getByText('大纲'))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').contentViewId || 'doc', 'outline')
  contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  fireEvent.click(within(contentAcc).getByText('表格'))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').contentViewId || 'doc', 'table')
  contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  fireEvent.click(within(contentAcc).getByText('源码'))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').contentViewId, 'source')
  const sortDlg = openSettingsTab(view, '排序')
  fireEvent.click(within(sortDlg).getByText('按标题 A→Z'))
  await waitFor(() => assert.ok(getByLabelText('排序').querySelector('[data-icon="sort"]')))
  contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  assert.ok(contentAcc.querySelector('.tasks-viewdd-item-ico'))
})

test('detail bar config uses the table sliders icon and hosts extra menu', () => {
  const view = render(
    <RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" configMenu={<button type="button">删除页面</button>} />,
  )
  ensureSettingsOpen(view)
  assert.ok(view.getByText('删除页面'))
  assert.equal(view.queryByText('切换标题大纲'), null)
})

test('detail bar search expands in the toolbar with prev and next', () => {
  patchPageFind('p0133', { open: false, query: '', index: 0, total: 0 })
  const { getByLabelText, getByTestId, queryByTestId } = render(<RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" />)
  assert.equal(queryByTestId('page-find'), null)
  fireEvent.click(getByLabelText('搜索'))
  assert.equal(getPageFind('p0133').open, true)
  assert.ok(getByTestId('page-find'))
  assert.ok(getByLabelText('上一个'))
  assert.ok(getByLabelText('下一个'))
  fireEvent.change(getByTestId('page-find'), { target: { value: 'hello' } })
  assert.equal(getPageFind('p0133').query, 'hello')
  fireEvent.click(getByLabelText('下一个'))
  assert.equal(getPageFind('p0133').index, 1)
})

test('detail bar refresh spins the icon', () => {
  const { getByLabelText } = render(<RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" onRetry={() => {}} />)
  fireEvent.click(getByLabelText('刷新'))
  assert.ok(getByLabelText('刷新').classList.contains('is-spinning'))
  assert.ok(getByLabelText('刷新').querySelector('.fsdb-spin'))
})

test('detail bar does not host previous and next', () => {
  const { getByLabelText, queryByLabelText } = render(
    <RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" onRetry={() => {}} onPrev={() => {}} onNext={() => {}} canPrev canNext />,
  )
  assert.ok(getByLabelText('刷新'))
  assert.equal(queryByLabelText('上一条'), null)
  assert.equal(queryByLabelText('下一条'), null)
})

test('detail bar has no page insert or child-page create', () => {
  const { queryByLabelText, queryByText } = render(<RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" />)
  assert.equal(queryByLabelText('插入'), null)
  assert.equal(queryByLabelText('新建归属'), null)
  assert.equal(queryByText('插入'), null)
  assert.equal(queryByText('新建子页面'), null)
})

test('detail bar never shows prev or next even when only one side is available', () => {
  const { queryByLabelText, rerender } = render(
    <RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" onRetry={() => {}} onPrev={() => {}} onNext={() => {}} canNext />,
  )
  assert.equal(queryByLabelText('上一条'), null)
  assert.equal(queryByLabelText('下一条'), null)
  rerender(
    <RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" onRetry={() => {}} onPrev={() => {}} onNext={() => {}} canPrev />,
  )
  assert.equal(queryByLabelText('上一条'), null)
  assert.equal(queryByLabelText('下一条'), null)
})

test('detail bar visible columns host the same flyout as the table view', () => {
  const view = render(
    <RecordDetailBar
      record={{ id: 'p0133' }}
      collectionPath="/pages"
      columnMenu={<div data-testid="view-column-menu">视图列</div>}
    />,
  )
  const dlg = openSettingsTab(view, '属性')
  assert.ok(within(dlg).getByText('视图列'))
})

test('builtin property table view has no copy action', () => {
  patchRecordViewCatalog('/pages', 'p0133', {
    propViews: [{ id: 'card1', name: '卡片', kind: 'sandbox', file: 'prop-view-p0133-card1.jsx', dataFile: 'prop-view-data-p0133-card1.json' }],
  })
  const view = render(<RecordDetailBar record={{ id: 'p0133', title: '演示' }} collectionPath="/pages" />)
  const propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
  const table = within(propAcc).getByTestId('page-prop-view-table')
  assert.equal(table.parentElement?.querySelector('[title="拷贝视图"]'), null)
  assert.ok(within(propAcc).getByTestId('page-prop-view-card1').parentElement?.querySelector('[title="拷贝视图"]'))
  assert.ok(within(propAcc).queryAllByTitle('拷贝视图').length >= 1)
})

test('detail bar new menu creates property and content views', () => {
  const { getByLabelText, getByText, queryByText } = render(<RecordDetailBar record={{ id: 'p0133', title: '演示' }} collectionPath="/pages" />)
  assert.ok(getByLabelText('新建'))
  fireEvent.click(getByLabelText('新建类型'))
  assert.equal(queryByText('全局视图'), null)
  const prop = getByText('属性视图')
  const content = getByText('内容视图')
  assert.equal(prop.querySelector('svg')?.innerHTML, content.querySelector('svg')?.innerHTML)
  assert.match(prop.querySelector('svg')?.getAttribute('fill') ?? '', /biu-color-ink-purple/)
})

test('toolbar icons match the selected flyout item', () => {
  patchRecordViewCatalog('/pages', 'p0133', {
    propViews: [{ id: 'card1', name: '卡片', kind: 'sandbox', file: 'prop-view-p0133-card1.jsx', dataFile: 'prop-view-data-p0133-card1.json' }],
  })
  patchRecordViewCatalog('/pages', 'p0133', {
    views: [{ id: 'site1', name: '官网', kind: 'sandbox', file: 'view-p0133-site1.jsx', dataFile: 'view-data-p0133-site1.json' }],
  })
  const view = render(<RecordDetailBar record={{ id: 'p0133', title: '演示' }} collectionPath="/pages" />)
  const { getByLabelText, getByTestId } = view
  let propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
  assert.ok(within(propAcc).getByTestId('page-prop-view-source'))
  fireEvent.click(within(propAcc).getByTestId('page-prop-view-source'))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').propViewId, 'source')
  propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
  assert.equal(
    getByTestId('page-prop-view').querySelector('svg')?.innerHTML,
    within(propAcc).getByTestId('page-prop-view-source').querySelector('svg')?.innerHTML,
  )
  fireEvent.click(within(propAcc).getByTestId('page-prop-view-hidden'))
  propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
  assert.equal(
    getByTestId('page-prop-view').querySelector('svg')?.innerHTML,
    within(propAcc).getByTestId('page-prop-view-hidden').querySelector('svg')?.innerHTML,
  )
  fireEvent.click(within(propAcc).getByTestId('page-prop-view-card1'))
  propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
  assert.equal(
    getByTestId('page-prop-view').querySelector('svg')?.innerHTML,
    within(propAcc).getByTestId('page-prop-view-card1').querySelector('svg')?.innerHTML,
  )
  assert.match(within(propAcc).getByTestId('page-prop-view-card1').querySelector('svg')?.getAttribute('fill') ?? '', /biu-color-ink-purple/)
  let contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  fireEvent.click(within(contentAcc).getByTestId('page-view-hidden'))
  fireEvent.click(getByTestId('page-layout-tab'))
  assert.equal(
    getByTestId('page-layout-tab').querySelector('svg')?.innerHTML,
    getByTestId(`page-layout-${DEFAULT_RECORD_LAYOUT_ID}`).querySelector('svg')?.innerHTML,
  )
  contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  fireEvent.click(within(contentAcc).getByTestId('page-view-site1'))
  contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  assert.equal(
    getByLabelText('查看模式').querySelector('svg')?.innerHTML,
    within(contentAcc).getByTestId('page-view-site1').querySelector('svg')?.innerHTML,
  )
})

test('content and property menus include a builtin hidden view', () => {
  patchRecordViewCatalog('/pages', 'p0133', { contentViewId: 'doc' })
  patchRecordViewCatalog('/pages', 'p0133', { propViewId: DEFAULT_RECORD_PROP_VIEW_ID })
  const view = render(<RecordDetailBar record={{ id: 'p0133', title: '演示' }} collectionPath="/pages" />)
  let propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
  fireEvent.click(within(propAcc).getByTestId('page-prop-view-hidden'))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').propViewId, 'hidden')
  assert.equal(getRecordViewCatalog('/pages', 'p0133').contentViewId || 'doc', 'doc')
  let contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  fireEvent.click(within(contentAcc).getByTestId('page-view-hidden'))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').contentViewId || 'doc', 'hidden')
  assert.equal(getRecordViewCatalog('/pages', 'p0133').propViewId, 'hidden')
  contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  fireEvent.click(within(contentAcc).getByRole('menuitemradio', { name: '文档' }))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').contentViewId || 'doc', 'doc')
  propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
  fireEvent.click(within(propAcc).getByTestId('page-prop-view-table'))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').propViewId, DEFAULT_RECORD_PROP_VIEW_ID)
})

test('property and content presentation bind to the active layout independently', () => {
  patchRecordViewCatalog('/pages', 'p0133', { contentViewId: 'doc' })
  patchRecordViewCatalog('/pages', 'p0133', { propViewId: DEFAULT_RECORD_PROP_VIEW_ID })
  patchRecordViewCatalog('/pages', 'p0133', {
    propViews: [{ id: 'card1', name: '卡片', kind: 'sandbox', file: 'prop-view-p0133-card1.jsx', dataFile: 'prop-view-data-p0133-card1.json' }],
  })
  const view = render(<RecordDetailBar record={{ id: 'p0133', title: '演示' }} collectionPath="/pages" />)
  const propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
  assert.ok(within(propAcc).getByText('新建属性视图'))
  fireEvent.click(within(propAcc).getByTestId('page-prop-view-card1'))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').propViewId, 'card1')
  assert.equal(getRecordViewCatalog('/pages', 'p0133').contentViewId || 'doc', 'doc')
  const contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
  fireEvent.click(within(contentAcc).getByText('大纲'))
  assert.equal(getRecordViewCatalog('/pages', 'p0133').contentViewId || 'doc', 'outline')
  assert.equal(getRecordViewCatalog('/pages', 'p0133').propViewId, 'card1')
})

test('tag property view switch writes catalog like pages', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 200 })
  try {
    const propViews = [{ id: 'p1', name: '新视图', kind: 'sandbox' as const, file: 'prop-view-need-p1.jsx' }]
    const view = render(
      <RecordDetailBar record={{ id: 'need', title: '需求', propViews }} collectionPath="/tags" />,
    )
    let propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
    fireEvent.click(within(propAcc).getByTestId('page-prop-view-p1'))
    assert.equal(getRecordViewCatalog('/tags', 'need').propViewId, 'p1')
    propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
    fireEvent.click(within(propAcc).getByTestId('page-prop-view-table'))
    assert.equal(getRecordViewCatalog('/tags', 'need').propViewId, 'table')
  } finally {
    globalThis.fetch = original
  }
})

test('tag detail bar deletes property and content views against /tags', async () => {
  const original = globalThis.fetch
  const bodies: string[] = []
  globalThis.fetch = async (_input, init) => {
    bodies.push(String(init?.body ?? ''))
    return new Response('{}', { status: 200 })
  }
  try {
    const views = [{ id: 'v1', name: '卡片', kind: 'sandbox' as const, file: 'view-need-v1.jsx', dataFile: 'view-data-need-v1.json' }]
    const propViews = [{ id: 'p1', name: '宽表', kind: 'sandbox' as const, file: 'prop-view-need-p1.jsx', dataFile: 'prop-view-data-need-p1.json' }]
    const view = render(
      <RecordDetailBar record={{ id: 'need', title: '需求', views, propViews }} collectionPath="/tags" />,
    )
    const propAcc = openAccordion(view, 'fsdb-detail-prop-acc')
    fireEvent.click(within(propAcc).getByTestId('page-prop-view-delete-p1'))
    await waitFor(() => assert.equal(view.queryByTestId('page-prop-view-p1'), null))
    const contentAcc = openAccordion(view, 'fsdb-detail-content-acc')
    fireEvent.click(within(contentAcc).getByTestId('page-view-delete-v1'))
    await waitFor(() => assert.equal(view.queryByTestId('page-view-v1'), null))
    assert.ok(bodies.some((item) => item.includes('/tags/need') && item.includes('propViews')))
    assert.ok(bodies.some((item) => item.includes('/tags/need') && item.includes('"views"')))
    assert.equal(bodies.some((item) => item.includes('/pages/need')), false)
  } finally {
    globalThis.fetch = original
  }
})

test('detail bar sort and filter write page view state', async () => {
  const view = render(<RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" />)
  const sortDlg = openSettingsTab(view, '排序')
  assert.ok(within(sortDlg).getByText('原文顺序'))
  assert.ok(within(sortDlg).getByText('按块类型'))
  assert.equal(within(sortDlg).queryByText('段落'), null)
  fireEvent.click(within(sortDlg).getByText('按标题 A→Z'))
  await waitFor(() => assert.equal(getActiveRecordLayout('/pages', 'p0133', 'doc').sort, 'title-asc'))
  const filterDlg = openSettingsTab(view, '筛选')
  fireEvent.click(within(filterDlg).getByText('标题'))
  await waitFor(() => assert.deepEqual(getActiveRecordLayout('/pages', 'p0133', 'doc').filterKinds, ['heading']))
})

test('detail bar renders 历史记录 action button when onHistory is provided', () => {
  const withoutHistory = render(<RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" />)
  assert.equal(withoutHistory.queryByTestId('page-history-toggle'), null)
  withoutHistory.unmount()

  let opened = 0
  const withHistory = render(
    <RecordDetailBar record={{ id: 'p0133' }} collectionPath="/pages" onHistory={() => { opened += 1 }} />,
  )
  const btn = withHistory.getByTestId('page-history-toggle')
  assert.equal(btn.getAttribute('aria-label'), '历史记录')
  fireEvent.click(btn)
  assert.equal(opened, 1)
})

test('detail bar star button toggles record favorite and posts to /api/account/starred', async () => {
  const original = globalThis.fetch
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
    const view = render(<RecordDetailBar record={{ id: 'p-star-1', title: '收藏测试页', emoji: '⭐' }} collectionPath="/pages" />)
    const starBtn = view.getByTestId('fsdb-record-star-btn')
    assert.equal(starBtn.getAttribute('aria-pressed'), 'false')
    assert.equal(starBtn.querySelector('svg')?.getAttribute('fill'), 'currentColor', 'unstarred detail bar star uses solid StarIcon matching Home')
    fireEvent.click(starBtn)
    await waitFor(() => {
      assert.equal(starBtn.getAttribute('aria-pressed'), 'true')
    })
    assert.ok(starredPosts.some((p) => Array.isArray(p.starredRecords) && p.starredRecords.some((r: { recordId?: string }) => r.recordId === 'p-star-1')))
    fireEvent.click(starBtn)
    await waitFor(() => {
      assert.equal(starBtn.getAttribute('aria-pressed'), 'false')
    })
  } finally {
    globalThis.fetch = original
  }
})

test('detail bar inherits external view layout by default, supports toggling inherit off/on, and supports reverse sync to external view', async () => {
  const original = globalThis.fetch
  const updates: Array<{ path?: string; content?: Record<string, unknown> }> = []
  const viewPatches: Array<Record<string, unknown>> = []
  globalThis.fetch = (async (input, init) => {
    const url = String(input)
    if (url.includes('/api/db/update') && init?.method === 'POST') {
      updates.push(JSON.parse(String(init.body ?? '{}')) as { path?: string; content?: Record<string, unknown> })
      return new Response('{}', { status: 200 })
    }
    if (!init?.method || init.method === 'GET') {
      return new Response('export default function App() { return <div>local</div> }', { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch

  try {
    resetDetailSessionOverrides()
    const extView: ExternalDetailViewContextValue = {
      collectionPath: '/pages',
      viewId: 'v-attack',
      viewName: '攻击数据',
      ownerPath: '/views/pages::v-attack',
      ownerRecordId: 'pages::v-attack',
      canEdit: true,
      detailViews: [],
      detailPropViews: [
        {
          id: 'attack-data-scene',
          name: '金字塔场景详情',
          kind: 'sandbox',
          file: 'attack-data-scene-v3.jsx',
          dataFile: '',
          source: 'view',
          ownerPath: '/views/pages::v-attack',
        },
      ],
      detailLayouts: [
        {
          id: 'attack-data-scene',
          name: '金字塔场景详情',
          source: 'view',
          contentViewId: 'doc',
          propViewId: 'attack-data-scene',
          sort: 'doc',
          filterKinds: [],
        },
      ],
      defaultDetailLayoutId: 'attack-data-scene',
      patchView: (patch) => viewPatches.push(patch as Record<string, unknown>),
    }

    const view = render(
      <ExternalDetailViewProvider value={extView}>
        <RecordDetailBar record={{ id: 'p-inh-1', title: '攻击记录' }} collectionPath="/pages" />
      </ExternalDetailViewProvider>,
    )

    // Inherit is ON by default -> tab displays external view's 金字塔场景详情
    assert.ok(view.getByTestId('page-layout-tab').textContent?.includes('金字塔场景详情'))

    // Open menu -> switch is checked, view badge present, sync button visible
    fireEvent.click(view.getByTestId('page-layout-tab'))
    const toggle = view.getByTestId('page-layout-inherit-toggle')
    assert.equal(toggle.getAttribute('aria-checked'), 'true')
    const badge = view.getByTestId('page-layout-view-badge-attack-data-scene')
    assert.equal(badge.textContent?.trim(), '来自 攻击数据')
    assert.ok(view.getByTestId('page-layout-sync-to-view'))

    // Toggle inherit OFF -> falls back to 默认视图 and persists inheritExternalView: false
    fireEvent.click(toggle)
    await waitFor(() => {
      assert.equal(view.getByTestId('page-layout-inherit-toggle').getAttribute('aria-checked'), 'false')
      assert.ok(view.getByTestId('page-layout-tab').textContent?.includes('默认视图'))
    })
    assert.ok(
      updates.some(
        (u) =>
          u.path === '/pages/p-inh-1' &&
          String(u.content?.layouts ?? '').includes('"inheritExternalView":false'),
      ),
    )

    // Reverse sync a local custom layout back to the external view
    patchRecordViewCatalog('/pages', 'p-inh-1', {
      propViews: [
        {
          id: 'custom-prop',
          name: '新模板',
          kind: 'sandbox',
          file: 'prop-local.jsx',
          dataFile: 'prop-local.json',
        },
      ],
      layouts: [
        {
          id: 'custom-layout',
          name: '新模板',
          contentViewId: 'doc',
          propViewId: 'custom-prop',
          sort: 'doc',
          filterKinds: [],
        },
      ],
      activeLayoutId: 'custom-layout',
      propViewId: 'custom-prop',
      contentViewId: 'doc',
    })

    await waitFor(() => {
      assert.ok(view.getByTestId('page-layout-sync-custom-layout'))
    })
    fireEvent.click(view.getByTestId('page-layout-sync-custom-layout'))
    await waitFor(() => {
      assert.equal(viewPatches.length, 1)
      assert.equal(viewPatches[0]?.defaultDetailLayoutId, 'custom-layout')
    })

    // Viewer on external view does not see reverse sync button
    cleanup()
    const roView = render(
      <ExternalDetailViewProvider value={{ ...extView, canEdit: false }}>
        <RecordDetailBar record={{ id: 'p-inh-2', title: '只读视图记录' }} collectionPath="/pages" />
      </ExternalDetailViewProvider>,
    )
    fireEvent.click(roView.getByTestId('page-layout-tab'))
    assert.equal(roView.queryByTestId('page-layout-sync-to-view'), null)
  } finally {
    globalThis.fetch = original
    resetDetailSessionOverrides()
  }
})
