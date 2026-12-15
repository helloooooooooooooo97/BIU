import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { afterEach, test } from 'vitest'
import {
  HubService,
  localizePluginMetadata,
  readPluginLocales,
  registerSnapshotRoute,
  type CatalogEntry,
} from './index.ts'

const cleanup: string[] = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

test('localizePluginMetadata resolves both %key% placeholders and direct locale overrides with safe fallback', () => {
  const nlsStyle = localizePluginMetadata(
    {
      name: '%plugin.name%',
      blurb: '%plugin.description%',
      contributes: {
        blocks: ['memo'],
        tab: true,
        tabTitle: '%tab.title%',
        titles: { memo: '%block.memo.title%' },
      },
      locales: {
        'zh-CN': {
          'plugin.name': '随手记',
          'plugin.description': '轻量笔记插件',
          'tab.title': '笔记标签页',
          'block.memo.title': '便签块',
        },
        'en-US': {
          'plugin.name': 'Quick Notes',
          'plugin.description': 'Lightweight note plugin',
          'tab.title': 'Notes Tab',
          'block.memo.title': 'Sticky Note',
        },
      },
    },
    'en-US',
  )
  assert.equal(nlsStyle.name, 'Quick Notes')
  assert.equal(nlsStyle.blurb, 'Lightweight note plugin')
  assert.equal(nlsStyle.contributes?.tabTitle, 'Notes Tab')
  assert.equal(nlsStyle.contributes?.titles?.memo, 'Sticky Note')

  // Direct literal manifest fields overridden by locales/en-US.json
  const overrideStyle = localizePluginMetadata(
    {
      name: '默认中文名',
      blurb: '默认中文描述',
      contributes: {
        blocks: ['card'],
        tab: true,
      },
      locales: {
        'en-US': {
          name: 'English Override',
          description: 'English Description',
          'contributes.tabTitle': 'Cards Workspace',
          'contributes.titles.card': 'Card Block',
        },
      },
    },
    'en-GB',
  )
  assert.equal(overrideStyle.name, 'English Override')
  assert.equal(overrideStyle.blurb, 'English Description')
  assert.equal(overrideStyle.contributes?.tabTitle, 'Cards Workspace')
  assert.equal(overrideStyle.contributes?.titles?.card, 'Card Block')

  // Missing target locale falls back cleanly to default manifest fields
  const fallback = localizePluginMetadata(
    {
      name: '默认中文名',
      blurb: '默认中文描述',
      locales: {
        'en-US': { name: 'English Override', description: 'English Description' },
      },
    },
    'zh-CN',
  )
  assert.equal(fallback.name, '默认中文名')
  assert.equal(fallback.blurb, '默认中文描述')
})

test('readPluginLocales reads locales/*.json and ignores malformed files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-plugin-locales-'))
  cleanup.push(dir)
  await mkdir(join(dir, 'locales'), { recursive: true })
  await writeFile(
    join(dir, 'locales', 'zh-CN.json'),
    JSON.stringify({ name: '画板', contributes: { titles: { canvas: '画布块' } } }),
  )
  await writeFile(
    join(dir, 'locales', 'en-US.json'),
    JSON.stringify({ name: 'Whiteboard', description: 'Infinite canvas', contributes: { titles: { canvas: 'Canvas Block' } } }),
  )
  await writeFile(join(dir, 'locales', 'broken.json'), '{not-valid-json')
  await writeFile(join(dir, 'locales', 'notes.txt'), 'ignored')

  const bundles = await readPluginLocales(dir)
  assert.equal(bundles?.['zh-CN']?.name, '画板')
  assert.equal(bundles?.['zh-CN']?.['contributes.titles.canvas'], '画布块')
  assert.equal(bundles?.['en-US']?.name, 'Whiteboard')
  assert.equal(bundles?.['en-US']?.description, 'Infinite canvas')
  assert.equal(bundles?.['en-US']?.['contributes.titles.canvas'], 'Canvas Block')
})

test('/api/snapshot localizes plugin metadata by request locale and varies ETag per locale', async () => {
  const ctx = new Context()
  const entry: CatalogEntry = {
    id: 'demo-notes',
    name: '记事本',
    layer: 'capability',
    blurb: '中文简介',
    plugin: { name: 'demo-notes', apply() {} },
    togglable: true,
    enabled: true,
    contributes: {
      blocks: ['memo'],
      tab: true,
      tabTitle: '记事本',
      titles: { memo: '便签' },
    },
    locales: {
      'en-US': {
        name: 'Notebook',
        description: 'English summary',
        'contributes.tabTitle': 'Notebook Tab',
        'contributes.titles.memo': 'Memo Block',
      },
    },
  }
  const hub = new HubService(ctx, [entry])
  await hub.mountEnabled()

  let handler: ((route: unknown) => unknown) | null = null
  const fakeHttpCtx = {
    http: {
      route: (_method: string, path: string, fn: (route: unknown) => unknown) => {
        if (path === '/api/snapshot') handler = fn
      },
    },
  } as unknown as Context
  registerSnapshotRoute(fakeHttpCtx, hub)
  assert.ok(handler)

  const invoke = async (headers: Record<string, string>) => {
    const resHeaders = new Map<string, string>()
    let status = 0
    let body: { plugins?: Array<Record<string, unknown>> } | undefined
    await handler!({
      req: { headers },
      res: {
        setHeader: (k: string, v: string) => resHeaders.set(k.toLowerCase(), v),
      },
      send: (s: number, payload: { plugins?: Array<Record<string, unknown>> }) => {
        status = s
        body = payload
      },
    })
    return { status, headers: resHeaders, body: body as { plugins?: Array<Record<string, unknown>> } | undefined }
  }

  const enRes = await invoke({ 'x-biu-locale': 'en-US' })
  const zhRes = await invoke({ 'accept-language': 'zh-CN,zh;q=0.9' })
  assert.equal(enRes.status, 200)
  assert.equal(zhRes.status, 200)
  assert.notEqual(enRes.headers.get('etag'), zhRes.headers.get('etag'))
  assert.match(enRes.headers.get('vary') ?? '', /X-Biu-Locale/)
  assert.match(enRes.headers.get('vary') ?? '', /Accept-Language/)

  const enPlugin = enRes.body?.plugins?.find((p) => p.id === 'demo-notes')
  const zhPlugin = zhRes.body?.plugins?.find((p) => p.id === 'demo-notes')
  assert.equal(enPlugin?.name, 'Notebook')
  assert.equal(enPlugin?.blurb, 'English summary')
  assert.deepEqual(enPlugin?.contributes, {
    blocks: ['memo'],
    tab: true,
    tabTitle: 'Notebook Tab',
    titles: { memo: 'Memo Block' },
  })
  assert.equal(zhPlugin?.name, '记事本')
  assert.equal(zhPlugin?.blurb, '中文简介')
  assert.deepEqual(zhPlugin?.contributes, {
    blocks: ['memo'],
    tab: true,
    tabTitle: '记事本',
    titles: { memo: '便签' },
  })
})
