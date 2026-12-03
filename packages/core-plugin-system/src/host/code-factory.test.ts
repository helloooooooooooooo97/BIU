// @vitest-environment node
import { afterAll, beforeAll, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, type Plugin } from 'cordis'
import { DatabaseService } from '../../../core-file-system/src/host/index.ts'
import { wrapStorePlugin } from '../../../host-hub/src/host/store-context.ts'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { PluginStoreService } from './store.ts'
import type { FactoryState, PageWalker } from '../../../../.plugin-dev/code-factory/host/index.ts'

function createPagesCollection() {
  let seq = 0
  const rows = new Map<string, Record<string, unknown>>()
  return {
    rows,
    spec: {
      id: 'pages',
      path: '/pages',
      label: '页面',
      schema: {
        builtins: ['tag', 'audit'] as const,
        contentField: 'body',
        fields: {
          ...REQUIRED_RECORD_FIELDS,
          title: { type: 'string' as const, label: '标题', writable: true },
          body: { type: 'string' as const, label: '正文', writable: true },
        },
      },
      records: { create: true, update: true, delete: true },
      list: () => [...rows.values()] as { id: string }[],
      get: (id: string) => rows.get(id) as { id: string } | undefined,
      create: (items: Array<Record<string, unknown>>) =>
        items.map((item) => {
          const id = String(item.id ?? `p-${++seq}`)
          const rec = { ...item, id, title: String(item.title ?? '未命名') }
          rows.set(id, rec)
          return rec as { id: string }
        }),
      update: (id: string, patch: Record<string, unknown>) => {
        const prev = rows.get(id)
        if (!prev) throw new Error(`missing page ${id}`)
        const next = { ...prev, ...patch, id }
        rows.set(id, next)
        return next as { id: string }
      },
      remove: (query?: { ids?: string[] }) => {
        for (const id of query?.ids ?? []) rows.delete(id)
      },
    },
  }
}

let tempRoot = ''
beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'code-factory-test-'))
})
afterAll(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
})

test('code-factory packs cleanly, mounts in StoreCapability sandbox, and flows real BIU Page walkers across factories', async () => {
  const repoRoot = resolve(import.meta.dirname, '../../../../')
  const pluginDir = join(tempRoot, 'plugins')
  const packCtx = new Context()
  const store = new PluginStoreService(
    packCtx,
    pluginDir,
    join(tempRoot, 'store.json'),
    join(repoRoot, '.plugin-dev'),
  ).open()
  const packed = await store.pack('code-factory')
  assert.equal(packed.id, 'code-factory')
  const manifest = JSON.parse(await readFile(join(pluginDir, 'code-factory', 'manifest.json'), 'utf8')) as { name: string }
  assert.equal(manifest.name, '代码工厂')
  assert.ok((await stat(join(pluginDir, 'code-factory', 'web.js'))).size > 0)

  const ctx = new Context()
  const routes = new Map<string, (route: unknown) => Promise<void> | void>()
  ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('http', {
    route(method: string, path: string, handler: (route: unknown) => Promise<void> | void) {
      routes.set(`${method.toUpperCase()} ${path}`, handler)
    },
    broadcast: () => {},
  })

  const pages = createPagesCollection()
  const db = new DatabaseService(ctx)
  db.register(pages.spec)

  const mod = (await import(pathToFileURL(join(pluginDir, 'code-factory', 'host.js')).href)) as Plugin
  await ctx.plugin(wrapStorePlugin(mod, 'code-factory'))

  const call = async (key: string, opts: { body?: unknown; query?: string } = {}) => {
    const handler = routes.get(key)
    assert.ok(handler, `missing route ${key}`)
    let status = 0
    let data: unknown
    await handler({
      req: { headers: { 'x-biu-workspace': 'ws-demo' } },
      query: new URLSearchParams(opts.query ?? ''),
      json: async () => opts.body ?? {},
      send: (s: number, b: unknown) => { status = s; data = b },
    })
    return { status, data }
  }

  // 1. 初始状态自动带 5 站经典生产线
  const s0 = await call('GET /api/code-factory/state')
  assert.equal(s0.status, 200)
  const st0 = s0.data as FactoryState
  assert.equal(st0.buildings.length, 5)
  assert.equal(st0.links.length, 4)

  // 2. 上游「灵感穹顶」产出 1 个真实 BIU Page 小人
  const pRes = await call('POST /api/code-factory/produce', {
    body: { buildingId: 'b-product', title: '测试产线需求' },
  })
  assert.equal(pRes.status, 200)
  const { walker } = pRes.data as { walker: PageWalker }
  assert.equal(walker.stage, 'product')
  assert.equal(walker.toBuildingId, 'b-design')
  assert.equal(pages.rows.size, 1)
  assert.ok(!walker.pageId.startsWith('local-page'))

  // 3. 推进经过 设计 → 开发 → 测试，每站追加真实 Page 内容
  const a1 = await call('POST /api/code-factory/advance', { body: { walkerId: walker.id } })
  assert.equal((a1.data as { walker: PageWalker }).walker.stage, 'design')
  const a2 = await call('POST /api/code-factory/advance', { body: { walkerId: walker.id } })
  assert.equal((a2.data as { walker: PageWalker }).walker.stage, 'dev')

  // 4. 在「守望灯塔」模拟打回上游返工
  const rej = await call('POST /api/code-factory/advance', { body: { walkerId: walker.id, action: 'reject' } })
  const rejW = (rej.data as { walker: PageWalker }).walker
  assert.equal(rejW.status, 'rejected')
  assert.equal(rejW.toBuildingId, 'b-dev')

  // 5. 读取真实 BIU Page 正文，确认包含各阶段累积内容
  const pg = await call('GET /api/code-factory/page', { query: `pageId=${walker.pageId}` })
  const content = String((pg.data as { content: string }).content)
  assert.ok(content.includes('产品需求'))
  assert.ok(content.includes('设计方案'))
  assert.ok(content.includes('代码实现'))
  assert.ok(content.includes('质检打回'))
})
