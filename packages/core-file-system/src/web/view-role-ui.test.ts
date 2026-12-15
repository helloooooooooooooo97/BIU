/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, it, vi } from 'vitest'
import { emptyFilterGroup } from '../query-logic.ts'
import { canDeleteSavedView, canEditSavedView, normalizeViewRole } from '../shared/saved-view.ts'
import { rankListedViews, type SavedView } from './saved-view.ts'
import { createBrowserViewCrud } from './use-browser-view-crud.ts'
import { ViewOrderMenu } from './view-order-menu.tsx'
import { mergeSavedViewLists, savedViewFromRecord } from './view-storage.ts'
import { SavedViewsStore } from '../host/saved-views.ts'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('view role permissions & UI guards', () => {
  it('maps viewRole to edit/delete capabilities accurately', () => {
    assert.equal(normalizeViewRole('owner'), 'owner')
    assert.equal(normalizeViewRole('manager'), 'manager')
    assert.equal(normalizeViewRole('editor'), 'editor')
    assert.equal(normalizeViewRole('commenter'), 'commenter')
    assert.equal(normalizeViewRole('viewer'), 'viewer')
    assert.equal(normalizeViewRole('invalid'), undefined)

    assert.equal(canEditSavedView({ viewRole: 'owner' }), true)
    assert.equal(canEditSavedView({ viewRole: 'manager' }), true)
    assert.equal(canEditSavedView({ viewRole: 'editor' }), true)
    assert.equal(canEditSavedView({ viewRole: 'commenter' }), false)
    assert.equal(canEditSavedView({ viewRole: 'viewer' }), false)
    assert.equal(canEditSavedView({}), true)

    assert.equal(canDeleteSavedView({ viewRole: 'owner' }), true)
    assert.equal(canDeleteSavedView({ viewRole: 'manager' }), true)
    assert.equal(canDeleteSavedView({ viewRole: 'owner', locked: true }), false)
    assert.equal(canDeleteSavedView({ viewRole: 'manager', locked: true }), false)
    assert.equal(canDeleteSavedView({ viewRole: 'editor' }), false)
    assert.equal(canDeleteSavedView({ viewRole: 'commenter' }), false)
    assert.equal(canDeleteSavedView({ viewRole: 'viewer' }), false)
    assert.equal(canDeleteSavedView({}), true)
    assert.equal(canDeleteSavedView({ locked: true }), false)
  })

  it('propagates and updates viewRole through savedViewFromRecord and mergeSavedViewLists', () => {
    const v1 = savedViewFromRecord({
      viewId: 'v-1',
      title: '测试视图',
      mode: 'table',
      viewRole: 'viewer',
      updatedAt: 1000,
    })
    assert.equal(v1?.viewRole, 'viewer')

    const v2 = savedViewFromRecord({
      viewId: 'v-1',
      title: '测试视图',
      mode: 'table',
      viewRole: 'editor',
      updatedAt: 1000,
    })
    const merged = mergeSavedViewLists([v1!], [v2!])
    assert.equal(merged[0]?.viewRole, 'editor')
  })

  it('SavedViewsStore.rows emits viewRole resolved by policyGuard.viewRoleFor', async () => {
    const store = new SavedViewsStore()
    store.setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
    store.setWorkspaceResolver(() => 'ws-1')
    try {
      store.setPolicyGuard({
        canSeeView: () => true,
        viewRoleFor: (_ws, _col, view, accountId) => {
          if (view.createdBy === accountId) return 'owner'
          return view.id === 'v-edit' ? 'editor' : 'viewer'
        },
      })
      store.applyPatch('/pages', {
        upsert: [
          { id: 'v-edit', name: '编辑视图', createdBy: 'acc-a', accessMode: 'private' },
          { id: 'v-read', name: '查看视图', createdBy: 'acc-a', accessMode: 'private' },
        ],
      }, 'acc-a', 'ws-1')

      const rows = store.rows([{ id: 'pages', path: '/pages', label: '页面', kind: 'collection', view: { title: '页面' } } as never], 'acc-b', 'ws-1')
      assert.equal(rows.find((r) => r.viewId === 'v-edit')?.viewRole, 'editor')
      assert.equal(rows.find((r) => r.viewId === 'v-read')?.viewRole, 'viewer')
      await store.flushAsync()
    } finally {
      store.dispose()
    }
  })

  it('ViewOrderMenu gates delete actions by viewRole and createBrowserViewCrud blocks viewer mutations from posting', async () => {
    const viewerView: SavedView = {
      id: 'v-viewer',
      name: '只读视图',
      mode: 'table',
      shareScope: 'shared',
      viewRole: 'viewer',
      sortField: 'title',
      sortDir: 'asc',
      filters: {},
      columns: ['title'],
    }
    const ownerView: SavedView = {
      id: 'v-owner',
      name: '我的视图',
      mode: 'table',
      shareScope: 'personal',
      viewRole: 'owner',
      sortField: 'title',
      sortDir: 'asc',
      filters: {},
      columns: ['title'],
    }

    const menuView = render(
      createElement(ViewOrderMenu, {
        views: [viewerView, ownerView],
        activeViewId: 'v-viewer',
        onSelect: () => undefined,
        onCopy: () => undefined,
        onDelete: () => undefined,
        onReorder: () => undefined,
        onAdd: () => undefined,
      }),
    )
    // Only the owner view should render a delete button; viewer view cannot be deleted
    const deleteButtons = Array.from(menuView.container.querySelectorAll('button.tasks-viewdd-act.is-danger[title="删除"]'))
    assert.equal(deleteButtons.length, 1)

    // CRUD keeps viewer rename/delete/patch local-only without POSTing /api/db/saved-views
    const savedViewsPosts: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/db/saved-views')) savedViewsPosts.push(url)
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    })

    let latest = [viewerView, ownerView]
    const viewsRef = { current: latest }
    const crud = createBrowserViewCrud({
      sheet: false,
      collectionPath: '/pages-role-guard',
      title: '页面',
      routeScope: null,
      catalogLocks: {},
      schemaDefaultKeys: ['title'],
      views: latest,
      viewsRef,
      setViews: (next) => { latest = typeof next === 'function' ? next(latest) : next },
      activeViewId: 'v-viewer',
      activeView: viewerView,
      activeViewIdRef: { current: 'v-viewer' },
      viewsWriteGenRef: { current: 0 },
      setViewsSaveError: () => {},
      setViewMenuOpen: () => {},
      pageRef: { current: null },
      mode: 'table',
      sortField: 'title',
      sortDir: 'asc',
      sorts: [],
      filterTree: emptyFilterGroup(),
      columnKeys: ['title'],
      columnWidths: {},
      groupBy: '',
      showTree: false,
      wrapCells: false,
      truncateCells: true,
      freezeTitle: false,
      query: '',
      listedViews: (_p, user) => user,
      paintListedViews: () => viewsRef.current,
      rankListedViews,
      selectView: () => {},
    })

    crud.renameView({ ...viewerView, name: '尝试改名' })
    crud.deleteView(viewerView)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(savedViewsPosts.length, 0)
    assert.equal(viewsRef.current.some((v) => v.id === 'v-viewer' && v.name === '只读视图'), true)
  })
})
