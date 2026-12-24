/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { PluginStoreService } from './index.ts'
import { inlineCssUrlsAsync, MAX_INLINE_CSS_ASSET_BYTES, withPluginPackLock } from './plugin-create.ts'
import { pluginsCollection } from './collection.ts'
import type { PluginStoreService as Store } from './store.ts'

function stubHub(ctx: Context) {
  ;(ctx as unknown as { hub: unknown }).hub = {
    adopt: async () => {},
    drop: async () => {},
    snapshot: () => ({ plugins: [] }),
  }
}

async function installViaSandbox(store: PluginStoreService, input: Parameters<PluginStoreService['initSandbox']>[0]) {
  await store.initSandbox(input)
  return store.pack(input.id)
}

test('list writes createdAt into old manifests and does not use directory ctime', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-created-at-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const pluginDir = join(dir, '.plugin')
    const idDir = join(pluginDir, 'store-old')
    const { mkdir, utimes } = await import('node:fs/promises')
    await mkdir(idDir, { recursive: true })
    await writeFile(
      join(idDir, 'manifest.json'),
      `${JSON.stringify({ id: 'store-old', name: 'Old', blurb: 'x', tags: [], author: '', authorUrl: '' }, null, 2)}\n`,
    )
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    const listed = await store.list()
    const createdAt = listed[0]?.createdAt
    assert.ok(typeof createdAt === 'number' && createdAt > 0)
    const onDisk = JSON.parse(await readFile(join(idDir, 'manifest.json'), 'utf8')) as { createdAt: number }
    assert.equal(onDisk.createdAt, createdAt)
    await utimes(idDir, 1, 1)
    await writeFile(join(idDir, 'host.js'), 'export const name = "store-old"\n')
    const ctx2 = new Context()
    stubHub(ctx2)
    const store2 = new PluginStoreService(ctx2, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    const listed2 = await store2.list()
    assert.equal(listed2[0]?.createdAt, createdAt)
    await writeFile(
      join(idDir, 'manifest.json'),
      `${JSON.stringify({ id: 'store-old', name: 'Old', blurb: 'x', tags: [], author: '', authorUrl: '', createdAt: 0 }, null, 2)}\n`,
    )
    const ctx3 = new Context()
    stubHub(ctx3)
    const store3 = new PluginStoreService(ctx3, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    const listed3 = await store3.list()
    assert.ok((listed3[0]?.createdAt ?? 0) > 0)
    const fixed = JSON.parse(await readFile(join(idDir, 'manifest.json'), 'utf8')) as { createdAt: number }
    assert.equal(fixed.createdAt, listed3[0]?.createdAt)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sandbox then pack compiles host source into .plugin/<id>/', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-create-small-'))
  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
  try {
    const ctx = new Context()
    stubHub(ctx)
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('sqlDriver', sqlDriver)
    const pluginDir = join(dir, '.plugin')
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await installViaSandbox(store, {
      id: 'store-echo',
      name: 'Echo',
      tags: ['tool', 'demo'],
      author: 'Biu',
      authorUrl: 'https://example.com',
      hostJs: `export const name = 'store-echo'\nexport function apply(ctx: { ok: boolean }) { return ctx.ok }`,
    })
    const manifest = JSON.parse(await readFile(join(pluginDir, 'store-echo', 'manifest.json'), 'utf8')) as {
      tags: string[]
      author: string
      createdAt: number
    }
    assert.deepEqual(manifest.tags, ['tool', 'demo'])
    assert.equal(manifest.author, 'Biu')
    assert.ok(manifest.createdAt > 0)
    const listed = await store.list()
    assert.equal(listed[0]?.createdAt, manifest.createdAt)
    assert.equal(listed[0]?.lastRunAt, null)
    const hostJs = await readFile(join(pluginDir, 'store-echo', 'host.js'), 'utf8')
    assert.match(hostJs, /\bapply\b/)
    assert.doesNotMatch(hostJs, /ctx: \{/)
    const readme = await readFile(join(pluginDir, 'store-echo', 'README.md'), 'utf8')
    assert.match(readme, /^# Echo\n/)
    await store.writeReadme('store-echo', '# Echo\n\n自定义介绍\n')
    assert.equal(await store.readReadme('store-echo'), '# Echo\n\n自定义介绍\n')
    assert.equal(await readFile(join(dir, '.plugin-dev', 'store-echo', 'README.md'), 'utf8'), '# Echo\n\n自定义介绍\n')
    await store.pack('store-echo')
    assert.equal(await readFile(join(pluginDir, 'store-echo', 'README.md'), 'utf8'), '# Echo\n\n自定义介绍\n')
    await store.initSandbox({ id: 'store-empty', name: 'Empty' })
    await assert.rejects(() => store.pack('store-empty'), /host\/index\.ts/)
  } finally {
    await sqlDriver.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('sandbox then pack allows web tab plugins without shell dimensions and emits contributes.tab', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-tab-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const pluginDir = join(dir, '.plugin')
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
    await installViaSandbox(store, {
      id: 'store-game',
      name: 'Game',
      webJs: `export const name = 'store-game'\nexport const inject = ['slots']\nfunction Game() { return null }\nexport function apply(ctx: any) { ctx.slots.place('workbench-tabs', Game, { key: 'plugin:store-game' }) }`,
    })
    const manifest = JSON.parse(await readFile(join(pluginDir, 'store-game', 'manifest.json'), 'utf8')) as {
      shell?: unknown
      contributes?: { tab?: boolean }
    }
    assert.equal(manifest.shell, undefined)
    assert.equal(manifest.contributes?.tab, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pack with web succeeds without manifest shell in unified tab mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-tab-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await store.initSandbox({ id: 'store-ui', name: 'UI' })
    const sandbox = join(dir, '.plugin-dev', 'store-ui')
    await mkdir(join(sandbox, 'web'), { recursive: true })
    await writeFile(
      join(sandbox, 'web/index.tsx'),
      `export const name = 'store-ui'\nexport function apply() {}\n`,
    )
    await store.pack('store-ui')
    const packed = JSON.parse(await readFile(join(dir, '.plugin', 'store-ui', 'manifest.json'), 'utf8')) as {
      contributes?: { tab?: boolean }
      shell?: unknown
    }
    assert.equal(packed.shell, undefined)
    assert.equal(packed.contributes?.tab, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sandbox and pack allow headless web plugins without contributes.tab', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-headless-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await installViaSandbox(store, {
      id: 'store-skin',
      name: 'Skin',
      headless: true,
      webJs: `export const name = 'store-skin'\nexport function apply() {}`,
    })
    const created = JSON.parse(await readFile(join(dir, '.plugin', 'store-skin', 'manifest.json'), 'utf8')) as {
      headless?: boolean
      contributes?: { tab?: boolean }
    }
    assert.equal(created.headless, true)
    assert.equal(created.contributes?.tab, undefined)
    const listed = await store.list()
    assert.equal(listed[0]?.headless, true)

    await store.initSandbox({ id: 'store-skin-src', name: 'Skin Src', headless: true })
    const sandbox = join(dir, '.plugin-dev', 'store-skin-src')
    await mkdir(join(sandbox, 'web'), { recursive: true })
    await writeFile(join(sandbox, 'web/index.tsx'), `export const name = 'store-skin-src'\nexport function apply() {}\n`)
    await store.pack('store-skin-src')
    const packed = JSON.parse(await readFile(join(dir, '.plugin', 'store-skin-src', 'manifest.json'), 'utf8')) as {
      headless?: boolean
      contributes?: { tab?: boolean }
    }
    assert.equal(packed.headless, true)
    assert.equal(packed.contributes?.tab, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('initSandbox writes source; pack bundles into .plugin/<id>/', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-create-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const pluginDir = join(dir, '.plugin')
    const sandboxDir = join(dir, '.plugin-dev')
    const store = new PluginStoreService(ctx, pluginDir, join(dir, 'store.json'), sandboxDir).open()
    const result = await store.initSandbox({
      id: 'store-echo',
      name: 'Echo',
      blurb: '回声',
      hostJs: `export const name = 'store-echo'\nexport function apply(ctx: { ok: boolean }) { return ctx.ok }`,
    })
    assert.equal(result.sandboxPath, join(sandboxDir, 'store-echo'))
    const sandboxPkg = JSON.parse(await readFile(join(sandboxDir, 'store-echo', 'package.json'), 'utf8')) as {
      name: string
      private: boolean
      dependencies: Record<string, string>
    }
    assert.equal(sandboxPkg.name, 'store-echo')
    assert.equal(sandboxPkg.private, true)
    assert.deepEqual(sandboxPkg.dependencies, {})
    const sandboxReadme = await readFile(join(sandboxDir, 'store-echo', 'README.md'), 'utf8')
    assert.match(sandboxReadme, /回声/)
    const packed = await store.pack('store-echo')
    assert.equal(packed.pluginPath, join(pluginDir, 'store-echo'))
    const manifest = JSON.parse(await readFile(join(pluginDir, 'store-echo', 'manifest.json'), 'utf8')) as {
      id: string
      name: string
    }
    assert.equal(manifest.id, 'store-echo')
    const hostJs = await readFile(join(pluginDir, 'store-echo', 'host.js'), 'utf8')
    assert.match(hostJs, /\bapply\b/)
    assert.doesNotMatch(hostJs, /ctx: \{/)
    const packedReadme = await readFile(join(pluginDir, 'store-echo', 'README.md'), 'utf8')
    assert.equal(packedReadme, sandboxReadme)
    const mp3 = join(sandboxDir, 'store-echo', 'bgm.MP3')
    await writeFile(mp3, Buffer.from('ID3', 'ascii'))
    await mkdir(join(sandboxDir, 'store-echo', 'assets'), { recursive: true })
    await writeFile(join(sandboxDir, 'store-echo', 'assets', 'loop.wav'), Buffer.from('RIFF'))
    await store.pack('store-echo')
    const packedMp3 = await readFile(join(pluginDir, 'store-echo', 'assets', 'bgm.mp3'))
    const packedWav = await readFile(join(pluginDir, 'store-echo', 'assets', 'loop.wav'))
    assert.equal(packedMp3.equals(Buffer.from('ID3', 'ascii')), true)
    assert.equal(packedWav.equals(Buffer.from('RIFF')), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pack bundles relative imports from sandbox', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await store.initSandbox({ id: 'store-math', name: 'Math' })
    const sandbox = join(dir, '.plugin-dev', 'store-math')
    await mkdir(join(sandbox, 'host'), { recursive: true })
    await writeFile(join(sandbox, 'host/util.ts'), `export const ping = 'pong'\n`)
    await writeFile(
      join(sandbox, 'host/index.ts'),
      `import { ping } from './util.ts'\nexport const name = 'store-math'\nexport function apply() { return ping }\n`,
    )
    await store.pack('store-math')
    const hostJs = await readFile(join(dir, '.plugin', 'store-math', 'host.js'), 'utf8')
    assert.match(hostJs, /pong/)
    assert.doesNotMatch(hostJs, /from ['"]\.\/util/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sandbox/pack live on the plugins collection, not as tools', () => {
  const spec = pluginsCollection({
    list: () => Promise.resolve([]),
    listSandboxes: () => Promise.resolve([]),
    readReadme: async () => '',
    writeReadme: async () => {},
    openPlugin() {},
    close() {},
    pack() {},
    uninstall() {},
    initSandbox: async () => ({ id: 'x', sandboxPath: '/tmp/x' }),
  } as unknown as Store)
  const ids = spec.actions?.map((item) => item.id) ?? []
  assert.deepEqual(ids, [
    'sandbox',
    'sandbox_files',
    'read_file',
    'write_file',
    'start',
    'stop',
    'pack',
    'repack',
    'uninstall',
    'versions',
    'install_version',
    'uninstall_mine',
    'rollback_source',
    'takedown',
    'lift_takedown',
    'import_github',
    'submit_public',
  ])
  const sandbox = spec.actions?.find((item) => item.id === 'sandbox')
  const pack = spec.actions?.find((item) => item.id === 'pack')
  assert.equal(spec.actions?.find((item) => item.id === 'create'), undefined)
  assert.equal(sandbox?.allowMissing, true)
  assert.match(JSON.stringify(sandbox?.parameters), /workbench-tabs/)
  assert.match(String(pack?.parameters?.description ?? ''), /host\/index\.ts/)
  assert.match(String(pack?.parameters?.description ?? ''), /每个沙箱都有 package.json/)
})

test('pack web jsx uses globalThis.React instead of bundling npm react', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-jsx-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await store.initSandbox({
      id: 'store-jsx',
      name: 'JSX',
    })
    const sandbox = join(dir, '.plugin-dev', 'store-jsx')
    await mkdir(join(sandbox, 'web'), { recursive: true })
    await writeFile(
      join(sandbox, 'web/index.tsx'),
      `export const name = 'store-jsx'\nexport const inject = ['slots']\nfunction Hi() { return <div data-testid="hi">hi</div> }\nexport function apply(ctx: { slots: { place: (name: string, Comp: unknown, opt: unknown) => void } }) {\n  ctx.slots.place('workbench-tabs', Hi, { key: 'plugin:store-jsx' })\n}\n`,
    )
    await store.pack('store-jsx')
    const webJs = await readFile(join(dir, '.plugin', 'store-jsx', 'web.js'), 'utf8')
    assert.match(webJs, /globalThis\.React/)
    assert.match(webJs, /createElement/)
    assert.doesNotMatch(webJs, /node_modules\/react/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pack maps react/jsx-runtime to globalThis.ReactJSXRuntime', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-jsx-rt-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await store.initSandbox({
      id: 'store-jsx-rt',
      name: 'JSXRT',
    })
    const sandbox = join(dir, '.plugin-dev', 'store-jsx-rt')
    await mkdir(join(sandbox, 'web'), { recursive: true })
    await writeFile(
      join(sandbox, 'web/index.tsx'),
      `import { jsx } from 'react/jsx-runtime'\nexport const name = 'store-jsx-rt'\nexport function apply() { return jsx('div', { children: 'hi' }, 'k') }\n`,
    )
    await store.pack('store-jsx-rt')
    const webJs = await readFile(join(dir, '.plugin', 'store-jsx-rt', 'web.js'), 'utf8')
    assert.match(webJs, /ReactJSXRuntime/)
    assert.doesNotMatch(webJs, /node_modules\/react/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pack bundles npm deps but keeps react on globalThis', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-npm-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await store.initSandbox({
      id: 'store-dep',
      name: 'Dep',
      headless: true,
    })
    const sandbox = join(dir, '.plugin-dev', 'store-dep')
    const pkg = join(dir, '.plugin-dev', 'store-dep', 'node_modules', 'tiny-ping')
    await mkdir(join(sandbox, 'web'), { recursive: true })
    await writeFile(join(sandbox, 'web/index.tsx'), `import { ping } from 'tiny-ping'\nimport { useMemo } from 'react'\nexport const name = 'store-dep'\nexport function apply() { return ping + useMemo(() => 1, []) }\n`)
    await mkdir(pkg, { recursive: true })
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'tiny-ping', type: 'module', main: 'index.js' }))
    await writeFile(join(pkg, 'index.js'), `export const ping = 'pong'\n`)
    await store.pack('store-dep')
    const webJs = await readFile(join(dir, '.plugin', 'store-dep', 'web.js'), 'utf8')
    assert.match(webJs, /pong/)
    assert.match(webJs, /globalThis\.React/)
    assert.doesNotMatch(webJs, /from ['"]react['"]/)
    assert.doesNotMatch(webJs, /from ['"]tiny-ping['"]/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pack installs sandbox package.json deps without host node_modules', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-sandbox-npm-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await store.initSandbox({
      id: 'store-file-dep',
      name: 'File dep',
      headless: true,
    })
    const sandbox = join(dir, '.plugin-dev', 'store-file-dep')
    const vendor = join(sandbox, 'vendor', 'tiny-ping')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(vendor, { recursive: true })
    await writeFile(join(vendor, 'package.json'), JSON.stringify({ name: 'tiny-ping', type: 'module', main: 'index.js' }))
    await writeFile(join(vendor, 'index.js'), `export const ping = 'from-sandbox'\n`)
    await writeFile(
      join(sandbox, 'package.json'),
      `${JSON.stringify({ name: 'store-file-dep', private: true, dependencies: { 'tiny-ping': 'file:./vendor/tiny-ping' } }, null, 2)}\n`,
    )
    await mkdir(join(sandbox, 'web'), { recursive: true })
    await writeFile(
      join(sandbox, 'web/index.tsx'),
      `import { ping } from 'tiny-ping'\nexport const name = 'store-file-dep'\nexport function apply() { return ping }\n`,
    )
    await store.pack('store-file-dep')
    const webJs = await readFile(join(dir, '.plugin', 'store-file-dep', 'web.js'), 'utf8')
    assert.match(webJs, /from-sandbox/)
    assert.doesNotMatch(webJs, /from ['"]tiny-ping['"]/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pack maps @biu/reui to globalThis.ReUI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-reui-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await store.initSandbox({ id: 'store-reui', name: 'Reui', headless: true })
    const sandbox = join(dir, '.plugin-dev', 'store-reui')
    await mkdir(join(sandbox, 'web'), { recursive: true })
    await writeFile(
      join(sandbox, 'web/index.tsx'),
      `import { Button, ReUI } from '@biu/reui'\nexport const name = 'store-reui'\nexport function apply() { return { Button, ReUI } }\n`,
    )
    await store.pack('store-reui')
    const webJs = await readFile(join(dir, '.plugin', 'store-reui', 'web.js'), 'utf8')
    assert.match(webJs, /globalThis\.ReUI/)
    assert.doesNotMatch(webJs, /from"@biu\/reui"/)
    assert.doesNotMatch(webJs, /\.rui-root\{/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pack maps @biu/biu-ui to globalThis.BiuUi', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-biu-ui-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await store.initSandbox({ id: 'store-ui', name: 'Ui', headless: true })
    const sandbox = join(dir, '.plugin-dev', 'store-ui')
    await mkdir(join(sandbox, 'web'), { recursive: true })
    await writeFile(
      join(sandbox, 'web/index.tsx'),
      `import { Calendar, ConfirmDialog, Image, TagChip } from '@biu/biu-ui'\nexport const name = 'store-ui'\nexport function apply() { return { Calendar, ConfirmDialog, Image, TagChip } }\n`,
    )
    await store.pack('store-ui')
    const webJs = await readFile(join(dir, '.plugin', 'store-ui', 'web.js'), 'utf8')
    assert.match(webJs, /globalThis\.BiuUi/)
    assert.doesNotMatch(webJs, /from"@biu\/biu-ui"/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pack rejects @biu imports', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-biu-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await store.initSandbox({ id: 'store-biu', name: 'Biu', headless: true })
    const sandbox = join(dir, '.plugin-dev', 'store-biu')
    await mkdir(join(sandbox, 'web'), { recursive: true })
    await writeFile(
      join(sandbox, 'web/index.tsx'),
      `import { foo } from '@biu/web-slots'\nexport const name = 'store-biu'\nexport function apply() { return foo }\n`,
    )
    await assert.rejects(() => store.pack('store-biu'), /@biu\/web-slots/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent pack of every sandbox plugin finishes', async () => {
  const root = resolve(import.meta.dirname, '../../../..')
  const sandboxDir = join(root, '.plugin-dev')
  const ids = (await readdir(sandboxDir)).filter((name) => existsSync(join(sandboxDir, name, 'manifest.json'))).sort()
  assert.ok(ids.length >= 5)
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-all-'))
  const ctx = new Context()
  stubHub(ctx)
  const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), sandboxDir).open()
  try {
    const results = await Promise.all(
      ids.map(async (id) => {
        try {
          await store.pack(id)
          return { id, ok: true as const }
        } catch (error) {
          return { id, ok: false as const, error: error instanceof Error ? error.message : String(error) }
        }
      }),
    )
    const failed = results.filter((item) => !item.ok)
    assert.deepEqual(failed, [], failed.map((item) => `${item.id}: ${item.error}`).join('\n'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 300_000)

test('plugin pack lock runs one bundle at a time', async () => {
  let current = 0
  let max = 0
  await Promise.all(
    [0, 1, 2, 3].map(() =>
      withPluginPackLock(async () => {
        current += 1
        max = Math.max(max, current)
        await new Promise((resolve) => setTimeout(resolve, 30))
        current -= 1
      }),
    ),
  )
  assert.equal(max, 1)
  assert.equal(current, 0)
})

test('native esbuild starts its platform binary without a PATH node executable', () => {
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import('esbuild').then(({ transform }) => transform('const n: number = 1', { loader: 'ts' }))`,
    ],
    {
      cwd: resolve(import.meta.dirname, '../../../..'),
      env: { ...process.env, PATH: '/path-without-node' },
      stdio: 'pipe',
    },
  )
})

test('excalidraw board onChange does not setState', async () => {
  const src = await readFile(resolve(import.meta.dirname, '../../../../.plugin-dev/page-excalidraw/web/index.tsx'), 'utf8')
  const onChange = src.match(/const onChange = useCallback\([\s\S]*?\}, \[file\]\)/)?.[0]
  assert.ok(onChange)
  assert.doesNotMatch(onChange, /setScene/)
  assert.match(onChange, /saveScene/)
  assert.match(src, /function reloadHost/)
  assert.match(src, /appliedEtag/)
  assert.match(src, /function parkHost/)
  assert.match(src, /parkHost\(host\)/)
  assert.match(src, /data-page-block-expand/)
  assert.match(src, /host\.expanded = false/)
  assert.match(src, /export const inject/)
  assert.match(src, /View: Board/)
})

test('excalidraw board keeps expanded chrome synced and strips zenModeEnabled/viewModeEnabled', async () => {
  const src = await readFile(resolve(import.meta.dirname, '../../../../.plugin-dev/page-excalidraw/web/index.tsx'), 'utf8')
  const viewportSet = src.match(/const VIEWPORT_KEYS = new Set\(\[[\s\S]*?\]\)/)?.[0]
  assert.ok(viewportSet)
  assert.match(viewportSet, /'zenModeEnabled'/)
  assert.match(viewportSet, /'viewModeEnabled'/)

  const stamp = src.match(/function stampHostChrome[\s\S]*?\n\}/)?.[0]
  assert.ok(stamp)
  assert.match(stamp, /el\.dataset\.excalidrawExpanded = host\.expanded \? '1' : '0'/)

  const paint = src.match(/function paintHost[\s\S]*?\n\}/)?.[0]
  assert.ok(paint)
  assert.match(paint, /stampHostChrome\(host\)/)

  const scene = src.match(/function sceneData[\s\S]*?\n\}/)?.[0]
  assert.ok(scene)
  assert.match(scene, /zenModeEnabled:\s*false/)
  assert.match(scene, /viewModeEnabled:\s*false/)

  assert.match(src, /appState:\s*\{\s*zenModeEnabled:\s*false,\s*viewModeEnabled:\s*false\s*\}/)
  assert.match(src, /let active = true/)
  assert.match(src, /if \(!active \|\| hosts\.get\(file\) !== host\) return/)
})

test('inlineCssUrlsAsync inlines small in-sandbox assets and blocks traversal, symlinks, and oversized files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-css-inline-'))
  try {
    const outsideSecret = join(dir, 'secret.txt')
    await writeFile(outsideSecret, 'TOP_SECRET_HOST_DATA')

    const sandbox = join(dir, 'sandbox')
    await mkdir(join(sandbox, 'web'), { recursive: true })
    await writeFile(join(sandbox, 'manifest.json'), JSON.stringify({ id: 'css-test', name: 'CSS' }))

    const smallPng = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    await writeFile(join(sandbox, 'web', 'ok.png'), smallPng)
    await writeFile(join(sandbox, 'web', 'huge.png'), Buffer.alloc(MAX_INLINE_CSS_ASSET_BYTES + 1, 0x41))
    await symlink(outsideSecret, join(sandbox, 'web', 'escape-link.png'))

    const cssFile = join(sandbox, 'web', 'style.css')
    const css = [
      `.ok { background: url('./ok.png'); }`,
      `.trav { background: url('../../secret.txt'); }`,
      `.sym { background: url('./escape-link.png'); }`,
      `.huge { background: url('./huge.png'); }`,
    ].join('\n')

    const out = await inlineCssUrlsAsync(css, cssFile, sandbox)
    assert.match(out, /data:image\/png;base64,iVBORw==/)
    assert.doesNotMatch(out, /VE9QX1NFQ1JFVF9IT1NUX0RBVEE/)
    assert.match(out, /url\('\.\.\/\.\.\/secret\.txt'\)/)
    assert.match(out, /url\('\.\/escape-link\.png'\)/)
    assert.match(out, /url\('\.\/huge\.png'\)/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
