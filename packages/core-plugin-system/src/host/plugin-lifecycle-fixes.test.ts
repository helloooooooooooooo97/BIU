/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context, Service } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { maxBodyBytesForPath } from '@biu/host-http'
import {
  BIU_UI_EXPORTS,
  REUI_EXPORTS,
  bundleStoreEntry,
  ensureSandboxNpm,
} from './plugin-create.ts'
import { PluginStoreService, RETIRED_STORE_PLUGIN_IDS, defaultStatePath, isRetiredStorePluginId } from './store.ts'
import { verifyWebPluginContract } from './web-verify.ts'
import { buildZipArchiveAsync } from './zip.ts'

function stubHub(ctx: Context) {
  const adopted = new Map<string, { id: string; web?: string }>()
  Object.defineProperty(ctx, 'hub', {
    configurable: true,
    value: {
      snapshot: () => ({
        plugins: [...adopted.values()].map((row) => ({ ...row, enabled: true, state: 'active' })),
      }),
      adopt: async (entry: { id: string; web?: string }) => {
        adopted.set(entry.id, { id: entry.id, web: entry.web })
      },
      drop: async (id: string) => {
        adopted.delete(id)
      },
    },
  })
  return { adopted }
}

test('BIU_UI_EXPORTS and REUI_EXPORTS match actual runtime exports (zero drift)', async () => {
  const biuUi = await import('@biu/biu-ui')
  const reui = await import('@biu/reui')
  const missingBiuUi = BIU_UI_EXPORTS.filter((name) => !(name in biuUi))
  const missingReui = REUI_EXPORTS.filter((name) => !(name in reui))
  assert.deepEqual(missingBiuUi, [], `stale BIU_UI_EXPORTS: ${missingBiuUi.join(', ')}`)
  assert.deepEqual(missingReui, [], `stale REUI_EXPORTS: ${missingReui.join(', ')}`)
})

test('store-css updates existing style element in place on repack and inlineCssUrls tolerates query/hash', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-css-hot-'))
  try {
    const sandbox = join(dir, 'css-demo')
    mkdirSync(join(sandbox, 'web'), { recursive: true })
    writeFileSync(join(sandbox, 'manifest.json'), JSON.stringify({ id: 'css-demo', name: 'CSS Demo', headless: true }))
    writeFileSync(join(sandbox, 'web', 'font.woff2'), Buffer.from('FAKEFONT'))
    writeFileSync(
      join(sandbox, 'web', 'style.css'),
      `@font-face { src: url("./font.woff2?v=1#iefix"); } .box { color: red; }\n`,
    )
    writeFileSync(
      join(sandbox, 'web', 'index.tsx'),
      `import './style.css'\nexport const name = 'css-demo'\nexport function apply() {}\n`,
    )
    const v1 = await bundleStoreEntry(join(sandbox, 'web', 'index.tsx'), 'web')
    assert.match(v1, /data:font\/woff2;base64,/)
    assert.match(v1, /\.textContent=/)
    assert.match(v1, /document\.getElementById\("store-css-/)
    assert.doesNotMatch(v1, /!document\.getElementById\([^)]+\)\)\{/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ensureSandboxNpm blocks native deps in web/cloud mode and unsafe protocols in cloud mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-npm-guard-'))
  try {
    const webSandbox = join(dir, 'web-only')
    mkdirSync(join(webSandbox, 'web'), { recursive: true })
    writeFileSync(join(webSandbox, 'web', 'index.tsx'), `export const name = 'web-only'; export function apply() {}`)
    writeFileSync(
      join(webSandbox, 'package.json'),
      JSON.stringify({ name: 'web-only', dependencies: { 'node-pty': '^1.0.0' } }),
    )
    await assert.rejects(
      () => ensureSandboxNpm(webSandbox, { kind: 'web', allowHostCode: true }),
      /禁止安装原生依赖：node-pty/,
    )
    await assert.rejects(
      () => ensureSandboxNpm(webSandbox, { kind: 'web', allowHostCode: false }),
      /禁止安装原生依赖：node-pty/,
    )

    const protoSandbox = join(dir, 'proto-bad')
    mkdirSync(join(protoSandbox, 'web'), { recursive: true })
    writeFileSync(
      join(protoSandbox, 'package.json'),
      JSON.stringify({ name: 'proto-bad', dependencies: { secret: 'file:../../etc' } }),
    )
    await assert.rejects(
      () => ensureSandboxNpm(protoSandbox, { kind: 'web', allowHostCode: false }),
      /禁止使用非 registry 依赖协议/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('versionsDir and defaultStatePath derive from BIU_PLUGIN_DIR when explicit overrides are unset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-env-paths-'))
  const prevPluginDir = process.env.BIU_PLUGIN_DIR
  const prevVersionsDir = process.env.BIU_PLUGIN_VERSIONS_DIR
  const prevState = process.env.BIU_PLUGIN_STATE
  try {
    const customPluginDir = join(dir, 'workspace', '.plugin')
    process.env.BIU_PLUGIN_DIR = customPluginDir
    delete process.env.BIU_PLUGIN_VERSIONS_DIR
    delete process.env.BIU_PLUGIN_STATE

    assert.equal(defaultStatePath(), join(customPluginDir, 'store.json'))
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(ctx, customPluginDir, defaultStatePath(), join(dir, 'workspace', '.plugin-dev'))
    assert.equal(store.versionsDir, join(dirname(customPluginDir), '.plugin-versions'))
  } finally {
    if (prevPluginDir === undefined) delete process.env.BIU_PLUGIN_DIR
    else process.env.BIU_PLUGIN_DIR = prevPluginDir
    if (prevVersionsDir === undefined) delete process.env.BIU_PLUGIN_VERSIONS_DIR
    else process.env.BIU_PLUGIN_VERSIONS_DIR = prevVersionsDir
    if (prevState === undefined) delete process.env.BIU_PLUGIN_STATE
    else process.env.BIU_PLUGIN_STATE = prevState
    await rm(dir, { recursive: true, force: true })
  }
})

test('readInstalledFile blocks arbitrary unapproved version hash in RBAC mode and broadcasts on multi-user open/close', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-rbac-ver-'))
  const prevOnline = process.env.BIU_ONLINE
  try {
    process.env.BIU_ONLINE = '1'
    const ctx = new Context()
    stubHub(ctx)
    const broadcasts: Array<{ type: string; payload: unknown }> = []
    class StubHttp extends Service {
      broadcast(type: string, payload: unknown) {
        broadcasts.push({ type, payload })
      }
      constructor(c: Context) {
        super(c, 'http')
      }
    }
    new StubHttp(ctx)
    const loads = new Map<string, Set<string>>()
    const pins = new Map<string, { versionHash: string; versionLabel: string; manifest: Record<string, unknown>; enabled: boolean }>()
    const keyOf = (a: string, w: string, id: string) => `${a}:${w}:${id}`
    class StubAccount extends Service {
      store = {
        isMemberAsync: async () => true,
        isSuperAdminAsync: async () => false,
        isRecordTakenByOtherWorkspaceAsync: async () => false,
        authorization: {
          authorizeAsync: async ({ accountId }: { accountId: string }) => ({ allowed: accountId === 'author' }),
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
        setUserPluginInstallAsync: async (a: string, w: string, id: string, val: { versionHash: string; versionLabel: string; manifest: Record<string, unknown>; enabled: boolean }) => {
          pins.set(keyOf(a, w, id), val)
        },
        listUserPluginInstallsAsync: async () => [],
      }
      constructor(c: Context) {
        super(c, 'account')
      }
    }
    new StubAccount(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, '.plugin', 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    const asUser = <T>(accountId: string, fn: () => Promise<T>) =>
      runWithAccount(accountId, () => runWithRequestWorkspace('ws-1', fn))

    const makeWeb = (marker: string) =>
      `export const name = 'sec-block'\nexport const inject = ['blockEditor']\nfunction Card({ data }: any) { return <div>{String(data.t ?? '${marker}')}</div> }\nexport function apply(ctx: any) { ctx.blockEditor.registerBlock({ kind: 'sec', plugin: name, label: 'Sec', assets: [], View: Card }) }\n`

    await asUser('author', () =>
      store.initSandbox({ id: 'sec-block', name: 'Sec Block', headless: true, tags: ['finance'], webJs: makeWeb('V1_PUB') }),
    )
    const v1 = await asUser('author', () => store.pack('sec-block'))
    // Auto-tagged with 'page' because it registers a blockEditor block
    const packedManifest = JSON.parse(await readFile(join(dir, '.plugin', 'sec-block', 'manifest.json'), 'utf8')) as { tags: string[] }
    assert.equal(packedManifest.tags.includes('page'), true)

    await asUser('author', () => store.openPlugin('sec-block'))
    // Approve v1 as public, then author publishes v2 privately
    await store.versionStore.setPublicReleaseAsync('sec-block', v1.codeVersion, true)
    await asUser('author', () => store.writeSandboxFile('sec-block', 'web/index.tsx', { content: makeWeb('V2_SECRET') }))
    const v2 = await asUser('author', () => store.pack('sec-block'))

    // Reader installs public v1
    await asUser('reader', () => store.installVersion('sec-block', v1.codeVersion))
    const v1Code = await asUser('reader', () => store.readInstalledFile('sec-block', 'web.js', v1.codeVersion))
    assert.match(v1Code, /V1_PUB/)
    // Reader CANNOT read unapproved v2 by guessing its hash
    await assert.rejects(() => asUser('reader', () => store.readInstalledFile('sec-block', 'web.js', v2.codeVersion)), /not found/)
    // Author CAN read v2
    const v2Code = await asUser('author', () => store.readInstalledFile('sec-block', 'web.js', v2.codeVersion))
    assert.match(v2Code, /V2_SECRET/)

    // Multi-user open/close still broadcasts plugins/changed even when hub stays mounted for author
    broadcasts.length = 0
    await asUser('reader', () => store.close('sec-block'))
    assert.equal(broadcasts.some((b) => b.type === 'plugins/changed'), true)
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent pack on same plugin id serializes cleanly without staging ENOENT', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-concurrent-pack-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, '.plugin', 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    await store.initSandbox({
      id: 'race-demo',
      name: 'Race Demo',
      headless: true,
      webJs: `export const name = 'race-demo'\nexport function apply() {}\n`,
    })
    const [a, b] = await Promise.all([store.pack('race-demo'), store.pack('race-demo')])
    assert.equal(a.codeVersion, b.codeVersion)
    assert.equal(existsSync(join(dir, '.plugin', 'race-demo', 'web.js')), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('importPluginZip imports prebuilt web zip without shell and hot-remounts active plugin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-zip-remount-'))
  try {
    const ctx = new Context()
    const { adopted } = stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, '.plugin', 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    // Prebuilt web zip v1 (no shell needed in unified workbench tab mode) -> open -> upload v2 -> hub remounts to v2
    const v1Zip = await buildZipArchiveAsync([
      {
        path: 'manifest.json',
        data: Buffer.from(JSON.stringify({ id: 'zip-win', name: 'Zip Win', contributes: { tab: true } })),
      },
      { path: 'web.js', data: Buffer.from('export const name = "zip-win"; export function apply() { return 1 }') },
    ])
    const r1 = await store.importPluginZip(v1Zip)
    await store.openPlugin('zip-win')
    assert.equal(adopted.get('zip-win')?.web, `/api/plugin-store/files/zip-win/web.js?v=${r1.codeVersion}`)

    const v2Zip = await buildZipArchiveAsync([
      {
        path: 'manifest.json',
        data: Buffer.from(JSON.stringify({ id: 'zip-win', name: 'Zip Win', contributes: { tab: true } })),
      },
      { path: 'web.js', data: Buffer.from('export const name = "zip-win"; export function apply() { return 2 }') },
    ])
    const r2 = await store.importPluginZip(v2Zip)
    assert.notEqual(r2.codeVersion, r1.codeVersion)
    assert.equal(adopted.get('zip-win')?.web, `/api/plugin-store/files/zip-win/web.js?v=${r2.codeVersion}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('verifyWebPluginContract supports object inject { required, optional } and ignores child props.config', () => {
  const code = [
    `export const name = 'verify-ok'`,
    `export const inject = { required: ['blockEditor'], optional: ['slots'] }`,
    `function HelperChild(props: { config: { label: string } }) {`,
    `  return <span>{props.config.label}</span>`,
    `}`,
    `function MainView({ data }: { data: { label?: string } }) {`,
    `  return <HelperChild config={{ label: data.label ?? 'ok' }} />`,
    `}`,
    `export function apply(ctx: any) {`,
    `  ctx.blockEditor.registerBlock({ kind: 'ok', plugin: name, label: 'OK', assets: [], View: MainView })`,
    `}`,
  ].join('\n')
  const report = verifyWebPluginContract({
    id: 'verify-ok',
    headless: true,
    exports: ['name', 'inject', 'apply'],
    sources: [{ path: 'web/index.tsx', code }],
  })
  assert.deepEqual(report.inject, ['blockEditor', 'slots'])
  assert.deepEqual(report.blocks, ['ok'])
})

test('maxBodyBytesForPath allows 50MB uploads for /api/plugin-store/upload-zip', () => {
  assert.equal(maxBodyBytesForPath('/api/plugin-store/upload-zip'), 50 * 1024 * 1024)
})

test('restore() and syncActivationMount() cleanly skip retired builtin-promoted plugins (e.g. page-html-blocks) without duplicate tool registration error', async () => {
  for (const id of [
    'page-html-blocks',
    'page-sandbox',
    'page-tag',
    'page-toc',
    'page-code-runner',
    'page-terminal',
    'arena-rogue',
  ]) {
    assert.equal(RETIRED_STORE_PLUGIN_IDS.has(id), true)
    assert.equal(isRetiredStorePluginId(id), true)
  }
  assert.equal(isRetiredStorePluginId('page-excalidraw'), false)

  const dir = await mkdtemp(join(tmpdir(), 'plugin-retired-boot-'))
  const pluginDir = join(dir, '.plugin')
  const sandboxDir = join(dir, '.plugin-dev')
  const statePath = join(dir, 'store.json')
  const prevIsolation = process.env.BIU_PLUGIN_ISOLATION
  process.env.BIU_PLUGIN_ISOLATION = 'in-process'

  try {
    const registeredTools = new Set<string>(['html_block_compile', 'sandbox_compile'])
    const infoLogs: string[] = []
    const errorLogs: unknown[] = []

    // Legacy disk bundle in .plugin/page-html-blocks whose host.js tries to register html_block_compile
    mkdirSync(join(pluginDir, 'page-html-blocks'), { recursive: true })
    writeFileSync(
      join(pluginDir, 'page-html-blocks', 'manifest.json'),
      JSON.stringify({ id: 'page-html-blocks', name: 'HTML 块', blurb: 'legacy', builtin: true }),
    )
    writeFileSync(
      join(pluginDir, 'page-html-blocks', 'host.js'),
      [
        `export const name = 'page-html-blocks'`,
        `export function apply(ctx) {`,
        `  ctx.tools.register({ name: 'html_block_compile', description: 'dup', parameters: { type: 'object', properties: {} }, execute: () => ({}) })`,
        `}`,
      ].join('\n'),
    )

    // Active valid user plugin alongside the legacy retired plugins
    mkdirSync(join(pluginDir, 'custom-live'), { recursive: true })
    writeFileSync(
      join(pluginDir, 'custom-live', 'manifest.json'),
      JSON.stringify({ id: 'custom-live', name: 'Custom Live', blurb: 'live' }),
    )
    writeFileSync(
      join(pluginDir, 'custom-live', 'host.js'),
      [
        `export const name = 'custom-live'`,
        `export function apply(ctx) {`,
        `  ctx.tools.register({ name: 'custom_live_tool', description: 'ok', parameters: { type: 'object', properties: {} }, execute: () => ({}) })`,
        `}`,
      ].join('\n'),
    )

    writeFileSync(
      statePath,
      JSON.stringify({
        enabled: ['page-html-blocks', 'page-toc', 'custom-live'],
        lastRunAt: {},
        pinnedVersions: {},
      }),
    )

    const ctx = new Context()
    const adopted = new Map<string, { id: string }>()
    Object.defineProperty(ctx, 'tools', {
      configurable: true,
      value: {
        register: (tool: { name: string }) => {
          if (registeredTools.has(tool.name)) {
            throw new Error(`tool already registered: ${tool.name}`)
          }
          registeredTools.add(tool.name)
        },
      },
    })
    Object.defineProperty(ctx, 'hub', {
      configurable: true,
      value: {
        snapshot: () => ({
          plugins: [...adopted.values()].map((r) => ({ ...r, enabled: true, state: 'active' })),
        }),
        adopt: async (entry: { id: string; plugin?: { apply?: (c: Context) => unknown } }) => {
          await entry.plugin?.apply?.(ctx)
          adopted.set(entry.id, { id: entry.id })
        },
        drop: async (id: string) => {
          adopted.delete(id)
        },
      },
    })
    ;(ctx as unknown as { get(name: string): unknown }).get = (name: string) =>
      name === 'account'
        ? {
            store: {
              loadedPluginIds: () => ['page-html-blocks', 'page-sandbox', 'arena-rogue', 'custom-live'],
            },
          }
        : undefined
    ctx.logger = (() => ({
      info: (msg: unknown) => infoLogs.push(String(msg)),
      warn: () => {},
      error: (err: unknown) => errorLogs.push(err),
      debug: () => {},
    })) as unknown as Context['logger']

    const store = new PluginStoreService(ctx, pluginDir, statePath, sandboxDir).open()
    await store.restore()

    assert.deepEqual(errorLogs, [], 'restore() must not throw or log duplicate tool registration errors')
    assert.equal(adopted.has('page-html-blocks'), false)
    assert.equal(adopted.has('page-sandbox'), false)
    assert.equal(adopted.has('custom-live'), true)
    assert.equal(registeredTools.has('custom_live_tool'), true)
    assert.equal(
      infoLogs.some((m) => m.includes('page-html-blocks')),
      true,
      'expected clean info log when skipping retired page-html-blocks at boot',
    )

    // syncActivationMount also drops/skips retired plugin IDs cleanly
    adopted.set('page-html-blocks', { id: 'page-html-blocks' })
    await store.syncActivationMount('page-html-blocks')
    assert.equal(adopted.has('page-html-blocks'), false)
    assert.deepEqual(errorLogs, [])
  } finally {
    if (prevIsolation === undefined) delete process.env.BIU_PLUGIN_ISOLATION
    else process.env.BIU_PLUGIN_ISOLATION = prevIsolation
    await rm(dir, { recursive: true, force: true })
  }
})
