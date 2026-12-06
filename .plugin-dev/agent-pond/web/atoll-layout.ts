/**
 * 灵池环礁 3D 大地图共享布局、光影主题配置与地形坐标纯函数（零 DOM 依赖）。
 * 供 3D 地形、海洋着色器、岛屿模型、交互视图与单元测试共同引用。
 */
import type { PondConfig, PondMapPos, PondTemplateKey } from '../shared/types.ts'

export type WorldMood = 'atoll' | 'sunset' | 'night'
export type IslandArchetype = 'harbour' | 'workshop' | 'shipyard'

export interface IslandPlacement {
  id: string
  kind: 'pond' | 'slot'
  archetype: IslandArchetype
  /** 3D 世界坐标 X（单位：米） */
  x: number
  /** 3D 世界坐标 Z（单位：米） */
  z: number
  /** 岛屿陆地海平面以上半径（单位：米） */
  radius: number
  /** 水下浅滩裙边外扩半径（决定绿松石浅海与珊瑚礁范围） */
  shoalRadius: number
  /** 岛屿中心最高陆地海拔（水面为 y = 0） */
  peakHeight: number
  /** 确定性随机种子，用于旋转角度、棕榈树位置、珊瑚分布 */
  seed: number
  gx: number
  gz: number
  /** 岛屿标识色（与池塘主题呼应） */
  accentColor: string
}

export interface WorldMoodSpec {
  id: WorldMood
  label: string
  emoji: string
  /** 天空顶部色 */
  skyZenith: string
  /** 天空地平线色（同时作为 FogExp2 颜色，保证海天无缝衔接） */
  skyHorizon: string
  /** 雾浓度 */
  fogDensity: number
  /** 主太阳/月亮方向光色与强度 */
  sunColor: string
  sunIntensity: number
  sunDir: [number, number, number]
  /** 天空/海洋半球环境补光（保证背光面清透不死黑） */
  hemiSky: string
  hemiGround: string
  hemiIntensity: number
  /** 海洋三段色：浅海薄荷绿、中层蔚蓝、深海蓝宝石 */
  waterShallow: string
  waterMid: string
  waterDeep: string
  foamColor: string
  causticColor: string
  /** 建筑灯笼发光强度（夜晚/落日自动点亮） */
  lanternIntensity: number
  /** 曝光度 */
  exposure: number
}

export const WORLD_MOODS: Record<WorldMood, WorldMoodSpec> = {
  atoll: {
    id: 'atoll',
    label: '阳光环礁',
    emoji: '🏝️',
    skyZenith: '#389dd9',
    skyHorizon: '#b6e8f2',
    fogDensity: 0.0038,
    sunColor: '#fff1cc',
    sunIntensity: 2.55,
    sunDir: [-48, 34, 22],
    hemiSky: '#c4ecff',
    hemiGround: '#1f748c',
    hemiIntensity: 0.62,
    waterShallow: '#5ee2ce',
    waterMid: '#159ab8',
    waterDeep: '#084578',
    foamColor: '#f7ffff',
    causticColor: '#b5fff4',
    lanternIntensity: 0.4,
    exposure: 0.96,
  },
  sunset: {
    id: 'sunset',
    label: '落日余晖',
    emoji: '🌅',
    skyZenith: '#3e538c',
    skyHorizon: '#f8b182',
    fogDensity: 0.0048,
    sunColor: '#ffba74',
    sunIntensity: 2.45,
    sunDir: [-52, 24, -26],
    hemiSky: '#ffd3ae',
    hemiGround: '#3d395c',
    hemiIntensity: 0.96,
    waterShallow: '#71d9c8',
    waterMid: '#247d9c',
    waterDeep: '#173664',
    foamColor: '#fff1dc',
    causticColor: '#ffdcb0',
    lanternIntensity: 2.6,
    exposure: 1.04,
  },
  night: {
    id: 'night',
    label: '荧光夜海',
    emoji: '🌙',
    skyZenith: '#07142b',
    skyHorizon: '#14385c',
    fogDensity: 0.0052,
    sunColor: '#9ed8ff',
    sunIntensity: 1.15,
    sunDir: [28, 44, -36],
    hemiSky: '#2e6a9c',
    hemiGround: '#0a243d',
    hemiIntensity: 0.72,
    waterShallow: '#2de6c9',
    waterMid: '#0f5c82',
    waterDeep: '#051c3b',
    foamColor: '#9afef0',
    causticColor: '#4bfce3',
    lanternIntensity: 4.5,
    exposure: 1.0,
  },
}

/** 保持兼容旧测试与面板引用 */
export const OCEAN_MOODS = WORLD_MOODS

export const WORLD_CELL_X = 24.5
export const WORLD_CELL_Z = 20.5

export function hashUnit(str: string, salt = 0): number {
  let h = 2166136261 ^ salt
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 10000) / 10000
}

/** 网格坐标 -> 3D 世界平面坐标 (x, z)，带有机错位与交错行排列，避免死板棋盘感 */
export function gridToWorld3D(pos: PondMapPos): [number, number] {
  const jx = (hashUnit(`ax:${pos.gx}:${pos.gz}`, 3) - 0.5) * 3.4
  const jz = (hashUnit(`az:${pos.gx}:${pos.gz}`, 7) - 0.5) * 2.8
  const rowStagger = (Math.abs(pos.gz) % 2) * 5.8
  return [pos.gx * WORLD_CELL_X + rowStagger + jx, pos.gz * WORLD_CELL_Z + jz]
}

/** 兼容旧函数名 */
export const gridToWorld2D = gridToWorld3D

export function resolvePondPositions(ponds: readonly PondConfig[]): Map<string, PondMapPos> {
  const occupied = new Set<string>()
  const result = new Map<string, PondMapPos>()

  for (const p of ponds) {
    if (p.mapPos) {
      occupied.add(`${p.mapPos.gx},${p.mapPos.gz}`)
      result.set(p.id, p.mapPos)
    }
  }

  const defaults: PondMapPos[] = [
    { gx: 0, gz: 0 },
    { gx: -1, gz: 0 },
    { gx: 1, gz: 0 },
    { gx: 0, gz: -1 },
    { gx: -1, gz: -1 },
    { gx: 1, gz: -1 },
    { gx: 0, gz: 1 },
    { gx: -1, gz: 1 },
    { gx: 1, gz: 1 },
    { gx: -2, gz: 0 },
    { gx: 2, gz: 0 },
  ]

  for (const p of ponds) {
    if (result.has(p.id)) continue
    const free = defaults.find((d) => !occupied.has(`${d.gx},${d.gz}`)) ?? { gx: result.size, gz: 0 }
    occupied.add(`${free.gx},${free.gz}`)
    result.set(p.id, free)
  }
  return result
}

export function computeEmptyBuildSlots(pondPositions: Map<string, PondMapPos>): PondMapPos[] {
  const occupied = new Set<string>()
  for (const pos of pondPositions.values()) occupied.add(`${pos.gx},${pos.gz}`)

  const slots = new Map<string, PondMapPos>()
  const offsets: Array<[number, number]> = [
    [0, 1],
    [1, 0],
    [-1, 0],
    [0, -1],
    [1, -1],
    [-1, 1],
  ]
  for (const pos of pondPositions.values()) {
    for (const [dx, dz] of offsets) {
      const gx = pos.gx + dx
      const gz = pos.gz + dz
      if (Math.abs(gx) > 3 || Math.abs(gz) > 2) continue
      const k = `${gx},${gz}`
      if (!occupied.has(k) && !slots.has(k)) {
        slots.set(k, { gx, gz })
      }
    }
  }
  return [...slots.values()].slice(0, 5)
}

export function archetypeForPond(templateKey: PondTemplateKey, pondId: string): IslandArchetype {
  if (templateKey === 'requirement') return 'harbour'
  if (templateKey === 'solution') return 'workshop'
  if (templateKey === 'task') return 'shipyard'
  const cycle: IslandArchetype[] = ['harbour', 'workshop', 'shipyard']
  return cycle[Math.floor(hashUnit(pondId, 11) * cycle.length)]
}

/** 兼容旧函数名 */
export const assetKeyForPond = archetypeForPond

/** 从当前池塘配置构建所有 3D 岛屿与可开凿空沙洲的精确空间布局 */
export function buildIslandPlacements(ponds: readonly PondConfig[]): {
  pondPositions: Map<string, PondMapPos>
  emptySlots: PondMapPos[]
  islands: IslandPlacement[]
} {
  const pondPositions = resolvePondPositions(ponds)
  const emptySlots = computeEmptyBuildSlots(pondPositions)
  const islands: IslandPlacement[] = []

  for (const pond of ponds) {
    const pos = pondPositions.get(pond.id) ?? { gx: 0, gz: 0 }
    const [x, z] = gridToWorld3D(pos)
    const seed = hashUnit(pond.id, 31)
    const radius = 5.1 + seed * 0.75
    islands.push({
      id: pond.id,
      kind: 'pond',
      archetype: archetypeForPond(pond.templateKey, pond.id),
      x,
      z,
      radius,
      shoalRadius: radius + 4.4,
      peakHeight: 1.55 + seed * 0.35,
      seed,
      gx: pos.gx,
      gz: pos.gz,
      accentColor: pond.accentColor || '#38bdf8',
    })
  }

  for (const slot of emptySlots) {
    const [x, z] = gridToWorld3D(slot)
    const key = `slot:${slot.gx},${slot.gz}`
    const seed = hashUnit(key, 47)
    const radius = 2.6 + seed * 0.35
    islands.push({
      id: key,
      kind: 'slot',
      archetype: 'harbour',
      x,
      z,
      radius,
      shoalRadius: radius + 2.6,
      peakHeight: 0.68 + seed * 0.16,
      seed,
      gx: slot.gx,
      gz: slot.gz,
      accentColor: '#34d399',
    })
  }

  return { pondPositions, emptySlots, islands }
}
