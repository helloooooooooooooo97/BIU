/**
 * 任天堂 × 乐高 夜间微缩模型 3D 沙盘场景构建器：
 * - 四层真实阶梯地形高差（星光海湾 -1.2 / 主街与前村 0 / 后村梯田 +1.4 / 调度城堡高台 +2.8）
 * - 光面乐高砖（Tile）+ 双色棋盘草皮，告别密密麻麻反白洞洞板；凸点仅用于精致收边与建筑屋脊
 * - 饱满任天堂经典玩具色（马力欧红/问号砖金/水管翡翠绿/奇诺比奥奶白/库巴岩紫）配深蓝天鹅绒夜色
 * - 强可观测性 3D 语言：压测水井 3D 水位指标柱、Bug 严重度体型分级、施工能量光束连线、悬停弹跳反馈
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

/** 任天堂 × 乐高 经典高纯度玩具色卡（在深紫靛夜色下呈现出鲜活陶瓷/ABS 塑料质感） */
const NINTENDO = {
  // 地形崖壁与基础地貌
  cliffNight: '#181c36',
  cliffSlate: '#252b4f',
  earthWarm: '#5c3b28',
  earthRich: '#754b32',
  grassA: '#1d7a47',
  grassB: '#259155',
  grassTerraceA: '#289e5c',
  grassTerraceB: '#32b36b',
  sandstone: '#d8c5a3',
  sandstoneTrim: '#b89f78',
  roadCream: '#cbb999',
  roadBorder: '#8d7a62',
  woodDeck: '#8c552b',
  woodDark: '#5e3618',

  // 库巴火山故障区
  bowserStone: '#2c2545',
  bowserTrim: '#3e3561',
  lavaOrange: '#ff5e1a',
  lavaGlow: '#ff9500',

  // 经典任天堂标志玩具色
  marioRed: '#e52521',
  marioDarkRed: '#a81815',
  coinGold: '#fbd000',
  amberWarm: '#ffae19',
  pipeGreen: '#26b84b',
  pipeRim: '#38d45f',
  toadCream: '#f4efe6',
  royalBlue: '#2563eb',
  skyCyan: '#2ce8f5',
  harborWater: '#135c9c',
  harborShallow: '#1b7cc4',
  crimsonAlert: '#ff2a55',
  emeraldOk: '#2ee58a',
} as const

/** 建设街区每栋乐高小屋的屋顶主色池（按 recordId 稳定哈希，避免千篇一律） */
const HOUSE_ROOF_PALETTE = [
  { main: '#e52521', dark: '#a81815' }, // 马力欧红
  { main: '#2575e8', dark: '#1a4fa3' }, // 奇诺比奥蓝
  { main: '#f5b800', dark: '#bf8c00' }, // 问号砖金
  { main: '#24b362', dark: '#188246' }, // 耀西翠绿
  { main: '#ec4899', dark: '#b52870' }, // 碧琪粉红
  { main: '#8b5cf6', dark: '#6338c4' }, // 路易吉星紫
] as const

const ROLE_SHIRT: Record<FarmerRole, string> = {
  scout: '#2575e8',
  fixer: '#e52521',
  verifier: '#16b3a6',
  harvester: '#26b84b',
}

const ROLE_HAT: Record<FarmerRole, string> = {
  scout: '#fbd000',
  fixer: '#e52521',
  verifier: '#2ce8f5',
  harvester: '#26b84b',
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

/** 搭建 1 根经典任天堂翡翠乐高管道（Warp Pipe） */
function buildWarpPipe(batch: LegoBatch, x: number, y: number, z: number, h = 2.0, color: string = NINTENDO.pipeGreen, rim: string = NINTENDO.pipeRim) {
  batch.cylinder(x, y, z, 0.82, h, color)
  batch.cylinder(x, y + h, z, 1.04, 0.56, rim)
  batch.cylinder(x, y + h + 0.54, z, 0.72, 0.08, '#0b1021')
}

/** 搭建 1 盏任天堂复古乐高暖金路灯 */
function buildLegoStreetLamp(
  batch: LegoBatch,
  x: number,
  y: number,
  z: number,
  color: string = NINTENDO.amberWarm,
  castLight = false,
) {
  batch.brick(x, y, z, 0.72, 0.28, 0.72, '#3a4263')
  batch.cylinder(x, y + 0.28, z, 0.14, 2.55, '#2b3252')
  batch.brick(x, y + 2.83, z, 0.58, 0.14, 0.58, '#3a4263')
  batch.cylinder(x, y + 2.97, z, 0.28, 0.48, color, { emissive: 1.0 })
  batch.brick(x, y + 3.45, z, 0.68, 0.18, 0.68, NINTENDO.marioDarkRed, { studs: true, studStep: 0.68 })
  if (castLight) {
    batch.light(x, y + 3.4, z, color, 20, 1.55)
  }
}

/** 搭建一段连接不同海拔的乐高石阶梯 */
function buildLegoStairs(
  batch: LegoBatch,
  cx: number,
  zStart: number,
  zEnd: number,
  yStart: number,
  yEnd: number,
  width: number,
  steps = 5,
  color: string = NINTENDO.sandstone,
) {
  const dz = (zEnd - zStart) / steps
  for (let i = 0; i < steps; i++) {
    const t = (i + 1) / steps
    const h = Math.max(0.25, yStart + (yEnd - yStart) * t)
    const sz = zStart + (i + 0.5) * dz
    batch.brick(cx, 0, sz, width, h, Math.abs(dz) + 0.12, i % 2 === 0 ? color : NINTENDO.sandstoneTrim)
  }
}

/** 搭建 1 个高纯度任天堂风乐高小人 */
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
  const hop = opts.busy ? Math.abs(Math.sin(opts.time * 8.0)) * 0.34 * s : Math.sin(opts.time * 2.2 + x) * 0.03 * s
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
  const pants = opts.bound ? '#1d4ed8' : '#475569'
  const head = opts.bound ? '#fbd000' : '#cbd5e1'
  const hat = opts.bound ? ROLE_HAT[opts.role] : '#64748b'
  const glow = opts.hovered ? 0.26 : 0

  if (opts.busy || opts.hovered) {
    batch.brick(x, y + 0.02, z, 1.65 * s, 0.1 * s, 1.65 * s, opts.busy ? NINTENDO.skyCyan : NINTENDO.coinGold, {
      alpha: 0.78,
      emissive: 0.85,
    })
  }

  const stepL = opts.busy ? Math.sin(opts.time * 11) * 0.15 : 0
  put(-0.22, 0.0, stepL, 0.34, 0.65, 0.42, pants, { emissive: glow })
  put(0.22, 0.0, -stepL, 0.34, 0.65, 0.42, pants, { emissive: glow })
  put(0, 0.62, 0, 0.84, 0.16, 0.46, '#1e3a8a', { emissive: glow })
  put(0, 0.78, 0, 0.86, 0.72, 0.48, shirt, { emissive: glow })
  // 马力欧工装金扣背带
  put(-0.2, 0.84, 0.25, 0.14, 0.5, 0.06, pants)
  put(0.2, 0.84, 0.25, 0.14, 0.5, 0.06, pants)
  put(-0.2, 0.96, 0.29, 0.1, 0.1, 0.04, NINTENDO.coinGold, { emissive: 0.3 })
  put(0.2, 0.96, 0.29, 0.1, 0.1, 0.04, NINTENDO.coinGold, { emissive: 0.3 })

  put(-0.56, 0.84 + armSwing, 0.06, 0.24, 0.56, 0.26, shirt, { emissive: glow })
  put(-0.56, 0.68 + armSwing, 0.1, 0.22, 0.2, 0.22, NINTENDO.toadCream)
  put(0.56, 0.84 - armSwing, 0.06, 0.24, 0.56, 0.26, shirt, { emissive: glow })
  put(0.56, 0.68 - armSwing, 0.1, 0.22, 0.2, 0.22, NINTENDO.toadCream)

  if (opts.bound) {
    const toolColor =
      opts.role === 'fixer'
        ? NINTENDO.lavaOrange
        : opts.role === 'verifier'
          ? NINTENDO.skyCyan
          : opts.role === 'scout'
            ? NINTENDO.coinGold
            : NINTENDO.emeraldOk
    put(0.62, 0.72 - armSwing, 0.36, 0.16, 0.16, 0.55, NINTENDO.woodDeck)
    put(0.62, 0.76 - armSwing, 0.62, 0.34, 0.34, 0.3, toolColor, { emissive: opts.busy ? 1.0 : 0.45 })
  }

  batch.cylinder(x, by + 1.52 * s, z, 0.36 * s, 0.56 * s, head, { emissive: glow })
  put(-0.14, 1.76, 0.35, 0.09, 0.12, 0.06, '#0f172a')
  put(0.14, 1.76, 0.35, 0.09, 0.12, 0.06, '#0f172a')
  // 鸭舌帽/农夫帽
  put(0, 2.04, 0.08, 1.16, 0.14, 1.28, hat, { emissive: glow })
  put(0, 2.18, 0, 0.78, 0.34, 0.78, hat, { studs: true, studStep: 0.75, emissive: glow })
  put(0, 2.26, 0.4, 0.28, 0.22, 0.06, NINTENDO.toadCream)

  if (opts.busy) {
    const bob = Math.sin(opts.time * 6.5) * 0.14
    put(0, 2.86 + bob, 0, 0.62, 0.62, 0.62, NINTENDO.coinGold, { emissive: 0.9 })
  }
}

/** 搭建高台上的经典任天堂红白乐高主控城堡 + 金色旋转灯塔 */
function buildNintendoCastleBarn(batch: LegoBatch, cx: number, baseY: number, cz: number, time: number, hovered: boolean) {
  const glow = hovered ? 0.2 : 0
  // 暖米色石砖城基
  batch.brick(cx, baseY, cz, 8.2, 0.6, 6.2, NINTENDO.sandstoneTrim)
  // 主红砖城堡墙
  batch.brick(cx, baseY + 0.6, cz, 7.2, 3.6, 5.2, NINTENDO.marioRed, { emissive: glow })
  // 奶白四角垛口柱
  for (const dx of [-3.45, 3.45]) {
    for (const dz of [-2.45, 2.45]) {
      batch.brick(cx + dx, baseY + 0.6, cz + dz, 0.62, 3.8, 0.62, NINTENDO.toadCream)
    }
  }
  // 拱门木门 + 暖金门灯
  batch.brick(cx, baseY + 0.6, cz + 2.62, 2.4, 2.4, 0.22, NINTENDO.woodDeck)
  batch.brick(cx, baseY + 2.95, cz + 2.66, 2.7, 0.28, 0.26, NINTENDO.toadCream)
  batch.brick(cx, baseY + 3.4, cz + 2.75, 0.72, 0.45, 0.34, NINTENDO.coinGold, { emissive: 1.0 })

  // 双层暖光大窗
  for (const wx of [-2.25, 2.25]) {
    batch.brick(cx + wx, baseY + 1.85, cz + 2.62, 1.15, 1.15, 0.18, NINTENDO.toadCream)
    batch.brick(cx + wx, baseY + 2.0, cz + 2.68, 0.82, 0.82, 0.16, NINTENDO.amberWarm, { emissive: 1.0 })
  }

  // 经典阶梯红屋顶 + 乐高凸点屋脊
  batch.brick(cx, baseY + 4.2, cz, 7.8, 0.52, 5.8, NINTENDO.marioDarkRed, { studs: true, studStep: 1.3 })
  batch.brick(cx, baseY + 4.72, cz, 6.4, 0.56, 4.5, NINTENDO.marioRed, { studs: true, studStep: 1.2 })
  batch.brick(cx, baseY + 5.28, cz, 4.9, 0.54, 3.2, '#f03e3a', { studs: true, studStep: 1.1 })
  batch.brick(cx, baseY + 5.82, cz, 3.4, 0.48, 2.0, NINTENDO.marioDarkRed)
  batch.brick(cx, baseY + 6.3, cz, 3.5, 0.28, 0.78, NINTENDO.toadCream, { studs: true, studStep: 0.85 })

  // 右侧灯塔高塔 + 旋转金色无敌星风轮
  const tx = cx + 4.4
  const tz = cz - 0.8
  batch.brick(tx, baseY, tz, 2.3, 0.6, 2.3, NINTENDO.sandstoneTrim)
  batch.brick(tx, baseY + 0.6, tz, 1.85, 5.8, 1.85, NINTENDO.toadCream)
  batch.brick(tx, baseY + 3.4, tz, 1.94, 0.68, 1.94, NINTENDO.marioRed)
  batch.brick(tx, baseY + 6.4, tz, 2.1, 0.45, 2.1, NINTENDO.marioRed, { studs: true, studStep: 1.0 })
  batch.cylinder(tx, baseY + 6.85, tz, 0.44, 1.15, NINTENDO.coinGold, { emissive: 1.0 })
  const spin = time * 1.4
  batch.brick(tx, baseY + 7.55, tz, 4.2, 0.24, 0.54, NINTENDO.coinGold, { rotY: spin, emissive: 0.65 })
  batch.brick(tx, baseY + 7.55, tz, 0.54, 0.24, 4.2, NINTENDO.coinGold, { rotY: spin, emissive: 0.65 })
  batch.cylinder(tx, baseY + 7.78, tz, 0.36, 0.3, NINTENDO.marioRed)

  // 强暖金双主灯照亮整片城堡高台
  batch.light(cx, baseY + 4.0, cz + 4.2, NINTENDO.amberWarm, 28, 2.0)
  batch.light(tx, baseY + 8.0, tz, NINTENDO.coinGold, 30, 1.6)
}

/** 搭建「+ 孵化新小人」翡翠管道孵化坪 */
function buildSpawnPad(batch: LegoBatch, cx: number, baseY: number, cz: number, hovered: boolean, time: number) {
  const pulse = 0.6 + Math.sin(time * 3.4) * 0.28
  batch.brick(cx, baseY, cz, 3.0, 0.26, 3.0, NINTENDO.sandstoneTrim)
  buildWarpPipe(batch, cx, baseY + 0.26, cz, 1.35, NINTENDO.pipeGreen, hovered ? '#5ef281' : NINTENDO.pipeRim)
  // 管口悬浮旋转青金加号
  const py = baseY + 2.55 + Math.sin(time * 3.5) * 0.14
  batch.brick(cx, py, cz, 1.05, 0.24, 0.28, NINTENDO.coinGold, { rotY: time * 1.2, emissive: hovered ? 1.0 : pulse })
  batch.brick(cx, py, cz, 0.28, 0.24, 1.05, NINTENDO.coinGold, { rotY: time * 1.2, emissive: hovered ? 1.0 : pulse })
}

/** 搭建星光码头性能水井（带 3D 发光水位指标柱：高度 & 颜色直观表达最新值/阈值！） */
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
  const waterHex = alarm ? NINTENDO.crimsonAlert : NINTENDO.skyCyan
  const liftY = opts.hovered ? 0.26 : 0
  const y = baseY + liftY

  if (opts.selected || opts.hovered) {
    batch.brick(cx, baseY + 0.04, cz, 3.5, 0.14, 3.5, opts.selected ? NINTENDO.coinGold : NINTENDO.skyCyan, {
      alpha: 0.8,
      emissive: 0.9,
    })
  }

  // 经典石基 + 翡翠/报警红管道井身
  batch.brick(cx, y, cz, 3.0, 0.28, 3.0, '#4a5578')
  buildWarpPipe(batch, cx, y + 0.28, cz, 1.25, alarm ? NINTENDO.marioDarkRed : NINTENDO.pipeGreen, alarm ? NINTENDO.crimsonAlert : NINTENDO.pipeRim)

  // 发光水面
  const waveY = y + 1.95 + Math.sin(opts.time * (opts.running ? 9 : 2.8) + cx) * 0.06
  batch.cylinder(cx, waveY, cz, 0.72, 0.2, waterHex, { alpha: 0.9, emissive: alarm ? 1.0 : 0.85 })

  // 3D 可观测性指标柱（高度 = latest / threshold，绿 -> 黄 -> 红！）
  const ratio =
    opts.latest != null && opts.threshold != null && opts.threshold > 0
      ? Math.max(0.18, Math.min(1.5, opts.latest / opts.threshold))
      : 0.35
  const gaugeH = 0.7 + ratio * 2.2
  const gaugeColor = alarm ? NINTENDO.crimsonAlert : ratio > 0.75 ? NINTENDO.coinGold : NINTENDO.emeraldOk
  batch.brick(cx + 1.22, y + 0.28, cz - 0.95, 0.44, gaugeH, 0.44, gaugeColor, { emissive: 0.92 })
  // 阈值刻度白环
  batch.brick(cx + 1.22, y + 0.28 + 2.9, cz - 0.95, 0.56, 0.12, 0.56, NINTENDO.toadCream, { emissive: 0.5 })

  if (opts.castLight) {
    batch.light(cx, y + 2.4, cz, waterHex, 16, alarm ? 1.65 : 1.15)
  }

  if (opts.running) {
    for (let i = 0; i < 6; i++) {
      const phase = (opts.time * 2.6 + i / 6) % 1
      const angle = i * 1.05 + opts.time * 2.2
      const r = 0.26 + phase * 0.95
      const py = y + 2.1 + phase * 2.2 - phase * phase * 1.3
      batch.brick(cx + Math.cos(angle) * r, py, cz + Math.sin(angle) * r, 0.28, 0.28, 0.28, NINTENDO.skyCyan, {
        emissive: 1.0,
      })
    }
  }
}

/** 搭建「+ 挖新水井」空基座 */
function buildEmptyWellPad(batch: LegoBatch, cx: number, baseY: number, cz: number, hovered: boolean) {
  batch.brick(cx, baseY, cz, 2.7, 0.24, 2.7, hovered ? '#3b4a70' : '#2e3a59')
  batch.brick(cx, baseY + 0.28, cz, 1.3, 0.18, 0.34, NINTENDO.skyCyan, { emissive: hovered ? 1.0 : 0.5 })
  batch.brick(cx, baseY + 0.28, cz, 0.34, 0.18, 1.3, NINTENDO.skyCyan, { emissive: hovered ? 1.0 : 0.5 })
}

/** 搭建任天堂风农具工坊（暖木色 + 亮金屋顶 + 发光道具砖） */
function buildLegoToolShed(batch: LegoBatch, cx: number, baseY: number, cz: number, count: number, hovered: boolean) {
  const glow = hovered ? 0.22 : 0
  batch.brick(cx, baseY, cz, 3.8, 0.28, 3.0, NINTENDO.sandstoneTrim)
  batch.brick(cx, baseY + 0.28, cz - 1.1, 3.2, 2.2, 0.38, NINTENDO.woodDeck, { emissive: glow })
  batch.brick(cx - 1.4, baseY + 0.28, cz + 0.95, 0.36, 2.2, 0.36, NINTENDO.woodDark)
  batch.brick(cx + 1.4, baseY + 0.28, cz + 0.95, 0.36, 2.2, 0.36, NINTENDO.woodDark)
  batch.brick(cx, baseY + 2.48, cz, 3.8, 0.38, 3.1, NINTENDO.coinGold, { studs: true, studStep: 0.95, emissive: glow })
  batch.brick(cx, baseY + 2.86, cz - 0.25, 3.2, 0.32, 1.9, NINTENDO.amberWarm, { studs: true, studStep: 0.95 })
  batch.brick(cx, baseY + 2.2, cz + 0.9, 1.1, 0.18, 0.26, NINTENDO.amberWarm, { emissive: 1.0 })

  batch.brick(cx, baseY + 0.28, cz + 0.2, 2.5, 0.72, 0.95, NINTENDO.woodDark)
  const toolPalette = [NINTENDO.marioRed, NINTENDO.royalBlue, NINTENDO.pipeGreen, '#a855f7', NINTENDO.skyCyan]
  const shown = Math.max(2, Math.min(5, count))
  for (let i = 0; i < shown; i++) {
    batch.brick(cx - 0.9 + i * 0.45, baseY + 1.02, cz + 0.22, 0.34, 0.5, 0.34, toolPalette[i % toolPalette.length]!, {
      studs: true,
      studStep: 0.34,
      emissive: 0.65,
    })
  }
}

/**
 * 搭建任天堂 × 乐高彩色村庄建筑（#Issue）：
 * 即使在 todo（种子）阶段也有立体的乐高框架 + 悬浮旋转问号金砖，告别扁平棋盘！
 */
function buildNintendoIssueHouse(
  batch: LegoBatch,
  cx: number,
  y: number,
  cz: number,
  stage: FarmItem['stage'],
  progress: number,
  colorIdx: number,
  time: number,
) {
  const roof = HOUSE_ROOF_PALETTE[colorIdx % HOUSE_ROOF_PALETTE.length]!

  if (stage === 'todo') {
    // 规划阶段：奶白石基 + 四角彩色乐高立柱脚手架 + 悬浮弹跳问号金砖！
    batch.brick(cx, y, cz, 2.5, 0.22, 2.5, NINTENDO.sandstone)
    for (const dx of [-1.0, 1.0]) {
      for (const dz of [-1.0, 1.0]) {
        batch.brick(cx + dx, y + 0.22, cz + dz, 0.3, 1.25, 0.3, roof.main)
      }
    }
    // 顶部横梁围框
    batch.brick(cx, y + 1.47, cz - 1.0, 2.3, 0.2, 0.28, NINTENDO.toadCream)
    batch.brick(cx, y + 1.47, cz + 1.0, 2.3, 0.2, 0.28, NINTENDO.toadCream)
    // 中央悬浮弹跳问号金砖（任天堂标志！）
    const bob = Math.sin(time * 3.4 + cx * 0.5) * 0.16
    batch.brick(cx, y + 1.95 + bob, cz, 0.78, 0.78, 0.78, NINTENDO.coinGold, {
      rotY: time * 1.1 + colorIdx,
      emissive: 0.85,
    })
    return
  }

  if (stage === 'active') {
    // 施工中：奶白墙壁 + 彩色门廊 + 黄色塔吊 + 暖灯
    const wallH = 1.45 + Math.min(1, Math.max(0.2, progress)) * 0.85
    batch.brick(cx, y, cz, 2.55, 0.24, 2.55, NINTENDO.sandstoneTrim)
    batch.brick(cx, y + 0.24, cz, 2.2, wallH, 2.1, NINTENDO.toadCream)
    batch.brick(cx, y + 0.55, cz + 1.08, 0.78, 0.95, 0.12, roof.main)
    batch.brick(cx + 0.72, y + 0.72, cz + 1.08, 0.52, 0.52, 0.12, NINTENDO.amberWarm, { emissive: 0.95 })
    // 黄色乐高小吊机
    const craneRot = Math.sin(time * 1.2 + cx) * 0.45
    batch.brick(cx + 0.85, y + 0.24 + wallH, cz - 0.65, 0.3, 1.35, 0.3, NINTENDO.coinGold)
    batch.brick(cx + 0.45, y + 1.48 + wallH, cz - 0.65, 1.65, 0.24, 0.26, NINTENDO.coinGold, {
      rotY: craneRot,
      emissive: 0.35,
    })
    return
  }

  if (stage === 'verifying') {
    // 待验收：已封顶彩色蘑菇小屋 + 顶部旋转发光青色星砖
    batch.brick(cx, y, cz, 2.6, 0.24, 2.6, NINTENDO.sandstoneTrim)
    batch.brick(cx, y + 0.24, cz, 2.25, 1.85, 2.15, NINTENDO.toadCream)
    batch.brick(cx, y + 0.82, cz + 1.1, 1.05, 0.72, 0.14, NINTENDO.skyCyan, { emissive: 0.95 })
    batch.brick(cx, y + 2.09, cz, 2.65, 0.42, 2.45, roof.main, { studs: true, studStep: 0.88 })
    batch.brick(cx, y + 2.51, cz, 1.8, 0.38, 1.65, roof.dark, { studs: true, studStep: 0.82 })
    const dropY = y + 3.35 + Math.sin(time * 4.2 + cx) * 0.18
    batch.brick(cx, dropY, cz, 0.62, 0.62, 0.62, NINTENDO.skyCyan, {
      rotY: time * 1.9,
      emissive: 1.0,
    })
    return
  }

  // done（已成熟）：双层温馨任天堂乐高公馆 + 四面琥珀暖窗 + 烟囱 + 悬浮无敌金星
  batch.brick(cx, y, cz, 2.7, 0.26, 2.7, NINTENDO.sandstoneTrim)
  batch.brick(cx, y + 0.26, cz, 2.35, 2.65, 2.25, NINTENDO.toadCream)
  for (const wy of [0.72, 1.78]) {
    batch.brick(cx, y + wy, cz + 1.16, 1.45, 0.62, 0.14, NINTENDO.amberWarm, { emissive: 1.0 })
    batch.brick(cx, y + wy, cz - 1.16, 1.45, 0.62, 0.14, NINTENDO.amberWarm, { emissive: 1.0 })
    batch.brick(cx + 1.2, y + wy, cz, 0.14, 0.62, 1.38, NINTENDO.amberWarm, { emissive: 1.0 })
    batch.brick(cx - 1.2, y + wy, cz, 0.14, 0.62, 1.38, NINTENDO.amberWarm, { emissive: 1.0 })
  }
  batch.brick(cx, y + 2.91, cz, 2.75, 0.44, 2.6, roof.main, { studs: true, studStep: 0.9 })
  batch.brick(cx, y + 3.35, cz, 1.85, 0.42, 1.75, roof.dark, { studs: true, studStep: 0.86 })
  // 烟囱
  batch.brick(cx + 0.72, y + 3.35, cz - 0.45, 0.46, 0.95, 0.46, NINTENDO.marioDarkRed)
  // 悬浮无敌金星
  batch.brick(cx, y + 4.35 + Math.sin(time * 3.8 + cx) * 0.16, cz, 0.56, 0.56, 0.56, NINTENDO.coinGold, {
    rotY: time * 2.0,
    emissive: 1.0,
  })
}

/** 搭建库巴风 3D 乐高机械甲虫（体型随 P0/P1/P2 分级，一眼区分轻重缓急！） */
function buildLegoBug(
  batch: LegoBatch,
  cx: number,
  y: number,
  cz: number,
  opts: { severity?: string; fused: boolean; stage: FarmItem['stage']; retries: number; time: number; castLight: boolean },
) {
  if (opts.stage === 'done') {
    const bob = Math.sin(opts.time * 3.4 + cx) * 0.14
    batch.brick(cx, y, cz, 1.6, 0.3, 1.6, NINTENDO.sandstoneTrim)
    const sy = y + 0.72 + bob
    batch.brick(cx, sy, cz, 1.1, 0.36, 0.44, NINTENDO.emeraldOk, { rotY: opts.time * 1.4, emissive: 0.85 })
    batch.brick(cx, sy, cz, 0.44, 0.36, 1.1, NINTENDO.emeraldOk, { rotY: opts.time * 1.4, emissive: 0.85 })
    batch.brick(cx, sy + 0.42, cz, 0.48, 0.48, 0.48, NINTENDO.coinGold, { rotY: -opts.time * 1.8, emissive: 1.0 })
    return
  }

  const isP0 = opts.severity === 'P0' || opts.fused
  const s = isP0 ? 1.18 : opts.severity === 'P1' ? 0.96 : 0.78
  const shell = isP0 ? NINTENDO.marioRed : opts.severity === 'P1' ? NINTENDO.lavaOrange : NINTENDO.coinGold
  const dark = '#1b1730'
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

  // 库巴龟壳风格背甲 + 白色尖刺凸点
  put(0, 0.16, 0, 1.48, 0.56, 1.54, shell, { studs: true, studStep: 0.74, emissive: isP0 ? 0.25 : 0.1 })
  put(0, 0.72, -0.04, 1.12, 0.42, 1.14, shell, { emissive: isP0 ? 0.25 : 0.1 })
  put(-0.34, 1.14, -0.26, 0.24, 0.22, 0.24, NINTENDO.toadCream)
  put(0.34, 1.14, 0.22, 0.24, 0.22, 0.24, NINTENDO.toadCream)
  put(0, 1.14, 0.28, 0.24, 0.24, 0.24, NINTENDO.toadCream)

  // 黑脑袋 + 发光愤怒大眼
  put(0, 0.26, 0.9, 0.88, 0.56, 0.56, dark)
  const eyeColor = isP0 ? NINTENDO.crimsonAlert : NINTENDO.coinGold
  put(-0.22, 0.5, 1.18, 0.24, 0.24, 0.08, eyeColor, { emissive: 1.0 })
  put(0.22, 0.5, 1.18, 0.24, 0.24, 0.08, eyeColor, { emissive: 1.0 })

  // 重试次数 3D 警告小柱（可观测性！）
  for (let r = 0; r < Math.min(3, opts.retries); r++) {
    batch.brick(cx - 1.28, y + 0.1 + r * 0.44, cz - 1.15, 0.28, 0.34, 0.28, NINTENDO.crimsonAlert, { emissive: 0.9 })
  }

  if (opts.stage === 'verifying') {
    batch.brick(bx + 0.72, y + 1.65 + Math.sin(opts.time * 4) * 0.14, cz, 0.5, 0.5, 0.5, NINTENDO.skyCyan, {
      rotY: opts.time * 2,
      emissive: 1.0,
    })
  }

  if (isP0) {
    const flash = 0.6 + Math.max(0, Math.sin(opts.time * (opts.fused ? 12 : 5))) * 0.55
    batch.cylinder(bx, y + 1.38 * s, cz, 0.28, 0.62, NINTENDO.crimsonAlert, { emissive: flash })
    batch.cylinder(bx, y + 1.38 * s + 0.62, cz, 0.16, 0.22, '#ffe4e6', { emissive: flash })
    if (opts.castLight) {
      batch.light(bx, y + 2.4, cz, NINTENDO.crimsonAlert, 16, opts.fused ? 1.9 : 1.25)
    }
  }
}

/** 搭建圆润任天堂风乐高圆冠树 / 松树 */
function buildNintendoTree(batch: LegoBatch, cx: number, y: number, cz: number, pine = false) {
  const trunkH = pine ? 2.2 : 1.75
  batch.cylinder(cx, y, cz, 0.42, trunkH, NINTENDO.woodDeck)
  const y0 = y + trunkH
  if (pine) {
    batch.brick(cx, y0, cz, 2.8, 0.72, 2.8, '#177542', { studs: true, studStep: 1.3 })
    batch.brick(cx, y0 + 0.72, cz, 2.1, 0.7, 2.1, '#209655', { studs: true, studStep: 1.0 })
    batch.brick(cx, y0 + 1.42, cz, 1.3, 0.62, 1.3, '#2cb869', { studs: true, studStep: 0.65 })
    batch.brick(cx, y0 + 2.04, cz, 0.68, 0.48, 0.68, '#4ade80')
  } else {
    // 动森圆润果树（带暖红小果子）
    batch.brick(cx, y0, cz, 2.5, 1.45, 2.5, '#1f8a4c')
    batch.brick(cx, y0 + 1.45, cz, 1.85, 0.52, 1.85, '#29ad60', { studs: true, studStep: 0.9 })
    batch.brick(cx + 1.25, y0 + 0.65, cz + 0.4, 0.34, 0.34, 0.34, NINTENDO.marioRed, { emissive: 0.35 })
    batch.brick(cx - 1.25, y0 + 0.45, cz - 0.5, 0.34, 0.34, 0.34, NINTENDO.coinGold, { emissive: 0.4 })
  }
}

/** 搭建 3D 发光能量连线（从活跃小人/基地指向正在施工的目标地块，直观可观测！） */
function buildEnergyBeam(batch: LegoBatch, from: Vec3, to: Vec3, color: string, time: number) {
  const steps = 10
  for (let i = 1; i < steps; i++) {
    const t = (i / steps + (time * 0.45) % (1 / steps))
    if (t >= 1) continue
    const x = from[0] + (to[0] - from[0]) * t
    const z = from[2] + (to[2] - from[2]) * t
    const arc = Math.sin(t * Math.PI) * 3.6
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

/** 每帧构建四层阶梯高差、高纯度任天堂 × 乐高夜间微缩世界 */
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

  // 1. 多层浮空崖底 + 光洁任天堂双色草坪基底（不再满屏铺大凸点！）
  batch.brick(islandCX, -5.0, islandCZ, islandW - 7.0, 1.2, islandD - 7.0, NINTENDO.cliffNight)
  batch.brick(islandCX, -3.7, islandCZ, islandW - 4.2, 1.2, islandD - 4.2, NINTENDO.cliffSlate)
  batch.brick(islandCX, -2.4, islandCZ, islandW - 2.0, 1.1, islandD - 2.0, NINTENDO.earthWarm)
  batch.brick(islandCX, -1.25, islandCZ, islandW - 0.6, 0.9, islandD - 0.6, NINTENDO.earthRich)
  batch.brick(islandCX, -0.36, islandCZ, islandW, 0.36, islandD, NINTENDO.grassA)

  // 任天堂标志双色棋盘格草皮拼块（干净光面 Tile，局部点缀层次）
  const tileStep = 8.0
  for (let gx = islandMinX + 4; gx < islandMaxX - 3; gx += tileStep) {
    for (let gz = islandMinZ + 4; gz < islandMaxZ - 3; gz += tileStep) {
      if ((Math.round(gx / tileStep) + Math.round(gz / tileStep)) % 2 === 0) {
        batch.brick(gx, -0.02, gz, tileStep - 0.15, 0.06, tileStep - 0.15, NINTENDO.grassB)
      }
    }
  }

  // 2. 暖米色石砖十字大道（带发光路沿）
  batch.brick(0, 0.0, -7.2, islandW - 16, 0.16, 3.8, NINTENDO.roadCream)
  batch.brick(0, 0.0, districtCenterZ - 1.2, 4.4, 0.16, districtDepth + 12, NINTENDO.roadCream)
  batch.brick(0, 0.17, -7.2, islandW - 20, 0.06, 0.34, NINTENDO.coinGold, { emissive: 0.55 })
  batch.brick(0, 0.17, districtCenterZ - 1.2, 0.34, 0.06, districtDepth + 6, NINTENDO.skyCyan, { emissive: 0.45 })

  // 3. 🏛️ 抬高 +2.8 层的「中央调度城堡高台」（显著制高点！）
  const plazaX = -10
  const plazaZ = -21.5
  const plazaY = 2.8
  // 两级石砌台基
  batch.brick(plazaX + 2, 0.0, plazaZ + 1.5, 33, 1.4, 20, NINTENDO.earthRich)
  batch.brick(plazaX + 2, 1.4, plazaZ + 1.5, 31, 1.4, 18.5, NINTENDO.sandstone)
  // 前方宽大乐高石阶梯（从主大道 y=0 登上高台 y=2.8）
  buildLegoStairs(batch, plazaX + 2, -9.2, -12.4, 0, plazaY, 7.6, 6, NINTENDO.sandstone)

  const barnX = plazaX - 6.2
  const barnZ = plazaZ - 1.5
  const barnId = 'barn'
  buildNintendoCastleBarn(batch, barnX, plazaY, barnZ, time, hoveredId === barnId)
  const barnAnchor: Vec3 = [barnX, plazaY + 8.0, barnZ]
  anchorMap.set(barnId, barnAnchor)
  batch.addHitBox({
    id: barnId,
    kind: 'barn',
    min: [barnX - 4.2, plazaY, barnZ - 3.2],
    max: [barnX + 5.6, plazaY + 8.0, barnZ + 3.2],
    anchor: barnAnchor,
  })
  minimapDots.push({ id: barnId, x: barnX, z: barnZ, color: NINTENDO.coinGold, kind: 'landmark' })

  // 高台东侧：农具工坊
  const shedX = plazaX + 12.6
  const shedZ = plazaZ - 2.0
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
  minimapDots.push({ id: shedId, x: shedX, z: shedZ, color: NINTENDO.amberWarm, kind: 'landmark' })

  // 高台前东侧：「+ 孵化乐高小人」翡翠管道基座
  const spawnX = plazaX + 12.6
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

  // 4. 🌊 下沉式「星光压测港」（东北发光蓝海湾 + 暖木栈桥 + 翡翠水管水井 + 3D 指标柱）
  const wellsStartX = 18.5
  const wellsStartZ = -26.5
  const wellGap = 5.0
  const wellCols = 4
  const wellRows = Math.max(2, Math.ceil((perfItems.length + 1) / wellCols))
  const wellPierW = wellCols * wellGap + 3.8
  const wellPierD = wellRows * wellGap + 3.8
  const wellPierCX = wellsStartX + ((wellCols - 1) * wellGap) * 0.5
  const wellPierCZ = wellsStartZ + ((wellRows - 1) * wellGap) * 0.5

  // 下沉发光星光海湾水池
  batch.brick(wellPierCX, -0.3, wellPierCZ, wellPierW + 5.2, 0.36, wellPierD + 5.2, NINTENDO.harborWater, {
    alpha: 0.88,
    emissive: 0.38,
  })
  // 暖木栈桥平台
  batch.brick(wellPierCX, 0.06, wellPierCZ, wellPierW, 0.26, wellPierD, NINTENDO.woodDeck)
  // 连接主大道的木质拱桥
  batch.brick(wellPierCX - 6, 0.06, -10.5, 4.4, 0.28, 7.2, NINTENDO.woodDeck)
  batch.light(wellPierCX, 3.6, wellPierCZ, NINTENDO.skyCyan, 24, 1.15)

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
    const castLight = (alarm || running) && wellLightsUsed < 3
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
      color: alarm ? NINTENDO.crimsonAlert : NINTENDO.skyCyan,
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

  // 5. 🌋 西翼：库巴火山「故障隔离坞」（深紫岩砖 + 发光橙红熔岩沟 + 警示拱门）
  const bugPadW = bugGridW + 4.8
  const bugPadD = bugRows * pitch - plotGap + 4.8
  const bugPadCZ = districtStartZ + (bugRows * pitch - plotGap - plotSize) * 0.5
  batch.brick(bugCenterX, 0.0, bugPadCZ, bugPadW, 0.22, bugPadD, NINTENDO.bowserStone)
  // 发光火山熔岩警示沟槽
  batch.brick(bugCenterX, 0.22, bugPadCZ - bugPadD * 0.5 + 0.35, bugPadW, 0.14, 0.55, NINTENDO.lavaOrange, { emissive: 0.95 })
  batch.brick(bugCenterX, 0.22, bugPadCZ + bugPadD * 0.5 - 0.35, bugPadW, 0.14, 0.55, NINTENDO.lavaOrange, { emissive: 0.85 })
  // 入口警示拱门
  batch.brick(bugCenterX + bugPadW * 0.5 - 0.4, 0.22, districtStartZ + 1.2, 0.7, 3.6, 0.7, NINTENDO.bowserTrim)
  batch.brick(bugCenterX + bugPadW * 0.5 - 0.4, 0.22, districtStartZ + 5.8, 0.7, 3.6, 0.7, NINTENDO.bowserTrim)
  batch.brick(bugCenterX + bugPadW * 0.5 - 0.4, 3.82, districtStartZ + 3.5, 0.85, 0.65, 5.6, NINTENDO.marioRed, {
    studs: true,
    studStep: 0.85,
  })
  batch.light(bugCenterX, 3.8, bugPadCZ - bugPadD * 0.4, NINTENDO.lavaOrange, 22, 1.25)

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
          ? NINTENDO.crimsonAlert
          : isSelected
            ? NINTENDO.emeraldOk
            : isBusy
              ? NINTENDO.skyCyan
              : NINTENDO.coinGold
        batch.brick(px, 0.22, pz, plotSize + 0.4, 0.14, plotSize + 0.4, rimColor, {
          alpha: isSelected || isHovered ? 0.88 : 0.6,
          emissive: 0.9,
        })
      }

      const soilColor = item.fused ? '#591c2b' : isVerify ? '#2a3a5e' : '#3a3059'
      const liftY = isHovered ? 0.3 : 0
      batch.brick(px, 0.22 + liftY, pz, plotSize, 0.34, plotSize, soilColor)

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
        color: isRipe ? NINTENDO.emeraldOk : isP0 ? NINTENDO.crimsonAlert : NINTENDO.lavaOrange,
        kind: 'bug',
        pulse: item.fused || isBusy || (isP0 && !isRipe),
      })
    } else {
      const eid = `empty-bug:${i}`
      const isHovered = hoveredId === eid
      const liftY = isHovered ? 0.22 : 0
      batch.brick(px, 0.22 + liftY, pz, plotSize - 0.18, 0.22, plotSize - 0.18, '#342c52')
      batch.brick(px, 0.46 + liftY, pz, 1.05, 0.14, 0.28, NINTENDO.lavaOrange, {
        emissive: isHovered ? 1.0 : 0.3,
      })
      batch.brick(px, 0.46 + liftY, pz, 0.28, 0.14, 1.05, NINTENDO.lavaOrange, {
        emissive: isHovered ? 1.0 : 0.3,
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

  // 6. 🏡 中东翼：任天堂阶梯彩色村庄（前两排 y=0，后排自动抬升至 y=+1.4 梯田高地！）
  const terraceSplitRow = 2
  const terraceY = 1.4
  const frontRows = Math.min(terraceSplitRow, issueRows)
  const backRows = Math.max(0, issueRows - terraceSplitRow)
  const frontPadD = frontRows * pitch + 2.0
  const frontPadCZ = districtStartZ + (frontRows * pitch - plotGap - plotSize) * 0.5
  batch.brick(issueCenterX, 0.0, frontPadCZ, issueGridW + 4.4, 0.2, frontPadD, NINTENDO.grassB)

  if (backRows > 0) {
    const backStartZ = districtStartZ + terraceSplitRow * pitch
    const backPadD = backRows * pitch + 2.2
    const backPadCZ = backStartZ + (backRows * pitch - plotGap - plotSize) * 0.5
    batch.brick(issueCenterX, 0.0, backPadCZ, issueGridW + 4.8, terraceY, backPadD, NINTENDO.earthRich)
    batch.brick(issueCenterX, terraceY, backPadCZ, issueGridW + 4.8, 0.24, backPadD, NINTENDO.grassTerraceA)
    // 连接前村与后村梯田的石阶
    buildLegoStairs(batch, issueCenterX, backStartZ - 3.0, backStartZ - 1.4, 0.15, terraceY + 0.22, 5.2, 4, NINTENDO.sandstone)
  }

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
          ? NINTENDO.emeraldOk
          : isBusy
            ? NINTENDO.skyCyan
            : isHovered
              ? NINTENDO.coinGold
              : NINTENDO.amberWarm
        batch.brick(px, baseY, pz, plotSize + 0.4, 0.14, plotSize + 0.4, rimColor, {
          alpha: isSelected || isHovered ? 0.88 : 0.52,
          emissive: 0.85,
        })
      }

      const liftY = isHovered ? 0.32 : 0
      const padColor = row >= terraceSplitRow ? NINTENDO.grassTerraceB : NINTENDO.grassA
      batch.brick(px, baseY + liftY, pz, plotSize, 0.28, plotSize, padColor)

      const topY = baseY + 0.28 + liftY
      buildNintendoIssueHouse(batch, px, topY, pz, item.stage, item.progress, colorIdx, time)
      if (isRipe && houseLightsUsed < 2) {
        batch.light(px, topY + 2.8, pz, NINTENDO.amberWarm, 18, 1.35)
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
        color: isRipe ? NINTENDO.coinGold : isVerify ? NINTENDO.skyCyan : NINTENDO.emeraldOk,
        kind: 'issue',
        pulse: isBusy,
      })
    } else {
      const eid = `empty-issue:${i}`
      const isHovered = hoveredId === eid
      const liftY = isHovered ? 0.22 : 0
      batch.brick(px, baseY + liftY, pz, plotSize - 0.18, 0.2, plotSize - 0.18, '#23824d')
      batch.brick(px, baseY + 0.22 + liftY, pz, 1.05, 0.14, 0.28, NINTENDO.coinGold, {
        emissive: isHovered ? 1.0 : 0.32,
      })
      batch.brick(px, baseY + 0.22 + liftY, pz, 0.28, 0.14, 1.05, NINTENDO.coinGold, {
        emissive: isHovered ? 1.0 : 0.32,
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

  // 7. 乐高小人军团（空闲站高台广场，忙碌时走到目标旁并拉起 3D 发光能量连线！）
  const activeTasks = state.runtime.activeTasks ?? []
  const farmerBaseXs = [plazaX - 9.2, plazaX - 4.4, plazaX + 0.4, plazaX + 5.2]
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
      // 从高台主控塔向目标地块发射 3D 发光施工光束！
      buildEnergyBeam(batch, [barnX + 4.4, plazaY + 7.2, barnZ - 0.8], targetAnchor, NINTENDO.skyCyan, time)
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
      color: agent?.busy || activeTask ? NINTENDO.skyCyan : NINTENDO.coinGold,
      kind: 'farmer',
      pulse: Boolean(agent?.busy || activeTask),
    })
  })

  // 8. 暖金复古路灯 + 街区入口经典翡翠管道
  const lampSpots: Array<[number, number, number, string, boolean]> = [
    [0, 0.16, -9.6, NINTENDO.amberWarm, true],
    [-18, 0.16, -9.6, NINTENDO.amberWarm, true],
    [18, 0.16, -9.6, NINTENDO.amberWarm, true],
    [0, 0.16, 6.5, NINTENDO.amberWarm, true],
    [0, 0.16, 18.5, NINTENDO.amberWarm, true],
    [issueCenterX, terraceY + 0.24, districtStartZ + 1.8 * pitch, NINTENDO.amberWarm, true],
    [plazaX - 10, plazaY, plazaZ + 7.5, NINTENDO.coinGold, false],
    [plazaX + 14, plazaY, plazaZ + 7.5, NINTENDO.coinGold, false],
  ]
  for (const [lx, ly, lz, col, cast] of lampSpots) {
    buildLegoStreetLamp(batch, lx, ly, lz, col, cast)
  }
  buildWarpPipe(batch, -4.4, 0, -3.2, 2.2)
  buildWarpPipe(batch, 4.4, 0, -3.2, 2.2)

  // 9. 外围任天堂圆冠果树/松树、红白蘑菇点缀（高饱和点睛，绝不单调）
  const rnd = (i: number, salt: number) => {
    const v = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453
    return v - Math.floor(v)
  }
  for (let i = 0; i < 9; i++) {
    buildNintendoTree(batch, islandMinX + 2.8 + rnd(i, 1) * 4.5, 0, islandMinZ + 4 + i * 6.4, i % 2 === 0)
  }
  for (let i = 0; i < 8; i++) {
    buildNintendoTree(batch, islandMaxX - 2.8 - rnd(i, 3) * 4.2, 0, -2 + i * 4.2, i % 2 === 1)
  }
  for (let i = 0; i < 10; i++) {
    const tx = islandMinX + 6 + (i / 9) * (islandW - 12)
    buildNintendoTree(batch, tx, 0, islandMaxZ - 2.8 - rnd(i, 5) * 2.4, i % 3 === 0)
  }
  // 经典任天堂红白超级蘑菇点缀
  for (let i = 0; i < 10; i++) {
    const mx = islandMinX + 7 + rnd(i, 7) * (islandW - 14)
    const mz = islandMaxZ - 5.4 + rnd(i, 8) * 2.4
    batch.cylinder(mx, 0, mz, 0.24, 0.46, NINTENDO.toadCream)
    batch.brick(mx, 0.46, mz, 0.86, 0.36, 0.86, i % 2 === 0 ? NINTENDO.marioRed : NINTENDO.pipeGreen, {
      studs: true,
      studStep: 0.42,
      studColor: NINTENDO.toadCream,
      emissive: 0.25,
    })
  }

  // 10. 街区宏大标牌
  const districts: SceneDistrict[] = [
    {
      id: 'overview',
      label: '全局俯瞰',
      emoji: '🗺️',
      cx: islandCX,
      cz: islandCZ - 2,
      distance: 102,
      color: '#94a3b8',
      count: bugItems.length + issueItems.length + perfItems.length,
    },
    {
      id: 'plaza',
      label: '调度高台',
      emoji: '🏛️',
      cx: plazaX + 2,
      cz: plazaZ + 2,
      distance: 44,
      color: NINTENDO.coinGold,
      count: state.agents.length,
    },
    {
      id: 'bugs',
      label: '故障红区',
      emoji: '🌋',
      cx: bugCenterX,
      cz: bugPadCZ,
      distance: 46,
      color: NINTENDO.crimsonAlert,
      count: bugItems.filter((b) => b.stage !== 'done').length,
    },
    {
      id: 'issues',
      label: '建设村落',
      emoji: '🏡',
      cx: issueCenterX,
      cz: frontPadCZ + 5,
      distance: 52,
      color: NINTENDO.emeraldOk,
      count: issueItems.length,
    },
    {
      id: 'wells',
      label: '星光压测港',
      emoji: '🌊',
      cx: wellPierCX,
      cz: wellPierCZ,
      distance: 42,
      color: NINTENDO.skyCyan,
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
