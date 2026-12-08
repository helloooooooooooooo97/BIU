/**
 * 灵池环礁 · 3D 活态珠光果冻小 Biu 驻岛钓手与 5 阶段实时垂钓演出系统
 * 风格融合《塞尔达：风之杖》×《动物森友会》× BIU 品牌果冻吉祥物：
 * - 每座池塘岛按席位（0=主栈桥尽头, 1=海岸礁石, 2=沙滩浮木凳, 3=浅海系泊木筏）驻守 1~4 只 Q 弹 3D 果冻小 Biu，零建筑穿模
 * - 4 款标志性高辨识头饰（草帽 / 渔夫帽 / 潜水护目镜 / 游艇船长帽）+ 极光珠光机身色 + 背负编织鱼篓 + 周期性眨眼
 * - 4 节铰接真弯曲钓竿 + 8 点零分配悬链线钓丝 + 红白浮标 + 涟漪环 + 青翠搜寻微光粒子 + 传说鱼王金环
 * - 60fps 零每帧内存分配：全角色共享静态几何体、原地更新 BufferAttribute 与复用的头顶锚点向量
 */
import * as THREE from 'three'
import type {
  AgentMascot,
  AnglerHatStyle,
  AnglerLivePhase,
  AnglerRuntimeView,
  FishRarity,
} from '../shared/types.ts'
import {
  hashUnit,
  sampleTerrainHeight,
  type FisheryKey,
  type IslandPlacement,
} from './atoll-layout.ts'
import { loadGrokGeoData } from './mascot-avatar.tsx'
import type { AtollMaterialLibrary } from './pbr-textures.ts'
import {
  applyBiuBlobMascot,
  createBiuBlobCharacter,
  populateBiuBlobHat,
  updateBiuBlobBillboard,
  updateBiuBlobBlink,
  type BiuBlobHat,
  type BiuBlobRig,
} from './world-biu-blob.ts'

export interface AnglerIslandAnchor {
  pondId: string
  placement: IslandPlacement
  dockTip: THREE.Vector3
  anglers: readonly AnglerRuntimeView[]
}

export interface AnglerCastAnchor {
  key: string
  pondId: string
  anglerId: string
  agentId: string
  color: string
  /** 实时 3D 竿尖世界坐标（每帧原地更新，供鱼获浮漂钓线动态牵引） */
  rodTipPos: THREE.Vector3
  castX: number
  castZ: number
  outDirX: number
  outDirZ: number
}

export interface AnglerScreenAnchor {
  key: string // `${pondId}:${anglerId}`
  pondId: string
  anglerId: string
  agentId: string
  name: string
  color: string
  phase: AnglerLivePhase
  actionLabel: string
  hookedCount: number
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
  sync: (
    entries: readonly AnglerIslandAnchor[],
    islands: readonly IslandPlacement[],
    fisheryKey?: FisheryKey,
  ) => void
  /** Animates all 5 fishing stages at 60fps; calls onCastSplash when an angler throws their bobber! */
  update: (
    time: number,
    dt: number,
    onCastSplash?: (x: number, z: number, gold?: boolean) => void,
    cameraPos?: THREE.Vector3,
  ) => void
  /** Clickable invisible hit spheres for Raycaster picking (clicking an angler opens their BIU agent session) */
  getHitMeshes: () => THREE.Mesh[]
  resolveHit: (obj: THREE.Object3D) => AnglerPickInfo | null
  /** World-space head anchor points for crisp lightweight status micro-badges */
  getScreenAnchors: () => readonly AnglerScreenAnchor[]
  /** World-space rod tip & water cast sector anchors for binding hooked fish bobbers to their owning angler */
  getCastAnchors: () => ReadonlyMap<string, AnglerCastAnchor>
  dispose: () => void
}

// ============================================================================
// 常量与小工具
// ============================================================================

const TAU = Math.PI * 2
const ANGLER_SCALE = 1.15
const BLOB_CHARACTER_SCALE = 1.25
const ROD_MOUNT_SCALE = 0.82
const LINE_POINTS = 8
const SEARCH_MOTE_COUNT = 3
const LEGENDARY_SPARKLE_COUNT = 4
const CAST_CYCLE_SEC = 2.45
const CAST_RELEASE_U = 0.28
const CAST_PLOP_U = 0.46
const FALLBACK_OUTFITS = ['#26d09c', '#38bdf8', '#fb923c', '#a78bfa', '#f472b6'] as const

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

/** 按中国 6 大钓场地域特色自动切换驻岛 Agent 小 Biu 钓手的限定帽饰 */
function resolveRegionalAnglerHat(
  baseHat: AnglerHatStyle,
  fisheryKey: FisheryKey,
  seatIndex: number,
  seed: number,
): BiuBlobHat {
  switch (fisheryKey) {
    case 'sailimu':
      return 'doppa'
    case 'jiuzhaigou':
      return 'tibetan'
    case 'duanqiao':
      return 'bamboo'
    case 'huanghe':
      return 'shaanbei'
    case 'wuhan':
      if (baseHat === 'bucket' || baseHat === 'goggles') return baseHat
      return (Math.abs(Math.floor(seatIndex)) + (seed >= 0.5 ? 1 : 0)) % 2 === 0
        ? 'bucket'
        : 'goggles'
    case 'xisha':
    default:
      return baseHat
  }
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
    cork: THREE.MeshStandardMaterial
    brass: THREE.MeshStandardMaterial
    rodBamboo: THREE.MeshStandardMaterial
    rodTip: THREE.MeshStandardMaterial
    gold: THREE.MeshStandardMaterial
    bobberRed: THREE.MeshStandardMaterial
    bobberWhite: THREE.MeshStandardMaterial
    cushion: THREE.MeshStandardMaterial
    hit: THREE.MeshBasicMaterial
  }
  dispose: () => void
}

function createSharedAnglerAssets(): SharedAnglerAssets {
  // 1. 4 节弯曲钓竿（每节沿 +Y 向上延伸，便于通过 rotation.x 逐节弯弧）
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

  // 2. 席位道具（坐垫 / 礁石 / 海岸浮木 / 系泊木筏）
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

  // 3. 浮标与水波 / 粒子特效
  const bobberTop = new THREE.SphereGeometry(0.118, 10, 8, 0, TAU, 0, Math.PI * 0.52)
  const bobberBottom = new THREE.SphereGeometry(0.118, 10, 8, 0, TAU, Math.PI * 0.48, Math.PI * 0.52)
  const bobberPin = new THREE.CylinderGeometry(0.014, 0.018, 0.15, 6)
  bobberPin.translate(0, 0.13, 0)

  const rippleRing = new THREE.RingGeometry(0.16, 0.28, 22)
  rippleRing.rotateX(-Math.PI * 0.5)

  const legendaryRing = new THREE.TorusGeometry(0.44, 0.036, 8, 24)
  legendaryRing.rotateX(Math.PI * 0.5)

  const sparkle = new THREE.OctahedronGeometry(0.068, 0)

  // 4. 射线拾取透明球（略微收敛半径，避免旋转海岛时误触钓手）
  const hitSphere = new THREE.SphereGeometry(0.68, 10, 8)

  const geos = {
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
    cork: new THREE.MeshStandardMaterial({ color: '#d5a46b', roughness: 0.86, metalness: 0.0 }),
    brass: new THREE.MeshStandardMaterial({ color: '#e2b34c', roughness: 0.28, metalness: 0.72 }),
    rodBamboo: new THREE.MeshStandardMaterial({ color: '#bd7c3e', roughness: 0.42, metalness: 0.08 }),
    rodTip: new THREE.MeshStandardMaterial({
      color: '#ff6d4a',
      emissive: '#ff522e',
      emissiveIntensity: 0.28,
      roughness: 0.35,
    }),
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
  seatVariant: 0 | 1 | 2 | 3 | 4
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
  const seatVariant = (normSeat % 5) as 0 | 1 | 2 | 3 | 4
  const overflowRing = Math.floor(normSeat / 5)
  const extraAngle = overflowRing > 0 ? overflowRing * 0.36 * (overflowRing % 2 === 0 ? 1 : -1) : 0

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
      castX: x + dirX * 3.35,
      castZ: z + dirZ * 3.35,
      seatVariant: 0,
      isRaft: false,
      seatHeightOffset: 0.08,
    }
  }

  if (seatVariant === 1) {
    // 席位 1：dockAngle + 1.18 rad 海岸礁石与木凳
    const ang = dockAngle + 1.18 + extraAngle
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
      castX: x + dirX * 3.45,
      castZ: z + dirZ * 3.45,
      seatVariant: 1,
      isRaft: false,
      seatHeightOffset: 0.26,
    }
  }

  if (seatVariant === 2) {
    // 席位 2：dockAngle - 1.18 rad 海岸浮木长凳
    const ang = dockAngle - 1.18 + extraAngle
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
      castX: x + dirX * 3.45,
      castZ: z + dirZ * 3.45,
      seatVariant: 2,
      isRaft: false,
      seatHeightOffset: 0.24,
    }
  }

  if (seatVariant === 3) {
    // 席位 3：dockAngle + 2.35 rad 沙滩暖阳软垫钓位
    const ang = dockAngle + 2.35 + extraAngle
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
      castX: x + dirX * 3.45,
      castZ: z + dirZ * 3.45,
      seatVariant: 3,
      isRaft: false,
      seatHeightOffset: 0.18,
    }
  }

  // 席位 4（或溢出）：dockAngle - 2.35 rad 浅海绿松石水域系泊木筏，随海浪轻柔起伏
  const ang = dockAngle - 2.35 + extraAngle
  const dirX = Math.cos(ang)
  const dirZ = Math.sin(ang)
  let dist = placement.radius + 2.35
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
    castX: x + dirX * 3.25,
    castZ: z + dirZ * 3.25,
    seatVariant: 4,
    isRaft: true,
    seatHeightOffset: 0.34,
  }
}

// ============================================================================
// 部件构建器：席位道具、果冻小 Biu 角色与 4 节弯曲钓竿
// ============================================================================

function buildAnglerCharacter(
  outfitHex: string,
  hatStyle: BiuBlobHat,
  atollMats: AtollMaterialLibrary,
  seed: number,
  mascot?: AgentMascot,
): BiuBlobRig {
  return createBiuBlobCharacter({
    color: outfitHex,
    hat: hatStyle,
    mascot,
    mats: atollMats,
    scale: BLOB_CHARACTER_SCALE,
    withCreel: false,
    seed,
  })
}

function buildSeatPropGroup(
  variant: 0 | 1 | 2 | 3 | 4,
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
  } else if (variant === 3) {
    // 席位 3：沙滩原木小方墩 + 暖阳坐垫
    const crate = new THREE.Mesh(geos.raftCrate, atollMats.wood)
    crate.scale.set(0.92, 0.56, 0.92)
    crate.position.set(0, 0.06, 0)
    g.add(crate)
    const pad = new THREE.Mesh(geos.dockCushion, mats.cushion)
    pad.position.y = 0.14
    g.add(pad)
  } else {
    // 席位 4：系泊浅海木筏（5 根原木绑扎 + 双横梁 + 诱饵木箱座 + 系缆桩与盘绳）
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
  hatStyle: BiuBlobHat
  outfitColor: string
  mascot?: AgentMascot
  phase: AnglerLivePhase
  actionLabel: string
  hookedCount: number
  note?: string
  targetFishRarity?: FishRarity
  seatVariant: 0 | 1 | 2 | 3 | 4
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
  blobRig: BiuBlobRig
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
  bobberTopMat: THREE.MeshStandardMaterial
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

  // 复用屏幕锚点、鱼获浮漂挂载锚点与点击信息
  screenAnchor: AnglerScreenAnchor
  castAnchor: AnglerCastAnchor
  pickInfo: AnglerPickInfo
}

function createAnglerRig(
  key: string,
  pondId: string,
  angler: AnglerRuntimeView,
  hatStyle: BiuBlobHat,
  pose: SeatPose,
  shared: SharedAnglerAssets,
  atollMats: AtollMaterialLibrary,
): AnglerRig {
  const { geos, mats } = shared
  const outfitHex = resolveOutfitHex(angler.outfitColor, angler.seatIndex)
  const seed = hashUnit(key, 37)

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

  // 3D 真实 Agent 吉祥物钓手（与创建的 /agents 头像 1:1 一致：造型 / 渐变色 / 眼型 + 当地限定帽饰）
  const blobRig = buildAnglerCharacter(outfitHex, hatStyle, atollMats, seed, angler.mascot)
  characterPivot.add(blobRig.root)

  // 头顶标签世界坐标标记（略高于 2.5D 高清吉祥物头顶）
  const headAnchorMarker = new THREE.Object3D()
  headAnchorMarker.position.set(0, 1.24, 0)
  blobRig.squashGroup.add(headAnchorMarker)

  // 4 节铰接可弯曲钓竿（挂在果冻小 Biu 右侧小鳍枢轴上，向前探向海面）
  const rodBasePivot = new THREE.Group()
  rodBasePivot.position.set(0.07, -0.02, 0.12)
  rodBasePivot.scale.setScalar(ROD_MOUNT_SCALE)
  blobRig.rightArmPivot.add(rodBasePivot)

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

  // 开启钓竿投影
  setShadowFlags(rodBasePivot, true, true)

  // 透明点击拾取球（挂在 characterPivot 上，不投射阴影）
  const hitMesh = new THREE.Mesh(geos.hitSphere, mats.hit)
  hitMesh.position.set(0, 0.62, 0.04)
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

  // 与 Agent 同色的专属 3D 浮漂（上半球为 Agent 主题色 + 下半球乳白，一眼区分是谁的竿）
  const bobberGroup = new THREE.Group()
  bobberGroup.position.set(pose.castX, 0.04, pose.castZ)
  waterGroup.add(bobberGroup)

  const bobberColor = new THREE.Color(outfitHex)
  const bobberTopMat = new THREE.MeshStandardMaterial({
    color: bobberColor,
    emissive: bobberColor.clone().multiplyScalar(0.32),
    emissiveIntensity: 0.45,
    roughness: 0.26,
    metalness: 0.06,
  })
  const bTop = new THREE.Mesh(geos.bobberTop, bobberTopMat)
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
  const outDx = pose.castX - pose.x
  const outDz = pose.castZ - pose.z
  const outLen = Math.hypot(outDx, outDz) || 1
  const outDirX = outDx / outLen
  const outDirZ = outDz / outLen

  const castAnchor: AnglerCastAnchor = {
    key,
    pondId,
    anglerId: angler.id,
    agentId: angler.agentId,
    color: outfitHex,
    rodTipPos: new THREE.Vector3(
      pose.x + outDirX * 1.15,
      pose.y + pose.seatHeightOffset + 1.45,
      pose.z + outDirZ * 1.15,
    ),
    castX: pose.castX,
    castZ: pose.castZ,
    outDirX,
    outDirZ,
  }

  const screenAnchor: AnglerScreenAnchor = {
    key,
    pondId,
    anglerId: angler.id,
    agentId: angler.agentId,
    name: angler.name,
    color: outfitHex,
    phase: angler.phase,
    actionLabel: angler.actionLabel || '待命中',
    hookedCount: angler.hookedCount ?? 0,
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
    hatStyle,
    outfitColor: outfitHex,
    mascot: angler.mascot,
    phase: angler.phase,
    actionLabel: angler.actionLabel || '待命中',
    hookedCount: angler.hookedCount ?? 0,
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
    blobRig,
    rodBasePivot,
    rodSeg1Pivot,
    rodSeg2Pivot,
    rodSeg3Pivot,
    rodTipMarker,
    headAnchorMarker,
    hitMesh,
    waterGroup,
    bobberGroup,
    bobberTopMat,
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
    screenAnchor,
    castAnchor,
    pickInfo,
  }
}

function disposeAnglerRig(rig: AnglerRig): void {
  rig.lineGeo.dispose()
  rig.lineMat.dispose()
  rig.bobberTopMat.dispose()
  rig.rippleMat.dispose()
  rig.legendaryRingMat.dispose()
  rig.searchMoteMat.dispose()
  rig.blobRig.bodyMat.dispose()
  rig.blobRig.armMat.dispose()
  rig.blobRig.spriteMat?.dispose()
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
  const castAnchorMap = new Map<string, AnglerCastAnchor>()

  // 预加载 BIU GROK_GEO 矢量几何，就绪后自动热升级全部已渲染的 3D Agent 吉祥物造型与眼型
  let disposed = false
  void loadGrokGeoData().then((geo) => {
    if (disposed || !geo) return
    for (const rig of rigs.values()) {
      if (rig.mascot) {
        applyBiuBlobMascot(rig.blobRig, rig.mascot)
      }
    }
  })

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
    castAnchorMap.clear()
    for (const rig of rigs.values()) {
      cachedHitMeshes.push(rig.hitMesh)
      cachedScreenAnchors.push(rig.screenAnchor)
      hitMeshMap.set(rig.hitMesh, rig)
      castAnchorMap.set(rig.key, rig.castAnchor)
    }
  }

  const sync = (
    entries: readonly AnglerIslandAnchor[],
    islands: readonly IslandPlacement[],
    fisheryKey: FisheryKey = 'xisha',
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
        const resolvedHat = resolveRegionalAnglerHat(
          angler.hatStyle,
          fisheryKey,
          seatIndex,
          hashUnit(key, 37),
        )
        const pose = computeSeatPose(entry.placement, entry.dockTip, seatIndex, islands)
        const existing = rigs.get(key)

        if (!existing) {
          const rig = createAnglerRig(key, entry.pondId, angler, resolvedHat, pose, shared, mats)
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
          existing.actionLabel = angler.actionLabel || '待命中'
          existing.hookedCount = angler.hookedCount ?? 0
          existing.note = angler.note
          existing.targetFishRarity = angler.targetFishRarity
          existing.mascot = angler.mascot

          // 同步 3D 真实 Agent 吉祥物（造型 / 渐变色 / 眼型）与同色专属浮漂
          const nextHex = resolveOutfitHex(angler.outfitColor, seatIndex)
          if (angler.mascot) {
            applyBiuBlobMascot(existing.blobRig, angler.mascot)
          } else if (existing.outfitColor !== nextHex) {
            existing.blobRig.bodyMat.color.set(nextHex)
            existing.blobRig.bodyMat.emissive.copy(existing.blobRig.bodyMat.color).multiplyScalar(0.22)
          }
          if (existing.outfitColor !== nextHex) {
            existing.outfitColor = nextHex
            existing.bobberTopMat.color.set(nextHex)
            existing.bobberTopMat.emissive.copy(existing.bobberTopMat.color).multiplyScalar(0.32)
          }

          // 同步切换 3D 钓帽（随钓场自动热更新当地限定帽饰：新疆花帽/藏帽/斗笠/白羊肚手巾/渔夫帽等）
          if (existing.hatStyle !== resolvedHat) {
            existing.hatStyle = resolvedHat
            populateBiuBlobHat(existing.blobRig.hatMount, resolvedHat, mats)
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

          // 同步鱼获浮漂挂载锚点
          const outDx = pose.castX - pose.x
          const outDz = pose.castZ - pose.z
          const outLen = Math.hypot(outDx, outDz) || 1
          existing.castAnchor.agentId = angler.agentId
          existing.castAnchor.color = nextHex
          existing.castAnchor.castX = pose.castX
          existing.castAnchor.castZ = pose.castZ
          existing.castAnchor.outDirX = outDx / outLen
          existing.castAnchor.outDirZ = outDz / outLen

          // 同步复用元信息
          existing.screenAnchor.agentId = angler.agentId
          existing.screenAnchor.name = angler.name
          existing.screenAnchor.color = nextHex
          existing.screenAnchor.phase = angler.phase
          existing.screenAnchor.actionLabel = existing.actionLabel
          existing.screenAnchor.hookedCount = existing.hookedCount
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
    cameraPos?: THREE.Vector3,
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

      // 3. 5 阶段果冻小 Biu Q 弹演出姿态参数计算（零分配）
      updateBiuBlobBlink(rig.blobRig, time)

      let squashX = 1
      let squashY = 1
      let squashZ = 1
      let squashBounceY = 0
      let squashPitch = 0
      let squashYaw = 0
      let squashRoll = 0
      let rightArmPitch = -0.22
      let rightArmRoll = -0.08
      let leftArmPitch = -0.14
      let leftArmRoll = 0.12
      let targetRodAngle = 0.9
      let rodBaseRoll = 0
      let rodBend = 0.08
      let lineSag = 0.24
      let lineBuzz = 0
      let bodyEmissiveIntensity = 0.65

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
        // 软萌果冻轻呼吸挤压 + 左右轻晃 + 平和守竿
        const b = Math.sin(time * 2.2 + ph) * 0.048
        squashX = 1 + b
        squashY = 1 - b
        squashZ = 1 + b
        squashPitch = 0.03 + breathe * 0.02
        squashRoll = Math.sin(time * 1.1 + ph) * 0.055
        squashYaw =
          rig.phase === 'needs_setup'
            ? Math.sin(time * 1.3 + ph) * 0.3
            : Math.sin(time * 0.72 + ph) * 0.16
        rightArmPitch = -0.22 + breathe * 0.035
        leftArmPitch = -0.1 - breathe * 0.03
        targetRodAngle = 0.92 + breathe * 0.035
        rodBend = 0.09 + breathe * 0.025
        bobY = 0.04 + Math.sin(time * 2.4 + ph) * 0.018
        bobberTiltX = Math.sin(time * 1.9 + ph) * 0.08
        bobberTiltZ = Math.cos(time * 1.7 + ph) * 0.08
        lineSag = 0.24
        rig.lineMat.color.setHex(0xe2f4ff)
        rig.rippleMat.color.setHex(0xe8ffff)
      } else if (rig.phase === 'casting') {
        // Q 弹果冻甩竿循环：压扁蓄力 -> 纵身拉高挥竿猛甩 -> 抛物线落水激起水花 -> 弹性回稳
        const prevCycle = Math.floor(rig.castTimer / CAST_CYCLE_SEC)
        rig.castTimer += stepDt
        const nextCycle = Math.floor(rig.castTimer / CAST_CYCLE_SEC)
        if (nextCycle !== prevCycle) {
          rig.castSplashedInCycle = false
        }
        const u = (rig.castTimer % CAST_CYCLE_SEC) / CAST_CYCLE_SEC

        if (u < CAST_RELEASE_U) {
          // 蓄力压扁后仰
          const k = smoothstep(0, CAST_RELEASE_U, u)
          squashX = lerp(1.0, 1.22, k)
          squashY = lerp(1.0, 0.72, k)
          squashZ = lerp(1.0, 1.2, k)
          squashPitch = lerp(0.03, -0.22, k)
          rightArmPitch = lerp(-0.22, -1.65, k)
          leftArmPitch = lerp(-0.12, -0.78, k)
          leftArmRoll = lerp(0.12, 0.42, k)
          targetRodAngle = lerp(0.84, -0.52, k)
          rodBend = lerp(0.08, -0.22, k)
          bobberInFlight = true
          flightU = 0
          lineSag = 0.06
        } else if (u < CAST_PLOP_U) {
          // 纵身弹起拉长，挥臂前甩，浮标沿抛物线飞向水面
          const k = smoothstep(CAST_RELEASE_U, CAST_PLOP_U, u)
          const stretchPeak = Math.sin(k * Math.PI)
          squashX = lerp(1.22, 0.88, k) - stretchPeak * 0.08
          squashY = lerp(0.72, 1.26, k) + stretchPeak * 0.12
          squashZ = lerp(1.2, 0.88, k) - stretchPeak * 0.08
          squashBounceY = stretchPeak * 0.14
          squashPitch = lerp(-0.22, 0.22, k)
          rightArmPitch = lerp(-1.65, -0.28, k)
          leftArmPitch = lerp(-0.78, -0.14, k)
          leftArmRoll = lerp(0.42, 0.16, k)
          targetRodAngle = lerp(-0.52, 1.14, k)
          rodBend = stretchPeak * 0.36 + 0.08
          bobberInFlight = true
          flightU = k
          lineSag = 0.08
        } else {
          // 落水瞬间触发水花回调，果冻身躯带阻尼弹跳回稳
          if (!rig.castSplashedInCycle) {
            rig.castSplashedInCycle = true
            rig.rippleTimer = 0
            onCastSplash?.(rig.castX, rig.castZ, false)
          }
          const settle = smoothstep(CAST_PLOP_U, 0.74, u)
          const postBounce = Math.exp(-(u - CAST_PLOP_U) * 7.2) * Math.sin((u - CAST_PLOP_U) * 32)
          squashX = lerp(0.88, 1.0, settle) - postBounce * 0.12
          squashY = lerp(1.26, 1.0, settle) + postBounce * 0.15
          squashZ = lerp(0.88, 1.0, settle) - postBounce * 0.12
          squashPitch = lerp(0.22, 0.06, settle)
          rightArmPitch = lerp(-0.28, -0.22, settle)
          leftArmPitch = lerp(-0.14, -0.14, settle)
          targetRodAngle = lerp(1.14, 0.86, settle)
          rodBend = 0.14 + postBounce * 0.12
          bobY = 0.04 + postBounce * 0.06
          rippleSpeed = 1.35
          rippleMaxScale = 3.2
          rippleBaseAlpha = 0.65
          lineSag = lerp(0.12, 0.22, settle)
        }
        rig.lineMat.color.setHex(0xe8f9ff)
        rig.rippleMat.color.setHex(0xffffff)
      } else if (rig.phase === 'searching') {
        // 好奇专注前倾 + 轻柔律动果冻上下点弹 + 周期性轻抖竿尖诱鱼 + 水面青翠微光粒子
        const jigWave = Math.max(0, Math.sin(time * 2.8 + ph))
        const jig = jigWave * jigWave * jigWave * jigWave
        const curio = Math.sin(time * 3.4 + ph) * 0.05 + jig * 0.065
        squashX = 1 - curio * 0.72
        squashY = 1 + curio
        squashZ = 1 - curio * 0.72
        squashPitch = 0.16 + Math.sin(time * 2.4 + ph) * 0.025 - jig * 0.04
        squashRoll = Math.sin(time * 1.6 + ph) * 0.045
        squashYaw = Math.sin(time * 1.2 + ph) * 0.1
        rightArmPitch = -0.32 - jig * 0.26
        leftArmPitch = -0.24 - jig * 0.1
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
        // 戏剧化大鱼咬钩果冻搏斗：果冻大幅后仰 + 高频 Q 弹剧烈拉伸挤压 + 4 节钓竿满弓 + 浮标狂扯！
        if (!rig.biteEntrySplashed) {
          rig.biteEntrySplashed = true
          rig.rippleTimer = 0
          onCastSplash?.(rig.castX, rig.castZ, isLegendary)
        }
        const tug = Math.sin(time * 7.6 + ph)
        const fastFight = Math.sin(time * 14 + ph)
        const jellyPulse = 0.14 * fastFight
        squashX = 1 - jellyPulse * 0.85
        squashY = 1 + jellyPulse
        squashZ = 1 - jellyPulse * 0.85
        squashPitch = -0.26 - tug * 0.08
        squashRoll = Math.sin(time * 5.8 + ph) * 0.11
        squashYaw = Math.sin(time * 6.5 + ph) * 0.12
        if (isLegendary) {
          // 传说鱼王：额外欢快果冻弹跳 + 珠光能量闪耀
          squashBounceY = Math.abs(Math.sin(time * 8.5 + ph)) * 0.16
          bodyEmissiveIntensity = 0.92 + Math.sin(time * 10 + ph) * 0.22
        }
        rightArmPitch = -0.68 - tug * 0.18
        rightArmRoll = -0.14 + Math.sin(time * 6.0 + ph) * 0.12
        leftArmPitch = -0.62 - tug * 0.22
        leftArmRoll = 0.32 + Math.cos(time * 7.0 + ph) * 0.14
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
        // 'resting'：鱼篓满标或暂停歇息 —— 软糯扁胖果冻薄饼放松歇息 + 钓竿安全后靠
        const chill = Math.sin(time * 1.35 + ph) * 0.025
        squashX = 1.12 + chill
        squashY = 0.84 - chill
        squashZ = 1.12 + chill
        squashPitch = -0.08 + breathe * 0.02
        squashRoll = Math.sin(time * 1.05 + ph) * 0.075
        squashYaw = Math.sin(time * 0.65 + ph) * 0.22
        rightArmPitch = -0.08 + breathe * 0.02
        rightArmRoll = -0.22
        leftArmPitch = 0.04
        leftArmRoll = 0.26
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

      // 4. 应用果冻小 Biu 弹性缩放、身体姿态、小鳍与 4 节钓竿渐进弧形弯曲
      rig.blobRig.bodyMat.emissiveIntensity = bodyEmissiveIntensity
      rig.blobRig.squashGroup.scale.set(squashX, squashY, squashZ)
      rig.blobRig.squashGroup.position.y = squashBounceY
      rig.blobRig.squashGroup.rotation.set(squashPitch, squashYaw, squashRoll)
      rig.blobRig.rightArmPivot.rotation.set(rightArmPitch, 0, rightArmRoll)
      rig.blobRig.leftArmPivot.rotation.set(leftArmPitch, 0, leftArmRoll)

      // 精确抵消果冻倾角与小鳍俯仰角，使钓竿始终对齐期望的世界仰角
      const rodBasePitch = targetRodAngle - (squashPitch + rightArmPitch)
      rig.rodBasePivot.rotation.set(rodBasePitch, 0, rodBaseRoll)
      rig.rodSeg1Pivot.rotation.x = rodBend * 0.24
      rig.rodSeg2Pivot.rotation.x = rodBend * 0.48
      rig.rodSeg3Pivot.rotation.x = rodBend * 0.72

      // 刷新角色局部世界矩阵，以零分配读取精确竿尖与头顶锚点坐标，并让 2.5D 高清吉祥物面朝镜头
      rig.root.updateMatrixWorld(true)
      if (cameraPos) {
        updateBiuBlobBillboard(rig.blobRig, cameraPos)
      }
      rig.rodTipMarker.getWorldPosition(scratchTip)
      rig.castAnchor.rodTipPos.copy(scratchTip)
      rig.headAnchorMarker.getWorldPosition(rig.screenAnchor.worldHeadPos)

      // 当该钓手名下已有真实鱼获浮漂挂载在 lagoonLife 中且当前不在主动抛竿/搜寻时，隐藏自身占位浮漂避免重叠
      const showOwnWater =
        rig.hookedCount === 0 || rig.phase === 'casting' || rig.phase === 'searching'
      rig.waterGroup.visible = showOwnWater
      if (!showOwnWater) continue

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
  const getCastAnchors = (): ReadonlyMap<string, AnglerCastAnchor> => castAnchorMap

  const dispose = (): void => {
    disposed = true
    for (const rig of rigs.values()) {
      group.remove(rig.root)
      group.remove(rig.waterGroup)
      disposeAnglerRig(rig)
    }
    rigs.clear()
    hitMeshMap.clear()
    castAnchorMap.clear()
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
    getCastAnchors,
    dispose,
  }
}
