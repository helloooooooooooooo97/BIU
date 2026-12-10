import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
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
    },
    getSqlCount: () => sqlExecs,
    getSqlWrites: () => sqlWrites,
    getExecLog: () => execLog,
    getPreparedSqls: () => preparedSqls,
  }
}

test('presence pulse and read run purely in memory with zero SQLite writes or hot-path reads', () => {
  const { collab, rawDb, resetSqlCount, getSqlCount } = setup()
  const ada = collab.register('Ada')
  const bob = collab.register('Bob')
  const ws = collab.createWorkspace(ada.id, 'Team')
  collab.addMember(ada.id, ws.id, bob.id)

  // First heartbeat warms membership + display caches
  const first = collab.pulse(ada.id, ws.id, '/pages', 'p1', 10_000)
  assert.equal(first.name, 'Ada')
  collab.pulse(bob.id, ws.id, '/pages', 'p1', 10_500)

  // Verify zero rows were written to SQLite presence table
  const dbRows = rawDb.prepare('SELECT COUNT(*) AS n FROM presence').get() as { n: number }
  assert.equal(dbRows.n, 0)

  // Steady-state heartbeats and reads hit zero SQLite queries
  resetSqlCount()
  collab.pulse(ada.id, ws.id, '/pages', 'p2', 12_000)
  const list = collab.presence(bob.id, ws.id, 12_000)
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
  const renamed = collab.presence(ada.id, ws.id, 12_000)
  assert.equal(renamed.find((r) => r.accountId === bob.id)?.name, 'Bob-WS')

  // Removing a member clears their presence entry immediately
  collab.removeMember(ada.id, ws.id, bob.id)
  const afterRemove = collab.presence(ada.id, ws.id, 12_000)
  assert.deepEqual(afterRemove.map((r) => r.accountId), [ada.id])

  // Stale heartbeats expire accurately
  assert.equal(collab.presence(ada.id, ws.id, 12_000 + PRESENCE_STALE_MS + 1).length, 0)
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

test('accountByToken caches hot auth lookups and immediately invalidates on revoke, password change, or profile edit', () => {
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
  collab.saveAccountProfile(ada.id, { name: 'Ada Lovelace' })
  assert.equal(collab.accountByToken(s1.token, 2_100)?.name, 'Ada Lovelace')

  // Revoking session by token invalidates immediately
  collab.revokeSession(s1.token, 2_200)
  assert.equal(collab.accountByToken(s1.token, 2_300), null)

  // Warm s2, then revoke by sessionId -> invalidates immediately
  assert.equal(collab.accountByToken(s2.token, 2_400)?.id, ada.id)
  collab.revokeSessionById(ada.id, s2.id, 2_500)
  assert.equal(collab.accountByToken(s2.token, 2_600), null)

  // Password change keeps current token and invalidates other cached tokens
  const s3 = collab.openSession(ada.id, 'keep', null, 3_000)
  const s4 = collab.openSession(ada.id, 'drop', null, 3_000)
  assert.equal(collab.accountByToken(s3.token, 3_100)?.id, ada.id)
  assert.equal(collab.accountByToken(s4.token, 3_100)?.id, ada.id)
  collab.changePassword(ada.id, 'secret123', 'newsecret123', s3.token, 3_200)
  assert.equal(collab.accountByToken(s3.token, 3_300)?.id, ada.id)
  assert.equal(collab.accountByToken(s4.token, 3_300), null)
})

test('200-collaborator steady-state auth + membership + presence workload completes with zero SQL writes in <50ms', () => {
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
    collab.pulse(u.id, ws.id, '/pages', 'home', 10_100)
  }

  // Measure steady-state round for all 200 users
  resetSqlCount()
  const t0 = performance.now()
  for (const u of users) {
    assert.equal(collab.accountByToken(u.token, 11_000)?.id, u.id)
    assert.equal(collab.isMember(u.id, ws.id), true)
    collab.pulse(u.id, ws.id, '/pages', 'home', 11_000)
  }
  const present = collab.presence(owner.id, ws.id, 11_000)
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

test('workspacePerson, publicMemberProfile, workspaceProfile, and isSuperAdmin use memberDisplayCache & accountBasicCache including negative caching', () => {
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

  collab.saveAccountProfile(outsider.id, { name: 'Outsider Renamed' })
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
