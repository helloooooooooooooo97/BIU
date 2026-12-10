// @vitest-environment node
import { describe, expect, test, vi } from 'vitest'
import {
  createPondFromTemplate,
  FISH_STATE_LABEL,
  FISH_TAG_TEMPLATE,
  ISLAND_TAG_TEMPLATE,
  type PondConfig,
} from '../shared/types.ts'
import { pondToIslandTagValues } from './config.ts'
import type { DatabaseLike, DbRecordLike, PondHostContext } from './db-types.ts'
import { AgentPondOrchestrator } from './orchestrator.ts'

function createInMemoryPondEnv(opts?: {
  ponds?: PondConfig[]
  fish?: Array<{
    id: string
    pondId: string
    title: string
    state?: keyof typeof FISH_STATE_LABEL
    summary?: string
    body?: string
    anglerId?: string
    agentId?: string
  }>
  agents?: Array<{ id: string; title: string; busy?: boolean }>
}) {
  const islandTagId = ISLAND_TAG_TEMPLATE.preferredId
  const fishTagId = FISH_TAG_TEMPLATE.preferredId

  const tags: DbRecordLike[] = [
    {
      id: islandTagId,
      title: ISLAND_TAG_TEMPLATE.defaultTitle,
      fields: ISLAND_TAG_TEMPLATE.fields,
      notes: ISLAND_TAG_TEMPLATE.description,
    },
    {
      id: fishTagId,
      title: FISH_TAG_TEMPLATE.defaultTitle,
      fields: FISH_TAG_TEMPLATE.fields,
      notes: FISH_TAG_TEMPLATE.description,
    },
  ]

  const pages = new Map<string, DbRecordLike>()
  const pageContents = new Map<string, string>()

  const ponds = opts?.ponds ?? [
    createPondFromTemplate('pond-req', '需求池塘', 'requirement', {
      subject: {
        projectName: 'BIU',
        projectPath: '',
        topic: '性能优化',
        targetUsers: '开发者',
      },
      autoContinue: false,
    }),
  ]

  for (const pond of ponds) {
    pages.set(pond.id, {
      id: pond.id,
      title: pond.name,
      createdAt: pond.createdAt,
      updatedAt: pond.createdAt,
      tag: {
        tags: [islandTagId],
        values: {
          [islandTagId]: pondToIslandTagValues(pond, []),
        },
      },
    })
    pageContents.set(`/pages/${pond.id}`, `# ${pond.name}\n\n## 水域目标\n${pond.waterMemory.goal}\n`)
  }

  for (const f of opts?.fish ?? []) {
    const stateKey = f.state ?? 'hooked'
    pages.set(f.id, {
      id: f.id,
      parentId: f.pondId,
      title: f.title,
      createdAt: 1_000,
      updatedAt: 2_000,
      tag: {
        tags: [fishTagId],
        values: {
          [fishTagId]: {
            状态: FISH_STATE_LABEL[stateKey],
            所属小岛: f.pondId,
            鱼种: '痛点鱼',
            稀有度: 'rare',
            斤两: 2,
            佐证数: 1,
            版本: 1,
            摘要: f.summary ?? `${f.title}摘要`,
            来源: 'GitHub',
            来源链接: 'https://github.com/example/repo/issues/1',
            钓手ID: f.anglerId ?? '',
            Agent: f.agentId ?? '',
          },
        },
      },
    })
    pageContents.set(
      `/pages/${f.id}`,
      f.body ??
        `# ${f.title}\n\n## 结构化洞察\n- **目标用户**：开发者\n\n## 来源证据\n- **GitHub**（[来源](https://github.com/example/repo/issues/1)）：关键摘录\n`,
    )
  }

  const agents = new Map<string, DbRecordLike>()
  for (const ag of opts?.agents ?? []) {
    agents.set(ag.id, {
      id: ag.id,
      title: ag.title,
      busy: Boolean(ag.busy),
      status: ag.busy ? 'running' : 'idle',
    })
  }

  const counts = {
    list: 0,
    listByPath: new Map<string, number>(),
    read: 0,
    content: 0,
    contentPaths: [] as string[],
    action: 0,
    actionCalls: [] as Array<{ path: string; actionId: string; args?: Record<string, unknown> }>,
    update: 0,
    create: 0,
  }

  const resetCounts = () => {
    counts.list = 0
    counts.listByPath.clear()
    counts.read = 0
    counts.content = 0
    counts.contentPaths.length = 0
    counts.action = 0
    counts.actionCalls.length = 0
    counts.update = 0
    counts.create = 0
  }

  const db: DatabaseLike = {
    list: vi.fn(async (path: string) => {
      counts.list += 1
      counts.listByPath.set(path, (counts.listByPath.get(path) ?? 0) + 1)
      if (path === '/tags') return { items: [...tags] }
      if (path === '/pages') return { items: [...pages.values()] }
      if (path === '/agents') return { items: [...agents.values()] }
      return { items: [] }
    }),
    read: vi.fn(async (path: string) => {
      counts.read += 1
      if (path.startsWith('/pages/')) {
        const id = path.slice('/pages/'.length)
        return { value: pages.get(id) }
      }
      if (path.startsWith('/agents/')) {
        const id = path.slice('/agents/'.length)
        return { value: agents.get(id) }
      }
      return { value: undefined }
    }),
    create: vi.fn(async (path: string, records: Array<Record<string, unknown>>) => {
      counts.create += 1
      const items = records.map((rec, idx) => {
        const id = typeof rec.id === 'string' && rec.id ? rec.id : `rec-${Date.now()}-${idx}`
        const value: DbRecordLike = { ...rec, id }
        if (path === '/pages') pages.set(id, value)
        if (path === '/agents') agents.set(id, value)
        if (path === '/tags') tags.push(value)
        return { path: `${path}/${id}`, value, id }
      })
      return { items }
    }),
    update: vi.fn(async (path: string, patch: Record<string, unknown>) => {
      counts.update += 1
      if (path.startsWith('/pages/')) {
        const id = path.slice('/pages/'.length)
        const prev = pages.get(id) ?? { id }
        const next: DbRecordLike = { ...prev, ...patch, id }
        pages.set(id, next)
        return { path, value: next }
      }
      if (path.startsWith('/agents/')) {
        const id = path.slice('/agents/'.length)
        const prev = agents.get(id) ?? { id }
        const next: DbRecordLike = { ...prev, ...patch, id }
        agents.set(id, next)
        return { path, value: next }
      }
      return { path }
    }),
    content: vi.fn(async (path: string) => {
      counts.content += 1
      counts.contentPaths.push(path)
      return { value: pageContents.get(path) ?? '' }
    }),
    writeContent: vi.fn(async (path: string, content: string) => {
      pageContents.set(path, content)
      return { ok: true }
    }),
    action: vi.fn(async (path: string, actionId: string, args?: Record<string, unknown>) => {
      counts.action += 1
      counts.actionCalls.push({ path, actionId, args })
      if (path.startsWith('/agents/') && actionId === 'progress') {
        const id = path.slice('/agents/'.length)
        const ag = agents.get(id)
        return { status: ag?.busy ? 'running' : 'idle', inboxPending: 0 }
      }
      if (path.startsWith('/agents/') && actionId === 'cancel') {
        const id = path.slice('/agents/'.length)
        const ag = agents.get(id)
        if (ag) {
          ag.busy = false
          ag.status = 'idle'
        }
        return { ok: true }
      }
      return { ok: true }
    }),
  }

  const broadcasts: Array<{ type: string; payload: unknown }> = []
  const ctx: PondHostContext = {
    database: db,
    http: {
      route: vi.fn(),
      broadcast: vi.fn((type: string, payload: unknown) => {
        broadcasts.push({ type, payload })
      }),
    },
  }

  return { ctx, db, pages, pageContents, agents, counts, broadcasts, resetCounts, islandTagId, fishTagId }
}

describe('AgentPondOrchestrator performance & idle tick optimizations', () => {
  test('readState() lists /pages only once and skips probeBoundAgentsProgress when no anglers are bound', async () => {
    const env = createInMemoryPondEnv({
      fish: [
        { id: 'fish-1', pondId: 'pond-req', title: '鱼获 A', state: 'hooked' },
        { id: 'fish-2', pondId: 'pond-req', title: '鱼获 B', state: 'kept' },
      ],
    })
    const orchestrator = new AgentPondOrchestrator()

    const state = await orchestrator.readState(env.ctx, { autoBootstrap: false })

    // No duplicate /pages scan across loadPondConfig + scanFishRecords
    expect(env.counts.listByPath.get('/pages')).toBe(1)
    expect(env.counts.listByPath.get('/tags')).toBe(1)
    expect(env.counts.listByPath.get('/agents')).toBe(1)

    // No bound agents => zero progress probes
    expect(env.counts.action).toBe(0)

    // UI readState still loads fish markdown content + extracted evidences/payload by default
    expect(env.counts.content).toBe(2)
    expect(state.fish).toHaveLength(2)
    expect(state.fish[0].evidences.length).toBeGreaterThan(0)
    expect(state.fish[0].payload['目标用户']).toBe('开发者')
    expect(state.pondStats['pond-req'].hookedCount).toBe(1)
    expect(state.pondStats['pond-req'].keptCount).toBe(1)

    orchestrator.dispose()
  })

  test('readState() still probes bound agents progress when anglers have agentId', async () => {
    const pond = createPondFromTemplate('pond-req', '需求池塘', 'requirement', {
      subject: { projectName: 'BIU', projectPath: '', topic: '观测', targetUsers: '开发者' },
    })
    pond.angler.agentId = 'ag-1'
    pond.anglers = [{ ...pond.angler }]

    const env = createInMemoryPondEnv({
      ponds: [pond],
      agents: [{ id: 'ag-1', title: '钓手 1', busy: false }],
    })
    const orchestrator = new AgentPondOrchestrator()

    await orchestrator.readState(env.ctx, { autoBootstrap: false })

    expect(env.counts.listByPath.get('/pages')).toBe(1)
    expect(env.counts.actionCalls).toEqual([
      { path: '/agents/ag-1', actionId: 'progress', args: { textLimit: 120 } },
    ])

    orchestrator.dispose()
  })

  test('tickAutoCast() performs 0 DB reads on idle ticks when no pond has autoContinue/interval/active casts/busy anglers', async () => {
    const env = createInMemoryPondEnv({
      fish: [
        { id: 'fish-1', pondId: 'pond-req', title: '空闲鱼 1', state: 'hooked' },
        { id: 'fish-2', pondId: 'pond-req', title: '空闲鱼 2', state: 'kept' },
      ],
    })
    const orchestrator = new AgentPondOrchestrator()

    // First tick warms the lightweight summary cache (and never reads fish content)
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.listByPath.get('/pages')).toBe(1)
    expect(env.counts.content).toBe(0)
    expect(env.counts.action).toBe(0)

    // Subsequent idle ticks must execute ZERO DB queries
    env.resetCounts()
    for (let i = 0; i < 5; i += 1) {
      await orchestrator.tickAutoCast(env.ctx)
    }
    expect(env.counts.list).toBe(0)
    expect(env.counts.read).toBe(0)
    expect(env.counts.content).toBe(0)
    expect(env.counts.action).toBe(0)

    // Unrelated database/change paths must NOT invalidate the idle cache
    orchestrator.onDatabaseChange(env.ctx, '/comments/c-1')
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.list).toBe(0)
    expect(env.counts.content).toBe(0)

    // Relevant database/change (/pages, /tags, /agents) DOES invalidate cache, even inside 280ms broadcast throttle
    orchestrator.onDatabaseChange(env.ctx, '/pages/pond-req')
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.listByPath.get('/pages')).toBe(1)
    expect(env.counts.content).toBe(0)

    // Second change within 280ms broadcast throttle still invalidates cache
    env.resetCounts()
    orchestrator.onDatabaseChange(env.ctx, '/agents/ag-new')
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.listByPath.get('/pages')).toBe(1)
    expect(env.counts.content).toBe(0)

    // Back to zero DB reads once clean again
    env.resetCounts()
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.list).toBe(0)
    expect(env.counts.read).toBe(0)
    expect(env.counts.content).toBe(0)
    expect(env.counts.action).toBe(0)

    orchestrator.dispose()
  })

  test('tickAutoCast() does not call readPageContent when evaluating fish counts, full-stop, or interval mode', async () => {
    const pond = createPondFromTemplate('pond-req', '需求池塘', 'requirement', {
      subject: { projectName: 'BIU', projectPath: '', topic: '性能', targetUsers: '开发者' },
      maxPendingHooks: 2,
      autoContinue: true,
    })
    pond.angler.agentId = 'ag-busy'
    pond.anglers = [{ ...pond.angler }]

    const env = createInMemoryPondEnv({
      ponds: [pond],
      fish: [
        { id: 'fish-1', pondId: 'pond-req', title: '鱼 1', state: 'hooked' },
        { id: 'fish-2', pondId: 'pond-req', title: '鱼 2', state: 'hooked' },
        { id: 'fish-3', pondId: 'pond-req', title: '鱼 3', state: 'kept' },
      ],
      agents: [{ id: 'ag-busy', title: '忙碌钓手', busy: true }],
    })
    const orchestrator = new AgentPondOrchestrator()

    // Pond has 2 hooked fish == maxPendingHooks (full), autoContinue=true, busy angler
    await orchestrator.tickAutoCast(env.ctx)

    // Must NOT call db.content (readPageContent) for any fish record
    expect(env.counts.content).toBe(0)
    // Must list /pages only once during evaluation
    expect(env.counts.listByPath.get('/pages')).toBe(1)
    // Must still accurately detect isFull, turn off autoContinue, and cancel busy agent
    expect(env.counts.actionCalls.some((c) => c.path === '/agents/ag-busy' && c.actionId === 'cancel')).toBe(true)

    // Next tick re-observes idle state (autoContinue=false, agent no longer busy) and caches it
    env.resetCounts()
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.listByPath.get('/pages')).toBe(1)
    expect(env.counts.content).toBe(0)

    // Following ticks are completely idle with 0 DB queries
    env.resetCounts()
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.list).toBe(0)
    expect(env.counts.read).toBe(0)
    expect(env.counts.content).toBe(0)
    expect(env.counts.action).toBe(0)

    // Enabling interval mode via upsertPond invalidates cache; evaluating interval ticks never reads fish content
    await orchestrator.upsertPond(env.ctx, {
      id: 'pond-req',
      maxPendingHooks: 5,
      angler: { ...pond.angler, autoMode: 'interval', intervalMinutes: 60 },
      anglers: [{ ...pond.angler, autoMode: 'interval', intervalMinutes: 60 }],
    })
    env.resetCounts()
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.listByPath.get('/pages')).toBe(1)
    expect(env.counts.content).toBe(0)

    orchestrator.dispose()
  })

  test('tickAutoCast() dispatches autoContinue without reading fish markdown content and keeps monitoring while activeCasts > 0', async () => {
    const pond = createPondFromTemplate('pond-req', '需求池塘', 'requirement', {
      subject: { projectName: 'BIU', projectPath: '', topic: '垂钓', targetUsers: '开发者' },
      maxPendingHooks: 3,
      autoContinue: true,
    })
    pond.angler.agentId = 'ag-1'
    pond.anglers = [{ ...pond.angler }]

    const env = createInMemoryPondEnv({
      ponds: [pond],
      fish: [
        { id: 'fish-1', pondId: 'pond-req', title: '鱼 1', state: 'hooked' },
        { id: 'fish-2', pondId: 'pond-req', title: '鱼 2', state: 'kept' },
      ],
      agents: [{ id: 'ag-1', title: '钓手 1', busy: false }],
    })
    const orchestrator = new AgentPondOrchestrator()

    // Hooked count is 1 < 3 with autoContinue=true -> tickAutoCast dispatches castLine
    await orchestrator.tickAutoCast(env.ctx)

    // Fish page content must NEVER be read during tickAutoCast or castLine
    expect(env.counts.contentPaths.filter((p) => p.includes('fish-'))).toEqual([])
    expect(env.counts.actionCalls.some((c) => c.path === '/agents/ag-1' && c.actionId === 'send')).toBe(true)

    // While activeCasts > 0 (even if autoContinue were turned off), tickAutoCast must still run to monitor/prune casts
    env.resetCounts()
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.listByPath.get('/pages')).toBe(1)
    expect(env.counts.content).toBe(0)

    orchestrator.dispose()
  })

  test('in-flight readState() does not mask a concurrent database/change invalidation', async () => {
    const env = createInMemoryPondEnv({
      fish: [{ id: 'fish-1', pondId: 'pond-req', title: '鱼 1', state: 'hooked' }],
    })
    const orchestrator = new AgentPondOrchestrator()

    // Simulate a database/change arriving while readState() is mid-flight listing /agents
    let triggeredMidFlight = false
    const origList = env.db.list
    env.db.list = vi.fn(
      async (
        path: string,
        filter?: Record<string, unknown>,
        page?: { limit?: number; offset?: number; q?: string },
      ) => {
        const res = await origList(path, filter, page)
        if (path === '/agents' && !triggeredMidFlight) {
          triggeredMidFlight = true
          orchestrator.onDatabaseChange(env.ctx, '/pages/pond-req')
        }
        return res
      },
    )

    await orchestrator.readState(env.ctx, { autoBootstrap: false })
    env.resetCounts()

    // Because /pages/pond-req changed mid-flight, the next tickAutoCast MUST NOT skip
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.listByPath.get('/pages')).toBe(1)
    expect(env.counts.content).toBe(0)

    // Once that tick finishes cleanly with no mid-flight changes, the following tick skips with 0 DB calls
    env.resetCounts()
    await orchestrator.tickAutoCast(env.ctx)
    expect(env.counts.list).toBe(0)

    orchestrator.dispose()
  })

  test('warm readState() reuses per-record fish content/evidences/payload cache (0 N+1 db.content queries) and invalidates accurately on updatedAt, writePageContent, or onDatabaseChange', async () => {
    const env = createInMemoryPondEnv({
      fish: [
        { id: 'fish-1', pondId: 'pond-req', title: '缓存鱼 A', state: 'hooked' },
        { id: 'fish-2', pondId: 'pond-req', title: '缓存鱼 B', state: 'kept' },
        { id: 'fish-3', pondId: 'pond-req', title: '缓存鱼 C', state: 'hooked' },
      ],
    })
    const orchestrator = new AgentPondOrchestrator()

    // 1. Cold readState reads content once per fish (3 calls)
    const cold = await orchestrator.readState(env.ctx, { autoBootstrap: false })
    expect(env.counts.content).toBe(3)
    expect(cold.fish).toHaveLength(3)
    expect(cold.fish.find((f) => f.id === 'fish-1')?.payload['目标用户']).toBe('开发者')

    // 2. Warm repeated readState() calls execute ZERO db.content() queries while preserving content, evidences & payload
    env.resetCounts()
    const warm1 = await orchestrator.readState(env.ctx, { autoBootstrap: false })
    const warm2 = await orchestrator.readState(env.ctx, { autoBootstrap: false })
    expect(env.counts.content).toBe(0)
    expect(warm1.fish).toHaveLength(3)
    expect(warm2.fish.find((f) => f.id === 'fish-1')?.payload['目标用户']).toBe('开发者')
    expect(warm2.fish.find((f) => f.id === 'fish-1')?.evidences).toHaveLength(1)

    // Mutating returned payload/evidences does not corrupt the cache
    warm1.fish[0]!.payload['目标用户'] = '被外部篡改'
    warm1.fish[0]!.evidences.length = 0
    const warm3 = await orchestrator.readState(env.ctx, { autoBootstrap: false })
    expect(env.counts.content).toBe(0)
    expect(warm3.fish.find((f) => f.id === warm1.fish[0]!.id)?.payload['目标用户']).toBe('开发者')
    expect(warm3.fish.find((f) => f.id === warm1.fish[0]!.id)?.evidences).toHaveLength(1)

    // 3. Bumping row.updatedAt on fish-2 re-reads ONLY fish-2 (1 db.content call instead of 3)
    const fish2Row = env.pages.get('fish-2')!
    env.pages.set('fish-2', { ...fish2Row, updatedAt: 9_999 })
    env.pageContents.set(
      '/pages/fish-2',
      '# 缓存鱼 B\n\n## 结构化洞察\n- **目标用户**：架构师\n\n## 来源证据\n- **RFC**（[来源](https://example.com/rfc)）：新证据\n',
    )
    env.resetCounts()
    const afterUpdate = await orchestrator.readState(env.ctx, { autoBootstrap: false })
    expect(env.counts.content).toBe(1)
    expect(env.counts.contentPaths).toEqual(['/pages/fish-2'])
    expect(afterUpdate.fish.find((f) => f.id === 'fish-2')?.payload['目标用户']).toBe('架构师')

    // 4. onDatabaseChange('/pages/fish-3') invalidates ONLY fish-3 even if updatedAt did not change in mock
    env.pageContents.set(
      '/pages/fish-3',
      '# 缓存鱼 C\n\n## 结构化洞察\n- **目标用户**：独立开发者\n\n## 来源证据\n- **HN**：热更新摘录\n',
    )
    orchestrator.onDatabaseChange(env.ctx, '/pages/fish-3')
    env.resetCounts()
    const afterDbChange = await orchestrator.readState(env.ctx, { autoBootstrap: false })
    expect(env.counts.content).toBe(1)
    expect(env.counts.contentPaths).toEqual(['/pages/fish-3'])
    expect(afterDbChange.fish.find((f) => f.id === 'fish-3')?.payload['目标用户']).toBe('独立开发者')

    // 5. Rows with updatedAt === 0 or missing in mocks always read content fresh without stale caching
    const fish1Row = env.pages.get('fish-1')!
    env.pages.set('fish-1', { ...fish1Row, updatedAt: 0 })
    env.pageContents.set('/pages/fish-1', '# 缓存鱼 A\n\n## 结构化洞察\n- **目标用户**：零时间戳测试\n')
    env.resetCounts()
    const zeroTsState = await orchestrator.readState(env.ctx, { autoBootstrap: false })
    expect(env.counts.content).toBe(1)
    expect(env.counts.contentPaths).toEqual(['/pages/fish-1'])
    expect(zeroTsState.fish.find((f) => f.id === 'fish-1')?.payload['目标用户']).toBe('零时间戳测试')

    orchestrator.dispose()
  })
})
