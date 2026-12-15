import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { CollabStore } from './store.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('CollabStore async auth methods register, login, and changePassword without sync scrypt blocking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-async-auth-'))
  dirs.push(dir)
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  const store = new CollabStore(driver)
  try {
    const acc = await store.registerAsync('Alice', Date.now(), 'password123', 'alice@example.com')
    assert.equal(acc.email, 'alice@example.com')

    const logged = await store.loginAsync('alice@example.com', 'password123', 'test-agent')
    assert.equal(logged.id, acc.id)
    assert.ok(logged.token)

    await assert.rejects(() => store.loginAsync('alice@example.com', 'wrong-pass'), /密码不正确/)

    const changed = await store.changePasswordAsync(acc.id, 'password123', 'newpass456', logged.token)
    assert.deepEqual(changed, { ok: true })

    await assert.rejects(() => store.loginAsync('alice@example.com', 'password123'), /密码不正确/)
    const relogged = await store.loginAsync('alice@example.com', 'newpass456', 'test-agent')
    assert.equal(relogged.id, acc.id)
  } finally {
    await driver.close()
  }
})

test('accounts.password_recall never stores plaintext passwords and scrubs legacy values on store open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-password-recall-'))
  dirs.push(dir)
  const dbPath = join(dir, 'biu.sqlite')
  const driver = new SqliteAsyncDriver({ path: dbPath })
  const readRecall = async (accountId: string) =>
    (await driver.queryOne<{ password_recall: string }>('SELECT password_recall FROM accounts WHERE id = ?', [accountId]))
      ?.password_recall

  try {
    const store = new CollabStore(driver)

    const alice = await store.registerAsync('Alice', Date.now(), 'aliceSecret1', 'alice@example.com')
    assert.equal(await readRecall(alice.id), '')
    const aliceLogin = await store.loginAsync('alice@example.com', 'aliceSecret1', 'web')
    assert.equal(await readRecall(alice.id), '')
    await store.changePasswordAsync(alice.id, 'aliceSecret1', 'aliceSecret2', aliceLogin.token)
    assert.equal(await readRecall(alice.id), '')

    const bob = await store.registerAsync('Bob', Date.now(), 'bobSecret1', 'bob@example.com')
    assert.equal(await readRecall(bob.id), '')
    const bobLogin = await store.loginAsync('bob@example.com', 'bobSecret1', 'web')
    assert.equal(await readRecall(bob.id), '')
    await store.changePasswordAsync(bob.id, 'bobSecret1', 'bobSecret2', bobLogin.token)
    assert.equal(await readRecall(bob.id), '')
  } finally {
    await driver.close()
  }
})
