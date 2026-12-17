/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { Context, Service } from 'cordis'
import { DATA_DIR_NAME, runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { fetchGitHubPluginZip } from './github-registry.ts'
import { withPluginPackLock } from './plugin-create.ts'
import { PluginStoreService } from './store.ts'
import { PluginVersionStore } from './version-store.ts'
import { buildZipArchiveAsync, parseZipArchiveAsync } from './zip.ts'

function stubHub(ctx: Context) {
  ;(ctx as unknown as { hub: unknown }).hub = {
    adopt: async () => {},
    drop: async () => {},
    snapshot: () => ({ plugins: [] }),
  }
}

describe('core-plugin-system concurrency & perf protections', () => {
  it('withPluginPackLock runs different pluginIds concurrently while serializing same pluginId', async () => {
    const order: string[] = []
    let samePluginActive = 0
    let samePluginMax = 0

    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })

    const slowA = withPluginPackLock('plugin-a', async () => {
      samePluginActive += 1
      samePluginMax = Math.max(samePluginMax, samePluginActive)
      order.push('a1-start')
      await slowGate
      order.push('a1-end')
      samePluginActive -= 1
    })

    const queuedA = withPluginPackLock('plugin-a', async () => {
      samePluginActive += 1
      samePluginMax = Math.max(samePluginMax, samePluginActive)
      order.push('a2-run')
      samePluginActive -= 1
    })

    const fastB = withPluginPackLock('plugin-b', async () => {
      order.push('b-run')
      // Release plugin-a only AFTER plugin-b runs, proving plugin-b was NOT blocked by plugin-a!
      releaseSlow()
    })

    await Promise.all([slowA, queuedA, fastB])
    assert.equal(samePluginMax, 1, 'same pluginId must remain strictly serialized')
    assert.ok(order.indexOf('b-run') < order.indexOf('a1-end'), 'different pluginId must run concurrently')
    assert.ok(order.indexOf('a1-end') < order.indexOf('a2-run'), 'queued task on same pluginId must wait')
  })

  it('github-registry extracts repo subdir zips asynchronously without blocking', async () => {
    const repoZip = await buildZipArchiveAsync([
      {
        path: 'demo-repo-main/plugins/hello/manifest.json',
        data: Buffer.from(JSON.stringify({ id: 'hello', name: 'Hello', blurb: 'test' }), 'utf8'),
      },
      {
        path: 'demo-repo-main/plugins/hello/web/index.tsx',
        data: Buffer.from(`export const name = 'hello'\nexport function apply() {}\n`, 'utf8'),
      },
    ])
    const res = await fetchGitHubPluginZip('https://github.com/acme/demo-repo/tree/main/plugins/hello', {
      fetcher: async () => new Response(new Uint8Array(repoZip), { status: 200 }),
    })
    const entries = await parseZipArchiveAsync(res.zipBuffer)
    const manifestEntry = entries.find((e) => e.path === 'manifest.json')
    assert.ok(manifestEntry)
    const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as { repository?: string; id?: string }
    assert.equal(manifest.id, 'hello')
    assert.equal(manifest.repository, 'https://github.com/acme/demo-repo')
  })

  it('PluginVersionStore caches readIndexAsync and invalidates cleanly on writes and invalidateIndex()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'plugin-vstore-cache-'))
    try {
      const vstore = new PluginVersionStore(dir)
      const empty1 = await vstore.readIndexAsync('demo-plugin')
      const empty2 = await vstore.readIndexAsync('demo-plugin')
      assert.equal(empty1, empty2, 'repeated readIndexAsync returns cached object')

      // Write takedown -> cache updates immediately
      await vstore.setTakedownAsync('demo-plugin', true, { reason: 'policy', by: 'admin' })
      const afterTd = await vstore.readIndexAsync('demo-plugin')
      assert.equal(afterTd.takedown?.active, true)
      assert.equal(afterTd.takedown?.reason, 'policy')
      assert.equal(await vstore.readIndexAsync('demo-plugin'), afterTd)

      // Update public releases -> cache updates immediately
      await vstore.setPublicReleaseAsync('demo-plugin', 'abcdef123456', true)
      assert.deepEqual(await vstore.getPublicReleaseHashesAsync('demo-plugin'), ['abcdef123456'])

      // invalidateIndex forces a fresh read from disk
      vstore.invalidateIndex('demo-plugin')
      const reloaded = await vstore.readIndexAsync('demo-plugin')
      assert.notEqual(reloaded, afterTd)
      assert.deepEqual(reloaded.publicReleases, ['abcdef123456'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('PluginStoreService caches isBuiltin with mtime invalidation and scopes personal/workspace broadcasts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'plugin-store-scope-'))
    const prevOnline = process.env.BIU_ONLINE
    try {
      process.env.BIU_ONLINE = '1'
      const ctx = new Context()
      stubHub(ctx)

      const calls: Array<{
        method: 'broadcast' | 'broadcastWorkspace'
        type: string
        payload: Record<string, unknown>
        workspaceId?: string
        accountId?: string
      }> = []

      class SpyHttp extends Service {
        broadcast(type: string, payload: Record<string, unknown>, workspaceId?: string, accountId?: string) {
          calls.push({ method: 'broadcast', type, payload, workspaceId, accountId })
        }
        broadcastWorkspace(workspaceId: string, type: string, payload: Record<string, unknown>) {
          calls.push({ method: 'broadcastWorkspace', type, payload, workspaceId })
        }
        constructor(c: Context) {
          super(c, 'http')
        }
      }
      new SpyHttp(ctx)

      const loads = new Map<string, Set<string>>()
      const pins = new Map<string, { versionHash: string; versionLabel: string; manifest: Record<string, unknown>; enabled: boolean }>()
      const keyOf = (a: string, w: string, id: string) => `${a}:${w}:${id}`

      class StubAccount extends Service {
        store = {
          isMemberAsync: async () => true,
          isSuperAdminAsync: async (a: string) => a === 'admin',
          isRecordTakenByOtherWorkspaceAsync: async () => false,
          tenantForRecordAsync: async (_col: string, id: string) =>
            id === 'ws-plugin' ? { workspaceId: 'ws-1', accountId: 'alice' } : null,
          authorization: {
            authorizeAsync: async () => ({ allowed: true }),
          },
          pluginLoadsForAsync: async (a: string, w: string) => [...(loads.get(`${a}:${w}`) ?? [])],
          loadedPluginIdsAsync: async () => [...new Set([...loads.values()].flatMap((s) => [...s]))],
          setPluginLoadAsync: async (a: string, w: string, id: string, on: boolean) => {
            const k = `${a}:${w}`
            const set = loads.get(k) ?? new Set<string>()
            if (on) set.add(id)
            else set.delete(id)
            loads.set(k, set)
          },
          canAccessPluginAsync: async (a: string, w: string, id: string) => Boolean(loads.get(`${a}:${w}`)?.has(id)),
          pinnedPluginVersionAsync: async (a: string, w: string, id: string) => pins.get(keyOf(a, w, id))?.versionHash ?? null,
          hasUserPluginInstallAsync: async (a: string, w: string, id: string) => pins.has(keyOf(a, w, id)),
          getUserPluginInstallAsync: async (a: string, w: string, id: string) => pins.get(keyOf(a, w, id)) ?? null,
          setUserPluginInstallAsync: async (
            a: string,
            w: string,
            id: string,
            val: { versionHash: string; versionLabel: string; manifest: Record<string, unknown>; enabled: boolean },
          ) => {
            pins.set(keyOf(a, w, id), val)
          },
          removeUserPluginInstallAsync: async (a: string, w: string, id: string) => {
            pins.delete(keyOf(a, w, id))
            loads.get(`${a}:${w}`)?.delete(id)
          },
          listUserPluginInstallsAsync: async () => [],
          hasAnyUserPluginInstallAsync: async () => false,
        }
        constructor(c: Context) {
          super(c, 'account')
        }
      }
      new StubAccount(ctx)

      let store!: PluginStoreService
      const fork = ctx.plugin((inner) => {
        store = new PluginStoreService(
          inner,
          join(dir, '.plugin'),
          join(dir, '.plugin', 'store.json'),
          join(dir, '.plugin-dev'),
        ).open()
      })
      await fork

      const asUser = <T>(accountId: string, fn: () => Promise<T>) =>
        runWithAccount(accountId, () => runWithRequestWorkspace('ws-1', fn))

      await asUser('alice', () =>
        store.initSandbox({
          id: 'ws-plugin',
          name: 'WS Plugin',
          headless: true,
          webJs: `export const name = 'ws-plugin'\nexport function apply() {}\n`,
        }),
      )
      await asUser('alice', () => store.pack('ws-plugin'))

      // 1. isBuiltin & isBuiltinAsync caching & mtime refresh
      assert.equal(await store.isBuiltinAsync('ws-plugin'), false)
      assert.equal(store.isBuiltin('ws-plugin'), false)
      assert.equal(store.isBuiltin('ws-plugin'), false)
      const manifestPath = join(dir, '.plugin-dev', 'ws-plugin', 'manifest.json')
      await writeFile(
        manifestPath,
        `${JSON.stringify({ id: 'ws-plugin', name: 'WS Plugin', blurb: 'x', builtin: true }, null, 2)}\n`,
      )
      const future = new Date(Date.now() + 5000)
      await utimes(manifestPath, future, future)
      assert.equal(await store.isBuiltinAsync('ws-plugin'), true)
      assert.equal(store.isBuiltin('ws-plugin'), true)
      // Reset back to non-builtin for broadcast scope tests
      await writeFile(
        manifestPath,
        `${JSON.stringify({ id: 'ws-plugin', name: 'WS Plugin', blurb: 'x' }, null, 2)}\n`,
      )
      const future2 = new Date(Date.now() + 10000)
      await utimes(manifestPath, future2, future2)
      assert.equal(await store.isBuiltinAsync('ws-plugin'), false)
      assert.equal(store.isBuiltin('ws-plugin'), false)

      // Drain any pending debounced fs.watch notification from the manifest writes above before checking openPlugin broadcasts.
      await new Promise((r) => setTimeout(r, 200))

      // 2. Personal openPlugin/close must broadcast ONLY to the acting account (private: true + accountId)
      calls.length = 0
      await asUser('alice', () => store.openPlugin('ws-plugin'))
      const openDb = calls.find((c) => c.type === 'database' && c.payload.private === true)
      const openChanged = calls.find((c) => c.type === 'plugins/changed')
      assert.equal(openDb?.accountId, 'alice')
      assert.equal(openDb?.workspaceId, 'ws-1')
      assert.equal(openDb?.payload.private, true)
      assert.equal(openChanged?.accountId, 'alice')
      assert.equal(openChanged?.workspaceId, 'ws-1')

      calls.length = 0
      await asUser('alice', () => store.close('ws-plugin'))
      assert.equal(calls.find((c) => c.type === 'plugins/changed')?.accountId, 'alice')

      // 3. Workspace uninstall must broadcast scoped to workspace (not global)
      calls.length = 0
      await asUser('alice', () => store.uninstall('ws-plugin'))
      const uninstChanged = calls.find((c) => c.type === 'plugins/changed')
      assert.equal(uninstChanged?.method, 'broadcastWorkspace')
      assert.equal(uninstChanged?.workspaceId, 'ws-1')

      // 4. notifySandboxChanged ignores node_modules churn and scopes workspace plugins
      // Drain any pending real fs.watch event from earlier manifest writes before testing directly
      await new Promise((r) => setTimeout(r, 200))
      calls.length = 0
      const notify = (store as unknown as { notifySandboxChanged: (f?: string) => void }).notifySandboxChanged.bind(store)
      notify('ws-plugin/node_modules/foo/index.js')
      await new Promise((r) => setTimeout(r, 160))
      assert.equal(calls.length, 0, 'node_modules churn must not trigger broadcasts')

      notify('ws-plugin/web/index.tsx')
      await new Promise((r) => setTimeout(r, 160))
      assert.equal(calls.length, 1)
      assert.equal(calls[0]?.method, 'broadcastWorkspace')
      assert.equal(calls[0]?.workspaceId, 'ws-1')

      await fork.dispose()
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists readReadme/writeReadme through injected SqlDriverPort cleanly across repeated calls', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'plugin-readme-pool-'))
    const sqlDriver = new SqliteAsyncDriver({ path: join(dir, DATA_DIR_NAME, 'biu.sqlite') })
    try {
      const ctx = new Context()
      stubHub(ctx)
      ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('sqlDriver', sqlDriver)
      let store!: PluginStoreService
      const fork = ctx.plugin((inner) => {
        store = new PluginStoreService(
          inner,
          join(dir, '.plugin'),
          join(dir, 'store.json'),
          join(dir, '.plugin-dev'),
        ).open()
      })
      await fork

      await store.writeReadme('demo', '# First\n')
      assert.equal(await store.readReadme('demo'), '# First\n')
      await store.writeReadme('demo', '# Second\n')
      assert.equal(await store.readReadme('demo'), '# Second\n')

      await fork.dispose()
    } finally {
      await sqlDriver.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
