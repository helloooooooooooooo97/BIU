import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { afterEach, test } from 'vitest'
import { HubService } from '@biu/host-hub'
import { PluginStoreService } from './store.ts'
import { buildZipArchiveAsync } from './zip.ts'

const cleanup: string[] = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createTestStore() {
  const root = await mkdtemp(join(tmpdir(), 'biu-plugin-i18n-'))
  cleanup.push(root)
  const ctx = new Context()
  const hub = new HubService(ctx, [])
  const store = new PluginStoreService(
    ctx,
    join(root, '.plugin'),
    join(root, '.plugin', 'store.json'),
    join(root, '.plugin-dev'),
    join(root, '.plugin-versions'),
  ).open()
  return { root, ctx, hub, store }
}

test('importing prebuilt .zip preserves locales/*.json and localizes /api/snapshot metadata', async () => {
  const { store, hub } = await createTestStore()
  const zip = await buildZipArchiveAsync([
    {
      path: 'manifest.json',
      data: Buffer.from(
        JSON.stringify({
          id: 'i18n-demo',
          name: '%name%',
          blurb: '%description%',
          version: '1.0.0',
          contributes: {
            blocks: ['card'],
            tab: true,
            tabTitle: '%tabTitle%',
            titles: { card: '%block.card%' },
          },
        }),
      ),
    },
    {
      path: 'locales/zh-CN.json',
      data: Buffer.from(
        JSON.stringify({
          name: '多语言卡片',
          description: '支持中英文清单的插件',
          tabTitle: '卡片工作台',
          'block.card': '卡片块',
        }),
      ),
    },
    {
      path: 'locales/en-US.json',
      data: Buffer.from(
        JSON.stringify({
          name: 'Multilingual Cards',
          description: 'Plugin with localized manifest',
          tabTitle: 'Cards Workspace',
          'block.card': 'Card Block',
        }),
      ),
    },
    {
      path: 'web.js',
      data: Buffer.from('export const name = "i18n-demo"; export function apply() {}\n'),
    },
  ])

  const imported = await store.importPluginZip(zip)
  assert.equal(imported.id, 'i18n-demo')

  const enLocaleRaw = await readFile(join(store.pluginPath('i18n-demo'), 'locales', 'en-US.json'), 'utf8')
  assert.match(enLocaleRaw, /Multilingual Cards/)

  await store.openPlugin('i18n-demo')

  const enSnap = hub.snapshot('en-US').plugins.find((p) => p.id === 'i18n-demo') as
    | { name?: string; blurb?: string; contributes?: { tabTitle?: string; titles?: Record<string, string> } }
    | undefined
  const zhSnap = hub.snapshot('zh-CN').plugins.find((p) => p.id === 'i18n-demo') as
    | { name?: string; blurb?: string; contributes?: { tabTitle?: string; titles?: Record<string, string> } }
    | undefined

  assert.equal(enSnap?.name, 'Multilingual Cards')
  assert.equal(enSnap?.blurb, 'Plugin with localized manifest')
  assert.equal(enSnap?.contributes?.tabTitle, 'Cards Workspace')
  assert.equal(enSnap?.contributes?.titles?.card, 'Card Block')

  assert.equal(zhSnap?.name, '多语言卡片')
  assert.equal(zhSnap?.blurb, '支持中英文清单的插件')
  assert.equal(zhSnap?.contributes?.tabTitle, '卡片工作台')
  assert.equal(zhSnap?.contributes?.titles?.card, '卡片块')
})

test('listPublicMarketplace localizes registry entries and incompatible reasons by request locale', async () => {
  const { store } = await createTestStore()
  const fakeRegistry = {
    schemaVersion: 1,
    updatedAt: '2026-12-09T00:00:00Z',
    plugins: [
      {
        id: 'weather-widget',
        name: '天气挂件',
        blurb: '展示实时天气卡片',
        version: '1.0.0',
        minAppVersion: '99.0.0',
        author: 'BIU',
        authorUrl: 'https://github.com/helloooooooooooooo97/BIU',
        repository: 'https://github.com/helloooooooooooooo97/BIU',
        repo: 'helloooooooooooooo97/BIU',
        tags: ['widget'],
        hasWeb: true,
        hasHost: false,
        contributes: {
          blocks: ['weather'],
          titles: { weather: '天气块' },
        },
        locales: {
          'en-US': {
            name: 'Weather Widget',
            description: 'Displays live weather cards',
            contributes: {
              titles: { weather: 'Weather Block' },
            },
          },
        },
      },
    ],
  }
  const fetcher = async () =>
    new Response(JSON.stringify(fakeRegistry), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })

  const enMarket = await store.listPublicMarketplace({
    registryUrl: 'https://raw.githubusercontent.com/helloooooooooooooo97/BIU/main/plugins-registry.json',
    fetcher,
    locale: 'en-US',
  })
  const enItem = enMarket.items.find((i) => i.id === 'weather-widget')
  assert.equal(enItem?.name, 'Weather Widget')
  assert.equal(enItem?.blurb, 'Displays live weather cards')
  assert.equal(enItem?.contributes?.titles?.weather, 'Weather Block')
  assert.match(enItem?.incompatibleReason ?? '', /^Requires BIU >= 99\.0\.0/)

  const zhMarket = await store.listPublicMarketplace({
    registryUrl: 'https://raw.githubusercontent.com/helloooooooooooooo97/BIU/main/plugins-registry.json',
    fetcher,
    locale: 'zh-CN',
  })
  const zhItem = zhMarket.items.find((i) => i.id === 'weather-widget')
  assert.equal(zhItem?.name, '天气挂件')
  assert.equal(zhItem?.blurb, '展示实时天气卡片')
  assert.equal(zhItem?.contributes?.titles?.weather, '天气块')
  assert.match(zhItem?.incompatibleReason ?? '', /^需要 BIU >= 99\.0\.0/)
})
