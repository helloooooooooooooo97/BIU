import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { removeRecords } from './remove-record.ts'
import type { DatabaseMutationHost } from './types.ts'

function createMockDeleteHost(specs: Record<string, CollectionSpec>) {
  const deletedMarks: Array<{ collection: string; id: string; at: number }> = []
  const removedTags: Array<{ collection: string; id: string }> = []
  const disposedAgents: string[][] = []
  const bumps: Array<{ path?: string; delta?: unknown }> = []
  const activities: Array<{ action: string; collection: string; recordId?: string; detail?: string }> = []
  const trashed = new Map<string, Set<string>>()

  const trashSetFor = (collection: string) => {
    let set = trashed.get(collection)
    if (!set) {
      set = new Set()
      trashed.set(collection, set)
    }
    return set
  }

  const host = {
    ctx: { get: () => undefined },
    tags: {
      deletedIdsAsync: async (collection: string) => new Set(trashSetFor(collection)),
      ensureListCachedAsync: async () => undefined,
      withPrefetchedOverlaysAsync: async (_refs: unknown, _opts: unknown, fn: () => Promise<void>) => fn(),
      markDeletedAsync: async (collection: string, id: string, at: number) => {
        trashSetFor(collection).add(id)
        deletedMarks.push({ collection, id, at })
      },
      removeRecordAsync: async (collection: string, id: string) => {
        trashSetFor(collection).delete(id)
        removedTags.push({ collection, id })
      },
      ensureDriver: () => ({ dialect: 'sqlite' }),
    },
    shares: {
      hasSqlDriver: () => false,
      listRecordsAsync: async () => [],
      revokeRecordAsync: async () => undefined,
    },
    revisions: {
      deleteForRecordAsync: async () => undefined,
    },
    query: {
      matchCollectionRows: async (spec: CollectionSpec, query: { ids?: string[]; trash?: boolean }) => {
        const all = await spec.list({})
        const tSet = trashSetFor(spec.path)
        return all.filter((row) => {
          const id = String(row.id)
          const isTrashed = tSet.has(id)
          if (query.trash ? !isTrashed : isTrashed) return false
          if (query.ids?.length && !query.ids.includes(id)) return false
          return true
        })
      },
      loadCollectionRows: async (spec: CollectionSpec, query: { trash?: boolean }) => {
        const all = await spec.list({})
        const tSet = trashSetFor(spec.path)
        return all.filter((row) => (query.trash ? tSet.has(String(row.id)) : !tSet.has(String(row.id))))
      },
    },
    collection: (pathOrId: string) => specs[pathOrId],
    collabStore: () => undefined,
    authorization: () => undefined,
    visibleRecordsAsync: async (_collection: string, rows: DbRecord[]) => rows,
    decorateRecordAsync: async (_spec: CollectionSpec, row: DbRecord) => row,
    withBanner: (_spec: CollectionSpec, row: DbRecord) => row,
    disposeSessionAgents: (ids: string[]) => {
      disposedAgents.push([...ids])
    },
    deltaBroadcastVisibilityAsync: async () => 'workspace' as const,
    bump: (path?: string, delta?: unknown) => {
      bumps.push({ path, delta })
    },
    logMemberActivity: (entry: { action: string; collection: string; recordId?: string; detail?: string }) => {
      activities.push(entry)
    },
    getViewCatalog: () => undefined,
    getRecycleAssets: () => undefined,
  } as unknown as DatabaseMutationHost

  return {
    host,
    deletedMarks,
    removedTags,
    disposedAgents,
    bumps,
    activities,
    trashed,
  }
}

function makeCollectionSpec(path: string, initialRows: DbRecord[], opts?: { parentField?: string }) {
  const store = new Map<string, DbRecord>(initialRows.map((r) => [String(r.id), { ...r }]))
  const removedCalls: string[][] = []
  const spec: CollectionSpec = {
    id: path.slice(1),
    path,
    label: path.slice(1),
    records: { delete: true, update: true, create: true },
    schema: {
      ...(opts?.parentField ? { parentField: opts.parentField } : {}),
      fields: {
        title: { type: 'string', label: 'Title', writable: true },
        ...(opts?.parentField ? { [opts.parentField]: { type: 'string', label: 'Parent', writable: true } } : {}),
      },
    },
    list: async () => [...store.values()],
    get: async (id: string) => store.get(id) ?? null,
    update: async (id: string, patch: Record<string, unknown>) => {
      const cur = store.get(id)
      if (!cur) throw new Error(`unknown record: ${id}`)
      const next = { ...cur, ...patch }
      store.set(id, next)
      return next
    },
    remove: async (query) => {
      const ids = (query.ids ?? []).map(String)
      removedCalls.push(ids)
      for (const id of ids) store.delete(id)
      return ids
    },
  }
  return { spec, store, removedCalls }
}

describe('removeRecords single-record path support (AC-13)', () => {
  test('soft-deletes /agents/<id> into trash and disposes session agent', async () => {
    const agents = makeCollectionSpec('/agents', [
      { id: 'agent-1', title: 'Worker 1' },
      { id: 'agent-2', title: 'Worker 2' },
    ])
    const mock = createMockDeleteHost({ '/agents': agents.spec })

    const res = await removeRecords(mock.host, '/agents/agent-1')
    assert.deepEqual(res, {
      kind: 'deleted',
      path: '/agents',
      ids: ['agent-1'],
      trash: true,
    })
    assert.deepEqual(mock.disposedAgents, [['agent-1']])
    assert.equal(mock.deletedMarks.length, 1)
    assert.equal(mock.deletedMarks[0]?.collection, '/agents')
    assert.equal(mock.deletedMarks[0]?.id, 'agent-1')
    assert.equal(agents.removedCalls.length, 0)
    assert.equal(agents.store.has('agent-1'), true)
    assert.equal(mock.activities.some((a) => a.collection === '/agents' && a.recordId === 'agent-1'), true)
  })

  test('supports /agents/<id> with purge=true for hard delete', async () => {
    const agents = makeCollectionSpec('/agents', [
      { id: 'agent-1', title: 'Worker 1' },
      { id: 'agent-2', title: 'Worker 2' },
    ])
    const mock = createMockDeleteHost({ '/agents': agents.spec })

    const res = await removeRecords(mock.host, '/agents/agent-1', { purge: true })
    assert.deepEqual(res, {
      kind: 'deleted',
      path: '/agents',
      ids: ['agent-1'],
    })
    assert.deepEqual(mock.disposedAgents, [['agent-1']])
    assert.deepEqual(agents.removedCalls, [['agent-1']])
    assert.equal(agents.store.has('agent-1'), false)
    assert.equal(agents.store.has('agent-2'), true)
    assert.deepEqual(mock.removedTags, [{ collection: '/agents', id: 'agent-1' }])
  })

  test('supports /pages/<id> with cascade descendants and --purge', async () => {
    const pages = makeCollectionSpec(
      '/pages',
      [
        { id: 'p-root', title: 'Root' },
        { id: 'p-child', title: 'Child', parentId: 'p-root' },
        { id: 'p-other', title: 'Other' },
      ],
      { parentField: 'parentId' },
    )
    const mock = createMockDeleteHost({ '/pages': pages.spec })

    const soft = await removeRecords(mock.host, '/pages/p-root')
    assert.equal(soft.kind, 'deleted')
    assert.equal(soft.path, '/pages')
    assert.deepEqual(soft.ids.sort(), ['p-child', 'p-root'])
    assert.equal(soft.trash, true)

    const purged = await removeRecords(mock.host, '/pages/p-root', { purge: true })
    assert.equal(purged.kind, 'deleted')
    assert.equal(purged.path, '/pages')
    assert.deepEqual(purged.ids.sort(), ['p-child', 'p-root'])
    assert.equal(purged.trash, undefined)
    assert.equal(pages.store.has('p-root'), false)
    assert.equal(pages.store.has('p-child'), false)
    assert.equal(pages.store.has('p-other'), true)
  })

  test('normalizes legacy /sessions/<id> path to /agents', async () => {
    const agents = makeCollectionSpec('/agents', [{ id: 'agent-legacy', title: 'Legacy' }])
    const mock = createMockDeleteHost({ '/agents': agents.spec })

    const res = await removeRecords(mock.host, '/sessions/agent-legacy')
    assert.deepEqual(res, {
      kind: 'deleted',
      path: '/agents',
      ids: ['agent-legacy'],
      trash: true,
    })
  })

  test('allows matching ids: [recordId] on single-record path', async () => {
    const agents = makeCollectionSpec('/agents', [{ id: 'agent-1', title: 'Worker 1' }])
    const mock = createMockDeleteHost({ '/agents': agents.spec })

    const res = await removeRecords(mock.host, '/agents/agent-1', { ids: ['agent-1'] })
    assert.deepEqual(res, {
      kind: 'deleted',
      path: '/agents',
      ids: ['agent-1'],
      trash: true,
    })
  })

  test('rejects conflicting q, filter, or mismatched ids on single-record path with 400', async () => {
    const agents = makeCollectionSpec('/agents', [
      { id: 'agent-1', title: 'Worker 1' },
      { id: 'agent-2', title: 'Worker 2' },
    ])
    const mock = createMockDeleteHost({ '/agents': agents.spec })

    const expectConflict = async (query: Parameters<typeof removeRecords>[2]) => {
      await assert.rejects(
        () => removeRecords(mock.host, '/agents/agent-1', query),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.equal((err as Error & { status?: number }).status, 400)
          assert.match(err.message, /conflicting delete query/i)
          return true
        },
      )
    }

    await expectConflict({ q: 'Worker' })
    await expectConflict({ filter: { title: 'Worker 1' } })
    await expectConflict({ ids: ['agent-2'] })
    await expectConflict({ ids: ['agent-1', 'agent-2'] })
  })

  test('preserves collection-level delete behavior and rejects root or empty query', async () => {
    const agents = makeCollectionSpec('/agents', [
      { id: 'agent-1', title: 'Worker 1' },
      { id: 'agent-2', title: 'Worker 2' },
    ])
    const mock = createMockDeleteHost({ '/agents': agents.spec })

    await assert.rejects(() => removeRecords(mock.host, '/'), /cannot delete: \//)
    await assert.rejects(() => removeRecords(mock.host, '/agents', {}), /delete requires ids, q, or filter/)

    const res = await removeRecords(mock.host, '/agents', { ids: ['agent-1', 'agent-2'] })
    assert.equal(res.path, '/agents')
    assert.deepEqual(res.ids.sort(), ['agent-1', 'agent-2'])
    assert.equal(res.trash, true)
  })

  test('rejects soft-delete and purge of built-in read-only /agent-templates and /skills records with 403', async () => {
    const templates = makeCollectionSpec('/agent-templates', [
      { id: 'minimal', title: 'Minimal', builtin: true },
      { id: 'tpl_custom', title: 'Custom', builtin: false },
    ])
    const skills = makeCollectionSpec('/skills', [
      { id: 'biu-orchestrate', title: 'BIU Orchestrate', builtin: true },
    ])
    const mock = createMockDeleteHost({
      '/agent-templates': templates.spec,
      '/skills': skills.spec,
    })

    for (const target of ['/agent-templates/minimal', '/skills/biu-orchestrate']) {
      await assert.rejects(
        () => removeRecords(mock.host, target),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.equal((err as Error & { status?: number; code?: string }).status, 403)
          assert.equal((err as Error & { code?: string }).code, 'BUILTIN_READONLY')
          return true
        },
      )
    }
    assert.equal(mock.deletedMarks.length, 0)

    const deletedCustom = await removeRecords(mock.host, '/agent-templates/tpl_custom')
    assert.deepEqual(deletedCustom, {
      kind: 'deleted',
      path: '/agent-templates',
      ids: ['tpl_custom'],
      trash: true,
    })
  })
})
