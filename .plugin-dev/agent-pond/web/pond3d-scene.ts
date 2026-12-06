/**
 * 灵池垂钓 · 热带珊瑚环礁 3D 大地图场景建模（Nowsome: The Atoll 视觉标杆）
 * - 每口池塘 = 一座阳光暖金沙滩港湾小岛（红瓦白墙渔屋、凉棚花架、随风摇曳椰子树、栈桥码头、水下彩色珊瑚礁与呼吸白浪）
 * - 空海域分布可点击开凿的空白沙滩沙洲（Build Plot），点击即在该坐标建出新 3D 池塘岛
 * - 可 WASD/方向键驾驶（空闲自动巡航）的 3D 机动小渔船 + 船尾动态白色浪花尾迹
 * - 水下透视 3D 游动鱼群、咬钩浮标、深潜气泡与跨岛航道流光浮标
 */
import { RARITY_META, type FishRarity, type FishRecordView, type PondConfig, type PondMapPos, type PondRuntimeStats } from '../shared/types.ts'
import { Pond3DBatch, type HitBox3D, type PointLight3D, type SplashParticle, type Vec3 } from './pond3d-engine.ts'

export const CELL_STEP = 16.5

export type BoatState = {
  x: number
  z: number
  yaw: number
  speed: number
  steerBank: number
  manualUntil: number
}

export type SceneLabel3D = {
  id: string
  kind: 'pond' | 'build-plot' | 'fish'
  worldPos: Vec3
  title: string
  subtitle?: string
  accent?: string
  badge?: string
  isSelected?: boolean
  isFull?: boolean
  needsSetup?: boolean
  payload?: unknown
}

export type Built3DWorld = {
  hitBoxes: HitBox3D[]
  lights: PointLight3D[]
  labels: SceneLabel3D[]
  pondCenters: Map<string, Vec3>
  emptySlots: PondMapPos[]
}

const RARITY_FISH_COLORS: Record<FishRarity, { body: string; fin: string; belly: string }> = {
  common: { body: '#64b5f6', fin: '#29b6f6', belly: '#e1f5fe' },
  rare: { body: '#26c6da', fin: '#00acc1', belly: '#e0f7fa' },
  epic: { body: '#ba68c8', fin: '#ab47bc', belly: '#f3e5f5' },
  legendary: { body: '#ffb300', fin: '#ff8f00', belly: '#fff8e1' },
}

const CORAL_COLORS = ['#f472b6', '#38bdf8', '#fbbf24', '#a78bfa', '#34d399', '#fb7185', '#67e8f9']

function hashUnit(str: string, salt = 0): number {
  let h = 2166136261 ^ salt
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 1000) / 1000
}

export function gridToWorld(pos: PondMapPos): [number, number] {
  // 轻微有机错位，让群岛像真实自然环礁而非僵硬棋盘
  const jx = (hashUnit(`gx:${pos.gx}:${pos.gz}`, 1) - 0.5) * 1.4
  const jz = (hashUnit(`gz:${pos.gx}:${pos.gz}`, 2) - 0.5) * 1.4
  return [pos.gx * CELL_STEP + jx, pos.gz * CELL_STEP + jz]
}

/** 为尚未写明 mapPos 的池塘自动分配不冲突的群岛坐标。 */
export function resolvePondPositions(ponds: readonly PondConfig[]): Map<string, PondMapPos> {
  const occupied = new Set<string>()
  const result = new Map<string, PondMapPos>()

  for (const p of ponds) {
    if (p.mapPos) {
      const k = `${p.mapPos.gx},${p.mapPos.gz}`
      occupied.add(k)
      result.set(p.id, p.mapPos)
    }
  }

  const candidateOrder: PondMapPos[] = [
    { gx: -1, gz: 0 },
    { gx: 0, gz: 0 },
    { gx: 1, gz: 0 },
    { gx: 0, gz: -1 },
    { gx: -1, gz: -1 },
    { gx: 1, gz: -1 },
    { gx: 0, gz: 1 },
    { gx: -1, gz: 1 },
    { gx: 1, gz: 1 },
    { gx: -2, gz: 0 },
    { gx: 2, gz: 0 },
    { gx: -2, gz: -1 },
    { gx: 2, gz: -1 },
  ]

  for (const p of ponds) {
    if (result.has(p.id)) continue
    const free = candidateOrder.find((c) => !occupied.has(`${c.gx},${c.gz}`)) ?? { gx: result.size, gz: 0 }
    occupied.add(`${free.gx},${free.gz}`)
    result.set(p.id, free)
  }
  return result
}

/** 计算大地图上可供玩家点击开凿新池塘的空白沙滩沙洲坐标。 */
export function computeEmptyBuildSlots(pondPositions: Map<string, PondMapPos>): PondMapPos[] {
  const occupied = new Set<string>()
  for (const pos of pondPositions.values()) occupied.add(`${pos.gx},${pos.gz}`)

  const candidates = new Map<string, PondMapPos>()
  // 在现有岛屿周围 1 格范围内自动生长出可开凿沙洲，保证始终有 4~6 块美丽空岛可选
  const offsets: Array<[number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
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
      if (!occupied.has(k) && !candidates.has(k)) {
        candidates.set(k, { gx, gz })
      }
    }
  }
  return [...candidates.values()].slice(0, 6)
}

/* ==================== 精细 3D 热带景物建模子程序 ==================== */

/** 3D 弯曲椰子树（树冠叶片随海风实时摇曳，并在沙滩上投出动态阴影！）。 */
function buildPalmTree(batch: Pond3DBatch, x: number, y: number, z: number, scale: number, seed: number, t: number) {
  const leanAngle = seed * Math.PI * 2
  const lx = Math.cos(leanAngle)
  const lz = Math.sin(leanAngle)
  const segs = 5
  let cx = x
  let cy = y
  let cz = z
  const sway = Math.sin(t * 1.7 + seed * 8) * 0.08

  for (let i = 0; i < segs; i += 1) {
    const frac = i / segs
    const segH = 0.56 * scale
    const r = (0.34 - frac * 0.12) * scale
    const tilt = (0.14 + frac * 0.18 + sway * frac) * scale
    cx += lx * tilt * 0.55
    cz += lz * tilt * 0.55
    batch.add('cyl', cx, cy + segH * 0.5, cz, r, segH * 1.06, r, i % 2 === 0 ? '#9c714d' : '#855c3c', {
      rx: lz * (0.16 + frac * 0.14),
      rz: -lx * (0.16 + frac * 0.14),
    })
    cy += segH * 0.92
  }

  // 树冠下方小椰子
  for (let c = 0; c < 3; c += 1) {
    const a = (c / 3) * Math.PI * 2 + seed
    batch.add('sphere', cx + Math.cos(a) * 0.22 * scale, cy - 0.1 * scale, cz + Math.sin(a) * 0.22 * scale, 0.24 * scale, 0.26 * scale, 0.24 * scale, '#6b4423')
  }

  // 7 片修长下垂椰叶（随海风轻轻摆动）
  const fronds = 7
  for (let f = 0; f < fronds; f += 1) {
    const a = (f / fronds) * Math.PI * 2 + seed * 3
    const leafSway = Math.sin(t * 2.1 + f * 0.9 + seed * 5) * 0.09
    const dx = Math.cos(a)
    const dz = Math.sin(a)
    const col1 = f % 2 === 0 ? '#69c248' : '#53ae3a'
    const col2 = f % 2 === 0 ? '#84d85b' : '#6cc64c'
    // 叶基段（微向上拱）
    batch.add('box', cx + dx * 0.72 * scale, cy + 0.22 * scale, cz + dz * 0.72 * scale, 1.35 * scale, 0.08 * scale, 0.42 * scale, col1, {
      ry: -a,
      rz: 0.24 + leafSway,
    })
    // 叶尖段（优雅下垂）
    batch.add('box', cx + dx * 1.65 * scale, cy - 0.05 * scale, cz + dz * 1.65 * scale, 1.15 * scale, 0.07 * scale, 0.32 * scale, col2, {
      ry: -a,
      rz: -0.42 + leafSway * 1.4,
    })
  }
}

/** 3D 热带花丛（翠绿灌木 + 粉红/暖黄热带芙蓉花）。 */
function buildTropicalBush(batch: Pond3DBatch, x: number, y: number, z: number, scale: number, seed: number) {
  batch.add('sphere', x, y + 0.28 * scale, z, 0.9 * scale, 0.62 * scale, 0.88 * scale, '#44a84e')
  batch.add('sphere', x + 0.34 * scale, y + 0.22 * scale, z + 0.2 * scale, 0.68 * scale, 0.5 * scale, 0.68 * scale, '#5ac258')
  batch.add('sphere', x - 0.3 * scale, y + 0.2 * scale, z - 0.16 * scale, 0.62 * scale, 0.48 * scale, 0.62 * scale, '#368c42')
  // 盛开热带小花
  const flowerCol = seed > 0.5 ? '#f46d7a' : '#ffd166'
  batch.add('sphere', x + 0.22 * scale, y + 0.5 * scale, z + 0.14 * scale, 0.22 * scale, 0.16 * scale, 0.22 * scale, flowerCol, { emissive: 0.12 })
  batch.add('sphere', x - 0.2 * scale, y + 0.42 * scale, z + 0.26 * scale, 0.18 * scale, 0.14 * scale, 0.18 * scale, '#fff3d6', { emissive: 0.08 })
}

/** 3D 港湾红瓦白墙渔屋 + 木质凉棚花架 + 招牌（还原参考图 Home Harbour 精致质感）。 */
function buildHarbourCottage(
  batch: Pond3DBatch,
  x: number,
  y: number,
  z: number,
  accentColor: string,
  t: number,
) {
  // 抬高木甲板基座
  batch.add('box', x, y + 0.18, z + 0.4, 3.6, 0.36, 3.4, '#c89258')
  batch.add('box', x, y + 0.37, z + 1.45, 3.2, 0.06, 1.3, '#dca56a')

  // 白墙小屋主体
  batch.add('box', x, y + 1.15, z - 0.35, 2.75, 1.58, 2.05, '#f4efe3')
  // 湖青色木窗框与暖光玻璃
  batch.add('box', x + 0.72, y + 1.24, z + 0.7, 0.56, 0.56, 0.08, '#288f8d')
  batch.add('box', x + 0.72, y + 1.24, z + 0.73, 0.4, 0.4, 0.05, '#ffe7a0', { emissive: 0.38 })
  // 暖木门
  batch.add('box', x - 0.55, y + 1.0, z + 0.69, 0.62, 1.16, 0.08, '#9e6338')

  // 温暖陶土红瓦双坡屋顶
  batch.add('prism', x, y + 2.38, z - 0.35, 3.22, 0.96, 2.48, '#d97848')
  batch.add('box', x, y + 2.86, z - 0.35, 0.18, 0.14, 2.52, '#b65b33')
  // 池塘主色屋檐饰带
  batch.add('box', x, y + 1.92, z + 0.78, 3.05, 0.12, 0.14, accentColor)

  // 前廊木凉棚立柱 + 横木格栅（Pergola）
  batch.add('cyl', x - 1.42, y + 1.1, z + 1.85, 0.12, 1.65, 0.12, '#8d5b34')
  batch.add('cyl', x + 1.42, y + 1.1, z + 1.85, 0.12, 1.65, 0.12, '#8d5b34')
  batch.add('box', x, y + 1.92, z + 1.85, 3.1, 0.12, 0.14, '#a87042')
  for (let i = -3; i <= 3; i += 1) {
    batch.add('box', x + i * 0.44, y + 1.98, z + 1.32, 0.1, 0.08, 1.38, '#b97e4d')
  }
  // 攀缘花藤
  batch.add('sphere', x - 1.35, y + 1.85, z + 1.8, 0.42, 0.34, 0.42, '#4eb652')
  batch.add('sphere', x - 1.25, y + 1.95, z + 1.95, 0.18, 0.16, 0.18, '#f472b6', { emissive: 0.1 })
  batch.add('sphere', x + 1.3, y + 1.92, z + 1.75, 0.36, 0.3, 0.36, '#58c456')

  // 港湾木牌（类似 Home Harbour 招牌）
  batch.add('cyl', x - 1.75, y + 0.45, z + 2.35, 0.08, 0.9, 0.08, '#7a4d2c')
  batch.add('cyl', x - 0.55, y + 0.45, z + 2.35, 0.08, 0.9, 0.08, '#7a4d2c')
  batch.add('box', x - 1.15, y + 0.72, z + 2.35, 1.55, 0.38, 0.1, '#a96c3d')

  // 摇摆小风向标/屋顶海鸥点缀
  const wing = Math.sin(t * 4.5 + x) * 0.06
  batch.add('box', x + 0.9, y + 2.95 + wing, z + 0.2, 0.28, 0.12, 0.16, '#ffffff')
}

/** 3D 水下彩色珊瑚礁群（清晰透过浅碧蓝海水可见，还原参考图高饱和度珊瑚美学）。 */
function buildCoralReefCluster(batch: Pond3DBatch, cx: number, cz: number, radius: number, seed: number, t: number) {
  const clusters = 7
  for (let i = 0; i < clusters; i += 1) {
    const a = (i / clusters) * Math.PI * 2 + seed * 3.1
    const dist = radius + 0.7 + hashUnit(`cr-d-${i}`, Math.round(seed * 100)) * 2.1
    const rx = cx + Math.cos(a) * dist
    const rz = cz + Math.sin(a) * dist
    const rockScale = 0.65 + hashUnit(`cr-s-${i}`, Math.round(seed * 70)) * 0.85

    // 水下圆润礁石底座
    batch.add('sphere', rx, -0.52, rz, rockScale * 1.4, rockScale * 0.55, rockScale * 1.25, '#256c78', { ry: a })

    // 多彩 3D 珊瑚/海葵/鹿角珊瑚（微微随水流晃动）
    const sway = Math.sin(t * 1.8 + i * 1.3 + seed * 7) * 0.08
    const c1 = CORAL_COLORS[(i + Math.floor(seed * 7)) % CORAL_COLORS.length]
    const c2 = CORAL_COLORS[(i + 3 + Math.floor(seed * 7)) % CORAL_COLORS.length]

    batch.add('sphere', rx + 0.22, -0.24, rz + 0.15, 0.44 * rockScale, 0.38 * rockScale, 0.44 * rockScale, c1, { emissive: 0.1 })
    batch.add('cone', rx - 0.25, -0.18, rz - 0.12, 0.32 * rockScale, 0.56 * rockScale, 0.32 * rockScale, c2, {
      rx: sway,
      rz: -sway,
      emissive: 0.12,
    })
    batch.add('cyl', rx + 0.04, -0.2, rz - 0.28, 0.14 * rockScale, 0.48 * rockScale, 0.14 * rockScale, c1, {
      rx: 0.2 + sway,
      emissive: 0.08,
    })
  }
}

/** 3D 雕塑感游鱼（流线八面体鱼身 + 实时摆动棱柱尾鳍 + 背鳍）。 */
function build3DFish(
  batch: Pond3DBatch,
  x: number,
  y: number,
  z: number,
  yaw: number,
  scale: number,
  rarity: FishRarity,
  t: number,
  phase: number,
) {
  const pal = RARITY_FISH_COLORS[rarity]
  const wag = Math.sin(t * 7.2 + phase) * 0.32
  const emissive = rarity === 'legendary' ? 0.52 : rarity === 'epic' ? 0.24 : rarity === 'rare' ? 0.14 : 0.06
  const dx = Math.sin(yaw)
  const dz = Math.cos(yaw)

  // 鱼身
  batch.add('octa', x, y, z, 0.38 * scale, 0.42 * scale, 0.96 * scale, pal.body, {
    ry: yaw,
    emissive,
    material: 2,
  })
  // 鱼腹高光
  batch.add('octa', x, y - 0.08 * scale, z, 0.3 * scale, 0.24 * scale, 0.72 * scale, pal.belly, {
    ry: yaw,
    emissive: emissive * 0.6,
  })
  // 背鳍
  batch.add('prism', x, y + 0.24 * scale, z, 0.1 * scale, 0.24 * scale, 0.38 * scale, pal.fin, {
    ry: yaw,
    emissive,
  })
  // 动态摆动尾鳍
  batch.add('prism', x - dx * 0.58 * scale, y, z - dz * 0.58 * scale, 0.12 * scale, 0.44 * scale, 0.42 * scale, pal.fin, {
    ry: yaw + wag,
    emissive,
  })
}

/** 3D 机动小渔船（参考图中心白绿小船 + 船尾马达 + 飘动小红旗 + 实时乘浪摇摆）。 */
function buildPlayerMotorboat(batch: Pond3DBatch, boat: BoatState, t: number) {
  const bobY = -0.02 + Math.sin(t * 2.8) * 0.045
  const pitch = Math.sin(t * 2.3) * 0.04 - Math.min(0.12, boat.speed * 0.025)
  const roll = boat.steerBank + Math.cos(t * 2.1) * 0.03
  const sinY = Math.sin(boat.yaw)
  const cosY = Math.cos(boat.yaw)

  // 将局部坐标 (lx, ly, lz) 旋转平移到世界坐标
  const toWorld = (lx: number, ly: number, lz: number): Vec3 => [
    boat.x + lx * cosY + lz * sinY,
    bobY + ly,
    boat.z - lx * sinY + lz * cosY,
  ]

  // 洁白船体主壳 + 船首尖锥
  const hullPos = toWorld(0, 0.16, 0)
  batch.add('box', hullPos[0], hullPos[1], hullPos[2], 1.15, 0.42, 2.05, '#f6f5ef', {
    ry: boat.yaw,
    rx: pitch,
    rz: roll,
    material: 2,
  })
  const bowPos = toWorld(0, 0.2, 1.32)
  batch.add('prism', bowPos[0], bowPos[1], bowPos[2], 1.12, 0.44, 0.72, '#f6f5ef', {
    ry: boat.yaw,
    rx: pitch + Math.PI * 0.5,
    rz: roll,
    material: 2,
  })
  // 湖绿船舷饰线 + 薄荷绿双排木椅
  const rimPos = toWorld(0, 0.38, -0.02)
  batch.add('box', rimPos[0], rimPos[1], rimPos[2], 1.22, 0.08, 2.12, '#8ed6c1', { ry: boat.yaw, rx: pitch, rz: roll })
  const seat1 = toWorld(0, 0.34, 0.35)
  batch.add('box', seat1[0], seat1[1], seat1[2], 0.96, 0.08, 0.32, '#5fbba6', { ry: boat.yaw, rx: pitch, rz: roll })
  const seat2 = toWorld(0, 0.34, -0.35)
  batch.add('box', seat2[0], seat2[1], seat2[2], 0.96, 0.08, 0.32, '#5fbba6', { ry: boat.yaw, rx: pitch, rz: roll })

  // 船尾翠绿舷外机马达
  const motorPos = toWorld(0, 0.42, -1.16)
  batch.add('box', motorPos[0], motorPos[1], motorPos[2], 0.36, 0.48, 0.34, '#0f766e', { ry: boat.yaw, rx: pitch, rz: roll })

  // 船头随风飘动的小红旗
  const polePos = toWorld(0, 0.65, 1.2)
  batch.add('cyl', polePos[0], polePos[1], polePos[2], 0.04, 0.6, 0.04, '#8d5b34', { ry: boat.yaw })
  const flagWave = Math.sin(t * 7) * 0.22
  const flagPos = toWorld(0, 0.86, 1.02)
  batch.add('box', flagPos[0], flagPos[1], flagPos[2], 0.05, 0.22, 0.36, '#ef5350', { ry: boat.yaw + flagWave })

  // 船身四周动态白色碎浪泡沫环
  const foamPulse = 1 + Math.sin(t * 4) * 0.06
  batch.add('cyl', boat.x, -0.04, boat.z, 1.65 * foamPulse, 0.03, 2.85 * foamPulse, '#ffffff', {
    ry: boat.yaw,
    alpha: 0.34,
    emissive: 0.2,
  })
}

/* ==================== 构建整片 3D 环礁大地图主入口 ==================== */

export function buildAtoll3DWorld(
  batch: Pond3DBatch,
  params: {
    ponds: PondConfig[]
    fish: FishRecordView[]
    pondStats: Record<string, PondRuntimeStats>
    activePondId: string
    selectedFishPath: string | null
    hoveredId: string | null
    boat: BoatState
    particles: SplashParticle[]
    t: number
  },
): Built3DWorld {
  batch.clear()
  const hitBoxes: HitBox3D[] = []
  const lights: PointLight3D[] = []
  const labels: SceneLabel3D[] = []
  const pondCenters = new Map<string, Vec3>()

  const pondPositions = resolvePondPositions(params.ponds)
  const emptySlots = computeEmptyBuildSlots(pondPositions)

  // 1. 辽阔深蓝海底基底 + 广阔半透明碧蓝环礁海面（带 GLSL 实时波浪与焦散！）
  batch.add('box', 0, -1.65, 0, 170, 0.4, 170, '#073c61')
  batch.add('box', 0, -0.06, 0, 170, 0.14, 170, '#1687a7', { alpha: 0.56, material: 1 })

  // 远海点缀几座柔和低模远山礁石，增强 3D 空间纵深感
  const farRocks: Array<[number, number, number, number]> = [
    [-42, -32, 6.5, 4.2],
    [44, -28, 7.2, 4.8],
    [-38, 30, 5.5, 3.4],
    [40, 32, 6.0, 3.8],
    [0, -38, 8.0, 5.0],
  ]
  for (const [rx, rz, rw, rh] of farRocks) {
    batch.add('cyl', rx, -0.45, rz, rw * 1.65, 0.65, rw * 1.45, '#3cc6ba', { alpha: 0.45 })
    batch.add('cone', rx, rh * 0.4 - 0.5, rz, rw, rh, rw * 0.9, '#3a6f78', { ry: rx * 0.2 })
    batch.add('cone', rx + rw * 0.35, rh * 0.26 - 0.5, rz + 1.2, rw * 0.65, rh * 0.65, rw * 0.65, '#4b8a78')
  }

  // 2. 为每一口池塘雕塑一座完整的 3D 热带港湾小岛！
  for (let idx = 0; idx < params.ponds.length; idx += 1) {
    const pond = params.ponds[idx]
    const pos = pondPositions.get(pond.id) ?? { gx: idx - 1, gz: 0 }
    const [cx, cz] = gridToWorld(pos)
    pondCenters.set(pond.id, [cx, 0, cz])

    const stats = params.pondStats[pond.id]
    const isActive = pond.id === params.activePondId
    const isHovered = params.hoveredId === `pond:${pond.id}`
    const seed = hashUnit(pond.id, 17)

    // --- 2a. 浅海渐变光环（水底浅滩从外向内：海蓝 -> 碧绿浅水 -> 浅金水下沙滩） ---
    batch.add('cyl', cx, -1.25, cz, 15.2, 0.35, 14.6, '#148da6')
    batch.add('cyl', cx, -0.92, cz, 12.6, 0.32, 12.2, '#34c6ba')
    batch.add('cyl', cx, -0.58, cz, 10.4, 0.3, 10.0, '#8fe6cf')

    // 呼吸感白色海岸浪花环（动态膨胀淡入淡出！）
    const foam1 = 1.0 + Math.sin(params.t * 2.1 + seed * 6) * 0.032
    const foam2 = 1.0 + Math.sin(params.t * 2.1 + seed * 6 + 2.2) * 0.04
    batch.add('cyl', cx + 0.5, -0.02, cz - 0.3, 8.9 * foam1, 0.03, 8.5 * foam1, '#ffffff', { alpha: 0.42, emissive: 0.16 })
    batch.add('cyl', cx + 0.5, -0.015, cz - 0.3, 9.45 * foam2, 0.025, 9.0 * foam2, '#e6fffa', { alpha: 0.24, emissive: 0.12 })

    // --- 2b. 暖金沙滩岛体（偏东北半圆是岛屿沙滩与渔屋，西南半圆是清澈垂钓浅湾） ---
    const landX = cx + 1.45
    const landZ = cz - 1.35
    batch.add('cyl', landX, -0.08, landZ, 7.6, 0.52, 7.2, '#ecd29d')
    batch.add('cyl', landX + 0.2, 0.16, landZ - 0.15, 6.4, 0.38, 6.0, '#f5dfa9')
    // 顶部翠绿草坪台地
    batch.add('cyl', landX + 0.35, 0.34, landZ - 0.35, 4.9, 0.2, 4.5, '#68be56')

    // 选中 / 悬停时在沙滩外圈亮起柔和暖金呼吸光环
    if (isActive || isHovered) {
      batch.add('cyl', cx, 0.03, cz, 11.4, 0.04, 11.0, isActive ? '#fde047' : '#ffffff', {
        alpha: isActive ? 0.32 : 0.2,
        emissive: 0.55,
      })
    }

    // --- 2c. 岛上精致建筑与热带植被 ---
    buildHarbourCottage(batch, landX + 0.35, 0.42, landZ - 0.45, pond.accentColor, params.t)
    buildPalmTree(batch, landX - 2.25, 0.22, landZ - 1.1, 1.15, seed, params.t)
    buildPalmTree(batch, landX + 2.5, 0.22, landZ - 1.4, 0.92, seed + 0.42, params.t)
    buildTropicalBush(batch, landX - 1.4, 0.36, landZ + 1.45, 0.9, seed)
    buildTropicalBush(batch, landX + 2.15, 0.36, landZ + 0.95, 0.85, seed + 0.6)
    buildTropicalBush(batch, landX + 1.65, 0.38, landZ - 2.1, 0.8, seed + 0.3)

    // --- 2d. 伸入碧蓝垂钓湾的 3D 木质码头栈桥 + 暖光纸灯笼 ---
    const dockX = cx - 0.85
    const dockZ = cz + 0.85
    for (let p = 0; p < 5; p += 1) {
      batch.add('box', dockX + 1.2 - p * 0.58, 0.22, dockZ - 0.7 + p * 0.52, 1.35, 0.1, 0.42, p % 2 === 0 ? '#c68d53' : '#b47b43', {
        ry: Math.PI * 0.25,
      })
    }
    // 码头木桩与暖灯
    const tipX = dockX - 1.25
    const tipZ = dockZ + 1.42
    batch.add('cyl', tipX - 0.45, 0.28, tipZ - 0.2, 0.14, 1.2, 0.14, '#7a4d2c')
    batch.add('cyl', tipX + 0.35, 0.28, tipZ + 0.45, 0.14, 1.2, 0.14, '#7a4d2c')
    // 码头暖灯杆
    batch.add('cyl', tipX + 0.35, 0.95, tipZ + 0.45, 0.08, 1.3, 0.08, '#6e4527')
    batch.add('sphere', tipX + 0.35, 1.62, tipZ + 0.45, 0.3, 0.34, 0.3, '#ffe28a', { emissive: 0.92 })
    if (lights.length < 7) {
      lights.push({ x: tipX + 0.35, y: 1.7, z: tipZ + 0.45, r: 1.0, g: 0.82, b: 0.46, radius: 9.5, intensity: 0.95 })
    }

    // --- 2e. 码头上的 3D 垂钓者角色 + 鱼竿 + 可点击拾取 ---
    const angX = tipX - 0.12
    const angZ = tipZ + 0.12
    const angBob = Math.sin(params.t * (stats?.anglerBusy ? 5 : 1.8) + idx) * 0.04
    const coatColor = stats?.needsSetup ? '#64748b' : stats?.isFull ? '#f59e0b' : '#26a69a'
    batch.add('cyl', angX, 0.56 + angBob, angZ, 0.44, 0.62, 0.44, coatColor)
    batch.add('sphere', angX, 1.02 + angBob, angZ, 0.42, 0.42, 0.42, '#f5d0a9')
    // 草帽
    batch.add('cyl', angX, 1.18 + angBob, angZ, 0.78, 0.08, 0.78, '#eab308')
    batch.add('cone', angX, 1.32 + angBob, angZ, 0.48, 0.26, 0.48, '#d97706')
    // 3D 钓竿（朝向垂钓湾方向）
    batch.add('cyl', angX - 0.75, 1.35 + angBob, angZ + 0.75, 0.05, 2.15, 0.05, '#e7d5b4', {
      rx: 0.68,
      rz: 0.68,
    })
    hitBoxes.push({
      id: `angler:${pond.id}`,
      kind: 'angler',
      min: [angX - 0.7, 0.1, angZ - 0.7],
      max: [angX + 0.7, 1.8, angZ + 0.7],
      anchor: [angX, 1.8, angZ],
      payload: { pondId: pond.id, agentId: pond.angler.agentId },
    })

    // --- 2f. 水下绚丽珊瑚礁群 ---
    buildCoralReefCluster(batch, cx - 1.2, cz + 1.2, 3.6, seed, params.t)

    // --- 2g. 本池塘的 3D 鱼群（咬钩浮标 / 深潜气泡 / 鱼篓巡游鱼王） ---
    const pondFish = params.fish.filter((f) => f.pondId === pond.id && f.state !== 'released' && f.state !== 'archived')
    const hookedFish = pondFish
      .filter((f) => f.state === 'hooked' || f.state === 'diving')
      .sort((a, b) => RARITY_META[b.rarity].rank - RARITY_META[a.rarity].rank || b.weight - a.weight)
    const keptFish = pondFish.filter((f) => f.state === 'kept')

    // 垂钓湾中心（码头正前方的碧蓝浅海）
    const bayX = cx - 2.35
    const bayZ = cz + 2.25

    // 咬钩 & 深潜 3D 鱼 + 立体红白浮标 + 动态水波涟漪 + 跃水动效
    hookedFish.forEach((f, fIdx) => {
      const a = (fIdx / Math.max(1, hookedFish.length)) * Math.PI * 1.2 + Math.PI * 0.45
      const r = 1.65 + (fIdx % 2) * 0.85
      const fx = bayX + Math.cos(a) * r
      const fz = bayZ + Math.sin(a) * r
      const isDiving = f.state === 'diving'
      const isSel = f.path === params.selectedFishPath
      const scale = Math.min(1.85, 0.85 + Math.sqrt(Math.max(1, f.weight)) * 0.28)
      const bob = Math.sin(params.t * 4.5 + fIdx * 1.4) * 0.08

      // 周期性轻轻跃出水面感
      const leapPhase = (params.t * 0.7 + fIdx * 1.9) % 4.5
      const leapY = !isDiving && leapPhase < 0.65 ? Math.sin((leapPhase / 0.65) * Math.PI) * 0.62 : 0

      // 3D 游鱼本体（清晰可见于透视浅海中）
      build3DFish(batch, fx, (isDiving ? -0.58 : -0.22) + leapY, fz, a + params.t * 0.6, scale, f.rarity, params.t, fIdx * 1.7)

      if (isDiving) {
        // 深潜上升 3D 气泡
        for (let b = 0; b < 3; b += 1) {
          const by = -0.55 + ((params.t * 0.9 + b * 0.35 + fIdx) % 1.0)
          batch.add('sphere', fx + Math.sin(params.t * 3 + b) * 0.14, by, fz + Math.cos(params.t * 3 + b) * 0.14, 0.16, 0.16, 0.16, '#7dd3fc', {
            alpha: 0.75,
            emissive: 0.5,
          })
        }
      } else {
        // 3D 红白浮标 + 扩散涟漪环
        batch.add('sphere', fx, 0.18 + bob, fz, 0.28, 0.28, 0.28, '#ef4444', { emissive: isSel ? 0.5 : 0.12 })
        batch.add('sphere', fx, 0.04 + bob, fz, 0.26, 0.2, 0.26, '#ffffff')
        batch.add('cyl', fx, 0.36 + bob, fz, 0.05, 0.32, 0.05, '#fef08a', { emissive: 0.45 })

        const rip = 0.65 + ((params.t * 1.1 + fIdx * 0.5) % 1.2)
        batch.add('cyl', fx, 0.02, fz, rip, 0.02, rip, isSel ? '#fde047' : '#ffffff', {
          alpha: Math.max(0.05, 0.55 - rip * 0.28),
          emissive: 0.35,
        })
      }

      hitBoxes.push({
        id: `fish:${f.path}`,
        kind: 'fish',
        min: [fx - 0.8, -0.7, fz - 0.8],
        max: [fx + 0.8, 0.9, fz + 0.8],
        anchor: [fx, 0.72, fz],
        payload: { pondId: pond.id, fishPath: f.path },
      })

      if (isActive || isSel) {
        labels.push({
          id: `fish:${f.path}`,
          kind: 'fish',
          worldPos: [fx, 0.85, fz],
          title: f.title.length > 10 ? `${f.title.slice(0, 10)}…` : f.title,
          badge: `#${fIdx + 1}`,
          accent: RARITY_META[f.rarity].color,
          isSelected: isSel,
          payload: { pondId: pond.id, fishPath: f.path },
        })
      }
    })

    // 已入篓 3D 游鱼（在珊瑚礁浅海区欢快环游，鱼王带金色光环！）
    keptFish.slice(0, 8).forEach((f, kIdx) => {
      const orbitR = 2.6 + (kIdx % 3) * 0.95
      const speed = 0.34 + (kIdx % 3) * 0.1
      const theta = params.t * speed + kIdx * 1.45 + seed * 5
      const fx = cx - 0.8 + Math.cos(theta) * orbitR
      const fz = cz + 0.8 + Math.sin(theta) * orbitR
      const yaw = -theta + Math.PI * 0.5
      const scale = Math.min(2.15, 0.9 + Math.sqrt(Math.max(1, f.weight)) * 0.32)
      build3DFish(batch, fx, -0.32, fz, yaw, scale, f.rarity, params.t, kIdx * 2.1)

      if (f.rarity === 'legendary') {
        batch.add('cyl', fx, -0.02, fz, 1.4, 0.03, 1.4, '#fde047', { alpha: 0.36, emissive: 0.7 })
        if (lights.length < 8) {
          lights.push({ x: fx, y: 0.3, z: fz, r: 1.0, g: 0.82, b: 0.25, radius: 5.0, intensity: 0.85 })
        }
      }

      hitBoxes.push({
        id: `fish:${f.path}`,
        kind: 'fish',
        min: [fx - 0.75, -0.7, fz - 0.75],
        max: [fx + 0.75, 0.4, fz + 0.75],
        anchor: [fx, 0.45, fz],
        payload: { pondId: pond.id, fishPath: f.path },
      })
    })

    // 整座池塘岛屿的拾取框与悬浮岛名标签
    hitBoxes.push({
      id: `pond:${pond.id}`,
      kind: 'pond',
      min: [cx - 5.2, -0.5, cz - 5.2],
      max: [cx + 5.2, 3.2, cz + 5.2],
      anchor: [landX + 0.2, 3.4, landZ - 0.2],
      payload: { pondId: pond.id },
    })

    labels.push({
      id: `pond:${pond.id}`,
      kind: 'pond',
      worldPos: [landX + 0.3, 3.55, landZ - 0.3],
      title: pond.name,
      subtitle: pond.subject.projectName || (stats?.needsSetup ? '点击立题' : pond.subject.topic),
      badge: `${stats?.hookedCount ?? 0}/${pond.maxPendingHooks}`,
      accent: pond.accentColor,
      isSelected: isActive,
      isFull: stats?.isFull,
      needsSetup: stats?.needsSetup,
      payload: { pondId: pond.id },
    })
  }

  // 3. 跨池塘流动海道航标（直观呈现 需求池 → 方案池 → 任务池 的上下游关系！）
  for (const pond of params.ponds) {
    if (!pond.downstreamPondId) continue
    const from = pondCenters.get(pond.id)
    const to = pondCenters.get(pond.downstreamPondId)
    if (!from || !to) continue

    const steps = 6
    for (let i = 1; i < steps; i += 1) {
      const baseFrac = i / steps
      const flowFrac = (baseFrac + (params.t * 0.14) % (1 / steps))
      const px = from[0] + (to[0] - from[0]) * flowFrac
      const pz = from[2] + (to[2] - from[2]) * flowFrac
      const bob = Math.sin(params.t * 3 + i) * 0.05
      batch.add('sphere', px, 0.08 + bob, pz, 0.34, 0.22, 0.34, '#fef08a', { alpha: 0.78, emissive: 0.55 })
    }
  }

  // 4. 大地图空白可开凿沙滩沙洲（点哪块就在哪块建出你自己的新 3D 池塘岛！）
  for (const slot of emptySlots) {
    const [sx, sz] = gridToWorld(slot)
    const plotId = `plot:${slot.gx},${slot.gz}`
    const isHov = params.hoveredId === plotId
    const pulse = 1 + Math.sin(params.t * 2.4 + slot.gx + slot.gz) * 0.04

    // 浅水沙洲底座 + 呼吸白沫
    batch.add('cyl', sx, -0.82, sz, 7.6, 0.32, 7.2, '#32bfb5')
    batch.add('cyl', sx, -0.25, sz, 4.8, 0.36, 4.5, '#ecd29d')
    batch.add('cyl', sx, -0.02, sz, 5.5 * pulse, 0.03, 5.2 * pulse, isHov ? '#fde047' : '#ffffff', {
      alpha: isHov ? 0.55 : 0.32,
      emissive: isHov ? 0.55 : 0.15,
    })
    // 沙洲中央测量小木牌 + 小绿芽
    batch.add('cyl', sx, 0.42, sz, 0.08, 0.9, 0.08, '#8d5b34')
    batch.add('box', sx + 0.28, 0.74, sz, 0.54, 0.28, 0.06, isHov ? '#fde047' : '#2dd4bf', {
      ry: Math.sin(params.t * 3 + slot.gx) * 0.15,
      emissive: isHov ? 0.5 : 0.22,
    })
    batch.add('sphere', sx - 0.9, 0.12, sz + 0.6, 0.55, 0.38, 0.55, '#5ac258')

    hitBoxes.push({
      id: plotId,
      kind: 'build-plot',
      min: [sx - 2.9, -0.4, sz - 2.9],
      max: [sx + 2.9, 1.2, sz + 2.9],
      anchor: [sx, 1.35, sz],
      payload: { gx: slot.gx, gz: slot.gz },
    })

    labels.push({
      id: plotId,
      kind: 'build-plot',
      worldPos: [sx, 1.45, sz],
      title: '＋ 开凿新池塘',
      isSelected: isHov,
      payload: { gx: slot.gx, gz: slot.gz },
    })
  }

  // 5. 可驾驶 / 自动巡航的 3D 小渔船！
  buildPlayerMotorboat(batch, params.boat, params.t)

  // 6. 3D 船尾白浪尾迹 & 开凿/收菜水花粒子
  for (const pt of params.particles) {
    const ratio = Math.max(0, pt.life / pt.maxLife)
    batch.add('sphere', pt.x, pt.y, pt.z, pt.size * (0.45 + ratio * 0.75), pt.size * 0.45, pt.size * (0.45 + ratio * 0.75), [pt.r, pt.g, pt.b], {
      alpha: ratio * 0.72,
      emissive: 0.22,
    })
  }

  return { hitBoxes, lights, labels, pondCenters, emptySlots }
}
