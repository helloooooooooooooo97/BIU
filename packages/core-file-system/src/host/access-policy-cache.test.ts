import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { currentRequestWorkspaceId, runWithRequestWorkspace } from '@biu/host-plugin-loader/data-dir'
import { DatabaseAccessPolicy, type AccessPolicyHost, type WorkspaceFiles } from './access-policy.ts'

describe('DatabaseAccessPolicy multi-tenant bounded LRU caches', () => {
  it('avoids thrashing across 10 interleaved workspaces (99% hit rate over 1000 calls)', () => {
    let ownershipCalls = 0
    let ownerCalls = 0

    const store: WorkspaceFiles = {
      activeWorkspaceId: () => 'ws-0',
      membership: () => ({ active: 'ws-0', home: 'ws-0', mine: new Set(), any: new Set() }),
      attach: () => {},
      collectionOwnership: (ws) => {
        ownershipCalls += 1
        return new Map([['rec-1', ws === 'ws-0' ? 'workspace' : 'personal']])
      },
      collectionRecordOwners: (ws) => {
        ownerCalls += 1
        return new Map([['rec-1', `owner-${ws}`]])
      },
    }

    const host = {
      tags: {} as AccessPolicyHost['tags'],
      shares: {
        listRecords: () => [],
      } as unknown as AccessPolicyHost['shares'],
      collabStore: () => store,
      authorization: () => undefined,
      deviceWorkspace: () => false,
    } as unknown as AccessPolicyHost

    const policy = new DatabaseAccessPolicy(host)

    for (let round = 0; round < 100; round += 1) {
      for (let i = 0; i < 10; i += 1) {
        const ws = `ws-${i}`
        runWithRequestWorkspace(ws, () => {
          assert.equal(policy.ownershipOf('/pages', 'rec-1'), i === 0 ? 'workspace' : 'personal')
          assert.equal(policy.recordOwner('/pages', 'rec-1'), `owner-${ws}`)
        })
      }
    }

    // 1000 calls across 10 workspaces -> only 10 backend fetches (99% cache hit rate)
    assert.equal(ownershipCalls, 10)
    assert.equal(ownerCalls, 10)
  })

  it('isolates recordShareIds by workspaceId', () => {
    const sharesByWs: Record<string, Array<{ recordId: string }>> = {
      'ws-a': [{ recordId: 'shared-in-a' }],
      'ws-b': [{ recordId: 'shared-in-b' }],
    }
    const store: WorkspaceFiles = {
      activeWorkspaceId: () => 'ws-a',
      membership: () => ({ active: 'ws-a', home: 'ws-a', mine: new Set(), any: new Set() }),
      attach: () => {},
    }
    const host = {
      tags: {} as AccessPolicyHost['tags'],
      shares: {
        listRecords: () => sharesByWs[currentRequestWorkspaceId()] ?? [],
      } as unknown as AccessPolicyHost['shares'],
      collabStore: () => store,
      authorization: () => undefined,
      deviceWorkspace: () => false,
    } as unknown as AccessPolicyHost

    const policy = new DatabaseAccessPolicy(host)

    runWithRequestWorkspace('ws-a', () => {
      const ids = policy.recordShareIds('/pages')
      assert.equal(ids.has('shared-in-a'), true)
      assert.equal(ids.has('shared-in-b'), false)
    })

    runWithRequestWorkspace('ws-b', () => {
      const ids = policy.recordShareIds('/pages')
      assert.equal(ids.has('shared-in-b'), true)
      assert.equal(ids.has('shared-in-a'), false)
    })
  })

  it('markPublicView immediately invalidates recordShareIds cache', () => {
    const records: Array<{ kind: string; collection: string; recordId: string }> = []
    const store: WorkspaceFiles = {
      activeWorkspaceId: () => 'ws-a',
      membership: () => ({ active: 'ws-a', home: 'ws-a', mine: new Set(), any: new Set() }),
      attach: () => {},
    }
    const host = {
      tags: {} as AccessPolicyHost['tags'],
      shares: {
        list: () => records,
        listRecords: () => records,
        upsert: (entry: { kind: string; collection: string; recordId: string }) => {
          records.push(entry)
        },
      } as unknown as AccessPolicyHost['shares'],
      collabStore: () => store,
      authorization: () => undefined,
      deviceWorkspace: () => false,
    } as unknown as AccessPolicyHost

    const policy = new DatabaseAccessPolicy(host)
    runWithRequestWorkspace('ws-a', () => {
      assert.equal(policy.hasPublicShare('/pages', 'p1'), false)
      policy.markPublicView('/pages', 'p1')
      assert.equal(policy.hasPublicShare('/pages', 'p1'), true)
    })
  })

  it('clearCaches(workspaceId, collection) only evicts the target workspace/collection', () => {
    let ownershipCalls = 0
    const store: WorkspaceFiles = {
      activeWorkspaceId: () => 'ws-a',
      membership: () => ({ active: 'ws-a', home: 'ws-a', mine: new Set(), any: new Set() }),
      attach: () => {},
      collectionOwnership: (ws, col) => {
        ownershipCalls += 1
        return new Map([['rec-1', ws === 'ws-a' && col === '/pages' ? 'workspace' : 'personal']])
      },
    }
    const host = {
      tags: {} as AccessPolicyHost['tags'],
      shares: { listRecords: () => [] } as unknown as AccessPolicyHost['shares'],
      collabStore: () => store,
      authorization: () => undefined,
      deviceWorkspace: () => false,
    } as unknown as AccessPolicyHost

    const policy = new DatabaseAccessPolicy(host)
    runWithRequestWorkspace('ws-a', () => {
      policy.ownershipOf('/pages', 'rec-1')
      policy.ownershipOf('/tasks', 'rec-1')
    })
    runWithRequestWorkspace('ws-b', () => {
      policy.ownershipOf('/pages', 'rec-1')
    })
    assert.equal(ownershipCalls, 3)

    // Evict only ws-a /pages
    policy.clearCaches('ws-a', '/pages')
    runWithRequestWorkspace('ws-a', () => {
      policy.ownershipOf('/tasks', 'rec-1') // still cached
      policy.ownershipOf('/pages', 'rec-1') // recomputed
    })
    runWithRequestWorkspace('ws-b', () => {
      policy.ownershipOf('/pages', 'rec-1') // still cached
    })
    assert.equal(ownershipCalls, 4)
  })

  it('DatabaseContentRevisions.writeContent uses shallow list({ids}) and passes knownBody to refreshContentRefs', async () => {
    const { DatabaseContentRevisions } = await import('./db-content-revisions.ts')
    const { TagStore } = await import('./tags-store.ts')
    const { PageRevisionStore } = await import('./page-revisions-store.ts')
    const tags = new TagStore().open(':memory:')
    const revisions = new PageRevisionStore()
    let getCalls = 0
    let listCalls = 0
    let refreshedKnownBody: string | undefined
    const pageRow = { id: 'p1', title: 'Doc', notes: '', createdAt: 1, updatedAt: 1 }
    const pageSpec = {
      id: 'pages',
      path: '/pages',
      schema: {
        contentField: 'notes',
        contentBackend: 'editorContent' as const,
        fields: {
          id: { type: 'string' as const },
          title: { type: 'string' as const, writable: true },
          notes: { type: 'file' as const, writable: true },
        },
      },
      records: { update: true },
      list: async (q?: { ids?: string[] }) => {
        listCalls += 1
        return q?.ids?.includes('p1') ? [pageRow] : []
      },
      get: async () => {
        getCalls += 1
        return pageRow
      },
      update: async (_id: string, patch: Record<string, unknown>) => ({ ...pageRow, ...patch }),
    }
    const svc = new DatabaseContentRevisions({
      tags,
      revisions,
      collection: (p) => (p === '/pages' ? pageSpec : undefined),
      rewriteOverviewRecordPath: () => '',
      assertLiveRecord: () => {},
      collectionCanUpdate: () => true,
      decorateRecord: (_s, r) => r,
      withBanner: (_s, r) => r,
      stampActor: async () => {},
      persistRecordTag: (_s, _id, tag) => tag,
      indexTagRecord: () => {},
      refreshContentRefs: (_s, _r, _rb, knownBody) => {
        refreshedKnownBody = knownBody
      },
      notifyContent: () => {},
      bump: () => {},
      actorHost: () => ({ tags, collection: () => pageSpec }) as never,
      logMemberActivity: () => {},
    })

    const saved = await svc.writeContent('/pages/p1', '# Updated body', undefined, { skipRevision: true })
    assert.equal(saved.value, '# Updated body')
    assert.equal(listCalls, 1)
    assert.equal(getCalls, 0)
    assert.equal(refreshedKnownBody, '# Updated body')

    const read = await svc.content('/pages/p1')
    assert.equal(read.value, '# Updated body')
    assert.equal(getCalls, 0)
  })
})
