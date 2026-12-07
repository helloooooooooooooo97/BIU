/**
 * 灵池环礁 3D 生态与动态角色系统：
 * - 可 WASD/方向键驾驶（含自动环礁巡航与海岸平滑避障）的流线 V 型船首热带快艇
 * - 浅海绿松石环礁热带鱼群、码头交互式钓竿浮标/钓线/水波涟漪/跃水鱼弧/鱼王金环
 * - 3D 水花粒子爆发池（支持普通清澈水花与传说金色水花）
 * - 高空盘旋展翅海鸥群与《风之杖》风格半透明海风丝带
 */
import * as THREE from 'three'
import { hashUnit, type IslandPlacement } from './atoll-layout'
import { sampleTerrainHeight } from './ocean-terrain'
import type { AtollMaterialLibrary } from './pbr-textures'
import { createBiuBlobCharacter, updateBiuBlobBlink } from './world-biu-blob'

export interface BoatActor {
  group: THREE.Group
  x: number
  z: number
  heading: number
  speed: number
  isManual: boolean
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

  const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.10, 0.018, 8, 18), mats.darkWood)
  wheel.position.set(0, 0.35, 0.11)
  wheel.rotation.x = 0.45
  body.add(wheel)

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
  let idleTimer = 5.0
  let smoothTurn = 0
  let smoothPitch = 0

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
    update(time, dt, input, islands) {
      const step = clamp(dt, 0.001, 0.05)
      const fwdIn = clamp(input.forward, -1, 1)
      const turnIn = clamp(input.turn, -1, 1)
      const hasInput = Math.abs(fwdIn) > 0.01 || Math.abs(turnIn) > 0.01

      let activeTurn = 0

      if (hasInput) {
        idleTimer = 0
        isManual = true
        const targetSpeed = fwdIn >= 0 ? fwdIn * 6.5 : fwdIn * 2.9
        const accelRate = Math.abs(fwdIn) > 0.01 ? 3.8 : 2.1
        speed += (targetSpeed - speed) * (1 - Math.exp(-accelRate * step))
        const steerSign = speed < -0.35 ? -1 : 1
        const steerAuthority = 0.55 + 0.45 * Math.min(1, Math.abs(speed) / 3.2)
        heading = wrapAngle(heading - turnIn * steerSign * 2.25 * steerAuthority * step)
        activeTurn = turnIn
      } else {
        idleTimer += step
        if (idleTimer <= 4.5) {
          isManual = true
          speed *= Math.exp(-2.2 * step)
        } else {
          // 超过 4.5s 无操作：切换为环绕环礁的优美 8 字自动巡航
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
      const blend = 1 - Math.exp(-7.5 * step)
      smoothTurn += (activeTurn - smoothTurn) * blend
      const speedRatio = clamp(Math.abs(speed) / 5.5, 0, 1)
      const targetPitch = -clamp(speed, -1.8, 6.5) * 0.024
      smoothPitch += (targetPitch - smoothPitch) * blend

      const bobY =
        0.03 +
        Math.sin(time * 2.15 + x * 0.17 + z * 0.13) * 0.052 +
        Math.cos(time * 1.45 - z * 0.21) * 0.028
      const wavePitch = Math.sin(time * 1.75 + x * 0.12) * 0.025
      const waveRoll = Math.cos(time * 2.05 + z * 0.15) * 0.032

      group.position.set(x, bobY, z)
      group.rotation.y = heading
      body.rotation.x = smoothPitch + wavePitch
      body.rotation.z = smoothTurn * (0.11 + 0.17 * speedRatio) + waveRoll

      outboardPivot.rotation.y = smoothTurn * 0.42
      propGroup.rotation.z += (3.5 + Math.abs(speed) * 7.2) * step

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
        const px = flagBaseX[i]
        const u = px / 0.46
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
  tail: THREE.Mesh
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseDepth: number
  wobblePhase: number
  tailFreq: number
  prevX: number
  prevZ: number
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

const REEF_FISH_PALETTE = [
  { body: '#ff7a3d', fin: '#ffd166' }, // 珊瑚小丑橙
  { body: '#2dd4bf', fin: '#fef08a' }, // 绿松石金鳍
  { body: '#facc15', fin: '#fb923c' }, // 阳光蝶鱼黄
  { body: '#38bdf8', fin: '#e0f2fe' }, // 蔚蓝雀鲷
  { body: '#fb7185', fin: '#fde68a' }, // 珊瑚玫瑰粉
]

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
): LagoonLifeSystem {
  const group = new THREE.Group()
  group.name = 'atoll-lagoon-life'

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
  const bobberRedMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#ff4d45', roughness: 0.25, metalness: 0.05 }),
  )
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

  const reefFishBodyMats = REEF_FISH_PALETTE.map((p) =>
    trackMat(new THREE.MeshStandardMaterial({ color: p.body, roughness: 0.28, metalness: 0.12 })),
  )
  const reefFishFinMats = REEF_FISH_PALETTE.map((p) =>
    trackMat(
      new THREE.MeshStandardMaterial({
        color: p.fin,
        roughness: 0.35,
        side: THREE.DoubleSide,
      }),
    ),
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
  // A. 26 条浅海绿松石环礁热带游鱼群
  // --------------------------------------------------------------------------
  const fishGroup = new THREE.Group()
  fishGroup.name = 'lagoon-reef-fish'
  group.add(fishGroup)

  const fishAgents: ReefFishAgent[] = []
  const pondIslands = islands.filter((isl) => isl.kind === 'pond')
  const homePool = pondIslands.length > 0 ? pondIslands : islands

  for (let i = 0; i < 26; i += 1) {
    const home = homePool.length > 0 ? homePool[i % homePool.length] : null
    const schoolIdx = Math.floor(i / 3)
    const rSeed = hashUnit(`reef-fish:${i}`, 19)
    const dir = schoolIdx % 2 === 0 ? 1 : -1
    const baseR = home
      ? home.radius + 1.55 + rSeed * Math.max(1.4, home.shoalRadius - home.radius - 1.8)
      : 4.5 + rSeed * 6.0
    const rx = baseR * (0.92 + hashUnit(`rfx:${i}`, 5) * 0.24)
    const rz = baseR * (0.86 + hashUnit(`rfz:${i}`, 11) * 0.24)
    const angle = (schoolIdx * 1.45 + (i % 3) * 0.22) % TAU

    const palIdx = i % REEF_FISH_PALETTE.length
    const scale = 0.85 + hashUnit(`rfs:${i}`, 29) * 0.55
    const root = new THREE.Group()
    root.scale.setScalar(scale)

    const bodyMesh = new THREE.Mesh(fishBodyGeo, reefFishBodyMats[palIdx])
    root.add(bodyMesh)

    const tailMesh = new THREE.Mesh(fishTailGeo, reefFishFinMats[palIdx])
    tailMesh.position.set(0, 0, -0.18)
    root.add(tailMesh)

    const dorsal = new THREE.Mesh(dorsalGeo, reefFishFinMats[palIdx])
    dorsal.position.set(0, 0.085, 0.02)
    root.add(dorsal)

    const hx = home ? home.x : 0
    const hz = home ? home.z : 0
    const initX = hx + Math.cos(angle) * rx
    const initZ = hz + Math.sin(angle) * rz
    root.position.set(initX, -0.34, initZ)
    fishGroup.add(root)

    fishAgents.push({
      root,
      tail: tailMesh,
      homeX: hx,
      homeZ: hz,
      orbitRx: rx,
      orbitRz: rz,
      angle,
      angularVel: dir * (0.24 + hashUnit(`rfv:${i}`, 37) * 0.16),
      baseDepth: -0.22 - hashUnit(`rfd:${i}`, 43) * 0.26,
      wobblePhase: rSeed * TAU,
      tailFreq: 7.5 + rSeed * 3.5,
      prevX: initX,
      prevZ: initZ,
    })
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

    // 1. 浅海游鱼巡游与尾鳍摆动
    for (let i = 0; i < fishAgents.length; i += 1) {
      const f = fishAgents[i]
      f.angle += f.angularVel * step
      const wobble = Math.sin(time * 1.35 + f.wobblePhase) * 0.42
      const nx = f.homeX + Math.cos(f.angle) * (f.orbitRx + wobble)
      const nz = f.homeZ + Math.sin(f.angle) * (f.orbitRz + wobble * 0.7)
      const floorY = sampleTerrainHeight(nx, nz, islands)
      const ny = Math.min(-0.16, Math.max(floorY + 0.18, f.baseDepth + Math.sin(time * 1.8 + f.wobblePhase) * 0.05))

      const vx = nx - f.prevX
      const vz = nz - f.prevZ
      if (vx * vx + vz * vz > 1e-8) {
        f.root.rotation.y = Math.atan2(vx, vz)
      }
      f.root.position.set(nx, ny, nz)
      f.tail.rotation.y = Math.sin(time * f.tailFreq + f.wobblePhase) * 0.46
      f.prevX = nx
      f.prevZ = nz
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
