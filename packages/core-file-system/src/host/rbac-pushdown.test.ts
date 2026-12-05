import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { DatabaseAccessPolicy, type AccessPolicyHost, type WorkspaceFiles } from './access-policy.ts'

describe('RBAC 100% SQL pushdown pre-filtering', () => {
  it('computes authorized IDs for SQL pushdown across 5000 records and excludes deleted/denied records', () => {
    const ownership = new Map<string, 'personal' | 'workspace' | 'shared'>()
    for (let i = 0; i < 5000; i += 1) {
      ownership.set(`rec-${i}`, i % 2 === 0 ? 'workspace' : 'personal')
    }

    const store: WorkspaceFiles = {
      activeWorkspaceId: () => 'ws-1',
      membership: () => ({ active: 'ws-1', home: 'ws-1', mine: new Set(), any: new Set() }),
      attach: () => {},
      collectionOwnership: () => ownership,
    }

    let preloaded = 0
    let released = 0
    const authorization = {
      currentActor: () => ({ type: 'account' as const, accountId: 'acc-1', workspaceId: 'ws-1' }),
      preloadCollection: () => {
        preloaded += 1
      },
      releaseCollection: () => {
        released += 1
      },
      authorize: (_actor: unknown, _action: unknown, res: { recordId: string }) => {
        const idx = Number(res.recordId.split('-')[1])
        return { allowed: idx % 2 === 0, effectiveRole: idx % 2 === 0 ? 'viewer' : null, source: 'workspace-default' }
      },
    }

    const host = {
      tags: {
        isDeleted: (_col: string, id: string) => id === 'rec-0' || id === 'rec-2',
      } as unknown as AccessPolicyHost['tags'],
      shares: {} as AccessPolicyHost['shares'],
      collabStore: () => store,
      authorization: () => authorization as unknown as ReturnType<AccessPolicyHost['authorization']>,
      deviceWorkspace: () => false,
    } as unknown as AccessPolicyHost

    const policy = new DatabaseAccessPolicy(host)

    const t0 = performance.now()
    const allowedIds = policy.resolvePushdownAllowedIds('/pages')
    const elapsedMs = performance.now() - t0

    assert.ok(Array.isArray(allowedIds))
    assert.equal(allowedIds.length, 2498)
    assert.equal(allowedIds.includes('rec-0'), false)
    assert.equal(allowedIds.includes('rec-1'), false)
    assert.equal(allowedIds.includes('rec-4'), true)
    assert.equal(preloaded, 1)
    assert.equal(released, 1)
    assert.ok(elapsedMs < 500, `expected fast ID pre-filter, took ${elapsedMs.toFixed(2)}ms`)
  })

  it('never circuit-breaks pushdown even when member_view grants are active', () => {
    const store: WorkspaceFiles = {
      activeWorkspaceId: () => 'ws-1',
      membership: () => ({ active: 'ws-1', home: 'ws-1', mine: new Set(), any: new Set() }),
      attach: () => {},
      collectionOwnership: () =>
        new Map([
          ['rec-1', 'shared'],
          ['rec-2', 'personal'],
        ]),
    }

    const authorization = {
      currentActor: () => ({ type: 'account' as const, accountId: 'acc-1', workspaceId: 'ws-1' }),
      preloadCollection: () => {},
      releaseCollection: () => {},
      authorize: (_actor: unknown, _action: unknown, res: { recordId: string }) =>
        res.recordId === 'rec-1'
          ? { allowed: true, effectiveRole: 'editor', source: 'member-view-grant' }
          : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' },
    }

    const host = {
      tags: { isDeleted: () => false } as unknown as AccessPolicyHost['tags'],
      shares: {} as AccessPolicyHost['shares'],
      collabStore: () => store,
      authorization: () => authorization as unknown as ReturnType<AccessPolicyHost['authorization']>,
      deviceWorkspace: () => false,
    } as unknown as AccessPolicyHost

    const policy = new DatabaseAccessPolicy(host)
    assert.deepEqual(policy.resolvePushdownAllowedIds('/pages'), ['rec-1'])
  })

  it('reuses ownershipCache and caches pushdown snapshots across repeated paginated & scoped queries', () => {
    let ownershipScans = 0
    let preloadCalls = 0
    let deleted = new Set<string>()
    let deletedRev = 0

    const ownership = new Map<string, 'personal' | 'workspace' | 'shared'>([
      ['p1', 'workspace'],
      ['p2', 'personal'],
      ['p3', 'shared'],
    ])
    const owners = new Map<string, string>([
      ['p1', 'acc-1'],
      ['p2', 'acc-1'],
      ['p3', 'acc-2'],
    ])

    const store: WorkspaceFiles = {
      activeWorkspaceId: () => 'ws-1',
      membership: () => ({ active: 'ws-1', home: 'ws-1', mine: new Set(), any: new Set() }),
      attach: () => {},
      collectionOwnership: () => {
        ownershipScans += 1
        return ownership
      },
      collectionRecordOwners: () => owners,
    }

    const authorization = {
      currentActor: () => ({ type: 'account' as const, accountId: 'acc-1', workspaceId: 'ws-1' }),
      membershipKind: () => 'member' as const,
      preloadCollection: () => {
        preloadCalls += 1
      },
      releaseCollection: () => {},
      authorize: () => ({ allowed: true, effectiveRole: 'editor', source: 'workspace-default' }),
    }

    const host = {
      tags: {
        deletedIds: () => deleted,
        deletedRevision: () => deletedRev,
        isDeleted: (_col: string, id: string) => deleted.has(id),
      } as unknown as AccessPolicyHost['tags'],
      shares: {} as AccessPolicyHost['shares'],
      collabStore: () => store,
      authorization: () => authorization as unknown as ReturnType<AccessPolicyHost['authorization']>,
      deviceWorkspace: () => false,
    } as unknown as AccessPolicyHost

    const policy = new DatabaseAccessPolicy(host)

    const all1 = policy.resolvePushdownAllowedIds('/pages')
    const all2 = policy.resolvePushdownAllowedIds('/pages')
    const wsIds = policy.resolvePushdownAllowedIds('/pages', 'workspace')
    const privIds = policy.resolvePushdownAllowedIds('/pages', 'personal')
    const sharedIds = policy.resolvePushdownAllowedIds('/pages', 'shared')

    assert.deepEqual(all1, ['p1', 'p2', 'p3'])
    assert.equal(all1, all2, 'repeated calls must return exact cached array reference for temp table reuse')
    assert.deepEqual(wsIds, ['p1'])
    assert.deepEqual(privIds, ['p2'])
    assert.deepEqual(sharedIds, ['p3'])
    assert.equal(ownershipScans, 1, 'collectionOwnership must be scanned at most once')
    assert.equal(preloadCalls, 1, 'preloadCollection must run at most once')

    // Soft-delete updates trash filtering immediately via deletedRevision without rescanning RBAC
    deleted = new Set(['p2'])
    deletedRev += 1
    assert.deepEqual(policy.resolvePushdownAllowedIds('/pages'), ['p1', 'p3'])
    assert.deepEqual(policy.resolvePushdownAllowedIds('/pages', '', true), ['p2'])
    assert.equal(ownershipScans, 1)
    assert.equal(preloadCalls, 1)

    // clearCaches('ws-1', '/pages') invalidates and rescans cleanly
    policy.clearCaches('ws-1', '/pages')
    assert.deepEqual(policy.resolvePushdownAllowedIds('/pages'), ['p1', 'p3'])
    assert.equal(ownershipScans, 2)
    assert.equal(preloadCalls, 2)
  })
})
