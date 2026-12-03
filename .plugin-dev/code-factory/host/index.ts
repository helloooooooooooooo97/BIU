/** 代码工厂（code-factory）极简 Host：建筑 = Agent 车间，小人 = 流动的真实 BIU Page。 */
export const name = 'code-factory'
export const inject = ['http', 'database']

export type FactoryStage = 'product' | 'design' | 'dev' | 'qa' | 'project'

export interface FactoryBuilding {
  id: string
  stage: FactoryStage
  name: string
  director: string
  x: number
  y: number
  produced: number
  processed: number
  autoProduce: boolean
}

export interface FactoryLink {
  id: string
  fromId: string
  toId: string
}

export interface WalkerHistoryItem {
  buildingId: string
  buildingName: string
  director: string
  stage: FactoryStage
  action: 'produced' | 'processed' | 'rejected' | 'archived'
  note: string
  at: number
}

export interface PageWalker {
  id: string
  pageId: string
  title: string
  stage: FactoryStage
  fromBuildingId: string
  toBuildingId: string | null
  status: 'walking' | 'done' | 'rejected'
  contentPreview: string
  history: WalkerHistoryItem[]
  createdAt: number
  updatedAt: number
}

export interface FactoryState {
  buildings: FactoryBuilding[]
  links: FactoryLink[]
  walkers: PageWalker[]
}

interface HttpRouteLike {
  req?: { headers?: Record<string, string | string[] | undefined> }
  url?: URL
  query?: URLSearchParams
  json: <T = unknown>() => Promise<T>
  send: (status: number, body: unknown) => void
}

interface DbLike {
  create?: (collection: string, items: Array<Record<string, unknown>>) => Promise<unknown>
  read?: (path: string) => Promise<Record<string, unknown> | null>
  content?: (path: string) => Promise<string | { value?: unknown; content?: unknown } | null>
  writeContent?: (path: string, content: string) => Promise<unknown>
}

interface HostContext {
  http: { route: (method: string, path: string, handler: (route: HttpRouteLike) => Promise<void> | void) => void }
  database?: DbLike
}

const STAGE_META: Record<FactoryStage, { label: string; building: string; directors: string[]; outputTitle: string; outputBody: (director: string, title: string) => string }> = {
  product: {
    label: '产品',
    building: '灵感穹顶',
    directors: ['Steve Jobs', '张小龙', 'Marty Cagan'],
    outputTitle: '需求构想',
    outputBody: (d, t) => `## 🎯 产品需求（${d}）\n- 核心目标：${t}\n- 验收标准：用户体验极简直观，闭环可验证。`,
  },
  design: {
    label: '设计',
    building: '美学圣殿',
    directors: ['Jony Ive', 'Dieter Rams', 'Don Norman'],
    outputTitle: '交互设计稿',
    outputBody: (d, t) => `## 🎨 设计方案（${d}）\n- 视觉基调：为「${t}」输出夜间微缩沙盘风格与低认知负担交互稿。`,
  },
  dev: {
    label: '开发',
    building: '黑客工坊',
    directors: ['Linus Torvalds', 'Jeff Dean', 'John Carmack'],
    outputTitle: '代码实现',
    outputBody: (d, t) => `## ⚙️ 代码实现（${d}）\n- 已完成「${t}」核心模块编码、类型检查与关键路径优化。`,
  },
  qa: {
    label: '测试',
    building: '守望灯塔',
    directors: ['Kent Beck', 'Margaret Hamilton', 'Leslie Lamport'],
    outputTitle: '质量验收',
    outputBody: (d, t) => `## 🛡️ 质量验收（${d}）\n- 针对「${t}」完成边界用例回归与自动化门禁检查，结果：通过。`,
  },
  project: {
    label: '项目',
    building: '战略指挥塔',
    directors: ['Jeff Sutherland', 'Fred Brooks', 'Andy Grove'],
    outputTitle: '里程碑归档',
    outputBody: (d, t) => `## 👑 里程碑归档（${d}）\n- 「${t}」全链路交付完成，已沉淀至成品库。`,
  },
}

const DEMO_IDEAS = [
  '一键拖拽连接产线传送带',
  '夜间硅谷微缩沙盘光照优化',
  '实时队列拥堵告警与自动分流',
  '测试打回自动返工闭环',
  '多车间并发吞吐仪表盘',
  '伟人厂长 Prompt 风格切换',
]

function wsFromRoute(route: HttpRouteLike): string {
  const h = route.req?.headers?.['x-biu-workspace']
  if (typeof h === 'string' && h.trim()) return h.trim()
  if (Array.isArray(h) && h[0]?.trim()) return h[0].trim()
  return route.query?.get('workspaceId')?.trim() || route.url?.searchParams?.get('workspaceId')?.trim() || 'local'
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function pickDirector(stage: FactoryStage, seed: number): string {
  const list = STAGE_META[stage].directors
  return list[Math.abs(seed) % list.length]!
}

function createPresetState(): FactoryState {
  const buildings: FactoryBuilding[] = [
    { id: 'b-product', stage: 'product', name: '灵感穹顶', director: 'Steve Jobs', x: 140, y: 240, produced: 0, processed: 0, autoProduce: false },
    { id: 'b-design', stage: 'design', name: '美学圣殿', director: 'Jony Ive', x: 320, y: 150, produced: 0, processed: 0, autoProduce: false },
    { id: 'b-dev', stage: 'dev', name: '黑客工坊', director: 'Linus Torvalds', x: 520, y: 240, produced: 0, processed: 0, autoProduce: false },
    { id: 'b-qa', stage: 'qa', name: '守望灯塔', director: 'Kent Beck', x: 710, y: 160, produced: 0, processed: 0, autoProduce: false },
    { id: 'b-project', stage: 'project', name: '战略指挥塔', director: 'Jeff Sutherland', x: 890, y: 250, produced: 0, processed: 0, autoProduce: false },
  ]
  const links: FactoryLink[] = [
    { id: 'l-1', fromId: 'b-product', toId: 'b-design' },
    { id: 'l-2', fromId: 'b-design', toId: 'b-dev' },
    { id: 'l-3', fromId: 'b-dev', toId: 'b-qa' },
    { id: 'l-4', fromId: 'b-qa', toId: 'b-project' },
  ]
  return { buildings, links, walkers: [] }
}

function extractCreatedId(created: unknown): string | null {
  if (Array.isArray(created) && created[0] && typeof created[0] === 'object') {
    const first = created[0] as { id?: unknown; value?: { id?: unknown } }
    const id = first.value?.id ?? first.id
    return typeof id === 'string' && id ? id : null
  }
  if (created && typeof created === 'object') {
    const obj = created as {
      id?: unknown
      items?: Array<{ id?: unknown; value?: { id?: unknown } }>
      created?: Array<{ id?: unknown; value?: { id?: unknown } }>
      records?: Array<{ id?: unknown }>
    }
    const first = obj.items?.[0] ?? obj.created?.[0]
    const nested = first?.value?.id ?? first?.id ?? obj.records?.[0]?.id ?? obj.id
    return typeof nested === 'string' && nested ? nested : null
  }
  return null
}

async function readPageBody(db: DbLike | undefined, pageId: string): Promise<string> {
  if (!db || pageId.startsWith('local-page')) return ''
  const path = pageId.startsWith('/pages/') ? pageId : `/pages/${pageId}`
  try {
    if (db.content) {
      const raw = await db.content(path)
      if (typeof raw === 'string') return raw
      if (raw && typeof raw === 'object') {
        if (typeof raw.value === 'string') return raw.value
        if (typeof raw.content === 'string') return raw.content
      }
    }
    if (db.read) {
      const rec = await db.read(path)
      const val = (rec?.value as Record<string, unknown> | undefined) ?? rec
      if (val && typeof val.body === 'string') return val.body
      if (val && typeof val.content === 'string') return val.content
    }
  } catch {
    // ignore
  }
  return ''
}

async function createRealPage(db: DbLike | undefined, title: string, content: string): Promise<string> {
  if (!db?.create) return uid('local-page')
  try {
    const created = await db.create('/pages', [{ title }])
    const id = extractCreatedId(created)
    if (!id) return uid('local-page')
    if (db.writeContent) {
      await db.writeContent(`/pages/${id}`, content).catch(() => undefined)
    }
    return id
  } catch {
    return uid('local-page')
  }
}

async function appendRealPage(db: DbLike | undefined, pageId: string, section: string): Promise<string> {
  if (!db || pageId.startsWith('local-page')) return section
  const path = pageId.startsWith('/pages/') ? pageId : `/pages/${pageId}`
  try {
    const prev = await readPageBody(db, pageId)
    const next = prev ? `${prev}\n\n${section}` : section
    if (db.writeContent) {
      await db.writeContent(path, next).catch(() => undefined)
    }
    return next
  } catch {
    return section
  }
}

export function apply(ctx: HostContext) {
  const store = new Map<string, FactoryState>()
  const getState = (wsId: string): FactoryState => {
    let s = store.get(wsId)
    if (!s) {
      s = createPresetState()
      store.set(wsId, s)
    }
    return s
  }

  ctx.http.route('GET', '/api/code-factory/state', async (route) => {
    route.send(200, getState(wsFromRoute(route)))
  })

  ctx.http.route('POST', '/api/code-factory/preset', async (route) => {
    const wsId = wsFromRoute(route)
    const next = createPresetState()
    store.set(wsId, next)
    route.send(200, next)
  })

  ctx.http.route('POST', '/api/code-factory/buildings', async (route) => {
    const state = getState(wsFromRoute(route))
    const body = await route.json<{ id?: string; stage?: FactoryStage; x?: number; y?: number; autoProduce?: boolean; name?: string }>()
    if (body.id) {
      const target = state.buildings.find((b) => b.id === body.id)
      if (!target) return route.send(404, { error: 'building not found' })
      if (typeof body.x === 'number') target.x = Math.round(body.x)
      if (typeof body.y === 'number') target.y = Math.round(body.y)
      if (typeof body.autoProduce === 'boolean') target.autoProduce = body.autoProduce
      if (typeof body.name === 'string' && body.name.trim()) target.name = body.name.trim()
      return route.send(200, { building: target, state })
    }
    const stage: FactoryStage = body.stage && STAGE_META[body.stage] ? body.stage : 'dev'
    const meta = STAGE_META[stage]
    const building: FactoryBuilding = {
      id: uid(`b-${stage}`),
      stage,
      name: body.name?.trim() || meta.building,
      director: pickDirector(stage, state.buildings.length + Math.floor(Math.random() * 10)),
      x: Math.round(body.x ?? 260 + (state.buildings.length % 5) * 140),
      y: Math.round(body.y ?? 200 + Math.floor(state.buildings.length / 5) * 120),
      produced: 0,
      processed: 0,
      autoProduce: Boolean(body.autoProduce),
    }
    state.buildings.push(building)
    route.send(200, { building, state })
  })

  ctx.http.route('DELETE', '/api/code-factory/buildings', async (route) => {
    const state = getState(wsFromRoute(route))
    const body = await route.json<{ id: string }>()
    state.buildings = state.buildings.filter((b) => b.id !== body.id)
    state.links = state.links.filter((l) => l.fromId !== body.id && l.toId !== body.id)
    state.walkers = state.walkers.filter((w) => w.fromBuildingId !== body.id && w.toBuildingId !== body.id)
    route.send(200, { ok: true, state })
  })

  ctx.http.route('POST', '/api/code-factory/links', async (route) => {
    const state = getState(wsFromRoute(route))
    const body = await route.json<{ fromId: string; toId: string }>()
    if (!body.fromId || !body.toId || body.fromId === body.toId) {
      return route.send(400, { error: 'invalid link' })
    }
    const idx = state.links.findIndex((l) => l.fromId === body.fromId && l.toId === body.toId)
    if (idx >= 0) {
      state.links.splice(idx, 1)
      return route.send(200, { action: 'removed', state })
    }
    const link: FactoryLink = { id: uid('l'), fromId: body.fromId, toId: body.toId }
    state.links.push(link)
    route.send(200, { action: 'created', link, state })
  })

  ctx.http.route('POST', '/api/code-factory/produce', async (route) => {
    const state = getState(wsFromRoute(route))
    const body = await route.json<{ buildingId: string; title?: string }>()
    const b = state.buildings.find((item) => item.id === body.buildingId)
    if (!b) return route.send(404, { error: 'building not found' })
    const meta = STAGE_META[b.stage]
    const idea = body.title?.trim() || `${DEMO_IDEAS[(b.produced + state.walkers.length) % DEMO_IDEAS.length]} #${state.walkers.length + 1}`
    const initialContent = meta.outputBody(b.director, idea)
    const pageId = await createRealPage(ctx.database, idea, initialContent)
    const outLinks = state.links.filter((l) => l.fromId === b.id)
    const nextLink = outLinks.length > 0 ? outLinks[b.produced % outLinks.length] : null
    const now = Date.now()
    const walker: PageWalker = {
      id: uid('w'),
      pageId,
      title: idea,
      stage: b.stage,
      fromBuildingId: b.id,
      toBuildingId: nextLink ? nextLink.toId : null,
      status: nextLink ? 'walking' : 'done',
      contentPreview: initialContent,
      history: [{
        buildingId: b.id,
        buildingName: b.name,
        director: b.director,
        stage: b.stage,
        action: 'produced',
        note: `由 ${b.name}（${b.director}）产出 ${meta.outputTitle}`,
        at: now,
      }],
      createdAt: now,
      updatedAt: now,
    }
    b.produced += 1
    state.walkers.push(walker)
    if (state.walkers.length > 40) state.walkers = state.walkers.slice(-40)
    route.send(200, { walker, state })
  })

  ctx.http.route('POST', '/api/code-factory/advance', async (route) => {
    const state = getState(wsFromRoute(route))
    const body = await route.json<{ walkerId: string; action?: 'pass' | 'reject' }>()
    const walker = state.walkers.find((w) => w.id === body.walkerId)
    if (!walker) return route.send(404, { error: 'walker not found' })
    const target = state.buildings.find((b) => b.id === walker.toBuildingId)
    if (!target) {
      walker.status = 'done'
      return route.send(200, { walker, state })
    }
    const now = Date.now()
    if (body.action === 'reject') {
      const rejectNote = `## 🔁 质检打回（${target.director}）\n- 在「${target.name}」验收未通过，已退回上游返工。`
      walker.contentPreview = await appendRealPage(ctx.database, walker.pageId, rejectNote)
      const prevBuildingId = walker.fromBuildingId
      walker.fromBuildingId = target.id
      walker.toBuildingId = prevBuildingId
      walker.status = 'rejected'
      walker.updatedAt = now
      walker.history.push({
        buildingId: target.id,
        buildingName: target.name,
        director: target.director,
        stage: target.stage,
        action: 'rejected',
        note: `${target.name}（${target.director}）打回上游返工`,
        at: now,
      })
      return route.send(200, { walker, state })
    }

    const meta = STAGE_META[target.stage]
    const section = meta.outputBody(target.director, walker.title)
    walker.contentPreview = await appendRealPage(ctx.database, walker.pageId, section)
    walker.stage = target.stage
    target.processed += 1
    const outLinks = state.links.filter((l) => l.fromId === target.id)
    const nextLink = outLinks.length > 0 ? outLinks[target.processed % outLinks.length] : null
    walker.fromBuildingId = target.id
    walker.toBuildingId = nextLink ? nextLink.toId : null
    walker.status = nextLink ? 'walking' : 'done'
    walker.updatedAt = now
    walker.history.push({
      buildingId: target.id,
      buildingName: target.name,
      director: target.director,
      stage: target.stage,
      action: nextLink ? 'processed' : 'archived',
      note: nextLink
        ? `${target.name}（${target.director}）加工为「${meta.outputTitle}」`
        : `${target.name}（${target.director}）终态归档入库`,
      at: now,
    })
    route.send(200, { walker, state })
  })

  ctx.http.route('GET', '/api/code-factory/page', async (route) => {
    const pageId = route.query?.get('pageId') || route.url?.searchParams?.get('pageId') || ''
    const content = await readPageBody(ctx.database, pageId)
    route.send(200, { pageId, content: content || null })
  })
}
