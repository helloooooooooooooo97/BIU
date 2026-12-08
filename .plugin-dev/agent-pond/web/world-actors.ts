/**
 * BIU 环球钓场 · 3D 生态与动态角色系统：
 * - 可 WASD/方向键驾驶（含第一视角船舵支持、自动环礁巡航与海岸平滑避障）的流线 V 型船首热带快艇
 * - 中国六大钓场专属 3D 区域鱼群与标志性生灵彩蛋：
 *   西沙玻璃海（蓝倒吊/金蝴蝶鱼/小丑鱼 + 滑翔蝠鲼）、九寨沟（高原裸鲤 + 翡翠虹鳟）、
 *   武汉长江（武昌鱼/长江大青鱼 + 跃水微笑江豚）、杭州断桥（西湖锦鲤/宋嫂鳜鱼 + 成双8字鸳鸯）、
 *   陕晋黄河（长须黄河大鲶鱼/金鳞红尾鲤 + 鲤鱼跃龙门飞跃）、赛里木湖（高白鲑/天山金鳟 + 优雅白天鹅）
 * - 码头交互式钓竿浮标/钓线/水波涟漪/跃水鱼弧/鱼王金环
 * - 3D 水花粒子爆发池（支持普通清澈水花与传说金色水花）
 * - 高空盘旋展翅海鸥群与《风之杖》风格半透明海风丝带
 */
import * as THREE from 'three'
import { hashUnit, type FisheryKey, type IslandPlacement } from './atoll-layout'
import { sampleTerrainHeight } from './ocean-terrain'
import type { AtollMaterialLibrary } from './pbr-textures'
import { createBiuBlobCharacter, updateBiuBlobBlink } from './world-biu-blob'

export type { FisheryKey }

export interface BoatActor {
  group: THREE.Group
  x: number
  z: number
  heading: number
  speed: number
  isManual: boolean
  /** 当前平滑横滚倾角（弧度，右转正、左转负，供第一视角镜头跟随微倾） */
  readonly roll: number
  /** 当前平滑纵倾角（弧度，加速抬头与海浪纵摇） */
  readonly pitch: number
  /** 切换第一视角船舵模式（保持船首甲板、挡风玻璃、舵盘与船长小 Biu 优雅入镜且不遮挡镜头） */
  setFirstPersonMode: (enabled: boolean) => void
  /** 按钓场切换船只涂装与上层建筑（如武汉专属双层白绿复古长江小轮渡） */
  setStyle: (fisheryKey?: FisheryKey) => void
  update: (
    time: number,
    dt: number,
    input: { forward: number; turn: number },
    islands: readonly IslandPlacement[],
  ) => void
}

export interface BobberFishSpec {
  path: string
  rarity: string
  index: number
  /** 归属钓手标识（用于按钓手分组排布浮漂） */
  anglerKey?: string
  /** 归属钓手实时竿尖世界坐标（直接引用 Vector3，每帧自动跟随竿尖摆动） */
  anchorPos?: THREE.Vector3
  /** 归属钓手面向海面的单位方向向量 */
  outDirX?: number
  outDirZ?: number
  /** 归属钓手默认落水中心 */
  castCenterX?: number
  castCenterZ?: number
  /** 归属 Agent 主题色（浮漂上半球与水波环跟随该 Agent 颜色） */
  color?: string
}

export interface BobberSyncEntry {
  pondId: string
  dockTip: THREE.Vector3
  fishList: BobberFishSpec[]
  isActive: boolean
}

export interface LagoonLifeSystem {
  group: THREE.Group
  spawnSplash: (x: number, z: number, scale?: number, gold?: boolean) => void
  syncBobbers: (entries: readonly BobberSyncEntry[]) => void
  update: (time: number, dt: number) => void
  dispose: () => void
}

const TAU = Math.PI * 2

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function wrapAngle(a: number): number {
  let r = a
  while (r > Math.PI) r -= TAU
  while (r < -Math.PI) r += TAU
  return r
}

// ============================================================================
// 1. 流线 V 型船首 3D 热带游艇 (createBoatActor)
// ============================================================================

interface HullStation {
  z: number
  beam: number
  keelY: number
  chineY: number
  sheerY: number
}

const HULL_STATIONS: readonly HullStation[] = [
  { z: -1.14, beam: 0.44, keelY: -0.18, chineY: -0.07, sheerY: 0.25 },
  { z: -0.82, beam: 0.51, keelY: -0.20, chineY: -0.08, sheerY: 0.24 },
  { z: -0.42, beam: 0.56, keelY: -0.21, chineY: -0.08, sheerY: 0.23 },
  { z: 0.02, beam: 0.57, keelY: -0.20, chineY: -0.07, sheerY: 0.24 },
  { z: 0.44, beam: 0.51, keelY: -0.17, chineY: -0.04, sheerY: 0.27 },
  { z: 0.82, beam: 0.37, keelY: -0.11, chineY: 0.02, sheerY: 0.32 },
  { z: 1.12, beam: 0.19, keelY: -0.02, chineY: 0.10, sheerY: 0.36 },
  { z: 1.36, beam: 0.02, keelY: 0.14, chineY: 0.24, sheerY: 0.39 },
]

/** 构建内外双壁光滑放样 V 型快艇船体（+Z 为船首，-Z 为船尾） */
function createSculptedHullGeometry(): THREE.BufferGeometry {
  const ringPts = 7
  const n = HULL_STATIONS.length
  const positions: number[] = []
  const uvs: number[] = []
  const indices: number[] = []

  const pushStationRing = (st: HullStation, inset: number, uCoord: number) => {
    const b = Math.max(0.01, st.beam - inset)
    const cx = b * 0.78
    const ky = st.keelY + inset * 0.85
    const cy = st.chineY + inset * 0.65
    const sy = st.sheerY - inset * 0.15
    const my = (sy + cy) * 0.52
    const mx = b * 0.94
    const pts: Array<[number, number]> = [
      [-b, sy],
      [-mx, my],
      [-cx, cy],
      [0, ky],
      [cx, cy],
      [mx, my],
      [b, sy],
    ]
    for (let j = 0; j < ringPts; j += 1) {
      positions.push(pts[j][0], pts[j][1], st.z)
      uvs.push(uCoord, j / (ringPts - 1))
    }
  }

  // 外壳顶点 (0 .. n*ringPts - 1)
  for (let i = 0; i < n; i += 1) {
    pushStationRing(HULL_STATIONS[i], 0, i / (n - 1))
  }
  const innerOffset = n * ringPts
  // 内壳顶点，防止俯视角度看到背面穿帮
  for (let i = 0; i < n; i += 1) {
    pushStationRing(HULL_STATIONS[i], 0.045, i / (n - 1))
  }

  for (let i = 0; i < n - 1; i += 1) {
    for (let j = 0; j < ringPts - 1; j += 1) {
      // 外壁朝外法线
      const a = i * ringPts + j
      const b = a + 1
      const c = (i + 1) * ringPts + j
      const d = c + 1
      indices.push(a, b, c, b, d, c)

      // 内壁朝内法线
      const ia = innerOffset + a
      const ib = innerOffset + b
      const ic = innerOffset + c
      const id = innerOffset + d
      indices.push(ia, ic, ib, ib, ic, id)
    }
  }

  // 船尾方艉封板（外朝 -Z，内朝 +Z）
  const stern = HULL_STATIONS[0]
  const sternCenterOut = positions.length / 3
  positions.push(0, 0.12, stern.z)
  uvs.push(0, 0.5)
  const sternCenterIn = positions.length / 3
  positions.push(0, 0.12, stern.z + 0.04)
  uvs.push(0, 0.5)
  for (let j = 0; j < ringPts - 1; j += 1) {
    indices.push(sternCenterOut, j + 1, j)
    indices.push(sternCenterIn, innerOffset + j, innerOffset + j + 1)
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geo.setIndex(indices)
  geo.computeVertexNormals()
  return geo
}

/** 构造平滑弧形甲板平面形状（XY -> 旋转至 XZ） */
function createDeckShape(inset: number, zMin: number, zMax: number): THREE.Shape {
  const pts: Array<[number, number]> = []
  for (const st of HULL_STATIONS) {
    if (st.z < zMin - 0.01 || st.z > zMax + 0.01) continue
    pts.push([Math.max(0.01, st.beam - inset), st.z])
  }
  const shape = new THREE.Shape()
  if (pts.length < 2) return shape
  shape.moveTo(-pts[0][0], pts[0][1])
  for (let i = 1; i < pts.length; i += 1) {
    shape.lineTo(-pts[i][0], pts[i][1])
  }
  for (let i = pts.length - 1; i >= 0; i -= 1) {
    shape.lineTo(pts[i][0], pts[i][1])
  }
  shape.closePath()
  return shape
}

export function createBoatActor(
  mats: AtollMaterialLibrary,
  startX: number,
  startZ: number,
  initialFisheryKey?: FisheryKey,
): BoatActor {
  const group = new THREE.Group()
  group.name = 'atoll-motorboat'

  // 倾斜与浮沉子节点，将位置/航向与横滚/纵倾解耦
  const body = new THREE.Group()
  group.add(body)

  // 默认热带快艇外壳/部件组 vs 武汉专属双层复古长江小轮渡上层建筑组
  const speedboatGroup = new THREE.Group()
  body.add(speedboatGroup)
  const wuhanFerryGroup = new THREE.Group()
  wuhanFerryGroup.visible = false
  body.add(wuhanFerryGroup)

  // 1. 光滑放样奶油白 V 型船体
  const hullGeo = createSculptedHullGeometry()
  const hullMesh = new THREE.Mesh(hullGeo, mats.boatHull)
  hullMesh.castShadow = true
  hullMesh.receiveShadow = true
  body.add(hullMesh)

  // 2. 薄荷青船舷护条（沿完整流线舷弧环绕）
  const rimPoints: THREE.Vector3[] = []
  for (let i = 0; i < HULL_STATIONS.length; i += 1) {
    const st = HULL_STATIONS[i]
    rimPoints.push(new THREE.Vector3(-st.beam, st.sheerY, st.z))
  }
  for (let i = HULL_STATIONS.length - 2; i >= 0; i -= 1) {
    const st = HULL_STATIONS[i]
    rimPoints.push(new THREE.Vector3(st.beam, st.sheerY, st.z))
  }
  const rimCurve = new THREE.CatmullRomCurve3(rimPoints, true, 'catmullrom', 0.35)
  const rimMesh = new THREE.Mesh(new THREE.TubeGeometry(rimCurve, 44, 0.042, 8, true), mats.boatTrim)
  rimMesh.castShadow = true
  rimMesh.receiveShadow = true
  speedboatGroup.add(rimMesh)

  // 3. 薄荷青前甲板盖 + 暖柚木驾驶舱地板与长椅
  const foredeckShape = createDeckShape(0.03, 0.44, 1.36)
  const foredeckGeo = new THREE.ExtrudeGeometry(foredeckShape, {
    depth: 0.045,
    bevelEnabled: true,
    bevelThickness: 0.012,
    bevelSize: 0.012,
    bevelSegments: 2,
  })
  foredeckGeo.rotateX(Math.PI / 2)
  const foredeck = new THREE.Mesh(foredeckGeo, mats.boatTrim)
  foredeck.position.y = 0.23
  foredeck.rotation.x = -0.11
  foredeck.castShadow = true
  foredeck.receiveShadow = true
  speedboatGroup.add(foredeck)

  const floorShape = createDeckShape(0.11, -1.14, 0.44)
  const floorGeo = new THREE.ExtrudeGeometry(floorShape, { depth: 0.035, bevelEnabled: false })
  floorGeo.rotateX(Math.PI / 2)
  const deckFloor = new THREE.Mesh(floorGeo, mats.wood)
  deckFloor.position.y = 0.05
  deckFloor.receiveShadow = true
  body.add(deckFloor)

  // 船员柚木长凳 + 驾驶台 + 方向盘
  const benchSpecs: Array<[number, number, number, number]> = [
    [0.86, 0.06, 0.24, -0.78],
    [0.92, 0.06, 0.25, -0.18],
  ]
  for (const [w, h, d, zPos] of benchSpecs) {
    const bench = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mats.wood)
    bench.position.set(0, 0.19, zPos)
    bench.castShadow = true
    bench.receiveShadow = true
    speedboatGroup.add(bench)
  }

  // ⛴️ 武汉专属：经典双层白绿复古「长江小轮渡」上层建筑（奶白客舱 + 复古江绿舷带 + 红线吃水饰条 + 暖金客舱窗 + 顶层观景围栏 + 复古小烟囱）
  const ferryGreenMat = new THREE.MeshStandardMaterial({
    color: '#1b6d52',
    roughness: 0.44,
    metalness: 0.18,
  })
  const ferryCreamMat = new THREE.MeshStandardMaterial({
    color: '#f8f5ec',
    roughness: 0.48,
    metalness: 0.06,
  })
  const ferryRedMat = new THREE.MeshStandardMaterial({
    color: '#c9382e',
    roughness: 0.48,
    metalness: 0.12,
  })
  const ferryRim = new THREE.Mesh(new THREE.TubeGeometry(rimCurve, 44, 0.048, 8, true), ferryGreenMat)
  ferryRim.castShadow = true
  wuhanFerryGroup.add(ferryRim)

  const ferryDeckMain = new THREE.Mesh(new THREE.BoxGeometry(1.14, 0.1, 2.25), ferryCreamMat)
  ferryDeckMain.position.set(0, 0.26, -0.06)
  ferryDeckMain.castShadow = true
  wuhanFerryGroup.add(ferryDeckMain)
  const ferryBand = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.08, 2.18), ferryRedMat)
  ferryBand.position.set(0, 0.2, -0.06)
  wuhanFerryGroup.add(ferryBand)

  // 一层客舱与暖光全景长窗
  const ferryLowerCabin = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.42, 1.56), ferryCreamMat)
  ferryLowerCabin.position.set(0, 0.52, -0.22)
  ferryLowerCabin.castShadow = true
  wuhanFerryGroup.add(ferryLowerCabin)
  const ferryLowerTrim = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.1, 1.58), ferryGreenMat)
  ferryLowerTrim.position.set(0, 0.36, -0.22)
  wuhanFerryGroup.add(ferryLowerTrim)
  const ferryLowerWin = new THREE.Mesh(new THREE.BoxGeometry(1.01, 0.17, 1.32), mats.lanternGlow)
  ferryLowerWin.position.set(0, 0.56, -0.22)
  wuhanFerryGroup.add(ferryLowerWin)

  // 二层观景甲板顶棚、复古白色护栏与小驾驶室（保留正前方通透，确保第一视角视野开阔！）
  const ferryUpperDeck = new THREE.Mesh(new THREE.BoxGeometry(1.06, 0.07, 1.72), ferryCreamMat)
  ferryUpperDeck.position.set(0, 0.75, -0.18)
  ferryUpperDeck.castShadow = true
  wuhanFerryGroup.add(ferryUpperDeck)
  for (const side of [-1, 1]) {
    const railTop = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.035, 1.66), ferryCreamMat)
    railTop.position.set(side * 0.5, 0.94, -0.18)
    wuhanFerryGroup.add(railTop)
    for (let r = -0.82; r <= 0.55; r += 0.34) {
      const stanchion = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.2, 5), ferryCreamMat)
      stanchion.position.set(side * 0.5, 0.85, r)
      wuhanFerryGroup.add(stanchion)
    }
  }
  // 船尾复古轮渡小红绿烟囱 + 顶部观景遮阳棚
  const ferryCanopy = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.06, 0.98), ferryGreenMat)
  ferryCanopy.position.set(0, 1.18, -0.56)
  ferryCanopy.castShadow = true
  wuhanFerryGroup.add(ferryCanopy)
  for (const [px, pz] of [
    [-0.4, -0.96],
    [0.4, -0.96],
    [-0.4, -0.14],
    [0.4, -0.14],
  ]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.42, 6), ferryCreamMat)
    post.position.set(px, 0.96, pz)
    wuhanFerryGroup.add(post)
  }
  const ferryFunnel = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 0.44, 10), ferryRedMat)
  ferryFunnel.position.set(0, 1.38, -0.78)
  ferryFunnel.castShadow = true
  wuhanFerryGroup.add(ferryFunnel)
  const ferryFunnelRing = new THREE.Mesh(new THREE.CylinderGeometry(0.084, 0.084, 0.1, 10), mats.darkWood)
  ferryFunnelRing.position.set(0, 1.56, -0.78)
  wuhanFerryGroup.add(ferryFunnelRing)

  const consoleBox = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.26, 0.24), mats.boatHull)
  consoleBox.position.set(0, 0.20, 0.24)
  consoleBox.castShadow = true
  body.add(consoleBox)

  // 驾驶台顶部微型黄铜航海罗盘（第一视角俯视极具氛围感）
  const compassBezelMat = new THREE.MeshStandardMaterial({
    color: '#d4a64a',
    roughness: 0.28,
    metalness: 0.72,
  })
  const compassDialMat = new THREE.MeshStandardMaterial({
    color: '#0e293b',
    emissive: '#14b8a6',
    emissiveIntensity: 0.35,
    roughness: 0.2,
  })
  const compassBezel = new THREE.Mesh(new THREE.CylinderGeometry(0.064, 0.072, 0.032, 14), compassBezelMat)
  compassBezel.position.set(0, 0.34, 0.25)
  body.add(compassBezel)
  const compassDial = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.052, 0.036, 14), compassDialMat)
  compassDial.position.set(0, 0.342, 0.25)
  body.add(compassDial)

  // 可随舵转向旋转的木质方向盘组（含轮辐与轮毂）
  const wheelPivot = new THREE.Group()
  wheelPivot.position.set(0, 0.35, 0.11)
  wheelPivot.rotation.x = 0.45
  body.add(wheelPivot)

  const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.105, 0.017, 8, 20), mats.darkWood)
  wheelPivot.add(wheel)
  const wheelHub = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.036, 10), compassBezelMat)
  wheelHub.rotation.x = Math.PI / 2
  wheelPivot.add(wheelHub)
  const spokeGeo = new THREE.CylinderGeometry(0.008, 0.008, 0.20, 6)
  const spokeA = new THREE.Mesh(spokeGeo, mats.wood)
  wheelPivot.add(spokeA)
  const spokeB = new THREE.Mesh(spokeGeo, mats.wood)
  spokeB.rotation.z = Math.PI / 2
  wheelPivot.add(spokeB)

  // 迷你发光薄荷青「船长小 Biu」坐镇驾驶台后方面朝船首领航
  const captainBlob = createBiuBlobCharacter({
    color: '#26d09c',
    hat: 'captain',
    mats,
    scale: 0.68,
    seed: 7,
  })
  captainBlob.root.position.set(0, 0.22, -0.19)
  body.add(captainBlob.root)

  // 船首暖光小航灯
  const bowLamp = new THREE.Mesh(new THREE.SphereGeometry(0.052, 10, 8), mats.lanternGlow)
  bowLamp.position.set(0, 0.37, 1.02)
  body.add(bowLamp)

  // 4. 弧形亚克力透明挡风玻璃
  const glassMat = new THREE.MeshStandardMaterial({
    color: '#c8f5ff',
    roughness: 0.08,
    metalness: 0.15,
    transparent: true,
    opacity: 0.44,
    side: THREE.DoubleSide,
  })
  const windshield = new THREE.Mesh(
    new THREE.CylinderGeometry(0.46, 0.50, 0.24, 18, 1, true, -Math.PI * 0.42, Math.PI * 0.84),
    glassMat,
  )
  windshield.position.set(0, 0.38, 0.18)
  windshield.rotation.x = -0.22
  speedboatGroup.add(windshield)

  const shieldRim = new THREE.Mesh(
    new THREE.TorusGeometry(0.46, 0.016, 6, 20, Math.PI * 0.84),
    mats.boatTrim,
  )
  shieldRim.position.set(0, 0.49, 0.15)
  shieldRim.rotation.x = Math.PI / 2 - 0.22
  shieldRim.rotation.z = Math.PI * 0.08
  speedboatGroup.add(shieldRim)

  // 5. 船尾薄荷绿舷外挂机与高速旋转螺旋桨
  const outboardPivot = new THREE.Group()
  outboardPivot.position.set(0, 0.21, -1.17)
  speedboatGroup.add(outboardPivot)

  const cowling = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.26, 0.30), mats.boatTrim)
  cowling.position.set(0, 0.15, -0.05)
  cowling.castShadow = true
  outboardPivot.add(cowling)

  const cowlCap = new THREE.Mesh(new THREE.BoxGeometry(0.20, 0.06, 0.25), mats.boatHull)
  cowlCap.position.set(0, 0.29, -0.05)
  outboardPivot.add(cowlCap)

  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.045, 0.42, 8), mats.darkWood)
  shaft.position.set(0, -0.14, -0.05)
  outboardPivot.add(shaft)

  const propGroup = new THREE.Group()
  propGroup.position.set(0, -0.32, -0.12)
  outboardPivot.add(propGroup)

  const propMat = new THREE.MeshStandardMaterial({ color: '#e8c468', roughness: 0.3, metalness: 0.7 })
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.022, 0.09, 8), propMat)
  hub.rotation.x = Math.PI / 2
  propGroup.add(hub)
  for (let b = 0; b < 3; b += 1) {
    const blade = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.13, 0.012), propMat)
    const ang = (b * TAU) / 3
    blade.position.set(Math.cos(ang) * 0.065, Math.sin(ang) * 0.065, 0)
    blade.rotation.z = ang + 0.35
    blade.rotation.y = 0.42
    propGroup.add(blade)
  }

  // 6. 船首飘动珊瑚红三角旗
  const flagStaff = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.018, 0.62, 6), mats.wood)
  flagStaff.position.set(0, 0.64, 1.18)
  body.add(flagStaff)

  const flagGeo = new THREE.PlaneGeometry(0.46, 0.21, 6, 1)
  const flagPosAttr = flagGeo.getAttribute('position') as THREE.BufferAttribute
  const flagBaseX = new Float32Array(flagPosAttr.count)
  const flagBaseY = new Float32Array(flagPosAttr.count)
  for (let i = 0; i < flagPosAttr.count; i += 1) {
    const px = flagPosAttr.getX(i) + 0.23 // 0 (旗杆) -> 0.46 (旗尖)
    const u = px / 0.46
    const py = flagPosAttr.getY(i) * (1 - u * 0.88) // 渐收三角燕尾旗
    flagPosAttr.setXYZ(i, 0, py, -px) // 沿 -Z 迎风飘扬
    flagBaseX[i] = px
    flagBaseY[i] = py
  }
  flagGeo.computeVertexNormals()
  const flagMat = new THREE.MeshStandardMaterial({
    color: '#ff5d52',
    roughness: 0.55,
    metalness: 0.04,
    side: THREE.DoubleSide,
  })
  const pennant = new THREE.Mesh(flagGeo, flagMat)
  pennant.position.set(0, 0.84, 1.17)
  pennant.castShadow = true
  body.add(pennant)

  let x = startX
  let z = startZ
  let heading = 0.6
  let speed = 0
  let isManual = false
  let firstPersonMode = false
  let isWuhanFerry = initialFisheryKey === 'wuhan'
  let fpBlend = 0
  let idleTimer = 5.0
  let smoothTurn = 0
  let smoothPitch = 0
  let currentRoll = 0
  let currentPitch = 0

  const applyBoatStyle = (fisheryKey?: FisheryKey) => {
    isWuhanFerry = fisheryKey === 'wuhan'
    speedboatGroup.visible = !isWuhanFerry
    wuhanFerryGroup.visible = isWuhanFerry
  }
  applyBoatStyle(initialFisheryKey)

  group.position.set(x, 0, z)
  group.rotation.y = heading

  const actor: BoatActor = {
    group,
    get x() {
      return x
    },
    set x(v: number) {
      x = v
    },
    get z() {
      return z
    },
    set z(v: number) {
      z = v
    },
    get heading() {
      return heading
    },
    set heading(v: number) {
      heading = v
    },
    get speed() {
      return speed
    },
    set speed(v: number) {
      speed = v
    },
    get isManual() {
      return isManual
    },
    set isManual(v: boolean) {
      isManual = v
    },
    get roll() {
      return currentRoll
    },
    get pitch() {
      return currentPitch
    },
    setFirstPersonMode(enabled: boolean) {
      if (firstPersonMode === enabled) return
      firstPersonMode = enabled
      if (enabled) {
        // 进入第一视角船舵时立即接管手动驾驶，避免巡航抢方向盘
        idleTimer = 0
        isManual = true
      }
    },
    setStyle(fisheryKey?: FisheryKey) {
      applyBoatStyle(fisheryKey)
    },
    update(time, dt, input, islands) {
      const step = clamp(dt, 0.001, 0.05)
      const fwdIn = clamp(input.forward, -1, 1)
      const turnIn = clamp(input.turn, -1, 1)
      const hasInput = Math.abs(fwdIn) > 0.01 || Math.abs(turnIn) > 0.01

      let activeTurn = 0

      if (hasInput) {
        idleTimer = 0
        isManual = true
        const targetSpeed = fwdIn >= 0 ? fwdIn * 7.2 : fwdIn * 3.1
        // 反向制动时给更利落的减速度，油门响应干脆跟手
        const isBraking = fwdIn !== 0 && Math.sign(fwdIn) !== Math.sign(speed) && Math.abs(speed) > 0.25
        const accelRate = isBraking ? 6.2 : Math.abs(fwdIn) > 0.01 ? 4.4 : 2.3
        speed += (targetSpeed - speed) * (1 - Math.exp(-accelRate * step))
        // 前进/静止时 A/Left (turnIn=-1) 增加 heading 左转，D/Right (turnIn=+1) 减小 heading 右转；倒船反打
        const steerSign = speed < -0.35 ? -1 : 1
        const steerAuthority = 0.68 + 0.32 * Math.min(1, Math.abs(speed) / 3.0)
        heading = wrapAngle(heading - turnIn * steerSign * 2.35 * steerAuthority * step)
        activeTurn = turnIn
      } else {
        idleTimer += step
        if (firstPersonMode || idleTimer <= 4.5) {
          // 第一视角停船观景时保持手动待命，不会突然切回自动巡航抢走控制权
          isManual = true
          speed *= Math.exp(-2.4 * step)
          if (Math.abs(speed) < 0.015) speed = 0
        } else {
          // 超过 4.5s 无操作（且非第一视角）：切换为环绕环礁的优美 8 字自动巡航
          isManual = false
          let cx = 0
          let cz = 0
          let span = 14.5
          if (islands.length > 0) {
            let maxR = 0
            for (const isl of islands) {
              cx += isl.x
              cz += isl.z
            }
            cx /= islands.length
            cz /= islands.length
            for (const isl of islands) {
              const d = Math.hypot(isl.x - cx, isl.z - cz) + isl.radius
              if (d > maxR) maxR = d
            }
            span = clamp(maxR * 0.72, 12.5, 24)
          }

          const phase = time * 0.145
          const goalX = cx + Math.sin(phase) * span * 1.12
          const goalZ = cz + Math.sin(phase * 2) * span * 0.58 + Math.cos(phase) * span * 0.32
          const desired = Math.atan2(goalX - x, goalZ - z)
          const diff = wrapAngle(desired - heading)
          const autoTurn = clamp(-diff * 1.35, -1, 1)
          heading = wrapAngle(heading + clamp(diff, -1.65 * step, 1.65 * step))
          const cruiseSpeed = 2.65 + 0.55 * Math.cos(phase * 1.5)
          speed += (cruiseSpeed - speed) * (1 - Math.exp(-1.8 * step))
          activeTurn = autoTurn
        }
      }

      // 海岸浅滩平滑避障：当 terrainHeight > -0.35 时沿梯度顺滑滑离沙滩
      const sinH = Math.sin(heading)
      const cosH = Math.cos(heading)
      const probeDist = 1.65 + Math.abs(speed) * 0.28
      const px = x + sinH * probeDist
      const pz = z + cosH * probeDist
      const hNow = sampleTerrainHeight(x, z, islands)
      const hAhead = sampleTerrainHeight(px, pz, islands)

      if (hAhead > -0.35 || hNow > -0.35) {
        const eps = 0.5
        const sx = hNow > -0.35 ? x : px
        const sz = hNow > -0.35 ? z : pz
        const gx =
          (sampleTerrainHeight(sx + eps, sz, islands) -
            sampleTerrainHeight(sx - eps, sz, islands)) /
          (2 * eps)
        const gz =
          (sampleTerrainHeight(sx, sz + eps, islands) -
            sampleTerrainHeight(sx, sz - eps, islands)) /
          (2 * eps)
        const gLen = Math.hypot(gx, gz)
        if (gLen > 1e-4) {
          const awayX = -gx / gLen
          const awayZ = -gz / gLen
          const awayAngle = Math.atan2(awayX, awayZ)
          const avoidDiff = wrapAngle(awayAngle - heading)
          const urgency = clamp(((Math.max(hNow, hAhead) + 0.35) / 0.55), 0.25, 1.0)
          heading = wrapAngle(heading + avoidDiff * Math.min(1, (2.6 + urgency * 2.4) * step))
          activeTurn = clamp(activeTurn - Math.sign(avoidDiff) * urgency * 0.6, -1, 1)
          if (hNow > -0.35) {
            const push = (hNow + 0.38) * 3.8 * step
            x += awayX * push
            z += awayZ * push
            if (sinH * awayX + cosH * awayZ < 0) {
              speed *= Math.exp(-4.5 * step)
            }
          }
        }
      }

      // 推进位置与柔和大海边界约束
      x += Math.sin(heading) * speed * step
      z += Math.cos(heading) * speed * step
      const distFromOrigin = Math.hypot(x, z)
      if (distFromOrigin > 66) {
        const inward = Math.atan2(-x, -z)
        heading = wrapAngle(heading + wrapAngle(inward - heading) * Math.min(1, 2.2 * step))
        const pull = (distFromOrigin - 66) * 0.45 * step
        x -= (x / distFromOrigin) * pull
        z -= (z / distFromOrigin) * pull
      }

      // 物理浮沉、转弯内倾横滚、加速抬头与部件动画
      const blend = 1 - Math.exp(-8.2 * step)
      smoothTurn += (activeTurn - smoothTurn) * blend
      const speedRatio = clamp(Math.abs(speed) / 6.2, 0, 1)
      const targetPitch = -clamp(speed, -1.8, 7.2) * 0.022
      smoothPitch += (targetPitch - smoothPitch) * blend

      const bobY =
        0.03 +
        Math.sin(time * 2.15 + x * 0.17 + z * 0.13) * 0.052 +
        Math.cos(time * 1.45 - z * 0.21) * 0.028
      const wavePitch = Math.sin(time * 1.75 + x * 0.12) * 0.024
      const waveRoll = Math.cos(time * 2.05 + z * 0.15) * 0.03

      currentPitch = smoothPitch + wavePitch
      currentRoll = smoothTurn * (0.11 + 0.18 * speedRatio) + waveRoll

      group.position.set(x, bobY, z)
      group.rotation.y = heading
      body.rotation.x = currentPitch
      body.rotation.z = currentRoll

      // 方向盘、舷外挂机与螺旋桨联动
      wheelPivot.rotation.z = smoothTurn * 0.85
      outboardPivot.rotation.y = smoothTurn * 0.42
      propGroup.rotation.z += (3.5 + Math.abs(speed) * 7.2) * step

      // 第一视角船舵视野微调：平滑让船长小 Biu 略微前坐矮身、玻璃更通透，
      // 船首甲板/护栏/舵盘与戴船长帽的小 Biu 优雅落于画面下方，绝不遮挡海面视野
      const fpTarget = firstPersonMode ? 1 : 0
      fpBlend += (fpTarget - fpBlend) * (1 - Math.exp(-9.0 * step))
      if (isWuhanFerry) {
        // 武汉双层复古轮渡：第三视角站上层观景前甲板领航，第一视角无缝下移避开镜头
        const ferryCapY = 0.78 + (0.16 - 0.78) * fpBlend
        const ferryCapZ = 0.34 + (-0.07 - 0.34) * fpBlend
        captainBlob.root.position.set(0, ferryCapY, ferryCapZ)
        captainBlob.root.scale.setScalar(0.64 - fpBlend * 0.14)
        wuhanFerryGroup.visible = fpBlend < 0.72
      } else {
        captainBlob.root.position.set(0, 0.22 - fpBlend * 0.06, -0.19 + fpBlend * 0.12)
        captainBlob.root.scale.setScalar(0.68 - fpBlend * 0.14)
      }
      glassMat.opacity = 0.44 - fpBlend * 0.18

      // 船长小 Biu：周期性可爱眨眼 + 随航速律动的 Q 弹果冻微弹跳 + 转弯探身 + 欢快招手
      updateBiuBlobBlink(captainBlob, time)
      const captainBounce =
        Math.sin(time * (3.1 + speedRatio * 5.2)) * (0.024 + speedRatio * 0.056)
      captainBlob.squashGroup.scale.set(
        1 - captainBounce * 0.65,
        1 + captainBounce,
        1 - captainBounce * 0.65,
      )
      captainBlob.squashGroup.position.y = Math.max(0, captainBounce) * 0.35
      captainBlob.squashGroup.rotation.set(
        -speedRatio * 0.08 + Math.sin(time * 2.2) * 0.02,
        -smoothTurn * 0.32,
        smoothTurn * 0.18,
      )
      captainBlob.leftArmPivot.rotation.set(-0.55 - smoothTurn * 0.22, 0, 0.12)
      const waveCycle = Math.sin(time * 0.85)
      const waveAmount = waveCycle > 0.62 ? (waveCycle - 0.62) / 0.38 : 0
      const waveSwing = waveAmount > 0 ? Math.sin(time * 10.5) * 0.42 * waveAmount : 0
      captainBlob.rightArmPivot.rotation.set(
        -0.55 + smoothTurn * 0.22 - waveAmount * 0.68,
        0,
        -0.12 - waveSwing,
      )

      // 船首珊瑚红三角旗随风速柔和波浪飘动
      const waveFreq = 6.5 + Math.abs(speed) * 2.2
      for (let i = 0; i < flagPosAttr.count; i += 1) {
        const pxFlag = flagBaseX[i]
        const u = pxFlag / 0.46
        const flutter = Math.sin(time * waveFreq - u * 5.2) * 0.055 * u
        flagPosAttr.setX(i, flutter + smoothTurn * 0.05 * u)
      }
      flagPosAttr.needsUpdate = true
    },
  }

  return actor
}

// ============================================================================
// 2. 热带环礁活力生态系统 (createLagoonLifeSystem)
// ============================================================================

interface ReefFishAgent {
  root: THREE.Group
  tail: THREE.Object3D
  leftPec: THREE.Object3D | null
  rightPec: THREE.Object3D | null
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseDepth: number
  wobblePhase: number
  wobbleAmp: number
  tailFreq: number
  tailAmp: number
  prevX: number
  prevZ: number
  /** 西沙环礁保留地形避障；中国五大山水钓场使用专属开阔水道/湖湾坐标 */
  useTerrainClamp: boolean
}

interface HeroMarineActor {
  kind:
    | 'manta'
    | 'trout-monarch'
    | 'porpoise'
    | 'mandarin-duck'
    | 'carp-dragon-leap'
    | 'white-swan'
  root: THREE.Group
  bodyPivot: THREE.Group
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseDepth: number
  phase: number
  prevX: number
  prevZ: number
  // Manta Ray articulated wings
  leftInnerWing?: THREE.Group
  rightInnerWing?: THREE.Group
  leftOuterWing?: THREE.Group
  rightOuterWing?: THREE.Group
  // Tail / flukes / pectorals
  tail?: THREE.Object3D
  leftPec?: THREE.Object3D
  rightPec?: THREE.Object3D
  // Waterfowl (Mandarin Duck / White Swan) neck, wake rings & soft V-wake
  neckGroup?: THREE.Group
  wakeRings?: THREE.Mesh[]
  vWakeGroup?: THREE.Group
  vWakeMats?: THREE.MeshBasicMaterial[]
  pairOffsetSide?: number
  pairOffsetAlong?: number
  // Breaching / Leaping state (Smiling Porpoise & Yellow River Carp Dragon-Gate Leap)
  breachCooldown: number
  breachProgress: number // < 0 swimming underwater, 0..1 leaping arc
  breachStartX: number
  breachStartZ: number
  breachDirX: number
  breachDirZ: number
  breachSpan: number
  breachHeight: number
  breachSpeed: number
  breachGoldSplash: boolean
  breachEndAngle?: number
  // Yellow River Dragon-Gate dedicated staging loop (z = +4.6 -> z = +1.8, y = +2.6 -> z = -1.2)
  returnProgress?: number
  returnSpeed?: number
  leapLaneX?: number
  leapSide?: 1 | -1
}

interface BobberActor {
  key: string
  group: THREE.Group
  floatGroup: THREE.Group
  topMat: THREE.MeshStandardMaterial
  line: THREE.Line
  linePos: Float32Array
  ripples: THREE.Mesh[]
  leapFish: THREE.Group
  leapTail: THREE.Mesh
  goldAura: THREE.Group | null
  /** 指向归属钓手竿尖（或回退 dockTip）的实时坐标引用 */
  anchorPos: THREE.Vector3
  baseX: number
  baseZ: number
  rarity: string
  colorHex: string
  isActive: boolean
  phase: number
  leapCooldown: number
  leapProgress: number // < 0 表示在水下潜伏，0..1 表示跃出水面弧线
  leapRadius: number
  leapAngle: number
  leapSplashedOut: boolean
}

interface SplashDroplet {
  active: boolean
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  age: number
  maxAge: number
  size: number
}

interface SplashRing {
  mesh: THREE.Mesh
  mat: THREE.MeshBasicMaterial
  active: boolean
  age: number
  maxAge: number
  maxScale: number
}

interface SeagullAgent {
  root: THREE.Group
  leftWing: THREE.Group
  rightWing: THREE.Group
  cx: number
  cz: number
  rx: number
  rz: number
  altitude: number
  speed: number
  phase: number
  flapOffset: number
}

interface BreezeRibbon {
  mesh: THREE.Mesh
  mat: THREE.MeshBasicMaterial
  posAttr: THREE.BufferAttribute
  x: number
  y: number
  z: number
  length: number
  speed: number
  age: number
  life: number
  phase: number
}

const RARITY_FISH_COLORS: Record<string, { body: string; fin: string }> = {
  common: { body: '#bae6fd', fin: '#38bdf8' },
  rare: { body: '#67e8f9', fin: '#06b6d4' },
  epic: { body: '#e9d5ff', fin: '#c084fc' },
  legendary: { body: '#fef08a', fin: '#f59e0b' },
}

function createFishBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, -0.20),
    new THREE.Vector2(0.036, -0.14),
    new THREE.Vector2(0.088, -0.02),
    new THREE.Vector2(0.105, 0.08),
    new THREE.Vector2(0.072, 0.18),
    new THREE.Vector2(0.001, 0.25),
  ]
  const geo = new THREE.LatheGeometry(pts, 10)
  geo.rotateX(Math.PI / 2) // 鱼头朝 +Z，鱼尾朝 -Z
  geo.scale(0.55, 0.88, 1.0)
  geo.computeVertexNormals()
  return geo
}

/** 扁圆高身热带蝶鱼/蓝倒吊/武昌鱼体型 */
function createDiscFishBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, -0.19),
    new THREE.Vector2(0.044, -0.13),
    new THREE.Vector2(0.115, -0.01),
    new THREE.Vector2(0.125, 0.07),
    new THREE.Vector2(0.078, 0.17),
    new THREE.Vector2(0.001, 0.24),
  ]
  const geo = new THREE.LatheGeometry(pts, 10)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.38, 1.18, 0.98)
  geo.computeVertexNormals()
  return geo
}

/** 细长流线冷水性鱼体（高原裸鲤 / 翡翠虹鳟 / 高白鲑） */
function createTorpedoBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, -0.26),
    new THREE.Vector2(0.024, -0.18),
    new THREE.Vector2(0.078, -0.04),
    new THREE.Vector2(0.095, 0.08),
    new THREE.Vector2(0.068, 0.20),
    new THREE.Vector2(0.001, 0.29),
  ]
  const geo = new THREE.LatheGeometry(pts, 10)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.52, 0.72, 1.24)
  geo.computeVertexNormals()
  return geo
}

/** 优雅修长纺锤锦鲤 / 黄河大鲤鱼 / 天山金鳟体型 */
function createKoiBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, -0.23),
    new THREE.Vector2(0.032, -0.16),
    new THREE.Vector2(0.076, -0.04),
    new THREE.Vector2(0.096, 0.08),
    new THREE.Vector2(0.082, 0.18),
    new THREE.Vector2(0.001, 0.25),
  ]
  const geo = new THREE.LatheGeometry(pts, 10)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.64, 0.72, 1.22)
  geo.computeVertexNormals()
  return geo
}

/** 厚肩硕大青鱼体型（长江大青鱼） */
function createBlackCarpBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, -0.24),
    new THREE.Vector2(0.038, -0.15),
    new THREE.Vector2(0.092, -0.02),
    new THREE.Vector2(0.114, 0.10),
    new THREE.Vector2(0.094, 0.20),
    new THREE.Vector2(0.001, 0.27),
  ]
  const geo = new THREE.LatheGeometry(pts, 10)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.70, 0.86, 1.22)
  geo.computeVertexNormals()
  return geo
}

/** 弓背丰腴宋嫂鳜鱼体型 */
function createMandarinFishBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, -0.21),
    new THREE.Vector2(0.040, -0.13),
    new THREE.Vector2(0.108, -0.01),
    new THREE.Vector2(0.118, 0.08),
    new THREE.Vector2(0.076, 0.17),
    new THREE.Vector2(0.036, 0.23),
    new THREE.Vector2(0.001, 0.27),
  ]
  const geo = new THREE.LatheGeometry(pts, 10)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.56, 1.06, 1.08)
  geo.computeVertexNormals()
  return geo
}

/** 宽头滑溜长尾黄河大鲶鱼体型 */
function createCatfishBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, -0.32),
    new THREE.Vector2(0.026, -0.22),
    new THREE.Vector2(0.058, -0.09),
    new THREE.Vector2(0.098, 0.06),
    new THREE.Vector2(0.122, 0.17),
    new THREE.Vector2(0.104, 0.24),
    new THREE.Vector2(0.001, 0.28),
  ]
  const geo = new THREE.LatheGeometry(pts, 10)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.96, 0.62, 1.24)
  geo.computeVertexNormals()
  return geo
}

/** 鲶鱼标志性弧形长须（沿 +Z 向两侧舒展下垂） */
function createCatfishBarbelGeometry(side: 1 | -1): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(side * 0.09, -0.01, 0.06),
    new THREE.Vector3(side * 0.18, -0.03, 0.02),
    new THREE.Vector3(side * 0.24, -0.05, -0.05),
  ])
  const geo = new THREE.TubeGeometry(curve, 8, 0.0085, 5, false)
  geo.computeVertexNormals()
  return geo
}

function createForkedTailGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0)
  shape.quadraticCurveTo(-0.10, 0.09, -0.19, 0.12)
  shape.quadraticCurveTo(-0.13, 0.02, -0.11, 0)
  shape.quadraticCurveTo(-0.13, -0.02, -0.19, -0.12)
  shape.quadraticCurveTo(-0.10, -0.09, 0, 0)
  const geo = new THREE.ShapeGeometry(shape, 4)
  geo.rotateY(Math.PI / 2) // 尾鳍位于 YZ 平面，向 -Z 伸展
  return geo
}

/** 飘逸长纱锦鲤 / 黄河红尾鲤尾鳍 */
function createFlowingKoiTailGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0)
  shape.quadraticCurveTo(-0.14, 0.12, -0.32, 0.18)
  shape.quadraticCurveTo(-0.24, 0.06, -0.19, 0)
  shape.quadraticCurveTo(-0.24, -0.06, -0.32, -0.18)
  shape.quadraticCurveTo(-0.14, -0.12, 0, 0)
  const geo = new THREE.ShapeGeometry(shape, 5)
  geo.rotateY(Math.PI / 2)
  return geo
}

/** 宽厚圆扇尾鳍（长江大青鱼 / 宋嫂鳜鱼 / 黄河大鲶鱼） */
function createBroadTailGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0)
  shape.quadraticCurveTo(-0.10, 0.09, -0.18, 0.11)
  shape.quadraticCurveTo(-0.21, 0, -0.18, -0.11)
  shape.quadraticCurveTo(-0.10, -0.09, 0, 0)
  const geo = new THREE.ShapeGeometry(shape, 4)
  geo.rotateY(Math.PI / 2)
  return geo
}

/** 展开式胸鳍（位于 XZ 平面，向右 +X 伸展） */
function createPectoralFinGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0)
  shape.quadraticCurveTo(0.08, 0.05, 0.16, -0.03)
  shape.quadraticCurveTo(0.09, -0.09, 0, -0.05)
  shape.closePath()
  const geo = new THREE.ShapeGeometry(shape, 4)
  geo.rotateX(-Math.PI / 2)
  return geo
}

/** 魔鬼鱼（蝠鲼）优雅菱形内翼 / 外翼几何 */
function createMantaWingPanelGeometry(inner: boolean): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  if (inner) {
    shape.moveTo(0, 0.42)
    shape.quadraticCurveTo(0.42, 0.24, 0.72, -0.05)
    shape.quadraticCurveTo(0.38, -0.32, 0, -0.46)
    shape.closePath()
  } else {
    shape.moveTo(0, 0.16)
    shape.quadraticCurveTo(0.34, 0.02, 0.68, -0.24)
    shape.quadraticCurveTo(0.28, -0.22, 0, -0.18)
    shape.closePath()
  }
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: inner ? 0.075 : 0.038,
    bevelEnabled: true,
    bevelThickness: inner ? 0.022 : 0.012,
    bevelSize: 0.015,
    bevelSegments: 2,
  })
  geo.rotateX(-Math.PI / 2)
  geo.translate(0, inner ? -0.038 : -0.019, 0)
  geo.computeVertexNormals()
  return geo
}

/** 长江微笑江豚圆润无背鳍流线豚身（饱满额隆 + 流畅背脊 + 细长尾柄） */
function createPorpoiseBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.002, -1.18),
    new THREE.Vector2(0.078, -0.86),
    new THREE.Vector2(0.21, -0.36),
    new THREE.Vector2(0.34, 0.14),
    new THREE.Vector2(0.36, 0.56),
    new THREE.Vector2(0.31, 0.90),
    new THREE.Vector2(0.20, 1.08),
    new THREE.Vector2(0.002, 1.15),
  ]
  const geo = new THREE.LatheGeometry(pts, 14)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.84, 0.88, 1.0)
  geo.computeVertexNormals()
  return geo
}

/** 江豚舒展水平新月尾叶（上下拍打推进，剪影清晰醒目） */
function createPorpoiseFlukesGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0.13)
  shape.quadraticCurveTo(0.28, 0.06, 0.56, -0.22)
  shape.quadraticCurveTo(0.22, -0.15, 0.045, -0.05)
  shape.lineTo(0, -0.12)
  shape.lineTo(-0.045, -0.05)
  shape.quadraticCurveTo(-0.22, -0.15, -0.56, -0.22)
  shape.quadraticCurveTo(-0.28, 0.06, 0, 0.13)
  shape.closePath()
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.04,
    bevelEnabled: true,
    bevelThickness: 0.014,
    bevelSize: 0.012,
    bevelSegments: 2,
  })
  geo.rotateX(-Math.PI / 2)
  geo.translate(0, -0.02, 0)
  geo.computeVertexNormals()
  return geo
}

/** 江豚流畅低矮背脊廓线（增强中低机位跃出江面时的背部轮廓辨识度） */
function createPorpoiseDorsalRidgeGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(-0.38, 0)
  shape.quadraticCurveTo(-0.08, 0.14, 0.12, 0.09)
  shape.quadraticCurveTo(0.28, 0.04, 0.36, 0)
  shape.closePath()
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.044,
    bevelEnabled: true,
    bevelThickness: 0.018,
    bevelSize: 0.014,
    bevelSegments: 2,
  })
  geo.rotateY(-Math.PI / 2)
  geo.translate(0.022, 0, 0)
  geo.computeVertexNormals()
  return geo
}

/** 鸳鸯 / 白天鹅圆润浮水水禽躯干（+Z 朝前胸，-Z 翘尾） */
function createWaterfowlBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.002, -0.42),
    new THREE.Vector2(0.09, -0.32),
    new THREE.Vector2(0.22, -0.12),
    new THREE.Vector2(0.25, 0.08),
    new THREE.Vector2(0.21, 0.25),
    new THREE.Vector2(0.12, 0.36),
    new THREE.Vector2(0.002, 0.40),
  ]
  const geo = new THREE.LatheGeometry(pts, 12)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.92, 0.72, 1.0)
  geo.computeVertexNormals()
  return geo
}

/** 雄鸳鸯标志性竖立橙金帆羽（两侧对称斜立于背部，高挑醒目） */
function createDuckSailFeatherGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(-0.12, 0)
  shape.quadraticCurveTo(-0.18, 0.21, -0.02, 0.31)
  shape.quadraticCurveTo(0.10, 0.25, 0.14, 0.05)
  shape.lineTo(0.09, 0)
  shape.closePath()
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.028,
    bevelEnabled: true,
    bevelThickness: 0.009,
    bevelSize: 0.007,
    bevelSegments: 2,
  })
  geo.rotateY(-Math.PI / 2)
  geo.translate(0.014, 0, 0)
  geo.computeVertexNormals()
  return geo
}

/** 赛里木湖白天鹅优雅修长渐细 S 形曲颈 */
function createSwanNeckGeometry(): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0.0, 0.0),
    new THREE.Vector3(0, 0.20, 0.14),
    new THREE.Vector3(0, 0.48, 0.03),
    new THREE.Vector3(0, 0.74, 0.09),
    new THREE.Vector3(0, 0.85, 0.23),
  ])
  const tubularSegments = 18
  const radialSegments = 8
  const geo = new THREE.TubeGeometry(curve, tubularSegments, 0.062, radialSegments, false)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  const center = new THREE.Vector3()
  const ringStride = radialSegments + 1
  for (let i = 0; i <= tubularSegments; i += 1) {
    const u = i / tubularSegments
    curve.getPointAt(u, center)
    const smooth = u * u * (3 - 2 * u)
    const taper = 1.18 - 0.44 * smooth + 0.07 * u * u * u
    const baseIdx = i * ringStride
    for (let j = 0; j < ringStride; j += 1) {
      const idx = baseIdx + j
      pos.setXYZ(
        idx,
        center.x + (pos.getX(idx) - center.x) * taper,
        center.y + (pos.getY(idx) - center.y) * taper,
        center.z + (pos.getZ(idx) - center.z) * taper,
      )
    }
  }
  geo.computeVertexNormals()
  return geo
}

/** 白天鹅背部微微蓬起展开的优雅弧形白羽翼（用于多层叠翼雕塑） */
function createSwanWingPlumeGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(-0.38, 0)
  shape.quadraticCurveTo(-0.24, 0.29, 0.08, 0.24)
  shape.quadraticCurveTo(0.32, 0.16, 0.38, 0.02)
  shape.quadraticCurveTo(0.02, -0.04, -0.38, 0)
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.068,
    bevelEnabled: true,
    bevelThickness: 0.024,
    bevelSize: 0.018,
    bevelSegments: 2,
  })
  geo.rotateY(-Math.PI / 2)
  geo.translate(0.034, 0, 0)
  geo.computeVertexNormals()
  return geo
}

/** 白天鹅划水拖出的柔白 V 形微浪单侧浪带（位于 XZ 平面，向 -Z 展开） */
function createSwanVWakeArmGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0)
  shape.quadraticCurveTo(0.06, 0.48, 0.12, 1.42)
  shape.lineTo(0.025, 1.56)
  shape.quadraticCurveTo(-0.02, 0.58, -0.02, 0)
  shape.closePath()
  const geo = new THREE.ShapeGeometry(shape, 5)
  geo.rotateX(-Math.PI / 2)
  return geo
}

function createBreezeRibbonGeometry(segments = 16): THREE.BufferGeometry {
  const geo = new THREE.PlaneGeometry(1, 0.22, segments, 1)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i += 1) {
    const u = pos.getX(i) + 0.5 // 0..1
    const taper = Math.sin(u * Math.PI)
    pos.setY(i, pos.getY(i) * (0.18 + 0.82 * taper))
  }
  geo.computeVertexNormals()
  return geo
}

export function createLagoonLifeSystem(
  islands: readonly IslandPlacement[],
  _mats: AtollMaterialLibrary,
  fisheryKey: FisheryKey = 'xisha',
): LagoonLifeSystem {
  const activeFishery: FisheryKey =
    fisheryKey === 'jiuzhaigou' ||
    fisheryKey === 'wuhan' ||
    fisheryKey === 'duanqiao' ||
    fisheryKey === 'huanghe' ||
    fisheryKey === 'sailimu'
      ? fisheryKey
      : 'xisha'

  const group = new THREE.Group()
  group.name = `atoll-lagoon-life-${activeFishery}`

  const ownedGeometries: THREE.BufferGeometry[] = []
  const ownedMaterials: THREE.Material[] = []
  const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => {
    ownedGeometries.push(g)
    return g
  }
  const trackMat = <T extends THREE.Material>(m: T): T => {
    ownedMaterials.push(m)
    return m
  }

  // 共享基础几何体
  const fishBodyGeo = trackGeo(createFishBodyGeometry())
  const fishTailGeo = trackGeo(createForkedTailGeometry())
  const dorsalGeo = trackGeo(new THREE.ConeGeometry(0.036, 0.11, 4))
  dorsalGeo.rotateX(-0.55)

  const bobberTopGeo = trackGeo(new THREE.SphereGeometry(0.14, 12, 8, 0, TAU, 0, Math.PI / 2))
  const bobberBotGeo = trackGeo(
    new THREE.SphereGeometry(0.14, 12, 8, 0, TAU, Math.PI / 2, Math.PI / 2),
  )
  const bobberStemGeo = trackGeo(new THREE.CylinderGeometry(0.015, 0.018, 0.18, 6))
  const rippleGeo = trackGeo(new THREE.RingGeometry(0.18, 0.26, 24))
  rippleGeo.rotateX(-Math.PI / 2)
  const goldOuterGeo = trackGeo(new THREE.RingGeometry(0.42, 0.56, 28))
  goldOuterGeo.rotateX(-Math.PI / 2)
  const goldInnerGeo = trackGeo(new THREE.RingGeometry(0.24, 0.30, 24))
  goldInnerGeo.rotateX(-Math.PI / 2)

  // 共享材质
  const bobberWhiteMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#fffbf2', roughness: 0.32, metalness: 0.04 }),
  )
  const bobberTipMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ffe066',
      emissive: '#f59e0b',
      emissiveIntensity: 0.35,
      roughness: 0.3,
    }),
  )
  const fishingLineMat = trackMat(
    new THREE.LineBasicMaterial({ color: '#f8fafc', transparent: true, opacity: 0.56 }),
  )
  const goldAuraMat = trackMat(
    new THREE.MeshBasicMaterial({
      color: '#ffd95e',
      transparent: true,
      opacity: 0.68,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  )

  const makeFishMat = (
    color: string,
    opts?: {
      emissive?: string
      emissiveIntensity?: number
      roughness?: number
      metalness?: number
      doubleSide?: boolean
      transparent?: boolean
      opacity?: number
    },
  ): THREE.MeshStandardMaterial =>
    trackMat(
      new THREE.MeshStandardMaterial({
        color,
        emissive: opts?.emissive ?? color,
        emissiveIntensity: opts?.emissiveIntensity ?? 0.18,
        roughness: opts?.roughness ?? 0.24,
        metalness: opts?.metalness ?? 0.14,
        side: opts?.doubleSide ? THREE.DoubleSide : THREE.FrontSide,
        transparent: opts?.transparent ?? false,
        opacity: opts?.opacity ?? 1,
      }),
    )

  const rarityFishMats: Record<string, { body: THREE.MeshStandardMaterial; fin: THREE.MeshStandardMaterial }> = {}
  for (const [k, pal] of Object.entries(RARITY_FISH_COLORS)) {
    const isLeg = k === 'legendary'
    rarityFishMats[k] = {
      body: trackMat(
        new THREE.MeshStandardMaterial({
          color: pal.body,
          emissive: isLeg ? '#f59e0b' : '#000000',
          emissiveIntensity: isLeg ? 0.55 : 0,
          roughness: 0.22,
          metalness: isLeg ? 0.35 : 0.1,
        }),
      ),
      fin: trackMat(
        new THREE.MeshStandardMaterial({
          color: pal.fin,
          emissive: isLeg ? '#fbbf24' : '#000000',
          emissiveIntensity: isLeg ? 0.4 : 0,
          roughness: 0.3,
          side: THREE.DoubleSide,
        }),
      ),
    }
  }

  // --------------------------------------------------------------------------
  // A. 中国六大钓场专属 3D 区域鱼群 + 标志性生灵彩蛋（全部缓存几何与材质，update 零分配）
  // --------------------------------------------------------------------------
  const fishGroup = new THREE.Group()
  fishGroup.name = `lagoon-fish-${activeFishery}`
  group.add(fishGroup)

  const fishAgents: ReefFishAgent[] = []
  const heroCreatures: HeroMarineActor[] = []
  const pondIslands = islands.filter((isl) => isl.kind === 'pond')
  const homePool = pondIslands.length > 0 ? pondIslands : islands
  const isSingleIsland = homePool.length <= 1
  const primaryHome = homePool[0] ?? null
  const primaryCx = primaryHome ? primaryHome.x : 0
  const primaryCz = primaryHome ? primaryHome.z : 0
  const primaryShoalR = primaryHome ? primaryHome.shoalRadius : 10.6

  const pushSchoolFish = (
    idx: number,
    root: THREE.Group,
    tail: THREE.Object3D,
    opts?: {
      leftPec?: THREE.Object3D | null
      rightPec?: THREE.Object3D | null
      radiusBoost?: number
      speedScale?: number
      depthMin?: number
      depthSpread?: number
      tailFreq?: number
      tailAmp?: number
      wobbleAmp?: number
      homeX?: number
      homeZ?: number
      orbitRx?: number
      orbitRz?: number
      startAngle?: number
      angularDir?: 1 | -1
      useTerrainClamp?: boolean
    },
  ): void => {
    const home = homePool.length > 0 ? homePool[idx % homePool.length] : null
    const schoolIdx = Math.floor(idx / 3)
    const rSeed = hashUnit(`${activeFishery}-fish:${idx}`, 19)
    const dir = opts?.angularDir ?? (schoolIdx % 2 === 0 ? 1 : -1)
    const rExtra = opts?.radiusBoost ?? 0
    const baseR = home
      ? home.radius +
        1.45 +
        rExtra +
        rSeed * Math.max(1.8, home.shoalRadius - home.radius - 1.2)
      : 5.0 + rExtra + rSeed * 6.0
    const rx = opts?.orbitRx ?? baseR * (0.92 + hashUnit(`${activeFishery}-rfx:${idx}`, 5) * 0.24)
    const rz = opts?.orbitRz ?? baseR * (0.86 + hashUnit(`${activeFishery}-rfz:${idx}`, 11) * 0.24)
    const angle = opts?.startAngle ?? (schoolIdx * 1.48 + (idx % 3) * 0.24) % TAU

    const hx = opts?.homeX ?? (home ? home.x : 0)
    const hz = opts?.homeZ ?? (home ? home.z : 0)
    const angularVel =
      dir * (0.24 + hashUnit(`${activeFishery}-rfv:${idx}`, 37) * 0.16) * (opts?.speedScale ?? 1)
    const initX = hx + Math.cos(angle) * rx
    const initZ = hz + Math.sin(angle) * rz
    const prevAng = angle - angularVel * 0.02
    const prevX = hx + Math.cos(prevAng) * rx
    const prevZ = hz + Math.sin(prevAng) * rz
    const baseDepth =
      (opts?.depthMin ?? -0.19) - hashUnit(`${activeFishery}-rfd:${idx}`, 43) * (opts?.depthSpread ?? 0.22)

    root.position.set(initX, baseDepth, initZ)
    if ((initX - prevX) * (initX - prevX) + (initZ - prevZ) * (initZ - prevZ) > 1e-8) {
      root.rotation.y = Math.atan2(initX - prevX, initZ - prevZ)
    }
    fishGroup.add(root)

    fishAgents.push({
      root,
      tail,
      leftPec: opts?.leftPec ?? null,
      rightPec: opts?.rightPec ?? null,
      homeX: hx,
      homeZ: hz,
      orbitRx: rx,
      orbitRz: rz,
      angle,
      angularVel,
      baseDepth,
      wobblePhase: rSeed * TAU,
      wobbleAmp: opts?.wobbleAmp ?? 0.42,
      tailFreq: (opts?.tailFreq ?? 7.8) + rSeed * 3.2,
      tailAmp: opts?.tailAmp ?? 0.46,
      prevX,
      prevZ,
      useTerrainClamp: opts?.useTerrainClamp ?? true,
    })
  }

  if (activeFishery === 'xisha') {
    // 🏝️ 海南·西沙玻璃海：热带蓝倒吊 + 金蝴蝶鱼 + 珊瑚小丑鱼 + 1 条优雅滑翔蝠鲼（魔鬼鱼）
    const discBodyGeo = trackGeo(createDiscFishBodyGeometry())
    const clownBandGeo = trackGeo(new THREE.CylinderGeometry(0.062, 0.062, 0.044, 10))
    clownBandGeo.rotateX(Math.PI / 2)
    clownBandGeo.scale(0.95, 1.42, 1)
    const eyeBarGeo = trackGeo(new THREE.BoxGeometry(0.095, 0.17, 0.042))

    const tangBlueMat = makeFishMat('#1d4ed8', { emissive: '#2563eb', emissiveIntensity: 0.28, roughness: 0.2 })
    const tangYellowFinMat = makeFishMat('#fde047', { emissive: '#facc15', emissiveIntensity: 0.3, doubleSide: true })
    const tangAccentMat = makeFishMat('#0f172a', { emissiveIntensity: 0.05, roughness: 0.3 })

    const butterflyGoldMat = makeFishMat('#facc15', { emissive: '#f59e0b', emissiveIntensity: 0.26, roughness: 0.22 })
    const butterflyFinMat = makeFishMat('#fb923c', { emissive: '#f97316', emissiveIntensity: 0.22, doubleSide: true })

    const clownOrangeMat = makeFishMat('#ff5a1f', { emissive: '#ea580c', emissiveIntensity: 0.28, roughness: 0.22 })
    const clownWhiteMat = makeFishMat('#fff7ed', { emissive: '#ffffff', emissiveIntensity: 0.22, roughness: 0.25 })
    const clownFinMat = makeFishMat('#fb923c', { emissive: '#f97316', emissiveIntensity: 0.2, doubleSide: true })

    for (let i = 0; i < 26; i += 1) {
      const species = i % 3 // 0: 热带蓝倒吊, 1: 金蝴蝶鱼, 2: 珊瑚小丑鱼
      const scale = 0.96 + hashUnit(`xisha-s:${i}`, 29) * 0.56
      const root = new THREE.Group()
      root.scale.setScalar(scale)

      let tailMesh: THREE.Mesh
      if (species === 0) {
        // 热带蓝倒吊（电光宝蓝身 + 鲜明金黄剪刀尾）
        root.add(new THREE.Mesh(discBodyGeo, tangBlueMat))
        const darkStripe = new THREE.Mesh(eyeBarGeo, tangAccentMat)
        darkStripe.position.set(0, 0.04, 0.02)
        darkStripe.scale.set(0.9, 0.45, 3.2)
        root.add(darkStripe)
        tailMesh = new THREE.Mesh(fishTailGeo, tangYellowFinMat)
        tailMesh.position.set(0, 0, -0.18)
        root.add(tailMesh)
        const dorsal = new THREE.Mesh(dorsalGeo, tangAccentMat)
        dorsal.position.set(0, 0.135, 0.01)
        root.add(dorsal)
      } else if (species === 1) {
        // 金蝴蝶鱼（高身明黄 + 黑眼带 + 琥珀背鳍）
        root.add(new THREE.Mesh(discBodyGeo, butterflyGoldMat))
        const eyeBar = new THREE.Mesh(eyeBarGeo, tangAccentMat)
        eyeBar.position.set(0, 0.01, 0.14)
        root.add(eyeBar)
        tailMesh = new THREE.Mesh(fishTailGeo, butterflyFinMat)
        tailMesh.position.set(0, 0, -0.18)
        root.add(tailMesh)
        const dorsal = new THREE.Mesh(dorsalGeo, butterflyFinMat)
        dorsal.position.set(0, 0.14, -0.02)
        dorsal.scale.set(1.1, 1.25, 1.3)
        root.add(dorsal)
      } else {
        // 珊瑚小丑鱼（亮珊瑚橙 + 双道雪白条纹）
        root.add(new THREE.Mesh(fishBodyGeo, clownOrangeMat))
        const band1 = new THREE.Mesh(clownBandGeo, clownWhiteMat)
        band1.position.set(0, 0.005, 0.085)
        const band2 = new THREE.Mesh(clownBandGeo, clownWhiteMat)
        band2.position.set(0, 0.005, -0.04)
        band2.scale.set(0.84, 1.26, 0.9)
        root.add(band1, band2)
        tailMesh = new THREE.Mesh(fishTailGeo, clownFinMat)
        tailMesh.position.set(0, 0, -0.18)
        root.add(tailMesh)
        const dorsal = new THREE.Mesh(dorsalGeo, clownWhiteMat)
        dorsal.position.set(0, 0.09, 0.01)
        root.add(dorsal)
      }

      pushSchoolFish(i, root, tailMesh, {
        depthMin: -0.18,
        depthSpread: 0.24,
      })
    }

    // 1 条优雅波浪滑翔的南海蝠鲼（魔鬼鱼 / Manta Ray）
    const mantaInnerWingGeo = trackGeo(createMantaWingPanelGeometry(true))
    const mantaOuterWingGeo = trackGeo(createMantaWingPanelGeometry(false))
    const mantaBodyGeo = trackGeo(new THREE.SphereGeometry(0.42, 12, 8))
    mantaBodyGeo.scale(0.85, 0.24, 1.48)
    const mantaTailGeo = trackGeo(new THREE.CylinderGeometry(0.018, 0.004, 1.45, 6))
    mantaTailGeo.rotateX(Math.PI / 2)
    const mantaHornGeo = trackGeo(new THREE.ConeGeometry(0.055, 0.28, 6))
    mantaHornGeo.rotateX(Math.PI / 2)
    const mantaChevronGeo = trackGeo(new THREE.BoxGeometry(0.24, 0.024, 0.14))

    const mantaBackMat = makeFishMat('#1e3a5f', { emissive: '#0c4a6e', emissiveIntensity: 0.22, roughness: 0.26, metalness: 0.15 })
    const mantaMarkMat = makeFishMat('#bae6fd', { emissive: '#7dd3fc', emissiveIntensity: 0.28, roughness: 0.3 })

    const mantaRoot = new THREE.Group()
    mantaRoot.scale.setScalar(1.12)
    const mantaPivot = new THREE.Group()
    mantaRoot.add(mantaPivot)

    mantaPivot.add(new THREE.Mesh(mantaBodyGeo, mantaBackMat))

    const leftMark = new THREE.Mesh(mantaChevronGeo, mantaMarkMat)
    leftMark.position.set(0.18, 0.088, 0.16)
    leftMark.rotation.y = -0.45
    const rightMark = new THREE.Mesh(mantaChevronGeo, mantaMarkMat)
    rightMark.position.set(-0.18, 0.088, 0.16)
    rightMark.rotation.y = 0.45
    mantaPivot.add(leftMark, rightMark)

    const hornL = new THREE.Mesh(mantaHornGeo, mantaBackMat)
    hornL.position.set(0.17, 0.0, 0.62)
    hornL.rotation.y = -0.18
    const hornR = new THREE.Mesh(mantaHornGeo, mantaBackMat)
    hornR.position.set(-0.17, 0.0, 0.62)
    hornR.rotation.y = 0.18
    mantaPivot.add(hornL, hornR)

    const buildMantaWing = (side: 1 | -1) => {
      const innerPivot = new THREE.Group()
      innerPivot.position.set(side * 0.22, 0.0, 0.02)
      const innerMesh = new THREE.Mesh(mantaInnerWingGeo, mantaBackMat)
      if (side === -1) innerMesh.scale.x = -1
      innerPivot.add(innerMesh)

      const outerPivot = new THREE.Group()
      outerPivot.position.set(side * 0.68, 0.0, -0.05)
      const outerMesh = new THREE.Mesh(mantaOuterWingGeo, mantaBackMat)
      if (side === -1) outerMesh.scale.x = -1
      outerPivot.add(outerMesh)
      innerPivot.add(outerPivot)

      return { innerPivot, outerPivot }
    }
    const leftWing = buildMantaWing(1)
    const rightWing = buildMantaWing(-1)
    mantaPivot.add(leftWing.innerPivot, rightWing.innerPivot)

    const whipTail = new THREE.Mesh(mantaTailGeo, mantaBackMat)
    whipTail.position.set(0, -0.01, -1.16)
    mantaPivot.add(whipTail)

    const mRx = isSingleIsland ? primaryShoalR + 2.0 : 12.8
    const mRz = isSingleIsland ? primaryShoalR + 1.0 : 10.6
    const mInitX = primaryCx + mRx
    const mInitZ = primaryCz
    mantaRoot.position.set(mInitX, -0.38, mInitZ)
    fishGroup.add(mantaRoot)

    heroCreatures.push({
      kind: 'manta',
      root: mantaRoot,
      bodyPivot: mantaPivot,
      homeX: primaryCx,
      homeZ: primaryCz,
      orbitRx: mRx,
      orbitRz: mRz,
      angle: 0.4,
      angularVel: 0.145,
      baseDepth: -0.38,
      phase: 0.7,
      prevX: mInitX,
      prevZ: mInitZ,
      leftInnerWing: leftWing.innerPivot,
      rightInnerWing: rightWing.innerPivot,
      leftOuterWing: leftWing.outerPivot,
      rightOuterWing: rightWing.outerPivot,
      tail: whipTail,
      breachCooldown: 0,
      breachProgress: -1,
      breachStartX: 0,
      breachStartZ: 0,
      breachDirX: 0,
      breachDirZ: 1,
      breachSpan: 0,
      breachHeight: 0,
      breachSpeed: 0.75,
      breachGoldSplash: false,
    })
  } else if (activeFishery === 'jiuzhaigou') {
    // 💧 四川·九寨沟：阶梯钙华叠水瀑布正前方孔雀蓝玻璃彩池开阔湾 (x: -7.5..+7.5, z: +3.2..+10.2)
    // 成群清透银青高原裸鲤 + 侧线泛彩虹粉光翡翠虹鳟（提亮水下通透度，清晰可见）
    const torpedoBodyGeo = trackGeo(createTorpedoBodyGeometry())
    const pecFinGeo = trackGeo(createPectoralFinGeometry())
    const ridgeGeo = trackGeo(new THREE.SphereGeometry(0.052, 8, 6))
    ridgeGeo.scale(0.62, 0.48, 2.75)
    const rainbowBandGeo = trackGeo(new THREE.BoxGeometry(0.104, 0.026, 0.36))

    const nakedCarpSilverMat = makeFishMat('#e8fcff', {
      emissive: '#7dd3fc',
      emissiveIntensity: 0.4,
      roughness: 0.14,
      metalness: 0.42,
    })
    const nakedCarpBackMat = makeFishMat('#4ea8b8', {
      emissive: '#22d3ee',
      emissiveIntensity: 0.32,
      roughness: 0.18,
      metalness: 0.3,
    })
    const nakedCarpFinMat = makeFishMat('#ccf9ff', {
      emissive: '#7dd3fc',
      emissiveIntensity: 0.34,
      doubleSide: true,
      transparent: true,
      opacity: 0.88,
    })

    const troutJadeMat = makeFishMat('#34f5d6', {
      emissive: '#2dd4bf',
      emissiveIntensity: 0.4,
      roughness: 0.14,
      metalness: 0.4,
    })
    const troutBellyMat = makeFishMat('#f2feff', {
      emissive: '#bae6fd',
      emissiveIntensity: 0.36,
      roughness: 0.15,
      metalness: 0.34,
    })
    const troutPinkLineMat = makeFishMat('#f472b6', {
      emissive: '#fb7185',
      emissiveIntensity: 0.62,
      roughness: 0.15,
      metalness: 0.28,
    })
    const troutFinMat = makeFishMat('#fbcfe8', {
      emissive: '#f472b6',
      emissiveIntensity: 0.36,
      doubleSide: true,
      transparent: true,
      opacity: 0.88,
    })

    const buildRainbowTrout = (scale: number) => {
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(torpedoBodyGeo, troutBellyMat))

      const jadeBack = new THREE.Mesh(ridgeGeo, troutJadeMat)
      jadeBack.position.set(0, 0.044, 0.01)
      root.add(jadeBack)

      // 侧线泛粉彩虹光泽带
      const pinkStripe = new THREE.Mesh(rainbowBandGeo, troutPinkLineMat)
      pinkStripe.position.set(0, 0.008, 0.01)
      root.add(pinkStripe)

      const tail = new THREE.Mesh(fishTailGeo, troutFinMat)
      tail.position.set(0, 0, -0.30)
      root.add(tail)

      const dorsal = new THREE.Mesh(dorsalGeo, troutJadeMat)
      dorsal.position.set(0, 0.088, 0.02)
      root.add(dorsal)

      const leftPec = new THREE.Mesh(pecFinGeo, nakedCarpFinMat)
      leftPec.position.set(0.046, -0.02, 0.09)
      const rightPec = new THREE.Mesh(pecFinGeo, nakedCarpFinMat)
      rightPec.position.set(-0.046, -0.02, 0.09)
      rightPec.scale.x = -1
      root.add(leftPec, rightPec)

      return { root, tail, leftPec, rightPec }
    }

    // 瀑布脚下前景玻璃彩池分布：x: -7.5..+7.5, z: +3.2..+10.2
    const jzgBayConfig = (idx: number) => {
      const zone = idx % 3
      const u1 = hashUnit(`jzg-u1:${idx}`, 13)
      const u2 = hashUnit(`jzg-u2:${idx}`, 29)
      const schoolIdx = Math.floor(idx / 3)
      const startAngle = (schoolIdx * 1.42 + (idx % 3) * 0.26) % TAU
      if (zone === 0) {
        // 瀑布脚下近景彩池 (z: 3.5 .. 6.5)
        return {
          homeX: (u1 - 0.5) * 3.0,
          homeZ: 5.0 + (u2 - 0.5) * 0.5,
          orbitRx: 2.0 + u2 * 2.1,
          orbitRz: 1.05 + u1 * 0.45,
          startAngle,
          angularDir: (schoolIdx % 2 === 0 ? 1 : -1) as 1 | -1,
        }
      }
      if (zone === 1) {
        // 孔雀蓝玻璃彩池中央主湾 (z: 4.1 .. 9.5)
        return {
          homeX: (u1 - 0.5) * 2.0,
          homeZ: 6.75 + (u2 - 0.5) * 0.4,
          orbitRx: 2.9 + u2 * 2.6,
          orbitRz: 1.55 + u1 * 0.95,
          startAngle,
          angularDir: (schoolIdx % 2 === 0 ? -1 : 1) as 1 | -1,
        }
      }
      // 彩池外缘广角巡游 (x: -7.1..+7.1, z: 3.7..9.9)
      return {
        homeX: 0,
        homeZ: 6.8,
        orbitRx: 4.9 + u1 * 1.8,
        orbitRz: 2.15 + u2 * 0.72,
        startAngle,
        angularDir: (schoolIdx % 2 === 0 ? 1 : -1) as 1 | -1,
      }
    }

    // 16 条清透彩池成群游弋的银青高原裸鲤
    for (let i = 0; i < 16; i += 1) {
      const scale = 1.02 + hashUnit(`jzg-carp:${i}`, 19) * 0.44
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(torpedoBodyGeo, nakedCarpSilverMat))

      const cyanBack = new THREE.Mesh(ridgeGeo, nakedCarpBackMat)
      cyanBack.position.set(0, 0.042, 0.01)
      root.add(cyanBack)

      const tail = new THREE.Mesh(fishTailGeo, nakedCarpFinMat)
      tail.position.set(0, 0, -0.30)
      root.add(tail)

      const dorsal = new THREE.Mesh(dorsalGeo, nakedCarpFinMat)
      dorsal.position.set(0, 0.086, 0.01)
      root.add(dorsal)

      const leftPec = new THREE.Mesh(pecFinGeo, nakedCarpFinMat)
      leftPec.position.set(0.044, -0.022, 0.08)
      const rightPec = new THREE.Mesh(pecFinGeo, nakedCarpFinMat)
      rightPec.position.set(-0.044, -0.022, 0.08)
      rightPec.scale.x = -1
      root.add(leftPec, rightPec)

      const cfg = jzgBayConfig(i)
      pushSchoolFish(i, root, tail, {
        ...cfg,
        leftPec,
        rightPec,
        speedScale: 1.08,
        depthMin: -0.11,
        depthSpread: 0.11,
        tailFreq: 7.6,
        tailAmp: 0.45,
        wobbleAmp: 0.24,
        useTerrainClamp: false,
      })
    }

    // 12 条轻盈清透翡翠虹鳟（侧线泛粉彩虹光泽）
    for (let i = 0; i < 12; i += 1) {
      const scale = 1.08 + hashUnit(`jzg-trout:${i}`, 31) * 0.46
      const trout = buildRainbowTrout(scale)
      const cfg = jzgBayConfig(16 + i)
      pushSchoolFish(16 + i, trout.root, trout.tail, {
        ...cfg,
        leftPec: trout.leftPec,
        rightPec: trout.rightPec,
        speedScale: 1.18,
        depthMin: -0.10,
        depthSpread: 0.11,
        tailFreq: 8.8,
        tailAmp: 0.48,
        wobbleAmp: 0.26,
        useTerrainClamp: false,
      })
    }

    // 2 条格外耀眼的彩池翡翠虹鳟王，就在瀑布脚下前景孔雀蓝玻璃彩池清浅处轻盈悠游
    for (let k = 0; k < 2; k += 1) {
      const monarch = buildRainbowTrout(1.82)
      const mRoot = new THREE.Group()
      mRoot.add(monarch.root)
      const hx = 0
      const hz = 6.35 + k * 0.25
      const rx = 3.9 + k * 1.25
      const rz = 1.95 + k * 0.5
      const startAng = 0.65 + k * Math.PI
      const ix = hx + Math.cos(startAng) * rx
      const iz = hz + Math.sin(startAng) * rz
      mRoot.position.set(ix, -0.12, iz)
      fishGroup.add(mRoot)

      heroCreatures.push({
        kind: 'trout-monarch',
        root: mRoot,
        bodyPivot: monarch.root,
        homeX: hx,
        homeZ: hz,
        orbitRx: rx,
        orbitRz: rz,
        angle: startAng,
        angularVel: (k === 0 ? 1 : -1) * 0.26,
        baseDepth: -0.12,
        phase: k * 2.5,
        prevX: ix,
        prevZ: iz,
        tail: monarch.tail,
        leftPec: monarch.leftPec,
        rightPec: monarch.rightPec,
        breachCooldown: 0,
        breachProgress: -1,
        breachStartX: 0,
        breachStartZ: 0,
        breachDirX: 0,
        breachDirZ: 1,
        breachSpan: 0,
        breachHeight: 0,
        breachSpeed: 0.8,
        breachGoldSplash: false,
      })
    }
  } else if (activeFishery === 'wuhan') {
    // 🌉 湖北·武汉长江：南北两岸间宽阔长江主航道 (x: -11..+11, z: -2.6..+4.4)
    // 银白扁身武昌鱼 + 墨青长江大青鱼 + 2 头前景江心高频交替跃水的「微笑江豚」
    const discBodyGeo = trackGeo(createDiscFishBodyGeometry())
    const blackCarpGeo = trackGeo(createBlackCarpBodyGeometry())
    const broadTailGeo = trackGeo(createBroadTailGeometry())
    const pecFinGeo = trackGeo(createPectoralFinGeometry())
    const bellyPatchGeo = trackGeo(new THREE.SphereGeometry(0.064, 8, 6))
    bellyPatchGeo.scale(1.15, 0.56, 2.15)
    const dorsalRidgeGeo = trackGeo(new THREE.BoxGeometry(0.044, 0.036, 0.28))

    const wuchangSilverMat = makeFishMat('#f2f8fc', {
      emissive: '#cbd5e1',
      emissiveIntensity: 0.28,
      roughness: 0.14,
      metalness: 0.54,
    })
    const wuchangBackMat = makeFishMat('#64748b', {
      emissive: '#475569',
      emissiveIntensity: 0.18,
      roughness: 0.22,
      metalness: 0.35,
    })
    const wuchangFinMat = makeFishMat('#d5e2ee', {
      emissive: '#94a3b8',
      emissiveIntensity: 0.22,
      doubleSide: true,
    })

    const blackCarpMat = makeFishMat('#1d3e48', {
      emissive: '#134e4a',
      emissiveIntensity: 0.24,
      roughness: 0.22,
      metalness: 0.28,
    })
    const blackCarpBellyMat = makeFishMat('#a6bec4', {
      emissive: '#64748b',
      emissiveIntensity: 0.18,
      roughness: 0.24,
      metalness: 0.22,
    })
    const blackCarpFinMat = makeFishMat('#2d5662', {
      emissive: '#1e3a46',
      emissiveIntensity: 0.2,
      doubleSide: true,
    })

    // 14 条银白扁身武昌鱼沿长江主航道顺流巡游 (x: -10.4..+10.4, z: -2.2..+4.0)
    for (let i = 0; i < 14; i += 1) {
      const scale = 1.04 + hashUnit(`wh-bream:${i}`, 17) * 0.44
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(discBodyGeo, wuchangSilverMat))

      const ridge = new THREE.Mesh(dorsalRidgeGeo, wuchangBackMat)
      ridge.position.set(0, 0.11, 0.01)
      root.add(ridge)

      const tail = new THREE.Mesh(fishTailGeo, wuchangFinMat)
      tail.position.set(0, 0, -0.19)
      root.add(tail)

      const dorsal = new THREE.Mesh(dorsalGeo, wuchangBackMat)
      dorsal.position.set(0, 0.14, 0.01)
      root.add(dorsal)

      const schoolIdx = Math.floor(i / 3)
      const u1 = hashUnit(`wh-bx:${i}`, 11)
      const u2 = hashUnit(`wh-bz:${i}`, 23)
      pushSchoolFish(i, root, tail, {
        homeX: (u1 - 0.5) * 1.4,
        homeZ: 0.9 + (u2 - 0.5) * 1.1,
        orbitRx: 5.2 + u1 * 4.2,
        orbitRz: 0.95 + u2 * 1.35,
        startAngle: (schoolIdx * 1.25 + (i % 3) * 0.22) % TAU,
        angularDir: schoolIdx % 2 === 0 ? 1 : -1,
        depthMin: -0.14,
        depthSpread: 0.16,
        speedScale: 1.06,
        wobbleAmp: 0.22,
        useTerrainClamp: false,
      })
    }

    // 8 条硕大墨青长江大青鱼沿主航道沉稳巡游 (x: -10.2..+10.2, z: -2.1..+3.9)
    for (let i = 0; i < 8; i += 1) {
      const scale = 1.32 + hashUnit(`wh-qyu:${i}`, 29) * 0.46
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(blackCarpGeo, blackCarpMat))

      const belly = new THREE.Mesh(bellyPatchGeo, blackCarpBellyMat)
      belly.position.set(0, -0.056, 0.03)
      root.add(belly)

      const tail = new THREE.Mesh(broadTailGeo, blackCarpFinMat)
      tail.position.set(0, 0, -0.26)
      root.add(tail)

      const leftPec = new THREE.Mesh(pecFinGeo, blackCarpFinMat)
      leftPec.position.set(0.068, -0.04, 0.09)
      const rightPec = new THREE.Mesh(pecFinGeo, blackCarpFinMat)
      rightPec.position.set(-0.068, -0.04, 0.09)
      rightPec.scale.x = -1
      root.add(leftPec, rightPec)

      const dorsal = new THREE.Mesh(dorsalGeo, blackCarpFinMat)
      dorsal.position.set(0, 0.105, -0.01)
      dorsal.scale.set(1.1, 1.05, 1.35)
      root.add(dorsal)

      const u1 = hashUnit(`wh-qx:${i}`, 37)
      const u2 = hashUnit(`wh-qz:${i}`, 43)
      pushSchoolFish(14 + i, root, tail, {
        homeX: (u1 - 0.5) * 1.2,
        homeZ: 0.85 + (u2 - 0.5) * 0.9,
        orbitRx: 5.5 + u1 * 3.8,
        orbitRz: 1.05 + u2 * 1.25,
        startAngle: (i * 0.82) % TAU,
        angularDir: i % 2 === 0 ? 1 : -1,
        leftPec,
        rightPec,
        speedScale: 0.82,
        depthMin: -0.22,
        depthSpread: 0.18,
        tailFreq: 5.6,
        wobbleAmp: 0.2,
        useTerrainClamp: false,
      })
    }

    // 2 头长江标志性「微笑江豚」（放大至 ~1.25x，强化流线背脊/宽阔新月尾鳍/治愈微笑弧度）
    // 就在前景江心主航道 (x: -7..+7, z: -0.6..+3.4) 高频交替优雅拱背跃出江面！
    const porpoiseBodyGeo = trackGeo(createPorpoiseBodyGeometry())
    const porpoiseFlukesGeo = trackGeo(createPorpoiseFlukesGeometry())
    const porpoiseDorsalRidgeGeo = trackGeo(createPorpoiseDorsalRidgeGeometry())
    const porpoiseBellyGeo = trackGeo(new THREE.SphereGeometry(0.28, 12, 8))
    porpoiseBellyGeo.scale(0.76, 0.56, 2.75)
    const porpoiseFlipperGeo = trackGeo(new THREE.SphereGeometry(0.165, 10, 8))
    porpoiseFlipperGeo.scale(1.78, 0.18, 0.86)
    const porpoiseEyeGeo = trackGeo(new THREE.SphereGeometry(0.03, 8, 6))
    const porpoiseEyeGlintGeo = trackGeo(new THREE.SphereGeometry(0.011, 6, 6))
    const porpoiseSmileGeo = trackGeo(new THREE.TorusGeometry(0.112, 0.016, 8, 16, Math.PI * 0.86))
    const porpoiseChinGeo = trackGeo(new THREE.SphereGeometry(0.135, 10, 8))
    porpoiseChinGeo.scale(1.12, 0.52, 0.85)

    const porpoiseGreyMat = makeFishMat('#c9dae8', {
      emissive: '#93b4cf',
      emissiveIntensity: 0.26,
      roughness: 0.14,
      metalness: 0.18,
    })
    const porpoiseRidgeMat = makeFishMat('#9fb8cc', {
      emissive: '#7a9ab5',
      emissiveIntensity: 0.22,
      roughness: 0.16,
      metalness: 0.2,
    })
    const porpoiseBellyMat = makeFishMat('#f5fbff', {
      emissive: '#e2f0fa',
      emissiveIntensity: 0.28,
      roughness: 0.18,
      metalness: 0.08,
    })
    const porpoiseDarkMat = makeFishMat('#132032', {
      emissiveIntensity: 0.04,
      roughness: 0.12,
    })
    const porpoiseGlintMat = makeFishMat('#ffffff', {
      emissive: '#ffffff',
      emissiveIntensity: 0.65,
      roughness: 0.1,
    })

    for (let p = 0; p < 2; p += 1) {
      const pRoot = new THREE.Group()
      pRoot.scale.setScalar(p === 0 ? 1.28 : 1.22)
      const pPivot = new THREE.Group()
      pRoot.add(pPivot)

      pPivot.add(new THREE.Mesh(porpoiseBodyGeo, porpoiseGreyMat))

      // 流畅背脊与饱满腹部光影对比
      const dorsalRidge = new THREE.Mesh(porpoiseDorsalRidgeGeo, porpoiseRidgeMat)
      dorsalRidge.position.set(0, 0.26, -0.08)
      pPivot.add(dorsalRidge)

      const pBelly = new THREE.Mesh(porpoiseBellyGeo, porpoiseBellyMat)
      pBelly.position.set(0, -0.14, 0.14)
      pPivot.add(pBelly)

      // 柔白下颌衬托治愈系上扬「微笑」唇线 + 灵动高光黑眼
      const chin = new THREE.Mesh(porpoiseChinGeo, porpoiseBellyMat)
      chin.position.set(0, -0.075, 0.99)
      pPivot.add(chin)

      const smile = new THREE.Mesh(porpoiseSmileGeo, porpoiseDarkMat)
      smile.position.set(0, -0.015, 1.04)
      smile.rotation.set(Math.PI * 0.46, 0, Math.PI * 0.07)
      pPivot.add(smile)

      const eyeL = new THREE.Mesh(porpoiseEyeGeo, porpoiseDarkMat)
      eyeL.position.set(0.185, 0.055, 0.87)
      const eyeR = new THREE.Mesh(porpoiseEyeGeo, porpoiseDarkMat)
      eyeR.position.set(-0.185, 0.055, 0.87)
      const glintL = new THREE.Mesh(porpoiseEyeGlintGeo, porpoiseGlintMat)
      glintL.position.set(0.203, 0.068, 0.888)
      const glintR = new THREE.Mesh(porpoiseEyeGlintGeo, porpoiseGlintMat)
      glintR.position.set(-0.203, 0.068, 0.888)
      pPivot.add(eyeL, eyeR, glintL, glintR)

      // 舒展弧形胸鳍
      const flipL = new THREE.Mesh(porpoiseFlipperGeo, porpoiseRidgeMat)
      flipL.position.set(0.30, -0.09, 0.36)
      flipL.rotation.set(0.08, -0.38, -0.34)
      const flipR = new THREE.Mesh(porpoiseFlipperGeo, porpoiseRidgeMat)
      flipR.position.set(-0.30, -0.09, 0.36)
      flipR.rotation.set(0.08, 0.38, 0.34)
      pPivot.add(flipL, flipR)

      // 宽阔水平新月尾叶（上下拍打）
      const flukePivot = new THREE.Group()
      flukePivot.position.set(0, 0, -1.10)
      flukePivot.add(new THREE.Mesh(porpoiseFlukesGeo, porpoiseRidgeMat))
      pPivot.add(flukePivot)

      // 黄金前景开阔江心湾 (x: -4.4..+3.8, z: +2.6..+6.2)，彻底脱离桥墩与两岸遮挡！
      const hx = -0.3
      const hz = p === 0 ? 4.35 : 4.65
      const rx = p === 0 ? 4.0 : 3.45
      const rz = p === 0 ? 1.25 : 1.05
      const startAng = p === 0 ? 1.15 : 4.25
      const ix = hx + Math.cos(startAng) * rx
      const iz = hz + Math.sin(startAng) * rz
      pRoot.position.set(ix, -0.26, iz)
      fishGroup.add(pRoot)

      heroCreatures.push({
        kind: 'porpoise',
        root: pRoot,
        bodyPivot: pPivot,
        homeX: hx,
        homeZ: hz,
        orbitRx: rx,
        orbitRz: rz,
        angle: startAng,
        angularVel: (p === 0 ? 1 : -1) * 0.36,
        baseDepth: -0.26,
        phase: p * 2.8,
        prevX: ix,
        prevZ: iz,
        tail: flukePivot,
        breachCooldown: p === 0 ? 0.5 : 1.95,
        breachProgress: -1,
        breachStartX: ix,
        breachStartZ: iz,
        breachDirX: 1,
        breachDirZ: 0,
        breachSpan: 3.1,
        breachHeight: 1.26,
        breachSpeed: 0.86,
        breachGoldSplash: false,
      })
    }
  } else if (activeFishery === 'duanqiao') {
    // ❄️ 杭州·断桥残雪：前景开阔西湖镜面湾 (x: -7..+7, z: +2.6..+9.2) + 断桥拱洞正下方水道 (x: -2.2..+2.2, z: -2.2..+3.5)
    // 红白/金白飘逸西湖锦鲤 + 花斑宋嫂鳜鱼 + 一对紧邻断桥前方湖面画 8 字的 1.28x 彩色 3D 鸳鸯
    const koiBodyGeo = trackGeo(createKoiBodyGeometry())
    const koiTailGeo = trackGeo(createFlowingKoiTailGeometry())
    const mandarinBodyGeo = trackGeo(createMandarinFishBodyGeometry())
    const broadTailGeo = trackGeo(createBroadTailGeometry())
    const pecFinGeo = trackGeo(createPectoralFinGeometry())
    const koiPatchGeo = trackGeo(new THREE.SphereGeometry(0.068, 8, 6))
    koiPatchGeo.scale(0.86, 0.44, 1.38)
    const spotBandGeo = trackGeo(new THREE.BoxGeometry(0.115, 0.15, 0.036))

    const koiWhiteMat = makeFishMat('#fffefb', { emissive: '#fff7ed', emissiveIntensity: 0.32, roughness: 0.18 })
    const koiRedMat = makeFishMat('#ef3340', { emissive: '#f43f5e', emissiveIntensity: 0.34, roughness: 0.2 })
    const koiGoldMat = makeFishMat('#fbbf24', { emissive: '#f59e0b', emissiveIntensity: 0.36, roughness: 0.18 })
    const koiVeilMat = makeFishMat('#fffaf0', {
      emissive: '#fef3c7',
      emissiveIntensity: 0.28,
      roughness: 0.26,
      doubleSide: true,
      transparent: true,
      opacity: 0.9,
    })
    const koiGoldVeilMat = makeFishMat('#fde68a', {
      emissive: '#fbbf24',
      emissiveIntensity: 0.3,
      roughness: 0.26,
      doubleSide: true,
      transparent: true,
      opacity: 0.9,
    })

    const mandarinBodyMat = makeFishMat('#d4b05d', {
      emissive: '#a67f2e',
      emissiveIntensity: 0.24,
      roughness: 0.24,
      metalness: 0.2,
    })
    const mandarinSpotMat = makeFishMat('#46522e', {
      emissive: '#2c361d',
      emissiveIntensity: 0.14,
      roughness: 0.32,
    })
    const mandarinFinMat = makeFishMat('#e2c77d', {
      emissive: '#b59344',
      emissiveIntensity: 0.22,
      doubleSide: true,
    })

    // 断桥水域编排：zone 0 穿过断桥拱洞正下方水道 (x:-2.2..+2.2, z:-2.2..+3.5)；
    // zone 1 & 2 绕行三潭印月石塔与前景西湖镜面湾 (x:-7..+7, z:+2.6..+9.2)
    const duanqiaoZoneConfig = (idx: number) => {
      const zone = idx % 3
      const u1 = hashUnit(`dq-z1:${idx}`, 13)
      const u2 = hashUnit(`dq-z2:${idx}`, 29)
      const schoolIdx = Math.floor(idx / 3)
      const startAngle = (schoolIdx * 1.38 + (idx % 3) * 0.26) % TAU
      if (zone === 0) {
        // 断桥拱洞正下方穿桥通道
        return {
          homeX: (u1 - 0.5) * 0.45,
          homeZ: 0.72 + (u2 - 0.5) * 0.25,
          orbitRx: 1.0 + u1 * 0.62,
          orbitRz: 2.15 + u2 * 0.42,
          startAngle,
          angularDir: (schoolIdx % 2 === 0 ? 1 : -1) as 1 | -1,
          wobbleAmp: 0.16,
        }
      }
      if (zone === 1) {
        // 断桥前方与三潭印月石塔周围清透湖湾
        return {
          homeX: (u1 - 0.5) * 2.4,
          homeZ: 5.55 + (u2 - 0.5) * 0.5,
          orbitRx: 2.6 + u2 * 2.2,
          orbitRz: 1.55 + u1 * 0.95,
          startAngle,
          angularDir: (schoolIdx % 2 === 0 ? -1 : 1) as 1 | -1,
          wobbleAmp: 0.22,
        }
      }
      // 西湖开阔前景镜面湾大环游
      return {
        homeX: 0,
        homeZ: 5.9,
        orbitRx: 4.8 + u1 * 1.55,
        orbitRz: 2.1 + u2 * 0.72,
        startAngle,
        angularDir: (schoolIdx % 2 === 0 ? 1 : -1) as 1 | -1,
        wobbleAmp: 0.22,
      }
    }

    // 14 条红白 / 金白飘逸西湖锦鲤
    for (let i = 0; i < 14; i += 1) {
      const isGold = i % 3 === 1
      const scale = 1.08 + hashUnit(`dq-koi:${i}`, 23) * 0.48
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(koiBodyGeo, koiWhiteMat))

      const patchMat = isGold ? koiGoldMat : koiRedMat
      const patch1 = new THREE.Mesh(koiPatchGeo, patchMat)
      patch1.position.set(0, 0.056, 0.10)
      const patch2 = new THREE.Mesh(koiPatchGeo, patchMat)
      patch2.position.set(0.01, 0.05, -0.05)
      patch2.scale.set(0.82, 0.9, 0.95)
      root.add(patch1, patch2)

      const tail = new THREE.Mesh(koiTailGeo, isGold ? koiGoldVeilMat : koiVeilMat)
      tail.position.set(0, 0, -0.24)
      root.add(tail)

      const leftPec = new THREE.Mesh(pecFinGeo, isGold ? koiGoldVeilMat : koiVeilMat)
      leftPec.position.set(0.05, -0.02, 0.09)
      const rightPec = new THREE.Mesh(pecFinGeo, isGold ? koiGoldVeilMat : koiVeilMat)
      rightPec.position.set(-0.05, -0.02, 0.09)
      rightPec.scale.x = -1
      root.add(leftPec, rightPec)

      const dorsal = new THREE.Mesh(dorsalGeo, patchMat)
      dorsal.position.set(0, 0.075, 0.0)
      dorsal.scale.set(0.85, 0.95, 1.45)
      root.add(dorsal)

      const cfg = duanqiaoZoneConfig(i)
      pushSchoolFish(i, root, tail, {
        ...cfg,
        leftPec,
        rightPec,
        speedScale: 0.94,
        depthMin: -0.12,
        depthSpread: 0.12,
        tailFreq: 6.2,
        tailAmp: 0.54,
        useTerrainClamp: false,
      })
    }

    // 10 条花斑宋嫂鳜鱼
    for (let i = 0; i < 10; i += 1) {
      const scale = 1.1 + hashUnit(`dq-guiyu:${i}`, 31) * 0.44
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(mandarinBodyGeo, mandarinBodyMat))

      const band1 = new THREE.Mesh(spotBandGeo, mandarinSpotMat)
      band1.position.set(0, 0.015, 0.07)
      const band2 = new THREE.Mesh(spotBandGeo, mandarinSpotMat)
      band2.position.set(0, 0.015, -0.03)
      band2.scale.set(0.9, 0.95, 1.1)
      const band3 = new THREE.Mesh(spotBandGeo, mandarinSpotMat)
      band3.position.set(0, 0.01, -0.12)
      band3.scale.set(0.7, 0.76, 0.9)
      root.add(band1, band2, band3)

      const tail = new THREE.Mesh(broadTailGeo, mandarinFinMat)
      tail.position.set(0, 0, -0.22)
      root.add(tail)

      const dorsal = new THREE.Mesh(dorsalGeo, mandarinSpotMat)
      dorsal.position.set(0, 0.125, 0.01)
      dorsal.scale.set(1.0, 1.15, 1.65)
      root.add(dorsal)

      const cfg = duanqiaoZoneConfig(14 + i)
      pushSchoolFish(14 + i, root, tail, {
        ...cfg,
        speedScale: 0.86,
        depthMin: -0.16,
        depthSpread: 0.14,
        tailFreq: 6.6,
        useTerrainClamp: false,
      })
    }

    // 一对放大至 ~1.28x、紧邻断桥前方西湖水面 (x: -3.5..+3.5, z: +2.8..+6.4) 并肩画 8 字的彩色 3D 鸳鸯
    const duckBodyGeo = trackGeo(createWaterfowlBodyGeometry())
    const duckSailGeo = trackGeo(createDuckSailFeatherGeometry())
    const duckHeadGeo = trackGeo(new THREE.SphereGeometry(0.148, 12, 10))
    const duckCrestGeo = trackGeo(new THREE.ConeGeometry(0.082, 0.27, 7))
    duckCrestGeo.rotateX(-Math.PI * 0.62)
    const duckBeakGeo = trackGeo(new THREE.ConeGeometry(0.044, 0.15, 6))
    duckBeakGeo.rotateX(Math.PI / 2)
    const duckWingSideGeo = trackGeo(new THREE.SphereGeometry(0.155, 10, 8))
    duckWingSideGeo.scale(0.46, 0.74, 1.58)
    const duckShoulderBarGeo = trackGeo(new THREE.BoxGeometry(0.036, 0.15, 0.05))
    const duckTailGeo = trackGeo(new THREE.ConeGeometry(0.068, 0.24, 6))
    duckTailGeo.rotateX(-Math.PI * 0.36)
    const duckEyeGeo = trackGeo(new THREE.SphereGeometry(0.022, 6, 6))
    const duckWakeGeo = trackGeo(new THREE.RingGeometry(0.34, 0.44, 24))
    duckWakeGeo.rotateX(-Math.PI / 2)

    const drakeChestMat = makeFishMat('#b93d2b', { emissive: '#9a3412', emissiveIntensity: 0.2, roughness: 0.4 })
    const drakeFlankMat = makeFishMat('#f8d58a', { emissive: '#eab308', emissiveIntensity: 0.22, roughness: 0.38 })
    const drakeSailMat = makeFishMat('#ff8418', { emissive: '#fb923c', emissiveIntensity: 0.42, roughness: 0.3 })
    const drakeCrestMat = makeFishMat('#059669', { emissive: '#10b981', emissiveIntensity: 0.36, roughness: 0.24, metalness: 0.3 })
    const drakeWhiteStripeMat = makeFishMat('#ffffff', { emissive: '#f8fafc', emissiveIntensity: 0.3, roughness: 0.3 })
    const drakeBeakMat = makeFishMat('#ef4444', { emissive: '#f43f5e', emissiveIntensity: 0.28, roughness: 0.26 })

    const henBodyMat = makeFishMat('#96887c', { emissive: '#645c54', emissiveIntensity: 0.16, roughness: 0.48 })
    const henBreastMat = makeFishMat('#e2d8cc', { emissive: '#b5ada4', emissiveIntensity: 0.16, roughness: 0.46 })
    const henWingMat = makeFishMat('#73665b', { emissive: '#4b443e', emissiveIntensity: 0.14, roughness: 0.5 })
    const henBeakMat = makeFishMat('#be9583', { emissiveIntensity: 0.1, roughness: 0.38 })
    const birdEyeMat = makeFishMat('#0f172a', { emissiveIntensity: 0.04, roughness: 0.15 })

    // 紧邻断桥前方湖面黄金视域 (x: -3.5..+3.5, z: +2.8..+6.4)
    const fig8CenterX = 0.0
    const fig8CenterZ = 4.6
    const fig8Rx = 2.75
    const fig8Rz = 1.26

    for (let d = 0; d < 2; d += 1) {
      const isDrake = d === 0
      const dRoot = new THREE.Group()
      dRoot.scale.setScalar(isDrake ? 1.32 : 1.24)
      const dPivot = new THREE.Group()
      dRoot.add(dPivot)

      // 躯干与胸腹
      dPivot.add(new THREE.Mesh(duckBodyGeo, isDrake ? drakeFlankMat : henBodyMat))
      const breast = new THREE.Mesh(duckHeadGeo, isDrake ? drakeChestMat : henBreastMat)
      breast.position.set(0, -0.01, 0.22)
      breast.scale.set(1.24, 1.04, 1.06)
      dPivot.add(breast)

      // 侧翼与翘尾
      const wingL = new THREE.Mesh(duckWingSideGeo, isDrake ? drakeChestMat : henWingMat)
      wingL.position.set(0.175, 0.05, -0.02)
      const wingR = new THREE.Mesh(duckWingSideGeo, isDrake ? drakeChestMat : henWingMat)
      wingR.position.set(-0.175, 0.05, -0.02)
      dPivot.add(wingL, wingR)

      const tailFeather = new THREE.Mesh(duckTailGeo, isDrake ? drakeCrestMat : henWingMat)
      tailFeather.position.set(0, 0.125, -0.41)
      dPivot.add(tailFeather)

      // 雄鸳鸯标志性高挑发光金橙双帆羽 + 鲜明胸侧白条纹
      if (isDrake) {
        const sailL = new THREE.Mesh(duckSailGeo, drakeSailMat)
        sailL.position.set(0.115, 0.115, -0.10)
        sailL.rotation.set(0.08, 0.15, -0.18)
        sailL.scale.setScalar(1.12)
        const sailR = new THREE.Mesh(duckSailGeo, drakeSailMat)
        sailR.position.set(-0.115, 0.115, -0.10)
        sailR.rotation.set(0.08, -0.15, 0.18)
        sailR.scale.setScalar(1.12)

        const barL = new THREE.Mesh(duckShoulderBarGeo, drakeWhiteStripeMat)
        barL.position.set(0.20, 0.03, 0.14)
        const barR = new THREE.Mesh(duckShoulderBarGeo, drakeWhiteStripeMat)
        barR.position.set(-0.20, 0.03, 0.14)
        dPivot.add(sailL, sailR, barL, barR)
      }

      // 头部、翠绿羽冠、眼纹与红喙
      const neckGroup = new THREE.Group()
      neckGroup.position.set(0, 0.195, 0.26)
      const head = new THREE.Mesh(duckHeadGeo, isDrake ? drakeCrestMat : henBodyMat)
      neckGroup.add(head)

      if (isDrake) {
        const crest = new THREE.Mesh(duckCrestGeo, drakeCrestMat)
        crest.position.set(0, 0.068, -0.13)
        neckGroup.add(crest)
        const stripe = new THREE.Mesh(duckHeadGeo, drakeWhiteStripeMat)
        stripe.position.set(0, 0.042, 0.01)
        stripe.scale.set(1.08, 0.36, 0.92)
        neckGroup.add(stripe)
      } else {
        const eyeRing = new THREE.Mesh(duckHeadGeo, drakeWhiteStripeMat)
        eyeRing.position.set(0, 0.032, 0.02)
        eyeRing.scale.set(1.05, 0.25, 0.45)
        neckGroup.add(eyeRing)
      }

      const beak = new THREE.Mesh(duckBeakGeo, isDrake ? drakeBeakMat : henBeakMat)
      beak.position.set(0, -0.02, 0.175)
      neckGroup.add(beak)

      const eyeL = new THREE.Mesh(duckEyeGeo, birdEyeMat)
      eyeL.position.set(0.108, 0.035, 0.082)
      const eyeR = new THREE.Mesh(duckEyeGeo, birdEyeMat)
      eyeR.position.set(-0.108, 0.035, 0.082)
      neckGroup.add(eyeL, eyeR)
      dPivot.add(neckGroup)

      // 3 层柔和西湖静水涟漪环（放入 fishGroup 保持水平贴水）
      const wakeRings: THREE.Mesh[] = []
      for (let r = 0; r < 3; r += 1) {
        const wMat = trackMat(
          new THREE.MeshBasicMaterial({
            color: '#f0fdfa',
            transparent: true,
            opacity: 0.34,
            side: THREE.DoubleSide,
            depthWrite: false,
          }),
        )
        const wMesh = new THREE.Mesh(duckWakeGeo, wMat)
        wMesh.position.set(fig8CenterX, 0.026, fig8CenterZ)
        wMesh.renderOrder = 3
        fishGroup.add(wMesh)
        wakeRings.push(wMesh)
      }

      dRoot.position.set(fig8CenterX, 0.02, fig8CenterZ)
      fishGroup.add(dRoot)

      heroCreatures.push({
        kind: 'mandarin-duck',
        root: dRoot,
        bodyPivot: dPivot,
        homeX: fig8CenterX,
        homeZ: fig8CenterZ,
        orbitRx: fig8Rx,
        orbitRz: fig8Rz,
        angle: 0.45,
        angularVel: 0.34,
        baseDepth: 0.02,
        phase: d * 1.15,
        prevX: fig8CenterX,
        prevZ: fig8CenterZ,
        neckGroup,
        wakeRings,
        pairOffsetSide: isDrake ? 1 : -1,
        pairOffsetAlong: isDrake ? 0.16 : -0.16,
        breachCooldown: 0,
        breachProgress: -1,
        breachStartX: 0,
        breachStartZ: 0,
        breachDirX: 0,
        breachDirZ: 1,
        breachSpan: 0,
        breachHeight: 0,
        breachSpeed: 0,
        breachGoldSplash: false,
      })
    }
  } else if (activeFishery === 'huanghe') {
    // 🐉 陕晋·黄河钓场：东西赤红黄土峡谷奔腾黄河河道 (x: -3.6..+3.6, z: -4.2..+9.2)
    // 龙门石牌坊正横跨 x = 0, z = +1.8 (水门净宽 5.2m、净高 3.8m)
    // 2 条 1.32x 金鳞红尾英雄大鲤鱼从 z=+4.6 起跳，经 (x=±0.7, z=+1.8, y=+2.6) 凌空跃过龙门，落回 z=-1.2 激起耀眼金花！
    const catfishBodyGeo = trackGeo(createCatfishBodyGeometry())
    const barbelLGeo = trackGeo(createCatfishBarbelGeometry(1))
    const barbelRGeo = trackGeo(createCatfishBarbelGeometry(-1))
    const koiBodyGeo = trackGeo(createKoiBodyGeometry())
    const koiTailGeo = trackGeo(createFlowingKoiTailGeometry())
    const broadTailGeo = trackGeo(createBroadTailGeometry())
    const pecFinGeo = trackGeo(createPectoralFinGeometry())
    const bellyGeo = trackGeo(new THREE.SphereGeometry(0.064, 8, 6))
    bellyGeo.scale(1.18, 0.45, 1.95)
    const carpScalePatchGeo = trackGeo(new THREE.SphereGeometry(0.075, 10, 8))
    carpScalePatchGeo.scale(0.88, 0.5, 1.6)
    const carpScaleRowGeo = trackGeo(new THREE.SphereGeometry(0.036, 7, 6))
    carpScaleRowGeo.scale(1.35, 0.42, 0.95)

    const catBackMat = makeFishMat('#574836', {
      emissive: '#3b2d1d',
      emissiveIntensity: 0.2,
      roughness: 0.24,
      metalness: 0.18,
    })
    const catBellyMat = makeFishMat('#d4ba92', {
      emissive: '#9c7d52',
      emissiveIntensity: 0.18,
      roughness: 0.28,
    })
    const catBarbelMat = makeFishMat('#826644', {
      emissive: '#574229',
      emissiveIntensity: 0.16,
      roughness: 0.34,
    })
    const catFinMat = makeFishMat('#6d5c44', {
      emissive: '#443726',
      emissiveIntensity: 0.16,
      doubleSide: true,
    })

    const carpGoldMat = makeFishMat('#f7be38', {
      emissive: '#d97706',
      emissiveIntensity: 0.36,
      roughness: 0.16,
      metalness: 0.52,
    })
    const carpCrownGoldMat = makeFishMat('#ffe169', {
      emissive: '#f59e0b',
      emissiveIntensity: 0.56,
      roughness: 0.12,
      metalness: 0.68,
    })
    const carpScaleGlintMat = makeFishMat('#fff3b0', {
      emissive: '#fbbf24',
      emissiveIntensity: 0.62,
      roughness: 0.1,
      metalness: 0.78,
    })
    const carpRedTailMat = makeFishMat('#e11d48', {
      emissive: '#fb295a',
      emissiveIntensity: 0.48,
      roughness: 0.18,
      doubleSide: true,
    })
    const carpAmberFinMat = makeFishMat('#fb923c', {
      emissive: '#f97316',
      emissiveIntensity: 0.34,
      doubleSide: true,
    })

    const buildYellowRiverCarp = (scale: number, heroic: boolean) => {
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(koiBodyGeo, heroic ? carpCrownGoldMat : carpGoldMat))

      const goldBack = new THREE.Mesh(carpScalePatchGeo, heroic ? carpScaleGlintMat : carpAmberFinMat)
      goldBack.position.set(0, 0.054, 0.04)
      root.add(goldBack)

      // 英雄跃龙门金鲤增加闪耀金鳞脊纹，凌空日光下鳞光熠熠
      if (heroic) {
        for (let s = 0; s < 4; s += 1) {
          const glint = new THREE.Mesh(carpScaleRowGeo, carpScaleGlintMat)
          glint.position.set(0, 0.068 - s * 0.004, 0.14 - s * 0.085)
          root.add(glint)
        }
      }

      // 标志性绯红飘逸大尾鳍与背鳍（英雄鱼尾羽更宽大舒展）
      const tail = new THREE.Mesh(koiTailGeo, carpRedTailMat)
      tail.position.set(0, 0, -0.24)
      if (heroic) tail.scale.set(1.18, 1.24, 1.26)
      root.add(tail)

      const dorsal = new THREE.Mesh(dorsalGeo, carpRedTailMat)
      dorsal.position.set(0, 0.084, 0.0)
      dorsal.scale.set(heroic ? 1.1 : 0.95, heroic ? 1.28 : 1.1, heroic ? 1.75 : 1.55)
      root.add(dorsal)

      const leftPec = new THREE.Mesh(pecFinGeo, heroic ? carpRedTailMat : carpAmberFinMat)
      leftPec.position.set(0.054, -0.022, 0.09)
      if (heroic) leftPec.scale.setScalar(1.22)
      const rightPec = new THREE.Mesh(pecFinGeo, heroic ? carpRedTailMat : carpAmberFinMat)
      rightPec.position.set(-0.054, -0.022, 0.09)
      rightPec.scale.set(heroic ? -1.22 : -1, heroic ? 1.22 : 1, heroic ? 1.22 : 1)
      root.add(leftPec, rightPec)

      // 精致金鲤口须
      const bL = new THREE.Mesh(barbelLGeo, heroic ? carpScaleGlintMat : carpAmberFinMat)
      bL.position.set(0.036, -0.01, 0.24)
      bL.scale.setScalar(heroic ? 0.56 : 0.45)
      const bR = new THREE.Mesh(barbelRGeo, heroic ? carpScaleGlintMat : carpAmberFinMat)
      bR.position.set(-0.036, -0.01, 0.24)
      bR.scale.setScalar(heroic ? 0.56 : 0.45)
      root.add(bL, bR)

      return { root, tail, leftPec, rightPec }
    }

    // 峡谷急流河道分布 (x: -3.4..+3.4, z: -3.5..+8.8)，穿过龙门石牌坊 (z=+1.8) 时严格保持 |x| <= 2.25 零穿模
    const huangheChannelConfig = (idx: number) => {
      const u1 = hashUnit(`hh-c1:${idx}`, 13)
      const u2 = hashUnit(`hh-c2:${idx}`, 29)
      const isSouthPool = idx % 5 < 2
      const startAngle = (idx * 0.74) % TAU
      if (isSouthPool) {
        // 龙门前方急流峡谷深潭 (x: -3.1..+3.1, z: +2.8..+8.4)
        return {
          homeX: (u1 - 0.5) * 0.7,
          homeZ: 5.55 + (u2 - 0.5) * 0.5,
          orbitRx: 1.05 + u1 * 1.45,
          orbitRz: 1.55 + u2 * 1.0,
          startAngle,
          angularDir: (idx % 2 === 0 ? 1 : -1) as 1 | -1,
          wobbleAmp: 0.18,
        }
      }
      // 纵贯龙门水门的奔腾主河道 (x: -2.2..+2.2, z: -3.2..+8.2)
      return {
        homeX: (u1 - 0.5) * 0.35,
        homeZ: 2.45 + (u2 - 0.5) * 0.4,
        orbitRx: 0.65 + u1 * 1.15,
        orbitRz: 3.25 + u2 * 1.95,
        startAngle,
        angularDir: (idx % 2 === 0 ? 1 : -1) as 1 | -1,
        wobbleAmp: 0.18,
      }
    }

    // 8 条浑厚滑溜、带长须的黄河大鲶鱼在峡谷急流逆流摆尾穿梭
    for (let i = 0; i < 8; i += 1) {
      const scale = 1.24 + hashUnit(`hh-cat:${i}`, 19) * 0.42
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(catfishBodyGeo, catBackMat))

      const belly = new THREE.Mesh(bellyGeo, catBellyMat)
      belly.position.set(0, -0.045, 0.06)
      root.add(belly)

      // 4 根标志性舒展长须（2 长上须 + 2 短下须）
      const upperL = new THREE.Mesh(barbelLGeo, catBarbelMat)
      upperL.position.set(0.075, -0.005, 0.28)
      const upperR = new THREE.Mesh(barbelRGeo, catBarbelMat)
      upperR.position.set(-0.075, -0.005, 0.28)
      const lowerL = new THREE.Mesh(barbelLGeo, catBarbelMat)
      lowerL.position.set(0.055, -0.035, 0.27)
      lowerL.scale.setScalar(0.62)
      const lowerR = new THREE.Mesh(barbelRGeo, catBarbelMat)
      lowerR.position.set(-0.055, -0.035, 0.27)
      lowerR.scale.setScalar(0.62)
      root.add(upperL, upperR, lowerL, lowerR)

      const tail = new THREE.Mesh(broadTailGeo, catFinMat)
      tail.position.set(0, 0, -0.34)
      root.add(tail)

      const leftPec = new THREE.Mesh(pecFinGeo, catFinMat)
      leftPec.position.set(0.092, -0.025, 0.14)
      const rightPec = new THREE.Mesh(pecFinGeo, catFinMat)
      rightPec.position.set(-0.092, -0.025, 0.14)
      rightPec.scale.x = -1
      root.add(leftPec, rightPec)

      const cfg = huangheChannelConfig(i)
      pushSchoolFish(i, root, tail, {
        ...cfg,
        leftPec,
        rightPec,
        speedScale: 1.02,
        depthMin: -0.19,
        depthSpread: 0.16,
        tailFreq: 8.6,
        tailAmp: 0.54,
        useTerrainClamp: false,
      })
    }

    // 14 条金鳞红尾黄河大鲤鱼在峡谷急流河道内逆流穿梭
    for (let i = 0; i < 14; i += 1) {
      const scale = 1.12 + hashUnit(`hh-carp:${i}`, 31) * 0.44
      const carp = buildYellowRiverCarp(scale, false)
      const cfg = huangheChannelConfig(8 + i)
      pushSchoolFish(8 + i, carp.root, carp.tail, {
        ...cfg,
        leftPec: carp.leftPec,
        rightPec: carp.rightPec,
        speedScale: 1.18,
        depthMin: -0.14,
        depthSpread: 0.14,
        tailFreq: 9.6,
        tailAmp: 0.56,
        useTerrainClamp: false,
      })
    }

    // 2 条放大 1.32x 的英雄黄河大鲤鱼：精准对准龙门石牌坊 (x = ±0.7, z = +1.8, y = +2.6) 高抛物线交替飞跃！
    for (let m = 0; m < 2; m += 1) {
      const heroCarp = buildYellowRiverCarp(m === 0 ? 2.52 : 2.42, true)
      const cRoot = new THREE.Group()
      cRoot.add(heroCarp.root)
      const leapSide: 1 | -1 = m === 0 ? -1 : 1
      const leapLaneX = leapSide * 0.7
      // 交错初始进度：第 1 条开场约 0.5s 即腾空跃龙门，第 2 条间隔半周期交替接力
      const initReturn = m === 0 ? 0.86 : 0.36
      const ix = leapLaneX + leapSide * 1.32 * 0.5 * (1 - Math.cos(initReturn * TAU))
      const iz = -1.2 + 5.8 * initReturn - 2.4 * Math.sin(initReturn * TAU)
      cRoot.position.set(ix, -0.24, iz)
      fishGroup.add(cRoot)

      heroCreatures.push({
        kind: 'carp-dragon-leap',
        root: cRoot,
        bodyPivot: heroCarp.root,
        homeX: leapLaneX,
        homeZ: 1.8,
        orbitRx: 1.32,
        orbitRz: 3.4,
        angle: 0,
        angularVel: 0,
        baseDepth: -0.24,
        phase: m * 3.1,
        prevX: ix,
        prevZ: iz,
        tail: heroCarp.tail,
        leftPec: heroCarp.leftPec,
        rightPec: heroCarp.rightPec,
        breachCooldown: 0,
        breachProgress: -1,
        breachStartX: leapLaneX,
        breachStartZ: 4.6,
        breachDirX: 0,
        breachDirZ: -1,
        breachSpan: 5.8,
        breachHeight: 2.86, // sin(0.483*PI)*2.86 - 0.26 = +2.60m 正好凌空穿过龙门石牌坊 (净高 3.8m)
        breachSpeed: 0.68,
        breachGoldSplash: true,
        returnProgress: initReturn,
        returnSpeed: 0.28,
        leapLaneX,
        leapSide,
      })
    }
  } else {
    // 💎 新疆·赛里木湖：月牙草甸南东侧广阔蓝宝石镜面湖湾 (x: -7..+9, z: +2.0..+10.5，S 弯栈道终点 (+5.2, +3.2))
    // 银白透亮高白鲑 + 金背斑点天山金鳟 + 2 只 1.35x 优雅划水 3D 白天鹅（修长 S 曲颈、红黑喙、层叠微展白翼、柔白 V 形微浪）
    const torpedoBodyGeo = trackGeo(createTorpedoBodyGeometry())
    const koiBodyGeo = trackGeo(createKoiBodyGeometry())
    const pecFinGeo = trackGeo(createPectoralFinGeometry())
    const ridgeGeo = trackGeo(new THREE.SphereGeometry(0.052, 8, 6))
    ridgeGeo.scale(0.64, 0.46, 2.65)
    const spotGeo = trackGeo(new THREE.SphereGeometry(0.024, 6, 6))

    const whitefishSilverMat = makeFishMat('#f2fbff', {
      emissive: '#bae6fd',
      emissiveIntensity: 0.36,
      roughness: 0.12,
      metalness: 0.5,
    })
    const whitefishBackMat = makeFishMat('#7dd3fc', {
      emissive: '#38bdf8',
      emissiveIntensity: 0.28,
      roughness: 0.16,
      metalness: 0.38,
    })
    const whitefishFinMat = makeFishMat('#e6f5ff', {
      emissive: '#bae6fd',
      emissiveIntensity: 0.3,
      doubleSide: true,
      transparent: true,
      opacity: 0.88,
    })

    const goldTroutBackMat = makeFishMat('#fbbf24', {
      emissive: '#f59e0b',
      emissiveIntensity: 0.38,
      roughness: 0.16,
      metalness: 0.42,
    })
    const goldTroutSideMat = makeFishMat('#fef9c3', {
      emissive: '#fde68a',
      emissiveIntensity: 0.28,
      roughness: 0.18,
      metalness: 0.32,
    })
    const goldTroutSpotMat = makeFishMat('#92400e', {
      emissive: '#78350f',
      emissiveIntensity: 0.14,
      roughness: 0.28,
    })
    const goldTroutFinMat = makeFishMat('#fb923c', {
      emissive: '#f97316',
      emissiveIntensity: 0.3,
      doubleSide: true,
    })

    // 赛里木湖水域分布：蓝宝石浅湾 (x: -7..+9, z: +2.0..+10.5) + S 弯木栈道下方 (+5.2, +3.2)
    const sailimuBayConfig = (idx: number) => {
      const isBoardwalkZone = idx % 5 < 2
      const u1 = hashUnit(`slm-b1:${idx}`, 13)
      const u2 = hashUnit(`slm-b2:${idx}`, 29)
      const schoolIdx = Math.floor(idx / 3)
      const startAngle = (schoolIdx * 1.35 + (idx % 3) * 0.25) % TAU
      if (isBoardwalkZone) {
        // S 弯木栈道终点 (+5.2, +3.2) 周边与东侧浅湾 (x: +1.0..+8.4, z: +2.2..+8.3)
        return {
          homeX: 4.65 + (u1 - 0.5) * 1.2,
          homeZ: 5.25 + (u2 - 0.5) * 0.8,
          orbitRx: 1.9 + u1 * 1.65,
          orbitRz: 1.75 + u2 * 1.05,
          startAngle,
          angularDir: (schoolIdx % 2 === 0 ? 1 : -1) as 1 | -1,
          wobbleAmp: 0.22,
        }
      }
      // 广阔蓝宝石前景镜面主湾 (x: -6.6..+5.0, z: +2.5..+9.8)
      return {
        homeX: -0.8 + (u1 - 0.5) * 1.6,
        homeZ: 6.2 + (u2 - 0.5) * 0.8,
        orbitRx: 2.6 + u1 * 2.8,
        orbitRz: 1.75 + u2 * 1.55,
        startAngle,
        angularDir: (schoolIdx % 2 === 0 ? -1 : 1) as 1 | -1,
        wobbleAmp: 0.24,
      }
    }

    // 15 条冰川冷水银白透亮高白鲑
    for (let i = 0; i < 15; i += 1) {
      const scale = 1.02 + hashUnit(`slm-wf:${i}`, 19) * 0.44
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(torpedoBodyGeo, whitefishSilverMat))

      const iceBack = new THREE.Mesh(ridgeGeo, whitefishBackMat)
      iceBack.position.set(0, 0.042, 0.01)
      root.add(iceBack)

      const tail = new THREE.Mesh(fishTailGeo, whitefishFinMat)
      tail.position.set(0, 0, -0.30)
      root.add(tail)

      const dorsal = new THREE.Mesh(dorsalGeo, whitefishFinMat)
      dorsal.position.set(0, 0.088, 0.01)
      root.add(dorsal)

      const cfg = sailimuBayConfig(i)
      pushSchoolFish(i, root, tail, {
        ...cfg,
        speedScale: 1.12,
        depthMin: -0.12,
        depthSpread: 0.13,
        tailFreq: 8.8,
        useTerrainClamp: false,
      })
    }

    // 10 条金背斑点天山金鳟
    for (let i = 0; i < 10; i += 1) {
      const scale = 1.06 + hashUnit(`slm-gt:${i}`, 29) * 0.46
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(koiBodyGeo, goldTroutSideMat))

      const goldBack = new THREE.Mesh(ridgeGeo, goldTroutBackMat)
      goldBack.position.set(0, 0.048, 0.01)
      root.add(goldBack)

      for (let sp = 0; sp < 3; sp += 1) {
        const dot = new THREE.Mesh(spotGeo, goldTroutSpotMat)
        dot.position.set(0, 0.068, 0.09 - sp * 0.09)
        root.add(dot)
      }

      const tail = new THREE.Mesh(fishTailGeo, goldTroutFinMat)
      tail.position.set(0, 0, -0.24)
      root.add(tail)

      const dorsal = new THREE.Mesh(dorsalGeo, goldTroutBackMat)
      dorsal.position.set(0, 0.084, 0.01)
      root.add(dorsal)

      const leftPec = new THREE.Mesh(pecFinGeo, goldTroutFinMat)
      leftPec.position.set(0.048, -0.02, 0.08)
      const rightPec = new THREE.Mesh(pecFinGeo, goldTroutFinMat)
      rightPec.position.set(-0.048, -0.02, 0.08)
      rightPec.scale.x = -1
      root.add(leftPec, rightPec)

      const cfg = sailimuBayConfig(15 + i)
      pushSchoolFish(15 + i, root, tail, {
        ...cfg,
        leftPec,
        rightPec,
        speedScale: 1.02,
        depthMin: -0.14,
        depthSpread: 0.14,
        tailFreq: 7.8,
        useTerrainClamp: false,
      })
    }

    // 2 只放大至 ~1.35x 的优雅 3D 白天鹅：位于前景蓝宝石镜面黄金位 (x: -4.5..+3.8, z: +3.2..+8.0)
    // 雕塑修长渐细 S 曲颈、标志性红黑喙、三层微微蓬起展开的白羽翼，缓缓交错划水带出柔白 V 形微浪！
    const swanBodyGeo = trackGeo(createWaterfowlBodyGeometry())
    const swanNeckGeo = trackGeo(createSwanNeckGeometry())
    const swanWingGeo = trackGeo(createSwanWingPlumeGeometry())
    const swanVWakeArmGeo = trackGeo(createSwanVWakeArmGeometry())
    const swanHeadGeo = trackGeo(new THREE.SphereGeometry(0.112, 12, 10))
    swanHeadGeo.scale(0.86, 0.9, 1.18)
    const swanBeakGeo = trackGeo(new THREE.ConeGeometry(0.04, 0.175, 7))
    swanBeakGeo.rotateX(Math.PI / 2)
    const swanBeakTipGeo = trackGeo(new THREE.ConeGeometry(0.02, 0.055, 6))
    swanBeakTipGeo.rotateX(Math.PI / 2)
    const swanLoreGeo = trackGeo(new THREE.SphereGeometry(0.036, 8, 6))
    const swanKnobGeo = trackGeo(new THREE.SphereGeometry(0.032, 8, 6))
    const swanEyeGeo = trackGeo(new THREE.SphereGeometry(0.017, 6, 6))
    const swanTailGeo = trackGeo(new THREE.ConeGeometry(0.088, 0.30, 6))
    swanTailGeo.rotateX(-Math.PI * 0.32)
    const swanWakeGeo = trackGeo(new THREE.RingGeometry(0.46, 0.60, 28))
    swanWakeGeo.rotateX(-Math.PI / 2)

    const swanWhiteMat = makeFishMat('#ffffff', {
      emissive: '#e0f2fe',
      emissiveIntensity: 0.28,
      roughness: 0.32,
      metalness: 0.04,
    })
    const swanPlumeMat = makeFishMat('#f8fbff', {
      emissive: '#dbeafe',
      emissiveIntensity: 0.24,
      roughness: 0.38,
      metalness: 0.03,
    })
    const swanPlumeOuterMat = makeFishMat('#eff6ff', {
      emissive: '#e0f2fe',
      emissiveIntensity: 0.22,
      roughness: 0.42,
      metalness: 0.02,
    })
    const swanBeakMat = makeFishMat('#f9572a', {
      emissive: '#ea580c',
      emissiveIntensity: 0.3,
      roughness: 0.24,
    })
    const swanLoreMat = makeFishMat('#0f172a', {
      emissiveIntensity: 0.04,
      roughness: 0.16,
    })

    for (let s = 0; s < 2; s += 1) {
      const sRoot = new THREE.Group()
      sRoot.scale.setScalar(s === 0 ? 1.38 : 1.32)
      const sPivot = new THREE.Group()
      sRoot.add(sPivot)

      // 丰盈雪白浮水躯干
      const torso = new THREE.Mesh(swanBodyGeo, swanWhiteMat)
      torso.scale.set(1.14, 1.06, 1.34)
      sPivot.add(torso)

      // 三层微微蓬起展开的层叠白羽翼（内层覆羽 + 中层隆起弧翼 + 外层微展飞羽）
      for (const side of [1, -1] as const) {
        const wingInner = new THREE.Mesh(swanWingGeo, swanWhiteMat)
        wingInner.position.set(side * 0.16, 0.11, -0.02)
        wingInner.rotation.set(0.08, side * 0.08, -side * 0.14)
        wingInner.scale.set(0.86, 0.92, 0.92)

        const wingMid = new THREE.Mesh(swanWingGeo, swanPlumeMat)
        wingMid.position.set(side * 0.21, 0.13, -0.06)
        wingMid.rotation.set(0.14, side * 0.18, -side * 0.28)
        wingMid.scale.set(0.95, 1.06, 1.04)

        const wingOuter = new THREE.Mesh(swanWingGeo, swanPlumeOuterMat)
        wingOuter.position.set(side * 0.25, 0.11, -0.14)
        wingOuter.rotation.set(0.18, side * 0.28, -side * 0.42)
        wingOuter.scale.set(0.82, 0.94, 0.96)

        sPivot.add(wingInner, wingMid, wingOuter)
      }

      // 优雅轻翘双层尾羽
      const tailPlume = new THREE.Mesh(swanTailGeo, swanWhiteMat)
      tailPlume.position.set(0, 0.15, -0.53)
      const tailUpper = new THREE.Mesh(swanTailGeo, swanPlumeMat)
      tailUpper.position.set(0, 0.19, -0.49)
      tailUpper.rotation.x = 0.16
      tailUpper.scale.setScalar(0.8)
      sPivot.add(tailPlume, tailUpper)

      // 优雅修长渐细 S 形曲颈 + 头部 + 黑眼先/黑额瘤 + 鲜明红黑喙
      const neckGroup = new THREE.Group()
      neckGroup.position.set(0, 0.10, 0.34)
      neckGroup.add(new THREE.Mesh(swanNeckGeo, swanWhiteMat))

      const head = new THREE.Mesh(swanHeadGeo, swanWhiteMat)
      head.position.set(0, 0.85, 0.25)
      neckGroup.add(head)

      const lore = new THREE.Mesh(swanLoreGeo, swanLoreMat)
      lore.position.set(0, 0.845, 0.355)
      lore.scale.set(1.38, 0.62, 0.78)
      neckGroup.add(lore)

      const knob = new THREE.Mesh(swanKnobGeo, swanLoreMat)
      knob.position.set(0, 0.885, 0.375)
      knob.scale.set(0.9, 0.85, 0.95)
      neckGroup.add(knob)

      const eyeL = new THREE.Mesh(swanEyeGeo, swanLoreMat)
      eyeL.position.set(0.082, 0.865, 0.31)
      const eyeR = new THREE.Mesh(swanEyeGeo, swanLoreMat)
      eyeR.position.set(-0.082, 0.865, 0.31)
      neckGroup.add(eyeL, eyeR)

      const beak = new THREE.Mesh(swanBeakGeo, swanBeakMat)
      beak.position.set(0, 0.82, 0.45)
      beak.rotation.x = 0.22
      neckGroup.add(beak)

      const beakTip = new THREE.Mesh(swanBeakTipGeo, swanLoreMat)
      beakTip.position.set(0, 0.798, 0.535)
      beakTip.rotation.x = 0.22
      neckGroup.add(beakTip)

      sPivot.add(neckGroup)

      // 黄金前景蓝宝石镜面湖湾 (x: -4.5..+3.8, z: +3.2..+8.0) 缓缓交错划水
      const hx = -0.35
      const hz = s === 0 ? 5.35 : 5.95
      const rx = s === 0 ? 3.55 : 3.05
      const rz = s === 0 ? 1.75 : 1.55
      const startAng = s === 0 ? 0.45 : 3.05
      const ix = hx + Math.cos(startAng) * rx
      const iz = hz + Math.sin(startAng) * rz
      sRoot.position.set(ix, 0.025, iz)
      fishGroup.add(sRoot)

      // 柔白 V 形微浪双臂（贴水跟随天鹅航向展开）
      const vWakeGroup = new THREE.Group()
      vWakeGroup.position.set(ix, 0.029, iz)
      const vWakeMats: THREE.MeshBasicMaterial[] = []
      for (const side of [1, -1] as const) {
        const armMat = trackMat(
          new THREE.MeshBasicMaterial({
            color: '#f5fbff',
            transparent: true,
            opacity: 0.42,
            side: THREE.DoubleSide,
            depthWrite: false,
          }),
        )
        const arm = new THREE.Mesh(swanVWakeArmGeo, armMat)
        arm.position.set(side * 0.22, 0, -0.05)
        arm.rotation.y = side * 0.36
        if (side === -1) arm.scale.x = -1
        arm.renderOrder = 3
        vWakeGroup.add(arm)
        vWakeMats.push(armMat)
      }
      fishGroup.add(vWakeGroup)

      // 柔和同心尾迹微浪环
      const wakeRings: THREE.Mesh[] = []
      for (let r = 0; r < 2; r += 1) {
        const wMat = trackMat(
          new THREE.MeshBasicMaterial({
            color: '#f0f9ff',
            transparent: true,
            opacity: 0.38,
            side: THREE.DoubleSide,
            depthWrite: false,
          }),
        )
        const wMesh = new THREE.Mesh(swanWakeGeo, wMat)
        wMesh.position.set(ix, 0.028, iz)
        wMesh.renderOrder = 3
        fishGroup.add(wMesh)
        wakeRings.push(wMesh)
      }

      heroCreatures.push({
        kind: 'white-swan',
        root: sRoot,
        bodyPivot: sPivot,
        homeX: hx,
        homeZ: hz,
        orbitRx: rx,
        orbitRz: rz,
        angle: startAng,
        angularVel: s === 0 ? 0.135 : -0.125,
        baseDepth: 0.025,
        phase: s * 2.1,
        prevX: ix,
        prevZ: iz,
        neckGroup,
        wakeRings,
        vWakeGroup,
        vWakeMats,
        breachCooldown: 0,
        breachProgress: -1,
        breachStartX: 0,
        breachStartZ: 0,
        breachDirX: 0,
        breachDirZ: 1,
        breachSpan: 0,
        breachHeight: 0,
        breachSpeed: 0,
        breachGoldSplash: false,
      })
    }
  }

  // --------------------------------------------------------------------------
  // B. 3D 水花爆发粒子池（InstancedMesh 零 GC 分配）
  // --------------------------------------------------------------------------
  const MAX_DROPLETS = 144
  const dropletGeo = trackGeo(new THREE.SphereGeometry(0.072, 7, 6))
  const dropletMat = trackMat(
    new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
    }),
  )
  const dropletMesh = new THREE.InstancedMesh(dropletGeo, dropletMat, MAX_DROPLETS)
  dropletMesh.name = 'lagoon-splash-droplets'
  dropletMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
  dropletMesh.frustumCulled = false

  const dummy = new THREE.Object3D()
  const tmpColor = new THREE.Color()
  const droplets: SplashDroplet[] = []
  for (let i = 0; i < MAX_DROPLETS; i += 1) {
    dummy.position.set(0, -10, 0)
    dummy.scale.setScalar(0)
    dummy.updateMatrix()
    dropletMesh.setMatrixAt(i, dummy.matrix)
    dropletMesh.setColorAt(i, tmpColor.set('#e6ffff'))
    droplets.push({
      active: false,
      x: 0,
      y: -10,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      age: 0,
      maxAge: 0.7,
      size: 1,
    })
  }
  dropletMesh.instanceMatrix.needsUpdate = true
  if (dropletMesh.instanceColor) dropletMesh.instanceColor.needsUpdate = true
  group.add(dropletMesh)

  const splashRingGeo = trackGeo(new THREE.RingGeometry(0.24, 0.36, 24))
  splashRingGeo.rotateX(-Math.PI / 2)
  const splashRings: SplashRing[] = []
  for (let i = 0; i < 10; i += 1) {
    const mat = trackMat(
      new THREE.MeshBasicMaterial({
        color: '#ebffff',
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    )
    const mesh = new THREE.Mesh(splashRingGeo, mat)
    mesh.visible = false
    mesh.renderOrder = 3
    group.add(mesh)
    splashRings.push({ mesh, mat, active: false, age: 0, maxAge: 0.75, maxScale: 1 })
  }

  let dropletCursor = 0
  let ringCursor = 0

  const spawnSplash = (x: number, z: number, scale = 1, gold = false): void => {
    const s = clamp(scale, 0.35, 2.8)
    const count = Math.min(18, Math.round(12 + s * 4))
    for (let k = 0; k < count; k += 1) {
      const idx = dropletCursor % MAX_DROPLETS
      dropletCursor += 1
      const d = droplets[idx]
      const ang = (k / count) * TAU + (Math.random() - 0.5) * 0.45
      const horiz = (0.75 + Math.random() * 1.45) * s
      d.active = true
      d.x = x + Math.cos(ang) * 0.14 * s
      d.y = 0.08
      d.z = z + Math.sin(ang) * 0.14 * s
      d.vx = Math.cos(ang) * horiz
      d.vy = (2.1 + Math.random() * 2.4) * Math.sqrt(s)
      d.vz = Math.sin(ang) * horiz
      d.age = 0
      d.maxAge = 0.48 + Math.random() * 0.36
      d.size = (0.65 + Math.random() * 0.75) * s

      if (gold) {
        tmpColor.set(k % 2 === 0 ? '#ffe77a' : '#ffbb33')
      } else {
        tmpColor.set(k % 3 === 0 ? '#8ef7ee' : '#f2ffff')
      }
      dropletMesh.setColorAt(idx, tmpColor)
    }
    if (dropletMesh.instanceColor) dropletMesh.instanceColor.needsUpdate = true

    const ring = splashRings[ringCursor % splashRings.length]
    ringCursor += 1
    ring.active = true
    ring.age = 0
    ring.maxAge = 0.65 + s * 0.22
    ring.maxScale = 1.65 * s
    ring.mat.color.set(gold ? '#ffd95e' : '#e8ffff')
    ring.mesh.position.set(x, 0.036, z)
    ring.mesh.scale.setScalar(0.35 * s)
    ring.mesh.visible = true
  }

  // --------------------------------------------------------------------------
  // C. 交互式 3D 浮标、垂钓丝线、涟漪环、跃水鱼弧与传说鱼王金环
  // --------------------------------------------------------------------------
  const bobberGroup = new THREE.Group()
  bobberGroup.name = 'lagoon-bobbers'
  group.add(bobberGroup)

  const bobbers = new Map<string, BobberActor>()
  const LINE_SEGMENTS = 6

  const disposeBobberActor = (actor: BobberActor): void => {
    bobberGroup.remove(actor.group)
    actor.line.geometry.dispose()
    actor.topMat.dispose()
    for (const r of actor.ripples) {
      ;(r.material as THREE.Material).dispose()
    }
  }

  const createBobberActor = (
    key: string,
    anchorPos: THREE.Vector3,
    bx: number,
    bz: number,
    rarity: string,
    colorHex: string,
    isActive: boolean,
  ): BobberActor => {
    const root = new THREE.Group()
    const floatGroup = new THREE.Group()
    const isLeg = rarity === 'legendary'
    const baseScale = isLeg ? 1.24 : rarity === 'epic' ? 1.12 : isActive ? 1.06 : 0.94
    floatGroup.scale.setScalar(baseScale)

    // 浮漂上半球跟随归属 Agent 的主题色，下半球保持乳白，区分度一目了然
    const tint = new THREE.Color(colorHex || '#ff4d45')
    const topMat = new THREE.MeshStandardMaterial({
      color: tint,
      emissive: tint.clone().multiplyScalar(0.32),
      emissiveIntensity: 0.45,
      roughness: 0.24,
      metalness: 0.06,
    })

    floatGroup.add(new THREE.Mesh(bobberTopGeo, topMat))
    floatGroup.add(new THREE.Mesh(bobberBotGeo, bobberWhiteMat))
    const stem = new THREE.Mesh(bobberStemGeo, isLeg ? bobberTipMat : bobberWhiteMat)
    stem.position.y = 0.16
    floatGroup.add(stem)
    floatGroup.position.set(bx, 0.03, bz)
    root.add(floatGroup)

    // 柔和下垂钓线
    const linePos = new Float32Array(LINE_SEGMENTS * 3)
    const lineGeo = new THREE.BufferGeometry()
    lineGeo.setAttribute('position', new THREE.BufferAttribute(linePos, 3))
    const line = new THREE.Line(lineGeo, fishingLineMat)
    line.frustumCulled = false
    root.add(line)

    // 双层同心水面涟漪环（淡染 Agent 主题色，传说鱼王保留金环）
    const rippleColor = isLeg ? new THREE.Color('#ffe588') : tint.clone().lerp(new THREE.Color('#ffffff'), 0.48)
    const ripples: THREE.Mesh[] = []
    for (let r = 0; r < 2; r += 1) {
      const rMat = new THREE.MeshBasicMaterial({
        color: rippleColor,
        transparent: true,
        opacity: 0.48,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
      const rMesh = new THREE.Mesh(rippleGeo, rMat)
      rMesh.position.set(bx, 0.028, bz)
      rMesh.renderOrder = 3
      root.add(rMesh)
      ripples.push(rMesh)
    }

    // 传说鱼王金色灵光双环
    let goldAura: THREE.Group | null = null
    if (isLeg) {
      goldAura = new THREE.Group()
      goldAura.position.set(bx, 0.034, bz)
      const outer = new THREE.Mesh(goldOuterGeo, goldAuraMat)
      const inner = new THREE.Mesh(goldInnerGeo, goldAuraMat)
      outer.renderOrder = 3
      inner.renderOrder = 3
      goldAura.add(outer, inner)
      root.add(goldAura)
    }

    // 间歇跃出水面的弧形 3D 鱼影
    const rPal = rarityFishMats[rarity] ?? rarityFishMats.common
    const leapFish = new THREE.Group()
    leapFish.scale.setScalar(isLeg ? 1.55 : rarity === 'epic' ? 1.28 : 1.05)
    leapFish.add(new THREE.Mesh(fishBodyGeo, rPal.body))
    const leapTail = new THREE.Mesh(fishTailGeo, rPal.fin)
    leapTail.position.set(0, 0, -0.18)
    leapFish.add(leapTail)
    leapFish.visible = false
    root.add(leapFish)

    bobberGroup.add(root)
    const phase = hashUnit(key, 61) * TAU

    return {
      key,
      group: root,
      floatGroup,
      topMat,
      line,
      linePos,
      ripples,
      leapFish,
      leapTail,
      goldAura,
      anchorPos,
      baseX: bx,
      baseZ: bz,
      rarity,
      colorHex: colorHex || '#ff4d45',
      isActive,
      phase,
      leapCooldown: 2.2 + hashUnit(key, 73) * 7.5,
      leapProgress: -1,
      leapRadius: 0.72 + hashUnit(key, 83) * 0.45,
      leapAngle: hashUnit(key, 97) * TAU,
      leapSplashedOut: false,
    }
  }

  const syncBobbers = (entries: readonly BobberSyncEntry[]): void => {
    const keepKeys = new Set<string>()

    for (const entry of entries) {
      // 查找码头向外海的默认方向（仅无归属钓手的历史鱼回退用）
      let defaultOutX = 0
      let defaultOutZ = 1
      const hostIsland = islands.find((isl) => isl.id === entry.pondId)
      if (hostIsland) {
        const dx = entry.dockTip.x - hostIsland.x
        const dz = entry.dockTip.z - hostIsland.z
        const len = Math.hypot(dx, dz)
        if (len > 0.05) {
          defaultOutX = dx / len
          defaultOutZ = dz / len
        }
      }

      // 按归属钓手分组排布浮漂：每个 Agent 钓到的鱼整齐扇形展开在「该 Agent 自己的竿前水域」
      const groups = new Map<string, BobberFishSpec[]>()
      for (const f of entry.fishList) {
        const gk = f.anglerKey || '__dock__'
        const bucket = groups.get(gk)
        if (bucket) bucket.push(f)
        else groups.set(gk, [f])
      }

      for (const bucket of groups.values()) {
        const groupTotal = bucket.length
        for (let i = 0; i < groupTotal; i += 1) {
          const f = bucket[i]
          const key = `${entry.pondId}:${f.path}`
          keepKeys.add(key)

          const anchorRef = f.anchorPos ?? entry.dockTip.clone()
          const outX = f.outDirX ?? defaultOutX
          const outZ = f.outDirZ ?? defaultOutZ
          const baseAngle = Math.atan2(outZ, outX)

          // 依据该钓手名下鱼数整齐展开为 1~4 排扇面，支持最多 50 条鱼零拥挤
          const maxSpan = Math.min(1.42, 0.32 + groupTotal * 0.12)
          const spread = groupTotal <= 1 ? 0 : (i / (groupTotal - 1) - 0.5) * maxSpan
          const jitter = (hashUnit(f.path, 13) - 0.5) * 0.12
          const ang = baseAngle + spread + jitter
          const rowIdx = i % 4
          const distFromOrigin = 2.0 + rowIdx * 0.56 + hashUnit(f.path, 29) * 0.32

          const originX = f.castCenterX !== undefined ? f.castCenterX - outX * 2.6 : entry.dockTip.x
          const originZ = f.castCenterZ !== undefined ? f.castCenterZ - outZ * 2.6 : entry.dockTip.z
          let bx = originX + Math.cos(ang) * distFromOrigin
          let bz = originZ + Math.sin(ang) * distFromOrigin

          // 若落点过浅，向外海微推一步确保浮在清澈浅海
          for (let guard = 0; guard < 2; guard += 1) {
            if (sampleTerrainHeight(bx, bz, islands) <= -0.18) break
            bx += Math.cos(ang) * 0.95
            bz += Math.sin(ang) * 0.95
          }

          const colorHex = f.color || '#ff4d45'
          const existing = bobbers.get(key)
          if (existing && existing.rarity === f.rarity) {
            existing.anchorPos = anchorRef
            existing.baseX = bx
            existing.baseZ = bz
            existing.isActive = entry.isActive
            if (existing.colorHex !== colorHex) {
              existing.colorHex = colorHex
              existing.topMat.color.set(colorHex)
              existing.topMat.emissive.copy(existing.topMat.color).multiplyScalar(0.32)
              if (f.rarity !== 'legendary') {
                const rc = new THREE.Color(colorHex).lerp(new THREE.Color('#ffffff'), 0.48)
                for (const r of existing.ripples) {
                  ;(r.material as THREE.MeshBasicMaterial).color.copy(rc)
                }
              }
            }
          } else {
            if (existing) disposeBobberActor(existing)
            bobbers.set(
              key,
              createBobberActor(key, anchorRef, bx, bz, f.rarity, colorHex, entry.isActive),
            )
          }
        }
      }
    }

    for (const [k, actor] of bobbers.entries()) {
      if (!keepKeys.has(k)) {
        disposeBobberActor(actor)
        bobbers.delete(k)
      }
    }
  }

  // --------------------------------------------------------------------------
  // D. 6 只高空盘旋展翅白海鸥 (y = 12..16)
  // --------------------------------------------------------------------------
  const gullGroup = new THREE.Group()
  gullGroup.name = 'atoll-seagulls'
  group.add(gullGroup)

  const gullWhiteMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#fbfdff', roughness: 0.65, metalness: 0.02 }),
  )
  const gullTipMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#334155', roughness: 0.7 }),
  )
  const gullBeakMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#f59e0b', roughness: 0.45 }),
  )

  const gullBodyGeo = trackGeo(new THREE.ConeGeometry(0.11, 0.62, 6))
  gullBodyGeo.rotateX(Math.PI / 2)
  const gullBeakGeo = trackGeo(new THREE.ConeGeometry(0.032, 0.16, 5))
  gullBeakGeo.rotateX(Math.PI / 2)
  const innerWingGeo = trackGeo(new THREE.BoxGeometry(0.56, 0.028, 0.20))
  const outerWingGeo = trackGeo(new THREE.BoxGeometry(0.46, 0.022, 0.14))

  const seagulls: SeagullAgent[] = []
  for (let i = 0; i < 6; i += 1) {
    const root = new THREE.Group()
    root.scale.setScalar(0.95 + (i % 3) * 0.14)

    const torso = new THREE.Mesh(gullBodyGeo, gullWhiteMat)
    root.add(torso)
    const beak = new THREE.Mesh(gullBeakGeo, gullBeakMat)
    beak.position.set(0, -0.01, 0.36)
    root.add(beak)

    const buildWing = (side: -1 | 1): THREE.Group => {
      const pivot = new THREE.Group()
      pivot.position.set(side * 0.06, 0.02, 0.04)
      const inner = new THREE.Mesh(innerWingGeo, gullWhiteMat)
      inner.position.set(side * 0.28, 0.03, 0)
      inner.rotation.z = side * 0.12
      pivot.add(inner)

      const outer = new THREE.Mesh(outerWingGeo, gullTipMat)
      outer.position.set(side * 0.74, 0.01, -0.04)
      outer.rotation.z = -side * 0.22
      outer.rotation.y = -side * 0.16
      pivot.add(outer)
      return pivot
    }

    const leftWing = buildWing(1)
    const rightWing = buildWing(-1)
    root.add(leftWing, rightWing)
    gullGroup.add(root)

    seagulls.push({
      root,
      leftWing,
      rightWing,
      cx: (hashUnit(`gx:${i}`, 3) - 0.5) * 18,
      cz: (hashUnit(`gz:${i}`, 7) - 0.5) * 14,
      rx: 16 + i * 3.4,
      rz: 12 + ((i * 2.7) % 10),
      altitude: 12.2 + hashUnit(`gy:${i}`, 11) * 3.8,
      speed: (i % 2 === 0 ? 1 : -1) * (0.14 + hashUnit(`gs:${i}`, 17) * 0.08),
      phase: (i / 6) * TAU,
      flapOffset: i * 1.37,
    })
  }

  // --------------------------------------------------------------------------
  // E. 5 条《风之杖》风格半透明飘动海风丝带
  // --------------------------------------------------------------------------
  const breezeGroup = new THREE.Group()
  breezeGroup.name = 'atoll-wind-ribbons'
  group.add(breezeGroup)

  const breezeRibbons: BreezeRibbon[] = []
  for (let i = 0; i < 5; i += 1) {
    const geo = trackGeo(createBreezeRibbonGeometry(16))
    const mat = trackMat(
      new THREE.MeshBasicMaterial({
        color: '#f2fdff',
        transparent: true,
        opacity: 0.18,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    )
    const mesh = new THREE.Mesh(geo, mat)
    mesh.renderOrder = 4
    breezeGroup.add(mesh)

    const life = 7.5 + hashUnit(`bl:${i}`, 31) * 4.5
    breezeRibbons.push({
      mesh,
      mat,
      posAttr: geo.getAttribute('position') as THREE.BufferAttribute,
      x: (hashUnit(`bx:${i}`, 5) - 0.5) * 56,
      y: 3.0 + hashUnit(`by:${i}`, 11) * 4.6,
      z: (hashUnit(`bz:${i}`, 19) - 0.5) * 44,
      length: 5.5 + hashUnit(`blen:${i}`, 23) * 3.5,
      speed: 3.2 + hashUnit(`bspd:${i}`, 41) * 1.8,
      age: (i / 5) * life,
      life,
      phase: i * 1.9,
    })
  }

  // --------------------------------------------------------------------------
  // 主帧更新循环
  // --------------------------------------------------------------------------
  const update = (time: number, dt: number): void => {
    const step = clamp(dt, 0.001, 0.05)

    // 1. 区域特色游鱼巡游与尾鳍/胸鳍摆动（严格零分配）
    for (let i = 0; i < fishAgents.length; i += 1) {
      const f = fishAgents[i]
      f.angle += f.angularVel * step
      const wobble = Math.sin(time * 1.35 + f.wobblePhase) * f.wobbleAmp
      const nx = f.homeX + Math.cos(f.angle) * (f.orbitRx + wobble)
      const nz = f.homeZ + Math.sin(f.angle) * (f.orbitRz + wobble * 0.7)
      let ny: number
      if (f.useTerrainClamp) {
        const floorY = sampleTerrainHeight(nx, nz, islands)
        ny = Math.min(
          -0.14,
          Math.max(floorY + 0.18, f.baseDepth + Math.sin(time * 1.8 + f.wobblePhase) * 0.045),
        )
      } else {
        ny = Math.min(-0.09, f.baseDepth + Math.sin(time * 1.8 + f.wobblePhase) * 0.038)
      }

      const vx = nx - f.prevX
      const vz = nz - f.prevZ
      if (vx * vx + vz * vz > 1e-8) {
        f.root.rotation.y = Math.atan2(vx, vz)
      }
      f.root.position.set(nx, ny, nz)
      f.tail.rotation.y = Math.sin(time * f.tailFreq + f.wobblePhase) * f.tailAmp
      if (f.leftPec && f.rightPec) {
        const scull = Math.sin(time * (f.tailFreq * 0.52) + f.wobblePhase) * 0.28
        f.leftPec.rotation.y = scull
        f.rightPec.rotation.y = -scull
      }
      f.prevX = nx
      f.prevZ = nz
    }

    // 1b. 中国六大钓场标志性生灵彩蛋（蝠鲼 / 翡翠虹鳟王 / 跃水微笑江豚 / 成双8字鸳鸯 / 鲤鱼跃龙门 / 优雅白天鹅）
    for (let i = 0; i < heroCreatures.length; i += 1) {
      const h = heroCreatures[i]

      if (h.kind === 'porpoise') {
        // 武汉长江：2 头微笑江豚在前景江心主航道 (x:-7..+7, z:-0.6..+3.4) 高频交替优雅拱背跃出江面
        if (h.breachProgress >= 0) {
          h.breachProgress += step * h.breachSpeed
          const u = h.breachProgress
          if (u >= 1) {
            const landX = h.breachStartX + h.breachDirX * h.breachSpan
            const landZ = h.breachStartZ + h.breachDirZ * h.breachSpan
            spawnSplash(landX, landZ, 1.38, false)
            if (h.breachEndAngle !== undefined) {
              h.angle = h.breachEndAngle
            } else {
              h.angle = Math.atan2((landZ - h.homeZ) / h.orbitRz, (landX - h.homeX) / h.orbitRx)
            }
            h.prevX = landX
            h.prevZ = landZ
            h.breachProgress = -1
            h.breachCooldown = 1.85 + (Math.sin(time * 1.7 + i * 2.3) * 0.5 + 0.5) * 1.15
            h.bodyPivot.rotation.set(0, 0, 0)
          } else {
            const along = u * h.breachSpan
            const nx = h.breachStartX + h.breachDirX * along
            const nz = h.breachStartZ + h.breachDirZ * along
            const ny = Math.sin(u * Math.PI) * h.breachHeight - 0.24
            const dydu = Math.cos(u * Math.PI) * Math.PI * h.breachHeight
            const pitchAngle = -Math.atan2(dydu, h.breachSpan)

            h.root.position.set(nx, ny, nz)
            h.root.rotation.set(0, Math.atan2(h.breachDirX, h.breachDirZ), 0)
            h.bodyPivot.rotation.set(pitchAngle, 0, Math.sin(u * Math.PI) * 0.11)
            if (h.tail) {
              h.tail.rotation.x = Math.sin(time * 10.5 + h.phase) * 0.36
            }
            h.prevX = nx
            h.prevZ = nz
          }
          continue
        }

        h.angle += h.angularVel * step
        const nx = h.homeX + Math.cos(h.angle) * h.orbitRx
        const nz = h.homeZ + Math.sin(h.angle) * h.orbitRz
        const ny = h.baseDepth + Math.sin(time * 1.6 + h.phase) * 0.055
        const vx = nx - h.prevX
        const vz = nz - h.prevZ
        const vLen = Math.hypot(vx, vz)
        if (vLen > 1e-4) {
          h.root.rotation.set(0, Math.atan2(vx, vz), 0)
        }
        h.bodyPivot.rotation.set(0, 0, Math.sign(h.angularVel) * 0.1)
        h.root.position.set(nx, ny, nz)
        if (h.tail) {
          h.tail.rotation.x = Math.sin(time * 4.6 + h.phase) * 0.28
        }
        h.prevX = nx
        h.prevZ = nz

        h.breachCooldown -= step
        if (h.breachCooldown <= 0 && Math.abs(nx) <= 4.6) {
          let peerMidBreach = false
          for (let j = 0; j < heroCreatures.length; j += 1) {
            if (j === i) continue
            const other = heroCreatures[j]
            if (other.kind === 'porpoise' && other.breachProgress >= 0 && other.breachProgress < 0.72) {
              peerMidBreach = true
              break
            }
          }
          if (peerMidBreach) {
            h.breachCooldown = 0.45
          } else {
            const endAngle = h.angle + Math.sign(h.angularVel) * 0.64
            const endX = h.homeX + Math.cos(endAngle) * h.orbitRx
            const endZ = h.homeZ + Math.sin(endAngle) * h.orbitRz
            const dx = endX - nx
            const dz = endZ - nz
            const span = Math.hypot(dx, dz)
            if (span >= 1.75 && endX >= -4.6 && endX <= 4.1 && endZ >= 2.5 && endZ <= 6.4) {
              h.breachProgress = 0
              h.breachStartX = nx
              h.breachStartZ = nz
              h.breachDirX = dx / span
              h.breachDirZ = dz / span
              h.breachSpan = span
              h.breachEndAngle = endAngle
              spawnSplash(nx, nz, 1.28, false)
            } else {
              h.breachCooldown = 0.35
            }
          }
        }
        continue
      }

      if (h.kind === 'carp-dragon-leap') {
        // 陕晋黄河「鲤鱼跃龙门」：从 z = +4.6 起跳 -> 经 (x = ±0.7, z = +1.8, y = +2.6) 飞跃龙门牌坊 -> 落回 z = -1.2 激起耀眼金花
        const laneX = h.leapLaneX ?? h.homeX
        const side = h.leapSide ?? -1
        if (h.breachProgress >= 0) {
          h.breachProgress += step * h.breachSpeed
          const u = h.breachProgress
          if (u >= 1) {
            const landX = h.breachStartX + h.breachDirX * h.breachSpan
            const landZ = h.breachStartZ + h.breachDirZ * h.breachSpan
            spawnSplash(landX, landZ, 1.8, true)
            h.breachProgress = -1
            h.returnProgress = 0
            h.root.position.set(landX, h.baseDepth, landZ)
            h.bodyPivot.rotation.set(0, 0, 0)
            h.prevX = landX
            h.prevZ = landZ
          } else {
            const along = u * h.breachSpan
            const nx = h.breachStartX + h.breachDirX * along
            const nz = h.breachStartZ + h.breachDirZ * along
            const ny = Math.sin(u * Math.PI) * h.breachHeight - 0.26
            const dydu = Math.cos(u * Math.PI) * Math.PI * h.breachHeight
            const pitchAngle = -Math.atan2(dydu, h.breachSpan)

            h.root.position.set(nx, ny, nz)
            h.root.rotation.set(0, Math.atan2(h.breachDirX, h.breachDirZ), 0)
            h.bodyPivot.rotation.set(pitchAngle, 0, Math.sin(u * Math.PI * 2) * 0.22)
            if (h.tail) {
              h.tail.rotation.y = Math.sin(time * 26 + h.phase) * 0.62
            }
            if (h.leftPec && h.rightPec) {
              const flare = 0.22 + Math.sin(u * Math.PI) * 0.28
              h.leftPec.rotation.y = flare
              h.rightPec.rotation.y = -flare
            }
            h.prevX = nx
            h.prevZ = nz
          }
          continue
        }

        // 水下顺滑回游蓄力环线 (C1 切线连续衔接落水点 z=-1.2 与起跳点 z=+4.6，严格位于龙门水门内 |x|<=2.05)
        const nextReturn = (h.returnProgress ?? 0) + step * (h.returnSpeed ?? 0.28)
        if (nextReturn >= 1) {
          h.returnProgress = 0
          h.breachProgress = 0
          h.breachStartX = laneX
          h.breachStartZ = 4.6
          h.breachDirX = 0
          h.breachDirZ = -1
          h.breachSpan = 5.8
          h.breachHeight = 2.86
          h.root.position.set(laneX, -0.26, 4.6)
          h.root.rotation.set(0, Math.PI, 0)
          h.prevX = laneX
          h.prevZ = 4.6
          spawnSplash(laneX, 4.6, 1.58, true)
        } else {
          h.returnProgress = nextReturn
          const s = nextReturn
          const sTau = s * TAU
          const nx = laneX + side * 1.32 * 0.5 * (1 - Math.cos(sTau))
          const nz = -1.2 + 5.8 * s - 2.4 * Math.sin(sTau)
          const dxds = side * 1.32 * 0.5 * TAU * Math.sin(sTau)
          const dzds = 5.8 - 2.4 * TAU * Math.cos(sTau)
          const ny = h.baseDepth - Math.sin(s * Math.PI) * 0.1 + Math.sin(time * 2.2 + h.phase) * 0.04

          h.root.position.set(nx, ny, nz)
          h.root.rotation.set(0, Math.atan2(dxds, dzds), 0)
          h.bodyPivot.rotation.set(0, 0, clamp(dxds * 0.035, -0.2, 0.2))
          if (h.tail) {
            h.tail.rotation.y = Math.sin(time * (10.5 + s * 6.5) + h.phase) * 0.48
          }
          if (h.leftPec && h.rightPec) {
            const scull = Math.sin(time * 5.2 + h.phase) * 0.26
            h.leftPec.rotation.y = scull
            h.rightPec.rotation.y = -scull
          }
          h.prevX = nx
          h.prevZ = nz
        }
        continue
      }

      if (h.kind === 'mandarin-duck') {
        // 断桥残雪：一对 1.28x 彩色 3D 鸳鸯紧邻断桥前方湖面 (x:-3.5..+3.5, z:+2.8..+6.4) 成双画 8 字悠游
        h.angle += h.angularVel * step
        const cx = h.homeX + Math.sin(h.angle) * h.orbitRx
        const cz = h.homeZ + Math.sin(h.angle * 2) * h.orbitRz
        const tx = Math.cos(h.angle) * h.orbitRx
        const tz = 2 * Math.cos(h.angle * 2) * h.orbitRz
        const tLen = Math.hypot(tx, tz) || 1
        const fx = tx / tLen
        const fz = tz / tLen
        const sideX = fz
        const sideZ = -fx

        const pairLat = (h.pairOffsetSide ?? 0) * (0.45 + Math.sin(time * 0.9 + h.phase) * 0.05)
        const pairAlong = h.pairOffsetAlong ?? 0
        const nx = cx + sideX * pairLat + fx * pairAlong
        const nz = cz + sideZ * pairLat + fz * pairAlong

        const bob = Math.sin(time * 2.5 + h.phase) * 0.018
        h.root.position.set(nx, h.baseDepth + bob, nz)
        h.root.rotation.y = Math.atan2(fx, fz) + Math.sin(time * 3.4 + h.phase) * 0.045
        h.bodyPivot.rotation.set(
          Math.sin(time * 2.1 + h.phase) * 0.04,
          0,
          Math.cos(time * 2.5 + h.phase) * 0.05,
        )
        if (h.neckGroup) {
          h.neckGroup.rotation.x = Math.sin(time * 2.3 + h.phase) * 0.06
        }
        if (h.wakeRings) {
          const ringCount = h.wakeRings.length
          for (let r = 0; r < ringCount; r += 1) {
            const u = (time * 0.5 + r / ringCount + h.phase * 0.2) % 1
            const ring = h.wakeRings[r]
            ring.position.set(nx - fx * (0.16 + u * 0.48), 0.026, nz - fz * (0.16 + u * 0.48))
            ring.scale.setScalar(0.6 + u * 1.8)
            ;(ring.material as THREE.MeshBasicMaterial).opacity = (1 - u) * (1 - u) * 0.36
          }
        }
        h.prevX = nx
        h.prevZ = nz
        continue
      }

      if (h.kind === 'white-swan') {
        // 赛里木湖：2 只 1.35x 优雅 3D 白天鹅在前景蓝宝石镜面湖湾 (x:-4.5..+3.8, z:+3.2..+8.0) 缓缓交错划水并带出柔白 V 形微浪
        h.angle += h.angularVel * step
        const sway = Math.sin(time * 0.55 + h.phase) * 0.22
        const nx = h.homeX + Math.cos(h.angle) * (h.orbitRx + sway)
        const nz = h.homeZ + Math.sin(h.angle) * (h.orbitRz + sway * 0.7)
        const vx = nx - h.prevX
        const vz = nz - h.prevZ
        const vLen = Math.hypot(vx, vz)
        let fx = 0
        let fz = 1
        let yaw = h.root.rotation.y
        if (vLen > 1e-4) {
          fx = vx / vLen
          fz = vz / vLen
          yaw = Math.atan2(fx, fz)
          h.root.rotation.y = yaw
        }
        const bob = Math.sin(time * 1.85 + h.phase) * 0.02
        h.root.position.set(nx, h.baseDepth + bob, nz)
        h.bodyPivot.rotation.set(
          Math.sin(time * 1.55 + h.phase) * 0.028,
          0,
          Math.cos(time * 1.85 + h.phase) * 0.032,
        )
        if (h.neckGroup) {
          h.neckGroup.rotation.x = Math.sin(time * 1.4 + h.phase) * 0.068
          h.neckGroup.rotation.z = Math.cos(time * 1.0 + h.phase) * 0.048
        }
        if (h.vWakeGroup && h.vWakeMats) {
          h.vWakeGroup.position.set(nx, 0.029, nz)
          h.vWakeGroup.rotation.y = yaw
          const wakePulse = 0.94 + Math.sin(time * 2.4 + h.phase) * 0.08
          h.vWakeGroup.scale.set(wakePulse, 1, 0.96 + Math.cos(time * 2.0 + h.phase) * 0.07)
          const wakeOpacity = 0.34 + Math.sin(time * 2.1 + h.phase) * 0.07
          for (let w = 0; w < h.vWakeMats.length; w += 1) {
            h.vWakeMats[w].opacity = wakeOpacity
          }
        }
        if (h.wakeRings) {
          for (let r = 0; r < h.wakeRings.length; r += 1) {
            const u = (time * 0.44 + r * 0.5 + h.phase * 0.25) % 1
            const ring = h.wakeRings[r]
            ring.position.set(nx - fx * (0.34 + u * 0.88), 0.028, nz - fz * (0.34 + u * 0.88))
            ring.scale.setScalar(0.72 + u * 2.2)
            ;(ring.material as THREE.MeshBasicMaterial).opacity = (1 - u) * (1 - u) * 0.38
          }
        }
        h.prevX = nx
        h.prevZ = nz
        continue
      }

      // 其余奇观生物平滑轨道巡航（西沙蝠鲼保持原环礁避障 / 九寨翡翠虹鳟王巡游前景玻璃彩池）
      h.angle += h.angularVel * step
      const isManta = h.kind === 'manta'
      const sway = Math.sin(time * 0.8 + h.phase) * (isManta ? 0.55 : 0.24)
      const nx = h.homeX + Math.cos(h.angle) * (h.orbitRx + sway)
      const nz = h.homeZ + Math.sin(h.angle) * (h.orbitRz + sway * 0.7)
      const vx = nx - h.prevX
      const vz = nz - h.prevZ
      if (vx * vx + vz * vz > 1e-8) {
        h.root.rotation.y = Math.atan2(vx, vz)
      }

      if (isManta) {
        const floorY = sampleTerrainHeight(nx, nz, islands)
        const ny = Math.min(-0.28, Math.max(floorY + 0.34, h.baseDepth + Math.sin(time * 1.15 + h.phase) * 0.10))
        h.root.position.set(nx, ny, nz)
        h.bodyPivot.rotation.set(
          Math.cos(time * 1.15 + h.phase) * 0.08,
          0,
          Math.sign(h.angularVel) * 0.14,
        )
        const flapInner = Math.sin(time * 2.1 + h.phase) * 0.34
        const flapOuter = Math.sin(time * 2.1 + h.phase - 0.85) * 0.42
        if (h.leftInnerWing && h.rightInnerWing) {
          h.leftInnerWing.rotation.z = flapInner
          h.rightInnerWing.rotation.z = -flapInner
        }
        if (h.leftOuterWing && h.rightOuterWing) {
          h.leftOuterWing.rotation.z = flapOuter
          h.rightOuterWing.rotation.z = -flapOuter
        }
        if (h.tail) h.tail.rotation.y = Math.sin(time * 2.1 + h.phase - 1.2) * 0.16
      } else {
        // 九寨沟翡翠虹鳟王（瀑布脚下前景孔雀蓝玻璃彩池清浅悠游）
        const ny = Math.min(-0.09, h.baseDepth + Math.sin(time * 1.55 + h.phase) * 0.035)
        h.root.position.set(nx, ny, nz)
        if (h.tail) h.tail.rotation.y = Math.sin(time * 8.2 + h.phase) * 0.48
        if (h.leftPec && h.rightPec) {
          const scull = Math.sin(time * 3.6 + h.phase) * 0.3
          h.leftPec.rotation.y = scull
          h.rightPec.rotation.y = -scull
        }
      }

      h.prevX = nx
      h.prevZ = nz
    }

    // 2. 浮标浮动、钓线悬垂、水波涟漪、鱼跃弧线与金环脉动
    for (const b of bobbers.values()) {
      const bitePulse = Math.pow(Math.max(0, Math.sin(time * 0.95 + b.phase)), 12)
      const bobY =
        0.025 +
        Math.sin(time * 2.8 + b.phase) * 0.045 -
        bitePulse * 0.11
      const bx = b.baseX + Math.sin(time * 0.9 + b.phase) * 0.09
      const bz = b.baseZ + Math.cos(time * 0.8 + b.phase) * 0.09

      b.floatGroup.position.set(bx, bobY, bz)
      b.floatGroup.rotation.z = Math.sin(time * 2.2 + b.phase) * 0.14
      b.floatGroup.rotation.x = Math.cos(time * 1.9 + b.phase) * 0.11

      // 更新 6 段轻垂钓线（动态追踪归属钓手 3D 竿尖位置）
      const lp = b.linePos
      const startX = b.anchorPos.x
      const startY = b.anchorPos.y
      const startZ = b.anchorPos.z
      const endY = bobY + 0.22
      for (let s = 0; s < LINE_SEGMENTS; s += 1) {
        const u = s / (LINE_SEGMENTS - 1)
        const sag = Math.sin(u * Math.PI) * (0.28 + bitePulse * 0.08)
        lp[s * 3] = startX + (bx - startX) * u
        lp[s * 3 + 1] = startY + (endY - startY) * u - sag
        lp[s * 3 + 2] = startZ + (bz - startZ) * u
      }
      ;(b.line.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true

      // 同心扩展水波环
      for (let r = 0; r < b.ripples.length; r += 1) {
        const cycle = (time * (b.isActive ? 0.62 : 0.46) + b.phase * 0.2 + r * 0.5) % 1
        const ring = b.ripples[r]
        ring.position.set(bx, 0.028, bz)
        ring.scale.setScalar(0.65 + cycle * 2.45)
        ;(ring.material as THREE.MeshBasicMaterial).opacity = (1 - cycle) * (1 - cycle) * 0.48
      }

      // 传说鱼王金色光环旋转与呼吸
      if (b.goldAura) {
        b.goldAura.position.set(bx, 0.036, bz)
        b.goldAura.rotation.y = time * 0.85
        const pulse = 0.94 + Math.sin(time * 3.1 + b.phase) * 0.11
        b.goldAura.scale.setScalar(pulse)
      }

      // 间歇跃水 3D 鱼弧 + 破水/入水水花
      if (b.leapProgress < 0) {
        b.leapCooldown -= step
        if (b.leapCooldown <= 0) {
          b.leapProgress = 0
          b.leapSplashedOut = false
          b.leapAngle += 1.9 + hashUnit(b.key, Math.floor(time)) * 1.4
          b.leapFish.visible = true
          spawnSplash(
            bx + Math.cos(b.leapAngle) * b.leapRadius * 0.5,
            bz + Math.sin(b.leapAngle) * b.leapRadius * 0.5,
            b.rarity === 'legendary' ? 0.95 : 0.65,
            b.rarity === 'legendary',
          )
        }
      } else {
        b.leapProgress += step * 1.15
        const u = b.leapProgress
        if (u >= 1) {
          b.leapFish.visible = false
          b.leapProgress = -1
          b.leapCooldown = (b.rarity === 'legendary' ? 4.2 : 6.2) + hashUnit(b.key, Math.floor(time * 3)) * 5.8
          const landX = bx - Math.cos(b.leapAngle) * b.leapRadius * 0.5
          const landZ = bz - Math.sin(b.leapAngle) * b.leapRadius * 0.5
          spawnSplash(landX, landZ, b.rarity === 'legendary' ? 1.05 : 0.72, b.rarity === 'legendary')
        } else {
          const dirX = -Math.cos(b.leapAngle)
          const dirZ = -Math.sin(b.leapAngle)
          const along = (u - 0.5) * b.leapRadius
          const arcH = b.rarity === 'legendary' ? 1.15 : 0.82
          const ly = Math.sin(u * Math.PI) * arcH - 0.10
          const dydu = Math.cos(u * Math.PI) * Math.PI * arcH
          b.leapFish.position.set(bx + dirX * along, ly, bz + dirZ * along)
          b.leapFish.rotation.set(0, Math.atan2(dirX, dirZ), 0)
          b.leapFish.rotateX(-Math.atan2(dydu, b.leapRadius))
          b.leapTail.rotation.y = Math.sin(time * 18) * 0.5
          if (!b.leapSplashedOut && u > 0.45) b.leapSplashedOut = true
        }
      }
    }

    // 3. 水花爆发粒子物理更新
    let anyDropletDirty = false
    for (let i = 0; i < MAX_DROPLETS; i += 1) {
      const d = droplets[i]
      if (!d.active) continue
      anyDropletDirty = true
      d.age += step
      if (d.age >= d.maxAge || d.y < -0.22) {
        d.active = false
        dummy.position.set(0, -10, 0)
        dummy.scale.setScalar(0)
        dummy.updateMatrix()
        dropletMesh.setMatrixAt(i, dummy.matrix)
        continue
      }
      d.vy -= 10.8 * step
      d.x += d.vx * step
      d.y += d.vy * step
      d.z += d.vz * step
      const lifeRatio = 1 - d.age / d.maxAge
      dummy.position.set(d.x, d.y, d.z)
      dummy.scale.setScalar(d.size * (0.25 + 0.75 * lifeRatio))
      dummy.updateMatrix()
      dropletMesh.setMatrixAt(i, dummy.matrix)
    }
    if (anyDropletDirty) dropletMesh.instanceMatrix.needsUpdate = true

    for (const r of splashRings) {
      if (!r.active) continue
      r.age += step
      if (r.age >= r.maxAge) {
        r.active = false
        r.mesh.visible = false
        continue
      }
      const u = r.age / r.maxAge
      r.mesh.scale.setScalar(0.35 + u * r.maxScale)
      r.mat.opacity = (1 - u) * (1 - u) * 0.72
    }

    // 4. 高空盘旋海鸥（振翅 + 滑翔循环）
    for (const g of seagulls) {
      const ang = g.phase + time * g.speed
      const gx = g.cx + Math.cos(ang) * g.rx
      const gz = g.cz + Math.sin(ang) * g.rz
      const vx = -Math.sin(ang) * g.rx * g.speed
      const vz = Math.cos(ang) * g.rz * g.speed
      const gy = g.altitude + Math.sin(time * 0.65 + g.flapOffset) * 0.65

      g.root.position.set(gx, gy, gz)
      g.root.rotation.y = Math.atan2(vx, vz)
      g.root.rotation.z = Math.sign(g.speed) * 0.18

      // 约 60% 时间轻柔扇翅，40% 时间舒展滑翔
      const glideCycle = (time * 0.32 + g.flapOffset) % 1
      const flapAmp = glideCycle < 0.6 ? Math.sin((glideCycle / 0.6) * Math.PI) : 0
      const flap = Math.sin(time * 6.8 + g.flapOffset) * 0.48 * flapAmp + 0.06
      g.leftWing.rotation.z = flap
      g.rightWing.rotation.z = -flap
    }

    // 5. 《风之杖》风格半透明海风丝带
    for (const b of breezeRibbons) {
      b.age += step
      if (b.age >= b.life) {
        b.age = 0
        b.x = -32 - hashUnit(`rbx:${Math.floor(time)}`, Math.floor(b.phase * 10)) * 12
        b.z = (hashUnit(`rbz:${Math.floor(time * 2)}`, Math.floor(b.phase * 17)) - 0.5) * 44
        b.y = 2.8 + hashUnit(`rby:${Math.floor(time)}`, Math.floor(b.phase * 23)) * 4.8
      }
      b.x += b.speed * step
      b.z += Math.sin(time * 0.45 + b.phase) * 0.55 * step

      const uLife = b.age / b.life
      const fade = Math.sin(uLife * Math.PI)
      b.mat.opacity = 0.20 * fade * fade

      const pos = b.posAttr
      const segs = pos.count / 2 - 1
      for (let s = 0; s <= segs; s += 1) {
        const u = s / segs
        const lx = (u - 0.5) * b.length
        const ly = Math.sin(u * Math.PI * 2.2 - time * 3.4 + b.phase) * 0.28
        const lz = Math.cos(u * Math.PI * 1.6 - time * 2.4 + b.phase) * 0.36
        const halfW = 0.11 * Math.sin(u * Math.PI)
        const iTop = s
        const iBot = s + segs + 1
        pos.setXYZ(iTop, lx, ly + halfW, lz)
        pos.setXYZ(iBot, lx, ly - halfW, lz)
      }
      pos.needsUpdate = true
      b.mesh.position.set(b.x, b.y, b.z)
    }
  }

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const b of bobbers.values()) disposeBobberActor(b)
    bobbers.clear()
    for (const geo of ownedGeometries) geo.dispose()
    for (const mat of ownedMaterials) mat.dispose()
    ownedGeometries.length = 0
    ownedMaterials.length = 0
  }

  return {
    group,
    spawnSplash,
    syncBobbers,
    update,
    dispose,
  }
}
