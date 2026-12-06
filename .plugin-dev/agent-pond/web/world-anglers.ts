/**
 * 灵池环礁 · 3D 活态驻岛钓手角色与 5 阶段实时垂钓演出系统
 * 风格融合《塞尔达：风之杖》×《动物森友会》×《Nowsome: The Atoll》温暖微缩手绘海岛风：
 * - 每座池塘岛按席位（0=主栈桥尽头, 1=海岸礁石, 2=沙滩浮木凳, 3=浅海系泊木筏）驻守 1~4 名圆润立体钓手，零建筑穿模
 * - 4 款标志性高辨识头饰（草帽 / 渔夫帽 / 潜水护目镜 / 游艇船长帽）+ 活力热带衬衫 + 背负编织鱼篓
 * - 4 节铰接真弯曲钓竿 + 8 点零分配悬链线钓丝 + 红白浮标 + 涟漪环 + 青翠搜寻微光粒子 + 传说鱼王金环
 * - 60fps 零每帧内存分配：全角色共享静态几何体、原地更新 BufferAttribute 与复用的头顶锚点向量
 */
import * as THREE from 'three'
import type {
  AnglerHatStyle,
  AnglerLivePhase,
  AnglerRuntimeView,
  FishRarity,
} from '../shared/types.ts'
import {
  hashUnit,
  sampleTerrainHeight,
  type IslandPlacement,
} from './atoll-layout.ts'
import type { AtollMaterialLibrary } from './pbr-textures.ts'

export interface AnglerIslandAnchor {
  pondId: string
  placement: IslandPlacement
  dockTip: THREE.Vector3
  anglers: readonly AnglerRuntimeView[]
}

export interface AnglerScreenAnchor {
  key: string // `${pondId}:${anglerId}`
  pondId: string
  anglerId: string
  agentId: string
  name: string
  phase: AnglerLivePhase
  note?: string
  isLegendaryBite: boolean
  worldHeadPos: THREE.Vector3
}

export interface AnglerPickInfo {
  pondId: string
  anglerId: string
  agentId: string
  name: string
}

export interface IslandAnglerSystem {
  group: THREE.Group
  /** Syncs all 3D anglers across islands (reuses meshes cleanly; spawns pop-in spring animation on new anglers!) */
  sync: (entries: readonly AnglerIslandAnchor[], islands: readonly IslandPlacement[]) => void
  /** Animates all 5 fishing stages at 60fps; calls onCastSplash when an angler throws their bobber! */
  update: (time: number, dt: number, onCastSplash?: (x: number, z: number, gold?: boolean) => void) => void
  /** Clickable invisible hit spheres for Raycaster picking (clicking an angler opens their BIU agent session) */
  getHitMeshes: () => THREE.Mesh[]
  resolveHit: (obj: THREE.Object3D) => AnglerPickInfo | null
  /** World-space head anchor points for crisp lightweight status micro-badges */
  getScreenAnchors: () => readonly AnglerScreenAnchor[]
  dispose: () => void
}

// ============================================================================
// 常量与小工具
// ============================================================================

const TAU = Math.PI * 2
const ANGLER_SCALE = 1.15
const ELBOW_PITCH = -0.78
const LINE_POINTS = 8
const SEARCH_MOTE_COUNT = 3
const LEGENDARY_SPARKLE_COUNT = 4
const CAST_CYCLE_SEC = 2.45
const CAST_RELEASE_U = 0.28
const CAST_PLOP_U = 0.46
const FALLBACK_OUTFITS = ['#e86f51', '#2a9d8f', '#e9a83b', '#3b82f6'] as const

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1)
  return t * t * (3 - 2 * t)
}

function resolveOutfitHex(raw: string | undefined, seatIndex: number): string {
  if (raw && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(raw.trim())) {
    return raw.trim()
  }
  return FALLBACK_OUTFITS[((seatIndex % FALLBACK_OUTFITS.length) + FALLBACK_OUTFITS.length) % FALLBACK_OUTFITS.length]
}

function setShadowFlags(obj: THREE.Object3D, cast: boolean, receive: boolean): void {
  obj.traverse((node) => {
    if (node instanceof THREE.Mesh) {
      node.castShadow = cast
      node.receiveShadow = receive
    }
  })
}

// ============================================================================
// 共享静态几何体与材质库（每个 IslandAnglerSystem 创建一次，全体钓手共享）
// ============================================================================

interface SharedAnglerAssets {
  geos: {
    torso: THREE.BufferGeometry
    collar: THREE.BufferGeometry
    pelvis: THREE.BufferGeometry
    head: THREE.BufferGeometry
    eye: THREE.BufferGeometry
    cheek: THREE.BufferGeometry
    nose: THREE.BufferGeometry
    hairCap: THREE.BufferGeometry
    hairTuft: THREE.BufferGeometry
    upperArm: THREE.BufferGeometry
    forearm: THREE.BufferGeometry
    hand: THREE.BufferGeometry
    thigh: THREE.BufferGeometry
    calf: THREE.BufferGeometry
    shoe: THREE.BufferGeometry
    creelBody: THREE.BufferGeometry
    creelLid: THREE.BufferGeometry
    creelStrap: THREE.BufferGeometry
    // 4 种帽子
    strawBrim: THREE.BufferGeometry
    strawCrown: THREE.BufferGeometry
    strawRibbon: THREE.BufferGeometry
    strawBow: THREE.BufferGeometry
    bucketBrim: THREE.BufferGeometry
    bucketCrown: THREE.BufferGeometry
    bucketBand: THREE.BufferGeometry
    goggleStrap: THREE.BufferGeometry
    goggleRim: THREE.BufferGeometry
    goggleLens: THREE.BufferGeometry
    goggleBridge: THREE.BufferGeometry
    captainBand: THREE.BufferGeometry
    captainCrown: THREE.BufferGeometry
    captainVisor: THREE.BufferGeometry
    captainEmblem: THREE.BufferGeometry
    // 4 节钓竿
    rodGrip: THREE.BufferGeometry
    rodReel: THREE.BufferGeometry
    rodCrank: THREE.BufferGeometry
    rodSeg0: THREE.BufferGeometry
    rodSeg1: THREE.BufferGeometry
    rodSeg2: THREE.BufferGeometry
    rodSeg3: THREE.BufferGeometry
    rodTipBead: THREE.BufferGeometry
    // 席位道具（坐垫 / 礁石 / 浮木 / 浮筏）
    dockCushion: THREE.BufferGeometry
    boulder: THREE.BufferGeometry
    stoolPad: THREE.BufferGeometry
    logSeat: THREE.BufferGeometry
    raftLog: THREE.BufferGeometry
    raftPlank: THREE.BufferGeometry
    raftCrate: THREE.BufferGeometry
    raftBollard: THREE.BufferGeometry
    raftRope: THREE.BufferGeometry
    // 浮标与水波特效
    bobberTop: THREE.BufferGeometry
    bobberBottom: THREE.BufferGeometry
    bobberPin: THREE.BufferGeometry
    rippleRing: THREE.BufferGeometry
    legendaryRing: THREE.BufferGeometry
    sparkle: THREE.BufferGeometry
    // 拾取球体
    hitSphere: THREE.BufferGeometry
  }
  mats: {
    skin: THREE.MeshStandardMaterial
    cheek: THREE.MeshStandardMaterial
    eye: THREE.MeshStandardMaterial
    hair: THREE.MeshStandardMaterial
    shorts: THREE.MeshStandardMaterial
    shoe: THREE.MeshStandardMaterial
    collar: THREE.MeshStandardMaterial
    creel: THREE.MeshStandardMaterial
    cork: THREE.MeshStandardMaterial
    brass: THREE.MeshStandardMaterial
    rodBamboo: THREE.MeshStandardMaterial
    rodTip: THREE.MeshStandardMaterial
    straw: THREE.MeshStandardMaterial
    strawRibbon: THREE.MeshStandardMaterial
    bucketCloth: THREE.MeshStandardMaterial
    bucketBand: THREE.MeshStandardMaterial
    goggleFrame: THREE.MeshStandardMaterial
    goggleStrap: THREE.MeshStandardMaterial
    goggleLens: THREE.MeshStandardMaterial
    captainWhite: THREE.MeshStandardMaterial
    captainNavy: THREE.MeshStandardMaterial
    captainVisor: THREE.MeshStandardMaterial
    gold: THREE.MeshStandardMaterial
    bobberRed: THREE.MeshStandardMaterial
    bobberWhite: THREE.MeshStandardMaterial
    cushion: THREE.MeshStandardMaterial
    hit: THREE.MeshBasicMaterial
  }
  dispose: () => void
}

function createSharedAnglerAssets(): SharedAnglerAssets {
  // 1. 圆润微缩绘本躯干（LatheGeometry）
  const torsoPts = [
    new THREE.Vector2(0.01, 0.0),
    new THREE.Vector2(0.145, 0.01),
    new THREE.Vector2(0.198, 0.11),
    new THREE.Vector2(0.192, 0.22),
    new THREE.Vector2(0.168, 0.32),
    new THREE.Vector2(0.125, 0.39),
    new THREE.Vector2(0.072, 0.42),
    new THREE.Vector2(0.01, 0.425),
  ]
  const torso = new THREE.LatheGeometry(torsoPts, 14)

  const collar = new THREE.TorusGeometry(0.108, 0.026, 6, 14)
  collar.rotateX(Math.PI * 0.5)

  const pelvis = new THREE.CylinderGeometry(0.158, 0.172, 0.15, 12)
  const head = new THREE.SphereGeometry(0.19, 14, 12)
  const eye = new THREE.SphereGeometry(0.025, 8, 6)
  const cheek = new THREE.SphereGeometry(0.032, 8, 6)
  const nose = new THREE.SphereGeometry(0.022, 6, 5)
  const hairCap = new THREE.SphereGeometry(0.198, 12, 8, 0, TAU, 0, Math.PI * 0.58)
  const hairTuft = new THREE.ConeGeometry(0.052, 0.115, 6)
  hairTuft.translate(0, 0.055, 0)

  const upperArm = new THREE.CapsuleGeometry(0.052, 0.13, 4, 8)
  upperArm.translate(0, -0.1, 0)
  const forearm = new THREE.CapsuleGeometry(0.044, 0.12, 4, 8)
  forearm.translate(0, -0.09, 0)
  const hand = new THREE.SphereGeometry(0.05, 8, 6)

  const thigh = new THREE.CapsuleGeometry(0.064, 0.15, 4, 8)
  thigh.rotateX(Math.PI * 0.5)
  thigh.translate(0, 0, 0.11)
  const calf = new THREE.CapsuleGeometry(0.05, 0.16, 4, 8)
  calf.translate(0, -0.12, 0)
  const shoe = new THREE.CapsuleGeometry(0.048, 0.078, 4, 8)
  shoe.rotateX(Math.PI * 0.5)

  // 2. 编织鱼篓背包
  const creelPts = [
    new THREE.Vector2(0.01, 0.0),
    new THREE.Vector2(0.11, 0.01),
    new THREE.Vector2(0.145, 0.08),
    new THREE.Vector2(0.14, 0.19),
    new THREE.Vector2(0.112, 0.24),
    new THREE.Vector2(0.01, 0.245),
  ]
  const creelBody = new THREE.LatheGeometry(creelPts, 12)
  const creelLid = new THREE.CylinderGeometry(0.12, 0.128, 0.036, 12)
  const creelStrap = new THREE.TorusGeometry(0.125, 0.016, 5, 12, Math.PI)

  // 3. 4 款标志性头饰几何体
  // 3a. 阳光宽檐草帽（微弧波浪帽檐）
  const strawBrimPts = [
    new THREE.Vector2(0.168, 0.015),
    new THREE.Vector2(0.24, 0.01),
    new THREE.Vector2(0.325, -0.012),
    new THREE.Vector2(0.385, -0.038),
  ]
  const strawBrim = new THREE.LatheGeometry(strawBrimPts, 18)

  const strawCrownPts = [
    new THREE.Vector2(0.184, 0.0),
    new THREE.Vector2(0.178, 0.075),
    new THREE.Vector2(0.145, 0.138),
    new THREE.Vector2(0.085, 0.168),
    new THREE.Vector2(0.01, 0.176),
  ]
  const strawCrown = new THREE.LatheGeometry(strawCrownPts, 16)
  const strawRibbon = new THREE.CylinderGeometry(0.186, 0.192, 0.046, 16)
  const strawBow = new THREE.SphereGeometry(0.042, 7, 6)

  // 3b. 海岸渔夫帽
  const bucketBrim = new THREE.CylinderGeometry(0.196, 0.305, 0.09, 16, 1, true)
  const bucketCrown = new THREE.CylinderGeometry(0.168, 0.202, 0.155, 16)
  const bucketBand = new THREE.CylinderGeometry(0.201, 0.206, 0.044, 16)

  // 3c. 探索潜水护目镜
  const goggleStrap = new THREE.TorusGeometry(0.192, 0.022, 6, 18)
  goggleStrap.rotateX(Math.PI * 0.5)
  const goggleRim = new THREE.TorusGeometry(0.058, 0.016, 7, 14)
  const goggleLens = new THREE.SphereGeometry(0.054, 10, 8)
  const goggleBridge = new THREE.CylinderGeometry(0.012, 0.012, 0.06, 6)
  goggleBridge.rotateZ(Math.PI * 0.5)

  // 3d. 远洋游艇船长帽
  const captainBand = new THREE.CylinderGeometry(0.192, 0.192, 0.076, 16)
  const captainCrownPts = [
    new THREE.Vector2(0.188, 0.0),
    new THREE.Vector2(0.238, 0.058),
    new THREE.Vector2(0.244, 0.105),
    new THREE.Vector2(0.19, 0.142),
    new THREE.Vector2(0.01, 0.152),
  ]
  const captainCrown = new THREE.LatheGeometry(captainCrownPts, 16)
  const captainVisor = new THREE.CylinderGeometry(0.215, 0.23, 0.026, 12, 1, false, -Math.PI * 0.42, Math.PI * 0.84)
  const captainEmblem = new THREE.OctahedronGeometry(0.04, 0)

  // 4. 4 节弯曲钓竿（每节沿 +Y 向上延伸，便于通过 rotation.x 逐节弯弧）
  const rodGrip = new THREE.CylinderGeometry(0.023, 0.028, 0.26, 8)
  rodGrip.translate(0, 0.06, 0)
  const rodReel = new THREE.CylinderGeometry(0.042, 0.042, 0.046, 10)
  rodReel.rotateZ(Math.PI * 0.5)
  const rodCrank = new THREE.CylinderGeometry(0.008, 0.008, 0.055, 5)
  rodCrank.rotateX(Math.PI * 0.5)

  const rodSeg0 = new THREE.CylinderGeometry(0.018, 0.022, 0.36, 7)
  rodSeg0.translate(0, 0.18, 0)
  const rodSeg1 = new THREE.CylinderGeometry(0.014, 0.018, 0.48, 7)
  rodSeg1.translate(0, 0.24, 0)
  const rodSeg2 = new THREE.CylinderGeometry(0.01, 0.014, 0.48, 7)
  rodSeg2.translate(0, 0.24, 0)
  const rodSeg3 = new THREE.CylinderGeometry(0.006, 0.01, 0.44, 6)
  rodSeg3.translate(0, 0.22, 0)
  const rodTipBead = new THREE.SphereGeometry(0.018, 6, 5)

  // 5. 席位道具（坐垫 / 礁石 / 海岸浮木 / 系泊木筏）
  const dockCushion = new THREE.CylinderGeometry(0.24, 0.265, 0.075, 12)
  dockCushion.translate(0, 0.036, 0)

  // 圆润平顶海滨礁石（嵌入地面防止斜坡悬空）
  const boulder = new THREE.IcosahedronGeometry(0.46, 1)
  const bPos = boulder.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < bPos.count; i += 1) {
    const vx = bPos.getX(i)
    const vy = bPos.getY(i)
    const vz = bPos.getZ(i)
    const n = 1 + 0.11 * Math.sin(vx * 5.2 + vz * 4.1) + 0.07 * Math.cos(vy * 6.3)
    const flatY = vy > 0.18 ? 0.18 + (vy - 0.18) * 0.25 : vy * 0.92
    bPos.setXYZ(i, vx * n * 1.08, flatY, vz * n * 0.98)
  }
  boulder.computeVertexNormals()

  const stoolPad = new THREE.CylinderGeometry(0.22, 0.24, 0.06, 10)
  stoolPad.translate(0, 0.03, 0)

  const logSeat = new THREE.CylinderGeometry(0.19, 0.22, 1.04, 9)
  logSeat.rotateZ(Math.PI * 0.5)

  const raftLog = new THREE.CylinderGeometry(0.105, 0.112, 1.66, 8)
  raftLog.rotateX(Math.PI * 0.5)
  const raftPlank = new THREE.BoxGeometry(1.18, 0.055, 0.22)
  const raftCrate = new THREE.BoxGeometry(0.46, 0.28, 0.38)
  const raftBollard = new THREE.CylinderGeometry(0.052, 0.062, 0.26, 7)
  const raftRope = new THREE.TorusGeometry(0.095, 0.025, 6, 12)
  raftRope.rotateX(Math.PI * 0.5)

  // 6. 浮标与水波 / 粒子特效
  const bobberTop = new THREE.SphereGeometry(0.118, 10, 8, 0, TAU, 0, Math.PI * 0.52)
  const bobberBottom = new THREE.SphereGeometry(0.118, 10, 8, 0, TAU, Math.PI * 0.48, Math.PI * 0.52)
  const bobberPin = new THREE.CylinderGeometry(0.014, 0.018, 0.15, 6)
  bobberPin.translate(0, 0.13, 0)

  const rippleRing = new THREE.RingGeometry(0.16, 0.28, 22)
  rippleRing.rotateX(-Math.PI * 0.5)

  const legendaryRing = new THREE.TorusGeometry(0.44, 0.036, 8, 24)
  legendaryRing.rotateX(Math.PI * 0.5)

  const sparkle = new THREE.OctahedronGeometry(0.068, 0)

  // 7. 射线拾取透明球
  const hitSphere = new THREE.SphereGeometry(0.78, 10, 8)

  const geos = {
    torso,
    collar,
    pelvis,
    head,
    eye,
    cheek,
    nose,
    hairCap,
    hairTuft,
    upperArm,
    forearm,
    hand,
    thigh,
    calf,
    shoe,
    creelBody,
    creelLid,
    creelStrap,
    strawBrim,
    strawCrown,
    strawRibbon,
    strawBow,
    bucketBrim,
    bucketCrown,
    bucketBand,
    goggleStrap,
    goggleRim,
    goggleLens,
    goggleBridge,
    captainBand,
    captainCrown,
    captainVisor,
    captainEmblem,
    rodGrip,
    rodReel,
    rodCrank,
    rodSeg0,
    rodSeg1,
    rodSeg2,
    rodSeg3,
    rodTipBead,
    dockCushion,
    boulder,
    stoolPad,
    logSeat,
    raftLog,
    raftPlank,
    raftCrate,
    raftBollard,
    raftRope,
    bobberTop,
    bobberBottom,
    bobberPin,
    rippleRing,
    legendaryRing,
    sparkle,
    hitSphere,
  }

  const mats = {
    skin: new THREE.MeshStandardMaterial({ color: '#f6c49e', roughness: 0.68, metalness: 0.02 }),
    cheek: new THREE.MeshStandardMaterial({ color: '#ef8378', roughness: 0.78, metalness: 0.0 }),
    eye: new THREE.MeshStandardMaterial({ color: '#1b1822', roughness: 0.16, metalness: 0.12 }),
    hair: new THREE.MeshStandardMaterial({ color: '#4c3322', roughness: 0.82, metalness: 0.02 }),
    shorts: new THREE.MeshStandardMaterial({ color: '#2b4560', roughness: 0.78, metalness: 0.04 }),
    shoe: new THREE.MeshStandardMaterial({ color: '#8a5832', roughness: 0.72, metalness: 0.04 }),
    collar: new THREE.MeshStandardMaterial({ color: '#faf5ea', roughness: 0.7, metalness: 0.0 }),
    creel: new THREE.MeshStandardMaterial({ color: '#c88d4b', roughness: 0.82, metalness: 0.03 }),
    cork: new THREE.MeshStandardMaterial({ color: '#d5a46b', roughness: 0.86, metalness: 0.0 }),
    brass: new THREE.MeshStandardMaterial({ color: '#e2b34c', roughness: 0.28, metalness: 0.72 }),
    rodBamboo: new THREE.MeshStandardMaterial({ color: '#bd7c3e', roughness: 0.42, metalness: 0.08 }),
    rodTip: new THREE.MeshStandardMaterial({
      color: '#ff6d4a',
      emissive: '#ff522e',
      emissiveIntensity: 0.28,
      roughness: 0.35,
    }),
    straw: new THREE.MeshStandardMaterial({
      color: '#f2d172',
      roughness: 0.76,
      metalness: 0.02,
      side: THREE.DoubleSide,
    }),
    strawRibbon: new THREE.MeshStandardMaterial({ color: '#d94f3d', roughness: 0.6 }),
    bucketCloth: new THREE.MeshStandardMaterial({
      color: '#f5efe1',
      roughness: 0.74,
      side: THREE.DoubleSide,
    }),
    bucketBand: new THREE.MeshStandardMaterial({ color: '#238e84', roughness: 0.64 }),
    goggleFrame: new THREE.MeshStandardMaterial({ color: '#d4dce6', roughness: 0.28, metalness: 0.68 }),
    goggleStrap: new THREE.MeshStandardMaterial({ color: '#1f2937', roughness: 0.76 }),
    goggleLens: new THREE.MeshStandardMaterial({
      color: '#46ecff',
      emissive: '#06b6d4',
      emissiveIntensity: 0.42,
      roughness: 0.12,
      metalness: 0.3,
    }),
    captainWhite: new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.54 }),
    captainNavy: new THREE.MeshStandardMaterial({ color: '#1d3a5f', roughness: 0.58 }),
    captainVisor: new THREE.MeshStandardMaterial({ color: '#0f172a', roughness: 0.2, metalness: 0.26 }),
    gold: new THREE.MeshStandardMaterial({
      color: '#fbbf24',
      emissive: '#f59e0b',
      emissiveIntensity: 0.52,
      roughness: 0.22,
      metalness: 0.68,
    }),
    bobberRed: new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#dc2626',
      emissiveIntensity: 0.24,
      roughness: 0.3,
    }),
    bobberWhite: new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.32 }),
    cushion: new THREE.MeshStandardMaterial({ color: '#dc6f46', roughness: 0.78 }),
    hit: new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      depthWrite: false,
      colorWrite: false,
    }),
  }

  return {
    geos,
    mats,
    dispose: () => {
      for (const g of Object.values(geos)) g.dispose()
      for (const m of Object.values(mats)) m.dispose()
    },
  }
}

// ============================================================================
// 席位坐标解析（零建筑碰撞、自动贴合有机海岸线与浅海浮筏）
// ============================================================================

interface SeatPose {
  x: number
  y: number
  z: number
  facingYaw: number
  castX: number
  castZ: number
  seatVariant: 0 | 1 | 2 | 3
  isRaft: boolean
  seatHeightOffset: number
}

/** 沿岛屿径向搜索精确海岸线点，使地形海拔贴合目标 [0.14..0.30]m，零悬空零淹水 */
function findShorelineRadius(
  placement: IslandPlacement,
  angle: number,
  islands: readonly IslandPlacement[],
  targetY = 0.22,
): { dist: number; groundY: number } {
  const cosA = Math.cos(angle)
  const sinA = Math.sin(angle)
  const minR = placement.radius * 0.62
  const maxR = placement.radius * 1.26

  let lo = minR
  let hi = maxR
  let bestDist = placement.radius * 0.92
  let bestY = sampleTerrainHeight(placement.x + cosA * bestDist, placement.z + sinA * bestDist, islands)
  let bestErr = Math.abs(bestY - targetY)

  // 粗采样寻找首次跨越水际的区间
  const steps = 12
  for (let i = 0; i <= steps; i += 1) {
    const r = lerp(minR, maxR, i / steps)
    const y = sampleTerrainHeight(placement.x + cosA * r, placement.z + sinA * r, islands)
    const err = Math.abs(y - targetY)
    if (err < bestErr) {
      bestErr = err
      bestDist = r
      bestY = y
    }
    if (y >= targetY) {
      lo = r
    } else {
      hi = r
      break
    }
  }

  // 4 次二分细化
  for (let iter = 0; iter < 4; iter += 1) {
    const mid = (lo + hi) * 0.5
    const y = sampleTerrainHeight(placement.x + cosA * mid, placement.z + sinA * mid, islands)
    const err = Math.abs(y - targetY)
    if (err < bestErr) {
      bestErr = err
      bestDist = mid
      bestY = y
    }
    if (y > targetY) lo = mid
    else hi = mid
  }

  return { dist: bestDist, groundY: bestY }
}

function computeSeatPose(
  placement: IslandPlacement,
  dockTip: THREE.Vector3,
  rawSeatIndex: number,
  islands: readonly IslandPlacement[],
): SeatPose {
  const dockDx = dockTip.x - placement.x
  const dockDz = dockTip.z - placement.z
  const dockAngle = Math.atan2(dockDz, dockDx)

  const normSeat = Math.max(0, Math.floor(rawSeatIndex))
  const seatVariant = (normSeat % 4) as 0 | 1 | 2 | 3
  const overflowRing = Math.floor(normSeat / 4)
  const extraAngle = overflowRing > 0 ? overflowRing * 0.44 * (overflowRing % 2 === 0 ? 1 : -1) : 0

  if (seatVariant === 0 && overflowRing === 0) {
    // 席位 0：主木栈桥尽头，双腿自然垂在绿松石潟湖上方
    const dirX = Math.cos(dockAngle)
    const dirZ = Math.sin(dockAngle)
    const x = dockTip.x - dirX * 0.24
    const z = dockTip.z - dirZ * 0.24
    const y = Math.max(0.28, dockTip.y + 0.04)
    return {
      x,
      y,
      z,
      facingYaw: Math.atan2(dirX, dirZ),
      castX: x + dirX * 3.25,
      castZ: z + dirZ * 3.25,
      seatVariant: 0,
      isRaft: false,
      seatHeightOffset: 0.08,
    }
  }

  if (seatVariant === 1) {
    // 席位 1：dockAngle + 0.92 rad 海岸礁石与木凳
    const ang = dockAngle + 0.92 + extraAngle
    const dirX = Math.cos(ang)
    const dirZ = Math.sin(ang)
    const { dist, groundY } = findShorelineRadius(placement, ang, islands, 0.22)
    const x = placement.x + dirX * dist
    const z = placement.z + dirZ * dist
    const y = clamp(groundY, 0.12, 0.34)
    return {
      x,
      y,
      z,
      facingYaw: Math.atan2(dirX, dirZ),
      castX: x + dirX * 3.35,
      castZ: z + dirZ * 3.35,
      seatVariant: 1,
      isRaft: false,
      seatHeightOffset: 0.26,
    }
  }

  if (seatVariant === 2) {
    // 席位 2：dockAngle - 0.92 rad 海岸浮木长凳
    const ang = dockAngle - 0.92 + extraAngle
    const dirX = Math.cos(ang)
    const dirZ = Math.sin(ang)
    const { dist, groundY } = findShorelineRadius(placement, ang, islands, 0.22)
    const x = placement.x + dirX * dist
    const z = placement.z + dirZ * dist
    const y = clamp(groundY, 0.12, 0.34)
    return {
      x,
      y,
      z,
      facingYaw: Math.atan2(dirX, dirZ),
      castX: x + dirX * 3.35,
      castZ: z + dirZ * 3.35,
      seatVariant: 2,
      isRaft: false,
      seatHeightOffset: 0.24,
    }
  }

  // 席位 3（或溢出）：浅海绿松石水域系泊木筏，随海浪轻柔起伏
  const ang = dockAngle + 0.42 + extraAngle
  const dirX = Math.cos(ang)
  const dirZ = Math.sin(ang)
  let dist = placement.radius + 2.3
  for (let guard = 0; guard < 4; guard += 1) {
    const testY = sampleTerrainHeight(placement.x + dirX * dist, placement.z + dirZ * dist, islands)
    if (testY < -0.22) break
    dist += 0.55
  }
  const x = placement.x + dirX * dist
  const z = placement.z + dirZ * dist
  return {
    x,
    y: 0.06,
    z,
    facingYaw: Math.atan2(dirX, dirZ),
    castX: x + dirX * 3.1,
    castZ: z + dirZ * 3.1,
    seatVariant: 3,
    isRaft: true,
    seatHeightOffset: 0.34,
  }
}

// ============================================================================
// 部件构建器：帽子、席位道具、角色骨架与 4 节弯曲钓竿
// ============================================================================

function buildHatGroup(hatStyle: AnglerHatStyle, shared: SharedAnglerAssets): THREE.Group {
  const g = new THREE.Group()
  const { geos, mats } = shared

  if (hatStyle === 'straw') {
    const brim = new THREE.Mesh(geos.strawBrim, mats.straw)
    brim.position.y = 0.09
    g.add(brim)

    const crown = new THREE.Mesh(geos.strawCrown, mats.straw)
    crown.position.y = 0.095
    g.add(crown)

    const ribbon = new THREE.Mesh(geos.strawRibbon, mats.strawRibbon)
    ribbon.position.y = 0.125
    g.add(ribbon)

    const bow = new THREE.Mesh(geos.strawBow, mats.strawRibbon)
    bow.position.set(0.185, 0.128, 0.04)
    bow.scale.set(0.65, 0.85, 1.35)
    g.add(bow)
  } else if (hatStyle === 'bucket') {
    const brim = new THREE.Mesh(geos.bucketBrim, mats.bucketCloth)
    brim.position.y = 0.095
    g.add(brim)

    const crown = new THREE.Mesh(geos.bucketCrown, mats.bucketCloth)
    crown.position.y = 0.185
    g.add(crown)

    const band = new THREE.Mesh(geos.bucketBand, mats.bucketBand)
    band.position.y = 0.145
    g.add(band)
  } else if (hatStyle === 'goggles') {
    // 探险潜望镜：蓬松发簇 + 额头双镜片高亮青色护目镜
    const tuftPositions: Array<[number, number, number, number, number]> = [
      [0, 0.175, -0.02, -0.15, 0],
      [-0.085, 0.155, -0.04, -0.1, 0.38],
      [0.085, 0.155, -0.04, -0.1, -0.38],
      [0.02, 0.165, 0.05, 0.25, -0.12],
    ]
    for (const [tx, ty, tz, rx, rz] of tuftPositions) {
      const tuft = new THREE.Mesh(geos.hairTuft, mats.hair)
      tuft.position.set(tx, ty, tz)
      tuft.rotation.set(rx, 0, rz)
      g.add(tuft)
    }

    const strap = new THREE.Mesh(geos.goggleStrap, mats.goggleStrap)
    strap.position.y = 0.09
    strap.rotation.x = -0.18
    g.add(strap)

    const frontGroup = new THREE.Group()
    frontGroup.position.set(0, 0.105, 0.165)
    frontGroup.rotation.x = -0.22
    g.add(frontGroup)

    const bridge = new THREE.Mesh(geos.goggleBridge, mats.goggleFrame)
    bridge.position.z = 0.01
    frontGroup.add(bridge)

    for (const side of [-1, 1]) {
      const rim = new THREE.Mesh(geos.goggleRim, mats.goggleFrame)
      rim.position.set(side * 0.068, 0, 0.008)
      rim.rotation.y = side * 0.18
      frontGroup.add(rim)

      const lens = new THREE.Mesh(geos.goggleLens, mats.goggleLens)
      lens.position.set(side * 0.068, 0, 0.015)
      lens.scale.set(1, 0.94, 0.45)
      lens.rotation.y = side * 0.18
      frontGroup.add(lens)
    }
  } else {
    // 'captain'：海蓝帽带 + 挺括白冠 + 黑亮帽檐 + 金色船长徽章
    const band = new THREE.Mesh(geos.captainBand, mats.captainNavy)
    band.position.y = 0.115
    g.add(band)

    const crown = new THREE.Mesh(geos.captainCrown, mats.captainWhite)
    crown.position.y = 0.14
    crown.rotation.x = -0.06
    g.add(crown)

    const visor = new THREE.Mesh(geos.captainVisor, mats.captainVisor)
    visor.position.set(0, 0.088, 0.075)
    visor.rotation.x = 0.14
    g.add(visor)

    const emblem = new THREE.Mesh(geos.captainEmblem, mats.gold)
    emblem.position.set(0, 0.162, 0.215)
    emblem.scale.set(1.1, 1.0, 0.45)
    g.add(emblem)
  }

  setShadowFlags(g, true, true)
  return g
}

function buildSeatPropGroup(
  variant: 0 | 1 | 2 | 3,
  shared: SharedAnglerAssets,
  atollMats: AtollMaterialLibrary,
): THREE.Group {
  const g = new THREE.Group()
  const { geos, mats } = shared

  if (variant === 0) {
    // 栈桥软坐垫
    const cushion = new THREE.Mesh(geos.dockCushion, mats.cushion)
    g.add(cushion)
  } else if (variant === 1) {
    // 海滨大圆礁石 + 木质小坐垫
    const rock = new THREE.Mesh(geos.boulder, atollMats.coralRock)
    rock.position.y = 0.02
    g.add(rock)
    const pad = new THREE.Mesh(geos.stoolPad, atollMats.wood)
    pad.position.y = 0.2
    g.add(pad)
  } else if (variant === 2) {
    // 海岸横卧漂流木凳 + 软垫
    const log = new THREE.Mesh(geos.logSeat, atollMats.wood)
    log.position.y = 0.08
    g.add(log)
    const pad = new THREE.Mesh(geos.stoolPad, mats.cushion)
    pad.position.y = 0.2
    g.add(pad)
  } else {
    // 席位 3：系泊浅海木筏（5 根原木绑扎 + 双横梁 + 诱饵木箱座 + 系缆桩与盘绳）
    for (let i = -2; i <= 2; i += 1) {
      const log = new THREE.Mesh(geos.raftLog, i % 2 === 0 ? atollMats.wood : atollMats.darkWood)
      log.position.set(i * 0.225, 0.0, 0)
      g.add(log)
    }
    for (const pz of [-0.52, 0.52]) {
      const plank = new THREE.Mesh(geos.raftPlank, atollMats.darkWood)
      plank.position.set(0, 0.1, pz)
      g.add(plank)
    }
    const crate = new THREE.Mesh(geos.raftCrate, atollMats.wood)
    crate.position.set(0, 0.22, -0.06)
    g.add(crate)

    const bollard = new THREE.Mesh(geos.raftBollard, atollMats.darkWood)
    bollard.position.set(-0.46, 0.2, -0.52)
    g.add(bollard)

    const rope = new THREE.Mesh(geos.raftRope, atollMats.sailCloth)
    rope.position.set(-0.46, 0.16, -0.52)
    g.add(rope)
  }

  setShadowFlags(g, true, true)
  return g
}

// ============================================================================
// 单个钓手运行时 Rig 结构
// ============================================================================

interface AnglerRig {
  key: string
  pondId: string
  anglerId: string
  agentId: string
  name: string
  hatStyle: AnglerHatStyle
  outfitColor: string
  phase: AnglerLivePhase
  note?: string
  targetFishRarity?: FishRarity
  seatVariant: 0 | 1 | 2 | 3
  isRaft: boolean

  // 空间定位与投竿目标
  baseX: number
  baseY: number
  baseZ: number
  facingYaw: number
  castX: number
  castZ: number
  phaseOffset: number

  // 动画状态（无 GC）
  spawnSpring: number
  spawnVel: number
  castTimer: number
  castSplashedInCycle: boolean
  biteEntrySplashed: boolean
  rippleTimer: number

  // 场景树引用
  root: THREE.Group
  seatPropHolder: THREE.Group
  characterPivot: THREE.Group
  torsoPivot: THREE.Group
  headPivot: THREE.Group
  hatHolder: THREE.Group
  leftArmPivot: THREE.Group
  rightArmPivot: THREE.Group
  leftLegPivot: THREE.Group
  rightLegPivot: THREE.Group
  rodBasePivot: THREE.Group
  rodSeg1Pivot: THREE.Group
  rodSeg2Pivot: THREE.Group
  rodSeg3Pivot: THREE.Group
  rodTipMarker: THREE.Object3D
  headAnchorMarker: THREE.Object3D
  hitMesh: THREE.Mesh

  // 独立世界空间水域部件（钓线、浮标、涟漪、搜寻粒子、鱼王金环）
  waterGroup: THREE.Group
  bobberGroup: THREE.Group
  rippleMesh: THREE.Mesh
  rippleMat: THREE.MeshBasicMaterial
  legendaryGroup: THREE.Group
  legendaryRingMesh: THREE.Mesh
  legendaryRingMat: THREE.MeshBasicMaterial
  legendarySparkles: THREE.Mesh[]
  searchMotesGroup: THREE.Group
  searchMotes: THREE.Mesh[]
  searchMoteMat: THREE.MeshBasicMaterial
  fishingLine: THREE.Line
  lineGeo: THREE.BufferGeometry
  linePosAttr: THREE.BufferAttribute
  linePositions: Float32Array
  lineMat: THREE.LineBasicMaterial

  // 每角色独有材质
  outfitMat: THREE.MeshStandardMaterial

  // 复用屏幕锚点与点击信息
  screenAnchor: AnglerScreenAnchor
  pickInfo: AnglerPickInfo
}

function createAnglerRig(
  key: string,
  pondId: string,
  angler: AnglerRuntimeView,
  pose: SeatPose,
  shared: SharedAnglerAssets,
  atollMats: AtollMaterialLibrary,
): AnglerRig {
  const { geos, mats } = shared
  const outfitHex = resolveOutfitHex(angler.outfitColor, angler.seatIndex)
  const outfitMat = new THREE.MeshStandardMaterial({
    color: outfitHex,
    roughness: 0.62,
    metalness: 0.04,
  })

  const root = new THREE.Group()
  root.position.set(pose.x, pose.y, pose.z)
  root.rotation.y = pose.facingYaw
  root.scale.setScalar(0.01) // 新钓手弹簧弹出动画起点

  // 席位道具容器
  const seatPropHolder = new THREE.Group()
  seatPropHolder.add(buildSeatPropGroup(pose.seatVariant, shared, atollMats))
  root.add(seatPropHolder)

  // 角色主体（落座于 seatHeightOffset）
  const characterPivot = new THREE.Group()
  characterPivot.position.y = pose.seatHeightOffset
  root.add(characterPivot)

  // 坐姿短裤骨盆
  const pelvis = new THREE.Mesh(geos.pelvis, mats.shorts)
  pelvis.position.y = 0.075
  characterPivot.add(pelvis)

  // 双腿（朝 +Z 向前自然垂下，可欢快晃腿）
  const buildLeg = (side: -1 | 1): THREE.Group => {
    const legPivot = new THREE.Group()
    legPivot.position.set(side * 0.088, 0.07, 0.04)

    const thighMesh = new THREE.Mesh(geos.thigh, mats.shorts)
    legPivot.add(thighMesh)

    const kneeGroup = new THREE.Group()
    kneeGroup.position.set(0, -0.01, 0.21)
    legPivot.add(kneeGroup)

    const calfMesh = new THREE.Mesh(geos.calf, mats.skin)
    kneeGroup.add(calfMesh)

    const shoeMesh = new THREE.Mesh(geos.shoe, mats.shoe)
    shoeMesh.position.set(0, -0.22, 0.04)
    kneeGroup.add(shoeMesh)

    return legPivot
  }

  const leftLegPivot = buildLeg(-1)
  const rightLegPivot = buildLeg(1)
  characterPivot.add(leftLegPivot, rightLegPivot)

  // 腰部上身枢轴
  const torsoPivot = new THREE.Group()
  torsoPivot.position.y = 0.13
  characterPivot.add(torsoPivot)

  const torsoMesh = new THREE.Mesh(geos.torso, outfitMat)
  torsoPivot.add(torsoMesh)

  const collarMesh = new THREE.Mesh(geos.collar, mats.collar)
  collarMesh.position.y = 0.41
  torsoPivot.add(collarMesh)

  // 背部编织渔篓背包（-Z）
  const creelGroup = new THREE.Group()
  creelGroup.position.set(0, 0.11, -0.22)
  creelGroup.rotation.x = -0.08
  torsoPivot.add(creelGroup)

  const creelBody = new THREE.Mesh(geos.creelBody, mats.creel)
  creelBody.scale.set(1.06, 1.0, 0.78)
  creelGroup.add(creelBody)

  const creelLid = new THREE.Mesh(geos.creelLid, atollMats.darkWood)
  creelLid.position.y = 0.245
  creelLid.scale.set(1.06, 1.0, 0.78)
  creelGroup.add(creelLid)

  const creelStrap = new THREE.Mesh(geos.creelStrap, atollMats.darkWood)
  creelStrap.position.set(0, 0.15, 0.09)
  creelStrap.rotation.x = Math.PI * 0.48
  creelGroup.add(creelStrap)

  // 头部与表情
  const headPivot = new THREE.Group()
  headPivot.position.y = 0.56
  torsoPivot.add(headPivot)

  const headMesh = new THREE.Mesh(geos.head, mats.skin)
  headPivot.add(headMesh)

  // 后脑头发兜底（任何帽子角度都不秃）
  const hairCap = new THREE.Mesh(geos.hairCap, mats.hair)
  hairCap.rotation.x = -0.32
  hairCap.position.set(0, 0.02, -0.02)
  headPivot.add(hairCap)

  // 双眼、小鼻与腮红（面朝 +Z）
  for (const side of [-1, 1]) {
    const eyeMesh = new THREE.Mesh(geos.eye, mats.eye)
    eyeMesh.position.set(side * 0.068, 0.012, 0.168)
    headPivot.add(eyeMesh)

    const cheekMesh = new THREE.Mesh(geos.cheek, mats.cheek)
    cheekMesh.position.set(side * 0.108, -0.036, 0.145)
    cheekMesh.scale.set(1.15, 0.72, 0.45)
    headPivot.add(cheekMesh)
  }
  const noseMesh = new THREE.Mesh(geos.nose, mats.skin)
  noseMesh.position.set(0, -0.015, 0.186)
  headPivot.add(noseMesh)

  // 帽子容器
  const hatHolder = new THREE.Group()
  hatHolder.add(buildHatGroup(angler.hatStyle, shared))
  headPivot.add(hatHolder)

  // 头顶标签世界坐标标记
  const headAnchorMarker = new THREE.Object3D()
  headAnchorMarker.position.set(0, 0.46, 0)
  headPivot.add(headAnchorMarker)

  // 左右手臂枢轴
  const buildArm = (side: -1 | 1): { pivot: THREE.Group; handTip: THREE.Group } => {
    const armPivot = new THREE.Group()
    armPivot.position.set(side * 0.195, 0.345, 0.01)

    const upper = new THREE.Mesh(geos.upperArm, outfitMat)
    armPivot.add(upper)

    const elbow = new THREE.Group()
    elbow.position.set(0, -0.18, 0)
    elbow.rotation.x = ELBOW_PITCH
    armPivot.add(elbow)

    const lower = new THREE.Mesh(geos.forearm, mats.skin)
    elbow.add(lower)

    const handTip = new THREE.Group()
    handTip.position.set(0, -0.175, 0)
    elbow.add(handTip)

    const handMesh = new THREE.Mesh(geos.hand, mats.skin)
    handTip.add(handMesh)

    return { pivot: armPivot, handTip }
  }

  const leftArm = buildArm(-1)
  const rightArm = buildArm(1)
  torsoPivot.add(leftArm.pivot, rightArm.pivot)

  // 4 节铰接可弯曲钓竿（挂在右手握把处）
  const rodBasePivot = new THREE.Group()
  rodBasePivot.position.set(0, 0.0, 0.02)
  rightArm.handTip.add(rodBasePivot)

  const gripMesh = new THREE.Mesh(geos.rodGrip, mats.cork)
  rodBasePivot.add(gripMesh)

  const reelMesh = new THREE.Mesh(geos.rodReel, mats.brass)
  reelMesh.position.set(0.032, 0.14, 0.035)
  rodBasePivot.add(reelMesh)

  const crankMesh = new THREE.Mesh(geos.rodCrank, mats.brass)
  crankMesh.position.set(0.062, 0.14, 0.055)
  rodBasePivot.add(crankMesh)

  const seg0Mesh = new THREE.Mesh(geos.rodSeg0, mats.rodBamboo)
  seg0Mesh.position.y = 0.16
  rodBasePivot.add(seg0Mesh)

  const rodSeg1Pivot = new THREE.Group()
  rodSeg1Pivot.position.y = 0.52
  rodBasePivot.add(rodSeg1Pivot)
  rodSeg1Pivot.add(new THREE.Mesh(geos.rodSeg1, mats.rodBamboo))

  const rodSeg2Pivot = new THREE.Group()
  rodSeg2Pivot.position.y = 0.48
  rodSeg1Pivot.add(rodSeg2Pivot)
  rodSeg2Pivot.add(new THREE.Mesh(geos.rodSeg2, mats.rodBamboo))

  const rodSeg3Pivot = new THREE.Group()
  rodSeg3Pivot.position.y = 0.48
  rodSeg2Pivot.add(rodSeg3Pivot)
  rodSeg3Pivot.add(new THREE.Mesh(geos.rodSeg3, mats.rodBamboo))

  const tipBead = new THREE.Mesh(geos.rodTipBead, mats.rodTip)
  tipBead.position.y = 0.44
  rodSeg3Pivot.add(tipBead)

  const rodTipMarker = new THREE.Object3D()
  rodTipMarker.position.set(0, 0.445, 0)
  rodSeg3Pivot.add(rodTipMarker)

  // 开启角色与钓竿投影
  setShadowFlags(characterPivot, true, true)

  // 透明点击拾取球（挂在 characterPivot 上，不投射阴影）
  const hitMesh = new THREE.Mesh(geos.hitSphere, mats.hit)
  hitMesh.position.set(0, 0.52, 0.04)
  hitMesh.castShadow = false
  hitMesh.receiveShadow = false
  characterPivot.add(hitMesh)

  // ============================================================================
  // 世界空间水域部件：钓丝、红白浮标、扩散涟漪、搜寻青光微粒、鱼王金色光环
  // ============================================================================
  const waterGroup = new THREE.Group()

  // 8 点悬链线钓丝
  const linePositions = new Float32Array(LINE_POINTS * 3)
  const lineGeo = new THREE.BufferGeometry()
  const linePosAttr = new THREE.BufferAttribute(linePositions, 3)
  linePosAttr.setUsage(THREE.DynamicDrawUsage)
  lineGeo.setAttribute('position', linePosAttr)

  const lineMat = new THREE.LineBasicMaterial({
    color: '#e2f4ff',
    transparent: true,
    opacity: 0.78,
  })
  const fishingLine = new THREE.Line(lineGeo, lineMat)
  fishingLine.frustumCulled = false
  waterGroup.add(fishingLine)

  // 红白双色 3D 浮标
  const bobberGroup = new THREE.Group()
  bobberGroup.position.set(pose.castX, 0.04, pose.castZ)
  waterGroup.add(bobberGroup)

  const bTop = new THREE.Mesh(geos.bobberTop, mats.bobberRed)
  bTop.castShadow = true
  const bBot = new THREE.Mesh(geos.bobberBottom, mats.bobberWhite)
  const bPin = new THREE.Mesh(geos.bobberPin, mats.bobberWhite)
  bobberGroup.add(bTop, bBot, bPin)

  // 水面扩散涟漪环
  const rippleMat = new THREE.MeshBasicMaterial({
    color: '#e8ffff',
    transparent: true,
    opacity: 0.48,
    depthWrite: false,
    side: THREE.DoubleSide,
  })
  const rippleMesh = new THREE.Mesh(geos.rippleRing, rippleMat)
  rippleMesh.position.set(pose.castX, 0.032, pose.castZ)
  waterGroup.add(rippleMesh)

  // 传说鱼王金色光环与环绕金星（仅 biting + legendary 显示）
  const legendaryGroup = new THREE.Group()
  legendaryGroup.position.set(pose.castX, 0.045, pose.castZ)
  legendaryGroup.visible = false
  waterGroup.add(legendaryGroup)

  const legendaryRingMat = new THREE.MeshBasicMaterial({
    color: '#fbbf24',
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
  })
  const legendaryRingMesh = new THREE.Mesh(geos.legendaryRing, legendaryRingMat)
  legendaryGroup.add(legendaryRingMesh)

  const legendarySparkles: THREE.Mesh[] = []
  for (let i = 0; i < LEGENDARY_SPARKLE_COUNT; i += 1) {
    const sp = new THREE.Mesh(geos.sparkle, mats.gold)
    legendaryGroup.add(sp)
    legendarySparkles.push(sp)
  }

  // 搜寻阶段青翠微光上升粒子（仅 searching 显示）
  const searchMotesGroup = new THREE.Group()
  searchMotesGroup.position.set(pose.castX, 0.06, pose.castZ)
  searchMotesGroup.visible = false
  waterGroup.add(searchMotesGroup)

  const searchMoteMat = new THREE.MeshBasicMaterial({
    color: '#5ef2e6',
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
  })
  const searchMotes: THREE.Mesh[] = []
  for (let i = 0; i < SEARCH_MOTE_COUNT; i += 1) {
    const m = new THREE.Mesh(geos.sparkle, searchMoteMat)
    searchMotesGroup.add(m)
    searchMotes.push(m)
  }

  const worldHeadPos = new THREE.Vector3(pose.x, pose.y + 1.38 * ANGLER_SCALE, pose.z)
  const screenAnchor: AnglerScreenAnchor = {
    key,
    pondId,
    anglerId: angler.id,
    agentId: angler.agentId,
    name: angler.name,
    phase: angler.phase,
    note: angler.note,
    isLegendaryBite: angler.phase === 'biting' && angler.targetFishRarity === 'legendary',
    worldHeadPos,
  }

  const pickInfo: AnglerPickInfo = {
    pondId,
    anglerId: angler.id,
    agentId: angler.agentId,
    name: angler.name,
  }

  const phaseOffset = hashUnit(key, 73) * TAU

  return {
    key,
    pondId,
    anglerId: angler.id,
    agentId: angler.agentId,
    name: angler.name,
    hatStyle: angler.hatStyle,
    outfitColor: outfitHex,
    phase: angler.phase,
    note: angler.note,
    targetFishRarity: angler.targetFishRarity,
    seatVariant: pose.seatVariant,
    isRaft: pose.isRaft,
    baseX: pose.x,
    baseY: pose.y,
    baseZ: pose.z,
    facingYaw: pose.facingYaw,
    castX: pose.castX,
    castZ: pose.castZ,
    phaseOffset,
    spawnSpring: 0,
    spawnVel: 0,
    castTimer: angler.phase === 'casting' ? 0.14 : 0,
    castSplashedInCycle: false,
    biteEntrySplashed: false,
    rippleTimer: hashUnit(key, 19),
    root,
    seatPropHolder,
    characterPivot,
    torsoPivot,
    headPivot,
    hatHolder,
    leftArmPivot: leftArm.pivot,
    rightArmPivot: rightArm.pivot,
    leftLegPivot,
    rightLegPivot,
    rodBasePivot,
    rodSeg1Pivot,
    rodSeg2Pivot,
    rodSeg3Pivot,
    rodTipMarker,
    headAnchorMarker,
    hitMesh,
    waterGroup,
    bobberGroup,
    rippleMesh,
    rippleMat,
    legendaryGroup,
    legendaryRingMesh,
    legendaryRingMat,
    legendarySparkles,
    searchMotesGroup,
    searchMotes,
    searchMoteMat,
    fishingLine,
    lineGeo,
    linePosAttr,
    linePositions,
    lineMat,
    outfitMat,
    screenAnchor,
    pickInfo,
  }
}

function disposeAnglerRig(rig: AnglerRig): void {
  rig.lineGeo.dispose()
  rig.lineMat.dispose()
  rig.rippleMat.dispose()
  rig.legendaryRingMat.dispose()
  rig.searchMoteMat.dispose()
  rig.outfitMat.dispose()
}

// ============================================================================
// 主系统工厂：createIslandAnglerSystem
// ============================================================================

export function createIslandAnglerSystem(mats: AtollMaterialLibrary): IslandAnglerSystem {
  const group = new THREE.Group()
  group.name = 'island-anglers-system'

  const shared = createSharedAnglerAssets()
  const rigs = new Map<string, AnglerRig>()
  const hitMeshMap = new Map<THREE.Object3D, AnglerRig>()

  let cachedHitMeshes: THREE.Mesh[] = []
  let cachedScreenAnchors: AnglerScreenAnchor[] = []

  // 零分配每帧复用的暂存向量
  const scratchTip = new THREE.Vector3()
  const scratchBob = new THREE.Vector3()
  const scratchSeenKeys = new Set<string>()

  const rebuildCaches = (): void => {
    cachedHitMeshes = []
    cachedScreenAnchors = []
    hitMeshMap.clear()
    for (const rig of rigs.values()) {
      cachedHitMeshes.push(rig.hitMesh)
      cachedScreenAnchors.push(rig.screenAnchor)
      hitMeshMap.set(rig.hitMesh, rig)
    }
  }

  const sync = (
    entries: readonly AnglerIslandAnchor[],
    islands: readonly IslandPlacement[],
  ): void => {
    scratchSeenKeys.clear()
    let rosterChanged = false

    for (let eIdx = 0; eIdx < entries.length; eIdx += 1) {
      const entry = entries[eIdx]
      const anglers = entry.anglers
      for (let aIdx = 0; aIdx < anglers.length; aIdx += 1) {
        const angler = anglers[aIdx]
        const key = `${entry.pondId}:${angler.id}`
        scratchSeenKeys.add(key)

        const seatIndex = Number.isFinite(angler.seatIndex) ? angler.seatIndex : aIdx
        const pose = computeSeatPose(entry.placement, entry.dockTip, seatIndex, islands)
        const existing = rigs.get(key)

        if (!existing) {
          const rig = createAnglerRig(key, entry.pondId, angler, pose, shared, mats)
          group.add(rig.root)
          group.add(rig.waterGroup)
          rigs.set(key, rig)
          rosterChanged = true
        } else {
          // 检测状态切换以触发一次性演出（如刚进入 casting / biting）
          if (existing.phase !== angler.phase) {
            if (angler.phase === 'casting') {
              existing.castTimer = 0.12
              existing.castSplashedInCycle = false
            }
            if (angler.phase === 'biting') {
              existing.biteEntrySplashed = false
            }
            existing.phase = angler.phase
          }

          existing.agentId = angler.agentId
          existing.name = angler.name
          existing.note = angler.note
          existing.targetFishRarity = angler.targetFishRarity

          // 更新服装颜色（无重新分配）
          const nextHex = resolveOutfitHex(angler.outfitColor, seatIndex)
          if (existing.outfitColor !== nextHex) {
            existing.outfitColor = nextHex
            existing.outfitMat.color.set(nextHex)
          }

          // 若帽子款式改变则原地替换帽饰子组
          if (existing.hatStyle !== angler.hatStyle) {
            existing.hatStyle = angler.hatStyle
            existing.hatHolder.clear()
            existing.hatHolder.add(buildHatGroup(angler.hatStyle, shared))
          }

          // 若席位类型变化则替换坐具道具
          if (existing.seatVariant !== pose.seatVariant) {
            existing.seatVariant = pose.seatVariant
            existing.seatPropHolder.clear()
            existing.seatPropHolder.add(buildSeatPropGroup(pose.seatVariant, shared, mats))
            existing.characterPivot.position.y = pose.seatHeightOffset
          }

          existing.isRaft = pose.isRaft
          existing.baseX = pose.x
          existing.baseY = pose.y
          existing.baseZ = pose.z
          existing.facingYaw = pose.facingYaw
          existing.castX = pose.castX
          existing.castZ = pose.castZ

          existing.root.position.set(pose.x, pose.y, pose.z)
          existing.root.rotation.y = pose.facingYaw

          // 同步复用元信息
          existing.screenAnchor.agentId = angler.agentId
          existing.screenAnchor.name = angler.name
          existing.screenAnchor.phase = angler.phase
          existing.screenAnchor.note = angler.note
          existing.screenAnchor.isLegendaryBite =
            angler.phase === 'biting' && angler.targetFishRarity === 'legendary'
          existing.screenAnchor.worldHeadPos.set(pose.x, pose.y + 1.38 * ANGLER_SCALE, pose.z)

          existing.pickInfo.agentId = angler.agentId
          existing.pickInfo.name = angler.name
        }
      }
    }

    // 移除已离开岛屿的钓手并彻底释放其动态 GPU 资源
    for (const [key, rig] of rigs.entries()) {
      if (scratchSeenKeys.has(key)) continue
      group.remove(rig.root)
      group.remove(rig.waterGroup)
      disposeAnglerRig(rig)
      rigs.delete(key)
      rosterChanged = true
    }

    if (rosterChanged) {
      rebuildCaches()
    }
  }

  const update = (
    time: number,
    dt: number,
    onCastSplash?: (x: number, z: number, gold?: boolean) => void,
  ): void => {
    const stepDt = clamp(dt, 0.001, 0.08)

    for (const rig of rigs.values()) {
      const ph = rig.phaseOffset
      const isLegendary = rig.phase === 'biting' && rig.targetFishRarity === 'legendary'

      // 1. 新钓手弹出微弹性弹簧动画（settling smoothly at ANGLER_SCALE）
      if (rig.spawnSpring < 0.999 || Math.abs(rig.spawnVel) > 0.002) {
        const force = (1 - rig.spawnSpring) * 145
        rig.spawnVel = (rig.spawnVel + force * stepDt) * Math.exp(-11.5 * stepDt)
        rig.spawnSpring += rig.spawnVel * stepDt
        if (Math.abs(1 - rig.spawnSpring) < 0.002 && Math.abs(rig.spawnVel) < 0.002) {
          rig.spawnSpring = 1
          rig.spawnVel = 0
        }
        const s = Math.max(0.01, rig.spawnSpring) * ANGLER_SCALE
        rig.root.scale.setScalar(s)
      }

      // 2. 浮筏席位（seat 3）随海浪轻柔起伏摇摆
      if (rig.isRaft) {
        rig.root.position.set(
          rig.baseX,
          rig.baseY + Math.sin(time * 2.1 + ph) * 0.045,
          rig.baseZ,
        )
        rig.root.rotation.set(
          Math.sin(time * 1.65 + ph * 1.3) * 0.045,
          rig.facingYaw,
          Math.cos(time * 1.9 + ph * 0.7) * 0.055,
        )
      } else {
        rig.root.position.set(rig.baseX, rig.baseY, rig.baseZ)
        rig.root.rotation.set(0, rig.facingYaw, 0)
      }

      // 3. 5 阶段演出姿态参数计算
      let torsoPitch = 0
      let torsoRoll = 0
      let headPitch = 0
      let headYaw = 0
      let rightArmPitch = -0.38
      let rightArmRoll = -0.1
      let leftArmPitch = -0.25
      let leftArmRoll = 0.14
      let leftLegKick = 0
      let rightLegKick = 0
      let targetRodAngle = 0.9
      let rodBaseRoll = 0
      let rodBend = 0.08
      let lineSag = 0.24
      let lineBuzz = 0

      // 浮标默认位于投竿水域点
      let bobX = rig.castX
      let bobY = 0.04
      let bobZ = rig.castZ
      let bobberTiltX = 0
      let bobberTiltZ = 0
      let rippleSpeed = 0.55
      let rippleMaxScale = 2.1
      let rippleBaseAlpha = 0.42
      let bobberInFlight = false
      let flightU = 0

      const breathe = Math.sin(time * 2.1 + ph)

      if (rig.phase === 'idle' || rig.phase === 'needs_setup') {
        // 悠闲坐姿呼吸、轻轻晃腿、平和守竿
        torsoPitch = 0.04 + breathe * 0.025
        torsoRoll = Math.sin(time * 0.9 + ph) * 0.025
        headPitch = 0.08 + breathe * 0.03
        headYaw =
          rig.phase === 'needs_setup'
            ? Math.sin(time * 1.15 + ph) * 0.34
            : Math.sin(time * 0.72 + ph) * 0.22
        rightArmPitch = -0.36 + breathe * 0.03
        leftArmPitch = -0.18 - breathe * 0.02
        leftLegKick = Math.sin(time * 2.3 + ph) * 0.16
        rightLegKick = Math.sin(time * 2.3 + ph + Math.PI) * 0.16
        targetRodAngle = 0.92 + breathe * 0.035
        rodBend = 0.09 + breathe * 0.025
        bobY = 0.04 + Math.sin(time * 2.4 + ph) * 0.018
        bobberTiltX = Math.sin(time * 1.9 + ph) * 0.08
        bobberTiltZ = Math.cos(time * 1.7 + ph) * 0.08
        lineSag = 0.24
        rig.lineMat.color.setHex(0xe2f4ff)
        rig.rippleMat.color.setHex(0xe8ffff)
      } else if (rig.phase === 'casting') {
        // 活力甩竿循环：后拉蓄力 -> 挥竿猛甩 -> 抛物线落水 -> 激起水花涟漪
        const prevCycle = Math.floor(rig.castTimer / CAST_CYCLE_SEC)
        rig.castTimer += stepDt
        const nextCycle = Math.floor(rig.castTimer / CAST_CYCLE_SEC)
        if (nextCycle !== prevCycle) {
          rig.castSplashedInCycle = false
        }
        const u = (rig.castTimer % CAST_CYCLE_SEC) / CAST_CYCLE_SEC

        if (u < CAST_RELEASE_U) {
          // 蓄力后仰
          const k = smoothstep(0, CAST_RELEASE_U, u)
          torsoPitch = lerp(0.05, -0.24, k)
          headPitch = lerp(0.06, -0.14, k)
          rightArmPitch = lerp(-0.35, -2.05, k)
          leftArmPitch = lerp(-0.2, -0.68, k)
          targetRodAngle = lerp(0.84, -0.52, k)
          rodBend = lerp(0.08, -0.22, k)
          bobberInFlight = true
          flightU = 0
          lineSag = 0.06
        } else if (u < CAST_PLOP_U) {
          // 挥臂前甩，浮标沿抛物线飞向水面
          const k = smoothstep(CAST_RELEASE_U, CAST_PLOP_U, u)
          torsoPitch = lerp(-0.24, 0.24, k)
          headPitch = lerp(-0.14, 0.16, k)
          rightArmPitch = lerp(-2.05, -0.42, k)
          leftArmPitch = lerp(-0.68, -0.18, k)
          targetRodAngle = lerp(-0.52, 1.14, k)
          rodBend = Math.sin(k * Math.PI) * 0.36 + 0.08
          bobberInFlight = true
          flightU = k
          lineSag = 0.08
        } else {
          // 落水瞬间触发水花回调，随后回稳轻晃
          if (!rig.castSplashedInCycle) {
            rig.castSplashedInCycle = true
            rig.rippleTimer = 0
            onCastSplash?.(rig.castX, rig.castZ, false)
          }
          const settle = smoothstep(CAST_PLOP_U, 0.72, u)
          const postBounce = Math.exp(-(u - CAST_PLOP_U) * 7) * Math.sin((u - CAST_PLOP_U) * 32)
          torsoPitch = lerp(0.24, 0.08, settle)
          headPitch = lerp(0.16, 0.1, settle)
          rightArmPitch = lerp(-0.42, -0.36, settle)
          leftArmPitch = lerp(-0.18, -0.22, settle)
          targetRodAngle = lerp(1.14, 0.86, settle)
          rodBend = 0.14 + postBounce * 0.12
          bobY = 0.04 + postBounce * 0.06
          rippleSpeed = 1.35
          rippleMaxScale = 3.2
          rippleBaseAlpha = 0.65
          lineSag = lerp(0.12, 0.22, settle)
        }
        leftLegKick = Math.sin(time * 3.1 + ph) * 0.1
        rightLegKick = -leftLegKick
        rig.lineMat.color.setHex(0xe8f9ff)
        rig.rippleMat.color.setHex(0xffffff)
      } else if (rig.phase === 'searching') {
        // 专注前倾 + 周期性轻抖竿尖诱鱼 + 水面青翠微光上升粒子
        const jigWave = Math.max(0, Math.sin(time * 2.8 + ph))
        const jig = jigWave * jigWave * jigWave * jigWave
        torsoPitch = 0.18 + Math.sin(time * 2.4 + ph) * 0.028 - jig * 0.04
        torsoRoll = Math.sin(time * 1.4 + ph) * 0.02
        headPitch = 0.16 + Math.sin(time * 2.0 + ph) * 0.03
        headYaw = Math.sin(time * 1.1 + ph) * 0.08
        rightArmPitch = -0.44 - jig * 0.24
        leftArmPitch = -0.34 - jig * 0.08
        leftLegKick = Math.sin(time * 1.8 + ph) * 0.06
        rightLegKick = -leftLegKick
        targetRodAngle = 0.78 - jig * 0.14
        rodBend = 0.22 + jig * 0.18 + Math.sin(time * 3.6 + ph) * 0.03
        bobY = 0.04 + Math.sin(time * 3.8 + ph) * 0.022 + jig * 0.025
        bobberTiltX = Math.sin(time * 3.1 + ph) * 0.14
        bobberTiltZ = Math.cos(time * 2.7 + ph) * 0.12
        rippleSpeed = 0.95
        rippleMaxScale = 2.6
        rippleBaseAlpha = 0.56
        lineSag = 0.15 - jig * 0.05
        rig.lineMat.color.setHex(0x8ff7ef)
        rig.rippleMat.color.setHex(0x7efce8)
      } else if (rig.phase === 'biting') {
        // 戏剧化大鱼咬钩搏斗：钓竿拉出超大满月弯弧 + 角色后仰发力 + 浮标剧烈拉扯水花！
        if (!rig.biteEntrySplashed) {
          rig.biteEntrySplashed = true
          rig.rippleTimer = 0
          onCastSplash?.(rig.castX, rig.castZ, isLegendary)
        }
        const tug = Math.sin(time * 7.6 + ph)
        const fastFight = Math.sin(time * 14 + ph)
        torsoPitch = -0.28 - tug * 0.1
        torsoRoll = Math.sin(time * 5.2 + ph) * 0.09
        headPitch = -0.06 - tug * 0.06
        headYaw = Math.sin(time * 6.5 + ph) * 0.12
        rightArmPitch = -0.88 - tug * 0.18
        rightArmRoll = -0.14 + Math.sin(time * 6.0 + ph) * 0.08
        leftArmPitch = -0.78 - tug * 0.16
        leftArmRoll = 0.22
        leftLegKick = -0.18 + tug * 0.06
        rightLegKick = -0.18 - tug * 0.06
        // 抬高竿柄，配合极大弯曲度形成醒目满弓曲线
        targetRodAngle = 0.36 + tug * 0.09
        rodBaseRoll = Math.sin(time * 8.4 + ph) * 0.07
        rodBend = 0.85 + 0.25 * fastFight
        // 浮标在水中剧烈左右拉扯并猛烈沉浮
        bobX = rig.castX + Math.sin(time * 11.2 + ph) * 0.24
        bobZ = rig.castZ + Math.cos(time * 14.6 + ph) * 0.19
        bobY = 0.015 + Math.sin(time * 17.5 + ph) * 0.065
        bobberTiltX = Math.sin(time * 16 + ph) * 0.42
        bobberTiltZ = Math.cos(time * 15 + ph) * 0.38
        rippleSpeed = 2.15
        rippleMaxScale = isLegendary ? 4.2 : 3.5
        rippleBaseAlpha = 0.78
        lineSag = 0.015
        lineBuzz = 0.016
        rig.lineMat.color.setHex(isLegendary ? 0xfde047 : 0xffffff)
        rig.rippleMat.color.setHex(isLegendary ? 0xfcd34d : 0xdffeff)
      } else {
        // 'resting'：鱼篓满标或暂停歇息 —— 钓竿安全向后斜靠肩头，人物轻松摇晃
        torsoPitch = -0.14 + breathe * 0.025
        torsoRoll = Math.sin(time * 1.05 + ph) * 0.065
        headPitch = -0.08 + Math.sin(time * 1.15 + ph) * 0.04
        headYaw = Math.sin(time * 0.65 + ph) * 0.28
        rightArmPitch = -0.18 + breathe * 0.02
        rightArmRoll = -0.22
        leftArmPitch = -0.12
        leftLegKick = Math.sin(time * 1.45 + ph) * 0.12
        rightLegKick = Math.sin(time * 1.45 + ph + 2.2) * 0.12
        targetRodAngle = -0.48 + breathe * 0.02
        rodBaseRoll = -0.3
        rodBend = 0.05
        // 浮标收近岸边安静漂浮
        bobX = lerp(rig.baseX, rig.castX, 0.48)
        bobZ = lerp(rig.baseZ, rig.castZ, 0.48)
        bobY = 0.04 + Math.sin(time * 1.6 + ph) * 0.012
        rippleSpeed = 0.32
        rippleMaxScale = 1.55
        rippleBaseAlpha = 0.25
        lineSag = 0.34
        rig.lineMat.color.setHex(0xcbe2f0)
        rig.rippleMat.color.setHex(0xd8f0f8)
      }

      // 4. 应用关节旋转与 4 节钓竿渐进弧形弯曲
      rig.torsoPivot.rotation.set(torsoPitch, 0, torsoRoll)
      rig.torsoPivot.scale.y = 1 + breathe * 0.018
      rig.headPivot.rotation.set(headPitch, headYaw, -torsoRoll * 0.45)
      rig.rightArmPivot.rotation.set(rightArmPitch, 0, rightArmRoll)
      rig.leftArmPivot.rotation.set(leftArmPitch, 0, leftArmRoll)
      rig.leftLegPivot.rotation.x = leftLegKick
      rig.rightLegPivot.rotation.x = rightLegKick

      // 精确抵消躯干与手臂俯仰角，使钓竿始终对齐期望的世界仰角
      const rodBasePitch = targetRodAngle - (torsoPitch + rightArmPitch + ELBOW_PITCH)
      rig.rodBasePivot.rotation.set(rodBasePitch, 0, rodBaseRoll)
      rig.rodSeg1Pivot.rotation.x = rodBend * 0.24
      rig.rodSeg2Pivot.rotation.x = rodBend * 0.48
      rig.rodSeg3Pivot.rotation.x = rodBend * 0.72

      // 刷新角色局部世界矩阵，以零分配读取精确竿尖与头顶锚点坐标
      rig.root.updateMatrixWorld(true)
      rig.rodTipMarker.getWorldPosition(scratchTip)
      rig.headAnchorMarker.getWorldPosition(rig.screenAnchor.worldHeadPos)

      // 5. 若处于抛竿飞行阶段，计算浮标从竿尖到落水点的抛物线轨迹
      if (bobberInFlight) {
        if (flightU <= 0.001) {
          bobX = scratchTip.x
          bobY = Math.max(0.18, scratchTip.y - 0.14)
          bobZ = scratchTip.z
        } else {
          bobX = lerp(scratchTip.x, rig.castX, flightU)
          bobZ = lerp(scratchTip.z, rig.castZ, flightU)
          const arcLift = Math.sin(flightU * Math.PI) * 1.35
          bobY = lerp(scratchTip.y - 0.1, 0.04, flightU) + arcLift
        }
      }

      rig.bobberGroup.position.set(bobX, bobY, bobZ)
      rig.bobberGroup.rotation.set(bobberTiltX, time * 0.6 + ph, bobberTiltZ)
      scratchBob.set(bobX, bobY + 0.09, bobZ)

      // 6. 原地更新 8 点弯曲悬链线钓丝顶点（零分配）
      const posArr = rig.linePositions
      for (let i = 0; i < LINE_POINTS; i += 1) {
        const u = i / (LINE_POINTS - 1)
        const arch = 4 * u * (1 - u)
        let lx = lerp(scratchTip.x, scratchBob.x, u)
        let ly = lerp(scratchTip.y, scratchBob.y, u) - lineSag * arch
        let lz = lerp(scratchTip.z, scratchBob.z, u)
        if (lineBuzz > 0 && i > 0 && i < LINE_POINTS - 1) {
          const vib = Math.sin(time * 38 + u * 8 + ph) * lineBuzz * arch
          lx += vib
          lz -= vib * 0.7
        }
        if (ly < 0.025) ly = 0.025
        const idx = i * 3
        posArr[idx] = lx
        posArr[idx + 1] = ly
        posArr[idx + 2] = lz
      }
      rig.linePosAttr.needsUpdate = true

      // 7. 水面扩散涟漪动画（浮标离水飞行期间隐藏）
      if (bobberInFlight) {
        rig.rippleMesh.visible = false
      } else {
        rig.rippleMesh.visible = true
        rig.rippleTimer = (rig.rippleTimer + stepDt * rippleSpeed) % 1
        const ru = rig.rippleTimer
        const rScale = lerp(0.55, rippleMaxScale, ru)
        rig.rippleMesh.position.set(bobX, 0.032, bobZ)
        rig.rippleMesh.scale.setScalar(rScale)
        rig.rippleMat.opacity = (1 - ru) * (1 - ru) * rippleBaseAlpha
      }

      // 8. 搜寻阶段青翠微光上升粒子
      const showSearchMotes = rig.phase === 'searching'
      rig.searchMotesGroup.visible = showSearchMotes
      if (showSearchMotes) {
        rig.searchMotesGroup.position.set(bobX, 0.06, bobZ)
        for (let i = 0; i < SEARCH_MOTE_COUNT; i += 1) {
          const mote = rig.searchMotes[i]
          const mu = (time * 0.58 + i / SEARCH_MOTE_COUNT + ph * 0.15) % 1
          const swirl = time * 1.9 + i * (TAU / SEARCH_MOTE_COUNT) + ph
          const rad = 0.2 + Math.sin(mu * Math.PI) * 0.18
          mote.position.set(Math.cos(swirl) * rad, mu * 1.18, Math.sin(swirl) * rad)
          const pulse = Math.sin(mu * Math.PI) * 0.92
          mote.scale.setScalar(Math.max(0.01, pulse))
          mote.rotation.y = time * 2.4 + i
        }
      }

      // 9. 传说鱼王咬钩：耀眼旋转金环 + 跃动金星粒子
      rig.legendaryGroup.visible = isLegendary
      if (isLegendary) {
        rig.legendaryGroup.position.set(bobX, 0.048, bobZ)
        const goldPulse = 1 + Math.sin(time * 9.5 + ph) * 0.14
        rig.legendaryRingMesh.scale.set(goldPulse, 1, goldPulse)
        rig.legendaryRingMesh.rotation.y = time * 2.2
        rig.legendaryRingMat.opacity = 0.65 + Math.sin(time * 11 + ph) * 0.25

        for (let i = 0; i < LEGENDARY_SPARKLE_COUNT; i += 1) {
          const sp = rig.legendarySparkles[i]
          const su = (time * 0.9 + i / LEGENDARY_SPARKLE_COUNT) % 1
          const orbit = time * 3.2 + (i / LEGENDARY_SPARKLE_COUNT) * TAU + ph
          const r = 0.44 + Math.sin(su * Math.PI) * 0.18
          sp.position.set(Math.cos(orbit) * r, 0.08 + su * 0.95, Math.sin(orbit) * r)
          const sScale = Math.sin(su * Math.PI) * 1.25
          sp.scale.setScalar(Math.max(0.01, sScale))
          sp.rotation.set(time * 3.5, time * 4.2 + i, 0)
        }
      }
    }
  }

  const getHitMeshes = (): THREE.Mesh[] => cachedHitMeshes

  const resolveHit = (obj: THREE.Object3D): AnglerPickInfo | null => {
    let cur: THREE.Object3D | null = obj
    while (cur) {
      const rig = hitMeshMap.get(cur)
      if (rig) return rig.pickInfo
      cur = cur.parent
    }
    return null
  }

  const getScreenAnchors = (): readonly AnglerScreenAnchor[] => cachedScreenAnchors

  const dispose = (): void => {
    for (const rig of rigs.values()) {
      group.remove(rig.root)
      group.remove(rig.waterGroup)
      disposeAnglerRig(rig)
    }
    rigs.clear()
    hitMeshMap.clear()
    cachedHitMeshes = []
    cachedScreenAnchors = []
    shared.dispose()
  }

  return {
    group,
    sync,
    update,
    getHitMeshes,
    resolveHit,
    getScreenAnchors,
    dispose,
  }
}
