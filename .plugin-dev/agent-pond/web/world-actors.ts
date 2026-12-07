/**
 * 灵池环礁 3D 生态与动态角色系统：
 * - 可 WASD/方向键驾驶（含第一视角船舵支持、自动环礁巡航与海岸平滑避障）的流线 V 型船首热带快艇
 * - 6 大世界真实渔场专属 3D 区域鱼群与标志性海洋生物（马尔代夫魔鬼鱼、千岛湖锦鲤与胖头鱼、
 *   濑户内海真鲷与蓝鳍金枪鱼、罗弗敦极光虎鲸、圣托里尼脉动章鱼、佛罗里达跃浪蓝枪鱼）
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
): BoatActor {
  const group = new THREE.Group()
  group.name = 'atoll-motorboat'

  // 倾斜与浮沉子节点，将位置/航向与横滚/纵倾解耦
  const body = new THREE.Group()
  group.add(body)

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
  body.add(rimMesh)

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
  body.add(foredeck)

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
    body.add(bench)
  }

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
  body.add(windshield)

  const shieldRim = new THREE.Mesh(
    new THREE.TorusGeometry(0.46, 0.016, 6, 20, Math.PI * 0.84),
    mats.boatTrim,
  )
  shieldRim.position.set(0, 0.49, 0.15)
  shieldRim.rotation.x = Math.PI / 2 - 0.22
  shieldRim.rotation.z = Math.PI * 0.08
  body.add(shieldRim)

  // 5. 船尾薄荷绿舷外挂机与高速旋转螺旋桨
  const outboardPivot = new THREE.Group()
  outboardPivot.position.set(0, 0.21, -1.17)
  body.add(outboardPivot)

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
  let fpBlend = 0
  let idleTimer = 5.0
  let smoothTurn = 0
  let smoothPitch = 0
  let currentRoll = 0
  let currentPitch = 0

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
      captainBlob.root.position.set(0, 0.22 - fpBlend * 0.06, -0.19 + fpBlend * 0.12)
      captainBlob.root.scale.setScalar(0.68 - fpBlend * 0.14)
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
}

interface HeroMarineActor {
  kind: 'manta' | 'koi-monarch' | 'tuna-monarch' | 'orca' | 'octopus' | 'marlin-breach'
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
  // Octopus bulbous mantle & 8 radial tentacles
  mantle?: THREE.Group
  tentacles?: THREE.Group[]
  // Orca surfacing splash guard
  surfaced?: boolean
  // Breaching Marlin state
  breachCooldown: number
  breachProgress: number // < 0 swimming underwater, 0..1 leaping arc
  breachStartX: number
  breachStartZ: number
  breachDirX: number
  breachDirZ: number
  breachSpan: number
  breachHeight: number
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

/** 扁圆高身热带蝶鱼/蓝吊/真鲷体型 */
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

/** 细长流线鱼雷体型（蓝鳍金枪鱼 / 峡湾三文鱼 / 大西洋蓝枪鱼） */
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

/** 丰腴大头体型（千岛湖胖头鱼） */
function createBigheadCarpGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, -0.22),
    new THREE.Vector2(0.036, -0.15),
    new THREE.Vector2(0.086, -0.03),
    new THREE.Vector2(0.122, 0.09),
    new THREE.Vector2(0.126, 0.17),
    new THREE.Vector2(0.078, 0.24),
    new THREE.Vector2(0.001, 0.27),
  ]
  const geo = new THREE.LatheGeometry(pts, 10)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.76, 0.92, 1.12)
  geo.computeVertexNormals()
  return geo
}

/** 优雅修长纺锤锦鲤体型 */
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

/** 陡峭方额流线鬼头刀（Mahi-mahi）体型 */
function createMahiBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, -0.25),
    new THREE.Vector2(0.026, -0.17),
    new THREE.Vector2(0.068, -0.03),
    new THREE.Vector2(0.102, 0.10),
    new THREE.Vector2(0.108, 0.21),
    new THREE.Vector2(0.068, 0.25),
    new THREE.Vector2(0.001, 0.26),
  ]
  const geo = new THREE.LatheGeometry(pts, 10)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.42, 1.04, 1.18)
  geo.computeVertexNormals()
  return geo
}

/** 厚肩圆润北极真鳕体型 */
function createCodBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, -0.22),
    new THREE.Vector2(0.036, -0.14),
    new THREE.Vector2(0.084, -0.02),
    new THREE.Vector2(0.104, 0.10),
    new THREE.Vector2(0.088, 0.19),
    new THREE.Vector2(0.001, 0.25),
  ]
  const geo = new THREE.LatheGeometry(pts, 10)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.66, 0.84, 1.15)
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

/** 飘逸长纱锦鲤尾鳍 */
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

/** 高展弦比月牙镰刀尾鳍（蓝鳍金枪鱼 / 蓝枪鱼） */
function createCrescentTailGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0)
  shape.quadraticCurveTo(-0.07, 0.14, -0.19, 0.23)
  shape.quadraticCurveTo(-0.11, 0.09, -0.08, 0)
  shape.quadraticCurveTo(-0.11, -0.09, -0.19, -0.23)
  shape.quadraticCurveTo(-0.07, -0.14, 0, 0)
  const geo = new THREE.ShapeGeometry(shape, 5)
  geo.rotateY(Math.PI / 2)
  return geo
}

/** 宽厚圆扇尾鳍（千岛胖头鱼 / 北极真鳕） */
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

/** 鬼头刀贯穿全背的亮绿背鳍冠 */
function createLongCrestDorsalGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0.22, 0)
  shape.quadraticCurveTo(0.16, 0.10, 0.04, 0.095)
  shape.quadraticCurveTo(-0.08, 0.08, -0.20, 0.02)
  shape.lineTo(-0.20, 0)
  shape.closePath()
  const geo = new THREE.ShapeGeometry(shape, 4)
  geo.rotateY(-Math.PI / 2) // 位于 YZ 平面，+X(原) -> +Z(鱼头)
  return geo
}

/** 大西洋蓝枪鱼高耸帆状背鳍 */
function createMarlinSailGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0.16, 0)
  shape.quadraticCurveTo(0.12, 0.26, 0.04, 0.25)
  shape.quadraticCurveTo(-0.04, 0.16, -0.18, 0.05)
  shape.lineTo(-0.18, 0)
  shape.closePath()
  const geo = new THREE.ShapeGeometry(shape, 5)
  geo.rotateY(-Math.PI / 2)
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

/** 魔鬼鱼优雅菱形内翼 / 外翼几何 */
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

/** 极光虎鲸标志性流线躯干 */
function createOrcaBodyGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.002, -1.75),
    new THREE.Vector2(0.11, -1.25),
    new THREE.Vector2(0.29, -0.58),
    new THREE.Vector2(0.48, 0.12),
    new THREE.Vector2(0.50, 0.72),
    new THREE.Vector2(0.38, 1.24),
    new THREE.Vector2(0.18, 1.56),
    new THREE.Vector2(0.002, 1.72),
  ]
  const geo = new THREE.LatheGeometry(pts, 14)
  geo.rotateX(Math.PI / 2)
  geo.scale(0.84, 0.92, 1.0)
  geo.computeVertexNormals()
  return geo
}

/** 极光虎鲸水平双叶尾叶（Flukes） */
function createOrcaFlukesGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0.14)
  shape.quadraticCurveTo(0.36, 0.06, 0.68, -0.26)
  shape.quadraticCurveTo(0.28, -0.20, 0.05, -0.08)
  shape.lineTo(0, -0.14)
  shape.lineTo(-0.05, -0.08)
  shape.quadraticCurveTo(-0.28, -0.20, -0.68, -0.26)
  shape.quadraticCurveTo(-0.36, 0.06, 0, 0.14)
  shape.closePath()
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.055,
    bevelEnabled: true,
    bevelThickness: 0.018,
    bevelSize: 0.014,
    bevelSegments: 2,
  })
  geo.rotateX(-Math.PI / 2)
  geo.translate(0, -0.028, 0)
  geo.computeVertexNormals()
  return geo
}

/** 极光虎鲸高耸镰刀状背鳍 */
function createOrcaDorsalFinGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0.36, 0)
  shape.quadraticCurveTo(0.12, 0.56, -0.06, 0.88)
  shape.quadraticCurveTo(-0.18, 0.45, -0.34, 0)
  shape.closePath()
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.06,
    bevelEnabled: true,
    bevelThickness: 0.018,
    bevelSize: 0.014,
    bevelSegments: 2,
  })
  geo.rotateY(-Math.PI / 2)
  geo.translate(0.03, 0, 0)
  geo.computeVertexNormals()
  return geo
}

/** 地中海章鱼圆润球状套膜头部 */
function createOctopusMantleGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.002, 0.0),
    new THREE.Vector2(0.26, 0.06),
    new THREE.Vector2(0.34, 0.24),
    new THREE.Vector2(0.38, 0.48),
    new THREE.Vector2(0.33, 0.70),
    new THREE.Vector2(0.18, 0.84),
    new THREE.Vector2(0.002, 0.90),
  ]
  const geo = new THREE.LatheGeometry(pts, 14)
  geo.computeVertexNormals()
  return geo
}

/** 地中海章鱼优雅卷曲触手（沿 -Y / +Z 外展弯曲） */
function createOctopusTentacleGeometry(): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, -0.14, 0.20),
    new THREE.Vector3(0, -0.16, 0.46),
    new THREE.Vector3(0, -0.05, 0.68),
    new THREE.Vector3(0, 0.06, 0.80),
  ])
  const geo = new THREE.TubeGeometry(curve, 10, 0.056, 6, false)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  // 从根部到触手尖端自然收细
  for (let i = 0; i < pos.count; i += 1) {
    const z = pos.getZ(i)
    const t = clamp(z / 0.80, 0, 1)
    const center = curve.getPoint(t)
    const taper = 1 - t * 0.72
    pos.setXYZ(
      i,
      center.x + (pos.getX(i) - center.x) * taper,
      center.y + (pos.getY(i) - center.y) * taper,
      center.z + (pos.getZ(i) - center.z) * taper,
    )
  }
  geo.computeVertexNormals()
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
  fisheryKey: FisheryKey = 'maldives',
): LagoonLifeSystem {
  const activeFishery: FisheryKey =
    fisheryKey === 'qiandaohu' ||
    fisheryKey === 'setouchi' ||
    fisheryKey === 'lofoten' ||
    fisheryKey === 'santorini' ||
    fisheryKey === 'floridakeys'
      ? fisheryKey
      : 'maldives'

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
  // A. 6 大世界渔场专属 3D 区域鱼群 + 标志性海洋奇观生物（全部缓存几何与材质，update 零分配）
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
  const primaryR = primaryHome ? primaryHome.radius : 5.8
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
    },
  ): void => {
    const home = homePool.length > 0 ? homePool[idx % homePool.length] : null
    const schoolIdx = Math.floor(idx / 3)
    const rSeed = hashUnit(`${activeFishery}-fish:${idx}`, 19)
    const dir = schoolIdx % 2 === 0 ? 1 : -1
    const rExtra = opts?.radiusBoost ?? 0
    const baseR = home
      ? home.radius +
        1.45 +
        rExtra +
        rSeed * Math.max(1.8, home.shoalRadius - home.radius - 1.2)
      : 5.0 + rExtra + rSeed * 6.0
    const rx = baseR * (0.92 + hashUnit(`${activeFishery}-rfx:${idx}`, 5) * 0.24)
    const rz = baseR * (0.86 + hashUnit(`${activeFishery}-rfz:${idx}`, 11) * 0.24)
    const angle = (schoolIdx * 1.48 + (idx % 3) * 0.24) % TAU

    const hx = home ? home.x : 0
    const hz = home ? home.z : 0
    const initX = hx + Math.cos(angle) * rx
    const initZ = hz + Math.sin(angle) * rz
    const baseDepth =
      (opts?.depthMin ?? -0.19) - hashUnit(`${activeFishery}-rfd:${idx}`, 43) * (opts?.depthSpread ?? 0.22)

    root.position.set(initX, baseDepth, initZ)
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
      angularVel:
        dir * (0.24 + hashUnit(`${activeFishery}-rfv:${idx}`, 37) * 0.16) * (opts?.speedScale ?? 1),
      baseDepth,
      wobblePhase: rSeed * TAU,
      wobbleAmp: opts?.wobbleAmp ?? 0.42,
      tailFreq: (opts?.tailFreq ?? 7.8) + rSeed * 3.2,
      tailAmp: opts?.tailAmp ?? 0.46,
      prevX: initX,
      prevZ: initZ,
    })
  }

  if (activeFishery === 'maldives') {
    // 🇲🇻 马尔代夫珊瑚环礁：皇家蓝吊鱼 + 黄金蝶鱼 + 珊瑚小丑鱼 + 1 条优雅滑翔魔鬼鱼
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
      const species = i % 3 // 0: 皇家蓝吊, 1: 黄金蝶鱼, 2: 珊瑚小丑鱼
      const scale = 0.96 + hashUnit(`maldives-s:${i}`, 29) * 0.56
      const root = new THREE.Group()
      root.scale.setScalar(scale)

      let tailMesh: THREE.Mesh
      if (species === 0) {
        // 皇家蓝吊鱼（电光宝蓝身 + 鲜明金黄剪刀尾）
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
        // 黄金蝶鱼（高身明黄 + 黑眼带 + 琥珀背鳍）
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

    // 1 条优雅波浪滑翔的浅海魔鬼鱼（Manta Ray）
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

    // 双前额角鳍（头鳍）
    const hornL = new THREE.Mesh(mantaHornGeo, mantaBackMat)
    hornL.position.set(0.17, 0.0, 0.62)
    hornL.rotation.y = -0.18
    const hornR = new THREE.Mesh(mantaHornGeo, mantaBackMat)
    hornR.position.set(-0.17, 0.0, 0.62)
    hornR.rotation.y = 0.18
    mantaPivot.add(hornL, hornR)

    // 左右双节波浪扇动宽翼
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
    })
  } else if (activeFishery === 'qiandaohu') {
    // 🇨🇳 千岛湖 · 烟雨江南湾：红白/金白飘逸锦鲤 + 丰腴玉银千岛胖头鱼 + 2 条巨型荷畔锦鲤王
    const koiBodyGeo = trackGeo(createKoiBodyGeometry())
    const koiTailGeo = trackGeo(createFlowingKoiTailGeometry())
    const bigheadBodyGeo = trackGeo(createBigheadCarpGeometry())
    const broadTailGeo = trackGeo(createBroadTailGeometry())
    const pecFinGeo = trackGeo(createPectoralFinGeometry())
    const koiPatchGeo = trackGeo(new THREE.SphereGeometry(0.068, 8, 6))
    koiPatchGeo.scale(0.86, 0.44, 1.38)

    const koiWhiteMat = makeFishMat('#fffdf8', { emissive: '#fff7ed', emissiveIntensity: 0.24, roughness: 0.2 })
    const koiRedMat = makeFishMat('#e63946', { emissive: '#ef4444', emissiveIntensity: 0.26, roughness: 0.22 })
    const koiGoldMat = makeFishMat('#f59e0b', { emissive: '#fbbf24', emissiveIntensity: 0.28, roughness: 0.2 })
    const koiVeilMat = makeFishMat('#fff7ed', {
      emissive: '#fef3c7',
      emissiveIntensity: 0.22,
      roughness: 0.28,
      doubleSide: true,
      transparent: true,
      opacity: 0.88,
    })
    const koiGoldVeilMat = makeFishMat('#fde68a', {
      emissive: '#fbbf24',
      emissiveIntensity: 0.24,
      roughness: 0.28,
      doubleSide: true,
      transparent: true,
      opacity: 0.88,
    })

    const carpJadeMat = makeFishMat('#5c8a7a', { emissive: '#2d5a4c', emissiveIntensity: 0.2, roughness: 0.26, metalness: 0.18 })
    const carpSilverBellyMat = makeFishMat('#cfe3dc', { emissive: '#a7c4bc', emissiveIntensity: 0.18, roughness: 0.22, metalness: 0.24 })
    const carpFinMat = makeFishMat('#7ba396', { emissive: '#4b7367', emissiveIntensity: 0.16, doubleSide: true })

    const buildKoiMesh = (isGold: boolean, scale: number) => {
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

      return { root, tail, leftPec, rightPec }
    }

    // 14 条红白 / 金白锦鲤
    for (let i = 0; i < 14; i += 1) {
      const isGold = i % 3 === 1
      const scale = 1.05 + hashUnit(`qdh-koi:${i}`, 23) * 0.5
      const koi = buildKoiMesh(isGold, scale)
      pushSchoolFish(i, koi.root, koi.tail, {
        leftPec: koi.leftPec,
        rightPec: koi.rightPec,
        speedScale: 0.78,
        depthMin: -0.16,
        depthSpread: 0.16,
        tailFreq: 5.8,
        tailAmp: 0.52,
      })
    }

    // 10 条玉银千岛胖头鱼
    for (let i = 0; i < 10; i += 1) {
      const scale = 1.15 + hashUnit(`qdh-carp:${i}`, 31) * 0.48
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(bigheadBodyGeo, carpJadeMat))

      const belly = new THREE.Mesh(koiPatchGeo, carpSilverBellyMat)
      belly.position.set(0, -0.055, 0.05)
      belly.scale.set(1.25, 0.72, 1.55)
      root.add(belly)

      const tail = new THREE.Mesh(broadTailGeo, carpFinMat)
      tail.position.set(0, 0, -0.22)
      root.add(tail)

      const leftPec = new THREE.Mesh(pecFinGeo, carpFinMat)
      leftPec.position.set(0.072, -0.04, 0.08)
      const rightPec = new THREE.Mesh(pecFinGeo, carpFinMat)
      rightPec.position.set(-0.072, -0.04, 0.08)
      rightPec.scale.x = -1
      root.add(leftPec, rightPec)

      const dorsal = new THREE.Mesh(dorsalGeo, carpFinMat)
      dorsal.position.set(0, 0.105, -0.02)
      root.add(dorsal)

      pushSchoolFish(14 + i, root, tail, {
        leftPec,
        rightPec,
        radiusBoost: 0.9,
        speedScale: 0.65,
        depthMin: -0.24,
        depthSpread: 0.22,
        tailFreq: 5.2,
      })
    }

    // 2 条格外醒目的荷畔巨型锦鲤王（一红白一金白）
    for (let k = 0; k < 2; k += 1) {
      const monarch = buildKoiMesh(k === 1, 1.78)
      const mRoot = new THREE.Group()
      mRoot.add(monarch.root)
      const rx = primaryR + 2.4 + k * 1.4
      const rz = primaryR + 2.1 + k * 1.2
      const startAng = k * Math.PI + 0.6
      const ix = primaryCx + Math.cos(startAng) * rx
      const iz = primaryCz + Math.sin(startAng) * rz
      mRoot.position.set(ix, -0.17, iz)
      fishGroup.add(mRoot)

      heroCreatures.push({
        kind: 'koi-monarch',
        root: mRoot,
        bodyPivot: monarch.root,
        homeX: primaryCx,
        homeZ: primaryCz,
        orbitRx: rx,
        orbitRz: rz,
        angle: startAng,
        angularVel: (k === 0 ? 1 : -1) * 0.17,
        baseDepth: -0.17,
        phase: k * 2.4,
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
      })
    }
  } else if (activeFishery === 'setouchi') {
    // 🇯🇵 濑户内海 · 樱花渔港：绯红真鲷 + 金属蓝鳍金枪鱼（月牙镰刀尾）+ 1 条巨型蓝鳍金枪鱼王
    const discBodyGeo = trackGeo(createDiscFishBodyGeometry())
    const torpedoBodyGeo = trackGeo(createTorpedoBodyGeometry())
    const crescentTailGeo = trackGeo(createCrescentTailGeometry())
    const pecFinGeo = trackGeo(createPectoralFinGeometry())
    const tunaBellyGeo = trackGeo(new THREE.SphereGeometry(0.064, 8, 6))
    tunaBellyGeo.scale(0.75, 0.55, 2.45)

    const breamRoseMat = makeFishMat('#fb7185', {
      emissive: '#e11d48',
      emissiveIntensity: 0.24,
      roughness: 0.18,
      metalness: 0.26,
    })
    const breamFinMat = makeFishMat('#fda4af', {
      emissive: '#fb7185',
      emissiveIntensity: 0.22,
      doubleSide: true,
    })

    const tunaCobaltMat = makeFishMat('#1e3a8a', {
      emissive: '#1d4ed8',
      emissiveIntensity: 0.22,
      roughness: 0.16,
      metalness: 0.52,
    })
    const tunaSilverMat = makeFishMat('#cbd5e1', {
      emissive: '#93c5fd',
      emissiveIntensity: 0.2,
      roughness: 0.15,
      metalness: 0.58,
    })
    const tunaFinMat = makeFishMat('#38bdf8', {
      emissive: '#0284c7',
      emissiveIntensity: 0.2,
      roughness: 0.2,
      metalness: 0.4,
      doubleSide: true,
    })

    const buildTuna = (scale: number) => {
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(torpedoBodyGeo, tunaCobaltMat))
      const belly = new THREE.Mesh(tunaBellyGeo, tunaSilverMat)
      belly.position.set(0, -0.024, 0.02)
      root.add(belly)

      const tail = new THREE.Mesh(crescentTailGeo, tunaFinMat)
      tail.position.set(0, 0, -0.30)
      root.add(tail)

      const dorsal = new THREE.Mesh(dorsalGeo, tunaCobaltMat)
      dorsal.position.set(0, 0.085, 0.04)
      dorsal.scale.set(0.85, 1.1, 1.25)
      root.add(dorsal)

      const leftPec = new THREE.Mesh(pecFinGeo, tunaSilverMat)
      leftPec.position.set(0.048, -0.015, 0.09)
      const rightPec = new THREE.Mesh(pecFinGeo, tunaSilverMat)
      rightPec.position.set(-0.048, -0.015, 0.09)
      rightPec.scale.x = -1
      root.add(leftPec, rightPec)

      return { root, tail, leftPec, rightPec }
    }

    // 14 条绯红闪烁濑户真鲷
    for (let i = 0; i < 14; i += 1) {
      const scale = 1.02 + hashUnit(`seto-bream:${i}`, 17) * 0.46
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(discBodyGeo, breamRoseMat))

      const tail = new THREE.Mesh(fishTailGeo, breamFinMat)
      tail.position.set(0, 0, -0.18)
      root.add(tail)

      const dorsal = new THREE.Mesh(dorsalGeo, breamFinMat)
      dorsal.position.set(0, 0.135, 0.01)
      dorsal.scale.set(0.95, 1.15, 1.45)
      root.add(dorsal)

      pushSchoolFish(i, root, tail, {
        depthMin: -0.18,
        depthSpread: 0.2,
        speedScale: 0.92,
      })
    }

    // 10 条金属蓝鳍金枪鱼（外圈高速巡航）
    for (let i = 0; i < 10; i += 1) {
      const scale = 1.18 + hashUnit(`seto-tuna:${i}`, 29) * 0.44
      const tuna = buildTuna(scale)
      pushSchoolFish(14 + i, tuna.root, tuna.tail, {
        radiusBoost: 1.5,
        speedScale: 1.38,
        depthMin: -0.25,
        depthSpread: 0.22,
        tailFreq: 11.5,
        tailAmp: 0.38,
      })
    }

    // 1 条巨型蓝鳍金枪鱼王
    const bigTuna = buildTuna(2.15)
    const tRoot = new THREE.Group()
    tRoot.add(bigTuna.root)
    const rx = primaryShoalR + 2.8
    const rz = primaryShoalR + 1.8
    const ix = primaryCx + rx
    const iz = primaryCz
    tRoot.position.set(ix, -0.32, iz)
    fishGroup.add(tRoot)

    heroCreatures.push({
      kind: 'tuna-monarch',
      root: tRoot,
      bodyPivot: bigTuna.root,
      homeX: primaryCx,
      homeZ: primaryCz,
      orbitRx: rx,
      orbitRz: rz,
      angle: 1.1,
      angularVel: -0.28,
      baseDepth: -0.32,
      phase: 1.5,
      prevX: ix,
      prevZ: iz,
      tail: bigTuna.tail,
      breachCooldown: 0,
      breachProgress: -1,
      breachStartX: 0,
      breachStartZ: 0,
      breachDirX: 0,
      breachDirZ: 1,
      breachSpan: 0,
      breachHeight: 0,
    })
  } else if (activeFishery === 'lofoten') {
    // 🇳🇴 罗弗敦 · 极光峡湾：银橄榄北极真鳕 + 红宝石背峡湾三文鱼 + 1 头巡游深海极光虎鲸
    const codBodyGeo = trackGeo(createCodBodyGeometry())
    const broadTailGeo = trackGeo(createBroadTailGeometry())
    const torpedoBodyGeo = trackGeo(createTorpedoBodyGeometry())
    const ridgeGeo = trackGeo(new THREE.SphereGeometry(0.056, 8, 6))
    ridgeGeo.scale(0.68, 0.56, 2.75)

    const codOliveMat = makeFishMat('#6e8271', { emissive: '#4b6352', emissiveIntensity: 0.2, roughness: 0.28, metalness: 0.2 })
    const codSilverMat = makeFishMat('#cbd5e1', { emissive: '#94a3b8', emissiveIntensity: 0.18, roughness: 0.22, metalness: 0.28 })
    const codFinMat = makeFishMat('#8fa392', { emissive: '#5a705e', emissiveIntensity: 0.16, doubleSide: true })

    const salmonSilverMat = makeFishMat('#d8e2ec', { emissive: '#94a3b8', emissiveIntensity: 0.22, roughness: 0.16, metalness: 0.45 })
    const salmonRubyMat = makeFishMat('#e11d48', { emissive: '#f43f5e', emissiveIntensity: 0.3, roughness: 0.2 })
    const salmonFinMat = makeFishMat('#fb7185', { emissive: '#e11d48', emissiveIntensity: 0.24, doubleSide: true })

    // 12 条银橄榄北极真鳕
    for (let i = 0; i < 12; i += 1) {
      const scale = 1.12 + hashUnit(`lof-cod:${i}`, 19) * 0.45
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(codBodyGeo, codOliveMat))
      const belly = new THREE.Mesh(ridgeGeo, codSilverMat)
      belly.position.set(0, -0.044, 0.02)
      belly.scale.set(1.15, 0.72, 0.9)
      root.add(belly)

      const tail = new THREE.Mesh(broadTailGeo, codFinMat)
      tail.position.set(0, 0, -0.22)
      root.add(tail)

      const d1 = new THREE.Mesh(dorsalGeo, codFinMat)
      d1.position.set(0, 0.095, 0.07)
      const d2 = new THREE.Mesh(dorsalGeo, codFinMat)
      d2.position.set(0, 0.085, -0.05)
      d2.scale.setScalar(0.85)
      root.add(d1, d2)

      pushSchoolFish(i, root, tail, {
        speedScale: 0.85,
        depthMin: -0.22,
        depthSpread: 0.24,
      })
    }

    // 10 条红宝石背峡湾三文鱼
    for (let i = 0; i < 10; i += 1) {
      const scale = 1.08 + hashUnit(`lof-sal:${i}`, 29) * 0.46
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(torpedoBodyGeo, salmonSilverMat))
      const rubyBack = new THREE.Mesh(ridgeGeo, salmonRubyMat)
      rubyBack.position.set(0, 0.044, 0.02)
      root.add(rubyBack)

      const tail = new THREE.Mesh(fishTailGeo, salmonFinMat)
      tail.position.set(0, 0, -0.30)
      root.add(tail)

      const dorsal = new THREE.Mesh(dorsalGeo, salmonRubyMat)
      dorsal.position.set(0, 0.095, 0.01)
      root.add(dorsal)

      pushSchoolFish(12 + i, root, tail, {
        radiusBoost: 0.8,
        speedScale: 1.22,
        depthMin: -0.18,
        depthSpread: 0.18,
        tailFreq: 9.8,
      })
    }

    // 1 头庄严深海极光虎鲸（Orca）巡游峡湾外海并周期优雅破水露背鳍
    const orcaBodyGeo = trackGeo(createOrcaBodyGeometry())
    const orcaFlukesGeo = trackGeo(createOrcaFlukesGeometry())
    const orcaDorsalGeo = trackGeo(createOrcaDorsalFinGeometry())
    const orcaEyePatchGeo = trackGeo(new THREE.SphereGeometry(0.14, 10, 8))
    orcaEyePatchGeo.scale(0.32, 0.58, 1.55)
    const orcaBellyGeo = trackGeo(new THREE.SphereGeometry(0.42, 12, 8))
    orcaBellyGeo.scale(0.76, 0.56, 2.7)
    const orcaFlipperGeo = trackGeo(new THREE.SphereGeometry(0.24, 10, 8))
    orcaFlipperGeo.scale(1.65, 0.18, 0.85)

    const orcaBlackMat = makeFishMat('#0f172a', {
      emissive: '#0ea5e9',
      emissiveIntensity: 0.08,
      roughness: 0.16,
      metalness: 0.25,
    })
    const orcaWhiteMat = makeFishMat('#f8fafc', {
      emissive: '#bae6fd',
      emissiveIntensity: 0.22,
      roughness: 0.22,
      metalness: 0.08,
    })
    const orcaSaddleMat = makeFishMat('#94a3b8', {
      emissive: '#38bdf8',
      emissiveIntensity: 0.16,
      roughness: 0.24,
    })

    const orcaRoot = new THREE.Group()
    orcaRoot.scale.setScalar(1.18)
    const orcaPivot = new THREE.Group()
    orcaRoot.add(orcaPivot)

    orcaPivot.add(new THREE.Mesh(orcaBodyGeo, orcaBlackMat))

    const belly = new THREE.Mesh(orcaBellyGeo, orcaWhiteMat)
    belly.position.set(0, -0.22, 0.15)
    orcaPivot.add(belly)

    const saddle = new THREE.Mesh(orcaEyePatchGeo, orcaSaddleMat)
    saddle.position.set(0, 0.34, -0.35)
    saddle.scale.set(2.4, 0.5, 1.8)
    orcaPivot.add(saddle)

    // 标志性雪白眼斑
    const patchL = new THREE.Mesh(orcaEyePatchGeo, orcaWhiteMat)
    patchL.position.set(0.32, 0.10, 1.02)
    patchL.rotation.y = 0.28
    const patchR = new THREE.Mesh(orcaEyePatchGeo, orcaWhiteMat)
    patchR.position.set(-0.32, 0.10, 1.02)
    patchR.rotation.y = -0.28
    orcaPivot.add(patchL, patchR)

    // 高耸镰刀背鳍
    const orcaDorsal = new THREE.Mesh(orcaDorsalGeo, orcaBlackMat)
    orcaDorsal.position.set(0, 0.34, 0.12)
    orcaPivot.add(orcaDorsal)

    // 双桨胸鳍
    const flipL = new THREE.Mesh(orcaFlipperGeo, orcaBlackMat)
    flipL.position.set(0.46, -0.14, 0.56)
    flipL.rotation.set(0.1, -0.35, -0.32)
    const flipR = new THREE.Mesh(orcaFlipperGeo, orcaBlackMat)
    flipR.position.set(-0.46, -0.14, 0.56)
    flipR.rotation.set(0.1, 0.35, 0.32)
    orcaPivot.add(flipL, flipR)

    // 上下拍水水平尾叶
    const flukePivot = new THREE.Group()
    flukePivot.position.set(0, 0.0, -1.62)
    flukePivot.add(new THREE.Mesh(orcaFlukesGeo, orcaBlackMat))
    orcaPivot.add(flukePivot)

    const rx = primaryShoalR + 4.4
    const rz = primaryShoalR + 3.2
    const ix = primaryCx + rx
    const iz = primaryCz
    orcaRoot.position.set(ix, -0.45, iz)
    fishGroup.add(orcaRoot)

    heroCreatures.push({
      kind: 'orca',
      root: orcaRoot,
      bodyPivot: orcaPivot,
      homeX: primaryCx,
      homeZ: primaryCz,
      orbitRx: rx,
      orbitRz: rz,
      angle: 0.3,
      angularVel: 0.115,
      baseDepth: -0.44,
      phase: 0.5,
      prevX: ix,
      prevZ: iz,
      tail: flukePivot,
      surfaced: false,
      breachCooldown: 0,
      breachProgress: -1,
      breachStartX: 0,
      breachStartZ: 0,
      breachDirX: 0,
      breachDirZ: 1,
      breachSpan: 0,
      breachHeight: 0,
    })
  } else if (activeFishery === 'santorini') {
    // 🇬🇷 圣托里尼 · 爱琴海崖港：银辉爱琴海鲈鱼 + 金带鲷 + 2 只软萌脉动珊瑚紫地中海章鱼
    const torpedoBodyGeo = trackGeo(createTorpedoBodyGeometry())
    const stripeGeo = trackGeo(new THREE.BoxGeometry(0.088, 0.024, 0.34))

    const bassSilverMat = makeFishMat('#e2e8f0', {
      emissive: '#7dd3fc',
      emissiveIntensity: 0.24,
      roughness: 0.14,
      metalness: 0.52,
    })
    const bassBackMat = makeFishMat('#334155', {
      emissive: '#1e3a8a',
      emissiveIntensity: 0.18,
      roughness: 0.24,
      metalness: 0.32,
    })
    const bassFinMat = makeFishMat('#93c5fd', {
      emissive: '#38bdf8',
      emissiveIntensity: 0.22,
      doubleSide: true,
    })
    const goldStripeMat = makeFishMat('#fbbf24', {
      emissive: '#f59e0b',
      emissiveIntensity: 0.32,
      roughness: 0.2,
    })

    // 20 条银辉地中海海鲈与金带鲷
    for (let i = 0; i < 20; i += 1) {
      const isGoldline = i % 3 === 2
      const scale = 0.96 + hashUnit(`sant-bass:${i}`, 23) * 0.44
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(isGoldline ? fishBodyGeo : torpedoBodyGeo, bassSilverMat))

      const backStripe = new THREE.Mesh(stripeGeo, isGoldline ? goldStripeMat : bassBackMat)
      backStripe.position.set(0, isGoldline ? 0.01 : 0.056, 0.01)
      root.add(backStripe)

      const tail = new THREE.Mesh(fishTailGeo, bassFinMat)
      tail.position.set(0, 0, isGoldline ? -0.18 : -0.30)
      root.add(tail)

      const d1 = new THREE.Mesh(dorsalGeo, bassFinMat)
      d1.position.set(0, 0.088, 0.05)
      const d2 = new THREE.Mesh(dorsalGeo, bassFinMat)
      d2.position.set(0, 0.082, -0.05)
      d2.scale.setScalar(0.8)
      root.add(d1, d2)

      pushSchoolFish(i, root, tail, {
        speedScale: 1.08,
        depthMin: -0.2,
        depthSpread: 0.22,
      })
    }

    // 2 只软萌脉动珊瑚紫地中海章鱼（球状套膜 + 8 条卷曲波浪触手）
    const octoMantleGeo = trackGeo(createOctopusMantleGeometry())
    const octoTentacleGeo = trackGeo(createOctopusTentacleGeometry())
    const octoEyeWhiteGeo = trackGeo(new THREE.SphereGeometry(0.072, 10, 8))
    const octoPupilGeo = trackGeo(new THREE.SphereGeometry(0.04, 8, 6))

    const octoColors = [
      { body: '#c026d3', emissive: '#e879f9', tentacle: '#d946ef' }, // 珊瑚紫罗兰
      { body: '#e11d74', emissive: '#f472b6', tentacle: '#f43f8e' }, // 珊瑚玫紫
    ]
    const octoEyeMat = makeFishMat('#ffffff', { emissive: '#ffffff', emissiveIntensity: 0.28, roughness: 0.15 })
    const octoPupilMat = makeFishMat('#1e1b4b', { emissiveIntensity: 0.05, roughness: 0.1 })

    for (let o = 0; o < 2; o += 1) {
      const pal = octoColors[o]
      const mantleMat = makeFishMat(pal.body, {
        emissive: pal.emissive,
        emissiveIntensity: 0.28,
        roughness: 0.28,
        metalness: 0.06,
      })
      const tentMat = makeFishMat(pal.tentacle, {
        emissive: pal.emissive,
        emissiveIntensity: 0.24,
        roughness: 0.32,
      })

      const octoRoot = new THREE.Group()
      octoRoot.scale.setScalar(1.24 - o * 0.14)
      const octoPivot = new THREE.Group()
      // 喷射游动时圆润套膜朝前进方向(+Z)略微前倾
      octoPivot.rotation.x = 0.62
      octoRoot.add(octoPivot)

      const mantleGroup = new THREE.Group()
      mantleGroup.add(new THREE.Mesh(octoMantleGeo, mantleMat))
      // 一对俏皮大眼睛
      for (const side of [-1, 1]) {
        const eye = new THREE.Mesh(octoEyeWhiteGeo, octoEyeMat)
        eye.position.set(side * 0.19, 0.24, 0.24)
        const pupil = new THREE.Mesh(octoPupilGeo, octoPupilMat)
        pupil.position.set(side * 0.20, 0.24, 0.295)
        mantleGroup.add(eye, pupil)
      }
      octoPivot.add(mantleGroup)

      // 8 条径向卷曲摆动触手
      const tentacles: THREE.Group[] = []
      for (let t = 0; t < 8; t += 1) {
        const tAng = (t / 8) * TAU
        const radialHolder = new THREE.Group()
        radialHolder.rotation.y = tAng
        radialHolder.position.set(0, 0.05, 0)

        const tentPivot = new THREE.Group()
        tentPivot.position.set(0, 0, 0.20)
        tentPivot.add(new THREE.Mesh(octoTentacleGeo, tentMat))
        radialHolder.add(tentPivot)
        octoPivot.add(radialHolder)
        tentacles.push(tentPivot)
      }

      const rx = primaryR + 3.1 + o * 2.2
      const rz = primaryR + 2.6 + o * 1.9
      const startAng = o * Math.PI + 0.8
      const ix = primaryCx + Math.cos(startAng) * rx
      const iz = primaryCz + Math.sin(startAng) * rz
      octoRoot.position.set(ix, -0.36, iz)
      fishGroup.add(octoRoot)

      heroCreatures.push({
        kind: 'octopus',
        root: octoRoot,
        bodyPivot: octoPivot,
        homeX: primaryCx,
        homeZ: primaryCz,
        orbitRx: rx,
        orbitRz: rz,
        angle: startAng,
        angularVel: (o === 0 ? 1 : -1) * 0.165,
        baseDepth: -0.34 - o * 0.08,
        phase: o * 2.6,
        prevX: ix,
        prevZ: iz,
        mantle: mantleGroup,
        tentacles,
        breachCooldown: 0,
        breachProgress: -1,
        breachStartX: 0,
        breachStartZ: 0,
        breachDirX: 0,
        breachDirZ: 1,
        breachSpan: 0,
        breachHeight: 0,
      })
    }
  } else {
    // 🇺🇸 佛罗里达礁岛 · 落日海明威港：霓虹翡翠金鬼头刀（Mahi-mahi）+ 长吻高帆大西洋蓝枪鱼 + 2 条周期跃浪蓝枪鱼
    const mahiBodyGeo = trackGeo(createMahiBodyGeometry())
    const crestDorsalGeo = trackGeo(createLongCrestDorsalGeometry())
    const torpedoBodyGeo = trackGeo(createTorpedoBodyGeometry())
    const crescentTailGeo = trackGeo(createCrescentTailGeometry())
    const marlinSailGeo = trackGeo(createMarlinSailGeometry())
    const marlinBillGeo = trackGeo(new THREE.ConeGeometry(0.017, 0.36, 6))
    marlinBillGeo.rotateX(Math.PI / 2)
    const pecFinGeo = trackGeo(createPectoralFinGeometry())
    const flankGeo = trackGeo(new THREE.SphereGeometry(0.058, 8, 6))
    flankGeo.scale(0.74, 0.65, 2.6)

    const mahiEmeraldMat = makeFishMat('#10b981', {
      emissive: '#059669',
      emissiveIntensity: 0.32,
      roughness: 0.18,
      metalness: 0.28,
    })
    const mahiGoldMat = makeFishMat('#facc15', {
      emissive: '#eab308',
      emissiveIntensity: 0.3,
      roughness: 0.18,
      metalness: 0.25,
    })
    const mahiCrestMat = makeFishMat('#06b6d4', {
      emissive: '#22d3ee',
      emissiveIntensity: 0.34,
      doubleSide: true,
    })

    const marlinCobaltMat = makeFishMat('#1d4ed8', {
      emissive: '#2563eb',
      emissiveIntensity: 0.28,
      roughness: 0.16,
      metalness: 0.48,
    })
    const marlinSilverMat = makeFishMat('#bae6fd', {
      emissive: '#7dd3fc',
      emissiveIntensity: 0.24,
      roughness: 0.15,
      metalness: 0.52,
    })
    const marlinSailMat = makeFishMat('#0ea5e9', {
      emissive: '#38bdf8',
      emissiveIntensity: 0.34,
      roughness: 0.22,
      doubleSide: true,
    })

    const buildMarlin = (scale: number) => {
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(torpedoBodyGeo, marlinCobaltMat))

      const belly = new THREE.Mesh(flankGeo, marlinSilverMat)
      belly.position.set(0, -0.026, 0.02)
      root.add(belly)

      // 标志性锐利长枪吻
      const bill = new THREE.Mesh(marlinBillGeo, marlinCobaltMat)
      bill.position.set(0, 0.008, 0.50)
      root.add(bill)

      // 高耸帆状背鳍
      const sail = new THREE.Mesh(marlinSailGeo, marlinSailMat)
      sail.position.set(0, 0.068, 0.04)
      root.add(sail)

      // 镰刀状月牙尾鳍
      const tail = new THREE.Mesh(crescentTailGeo, marlinSailMat)
      tail.position.set(0, 0, -0.31)
      root.add(tail)

      const leftPec = new THREE.Mesh(pecFinGeo, marlinCobaltMat)
      leftPec.position.set(0.046, -0.02, 0.10)
      leftPec.scale.setScalar(1.25)
      const rightPec = new THREE.Mesh(pecFinGeo, marlinCobaltMat)
      rightPec.position.set(-0.046, -0.02, 0.10)
      rightPec.scale.set(-1.25, 1.25, 1.25)
      root.add(leftPec, rightPec)

      return { root, tail }
    }

    // 14 条霓虹翡翠金鬼头刀（Mahi-mahi）
    for (let i = 0; i < 14; i += 1) {
      const scale = 1.06 + hashUnit(`keys-mahi:${i}`, 19) * 0.48
      const root = new THREE.Group()
      root.scale.setScalar(scale)
      root.add(new THREE.Mesh(mahiBodyGeo, mahiEmeraldMat))

      const goldBelly = new THREE.Mesh(flankGeo, mahiGoldMat)
      goldBelly.position.set(0, -0.042, 0.03)
      goldBelly.scale.set(0.92, 0.85, 0.92)
      root.add(goldBelly)

      const crest = new THREE.Mesh(crestDorsalGeo, mahiCrestMat)
      crest.position.set(0, 0.088, 0.02)
      root.add(crest)

      const tail = new THREE.Mesh(fishTailGeo, mahiGoldMat)
      tail.position.set(0, 0, -0.26)
      root.add(tail)

      pushSchoolFish(i, root, tail, {
        speedScale: 1.15,
        depthMin: -0.18,
        depthSpread: 0.2,
        tailFreq: 9.2,
      })
    }

    // 8 条巡游大西洋蓝枪鱼
    for (let i = 0; i < 8; i += 1) {
      const scale = 1.15 + hashUnit(`keys-mar:${i}`, 31) * 0.42
      const marlin = buildMarlin(scale)
      pushSchoolFish(14 + i, marlin.root, marlin.tail, {
        radiusBoost: 1.4,
        speedScale: 1.32,
        depthMin: -0.24,
        depthSpread: 0.2,
        tailFreq: 10.6,
        tailAmp: 0.4,
      })
    }

    // 2 条周期性破浪飞跃高弧线的大西洋蓝枪鱼王
    for (let m = 0; m < 2; m += 1) {
      const heroMarlin = buildMarlin(1.92)
      const mRoot = new THREE.Group()
      mRoot.add(heroMarlin.root)
      const rx = primaryShoalR + 2.2 + m * 2.1
      const rz = primaryShoalR + 1.5 + m * 1.6
      const startAng = m * Math.PI + 0.45
      const ix = primaryCx + Math.cos(startAng) * rx
      const iz = primaryCz + Math.sin(startAng) * rz
      mRoot.position.set(ix, -0.32, iz)
      fishGroup.add(mRoot)

      heroCreatures.push({
        kind: 'marlin-breach',
        root: mRoot,
        bodyPivot: heroMarlin.root,
        homeX: primaryCx,
        homeZ: primaryCz,
        orbitRx: rx,
        orbitRz: rz,
        angle: startAng,
        angularVel: (m === 0 ? 1 : -1) * 0.24,
        baseDepth: -0.32,
        phase: m * 3.1,
        prevX: ix,
        prevZ: iz,
        tail: heroMarlin.tail,
        breachCooldown: 2.4 + m * 3.6,
        breachProgress: -1,
        breachStartX: ix,
        breachStartZ: iz,
        breachDirX: 0,
        breachDirZ: 1,
        breachSpan: 4.8,
        breachHeight: 1.82,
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

    // 1. 区域特色游鱼巡游与尾鳍/胸鳍摆动（零分配）
    for (let i = 0; i < fishAgents.length; i += 1) {
      const f = fishAgents[i]
      f.angle += f.angularVel * step
      const wobble = Math.sin(time * 1.35 + f.wobblePhase) * f.wobbleAmp
      const nx = f.homeX + Math.cos(f.angle) * (f.orbitRx + wobble)
      const nz = f.homeZ + Math.sin(f.angle) * (f.orbitRz + wobble * 0.7)
      const floorY = sampleTerrainHeight(nx, nz, islands)
      const ny = Math.min(
        -0.14,
        Math.max(floorY + 0.18, f.baseDepth + Math.sin(time * 1.8 + f.wobblePhase) * 0.045),
      )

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

    // 1b. 各渔场标志性奇观海洋生物（魔鬼鱼 / 锦鲤王 / 巨型金枪鱼 / 极光虎鲸 / 脉动章鱼 / 跃浪蓝枪鱼）
    for (let i = 0; i < heroCreatures.length; i += 1) {
      const h = heroCreatures[i]

      if (h.kind === 'marlin-breach') {
        if (h.breachProgress >= 0) {
          h.breachProgress += step * 0.72
          const u = h.breachProgress
          if (u >= 1) {
            const landX = h.breachStartX + h.breachDirX * h.breachSpan
            const landZ = h.breachStartZ + h.breachDirZ * h.breachSpan
            spawnSplash(landX, landZ, 1.48, false)
            // 落水后平滑续接轨道角度，零跳变
            h.angle = Math.atan2((landZ - h.homeZ) / h.orbitRz, (landX - h.homeX) / h.orbitRx)
            h.prevX = landX
            h.prevZ = landZ
            h.breachProgress = -1
            h.breachCooldown = 5.2 + hashUnit(`mb:${i}`, Math.floor(time * 2)) * 4.4
            h.bodyPivot.rotation.set(0, 0, 0)
          } else {
            const along = u * h.breachSpan
            const nx = h.breachStartX + h.breachDirX * along
            const nz = h.breachStartZ + h.breachDirZ * along
            const ny = Math.sin(u * Math.PI) * h.breachHeight - 0.26
            const dydu = Math.cos(u * Math.PI) * Math.PI * h.breachHeight
            const pitchAngle = -Math.atan2(dydu, h.breachSpan)

            h.root.position.set(nx, ny, nz)
            h.root.rotation.set(0, Math.atan2(h.breachDirX, h.breachDirZ), 0)
            h.bodyPivot.rotation.set(pitchAngle, 0, Math.sin(u * Math.PI) * 0.24)
            if (h.tail) h.tail.rotation.y = Math.sin(time * 22 + h.phase) * 0.56
            h.prevX = nx
            h.prevZ = nz
          }
          continue
        }

        // 水下巡游 + 冷却到点触发破浪飞跃
        h.angle += h.angularVel * step
        const nx = h.homeX + Math.cos(h.angle) * h.orbitRx
        const nz = h.homeZ + Math.sin(h.angle) * h.orbitRz
        const floorY = sampleTerrainHeight(nx, nz, islands)
        const ny = Math.min(-0.22, Math.max(floorY + 0.35, h.baseDepth + Math.sin(time * 1.4 + h.phase) * 0.06))
        const vx = nx - h.prevX
        const vz = nz - h.prevZ
        const vLen = Math.hypot(vx, vz)
        if (vLen > 1e-4) {
          h.root.rotation.set(0, Math.atan2(vx, vz), 0)
        }
        h.bodyPivot.rotation.set(0, 0, Math.sign(h.angularVel) * 0.14)
        h.root.position.set(nx, ny, nz)
        if (h.tail) h.tail.rotation.y = Math.sin(time * 11.2 + h.phase) * 0.42
        h.prevX = nx
        h.prevZ = nz

        h.breachCooldown -= step
        if (h.breachCooldown <= 0 && vLen > 1e-4 && floorY < -0.55) {
          const dirX = vx / vLen
          const dirZ = vz / vLen
          // 确认落水点也在深水区，避免跃上沙滩
          const predLandX = nx + dirX * h.breachSpan
          const predLandZ = nz + dirZ * h.breachSpan
          if (sampleTerrainHeight(predLandX, predLandZ, islands) < -0.5) {
            h.breachProgress = 0
            h.breachStartX = nx
            h.breachStartZ = nz
            h.breachDirX = dirX
            h.breachDirZ = dirZ
            spawnSplash(nx, nz, 1.28, false)
          } else {
            h.breachCooldown = 1.2
          }
        }
        continue
      }

      // 其余奇观生物平滑轨道巡航
      h.angle += h.angularVel * step
      const sway = Math.sin(time * 0.8 + h.phase) * 0.55
      const nx = h.homeX + Math.cos(h.angle) * (h.orbitRx + sway)
      const nz = h.homeZ + Math.sin(h.angle) * (h.orbitRz + sway * 0.7)
      const floorY = sampleTerrainHeight(nx, nz, islands)
      const vx = nx - h.prevX
      const vz = nz - h.prevZ
      if (vx * vx + vz * vz > 1e-8) {
        h.root.rotation.y = Math.atan2(vx, vz)
      }

      if (h.kind === 'manta') {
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
      } else if (h.kind === 'orca') {
        // 缓慢而庄严的峡湾上浮/下潜呼吸周期，背鳍周期性优雅划开冰海
        const surfaceWave = Math.sin(time * 0.52 + h.phase)
        const targetY = surfaceWave > 0.25 ? -0.10 + (surfaceWave - 0.25) * 0.16 : -0.62 + surfaceWave * 0.22
        const ny = Math.max(floorY + 0.55, targetY)
        h.root.position.set(nx, ny, nz)
        const pitchVal = -Math.cos(time * 0.52 + h.phase) * 0.12
        h.bodyPivot.rotation.set(pitchVal, 0, Math.sign(h.angularVel) * 0.08)
        if (h.tail) {
          // 鲸豚真实上下拍打尾叶（绕 X 轴）
          h.tail.rotation.x = Math.sin(time * 2.4 + h.phase) * 0.28
        }
        const isSurfacing = ny > -0.16
        if (isSurfacing && !h.surfaced) {
          h.surfaced = true
          spawnSplash(nx, nz, 1.05, false)
        } else if (!isSurfacing) {
          h.surfaced = false
        }
      } else if (h.kind === 'octopus') {
        // 柔和喷射脉动周期：套膜收缩加速、8 条卷曲触手依次开合波浪摆动
        const pulse = Math.sin(time * 2.35 + h.phase)
        const ny = Math.min(-0.22, Math.max(floorY + 0.32, h.baseDepth + pulse * 0.14))
        h.root.position.set(nx, ny, nz)
        h.bodyPivot.rotation.x = 0.64 + pulse * 0.12
        if (h.mantle) {
          const sq = pulse * 0.13
          h.mantle.scale.set(1 + sq, 1 - sq * 0.9, 1 + sq)
        }
        if (h.tentacles) {
          for (let t = 0; t < h.tentacles.length; t += 1) {
            const wave = Math.sin(time * 2.35 + h.phase - 0.65 - t * 0.22)
            h.tentacles[t].rotation.x = 0.18 + wave * 0.36
          }
        }
      } else {
        // 锦鲤王 / 巨型蓝鳍金枪鱼王
        const ny = Math.min(-0.15, Math.max(floorY + 0.24, h.baseDepth + Math.sin(time * 1.4 + h.phase) * 0.04))
        h.root.position.set(nx, ny, nz)
        const freq = h.kind === 'tuna-monarch' ? 10.5 : 5.4
        const amp = h.kind === 'tuna-monarch' ? 0.36 : 0.48
        if (h.tail) h.tail.rotation.y = Math.sin(time * freq + h.phase) * amp
        if (h.leftPec && h.rightPec) {
          const scull = Math.sin(time * 2.9 + h.phase) * 0.3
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
