/**
 * 🪐 BIU 研发基地 · 乐高星球（Night-Mode Studded LEGO Planet 3D 场景构建器）
 * - 100% 经典乐高凸点（Studs）全面回归 + 真实暗夜高反差配色（深松绿 / 暗蓝灰 / 火山岩紫 / 暖暗木 / 暗砂岩）
 * - 阶梯八边形浮空乐高星球地壳（多层向下收窄 + 裸露发光晶核脉络 + 轨道乐高卫星与微缩陨石环）
 * - 四大主题分区 + 地标建筑：
 *   1) 🏛️ BIU 指挥高台（y=+2.8）：凸点石台阶 + 红白灰 BIU 指挥塔与旋转信标 + 可发射乐高火箭坪 + 孵化管道 + 工具工坊 + 篝火营地
 *   2) 🌊 星光压测港（东北下沉能量湾）：发光青色能量瀑布 + 乐高拱桥 + 科研船 + 港口吊机/灯塔/货箱 + 3D 指标柱与趋势箭头水井
 *   3) 🌋 故障隔离坞（西翼）：暗紫玄武岩凸点甲板 + 发光橙红熔岩隔离沟 + 龙门吊机 + 旋转雷达 + 探照灯塔 + 严重度分级机械甲虫与重试警告栈
 *   4) 🏗️ BIU 建设村落（东翼双层梯田 y=0/+1.4）：中央发光数据喷泉广场 + 异星松树与发光蘑菇 + 全阶段实心彩色乐高研发舱/双层塔楼
 * - 静态 / 动态双批处理拆分（buildLegoPlanetStatic + buildLegoPlanetDynamic），兼顾 60fps 性能与 100% 向后兼容
 * - 工程透视模式（xrayMode）、火箭发射动效（rocketLaunchProgress）、稳定槽位锚定、平滑小人寻路、星球等级解锁
 */
import type { FarmAgentSummary, FarmItem, FarmStatePayload, FarmerRole } from '../shared/types.ts'
import { LegoBatch, type HitBox, type Vec3 } from './lego-engine.ts'

export type SceneLabel = {
  id: string
  kind: HitBox['kind'] | 'rocket' | 'district'
  anchor: Vec3
  title: string
  badge?: string
  badgeTone?: 'normal' | 'p0' | 'p1' | 'ripe' | 'verify' | 'alarm'
  progress?: number
  busy?: boolean
  muted?: boolean
  priority?: 'high' | 'normal' | 'low'
  /** 实时 Agent 工具/步骤遥测摘要 */
  telemetry?: string
  /** 当前任务已运行秒数 */
  elapsedSec?: number
}

export type SceneDistrict = {
  id: 'overview' | 'plaza' | 'bugs' | 'issues' | 'wells'
  label: string
  emoji: string
  cx: number
  cz: number
  distance: number
  color: string
  count: number
}

export type MinimapDot = {
  id: string
  x: number
  z: number
  color: string
  kind: 'bug' | 'issue' | 'well' | 'farmer' | 'landmark'
  pulse?: boolean
}

export type SceneBuildResult = {
  labels: SceneLabel[]
  anchorMap: Map<string, Vec3>
  islandBounds: { minX: number; maxX: number; minZ: number; maxZ: number }
  districts: SceneDistrict[]
  minimapDots: MinimapDot[]
}

export type StaticSceneOptions = {
  state: FarmStatePayload
  xrayMode?: boolean
  fieldItems?: FarmItem[]
}

export type BuildSceneOptions = {
  state: FarmStatePayload
  fieldItems: FarmItem[]
  hoveredId: string
  selectedPath: string
  busyKey: string
  equippedTool: string
  time: number
  /** 工程透视 X-Ray 模式：压暗装饰与地形，用垂直高亮光柱凸显阻塞/熔断/忙碌/告警项 */
  xrayMode?: boolean
  /** 里程碑火箭发射动画进度 0..1（0=停靠发射台，>0 点火升空） */
  rocketLaunchProgress?: number
  /** 可选多选路径集合（框选批量派单高亮） */
  selectedPaths?: string[] | Set<string>
  /** 可选拖拽投放目标高亮（plot:/well: hitbox id 或 path） */
  dropTargetId?: string
}

/** 兼容 @backend-telemetry 可选扩展字段（未合并前亦可零错误编译） */
type PerfSnapshotExt = NonNullable<FarmItem['perf']> & {
  history?: number[]
  trend?: 'up' | 'down' | 'flat'
}

type ActiveTaskExt = NonNullable<FarmStatePayload['runtime']['activeTasks']>[number] & {
  toolName?: string
  stepSummary?: string
  elapsedSec?: number
}

type RuntimeExt = FarmStatePayload['runtime'] & {
  planet?: {
    level: number
    xp: number
    nextLevelXp: number
    resolvedTotal: number
    milestoneCount: number
  }
}

const ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

/** 暗夜乐高星球色卡：未受光区域自然沉入夜色，点光源与自发光营造浓郁立体戏剧光池 */
const PLANET = {
  // 行星地壳与晶核（深邃星海靛蓝岩层，透过顶层半透明星晶底板隐约映出层次感）
  crustAbyss: '#0f1326',
  crustDeep: '#151c38',
  crustBasalt: '#1c264a',
  regolithDark: '#1b2442',
  regolithWarm: '#243159',
  crystalCyan: '#22e6f5',
  crystalViolet: '#9d5cff',

  // 夜间半透明星晶果冻底板与建筑底色（彻底告别旧版暗绿农场草皮，统一星海果冻磨砂质感）
  nightPineA: '#3b649c',
  nightPineB: '#4c7cb8',
  terracePineA: '#3e8c9e',
  terracePineB: '#52a6b8',
  slateDark: '#1f2638',
  slateMid: '#2c3548',
  slateLight: '#3c4861',
  basaltPurple: '#26203c',
  basaltTrim: '#352c54',
  basaltDeep: '#1a152b',
  darkWood: '#6b3e1f',
  darkWoodTrim: '#4c2b14',
  sandstone: '#8a795f',
  sandstoneDark: '#695b46',
  sandstoneLight: '#a69579',

  // 经典乐高积木色（暗夜调优，保留 ABS 塑料饱和度而不过曝）
  legoWhite: '#d8dee9',
  legoRed: '#d62828',
  legoDarkRed: '#961a1a',
  legoBlue: '#2563eb',
  legoYellow: '#f5b800',
  amberWarm: '#ffae22',
  amberGlow: '#ffd166',
  pipeGreen: '#1ea846',
  pipeRim: '#30cc5c',
  harborDeep: '#0c3a63',
  harborMid: '#125a8f',
  energyCyan: '#22e6f5',
  lavaOrange: '#ff5514',
  lavaGold: '#ff9500',
  crimsonAlert: '#ff2852',
  emeraldOk: '#24d67e',
  hazardYellow: '#e5a910',

  // X-Ray 透视暗蓝线框底色
  xrayDark: '#101729',
  xrayMid: '#182238',
  xrayLight: '#22304d',
} as const

/** 建设村落乐高研发舱/塔楼彩色屋顶调色盘（按 recordId 稳定哈希） */
const POD_ROOF_PALETTE = [
  { main: '#d62828', dark: '#961a1a', accent: '#ffae22' }, // 乐高红
  { main: '#2563eb', dark: '#1a45a8', accent: '#38bdf8' }, // 乐高钴蓝
  { main: '#d99b00', dark: '#9e6f00', accent: '#ffd166' }, // 乐高暖金
  { main: '#1e9e54', dark: '#146e3a', accent: '#4ade80' }, // 乐高翡翠
  { main: '#c9387d', dark: '#8f2256', accent: '#f472b6' }, // 乐高莓红
  { main: '#7c4dff', dark: '#5432b8', accent: '#c084fc' }, // 乐高星紫
] as const

const ROLE_SHIRT: Record<FarmerRole, string> = {
  scout: '#2563eb',
  fixer: '#d62828',
  verifier: '#14a89d',
  harvester: '#1ea846',
}

const ROLE_HAT: Record<FarmerRole, string> = {
  scout: '#f5b800',
  fixer: '#d62828',
  verifier: '#22e6f5',
  harvester: '#24d67e',
}

const ROLE_TITLE: Record<FarmerRole, string> = {
  scout: '巡检',
  fixer: '除虫',
  verifier: '验收',
  harvester: '收获',
}

/* ==================== 稳定槽位锚定 & 平滑小人寻路缓存 ==================== */

const stableBugSlotMap = new Map<string, number>()
const stableIssueSlotMap = new Map<string, number>()

type MinifigMotionState = {
  x: number
  y: number
  z: number
  facing: number
  lastTime: number
  moving: boolean
}

const minifigMotionCache = new Map<FarmerRole, MinifigMotionState>()

/** 可选重置内部槽位与寻路缓存（测试场景切换时使用） */
export function resetPlanetSceneCaches(): void {
  stableBugSlotMap.clear()
  stableIssueSlotMap.clear()
  minifigMotionCache.clear()
}

function stableHash(str: string): number {
  let h = 2166136261
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return Math.abs(h)
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

function itemStableKey(item: FarmItem): string {
  return item.recordId || item.path || item.stampId
}

/**
 * 为 Bug / Issue 分配稳定不变的槽位索引：
 * - 已分配槽位的条目保持在原位置，不会因其它条目增删而乱跳
 * - 已移除条目自动释放槽位，新条目按 recordId 字典序稳定填入最小空闲槽位
 */
function assignStableSlots(
  items: FarmItem[],
  slotMap: Map<string, number>,
): { bySlot: Map<number, FarmItem>; maxSlot: number } {
  const currentKeys = new Set<string>()
  for (const item of items) {
    currentKeys.add(itemStableKey(item))
  }
  // 释放已不在当前列表中的旧槽位
  for (const key of [...slotMap.keys()]) {
    if (!currentKeys.has(key)) {
      slotMap.delete(key)
    }
  }
  const usedSlots = new Set<number>()
  for (const slot of slotMap.values()) {
    usedSlots.add(slot)
  }

  // 未分配过槽位的新条目按稳定键排序后依次填入最小空闲槽
  const unassigned = items
    .filter((item) => !slotMap.has(itemStableKey(item)))
    .sort((a, b) => itemStableKey(a).localeCompare(itemStableKey(b)))

  let cursor = 0
  for (const item of unassigned) {
    while (usedSlots.has(cursor)) cursor++
    slotMap.set(itemStableKey(item), cursor)
    usedSlots.add(cursor)
  }

  const bySlot = new Map<number, FarmItem>()
  let maxSlot = -1
  for (const item of items) {
    const slot = slotMap.get(itemStableKey(item)) ?? 0
    bySlot.set(slot, item)
    if (slot > maxSlot) maxSlot = slot
  }
  return { bySlot, maxSlot }
}

/** X-Ray 模式下将装饰性色彩压暗为深蓝工程底色 */
function dimColor(hex: string, xray: boolean, shade: 'dark' | 'mid' | 'light' = 'mid'): string {
  if (!xray) return hex
  return shade === 'dark' ? PLANET.xrayDark : shade === 'light' ? PLANET.xrayLight : PLANET.xrayMid
}

function dimEmissive(val: number, xray: boolean): number {
  return xray ? Math.min(val * 0.14, 0.12) : val
}

function addDecoLight(
  batch: LegoBatch,
  x: number,
  y: number,
  z: number,
  hex: string,
  radius: number,
  intensity: number,
  xray: boolean,
) {
  batch.light(x, y, z, xray ? '#2c4c7c' : hex, xray ? radius * 0.75 : radius, xray ? intensity * 0.22 : intensity)
}

/* ==================== 星球空间布局计算（Static & Dynamic 共享唯一真源） ==================== */

type PlanetLayout = {
  bugBySlot: Map<number, FarmItem>
  issueBySlot: Map<number, FarmItem>
  perfItems: FarmItem[]
  bugCols: number
  bugRows: number
  bugSlots: number
  issueCols: number
  issueRows: number
  issueSlots: number
  plotSize: number
  plotGap: number
  pitch: number
  bugGridW: number
  issueGridW: number
  districtDepth: number
  bugStartX: number
  issueStartX: number
  districtStartZ: number
  bugCenterX: number
  issueCenterX: number
  districtCenterZ: number
  bugPadW: number
  bugPadD: number
  bugPadCZ: number
  terraceSplitRow: number
  terraceY: number
  frontRows: number
  backRows: number
  frontPadD: number
  frontPadCZ: number
  plazaX: number
  plazaZ: number
  plazaY: number
  citadelCX: number
  citadelCZ: number
  citadelW: number
  citadelD: number
  barnX: number
  barnZ: number
  rocketX: number
  rocketZ: number
  shedX: number
  shedZ: number
  spawnX: number
  spawnZ: number
  campX: number
  campZ: number
  wellsStartX: number
  wellsStartZ: number
  wellGap: number
  wellCols: number
  wellRows: number
  wellPierW: number
  wellPierD: number
  wellPierCX: number
  wellPierCZ: number
  bayMinX: number
  bayMaxX: number
  bayMinZ: number
  bayMaxZ: number
  boatX: number
  boatZ: number
  lighthouseX: number
  lighthouseZ: number
  fountainX: number
  fountainZ: number
  islandMinX: number
  islandMaxX: number
  islandMinZ: number
  islandMaxZ: number
  islandW: number
  islandD: number
  islandCX: number
  islandCZ: number
  islandBounds: { minX: number; maxX: number; minZ: number; maxZ: number }
}

function computePlanetLayout(state: FarmStatePayload): PlanetLayout {
  const { bySlot: bugBySlot, maxSlot: maxBugSlot } = assignStableSlots(state.bugs, stableBugSlotMap)
  const { bySlot: issueBySlot, maxSlot: maxIssueSlot } = assignStableSlots(state.issues, stableIssueSlotMap)
  const perfItems = [...state.perfs].sort((a, b) => itemStableKey(a).localeCompare(itemStableKey(b)))

  const bugCols = 4
  const bugMinSlots = Math.max(state.bugs.length + 2, maxBugSlot + 2)
  const bugRows = Math.max(4, Math.ceil(bugMinSlots / bugCols))
  const bugSlots = bugCols * bugRows

  const issueCols = state.issues.length >= 24 ? 7 : 6
  const issueMinSlots = Math.max(state.issues.length + 3, maxIssueSlot + 2)
  const issueRows = Math.max(4, Math.ceil(issueMinSlots / issueCols))
  const issueSlots = issueCols * issueRows

  const plotSize = 3.6
  const plotGap = 1.25
  const pitch = plotSize + plotGap

  const bugGridW = bugCols * pitch - plotGap
  const issueGridW = issueCols * pitch - plotGap
  const maxDistrictRows = Math.max(bugRows, issueRows)
  const districtDepth = maxDistrictRows * pitch - plotGap

  const bugStartX = -4.8 - bugGridW + plotSize * 0.5
  const issueStartX = 4.8 + plotSize * 0.5
  const districtStartZ = 3.4

  const bugCenterX = bugStartX + (bugGridW - plotSize) * 0.5
  const issueCenterX = issueStartX + (issueGridW - plotSize) * 0.5
  const districtCenterZ = districtStartZ + (districtDepth - plotSize) * 0.5

  const bugPadW = bugGridW + 5.4
  const bugPadD = bugRows * pitch - plotGap + 5.4
  const bugPadCZ = districtStartZ + (bugRows * pitch - plotGap - plotSize) * 0.5

  const terraceSplitRow = 2
  const terraceY = 1.4
  const frontRows = Math.min(terraceSplitRow, issueRows)
  const backRows = Math.max(0, issueRows - terraceSplitRow)
  const frontPadD = frontRows * pitch + 2.2
  const frontPadCZ = districtStartZ + (frontRows * pitch - plotGap - plotSize) * 0.5

  // 指挥高台（北偏西，含指挥塔 + 火箭发射台 + 工具工坊 + 孵化管道 + 篝火营地）
  const plazaX = -10.0
  const plazaZ = -21.5
  const plazaY = 2.8
  const citadelCX = -8.5
  const citadelCZ = -20.5
  const citadelW = 34.0
  const citadelD = 18.0
  const barnX = -12.8
  const barnZ = -23.0
  const rocketX = -21.6
  const rocketZ = -22.2
  const shedX = 3.2
  const shedZ = -23.4
  const spawnX = 3.8
  const spawnZ = -15.8
  const campX = -19.2
  const campZ = -15.0

  // 东北下沉星光压测港
  const wellsStartX = 18.0
  const wellsStartZ = -26.4
  const wellGap = 5.0
  const wellCols = perfItems.length >= 8 ? 5 : 4
  const wellRows = Math.max(2, Math.ceil((perfItems.length + 1) / wellCols))
  const wellPierW = wellCols * wellGap + 3.6
  const wellPierD = wellRows * wellGap + 3.6
  const wellPierCX = wellsStartX + ((wellCols - 1) * wellGap) * 0.5
  const wellPierCZ = wellsStartZ + ((wellRows - 1) * wellGap) * 0.5

  const bayMinX = citadelCX + citadelW * 0.5 + 0.4 // 8.9 接住高台东崖能量瀑布！
  const bayMaxX = wellPierCX + wellPierW * 0.5 + 7.2
  const bayMinZ = Math.min(-30.5, wellPierCZ - wellPierD * 0.5 - 3.0)
  const bayMaxZ = Math.min(-9.6, Math.max(-11.2, wellPierCZ + wellPierD * 0.5 + 2.6))

  const boatX = wellPierCX + wellPierW * 0.5 + 3.6
  const boatZ = wellPierCZ + 1.4
  const lighthouseX = wellPierCX + wellPierW * 0.5 + 4.4
  const lighthouseZ = wellPierCZ - wellPierD * 0.5 - 1.2

  // 东翼村落入口中央数据喷泉广场
  const fountainX = Math.min(issueCenterX, 16.5)
  const fountainZ = -1.6

  const islandMinX = Math.min(-42, bugStartX - plotSize * 0.5 - 11.5)
  const islandMaxX = Math.max(54, Math.max(issueStartX + issueGridW - plotSize * 0.5 + 10.5, bayMaxX + 5.5))
  const islandMinZ = Math.min(-34, bayMinZ - 3.5)
  const islandMaxZ = Math.max(35, districtStartZ + districtDepth + 10.5)
  const islandW = islandMaxX - islandMinX
  const islandD = islandMaxZ - islandMinZ
  const islandCX = (islandMinX + islandMaxX) * 0.5
  const islandCZ = (islandMinZ + islandMaxZ) * 0.5

  return {
    bugBySlot,
    issueBySlot,
    perfItems,
    bugCols,
    bugRows,
    bugSlots,
    issueCols,
    issueRows,
    issueSlots,
    plotSize,
    plotGap,
    pitch,
    bugGridW,
    issueGridW,
    districtDepth,
    bugStartX,
    issueStartX,
    districtStartZ,
    bugCenterX,
    issueCenterX,
    districtCenterZ,
    bugPadW,
    bugPadD,
    bugPadCZ,
    terraceSplitRow,
    terraceY,
    frontRows,
    backRows,
    frontPadD,
    frontPadCZ,
    plazaX,
    plazaZ,
    plazaY,
    citadelCX,
    citadelCZ,
    citadelW,
    citadelD,
    barnX,
    barnZ,
    rocketX,
    rocketZ,
    shedX,
    shedZ,
    spawnX,
    spawnZ,
    campX,
    campZ,
    wellsStartX,
    wellsStartZ,
    wellGap,
    wellCols,
    wellRows,
    wellPierW,
    wellPierD,
    wellPierCX,
    wellPierCZ,
    bayMinX,
    bayMaxX,
    bayMinZ,
    bayMaxZ,
    boatX,
    boatZ,
    lighthouseX,
    lighthouseZ,
    fountainX,
    fountainZ,
    islandMinX,
    islandMaxX,
    islandMinZ,
    islandMaxZ,
    islandW,
    islandD,
    islandCX,
    islandCZ,
    islandBounds: {
      minX: islandMinX,
      maxX: islandMaxX,
      minZ: islandMinZ,
      maxZ: islandMaxZ,
    },
  }
}

/* ==================== 通用乐高构件工具 ==================== */

/** 搭建 1 根带顶圈的经典乐高翡翠管道（Warp Pipe） */
function buildWarpPipe(
  batch: LegoBatch,
  x: number,
  y: number,
  z: number,
  h = 2.0,
  color: string = PLANET.pipeGreen,
  rim: string = PLANET.pipeRim,
) {
  batch.cylinder(x, y, z, 0.82, h, color)
  batch.cylinder(x, y + h, z, 1.05, 0.56, rim)
  batch.cylinder(x, y + h + 0.54, z, 0.72, 0.08, '#080c1a')
}

/** 搭建一段带凸点与侧护栏的乐高石阶梯 */
function buildLegoStairs(
  batch: LegoBatch,
  cx: number,
  zStart: number,
  zEnd: number,
  yStart: number,
  yEnd: number,
  width: number,
  steps = 6,
  color: string = PLANET.sandstone,
  trimColor: string = PLANET.sandstoneDark,
) {
  const dz = (zEnd - zStart) / steps
  for (let i = 0; i < steps; i++) {
    const t = (i + 1) / steps
    const h = Math.max(0.28, yStart + (yEnd - yStart) * t)
    const sz = zStart + (i + 0.5) * dz
    batch.brick(cx, 0, sz, width, h, Math.abs(dz) + 0.14, i % 2 === 0 ? color : trimColor, {
      studs: true,
      studStep: 1.35,
    })
  }
  // 两侧低矮石护墙
  const zMid = (zStart + zEnd) * 0.5
  const totalZ = Math.abs(zEnd - zStart)
  const railH = Math.max(0.8, (yStart + yEnd) * 0.5 + 0.55)
  batch.brick(cx - width * 0.5 - 0.32, 0, zMid, 0.58, railH, totalZ, trimColor, { studs: true, studStep: 0.9 })
  batch.brick(cx + width * 0.5 + 0.32, 0, zMid, 0.58, railH, totalZ, trimColor, { studs: true, studStep: 0.9 })
}

/** 搭建 1 盏暗夜乐高暖金路灯（静态部分：灯座、灯柱、发光灯罩、凸点灯帽） */
function buildLegoStreetLampStatic(
  batch: LegoBatch,
  x: number,
  y: number,
  z: number,
  color: string,
  xray: boolean,
) {
  batch.brick(x, y, z, 0.76, 0.3, 0.76, dimColor(PLANET.slateMid, xray, 'mid'), { studs: true, studStep: 0.72 })
  batch.cylinder(x, y + 0.3, z, 0.14, 2.55, dimColor(PLANET.slateDark, xray, 'dark'))
  batch.brick(x, y + 2.85, z, 0.6, 0.14, 0.6, dimColor(PLANET.slateLight, xray, 'light'))
  batch.cylinder(x, y + 2.99, z, 0.28, 0.5, dimColor(color, xray, 'light'), { emissive: dimEmissive(1.0, xray) })
  batch.brick(x, y + 3.49, z, 0.74, 0.2, 0.74, dimColor(PLANET.legoDarkRed, xray, 'dark'), {
    studs: true,
    studStep: 0.7,
  })
}

/** 搭建 1 棵半透明果冻星晶树 / 发光果树（全凸点半透明冰青/极光薄荷乐高树冠） */
function buildAlienPineTree(batch: LegoBatch, cx: number, y: number, cz: number, variant: number, xray: boolean) {
  const pine = variant % 2 === 0
  const trunkH = pine ? 2.2 : 1.7
  const canopyAlpha = xray ? 0.92 : 0.78
  const canopyEm = dimEmissive(0.14, xray)
  batch.cylinder(cx, y, cz, 0.38, trunkH, dimColor(PLANET.slateLight, xray, 'dark'))
  const y0 = y + trunkH
  if (pine) {
    batch.brick(cx, y0, cz, 2.9, 0.74, 2.9, dimColor('#2a8f7e', xray, 'dark'), {
      studs: true,
      studStep: 1.35,
      alpha: canopyAlpha,
      emissive: canopyEm,
    })
    batch.brick(cx, y0 + 0.74, cz, 2.2, 0.7, 2.2, dimColor('#38ab98', xray, 'mid'), {
      studs: true,
      studStep: 1.05,
      alpha: canopyAlpha,
      emissive: canopyEm,
    })
    batch.brick(cx, y0 + 1.44, cz, 1.4, 0.64, 1.4, dimColor('#4ec7b3', xray, 'mid'), {
      studs: true,
      studStep: 0.7,
      alpha: canopyAlpha,
      emissive: canopyEm,
    })
    batch.brick(cx, y0 + 2.08, cz, 0.72, 0.5, 0.72, dimColor('#72e3d0', xray, 'light'), {
      studs: true,
      studStep: 0.68,
      alpha: canopyAlpha,
      emissive: dimEmissive(0.22, xray),
    })
    // 顶部星光晶芽点缀
    batch.brick(cx, y0 + 2.58, cz, 0.34, 0.34, 0.34, dimColor(PLANET.crystalCyan, xray, 'light'), {
      alpha: 0.84,
      emissive: dimEmissive(0.85, xray),
    })
  } else {
    batch.brick(cx, y0, cz, 2.6, 1.35, 2.6, dimColor('#328fa8', xray, 'dark'), {
      studs: true,
      studStep: 1.2,
      alpha: canopyAlpha,
      emissive: canopyEm,
    })
    batch.brick(cx, y0 + 1.35, cz, 1.9, 0.56, 1.9, dimColor('#4cb6cf', xray, 'mid'), {
      studs: true,
      studStep: 0.9,
      alpha: canopyAlpha,
      emissive: dimEmissive(0.18, xray),
    })
    // 荧光果冻果子
    const fruitCol = variant % 3 === 1 ? PLANET.amberGlow : PLANET.crystalCyan
    batch.brick(cx + 1.28, y0 + 0.62, cz + 0.42, 0.32, 0.32, 0.32, dimColor(fruitCol, xray, 'light'), {
      alpha: 0.82,
      emissive: dimEmissive(0.88, xray),
    })
    batch.brick(cx - 1.28, y0 + 0.45, cz - 0.5, 0.32, 0.32, 0.32, dimColor(PLANET.crystalViolet, xray, 'light'), {
      alpha: 0.82,
      emissive: dimEmissive(0.85, xray),
    })
  }
}

/** 搭建 1 张带凸点的乐高夜光长椅 */
function buildLegoBench(batch: LegoBatch, cx: number, y: number, cz: number, rotY: number, xray: boolean) {
  const wood = dimColor(PLANET.darkWood, xray, 'mid')
  const leg = dimColor(PLANET.slateDark, xray, 'dark')
  const cos = Math.cos(rotY)
  const sin = Math.sin(rotY)
  const put = (lx: number, ly: number, lz: number, w: number, h: number, d: number, col: string, studs = false) => {
    batch.brick(cx + lx * cos + lz * sin, y + ly, cz - lx * sin + lz * cos, w, h, d, col, {
      rotY,
      studs,
      studStep: 0.68,
    })
  }
  put(-0.85, 0, 0, 0.24, 0.42, 0.62, leg)
  put(0.85, 0, 0, 0.24, 0.42, 0.62, leg)
  put(0, 0.42, 0, 2.1, 0.2, 0.72, wood, true)
  put(0, 0.62, -0.28, 2.1, 0.52, 0.18, wood)
}

/** 搭建八边形凸点乐高平板（主体十字 + 四角切角块，打破单调矩形！） */
function buildOctagonalPlate(
  batch: LegoBatch,
  cx: number,
  y: number,
  cz: number,
  w: number,
  h: number,
  d: number,
  chamfer: number,
  color: string,
  opts?: { studs?: boolean; studStep?: number; studColor?: string },
) {
  const c = Math.max(0, Math.min(chamfer, w * 0.28, d * 0.28))
  if (c < 1) {
    batch.brick(cx, y, cz, w, h, d, color, opts)
    return
  }
  // 中心宽幅条（东西满宽，南北缩进 chamfer）
  batch.brick(cx, y, cz, w, h, d - c * 2, color, opts)
  // 南北翼（东西缩进 chamfer，南北填补）
  const wingW = w - c * 2
  const wingD = c
  batch.brick(cx, y, cz - (d - c) * 0.5, wingW, h, wingD, color, opts)
  batch.brick(cx, y, cz + (d - c) * 0.5, wingW, h, wingD, color, opts)
  // 四角阶梯斜切砖，营造手工拼搭乐高八边形轮廓
  const cornerW = c * 0.58
  const cornerD = c * 0.58
  const ox = w * 0.5 - c + cornerW * 0.48
  const oz = d * 0.5 - c + cornerD * 0.48
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      batch.brick(cx + sx * ox, y, cz + sz * oz, cornerW, h, cornerD, color, opts)
    }
  }
}

/* ==================== 静态星球地形 & 地标构建（一次打包进 Static VBO） ==================== */

function appendPlanetStatic(batch: LegoBatch, L: PlanetLayout, xray: boolean) {
  const { islandCX, islandCZ, islandW, islandD, islandMinX, islandMaxX, islandMinZ, islandMaxZ } = L

  // 1. 🪐 阶梯八边形浮空乐高星球地壳（6 层向下收窄 + 裸露发光晶核脉络）
  buildOctagonalPlate(batch, islandCX, -9.6, islandCZ, islandW * 0.34, 2.6, islandD * 0.34, 4, dimColor(PLANET.crustAbyss, xray, 'dark'))
  buildOctagonalPlate(batch, islandCX, -7.0, islandCZ, islandW * 0.56, 2.2, islandD * 0.56, 7, dimColor(PLANET.crustDeep, xray, 'dark'))
  buildOctagonalPlate(batch, islandCX, -4.8, islandCZ, islandW * 0.76, 1.8, islandD * 0.76, 9.5, dimColor(PLANET.crustBasalt, xray, 'dark'))
  buildOctagonalPlate(batch, islandCX, -3.0, islandCZ, islandW - 9.5, 1.4, islandD - 9.5, 10.5, dimColor(PLANET.regolithDark, xray, 'dark'))
  buildOctagonalPlate(batch, islandCX, -1.6, islandCZ, islandW - 3.6, 1.15, islandD - 3.6, 11, dimColor(PLANET.regolithWarm, xray, 'dark'))

  // 顶层 100% 经典乐高凸点半透明星晶磨砂底板（精准挖空东北下沉星光能量湾，透出下方深空地壳与晶核脉络！）
  const topPine = dimColor(PLANET.nightPineA, xray, 'dark')
  const deckOpts = {
    studs: true,
    studStep: 1.75,
    studHeight: 0.10,
    alpha: xray ? 0.92 : 0.72,
    emissive: dimEmissive(0.06, xray),
  }
  const topChamfer = 11.5
  // 1) 南半部主陆地（z: bayMaxZ .. islandMaxZ），带西南/东南八边形切角
  const southD = islandMaxZ - L.bayMaxZ
  const southCZ = (L.bayMaxZ + islandMaxZ) * 0.5
  batch.brick(islandCX, -0.45, southCZ - topChamfer * 0.5, islandW, 0.45, Math.max(4, southD - topChamfer), topPine, deckOpts)
  batch.brick(islandCX, -0.45, islandMaxZ - topChamfer * 0.5, islandW - topChamfer * 2, 0.45, topChamfer, topPine, deckOpts)
  for (const sx of [-1, 1]) {
    const cw = topChamfer * 0.58
    batch.brick(
      islandCX + sx * (islandW * 0.5 - topChamfer + cw * 0.48),
      -0.45,
      islandMaxZ - topChamfer + cw * 0.48,
      cw,
      0.45,
      cw,
      topPine,
      deckOpts,
    )
  }
  // 2) 西北半部陆地（x: islandMinX .. bayMinX, z: islandMinZ .. bayMaxZ），承载 BIU 指挥高台，带西北八边形切角
  const nwW = L.bayMinX - islandMinX
  const nwD = L.bayMaxZ - islandMinZ
  const nwCX = (islandMinX + L.bayMinX) * 0.5
  const nwCZ = (islandMinZ + L.bayMaxZ) * 0.5
  batch.brick(nwCX, -0.45, nwCZ + topChamfer * 0.5, nwW, 0.45, Math.max(4, nwD - topChamfer), topPine, deckOpts)
  batch.brick(nwCX + topChamfer * 0.5, -0.45, islandMinZ + topChamfer * 0.5, Math.max(4, nwW - topChamfer), 0.45, topChamfer, topPine, deckOpts)
  {
    const cw = topChamfer * 0.58
    batch.brick(islandMinX + topChamfer - cw * 0.48, -0.45, islandMinZ + topChamfer - cw * 0.48, cw, 0.45, cw, topPine, deckOpts)
  }
  // 3) 东北能量湾外缘岬角窄边（北/东外沿，与八边形崖底严密衔接）
  if (L.bayMinZ > islandMinZ + 0.5) {
    const northRimD = L.bayMinZ - islandMinZ
    const northRimW = Math.max(4, islandMaxX - topChamfer - L.bayMinX)
    batch.brick(L.bayMinX + northRimW * 0.5, -0.45, islandMinZ + northRimD * 0.5, northRimW, 0.45, northRimD, topPine, deckOpts)
  }
  if (islandMaxX > L.bayMaxX + 0.5) {
    const eastRimW = islandMaxX - L.bayMaxX
    const eastRimD = Math.max(4, L.bayMaxZ - (islandMinZ + topChamfer))
    batch.brick(L.bayMaxX + eastRimW * 0.5, -0.45, islandMinZ + topChamfer + eastRimD * 0.5, eastRimW, 0.45, eastRimD, topPine, deckOpts)
  }

  // 双色棋盘半透明星晶凸点甲板板块（避开道路与海湾走廊，杜绝任何共面 Z-fighting 闪烁）
  const patchStep = 10.0
  for (let gx = islandMinX + 12; gx < islandMaxX - 10; gx += patchStep) {
    for (let gz = islandMinZ + 12; gz < islandMaxZ - 10; gz += patchStep) {
      // 跳过东北下沉海湾区域与十字主干道区域，避免凸点穿模或共面闪烁
      if (gx > L.bayMinX - 4 && gz < L.bayMaxZ + 4) continue
      if (Math.abs(gz - -7.2) < 6.4 || Math.abs(gx) < 6.6) continue
      if ((Math.round(gx / patchStep) + Math.round(gz / patchStep)) % 2 === 0) {
        batch.brick(gx, 0.02, gz, patchStep - 0.8, 0.1, patchStep - 0.8, dimColor(PLANET.nightPineB, xray, 'mid'), {
          studs: true,
          studStep: 1.75,
          studHeight: 0.09,
          alpha: xray ? 0.92 : 0.74,
          emissive: dimEmissive(0.08, xray),
        })
      }
    }
  }

  // 裸露在星球侧崖地壳中的发光青/紫行星晶核脉络！
  const veinCoords: Array<[number, number, number, number, number, number, string]> = [
    // 南侧崖壁晶脉
    [islandCX - 18, -3.8, islandCZ + islandD * 0.38, 6.2, 0.85, 1.4, PLANET.crystalCyan],
    [islandCX + 14, -5.2, islandCZ + islandD * 0.28, 7.5, 0.9, 1.5, PLANET.crystalViolet],
    [islandCX - 2, -7.2, islandCZ + islandD * 0.17, 5.0, 0.9, 1.5, PLANET.crystalCyan],
    // 西侧崖壁晶脉
    [islandCX - islandW * 0.38, -3.9, islandCZ - 8, 1.5, 0.85, 6.8, PLANET.crystalViolet],
    [islandCX - islandW * 0.28, -5.5, islandCZ + 10, 1.5, 0.95, 5.8, PLANET.crystalCyan],
    // 东侧崖壁晶脉
    [islandCX + islandW * 0.38, -3.6, islandCZ + 6, 1.5, 0.85, 7.2, PLANET.crystalCyan],
    [islandCX + islandW * 0.28, -5.4, islandCZ - 10, 1.5, 0.9, 6.0, PLANET.crystalViolet],
    // 北侧崖壁晶脉
    [islandCX - 10, -4.1, islandCZ - islandD * 0.38, 6.5, 0.85, 1.4, PLANET.crystalCyan],
    [islandCX + 18, -5.3, islandCZ - islandD * 0.28, 6.0, 0.9, 1.4, PLANET.crystalViolet],
  ]
  for (const [vx, vy, vz, vw, vh, vd, col] of veinCoords) {
    batch.brick(vx, vy, vz, vw, vh, vd, dimColor(col, xray, 'light'), {
      alpha: 0.76,
      emissive: dimEmissive(0.88, xray),
    })
  }

  // 外围 3 座浮空微缩伴星岩岛（彻底打破矩形轮廓）
  const islets: Array<[number, number, number, number, number, string]> = [
    [islandMinX - 5.5, -1.2, islandMaxZ - 7.5, 7.5, 6.5, PLANET.crystalViolet],
    [islandMaxX + 5.5, -0.8, islandMaxZ - 9.0, 7.2, 6.8, PLANET.crystalCyan],
    [islandMinX - 4.8, -0.6, islandMinZ + 8.5, 6.8, 6.2, PLANET.crystalCyan],
  ]
  for (const [ix, iy, iz, iw, id, crystalCol] of islets) {
    batch.brick(ix, iy - 3.0, iz, iw * 0.45, 1.5, id * 0.45, dimColor(PLANET.crustAbyss, xray, 'dark'))
    batch.brick(ix, iy - 1.5, iz, iw * 0.78, 1.5, id * 0.78, dimColor(PLANET.crustBasalt, xray, 'dark'))
    batch.brick(ix, iy, iz, iw, 0.5, id, dimColor(PLANET.nightPineB, xray, 'mid'), {
      studs: true,
      studStep: 1.6,
      studHeight: 0.11,
      alpha: xray ? 0.92 : 0.76,
      emissive: dimEmissive(0.08, xray),
    })
    // 伴星果冻水晶簇
    batch.brick(ix, iy + 0.5, iz, 0.85, 1.8, 0.85, dimColor(crystalCol, xray, 'light'), {
      rotY: 0.4,
      alpha: 0.74,
      emissive: dimEmissive(0.82, xray),
    })
    batch.brick(ix + 0.95, iy + 0.5, iz + 0.55, 0.58, 1.15, 0.58, dimColor(crystalCol, xray, 'light'), {
      rotY: -0.35,
      alpha: 0.74,
      emissive: dimEmissive(0.78, xray),
    })
  }

  // 2. 暗砂岩凸点十字主干道（抬高至 h=0.28/0.26 错层防共面，彻底杜绝底板凸点 Z-fighting 闪烁！）
  const roadCol = dimColor(PLANET.sandstone, xray, 'mid')
  const roadBorder = dimColor(PLANET.sandstoneDark, xray, 'dark')
  batch.brick(0, 0.0, -7.2, islandW - 22, 0.28, 4.0, roadCol, { studs: true, studStep: 1.6, studHeight: 0.12 })
  batch.brick(0, 0.0, L.districtCenterZ - 0.8, 4.4, 0.25, L.districtDepth + 13, roadCol, { studs: true, studStep: 1.6, studHeight: 0.12 })
  // 道路两侧暗石路沿
  batch.brick(0, 0.0, -9.35, islandW - 24, 0.34, 0.42, roadBorder, { studs: true, studStep: 1.5, studHeight: 0.11 })
  batch.brick(0, 0.0, -5.05, islandW - 24, 0.34, 0.42, roadBorder, { studs: true, studStep: 1.5, studHeight: 0.11 })
  // 中心果冻发光能量导引线（错层抬升至道路顶面之上，无共面闪烁）
  batch.brick(0, 0.30, -7.2, islandW - 26, 0.07, 0.34, dimColor(PLANET.amberWarm, xray, 'light'), {
    alpha: 0.84,
    emissive: dimEmissive(0.78, xray),
  })
  batch.brick(0, 0.27, L.districtCenterZ - 0.8, 0.34, 0.07, L.districtDepth + 7, dimColor(PLANET.energyCyan, xray, 'light'), {
    alpha: 0.84,
    emissive: dimEmissive(0.72, xray),
  })

  // 3. 🏛️ BIU 指挥高台（y = +2.8 凸点石堡台地 + 石阶 + 指挥主塔静体 + 火箭发射架 + 工具工坊 + 篝火营地）
  const { citadelCX, citadelCZ, citadelW, citadelD, plazaY, barnX, barnZ, rocketX, rocketZ, shedX, shedZ, campX, campZ } = L
  // 两级凸点石砌堡垒台基
  batch.brick(citadelCX, 0.0, citadelCZ, citadelW + 2.2, 1.4, citadelD + 2.0, dimColor(PLANET.slateMid, xray, 'dark'), {
    studs: true,
    studStep: 1.75,
  })
  batch.brick(citadelCX, 1.4, citadelCZ, citadelW, 1.4, citadelD, dimColor(PLANET.sandstone, xray, 'mid'), {
    studs: true,
    studStep: 1.6,
  })
  // 高台边缘乐高城垛护墙
  for (let bx = citadelCX - citadelW * 0.5 + 1.5; bx <= citadelCX + citadelW * 0.5 - 1.5; bx += 3.2) {
    batch.brick(bx, plazaY, citadelCZ - citadelD * 0.5 + 0.45, 1.6, 0.65, 0.72, dimColor(PLANET.slateLight, xray, 'mid'), {
      studs: true,
      studStep: 0.8,
    })
  }
  // 宽大乐高石阶（从主干道 y=0 登上高台 y=2.8）
  buildLegoStairs(
    batch,
    citadelCX,
    -9.0,
    citadelCZ + citadelD * 0.5,
    0,
    plazaY,
    7.6,
    6,
    dimColor(PLANET.sandstone, xray, 'mid'),
    dimColor(PLANET.sandstoneDark, xray, 'dark'),
  )

  // 🏛️ BIU 指挥主塔静体（红-白-暗蓝灰乐高风格 + 暖琥珀控制窗 + 凸点阶梯屋顶 + 信标塔基）
  batch.brick(barnX, plazaY, barnZ, 8.6, 0.56, 6.4, dimColor(PLANET.slateMid, xray, 'dark'), { studs: true, studStep: 1.4 })
  batch.brick(barnX, plazaY + 0.56, barnZ, 7.4, 3.8, 5.3, dimColor(PLANET.legoRed, xray, 'mid'))
  // 白色乐高四角垛柱 & 横饰带
  for (const dx of [-3.55, 3.55]) {
    for (const dz of [-2.5, 2.5]) {
      batch.brick(barnX + dx, plazaY + 0.56, barnZ + dz, 0.7, 4.0, 0.7, dimColor(PLANET.legoWhite, xray, 'light'), {
        studs: true,
        studStep: 0.7,
      })
    }
  }
  batch.brick(barnX, plazaY + 2.35, barnZ, 7.6, 0.34, 5.5, dimColor(PLANET.slateMid, xray, 'dark'))
  // 主拱门 + 门廊灯
  batch.brick(barnX, plazaY + 0.56, barnZ + 2.68, 2.5, 2.35, 0.24, dimColor(PLANET.slateDark, xray, 'dark'))
  batch.brick(barnX, plazaY + 2.91, barnZ + 2.72, 2.85, 0.3, 0.28, dimColor(PLANET.legoWhite, xray, 'light'))
  batch.brick(barnX, plazaY + 3.42, barnZ + 2.78, 0.85, 0.42, 0.32, dimColor(PLANET.amberGlow, xray, 'light'), {
    emissive: dimEmissive(1.0, xray),
  })
  // 前后双侧暖琥珀指挥控制窗
  for (const wx of [-2.3, 2.3]) {
    batch.brick(barnX + wx, plazaY + 1.0, barnZ + 2.68, 1.25, 1.15, 0.18, dimColor(PLANET.legoWhite, xray, 'light'))
    batch.brick(barnX + wx, plazaY + 1.16, barnZ + 2.74, 0.92, 0.82, 0.16, dimColor(PLANET.amberWarm, xray, 'light'), {
      emissive: dimEmissive(1.0, xray),
    })
    // 二层指挥大厅全景观测窗
    batch.brick(barnX + wx, plazaY + 2.85, barnZ + 2.68, 1.45, 0.95, 0.18, dimColor(PLANET.slateLight, xray, 'mid'))
    batch.brick(barnX + wx, plazaY + 2.98, barnZ + 2.74, 1.15, 0.68, 0.16, dimColor(PLANET.amberGlow, xray, 'light'), {
      emissive: dimEmissive(1.0, xray),
    })
  }
  // 侧面舷窗
  batch.brick(barnX - 3.74, plazaY + 2.95, barnZ, 0.18, 0.78, 2.6, dimColor(PLANET.amberWarm, xray, 'light'), {
    emissive: dimEmissive(0.95, xray),
  })
  // 经典乐高阶梯凸点屋顶
  batch.brick(barnX, plazaY + 4.36, barnZ, 8.0, 0.52, 5.9, dimColor(PLANET.legoDarkRed, xray, 'dark'), {
    studs: true,
    studStep: 1.25,
  })
  batch.brick(barnX, plazaY + 4.88, barnZ, 6.6, 0.54, 4.6, dimColor(PLANET.legoRed, xray, 'mid'), {
    studs: true,
    studStep: 1.15,
  })
  batch.brick(barnX, plazaY + 5.42, barnZ, 5.0, 0.52, 3.3, dimColor(PLANET.slateMid, xray, 'dark'), {
    studs: true,
    studStep: 1.05,
  })
  batch.brick(barnX, plazaY + 5.94, barnZ, 3.5, 0.36, 1.8, dimColor(PLANET.legoWhite, xray, 'light'), {
    studs: true,
    studStep: 0.85,
  })

  // 指挥塔东侧：信标高塔静体（动态旋转星灯放在 Dynamic 批次）
  const beaconX = barnX + 4.6
  const beaconZ = barnZ - 0.7
  batch.brick(beaconX, plazaY, beaconZ, 2.4, 0.56, 2.4, dimColor(PLANET.slateMid, xray, 'dark'), {
    studs: true,
    studStep: 1.1,
  })
  batch.brick(beaconX, plazaY + 0.56, beaconZ, 1.9, 5.9, 1.9, dimColor(PLANET.legoWhite, xray, 'light'))
  batch.brick(beaconX, plazaY + 2.6, beaconZ, 2.0, 0.62, 2.0, dimColor(PLANET.slateMid, xray, 'dark'))
  batch.brick(beaconX, plazaY + 4.6, beaconZ, 2.0, 0.65, 2.0, dimColor(PLANET.legoRed, xray, 'mid'))
  batch.brick(beaconX, plazaY + 6.46, beaconZ, 2.3, 0.45, 2.3, dimColor(PLANET.legoRed, xray, 'mid'), {
    studs: true,
    studStep: 1.05,
  })

  // 🚀 火箭发射坪静体（凸点八角导流槽基座 + 警示黑黄条 + 红色脐带发射塔架）
  batch.brick(rocketX, plazaY, rocketZ, 5.4, 0.42, 5.4, dimColor(PLANET.slateDark, xray, 'dark'), {
    studs: true,
    studStep: 1.3,
  })
  // 四边黄黑工业警示边砖
  batch.brick(rocketX, plazaY + 0.42, rocketZ + 2.5, 4.6, 0.16, 0.42, dimColor(PLANET.hazardYellow, xray, 'mid'), {
    studs: true,
    studStep: 0.9,
  })
  batch.brick(rocketX, plazaY + 0.42, rocketZ - 2.5, 4.6, 0.16, 0.42, dimColor(PLANET.hazardYellow, xray, 'mid'), {
    studs: true,
    studStep: 0.9,
  })
  // 中央圆形排焰格栅
  batch.cylinder(rocketX, plazaY + 0.42, rocketZ, 1.45, 0.14, dimColor('#111622', xray, 'dark'))
  // 左侧红色发射脐带塔（Gantry Tower）
  const gx = rocketX - 2.25
  const gz = rocketZ - 0.6
  batch.brick(gx, plazaY + 0.42, gz, 1.15, 7.6, 1.15, dimColor(PLANET.legoDarkRed, xray, 'dark'))
  for (const gy of [2.2, 4.2, 6.2, 7.8]) {
    batch.brick(gx, plazaY + gy, gz, 1.32, 0.24, 1.32, dimColor(PLANET.slateLight, xray, 'mid'), {
      studs: true,
      studStep: 0.65,
    })
  }
  // 通向箭体的上层登机摆臂
  batch.brick(gx + 0.95, plazaY + 5.8, gz + 0.3, 1.4, 0.26, 0.45, dimColor(PLANET.legoWhite, xray, 'light'))

  // 🧰 工具工坊静体（高台东侧，动态工具砖放在 Dynamic）
  batch.brick(shedX, plazaY, shedZ, 4.0, 0.3, 3.2, dimColor(PLANET.slateMid, xray, 'dark'), {
    studs: true,
    studStep: 1.2,
  })
  batch.brick(shedX, plazaY + 0.3, shedZ - 1.15, 3.4, 2.25, 0.4, dimColor(PLANET.darkWood, xray, 'dark'))
  batch.brick(shedX - 1.48, plazaY + 0.3, shedZ + 1.0, 0.38, 2.25, 0.38, dimColor(PLANET.darkWoodTrim, xray, 'dark'))
  batch.brick(shedX + 1.48, plazaY + 0.3, shedZ + 1.0, 0.38, 2.25, 0.38, dimColor(PLANET.darkWoodTrim, xray, 'dark'))
  batch.brick(shedX, plazaY + 2.55, shedZ, 4.0, 0.38, 3.3, dimColor(PLANET.legoYellow, xray, 'mid'), {
    studs: true,
    studStep: 0.95,
  })
  batch.brick(shedX, plazaY + 2.93, shedZ - 0.25, 3.3, 0.34, 2.0, dimColor(PLANET.amberWarm, xray, 'mid'), {
    studs: true,
    studStep: 0.95,
  })
  batch.brick(shedX, plazaY + 2.25, shedZ + 0.95, 1.2, 0.18, 0.28, dimColor(PLANET.amberGlow, xray, 'light'), {
    emissive: dimEmissive(1.0, xray),
  })
  // 工作台
  batch.brick(shedX, plazaY + 0.3, shedZ + 0.22, 2.6, 0.74, 0.98, dimColor(PLANET.darkWoodTrim, xray, 'dark'), {
    studs: true,
    studStep: 0.85,
  })

  // 🔥 高台西侧暖光篝火休憩营地（静态石环 + 交叉木柴 + 2 条圆木长凳；动态火焰在 Dynamic）
  batch.cylinder(campX, plazaY, campZ, 1.45, 0.26, dimColor(PLANET.slateLight, xray, 'mid'))
  batch.cylinder(campX, plazaY + 0.26, campZ, 1.05, 0.12, dimColor('#1a1418', xray, 'dark'))
  batch.brick(campX, plazaY + 0.32, campZ, 1.35, 0.26, 0.32, dimColor(PLANET.darkWood, xray, 'dark'), { rotY: 0.55 })
  batch.brick(campX, plazaY + 0.32, campZ, 1.35, 0.26, 0.32, dimColor(PLANET.darkWoodTrim, xray, 'dark'), { rotY: -0.65 })
  buildLegoBench(batch, campX - 2.3, plazaY, campZ + 0.2, Math.PI * 0.5, xray)
  buildLegoBench(batch, campX + 0.2, plazaY, campZ + 2.35, 0, xray)

  // 4. 🌊 东北下沉式「星光压测港」（能量瀑布岩槽 + 深水海湾 + 凸点暗木码头 + 拱桥 + 科研船静体 + 吊机 + 灯塔 + 货箱）
  const bayW = L.bayMaxX - L.bayMinX
  const bayD = L.bayMaxZ - L.bayMinZ
  const bayCX = (L.bayMinX + L.bayMaxX) * 0.5
  const bayCZ = (L.bayMinZ + L.bayMaxZ) * 0.5

  // 港口暗蓝灰凸点防波堤围框
  batch.brick(bayCX, -0.58, bayCZ, bayW + 1.6, 0.32, bayD + 1.6, dimColor(PLANET.harborDeep, xray, 'dark'))
  batch.brick(bayCX, -0.25, L.bayMinZ - 0.6, bayW + 2.4, 0.72, 1.2, dimColor(PLANET.slateMid, xray, 'dark'), {
    studs: true,
    studStep: 1.5,
  })
  batch.brick(L.bayMaxX + 0.6, -0.25, bayCZ, 1.2, 0.72, bayD + 1.8, dimColor(PLANET.slateMid, xray, 'dark'), {
    studs: true,
    studStep: 1.5,
  })
  batch.brick(bayCX, -0.25, L.bayMaxZ + 0.6, bayW + 2.4, 0.72, 1.2, dimColor(PLANET.slateMid, xray, 'dark'), {
    studs: true,
    studStep: 1.5,
  })

  // 能量瀑布岩壁导流槽（从高台东缘 y=+2.8 倾泻入能量湾！）
  const wfX = L.citadelCX + L.citadelW * 0.5
  const wfZ = L.citadelCZ - 0.5
  batch.brick(wfX + 0.4, 0.0, wfZ - 2.2, 1.8, plazaY + 0.3, 1.1, dimColor(PLANET.slateMid, xray, 'dark'), {
    studs: true,
    studStep: 0.9,
  })
  batch.brick(wfX + 0.4, 0.0, wfZ + 2.2, 1.8, plazaY + 0.3, 1.1, dimColor(PLANET.slateMid, xray, 'dark'), {
    studs: true,
    studStep: 0.9,
  })
  batch.brick(wfX - 0.6, plazaY - 0.15, wfZ, 2.2, 0.25, 3.2, dimColor(PLANET.energyCyan, xray, 'light'), {
    emissive: dimEmissive(0.85, xray),
  })

  // 凸点暗木栈桥主码头（承载压测水井）
  batch.brick(L.wellPierCX, -0.2, L.wellPierCZ, L.wellPierW, 0.52, L.wellPierD, dimColor(PLANET.darkWood, xray, 'mid'), {
    studs: true,
    studStep: 1.45,
  })
  // 码头木桩护柱
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      batch.cylinder(
        L.wellPierCX + sx * (L.wellPierW * 0.5 - 0.35),
        -0.4,
        L.wellPierCZ + sz * (L.wellPierD * 0.5 - 0.35),
        0.34,
        1.25,
        dimColor(PLANET.darkWoodTrim, xray, 'dark'),
      )
    }
  }

  // 乐高木石拱桥（连接主干道 z=-9.1 与星光码头南缘）
  const bridgeX = 18.2
  const bridgeZStart = -9.1
  const bridgeZEnd = L.wellPierCZ + L.wellPierD * 0.5
  const bridgeSteps = 7
  const bdz = (bridgeZEnd - bridgeZStart) / bridgeSteps
  for (let i = 0; i < bridgeSteps; i++) {
    const t = (i + 0.5) / bridgeSteps
    const archY = Math.sin(t * Math.PI) * 0.85
    const bz = bridgeZStart + (i + 0.5) * bdz
    batch.brick(bridgeX, archY, bz, 4.6, 0.3, Math.abs(bdz) + 0.18, dimColor(i % 2 === 0 ? PLANET.darkWood : PLANET.sandstone, xray, 'mid'), {
      studs: true,
      studStep: 1.2,
    })
    // 桥栏杆柱
    batch.brick(bridgeX - 2.15, archY + 0.3, bz, 0.28, 0.65, 0.28, dimColor(PLANET.sandstoneDark, xray, 'dark'))
    batch.brick(bridgeX + 2.15, archY + 0.3, bz, 0.28, 0.65, 0.28, dimColor(PLANET.sandstoneDark, xray, 'dark'))
  }

  // 港口灯塔（东北岬角红白条纹乐高灯塔，旋转光束在 Dynamic）
  const { lighthouseX: lhX, lighthouseZ: lhZ } = L
  batch.brick(lhX, -0.1, lhZ, 3.2, 0.7, 3.2, dimColor(PLANET.slateMid, xray, 'dark'), { studs: true, studStep: 1.1 })
  batch.cylinder(lhX, 0.6, lhZ, 1.05, 1.5, dimColor(PLANET.legoWhite, xray, 'light'))
  batch.cylinder(lhX, 2.1, lhZ, 0.96, 1.35, dimColor(PLANET.legoRed, xray, 'mid'))
  batch.cylinder(lhX, 3.45, lhZ, 0.88, 1.35, dimColor(PLANET.legoWhite, xray, 'light'))
  batch.cylinder(lhX, 4.8, lhZ, 0.82, 1.1, dimColor(PLANET.legoRed, xray, 'mid'))
  batch.cylinder(lhX, 5.9, lhZ, 1.12, 0.32, dimColor(PLANET.slateDark, xray, 'dark'))
  batch.cylinder(lhX, 6.22, lhZ, 0.68, 0.95, dimColor(PLANET.amberGlow, xray, 'light'), {
    emissive: dimEmissive(1.0, xray),
  })
  batch.cylinder(lhX, 7.17, lhZ, 0.95, 0.45, dimColor(PLANET.legoDarkRed, xray, 'dark'))

  // 港口吊机 & 彩色乐高货箱（码头东南角）
  const hCraneX = L.wellPierCX + L.wellPierW * 0.5 - 1.5
  const hCraneZ = L.wellPierCZ + L.wellPierD * 0.5 - 0.9
  batch.brick(hCraneX, 0.32, hCraneZ, 1.35, 0.45, 1.35, dimColor(PLANET.slateDark, xray, 'dark'), {
    studs: true,
    studStep: 0.68,
  })
  batch.brick(hCraneX, 0.77, hCraneZ, 0.65, 3.9, 0.65, dimColor(PLANET.hazardYellow, xray, 'mid'))
  batch.brick(hCraneX + 1.35, 4.45, hCraneZ, 3.8, 0.42, 0.55, dimColor(PLANET.hazardYellow, xray, 'mid'), {
    studs: true,
    studStep: 0.8,
  })
  batch.brick(hCraneX + 2.85, 2.8, hCraneZ, 0.14, 1.65, 0.14, dimColor(PLANET.slateLight, xray, 'light'))
  // 彩色乐高货运集装箱
  const crateBaseX = hCraneX - 2.6
  const crateBaseZ = hCraneZ + 0.1
  batch.brick(crateBaseX, 0.32, crateBaseZ, 1.25, 0.95, 1.15, dimColor(PLANET.legoRed, xray, 'mid'), {
    studs: true,
    studStep: 0.6,
  })
  batch.brick(crateBaseX - 1.38, 0.32, crateBaseZ + 0.12, 1.15, 0.85, 1.1, dimColor(PLANET.legoBlue, xray, 'mid'), {
    studs: true,
    studStep: 0.55,
  })
  batch.brick(crateBaseX - 0.62, 1.27, crateBaseZ + 0.05, 1.05, 0.78, 0.95, dimColor(PLANET.legoYellow, xray, 'mid'), {
    studs: true,
    studStep: 0.52,
  })

  // 5. 🌋 西翼「故障隔离坞」（暗紫玄武岩凸点甲板 + 熔岩沟槽壁 + 入口警示拱门 + 工业龙门吊架 + 雷达与探照灯塔座）
  const { bugCenterX, bugPadW, bugPadD, bugPadCZ, districtStartZ } = L
  batch.brick(bugCenterX, 0.0, bugPadCZ, bugPadW, 0.28, bugPadD, dimColor(PLANET.basaltPurple, xray, 'dark'), {
    studs: true,
    studStep: 1.5,
    studHeight: 0.10,
  })
  // 熔岩隔离沟外侧暗岩围堤
  batch.brick(bugCenterX, 0.0, bugPadCZ - bugPadD * 0.5 - 0.6, bugPadW + 1.4, 0.45, 0.65, dimColor(PLANET.basaltTrim, xray, 'mid'), {
    studs: true,
    studStep: 1.3,
  })
  batch.brick(bugCenterX, 0.0, bugPadCZ + bugPadD * 0.5 + 0.6, bugPadW + 1.4, 0.45, 0.65, dimColor(PLANET.basaltTrim, xray, 'mid'), {
    studs: true,
    studStep: 1.3,
  })
  batch.brick(bugCenterX - bugPadW * 0.5 - 0.6, 0.0, bugPadCZ, 0.65, 0.45, bugPadD + 1.8, dimColor(PLANET.basaltTrim, xray, 'mid'), {
    studs: true,
    studStep: 1.3,
  })

  // 入口警示拱门
  const gateX = bugCenterX + bugPadW * 0.5 - 0.35
  batch.brick(gateX, 0.24, districtStartZ + 1.2, 0.78, 3.9, 0.78, dimColor(PLANET.slateMid, xray, 'mid'))
  batch.brick(gateX, 0.24, districtStartZ + 6.0, 0.78, 3.9, 0.78, dimColor(PLANET.slateMid, xray, 'mid'))
  batch.brick(gateX, 4.14, districtStartZ + 3.6, 0.95, 0.7, 5.8, dimColor(PLANET.legoRed, xray, 'mid'), {
    studs: true,
    studStep: 0.9,
  })
  batch.brick(gateX, 4.84, districtStartZ + 3.6, 0.7, 0.24, 4.2, dimColor(PLANET.hazardYellow, xray, 'mid'), {
    studs: true,
    studStep: 0.8,
  })

  // 工业跨场龙门吊架静体（立柱落在隔离坞南北外围护堤上，不阻挡任何地块；移动小车在 Dynamic）
  const gantryZ1 = bugPadCZ - bugPadD * 0.5 + 0.35
  const gantryZ2 = bugPadCZ + bugPadD * 0.5 - 0.35
  const gantryX = bugCenterX - 1.2
  batch.brick(gantryX, 0.24, gantryZ1, 0.85, 5.6, 0.85, dimColor(PLANET.slateLight, xray, 'mid'))
  batch.brick(gantryX, 0.24, gantryZ2, 0.85, 5.6, 0.85, dimColor(PLANET.slateLight, xray, 'mid'))
  batch.brick(gantryX, 5.84, bugPadCZ, 1.15, 0.62, bugPadD - 0.1, dimColor(PLANET.hazardYellow, xray, 'mid'), {
    studs: true,
    studStep: 1.1,
  })

  // 西北角雷达塔基座 & 两座探照灯塔柱（旋转雷达盘与探照光在 Dynamic）
  const radarX = bugCenterX - bugPadW * 0.5 - 1.8
  const radarZ = bugPadCZ - bugPadD * 0.5 + 1.2
  batch.brick(radarX, 0.0, radarZ, 2.4, 0.6, 2.4, dimColor(PLANET.basaltTrim, xray, 'mid'), { studs: true, studStep: 1.1 })
  batch.brick(radarX, 0.6, radarZ, 1.4, 3.8, 1.4, dimColor(PLANET.slateMid, xray, 'dark'))
  batch.brick(radarX, 4.4, radarZ, 1.8, 0.35, 1.8, dimColor(PLANET.slateLight, xray, 'mid'), { studs: true, studStep: 0.85 })

  const searchSpots: Array<[number, number]> = [
    [bugCenterX - bugPadW * 0.5 - 1.6, bugPadCZ + bugPadD * 0.5 - 1.2],
    [bugCenterX + bugPadW * 0.5 - 0.6, bugPadCZ - bugPadD * 0.5 + 0.8],
  ]
  for (const [sx, sz] of searchSpots) {
    batch.brick(sx, 0.0, sz, 1.4, 0.45, 1.4, dimColor(PLANET.basaltTrim, xray, 'mid'), { studs: true, studStep: 0.7 })
    batch.cylinder(sx, 0.45, sz, 0.26, 4.2, dimColor(PLANET.slateDark, xray, 'dark'))
    batch.brick(sx, 4.65, sz, 1.0, 0.28, 1.0, dimColor(PLANET.slateLight, xray, 'mid'))
  }

  // 6. 🏗️ BIU 建设村落（东翼双层半透明海晶果冻梯田 y=0 & y=+1.4 + 中央数据喷泉广场静体）
  const { issueCenterX, issueGridW, frontPadD, frontPadCZ, terraceSplitRow, terraceY, backRows } = L
  batch.brick(issueCenterX, 0.0, frontPadCZ, issueGridW + 4.4, 0.28, frontPadD, dimColor(PLANET.terracePineA, xray, 'dark'), {
    studs: true,
    studStep: 1.55,
    studHeight: 0.10,
    alpha: xray ? 0.92 : 0.74,
    emissive: dimEmissive(0.08, xray),
  })

  if (backRows > 0) {
    const backStartZ = districtStartZ + terraceSplitRow * L.pitch
    const backPadD = backRows * L.pitch + 2.2
    const backPadCZ = backStartZ + (backRows * L.pitch - L.plotGap - L.plotSize) * 0.5
    batch.brick(issueCenterX, 0.0, backPadCZ, issueGridW + 4.8, terraceY, backPadD, dimColor(PLANET.slateMid, xray, 'dark'))
    batch.brick(issueCenterX, terraceY, backPadCZ, issueGridW + 4.8, 0.28, backPadD, dimColor(PLANET.terracePineB, xray, 'mid'), {
      studs: true,
      studStep: 1.55,
      studHeight: 0.10,
      alpha: xray ? 0.92 : 0.76,
      emissive: dimEmissive(0.09, xray),
    })
    // 连接前村与后村梯田的乐高石阶
    buildLegoStairs(
      batch,
      issueCenterX,
      backStartZ - 3.1,
      backStartZ - 1.35,
      0.28,
      terraceY + 0.28,
      5.2,
      4,
      dimColor(PLANET.sandstone, xray, 'mid'),
      dimColor(PLANET.sandstoneDark, xray, 'dark'),
    )
  }

  // 中央发光乐高数据喷泉广场（静体石盘 + 喷泉池壁 + 2 张休闲长椅）
  const { fountainX: fx, fountainZ: fz } = L
  batch.brick(fx, 0.0, fz, 10.6, 0.28, 6.2, dimColor(PLANET.sandstoneDark, xray, 'dark'), {
    studs: true,
    studStep: 1.5,
    studHeight: 0.10,
  })
  batch.brick(fx, 0.28, fz, 4.4, 0.52, 4.4, dimColor(PLANET.slateLight, xray, 'mid'), {
    studs: true,
    studStep: 1.1,
  })
  batch.cylinder(fx, 0.42, fz, 1.65, 0.48, dimColor(PLANET.harborMid, xray, 'mid'), {
    alpha: 0.74,
    emissive: dimEmissive(0.75, xray),
  })
  batch.cylinder(fx, 0.78, fz, 0.52, 1.35, dimColor(PLANET.legoWhite, xray, 'light'))
  buildLegoBench(batch, fx - 3.9, 0.28, fz, Math.PI * 0.5, xray)
  buildLegoBench(batch, fx + 3.9, 0.28, fz, -Math.PI * 0.5, xray)

  // 7. 复古暖金路灯静体 + 街区入口经典翡翠管道
  const lampSpots: Array<[number, number, number, string]> = [
    [0, 0.18, -9.8, PLANET.amberWarm],
    [-18.5, 0.18, -9.8, PLANET.amberWarm],
    [13.5, 0.18, -9.8, PLANET.amberWarm],
    [0, 0.18, 7.5, PLANET.amberWarm],
    [0, 0.18, 19.5, PLANET.amberWarm],
    [fx - 4.6, 0.22, fz - 2.3, PLANET.amberGlow],
    [fx + 4.6, 0.22, fz - 2.3, PLANET.amberGlow],
    [issueCenterX, terraceY + 0.24, districtStartZ + 1.85 * L.pitch, PLANET.amberWarm],
    [citadelCX - 13.5, plazaY, citadelCZ + citadelD * 0.5 - 1.0, PLANET.amberGlow],
    [citadelCX + 13.5, plazaY, citadelCZ + citadelD * 0.5 - 1.0, PLANET.amberGlow],
  ]
  for (const [lx, ly, lz, col] of lampSpots) {
    buildLegoStreetLampStatic(batch, lx, ly, lz, col, xray)
  }

  buildWarpPipe(batch, -4.4, 0, -2.6, 2.2, dimColor(PLANET.pipeGreen, xray, 'mid'), dimColor(PLANET.pipeRim, xray, 'light'))
  buildWarpPipe(batch, 4.4, 0, -2.6, 2.2, dimColor(PLANET.pipeGreen, xray, 'mid'), dimColor(PLANET.pipeRim, xray, 'light'))

  // 8. 外围异星松树林 + 荧光乐高蘑菇点缀
  const rnd = (i: number, salt: number) => {
    const v = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453
    return v - Math.floor(v)
  }
  for (let i = 0; i < 8; i++) {
    const tz = islandMinZ + 12 + i * 5.8
    if (tz > islandMaxZ - 11) continue
    buildAlienPineTree(batch, islandMinX + 3.6 + rnd(i, 1) * 3.8, 0, tz, i, xray)
  }
  for (let i = 0; i < 8; i++) {
    const tz = -1.5 + i * 4.4
    if (tz > islandMaxZ - 11) continue
    buildAlienPineTree(batch, islandMaxX - 3.6 - rnd(i, 3) * 3.6, 0, tz, i + 1, xray)
  }
  for (let i = 0; i < 9; i++) {
    const tx = islandMinX + 13 + (i / 8) * (islandW - 26)
    buildAlienPineTree(batch, tx, 0, islandMaxZ - 3.4 - rnd(i, 5) * 2.2, i + 2, xray)
  }
  // 荧光果冻乐高蘑菇（青/紫/暖金半透明发光凸点菌盖）
  const mushCols = [PLANET.crystalCyan, PLANET.crystalViolet, PLANET.amberGlow, PLANET.legoRed]
  for (let i = 0; i < 12; i++) {
    const mx = islandMinX + 13 + rnd(i, 7) * (islandW - 26)
    const mz = islandMaxZ - 6.2 + rnd(i, 8) * 2.6
    batch.cylinder(mx, 0, mz, 0.22, 0.48, dimColor(PLANET.legoWhite, xray, 'light'))
    batch.brick(mx, 0.48, mz, 0.88, 0.36, 0.88, dimColor(mushCols[i % mushCols.length]!, xray, 'light'), {
      studs: true,
      studStep: 0.42,
      studColor: dimColor(PLANET.legoWhite, xray, 'light'),
      alpha: 0.78,
      emissive: dimEmissive(0.62, xray),
    })
  }
}

/* ==================== 动态构件（建筑动效、载具、小人、地块、水井、光束） ==================== */

/** 搭建轨道乐高卫星 + 微缩陨石星环（随 planet.level 解锁更多卫星与信标！） */
function buildOrbitingSpaceRing(batch: LegoBatch, L: PlanetLayout, planetLevel: number, time: number, xray: boolean) {
  const cx = L.islandCX
  const cz = L.islandCZ - 2
  const ringRx = Math.max(L.islandW * 0.56, 56)
  const ringRz = Math.max(L.islandD * 0.56, 44)

  // 16 颗微缩乐高陨石缓慢环绕星球
  const asteroidCount = 16
  for (let i = 0; i < asteroidCount; i++) {
    const baseAngle = (i / asteroidCount) * Math.PI * 2 + time * 0.08
    const radialJitter = ((i * 7) % 5 - 2) * 2.1
    const ax = cx + Math.cos(baseAngle) * (ringRx + radialJitter)
    const az = cz + Math.sin(baseAngle) * (ringRz + radialJitter * 0.8)
    const ay = 16.5 + Math.sin(baseAngle * 2 + i) * 3.2
    const sz = 0.85 + (i % 3) * 0.35
    const col = i % 4 === 0 ? PLANET.crystalViolet : i % 3 === 0 ? PLANET.crystalCyan : PLANET.slateLight
    const isCrystal = i % 3 === 0 || i % 4 === 0
    batch.brick(ax, ay, az, sz * 1.2, sz, sz, dimColor(col, xray, 'mid'), {
      rotY: time * 0.6 + i,
      studs: !isCrystal,
      studStep: sz * 0.9,
      emissive: isCrystal ? dimEmissive(0.78, xray) : 0,
    })
  }

  // 乐高轨道卫星（Lv.1=1颗, Lv.2-3=2颗, Lv.4+=3颗）
  const satCount = planetLevel >= 4 ? 3 : planetLevel >= 2 ? 2 : 1
  for (let s = 0; s < satCount; s++) {
    const angle = time * (0.19 + s * 0.04) + (s * Math.PI * 2) / satCount
    const sx = cx + Math.cos(angle) * (ringRx * 0.86)
    const sz = cz + Math.sin(angle) * (ringRz * 0.86)
    const sy = 21.0 + s * 2.8 + Math.sin(angle + s) * 2.6
    const rotY = -angle + Math.PI * 0.5
    const cos = Math.cos(rotY)
    const sin = Math.sin(rotY)
    const put = (lx: number, ly: number, lz: number, w: number, h: number, d: number, col: string, opts?: { studs?: boolean; emissive?: number }) => {
      batch.brick(sx + lx * cos + lz * sin, sy + ly, sz - lx * sin + lz * cos, w, h, d, col, {
        rotY,
        studs: opts?.studs,
        studStep: 0.72,
        emissive: opts?.emissive,
      })
    }
    // 卫星金色核心舱 + 暗灰底座
    put(0, 0, 0, 1.5, 1.35, 1.5, dimColor(PLANET.amberGlow, xray, 'mid'), { studs: true, emissive: dimEmissive(0.35, xray) })
    put(0, -0.35, 0, 1.1, 0.35, 1.1, dimColor(PLANET.slateMid, xray, 'dark'))
    // 两侧乐高深蓝太阳能帆板（带凸点）
    put(-2.35, 0.35, 0, 2.7, 0.2, 1.25, dimColor(PLANET.legoBlue, xray, 'mid'), { studs: true, emissive: dimEmissive(0.28, xray) })
    put(2.35, 0.35, 0, 2.7, 0.2, 1.25, dimColor(PLANET.legoBlue, xray, 'mid'), { studs: true, emissive: dimEmissive(0.28, xray) })
    // 白色通信锅 & 闪烁信标灯
    put(0, 1.35, 0.3, 0.9, 0.3, 0.9, dimColor(PLANET.legoWhite, xray, 'light'))
    const blink = Math.sin(time * 4.5 + s * 2.1) > 0 ? 1.0 : 0.3
    put(0, 1.7, 0.3, 0.34, 0.42, 0.34, dimColor(PLANET.crystalCyan, xray, 'light'), {
      emissive: dimEmissive(blink, xray),
    })
  }

  // 星球地底旋转晶核（y = -11.4）
  batch.brick(cx, -11.4 + Math.sin(time * 2.2) * 0.25, cz, 2.4, 2.4, 2.4, dimColor(PLANET.crystalCyan, xray, 'light'), {
    rotY: time * 0.7,
    emissive: dimEmissive(0.95, xray),
  })
  batch.brick(cx, -11.8 + Math.sin(time * 2.2 + 1) * 0.2, cz, 1.6, 3.2, 1.6, dimColor(PLANET.crystalViolet, xray, 'light'), {
    rotY: -time * 0.9,
    emissive: dimEmissive(0.9, xray),
  })
}

/** 搭建可发射的经典红白乐高火箭（支持 rocketLaunchProgress 0..1 点火起飞！） */
function buildLegoRocket(
  batch: LegoBatch,
  rx: number,
  baseY: number,
  rz: number,
  progress: number,
  time: number,
  hovered: boolean,
  xray: boolean,
): Vec3 {
  const p = clamp(progress, 0, 1)
  const launching = p > 0.001
  const ignitionPhase = p > 0 && p < 0.22
  const flightT = p > 0.18 ? (p - 0.18) / 0.82 : 0
  const liftY = flightT > 0 ? Math.pow(flightT, 2.25) * 76 : 0
  const rumbleX = launching && flightT < 0.35 ? Math.sin(time * 58) * 0.14 * (1 - flightT * 2.5) : 0
  const rumbleZ = launching && flightT < 0.35 ? Math.cos(time * 51) * 0.14 * (1 - flightT * 2.5) : 0
  const spin = flightT > 0 ? flightT * Math.PI * 1.4 : 0
  const cos = Math.cos(spin)
  const sin = Math.sin(spin)
  const x = rx + rumbleX
  const y = baseY + 0.56 + liftY + (hovered && !launching ? 0.2 : 0)
  const z = rz + rumbleZ

  const put = (
    lx: number,
    ly: number,
    lz: number,
    w: number,
    h: number,
    d: number,
    col: string,
    opts?: { studs?: boolean; emissive?: number; alpha?: number },
  ) => {
    batch.brick(x + lx * cos + lz * sin, y + ly, z - lx * sin + lz * cos, w, h, d, col, {
      rotY: spin,
      studs: opts?.studs,
      studStep: 0.72,
      emissive: opts?.emissive,
      alpha: opts?.alpha,
    })
  }

  if (hovered && !launching) {
    batch.brick(rx, baseY + 0.45, rz, 5.7, 0.14, 5.7, PLANET.amberGlow, { alpha: 0.78, emissive: 0.95 })
  }

  // 4 片红色稳定尾翼
  const finCol = dimColor(PLANET.legoRed, xray, 'mid')
  put(-1.18, 0.0, 0, 0.72, 1.85, 0.34, finCol, { studs: true })
  put(1.18, 0.0, 0, 0.72, 1.85, 0.34, finCol, { studs: true })
  put(0, 0.0, -1.18, 0.34, 1.85, 0.72, finCol, { studs: true })
  put(0, 0.0, 1.18, 0.34, 1.85, 0.72, finCol, { studs: true })

  // 发动机喷口 + 一级助推箭体（红白黑乐高土星风格）
  batch.cylinder(x, y, z, 0.78, 0.55, dimColor(PLANET.slateDark, xray, 'dark'))
  batch.cylinder(x, y + 0.55, z, 0.95, 2.4, dimColor(PLANET.legoWhite, xray, 'light'))
  batch.cylinder(x, y + 2.95, z, 0.98, 0.58, dimColor(PLANET.slateDark, xray, 'dark'))
  batch.cylinder(x, y + 3.53, z, 0.92, 2.0, dimColor(PLANET.legoWhite, xray, 'light'))
  // 发光青色太空舱舷窗
  put(0, 4.15, 0.92, 0.56, 0.56, 0.16, PLANET.energyCyan, { emissive: 1.0 })
  put(0, 4.15, -0.92, 0.56, 0.56, 0.16, PLANET.energyCyan, { emissive: 1.0 })
  // 红色尖锥整流罩 + 金色避雷针
  batch.cylinder(x, y + 5.53, z, 0.76, 0.9, dimColor(PLANET.legoRed, xray, 'mid'))
  batch.cylinder(x, y + 6.43, z, 0.48, 0.78, dimColor(PLANET.legoRed, xray, 'mid'))
  batch.cylinder(x, y + 7.21, z, 0.14, 0.85, PLANET.amberGlow, { emissive: launching ? 1.0 : dimEmissive(0.65, xray) })

  // 点火尾焰积木与翻滚蒸气云
  if (launching) {
    const flameLen = ignitionPhase ? 1.4 + Math.sin(time * 32) * 0.4 : 3.8 + Math.sin(time * 28) * 0.9
    batch.cylinder(x, y - flameLen * 0.55, z, 0.62, flameLen, '#fff3b0', { emissive: 1.0 })
    batch.cylinder(x, y - flameLen * 0.9, z, 0.88, flameLen * 0.85, PLANET.lavaOrange, { alpha: 0.92, emissive: 1.0 })
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + time * 4.5
      const r = 0.8 + ((time * 3.2 + i * 0.37) % 1.8) * 1.4
      const py = Math.max(baseY + 0.5, y - 0.8 - (i % 3) * 0.6)
      batch.brick(rx + Math.cos(a) * r, py, rz + Math.sin(a) * r, 0.72, 0.62, 0.72, i % 2 === 0 ? '#ffe599' : PLANET.lavaGold, {
        alpha: 0.85,
        emissive: 0.95,
      })
    }
    batch.light(x, Math.max(baseY + 2.5, y - 1.5), z, PLANET.lavaGold, 36, 2.8)
  }

  return [x, y + 8.4, z]
}

/** 搭建 1 个经典乐高人仔（支持步态动画、手持工具、忙碌悬浮金砖） */
function buildLegoMinifig(
  batch: LegoBatch,
  x: number,
  y: number,
  z: number,
  opts: {
    role: FarmerRole
    bound: boolean
    busy: boolean
    moving?: boolean
    time: number
    scale?: number
    facing?: number
    hovered?: boolean
  },
) {
  const s = opts.scale ?? 1
  const rot = opts.facing ?? 0
  const cos = Math.cos(rot)
  const sin = Math.sin(rot)
  const activeAnim = opts.busy || Boolean(opts.moving)
  const hop = activeAnim ? Math.abs(Math.sin(opts.time * 8.5)) * 0.32 * s : Math.sin(opts.time * 2.2 + x) * 0.03 * s
  const armSwing = activeAnim ? Math.sin(opts.time * 11.5) * 0.26 * s : 0
  const by = y + hop

  const put = (
    lx: number,
    ly: number,
    lz: number,
    w: number,
    h: number,
    d: number,
    color: string,
    brickOpts?: { studs?: boolean; studStep?: number; emissive?: number },
  ) => {
    const wx = x + (lx * cos + lz * sin) * s
    const wz = z + (-lx * sin + lz * cos) * s
    batch.brick(wx, by + ly * s, wz, w * s, h * s, d * s, color, {
      rotY: rot,
      studs: brickOpts?.studs,
      studStep: brickOpts?.studStep ? brickOpts.studStep * s : undefined,
      emissive: brickOpts?.emissive,
    })
  }

  const shirt = opts.bound ? ROLE_SHIRT[opts.role] : '#64748b'
  const pants = opts.bound ? '#1d4ed8' : '#475569'
  const head = opts.bound ? '#f5b800' : '#cbd5e1'
  const hat = opts.bound ? ROLE_HAT[opts.role] : '#64748b'
  const glow = opts.hovered ? 0.28 : 0

  if (opts.busy || opts.hovered) {
    batch.brick(x, y + 0.03, z, 1.7 * s, 0.1 * s, 1.7 * s, opts.busy ? PLANET.energyCyan : PLANET.amberGlow, {
      alpha: 0.8,
      emissive: 0.92,
    })
  }

  const stepL = activeAnim ? Math.sin(opts.time * 11.5) * 0.17 : 0
  put(-0.22, 0.0, stepL, 0.34, 0.65, 0.42, pants, { emissive: glow })
  put(0.22, 0.0, -stepL, 0.34, 0.65, 0.42, pants, { emissive: glow })
  put(0, 0.62, 0, 0.84, 0.16, 0.46, '#1e3a8a', { emissive: glow })
  put(0, 0.78, 0, 0.86, 0.72, 0.48, shirt, { emissive: glow })
  put(-0.2, 0.84, 0.25, 0.14, 0.5, 0.06, pants)
  put(0.2, 0.84, 0.25, 0.14, 0.5, 0.06, pants)
  put(-0.2, 0.96, 0.29, 0.1, 0.1, 0.04, PLANET.amberGlow, { emissive: 0.35 })
  put(0.2, 0.96, 0.29, 0.1, 0.1, 0.04, PLANET.amberGlow, { emissive: 0.35 })

  put(-0.56, 0.84 + armSwing, 0.06, 0.24, 0.56, 0.26, shirt, { emissive: glow })
  put(-0.56, 0.68 + armSwing, 0.1, 0.22, 0.2, 0.22, PLANET.legoWhite)
  put(0.56, 0.84 - armSwing, 0.06, 0.24, 0.56, 0.26, shirt, { emissive: glow })
  put(0.56, 0.68 - armSwing, 0.1, 0.22, 0.2, 0.22, PLANET.legoWhite)

  if (opts.bound) {
    const toolColor =
      opts.role === 'fixer'
        ? PLANET.lavaOrange
        : opts.role === 'verifier'
          ? PLANET.energyCyan
          : opts.role === 'scout'
            ? PLANET.amberGlow
            : PLANET.emeraldOk
    put(0.62, 0.72 - armSwing, 0.36, 0.16, 0.16, 0.55, PLANET.darkWood)
    put(0.62, 0.76 - armSwing, 0.62, 0.34, 0.34, 0.32, toolColor, { emissive: opts.busy ? 1.0 : 0.5 })
  }

  batch.cylinder(x, by + 1.52 * s, z, 0.36 * s, 0.56 * s, head, { emissive: glow })
  put(-0.14, 1.76, 0.35, 0.09, 0.12, 0.06, '#0f172a')
  put(0.14, 1.76, 0.35, 0.09, 0.12, 0.06, '#0f172a')
  put(0, 2.04, 0.08, 1.16, 0.14, 1.28, hat, { emissive: glow })
  put(0, 2.18, 0, 0.78, 0.34, 0.78, hat, { studs: true, studStep: 0.74, emissive: glow })
  put(0, 2.26, 0.4, 0.28, 0.22, 0.06, PLANET.legoWhite)

  if (opts.busy) {
    const bob = Math.sin(opts.time * 6.5) * 0.14
    put(0, 2.86 + bob, 0, 0.62, 0.62, 0.62, PLANET.amberGlow, { emissive: 0.95 })
  }
}

/** 搭建星光压测港性能水井（带凸点石基 + 3D 垂直指标柱 + 3D 趋势箭头砖！） */
function buildLegoWell(
  batch: LegoBatch,
  cx: number,
  baseY: number,
  cz: number,
  opts: {
    passed: boolean | null
    running: boolean
    hovered: boolean
    selected: boolean
    dropHighlight: boolean
    latest: number | null
    threshold: number | null
    trend?: 'up' | 'down' | 'flat'
    time: number
    castLight: boolean
    xray: boolean
  },
) {
  const alarm = opts.passed === false
  const critical = alarm || opts.running || opts.selected || opts.hovered || opts.dropHighlight
  const waterHex = alarm ? PLANET.crimsonAlert : PLANET.energyCyan
  const liftY = opts.hovered || opts.dropHighlight ? 0.26 : 0
  const y = baseY + liftY

  if (opts.selected || opts.hovered || opts.dropHighlight) {
    const halo = opts.dropHighlight ? PLANET.emeraldOk : opts.selected ? PLANET.amberGlow : PLANET.energyCyan
    batch.brick(cx, baseY + 0.04, cz, 3.6, 0.14, 3.6, halo, {
      alpha: 0.85,
      emissive: 0.95,
    })
  }

  // 凸点暗蓝灰石基 + 管道井身
  batch.brick(cx, y, cz, 3.1, 0.3, 3.1, opts.xray && !critical ? PLANET.xrayMid : PLANET.slateMid, {
    studs: true,
    studStep: 1.0,
  })
  buildWarpPipe(
    batch,
    cx,
    y + 0.3,
    cz,
    1.25,
    alarm ? PLANET.legoDarkRed : opts.xray && !critical ? PLANET.xrayLight : PLANET.pipeGreen,
    alarm ? PLANET.crimsonAlert : opts.xray && !critical ? PLANET.slateLight : PLANET.pipeRim,
  )

  // 果冻透明发光水面
  const waveY = y + 1.98 + Math.sin(opts.time * (opts.running ? 9 : 2.8) + cx) * 0.06
  batch.cylinder(cx, waveY, cz, 0.74, 0.22, waterHex, {
    alpha: 0.72,
    emissive: alarm || opts.running ? 0.9 : dimEmissive(0.68, opts.xray),
  })

  // 3D 果冻透明垂直指标柱（高度 = latest / threshold）
  const ratio =
    opts.latest != null && opts.threshold != null && opts.threshold > 0
      ? Math.max(0.18, Math.min(1.5, opts.latest / opts.threshold))
      : 0.35
  const gaugeH = 0.72 + ratio * 2.25
  const gaugeColor = alarm ? PLANET.crimsonAlert : ratio > 0.75 ? PLANET.amberGlow : PLANET.emeraldOk
  batch.brick(cx + 1.24, y + 0.3, cz - 0.95, 0.46, gaugeH, 0.46, gaugeColor, {
    studs: true,
    studStep: 0.44,
    alpha: 0.76,
    emissive: opts.xray && !critical ? 0.3 : 0.72,
  })
  // 阈值刻度白环
  batch.brick(cx + 1.24, y + 0.3 + 2.95, cz - 0.95, 0.58, 0.12, 0.58, PLANET.legoWhite, { emissive: 0.55 })

  // 3D 果冻趋势指示箭头砖（up / down / flat）
  if (opts.trend) {
    const tx = cx - 1.24
    const tz = cz - 0.95
    const ty = y + 1.75 + Math.sin(opts.time * 3.4 + cx) * 0.14
    if (opts.trend === 'up') {
      const col = alarm ? PLANET.crimsonAlert : PLANET.amberWarm
      batch.brick(tx, ty, tz, 0.22, 0.52, 0.22, col, { alpha: 0.78, emissive: 0.8 })
      batch.brick(tx, ty + 0.48, tz, 0.58, 0.22, 0.22, col, { alpha: 0.78, emissive: 0.85 })
      batch.brick(tx, ty + 0.68, tz, 0.3, 0.2, 0.22, col, { alpha: 0.78, emissive: 0.85 })
    } else if (opts.trend === 'down') {
      const col = PLANET.emeraldOk
      batch.brick(tx, ty + 0.38, tz, 0.22, 0.52, 0.22, col, { alpha: 0.78, emissive: 0.8 })
      batch.brick(tx, ty + 0.2, tz, 0.58, 0.22, 0.22, col, { alpha: 0.78, emissive: 0.85 })
      batch.brick(tx, ty, tz, 0.3, 0.2, 0.22, col, { alpha: 0.78, emissive: 0.85 })
    } else {
      batch.brick(tx, ty + 0.35, tz, 0.62, 0.2, 0.22, PLANET.energyCyan, { alpha: 0.78, emissive: 0.75 })
    }
  }

  if (opts.castLight) {
    batch.light(cx, y + 2.5, cz, waterHex, 18, alarm ? 1.85 : 1.25)
  }

  if (opts.running) {
    for (let i = 0; i < 6; i++) {
      const phase = (opts.time * 2.6 + i / 6) % 1
      const angle = i * 1.05 + opts.time * 2.2
      const r = 0.26 + phase * 0.95
      const py = y + 2.1 + phase * 2.2 - phase * phase * 1.3
      batch.brick(cx + Math.cos(angle) * r, py, cz + Math.sin(angle) * r, 0.28, 0.28, 0.28, PLANET.energyCyan, {
        emissive: 1.0,
      })
    }
  }

  // X-Ray 高亮遥测光柱
  if (opts.xray && (alarm || opts.running)) {
    batch.cylinder(cx, y + 2.8, cz, 0.22, 10.5, alarm ? PLANET.crimsonAlert : PLANET.energyCyan, {
      alpha: 0.62,
      emissive: 1.0,
    })
  }
}

/**
 * 搭建 BIU 建设村落实心彩色乐高研发舱/塔楼（#Issue）：
 * 即使在 todo 阶段也是实心饱满的彩色屋顶野外研发舱（带暖光圆舷窗、屋顶小旗与悬浮金问号砖，彻底告别空心细线框！）
 */
function buildBiuIssuePod(
  batch: LegoBatch,
  cx: number,
  y: number,
  cz: number,
  stage: FarmItem['stage'],
  progress: number,
  colorIdx: number,
  time: number,
  xray: boolean,
  isBusy: boolean,
) {
  const roof = POD_ROOF_PALETTE[colorIdx % POD_ROOF_PALETTE.length]!
  const dim = xray && !isBusy
  const wallCol = dim ? PLANET.xrayLight : PLANET.legoWhite
  const baseCol = dim ? PLANET.xrayMid : PLANET.slateMid
  const roofMain = dim ? PLANET.xrayLight : roof.main
  const roofDark = dim ? PLANET.xrayMid : roof.dark

  if (stage === 'todo') {
    // 实心饱满的乐高研发先锋舱（Starter Field Pod）：凸点底座 + 实心墙体 + 彩色凸点斜顶 + 暖光舷窗 + 小旗 + 悬浮金问号砖
    batch.brick(cx, y, cz, 2.7, 0.26, 2.7, baseCol, { studs: true, studStep: 0.9 })
    batch.brick(cx, y + 0.26, cz, 2.25, 1.32, 2.15, wallCol)
    // 暗蓝灰科技底座腰线
    batch.brick(cx, y + 0.26, cz, 2.34, 0.36, 2.24, dim ? PLANET.xrayDark : PLANET.slateMid)
    // 正面暖光圆舷窗与门框
    batch.brick(cx - 0.52, y + 0.42, cz + 1.1, 0.62, 0.92, 0.14, roofDark)
    batch.brick(cx + 0.48, y + 0.78, cz + 1.1, 0.56, 0.56, 0.16, dim ? PLANET.xrayLight : PLANET.amberWarm, {
      emissive: dim ? 0.15 : 0.95,
    })
    // 透明果冻彩色凸点屋顶（哑光白墙 + 晶莹透光果冻屋顶！）
    batch.brick(cx, y + 1.58, cz, 2.6, 0.38, 2.45, roofMain, { studs: true, studStep: 0.85, alpha: dim ? 0.95 : 0.78, emissive: dim ? 0.05 : 0.22 })
    batch.brick(cx, y + 1.96, cz, 1.75, 0.34, 1.65, roofDark, { studs: true, studStep: 0.8, alpha: dim ? 0.95 : 0.8, emissive: dim ? 0.05 : 0.18 })
    // 屋顶彩色小旗
    batch.cylinder(cx + 0.78, y + 2.3, cz - 0.5, 0.08, 1.05, dim ? PLANET.xrayLight : PLANET.slateLight)
    batch.brick(cx + 1.08, y + 2.95, cz - 0.5, 0.62, 0.34, 0.12, roofMain, {
      alpha: 0.82,
      emissive: dim ? 0.1 : 0.42,
    })
    // 悬浮旋转果冻金问号砖
    const bob = Math.sin(time * 3.4 + cx * 0.5) * 0.16
    batch.brick(cx - 0.15, y + 2.72 + bob, cz, 0.66, 0.66, 0.66, dim ? PLANET.xrayLight : PLANET.amberGlow, {
      rotY: time * 1.15 + colorIdx,
      alpha: 0.78,
      emissive: dim ? 0.2 : 0.78,
    })
    return
  }

  if (stage === 'active') {
    // 施工中研发实验室：1.5 层实心主体 + 果冻彩色雨棚 + 双暖窗 + 旋转黄吊机
    const wallH = 1.6 + clamp(progress, 0.2, 1) * 0.85
    batch.brick(cx, y, cz, 2.75, 0.26, 2.75, baseCol, { studs: true, studStep: 0.9 })
    batch.brick(cx, y + 0.26, cz, 2.32, wallH, 2.2, wallCol, { studs: true, studStep: 1.1 })
    batch.brick(cx, y + 0.55, cz + 1.12, 0.82, 1.0, 0.14, roofMain, { alpha: 0.8, emissive: 0.2 })
    batch.brick(cx + 0.74, y + 0.85, cz + 1.12, 0.56, 0.56, 0.14, PLANET.amberWarm, {
      alpha: 0.82,
      emissive: dim ? 0.2 : 0.82,
    })
    batch.brick(cx - 0.74, y + 0.85, cz + 1.12, 0.56, 0.56, 0.14, PLANET.energyCyan, {
      alpha: 0.82,
      emissive: dim ? 0.25 : 0.8,
    })
    const craneRot = Math.sin(time * 1.3 + cx) * 0.48
    batch.brick(cx + 0.85, y + 0.26 + wallH, cz - 0.65, 0.32, 1.4, 0.32, PLANET.hazardYellow)
    batch.brick(cx + 0.42, y + 1.54 + wallH, cz - 0.65, 1.72, 0.26, 0.28, PLANET.hazardYellow, {
      rotY: craneRot,
      emissive: 0.45,
    })
    return
  }

  if (stage === 'verifying') {
    // 待验收穹顶研发站：双层透明果冻彩色屋顶 + 发光青色检测窗 + 旋转果冻验证晶石
    batch.brick(cx, y, cz, 2.78, 0.26, 2.78, baseCol, { studs: true, studStep: 0.9 })
    batch.brick(cx, y + 0.26, cz, 2.34, 1.95, 2.24, wallCol)
    batch.brick(cx, y + 0.9, cz + 1.15, 1.25, 0.76, 0.15, PLANET.energyCyan, { alpha: 0.8, emissive: 0.85 })
    batch.brick(cx, y + 2.21, cz, 2.76, 0.44, 2.58, roofMain, { studs: true, studStep: 0.88, alpha: 0.76, emissive: 0.24 })
    batch.brick(cx, y + 2.65, cz, 1.9, 0.4, 1.75, roofDark, { studs: true, studStep: 0.82, alpha: 0.78, emissive: 0.22 })
    const dropY = y + 3.45 + Math.sin(time * 4.2 + cx) * 0.18
    batch.brick(cx, dropY, cz, 0.64, 0.64, 0.64, PLANET.energyCyan, {
      rotY: time * 1.9,
      alpha: 0.74,
      emissive: 0.85,
    })
    return
  }

  // done（已成熟）：高耸双层亮灯 BIU 研发塔楼 + 四面琥珀暖窗 + 透明果冻彩顶 + 烟囱 + 悬浮果冻无敌金星
  batch.brick(cx, y, cz, 2.85, 0.28, 2.85, baseCol, { studs: true, studStep: 0.9 })
  batch.brick(cx, y + 0.28, cz, 2.42, 2.85, 2.32, wallCol)
  batch.brick(cx, y + 1.65, cz, 2.52, 0.22, 2.42, dim ? PLANET.xrayDark : PLANET.slateMid)
  const winEm = dim ? 0.16 : 0.85
  const winCol = dim ? PLANET.xrayLight : PLANET.amberWarm
  for (const wy of [0.76, 1.98]) {
    batch.brick(cx, y + wy, cz + 1.2, 1.5, 0.62, 0.14, winCol, { alpha: 0.84, emissive: winEm })
    batch.brick(cx, y + wy, cz - 1.2, 1.5, 0.62, 0.14, winCol, { alpha: 0.84, emissive: winEm })
    batch.brick(cx + 1.24, y + wy, cz, 0.14, 0.62, 1.42, winCol, { alpha: 0.84, emissive: winEm })
    batch.brick(cx - 1.24, y + wy, cz, 0.14, 0.62, 1.42, winCol, { alpha: 0.84, emissive: winEm })
  }
  batch.brick(cx, y + 3.13, cz, 2.85, 0.46, 2.7, roofMain, { studs: true, studStep: 0.9, alpha: dim ? 0.95 : 0.76, emissive: dim ? 0.05 : 0.24 })
  batch.brick(cx, y + 3.59, cz, 1.95, 0.44, 1.85, roofDark, { studs: true, studStep: 0.85, alpha: dim ? 0.95 : 0.78, emissive: dim ? 0.05 : 0.2 })
  // 烟囱 & 天线
  batch.brick(cx + 0.74, y + 3.59, cz - 0.48, 0.48, 0.98, 0.48, dim ? PLANET.xrayMid : PLANET.legoDarkRed)
  // 悬浮果冻无敌金星
  batch.brick(cx, y + 4.65 + Math.sin(time * 3.8 + cx) * 0.16, cz, 0.58, 0.58, 0.58, dim ? PLANET.xrayLight : PLANET.amberGlow, {
    rotY: time * 2.0,
    alpha: 0.76,
    emissive: dim ? 0.18 : 0.88,
  })
}

/** 搭建西翼严重度分级乐高赛博甲虫 + 3D 重试次数警告叠栈 */
function buildLegoCyberBeetle(
  batch: LegoBatch,
  cx: number,
  y: number,
  cz: number,
  opts: {
    severity?: string
    fused: boolean
    stage: FarmItem['stage']
    retries: number
    time: number
    castLight: boolean
    xray: boolean
    isBusy: boolean
  },
) {
  if (opts.stage === 'done') {
    const dim = opts.xray && !opts.isBusy
    const bob = Math.sin(opts.time * 3.4 + cx) * 0.14
    batch.brick(cx, y, cz, 1.7, 0.32, 1.7, dim ? PLANET.xrayMid : PLANET.slateLight, { studs: true, studStep: 0.82 })
    const sy = y + 0.76 + bob
    batch.brick(cx, sy, cz, 1.12, 0.36, 0.44, dim ? PLANET.xrayLight : PLANET.emeraldOk, {
      rotY: opts.time * 1.4,
      alpha: 0.74,
      emissive: dim ? 0.15 : 0.76,
    })
    batch.brick(cx, sy, cz, 0.44, 0.36, 1.12, dim ? PLANET.xrayLight : PLANET.emeraldOk, {
      rotY: opts.time * 1.4,
      alpha: 0.74,
      emissive: dim ? 0.15 : 0.76,
    })
    batch.brick(cx, sy + 0.42, cz, 0.48, 0.48, 0.48, dim ? PLANET.xrayLight : PLANET.amberGlow, {
      rotY: -opts.time * 1.8,
      alpha: 0.76,
      emissive: dim ? 0.18 : 0.88,
    })
    return
  }

  const isP0 = opts.severity === 'P0' || opts.fused
  const s = isP0 ? 1.2 : opts.severity === 'P1' ? 0.98 : 0.8
  const shell = isP0 ? PLANET.legoRed : opts.severity === 'P1' ? PLANET.lavaOrange : PLANET.legoYellow
  const dark = '#161328'
  const shakeX = opts.fused ? Math.sin(opts.time * 26) * 0.12 : Math.sin(opts.time * 2.8 + cx) * 0.06
  const rot = Math.sin(opts.time * 2.2 + cz) * 0.24
  const cos = Math.cos(rot)
  const sin = Math.sin(rot)
  const bx = cx + shakeX

  const put = (
    lx: number,
    ly: number,
    lz: number,
    w: number,
    h: number,
    d: number,
    color: string,
    bOpts?: { studs?: boolean; studStep?: number; emissive?: number; alpha?: number },
  ) => {
    batch.brick(bx + (lx * cos + lz * sin) * s, y + ly * s, cz + (-lx * sin + lz * cos) * s, w * s, h * s, d * s, color, {
      rotY: rot,
      studs: bOpts?.studs,
      studStep: bOpts?.studStep ? bOpts.studStep * s : undefined,
      emissive: bOpts?.emissive,
      alpha: bOpts?.alpha,
    })
  }

  const legWiggle = Math.sin(opts.time * 9 + cx) * 0.06
  for (const lz of [-0.46, 0, 0.46]) {
    put(-0.9, 0.04 + (lz === 0 ? legWiggle : -legWiggle), lz, 0.46, 0.22, 0.2, dark)
    put(0.9, 0.04 + (lz === 0 ? -legWiggle : legWiggle), lz, 0.46, 0.22, 0.2, dark)
  }

  // 透明果冻红宝石/琥珀乐高凸点背甲 + 白色尖刺
  put(0, 0.16, 0, 1.5, 0.56, 1.56, shell, { studs: true, studStep: 0.72, alpha: 0.76, emissive: isP0 ? 0.34 : 0.22 })
  put(0, 0.72, -0.04, 1.14, 0.42, 1.16, shell, { studs: true, studStep: 0.56, alpha: 0.76, emissive: isP0 ? 0.34 : 0.22 })
  put(-0.34, 1.14, -0.26, 0.24, 0.24, 0.24, PLANET.legoWhite)
  put(0.34, 1.14, 0.22, 0.24, 0.24, 0.24, PLANET.legoWhite)
  put(0, 1.14, 0.28, 0.24, 0.26, 0.24, PLANET.legoWhite)

  // 黑脑袋 + 赛博发光复眼
  put(0, 0.26, 0.92, 0.88, 0.56, 0.56, dark)
  const eyeColor = isP0 ? PLANET.crimsonAlert : PLANET.amberGlow
  put(-0.22, 0.5, 1.2, 0.24, 0.24, 0.08, eyeColor, { emissive: 1.0 })
  put(0.22, 0.5, 1.2, 0.24, 0.24, 0.08, eyeColor, { emissive: 1.0 })

  // 3D 重试警告堆叠栈（retries > 0）
  const stackN = Math.min(5, Math.max(0, opts.retries))
  for (let r = 0; r < stackN; r++) {
    const stackCol = r >= 2 ? PLANET.crimsonAlert : PLANET.lavaGold
    batch.brick(cx - 1.32, y + 0.08 + r * 0.42, cz - 1.2, 0.34, 0.34, 0.34, stackCol, {
      studs: r === stackN - 1,
      studStep: 0.32,
      emissive: 0.92,
    })
  }

  if (opts.stage === 'verifying') {
    batch.brick(bx + 0.76, y + 1.68 + Math.sin(opts.time * 4) * 0.14, cz, 0.52, 0.52, 0.52, PLANET.energyCyan, {
      rotY: opts.time * 2,
      emissive: 1.0,
    })
  }

  if (isP0) {
    const flash = 0.65 + Math.max(0, Math.sin(opts.time * (opts.fused ? 12 : 5))) * 0.55
    batch.cylinder(bx, y + 1.38 * s, cz, 0.28, 0.66, PLANET.crimsonAlert, { emissive: flash })
    batch.cylinder(bx, y + 1.38 * s + 0.66, cz, 0.16, 0.24, '#ffe4e6', { emissive: flash })
    if (opts.castLight) {
      batch.light(bx, y + 2.5, cz, PLANET.crimsonAlert, 18, opts.fused ? 2.1 : 1.35)
    }
  }
}

/** 搭建沿主干道巡航的乐高月球探测车（带暖光车头灯 + 尾灯 + 旋转小雷达！） */
function buildLunarRover(batch: LegoBatch, time: number, xray: boolean) {
  const span = 30
  const phase = time * 0.24
  const rx = Math.sin(phase) * span
  const dir = Math.cos(phase) >= 0 ? 1 : -1
  const rotY = dir > 0 ? Math.PI * 0.5 : -Math.PI * 0.5
  const rz = -7.2
  const ry = 0.29
  const cos = Math.cos(rotY)
  const sin = Math.sin(rotY)

  const put = (
    lx: number,
    ly: number,
    lz: number,
    w: number,
    h: number,
    d: number,
    col: string,
    opts?: { studs?: boolean; emissive?: number },
  ) => {
    batch.brick(rx + lx * cos + lz * sin, ry + ly, rz - lx * sin + lz * cos, w, h, d, col, {
      rotY,
      studs: opts?.studs,
      studStep: 0.65,
      emissive: opts?.emissive,
    })
  }

  // 4 个粗犷轮胎
  for (const wx of [-0.72, 0.72]) {
    for (const wz of [-0.85, 0.85]) {
      put(wx, 0.0, wz, 0.34, 0.52, 0.52, dimColor('#141824', xray, 'dark'))
    }
  }
  // 车体底盘 + 驾驶舱 + 金色太阳能背板
  put(0, 0.26, 0, 1.32, 0.44, 2.2, dimColor(PLANET.legoWhite, xray, 'light'), { studs: true })
  put(0, 0.7, -0.18, 1.12, 0.56, 1.15, dimColor(PLANET.slateMid, xray, 'mid'), { studs: true })
  put(0, 0.76, 0.42, 0.92, 0.38, 0.16, dimColor(PLANET.energyCyan, xray, 'light'), { emissive: dimEmissive(0.9, xray) })
  put(0, 0.72, -0.92, 1.05, 0.18, 0.55, dimColor(PLANET.legoYellow, xray, 'mid'), { studs: true })
  // 车顶旋转通信天线
  batch.brick(rx, ry + 1.38, rz, 0.55, 0.18, 0.18, dimColor(PLANET.legoWhite, xray, 'light'), { rotY: time * 2.5 })
  // 前大灯（暖金自发光） & 红尾灯
  put(-0.42, 0.4, 1.14, 0.26, 0.22, 0.12, PLANET.amberGlow, { emissive: dimEmissive(1.0, xray) })
  put(0.42, 0.4, 1.14, 0.26, 0.22, 0.12, PLANET.amberGlow, { emissive: dimEmissive(1.0, xray) })
  put(-0.42, 0.4, -1.14, 0.24, 0.18, 0.1, PLANET.crimsonAlert, { emissive: dimEmissive(0.9, xray) })
  put(0.42, 0.4, -1.14, 0.24, 0.18, 0.1, PLANET.crimsonAlert, { emissive: dimEmissive(0.9, xray) })

  // 车灯前照光池
  addDecoLight(batch, rx + dir * 2.8, ry + 1.2, rz, PLANET.amberGlow, 15, 1.35, xray)
}

/** 搭建 3D 发光能量连线（支持弧线流动光砖） */
function buildEnergyBeam(batch: LegoBatch, from: Vec3, to: Vec3, color: string, time: number, arcH = 4.2, steps = 12) {
  for (let i = 1; i < steps; i++) {
    const t = i / steps + ((time * 0.5) % (1 / steps))
    if (t >= 1) continue
    const x = from[0] + (to[0] - from[0]) * t
    const z = from[2] + (to[2] - from[2]) * t
    const arc = Math.sin(t * Math.PI) * arcH
    const y = from[1] + (to[1] - from[1]) * t + arc
    batch.brick(x, y, z, 0.36, 0.36, 0.36, color, { rotY: time * 3.2 + i, alpha: 0.78, emissive: 0.92 })
  }
}

/** 搭建平滑移动中的小人坐标解析器（无瞬间瞬移！） */
function stepMinifigPosition(
  role: FarmerRole,
  targetX: number,
  targetY: number,
  targetZ: number,
  defaultFacing: number,
  time: number,
): { x: number; y: number; z: number; facing: number; moving: boolean } {
  // time === 0（如 useMemo 元数据快照或初始单测）直接定位目标，保持确定性
  if (time <= 0.0001) {
    return { x: targetX, y: targetY, z: targetZ, facing: defaultFacing, moving: false }
  }
  const prev = minifigMotionCache.get(role)
  if (!prev || time < prev.lastTime || time - prev.lastTime > 1.5) {
    const next: MinifigMotionState = { x: targetX, y: targetY, z: targetZ, facing: defaultFacing, lastTime: time, moving: false }
    minifigMotionCache.set(role, next)
    return next
  }

  const dt = clamp(time - prev.lastTime, 0, 0.1)
  const dx = targetX - prev.x
  const dz = targetZ - prev.z
  const dist = Math.hypot(dx, dz)

  if (dist < 0.18 || dt <= 0) {
    const next: MinifigMotionState = {
      x: targetX,
      y: targetY,
      z: targetZ,
      facing: defaultFacing,
      lastTime: time,
      moving: false,
    }
    minifigMotionCache.set(role, next)
    return next
  }

  const speed = 18.0
  const step = Math.min(dist, speed * dt)
  const nx = prev.x + (dx / dist) * step
  const nz = prev.z + (dz / dist) * step
  const ny = prev.y + (targetY - prev.y) * Math.min(1, dt * 8)
  const facing = Math.atan2(dx, dz)
  const next: MinifigMotionState = {
    x: nx,
    y: ny,
    z: nz,
    facing,
    lastTime: time,
    moving: dist > 0.35,
  }
  minifigMotionCache.set(role, next)
  return next
}

/* ==================== 动态场景构建（每帧刷新动画、交互、光源与碰撞体） ==================== */

function appendPlanetDynamic(batch: LegoBatch, L: PlanetLayout, opts: BuildSceneOptions): SceneBuildResult {
  const labels: SceneLabel[] = []
  const anchorMap = new Map<string, Vec3>()
  const minimapDots: MinimapDot[] = []

  const { state, hoveredId, selectedPath, busyKey, time } = opts
  const xray = Boolean(opts.xrayMode)
  const rocketProgress = clamp(opts.rocketLaunchProgress ?? 0, 0, 1)
  const multiSelected = new Set<string>(opts.selectedPaths ?? [])
  const dropTargetId = opts.dropTargetId ?? ''

  const runtimeExt = state.runtime as RuntimeExt
  const planetLevel = Math.max(1, runtimeExt.planet?.level ?? 1)
  const activeTasks: ActiveTaskExt[] = (state.runtime.activeTasks ?? []) as ActiveTaskExt[]
  const taskByPath = new Map<string, ActiveTaskExt>()
  for (const t of activeTasks) {
    taskByPath.set(t.path, t)
  }

  const formatTelemetry = (task?: ActiveTaskExt): { telemetry?: string; elapsedSec?: number } => {
    if (!task) return {}
    const telemetry = [task.toolName, task.stepSummary].filter(Boolean).join(' · ') || undefined
    const elapsedSec =
      typeof task.elapsedSec === 'number'
        ? task.elapsedSec
        : task.startedAt
          ? Math.max(0, Math.floor((Date.now() - task.startedAt) / 1000))
          : undefined
    return { telemetry, elapsedSec }
  }

  // 1. 🛰️ 轨道乐高卫星 + 微缩陨石环 + 星球地底晶核
  buildOrbitingSpaceRing(batch, L, planetLevel, time, xray)

  // 星球成长解锁：随 planetLevel 在指挥高台四角解锁发光晶体信标尖塔（1..4）
  const unlockBeacons: Array<[number, number]> = [
    [L.citadelCX - L.citadelW * 0.5 + 1.2, L.citadelCZ - L.citadelD * 0.5 + 1.2],
    [L.citadelCX + L.citadelW * 0.5 - 1.2, L.citadelCZ - L.citadelD * 0.5 + 1.2],
    [L.citadelCX - L.citadelW * 0.5 + 1.2, L.citadelCZ + L.citadelD * 0.5 - 1.2],
    [L.citadelCX + L.citadelW * 0.5 - 1.2, L.citadelCZ + L.citadelD * 0.5 - 1.2],
  ]
  const unlockedCount = Math.min(unlockBeacons.length, planetLevel)
  for (let i = 0; i < unlockedCount; i++) {
    const [bx, bz] = unlockBeacons[i]!
    batch.brick(bx, L.plazaY + 0.65, bz, 0.72, 1.2, 0.72, dimColor(PLANET.slateLight, xray, 'mid'))
    batch.brick(bx, L.plazaY + 1.9 + Math.sin(time * 3 + i) * 0.14, bz, 0.52, 0.82, 0.52, dimColor(i % 2 === 0 ? PLANET.crystalCyan : PLANET.crystalViolet, xray, 'light'), {
      rotY: time * 1.4 + i,
      emissive: dimEmissive(0.95, xray),
    })
  }

  // 2. 🏛️ 指挥高台动态组件（旋转主塔信标 + 火箭 + 工具工坊道具砖 + 孵化管道 + 篝火火焰）
  const { plazaY, barnX, barnZ, rocketX, rocketZ, shedX, shedZ, spawnX, spawnZ, campX, campZ } = L
  const beaconX = barnX + 4.6
  const beaconZ = barnZ - 0.7
  const barnId = 'barn'
  if (hoveredId === barnId) {
    batch.brick(barnX, plazaY + 0.04, barnZ, 9.2, 0.14, 7.0, PLANET.amberGlow, { alpha: 0.8, emissive: 0.95 })
  }
  // 指挥塔金色旋转信标风轮
  batch.cylinder(beaconX, plazaY + 6.91, beaconZ, 0.45, 1.15, dimColor(PLANET.amberGlow, xray, 'light'), {
    emissive: dimEmissive(1.0, xray),
  })
  const spin = time * 1.45
  batch.brick(beaconX, plazaY + 7.62, beaconZ, 4.3, 0.24, 0.52, dimColor(PLANET.amberGlow, xray, 'light'), {
    rotY: spin,
    emissive: dimEmissive(0.75, xray),
  })
  batch.brick(beaconX, plazaY + 7.62, beaconZ, 0.52, 0.24, 4.3, dimColor(PLANET.amberGlow, xray, 'light'), {
    rotY: spin,
    emissive: dimEmissive(0.75, xray),
  })
  batch.cylinder(beaconX, plazaY + 7.86, beaconZ, 0.36, 0.32, dimColor(PLANET.legoRed, xray, 'mid'))

  const barnAnchor: Vec3 = [barnX, plazaY + 8.3, barnZ]
  anchorMap.set(barnId, barnAnchor)
  batch.addHitBox({
    id: barnId,
    kind: 'barn',
    min: [barnX - 4.4, plazaY, barnZ - 3.3],
    max: [barnX + 5.9, plazaY + 8.3, barnZ + 3.3],
    anchor: barnAnchor,
  })
  minimapDots.push({ id: barnId, x: barnX, z: barnZ, color: PLANET.amberGlow, kind: 'landmark' })

  // 🚀 乐高火箭 + 可点击 rocket HitBox
  const rocketId = 'rocket'
  const rocketAnchor = buildLegoRocket(batch, rocketX, plazaY, rocketZ, rocketProgress, time, hoveredId === rocketId, xray)
  anchorMap.set(rocketId, rocketAnchor)
  batch.addHitBox({
    id: rocketId,
    kind: 'rocket' as HitBox['kind'],
    min: [rocketX - 2.6, plazaY, rocketZ - 2.6],
    max: [rocketX + 2.6, plazaY + 8.4, rocketZ + 2.6],
    anchor: rocketAnchor,
  })
  labels.push({
    id: rocketId,
    kind: 'rocket',
    anchor: rocketAnchor,
    title: rocketProgress > 0.01 ? '🚀 火箭升空中！' : '🚀 里程碑火箭',
    badge: `Lv.${planetLevel}`,
    badgeTone: rocketProgress > 0.01 ? 'ripe' : 'normal',
    busy: rocketProgress > 0.01,
    priority: rocketProgress > 0.01 ? 'high' : 'low',
  })
  minimapDots.push({ id: rocketId, x: rocketX, z: rocketZ, color: PLANET.legoRed, kind: 'landmark', pulse: rocketProgress > 0.01 })

  // 🧰 工具工坊动态发光道具砖 & HitBox
  const shedId = 'shed'
  if (hoveredId === shedId) {
    batch.brick(shedX, plazaY + 0.04, shedZ, 4.4, 0.14, 3.6, PLANET.amberGlow, { alpha: 0.8, emissive: 0.9 })
  }
  const toolPalette = [PLANET.legoRed, PLANET.legoBlue, PLANET.pipeGreen, PLANET.crystalViolet, PLANET.energyCyan]
  const shownTools = Math.max(2, Math.min(5, state.config.toolPlugins.length))
  for (let i = 0; i < shownTools; i++) {
    batch.brick(shedX - 0.92 + i * 0.46, plazaY + 1.04, shedZ + 0.22, 0.34, 0.52, 0.34, dimColor(toolPalette[i % toolPalette.length]!, xray, 'light'), {
      studs: true,
      studStep: 0.34,
      emissive: dimEmissive(0.72, xray),
    })
  }
  const shedAnchor: Vec3 = [shedX, plazaY + 3.85, shedZ]
  anchorMap.set(shedId, shedAnchor)
  batch.addHitBox({
    id: shedId,
    kind: 'shed',
    min: [shedX - 2.1, plazaY, shedZ - 1.7],
    max: [shedX + 2.1, plazaY + 3.5, shedZ + 1.7],
    anchor: shedAnchor,
  })
  labels.push({
    id: shedId,
    kind: 'shed',
    anchor: shedAnchor,
    title: '🧰 工具工坊',
    badge: `${state.config.toolPlugins.length}`,
    priority: 'low',
  })
  minimapDots.push({ id: shedId, x: shedX, z: shedZ, color: PLANET.amberWarm, kind: 'landmark' })

  // 🟢 孵化管道传送门（spawn-pad）
  const spawnId = 'spawn-pad'
  const spawnHovered = hoveredId === spawnId
  const spawnPulse = 0.65 + Math.sin(time * 3.4) * 0.28
  batch.brick(spawnX, plazaY, spawnZ, 3.1, 0.28, 3.1, dimColor(PLANET.slateMid, xray, 'mid'), {
    studs: true,
    studStep: 1.0,
  })
  buildWarpPipe(
    batch,
    spawnX,
    plazaY + 0.28,
    spawnZ,
    1.35,
    dimColor(PLANET.pipeGreen, xray, 'mid'),
    spawnHovered ? '#5ef281' : dimColor(PLANET.pipeRim, xray, 'light'),
  )
  const py = plazaY + 2.6 + Math.sin(time * 3.5) * 0.14
  batch.brick(spawnX, py, spawnZ, 1.06, 0.24, 0.28, PLANET.amberGlow, {
    rotY: time * 1.2,
    emissive: spawnHovered ? 1.0 : dimEmissive(spawnPulse, xray),
  })
  batch.brick(spawnX, py, spawnZ, 0.28, 0.24, 1.06, PLANET.amberGlow, {
    rotY: time * 1.2,
    emissive: spawnHovered ? 1.0 : dimEmissive(spawnPulse, xray),
  })
  const spawnAnchor: Vec3 = [spawnX, plazaY + 3.25, spawnZ]
  anchorMap.set(spawnId, spawnAnchor)
  batch.addHitBox({
    id: spawnId,
    kind: 'spawn-pad',
    min: [spawnX - 1.65, plazaY, spawnZ - 1.65],
    max: [spawnX + 1.65, plazaY + 2.9, spawnZ + 1.65],
    anchor: spawnAnchor,
  })
  labels.push({
    id: spawnId,
    kind: 'spawn-pad',
    anchor: spawnAnchor,
    title: '+ 孵化乐高小人',
    muted: true,
    priority: 'low',
  })

  // 🔥 篝火跳动乐高火焰积木
  const fFlicker = Math.sin(time * 11) * 0.12
  batch.brick(campX, plazaY + 0.52, campZ, 0.62, 0.85 + fFlicker, 0.62, dimColor(PLANET.lavaOrange, xray, 'light'), {
    rotY: time * 1.6,
    emissive: dimEmissive(1.0, xray),
  })
  batch.brick(campX, plazaY + 1.1 + fFlicker, campZ, 0.36, 0.56 - fFlicker * 0.5, 0.36, dimColor(PLANET.amberGlow, xray, 'light'), {
    rotY: -time * 2.2,
    emissive: dimEmissive(1.0, xray),
  })

  // 3. 🌊 星光压测港动态水面 + 能量瀑布水流泡沫 + 科研船 + 灯塔旋转光束 + 压测水井
  const bayW = L.bayMaxX - L.bayMinX
  const bayD = L.bayMaxZ - L.bayMinZ
  const bayCX = (L.bayMinX + L.bayMaxX) * 0.5
  const bayCZ = (L.bayMinZ + L.bayMaxZ) * 0.5
  batch.brick(bayCX, -0.34 + Math.sin(time * 1.8) * 0.03, bayCZ, bayW, 0.24, bayD, dimColor(PLANET.harborMid, xray, 'dark'), {
    alpha: 0.84,
    emissive: dimEmissive(0.42, xray),
  })

  // 发光青色能量瀑布飞流（从高台东崖 y=+2.8 倾泻到海湾 y=-0.2）
  const wfX = L.citadelCX + L.citadelW * 0.5 + 0.55
  const wfZ = L.citadelCZ - 0.5
  batch.brick(wfX + 0.25, -0.15, wfZ, 0.58, plazaY + 0.05, 3.1, dimColor(PLANET.energyCyan, xray, 'light'), {
    alpha: 0.82,
    emissive: dimEmissive(0.95, xray),
  })
  // 瀑布下落水流砖块 & 底部飞溅浪花
  for (let i = 0; i < 7; i++) {
    const t = (time * 1.6 + i / 7) % 1
    const fy = plazaY - t * (plazaY + 0.1)
    const fz = wfZ - 1.2 + ((i * 5) % 7) * 0.4
    batch.brick(wfX + 0.45 + t * 0.35, fy, fz, 0.36, 0.46, 0.42, dimColor('#a5f3fc', xray, 'light'), {
      alpha: 0.9,
      emissive: dimEmissive(1.0, xray),
    })
  }
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + time * 2.4
    const r = 0.6 + ((time * 1.4 + i * 0.27) % 1) * 1.5
    batch.brick(wfX + 1.3 + Math.cos(a) * r * 0.65, -0.1 + Math.sin(time * 6 + i) * 0.12, wfZ + Math.sin(a) * r, 0.42, 0.26, 0.42, dimColor('#e0f2fe', xray, 'light'), {
      alpha: 0.85,
      emissive: dimEmissive(0.92, xray),
    })
  }

  // 停泊在能量湾东侧的乐高科研船（随波轻晃）
  const boatBob = Math.sin(time * 2.1) * 0.11
  const boatY = -0.22 + boatBob
  const { boatX: bx, boatZ: bz } = L
  batch.brick(bx, boatY, bz, 2.5, 0.52, 5.2, dimColor(PLANET.legoDarkRed, xray, 'dark'), { studs: true, studStep: 1.1 })
  batch.brick(bx, boatY + 0.52, bz, 2.7, 0.32, 5.4, dimColor(PLANET.legoWhite, xray, 'light'), { studs: true, studStep: 1.1 })
  batch.brick(bx, boatY + 0.84, bz - 0.5, 1.85, 1.15, 2.1, dimColor(PLANET.legoWhite, xray, 'light'), { studs: true, studStep: 0.9 })
  batch.brick(bx, boatY + 1.15, bz + 0.58, 1.4, 0.55, 0.14, dimColor(PLANET.amberWarm, xray, 'light'), {
    emissive: dimEmissive(1.0, xray),
  })
  batch.brick(bx, boatY + 1.99, bz - 0.5, 2.0, 0.24, 2.25, dimColor(PLANET.legoBlue, xray, 'mid'), { studs: true, studStep: 0.9 })
  batch.cylinder(bx, boatY + 2.23, bz - 0.8, 0.1, 1.3, dimColor(PLANET.slateLight, xray, 'light'))
  batch.brick(bx, boatY + 3.5, bz - 0.8, 0.3, 0.28, 0.3, dimColor(PLANET.energyCyan, xray, 'light'), {
    emissive: dimEmissive(1.0, xray),
  })

  // 灯塔旋转扫射光束
  batch.brick(L.lighthouseX, 6.72, L.lighthouseZ, 7.2, 0.26, 0.65, dimColor(PLANET.amberGlow, xray, 'light'), {
    rotY: time * 1.1,
    alpha: xray ? 0.16 : 0.42,
    emissive: dimEmissive(1.0, xray),
  })

  // 压测水井（含 3D 指标柱 + 3D 趋势箭头）
  let wellLightsUsed = 0
  L.perfItems.forEach((well, idx) => {
    const col = idx % L.wellCols
    const row = Math.floor(idx / L.wellCols)
    const wx = L.wellsStartX + col * L.wellGap
    const wz = L.wellsStartZ + row * L.wellGap
    const running = well.busy || busyKey === well.path || taskByPath.has(well.path)
    const snap = well.perf as PerfSnapshotExt | undefined
    const alarm = snap?.passed === false
    const wid = `well:${well.path}`
    const isSelected = selectedPath === well.path || multiSelected.has(well.path)
    const isDrop = dropTargetId === wid || dropTargetId === well.path
    const castLight = (alarm || running) && wellLightsUsed < 3
    if (castLight) wellLightsUsed++

    buildLegoWell(batch, wx, 0.32, wz, {
      passed: snap?.passed ?? null,
      running,
      hovered: hoveredId === wid,
      selected: isSelected,
      dropHighlight: isDrop,
      latest: snap?.latest ?? null,
      threshold: snap?.threshold ?? null,
      trend: snap?.trend,
      time,
      castLight,
      xray,
    })

    const wAnchor: Vec3 = [wx, 4.2, wz]
    anchorMap.set(well.path, wAnchor)
    anchorMap.set(wid, wAnchor)
    batch.addHitBox({
      id: wid,
      kind: 'well',
      min: [wx - 1.7, 0, wz - 1.7],
      max: [wx + 1.7, 4.0, wz + 1.7],
      anchor: wAnchor,
      payload: well,
    })
    const trendIcon = snap?.trend === 'up' ? ' ↑' : snap?.trend === 'down' ? ' ↓' : ''
    const metricText = running
      ? '采集中…'
      : snap?.latest != null
        ? `${snap.latest}${snap.threshold ? `/${snap.threshold}` : ''}${trendIcon}`
        : '水井'
    const tel = formatTelemetry(taskByPath.get(well.path))
    labels.push({
      id: wid,
      kind: 'well',
      anchor: wAnchor,
      title: well.title,
      badge: metricText,
      badgeTone: alarm ? 'alarm' : 'verify',
      busy: running,
      priority: alarm || running ? 'high' : 'normal',
      ...tel,
    })
    minimapDots.push({
      id: well.path,
      x: wx,
      z: wz,
      color: alarm ? PLANET.crimsonAlert : PLANET.energyCyan,
      kind: 'well',
      pulse: alarm || running,
    })
  })

  // + 挖新性能水井空基座
  const addWellIdx = L.perfItems.length
  const addWx = L.wellsStartX + (addWellIdx % L.wellCols) * L.wellGap
  const addWz = L.wellsStartZ + Math.floor(addWellIdx / L.wellCols) * L.wellGap
  const addWellId = 'empty-well'
  const addWellHovered = hoveredId === addWellId
  batch.brick(addWx, 0.32, addWz, 2.8, 0.24, 2.8, addWellHovered ? '#3b4c73' : dimColor(PLANET.slateMid, xray, 'mid'), {
    studs: true,
    studStep: 0.9,
  })
  batch.brick(addWx, 0.58, addWz, 1.35, 0.18, 0.34, PLANET.energyCyan, {
    emissive: addWellHovered ? 1.0 : dimEmissive(0.55, xray),
  })
  batch.brick(addWx, 0.58, addWz, 0.34, 0.18, 1.35, PLANET.energyCyan, {
    emissive: addWellHovered ? 1.0 : dimEmissive(0.55, xray),
  })
  const addWellAnchor: Vec3 = [addWx, 1.65, addWz]
  anchorMap.set(addWellId, addWellAnchor)
  batch.addHitBox({
    id: addWellId,
    kind: 'empty-well',
    min: [addWx - 1.5, 0, addWz - 1.5],
    max: [addWx + 1.5, 1.25, addWz + 1.5],
    anchor: addWellAnchor,
  })
  labels.push({
    id: addWellId,
    kind: 'empty-well',
    anchor: addWellAnchor,
    title: '+ 挖性能水井',
    muted: true,
    priority: 'low',
  })

  // 4. 🌋 西翼「故障隔离坞」动态熔岩沟 + 移动龙门吊小车 + 旋转雷达 + 探照灯 + 赛博甲虫地块
  const lavaPulse = 0.85 + Math.sin(time * 3.0) * 0.15
  batch.brick(L.bugCenterX, 0.18, L.bugPadCZ - L.bugPadD * 0.5 - 0.1, L.bugPadW + 0.5, 0.16, 0.62, dimColor(PLANET.lavaOrange, xray, 'mid'), {
    emissive: dimEmissive(lavaPulse, xray),
  })
  batch.brick(L.bugCenterX, 0.18, L.bugPadCZ + L.bugPadD * 0.5 + 0.1, L.bugPadW + 0.5, 0.16, 0.62, dimColor(PLANET.lavaOrange, xray, 'mid'), {
    emissive: dimEmissive(lavaPulse * 0.92, xray),
  })
  batch.brick(L.bugCenterX - L.bugPadW * 0.5 - 0.1, 0.18, L.bugPadCZ, 0.62, 0.16, L.bugPadD + 0.8, dimColor(PLANET.lavaGold, xray, 'mid'), {
    emissive: dimEmissive(lavaPulse, xray),
  })

  // 龙门吊巡航小车
  const trolleyZ = L.bugPadCZ + Math.sin(time * 0.55) * (L.bugPadD * 0.34)
  batch.brick(L.bugCenterX - 1.2, 5.42, trolleyZ, 1.45, 0.42, 1.35, dimColor(PLANET.legoRed, xray, 'mid'), {
    studs: true,
    studStep: 0.68,
  })
  batch.brick(L.bugCenterX - 1.2, 4.42, trolleyZ, 0.18, 1.0, 0.18, dimColor(PLANET.slateLight, xray, 'light'))
  batch.brick(L.bugCenterX - 1.2, 4.18, trolleyZ, 0.56, 0.28, 0.56, dimColor(PLANET.amberGlow, xray, 'light'), {
    emissive: dimEmissive(0.85, xray),
  })

  // 西北角旋转雷达盘
  const radarX = L.bugCenterX - L.bugPadW * 0.5 - 1.8
  const radarZ = L.bugPadCZ - L.bugPadD * 0.5 + 1.2
  const radarRot = time * 1.15
  batch.brick(radarX, 4.8, radarZ, 2.2, 1.35, 0.32, dimColor(PLANET.legoWhite, xray, 'light'), {
    rotY: radarRot,
    studs: true,
    studStep: 0.72,
  })
  batch.brick(radarX + Math.sin(radarRot) * 0.55, 5.45, radarZ + Math.cos(radarRot) * 0.55, 0.34, 0.34, 0.34, PLANET.crimsonAlert, {
    emissive: 1.0,
  })

  // 两座探照灯旋转光头
  const searchSpots: Array<[number, number, number]> = [
    [L.bugCenterX - L.bugPadW * 0.5 - 1.6, L.bugPadCZ + L.bugPadD * 0.5 - 1.2, 0.8],
    [L.bugCenterX + L.bugPadW * 0.5 - 0.6, L.bugPadCZ - L.bugPadD * 0.5 + 0.8, -0.7],
  ]
  for (const [sx, sz, spd] of searchSpots) {
    const sRot = Math.sin(time * spd) * 1.1
    batch.brick(sx, 4.95, sz, 0.72, 0.62, 0.85, dimColor(PLANET.slateMid, xray, 'mid'), { rotY: sRot })
    batch.brick(sx, 5.02, sz, 0.45, 0.42, 4.8, dimColor(PLANET.amberGlow, xray, 'light'), {
      rotY: sRot,
      alpha: xray ? 0.14 : 0.28,
      emissive: dimEmissive(0.95, xray),
    })
  }

  let bugLightsUsed = 0
  for (let i = 0; i < L.bugSlots; i++) {
    const col = i % L.bugCols
    const row = Math.floor(i / L.bugCols)
    const px = L.bugStartX + col * L.pitch
    const pz = L.districtStartZ + row * L.pitch
    const item = L.bugBySlot.get(i)

    if (item) {
      const pid = `plot:${item.path}`
      const isSelected = selectedPath === item.path || multiSelected.has(item.path)
      const isHovered = hoveredId === pid
      const isDrop = dropTargetId === pid || dropTargetId === item.path
      const isBusy = item.busy || busyKey === item.path || taskByPath.has(item.path)
      const isRipe = item.stage === 'done'
      const isVerify = item.stage === 'verifying'
      const isP0 = item.severity === 'P0' || item.fused

      if (isSelected || isHovered || isDrop || item.fused || isBusy) {
        const rimColor = isDrop
          ? PLANET.emeraldOk
          : item.fused
            ? PLANET.crimsonAlert
            : isSelected
              ? PLANET.energyCyan
              : isBusy
                ? PLANET.energyCyan
                : PLANET.amberGlow
        const accentColor = isSelected ? PLANET.amberGlow : rimColor
        const span = L.plotSize + 0.56
        const half = span * 0.5
        const thick = 0.22
        const rimAlpha = isSelected || isHovered || isDrop ? 0.84 : 0.62
        const rimEm = 0.92
        batch.brick(px, 0.31, pz - half, span, 0.16, thick, rimColor, { alpha: rimAlpha, emissive: rimEm })
        batch.brick(px, 0.31, pz + half, span, 0.16, thick, accentColor, { alpha: rimAlpha, emissive: rimEm })
        batch.brick(px - half, 0.31, pz, thick, 0.16, span - thick * 2, rimColor, { alpha: rimAlpha, emissive: rimEm })
        batch.brick(px + half, 0.31, pz, thick, 0.16, span - thick * 2, accentColor, { alpha: rimAlpha, emissive: rimEm })
      }

      const soilColor = item.fused
        ? '#591a2a'
        : isVerify
          ? '#243659'
          : xray && isRipe && !isBusy
            ? PLANET.xrayMid
            : PLANET.basaltTrim
      const liftY = isHovered || isDrop ? 0.3 : 0
      batch.brick(px, 0.28 + liftY, pz, L.plotSize, 0.34, L.plotSize, soilColor, {
        studs: true,
        studStep: 1.2,
      })

      const topY = 0.62 + liftY
      const castLight = (isP0 || (xray && isBusy)) && !isRipe && bugLightsUsed < 4
      if (castLight) bugLightsUsed++
      buildLegoCyberBeetle(batch, px, topY, pz, {
        severity: item.severity,
        fused: item.fused,
        stage: item.stage,
        retries: item.retries,
        time,
        castLight,
        xray,
        isBusy,
      })

      // X-Ray 模式垂直高亮遥测光柱（熔断 / P0 / 忙碌）
      if (xray && !isRipe && (item.fused || isP0 || isBusy)) {
        const beamCol = item.fused ? PLANET.crimsonAlert : isBusy ? PLANET.energyCyan : PLANET.lavaOrange
        batch.cylinder(px, topY + 2.2, pz, 0.24, item.fused ? 13.0 : 9.5, beamCol, {
          alpha: 0.64,
          emissive: 1.0,
        })
      }

      if (isBusy) {
        buildLegoMinifig(batch, px + 1.28, topY, pz + 0.92, {
          role: isVerify ? 'verifier' : 'fixer',
          bound: true,
          busy: true,
          time: time + i * 0.7,
          scale: 0.75,
          facing: -Math.PI * 0.75,
        })
      }

      const pAnchor: Vec3 = [px, topY + 2.8, pz]
      anchorMap.set(item.path, pAnchor)
      anchorMap.set(pid, pAnchor)
      batch.addHitBox({
        id: pid,
        kind: 'plot',
        min: [px - L.plotSize * 0.52, 0, pz - L.plotSize * 0.52],
        max: [px + L.plotSize * 0.52, 3.1, pz + L.plotSize * 0.52],
        anchor: pAnchor,
        payload: item,
      })
      const tel = formatTelemetry(taskByPath.get(item.path))
      labels.push({
        id: pid,
        kind: 'plot',
        anchor: pAnchor,
        title: item.title,
        badge: item.fused ? '🚨熔断' : item.status,
        badgeTone: item.fused || item.severity === 'P0' ? 'p0' : item.severity === 'P1' ? 'p1' : isRipe ? 'ripe' : isVerify ? 'verify' : 'normal',
        progress: item.progress,
        busy: isBusy,
        priority: item.fused || isBusy ? 'high' : 'normal',
        ...tel,
      })
      minimapDots.push({
        id: item.path,
        x: px,
        z: pz,
        color: isRipe ? PLANET.emeraldOk : isP0 ? PLANET.crimsonAlert : PLANET.lavaOrange,
        kind: 'bug',
        pulse: item.fused || isBusy || (isP0 && !isRipe),
      })
    } else {
      const eid = `empty-bug:${i}`
      const isHovered = hoveredId === eid
      const liftY = isHovered ? 0.22 : 0
      batch.brick(px, 0.28 + liftY, pz, L.plotSize - 0.18, 0.22, L.plotSize - 0.18, dimColor(PLANET.basaltDeep, xray, 'dark'), {
        studs: true,
        studStep: 1.2,
      })
      batch.brick(px, 0.52 + liftY, pz, 1.05, 0.14, 0.28, PLANET.lavaOrange, {
        alpha: 0.82,
        emissive: isHovered ? 1.0 : dimEmissive(0.35, xray),
      })
      batch.brick(px, 0.52 + liftY, pz, 0.28, 0.14, 1.05, PLANET.lavaOrange, {
        alpha: 0.82,
        emissive: isHovered ? 1.0 : dimEmissive(0.35, xray),
      })
      const eAnchor: Vec3 = [px, 1.25, pz]
      anchorMap.set(eid, eAnchor)
      batch.addHitBox({
        id: eid,
        kind: 'empty-bug',
        min: [px - L.plotSize * 0.5, 0, pz - L.plotSize * 0.5],
        max: [px + L.plotSize * 0.5, 1.0, pz + L.plotSize * 0.5],
        anchor: eAnchor,
      })
    }
  }

  // 5. 🏗️ BIU 建设村落：数据喷泉水花晶体 + 实心彩色果冻研发舱/塔楼
  const { fountainX: fx, fountainZ: fz } = L
  batch.brick(fx, 2.35 + Math.sin(time * 3.0) * 0.2, fz, 0.82, 0.82, 0.82, dimColor(PLANET.crystalCyan, xray, 'light'), {
    rotY: time * 1.4,
    alpha: 0.74,
    emissive: dimEmissive(0.92, xray),
  })
  for (let i = 0; i < 6; i++) {
    const phase = (time * 1.9 + i / 6) % 1
    const a = (i / 6) * Math.PI * 2 + time * 0.8
    const r = 0.2 + phase * 1.25
    const wy = 2.0 + Math.sin(phase * Math.PI) * 1.35 - phase * 0.9
    batch.brick(fx + Math.cos(a) * r, wy, fz + Math.sin(a) * r, 0.24, 0.24, 0.24, dimColor('#a5f3fc', xray, 'light'), {
      alpha: 0.78,
      emissive: dimEmissive(0.88, xray),
    })
  }

  let houseLightsUsed = 0
  for (let i = 0; i < L.issueSlots; i++) {
    const col = i % L.issueCols
    const row = Math.floor(i / L.issueCols)
    const px = L.issueStartX + col * L.pitch
    const pz = L.districtStartZ + row * L.pitch
    const baseY = row >= L.terraceSplitRow ? L.terraceY + 0.28 : 0.28
    const item = L.issueBySlot.get(i)

    if (item) {
      const pid = `plot:${item.path}`
      const isSelected = selectedPath === item.path || multiSelected.has(item.path)
      const isHovered = hoveredId === pid
      const isDrop = dropTargetId === pid || dropTargetId === item.path
      const isBusy = item.busy || busyKey === item.path || taskByPath.has(item.path)
      const isRipe = item.stage === 'done'
      const isVerify = item.stage === 'verifying'
      const colorIdx = stableHash(item.recordId || item.path)

      if (isSelected || isHovered || isDrop || isRipe || isBusy) {
        const rimColor = isDrop
          ? PLANET.emeraldOk
          : isSelected
            ? PLANET.energyCyan
            : isBusy
              ? PLANET.energyCyan
              : isHovered
                ? PLANET.amberGlow
                : PLANET.amberWarm
        const accentColor = isSelected ? PLANET.amberGlow : rimColor
        const span = L.plotSize + 0.56
        const half = span * 0.5
        const thick = 0.22
        const rimAlpha = isSelected || isHovered || isDrop ? 0.84 : 0.56
        const rimEm = xray && !isBusy && !isSelected && !isHovered && !isDrop ? 0.15 : 0.88
        batch.brick(px, baseY + 0.03, pz - half, span, 0.16, thick, rimColor, { alpha: rimAlpha, emissive: rimEm })
        batch.brick(px, baseY + 0.03, pz + half, span, 0.16, thick, accentColor, { alpha: rimAlpha, emissive: rimEm })
        batch.brick(px - half, baseY + 0.03, pz, thick, 0.16, span - thick * 2, rimColor, { alpha: rimAlpha, emissive: rimEm })
        batch.brick(px + half, baseY + 0.03, pz, thick, 0.16, span - thick * 2, accentColor, { alpha: rimAlpha, emissive: rimEm })
      }

      const liftY = isHovered || isDrop ? 0.32 : 0
      const padColor = dimColor(row >= L.terraceSplitRow ? PLANET.terracePineB : PLANET.terracePineA, xray && !isBusy, 'mid')
      batch.brick(px, baseY + liftY, pz, L.plotSize, 0.28, L.plotSize, padColor, {
        studs: true,
        studStep: 1.2,
        alpha: xray && !isBusy ? 0.92 : 0.78,
        emissive: dimEmissive(0.08, xray && !isBusy),
      })

      const topY = baseY + 0.28 + liftY
      buildBiuIssuePod(batch, px, topY, pz, item.stage, item.progress, colorIdx, time, xray, isBusy)

      if (isRipe && !xray && houseLightsUsed < 2) {
        batch.light(px, topY + 2.9, pz, PLANET.amberWarm, 18, 1.35)
        houseLightsUsed++
      }

      if (xray && (isBusy || isVerify)) {
        batch.cylinder(px, topY + 2.6, pz, 0.22, 9.8, isBusy ? PLANET.energyCyan : PLANET.amberGlow, {
          alpha: 0.62,
          emissive: 1.0,
        })
      }

      if (isBusy) {
        buildLegoMinifig(batch, px + 1.28, topY, pz + 0.92, {
          role: isVerify ? 'verifier' : 'fixer',
          bound: true,
          busy: true,
          time: time + i * 0.7,
          scale: 0.75,
          facing: -Math.PI * 0.75,
        })
      }

      const pAnchor: Vec3 = [px, topY + (isRipe ? 4.8 : 3.2), pz]
      anchorMap.set(item.path, pAnchor)
      anchorMap.set(pid, pAnchor)
      batch.addHitBox({
        id: pid,
        kind: 'plot',
        min: [px - L.plotSize * 0.52, baseY, pz - L.plotSize * 0.52],
        max: [px + L.plotSize * 0.52, topY + (isRipe ? 4.6 : 3.1), pz + L.plotSize * 0.52],
        anchor: pAnchor,
        payload: item,
      })
      const tel = formatTelemetry(taskByPath.get(item.path))
      labels.push({
        id: pid,
        kind: 'plot',
        anchor: pAnchor,
        title: item.title,
        badge: item.status,
        badgeTone: isRipe ? 'ripe' : isVerify ? 'verify' : 'normal',
        progress: item.progress,
        busy: isBusy,
        priority: isBusy ? 'high' : 'normal',
        ...tel,
      })
      minimapDots.push({
        id: item.path,
        x: px,
        z: pz,
        color: isRipe ? PLANET.amberGlow : isVerify ? PLANET.energyCyan : PLANET.emeraldOk,
        kind: 'issue',
        pulse: isBusy,
      })
    } else {
      const eid = `empty-issue:${i}`
      const isHovered = hoveredId === eid
      const liftY = isHovered ? 0.22 : 0
      batch.brick(px, baseY + liftY, pz, L.plotSize - 0.18, 0.2, L.plotSize - 0.18, dimColor(PLANET.nightPineB, xray, 'mid'), {
        studs: true,
        studStep: 1.2,
        alpha: xray ? 0.92 : 0.76,
        emissive: dimEmissive(0.07, xray),
      })
      batch.brick(px, baseY + 0.22 + liftY, pz, 1.05, 0.14, 0.28, PLANET.amberGlow, {
        emissive: isHovered ? 1.0 : dimEmissive(0.36, xray),
      })
      batch.brick(px, baseY + 0.22 + liftY, pz, 0.28, 0.14, 1.05, PLANET.amberGlow, {
        emissive: isHovered ? 1.0 : dimEmissive(0.36, xray),
      })
      const eAnchor: Vec3 = [px, baseY + 1.25, pz]
      anchorMap.set(eid, eAnchor)
      batch.addHitBox({
        id: eid,
        kind: 'empty-issue',
        min: [px - L.plotSize * 0.5, baseY, pz - L.plotSize * 0.5],
        max: [px + L.plotSize * 0.5, baseY + 1.0, pz + L.plotSize * 0.5],
        anchor: eAnchor,
      })
    }
  }

  // 6. 🚙 主干道巡航乐高月球探测车 + 星光萤火虫
  buildLunarRover(batch, time, xray)

  if (!xray) {
    for (let i = 0; i < 16; i++) {
      const seed = i * 2.13
      const fx = L.islandCX + Math.sin(time * 0.35 + seed) * (L.islandW * 0.38)
      const fz = L.islandCZ + Math.cos(time * 0.29 + seed * 1.4) * (L.islandD * 0.36)
      const fy = 2.6 + Math.sin(time * 1.6 + seed * 2) * 1.8 + (i % 3) * 1.2
      const col = i % 3 === 0 ? PLANET.energyCyan : PLANET.amberGlow
      batch.brick(fx, fy, fz, 0.2, 0.2, 0.2, col, { rotY: time * 2 + i, emissive: 1.0 })
    }
  }

  // 7. 👷 乐高小人军团（平滑行走寻路至目标地块 + 3D 能量光束 + 实时遥测标签）
  const farmerHomeXs = [-14.8, -10.8, -5.8, -1.6]
  const farmerHomeZ = -15.6
  ROLES.forEach((role, idx) => {
    const binding = state.config.farmers[role]
    const agent: FarmAgentSummary | undefined = state.agents.find((a) => a.id === binding.agentId)
    const activeTask = activeTasks.find((t) => t.role === role || (agent && t.agentId === agent.id))

    let targetX = farmerHomeXs[idx]!
    let targetY = plazaY
    let targetZ = farmerHomeZ
    let defaultFacing = 0

    if (activeTask && anchorMap.has(activeTask.path)) {
      const targetAnchor = anchorMap.get(activeTask.path)!
      // 从指挥塔信标向目标地块发射 3D 能量施工光束
      buildEnergyBeam(batch, [beaconX, plazaY + 7.5, beaconZ], targetAnchor, PLANET.energyCyan, time)
      targetX = targetAnchor[0] - 1.72
      targetY = Math.max(0.24, targetAnchor[1] - 2.75)
      targetZ = targetAnchor[2] + 1.55
      defaultFacing = Math.PI * 0.25
    } else if (role === 'scout' && agent?.busy) {
      targetX = Math.sin(time * 0.52) * 24
      targetY = 0.2
      targetZ = -5.6
      defaultFacing = Math.cos(time * 0.52) > 0 ? Math.PI * 0.5 : -Math.PI * 0.5
    }

    const pos = stepMinifigPosition(role, targetX, targetY, targetZ, defaultFacing, time)
    const isBusy = Boolean(agent?.busy || activeTask)

    // 如果小人正在赶路或现场作业，追加从手部指向目标的短能量连线
    if (activeTask && anchorMap.has(activeTask.path)) {
      const targetAnchor = anchorMap.get(activeTask.path)!
      buildEnergyBeam(batch, [pos.x, pos.y + 1.3, pos.z], targetAnchor, PLANET.amberGlow, time * 1.4, 1.4, 6)
    }

    const fid = `farmer:${role}`
    buildLegoMinifig(batch, pos.x, pos.y, pos.z, {
      role,
      bound: Boolean(agent),
      busy: isBusy,
      moving: pos.moving,
      time,
      facing: pos.facing,
      hovered: hoveredId === fid,
    })

    if (xray && isBusy) {
      batch.cylinder(pos.x, pos.y + 3.2, pos.z, 0.2, 8.5, PLANET.energyCyan, { alpha: 0.58, emissive: 1.0 })
    }

    const fAnchor: Vec3 = [pos.x, pos.y + 3.45, pos.z]
    anchorMap.set(fid, fAnchor)
    batch.addHitBox({
      id: fid,
      kind: 'farmer',
      min: [pos.x - 1.05, pos.y, pos.z - 1.05],
      max: [pos.x + 1.05, pos.y + 3.2, pos.z + 1.05],
      anchor: fAnchor,
      payload: { role, agent },
    })
    const tel = formatTelemetry(activeTask)
    labels.push({
      id: fid,
      kind: 'farmer',
      anchor: fAnchor,
      title: agent ? agent.title : `${ROLE_TITLE[role]}·点此孵化`,
      badge: ROLE_TITLE[role],
      badgeTone: isBusy ? 'verify' : 'normal',
      busy: isBusy,
      muted: !agent,
      priority: isBusy ? 'high' : 'low',
      ...tel,
    })
    minimapDots.push({
      id: fid,
      x: pos.x,
      z: pos.z,
      color: isBusy ? PLANET.energyCyan : PLANET.amberGlow,
      kind: 'farmer',
      pulse: isBusy,
    })
  })

  // 8. 🌙 24 路暗夜戏剧局部点光源（高优先级告警/火箭光源已在前注入，此处补充地标与街灯暖光池）
  addDecoLight(batch, barnX, plazaY + 4.2, barnZ + 4.2, PLANET.amberWarm, 28, 2.0, xray)
  addDecoLight(batch, beaconX, plazaY + 8.1, beaconZ, PLANET.amberGlow, 30, 1.55, xray)
  addDecoLight(batch, campX, plazaY + 1.8, campZ, PLANET.lavaOrange, 18, 1.75 + Math.sin(time * 9) * 0.2, xray)
  addDecoLight(batch, wfX + 1.4, 1.6, wfZ, PLANET.energyCyan, 24, 1.65, xray)
  addDecoLight(batch, L.wellPierCX, 3.6, L.wellPierCZ, PLANET.energyCyan, 24, 1.15, xray)
  addDecoLight(batch, L.lighthouseX, 7.2, L.lighthouseZ, PLANET.amberGlow, 24, 1.4, xray)
  addDecoLight(batch, L.bugCenterX, 3.6, L.bugPadCZ - L.bugPadD * 0.42, PLANET.lavaOrange, 24, 1.5, xray)
  addDecoLight(batch, fx, 2.8, fz, PLANET.energyCyan, 22, 1.5, xray)
  addDecoLight(batch, 0, 3.5, -9.8, PLANET.amberWarm, 22, 1.55, xray)
  addDecoLight(batch, -18.5, 3.5, -9.8, PLANET.amberWarm, 20, 1.4, xray)
  addDecoLight(batch, 0, 3.5, 7.5, PLANET.amberWarm, 20, 1.45, xray)
  addDecoLight(batch, 0, 3.5, 19.5, PLANET.amberWarm, 20, 1.4, xray)
  addDecoLight(batch, L.issueCenterX, L.terraceY + 3.6, L.districtStartZ + 1.85 * L.pitch, PLANET.amberWarm, 22, 1.5, xray)

  // 9. 街区宏大标牌（修复 plaza 计数：仅统计实际绑定值守的岗位数，与 HUD「值守 N」完全一致！）
  const dutyFarmerCount = ROLES.filter((role) => {
    const agentId = state.config.farmers[role]?.agentId
    return Boolean(agentId && state.agents.some((a) => a.id === agentId))
  }).length

  const districts: SceneDistrict[] = [
    {
      id: 'overview',
      label: '星球俯瞰',
      emoji: '🪐',
      cx: L.islandCX,
      cz: L.islandCZ - 2,
      distance: 108,
      color: '#94a3b8',
      count: state.bugs.length + state.issues.length + state.perfs.length,
    },
    {
      id: 'plaza',
      label: 'BIU 指挥高台',
      emoji: '🏛️',
      cx: L.citadelCX,
      cz: L.citadelCZ + 1.5,
      distance: 46,
      color: PLANET.amberGlow,
      count: dutyFarmerCount,
    },
    {
      id: 'bugs',
      label: '故障隔离坞',
      emoji: '🌋',
      cx: L.bugCenterX,
      cz: L.bugPadCZ,
      distance: 46,
      color: PLANET.crimsonAlert,
      count: state.bugs.filter((b) => b.stage !== 'done').length,
    },
    {
      id: 'issues',
      label: 'BIU 建设村落',
      emoji: '🏗️',
      cx: L.issueCenterX,
      cz: L.frontPadCZ + 5,
      distance: 52,
      color: PLANET.emeraldOk,
      count: state.issues.length,
    },
    {
      id: 'wells',
      label: '星光压测港',
      emoji: '🌊',
      cx: L.wellPierCX,
      cz: L.wellPierCZ,
      distance: 44,
      color: PLANET.energyCyan,
      count: state.perfs.length,
    },
  ]

  for (const d of districts) {
    if (d.id === 'overview') continue
    labels.push({
      id: `district:${d.id}`,
      kind: 'district',
      anchor: [d.cx, d.id === 'plaza' ? plazaY + 8.8 : 6.6, d.cz],
      title: `${d.emoji} ${d.label}`,
      badge: `${d.count}`,
      badgeTone: d.id === 'bugs' && d.count > 0 ? 'p0' : d.id === 'wells' ? 'verify' : 'normal',
      priority: 'high',
    })
  }

  return {
    labels,
    anchorMap,
    islandBounds: L.islandBounds,
    districts,
    minimapDots,
  }
}

/* ==================== 公开 API：静态/动态双批处理 + 100% 兼容总入口 ==================== */

/**
 * 构建星球静态不透明积木与凸点（地壳、晶脉、底板、阶梯、静体建筑、树木、路灯等）。
 * 配合 `renderer.setStaticBatch(staticBatch)` 仅在结构/透视模式变化时重建一次！
 */
export function buildLegoPlanetStatic(
  batch: LegoBatch,
  opts: StaticSceneOptions,
): { islandBounds: { minX: number; maxX: number; minZ: number; maxZ: number } } {
  batch.clear()
  const layout = computePlanetLayout(opts.state)
  appendPlanetStatic(batch, layout, Boolean(opts.xrayMode))
  return { islandBounds: layout.islandBounds }
}

/**
 * 构建星球每帧动态元素（轨道卫星与陨石环、火箭发射、月球车、瀑布水花、压测水井、甲虫、研发舱、平滑寻路小人、能量光束、全部点光源与碰撞盒）。
 */
export function buildLegoPlanetDynamic(batch: LegoBatch, opts: BuildSceneOptions): SceneBuildResult {
  batch.clear()
  const layout = computePlanetLayout(opts.state)
  return appendPlanetDynamic(batch, layout, opts)
}

/**
 * 向后兼容总入口：在同一个 LegoBatch 中依次写入静态与动态全部乐高星球场景。
 */
export function buildLegoFarmScene(batch: LegoBatch, opts: BuildSceneOptions): SceneBuildResult {
  batch.clear()
  const layout = computePlanetLayout(opts.state)
  appendPlanetStatic(batch, layout, Boolean(opts.xrayMode))
  return appendPlanetDynamic(batch, layout, opts)
}
