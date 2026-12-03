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
  active: '建设中',
  done: '已落成',
} as const

/** 5 张 BIU 原生超标签模板（完全基于原生 Page + ref / multi-ref / person 建图） */
export const CIV_TAG_TEMPLATES: CivTagTemplate[] = [
  {
    slot: 'domain',
    id: CIV_TAG_IDS.domain,
    title: '模块',
    description: '文明：代码空间超标签 — 业务模块/子系统，投影为六边形地图上的独立城区（District）。',
    fields: [
      { key: '代码目录', type: 'string', example: 'packages/core-renderer' },
      { key: '城区色系', type: 'select', enum: ['钴蓝', '翠绿', '赭金', '紫岩'], example: '钴蓝' },
      { key: '负责人', type: 'person' },
    ],
  },
  {
    slot: 'milestone',
    id: CIV_TAG_IDS.milestone,
    title: '里程碑',
    description: '文明：代码空间超标签 — 版本目标/大需求，投影为聚合子任务进度的世界奇观（Wonder）。',
    fields: [
      { key: '状态', type: 'select', enum: ['规划中', '建设中', '已落成'], example: '建设中' },
      { key: '目标日期', type: 'datetime' },
      { key: '奇观形态', type: 'select', enum: ['尖碑', '圣殿', '灯塔'], example: '尖碑' },
    ],
  },
  {
    slot: 'work_item',
    id: CIV_TAG_IDS.work_item,
    title: '需求',
    description: '文明：代码空间超标签 — 研发需求与任务，投影为城区内的学院/工坊建筑。',
    fields: [
      { key: '状态', type: 'select', enum: ['待规划', '开发中', '待验收', '已交付'], example: '待规划' },
      { key: '优先级', type: 'select', enum: ['P0', 'P1', 'P2'], example: 'P1' },
      { key: '所属模块', type: 'ref', collection: '/pages', description: '关联 #模块 Page recordId' },
      { key: '关联里程碑', type: 'ref', collection: '/pages', description: '关联 #里程碑 Page recordId' },
      { key: '前置阻塞', type: 'multi-ref', collection: '/pages', description: '阻塞本需求的前置 #缺陷 或 #需求 recordId 列表' },
      { key: '验收门禁', type: 'multi-ref', collection: '/pages', description: '交付前需通过的 #门禁 recordId 列表' },
      { key: '负责单位', type: 'person' },
      { key: '关联会话', type: 'string' },
      { key: '进度', type: 'number', example: 0 },
    ],
  },
  {
    slot: 'incident',
    id: CIV_TAG_IDS.incident,
    title: '缺陷',
    description: '文明：代码空间超标签 — 线上/测试故障与 Bug，投影为侵蚀城区的蛮族营地灾害。',
    fields: [
      { key: '状态', type: 'select', enum: ['待排查', '修复中', '待验收', '已解决'], example: '待排查' },
      { key: '严重度', type: 'select', enum: ['P0', 'P1', 'P2'], example: 'P1' },
      { key: '所属模块', type: 'ref', collection: '/pages', description: '关联 #模块 Page recordId' },
      { key: '触发来源', type: 'ref', collection: '/pages', description: '触发该缺陷的 #门禁 或 #需求 recordId' },
      { key: '阻塞目标', type: 'multi-ref', collection: '/pages', description: '被本缺陷阻塞的 #需求 或 #里程碑 recordId 列表' },
      { key: '验收门禁', type: 'multi-ref', collection: '/pages', description: '修复后需复测的 #门禁 recordId 列表' },
      { key: '负责单位', type: 'person' },
      { key: '关联会话', type: 'string' },
      { key: '重试次数', type: 'number', example: 0 },
      { key: '失败摘要', type: 'string' },
    ],
  },
  {
    slot: 'quality_gate',
    id: CIV_TAG_IDS.quality_gate,
    title: '门禁',
    description: '文明：代码空间超标签 — 单测、类型检查或性能压测门禁，投影为守护城区的石砌城墙与瞭望塔。',
    fields: [
      { key: '所属模块', type: 'ref', collection: '/pages', description: '守护的 #模块 Page recordId' },
      { key: '指标名', type: 'string', example: '耗时(ms)' },
      { key: '执行命令', type: 'string', example: 'npm test' },
      { key: '基线值', type: 'number', example: 1000 },
      { key: '最新值', type: 'number', example: 0 },
      { key: '阈值', type: 'number', example: 1500 },
      { key: '是否达标', type: 'boolean', example: true },
      { key: '上次运行', type: 'datetime' },
    ],
  },
]

export const CIV_UNIT_ROLE_META: Record<
  CivUnitRole,
  { label: string; shortLabel: string; emoji: string; accent: string; blurb: string; defaultPrompt: string }
> = {
  scout: {
    label: '斥候',
    shortLabel: '探图',
    emoji: '🔭',
    accent: '#4a8b6f',
    blurb: '扫描代码库、日志与门禁基线，拨开战争迷雾，发现真实问题自动创建 #缺陷 或 #需求。',
    defaultPrompt: [
      '你是《文明：代码》的「斥候（Scout）」单位。',
      '绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '请检查仓库近期改动、未闭环页面与门禁指标，若发现真实缺陷或待办：',
      '1. 在 {{defaultCollection}} 创建或更新 Page，贴上标签 {{incidentTagId}}（状态={{incidentBacklog}}，严重度=P0/P1/P2，失败摘要写清线索，并尽量填写 所属模块 ref）。',
      '2. 若一切健康，简短回报巡检结果即可，不编造问题。',
    ].join('\n'),
  },
  builder: {
    label: '建造者',
    shortLabel: '构建',
    emoji: '🏗️',
    accent: '#3b79c4',
    blurb: '推进 #需求 区块建设，编写实现与单测并推进至待验收。',
    defaultPrompt: [
      '你是《文明：代码》的「建造者（Builder）」单位。',
      '绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '目标需求：{{path}}（标题：{{title}}，所属模块：{{domainTitle}}，关联奇观：{{milestoneTitle}}）。',
      '补充上下文与关联门禁：{{context}}',
      '完成后使用 db_update 将标签 {{tagId}} 的「状态」更新为「{{nextStatus}}」，「进度」更新为 0.85，并在正文补充实现与验证说明。',
    ].join('\n'),
  },
  fixer: {
    label: '消防官',
    shortLabel: '解阻',
    emoji: '⚔️',
    accent: '#b94038',
    blurb: '清剿蛮族营地（#缺陷），优先解除阻塞下游需求的 P0 故障并恢复城区稳定度。',
    defaultPrompt: [
      '你是《文明：代码》的「消防官（Fixer）」单位。',
      '绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '目标缺陷：{{path}}（标题：{{title}}，严重度：{{priority}}，重试次数：{{retry}}）。',
      '补充上下文（触发来源/阻塞下游/关联门禁）：{{context}}',
      '定位根因并修复后，使用 db_update 将标签 {{tagId}} 的「状态」更新为「{{nextStatus}}」，并在正文写明修复证据。',
    ].join('\n'),
  },
  qa: {
    label: '质检官',
    shortLabel: '验收',
    emoji: '🛡️',
    accent: '#c89e43',
    blurb: '守卫城墙门禁（#门禁），对「待验收」的需求和缺陷执行回归测试与压测，通过交付、不通过打回。',
    defaultPrompt: [
      '你是《文明：代码》的「质检官（QA）」单位。',
      '绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '验收目标：{{path}}（标题：{{title}}）。',
      '关联门禁与上下文：{{context}}',
      '请先核验改动并执行相关测试（如有关联门禁可调用 civ_run_gate）。通过则将「状态」更新为「{{passStatus}}」；不通过则改回「{{failStatus}}」并递增「重试次数」、写明「失败摘要」。',
    ].join('\n'),
  },
  chronicler: {
    label: '史官',
    shortLabel: '复盘',
    emoji: '📜',
    accent: '#7f5ca8',
    blurb: '在需求交付或里程碑奇观落成后沉淀架构复盘与 ADR 文档，提升帝国科技产出。',
    defaultPrompt: [
      '你是《文明：代码》的「史官（Chronicler）」单位。',
      '绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '目标记录 {{path}}（标题：{{title}}）已达成闭环。',
      '请读取该记录与关联节点内容，在 {{defaultCollection}} 写入一份简洁的「文明纪事 / 研发复盘」，沉淀根因、设计取舍与门禁基线变化。',
    ].join('\n'),
  },
}

export const CIV_ROLES: readonly CivUnitRole[] = ['scout', 'builder', 'fixer', 'qa', 'chronicler'] as const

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
}

export type CivUpdateNodeRequest = {
  nodeId: string
  values: Record<string, unknown>
}
