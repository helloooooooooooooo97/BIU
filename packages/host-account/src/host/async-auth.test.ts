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
