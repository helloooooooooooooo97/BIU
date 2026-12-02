/**
 * BIU 研发基地 · 暗夜全颗粒 3D 乐高星球（LEGO Planet Diorama）：
 * - 100% 恢复全颗粒乐高凸点质感（底板/高台/道路/屋顶/地块全带真实 3D 乐高凸点）
 * - 真正的暗夜星际光池氛围：深邃星际底色 + 24 路暖金/青蓝/熔岩红局部点光源照亮颗粒
 * - 不规则多层星球浮空地壳 + 发光地核晶脉 + 环绕乐高星环陨石带与轨道卫星
 * - 超丰富微缩工程细节：
 *   1. 🏛️ BIU 指挥高台（主控塔 + 发射台红白火箭 + 孵化传送舱 + 农具工坊 + 阶梯瀑布源头）
 *   2. 🌊 能源压测港（发光海湾 + 港口灯塔 + 吊货起重机 + 泊岸科研船 + 集装箱 + 3D 指标柱水井）
 *   3. 🌋 故障隔离熔炉区（深紫玄武岩 + 熔岩警戒沟 + 工业龙门吊 + 旋转雷达 + 体型分级机械虫）
 *   4. 🏗️ BIU 研发城邦（双层阶梯颗粒梯田 + 中央发光喷泉广场 + 实体彩顶研发舱/双层暖灯塔楼）
 *   5. 🚗 活起来的世界：大道巡游发光月球工程车、动态瀑布流、角落岩山雷达、篝火营地、萤火星尘
 */
import type { FarmAgentSummary, FarmItem, FarmStatePayload, FarmerRole } from '../shared/types.ts'
import { LegoBatch, type HitBox, type Vec3 } from './lego-engine.ts'

export type SceneLabel = {
  id: string
  kind: HitBox['kind'] | 'district'
  anchor: Vec3
  title: string
  badge?: string
  badgeTone?: 'normal' | 'p0' | 'p1' | 'ripe' | 'verify' | 'alarm'
  progress?: number
  busy?: boolean
  muted?: boolean
  priority?: 'high' | 'normal' | 'low'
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

const ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

/** 暗夜星际乐高实色卡（沉稳暗调压底 + 饱满经典乐高主色 + 浓郁暖金/青蓝/红光池） */
const PLANET = {
  // 星球地壳与地形（深沉暗夜调，让灯光与颗粒层次跳出来）
  crustCore: '#14172b',
  crustDeep: '#1d223d',
  crustRock: '#2a3152',
  crustSoil: '#3a2b28',
  surfaceDark: '#193b33',
  surfaceStud: '#214d43',
  surfaceTerrace: '#1f493e',
  surfaceTerraceStud: '#295e50',
  roadDark: '#363f54',
  roadTrim: '#4c5873',
  plazaSlate: '#3e475e',
  plazaTrim: '#636e8a',
  woodDeck: '#6e4324',
  woodDark: '#4a2b16',

  // 故障熔炉区
  basalt: '#241e38',
  basaltPad: '#31284a',
  lavaOrange: '#ff5514',

  // 经典乐高实体主色
  legoRed: '#d92620',
  legoDarkRed: '#961915',
  legoWhite: '#dce3ee',
  legoLightGray: '#8d99ae',
  legoDarkGray: '#2b3247',
  legoYellow: '#f5be18',
  legoBlue: '#226ce0',
  legoGreen: '#239e54',
  legoPipeRim: '#34c76b',

  // 星际发光语义色
  lampWarm: '#ffb830',
  windowAmber: '#ffa826',
  energyCyan: '#22d3ee',
  coreViolet: '#a855f7',
  harborBlue: '#0e4c7d',
  alertCrimson: '#ff2652',
  emeraldOk: '#2ee58a',
} as const

/** 研发城邦各模组舱的经典乐高配色池 */
const MODULE_PALETTE = [
  { main: '#d92620', dark: '#961915' }, // 乐高经典红
  { main: '#226ce0', dark: '#174999' }, // 乐高经典蓝
  { main: '#e6a817', dark: '#a6760d' }, // 乐高工程黄
  { main: '#1e9e5a', dark: '#136e3e' }, // 乐高翡翠绿
  { main: '#d9468f', dark: '#9c2c64' }, // 乐高品红
  { main: '#7c3aed', dark: '#5423a8' }, // 星际电紫
] as const

const ROLE_SHIRT: Record<FarmerRole, string> = {
  scout: '#226ce0',
  fixer: '#d92620',
  verifier: '#149e96',
  harvester: '#239e54',
}

const ROLE_HAT: Record<FarmerRole, string> = {
  scout: '#f5be18',
  fixer: '#d92620',
  verifier: '#22d3ee',
  harvester: '#239e54',
}

const ROLE_TITLE: Record<FarmerRole, string> = {
  scout: '巡检',
  fixer: '除虫',
  verifier: '验收',
  harvester: '收获',
}

function stableHash(str: string): number {
  let h = 2166136261
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return Math.abs(h)
}

/** 经典乐高圆柱管道 */
function buildWarpPipe(
  batch: LegoBatch,
  x: number,
  y: number,
  z: number,
  h = 2.0,
  color: string = PLANET.legoGreen,
  rim: string = PLANET.legoPipeRim,
) {
  batch.cylinder(x, y, z, 0.8, h, color)
  batch.cylinder(x, y + h, z, 1.02, 0.52, rim)
  batch.cylinder(x, y + h + 0.5, z, 0.7, 0.08, '#080c1a')
}

/** 暗夜暖金乐高路灯 */
function buildLegoStreetLamp(
  batch: LegoBatch,
  x: number,
  y: number,
  z: number,
  color: string = PLANET.lampWarm,
  castLight = false,
) {
  batch.brick(x, y, z, 0.72, 0.28, 0.72, PLANET.legoDarkGray, { studs: true, studStep: 0.72 })
  batch.cylinder(x, y + 0.28, z, 0.14, 2.55, '#252d45')
  batch.brick(x, y + 2.83, z, 0.56, 0.14, 0.56, PLANET.legoDarkGray)
  batch.cylinder(x, y + 2.97, z, 0.27, 0.48, color, { emissive: 1.0 })
  batch.brick(x, y + 3.45, z, 0.66, 0.18, 0.66, PLANET.legoDarkRed, { studs: true, studStep: 0.66 })
  if (castLight) {
    batch.light(x, y + 3.4, z, color, 20, 1.8)
  }
}

/** 带乐高凸点的阶梯石阶 */
function buildLegoStairs(
  batch: LegoBatch,
  cx: number,
  zStart: number,
  zEnd: number,
  yStart: number,
  yEnd: number,
  width: number,
  steps = 5,
  color: string = PLANET.plazaSlate,
) {
  const dz = (zEnd - zStart) / steps
  for (let i = 0; i < steps; i++) {
    const t = (i + 1) / steps
    const h = Math.max(0.25, yStart + (yEnd - yStart) * t)
    const sz = zStart + (i + 0.5) * dz
    batch.brick(cx, 0, sz, width, h, Math.abs(dz) + 0.12, i % 2 === 0 ? color : PLANET.roadTrim, {
      studs: true,
      studStep: 1.2,
    })
  }
}

/** 搭建 1 座带乐高颗粒的阶梯岩山 + 发光水晶脉 + 山顶深空旋转雷达 */
function buildCraterMountain(batch: LegoBatch, cx: number, cz: number, time: number) {
  batch.brick(cx, 0, cz, 11.5, 1.5, 10.5, PLANET.crustRock, { studs: true, studStep: 1.8 })
  batch.brick(cx - 0.6, 1.5, cz - 0.5, 8.6, 1.6, 7.8, '#333b63', { studs: true, studStep: 1.6 })
  batch.brick(cx - 1.0, 3.1, cz - 0.8, 5.8, 1.5, 5.4, '#3d4775', { studs: true, studStep: 1.4 })
  batch.brick(cx - 1.2, 4.6, cz - 1.0, 3.2, 1.2, 3.2, PLANET.plazaTrim, { studs: true, studStep: 1.0 })

  // 山体侧面发光星际紫水晶簇
  batch.brick(cx + 3.2, 1.5, cz + 2.4, 0.65, 1.4, 0.65, PLANET.coreViolet, { rotY: 0.4, emissive: 0.95 })
  batch.brick(cx + 4.0, 1.5, cz + 1.8, 0.5, 0.95, 0.5, PLANET.energyCyan, { rotY: -0.3, emissive: 0.9 })
  batch.light(cx + 3.5, 2.8, cz + 2.2, PLANET.coreViolet, 15, 1.25)

  // 山顶深空监听雷达塔
  const rx = cx - 1.2
  const rz = cz - 1.0
  batch.cylinder(rx, 5.8, rz, 0.36, 1.4, PLANET.legoLightGray)
  const spin = time * 0.9
  batch.brick(rx, 7.25, rz, 2.6, 0.3, 1.4, PLANET.legoWhite, { rotY: spin, studs: true, studStep: 0.7 })
  batch.brick(rx + Math.sin(spin) * 0.6, 7.65, rz + Math.cos(spin) * 0.6, 0.25, 0.9, 0.25, PLANET.energyCyan, {
    emissive: 1.0,
  })
}

/** 搭建暖光篝火露营休整点（增加基地人情味与暖光池） */
function buildCampfireSite(batch: LegoBatch, cx: number, y: number, cz: number, time: number) {
  batch.brick(cx, y, cz, 4.8, 0.2, 4.8, PLANET.roadDark, { studs: true, studStep: 1.2 })
  // 石圈
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2
    batch.brick(cx + Math.cos(a) * 0.9, y + 0.2, cz + Math.sin(a) * 0.9, 0.52, 0.34, 0.52, PLANET.legoLightGray, {
      studs: true,
      studStep: 0.52,
    })
  }
  // 跳动火焰砖 + 飘升火星
  const f1 = 0.75 + Math.sin(time * 9) * 0.2
  const f2 = 0.55 + Math.cos(time * 11) * 0.18
  batch.brick(cx, y + 0.28, cz, 0.62, f1, 0.62, PLANET.lavaOrange, { rotY: time * 1.6, emissive: 1.0 })
  batch.brick(cx, y + 0.55, cz, 0.4, f2, 0.4, PLANET.legoYellow, { rotY: -time * 2.2, emissive: 1.0 })
  const sparkY = y + 1.2 + ((time * 1.4) % 1.6)
  batch.brick(cx + Math.sin(time * 4) * 0.3, sparkY, cz + Math.cos(time * 3) * 0.3, 0.18, 0.18, 0.18, '#fde047', {
    emissive: 1.0,
  })
  // 两侧乐高木长凳
  batch.brick(cx - 1.9, y + 0.2, cz, 0.55, 0.45, 2.0, PLANET.woodDeck, { studs: true, studStep: 0.55 })
  batch.brick(cx + 1.9, y + 0.2, cz, 0.55, 0.45, 2.0, PLANET.woodDeck, { studs: true, studStep: 0.55 })
  batch.light(cx, y + 1.8, cz, PLANET.lampWarm, 18, 1.9)
}

/** 搭建发射台 & 红白经典乐高研发火箭（BIU 星球地标！） */
function buildLegoRocketLaunchpad(batch: LegoBatch, cx: number, baseY: number, cz: number, time: number) {
  // 发射台钢结构底座
  batch.brick(cx, baseY, cz, 5.4, 0.38, 5.4, PLANET.legoDarkGray, { studs: true, studStep: 1.05 })
  batch.brick(cx, baseY + 0.38, cz, 3.8, 0.24, 3.8, '#3f4a66')
  // 四角黄黑警示墩
  for (const dx of [-2.3, 2.3]) {
    for (const dz of [-2.3, 2.3]) {
      batch.brick(cx + dx, baseY + 0.38, cz + dz, 0.52, 0.45, 0.52, PLANET.legoYellow, { studs: true, studStep: 0.52 })
    }
  }
  // 引擎预热青蓝微光槽
  const pulse = 0.65 + Math.sin(time * 4.5) * 0.25
  batch.cylinder(cx, baseY + 0.62, cz, 1.15, 0.16, PLANET.energyCyan, { emissive: pulse })

  // 火箭四片红色尾翼 + 引擎喷口
  batch.brick(cx, baseY + 0.78, cz, 2.6, 1.2, 0.38, PLANET.legoRed)
  batch.brick(cx, baseY + 0.78, cz, 0.38, 1.2, 2.6, PLANET.legoRed)
  batch.cylinder(cx, baseY + 0.72, cz, 0.62, 0.55, PLANET.legoDarkGray)
  // 火箭白色主箭体 + 红色环带 + 发光观测舷窗
  batch.cylinder(cx, baseY + 1.25, cz, 0.92, 4.4, PLANET.legoWhite)
  batch.cylinder(cx, baseY + 2.8, cz, 0.98, 0.65, PLANET.legoRed)
  batch.brick(cx, baseY + 4.15, cz + 0.88, 0.58, 0.58, 0.22, PLANET.energyCyan, { emissive: 1.0 })
  // 阶梯红色整流罩鼻锥
  batch.cylinder(cx, baseY + 5.65, cz, 0.74, 0.75, PLANET.legoRed)
  batch.cylinder(cx, baseY + 6.4, cz, 0.48, 0.65, PLANET.legoRed)
  batch.cylinder(cx, baseY + 7.05, cz, 0.22, 0.65, PLANET.legoWhite)
  batch.cylinder(cx, baseY + 7.7, cz, 0.14, 0.35, PLANET.lampWarm, { emissive: 1.0 })

  // 左侧发射塔架（红色桁架 + 臂桥）
  const gx = cx - 2.15
  batch.brick(gx, baseY + 0.38, cz, 0.75, 6.4, 0.75, PLANET.legoDarkRed, { studs: true, studStep: 0.75 })
  batch.brick(gx + 0.85, baseY + 3.8, cz, 1.5, 0.28, 0.55, PLANET.legoLightGray)
  batch.brick(gx + 0.85, baseY + 5.4, cz, 1.35, 0.28, 0.48, PLANET.legoLightGray)
  batch.cylinder(gx, baseY + 6.8, cz, 0.2, 0.35, PLANET.alertCrimson, { emissive: Math.sin(time * 6) > 0 ? 1.0 : 0.25 })

  batch.light(cx, baseY + 3.2, cz + 2.4, PLANET.lampWarm, 20, 1.55)
}

/** 搭建 BIU 主控指挥城堡塔 + 旋转星际风轮灯塔 */
function buildBiuCommandCitadel(batch: LegoBatch, cx: number, baseY: number, cz: number, time: number, hovered: boolean) {
  const glow = hovered ? 0.22 : 0
  // 带凸点深灰城基
  batch.brick(cx, baseY, cz, 8.0, 0.55, 6.0, PLANET.legoDarkGray, { studs: true, studStep: 1.0 })
  // 主红白乐高指挥大厅
  batch.brick(cx, baseY + 0.55, cz, 7.0, 3.5, 5.0, PLANET.legoRed, { emissive: glow })
  for (const dx of [-3.35, 3.35]) {
    for (const dz of [-2.35, 2.35]) {
      batch.brick(cx + dx, baseY + 0.55, cz + dz, 0.58, 3.7, 0.58, PLANET.legoWhite, { studs: true, studStep: 0.58 })
    }
  }
  // 拱门大厅入口 + 暖金雨棚灯
  batch.brick(cx, baseY + 0.55, cz + 2.52, 2.3, 2.3, 0.2, PLANET.woodDeck)
  batch.brick(cx, baseY + 2.85, cz + 2.56, 2.7, 0.26, 0.26, PLANET.legoWhite, { studs: true, studStep: 0.65 })
  batch.brick(cx, baseY + 3.3, cz + 2.66, 0.8, 0.42, 0.32, PLANET.lampWarm, { emissive: 1.0 })

  // 双侧明亮暖金指挥室全景窗
  for (const wx of [-2.2, 2.2]) {
    batch.brick(cx + wx, baseY + 1.7, cz + 2.52, 1.15, 1.15, 0.16, PLANET.legoWhite)
    batch.brick(cx + wx, baseY + 1.85, cz + 2.58, 0.84, 0.84, 0.14, PLANET.windowAmber, { emissive: 1.0 })
  }

  // 阶梯全颗粒乐高人字坡顶
  batch.brick(cx, baseY + 4.05, cz, 7.6, 0.5, 5.6, PLANET.legoDarkRed, { studs: true, studStep: 1.0 })
  batch.brick(cx, baseY + 4.55, cz, 6.2, 0.52, 4.3, PLANET.legoRed, { studs: true, studStep: 1.0 })
  batch.brick(cx, baseY + 5.07, cz, 4.7, 0.5, 3.0, '#eb3934', { studs: true, studStep: 0.95 })
  batch.brick(cx, baseY + 5.57, cz, 3.2, 0.45, 1.8, PLANET.legoDarkRed, { studs: true, studStep: 0.9 })
  batch.brick(cx, baseY + 6.02, cz, 3.3, 0.26, 0.72, PLANET.legoWhite, { studs: true, studStep: 0.82 })

  // 右侧高耸信号灯塔 + 旋转金色能量风轮
  const tx = cx + 4.3
  const tz = cz - 0.7
  batch.brick(tx, baseY, tz, 2.2, 0.55, 2.2, PLANET.legoDarkGray, { studs: true, studStep: 1.0 })
  batch.brick(tx, baseY + 0.55, tz, 1.8, 5.8, 1.8, PLANET.legoWhite)
  batch.brick(tx, baseY + 3.3, tz, 1.9, 0.65, 1.9, PLANET.energyCyan, { emissive: 0.95 })
  batch.brick(tx, baseY + 6.35, tz, 2.05, 0.45, 2.05, PLANET.legoRed, { studs: true, studStep: 1.0 })
  batch.cylinder(tx, baseY + 6.8, tz, 0.42, 1.15, PLANET.lampWarm, { emissive: 1.0 })
  const spin = time * 1.4
  batch.brick(tx, baseY + 7.5, tz, 4.2, 0.22, 0.5, PLANET.legoYellow, { rotY: spin, emissive: 0.65 })
  batch.brick(tx, baseY + 7.5, tz, 0.5, 0.22, 4.2, PLANET.legoYellow, { rotY: spin, emissive: 0.65 })
  batch.cylinder(tx, baseY + 7.72, tz, 0.34, 0.28, PLANET.legoRed)

  batch.light(cx, baseY + 3.8, cz + 4.2, PLANET.windowAmber, 26, 2.1)
  batch.light(tx, baseY + 7.8, tz, PLANET.lampWarm, 26, 1.55)
}

/** 搭建高台倾泻入海湾的动态青蓝能源瀑布 + 石拱桥 */
function buildEnergyWaterfallAndCanal(batch: LegoBatch, x: number, zTop: number, zBottom: number, yTop: number, time: number) {
  // 瀑布崖壁落水
  batch.brick(x, 0.0, zTop + 0.55, 3.0, yTop + 0.1, 0.85, PLANET.energyCyan, { alpha: 0.82, emissive: 0.85 })
  // 动态倾泻水花乐高块
  for (let i = 0; i < 6; i++) {
    const phase = (time * 1.8 + i / 6) % 1
    const wy = yTop * (1 - phase)
    const wx = x + ((i % 3) - 1) * 0.72
    batch.brick(wx, wy, zTop + 0.95 + phase * 0.4, 0.42, 0.42, 0.42, '#bae6fd', { emissive: 1.0 })
  }
  // 底部水潭白沫
  batch.brick(x, 0.08, zTop + 1.55, 3.6, 0.22, 1.4, '#e0f2fe', { alpha: 0.8, emissive: 0.75 })
  // 连接海湾的发光运河
  const canalLen = Math.max(2, zBottom - zTop - 1.2)
  batch.brick(x, -0.1, zTop + 1.2 + canalLen * 0.5, 2.8, 0.24, canalLen, PLANET.harborBlue, {
    alpha: 0.88,
    emissive: 0.55,
  })
  batch.light(x, 1.8, zTop + 1.5, PLANET.energyCyan, 16, 1.45)
}

/** 搭建大道上缓缓巡游的乐高月球工程车（带车头暖光大灯！） */
function buildPatrolRover(batch: LegoBatch, time: number) {
  const cycle = time * 0.22
  const x = Math.sin(cycle) * 32
  const z = -7.2
  const dir = Math.cos(cycle) >= 0 ? 1 : -1
  const rotY = dir > 0 ? Math.PI * 0.5 : -Math.PI * 0.5

  const put = (lx: number, ly: number, lz: number, w: number, h: number, d: number, col: string, opts?: { studs?: boolean; studStep?: number; emissive?: number }) => {
    const c = Math.cos(rotY)
    const s = Math.sin(rotY)
    batch.brick(x + lx * c + lz * s, 0.16 + ly, z - lx * s + lz * c, w, h, d, col, {
      rotY,
      studs: opts?.studs,
      studStep: opts?.studStep,
      emissive: opts?.emissive,
    })
  }

  // 4 个黑色越野乐高轮胎
  for (const wx of [-0.72, 0.72]) {
    for (const wz of [-0.85, 0.85]) {
      put(wx, 0.0, wz, 0.34, 0.55, 0.55, '#111827')
    }
  }
  // 工程黄底盘 + 白色驾驶舱 + 透明蓝挡风玻璃
  put(0, 0.26, 0, 1.32, 0.42, 2.35, PLANET.legoYellow, { studs: true, studStep: 0.65 })
  put(0, 0.68, 0.35, 1.18, 0.72, 1.05, PLANET.legoWhite, { studs: true, studStep: 0.58 })
  put(0, 0.78, 0.88, 0.96, 0.45, 0.14, PLANET.energyCyan, { emissive: 0.85 })
  // 车斗装载彩色能源积木
  put(0, 0.68, -0.62, 0.9, 0.52, 0.72, PLANET.legoBlue, { studs: true, studStep: 0.45 })
  // 车顶闪烁橙警灯 + 车头双暖光大灯
  put(0, 1.4, 0.35, 0.28, 0.24, 0.28, PLANET.lampWarm, { emissive: Math.sin(time * 8) > 0 ? 1.0 : 0.35 })
  put(-0.42, 0.42, 1.2, 0.24, 0.2, 0.12, '#fef08a', { emissive: 1.0 })
  put(0.42, 0.42, 1.2, 0.24, 0.2, 0.12, '#fef08a', { emissive: 1.0 })

  // 移动车头真实暖光束
  batch.light(x + dir * 2.2, 1.3, z, PLANET.lampWarm, 13, 1.35)
}

/** 搭建星光压测港的港口灯塔、吊货起重机与泊岸乐高科研船 */
function buildHarborLandmarks(batch: LegoBatch, pierMaxX: number, pierMinZ: number, pierMaxZ: number, time: number) {
  // 1. 港口角落红白条纹乐高灯塔
  const lx = pierMaxX - 0.8
  const lz = pierMinZ + 0.8
  batch.brick(lx, 0.32, lz, 2.2, 0.4, 2.2, PLANET.legoDarkGray, { studs: true, studStep: 1.0 })
  batch.cylinder(lx, 0.72, lz, 0.82, 1.3, PLANET.legoWhite)
  batch.cylinder(lx, 2.02, lz, 0.76, 1.3, PLANET.legoRed)
  batch.cylinder(lx, 3.32, lz, 0.7, 1.3, PLANET.legoWhite)
  batch.cylinder(lx, 4.62, lz, 0.66, 0.9, PLANET.lampWarm, { emissive: 1.0 })
  batch.cylinder(lx, 5.52, lz, 0.78, 0.42, PLANET.legoDarkRed)
  batch.light(lx, 5.2, lz, PLANET.lampWarm, 22, 1.65)

  // 2. 泊岸乐高科研巡逻船（在海湾水面上轻轻摇晃）
  const bx = pierMaxX + 2.8
  const bz = (pierMinZ + pierMaxZ) * 0.5 + 1.5
  const bob = Math.sin(time * 2.4) * 0.08
  batch.brick(bx, 0.02 + bob, bz, 2.1, 0.52, 4.2, PLANET.legoRed)
  batch.brick(bx, 0.54 + bob, bz, 1.85, 0.28, 3.6, PLANET.legoWhite, { studs: true, studStep: 0.9 })
  batch.brick(bx, 0.82 + bob, bz - 0.4, 1.25, 0.95, 1.5, PLANET.legoWhite, { studs: true, studStep: 0.62 })
  batch.brick(bx, 1.05 + bob, bz + 0.36, 0.96, 0.44, 0.14, PLANET.energyCyan, { emissive: 0.95 })
  batch.cylinder(bx, 1.77 + bob, bz - 0.5, 0.1, 1.2, PLANET.legoLightGray)
  batch.brick(bx, 2.85 + bob, bz - 0.5, 0.28, 0.28, 0.28, PLANET.lampWarm, { emissive: 1.0 })

  // 3. 码头木质货箱堆 + 黄色小吊机
  const cx = pierMaxX - 1.2
  const cz = pierMaxZ - 1.2
  batch.brick(cx, 0.32, cz, 1.15, 0.95, 1.15, PLANET.woodDeck, { studs: true, studStep: 0.58 })
  batch.brick(cx - 1.25, 0.32, cz, 1.05, 0.85, 1.05, PLANET.legoBlue, { studs: true, studStep: 0.52 })
  batch.brick(cx - 0.5, 1.27, cz, 0.95, 0.8, 0.95, PLANET.legoYellow, { studs: true, studStep: 0.48 })
}

/** 搭建建设城邦中央发光乐高数据喷泉广场 */
function buildCentralFountain(batch: LegoBatch, cx: number, y: number, cz: number, time: number) {
  batch.brick(cx, y, cz, 4.4, 0.22, 4.4, PLANET.plazaSlate, { studs: true, studStep: 1.1 })
  batch.brick(cx, y + 0.22, cz, 3.0, 0.45, 3.0, PLANET.legoLightGray, { studs: true, studStep: 0.95 })
  batch.brick(cx, y + 0.52, cz, 2.2, 0.22, 2.2, PLANET.energyCyan, { alpha: 0.85, emissive: 0.85 })
  batch.cylinder(cx, y + 0.55, cz, 0.36, 1.35, PLANET.legoWhite)
  batch.cylinder(cx, y + 1.85, cz, 0.85, 0.2, PLANET.legoLightGray)
  // 动态喷泉水珠砖
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + time * 1.4
    const phase = (time * 2.2 + i * 0.25) % 1
    const r = 0.25 + phase * 0.78
    const py = y + 2.0 + Math.sin(phase * Math.PI) * 0.95
    batch.brick(cx + Math.cos(a) * r, py, cz + Math.sin(a) * r, 0.22, 0.22, 0.22, '#7dd3fc', { emissive: 1.0 })
  }
  batch.light(cx, y + 2.2, cz, PLANET.energyCyan, 16, 1.35)
}

/** 搭建环绕星球飞行的乐高星环陨石带 + 轨道卫星 */
function buildOrbitalSpaceRing(batch: LegoBatch, cx: number, cz: number, time: number) {
  const ringCount = 26
  const rx = 68
  const rz = 52
  for (let i = 0; i < ringCount; i++) {
    const a = (i / ringCount) * Math.PI * 2 + time * 0.05
    const x = cx + Math.cos(a) * rx
    const z = cz + Math.sin(a) * rz
    const y = 3.5 + Math.sin(a * 2) * 4.2
    const size = i % 3 === 0 ? 1.15 : 0.72
    const isStar = i % 4 === 0
    batch.brick(
      x,
      y,
      z,
      size,
      size * 0.72,
      size,
      isStar ? PLANET.energyCyan : i % 2 === 0 ? PLANET.crustRock : PLANET.coreViolet,
      {
        rotY: a + time * 0.5,
        studs: !isStar && size > 1.0,
        studStep: 0.55,
        emissive: isStar ? 1.0 : 0.22,
      },
    )
  }

  // 1 颗高空环绕的 BIU 乐高轨道卫星
  const sa = time * 0.18 + 0.8
  const sx = cx + Math.cos(sa) * 58
  const sz = cz + Math.sin(sa) * 42
  const sy = 16.5 + Math.sin(time * 1.2) * 0.8
  batch.brick(sx, sy, sz, 1.5, 1.2, 1.5, PLANET.legoYellow, { rotY: -sa, studs: true, studStep: 0.72, emissive: 0.35 })
  // 蓝色太阳能帆板
  batch.brick(sx + Math.cos(-sa) * 2.4, sy + 0.3, sz - Math.sin(-sa) * 2.4, 2.4, 0.14, 1.1, PLANET.legoBlue, {
    rotY: -sa,
    emissive: 0.55,
  })
  batch.brick(sx - Math.cos(-sa) * 2.4, sy + 0.3, sz + Math.sin(-sa) * 2.4, 2.4, 0.14, 1.1, PLANET.legoBlue, {
    rotY: -sa,
    emissive: 0.55,
  })
  batch.cylinder(sx, sy + 1.2, sz, 0.16, 0.7, PLANET.energyCyan, { emissive: 1.0 })
}

/** 搭建全颗粒暗夜乐高小人 */
function buildLegoMinifig(
  batch: LegoBatch,
  x: number,
  y: number,
  z: number,
  opts: {
    role: FarmerRole
    bound: boolean
    busy: boolean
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
  const hop = opts.busy ? Math.abs(Math.sin(opts.time * 8.0)) * 0.32 * s : Math.sin(opts.time * 2.2 + x) * 0.03 * s
  const armSwing = opts.busy ? Math.sin(opts.time * 11) * 0.24 * s : 0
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
  const pants = opts.bound ? '#1d4ed8' : '#3e4756'
  const head = opts.bound ? '#f5be18' : '#94a3b8'
  const hat = opts.bound ? ROLE_HAT[opts.role] : '#64748b'
  const glow = opts.hovered ? 0.3 : 0

  if (opts.busy || opts.hovered) {
    batch.brick(x, y + 0.02, z, 1.65 * s, 0.1 * s, 1.65 * s, opts.busy ? PLANET.energyCyan : PLANET.lampWarm, {
      alpha: 0.78,
      emissive: 0.85,
    })
  }

  const stepL = opts.busy ? Math.sin(opts.time * 11) * 0.14 : 0
  put(-0.22, 0.0, stepL, 0.34, 0.65, 0.42, pants, { emissive: glow })
  put(0.22, 0.0, -stepL, 0.34, 0.65, 0.42, pants, { emissive: glow })
  put(0, 0.62, 0, 0.84, 0.16, 0.46, '#172554', { emissive: glow })
  put(0, 0.78, 0, 0.86, 0.72, 0.48, shirt, { emissive: glow })
  put(-0.2, 0.84, 0.25, 0.14, 0.5, 0.06, pants)
  put(0.2, 0.84, 0.25, 0.14, 0.5, 0.06, pants)
  put(-0.56, 0.84 + armSwing, 0.06, 0.24, 0.56, 0.26, shirt, { emissive: glow })
  put(-0.56, 0.68 + armSwing, 0.1, 0.22, 0.2, 0.22, head)
  put(0.56, 0.84 - armSwing, 0.06, 0.24, 0.56, 0.26, shirt, { emissive: glow })
  put(0.56, 0.68 - armSwing, 0.1, 0.22, 0.2, 0.22, head)

  if (opts.bound) {
    const toolColor =
      opts.role === 'fixer'
        ? PLANET.lavaOrange
        : opts.role === 'verifier'
          ? PLANET.energyCyan
          : opts.role === 'scout'
            ? PLANET.lampWarm
            : PLANET.emeraldOk
    put(0.62, 0.72 - armSwing, 0.36, 0.16, 0.16, 0.55, PLANET.woodDeck)
    put(0.62, 0.76 - armSwing, 0.62, 0.34, 0.34, 0.3, toolColor, { emissive: opts.busy ? 1.0 : 0.5 })
  }

  batch.cylinder(x, by + 1.52 * s, z, 0.36 * s, 0.56 * s, head, { emissive: glow })
  put(-0.14, 1.76, 0.35, 0.09, 0.12, 0.06, '#0f172a')
  put(0.14, 1.76, 0.35, 0.09, 0.12, 0.06, '#0f172a')
  put(0, 2.04, 0.08, 1.16, 0.14, 1.28, hat, { emissive: glow })
  put(0, 2.18, 0, 0.78, 0.34, 0.78, hat, { studs: true, studStep: 0.75, emissive: glow })

  if (opts.busy) {
    const bob = Math.sin(opts.time * 6.5) * 0.14
    put(0, 2.86 + bob, 0, 0.58, 0.58, 0.58, PLANET.energyCyan, { emissive: 0.95 })
  }
}

/** 搭建「+ 孵化乐高小人」翡翠管道传送舱 */
function buildSpawnPad(batch: LegoBatch, cx: number, baseY: number, cz: number, hovered: boolean, time: number) {
  const pulse = 0.6 + Math.sin(time * 3.4) * 0.28
  batch.brick(cx, baseY, cz, 3.0, 0.26, 3.0, PLANET.legoDarkGray, { studs: true, studStep: 0.95 })
  buildWarpPipe(batch, cx, baseY + 0.26, cz, 1.35, PLANET.legoGreen, hovered ? '#5ef281' : PLANET.legoPipeRim)
  const py = baseY + 2.55 + Math.sin(time * 3.5) * 0.14
  batch.brick(cx, py, cz, 1.05, 0.24, 0.28, PLANET.lampWarm, { rotY: time * 1.2, emissive: hovered ? 1.0 : pulse })
  batch.brick(cx, py, cz, 0.28, 0.24, 1.05, PLANET.lampWarm, { rotY: time * 1.2, emissive: hovered ? 1.0 : pulse })
}

/** 搭建能源压测港水井（全颗粒底座 + 翡翠管道井身 + 3D 发光指标水位柱） */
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
    latest: number | null
    threshold: number | null
    time: number
    castLight: boolean
  },
) {
  const alarm = opts.passed === false
  const waterHex = alarm ? PLANET.alertCrimson : PLANET.energyCyan
  const liftY = opts.hovered ? 0.26 : 0
  const y = baseY + liftY

  if (opts.selected || opts.hovered) {
    batch.brick(cx, baseY + 0.04, cz, 3.5, 0.14, 3.5, opts.selected ? PLANET.lampWarm : PLANET.energyCyan, {
      alpha: 0.8,
      emissive: 0.9,
    })
  }

  batch.brick(cx, y, cz, 3.0, 0.28, 3.0, PLANET.legoDarkGray, { studs: true, studStep: 0.95 })
  buildWarpPipe(
    batch,
    cx,
    y + 0.28,
    cz,
    1.25,
    alarm ? PLANET.legoDarkRed : PLANET.legoGreen,
    alarm ? PLANET.alertCrimson : PLANET.legoPipeRim,
  )

  const waveY = y + 1.95 + Math.sin(opts.time * (opts.running ? 9 : 2.8) + cx) * 0.06
  batch.cylinder(cx, waveY, cz, 0.72, 0.2, waterHex, { alpha: 0.9, emissive: alarm ? 1.0 : 0.88 })

  // 3D 指标水位柱（高度 = latest / threshold）
  const ratio =
    opts.latest != null && opts.threshold != null && opts.threshold > 0
      ? Math.max(0.18, Math.min(1.5, opts.latest / opts.threshold))
      : 0.35
  const gaugeH = 0.7 + ratio * 2.2
  const gaugeColor = alarm ? PLANET.alertCrimson : ratio > 0.75 ? PLANET.lampWarm : PLANET.emeraldOk
  batch.brick(cx + 1.22, y + 0.28, cz - 0.95, 0.44, gaugeH, 0.44, gaugeColor, { emissive: 0.95 })
  batch.brick(cx + 1.22, y + 0.28 + 2.9, cz - 0.95, 0.56, 0.12, 0.56, PLANET.legoWhite, { emissive: 0.5 })

  if (opts.castLight) {
    batch.light(cx, y + 2.4, cz, waterHex, 16, alarm ? 1.75 : 1.25)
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
}

function buildEmptyWellPad(batch: LegoBatch, cx: number, baseY: number, cz: number, hovered: boolean) {
  batch.brick(cx, baseY, cz, 2.7, 0.24, 2.7, hovered ? '#3b4a70' : '#26314d', { studs: true, studStep: 0.9 })
  batch.brick(cx, baseY + 0.28, cz, 1.3, 0.18, 0.34, PLANET.energyCyan, { emissive: hovered ? 1.0 : 0.5 })
  batch.brick(cx, baseY + 0.28, cz, 0.34, 0.18, 1.3, PLANET.energyCyan, { emissive: hovered ? 1.0 : 0.5 })
}

/** 搭建高台农具插件工坊 */
function buildLegoToolShed(batch: LegoBatch, cx: number, baseY: number, cz: number, count: number, hovered: boolean) {
  const glow = hovered ? 0.22 : 0
  batch.brick(cx, baseY, cz, 3.8, 0.28, 3.0, PLANET.legoDarkGray, { studs: true, studStep: 0.95 })
  batch.brick(cx, baseY + 0.28, cz - 1.1, 3.2, 2.2, 0.38, PLANET.woodDeck, { emissive: glow })
  batch.brick(cx - 1.4, baseY + 0.28, cz + 0.95, 0.36, 2.2, 0.36, PLANET.woodDark)
  batch.brick(cx + 1.4, baseY + 0.28, cz + 0.95, 0.36, 2.2, 0.36, PLANET.woodDark)
  batch.brick(cx, baseY + 2.48, cz, 3.8, 0.38, 3.1, PLANET.legoYellow, { studs: true, studStep: 0.95, emissive: glow })
  batch.brick(cx, baseY + 2.86, cz - 0.25, 3.2, 0.32, 1.9, PLANET.lampWarm, { studs: true, studStep: 0.95 })
  batch.brick(cx, baseY + 2.2, cz + 0.9, 1.1, 0.18, 0.26, PLANET.lampWarm, { emissive: 1.0 })

  batch.brick(cx, baseY + 0.28, cz + 0.2, 2.5, 0.72, 0.95, PLANET.woodDark, { studs: true, studStep: 0.8 })
  const toolPalette = [PLANET.legoRed, PLANET.legoBlue, PLANET.legoGreen, PLANET.coreViolet, PLANET.energyCyan]
  const shown = Math.max(2, Math.min(5, count))
  for (let i = 0; i < shown; i++) {
    batch.brick(cx - 0.9 + i * 0.45, baseY + 1.02, cz + 0.22, 0.34, 0.5, 0.34, toolPalette[i % toolPalette.length]!, {
      studs: true,
      studStep: 0.34,
      emissive: 0.68,
    })
  }
}

/**
 * 搭建 BIU 研发城邦实体乐高模组舱（#Issue）：
 * 彻底告别细框空笼子——哪怕 todo 阶段也是带彩顶与暖光舷窗的实体乐高研发小站！
 */
function buildBiuModulePod(
  batch: LegoBatch,
  cx: number,
  y: number,
  cz: number,
  stage: FarmItem['stage'],
  progress: number,
  colorIdx: number,
  time: number,
) {
  const mod = MODULE_PALETTE[colorIdx % MODULE_PALETTE.length]!

  if (stage === 'todo') {
    // 立项/种子阶段：实体彩顶乐高野战研发小舱 + 暖光舷窗 + 信号旗 + 顶面颗粒
    batch.brick(cx, y, cz, 2.5, 0.24, 2.5, PLANET.legoDarkGray, { studs: true, studStep: 0.82 })
    batch.brick(cx, y + 0.24, cz, 2.05, 1.05, 1.95, '#2f3a54')
    // 暖黄小舷窗 + 科技门
    batch.brick(cx - 0.42, y + 0.58, cz + 1.0, 0.52, 0.45, 0.1, PLANET.windowAmber, { emissive: 0.9 })
    batch.brick(cx + 0.42, y + 0.36, cz + 1.0, 0.55, 0.82, 0.1, mod.main)
    // 带凸点彩色斜屋顶
    batch.brick(cx, y + 1.29, cz, 2.45, 0.32, 2.3, mod.main, { studs: true, studStep: 0.8 })
    batch.brick(cx, y + 1.61, cz, 1.55, 0.26, 1.45, mod.dark, { studs: true, studStep: 0.74 })
    // 顶部信号旗杆 + 微微旋转的黄金小方块
    batch.cylinder(cx + 0.72, y + 1.61, cz - 0.52, 0.08, 0.95, PLANET.legoLightGray)
    batch.brick(cx, y + 2.3 + Math.sin(time * 3.4 + cx * 0.5) * 0.12, cz, 0.52, 0.52, 0.52, PLANET.legoYellow, {
      rotY: time * 1.2 + colorIdx,
      emissive: 0.9,
    })
    return
  }

  if (stage === 'active') {
    // 开发中：扩建中的两层带颗粒乐高研发工坊 + 暖光大厅 + 黄色工程吊臂
    const wallH = 1.55 + Math.min(1, Math.max(0.2, progress)) * 0.85
    batch.brick(cx, y, cz, 2.6, 0.26, 2.6, PLANET.legoDarkGray, { studs: true, studStep: 0.85 })
    batch.brick(cx, y + 0.26, cz, 2.25, wallH, 2.15, PLANET.legoWhite)
    batch.brick(cx, y + 0.55, cz + 1.1, 0.82, 0.96, 0.12, mod.main)
    batch.brick(cx + 0.72, y + 0.75, cz + 1.1, 0.54, 0.54, 0.12, PLANET.windowAmber, { emissive: 0.98 })
    batch.brick(cx, y + 0.26 + wallH, cz, 2.35, 0.28, 2.25, mod.main, { studs: true, studStep: 0.78 })
    const craneRot = Math.sin(time * 1.2 + cx) * 0.45
    batch.brick(cx + 0.85, y + 0.54 + wallH, cz - 0.65, 0.3, 1.35, 0.3, PLANET.legoYellow)
    batch.brick(cx + 0.45, y + 1.78 + wallH, cz - 0.65, 1.65, 0.24, 0.26, PLANET.legoYellow, {
      rotY: craneRot,
      emissive: 0.4,
    })
    return
  }

  if (stage === 'verifying') {
    // 待验收：封顶彩色穹顶乐高实验舱 + 青光屏幕 + 悬浮质检晶核
    batch.brick(cx, y, cz, 2.65, 0.26, 2.65, PLANET.legoDarkGray, { studs: true, studStep: 0.85 })
    batch.brick(cx, y + 0.26, cz, 2.3, 1.9, 2.2, PLANET.legoWhite)
    batch.brick(cx, y + 0.84, cz + 1.12, 1.12, 0.74, 0.14, PLANET.energyCyan, { emissive: 1.0 })
    batch.brick(cx, y + 2.16, cz, 2.7, 0.42, 2.5, mod.main, { studs: true, studStep: 0.88 })
    batch.brick(cx, y + 2.58, cz, 1.85, 0.38, 1.7, mod.dark, { studs: true, studStep: 0.85 })
    const dropY = y + 3.45 + Math.sin(time * 4.2 + cx) * 0.16
    batch.brick(cx, dropY, cz, 0.62, 0.62, 0.62, PLANET.energyCyan, { rotY: time * 1.9, emissive: 1.0 })
    return
  }

  // done（已上线）：通体点亮双层暖窗的 BIU 乐高地标塔楼 + 屋顶天线 + 悬浮金星
  batch.brick(cx, y, cz, 2.75, 0.28, 2.75, PLANET.legoDarkGray, { studs: true, studStep: 0.88 })
  batch.brick(cx, y + 0.28, cz, 2.4, 2.75, 2.3, '#2d3b59')
  for (const wy of [0.74, 1.82]) {
    batch.brick(cx, y + wy, cz + 1.18, 1.48, 0.62, 0.14, PLANET.windowAmber, { emissive: 1.0 })
    batch.brick(cx, y + wy, cz - 1.18, 1.48, 0.62, 0.14, PLANET.windowAmber, { emissive: 1.0 })
    batch.brick(cx + 1.22, y + wy, cz, 0.14, 0.62, 1.4, PLANET.windowAmber, { emissive: 1.0 })
    batch.brick(cx - 1.22, y + wy, cz, 0.14, 0.62, 1.4, PLANET.windowAmber, { emissive: 1.0 })
  }
  batch.brick(cx, y + 3.03, cz, 2.8, 0.44, 2.65, mod.main, { studs: true, studStep: 0.9 })
  batch.brick(cx, y + 3.47, cz, 1.9, 0.42, 1.8, mod.dark, { studs: true, studStep: 0.88 })
  batch.cylinder(cx + 0.72, y + 3.89, cz - 0.48, 0.12, 1.05, PLANET.legoWhite)
  batch.brick(cx, y + 4.55 + Math.sin(time * 3.8 + cx) * 0.16, cz, 0.56, 0.56, 0.56, PLANET.legoYellow, {
    rotY: time * 2.0,
    emissive: 1.0,
  })
}

/** 搭建暗夜故障区乐高机械甲虫（体型按 P0/P1/P2 分级 + 重试警告柱） */
function buildLegoBug(
  batch: LegoBatch,
  cx: number,
  y: number,
  cz: number,
  opts: { severity?: string; fused: boolean; stage: FarmItem['stage']; retries: number; time: number; castLight: boolean },
) {
  if (opts.stage === 'done') {
    const bob = Math.sin(opts.time * 3.4 + cx) * 0.14
    batch.brick(cx, y, cz, 1.6, 0.3, 1.6, PLANET.legoDarkGray, { studs: true, studStep: 0.78 })
    const sy = y + 0.72 + bob
    batch.brick(cx, sy, cz, 1.1, 0.36, 0.44, PLANET.emeraldOk, { rotY: opts.time * 1.4, emissive: 0.88 })
    batch.brick(cx, sy, cz, 0.44, 0.36, 1.1, PLANET.emeraldOk, { rotY: opts.time * 1.4, emissive: 0.88 })
    batch.brick(cx, sy + 0.42, cz, 0.48, 0.48, 0.48, PLANET.lampWarm, { rotY: -opts.time * 1.8, emissive: 1.0 })
    return
  }

  const isP0 = opts.severity === 'P0' || opts.fused
  const s = isP0 ? 1.18 : opts.severity === 'P1' ? 0.96 : 0.78
  const shell = isP0 ? PLANET.legoRed : opts.severity === 'P1' ? PLANET.lavaOrange : PLANET.legoYellow
  const dark = '#161326'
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
    bOpts?: { studs?: boolean; studStep?: number; emissive?: number },
  ) => {
    batch.brick(bx + (lx * cos + lz * sin) * s, y + ly * s, cz + (-lx * sin + lz * cos) * s, w * s, h * s, d * s, color, {
      rotY: rot,
      studs: bOpts?.studs,
      studStep: bOpts?.studStep ? bOpts.studStep * s : undefined,
      emissive: bOpts?.emissive,
    })
  }

  const legWiggle = Math.sin(opts.time * 9 + cx) * 0.06
  for (const lz of [-0.46, 0, 0.46]) {
    put(-0.88, 0.04 + (lz === 0 ? legWiggle : -legWiggle), lz, 0.44, 0.22, 0.2, dark)
    put(0.88, 0.04 + (lz === 0 ? -legWiggle : legWiggle), lz, 0.44, 0.22, 0.2, dark)
  }

  put(0, 0.16, 0, 1.48, 0.56, 1.54, shell, { studs: true, studStep: 0.74, emissive: isP0 ? 0.25 : 0.1 })
  put(0, 0.72, -0.04, 1.12, 0.42, 1.14, shell, { studs: true, studStep: 0.56, emissive: isP0 ? 0.25 : 0.1 })
  put(-0.34, 1.14, -0.26, 0.24, 0.22, 0.24, PLANET.legoWhite)
  put(0.34, 1.14, 0.22, 0.24, 0.22, 0.24, PLANET.legoWhite)
  put(0, 1.14, 0.28, 0.24, 0.24, 0.24, PLANET.legoWhite)

  put(0, 0.26, 0.9, 0.88, 0.56, 0.56, dark)
  const eyeColor = isP0 ? PLANET.alertCrimson : PLANET.lampWarm
  put(-0.22, 0.5, 1.18, 0.24, 0.24, 0.08, eyeColor, { emissive: 1.0 })
  put(0.22, 0.5, 1.18, 0.24, 0.24, 0.08, eyeColor, { emissive: 1.0 })

  for (let r = 0; r < Math.min(3, opts.retries); r++) {
    batch.brick(cx - 1.28, y + 0.1 + r * 0.44, cz - 1.15, 0.28, 0.34, 0.28, PLANET.alertCrimson, { emissive: 0.95 })
  }

  if (opts.stage === 'verifying') {
    batch.brick(bx + 0.72, y + 1.65 + Math.sin(opts.time * 4) * 0.14, cz, 0.5, 0.5, 0.5, PLANET.energyCyan, {
      rotY: opts.time * 2,
      emissive: 1.0,
    })
  }

  if (isP0) {
    const flash = 0.6 + Math.max(0, Math.sin(opts.time * (opts.fused ? 12 : 5))) * 0.55
    batch.cylinder(bx, y + 1.38 * s, cz, 0.28, 0.62, PLANET.alertCrimson, { emissive: flash })
    batch.cylinder(bx, y + 1.38 * s + 0.62, cz, 0.16, 0.22, '#ffe4e6', { emissive: flash })
    if (opts.castLight) {
      batch.light(bx, y + 2.4, cz, PLANET.alertCrimson, 16, opts.fused ? 1.9 : 1.35)
    }
  }
}

/** 搭建星际发光乐高松树 / 果树（全颗粒树冠） */
function buildPlanetTree(batch: LegoBatch, cx: number, y: number, cz: number, pine = false) {
  const trunkH = pine ? 2.1 : 1.65
  batch.cylinder(cx, y, cz, 0.4, trunkH, PLANET.woodDeck)
  const y0 = y + trunkH
  if (pine) {
    batch.brick(cx, y0, cz, 2.7, 0.7, 2.7, '#155c42', { studs: true, studStep: 0.9 })
    batch.brick(cx, y0 + 0.7, cz, 2.0, 0.68, 2.0, '#1d7a56', { studs: true, studStep: 0.9 })
    batch.brick(cx, y0 + 1.38, cz, 1.25, 0.6, 1.25, '#26996c', { studs: true, studStep: 0.62 })
    batch.brick(cx, y0 + 1.98, cz, 0.65, 0.46, 0.65, '#34d399', { studs: true, studStep: 0.65 })
  } else {
    batch.brick(cx, y0, cz, 2.4, 1.35, 2.4, '#1b6e4d', { studs: true, studStep: 0.8 })
    batch.brick(cx, y0 + 1.35, cz, 1.75, 0.5, 1.75, '#258f64', { studs: true, studStep: 0.85 })
    batch.brick(cx + 1.22, y0 + 0.6, cz + 0.35, 0.32, 0.32, 0.32, PLANET.lampWarm, { emissive: 0.85 })
    batch.brick(cx - 1.22, y0 + 0.45, cz - 0.45, 0.32, 0.32, 0.32, PLANET.energyCyan, { emissive: 0.85 })
  }
}

/** 3D 施工能量光束连线 */
function buildEnergyBeam(batch: LegoBatch, from: Vec3, to: Vec3, color: string, time: number) {
  const steps = 10
  for (let i = 1; i < steps; i++) {
    const t = i / steps + ((time * 0.45) % (1 / steps))
    if (t >= 1) continue
    const x = from[0] + (to[0] - from[0]) * t
    const z = from[2] + (to[2] - from[2]) * t
    const arc = Math.sin(t * Math.PI) * 3.8
    const y = from[1] + (to[1] - from[1]) * t + arc
    batch.brick(x, y, z, 0.34, 0.34, 0.34, color, { rotY: time * 3 + i, emissive: 1.0 })
  }
}

export type BuildSceneOptions = {
  state: FarmStatePayload
  fieldItems: FarmItem[]
  hoveredId: string
  selectedPath: string
  busyKey: string
  equippedTool: string
  time: number
}

/** 每帧构建完整「BIU 研发基地 · 暗夜全颗粒乐高星球」 */
export function buildLegoFarmScene(batch: LegoBatch, opts: BuildSceneOptions): SceneBuildResult {
  batch.clear()
  const labels: SceneLabel[] = []
  const anchorMap = new Map<string, Vec3>()
  const minimapDots: MinimapDot[] = []

  const { state, hoveredId, selectedPath, busyKey, time } = opts

  const bugItems = [...state.bugs]
  const issueItems = [...state.issues]
  const perfItems = [...state.perfs]

  const bugCols = 4
  const bugRows = Math.max(4, Math.ceil((bugItems.length + 2) / bugCols))
  const bugSlots = bugCols * bugRows

  const issueCols = issueItems.length >= 24 ? 7 : 6
  const issueRows = Math.max(4, Math.ceil((issueItems.length + 3) / issueCols))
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
  const districtStartZ = 2.0

  const bugCenterX = bugStartX + (bugGridW - plotSize) * 0.5
  const issueCenterX = issueStartX + (issueGridW - plotSize) * 0.5
  const districtCenterZ = districtStartZ + (districtDepth - plotSize) * 0.5

  const islandMinX = Math.min(-46, bugStartX - plotSize * 0.5 - 9.5)
  const islandMaxX = Math.max(54, issueStartX + issueGridW - plotSize * 0.5 + 9.5)
  const islandMinZ = -34
  const islandMaxZ = Math.max(34, districtStartZ + districtDepth + 9.5)
  const islandW = islandMaxX - islandMinX
  const islandD = islandMaxZ - islandMinZ
  const islandCX = (islandMinX + islandMaxX) * 0.5
  const islandCZ = (islandMinZ + islandMaxZ) * 0.5

  // 1. 多层阶梯式「浮空乐高星球地壳」（底部收束呈行星体态 + 发光地核晶脉 + 全颗粒乐高地表！）
  batch.brick(islandCX, -9.2, islandCZ, islandW * 0.42, 1.8, islandD * 0.42, PLANET.crustCore)
  batch.brick(islandCX, -7.2, islandCZ, islandW * 0.62, 1.8, islandD * 0.62, PLANET.crustDeep)
  batch.brick(islandCX, -5.1, islandCZ, islandW * 0.78, 1.8, islandD * 0.78, PLANET.crustRock)
  // 侧面露出的发光青蓝/紫星球地核能源晶脉
  batch.brick(islandCX, -5.2, islandCZ + islandD * 0.39 + 0.1, 14, 0.55, 0.4, PLANET.energyCyan, { emissive: 0.95 })
  batch.brick(islandCX - 16, -3.2, islandCZ + islandD * 0.46 + 0.1, 9, 0.55, 0.4, PLANET.coreViolet, { emissive: 0.95 })
  batch.brick(islandCX + 18, -3.2, islandCZ + islandD * 0.46 + 0.1, 10, 0.55, 0.4, PLANET.energyCyan, { emissive: 0.95 })

  batch.brick(islandCX, -3.1, islandCZ, islandW - 5.5, 1.6, islandD - 5.5, PLANET.crustSoil)
  batch.brick(islandCX, -1.45, islandCZ, islandW - 2.0, 1.1, islandD - 2.0, '#2c2426')
  // 全颗粒暗夜乐高星球主底板（恢复真乐高凸点！）
  batch.brick(islandCX, -0.38, islandCZ, islandW, 0.38, islandD, PLANET.surfaceDark, {
    studs: true,
    studStep: 2.0,
    studColor: PLANET.surfaceStud,
  })

  // 2. 十字全颗粒石砖主干道 + 发光导轨
  batch.brick(0, 0.0, -7.2, islandW - 18, 0.16, 4.0, PLANET.roadDark, { studs: true, studStep: 1.6 })
  batch.brick(0, 0.0, districtCenterZ - 1.2, 4.6, 0.16, districtDepth + 12, PLANET.roadDark, {
    studs: true,
    studStep: 1.6,
  })
  batch.brick(0, 0.18, -7.2, islandW - 22, 0.06, 0.32, PLANET.lampWarm, { emissive: 0.65 })
  batch.brick(0, 0.18, districtCenterZ - 1.2, 0.32, 0.06, districtDepth + 6, PLANET.energyCyan, { emissive: 0.55 })

  // 大道巡游乐高月球工程车！
  buildPatrolRover(batch, time)

  // 3. 🏛️ 抬高 +2.8 层的「BIU 中央指挥高台」（全颗粒高台 + 指挥塔 + 发射台火箭 + 工坊 + 孵化舱）
  const plazaX = -10
  const plazaZ = -21.5
  const plazaY = 2.8
  batch.brick(plazaX + 1, 0.0, plazaZ + 1.5, 36, 1.4, 20.5, PLANET.crustRock, { studs: true, studStep: 2.0 })
  batch.brick(plazaX + 1, 1.4, plazaZ + 1.5, 34, 1.4, 19.0, PLANET.plazaSlate, { studs: true, studStep: 1.8 })
  buildLegoStairs(batch, plazaX + 2, -9.2, -12.4, 0, plazaY, 7.6, 6, PLANET.plazaSlate)

  // 高台西翼：BIU 研发火箭发射台！
  buildLegoRocketLaunchpad(batch, plazaX - 12.2, plazaY, plazaZ - 1.2, time)

  // 高台中北：BIU 主控指挥塔
  const barnX = plazaX - 2.2
  const barnZ = plazaZ - 1.6
  const barnId = 'barn'
  buildBiuCommandCitadel(batch, barnX, plazaY, barnZ, time, hoveredId === barnId)
  const barnAnchor: Vec3 = [barnX, plazaY + 8.0, barnZ]
  anchorMap.set(barnId, barnAnchor)
  batch.addHitBox({
    id: barnId,
    kind: 'barn',
    min: [barnX - 4.2, plazaY, barnZ - 3.2],
    max: [barnX + 5.6, plazaY + 8.0, barnZ + 3.2],
    anchor: barnAnchor,
  })
  minimapDots.push({ id: barnId, x: barnX, z: barnZ, color: PLANET.lampWarm, kind: 'landmark' })

  // 高台东侧：农具插件工坊
  const shedX = plazaX + 12.8
  const shedZ = plazaZ - 2.2
  const shedId = 'shed'
  buildLegoToolShed(batch, shedX, plazaY, shedZ, state.config.toolPlugins.length, hoveredId === shedId)
  const shedAnchor: Vec3 = [shedX, plazaY + 3.8, shedZ]
  anchorMap.set(shedId, shedAnchor)
  batch.addHitBox({
    id: shedId,
    kind: 'shed',
    min: [shedX - 2.0, plazaY, shedZ - 1.6],
    max: [shedX + 2.0, plazaY + 3.4, shedZ + 1.6],
    anchor: shedAnchor,
  })
  labels.push({
    id: shedId,
    kind: 'shed',
    anchor: shedAnchor,
    title: '🧰 农具工坊',
    badge: `${state.config.toolPlugins.length}`,
    priority: 'low',
  })
  minimapDots.push({ id: shedId, x: shedX, z: shedZ, color: PLANET.lampWarm, kind: 'landmark' })

  // 高台前东侧：「+ 孵化乐高小人」翡翠管道传送舱
  const spawnX = plazaX + 12.8
  const spawnZ = plazaZ + 5.2
  const spawnId = 'spawn-pad'
  buildSpawnPad(batch, spawnX, plazaY, spawnZ, hoveredId === spawnId, time)
  const spawnAnchor: Vec3 = [spawnX, plazaY + 3.2, spawnZ]
  anchorMap.set(spawnId, spawnAnchor)
  batch.addHitBox({
    id: spawnId,
    kind: 'spawn-pad',
    min: [spawnX - 1.6, plazaY, spawnZ - 1.6],
    max: [spawnX + 1.6, plazaY + 2.8, spawnZ + 1.6],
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

  // 从高台东崖倾泻而下的动态青蓝能源瀑布！
  buildEnergyWaterfallAndCanal(batch, 9.8, -19.5, -13.5, plazaY, time)

  // 4. 🌊 下沉式「星光能源压测港」（发光海湾 + 全颗粒木栈桥 + 港口灯塔 + 泊岸科研船 + 集装箱 + 3D 指标柱水井）
  const wellsStartX = 18.5
  const wellsStartZ = -26.5
  const wellGap = 5.0
  const wellCols = 4
  const wellRows = Math.max(2, Math.ceil((perfItems.length + 1) / wellCols))
  const wellPierW = wellCols * wellGap + 4.4
  const wellPierD = wellRows * wellGap + 4.2
  const wellPierCX = wellsStartX + ((wellCols - 1) * wellGap) * 0.5
  const wellPierCZ = wellsStartZ + ((wellRows - 1) * wellGap) * 0.5

  batch.brick(wellPierCX + 1.5, -0.32, wellPierCZ, wellPierW + 8.5, 0.36, wellPierD + 5.4, PLANET.harborBlue, {
    alpha: 0.88,
    emissive: 0.45,
  })
  batch.brick(wellPierCX, 0.06, wellPierCZ, wellPierW, 0.26, wellPierD, PLANET.woodDeck, {
    studs: true,
    studStep: 1.8,
  })
  // 跨运河石木拱桥
  batch.brick(wellPierCX - 6, 0.08, -10.5, 4.6, 0.3, 7.2, PLANET.woodDeck, { studs: true, studStep: 1.4 })
  batch.light(wellPierCX, 3.8, wellPierCZ, PLANET.energyCyan, 24, 1.35)

  buildHarborLandmarks(
    batch,
    wellPierCX + wellPierW * 0.5,
    wellPierCZ - wellPierD * 0.5,
    wellPierCZ + wellPierD * 0.5,
    time,
  )

  let wellLightsUsed = 0
  perfItems.forEach((well, idx) => {
    const col = idx % wellCols
    const row = Math.floor(idx / wellCols)
    const wx = wellsStartX + col * wellGap
    const wz = wellsStartZ + row * wellGap
    const running = well.busy || busyKey === well.path
    const snap = well.perf
    const alarm = snap?.passed === false
    const wid = `well:${well.path}`
    const castLight = (alarm || running) && wellLightsUsed < 2
    if (castLight) wellLightsUsed++
    buildLegoWell(batch, wx, 0.32, wz, {
      passed: snap?.passed ?? null,
      running,
      hovered: hoveredId === wid,
      selected: selectedPath === well.path,
      latest: snap?.latest ?? null,
      threshold: snap?.threshold ?? null,
      time,
      castLight,
    })
    const wAnchor: Vec3 = [wx, 4.1, wz]
    anchorMap.set(well.path, wAnchor)
    anchorMap.set(wid, wAnchor)
    batch.addHitBox({
      id: wid,
      kind: 'well',
      min: [wx - 1.65, 0, wz - 1.65],
      max: [wx + 1.65, 3.9, wz + 1.65],
      anchor: wAnchor,
      payload: well,
    })
    const metricText = running
      ? '采集中…'
      : snap?.latest != null
        ? `${snap.latest}${snap.threshold ? `/${snap.threshold}` : ''}`
        : '水井'
    labels.push({
      id: wid,
      kind: 'well',
      anchor: wAnchor,
      title: well.title,
      badge: metricText,
      badgeTone: alarm ? 'alarm' : 'verify',
      busy: running,
      priority: alarm || running ? 'high' : 'normal',
    })
    minimapDots.push({
      id: well.path,
      x: wx,
      z: wz,
      color: alarm ? PLANET.alertCrimson : PLANET.energyCyan,
      kind: 'well',
      pulse: alarm || running,
    })
  })

  const addWellIdx = perfItems.length
  const addWx = wellsStartX + (addWellIdx % wellCols) * wellGap
  const addWz = wellsStartZ + Math.floor(addWellIdx / wellCols) * wellGap
  const addWellId = 'empty-well'
  buildEmptyWellPad(batch, addWx, 0.32, addWz, hoveredId === addWellId)
  const addWellAnchor: Vec3 = [addWx, 1.6, addWz]
  anchorMap.set(addWellId, addWellAnchor)
  batch.addHitBox({
    id: addWellId,
    kind: 'empty-well',
    min: [addWx - 1.45, 0, addWz - 1.45],
    max: [addWx + 1.45, 1.2, addWz + 1.45],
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

  // 5. 🌋 西翼：故障隔离熔炉区（全颗粒玄武岩 + 发光熔岩警戒沟 + 工业龙门吊）
  const bugPadW = bugGridW + 4.8
  const bugPadD = bugRows * pitch - plotGap + 4.8
  const bugPadCZ = districtStartZ + (bugRows * pitch - plotGap - plotSize) * 0.5
  batch.brick(bugCenterX, 0.0, bugPadCZ, bugPadW, 0.22, bugPadD, PLANET.basalt, {
    studs: true,
    studStep: 2.0,
  })
  batch.brick(bugCenterX, 0.24, bugPadCZ - bugPadD * 0.5 + 0.35, bugPadW, 0.14, 0.52, PLANET.lavaOrange, { emissive: 1.0 })
  batch.brick(bugCenterX, 0.24, bugPadCZ + bugPadD * 0.5 - 0.35, bugPadW, 0.14, 0.52, PLANET.lavaOrange, { emissive: 0.9 })
  // 入口工业龙门吊拱门
  const gx = bugCenterX + bugPadW * 0.5 - 0.45
  batch.brick(gx, 0.22, districtStartZ + 1.0, 0.72, 4.2, 0.72, PLANET.legoDarkGray, { studs: true, studStep: 0.72 })
  batch.brick(gx, 0.22, districtStartZ + 6.0, 0.72, 4.2, 0.72, PLANET.legoDarkGray, { studs: true, studStep: 0.72 })
  batch.brick(gx, 4.42, districtStartZ + 3.5, 0.95, 0.7, 6.2, PLANET.legoYellow, { studs: true, studStep: 0.95 })
  batch.brick(gx, 4.5, districtStartZ + 3.5, 1.02, 0.3, 2.2, PLANET.legoRed)
  batch.light(bugCenterX, 4.0, bugPadCZ - bugPadD * 0.38, PLANET.lavaOrange, 24, 1.45)

  let bugLightsUsed = 0
  for (let i = 0; i < bugSlots; i++) {
    const col = i % bugCols
    const row = Math.floor(i / bugCols)
    const px = bugStartX + col * pitch
    const pz = districtStartZ + row * pitch
    const item = bugItems[i]

    if (item) {
      const pid = `plot:${item.path}`
      const isSelected = selectedPath === item.path
      const isHovered = hoveredId === pid
      const isBusy = item.busy || busyKey === item.path
      const isRipe = item.stage === 'done'
      const isVerify = item.stage === 'verifying'
      const isP0 = item.severity === 'P0' || item.fused

      if (isSelected || isHovered || item.fused || isBusy) {
        const rimColor = item.fused
          ? PLANET.alertCrimson
          : isSelected
            ? PLANET.emeraldOk
            : isBusy
              ? PLANET.energyCyan
              : PLANET.lampWarm
        batch.brick(px, 0.22, pz, plotSize + 0.4, 0.14, plotSize + 0.4, rimColor, {
          alpha: isSelected || isHovered ? 0.88 : 0.6,
          emissive: 0.92,
        })
      }

      const soilColor = item.fused ? '#541a28' : isVerify ? '#263554' : PLANET.basaltPad
      const liftY = isHovered ? 0.3 : 0
      batch.brick(px, 0.22 + liftY, pz, plotSize, 0.34, plotSize, soilColor, {
        studs: true,
        studStep: 0.9,
      })

      const topY = 0.56 + liftY
      const castLight = isP0 && !isRipe && bugLightsUsed < 3
      if (castLight) bugLightsUsed++
      buildLegoBug(batch, px, topY, pz, {
        severity: item.severity,
        fused: item.fused,
        stage: item.stage,
        retries: item.retries,
        time,
        castLight,
      })

      if (isBusy) {
        buildLegoMinifig(batch, px + 1.25, topY, pz + 0.9, {
          role: isVerify ? 'verifier' : 'fixer',
          bound: true,
          busy: true,
          time: time + i * 0.7,
          scale: 0.75,
          facing: -Math.PI * 0.75,
        })
      }

      const pAnchor: Vec3 = [px, topY + 2.7, pz]
      anchorMap.set(item.path, pAnchor)
      anchorMap.set(pid, pAnchor)
      batch.addHitBox({
        id: pid,
        kind: 'plot',
        min: [px - plotSize * 0.52, 0, pz - plotSize * 0.52],
        max: [px + plotSize * 0.52, 3.0, pz + plotSize * 0.52],
        anchor: pAnchor,
        payload: item,
      })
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
      })
      minimapDots.push({
        id: item.path,
        x: px,
        z: pz,
        color: isRipe ? PLANET.emeraldOk : isP0 ? PLANET.alertCrimson : PLANET.lavaOrange,
        kind: 'bug',
        pulse: item.fused || isBusy || (isP0 && !isRipe),
      })
    } else {
      const eid = `empty-bug:${i}`
      const isHovered = hoveredId === eid
      const liftY = isHovered ? 0.22 : 0
      batch.brick(px, 0.22 + liftY, pz, plotSize - 0.18, 0.22, plotSize - 0.18, '#2b2342', {
        studs: true,
        studStep: 0.88,
      })
      batch.brick(px, 0.46 + liftY, pz, 1.05, 0.14, 0.28, PLANET.lavaOrange, {
        emissive: isHovered ? 1.0 : 0.35,
      })
      batch.brick(px, 0.46 + liftY, pz, 0.28, 0.14, 1.05, PLANET.lavaOrange, {
        emissive: isHovered ? 1.0 : 0.35,
      })
      const eAnchor: Vec3 = [px, 1.2, pz]
      anchorMap.set(eid, eAnchor)
      batch.addHitBox({
        id: eid,
        kind: 'empty-bug',
        min: [px - plotSize * 0.5, 0, pz - plotSize * 0.5],
        max: [px + plotSize * 0.5, 1.0, pz + plotSize * 0.5],
        anchor: eAnchor,
      })
    }
  }

  // 6. 🏗️ 中东翼：BIU 研发城邦（双层全颗粒梯田 + 中央喷泉广场 + 实体彩顶研发舱）
  const terraceSplitRow = 2
  const terraceY = 1.4
  const frontRows = Math.min(terraceSplitRow, issueRows)
  const backRows = Math.max(0, issueRows - terraceSplitRow)
  const frontPadD = frontRows * pitch + 2.0
  const frontPadCZ = districtStartZ + (frontRows * pitch - plotGap - plotSize) * 0.5
  batch.brick(issueCenterX, 0.0, frontPadCZ, issueGridW + 4.4, 0.2, frontPadD, PLANET.surfaceStud, {
    studs: true,
    studStep: 2.0,
  })

  if (backRows > 0) {
    const backStartZ = districtStartZ + terraceSplitRow * pitch
    const backPadD = backRows * pitch + 2.2
    const backPadCZ = backStartZ + (backRows * pitch - plotGap - plotSize) * 0.5
    batch.brick(issueCenterX, 0.0, backPadCZ, issueGridW + 4.8, terraceY, backPadD, PLANET.crustSoil)
    batch.brick(issueCenterX, terraceY, backPadCZ, issueGridW + 4.8, 0.24, backPadD, PLANET.surfaceTerrace, {
      studs: true,
      studStep: 2.0,
      studColor: PLANET.surfaceTerraceStud,
    })
    buildLegoStairs(batch, issueCenterX, backStartZ - 3.0, backStartZ - 1.4, 0.15, terraceY + 0.22, 5.2, 4, PLANET.plazaSlate)
  }

  // 城邦入口左侧小广场：发光乐高数据喷泉！
  buildCentralFountain(batch, issueStartX + issueGridW + 1.8, 0, districtStartZ + 3.0, time)

  let houseLightsUsed = 0
  for (let i = 0; i < issueSlots; i++) {
    const col = i % issueCols
    const row = Math.floor(i / issueCols)
    const px = issueStartX + col * pitch
    const pz = districtStartZ + row * pitch
    const baseY = row >= terraceSplitRow ? terraceY + 0.24 : 0.2
    const item = issueItems[i]

    if (item) {
      const pid = `plot:${item.path}`
      const isSelected = selectedPath === item.path
      const isHovered = hoveredId === pid
      const isBusy = item.busy || busyKey === item.path
      const isRipe = item.stage === 'done'
      const isVerify = item.stage === 'verifying'
      const colorIdx = stableHash(item.recordId || item.path)

      if (isSelected || isHovered || isRipe || isBusy) {
        const rimColor = isSelected
          ? PLANET.emeraldOk
          : isBusy
            ? PLANET.energyCyan
            : isHovered
              ? PLANET.lampWarm
              : PLANET.windowAmber
        batch.brick(px, baseY, pz, plotSize + 0.4, 0.14, plotSize + 0.4, rimColor, {
          alpha: isSelected || isHovered ? 0.88 : 0.52,
          emissive: 0.88,
        })
      }

      const liftY = isHovered ? 0.32 : 0
      const padColor = row >= terraceSplitRow ? '#253847' : '#223342'
      batch.brick(px, baseY + liftY, pz, plotSize, 0.28, plotSize, padColor, {
        studs: true,
        studStep: 0.9,
      })

      const topY = baseY + 0.28 + liftY
      buildBiuModulePod(batch, px, topY, pz, item.stage, item.progress, colorIdx, time)
      if (isRipe && houseLightsUsed < 2) {
        batch.light(px, topY + 2.8, pz, PLANET.windowAmber, 18, 1.5)
        houseLightsUsed++
      }

      if (isBusy) {
        buildLegoMinifig(batch, px + 1.25, topY, pz + 0.9, {
          role: isVerify ? 'verifier' : 'fixer',
          bound: true,
          busy: true,
          time: time + i * 0.7,
          scale: 0.75,
          facing: -Math.PI * 0.75,
        })
      }

      const pAnchor: Vec3 = [px, topY + (isRipe ? 4.5 : 3.0), pz]
      anchorMap.set(item.path, pAnchor)
      anchorMap.set(pid, pAnchor)
      batch.addHitBox({
        id: pid,
        kind: 'plot',
        min: [px - plotSize * 0.52, baseY, pz - plotSize * 0.52],
        max: [px + plotSize * 0.52, topY + (isRipe ? 4.4 : 2.9), pz + plotSize * 0.52],
        anchor: pAnchor,
        payload: item,
      })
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
      })
      minimapDots.push({
        id: item.path,
        x: px,
        z: pz,
        color: isRipe ? PLANET.lampWarm : isVerify ? PLANET.energyCyan : PLANET.emeraldOk,
        kind: 'issue',
        pulse: isBusy,
      })
    } else {
      const eid = `empty-issue:${i}`
      const isHovered = hoveredId === eid
      const liftY = isHovered ? 0.22 : 0
      batch.brick(px, baseY + liftY, pz, plotSize - 0.18, 0.2, plotSize - 0.18, '#20383a', {
        studs: true,
        studStep: 0.88,
      })
      batch.brick(px, baseY + 0.22 + liftY, pz, 1.05, 0.14, 0.28, PLANET.emeraldOk, {
        emissive: isHovered ? 1.0 : 0.35,
      })
      batch.brick(px, baseY + 0.22 + liftY, pz, 0.28, 0.14, 1.05, PLANET.emeraldOk, {
        emissive: isHovered ? 1.0 : 0.35,
      })
      const eAnchor: Vec3 = [px, baseY + 1.2, pz]
      anchorMap.set(eid, eAnchor)
      batch.addHitBox({
        id: eid,
        kind: 'empty-issue',
        min: [px - plotSize * 0.5, baseY, pz - plotSize * 0.5],
        max: [px + plotSize * 0.5, baseY + 1.0, pz + plotSize * 0.5],
        anchor: eAnchor,
      })
    }
  }

  // 7. 乐高小人宇航工程师军团（高台值守 / 忙碌时直奔目标地块并拉起 3D 发光能量连线）
  const activeTasks = state.runtime.activeTasks ?? []
  const farmerBaseXs = [plazaX - 5.2, plazaX - 1.2, plazaX + 2.8, plazaX + 6.8]
  const farmerBaseZ = plazaZ + 5.2
  ROLES.forEach((role, idx) => {
    const binding = state.config.farmers[role]
    const agent: FarmAgentSummary | undefined = state.agents.find((a) => a.id === binding.agentId)
    const activeTask = activeTasks.find((t) => t.role === role || (agent && t.agentId === agent.id))
    let fx = farmerBaseXs[idx]!
    let fy = plazaY
    let fz = farmerBaseZ
    let facing = 0

    if (activeTask && anchorMap.has(activeTask.path)) {
      const targetAnchor = anchorMap.get(activeTask.path)!
      buildEnergyBeam(batch, [barnX + 4.3, plazaY + 7.2, barnZ - 0.7], targetAnchor, PLANET.energyCyan, time)
      fx = targetAnchor[0] - 1.65
      fy = Math.max(0.22, targetAnchor[1] - 2.6)
      fz = targetAnchor[2] + 1.55
      facing = Math.PI * 0.25
    } else if (role === 'scout' && agent?.busy) {
      fx = Math.sin(time * 0.55) * 26
      fy = 0.16
      fz = -7.2
      facing = Math.cos(time * 0.55) > 0 ? Math.PI * 0.5 : -Math.PI * 0.5
    }

    const fid = `farmer:${role}`
    buildLegoMinifig(batch, fx, fy, fz, {
      role,
      bound: Boolean(agent),
      busy: Boolean(agent?.busy || activeTask),
      time,
      facing,
      hovered: hoveredId === fid,
    })
    const fAnchor: Vec3 = [fx, fy + 3.4, fz]
    anchorMap.set(fid, fAnchor)
    batch.addHitBox({
      id: fid,
      kind: 'farmer',
      min: [fx - 1.0, fy, fz - 1.0],
      max: [fx + 1.0, fy + 3.1, fz + 1.0],
      anchor: fAnchor,
      payload: { role, agent },
    })
    labels.push({
      id: fid,
      kind: 'farmer',
      anchor: fAnchor,
      title: agent ? agent.title : `${ROLE_TITLE[role]}·点此孵化`,
      badge: ROLE_TITLE[role],
      badgeTone: agent?.busy || activeTask ? 'verify' : 'normal',
      busy: Boolean(agent?.busy || activeTask),
      muted: !agent,
      priority: agent?.busy || activeTask ? 'high' : 'low',
    })
    minimapDots.push({
      id: fid,
      x: fx,
      z: fz,
      color: agent?.busy || activeTask ? PLANET.energyCyan : PLANET.lampWarm,
      kind: 'farmer',
      pulse: Boolean(agent?.busy || activeTask),
    })
  })

  // 8. 暖金复古路灯光池 + 经典翡翠管道 + 西北岩山雷达 + 西南篝火营地
  const lampSpots: Array<[number, number, number, string, boolean]> = [
    [0, 0.16, -9.8, PLANET.lampWarm, true],
    [-18, 0.16, -9.8, PLANET.lampWarm, true],
    [18, 0.16, -9.8, PLANET.lampWarm, true],
    [0, 0.16, 6.5, PLANET.lampWarm, true],
    [0, 0.16, 18.5, PLANET.lampWarm, true],
    [issueCenterX, terraceY + 0.24, districtStartZ + 1.8 * pitch, PLANET.lampWarm, true],
    [plazaX - 11, plazaY, plazaZ + 7.5, PLANET.lampWarm, false],
    [plazaX + 14, plazaY, plazaZ + 7.5, PLANET.lampWarm, false],
  ]
  for (const [lx, ly, lz, col, cast] of lampSpots) {
    buildLegoStreetLamp(batch, lx, ly, lz, col, cast)
  }
  buildWarpPipe(batch, -4.4, 0, -3.2, 2.2)
  buildWarpPipe(batch, 4.4, 0, -3.2, 2.2)

  // 西北角：乐高岩山 + 发光紫水晶 + 深空雷达塔
  buildCraterMountain(batch, islandMinX + 8.0, islandMinZ + 7.5, time)
  // 西南角：温暖篝火露营地
  buildCampfireSite(batch, islandMinX + 7.5, 0, islandMaxZ - 7.5, time)

  // 9. 外围星际全颗粒森林、荧光蘑菇与漂浮星尘萤火
  const rnd = (i: number, salt: number) => {
    const v = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453
    return v - Math.floor(v)
  }
  for (let i = 0; i < 6; i++) {
    buildPlanetTree(batch, islandMinX + 3.0 + rnd(i, 1) * 4.2, 0, -10 + i * 5.8, i % 2 === 0)
  }
  for (let i = 0; i < 7; i++) {
    buildPlanetTree(batch, islandMaxX - 3.0 - rnd(i, 3) * 4.2, 0, -2 + i * 4.8, i % 2 === 1)
  }
  for (let i = 0; i < 8; i++) {
    const tx = islandMinX + 15 + (i / 7) * (islandW - 22)
    buildPlanetTree(batch, tx, 0, islandMaxZ - 2.8 - rnd(i, 5) * 2.4, i % 3 === 0)
  }
  for (let i = 0; i < 12; i++) {
    const mx = islandMinX + 14 + rnd(i, 7) * (islandW - 24)
    const mz = islandMaxZ - 5.4 + rnd(i, 8) * 2.4
    batch.cylinder(mx, 0, mz, 0.22, 0.44, PLANET.legoWhite)
    batch.brick(mx, 0.44, mz, 0.82, 0.34, 0.82, i % 2 === 0 ? PLANET.energyCyan : PLANET.coreViolet, {
      studs: true,
      studStep: 0.4,
      studColor: PLANET.legoWhite,
      emissive: 0.72,
    })
  }
  // 空中漂浮的微光星尘萤火
  for (let i = 0; i < 10; i++) {
    const fx = islandMinX + 8 + rnd(i, 11) * (islandW - 16) + Math.sin(time * 0.8 + i) * 1.6
    const fz = islandMinZ + 8 + rnd(i, 12) * (islandD - 16) + Math.cos(time * 0.7 + i) * 1.6
    const fy = 4.2 + rnd(i, 13) * 5.5 + Math.sin(time * 2.0 + i * 1.3) * 0.6
    batch.brick(fx, fy, fz, 0.22, 0.22, 0.22, i % 2 === 0 ? PLANET.lampWarm : PLANET.energyCyan, {
      rotY: time * 2 + i,
      emissive: 1.0,
    })
  }

  // 10. 环绕星球的乐高星环陨石带 & 轨道卫星
  buildOrbitalSpaceRing(batch, islandCX, islandCZ, time)

  // 11. 街区宏大标牌（对齐值守小人计数，不再错显 22 个历史会话！）
  const dutyAgents = ROLES.filter((r) => Boolean(state.config.farmers[r]?.agentId)).length
  const districts: SceneDistrict[] = [
    {
      id: 'overview',
      label: '星球全览',
      emoji: '🪐',
      cx: islandCX,
      cz: islandCZ - 2,
      distance: 108,
      color: '#94a3b8',
      count: bugItems.length + issueItems.length + perfItems.length,
    },
    {
      id: 'plaza',
      label: '指挥高台',
      emoji: '🚀',
      cx: plazaX + 1,
      cz: plazaZ + 2,
      distance: 46,
      color: PLANET.lampWarm,
      count: dutyAgents,
    },
    {
      id: 'bugs',
      label: '故障熔炉',
      emoji: '🌋',
      cx: bugCenterX,
      cz: bugPadCZ,
      distance: 46,
      color: PLANET.alertCrimson,
      count: bugItems.filter((b) => b.stage !== 'done').length,
    },
    {
      id: 'issues',
      label: '研发城邦',
      emoji: '🏗️',
      cx: issueCenterX,
      cz: frontPadCZ + 5,
      distance: 52,
      color: PLANET.emeraldOk,
      count: issueItems.length,
    },
    {
      id: 'wells',
      label: '能源压测港',
      emoji: '🌊',
      cx: wellPierCX,
      cz: wellPierCZ,
      distance: 44,
      color: PLANET.energyCyan,
      count: perfItems.length,
    },
  ]

  for (const d of districts) {
    if (d.id === 'overview') continue
    labels.push({
      id: `district:${d.id}`,
      kind: 'district',
      anchor: [d.cx, d.id === 'plaza' ? plazaY + 8.6 : 6.4, d.cz],
      title: `${d.emoji} ${d.label}`,
      badge: `${d.count}`,
      badgeTone: d.id === 'bugs' && d.count > 0 ? 'p0' : d.id === 'wells' ? 'verify' : 'normal',
      priority: 'high',
    })
  }

  return {
    labels,
    anchorMap,
    islandBounds: {
      minX: islandMinX,
      maxX: islandMaxX,
      minZ: islandMinZ,
      maxZ: islandMaxZ,
    },
    districts,
    minimapDots,
  }
}
