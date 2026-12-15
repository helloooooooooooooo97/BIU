// @vitest-environment node
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, type Plugin } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { DatabaseService } from '../../../core-file-system/src/host/index.ts'
import { tagsCollection } from '../../../core-file-system/src/host/tags-collection.ts'
import { wrapStorePlugin } from '../../../host-hub/src/host/store-context.ts'
import { ToolsService } from '../../../host-tools/src/host/index.ts'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { PluginStoreService } from './store.ts'
import type { HttpRouteLike } from '../../../../.plugin-dev/agent-pond/host/db-types.ts'
import type { PondStatePayload } from '../../../../.plugin-dev/agent-pond/shared/types.ts'
import {
  computeTextSimilarity,
  computeUpgradedRarity,
  evaluateFishDedup,
  hashEvidence,
  normalizeSourceUrl,
} from '../../../../.plugin-dev/agent-pond/host/dedup.ts'
import { AgentPondOrchestrator } from '../../../../.plugin-dev/agent-pond/host/orchestrator.ts'
import * as agentPondPlugin from '../../../../.plugin-dev/agent-pond/host/index.ts'
import {
  BIU_TOWN_DISTRICTS,
  FISHING_COVE_MAP_META,
  OVERSEAS_FOG_FISHERIES,
  WORLD_MOODS,
  archetypeForPond,
  buildConstructionScenePlacements,
  buildFisheryScenePlacements,
  buildIslandPlacements,
  computeEmptyBuildSlots,
  gridToWorld3D,
  resolvePondFisheryKey,
  resolvePondPositions,
  resolveWorldAtmosphere,
  sampleCoastSignedDistance,
  sampleTerrainHeight,
} from '../../../../.plugin-dev/agent-pond/web/atoll-layout.ts'
import {
  createPondAudioEngine,
  type PondSfxKind,
} from '../../../../.plugin-dev/agent-pond/web/pond-audio.ts'
import { createDefaultPondPluginConfig } from '../../../../.plugin-dev/agent-pond/shared/types.ts'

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
        parentField: 'parentId',
        fields: {
          ...REQUIRED_RECORD_FIELDS,
          title: { type: 'string' as const, label: '标题', writable: true },
          emoji: { type: 'string' as const, label: '图标', writable: true },
          parentId: { type: 'ref' as const, label: '父级', writable: true },
          body: { type: 'string' as const, label: '正文', writable: true },
        },
      },
      records: { create: true, update: true, delete: true },
      list: (query?: { ids?: string[] }) => {
        if (query?.ids) return query.ids.map((id) => rows.get(id)).filter(Boolean) as { id: string }[]
        return [...rows.values()] as { id: string }[]
      },
      get: (id: string) => rows.get(id) as { id: string } | undefined,
      create: (items: Array<Record<string, unknown>>) =>
        items.map((item) => {
          const id = String(item.id ?? `p-${++seq}`)
          const rec = { ...item, id, title: String(item.title ?? '未命名页面'), createdAt: Date.now(), updatedAt: Date.now() }
          rows.set(id, rec)
          return rec as { id: string }
        }),
      update: (id: string, patch: Record<string, unknown>) => {
        const prev = rows.get(id)
        if (!prev) throw new Error(`missing page ${id}`)
        const next = { ...prev, ...patch, id, updatedAt: Date.now() }
        rows.set(id, next)
        return next as { id: string }
      },
      remove: (query?: { ids?: string[] }) => {
        const ids = query?.ids ?? []
        for (const id of ids) rows.delete(id)
        return ids
      },
    },
  }
}

function createAgentsCollection(
  sent: Array<{ sessionId: string; text: string; wait: unknown }>,
  cancelled: Array<{ sessionId: string; reason?: string }> = [],
) {
  let seq = 0
  const rows: Array<Record<string, unknown>> = [
    {
      id: 'agent-angler-1',
      title: '默认钓手',
      mascot: { shape: 'crystal', color: 'violet', eye: 5 },
      busy: false,
    },
  ]
  return {
    rows,
    spec: {
      id: 'agents',
      path: '/agents',
      label: '代理',
      schema: {
        builtins: [] as const,
        fields: {
          ...REQUIRED_RECORD_FIELDS,
          title: { type: 'string' as const, writable: true },
          emoji: { type: 'string' as const, writable: true },
          systemPrompt: { type: 'string' as const, writable: true },
          projectPath: { type: 'string' as const, writable: true },
          busy: { type: 'boolean' as const },
        },
      },
      records: { create: true, update: true },
      list: () => rows,
      get: (id: string) => rows.find((r) => r.id === id),
      create: (items: Array<Record<string, unknown>>) =>
        items.map((item) => {
          const id = String(item.id ?? `agent-auto-${++seq}`)
          const rec = {
            ...item,
            id,
            title: String(item.title ?? id),
            mascot:
              item.mascot ??
              (seq % 2 === 1
                ? { shape: 'cloud', color: 'cyan', eye: 3 }
                : { shape: 'gem', color: 'orange', eye: 7 }),
            busy: false,
          }
          rows.push(rec)
          return rec as { id: string }
        }),
      update: (id: string, patch: Record<string, unknown>) => {
        const idx = rows.findIndex((r) => r.id === id)
        if (idx < 0) throw new Error(`missing agent ${id}`)
        const next = { ...rows[idx], ...patch, id }
        rows[idx] = next
        return next as { id: string }
      },
      actions: [
        {
          id: 'send',
          label: '发消息',
          for: 'agent' as const,
          placement: [] as const,
          run: async (id: string, _rec: Record<string, unknown>, args?: Record<string, unknown>) => {
            sent.push({ sessionId: id, text: String(args?.text ?? ''), wait: args?.wait })
            return { ok: true, sessionId: id, queued: true, wait: false }
          },
        },
        {
          id: 'progress',
          label: '进度',
          for: 'agent' as const,
          placement: [] as const,
          run: async (id: string) => {
            const rec = rows.find((r) => r.id === id)
            return {
              sessionId: id,
              status: rec?.busy ? 'running' : 'idle',
              inboxPending: 0,
              lastTool: rec?.lastTool ?? null,
              usage: rec?.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            }
          },
        },
        {
          id: 'cancel',
          label: '停止',
          for: 'agent' as const,
          placement: [] as const,
          run: async (id: string, _rec: Record<string, unknown>, args?: Record<string, unknown>) => {
            const rec = rows.find((r) => r.id === id)
            const wasBusy = Boolean(rec?.busy)
            if (rec) rec.busy = false
            cancelled.push({ sessionId: id, reason: typeof args?.reason === 'string' ? args.reason : undefined })
            return { ok: true, sessionId: id, cancelled: true, wasBusy }
          },
        },
      ],
    },
  }
}

async function callRoute(
  routes: Map<string, (route: HttpRouteLike) => Promise<void> | void>,
  key: string,
  opts?: { query?: string; body?: unknown; params?: Record<string, string>; workspaceId?: string },
) {
  const handler = routes.get(key)
  assert.ok(handler, `missing route ${key}`)
  let status = 0
  let response: unknown = null
  await handler({
    query: new URLSearchParams(opts?.query ?? ''),
    params: opts?.params ?? {},
    req: { headers: opts?.workspaceId ? { 'x-biu-workspace': opts.workspaceId } : {} },
    json: async <T = unknown>() => (opts?.body ?? {}) as T,
    send: (s, b) => {
      status = s
      response = b
    },
  })
  return { status, body: response as Record<string, unknown> }
}

test('agent-pond dedup & rarity growth helpers work accurately for Chinese/English mixed text', () => {
  const simHigh = computeTextSimilarity(
    '多 Agent 并行协作时人类频繁被打断缺少异步收菜队列',
    '多 Agent 并行干活时人老是被打断缺乏统一的异步收菜队列',
  )
  const simLow = computeTextSimilarity(
    '多 Agent 并行协作时人类频繁被打断',
    'PostgreSQL 分区表冷热数据归档方案',
  )
  assert.ok(simHigh > 0.45, `expected high similarity, got ${simHigh}`)
  assert.ok(simLow < 0.2, `expected low similarity, got ${simLow}`)

  assert.equal(computeUpgradedRarity('common', 3.0, 2), 'rare')
  assert.equal(computeUpgradedRarity('rare', 5.5, 4), 'epic')
  assert.equal(computeUpgradedRarity('epic', 8.5, 6), 'legendary')
  // 只升不降
  assert.equal(computeUpgradedRarity('epic', 1.0, 1), 'epic')

  const h1 = hashEvidence('GitHub #1', 'https://a.com/1', 'hello')
  const h2 = hashEvidence('github #1', 'https://a.com/1', 'HELLO')
  assert.equal(h1, h2)

  const decision = evaluateFishDedup('做个简单的 AI 网页摘要插件', [
    {
      id: 'p-noise',
      path: '/pages/p-noise',
      collection: '/pages',
      recordId: 'p-noise',
      pondId: 'pond-req',
      title: '做个 AI 网页摘要插件',
      summary: '一键总结网页内容的简单插件',
      content: '',
      species: '脑洞鱼',
      rarity: 'common',
      weight: 1,
      state: 'released',
      version: 1,
      corroborationCount: 1,
      sourceLabel: '社区',
      hasUnreadUpdate: false,
      fedDownstreamCount: 0,
      exportedCount: 0,
      evidences: [],
      payload: {},
      caughtAt: 1,
      updatedAt: 1,
    },
  ])
  assert.equal(decision.kind, 'blocked_released')
})

test('agent-pond 3D atoll layout, terrain heightfield/coast alignment, PBR SSR fallback, and audio engine work safely', () => {
  // 1. 3D 岛屿布局与主题配置
  const cfg = createDefaultPondPluginConfig()
  const posMap = resolvePondPositions(cfg.ponds)
  assert.equal(posMap.size, 3)
  const emptySlots = computeEmptyBuildSlots(posMap)
  assert.ok(emptySlots.length >= 4, `expected empty build slots on big map, got ${emptySlots.length}`)
  const [wx, wz] = gridToWorld3D(emptySlots[0])
  assert.ok(Number.isFinite(wx) && Number.isFinite(wz))

  assert.equal(archetypeForPond('requirement', 'pond-req'), 'harbour')
  assert.equal(archetypeForPond('solution', 'pond-sol'), 'workshop')
  assert.equal(archetypeForPond('task', 'pond-task'), 'shipyard')

  const { islands } = buildIslandPlacements(cfg.ponds)
  const pondIslands = islands.filter((i) => i.kind === 'pond')
  const slotIslands = islands.filter((i) => i.kind === 'slot')
  const landmarkIslands = islands.filter((i) => i.kind === 'landmark')
  const constructionIslands = islands.filter((i) => i.kind === 'construction')
  assert.equal(pondIslands.length, 3)
  assert.ok(slotIslands.length >= 4, `expected clean fishing cove slots, got ${slotIslands.length}`)
  // 灵池垂钓湾独立场景绝不混入地标或装修中岛屿
  assert.equal(landmarkIslands.length, 0)
  assert.equal(constructionIslands.length, 0)

  // BIU 环球钓场：1 处已开业旗舰钓场（海南·西沙玻璃海）+ 5 处中国传奇筹备钓场 + 7 处海外迷雾钓场
  assert.equal(FISHING_COVE_MAP_META.id, 'fishing-cove')
  assert.ok(FISHING_COVE_MAP_META.name.includes('西沙玻璃海'))
  assert.equal(FISHING_COVE_MAP_META.shortName, '西沙玻璃海')
  assert.equal(FISHING_COVE_MAP_META.coordinates, '16.8°N, 112.3°E')
  assert.ok(FISHING_COVE_MAP_META.boatLabel.length > 0)
  assert.ok(FISHING_COVE_MAP_META.worldMapX > 0 && FISHING_COVE_MAP_META.worldMapY > 0)
  assert.equal(FISHING_COVE_MAP_META.localFish.length, 3)
  assert.equal(FISHING_COVE_MAP_META.localDecor.length, 4)

  assert.equal(BIU_TOWN_DISTRICTS.length, 5)
  assert.deepEqual(
    BIU_TOWN_DISTRICTS.map((d) => d.key),
    ['jiuzhaigou', 'wuhan', 'duanqiao', 'huanghe', 'sailimu'],
  )
  for (const dist of BIU_TOWN_DISTRICTS) {
    assert.equal(dist.kind, 'construction')
    assert.ok(dist.region.length > 0 && dist.coordinates.length > 0)
    assert.ok(dist.mascotOutfit.length > 0 && dist.climateLabel.length > 0)
    assert.ok(dist.boatLabel.length > 0)
    assert.ok(dist.worldMapX > 0 && dist.worldMapY > 0)
    assert.equal(dist.localFish.length, 3)
    assert.equal(dist.localDecor.length, 4)
    assert.ok(dist.plannedFeatures.length >= 3)
    assert.ok(dist.biome.shoreColor.startsWith('#'))
    assert.ok(dist.biome.uplandColor.startsWith('#'))
    assert.ok(dist.biome.waterShallow.startsWith('#'))
    assert.ok(dist.biome.waterMid.startsWith('#'))
    assert.ok(dist.biome.waterDeep.startsWith('#'))
    assert.ok(dist.biome.skyZenith.startsWith('#'))
    assert.ok(dist.biome.skyHorizon.startsWith('#'))

    const siteIslands = buildConstructionScenePlacements(dist)
    assert.equal(siteIslands.length, 1)
    assert.equal(siteIslands[0].x, 0)
    assert.equal(siteIslands[0].z, 0)
    assert.equal(siteIslands[0].kind, 'construction')
    assert.equal(siteIslands[0].landmarkKey, dist.key)
    assert.equal(siteIslands[0].radius, dist.radius)
    assert.ok(Math.abs(siteIslands[0].shoalRadius - (dist.radius + 4.8)) < 1e-6)
    assert.equal(siteIslands[0].peakHeight, dist.peakHeight)

    const dayAtmo = resolveWorldAtmosphere('atoll', dist.biome)
    assert.equal(dayAtmo.skyHorizon, dist.biome.skyHorizon)
    assert.equal(dayAtmo.waterMid, dist.biome.waterMid)
    const nightAtmo = resolveWorldAtmosphere('night', dist.biome)
    assert.ok(nightAtmo.causticColor.startsWith('#'))
    assert.ok(nightAtmo.starOpacity >= 0.9)
  }

  assert.equal(OVERSEAS_FOG_FISHERIES.length, 7)
  for (const fog of OVERSEAS_FOG_FISHERIES) {
    assert.ok(fog.teaser.length > 0 && fog.unlockHint.length > 0)
    assert.ok(fog.worldMapX > 0 && fog.worldMapY > 0)
  }

  assert.equal(Object.keys(WORLD_MOODS).length, 3)
  for (const mood of ['atoll', 'sunset', 'night'] as const) {
    assert.ok(WORLD_MOODS[mood].skyHorizon.startsWith('#'))
    assert.ok(WORLD_MOODS[mood].waterShallow.startsWith('#'))
    assert.ok(WORLD_MOODS[mood].exposure > 0)
  }

  // 2. 连续 3D 地形高度场与海岸线 SDF 毫米级对齐
  const firstPond = pondIslands[0]
  const centerHeight = sampleTerrainHeight(firstPond.x, firstPond.z, islands)
  const centerSdf = sampleCoastSignedDistance(firstPond.x, firstPond.z, islands)
  assert.ok(centerHeight > 1.2, `expected pond island center elevation > 1.2m, got ${centerHeight}`)
  assert.ok(centerSdf < -2.0, `expected negative coast SDF at island center, got ${centerSdf}`)

  const deepHeight = sampleTerrainHeight(95, 95, islands)
  const deepSdf = sampleCoastSignedDistance(95, 95, islands)
  assert.ok(deepHeight < -4.0, `expected deep seabed < -4.0m, got ${deepHeight}`)
  assert.ok(deepSdf > 20, `expected large positive ocean SDF far offshore, got ${deepSdf}`)

  // 沿单岛径向二分查找 SDF 零点，验证与 terrainHeight = 0 对齐
  const singleIsland = [firstPond]
  let lo = 0
  let hi = firstPond.radius * 1.5
  for (let i = 0; i < 28; i += 1) {
    const mid = (lo + hi) * 0.5
    const sd = sampleCoastSignedDistance(firstPond.x + mid, firstPond.z, singleIsland)
    if (sd < 0) lo = mid
    else hi = mid
  }
  const coastR = (lo + hi) * 0.5
  const coastH = sampleTerrainHeight(firstPond.x + coastR, firstPond.z, singleIsland)
  assert.ok(Math.abs(coastH) < 0.05, `expected terrain height ~0 at coast SDF=0, got ${coastH}`)

  // 3. Web Audio 程序化声景引擎在 Node/Vitest 环境下零报错且静音切换可靠
  const audio = createPondAudioEngine()
  assert.equal(audio.isMuted(), false)
  assert.equal(audio.toggleMute(), true)
  assert.equal(audio.isMuted(), true)
  audio.setMuted(false)
  assert.equal(audio.isMuted(), false)
  audio.unlock()
  audio.setMood('sunset')
  audio.setMood('night')
  audio.setBoatSpeed(0)
  audio.setBoatSpeed(0.75)
  audio.setBoatSpeed(Number.NaN)
  const sfxKinds: PondSfxKind[] = [
    'ui_click',
    'hover',
    'cast',
    'plop',
    'bite',
    'keep',
    'release',
    'dig_pond',
    'kingfish',
  ]
  for (const kind of sfxKinds) {
    audio.play(kind)
  }
  audio.dispose()
  audio.dispose() // 幂等释放
})

test('agent-pond packs cleanly, mounts inside StoreCapability sandbox, and executes full fishing loop', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'biu-pond-e2e-'))
  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
  try {
    const ctx = new Context()
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('sqlDriver', sqlDriver)
    const db = new DatabaseService(ctx)
    const pages = createPagesCollection()
    const sent: Array<{ sessionId: string; text: string; wait: unknown }> = []
    const cancelled: Array<{ sessionId: string; reason?: string }> = []
    const agents = createAgentsCollection(sent, cancelled)

    db.register(pages.spec as never)
    db.register(tagsCollection(db.tags, () => [{ id: 'pages', path: '/pages', label: '页面' }]))
    db.register(agents.spec as never)

    const routes = new Map<string, (route: HttpRouteLike) => Promise<void> | void>()
    const registeredTools = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('http', {
      route: (method: string, path: string, handler: (route: HttpRouteLike) => Promise<void> | void) => {
        routes.set(`${method} ${path}`, handler)
      },
      broadcast: () => {},
    })
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('tools', {
      register: (tool: { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }) => {
        registeredTools.set(tool.name, tool.execute)
      },
      annotate: () => {},
    })
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('hub', {
      snapshot: () => ({ plugins: [] }),
      adopt: async () => {},
      drop: async () => {},
    })

    // 1. 真实打包 host.js 与 web.js
    const pluginDir = join(tempRoot, '.plugin')
    const store = new PluginStoreService(
      ctx,
      pluginDir,
      join(tempRoot, 'store.json'),
      resolve(import.meta.dirname, '../../../../.plugin-dev'),
    ).open()
    const packed = await store.pack('agent-pond')
    assert.equal(packed.id, 'agent-pond')
    const packedManifest = JSON.parse(await readFile(join(pluginDir, 'agent-pond', 'manifest.json'), 'utf8')) as {
      name: string
    }
    assert.equal(packedManifest.name, 'BIU 环球钓场')
    const packedWeb = await readFile(join(pluginDir, 'agent-pond', 'web.js'), 'utf8')
    assert.ok(packedWeb.length > 50_000, `expected bundled 3D web.js bundle, got ${packedWeb.length} bytes`)

    // 2. 在生产同款 wrapStorePlugin 沙箱下挂载 host.js
    const hostFile = join(pluginDir, 'agent-pond', 'host.js')
    const mod = (await import(`${pathToFileURL(hostFile).href}?t=${Date.now()}`)) as Plugin
    await ctx.plugin(wrapStorePlugin(mod, 'agent-pond'))
    assert.ok(registeredTools.has('pond_catch_fish'), 'pond_catch_fish tool should be registered')

    // 3. 首次 GET /api/agent-pond/state 自动初始化 #小岛 / #鱼获 超标签和默认三连小岛页面（初始未立题，禁止无方向瞎钓）
    const initRes = await callRoute(routes, 'GET /api/agent-pond/state', { query: 'bootstrap=1', workspaceId: 'ws-pond' })
    assert.equal(initRes.status, 200)
    const initState = initRes.body as unknown as PondStatePayload
    assert.equal(initState.config.ponds.length, 3)
    assert.equal(initState.config.ponds[0].id, 'pond-req')
    assert.equal(initState.pondStats['pond-req'].needsSetup, true)
    assert.ok(initState.islandTagId, 'expected #小岛 tag id')
    assert.ok(initState.fishTagId, 'expected #鱼获 tag id')

    // 验证小岛真实落盘为带 #小岛 标签的 /pages 页面，且 #鱼获 notes 不再藏任何 HTML 注释配置
    const fishTagRow = await db.read(`/tags/${initState.fishTagId}`)
    assert.equal(fishTagRow.kind, 'record')
    assert.equal(
      String(fishTagRow.value?.notes ?? '').includes('agent-pond:config'),
      false,
      'expected #鱼获 notes not to contain hidden agent-pond:config HTML comments',
    )
    for (const p of initState.config.ponds) {
      const islandPage = pages.rows.get(p.id)
      assert.ok(islandPage, `expected /pages/${p.id} island page to exist`)
      assert.equal(islandPage.title, p.name)
      const islandRead = await db.read(`/pages/${p.id}`)
      assert.equal(islandRead.kind, 'record')
      const islandTag = islandRead.value?.tag as { tags?: string[] } | undefined
      assert.ok(islandTag?.tags?.includes(initState.islandTagId), `expected /pages/${p.id} to be stamped with #小岛`)
    }

    // 未设定目标项目与主题时直接抛竿会被立题闸门拦截（零 Token 消耗）
    const unconfiguredCast = await callRoute(routes, 'POST /api/agent-pond/cast', {
      workspaceId: 'ws-pond',
      body: { pondId: 'pond-req' },
    })
    assert.equal(unconfiguredCast.body.needsSetup, true)
    assert.equal(sent.length, 0)

    // 4. 给需求池塘设定目标项目/主题并调低浮标上限为 2，验证背压熔断
    const updatePondRes = await callRoute(routes, 'POST /api/agent-pond/ponds', {
      workspaceId: 'ws-pond',
      body: {
        ...initState.config.ponds[0],
        maxPendingHooks: 2,
        subject: {
          projectName: 'BIU 工作台',
          projectPath: '/workspace/biu',
          topic: '多 Agent 协作中的人类审查与资产沉淀',
          targetUsers: '个人开发者',
        },
      },
    })
    assert.equal(updatePondRes.status, 200)
    const configuredState = updatePondRes.body.state as PondStatePayload
    assert.equal(configuredState.pondStats['pond-req'].needsSetup, false)

    // 5. 模拟 Agent 通过原生 pond_catch_fish 工具落鱼 1 & 2
    const catchTool = registeredTools.get('pond_catch_fish')!
    const f1 = (await catchTool({
      pondId: 'pond-req',
      title: '多 Agent 协作时缺乏统一异步收菜台',
      summary: '开发者同时跑多个代理，被打断得焦头烂额。',
      species: '痛点鱼',
      sourceTitle: 'GitHub Issue #101',
      excerpt: '多窗口审批体验太差。',
    })) as { ok: boolean; outcome: string; path: string }
    assert.equal(f1.ok, true)
    assert.equal(f1.outcome, 'spawned')
    // 验证钓上来的鱼直接作为子页面挂在对应小岛页面下（parentId === pond.id）且 #鱼获 的 所属小岛 指向该小岛
    const f1RecordId = f1.path.replace(/^\/pages\//, '')
    const f1Row = pages.rows.get(f1RecordId)
    assert.equal(f1Row?.parentId, 'pond-req', 'expected caught fish page parentId to point to its island page')
    const f1Read = await db.read(f1.path)
    assert.equal(f1Read.kind, 'record')
    const f1Tag = f1Read.value?.tag as { values?: Record<string, Record<string, unknown>> } | undefined
    assert.equal(f1Tag?.values?.[initState.fishTagId]?.['所属小岛'], 'pond-req')

    // 6. 高度相似线索从不同渠道再次上报 -> 自动合体增重，不额外占浮标坑位！
    const f1Merge = (await catchTool({
      pondId: 'pond-req',
      title: '多 Agent 协作缺乏统一异步收菜控制台',
      summary: '同时跑多个代理时人类频繁被打断，急需异步收菜台。',
      species: '痛点鱼',
      sourceTitle: 'Reddit r/LocalLLaMA',
      excerpt: '切来切去心智负担太重了。',
    })) as { ok: boolean; outcome: string; path: string; weight: number; rarity: string }
    assert.equal(f1Merge.ok, true)
    assert.equal(f1Merge.outcome, 'merged')
    assert.equal(f1Merge.path, f1.path)
    assert.equal(f1Merge.weight, 2.5)
    assert.equal(f1Merge.rarity, 'rare')

    // 7. 第二条新鱼咬钩 -> 恰好触碰浮标上限 2/2
    const f2 = (await catchTool({
      pondId: 'pond-req',
      title: '做一个通用网页总结浏览器插件',
      summary: '点一下按钮总结当前网页文章。',
      species: '脑洞鱼',
      sourceTitle: '水帖',
    })) as { ok: boolean; outcome: string; path: string }
    assert.equal(f2.ok, true)
    assert.equal(f2.outcome, 'spawned')

    // 8. 浮标已满，第三条新鱼和抛竿均被背压拦截（不烧 Token）
    const f3Blocked = (await catchTool({
      pondId: 'pond-req',
      title: '数据库冷热分离自动归档需求',
      summary: '超过 90 天的历史日志自动归档到对象存储。',
    })) as { ok: boolean; outcome: string }
    assert.equal(f3Blocked.ok, false)
    assert.equal(f3Blocked.outcome, 'blocked_cap')

    const castBlocked = await callRoute(routes, 'POST /api/agent-pond/cast', {
      workspaceId: 'ws-pond',
      body: { pondId: 'pond-req' },
    })
    assert.equal(castBlocked.body.blockedByCap, true)
    assert.equal(sent.length, 0)

    // 9. 四键之二：一键放生 f2（带原因“已做过”）-> 水质进化 + 释放浮标坑位 + 自动拦截同类杂鱼
    const relRes = await callRoute(routes, 'POST /api/agent-pond/fish/action', {
      workspaceId: 'ws-pond',
      body: { fishPath: f2.path, action: 'release', reasonTag: '已做过' },
    })
    assert.equal(relRes.status, 200)
    const stateAfterRelease = relRes.body.state as PondStatePayload
    const reqPondAfterRel = stateAfterRelease.config.ponds.find((p) => p.id === 'pond-req')!
    assert.equal(reqPondAfterRel.waterMemory.antiPatterns[0]?.reasonTag, '已做过')
    assert.equal(stateAfterRelease.pondStats['pond-req'].hookedCount, 1)

    const noiseRes = (await catchTool({
      pondId: 'pond-req',
      title: '做个通用网页文章总结浏览器插件',
      summary: '点按钮自动总结当前网页文章内容。',
    })) as { ok: boolean; outcome: string }
    assert.equal(noiseRes.ok, true)
    assert.equal(noiseRes.outcome, 'blocked_released')

    // 10. 四键之三：放回深挖 f1 -> 派发深潜 Prompt 给自动孵化钓手，并通过 pond_catch_fish 原地升级到 v2
    const diveRes = await callRoute(routes, 'POST /api/agent-pond/fish/action', {
      workspaceId: 'ws-pond',
      body: { fishPath: f1.path, action: 'dig_deeper', note: '重点核查竞品定价与开发者真实付费意愿' },
    })
    assert.equal(diveRes.status, 200)
    assert.equal(sent.length, 1)
    assert.ok(sent[0].text.includes('重点核查竞品定价与开发者真实付费意愿'))

    const evolved = (await catchTool({
      pondId: 'pond-req',
      targetFishPath: f1.path,
      userHint: '重点核查竞品定价与开发者真实付费意愿',
      title: '多 Agent 协作时缺乏统一异步收菜台',
      summary: '补充核查结果：超过 60% 受访开发者愿为稳定可控的多 Agent 编排工作台付费。',
      sourceTitle: '付费意愿深访报告',
    })) as { ok: boolean; outcome: string; version: number; weight: number }
    assert.equal(evolved.ok, true)
    assert.equal(evolved.outcome, 'evolved')
    assert.equal(evolved.version, 2)
    assert.equal(evolved.weight, 4)

    // 11. 四键之四：投喂下游池塘（需求池 -> 方案池）并自动在方案池抛竿
    const feedRes = await callRoute(routes, 'POST /api/agent-pond/fish/action', {
      workspaceId: 'ws-pond',
      body: {
        fishPath: f1.path,
        action: 'feed_to_pond',
        targetPondId: 'pond-sol',
        note: '优先设计零私有表方案',
        autoCastDownstream: true,
      },
    })
    assert.equal(feedRes.status, 200)
    assert.equal(sent.length, 2)
    assert.ok(sent[1].text.includes('优先设计零私有表方案'))
    const stateAfterFeed = feedRes.body.state as PondStatePayload
    const f1Now = stateAfterFeed.fish.find((f) => f.path === f1.path)!
    assert.equal(f1Now.state, 'kept')
    assert.equal(f1Now.fedDownstreamCount, 1)

    // 12. 导出 Markdown + 一键体验预设
    const exportRes = await callRoute(routes, 'POST /api/agent-pond/fish/action', {
      workspaceId: 'ws-pond',
      body: { fishPath: f1.path, action: 'export' },
    })
    assert.equal(exportRes.status, 200)
    assert.ok(String(exportRes.body.markdown).includes('多 Agent 协作时缺乏统一异步收菜台'))

    const presetRes = await callRoute(routes, 'POST /api/agent-pond/preset', { workspaceId: 'ws-pond' })
    assert.equal(presetRes.status, 200)
    assert.ok((presetRes.body.created as string[]).length >= 3)

    // 13. 一键清空本池待提竿鱼（归档且不污染水质反模式）
    const clearRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/clear-hooked', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
    })
    assert.equal(clearRes.status, 200)
    assert.ok(Number(clearRes.body.cleared) >= 1)
    const stateAfterClear = clearRes.body.state as PondStatePayload
    assert.equal(stateAfterClear.pondStats['pond-req'].hookedCount, 0)

    // 14. 多钓手编队：初始 1 名钓手 -> 增派至 2 名（同步创建独立专属 /agents） -> 撤回恢复 1 名
    assert.equal(stateAfterClear.pondStats['pond-req'].anglers.length, 1)
    assert.equal(stateAfterClear.config.ponds[0].decorations?.length ?? 0, 0)
    const agentCountBeforeAdd = stateAfterClear.agents.length
    const firstAnglerAgentId = stateAfterClear.pondStats['pond-req'].anglers[0].agentId
    const addAnglerRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/anglers', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
      body: { action: 'add', name: '夜航观察员', hatStyle: 'bucket' },
    })
    assert.equal(addAnglerRes.status, 200)
    assert.equal(addAnglerRes.body.ok, true)
    const stateAfterAddAngler = addAnglerRes.body.state as PondStatePayload
    assert.equal(stateAfterAddAngler.pondStats['pond-req'].anglers.length, 2)
    assert.equal(stateAfterAddAngler.agents.length, agentCountBeforeAdd + 1)
    const addedAngler = stateAfterAddAngler.pondStats['pond-req'].anglers[1]
    assert.ok(addedAngler.agentId, 'expected newly added resident angler to synchronously bind a real /agents id')
    assert.notEqual(addedAngler.agentId, firstAnglerAgentId)
    assert.ok(
      stateAfterAddAngler.agents.some((a) => a.id === addedAngler.agentId && a.title.includes('夜航观察员')),
      'expected synced /agents record for newly added resident angler',
    )
    // 真实 /agents 吉祥物形象（shape + color + eye）严格同步到驻岛钓手，确保游戏里外 1:1 一致
    const addedAgentOpt = stateAfterAddAngler.agents.find((a) => a.id === addedAngler.agentId)
    assert.deepEqual(addedAngler.mascot, addedAgentOpt?.mascot)
    assert.ok(addedAngler.actionLabel.length > 0, 'expected live actionLabel on angler')

    // 14.5 不同 Agent 钓到的鱼严格绑定到对应钓手 + 多钓手并行开竿 & 未满续钓 / 停竿闭环
    const leadAngler = stateAfterAddAngler.pondStats['pond-req'].anglers[0]
    const sentBeforeMultiCast = sent.length
    const multiCastRes = await callRoute(routes, 'POST /api/agent-pond/cast', {
      workspaceId: 'ws-pond',
      body: { pondId: 'pond-req' },
    })
    assert.equal(multiCastRes.status, 200, JSON.stringify(multiCastRes.body))
    assert.equal(multiCastRes.body.ok, true)
    assert.equal(multiCastRes.body.dispatchedCount, 2, 'expected both idle resident anglers to cast in parallel')
    assert.equal(sent.length, sentBeforeMultiCast + 2)
    assert.equal((multiCastRes.body.state as PondStatePayload).pondStats['pond-req'].autoFishing, true)

    // 钓手 2 上报鱼获 -> 严格绑定到钓手 2（anglerId + agentId + anglerName + hookedCount）
    const fishFromSecond = (await catchTool({
      pondId: 'pond-req',
      anglerId: addedAngler.id,
      agentId: addedAngler.agentId,
      title: '插件调试日志需要按 Agent 维度聚合过滤',
      summary: '多 Agent 并行工作时，日志混在一起很难定位单个代理的问题。',
      species: '痛点鱼',
      sourceTitle: '夜航实测',
    })) as { ok: boolean; outcome: string; path: string }
    assert.equal(fishFromSecond.ok, true)
    assert.equal(fishFromSecond.outcome, 'spawned')

    const stateAfterBoundCatch = (
      await callRoute(routes, 'GET /api/agent-pond/state', { query: 'bootstrap=0', workspaceId: 'ws-pond' })
    ).body as unknown as PondStatePayload
    const caughtRec = stateAfterBoundCatch.fish.find((f) => f.path === fishFromSecond.path)
    assert.equal(caughtRec?.anglerId, addedAngler.id)
    assert.equal(caughtRec?.agentId, addedAngler.agentId)
    assert.equal(caughtRec?.anglerName, addedAngler.name)
    const leadAfter = stateAfterBoundCatch.pondStats['pond-req'].anglers.find((a) => a.id === leadAngler.id)!
    const secondAfter = stateAfterBoundCatch.pondStats['pond-req'].anglers.find((a) => a.id === addedAngler.id)!
    assert.equal(leadAfter.hookedCount, 0)
    assert.equal(secondAfter.hookedCount, 1)

    // 手动暂停未满续钓
    const stopRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/stop-fishing', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
    })
    assert.equal(stopRes.status, 200)
    assert.equal((stopRes.body.state as PondStatePayload).pondStats['pond-req'].autoFishing, false)

    const addedId = addedAngler.id
    const rmAnglerRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/anglers', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
      body: { action: 'remove', anglerId: addedId },
    })
    assert.equal(rmAnglerRes.status, 200)
    assert.equal((rmAnglerRes.body.state as PondStatePayload).pondStats['pond-req'].anglers.length, 1)

    // 15. 海岛 16 款装饰插槽：免费款随摆随转 + 一键清空本岛 + 稀有鱼王雕像解锁校验
    const placeFreeRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/decorations', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
      body: { action: 'place', slotId: 'slot-5', itemId: 'campfire', rotation: 1 },
    })
    assert.equal(placeFreeRes.status, 200)
    assert.equal(placeFreeRes.body.ok, true)

    const rotRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/decorations', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
      body: { action: 'rotate', slotId: 'slot-5' },
    })
    assert.equal(rotRes.status, 200)
    const placedDecor = ((rotRes.body.state as PondStatePayload).config.ponds[0].decorations ?? []).find(
      (d) => d.slotId === 'slot-5',
    )
    assert.equal(placedDecor?.itemId, 'campfire')
    assert.equal(placedDecor?.rotation, 2)

    const clearAllRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/decorations', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
      body: { action: 'clear_all' },
    })
    assert.equal(clearAllRes.status, 200)
    assert.equal((clearAllRes.body.state as PondStatePayload).config.ponds[0].decorations?.length ?? 0, 0)

    const lockedRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/decorations', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
      body: { action: 'place', slotId: 'slot-6', itemId: 'kingfish_statue' },
    })
    assert.equal(lockedRes.status, 200)
    const prog = (lockedRes.body.state as PondStatePayload).progression
    assert.equal(lockedRes.body.ok, prog.totalLegendary >= 1)

    // 16. 50 条鱼浮标上限 + 5 名钓手编队上限 + 按已有池塘一键拷贝新池塘（独立新 /agents 不冲突）
    const curPond = (lockedRes.body.state as PondStatePayload).config.ponds.find((p) => p.id === 'pond-req')!
    const raiseCapRes = await callRoute(routes, 'POST /api/agent-pond/ponds', {
      workspaceId: 'ws-pond',
      body: { ...curPond, maxPendingHooks: 50 },
    })
    assert.equal(raiseCapRes.status, 200)
    const capPond = (raiseCapRes.body.state as PondStatePayload).config.ponds.find((p) => p.id === 'pond-req')!
    assert.equal(capPond.maxPendingHooks, 50)

    // 从 1 名钓手陆续增派至 5 名满员，第 6 名被上限拦截
    for (let seat = 2; seat <= 5; seat += 1) {
      const addSeatRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/anglers', {
        workspaceId: 'ws-pond',
        params: { pondId: 'pond-req' },
        body: { action: 'add', name: `海岛钓手#${seat}` },
      })
      assert.equal(addSeatRes.status, 200)
      assert.equal(addSeatRes.body.ok, true, `expected seat #${seat} to be added`)
    }
    const sixthRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/anglers', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
      body: { action: 'add', name: '第6名溢出钓手' },
    })
    assert.equal(sixthRes.status, 200)
    assert.equal(sixthRes.body.ok, false)
    const stateBeforeClone = sixthRes.body.state as PondStatePayload
    assert.equal(stateBeforeClone.pondStats['pond-req'].anglers.length, 5)

    // 按 pond-req 一键拷贝新池塘：保留主题、水源、50 上限与 5 名钓手设定，但所有 /agents 均独立新建不与源池塘碰撞
    const srcAgentIds = new Set(stateBeforeClone.pondStats['pond-req'].anglers.map((a) => a.agentId))
    const cloneRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/clone', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
      body: {},
    })
    assert.equal(cloneRes.status, 200, JSON.stringify(cloneRes.body))
    assert.equal(cloneRes.body.ok, true)
    const clonedPond = cloneRes.body.pond as PondStatePayload['config']['ponds'][number]
    const stateAfterClone = cloneRes.body.state as PondStatePayload
    assert.notEqual(clonedPond.id, 'pond-req')
    assert.ok(clonedPond.name.includes('副本'))
    assert.equal(clonedPond.maxPendingHooks, 50)
    assert.deepEqual(clonedPond.subject, capPond.subject)
    const clonedAnglers = stateAfterClone.pondStats[clonedPond.id].anglers
    assert.equal(clonedAnglers.length, 5)
    for (const ca of clonedAnglers) {
      assert.ok(ca.agentId, 'expected cloned angler to spawn its own /agents id')
      assert.equal(srcAgentIds.has(ca.agentId), false, 'expected cloned angler agentId not to collide with source pond')
    }
    // 验证拖拽/修改鱼页 parentId 到另一座小岛下时，鱼自动归属到目标小岛
    await db.update(fishFromSecond.path, { parentId: 'pond-sol' })
    const stateAfterReparent = (
      await callRoute(routes, 'GET /api/agent-pond/state', { query: 'bootstrap=0', workspaceId: 'ws-pond' })
    ).body as unknown as PondStatePayload
    assert.equal(
      stateAfterReparent.fish.find((f) => f.path === fishFromSecond.path)?.pondId,
      'pond-sol',
      'expected reparenting a fish page under another island page to move it to that island',
    )

    // 拷贝出的新岛同样是带 #小岛 标签的真实 /pages 页面，且删除新岛会移除/软删其 /pages 页面
    assert.ok(pages.rows.has(clonedPond.id), 'expected cloned island to exist as a /pages page')
    const delCloneRes = await callRoute(routes, 'DELETE /api/agent-pond/ponds/:pondId', {
      workspaceId: 'ws-pond',
      params: { pondId: clonedPond.id },
    })
    assert.equal(delCloneRes.status, 200)
    const stateAfterDelete = delCloneRes.body.state as PondStatePayload
    assert.equal(
      stateAfterDelete.config.ponds.some((p) => p.id === clonedPond.id),
      false,
      'expected deleted island to disappear from state.config.ponds',
    )
    const activePagesAfterDelete = await db.list('/pages', undefined, { limit: 300, offset: 0 })
    assert.equal(
      activePagesAfterDelete.items.some((r) => r.id === clonedPond.id),
      false,
      'expected deleted island /pages page to be removed from active /pages',
    )

    // 17. 防重复派单 + 单人/满标自动 cancel 停止指令 + Token 金币统计 + 批量入篓/放生闭环
    const targetPondNow = stateAfterDelete.config.ponds.find((p) => p.id === 'pond-req')!
    // 将浮标上限回调为 2 方便测试满标自动停机
    await callRoute(routes, 'POST /api/agent-pond/ponds', {
      workspaceId: 'ws-pond',
      body: { ...targetPondNow, maxPendingHooks: 2 },
    })
    await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/clear-hooked', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
    })

    // 给首位钓手挂上真实 token 消耗数据，验证 state.pondStats 透出 tokensUsed
    const reqAnglersNow = stateAfterDelete.pondStats['pond-req'].anglers
    const ag0Row = agents.rows.find((r) => r.id === reqAnglersNow[0].agentId)
    if (ag0Row) {
      ag0Row.usage = { inputTokens: 8200, outputTokens: 1800, totalTokens: 10000 }
    }
    const stateWithTokens = (
      await callRoute(routes, 'GET /api/agent-pond/state', { query: 'bootstrap=0', workspaceId: 'ws-pond' })
    ).body as unknown as PondStatePayload
    assert.equal(stateWithTokens.pondStats['pond-req'].anglers[0].tokensUsed, 10000)

    // 17.1 单人正在运行时再次派单：严格拦截，不重复发 send！
    const sentBeforeDup = sent.length
    const firstCastRes = await callRoute(routes, 'POST /api/agent-pond/cast', {
      workspaceId: 'ws-pond',
      body: { pondId: 'pond-req', anglerId: reqAnglersNow[0].id },
    })
    assert.equal(firstCastRes.status, 200)
    assert.equal(firstCastRes.body.ok, true)
    assert.equal(sent.length, sentBeforeDup + 1)

    const dupCastRes = await callRoute(routes, 'POST /api/agent-pond/cast', {
      workspaceId: 'ws-pond',
      body: { pondId: 'pond-req', anglerId: reqAnglersNow[0].id },
    })
    assert.equal(dupCastRes.status, 200)
    assert.equal(dupCastRes.body.ok, false)
    assert.equal(dupCastRes.body.alreadyRunning, true)
    assert.equal(sent.length, sentBeforeDup + 1, 'expected duplicate cast on running angler NOT to send again')

    // 17.2 单人手动停止：仅向该钓手发送 cancel 指令
    const cancelledBeforeSingleStop = cancelled.length
    const singleStopRes = await callRoute(routes, 'POST /api/agent-pond/ponds/:pondId/stop-fishing', {
      workspaceId: 'ws-pond',
      params: { pondId: 'pond-req' },
      body: { anglerId: reqAnglersNow[0].id },
    })
    assert.equal(singleStopRes.status, 200)
    assert.equal(cancelled.length, cancelledBeforeSingleStop + 1)
    assert.equal(cancelled[cancelled.length - 1].sessionId, reqAnglersNow[0].agentId)

    // 17.3 满标（2/2）两阶段停机：先同步 cancel 其余 4 名队友（避免落鱼钓手工具调用中途被自杀），延迟 80ms 后再硬停落鱼钓手本人！
    const cancelledBeforeFull = cancelled.length
    const fishA = (await catchTool({
      pondId: 'pond-req',
      anglerId: reqAnglersNow[0].id,
      agentId: reqAnglersNow[0].agentId,
      title: '批量测试鱼获 A：支持批量提竿入篓',
      summary: '高价值需求，测试满标自动停机与批量操作。',
      species: '痛点鱼',
      rarity: 'epic',
      sourceTitle: '单测 A',
    })) as { ok: boolean; path: string }
    const fishB = (await catchTool({
      pondId: 'pond-req',
      anglerId: reqAnglersNow[1].id,
      agentId: reqAnglersNow[1].agentId,
      title: '批量测试鱼获 B：满标立刻向全岛发 cancel',
      summary: '落入第 2 条达到上限 2/2，应先同步 cancel 其余 4 名队友，随后延迟硬停自己。',
      species: '机会鱼',
      rarity: 'rare',
      sourceTitle: '单测 B',
    })) as { ok: boolean; path: string }
    assert.equal(fishA.ok, true)
    assert.equal(fishB.ok, true)
    const syncFullCancels = cancelled.slice(cancelledBeforeFull)
    assert.equal(
      syncFullCancels.length,
      4,
      `expected sync phase to cancel the 4 peer anglers without self-cancelling caller, got ${syncFullCancels.length}`,
    )
    assert.equal(
      syncFullCancels.some((c) => c.sessionId === reqAnglersNow[1].agentId),
      false,
      'expected calling angler NOT to be cancelled synchronously mid-tool-call',
    )
    await new Promise((r) => setTimeout(r, 120))
    const totalFullCancels = cancelled.slice(cancelledBeforeFull)
    assert.equal(
      totalFullCancels.length,
      5,
      `expected two-phase full cap to cancel all 5 bound anglers including deferred caller cancel, got ${totalFullCancels.length}`,
    )
    assert.ok(
      totalFullCancels.some((c) => c.sessionId === reqAnglersNow[1].agentId && c.reason === '已满标自动停竿'),
      'expected calling angler to receive deferred hard cancel after tool returns cleanly',
    )

    // 17.4 批量入篓 / 批量放生接口测试
    const batchKeepRes = await callRoute(routes, 'POST /api/agent-pond/fish/batch-action', {
      workspaceId: 'ws-pond',
      body: { fishPaths: [fishA.path], action: 'keep' },
    })
    assert.equal(batchKeepRes.status, 200)
    assert.equal(batchKeepRes.body.processed, 1)
    assert.equal(
      (batchKeepRes.body.state as PondStatePayload).fish.find((f) => f.path === fishA.path)?.state,
      'kept',
    )

    const batchRelRes = await callRoute(routes, 'POST /api/agent-pond/fish/batch-action', {
      workspaceId: 'ws-pond',
      body: { fishPaths: [fishB.path], action: 'release', reasonTag: '太泛/无证据' },
    })
    assert.equal(batchRelRes.status, 200)
    assert.equal(batchRelRes.body.processed, 1)
    assert.equal(
      (batchRelRes.body.state as PondStatePayload).fish.find((f) => f.path === fishB.path)?.state,
      'released',
    )

    // 18. 多钓场独立多池塘群岛：在新疆赛里木湖创建 2 座独立池塘，持久化 fisheryKey 且与西沙池塘完全隔离
    const sailimuPond1Res = await callRoute(routes, 'POST /api/agent-pond/ponds', {
      workspaceId: 'ws-pond',
      body: {
        name: '天山高白鲑池',
        templateKey: 'requirement',
        fisheryKey: 'sailimu',
        accentColor: '#38bdf8',
        subject: {
          projectName: '赛里木湖生态研究',
          projectPath: '',
          topic: '冷水鱼高价值线索',
          targetUsers: '高原垂钓者',
        },
      },
    })
    assert.equal(sailimuPond1Res.status, 200)
    const sailimuPond1 = sailimuPond1Res.body.pond as PondStatePayload['config']['ponds'][number]
    assert.equal(sailimuPond1.fisheryKey, 'sailimu')
    assert.equal(resolvePondFisheryKey(sailimuPond1), 'sailimu')

    const sailimuPond2Res = await callRoute(routes, 'POST /api/agent-pond/ponds', {
      workspaceId: 'ws-pond',
      body: {
        name: '蓝冰金鳟池',
        templateKey: 'solution',
        fisheryKey: 'sailimu',
        mapPos: { gx: 0, gz: 0 }, // 刻意传 (0,0) 验证布局自动避开中央名胜主景
        accentColor: '#60a5fa',
        subject: {
          projectName: '赛里木湖生态研究',
          projectPath: '',
          topic: '天山雪峰观测方案',
          targetUsers: '高原垂钓者',
        },
      },
    })
    assert.equal(sailimuPond2Res.status, 200)
    const sailimuPond2 = sailimuPond2Res.body.pond as PondStatePayload['config']['ponds'][number]
    assert.equal(sailimuPond2.fisheryKey, 'sailimu')

    // 重新读取完整 state 验证 fisheryKey 真实持久化且与西沙 3 池互不干扰
    const multiFisheryState = (
      await callRoute(routes, 'GET /api/agent-pond/state', { query: 'bootstrap=0', workspaceId: 'ws-pond' })
    ).body as unknown as PondStatePayload
    const sailimuPonds = multiFisheryState.config.ponds.filter((p) => resolvePondFisheryKey(p) === 'sailimu')
    const xishaPonds = multiFisheryState.config.ponds.filter((p) => resolvePondFisheryKey(p) === 'xisha')
    assert.equal(sailimuPonds.length, 2, 'expected 2 persisted sailimu ponds')
    assert.equal(xishaPonds.length, 3, 'expected original 3 xisha ponds to remain isolated')

    // 验证 buildFisheryScenePlacements('sailimu', sailimuPonds) 生成 1 座主景 + 2 座独立池塘岛 + 空开凿沙洲
    const sailimuScene = buildFisheryScenePlacements('sailimu', sailimuPonds)
    const sailimuConstruction = sailimuScene.islands.filter((i) => i.kind === 'construction')
    const sailimuPondIslands = sailimuScene.islands.filter((i) => i.kind === 'pond')
    const sailimuSlotIslands = sailimuScene.islands.filter((i) => i.kind === 'slot')
    assert.equal(sailimuConstruction.length, 1)
    assert.equal(sailimuConstruction[0].landmarkKey, 'sailimu')
    assert.equal(sailimuConstruction[0].x, 0)
    assert.equal(sailimuConstruction[0].z, 0)
    assert.equal(sailimuPondIslands.length, 2)
    assert.ok(sailimuSlotIslands.length >= 1, 'expected clickable empty build slots around sailimu landmark')
    for (const isl of [...sailimuPondIslands, ...sailimuSlotIslands]) {
      assert.notEqual(`${isl.gx},${isl.gz}`, '0,0', 'pond/slot must never overlap central (0,0) landmark')
    }
    assert.notEqual(
      `${sailimuPondIslands[0].gx},${sailimuPondIslands[0].gz}`,
      `${sailimuPondIslands[1].gx},${sailimuPondIslands[1].gz}`,
      'sailimu ponds must occupy distinct grid cells',
    )

    // 验证 0 池塘钓场也生成 1 座主景 + 可点击空开凿沙洲，且西沙场景绝不混入赛里木湖池塘或主景
    const emptyJzgScene = buildFisheryScenePlacements('jiuzhaigou', [])
    assert.equal(emptyJzgScene.islands.filter((i) => i.kind === 'construction').length, 1)
    assert.equal(emptyJzgScene.islands.filter((i) => i.kind === 'pond').length, 0)
    assert.ok(emptyJzgScene.islands.filter((i) => i.kind === 'slot').length >= 1)

    const xishaScene = buildFisheryScenePlacements('xisha', xishaPonds)
    assert.equal(xishaScene.islands.filter((i) => i.kind === 'construction').length, 0)
    assert.equal(xishaScene.islands.filter((i) => i.kind === 'pond').length, 3)
    assert.equal(
      xishaScene.islands.some((i) => i.id === sailimuPond1.id || i.id === sailimuPond2.id),
      false,
      'xisha scene must not contain sailimu ponds',
    )
  } finally {
    await sqlDriver.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
}, 20_000)

test('agent-pond upgraded dedup: URL normalization, same-URL lower threshold, domain/numeric keyword overlap, and no project-name over-merging', () => {
  // 1. URL 标准化：去掉 hash、尾斜杠、utm_* 等追踪参数并保留语义 query
  assert.equal(
    normalizeSourceUrl('https://Docs.Example.com/api/rate-limits/?utm_source=twitter&utm_medium=social&v=2#section-1'),
    'https://docs.example.com/api/rate-limits?v=2',
  )
  assert.equal(
    normalizeSourceUrl('https://docs.example.com/api/rate-limits?v=2&ref=hn'),
    'https://docs.example.com/api/rate-limits?v=2',
  )

  const makeFish = (overrides: Partial<PondStatePayload['fish'][number]>): PondStatePayload['fish'][number] => ({
    id: 'f-1',
    path: '/pages/f-1',
    collection: '/pages',
    recordId: 'f-1',
    pondId: 'pond-req',
    title: 'API 接口频控 180 req/min 触发 429 报错',
    summary: '批量导入超过 180 req/min (3 req/s) 触发 rate limit 导致同步中断。',
    content: '',
    species: '痛点鱼',
    rarity: 'common',
    weight: 1,
    state: 'hooked',
    version: 1,
    corroborationCount: 1,
    sourceLabel: '官方文档',
    sourceUrl: 'https://docs.example.com/api/limits#quota?utm_source=rss',
    hasUnreadUpdate: false,
    fedDownstreamCount: 0,
    exportedCount: 0,
    evidences: [
      {
        sourceTitle: '官方文档',
        sourceUrl: 'https://docs.example.com/api/limits#quota?utm_source=rss',
        excerpt: 'Default limit is 180 req/min (3 req/s)',
        contentHash: 'ev-1',
        addedAt: 1,
      },
    ],
    payload: {},
    caughtAt: 1,
    updatedAt: 1,
    ...overrides,
  })

  const rateLimitFish = makeFish({})

  // 2. 同标准化 URL + 中等主题相似度（>= 0.25）-> 触发合体增重
  const sameUrlDecision = evaluateFishDedup(
    '同步接口频控报错 批量拉取经常撞限流并中断',
    [rateLimitFish],
    { sourceUrl: 'https://docs.example.com/api/limits/' },
  )
  assert.equal(sameUrlDecision.kind, 'merge_existing')

  // 3. 同 URL 但主题完全无关（例如同一更新日志页的不同条目）-> 不误合并
  const sameUrlUnrelated = evaluateFishDedup(
    '移动端手势滑动切换深色主题配色方案',
    [rateLimitFish],
    { sourceUrl: 'https://docs.example.com/api/limits/' },
  )
  assert.equal(sameUrlUnrelated.kind, 'novel')

  // 4. 不同 URL 但高区分度技术数值/领域关键词重合（180 req/min, 3 req/s, rate limit）-> 触发合体增重
  const domainOverlapDecision = evaluateFishDedup(
    'Batch sync hits API rate limit at 180 req/min (3 req/s) with HTTP 429 errors',
    [rateLimitFish],
    { sourceUrl: 'https://github.com/org/repo/issues/999' },
  )
  assert.equal(domainOverlapDecision.kind, 'merge_existing')

  // 5. 仅共享项目名称的完全无关两条鱼 -> 严禁误合并
  const projectFish = makeFish({
    id: 'f-proj',
    path: '/pages/f-proj',
    title: 'BIU 工作台支持快捷键 1-9 快速切换小岛',
    summary: '希望在 BIU 工作台用键盘快捷键高效切岛。',
    sourceUrl: 'https://github.com/org/biu/issues/10',
    evidences: [],
  })
  const unrelatedSameProject = evaluateFishDedup(
    'BIU 工作台鱼获详情页希望支持一键导出 PDF 周报',
    [projectFish],
    { sourceUrl: 'https://github.com/org/biu/issues/25' },
  )
  assert.equal(unrelatedSameProject.kind, 'novel')
})

test('agent-pond orchestrator fixes: prompt sync, in-flight slot cap, two-phase stop, cast idempotency, prompt briefing/peers/board, and fault-tolerant tool args', async () => {
  const ctx = new Context()
  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
  ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('sqlDriver', sqlDriver)
  const db = new DatabaseService(ctx)
  const tools = new ToolsService(ctx)
  const pages = createPagesCollection()
  const sent: Array<{ sessionId: string; text: string; wait: unknown }> = []
  const cancelled: Array<{ sessionId: string; reason?: string }> = []
  const agents = createAgentsCollection(sent, cancelled)

  db.register(pages.spec as never)
  db.register(tagsCollection(db.tags, () => [{ id: 'pages', path: '/pages', label: '页面' }]))
  db.register(agents.spec as never)

  const routes = new Map<string, (route: HttpRouteLike) => Promise<void> | void>()
  ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('http', {
    route: (method: string, path: string, handler: (route: HttpRouteLike) => Promise<void> | void) => {
      routes.set(`${method} ${path}`, handler)
    },
    broadcast: () => {},
  })

  // 挂载真实插件入口与真实 ToolsService，完整覆盖 validateToolArgs 校验链路
  agentPondPlugin.apply({
    http: (ctx as unknown as { http: { route: typeof routes.set; broadcast: () => void } }).http as never,
    database: db as never,
    tools: tools as never,
  })

  // 另建一个直连 orchestrator 用于精确测试 tickAutoCast 与 dispose()
  const orch = new AgentPondOrchestrator()
  const hostCtx = {
    http: { route: () => {}, broadcast: () => {} },
    database: db as never,
    tools: tools as never,
  }

  try {
    await orch.bootstrap(hostCtx, 'local')

    // === Fix 1: 新建池塘 + 多钓手，更新池塘与更新钓手均同步 systemPrompt 与 projectPath 到 /agents ===
    const createdPond = await orch.upsertPond(
      hostCtx,
      {
        name: '武汉·需求池塘',
        templateKey: 'requirement',
        fisheryKey: 'wuhan',
        maxPendingHooks: 3,
        subject: {
          projectName: 'BIU 初始项目',
          projectPath: '/workspace/init-proj',
          topic: '初始主题',
          targetUsers: '独立开发者',
        },
      },
      'local',
    )
    const pondId = createdPond.pond.id
    const addPeer1 = await orch.managePondAngler(
      hostCtx,
      pondId,
      { action: 'add', name: '竞品侦察手', persona: '专注挖掘竞品社区痛点与差评', rodDepth: 'shallow' },
      'local',
    )
    const addPeer2 = await orch.managePondAngler(
      hostCtx,
      pondId,
      { action: 'add', name: '深潜架构手', persona: '专注深挖性能瓶颈与架构方案', rodDepth: 'deep' },
      'local',
    )
    const addPeer3 = await orch.managePondAngler(
      hostCtx,
      pondId,
      { action: 'add', name: '合规审计手', persona: '专注安全权限与多租户边界', rodDepth: 'standard' },
      'local',
    )
    assert.equal(addPeer1.ok, true)
    assert.equal(addPeer2.ok, true)
    assert.equal(addPeer3.ok, true)
    const roster = addPeer3.anglers
    assert.equal(roster.length, 4)

    // 更新池塘的 name / subject / waterMemory -> 全部已绑定 /agents 同步更新 systemPrompt 与 projectPath
    await orch.upsertPond(
      hostCtx,
      {
        id: pondId,
        name: '123·需求池塘',
        subject: {
          projectName: 'BIU 2.0 协作台',
          projectPath: '/workspace/biu-v2',
          topic: '多 Agent 令牌治理与降本增效',
          targetUsers: 'AI 研发团队',
        },
        waterMemory: {
          goal: '持续挖掘真实高价值令牌浪费痛点',
          constraints: ['必须附带真实出处'],
          tasteProfile: '偏好可量化实证，拒绝空泛观点',
          antiPatterns: [],
          lastEvolvedAt: null,
        },
      },
      'local',
    )

    for (const slot of roster) {
      const agRow = agents.rows.find((r) => r.id === slot.agentId)
      assert.ok(agRow, `expected /agents row for ${slot.id}`)
      assert.equal(agRow.projectPath, '/workspace/biu-v2')
      const sp = String(agRow.systemPrompt ?? '')
      assert.ok(sp.includes('123·需求池塘'), `expected synced pond name in systemPrompt: ${sp}`)
      assert.ok(sp.includes('BIU 2.0 协作台'), `expected synced projectName in systemPrompt: ${sp}`)
      assert.ok(sp.includes('多 Agent 令牌治理与降本增效'), `expected synced topic in systemPrompt: ${sp}`)
      assert.ok(sp.includes('偏好可量化实证'), `expected synced waterMemory in systemPrompt: ${sp}`)
    }

    // 更新单名钓手的 name 与 persona -> 对应 /agents 的 systemPrompt 实时同步
    await orch.managePondAngler(
      hostCtx,
      pondId,
      {
        action: 'update',
        anglerId: roster[1].id,
        name: '一线客诉捕手',
        persona: '只抓 GitHub Issue 与工单里的真实崩溃复现步骤',
      },
      'local',
    )
    const updatedPeerRow = agents.rows.find((r) => r.id === roster[1].agentId)!
    assert.ok(String(updatedPeerRow.systemPrompt ?? '').includes('一线客诉捕手'))
    assert.ok(String(updatedPeerRow.systemPrompt ?? '').includes('只抓 GitHub Issue 与工单里的真实崩溃复现步骤'))

    // === Fix 4: buildCastPrompt 公共简报（未编辑跳过 / 编辑后截断 <=1200 字）、本岛已有鱼获榜、队友分工、防猜链/节流节奏/4行JSON示例 ===
    // 4a. 先种一条活跃鱼获和一条已放生鱼获（用于验证鱼获榜包含活跃鱼且排除已放生鱼）
    const existingFish = await orch.catchFish(
      hostCtx,
      {
        pondId,
        title: '高并发抓取同一 URL 缺乏单飞合并导致重复耗流',
        summary: '5 个代理同时抓取相同文档页，浪费 5 倍带宽和上下文。',
        species: '痛点鱼',
        rarity: 'rare',
        sourceTitle: '生产日志 #1',
      },
      'local',
    )
    assert.equal(existingFish.ok, true)

    const noiseFish = await orch.catchFish(
      hostCtx,
      {
        pondId,
        title: '放生样本：泛泛而谈的 AI 趋势总结',
        summary: '缺少实际场景与证据的宏大叙事。',
        species: '脑洞鱼',
        sourceTitle: '水帖',
      },
      'local',
    )
    assert.equal(noiseFish.ok, true)
    await orch.actOnFish(hostCtx, { fishPath: noiseFish.path!, action: 'release', reasonTag: '缺证据' }, 'local')

    // 4b. 未修改自动生成的岛页正文 -> 不注入【本岛公共简报】
    const sentBeforeBriefTest = sent.length
    const castWithoutCustomBrief = await orch.castLine(
      hostCtx,
      { pondId, anglerId: roster[1].id, manual: true },
      'local',
    )
    assert.equal(castWithoutCustomBrief.ok, true)
    const promptNoBrief = sent[sentBeforeBriefTest].text
    assert.equal(promptNoBrief.includes('【本岛公共简报】'), false, 'boilerplate island page must NOT inject public briefing')
    assert.ok(promptNoBrief.includes('【本岛已有鱼获（严禁重复上报同类观点）】'))
    const catchBoardSection =
      promptNoBrief.split('【本岛已有鱼获（严禁重复上报同类观点）】\n')[1]?.split('\n\n【')[0] ?? ''
    assert.ok(catchBoardSection.includes('高并发抓取同一 URL 缺乏单飞合并导致重复耗流'))
    assert.equal(
      catchBoardSection.includes('放生样本：泛泛而谈的 AI 趋势总结'),
      false,
      'released fish must not appear in active catch board',
    )
    assert.ok(promptNoBrief.includes('【同岛队友分工】'))
    assert.ok(promptNoBrief.includes('深潜架构手'))
    assert.ok(promptNoBrief.includes('严禁凭记忆猜造文档/社区 URL'))
    assert.ok(promptNoBrief.includes('shallow（浅水速扫）：每条鱼 1 次 web_search + 1~2 次 web_fetch'))
    assert.ok(promptNoBrief.includes('"payload":'))
    assert.ok(promptNoBrief.includes('<= 250 字'))

    // 4c. 写入超过 1200 字的用户手写简报 -> 注入【本岛公共简报】并截断至 <= 1200 字
    const longBrief = `本岛聚焦武汉钓场实测优化。\n${'重点关注并发去重与限流退避策略。'.repeat(100)}`
    await db.writeContent(`/pages/${pondId}`, longBrief)
    const castWithCustomBrief = await orch.castLine(
      hostCtx,
      { pondId, anglerId: roster[2].id, manual: true },
      'local',
    )
    assert.equal(castWithCustomBrief.ok, true)
    const promptWithBrief = sent[sent.length - 1].text
    assert.ok(promptWithBrief.includes('【本岛公共简报】'))
    const briefSection = promptWithBrief.split('【本岛公共简报】\n')[1]?.split('\n\n【')[0] ?? ''
    assert.ok(briefSection.length > 0 && briefSection.length <= 1200, `expected briefing <= 1200 chars, got ${briefSection.length}`)
    assert.ok(promptWithBrief.includes('deep（深水精挖）：每条鱼 2 次 web_search + 3~4 次 web_fetch'))

    // === Fix 2: 在岗钓手已覆盖剩余空位时，tickAutoCast 与 castLine 不得浪费唤醒空闲钓手 ===
    // 当前池塘 maxPendingHooks = 3，已勾 1 条（remainingSlots = 2），roster[1] 与 roster[2] 正在岗（inFlightCount = 2）
    // => effectiveRemaining = 0！此时 roster[0] 和 roster[3] 空闲但都不应被自动续竿唤醒
    const sentBeforeTick = sent.length
    await orch.tickAutoCast(hostCtx)
    assert.equal(sent.length, sentBeforeTick, 'tickAutoCast must NOT dispatch idle anglers when in-flight anglers cover remaining slots')

    const autoCastSkipped = await orch.castLine(hostCtx, { pondId, manual: false }, 'local')
    assert.equal(autoCastSkipped.ok, false)
    assert.equal(autoCastSkipped.alreadyRunning, true)
    assert.equal(sent.length, sentBeforeTick)

    const manualWholeSkipped = await orch.castLine(hostCtx, { pondId, manual: true }, 'local')
    assert.equal(manualWholeSkipped.ok, false)
    assert.equal(manualWholeSkipped.alreadyRunning, true)
    assert.equal(sent.length, sentBeforeTick)

    // 停掉 roster[2] 后：inFlightCount = 1，remainingSlots = 2 => effectiveRemaining = 1
    // 手动整岛抛竿（3 名空闲钓手）必须受 effectiveRemaining = 1 封顶，只派 1 名！
    await orch.stopFishing(hostCtx, pondId, 'local', roster[2].id)
    const manualCapped = await orch.castLine(hostCtx, { pondId, manual: true }, 'local')
    assert.equal(manualCapped.ok, true)
    assert.equal(manualCapped.dispatchedCount, 1, 'whole-pond manual cast must be capped by effectiveRemaining')

    // === Fix 3b: 短窗口整岛抛竿幂等守卫（防双击/0.3s 重复整岛派单）===
    // 调高上限让池塘有充足空位，但短窗口内连点两次整岛抛竿只允许放行一次
    await orch.upsertPond(hostCtx, { id: pondId, maxPendingHooks: 10 }, 'local')
    await orch.stopFishing(hostCtx, pondId, 'local')
    const sentBeforeRapid = sent.length
    const [r1, r2] = await Promise.all([
      orch.castLine(hostCtx, { pondId, manual: true }, 'local'),
      orch.castLine(hostCtx, { pondId, manual: true }, 'local'),
    ])
    const okCount = [r1, r2].filter((r) => r.ok).length
    assert.equal(okCount, 1, 'concurrent duplicate whole-pond castLine must only dispatch once')
    assert.equal(sent.length, sentBeforeRapid + 4)

    // 0.01s 后再次顺序点击整岛抛竿，即使再把全部钓手设为非忙，2000ms 去重窗口仍会拦截重复整岛派单
    const r3 = await orch.castLine(hostCtx, { pondId, manual: true }, 'local')
    assert.equal(r3.ok, false)
    assert.equal(r3.alreadyRunning, true)
    assert.equal(sent.length, sentBeforeRapid + 4)

    // === Fix 5: 真实 ToolsService 校验下的容错 pond_catch_fish（平铺顶层字段自动折叠入 payload + 省略 pondId 自动推断目标池塘）===
    const toolResult = (await tools.invoke('pond_catch_fish', {
      // 刻意省略 pondId，并通过 anglerId 定位到非默认池塘 pondId
      anglerId: roster[1].id,
      title: '省略 pondId 且平铺结构化字段的容错测试鱼',
      summary: '验证 additionalProperties: true 允许顶层 schema 字段自动折叠进 payload 且按 anglerId 定位到正确池塘。',
      species: '痛点鱼',
      sourceTitle: '容错单测',
      targetUser: '多 Agent 开发者',
      painPoint: '模型偶发将 schema 字段写到顶层导致工具校验报错',
      workaround: '重复重试浪费大量 Token',
    })) as { ok: boolean; outcome: string; path: string }
    assert.equal(toolResult.ok, true, JSON.stringify(toolResult))
    assert.equal(toolResult.outcome, 'spawned')

    const stateAfterFaultTolerant = await orch.readState(hostCtx, { autoBootstrap: false, wsId: 'local' })
    const foldedFish = stateAfterFaultTolerant.fish.find((f) => f.path === toolResult.path)
    assert.ok(foldedFish, 'expected fault-tolerant caught fish to be persisted')
    assert.equal(foldedFish.pondId, pondId, 'expected missing pondId to auto-resolve to angler pond rather than ponds[0]')
    assert.equal(foldedFish.payload['目标用户'], '多 Agent 开发者')
    assert.equal(foldedFish.payload['核心痛点'], '模型偶发将 schema 字段写到顶层导致工具校验报错')
    assert.equal(foldedFish.payload['现有替代'], '重复重试浪费大量 Token')

    // 若省略 pondId 且无法从 anglerId / agentId / 活跃锁推断出唯一池塘（且有多座池塘）-> 返回清晰错误而非错落入 ponds[0]
    await orch.stopFishing(hostCtx, pondId, 'local')
    const unresolvedRes = (await tools.invoke('pond_catch_fish', {
      title: '无法定位池塘的孤立鱼获',
      summary: '没有任何池塘或钓手归属线索。',
    })) as { ok: boolean; outcome: string }
    assert.equal(unresolvedRes.ok, false)
    assert.equal(unresolvedRes.outcome, 'error')

    // === Fix 3a: 两阶段满标停机（先同步 cancel 队友 + 清理自身活跃锁与 stopReason，80ms 后再延迟 cancel 自己）===
    await orch.upsertPond(hostCtx, { id: pondId, maxPendingHooks: 3 }, 'local')
    await orch.castLine(hostCtx, { pondId, manual: true }, 'local')
    // 此时已有 2 条 hooked（existingFish + foldedFish），第 3 条由 roster[0] 触发满标 3/3
    const cancelsBeforeTwoPhase = cancelled.length
    const capHit = await orch.catchFish(
      hostCtx,
      {
        pondId,
        anglerId: roster[0].id,
        agentId: roster[0].agentId,
        title: '满标第 3 条鱼：验证两阶段安全停机',
        summary: '落鱼时先停队友不自杀，再延迟硬停自己。',
        sourceTitle: '两阶段测试',
      },
      'local',
    )
    assert.equal(capHit.ok, true)
    assert.equal(capHit.outcome, 'spawned')

    // 同步阶段：其余 3 名队友已立刻 cancel，落鱼钓手本人尚未被 cancel
    const syncPhaseCancels = cancelled.slice(cancelsBeforeTwoPhase)
    assert.equal(syncPhaseCancels.length, 3)
    assert.equal(syncPhaseCancels.some((c) => c.sessionId === roster[0].agentId), false)

    // 且落鱼钓手自身的 activeCast 锁已被清理、stopReason 已设为「已满标自动停竿」
    const stateRightAfterCap = await orch.readState(hostCtx, { autoBootstrap: false, wsId: 'local' })
    const callerView = stateRightAfterCap.pondStats[pondId].anglers.find((a) => a.id === roster[0].id)!
    assert.equal(callerView.busy, false, 'caller activeCast lock should be cleared immediately on full cap')
    assert.equal(callerView.stopReason, '已满标自动停竿')

    // 延迟阶段（>80ms）：落鱼钓手本人也收到硬停 cancel
    await new Promise((r) => setTimeout(r, 120))
    const allPhaseCancels = cancelled.slice(cancelsBeforeTwoPhase)
    assert.equal(allPhaseCancels.length, 4)
    assert.ok(allPhaseCancels.some((c) => c.sessionId === roster[0].agentId && c.reason === '已满标自动停竿'))

    // 验证 dispose() 清理未触发的延迟 cancel 定时器（不会在销毁后继续调用 cancel）
    const cancelsBeforeDisposeTest = cancelled.length
    await orch.catchFish(
      hostCtx,
      {
        pondId,
        anglerId: roster[1].id,
        agentId: roster[1].agentId,
        title: '已满标溢出鱼：用于测试 dispose 清理延迟定时器',
        summary: '触发 Path C 满标拦截并排程延迟 cancel，随即 dispose 取消。',
      },
      'local',
    )
    orch.dispose()
    const cancelsRightAfterDispose = cancelled.length
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(
      cancelled.length,
      cancelsRightAfterDispose,
      'dispose() must cancel pending deferred self-cancel timers',
    )
    assert.ok(cancelsRightAfterDispose >= cancelsBeforeDisposeTest)
  } finally {
    orch.dispose()
    await sqlDriver.close()
  }
}, 20_000)
