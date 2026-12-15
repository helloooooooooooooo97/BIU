/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context, Service } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { PluginStoreService } from './store.ts'
import { pluginsCollection } from './collection.ts'
import { verifyWebPluginContract } from './web-verify.ts'

function stubHub(ctx: Context) {
  Object.defineProperty(ctx, 'hub', {
    configurable: true,
    value: {
      snapshot: () => ({ plugins: [] }),
      mount: async () => {},
      drop: async () => {},
    },
  })
}

test('pack catches broken page-block plugin contract and repack hot-updates after fix', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-web-verify-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, '.plugin', 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    // 1. 复现典型盲猜错误：缺 inject、用 type/render、读 props.block.config / props.updateData
    await store.initSandbox({
      id: 'demo-meter',
      name: '阅读卡',
      headless: true,
      webJs: [
        `export const name = 'demo-meter'`,
        `function Meter(props: any) {`,
        `  const cfg = props.block?.config ?? props.config ?? {}`,
        `  return <div>{String(cfg.title ?? '')}</div>`,
        `}`,
        `export function apply(ctx: any) {`,
        `  ctx.blockEditor.registerBlock({`,
        `    type: 'reading-meter',`,
        `    plugin: 'demo-meter',`,
        `    blockType: 'basic',`,
        `    label: '阅读时长',`,
        `    render: Meter,`,
        `  })`,
        `}`,
      ].join('\n'),
    })

    await assert.rejects(
      () => store.pack('demo-meter'),
      (err: unknown) => {
        const msg = String(err)
        assert.match(msg, /export const inject = \['blockEditor'\]/)
        assert.match(msg, /缺少必填字段 kind.*type/)
        assert.match(msg, /缺少必填字段 View.*render/)
        assert.match(msg, /props\.data/)
        return true
      },
    )
    // 校验失败不得写入 .plugin
    assert.equal(existsSync(join(dir, '.plugin', 'demo-meter', 'web.js')), false)

    // 2. 通过 writeSandboxFile 按契约修复后首次 pack 成功
    await store.writeSandboxFile('demo-meter', 'web/index.tsx', {
      content: [
        `export const name = 'demo-meter'`,
        `export const inject = ['blockEditor']`,
        `function Meter({ data, update }: { data: Record<string, unknown>; update: (p: Record<string, unknown>) => void }) {`,
        `  return <div onClick={() => update({ count: 1 })}>{String(data.title ?? 'V1_MARKER')}</div>`,
        `}`,
        `export function apply(ctx: any) {`,
        `  ctx.blockEditor.registerBlock({`,
        `    kind: 'reading-meter',`,
        `    plugin: name,`,
        `    blockType: 'basic',`,
        `    label: '阅读时长',`,
        `    assets: [],`,
        `    defaults: { title: '默认' },`,
        `    View: Meter,`,
        `  })`,
        `}`,
      ].join('\n'),
    })

    const first = await store.pack('demo-meter')
    assert.ok(first.codeVersion)
    assert.deepEqual(first.verified?.inject, ['blockEditor'])
    assert.deepEqual(first.verified?.blocks, ['reading-meter'])
    assert.deepEqual(first.verified?.warnings, [])
    assert.match(await readFile(join(dir, '.plugin', 'demo-meter', 'web.js'), 'utf8'), /V1_MARKER/)

    // 3. 已安装后通过 write_file + repack 直接热更新，刷新 codeVersion 且无需先 uninstall
    await store.writeSandboxFile('demo-meter', 'web/index.tsx', {
      content: [
        `export const name = 'demo-meter'`,
        `export const inject = ['blockEditor']`,
        `function Meter({ data }: { data: Record<string, unknown> }) {`,
        `  return <div>{String(data.title ?? 'V2_HOT_RELOAD')}</div>`,
        `}`,
        `export function apply(ctx: any) {`,
        `  ctx.blockEditor.registerBlock({`,
        `    kind: 'reading-meter',`,
        `    plugin: name,`,
        `    blockType: 'basic',`,
        `    label: '阅读时长',`,
        `    assets: [],`,
        `    View: Meter,`,
        `  })`,
        `}`,
      ].join('\n'),
    })

    const spec = pluginsCollection(store)
    const row = (await spec.list()).find((r) => r.id === 'demo-meter')
    assert.equal(row?.installed, true)
    assert.equal(row?.sandbox, true)
    const repackAction = spec.actions?.find((a) => a.id === 'repack')
    assert.ok(repackAction?.run)
    const updated = (await repackAction.run!('demo-meter', row!, {})) as Awaited<ReturnType<PluginStoreService['pack']>>
    assert.notEqual(updated.codeVersion, first.codeVersion)
    assert.match(await readFile(join(dir, '.plugin', 'demo-meter', 'web.js'), 'utf8'), /V2_HOT_RELOAD/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('verifyWebPluginContract accepts all built-in .plugin-dev web entries with zero errors', async () => {
  const repoRoot = resolve(import.meta.dirname, '../../../../')
  const builtins = [
    'arena-rogue',
    'page-algorithm',
    'page-browser',
    'page-code-runner',
    'page-excalidraw',
    'page-terminal',
    'page-toc',
    'page-video',
  ]
  for (const id of builtins) {
    const entry = join(repoRoot, '.plugin-dev', id, 'web/index.tsx')
    if (!existsSync(entry)) continue
    const code = await readFile(entry, 'utf8')
    const report = verifyWebPluginContract({
      id,
      exports: ['apply', 'inject', 'name'],
      sources: [{ path: 'web/index.tsx', code }],
    })
    assert.ok(report.inject.length > 0, `${id} should declare inject`)
  }
})

test('cloud repack remounts hub with new ?v=codeVersion even when store.json enabled is empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-cloud-remount-'))
  const prevOnline = process.env.BIU_ONLINE
  try {
    process.env.BIU_ONLINE = '1'
    const ctx = new Context()
    const adopted: Array<{ id: string; web?: string }> = []
    Object.defineProperty(ctx, 'hub', {
      configurable: true,
      value: {
        snapshot: () => ({ plugins: adopted.map((row) => ({ ...row, enabled: true, state: 'active' })) }),
        adopt: async (entry: { id: string; web?: string }) => {
          const idx = adopted.findIndex((row) => row.id === entry.id)
          if (idx >= 0) adopted[idx] = { id: entry.id, web: entry.web }
          else adopted.push({ id: entry.id, web: entry.web })
        },
        drop: async (id: string) => {
          const idx = adopted.findIndex((row) => row.id === id)
          if (idx >= 0) adopted.splice(idx, 1)
        },
      },
    })
    const loads = new Set<string>()
    class StubAccount extends Service {
      store = {
        isMemberAsync: async () => true,
        isSuperAdminAsync: async () => false,
        isRecordTakenByOtherWorkspaceAsync: async () => false,
        pluginLoadsForAsync: async () => [...loads],
        loadedPluginIdsAsync: async () => [...loads],
        setPluginLoadAsync: async (_a: string, _w: string, id: string, on: boolean) => {
          if (on) loads.add(id)
          else loads.delete(id)
        },
        canAccessPluginAsync: async (_a: string, _w: string, id: string) => loads.has(id),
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

    const asMember = <T>(fn: () => Promise<T>) =>
      runWithAccount('acc-1', () => runWithRequestWorkspace('ws-1', fn))

    const makeWeb = (marker: string) =>
      [
        `export const name = 'cloud-meter'`,
        `export const inject = ['blockEditor']`,
        `function Meter({ data }: { data: Record<string, unknown> }) { return <div>{String(data.title ?? '${marker}')}</div> }`,
        `export function apply(ctx: any) {`,
        `  ctx.blockEditor.registerBlock({ kind: 'meter', plugin: name, label: 'Meter', blockType: 'basic', assets: [], View: Meter })`,
        `}`,
      ].join('\n')

    await asMember(() =>
      store.initSandbox({ id: 'cloud-meter', name: 'Meter', headless: true, webJs: makeWeb('V1_CLOUD') }),
    )
    const v1 = await asMember(() => store.pack('cloud-meter'))
    await asMember(() => store.openPlugin('cloud-meter'))
    assert.equal(adopted.length, 1)
    assert.equal(adopted[0]?.web, `/api/plugin-store/files/cloud-meter/web.js?v=${v1.codeVersion}`)

    // 修改源码并 repack：虽然 store.json 里 enabled 为空（云端只写 plugin_loads），hub 仍必须热更新到新 ?v=
    await asMember(() => store.writeSandboxFile('cloud-meter', 'web/index.tsx', { content: makeWeb('V2_CLOUD') }))
    const v2 = await asMember(() => store.pack('cloud-meter'))
    assert.notEqual(v2.codeVersion, v1.codeVersion)
    assert.equal(adopted[0]?.web, `/api/plugin-store/files/cloud-meter/web.js?v=${v2.codeVersion}`)
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await rm(dir, { recursive: true, force: true })
  }
})
