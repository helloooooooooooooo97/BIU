import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { openAndMigrateBiu } from '@biu/host-plugin-loader/data-dir'
import { CollabStore } from './store.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('CollabStore async auth methods register, login, and changePassword without sync scrypt blocking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-async-auth-'))
  dirs.push(dir)
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const store = new CollabStore(db)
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
    db.close()
  }
})

test('accounts.password_recall never stores plaintext passwords and scrubs legacy values on store open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-password-recall-'))
  dirs.push(dir)
  const dbPath = join(dir, 'biu.sqlite')
  const db = openAndMigrateBiu(dbPath)
  const readRecall = (accountId: string) =>
    (db.prepare('SELECT password_recall FROM accounts WHERE id = ?').get(accountId) as { password_recall: string } | undefined)
      ?.password_recall

  try {
    const store = new CollabStore(db)

    // 1. Async flow: registerAsync -> loginAsync -> changePasswordAsync
    const alice = await store.registerAsync('Alice', Date.now(), 'aliceSecret1', 'alice@example.com')
    assert.equal(readRecall(alice.id), '')
    const aliceLogin = await store.loginAsync('alice@example.com', 'aliceSecret1', 'web')
    assert.equal(readRecall(alice.id), '')
    await store.changePasswordAsync(alice.id, 'aliceSecret1', 'aliceSecret2', aliceLogin.token)
    assert.equal(readRecall(alice.id), '')

    // 2. Sync flow: register -> login -> changePassword -> rememberPassword
    const bob = store.register('Bob', Date.now(), 'bobSecret1', 'bob@example.com')
    assert.equal(readRecall(bob.id), '')
    const bobLogin = store.login('bob@example.com', 'bobSecret1', 'web')
    assert.equal(readRecall(bob.id), '')
    store.changePassword(bob.id, 'bobSecret1', 'bobSecret2', bobLogin.token)
    assert.equal(readRecall(bob.id), '')

    // 3. Direct rememberPassword clears instead of writing plaintext, and recalledPassword always returns ''
    store.rememberPassword(bob.id, 'should-never-persist')
    assert.equal(readRecall(bob.id), '')
    assert.equal(store.recalledPassword(bob.id), '')

    // 4. Legacy plaintext values written prior to upgrade are scrubbed automatically on store open (idempotent)
    db.prepare('UPDATE accounts SET password_recall = ? WHERE id = ?').run('legacy-plaintext-alice', alice.id)
    db.prepare('UPDATE accounts SET password_recall = ? WHERE id = ?').run('legacy-plaintext-bob', bob.id)
    assert.equal(readRecall(alice.id), 'legacy-plaintext-alice')
    assert.equal(store.recalledPassword(alice.id), '')

    const reopened = new CollabStore(db)
    assert.equal(readRecall(alice.id), '')
    assert.equal(readRecall(bob.id), '')
    assert.equal(reopened.recalledPassword(alice.id), '')

    // Reopening again stays clean and idempotent
    new CollabStore(db)
    assert.equal(readRecall(alice.id), '')
    assert.equal(readRecall(bob.id), '')
  } finally {
    db.close()
  }
})
