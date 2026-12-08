/**
 * BIU 小岛核心 3D 视觉 IP（真 3D 立体潮玩果冻体 · 100% 对应 BIU 原生 Agent Mascot）：
 * - 真实 Agent 钓手模式（传入 `mascot`）：
 *   1. 将 Agent 对应的 18 种 BIU 矢量轮廓（优先 `window.GROK_GEO.shapes[shape]`，缺失时使用内置等价路径）
 *      解析为 `THREE.Shape`，经大圆角斜切挤出 + 前后枕面微鼓塑形，生成饱满 Q 弹的真 3D 盲盒手办躯干；
 *   2. 将 BIU 同款 11 色系 4 光团极光渐变烘焙为轻量 256×256 `CanvasTexture`，驱动 `MeshStandardMaterial`
 *      （真实吃阳光/落日/夜海光照与地面投影，同时夜海保留柔和珠光自发光不发灰）；
 *   3. 按精选眼型（`[1, 2, 3, 10, 11, 19]`）的比例、位置与倾角在 3D 躯干正面摆放两颗微凸洁白立体眼 + 淡粉 3D 腮红，
 *      搭配 3D 小手臂持竿、背负编织鱼篓与轻巧俏皮 3D 钓帽，支持周期性 3D 眨眼与 Q 弹挤压动画；
 * - 经典 NPC 模式（未传 `mascot`，如快艇船长 / 施工小 Biu）：保留圆润 3D 果冻团子造型与配饰帽。
 * - 全几何体与极光贴图按 key 全局缓存，update() 严格零分配，60fps 稳定丝滑。
 */
import * as THREE from 'three'
import type { AgentMascot, AgentMascotColor, AgentMascotShape } from '../shared/types.ts'
import { AGENT_MASCOT_REST_EYES, AGENT_MASCOT_SWATCH } from '../shared/types.ts'
import { buildAgentMascotMesh, fallbackShapePath, type GrokGeoData } from './mascot-avatar.tsx'
import type { AtollMaterialLibrary } from './pbr-textures.ts'

export type BiuBlobHat =
  | 'straw'
  | 'bucket'
  | 'goggles'
  | 'captain'
  | 'hardhat'
  | 'bamboo'
  | 'hachimaki'
  | 'beanie'
  | 'sailor'
  | 'tibetan'
  | 'shaanbei'
  | 'doppa'
  | 'none'

export interface BiuBlobRig {
  /** 根容器（用于放置位置与朝向） */
  root: THREE.Group
  /** 弹性缩放容器（所有 Q 弹 squash & stretch 动画施加在此节点，底部原点 y=0 严丝合缝贴地） */
  squashGroup: THREE.Group
  /** 兼容保留字段（真 3D 角色不再做纸片公告板翻转，始终为 null） */
  billboardPivot: THREE.Group | null
  /** 3D 身体网格 */
  bodyMesh: THREE.Mesh
  /** 左/右 3D 立体白眼节点（支持眨眼 scale.y 压扁动画） */
  leftEye: THREE.Object3D | null
  rightEye: THREE.Object3D | null
  /** 左右 3D 腮红节点（用于热更新换形时贴合新身体正面） */
  leftCheek: THREE.Object3D | null
  rightCheek: THREE.Object3D | null
  /** 兼容保留字段 */
  openSpriteTex: THREE.CanvasTexture | null
  blinkSpriteTex: THREE.CanvasTexture | null
  spriteMat: THREE.MeshBasicMaterial | null
  /** 右侧手臂/小鳍枢轴（用于握鱼竿或挥动施工小木锤） */
  rightArmPivot: THREE.Group
  /** 左侧手臂/小鳍枢轴 */
  leftArmPivot: THREE.Group
  /** 背部编织鱼篓挂载节点 */
  creelMesh: THREE.Object3D | null
  /** 帽子挂点容器 */
  hatMount: THREE.Group
  /** 3D 身体 PBR 材质（挂极光渐变贴图或纯色珠光） */
  bodyMat: THREE.MeshStandardMaterial
  /** 手臂纯色 PBR 材质（与极光主色呼应） */
  armMat: THREE.MeshStandardMaterial
  /** 当前应用的吉祥物签名（用于检测变更与 GROK_GEO 加载完成后的热升级） */
  mascotKey: string
  /** 眨眼相位偏移 */
  blinkPhase: number
}

interface SharedBlobGeos {
  body: THREE.LatheGeometry
  eye: THREE.SphereGeometry
  cheek: THREE.SphereGeometry
  arm: THREE.CapsuleGeometry
  creel: THREE.LatheGeometry
  strawBrim: THREE.CylinderGeometry
  strawCrown: THREE.CylinderGeometry
  strawBand: THREE.TorusGeometry
  bucketBrim: THREE.CylinderGeometry
  bucketCrown: THREE.CylinderGeometry
  goggleStrap: THREE.TorusGeometry
  goggleRim: THREE.TorusGeometry
  goggleLens: THREE.SphereGeometry
  goggleBridge: THREE.CapsuleGeometry
  capCrown: THREE.CylinderGeometry
  capVisor: THREE.BoxGeometry
  capBadge: THREE.SphereGeometry
  hardhatDome: THREE.SphereGeometry
  hardhatBrim: THREE.CylinderGeometry
  hardhatRidge: THREE.BoxGeometry
  bambooCone: THREE.ConeGeometry
  bambooCap: THREE.ConeGeometry
  bambooRim: THREE.TorusGeometry
  bambooTie: THREE.SphereGeometry
  bambooCord: THREE.CylinderGeometry
  hachimakiBand: THREE.TorusGeometry
  hachimakiAccent: THREE.TorusGeometry
  hachimakiDisc: THREE.CylinderGeometry
  hachimakiKnot: THREE.SphereGeometry
  hachimakiTail: THREE.BoxGeometry
  beanieDome: THREE.SphereGeometry
  beanieCuff: THREE.TorusGeometry
  beanieStripe: THREE.TorusGeometry
  beaniePom: THREE.SphereGeometry
  sailorCrown: THREE.CylinderGeometry
  sailorTopRim: THREE.TorusGeometry
  sailorBand: THREE.TorusGeometry
  sailorTail: THREE.BoxGeometry
  // 🇨🇳 藏式红檐金边毡帽（四川九寨沟）
  tibetanCrown: THREE.CylinderGeometry
  tibetanBrim: THREE.LatheGeometry
  tibetanGoldRim: THREE.TorusGeometry
  tibetanGoldBand: THREE.TorusGeometry
  tibetanTurquoise: THREE.SphereGeometry
  tibetanSideBead: THREE.SphereGeometry
  tibetanTopKnot: THREE.SphereGeometry
  // 🇨🇳 陕北白羊肚手巾（陕晋黄河）
  shaanbeiWrap: THREE.TorusGeometry
  shaanbeiUpperFold: THREE.TorusGeometry
  shaanbeiEdge: THREE.TorusGeometry
  shaanbeiKnot: THREE.SphereGeometry
  shaanbeiEar: THREE.CapsuleGeometry
  // 🇨🇳 新疆花帽朵帕（新疆赛里木湖）
  doppaBody: THREE.CylinderGeometry
  doppaCrownPeak: THREE.ConeGeometry
  doppaCornerTip: THREE.ConeGeometry
  doppaTrimBand: THREE.CylinderGeometry
  doppaDiamond: THREE.OctahedronGeometry
  doppaTopStar: THREE.OctahedronGeometry
  hammerHandle: THREE.CylinderGeometry
  hammerHead: THREE.CylinderGeometry
}

interface Mascot3DShapeEntry {
  geometry: THREE.BufferGeometry
  minX: number
  maxX: number
  minY: number
  maxY: number
  frontZ: number
  backZ: number
  /** SVG 坐标 -> 3D 世界坐标的精确映射参数 */
  svgCenterX: number
  svgCenterY: number
  svgScale: number
  worldCenterY: number
}

interface EyePlacementSpec {
  /** 相对脸部中心的归一化坐标（单位：SVG 像素，Y 向下为正） */
  dx: number
  dy: number
  /** 宽/高（SVG 像素） */
  w: number
  h: number
  /** Z 轴倾角（弧度，SVG 坐标系下顺时针为正） */
  tiltRad: number
}

let sharedBlobGeos: SharedBlobGeos | null = null
const mascot3DGeoCache = new Map<string, Mascot3DShapeEntry>()
const mascotAuroraTexCache = new Map<string, THREE.CanvasTexture>()

/** 6 种精选眼型的精确预烘焙度量（当 GROK_GEO 尚未加载时也能精准还原每种眼型神态） */
const CURATED_EYE_FALLBACK: Record<number, readonly [EyePlacementSpec, EyePlacementSpec]> = {
  // #1 BIU 品牌经典灵动椭圆双眸
  1: [
    { dx: -29.5, dy: 6, w: 31, h: 58, tiltRad: -0.18 },
    { dx: 29.5, dy: -5, w: 30, h: 59, tiltRad: -0.15 },
  ],
  // #2 元气大长眼
  2: [
    { dx: -33, dy: -5, w: 46, h: 78, tiltRad: 0.2 },
    { dx: 33, dy: 5, w: 44, h: 76, tiltRad: 0.22 },
  ],
  // #3 呆萌圆大眼
  3: [
    { dx: -34, dy: 8, w: 46, h: 54, tiltRad: -0.1 },
    { dx: 34, dy: -6, w: 52, h: 54, tiltRad: 0.08 },
  ],
  // #10 清秀标准居中竖眼
  10: [
    { dx: -29, dy: -6, w: 33, h: 61, tiltRad: 0.18 },
    { dx: 29, dy: 6, w: 31, h: 61, tiltRad: 0.18 },
  ],
  // #11 饱满大方明亮长眼
  11: [
    { dx: -32, dy: 7, w: 44, h: 80, tiltRad: -0.22 },
    { dx: 32, dy: -7, w: 46, h: 81, tiltRad: -0.22 },
  ],
  // #19 乖巧中号椭圆眼
  19: [
    { dx: -29, dy: 5, w: 31, h: 60, tiltRad: -0.19 },
    { dx: 29, dy: -5, w: 33, h: 60, tiltRad: -0.18 },
  ],
}

/** 不同 3D 造型的脸部偏移微调（与 GROK_GEO.shapes[shape].face 一致） */
const FALLBACK_FACE_TUNE: Partial<
  Record<AgentMascotShape, { x?: number; y?: number; sx?: number; sy?: number; eye?: number }>
> = {
  pebble: { x: 2, y: 0, sx: 0.96, sy: 0.88, eye: 1 },
  bean: { x: 0, y: 0, sx: 0.78, sy: 0.9, eye: 0.88 },
  egg: { x: 0, y: 4, sx: 0.8, sy: 0.95, eye: 0.92 },
  tablet: { x: 0, y: 0, sx: 0.94, sy: 0.72, eye: 0.84 },
  capsule: { x: 0, y: 0, sx: 0.7, sy: 0.92, eye: 0.84 },
  cylinder: { x: 0, y: 0, sx: 0.86, sy: 0.96, eye: 0.96 },
  hex: { x: 0, y: 0, sx: 0.9, sy: 0.9, eye: 0.96 },
  gem: { x: 0, y: -4, sx: 0.88, sy: 0.88, eye: 0.94 },
  crystal: { x: 0, y: -2, sx: 0.74, sy: 0.88, eye: 0.86 },
  wedge: { x: 0, y: 24, sx: 0.7, sy: 0.72, eye: 0.8 },
  shield: { x: 0, y: -6, sx: 0.82, sy: 0.94, eye: 0.92 },
  dome: { x: 0, y: 8, sx: 0.86, sy: 0.74, eye: 0.84 },
  arch: { x: 0, y: 4, sx: 0.72, sy: 0.94, eye: 0.86 },
  cloud: { x: 0, y: 6, sx: 0.82, sy: 0.74, eye: 0.82 },
  teardrop: { x: 0, y: 20, sx: 0.8, sy: 0.8, eye: 0.88 },
  leaf: { x: 0, y: 2, sx: 0.76, sy: 0.9, eye: 0.88 },
}

function getSharedBlobGeos(): SharedBlobGeos {
  if (sharedBlobGeos) return sharedBlobGeos

  // 软萌饱满略微上收的丝滑高模果冻团子轮廓（经典 NPC 使用：Catmull-Rom 细密样条 + 40 径向分段）
  const rawProfile = new THREE.SplineCurve([
    new THREE.Vector2(0.001, 0.0),
    new THREE.Vector2(0.24, 0.012),
    new THREE.Vector2(0.37, 0.12),
    new THREE.Vector2(0.415, 0.30),
    new THREE.Vector2(0.395, 0.50),
    new THREE.Vector2(0.325, 0.68),
    new THREE.Vector2(0.205, 0.80),
    new THREE.Vector2(0.082, 0.848),
    new THREE.Vector2(0.001, 0.858),
  ])
  const pts = rawProfile.getPoints(28)
  pts[0].set(0.001, 0.0)
  pts[pts.length - 1].set(0.001, 0.858)
  const body = new THREE.LatheGeometry(pts, 40)
  body.computeVertexNormals()

  // 高细分丝滑微凸立体白眼（近景特写完全无折线）
  const eye = new THREE.SphereGeometry(0.068, 24, 18)
  eye.scale(0.64, 1.42, 0.42)

  // 柔润椭球腮红（近景平滑圆润）
  const cheek = new THREE.SphereGeometry(0.044, 20, 14)
  cheek.scale(1.28, 0.72, 0.36)

  const arm = new THREE.CapsuleGeometry(0.056, 0.13, 10, 20)

  const creelPts = [
    new THREE.Vector2(0.001, 0),
    new THREE.Vector2(0.105, 0.02),
    new THREE.Vector2(0.145, 0.14),
    new THREE.Vector2(0.125, 0.27),
    new THREE.Vector2(0.095, 0.30),
  ]
  const creel = new THREE.LatheGeometry(creelPts, 24)

  // 藏式红檐高翘毡帽帽檐旋转体（外展微卷高檐，质感饱满）
  const tibetanBrimPts = [
    new THREE.Vector2(0.215, -0.015),
    new THREE.Vector2(0.305, -0.005),
    new THREE.Vector2(0.375, 0.045),
    new THREE.Vector2(0.395, 0.115),
    new THREE.Vector2(0.365, 0.125),
    new THREE.Vector2(0.295, 0.045),
    new THREE.Vector2(0.225, 0.025),
  ]
  const tibetanBrim = new THREE.LatheGeometry(tibetanBrimPts, 32)
  tibetanBrim.computeVertexNormals()

  // 微凸穹面护目镜镜片（近景光滑圆润带高光，彻底告别 10 边形多边形饼）
  const goggleLens = new THREE.SphereGeometry(0.062, 24, 16)
  goggleLens.scale(1.0, 1.0, 0.34)

  const doppaDiamond = new THREE.OctahedronGeometry(0.042, 0)
  doppaDiamond.scale(1.15, 0.92, 0.42)

  const doppaTopStar = new THREE.OctahedronGeometry(0.048, 0)
  doppaTopStar.scale(1.1, 0.65, 1.1)

  sharedBlobGeos = {
    body,
    eye,
    cheek,
    arm,
    creel,
    strawBrim: new THREE.CylinderGeometry(0.42, 0.46, 0.038, 32),
    strawCrown: new THREE.CylinderGeometry(0.18, 0.24, 0.18, 28),
    strawBand: new THREE.TorusGeometry(0.225, 0.022, 12, 32),
    bucketBrim: new THREE.CylinderGeometry(0.30, 0.36, 0.075, 32),
    bucketCrown: new THREE.CylinderGeometry(0.195, 0.235, 0.175, 28),
    goggleStrap: new THREE.TorusGeometry(0.255, 0.022, 14, 42),
    goggleRim: new THREE.TorusGeometry(0.068, 0.017, 16, 36),
    goggleLens,
    goggleBridge: new THREE.CapsuleGeometry(0.014, 0.036, 6, 12),
    capCrown: new THREE.CylinderGeometry(0.23, 0.195, 0.14, 28),
    capVisor: new THREE.BoxGeometry(0.30, 0.03, 0.20),
    capBadge: new THREE.SphereGeometry(0.032, 16, 12),
    hardhatDome: new THREE.SphereGeometry(0.28, 28, 18, 0, Math.PI * 2, 0, Math.PI * 0.56),
    hardhatBrim: new THREE.CylinderGeometry(0.33, 0.35, 0.036, 28),
    hardhatRidge: new THREE.BoxGeometry(0.08, 0.07, 0.42),
    bambooCone: new THREE.ConeGeometry(0.50, 0.25, 32),
    bambooCap: new THREE.ConeGeometry(0.11, 0.075, 20),
    bambooRim: new THREE.TorusGeometry(0.495, 0.019, 12, 36),
    bambooTie: new THREE.SphereGeometry(0.038, 14, 10),
    bambooCord: new THREE.CylinderGeometry(0.011, 0.011, 0.14, 10),
    hachimakiBand: new THREE.TorusGeometry(0.275, 0.042, 14, 36),
    hachimakiAccent: new THREE.TorusGeometry(0.284, 0.02, 12, 36),
    hachimakiDisc: new THREE.CylinderGeometry(0.052, 0.052, 0.02, 24),
    hachimakiKnot: new THREE.SphereGeometry(0.05, 16, 12),
    hachimakiTail: new THREE.BoxGeometry(0.064, 0.22, 0.018),
    beanieDome: new THREE.SphereGeometry(0.285, 28, 18, 0, Math.PI * 2, 0, Math.PI * 0.62),
    beanieCuff: new THREE.TorusGeometry(0.272, 0.056, 14, 36),
    beanieStripe: new THREE.TorusGeometry(0.256, 0.018, 12, 32),
    beaniePom: new THREE.SphereGeometry(0.092, 18, 14),
    sailorCrown: new THREE.CylinderGeometry(0.30, 0.23, 0.13, 32),
    sailorTopRim: new THREE.TorusGeometry(0.276, 0.036, 14, 36),
    sailorBand: new THREE.TorusGeometry(0.232, 0.028, 12, 32),
    sailorTail: new THREE.BoxGeometry(0.042, 0.15, 0.014),
    tibetanCrown: new THREE.CylinderGeometry(0.185, 0.232, 0.22, 32),
    tibetanBrim,
    tibetanGoldRim: new THREE.TorusGeometry(0.382, 0.02, 14, 36),
    tibetanGoldBand: new THREE.TorusGeometry(0.232, 0.022, 12, 32),
    tibetanTurquoise: new THREE.SphereGeometry(0.046, 16, 12),
    tibetanSideBead: new THREE.SphereGeometry(0.026, 12, 10),
    tibetanTopKnot: new THREE.SphereGeometry(0.044, 14, 10),
    shaanbeiWrap: new THREE.TorusGeometry(0.275, 0.052, 14, 36),
    shaanbeiUpperFold: new THREE.TorusGeometry(0.245, 0.044, 14, 32),
    shaanbeiEdge: new THREE.TorusGeometry(0.285, 0.016, 12, 36),
    shaanbeiKnot: new THREE.SphereGeometry(0.056, 16, 12),
    shaanbeiEar: new THREE.CapsuleGeometry(0.036, 0.12, 8, 16),
    doppaBody: new THREE.CylinderGeometry(0.278, 0.242, 0.165, 4),
    doppaCrownPeak: new THREE.ConeGeometry(0.278, 0.095, 4),
    doppaCornerTip: new THREE.ConeGeometry(0.052, 0.092, 4),
    doppaTrimBand: new THREE.CylinderGeometry(0.256, 0.248, 0.036, 4),
    doppaDiamond,
    doppaTopStar,
    hammerHandle: new THREE.CylinderGeometry(0.024, 0.028, 0.42, 12),
    hammerHead: new THREE.CylinderGeometry(0.065, 0.065, 0.22, 16),
  }
  return sharedBlobGeos
}

// ============================================================================
// 纯 TS 轻量 SVG Path -> THREE.Shape 解析器（支持 M / L / H / V / C / Q / Z）
// ============================================================================

function svgPathToThreeShape(pathStr: string): THREE.Shape | null {
  const tokens = pathStr.match(/[MmLlHhVvCcQqZz]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g)
  if (!tokens || tokens.length < 3) return null

  const shape = new THREE.Shape()
  let idx = 0
  let cmd = ''
  let cx = 0
  let cy = 0
  let sx = 0
  let sy = 0
  let hasMove = false

  const isCmd = (t: string) => /^[A-Za-z]$/.test(t)
  const readNum = () => {
    const raw = tokens[idx++]
    return raw !== undefined ? Number.parseFloat(raw) : 0
  }

  // SVG Y 向下，Three.js Y 向上，这里直接翻转 Y（-y）
  while (idx < tokens.length) {
    if (isCmd(tokens[idx])) {
      cmd = tokens[idx++]
    }
    if (!cmd) break

    if (cmd === 'M' || cmd === 'm') {
      const rel = cmd === 'm'
      const x = readNum() + (rel ? cx : 0)
      const y = readNum() + (rel ? cy : 0)
      shape.moveTo(x, -y)
      cx = x
      cy = y
      sx = x
      sy = y
      hasMove = true
      cmd = rel ? 'l' : 'L'
    } else if (cmd === 'L' || cmd === 'l') {
      const rel = cmd === 'l'
      const x = readNum() + (rel ? cx : 0)
      const y = readNum() + (rel ? cy : 0)
      shape.lineTo(x, -y)
      cx = x
      cy = y
    } else if (cmd === 'H' || cmd === 'h') {
      const rel = cmd === 'h'
      const x = readNum() + (rel ? cx : 0)
      shape.lineTo(x, -cy)
      cx = x
    } else if (cmd === 'V' || cmd === 'v') {
      const rel = cmd === 'v'
      const y = readNum() + (rel ? cy : 0)
      shape.lineTo(cx, -y)
      cy = y
    } else if (cmd === 'C' || cmd === 'c') {
      const rel = cmd === 'c'
      const x1 = readNum() + (rel ? cx : 0)
      const y1 = readNum() + (rel ? cy : 0)
      const x2 = readNum() + (rel ? cx : 0)
      const y2 = readNum() + (rel ? cy : 0)
      const x = readNum() + (rel ? cx : 0)
      const y = readNum() + (rel ? cy : 0)
      shape.bezierCurveTo(x1, -y1, x2, -y2, x, -y)
      cx = x
      cy = y
    } else if (cmd === 'Q' || cmd === 'q') {
      const rel = cmd === 'q'
      const x1 = readNum() + (rel ? cx : 0)
      const y1 = readNum() + (rel ? cy : 0)
      const x = readNum() + (rel ? cx : 0)
      const y = readNum() + (rel ? cy : 0)
      shape.quadraticCurveTo(x1, -y1, x, -y)
      cx = x
      cy = y
    } else if (cmd === 'Z' || cmd === 'z') {
      shape.closePath()
      cx = sx
      cy = sy
      cmd = ''
    } else {
      break
    }
  }

  return hasMove ? shape : null
}

// ============================================================================
// 真 3D 饱满充气盲盒手办躯干生成器（按 shape 缓存，零每帧开销）
// ============================================================================

function getMascot3DGeometry(shapeName: AgentMascotShape): Mascot3DShapeEntry {
  const grokGeo = typeof window !== 'undefined' ? window.GROK_GEO : undefined
  const key = `${shapeName}:${grokGeo ? '1' : '0'}`
  const cached = mascot3DGeoCache.get(key)
  if (cached) return cached

  const pathStr = grokGeo?.shapes?.[shapeName]?.path || fallbackShapePath(shapeName)
  const rawShape = svgPathToThreeShape(pathStr) ?? svgPathToThreeShape(fallbackShapePath('blob'))!

  // 采样 2D 轮廓包围盒，把所有 18 种造型统一规整到约 0.84m 高的可爱手办比例
  const pts2d = rawShape.getPoints(32)
  let sMinX = Infinity
  let sMaxX = -Infinity
  let sMinY = Infinity
  let sMaxY = -Infinity
  for (const p of pts2d) {
    if (p.x < sMinX) sMinX = p.x
    if (p.x > sMaxX) sMaxX = p.x
    if (p.y < sMinY) sMinY = p.y
    if (p.y > sMaxY) sMaxY = p.y
  }
  const sW = Math.max(1, sMaxX - sMinX)
  const sH = Math.max(1, sMaxY - sMinY)
  const sCx = (sMinX + sMaxX) * 0.5
  const sCy = (sMinY + sMaxY) * 0.5 // 注意：此为翻转后的 -svgY

  // 规整目标总跨度 ~0.86m，与经典 3D 果冻小 Biu 高度完全协调
  const targetSpan = 0.85
  const svgScale = targetSpan / Math.max(sW, sH)

  // 将 2D 轮廓重采样为 72 点平滑闭环，做轻量拉普拉斯柔化并保证严格逆时针（CCW）绕序
  const normPts: Array<{ x: number; y: number }> = rawShape.getSpacedPoints(72).map((p) => ({
    x: (p.x - sCx) * svgScale,
    y: (p.y - sCy) * svgScale,
  }))
  if (
    normPts.length > 4 &&
    Math.hypot(
      normPts[0].x - normPts[normPts.length - 1].x,
      normPts[0].y - normPts[normPts.length - 1].y,
    ) < 1e-4
  ) {
    normPts.pop()
  }
  const smoothPasses = shapeName === 'hex' || shapeName === 'gem' || shapeName === 'crystal' ? 1 : 2
  for (let pass = 0; pass < smoothPasses; pass += 1) {
    const prev = normPts.map((p) => ({ x: p.x, y: p.y }))
    const n = prev.length
    for (let i = 0; i < n; i += 1) {
      const a = prev[(i - 1 + n) % n]
      const b = prev[i]
      const c = prev[(i + 1) % n]
      normPts[i].x = a.x * 0.22 + b.x * 0.56 + c.x * 0.22
      normPts[i].y = a.y * 0.22 + b.y * 0.56 + c.y * 0.22
    }
  }
  // 确保 2D 轮廓严格逆时针（有向面积 > 0），保证 3D 索引网格所有法线严格朝外
  let signedArea2 = 0
  for (let i = 0; i < normPts.length; i += 1) {
    const p0 = normPts[i]
    const p1 = normPts[(i + 1) % normPts.length]
    signedArea2 += p0.x * p1.y - p1.x * p0.y
  }
  if (signedArea2 < 0) {
    normPts.reverse()
  }

  // 真·丝滑超椭球充气枕面网格（全共享索引顶点 + 24 道纬环 × 72 周向分段）：
  // 彻底取代 ExtrudeGeometry 的非索引硬棱斜切与平顶长三角折痕，近景 500% 放大仍如泡泡玛特珠光搪胶手办般丝滑！
  const segCount = normPts.length
  const rings = 24
  const halfThick = 0.275
  const superExp = 2.35

  const positions: number[] = []
  const uvs: number[] = []
  const indices: number[] = []

  // 计算归一化轮廓包围盒，用于干净连续的极光 UV 映射
  let pMinX = Infinity
  let pMaxX = -Infinity
  let pMinY = Infinity
  let pMaxY = -Infinity
  for (let i = 0; i < segCount; i += 1) {
    const pt = normPts[i]
    if (pt.x < pMinX) pMinX = pt.x
    if (pt.x > pMaxX) pMaxX = pt.x
    if (pt.y < pMinY) pMinY = pt.y
    if (pt.y > pMaxY) pMaxY = pt.y
  }
  const pSpanX = Math.max(0.01, pMaxX - pMinX)
  const pSpanY = Math.max(0.01, pMaxY - pMinY)
  const liftY = -pMinY

  const pushVert = (vx: number, vy: number, vz: number) => {
    const wy = vy + liftY
    positions.push(vx, wy, vz)
    uvs.push(
      THREE.MathUtils.clamp((vx - pMinX) / pSpanX, 0, 1),
      THREE.MathUtils.clamp((vy - pMinY) / pSpanY, 0, 1),
    )
  }

  // 0 号顶点：正面极点 (0, 0, +halfThick)
  pushVert(0, 0, halfThick)

  // 中间 (rings - 1) 道光滑超椭球纬环（从正面 phi -> 0 平滑绕过饱满赤道轮廓到背面 phi -> PI）
  for (let r = 1; r < rings; r += 1) {
    const phi = (r / rings) * Math.PI
    const s = Math.sin(phi)
    const c = Math.cos(phi)
    const denom = Math.pow(
      Math.pow(Math.abs(s), superExp) + Math.pow(Math.abs(c), superExp),
      1 / superExp,
    )
    const radial = s / denom
    const zNorm = c / denom
    const vz = zNorm * halfThick
    for (let i = 0; i < segCount; i += 1) {
      const pt = normPts[i]
      pushVert(pt.x * radial, pt.y * radial, vz)
    }
  }

  // 末尾顶点：背面极点 (0, 0, -halfThick)
  const backPoleIdx = 1 + (rings - 1) * segCount
  pushVert(0, 0, -halfThick)

  // 正面极点扇形三角
  for (let i = 0; i < segCount; i += 1) {
    const iNext = (i + 1) % segCount
    indices.push(0, 1 + i, 1 + iNext)
  }

  // 中间环形连续平滑面片
  for (let r = 0; r < rings - 2; r += 1) {
    const rowA = 1 + r * segCount
    const rowB = rowA + segCount
    for (let i = 0; i < segCount; i += 1) {
      const iNext = (i + 1) % segCount
      const a0 = rowA + i
      const a1 = rowA + iNext
      const b0 = rowB + i
      const b1 = rowB + iNext
      indices.push(a0, b0, b1, a0, b1, a1)
    }
  }

  // 背面极点扇形三角
  const lastRow = 1 + (rings - 2) * segCount
  for (let i = 0; i < segCount; i += 1) {
    const iNext = (i + 1) % segCount
    indices.push(lastRow + i, backPoleIdx, lastRow + iNext)
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geo.setIndex(indices)
  geo.computeVertexNormals()
  geo.computeBoundingBox()
  const bb = geo.boundingBox!

  const entry: Mascot3DShapeEntry = {
    geometry: geo,
    minX: bb.min.x,
    maxX: bb.max.x,
    minY: bb.min.y,
    maxY: bb.max.y,
    frontZ: bb.max.z,
    backZ: Math.abs(bb.min.z),
    svgCenterX: sCx,
    svgCenterY: -sCy,
    svgScale,
    worldCenterY: liftY,
  }
  mascot3DGeoCache.set(key, entry)
  return entry
}

// ============================================================================
// BIU 4 光团极光渐变 PBR 贴图（按 color:shape 缓存，真实响应光照与环境反射）
// ============================================================================

function getMascotAuroraTexture(
  color: AgentMascotColor,
  shape: AgentMascotShape,
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null
  const key = `${color}:${shape}`
  const cached = mascotAuroraTexCache.get(key)
  if (cached) return cached

  const SIZE = 256
  const canvas = document.createElement('canvas')
  canvas.width = SIZE
  canvas.height = SIZE
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const mesh = buildAgentMascotMesh(color, shape)
  const baseGrad = ctx.createLinearGradient(0, 0, SIZE, SIZE)
  baseGrad.addColorStop(0, mesh.baseA)
  baseGrad.addColorStop(1, mesh.baseB)
  ctx.fillStyle = baseGrad
  ctx.fillRect(0, 0, SIZE, SIZE)

  for (const orb of mesh.orbs) {
    const ox = (orb.cx / 100) * SIZE
    const oy = (orb.cy / 100) * SIZE
    const r = (orb.r / 100) * SIZE
    const g = ctx.createRadialGradient(ox, oy, 0, ox, oy, r)
    g.addColorStop(0, orb.color)
    g.addColorStop(0.48, `${orb.color}88`)
    g.addColorStop(1, `${orb.color}00`)
    ctx.globalAlpha = orb.opacity
    ctx.fillStyle = g
    ctx.fillRect(0, 0, SIZE, SIZE)
  }
  ctx.globalAlpha = 1

  // 顶部柔润珠光提亮（让暗色系如 black/blue/violet 在 3D 光照下依然通透讨喜）
  const sheen = ctx.createRadialGradient(SIZE * 0.34, SIZE * 0.24, 0, SIZE * 0.34, SIZE * 0.24, SIZE * 0.72)
  sheen.addColorStop(0, 'rgba(255, 255, 255, 0.32)')
  sheen.addColorStop(0.5, 'rgba(255, 255, 255, 0.06)')
  sheen.addColorStop(1, 'rgba(0, 0, 0, 0.08)')
  ctx.fillStyle = sheen
  ctx.fillRect(0, 0, SIZE, SIZE)

  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.generateMipmaps = true
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.needsUpdate = true

  mascotAuroraTexCache.set(key, tex)
  return tex
}

// ============================================================================
// 3D 立体五官布局：精准还原精选 6 种眼型的位置、比例与俏皮倾角
// ============================================================================

function normalizeCuratedEyeIndex(eye: number): number {
  if ((AGENT_MASCOT_REST_EYES as readonly number[]).includes(eye)) return eye
  const idx = Math.abs(Math.floor(eye || 0)) % AGENT_MASCOT_REST_EYES.length
  return AGENT_MASCOT_REST_EYES[idx]
}

function measureEyePair(
  eyeIndex: number,
  grokGeo: GrokGeoData | undefined,
): readonly [EyePlacementSpec, EyePlacementSpec] {
  const safeEye = normalizeCuratedEyeIndex(eyeIndex)
  const frame = grokGeo?.eyes?.[safeEye]
  if (frame && frame.length >= 2 && frame[0].length >= 3 && frame[1].length >= 3) {
    const raw = [frame[0], frame[1]].map((poly) => {
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      let sx = 0
      let sy = 0
      for (const [px, py] of poly) {
        if (px < minX) minX = px
        if (px > maxX) maxX = px
        if (py < minY) minY = py
        if (py > maxY) maxY = py
        sx += px
        sy += py
      }
      const cx = sx / poly.length
      const cy = sy / poly.length
      // 主轴倾角（用于竖椭圆略微歪头的可爱神态）
      let cxx = 0
      let cyy = 0
      let cxy = 0
      for (const [px, py] of poly) {
        const dx = px - cx
        const dy = py - cy
        cxx += dx * dx
        cyy += dy * dy
        cxy += dx * dy
      }
      const majorAngle = 0.5 * Math.atan2(2 * cxy, cxx - cyy)
      // 相对垂直轴（PI/2）的偏角，限制在 ±0.28rad 内，保持灵动不夸张
      let tilt = majorAngle - Math.PI * 0.5
      while (tilt > Math.PI * 0.5) tilt -= Math.PI
      while (tilt < -Math.PI * 0.5) tilt += Math.PI
      tilt = THREE.MathUtils.clamp(tilt, -0.26, 0.26)
      return { cx, cy, w: maxX - minX, h: maxY - minY, tiltRad: tilt }
    })
    // 确保左眼在左、右眼在右，并将双眼整体居中到脸心，避免贴在 3D 曲面边缘穿帮
    raw.sort((a, b) => a.cx - b.cx)
    const midX = (raw[0].cx + raw[1].cx) * 0.5
    const midY = (raw[0].cy + raw[1].cy) * 0.5
    const specs: [EyePlacementSpec, EyePlacementSpec] = [
      {
        dx: raw[0].cx - midX,
        dy: raw[0].cy - midY,
        w: raw[0].w,
        h: raw[0].h,
        tiltRad: raw[0].tiltRad,
      },
      {
        dx: raw[1].cx - midX,
        dy: raw[1].cy - midY,
        w: raw[1].w,
        h: raw[1].h,
        tiltRad: raw[1].tiltRad,
      },
    ]
    return specs
  }
  return CURATED_EYE_FALLBACK[safeEye] ?? CURATED_EYE_FALLBACK[1]
}

function layoutMascotFaceAndAnchors(
  rig: BiuBlobRig,
  mascot: AgentMascot,
  shapeEntry: Mascot3DShapeEntry,
): void {
  const grokGeo = typeof window !== 'undefined' ? window.GROK_GEO : undefined
  const face = grokGeo?.shapes?.[mascot.shape]?.face ?? FALLBACK_FACE_TUNE[mascot.shape] ?? {}
  const eyeSpecs = measureEyePair(mascot.eye, grokGeo)

  const halfW = (shapeEntry.maxX - shapeEntry.minX) * 0.5
  const totalH = shapeEntry.maxY - shapeEntry.minY
  const faceSx = (face.sx ?? 1) * 1.04
  const faceSy = face.sy ?? 1
  const eyeScale = face.eye ?? 1
  const faceCenterX = (face.x ?? 0) * shapeEntry.svgScale
  const faceCenterY = shapeEntry.worldCenterY - (face.y ?? 0) * shapeEntry.svgScale + totalH * 0.03

  // 精确计算超椭球曲面在 (wx, wy) 处的真实前凸 Z，使 3D 立体眼和腮红严丝合缝贴合果冻曲面
  const surfaceZAt = (wx: number, wy: number) => {
    const rx = wx / Math.max(0.08, halfW)
    const ry = (wy - shapeEntry.worldCenterY) / Math.max(0.08, totalH * 0.5)
    const r = Math.min(0.95, Math.hypot(rx, ry))
    const p = 2.35
    return shapeEntry.frontZ * Math.pow(Math.max(0.02, 1 - Math.pow(r, p)), 1 / p)
  }

  const eyeNodes = [rig.leftEye, rig.rightEye]
  let avgEyeY = faceCenterY
  let maxEyeOffsetX = 0.14

  for (let i = 0; i < 2; i += 1) {
    const node = eyeNodes[i]
    const spec = eyeSpecs[i]
    if (!node) continue
    const rawX = faceCenterX + spec.dx * faceSx * shapeEntry.svgScale * 1.05
    const ex = THREE.MathUtils.clamp(rawX, -halfW * 0.56, halfW * 0.56)
    const ey = THREE.MathUtils.clamp(
      faceCenterY - spec.dy * faceSy * shapeEntry.svgScale * 0.85,
      shapeEntry.minY + totalH * 0.34,
      shapeEntry.maxY - totalH * 0.24,
    )
    const ez = surfaceZAt(ex, ey) + 0.012
    node.position.set(ex, ey, ez)

    // 基准 g.eye 宽度约 0.087m、高度约 0.193m，按真实眼型比例缩放，保持元气可爱的 3D 眼球感
    const targetW = THREE.MathUtils.clamp(spec.w * shapeEntry.svgScale * eyeScale * 0.92, 0.072, 0.135)
    const targetH = THREE.MathUtils.clamp(spec.h * shapeEntry.svgScale * eyeScale * 0.92, 0.115, 0.205)
    const sx = targetW / 0.087
    const sy = targetH / 0.193
    node.scale.set(sx, sy, Math.min(sx, sy) * 0.85)
    // 记录默认睁眼 Y 缩放，供眨眼动画平滑缩放
    node.userData.baseEyeScaleY = sy

    const yaw = ex < 0 ? -0.18 : 0.18
    node.rotation.set(-0.06, yaw, -spec.tiltRad)

    avgEyeY = i === 0 ? ey : (avgEyeY + ey) * 0.5
    maxEyeOffsetX = Math.max(maxEyeOffsetX, Math.abs(ex))
  }

  // 淡粉 3D 腮红贴合在双眼外侧略下方
  const cheekY = Math.max(shapeEntry.minY + totalH * 0.24, avgEyeY - 0.105)
  const cheekX = Math.min(halfW * 0.66, maxEyeOffsetX + 0.085)
  if (rig.leftCheek) {
    rig.leftCheek.position.set(-cheekX, cheekY, surfaceZAt(-cheekX, cheekY) + 0.005)
    rig.leftCheek.rotation.y = -0.24
  }
  if (rig.rightCheek) {
    rig.rightCheek.position.set(cheekX, cheekY, surfaceZAt(cheekX, cheekY) + 0.005)
    rig.rightCheek.rotation.y = 0.24
  }

  // 左右 3D 小手臂挂点贴合身体两侧腰腹
  const armY = shapeEntry.minY + totalH * 0.42
  const armX = Math.max(0.28, halfW * 0.92)
  rig.leftArmPivot.position.set(-armX, armY, 0.06)
  rig.rightArmPivot.position.set(armX, armY, 0.06)

  // 背部编织鱼篓紧贴背面
  if (rig.creelMesh) {
    rig.creelMesh.position.set(0, shapeEntry.minY + totalH * 0.24, -(shapeEntry.backZ + 0.05))
  }

  // 俏皮 3D 钓帽贴合各造型真实头顶高度，留足余量杜绝平顶造型帽檐穿模
  const flatTopShapes: readonly AgentMascotShape[] = ['squircle', 'tablet', 'cylinder', 'shield', 'arch']
  const hatLift = flatTopShapes.includes(mascot.shape) ? 0.015 : -0.012
  rig.hatMount.position.set(0, shapeEntry.maxY + hatLift, 0)
  rig.hatMount.scale.setScalar(0.84)
  rig.hatMount.rotation.set(-0.05, 0, -0.08)
}

export function populateBiuBlobHat(
  mount: THREE.Group,
  hat: BiuBlobHat,
  mats: AtollMaterialLibrary,
): void {
  while (mount.children.length > 0) {
    mount.remove(mount.children[0])
  }
  if (hat === 'none') return
  const g = getSharedBlobGeos()

  if (hat === 'straw') {
    const strawMat = new THREE.MeshStandardMaterial({ color: '#f4d378', roughness: 0.72, metalness: 0.02 })
    const ribbonMat = new THREE.MeshStandardMaterial({ color: '#e85d4a', roughness: 0.55 })
    const brim = new THREE.Mesh(g.strawBrim, strawMat)
    brim.castShadow = true
    mount.add(brim)
    const crown = new THREE.Mesh(g.strawCrown, strawMat)
    crown.position.y = 0.09
    crown.castShadow = true
    mount.add(crown)
    const band = new THREE.Mesh(g.strawBand, ribbonMat)
    band.rotation.x = Math.PI * 0.5
    band.position.y = 0.028
    mount.add(band)
    return
  }

  if (hat === 'bucket') {
    const hatMat = new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.65 })
    const bandMat = new THREE.MeshStandardMaterial({ color: '#14b8a6', roughness: 0.5 })
    const brim = new THREE.Mesh(g.bucketBrim, hatMat)
    brim.position.y = 0.01
    brim.castShadow = true
    mount.add(brim)
    const crown = new THREE.Mesh(g.bucketCrown, hatMat)
    crown.position.y = 0.1
    crown.castShadow = true
    mount.add(crown)
    const band = new THREE.Mesh(g.strawBand, bandMat)
    band.rotation.x = Math.PI * 0.5
    band.position.y = 0.045
    mount.add(band)
    return
  }

  if (hat === 'goggles') {
    const strapMat = new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.48, metalness: 0.12 })
    const rimMat = new THREE.MeshPhysicalMaterial({
      color: '#f5b025',
      roughness: 0.24,
      metalness: 0.52,
      clearcoat: 0.6,
      clearcoatRoughness: 0.2,
    })
    const lensMat = new THREE.MeshPhysicalMaterial({
      color: '#38bdf8',
      emissive: '#0284c7',
      emissiveIntensity: 0.28,
      roughness: 0.06,
      metalness: 0.14,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
    })
    const strap = new THREE.Mesh(g.goggleStrap, strapMat)
    strap.rotation.x = Math.PI * 0.5
    strap.scale.set(1.04, 0.92, 1.0)
    strap.position.y = -0.015
    mount.add(strap)
    const bridge = new THREE.Mesh(g.goggleBridge, strapMat)
    bridge.rotation.z = Math.PI * 0.5
    bridge.position.set(0, 0.018, 0.238)
    mount.add(bridge)
    for (const dir of [-1, 1]) {
      const rim = new THREE.Mesh(g.goggleRim, rimMat)
      rim.position.set(dir * 0.09, 0.018, 0.236)
      mount.add(rim)
      const lens = new THREE.Mesh(g.goggleLens, lensMat)
      lens.position.set(dir * 0.09, 0.018, 0.242)
      mount.add(lens)
    }
    return
  }

  if (hat === 'captain') {
    const whiteMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.45 })
    const navyMat = new THREE.MeshStandardMaterial({ color: '#1e3a5f', roughness: 0.5 })
    const goldMat = new THREE.MeshStandardMaterial({ color: '#fbbf24', roughness: 0.28, metalness: 0.65 })
    const crown = new THREE.Mesh(g.capCrown, whiteMat)
    crown.position.y = 0.085
    crown.castShadow = true
    mount.add(crown)
    const band = new THREE.Mesh(g.strawBand, navyMat)
    band.rotation.x = Math.PI * 0.5
    band.position.y = 0.028
    mount.add(band)
    const visor = new THREE.Mesh(g.capVisor, navyMat)
    visor.position.set(0, 0.015, 0.205)
    visor.rotation.x = 0.15
    mount.add(visor)
    const badge = new THREE.Mesh(g.capBadge, goldMat)
    badge.position.set(0, 0.09, 0.225)
    mount.add(badge)
    return
  }

  if (hat === 'bamboo') {
    // 🇨🇳 江南竹编斗笠（宽檐尖顶竹编帽 + 深棕包边环 + 朱红帽绳珠结）
    const weaveMat = new THREE.MeshStandardMaterial({
      color: '#dfc27c',
      roughness: 0.78,
      metalness: 0.02,
      side: THREE.DoubleSide,
    })
    const rimMat = new THREE.MeshStandardMaterial({ color: '#9c6e38', roughness: 0.72 })
    const redMat = new THREE.MeshStandardMaterial({
      color: '#dc2626',
      emissive: '#991b1b',
      emissiveIntensity: 0.12,
      roughness: 0.46,
    })
    const cone = new THREE.Mesh(g.bambooCone, weaveMat)
    cone.position.y = 0.135
    cone.castShadow = true
    mount.add(cone)
    const rim = new THREE.Mesh(g.bambooRim, rimMat)
    rim.rotation.x = Math.PI * 0.5
    rim.position.y = 0.015
    rim.castShadow = true
    mount.add(rim)
    const topCap = new THREE.Mesh(g.bambooCap, rimMat)
    topCap.position.y = 0.265
    topCap.castShadow = true
    mount.add(topCap)
    const midBand = new THREE.Mesh(g.strawBand, rimMat)
    midBand.rotation.x = Math.PI * 0.5
    midBand.position.y = 0.145
    mount.add(midBand)
    // 朱红下颌绳结与垂坠红点
    const chinDot = new THREE.Mesh(g.bambooTie, redMat)
    chinDot.position.set(0.14, -0.02, 0.25)
    mount.add(chinDot)
    const cord = new THREE.Mesh(g.bambooCord, redMat)
    cord.position.set(0.14, 0.03, 0.23)
    cord.rotation.z = 0.25
    mount.add(cord)
    return
  }

  if (hat === 'hachimaki') {
    // 🇯🇵 濑户内海红白和风祭典头巾（缠绕白巾 + 朱红拧绳饰带 + 正面红日圆徽 + 脑后双飘带）
    const whiteMat = new THREE.MeshStandardMaterial({ color: '#fffbf5', roughness: 0.62 })
    const redMat = new THREE.MeshStandardMaterial({
      color: '#dc2626',
      emissive: '#991b1b',
      emissiveIntensity: 0.16,
      roughness: 0.48,
    })
    const band = new THREE.Mesh(g.hachimakiBand, whiteMat)
    band.rotation.x = Math.PI * 0.5
    band.position.y = -0.025
    band.castShadow = true
    mount.add(band)
    const accent = new THREE.Mesh(g.hachimakiAccent, redMat)
    accent.rotation.x = Math.PI * 0.5
    accent.rotation.y = 0.08
    accent.position.y = -0.01
    mount.add(accent)
    const sunDisc = new THREE.Mesh(g.hachimakiDisc, redMat)
    sunDisc.rotation.x = Math.PI * 0.5
    sunDisc.position.set(0, -0.02, 0.312)
    mount.add(sunDisc)
    const knot = new THREE.Mesh(g.hachimakiKnot, whiteMat)
    knot.position.set(0, -0.02, -0.295)
    mount.add(knot)
    const tailL = new THREE.Mesh(g.hachimakiTail, whiteMat)
    tailL.position.set(-0.068, -0.10, -0.345)
    tailL.rotation.set(0.55, 0.16, -0.34)
    tailL.castShadow = true
    mount.add(tailL)
    const tailR = new THREE.Mesh(g.hachimakiTail, redMat)
    tailR.position.set(0.068, -0.10, -0.345)
    tailR.rotation.set(0.55, -0.16, 0.34)
    tailR.castShadow = true
    mount.add(tailR)
    return
  }

  if (hat === 'beanie') {
    // 🇳🇴 北欧红毛线帽（猩红针织帽顶 + 洁白罗纹翻边 + 藏蓝条纹 + 蓬松白毛球）
    const knitRedMat = new THREE.MeshStandardMaterial({
      color: '#c82832',
      emissive: '#7f1d1d',
      emissiveIntensity: 0.08,
      roughness: 0.88,
    })
    const snowWoolMat = new THREE.MeshStandardMaterial({
      color: '#f8fafc',
      emissive: '#e2e8f0',
      emissiveIntensity: 0.14,
      roughness: 0.9,
    })
    const nordicNavyMat = new THREE.MeshStandardMaterial({ color: '#1e3a5f', roughness: 0.84 })
    const dome = new THREE.Mesh(g.beanieDome, knitRedMat)
    dome.position.y = -0.03
    dome.castShadow = true
    mount.add(dome)
    const cuff = new THREE.Mesh(g.beanieCuff, snowWoolMat)
    cuff.rotation.x = Math.PI * 0.5
    cuff.position.y = -0.03
    cuff.castShadow = true
    mount.add(cuff)
    const stripe = new THREE.Mesh(g.beanieStripe, nordicNavyMat)
    stripe.rotation.x = Math.PI * 0.5
    stripe.position.y = 0.075
    mount.add(stripe)
    const pom = new THREE.Mesh(g.beaniePom, snowWoolMat)
    pom.position.y = 0.285
    pom.castShadow = true
    mount.add(pom)
    return
  }

  if (hat === 'sailor') {
    // 🇬🇷 爱琴海平顶水手帽（洁白平顶圆帽 + 圣托里尼钴蓝缎带 + 脑后双蓝带 + 金色小船锚点）
    const crispWhiteMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.42 })
    const cobaltMat = new THREE.MeshStandardMaterial({
      color: '#1d4ed8',
      emissive: '#1e3a8a',
      emissiveIntensity: 0.14,
      roughness: 0.48,
    })
    const goldMat = new THREE.MeshStandardMaterial({
      color: '#fbbf24',
      emissive: '#b45309',
      emissiveIntensity: 0.2,
      roughness: 0.24,
      metalness: 0.72,
    })
    const crown = new THREE.Mesh(g.sailorCrown, crispWhiteMat)
    crown.position.y = 0.068
    crown.castShadow = true
    mount.add(crown)
    const topRim = new THREE.Mesh(g.sailorTopRim, crispWhiteMat)
    topRim.rotation.x = Math.PI * 0.5
    topRim.position.y = 0.128
    topRim.castShadow = true
    mount.add(topRim)
    const band = new THREE.Mesh(g.sailorBand, cobaltMat)
    band.rotation.x = Math.PI * 0.5
    band.position.y = 0.018
    mount.add(band)
    const anchorDot = new THREE.Mesh(g.capBadge, goldMat)
    anchorDot.position.set(0, 0.025, 0.258)
    mount.add(anchorDot)
    for (const dir of [-1, 1]) {
      const ribbon = new THREE.Mesh(g.sailorTail, cobaltMat)
      ribbon.position.set(dir * 0.046, -0.055, -0.255)
      ribbon.rotation.set(0.42, 0, dir * 0.22)
      mount.add(ribbon)
    }
    return
  }

  if (hat === 'tibetan') {
    // 🇨🇳 藏式红檐金边毡帽（四川九寨沟：深红高檐 + 金色织锦滚边 + 青绿松石宝石点缀）
    const crimsonFeltMat = new THREE.MeshStandardMaterial({
      color: '#a81c24',
      emissive: '#6e0f16',
      emissiveIntensity: 0.12,
      roughness: 0.72,
      metalness: 0.04,
    })
    const darkBurgundyMat = new THREE.MeshStandardMaterial({
      color: '#6b121b',
      roughness: 0.78,
      metalness: 0.04,
    })
    const goldBrocadeMat = new THREE.MeshStandardMaterial({
      color: '#fbbf24',
      emissive: '#b45309',
      emissiveIntensity: 0.22,
      roughness: 0.26,
      metalness: 0.74,
    })
    const turquoiseMat = new THREE.MeshStandardMaterial({
      color: '#2dd4bf',
      emissive: '#0d9488',
      emissiveIntensity: 0.34,
      roughness: 0.22,
      metalness: 0.16,
    })
    const brim = new THREE.Mesh(g.tibetanBrim, crimsonFeltMat)
    brim.position.y = 0.005
    brim.castShadow = true
    mount.add(brim)
    const crown = new THREE.Mesh(g.tibetanCrown, darkBurgundyMat)
    crown.position.y = 0.115
    crown.castShadow = true
    mount.add(crown)
    const goldRim = new THREE.Mesh(g.tibetanGoldRim, goldBrocadeMat)
    goldRim.rotation.x = Math.PI * 0.5
    goldRim.position.y = 0.122
    mount.add(goldRim)
    const goldBand = new THREE.Mesh(g.tibetanGoldBand, goldBrocadeMat)
    goldBand.rotation.x = Math.PI * 0.5
    goldBand.position.y = 0.052
    mount.add(goldBand)
    const topKnot = new THREE.Mesh(g.tibetanTopKnot, goldBrocadeMat)
    topKnot.position.y = 0.242
    topKnot.castShadow = true
    mount.add(topKnot)
    // 正面镶嵌青绿松石主珠 + 左右伴珠
    const centerGem = new THREE.Mesh(g.tibetanTurquoise, turquoiseMat)
    centerGem.position.set(0, 0.095, 0.238)
    centerGem.scale.set(1.1, 0.92, 0.65)
    mount.add(centerGem)
    for (const dir of [-1, 1]) {
      const sideGem = new THREE.Mesh(g.tibetanSideBead, turquoiseMat)
      sideGem.position.set(dir * 0.095, 0.088, 0.215)
      mount.add(sideGem)
    }
    return
  }

  if (hat === 'shaanbei') {
    // 🇨🇳 陕北白羊肚手巾（陕晋黄河：洁白双层缠绕头巾 + 额前双耳俏皮蝴蝶结）
    const towelWhiteMat = new THREE.MeshStandardMaterial({
      color: '#fbfbf9',
      emissive: '#e7e5e4',
      emissiveIntensity: 0.12,
      roughness: 0.86,
      metalness: 0.02,
    })
    const towelCreamMat = new THREE.MeshStandardMaterial({
      color: '#efeae0',
      roughness: 0.9,
      metalness: 0.02,
    })
    const wrap = new THREE.Mesh(g.shaanbeiWrap, towelWhiteMat)
    wrap.rotation.x = Math.PI * 0.5
    wrap.position.y = -0.015
    wrap.castShadow = true
    mount.add(wrap)
    const upperFold = new THREE.Mesh(g.shaanbeiUpperFold, towelWhiteMat)
    upperFold.rotation.x = Math.PI * 0.5
    upperFold.rotation.y = 0.08
    upperFold.position.y = 0.052
    upperFold.castShadow = true
    mount.add(upperFold)
    const edgeRing = new THREE.Mesh(g.shaanbeiEdge, towelCreamMat)
    edgeRing.rotation.x = Math.PI * 0.5
    edgeRing.position.y = -0.045
    mount.add(edgeRing)
    // 额前中心结 + 左右俏皮翘起的白羊肚双耳
    const frontKnot = new THREE.Mesh(g.shaanbeiKnot, towelWhiteMat)
    frontKnot.position.set(0, 0.025, 0.305)
    frontKnot.castShadow = true
    mount.add(frontKnot)
    for (const dir of [-1, 1]) {
      const ear = new THREE.Mesh(g.shaanbeiEar, towelWhiteMat)
      ear.position.set(dir * 0.095, 0.078, 0.315)
      ear.rotation.set(0.28, dir * 0.22, -dir * 0.68)
      ear.castShadow = true
      mount.add(ear)
    }
    return
  }

  if (hat === 'doppa') {
    // 🇨🇳 新疆花帽朵帕（新疆赛里木湖：墨绿靛蓝四棱尖角花帽 + 金白几何绣纹）
    const emeraldIndigoMat = new THREE.MeshStandardMaterial({
      color: '#0f4c5c',
      emissive: '#0c3645',
      emissiveIntensity: 0.14,
      roughness: 0.64,
      metalness: 0.06,
    })
    const deepTealMat = new THREE.MeshStandardMaterial({
      color: '#115e59',
      emissive: '#0f3f3c',
      emissiveIntensity: 0.14,
      roughness: 0.6,
      metalness: 0.06,
    })
    const whiteEmbroideryMat = new THREE.MeshStandardMaterial({
      color: '#f8fafc',
      emissive: '#e2e8f0',
      emissiveIntensity: 0.2,
      roughness: 0.4,
    })
    const goldEmbroideryMat = new THREE.MeshStandardMaterial({
      color: '#fbbf24',
      emissive: '#b45309',
      emissiveIntensity: 0.22,
      roughness: 0.28,
      metalness: 0.68,
    })

    const body = new THREE.Mesh(g.doppaBody, emeraldIndigoMat)
    body.position.y = 0.072
    body.rotation.y = Math.PI * 0.25
    body.castShadow = true
    mount.add(body)

    const peak = new THREE.Mesh(g.doppaCrownPeak, deepTealMat)
    peak.position.y = 0.202
    peak.rotation.y = Math.PI * 0.25
    peak.castShadow = true
    mount.add(peak)

    // 底部金色几何包边
    const trim = new THREE.Mesh(g.doppaTrimBand, goldEmbroideryMat)
    trim.position.y = 0.002
    trim.rotation.y = Math.PI * 0.25
    mount.add(trim)

    // 四棱微翘尖角（新疆朵帕标志性四棱轮廓）
    for (let i = 0; i < 4; i += 1) {
      const cornerAng = (i / 4) * Math.PI * 2 + Math.PI * 0.25
      const tip = new THREE.Mesh(g.doppaCornerTip, deepTealMat)
      tip.position.set(Math.cos(cornerAng) * 0.235, 0.175, Math.sin(cornerAng) * 0.235)
      tip.rotation.set(Math.sin(cornerAng) * 0.26, -cornerAng, -Math.cos(cornerAng) * 0.26)
      tip.castShadow = true
      mount.add(tip)

      // 四面中心洁白巴旦木几何花纹 + 金色菱形点缀
      const faceAng = (i / 4) * Math.PI * 2
      const faceX = Math.sin(faceAng) * 0.195
      const faceZ = Math.cos(faceAng) * 0.195
      const whiteMotif = new THREE.Mesh(g.doppaDiamond, whiteEmbroideryMat)
      whiteMotif.position.set(faceX, 0.088, faceZ)
      whiteMotif.rotation.y = faceAng
      mount.add(whiteMotif)

      const goldDot = new THREE.Mesh(g.doppaDiamond, goldEmbroideryMat)
      goldDot.position.set(faceX * 1.04, 0.088, faceZ * 1.04)
      goldDot.rotation.y = faceAng
      goldDot.scale.setScalar(0.55)
      mount.add(goldDot)
    }

    const topStar = new THREE.Mesh(g.doppaTopStar, goldEmbroideryMat)
    topStar.position.y = 0.256
    topStar.rotation.y = Math.PI * 0.25
    mount.add(topStar)
    return
  }

  // 'hardhat' — 装修小 Biu 工匠亮黄安全帽
  const yellowMat = new THREE.MeshStandardMaterial({
    color: '#facc15',
    emissive: '#ca8a04',
    emissiveIntensity: 0.12,
    roughness: 0.28,
    metalness: 0.08,
  })
  const dome = new THREE.Mesh(g.hardhatDome, yellowMat)
  dome.position.y = -0.02
  dome.castShadow = true
  mount.add(dome)
  const brim = new THREE.Mesh(g.hardhatBrim, yellowMat)
  brim.position.set(0, -0.01, 0.04)
  brim.castShadow = true
  mount.add(brim)
  const ridge = new THREE.Mesh(g.hardhatRidge, mats.stucco)
  ridge.position.set(0, 0.23, 0)
  mount.add(ridge)
}

export function applyBiuBlobMascot(rig: BiuBlobRig, mascot: AgentMascot): void {
  const grokReady = typeof window !== 'undefined' && Boolean(window.GROK_GEO)
  const safeEye = normalizeCuratedEyeIndex(mascot.eye)
  const normalized: AgentMascot = { ...mascot, eye: safeEye }
  const nextKey = `${normalized.shape}:${normalized.color}:${normalized.eye}:${grokReady ? '1' : '0'}`
  if (rig.mascotKey === nextKey) return
  rig.mascotKey = nextKey

  // 1. 切换真 3D 饱满充气造型几何体（共享缓存，不销毁共享几何）
  const shapeEntry = getMascot3DGeometry(normalized.shape)
  if (rig.bodyMesh.geometry !== shapeEntry.geometry) {
    rig.bodyMesh.geometry = shapeEntry.geometry
  }

  // 2. 应用同款 4 光团极光渐变 PBR 贴图
  const auroraTex = getMascotAuroraTexture(normalized.color, normalized.shape)
  const swatchHex = AGENT_MASCOT_SWATCH[normalized.color] ?? '#22d3ee'
  if (auroraTex) {
    rig.bodyMat.color.set('#ffffff')
    rig.bodyMat.map = auroraTex
    rig.bodyMat.emissive.set('#ffffff')
    rig.bodyMat.emissiveMap = auroraTex
    rig.bodyMat.emissiveIntensity = 0.24
  } else {
    rig.bodyMat.color.set(swatchHex)
    rig.bodyMat.map = null
    rig.bodyMat.emissive.set(swatchHex).multiplyScalar(0.24)
    rig.bodyMat.emissiveMap = null
    rig.bodyMat.emissiveIntensity = 0.55
  }
  rig.bodyMat.needsUpdate = true

  rig.armMat.color.set(swatchHex)
  rig.armMat.emissive.set(swatchHex).multiplyScalar(0.22)
  rig.armMat.needsUpdate = true

  // 3. 按当前造型与精选眼型精准重排 3D 立体双眸、腮红、手臂、鱼篓与头顶帽位
  layoutMascotFaceAndAnchors(rig, normalized, shapeEntry)
}

export function createBiuBlobCharacter(opts: {
  color: string
  hat: BiuBlobHat
  mats: AtollMaterialLibrary
  mascot?: AgentMascot
  scale?: number
  withCreel?: boolean
  withHammer?: boolean
  seed?: number
}): BiuBlobRig {
  const g = getSharedBlobGeos()
  const root = new THREE.Group()
  const squashGroup = new THREE.Group()
  root.add(squashGroup)

  const mascot = opts.mascot
  const resolvedHex = mascot ? AGENT_MASCOT_SWATCH[mascot.color] ?? opts.color : opts.color || '#26d09c'
  const baseColor = new THREE.Color(resolvedHex)

  const bodyMat = new THREE.MeshPhysicalMaterial({
    color: baseColor,
    emissive: baseColor.clone().multiplyScalar(0.2),
    emissiveIntensity: 0.52,
    roughness: 0.22,
    metalness: 0.04,
    clearcoat: 0.88,
    clearcoatRoughness: 0.14,
    sheen: 0.32,
    sheenRoughness: 0.55,
  })

  const armMat = new THREE.MeshPhysicalMaterial({
    color: baseColor.clone(),
    emissive: baseColor.clone().multiplyScalar(0.2),
    emissiveIntensity: 0.48,
    roughness: 0.24,
    metalness: 0.04,
    clearcoat: 0.82,
    clearcoatRoughness: 0.16,
  })

  // 真 3D 躯干网格（传入 mascot 时使用丝滑超椭球充气 3D 手办体，否则使用经典圆润果冻团子）
  const bodyMesh = new THREE.Mesh(g.body, bodyMat)
  bodyMesh.castShadow = true
  bodyMesh.receiveShadow = true
  squashGroup.add(bodyMesh)

  const eyeMat = new THREE.MeshPhysicalMaterial({
    color: '#ffffff',
    emissive: '#ffffff',
    emissiveIntensity: 0.34,
    roughness: 0.08,
    clearcoat: 0.9,
    clearcoatRoughness: 0.08,
  })
  const leftEye = new THREE.Mesh(g.eye, eyeMat)
  leftEye.position.set(-0.115, 0.44, 0.365)
  leftEye.rotation.set(-0.08, -0.22, 0.11)
  leftEye.userData.baseEyeScaleY = 1
  squashGroup.add(leftEye)

  const rightEye = new THREE.Mesh(g.eye, eyeMat)
  rightEye.position.set(0.115, 0.47, 0.365)
  rightEye.rotation.set(-0.08, 0.22, -0.09)
  rightEye.userData.baseEyeScaleY = 1
  squashGroup.add(rightEye)

  const cheekMat = new THREE.MeshStandardMaterial({
    color: '#fda4af',
    emissive: '#fb7185',
    emissiveIntensity: 0.16,
    roughness: 0.52,
    transparent: true,
    opacity: 0.72,
  })
  const leftCheek = new THREE.Mesh(g.cheek, cheekMat)
  leftCheek.position.set(-0.2, 0.34, 0.34)
  squashGroup.add(leftCheek)

  const rightCheek = new THREE.Mesh(g.cheek, cheekMat)
  rightCheek.position.set(0.2, 0.34, 0.34)
  squashGroup.add(rightCheek)

  const leftArmPivot = new THREE.Group()
  leftArmPivot.position.set(-0.37, 0.34, 0.08)
  squashGroup.add(leftArmPivot)

  const rightArmPivot = new THREE.Group()
  rightArmPivot.position.set(0.37, 0.34, 0.08)
  squashGroup.add(rightArmPivot)

  // 仅经典 NPC（如敲锤施工小 Biu / 船长）挂小短臂；真实 Agent 3D 吉祥物保持纯净无肢体无尾巴轮廓，钓竿从隐形枢轴自然探出
  if (!mascot) {
    const leftArm = new THREE.Mesh(g.arm, armMat)
    leftArm.position.set(-0.04, -0.05, 0.06)
    leftArm.rotation.set(0.4, 0, 0.65)
    leftArm.castShadow = true
    leftArmPivot.add(leftArm)

    const rightArm = new THREE.Mesh(g.arm, armMat)
    rightArm.position.set(0.04, -0.05, 0.06)
    rightArm.rotation.set(0.4, 0, -0.65)
    rightArm.castShadow = true
    rightArmPivot.add(rightArm)
  }

  let creelMesh: THREE.Object3D | null = null
  if (opts.withCreel && !mascot) {
    const creel = new THREE.Mesh(g.creel, opts.mats.wood)
    creel.position.set(0, 0.2, -0.38)
    creel.rotation.x = -0.18
    creel.castShadow = true
    squashGroup.add(creel)
    creelMesh = creel
  }

  if (opts.withHammer) {
    const hammerGroup = new THREE.Group()
    hammerGroup.position.set(0.08, 0.02, 0.14)
    const handle = new THREE.Mesh(g.hammerHandle, opts.mats.darkWood)
    handle.position.y = 0.16
    handle.castShadow = true
    hammerGroup.add(handle)
    const head = new THREE.Mesh(g.hammerHead, opts.mats.wood)
    head.rotation.z = Math.PI * 0.5
    head.position.y = 0.35
    head.castShadow = true
    hammerGroup.add(head)
    rightArmPivot.add(hammerGroup)
  }

  const hatMount = new THREE.Group()
  hatMount.position.set(0, 0.78, 0)
  squashGroup.add(hatMount)
  populateBiuBlobHat(hatMount, opts.hat, opts.mats)

  const rig: BiuBlobRig = {
    root,
    squashGroup,
    billboardPivot: null,
    bodyMesh,
    leftEye,
    rightEye,
    leftCheek,
    rightCheek,
    openSpriteTex: null,
    blinkSpriteTex: null,
    spriteMat: null,
    rightArmPivot,
    leftArmPivot,
    creelMesh,
    hatMount,
    bodyMat,
    armMat,
    mascotKey: '',
    blinkPhase: (opts.seed ?? Math.random()) * 11.3,
  }

  if (mascot) {
    applyBiuBlobMascot(rig, mascot)
  }

  if (opts.scale && opts.scale !== 1) {
    root.scale.setScalar(opts.scale)
  }

  return rig
}

/** 兼容保留导出：真 3D 角色拥有 360° 立体造型，不再需要纸片公告板翻转 */
export function updateBiuBlobBillboard(_rig: BiuBlobRig, _cameraWorldPos: THREE.Vector3): void {
  // no-op for true 3D volumetric mascots
}

/** 驱动 3D 立体小 Biu 周期性可爱眨眼（按各眼型 baseEyeScaleY 缩放，零分配） */
export function updateBiuBlobBlink(rig: BiuBlobRig, time: number): void {
  const cycle = (time + rig.blinkPhase) % 4.6
  const blink = cycle > 4.44 ? Math.max(0.12, Math.abs(Math.cos(((cycle - 4.44) / 0.16) * Math.PI))) : 1
  if (rig.leftEye) {
    const baseY = typeof rig.leftEye.userData.baseEyeScaleY === 'number' ? rig.leftEye.userData.baseEyeScaleY : 1
    rig.leftEye.scale.y = baseY * blink
  }
  if (rig.rightEye) {
    const baseY = typeof rig.rightEye.userData.baseEyeScaleY === 'number' ? rig.rightEye.userData.baseEyeScaleY : 1
    rig.rightEye.scale.y = baseY * blink
  }
}
