/**
 * 灵池环礁 3D 岛屿装饰系统、8 格交互式摆放光环与岛屿自动成长视觉演化模块
 * 灵感融合《Nowsome: The Atoll》× 吉卜力海岸小镇：
 * - 16 款手工感程序化 3D 海岛装饰道具（休闲 / 渔业联动 / 稀有鱼王纪念雕像）
 * - 每座池塘岛 8 处避让栈桥与主屋的贴地确定性槽位（精确采样 sampleTerrainHeight，零悬空）
 * - 装饰模式 8 格呼吸光环（空位翠绿 / 已占琥珀 / 选中双层流金）+ 放置弹性 Q 弹入场动画
 * - 岛屿等级 1/2/3 自动视觉成长（码头暖灯、花簇、节庆三角彩旗串与金色星光微粒）
 * - 共享几何体与材质 + update() 零每帧分配，稳定锁定 60fps
 */
import * as THREE from 'three'
import { ISLAND_DECOR_SLOT_IDS, type IslandDecorPlacement } from '../shared/types'
import { hashUnit, sampleTerrainHeight, type IslandPlacement } from './atoll-layout'
import type { AtollMaterialLibrary } from './pbr-textures'

const TAU = Math.PI * 2
const POP_DURATION = 0.36
const DOCK_GAP_HALF_RAD = 0.42
const MIN_SLOT_DIST = 2.85

export interface DecorIslandInput {
  pondId: string
  placement: IslandPlacement
  dockTip: THREE.Vector3
  decorations: readonly IslandDecorPlacement[]
  keptCount: number
  hasActiveSources: boolean
  islandLevel: 1 | 2 | 3
}

export interface DecorSlotPickInfo {
  pondId: string
  slotId: string
  worldPos: THREE.Vector3
}

export interface IslandDecorSystem {
  group: THREE.Group
  /** Syncs placed decorations & automatic island-level growth props across all islands (elastic pop-in when newly placed!) */
  sync: (entries: readonly DecorIslandInput[], islands: readonly IslandPlacement[]) => void
  /** Shows/hides the 8 glowing clickable slot rings on the active island when decorateMode is toggled */
  setDecorateTarget: (pondId: string | null, selectedSlotId: string | null) => void
  /** Animates campfire flames, rotating lighthouse beam, sonar ripples, pearl fountain droplets, kingfish gleam, pop-in springs, and pulsing slot rings */
  update: (time: number, dt: number, lanternIntensity: number) => void
  /** Clickable slot hit meshes (only active when decorateTarget pondId != null) */
  getSlotHitMeshes: () => THREE.Mesh[]
  resolveSlotHit: (obj: THREE.Object3D) => DecorSlotPickInfo | null
  dispose: () => void
}

// ============================================================================
// 内部数据结构
// ============================================================================

interface SlotTransform {
  slotId: string
  index: number
  angle: number
  dist: number
  worldPos: THREE.Vector3
  outwardYaw: number
  shorePos: THREE.Vector3
}

interface CampfireAnim {
  kind: 'campfire'
  outerFlames: THREE.Mesh[]
  innerFlames: THREE.Mesh[]
  embers: THREE.Mesh[]
  glowDisc: THREE.Mesh
  phase: number
}

interface HammockAnim {
  kind: 'hammock'
  swayPivot: THREE.Group
  phase: number
}

interface StringLightsAnim {
  kind: 'string_lights'
  bottles: THREE.Group[]
  phase: number
}

interface DryingRackAnim {
  kind: 'drying_rack'
  fishPivots: THREE.Group[]
  phase: number
}

interface SonarBuoyAnim {
  kind: 'sonar_buoy'
  radarPivot: THREE.Group
  rings: THREE.Mesh[]
  ringMats: THREE.MeshBasicMaterial[]
  phase: number
  pulseClock: number
}

interface FloatingPierAnim {
  kind: 'floating_pier'
  floatGroup: THREE.Group
  lanternPivot: THREE.Group
  baseY: number
  phase: number
}

interface LighthouseAnim {
  kind: 'lighthouse'
  beamPivot: THREE.Group
  phase: number
}

interface PearlFountainAnim {
  kind: 'pearl_fountain'
  pearlMesh: THREE.Mesh
  droplets: Array<{ mesh: THREE.Mesh; angle: number; offset: number; speed: number; radius: number; peak: number }>
  phase: number
}

interface KingfishStatueAnim {
  kind: 'kingfish_statue'
  haloMesh: THREE.Mesh
  fishGroup: THREE.Group
  phase: number
}

type PropAnimHandle =
  | CampfireAnim
  | HammockAnim
  | StringLightsAnim
  | DryingRackAnim
  | SonarBuoyAnim
  | FloatingPierAnim
  | LighthouseAnim
  | PearlFountainAnim
  | KingfishStatueAnim

interface MountedPropRecord {
  slotId: string
  itemId: string
  rotation: number
  root: THREE.Group
  anim: PropAnimHandle | null
  fishSlots?: THREE.Object3D[]
  popElapsed: number
  popActive: boolean
  localDisposables: Array<THREE.BufferGeometry | THREE.Material>
}

interface SlotRingVisual {
  slotId: string
  root: THREE.Group
  outerRing: THREE.Mesh
  outerMat: THREE.MeshBasicMaterial
  innerRing: THREE.Mesh
  innerMat: THREE.MeshBasicMaterial
  hitMesh: THREE.Mesh
  pickInfo: DecorSlotPickInfo
}

interface LevelAccentsRecord {
  level: 1 | 2 | 3
  root: THREE.Group
  dockLanternPivot: THREE.Group | null
  pennantGroup: THREE.Group | null
  pennants: THREE.Mesh[]
  crownMotes: THREE.Mesh[]
  moteBasePos: Array<[number, number, number]>
  popElapsed: number
  popActive: boolean
}

interface IslandDecorState {
  pondId: string
  root: THREE.Group
  propsGroup: THREE.Group
  ringsGroup: THREE.Group
  layoutKey: string
  slots: SlotTransform[]
  slotMap: Map<string, SlotTransform>
  mounted: Map<string, MountedPropRecord>
  rings: SlotRingVisual[]
  levelAccents: LevelAccentsRecord | null
  keptCount: number
  hasActiveSources: boolean
  islandLevel: 1 | 2 | 3
  hydrated: boolean
  seed: number
}

// ============================================================================
// 共享几何与材质资源库（系统独占并在 dispose() 时统一释放）
// ============================================================================

interface SharedDecorResources {
  ownedGeos: THREE.BufferGeometry[]
  ownedMats: THREE.Material[]
  // 共享材质
  coralRed: THREE.MeshStandardMaterial
  warmCream: THREE.MeshStandardMaterial
  turquoise: THREE.MeshStandardMaterial
  sunnyYellow: THREE.MeshStandardMaterial
  hibiscusPink: THREE.MeshStandardMaterial
  lavender: THREE.MeshStandardMaterial
  oceanBlue: THREE.MeshStandardMaterial
  charcoal: THREE.MeshStandardMaterial
  pebbleLight: THREE.MeshStandardMaterial
  pebbleDark: THREE.MeshStandardMaterial
  rope: THREE.MeshStandardMaterial
  fishSilver: THREE.MeshStandardMaterial
  fishBlue: THREE.MeshStandardMaterial
  fishGold: THREE.MeshStandardMaterial
  goldStatue: THREE.MeshStandardMaterial
  goldHalo: THREE.MeshBasicMaterial
  clamShell: THREE.MeshStandardMaterial
  clamInner: THREE.MeshStandardMaterial
  pearl: THREE.MeshStandardMaterial
  waterDrop: THREE.MeshStandardMaterial
  basinWater: THREE.MeshStandardMaterial
  flameOuter: THREE.MeshBasicMaterial
  flameInner: THREE.MeshBasicMaterial
  ember: THREE.MeshBasicMaterial
  campfireGlow: THREE.MeshBasicMaterial
  lighthouseBeam: THREE.MeshBasicMaterial
  beaconGlass: THREE.MeshStandardMaterial
  lanternBulb: THREE.MeshStandardMaterial
  crownMote: THREE.MeshBasicMaterial
  slotHitMat: THREE.MeshBasicMaterial
  // 共享几何体
  sphereUnit: THREE.SphereGeometry
  icosaUnit: THREE.IcosahedronGeometry
  octaUnit: THREE.OctahedronGeometry
  cylUnit: THREE.CylinderGeometry
  coneUnit: THREE.ConeGeometry
  boxUnit: THREE.BoxGeometry
  torusUnit: THREE.TorusGeometry
  pebbleGeo: THREE.BufferGeometry
  fishGeo: THREE.BufferGeometry
  barrelGeo: THREE.LatheGeometry
  basketGeo: THREE.LatheGeometry
  surfboardGeo: THREE.ExtrudeGeometry
  arrowSignGeo: THREE.ExtrudeGeometry
  pennantGeo: THREE.ShapeGeometry
  slotOuterRingGeo: THREE.RingGeometry
  slotInnerRingGeo: THREE.RingGeometry
  slotHitGeo: THREE.CylinderGeometry
  sonarRingGeo: THREE.RingGeometry
  flowerPetalGeo: THREE.CircleGeometry
  dispose: () => void
}

function createFishGeometry(): THREE.BufferGeometry {
  // 简洁流线鱼身 + 尾鳍（合并为单个轻量 BufferGeometry，指向 +Z）
  const body = new THREE.SphereGeometry(0.11, 8, 6)
  body.scale(0.55, 0.85, 2.05)

  const tail = new THREE.ConeGeometry(0.095, 0.16, 4)
  tail.rotateX(Math.PI * 0.5)
  tail.scale(0.35, 1.15, 1)
  tail.translate(0, 0, -0.24)

  const parts = [body, tail].map((g) => {
    const ni = g.index ? g.toNonIndexed() : g
    if (!ni.getAttribute('normal')) ni.computeVertexNormals()
    return ni
  })

  let count = 0
  for (const p of parts) count += p.getAttribute('position').count
  const pos = new Float32Array(count * 3)
  const norm = new Float32Array(count * 3)
  let off = 0
  for (const p of parts) {
    const pa = p.getAttribute('position') as THREE.BufferAttribute
    const na = p.getAttribute('normal') as THREE.BufferAttribute
    pos.set(pa.array as Float32Array, off * 3)
    norm.set(na.array as Float32Array, off * 3)
    off += pa.count
    p.dispose()
  }
  body.dispose()
  tail.dispose()

  const out = new THREE.BufferGeometry()
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3))
  return out
}

function createSurfboardGeometry(): THREE.ExtrudeGeometry {
  const s = new THREE.Shape()
  s.moveTo(0, 0.72)
  s.bezierCurveTo(0.21, 0.45, 0.24, -0.22, 0.15, -0.66)
  s.quadraticCurveTo(0, -0.74, -0.15, -0.66)
  s.bezierCurveTo(-0.24, -0.22, -0.21, 0.45, 0, 0.72)
  const geo = new THREE.ExtrudeGeometry(s, {
    depth: 0.042,
    bevelEnabled: true,
    bevelThickness: 0.016,
    bevelSize: 0.016,
    bevelSegments: 2,
    curveSegments: 10,
  })
  geo.translate(0, 0, -0.021)
  geo.computeVertexNormals()
  return geo
}

function createArrowSignGeometry(): THREE.ExtrudeGeometry {
  const s = new THREE.Shape()
  s.moveTo(-0.34, -0.095)
  s.lineTo(0.24, -0.095)
  s.lineTo(0.42, 0)
  s.lineTo(0.24, 0.095)
  s.lineTo(-0.34, 0.095)
  s.closePath()
  const geo = new THREE.ExtrudeGeometry(s, {
    depth: 0.036,
    bevelEnabled: true,
    bevelThickness: 0.008,
    bevelSize: 0.008,
    bevelSegments: 1,
  })
  geo.translate(0, 0, -0.018)
  geo.computeVertexNormals()
  return geo
}

function createPebbleGeometry(): THREE.BufferGeometry {
  const geo = new THREE.IcosahedronGeometry(0.14, 1)
  geo.scale(1.18, 0.62, 0.96)
  geo.computeVertexNormals()
  return geo
}

function createSharedDecorResources(mats: AtollMaterialLibrary): SharedDecorResources {
  const ownedGeos: THREE.BufferGeometry[] = []
  const ownedMats: THREE.Material[] = []

  const regGeo = <T extends THREE.BufferGeometry>(g: T): T => {
    ownedGeos.push(g)
    return g
  }
  const regMat = <T extends THREE.Material>(m: T): T => {
    ownedMats.push(m)
    return m
  }

  const std = (params: THREE.MeshStandardMaterialParameters) =>
    regMat(new THREE.MeshStandardMaterial(params))
  const basic = (params: THREE.MeshBasicMaterialParameters) =>
    regMat(new THREE.MeshBasicMaterial(params))

  // 材质调色盘（明亮清透的 Nowsome 热带海岛配色）
  const coralRed = std({ color: '#eb5b4c', roughness: 0.56, metalness: 0.04, side: THREE.DoubleSide })
  const warmCream = std({ color: '#fbf3e0', roughness: 0.66, metalness: 0.02, side: THREE.DoubleSide })
  const turquoise = std({ color: '#26c4b3', roughness: 0.44, metalness: 0.06, side: THREE.DoubleSide })
  const sunnyYellow = std({ color: '#f6c744', roughness: 0.48, metalness: 0.06, side: THREE.DoubleSide })
  const hibiscusPink = std({ color: '#f46ca3', roughness: 0.52, metalness: 0.04, side: THREE.DoubleSide })
  const lavender = std({ color: '#b388f5', roughness: 0.54, metalness: 0.04, side: THREE.DoubleSide })
  const oceanBlue = std({ color: '#388ae0', roughness: 0.46, metalness: 0.08 })
  const charcoal = std({ color: '#332c28', roughness: 0.92, metalness: 0.02 })
  const pebbleLight = std({ color: '#cdc5b4', roughness: 0.86, metalness: 0.02 })
  const pebbleDark = std({ color: '#8a867c', roughness: 0.88, metalness: 0.05 })
  const rope = std({ color: '#d9bc86', roughness: 0.88, metalness: 0.02 })

  const fishSilver = std({ color: '#d4e9f7', roughness: 0.24, metalness: 0.58 })
  const fishBlue = std({ color: '#45b7eb', roughness: 0.28, metalness: 0.46 })
  const fishGold = std({
    color: '#f8c53c',
    roughness: 0.22,
    metalness: 0.76,
    emissive: '#b45309',
    emissiveIntensity: 0.22,
  })
  const goldStatue = std({
    color: '#fad04b',
    roughness: 0.2,
    metalness: 0.85,
    emissive: '#d97706',
    emissiveIntensity: 0.26,
  })
  const goldHalo = basic({
    color: '#fde68a',
    transparent: true,
    opacity: 0.62,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  })

  const clamShell = std({ color: '#f7f2e8', roughness: 0.34, metalness: 0.08 })
  const clamInner = std({ color: '#fde8f3', roughness: 0.26, metalness: 0.14 })
  const pearl = std({
    color: '#fff8fc',
    roughness: 0.08,
    metalness: 0.26,
    emissive: '#93e8f8',
    emissiveIntensity: 0.38,
  })
  const waterDrop = std({
    color: '#8af0ff',
    roughness: 0.12,
    metalness: 0.12,
    transparent: true,
    opacity: 0.86,
    emissive: '#38bdf8',
    emissiveIntensity: 0.28,
  })
  const basinWater = std({
    color: '#34d8cf',
    roughness: 0.15,
    metalness: 0.18,
    transparent: true,
    opacity: 0.88,
    emissive: '#0ea5e9',
    emissiveIntensity: 0.16,
  })

  const flameOuter = basic({
    color: '#ff6c24',
    transparent: true,
    opacity: 0.88,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  })
  const flameInner = basic({
    color: '#ffe066',
    transparent: true,
    opacity: 0.94,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  })
  const ember = basic({
    color: '#ffb738',
    transparent: true,
    opacity: 0.92,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  })
  const campfireGlow = basic({
    color: '#ff8a33',
    transparent: true,
    opacity: 0.24,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  })
  const lighthouseBeam = basic({
    color: '#fff2ba',
    transparent: true,
    opacity: 0.22,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  })
  const beaconGlass = std({
    color: '#fff7d6',
    emissive: '#ffd166',
    emissiveIntensity: 1.5,
    roughness: 0.16,
    metalness: 0.05,
  })
  const lanternBulb = regMat(mats.lanternGlow.clone())
  const crownMote = basic({
    color: '#fde68a',
    transparent: true,
    opacity: 0.78,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  })
  const slotHitMat = basic({
    transparent: true,
    opacity: 0,
    depthWrite: false,
    colorWrite: false,
  })

  // 共享几何体
  const sphereUnit = regGeo(new THREE.SphereGeometry(1, 12, 10))
  const icosaUnit = regGeo(new THREE.IcosahedronGeometry(1, 1))
  const octaUnit = regGeo(new THREE.OctahedronGeometry(1, 0))
  const cylUnit = regGeo(new THREE.CylinderGeometry(1, 1, 1, 10))
  const coneUnit = regGeo(new THREE.ConeGeometry(1, 1, 8))
  const boxUnit = regGeo(new THREE.BoxGeometry(1, 1, 1))
  const torusUnit = regGeo(new THREE.TorusGeometry(1, 0.16, 8, 20))
  const pebbleGeo = regGeo(createPebbleGeometry())
  const fishGeo = regGeo(createFishGeometry())

  const barrelPts = [
    new THREE.Vector2(0.01, 0),
    new THREE.Vector2(0.19, 0),
    new THREE.Vector2(0.25, 0.22),
    new THREE.Vector2(0.25, 0.42),
    new THREE.Vector2(0.19, 0.62),
    new THREE.Vector2(0.01, 0.62),
  ]
  const barrelGeo = regGeo(new THREE.LatheGeometry(barrelPts, 12))

  const basketPts = [
    new THREE.Vector2(0.01, 0),
    new THREE.Vector2(0.28, 0),
    new THREE.Vector2(0.41, 0.24),
    new THREE.Vector2(0.39, 0.44),
    new THREE.Vector2(0.34, 0.52),
  ]
  const basketGeo = regGeo(new THREE.LatheGeometry(basketPts, 14))

  const surfboardGeo = regGeo(createSurfboardGeometry())
  const arrowSignGeo = regGeo(createArrowSignGeometry())

  const pennantShape = new THREE.Shape()
  pennantShape.moveTo(-0.12, 0)
  pennantShape.lineTo(0.12, 0)
  pennantShape.lineTo(0, -0.26)
  pennantShape.closePath()
  const pennantGeo = regGeo(new THREE.ShapeGeometry(pennantShape, 2))

  const slotOuterRingGeo = regGeo(new THREE.RingGeometry(0.48, 0.66, 28))
  slotOuterRingGeo.rotateX(-Math.PI * 0.5)
  const slotInnerRingGeo = regGeo(new THREE.RingGeometry(0.22, 0.34, 24))
  slotInnerRingGeo.rotateX(-Math.PI * 0.5)
  const slotHitGeo = regGeo(new THREE.CylinderGeometry(0.74, 0.74, 0.46, 16))
  const sonarRingGeo = regGeo(new THREE.RingGeometry(0.74, 0.96, 28))
  sonarRingGeo.rotateX(-Math.PI * 0.5)
  const flowerPetalGeo = regGeo(new THREE.CircleGeometry(0.09, 6))

  return {
    ownedGeos,
    ownedMats,
    coralRed,
    warmCream,
    turquoise,
    sunnyYellow,
    hibiscusPink,
    lavender,
    oceanBlue,
    charcoal,
    pebbleLight,
    pebbleDark,
    rope,
    fishSilver,
    fishBlue,
    fishGold,
    goldStatue,
    goldHalo,
    clamShell,
    clamInner,
    pearl,
    waterDrop,
    basinWater,
    flameOuter,
    flameInner,
    ember,
    campfireGlow,
    lighthouseBeam,
    beaconGlass,
    lanternBulb,
    crownMote,
    slotHitMat,
    sphereUnit,
    icosaUnit,
    octaUnit,
    cylUnit,
    coneUnit,
    boxUnit,
    torusUnit,
    pebbleGeo,
    fishGeo,
    barrelGeo,
    basketGeo,
    surfboardGeo,
    arrowSignGeo,
    pennantGeo,
    slotOuterRingGeo,
    slotInnerRingGeo,
    slotHitGeo,
    sonarRingGeo,
    flowerPetalGeo,
    dispose() {
      for (const g of ownedGeos) g.dispose()
      for (const m of ownedMats) m.dispose()
      ownedGeos.length = 0
      ownedMats.length = 0
    },
  }
}

// ============================================================================
// 工具函数：阴影配置、贴地槽位排布与弹性入场曲线
// ============================================================================

function setPropShadows(obj: THREE.Object3D, cast = true, receive = true): void {
  obj.traverse((node) => {
    if (node instanceof THREE.Mesh) {
      const mat = node.material as THREE.Material
      const isAdditive = mat instanceof THREE.MeshBasicMaterial && mat.blending === THREE.AdditiveBlending
      node.castShadow = cast && !isAdditive
      node.receiveShadow = receive && !isAdditive
    }
  })
}

function evalElasticPopScale(progress: number): number {
  if (progress >= 1) return 1
  const u = progress <= 0 ? 0 : progress
  if (u <= 0.58) {
    const p = u / 0.58
    return 0.1 + 1.04 * Math.sin(p * Math.PI * 0.5)
  }
  const p = (u - 0.58) / 0.42
  return 1.0 + 0.14 * (0.5 + 0.5 * Math.cos(p * Math.PI))
}

function computeIslandDecorSlots(
  pondId: string,
  placement: IslandPlacement,
  dockTip: THREE.Vector3,
  islands: readonly IslandPlacement[],
): SlotTransform[] {
  const dockAngle = Math.atan2(dockTip.z - placement.z, dockTip.x - placement.x)
  const usableSpan = TAU - DOCK_GAP_HALF_RAD * 2
  const slotCount = ISLAND_DECOR_SLOT_IDS.length
  const slots: SlotTransform[] = []

  for (let i = 0; i < slotCount; i += 1) {
    const slotId = ISLAND_DECOR_SLOT_IDS[i]
    const t = (i + 0.5) / slotCount
    const angle = dockAngle + DOCK_GAP_HALF_RAD + t * usableSpan
    const cosA = Math.cos(angle)
    const sinA = Math.sin(angle)

    const baseFrac = i % 2 === 0 ? 0.61 : 0.72
    const jitter = (hashUnit(`${pondId}:${slotId}`, 17) - 0.5) * 0.09
    const frac = Math.min(0.78, Math.max(0.56, baseFrac + jitter))
    let dist = Math.max(MIN_SLOT_DIST, placement.radius * frac)

    let wx = placement.x + cosA * dist
    let wz = placement.z + sinA * dist
    let wy = sampleTerrainHeight(wx, wz, islands)

    // 若海湾凹陷导致外缘接近水面，则略微向内收拢，保证所有陆地道具稳稳落在沙滩或草坡上
    for (let step = 0; step < 5 && wy < 0.12 && dist > MIN_SLOT_DIST; step += 1) {
      dist = Math.max(MIN_SLOT_DIST, dist - 0.28)
      wx = placement.x + cosA * dist
      wz = placement.z + sinA * dist
      wy = sampleTerrainHeight(wx, wz, islands)
    }

    // 计算该角度外侧浅水岸线坐标（供延伸浮桥钓台直接探入浅海）
    let shoreDist = dist
    for (let s = 0; s < 24; s += 1) {
      const testD = dist + s * 0.22
      const sy = sampleTerrainHeight(placement.x + cosA * testD, placement.z + sinA * testD, islands)
      shoreDist = testD
      if (sy <= 0.04) break
    }
    const shorePos = new THREE.Vector3(
      placement.x + cosA * shoreDist,
      0.02,
      placement.z + sinA * shoreDist,
    )

    const outwardYaw = Math.atan2(cosA, sinA)
    slots.push({
      slotId,
      index: i,
      angle,
      dist,
      worldPos: new THREE.Vector3(wx, Math.max(0.08, wy), wz),
      outwardYaw,
      shorePos,
    })
  }

  return slots
}

function makeBlossom(
  res: SharedDecorResources,
  petalMat: THREE.Material,
  scale = 1,
): THREE.Group {
  const g = new THREE.Group()
  for (let i = 0; i < 5; i += 1) {
    const a = (i / 5) * TAU
    const p = new THREE.Mesh(res.flowerPetalGeo, petalMat)
    p.position.set(Math.cos(a) * 0.055 * scale, 0.01, Math.sin(a) * 0.055 * scale)
    p.rotation.x = -Math.PI * 0.5 + 0.18
    p.rotation.z = a
    p.scale.setScalar(scale * 0.85)
    g.add(p)
  }
  const core = new THREE.Mesh(res.sphereUnit, res.sunnyYellow)
  core.scale.setScalar(0.042 * scale)
  core.position.y = 0.025 * scale
  g.add(core)
  return g
}

// ============================================================================
// 16 款手工感程序化 3D 装饰道具构建工厂
// ============================================================================

interface BuiltProp {
  root: THREE.Group
  anim: PropAnimHandle | null
  fishSlots?: THREE.Object3D[]
  localDisposables: Array<THREE.BufferGeometry | THREE.Material>
}

/** 1. 条纹遮阳伞（红白扇贝沙滩伞 + 海岸木躺椅 + 松石蓝浴巾） */
function buildBeachUmbrella(res: SharedDecorResources, mats: AtollMaterialLibrary): BuiltProp {
  const root = new THREE.Group()

  // 略微倾斜的伞杆与底座
  const umbrellaTilt = new THREE.Group()
  umbrellaTilt.position.set(-0.22, -0.04, -0.08)
  umbrellaTilt.rotation.set(0.08, 0, -0.12)
  root.add(umbrellaTilt)

  const pole = new THREE.Mesh(res.cylUnit, mats.wood)
  pole.scale.set(0.042, 1.85, 0.042)
  pole.position.y = 0.92
  umbrellaTilt.add(pole)

  const finial = new THREE.Mesh(res.sphereUnit, res.sunnyYellow)
  finial.scale.setScalar(0.075)
  finial.position.y = 1.9
  umbrellaTilt.add(finial)

  // 12 瓣红白相间扇贝形遮阳伞顶
  const segs = 12
  const canopyRadius = 0.96
  const canopyHeight = 0.34
  const localDisposables: Array<THREE.BufferGeometry | THREE.Material> = []
  const wedgeAngle = TAU / segs

  for (let i = 0; i < segs; i += 1) {
    const wedgeGeo = new THREE.ConeGeometry(
      canopyRadius,
      canopyHeight,
      2,
      1,
      true,
      i * wedgeAngle,
      wedgeAngle + 0.015,
    )
    localDisposables.push(wedgeGeo)
    const panel = new THREE.Mesh(wedgeGeo, i % 2 === 0 ? res.coralRed : res.warmCream)
    panel.position.y = 1.66
    umbrellaTilt.add(panel)

    // 伞骨与垂坠小饰球
    const ribA = i * wedgeAngle
    const trim = new THREE.Mesh(res.sphereUnit, i % 2 === 0 ? res.warmCream : res.coralRed)
    trim.scale.set(0.042, 0.036, 0.042)
    trim.position.set(Math.cos(ribA) * canopyRadius * 0.97, 1.48, Math.sin(ribA) * canopyRadius * 0.97)
    umbrellaTilt.add(trim)
  }

  // 木质海岸躺椅 + 松石绿毛巾
  const chair = new THREE.Group()
  chair.position.set(0.32, 0.0, 0.14)
  chair.rotation.y = -0.35
  root.add(chair)

  const legOffsets: Array<[number, number]> = [
    [-0.24, -0.36],
    [0.24, -0.36],
    [-0.24, 0.34],
    [0.24, 0.34],
  ]
  for (const [lx, lz] of legOffsets) {
    const leg = new THREE.Mesh(res.cylUnit, mats.darkWood)
    leg.scale.set(0.032, 0.3, 0.032)
    leg.position.set(lx, 0.11, lz)
    chair.add(leg)
  }

  const bedFrame = new THREE.Mesh(res.boxUnit, mats.wood)
  bedFrame.scale.set(0.56, 0.06, 0.92)
  bedFrame.position.set(0, 0.24, 0.04)
  chair.add(bedFrame)

  const backrest = new THREE.Mesh(res.boxUnit, mats.wood)
  backrest.scale.set(0.54, 0.055, 0.48)
  backrest.position.set(0, 0.42, -0.36)
  backrest.rotation.x = 0.62
  chair.add(backrest)

  const towel = new THREE.Mesh(res.boxUnit, res.turquoise)
  towel.scale.set(0.46, 0.035, 0.8)
  towel.position.set(0, 0.285, 0.06)
  chair.add(towel)

  const towelBack = new THREE.Mesh(res.boxUnit, res.turquoise)
  towelBack.scale.set(0.45, 0.032, 0.42)
  towelBack.position.set(0, 0.445, -0.34)
  towelBack.rotation.x = 0.62
  chair.add(towelBack)

  const pillow = new THREE.Mesh(res.cylUnit, res.warmCream)
  pillow.rotation.z = Math.PI * 0.5
  pillow.scale.set(0.065, 0.36, 0.065)
  pillow.position.set(0, 0.54, -0.44)
  chair.add(pillow)

  setPropShadows(root, true, true)
  return { root, anim: null, localDisposables }
}

/** 2. 椰林双木吊床（微风轻摇的红白帆布吊床） */
function buildHammock(res: SharedDecorResources, mats: AtollMaterialLibrary, phase: number): BuiltProp {
  const root = new THREE.Group()

  // 两根略向外倾的木桩
  for (const side of [-1, 1]) {
    const post = new THREE.Mesh(res.cylUnit, mats.darkWood)
    post.scale.set(0.072, 1.38, 0.072)
    post.position.set(side * 0.96, 0.58, 0)
    post.rotation.z = -side * 0.14
    root.add(post)

    const collar = new THREE.Mesh(res.torusUnit, res.rope)
    collar.scale.set(0.085, 0.085, 0.085)
    collar.rotation.x = Math.PI * 0.5
    collar.position.set(side * 1.02, 1.06, 0)
    root.add(collar)
  }

  // 摇摆枢轴（沿两木桩挂点连线轻轻摆动）
  const swayPivot = new THREE.Group()
  swayPivot.position.set(0, 1.06, 0)
  root.add(swayPivot)

  // 两端撑木与挂绳
  for (const side of [-1, 1]) {
    const spreader = new THREE.Mesh(res.cylUnit, mats.wood)
    spreader.rotation.x = Math.PI * 0.5
    spreader.scale.set(0.028, 0.52, 0.028)
    spreader.position.set(side * 0.64, -0.24, 0)
    swayPivot.add(spreader)

    for (const rz of [-0.18, 0.18]) {
      const cord = new THREE.Mesh(res.cylUnit, res.rope)
      cord.scale.set(0.012, 0.44, 0.012)
      cord.position.set(side * 0.83, -0.12, rz * 0.5)
      cord.rotation.z = side * 0.96
      cord.rotation.y = side * rz * 0.8
      swayPivot.add(cord)
    }
  }

  // 下垂弧形条纹吊床帆布（7 段错色条纹贴合悬链弧线）
  const clothSegs = 7
  for (let i = 0; i < clothSegs; i += 1) {
    const t = (i + 0.5) / clothSegs - 0.5 // -0.5 .. 0.5
    const x = t * 1.24
    const sagY = -0.52 + t * t * 1.12
    const slope = t * 1.85
    const strip = new THREE.Mesh(res.boxUnit, i % 2 === 0 ? res.warmCream : res.coralRed)
    strip.scale.set(0.21, 0.036, 0.54)
    strip.position.set(x, sagY, 0)
    strip.rotation.z = Math.atan(slope)
    swayPivot.add(strip)
  }

  const cushion = new THREE.Mesh(res.sphereUnit, res.turquoise)
  cushion.scale.set(0.14, 0.08, 0.18)
  cushion.position.set(-0.34, -0.38, 0)
  swayPivot.add(cushion)

  setPropShadows(root, true, true)
  return {
    root,
    anim: { kind: 'hammock', swayPivot, phase },
    localDisposables: [],
  }
}

/** 3. 海滨篝火石圈（跳动多层次 3D 火苗 + 上升火星 + 暖橘地光） */
function buildCampfire(res: SharedDecorResources, phase: number): BuiltProp {
  const root = new THREE.Group()

  // 鹅卵石围圈
  const stoneCount = 10
  for (let i = 0; i < stoneCount; i += 1) {
    const a = (i / stoneCount) * TAU
    const r = 0.52 + (i % 2) * 0.05
    const stone = new THREE.Mesh(res.pebbleGeo, i % 2 === 0 ? res.pebbleLight : res.pebbleDark)
    stone.position.set(Math.cos(a) * r, 0.04, Math.sin(a) * r)
    stone.rotation.set(0.1, a * 1.3, 0)
    stone.scale.setScalar(0.88 + (i % 3) * 0.14)
    root.add(stone)
  }

  // 灰烬坑底
  const ash = new THREE.Mesh(res.cylUnit, res.charcoal)
  ash.scale.set(0.45, 0.04, 0.45)
  ash.position.y = 0.02
  root.add(ash)

  // 交叉炭木柴
  for (let i = 0; i < 5; i += 1) {
    const a = (i / 5) * TAU + 0.25
    const log = new THREE.Mesh(res.cylUnit, res.charcoal)
    log.scale.set(0.055, 0.62, 0.055)
    log.position.set(Math.cos(a) * 0.16, 0.17, Math.sin(a) * 0.16)
    log.rotation.order = 'YXZ'
    log.rotation.y = a
    log.rotation.x = 0.92
    root.add(log)
  }

  // 多层跳动 3D 火焰锥
  const outerFlames: THREE.Mesh[] = []
  const outerOffsets: Array<[number, number, number]> = [
    [0, 0, 1.0],
    [0.09, 0.06, 0.72],
    [-0.08, -0.05, 0.78],
  ]
  for (const [fx, fz, sc] of outerOffsets) {
    const f = new THREE.Mesh(res.coneUnit, res.flameOuter)
    f.position.set(fx, 0.38 * sc, fz)
    f.scale.set(0.2 * sc, 0.62 * sc, 0.2 * sc)
    root.add(f)
    outerFlames.push(f)
  }

  const innerFlames: THREE.Mesh[] = []
  for (let i = 0; i < 2; i += 1) {
    const f = new THREE.Mesh(res.coneUnit, res.flameInner)
    f.position.set(i === 0 ? 0 : 0.04, 0.3, i === 0 ? 0 : -0.03)
    f.scale.set(0.13, 0.44, 0.13)
    root.add(f)
    innerFlames.push(f)
  }

  // 上升火星粒子
  const embers: THREE.Mesh[] = []
  for (let i = 0; i < 5; i += 1) {
    const e = new THREE.Mesh(res.octaUnit, res.ember)
    e.scale.setScalar(0.032)
    e.position.set(0, 0.4 + i * 0.18, 0)
    root.add(e)
    embers.push(e)
  }

  // 暖橘篝火地面反射光晕
  const glowDisc = new THREE.Mesh(res.flowerPetalGeo, res.campfireGlow)
  glowDisc.rotation.x = -Math.PI * 0.5
  glowDisc.scale.setScalar(10.5)
  glowDisc.position.y = 0.06
  root.add(glowDisc)

  setPropShadows(root, true, true)
  return {
    root,
    anim: { kind: 'campfire', outerFlames, innerFlames, embers, glowDisc, phase },
    localDisposables: [],
  }
}

/** 4. 芙蓉花木拱门（木质弧形拱门 + 绿藤 + 粉/黄热带芙蓉花） */
function buildFlowerArch(res: SharedDecorResources, mats: AtollMaterialLibrary): BuiltProp {
  const root = new THREE.Group()
  const localDisposables: Array<THREE.BufferGeometry | THREE.Material> = []

  const span = 0.78
  const postH = 1.24

  for (const side of [-1, 1]) {
    const post = new THREE.Mesh(res.cylUnit, mats.wood)
    post.scale.set(0.078, postH, 0.078)
    post.position.set(side * span, postH * 0.5 - 0.06, 0)
    root.add(post)

    const baseStone = new THREE.Mesh(res.pebbleGeo, res.pebbleLight)
    baseStone.scale.set(1.25, 0.9, 1.25)
    baseStone.position.set(side * span, 0.04, 0)
    root.add(baseStone)
  }

  const archGeo = new THREE.TorusGeometry(span, 0.078, 8, 20, Math.PI)
  localDisposables.push(archGeo)
  const arch = new THREE.Mesh(archGeo, mats.wood)
  arch.position.set(0, postH - 0.08, 0)
  root.add(arch)

  // 缠绕绿叶团与热带芙蓉花
  const foliagePts: Array<[number, number, number, number]> = [
    [-span, 0.52, 0.06, 0.22],
    [-span, 0.95, -0.04, 0.24],
    [span, 0.56, -0.05, 0.22],
    [span, 0.98, 0.05, 0.24],
  ]
  for (let i = 0; i <= 8; i += 1) {
    const a = (i / 8) * Math.PI
    const fx = Math.cos(a) * (span + 0.04)
    const fy = postH - 0.06 + Math.sin(a) * (span + 0.04)
    const fz = (i % 2 === 0 ? 1 : -1) * 0.07
    foliagePts.push([fx, fy, fz, 0.21 + (i % 3) * 0.03])
  }

  foliagePts.forEach(([x, y, z, s], idx) => {
    const bush = new THREE.Mesh(res.icosaUnit, mats.foliage)
    bush.scale.set(s, s * 0.84, s)
    bush.position.set(x, y, z)
    root.add(bush)

    if (idx % 2 === 0 || idx === 5) {
      const blossom = makeBlossom(
        res,
        idx % 4 === 0 ? res.sunnyYellow : res.hibiscusPink,
        1.12,
      )
      blossom.position.set(x, y + 0.06, z + (z >= 0 ? 0.14 : -0.14))
      blossom.rotation.x = z >= 0 ? Math.PI * 0.42 : -Math.PI * 0.42
      root.add(blossom)
    }
  })

  setPropShadows(root, true, true)
  return { root, anim: null, localDisposables }
}

/** 5. 漂流瓶灯串（双倾斜木桩 + 悬垂绳索 + 5 盏暖光玻璃瓶灯笼） */
function buildStringLights(
  res: SharedDecorResources,
  mats: AtollMaterialLibrary,
  phase: number,
): BuiltProp {
  const root = new THREE.Group()
  const localDisposables: Array<THREE.BufferGeometry | THREE.Material> = []

  const halfSpan = 0.94
  const topY = 1.62

  for (const side of [-1, 1]) {
    const post = new THREE.Mesh(res.cylUnit, mats.darkWood)
    post.scale.set(0.058, 1.72, 0.058)
    post.position.set(side * halfSpan, 0.8, 0)
    post.rotation.z = -side * 0.09
    root.add(post)

    const cap = new THREE.Mesh(res.sphereUnit, mats.wood)
    cap.scale.setScalar(0.07)
    cap.position.set(side * (halfSpan + 0.07), topY + 0.05, 0)
    root.add(cap)
  }

  // 悬链拉绳
  const cordCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-(halfSpan + 0.06), topY, 0),
    new THREE.Vector3(-halfSpan * 0.48, topY - 0.25, 0.04),
    new THREE.Vector3(0, topY - 0.34, 0.05),
    new THREE.Vector3(halfSpan * 0.48, topY - 0.25, 0.04),
    new THREE.Vector3(halfSpan + 0.06, topY, 0),
  ])
  const cordGeo = new THREE.TubeGeometry(cordCurve, 16, 0.014, 5, false)
  localDisposables.push(cordGeo)
  const cordMesh = new THREE.Mesh(cordGeo, res.rope)
  root.add(cordMesh)

  // 5 盏悬挂暖光瓶灯
  const bottles: THREE.Group[] = []
  for (let i = 0; i < 5; i += 1) {
    const u = (i + 1) / 6
    const pt = cordCurve.getPointAt(u)
    const pivot = new THREE.Group()
    pivot.position.copy(pt)
    root.add(pivot)

    const wire = new THREE.Mesh(res.cylUnit, res.rope)
    wire.scale.set(0.008, 0.14, 0.008)
    wire.position.y = -0.07
    pivot.add(wire)

    const cork = new THREE.Mesh(res.cylUnit, mats.darkWood)
    cork.scale.set(0.036, 0.048, 0.036)
    cork.position.y = -0.15
    pivot.add(cork)

    const bulb = new THREE.Mesh(res.sphereUnit, res.lanternBulb)
    bulb.scale.set(0.088, 0.115, 0.088)
    bulb.position.y = -0.25
    pivot.add(bulb)

    bottles.push(pivot)
  }

  setPropShadows(root, true, true)
  return {
    root,
    anim: { kind: 'string_lights', bottles, phase },
    localDisposables,
  }
}

/** 6. 热带花圃（鹅卵石花坛 + 丰茂绿叶 + 珊瑚红/金黄/薰衣草紫花簇） */
function buildFlowerBed(res: SharedDecorResources, mats: AtollMaterialLibrary): BuiltProp {
  const root = new THREE.Group()

  // 圆环卵石围边
  const borderCount = 13
  for (let i = 0; i < borderCount; i += 1) {
    const a = (i / borderCount) * TAU
    const stone = new THREE.Mesh(res.pebbleGeo, i % 2 === 0 ? res.pebbleLight : res.pebbleDark)
    stone.position.set(Math.cos(a) * 0.64, 0.04, Math.sin(a) * 0.64)
    stone.rotation.y = a
    stone.scale.setScalar(0.86 + (i % 3) * 0.1)
    root.add(stone)
  }

  // 中央绿植基座与层次灌木球
  const soil = new THREE.Mesh(res.cylUnit, mats.grass)
  soil.scale.set(0.58, 0.09, 0.58)
  soil.position.y = 0.03
  root.add(soil)

  const foliageOffsets: Array<[number, number, number, number]> = [
    [0, 0.22, 0, 0.36],
    [0.24, 0.17, 0.14, 0.25],
    [-0.25, 0.16, 0.15, 0.24],
    [0.14, 0.16, -0.24, 0.25],
    [-0.2, 0.17, -0.2, 0.23],
  ]
  for (const [fx, fy, fz, fs] of foliageOffsets) {
    const bush = new THREE.Mesh(res.icosaUnit, mats.foliage)
    bush.scale.set(fs, fs * 0.72, fs)
    bush.position.set(fx, fy, fz)
    root.add(bush)
  }

  // 多色热带花朵
  const palette = [res.coralRed, res.sunnyYellow, res.lavender, res.hibiscusPink]
  const flowerCoords: Array<[number, number, number, number]> = [
    [0, 0.47, 0, 1.35],
    [0.26, 0.36, 0.16, 1.1],
    [-0.27, 0.35, 0.18, 1.05],
    [0.16, 0.35, -0.26, 1.15],
    [-0.22, 0.36, -0.2, 1.05],
    [0.34, 0.28, -0.06, 0.95],
    [-0.06, 0.32, 0.32, 0.95],
  ]
  flowerCoords.forEach(([x, y, z, s], idx) => {
    const b = makeBlossom(res, palette[idx % palette.length], s)
    b.position.set(x, y, z)
    b.rotation.y = idx * 0.9
    root.add(b)
  })

  setPropShadows(root, true, true)
  return { root, anim: null, localDisposables: [] }
}

/** 7. 航海指路木牌（主木桩 + 3 块彩色错角箭头指示牌） */
function buildSignpost(res: SharedDecorResources, mats: AtollMaterialLibrary): BuiltProp {
  const root = new THREE.Group()

  const post = new THREE.Mesh(res.cylUnit, mats.darkWood)
  post.scale.set(0.068, 1.68, 0.068)
  post.position.y = 0.78
  root.add(post)

  const cap = new THREE.Mesh(res.coneUnit, mats.wood)
  cap.scale.set(0.105, 0.14, 0.105)
  cap.position.y = 1.68
  root.add(cap)

  for (let i = 0; i < 3; i += 1) {
    const a = i * 2.1
    const stone = new THREE.Mesh(res.pebbleGeo, res.pebbleLight)
    stone.position.set(Math.cos(a) * 0.18, 0.03, Math.sin(a) * 0.18)
    stone.scale.setScalar(0.8)
    root.add(stone)
  }

  const boards: Array<{ y: number; yaw: number; tilt: number; mat: THREE.Material }> = [
    { y: 1.42, yaw: 0.25, tilt: 0.04, mat: res.turquoise },
    { y: 1.14, yaw: -2.2, tilt: -0.05, mat: res.sunnyYellow },
    { y: 0.88, yaw: 1.38, tilt: 0.03, mat: res.coralRed },
  ]
  for (const b of boards) {
    const g = new THREE.Group()
    g.position.set(0, b.y, 0)
    g.rotation.set(0, b.yaw, b.tilt)
    const arrow = new THREE.Mesh(res.arrowSignGeo, b.mat)
    arrow.position.set(0.05, 0, 0.065)
    g.add(arrow)

    const stripe = new THREE.Mesh(res.boxUnit, res.warmCream)
    stripe.scale.set(0.32, 0.028, 0.062)
    stripe.position.set(0.02, 0.0, 0.065)
    g.add(stripe)
    root.add(g)
  }

  setPropShadows(root, true, true)
  return { root, anim: null, localDisposables: [] }
}

/** 8. 冲浪板木架（A 字原木架 + 3 块热带配色曲线冲浪板） */
function buildSurfRack(res: SharedDecorResources, mats: AtollMaterialLibrary): BuiltProp {
  const root = new THREE.Group()

  // A 字木架左右侧框架
  for (const side of [-1, 1]) {
    const sleeper = new THREE.Mesh(res.boxUnit, mats.darkWood)
    sleeper.scale.set(0.08, 0.07, 0.72)
    sleeper.position.set(side * 0.62, 0.03, 0)
    root.add(sleeper)

    const frontLeg = new THREE.Mesh(res.cylUnit, mats.wood)
    frontLeg.scale.set(0.038, 1.05, 0.038)
    frontLeg.position.set(side * 0.62, 0.48, 0.16)
    frontLeg.rotation.x = -0.26
    root.add(frontLeg)

    const backLeg = new THREE.Mesh(res.cylUnit, mats.wood)
    backLeg.scale.set(0.038, 1.05, 0.038)
    backLeg.position.set(side * 0.62, 0.48, -0.16)
    backLeg.rotation.x = 0.26
    root.add(backLeg)
  }

  // 横杆
  const topBar = new THREE.Mesh(res.cylUnit, mats.darkWood)
  topBar.rotation.z = Math.PI * 0.5
  topBar.scale.set(0.036, 1.34, 0.036)
  topBar.position.set(0, 0.94, 0)
  root.add(topBar)

  const lowBar = new THREE.Mesh(res.cylUnit, mats.wood)
  lowBar.rotation.z = Math.PI * 0.5
  lowBar.scale.set(0.032, 1.3, 0.032)
  lowBar.position.set(0, 0.22, 0.24)
  root.add(lowBar)

  // 3 块热带配色冲浪板（松石蓝 / 珊瑚红 / 阳光黄）
  const boards: Array<{ x: number; bodyMat: THREE.Material; stripeMat: THREE.Material; tiltZ: number }> = [
    { x: -0.36, bodyMat: res.turquoise, stripeMat: res.warmCream, tiltZ: 0.05 },
    { x: 0.0, bodyMat: res.coralRed, stripeMat: res.sunnyYellow, tiltZ: -0.02 },
    { x: 0.36, bodyMat: res.sunnyYellow, stripeMat: res.oceanBlue, tiltZ: -0.06 },
  ]
  for (const b of boards) {
    const bg = new THREE.Group()
    bg.position.set(b.x, 0.72, 0.04)
    bg.rotation.set(-0.22, 0, b.tiltZ)
    const surf = new THREE.Mesh(res.surfboardGeo, b.bodyMat)
    bg.add(surf)

    const stripe = new THREE.Mesh(res.boxUnit, b.stripeMat)
    stripe.scale.set(0.068, 1.08, 0.084)
    stripe.position.y = 0.02
    bg.add(stripe)
    root.add(bg)
  }

  setPropShadows(root, true, true)
  return { root, anim: null, localDisposables: [] }
}

/** 9. 丰收大鱼篓（编织木篓 + 随 keptCount 1..6 增长的闪光鲜鱼堆） */
function buildFishBasket(
  res: SharedDecorResources,
  mats: AtollMaterialLibrary,
  keptCount: number,
): BuiltProp {
  const root = new THREE.Group()

  // 主编织大篓
  const body = new THREE.Mesh(res.basketGeo, mats.wood)
  body.scale.setScalar(1.22)
  body.position.y = -0.03
  root.add(body)

  // 篓口暗色内衬底，俯视更有立体层次
  const liner = new THREE.Mesh(res.cylUnit, mats.darkWood)
  liner.scale.set(0.38, 0.06, 0.38)
  liner.position.y = 0.52
  root.add(liner)

  // 三道编织藤箍
  for (const [hy, hr] of [
    [0.18, 0.47],
    [0.4, 0.49],
    [0.6, 0.42],
  ] as const) {
    const hoop = new THREE.Mesh(res.torusUnit, mats.darkWood)
    hoop.rotation.x = Math.PI * 0.5
    hoop.scale.set(hr, hr, 0.2)
    hoop.position.y = hy
    root.add(hoop)
  }

  // 提篮弧柄
  const handle = new THREE.Mesh(res.torusUnit, res.rope)
  handle.scale.set(0.38, 0.36, 0.16)
  handle.position.y = 0.62
  root.add(handle)

  // 6 条预设位置鲜鱼（银 / 蓝 / 金），按 keptCount 动态显隐 1..6 条
  const fishMats = [res.fishSilver, res.fishBlue, res.fishGold]
  const fishConfigs: Array<[number, number, number, number, number, number]> = [
    [0.0, 0.62, 0.05, -0.78, 0.2, 1.15],
    [-0.18, 0.6, -0.08, -0.92, 1.4, 1.08],
    [0.19, 0.59, -0.06, -0.88, -1.2, 1.12],
    [-0.1, 0.64, 0.18, -0.72, 2.5, 1.05],
    [0.14, 0.65, 0.15, -0.82, -2.3, 1.18],
    [0.02, 0.72, -0.14, -0.62, 0.7, 1.28],
  ]
  const visibleCount = Math.min(6, Math.max(1, keptCount))
  const fishSlots: THREE.Object3D[] = []

  fishConfigs.forEach(([x, y, z, rx, ry, sc], idx) => {
    const f = new THREE.Mesh(res.fishGeo, fishMats[idx % fishMats.length])
    f.position.set(x, y, z)
    f.rotation.set(rx, ry, 0.15 * (idx % 2 === 0 ? 1 : -1))
    f.scale.setScalar(sc)
    f.visible = idx < visibleCount
    root.add(f)
    fishSlots.push(f)
  })

  setPropShadows(root, true, true)
  return { root, anim: null, fishSlots, localDisposables: [] }
}

/** 10. 海风晒鱼架（海岸 A 字晒架 + 随 keptCount 1..5 增长且随风轻摆的鱼干） */
function buildDryingRack(
  res: SharedDecorResources,
  mats: AtollMaterialLibrary,
  keptCount: number,
  phase: number,
): BuiltProp {
  const root = new THREE.Group()

  for (const side of [-1, 1]) {
    for (const zDir of [-1, 1]) {
      const leg = new THREE.Mesh(res.cylUnit, mats.darkWood)
      leg.scale.set(0.042, 1.38, 0.042)
      leg.position.set(side * 0.78, 0.62, zDir * 0.2)
      leg.rotation.x = -zDir * 0.28
      root.add(leg)
    }
  }

  const bar = new THREE.Mesh(res.cylUnit, mats.wood)
  bar.rotation.z = Math.PI * 0.5
  bar.scale.set(0.042, 1.84, 0.042)
  bar.position.y = 1.16
  root.add(bar)

  const fishMats = [res.fishSilver, res.fishBlue, res.fishGold]
  const visibleCount = Math.min(5, Math.max(1, keptCount))
  const fishPivots: THREE.Group[] = []
  const fishSlots: THREE.Object3D[] = []

  for (let i = 0; i < 5; i += 1) {
    const x = -0.56 + i * 0.28
    const pivot = new THREE.Group()
    pivot.position.set(x, 1.14, 0)
    pivot.visible = i < visibleCount
    root.add(pivot)

    const string = new THREE.Mesh(res.cylUnit, res.rope)
    string.scale.set(0.008, 0.22, 0.008)
    string.position.y = -0.11
    pivot.add(string)

    const fish = new THREE.Mesh(res.fishGeo, fishMats[i % fishMats.length])
    fish.rotation.x = Math.PI * 0.5 // 垂挂晾晒
    fish.position.y = -0.36
    fish.scale.setScalar(1.06 + (i % 2) * 0.14)
    pivot.add(fish)

    fishPivots.push(pivot)
    fishSlots.push(pivot)
  }

  setPropShadows(root, true, true)
  return {
    root,
    anim: { kind: 'drying_rack', fishPivots, phase },
    fishSlots,
    localDisposables: [],
  }
}

/** 11. 秘制鱼饵桶（三连曲线橡木桶 + 盘绳 + 桶顶暖光提灯） */
function buildBaitBarrels(res: SharedDecorResources, mats: AtollMaterialLibrary): BuiltProp {
  const root = new THREE.Group()

  const barrelLayouts: Array<[number, number, number, number]> = [
    [-0.22, 0, -0.12, 1.12],
    [0.26, 0, -0.06, 0.96],
    [0.02, 0, 0.28, 0.9],
  ]
  for (const [bx, by, bz, sc] of barrelLayouts) {
    const b = new THREE.Mesh(res.barrelGeo, mats.wood)
    b.position.set(bx, by - 0.03, bz)
    b.scale.setScalar(sc)
    root.add(b)

    for (const hy of [0.16, 0.44]) {
      const hoop = new THREE.Mesh(res.torusUnit, mats.darkWood)
      hoop.rotation.x = Math.PI * 0.5
      hoop.scale.set(0.24 * sc, 0.24 * sc, 0.14)
      hoop.position.set(bx, hy * sc, bz)
      root.add(hoop)
    }
  }

  // 旁置盘绳
  for (let i = 0; i < 3; i += 1) {
    const coil = new THREE.Mesh(res.torusUnit, res.rope)
    coil.rotation.x = Math.PI * 0.5
    coil.scale.set(0.18 - i * 0.02, 0.18 - i * 0.02, 0.22)
    coil.position.set(-0.42, 0.03 + i * 0.045, 0.26)
    root.add(coil)
  }

  // 主桶顶部暖光小提灯
  const lanternBase = new THREE.Mesh(res.cylUnit, mats.darkWood)
  lanternBase.scale.set(0.085, 0.04, 0.085)
  lanternBase.position.set(-0.22, 0.68, -0.12)
  root.add(lanternBase)

  const lanternCore = new THREE.Mesh(res.cylUnit, res.lanternBulb)
  lanternCore.scale.set(0.064, 0.14, 0.064)
  lanternCore.position.set(-0.22, 0.77, -0.12)
  root.add(lanternCore)

  const lanternCap = new THREE.Mesh(res.coneUnit, mats.darkWood)
  lanternCap.scale.set(0.11, 0.08, 0.11)
  lanternCap.position.set(-0.22, 0.88, -0.12)
  root.add(lanternCap)

  setPropShadows(root, true, true)
  return { root, anim: null, localDisposables: [] }
}

/** 12. 声呐探测浮标（黄/青航海浮标 + 旋转雷达盘 + 扩散青色声呐波纹） */
function buildSonarBuoy(res: SharedDecorResources, mats: AtollMaterialLibrary, phase: number): BuiltProp {
  const root = new THREE.Group()
  const localDisposables: Array<THREE.BufferGeometry | THREE.Material> = []

  // 浮标底座与撞色浮体
  const baseRing = new THREE.Mesh(res.cylUnit, res.sunnyYellow)
  baseRing.scale.set(0.46, 0.24, 0.46)
  baseRing.position.y = 0.09
  root.add(baseRing)

  const tealBand = new THREE.Mesh(res.cylUnit, res.turquoise)
  tealBand.scale.set(0.42, 0.16, 0.42)
  tealBand.position.y = 0.28
  root.add(tealBand)

  const dome = new THREE.Mesh(res.sphereUnit, res.sunnyYellow)
  dome.scale.set(0.36, 0.22, 0.36)
  dome.position.y = 0.36
  root.add(dome)

  // 三脚金属支架
  for (let i = 0; i < 3; i += 1) {
    const a = (i / 3) * TAU
    const strut = new THREE.Mesh(res.cylUnit, mats.darkWood)
    strut.scale.set(0.028, 0.86, 0.028)
    strut.position.set(Math.cos(a) * 0.15, 0.78, Math.sin(a) * 0.15)
    strut.rotation.order = 'YXZ'
    strut.rotation.y = a
    strut.rotation.x = -0.22
    root.add(strut)
  }

  // 顶部旋转雷达碗
  const radarPivot = new THREE.Group()
  radarPivot.position.set(0, 1.24, 0)
  root.add(radarPivot)

  const hub = new THREE.Mesh(res.cylUnit, mats.darkWood)
  hub.scale.set(0.08, 0.14, 0.08)
  radarPivot.add(hub)

  const dish = new THREE.Mesh(res.coneUnit, res.warmCream)
  dish.scale.set(0.28, 0.15, 0.28)
  dish.rotation.x = Math.PI * 0.38
  dish.position.set(0, 0.06, 0.12)
  radarPivot.add(dish)

  const tip = new THREE.Mesh(res.sphereUnit, res.turquoise)
  tip.scale.setScalar(0.065)
  tip.position.set(0, 0.12, 0.22)
  radarPivot.add(tip)

  // 双层错峰扩散青色声呐波纹（每个浮标独立不透明度材质以便不同岛按数据源节奏脉冲）
  const rings: THREE.Mesh[] = []
  const ringMats: THREE.MeshBasicMaterial[] = []
  for (let i = 0; i < 2; i += 1) {
    const rMat = new THREE.MeshBasicMaterial({
      color: '#38f6e8',
      transparent: true,
      opacity: 0.45,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    })
    localDisposables.push(rMat)
    const ring = new THREE.Mesh(res.sonarRingGeo, rMat)
    ring.position.y = 0.09
    root.add(ring)
    rings.push(ring)
    ringMats.push(rMat)
  }

  setPropShadows(root, true, true)
  return {
    root,
    anim: { kind: 'sonar_buoy', radarPivot, rings, ringMats, phase, pulseClock: phase * 2 },
    localDisposables,
  }
}

/** 13. 延伸浮桥钓台（沿浅水岸线向外探出的稳固木浮台 + 系泊桩 + 补给箱 + 码头灯柱） */
function buildFloatingPier(
  res: SharedDecorResources,
  mats: AtollMaterialLibrary,
  rotationStep: number,
  phase: number,
): BuiltProp {
  const root = new THREE.Group()
  const floatGroup = new THREE.Group()
  root.add(floatGroup)

  // 浮台沿本地 +Z 方向从岸线伸入浅海
  const deckLen = 2.05
  const deckW = 1.24
  const deckY = 0.22

  // 两侧纵梁与浮筒支撑
  for (const sx of [-0.52, 0.52]) {
    const beam = new THREE.Mesh(res.boxUnit, mats.darkWood)
    beam.scale.set(0.11, 0.12, deckLen)
    beam.position.set(sx, deckY - 0.06, deckLen * 0.45)
    floatGroup.add(beam)

    // 浮筒木桶与浅水木桩
    for (const sz of [0.22, 1.05, 1.75]) {
      const piling = new THREE.Mesh(res.cylUnit, mats.darkWood)
      piling.scale.set(0.075, 1.1, 0.075)
      piling.position.set(sx * 1.06, deckY - 0.34, sz)
      floatGroup.add(piling)
    }
  }

  // 铺板甲板
  const plankCount = 8
  for (let i = 0; i < plankCount; i += 1) {
    const plank = new THREE.Mesh(res.boxUnit, i % 3 === 0 ? mats.darkWood : mats.wood)
    plank.scale.set(deckW, 0.065, 0.22)
    plank.position.set(0, deckY + 0.02, 0.06 + i * 0.255)
    floatGroup.add(plank)
  }

  // 系泊盘绳桩
  const mirrorSide = rotationStep % 2 === 0 ? 1 : -1
  for (const sx of [-0.56, 0.56]) {
    const bollard = new THREE.Mesh(res.cylUnit, mats.darkWood)
    bollard.scale.set(0.082, 0.36, 0.082)
    bollard.position.set(sx, deckY + 0.18, 1.84)
    floatGroup.add(bollard)

    const ropeWrap = new THREE.Mesh(res.torusUnit, res.rope)
    ropeWrap.rotation.x = Math.PI * 0.5
    ropeWrap.scale.set(0.095, 0.095, 0.25)
    ropeWrap.position.set(sx, deckY + 0.22, 1.84)
    floatGroup.add(ropeWrap)
  }

  // 甲板木箱
  const crateBig = new THREE.Mesh(res.boxUnit, mats.wood)
  crateBig.scale.set(0.38, 0.34, 0.38)
  crateBig.position.set(-0.3 * mirrorSide, deckY + 0.22, 1.24)
  crateBig.rotation.y = 0.22 * mirrorSide
  floatGroup.add(crateBig)

  const crateSmall = new THREE.Mesh(res.boxUnit, mats.darkWood)
  crateSmall.scale.set(0.26, 0.24, 0.26)
  crateSmall.position.set(-0.28 * mirrorSide, deckY + 0.5, 1.22)
  crateSmall.rotation.y = -0.35 * mirrorSide
  floatGroup.add(crateSmall)

  // 外角暖光提灯柱
  const lanternPost = new THREE.Mesh(res.cylUnit, mats.darkWood)
  lanternPost.scale.set(0.052, 1.32, 0.052)
  lanternPost.position.set(0.52 * mirrorSide, deckY + 0.64, 1.72)
  floatGroup.add(lanternPost)

  const arm = new THREE.Mesh(res.boxUnit, mats.darkWood)
  arm.scale.set(0.34, 0.045, 0.045)
  arm.position.set(0.36 * mirrorSide, deckY + 1.24, 1.72)
  floatGroup.add(arm)

  const lanternPivot = new THREE.Group()
  lanternPivot.position.set(0.24 * mirrorSide, deckY + 1.22, 1.72)
  floatGroup.add(lanternPivot)

  const bulb = new THREE.Mesh(res.octaUnit, res.lanternBulb)
  bulb.scale.set(0.11, 0.14, 0.11)
  bulb.position.y = -0.15
  lanternPivot.add(bulb)

  setPropShadows(root, true, true)
  return {
    root,
    anim: { kind: 'floating_pier', floatGroup, lanternPivot, baseY: 0, phase },
    localDisposables: [],
  }
}

/** 14. 红白导航灯塔（稀有纪念品：红白条纹塔身 + 观景露台 + 缓慢旋转航海体积光束） */
function buildLighthouse(
  res: SharedDecorResources,
  mats: AtollMaterialLibrary,
  phase: number,
): BuiltProp {
  const root = new THREE.Group()
  const localDisposables: Array<THREE.BufferGeometry | THREE.Material> = []

  // 石砌圆台基座
  const plinth = new THREE.Mesh(res.cylUnit, res.pebbleDark)
  plinth.scale.set(0.68, 0.3, 0.68)
  plinth.position.y = 0.08
  root.add(plinth)

  // 5 段红白相间锥形塔身
  const bands = 5
  const segH = 0.42
  for (let i = 0; i < bands; i += 1) {
    const rBot = 0.56 - i * 0.056
    const rTop = 0.56 - (i + 1) * 0.056
    const bandGeo = new THREE.CylinderGeometry(rTop, rBot, segH, 14)
    localDisposables.push(bandGeo)
    const band = new THREE.Mesh(bandGeo, i % 2 === 0 ? res.warmCream : res.coralRed)
    band.position.y = 0.22 + segH * 0.5 + i * segH
    root.add(band)
  }

  // 小门与圆舷窗
  const door = new THREE.Mesh(res.boxUnit, mats.darkWood)
  door.scale.set(0.24, 0.36, 0.12)
  door.position.set(0, 0.38, 0.52)
  root.add(door)

  const porthole = new THREE.Mesh(res.cylUnit, res.lanternBulb)
  porthole.rotation.x = Math.PI * 0.5
  porthole.scale.set(0.11, 0.06, 0.11)
  porthole.position.set(0, 1.38, 0.42)
  root.add(porthole)

  // 观景阳台与围栏
  const galleryY = 0.22 + bands * segH
  const balcony = new THREE.Mesh(res.cylUnit, mats.darkWood)
  balcony.scale.set(0.46, 0.08, 0.46)
  balcony.position.y = galleryY
  root.add(balcony)

  const rail = new THREE.Mesh(res.torusUnit, mats.darkWood)
  rail.rotation.x = Math.PI * 0.5
  rail.scale.set(0.43, 0.43, 0.12)
  rail.position.y = galleryY + 0.18
  root.add(rail)

  for (let i = 0; i < 8; i += 1) {
    const a = (i / 8) * TAU
    const post = new THREE.Mesh(res.cylUnit, mats.darkWood)
    post.scale.set(0.018, 0.18, 0.018)
    post.position.set(Math.cos(a) * 0.43, galleryY + 0.09, Math.sin(a) * 0.43)
    root.add(post)
  }

  // 发光灯室与红顶穹帽
  const lanternRoom = new THREE.Mesh(res.cylUnit, res.beaconGlass)
  lanternRoom.scale.set(0.26, 0.36, 0.26)
  lanternRoom.position.y = galleryY + 0.22
  root.add(lanternRoom)

  const dome = new THREE.Mesh(res.coneUnit, res.coralRed)
  dome.scale.set(0.36, 0.34, 0.36)
  dome.position.y = galleryY + 0.56
  root.add(dome)

  const spire = new THREE.Mesh(res.cylUnit, res.goldStatue)
  spire.scale.set(0.024, 0.26, 0.024)
  spire.position.y = galleryY + 0.82
  root.add(spire)

  // 双侧旋转柔和体积光束锥
  const beamPivot = new THREE.Group()
  beamPivot.position.set(0, galleryY + 0.24, 0)
  root.add(beamPivot)

  const beamGeo = new THREE.ConeGeometry(0.92, 4.4, 14, 1, true)
  localDisposables.push(beamGeo)
  for (const dir of [1, -1]) {
    const beam = new THREE.Mesh(beamGeo, res.lighthouseBeam)
    beam.rotation.z = dir * Math.PI * 0.5
    beam.position.x = dir * 2.32
    beamPivot.add(beam)
  }

  setPropShadows(root, true, true)
  return {
    root,
    anim: { kind: 'lighthouse', beamPivot, phase },
    localDisposables,
  }
}

/** 15. 珍珠贝壳喷泉（稀有纪念品：巨型扇纹白贝 + 莹润夜明珠 + 抛物线晶莹水珠粒子） */
function buildPearlFountain(res: SharedDecorResources, phase: number): BuiltProp {
  const root = new THREE.Group()

  // 圆形石砌喷泉池与薄荷蓝水面
  const basinRim = new THREE.Mesh(res.torusUnit, res.pebbleLight)
  basinRim.rotation.x = Math.PI * 0.5
  basinRim.scale.set(0.76, 0.76, 0.72)
  basinRim.position.y = 0.16
  root.add(basinRim)

  const basinWall = new THREE.Mesh(res.cylUnit, res.pebbleDark)
  basinWall.scale.set(0.78, 0.26, 0.78)
  basinWall.position.y = 0.06
  root.add(basinWall)

  const waterSurface = new THREE.Mesh(res.cylUnit, res.basinWater)
  waterSurface.scale.set(0.7, 0.05, 0.7)
  waterSurface.position.y = 0.19
  root.add(waterSurface)

  // 雕塑感巨型扇纹下贝壳与竖立后贝壳
  const shellGroup = new THREE.Group()
  shellGroup.position.set(0, 0.24, -0.05)
  root.add(shellGroup)

  // 7 道放射扇纹瓣组成下承托贝壳与上张开贝壳
  for (let i = -3; i <= 3; i += 1) {
    const spread = i * 0.24
    const lenScale = 1 - Math.abs(i) * 0.09

    // 下贝瓣
    const lowerRib = new THREE.Mesh(res.sphereUnit, res.clamShell)
    lowerRib.scale.set(0.11, 0.065, 0.42 * lenScale)
    lowerRib.position.set(Math.sin(spread) * 0.22, 0.06, Math.cos(spread) * 0.22 - 0.08)
    lowerRib.rotation.y = spread
    shellGroup.add(lowerRib)

    // 竖立张开的上贝瓣（背白腹粉珠光）
    const upperRib = new THREE.Mesh(res.sphereUnit, res.clamShell)
    upperRib.scale.set(0.115, 0.48 * lenScale, 0.075)
    upperRib.position.set(Math.sin(spread) * 0.24, 0.42 * lenScale, -0.22 + Math.abs(i) * 0.025)
    upperRib.rotation.z = -spread * 0.92
    upperRib.rotation.x = -0.24
    shellGroup.add(upperRib)
  }

  const innerCushion = new THREE.Mesh(res.sphereUnit, res.clamInner)
  innerCushion.scale.set(0.34, 0.12, 0.32)
  innerCushion.position.set(0, 0.14, 0.02)
  shellGroup.add(innerCushion)

  // 中央发光珍珠
  const pearlMesh = new THREE.Mesh(res.sphereUnit, res.pearl)
  pearlMesh.scale.setScalar(0.19)
  pearlMesh.position.set(0, 0.42, 0.04)
  shellGroup.add(pearlMesh)

  // 12 颗抛物线弧形飞溅水珠粒子
  const droplets: PearlFountainAnim['droplets'] = []
  const dropCount = 12
  for (let i = 0; i < dropCount; i += 1) {
    const mesh = new THREE.Mesh(res.sphereUnit, res.waterDrop)
    mesh.scale.setScalar(0.044)
    root.add(mesh)
    droplets.push({
      mesh,
      angle: (i / dropCount) * TAU + (i % 2) * 0.18,
      offset: (i % 4) * 0.25 + Math.floor(i / 4) * 0.11,
      speed: 0.72 + (i % 3) * 0.12,
      radius: 0.56 + (i % 2) * 0.09,
      peak: 0.86 + (i % 3) * 0.12,
    })
  }

  setPropShadows(root, true, true)
  return {
    root,
    anim: { kind: 'pearl_fountain', pearlMesh, droplets, phase },
    localDisposables: [],
  }
}

/** 16. 黄金鱼王雕像（稀有纪念品：石金底座 + 跃水黄金鱼王 + 旋转流金光环） */
function buildKingfishStatue(res: SharedDecorResources, phase: number): BuiltProp {
  const root = new THREE.Group()

  // 三层石金阶梯纪念碑底座
  const step1 = new THREE.Mesh(res.cylUnit, res.pebbleDark)
  step1.scale.set(0.7, 0.18, 0.7)
  step1.position.y = 0.06
  root.add(step1)

  const step2 = new THREE.Mesh(res.cylUnit, res.pebbleLight)
  step2.scale.set(0.54, 0.24, 0.54)
  step2.position.y = 0.25
  root.add(step2)

  const goldTrim = new THREE.Mesh(res.torusUnit, res.goldStatue)
  goldTrim.rotation.x = Math.PI * 0.5
  goldTrim.scale.set(0.54, 0.54, 0.24)
  goldTrim.position.y = 0.37
  root.add(goldTrim)

  const plinthTop = new THREE.Mesh(res.cylUnit, res.pebbleDark)
  plinthTop.scale.set(0.42, 0.36, 0.42)
  plinthTop.position.y = 0.54
  root.add(plinthTop)

  // 跃水黄金鱼王雕像主体
  const fishGroup = new THREE.Group()
  fishGroup.position.set(0, 1.16, 0)
  root.add(fishGroup)

  // 动态弓身跃起的雕塑鱼身
  const body = new THREE.Mesh(res.sphereUnit, res.goldStatue)
  body.scale.set(0.2, 0.3, 0.56)
  body.rotation.x = -0.45
  fishGroup.add(body)

  const tailStem = new THREE.Mesh(res.coneUnit, res.goldStatue)
  tailStem.scale.set(0.16, 0.44, 0.18)
  tailStem.position.set(0, -0.26, -0.34)
  tailStem.rotation.x = 2.25
  fishGroup.add(tailStem)

  const tailFin = new THREE.Mesh(res.coneUnit, res.goldStatue)
  tailFin.scale.set(0.06, 0.36, 0.34)
  tailFin.position.set(0, -0.44, -0.46)
  tailFin.rotation.x = -0.3
  fishGroup.add(tailFin)

  // 威风背鳍与侧鳍
  const dorsal = new THREE.Mesh(res.coneUnit, res.goldStatue)
  dorsal.scale.set(0.05, 0.32, 0.28)
  dorsal.position.set(0, 0.24, -0.02)
  dorsal.rotation.x = -0.78
  fishGroup.add(dorsal)

  for (const side of [-1, 1]) {
    const fin = new THREE.Mesh(res.coneUnit, res.goldStatue)
    fin.scale.set(0.04, 0.26, 0.16)
    fin.position.set(side * 0.2, -0.02, 0.12)
    fin.rotation.set(0.2, 0, side * 1.1)
    fishGroup.add(fin)
  }

  // 迷你黄金皇冠
  const crown = new THREE.Mesh(res.torusUnit, res.goldStatue)
  crown.rotation.x = Math.PI * 0.4
  crown.scale.set(0.12, 0.12, 0.22)
  crown.position.set(0, 0.28, 0.32)
  fishGroup.add(crown)

  // 旋转金色光晕环
  const haloMesh = new THREE.Mesh(res.torusUnit, res.goldHalo)
  haloMesh.scale.set(0.72, 0.72, 0.16)
  haloMesh.position.set(0, 1.24, -0.08)
  root.add(haloMesh)

  setPropShadows(root, true, true)
  return {
    root,
    anim: { kind: 'kingfish_statue', haloMesh, fishGroup, phase },
    localDisposables: [],
  }
}

function buildDecorProp(
  itemId: string,
  rotation: number,
  keptCount: number,
  phase: number,
  res: SharedDecorResources,
  mats: AtollMaterialLibrary,
): BuiltProp {
  switch (itemId) {
    case 'beach_umbrella':
      return buildBeachUmbrella(res, mats)
    case 'hammock':
      return buildHammock(res, mats, phase)
    case 'campfire':
      return buildCampfire(res, phase)
    case 'flower_arch':
      return buildFlowerArch(res, mats)
    case 'string_lights':
      return buildStringLights(res, mats, phase)
    case 'flower_bed':
      return buildFlowerBed(res, mats)
    case 'signpost':
      return buildSignpost(res, mats)
    case 'surf_rack':
      return buildSurfRack(res, mats)
    case 'fish_basket':
      return buildFishBasket(res, mats, keptCount)
    case 'drying_rack':
      return buildDryingRack(res, mats, keptCount, phase)
    case 'bait_barrels':
      return buildBaitBarrels(res, mats)
    case 'sonar_buoy':
      return buildSonarBuoy(res, mats, phase)
    case 'floating_pier':
      return buildFloatingPier(res, mats, rotation, phase)
    case 'lighthouse':
      return buildLighthouse(res, mats, phase)
    case 'pearl_fountain':
      return buildPearlFountain(res, phase)
    case 'kingfish_statue':
      return buildKingfishStatue(res, phase)
    default:
      return buildFlowerBed(res, mats)
  }
}

// ============================================================================
// 岛屿自动演化等级装饰（Level 2 兴旺渔港 / Level 3 璀璨灵池）
// ============================================================================

function buildLevelAccents(
  level: 1 | 2 | 3,
  placement: IslandPlacement,
  dockTip: THREE.Vector3,
  islands: readonly IslandPlacement[],
  res: SharedDecorResources,
  mats: AtollMaterialLibrary,
  shouldPop: boolean,
): LevelAccentsRecord {
  const root = new THREE.Group()
  root.position.set(placement.x, 0, placement.z)
  const pennants: THREE.Mesh[] = []
  const crownMotes: THREE.Mesh[] = []
  const moteBasePos: Array<[number, number, number]> = []
  let dockLanternPivot: THREE.Group | null = null
  let pennantGroup: THREE.Group | null = null

  const dockAngle = Math.atan2(dockTip.z - placement.z, dockTip.x - placement.x)

  // Level >= 2：码头迎宾暖灯柱 + 岸边迎宾热带花丛
  if (level >= 2) {
    const lanternAngle = dockAngle + 0.3
    const lanternDist = placement.radius * 0.8
    const ldx = Math.cos(lanternAngle) * lanternDist
    const ldz = Math.sin(lanternAngle) * lanternDist
    const ly = Math.max(0.14, sampleTerrainHeight(placement.x + ldx, placement.z + ldz, islands))

    const lampStand = new THREE.Group()
    lampStand.position.set(ldx, ly - 0.04, ldz)
    lampStand.rotation.y = Math.atan2(Math.cos(dockAngle), Math.sin(dockAngle))
    root.add(lampStand)

    const pole = new THREE.Mesh(res.cylUnit, mats.darkWood)
    pole.scale.set(0.055, 1.56, 0.055)
    pole.position.y = 0.76
    lampStand.add(pole)

    const bracket = new THREE.Mesh(res.boxUnit, mats.darkWood)
    bracket.scale.set(0.045, 0.045, 0.36)
    bracket.position.set(0, 1.48, 0.14)
    lampStand.add(bracket)

    dockLanternPivot = new THREE.Group()
    dockLanternPivot.position.set(0, 1.46, 0.28)
    lampStand.add(dockLanternPivot)

    const lampCap = new THREE.Mesh(res.coneUnit, mats.darkWood)
    lampCap.scale.set(0.11, 0.08, 0.11)
    lampCap.position.y = -0.06
    dockLanternPivot.add(lampCap)

    const lampGlow = new THREE.Mesh(res.octaUnit, res.lanternBulb)
    lampGlow.scale.set(0.11, 0.15, 0.11)
    lampGlow.position.y = -0.18
    dockLanternPivot.add(lampGlow)

    // 另一侧码头迎宾热带花丛
    const tuftAngle = dockAngle - 0.31
    const tuftDist = placement.radius * 0.76
    const tdx = Math.cos(tuftAngle) * tuftDist
    const tdz = Math.sin(tuftAngle) * tuftDist
    const ty = Math.max(0.14, sampleTerrainHeight(placement.x + tdx, placement.z + tdz, islands))

    const tuft = new THREE.Group()
    tuft.position.set(tdx, ty - 0.02, tdz)
    root.add(tuft)

    for (let i = 0; i < 3; i += 1) {
      const a = (i / 3) * TAU
      const bush = new THREE.Mesh(res.icosaUnit, mats.foliage)
      bush.scale.set(0.24, 0.18, 0.24)
      bush.position.set(Math.cos(a) * 0.18, 0.14, Math.sin(a) * 0.18)
      tuft.add(bush)

      const blossom = makeBlossom(res, i === 0 ? res.hibiscusPink : i === 1 ? res.sunnyYellow : res.coralRed, 1.0)
      blossom.position.set(Math.cos(a) * 0.2, 0.29, Math.sin(a) * 0.2)
      tuft.add(blossom)
    }
  }

  // Level >= 3：环岛节庆三角彩旗串 + 璀璨流金星光微粒
  if (level >= 3) {
    pennantGroup = new THREE.Group()
    root.add(pennantGroup)

    const poleCount = 4
    const poleDist = placement.radius * 0.52
    const poleTops: THREE.Vector3[] = []

    for (let i = 0; i < poleCount; i += 1) {
      const a = dockAngle + 0.52 + (i / poleCount) * TAU
      const pdx = Math.cos(a) * poleDist
      const pdz = Math.sin(a) * poleDist
      const py = Math.max(0.45, sampleTerrainHeight(placement.x + pdx, placement.z + pdz, islands))
      const topY = py + 2.35
      poleTops.push(new THREE.Vector3(pdx, topY, pdz))

      const pole = new THREE.Mesh(res.cylUnit, mats.wood)
      pole.scale.set(0.036, 2.42, 0.036)
      pole.position.set(pdx, py + 1.18, pdz)
      pennantGroup.add(pole)

      const topper = new THREE.Mesh(res.sphereUnit, res.lanternBulb)
      topper.scale.setScalar(0.075)
      topper.position.set(pdx, topY + 0.05, pdz)
      pennantGroup.add(topper)
    }

    const flagMats = [res.coralRed, res.sunnyYellow, res.turquoise, res.lavender, res.warmCream]
    const flagsPerSpan = 5
    const tmpA = new THREE.Vector3()
    const tmpB = new THREE.Vector3()
    const tmpPrev = new THREE.Vector3()
    const tmpP = new THREE.Vector3()
    const tmpMid = new THREE.Vector3()
    const tmpDir = new THREE.Vector3()
    const upAxis = new THREE.Vector3(0, 1, 0)

    for (let s = 0; s < poleCount; s += 1) {
      tmpA.copy(poleTops[s])
      tmpB.copy(poleTops[(s + 1) % poleCount])
      const spanYaw = Math.atan2(tmpB.x - tmpA.x, tmpB.z - tmpA.z) + Math.PI * 0.5
      tmpPrev.copy(tmpA)

      const steps = flagsPerSpan + 1
      for (let f = 1; f <= steps; f += 1) {
        const u = f / steps
        tmpP.lerpVectors(tmpA, tmpB, u)
        const sag = Math.sin(u * Math.PI) * 0.34
        tmpP.y -= sag

        // 悬垂拉绳分段（复用 cylUnit，零额外几何体分配）
        tmpDir.subVectors(tmpP, tmpPrev)
        const segLen = tmpDir.length()
        if (segLen > 1e-4) {
          const cordSeg = new THREE.Mesh(res.cylUnit, res.rope)
          tmpMid.addVectors(tmpPrev, tmpP).multiplyScalar(0.5)
          cordSeg.position.copy(tmpMid)
          cordSeg.scale.set(0.011, segLen, 0.011)
          cordSeg.quaternion.setFromUnitVectors(upAxis, tmpDir.normalize())
          pennantGroup.add(cordSeg)
        }
        tmpPrev.copy(tmpP)

        if (f <= flagsPerSpan) {
          const flag = new THREE.Mesh(res.pennantGeo, flagMats[(s * flagsPerSpan + f) % flagMats.length])
          flag.position.copy(tmpP)
          flag.rotation.y = spanYaw
          pennantGroup.add(flag)
          pennants.push(flag)
        }
      }
    }

    // 岛屿穹顶周围漂浮的金色流光微粒（局部坐标）
    const peakY = Math.max(1.2, sampleTerrainHeight(placement.x, placement.z, islands))
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * TAU
      const r = placement.radius * (0.42 + (i % 2) * 0.16)
      const mx = Math.cos(a) * r
      const mz = Math.sin(a) * r
      const my = peakY + 1.45 + (i % 3) * 0.55
      const mote = new THREE.Mesh(res.octaUnit, res.crownMote)
      mote.scale.setScalar(0.068)
      mote.position.set(mx, my, mz)
      root.add(mote)
      crownMotes.push(mote)
      moteBasePos.push([mx, my, mz])
    }
  }

  setPropShadows(root, true, true)
  if (shouldPop && level >= 2) {
    root.scale.setScalar(0.1)
  }

  return {
    level,
    root,
    dockLanternPivot,
    pennantGroup,
    pennants,
    crownMotes,
    moteBasePos,
    popElapsed: shouldPop && level >= 2 ? 0 : POP_DURATION,
    popActive: shouldPop && level >= 2,
  }
}

// ============================================================================
// 交互式 8 格摆放光环
// ============================================================================

const COLOR_SLOT_EMPTY = new THREE.Color('#34d399')
const COLOR_SLOT_OCCUPIED = new THREE.Color('#f59e0b')
const COLOR_SLOT_SELECTED = new THREE.Color('#fde047')
const COLOR_SLOT_SELECTED_INNER = new THREE.Color('#fef08a')

function buildSlotRingVisuals(
  pondId: string,
  slots: readonly SlotTransform[],
  res: SharedDecorResources,
): { visuals: SlotRingVisual[]; disposables: THREE.Material[] } {
  const visuals: SlotRingVisual[] = []
  const disposables: THREE.Material[] = []

  for (const slot of slots) {
    const root = new THREE.Group()
    root.position.set(slot.worldPos.x, slot.worldPos.y + 0.08, slot.worldPos.z)

    const outerMat = new THREE.MeshBasicMaterial({
      color: COLOR_SLOT_EMPTY,
      transparent: true,
      opacity: 0.65,
      side: THREE.DoubleSide,
      depthWrite: false,
    })
    const innerMat = new THREE.MeshBasicMaterial({
      color: COLOR_SLOT_EMPTY,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
      depthWrite: false,
    })
    disposables.push(outerMat, innerMat)

    const outerRing = new THREE.Mesh(res.slotOuterRingGeo, outerMat)
    const innerRing = new THREE.Mesh(res.slotInnerRingGeo, innerMat)
    innerRing.position.y = 0.02
    root.add(outerRing, innerRing)

    const pickInfo: DecorSlotPickInfo = {
      pondId,
      slotId: slot.slotId,
      worldPos: slot.worldPos.clone(),
    }
    const hitMesh = new THREE.Mesh(res.slotHitGeo, res.slotHitMat)
    hitMesh.position.y = 0.16
    hitMesh.userData = { decorSlot: pickInfo }
    root.add(hitMesh)

    visuals.push({
      slotId: slot.slotId,
      root,
      outerRing,
      outerMat,
      innerRing,
      innerMat,
      hitMesh,
      pickInfo,
    })
  }

  return { visuals, disposables }
}

// ============================================================================
// 主入口：创建岛屿 3D 装饰与成长系统
// ============================================================================

export function createIslandDecorSystem(mats: AtollMaterialLibrary): IslandDecorSystem {
  const res = createSharedDecorResources(mats)
  const group = new THREE.Group()
  group.name = 'atoll-island-decor-system'

  const islandStates = new Map<string, IslandDecorState>()
  const ringMatRegistry = new Map<string, THREE.Material[]>()

  let decorateTargetPondId: string | null = null
  let selectedSlotId: string | null = null
  const activeHitMeshes: THREE.Mesh[] = []

  function disposeMountedProp(rec: MountedPropRecord): void {
    rec.root.parent?.remove(rec.root)
    for (const d of rec.localDisposables) d.dispose()
    rec.localDisposables.length = 0
  }

  function disposeIslandState(state: IslandDecorState): void {
    for (const prop of state.mounted.values()) {
      disposeMountedProp(prop)
    }
    state.mounted.clear()
    const rMats = ringMatRegistry.get(state.pondId)
    if (rMats) {
      for (const m of rMats) m.dispose()
      ringMatRegistry.delete(state.pondId)
    }
    state.root.parent?.remove(state.root)
  }

  function refreshRingVisibilityAndHits(): void {
    activeHitMeshes.length = 0
    for (const state of islandStates.values()) {
      const isTarget = decorateTargetPondId !== null && state.pondId === decorateTargetPondId
      state.ringsGroup.visible = isTarget
      if (!isTarget) continue

      for (const rv of state.rings) {
        activeHitMeshes.push(rv.hitMesh)
        const isSelected = selectedSlotId === rv.slotId
        const isOccupied = state.mounted.has(rv.slotId)
        if (isSelected) {
          rv.outerMat.color.copy(COLOR_SLOT_SELECTED)
          rv.innerMat.color.copy(COLOR_SLOT_SELECTED_INNER)
          rv.innerRing.visible = true
        } else if (isOccupied) {
          rv.outerMat.color.copy(COLOR_SLOT_OCCUPIED)
          rv.innerMat.color.copy(COLOR_SLOT_OCCUPIED)
          rv.innerRing.visible = true
        } else {
          rv.outerMat.color.copy(COLOR_SLOT_EMPTY)
          rv.innerMat.color.copy(COLOR_SLOT_EMPTY)
          rv.innerRing.visible = false
        }
      }
    }
  }

  function placePropTransform(
    root: THREE.Group,
    itemId: string,
    rotation: number,
    slot: SlotTransform,
  ): void {
    if (itemId === 'floating_pier') {
      // 延伸浮桥钓台锚定于该槽位对应的浅水岸线并朝外海舒展
      root.position.copy(slot.shorePos)
      const yawJitter = ((rotation % 4) - 1.5) * 0.06
      root.rotation.set(0, slot.outwardYaw + yawJitter, 0)
    } else {
      root.position.set(slot.worldPos.x, slot.worldPos.y - 0.02, slot.worldPos.z)
      const rotSteps = ((Math.round(rotation) % 4) + 4) % 4
      root.rotation.set(0, slot.outwardYaw + rotSteps * (Math.PI * 0.5), 0)
    }
  }

  function updateFishSlotsVisibility(rec: MountedPropRecord, keptCount: number): void {
    if (!rec.fishSlots) return
    const cap = rec.itemId === 'fish_basket' ? 6 : 5
    const visibleCount = Math.min(cap, Math.max(1, keptCount))
    for (let i = 0; i < rec.fishSlots.length; i += 1) {
      rec.fishSlots[i].visible = i < visibleCount
    }
  }

  function sync(entries: readonly DecorIslandInput[], islands: readonly IslandPlacement[]): void {
    const incomingIds = new Set<string>()

    for (const entry of entries) {
      incomingIds.add(entry.pondId)
      const layoutKey = [
        entry.placement.x.toFixed(2),
        entry.placement.z.toFixed(2),
        entry.placement.radius.toFixed(2),
        entry.dockTip.x.toFixed(2),
        entry.dockTip.z.toFixed(2),
        islands.length,
      ].join('|')

      let state = islandStates.get(entry.pondId)
      let layoutChanged = false

      if (!state) {
        const root = new THREE.Group()
        root.name = `decor-island-${entry.pondId}`
        const propsGroup = new THREE.Group()
        const ringsGroup = new THREE.Group()
        ringsGroup.visible = false
        root.add(propsGroup, ringsGroup)
        group.add(root)

        const slots = computeIslandDecorSlots(entry.pondId, entry.placement, entry.dockTip, islands)
        const slotMap = new Map<string, SlotTransform>()
        for (const s of slots) slotMap.set(s.slotId, s)

        const builtRings = buildSlotRingVisuals(entry.pondId, slots, res)
        ringMatRegistry.set(entry.pondId, builtRings.disposables)
        for (const rv of builtRings.visuals) ringsGroup.add(rv.root)

        state = {
          pondId: entry.pondId,
          root,
          propsGroup,
          ringsGroup,
          layoutKey,
          slots,
          slotMap,
          mounted: new Map(),
          rings: builtRings.visuals,
          levelAccents: null,
          keptCount: entry.keptCount,
          hasActiveSources: entry.hasActiveSources,
          islandLevel: entry.islandLevel,
          hydrated: false,
          seed: entry.placement.seed,
        }
        islandStates.set(entry.pondId, state)
      } else if (state.layoutKey !== layoutKey) {
        layoutChanged = true
        state.layoutKey = layoutKey
        state.slots = computeIslandDecorSlots(entry.pondId, entry.placement, entry.dockTip, islands)
        state.slotMap.clear()
        for (const s of state.slots) state.slotMap.set(s.slotId, s)

        // 同步更新 8 格光环世界坐标
        for (let i = 0; i < state.rings.length && i < state.slots.length; i += 1) {
          const s = state.slots[i]
          const rv = state.rings[i]
          rv.root.position.set(s.worldPos.x, s.worldPos.y + 0.08, s.worldPos.z)
          rv.pickInfo.worldPos.copy(s.worldPos)
        }
        // 同步更新已挂载道具的位置
        for (const prop of state.mounted.values()) {
          const s = state.slotMap.get(prop.slotId)
          if (s) placePropTransform(prop.root, prop.itemId, prop.rotation, s)
        }
      }

      const prevKept = state.keptCount
      state.keptCount = entry.keptCount
      state.hasActiveSources = entry.hasActiveSources

      // 同步 8 格已摆放装饰
      const desiredBySlot = new Map<string, IslandDecorPlacement>()
      for (const dec of entry.decorations) {
        if (state.slotMap.has(dec.slotId)) {
          desiredBySlot.set(dec.slotId, dec)
        }
      }

      // 卸载已移除或被替换的装饰
      for (const [slotId, existing] of [...state.mounted.entries()]) {
        const next = desiredBySlot.get(slotId)
        if (!next || next.itemId !== existing.itemId || next.rotation !== existing.rotation) {
          disposeMountedProp(existing)
          state.mounted.delete(slotId)
        }
      }

      // 挂载新增/替换装饰，或更新渔业联动鱼获数量
      for (const [slotId, dec] of desiredBySlot.entries()) {
        const slot = state.slotMap.get(slotId)
        if (!slot) continue
        const existing = state.mounted.get(slotId)
        if (existing) {
          if (prevKept !== entry.keptCount && (existing.itemId === 'fish_basket' || existing.itemId === 'drying_rack')) {
            updateFishSlotsVisibility(existing, entry.keptCount)
          }
          continue
        }

        const phase = hashUnit(`${entry.pondId}:${slotId}:${dec.itemId}`, 29) * TAU
        const built = buildDecorProp(dec.itemId, dec.rotation, entry.keptCount, phase, res, mats)
        placePropTransform(built.root, dec.itemId, dec.rotation, slot)
        state.propsGroup.add(built.root)

        const shouldPop = state.hydrated
        if (shouldPop) {
          built.root.scale.setScalar(0.1)
        }

        state.mounted.set(slotId, {
          slotId,
          itemId: dec.itemId,
          rotation: dec.rotation,
          root: built.root,
          anim: built.anim,
          fishSlots: built.fishSlots,
          popElapsed: shouldPop ? 0 : POP_DURATION,
          popActive: shouldPop,
          localDisposables: built.localDisposables,
        })
      }

      // 同步岛屿等级自动成长装饰（Level 1 / 2 / 3）
      const needRebuildLevel =
        !state.levelAccents ||
        state.levelAccents.level !== entry.islandLevel ||
        layoutChanged
      if (needRebuildLevel) {
        const upgraded = state.hydrated && entry.islandLevel > state.islandLevel
        if (state.levelAccents) {
          state.levelAccents.root.parent?.remove(state.levelAccents.root)
        }
        state.levelAccents = buildLevelAccents(
          entry.islandLevel,
          entry.placement,
          entry.dockTip,
          islands,
          res,
          mats,
          upgraded,
        )
        state.root.add(state.levelAccents.root)
      }
      state.islandLevel = entry.islandLevel
      state.hydrated = true
    }

    // 清理已删除池塘对应的装饰状态
    for (const [pondId, state] of [...islandStates.entries()]) {
      if (!incomingIds.has(pondId)) {
        disposeIslandState(state)
        islandStates.delete(pondId)
      }
    }

    refreshRingVisibilityAndHits()
  }

  function setDecorateTarget(pondId: string | null, nextSelectedSlotId: string | null): void {
    decorateTargetPondId = pondId
    selectedSlotId = nextSelectedSlotId
    refreshRingVisibilityAndHits()
  }

  function update(time: number, dt: number, lanternIntensity: number): void {
    const safeDt = dt < 0 ? 0 : dt > 0.1 ? 0.1 : dt
    const nightBoost = Math.max(0.35, lanternIntensity)
    const nightFactor = Math.min(1, Math.max(0, (lanternIntensity - 0.5) / 3.2))

    // 统一驱动共享发光材质（零分配）
    res.lanternBulb.emissiveIntensity = 0.65 + nightBoost * 0.72
    res.beaconGlass.emissiveIntensity = 1.0 + nightBoost * 0.85
    res.lighthouseBeam.opacity = 0.1 + nightFactor * 0.34
    res.campfireGlow.opacity = 0.14 + nightFactor * 0.32 + Math.sin(time * 9.5) * 0.03
    res.flameOuter.opacity = 0.78 + nightFactor * 0.18
    res.crownMote.opacity = 0.48 + nightFactor * 0.42

    for (const state of islandStates.values()) {
      // 1. 道具弹性入场与专属生态动画
      for (const prop of state.mounted.values()) {
        if (prop.popActive) {
          prop.popElapsed += safeDt
          const p = prop.popElapsed / POP_DURATION
          if (p >= 1) {
            prop.popActive = false
            prop.root.scale.set(1, 1, 1)
          } else {
            const s = evalElasticPopScale(p)
            prop.root.scale.set(s, s * (1 + (s - 1) * 0.25), s)
          }
        }

        const anim = prop.anim
        if (!anim) continue

        switch (anim.kind) {
          case 'hammock': {
            anim.swayPivot.rotation.x = Math.sin(time * 1.45 + anim.phase) * 0.11
            break
          }
          case 'campfire': {
            const flameGain = 0.92 + nightFactor * 0.28
            for (let i = 0; i < anim.outerFlames.length; i += 1) {
              const f = anim.outerFlames[i]
              const ph = time * (9.2 + i * 2.1) + anim.phase + i * 1.7
              const hSc = (0.85 + Math.sin(ph) * 0.18 + Math.cos(ph * 1.7) * 0.08) * flameGain
              const wSc = 0.92 + Math.cos(ph * 1.3) * 0.1
              const base = i === 0 ? 1.0 : i === 1 ? 0.72 : 0.78
              f.scale.set(0.2 * base * wSc, 0.62 * base * hSc, 0.2 * base * wSc)
              f.position.y = 0.32 * base * hSc
              f.rotation.z = Math.sin(ph * 0.8) * 0.09
            }
            for (let i = 0; i < anim.innerFlames.length; i += 1) {
              const f = anim.innerFlames[i]
              const ph = time * (11.5 + i * 2.7) + anim.phase
              const hSc = (0.88 + Math.sin(ph) * 0.2) * flameGain
              f.scale.set(0.13, 0.44 * hSc, 0.13)
              f.position.y = 0.25 * hSc
            }
            for (let i = 0; i < anim.embers.length; i += 1) {
              const e = anim.embers[i]
              const cyc = (time * (0.55 + i * 0.08) + anim.phase + i * 0.21) % 1
              const ang = cyc * 5.2 + i * 1.9 + anim.phase
              const rad = 0.08 + cyc * 0.22
              e.position.set(Math.cos(ang) * rad, 0.28 + cyc * 1.05, Math.sin(ang) * rad)
              const esc = (1 - cyc) * 0.036 * flameGain
              e.scale.setScalar(esc < 0.004 ? 0.004 : esc)
            }
            const glowSc = 9.8 + Math.sin(time * 8.4 + anim.phase) * 0.9 + nightFactor * 2.4
            anim.glowDisc.scale.setScalar(glowSc)
            break
          }
          case 'string_lights': {
            for (let i = 0; i < anim.bottles.length; i += 1) {
              const b = anim.bottles[i]
              b.rotation.z = Math.sin(time * 2.1 + anim.phase + i * 0.85) * 0.12
              b.rotation.x = Math.cos(time * 1.6 + anim.phase + i * 0.6) * 0.06
            }
            break
          }
          case 'drying_rack': {
            for (let i = 0; i < anim.fishPivots.length; i += 1) {
              const p = anim.fishPivots[i]
              if (!p.visible) continue
              p.rotation.z = Math.sin(time * 1.85 + anim.phase + i * 0.92) * 0.14
              p.rotation.x = Math.cos(time * 1.35 + anim.phase + i * 0.7) * 0.07
            }
            break
          }
          case 'sonar_buoy': {
            const speedMul = state.hasActiveSources ? 2.15 : 0.65
            anim.radarPivot.rotation.y += safeDt * 1.35 * speedMul
            anim.pulseClock += safeDt * 0.42 * speedMul
            for (let i = 0; i < anim.rings.length; i += 1) {
              const u = (anim.pulseClock + i * 0.5) % 1
              const sc = 0.52 + u * (state.hasActiveSources ? 2.45 : 1.55)
              anim.rings[i].scale.set(sc, 1, sc)
              const peakOpacity = state.hasActiveSources ? 0.68 : 0.28
              anim.ringMats[i].opacity = (1 - u) * (1 - u) * peakOpacity
            }
            break
          }
          case 'floating_pier': {
            anim.floatGroup.position.y = anim.baseY + Math.sin(time * 1.65 + anim.phase) * 0.032
            anim.floatGroup.rotation.x = Math.cos(time * 1.2 + anim.phase) * 0.015
            anim.lanternPivot.rotation.z = Math.sin(time * 2.3 + anim.phase) * 0.1
            break
          }
          case 'lighthouse': {
            anim.beamPivot.rotation.y = time * 0.68 + anim.phase
            break
          }
          case 'pearl_fountain': {
            anim.pearlMesh.position.y = 0.42 + Math.sin(time * 2.2 + anim.phase) * 0.035
            anim.pearlMesh.rotation.y = time * 0.75 + anim.phase
            for (let i = 0; i < anim.droplets.length; i += 1) {
              const d = anim.droplets[i]
              const u = (time * d.speed + d.offset) % 1
              const r = 0.1 + u * d.radius
              const y = 0.44 + 4 * u * (1 - u) * d.peak - u * 0.25
              d.mesh.position.set(Math.cos(d.angle) * r, y, Math.sin(d.angle) * r)
              const sc = 0.026 + Math.sin(u * Math.PI) * 0.024
              d.mesh.scale.setScalar(sc)
            }
            break
          }
          case 'kingfish_statue': {
            anim.haloMesh.rotation.z = time * 0.85 + anim.phase
            anim.haloMesh.rotation.y = Math.sin(time * 1.1 + anim.phase) * 0.28
            const haloSc = 0.72 + Math.sin(time * 2.6 + anim.phase) * 0.045
            anim.haloMesh.scale.set(haloSc, haloSc, 0.16)
            anim.fishGroup.position.y = 1.16 + Math.sin(time * 1.9 + anim.phase) * 0.03
            break
          }
        }
      }

      // 2. 岛屿等级自动成长装饰动画
      const lvl = state.levelAccents
      if (lvl) {
        if (lvl.popActive) {
          lvl.popElapsed += safeDt
          const p = lvl.popElapsed / POP_DURATION
          if (p >= 1) {
            lvl.popActive = false
            lvl.root.scale.set(1, 1, 1)
          } else {
            lvl.root.scale.setScalar(evalElasticPopScale(p))
          }
        }
        if (lvl.dockLanternPivot) {
          lvl.dockLanternPivot.rotation.z = Math.sin(time * 2.2 + state.seed * 6) * 0.1
        }
        for (let i = 0; i < lvl.pennants.length; i += 1) {
          lvl.pennants[i].rotation.x = Math.sin(time * 3.4 + i * 0.65 + state.seed * 5) * 0.22
        }
        for (let i = 0; i < lvl.crownMotes.length; i += 1) {
          const m = lvl.crownMotes[i]
          const base = lvl.moteBasePos[i]
          const ph = time * 1.3 + i * 0.9 + state.seed * 4
          m.position.set(
            base[0] + Math.cos(ph) * 0.22,
            base[1] + Math.sin(ph * 1.4) * 0.24,
            base[2] + Math.sin(ph) * 0.22,
          )
          const pulse = 0.042 + (0.5 + 0.5 * Math.sin(ph * 2.2)) * 0.045
          m.scale.setScalar(pulse)
        }
      }

      // 3. 装饰模式 8 格脉冲光环动画
      if (state.ringsGroup.visible) {
        for (let i = 0; i < state.rings.length; i += 1) {
          const rv = state.rings[i]
          const isSelected = selectedSlotId === rv.slotId
          const pulse = 0.5 + 0.5 * Math.sin(time * (isSelected ? 5.2 : 2.8) + i * 0.65)
          if (isSelected) {
            const sc = 1.08 + pulse * 0.14
            rv.outerRing.scale.set(sc, 1, sc)
            rv.outerMat.opacity = 0.72 + pulse * 0.26
            const inSc = 0.92 + (1 - pulse) * 0.22
            rv.innerRing.scale.set(inSc, 1, inSc)
            rv.innerRing.rotation.y = time * 1.6
            rv.innerMat.opacity = 0.68 + pulse * 0.28
          } else {
            const sc = 0.96 + pulse * 0.08
            rv.outerRing.scale.set(sc, 1, sc)
            rv.outerMat.opacity = 0.42 + pulse * 0.28
            rv.innerRing.scale.set(1, 1, 1)
            rv.innerMat.opacity = 0.28 + pulse * 0.22
          }
        }
      }
    }
  }

  function getSlotHitMeshes(): THREE.Mesh[] {
    return activeHitMeshes
  }

  function resolveSlotHit(obj: THREE.Object3D): DecorSlotPickInfo | null {
    let cur: THREE.Object3D | null = obj
    while (cur) {
      const info = cur.userData?.decorSlot as DecorSlotPickInfo | undefined
      if (info) {
        return {
          pondId: info.pondId,
          slotId: info.slotId,
          worldPos: info.worldPos.clone(),
        }
      }
      cur = cur.parent
    }
    return null
  }

  function dispose(): void {
    for (const state of islandStates.values()) {
      disposeIslandState(state)
    }
    islandStates.clear()
    ringMatRegistry.clear()
    activeHitMeshes.length = 0
    res.dispose()
  }

  return {
    group,
    sync,
    setDecorateTarget,
    update,
    getSlotHitMeshes,
    resolveSlotHit,
    dispose,
  }
}
