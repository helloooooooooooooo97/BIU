import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema, type DbRecord } from '@biu/type-file-system'
import {
  applyEditorDocPatch,
  makeEditorContentPayload,
  type EditorContentConflictState,
  type EditorDoc,
  type EditorDocPatch,
} from '@biu/type-file-system/editor-doc'
import { createBrowserMutations, type BrowserMutationsOptions } from './use-browser-mutations.ts'
import { clearRecordPrefetchCache } from './record-prefetch.ts'
import { KeyedSerialQueue, PendingFieldPatchTracker } from './record-write-queue.ts'
import { TableEditHistory } from './table-edit-history.ts'

const PAGE_SCHEMA: CollectionSchema = {
  labelField: 'title',
  contentField: 'notes',
  fields: {
    ...REQUIRED_RECORD_FIELDS,
    title: { type: 'string', writable: true },
    notes: { type: 'file', writable: true },
  },
}

function makeDoc(paragraphs: Array<{ id: string; text: string }>): EditorDoc {
  return {
    type: 'doc',
    content: paragraphs.map((p) => ({
      type: 'paragraph',
      attrs: { blockId: p.id },
      content: p.text ? [{ type: 'text', text: p.text }] : [],
    })),
  }
}

function createHarness(initial?: {
  version?: number
  baseDoc?: EditorDoc
  path?: string
}) {
  const path = initial?.path ?? '/pages/p1'
  const row: DbRecord = { id: 'p1', title: 'Test Page', notes: '' }
  const contentVersions = { current: new Map<string, number>() }
  const contentBaseDocs = { current: new Map<string, EditorDoc>() }
  if (initial?.version !== undefined) contentVersions.current.set(path, initial.version)
  if (initial?.baseDoc) contentBaseDocs.current.set(path, initial.baseDoc)

  let detailDoc: EditorDoc | null = initial?.baseDoc ?? null
  let detailConflict: EditorContentConflictState | null = null
  const detailConflictRef: { current: EditorContentConflictState | null } = { current: detailConflict }

  const opts: BrowserMutationsOptions = {
    collectionPath: '/pages',
    dataPath: '/pages',
    dataPathRef: { current: '/pages' },
    title: 'Pages',
    embed: false,
    isDataOverview: false,
    canCreate: true,
    schema: PAGE_SCHEMA,
    schemaRef: { current: PAGE_SCHEMA },
    bodyKey: 'notes',
    items: [row],
    itemsRef: { current: [row] },
    setItems: () => {},
    totalRef: { current: 1 },
    setTotal: () => {},
    detailId: 'p1',
    detailIdRef: { current: 'p1' },
    detailRowRef: { current: row },
    setDetailRow: () => {},
    setDetailBody: () => {},
    setDetailDoc: (next) => {
      detailDoc = typeof next === 'function' ? next(detailDoc) : next
    },
    setDetailConflict: (next) => {
      detailConflict = typeof next === 'function' ? next(detailConflict) : next
      detailConflictRef.current = detailConflict
    },
    detailConflictRef,
    setDetailBodyStatus: () => {},
    setDetailBodyError: () => {},
    activeViewId: null,
    activeViewIdRef: { current: null },
    groupBy: '',
    groupByRef: { current: '' },
    grouped: [],
    setGroupBuckets: () => {},
    setGroupPages: () => {},
    setCollapsedGroups: () => {},
    setCollapsed: () => {},
    setTreeKidsByParent: () => {},
    catalogLocks: {},
    filterTree: { kind: 'group', id: 'root', combinator: 'and', children: [] },
    queryFiltersRef: { current: {} },
    tagCatalog: [],
    tagCatalogRef: { current: [] },
    createScope: 'personal',
    overviewCreateTables: [],
    pickedIds: [],
    setPickedIds: () => {},
    actingRef: { current: false },
    setActing: () => {},
    creatingGroupsRef: { current: new Set<string>() },
    setCreatingGroup: () => {},
    confirmedCreates: { current: new Set<string>() },
    quietUntil: { current: 0 },
    contentGen: { current: 0 },
    contentVersions,
    contentBaseDocs,
    contentWriteQueueRef: { current: new KeyedSerialQueue() },
    fieldWriteQueueRef: { current: new KeyedSerialQueue() },
    pendingFieldTrackerRef: { current: new PendingFieldPatchTracker() },
    tableEditHistory: new TableEditHistory(),
    setDlg: () => {},
    setError: () => {},
    sourceRecordPath: (_r, id) => `/pages/${id || 'p1'}`,
    sourceDeleteTarget: () => ({ path: '/pages', id: 'p1' }),
    applyPendingDetailPatches: (r) => r,
    mapListedRecords: () => {},
    dropListedRecords: () => {},
    announceListChange: () => {},
    reload: async () => true,
    loadTreeKids: () => {},
    landCreatedTitleCell: () => {},
  }

  return {
    row,
    path,
    contentVersions,
    contentBaseDocs,
    getDetailDoc: () => detailDoc,
    getDetailConflict: () => detailConflict,
    mutations: createBrowserMutations(opts),
  }
}

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  clearRecordPrefetchCache()
})

test('queued sequential saves diff Save #2 against newly committed D2 instead of stale closure baseDoc D1', async () => {
  const D1 = makeDoc([{ id: 'p1111111', text: 'First' }])
  const D2 = makeDoc([
    { id: 'p1111111', text: 'First' },
    { id: 'p2222222', text: 'Second draft' },
  ])
  const D3 = makeDoc([
    { id: 'p1111111', text: 'First' },
    { id: 'p2222222', text: 'Second draft finished' },
  ])

  const h = createHarness({ version: 1, baseDoc: D1 })
  const sentBodies: Array<{ path: string; version?: number; patch?: EditorDocPatch; compact?: boolean }> = []
  let releaseSave1!: () => void
  const save1InFlight = new Promise<void>((resolve) => {
    releaseSave1 = resolve
  })
  let save1Started!: () => void
  const waitSave1Started = new Promise<void>((resolve) => {
    save1Started = resolve
  })

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      path: string
      version?: number
      patch?: EditorDocPatch
      compact?: boolean
    }
    sentBodies.push(body)
    if (sentBodies.length === 1) {
      save1Started()
      await save1InFlight
      return new Response(JSON.stringify({ version: 2, updatedAt: 1001 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ version: 3, updatedAt: 1002 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  // Save #1 enters flight (D1 -> D2)
  const pSave1 = h.mutations.writePatch(h.row, {
    notes: makeEditorContentPayload('', D2, { baseDoc: D1 }),
  })
  await waitSave1Started

  // Save #2 is queued BEFORE Save #1 resolves, carrying stale baseDoc = D1 from editor closure
  const pSave2 = h.mutations.writePatch(h.row, {
    notes: makeEditorContentPayload('', D3, { baseDoc: D1 }),
  })

  // Release Save #1 and wait for both queued writes to complete
  releaseSave1()
  await Promise.all([pSave1, pSave2])

  assert.equal(sentBodies.length, 2)

  // Save #1: v1, inserts p2222222
  assert.equal(sentBodies[0]?.version, 1)
  assert.equal(sentBodies[0]?.patch?.insert?.length, 1)
  assert.equal(sentBodies[0]?.patch?.insert?.[0]?.node.attrs?.blockId, 'p2222222')
  assert.equal(sentBodies[0]?.patch?.update, undefined)

  // Save #2: v2, MUST send `update` for p2222222 (diffed from D2 -> D3), NOT stale `insert`!
  assert.equal(sentBodies[1]?.version, 2)
  assert.equal(sentBodies[1]?.patch?.insert, undefined)
  assert.ok(sentBodies[1]?.patch?.update?.['p2222222'])
  assert.equal(sentBodies[1]?.patch?.update?.['p2222222']?.content?.[0]?.text, 'Second draft finished')

  // Verify applying both patches sequentially onto D1 produces exact D3
  const after1 = applyEditorDocPatch(D1, sentBodies[0]!.patch!)
  assert.equal(after1.ok, true)
  const after2 = applyEditorDocPatch(after1.doc!, sentBodies[1]!.patch!)
  assert.equal(after2.ok, true)
  assert.deepEqual(after2.doc, D3)
  assert.equal(h.contentVersions.current.get(h.path), 3)
  assert.deepEqual(h.contentBaseDocs.current.get(h.path), D3)
})

test('409 conflict syncs contentBaseDocs to serverDoc (or deletes when missing)', async () => {
  const D1 = makeDoc([{ id: 'p1111111', text: 'v1' }])
  const D2Local = makeDoc([{ id: 'p1111111', text: 'local edit' }])
  const D2Server = makeDoc([{ id: 'p1111111', text: 'server edit' }])
  const h = createHarness({ version: 1, baseDoc: D1 })

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        error: 'conflict',
        expectedVersion: 1,
        actualVersion: 2,
        serverValue: 'server edit',
        serverDoc: D2Server,
        conflicts: [],
      }),
      { status: 409, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch

  await h.mutations.writePatch(h.row, {
    notes: makeEditorContentPayload('', D2Local, { baseDoc: D1 }),
  })

  assert.equal(h.contentVersions.current.get(h.path), 2)
  assert.deepEqual(h.contentBaseDocs.current.get(h.path), D2Server)
  assert.equal(h.getDetailConflict()?.actualVersion, 2)

  // Taking remote keeps contentBaseDocs aligned with remoteDoc
  await h.mutations.resolveContentConflict('take-remote')
  assert.deepEqual(h.contentBaseDocs.current.get(h.path), D2Server)
  assert.deepEqual(h.getDetailDoc(), D2Server)
})

test('auto-merged Save #1 with queued Save #2 preserves remote blocks and requests full doc echo', async () => {
  const D1 = makeDoc([{ id: 'p1111111', text: 'Intro' }])
  const D2 = makeDoc([
    { id: 'p1111111', text: 'Intro' },
    { id: 'p2222222', text: 'User line 1' },
  ])
  const D3 = makeDoc([
    { id: 'p1111111', text: 'Intro' },
    { id: 'p2222222', text: 'User line 1 edited' },
  ])
  const D2Merged = makeDoc([
    { id: 'p1111111', text: 'Intro' },
    { id: 'p2222222', text: 'User line 1' },
    { id: 'a9999999', text: 'Agent block' },
  ])
  const D3Final = makeDoc([
    { id: 'p1111111', text: 'Intro' },
    { id: 'p2222222', text: 'User line 1 edited' },
    { id: 'a9999999', text: 'Agent block' },
  ])

  const h = createHarness({ version: 1, baseDoc: D1 })
  const sentBodies: Array<{ version?: number; patch?: EditorDocPatch; compact?: boolean }> = []
  let releaseSave1!: () => void
  const save1Gate = new Promise<void>((resolve) => {
    releaseSave1 = resolve
  })
  let save1Started!: () => void
  const waitSave1Started = new Promise<void>((resolve) => {
    save1Started = resolve
  })

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      version?: number
      patch?: EditorDocPatch
      compact?: boolean
    }
    sentBodies.push(body)
    if (sentBodies.length === 1) {
      save1Started()
      await save1Gate
      return new Response(JSON.stringify({ version: 3, doc: D2Merged, merged: true, updatedAt: 2001 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ version: 4, doc: D3Final, updatedAt: 2002 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const p1 = h.mutations.writePatch(h.row, {
    notes: makeEditorContentPayload('', D2, { baseDoc: D1 }),
  })
  await waitSave1Started
  const p2 = h.mutations.writePatch(h.row, {
    notes: makeEditorContentPayload('', D3, { baseDoc: D1 }),
  })
  releaseSave1()
  await Promise.all([p1, p2])

  assert.equal(sentBodies.length, 2)
  // Save #2 must NOT delete Agent's block a9999999, only update p2222222, and must set compact: false
  assert.equal(sentBodies[1]?.version, 3)
  assert.equal(sentBodies[1]?.compact, false)
  assert.equal(sentBodies[1]?.patch?.remove, undefined)
  assert.ok(sentBodies[1]?.patch?.update?.['p2222222'])
  assert.deepEqual(h.getDetailDoc(), D3Final)
  assert.deepEqual(h.contentBaseDocs.current.get(h.path), D3Final)
})
