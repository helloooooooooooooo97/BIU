import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { openAndMigrateBiu, runWithRequestWorkspace } from '@biu/host-plugin-loader/data-dir'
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
  const countedDb = new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql)
          return new Proxy(stmt, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === 'get' || sProp === 'all' || sProp === 'run') {
                return (...args: unknown[]) => {
                  sqlExecs += 1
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
    },
    getSqlCount: () => sqlExecs,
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
  const { collab, resetSqlCount, getSqlCount } = setup()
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
})
