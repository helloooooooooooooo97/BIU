import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import {
  currentRequestWorkspaceId,
  runWithAccount,
  runWithActorContext,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { Context } from 'cordis'
import { CollabStore } from '@biu/host-account/store'
import {
  actorCacheKey,
  DatabaseAccessPolicy,
  shouldBypassActorReadCache,
  type AccessPolicyHost,
  type WorkspaceFiles,
} from './access-policy.ts'
import { DatabaseService } from './index.ts'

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

  it('isolates recordShareIdsAsync by workspaceId', async () => {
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
        listRecordsAsync: async () => sharesByWs[currentRequestWorkspaceId()] ?? [],
      } as unknown as AccessPolicyHost['shares'],
      collabStore: () => store,
      authorization: () => undefined,
      deviceWorkspace: () => false,
    } as unknown as AccessPolicyHost

    const policy = new DatabaseAccessPolicy(host)

    await runWithRequestWorkspace('ws-a', async () => {
      const ids = await policy.recordShareIdsAsync('/pages')
      assert.equal(ids.has('shared-in-a'), true)
      assert.equal(ids.has('shared-in-b'), false)
    })

    await runWithRequestWorkspace('ws-b', async () => {
      const ids = await policy.recordShareIdsAsync('/pages')
      assert.equal(ids.has('shared-in-b'), true)
      assert.equal(ids.has('shared-in-a'), false)
    })
  })

  it('markPublicViewAsync immediately invalidates recordShareIdsAsync cache', async () => {
    const records: Array<{ kind: string; collection: string; recordId: string }> = []
    const store: WorkspaceFiles = {
      activeWorkspaceId: () => 'ws-a',
      membership: () => ({ active: 'ws-a', home: 'ws-a', mine: new Set(), any: new Set() }),
      attach: () => {},
    }
    const host = {
      tags: {} as AccessPolicyHost['tags'],
      shares: {
        listAsync: async () => records,
        listRecordsAsync: async () => records,
        upsertAsync: async (entry: { kind: string; collection: string; recordId: string }) => {
          records.push(entry)
          return entry
        },
      } as unknown as AccessPolicyHost['shares'],
      collabStore: () => store,
      authorization: () => undefined,
      deviceWorkspace: () => false,
    } as unknown as AccessPolicyHost

    const policy = new DatabaseAccessPolicy(host)
    await runWithRequestWorkspace('ws-a', async () => {
      assert.equal((await policy.recordShareIdsAsync('/pages')).has('p1'), false)
      await policy.markPublicViewAsync('/pages', 'p1')
      assert.equal((await policy.recordShareIdsAsync('/pages')).has('p1'), true)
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

  it('DatabaseContentRevisions.writeContent uses shallow list({ids}) and skips redundant refreshContentRefs for editorContent', async () => {
    const { DatabaseContentRevisions } = await import('./db-content-revisions.ts')
    const { TagStore } = await import('./tags-store.ts')
    const { PageRevisionStore } = await import('./page-revisions-store.ts')
    const tags = new TagStore().setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
    const revisions = new PageRevisionStore()
    let getCalls = 0
    let listCalls = 0
    let refreshCalls = 0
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
      assertLiveRecordAsync: async () => {},
      collectionCanUpdate: () => true,
      decorateRecordAsync: async (_s, r) => r,
      withBanner: (_s, r) => r,
      stampActor: async () => {},
      persistRecordTagAsync: async (_s, _id, tag) => tag,
      indexTagRecordAsync: async () => {},
      refreshContentRefsAsync: async () => {
        refreshCalls += 1
      },
      notifyContentAsync: async () => {},
      bump: () => {},
      actorHost: () => ({ tags, collection: () => pageSpec }) as never,
      logMemberActivity: () => {},
    })

    const saved = await svc.writeContent('/pages/p1', '# Updated body', undefined, { skipRevision: true })
    assert.equal(saved.value, '# Updated body')
    assert.equal(listCalls, 1)
    assert.equal(getCalls, 0)
    assert.equal(refreshCalls, 0)

    const read = await svc.content('/pages/p1')
    assert.equal(read.value, '# Updated body')
    assert.equal(getCalls, 0)
  })
})

describe('ACL cache-key collision isolation (RoomFloor & ActorScope)', () => {
  it('actorCacheKey distinguishes agent sessionId, mcp credentialId, scope, and canonical roomContext', () => {
    const accKey = actorCacheKey({ type: 'account', accountId: 'ada', workspaceId: 'ws-1' })
    const agentS1 = actorCacheKey({
      type: 'agent',
      accountId: 'ada',
      delegatedBy: 'ada',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
    })
    const agentS2 = actorCacheKey({
      type: 'agent',
      accountId: 'ada',
      delegatedBy: 'ada',
      workspaceId: 'ws-1',
      sessionId: 'sess-2',
    })
    const agentRoomDeny = actorCacheKey({
      type: 'agent',
      accountId: 'ada',
      delegatedBy: 'ada',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      roomContext: {
        channelId: 'ch-1',
        denyPersonal: true,
        hasExternalMember: false,
        audienceAccountIds: ['bob', 'ada'],
      },
    })
    const agentRoomDenySameOrder = actorCacheKey({
      type: 'agent',
      accountId: 'ada',
      delegatedBy: 'ada',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      roomContext: {
        channelId: 'ch-1',
        denyPersonal: true,
        hasExternalMember: false,
        audienceAccountIds: ['ada', 'bob'],
      },
    })
    const agentRoomExt = actorCacheKey({
      type: 'agent',
      accountId: 'ada',
      delegatedBy: 'ada',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      roomContext: {
        channelId: 'ch-1',
        denyPersonal: true,
        hasExternalMember: true,
        audienceAccountIds: ['ada', 'bob'],
      },
    })
    const mcpC1 = actorCacheKey({
      type: 'mcp',
      accountId: 'ada',
      delegatedBy: 'ada',
      workspaceId: 'ws-1',
      credentialId: 'cred-1',
      scope: { allowedCollections: ['/pages', '/tasks'], maxRole: 'viewer' },
    })
    const mcpC2 = actorCacheKey({
      type: 'mcp',
      accountId: 'ada',
      delegatedBy: 'ada',
      workspaceId: 'ws-1',
      credentialId: 'cred-2',
      scope: { allowedCollections: ['/tasks'], maxRole: 'viewer' },
    })

    assert.notEqual(accKey, agentS1)
    assert.notEqual(agentS1, agentS2)
    assert.notEqual(agentS1, agentRoomDeny)
    assert.equal(agentRoomDeny, agentRoomDenySameOrder, 'audienceAccountIds should be canonicalized by sorting')
    assert.notEqual(agentRoomDeny, agentRoomExt)
    assert.notEqual(accKey, mcpC1)
    assert.notEqual(mcpC1, mcpC2)
    assert.equal(shouldBypassActorReadCache({ type: 'account', accountId: 'ada', workspaceId: 'ws-1' }), false)
    assert.equal(
      shouldBypassActorReadCache({
        type: 'agent',
        accountId: 'ada',
        delegatedBy: 'ada',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      }),
      true,
    )
    assert.equal(
      shouldBypassActorReadCache({
        type: 'mcp',
        accountId: 'ada',
        delegatedBy: 'ada',
        workspaceId: 'ws-1',
        credentialId: 'cred-1',
      }),
      true,
    )
  })

  it('resolvePushdownAllowedIds never leaks private records across account, agent RoomFloor, and scoped MCP actors', () => {
    let currentActor: Record<string, unknown> = { type: 'account', accountId: 'ada', workspaceId: 'ws-1' }
    const ownership = new Map<string, 'personal' | 'workspace' | 'shared'>([
      ['ws-doc', 'workspace'],
      ['priv-doc', 'personal'],
    ])
    const owners = new Map<string, string>([
      ['ws-doc', 'ada'],
      ['priv-doc', 'ada'],
    ])
    const store: WorkspaceFiles = {
      activeWorkspaceId: () => 'ws-1',
      membership: () => ({ active: 'ws-1', home: 'ws-1', mine: new Set(), any: new Set() }),
      attach: () => {},
      collectionOwnership: () => ownership,
      collectionRecordOwners: () => owners,
    }
    const authorization = {
      currentActor: () => currentActor,
      membershipKind: () => 'member' as const,
      preloadCollection: () => {},
      releaseCollection: () => {},
      authorize: (actor: Record<string, unknown>, _action: string, res: { collection: string; recordId: string }) => {
        const room = actor.roomContext as { denyPersonal?: boolean } | undefined
        const scope = actor.scope as { allowedCollections?: string[] | null } | undefined
        if (scope?.allowedCollections && !scope.allowedCollections.includes(res.collection)) {
          return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
        }
        if (room?.denyPersonal && ownership.get(res.recordId) === 'personal') {
          return { allowed: false, reason: 'PRIVATE_RESOURCE' }
        }
        return { allowed: true, effectiveRole: 'owner', source: 'ownership' }
      },
    }
    const policy = new DatabaseAccessPolicy({
      tags: { isDeleted: () => false } as unknown as AccessPolicyHost['tags'],
      shares: {} as AccessPolicyHost['shares'],
      collabStore: () => store,
      authorization: () => authorization as unknown as ReturnType<AccessPolicyHost['authorization']>,
      deviceWorkspace: () => false,
    })

    // 1. Prime pushdown cache as unrestricted account 'ada'
    assert.deepEqual(policy.resolvePushdownAllowedIds('/pages'), ['ws-doc', 'priv-doc'])

    // 2. Group-chat agent with denyPersonal=true must NOT get 'priv-doc' from cache
    currentActor = {
      type: 'agent',
      accountId: 'ada',
      delegatedBy: 'ada',
      workspaceId: 'ws-1',
      sessionId: 'sess-group',
      roomContext: { channelId: 'ch-1', denyPersonal: true, audienceAccountIds: ['ada', 'bob'] },
    }
    assert.deepEqual(policy.resolvePushdownAllowedIds('/pages'), ['ws-doc'])

    // 3. Different agent session without denyPersonal still sees both
    currentActor = {
      type: 'agent',
      accountId: 'ada',
      delegatedBy: 'ada',
      workspaceId: 'ws-1',
      sessionId: 'sess-dm',
    }
    assert.deepEqual(policy.resolvePushdownAllowedIds('/pages'), ['ws-doc', 'priv-doc'])

    // 4. Scoped MCP credential restricted to /tasks must NOT read /pages from cache
    currentActor = {
      type: 'mcp',
      accountId: 'ada',
      delegatedBy: 'ada',
      workspaceId: 'ws-1',
      credentialId: 'cred-tasks-only',
      scope: { allowedCollections: ['/tasks'], maxRole: 'viewer' },
    }
    assert.deepEqual(policy.resolvePushdownAllowedIds('/pages'), [])
  })

  it('DatabaseService.list visibleCache never leaks unrestricted account private records to group-chat Agent or scoped MCP', async () => {
    const sqlite = openAndMigrateBiu(':memory:')
    const collab = new CollabStore(new SqliteAsyncDriver({ db: sqlite, path: ':memory:', ownsDb: false, migrate: false }))
    const ada = await collab.registerAsync('Ada', Date.now(), 'secret1', 'ada@example.com')
    const bob = await collab.registerAsync('Bob', Date.now(), 'secret1', 'bob@example.com')
    const ws = await collab.createWorkspaceAsync(ada.id, 'Team WS')
    await collab.addMemberByEmailAsync(ada.id, ws.id, bob.email)

    const ctx = new Context()
    ctx.provide('account')
    ctx.set('account', { store: collab, authorization: collab.authorization } as never)
    const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
    const rows = [
      { id: 'ws-page', title: 'Workspace Doc', createdAt: 1, updatedAt: 1 },
      { id: 'ada-secret', title: 'Ada Private Secret', createdAt: 2, updatedAt: 2 },
    ]
    db.register({
      id: 'pages',
      path: '/pages',
      schema: { fields: { id: { type: 'string' }, title: { type: 'string', writable: true } } },
      list: () => rows,
      get: (id) => rows.find((r) => r.id === id) ?? null,
    })

    await runWithAccount(ada.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await collab.attachAsync(ws.id, '/pages', 'ws-page', 1, { accessMode: 'members', memberDefaultRole: 'editor' })
        await collab.attachAsync(ws.id, '/pages', 'ada-secret', 2, { accessMode: 'private' })
      }),
    )

    try {
      // 1. Prime visibleCache with Ada's unrestricted human account list -> sees both ws-page & ada-secret
      const humanList = await runWithAccount(ada.id, () =>
        runWithRequestWorkspace(ws.id, () => db.list('/pages')),
      )
      assert.equal(humanList.kind, 'collection')
      if (humanList.kind === 'collection') {
        assert.deepEqual(
          humanList.items.map((r) => r.id).sort(),
          ['ada-secret', 'ws-page'],
        )
      }

      // 2. Immediately list /pages as group-chat Agent (denyPersonal=true, audience=[ada, bob]) -> MUST NOT leak ada-secret!
      const groupAgentList = await runWithAccount(ada.id, () =>
        runWithRequestWorkspace(ws.id, () =>
          runWithActorContext(
            {
              type: 'agent',
              actorId: 'sess-room-1',
              delegatedBy: ada.id,
              invokerId: bob.id,
              roomContext: {
                channelId: 'ch-team',
                denyPersonal: true,
                hasExternalMember: false,
                audienceAccountIds: [ada.id, bob.id],
              },
            },
            () => db.list('/pages'),
          ),
        ),
      )
      assert.equal(groupAgentList.kind, 'collection')
      if (groupAgentList.kind === 'collection') {
        assert.deepEqual(
          groupAgentList.items.map((r) => r.id),
          ['ws-page'],
          'group-chat agent with denyPersonal=true must never receive cached private records',
        )
      }

      // 3. Immediately list /pages as MCP credential restricted to /tasks -> MUST NOT leak any /pages records!
      await collab.authorization.setActorScopeAsync(ws.id, 'mcp', 'cred-1', ada.id, {
        allowedCollections: ['/tasks'],
        maxRole: 'viewer',
      })
      const scopedMcpList = await runWithAccount(ada.id, () =>
        runWithRequestWorkspace(ws.id, () =>
          runWithActorContext(
            {
              type: 'mcp',
              actorId: 'cred-1',
              delegatedBy: ada.id,
            },
            () => db.list('/pages'),
          ),
        ),
      )
      assert.equal(scopedMcpList.kind, 'collection')
      if (scopedMcpList.kind === 'collection') {
        assert.deepEqual(
          scopedMcpList.items.map((r) => r.id),
          [],
          'scoped MCP credential restricted to /tasks must never receive cached /pages records',
        )
      }

      // 4. A3: Allowing /pages for cred-2, priming list, then revoking scope immediately invalidates caches
      await collab.authorization.setActorScopeAsync(ws.id, 'mcp', 'cred-2', ada.id, {
        allowedCollections: ['/pages'],
        maxRole: 'viewer',
      })
      const allowedMcpList = await runWithAccount(ada.id, () =>
        runWithRequestWorkspace(ws.id, () =>
          runWithActorContext(
            {
              type: 'mcp',
              actorId: 'cred-2',
              delegatedBy: ada.id,
            },
            () => db.list('/pages'),
          ),
        ),
      )
      assert.equal(allowedMcpList.kind, 'collection')
      if (allowedMcpList.kind === 'collection') {
        assert.deepEqual(allowedMcpList.items.map((r) => r.id).sort(), ['ada-secret', 'ws-page'])
      }

      await collab.authorization.revokeActorScopeAsync(ws.id, 'mcp', 'cred-2')
      const revokedMcpList = await runWithAccount(ada.id, () =>
        runWithRequestWorkspace(ws.id, () =>
          runWithActorContext(
            {
              type: 'mcp',
              actorId: 'cred-2',
              delegatedBy: ada.id,
            },
            () => db.list('/pages'),
          ),
        ),
      )
      assert.equal(revokedMcpList.kind, 'collection')
      if (revokedMcpList.kind === 'collection') {
        assert.deepEqual(
          revokedMcpList.items.map((r) => r.id),
          [],
          'revoking MCP actor scope must immediately invalidate cached list visibility',
        )
      }
    } finally {
      await ctx.fiber.dispose()
      sqlite.close()
    }
  })

  it('createCachedActorHost, DatabaseAccessPolicy.withReadScope, and TagStore.list eliminate N+1 decoration lookups', async () => {
    const { createCachedActorHost, applyRecordPersonOverlay } = await import('./actor-overlay.ts')
    const { DatabaseAccessPolicy } = await import('./access-policy.ts')
    const { TagStore } = await import('./tags-store.ts')
    const { SharesStore } = await import('./shares-store.ts')

    const tags = new TagStore().setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
    await tags.upsertAsync({ id: 't1', label: 'Alpha', fields: [] })
    await tags.upsertAsync({ id: 't2', label: 'Beta', fields: [] })

    // 1. TagStore.listAsync() caches reads until a mutation invalidates statsVersion
    const { setSqliteObserver } = await import('@biu/host-drivers-local/sqlite-raw')
    let tagSqlCalls = 0
    setSqliteObserver((ev) => {
      if (ev.sql.includes('FROM tags t')) tagSqlCalls += 1
    })
    try {
      assert.equal((await tags.listAsync()).length, 2)
      assert.equal((await tags.listAsync()).length, 2)
      assert.equal((await tags.listAsync('beta')).length, 1)
      assert.equal(tagSqlCalls, 1, 'repeated TagStore.listAsync() calls should hit in-memory cache')

      await tags.upsertAsync({ id: 't3', label: 'Gamma', fields: [] })
      assert.equal((await tags.listAsync()).length, 3)
      assert.equal(tagSqlCalls, 2, 'TagStore.listAsync() cache must invalidate after upsert')

      await tags.markDeletedAsync('/tags', 't2')
      assert.equal((await tags.listAsync()).length, 2)
      assert.equal(tagSqlCalls, 3, 'TagStore.listAsync() cache must invalidate after soft-delete')
    } finally {
      setSqliteObserver(null)
    }

    // 2. createCachedActorHost collapses repeated workspacePerson and sessions.peek lookups
    let personLookups = 0
    let sessionPeekLookups = 0
    for (let i = 0; i < 10; i += 1) {
      await tags.writeRecordMetaAsync('/pages', `p${i}`, {
        createdBy: { kind: 'user', accountId: 'acc_1', name: 'Old' },
        updatedBy: [
          { kind: 'user', accountId: 'acc_1', name: 'Old' },
          { kind: 'agent', sessionId: 'sess_1', name: 'OldAgent' },
        ],
      })
    }
    const baseActorHost = {
      tags,
      collection: (path: string) =>
        path === '/agents'
          ? ({
              id: 'agents',
              path: '/agents',
              peek: (id: string) => {
                sessionPeekLookups += 1
                return { id, title: 'Live Agent' }
              },
            } as never)
          : undefined,
      workspacePerson: (accountId: string) => {
        personLookups += 1
        return { accountId, workspaceId: 'ws_1', name: 'Resolved User' }
      },
      sessionsService: () => undefined,
      accountService: () => undefined,
    }
    const cachedHost = createCachedActorHost(baseActorHost)
    const pageSpec = {
      id: 'pages',
      path: '/pages',
      schema: { builtins: ['createdBy', 'updatedBy'], fields: {} },
    } as never
    const pairs = Array.from({ length: 10 }, (_, i) => ({ collection: '/pages', recordId: `p${i}` }))
    await tags.withPrefetchedOverlaysAsync(pairs, { meta: true }, async () => {
      for (let i = 0; i < 10; i += 1) {
        const decorated = applyRecordPersonOverlay(cachedHost, pageSpec, { id: `p${i}` })
        assert.equal((decorated.createdBy as { name?: string })?.name, 'Resolved User')
        assert.equal(((decorated.updatedBy as Array<{ name?: string }>)[1])?.name, 'Live Agent')
      }
    })
    assert.equal(personLookups, 1, 'expected 1 workspacePerson lookup across 10 rows x 2 fields')
    assert.equal(sessionPeekLookups, 1, 'expected 1 session peek lookup across 10 rows')

    // 3. DatabaseAccessPolicy.withReadScope collapses repeated activeWorkspaceId / deviceWorkspace calls
    let activeWsCalls = 0
    let deviceWsCalls = 0
    const shares = new SharesStore().setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
    const policy = new DatabaseAccessPolicy({
      tags,
      shares,
      collabStore: () => ({
        activeWorkspaceId: () => {
          activeWsCalls += 1
          return 'ws_1'
        },
        membership: () => ({ active: 'ws_1', home: 'ws_1', mine: new Set(), any: new Set() }),
        attach: () => {},
        collectionOwnership: () => new Map([['p0', 'personal']]),
        collectionExternalCollaborators: () => new Set<string>(),
      }),
      authorization: () => undefined,
      deviceWorkspace: () => {
        deviceWsCalls += 1
        return true
      },
    })
    policy.withReadScope(() => {
      for (let i = 0; i < 20; i += 1) {
        const stored = policy.ownershipOf('/pages', `p${i}`)
        policy.hasExternalAccess('/pages', `p${i}`)
        policy.shareScopeLabel('/pages', `p${i}`, { id: `p${i}` }, stored)
      }
    })
    assert.equal(activeWsCalls, 1, 'expected 1 activeWorkspaceId call across 20 decorated rows')
    assert.equal(deviceWsCalls, 1, 'expected 1 deviceWorkspace call across 20 decorated rows')
  })
})
