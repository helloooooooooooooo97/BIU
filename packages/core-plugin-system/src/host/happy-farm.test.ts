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
import { LegoBatch } from '../../../../.plugin-dev/happy-farm/web/lego-engine.ts'
import { buildLegoFarmScene } from '../../../../.plugin-dev/happy-farm/web/lego-scene.ts'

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
    assert.equal(packedManifest.name, '乐高农场')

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
    title: '上线 3D 乐高农场',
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
