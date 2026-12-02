/**
 * 夜间模式多街区 3D 乐高微缩世界场景构建器：
 * - 沉稳暗夜乐高实体色卡 + 真实局部点光源（路灯/窗光/水井/红警灯）
 * - 四大功能街区（约 112×78 超大沙盘）：
 *   1. 🏛️ 中央调度广场（发光乐高主控谷仓 + 灯塔风车 + 乐高小人孵化坪 + 农具工坊）
 *   2. 🐛 故障隔离红区（西翼独立 #BUG 阵地：机械像素甲虫 + 旋转红警灯 + 翡翠胜利碑）
 *   3. 🏗️ 建设街区（中东翼大型 #Issue 建筑群：蓝图地基 → 施工吊塔 → 待验晶核 → 暖灯乐高高楼）
 *   4. 💧 能源压测港（东北石砖码头：发光青色/报警红性能水井 + 午夜港湾）
 * - 输出区域导航元数据与雷达小地图实时点位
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
  /** 告警/忙碌实体在中远景依然优先显示 */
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
  /** 实体 key（如 item.path / 'farmer:scout' / 'shed'）对应的 3D 锚点，供飘字与粒子定位 */
  anchorMap: Map<string, Vec3>
  islandBounds: { minX: number; maxX: number; minZ: number; maxZ: number }
  districts: SceneDistrict[]
  minimapDots: MinimapDot[]
}

const ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

/** 夜间克制乐高实体色卡（匹配线性光照 + ACES 色调映射） */
const PALETTE = {
  // 地形与基础架构（低饱和暗调压底）
  cliffDeep: '#131822',
  cliffMid: '#1d2432',
  soilDeep: '#2b201a',
  soilMid: '#372820',
  grassBase: '#1b3b2c',
  grassStud: '#234a37',
  roadStone: '#323b4a',
  roadTrim: '#455164',
  plazaTile: '#3b4556',
  bugDistrictPad: '#25212b',
  issueDistrictPad: '#222e36',
  harborPier: '#2f3948',
  nightWater: '#0f3c5c',

  // 经典乐高建筑色（沉稳明快不荧光）
  legoRed: '#b5261e',
  legoDarkRed: '#7d1814',
  legoWhite: '#cdd4df',
  legoWarmGray: '#647082',
  legoDarkGray: '#394252',
  legoTan: '#bfa982',
  legoBrown: '#663f24',
  legoDarkBrown: '#472c19',
  legoYellow: '#e0b324',
  legoBlue: '#1f5ea8',
  legoTeal: '#158a84',
  legoGreen: '#267844',

  // 夜间自发光语义色（独占高亮焦点）
  lampWarm: '#ffd166',
  windowAmber: '#ffbe4f',
  activeCyan: '#22d3ee',
  ripeGold: '#facc15',
  doneEmerald: '#34d399',
  alertCrimson: '#f43f5e',
  warnOrange: '#f97316',
} as const

const ROLE_SHIRT: Record<FarmerRole, string> = {
  scout: '#2574c4',
  fixer: '#c7342c',
  verifier: '#13968e',
  harvester: '#2d8a4e',
}

const ROLE_HAT: Record<FarmerRole, string> = {
  scout: '#d9ad26',
  fixer: '#d9ad26',
  verifier: '#cc9d22',
  harvester: '#c49a2b',
}

const ROLE_TITLE: Record<FarmerRole, string> = {
  scout: '巡检',
  fixer: '除虫',
  verifier: '验收',
  harvester: '收获',
}

/** 搭建 1 盏夜间乐高发光路灯 */
function buildLegoStreetLamp(
  batch: LegoBatch,
  x: number,
  z: number,
  color: string = PALETTE.lampWarm,
  castLight = false,
) {
  batch.brick(x, 0, z, 0.72, 0.24, 0.72, PALETTE.legoDarkGray, { studs: true, studStep: 0.72 })
  batch.cylinder(x, 0.24, z, 0.14, 2.35, '#272f3d')
  batch.brick(x, 2.59, z, 0.54, 0.14, 0.54, PALETTE.legoDarkGray)
  batch.cylinder(x, 2.73, z, 0.24, 0.44, color, { emissive: 1.0 })
  batch.brick(x, 3.17, z, 0.62, 0.16, 0.62, '#1e2633', { studs: true, studStep: 0.62 })
  if (castLight) {
    batch.light(x, 3.1, z, color, 16, 1.35)
  }
}

/** 搭建 1 个夜间乐高小人（含工装、圆头、草帽 + 手持发光提灯/工具） */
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
  const hop = opts.busy ? Math.abs(Math.sin(opts.time * 7.5)) * 0.26 * s : Math.sin(opts.time * 2.0 + x) * 0.025 * s
  const armSwing = opts.busy ? Math.sin(opts.time * 10.5) * 0.22 * s : 0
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
  const pants = opts.bound ? '#203b5e' : '#3e4756'
  const head = opts.bound ? '#e6b822' : '#94a3b8'
  const hat = opts.bound ? ROLE_HAT[opts.role] : '#64748b'
  const glow = opts.hovered ? 0.28 : 0

  // 脚底状态光圈（忙碌青光 / 悬停暖金）
  if (opts.busy || opts.hovered) {
    batch.brick(x, y + 0.02, z, 1.55 * s, 0.09 * s, 1.55 * s, opts.busy ? PALETTE.activeCyan : PALETTE.lampWarm, {
      alpha: 0.72,
      emissive: 0.75,
    })
  }

  // 双腿
  const stepL = opts.busy ? Math.sin(opts.time * 10.5) * 0.14 : 0
  put(-0.22, 0.0, stepL, 0.34, 0.65, 0.42, pants, { emissive: glow })
  put(0.22, 0.0, -stepL, 0.34, 0.65, 0.42, pants, { emissive: glow })
  // 腰带 + 躯干 + 背带
  put(0, 0.62, 0, 0.84, 0.16, 0.46, '#182942', { emissive: glow })
  put(0, 0.78, 0, 0.86, 0.72, 0.48, shirt, { emissive: glow })
  put(-0.2, 0.82, 0.25, 0.14, 0.52, 0.06, pants)
  put(0.2, 0.82, 0.25, 0.14, 0.52, 0.06, pants)
  // 双臂 + 乐高黄手
  put(-0.56, 0.84 + armSwing, 0.06, 0.24, 0.56, 0.26, shirt, { emissive: glow })
  put(-0.56, 0.68 + armSwing, 0.1, 0.22, 0.2, 0.22, head)
  put(0.56, 0.84 - armSwing, 0.06, 0.24, 0.56, 0.26, shirt, { emissive: glow })
  put(0.56, 0.68 - armSwing, 0.1, 0.22, 0.2, 0.22, head)

  // 手持发光夜间乐高小工具 / 提灯
  if (opts.bound) {
    const toolColor =
      opts.role === 'fixer'
        ? PALETTE.warnOrange
        : opts.role === 'verifier'
          ? PALETTE.activeCyan
          : opts.role === 'scout'
            ? PALETTE.lampWarm
            : PALETTE.ripeGold
    put(0.62, 0.72 - armSwing, 0.36, 0.16, 0.16, 0.55, PALETTE.legoBrown)
    put(0.62, 0.76 - armSwing, 0.62, 0.32, 0.32, 0.28, toolColor, { emissive: opts.busy ? 0.95 : 0.45 })
  }

  // 经典乐高圆柱黄脑袋 + 像素眼
  batch.cylinder(x, by + 1.52 * s, z, 0.36 * s, 0.56 * s, head, { emissive: glow })
  put(-0.14, 1.76, 0.35, 0.09, 0.11, 0.06, '#0f172a')
  put(0.14, 1.76, 0.35, 0.09, 0.11, 0.06, '#0f172a')
  // 农夫帽 + 乐高凸点
  put(0, 2.04, 0, 1.24, 0.14, 1.24, hat, { emissive: glow })
  put(0, 2.18, 0, 0.74, 0.3, 0.74, hat, { studs: true, studStep: 0.7, emissive: glow })
  put(0, 2.16, 0, 0.78, 0.1, 0.78, shirt)

  // 忙碌头顶发光工作状态气泡
  if (opts.busy) {
    const bob = Math.sin(opts.time * 6) * 0.12
    put(0.55, 2.7 + bob, 0, 0.78, 0.44, 0.22, '#1e293b', { emissive: 0.2 })
    put(0.35, 2.84 + bob, 0.12, 0.12, 0.12, 0.06, PALETTE.activeCyan, { emissive: 0.95 })
    put(0.55, 2.84 + bob, 0.12, 0.12, 0.12, 0.06, PALETTE.activeCyan, { emissive: 0.95 })
    put(0.75, 2.84 + bob, 0.12, 0.12, 0.12, 0.06, PALETTE.activeCyan, { emissive: 0.95 })
  }
}

/** 搭建夜间发光主控乐高谷仓 + 旋转灯塔风车 */
function buildLegoBarn(batch: LegoBatch, cx: number, cz: number, time: number, hovered: boolean) {
  const glow = hovered ? 0.18 : 0
  // 石砖地基
  batch.brick(cx, 0, cz, 7.2, 0.45, 5.4, PALETTE.legoDarkGray, { studs: true, studStep: 1.0 })
  // 主红砖墙
  batch.brick(cx, 0.45, cz, 6.4, 3.1, 4.6, PALETTE.legoRed, { emissive: glow })
  // 四角白柱
  for (const dx of [-3.1, 3.1]) {
    for (const dz of [-2.2, 2.2]) {
      batch.brick(cx + dx, 0.45, cz + dz, 0.4, 3.15, 0.4, PALETTE.legoWhite)
    }
  }
  // 谷仓双开木门 + 门廊暖灯
  batch.brick(cx, 0.45, cz + 2.32, 2.2, 2.15, 0.18, PALETTE.legoBrown)
  batch.brick(cx, 2.55, cz + 2.34, 2.4, 0.2, 0.2, PALETTE.legoWhite)
  batch.brick(cx - 1.1, 0.45, cz + 2.34, 0.18, 2.15, 0.18, PALETTE.legoWhite)
  batch.brick(cx + 1.1, 0.45, cz + 2.34, 0.18, 2.15, 0.18, PALETTE.legoWhite)
  batch.brick(cx, 2.85, cz + 2.42, 0.55, 0.35, 0.28, PALETTE.lampWarm, { emissive: 1.0 })

  // 谷仓左右发光暖窗（夜间温馨焦点）
  for (const wx of [-2.05, 2.05]) {
    batch.brick(cx + wx, 1.55, cz + 2.32, 0.96, 0.96, 0.16, PALETTE.legoWhite)
    batch.brick(cx + wx, 1.67, cz + 2.36, 0.68, 0.68, 0.14, PALETTE.windowAmber, { emissive: 0.95 })
  }

  // 阶梯式深红人字屋顶
  batch.brick(cx, 3.55, cz, 7.0, 0.48, 5.2, PALETTE.legoDarkRed, { studs: true, studStep: 1.0 })
  batch.brick(cx, 4.03, cz, 5.9, 0.5, 4.1, '#8c1d18', { studs: true, studStep: 1.0 })
  batch.brick(cx, 4.53, cz, 4.6, 0.5, 3.0, PALETTE.legoRed, { studs: true, studStep: 1.0 })
  batch.brick(cx, 5.03, cz, 3.3, 0.46, 2.0, PALETTE.legoDarkRed, { studs: true, studStep: 1.0 })
  batch.brick(cx, 5.49, cz, 3.4, 0.26, 0.72, PALETTE.legoWhite, { studs: true, studStep: 0.85 })

  // 右侧乐高灯塔风车
  const tx = cx + 3.9
  const tz = cz - 0.8
  batch.brick(tx, 0, tz, 2.0, 0.45, 2.0, PALETTE.legoDarkGray, { studs: true, studStep: 1.0 })
  batch.brick(tx, 0.45, tz, 1.6, 5.2, 1.6, PALETTE.legoWhite)
  // 灯塔中段发光条纹
  batch.brick(tx, 3.1, tz, 1.66, 0.55, 1.66, PALETTE.windowAmber, { emissive: 0.85 })
  batch.brick(tx, 5.65, tz, 1.85, 0.42, 1.85, PALETTE.legoRed, { studs: true, studStep: 0.9 })
  batch.cylinder(tx, 6.07, tz, 0.34, 0.95, PALETTE.lampWarm, { emissive: 1.0 })
  const spin = time * 1.4
  batch.brick(tx, 6.65, tz, 3.6, 0.2, 0.48, PALETTE.legoYellow, { rotY: spin, emissive: 0.35 })
  batch.brick(tx, 6.65, tz, 0.48, 0.2, 3.6, PALETTE.legoYellow, { rotY: spin, emissive: 0.35 })
  batch.cylinder(tx, 6.85, tz, 0.3, 0.26, PALETTE.legoRed)

  // 谷仓门廊与风车灯塔投射真实暖光
  batch.light(cx, 3.6, cz + 3.8, PALETTE.windowAmber, 22, 1.75)
  batch.light(tx, 7.0, tz, PALETTE.lampWarm, 24, 1.45)
}

/** 搭建「+ 孵化新小人」发光基座 */
function buildSpawnPad(batch: LegoBatch, cx: number, cz: number, hovered: boolean, time: number) {
  const pulse = 0.55 + Math.sin(time * 3.2) * 0.25
  batch.brick(cx, 0, cz, 2.8, 0.22, 2.8, PALETTE.legoDarkGray, { studs: true, studStep: 0.92 })
  batch.brick(cx, 0.22, cz, 2.2, 0.12, 2.2, PALETTE.activeCyan, {
    alpha: 0.55,
    emissive: hovered ? 0.95 : pulse,
  })
  // 发光十字
  batch.brick(cx, 0.34, cz, 1.25, 0.16, 0.32, '#e0f2fe', { emissive: hovered ? 1.0 : 0.7 })
  batch.brick(cx, 0.34, cz, 0.32, 0.16, 1.25, '#e0f2fe', { emissive: hovered ? 1.0 : 0.7 })
}

/** 搭建 1 口夜间发光乐高石砖水井（#性能测试） */
function buildLegoWell(
  batch: LegoBatch,
  cx: number,
  cz: number,
  opts: {
    passed: boolean | null
    running: boolean
    hovered: boolean
    selected: boolean
    time: number
    castLight: boolean
  },
) {
  const alarm = opts.passed === false
  const waterHex = alarm ? PALETTE.alertCrimson : PALETTE.activeCyan
  const roofHex = alarm ? PALETTE.legoDarkRed : '#7c441e'
  const glow = opts.hovered ? 0.24 : 0

  if (opts.selected || opts.hovered) {
    batch.brick(cx, 0.02, cz, 3.4, 0.12, 3.4, opts.selected ? PALETTE.ripeGold : PALETTE.activeCyan, {
      alpha: 0.7,
      emissive: 0.85,
    })
  }

  batch.brick(cx, 0, cz, 2.9, 0.26, 2.9, PALETTE.legoDarkGray, { studs: true, studStep: 0.95 })
  batch.brick(cx, 0.26, cz - 0.92, 2.4, 1.0, 0.44, '#4e5868', { studs: true, studStep: 0.78, emissive: glow })
  batch.brick(cx, 0.26, cz + 0.92, 2.4, 1.0, 0.44, '#4e5868', { studs: true, studStep: 0.78, emissive: glow })
  batch.brick(cx - 0.92, 0.26, cz, 0.44, 1.0, 1.4, '#5a6578', { studs: true, studStep: 0.7, emissive: glow })
  batch.brick(cx + 0.92, 0.26, cz, 0.44, 1.0, 1.4, '#5a6578', { studs: true, studStep: 0.7, emissive: glow })

  // 发光水面（夜间亮青 / 告警红）
  const waveY = 0.82 + Math.sin(opts.time * (opts.running ? 9 : 2.6) + cx) * 0.06
  batch.brick(cx, waveY, cz, 1.45, 0.28, 1.45, waterHex, {
    alpha: 0.86,
    emissive: alarm ? 1.0 : opts.running ? 0.95 : 0.65,
  })

  // 木柱 + 横梁 + 悬吊木桶
  batch.brick(cx - 1.0, 1.26, cz, 0.26, 1.5, 0.26, PALETTE.legoDarkBrown)
  batch.brick(cx + 1.0, 1.26, cz, 0.26, 1.5, 0.26, PALETTE.legoDarkBrown)
  batch.brick(cx, 2.36, cz, 2.0, 0.18, 0.18, PALETTE.legoBrown)
  const bucketY = opts.running ? 1.5 + Math.sin(opts.time * 10) * 0.28 : 1.62
  batch.cylinder(cx, bucketY, cz, 0.26, 0.44, '#854d0e')

  // 井棚屋顶 + 顶灯
  batch.brick(cx, 2.66, cz, 2.8, 0.34, 2.3, roofHex, { studs: true, studStep: 0.88, emissive: glow })
  batch.brick(cx, 3.0, cz, 1.9, 0.32, 1.5, roofHex, { studs: true, studStep: 0.88, emissive: glow })
  batch.brick(cx, 3.32, cz, 0.85, 0.26, 0.65, alarm ? PALETTE.alertCrimson : PALETTE.lampWarm, {
    emissive: alarm ? 1.0 : 0.7,
  })

  if (opts.castLight) {
    batch.light(cx, 2.0, cz, waterHex, 15, alarm ? 1.6 : 1.15)
  }

  if (opts.running) {
    for (let i = 0; i < 6; i++) {
      const phase = (opts.time * 2.4 + i / 6) % 1
      const angle = i * 1.05 + opts.time * 2
      const r = 0.24 + phase * 0.85
      const py = 1.2 + phase * 1.8 - phase * phase * 1.2
      batch.brick(cx + Math.cos(angle) * r, py, cz + Math.sin(angle) * r, 0.24, 0.24, 0.24, '#7dd3fc', {
        emissive: 1.0,
      })
    }
  }
}

/** 搭建「+ 挖新水井」空基座 */
function buildEmptyWellPad(batch: LegoBatch, cx: number, cz: number, hovered: boolean) {
  batch.brick(cx, 0, cz, 2.7, 0.22, 2.7, hovered ? '#334155' : '#263040', {
    studs: true,
    studStep: 0.9,
    emissive: hovered ? 0.2 : 0,
  })
  batch.brick(cx, 0.26, cz, 1.25, 0.16, 0.32, PALETTE.activeCyan, { emissive: hovered ? 1.0 : 0.45 })
  batch.brick(cx, 0.26, cz, 0.32, 0.16, 1.25, PALETTE.activeCyan, { emissive: hovered ? 1.0 : 0.45 })
}

/** 搭建夜间乐高农具工坊 */
function buildLegoToolShed(batch: LegoBatch, cx: number, cz: number, count: number, hovered: boolean) {
  const glow = hovered ? 0.2 : 0
  batch.brick(cx, 0, cz, 3.6, 0.26, 2.8, PALETTE.legoDarkGray, { studs: true, studStep: 0.9 })
  batch.brick(cx, 0.26, cz - 1.05, 3.1, 2.1, 0.36, PALETTE.legoBrown, { emissive: glow })
  batch.brick(cx - 1.35, 0.26, cz + 0.92, 0.34, 2.1, 0.34, PALETTE.legoDarkBrown, { emissive: glow })
  batch.brick(cx + 1.35, 0.26, cz + 0.92, 0.34, 2.1, 0.34, PALETTE.legoDarkBrown, { emissive: glow })
  batch.brick(cx, 2.36, cz, 3.6, 0.36, 2.9, '#b5861a', { studs: true, studStep: 0.9, emissive: glow })
  batch.brick(cx, 2.72, cz - 0.25, 3.1, 0.3, 1.8, '#8f6712', { studs: true, studStep: 0.9 })
  // 棚下暖灯
  batch.brick(cx, 2.12, cz + 0.85, 0.9, 0.16, 0.24, PALETTE.lampWarm, { emissive: 0.95 })

  // 展示台 + 发光插件砖
  batch.brick(cx, 0.26, cz + 0.2, 2.4, 0.68, 0.9, PALETTE.legoDarkBrown, { studs: true, studStep: 0.78 })
  const toolPalette = [PALETTE.alertCrimson, PALETTE.activeCyan, PALETTE.doneEmerald, '#a855f7', PALETTE.ripeGold]
  const shown = Math.max(2, Math.min(5, count))
  for (let i = 0; i < shown; i++) {
    const lx = cx - 0.88 + i * 0.44
    batch.brick(lx, 0.96, cz + 0.22, 0.32, 0.46, 0.32, toolPalette[i % toolPalette.length]!, {
      studs: true,
      studStep: 0.32,
      emissive: 0.6,
    })
  }
}

/**
 * 搭建夜间 #Issue 乐高建筑（随阶段真实向上叠砖，完工点亮暖窗高楼！）
 */
function buildLegoIssueBuilding(
  batch: LegoBatch,
  cx: number,
  y: number,
  cz: number,
  stage: FarmItem['stage'],
  progress: number,
  time: number,
) {
  if (stage === 'todo') {
    // 种子/蓝图地基：发光青色蓝图底板 + 四角定位柱 + 嫩绿小苗
    batch.brick(cx, y, cz, 2.2, 0.14, 2.2, '#1e3a5f', { studs: true, studStep: 0.72 })
    batch.brick(cx, y + 0.14, cz, 1.8, 0.08, 1.8, PALETTE.activeCyan, { alpha: 0.45, emissive: 0.55 })
    for (const dx of [-0.9, 0.9]) {
      for (const dz of [-0.9, 0.9]) {
        batch.brick(cx + dx, y + 0.14, cz + dz, 0.28, 0.38, 0.28, PALETTE.legoYellow, { emissive: 0.25 })
      }
    }
    const sway = Math.sin(time * 2.4 + cx) * 0.1
    batch.brick(cx, y + 0.2, cz, 0.36, 0.55, 0.36, PALETTE.doneEmerald, { emissive: 0.35 })
    batch.brick(cx - 0.36, y + 0.62, cz, 0.5, 0.2, 0.34, '#6ee7b7', { rotY: sway, emissive: 0.3 })
    batch.brick(cx + 0.36, y + 0.7, cz, 0.5, 0.2, 0.34, '#6ee7b7', { rotY: -sway, emissive: 0.3 })
    return
  }

  if (stage === 'active') {
    // 生长中/施工中：按进度叠起 1-2 层乐高砖墙 + 黄色迷你施工吊臂 + 暖白工地灯
    const wallH = 1.05 + Math.min(1, Math.max(0.2, progress)) * 0.9
    batch.brick(cx, y, cz, 2.25, 0.22, 2.25, PALETTE.legoDarkGray, { studs: true, studStep: 0.75 })
    batch.brick(cx, y + 0.22, cz - 0.76, 2.0, wallH, 0.42, PALETTE.legoTan, { studs: true, studStep: 0.66 })
    batch.brick(cx - 0.78, y + 0.22, cz, 0.42, wallH * 0.85, 1.12, PALETTE.legoTan, { studs: true, studStep: 0.56 })
    batch.brick(cx + 0.78, y + 0.22, cz, 0.42, wallH * 0.7, 1.12, PALETTE.legoBlue, { studs: true, studStep: 0.56 })
    // 内部施工暖灯
    batch.brick(cx, y + 0.36, cz + 0.1, 0.65, 0.45, 0.65, PALETTE.windowAmber, { emissive: 0.75 })
    // 黄色乐高小吊机
    const craneRot = Math.sin(time * 1.1 + cx) * 0.45
    batch.brick(cx + 0.78, y + 0.22 + wallH * 0.7, cz + 0.55, 0.28, 1.15, 0.28, PALETTE.legoYellow)
    batch.brick(cx + 0.4, y + 1.3 + wallH * 0.7, cz + 0.55, 1.45, 0.22, 0.24, PALETTE.legoYellow, {
      rotY: craneRot,
      emissive: 0.2,
    })
    return
  }

  if (stage === 'verifying') {
    // 待验收：已封顶乐高工坊 + 顶部悬浮青色质检晶核
    batch.brick(cx, y, cz, 2.35, 0.22, 2.35, PALETTE.legoDarkGray, { studs: true, studStep: 0.78 })
    batch.brick(cx, y + 0.22, cz, 2.05, 1.65, 1.95, PALETTE.legoBlue)
    batch.brick(cx, y + 0.75, cz + 1.0, 0.95, 0.68, 0.14, PALETTE.activeCyan, { emissive: 0.9 })
    batch.brick(cx, y + 1.87, cz, 2.35, 0.34, 2.2, '#1d4ed8', { studs: true, studStep: 0.78 })
    batch.brick(cx, y + 2.21, cz, 1.5, 0.3, 1.4, '#2563eb', { studs: true, studStep: 0.72 })
    // 旋转青色验收水滴/晶核
    const dropY = y + 2.95 + Math.sin(time * 4.2 + cx) * 0.16
    batch.brick(cx, dropY, cz, 0.56, 0.56, 0.56, PALETTE.activeCyan, {
      rotY: time * 1.8,
      emissive: 1.0,
    })
    return
  }

  // done（已成熟）：通体点亮暖金窗光的乐高地标塔楼 + 浮动金星
  batch.brick(cx, y, cz, 2.45, 0.24, 2.45, PALETTE.legoDarkGray, { studs: true, studStep: 0.8 })
  batch.brick(cx, y + 0.24, cz, 2.15, 2.35, 2.15, '#2b3c54')
  // 双层暖光大窗（四面通透感）
  for (const wy of [0.68, 1.62]) {
    batch.brick(cx, y + wy, cz + 1.1, 1.38, 0.58, 0.14, PALETTE.windowAmber, { emissive: 0.95 })
    batch.brick(cx, y + wy, cz - 1.1, 1.38, 0.58, 0.14, PALETTE.windowAmber, { emissive: 0.95 })
    batch.brick(cx + 1.1, y + wy, cz, 0.14, 0.58, 1.38, PALETTE.windowAmber, { emissive: 0.95 })
    batch.brick(cx - 1.1, y + wy, cz, 0.14, 0.58, 1.38, PALETTE.windowAmber, { emissive: 0.95 })
  }
  // 阶梯金顶
  batch.brick(cx, y + 2.59, cz, 2.4, 0.32, 2.4, PALETTE.legoYellow, { studs: true, studStep: 0.8, emissive: 0.25 })
  batch.brick(cx, y + 2.91, cz, 1.55, 0.34, 1.55, PALETTE.ripeGold, { studs: true, studStep: 0.76, emissive: 0.4 })
  // 悬浮旋转金星
  batch.brick(cx, y + 3.65 + Math.sin(time * 3.8 + cx) * 0.14, cz, 0.44, 0.44, 0.44, '#fef08a', {
    rotY: time * 2.0,
    emissive: 1.0,
  })
}

/** 搭建夜间 3D 乐高机械甲虫（#BUG） */
function buildLegoBug(
  batch: LegoBatch,
  cx: number,
  y: number,
  cz: number,
  opts: { severity?: string; fused: boolean; stage: FarmItem['stage']; time: number; castLight: boolean },
) {
  if (opts.stage === 'done') {
    // 已消灭：沉静的翡翠乐高纪念晶柱
    const bob = Math.sin(opts.time * 3.2 + cx) * 0.12
    batch.brick(cx, y, cz, 1.5, 0.28, 1.5, PALETTE.legoDarkGray, { studs: true, studStep: 0.72 })
    const sy = y + 0.65 + bob
    batch.brick(cx, sy, cz, 1.0, 0.34, 0.42, PALETTE.doneEmerald, { rotY: opts.time * 1.2, emissive: 0.75 })
    batch.brick(cx, sy, cz, 0.42, 0.34, 1.0, PALETTE.doneEmerald, { rotY: opts.time * 1.2, emissive: 0.75 })
    batch.brick(cx, sy + 0.38, cz, 0.42, 0.42, 0.42, PALETTE.lampWarm, { rotY: -opts.time * 1.5, emissive: 0.85 })
    return
  }

  const isP0 = opts.severity === 'P0' || opts.fused
  const shell = isP0 ? '#c81e3a' : opts.severity === 'P1' ? '#d96416' : '#c79a1a'
  const dark = '#161b26'
  const shakeX = opts.fused ? Math.sin(opts.time * 26) * 0.11 : Math.sin(opts.time * 2.6 + cx) * 0.06
  const rot = Math.sin(opts.time * 2.0 + cz) * 0.24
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
    batch.brick(bx + lx * cos + lz * sin, y + ly, cz - lx * sin + lz * cos, w, h, d, color, {
      rotY: rot,
      studs: bOpts?.studs,
      studStep: bOpts?.studStep,
      emissive: bOpts?.emissive,
    })
  }

  const legWiggle = Math.sin(opts.time * 9 + cx) * 0.06
  for (const lz of [-0.46, 0, 0.46]) {
    put(-0.88, 0.04 + (lz === 0 ? legWiggle : -legWiggle), lz, 0.44, 0.22, 0.2, dark)
    put(0.88, 0.04 + (lz === 0 ? -legWiggle : legWiggle), lz, 0.44, 0.22, 0.2, dark)
  }

  put(0, 0.16, 0, 1.44, 0.5, 1.5, shell, { studs: true, studStep: 0.72, emissive: isP0 ? 0.22 : 0.08 })
  put(0, 0.66, -0.04, 1.1, 0.36, 1.12, shell, { studs: true, studStep: 0.55, emissive: isP0 ? 0.22 : 0.08 })
  put(-0.32, 1.02, -0.26, 0.24, 0.12, 0.24, dark)
  put(0.32, 1.02, 0.22, 0.24, 0.12, 0.24, dark)
  put(0, 1.02, -0.04, 0.14, 0.12, 1.06, dark)

  // 黑头 + 夜间发光眼
  put(0, 0.24, 0.88, 0.86, 0.54, 0.54, dark)
  const eyeColor = isP0 ? PALETTE.alertCrimson : PALETTE.lampWarm
  put(-0.22, 0.48, 1.16, 0.22, 0.22, 0.08, eyeColor, { emissive: 0.95 })
  put(0.22, 0.48, 1.16, 0.22, 0.22, 0.08, eyeColor, { emissive: 0.95 })
  put(-0.32, 0.76, 1.06, 0.12, 0.38, 0.12, dark)
  put(0.32, 0.76, 1.06, 0.12, 0.38, 0.12, dark)

  if (opts.stage === 'verifying') {
    batch.brick(bx + 0.68, y + 1.45 + Math.sin(opts.time * 4) * 0.12, cz, 0.46, 0.46, 0.46, PALETTE.activeCyan, {
      rotY: opts.time * 2,
      emissive: 0.95,
    })
  }

  // P0 或熔断：脉冲红色警灯 + 真实红色点光源
  if (isP0) {
    const flash = 0.55 + Math.max(0, Math.sin(opts.time * (opts.fused ? 12 : 5))) * 0.55
    batch.cylinder(bx, y + 1.16, cz, 0.26, 0.52, PALETTE.alertCrimson, { emissive: flash })
    batch.cylinder(bx, y + 1.68, cz, 0.14, 0.2, '#ffe4e6', { emissive: flash })
    if (opts.castLight) {
      batch.light(bx, y + 2.0, cz, PALETTE.alertCrimson, 14, opts.fused ? 1.8 : 1.1)
    }
  }
}

/** 搭建夜间暗松乐高树 */
function buildLegoTree(batch: LegoBatch, cx: number, cz: number, tall = false) {
  const trunkH = tall ? 2.1 : 1.5
  batch.brick(cx, 0, cz, 0.85, trunkH, 0.85, PALETTE.legoDarkBrown)
  const y0 = trunkH
  batch.brick(cx, y0, cz, 2.7, 0.66, 2.7, '#153829', { studs: true, studStep: 0.9 })
  batch.brick(cx, y0 + 0.66, cz, 2.05, 0.64, 2.05, '#1d4c37', { studs: true, studStep: 0.9 })
  batch.brick(cx, y0 + 1.3, cz, 1.3, 0.58, 1.3, '#266146', { studs: true, studStep: 0.65 })
  if (tall) {
    batch.brick(cx, y0 + 1.88, cz, 0.68, 0.48, 0.68, '#307857', { studs: true, studStep: 0.68 })
  }
}

/** 搭建东北午夜港湾池塘与发光浮标小黄鸭 */
function buildLegoHarborPond(batch: LegoBatch, cx: number, cz: number, time: number) {
  batch.brick(cx, 0, cz, 7.6, 0.24, 5.4, PALETTE.legoDarkGray, { studs: true, studStep: 1.25 })
  batch.brick(cx, 0.14, cz, 6.6, 0.24, 4.4, PALETTE.nightWater, { alpha: 0.82, emissive: 0.22 })
  batch.brick(cx - 1.7, 0.38, cz + 0.85, 1.0, 0.12, 1.0, '#1f5c3e', { studs: true, studStep: 0.5 })
  batch.brick(cx - 1.7, 0.5, cz + 0.85, 0.36, 0.24, 0.36, '#f472b6', { emissive: 0.65 })

  const dy = 0.38 + Math.sin(time * 2.6) * 0.06
  const rot = Math.sin(time * 0.85) * 0.45 - 0.6
  const dx = cx + 1.1
  const dz = cz - 0.35
  batch.brick(dx, dy, dz, 0.78, 0.4, 0.98, PALETTE.legoYellow, { rotY: rot, studs: true, studStep: 0.48 })
  batch.brick(dx, dy + 0.4, dz + 0.22, 0.54, 0.44, 0.54, PALETTE.legoYellow, { rotY: rot, studs: true, studStep: 0.48 })
  batch.brick(dx + Math.sin(rot) * 0.46, dy + 0.48, dz + Math.cos(rot) * 0.46, 0.34, 0.16, 0.28, PALETTE.warnOrange, {
    rotY: rot,
  })
}

/** 搭建夜间微光云层 */
function buildNightCloud(batch: LegoBatch, baseX: number, y: number, z: number, time: number, speed: number) {
  const x = ((baseX + time * speed + 56) % 112) - 56
  batch.brick(x, y, z, 4.8, 0.55, 2.4, '#24324a', { alpha: 0.52, emissive: 0.08 })
  batch.brick(x - 0.6, y + 0.55, z, 2.8, 0.52, 1.9, '#2c3d59', { alpha: 0.52, emissive: 0.08 })
  batch.brick(x + 1.1, y + 0.42, z + 0.2, 2.0, 0.44, 1.5, '#334866', { alpha: 0.52, emissive: 0.08 })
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

/** 每帧构建完整夜间多街区 3D 乐高大沙盘 */
export function buildLegoFarmScene(batch: LegoBatch, opts: BuildSceneOptions): SceneBuildResult {
  batch.clear()
  const labels: SceneLabel[] = []
  const anchorMap = new Map<string, Vec3>()
  const minimapDots: MinimapDot[] = []

  const { state, hoveredId, selectedPath, busyKey, time } = opts

  // 按稳定顺序保留 Bug 与 Issue 各自独立街区的坑位（不再混排乱跳）
  const bugItems = [...state.bugs]
  const issueItems = [...state.issues]
  const perfItems = [...state.perfs]

  // 西翼：故障隔离红区网格（4 列，最少 4 行 = 16 块，超出自动扩展）
  const bugCols = 4
  const bugRows = Math.max(4, Math.ceil((bugItems.length + 2) / bugCols))
  const bugSlots = bugCols * bugRows

  // 中东翼：建设街区网格（6 列，最少 4 行 = 24 块，超出自动扩展）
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

  // 街区中心坐标（中间留 7 单位中央发光大道）
  const bugStartX = -4.5 - bugGridW + plotSize * 0.5
  const issueStartX = 4.5 + plotSize * 0.5
  const districtStartZ = 1.5

  const bugCenterX = bugStartX + (bugGridW - plotSize) * 0.5
  const issueCenterX = issueStartX + (issueGridW - plotSize) * 0.5
  const districtCenterZ = districtStartZ + (districtDepth - plotSize) * 0.5

  // 岛屿大边界（约 112 × 78 起步，随记录增长自动扩容）
  const islandMinX = Math.min(-46, bugStartX - plotSize * 0.5 - 10)
  const islandMaxX = Math.max(54, issueStartX + issueGridW - plotSize * 0.5 + 10)
  const islandMinZ = -34
  const islandMaxZ = Math.max(34, districtStartZ + districtDepth + 9.5)
  const islandW = islandMaxX - islandMinX
  const islandD = islandMaxZ - islandMinZ
  const islandCX = (islandMinX + islandMaxX) * 0.5
  const islandCZ = (islandMinZ + islandMaxZ) * 0.5

  // 1. 超大浮空夜间乐高岛屿基座
  batch.brick(islandCX, -4.6, islandCZ, islandW - 6.0, 1.0, islandD - 6.0, PALETTE.cliffDeep)
  batch.brick(islandCX, -3.55, islandCZ, islandW - 3.6, 1.05, islandD - 3.6, PALETTE.cliffMid)
  batch.brick(islandCX, -2.35, islandCZ, islandW - 1.8, 1.0, islandD - 1.8, PALETTE.soilDeep)
  batch.brick(islandCX, -1.25, islandCZ, islandW - 0.6, 0.9, islandD - 0.6, PALETTE.soilMid)
  batch.brick(islandCX, -0.38, islandCZ, islandW, 0.38, islandD, PALETTE.grassBase, {
    studs: true,
    studStep: 2.2,
    studColor: PALETTE.grassStud,
  })

  // 2. 十字夜间石砖大道（连接 调度广场 / 压测港 / 故障红区 / 建设街区）
  batch.brick(0, 0.0, -7.5, islandW - 16, 0.14, 3.6, PALETTE.roadStone, { studs: true, studStep: 1.8 })
  batch.brick(0, 0.0, districtCenterZ - 1.5, 4.2, 0.14, districtDepth + 12, PALETTE.roadStone, {
    studs: true,
    studStep: 1.8,
  })
  // 道路中央微光导向条
  batch.brick(0, 0.15, -7.5, islandW - 22, 0.06, 0.28, PALETTE.lampWarm, { emissive: 0.42 })
  batch.brick(0, 0.15, districtCenterZ - 1.5, 0.28, 0.06, districtDepth + 6, PALETTE.activeCyan, { emissive: 0.35 })

  // 3. 中央调度广场（北中区）
  const plazaX = -10
  const plazaZ = -21
  batch.brick(plazaX + 2, 0.0, plazaZ + 2, 30, 0.16, 17, PALETTE.plazaTile, { studs: true, studStep: 2.0 })

  const barnX = plazaX - 6
  const barnZ = plazaZ - 1.5
  const barnId = 'barn'
  buildLegoBarn(batch, barnX, barnZ, time, hoveredId === barnId)
  const barnAnchor: Vec3 = [barnX, 7.2, barnZ]
  anchorMap.set(barnId, barnAnchor)
  batch.addHitBox({
    id: barnId,
    kind: 'barn',
    min: [barnX - 3.7, 0, barnZ - 2.9],
    max: [barnX + 5.0, 7.2, barnZ + 2.9],
    anchor: barnAnchor,
  })
  minimapDots.push({ id: barnId, x: barnX, z: barnZ, color: PALETTE.lampWarm, kind: 'landmark' })

  // 农具工坊（调度广场东侧）
  const shedX = plazaX + 12.5
  const shedZ = plazaZ - 2.2
  const shedId = 'shed'
  buildLegoToolShed(batch, shedX, shedZ, state.config.toolPlugins.length, hoveredId === shedId)
  const shedAnchor: Vec3 = [shedX, 3.6, shedZ]
  anchorMap.set(shedId, shedAnchor)
  batch.addHitBox({
    id: shedId,
    kind: 'shed',
    min: [shedX - 1.9, 0, shedZ - 1.6],
    max: [shedX + 1.9, 3.2, shedZ + 1.6],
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
  minimapDots.push({ id: shedId, x: shedX, z: shedZ, color: '#eab308', kind: 'landmark' })

  // 「+ 孵化新小人」发光基座
  const spawnX = plazaX + 12.5
  const spawnZ = plazaZ + 5.4
  const spawnId = 'spawn-pad'
  buildSpawnPad(batch, spawnX, spawnZ, hoveredId === spawnId, time)
  const spawnAnchor: Vec3 = [spawnX, 1.5, spawnZ]
  anchorMap.set(spawnId, spawnAnchor)
  batch.addHitBox({
    id: spawnId,
    kind: 'spawn-pad',
    min: [spawnX - 1.5, 0, spawnZ - 1.5],
    max: [spawnX + 1.5, 1.2, spawnZ + 1.5],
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

  // 4. 能源压测港（东北石砖码头）
  const wellsStartX = 18
  const wellsStartZ = -26
  const wellGap = 4.9
  const wellCols = 4
  const wellRows = Math.max(2, Math.ceil((perfItems.length + 1) / wellCols))
  const wellPierW = wellCols * wellGap + 3.2
  const wellPierD = wellRows * wellGap + 3.2
  const wellPierCX = wellsStartX + ((wellCols - 1) * wellGap) * 0.5
  const wellPierCZ = wellsStartZ + ((wellRows - 1) * wellGap) * 0.5
  batch.brick(wellPierCX, 0.0, wellPierCZ, wellPierW, 0.18, wellPierD, PALETTE.harborPier, {
    studs: true,
    studStep: 1.8,
  })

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
    const castLight = (alarm || running || idx === 0) && wellLightsUsed < 3
    if (castLight) wellLightsUsed++
    buildLegoWell(batch, wx, wz, {
      passed: snap?.passed ?? null,
      running,
      hovered: hoveredId === wid,
      selected: selectedPath === well.path,
      time,
      castLight,
    })
    const wAnchor: Vec3 = [wx, 4.0, wz]
    anchorMap.set(well.path, wAnchor)
    anchorMap.set(wid, wAnchor)
    batch.addHitBox({
      id: wid,
      kind: 'well',
      min: [wx - 1.6, 0, wz - 1.6],
      max: [wx + 1.6, 3.8, wz + 1.6],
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
      color: alarm ? PALETTE.alertCrimson : PALETTE.activeCyan,
      kind: 'well',
      pulse: alarm || running,
    })
  })

  const addWellIdx = perfItems.length
  const addWx = wellsStartX + (addWellIdx % wellCols) * wellGap
  const addWz = wellsStartZ + Math.floor(addWellIdx / wellCols) * wellGap
  const addWellId = 'empty-well'
  buildEmptyWellPad(batch, addWx, addWz, hoveredId === addWellId)
  const addWellAnchor: Vec3 = [addWx, 1.3, addWz]
  anchorMap.set(addWellId, addWellAnchor)
  batch.addHitBox({
    id: addWellId,
    kind: 'empty-well',
    min: [addWx - 1.45, 0, addWz - 1.45],
    max: [addWx + 1.45, 1.1, addWz + 1.45],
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

  // 5. 西翼：故障隔离红区（#BUG 专属阵地）
  const bugPadW = bugGridW + 4.4
  const bugPadD = bugRows * pitch - plotGap + 4.4
  const bugPadCZ = districtStartZ + (bugRows * pitch - plotGap - plotSize) * 0.5
  batch.brick(bugCenterX, 0.0, bugPadCZ, bugPadW, 0.16, bugPadD, PALETTE.bugDistrictPad, {
    studs: true,
    studStep: 2.0,
  })
  // 红区警示边界条
  batch.brick(bugCenterX, 0.17, bugPadCZ - bugPadD * 0.5 + 0.25, bugPadW, 0.08, 0.36, PALETTE.alertCrimson, {
    emissive: 0.45,
  })
  batch.brick(bugCenterX, 0.17, bugPadCZ + bugPadD * 0.5 - 0.25, bugPadW, 0.08, 0.36, PALETTE.alertCrimson, {
    emissive: 0.35,
  })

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
          ? PALETTE.alertCrimson
          : isSelected
            ? PALETTE.doneEmerald
            : isBusy
              ? PALETTE.activeCyan
              : PALETTE.lampWarm
        batch.brick(px, 0.16, pz, plotSize + 0.38, 0.12, plotSize + 0.38, rimColor, {
          alpha: isSelected || isHovered ? 0.85 : 0.55,
          emissive: 0.85,
        })
      }

      const soilColor = item.fused ? '#471d24' : isVerify ? '#2b3342' : '#332427'
      const liftY = isHovered ? 0.1 : 0
      batch.brick(px, 0.16 + liftY, pz, plotSize, 0.32, plotSize, soilColor, {
        studs: true,
        studStep: 0.9,
        emissive: isHovered ? 0.12 : 0,
      })

      const topY = 0.48 + liftY
      const castLight = isP0 && !isRipe && bugLightsUsed < 4
      if (castLight) bugLightsUsed++
      buildLegoBug(batch, px, topY, pz, {
        severity: item.severity,
        fused: item.fused,
        stage: item.stage,
        time,
        castLight,
      })

      if (isBusy) {
        buildLegoMinifig(batch, px + 1.25, topY, pz + 0.9, {
          role: isVerify ? 'verifier' : 'fixer',
          bound: true,
          busy: true,
          time: time + i * 0.7,
          scale: 0.72,
          facing: -Math.PI * 0.75,
        })
      }

      const pAnchor: Vec3 = [px, topY + 2.5, pz]
      anchorMap.set(item.path, pAnchor)
      anchorMap.set(pid, pAnchor)
      batch.addHitBox({
        id: pid,
        kind: 'plot',
        min: [px - plotSize * 0.52, 0, pz - plotSize * 0.52],
        max: [px + plotSize * 0.52, 2.8, pz + plotSize * 0.52],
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
        priority: item.fused || item.severity === 'P0' || isBusy ? 'high' : 'normal',
      })
      minimapDots.push({
        id: item.path,
        x: px,
        z: pz,
        color: isRipe ? PALETTE.doneEmerald : isP0 ? PALETTE.alertCrimson : PALETTE.warnOrange,
        kind: 'bug',
        pulse: item.fused || isBusy || (isP0 && !isRipe),
      })
    } else {
      const eid = `empty-bug:${i}`
      const isHovered = hoveredId === eid
      const liftY = isHovered ? 0.08 : 0
      batch.brick(px, 0.16 + liftY, pz, plotSize - 0.18, 0.2, plotSize - 0.18, '#2d2329', {
        studs: true,
        studStep: 0.86,
        emissive: isHovered ? 0.16 : 0,
      })
      batch.brick(px, 0.38 + liftY, pz, 1.05, 0.12, 0.26, PALETTE.alertCrimson, {
        emissive: isHovered ? 0.95 : 0.25,
      })
      batch.brick(px, 0.38 + liftY, pz, 0.26, 0.12, 1.05, PALETTE.alertCrimson, {
        emissive: isHovered ? 0.95 : 0.25,
      })
      const eAnchor: Vec3 = [px, 1.1, pz]
      anchorMap.set(eid, eAnchor)
      batch.addHitBox({
        id: eid,
        kind: 'empty-bug',
        min: [px - plotSize * 0.5, 0, pz - plotSize * 0.5],
        max: [px + plotSize * 0.5, 0.95, pz + plotSize * 0.5],
        anchor: eAnchor,
      })
    }
  }

  // 6. 中东翼：建设街区（#Issue 乐高建筑群）
  const issuePadW = issueGridW + 4.4
  const issuePadD = issueRows * pitch - plotGap + 4.4
  const issuePadCZ = districtStartZ + (issueRows * pitch - plotGap - plotSize) * 0.5
  batch.brick(issueCenterX, 0.0, issuePadCZ, issuePadW, 0.16, issuePadD, PALETTE.issueDistrictPad, {
    studs: true,
    studStep: 2.0,
  })
  batch.brick(issueCenterX, 0.17, issuePadCZ - issuePadD * 0.5 + 0.25, issuePadW, 0.08, 0.36, PALETTE.doneEmerald, {
    emissive: 0.4,
  })

  let towerLightsUsed = 0
  for (let i = 0; i < issueSlots; i++) {
    const col = i % issueCols
    const row = Math.floor(i / issueCols)
    const px = issueStartX + col * pitch
    const pz = districtStartZ + row * pitch
    const item = issueItems[i]

    if (item) {
      const pid = `plot:${item.path}`
      const isSelected = selectedPath === item.path
      const isHovered = hoveredId === pid
      const isBusy = item.busy || busyKey === item.path
      const isRipe = item.stage === 'done'
      const isVerify = item.stage === 'verifying'

      if (isSelected || isHovered || isRipe || isBusy) {
        const rimColor = isSelected
          ? PALETTE.doneEmerald
          : isBusy
            ? PALETTE.activeCyan
            : isHovered
              ? PALETTE.lampWarm
              : PALETTE.ripeGold
        batch.brick(px, 0.16, pz, plotSize + 0.38, 0.12, plotSize + 0.38, rimColor, {
          alpha: isSelected || isHovered ? 0.85 : 0.45,
          emissive: 0.78,
        })
      }

      const soilColor = isVerify ? '#263547' : isRipe ? '#2c3545' : '#2e2924'
      const liftY = isHovered ? 0.1 : 0
      batch.brick(px, 0.16 + liftY, pz, plotSize, 0.32, plotSize, soilColor, {
        studs: true,
        studStep: 0.9,
        emissive: isHovered ? 0.12 : 0,
      })

      const topY = 0.48 + liftY
      buildLegoIssueBuilding(batch, px, topY, pz, item.stage, item.progress, time)
      if (isRipe && towerLightsUsed < 2) {
        batch.light(px, topY + 2.6, pz, PALETTE.windowAmber, 14, 1.0)
        towerLightsUsed++
      }

      if (isBusy) {
        buildLegoMinifig(batch, px + 1.25, topY, pz + 0.9, {
          role: isVerify ? 'verifier' : 'fixer',
          bound: true,
          busy: true,
          time: time + i * 0.7,
          scale: 0.72,
          facing: -Math.PI * 0.75,
        })
      }

      const pAnchor: Vec3 = [px, topY + (isRipe ? 3.8 : 2.7), pz]
      anchorMap.set(item.path, pAnchor)
      anchorMap.set(pid, pAnchor)
      batch.addHitBox({
        id: pid,
        kind: 'plot',
        min: [px - plotSize * 0.52, 0, pz - plotSize * 0.52],
        max: [px + plotSize * 0.52, isRipe ? 4.1 : 3.0, pz + plotSize * 0.52],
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
        priority: isBusy || isVerify ? 'high' : 'normal',
      })
      minimapDots.push({
        id: item.path,
        x: px,
        z: pz,
        color: isRipe ? PALETTE.ripeGold : isVerify ? PALETTE.activeCyan : PALETTE.doneEmerald,
        kind: 'issue',
        pulse: isBusy,
      })
    } else {
      const eid = `empty-issue:${i}`
      const isHovered = hoveredId === eid
      const liftY = isHovered ? 0.08 : 0
      batch.brick(px, 0.16 + liftY, pz, plotSize - 0.18, 0.2, plotSize - 0.18, '#25313b', {
        studs: true,
        studStep: 0.86,
        emissive: isHovered ? 0.16 : 0,
      })
      batch.brick(px, 0.38 + liftY, pz, 1.05, 0.12, 0.26, PALETTE.doneEmerald, {
        emissive: isHovered ? 0.95 : 0.25,
      })
      batch.brick(px, 0.38 + liftY, pz, 0.26, 0.12, 1.05, PALETTE.doneEmerald, {
        emissive: isHovered ? 0.95 : 0.25,
      })
      const eAnchor: Vec3 = [px, 1.1, pz]
      anchorMap.set(eid, eAnchor)
      batch.addHitBox({
        id: eid,
        kind: 'empty-issue',
        min: [px - plotSize * 0.5, 0, pz - plotSize * 0.5],
        max: [px + plotSize * 0.5, 0.95, pz + plotSize * 0.5],
        anchor: eAnchor,
      })
    }
  }

  // 7. 乐高小人军团（空闲站中央调度广场，忙碌时沿大道/走到目标地块旁施工！）
  const activeTasks = state.runtime.activeTasks ?? []
  const farmerBaseXs = [plazaX - 9.2, plazaX - 4.4, plazaX + 0.4, plazaX + 5.2]
  const farmerBaseZ = plazaZ + 5.6
  ROLES.forEach((role, idx) => {
    const binding = state.config.farmers[role]
    const agent: FarmAgentSummary | undefined = state.agents.find((a) => a.id === binding.agentId)
    const activeTask = activeTasks.find((t) => t.role === role || (agent && t.agentId === agent.id))
    let fx = farmerBaseXs[idx]!
    let fz = farmerBaseZ
    let facing = 0

    if (activeTask && anchorMap.has(activeTask.path)) {
      const targetAnchor = anchorMap.get(activeTask.path)!
      fx = targetAnchor[0] - 1.6
      fz = targetAnchor[2] + 1.5
      facing = Math.PI * 0.25
    } else if (role === 'scout' && agent?.busy) {
      fx = Math.sin(time * 0.55) * 26
      fz = -7.5
      facing = Math.cos(time * 0.55) > 0 ? Math.PI * 0.5 : -Math.PI * 0.5
    }

    const fid = `farmer:${role}`
    buildLegoMinifig(batch, fx, 0.16, fz, {
      role,
      bound: Boolean(agent),
      busy: Boolean(agent?.busy || activeTask),
      time,
      facing,
      hovered: hoveredId === fid,
    })
    const fAnchor: Vec3 = [fx, 3.25, fz]
    anchorMap.set(fid, fAnchor)
    batch.addHitBox({
      id: fid,
      kind: 'farmer',
      min: [fx - 0.95, 0, fz - 0.95],
      max: [fx + 0.95, 3.0, fz + 0.95],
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
      priority: agent?.busy || activeTask ? 'high' : 'normal',
    })
    minimapDots.push({
      id: fid,
      x: fx,
      z: fz,
      color: agent?.busy || activeTask ? PALETTE.activeCyan : PALETTE.lampWarm,
      kind: 'farmer',
      pulse: Boolean(agent?.busy || activeTask),
    })
  })

  // 8. 夜间路灯阵列（点亮大道与四大街区交汇点）
  const lampSpots: Array<[number, number, string, boolean]> = [
    [0, -9.8, PALETTE.lampWarm, true],
    [-18, -9.8, PALETTE.lampWarm, true],
    [18, -9.8, PALETTE.lampWarm, true],
    [0, 6, PALETTE.lampWarm, true],
    [0, 20, PALETTE.lampWarm, false],
    [bugCenterX - bugPadW * 0.5 + 1.2, districtStartZ - 1.5, PALETTE.alertCrimson, false],
    [issueCenterX + issuePadW * 0.5 - 1.2, districtStartZ - 1.5, PALETTE.lampWarm, false],
    [wellPierCX - wellPierW * 0.5 + 1.0, wellPierCZ + wellPierD * 0.5 - 1.0, PALETTE.activeCyan, false],
  ]
  for (const [lx, lz, col, cast] of lampSpots) {
    buildLegoStreetLamp(batch, lx, lz, col, cast)
  }

  // 9. 外围夜间森林、发光萤火蘑菇、东南午夜港湾池塘与暗夜云层
  const rnd = (i: number, salt: number) => {
    const v = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453
    return v - Math.floor(v)
  }
  for (let i = 0; i < 10; i++) {
    buildLegoTree(batch, islandMinX + 2.6 + rnd(i, 1) * 5.2, islandMinZ + 3 + i * 5.8, i % 2 === 0)
  }
  for (let i = 0; i < 9; i++) {
    buildLegoTree(batch, islandMaxX - 2.6 - rnd(i, 3) * 4.5, -2 + i * 3.8, i % 2 === 1)
  }
  for (let i = 0; i < 11; i++) {
    const tx = islandMinX + 5 + (i / 10) * (islandW - 10)
    buildLegoTree(batch, tx, islandMaxZ - 2.6 - rnd(i, 5) * 2.8, i % 3 === 0)
  }
  // 发光萤火小蘑菇
  for (let i = 0; i < 12; i++) {
    const mx = islandMinX + 6 + rnd(i, 7) * (islandW - 12)
    const mz = islandMaxZ - 5.2 + rnd(i, 8) * 2.6
    batch.cylinder(mx, 0, mz, 0.2, 0.42, '#94a3b8')
    batch.brick(mx, 0.42, mz, 0.72, 0.3, 0.72, i % 2 === 0 ? '#38bdf8' : '#f472b6', {
      studs: true,
      studStep: 0.36,
      emissive: 0.55,
    })
  }

  buildLegoHarborPond(batch, islandMaxX - 9.5, islandMaxZ - 6.8, time)
  buildNightCloud(batch, -36, 16.5, -18, time, 0.32)
  buildNightCloud(batch, 8, 18.0, -4, time, 0.24)
  buildNightCloud(batch, 34, 15.8, 14, time, 0.28)
  buildNightCloud(batch, -14, 17.2, 22, time, 0.2)

  // 10. 街区宏大标牌（远景 LOD 模式下保留，用于大地图清晰导航）
  const districts: SceneDistrict[] = [
    {
      id: 'overview',
      label: '全局俯瞰',
      emoji: '🗺️',
      cx: islandCX,
      cz: islandCZ - 2,
      distance: 108,
      color: '#94a3b8',
      count: bugItems.length + issueItems.length + perfItems.length,
    },
    {
      id: 'plaza',
      label: '调度广场',
      emoji: '🏛️',
      cx: plazaX + 2,
      cz: plazaZ + 2,
      distance: 44,
      color: PALETTE.lampWarm,
      count: state.agents.length,
    },
    {
      id: 'bugs',
      label: '故障红区',
      emoji: '🐛',
      cx: bugCenterX,
      cz: bugPadCZ,
      distance: 46,
      color: PALETTE.alertCrimson,
      count: bugItems.filter((b) => b.stage !== 'done').length,
    },
    {
      id: 'issues',
      label: '建设街区',
      emoji: '🏗️',
      cx: issueCenterX,
      cz: issuePadCZ,
      distance: 52,
      color: PALETTE.doneEmerald,
      count: issueItems.length,
    },
    {
      id: 'wells',
      label: '压测港',
      emoji: '💧',
      cx: wellPierCX,
      cz: wellPierCZ,
      distance: 42,
      color: PALETTE.activeCyan,
      count: perfItems.length,
    },
  ]

  for (const d of districts) {
    if (d.id === 'overview') continue
    labels.push({
      id: `district:${d.id}`,
      kind: 'district',
      anchor: [d.cx, 5.8, d.cz],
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
