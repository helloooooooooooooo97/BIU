import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SQLITE_DESKTOP_ONLY_ERROR,
  applyCloudEnvAliases,
  assertSqliteAllowed,
  assertValidDatabaseUrl,
  assertValidRedisUrl,
  loadBiuEnv,
  resolveDatabaseUrl,
  resolveRedisUrl,
  superAdminEmail,
  superAdminPassword,
  validateHostEnv,
} from './env.ts'

test('loadBiuEnv fills missing keys and keeps process overrides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-env-'))
  writeFileSync(join(dir, '.env'), 'BIU_SUPER_ADMIN_EMAIL=from-file@biu.com\nBIU_HOME=from-file\n')
  const prevEmail = process.env.BIU_SUPER_ADMIN_EMAIL
  const prevHome = process.env.BIU_HOME
  process.env.BIU_SUPER_ADMIN_EMAIL = 'already@set.com'
  delete process.env.BIU_HOME
  try {
    assert.equal(loadBiuEnv(dir), join(dir, '.env'))
    assert.equal(process.env.BIU_SUPER_ADMIN_EMAIL, 'already@set.com')
    assert.equal(process.env.BIU_HOME, 'from-file')
    assert.equal(superAdminEmail(), 'already@set.com')
  } finally {
    if (prevEmail === undefined) delete process.env.BIU_SUPER_ADMIN_EMAIL
    else process.env.BIU_SUPER_ADMIN_EMAIL = prevEmail
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
  }
})

test('super admin defaults match the documented account', () => {
  const prevEmail = process.env.BIU_SUPER_ADMIN_EMAIL
  const prevPass = process.env.BIU_SUPER_ADMIN_PASSWORD
  delete process.env.BIU_SUPER_ADMIN_EMAIL
  delete process.env.BIU_SUPER_ADMIN_PASSWORD
  try {
    assert.equal(superAdminEmail(), '97@biu.com')
    assert.equal(superAdminPassword(), '123456')
  } finally {
    if (prevEmail === undefined) delete process.env.BIU_SUPER_ADMIN_EMAIL
    else process.env.BIU_SUPER_ADMIN_EMAIL = prevEmail
    if (prevPass === undefined) delete process.env.BIU_SUPER_ADMIN_PASSWORD
    else process.env.BIU_SUPER_ADMIN_PASSWORD = prevPass
  }
})

test('applyCloudEnvAliases maps standard DATABASE_URL and REDIS_URL fallbacks without overwriting explicit BIU_* vars', () => {
  const env1: Record<string, string | undefined> = {
    DATABASE_URL: 'postgres://biu:secret@db.internal:5432/biu',
    REDIS_URL: 'redis://cache.internal:6379/0',
  }
  applyCloudEnvAliases(env1)
  assert.equal(env1.BIU_DATABASE_URL, 'postgres://biu:secret@db.internal:5432/biu')
  assert.equal(env1.BIU_REDIS_URL, 'redis://cache.internal:6379/0')
  assert.equal(resolveDatabaseUrl(env1), 'postgres://biu:secret@db.internal:5432/biu')
  assert.equal(resolveRedisUrl(env1), 'redis://cache.internal:6379/0')

  const env2: Record<string, string | undefined> = {
    BIU_DATABASE_URL: 'postgresql://explicit@pg.primary:5432/biu',
    DATABASE_URL: 'postgres://fallback@pg.secondary:5432/biu',
    BIU_REDIS_URL: 'rediss://explicit.cache:6380',
    REDIS_URL: 'redis://fallback.cache:6379',
  }
  applyCloudEnvAliases(env2)
  assert.equal(env2.BIU_DATABASE_URL, 'postgresql://explicit@pg.primary:5432/biu')
  assert.equal(env2.BIU_REDIS_URL, 'rediss://explicit.cache:6380')

  // Monolith deployment mode with Redis automatically enables local agent fallback
  const monolithEnv: Record<string, string | undefined> = {
    BIU_DEPLOYMENT_MODE: 'cloud-monolith',
    REDIS_URL: 'redis://127.0.0.1:6379',
  }
  applyCloudEnvAliases(monolithEnv)
  assert.equal(monolithEnv.BIU_REDIS_URL, 'redis://127.0.0.1:6379')
  assert.equal(monolithEnv.BIU_AGENT_LOCAL_FALLBACK, '1')
})

test('validateHostEnv validates PostgreSQL, Redis, and deployment mode formats', () => {
  // Empty / unset defaults to embedded SQLite + in-memory bus
  assert.deepEqual(validateHostEnv({}), { databaseUrl: '', redisUrl: '', s3Bucket: '' })

  // Valid Postgres (including unix socket) and Redis / Rediss URLs
  assert.doesNotThrow(() => assertValidDatabaseUrl('postgres://biu:pass@127.0.0.1:5432/biu'))
  assert.doesNotThrow(() => assertValidDatabaseUrl('postgresql://biu:pass@postgres:5432/biu?sslmode=require'))
  assert.doesNotThrow(() => assertValidDatabaseUrl('postgresql:///biu?host=/var/run/postgresql'))
  assert.doesNotThrow(() => assertValidDatabaseUrl('sqlite:/data/biu.sqlite'))
  assert.doesNotThrow(() => assertValidRedisUrl('redis://127.0.0.1:6379/0'))
  assert.doesNotThrow(() => assertValidRedisUrl('rediss://:password@cache.example.com:6380'))

  const validated = validateHostEnv({
    DATABASE_URL: 'postgres://biu:secret@postgres:5432/biu',
    REDIS_URL: 'redis://redis:6379',
    BIU_S3_BUCKET: 'biu-blobs',
    BIU_DEPLOYMENT_MODE: 'cloud-split',
  })
  assert.deepEqual(validated, {
    databaseUrl: 'postgres://biu:secret@postgres:5432/biu',
    redisUrl: 'redis://redis:6379',
    s3Bucket: 'biu-blobs',
  })

  // Rejects invalid schemes, missing hosts, and standalone/SQLite cloud configurations
  assert.throws(() => assertValidDatabaseUrl('mysql://root@127.0.0.1:3306/biu'), /Invalid BIU_DATABASE_URL/)
  assert.throws(() => assertValidDatabaseUrl('http://127.0.0.1:5432/biu'), /Invalid BIU_DATABASE_URL/)
  assert.throws(() => assertValidDatabaseUrl('postgres://'), /Invalid BIU_DATABASE_URL/)
  assert.throws(() => assertValidRedisUrl('http://127.0.0.1:6379'), /Invalid BIU_REDIS_URL/)
  assert.throws(() => assertValidRedisUrl('redis://'), /Invalid BIU_REDIS_URL/)
  assert.throws(
    () => validateHostEnv({ BIU_DEPLOYMENT_MODE: 'invalid-topology' }),
    /Invalid BIU_DEPLOYMENT_MODE/,
  )
  assert.throws(
    () => validateHostEnv({ BIU_DEPLOYMENT_MODE: 'standalone' }),
    /standalone SQLite cloud mode has been removed/i,
  )

  // Cloud mode strictly requires PostgreSQL 16 (refuses unset or sqlite URLs)
  assert.throws(() => validateHostEnv({ BIU_ONLINE: '1' }), /Cloud deployments require PostgreSQL 16/)
  assert.throws(
    () => validateHostEnv({ BIU_ONLINE: '1', BIU_DATABASE_URL: 'sqlite:/data/biu.sqlite' }),
    /Cloud deployments require PostgreSQL 16/,
  )
  assert.throws(() => validateHostEnv({ BIU_PROFILE: 'cloud-api' }), /Cloud deployments require PostgreSQL 16/)
  assert.throws(() => validateHostEnv({ BIU_PROFILE: 'cloud-worker' }), /Cloud deployments require PostgreSQL 16/)
  assert.throws(
    () => validateHostEnv({ BIU_DEPLOYMENT_MODE: 'cloud-monolith' }),
    /Cloud deployments require PostgreSQL 16/,
  )
  assert.throws(
    () => validateHostEnv({ BIU_DEPLOYMENT_MODE: 'cloud-split' }),
    /Cloud deployments require PostgreSQL 16/,
  )

  // Desktop mode does not require PostgreSQL
  assert.deepEqual(validateHostEnv({ BIU_ONLINE: '0' }), { databaseUrl: '', redisUrl: '', s3Bucket: '' })
  assert.deepEqual(validateHostEnv({ BIU_PROFILE: 'desktop', BIU_ONLINE: '1' }), {
    databaseUrl: '',
    redisUrl: '',
    s3Bucket: '',
  })
  assert.deepEqual(validateHostEnv({ BIU_DEPLOYMENT_MODE: 'desktop' }), {
    databaseUrl: '',
    redisUrl: '',
    s3Bucket: '',
  })
})

test('assertSqliteAllowed enforces desktop-only SQLite boundary consistently', () => {
  assert.doesNotThrow(() => assertSqliteAllowed({}))
  assert.doesNotThrow(() => assertSqliteAllowed({ BIU_ONLINE: '0' }))
  assert.doesNotThrow(() => assertSqliteAllowed({ BIU_ONLINE: '0', BIU_DATABASE_URL: 'postgres://biu@127.0.0.1:5432/biu' }))
  assert.doesNotThrow(() => assertSqliteAllowed({ BIU_PROFILE: 'desktop', BIU_ONLINE: '1', DATABASE_URL: 'postgresql://biu@127.0.0.1:5432/biu' }))
  assert.doesNotThrow(() => assertSqliteAllowed({ BIU_DEPLOYMENT_MODE: 'desktop', BIU_DATABASE_URL: 'postgres://biu@127.0.0.1:5432/biu' }))
  assert.doesNotThrow(() => assertSqliteAllowed({ BIU_PROFILE: 'desktop', BIU_ONLINE: '1' }))
  assert.doesNotThrow(() => assertSqliteAllowed({ BIU_ONLINE: '1', VITEST: 'true' }))

  const expected = new RegExp(SQLITE_DESKTOP_ONLY_ERROR.replace(/[()]/g, '\\$&'))
  assert.throws(() => assertSqliteAllowed({ BIU_DATABASE_URL: 'postgres://biu@127.0.0.1:5432/biu' }), expected)
  assert.throws(() => assertSqliteAllowed({ DATABASE_URL: 'postgresql://biu@127.0.0.1:5432/biu', VITEST: 'true' }), expected)
  assert.throws(() => assertSqliteAllowed({ BIU_ONLINE: '1' }), expected)
  assert.throws(() => assertSqliteAllowed({ BIU_PROFILE: 'cloud-api', VITEST: 'true' }), expected)
  assert.throws(() => assertSqliteAllowed({ BIU_PROFILE: 'cloud-worker', VITEST: 'true' }), expected)
  assert.throws(() => assertSqliteAllowed({ BIU_DEPLOYMENT_MODE: 'cloud-monolith', VITEST: 'true' }), expected)
  assert.throws(() => assertSqliteAllowed({ BIU_DEPLOYMENT_MODE: 'cloud-split', VITEST: 'true' }), expected)
})
