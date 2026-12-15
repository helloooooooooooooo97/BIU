import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { afterEach, test } from 'vitest'
import { getSqlDriverPort } from '@biu/host-runtime/ports'
import { sharedBiuPoolStats } from './sqlite/migrate.ts'
import * as sqliteDriverPlugin from './sqlite-driver-plugin.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('@biu/host-drivers-local/sqlite registers SqliteAsyncDriver on ctx.sqlDriver in desktop mode and closes on dispose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-sqlite-plugin-'))
  dirs.push(dir)
  const ctx = new Context()
  const fork = ctx.plugin(sqliteDriverPlugin, {
    env: { BIU_ONLINE: '0' },
    sqlitePath: join(dir, 'desktop.sqlite'),
  })
  await fork

  const port = getSqlDriverPort(ctx)
  assert.ok(port)
  assert.equal(port.driver, 'sqlite')
  assert.equal(port.dialect, 'sqlite')
  assert.equal(port.isDistributed, false)
  assert.equal((await port.healthCheck()).ok, true)

  await fork.dispose()
  assert.equal((await port.healthCheck()).ok, false)
  assert.deepEqual(sharedBiuPoolStats(), { connections: 0, totalRefs: 0 })
})

test('@biu/host-drivers-local/sqlite refuses to boot in cloud mode or when PostgreSQL URL is configured', () => {
  const forbiddenEnvs: NodeJS.ProcessEnv[] = [
    { BIU_ONLINE: '1' },
    { BIU_PROFILE: 'cloud-api' },
    { BIU_PROFILE: 'cloud-worker' },
    { BIU_DEPLOYMENT_MODE: 'cloud-monolith' },
    { BIU_DEPLOYMENT_MODE: 'cloud-split' },
    { BIU_DATABASE_URL: 'postgres://biu:secret@127.0.0.1:5432/biu' },
    { DATABASE_URL: 'postgresql://biu:secret@127.0.0.1:5432/biu' },
  ]
  for (const env of forbiddenEnvs) {
    const ctx = new Context()
    assert.throws(
      () => new sqliteDriverPlugin.SqliteDriverService(ctx, { env }),
      /local desktop-only/i,
    )
  }
})

test('@biu/host-drivers-local/sqlite boots in explicit desktop mode even if shared .env defines BIU_DATABASE_URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-sqlite-plugin-desktop-env-'))
  dirs.push(dir)
  const ctx = new Context()
  const fork = ctx.plugin(sqliteDriverPlugin, {
    env: { BIU_ONLINE: '0', BIU_DATABASE_URL: 'postgresql://biu:pw@127.0.0.1:54329/biu' },
    sqlitePath: join(dir, 'desktop.sqlite'),
  })
  await fork
  assert.equal(getSqlDriverPort(ctx)?.dialect, 'sqlite')
  await fork.dispose()
})
