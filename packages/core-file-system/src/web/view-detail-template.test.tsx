/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, it, vi } from 'vitest'
import {
  DEFAULT_RECORD_LAYOUT_ID,
  DEFAULT_RECORD_PROP_VIEW_ID,
  defaultRecordLayout,
  listedRecordLayouts,
  normalizeStoredRecordLayouts,
  parseRecordLayoutInherit,
} from '@biu/type-file-system/record-views'
import { collectAssetNames } from '../asset-refs.ts'
import { emptyFilterGroup } from '../query-logic.ts'
import { normalizeSavedView, type SavedView } from '../shared/saved-view.ts'
import { SavedViewsStore } from '../host/saved-views.ts'
import { RecordViewsStore } from '../host/record-views.ts'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { buildListChromeLock } from './browser-chrome-locks.ts'
import { ViewSettingsMenu } from './view-settings-menu.tsx'
import { RecordProperties } from './record-prop-host.tsx'
import {
  buildExternalDetailViewContext,
  createViewDetailLayout,
  createViewDetailSlotSandbox,
  deleteViewDetailSlotSandbox,
  ExternalDetailViewProvider,
  patchViewDetailLayout,
  recordMatchesExternalView,
  resetDetailSessionOverrides,
  resolveEffectiveRecordDetailViews,
  syncRecordLayoutToExternalView,
} from './view-detail-template.tsx'

afterEach(() => {
  cleanup()
  resetDetailSessionOverrides()
  vi.restoreAllMocks()
})

function makeView(overrides: Partial<SavedView> = {}): SavedView {
  return normalizeSavedView({
    id: 'v-attack',
    name: '攻击数据',
    mode: 'table',
    sortField: 'title',
    sortDir: 'asc',
    filters: {},
    columns: ['title'],
    ...overrides,
  })
}

describe('view detail templates & per-record inheritance', () => {
  it('persists detailViews, detailPropViews, detailLayouts, defaultDetailLayoutId and syncs content_refs on SavedViewsStore', async () => {
    const store = new SavedViewsStore()
    store.setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
    store.setWorkspaceResolver(() => 'ws-1')
    try {

    const propSandbox = {
      id: 'attack-data-scene',
      name: '金字塔场景详情',
      kind: 'sandbox' as const,
      file: 'attack-data-scene-v3.jsx',
      dataFile: '',
    }
    const layout = {
      id: 'attack-data-scene',
      name: '金字塔场景详情',
      contentViewId: 'doc',
      propViewId: 'attack-data-scene',
      sort: 'doc' as const,
      filterKinds: [],
    }

    const res = store.applyPatch(
      '/pages',
      {
        upsert: [
          {
            id: 'v-attack',
            name: '攻击数据',
            detailPropViews: [propSandbox],
            detailLayouts: [layout],
            defaultDetailLayoutId: 'attack-data-scene',
          },
          { id: 'v-all', name: '全部页面' },
        ],
      },
      'acc-owner',
      'ws-1',
    )

    const saved = res.views.find((v) => v.id === 'v-attack')
    assert.equal(saved?.defaultDetailLayoutId, 'attack-data-scene')
    assert.equal(saved?.detailPropViews?.[0]?.file, 'attack-data-scene-v3.jsx')
    assert.equal(saved?.detailPropViews?.[0]?.dataFile, '')
    assert.equal(saved?.detailLayouts?.[0]?.name, '金字塔场景详情')

    // Clearing defaultDetailLayoutId via null removes it cleanly
    const cleared = store.applyPatch(
      '/pages',
      { upsert: [{ id: 'v-attack', defaultDetailLayoutId: null }] },
      'acc-owner',
      'ws-1',
    )
    assert.equal(cleared.views.find((v) => v.id === 'v-attack')?.defaultDetailLayoutId, undefined)
    await store.flushAsync()
    } finally {
      store.dispose()
    }
  })

  it('round-trips inheritExternalView=false through RecordViewsStore without schema migration', async () => {
    const store = new RecordViewsStore()
    store.setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
    try {
      // Default record has empty layouts -> inheritExternalView defaults to true
      const initial = await store.readAsync('/pages', 'p1')
      assert.equal(parseRecordLayoutInherit(initial.layouts), true)

      // Write inheritExternalView=false metadata alongside custom layout
      const payload = normalizeStoredRecordLayouts([
        { id: DEFAULT_RECORD_LAYOUT_ID, inheritExternalView: false },
        { id: 'custom-1', name: '个人视角', contentViewId: 'doc', propViewId: 'source', sort: 'doc', filterKinds: [] },
      ])
      await store.writeAsync('/pages', 'p1', { layouts: payload })

      const reloaded = await store.readAsync('/pages', 'p1')
      assert.equal(parseRecordLayoutInherit(reloaded.layouts), false)
      const listed = listedRecordLayouts(reloaded.layouts)
      assert.equal(listed[0]?.id, DEFAULT_RECORD_LAYOUT_ID)
      assert.equal(listed[0]?.inheritExternalView, false)
      assert.equal(listed[1]?.id, 'custom-1')

      // Turning inherit back on removes the builtin-default metadata entry when name is default
      await store.writeAsync('/pages', 'p1', {
        layouts: [{ id: 'custom-1', name: '个人视角', contentViewId: 'doc', propViewId: 'source', sort: 'doc', filterKinds: [] }],
      })
      assert.equal(parseRecordLayoutInherit((await store.readAsync('/pages', 'p1')).layouts), true)
    } finally {
      store.dispose()
    }
  })

  it('resolves inherited view template when inheritExternalView is ON and falls back to record layout when OFF or in another view', () => {
    const attackView = makeView({
      id: 'v-attack',
      name: '攻击数据',
      detailPropViews: [
        { id: 'attack-data-scene', name: '金字塔场景详情', kind: 'sandbox', file: 'attack-data-scene-v3.jsx', dataFile: '' },
      ],
      detailLayouts: [
        { id: 'attack-data-scene', name: '金字塔场景详情', contentViewId: 'doc', propViewId: 'attack-data-scene', sort: 'doc', filterKinds: [] },
      ],
      defaultDetailLayoutId: 'attack-data-scene',
    })
    const allPagesView = makeView({ id: 'v-all', name: '全部页面' })

    const attackCtx = buildExternalDetailViewContext('/pages', attackView)
    const allCtx = buildExternalDetailViewContext('/pages', allPagesView)
    const builtin = defaultRecordLayout('doc')

    // 1. Inherit ON inside 攻击数据 view -> automatically activates 金字塔场景详情
    const inherited = resolveEffectiveRecordDetailViews({
      recordLayouts: [builtin],
      recordActiveLayout: builtin,
      recordPropViews: [],
      recordContentViews: [],
      recordPropViewId: DEFAULT_RECORD_PROP_VIEW_ID,
      recordContentViewId: 'doc',
      inheritExternalView: true,
      externalView: attackCtx,
    })
    assert.equal(inherited.activeLayout.id, 'attack-data-scene')
    assert.equal(inherited.activeLayout.source, 'view')
    assert.equal(inherited.propViewId, 'attack-data-scene')
    assert.equal(inherited.propViews[0]?.ownerPath, '/views/pages::v-attack')

    // 2. Inherit OFF inside 攻击数据 view -> uses record's own default layout
    const decoupled = resolveEffectiveRecordDetailViews({
      recordLayouts: [builtin],
      recordActiveLayout: builtin,
      recordPropViews: [],
      recordContentViews: [],
      recordPropViewId: DEFAULT_RECORD_PROP_VIEW_ID,
      recordContentViewId: 'doc',
      inheritExternalView: false,
      externalView: attackCtx,
    })
    assert.equal(decoupled.activeLayout.id, DEFAULT_RECORD_LAYOUT_ID)
    assert.equal(decoupled.propViewId, DEFAULT_RECORD_PROP_VIEW_ID)
    assert.equal(decoupled.propViews.length, 0)

    // 3. Same record opened in 全部页面 (no defaultDetailLayoutId) -> uses default table
    const inAllPages = resolveEffectiveRecordDetailViews({
      recordLayouts: [builtin],
      recordActiveLayout: builtin,
      recordPropViews: [],
      recordContentViews: [],
      recordPropViewId: DEFAULT_RECORD_PROP_VIEW_ID,
      recordContentViewId: 'doc',
      inheritExternalView: true,
      externalView: allCtx,
    })
    assert.equal(inAllPages.activeLayout.id, DEFAULT_RECORD_LAYOUT_ID)
    assert.equal(inAllPages.propViewId, DEFAULT_RECORD_PROP_VIEW_ID)
  })

  it('ViewSettingsMenu configures detail templates and respects canEditSavedView permissions', async () => {
    const patches: Array<Partial<SavedView>> = []
    const puts: string[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (init?.method === 'PUT') puts.push(url)
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    try {
      const editableView = makeView({
        viewRole: 'editor',
        detailPropViews: [
          { id: 'attack-data-scene', name: '金字塔场景详情', kind: 'sandbox', file: 'attack-data-scene-v3.jsx', dataFile: '' },
        ],
        detailLayouts: [
          { id: 'attack-data-scene', name: '金字塔场景详情', contentViewId: 'doc', propViewId: 'attack-data-scene', sort: 'doc', filterKinds: [] },
        ],
        defaultDetailLayoutId: 'attack-data-scene',
      })

      const commonProps = {
        tab: 'view' as const,
        onTabChange: () => undefined,
        sheet: false,
        collectionPath: '/pages',
        commitViewName: () => undefined,
        mode: 'table' as const,
        setMode: () => undefined,
        extraViews: [],
        extraRows: [],
        patchActiveView: (p: Partial<SavedView>) => patches.push(p),
        wrapCells: false,
        setWrap: () => undefined,
        truncateCells: true,
        setTruncate: () => undefined,
        showRowNumbers: false,
        setRowNumbers: () => undefined,
        showTree: false,
        setTree: () => undefined,
        pageSize: 20,
        changePageSize: () => undefined,
        renderVisibleColumnsFlyout: () => createElement('div'),
        filterActive: false,
        filterTree: emptyFilterGroup(),
        filterFields: [],
        filterValueOptions: () => [],
        applyFilterTree: () => undefined,
        sortCustom: false,
        sorts: [],
        sortFields: [],
        applySorts: () => undefined,
        grouping: false,
        groupBy: '',
        panelGroups: [],
        groupFields: [],
        setGroupKey: () => undefined,
        setGroupSettings: () => undefined,
        onClose: () => undefined,
      }

      const view = render(createElement(ViewSettingsMenu, { ...commonProps, activeView: editableView }))
      const row = view.getByTestId('fsdb-vset-detail-row')
      assert.ok(row.textContent?.includes('金字塔场景详情'))
      assert.ok(view.getByTestId('fsdb-vset-detail-slots'))

      // Open detail accordion and switch back to 默认视图
      fireEvent.click(row.querySelector('button.fsdb-group-acc-btn')!)
      fireEvent.click(view.getByTestId('fsdb-vset-detail-default'))
      assert.deepEqual(patches[0], { defaultDetailLayoutId: undefined })

      // Create a new combined detail template
      fireEvent.click(row.querySelector('button.fsdb-group-acc-btn')!)
      fireEvent.click(view.getByTestId('fsdb-vset-detail-create-layout'))
      assert.equal(patches.length, 2)
      assert.equal(patches[1]?.detailLayouts?.length, 2)
      assert.equal(patches[1]?.defaultDetailLayoutId, patches[1]?.detailLayouts?.[1]?.id)

      // Configure BOTH prop sandbox and content sandbox/builtin on the active template
      const propRow = view.getByTestId('fsdb-vset-detail-prop-row')
      fireEvent.click(propRow.querySelector('button.fsdb-group-acc-btn')!)
      fireEvent.click(view.getByTestId('fsdb-vset-detail-create-prop'))
      await waitFor(() => {
        assert.equal(puts.length, 1)
        assert.ok(puts[0]?.includes('/api/db/file/view-prop-'))
        assert.ok(puts[0]?.includes('path=%2Fviews%2Fpages%3A%3Av-attack'))
        assert.equal(patches.length, 3)
        assert.equal(patches[2]?.detailPropViews?.length, 2)
        // Keeps contentViewId intact when attaching a prop sandbox
        assert.equal(patches[2]?.detailLayouts?.[0]?.contentViewId, 'doc')
      })

      const contentRow = view.getByTestId('fsdb-vset-detail-content-row')
      fireEvent.click(contentRow.querySelector('button.fsdb-group-acc-btn')!)
      fireEvent.click(view.getByTestId('fsdb-vset-detail-create-content'))
      await waitFor(() => {
        assert.equal(puts.length, 2)
        assert.ok(puts[1]?.includes('/api/db/file/view-content-'))
        assert.equal(patches.length, 4)
        assert.equal(patches[3]?.detailViews?.length, 1)
        // Keeps propViewId intact when attaching a content sandbox
        assert.equal(patches[3]?.detailLayouts?.[0]?.propViewId, 'attack-data-scene')
      })

      // Switch content slot to 隐藏 without overwriting propViewId
      fireEvent.click(contentRow.querySelector('button.fsdb-group-acc-btn')!)
      fireEvent.click(view.getByTestId('fsdb-vset-detail-content-hidden'))
      assert.equal(patches.length, 5)
      assert.equal(patches[4]?.detailLayouts?.[0]?.propViewId, 'attack-data-scene')
      assert.equal(patches[4]?.detailLayouts?.[0]?.contentViewId, 'hidden')

      // Viewer role cannot create or delete detail templates or slot sandboxes
      cleanup()
      const viewerView = makeView({ ...editableView, viewRole: 'viewer' })
      const ro = render(createElement(ViewSettingsMenu, { ...commonProps, activeView: viewerView }))
      fireEvent.click(ro.getByTestId('fsdb-vset-detail-row').querySelector('button.fsdb-group-acc-btn')!)
      assert.equal(ro.queryByTestId('fsdb-vset-detail-create-layout'), null)
      assert.equal(ro.queryByTestId('fsdb-vset-detail-create-prop'), null)
      assert.equal(ro.queryByTestId('fsdb-vset-detail-create-content'), null)
      assert.equal(ro.queryByTestId('fsdb-vset-detail-delete-attack-data-scene'), null)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('combined detail layout helpers allow independent prop + content sandboxes and safe deletion', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch
    try {
      let current = makeView({ id: 'v-combo', name: '组合视图', viewRole: 'editor' })
      const apply = (patch: Partial<SavedView>) => {
        current = makeView({ ...current, ...patch })
      }
      const layout = createViewDetailLayout({ activeView: current, name: '复合模板', fallbackContent: 'doc', patchView: apply })
      assert.equal(current.defaultDetailLayoutId, layout.id)
      assert.equal(layout.propViewId, DEFAULT_RECORD_PROP_VIEW_ID)
      assert.equal(layout.contentViewId, 'doc')

      const propSb = await createViewDetailSlotSandbox({
        collectionPath: '/pages',
        activeView: current,
        layoutId: layout.id,
        kind: 'prop',
        name: '属性看板',
        patchView: apply,
      })
      const contentSb = await createViewDetailSlotSandbox({
        collectionPath: '/pages',
        activeView: current,
        layoutId: layout.id,
        kind: 'content',
        name: '正文渲染',
        patchView: apply,
      })
      assert.equal(current.detailLayouts?.[0]?.propViewId, propSb.id)
      assert.equal(current.detailLayouts?.[0]?.contentViewId, contentSb.id)
      assert.equal(current.detailPropViews?.length, 1)
      assert.equal(current.detailViews?.length, 1)

      patchViewDetailLayout(current, layout.id, { contentViewId: 'outline' }, apply)
      assert.equal(current.detailLayouts?.[0]?.propViewId, propSb.id)
      assert.equal(current.detailLayouts?.[0]?.contentViewId, 'outline')

      deleteViewDetailSlotSandbox(current, 'prop', propSb.id, 'doc', apply)
      assert.equal(current.detailPropViews, undefined)
      assert.equal(current.detailLayouts?.[0]?.propViewId, DEFAULT_RECORD_PROP_VIEW_ID)
      assert.equal(current.detailLayouts?.[0]?.contentViewId, 'outline')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('syncRecordLayoutToExternalView clones record sandbox JSX into /views and sets external view default template', async () => {
    const patches: Array<Partial<SavedView>> = []
    const uploaded: Array<{ url: string; body: string }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (!init?.method || init.method === 'GET') {
        return new Response('export default function App() { return <div>synced</div> }', { status: 200 })
      }
      if (init.method === 'PUT') {
        uploaded.push({ url, body: String(init.body ?? '') })
        return new Response('{}', { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    try {
      const extView = buildExternalDetailViewContext(
        '/pages',
        makeView({ id: 'v-attack', name: '攻击数据', viewRole: 'editor' }),
        (patch) => patches.push(patch),
      )!
      const result = await syncRecordLayoutToExternalView({
        collectionPath: '/pages',
        record: { id: 'p-local', title: '测试攻击页' },
        externalView: extView,
        layout: {
          id: 'my-scene',
          name: '金字塔场景详情',
          contentViewId: 'doc',
          propViewId: 'prop-local-1',
          sort: 'doc',
          filterKinds: [],
        },
        propViewId: 'prop-local-1',
        contentViewId: 'doc',
        recordPropViews: [
          {
            id: 'prop-local-1',
            name: '金字塔场景详情',
            kind: 'sandbox',
            file: 'prop-view-p-local-1.jsx',
            dataFile: 'prop-view-data-p-local-1.json',
          },
        ],
        recordContentViews: [],
      })

      assert.equal(result.layoutId, 'my-scene')
      assert.equal(result.layoutName, '金字塔场景详情')
      assert.equal(uploaded.length, 1)
      assert.ok(uploaded[0]?.url.includes('path=%2Fviews%2Fpages%3A%3Av-attack'))
      assert.ok(uploaded[0]?.body.includes('synced'))
      assert.equal(patches.length, 1)
      assert.equal(patches[0]?.defaultDetailLayoutId, 'my-scene')
      assert.equal(patches[0]?.detailPropViews?.[0]?.id, 'prop-local-1')
      assert.equal(patches[0]?.detailPropViews?.[0]?.dataFile, '')
      assert.equal(patches[0]?.detailLayouts?.[0]?.id, 'my-scene')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('buildListChromeLock invalidates when activeView detail template name or default changes', () => {
    const baseView = makeView({
      detailPropViews: [
        { id: 'attack-data-scene', name: '金字塔场景详情', kind: 'sandbox', file: 'attack-data-scene-v3.jsx', dataFile: '' },
      ],
      detailLayouts: [
        { id: 'attack-data-scene', name: '金字塔场景详情', contentViewId: 'doc', propViewId: 'attack-data-scene', sort: 'doc', filterKinds: [] },
      ],
      defaultDetailLayoutId: 'attack-data-scene',
    })
    const renamedView = makeView({
      ...baseView,
      detailPropViews: [
        { id: 'attack-data-scene', name: '攻击数据展示', kind: 'sandbox', file: 'attack-data-scene-v3.jsx', dataFile: '' },
      ],
      detailLayouts: [
        { id: 'attack-data-scene', name: '攻击数据展示', contentViewId: 'doc', propViewId: 'attack-data-scene', sort: 'doc', filterKinds: [] },
      ],
    })
    const lockArgs = (activeView: SavedView) => ({
      sheet: false,
      searchExpanded: false,
      query: '',
      viewMenuOpen: false,
      modeMenuOpen: false,
      sortMenuOpen: false,
      filterOpen: false,
      groupOpen: false,
      columnMenuOpen: false,
      configOpen: true,
      createScopeOpen: false,
      createScope: 'personal',
      createTypeOpen: false,
      createTypePath: '',
      isDataOverview: false,
      overviewCreateTables: [],
      hasExternalViews: false,
      localData: false,
      canCreate: true,
      canAskNewPlugin: false,
      refreshing: false,
      notice: '',
      activeViewId: activeView.id,
      views: [activeView],
      lockedSource: '',
      lockedKind: '',
      lockedKindLabel: '',
      mode: 'table' as const,
      extraViews: [],
      viewsSaveError: '',
      extraRows: [],
      sandboxViews: [],
      sortCustom: false,
      sorts: [],
      filterActive: false,
      catalogLocks: {},
      filterTree: emptyFilterGroup(),
      grouping: false,
      groupBy: '',
      groupConfig: undefined,
      panelGroups: [],
      wrapCells: false,
      truncateCells: true,
      showRowNumbers: false,
      showTree: false,
      freezeTitle: false,
      pageSize: 100,
      columns: [],
      allColumnKeys: [],
      schema: undefined,
      tagCatalog: [],
      viewBanner: null,
      viewEmoji: '',
      activeView,
      title: '页面',
      pickedIds: [],
      bulkMenuOpen: false,
      bulkMenuBox: { top: 0, left: 0 },
    })

    const beforeLock = buildListChromeLock(lockArgs(baseView))
    const afterLock = buildListChromeLock(lockArgs(renamedView))
    assert.notEqual(beforeLock, afterLock)
  })

  it('recordMatchesExternalView rejects records that do not match the filtered external view', () => {
    const attackView = makeView({
      id: 'v-attack',
      name: '攻击数据',
      filterTree: {
        kind: 'group',
        id: 'g-attack',
        combinator: 'and',
        children: [{ kind: 'rule', id: 'r-tag', field: 'tag', op: 'eq', value: 'tag' }],
      },
    })
    const unfilteredView = makeView({ id: 'all', name: '全部页面' })

    const attackRecord = { id: 'p01', title: 'P01', tag: { tags: ['tag'], values: {} } }
    const unrelatedRecord = { id: 'v2-11', title: 'V2-11', tag: { tags: ['safety-agent-os-2'], values: {} } }

    assert.equal(recordMatchesExternalView(attackRecord, attackView), true)
    assert.equal(recordMatchesExternalView(unrelatedRecord, attackView), false)
    assert.equal(recordMatchesExternalView(unrelatedRecord, unfilteredView), true)
    assert.equal(recordMatchesExternalView(null, attackView), true)
  })

  it('collectAssetNames includes detailViews and detailPropViews on /views records for db_file access', () => {
    const viewRow = {
      id: 'pages::v-attack',
      detailPropViews: [{ id: 'prop-1', name: '属性模板', kind: 'sandbox', file: 'attack-data-scene-v3.jsx', dataFile: '' }],
      detailViews: [{ id: 'content-1', name: '内容模板', kind: 'sandbox', file: 'view-content-1.jsx', dataFile: '' }],
    }
    const names = collectAssetNames(viewRow)
    assert.equal(names.has('attack-data-scene-v3.jsx'), true)
    assert.equal(names.has('view-content-1.jsx'), true)
  })

  it('RecordProperties stamps external view ownerPath on data-biu-path for sandbox pick', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response('export default function View() { return <section>攻击数据卡片</section> }', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })) as typeof fetch
    try {
      const attackView = makeView({
        id: '1796606596303-84btp0sc',
        name: '攻击数据',
        viewRole: 'editor',
        detailPropViews: [
          { id: 'attack-data-scene', name: '攻击数据展示', kind: 'sandbox', file: 'attack-data-scene-v3.jsx', dataFile: '' },
        ],
        detailLayouts: [
          { id: 'attack-data-scene', name: '攻击数据展示', contentViewId: 'doc', propViewId: 'attack-data-scene', sort: 'doc', filterKinds: [] },
        ],
        defaultDetailLayoutId: 'attack-data-scene',
      })
      const extCtx = buildExternalDetailViewContext('/pages', attackView)
      const rendered = render(
        <ExternalDetailViewProvider value={extCtx}>
          <RecordProperties
            collectionPath="/pages"
            record={{ id: 'meta_attack_1', title: 'P1037' }}
            schema={{
              labelField: 'title',
              fields: {
                title: { type: 'string', label: '标题' },
                createdAt: { type: 'datetime', label: '创建时间' },
                updatedAt: { type: 'datetime', label: '更新时间' },
              },
            }}
            writable
          >
            <div />
          </RecordProperties>
        </ExternalDetailViewProvider>,
      )
      const preview = rendered.getByTestId('record-prop-host-preview')
      assert.equal(preview.getAttribute('data-page-path'), '/pages/meta_attack_1')
      assert.equal(preview.getAttribute('data-biu-path'), '/views/pages::1796606596303-84btp0sc')
      assert.equal(preview.getAttribute('data-biu-name'), 'attack-data-scene-v3.jsx')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('supports prop/content view configuration on default detail layout and quick-edit sandbox to Agent', async () => {
    const patches: Partial<SavedView>[] = []
    let closedCount = 0
    const defaultView = makeView({
      id: 'v-default-slots',
      name: '代码提交',
      viewRole: 'editor',
      detailPropViews: [
        { id: 'prop-custom', name: '自定义属性', kind: 'sandbox', file: 'view-prop-prop-custom.jsx', dataFile: '' },
      ],
      detailViews: [
        { id: 'content-custom', name: '自定义正文', kind: 'sandbox', file: 'view-content-content-custom.jsx', dataFile: '' },
      ],
      // defaultDetailLayoutId omitted => 默认视图
    })

    const view = render(
      createElement(ViewSettingsMenu, {
        tab: 'view' as const,
        onTabChange: () => undefined,
        sheet: false,
        collectionPath: '/pages',
        activeView: defaultView,
        commitViewName: () => undefined,
        mode: 'table' as const,
        setMode: () => undefined,
        extraViews: [],
        extraRows: [],
        patchActiveView: (p: Partial<SavedView>) => patches.push(p),
        wrapCells: false,
        setWrap: () => undefined,
        truncateCells: false,
        setTruncate: () => undefined,
        showRowNumbers: false,
        setRowNumbers: () => undefined,
        showTree: false,
        setTree: () => undefined,
        pageSize: 20,
        changePageSize: () => undefined,
        renderVisibleColumnsFlyout: () => createElement('div'),
        filterActive: false,
        filterTree: emptyFilterGroup(),
        filterFields: [],
        filterValueOptions: () => [],
        applyFilterTree: () => undefined,
        sortCustom: false,
        sorts: [],
        sortFields: [],
        applySorts: () => undefined,
        grouping: false,
        groupBy: '',
        panelGroups: [],
        groupFields: [],
        setGroupKey: () => undefined,
        setGroupSettings: () => undefined,
        onClose: () => {
          closedCount += 1
        },
      }),
    )

    // Default view still exposes propView and contentView slots
    assert.ok(view.getByTestId('fsdb-vset-detail-slots'))
    const propRow = view.getByTestId('fsdb-vset-detail-prop-row')
    fireEvent.click(propRow.querySelector('button.fsdb-group-acc-btn')!)
    fireEvent.click(view.getByTestId('fsdb-vset-detail-prop-prop-custom'))
    assert.equal(patches.length, 1)
    assert.equal(patches[0]?.detailLayouts?.[0]?.id, DEFAULT_RECORD_LAYOUT_ID)
    assert.equal(patches[0]?.detailLayouts?.[0]?.propViewId, 'prop-custom')
    assert.equal(patches[0]?.detailLayouts?.[0]?.contentViewId, 'doc')

    // Effective resolution inherits the default layout's configured prop/content views
    const configuredView = makeView({
      ...defaultView,
      detailLayouts: [
        {
          id: DEFAULT_RECORD_LAYOUT_ID,
          name: '默认视图',
          propViewId: 'prop-custom',
          contentViewId: 'hidden',
          sort: 'doc',
          filterKinds: [],
        },
      ],
    })
    const ext = buildExternalDetailViewContext('/pages', configuredView)
    const effective = resolveEffectiveRecordDetailViews({
      recordLayouts: [defaultRecordLayout('doc')],
      recordActiveLayout: defaultRecordLayout('doc'),
      recordPropViews: [],
      recordContentViews: [],
      recordPropViewId: '',
      recordContentViewId: '',
      inheritExternalView: true,
      externalView: ext,
      fallbackContent: 'doc',
    })
    assert.equal(effective.activeLayout.id, DEFAULT_RECORD_LAYOUT_ID)
    assert.equal(effective.propViewId, 'prop-custom')
    assert.equal(effective.contentViewId, 'hidden')

    // Quick-edit buttons exist on both prop and content sandboxes and close popover on click
    const propQuickEdit = view.getByTestId('fsdb-vset-detail-prop-ask-agent-prop-custom')
    const contentQuickEdit = view.getByTestId('fsdb-vset-detail-content-ask-agent-content-custom')
    assert.ok(propQuickEdit)
    assert.ok(contentQuickEdit)
    fireEvent.click(propQuickEdit)
    assert.equal(closedCount, 1)
    fireEvent.click(contentQuickEdit)
    assert.equal(closedCount, 2)
  })
})
