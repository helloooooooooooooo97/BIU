/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import { afterEach, test } from 'vitest'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { pluginsCollection } from './collection.ts'
import { PluginStoreService } from './store.ts'

const PG_SYNC_DISABLED_ERROR =
  'PostgreSQL mode does not support synchronous DatabaseSync access; use *Async methods via SqlDriverPort'

const savedOnline = process.env.BIU_ONLINE
const tempDirs: string[] = []

afterEach(async () => {
  if (savedOnline === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = savedOnline
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function stubHub(ctx: Context) {
  const mounted = new Map<string, { id: string; enabled: boolean; state: string; web?: string }>()
  class StubHub extends Service {
    constructor(c: Context) {
      super(c, 'hub')
    }
    async adopt(entry: { id: string; web?: string }) {
      mounted.set(entry.id, { id: entry.id, enabled: true, state: 'active', web: entry.web })
    }
    async drop(id: string) {
      mounted.delete(id)
    }
    snapshot() {
      return { plugins: [...mounted.values()] }
    }
  }
  new StubHub(ctx)
  return mounted
}

function throwPgSyncDisabled(method: string): never {
  throw new Error(`${PG_SYNC_DISABLED_ERROR} (${method})`)
}

test('Cloud PG mode: RBAC checks and plugin lifecycle ops use async AccountStore methods without touching sync DB handles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-rbac-async-pg-'))
  tempDirs.push(dir)
  process.env.BIU_ONLINE = '1'

  const ctx = new Context()
  stubHub(ctx)

  const members = new Set(['author:ws-1', 'viewer:ws-1', 'other:ws-2'])
  const owners = new Map<string, Map<string, string>>([
    ['ws-1', new Map()],
    ['ws-2', new Map([['taken-plugin', 'other']])],
  ])
  const tenants = new Map<string, { workspaceId: string; accountId: string }>([
    ['taken-plugin', { workspaceId: 'ws-2', accountId: 'other' }],
  ])
  const loads = new Map<string, Set<string>>()
  const pins = new Map<
    string,
    {
      pluginId: string
      versionHash: string
      versionLabel: string
      manifest: Record<string, unknown>
      enabled: boolean
      installedAt: number
      updatedAt: number
    }
  >()
  const asyncCalls: string[] = []

  const pinKey = (acc: string, ws: string, id: string) => `${acc}:${ws}:${id}`
  const loadKey = (acc: string, ws: string) => `${acc}:${ws}`

  class PgAsyncAccountService extends Service {
    store = {
      // Every sync RBAC/DB handle method throws PG_SYNC_DISABLED_ERROR to mirror createPostgresSyncGuardDb()
      isSuperAdmin: () => throwPgSyncDisabled('isSuperAdmin'),
      isMember: () => throwPgSyncDisabled('isMember'),
      isRecordTakenByOtherWorkspace: () => throwPgSyncDisabled('isRecordTakenByOtherWorkspace'),
      collectionRecordOwners: () => throwPgSyncDisabled('collectionRecordOwners'),
      tenantForRecord: () => throwPgSyncDisabled('tenantForRecord'),
      canReadRecord: () => throwPgSyncDisabled('canReadRecord'),
      canAccessPlugin: () => throwPgSyncDisabled('canAccessPlugin'),
      setPluginLoad: () => throwPgSyncDisabled('setPluginLoad'),
      activeWorkspaceId: () => throwPgSyncDisabled('activeWorkspaceId'),
      attach: () => throwPgSyncDisabled('attach'),

      authorization: {
        authorize: () => throwPgSyncDisabled('authorization.authorize'),
        authorizeAsync: async (
          actor: { accountId: string; workspaceId: string },
          action: string,
          resource: { type: string; workspaceId: string; collection: string; recordId?: string },
        ) => {
          asyncCalls.push(`authorizeAsync:${actor.accountId}:${action}:${resource.recordId ?? resource.collection}`)
          if (actor.workspaceId !== 'ws-1') return { allowed: false }
          if (action === 'resource:read') {
            return { allowed: actor.accountId === 'author' || actor.accountId === 'viewer' }
          }
          if (action === 'resource:create' || action === 'resource:update') {
            return { allowed: actor.accountId === 'author' }
          }
          return { allowed: false }
        },
      },

      activations: {
        bundlesForKind: () => throwPgSyncDisabled('activations.bundlesForKind'),
        bundlesForKindAsync: async () => {
          asyncCalls.push('bundlesForKindAsync')
          return new Map()
        },
        hasAnyEnabledRuleAcrossWorkspaces: () => throwPgSyncDisabled('activations.hasAnyEnabledRuleAcrossWorkspaces'),
        hasAnyEnabledRuleAcrossWorkspacesAsync: async () => {
          asyncCalls.push('hasAnyEnabledRuleAcrossWorkspacesAsync')
          return false
        },
        deleteResourceForWorkspace: () => throwPgSyncDisabled('activations.deleteResourceForWorkspace'),
        deleteResourceForWorkspaceAsync: async () => {
          asyncCalls.push('deleteResourceForWorkspaceAsync')
        },
      },

      isSuperAdminAsync: async (_accountId?: string | null) => {
        asyncCalls.push('isSuperAdminAsync')
        return false
      },
      isMemberAsync: async (accountId: string, workspaceId: string) => {
        asyncCalls.push(`isMemberAsync:${accountId}:${workspaceId}`)
        return members.has(`${accountId}:${workspaceId}`)
      },
      isRecordTakenByOtherWorkspaceAsync: async (workspaceId: string, _collection: string, recordId: string) => {
        asyncCalls.push(`isRecordTakenByOtherWorkspaceAsync:${workspaceId}:${recordId}`)
        const tenant = tenants.get(recordId)
        return Boolean(tenant && tenant.workspaceId !== workspaceId)
      },
      collectionRecordOwnersAsync: async (workspaceId: string, _collection: string) => {
        asyncCalls.push(`collectionRecordOwnersAsync:${workspaceId}`)
        return new Map(owners.get(workspaceId) ?? [])
      },
      tenantForRecordAsync: async (_collection: string, recordId: string) => {
        asyncCalls.push(`tenantForRecordAsync:${recordId}`)
        return tenants.get(recordId) ?? null
      },
      activeWorkspaceIdAsync: async () => {
        asyncCalls.push('activeWorkspaceIdAsync')
        return 'ws-1'
      },
      canAccessPluginAsync: async (accountId: string, workspaceId: string, id: string) => {
        asyncCalls.push(`canAccessPluginAsync:${accountId}:${id}`)
        return Boolean(loads.get(loadKey(accountId, workspaceId))?.has(id))
      },
      setPluginLoadAsync: async (accountId: string, workspaceId: string, id: string, loaded: boolean) => {
        asyncCalls.push(`setPluginLoadAsync:${accountId}:${id}:${loaded}`)
        const k = loadKey(accountId, workspaceId)
        const set = loads.get(k) ?? new Set<string>()
        if (loaded) set.add(id)
        else set.delete(id)
        loads.set(k, set)
      },
      attachAsync: async (workspaceId: string, _collection: string, recordId: string) => {
        asyncCalls.push(`attachAsync:${workspaceId}:${recordId}`)
        const wsOwners = owners.get(workspaceId) ?? new Map<string, string>()
        wsOwners.set(recordId, 'author')
        owners.set(workspaceId, wsOwners)
        tenants.set(recordId, { workspaceId, accountId: 'author' })
      },

      // Cached/in-memory plugin metadata helpers
      isPluginTakenDown: () => false,
      getPluginTakedown: () => null,
      listPublicPluginReleases: () => [],
      listPublicPluginSubmissions: () => [],
      pluginLoadsFor: (acc: string, ws: string) => [...(loads.get(loadKey(acc, ws)) ?? [])],
      loadedPluginIds: () => [...new Set([...loads.values()].flatMap((s) => [...s]))],
      hasUserPluginInstall: (acc: string, ws: string, id: string) => pins.has(pinKey(acc, ws, id)),
      getUserPluginInstall: (acc: string, ws: string, id: string) => pins.get(pinKey(acc, ws, id)) ?? null,
      pinnedPluginVersion: (acc: string, ws: string, id: string) => pins.get(pinKey(acc, ws, id))?.versionHash ?? null,
      listUserPluginInstalls: (acc: string, ws: string) =>
        [...pins.entries()].filter(([k]) => k.startsWith(`${acc}:${ws}:`)).map(([, v]) => v),
      setUserPluginInstall: (
        acc: string,
        ws: string,
        id: string,
        val: { versionHash: string; versionLabel: string; manifest: Record<string, unknown>; enabled?: boolean },
      ) => {
        const now = Date.now()
        pins.set(pinKey(acc, ws, id), {
          pluginId: id,
          versionHash: val.versionHash,
          versionLabel: val.versionLabel,
          manifest: val.manifest,
          enabled: val.enabled !== false,
          installedAt: now,
          updatedAt: now,
        })
      },
      removeUserPluginInstall: (acc: string, ws: string, id: string) => {
        pins.delete(pinKey(acc, ws, id))
      },
      hasAnyUserPluginInstall: (id: string, onlyEnabled = false) =>
        [...pins.values()].some((row) => row.pluginId === id && (!onlyEnabled || row.enabled)),
      anyActiveUserPluginVersion: (id: string) =>
        [...pins.values()].find((row) => row.pluginId === id && row.enabled)?.versionHash ?? null,
      removePluginPackage: () => undefined,
    }
    constructor(c: Context) {
      super(c, 'account')
    }
  }
  new PgAsyncAccountService(ctx)

  const store = new PluginStoreService(
    ctx,
    join(dir, '.plugin'),
    join(dir, 'store.json'),
    join(dir, '.plugin-dev'),
  ).open()
  const collection = pluginsCollection(store)

  // 1. Direct async permission checks (non-superAdmin author vs viewer vs outsider vs other-workspace plugin)
  await runWithAccount('author', () =>
    runWithRequestWorkspace('ws-1', async () => {
      assert.equal(await store.viewerCanReadSourceRecordAsync('demo-web'), true)
      assert.equal(await store.viewerCanManageSourceAsync('demo-web'), true)
      assert.equal(await store.viewerCanReadSourceRecordAsync('taken-plugin'), false)
      assert.equal(await store.viewerCanManageSourceAsync('taken-plugin'), false)

      // 2. Sandbox create / list / read / write / pack
      const created = await store.initSandbox({
        id: 'demo-web',
        name: 'Demo Web',
        blurb: 'Async PG RBAC test plugin',
        headless: true,
        webJs: `export const name = 'demo-web'\nexport function apply() { return 'v1' }\n`,
      })
      assert.equal(created.id, 'demo-web')

      // Mark ownership in ws-1 to exercise the attached-record `resource:update` branch too
      owners.get('ws-1')!.set('demo-web', 'author')
      tenants.set('demo-web', { workspaceId: 'ws-1', accountId: 'author' })

      assert.equal((await store.listSandboxes()).some((s) => s.id === 'demo-web'), true)
      assert.equal((await store.getSandboxSummary('demo-web'))?.id, 'demo-web')
      assert.equal((await store.listSandboxFiles('demo-web')).files.some((f) => f.path === 'web/index.tsx'), true)
      assert.match((await store.readSandboxFile('demo-web', 'web/index.tsx')).content, /v1/)

      await store.writeSandboxFile('demo-web', 'web/index.tsx', {
        content: `export const name = 'demo-web'\nexport function apply() { return 'v2' }\n`,
      })

      const packed = await store.pack('demo-web')
      assert.equal(packed.id, 'demo-web')

      // 3. List / get / versions / install / open / readInstalledFile / download / collection
      const listed = await store.list()
      assert.equal(listed.some((item) => item.id === 'demo-web'), true)
      const single = await store.getInstalledPlugin('demo-web')
      assert.equal(single?.id, 'demo-web')

      const versions = await store.listVersions('demo-web')
      assert.equal(versions.canManageSource, true)
      assert.equal(versions.releases.length, 1)

      const installed = await store.installVersion('demo-web', packed.codeVersion)
      assert.equal(installed.codeVersion, packed.codeVersion)

      await store.openPlugin('demo-web')
      const webCode = await store.readInstalledFile('demo-web', 'web.js', packed.codeVersion)
      assert.match(webCode, /v2/)

      const zip = await store.downloadReleaseZip('demo-web', packed.codeVersion)
      assert.ok(zip.buffer.length > 0)

      const colRows = await collection.list!()
      const demoRow = colRows.find((r) => r.id === 'demo-web')
      assert.equal(demoRow?.canManagePackage, true)
      const foundRow = await collection.get!('demo-web')
      assert.equal(foundRow?.canManagePackage, true)
    }),
  )

  // 4. Viewer (non-owner member) can read/list/install, but is cleanly denied manage ops via async RBAC
  await runWithAccount('viewer', () =>
    runWithRequestWorkspace('ws-1', async () => {
      assert.equal(await store.viewerCanReadSourceRecordAsync('demo-web'), true)
      assert.equal(await store.viewerCanManageSourceAsync('demo-web'), false)

      const versions = await store.listVersions('demo-web')
      assert.equal(versions.canManageSource, false)

      const foundRow = await collection.get!('demo-web')
      assert.equal(foundRow?.canManagePackage, undefined)

      await assert.rejects(
        () => store.writeSandboxFile('demo-web', 'web/index.tsx', { content: 'export {}' }),
        /只有插件作者、编辑者或超级管理员/,
      )
      await assert.rejects(() => store.pack('demo-web'), /只有插件作者、编辑者或超级管理员/)
      await assert.rejects(() => store.uninstall('demo-web'), /只有插件作者、编辑者或超级管理员/)
    }),
  )

  // 5. Outsider (not a member of ws-1) is denied read & manage via isMemberAsync
  await runWithAccount('outsider', () =>
    runWithRequestWorkspace('ws-1', async () => {
      assert.equal(await store.viewerCanReadSourceRecordAsync('demo-web'), false)
      assert.equal(await store.viewerCanManageSourceAsync('demo-web'), false)
      assert.deepEqual(await store.listSandboxes(), [])
    }),
  )

  // 6. Author can close & uninstall cleanly via async path
  await runWithAccount('author', () =>
    runWithRequestWorkspace('ws-1', async () => {
      await store.close('demo-web')
      await store.uninstall('demo-web')
    }),
  )

  // Verify async AccountStore methods were actually exercised
  assert.ok(asyncCalls.includes('isSuperAdminAsync'))
  assert.ok(asyncCalls.some((c) => c.startsWith('isMemberAsync:')))
  assert.ok(asyncCalls.some((c) => c.startsWith('isRecordTakenByOtherWorkspaceAsync:')))
  assert.ok(asyncCalls.some((c) => c.startsWith('authorizeAsync:')))
  assert.ok(asyncCalls.some((c) => c.startsWith('collectionRecordOwnersAsync:')))
})

test('viewerCanReadSourceRecordAsync and viewerCanManageSourceAsync work with minimal async stubs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-rbac-async-stub-'))
  tempDirs.push(dir)
  process.env.BIU_ONLINE = '1'

  const ctx = new Context()
  stubHub(ctx)

  class MinimalAsyncStubAccount extends Service {
    store = {
      isSuperAdminAsync: async () => false,
      isMemberAsync: async (acc: string, ws: string) => acc === 'ada' && ws === 'ws-1',
      isRecordTakenByOtherWorkspaceAsync: async (_ws: string, _col: string, id: string) => id === 'taken',
      collectionRecordOwnersAsync: async () => new Map([['owned-plugin', 'ada']]),
      tenantForRecordAsync: async () => null,
      authorization: {
        authorizeAsync: async (actor: { accountId: string }, action: string) => ({
          allowed: actor.accountId === 'ada' && (action === 'resource:read' || action === 'resource:update'),
        }),
      },
    }
    constructor(c: Context) {
      super(c, 'account')
    }
  }
  new MinimalAsyncStubAccount(ctx)

  const store = new PluginStoreService(
    ctx,
    join(dir, '.plugin'),
    join(dir, 'store.json'),
    join(dir, '.plugin-dev'),
  ).open()

  await runWithAccount('ada', () =>
    runWithRequestWorkspace('ws-1', async () => {
      assert.equal(await store.viewerCanReadSourceRecordAsync('owned-plugin'), true)
      assert.equal(await store.viewerCanManageSourceAsync('owned-plugin'), true)
      assert.equal(await store.viewerCanReadSourceRecordAsync('taken'), false)
      assert.equal(await store.viewerCanManageSourceAsync('taken'), false)
      // Unattached plugin checks resource:create which returns false in this stub
      assert.equal(await store.viewerCanManageSourceAsync('brand-new'), false)
    }),
  )
})
