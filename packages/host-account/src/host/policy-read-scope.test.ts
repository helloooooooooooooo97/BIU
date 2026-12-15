import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { TOKEN_AUTH_CACHE_TTL_MS } from './store-core.ts'
import { CollabStore } from './store.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-policy-scope-'))
  dirs.push(dir)
  const sqlitePath = join(dir, 'biu.sqlite')
  const rawDb = openAndMigrateBiu(sqlitePath)
  const execLog: string[] = []
  const executed: string[] = []
  const counted = new Proxy(rawDb, {
    get(target, prop) {
      if (prop === 'exec') {
        return (sql: string) => {
          execLog.push(sql.trim())
          return target.exec(sql)
        }
      }
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql)
          return new Proxy(stmt, {
            get(sTarget, sProp) {
              if (sProp === 'get' || sProp === 'all' || sProp === 'run') {
                return (...args: unknown[]) => {
                  executed.push(sql)
                  return (sTarget[sProp] as (...a: unknown[]) => unknown)(...args)
                }
              }
              const val = Reflect.get(sTarget, sProp, sTarget)
              return typeof val === 'function' ? val.bind(sTarget) : val
            },
          })
        }
      }
      const val = Reflect.get(target, prop, target)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  const driver = new SqliteAsyncDriver({ db: counted, path: sqlitePath, ownsDb: false, migrate: false })
  const collab = new CollabStore(driver)
  return {
    collab,
    driver,
    rawDb,
    execLog,
    executed,
    reset: () => {
      execLog.length = 0
      executed.length = 0
    },
    close: async () => {
      await driver.close()
      rawDb.close()
    },
  }
}

const POLICY_SCAN = 'FROM resource_policies\n       WHERE workspace_id = ? AND collection = ?'

test('runWithPolicyReadScope collapses repeated collection policy scans and invalidates on local writes', async () => {
  const { collab, executed, reset, close } = setup()
  try {
    const ada = await collab.registerAsync('Ada', 1_000, 'secret123', 'ada-scope@example.com')
    const ws = await collab.createWorkspaceAsync(ada.id, 'Scope WS')
    for (let i = 0; i < 10; i += 1) {
      await collab.attachAsAsync(ws.id, '/views', `pages::v_${i}`, ada.id, { accessMode: i % 2 ? 'private' : 'members' })
    }

    // Outside a scope every call re-scans (existing behaviour preserved).
    reset()
    await collab.collectionOwnershipAsync(ws.id, '/views')
    await collab.collectionOwnershipAsync(ws.id, '/views')
    assert.equal(executed.filter((s) => s.includes(POLICY_SCAN)).length, 2)

    // Inside an async scope (e.g. boot:plugins) 50 calls scan once.
    reset()
    await collab.runWithPolicyReadScope(async () => {
      for (let i = 0; i < 25; i += 1) {
        assert.equal((await collab.collectionOwnershipAsync(ws.id, '/views')).get('pages::v_0'), 'workspace')
        await Promise.resolve()
        await collab.collectionExternalCollaboratorsAsync(ws.id, '/views')
      }
      assert.equal(executed.filter((s) => s.includes(POLICY_SCAN)).length, 1, '50 scoped calls must scan once')

      // Existing rows: attachAsAsync skips the INSERT entirely (no write statement executed).
      collab.clearCaches()
      await collab.collectionOwnershipAsync(ws.id, '/views')
      reset()
      await collab.attachAsAsync(ws.id, '/views', 'pages::v_3', ada.id, { accessMode: 'private' })
      assert.equal(executed.filter((s) => s.includes('INSERT INTO resource_policies')).length, 0)

      // New row: inserted, and the scoped cache is invalidated so the next read sees it.
      await collab.attachAsAsync(ws.id, '/views', 'pages::v_new', ada.id, { accessMode: 'members' })
      assert.equal((await collab.collectionOwnershipAsync(ws.id, '/views')).get('pages::v_new'), 'workspace')

      // Access-mode change (local write) also invalidates the scoped cache immediately.
      await runWithAccount(ada.id, () =>
        runWithRequestWorkspace(ws.id, () => collab.setRecordAccessModeAsync(ada.id, '/views', 'pages::v_new', 'private')),
      )
      assert.equal((await collab.collectionOwnershipAsync(ws.id, '/views')).get('pages::v_new'), 'personal')
    })

    // Scope is released after the async function settles.
    reset()
    await collab.collectionOwnershipAsync(ws.id, '/views')
    await collab.collectionOwnershipAsync(ws.id, '/views')
    assert.equal(executed.filter((s) => s.includes(POLICY_SCAN)).length, 2)
  } finally {
    await close()
  }
})

test('async resources created inside a released scope never read or populate the stale scope cache', async () => {
  const { collab, rawDb, executed, reset, close } = setup()
  try {
    const ada = await collab.registerAsync('Ada', 1_000, 'secret123', 'ada-closed-scope@example.com')
    const ws = await collab.createWorkspaceAsync(ada.id, 'Closed Scope WS')
    await collab.attachAsAsync(ws.id, '/views', 'pages::v_a', ada.id, { accessMode: 'members' })

    // Long-lived callbacks (timers / listeners) created during boot inherit the AsyncLocalStorage store.
    let captured: (() => Promise<Map<string, string>>) | null = null
    let timerResult: Promise<Map<string, string>> | null = null
    await collab.runWithPolicyReadScope(async () => {
      assert.equal((await collab.collectionOwnershipAsync(ws.id, '/views')).get('pages::v_a'), 'workspace')
      captured = () => collab.collectionOwnershipAsync(ws.id, '/views')
      timerResult = new Promise((resolve, reject) => {
        setTimeout(() => {
          collab.collectionOwnershipAsync(ws.id, '/views').then(resolve, reject)
        }, 20)
      })
    })

    // Another node writes resource_policies directly (no local invalidation hook fires).
    rawDb
      .prepare(
        `INSERT INTO resource_policies
          (workspace_id, collection, record_id, owner_account_id, access_mode, member_default_role,
           parent_collection, parent_record_id, created_by, created_at)
         VALUES (?, '/views', 'pages::v_remote', ?, 'members', 'editor', '', '', ?, 2000)`,
      )
      .run(ws.id, ada.id, ada.id)

    reset()
    assert.equal((await captured!()).get('pages::v_remote'), 'workspace', 'closure after release must see fresh rows')
    assert.equal((await captured!()).get('pages::v_remote'), 'workspace')
    assert.equal(
      executed.filter((s) => s.includes(POLICY_SCAN)).length,
      2,
      'released scope must not memoize: every call re-reads resource_policies',
    )
    assert.equal((await timerResult!).get('pages::v_remote'), 'workspace', 'timer created in scope sees fresh rows')
  } finally {
    await close()
  }
})

test('attachAsync of an already-attached record skips writes and invalidation; new attach uses one transaction', async () => {
  const { collab, execLog, executed, reset, close } = setup()
  try {
    const ada = await collab.registerAsync('Ada', 1_000, 'secret123', 'ada-attach-tx@example.com')
    const ws = await collab.createWorkspaceAsync(ada.id, 'Attach WS')
    const scopes: unknown[] = []
    collab.authorization.onInvalidate((scope) => scopes.push(scope))

    reset()
    await collab.attachAsAsync(ws.id, '/pages', 'p1', ada.id, { accessMode: 'private' })
    assert.equal(execLog.filter((s) => s === 'BEGIN IMMEDIATE').length, 1, 'policy + owner grant share one transaction')
    assert.equal(execLog.filter((s) => s === 'COMMIT').length, 1)
    assert.equal(scopes.length, 1)

    // Cold caches: the duplicate attach hits ON CONFLICT DO NOTHING and must not broadcast invalidation.
    collab.clearCaches()
    scopes.length = 0
    reset()
    await collab.attachAsAsync(ws.id, '/pages', 'p1', ada.id, { accessMode: 'private' })
    assert.equal(scopes.length, 0, 'unchanged existing policy row must not invalidate caches')
    assert.equal(executed.filter((s) => s.includes('INSERT INTO record_grants')).length, 0)

    // Now known: repeat attach executes zero SQL.
    reset()
    await collab.attachAsAsync(ws.id, '/pages', 'p1', ada.id, { accessMode: 'private' })
    assert.equal(executed.length, 0)

    // runPolicyBatchAsync folds many attaches into a single transaction.
    reset()
    await collab.runPolicyBatchAsync(async () => {
      for (let i = 0; i < 20; i += 1) await collab.attachAsAsync(ws.id, '/pages', `b_${i}`, ada.id)
    })
    assert.equal(execLog.filter((s) => s === 'BEGIN IMMEDIATE').length, 1)
  } finally {
    await close()
  }
})

test('tokenAuthCache TTL keeps desktop sessions warm while explicit revocation still evicts immediately', async () => {
  assert.ok(TOKEN_AUTH_CACHE_TTL_MS >= 30_000)
  const { collab, executed, reset, close } = setup()
  try {
    const ada = await collab.registerAsync('Ada', 1_000, 'secret123', 'ada-ttl@example.com')
    const ses = await collab.openSessionAsync(ada.id, 'desktop', null, 1_000)
    assert.equal((await collab.accountByTokenAsync(ses.token, 2_000))?.id, ada.id)
    reset()
    // A desktop client polling every ~10s stays on the hot cache for the full TTL window.
    for (let t = 12_000; t < 2_000 + TOKEN_AUTH_CACHE_TTL_MS; t += 10_000) {
      assert.equal((await collab.accountByTokenAsync(ses.token, t))?.id, ada.id)
    }
    assert.equal(executed.filter((s) => s.includes('FROM auth_sessions')).length, 0)
    await collab.revokeSessionAsync(ses.token, 30_000)
    assert.equal(await collab.accountByTokenAsync(ses.token, 30_001), null)
  } finally {
    await close()
  }
})
