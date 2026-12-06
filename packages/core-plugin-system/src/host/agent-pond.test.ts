// @vitest-environment node
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, type Plugin } from 'cordis'
import { DatabaseService } from '../../../core-file-system/src/host/index.ts'
import { tagsCollection } from '../../../core-file-system/src/host/tags-collection.ts'
import { wrapStorePlugin } from '../../../host-hub/src/host/store-context.ts'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { PluginStoreService } from './store.ts'
import type { HttpRouteLike } from '../../../../.plugin-dev/agent-pond/host/db-types.ts'
import type { PondStatePayload } from '../../../../.plugin-dev/agent-pond/shared/types.ts'
import {
  computeTextSimilarity,
  computeUpgradedRarity,
  evaluateFishDedup,
  hashEvidence,
} from '../../../../.plugin-dev/agent-pond/host/dedup.ts'
import { Pond3DBatch } from '../../../../.plugin-dev/agent-pond/web/pond3d-engine.ts'
import { buildAtoll3DWorld, computeEmptyBuildSlots, resolvePondPositions } from '../../../../.plugin-dev/agent-pond/web/pond3d-scene.ts'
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
        fields: {
          ...REQUIRED_RECORD_FIELDS,
          title: { type: 'string' as const, label: '标题', writable: true },
        },
      },
      records: { create: true, update: true, delete: false },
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
    },
  }
}

function createAgentsCollection(sent: Array<{ sessionId: string; text: string; wait: unknown }>) {
  let seq = 0
  const rows: Array<Record<string, unknown>> = [{ id: 'agent-angler-1', title: '默认钓手', busy: false }]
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
          busy: { type: 'boolean' as const },
        },
      },
      records: { create: true, update: false },
      list: () => rows,
      get: (id: string) => rows.find((r) => r.id === id),
      create: (items: Array<Record<string, unknown>>) =>
        items.map((item) => {
          const id = String(item.id ?? `agent-auto-${++seq}`)
          const rec = { ...item, id, title: String(item.title ?? id), busy: false }
          rows.push(rec)
          return rec as { id: string }
        }),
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

test('agent-pond 3D tropical atoll scene builds islands, translucent water, empty build plots, and drivable boat cleanly', () => {
  const cfg = createDefaultPondPluginConfig()
  const posMap = resolvePondPositions(cfg.ponds)
  assert.equal(posMap.size, 3)
  const emptySlots = computeEmptyBuildSlots(posMap)
  assert.ok(emptySlots.length >= 4, `expected empty build slots on big map, got ${emptySlots.length}`)

  const batch = new Pond3DBatch()
  const world = buildAtoll3DWorld(batch, {
    ponds: cfg.ponds,
    fish: [],
    pondStats: {},
    activePondId: cfg.ponds[0].id,
    selectedFishPath: null,
    hoveredId: null,
    boat: { x: -12, z: 4, yaw: 0.5, speed: 2.1, steerBank: 0.05, manualUntil: 0 },
    particles: [],
    t: 1.5,
  })
  assert.ok(batch.opaque.box.length > 20, 'should emit 3D cottages, piers, and boat geometry')
  assert.ok(batch.opaque.cyl.length > 20, 'should emit 3D sandy islands, palms, and reef bases')
  assert.ok(batch.translucent.box.length >= 1, 'should emit translucent animated 3D ocean surface')
  assert.ok(world.hitBoxes.some((h) => h.kind === 'pond'))
  assert.ok(world.hitBoxes.some((h) => h.kind === 'build-plot'))
  assert.ok(world.hitBoxes.some((h) => h.kind === 'angler'))
  assert.ok(world.lights.length >= 1, 'should emit warm dock lantern point lights')
})

test('agent-pond packs cleanly, mounts inside StoreCapability sandbox, and executes full fishing loop', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'biu-pond-e2e-'))
  try {
    const ctx = new Context()
    const db = new DatabaseService(ctx)
    const pages = createPagesCollection()
    const sent: Array<{ sessionId: string; text: string; wait: unknown }> = []
    const agents = createAgentsCollection(sent)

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
    assert.equal(packedManifest.name, '灵池垂钓')

    // 2. 在生产同款 wrapStorePlugin 沙箱下挂载 host.js
    const hostFile = join(pluginDir, 'agent-pond', 'host.js')
    const mod = (await import(`${pathToFileURL(hostFile).href}?t=${Date.now()}`)) as Plugin
    await ctx.plugin(wrapStorePlugin(mod, 'agent-pond'))
    assert.ok(registeredTools.has('pond_catch_fish'), 'pond_catch_fish tool should be registered')

    // 3. 首次 GET /api/agent-pond/state 自动初始化 #鱼获 超标签和默认三连池塘（初始未立题，禁止无方向瞎钓）
    const initRes = await callRoute(routes, 'GET /api/agent-pond/state', { query: 'bootstrap=1', workspaceId: 'ws-pond' })
    assert.equal(initRes.status, 200)
    const initState = initRes.body as unknown as PondStatePayload
    assert.equal(initState.config.ponds.length, 3)
    assert.equal(initState.config.ponds[0].id, 'pond-req')
    assert.equal(initState.pondStats['pond-req'].needsSetup, true)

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
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})
