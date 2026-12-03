// @vitest-environment node
import { afterAll, beforeAll, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, type Plugin } from 'cordis'
import { DatabaseService } from '../../../core-file-system/src/host/index.ts'
import { tagsCollection } from '../../../core-file-system/src/host/tags-collection.ts'
import { wrapStorePlugin } from '../../../host-hub/src/host/store-context.ts'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { PluginStoreService } from './store.ts'
import type { HttpRouteLike } from '../../../../.plugin-dev/code-civ/host/db-types.ts'
import {
  CIV_TAG_IDS,
  createDefaultCivConfig,
  hexDistance,
  hexKey,
  type CivWorldSnapshot,
  type HexCoord,
  type RdEdge,
  type RdNode,
} from '../../../../.plugin-dev/code-civ/shared/types.ts'
import { buildCivHexLayout, findHexPath } from '../../../../.plugin-dev/code-civ/host/hex-layout.ts'
import {
  HEX_RADIUS,
  HexBatch,
  axialToWorld,
  worldToAxial,
} from '../../../../.plugin-dev/code-civ/web/hex-engine.ts'
import {
  buildCivDynamicScene,
  buildCivStaticScene,
} from '../../../../.plugin-dev/code-civ/web/civ-scene.ts'

type RegisteredTool = {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute: (args: Record<string, unknown>) => Promise<unknown>
}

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
          parentId: { type: 'string' as const, label: '父页面', writable: true },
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
      remove: (query?: { ids?: string[] }) => {
        for (const id of query?.ids ?? []) {
          rows.delete(id)
        }
      },
    },
  }
}

function createSettingsCollection() {
  const rows = new Map<string, Record<string, unknown>>()
  return {
    rows,
    spec: {
      id: 'settings',
      path: '/settings',
      label: '设置',
      schema: {
        builtins: [] as const,
        fields: {
          ...REQUIRED_RECORD_FIELDS,
          key: { type: 'string' as const, writable: true },
          title: { type: 'string' as const, writable: true },
          value: { type: 'string' as const, writable: true },
        },
      },
      records: { create: true, update: true, delete: false },
      list: () => [...rows.values()] as { id: string }[],
      get: (id: string) => rows.get(id) as { id: string } | undefined,
      create: (items: Array<Record<string, unknown>>) =>
        items.map((item) => {
          const id = String(item.id ?? item.key ?? `s-${rows.size + 1}`)
          const rec = { ...item, id }
          rows.set(id, rec)
          return rec as { id: string }
        }),
      update: (id: string, patch: Record<string, unknown>) => {
        const prev = rows.get(id)
        if (!prev) throw new Error(`missing setting ${id}`)
        const next = { ...prev, ...patch, id }
        rows.set(id, next)
        return next as { id: string }
      },
    },
  }
}

function createAgentsCollection(options?: {
  initial?: Array<{ id: string; title: string; busy: boolean }>
  allowCreate?: boolean
}) {
  let seq = 0
  const rows: Array<{ id: string; title: string; busy: boolean; systemPrompt?: string }> = [
    ...(options?.initial ?? []),
  ]
  const sent: Array<{ sessionId: string; text: string; wait: unknown }> = []
  const allowCreate = options?.allowCreate ?? true

  return {
    rows,
    sent,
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
      records: { create: allowCreate, update: false },
      list: () => rows,
      get: (id: string) => rows.find((r) => r.id === id),
      ...(allowCreate
        ? {
            create: (items: Array<Record<string, unknown>>) =>
              items.map((item) => {
                const id = `civ-agent-${++seq}`
                const rec = {
                  id,
                  title: String(item.title ?? id),
                  busy: false,
                  systemPrompt: typeof item.systemPrompt === 'string' ? item.systemPrompt : undefined,
                }
                rows.push(rec)
                return rec
              }),
          }
        : {}),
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
          label: '读取进度',
          for: 'agent' as const,
          placement: [] as const,
          run: async () => ({}),
        },
      ],
    },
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

let sharedPackRoot = ''
let sharedPluginDir = ''
let sharedPackedId = ''
let sharedHostMod: Plugin | null = null

beforeAll(async () => {
  sharedPackRoot = await mkdtemp(join(tmpdir(), 'biu-code-civ-pack-'))
  sharedPluginDir = join(sharedPackRoot, '.plugin')
  const packCtx = new Context()
  const store = new PluginStoreService(
    packCtx,
    sharedPluginDir,
    join(sharedPackRoot, 'store.json'),
    resolve(import.meta.dirname, '../../../../.plugin-dev'),
  ).open()
  const packed = await store.pack('code-civ')
  sharedPackedId = packed.id
  const hostFile = join(sharedPluginDir, 'code-civ', 'host.js')
  sharedHostMod = (await import(`${pathToFileURL(hostFile).href}?t=${Date.now()}`)) as Plugin
}, 30_000)

afterAll(async () => {
  if (sharedPackRoot) {
    await rm(sharedPackRoot, { recursive: true, force: true })
  }
})

async function mountPackedCodeCiv(options?: {
  initialAgents?: Array<{ id: string; title: string; busy: boolean }>
  allowAgentCreate?: boolean
}) {
  assert.ok(sharedHostMod, 'packed code-civ host module should be loaded')
  const tempRoot = await mkdtemp(join(tmpdir(), 'biu-code-civ-e2e-'))
  const ctx = new Context()
  const db = new DatabaseService(ctx)
  const pages = createPagesCollection()
  const settings = createSettingsCollection()
  const agents = createAgentsCollection({
    initial: options?.initialAgents,
    allowCreate: options?.allowAgentCreate ?? true,
  })

  db.register(pages.spec as never)
  db.register(settings.spec as never)
  db.register(tagsCollection(db.tags, () => [{ id: 'pages', path: '/pages', label: '页面' }]))
  db.register(agents.spec as never)

  const scopes: Array<{ collection: string; id: string; scope: string }> = []
  const origRemember = db.rememberScope.bind(db)
  db.rememberScope = (collection, recordId, scope) => {
    scopes.push({ collection, id: recordId, scope })
    origRemember(collection, recordId, scope)
  }

  const routes = new Map<string, (route: HttpRouteLike) => Promise<void> | void>()
  const registeredTools = new Map<string, RegisteredTool>()
  ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('http', {
    route: (method: string, path: string, handler: (route: HttpRouteLike) => Promise<void> | void) => {
      routes.set(`${method} ${path}`, handler)
    },
    broadcast: () => {},
  })
  ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('tools', {
    register: (tool: RegisteredTool) => {
      registeredTools.set(tool.name, tool)
    },
    annotate: () => {},
  })
  ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('hub', {
    snapshot: () => ({ plugins: [] }),
    adopt: async () => {},
    drop: async () => {},
  })

  await ctx.plugin(wrapStorePlugin(sharedHostMod, 'code-civ'))

  return {
    tempRoot,
    pluginDir: sharedPluginDir,
    packed: { id: sharedPackedId },
    ctx,
    db,
    pages,
    settings,
    agents,
    scopes,
    routes,
    registeredTools,
    cleanup: async () => {
      await rm(tempRoot, { recursive: true, force: true })
    },
  }
}

test('1. Pack & Sandbox Mount + 5 Native Super-Tags Bootstrap', async () => {
  const env = await mountPackedCodeCiv()
  try {
    assert.equal(env.packed.id, 'code-civ')
    const manifest = JSON.parse(
      await readFile(join(env.pluginDir, 'code-civ', 'manifest.json'), 'utf8'),
    ) as { id: string; name: string; contributes?: { tab?: boolean } }
    assert.equal(manifest.id, 'code-civ')
    assert.equal(manifest.name, '文明：代码')
    assert.equal(manifest.contributes?.tab, true)
    const webBundle = await stat(join(env.pluginDir, 'code-civ', 'web.js'))
    assert.ok(webBundle.size > 0, 'expected packed web.js bundle')

    assert.ok(env.registeredTools.has('civ_run_gate'), 'expected civ_run_gate tool registered')

    // Emit database/change safely inside StoreCapability sandbox (must not throw)
    ;(env.ctx.emit as (name: string, ...args: unknown[]) => void)('database/change', '/pages')
    await new Promise((r) => setTimeout(r, 40))

    // GET /api/code-civ/state?bootstrap=1 creates all 5 super-tags with ref/multi-ref/person specs
    const res = await callRoute(env.routes, 'GET /api/code-civ/state', {
      query: 'bootstrap=1',
      workspaceId: 'ws-boot',
    })
    assert.equal(res.status, 200)
    const snapshot = res.body as unknown as CivWorldSnapshot
    assert.equal(snapshot.config.tags.domainTagId, CIV_TAG_IDS.domain)
    assert.equal(snapshot.config.tags.milestoneTagId, CIV_TAG_IDS.milestone)
    assert.equal(snapshot.config.tags.workTagId, CIV_TAG_IDS.work_item)
    assert.equal(snapshot.config.tags.incidentTagId, CIV_TAG_IDS.incident)
    assert.equal(snapshot.config.tags.gateTagId, CIV_TAG_IDS.quality_gate)

    // Verify workspace scope remembered for all 5 tags
    const scopedIds = new Set(
      env.scopes.filter((s) => s.collection === '/tags' && s.scope === 'workspace').map((s) => s.id),
    )
    for (const tagId of Object.values(CIV_TAG_IDS)) {
      assert.ok(scopedIds.has(tagId), `expected workspace scope for tag ${tagId}`)
    }

    // Inspect /tags records and assert the 5 new super-tag titles (产品/设计/开发/测试/项目) + native field specs
    const tagList = await env.db.list('/tags', undefined, { limit: 50, offset: 0 })
    const byId = new Map((tagList.items ?? []).map((t) => [String(t.id), t]))
    assert.equal(byId.size, 5)

    assert.equal(byId.get(CIV_TAG_IDS.domain)?.title, '产品')
    assert.equal(byId.get(CIV_TAG_IDS.incident)?.title, '设计')
    assert.equal(byId.get(CIV_TAG_IDS.work_item)?.title, '开发')
    assert.equal(byId.get(CIV_TAG_IDS.quality_gate)?.title, '测试')
    assert.equal(byId.get(CIV_TAG_IDS.milestone)?.title, '项目')

    const fieldsOf = (id: string) => {
      const raw = (byId.get(id) as Record<string, unknown> | undefined)?.fields
      if (Array.isArray(raw)) return raw as Array<{ key: string; type: string }>
      if (typeof raw === 'string') return JSON.parse(raw) as Array<{ key: string; type: string }>
      return []
    }

    // All 5 super-tags share common fields: 状态 / 优先级 / 负责小人 / 关联会话 / 地块颜色 / 前置依赖 / 建筑样式
    for (const tagId of Object.values(CIV_TAG_IDS)) {
      const fields = fieldsOf(tagId)
      assert.ok(fields.some((f) => f.key === '状态' && f.type === 'select'), `${tagId} missing 状态`)
      assert.ok(fields.some((f) => f.key === '优先级' && f.type === 'select'), `${tagId} missing 优先级`)
      assert.ok(fields.some((f) => f.key === '负责小人' && f.type === 'person'), `${tagId} missing 负责小人`)
      assert.ok(fields.some((f) => f.key === '关联会话' && f.type === 'string'), `${tagId} missing 关联会话`)
      assert.ok(fields.some((f) => f.key === '地块颜色' && f.type === 'select'), `${tagId} missing 地块颜色`)
      assert.ok(fields.some((f) => f.key === '前置依赖' && f.type === 'multi-ref'), `${tagId} missing 前置依赖`)
      assert.ok(fields.some((f) => f.key === '建筑样式' && f.type === 'select'), `${tagId} missing 建筑样式`)
    }

    const productFields = fieldsOf(CIV_TAG_IDS.domain)
    assert.ok(productFields.some((f) => f.key === '交付类型' && f.type === 'select'))
    assert.ok(productFields.some((f) => f.key === '所属项目' && f.type === 'ref'))

    const designFields = fieldsOf(CIV_TAG_IDS.incident)
    assert.ok(designFields.some((f) => f.key === '设计类型' && f.type === 'select'))
    assert.ok(designFields.some((f) => f.key === '评审状态' && f.type === 'select'))
    assert.ok(designFields.some((f) => f.key === '关联产品' && f.type === 'ref'))

    const devFields = fieldsOf(CIV_TAG_IDS.work_item)
    assert.ok(devFields.some((f) => f.key === '任务类型' && f.type === 'select'))
    assert.ok(devFields.some((f) => f.key === '代码目录' && f.type === 'string'))
    assert.ok(devFields.some((f) => f.key === 'PR链接' && f.type === 'url'))
    assert.ok(devFields.some((f) => f.key === '关联上游' && f.type === 'multi-ref'))

    const qaFields = fieldsOf(CIV_TAG_IDS.quality_gate)
    assert.ok(qaFields.some((f) => f.key === '校验命令' && f.type === 'string'))
    assert.ok(qaFields.some((f) => f.key === '指标阈值' && f.type === 'number'))
    assert.ok(qaFields.some((f) => f.key === '最新结果' && f.type === 'select'))
    assert.ok(qaFields.some((f) => f.key === '验证对象' && f.type === 'multi-ref'))

    const projectFields = fieldsOf(CIV_TAG_IDS.milestone)
    assert.ok(projectFields.some((f) => f.key === '记录类型' && f.type === 'select'))
    assert.ok(projectFields.some((f) => f.key === '目标日期' && f.type === 'datetime'))
    assert.ok(projectFields.some((f) => f.key === '完成进度' && f.type === 'number'))
    assert.ok(projectFields.some((f) => f.key === '统筹范围' && f.type === 'multi-ref'))

    // Simulate legacy tag missing new fields -> GET state?bootstrap=1 must auto-upgrade it!
    await env.db.update(`/tags/${CIV_TAG_IDS.work_item}`, {
      fields: devFields.filter((f) => f.key !== '建筑样式' && f.key !== '地块颜色'),
    })
    await callRoute(env.routes, 'GET /api/code-civ/state', {
      query: 'bootstrap=1',
      workspaceId: 'ws-boot',
    })
    const upgradedList = await env.db.list('/tags', undefined, { limit: 50, offset: 0 })
    const upgradedWorkRow = (upgradedList.items ?? []).find((t) => String(t.id) === CIV_TAG_IDS.work_item)
    const upgradedWorkFields = Array.isArray(upgradedWorkRow?.fields)
      ? (upgradedWorkRow.fields as Array<{ key: string; type: string }>)
      : (JSON.parse(String(upgradedWorkRow?.fields ?? '[]')) as Array<{ key: string; type: string }>)
    assert.ok(upgradedWorkFields.some((f) => f.key === '建筑样式' && f.type === 'select'))
    assert.ok(upgradedWorkFields.some((f) => f.key === '地块颜色' && f.type === 'select'))

    // Verify /settings persistence record created cleanly for ws-boot without duplicates on update
    assert.ok(env.settings.rows.has('code-civ.state.ws-boot'))
    const savedRow = env.settings.rows.get('code-civ.state.ws-boot')
    assert.equal(savedRow?.key, 'code-civ:state:ws-boot')
    assert.equal(env.settings.rows.size, 1)

    const cfgRes = await callRoute(env.routes, 'PUT /api/code-civ/config', {
      workspaceId: 'ws-boot',
      body: { mode: 'auto', project: { name: '测试文明', cwd: env.tempRoot, defaultCollection: '/pages' } },
    })
    assert.equal(cfgRes.status, 200)
    assert.equal(env.settings.rows.size, 1, 'updating config should update existing /settings row without duplicates')
    const updatedVal = JSON.parse(String(env.settings.rows.get('code-civ.state.ws-boot')?.value ?? '{}')) as {
      config?: { mode?: string; project?: { name?: string } }
    }
    assert.equal(updatedVal.config?.mode, 'auto')
    assert.equal(updatedVal.config?.project?.name, '测试文明')
  } finally {
    await env.cleanup()
  }
})

test('2. R&D Knowledge Graph Compilation, ref/multi-ref Edges & Blocking Propagation', async () => {
  const env = await mountPackedCodeCiv()
  try {
    const wsId = 'ws-graph'
    await callRoute(env.routes, 'GET /api/code-civ/state', { query: 'bootstrap=1', workspaceId: wsId })

    // Create 1 #产品 (domain)
    const domRes = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'domain',
        title: '核心引擎',
        values: { 状态: '进行中', 交付类型: 'PRD', 目标用户: '研发团队' },
      },
    })
    assert.equal(domRes.status, 200)
    const domRecordId = String(domRes.body.recordId)
    const domNodeId = String(domRes.body.nodeId)

    // Create 1 #测试 (quality_gate)
    const gateRes = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'quality_gate',
        title: '核心单测门禁',
        values: {
          状态: '已完成',
          校验命令: `node -e "console.log('CIV_METRIC=50')"`,
          指标阈值: 200,
          最新结果: '通过',
        },
      },
    })
    assert.equal(gateRes.status, 200)
    const gateRecordId = String(gateRes.body.recordId)
    const gateNodeId = String(gateRes.body.nodeId)

    // Create 1 P0 #设计/缺陷 (incident) triggered by gate via 前置依赖
    const incRes = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'incident',
        title: '死锁阻塞主线',
        values: {
          状态: '待开始',
          优先级: 'P0',
          关联产品: domRecordId,
          前置依赖: [gateRecordId],
        },
      },
    })
    assert.equal(incRes.status, 200)
    const incRecordId = String(incRes.body.recordId)
    const incNodeId = String(incRes.body.nodeId)

    // Create 2 #开发 (work1 = done, work2 = active & blocked by inc via 前置依赖)
    const work1Res = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'work_item',
        title: '完成基础架构',
        values: {
          状态: '已完成',
          优先级: 'P1',
          关联上游: [domRecordId],
        },
      },
    })
    assert.equal(work1Res.status, 200)
    const work1RecordId = String(work1Res.body.recordId)

    const work2Res = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'work_item',
        title: '实现增量调度器',
        values: {
          状态: '进行中',
          优先级: 'P0',
          关联上游: [domRecordId],
          前置依赖: [incRecordId],
        },
      },
    })
    assert.equal(work2Res.status, 200)
    const work2RecordId = String(work2Res.body.recordId)
    const work2NodeId = String(work2Res.body.nodeId)

    // Link gate -> verifies work1 & work2 via 验证对象
    await callRoute(env.routes, 'POST /api/code-civ/nodes/update', {
      workspaceId: wsId,
      body: { nodeId: gateNodeId, values: { 验证对象: [work1RecordId, work2RecordId] } },
    })

    // Create 1 #项目 (milestone) scoping work1 & work2 via 统筹范围
    const msRes = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'milestone',
        title: 'v1.0 内核里程碑',
        values: { 状态: '进行中', 记录类型: '版本里程碑', 统筹范围: [work1RecordId, work2RecordId] },
      },
    })
    assert.equal(msRes.status, 200)
    const msNodeId = String(msRes.body.nodeId)

    const stateRes = await callRoute(env.routes, 'GET /api/code-civ/state', { workspaceId: wsId })
    assert.equal(stateRes.status, 200)
    const snap = stateRes.body as unknown as CivWorldSnapshot

    // Assert all 5 RdEdgeKind edges exist
    const edgeKinds = new Set(snap.graph.edges.map((e) => e.kind))
    for (const kind of ['belongs_to', 'contributes_to', 'blocks', 'verified_by', 'triggered_by'] as const) {
      assert.ok(edgeKinds.has(kind), `expected edge kind ${kind} in graph.edges`)
    }
    assert.ok(
      snap.graph.edges.some((e) => e.kind === 'belongs_to' && e.fromId === work2NodeId && e.toId === domNodeId),
    )
    assert.ok(
      snap.graph.edges.some((e) => e.kind === 'contributes_to' && e.fromId === work2NodeId && e.toId === msNodeId),
    )
    assert.ok(
      snap.graph.edges.some((e) => e.kind === 'blocks' && e.fromId === incNodeId && e.toId === work2NodeId),
    )
    assert.ok(
      snap.graph.edges.some((e) => e.kind === 'verified_by' && e.fromId === work2NodeId && e.toId === gateNodeId),
    )
    assert.ok(
      snap.graph.edges.some((e) => e.kind === 'triggered_by' && e.fromId === incNodeId && e.toId === gateNodeId),
    )

    // Assert work2 is marked blocked and blocker lists work2 in blockingIds
    const work2Node = snap.graph.nodes.find((n) => n.id === work2NodeId)
    const incNode = snap.graph.nodes.find((n) => n.id === incNodeId)
    assert.equal(work2Node?.stage, 'blocked')
    assert.deepEqual(work2Node?.blockedByIds, [incNodeId])
    assert.deepEqual(incNode?.blockingIds, [work2NodeId])

    // Assert milestone progress aggregates to 0.5 (1 done / 2 contributing work items)
    const msNode = snap.graph.nodes.find((n) => n.id === msNodeId)
    assert.equal(msNode?.progress, 0.5)
    assert.equal(snap.metrics.activeWonder?.progress, 0.5)
    assert.equal(snap.metrics.activeWonder?.doneCount, 1)
    assert.equal(snap.metrics.activeWonder?.totalCount, 2)

    // Assert unblock is ranked #1 in turnQueue
    assert.ok(snap.turnQueue.length > 0)
    assert.equal(snap.turnQueue[0]?.category, 'unblock')
    assert.equal(snap.turnQueue[0]?.nodeId, incNodeId)

    // Create a node at a user-picked hex coordinate with custom building style & tile color
    const pickedCoord: HexCoord = { q: -2, r: 1 }
    const pinnedRes = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'work_item',
        title: '自选地块需求',
        coord: pickedCoord,
        values: { 状态: '待规划', 优先级: 'P1', 所属模块: domRecordId, 建筑样式: '穹顶', 地块颜色: '石青' },
      },
    })
    assert.equal(pinnedRes.status, 200)
    const pinnedNodeId = String(pinnedRes.body.nodeId)
    const pinnedSnap = pinnedRes.body.state as CivWorldSnapshot
    assert.deepEqual(pinnedSnap.config.pinnedCoords?.[pinnedNodeId], pickedCoord)
    const landedTile = pinnedSnap.tiles.find((t) => t.nodeId === pinnedNodeId)
    assert.deepEqual(landedTile?.coord, pickedCoord)
    const pinnedNode = pinnedSnap.graph.nodes.find((n) => n.id === pinnedNodeId)
    assert.equal(pinnedNode?.buildingStyle, 'dome')
    assert.equal(pinnedNode?.tileColor, 'slate')

    // Update building style & tile color via /api/code-civ/nodes/update and verify tag sync
    const styleUpdRes = await callRoute(env.routes, 'POST /api/code-civ/nodes/update', {
      workspaceId: wsId,
      body: { nodeId: pinnedNodeId, values: { 建筑样式: '堡垒', 地块颜色: '雪原' } },
    })
    assert.equal(styleUpdRes.status, 200)
    const updatedSnap = styleUpdRes.body.state as CivWorldSnapshot
    const updatedNode = updatedSnap.graph.nodes.find((n) => n.id === pinnedNodeId)
    assert.equal(updatedNode?.buildingStyle, 'fortress')
    assert.equal(updatedNode?.tileColor, 'snow')

    // Delete node via /api/code-civ/nodes/delete -> removes underlying BIU Page & clears pinnedCoords
    const delRes = await callRoute(env.routes, 'POST /api/code-civ/nodes/delete', {
      workspaceId: wsId,
      body: { nodeId: pinnedNodeId },
    })
    assert.equal(delRes.status, 200)
    assert.equal(delRes.body.ok, true)
    assert.equal(delRes.body.deletedId, pinnedNodeId)
    const afterDelSnap = delRes.body.state as CivWorldSnapshot
    assert.equal(
      afterDelSnap.graph.nodes.some((n) => n.id === pinnedNodeId),
      false,
      'deleted node should be removed from graph',
    )
    assert.equal(
      afterDelSnap.config.pinnedCoords?.[pinnedNodeId],
      undefined,
      'deleted node pinnedCoord should be cleaned up',
    )
    const deletedRecordId = pinnedNodeId.replace(/^\/pages\//, '')
    const livePages = await env.db.list('/pages', undefined, { limit: 200, offset: 0 })
    assert.equal(
      livePages.items.some((p) => String(p.id) === deletedRecordId),
      false,
      'underlying BIU Page should be soft-deleted (moved to trash) when node is deleted',
    )
  } finally {
    await env.cleanup()
  }
})

test('3. Deterministic Hex Layout, District Clustering & O(1) Axial Picking Precision', () => {
  const cfg = createDefaultCivConfig()

  const domA: RdNode = {
    id: '/pages/dom-a',
    recordId: 'dom-a',
    collection: '/pages',
    tagId: CIV_TAG_IDS.domain,
    kind: 'domain',
    title: '渲染引擎',
    stage: 'active',
    statusText: '治理中',
    priority: 'P1',
    progress: 1,
    retries: 0,
    fused: false,
    busy: false,
    districtColor: 'cobalt',
    blockedByIds: [],
    blockingIds: [],
    gateIds: [],
  }
  const domB: RdNode = {
    id: '/pages/dom-b',
    recordId: 'dom-b',
    collection: '/pages',
    tagId: CIV_TAG_IDS.domain,
    kind: 'domain',
    title: '插件宿主',
    stage: 'active',
    statusText: '治理中',
    priority: 'P1',
    progress: 1,
    retries: 0,
    fused: false,
    busy: false,
    districtColor: 'emerald',
    blockedByIds: [],
    blockingIds: [],
    gateIds: [],
  }
  const makeWork = (id: string, domainId: string): RdNode => ({
    id: `/pages/${id}`,
    recordId: id,
    collection: '/pages',
    tagId: CIV_TAG_IDS.work_item,
    kind: 'work_item',
    title: id,
    stage: 'active',
    statusText: '开发中',
    priority: 'P1',
    progress: 0.5,
    retries: 0,
    fused: false,
    busy: false,
    domainId,
    blockedByIds: [],
    blockingIds: [],
    gateIds: [],
  })

  const nodes: RdNode[] = [
    domA,
    domB,
    makeWork('w-a1', domA.id),
    makeWork('w-a2', domA.id),
    makeWork('w-a3', domA.id),
    makeWork('w-b1', domB.id),
    makeWork('w-b2', domB.id),
  ]
  const edges: RdEdge[] = nodes
    .filter((n) => n.domainId)
    .map((n) => ({
      id: `belongs_to:${n.id}->${n.domainId}`,
      kind: 'belongs_to',
      fromId: n.id,
      toId: n.domainId!,
    }))

  const layout1 = buildCivHexLayout({ nodes, edges }, cfg)
  const layout2 = buildCivHexLayout({ nodes, edges }, cfg)

  // Deterministic coordinates
  assert.deepEqual(
    layout1.tiles.map((t) => `${hexKey(t.coord)}:${t.biome}:${t.nodeId ?? ''}`),
    layout2.tiles.map((t) => `${hexKey(t.coord)}:${t.biome}:${t.nodeId ?? ''}`),
  )

  // Freeform map: (0,0) is no longer forced to be a Capital tile; empty world starts completely blank
  const blankLayout = buildCivHexLayout({ nodes: [], edges: [] }, cfg)
  assert.equal(
    blankLayout.tiles.some((t) => t.biome === 'capital' || Boolean(t.nodeId)),
    false,
    'blank world should have no forced capital or default buildings',
  )
  assert.ok(blankLayout.tiles.length > 0, 'blank world should render open explorable hex canvas')

  // Nodes in the same Domain cluster tightly around their domain anchor
  const anchorA = layout1.nodeCoords.get(domA.id)!
  const anchorB = layout1.nodeCoords.get(domB.id)!
  assert.ok(anchorA && anchorB)
  for (const wId of ['/pages/w-a1', '/pages/w-a2', '/pages/w-a3']) {
    const coord = layout1.nodeCoords.get(wId)!
    assert.ok(coord, `missing coord for ${wId}`)
    assert.ok(hexDistance(coord, anchorA) <= 2, `expected ${wId} clustered near domA (dist=${hexDistance(coord, anchorA)})`)
    assert.ok(
      hexDistance(coord, anchorA) < hexDistance(coord, anchorB),
      `expected ${wId} closer to domA than domB`,
    )
  }

  // Coast, ocean, and parchment Fog of War outer rings are generated
  assert.ok(layout1.tiles.some((t) => t.biome === 'coast' && t.fog === 'visible'))
  assert.ok(layout1.tiles.some((t) => t.biome === 'ocean' && t.fog === 'discovered'))
  assert.ok(layout1.tiles.some((t) => t.biome === 'fog' && t.fog === 'unexplored'))

  // BFS pathfinding connects Capital to Domain A across passable tiles
  const path = findHexPath({ q: 0, r: 0 }, anchorA, layout1.tiles)
  assert.ok(path.length >= 2)
  assert.deepEqual(path[0], { q: 0, r: 0 })
  assert.deepEqual(path[path.length - 1], anchorA)
  for (let i = 1; i < path.length; i++) {
    assert.equal(hexDistance(path[i - 1]!, path[i]!), 1)
  }

  // O(1) Axial picking precision across 81 axial coordinates ([-4..4] x [-4..4]) + interior offsets
  const testCoords: HexCoord[] = []
  for (let q = -4; q <= 4; q++) {
    for (let r = -4; r <= 4; r++) {
      testCoords.push({ q, r })
    }
  }
  assert.ok(testCoords.length >= 50)
  for (const c of testCoords) {
    const [wx, wz] = axialToWorld(c)
    const exact = worldToAxial(wx, wz)
    assert.deepEqual(exact, c, `exact round-trip failed for (${c.q}, ${c.r})`)

    // Also test interior offsets well within the hex inradius (HEX_RADIUS * sqrt(3)/2 ≈ 1.732)
    for (const [dx, dz] of [
      [HEX_RADIUS * 0.35, 0],
      [-HEX_RADIUS * 0.35, 0],
      [0, HEX_RADIUS * 0.35],
      [0, -HEX_RADIUS * 0.35],
      [HEX_RADIUS * 0.25, -HEX_RADIUS * 0.25],
    ] as const) {
      const jittered = worldToAxial(wx + dx, wz + dz)
      assert.deepEqual(jittered, c, `jittered pick failed for (${c.q}, ${c.r}) offset (${dx}, ${dz})`)
    }
  }
})

test('4. Quality Gate Execution (civ_run_gate) -> Auto-Spawn Linked Incident + Auto-Spawn Agent Units on next-turn', async () => {
  const env = await mountPackedCodeCiv({ initialAgents: [], allowAgentCreate: true })
  try {
    const wsId = 'ws-gate-agent'
    await callRoute(env.routes, 'GET /api/code-civ/state', { query: 'bootstrap=1', workspaceId: wsId })

    // Configure project metadata
    await callRoute(env.routes, 'PUT /api/code-civ/config', {
      workspaceId: wsId,
      body: {
        project: { name: '代码文明核心仓', cwd: env.tempRoot, defaultCollection: '/pages' },
      },
    })

    // Create Domain + Failing Gate
    const domRes = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'domain',
        title: '支付网关模块',
        values: { 代码目录: 'packages/payment-gateway', 城区色系: '赭金' },
      },
    })
    const domRecordId = String(domRes.body.recordId)

    const failGateRes = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'quality_gate',
        title: '延迟压测门禁',
        values: {
          状态: '进行中',
          前置依赖: [domRecordId],
          校验命令: `node -e "console.log('CIV_METRIC=640')"`,
          指标阈值: 200,
          最新结果: '通过',
        },
      },
    })
    assert.equal(failGateRes.status, 200)
    const failGateNodeId = String(failGateRes.body.nodeId)

    // Run failing gate via POST /api/code-civ/dispatch (action: 'run-gate')
    const runFailRes = await callRoute(env.routes, 'POST /api/code-civ/dispatch', {
      workspaceId: wsId,
      body: {
        action: 'run-gate',
        targetNodeId: failGateNodeId,
        spawnIncidentOnFail: true,
      },
    })
    assert.equal(runFailRes.status, 200)
    assert.equal(runFailRes.body.ok, false)
    const spawnedIncidentId = String(runFailRes.body.spawnedIncidentId ?? '')
    assert.ok(spawnedIncidentId.startsWith('/pages/'), `expected spawned incident path, got ${spawnedIncidentId}`)

    const afterGateSnap = runFailRes.body.state as CivWorldSnapshot
    const gateNode = afterGateSnap.graph.nodes.find((n) => n.id === failGateNodeId)
    assert.equal(gateNode?.gate?.passed, false)
    assert.equal(gateNode?.gate?.latest, 640)

    const spawnedIncident = afterGateSnap.graph.nodes.find((n) => n.id === spawnedIncidentId)
    assert.ok(spawnedIncident, 'expected auto-spawned incident node in graph')
    assert.equal(spawnedIncident.kind, 'incident')
    assert.equal(spawnedIncident.triggeredById, failGateNodeId)
    assert.ok(
      afterGateSnap.graph.edges.some(
        (e) => e.kind === 'triggered_by' && e.fromId === spawnedIncidentId && e.toId === failGateNodeId,
      ),
      'expected triggered_by edge from spawned incident to gate',
    )

    // Link spawned incident to #产品 domain via 关联产品 so next-turn prompt carries full product + gate context
    await callRoute(env.routes, 'POST /api/code-civ/nodes/update', {
      workspaceId: wsId,
      body: {
        nodeId: spawnedIncidentId,
        values: { 关联产品: domRecordId },
      },
    })

    // Now make the gate pass via civ_run_gate tool directly so next-turn prioritizes fixing the spawned incident!
    await callRoute(env.routes, 'POST /api/code-civ/nodes/update', {
      workspaceId: wsId,
      body: {
        nodeId: failGateNodeId,
        values: { 校验命令: `node -e "console.log('CIV_METRIC=95')"` },
      },
    })
    const tool = env.registeredTools.get('civ_run_gate')!
    const toolRes = (await tool.execute({
      nodeId: failGateNodeId,
      spawnIncidentOnFail: false,
    })) as { ok: boolean; passed: boolean; metricValue: number }
    // Tool executes on default workspaceId ('local'), so verify route-based pass on wsId as well
    assert.equal(toolRes.passed, true)
    assert.equal(toolRes.metricValue, 95)

    // Re-run passing gate on wsId so wsId state has passed=true
    const passRes = await callRoute(env.routes, 'POST /api/code-civ/dispatch', {
      workspaceId: wsId,
      body: { action: 'run-gate', targetNodeId: failGateNodeId, spawnIncidentOnFail: false },
    })
    assert.equal(passRes.status, 200)
    assert.equal(passRes.body.ok, true)

    // Verify zero agents exist before next-turn
    assert.equal(env.agents.rows.length, 0)
    assert.equal(env.agents.sent.length, 0)

    // Dispatch next-turn -> auto-spawns internal BIU agent via /agents create and sends contextual prompt
    const nextTurnRes = await callRoute(env.routes, 'POST /api/code-civ/dispatch', {
      workspaceId: wsId,
      body: { action: 'next-turn' },
    })
    assert.equal(nextTurnRes.status, 200)
    assert.equal(nextTurnRes.body.ok, true)
    assert.ok(Number(nextTurnRes.body.turn) >= 2)
    assert.equal(env.agents.rows.length, 1, 'expected 1 auto-spawned internal agent')
    assert.equal(env.agents.sent.length, 1, 'expected 1 contextual prompt sent to auto-spawned agent')

    const dispatchedPrompt = env.agents.sent[0]!.text
    assert.equal(env.agents.sent[0]!.sessionId, env.agents.rows[0]!.id)
    assert.equal(env.agents.sent[0]!.wait, false)
    assert.match(dispatchedPrompt, /支付网关模块/, 'prompt should contain linked domain context')
    assert.match(dispatchedPrompt, /延迟压测门禁/, 'prompt should contain linked gate context')
    assert.ok(dispatchedPrompt.includes(spawnedIncidentId), 'prompt should reference target incident path')
  } finally {
    await env.cleanup()
  }
}, 15_000)

test('5. Starter Preset (POST /api/code-civ/preset) & Lightweight Simplified Civ VI Scene', async () => {
  const env = await mountPackedCodeCiv()
  try {
    const wsId = 'ws-preset-scene'
    const presetRes = await callRoute(env.routes, 'POST /api/code-civ/preset', {
      workspaceId: wsId,
    })
    assert.equal(presetRes.status, 200)
    assert.ok(Number(presetRes.body.count) >= 10, `expected >=10 preset nodes, got ${presetRes.body.count}`)

    const presetSnapshot = presetRes.body.state as CivWorldSnapshot
    assert.equal(presetSnapshot.districts.length, 3, 'expected 3 districts in starter preset')
    assert.equal(presetSnapshot.units.length, 0, 'no fake placeholder units before placing native Agents')
    assert.ok(presetSnapshot.graph.nodes.some((n) => n.kind === 'milestone'))
    assert.ok(presetSnapshot.graph.nodes.filter((n) => n.kind === 'work_item').length >= 4)
    assert.ok(presetSnapshot.graph.nodes.filter((n) => n.kind === 'incident').length >= 2)
    assert.ok(presetSnapshot.graph.nodes.filter((n) => n.kind === 'quality_gate').length >= 2)
    assert.ok(presetSnapshot.graph.edges.some((e) => e.kind === 'blocks'), 'expected blocking edge in starter preset')
    assert.ok(presetSnapshot.graph.nodes.some((n) => n.stage === 'blocked'), 'expected blocked work_item in starter preset')

    // Place a real native BIU Agent unit at (0, 0) with personaId 'linus-torvalds' (auto-promoting (0,0) to land!)
    const unitRes = await callRoute(env.routes, 'POST /api/code-civ/units', {
      workspaceId: wsId,
      body: { role: 'builder', coord: { q: 0, r: 0 }, personaId: 'linus-torvalds' },
    })
    assert.equal(unitRes.status, 200)
    assert.equal(unitRes.body.ok, true)
    const createdAgentId = String(unitRes.body.agentId)
    assert.ok(createdAgentId, 'expected native BIU agentId')
    const createdAgentRow = env.agents.rows.find((r) => r.id === createdAgentId)
    assert.equal(createdAgentRow?.title, 'Linus Torvalds', 'expected native /agents record titled Linus Torvalds')
    const snapshot = unitRes.body.state as CivWorldSnapshot
    assert.equal(snapshot.units.length, 1, 'expected 1 placed native Agent unit')
    assert.equal(snapshot.units[0]?.agentId, createdAgentId)
    assert.equal(snapshot.units[0]?.personaId, 'linus-torvalds')
    assert.deepEqual(snapshot.units[0]?.coord, { q: 0, r: 0 })

    // Build Simplified Civ VI 3D scene in Node without throwing
    const staticBatch = new HexBatch()
    const dynamicBatch = new HexBatch()

    buildCivStaticScene(staticBatch, snapshot)

    const blockedNode = snapshot.graph.nodes.find((n) => n.stage === 'blocked')!
    const blockedTile = snapshot.tiles.find((t) => t.nodeId === blockedNode.id)!
    const sceneRes = buildCivDynamicScene(dynamicBatch, snapshot, {
      selectedHexKey: hexKey(blockedTile.coord),
      hoveredHexKey: '0,0',
      dragPreviewHexKey: '3,-1',
      showRelations: true,
      time: 1.25,
    })

    const totalInstances = staticBatch.totalCount + dynamicBatch.totalCount
    assert.ok(totalInstances > 50, `expected meaningful 3D primitives, got ${totalInstances}`)
    assert.ok(
      totalInstances < 1500,
      `expected lightweight scene (< 1,500 instances, 85%+ lighter than LEGO planet), got ${totalInstances}`,
    )

    // Verify double-line territory borders exist cleanly at y=0.032 and y=0.044 (zero Z-fighting)
    const hasOuterBorder = staticBatch.instances.box.some((b) => Math.abs(b.y - 0.032) < 1e-4)
    const hasInnerBorder = staticBatch.instances.box.some((b) => Math.abs(b.y - 0.044) < 1e-4)
    assert.ok(hasOuterBorder, 'expected outer territory border bars at y=0.032')
    assert.ok(hasInnerBorder, 'expected inner territory border bars at y=0.044')

    // Verify landmarks, sleek Civ Agent figurines & renovation effects generated across batches
    assert.ok(staticBatch.instances.hex.length >= snapshot.tiles.length)
    assert.ok(dynamicBatch.instances.cyl.length > 0, 'expected tower / character cylinders')
    assert.ok(dynamicBatch.instances.cone.length > 0, 'expected roofs / tents / robes / arrow tips')
    assert.ok(dynamicBatch.instances.gable.length > 0, 'expected classical pitched roofs')
    assert.ok(dynamicBatch.instances.sphere.length > 0, 'expected rounded character heads & beacons')

    // Verify dashed crimson blocking arrows (#C83E35 -> r ≈ 0.784, g ≈ 0.243, b ≈ 0.208)
    const crimsonDashes = dynamicBatch.instances.box.filter(
      (b) => b.r > 0.7 && b.g < 0.35 && b.b < 0.3 && b.y > 0.3,
    )
    assert.ok(crimsonDashes.length >= 5, `expected dashed crimson blocking arrows, got ${crimsonDashes.length}`)

    // Verify labels & anchorMap populated for districts, nodes, and placed native Agent units
    assert.equal(sceneRes.labels.filter((l) => l.kind === 'district').length, 3)
    assert.ok(sceneRes.labels.some((l) => l.kind === 'unit' && l.id === `unit:${createdAgentId}`))
    assert.ok(sceneRes.labels.some((l) => l.kind === 'node' && l.id === blockedNode.id && l.badge === '阻塞'))
    assert.ok(sceneRes.anchorMap.has(blockedNode.id))
    assert.equal(sceneRes.tileByKey.size, snapshot.tiles.length)

    // Relocate unit to arbitrary ocean coordinate (4, -2) -> auto-promotes to land!
    const moveRes = await callRoute(env.routes, 'POST /api/code-civ/units/move', {
      workspaceId: wsId,
      body: { agentId: createdAgentId, coord: { q: 4, r: -2 } },
    })
    assert.equal(moveRes.status, 200)
    const movedSnap = moveRes.body.state as CivWorldSnapshot
    assert.deepEqual(movedSnap.units[0]?.coord, { q: 4, r: -2 })
    assert.ok(
      movedSnap.tiles.some((t) => t.coord.q === 4 && t.coord.r === -2 && t.biome !== 'ocean' && t.biome !== 'fog'),
      'moving a unit onto ocean/fog should auto-promote that tile to land',
    )

    // Delete native Agent unit -> removed from board
    const delUnitRes = await callRoute(env.routes, 'POST /api/code-civ/units/delete', {
      workspaceId: wsId,
      body: { agentId: createdAgentId, deleteAgent: true },
    })
    assert.equal(delUnitRes.status, 200)
    const afterDelUnitSnap = delUnitRes.body.state as CivWorldSnapshot
    assert.equal(afterDelUnitSnap.units.length, 0, 'deleted native Agent unit should be removed from board')
  } finally {
    await env.cleanup()
  }
})

test('6. Child Page Container Aggregation, Unpin (Keep Source Page), Snapshot Archive & 3D View Filters', async () => {
  const env = await mountPackedCodeCiv()
  try {
    const wsId = 'ws-master-plan'
    const presetRes = await callRoute(env.routes, 'POST /api/code-civ/preset', {
      workspaceId: wsId,
    })
    assert.equal(presetRes.status, 200)

    // 1. Create a container node at a pinned coordinate
    const containerCoord: HexCoord = { q: -3, r: 2 }
    const containerRes = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'work_item',
        title: '夜间硅谷沙盘核心容器',
        coord: containerCoord,
        values: { 状态: '进行中', 优先级: 'P0', 任务类型: '功能开发', 建筑样式: '工坊' },
      },
    })
    assert.equal(containerRes.status, 200)
    const containerNodeId = String(containerRes.body.nodeId)
    const containerRecordId = String(containerRes.body.recordId)

    // 2. Create 2 child Pages under the container via POST /api/code-civ/nodes/child
    const child1Res = await callRoute(env.routes, 'POST /api/code-civ/nodes/child', {
      workspaceId: wsId,
      body: {
        parentNodeId: containerNodeId,
        title: '子任务：零重渲染拖拽重构',
        content: '# 零重渲染拖拽重构\n\n使用 DOM ref 直接更新位置。',
      },
    })
    assert.equal(child1Res.status, 200)
    assert.equal(child1Res.body.ok, true)
    const child1RecordId = String(child1Res.body.recordId)
    assert.ok(child1RecordId)

    const child2Res = await callRoute(env.routes, 'POST /api/code-civ/nodes/child', {
      workspaceId: wsId,
      body: {
        parentNodeId: containerNodeId,
        title: '子任务：30fps 节能限频',
      },
    })
    assert.equal(child2Res.status, 200)
    assert.equal(child2Res.body.ok, true)
    const child2RecordId = String(child2Res.body.recordId)

    const afterChildrenSnap = child2Res.body.state as CivWorldSnapshot
    const containerNode = afterChildrenSnap.graph.nodes.find((n) => n.id === containerNodeId)
    assert.ok(containerNode, 'container node should exist in snapshot')
    assert.equal(containerNode.childCount, 2, 'expected childCount === 2')
    assert.equal(containerNode.doneChildCount, 0, 'expected doneChildCount === 0 initially')
    assert.equal(containerNode.children?.length, 2, 'expected 2 child entries aggregated')
    assert.ok(containerNode.children?.some((c) => c.recordId === child1RecordId && c.title === '子任务：零重渲染拖拽重构'))
    assert.ok(containerNode.children?.some((c) => c.recordId === child2RecordId && c.title === '子任务：30fps 节能限频'))

    // 3. Archive a stage snapshot via POST /api/code-civ/snapshot -> creates #项目 Page & populates snapshotHistory
    const snapRes = await callRoute(env.routes, 'POST /api/code-civ/snapshot', {
      workspaceId: wsId,
      body: { title: '阶段快照：Master Plan 验收' },
    })
    assert.equal(snapRes.status, 200)
    assert.equal(snapRes.body.ok, true)
    const snapshotPageNodeId = String(snapRes.body.nodeId)
    const snapshotRecordId = snapshotPageNodeId.replace(/^\/pages\//, '')
    assert.ok(snapshotPageNodeId.startsWith('/pages/'), `expected /pages/* snapshot nodeId, got ${snapshotPageNodeId}`)

    // Verify the generated #项目 snapshot Page exists in /pages with 记录类型=阶段快照
    const snapPageRead = await env.db.read(snapshotPageNodeId)
    assert.ok(snapPageRead.value, 'snapshot Page should exist in /pages')
    assert.equal(snapPageRead.value?.title, '阶段快照：Master Plan 验收')
    const snapPageTag = snapPageRead.value?.tag as { tags?: string[]; values?: Record<string, Record<string, unknown>> } | undefined
    assert.ok(snapPageTag?.tags?.includes(CIV_TAG_IDS.milestone), 'snapshot Page should carry #项目 tag')
    assert.equal(snapPageTag?.values?.[CIV_TAG_IDS.milestone]?.['记录类型'], '阶段快照')

    const afterSnapState = snapRes.body.state as CivWorldSnapshot
    assert.ok(Array.isArray(afterSnapState.snapshotHistory) && afterSnapState.snapshotHistory.length >= 1)
    const latestEntry = afterSnapState.snapshotHistory![0]!
    assert.equal(latestEntry.nodeId, snapshotPageNodeId)
    assert.equal(latestEntry.title, '阶段快照：Master Plan 验收')
    assert.ok(latestEntry.totalNodes >= 10)
    assert.ok(latestEntry.gatePassRate >= 0 && latestEntry.gatePassRate <= 1)

    // 4. Unpin the container node via POST /api/code-civ/nodes/unpin -> removed from board, source Page stays alive
    const unpinRes = await callRoute(env.routes, 'POST /api/code-civ/nodes/unpin', {
      workspaceId: wsId,
      body: { nodeId: containerNodeId },
    })
    assert.equal(unpinRes.status, 200)
    assert.equal(unpinRes.body.ok, true)
    assert.equal(unpinRes.body.nodeId, containerNodeId)

    const afterUnpinSnap = unpinRes.body.state as CivWorldSnapshot
    assert.equal(
      afterUnpinSnap.graph.nodes.some((n) => n.id === containerNodeId),
      false,
      'unpinned node should be removed from board graph',
    )
    assert.equal(
      afterUnpinSnap.config.pinnedCoords?.[containerNodeId],
      undefined,
      'unpinned node pinnedCoord should be cleared',
    )
    const livePagesAfterUnpin = await env.db.list('/pages', undefined, { limit: 200, offset: 0 })
    assert.ok(
      livePagesAfterUnpin.items.some((p) => String(p.id) === containerRecordId),
      'source BIU Page MUST remain alive in /pages after unpinning',
    )
    assert.ok(
      livePagesAfterUnpin.items.some((p) => String(p.id) === snapshotRecordId),
      'archived snapshot Page should remain alive in /pages',
    )

    // 5. Place a unit and verify buildCivDynamicScene with viewFilter: 'pipeline' / 'alerts' / 'load' (< 1,500 budget)
    const unitRes = await callRoute(env.routes, 'POST /api/code-civ/units', {
      workspaceId: wsId,
      body: { role: 'builder', coord: { q: 0, r: 0 }, personaId: 'linus-torvalds' },
    })
    assert.equal(unitRes.status, 200)
    const sceneSnap = unitRes.body.state as CivWorldSnapshot

    const staticBatch = new HexBatch()
    buildCivStaticScene(staticBatch, sceneSnap)

    for (const viewFilter of ['default', 'pipeline', 'alerts', 'load'] as const) {
      const dynamicBatch = new HexBatch()
      const res = buildCivDynamicScene(dynamicBatch, sceneSnap, {
        showRelations: true,
        viewFilter,
        time: 1.5,
      })
      const totalInstances = staticBatch.totalCount + dynamicBatch.totalCount
      assert.ok(totalInstances > 50, `expected meaningful primitives for viewFilter=${viewFilter}, got ${totalInstances}`)
      assert.ok(
        totalInstances < 1500,
        `expected total instances < 1,500 for viewFilter=${viewFilter}, got ${totalInstances}`,
      )
      assert.ok(res.labels.length > 0, `expected labels populated for viewFilter=${viewFilter}`)
    }
  } finally {
    await env.cleanup()
  }
})

test('7. >200-Page Placement Regression & Blind-Box Great Person Gacha Roll', async () => {
  const env = await mountPackedCodeCiv()
  try {
    const wsId = 'ws-regressions'
    await callRoute(env.routes, 'GET /api/code-civ/state', { query: 'bootstrap=1', workspaceId: wsId })

    // 1. Seed 210 extra dummy pages in /pages so newly created pages fall past the 200-item list clamp
    const dummyItems = Array.from({ length: 210 }, (_, idx) => ({
      title: `历史占位页面-${idx + 1}`,
    }))
    await env.db.create('/pages', dummyItems)

    // Call POST /api/code-civ/nodes at { q: -6, r: 14 }
    const farCoord: HexCoord = { q: -6, r: 14 }
    const placeRes = await callRoute(env.routes, 'POST /api/code-civ/nodes', {
      workspaceId: wsId,
      body: {
        kind: 'incident',
        title: '远端落图回归校验',
        coord: farCoord,
        values: { 建筑样式: '堡垒', 状态: '待开始', 优先级: 'P1' },
      },
    })
    assert.equal(placeRes.status, 200)
    const createdNodeId = String(placeRes.body.nodeId)
    assert.ok(createdNodeId.startsWith('/pages/'), `expected /pages/* nodeId, got ${createdNodeId}`)

    const placedSnap = placeRes.body.state as CivWorldSnapshot
    assert.ok(
      placedSnap.graph.nodes.some((n) => n.id === createdNodeId),
      `expected state.graph.nodes to contain newly created node ${createdNodeId} despite >200 pages in /pages`,
    )
    const farTile = placedSnap.tiles.find((t) => t.coord.q === -6 && t.coord.r === 14)
    assert.ok(farTile, 'expected state.tiles to contain a tile at (-6, 14)')
    assert.notEqual(farTile.biome, 'ocean', 'tile at (-6, 14) should be promoted to land, not ocean')
    assert.notEqual(farTile.biome, 'fog', 'tile at (-6, 14) should be promoted to land, not fog')
    assert.equal(farTile.nodeId, createdNodeId, 'tile at (-6, 14) should bind nodeId === createdNodeId')

    // 2. Blind-box gacha roll: POST /api/code-civ/units without personaId for role 'fixer' (设计)
    const gachaCoord: HexCoord = { q: 2, r: -1 }
    const gachaRes = await callRoute(env.routes, 'POST /api/code-civ/units', {
      workspaceId: wsId,
      body: { role: 'fixer', coord: gachaCoord },
    })
    assert.equal(gachaRes.status, 200)
    assert.equal(gachaRes.body.ok, true)
    const designGreatPeople = new Set(['jony-ive', 'dieter-rams', 'don-norman', 'dylan-field', 'kenya-hara'])
    const rolledPersonaId = String(gachaRes.body.personaId ?? '')
    assert.ok(
      designGreatPeople.has(rolledPersonaId),
      `expected body.personaId to be one of the 5 Design Great People, got ${rolledPersonaId}`,
    )
    const rolledAgentId = String(gachaRes.body.agentId ?? '')
    assert.ok(rolledAgentId, 'expected rolled agentId')

    const gachaSnap = gachaRes.body.state as CivWorldSnapshot
    const rolledUnit = gachaSnap.units.find(
      (u) => u.agentId === rolledAgentId && u.personaId === rolledPersonaId,
    )
    assert.ok(rolledUnit, `expected state.units to contain rolled unit ${rolledAgentId} (${rolledPersonaId})`)
    assert.equal(rolledUnit.role, 'fixer')
    assert.deepEqual(rolledUnit.coord, gachaCoord)
  } finally {
    await env.cleanup()
  }
})
