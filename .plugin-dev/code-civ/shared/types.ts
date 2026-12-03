/** 《文明：代码》（code-civ）前后端共享契约：5 张 BIU 原生超标签模板、研发知识图谱、六边形沙盘快照与配置定义。 */

export type AutomationMode = 'manual' | 'semi-auto' | 'auto'

export type CivUnitRole = 'scout' | 'builder' | 'fixer' | 'qa' | 'chronicler'

export type RdNodeKind = 'domain' | 'milestone' | 'work_item' | 'incident' | 'quality_gate'

export type RdEdgeKind =
  | 'belongs_to'
  | 'contributes_to'
  | 'blocks'
  | 'triggered_by'
  | 'verified_by'

export type RdStage = 'backlog' | 'active' | 'verifying' | 'done' | 'blocked'

export type RdPriority = 'P0' | 'P1' | 'P2'

export type DistrictColorKey = 'cobalt' | 'emerald' | 'ochre' | 'plum'

export type WonderStyleKey = 'obelisk' | 'temple' | 'lighthouse'

export type BuildingStyleKey = 'academy' | 'workshop' | 'tower' | 'dome' | 'fortress'

export type TileColorKey =
  | 'default'
  | 'grass'
  | 'wheat'
  | 'forest'
  | 'sand'
  | 'slate'
  | 'terracotta'
  | 'snow'
  | 'obsidian'

export type CivEraId = 'pioneer' | 'classical' | 'industrial' | 'automation' | 'cybernetic'

export type HexBiome =
  | 'capital'
  | 'plains'
  | 'hills'
  | 'forest'
  | 'coast'
  | 'ocean'
  | 'fog'
  | 'volcanic'

export type HexFogState = 'unexplored' | 'discovered' | 'visible'

/** Pointy-top 六边形轴坐标（Axial Coordinates） */
export type HexCoord = { q: number; r: number }

export const HEX_DIRECTIONS: readonly HexCoord[] = [
  { q: 1, r: 0 },
  { q: 1, r: -1 },
  { q: 0, r: -1 },
  { q: -1, r: 0 },
  { q: -1, r: 1 },
  { q: 0, r: 1 },
] as const

export function hexKey(c: HexCoord): string {
  return `${c.q},${c.r}`
}

export function hexDistance(a: HexCoord, b: HexCoord): number {
  const dq = a.q - b.q
  const dr = a.r - b.r
  return (Math.abs(dq) + Math.abs(dq + dr) + Math.abs(dr)) / 2
}

export function hexNeighbors(c: HexCoord): HexCoord[] {
  return HEX_DIRECTIONS.map((d) => ({ q: c.q + d.q, r: c.r + d.r }))
}

/** 城区视觉色系（简化版文明 6 古典低饱和双色国界线） */
export const DISTRICT_PALETTE: Record<
  DistrictColorKey,
  { label: string; borderOuter: string; borderInner: string; badge: string; roof: string }
> = {
  cobalt: {
    label: '钴蓝',
    borderOuter: '#1c4476',
    borderInner: '#3b79c4',
    badge: '#3b82f6',
    roof: '#3f6ea6',
  },
  emerald: {
    label: '翠绿',
    borderOuter: '#1d5839',
    borderInner: '#3b9664',
    badge: '#10b981',
    roof: '#3f8a5e',
  },
  ochre: {
    label: '赭金',
    borderOuter: '#7c5c20',
    borderInner: '#c89e43',
    badge: '#d97706',
    roof: '#c67a42',
  },
  plum: {
    label: '紫岩',
    borderOuter: '#4c3266',
    borderInner: '#8a62b2',
    badge: '#8b5cf6',
    roof: '#77569c',
  },
}

export const DISTRICT_COLOR_BY_LABEL: Record<string, DistrictColorKey> = {
  钴蓝: 'cobalt',
  翠绿: 'emerald',
  赭金: 'ochre',
  紫岩: 'plum',
  cobalt: 'cobalt',
  emerald: 'emerald',
  ochre: 'ochre',
  plum: 'plum',
}

export const WONDER_STYLE_BY_LABEL: Record<string, WonderStyleKey> = {
  尖碑: 'obelisk',
  圣殿: 'temple',
  灯塔: 'lighthouse',
  obelisk: 'obelisk',
  temple: 'temple',
  lighthouse: 'lighthouse',
}

export const BUILDING_STYLE_META: Record<BuildingStyleKey, { label: string }> = {
  academy: { label: '学院' },
  workshop: { label: '工坊' },
  tower: { label: '塔楼' },
  dome: { label: '穹顶' },
  fortress: { label: '堡垒' },
}

export const BUILDING_STYLE_LABELS = ['学院', '工坊', '塔楼', '穹顶', '堡垒'] as const

export const BUILDING_STYLE_BY_LABEL: Record<string, BuildingStyleKey> = {
  学院: 'academy',
  工坊: 'workshop',
  塔楼: 'tower',
  穹顶: 'dome',
  堡垒: 'fortress',
  academy: 'academy',
  workshop: 'workshop',
  tower: 'tower',
  dome: 'dome',
  fortress: 'fortress',
}

export const TILE_COLOR_PALETTE: Record<TileColorKey, { label: string; hex: string }> = {
  default: { label: '默认', hex: '' },
  grass: { label: '青草', hex: '#94A856' },
  wheat: { label: '麦金', hex: '#D8B65A' },
  forest: { label: '森林', hex: '#6E8845' },
  sand: { label: '沙丘', hex: '#DEC493' },
  slate: { label: '石青', hex: '#6E8EA3' },
  terracotta: { label: '赭岩', hex: '#B97856' },
  snow: { label: '雪原', hex: '#DCE1E4' },
  obsidian: { label: '熔岩', hex: '#6F6158' },
}

export const TILE_COLOR_LABELS = ['默认', '青草', '麦金', '森林', '沙丘', '石青', '赭岩', '雪原', '熔岩'] as const

export const TILE_COLOR_BY_LABEL: Record<string, TileColorKey> = {
  默认: 'default',
  青草: 'grass',
  麦金: 'wheat',
  森林: 'forest',
  沙丘: 'sand',
  石青: 'slate',
  赭岩: 'terracotta',
  雪原: 'snow',
  熔岩: 'obsidian',
  default: 'default',
  grass: 'grass',
  wheat: 'wheat',
  forest: 'forest',
  sand: 'sand',
  slate: 'slate',
  terracotta: 'terracotta',
  snow: 'snow',
  obsidian: 'obsidian',
}

export const CIV_TAG_IDS = {
  domain: 'civ-domain',
  milestone: 'civ-milestone',
  work_item: 'civ-work',
  incident: 'civ-incident',
  quality_gate: 'civ-gate',
} as const

export type CivTagFieldSpec = {
  key: string
  label?: string
  type: 'string' | 'number' | 'boolean' | 'select' | 'multi-select' | 'datetime' | 'url' | 'person' | 'ref' | 'multi-ref'
  enum?: string[]
  collection?: string
  example?: unknown
  description?: string
}

export type CivTagTemplate = {
  slot: RdNodeKind
  id: string
  title: string
  description: string
  fields: CivTagFieldSpec[]
}

export const DEFAULT_WORK_STATES = {
  backlog: '待规划',
  active: '开发中',
  verifying: '待验收',
  done: '已交付',
} as const

export const DEFAULT_INCIDENT_STATES = {
  backlog: '待排查',
  active: '修复中',
  verifying: '待验收',
  done: '已解决',
} as const

export const DEFAULT_MILESTONE_STATES = {
  backlog: '规划中',
  active: '进行中',
  done: '已完成',
} as const

/** 5 张 BIU 原生超标签模板（完全基于原生 Page + ref / multi-ref / person 建图） */
export const CIV_TAG_TEMPLATES: CivTagTemplate[] = [
  {
    slot: 'domain',
    id: CIV_TAG_IDS.domain,
    title: '模块',
    description: '研发图谱超标签 — 业务模块/子系统，在六边形地图上聚合成独立区域。',
    fields: [
      { key: '代码目录', type: 'string', example: 'packages/core-renderer' },
      { key: '城区色系', label: '模块色系', type: 'select', enum: ['钴蓝', '翠绿', '赭金', '紫岩'], example: '钴蓝' },
      { key: '建筑样式', type: 'select', enum: ['学院', '工坊', '塔楼', '穹顶', '堡垒'], example: '学院' },
      { key: '地块颜色', type: 'select', enum: ['默认', '青草', '麦金', '森林', '沙丘', '石青', '赭岩', '雪原', '熔岩'], example: '默认' },
      { key: '负责人', type: 'person' },
    ],
  },
  {
    slot: 'milestone',
    id: CIV_TAG_IDS.milestone,
    title: '里程碑',
    description: '研发图谱超标签 — 版本目标与里程碑，自动聚合关联需求的交付进度。',
    fields: [
      { key: '状态', type: 'select', enum: ['规划中', '进行中', '已完成'], example: '进行中' },
      { key: '目标日期', type: 'datetime' },
      { key: '奇观形态', label: '地标样式', type: 'select', enum: ['尖碑', '圣殿', '灯塔'], example: '尖碑' },
      { key: '地块颜色', type: 'select', enum: ['默认', '青草', '麦金', '森林', '沙丘', '石青', '赭岩', '雪原', '熔岩'], example: '默认' },
    ],
  },
  {
    slot: 'work_item',
    id: CIV_TAG_IDS.work_item,
    title: '需求',
    description: '研发图谱超标签 — 研发需求与任务，跟踪规划、开发、验收与交付状态。',
    fields: [
      { key: '状态', type: 'select', enum: ['待规划', '开发中', '待验收', '已交付'], example: '待规划' },
      { key: '优先级', type: 'select', enum: ['P0', 'P1', 'P2'], example: 'P1' },
      { key: '所属模块', type: 'ref', collection: '/pages', description: '关联 #模块 Page recordId' },
      { key: '关联里程碑', type: 'ref', collection: '/pages', description: '关联 #里程碑 Page recordId' },
      { key: '前置阻塞', type: 'multi-ref', collection: '/pages', description: '阻塞本需求的前置 #缺陷 或 #需求 recordId 列表' },
      { key: '验收门禁', type: 'multi-ref', collection: '/pages', description: '交付前需通过的 #门禁 recordId 列表' },
      { key: '负责单位', label: '负责人', type: 'person' },
      { key: '关联会话', type: 'string' },
      { key: '进度', type: 'number', example: 0 },
      { key: '建筑样式', type: 'select', enum: ['学院', '工坊', '塔楼', '穹顶', '堡垒'], example: '学院' },
      { key: '地块颜色', type: 'select', enum: ['默认', '青草', '麦金', '森林', '沙丘', '石青', '赭岩', '雪原', '熔岩'], example: '默认' },
    ],
  },
  {
    slot: 'incident',
    id: CIV_TAG_IDS.incident,
    title: '缺陷',
    description: '研发图谱超标签 — 线上/测试缺陷与故障，可关联触发门禁与被阻塞的下游需求。',
    fields: [
      { key: '状态', type: 'select', enum: ['待排查', '修复中', '待验收', '已解决'], example: '待排查' },
      { key: '严重度', type: 'select', enum: ['P0', 'P1', 'P2'], example: 'P1' },
      { key: '所属模块', type: 'ref', collection: '/pages', description: '关联 #模块 Page recordId' },
      { key: '触发来源', type: 'ref', collection: '/pages', description: '触发该缺陷的 #门禁 或 #需求 recordId' },
      { key: '阻塞目标', type: 'multi-ref', collection: '/pages', description: '被本缺陷阻塞的 #需求 或 #里程碑 recordId 列表' },
      { key: '验收门禁', type: 'multi-ref', collection: '/pages', description: '修复后需复测的 #门禁 recordId 列表' },
      { key: '负责单位', label: '负责人', type: 'person' },
      { key: '关联会话', type: 'string' },
      { key: '重试次数', type: 'number', example: 0 },
      { key: '失败摘要', type: 'string' },
      { key: '建筑样式', type: 'select', enum: ['学院', '工坊', '塔楼', '穹顶', '堡垒'], example: '堡垒' },
      { key: '地块颜色', type: 'select', enum: ['默认', '青草', '麦金', '森林', '沙丘', '石青', '赭岩', '雪原', '熔岩'], example: '默认' },
    ],
  },
  {
    slot: 'quality_gate',
    id: CIV_TAG_IDS.quality_gate,
    title: '门禁',
    description: '研发图谱超标签 — 单测、类型检查或性能压测门禁，自动采集指标并守护模块质量。',
    fields: [
      { key: '所属模块', type: 'ref', collection: '/pages', description: '守护的 #模块 Page recordId' },
      { key: '指标名', type: 'string', example: '耗时(ms)' },
      { key: '执行命令', type: 'string', example: 'npm test' },
      { key: '基线值', type: 'number', example: 1000 },
      { key: '最新值', type: 'number', example: 0 },
      { key: '阈值', type: 'number', example: 1500 },
      { key: '是否达标', type: 'boolean', example: true },
      { key: '上次运行', type: 'datetime' },
      { key: '建筑样式', type: 'select', enum: ['学院', '工坊', '塔楼', '穹顶', '堡垒'], example: '塔楼' },
      { key: '地块颜色', type: 'select', enum: ['默认', '青草', '麦金', '森林', '沙丘', '石青', '赭岩', '雪原', '熔岩'], example: '默认' },
    ],
  },
]

export const CIV_UNIT_ROLE_META: Record<
  CivUnitRole,
  { label: string; shortLabel: string; emoji: string; accent: string; blurb: string; defaultPrompt: string }
> = {
  scout: {
    label: '巡检 Agent',
    shortLabel: '巡检',
    emoji: '🔭',
    accent: '#4a8b6f',
    blurb: '扫描代码库、未闭环页面与门禁基线，发现真实问题自动创建 #缺陷 或 #需求。',
    defaultPrompt: [
      '你是研发沙盘的「巡检 Agent（Scout）」。',
      '绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '请检查仓库近期改动、未闭环页面与门禁指标，若发现真实缺陷或待办：',
      '1. 在 {{defaultCollection}} 创建或更新 Page，贴上标签 {{incidentTagId}}（状态={{incidentBacklog}}，严重度=P0/P1/P2，失败摘要写清线索，并尽量填写 所属模块 ref）。',
      '2. 若一切健康，简短回报巡检结果即可，不编造问题。',
    ].join('\n'),
  },
  builder: {
    label: '开发 Agent',
    shortLabel: '开发',
    emoji: '🏗️',
    accent: '#3b79c4',
    blurb: '推进 #需求 开发，编写实现与单测并流转至待验收。',
    defaultPrompt: [
      '你是研发沙盘的「开发 Agent（Builder）」。',
      '绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '目标需求：{{path}}（标题：{{title}}，所属模块：{{domainTitle}}，关联里程碑：{{milestoneTitle}}）。',
      '补充上下文与关联门禁：{{context}}',
      '完成后使用 db_update 将标签 {{tagId}} 的「状态」更新为「{{nextStatus}}」，「进度」更新为 0.85，并在正文补充实现与验证说明。',
    ].join('\n'),
  },
  fixer: {
    label: '修复 Agent',
    shortLabel: '修复',
    emoji: '⚔️',
    accent: '#b94038',
    blurb: '定位并修复 #缺陷，优先解除阻塞下游需求的 P0 故障。',
    defaultPrompt: [
      '你是研发沙盘的「修复 Agent（Fixer）」。',
      '绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '目标缺陷：{{path}}（标题：{{title}}，严重度：{{priority}}，重试次数：{{retry}}）。',
      '补充上下文（触发来源/阻塞下游/关联门禁）：{{context}}',
      '定位根因并修复后，使用 db_update 将标签 {{tagId}} 的「状态」更新为「{{nextStatus}}」，并在正文写明修复证据。',
    ].join('\n'),
  },
  qa: {
    label: 'QA Agent',
    shortLabel: '验收',
    emoji: '🛡️',
    accent: '#c89e43',
    blurb: '执行 #门禁 校验，对「待验收」的需求和缺陷进行回归测试与验证，通过交付、不通过打回。',
    defaultPrompt: [
      '你是研发沙盘的「QA Agent（QA）」。',
      '绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '验收目标：{{path}}（标题：{{title}}）。',
      '关联门禁与上下文：{{context}}',
      '请先核验改动并执行相关测试（如有关联门禁可调用 civ_run_gate）。通过则将「状态」更新为「{{passStatus}}」；不通过则改回「{{failStatus}}」并递增「重试次数」、写明「失败摘要」。',
    ].join('\n'),
  },
  chronicler: {
    label: '复盘 Agent',
    shortLabel: '复盘',
    emoji: '📜',
    accent: '#7f5ca8',
    blurb: '在需求交付或里程碑完成后沉淀技术复盘与 ADR 决策文档。',
    defaultPrompt: [
      '你是研发沙盘的「复盘 Agent（Chronicler）」。',
      '绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '目标记录 {{path}}（标题：{{title}}）已达成闭环。',
      '请读取该记录与关联节点内容，在 {{defaultCollection}} 写入一份简洁的「研发复盘 / ADR」，沉淀根因、设计取舍与门禁基线变化。',
    ].join('\n'),
  },
}

export const CIV_ROLES: readonly CivUnitRole[] = ['scout', 'builder', 'fixer', 'qa', 'chronicler'] as const

export type CivPlacedUnit = {
  agentId: string
  role: CivUnitRole
  coord: HexCoord
  /** 可选：关联的 25 位伟人造型与 Prompt 基因 ID（如 'steve-jobs' / 'linus-torvalds'） */
  personaId?: string
}

/** 1:1 职业 ↔ 建筑样式视觉母题映射 */
export const ROLE_BUILDING_STYLE: Record<CivUnitRole, BuildingStyleKey> = {
  builder: 'workshop',
  fixer: 'fortress',
  qa: 'tower',
  scout: 'dome',
  chronicler: 'academy',
}

export const BUILDING_STYLE_ROLE: Record<BuildingStyleKey, CivUnitRole> = {
  workshop: 'builder',
  fortress: 'fixer',
  tower: 'qa',
  dome: 'scout',
  academy: 'chronicler',
}

export const ROLE_MOTIF_COLOR: Record<CivUnitRole, { primary: string; light: string; glow: string }> = {
  builder: { primary: '#2E629C', light: '#3B82F6', glow: '#78B0F0' },
  fixer: { primary: '#E06D53', light: '#EE866E', glow: '#F7A994' },
  qa: { primary: '#2C557E', light: '#3BA676', glow: '#6CE0A4' },
  scout: { primary: '#D7DDE2', light: '#E5BE5C', glow: '#F6DE8D' },
  chronicler: { primary: '#684592', light: '#8B5CF6', glow: '#B28AE3' },
}

export type CivUnitBinding = {
  role: CivUnitRole
  agentId: string
  enabled: boolean
  prompt: string
}

export type CivConfig = {
  v: 1
  mode: AutomationMode
  project: {
    name: string
    cwd: string
    defaultCollection: string
  }
  tags: {
    domainTagId: string
    milestoneTagId: string
    workTagId: string
    incidentTagId: string
    gateTagId: string
  }
  units: Record<CivUnitRole, CivUnitBinding>
  safety: {
    maxRetries: number
    recordCooldownSec: number
    maxConcurrent: number
  }
  /** 可选：持久化节点坐标覆盖（确保刷新与手动微调后布局稳定） */
  pinnedCoords?: Record<string, HexCoord>
  /** 已放置在沙盘上的真实 BIU Agent 单位（初始为空，完全自由创建与放置） */
  placedUnits?: CivPlacedUnit[]
}

export function createDefaultCivConfig(): CivConfig {
  return {
    v: 1,
    mode: 'semi-auto',
    project: {
      name: '',
      cwd: '',
      defaultCollection: '/pages',
    },
    tags: {
      domainTagId: CIV_TAG_IDS.domain,
      milestoneTagId: CIV_TAG_IDS.milestone,
      workTagId: CIV_TAG_IDS.work_item,
      incidentTagId: CIV_TAG_IDS.incident,
      gateTagId: CIV_TAG_IDS.quality_gate,
    },
    units: {
      scout: { role: 'scout', agentId: '', enabled: true, prompt: CIV_UNIT_ROLE_META.scout.defaultPrompt },
      builder: { role: 'builder', agentId: '', enabled: true, prompt: CIV_UNIT_ROLE_META.builder.defaultPrompt },
      fixer: { role: 'fixer', agentId: '', enabled: true, prompt: CIV_UNIT_ROLE_META.fixer.defaultPrompt },
      qa: { role: 'qa', agentId: '', enabled: true, prompt: CIV_UNIT_ROLE_META.qa.defaultPrompt },
      chronicler: {
        role: 'chronicler',
        agentId: '',
        enabled: true,
        prompt: CIV_UNIT_ROLE_META.chronicler.defaultPrompt,
      },
    },
    safety: {
      maxRetries: 3,
      recordCooldownSec: 180,
      maxConcurrent: 2,
    },
    pinnedCoords: {},
    placedUnits: [],
  }
}

export type GateTrend = 'up' | 'down' | 'flat'

export type QualityGateTelemetry = {
  metric: string
  command: string
  baseline: number | null
  latest: number | null
  threshold: number | null
  passed: boolean | null
  lastRunAt: number | null
  history: number[]
  trend: GateTrend
}

export type RdNode = {
  /** BIU record path，唯一稳定主键（如 /pages/abc123） */
  id: string
  recordId: string
  collection: string
  tagId: string
  kind: RdNodeKind
  title: string
  stage: RdStage
  statusText: string
  priority: RdPriority
  progress: number
  retries: number
  fused: boolean
  busy: boolean
  assignee?: string
  sessionId?: string
  failureSummary?: string
  /** 仅 domain 节点 */
  codeDir?: string
  districtColor?: DistrictColorKey
  /** 仅 milestone 节点 */
  wonderStyle?: WonderStyleKey
  targetDate?: string
  /** 可选：自定义建筑样式与地块颜色（同步至超标签属性） */
  buildingStyle?: BuildingStyleKey
  tileColor?: TileColorKey
  /** 关系冗余索引（recordId 或 nodeId，由 graph.ts 统一归一化为 nodeId） */
  domainId?: string
  milestoneId?: string
  triggeredById?: string
  blockedByIds: string[]
  blockingIds: string[]
  gateIds: string[]
  /** 仅 quality_gate 节点 */
  gate?: QualityGateTelemetry
}

export type RdEdge = {
  id: string
  kind: RdEdgeKind
  fromId: string
  toId: string
}

export type CivDistrictSummary = {
  id: string
  recordId: string
  title: string
  codeDir?: string
  color: DistrictColorKey
  center: HexCoord
  nodeCount: number
  activeIncidents: number
  doneCount: number
  shielded: boolean
}

export type CivHexTile = {
  coord: HexCoord
  biome: HexBiome
  fog: HexFogState
  elevation: number
  domainId?: string
  districtColor?: DistrictColorKey
  nodeId?: string
  adjacency: {
    shielded: boolean
    threatenedBy: string[]
    blockedBy: string[]
    bonusScore: number
  }
}

export type CivUnitTelemetry = {
  toolName?: string
  stepSummary?: string
  startedAt: number
  elapsedSec?: number
}

export type CivUnit = {
  unitId: string
  role: CivUnitRole
  agentId?: string
  personaId?: string
  title: string
  coord: HexCoord
  path: HexCoord[]
  targetNodeId?: string
  state: 'idle' | 'moving' | 'working'
  telemetry?: CivUnitTelemetry
}

export type CivMetrics = {
  era: CivEraId
  eraLabel: string
  turn: number
  science: number
  production: number
  stability: number
  goldenAge: boolean
  activeWonder?: {
    milestoneId: string
    title: string
    progress: number
    doneCount: number
    totalCount: number
  }
}

export type CivTurnActionCategory =
  | 'unblock'
  | 'defend_gate'
  | 'reset_fuse'
  | 'fix_incident'
  | 'verify'
  | 'build'
  | 'complete_wonder'
  | 'scout'

export type CivTurnAction = {
  id: string
  nodeId?: string
  coord: HexCoord
  urgency: number
  category: CivTurnActionCategory
  title: string
  reason: string
  ctaLabel: string
  dispatch: CivDispatchRequest
}

export type CivLogEntry = {
  id: string
  at: number
  tone: 'info' | 'good' | 'warn' | 'bad'
  text: string
  sessionId?: string
}

export type CivAgentSummary = {
  id: string
  title: string
  busy: boolean
}

export type CivWorldSnapshot = {
  config: CivConfig
  graph: {
    nodes: RdNode[]
    edges: RdEdge[]
  }
  districts: CivDistrictSummary[]
  tiles: CivHexTile[]
  units: CivUnit[]
  metrics: CivMetrics
  turnQueue: CivTurnAction[]
  agents: CivAgentSummary[]
  collections: string[]
  logs: CivLogEntry[]
}

export type CivDispatchAction =
  | 'scout'
  | 'build'
  | 'fix'
  | 'verify'
  | 'run-gate'
  | 'chronicle'
  | 'reset-fuse'
  | 'next-turn'

export type CivDispatchRequest = {
  action: CivDispatchAction
  targetNodeId?: string
  role?: CivUnitRole
  agentId?: string
  spawnIncidentOnFail?: boolean
}

export type CivCreateNodeRequest = {
  kind: RdNodeKind
  collection?: string
  title: string
  content?: string
  values?: Record<string, unknown>
  /** 可选：指定节点落地的六边形轴坐标（自动写入 pinnedCoords） */
  coord?: HexCoord
}

export type CivUpdateNodeRequest = {
  nodeId: string
  values: Record<string, unknown>
}

export type CivDeleteNodeRequest = {
  nodeId: string
}

export type CivCreateUnitRequest = {
  role: CivUnitRole
  personaId?: string
  title?: string
  coord: HexCoord
  /** 可选：复用已有 BIU Agent ID 而非新建 */
  agentId?: string
}

export type CivMoveUnitRequest = {
  unitId?: string
  agentId?: string
  coord: HexCoord
}

export type CivDeleteUnitRequest = {
  unitId?: string
  agentId?: string
  /** 默认 true：同步删除对应原生 BIU Agent（等价于删源记录） */
  deleteAgent?: boolean
}

export type CivAttachPageRequest = {
  recordId: string
  collection?: string
  kind?: RdNodeKind
  buildingStyle?: BuildingStyleKey
  coord: HexCoord
}

export type CivPickablePage = {
  id: string
  recordId: string
  collection: string
  title: string
}
