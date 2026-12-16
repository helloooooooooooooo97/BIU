import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Context, Service } from 'cordis'
import { runWithRequestWorkspace } from './data-paths.ts'
import {
  assertSandboxDriverAllowed,
  getRuntimeCapabilities,
  getRuntimePolicy,
  isContainerSandboxEnabled,
  resolveDeploymentTopology,
  resolveScopedWorkspaceId,
  type RuntimeCapabilities,
} from './runtime.ts'

const savedEnv = {
  BIU_ONLINE: process.env.BIU_ONLINE,
  BIU_PROFILE: process.env.BIU_PROFILE,
  BIU_ALLOW_UNSAFE_SANDBOX: process.env.BIU_ALLOW_UNSAFE_SANDBOX,
  BIU_CONTAINER_SANDBOX: process.env.BIU_CONTAINER_SANDBOX,
}

afterEach(() => {
  if (savedEnv.BIU_ONLINE === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = savedEnv.BIU_ONLINE
  if (savedEnv.BIU_PROFILE === undefined) delete process.env.BIU_PROFILE
  else process.env.BIU_PROFILE = savedEnv.BIU_PROFILE
  if (savedEnv.BIU_ALLOW_UNSAFE_SANDBOX === undefined) delete process.env.BIU_ALLOW_UNSAFE_SANDBOX
  else process.env.BIU_ALLOW_UNSAFE_SANDBOX = savedEnv.BIU_ALLOW_UNSAFE_SANDBOX
  if (savedEnv.BIU_CONTAINER_SANDBOX === undefined) delete process.env.BIU_CONTAINER_SANDBOX
  else process.env.BIU_CONTAINER_SANDBOX = savedEnv.BIU_CONTAINER_SANDBOX
})

test('getRuntimePolicy derives consistent host capabilities for cloud and desktop modes', () => {
  const cloud = getRuntimePolicy(true)
  assert.equal(cloud.profile, 'cloud-api')
  assert.equal(cloud.hostMode, 'cloud')
  assert.equal(cloud.acceptsHttpTraffic, true)
  assert.equal(cloud.authzMode, 'rbac')
  assert.equal(cloud.acceptsUserApiKeys, true)
  assert.equal(cloud.encryptSecretsAtRest, true)
  assert.equal(cloud.allowCloudLinking, false)
  assert.equal(cloud.sandboxPolicy, 'required')
  assert.equal(cloud.allowImplicitActiveWorkspace, false)
  assert.equal(cloud.allowHostProcess, false)
  assert.equal(cloud.allowHostPluginCode, false)
  assert.equal(cloud.allowHostPathBinding, false)
  assert.equal(cloud.isolateWorkspaceDirs, true)
  assert.equal(cloud.enforceTenantQuotas, true)
  assert.equal(cloud.allowWorkspaceInvites, true)

  const desktop = getRuntimePolicy(false)
  assert.equal(desktop.profile, 'desktop')
  assert.equal(desktop.hostMode, 'desktop')
  assert.equal(desktop.acceptsHttpTraffic, true)
  assert.equal(desktop.authzMode, 'local-allow-all')
  assert.equal(desktop.acceptsUserApiKeys, true)
  assert.equal(desktop.encryptSecretsAtRest, false)
  assert.equal(desktop.allowCloudLinking, true)
  assert.equal(desktop.sandboxPolicy, 'off')
  assert.equal(desktop.allowImplicitActiveWorkspace, true)
  assert.equal(desktop.allowHostProcess, true)
  assert.equal(desktop.allowHostPluginCode, true)
  assert.equal(desktop.allowHostPathBinding, true)
  assert.equal(desktop.isolateWorkspaceDirs, false)
  assert.equal(desktop.enforceTenantQuotas, false)
  assert.equal(desktop.allowWorkspaceInvites, false)
})

test('getRuntimePolicy resolves HostProfile matrix and supports capability overrides', () => {
  delete process.env.BIU_ONLINE
  process.env.BIU_PROFILE = 'cloud-worker'
  const worker = getRuntimePolicy()
  assert.equal(worker.profile, 'cloud-worker')
  assert.equal(worker.hostMode, 'cloud')
  assert.equal(worker.acceptsHttpTraffic, false)
  assert.equal(worker.authzMode, 'rbac')
  assert.equal(worker.sandboxPolicy, 'required')
  assert.equal(worker.allowHostProcess, false)
  assert.equal(worker.isolateWorkspaceDirs, true)

  process.env.BIU_PROFILE = 'cloud-api'
  const api = getRuntimePolicy()
  assert.equal(api.profile, 'cloud-api')
  assert.equal(api.hostMode, 'cloud')
  assert.equal(api.acceptsHttpTraffic, true)
  assert.equal(api.sandboxPolicy, 'required')

  process.env.BIU_PROFILE = 'desktop'
  process.env.BIU_ONLINE = '1'
  const forcedDesktop = getRuntimePolicy()
  assert.equal(forcedDesktop.profile, 'desktop')
  assert.equal(forcedDesktop.hostMode, 'desktop')
  assert.equal(forcedDesktop.acceptsHttpTraffic, true)
  assert.equal(forcedDesktop.allowHostProcess, true)

  // 'all' falls back to BIU_ONLINE
  process.env.BIU_PROFILE = 'all'
  process.env.BIU_ONLINE = '1'
  const allOnline = getRuntimePolicy()
  assert.equal(allOnline.profile, 'cloud-api')
  assert.equal(allOnline.hostMode, 'cloud')
  assert.equal(allOnline.acceptsHttpTraffic, true)

  process.env.BIU_ONLINE = '0'
  const allOffline = getRuntimePolicy()
  assert.equal(allOffline.profile, 'desktop')
  assert.equal(allOffline.hostMode, 'desktop')
  assert.equal(allOffline.acceptsHttpTraffic, true)

  // Explicit options + overrides
  const selfHosted = getRuntimePolicy({
    profile: 'cloud-api',
    overrides: { allowHostProcess: true, enforceTenantQuotas: false },
  })
  assert.equal(selfHosted.profile, 'cloud-api')
  assert.equal(selfHosted.hostMode, 'cloud')
  assert.equal(selfHosted.acceptsHttpTraffic, true)
  assert.equal(selfHosted.allowHostProcess, true)
  assert.equal(selfHosted.enforceTenantQuotas, false)
  assert.equal(selfHosted.isolateWorkspaceDirs, true)

  const workerFromOptions = getRuntimePolicy({ profile: 'cloud-worker' })
  assert.equal(workerFromOptions.profile, 'cloud-worker')
  assert.equal(workerFromOptions.acceptsHttpTraffic, false)
})

test('getRuntimeCapabilities derives frozen capability flags from getRuntimePolicy across env/profiles', () => {
  const cloudApi: RuntimeCapabilities = getRuntimeCapabilities({ BIU_PROFILE: 'cloud-api' })
  assert.equal(Object.isFrozen(cloudApi), true)
  assert.deepEqual(cloudApi, {
    isCloudMode: true,
    isDesktopMode: false,
    isMultiTenant: true,
    allowLocalDiskState: false,
    allowHostPluginCode: false,
    requireEncryptionKey: true,
  })

  const cloudWorker = getRuntimeCapabilities({ BIU_PROFILE: 'cloud-worker' })
  assert.deepEqual(cloudWorker, {
    isCloudMode: true,
    isDesktopMode: false,
    isMultiTenant: true,
    allowLocalDiskState: false,
    allowHostPluginCode: false,
    requireEncryptionKey: true,
  })

  const cloudOnline = getRuntimeCapabilities({ BIU_ONLINE: '1' })
  assert.equal(cloudOnline.isCloudMode, true)
  assert.equal(cloudOnline.isDesktopMode, false)
  assert.equal(cloudOnline.isMultiTenant, true)
  assert.equal(cloudOnline.allowLocalDiskState, false)
  assert.equal(cloudOnline.allowHostPluginCode, false)
  assert.equal(cloudOnline.requireEncryptionKey, true)

  const desktop = getRuntimeCapabilities({ BIU_PROFILE: 'desktop', BIU_ONLINE: '1' })
  assert.equal(Object.isFrozen(desktop), true)
  assert.deepEqual(desktop, {
    isCloudMode: false,
    isDesktopMode: true,
    isMultiTenant: false,
    allowLocalDiskState: true,
    allowHostPluginCode: true,
    requireEncryptionKey: false,
  })

  const defaultDesktop = getRuntimeCapabilities({})
  assert.equal(defaultDesktop.isDesktopMode, true)
  assert.equal(defaultDesktop.isCloudMode, false)
  assert.equal(defaultDesktop.allowLocalDiskState, true)
  assert.equal(defaultDesktop.allowHostPluginCode, true)
  assert.equal(defaultDesktop.requireEncryptionKey, false)

  // Defaults to process.env when omitted
  process.env.BIU_PROFILE = 'all'
  process.env.BIU_ONLINE = '1'
  assert.equal(getRuntimeCapabilities().isCloudMode, true)
  process.env.BIU_ONLINE = '0'
  assert.equal(getRuntimeCapabilities().isDesktopMode, true)
})

test('resolveScopedWorkspaceId refuses implicit peekActiveWorkspaceId fallback in cloud mode', async () => {
  const ctx = new Context()
  class FakeAccount extends Service {
    store = { peekActiveWorkspaceId: () => 'ws-implicit' }
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(FakeAccount)

  process.env.BIU_ONLINE = '1'
  assert.equal(resolveScopedWorkspaceId(ctx), '')
  assert.equal(
    runWithRequestWorkspace('ws-req', () => resolveScopedWorkspaceId(ctx)),
    'ws-req',
  )
  assert.equal(resolveScopedWorkspaceId(ctx, 'ws-explicit'), 'ws-explicit')

  process.env.BIU_ONLINE = '0'
  assert.equal(resolveScopedWorkspaceId(ctx), 'ws-implicit')
})

test('assertSandboxDriverAllowed fails closed in cloud mode unless explicitly overridden', () => {
  const cloud = getRuntimePolicy(true)
  const desktop = getRuntimePolicy(false)

  assert.doesNotThrow(() => assertSandboxDriverAllowed('none', desktop))
  assert.doesNotThrow(() => assertSandboxDriverAllowed('env-only', desktop))
  assert.doesNotThrow(() => assertSandboxDriverAllowed('bwrap', cloud))
  assert.doesNotThrow(() => assertSandboxDriverAllowed('sandbox-exec', cloud))

  delete process.env.BIU_ALLOW_UNSAFE_SANDBOX
  delete process.env.BIU_CONTAINER_SANDBOX
  assert.throws(() => assertSandboxDriverAllowed('env-only', cloud), /requires an OS-level sandbox/)
  assert.throws(() => assertSandboxDriverAllowed('container', cloud), /requires an OS-level sandbox/)
  assert.throws(() => assertSandboxDriverAllowed('none', cloud), /requires an OS-level sandbox/)

  // Container sandbox mode permits secret-sanitized 'container' and 'env-only' drivers, but never unsanitized 'none'
  assert.equal(isContainerSandboxEnabled({ BIU_CONTAINER_SANDBOX: '1' }), true)
  assert.equal(isContainerSandboxEnabled({ BIU_CONTAINER_SANDBOX: 'true' }), true)
  assert.equal(isContainerSandboxEnabled({}), false)
  assert.doesNotThrow(() =>
    assertSandboxDriverAllowed('container', cloud, { BIU_CONTAINER_SANDBOX: '1' }),
  )
  assert.doesNotThrow(() =>
    assertSandboxDriverAllowed('env-only', cloud, { BIU_CONTAINER_SANDBOX: '1' }),
  )
  assert.throws(
    () => assertSandboxDriverAllowed('none', cloud, { BIU_CONTAINER_SANDBOX: '1' }),
    /requires an OS-level sandbox/,
  )

  process.env.BIU_ALLOW_UNSAFE_SANDBOX = '1'
  assert.doesNotThrow(() => assertSandboxDriverAllowed('env-only', cloud))
})

test('resolveDeploymentTopology classifies desktop, cloud-monolith, and cloud-split modes and rejects SQLite cloud', () => {
  // 1. Desktop
  assert.equal(resolveDeploymentTopology({ env: { BIU_ONLINE: '0' } }), 'desktop')
  assert.equal(resolveDeploymentTopology({ env: { BIU_PROFILE: 'desktop', BIU_ONLINE: '1' } }), 'desktop')
  assert.equal(resolveDeploymentTopology({ env: { BIU_DEPLOYMENT_MODE: 'desktop' } }), 'desktop')

  // 2. Cloud without PostgreSQL fails fast (standalone SQLite cloud mode removed)
  assert.throws(
    () => resolveDeploymentTopology({ env: { BIU_ONLINE: '1', BIU_PROFILE: 'cloud-api' } }),
    /Cloud deployments require PostgreSQL 16/,
  )
  assert.throws(
    () => resolveDeploymentTopology({ env: { BIU_ONLINE: '1', BIU_PROFILE: 'all' } }),
    /Cloud deployments require PostgreSQL 16/,
  )
  assert.throws(
    () => resolveDeploymentTopology({ env: { BIU_ONLINE: '1', BIU_PROFILE: 'cloud-worker' } }),
    /Cloud deployments require PostgreSQL 16/,
  )
  assert.throws(
    () => resolveDeploymentTopology({ env: { BIU_DEPLOYMENT_MODE: 'standalone' } }),
    /standalone SQLite cloud mode has been removed/i,
  )
  assert.throws(
    () => resolveDeploymentTopology({ env: { BIU_DEPLOYMENT_MODE: 'cloud-monolith' } }),
    /Cloud deployments require PostgreSQL 16/,
  )
  assert.throws(
    () => resolveDeploymentTopology({ env: { BIU_DEPLOYMENT_MODE: 'cloud-split' } }),
    /Cloud deployments require PostgreSQL 16/,
  )

  // 3. Cloud-monolith (single service backed by PostgreSQL, with or without Redis/S3)
  assert.equal(
    resolveDeploymentTopology({
      env: { BIU_ONLINE: '1', BIU_PROFILE: 'cloud-api', BIU_DATABASE_URL: 'postgres://biu:pw@pg:5432/biu' },
    }),
    'cloud-monolith',
  )
  assert.equal(
    resolveDeploymentTopology({
      env: {
        BIU_ONLINE: '1',
        BIU_PROFILE: 'cloud-api',
        BIU_DATABASE_URL: 'postgres://biu:pw@pg:5432/biu',
        BIU_REDIS_URL: 'redis://redis:6379',
        BIU_AGENT_LOCAL_FALLBACK: '1',
      },
    }),
    'cloud-monolith',
  )
  assert.equal(
    resolveDeploymentTopology({
      env: {
        BIU_ONLINE: '1',
        BIU_PROFILE: 'cloud-api',
        BIU_DATABASE_URL: 'postgres://biu:pw@pg:5432/biu',
        BIU_REDIS_URL: 'redis://redis:6379',
        BIU_DEPLOYMENT_MODE: 'monolith',
      },
    }),
    'cloud-monolith',
  )

  // 4. Cloud-split (horizontal cloud-api + headless cloud-worker sharing PG + Redis)
  assert.equal(
    resolveDeploymentTopology({
      env: {
        BIU_ONLINE: '1',
        BIU_PROFILE: 'cloud-api',
        BIU_DATABASE_URL: 'postgres://biu:pw@pg:5432/biu',
        BIU_REDIS_URL: 'redis://redis:6379',
      },
    }),
    'cloud-split',
  )
  assert.equal(
    resolveDeploymentTopology({
      env: {
        BIU_ONLINE: '1',
        BIU_PROFILE: 'cloud-worker',
        BIU_DATABASE_URL: 'postgres://biu:pw@pg:5432/biu',
        BIU_REDIS_URL: 'redis://redis:6379',
      },
    }),
    'cloud-split',
  )
})
