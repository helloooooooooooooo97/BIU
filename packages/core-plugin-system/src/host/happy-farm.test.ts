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
import type { HttpRouteLike } from '../../../../.plugin-dev/happy-farm/host/db-types.ts'
import { createDefaultFarmConfig, type FarmItem, type FarmStatePayload } from '../../../../.plugin-dev/happy-farm/shared/types.ts'
import { appendPerfHistory, computePerfTrend } from '../../../../.plugin-dev/happy-farm/host/perf-runner.ts'
import { LegoAudio, legoAudio } from '../../../../.plugin-dev/happy-farm/web/lego-audio.ts'
import { LegoBatch, MAX_POINT_LIGHTS } from '../../../../.plugin-dev/happy-farm/web/lego-engine.ts'
import {
  buildLegoFarmScene,
  buildLegoPlanetDynamic,
  buildLegoPlanetStatic,
  resetPlanetSceneCaches,
} from '../../../../.plugin-dev/happy-farm/web/lego-scene.ts'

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
          const rec = { ...item, id, title: String(item.title ?? '未命名页面') }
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
    },
  }
}

function createAgentsCollection(sent: Array<{ sessionId: string; text: string; wait: unknown }>) {
  const rows = [
    { id: 'agent-scout', title: '巡检猫', busy: false },
    { id: 'agent-fixer', title: '除虫侠', busy: false },
  ]
  return {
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
    records: { create: false, update: false },
    list: () => rows,
    get: (id: string) => rows.find((r) => r.id === id),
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
  }
}

async function callRoute(
  routes: Map<string, (route: HttpRouteLike) => Promise<void> | void>,
  key: string,
  opts?: { query?: string; body?: unknown; workspaceId?: string },
) {
  const handler = routes.get(key)
  assert.ok(handler, `missing route ${key}`)
  let status = 0
  let response: unknown = null
  await handler({
    query: new URLSearchParams(opts?.query ?? ''),
    params: {},
    req: { headers: opts?.workspaceId ? { 'x-biu-workspace': opts.workspaceId } : {} },
    json: async <T = unknown>() => (opts?.body ?? {}) as T,
    send: (s, b) => {
      status = s
      response = b
    },
  })
  return { status, body: response as Record<string, unknown> }
}

test('happy-farm packs cleanly, mounts inside real StoreCapability sandbox, handles database/change and full agent loop without blocked capabilities', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'biu-hf-e2e-'))
  try {
    const ctx = new Context()
    const db = new DatabaseService(ctx)
    const pages = createPagesCollection()
    const sent: Array<{ sessionId: string; text: string; wait: unknown }> = []
    db.register(pages.spec as never)
    db.register(tagsCollection(db.tags, () => [{ id: 'pages', path: '/pages', label: '页面' }]))
    db.register(createAgentsCollection(sent) as never)

    const scopes: Array<{ collection: string; id: string; scope: string }> = []
    const origRemember = db.rememberScope.bind(db)
    db.rememberScope = (collection, recordId, scope) => {
      scopes.push({ collection, id: recordId, scope })
      origRemember(collection, recordId, scope)
    }

    const routes = new Map<string, (route: HttpRouteLike) => Promise<void> | void>()
    const registeredTools: string[] = []
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('http', {
      route: (method: string, path: string, handler: (route: HttpRouteLike) => Promise<void> | void) => {
        routes.set(`${method} ${path}`, handler)
      },
      broadcast: () => {},
    })
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('tools', {
      register: (tool: { name: string }) => {
        registeredTools.push(tool.name)
      },
      annotate: () => {},
    })
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('hub', {
      snapshot: () => ({ plugins: [] }),
      adopt: async () => {},
      drop: async () => {},
    })

    // 1. 走真实的 PluginStoreService.pack('happy-farm') 打包 host.js 与 web.js
    const pluginDir = join(tempRoot, '.plugin')
    const store = new PluginStoreService(
      ctx,
      pluginDir,
      join(tempRoot, 'store.json'),
      resolve(import.meta.dirname, '../../../../.plugin-dev'),
    ).open()
    const packed = await store.pack('happy-farm')
    assert.equal(packed.id, 'happy-farm')
    const packedManifest = JSON.parse(await readFile(join(pluginDir, 'happy-farm', 'manifest.json'), 'utf8')) as { name: string }
    assert.equal(packedManifest.name, '乐高研发星球')

    // 2. 加载打包后的真实 host.js，并用生产环境同一套 wrapStorePlugin 沙箱挂载（严格拦截 account/agents 等内核服务）
    const hostFile = join(pluginDir, 'happy-farm', 'host.js')
    const mod = (await import(`${pathToFileURL(hostFile).href}?t=${Date.now()}`)) as Plugin
    await ctx.plugin(wrapStorePlugin(mod, 'happy-farm'))
    assert.ok(registeredTools.includes('farm_run_perf'))

    // 3. 触发真实 database/change 事件（之前会触发 StoreCapabilityError: service:account 崩溃）
    ;(ctx.emit as (name: string, ...args: unknown[]) => void)('database/change', '/pages')
    await new Promise((r) => setTimeout(r, 40))

    // 4. GET /api/happy-farm/state 自动幂等初始化 3 个空间共享标签
    const state1 = await callRoute(routes, 'GET /api/happy-farm/state', {
      query: 'bootstrap=1',
      workspaceId: 'ws-alpha',
    })
    assert.equal(state1.status, 200)
    assert.equal(state1.body.tagsReady, true)
    assert.equal(scopes.length, 3)
    assert.ok(scopes.every((s) => s.collection === '/tags' && s.scope === 'workspace'))
    const bugTagId = (state1.body.config as { tags: { bugTagId: string } }).tags.bugTagId

    // 5. 给已有页面贴 #BUG 不覆盖它原本的标签
    await db.create('/tags', [{ title: '原有标签' }])
    const existingTagId = (await db.list('/tags')).items?.find((t) => t.title === '原有标签')?.id as string
    const createdPage = await db.create('/pages', [{ title: '登录流程说明' }])
    const pageId = String(createdPage.items?.[0]?.value?.id ?? '')
    await db.update(`/pages/${pageId}`, { tag: { tags: [existingTagId], values: {} } })

    const planted = await callRoute(routes, 'POST /api/happy-farm/plant', {
      workspaceId: 'ws-alpha',
      body: { kind: 'bug', collection: '/pages', recordId: pageId, values: { 严重度: 'P0', 来源: '人工' } },
    })
    assert.equal(planted.status, 200)
    const afterStamp = await db.read(`/pages/${pageId}`)
    assert.ok('value' in afterStamp)
    const tagData = (afterStamp.value as Record<string, unknown> | undefined)?.tag as {
      tags: string[]
      values: Record<string, Record<string, unknown>>
    }
    assert.ok(tagData.tags.includes(existingTagId))
    assert.ok(tagData.tags.includes(bugTagId))
    assert.equal(tagData.values[bugTagId]?.['严重度'], 'P0')

    // 6. PUT /api/happy-farm/config 绑定优化目标项目目录、农夫与安全阀
    const cfgRes = await callRoute(routes, 'PUT /api/happy-farm/config', {
      workspaceId: 'ws-alpha',
      body: {
        mode: 'auto',
        project: {
          name: '支付核心服务',
          cwd: tempRoot,
          defaultCollection: '/pages',
        },
        safety: { maxRetries: 2, recordCooldownSec: 5, scoutIntervalMin: 15, maxConcurrent: 2 },
        farmers: {
          scout: { role: 'scout', agentId: 'agent-scout', enabled: true },
          fixer: { role: 'fixer', agentId: 'agent-fixer', enabled: true },
        },
      },
    })
    assert.equal(cfgRes.status, 200)
    assert.equal((cfgRes.body.config as { project?: { name?: string } })?.project?.name, '支付核心服务')

    // 7. POST /api/happy-farm/dispatch 派农夫除虫 -> 经 db.action('/agents/<id>', 'send') 唤醒，且注入绑定的项目名与目录
    const fixRes = await callRoute(routes, 'POST /api/happy-farm/dispatch', {
      workspaceId: 'ws-alpha',
      body: { action: 'fix', targetPath: `/pages/${pageId}` },
    })
    assert.equal(fixRes.status, 200)
    assert.equal(fixRes.body.ok, true)
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.sessionId, 'agent-fixer')
    assert.equal(sent[0]!.wait, false)
    assert.match(sent[0]!.text, new RegExp(`/pages/${pageId}`))
    assert.match(sent[0]!.text, /支付核心服务/)
    assert.ok(sent[0]!.text.includes(tempRoot))

    // 8. 触发熔断保护 -> 拒绝派发 -> 解除熔断
    await callRoute(routes, 'POST /api/happy-farm/update-item', {
      workspaceId: 'ws-alpha',
      body: { path: `/pages/${pageId}`, tagId: bugTagId, values: { 状态: '待排查', 重试次数: 2 } },
    })
    const fused = await callRoute(routes, 'POST /api/happy-farm/dispatch', {
      workspaceId: 'ws-alpha',
      body: { action: 'fix', targetPath: `/pages/${pageId}` },
    })
    assert.equal(fused.status, 200)
    assert.equal(fused.body.ok, false)
    assert.match(String(fused.body.message), /熔断/)

    await callRoute(routes, 'POST /api/happy-farm/dispatch', {
      workspaceId: 'ws-alpha',
      body: { action: 'reset-fuse', targetPath: `/pages/${pageId}` },
    })

    // 9. 性能水井实测：通过与超阈值自动生虫
    const perfFail = await callRoute(routes, 'POST /api/happy-farm/plant', {
      workspaceId: 'ws-alpha',
      body: {
        kind: 'perf',
        collection: '/pages',
        title: '慢接口探针',
        values: { 指标名: '耗时(ms)', 命令或目标: `node -e "console.log('FARM_METRIC=950')"`, 阈值: 200 },
      },
    })
    assert.equal(perfFail.status, 200)
    const runFail = await callRoute(routes, 'POST /api/happy-farm/dispatch', {
      workspaceId: 'ws-alpha',
      body: { action: 'run-perf', targetPath: String(perfFail.body.path), spawnBugOnFail: true },
    })
    assert.equal(runFail.status, 200)
    assert.equal(runFail.body.ok, false)
    assert.ok(String(runFail.body.spawnedBugPath ?? '').startsWith('/pages/'))

    // 10. 一键体验预设
    const presetRes = await callRoute(routes, 'POST /api/happy-farm/preset', { workspaceId: 'ws-alpha' })
    assert.equal(presetRes.status, 200)
    assert.equal((presetRes.body.created as string[]).length, 2)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('lego-scene builds 3D LEGO bricks, studs, hitBoxes, and projected anchors for farm items', () => {
  const cfg = createDefaultFarmConfig()
  cfg.farmers.fixer.agentId = 'agent-fixer'
  const bugItem: FarmItem = {
    stampId: 's-1',
    collection: '/pages',
    recordId: 'p-bug',
    path: '/pages/p-bug',
    table: '页面',
    title: '登录超时异常',
    kind: 'bug',
    tagId: 'bug',
    values: {},
    status: '待排查',
    stage: 'todo',
    progress: 0.2,
    severity: 'P0',
    retries: 3,
    fused: true,
    busy: true,
  }
  const issueItem: FarmItem = {
    stampId: 's-2',
    collection: '/pages',
    recordId: 'p-issue',
    path: '/pages/p-issue',
    table: '页面',
    title: '上线 3D 乐高研发星球',
    kind: 'issue',
    tagId: 'issue',
    values: {},
    status: '已成熟',
    stage: 'done',
    progress: 1,
    retries: 0,
    fused: false,
    busy: false,
  }
  const perfItem: FarmItem = {
    stampId: 's-3',
    collection: '/pages',
    recordId: 'p-perf',
    path: '/pages/p-perf',
    table: '页面',
    title: '构建耗时水井',
    kind: 'perf',
    tagId: 'xing-neng-ce-shi',
    values: {},
    status: '达标',
    stage: 'done',
    progress: 1,
    retries: 0,
    fused: false,
    busy: true,
    perf: { metric: '耗时(ms)', command: 'npm run build', baseline: 200, latest: 180, threshold: 500, passed: true, lastRunAt: Date.now() },
  }
  const mockState: FarmStatePayload = {
    config: cfg,
    tagsReady: true,
    availableTags: [],
    bugs: [bugItem],
    issues: [issueItem],
    perfs: [perfItem],
    agents: [{ id: 'agent-fixer', title: '乐高除虫侠', busy: true }],
    plugins: [],
    collections: [{ path: '/pages', label: '页面' }],
    logs: [],
    runtime: { activeLocks: [], mode: 'manual', nextScoutAt: null, fusedCount: 1 },
  }

  const batch = new LegoBatch()
  const built = buildLegoFarmScene(batch, {
    state: mockState,
    fieldItems: [bugItem, issueItem],
    hoveredId: 'plot:/pages/p-bug',
    selectedPath: '/pages/p-issue',
    busyKey: '/pages/p-perf',
    equippedTool: 'inspect',
    time: 1.5,
  })

  assert.ok(batch.bricks.length > 100, `expected >100 LEGO bricks, got ${batch.bricks.length}`)
  assert.ok(batch.studs.length > 200, `expected >200 LEGO studs, got ${batch.studs.length}`)
  assert.ok(batch.lights.length > 0, 'expected Night-Mode LEGO point lights')
  assert.ok(batch.hitBoxes.some((b) => b.id === 'plot:/pages/p-bug' && b.kind === 'plot'))
  assert.ok(batch.hitBoxes.some((b) => b.id === 'plot:/pages/p-issue' && b.kind === 'plot'))
  assert.ok(batch.hitBoxes.some((b) => b.id === 'well:/pages/p-perf' && b.kind === 'well'))
  assert.ok(batch.hitBoxes.some((b) => b.id === 'farmer:fixer' && b.kind === 'farmer'))
  assert.ok(batch.hitBoxes.some((b) => b.id === 'shed' && b.kind === 'shed'))
  assert.ok(batch.hitBoxes.some((b) => b.id === 'barn' && b.kind === 'barn'))
  assert.ok(batch.hitBoxes.some((b) => b.id === 'spawn-pad' && b.kind === 'spawn-pad'))
  assert.ok(built.anchorMap.has('/pages/p-bug'))
  assert.ok(built.anchorMap.has('/pages/p-perf'))
  assert.ok(built.districts.length >= 5, 'expected overview + 4 named districts')
  assert.ok(built.minimapDots.length >= 3, 'expected minimap dots for items/landmarks')
  assert.ok(built.labels.some((l) => l.title === '登录超时异常' && l.badge === '🚨熔断'))
})

test('happy-farm auto-spawns internal LEGO minifig agents without manual binding when /agents supports create', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'biu-hf-autospawn-'))
  try {
    const ctx = new Context()
    const db = new DatabaseService(ctx)
    const pages = createPagesCollection()
    const sent: Array<{ sessionId: string; text: string; wait: unknown }> = []
    let agentSeq = 0
    const agentRows: Array<{ id: string; title: string; busy: boolean }> = []
    db.register(pages.spec as never)
    db.register(tagsCollection(db.tags, () => [{ id: 'pages', path: '/pages', label: '页面' }]))
    db.register({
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
      records: { create: true, update: false },
      list: () => agentRows,
      get: (id: string) => agentRows.find((r) => r.id === id),
      create: (items: Array<Record<string, unknown>>) =>
        items.map((item) => {
          const id = `auto-agent-${++agentSeq}`
          const rec = { id, title: String(item.title ?? id), busy: false }
          agentRows.push(rec)
          return rec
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
    } as never)

    const routes = new Map<string, (route: HttpRouteLike) => Promise<void> | void>()
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('http', {
      route: (method: string, path: string, handler: (route: HttpRouteLike) => Promise<void> | void) => {
        routes.set(`${method} ${path}`, handler)
      },
      broadcast: () => {},
    })
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('tools', {
      register: () => {},
      annotate: () => {},
    })
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('hub', {
      snapshot: () => ({ plugins: [] }),
      adopt: async () => {},
      drop: async () => {},
    })

    const pluginDir = join(tempRoot, '.plugin')
    const store = new PluginStoreService(
      ctx,
      pluginDir,
      join(tempRoot, 'store.json'),
      resolve(import.meta.dirname, '../../../../.plugin-dev'),
    ).open()
    await store.pack('happy-farm')
    const hostFile = join(pluginDir, 'happy-farm', 'host.js')
    const mod = (await import(`${pathToFileURL(hostFile).href}?t=${Date.now()}`)) as Plugin
    await ctx.plugin(wrapStorePlugin(mod, 'happy-farm'))

    // 首次进入自动初始化并孵化内部小人（无需手动绑定）
    const initRes = await callRoute(routes, 'GET /api/happy-farm/state', { query: 'bootstrap=1', workspaceId: 'ws-auto' })
    assert.equal(initRes.status, 200)
    assert.ok(agentRows.length >= 3, `expected >=3 auto-spawned internal agents, got ${agentRows.length}`)

    // 种一条 Bug 后无需手动绑定直接派单除虫
    const planted = await callRoute(routes, 'POST /api/happy-farm/plant', {
      workspaceId: 'ws-auto',
      body: { kind: 'bug', title: '零配置自动除虫测试' },
    })
    assert.equal(planted.status, 200)

    const fixRes = await callRoute(routes, 'POST /api/happy-farm/dispatch', {
      workspaceId: 'ws-auto',
      body: { action: 'fix', targetPath: String(planted.body.path) },
    })
    assert.equal(fixRes.status, 200)
    assert.equal(fixRes.body.ok, true)
    assert.equal(sent.length, 1)
    assert.ok(String(fixRes.body.sessionId ?? '').startsWith('auto-agent-'))

    // 手动点 "+ 孵化小人" 可再生成一位新小人
    const spawnRes = await callRoute(routes, 'POST /api/happy-farm/dispatch', {
      workspaceId: 'ws-auto',
      body: { action: 'spawn-agent', role: 'fixer', note: 'new' },
    })
    assert.equal(spawnRes.status, 200)
    assert.equal(spawnRes.body.ok, true)
    assert.ok(agentRows.length >= 4)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('happy-farm persists activeLocks/activeTasks telemetry, supports batch-fix, planet growth stats, and perf history/trend', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'biu-hf-v2-'))
  try {
    const ctx = new Context()
    const db = new DatabaseService(ctx)
    const pages = createPagesCollection()
    const sent: Array<{ sessionId: string; text: string }> = []
    let agentSeq = 0
    const agentRows: Array<{ id: string; title: string; busy: boolean }> = []
    const progressByAgent = new Map<string, Record<string, unknown>>()

    db.register(pages.spec as never)
    db.register(tagsCollection(db.tags, () => [{ id: 'pages', path: '/pages', label: '页面' }]))
    db.register({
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
      records: { create: true, update: false },
      list: () => agentRows,
      get: (id: string) => agentRows.find((r) => r.id === id),
      create: (items: Array<Record<string, unknown>>) =>
        items.map((item) => {
          const id = `v2-agent-${++agentSeq}`
          const rec = { id, title: String(item.title ?? id), busy: false }
          agentRows.push(rec)
          return rec
        }),
      actions: [
        {
          id: 'send',
          label: '发消息',
          for: 'agent' as const,
          placement: [] as const,
          run: async (id: string, _rec: Record<string, unknown>, args?: Record<string, unknown>) => {
            sent.push({ sessionId: id, text: String(args?.text ?? '') })
            return { ok: true, sessionId: id, queued: true, wait: false }
          },
        },
        {
          id: 'progress',
          label: '读取进度',
          for: 'agent' as const,
          placement: [] as const,
          run: async (id: string) => progressByAgent.get(id) ?? {},
        },
      ],
    } as never)

    const routes = new Map<string, (route: HttpRouteLike) => Promise<void> | void>()
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('http', {
      route: (method: string, path: string, handler: (route: HttpRouteLike) => Promise<void> | void) => {
        routes.set(`${method} ${path}`, handler)
      },
      broadcast: () => {},
    })
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('tools', {
      register: () => {},
      annotate: () => {},
    })
    ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('hub', {
      snapshot: () => ({ plugins: [] }),
      adopt: async () => {},
      drop: async () => {},
    })

    const pluginDir = join(tempRoot, '.plugin')
    const store = new PluginStoreService(
      ctx,
      pluginDir,
      join(tempRoot, 'store.json'),
      resolve(import.meta.dirname, '../../../../.plugin-dev'),
    ).open()
    await store.pack('happy-farm')
    const hostFile = join(pluginDir, 'happy-farm', 'host.js')
    const mod = (await import(`${pathToFileURL(hostFile).href}?t=${Date.now()}`)) as Plugin
    await ctx.plugin(wrapStorePlugin(mod, 'happy-farm'))

    // 1. 初始化并配置 maxConcurrent = 2
    const initRes = await callRoute(routes, 'GET /api/happy-farm/state', { query: 'bootstrap=1', workspaceId: 'ws-v2' })
    assert.equal(initRes.status, 200)
    const bugTagId = (initRes.body.config as { tags: { bugTagId: string } }).tags.bugTagId
    const perfTagId = (initRes.body.config as { tags: { perfTagId: string } }).tags.perfTagId

    await callRoute(routes, 'PUT /api/happy-farm/config', {
      workspaceId: 'ws-v2',
      body: { safety: { maxConcurrent: 2, maxRetries: 3, recordCooldownSec: 5, scoutIntervalMin: 15 } },
    })

    // 2. 种 3 条 Bug，批量并发派单（batch-fix）受 maxConcurrent=2 限制：派 2 条，跳过 1 条
    const bug1 = await callRoute(routes, 'POST /api/happy-farm/plant', {
      workspaceId: 'ws-v2',
      body: { kind: 'bug', title: '并发修复 Bug #1' },
    })
    const bug2 = await callRoute(routes, 'POST /api/happy-farm/plant', {
      workspaceId: 'ws-v2',
      body: { kind: 'bug', title: '并发修复 Bug #2' },
    })
    const bug3 = await callRoute(routes, 'POST /api/happy-farm/plant', {
      workspaceId: 'ws-v2',
      body: { kind: 'bug', title: '并发修复 Bug #3' },
    })
    const p1 = String(bug1.body.path)
    const p2 = String(bug2.body.path)
    const p3 = String(bug3.body.path)

    const batchRes = await callRoute(routes, 'POST /api/happy-farm/dispatch', {
      workspaceId: 'ws-v2',
      body: { action: 'batch-fix', targetPaths: [p1, p2, p3] },
    })
    assert.equal(batchRes.status, 200)
    assert.equal(batchRes.body.ok, true)
    assert.equal(batchRes.body.dispatchedCount, 2)
    assert.equal(batchRes.body.skippedCount, 1)
    assert.equal(sent.length, 2)
    const results = batchRes.body.results as Array<{ path: string; ok: boolean; sessionId?: string }>
    assert.equal(results.length, 3)
    const assignedA = results[0]!.sessionId!
    const assignedB = results[1]!.sessionId!
    assert.notEqual(assignedA, assignedB)
    assert.equal(results[2]!.ok, false)

    // 3. 标记 2 个小人为 busy，并注入实时 progress 遥测 -> 验证 activeLocks 与 activeTasks 持久存活
    for (const row of agentRows) {
      if (row.id === assignedA || row.id === assignedB) row.busy = true
    }
    progressByAgent.set(assignedA, {
      lastTool: { name: 'edit_file' },
      assistantText: '正在定位并发锁死问题',
      turn: 2,
      step: 5,
    })
    progressByAgent.set(assignedB, {
      toolName: 'run_command',
      stepSummary: '执行单测回归',
    })

    const busyState = await callRoute(routes, 'GET /api/happy-farm/state', { workspaceId: 'ws-v2' })
    assert.equal(busyState.status, 200)
    const busyRt = busyState.body.runtime as FarmStatePayload['runtime']
    assert.deepEqual([...busyRt.activeLocks].sort(), [p1, p2].sort())
    assert.equal(busyRt.activeTasks?.length, 2)
    const taskA = busyRt.activeTasks?.find((t) => t.path === p1)
    const taskB = busyRt.activeTasks?.find((t) => t.path === p2)
    assert.equal(taskA?.toolName, 'edit_file')
    assert.match(String(taskA?.stepSummary), /正在定位并发锁死问题/)
    assert.ok(typeof taskA?.elapsedSec === 'number' && taskA.elapsedSec >= 0)
    assert.equal(taskB?.toolName, 'run_command')
    assert.equal(taskB?.stepSummary, '执行单测回归')

    // 4. 释放第一个小人后，该锁立即自动清理，第二个仍繁忙的小人继续保持锁定
    const rowA = agentRows.find((r) => r.id === assignedA)!
    rowA.busy = false
    const halfIdleState = await callRoute(routes, 'GET /api/happy-farm/state', { workspaceId: 'ws-v2' })
    const halfRt = halfIdleState.body.runtime as FarmStatePayload['runtime']
    assert.deepEqual(halfRt.activeLocks, [p2])
    assert.equal(halfRt.activeTasks?.length, 1)

    // 5. 性能水井多次运行 -> 累积 history 历史读数与 trend（up / down），并计入星球成长等级
    const wellRes = await callRoute(routes, 'POST /api/happy-farm/plant', {
      workspaceId: 'ws-v2',
      body: {
        kind: 'perf',
        title: '趋势探测水井',
        values: { 指标名: '耗时(ms)', 命令或目标: `node -e "console.log('FARM_METRIC=120')"`, 阈值: 300 },
      },
    })
    const wellPath = String(wellRes.body.path)
    await callRoute(routes, 'POST /api/happy-farm/dispatch', {
      workspaceId: 'ws-v2',
      body: { action: 'run-perf', targetPath: wellPath },
    })

    await callRoute(routes, 'POST /api/happy-farm/update-item', {
      workspaceId: 'ws-v2',
      body: { path: wellPath, tagId: perfTagId, values: { 命令或目标: `node -e "console.log('FARM_METRIC=180')"` } },
    })
    await callRoute(routes, 'POST /api/happy-farm/dispatch', {
      workspaceId: 'ws-v2',
      body: { action: 'run-perf', targetPath: wellPath },
    })
    const upState = await callRoute(routes, 'GET /api/happy-farm/state', { workspaceId: 'ws-v2' })
    const upPerf = (upState.body.perfs as FarmItem[]).find((w) => w.path === wellPath)?.perf
    assert.deepEqual(upPerf?.history, [120, 180])
    assert.equal(upPerf?.trend, 'up')

    await callRoute(routes, 'POST /api/happy-farm/update-item', {
      workspaceId: 'ws-v2',
      body: { path: wellPath, tagId: perfTagId, values: { 命令或目标: `node -e "console.log('FARM_METRIC=110')"` } },
    })
    await callRoute(routes, 'POST /api/happy-farm/dispatch', {
      workspaceId: 'ws-v2',
      body: { action: 'run-perf', targetPath: wellPath },
    })

    // 消灭 2 条 Bug（30*2=60 XP） + 1 口达标水井（20 XP） = 80 XP -> Lv.2（Lv1->2 阈值 50，milestoneCount=1）
    await callRoute(routes, 'POST /api/happy-farm/update-item', {
      workspaceId: 'ws-v2',
      body: { path: p1, tagId: bugTagId, values: { 状态: '已消灭' } },
    })
    await callRoute(routes, 'POST /api/happy-farm/update-item', {
      workspaceId: 'ws-v2',
      body: { path: p2, tagId: bugTagId, values: { 状态: '已消灭' } },
    })

    const finalState = await callRoute(routes, 'GET /api/happy-farm/state', { workspaceId: 'ws-v2' })
    const finalPerf = (finalState.body.perfs as FarmItem[]).find((w) => w.path === wellPath)?.perf
    assert.deepEqual(finalPerf?.history, [120, 180, 110])
    assert.equal(finalPerf?.trend, 'down')

    const planet = (finalState.body.runtime as FarmStatePayload['runtime']).planet
    assert.ok(planet, 'expected runtime.planet growth stats')
    assert.equal(planet.resolvedTotal, 3)
    assert.equal(planet.xp, 80)
    assert.equal(planet.level, 2)
    assert.equal(planet.milestoneCount, 1)
    assert.equal(planet.nextLevelXp, 130)

    // 纯函数边界验证：最多保留 8 条历史读数与 flat/up/down 趋势
    let hist: number[] = []
    for (let i = 1; i <= 10; i++) hist = appendPerfHistory(hist, i * 10)
    assert.equal(hist.length, 8)
    assert.deepEqual(hist, [30, 40, 50, 60, 70, 80, 90, 100])
    assert.equal(computePerfTrend([50, 50]), 'flat')
    assert.equal(computePerfTrend([50, 65]), 'up')
    assert.equal(computePerfTrend([65, 40]), 'down')
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('lego-scene supports static/dynamic dual-batch split, xrayMode, and rocketLaunchProgress', () => {
  resetPlanetSceneCaches()
  const cfg = createDefaultFarmConfig()
  cfg.farmers.fixer.agentId = 'agent-fixer'
  cfg.farmers.scout.agentId = 'agent-scout'

  const bugItem: FarmItem = {
    stampId: 's-bug',
    collection: '/pages',
    recordId: 'p-bug',
    path: '/pages/p-bug',
    table: '页面',
    title: '认证令牌过期异常',
    kind: 'bug',
    tagId: 'bug',
    values: {},
    status: '除虫中',
    stage: 'active',
    progress: 0.55,
    severity: 'P0',
    retries: 0,
    fused: false,
    busy: true,
  }
  const wellItem: FarmItem = {
    stampId: 's-well',
    collection: '/pages',
    recordId: 'p-well',
    path: '/pages/p-well',
    table: '页面',
    title: '首屏渲染水井',
    kind: 'perf',
    tagId: 'xing-neng-ce-shi',
    values: {},
    status: '达标',
    stage: 'done',
    progress: 1,
    retries: 0,
    fused: false,
    busy: false,
    perf: {
      metric: '耗时(ms)',
      command: 'npm run bench',
      baseline: 180,
      latest: 140,
      threshold: 250,
      passed: true,
      lastRunAt: Date.now(),
      history: [190, 165, 140],
      trend: 'down',
    },
  }
  const mockState: FarmStatePayload = {
    config: cfg,
    tagsReady: true,
    availableTags: [],
    bugs: [bugItem],
    issues: [],
    perfs: [wellItem],
    agents: [
      { id: 'agent-fixer', title: '乐高小人·除虫', busy: true },
      { id: 'agent-scout', title: '乐高小人·巡检', busy: false },
    ],
    plugins: [],
    collections: [{ path: '/pages', label: '页面' }],
    logs: [],
    runtime: {
      activeLocks: ['/pages/p-bug'],
      activeTasks: [
        {
          path: '/pages/p-bug',
          role: 'fixer',
          agentId: 'agent-fixer',
          startedAt: Date.now() - 42_000,
          toolName: 'edit_file',
          stepSummary: '更新 JWT 刷新逻辑',
          elapsedSec: 42,
        },
      ],
      mode: 'auto',
      nextScoutAt: Date.now() + 60_000,
      fusedCount: 0,
      planet: { level: 3, xp: 150, nextLevelXp: 240, resolvedTotal: 5, milestoneCount: 2 },
    },
  }

  // 1. 静态地形层（仅结构变化时构建一次，不携带动态点光源）
  const staticBatch = new LegoBatch()
  const staticRes = buildLegoPlanetStatic(staticBatch, {
    state: mockState,
    fieldItems: [bugItem],
    xrayMode: false,
  })
  assert.ok(staticBatch.bricks.length > 100, `expected >100 static bricks, got ${staticBatch.bricks.length}`)
  assert.ok(staticBatch.studs.length > 500, `expected >500 static studs, got ${staticBatch.studs.length}`)
  assert.equal(staticBatch.lights.length, 0, 'static batch should keep lights empty so dynamic batch manages 24-light budget')
  assert.ok(staticRes.islandBounds.maxX > staticRes.islandBounds.minX)

  // 2. 动态层（地面待命火箭 + 实时遥测气泡 + 24 路光源预算 + 小人计数）
  const dynIdle = new LegoBatch()
  const builtIdle = buildLegoPlanetDynamic(dynIdle, {
    state: mockState,
    fieldItems: [bugItem],
    hoveredId: 'rocket',
    selectedPath: '/pages/p-bug',
    busyKey: '',
    equippedTool: 'inspect',
    time: 2.0,
    xrayMode: false,
    rocketLaunchProgress: 0,
    selectedPaths: ['/pages/p-bug'],
    dropTargetId: 'plot:/pages/p-bug',
  })
  assert.ok(dynIdle.bricks.length > 50)
  assert.ok(dynIdle.lights.length > 0 && dynIdle.lights.length <= MAX_POINT_LIGHTS)
  const rocketIdle = dynIdle.hitBoxes.find((b) => b.id === 'rocket' && b.kind === 'rocket')
  assert.ok(rocketIdle, 'expected rocket hitbox in dynamic batch')
  const bugLabel = builtIdle.labels.find((l) => l.id === 'plot:/pages/p-bug')
  assert.ok(bugLabel?.telemetry?.includes('edit_file') || bugLabel?.telemetry?.includes('更新 JWT'))
  assert.equal(bugLabel?.elapsedSec, 42)
  const plazaDistrict = builtIdle.districts.find((d) => d.id === 'plaza')
  assert.equal(plazaDistrict?.count, 2, 'plaza count should reflect bound duty farmers')

  // 3. 火箭发射动画（rocketLaunchProgress = 0.65 时火箭显著抬升）
  const dynLaunch = new LegoBatch()
  buildLegoPlanetDynamic(dynLaunch, {
    state: mockState,
    fieldItems: [bugItem],
    hoveredId: '',
    selectedPath: '',
    busyKey: '',
    equippedTool: 'inspect',
    time: 2.5,
    xrayMode: false,
    rocketLaunchProgress: 0.65,
  })
  const rocketLaunching = dynLaunch.hitBoxes.find((b) => b.id === 'rocket' && b.kind === 'rocket')
  assert.ok(rocketLaunching, 'expected rocket hitbox during launch')
  assert.ok(
    rocketLaunching.anchor[1] > rocketIdle.anchor[1] + 5,
    `expected launching rocket Y (${rocketLaunching.anchor[1]}) > idle Y (${rocketIdle.anchor[1]}) + 5`,
  )

  // 4. 工程透视模式（xrayMode = true）：静态地形压暗为深蓝工程底色，动态层叠加垂直高亮遥测光柱
  const xrayStatic = new LegoBatch()
  buildLegoPlanetStatic(xrayStatic, { state: mockState, fieldItems: [bugItem], xrayMode: true })
  const avgLuma = (bricks: LegoBatch['bricks']) =>
    bricks.reduce((acc, b) => acc + (b.r * 0.299 + b.g * 0.587 + b.b * 0.114), 0) /
    Math.max(1, bricks.length)
  assert.ok(
    avgLuma(xrayStatic.bricks) < avgLuma(staticBatch.bricks),
    `expected xrayMode to dim static terrain (${avgLuma(xrayStatic.bricks).toFixed(3)} < ${avgLuma(staticBatch.bricks).toFixed(3)})`,
  )

  const xrayDyn = new LegoBatch()
  buildLegoPlanetDynamic(xrayDyn, {
    state: mockState,
    fieldItems: [bugItem],
    hoveredId: '',
    selectedPath: '',
    busyKey: '',
    equippedTool: 'inspect',
    time: 3.0,
    xrayMode: true,
    rocketLaunchProgress: 0,
  })
  assert.ok(xrayDyn.bricks.length > 0 && xrayDyn.lights.length <= MAX_POINT_LIGHTS)
  assert.ok(
    xrayDyn.studs.some((s) => s.height >= 8 && (s.emissive ?? 0) > 0.5 && (s.alpha ?? 1) < 0.99),
    'expected xrayMode dynamic batch to emit translucent vertical cylinder telemetry beacons',
  )
})

test('LegoAudio degrades safely as a no-op in node environment', () => {
  assert.equal(typeof globalThis.window, 'undefined')
  const audio = new LegoAudio('test.happy-farm.audio-muted')
  assert.equal(audio.isMuted(), false)
  audio.setMuted(true)
  assert.equal(audio.isMuted(), true)
  assert.equal(audio.toggleMute(), false)
  assert.equal(audio.isMuted(), false)

  // 所有音效方法与静态代理在无 AudioContext 的 Node 环境下均可安全无异常调用
  assert.doesNotThrow(() => {
    audio.unlock()
    audio.playBrickClick()
    audio.playHover()
    audio.playDispatch()
    audio.playSuccess()
    audio.playWater()
    audio.playAlarm()
    audio.playRocketLaunch()
    audio.dispose()

    legoAudio.playBrickClick()
    LegoAudio.playHover()
    LegoAudio.playDispatch()
    LegoAudio.playSuccess()
    LegoAudio.playWater()
    LegoAudio.playAlarm()
    LegoAudio.playRocketLaunch()
  })
})

test('lego-scene emits translucent jelly bricks/studs and eliminates road-vs-baseplate Z-fighting', () => {
  resetPlanetSceneCaches()

  const bugItem: FarmItem = {
    stampId: 'stamp-jelly-bug',
    kind: 'bug',
    tagId: 'bug',
    values: {},
    collection: '/notes',
    recordId: 'jelly-bug-1',
    path: '/notes/jelly-bug-1',
    title: '果冻甲虫 Z-fighting 回归校验',
    table: 'Bug',
    status: '待修复',
    stage: 'todo',
    severity: 'P0',
    retries: 0,
    fused: false,
    busy: false,
    progress: 0.25,
  }
  const issueItem: FarmItem = {
    stampId: 'stamp-jelly-issue',
    kind: 'issue',
    tagId: 'issue',
    values: {},
    collection: '/notes',
    recordId: 'jelly-issue-1',
    path: '/notes/jelly-issue-1',
    title: '果冻屋顶研发舱',
    table: 'Issue',
    status: '待开发',
    stage: 'todo',
    retries: 0,
    fused: false,
    busy: false,
    progress: 0.4,
  }

  const baseConfig = createDefaultFarmConfig()
  const mockState: FarmStatePayload = {
    config: {
      ...baseConfig,
      mode: 'manual',
      project: { name: 'BIU Jelly Planet', cwd: '/repo', defaultCollection: '/notes' },
      tags: {
        bugTagId: 'bug',
        issueTagId: 'issue',
        perfTagId: 'perf',
        bugStates: { todo: '待修复', fixing: '修复中', verifying: '待验收', done: '已关闭' },
        issueStates: { seed: '待开发', growing: '开发中', verifying: '待验收', ripe: '已完成' },
      },
      farmers: {
        scout: { ...baseConfig.farmers.scout, enabled: true, agentId: 'a1' },
        fixer: { ...baseConfig.farmers.fixer, enabled: true, agentId: 'a2' },
        verifier: { ...baseConfig.farmers.verifier, enabled: false, agentId: '' },
        harvester: { ...baseConfig.farmers.harvester, enabled: false, agentId: '' },
      },
      safety: { maxConcurrent: 2, maxRetries: 3, recordCooldownSec: 5, scoutIntervalMin: 15 },
      toolPlugins: [],
    },
    tagsReady: true,
    bugs: [bugItem],
    issues: [issueItem],
    perfs: [],
    agents: [
      { id: 'a1', title: '巡检小人', busy: false },
      { id: 'a2', title: '除虫小人', busy: false },
    ],
    plugins: [],
    collections: [{ path: '/notes', label: '笔记' }],
    availableTags: [],
    logs: [],
    runtime: {
      mode: 'manual',
      nextScoutAt: null,
      fusedCount: 0,
      activeLocks: [],
      activeTasks: [],
      planet: { level: 2, xp: 10, nextLevelXp: 100, resolvedTotal: 3, milestoneCount: 0 },
    },
  }

  const staticBatch = new LegoBatch()
  buildLegoPlanetStatic(staticBatch, { state: mockState, fieldItems: [bugItem, issueItem], xrayMode: false })

  // 1. 静态层防 Z-fighting 与半透明星晶底板断言：底板 y=0 凸点顶面最高 <= 0.12，路面顶面 >= 0.25，且主底板与凸点采用半透明果冻材质 (alpha < 0.985)
  const baseplateStuds = staticBatch.studs.filter((s) => s.height <= 0.3 && Math.abs(s.y - s.height * 0.5) < 0.01)
  assert.ok(baseplateStuds.length > 0, 'expected baseplate studs at y=0')
  const maxBaseStudTop = Math.max(...baseplateStuds.map((s) => s.y + s.height * 0.5))
  assert.ok(maxBaseStudTop <= 0.12, `expected baseplate stud top <= 0.12, got ${maxBaseStudTop}`)
  const jellyBaseStuds = baseplateStuds.filter((s) => (s.alpha ?? 1) < 0.985)
  assert.ok(jellyBaseStuds.length === baseplateStuds.length, 'expected all baseplate studs to use translucent jelly alpha')
  const jellyBasePlates = staticBatch.bricks.filter(
    (b) => Math.abs(b.y + b.h * 0.5) < 0.02 && b.h >= 0.4 && b.h <= 0.5 && (b.alpha ?? 1) < 0.985,
  )
  assert.ok(jellyBasePlates.length >= 4, `expected translucent jelly baseplate bricks >= 4, got ${jellyBasePlates.length}`)

  const groundRoads = staticBatch.bricks.filter((b) => Math.abs(b.y - b.h * 0.5) < 0.01 && b.w > 15 && b.d >= 3.5 && b.d <= 5.0)
  assert.ok(groundRoads.length >= 1, 'expected east-west main road brick at y=0')
  for (const road of groundRoads) {
    const roadTop = road.y + road.h * 0.5
    assert.ok(
      roadTop >= maxBaseStudTop + 0.12,
      `expected road top (${roadTop}) strictly above baseplate stud top (${maxBaseStudTop}) to avoid Z-fighting`,
    )
  }

  // 2. 动态层果冻透明材质断言：果冻屋顶/甲虫背甲/选中光框均输出半透明砖块 (alpha < 0.985) 与半透明凸点
  const dynBatch = new LegoBatch()
  buildLegoPlanetDynamic(dynBatch, {
    state: mockState,
    fieldItems: [bugItem, issueItem],
    hoveredId: '',
    selectedPath: bugItem.path,
    busyKey: '',
    equippedTool: 'inspect',
    time: 1.0,
    xrayMode: false,
    rocketLaunchProgress: 0,
  })
  const jellyBricks = dynBatch.bricks.filter((b) => (b.alpha ?? 1) < 0.985)
  const jellyStuds = dynBatch.studs.filter((s) => (s.alpha ?? 1) < 0.985)
  assert.ok(jellyBricks.length >= 8, `expected translucent jelly bricks >= 8, got ${jellyBricks.length}`)
  assert.ok(jellyStuds.length >= 4, `expected translucent jelly studs >= 4, got ${jellyStuds.length}`)
})
