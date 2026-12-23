import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { Context, Service } from 'cordis'
import { CordisProvider } from '@biu/web-slots'
import type { CollectionInfo } from '@biu/type-file-system'
import { setViaDataCrumbs } from './data-chrome.ts'
import { databaseRecordPath } from './database-path.ts'
import { DatabaseInspectorTab, bindInspectorSnapshot } from './inspector-database.tsx'
import { setInspectorDbPath } from './inspector-db-route.ts'
import { listShareOwnerExtras, registerShareOwnerExtra } from './share-owner-corner.tsx'
import { rememberRecords, upsertSavedView } from './view-storage.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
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

test('DatabaseInspectorTab shows MCP record title when title equals id', async () => {
  const snapshot = {
    collections: [
      { id: 'mcp', path: '/mcp', label: 'MCP', view: { title: 'MCP', icon: 'link' } } as CollectionInfo,
    ],
  }
  bindInspectorSnapshot({
    subscribe: () => () => undefined,
    get: () => snapshot,
  })
  upsertSavedView('/mcp', {
    id: 'all',
    name: '全部MCP',
    mode: 'table',
    sortField: 'title',
    sortDir: 'asc',
    filters: {},
    columns: ['title'],
  })

  // Case 1: fetched via hydratedTabRecords with title === id
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes(encodeURIComponent('/mcp/safety-agent-os'))) {
      return new Response(
        JSON.stringify({ value: { id: 'safety-agent-os', title: 'safety-agent-os' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({}), { status: 404, headers: { 'content-type': 'application/json' } })
  })

  setInspectorDbPath('pane-mcp-fetch', databaseRecordPath('/mcp', 'safety-agent-os', 'all'))
  const fetched = render(<DatabaseInspectorTab active paneId="pane-mcp-fetch" seedCollection="/mcp" />)
  await waitFor(() => {
    assert.match(fetched.container.textContent ?? '', /全部MCP/)
    assert.match(fetched.container.textContent ?? '', /safety-agent-os/)
  })
  fetched.unmount()

  // Case 2: already cached via rememberRecords with label === id
  rememberRecords('/mcp', [{ id: 'github-mcp', label: 'github-mcp' }], 'all')
  setInspectorDbPath('pane-mcp-cached', databaseRecordPath('/mcp', 'github-mcp', 'all'))
  const cached = render(<DatabaseInspectorTab active paneId="pane-mcp-cached" seedCollection="/mcp" />)
  assert.match(cached.container.textContent ?? '', /github-mcp/)
  cached.unmount()
})

test('DatabaseInspectorTab falls back to name or id for non-pages records with empty title', async () => {
  const snapshot = {
    collections: [
      { id: 'skills', path: '/skills', label: '技能', view: { title: '技能' } } as CollectionInfo,
      { id: 'tasks', path: '/tasks', label: '任务', view: { title: '任务' } } as CollectionInfo,
    ],
  }
  bindInspectorSnapshot({
    subscribe: () => () => undefined,
    get: () => snapshot,
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes(encodeURIComponent('/skills/code-review'))) {
      return new Response(
        JSON.stringify({ value: { id: 'code-review', title: '', name: 'Code Review' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes(encodeURIComponent('/tasks/task-no-title'))) {
      return new Response(
        JSON.stringify({ value: { id: 'task-no-title', title: '', name: '   ' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({}), { status: 404, headers: { 'content-type': 'application/json' } })
  })

  setInspectorDbPath('pane-skill-name', databaseRecordPath('/skills', 'code-review'))
  const skillView = render(<DatabaseInspectorTab active paneId="pane-skill-name" seedCollection="/skills" />)
  await waitFor(() => {
    assert.match(skillView.container.textContent ?? '', /Code Review/)
  })
  skillView.unmount()

  setInspectorDbPath('pane-task-id-fallback', databaseRecordPath('/tasks', 'task-no-title'))
  const taskView = render(<DatabaseInspectorTab active paneId="pane-task-id-fallback" seedCollection="/tasks" />)
  await waitFor(() => {
    assert.match(taskView.container.textContent ?? '', /task-no-title/)
  })
  taskView.unmount()
})
