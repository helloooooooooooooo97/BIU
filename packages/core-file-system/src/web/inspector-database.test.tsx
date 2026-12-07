import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { Context, Service } from 'cordis'
import { CordisProvider } from '@biu/web-slots'
import type { CollectionInfo } from '@biu/type-file-system'
import { setViaDataCrumbs } from './data-chrome.ts'
import { databaseRecordPath } from './database-path.ts'
import { DatabaseInspectorTab, bindInspectorSnapshot } from './inspector-database.tsx'
import { setInspectorDbPath } from './inspector-db-route.ts'
import { listShareOwnerExtras, registerShareOwnerExtra } from './share-owner-corner.tsx'
import { upsertSavedView } from './view-storage.ts'

afterEach(() => {
  cleanup()
  setViaDataCrumbs(false)
  bindInspectorSnapshot(undefined)
})

test('DatabaseInspectorTab stays stable when snapshot resets collections to undefined on workspace switch', () => {
  const listeners = new Set<() => void>()
  let state: { collections?: CollectionInfo[] } = {
    collections: [{ id: 'pages', path: '/pages', label: '页面' } as CollectionInfo],
  }
  bindInspectorSnapshot({
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get: () => state,
  })

  const { container } = render(
    <DatabaseInspectorTab active paneId="database:/pages" seedCollection="/pages" />,
  )
  assert.ok(container.firstElementChild)

  // Simulate workspace switch resetting snapshot.collections to undefined
  act(() => {
    state = {}
    for (const fn of listeners) fn()
  })
  assert.ok(container.firstElementChild)
})

test('DatabaseInspectorTab reads snapshot service from CordisProvider without module bridge', async () => {
  const listeners = new Set<() => void>()
  let state: { collections?: CollectionInfo[] } = {
    collections: [{ id: 'pages', path: '/pages', label: '页面' } as CollectionInfo],
  }
  class FakeSnapshot extends Service {
    constructor(ctx: Context) {
      super(ctx, 'snapshot')
    }
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
    get() {
      return state
    }
  }
  const ctx = new Context()
  const fiber = ctx.plugin((c) => {
    new FakeSnapshot(c)
  })
  await fiber

  const { container } = render(
    <CordisProvider ctx={ctx}>
      <DatabaseInspectorTab active paneId="database:/pages" seedCollection="/pages" />
    </CordisProvider>,
  )
  assert.ok(container.firstElementChild)
  act(() => {
    state = { collections: [{ id: 'tasks', path: '/tasks', label: '任务' } as CollectionInfo] }
    for (const fn of listeners) fn()
  })
  assert.ok(container.firstElementChild)
  fiber.dispose()
})

test('registerShareOwnerExtra binds automatic cleanup to Cordis Fiber when ctx is provided', async () => {
  const ctx = new Context()
  const fiber = ctx.plugin((inner) => {
    registerShareOwnerExtra('test-extra-slot', () => null, inner)
  })
  await fiber
  assert.equal(listShareOwnerExtras().some(([id]) => id === 'test-extra-slot'), true)
  await fiber.dispose()
  assert.equal(listShareOwnerExtras().some(([id]) => id === 'test-extra-slot'), false)
})

test('DatabaseInspectorTab keeps explicit view breadcrumb even when stale viaData flag is set', () => {
  const snapshot = {
    collections: [
      { id: 'data', path: '/data', label: '数据' } as CollectionInfo,
      { id: 'pages', path: '/pages', label: '页面' } as CollectionInfo,
    ],
  }
  bindInspectorSnapshot({
    subscribe: () => () => undefined,
    get: () => snapshot,
  })
  upsertSavedView('/pages', {
    id: 'attack-view-1',
    name: '攻击数据',
    mode: 'table',
    sortField: 'title',
    sortDir: 'asc',
    filters: {},
    columns: ['title'],
  })
  setViaDataCrumbs(true, 'all')

  // Record opened from an explicit collection view URL must show "攻击数据", NOT "全部数据"
  setInspectorDbPath('pane-attack', databaseRecordPath('/pages', 'meta_attack_1', 'attack-view-1'))
  const explicitView = render(<DatabaseInspectorTab active paneId="pane-attack" seedCollection="/pages" />)
  assert.match(explicitView.container.textContent ?? '', /攻击数据/)
  assert.doesNotMatch(explicitView.container.textContent ?? '', /全部数据/)
  explicitView.unmount()

  // Record opened from "全部数据" (no viewId segment in URL) still keeps "全部数据" breadcrumb
  setInspectorDbPath('pane-data', databaseRecordPath('/pages', 'meta_attack_1'))
  const fromDataView = render(<DatabaseInspectorTab active paneId="pane-data" seedCollection="/pages" />)
  assert.match(fromDataView.container.textContent ?? '', /全部数据/)
  fromDataView.unmount()

  // Detached record opened outside any view (viaData = false, no viewId) must NOT inherit "攻击数据" breadcrumb
  setViaDataCrumbs(false)
  setInspectorDbPath('pane-detached', databaseRecordPath('/pages', 'v2-11'))
  const detachedView = render(<DatabaseInspectorTab active paneId="pane-detached" seedCollection="/pages" />)
  assert.doesNotMatch(detachedView.container.textContent ?? '', /攻击数据/)
  assert.doesNotMatch(detachedView.container.textContent ?? '', /全部数据/)
  assert.equal(detachedView.container.querySelector('button[aria-label="展开父级"]'), null)
  detachedView.unmount()
})
