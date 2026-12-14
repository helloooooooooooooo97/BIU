import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore, PRESENCE_STALE_MS } from './store.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-account-perf-'))
  dirs.push(dir)
  const rawDb = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  let sqlExecs = 0
  let sqlWrites = 0
  const execLog: string[] = []
  const preparedSqls: string[] = []
  const executedSqls: string[] = []
  const countedDb = new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === 'exec') {
        return (sql: string) => {
          execLog.push(sql)
          return target.exec(sql)
        }
      }
      if (prop === 'prepare') {
        return (sql: string) => {
          preparedSqls.push(sql)
          const stmt = target.prepare(sql)
          return new Proxy(stmt, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === 'get' || sProp === 'all' || sProp === 'run') {
                return (...args: unknown[]) => {
                  sqlExecs += 1
                  executedSqls.push(sql)
                  if (sProp === 'run') sqlWrites += 1
                  return (sTarget[sProp] as (...a: unknown[]) => unknown)(...args)
                }
              }
              const val = Reflect.get(sTarget, sProp, sReceiver)
              return typeof val === 'function' ? val.bind(sTarget) : val
            },
          })
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  const collab = new CollabStore(countedDb)
  return {
    collab,
    rawDb,
    resetSqlCount: () => {
      sqlExecs = 0
      sqlWrites = 0
      execLog.length = 0
      preparedSqls.length = 0
      executedSqls.length = 0
    },
    getSqlCount: () => sqlExecs,
    getSqlWrites: () => sqlWrites,
    getExecLog: () => execLog,
    getPreparedSqls: () => preparedSqls,
    getExecutedSqls: () => executedSqls,
  }
}

test('presence pulse and read run purely in memory with zero SQLite writes or hot-path reads', async () => {
  const { collab, rawDb, resetSqlCount, getSqlCount } = setup()
  const ada = collab.register('Ada')
  const bob = collab.register('Bob')
  const ws = collab.createWorkspace(ada.id, 'Team')
  collab.addMember(ada.id, ws.id, bob.id)

  // First heartbeat warms membership + display caches
  const first = await collab.pulseAsync(ada.id, ws.id, '/pages', 'p1', 10_000)
  assert.equal(first.name, 'Ada')
  await collab.pulseAsync(bob.id, ws.id, '/pages', 'p1', 10_500)

  // Verify zero rows were written to SQLite presence table
  const dbRows = rawDb.prepare('SELECT COUNT(*) AS n FROM presence').get() as { n: number }
  assert.equal(dbRows.n, 0)

  // Steady-state heartbeats and reads hit zero SQLite queries
  resetSqlCount()
  await collab.pulseAsync(ada.id, ws.id, '/pages', 'p2', 12_000)
  const list = await collab.presenceAsync(bob.id, ws.id, 12_000)
  assert.equal(getSqlCount(), 0)
  assert.deepEqual(
    list.map((r) => [r.accountId, r.recordId]),
    [
      [ada.id, 'p2'],
      [bob.id, 'p1'],
    ],
  )

  // Updating workspace nickname invalidates display cache and reflects immediately in presence
  runWithRequestWorkspace(ws.id, () => {
    collab.saveWorkspaceProfile(bob.id, { name: 'Bob-WS' })
  })
  const renamed = await collab.presenceAsync(ada.id, ws.id, 12_000)
  assert.equal(renamed.find((r) => r.accountId === bob.id)?.name, 'Bob-WS')

  // Removing a member clears their presence entry immediately
  collab.removeMember(ada.id, ws.id, bob.id)
  const afterRemove = await collab.presenceAsync(ada.id, ws.id, 12_000)
  assert.deepEqual(afterRemove.map((r) => r.accountId), [ada.id])

  // Stale heartbeats expire accurately
  assert.equal((await collab.presenceAsync(ada.id, ws.id, 12_000 + PRESENCE_STALE_MS + 1)).length, 0)
})

test('membership role cache eliminates repeat SQLite reads and invalidates cleanly on role/member mutations', () => {
  const { collab, resetSqlCount, getSqlCount } = setup()
  const ada = collab.register('Ada')
  const bob = collab.register('Bob')
  const ws = collab.createWorkspace(ada.id, 'Team')

  assert.equal(collab.isMember(bob.id, ws.id), false)
  assert.equal(collab.memberRole(bob.id, ws.id), null)

  // Cached negative & positive checks perform 0 SQL queries
  assert.equal(collab.memberRole(ada.id, ws.id), 'owner')
  resetSqlCount()
  assert.equal(collab.isMember(ada.id, ws.id), true)
  assert.equal(collab.memberRole(ada.id, ws.id), 'owner')
  assert.equal(collab.isMember(bob.id, ws.id), false)
  assert.equal(getSqlCount(), 0)

  // Adding member invalidates negative cache
  collab.addMember(ada.id, ws.id, bob.id)
  assert.equal(collab.isMember(bob.id, ws.id), true)
  assert.equal(collab.memberRole(bob.id, ws.id), 'member')

  // Updating role invalidates cached role
  collab.updateMemberRole(ada.id, ws.id, bob.id, 'admin')
  assert.equal(collab.memberRole(bob.id, ws.id), 'admin')

  // Removing member invalidates cached role
  collab.removeMember(ada.id, ws.id, bob.id)
  assert.equal(collab.isMember(bob.id, ws.id), false)
  assert.equal(collab.memberRole(bob.id, ws.id), null)
})

test('accountByToken caches hot auth lookups and immediately invalidates on revoke, password change, or profile edit', async () => {
  const { collab, resetSqlCount, getSqlCount } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada@example.com')
  const s1 = collab.openSession(ada.id, 'laptop', null, 1_000)
  const s2 = collab.openSession(ada.id, 'phone', null, 1_000)

  // Warm cache
  const a1 = collab.accountByToken(s1.token, 1_100)
  assert.equal(a1?.id, ada.id)
  assert.equal(a1?.name, 'Ada')

  // Repeated auth within 5s TTL uses zero SQLite queries
  resetSqlCount()
  const a2 = collab.accountByToken(s1.token, 2_000)
  assert.equal(a2?.id, ada.id)
  assert.equal(getSqlCount(), 0)

  // Profile update invalidates token cache immediately
  await collab.saveAccountProfileAsync(ada.id, { name: 'Ada Lovelace' })
  assert.equal(collab.accountByToken(s1.token, 2_100)?.name, 'Ada Lovelace')

  // Revoking session by token invalidates immediately
  await collab.revokeSessionAsync(s1.token, 2_200)
  assert.equal(collab.accountByToken(s1.token, 2_300), null)

  // Warm s2, then revoke by sessionId -> invalidates immediately
  assert.equal(collab.accountByToken(s2.token, 2_400)?.id, ada.id)
  await collab.revokeSessionByIdAsync(ada.id, s2.id, 2_500)
  assert.equal(collab.accountByToken(s2.token, 2_600), null)

  // Password change keeps current token and invalidates other cached tokens
  const s3 = collab.openSession(ada.id, 'keep', null, 3_000)
  const s4 = collab.openSession(ada.id, 'drop', null, 3_000)
  assert.equal(collab.accountByToken(s3.token, 3_100)?.id, ada.id)
  assert.equal(collab.accountByToken(s4.token, 3_100)?.id, ada.id)
  await collab.changePasswordAsync(ada.id, 'secret123', 'newsecret123', s3.token, 3_200)
  assert.equal(collab.accountByToken(s3.token, 3_300)?.id, ada.id)
  assert.equal(collab.accountByToken(s4.token, 3_300), null)
})

test('200-collaborator steady-state auth + membership + presence workload completes with zero SQL writes in <50ms', async () => {
  const { collab, resetSqlCount, getSqlCount, getSqlWrites, getExecLog } = setup()
  const owner = collab.register('Owner')
  const ws = collab.createWorkspace(owner.id, 'SmallTeam200')
  const users: Array<{ id: string; token: string }> = []
  for (let i = 0; i < 200; i += 1) {
    const acc = collab.register(`User${i}`)
    collab.addMember(owner.id, ws.id, acc.id)
    const ses = collab.openSession(acc.id, 'web', null, 10_000)
    users.push({ id: acc.id, token: ses.token })
  }

  // Warm all 200 users
  for (const u of users) {
    assert.equal(collab.accountByToken(u.token, 10_100)?.id, u.id)
    await collab.pulseAsync(u.id, ws.id, '/pages', 'home', 10_100)
  }

  // Measure steady-state round for all 200 users
  resetSqlCount()
  const t0 = performance.now()
  for (const u of users) {
    assert.equal(collab.accountByToken(u.token, 11_000)?.id, u.id)
    assert.equal(collab.isMember(u.id, ws.id), true)
    await collab.pulseAsync(u.id, ws.id, '/pages', 'home', 11_000)
  }
  const present = await collab.presenceAsync(owner.id, ws.id, 11_000)
  const elapsedMs = performance.now() - t0

  assert.equal(present.length, 200)
  assert.equal(getSqlCount(), 0)
  assert.ok(elapsedMs < 50, `expected <50ms for 200-user steady-state round, got ${elapsedMs.toFixed(2)}ms`)

  // Crossing the 60s last_seen_at boundary for all 200 users issues ZERO sync SQL writes on read path
  resetSqlCount()
  for (const u of users) {
    assert.equal(collab.accountByToken(u.token, 10_100 + 60_000)?.id, u.id)
  }
  assert.equal(getSqlWrites(), 0, 'accountByToken must coalesce last_seen_at touches without sync writes')

  // Single batched flush persists all 200 sessions inside one BEGIN IMMEDIATE transaction
  const flushed = collab.flushLastSeenUpdates()
  assert.equal(flushed, 200)
  const beginCount = getExecLog().filter((s) => s === 'BEGIN IMMEDIATE').length
  const commitCount = getExecLog().filter((s) => s === 'COMMIT').length
  assert.equal(beginCount, 1)
  assert.equal(commitCount, 1)
})

test('membership() scopes resource_policies by active workspace, caches repeat calls, and invalidates on attach/detach', () => {
  const { collab, resetSqlCount, getSqlCount, getPreparedSqls } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada@example.com')
  const bob = collab.register('Bob', 1_000, 'secret123', 'bob@example.com')
  const adaWs = collab.createWorkspace(ada.id, 'AdaWS')
  const bobWs = collab.createWorkspace(bob.id, 'BobWS')
  collab.attach(adaWs.id, '/pages', 'p-ada')
  collab.attach(bobWs.id, '/pages', 'p-bob')

  resetSqlCount()
  const m1 = runWithAccount(ada.id, () => runWithRequestWorkspace(adaWs.id, () => collab.membership()))
  assert.equal(m1.strict, true)
  assert.equal(m1.mine.has('/pages\tp-ada'), true)
  assert.equal(m1.mine.has('/pages\tp-bob'), false)
  assert.ok(
    getPreparedSqls().some((sql) => sql.includes('FROM resource_policies WHERE workspace_id = ?')),
    'strict membership() must use workspace-scoped query',
  )
  assert.equal(
    getPreparedSqls().some((sql) => sql.trim() === 'SELECT collection, record_id FROM resource_policies'),
    false,
    'strict membership() must not full-table scan resource_policies',
  )

  // Repeat call uses cached mine Set without re-querying resource_policies
  resetSqlCount()
  const m2 = runWithAccount(ada.id, () => runWithRequestWorkspace(adaWs.id, () => collab.membership()))
  assert.equal(m2.mine.has('/pages\tp-ada'), true)
  assert.equal(
    getPreparedSqls().some((sql) => sql.includes('resource_policies')),
    false,
  )

  // Attaching & detaching invalidates membership cache immediately
  collab.attach(adaWs.id, '/pages', 'p-ada-2')
  const m3 = runWithAccount(ada.id, () => runWithRequestWorkspace(adaWs.id, () => collab.membership()))
  assert.equal(m3.mine.has('/pages\tp-ada-2'), true)

  collab.detachRecord(adaWs.id, '/pages', 'p-ada-2')
  const m4 = runWithAccount(ada.id, () => runWithRequestWorkspace(adaWs.id, () => collab.membership()))
  assert.equal(m4.mine.has('/pages\tp-ada-2'), false)
  assert.ok(getSqlCount() > 0)
})

test('loginAsync combines writes in a single transaction without writing plaintext password_recall', async () => {
  const { collab, resetSqlCount, getSqlWrites, getExecLog } = setup()
  await collab.registerAsync('Ada', 1_000, 'secret123', 'ada-login@example.com')

  resetSqlCount()
  const logged = await collab.loginAsync('ada-login@example.com', 'secret123', 'web')
  assert.ok(logged.token)
  assert.equal(getExecLog().filter((s) => s === 'BEGIN IMMEDIATE').length, 1)
  assert.equal(getExecLog().filter((s) => s === 'COMMIT').length, 1)
  // password_recall stays empty -> only 1 write (INSERT auth_sessions)
  assert.equal(getSqlWrites(), 1)
})

test('stateValue, workspacePrefs, and accountActiveWorkspace caches eliminate repeat SQL and invalidate on mutations', () => {
  const { collab, resetSqlCount, getSqlCount } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada-state@example.com')
  const ws1 = collab.createWorkspace(ada.id, 'Space 1')
  const ws2 = collab.createWorkspace(ada.id, 'Space 2')
  collab.setActive(ada.id, ws1.id)

  // Warm stateValue ('home', prefs) and accountActiveWorkspace caches
  assert.equal(collab.accountActiveWorkspace(ada.id), ws1.id)
  assert.equal(collab.homeWorkspaceId(), null)
  const prefs0 = collab.workspacePrefs(ada.id, ws1.id)
  assert.deepEqual(prefs0.pinnedAgents, [])

  // Repeat reads execute ZERO SQL queries
  resetSqlCount()
  assert.equal(collab.accountActiveWorkspace(ada.id), ws1.id)
  assert.equal(collab.homeWorkspaceId(), null)
  assert.deepEqual(collab.workspacePrefs(ada.id, ws1.id).pinnedAgents, [])
  assert.equal(getSqlCount(), 0)
  assert.ok(collab.getStateValueCacheStats().size >= 2)
  assert.ok(collab.getActiveWorkspaceCacheStats().size >= 1)

  // Write-through updates reflect immediately with zero SQL on next read
  collab.setActive(ada.id, ws2.id)
  collab.saveWorkspacePrefs(ada.id, { pinnedAgents: ['ag_1'] }, ws1.id)
  resetSqlCount()
  assert.equal(collab.accountActiveWorkspace(ada.id), ws2.id)
  assert.deepEqual(collab.workspacePrefs(ada.id, ws1.id).pinnedAgents, ['ag_1'])
  assert.equal(getSqlCount(), 0)

  // Deleting active workspace invalidates accountActiveWorkspaceCache cleanly
  collab.deleteWorkspace(ada.id, ws2.id, 'Space 2')
  assert.equal(collab.accountActiveWorkspace(ada.id), ws1.id)

  // clearCaches empties all caches
  collab.clearCaches()
  assert.equal(collab.getStateValueCacheStats().size, 0)
  assert.equal(collab.getActiveWorkspaceCacheStats().size, 0)
})

test('workspacePerson, publicMemberProfile, workspaceProfile, and isSuperAdmin use memberDisplayCache & accountBasicCache including negative caching', async () => {
  const { collab, resetSqlCount, getSqlCount } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada-display@example.com')
  const outsider = collab.register('Outsider', 1_000, 'secret123', 'outsider@example.com')
  const ws = collab.createWorkspace(ada.id, 'Display Space')
  collab.setActive(ada.id, ws.id)

  // Warm positive member, non-member fallback, and nonexistent account (negative cache)
  const pMember = runWithRequestWorkspace(ws.id, () => collab.workspacePerson(ada.id))
  assert.equal(pMember?.name, 'Ada')
  const pOutsider = runWithRequestWorkspace(ws.id, () => collab.workspacePerson(outsider.id))
  assert.equal(pOutsider?.name, 'Outsider')
  const pMissing = runWithRequestWorkspace(ws.id, () => collab.workspacePerson('acc_does_not_exist'))
  assert.equal(pMissing, null)
  assert.equal(collab.publicMemberProfile(ws.id, ada.id)?.name, 'Ada')
  assert.equal(collab.publicMemberProfile(ws.id, outsider.id)?.name, 'Outsider')
  assert.equal(collab.publicMemberProfile(ws.id, 'acc_does_not_exist'), null)
  assert.equal(runWithRequestWorkspace(ws.id, () => collab.workspaceProfile(ada.id)).fallbackName, 'Ada')
  assert.equal(collab.isSuperAdmin(ada.id), false)

  // Both accountBasicCache and memberDisplayCache are populated (not size 0!)
  assert.ok(collab.getAccountBasicCacheStats().size >= 3)
  assert.ok(collab.getMemberDisplayCacheStats().size >= 2)

  // Steady-state repeated lookups execute ZERO SQL queries (including negative & fallback lookups)
  resetSqlCount()
  for (let i = 0; i < 20; i += 1) {
    assert.equal(runWithRequestWorkspace(ws.id, () => collab.workspacePerson(ada.id))?.name, 'Ada')
    assert.equal(runWithRequestWorkspace(ws.id, () => collab.workspacePerson(outsider.id))?.name, 'Outsider')
    assert.equal(runWithRequestWorkspace(ws.id, () => collab.workspacePerson('acc_does_not_exist')), null)
    assert.equal(collab.publicMemberProfile(ws.id, ada.id)?.name, 'Ada')
    assert.equal(collab.publicMemberProfile(ws.id, 'acc_does_not_exist'), null)
    assert.equal(runWithRequestWorkspace(ws.id, () => collab.workspaceProfile(ada.id)).fallbackName, 'Ada')
    assert.equal(collab.isSuperAdmin(ada.id), false)
  }
  assert.equal(getSqlCount(), 0)

  // Profile mutations invalidate memberDisplayCache & accountBasicCache immediately
  runWithRequestWorkspace(ws.id, () => collab.saveWorkspaceProfile(ada.id, { name: 'Ada WS' }))
  assert.equal(runWithRequestWorkspace(ws.id, () => collab.workspacePerson(ada.id))?.name, 'Ada WS')
  assert.equal(collab.publicMemberProfile(ws.id, ada.id)?.name, 'Ada WS')

  await collab.saveAccountProfileAsync(outsider.id, { name: 'Outsider Renamed' })
  assert.equal(collab.publicMemberProfile(ws.id, outsider.id)?.name, 'Outsider Renamed')
})

test('upsertPulledWorkspace skips no-op writes when workspace and role are unchanged', () => {
  const { collab, resetSqlCount, getSqlWrites } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada-pull@example.com')

  assert.equal(
    collab.upsertPulledWorkspace({
      accountId: ada.id,
      id: 'ws_remote_1',
      name: 'Cloud One',
      role: 'owner',
      createdAt: 1000,
    }),
    true,
  )

  // Identical sync performs ZERO writes
  resetSqlCount()
  assert.equal(
    collab.upsertPulledWorkspace({
      accountId: ada.id,
      id: 'ws_remote_1',
      name: 'Cloud One',
      role: 'owner',
      createdAt: 1000,
    }),
    false,
  )
  assert.equal(getSqlWrites(), 0)

  // Renaming executes 1 write (only workspaces UPDATE, skips workspace_members since role unchanged)
  resetSqlCount()
  assert.equal(
    collab.upsertPulledWorkspace({
      accountId: ada.id,
      id: 'ws_remote_1',
      name: 'Cloud One Renamed',
      role: 'owner',
      createdAt: 1000,
    }),
    true,
  )
  assert.equal(getSqlWrites(), 1)
})

test('plugin_takedowns cache collapses 52 boot queries to 1 lazy load and updates/invalidates cleanly', () => {
  const { collab, rawDb, resetSqlCount, getSqlCount } = setup()
  collab.setPluginTakedown('bad-plugin', true, {
    reason: 'policy violation',
    byAccountId: 'acc_super',
    now: 1_000,
  })

  // Simulate cold boot: clear in-memory cache so the first lookup lazy-loads all rows once
  collab.clearCaches()
  resetSqlCount()

  // 40 isPluginTakenDown + 12 getPluginTakedown calls (matching desktop boot profile)
  for (let i = 0; i < 40; i += 1) {
    assert.equal(collab.isPluginTakenDown(i % 5 === 0 ? 'bad-plugin' : `plugin-${i}`), i % 5 === 0)
  }
  for (let i = 0; i < 12; i += 1) {
    const info = collab.getPluginTakedown(i === 0 ? 'bad-plugin' : `plugin-${i}`)
    if (i === 0) {
      assert.deepEqual(info, {
        pluginId: 'bad-plugin',
        reason: 'policy violation',
        byAccountId: 'acc_super',
        createdAt: 1_000,
      })
      // Returned object must be a defensive copy so mutating it cannot corrupt cache
      info.reason = 'mutated'
    } else {
      assert.equal(info, null)
    }
  }

  assert.equal(getSqlCount(), 1, '52 takedown lookups must execute only 1 lazy load SQL query')
  assert.equal(collab.getPluginTakedown('bad-plugin')?.reason, 'policy violation')
  const stats = collab.getPluginTakedownCacheStats()
  assert.equal(stats.size, 1)
  assert.equal(stats.misses, 1)
  assert.equal(stats.hits, 52)

  // Write-through takedown & restore reflect immediately with zero read queries
  collab.setPluginTakedown('second-bad', true, {
    reason: 'security',
    byAccountId: 'acc_super',
    now: 2_000,
  })
  resetSqlCount()
  assert.equal(collab.isPluginTakenDown('second-bad'), true)
  assert.equal(collab.getPluginTakedown('second-bad')?.reason, 'security')
  assert.equal(getSqlCount(), 0)
  assert.equal(collab.getPluginTakedownCacheStats().size, 2)

  collab.setPluginTakedown('bad-plugin', false)
  resetSqlCount()
  assert.equal(collab.isPluginTakenDown('bad-plugin'), false)
  assert.equal(collab.getPluginTakedown('bad-plugin'), null)
  assert.equal(getSqlCount(), 0)
  assert.equal(collab.getPluginTakedownCacheStats().size, 1)

  // External DB mutation becomes visible after clearCaches()
  rawDb
    .prepare(
      `INSERT INTO plugin_takedowns (plugin_id, reason, by_account_id, created_at)
       VALUES ('ext-plugin', 'external', 'acc_ext', 3000)`,
    )
    .run()
  collab.clearCaches()
  assert.equal(collab.isPluginTakenDown('ext-plugin'), true)
  assert.equal(collab.getPluginTakedown('ext-plugin')?.reason, 'external')
})

test('workspaceOwnerCache collapses repeated owner_id queries and invalidates on transfer/delete', () => {
  const { collab, resetSqlCount, getSqlCount, getPreparedSqls } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada-owner@example.com')
  const bob = collab.register('Bob', 1_000, 'secret123', 'bob-owner@example.com')
  const ws = collab.createWorkspace(ada.id, 'Owner Space')
  collab.addMember(ada.id, ws.id, bob.id)

  // Simulate cold boot
  collab.clearCaches()
  resetSqlCount()

  for (let i = 0; i < 76; i += 1) {
    assert.equal(collab.workspaceOwnerId(ws.id), ada.id)
  }
  assert.equal(getSqlCount(), 1, '76 workspaceOwnerId calls must execute only 1 SQL query')
  assert.equal(
    getPreparedSqls().filter((s) => s.includes('SELECT owner_id FROM workspaces WHERE id = ?')).length,
    1,
  )
  const stats = collab.getWorkspaceOwnerCacheStats()
  assert.equal(stats.size, 1)
  assert.equal(stats.misses, 1)
  assert.equal(stats.hits, 75)

  // Ownership transfer updates cache immediately
  collab.updateMemberRole(ada.id, ws.id, bob.id, 'owner')
  resetSqlCount()
  assert.equal(collab.workspaceOwnerId(ws.id), bob.id)
  assert.equal(getSqlCount(), 0)

  // Deleting workspace invalidates owner cache cleanly
  collab.deleteWorkspace(bob.id, ws.id, 'Owner Space')
  assert.equal(collab.workspaceOwnerId(ws.id), null)
  assert.throws(() => collab.attach(ws.id, '/pages', 'after-delete'), /工作区不存在/)
})

test('recordPolicyCache eliminates boot-time 76x owner_id + resource_policies N+1 while preserving strict tenant isolation', () => {
  const { collab, rawDb, resetSqlCount, getSqlCount, getSqlWrites, getPreparedSqls } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada-policy@example.com')
  const bob = collab.register('Bob', 1_000, 'secret123', 'bob-policy@example.com')
  const wsA = collab.createWorkspace(ada.id, 'Space A')

  // Simulate cold boot with 76 distinct record attaches in wsA
  collab.clearCaches()
  resetSqlCount()
  for (let i = 0; i < 76; i += 1) {
    collab.attach(wsA.id, '/skills', `skill_${i}`, 2_000)
  }
  const ownerQueries = getPreparedSqls().filter((s) => s.includes('SELECT owner_id FROM workspaces WHERE id = ?')).length
  const crossWsQueries = getPreparedSqls().filter((s) => s.includes('workspace_id != ?')).length
  assert.equal(ownerQueries, 1, '76 attaches must query workspace owner_id only once')
  assert.equal(crossWsQueries, 0, 'single-workspace boot must not run 76 cross-workspace resource_policies scans')

  // Re-attaching the same 76 records hits knownRecordPolicyCache with ZERO SQL reads or writes
  resetSqlCount()
  for (let i = 0; i < 76; i += 1) {
    collab.attach(wsA.id, '/skills', `skill_${i}`, 3_000)
  }
  assert.equal(getSqlCount(), 0, 're-attaching already-known records must execute 0 SQL queries')
  assert.equal(getSqlWrites(), 0)
  const policyStats = collab.getRecordPolicyCacheStats()
  assert.ok(policyStats.size > 0 && policyStats.size <= policyStats.maxSize)
  assert.ok(policyStats.hits >= 150)
  assert.ok(policyStats.misses >= 1)

  // Strict multi-workspace tenant isolation
  const wsB = collab.createWorkspace(bob.id, 'Space B')
  assert.equal(collab.isRecordTakenByOtherWorkspace(wsB.id, '/skills', 'skill_0'), true)
  assert.throws(() => collab.attach(wsB.id, '/skills', 'skill_0', 4_000), /这条记录已经属于另一个空间/)

  // Attaching a new record in wsB immediately invalidates wsA's view of that record
  assert.equal(collab.isRecordTakenByOtherWorkspace(wsA.id, '/skills', 'skill_b_only'), false)
  collab.attach(wsB.id, '/skills', 'skill_b_only', 4_100)
  assert.equal(collab.isRecordTakenByOtherWorkspace(wsA.id, '/skills', 'skill_b_only'), true)
  assert.throws(() => collab.attach(wsA.id, '/skills', 'skill_b_only', 4_200), /这条记录已经属于另一个空间/)

  // Detaching from wsB immediately frees the record for wsA
  collab.detachRecord(wsB.id, '/skills', 'skill_b_only')
  assert.equal(collab.isRecordTakenByOtherWorkspace(wsA.id, '/skills', 'skill_b_only'), false)
  collab.attach(wsA.id, '/skills', 'skill_b_only', 4_300)

  // Collection-level fast path in multi-workspace mode: wsB has no /pages yet
  for (let i = 0; i < 20; i += 1) {
    collab.attach(wsA.id, '/pages', `page_${i}`, 4_400)
  }
  resetSqlCount()
  for (let i = 0; i < 20; i += 1) {
    assert.equal(collab.isRecordTakenByOtherWorkspace(wsA.id, '/pages', `page_check_${i}`), false)
  }
  assert.equal(getSqlCount(), 0, 'collection with no other-workspace policies must stay 0 SQL on repeat checks')
  // Once wsB attaches a /pages record, wsA immediately sees it
  collab.attach(wsB.id, '/pages', 'page_from_b', 4_500)
  assert.equal(collab.isRecordTakenByOtherWorkspace(wsA.id, '/pages', 'page_from_b'), true)

  // Rollback inside authorization.runBatch clears optimistic policy cache so retry inserts into DB
  assert.throws(() => {
    collab.authorization.runBatch(() => {
      collab.attach(wsA.id, '/pages', 'rolled_back_page', 4_600)
      throw new Error('boom')
    })
  }, /boom/)
  const afterRollback = rawDb
    .prepare(`SELECT 1 FROM resource_policies WHERE workspace_id = ? AND collection = '/pages' AND record_id = 'rolled_back_page'`)
    .get(wsA.id)
  assert.equal(afterRollback, undefined)
  collab.attach(wsA.id, '/pages', 'rolled_back_page', 4_700)
  const afterRetry = rawDb
    .prepare(`SELECT 1 FROM resource_policies WHERE workspace_id = ? AND collection = '/pages' AND record_id = 'rolled_back_page'`)
    .get(wsA.id)
  assert.ok(afterRetry, 'retry after batch rollback must persist resource_policies row')
})

test('all CollabStore caches track hits and misses accurately in get*CacheStats()', () => {
  const { collab } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada-stats@example.com')
  const ws = collab.createWorkspace(ada.id, 'Stats Space')
  const ses = collab.openSession(ada.id, 'desktop', null, 1_000)
  collab.setActive(ada.id, ws.id)
  collab.clearCaches()

  // Warm + hit each cache once
  assert.equal(collab.accountByToken(ses.token, 1_100)?.id, ada.id)
  assert.equal(collab.accountByToken(ses.token, 1_200)?.id, ada.id)
  assert.equal(collab.memberRole(ada.id, ws.id), 'owner')
  assert.equal(collab.memberRole(ada.id, ws.id), 'owner')
  assert.equal(collab.publicMemberProfile(ws.id, ada.id)?.name, 'Ada')
  assert.equal(collab.publicMemberProfile(ws.id, ada.id)?.name, 'Ada')
  assert.equal(collab.isSuperAdmin(ada.id), false)
  assert.equal(collab.isSuperAdmin(ada.id), false)
  assert.equal(collab.homeWorkspaceId(), null)
  assert.equal(collab.homeWorkspaceId(), null)
  assert.equal(collab.accountActiveWorkspace(ada.id), ws.id)
  assert.equal(collab.accountActiveWorkspace(ada.id), ws.id)
  assert.equal(collab.isPluginTakenDown('demo-plugin'), false)
  assert.equal(collab.isPluginTakenDown('demo-plugin'), false)
  assert.equal(collab.workspaceOwnerId(ws.id), ada.id)
  assert.equal(collab.workspaceOwnerId(ws.id), ada.id)
  assert.equal(collab.isRecordTakenByOtherWorkspace(ws.id, '/pages', 'p1'), false)
  assert.equal(collab.isRecordTakenByOtherWorkspace(ws.id, '/pages', 'p1'), false)

  const allStats = [
    ['tokenAuthCache', collab.getTokenAuthCacheStats()],
    ['memberRoleCache', collab.getMemberRoleCacheStats()],
    ['memberDisplayCache', collab.getMemberDisplayCacheStats()],
    ['accountBasicCache', collab.getAccountBasicCacheStats()],
    ['stateValueCache', collab.getStateValueCacheStats()],
    ['activeWorkspaceCache', collab.getActiveWorkspaceCacheStats()],
    ['pluginTakedownCache', collab.getPluginTakedownCacheStats()],
    ['workspaceOwnerCache', collab.getWorkspaceOwnerCacheStats()],
    ['recordPolicyCache', collab.getRecordPolicyCacheStats()],
  ] as const

  for (const [name, stat] of allStats) {
    assert.ok(stat.maxSize > 0, `${name}.maxSize must be positive`)
    assert.ok(stat.hits >= 1, `${name}.hits expected >= 1, got ${stat.hits}`)
    assert.ok(stat.misses >= 1, `${name}.misses expected >= 1, got ${stat.misses}`)
    assert.ok(stat.size <= stat.maxSize, `${name}.size must not exceed maxSize`)
  }
})

test('AuthorizationService membershipCache and policyCache eliminate non-scan workspace_members & resource_policies N+1 and invalidate on every mutation', () => {
  const { collab, resetSqlCount, getExecutedSqls } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada-authz-cache@example.com')
  const bob = collab.register('Bob', 1_000, 'secret123', 'bob-authz-cache@example.com')
  const ext = collab.register('Ext', 1_000, 'secret123', 'ext-authz-cache@example.com')
  const wsA = collab.createWorkspace(ada.id, 'Authz Space A')
  const wsB = collab.createWorkspace(ada.id, 'Authz Space B')
  collab.addMember(ada.id, wsA.id, bob.id)

  const auth = collab.authorization
  const actor = (accountId: string, workspaceId = wsA.id) => ({
    type: 'account' as const,
    accountId,
    workspaceId,
  })
  const page = (recordId: string, workspaceId = wsA.id) => ({
    type: 'record' as const,
    workspaceId,
    collection: '/pages',
    recordId,
  })

  for (let i = 0; i < 40; i += 1) {
    auth.attach(actor(ada.id, wsA.id), page(`p_${i}`, wsA.id), { accessMode: i % 2 === 0 ? 'members' : 'private' })
  }
  auth.attach(actor(ada.id, wsB.id), page('p_wsb', wsB.id), { accessMode: 'members' })

  // Cold fill outside preloadCollection (no active CollectionScan)
  collab.clearCaches()
  for (let i = 0; i < 40; i += 1) {
    assert.equal(auth.authorize(actor(bob.id, wsA.id), 'resource:read', page(`p_${i}`, wsA.id)).allowed, i % 2 === 0)
  }
  // Negative policy lookup (unattached record) is also cached
  assert.equal(auth.effectiveAccessMode(page('p_unattached', wsA.id)), 'private')
  assert.equal(auth.authorize(actor(ada.id, wsB.id), 'resource:read', page('p_wsb', wsB.id)).allowed, true)

  // Warm 200 non-scan authorization checks execute ZERO workspace_members / resource_policies SQL queries
  resetSqlCount()
  for (let round = 0; round < 5; round += 1) {
    for (let i = 0; i < 40; i += 1) {
      assert.equal(auth.authorize(actor(bob.id, wsA.id), 'resource:read', page(`p_${i}`, wsA.id)).allowed, i % 2 === 0)
    }
    assert.equal(auth.membershipKind(bob.id, wsA.id), 'member')
    assert.equal(auth.effectiveAccessMode(page('p_unattached', wsA.id)), 'private')
  }
  assert.equal(
    getExecutedSqls().some((sql) => sql.includes('workspace_members') || sql.includes('resource_policies')),
    false,
    'warm AuthorizationService checks must not hit workspace_members or resource_policies SQL',
  )
  assert.ok(collab.getAuthzMembershipCacheStats().hits >= 200)
  assert.ok(collab.getAuthzPolicyCacheStats().hits >= 200)

  // 1. setAccessMode invalidates policyCache immediately
  auth.setAccessMode(actor(ada.id, wsA.id), page('p_1', wsA.id), 'members', 'viewer')
  assert.equal(auth.authorize(actor(bob.id, wsA.id), 'resource:read', page('p_1', wsA.id)).allowed, true)
  assert.equal(auth.authorize(actor(bob.id, wsA.id), 'resource:update', page('p_1', wsA.id)).allowed, false)

  // 2. Attaching a previously-negative record invalidates negative policyCache entry immediately
  auth.attach(actor(ada.id, wsA.id), page('p_unattached', wsA.id), { accessMode: 'members' })
  assert.equal(auth.effectiveAccessMode(page('p_unattached', wsA.id)), 'members')

  // 3. Member role changes, external share, and member removal invalidate membershipCache immediately
  collab.updateMemberRole(ada.id, wsA.id, bob.id, 'viewer')
  assert.equal(auth.authorize(actor(bob.id, wsA.id), 'resource:update', page('p_0', wsA.id)).allowed, false)

  assert.equal(auth.authorize(actor(ext.id, wsA.id), 'resource:read', page('p_0', wsA.id)).allowed, false)
  runWithAccount(ada.id, () =>
    runWithRequestWorkspace(wsA.id, () => {
      collab.shareWithEmail(ada.id, '/pages', 'p_3', ext.email, 'viewer', 'external')
    }),
  )
  assert.equal(auth.membershipKind(ext.id, wsA.id), 'external')
  assert.equal(auth.authorize(actor(ext.id, wsA.id), 'resource:read', page('p_3', wsA.id)).allowed, true)

  // 4. Scoped workspace invalidation on wsA preserves wsB policy & membership caches
  auth.invalidateWorkspace(wsA.id)
  resetSqlCount()
  assert.equal(auth.authorize(actor(ada.id, wsB.id), 'resource:read', page('p_wsb', wsB.id)).allowed, true)
  assert.equal(
    getExecutedSqls().some((sql) => sql.includes('workspace_members') || sql.includes('resource_policies')),
    false,
    'wsB AuthorizationService caches must remain warm when wsA is invalidated',
  )
})

test('PluginStore caches plugin_public_releases and plugin_user_installs to eliminate /plugins list N+1 and invalidates on mutations', () => {
  const { collab, resetSqlCount, getExecutedSqls } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada-plugins@example.com')
  const reviewer = collab.register('Reviewer', 1_000, 'secret123', 'rev-plugins@example.com')
  const ws = collab.createWorkspace(ada.id, 'Plugin Perf Space')

  // Seed 2 approved public plugins + 3 user installs
  const sub1 = collab.submitPublicPlugin(
    {
      pluginId: 'pub-alpha',
      versionHash: 'abcdef123456',
      versionLabel: '1.0.0',
      workspaceId: ws.id,
      submittedBy: ada.id,
      manifest: { id: 'pub-alpha', version: '1.0.0' },
    },
    1_100,
  )
  collab.reviewPublicPluginSubmission(sub1.id, { approve: true, reviewerId: reviewer.id }, 1_200)
  const sub2 = collab.submitPublicPlugin(
    {
      pluginId: 'pub-beta',
      versionHash: '123456abcdef',
      versionLabel: '2.0.0',
      workspaceId: ws.id,
      submittedBy: ada.id,
      manifest: { id: 'pub-beta', version: '2.0.0' },
    },
    1_300,
  )
  collab.reviewPublicPluginSubmission(sub2.id, { approve: true, reviewerId: reviewer.id }, 1_400)

  for (const pid of ['inst-one', 'inst-two', 'pub-alpha']) {
    collab.setUserPluginInstall(
      ada.id,
      ws.id,
      pid,
      { versionHash: 'abcdef123456', versionLabel: '1.0.0', manifest: { id: pid }, enabled: true },
      1_500,
    )
  }

  // Simulate cold boot before /api/db/list & /api/db/grouped-list on /plugins
  collab.clearCaches()
  resetSqlCount()

  const pluginIds = [
    'pub-alpha',
    'pub-beta',
    'inst-one',
    'inst-two',
    ...Array.from({ length: 36 }, (_, idx) => `local-plugin-${idx}`),
  ]
  // Simulate 86x listPublicPluginReleases + 62x isPublicPlugin + 74x user install checks
  for (let round = 0; round < 2; round += 1) {
    for (const pid of pluginIds) {
      const releases = collab.listPublicPluginReleases(pid)
      if (pid === 'pub-alpha') {
        assert.equal(releases.length, 1)
        // Defensive copy check
        releases[0]!.manifest.corrupted = true
      }
      assert.equal(collab.isPublicPlugin(pid), pid === 'pub-alpha' || pid === 'pub-beta')
      const install = collab.getUserPluginInstall(ada.id, ws.id, pid)
      if (pid === 'inst-one') {
        assert.equal(install?.enabled, true)
        install!.manifest.corrupted = true
      }
      assert.equal(
        collab.hasUserPluginInstall(ada.id, ws.id, pid),
        pid === 'inst-one' || pid === 'inst-two' || pid === 'pub-alpha',
      )
    }
  }

  const releaseQueries = getExecutedSqls().filter((s) => s.includes('FROM plugin_public_releases')).length
  const installQueries = getExecutedSqls().filter((s) => s.includes('FROM plugin_user_installs')).length
  assert.equal(releaseQueries, 1, '160+ public release checks must collapse into 1 SQL query')
  assert.equal(installQueries, 1, '160+ user install checks for tenant must collapse into 1 SQL query')
  assert.equal(collab.listPublicPluginReleases('pub-alpha')[0]?.manifest.corrupted, undefined)
  assert.equal(collab.getUserPluginInstall(ada.id, ws.id, 'inst-one')?.manifest.corrupted, undefined)

  // Warm repeat executes ZERO SQL queries
  resetSqlCount()
  for (const pid of pluginIds) {
    collab.listPublicPluginReleases(pid)
    collab.isPublicPlugin(pid)
    collab.hasUserPluginInstall(ada.id, ws.id, pid)
    collab.pinnedPluginVersion(ada.id, ws.id, pid)
  }
  assert.equal(
    getExecutedSqls().some((s) => s.includes('plugin_public_releases') || s.includes('plugin_user_installs')),
    false,
  )

  // Mutations invalidate accurately: disable/uninstall/revoke/takedown
  collab.setUserPluginInstallEnabled(ada.id, ws.id, 'inst-one', false, 2_000)
  assert.equal(collab.getUserPluginInstall(ada.id, ws.id, 'inst-one')?.enabled, false)

  collab.removeUserPluginInstall(ada.id, ws.id, 'inst-two')
  assert.equal(collab.hasUserPluginInstall(ada.id, ws.id, 'inst-two'), false)

  collab.revokePublicPlugin('pub-beta', undefined, reviewer.id, 2_100)
  assert.equal(collab.isPublicPlugin('pub-beta'), false)
  assert.equal(collab.listPublicPluginReleases('pub-beta').length, 0)

  collab.setPluginTakedown('pub-alpha', true, { reason: 'audit', byAccountId: reviewer.id, now: 2_200 })
  assert.equal(collab.isPublicPlugin('pub-alpha'), false)
  assert.equal(collab.hasUserPluginInstall(ada.id, ws.id, 'pub-alpha'), false)
  assert.equal(collab.getUserPluginInstall(ada.id, ws.id, 'pub-alpha')?.enabled, false)
})

test('AuthorizationService lazy CollectionScan executes zero SQL when preloadCollection wraps cache hits or empty slices', () => {
  const { collab, resetSqlCount, getExecutedSqls } = setup()
  const ada = collab.register('Ada', 1_000, 'secret123', 'ada-lazy-scan@example.com')
  const bob = collab.register('Bob', 1_000, 'secret123', 'bob-lazy-scan@example.com')
  const ws = collab.createWorkspace(ada.id, 'Lazy Scan Space')
  collab.addMember(ada.id, ws.id, bob.id)

  const auth = collab.authorization
  const actor = (accountId: string) => ({ type: 'account' as const, accountId, workspaceId: ws.id })
  const page = (recordId: string) => ({ type: 'record' as const, workspaceId: ws.id, collection: '/pages', recordId })
  auth.attach(actor(ada.id), page('p1'), { accessMode: 'members' })

  // 1. Unused preload/release pairs (e.g. warm visibleCache or empty collection) execute 0 SQL
  resetSqlCount()
  for (let i = 0; i < 20; i += 1) {
    auth.preloadCollection(ws.id, `/col-${i}`, bob.id)
    auth.releaseCollection(ws.id, `/col-${i}`, bob.id)
  }
  assert.equal(
    getExecutedSqls().some((s) => s.includes('resource_policies') || s.includes('record_grants')),
    false,
    'unused preloadCollection + releaseCollection must execute 0 SQL queries',
  )

  // 2. Active preload hydrates once on first authorize() and reuses across nested preloads
  resetSqlCount()
  auth.preloadCollection(ws.id, '/pages', bob.id)
  auth.preloadCollection(ws.id, '/pages', bob.id)
  try {
    assert.equal(auth.authorize(actor(bob.id), 'resource:read', page('p1')).allowed, true)
    assert.equal(auth.authorize(actor(bob.id), 'resource:update', page('p1')).allowed, true)
  } finally {
    auth.releaseCollection(ws.id, '/pages', bob.id)
    auth.releaseCollection(ws.id, '/pages', bob.id)
  }
  const policyScans = getExecutedSqls().filter((s) => s.includes('FROM resource_policies WHERE workspace_id = ? AND collection = ?')).length
  assert.equal(policyScans, 1, 'nested preloads with multiple authorize calls must scan resource_policies once')
})
