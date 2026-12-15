import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import * as realtimePlugin from '@biu/host-drivers-local/realtime'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { getRealtimePort } from '@biu/host-runtime/ports'
import { AuthorizationService, type AuthorizationInvalidationScope } from './authorization.ts'
import { CollabStore } from './store.ts'
import * as account from './index.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('AuthorizationService.attachAsync fires single scoped invalidation and runBatchAsync collapses 100 attaches into 1 tx + 1 invalidation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-authz-scoped-'))
  dirs.push(dir)
  const sqlitePath = join(dir, 'biu.sqlite')
  const db = openAndMigrateBiu(sqlitePath)
  const execLog: string[] = []
  const origExec = db.exec.bind(db)
  const trackedDb = new Proxy(db, {
    get(target, prop) {
      if (prop === 'exec') {
        return (sql: string) => {
          execLog.push(sql.trim())
          return origExec(sql)
        }
      }
      const val = Reflect.get(target, prop, target)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  const driver = new SqliteAsyncDriver({ db: trackedDb, path: sqlitePath, ownsDb: false, migrate: false })

  try {
    const store = new CollabStore(driver)
    const ada = await store.registerAsync('Ada', 1_000, 'secret123', 'ada-scoped@example.com')
    const wsA = await store.createWorkspaceAsync(ada.id, 'WS-A', 1_000)
    const wsB = await store.createWorkspaceAsync(ada.id, 'WS-B', 1_000)

    const auth = store.authorization
    const scopes: Array<AuthorizationInvalidationScope | undefined> = []
    const unsub = auth.onInvalidate((scope) => scopes.push(scope))

    // Preload scans for both workspaces and collections
    await auth.preloadCollectionAsync(wsA.id, '/pages', ada.id)
    await auth.preloadCollectionAsync(wsA.id, '/tasks', ada.id)
    await auth.preloadCollectionAsync(wsB.id, '/pages', ada.id)

    // Single attach must trigger exactly ONE scoped invalidation (never double-firing via grant)
    scopes.length = 0
    await auth.attachAsync(
      { type: 'account', accountId: ada.id, workspaceId: wsA.id },
      { type: 'record', workspaceId: wsA.id, collection: '/pages', recordId: 'p1' },
      { accessMode: 'private' },
      2_000,
    )
    assert.equal(scopes.length, 1, 'attachAsync must invoke onInvalidate exactly once')
    assert.deepEqual(scopes[0], { workspaceId: wsA.id, collection: '/pages', recordId: 'p1' })

    // Batch 100 attaches in runBatchAsync -> 1 BEGIN IMMEDIATE transaction and 1 coalesced invalidation
    scopes.length = 0
    execLog.length = 0
    await auth.runBatchAsync(async () => {
      for (let i = 0; i < 100; i += 1) {
        await auth.attachAsync(
          { type: 'account', accountId: ada.id, workspaceId: wsA.id },
          { type: 'record', workspaceId: wsA.id, collection: '/pages', recordId: `batch_${i}` },
          { accessMode: 'private' },
          3_000,
        )
      }
    })
    assert.equal(
      execLog.filter((s) => s === 'BEGIN IMMEDIATE').length,
      1,
      '100 attaches inside runBatchAsync must execute in a single BEGIN IMMEDIATE transaction',
    )
    assert.equal(scopes.length, 1, '100 attaches inside runBatchAsync must emit a single coalesced invalidation')
    assert.deepEqual(scopes[0], { workspaceId: wsA.id, collection: '/pages' })

    // Workspace member mutations emit workspace-scoped invalidations (not unscoped global wipes)
    const bob = await store.registerAsync('Bob', 1_000, 'secret123', 'bob-scoped@example.com')
    scopes.length = 0
    await store.addMemberAsync(ada.id, wsA.id, bob.id, 4_000)
    assert.ok(scopes.length >= 1)
    assert.ok(
      scopes.every((s) => s?.workspaceId === wsA.id && !s.collection),
      'addMemberAsync must invalidate only the affected workspace',
    )

    scopes.length = 0
    await store.updateMemberRoleAsync(ada.id, wsA.id, bob.id, 'admin')
    assert.ok(
      scopes.every((s) => s?.workspaceId === wsA.id && !s.collection),
      'updateMemberRoleAsync must invalidate only the affected workspace',
    )

    scopes.length = 0
    await store.removeMemberAsync(ada.id, wsA.id, bob.id)
    assert.ok(
      scopes.every((s) => s?.workspaceId === wsA.id && !s.collection),
      'removeMemberAsync must invalidate only the affected workspace',
    )

    // Ensure AuthorizationService.invalidateWorkspace only drops target workspace scans
    const rawAuth = new AuthorizationService(driver, async () => wsA.id)
    const rawScopes: Array<AuthorizationInvalidationScope | undefined> = []
    rawAuth.onInvalidate((s) => rawScopes.push(s))
    rawAuth.invalidateWorkspace(wsB.id)
    assert.deepEqual(rawScopes, [{ workspaceId: wsB.id }])

    unsub()
  } finally {
    await driver.close()
    db.close()
  }
})

test('scoped remote biu:authz:invalidate preserves tokenAuthCache, accountBasicCache, and unrelated workspaces', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-scoped-bridge-'))
  dirs.push(dir)
  const ctx = new Context()
  await ctx.plugin(realtimePlugin, { nodeId: 'node-a' })
  const realtime = getRealtimePort(ctx)!
  const remoteHandlers: Array<(msg: { channel: string; payload: unknown; originNodeId?: string; ts: number }) => void> = []
  const origSubscribe = realtime.subscribe.bind(realtime)
  realtime.subscribe = ((channel: string, handler: (msg: { channel: string; payload: unknown; originNodeId?: string; ts: number }) => void) => {
    if (channel === 'biu:authz:invalidate') remoteHandlers.push(handler)
    return origSubscribe(channel, handler)
  }) as typeof realtime.subscribe

  const publishedPayloads: unknown[] = []
  const origPublish = realtime.publish.bind(realtime)
  realtime.publish = (async (channel: string, payload: unknown) => {
    if (channel === 'biu:authz:invalidate') publishedPayloads.push(payload)
    return origPublish(channel, payload)
  }) as typeof realtime.publish

  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  await ctx.plugin(account, { sqlDriver: driver })
  try {
    const accountSvc = ctx.get('account' as never) as unknown as account.AccountService
    const ada = await accountSvc.store.registerAsync('Ada', 1_000, 'secret123', 'ada-rb@example.com')
    const wsA = await accountSvc.store.createWorkspaceAsync(ada.id, 'WS-A', 1_000)
    const wsB = await accountSvc.store.createWorkspaceAsync(ada.id, 'WS-B', 1_000)
    const ses = await accountSvc.store.openSessionAsync(ada.id, 'web', null, 1_000)

    // Warm caches for both workspaces + auth session
    await accountSvc.store.workspacePermissionPolicyAsync(wsA.id)
    await accountSvc.store.workspacePermissionPolicyAsync(wsB.id)
    assert.equal(await accountSvc.store.memberRoleAsync(ada.id, wsA.id), 'owner')
    assert.equal(await accountSvc.store.memberRoleAsync(ada.id, wsB.id), 'owner')
    assert.equal((await accountSvc.store.accountByTokenAsync(ses.token, 1_500))?.id, ada.id)
    assert.equal(accountSvc.store.getTokenAuthCacheStats().size, 1)
    assert.ok(accountSvc.store.getMemberRoleCacheStats().size >= 2)

    // Local record attach publishes scoped payload { workspaceId, collection, recordId }
    publishedPayloads.length = 0
    await accountSvc.store.attachAsync(wsA.id, '/pages', 'p1', 2_000)
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(publishedPayloads.length, 1)
    const pub = publishedPayloads[0] as Record<string, unknown>
    assert.equal(pub.workspaceId, wsA.id)
    assert.equal(pub.collection, '/pages')
    assert.equal(pub.recordId, 'p1')

    // Direct SQL mutations in DB to verify which caches get cleared vs preserved
    await driver.execute('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND account_id = ?', ['admin', wsA.id, ada.id])
    await driver.execute('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND account_id = ?', ['admin', wsB.id, ada.id])
    await driver.execute('UPDATE auth_sessions SET revoked_at = ? WHERE id = ?', [2_500, ses.id])

    // 1. Remote collection-scoped invalidation on (wsA, /pages) must NOT wipe tokenAuthCache or memberRoleCache
    for (const h of remoteHandlers) {
      h({
        channel: 'biu:authz:invalidate',
        payload: { ts: Date.now(), workspaceId: wsA.id, collection: '/pages', recordId: 'p1' },
        originNodeId: 'node-b',
        ts: Date.now(),
      })
    }
    assert.equal(accountSvc.store.getTokenAuthCacheStats().size, 1, 'collection invalidation must never wipe tokenAuthCache')
    assert.equal(await accountSvc.store.memberRoleAsync(ada.id, wsA.id), 'owner', 'collection invalidation must keep memberRoleCache')
    assert.equal(await accountSvc.store.memberRoleAsync(ada.id, wsB.id), 'owner', 'collection invalidation must keep wsB memberRoleCache')

    // 2. Remote workspace-scoped invalidation on wsA clears wsA memberRoleCache but keeps wsB and tokenAuthCache!
    for (const h of remoteHandlers) {
      h({
        channel: 'biu:authz:invalidate',
        payload: { ts: Date.now(), workspaceId: wsA.id },
        originNodeId: 'node-b',
        ts: Date.now(),
      })
    }
    assert.equal(accountSvc.store.getTokenAuthCacheStats().size, 1, 'workspace invalidation must preserve auth tokenAuthCache')
    assert.equal(await accountSvc.store.memberRoleAsync(ada.id, wsA.id), 'admin', 'wsA memberRoleCache must refresh after workspace invalidation')
    assert.equal(await accountSvc.store.memberRoleAsync(ada.id, wsB.id), 'owner', 'wsB memberRoleCache must stay untouched')
  } finally {
    await ctx.fiber.dispose()
    await driver.close()
  }
})

test('StoreCore micro-batches workspace_activity_log inserts into a single transaction and coalesces updates in memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-activity-batch-'))
  dirs.push(dir)
  const sqlitePath = join(dir, 'biu.sqlite')
  const db = openAndMigrateBiu(sqlitePath)
  const execLog: string[] = []
  const origExec = db.exec.bind(db)
  const trackedDb = new Proxy(db, {
    get(target, prop) {
      if (prop === 'exec') {
        return (sql: string) => {
          execLog.push(sql.trim())
          return origExec(sql)
        }
      }
      const val = Reflect.get(target, prop, target)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  const driver = new SqliteAsyncDriver({ db: trackedDb, path: sqlitePath, ownsDb: false, migrate: false })

  try {
    const store = new CollabStore(driver)
    const ada = await store.registerAsync('Ada', 1_000, 'secret123', 'ada-act@example.com')
    const ws = await store.createWorkspaceAsync(ada.id, 'ActivityWS', 1_000)
    await store.setActiveAsync(ada.id, ws.id)
    // Attach pages so memberActivity's RBAC resource:read filter allows them
    await store.authorization.runBatchAsync(async () => {
      for (let i = 0; i < 20; i += 1) {
        await store.attachAsync(ws.id, '/pages', `p_${i}`, 1_000, { accessMode: 'members' })
      }
    })

    execLog.length = 0
    const now = Date.now()
    // 20 creates + 15 rapid updates to the same record should buffer in memory with 0 sync SQLite txns
    for (let i = 0; i < 20; i += 1) {
      store.recordActivity({
        workspaceId: ws.id,
        actorId: ada.id,
        category: 'data',
        action: 'record.create',
        collection: '/pages',
        recordId: `p_${i}`,
        recordTitle: `Page ${i}`,
        now: now + i,
      })
    }
    for (let i = 0; i < 15; i += 1) {
      store.recordActivity({
        workspaceId: ws.id,
        actorId: ada.id,
        category: 'data',
        action: 'record.update',
        collection: '/pages',
        recordId: 'p_0',
        recordTitle: `Page 0 rev ${i}`,
        now: now + 100 + i,
      })
    }

    assert.equal(
      execLog.filter((s) => s === 'BEGIN IMMEDIATE').length,
      0,
      'recordActivity must buffer asynchronously without acquiring synchronous write locks',
    )

    // Reading memberActivity flushes buffered entries in a single BEGIN IMMEDIATE transaction
    const summary = await store.memberActivityAsync(ada.id, ada.id, { days: 7, now: now + 500 })
    assert.equal(
      execLog.filter((s) => s === 'BEGIN IMMEDIATE').length,
      1,
      'micro-batched activity flush must commit all queued entries in 1 BEGIN IMMEDIATE transaction',
    )
    assert.equal(summary.stats.totalEvents, 35, '20 creates + 15 coalesced updates = 35 total events')

    const updateRows = db
      .prepare(`SELECT count, record_title FROM workspace_activity_log WHERE workspace_id = ? AND action = 'record.update'`)
      .all(ws.id) as Array<{ count: number; record_title: string }>
    assert.equal(updateRows.length, 1, '15 rapid updates to the same record must coalesce into 1 row')
    assert.equal(updateRows[0]!.count, 15)
    assert.equal(updateRows[0]!.record_title, 'Page 0 rev 14')

    // Timer-based flush (50ms) also persists automatically
    store.recordActivity({
      workspaceId: ws.id,
      actorId: ada.id,
      category: 'data',
      action: 'record.create',
      collection: '/pages',
      recordId: 'p_timer',
      recordTitle: 'Timer flushed',
      now: now + 1000,
    })
    await new Promise((r) => setTimeout(r, 90))
    const timerRow = db
      .prepare(`SELECT record_id FROM workspace_activity_log WHERE workspace_id = ? AND record_id = 'p_timer'`)
      .get(ws.id) as { record_id?: string } | undefined
    assert.equal(timerRow?.record_id, 'p_timer', 'activity buffer must auto-flush on 50ms timer')
  } finally {
    await driver.close()
    db.close()
  }
})
