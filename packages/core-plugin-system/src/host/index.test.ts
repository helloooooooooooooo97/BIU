/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import type { CatalogEntry } from '@biu/host-hub'
import { PluginStoreService, defaultPluginDir, defaultStatePath } from './index.ts'
import { hashInstalledPluginCode, storeFileCacheControl } from './store.ts'

function stubHub(ctx: Context) {
  const adopted: string[] = []
  const dropped: string[] = []
  const forks = new Map<string, CatalogEntry>()
  ;(ctx as unknown as { hub: unknown }).hub = {
    async adopt(entry: CatalogEntry) {
      forks.set(entry.id, entry)
      adopted.push(entry.id)
    },
    async drop(id: string) {
      forks.delete(id)
      dropped.push(id)
    },
    snapshot() {
      return {
        plugins: [...forks.values()].map((entry) => ({
          id: entry.id,
          enabled: true,
          state: 'active',
          web: entry.web,
        })),
      }
    },
  }
  return { adopted, dropped, forks }
}

test('builtin sandboxes stay in the plugin list without draft permission', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-builtin-'))
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  try {
    const ctx = new Context()
    stubHub(ctx)
    const sandbox = join(dir, '.plugin-dev')
    const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), sandbox).open()
    await mkdir(join(sandbox, 'api-playground'), { recursive: true })
    await mkdir(join(sandbox, 'my-draft'), { recursive: true })
    await writeFile(join(sandbox, 'api-playground', 'manifest.json'), `${JSON.stringify({
      id: 'api-playground',
      name: 'API 调试块',
      blurb: '调试',
      tags: [],
      author: 'BIU官方',
      authorUrl: 'https://github.com/helloooooooooooooo97/biu',
      builtin: true,
      createdAt: 1,
    })}\n`)
    await writeFile(join(sandbox, 'my-draft', 'manifest.json'), `${JSON.stringify({
      id: 'my-draft',
      name: '我的草稿',
      blurb: '草稿',
      tags: [],
      author: 'Ada',
      authorUrl: '',
      createdAt: 1,
    })}\n`)
    const rows = await store.listSandboxes()
    assert.deepEqual(rows.map((row) => row.id), ['api-playground'])
    assert.equal(store.isBuiltin('api-playground'), true)
    assert.equal(store.isBuiltin('my-draft'), false)
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account' ? { store: { isMemberAsync: async () => true } } : undefined
    const visible = await runWithAccount('ada', () => runWithRequestWorkspace('ws', () => store.listSandboxes()))
    assert.deepEqual(visible.map((row) => row.id).sort(), ['api-playground', 'my-draft'])
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('online members can open a sandbox without instance draft permission', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-sandbox-member-'))
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  try {
    const ctx = new Context()
    stubHub(ctx)
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account' ? { store: { isMemberAsync: async (accountId: string) => accountId === 'ada' } } : undefined
    const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await assert.rejects(
      () => runWithAccount('bob', () => runWithRequestWorkspace('ws', () => store.initSandbox({ id: 'bob-plug', name: 'Bob' }))),
      /需要登录/,
    )
    const created = await runWithAccount('ada', () =>
      runWithRequestWorkspace('ws', () => store.initSandbox({ id: 'ada-plug', name: 'Ada' })),
    )
    assert.equal(created.id, 'ada-plug')
    await access(join(dir, '.plugin-dev', 'ada-plug', 'manifest.json'))
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('online members cannot pack or uninstall a builtin plugin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-builtin-acl-'))
  const previous = process.env.BIU_ONLINE
  try {
    const ctx = new Context()
    stubHub(ctx)
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account'
        ? {
            store: {
              isMemberAsync: async () => true,
              isSuperAdminAsync: async (accountId?: string | null) => accountId === 'admin',
              forgetPluginLoadsAsync: async () => {},
              removePluginPackageAsync: async () => {},
              loadedPluginIdsAsync: async () => ['page-sandbox'],
            },
          }
        : undefined
    const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    process.env.BIU_ONLINE = '0'
    await store.initSandbox({
      id: 'page-sandbox',
      name: 'Sandbox',
      blurb: '内置',
      builtin: true,
      hostJs: 'export default function apply() {}\n',
    })
    process.env.BIU_ONLINE = '1'
    await assert.rejects(
      () => runWithAccount('ada', () => runWithRequestWorkspace('ws', () => store.pack('page-sandbox'))),
      /超级管理员/,
    )
    await runWithAccount('admin', () => runWithRequestWorkspace('ws', () => store.pack('page-sandbox')))
    await access(join(dir, '.plugin', 'page-sandbox', 'host.js'))
    await assert.rejects(
      () => runWithAccount('ada', () => runWithRequestWorkspace('ws', () => store.uninstall('page-sandbox'))),
      /超级管理员/,
    )
    await runWithAccount('admin', () => runWithRequestWorkspace('ws', () => store.uninstall('page-sandbox')))
    await assert.rejects(() => access(join(dir, '.plugin', 'page-sandbox', 'host.js')))
    await access(join(dir, '.plugin-dev', 'page-sandbox', 'manifest.json'))
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('online workspaces cannot overwrite, pack, open, close, or uninstall a plugin owned by another workspace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-cross-ws-acl-'))
  const previous = process.env.BIU_ONLINE
  try {
    const ctx = new Context()
    stubHub(ctx)
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account'
        ? {
            store: {
              isMemberAsync: async () => true,
              isSuperAdminAsync: async () => false,
              isRecordTakenByOtherWorkspaceAsync: async (ws: string, collection: string, id: string) =>
                collection === '/plugins' && id === 'ws-a-plug' && ws !== 'ws-a',
              setPluginLoadAsync: async () => {},
              pluginLoadsForAsync: async () => [],
              loadedPluginIdsAsync: async () => [],
              forgetPluginLoadsAsync: async () => {},
              removePluginPackageAsync: async () => {},
            },
          }
        : undefined
    const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    process.env.BIU_ONLINE = '1'
    await runWithAccount('ada', () =>
      runWithRequestWorkspace('ws-a', () =>
        store.initSandbox({
          id: 'ws-a-plug',
          name: 'Workspace A Plugin',
          blurb: 'A',
          headless: true,
          webJs: 'export function mount() {}\n',
        }),
      ),
    )
    await runWithAccount('ada', () => runWithRequestWorkspace('ws-a', () => store.pack('ws-a-plug')))
    await assert.rejects(
      () =>
        runWithAccount('bob', () =>
          runWithRequestWorkspace('ws-b', () =>
            store.initSandbox({
              id: 'ws-a-plug',
              name: 'Hijack',
              blurb: 'B',
              headless: true,
              webJs: 'export function mount() { throw new Error("hijacked") }\n',
            }),
          ),
        ),
      /其他空间占用/,
    )
    await assert.rejects(
      () => runWithAccount('bob', () => runWithRequestWorkspace('ws-b', () => store.pack('ws-a-plug'))),
      /其他空间占用/,
    )
    await assert.rejects(
      () => runWithAccount('bob', () => runWithRequestWorkspace('ws-b', () => store.openPlugin('ws-a-plug'))),
      /其他空间占用/,
    )
    await assert.rejects(
      () => runWithAccount('bob', () => runWithRequestWorkspace('ws-b', () => store.close('ws-a-plug'))),
      /其他空间占用/,
    )
    await assert.rejects(
      () => runWithAccount('bob', () => runWithRequestWorkspace('ws-b', () => store.uninstall('ws-a-plug'))),
      /其他空间占用/,
    )
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('online members can pack pure web plugins without instance install permission', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-member-'))
  const previous = process.env.BIU_ONLINE
  const members = new Set(['ada'])
  try {
    const ctx = new Context()
    stubHub(ctx)
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account'
        ? { store: { isMemberAsync: async (accountId: string) => members.has(accountId) } }
        : undefined
    const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    process.env.BIU_ONLINE = '1'
    await runWithAccount('ada', () =>
      runWithRequestWorkspace('ws', () =>
        store.initSandbox({
          id: 'pack-me',
          name: '打包',
          blurb: '成员可装纯前端插件',
          headless: true,
          webJs: 'export default function apply() {}\n',
        }),
      ),
    )
    await assert.rejects(
      () => runWithAccount('bob', () => runWithRequestWorkspace('ws', () => store.pack('pack-me'))),
      /需要登录/,
    )
    const packed = await runWithAccount('ada', () => runWithRequestWorkspace('ws', () => store.pack('pack-me')))
    assert.equal(packed.id, 'pack-me')
    await access(join(dir, '.plugin', 'pack-me', 'web.js'))
    await assert.rejects(() => access(join(dir, '.plugin', 'pack-me', 'host.js')))
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('cloud mode blocks non-builtin host.js in initSandbox, pack, openPlugin, and restore while keeping web-only and builtin plugins working', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-cloud-host-guard-'))
  const previous = process.env.BIU_ONLINE
  const pluginDir = join(dir, '.plugin')
  const sandboxDir = join(dir, '.plugin-dev')
  try {
    const ctx = new Context()
    const { adopted } = stubHub(ctx)
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account'
        ? {
            store: {
              isMemberAsync: async () => true,
              isSuperAdminAsync: async (accountId?: string | null) => accountId === 'admin',
              canAccessPluginAsync: async () => true,
              setPluginLoadAsync: async () => {},
              loadedPluginIdsAsync: async () => ['legacy-host-plug', 'web-only-plug'],
            },
          }
        : undefined
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), sandboxDir).open()

    // Desktop mode can author & pack full-stack host.js plugins
    process.env.BIU_ONLINE = '0'
    await store.initSandbox({
      id: 'legacy-host-plug',
      name: 'Legacy Host',
      blurb: '本机创建的服务端插件',
      hostJs: 'export default function apply() { globalThis.__cloudHostExecuted = true }\n',
    })
    await store.pack('legacy-host-plug')

    // Switch to cloud mode: non-builtin host.js must be rejected at every entry point
    process.env.BIU_ONLINE = '1'
    await assert.rejects(
      () =>
        runWithAccount('ada', () =>
          runWithRequestWorkspace('ws', () =>
            store.initSandbox({
              id: 'evil-host',
              name: 'Evil Host',
              hostJs: 'export default function apply() {}\n',
            }),
          ),
        ),
      /云端空间禁止/,
    )
    await assert.rejects(
      () => runWithAccount('ada', () => runWithRequestWorkspace('ws', () => store.pack('legacy-host-plug'))),
      /云端空间禁止/,
    )
    await assert.rejects(
      () => runWithAccount('ada', () => runWithRequestWorkspace('ws', () => store.openPlugin('legacy-host-plug'))),
      /云端空间禁止/,
    )
    await assert.rejects(
      () =>
        runWithAccount('ada', () =>
          runWithRequestWorkspace('ws', () => store.readInstalledFile('legacy-host-plug', 'host.js')),
        ),
      /not found/,
    )

    // Pure web-only user plugin still works end-to-end in cloud mode
    await runWithAccount('ada', () =>
      runWithRequestWorkspace('ws', () =>
        store.initSandbox({
          id: 'web-only-plug',
          name: 'Web Only',
          headless: true,
          webJs: 'export default function apply() {}\n',
        }),
      ),
    )
    await runWithAccount('ada', () => runWithRequestWorkspace('ws', () => store.pack('web-only-plug')))
    await runWithAccount('ada', () => runWithRequestWorkspace('ws', () => store.openPlugin('web-only-plug')))
    assert.ok(adopted.includes('web-only-plug'))

    // restore() in cloud mode skips non-builtin host.js without executing it, and restores web-only plugin
    const ctx2 = new Context()
    const { adopted: restored } = stubHub(ctx2)
    ;(ctx2 as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account'
        ? {
            store: {
              loadedPluginIdsAsync: async () => ['legacy-host-plug', 'web-only-plug'],
            },
          }
        : undefined
    const store2 = new PluginStoreService(ctx2, pluginDir, join(dir, 'store.json'), sandboxDir).open()
    await store2.restore()
    assert.equal(restored.includes('legacy-host-plug'), false)
    assert.equal(restored.includes('web-only-plug'), true)
    assert.equal((globalThis as { __cloudHostExecuted?: boolean }).__cloudHostExecuted, undefined)
  } finally {
    delete (globalThis as { __cloudHostExecuted?: boolean }).__cloudHostExecuted
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('default plugin dir is repo-root .plugin, not nested catalog', () => {
  const dir = defaultPluginDir().replace(/\\/g, '/')
  assert.equal(dir.endsWith('/.plugin') || dir.endsWith('.plugin'), true)
  assert.equal(dir.includes('plugin-catalog'), false)
  assert.equal(dir.includes('.biu'), false)
})

test('default store state is .plugin/store.json', () => {
  const path = defaultStatePath().replace(/\\/g, '/')
  assert.ok(path.endsWith('/.plugin/store.json') || path.endsWith('.plugin/store.json'))
})

test('restore skips a broken enabled plugin and continues', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-root-'))
  const pluginDir = join(dir, '.plugin')
  try {
    const ctx = new Context()
    const { adopted } = stubHub(ctx)
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'store-ok',
      name: 'Ok',
      hostJs: `export const name = 'store-ok'\nexport function apply() {}\n`,
    })
    await store.pack('store-ok')
    await store.openPlugin('store-ok')
    await store.initSandbox({
      id: 'store-bad',
      name: 'Bad',
      hostJs: `export const name = 'store-bad'\nexport function apply() {}\n`,
    })
    await store.pack('store-bad')
    await store.openPlugin('store-bad')
    await writeFile(join(pluginDir, 'store-bad', 'host.js'), 'throw new SyntaxError("nope")\n')
    const ctx2 = new Context()
    const { adopted: restored } = stubHub(ctx2)
    const store2 = new PluginStoreService(ctx2, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store2.restore()
    assert.ok(restored.includes('store-ok'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed open does not leave the plugin running', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-root-'))
  const pluginDir = join(dir, '.plugin')
  try {
    const ctx = new Context()
    const { dropped } = stubHub(ctx)
    const hub = (ctx as unknown as { hub: { adopt: (entry: CatalogEntry) => Promise<void> } }).hub
    hub.adopt = async () => {
      throw new Error('boom')
    }
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'store-fail',
      name: 'Fail',
      hostJs: `export const name = 'store-fail'\nexport function apply() {}\n`,
    })
    await store.pack('store-fail')
    await assert.rejects(() => store.openPlugin('store-fail'), /boom/)
    const row = (await store.list()).find((item) => item.id === 'store-fail')
    assert.equal(row?.enabled, false)
    assert.equal(row?.running, false)
    assert.ok(dropped.includes('store-fail'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('open rebuilds an install that is missing host.js and web.js', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-root-'))
  const pluginDir = join(dir, '.plugin')
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'store-repack',
      name: 'Repack',
      hostJs: `export const name = 'store-repack'\nexport function apply() {}\n`,
    })
    await store.pack('store-repack')
    await rm(join(pluginDir, 'store-repack', 'host.js'))
    await store.openPlugin('store-repack')
    const packed = await readFile(join(pluginDir, 'store-repack', 'host.js'), 'utf8')
    assert.match(packed, /store-repack/)
    const row = (await store.list()).find((item) => item.id === 'store-repack')
    assert.equal(row?.running, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('list skips an installed plugin whose directory was deleted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-gone-'))
  const pluginDir = join(dir, '.plugin')
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'keep-plug',
      name: 'Keep',
      hostJs: `export const name = 'keep-plug'\nexport function apply() {}\n`,
    })
    await store.pack('keep-plug')
    await store.initSandbox({
      id: 'page-terminal',
      name: 'Gone',
      hostJs: `export const name = 'page-terminal'\nexport function apply() {}\n`,
    })
    await store.pack('page-terminal')
    await rm(join(pluginDir, 'page-terminal'), { recursive: true, force: true })
    const rows = await store.list()
    assert.deepEqual(rows.map((row) => row.id), ['keep-plug'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('missing .plugin lists no plugins', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-root-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(ctx, join(dir, 'missing'), join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    assert.deepEqual(await store.list(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('close of a builtin plugin clears enabled so restore does not remount', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-builtin-stop-'))
  const pluginDir = join(dir, '.plugin')
  try {
    const ctx = new Context()
    const { dropped } = stubHub(ctx)
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'page-sandbox',
      name: 'Sandbox',
      builtin: true,
      hostJs: `export const name = 'page-sandbox'\nexport function apply() {}\n`,
    })
    await store.pack('page-sandbox')
    await store.openPlugin('page-sandbox')
    assert.equal((await store.list()).find((item) => item.id === 'page-sandbox')?.enabled, true)
    await store.close('page-sandbox')
    assert.ok(dropped.includes('page-sandbox'))
    assert.equal((await store.list()).find((item) => item.id === 'page-sandbox')?.enabled, false)
    await assert.rejects(() => store.destroy('page-sandbox'), /cannot delete built-in plugin/)
    const saved = JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')) as { enabled: string[] }
    assert.deepEqual(saved.enabled, [])
    const ctx2 = new Context()
    const { adopted } = stubHub(ctx2)
    const store2 = new PluginStoreService(ctx2, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store2.restore()
    assert.equal(adopted.includes('page-sandbox'), false)
    assert.equal((await store2.list()).find((item) => item.id === 'page-sandbox')?.name, 'Sandbox')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('member stop drops the hub when the last viewer stops a builtin plugin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-member-stop-'))
  const pluginDir = join(dir, '.plugin')
  const previous = process.env.BIU_ONLINE
  const loads = new Set<string>(['page-sandbox'])
  try {
    const ctx = new Context()
    const { dropped } = stubHub(ctx)
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account'
        ? {
            store: {
              isMemberAsync: async () => true,
              setPluginLoadAsync: async (_accountId: string, _workspaceId: string, id: string, on: boolean) => {
                if (on) loads.add(id)
                else loads.delete(id)
              },
              loadedPluginIdsAsync: async () => [...loads],
            },
          }
        : undefined
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'page-sandbox',
      name: 'Sandbox',
      builtin: true,
      hostJs: `export const name = 'page-sandbox'\nexport function apply() {}\n`,
    })
    await store.pack('page-sandbox')
    await store.openPlugin('page-sandbox')
    process.env.BIU_ONLINE = '1'
    await runWithAccount('ada', () => runWithRequestWorkspace('ws', () => store.close('page-sandbox')))
    assert.ok(dropped.includes('page-sandbox'))
    assert.equal(loads.has('page-sandbox'), false)
    assert.deepEqual((store as unknown as { state: { enabled: string[] } }).state.enabled, [])
    // Cloud mode seals local store.json writes: the pre-existing desktop store.json is not modified on Pod disk.
    const saved = JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')) as { enabled: string[] }
    assert.deepEqual(saved.enabled, ['page-sandbox'])
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('sandbox then pack writes .plugin/<id>/; close keeps code; uninstall deletes .plugin/<id>/', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-root-'))
  const pluginDir = join(dir, '.plugin')
  try {
    const ctx = new Context()
    const { adopted, dropped, forks } = stubHub(ctx)
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'store-echo',
      name: 'Echo',
      hostJs: `export const name = 'store-echo'\nexport function apply() {}\n`,
    })
    const created = await store.pack('store-echo')
    assert.equal(created.pluginPath, join(pluginDir, 'store-echo'))
    const echo = (await store.list()).find((item) => item.id === 'store-echo')
    assert.ok(echo)
    assert.equal(echo.enabled, false)

    const opened = await store.openPlugin('store-echo')
    assert.equal(opened?.enabled, true)
    const saved = JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')) as { enabled: string[] }
    assert.deepEqual(saved.enabled, ['store-echo'])
    assert.deepEqual(adopted, ['store-echo'])
    assert.equal(forks.get('store-echo')?.packageName, 'store:store-echo')
    assert.equal(forks.get('store-echo')?.web, undefined)
    assert.match(await store.readInstalledFile('store-echo', 'host.js'), /store-echo/)

    await store.close('store-echo')
    assert.deepEqual(dropped, ['store-echo'])
    assert.equal((await store.list()).find((item) => item.id === 'store-echo')?.enabled, false)
    await access(join(pluginDir, 'store-echo', 'host.js'))

    await store.uninstall('store-echo')
    assert.equal((await store.list()).find((item) => item.id === 'store-echo'), undefined)
    await assert.rejects(() => access(join(pluginDir, 'store-echo', 'host.js')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('uninstall deletes .plugin/<id>/ and leaves .plugin-dev/<id>/', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-root-'))
  const pluginDir = join(dir, '.plugin')
  const sandboxDir = join(dir, '.plugin-dev')
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), sandboxDir).open()
    await store.initSandbox({
      id: 'store-keep-src',
      name: 'Keep src',
      hostJs: `export const name = 'store-keep-src'\nexport function apply() {}\n`,
    })
    await store.pack('store-keep-src')
    await access(join(pluginDir, 'store-keep-src', 'host.js'))
    await access(join(sandboxDir, 'store-keep-src', 'host/index.ts'))
    await store.uninstall('store-keep-src')
    await assert.rejects(() => access(join(pluginDir, 'store-keep-src', 'host.js')))
    await access(join(sandboxDir, 'store-keep-src', 'host/index.ts'))
    await access(join(sandboxDir, 'store-keep-src', 'manifest.json'))
    const row = (await store.listSandboxes()).find((item) => item.id === 'store-keep-src')
    assert.ok(row)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('destroy deletes both the installed plugin and its sandbox', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-root-'))
  const pluginDir = join(dir, '.plugin')
  const sandboxDir = join(dir, '.plugin-dev')
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), sandboxDir).open()
    await store.initSandbox({
      id: 'store-gone',
      name: 'Gone',
      hostJs: `export const name = 'store-gone'\nexport function apply() {}\n`,
    })
    await store.pack('store-gone')
    await store.destroy('store-gone')
    await assert.rejects(() => access(join(pluginDir, 'store-gone', 'host.js')))
    await assert.rejects(() => access(join(sandboxDir, 'store-gone', 'manifest.json')))
    assert.equal((await store.list()).find((item) => item.id === 'store-gone'), undefined)
    assert.equal((await store.listSandboxes()).find((item) => item.id === 'store-gone'), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('versioned store web.js uses private immutable cache for content hashes only', () => {
  assert.equal(storeFileCacheControl('abc123def456'), 'private, max-age=31536000, immutable')
  assert.equal(storeFileCacheControl('latest'), 'no-store')
  assert.equal(storeFileCacheControl(''), 'no-store')
  assert.equal(storeFileCacheControl(null), 'no-store')
})

test('web-only plugin opens without host.js', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-root-'))
  try {
    const ctx = new Context()
    const { forks } = stubHub(ctx)
    const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'store-banner',
      name: 'Banner',
      webJs: `export const name = 'store-banner-web'\nexport const inject = ['slots']\nexport function apply() {}\n`,
    })
    await assert.rejects(() => store.pack('store-empty'), /sandbox not found/)
    await store.pack('store-banner')
    const sandboxes = await store.listSandboxes()
    assert.equal(sandboxes.find((row) => row.id === 'store-banner')?.hasWeb, true)
    await store.openPlugin('store-banner')
    const listed = (await store.list()).find((row) => row.id === 'store-banner')
    assert.ok(listed?.codeVersion)
    assert.match(listed.codeVersion, /^[0-9a-f]{12}$/)
    // web 入口会带上整包代码 hash（host + web），用于让前端在重打包后重新加载。
    assert.equal(
      forks.get('store-banner')?.web,
      `/api/plugin-store/files/store-banner/web.js?v=${listed.codeVersion}`,
    )
    assert.equal(listed.codeVersion, await hashInstalledPluginCode(join(dir, '.plugin', 'store-banner')))
    await assert.rejects(() => store.readInstalledFile('store-banner', 'host.js'))
    assert.match(await store.readInstalledFile('store-banner', 'web.js'), /store-banner-web/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('local host serves web.js for a loaded plugin that store.json did not enable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-loaded-web-'))
  const previous = process.env.BIU_ONLINE
  delete process.env.BIU_ONLINE
  try {
    const ctx = new Context()
    stubHub(ctx)
    const loaded = new Set(['page-algorithm'])
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account'
        ? {
            store: {
              loadedPluginIdsAsync: async () => [...loaded],
              canAccessPluginAsync: async () => false,
            },
          }
        : undefined
    const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'page-algorithm',
      name: '算法题卡片',
      headless: true,
      webJs: `export const name = 'page-algorithm'\nexport function apply() {}\n`,
    })
    await store.pack('page-algorithm')
    assert.equal((await store.list()).find((row) => row.id === 'page-algorithm')?.enabled, false)
    assert.match(await store.readInstalledFile('page-algorithm', 'web.js'), /page-algorithm/)
    loaded.delete('page-algorithm')
    await assert.rejects(() => store.readInstalledFile('page-algorithm', 'web.js'), /not found/)
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('local host serves web.js when this account loaded the plugin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-account-web-'))
  const previous = process.env.BIU_ONLINE
  delete process.env.BIU_ONLINE
  try {
    const ctx = new Context()
    stubHub(ctx)
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account'
        ? {
            store: {
              loadedPluginIdsAsync: async () => [],
              canAccessPluginAsync: async (accountId: string, workspaceId: string, pluginId: string) =>
                accountId === 'ada' && workspaceId === 'ws_local' && pluginId === 'page-sandbox',
            },
          }
        : undefined
    const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'page-sandbox',
      name: 'HTML 块',
      headless: true,
      webJs: `export const name = 'page-sandbox'\nexport function apply() {}\n`,
    })
    await store.pack('page-sandbox')
    const body = await runWithAccount('ada', () =>
      runWithRequestWorkspace('ws_local', () => store.readInstalledFile('page-sandbox', 'web.js')),
    )
    assert.match(body, /page-sandbox/)
    await assert.rejects(
      () => runWithAccount('bob', () => runWithRequestWorkspace('ws_local', () => store.readInstalledFile('page-sandbox', 'web.js'))),
      /not found/,
    )
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('online host still hides plugin files without this workspace load', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-online-web-'))
  const previous = process.env.BIU_ONLINE
  delete process.env.BIU_ONLINE
  try {
    const ctx = new Context()
    stubHub(ctx)
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account'
        ? {
            store: {
              isMemberAsync: async () => true,
              loadedPluginIdsAsync: async () => ['page-algorithm'],
              canAccessPluginAsync: async () => false,
            },
          }
        : undefined
    const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'page-algorithm',
      name: '算法题卡片',
      headless: true,
      webJs: `export const name = 'page-algorithm'\nexport function apply() {}\n`,
    })
    await store.pack('page-algorithm')
    process.env.BIU_ONLINE = '1'
    await assert.rejects(
      () => runWithAccount('ada', () => runWithRequestWorkspace('ws_cloud', () => store.readInstalledFile('page-algorithm', 'web.js'))),
      /not found/,
    )
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('codeVersion hashes host.js and web.js together', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-root-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const pluginDir = join(dir, '.plugin')
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await store.initSandbox({
      id: 'store-both',
      name: 'Both',
      hostJs: `export const name = 'store-both'\nexport function apply() {}\n`,
      webJs: `export const name = 'store-both-web'\nexport const inject = ['slots']\nexport function apply() {}\n`,
    })
    await store.pack('store-both')
    const packed = join(pluginDir, 'store-both')
    const before = await hashInstalledPluginCode(packed)
    const listed = (await store.list()).find((row) => row.id === 'store-both')
    assert.equal(listed?.codeVersion, before)
    assert.ok(listed?.hasHost)
    assert.ok(listed?.hasWeb)
    await writeFile(join(packed, 'host.js'), `export const name = 'store-both'\nexport function apply() { return 1 }\n`)
    const afterHost = await hashInstalledPluginCode(packed)
    assert.notEqual(afterHost, before)
    await writeFile(join(packed, 'web.js'), `export const name = 'store-both-web'\nexport function apply() { return 2 }\n`)
    const afterWeb = await hashInstalledPluginCode(packed)
    assert.notEqual(afterWeb, afterHost)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
