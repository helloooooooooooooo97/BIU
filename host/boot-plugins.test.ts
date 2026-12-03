import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'vitest'
import { Context } from 'cordis'
import {
  resolveWorkspacePackageSpecifier,
  type CordisPluginEntry,
} from '@biu/host-plugin-loader'
import { loadAndRegisterHostPlugins, resolveConfiguredHostEntries } from './boot-plugins.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

const BASE_HOST_ENTRIES: readonly CordisPluginEntry[] = [
  { id: 'driver-realtime', package: '@biu/host-drivers-local/realtime', togglable: false, enabled: true },
  { id: 'driver-blob', package: '@biu/host-drivers-local/blob', togglable: false, enabled: true },
  { id: 'driver-agent-dispatch', package: '@biu/host-drivers-local/agent-dispatch', togglable: false, enabled: true },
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
      ['http', '@biu/host-http'],
    ],
  )
  // Original entries remain unmutated
  assert.equal(BASE_HOST_ENTRIES[0]!.package, '@biu/host-drivers-local/realtime')
  assert.equal(BASE_HOST_ENTRIES[2]!.package, '@biu/host-drivers-local/agent-dispatch')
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
      ['http', '@biu/host-http'],
    ],
  )
})

test('resolveConfiguredHostEntries swaps all three drivers when both BIU_REDIS_URL and BIU_S3_BUCKET are set', () => {
  const resolved = resolveConfiguredHostEntries(BASE_HOST_ENTRIES, {
    BIU_REDIS_URL: 'rediss://cache.internal:6379',
    BIU_S3_BUCKET: 'prod-assets',
  })
  assert.deepEqual(
    resolved.map((e) => [e.id, e.package]),
    [
      ['driver-realtime', '@biu/host-drivers-cloud/redis'],
      ['driver-blob', '@biu/host-drivers-cloud/s3'],
      ['driver-agent-dispatch', '@biu/host-drivers-cloud/agent-dispatch'],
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
      BIU_REDIS_URL: 'redis://127.0.0.1:6379',
      BIU_S3_BUCKET: 'biu-prod',
    },
  )

  assert.deepEqual(ids, ['driver-realtime', 'driver-blob', 'driver-agent-dispatch', 'http'])
  assert.deepEqual(imported, [
    '@biu/host-drivers-cloud/redis',
    '@biu/host-drivers-cloud/s3',
    '@biu/host-drivers-cloud/agent-dispatch',
    '@biu/host-http',
  ])
})

test('workspace package resolver resolves all @biu/host-drivers-cloud entrypoints', () => {
  assert.ok(resolveWorkspacePackageSpecifier(REPO_ROOT, '@biu/host-drivers-cloud')?.endsWith('/packages/host-drivers-cloud/src/host/index.ts'))
  assert.ok(resolveWorkspacePackageSpecifier(REPO_ROOT, '@biu/host-drivers-cloud/s3')?.endsWith('/packages/host-drivers-cloud/src/host/s3-blob.ts'))
  assert.ok(resolveWorkspacePackageSpecifier(REPO_ROOT, '@biu/host-drivers-cloud/redis')?.endsWith('/packages/host-drivers-cloud/src/host/redis-realtime.ts'))
  assert.ok(resolveWorkspacePackageSpecifier(REPO_ROOT, '@biu/host-drivers-cloud/agent-dispatch')?.endsWith('/packages/host-drivers-cloud/src/host/redis-agent-dispatch.ts'))
})
