/**
 * 3D 乐高像素风农场沙盘场景构建器：
 * - 绿色乐高颗粒底板岛屿 + 崖底砖块 + 石板小径 + 白栅栏与角灯
 * - 经典红白乐高谷仓 + 顶部旋转风车风标 + 4 位可点击的乐高小人农夫
 * - 乐高石砖性能水井（带半透明水流/报警红水 + 实测喷水颗粒）+ 乐高农具棚
 * - 乐高耕地砖块网格：#Issue 分阶段生长乐高作物、#BUG 乐高像素瓢虫/甲虫与熔断警灯、空地加号砖
 * - 周边场景点缀：乐高阶梯松树/橡树、蘑菇、蓝砖鸭子池塘、漂浮乐高白云
 */
import type { FarmAgentSummary, FarmItem, FarmStatePayload, FarmerRole } from '../shared/types.ts'
import { LegoBatch, type HitBox, type Vec3 } from './lego-engine.ts'

export type SceneLabel = {
  id: string
  kind: HitBox['kind']
  anchor: Vec3
  title: string
  badge?: string
  badgeTone?: 'normal' | 'p0' | 'p1' | 'ripe' | 'verify' | 'alarm'
  progress?: number
  busy?: boolean
  muted?: boolean
}

export type SceneBuildResult = {
  labels: SceneLabel[]
  /** 实体 key（如 item.path / 'farmer:scout' / 'shed'）对应的 3D 锚点，供飘字与粒子定位 */
  anchorMap: Map<string, Vec3>
  islandBounds: { minX: number; maxX: number; minZ: number; maxZ: number }
}

const ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

const ROLE_SHIRT: Record<FarmerRole, string> = {
  scout: '#2185d0',
  fixer: '#e04338',
  verifier: '#16b3a6',
  harvester: '#3fb950',
}

const ROLE_HAT: Record<FarmerRole, string> = {
  scout: '#f4c63d',
  fixer: '#f4c63d',
  verifier: '#f0b429',
  harvester: '#e5b842',
}

const ROLE_TITLE: Record<FarmerRole, string> = {
  scout: '巡检',
  fixer: '除虫',
  verifier: '验收',
  harvester: '收获',
}

/** 搭建 1 个经典乐高小人（含双腿、工装裤、躯干、双臂、黄色圆头、像素眼、农夫草帽） */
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
  const hop = opts.busy ? Math.abs(Math.sin(opts.time * 7.5)) * 0.28 * s : Math.sin(opts.time * 2.1 + x) * 0.03 * s
  const armSwing = opts.busy ? Math.sin(opts.time * 11) * 0.22 * s : 0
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

  const shirt = opts.bound ? ROLE_SHIRT[opts.role] : '#9ca3af'
  const pants = opts.bound ? '#2b5486' : '#6b7280'
  const head = opts.bound ? '#f7c924' : '#cbd5e1'
  const hat = opts.bound ? ROLE_HAT[opts.role] : '#94a3b8'
  const glow = opts.hovered ? 0.16 : 0

  // 脚底阴影底座砖（忙碌时亮绿底圈）
  if (opts.busy) {
    batch.brick(x, y + 0.01, z, 1.45 * s, 0.08 * s, 1.45 * s, '#4ade80', { emissive: 0.4 })
  }

  // 双腿
  const stepL = opts.busy ? Math.sin(opts.time * 11) * 0.12 : 0
  put(-0.22, 0.0, stepL, 0.34, 0.65, 0.42, pants, { emissive: glow })
  put(0.22, 0.0, -stepL, 0.34, 0.65, 0.42, pants, { emissive: glow })
  // 腰带
  put(0, 0.62, 0, 0.84, 0.16, 0.46, '#233b5c', { emissive: glow })
  // 躯干上衣
  put(0, 0.78, 0, 0.86, 0.72, 0.48, shirt, { emissive: glow })
  // 工装背带装饰像素块
  put(-0.2, 0.82, 0.25, 0.14, 0.52, 0.06, pants)
  put(0.2, 0.82, 0.25, 0.14, 0.52, 0.06, pants)
  // 双臂 + 经典乐高黄手
  put(-0.56, 0.84 + armSwing, 0.06, 0.24, 0.56, 0.26, shirt, { emissive: glow })
  put(-0.56, 0.68 + armSwing, 0.1, 0.22, 0.2, 0.22, head)
  put(0.56, 0.84 - armSwing, 0.06, 0.24, 0.56, 0.26, shirt, { emissive: glow })
  put(0.56, 0.68 - armSwing, 0.1, 0.22, 0.2, 0.22, head)

  // 手持迷你乐高小工具（忙碌或特定角色）
  if (opts.bound) {
    const toolColor =
      opts.role === 'fixer'
        ? '#f97316'
        : opts.role === 'verifier'
          ? '#38bdf8'
          : opts.role === 'scout'
            ? '#60a5fa'
            : '#facc15'
    put(0.62, 0.72 - armSwing, 0.36, 0.16, 0.16, 0.55, '#6b4226')
    put(0.62, 0.76 - armSwing, 0.62, 0.3, 0.3, 0.26, toolColor, { emissive: opts.busy ? 0.35 : 0 })
  }

  // 经典乐高圆柱黄脑袋
  batch.cylinder(x, by + 1.52 * s, z, 0.36 * s, 0.56 * s, head, { emissive: glow })
  // 像素眼睛
  put(-0.14, 1.76, 0.35, 0.09, 0.11, 0.06, '#18181b')
  put(0.14, 1.76, 0.35, 0.09, 0.11, 0.06, '#18181b')
  // 农夫大草帽（带帽檐 + 帽冠 + 乐高顶凸点）
  put(0, 2.04, 0, 1.24, 0.14, 1.24, hat, { emissive: glow })
  put(0, 2.18, 0, 0.74, 0.3, 0.74, hat, { studs: true, studStep: 0.7, emissive: glow })
  put(0, 2.16, 0, 0.78, 0.1, 0.78, shirt)

  // 忙碌头顶乐高对话泡泡砖
  if (opts.busy) {
    const bob = Math.sin(opts.time * 6) * 0.12
    put(0.55, 2.68 + bob, 0, 0.74, 0.42, 0.22, '#ffffff', { emissive: 0.25 })
    put(0.36, 2.82 + bob, 0.12, 0.11, 0.11, 0.06, '#22c55e', { emissive: 0.5 })
    put(0.55, 2.82 + bob, 0.12, 0.11, 0.11, 0.06, '#22c55e', { emissive: 0.5 })
    put(0.74, 2.82 + bob, 0.12, 0.11, 0.11, 0.06, '#22c55e', { emissive: 0.5 })
  }
}

/** 搭建红白经典乐高谷仓 + 旋转风车风标 */
function buildLegoBarn(batch: LegoBatch, cx: number, cz: number, time: number, hovered: boolean) {
  const glow = hovered ? 0.12 : 0
  // 石砖地基
  batch.brick(cx, 0, cz, 6.4, 0.4, 4.8, '#8d96a0', { studs: true, studStep: 1.0 })
  // 主红砖墙
  batch.brick(cx, 0.4, cz, 5.8, 2.8, 4.2, '#d82b24', { emissive: glow })
  // 白色四角立柱装饰
  for (const dx of [-2.82, 2.82]) {
    for (const dz of [-2.02, 2.02]) {
      batch.brick(cx + dx, 0.4, cz + dz, 0.36, 2.85, 0.36, '#f4f6f8')
    }
  }
  // 谷仓双开门（棕木底 + 白框）
  batch.brick(cx, 0.4, cz + 2.12, 2.0, 2.0, 0.16, '#8a5229')
  batch.brick(cx, 2.34, cz + 2.14, 2.2, 0.18, 0.18, '#f4f6f8')
  batch.brick(cx - 1.0, 0.4, cz + 2.14, 0.18, 2.0, 0.18, '#f4f6f8')
  batch.brick(cx + 1.0, 0.4, cz + 2.14, 0.18, 2.0, 0.18, '#f4f6f8')
  batch.brick(cx, 0.4, cz + 2.16, 0.14, 2.0, 0.16, '#f4f6f8')
  // 谷仓二楼暖光小窗
  batch.brick(cx - 1.85, 1.5, cz + 2.12, 0.86, 0.86, 0.14, '#f4f6f8')
  batch.brick(cx - 1.85, 1.62, cz + 2.15, 0.6, 0.6, 0.12, '#fde047', { emissive: 0.45 })
  batch.brick(cx + 1.85, 1.5, cz + 2.12, 0.86, 0.86, 0.14, '#f4f6f8')
  batch.brick(cx + 1.85, 1.62, cz + 2.15, 0.6, 0.6, 0.12, '#fde047', { emissive: 0.45 })

  // 阶梯式乐高人字坡屋顶（深红砖 + 凸点）
  batch.brick(cx, 3.2, cz, 6.4, 0.45, 4.8, '#941b17', { studs: true, studStep: 1.0 })
  batch.brick(cx, 3.65, cz, 5.4, 0.48, 3.8, '#a6211c', { studs: true, studStep: 1.0 })
  batch.brick(cx, 4.13, cz, 4.2, 0.48, 2.8, '#b92620', { studs: true, studStep: 1.0 })
  batch.brick(cx, 4.61, cz, 3.0, 0.45, 1.8, '#941b17', { studs: true, studStep: 1.0 })
  // 屋脊白砖条
  batch.brick(cx, 5.06, cz, 3.1, 0.25, 0.7, '#f4f6f8', { studs: true, studStep: 0.8 })

  // 右侧乐高风车塔 + 顶层旋转风轮
  const tx = cx + 3.45
  const tz = cz - 0.9
  batch.brick(tx, 0, tz, 1.7, 0.4, 1.7, '#8d96a0', { studs: true, studStep: 0.85 })
  batch.brick(tx, 0.4, tz, 1.4, 4.6, 1.4, '#e7e5e4')
  batch.brick(tx, 5.0, tz, 1.6, 0.4, 1.6, '#d82b24', { studs: true, studStep: 0.8 })
  batch.cylinder(tx, 5.4, tz, 0.2, 0.9, '#64748b')
  const spin = time * 1.6
  batch.brick(tx, 5.95, tz, 3.1, 0.18, 0.44, '#facc15', { rotY: spin, emissive: 0.15 })
  batch.brick(tx, 5.95, tz, 0.44, 0.18, 3.1, '#facc15', { rotY: spin, emissive: 0.15 })
  batch.cylinder(tx, 6.13, tz, 0.28, 0.24, '#d82b24')
}

/** 搭建 1 口 3D 乐高石砖水井（#性能测试） */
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
  },
) {
  const alarm = opts.passed === false
  const waterHex = alarm ? '#ef4444' : '#38bdf8'
  const roofHex = alarm ? '#b91c1c' : '#b45309'
  const glow = opts.hovered ? 0.18 : 0

  // 选中/悬停底框
  if (opts.selected || opts.hovered) {
    batch.brick(cx, 0.02, cz, 3.15, 0.12, 3.15, opts.selected ? '#fde047' : '#38bdf8', {
      alpha: 0.65,
      emissive: 0.45,
    })
  }

  // 石砖底座
  batch.brick(cx, 0, cz, 2.7, 0.24, 2.7, '#9ca3af', { studs: true, studStep: 0.9 })
  // 井壁四面石砖
  batch.brick(cx, 0.24, cz - 0.85, 2.2, 0.95, 0.42, '#7d8690', { studs: true, studStep: 0.72, emissive: glow })
  batch.brick(cx, 0.24, cz + 0.85, 2.2, 0.95, 0.42, '#7d8690', { studs: true, studStep: 0.72, emissive: glow })
  batch.brick(cx - 0.85, 0.24, cz, 0.42, 0.95, 1.32, '#8e97a1', { studs: true, studStep: 0.66, emissive: glow })
  batch.brick(cx + 0.85, 0.24, cz, 0.42, 0.95, 1.32, '#8e97a1', { studs: true, studStep: 0.66, emissive: glow })

  // 井内水面（半透明乐高水砖 + 动态起伏）
  const waveY = 0.78 + Math.sin(opts.time * (opts.running ? 9 : 2.6) + cx) * 0.06
  batch.brick(cx, waveY, cz, 1.36, 0.26, 1.36, waterHex, {
    alpha: 0.82,
    emissive: alarm ? 0.45 : opts.running ? 0.35 : 0.12,
  })

  // 两侧木柱 + 顶棚
  batch.brick(cx - 0.95, 1.19, cz, 0.26, 1.45, 0.26, '#784421')
  batch.brick(cx + 0.95, 1.19, cz, 0.26, 1.45, 0.26, '#784421')
  // 横梁 + 悬吊木桶
  batch.brick(cx, 2.25, cz, 1.9, 0.18, 0.18, '#9a5b2d')
  const bucketY = opts.running ? 1.45 + Math.sin(opts.time * 10) * 0.28 : 1.55
  batch.cylinder(cx, bucketY, cz, 0.26, 0.42, '#a16207')

  // 阶梯乐高井棚屋顶
  batch.brick(cx, 2.55, cz, 2.6, 0.32, 2.2, roofHex, { studs: true, studStep: 0.82, emissive: glow })
  batch.brick(cx, 2.87, cz, 1.8, 0.32, 1.4, roofHex, { studs: true, studStep: 0.82, emissive: glow })
  batch.brick(cx, 3.19, cz, 1.0, 0.24, 0.6, '#d97706', { studs: true, studStep: 0.5 })

  // 正在采集中：喷射蓝色乐高水花小砖块！
  if (opts.running) {
    for (let i = 0; i < 6; i++) {
      const phase = (opts.time * 2.4 + i / 6) % 1
      const angle = i * 1.05 + opts.time * 2
      const r = 0.22 + phase * 0.75
      const py = 1.1 + phase * 1.6 - phase * phase * 1.15
      batch.brick(cx + Math.cos(angle) * r, py, cz + Math.sin(angle) * r, 0.22, 0.22, 0.22, '#7dd3fc', {
        emissive: 0.5,
      })
    }
  }
}

/** 搭建「+ 挖新水井」空基座 */
function buildEmptyWellPad(batch: LegoBatch, cx: number, cz: number, hovered: boolean) {
  batch.brick(cx, 0, cz, 2.5, 0.2, 2.5, hovered ? '#bae6fd' : '#cbd5e1', {
    studs: true,
    studStep: 0.82,
    emissive: hovered ? 0.2 : 0,
  })
  // 蓝色十字加号砖
  batch.brick(cx, 0.24, cz, 1.2, 0.18, 0.34, '#38bdf8', { studs: true, studStep: 0.4, emissive: 0.25 })
  batch.brick(cx, 0.24, cz, 0.34, 0.18, 1.2, '#38bdf8', { studs: true, studStep: 0.4, emissive: 0.25 })
}

/** 搭建乐高农具棚（挂满彩色乐高小工具砖） */
function buildLegoToolShed(batch: LegoBatch, cx: number, cz: number, count: number, hovered: boolean) {
  const glow = hovered ? 0.16 : 0
  batch.brick(cx, 0, cz, 3.2, 0.25, 2.5, '#a8a29e', { studs: true, studStep: 0.8 })
  // 后墙 + 两侧柱
  batch.brick(cx, 0.25, cz - 0.95, 2.8, 2.0, 0.34, '#b45309', { emissive: glow })
  batch.brick(cx - 1.25, 0.25, cz + 0.85, 0.32, 2.0, 0.32, '#92400e', { emissive: glow })
  batch.brick(cx + 1.25, 0.25, cz + 0.85, 0.32, 2.0, 0.32, '#92400e', { emissive: glow })
  // 亮黄乐高斜坡屋顶
  batch.brick(cx, 2.25, cz, 3.2, 0.35, 2.6, '#eab308', { studs: true, studStep: 0.8, emissive: glow })
  batch.brick(cx, 2.6, cz - 0.25, 2.8, 0.3, 1.6, '#ca8a04', { studs: true, studStep: 0.8 })

  // 展示台 + 彩色插件方块
  batch.brick(cx, 0.25, cz + 0.2, 2.2, 0.65, 0.85, '#78350f', { studs: true, studStep: 0.72 })
  const toolPalette = ['#ef4444', '#3b82f6', '#22c55e', '#a855f7', '#06b6d4']
  const shown = Math.max(2, Math.min(5, count))
  for (let i = 0; i < shown; i++) {
    const lx = cx - 0.8 + i * 0.4
    batch.brick(lx, 0.92, cz + 0.22, 0.3, 0.42, 0.3, toolPalette[i % toolPalette.length]!, {
      studs: true,
      studStep: 0.3,
      emissive: 0.2,
    })
  }
}

/** 搭建 3D 乐高像素作物（#Issue 的 4 个生长阶段） */
function buildLegoCrop(batch: LegoBatch, cx: number, y: number, cz: number, stage: FarmItem['stage'], time: number) {
  const sway = Math.sin(time * 2.4 + cx * 0.7 + cz) * 0.08
  if (stage === 'todo') {
    // 种子嫩芽：中心嫩绿茎 + 两片小乐高叶板
    batch.brick(cx, y, cz, 0.38, 0.55, 0.38, '#22c55e', { studs: true, studStep: 0.38 })
    batch.brick(cx - 0.42, y + 0.45, cz, 0.55, 0.22, 0.38, '#4ade80', { studs: true, studStep: 0.38, rotY: sway })
    batch.brick(cx + 0.42, y + 0.55, cz, 0.55, 0.22, 0.38, '#86efac', { studs: true, studStep: 0.38, rotY: -sway })
    return
  }

  if (stage === 'active') {
    // 生长中：两层青翠枝叶阶梯塔
    batch.brick(cx, y, cz, 0.44, 1.35, 0.44, '#16a34a')
    batch.brick(cx - 0.55, y + 0.55, cz, 0.72, 0.24, 0.44, '#22c55e', { studs: true, studStep: 0.36 })
    batch.brick(cx + 0.55, y + 0.85, cz, 0.72, 0.24, 0.44, '#4ade80', { studs: true, studStep: 0.36 })
    batch.brick(cx, y + 1.15, cz + 0.45, 0.44, 0.24, 0.68, '#4ade80', { studs: true, studStep: 0.36 })
    batch.brick(cx, y + 1.35, cz, 0.64, 0.42, 0.64, '#86efac', { studs: true, studStep: 0.32 })
    return
  }

  if (stage === 'verifying') {
    // 待验收：盛开粉红乐高像素花 + 顶部旋转小水珠砖
    batch.brick(cx, y, cz, 0.44, 1.2, 0.44, '#16a34a')
    batch.brick(cx - 0.55, y + 0.5, cz, 0.66, 0.22, 0.44, '#22c55e', { studs: true, studStep: 0.34 })
    batch.brick(cx + 0.55, y + 0.7, cz, 0.66, 0.22, 0.44, '#4ade80', { studs: true, studStep: 0.34 })
    // 4 瓣像素花瓣 + 黄色花蕊
    const fy = y + 1.25
    batch.brick(cx, fy, cz, 0.68, 0.42, 0.68, '#facc15', { studs: true, studStep: 0.34, emissive: 0.2 })
    for (const [dx, dz] of [
      [-0.6, 0],
      [0.6, 0],
      [0, -0.6],
      [0, 0.6],
    ]) {
      batch.brick(cx + dx, fy + 0.06, cz + dz, 0.54, 0.32, 0.54, '#f472b6', { studs: true, studStep: 0.34 })
    }
    // 悬浮蓝水滴砖
    const dropY = fy + 0.85 + Math.sin(time * 4.5 + cx) * 0.14
    batch.brick(cx + 0.65, dropY, cz + 0.45, 0.34, 0.42, 0.34, '#38bdf8', { emissive: 0.45, rotY: time * 1.5 })
    return
  }

  // done（已成熟）：辉煌乐高金色向日葵（微微弹跳旋转 + 闪烁金粒）
  const bob = Math.sin(time * 3.4 + cx) * 0.1
  batch.brick(cx, y, cz, 0.48, 1.55, 0.48, '#15803d')
  batch.brick(cx - 0.62, y + 0.52, cz, 0.8, 0.24, 0.48, '#22c55e', { studs: true, studStep: 0.4 })
  batch.brick(cx + 0.62, y + 0.76, cz, 0.8, 0.24, 0.48, '#4ade80', { studs: true, studStep: 0.4 })

  const hy = y + 1.55 + bob
  const rot = Math.sin(time * 1.5 + cz) * 0.22
  batch.brick(cx, hy, cz, 0.92, 0.5, 0.92, '#713f12', { rotY: rot, studs: true, studStep: 0.44 })
  // 8 方向金花瓣砖
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + rot
    const px = cx + Math.cos(a) * 0.76
    const pz = cz + Math.sin(a) * 0.76
    batch.brick(px, hy + 0.06, pz, 0.46, 0.32, 0.46, '#facc15', {
      rotY: -a,
      studs: true,
      studStep: 0.46,
      emissive: 0.32,
    })
  }
  // 顶部浮动小金星
  batch.brick(cx, hy + 0.88 + Math.sin(time * 5) * 0.1, cz, 0.34, 0.34, 0.34, '#fef08a', {
    rotY: time * 2.2,
    emissive: 0.65,
  })
}

/** 搭建 3D 乐高像素甲虫/瓢虫（#BUG） */
function buildLegoBug(
  batch: LegoBatch,
  cx: number,
  y: number,
  cz: number,
  opts: { severity?: string; fused: boolean; stage: FarmItem['stage']; time: number },
) {
  if (opts.stage === 'done') {
    // 已消灭：悬浮翡翠乐高胜利星！
    const bob = Math.sin(opts.time * 3.6 + cx) * 0.14
    const sy = y + 0.55 + bob
    batch.brick(cx, sy, cz, 1.05, 0.34, 0.42, '#4ade80', { rotY: opts.time * 1.4, emissive: 0.5 })
    batch.brick(cx, sy, cz, 0.42, 0.34, 1.05, '#4ade80', { rotY: opts.time * 1.4, emissive: 0.5 })
    batch.brick(cx, sy + 0.36, cz, 0.46, 0.46, 0.46, '#fde047', { rotY: -opts.time * 1.8, emissive: 0.6 })
    return
  }

  const shell = opts.severity === 'P0' || opts.fused ? '#e11d48' : opts.severity === 'P1' ? '#f97316' : '#eab308'
  const dark = '#1f2937'
  const shakeX = opts.fused ? Math.sin(opts.time * 28) * 0.12 : Math.sin(opts.time * 2.8 + cx) * 0.08
  const rot = Math.sin(opts.time * 2.2 + cz) * 0.25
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

  // 6 条像素小黑腿
  const legWiggle = Math.sin(opts.time * 10 + cx) * 0.06
  for (const lz of [-0.46, 0, 0.46]) {
    put(-0.84, 0.04 + (lz === 0 ? legWiggle : -legWiggle), lz, 0.42, 0.22, 0.2, dark)
    put(0.84, 0.04 + (lz === 0 ? -legWiggle : legWiggle), lz, 0.42, 0.22, 0.2, dark)
  }

  // 甲壳底座 + 拱形背甲
  put(0, 0.16, 0, 1.38, 0.48, 1.44, shell, { studs: true, studStep: 0.68 })
  put(0, 0.64, -0.04, 1.06, 0.34, 1.08, shell, { studs: true, studStep: 0.52 })
  // 背部黑色斑点凸块
  put(-0.32, 0.98, -0.26, 0.24, 0.12, 0.24, dark)
  put(0.32, 0.98, 0.22, 0.24, 0.12, 0.24, dark)
  put(0, 0.98, -0.04, 0.14, 0.12, 1.04, dark)

  // 黑脑袋 + 大白像素眼 + 触角
  put(0, 0.22, 0.86, 0.84, 0.52, 0.52, dark)
  put(-0.22, 0.46, 1.12, 0.22, 0.22, 0.08, '#ffffff', { emissive: 0.2 })
  put(0.22, 0.46, 1.12, 0.22, 0.22, 0.08, '#ffffff', { emissive: 0.2 })
  put(-0.22, 0.46, 1.16, 0.1, 0.1, 0.06, '#09090b')
  put(0.22, 0.46, 1.16, 0.1, 0.1, 0.06, '#09090b')
  put(-0.32, 0.72, 1.05, 0.12, 0.36, 0.12, dark)
  put(0.32, 0.72, 1.05, 0.12, 0.36, 0.12, dark)

  // 待验收：悬浮蓝水盾砖
  if (opts.stage === 'verifying') {
    batch.brick(bx + 0.65, y + 1.35 + Math.sin(opts.time * 4) * 0.1, cz, 0.42, 0.42, 0.42, '#38bdf8', {
      rotY: opts.time * 2,
      emissive: 0.5,
    })
  }

  // 熔断：闪烁红色乐高警灯柱！
  if (opts.fused) {
    const flash = Math.sin(opts.time * 12) > 0 ? 0.95 : 0.2
    batch.cylinder(bx, y + 1.12, cz, 0.24, 0.48, '#ff2d20', { emissive: flash })
    batch.cylinder(bx, y + 1.6, cz, 0.12, 0.18, '#ffffff', { emissive: flash })
  }
}

/** 搭建 1 棵经典阶梯乐高像素树 */
function buildLegoTree(batch: LegoBatch, cx: number, cz: number, tall = false) {
  const trunkH = tall ? 1.8 : 1.35
  batch.brick(cx, 0, cz, 0.82, trunkH, 0.82, '#7c4a24')
  const y0 = trunkH
  batch.brick(cx, y0, cz, 2.5, 0.62, 2.5, '#1e8e3e', { studs: true, studStep: 0.82 })
  batch.brick(cx, y0 + 0.62, cz, 1.9, 0.62, 1.9, '#2ea44f', { studs: true, studStep: 0.82 })
  batch.brick(cx, y0 + 1.24, cz, 1.2, 0.56, 1.2, '#4ade80', { studs: true, studStep: 0.6 })
  if (tall) {
    batch.brick(cx, y0 + 1.8, cz, 0.64, 0.45, 0.64, '#86efac', { studs: true, studStep: 0.64 })
  }
}

/** 搭建角落乐高池塘与浮水小黄鸭 */
function buildLegoPond(batch: LegoBatch, cx: number, cz: number, time: number) {
  // 浅灰石砖岸边
  batch.brick(cx, 0, cz, 4.4, 0.22, 3.6, '#94a3b8', { studs: true, studStep: 0.88 })
  // 亮蓝半透明乐高水面
  batch.brick(cx, 0.12, cz, 3.6, 0.22, 2.8, '#38bdf8', { alpha: 0.78, emissive: 0.12 })
  // 绿色乐高荷叶
  batch.brick(cx - 0.9, 0.34, cz + 0.55, 0.85, 0.12, 0.85, '#22c55e', { studs: true, studStep: 0.42 })
  // 粉色小荷花砖
  batch.brick(cx - 0.9, 0.46, cz + 0.55, 0.34, 0.22, 0.34, '#f472b6', { emissive: 0.15 })

  // 经典乐高小黄鸭（随水波轻轻上下漂浮+转头）
  const dy = 0.34 + Math.sin(time * 2.8) * 0.06
  const rot = Math.sin(time * 0.9) * 0.45 - 0.6
  const dx = cx + 0.55
  const dz = cz - 0.25
  batch.brick(dx, dy, dz, 0.72, 0.38, 0.92, '#facc15', { rotY: rot, studs: true, studStep: 0.45 })
  batch.brick(dx, dy + 0.38, dz + 0.22, 0.52, 0.42, 0.52, '#facc15', { rotY: rot, studs: true, studStep: 0.45 })
  // 橙色鸭嘴
  const beakX = dx + Math.sin(rot) * 0.45
  const beakZ = dz + Math.cos(rot) * 0.45
  batch.brick(beakX, dy + 0.46, beakZ, 0.32, 0.16, 0.28, '#f97316', { rotY: rot })
}

/** 搭建天空中缓慢漂浮的乐高白云 */
function buildLegoCloud(batch: LegoBatch, baseX: number, y: number, z: number, time: number, speed: number) {
  const x = ((baseX + time * speed + 24) % 48) - 24
  batch.brick(x, y, z, 3.2, 0.55, 1.8, '#ffffff', { studs: true, studStep: 0.9, alpha: 0.92, emissive: 0.15 })
  batch.brick(x - 0.4, y + 0.55, z, 1.8, 0.55, 1.4, '#ffffff', {
    studs: true,
    studStep: 0.85,
    alpha: 0.92,
    emissive: 0.15,
  })
  batch.brick(x + 0.7, y + 0.45, z + 0.2, 1.3, 0.45, 1.1, '#f8fafc', {
    studs: true,
    studStep: 0.65,
    alpha: 0.92,
    emissive: 0.15,
  })
}

/** 搭建白色乐高栅栏与四角暖光灯柱 */
function buildLegoFence(batch: LegoBatch, minX: number, maxX: number, minZ: number, maxZ: number) {
  const step = 2.0
  // 南边整排
  for (let x = minX; x <= maxX + 0.01; x += step) {
    batch.brick(x, 0, maxZ, 0.34, 0.95, 0.34, '#f8fafc', { studs: true, studStep: 0.34 })
  }
  batch.brick((minX + maxX) * 0.5, 0.56, maxZ, maxX - minX, 0.2, 0.16, '#f1f5f9')
  batch.brick((minX + maxX) * 0.5, 0.22, maxZ, maxX - minX, 0.18, 0.16, '#e2e8f0')

  // 北边留 3.6 单位入口大门
  const gateHalf = 2.0
  const midX = (minX + maxX) * 0.5
  for (let x = minX; x <= midX - gateHalf; x += step) {
    batch.brick(x, 0, minZ, 0.34, 0.95, 0.34, '#f8fafc', { studs: true, studStep: 0.34 })
  }
  for (let x = midX + gateHalf; x <= maxX + 0.01; x += step) {
    batch.brick(x, 0, minZ, 0.34, 0.95, 0.34, '#f8fafc', { studs: true, studStep: 0.34 })
  }
  const leftLen = Math.max(0.4, midX - gateHalf - minX)
  batch.brick(minX + leftLen * 0.5, 0.56, minZ, leftLen, 0.2, 0.16, '#f1f5f9')
  const rightLen = Math.max(0.4, maxX - (midX + gateHalf))
  batch.brick(midX + gateHalf + rightLen * 0.5, 0.56, minZ, rightLen, 0.2, 0.16, '#f1f5f9')

  // 北门乐高木牌拱门
  batch.brick(midX - gateHalf, 0, minZ, 0.44, 2.4, 0.44, '#8a5229')
  batch.brick(midX + gateHalf, 0, minZ, 0.44, 2.4, 0.44, '#8a5229')
  batch.brick(midX, 2.35, minZ, gateHalf * 2 + 0.9, 0.46, 0.56, '#b45309', { studs: true, studStep: 0.72 })
  batch.brick(midX, 2.46, minZ + 0.3, 2.4, 0.32, 0.12, '#fde047', { emissive: 0.3 })

  // 东西两侧
  for (let z = minZ + step; z < maxZ; z += step) {
    batch.brick(minX, 0, z, 0.34, 0.95, 0.34, '#f8fafc', { studs: true, studStep: 0.34 })
    batch.brick(maxX, 0, z, 0.34, 0.95, 0.34, '#f8fafc', { studs: true, studStep: 0.34 })
  }
  batch.brick(minX, 0.56, (minZ + maxZ) * 0.5, 0.16, 0.2, maxZ - minZ, '#f1f5f9')
  batch.brick(maxX, 0.56, (minZ + maxZ) * 0.5, 0.16, 0.2, maxZ - minZ, '#f1f5f9')

  // 四角暖黄灯柱
  for (const [lx, lz] of [
    [minX, minZ],
    [maxX, minZ],
    [minX, maxZ],
    [maxX, maxZ],
  ]) {
    batch.brick(lx, 0, lz, 0.48, 1.35, 0.48, '#784421')
    batch.cylinder(lx, 1.35, lz, 0.22, 0.36, '#fde047', { emissive: 0.85 })
    batch.brick(lx, 1.71, lz, 0.52, 0.18, 0.52, '#475569', { studs: true, studStep: 0.52 })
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

/** 每帧构建完整 3D 乐高农场沙盘（含动态动画、选中框与射线 HitBox） */
export function buildLegoFarmScene(batch: LegoBatch, opts: BuildSceneOptions): SceneBuildResult {
  batch.clear()
  const labels: SceneLabel[] = []
  const anchorMap = new Map<string, Vec3>()

  const { state, fieldItems, hoveredId, selectedPath, busyKey, equippedTool, time } = opts

  // 计算耕地网格行列（至少 3x3 = 9 块，超过 7 项后自动 4 列扩展）
  const cols = fieldItems.length >= 7 ? 4 : 3
  const minSlots = Math.max(cols * 3, Math.ceil((fieldItems.length + 2) / cols) * cols)
  const totalPlots = Math.max(fieldItems.length + 2, minSlots)
  const rows = Math.ceil(totalPlots / cols)

  const plotSize = 3.4
  const plotGap = 0.85
  const pitch = plotSize + plotGap
  const gridW = cols * pitch - plotGap
  const gridStartX = -gridW * 0.5 + plotSize * 0.5
  const gridStartZ = 1.6

  const fenceMinX = -gridW * 0.5 - 1.35
  const fenceMaxX = gridW * 0.5 + 1.35
  const fenceMinZ = gridStartZ - plotSize * 0.5 - 1.25
  const fenceMaxZ = gridStartZ + (rows - 1) * pitch + plotSize * 0.5 + 1.25

  const islandMinX = Math.min(-14.5, fenceMinX - 3.6)
  const islandMaxX = Math.max(14.5, fenceMaxX + 3.6)
  const islandMinZ = -12.2
  const islandMaxZ = Math.max(12.2, fenceMaxZ + 3.2)
  const islandW = islandMaxX - islandMinX
  const islandD = islandMaxZ - islandMinZ
  const islandCX = (islandMinX + islandMaxX) * 0.5
  const islandCZ = (islandMinZ + islandMaxZ) * 0.5

  // 1. 浮空乐高岛屿基座（深灰崖底 + 红棕土层 + 经典乐高绿凸点大底板）
  batch.brick(islandCX, -2.1, islandCZ, islandW - 1.4, 0.9, islandD - 1.4, '#4b5563')
  batch.brick(islandCX, -1.2, islandCZ, islandW - 0.5, 0.85, islandD - 0.5, '#7c5334')
  batch.brick(islandCX, -0.35, islandCZ, islandW, 0.35, islandD, '#3ba548', {
    studs: true,
    studStep: 1.5,
    studColor: '#43b652',
  })

  // 2. 浅棕乐高石板小径（连接农夫小屋、水井与农田拱门）
  batch.brick(0, 0.0, -3.4, 17.5, 0.14, 2.2, '#dfd0a8', { studs: true, studStep: 1.1 })
  batch.brick(0, 0.0, -1.2, 3.0, 0.14, 2.4, '#dfd0a8', { studs: true, studStep: 1.0 })

  // 3. 北西区：经典红白乐高谷仓 + 旋转风车
  const barnX = -8.4
  const barnZ = -8.2
  const barnId = 'barn'
  buildLegoBarn(batch, barnX, barnZ, time, hoveredId === barnId)
  const barnAnchor: Vec3 = [barnX, 6.2, barnZ]
  anchorMap.set(barnId, barnAnchor)
  batch.addHitBox({
    id: barnId,
    kind: 'barn',
    min: [barnX - 3.3, 0, barnZ - 2.6],
    max: [barnX + 4.4, 6.4, barnZ + 2.6],
    anchor: barnAnchor,
  })

  // 4. 谷仓前站坪：4 位乐高小人农夫（scout / fixer / verifier / harvester）
  const farmerXs = [-10.2, -7.8, -5.4, -3.0]
  const farmerZ = -4.0
  ROLES.forEach((role, idx) => {
    const binding = state.config.farmers[role]
    const agent: FarmAgentSummary | undefined = state.agents.find((a) => a.id === binding.agentId)
    const fx = farmerXs[idx]!
    // 如果巡检农夫忙碌，则沿栅栏北侧轻快巡逻！
    const patrolX = role === 'scout' && agent?.busy ? Math.sin(time * 0.9) * 5.2 : fx
    const patrolZ = role === 'scout' && agent?.busy ? -2.8 : farmerZ
    const facing = role === 'scout' && agent?.busy ? (Math.cos(time * 0.9) > 0 ? Math.PI * 0.5 : -Math.PI * 0.5) : 0
    const fid = `farmer:${role}`
    buildLegoMinifig(batch, patrolX, 0.14, patrolZ, {
      role,
      bound: Boolean(agent),
      busy: Boolean(agent?.busy),
      time,
      facing,
      hovered: hoveredId === fid,
    })
    const fAnchor: Vec3 = [patrolX, 3.1, patrolZ]
    anchorMap.set(fid, fAnchor)
    batch.addHitBox({
      id: fid,
      kind: 'farmer',
      min: [patrolX - 0.85, 0, patrolZ - 0.85],
      max: [patrolX + 0.85, 2.9, patrolZ + 0.85],
      anchor: fAnchor,
      payload: { role, agent },
    })
    labels.push({
      id: fid,
      kind: 'farmer',
      anchor: fAnchor,
      title: agent ? agent.title : `${ROLE_TITLE[role]}·待招募`,
      badge: ROLE_TITLE[role],
      badgeTone: agent?.busy ? 'ripe' : 'normal',
      busy: Boolean(agent?.busy),
      muted: !agent,
    })
  })

  // 5. 北东区：性能水井群（#性能测试）+ 空水井基座
  const wellsStartX = 1.6
  const wellGap = 3.6
  state.perfs.forEach((well, idx) => {
    const col = idx % 3
    const row = Math.floor(idx / 3)
    const wx = wellsStartX + col * wellGap
    const wz = -8.4 + row * 3.6
    const running = well.busy || busyKey === well.path
    const snap = well.perf
    const alarm = snap?.passed === false
    const wid = `well:${well.path}`
    buildLegoWell(batch, wx, wz, {
      passed: snap?.passed ?? null,
      running,
      hovered: hoveredId === wid,
      selected: selectedPath === well.path,
      time,
    })
    const wAnchor: Vec3 = [wx, 3.85, wz]
    anchorMap.set(well.path, wAnchor)
    anchorMap.set(wid, wAnchor)
    batch.addHitBox({
      id: wid,
      kind: 'well',
      min: [wx - 1.5, 0, wz - 1.5],
      max: [wx + 1.5, 3.6, wz + 1.5],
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
    })
  })

  // 添加 1 个「+ 挖新水井」空位
  const addWellIdx = state.perfs.length
  const addWx = wellsStartX + (addWellIdx % 3) * wellGap
  const addWz = -8.4 + Math.floor(addWellIdx / 3) * 3.6
  const addWellId = 'empty-well'
  buildEmptyWellPad(batch, addWx, addWz, hoveredId === addWellId)
  const addWellAnchor: Vec3 = [addWx, 1.2, addWz]
  anchorMap.set(addWellId, addWellAnchor)
  batch.addHitBox({
    id: addWellId,
    kind: 'empty-well',
    min: [addWx - 1.35, 0, addWz - 1.35],
    max: [addWx + 1.35, 1.0, addWz + 1.35],
    anchor: addWellAnchor,
  })
  labels.push({
    id: addWellId,
    kind: 'empty-well',
    anchor: addWellAnchor,
    title: '+ 挖性能水井',
    muted: true,
  })

  // 6. 乐高农具棚（右侧中北，点击一键呼出插件棚）
  const shedX = Math.max(10.6, fenceMaxX + 2.0)
  const shedZ = -3.2
  const shedId = 'shed'
  buildLegoToolShed(batch, shedX, shedZ, state.config.toolPlugins.length, hoveredId === shedId)
  const shedAnchor: Vec3 = [shedX, 3.4, shedZ]
  anchorMap.set(shedId, shedAnchor)
  batch.addHitBox({
    id: shedId,
    kind: 'shed',
    min: [shedX - 1.7, 0, shedZ - 1.4],
    max: [shedX + 1.7, 3.1, shedZ + 1.4],
    anchor: shedAnchor,
  })
  labels.push({
    id: shedId,
    kind: 'shed',
    anchor: shedAnchor,
    title: '🧰 农具棚',
    badge: `${state.config.toolPlugins.length}`,
  })

  // 7. 围栏与主农田耕地
  buildLegoFence(batch, fenceMinX, fenceMaxX, fenceMinZ, fenceMaxZ)

  for (let i = 0; i < totalPlots; i++) {
    const col = i % cols
    const row = Math.floor(i / cols)
    const px = gridStartX + col * pitch
    const pz = gridStartZ + row * pitch
    const item = fieldItems[i]

    if (item) {
      const pid = `plot:${item.path}`
      const isSelected = selectedPath === item.path
      const isHovered = hoveredId === pid
      const isBusy = item.busy || busyKey === item.path
      const isRipe = item.stage === 'done'
      const isVerify = item.stage === 'verifying'

      // 边框高亮（选中金绿 / 悬停亮蓝 / 熔断警红 / 成熟金光）
      if (isSelected || isHovered || item.fused || isRipe) {
        const rimColor = item.fused
          ? '#ef4444'
          : isSelected
            ? '#4ade80'
            : isHovered
              ? '#38bdf8'
              : '#facc15'
        batch.brick(px, 0.02, pz, plotSize + 0.36, 0.14, plotSize + 0.36, rimColor, {
          alpha: isSelected || isHovered ? 0.78 : 0.45,
          emissive: item.fused ? 0.6 : 0.35,
        })
      }

      // 乐高耕地棕土砖床（4x4 凸点！潮湿待验收呈深润湿土色）
      const soilColor = item.fused
        ? '#5b261e'
        : isVerify
          ? '#4b382f'
          : item.kind === 'bug'
            ? '#643a24'
            : '#6f4627'
      const liftY = isHovered ? 0.08 : 0
      batch.brick(px, liftY, pz, plotSize, 0.34, plotSize, soilColor, {
        studs: true,
        studStep: 0.85,
        emissive: isHovered ? 0.08 : 0,
      })

      // 耕地上的乐高像素模型（虫子 or 作物）
      const topY = liftY + 0.34
      if (item.kind === 'bug') {
        buildLegoBug(batch, px, topY, pz, {
          severity: item.severity,
          fused: item.fused,
          stage: item.stage,
          time,
        })
      } else {
        buildLegoCrop(batch, px, topY, pz, item.stage, time)
      }

      // 如果正在干活：派一位迷你乐高农夫直接站到这块土块边挥舞工具！
      if (isBusy) {
        const workerRole: FarmerRole = isVerify ? 'verifier' : 'fixer'
        buildLegoMinifig(batch, px + 1.15, topY, pz + 0.85, {
          role: workerRole,
          bound: true,
          busy: true,
          time: time + i * 0.7,
          scale: 0.68,
          facing: -Math.PI * 0.75,
        })
      }

      const pAnchor: Vec3 = [px, topY + 2.45, pz]
      anchorMap.set(item.path, pAnchor)
      anchorMap.set(pid, pAnchor)
      batch.addHitBox({
        id: pid,
        kind: 'plot',
        min: [px - plotSize * 0.52, 0, pz - plotSize * 0.52],
        max: [px + plotSize * 0.52, 2.7, pz + plotSize * 0.52],
        anchor: pAnchor,
        payload: item,
      })

      labels.push({
        id: pid,
        kind: 'plot',
        anchor: pAnchor,
        title: item.title,
        badge: item.fused ? '🚨熔断' : item.status,
        badgeTone:
          item.fused || item.severity === 'P0'
            ? 'p0'
            : item.severity === 'P1'
              ? 'p1'
              : isRipe
                ? 'ripe'
                : isVerify
                  ? 'verify'
                  : 'normal',
        progress: item.progress,
        busy: isBusy,
      })
    } else {
      // 空地乐高土板（带对应当前道具颜色的 + 号凸点）
      const eid = `empty:${i}`
      const isHovered = hoveredId === eid
      const liftY = isHovered ? 0.08 : 0
      const accent =
        equippedTool === 'bug' ? '#f87171' : equippedTool === 'water' ? '#38bdf8' : '#4ade80'

      if (isHovered) {
        batch.brick(px, 0.02, pz, plotSize + 0.3, 0.12, plotSize + 0.3, accent, {
          alpha: 0.65,
          emissive: 0.4,
        })
      }
      batch.brick(px, liftY, pz, plotSize - 0.15, 0.22, plotSize - 0.15, '#8c6642', {
        studs: true,
        studStep: 0.82,
        emissive: isHovered ? 0.1 : 0,
      })
      // 中央乐高加号砖
      batch.brick(px, liftY + 0.24, pz, 1.15, 0.14, 0.3, accent, {
        emissive: isHovered ? 0.45 : 0.14,
      })
      batch.brick(px, liftY + 0.24, pz, 0.3, 0.14, 1.15, accent, {
        emissive: isHovered ? 0.45 : 0.14,
      })

      const eAnchor: Vec3 = [px, 1.0, pz]
      anchorMap.set(eid, eAnchor)
      batch.addHitBox({
        id: eid,
        kind: 'empty',
        min: [px - plotSize * 0.5, 0, pz - plotSize * 0.5],
        max: [px + plotSize * 0.5, 0.9, pz + plotSize * 0.5],
        anchor: eAnchor,
      })
    }
  }

  // 8. 周边风景点缀：乐高松树/橡树 + 红白蘑菇 + 池塘小黄鸭 + 漂浮乐高白云
  buildLegoTree(batch, islandMinX + 1.9, islandMinZ + 2.1, true)
  buildLegoTree(batch, islandMinX + 2.1, fenceMaxZ - 1.2, true)
  buildLegoTree(batch, islandMinX + 4.4, fenceMaxZ + 1.2, false)
  buildLegoTree(batch, islandMaxX - 2.1, islandMinZ + 2.0, false)

  // 可爱红白乐高蘑菇点缀
  for (const [mx, mz] of [
    [islandMinX + 3.6, fenceMinZ + 1.2],
    [islandMinX + 2.8, fenceMinZ + 2.4],
  ]) {
    batch.cylinder(mx, 0, mz, 0.22, 0.45, '#f8fafc')
    batch.brick(mx, 0.45, mz, 0.78, 0.32, 0.78, '#ef4444', { studs: true, studStep: 0.4, studColor: '#ffffff' })
  }

  // 东南角乐高鸭子池塘
  buildLegoPond(batch, islandMaxX - 2.8, fenceMaxZ - 0.8, time)

  // 空中 3 朵缓缓飘过的乐高白云
  buildLegoCloud(batch, -14, 10.6, -9.5, time, 0.35)
  buildLegoCloud(batch, 6, 11.4, -4.0, time, 0.26)
  buildLegoCloud(batch, -2, 10.2, 8.5, time, 0.3)

  return {
    labels,
    anchorMap,
    islandBounds: {
      minX: islandMinX,
      maxX: islandMaxX,
      minZ: islandMinZ,
      maxZ: islandMaxZ,
    },
  }
}
