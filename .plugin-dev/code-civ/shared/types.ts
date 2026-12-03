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

export type BuildingStyleKey = 'dome' | 'workshop' | 'tower' | 'academy' | 'fortress'

/** 三大核心基地建筑样式（唯一主展示集合：产品基地 / 研发基地 / 测试基地） */
export type BaseBuildingStyleKey = 'dome' | 'workshop' | 'tower'

export const CIV_BASE_STYLES: readonly BaseBuildingStyleKey[] = ['dome', 'workshop', 'tower'] as const
export const CIV_BASE_KINDS: readonly RdNodeKind[] = ['domain', 'work_item', 'quality_gate'] as const
export const CIV_BASE_ROLES: readonly CivUnitRole[] = ['scout', 'builder', 'qa'] as const

export type BaseBuildingSpec = {
  style: BaseBuildingStyleKey
  kind: RdNodeKind
  role: CivUnitRole
  name: string
  shortLabel: string
  tagLabel: string
  icon: string
  subtitle: string
  /** 1:1 强绑定专属色系 */
  color: string
  lightColor: string
  darkFill: string
  borderOuter: string
  roofColor: string
}

/** 建筑 ↔ 色彩 1:1 强绑定规范（琥珀金=产品基地，钴蓝=研发基地，青翠绿=测试基地；红色仅留给异常告警） */
export const CIV_BASE_BUILDINGS: Record<BaseBuildingStyleKey, BaseBuildingSpec> = {
  dome: {
    style: 'dome',
    kind: 'domain',
    role: 'scout',
    name: '产品基地',
    shortLabel: '产品',
    tagLabel: '#产品',
    icon: '🏛️',
    subtitle: '产品规划、PRD 与核心需求枢纽',
    color: '#F5B749',
    lightColor: '#FFE08A',
    darkFill: '#242019',
    borderOuter: '#7A591B',
    roofColor: '#E8A838',
  },
  workshop: {
    style: 'workshop',
    kind: 'work_item',
    role: 'builder',
    name: '研发基地',
    shortLabel: '研发',
    tagLabel: '#研发',
    icon: '⚙️',
    subtitle: '功能开发、架构实现与缺陷修复',
    color: '#4C8DFF',
    lightColor: '#8EC0FF',
    darkFill: '#172133',
    borderOuter: '#1E468A',
    roofColor: '#3B7DF5',
  },
  tower: {
    style: 'tower',
    kind: 'quality_gate',
    role: 'qa',
    name: '测试基地',
    shortLabel: '测试',
    tagLabel: '#测试',
    icon: '🛡️',
    subtitle: '自动化校验、质量门禁与回归验收',
    color: '#2DD4A0',
    lightColor: '#7EF2CC',
    darkFill: '#152722',
    borderOuter: '#176149',
    roofColor: '#22B889',
  },
}

/** 全图唯一警示色（仅用于阻塞 / 熔断 / 门禁失败等异常状态） */
export const CIV_ALERT_COLOR = {
  color: '#FF5468',
  lightColor: '#FF99A6',
  darkFill: '#2D1A1F',
  borderOuter: '#7D202C',
} as const

/** 将任意建筑样式或节点类型归一化到三大核心基地样式 */
export function resolveBaseBuildingStyle(
  style?: BuildingStyleKey,
  kind?: RdNodeKind,
): BaseBuildingStyleKey {
  if (style === 'dome' || style === 'academy') return 'dome'
  if (style === 'tower') return 'tower'
  if (style === 'workshop' || style === 'fortress') return 'workshop'
  if (kind === 'domain' || kind === 'milestone') return 'dome'
  if (kind === 'quality_gate') return 'tower'
  return 'workshop'
}

export function resolveBaseBuildingByRole(role: CivUnitRole): BaseBuildingSpec {
  if (role === 'scout' || role === 'chronicler') return CIV_BASE_BUILDINGS.dome
  if (role === 'qa') return CIV_BASE_BUILDINGS.tower
  return CIV_BASE_BUILDINGS.workshop
}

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
  dome: { label: '产品基地' },
  workshop: { label: '研发基地' },
  tower: { label: '测试基地' },
  academy: { label: '产品基地' },
  fortress: { label: '研发基地' },
}

export const BUILDING_STYLE_LABELS = ['产品基地', '研发基地', '测试基地'] as const

export const BUILDING_STYLE_BY_LABEL: Record<string, BuildingStyleKey> = {
  产品基地: 'dome',
  研发基地: 'workshop',
  测试基地: 'tower',
  // Legacy labels normalized cleanly onto the 3 bases
  穹顶: 'dome',
  学院: 'dome',
  工坊: 'workshop',
  堡垒: 'workshop',
  塔楼: 'tower',
  academy: 'dome',
  workshop: 'workshop',
  tower: 'tower',
  dome: 'dome',
  fortress: 'workshop',
}

export const TILE_COLOR_PALETTE: Record<TileColorKey, { label: string; hex: string }> = {
  default: { label: '默认', hex: '' },
  grass: { label: '青草', hex: '#94A856' },
  wheat: { label: '麦金', hex: '#D8B65A' },
  forest: { label: '森林', hex: '#6E8845' },
  sand: { label: '沙丘', hex: '#DEC493' },
  slate: { label: '岩灰', hex: '#6E8EA3' },
  terracotta: { label: '陶红', hex: '#B97856' },
  snow: { label: '雪白', hex: '#DCE1E4' },
  obsidian: { label: '黑曜', hex: '#6F6158' },
}

export const TILE_COLOR_LABELS = ['默认', '青草', '麦金', '森林', '沙丘', '岩灰', '陶红', '雪白', '黑曜'] as const

export const TILE_COLOR_BY_LABEL: Record<string, TileColorKey> = {
  默认: 'default',
  青草: 'grass',
  麦金: 'wheat',
  森林: 'forest',
  沙丘: 'sand',
  岩灰: 'slate',
  陶红: 'terracotta',
  雪白: 'snow',
  黑曜: 'obsidian',
  // Legacy tile color labels kept for backward compatibility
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
  defaultBuildingStyle: BuildingStyleKey
  fields: CivTagFieldSpec[]
}

export const CIV_COMMON_STATUS_ENUM = ['待开始', '进行中', '待验收', '已完成', '阻塞'] as const
export const CIV_PRIORITY_ENUM = ['P0', 'P1', 'P2'] as const

export const CIV_DEFAULT_BUILDING_STYLE_BY_KIND: Record<RdNodeKind, BuildingStyleKey> = {
  domain: 'dome',
  incident: 'workshop',
  work_item: 'workshop',
  quality_gate: 'tower',
  milestone: 'dome',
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

function makeCommonTagFields(defaultStyleLabel: (typeof BUILDING_STYLE_LABELS)[number]): CivTagFieldSpec[] {
  return [
    { key: '状态', type: 'select', enum: [...CIV_COMMON_STATUS_ENUM], example: '待开始' },
    { key: '优先级', type: 'select', enum: [...CIV_PRIORITY_ENUM], example: 'P1' },
    { key: '负责小人', type: 'person', description: '当前指派的 BIU Agent 名称 / ID' },
    { key: '关联会话', type: 'string', description: 'Agent 执行会话 ID（一键跳转围观）' },
    { key: '地块颜色', type: 'select', enum: [...TILE_COLOR_LABELS], example: '默认' },
    { key: '前置依赖', type: 'multi-ref', collection: '/pages', description: '依赖的前置 Page（沙盘自动绘出依赖连线）' },
    { key: '建筑样式', type: 'select', enum: [...BUILDING_STYLE_LABELS], example: defaultStyleLabel },
  ]
}

/** 5 张全新 BIU 原生超标签模板（#产品 · #设计 · #开发 · #测试 · #项目，完全基于原生 Page + ref / multi-ref / person 建图） */
export const CIV_TAG_TEMPLATES: CivTagTemplate[] = [
  {
    slot: 'domain',
    id: CIV_TAG_IDS.domain,
    title: '产品',
    description: '研发沙盘超标签 — #产品（产品基地）：PRD、场景方案、原型思路与用户调研，支持挂载子 Page 容器。',
    defaultBuildingStyle: 'dome',
    fields: [
      ...makeCommonTagFields('产品基地'),
      { key: '交付类型', type: 'select', enum: ['PRD', '场景方案', '原型思路', '用户调研'], example: 'PRD' },
      { key: '目标用户', type: 'string', example: '研发团队 / 终端用户' },
      { key: '核心价值', type: 'string', example: '提升协作效率与可视化观测能力' },
      { key: '所属项目', type: 'ref', collection: '/pages', description: '关联 #项目 Page recordId' },
    ],
  },
  {
    slot: 'incident',
    id: CIV_TAG_IDS.incident,
    title: '缺陷',
    description: '研发沙盘超标签 — #缺陷（研发基地）：缺陷排查与阻塞故障跟踪。',
    defaultBuildingStyle: 'workshop',
    fields: [
      ...makeCommonTagFields('研发基地'),
      { key: '设计类型', type: 'select', enum: ['交互方案', '视觉规范', '组件系统', '3D动效'], example: '交互方案' },
      { key: '评审状态', type: 'select', enum: ['待评审', '需调整', '已定稿'], example: '待评审' },
      { key: '关联产品', type: 'ref', collection: '/pages', description: '关联 #产品 Page recordId' },
    ],
  },
  {
    slot: 'work_item',
    id: CIV_TAG_IDS.work_item,
    title: '研发',
    description: '研发沙盘超标签 — #研发（研发基地）：功能开发、缺陷修复、性能优化与架构重构，支持挂载子 Page 容器。',
    defaultBuildingStyle: 'workshop',
    fields: [
      ...makeCommonTagFields('研发基地'),
      { key: '任务类型', type: 'select', enum: ['功能开发', '缺陷修复', '性能优化', '架构重构'], example: '功能开发' },
      { key: '代码目录', type: 'string', example: 'packages/core-renderer' },
      { key: 'PR链接', type: 'url' },
      { key: '关联上游', type: 'multi-ref', collection: '/pages', description: '关联上游 #产品 Page recordId' },
    ],
  },
  {
    slot: 'quality_gate',
    id: CIV_TAG_IDS.quality_gate,
    title: '测试',
    description: '研发沙盘超标签 — #测试（测试基地）：自动化校验命令、门禁阈值与质量守护，支持 civ_run_gate 一键执行。',
    defaultBuildingStyle: 'tower',
    fields: [
      ...makeCommonTagFields('测试基地'),
      { key: '校验命令', type: 'string', example: 'npm test', description: '支持 civ_run_gate 一键执行' },
      { key: '指标阈值', type: 'number', example: 1500 },
      { key: '最新结果', type: 'select', enum: ['未运行', '通过', '失败'], example: '未运行' },
      { key: '验证对象', type: 'multi-ref', collection: '/pages', description: '验证的 #研发 Page recordId 列表' },
    ],
  },
  {
    slot: 'milestone',
    id: CIV_TAG_IDS.milestone,
    title: '项目',
    description: '研发沙盘超标签 — #项目（产品基地）：版本里程碑、阶段快照与复盘战报，统筹全链路交付进度。',
    defaultBuildingStyle: 'dome',
    fields: [
      ...makeCommonTagFields('产品基地'),
      { key: '记录类型', type: 'select', enum: ['版本里程碑', '阶段快照', '复盘战报'], example: '版本里程碑' },
      { key: '目标日期', type: 'datetime' },
      { key: '完成进度', type: 'number', example: 0 },
      { key: '统筹范围', type: 'multi-ref', collection: '/pages', description: '统筹关联的 #产品/#研发/#测试 Page recordId 列表' },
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
  scout: { primary: '#E8A838', light: '#F5B749', glow: '#FFE08A' },
  builder: { primary: '#3B7DF5', light: '#4C8DFF', glow: '#8EC0FF' },
  fixer: { primary: '#3B7DF5', light: '#4C8DFF', glow: '#8EC0FF' },
  qa: { primary: '#22B889', light: '#2DD4A0', glow: '#7EF2CC' },
  chronicler: { primary: '#E8A838', light: '#F5B749', glow: '#FFE08A' },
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
  /** 已移出沙盘（但保留源 BIU Page）的节点 ID 列表；重新放置后自动清除 */
  hiddenNodeIds?: string[]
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
    hiddenNodeIds: [],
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

export type RdChildPage = {
  id: string
  recordId: string
  title: string
  done: boolean
  statusText?: string
}

export type CivViewFilter = 'default' | 'alerts' | 'load' | 'pipeline'

export type CivSnapshotEntry = {
  id: string
  nodeId: string
  title: string
  at: number
  totalNodes: number
  doneNodes: number
  activeNodes: number
  blockedNodes: number
  gatePassRate: number
  activeAgents: number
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
  /** 仅 domain / work_item 节点 */
  codeDir?: string
  districtColor?: DistrictColorKey
  /** 仅 milestone 节点 */
  wonderStyle?: WonderStyleKey
  targetDate?: string
  /** 可选：自定义建筑样式与地块颜色（同步至超标签属性） */
  buildingStyle?: BuildingStyleKey
  tileColor?: TileColorKey
  /** 原生 BIU /pages 父子容器聚合 */
  parentId?: string
  childCount?: number
  doneChildCount?: number
  children?: RdChildPage[]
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
  snapshotHistory?: CivSnapshotEntry[]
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

export type CivCreateChildPageRequest = {
  parentNodeId: string
  title: string
  content?: string
}

export type CivUnpinNodeRequest = {
  nodeId: string
}

export type CivArchiveSnapshotRequest = {
  title?: string
}
