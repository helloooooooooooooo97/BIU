import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as observabilityPlugin from '@biu/host-observability'
import { resolveWorkspacePackageSpecifier, type CordisPluginEntry } from '@biu/host-plugin-loader'
import { getObservabilityPort } from '@biu/host-runtime/ports'
import { getSqlObserver as getSqliteObserver } from '@biu/host-storage/sql-observer'
import { loadAndRegisterHostPlugins, resolveConfiguredHostEntries } from './boot-plugins.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

const BASE_HOST_ENTRIES: readonly CordisPluginEntry[] = [
  { id: 'driver-realtime', package: '@biu/host-drivers-local/realtime', togglable: false, enabled: true },
  { id: 'driver-blob', package: '@biu/host-drivers-local/blob', togglable: false, enabled: true },
  { id: 'driver-agent-dispatch', package: '@biu/host-drivers-local/agent-dispatch', togglable: false, enabled: true },
  { id: 'driver-sql', package: '@biu/host-drivers-local/sqlite', togglable: false, enabled: true },
  { id: 'http', package: '@biu/host-http', togglable: false, enabled: true, profiles: ['desktop', 'cloud-api'] },
]

test('resolveConfiguredHostEntries keeps zero-config local drivers when cloud env vars are unset', () => {
  const resolved = resolveConfiguredHostEntries(BASE_HOST_ENTRIES, {})
  assert.deepEqual(
    resolved.map((e) => [e.id, e.package]),
    [
      ['driver-realtime', '@biu/host-drivers-local/realtime'],
      ['driver-blob', '@biu/host-drivers-local/blob'],
      ['driver-agent-dispatch', '@biu/host-drivers-local/agent-dispatch'],
      ['driver-sql', '@biu/host-drivers-local/sqlite'],
      ['http', '@biu/host-http'],
    ],
  )
  // Whitespace-only values must also keep local drivers untouched
  const whitespace = resolveConfiguredHostEntries(BASE_HOST_ENTRIES, {
    BIU_REDIS_URL: '   ',
    BIU_S3_BUCKET: '\t\n',
  })
  assert.deepEqual(whitespace, resolved)
})

test('resolveConfiguredHostEntries swaps driver-sql to PostgreSQL cloud driver in cloud mode or when DATABASE_URL is postgres://', () => {
  for (const env of [
    { BIU_ONLINE: '1' },
    { BIU_PROFILE: 'cloud-api' },
    { BIU_PROFILE: 'cloud-worker' },
    { BIU_DEPLOYMENT_MODE: 'cloud-monolith' },
    { DATABASE_URL: 'postgres://biu:pw@pg:5432/biu' },
    { BIU_DATABASE_URL: 'postgresql://biu:pw@pg:5432/biu' },
  ]) {
    const resolved = resolveConfiguredHostEntries(BASE_HOST_ENTRIES, env)
    assert.equal(
      resolved.find((e) => e.id === 'driver-sql')?.package,
      '@biu/host-drivers-cloud/postgres',
      `expected @biu/host-drivers-cloud/postgres for env ${JSON.stringify(env)}`,
    )
  }

  // Desktop stays on SQLite
  const desktop = resolveConfiguredHostEntries(BASE_HOST_ENTRIES, { BIU_ONLINE: '0' })
  assert.equal(desktop.find((e) => e.id === 'driver-sql')?.package, '@biu/host-drivers-local/sqlite')
})

test('resolveConfiguredHostEntries swaps realtime and agent-dispatch to Redis cloud drivers when BIU_REDIS_URL is set', () => {
  const resolved = resolveConfiguredHostEntries(BASE_HOST_ENTRIES, {
    BIU_REDIS_URL: 'redis://127.0.0.1:6379/0',
  })
  assert.deepEqual(
    resolved.map((e) => [e.id, e.package]),
    [
      ['driver-realtime', '@biu/host-drivers-cloud/redis'],
      ['driver-blob', '@biu/host-drivers-local/blob'],
      ['driver-agent-dispatch', '@biu/host-drivers-cloud/agent-dispatch'],
      ['driver-sql', '@biu/host-drivers-local/sqlite'],
      ['http', '@biu/host-http'],
    ],
  )
  // Original entries remain unmutated
  assert.equal(BASE_HOST_ENTRIES[0]!.package, '@biu/host-drivers-local/realtime')
  assert.equal(BASE_HOST_ENTRIES[2]!.package, '@biu/host-drivers-local/agent-dispatch')

  // Standard REDIS_URL fallback alias also activates Redis cloud drivers
  const fromStandardAlias = resolveConfiguredHostEntries(BASE_HOST_ENTRIES, {
    REDIS_URL: 'redis://redis:6379',
  })
  assert.deepEqual(fromStandardAlias, resolved)
})

test('resolveConfiguredHostEntries swaps blob driver to S3 cloud driver when BIU_S3_BUCKET is set', () => {
  const resolved = resolveConfiguredHostEntries(BASE_HOST_ENTRIES, {
    BIU_S3_BUCKET: 'my-biu-bucket',
  })
  assert.deepEqual(
    resolved.map((e) => [e.id, e.package]),
    [
      ['driver-realtime', '@biu/host-drivers-local/realtime'],
      ['driver-blob', '@biu/host-drivers-cloud/s3'],
      ['driver-agent-dispatch', '@biu/host-drivers-local/agent-dispatch'],
      ['driver-sql', '@biu/host-drivers-local/sqlite'],
      ['http', '@biu/host-http'],
    ],
  )
})

test('resolveConfiguredHostEntries swaps all four drivers when cloud PG + Redis + S3 are set', () => {
  const resolved = resolveConfiguredHostEntries(BASE_HOST_ENTRIES, {
    BIU_ONLINE: '1',
    BIU_DATABASE_URL: 'postgres://biu:pw@pg:5432/biu',
    BIU_REDIS_URL: 'rediss://cache.internal:6379',
    BIU_S3_BUCKET: 'prod-assets',
  })
  assert.deepEqual(
    resolved.map((e) => [e.id, e.package]),
    [
      ['driver-realtime', '@biu/host-drivers-cloud/redis'],
      ['driver-blob', '@biu/host-drivers-cloud/s3'],
      ['driver-agent-dispatch', '@biu/host-drivers-cloud/agent-dispatch'],
      ['driver-sql', '@biu/host-drivers-cloud/postgres'],
      ['http', '@biu/host-http'],
    ],
  )
})

test('loadAndRegisterHostPlugins passes env-swapped cloud driver specifiers to importer', async () => {
  const ctx = new Context()
  const imported: string[] = []
  const ids = await loadAndRegisterHostPlugins(
    ctx,
    REPO_ROOT,
    BASE_HOST_ENTRIES,
    async (_root, pkg) => {
      imported.push(pkg)
      return { name: pkg, apply() {} }
    },
    {
      BIU_ONLINE: '1',
      BIU_DATABASE_URL: 'postgres://biu:pw@pg:5432/biu',
      BIU_REDIS_URL: 'redis://127.0.0.1:6379',
      BIU_S3_BUCKET: 'biu-prod',
    },
  )

  assert.deepEqual(ids, ['driver-realtime', 'driver-blob', 'driver-agent-dispatch', 'driver-sql', 'http'])
  assert.deepEqual(imported, [
    '@biu/host-drivers-cloud/redis',
    '@biu/host-drivers-cloud/s3',
    '@biu/host-drivers-cloud/agent-dispatch',
    '@biu/host-drivers-cloud/postgres',
    '@biu/host-http',
  ])
})

test('resolveConfiguredHostEntries keeps local drivers in explicit desktop mode even when cloud env vars are set in shared .env', () => {
  const resolved = resolveConfiguredHostEntries(BASE_HOST_ENTRIES, {
    BIU_ONLINE: '0',
    BIU_DATABASE_URL: 'postgresql://biu:pw@127.0.0.1:54329/biu',
    BIU_REDIS_URL: 'redis://127.0.0.1:6379',
    BIU_S3_BUCKET: 'biu-prod',
  })
  assert.deepEqual(
    resolved.map((e) => e.package),
    BASE_HOST_ENTRIES.map((e) => e.package),
  )
})

test('workspace package resolver resolves all @biu/host-drivers-local and @biu/host-drivers-cloud entrypoints', () => {
  assert.ok(resolveWorkspacePackageSpecifier(REPO_ROOT, '@biu/host-drivers-local/sqlite')?.endsWith('/packages/host-drivers-local/src/host/sqlite-driver-plugin.ts'))
  assert.ok(resolveWorkspacePackageSpecifier(REPO_ROOT, '@biu/host-drivers-cloud')?.endsWith('/packages/host-drivers-cloud/src/host/index.ts'))
  assert.ok(resolveWorkspacePackageSpecifier(REPO_ROOT, '@biu/host-drivers-cloud/postgres')?.endsWith('/packages/host-drivers-cloud/src/host/postgres-driver-plugin.ts'))
  assert.ok(resolveWorkspacePackageSpecifier(REPO_ROOT, '@biu/host-drivers-cloud/s3')?.endsWith('/packages/host-drivers-cloud/src/host/s3-blob.ts'))
  assert.ok(resolveWorkspacePackageSpecifier(REPO_ROOT, '@biu/host-drivers-cloud/redis')?.endsWith('/packages/host-drivers-cloud/src/host/redis-realtime.ts'))
  assert.ok(resolveWorkspacePackageSpecifier(REPO_ROOT, '@biu/host-drivers-cloud/agent-dispatch')?.endsWith('/packages/host-drivers-cloud/src/host/redis-agent-dispatch.ts'))
})

test('loadAndRegisterHostPlugins wraps plugins registered after observability with boot:<id> obs context', async () => {
  const ctx = new Context()
  const invokedLabels: string[] = []
  const observedInApply: Array<{ id: string; activeLabel: string | null }> = []

  const entries: readonly CordisPluginEntry[] = [
    { id: 'driver-sql', package: '@test/driver-sql', togglable: false, enabled: true },
    { id: 'observability', package: '@test/observability', togglable: false, enabled: true },
    { id: 'http', package: '@test/http', togglable: false, enabled: true },
    { id: 'account', package: '@test/account', togglable: false, enabled: true },
    { id: 'hub', package: '@test/hub', togglable: false, enabled: true },
  ]

  ctx.inject(['observability'], (obsCtx) => {
    const obs = getObservabilityPort(obsCtx)!
    const origRun = obs.runWithObsContext!.bind(obs)
    obs.runWithObsContext = <T>(label: string, fn: () => T): T => {
      invokedLabels.push(label)
      return origRun(label, fn)
    }
  })

  try {
    const ids = await loadAndRegisterHostPlugins(ctx, REPO_ROOT, entries, async (_root, pkg) => {
      if (pkg === '@test/observability') {
        return {
          name: 'observability',
          apply(inner: Context) {
            observabilityPlugin.apply(inner)
            observedInApply.push({
              id: 'observability',
              activeLabel: getObservabilityPort(inner)?.currentObsContext?.() ?? null,
            })
          },
        }
      }
      const id = pkg.replace('@test/', '')
      return {
        name: id,
        apply(inner: Context) {
          const obs = getObservabilityPort(inner)
          observedInApply.push({
            id,
            activeLabel: obs?.currentObsContext?.() ?? null,
          })
          if (id === 'account') {
            assert.ok(
              observabilityPlugin.getActiveObsContexts().includes('boot:account'),
              'boot:account must be visible in activeTasks while plugin registers',
            )
            getSqliteObserver()?.({ sql: 'SELECT id FROM accounts WHERE id = 1', op: 'get', durationMs: 2 })
          }
        },
      }
    })

    assert.deepEqual(ids, ['driver-sql', 'observability', 'http', 'account', 'hub'])
    assert.deepEqual(invokedLabels, ['boot:http', 'boot:account', 'boot:hub'])
    assert.deepEqual(observedInApply, [
      { id: 'driver-sql', activeLabel: null },
      { id: 'observability', activeLabel: null },
      { id: 'http', activeLabel: 'boot:http' },
      { id: 'account', activeLabel: 'boot:account' },
      { id: 'hub', activeLabel: 'boot:hub' },
    ])

    const obs = getObservabilityPort(ctx)!
    assert.equal(obs.currentObsContext?.(), null)
    const diag = obs.getDiagnostics('15m')
    const bootSql = diag.sqlite.topHotSql?.find((q) => q.fingerprint.includes('accounts'))
    assert.ok(bootSql, 'expected boot SQL query to be recorded')
    assert.equal(bootSql.lastRoute, 'task:boot:account')
  } finally {
    await ctx.fiber.dispose()
  }
})
