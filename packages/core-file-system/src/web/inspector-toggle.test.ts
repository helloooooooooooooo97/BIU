/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { RecordEmojiBoard, SidebarFold } from '@biu/biu-ui'
import { ATOMIC_FIELD_TYPES, TAG_PROPERTY_TYPES, type CollectionSchema } from '@biu/type-file-system'
import { jsxDEV, jsxsDEV } from '../../../../jsx-prod-dev-runtime.ts'
import { emptyFilterGroup } from '../query-logic.ts'
import { EMPTY_HOLD_NODES, bucketsReadyToCache, clearListCache, collectionFromAppUrl, dropListCacheRecords, emptyListHold, forgetListCache, listCacheKey, listHoldFromCache, listHoldResetKey, peekListCache, recordsFingerprint, remapGroupedRecords, rememberListCache, schemaFingerprint, seedListCacheSnap, trashRecordId } from './browser-list-cache.ts'
import { RecordActions } from './browser-row-controls.tsx'
import { BrowserHeader } from './browser-header.tsx'
import { CrumbTrail } from './crumb-trail.tsx'
import { dataSidebarKind, isRecordTreeCollection, sortDataCollections } from './database-path.ts'
import { FieldGlyph, VIEW_MODES, fieldGlyphKind } from './fsdb-cells.tsx'
import { placeCreatedRow } from './group-insert.ts'
import { LayoutPrefsMenu } from './layout-prefs-menu.tsx'
import { ViewModeGlyph } from './nav-glyphs.tsx'
import { getPagePrefs, persistPagePrefs } from './page-width.ts'
import { PaneConfigMenuItem } from './pane-more-menu.tsx'
import { FilterQueryMenu, QueryFlyout } from './query-menus.tsx'
import { RecordDetail } from './record-detail.tsx'
import { parentCrumbTarget, type Crumb } from './sidebar-nav.ts'
import { TableGlyph, idleTableIconKind } from './table-glyph.tsx'
import { pickViewForRoute, routeViewNeedsFetch } from './view-storage.ts'

afterEach(() => {
  cleanup()
  clearListCache()
  vi.restoreAllMocks()
})

function stubMatchMedia() {
  const prev = window.matchMedia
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
  return () => {
    window.matchMedia = prev
  }
}

test('collection and field glyphs map each domain to distinct icons and data attributes', () => {
  assert.equal(idleTableIconKind('cursor'), 'cursor')
  assert.equal(idleTableIconKind('chat'), 'comment')
  assert.equal(idleTableIconKind('chat-bubble-bottom-center-text'), 'comment')
  assert.equal(idleTableIconKind('chat-bubble-left-right'), 'chat')
  assert.equal(idleTableIconKind('chat-bubble'), 'chat')
  assert.equal(idleTableIconKind('rectangle-group'), 'table')
  assert.equal(idleTableIconKind('document'), 'page')
  assert.equal(idleTableIconKind('page'), 'page')
  assert.equal(idleTableIconKind('link'), 'table')
  assert.equal(idleTableIconKind('users'), 'users')
  assert.equal(idleTableIconKind('academic-cap'), 'skill')
  assert.equal(idleTableIconKind('tag'), 'tag')
  assert.equal(idleTableIconKind('bolt'), 'bolt')
  assert.equal(idleTableIconKind('zap'), 'bolt')

  const renderGlyphSvg = (icon: string) => {
    const view = render(createElement(TableGlyph, { icon }))
    const svg = view.container.querySelector('svg')
    assert.ok(svg)
    const html = svg.innerHTML
    cleanup()
    return html
  }
  const cursorSvg = renderGlyphSvg('cursor')
  const commentSvg = renderGlyphSvg('chat')
  const commentCatalogSvg = renderGlyphSvg('chat-bubble-bottom-center-text')
  const chatSvg = renderGlyphSvg('chat-bubble-left-right')
  const widgetSvg = renderGlyphSvg('rectangle-group')
  const pageSvg = renderGlyphSvg('document')
  const mcpSvg = renderGlyphSvg('link')
  const usersSvg = renderGlyphSvg('users')
  const skillSvg = renderGlyphSvg('academic-cap')
  const tagSvg = renderGlyphSvg('tag')
  assert.notEqual(cursorSvg, chatSvg)
  assert.equal(commentCatalogSvg, commentSvg)
  assert.notEqual(commentSvg, chatSvg)
  assert.notEqual(widgetSvg, pageSvg)
  assert.notEqual(skillSvg, pageSvg)
  assert.notEqual(mcpSvg, usersSvg)
  assert.notEqual(tagSvg, pageSvg)

  // Field glyphs distinguish url vs ref, image vs attachment vs document vs file, boolean, and tag
  assert.equal(fieldGlyphKind('url'), 'link')
  assert.equal(fieldGlyphKind('ref'), 'ref')
  assert.equal(fieldGlyphKind('multi-ref'), 'ref')
  assert.equal(fieldGlyphKind('tag'), 'tag')
  assert.notEqual(fieldGlyphKind('image'), 'file')
  assert.notEqual(fieldGlyphKind('attachment'), 'file')

  const renderFieldGlyph = (kind: Parameters<typeof FieldGlyph>[0]['kind']) => {
    const view = render(createElement(FieldGlyph, { kind }))
    const glyphSpan = view.container.querySelector('.fsdb-field-glyph')
    const dataKind = glyphSpan?.getAttribute('data-kind') ?? null
    const svgHtml = view.container.querySelector('svg')?.innerHTML ?? ''
    cleanup()
    return { dataKind, svgHtml }
  }
  const imgG = renderFieldGlyph('image')
  const attG = renderFieldGlyph('attachment')
  const docG = renderFieldGlyph('document')
  const fileG = renderFieldGlyph('file')
  const textG = renderFieldGlyph('string')
  const boolG = renderFieldGlyph('boolean')
  const refG = renderFieldGlyph('ref')
  const tagG = renderFieldGlyph('tag')
  assert.ok(imgG.svgHtml && attG.svgHtml && docG.svgHtml && fileG.svgHtml && boolG.svgHtml)
  assert.notEqual(imgG.svgHtml, attG.svgHtml)
  assert.notEqual(docG.svgHtml, fileG.svgHtml)
  assert.notEqual(imgG.svgHtml, fileG.svgHtml)
  assert.notEqual(boolG.svgHtml, textG.svgHtml)
  assert.equal(refG.dataKind, 'ref')
  assert.equal(tagG.dataKind, 'tag')

  // Tag property types exclude record body file type
  assert.equal(ATOMIC_FIELD_TYPES.includes('file'), true)
  assert.equal((TAG_PROPERTY_TYPES as readonly string[]).includes('file'), false)

  // ViewModeGlyph paints SVG icons without legacy fsdb-ui-glyph wrapper
  const tableMode = render(createElement(ViewModeGlyph, { mode: 'table' }))
  assert.ok(tableMode.container.querySelector('svg'))
  assert.equal(tableMode.container.querySelector('.fsdb-ui-glyph'), null)
  cleanup()

  // Filesystem list is table-only by default; extra modes come from registerView
  assert.deepEqual(
    VIEW_MODES.map((m) => m.id),
    ['table'],
  )
})

test('SidebarFold, dataSidebarKind, tree nesting, and RecordEmojiBoard preserve sidebar navigation invariants', () => {
  const foldClosed = render(createElement(SidebarFold, { open: false, children: createElement('div', null, 'child') }))
  assert.equal(foldClosed.container.querySelector('.sidebar-fold')?.classList.contains('is-open'), false)
  cleanup()

  const foldOpen = render(createElement(SidebarFold, { open: true, children: createElement('div', null, 'child') }))
  assert.equal(foldOpen.container.querySelector('.sidebar-fold')?.classList.contains('is-open'), true)
  cleanup()

  // Pages support parentId record tree nesting; other tables stay flat
  assert.equal(isRecordTreeCollection('/pages'), true)
  assert.equal(isRecordTreeCollection('/plugins'), false)

  // User / public / system collection classification & ordering
  assert.equal(dataSidebarKind('/pages'), 'user')
  assert.equal(dataSidebarKind('/trash'), 'system')
  const ordered = sortDataCollections([
    { path: '/trash', label: '回收站' },
    { path: '/pages', label: '页面' },
  ])
  assert.deepEqual(
    ordered.user.map((t) => t.path),
    ['/pages'],
  )
  assert.deepEqual(
    ordered.system.map((t) => t.path),
    ['/trash'],
  )

  // RecordEmojiBoard renders fixed popover without freeform text input and exposes 恢复默认 button
  const onPick = vi.fn()
  const onClear = vi.fn()
  const onClose = vi.fn()
  const anchor = document.createElement('button')
  document.body.appendChild(anchor)
  try {
    const board = render(
      createElement(RecordEmojiBoard, {
        anchor,
        value: '🚀',
        onPick,
        onClear,
        onClose,
      }),
    )
    assert.ok(document.body.querySelector('.fsdb-emoji-picker.is-fixed'))
    assert.equal(document.body.querySelector('.fsdb-emoji-picker-input'), null)
    const resetBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="恢复默认"]')
    assert.ok(resetBtn)
    assert.equal(resetBtn.textContent?.trim(), '')
    assert.ok(resetBtn.querySelector('svg'))
    fireEvent.click(resetBtn)
    assert.equal(onClear.mock.calls.length, 1)
    void board
  } finally {
    anchor.remove()
  }
})

test('LayoutPrefsMenu and PaneConfigMenuItem manage theme, wide, outlinePin, and navPin without view star', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
  )
  document.documentElement.classList.remove('dark')
  persistPagePrefs({ wide: false, outlinePin: false, navPin: false })

  const menuView = render(
    createElement(LayoutPrefsMenu, {
      prefs: getPagePrefs(),
      testPrefix: 'fsdb-layout',
    }),
  )
  const menu = menuView.getByTestId('fsdb-layout-menu')
  assert.match(menu.textContent ?? '', /主题/)
  assert.match(menu.textContent ?? '', /日间/)
  assert.match(menu.textContent ?? '', /夜间/)
  assert.match(menu.textContent ?? '', /宽屏/)
  assert.match(menu.textContent ?? '', /目录常驻/)
  assert.match(menu.textContent ?? '', /翻页常驻/)
  assert.doesNotMatch(menu.textContent ?? '', /展开悬浮/)

  const darkBtn = menuView.getByTestId('fsdb-layout-theme-dark')
  const lightBtn = menuView.getByTestId('fsdb-layout-theme-light')
  fireEvent.click(darkBtn)
  assert.equal(document.documentElement.classList.contains('dark'), true)
  assert.equal(darkBtn.getAttribute('aria-pressed'), 'true')
  fireEvent.click(lightBtn)
  assert.equal(document.documentElement.classList.contains('dark'), false)
  assert.equal(lightBtn.getAttribute('aria-pressed'), 'true')

  const wideRow = menuView.getByTestId('fsdb-layout-wide')
  const outlineRow = menuView.getByTestId('fsdb-layout-outline-pin')
  const navRow = menuView.getByTestId('fsdb-layout-nav-pin')
  fireEvent.click(wideRow)
  fireEvent.click(outlineRow)
  fireEvent.click(navRow)
  assert.equal(getPagePrefs().wide, true)
  assert.equal(getPagePrefs().outlinePin, true)
  assert.equal(getPagePrefs().navPin, true)
  assert.equal(document.documentElement.dataset.widePage, '1')
  assert.equal(document.documentElement.dataset.outlinePin, '1')
  assert.equal(document.documentElement.dataset.navPin, '1')
  cleanup()

  // PaneConfigMenuItem renders 布局配置 trigger with anchored LayoutPrefsMenu
  const paneView = render(createElement(PaneConfigMenuItem))
  const cfgBtn = paneView.getByTestId('fsdb-pane-config')
  assert.match(cfgBtn.textContent ?? '', /布局配置/)
  assert.equal(paneView.queryByTestId('fsdb-view-star'), null)
  assert.equal(paneView.queryByTestId('fsdb-pane-width-wide'), null)
  assert.equal(paneView.queryByTestId('fsdb-pane-width-narrow'), null)
  fireEvent.click(cfgBtn)
  assert.ok(document.body.querySelector('.is-anchored'))
  cleanup()

  // BrowserHeader more menu exposes all 4 preferences on /agents/<id> record detail pages without gating.
  const headerView = render(
    createElement(BrowserHeader, {
      sidebarGone: false,
      crumbs: [],
      canCreate: false,
      collectionPath: '/agents',
      views: [],
      activeViewId: null,
      selected: { id: 'agent-1', title: '测试代理' },
      detailId: 'agent-1',
      detailRow: { id: 'agent-1', title: '测试代理' },
      title: '代理',
      nested: false,
      localData: false,
      layoutOpen: true,
      layoutRef: { current: null },
      inspectorOpen: false,
      pagePrefs: getPagePrefs(),
      crumbRef: { current: null },
      onCreateRecord: () => undefined,
      onAddEmptyView: () => undefined,
      onSelectView: () => undefined,
      onToggleLayout: () => undefined,
      onCloseLayout: () => undefined,
    }),
  )
  const headerMenu = await waitFor(() => headerView.getByTestId('fsdb-layout-menu'))
  assert.ok(headerMenu.querySelector('[data-testid="fsdb-layout-theme-light"]'))
  assert.ok(headerMenu.querySelector('[data-testid="fsdb-layout-theme-dark"]'))
  assert.ok(headerMenu.querySelector('[data-testid="fsdb-layout-wide"]'))
  assert.ok(headerMenu.querySelector('[data-testid="fsdb-layout-outline-pin"]'))
  assert.ok(headerMenu.querySelector('[data-testid="fsdb-layout-nav-pin"]'))

  const fsdbCss = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(fsdbCss, /\.fsdb-detail-float-nav\{[^}]*opacity:0;transition:opacity \.16s ease/)
  assert.match(fsdbCss, /html\[data-nav-pin="1"\] \.fsdb-detail-float-nav\{[^}]*opacity:1/)
})

test('RecordDetail renders explicit share target inside pane menu in delete -> share -> config order', () => {
  const restoreMM = stubMatchMedia()
  const onDelete = vi.fn()
  try {
    const view = render(
      createElement(RecordDetail, {
        collectionPath: '/pages',
        selected: { id: 'p1', title: '测试页' },
        schema: { fields: { title: { type: 'string', label: '标题' } } },
        chrome: {},
        bodyKey: null,
        detailBody: '',
        draft: {},
        setDraft: () => undefined,
        writeOne: async () => undefined,
        writePatch: async () => undefined,
        renderCell: () => null,
        labelOf: (key: string) => String(key),
        share: createElement('div', { 'data-testid': 'embedded-share-panel' }, '分享面板'),
        onDelete,
      } as never),
    )
    assert.equal(view.queryByTestId('fsdb-detail-more'), null)
    const menuTrigger = view.container.querySelector<HTMLButtonElement>('[data-testid="fsdb-pane-more-trigger"]')
    if (menuTrigger) {
      fireEvent.click(menuTrigger)
      const delEl = document.body.querySelector('[data-testid="fsdb-detail-delete"]')
      const shareEl = document.body.querySelector('[data-testid="fsdb-detail-share"]')
      const cfgEl = document.body.querySelector('[data-testid="fsdb-pane-config"]')
      assert.ok(delEl && shareEl && cfgEl)
      assert.match(shareEl.textContent ?? '', /分享页面/)
      assert.ok(delEl.compareDocumentPosition(shareEl) & Node.DOCUMENT_POSITION_FOLLOWING)
      assert.ok(shareEl.compareDocumentPosition(cfgEl) & Node.DOCUMENT_POSITION_FOLLOWING)
    }
  } finally {
    restoreMM()
  }
})

test('RecordActions renders rounded action pills with text labels and no dock tooltips', () => {
  const onRunAction = vi.fn()
  const schema: CollectionSchema = {
    fields: {
      title: { type: 'string', label: '标题' },
      createdAt: { type: 'datetime' },
      updatedAt: { type: 'datetime' },
    },
    actions: [{ id: 'run', label: '运行', placement: ['row'] }],
  }
  const view = render(
    createElement(RecordActions, {
      row: { id: 'r1', title: '条目', actionIds: ['run'] },
      paintSchema: schema,
      chrome: {},
      useChrome: false,
      busy: false,
      nested: false,
      labelOf: (a: { label: string }) => a.label,
      onRunAction,
    } as never),
  )
  const btn = view.container.querySelector<HTMLButtonElement>('button.fsdb-action-btn')
  assert.ok(btn)
  assert.equal(btn.querySelector('span')?.textContent, '运行')
  assert.equal(btn.getAttribute('data-dock-tip'), null)
  fireEvent.click(btn)
  assert.equal(onRunAction.mock.calls.length, 1)
})

test('CrumbTrail locks root crumb when requested and parentCrumbTarget resolves parent navigation', () => {
  const crumbs: Crumb[] = [
    {
      id: 'col',
      kind: 'collection',
      label: '页面',
      icon: 'document',
      target: { kind: 'collection', collection: '/pages' },
      choices: [{ id: '/pages', label: '页面', target: { kind: 'collection', collection: '/pages' } }],
    },
    {
      id: 'view',
      kind: 'view',
      label: '全部页面',
      target: { kind: 'view', collection: '/pages', viewId: 'all' },
      choices: [{ id: 'all', label: '全部页面', target: { kind: 'view', collection: '/pages', viewId: 'all' } }],
    },
    {
      id: 'rec',
      kind: 'record',
      label: '当前文档',
      target: { kind: 'record', collection: '/pages', recordId: 'p1', viewId: 'all' },
      choices: [{ id: 'p1', label: '当前文档', target: { kind: 'record', collection: '/pages', recordId: 'p1', viewId: 'all' } }],
    },
  ]
  assert.deepEqual(parentCrumbTarget(crumbs), { kind: 'view', collection: '/pages', viewId: 'all' })

  const view = render(
    createElement(CrumbTrail, {
      crumbs,
      lockRootCrumb: true,
      allowMenu: true,
      onPick: () => undefined,
    }),
  )
  const nav = view.container.querySelector('.fsdb-crumbs')
  assert.ok(nav)
  assert.equal(nav.classList.contains('is-parents-open'), false)
  const expandBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="展开父级"]')
  assert.ok(expandBtn)
  fireEvent.click(expandBtn)
  assert.equal(nav.classList.contains('is-parents-open'), true)
})

test('FilterQueryMenu and QueryFlyout expose filter rule/group controls and portal flyout', () => {
  const anchor = document.createElement('button')
  document.body.appendChild(anchor)
  const anchorRef = { current: anchor }
  try {
    const view = render(
      createElement(QueryFlyout, {
        anchorRef,
        align: 'start',
        onClose: () => undefined,
        children: createElement(FilterQueryMenu, {
          bare: true,
          fields: [{ key: 'title', kind: 'string', field: { type: 'string', label: '标题' } }],
          tree: emptyFilterGroup(),
          valueOptions: () => [],
          onChange: () => undefined,
        }),
      }),
    )
    const flyout = document.body.querySelector('.fsdb-query-flyout')
    assert.ok(flyout)
    assert.match(flyout.textContent ?? '', /添加筛选条件/)
    assert.match(flyout.textContent ?? '', /添加筛选分组/)
    void view
  } finally {
    anchor.remove()
  }
})

test('list cache, fingerprints, group insertion, route view selection, and table hold helpers stay sound', () => {
  // Route view selection prefers explicit routeViewId over local default
  const listed = [
    { id: 'all', name: '全部', mode: 'table' as const, sortField: 'updatedAt', sortDir: 'desc' as const, filters: {}, columns: ['title'] },
    { id: 'custom-v', name: '自定义', mode: 'table' as const, sortField: 'title', sortDir: 'asc' as const, filters: {}, columns: ['title'] },
  ]
  assert.equal(pickViewForRoute(listed, '/pages', 'custom-v')?.id, 'custom-v')
  assert.equal(typeof routeViewNeedsFetch, 'function')

  // Fingerprints detect row action changes even when updatedAt is unchanged
  const fpA = recordsFingerprint([{ id: 'r1', title: 'A', updatedAt: 100, actionIds: ['start'] }])
  const fpB = recordsFingerprint([{ id: 'r1', title: 'A', updatedAt: 100, actionIds: ['stop'] }])
  assert.notEqual(fpA, fpB)

  const baseFields = {
    title: { type: 'string' as const, label: '标题' },
    createdAt: { type: 'datetime' as const },
    updatedAt: { type: 'datetime' as const },
  }
  const schemaA: CollectionSchema = { labelField: 'title', fields: baseFields, actions: [{ id: 'start', label: '启动' }] }
  const schemaB: CollectionSchema = { labelField: 'title', fields: baseFields, actions: [{ id: 'stop', label: '停止' }] }
  assert.notEqual(schemaFingerprint(schemaA), schemaFingerprint(schemaB))

  // Group insert places newly created row without duplicates and remapGroupedRecords moves patched rows
  const schema: CollectionSchema = {
    fields: {
      ...baseFields,
      status: { type: 'select', label: '状态', enum: ['待办', '完成'] },
    },
  }
  const buckets = [{ key: '待办', label: '待办', count: 1, rows: [{ id: 't1', status: '待办' }] }]
  const afterInsert = placeCreatedRow(buckets, { id: 't2', status: '待办' }, 'status', schema, [])
  assert.equal(afterInsert.find((b) => b.key === '待办')?.rows.length, 2)
  const afterDup = placeCreatedRow(afterInsert, { id: 't2', status: '待办' }, 'status', schema, [])
  assert.equal(afterDup.find((b) => b.key === '待办')?.rows.length, 2)

  const afterRemap = remapGroupedRecords(
    afterInsert,
    (row) => (row.id === 't2' ? { ...row, status: '完成' } : row),
    'status',
    schema,
    [],
  )
  assert.equal(afterRemap.find((b) => b.key === '待办')?.rows.length, 1)
  assert.equal(afterRemap.find((b) => b.key === '完成')?.rows.length, 1)

  // List cache respects minLimit and drops deleted rows cleanly
  assert.equal(listCacheKey('/pages', 'all'), '/pages\0all')
  const seeded = seedListCacheSnap({ id: 'p1', title: '首页' })
  rememberListCache('/pages', { ...seeded, total: 50 }, 'all')
  assert.ok(peekListCache('/pages', 'all', 1))
  assert.equal(peekListCache('/pages', 'all', 20), undefined)
  dropListCacheRecords('/pages', ['p1'])
  assert.equal(peekListCache('/pages', 'all', 0)?.items.length, 0)
  forgetListCache('/pages')
  assert.equal(peekListCache('/pages', 'all'), undefined)

  // Table hold snapshots & URL parsing
  const hold = emptyListHold(null, listed[0]!, '/pages')
  assert.equal(hold.nodes, EMPTY_HOLD_NODES)
  assert.ok(listHoldResetKey(listed[0]!, '/pages').includes('/pages'))
  const cachedHold = listHoldFromCache(seeded, listed[0]!, '/pages')
  assert.equal(cachedHold.nodes.length, 1)
  assert.equal(bucketsReadyToCache([{ key: 'k', label: 'K', total: 5, rows: [] }]), false)
  assert.equal(bucketsReadyToCache([{ key: 'k', label: 'K', total: 1, rows: [{ id: 'r1' }] }]), true)
  assert.deepEqual(collectionFromAppUrl('/database/pages/view/all'), { collection: '/pages', viewId: 'all' })
  assert.equal(trashRecordId('/pages', 'p1'), 'pages::p1')
})

test('vite production JSX dev runtime shim forwards jsxDEV and jsxsDEV directly to production jsx', () => {
  assert.equal(jsxDEV, jsx)
  assert.equal(jsxsDEV, jsxs)
})

test('filesystem, sidebar, and shell CSS invariants stay intact', () => {
  const fsdbCss = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  const webDir = resolve(import.meta.dirname, '../../../../web')
  const emojiCss = readFileSync(resolve(import.meta.dirname, '../../../biu-ui/src/emoji-board.css'), 'utf8')
  const shellCss =
    readFileSync(resolve(webDir, 'style.css'), 'utf8') +
    readFileSync(resolve(webDir, 'sidebar.css'), 'utf8') +
    emojiCss

  assert.match(fsdbCss, /\.inspector-database-page \.fsdb-detail-float-nav\.has-share\{opacity:1\}/)
  assert.match(fsdbCss, /\.fsdb-detail-more-menu\.has-share/)
  assert.match(fsdbCss, /\.fsdb-detail-more-caret/)
  assert.match(fsdbCss, /:root,\.fsdb-page\{--fsdb-field-person:/)
  assert.match(fsdbCss, /\.fsdb-field-glyph\{[^}]*width:14px/)
  assert.doesNotMatch(fsdbCss, /\.fsdb-page \.fsdb-field-glyph\{/)
  assert.match(fsdbCss, /\.fsdb-record-mark\[data-icon="chat"\]\{--fsdb-glyph:var\(--fsdb-glyph-chat\)\}/)
  assert.match(fsdbCss, /--fsdb-glyph-comment:url\("data:image\/svg\+xml,/)
  assert.match(fsdbCss, /\.fsdb-page \.fsdb-record-mark\[data-icon="comment"\]\{--fsdb-glyph:var\(--fsdb-glyph-comment\)\}/)
  assert.match(fsdbCss, /\.fsdb-record-mark\[data-icon="cursor"\]\{--fsdb-glyph:var\(--fsdb-glyph-cursor\)\}/)
  assert.match(fsdbCss, /fsdb-field-glyph\[data-kind="ref"\]/)
  assert.match(fsdbCss, /--fsdb-field:var\(--fsdb-ui-share\)/)
  assert.match(fsdbCss, /--fsdb-field-tag:/)
  assert.match(fsdbCss, /fsdb-field-glyph\[data-kind="tag"\]/)

  assert.match(shellCss, /\.fsdb-view-preview-records \.chat-session-row\s*>\s*\.chat-session-row-main/)
  assert.match(shellCss, /\.sidebar-fold\s*\{[^}]*grid-template-rows:\s*0fr/s)
  assert.match(shellCss, /\.sidebar-fold\.is-open\s*\{[^}]*grid-template-rows:\s*1fr/)
  assert.doesNotMatch(shellCss, /\.sidebar-fold(?:\.is-animating)?\s*\{[^}]*transition:\s*grid-template-rows/s)
  assert.match(shellCss, /\.sidebar-fold\.is-animating\s*>\s*\.sidebar-fold-inner\s*\{[^}]*transition:\s*opacity/)
  assert.match(shellCss, /\.sidebar-group-fold:is\(:hover,\s*:focus-within\) \.sidebar-group-fold-face/)
  assert.match(shellCss, /\.sidebar-group-fold:is\(:hover,\s*:focus-within\) \.sidebar-group-fold-chevron/)
  assert.doesNotMatch(shellCss, /\.chat-session-row:hover \.sidebar-group-fold-chevron/)
  assert.match(shellCss, /\.fsdb-record-emoji\s*\{[^}]*display:\s*inline-flex/s)
  assert.match(shellCss, /\.fsdb-record-emoji\s*\{[^}]*width:\s*16px/s)
  assert.match(shellCss, /\.fsdb-record-emoji\s*\{[^}]*height:\s*16px/s)
  assert.match(shellCss, /\.fsdb-emoji-picker\s*\{[^}]*border-radius:\s*var\(--biu-radius-popover\)/s)
  assert.match(shellCss, /\.fsdb-emoji-picker\s*\{[^}]*background:\s*var\(--biu-color-bg-popover\)/s)
  assert.match(shellCss, /--biu-color-bg-popover:/)
  assert.match(shellCss, /--biu-color-border-popover:/)
  assert.match(shellCss, /--biu-radius-popover:/)
  assert.match(shellCss, /--biu-shadow-popover:/)
  assert.match(shellCss, /\.fsdb-emoji-picker-presets\s*\{[^}]*grid-template-columns:\s*repeat\(8/)
})
