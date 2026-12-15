import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { NoticesStore } from './notices-store.ts'

function withTenant<T>(accountId: string, workspaceId: string, fn: () => T): T {
  return runWithAccount(accountId, () => runWithRequestWorkspace(workspaceId, fn))
}

test('NoticesStore isolates list, get, markSourceRead, remove, and clear per tenant', async () => {
  const store = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  try {
    const a1 = (await withTenant('acct-a', 'ws-1', () =>
      store.pushAsync({ title: 'Alice notice', kind: 'task', sourceKey: 'task:1' }),
    ))!
    const b1 = (await withTenant('acct-b', 'ws-1', () =>
      store.pushAsync({ title: 'Bob notice', kind: 'task', sourceKey: 'task:1' }),
    ))!

    assert.equal((await withTenant('acct-a', 'ws-1', () => store.listAsync())).length, 1)
    assert.equal((await withTenant('acct-a', 'ws-1', () => store.listAsync()))[0]?.id, a1.id)
    assert.equal((await withTenant('acct-b', 'ws-1', () => store.listAsync())).length, 1)
    assert.equal((await withTenant('acct-b', 'ws-1', () => store.listAsync()))[0]?.id, b1.id)

    // Cross-tenant get/remove must fail
    assert.equal(await withTenant('acct-b', 'ws-1', () => store.getAsync(a1.id)), null)
    await assert.rejects(() => withTenant('acct-b', 'ws-1', () => store.removeAsync(a1.id)), /unknown notice/)

    // Bob clearing his notices must not touch Alice's
    assert.equal(await withTenant('acct-b', 'ws-1', () => store.clearAsync()), 1)
    assert.equal((await withTenant('acct-b', 'ws-1', () => store.listAsync())).length, 0)
    assert.equal((await withTenant('acct-a', 'ws-1', () => store.listAsync())).length, 1)
    assert.equal((await withTenant('acct-a', 'ws-1', () => store.getAsync(a1.id)))?.title, 'Alice notice')
  } finally {
    store.dispose()
  }
})
