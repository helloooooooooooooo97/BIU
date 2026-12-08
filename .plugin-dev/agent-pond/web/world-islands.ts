/**
 * 灵池环礁 3D 岛屿建筑、曲干椰林、水下珊瑚礁花园与空沙洲建模模块
 * 灵感融合《Nowsome: The Atoll》× 吉卜力海岸小镇 × 《塞尔达：风之杖》：
 * - 所有建筑、栈桥立柱、椰树与礁石均精确贴合 sampleTerrainHeight 连续地形高度场，零悬空
 * - 零方盒子：圆角灰泥墙体、微翘曲线海岸屋檐、曲线变径椰树干、V 折垂弧椰叶与 InstancedMesh 珊瑚花园
 */
import * as THREE from 'three'
import { hashUnit, type FisheryKey, type IslandPlacement } from './atoll-layout'
import type { AtollMaterialLibrary } from './pbr-textures'
import { sampleTerrainHeight } from './ocean-terrain'

export interface BuildIslandOptions {
  fisheryKey?: FisheryKey
}

export interface AnimatedIslandHandle {
  id: string
  kind: 'pond' | 'slot' | 'landmark' | 'construction'
  placement: IslandPlacement
  group: THREE.Group
  hitMesh: THREE.Mesh
  dockTip: THREE.Vector3
  labelAnchor: THREE.Vector3
  update: (
    time: number,
    dt: number,
    opts: {
      selected: boolean
      hovered: boolean
      lanternIntensity: number
      hookedCount: number
      hasLegendary: boolean
      islandLevel?: 1 | 2 | 3
    },
  ) => void
}

interface PalmRig {
  group: THREE.Group
  crown: THREE.Group
  fronds: THREE.Object3D[]
  phase: number
  baseRotX: number
  baseRotZ: number
}

interface PierResult {
  group: THREE.Group
  dockTip: THREE.Vector3
  lanternLights: THREE.PointLight[]
}

const TAU = Math.PI * 2

function enableShadows(obj: THREE.Object3D, cast = true, receive = true): void {
  obj.traverse((node) => {
    if (node instanceof THREE.Mesh) {
      node.castShadow = cast
      node.receiveShadow = receive
    }
  })
}

/** 轻量无外部依赖几何体合并（支持非索引/索引 BufferGeometry），用于 InstancedMesh 复合珊瑚与装饰 */
function mergeGeometries(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const nonIndexed = geos.map((g) => {
    const ni = g.index ? g.toNonIndexed() : g.clone()
    if (!ni.getAttribute('normal')) ni.computeVertexNormals()
    return ni
  })
  let totalVerts = 0
  for (const g of nonIndexed) totalVerts += g.getAttribute('position').count
  const pos = new Float32Array(totalVerts * 3)
  const norm = new Float32Array(totalVerts * 3)
  let offset = 0
  for (const g of nonIndexed) {
    const p = g.getAttribute('position') as THREE.BufferAttribute
    const n = g.getAttribute('normal') as THREE.BufferAttribute
    pos.set(p.array as Float32Array, offset * 3)
    norm.set(n.array as Float32Array, offset * 3)
    offset += p.count
    g.dispose()
  }
  const out = new THREE.BufferGeometry()
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3))
  return out
}

/** 沿 CatmullRomCurve3 生成渐变粗细且带椰干环纹起伏的平滑曲面管道 */
function createTaperedTubeGeometry(
  curve: THREE.CatmullRomCurve3,
  tubularSegs: number,
  radialSegs: number,
  rBottom: number,
  rTop: number,
  ringAmp = 0.055,
  ringCount = 13,
): THREE.BufferGeometry {
  const frames = curve.computeFrenetFrames(tubularSegs, false)
  const verts: number[] = []
  const uvs: number[] = []
  const indices: number[] = []
  const pt = new THREE.Vector3()
  const v = new THREE.Vector3()

  for (let i = 0; i <= tubularSegs; i += 1) {
    const t = i / tubularSegs
    curve.getPointAt(t, pt)
    const baseR = THREE.MathUtils.lerp(rBottom, rTop, Math.pow(t, 0.85))
    const r = baseR * (1 + Math.sin(t * ringCount * TAU) * ringAmp)
    const N = frames.normals[i]
    const B = frames.binormals[i]
    for (let j = 0; j <= radialSegs; j += 1) {
      const ang = (j / radialSegs) * TAU
      const ca = Math.cos(ang)
      const sa = Math.sin(ang)
      v.copy(pt).addScaledVector(N, ca * r).addScaledVector(B, sa * r)
      verts.push(v.x, v.y, v.z)
      uvs.push(j / radialSegs, t * 4)
    }
  }
  const stride = radialSegs + 1
  for (let i = 0; i < tubularSegs; i += 1) {
    for (let j = 0; j < radialSegs; j += 1) {
      const a = i * stride + j
      const b = (i + 1) * stride + j
      const c = (i + 1) * stride + j + 1
      const d = i * stride + j + 1
      indices.push(a, b, d, b, c, d)
    }
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3))
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geo.setIndex(indices)
  geo.computeVertexNormals()
  return geo
}

/** 定制 V 折垂弧羽状椰叶（投射 Nowsome 标志性星芒沙滩树影） */
function createCurvedPalmFrondGeometry(length: number, maxWidth: number): THREE.BufferGeometry {
  const segs = 13
  const cols = 5
  const xs = [-1, -0.46, 0, 0.46, 1]
  const verts: number[] = []
  const uvs: number[] = []
  const indices: number[] = []

  for (let i = 0; i <= segs; i += 1) {
    const u = i / segs
    const z = u * length
    const yArch = Math.sin(u * Math.PI * 0.72) * length * 0.34 - Math.pow(u, 2.05) * length * 0.52
    const env = u < 0.1
      ? 0.14 + (u / 0.1) * 0.55
      : Math.sin(Math.pow(Math.max(0, (u - 0.04) / 0.96), 0.74) * Math.PI)
    const notch = u > 0.12 && u < 0.94 ? 1 - 0.2 * Math.pow(Math.abs(Math.sin(u * 12 * Math.PI)), 3) : 1
    const halfW = Math.max(0.014, maxWidth * 0.5 * env * notch)

    for (let c = 0; c < cols; c += 1) {
      const s = xs[c]
      const x = s * halfW
      const vDrop = -Math.pow(Math.abs(s), 1.35) * halfW * 0.48 + (c === 2 ? 0.022 : 0)
      verts.push(x, yArch + vDrop, z)
      uvs.push(s * 0.5 + 0.5, u)
    }
  }
  for (let i = 0; i < segs; i += 1) {
    for (let c = 0; c < cols - 1; c += 1) {
      const a = i * cols + c
      const b = (i + 1) * cols + c
      const d = i * cols + c + 1
      const e = (i + 1) * cols + c + 1
      indices.push(a, b, d, b, e, d)
    }
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3))
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geo.setIndex(indices)
  geo.computeVertexNormals()
  return geo
}

/** 圆角拉伸实体（墙体、木平台、门楣），彻底告别生硬 90° 方块 */
function createRoundedSolid(w: number, d: number, h: number, radius: number, bevel = 0.045): THREE.BufferGeometry {
  const hw = w * 0.5
  const hd = d * 0.5
  const r = Math.min(radius, hw * 0.85, hd * 0.85)
  const s = new THREE.Shape()
  s.moveTo(-hw + r, -hd)
  s.lineTo(hw - r, -hd)
  s.quadraticCurveTo(hw, -hd, hw, -hd + r)
  s.lineTo(hw, hd - r)
  s.quadraticCurveTo(hw, hd, hw - r, hd)
  s.lineTo(-hw + r, hd)
  s.quadraticCurveTo(-hw, hd, -hw, hd - r)
  s.lineTo(-hw, -hd + r)
  s.quadraticCurveTo(-hw, -hd, -hw + r, -hd)

  const geo = new THREE.ExtrudeGeometry(s, {
    depth: Math.max(0.04, h - bevel * 2),
    bevelEnabled: bevel > 0,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 6,
  })
  geo.rotateX(-Math.PI * 0.5)
  geo.translate(0, bevel, 0)
  geo.computeVertexNormals()
  return geo
}

/** 吉卜力海岸风格微翘凹弧人字屋顶（Bell-cast Eaves） */
function createCurvedGableRoof(width: number, length: number, height: number, overhang = 0.34): THREE.BufferGeometry {
  const halfSpan = width * 0.5 + overhang
  const thick = 0.14
  const steps = 6
  const shape = new THREE.Shape()
  shape.moveTo(-halfSpan, 0)
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps
    const x = -halfSpan * (1 - t)
    const y = height * Math.pow(t, 1.42)
    shape.lineTo(x, y)
  }
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps
    const x = halfSpan * t
    const y = height * Math.pow(1 - t, 1.42)
    shape.lineTo(x, y)
  }
  shape.lineTo(halfSpan, -thick)
  shape.lineTo(0, height - thick * 1.25)
  shape.lineTo(-halfSpan, -thick)
  shape.closePath()

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: length + overhang * 1.4,
    bevelEnabled: true,
    bevelThickness: 0.035,
    bevelSize: 0.035,
    bevelSegments: 2,
  })
  geo.translate(0, 0, -(length + overhang * 1.4) * 0.5)
  geo.computeVertexNormals()
  return geo
}

/** 有机圆润卵石 / 丰满灌木球团（谐波扰动平滑球体） */
function createOrganicBlobGeometry(radius: number, seed: number, squashY = 0.72, amp = 0.16): THREE.BufferGeometry {
  const geo = new THREE.IcosahedronGeometry(radius, 2)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  const p = new THREE.Vector3()
  for (let i = 0; i < pos.count; i += 1) {
    p.fromBufferAttribute(pos, i)
    const dir = p.clone().normalize()
    const wave =
      Math.sin(dir.x * 3.1 + seed * 7.3) * Math.cos(dir.z * 2.9 + seed * 5.1) * amp +
      Math.sin(dir.y * 4.2 + seed * 11.7) * (amp * 0.55)
    p.multiplyScalar(1 + wave)
    p.y *= squashY
    pos.setXYZ(i, p.x, p.y, p.z)
  }
  geo.computeVertexNormals()
  return geo
}

// 共享静态几何缓存（零重复创建，低 Draw Call）
let sharedFrondLong: THREE.BufferGeometry | null = null
let sharedFrondShort: THREE.BufferGeometry | null = null
let sharedCoconut: THREE.BufferGeometry | null = null
let sharedCoralBranch: THREE.BufferGeometry | null = null
let sharedCoralTube: THREE.BufferGeometry | null = null
let sharedCoralAnemone: THREE.BufferGeometry | null = null
let sharedReefBoulder: THREE.BufferGeometry | null = null
let sharedHibiscusMatCache: THREE.MeshStandardMaterial[] | null = null

function getSharedPrimitives() {
  if (!sharedFrondLong) sharedFrondLong = createCurvedPalmFrondGeometry(2.35, 0.78)
  if (!sharedFrondShort) sharedFrondShort = createCurvedPalmFrondGeometry(1.62, 0.56)
  if (!sharedCoconut) {
    sharedCoconut = new THREE.SphereGeometry(0.125, 9, 7)
    sharedCoconut.scale(0.95, 1.18, 0.95)
  }
  if (!sharedReefBoulder) sharedReefBoulder = createOrganicBlobGeometry(0.46, 0.37, 0.56, 0.2)
  if (!sharedCoralBranch) {
    const branches: THREE.BufferGeometry[] = []
    const dirs: Array<[number, number, number]> = [
      [0.22, 0.62, 0.12],
      [-0.26, 0.56, 0.16],
      [0.1, 0.52, -0.25],
      [-0.14, 0.44, -0.18],
    ]
    for (const [dx, dy, dz] of dirs) {
      const c = new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(dx * 0.45, dy * 0.55, dz * 0.45),
        new THREE.Vector3(dx, dy, dz),
      ])
      branches.push(createTaperedTubeGeometry(c, 5, 5, 0.065, 0.022, 0.08, 4))
    }
    sharedCoralBranch = mergeGeometries(branches)
  }
  if (!sharedCoralTube) {
    const tubes: THREE.BufferGeometry[] = []
    const offsets: Array<[number, number, number, number]> = [
      [0, 0, 0.52, 0.085],
      [0.14, 0.08, 0.38, 0.068],
      [-0.12, 0.11, 0.44, 0.072],
      [-0.04, -0.14, 0.32, 0.06],
    ]
    for (const [ox, oz, h, r] of offsets) {
      const pts = [
        new THREE.Vector2(r * 0.7, 0),
        new THREE.Vector2(r, h * 0.55),
        new THREE.Vector2(r * 1.18, h * 0.92),
        new THREE.Vector2(r * 0.85, h),
      ]
      const g = new THREE.LatheGeometry(pts, 7)
      g.translate(ox, 0, oz)
      tubes.push(g)
    }
    sharedCoralTube = mergeGeometries(tubes)
  }
  if (!sharedCoralAnemone) {
    const domes: THREE.BufferGeometry[] = []
    const items: Array<[number, number, number]> = [
      [0, 0, 0.24],
      [0.2, 0.08, 0.17],
      [-0.16, 0.14, 0.18],
      [0.05, -0.18, 0.15],
    ]
    for (const [ox, oz, r] of items) {
      const g = createOrganicBlobGeometry(r, ox * 5 + oz * 3, 0.72, 0.18)
      g.translate(ox, r * 0.42, oz)
      domes.push(g)
    }
    sharedCoralAnemone = mergeGeometries(domes)
  }
  if (!sharedHibiscusMatCache) {
    sharedHibiscusMatCache = ['#ff6b8b', '#ffd166', '#ff5470', '#fff0c9'].map(
      (hex) =>
        new THREE.MeshStandardMaterial({
          color: hex,
          emissive: hex,
          emissiveIntensity: 0.12,
          roughness: 0.58,
          metalness: 0.02,
        }),
    )
  }
  return {
    frondLong: sharedFrondLong,
    frondShort: sharedFrondShort,
    coconut: sharedCoconut,
    reefBoulder: sharedReefBoulder,
    coralBranch: sharedCoralBranch,
    coralTube: sharedCoralTube,
    coralAnemone: sharedCoralAnemone,
    hibiscusMats: sharedHibiscusMatCache,
  }
}

/** 1. 优雅曲干海岸椰子树（CatmullRomCurve3 变径环纹干 + 3 椰果 + 8~9 片 V 折垂弧羽叶） */
function buildPalmTree(
  mats: AtollMaterialLibrary,
  height: number,
  leanDist: number,
  leanAngle: number,
  seed: number,
): { group: THREE.Group; rig: PalmRig } {
  const prims = getSharedPrimitives()
  const group = new THREE.Group()
  const dx = Math.cos(leanAngle)
  const dz = Math.sin(leanAngle)

  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.85, 0),
    new THREE.Vector3(dx * leanDist * 0.28, height * 0.34, dz * leanDist * 0.28),
    new THREE.Vector3(dx * leanDist * 0.76, height * 0.74, dz * leanDist * 0.76),
    new THREE.Vector3(dx * leanDist, height, dz * leanDist),
  ])
  const trunkGeo = createTaperedTubeGeometry(curve, 13, 8, 0.24, 0.095, 0.06, 13)
  const trunk = new THREE.Mesh(trunkGeo, mats.palmBark)
  trunk.castShadow = true
  trunk.receiveShadow = true
  group.add(trunk)

  const crown = new THREE.Group()
  crown.position.copy(curve.getPointAt(1))
  crown.rotation.set(dz * 0.18, seed * TAU, -dx * 0.18)
  group.add(crown)

  // 树冠下方 3 颗圆润椰果
  for (let i = 0; i < 3; i += 1) {
    const a = (i / 3) * TAU + seed * 3
    const coco = new THREE.Mesh(prims.coconut, mats.darkWood)
    coco.position.set(Math.cos(a) * 0.14, -0.14, Math.sin(a) * 0.14)
    coco.castShadow = true
    crown.add(coco)
  }

  // 确保椰叶双面渲染且双面投射星芒树影
  mats.palmFrond.side = THREE.DoubleSide
  mats.palmFrond.shadowSide = THREE.DoubleSide

  const fronds: THREE.Object3D[] = []
  const lowerCount = 5 + (seed > 0.5 ? 1 : 0)
  for (let i = 0; i < lowerCount; i += 1) {
    const pivot = new THREE.Group()
    const az = (i / lowerCount) * TAU + (hashUnit(`fl:${seed}:${i}`) - 0.5) * 0.22
    pivot.rotation.y = az
    pivot.rotation.x = 0.06 + hashUnit(`fp:${seed}:${i}`) * 0.12
    const mesh = new THREE.Mesh(prims.frondLong, mats.palmFrond)
    mesh.scale.setScalar(0.88 + hashUnit(`fs:${seed}:${i}`) * 0.24)
    mesh.castShadow = true
    mesh.receiveShadow = true
    pivot.add(mesh)
    crown.add(pivot)
    fronds.push(pivot)
  }

  const upperCount = 3
  for (let i = 0; i < upperCount; i += 1) {
    const pivot = new THREE.Group()
    pivot.rotation.y = ((i + 0.5) / upperCount) * TAU + seed * 2
    pivot.rotation.x = -0.34 - hashUnit(`up:${seed}:${i}`) * 0.12
    const mesh = new THREE.Mesh(prims.frondShort, mats.palmFrond)
    mesh.castShadow = true
    mesh.receiveShadow = true
    pivot.add(mesh)
    crown.add(pivot)
    fronds.push(pivot)
  }

  return {
    group,
    rig: {
      group,
      crown,
      fronds,
      phase: seed * TAU * 2,
      baseRotX: crown.rotation.x,
      baseRotZ: crown.rotation.z,
    },
  }
}

/** 通用海岸木栈桥（精准插底立柱 + 系船柱 + 盘绳 + 暖光码头灯柱），返回世界坐标 dockTip */
function buildCoastalPier(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  lanternMat: THREE.MeshStandardMaterial,
  facingAngle: number,
  pierLength: number,
): PierResult {
  const group = new THREE.Group()
  const cosF = Math.cos(facingAngle)
  const sinF = Math.sin(facingAngle)
  const deckY = 0.56
  const startDist = placement.radius * 0.58
  const toLocal = (along: number, side: number) => ({
    lx: sinF * along + cosF * side,
    lz: cosF * along - sinF * side,
  })
  let endDist = startDist + pierLength
  for (let step = 0; step < 12; step += 1) {
    const tip = toLocal(endDist, 0)
    if (sampleTerrainHeight(placement.x + tip.lx, placement.z + tip.lz, islands) <= -0.4) break
    endDist += 0.25
  }
  const actualLen = endDist - startDist
  const pierW = 1.48

  // 逐块微差木板与纵梁（拒绝死板整块长方体）
  const plankCount = Math.max(8, Math.round(actualLen / 0.34))
  const plankGeo = createRoundedSolid(pierW, 0.27, 0.08, 0.04, 0.015)
  for (let i = 0; i < plankCount; i += 1) {
    const along = startDist + ((i + 0.5) / plankCount) * actualLen
    const { lx, lz } = toLocal(along, 0)
    const plank = new THREE.Mesh(plankGeo, i % 3 === 0 ? mats.darkWood : mats.wood)
    plank.position.set(lx, deckY, lz)
    plank.rotation.y = facingAngle + (hashUnit(`${placement.id}:pk:${i}`) - 0.5) * 0.04
    plank.castShadow = true
    plank.receiveShadow = true
    group.add(plank)
  }

  // 两侧纵梁
  const beamGeo = new THREE.CylinderGeometry(0.065, 0.065, actualLen, 7)
  beamGeo.rotateX(Math.PI * 0.5)
  const midAlong = (startDist + endDist) * 0.5
  for (const side of [-pierW * 0.4, pierW * 0.4]) {
    const { lx, lz } = toLocal(midAlong, side)
    const beam = new THREE.Mesh(beamGeo, mats.darkWood)
    beam.position.set(lx, deckY - 0.05, lz)
    beam.rotation.y = facingAngle
    beam.castShadow = true
    group.add(beam)
  }

  // 精准落底立柱（每根独立采样海底高度，绝不悬空）
  const pilingStops = 4
  for (let i = 0; i < pilingStops; i += 1) {
    const along = THREE.MathUtils.lerp(startDist + 0.25, endDist - 0.18, i / (pilingStops - 1))
    for (const side of [-pierW * 0.43, pierW * 0.43]) {
      const { lx, lz } = toLocal(along, side)
      const groundY = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
      const topY = i === pilingStops - 1 ? deckY + 0.42 : deckY + 0.14
      const bottomY = Math.min(groundY - 0.45, deckY - 0.8)
      const h = topY - bottomY
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.105, h, 16), mats.darkWood)
      post.position.set(lx, bottomY + h * 0.5, lz)
      post.castShadow = true
      post.receiveShadow = true
      group.add(post)
    }
  }

  // 码头尽头双暖光灯笼柱 + 盘绳
  const lanternLights: THREE.PointLight[] = []
  const lampSide = pierW * 0.44
  const lampLoc = toLocal(endDist - 0.24, lampSide)
  const lampPost = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.07, 1.55, 14), mats.darkWood)
  lampPost.position.set(lampLoc.lx, deckY + 0.78, lampLoc.lz)
  lampPost.castShadow = true
  group.add(lampPost)

  const armLoc = toLocal(endDist - 0.24, lampSide - 0.22)
  const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.038, 0.48, 12), mats.darkWood)
  arm.rotation.z = Math.PI * 0.5
  arm.rotation.y = facingAngle
  arm.position.set(armLoc.lx, deckY + 1.48, armLoc.lz)
  group.add(arm)

  const globeLoc = toLocal(endDist - 0.24, lampSide - 0.38)
  const lanternCap = new THREE.Mesh(new THREE.ConeGeometry(0.17, 0.14, 18), mats.darkWood)
  lanternCap.position.set(globeLoc.lx, deckY + 1.37, globeLoc.lz)
  group.add(lanternCap)
  const lanternBulb = new THREE.Mesh(new THREE.SphereGeometry(0.112, 18, 14), lanternMat)
  lanternBulb.scale.set(1, 1.08, 1)
  lanternBulb.position.set(globeLoc.lx, deckY + 1.24, globeLoc.lz)
  group.add(lanternBulb)

  const light = new THREE.PointLight('#ffbe66', 0.4, 8.5, 1.6)
  light.position.set(globeLoc.lx, deckY + 1.2, globeLoc.lz)
  group.add(light)
  lanternLights.push(light)

  // 系船盘绳
  const ropeLoc = toLocal(endDist - 0.5, -pierW * 0.34)
  const rope = new THREE.Mesh(new THREE.TorusGeometry(0.14, 0.038, 7, 14), mats.sailCloth)
  rope.rotation.x = Math.PI * 0.5
  rope.position.set(ropeLoc.lx, deckY + 0.11, ropeLoc.lz)
  group.add(rope)

  const tipLocal = toLocal(endDist + 0.12, 0)
  return {
    group,
    dockTip: new THREE.Vector3(placement.x + tipLocal.lx, deckY + 0.08, placement.z + tipLocal.lz),
    lanternLights,
  }
}

// ============================================================================
// 2. 三大主题海岸岛屿建筑（均配深埋木石基础底座，严丝合缝嵌合地形）
// ============================================================================

/** 共用：海岸百叶窗（青绿木框 + 暖琥珀发光玻璃） */
function buildCoastalWindow(
  mats: AtollMaterialLibrary,
  lanternMat: THREE.MeshStandardMaterial,
  w = 0.56,
  h = 0.64,
): THREE.Group {
  const g = new THREE.Group()
  const frame = new THREE.Mesh(createRoundedSolid(w + 0.14, 0.12, h + 0.14, 0.06, 0.015), mats.boatTrim)
  frame.rotation.x = Math.PI * 0.5
  frame.position.z = 0.04
  g.add(frame)

  const glass = new THREE.Mesh(new THREE.PlaneGeometry(w, h), lanternMat)
  glass.position.set(0, 0, 0.08)
  g.add(glass)

  // 两侧开启式百叶窗扉
  const shutterGeo = createRoundedSolid(0.18, 0.05, h + 0.06, 0.03, 0.01)
  for (const dir of [-1, 1]) {
    const sh = new THREE.Mesh(shutterGeo, mats.boatTrim)
    sh.position.set(dir * (w * 0.5 + 0.14), -h * 0.5 - 0.03, 0.06)
    sh.rotation.y = dir * -0.28
    g.add(sh)
  }
  return g
}

/**
 * 2.0 初始 Lv.1 荒岛露营营地：清新治愈的 A 型热带帆布帐篷 + 木脊杆 + 暖光营地提灯 + 小木箱
 * 占地克制，把大片阳光金沙滩留给玩家亲手装扮，升至 Lv.2 时自动演化为完整海岛小屋。
 */
function buildStarterCampTent(
  mats: AtollMaterialLibrary,
  lanternMat: THREE.MeshStandardMaterial,
  archetype: IslandPlacement['archetype'],
): { group: THREE.Group; peakOffset: number } {
  const group = new THREE.Group()

  const baseMatDeck = new THREE.Mesh(createRoundedSolid(2.35, 2.25, 0.72, 0.28, 0.04), mats.wood)
  baseMatDeck.position.y = -0.55
  group.add(baseMatDeck)

  const tentShape = new THREE.Shape()
  tentShape.moveTo(-0.96, 0)
  tentShape.quadraticCurveTo(-0.52, 0.72, 0, 1.38)
  tentShape.quadraticCurveTo(0.52, 0.72, 0.96, 0)
  tentShape.closePath()
  const tentGeo = new THREE.ExtrudeGeometry(tentShape, {
    depth: 1.72,
    bevelEnabled: true,
    bevelThickness: 0.05,
    bevelSize: 0.04,
    bevelSegments: 2,
  })
  tentGeo.translate(0, 0, -0.86)
  const tentBody = new THREE.Mesh(tentGeo, mats.sailCloth)
  tentBody.position.set(0, 0.14, -0.08)
  group.add(tentBody)

  const trimMat =
    archetype === 'workshop'
      ? mats.sageRoof
      : archetype === 'shipyard'
        ? mats.slateRoof
        : mats.terracottaRoof
  const capShape = new THREE.Shape()
  capShape.moveTo(-0.46, 0.76)
  capShape.quadraticCurveTo(-0.22, 1.12, 0, 1.43)
  capShape.quadraticCurveTo(0.22, 1.12, 0.46, 0.76)
  capShape.closePath()
  const capGeo = new THREE.ExtrudeGeometry(capShape, { depth: 1.8, bevelEnabled: false })
  capGeo.translate(0, 0, -0.9)
  const tentCap = new THREE.Mesh(capGeo, trimMat)
  tentCap.position.set(0, 0.14, -0.08)
  group.add(tentCap)

  const doorShape = new THREE.Shape()
  doorShape.moveTo(-0.42, 0)
  doorShape.quadraticCurveTo(0, 0.96, 0.42, 0)
  doorShape.closePath()
  const doorInner = new THREE.Mesh(
    new THREE.ShapeGeometry(doorShape, 8),
    new THREE.MeshStandardMaterial({ color: '#332820', roughness: 0.95 }),
  )
  doorInner.position.set(0, 0.16, 0.84)
  group.add(doorInner)

  const ridgePole = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, 2.15, 7), mats.darkWood)
  ridgePole.rotation.x = Math.PI * 0.5
  ridgePole.position.set(0, 1.56, -0.08)
  group.add(ridgePole)
  for (const zOff of [-0.94, 0.78]) {
    for (const dir of [-1, 1]) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.036, 1.62, 6), mats.darkWood)
      pole.position.set(dir * 0.46, 0.82, zOff)
      pole.rotation.z = dir * 0.56
      group.add(pole)
    }
  }

  const campLantern = new THREE.Mesh(new THREE.OctahedronGeometry(0.095, 1), lanternMat)
  campLantern.position.set(0, 1.32, 0.92)
  group.add(campLantern)

  const crate = new THREE.Mesh(createRoundedSolid(0.46, 0.42, 0.36, 0.05, 0.015), mats.darkWood)
  crate.position.set(0.84, 0.16, 0.68)
  crate.rotation.y = -0.35
  group.add(crate)

  enableShadows(group, true, true)
  return { group, peakOffset: 2.15 }
}

/** 2a. Harbour（需求池塘 · Nowsome Home Harbour）：白灰泥海岸小屋 + 红瓦微翘屋顶；Lv.3 解锁爬藤花架 */
function buildHarbourCottage(
  mats: AtollMaterialLibrary,
  lanternMat: THREE.MeshStandardMaterial,
): { group: THREE.Group; lv3Group: THREE.Group; peakOffset: number } {
  const prims = getSharedPrimitives()
  const group = new THREE.Group()

  const plinth = new THREE.Mesh(createRoundedSolid(4.05, 3.55, 1.38, 0.42, 0.06), mats.wood)
  plinth.position.y = -1.15
  group.add(plinth)

  for (let i = 0; i < 3; i += 1) {
    const step = new THREE.Mesh(createRoundedSolid(1.15, 0.34, 0.14, 0.05, 0.02), mats.darkWood)
    step.position.set(0, 0.06 - i * 0.14, 1.78 + i * 0.28)
    group.add(step)
  }

  const body = new THREE.Mesh(createRoundedSolid(2.75, 2.35, 1.72, 0.24, 0.05), mats.stucco)
  body.position.set(0, 0.22, -0.35)
  group.add(body)

  const roof = new THREE.Mesh(createCurvedGableRoof(2.78, 2.45, 1.18, 0.42), mats.terracottaRoof)
  roof.position.set(0, 1.88, -0.35)
  group.add(roof)

  const ridge = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.085, 3.1, 8), mats.terracottaRoof)
  ridge.rotation.x = Math.PI * 0.5
  ridge.position.set(0, 3.06, -0.35)
  group.add(ridge)

  const chimney = new THREE.Mesh(createRoundedSolid(0.46, 0.46, 1.05, 0.1, 0.03), mats.stucco)
  chimney.position.set(0.86, 2.35, -0.68)
  group.add(chimney)
  const chimneyPot = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.17, 0.22, 10), mats.terracottaRoof)
  chimneyPot.position.set(0.86, 3.46, -0.68)
  group.add(chimneyPot)

  const door = new THREE.Mesh(createRoundedSolid(0.68, 0.12, 1.12, 0.22, 0.025), mats.darkWood)
  door.position.set(-0.28, 0.24, 0.84)
  group.add(door)

  const winFront = buildCoastalWindow(mats, lanternMat, 0.56, 0.54)
  winFront.position.set(0.68, 1.08, 0.82)
  group.add(winFront)

  const winSide = buildCoastalWindow(mats, lanternMat, 0.52, 0.52)
  winSide.rotation.y = Math.PI * 0.5
  winSide.position.set(1.37, 1.08, -0.35)
  group.add(winSide)

  const porchLantern = new THREE.Mesh(new THREE.OctahedronGeometry(0.1, 1), lanternMat)
  porchLantern.position.set(0.15, 1.62, 1.15)
  group.add(porchLantern)

  // Lv.3 专属豪华升级：前廊木质花架 Pergola + 攀援藤蔓与扶桑花团
  const lv3Group = new THREE.Group()
  const pergolaZ = 1.54
  for (const px of [-1.42, 1.42]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.072, 0.088, 1.72, 8), mats.darkWood)
    post.position.set(px, 1.06, pergolaZ)
    lv3Group.add(post)
  }
  const frontBeam = new THREE.Mesh(new THREE.CylinderGeometry(0.066, 0.066, 3.25, 8), mats.darkWood)
  frontBeam.rotation.z = Math.PI * 0.5
  frontBeam.position.set(0, 1.88, pergolaZ)
  lv3Group.add(frontBeam)

  for (let i = 0; i < 6; i += 1) {
    const x = THREE.MathUtils.lerp(-1.28, 1.28, i / 5)
    const rafter = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 1.2, 6), mats.wood)
    rafter.rotation.x = Math.PI * 0.5
    rafter.position.set(x, 1.94, 1.2)
    lv3Group.add(rafter)
  }

  const vineCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-1.42, 0.35, pergolaZ + 0.05),
    new THREE.Vector3(-1.35, 1.15, pergolaZ - 0.06),
    new THREE.Vector3(-1.38, 1.92, pergolaZ + 0.04),
    new THREE.Vector3(-0.4, 2.02, pergolaZ - 0.14),
    new THREE.Vector3(0.65, 1.96, pergolaZ + 0.08),
    new THREE.Vector3(1.38, 1.88, pergolaZ - 0.04),
  ])
  lv3Group.add(new THREE.Mesh(createTaperedTubeGeometry(vineCurve, 14, 5, 0.048, 0.025, 0.1, 8), mats.foliage))
  for (let i = 0; i < 9; i += 1) {
    const pt = vineCurve.getPointAt(0.28 + (i / 9) * 0.68)
    const leaf = new THREE.Mesh(createOrganicBlobGeometry(0.22, i * 0.9, 0.65, 0.22), mats.foliage)
    leaf.position.copy(pt).add(new THREE.Vector3(0, 0.04, 0))
    lv3Group.add(leaf)
    if (i % 2 === 0) {
      const blossom = new THREE.Mesh(new THREE.SphereGeometry(0.085, 7, 6), prims.hibiscusMats[i % prims.hibiscusMats.length])
      blossom.position.copy(pt).add(new THREE.Vector3(0.08, 0.12, 0.1))
      lv3Group.add(blossom)
    }
  }
  group.add(lv3Group)

  enableShadows(group, true, true)
  return { group, lv3Group, peakOffset: 3.7 }
}

/** 2b. Workshop（方案池塘 · 海岸风车观星工坊）：旋成石泥高塔 + 鼠尾草绿屋顶 + 旋转 4 叶布帆风车 */
function buildWorkshopStudio(
  mats: AtollMaterialLibrary,
  lanternMat: THREE.MeshStandardMaterial,
): { group: THREE.Group; windmillRotor: THREE.Group; peakOffset: number } {
  const group = new THREE.Group()

  // 深埋圆形石木露台基础
  const deck = new THREE.Mesh(new THREE.CylinderGeometry(2.38, 2.62, 1.42, 16), mats.wood)
  deck.position.y = -0.46
  group.add(deck)

  // 旋成曲线灰泥观星风车塔（带微收腰曲线）
  const towerPts = [
    new THREE.Vector2(1.18, 0),
    new THREE.Vector2(1.12, 0.55),
    new THREE.Vector2(0.96, 1.65),
    new THREE.Vector2(0.86, 2.55),
    new THREE.Vector2(0.94, 2.72),
  ]
  const tower = new THREE.Mesh(new THREE.LatheGeometry(towerPts, 14), mats.stucco)
  tower.position.set(-0.48, 0.24, -0.35)
  group.add(tower)

  // 鼠尾草绿圆顶观星帽 + 铜质风向标/望远镜筒
  const domePts = [
    new THREE.Vector2(1.06, 0),
    new THREE.Vector2(0.98, 0.35),
    new THREE.Vector2(0.68, 0.82),
    new THREE.Vector2(0.24, 1.14),
    new THREE.Vector2(0.01, 1.24),
  ]
  const dome = new THREE.Mesh(new THREE.LatheGeometry(domePts, 14), mats.sageRoof)
  dome.position.set(-0.48, 2.92, -0.35)
  group.add(dome)

  const finial = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.055, 0.52, 7), mats.darkWood)
  finial.position.set(-0.48, 4.35, -0.35)
  group.add(finial)

  const telescope = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.15, 0.85, 10), mats.darkWood)
  telescope.position.set(-0.08, 3.55, 0.18)
  telescope.rotation.set(0.85, 0.45, -0.3)
  group.add(telescope)

  // 附建阳光画室（圆角灰泥 + 鼠尾草绿弧檐屋顶）
  const wing = new THREE.Mesh(createRoundedSolid(2.05, 1.85, 1.48, 0.22, 0.04), mats.stucco)
  wing.position.set(0.86, 0.24, 0.12)
  group.add(wing)
  const wingRoof = new THREE.Mesh(createCurvedGableRoof(2.08, 1.92, 0.92, 0.34), mats.sageRoof)
  wingRoof.position.set(0.86, 1.66, 0.12)
  group.add(wingRoof)

  const studioWin = buildCoastalWindow(mats, lanternMat, 0.64, 0.58)
  studioWin.position.set(0.86, 0.98, 1.05)
  group.add(studioWin)

  const towerWin = buildCoastalWindow(mats, lanternMat, 0.42, 0.48)
  towerWin.position.set(-0.48, 1.35, 0.62)
  group.add(towerWin)

  // 真实 3D 4 叶木框米白布帆风车转子
  const windmillRotor = new THREE.Group()
  windmillRotor.position.set(-0.48, 2.48, 0.62)
  windmillRotor.rotation.x = -0.1
  group.add(windmillRotor)

  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.2, 0.34, 10), mats.darkWood)
  hub.rotation.x = Math.PI * 0.5
  windmillRotor.add(hub)

  mats.sailCloth.side = THREE.DoubleSide
  const sailGeo = new THREE.PlaneGeometry(0.42, 1.48, 3, 6)
  const sPos = sailGeo.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < sPos.count; i += 1) {
    const sx = sPos.getX(i)
    const sy = sPos.getY(i)
    // 轻微鼓风曲度
    sPos.setZ(i, Math.sin(((sx + 0.21) / 0.42) * Math.PI) * 0.08 + sy * 0.02)
  }
  sailGeo.computeVertexNormals()

  for (let i = 0; i < 4; i += 1) {
    const blade = new THREE.Group()
    blade.rotation.z = (i / 4) * TAU
    const spar = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.052, 2.05, 6), mats.darkWood)
    spar.position.y = 1.02
    blade.add(spar)

    const sail = new THREE.Mesh(sailGeo, mats.sailCloth)
    sail.position.set(0.24, 1.24, 0.02)
    sail.rotation.y = 0.22
    blade.add(sail)
    windmillRotor.add(blade)
  }

  // 户外木质工作台与暖光提灯
  const tableTop = new THREE.Mesh(createRoundedSolid(0.86, 0.54, 0.08, 0.06, 0.015), mats.wood)
  tableTop.position.set(0.55, 0.68, 1.56)
  group.add(tableTop)
  const deskLamp = new THREE.Mesh(new THREE.OctahedronGeometry(0.09, 1), lanternMat)
  deskLamp.position.set(0.75, 0.84, 1.52)
  group.add(deskLamp)

  enableShadows(group, true, true)
  return { group, windmillRotor, peakOffset: 4.55 }
}

/** 2c. Shipyard（任务池塘 · 海岸船坞与吊臂码头）：木构船坞 + 蓝灰瓦顶 + 摇摆吊臂木箱 + 木桶 */
function buildShipyardBoathouse(
  mats: AtollMaterialLibrary,
  lanternMat: THREE.MeshStandardMaterial,
): { group: THREE.Group; craneBoom: THREE.Group; crateSwing: THREE.Group; peakOffset: number } {
  const group = new THREE.Group()

  // 厚重深埋木码头平台基础
  const wharf = new THREE.Mesh(createRoundedSolid(4.5, 4.0, 1.4, 0.36, 0.05), mats.darkWood)
  wharf.position.y = -1.14
  group.add(wharf)

  // 木石双拼船坞主屋
  const lowerWall = new THREE.Mesh(createRoundedSolid(2.95, 2.55, 1.78, 0.2, 0.04), mats.wood)
  lowerWall.position.set(-0.35, 0.24, -0.35)
  group.add(lowerWall)

  const stuccoAccent = new THREE.Mesh(createRoundedSolid(2.65, 2.25, 0.72, 0.18, 0.03), mats.stucco)
  stuccoAccent.position.set(-0.35, 1.32, -0.35)
  group.add(stuccoAccent)

  // 航海石板蓝微翘人字顶 + 屋顶通风小亭
  const roof = new THREE.Mesh(createCurvedGableRoof(3.05, 2.68, 1.24, 0.42), mats.slateRoof)
  roof.position.set(-0.35, 1.98, -0.35)
  group.add(roof)

  const cupola = new THREE.Mesh(createRoundedSolid(0.68, 0.68, 0.52, 0.12, 0.02), mats.stucco)
  cupola.position.set(-0.35, 3.06, -0.35)
  group.add(cupola)
  const cupolaCap = new THREE.Mesh(new THREE.ConeGeometry(0.56, 0.44, 8), mats.slateRoof)
  cupolaCap.position.set(-0.35, 3.76, -0.35)
  group.add(cupolaCap)

  // 暖光船坞大拱门与铜圈圆形舷窗
  const bayGlow = new THREE.Mesh(createRoundedSolid(1.12, 0.12, 1.15, 0.38, 0.02), lanternMat)
  bayGlow.position.set(-0.35, 0.26, 0.92)
  group.add(bayGlow)

  for (const px of [-1.22, 0.52]) {
    const portholeRing = new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.045, 8, 16), mats.darkWood)
    portholeRing.position.set(px, 1.25, 0.95)
    group.add(portholeRing)
    const portholeGlass = new THREE.Mesh(new THREE.CircleGeometry(0.18, 14), lanternMat)
    portholeGlass.position.set(px, 1.25, 0.96)
    group.add(portholeGlass)
  }

  // 3D 木质港湾旋臂吊机（带缓缓晃动的悬吊补给木箱）
  const craneBase = new THREE.Group()
  craneBase.position.set(1.56, 0.26, 1.18)
  group.add(craneBase)

  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.13, 2.55, 8), mats.darkWood)
  mast.position.y = 1.26
  craneBase.add(mast)

  const craneBoom = new THREE.Group()
  craneBoom.position.y = 2.35
  craneBase.add(craneBoom)

  const jib = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.085, 2.1, 7), mats.wood)
  jib.rotation.x = Math.PI * 0.36
  jib.position.set(0, 0.32, 0.85)
  craneBoom.add(jib)

  const stay = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, 1.75, 5), mats.sailCloth)
  stay.rotation.x = Math.PI * 0.45
  stay.position.set(0, 0.62, 0.82)
  craneBoom.add(stay)

  const crateSwing = new THREE.Group()
  crateSwing.position.set(0, 0.72, 1.72)
  craneBoom.add(crateSwing)

  const cable = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 1.28, 5), mats.sailCloth)
  cable.position.y = -0.64
  crateSwing.add(cable)

  const crate = new THREE.Mesh(createRoundedSolid(0.56, 0.56, 0.48, 0.06, 0.02), mats.wood)
  crate.position.y = -1.68
  crateSwing.add(crate)

  // 旋成曲线酒桶群与系泊盘绳
  const barrelPts = [
    new THREE.Vector2(0.18, 0),
    new THREE.Vector2(0.24, 0.26),
    new THREE.Vector2(0.24, 0.42),
    new THREE.Vector2(0.18, 0.62),
  ]
  const barrelGeo = new THREE.LatheGeometry(barrelPts, 10)
  const barrelOffsets: Array<[number, number]> = [
    [-1.65, 1.32],
    [-1.22, 1.48],
    [1.05, -0.78],
  ]
  for (const [bx, bz] of barrelOffsets) {
    const barrel = new THREE.Mesh(barrelGeo, mats.wood)
    barrel.position.set(bx, 0.24, bz)
    group.add(barrel)
  }

  enableShadows(group, true, true)
  return { group, craneBoom, crateSwing, peakOffset: 4.15 }
}

// ============================================================================
// 3. 热带花丛、沙滩卵石与水下 InstancedMesh 珊瑚礁花园
// ============================================================================

function buildSubmergedCoralGardens(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
): THREE.Group {
  const prims = getSharedPrimitives()
  const group = new THREE.Group()
  const count = placement.kind === 'pond' ? 36 : 14
  const coralPalette = [
    new THREE.Color('#ff5286'),
    new THREE.Color('#a864ff'),
    new THREE.Color('#ffb627'),
    new THREE.Color('#22e5cf'),
    new THREE.Color('#ff7043'),
    new THREE.Color('#f23d95'),
  ]

  const boulderMats: THREE.Matrix4[] = []
  const branchEntries: Array<{ m: THREE.Matrix4; c: THREE.Color }> = []
  const tubeEntries: Array<{ m: THREE.Matrix4; c: THREE.Color }> = []
  const anemoneEntries: Array<{ m: THREE.Matrix4; c: THREE.Color }> = []
  const dummy = new THREE.Object3D()

  for (let i = 0; i < count * 2 && boulderMats.length < count; i += 1) {
    const ang = hashUnit(`${placement.id}:crA:${i}`, 19) * TAU
    const frac = 0.14 + hashUnit(`${placement.id}:crR:${i}`, 23) * 0.82
    const dist = THREE.MathUtils.lerp(placement.radius + 0.45, placement.shoalRadius - 0.35, frac)
    const lx = Math.cos(ang) * dist
    const lz = Math.sin(ang) * dist
    const y = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (y < -1.45 || y > -0.18) continue

    const sc = 0.68 + hashUnit(`${placement.id}:crS:${i}`, 29) * 0.82
    const rotY = hashUnit(`${placement.id}:crY:${i}`, 31) * TAU
    dummy.position.set(lx, y - 0.1, lz)
    dummy.rotation.set(0, rotY, 0)
    dummy.scale.set(sc * 0.95, sc * 0.66, sc * 0.86)
    dummy.updateMatrix()
    boulderMats.push(dummy.matrix.clone())

    // 在每块苔藓礁石上方自然绽放大朵高饱和热带色彩珊瑚（~1.48x 视觉主角比例）
    dummy.position.set(lx, y + 0.06, lz)
    dummy.scale.setScalar(sc * 1.48)
    dummy.updateMatrix()
    const colIdx = Math.floor(hashUnit(`${placement.id}:crC:${i}`, 37) * coralPalette.length)
    const col = coralPalette[colIdx]
    const kind = i % 3
    if (kind === 0) branchEntries.push({ m: dummy.matrix.clone(), c: col })
    else if (kind === 1) tubeEntries.push({ m: dummy.matrix.clone(), c: col })
    else anemoneEntries.push({ m: dummy.matrix.clone(), c: col })

    // 较大礁石旁再配一簇撞色小珊瑚，增强花园层次感
    if (i % 2 === 0) {
      const subAng = rotY + 1.4
      dummy.position.set(lx + Math.cos(subAng) * 0.36 * sc, y + 0.02, lz + Math.sin(subAng) * 0.36 * sc)
      dummy.rotation.set(0, subAng, 0)
      dummy.scale.setScalar(sc * 0.98)
      dummy.updateMatrix()
      const altCol = coralPalette[(colIdx + 2) % coralPalette.length]
      if (kind === 0) anemoneEntries.push({ m: dummy.matrix.clone(), c: altCol })
      else if (kind === 1) branchEntries.push({ m: dummy.matrix.clone(), c: altCol })
      else tubeEntries.push({ m: dummy.matrix.clone(), c: altCol })
    }
  }

  if (boulderMats.length > 0) {
    const boulders = new THREE.InstancedMesh(prims.reefBoulder, mats.coralRock, boulderMats.length)
    boulderMats.forEach((m, idx) => boulders.setMatrixAt(idx, m))
    boulders.receiveShadow = true
    group.add(boulders)
  }

  const coralMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.5,
    metalness: 0.04,
  })
  const addCoralBatch = (geo: THREE.BufferGeometry, list: Array<{ m: THREE.Matrix4; c: THREE.Color }>) => {
    if (list.length === 0) return
    const inst = new THREE.InstancedMesh(geo, coralMat, list.length)
    list.forEach((entry, idx) => {
      inst.setMatrixAt(idx, entry.m)
      inst.setColorAt(idx, entry.c)
    })
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true
    inst.receiveShadow = true
    group.add(inst)
  }
  addCoralBatch(prims.coralBranch, branchEntries)
  addCoralBatch(prims.coralTube, tubeEntries)
  addCoralBatch(prims.coralAnemone, anemoneEntries)

  return group
}

/** 按岛屿等级分层的海岸礁石与花丛（Lv.1 保持开阔干净金沙滩，Lv.2/3 逐级丰茂） */
function buildIslandGardens(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  facingAngle: number,
): { rocksGroup: THREE.Group; lv2BushesGroup: THREE.Group; lv3BushesGroup: THREE.Group } {
  const prims = getSharedPrimitives()
  const rocksGroup = new THREE.Group()
  const lv2BushesGroup = new THREE.Group()
  const lv3BushesGroup = new THREE.Group()

  const bushCount = 6
  let placedBushes = 0
  for (let i = 0; i < bushCount; i += 1) {
    const rawAng = (i / bushCount) * TAU + placement.seed * 3.1
    const diff = Math.atan2(Math.sin(rawAng - facingAngle), Math.cos(rawAng - facingAngle))
    if (Math.abs(diff) < 0.62) continue

    const dist = placement.radius * (0.46 + hashUnit(`${placement.id}:br:${i}`) * 0.16)
    const lx = Math.sin(rawAng) * dist
    const lz = Math.cos(rawAng) * dist
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (gy < 0.42) continue

    const cluster = new THREE.Group()
    cluster.position.set(lx, gy - 0.05, lz)
    for (let k = 0; k < 3; k += 1) {
      const puffR = 0.28 + hashUnit(`${placement.id}:bp:${i}:${k}`) * 0.16
      const puff = new THREE.Mesh(createOrganicBlobGeometry(puffR, i + k * 2.1, 0.78, 0.18), mats.foliage)
      const ka = (k / 3) * TAU + i
      puff.position.set(Math.cos(ka) * 0.18, puffR * 0.5, Math.sin(ka) * 0.18)
      puff.castShadow = true
      puff.receiveShadow = true
      cluster.add(puff)

      const flower = new THREE.Mesh(
        new THREE.SphereGeometry(0.07, 6, 5),
        prims.hibiscusMats[(i + k) % prims.hibiscusMats.length],
      )
      flower.position.set(Math.cos(ka) * 0.28, puffR * 0.92, Math.sin(ka) * 0.28)
      cluster.add(flower)
    }
    if (placedBushes < 2) lv2BushesGroup.add(cluster)
    else lv3BushesGroup.add(cluster)
    placedBushes += 1
  }

  for (let i = 0; i < 3; i += 1) {
    const ang = (i / 3) * TAU + placement.seed * 5.7
    const dist = placement.radius * (0.82 + hashUnit(`${placement.id}:rk:${i}`) * 0.14)
    const lx = Math.cos(ang) * dist
    const lz = Math.sin(ang) * dist
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (gy < -0.08 || gy > 0.68) continue
    const rock = new THREE.Mesh(createOrganicBlobGeometry(0.28 + (i % 2) * 0.1, i * 1.7 + placement.seed, 0.56, 0.2), mats.coralRock)
    rock.position.set(lx, gy - 0.04, lz)
    rock.rotation.y = ang
    rock.castShadow = true
    rock.receiveShadow = true
    rocksGroup.add(rock)
  }

  return { rocksGroup, lv2BushesGroup, lv3BushesGroup }
}

// ============================================================================
// 4. 可开凿空沙洲（'slot'）：沙丘海草、曲干浮木、飘扬勘探三角旗与呼吸光环
// ============================================================================

function buildEmptySlotCay(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
): {
  group: THREE.Group
  flagPivot: THREE.Group
  ringMesh: THREE.Mesh
  ringMat: THREE.MeshBasicMaterial
  peakY: number
} {
  const group = new THREE.Group()
  const peakY = sampleTerrainHeight(placement.x, placement.z, islands)

  // 6 簇微弯海滨沙丘草丛
  const bladeGeo = new THREE.ConeGeometry(0.045, 0.52, 4)
  bladeGeo.translate(0, 0.26, 0)
  for (let i = 0; i < 6; i += 1) {
    const ang = (i / 6) * TAU + placement.seed * 4
    const dist = placement.radius * (0.35 + (i % 2) * 0.26)
    const lx = Math.cos(ang) * dist
    const lz = Math.sin(ang) * dist
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (gy < 0.08) continue
    for (let b = 0; b < 4; b += 1) {
      const blade = new THREE.Mesh(bladeGeo, mats.grass)
      blade.position.set(lx, gy - 0.03, lz)
      blade.rotation.set(0.28 + b * 0.08, (b / 4) * TAU + ang, 0.14)
      blade.scale.setScalar(0.75 + hashUnit(`${placement.id}:dg:${i}:${b}`) * 0.45)
      blade.castShadow = true
      group.add(blade)
    }
  }

  // 半埋沙滩曲干浮木
  const driftCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.75, 0, -0.3),
    new THREE.Vector3(-0.15, 0.14, -0.05),
    new THREE.Vector3(0.55, 0.06, 0.22),
  ])
  const driftY = sampleTerrainHeight(placement.x - 0.5, placement.z + 0.65, islands)
  const driftwood = new THREE.Mesh(createTaperedTubeGeometry(driftCurve, 8, 6, 0.11, 0.06, 0.08, 5), mats.wood)
  driftwood.position.set(-0.5, Math.max(0.06, driftY), 0.65)
  driftwood.rotation.y = placement.seed * TAU
  driftwood.castShadow = true
  driftwood.receiveShadow = true
  group.add(driftwood)

  // 岸边 3 块平滑圆石
  for (let i = 0; i < 3; i += 1) {
    const a = i * 2.1 + placement.seed * 6
    const lx = Math.cos(a) * placement.radius * 0.68
    const lz = Math.sin(a) * placement.radius * 0.68
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    const rock = new THREE.Mesh(createOrganicBlobGeometry(0.26 + i * 0.06, a, 0.56, 0.2), mats.coralRock)
    rock.position.set(lx, Math.max(0.02, gy - 0.03), lz)
    rock.castShadow = true
    group.add(rock)
  }

  // 倾斜木桩与飘扬珊瑚-翠绿勘探三角旗
  const stakeGroup = new THREE.Group()
  stakeGroup.position.set(0.22, peakY - 0.06, -0.14)
  stakeGroup.rotation.z = -0.1
  group.add(stakeGroup)

  const stake = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.055, 1.65, 7), mats.darkWood)
  stake.position.y = 0.8
  stake.castShadow = true
  stakeGroup.add(stake)

  const flagPivot = new THREE.Group()
  flagPivot.position.set(0.03, 1.48, 0)
  stakeGroup.add(flagPivot)

  const flagShape = new THREE.Shape()
  flagShape.moveTo(0, 0.18)
  flagShape.quadraticCurveTo(0.42, 0.12, 0.86, 0.0)
  flagShape.quadraticCurveTo(0.42, -0.14, 0, -0.18)
  flagShape.closePath()
  const flagMat = new THREE.MeshStandardMaterial({
    color: '#34d399',
    emissive: '#10b981',
    emissiveIntensity: 0.28,
    roughness: 0.55,
    side: THREE.DoubleSide,
  })
  const flagMesh = new THREE.Mesh(new THREE.ShapeGeometry(flagShape, 6), flagMat)
  flagMesh.castShadow = true
  flagPivot.add(flagMesh)

  // 沙滩邀请点击呼吸光环
  const ringMat = new THREE.MeshBasicMaterial({
    color: '#5eead4',
    transparent: true,
    opacity: 0.42,
    side: THREE.DoubleSide,
    depthWrite: false,
  })
  const ringMesh = new THREE.Mesh(new THREE.RingGeometry(placement.radius * 0.72, placement.radius * 0.86, 36), ringMat)
  ringMesh.rotation.x = -Math.PI * 0.5
  ringMesh.position.y = Math.max(0.12, peakY * 0.35)
  group.add(ringMesh)

  return { group, flagPivot, ringMesh, ringMat, peakY }
}

// ============================================================================
// 5. 中国 5 大地域钓场专属 3D 池塘岛建筑、本土植被与空沙洲系统
//    （共享几何与程序化 Canvas PBR 纹理缓存，SSR/Node 安全，update() 严格零 GC）
// ============================================================================

type RegionalChinaFisheryKey = Exclude<FisheryKey, 'xisha'>

interface RegionalSwayNode {
  obj: THREE.Object3D
  baseRotX: number
  baseRotY: number
  baseRotZ: number
  ampX: number
  ampY: number
  ampZ: number
  speed: number
  phase: number
}

interface RegionalRotorNode {
  obj: THREE.Object3D
  axis: 'x' | 'y' | 'z'
  speed: number
}

interface RegionalSharedCache {
  // 共享几何体
  spruceTiers: readonly THREE.BufferGeometry[]
  spruceSnowCaps: readonly THREE.BufferGeometry[]
  iceShardGeo: THREE.BufferGeometry
  foliagePuffGeo: THREE.BufferGeometry
  foliagePuffFlatGeo: THREE.BufferGeometry
  plumClusterGeo: THREE.BufferGeometry
  lotusPadGeo: THREE.BufferGeometry
  lanternBodyGeo: THREE.BufferGeometry
  lanternCapGeo: THREE.BufferGeometry
  prayerFlagGeo: THREE.BufferGeometry
  wildflowerHeadGeo: THREE.BufferGeometry
  // 赛里木湖材质
  spruceMat: THREE.MeshStandardMaterial
  snowMat: THREE.MeshStandardMaterial
  blueIceMat: THREE.MeshStandardMaterial
  alpineRockMat: THREE.MeshStandardMaterial
  yurtFeltMat: THREE.MeshStandardMaterial
  yurtBandMat: THREE.MeshStandardMaterial
  yurtDoorMat: THREE.MeshStandardMaterial
  lighthouseWhiteMat: THREE.MeshStandardMaterial
  lighthouseBlueMat: THREE.MeshStandardMaterial
  wildflowerGoldMat: THREE.MeshStandardMaterial
  wildflowerAmberMat: THREE.MeshStandardMaterial
  wildflowerVioletMat: THREE.MeshStandardMaterial
  // 九寨沟材质
  birchBarkMat: THREE.MeshStandardMaterial
  darkBarkMat: THREE.MeshStandardMaterial
  mapleCrimsonMat: THREE.MeshStandardMaterial
  mapleScarletMat: THREE.MeshStandardMaterial
  mapleBurntMat: THREE.MeshStandardMaterial
  birchGoldMat: THREE.MeshStandardMaterial
  birchAmberMat: THREE.MeshStandardMaterial
  travertineMat: THREE.MeshStandardMaterial
  tibetanFriezeMat: THREE.MeshStandardMaterial
  tibetanRedMat: THREE.MeshStandardMaterial
  tibetanGoldMat: THREE.MeshStandardMaterial
  tibetanSlateMat: THREE.MeshStandardMaterial
  prayerFlagMats: readonly THREE.MeshStandardMaterial[]
  // 武汉长江材质
  sycamoreBarkMat: THREE.MeshStandardMaterial
  sycamoreGreenMat: THREE.MeshStandardMaterial
  sycamoreAmberMat: THREE.MeshStandardMaterial
  bluestoneMat: THREE.MeshStandardMaterial
  vermilionMat: THREE.MeshStandardMaterial
  huangheGoldRoofMat: THREE.MeshStandardMaterial
  wuhanNeonSignMat: THREE.MeshStandardMaterial
  awningRedMat: THREE.MeshStandardMaterial
  awningCreamMat: THREE.MeshStandardMaterial
  // 杭州断桥残雪材质
  plumBarkMat: THREE.MeshStandardMaterial
  plumCrimsonMat: THREE.MeshStandardMaterial
  plumRoseMat: THREE.MeshStandardMaterial
  plumBlushMat: THREE.MeshStandardMaterial
  willowLeafMat: THREE.MeshStandardMaterial
  willowStrandMat: THREE.MeshStandardMaterial
  witheredLotusMat: THREE.MeshStandardMaterial
  jiangnanWallMat: THREE.MeshStandardMaterial
  jiangnanTileMat: THREE.MeshStandardMaterial
  umbrellaRedMat: THREE.MeshStandardMaterial
  // 陕晋黄河材质
  loessStrataMat: THREE.MeshStandardMaterial
  loessRockMat: THREE.MeshStandardMaterial
  loessShrubMat: THREE.MeshStandardMaterial
  yaodongWallMat: THREE.MeshStandardMaterial
  yaodongWindowMat: THREE.MeshStandardMaterial
  redLanternMat: THREE.MeshStandardMaterial
  thatchMat: THREE.MeshStandardMaterial
  waterwheelWoodMat: THREE.MeshStandardMaterial
}

let regionalSharedCache: RegionalSharedCache | null = null

function makeRegionalCanvasTexture(
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
  opts: { repeatX?: number; repeatY?: number } = {},
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null
  try {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    draw(ctx, width, height)
    const tex = new THREE.CanvasTexture(canvas)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.wrapS = THREE.RepeatWrapping
    tex.wrapT = THREE.RepeatWrapping
    tex.anisotropy = 4
    if (opts.repeatX !== undefined || opts.repeatY !== undefined) {
      tex.repeat.set(opts.repeatX ?? 1, opts.repeatY ?? 1)
    }
    tex.needsUpdate = true
    return tex
  } catch {
    return null
  }
}

/** 定制扇贝状自然垂枝天山云杉树冠层（零塑料圆锥） */
function createRegionalSpruceTierGeometry(
  baseRadius: number,
  topRadius: number,
  height: number,
  lobes: number,
  seed: number,
  droop = 0.2,
): THREE.BufferGeometry {
  const geo = new THREE.CylinderGeometry(topRadius, baseRadius, height, lobes * 3, 4, false)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i)
    const y = pos.getY(i)
    const z = pos.getZ(i)
    const r = Math.hypot(x, z)
    if (r < 0.001) continue
    const ang = Math.atan2(z, x)
    const hNorm = THREE.MathUtils.clamp((y + height * 0.5) / height, 0, 1)
    const bough = 1 - hNorm
    const scallop =
      1 +
      Math.cos(ang * lobes + seed * TAU) * 0.24 * bough +
      Math.sin(ang * (lobes + 2) + seed * 3.1) * 0.08 * bough
    const droopY = -Math.max(0, Math.cos(ang * lobes + seed * TAU)) * droop * bough
    pos.setXYZ(i, x * scallop, y + droopY, z * scallop)
  }
  geo.computeVertexNormals()
  return geo
}

/** 中式微凹曲面飞檐屋顶（四角/六角/八角，檐角自然外翘） */
function createRegionalCurvedEaveRoof(
  topRadius: number,
  eaveRadius: number,
  height: number,
  sides: number,
  eaveLift = 0.14,
): THREE.BufferGeometry {
  const rings = 5
  const verts: number[] = []
  const uvs: number[] = []
  const indices: number[] = []
  for (let r = 0; r <= rings; r += 1) {
    const t = r / rings
    const rad = THREE.MathUtils.lerp(topRadius, eaveRadius, Math.pow(t, 0.88))
    const concave = Math.pow(1 - t, 1.38) * height
    const lift = t > 0.7 ? Math.pow((t - 0.7) / 0.3, 2) * eaveLift : 0
    const y = concave + lift
    for (let s = 0; s <= sides; s += 1) {
      const ang = (s / sides) * TAU
      const cornerBoost = 1 + (t > 0.65 ? ((t - 0.65) / 0.35) * 0.08 : 0)
      verts.push(Math.cos(ang) * rad * cornerBoost, y, Math.sin(ang) * rad * cornerBoost)
      uvs.push(s / sides, t)
    }
  }
  const stride = sides + 1
  for (let r = 0; r < rings; r += 1) {
    for (let s = 0; s < sides; s += 1) {
      const a = r * stride + s
      const b = (r + 1) * stride + s
      const c = (r + 1) * stride + s + 1
      const d = r * stride + s + 1
      indices.push(a, c, b, a, d, c)
    }
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3))
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geo.setIndex(indices)
  geo.computeVertexNormals()
  return geo
}

function getRegionalCache(): RegionalSharedCache {
  if (regionalSharedCache) return regionalSharedCache

  const kazakhBandTex = makeRegionalCanvasTexture(
    256,
    96,
    (ctx, w, h) => {
      ctx.fillStyle = '#f8f5ec'
      ctx.fillRect(0, 0, w, h)
      ctx.fillStyle = '#b91c1c'
      ctx.fillRect(0, 0, w, 14)
      ctx.fillRect(0, h - 14, w, 14)
      ctx.fillStyle = '#1d4ed8'
      ctx.fillRect(0, 18, w, 10)
      ctx.fillRect(0, h - 28, w, 10)
      for (let x = 0; x < w; x += 32) {
        ctx.fillStyle = '#dc2626'
        ctx.beginPath()
        ctx.moveTo(x + 16, 30)
        ctx.lineTo(x + 30, h * 0.5)
        ctx.lineTo(x + 16, h - 30)
        ctx.lineTo(x + 2, h * 0.5)
        ctx.closePath()
        ctx.fill()
        ctx.fillStyle = '#f59e0b'
        ctx.beginPath()
        ctx.arc(x + 16, h * 0.5, 5, 0, TAU)
        ctx.fill()
      }
    },
    { repeatX: 3, repeatY: 1 },
  )

  const birchTex = makeRegionalCanvasTexture(
    128,
    256,
    (ctx, w, h) => {
      ctx.fillStyle = '#f7f4ec'
      ctx.fillRect(0, 0, w, h)
      for (let i = 0; i < 42; i += 1) {
        const sx = (i * 53 + 11) % w
        const sy = (i * 29 + 7) % h
        const sw = 16 + ((i * 19) % 34)
        ctx.fillStyle = i % 4 === 0 ? '#24201c' : '#403932'
        ctx.fillRect(sx, sy, sw, 2.5 + (i % 3))
        if (sx + sw > w) ctx.fillRect(sx - w, sy, sw, 2.5 + (i % 3))
      }
    },
    { repeatX: 1, repeatY: 2 },
  )

  const tibetanFriezeTex = makeRegionalCanvasTexture(
    256,
    96,
    (ctx, w, h) => {
      ctx.fillStyle = '#9b2420'
      ctx.fillRect(0, 0, w, h)
      ctx.fillStyle = '#eab308'
      ctx.fillRect(0, 0, w, 12)
      ctx.fillRect(0, h - 12, w, 12)
      ctx.fillStyle = '#0f766e'
      ctx.fillRect(0, 18, w, 20)
      ctx.fillStyle = '#1d4ed8'
      ctx.fillRect(0, h - 38, w, 20)
      for (let x = 16; x < w; x += 32) {
        ctx.fillStyle = '#fde047'
        ctx.beginPath()
        ctx.arc(x, h * 0.5, 9, 0, TAU)
        ctx.fill()
        ctx.fillStyle = '#c83028'
        ctx.beginPath()
        ctx.arc(x, h * 0.5, 4.5, 0, TAU)
        ctx.fill()
      }
    },
    { repeatX: 2, repeatY: 1 },
  )

  const sycamoreBarkTex = makeRegionalCanvasTexture(
    128,
    128,
    (ctx, w, h) => {
      ctx.fillStyle = '#8b8372'
      ctx.fillRect(0, 0, w, h)
      const patches: Array<[number, number, number, number, string]> = [
        [10, 10, 44, 30, '#cec5ae'],
        [66, 18, 46, 28, '#5f5b4f'],
        [22, 54, 52, 34, '#e0d9c4'],
        [80, 62, 38, 36, '#6e6a5b'],
        [10, 92, 46, 28, '#5a5549'],
      ]
      for (const [x, y, rw, rh, col] of patches) {
        ctx.fillStyle = col
        ctx.beginPath()
        ctx.ellipse(x + rw * 0.5, y + rh * 0.5, rw * 0.5, rh * 0.5, 0.25, 0, TAU)
        ctx.fill()
      }
    },
    { repeatX: 1, repeatY: 2 },
  )

  const wuhanNeonTex = makeRegionalCanvasTexture(256, 112, (ctx, w, h) => {
    ctx.fillStyle = '#0c1528'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#22d3ee'
    ctx.lineWidth = 6
    ctx.strokeRect(6, 6, w - 12, h - 12)
    ctx.strokeStyle = '#fb7185'
    ctx.lineWidth = 3
    ctx.strokeRect(14, 14, w - 28, h - 28)
    ctx.fillStyle = '#fde047'
    ctx.font = 'bold 40px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('江城码头', w * 0.5, 46)
    ctx.fillStyle = '#38bdf8'
    ctx.font = 'bold 18px sans-serif'
    ctx.fillText('WUHAN · YANGTZE', w * 0.5, 84)
  })

  const loessStrataTex = makeRegionalCanvasTexture(
    256,
    256,
    (ctx, w, h) => {
      const bands = ['#b65b2d', '#c97438', '#9f4620', '#d48d4a', '#8c3b1b', '#bd6530', '#c77f3f', '#994422']
      const bh = h / bands.length
      for (let i = 0; i < bands.length; i += 1) {
        ctx.fillStyle = bands[i]
        ctx.fillRect(0, i * bh, w, bh + 1)
        ctx.fillStyle = 'rgba(65,24,10,0.22)'
        ctx.fillRect(0, (i + 1) * bh - 3, w, 3)
      }
    },
    { repeatX: 2, repeatY: 2 },
  )

  const yaodongWinTex = makeRegionalCanvasTexture(192, 192, (ctx, w, h) => {
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.55, 8, w * 0.5, h * 0.55, w * 0.55)
    grad.addColorStop(0, '#fff7cc')
    grad.addColorStop(0.55, '#f6c25b')
    grad.addColorStop(1, '#c87228')
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#f5f1e6'
    ctx.lineWidth = 6
    for (let x = 24; x < w; x += 36) {
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, h)
      ctx.stroke()
    }
    for (let y = 24; y < h; y += 32) {
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(w, y)
      ctx.stroke()
    }
    ctx.fillStyle = 'rgba(206,38,32,0.88)'
    ctx.beginPath()
    ctx.moveTo(w * 0.5, h * 0.34)
    ctx.lineTo(w * 0.64, h * 0.5)
    ctx.lineTo(w * 0.5, h * 0.66)
    ctx.lineTo(w * 0.36, h * 0.5)
    ctx.closePath()
    ctx.fill()
  })

  const spruceTiers = [
    createRegionalSpruceTierGeometry(1.05, 0.34, 1.08, 7, 0.12, 0.2),
    createRegionalSpruceTierGeometry(0.84, 0.25, 0.96, 7, 0.41, 0.17),
    createRegionalSpruceTierGeometry(0.62, 0.16, 0.84, 6, 0.73, 0.14),
    createRegionalSpruceTierGeometry(0.4, 0.03, 0.72, 6, 0.95, 0.1),
  ]
  const spruceSnowCaps = [
    createRegionalSpruceTierGeometry(0.92, 0.3, 0.42, 7, 0.12, 0.12),
    createRegionalSpruceTierGeometry(0.73, 0.22, 0.38, 7, 0.41, 0.1),
    createRegionalSpruceTierGeometry(0.54, 0.14, 0.34, 6, 0.73, 0.08),
    createRegionalSpruceTierGeometry(0.35, 0.02, 0.3, 6, 0.95, 0.06),
  ]

  const plumParts: THREE.BufferGeometry[] = []
  const plumCoords: Array<[number, number, number, number]> = [
    [0, 0, 0, 0.17],
    [0.14, 0.08, 0.07, 0.13],
    [-0.13, 0.06, 0.09, 0.14],
    [0.05, 0.14, -0.1, 0.12],
    [-0.08, -0.05, -0.11, 0.12],
  ]
  for (let i = 0; i < plumCoords.length; i += 1) {
    const [ox, oy, oz, r] = plumCoords[i]
    const g = createOrganicBlobGeometry(r, i * 1.9 + 0.7, 0.85, 0.2)
    g.translate(ox, oy, oz)
    plumParts.push(g)
  }

  const lanternPts = [
    new THREE.Vector2(0.03, 0),
    new THREE.Vector2(0.14, 0.07),
    new THREE.Vector2(0.18, 0.18),
    new THREE.Vector2(0.14, 0.29),
    new THREE.Vector2(0.03, 0.35),
  ]

  regionalSharedCache = {
    spruceTiers,
    spruceSnowCaps,
    iceShardGeo: new THREE.OctahedronGeometry(0.34, 0),
    foliagePuffGeo: createOrganicBlobGeometry(0.62, 4.3, 0.74, 0.22),
    foliagePuffFlatGeo: createOrganicBlobGeometry(0.56, 8.7, 0.56, 0.22),
    plumClusterGeo: mergeGeometries(plumParts),
    lotusPadGeo: new THREE.CylinderGeometry(0.38, 0.38, 0.024, 12, 1, false, 0.24, TAU - 0.48),
    lanternBodyGeo: new THREE.LatheGeometry(lanternPts, 10),
    lanternCapGeo: new THREE.CylinderGeometry(0.075, 0.075, 0.04, 8),
    prayerFlagGeo: new THREE.PlaneGeometry(0.24, 0.3),
    wildflowerHeadGeo: new THREE.DodecahedronGeometry(0.085, 0),

    spruceMat: new THREE.MeshStandardMaterial({ color: '#1e503d', roughness: 0.84, metalness: 0.02 }),
    snowMat: new THREE.MeshStandardMaterial({
      color: '#f5faff',
      emissive: '#dbeafe',
      emissiveIntensity: 0.12,
      roughness: 0.72,
      metalness: 0.02,
    }),
    blueIceMat: new THREE.MeshStandardMaterial({
      color: '#7dd3fc',
      emissive: '#0284c7',
      emissiveIntensity: 0.24,
      roughness: 0.18,
      metalness: 0.12,
      transparent: true,
      opacity: 0.84,
    }),
    alpineRockMat: new THREE.MeshStandardMaterial({ color: '#78899a', roughness: 0.86, metalness: 0.04 }),
    yurtFeltMat: new THREE.MeshStandardMaterial({ color: '#f7f4ec', roughness: 0.82, metalness: 0.02 }),
    yurtBandMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: kazakhBandTex,
      roughness: 0.68,
      metalness: 0.04,
    }),
    yurtDoorMat: new THREE.MeshStandardMaterial({ color: '#a82c24', roughness: 0.62, metalness: 0.08 }),
    lighthouseWhiteMat: new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.48, metalness: 0.06 }),
    lighthouseBlueMat: new THREE.MeshStandardMaterial({ color: '#1d6fd8', roughness: 0.42, metalness: 0.12 }),
    wildflowerGoldMat: new THREE.MeshStandardMaterial({
      color: '#facc15',
      emissive: '#ca8a04',
      emissiveIntensity: 0.18,
      roughness: 0.56,
    }),
    wildflowerAmberMat: new THREE.MeshStandardMaterial({
      color: '#fb923c',
      emissive: '#c2410c',
      emissiveIntensity: 0.14,
      roughness: 0.58,
    }),
    wildflowerVioletMat: new THREE.MeshStandardMaterial({
      color: '#a78bfa',
      emissive: '#6d28d9',
      emissiveIntensity: 0.14,
      roughness: 0.58,
    }),

    birchBarkMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: birchTex,
      roughness: 0.82,
      metalness: 0.02,
    }),
    darkBarkMat: new THREE.MeshStandardMaterial({ color: '#453123', roughness: 0.9, metalness: 0.02 }),
    mapleCrimsonMat: new THREE.MeshStandardMaterial({
      color: '#dc2626',
      emissive: '#7f1d1d',
      emissiveIntensity: 0.16,
      roughness: 0.68,
    }),
    mapleScarletMat: new THREE.MeshStandardMaterial({
      color: '#ea580c',
      emissive: '#9a3412',
      emissiveIntensity: 0.14,
      roughness: 0.7,
    }),
    mapleBurntMat: new THREE.MeshStandardMaterial({ color: '#b45309', roughness: 0.74 }),
    birchGoldMat: new THREE.MeshStandardMaterial({
      color: '#facc15',
      emissive: '#a16207',
      emissiveIntensity: 0.16,
      roughness: 0.64,
    }),
    birchAmberMat: new THREE.MeshStandardMaterial({ color: '#f59e0b', roughness: 0.68 }),
    travertineMat: new THREE.MeshStandardMaterial({ color: '#d8b46a', roughness: 0.78, metalness: 0.04 }),
    tibetanFriezeMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: tibetanFriezeTex,
      roughness: 0.54,
      metalness: 0.08,
    }),
    tibetanRedMat: new THREE.MeshStandardMaterial({ color: '#a82222', roughness: 0.52, metalness: 0.08 }),
    tibetanGoldMat: new THREE.MeshStandardMaterial({
      color: '#f5b82e',
      emissive: '#92400e',
      emissiveIntensity: 0.22,
      roughness: 0.28,
      metalness: 0.62,
    }),
    tibetanSlateMat: new THREE.MeshStandardMaterial({ color: '#2b3847', roughness: 0.66, metalness: 0.12 }),
    prayerFlagMats: ['#2563eb', '#f8fafc', '#dc2626', '#16a34a', '#facc15'].map(
      (hex) =>
        new THREE.MeshStandardMaterial({
          color: hex,
          emissive: hex,
          emissiveIntensity: 0.12,
          roughness: 0.64,
          side: THREE.DoubleSide,
        }),
    ),

    sycamoreBarkMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: sycamoreBarkTex,
      roughness: 0.86,
      metalness: 0.02,
    }),
    sycamoreGreenMat: new THREE.MeshStandardMaterial({ color: '#527848', roughness: 0.8 }),
    sycamoreAmberMat: new THREE.MeshStandardMaterial({ color: '#c9a056', roughness: 0.78 }),
    bluestoneMat: new THREE.MeshStandardMaterial({ color: '#6b7b8c', roughness: 0.78, metalness: 0.08 }),
    vermilionMat: new THREE.MeshStandardMaterial({ color: '#b82524', roughness: 0.46, metalness: 0.1 }),
    huangheGoldRoofMat: new THREE.MeshStandardMaterial({
      color: '#eab308',
      emissive: '#92400e',
      emissiveIntensity: 0.24,
      roughness: 0.26,
      metalness: 0.56,
    }),
    wuhanNeonSignMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: wuhanNeonTex,
      emissive: '#38bdf8',
      emissiveMap: wuhanNeonTex,
      emissiveIntensity: 0.95,
      roughness: 0.25,
      metalness: 0.12,
      side: THREE.DoubleSide,
    }),
    awningRedMat: new THREE.MeshStandardMaterial({ color: '#dc2626', roughness: 0.68, side: THREE.DoubleSide }),
    awningCreamMat: new THREE.MeshStandardMaterial({ color: '#fff7ed', roughness: 0.7, side: THREE.DoubleSide }),

    plumBarkMat: new THREE.MeshStandardMaterial({ color: '#3b261d', roughness: 0.9 }),
    plumCrimsonMat: new THREE.MeshStandardMaterial({
      color: '#dc1d4b',
      emissive: '#881337',
      emissiveIntensity: 0.2,
      roughness: 0.52,
    }),
    plumRoseMat: new THREE.MeshStandardMaterial({
      color: '#f43f5e',
      emissive: '#9f1239',
      emissiveIntensity: 0.16,
      roughness: 0.54,
    }),
    plumBlushMat: new THREE.MeshStandardMaterial({ color: '#fda4af', roughness: 0.58 }),
    willowLeafMat: new THREE.MeshStandardMaterial({ color: '#6b8677', roughness: 0.78 }),
    willowStrandMat: new THREE.MeshStandardMaterial({ color: '#8ca698', roughness: 0.76 }),
    witheredLotusMat: new THREE.MeshStandardMaterial({ color: '#705d42', roughness: 0.88 }),
    jiangnanWallMat: new THREE.MeshStandardMaterial({ color: '#f4f3ee', roughness: 0.76 }),
    jiangnanTileMat: new THREE.MeshStandardMaterial({ color: '#334155', roughness: 0.6, metalness: 0.14 }),
    umbrellaRedMat: new THREE.MeshStandardMaterial({
      color: '#c83030',
      emissive: '#7f1d1d',
      emissiveIntensity: 0.14,
      roughness: 0.52,
      side: THREE.DoubleSide,
    }),

    loessStrataMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: loessStrataTex,
      roughness: 0.88,
      metalness: 0.03,
    }),
    loessRockMat: new THREE.MeshStandardMaterial({ color: '#a8532a', roughness: 0.9, metalness: 0.03 }),
    loessShrubMat: new THREE.MeshStandardMaterial({ color: '#b48735', roughness: 0.84 }),
    yaodongWallMat: new THREE.MeshStandardMaterial({ color: '#ede4d3', roughness: 0.84 }),
    yaodongWindowMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: yaodongWinTex,
      emissive: '#f59e0b',
      emissiveMap: yaodongWinTex,
      emissiveIntensity: 0.65,
      roughness: 0.36,
    }),
    redLanternMat: new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#dc2626',
      emissiveIntensity: 0.65,
      roughness: 0.34,
    }),
    thatchMat: new THREE.MeshStandardMaterial({ color: '#caa05a', roughness: 0.92 }),
    waterwheelWoodMat: new THREE.MeshStandardMaterial({ color: '#784826', roughness: 0.78 }),
  }

  return regionalSharedCache
}

/** 通用挂灯笼小组件（黄河/武汉/断桥/九寨共用） */
function createHangingRedLantern(cache: RegionalSharedCache, scale = 1): THREE.Group {
  const g = new THREE.Group()
  const body = new THREE.Mesh(cache.lanternBodyGeo, cache.redLanternMat)
  body.position.y = -0.35
  g.add(body)
  const capTop = new THREE.Mesh(cache.lanternCapGeo, cache.tibetanGoldMat)
  capTop.position.y = -0.02
  g.add(capTop)
  const capBot = new THREE.Mesh(cache.lanternCapGeo, cache.tibetanGoldMat)
  capBot.position.y = -0.36
  g.add(capBot)
  g.scale.setScalar(scale)
  return g
}

/** 区域浅水周边点缀（完全取代非西沙钓场的热带珊瑚礁！） */
function buildRegionalShallowAccents(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  fisheryKey: RegionalChinaFisheryKey,
): THREE.Group {
  const cache = getRegionalCache()
  const prims = getSharedPrimitives()
  const group = new THREE.Group()
  const count = placement.kind === 'pond' ? 14 : 7

  for (let i = 0; i < count; i += 1) {
    const ang = (i / count) * TAU + placement.seed * 5.2 + (hashUnit(`${placement.id}:rsA:${i}`) - 0.5) * 0.35
    const dist = THREE.MathUtils.lerp(
      placement.radius * 0.92,
      placement.shoalRadius - 0.25,
      0.2 + hashUnit(`${placement.id}:rsR:${i}`) * 0.7,
    )
    const lx = Math.cos(ang) * dist
    const lz = Math.sin(ang) * dist
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)

    if (fisheryKey === 'sailimu') {
      // 浅水晶莹蓝冰碎块 + 冰湖鹅卵石
      if (gy < -0.9 || gy > 0.26) continue
      const isIce = i % 2 === 0
      const mesh = new THREE.Mesh(
        isIce ? cache.iceShardGeo : prims.reefBoulder,
        isIce ? cache.blueIceMat : cache.alpineRockMat,
      )
      const sc = 0.55 + hashUnit(`${placement.id}:rsS:${i}`) * 0.72
      mesh.position.set(lx, isIce ? Math.max(0.02, gy + 0.08) : gy - 0.04, lz)
      mesh.rotation.set(isIce ? 0.22 : 0, ang, isIce ? -0.18 : 0)
      mesh.scale.set(sc * (isIce ? 1.2 : 0.85), sc * (isIce ? 0.55 : 0.52), sc * 0.9)
      group.add(mesh)
    } else if (fisheryKey === 'jiuzhaigou') {
      // 金黄多孔钙华石埂与浅潭石块
      if (gy < -1.0 || gy > 0.28) continue
      const rock = new THREE.Mesh(prims.reefBoulder, cache.travertineMat)
      const sc = 0.65 + hashUnit(`${placement.id}:rsS:${i}`) * 0.8
      rock.position.set(lx, gy - 0.03, lz)
      rock.rotation.y = ang
      rock.scale.set(sc * 1.15, sc * 0.5, sc * 0.95)
      group.add(rock)
    } else if (fisheryKey === 'duanqiao') {
      // 西湖残雪枯荷叶 + 湿润青石块
      if (i % 3 !== 0 && gy < -0.05 && gy > -1.3) {
        const pad = new THREE.Mesh(cache.lotusPadGeo, cache.witheredLotusMat)
        const sc = 0.7 + hashUnit(`${placement.id}:rsS:${i}`) * 0.65
        pad.position.set(lx, 0.045, lz)
        pad.rotation.y = ang
        pad.rotation.x = (hashUnit(`${placement.id}:lt:${i}`) - 0.5) * 0.14
        pad.scale.setScalar(sc)
        group.add(pad)
      } else if (gy >= -0.6 && gy <= 0.28) {
        const rock = new THREE.Mesh(prims.reefBoulder, cache.bluestoneMat)
        const sc = 0.58 + hashUnit(`${placement.id}:rsS:${i}`) * 0.62
        rock.position.set(lx, gy - 0.03, lz)
        rock.rotation.y = ang
        rock.scale.set(sc, sc * 0.56, sc * 0.9)
        group.add(rock)
      }
    } else if (fisheryKey === 'wuhan') {
      // 江滩青石护岸块
      if (gy < -0.8 || gy > 0.28) continue
      const rock = new THREE.Mesh(prims.reefBoulder, cache.bluestoneMat)
      const sc = 0.6 + hashUnit(`${placement.id}:rsS:${i}`) * 0.65
      rock.position.set(lx, gy - 0.04, lz)
      rock.rotation.y = ang
      rock.scale.set(sc * 1.05, sc * 0.58, sc * 0.92)
      group.add(rock)
    } else {
      // 陕晋黄河：赭红黄土岸岩块
      if (gy < -0.85 || gy > 0.3) continue
      const rock = new THREE.Mesh(prims.reefBoulder, i % 2 === 0 ? cache.loessRockMat : cache.loessStrataMat)
      const sc = 0.68 + hashUnit(`${placement.id}:rsS:${i}`) * 0.75
      rock.position.set(lx, gy - 0.03, lz)
      rock.rotation.y = ang
      rock.scale.set(sc * 1.1, sc * 0.64, sc * 0.95)
      group.add(rock)
    }
  }

  return group
}

/** 地域空沙洲/空湖心洲（按当地地貌岩石/雪石/野花/木桩与飘动小旗点缀，绝不长热带珊瑚） */
function buildRegionalEmptySlotCay(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  fisheryKey: RegionalChinaFisheryKey,
): {
  group: THREE.Group
  flagPivot: THREE.Group
  ringMesh: THREE.Mesh
  ringMat: THREE.MeshBasicMaterial
  peakY: number
} {
  const cache = getRegionalCache()
  const prims = getSharedPrimitives()
  const group = new THREE.Group()
  const peakY = sampleTerrainHeight(placement.x, placement.z, islands)

  const theme: Record<
    RegionalChinaFisheryKey,
    { rockMat: THREE.Material; flagHex: string; ringHex: string; tuftMat: THREE.Material }
  > = {
    sailimu: { rockMat: cache.alpineRockMat, flagHex: '#38bdf8', ringHex: '#7dd3fc', tuftMat: cache.wildflowerGoldMat },
    jiuzhaigou: { rockMat: cache.travertineMat, flagHex: '#2dd4bf', ringHex: '#5eead4', tuftMat: cache.mapleScarletMat },
    wuhan: { rockMat: cache.bluestoneMat, flagHex: '#fb923c', ringHex: '#fdba74', tuftMat: cache.sycamoreAmberMat },
    duanqiao: { rockMat: cache.bluestoneMat, flagHex: '#f43f5e', ringHex: '#fda4af', tuftMat: cache.snowMat },
    huanghe: { rockMat: cache.loessRockMat, flagHex: '#f59e0b', ringHex: '#fcd34d', tuftMat: cache.loessShrubMat },
  }
  const spec = theme[fisheryKey]

  // 4 块本地特色岩石/雪石/钙华石
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * TAU + placement.seed * 6
    const lx = Math.cos(a) * placement.radius * 0.62
    const lz = Math.sin(a) * placement.radius * 0.62
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    const rock = new THREE.Mesh(prims.reefBoulder, spec.rockMat)
    const sc = 0.56 + (i % 2) * 0.24
    rock.position.set(lx, Math.max(0.02, gy - 0.03), lz)
    rock.rotation.y = a
    rock.scale.set(sc, sc * 0.62, sc * 0.9)
    rock.castShadow = true
    group.add(rock)

    if (fisheryKey === 'sailimu' || fisheryKey === 'duanqiao') {
      const cap = new THREE.Mesh(prims.reefBoulder, cache.snowMat)
      cap.position.set(lx, Math.max(0.08, gy + 0.14 * sc), lz)
      cap.scale.set(sc * 0.72, sc * 0.25, sc * 0.68)
      group.add(cap)
    }
  }

  // 5 簇本地小花/矮灌/冰晶/枯荷点缀
  for (let i = 0; i < 5; i += 1) {
    const ang = (i / 5) * TAU + placement.seed * 3.7
    const dist = placement.radius * (0.34 + (i % 2) * 0.2)
    const lx = Math.cos(ang) * dist
    const lz = Math.sin(ang) * dist
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (gy < 0.06) continue
    const tuft = new THREE.Mesh(
      fisheryKey === 'sailimu' ? cache.wildflowerHeadGeo : cache.foliagePuffFlatGeo,
      spec.tuftMat,
    )
    const sc = fisheryKey === 'sailimu' ? 1.55 : 0.34 + (i % 2) * 0.12
    tuft.position.set(lx, gy + 0.08, lz)
    tuft.scale.setScalar(sc)
    tuft.castShadow = true
    group.add(tuft)
  }

  // 倾斜木桩与飘扬地域色勘探三角旗
  const stakeGroup = new THREE.Group()
  stakeGroup.position.set(0.2, peakY - 0.05, -0.12)
  stakeGroup.rotation.z = -0.09
  group.add(stakeGroup)

  const stake = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.055, 1.65, 7), mats.darkWood)
  stake.position.y = 0.8
  stake.castShadow = true
  stakeGroup.add(stake)

  const flagPivot = new THREE.Group()
  flagPivot.position.set(0.03, 1.48, 0)
  stakeGroup.add(flagPivot)

  const flagShape = new THREE.Shape()
  flagShape.moveTo(0, 0.18)
  flagShape.quadraticCurveTo(0.42, 0.12, 0.86, 0.0)
  flagShape.quadraticCurveTo(0.42, -0.14, 0, -0.18)
  flagShape.closePath()
  const flagMat = new THREE.MeshStandardMaterial({
    color: spec.flagHex,
    emissive: spec.flagHex,
    emissiveIntensity: 0.26,
    roughness: 0.55,
    side: THREE.DoubleSide,
  })
  const flagMesh = new THREE.Mesh(new THREE.ShapeGeometry(flagShape, 6), flagMat)
  flagMesh.castShadow = true
  flagPivot.add(flagMesh)

  const ringMat = new THREE.MeshBasicMaterial({
    color: spec.ringHex,
    transparent: true,
    opacity: 0.42,
    side: THREE.DoubleSide,
    depthWrite: false,
  })
  const ringMesh = new THREE.Mesh(new THREE.RingGeometry(placement.radius * 0.72, placement.radius * 0.86, 36), ringMat)
  ringMesh.rotation.x = -Math.PI * 0.5
  ringMesh.position.y = Math.max(0.12, peakY * 0.35)
  group.add(ringMesh)

  return { group, flagPivot, ringMesh, ringMat, peakY }
}

// ============================================================================
// 5a. 五大中国钓场专属本土树木 / 地貌岩柱构造器（零热带椰子树！）
// ============================================================================

function buildTianshanSpruce(scale: number, seed: number): THREE.Group {
  const cache = getRegionalCache()
  const g = new THREE.Group()
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.19, 1.5, 7), cache.darkBarkMat)
  trunk.position.y = 0.25
  g.add(trunk)

  const yStops = [1.18, 1.92, 2.58, 3.16]
  for (let i = 0; i < cache.spruceTiers.length; i += 1) {
    const tier = new THREE.Mesh(cache.spruceTiers[i], cache.spruceMat)
    tier.position.y = yStops[i]
    tier.rotation.y = seed * TAU + i * 0.8
    g.add(tier)
    const snow = new THREE.Mesh(cache.spruceSnowCaps[i], cache.snowMat)
    snow.position.y = yStops[i] + 0.26 - i * 0.03
    snow.rotation.y = tier.rotation.y
    g.add(snow)
  }
  g.scale.setScalar(scale)
  enableShadows(g, true, true)
  return g
}

function buildAutumnMapleOrBirch(isBirch: boolean, scale: number, seed: number): THREE.Group {
  const cache = getRegionalCache()
  const g = new THREE.Group()
  const leanX = (seed - 0.5) * 0.45
  const leanZ = (hashUnit(`mb:${seed}`) - 0.5) * 0.45
  const h = isBirch ? 3.2 : 2.55

  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.65, 0),
    new THREE.Vector3(leanX * 0.35, h * 0.42, leanZ * 0.35),
    new THREE.Vector3(leanX, h, leanZ),
  ])
  const trunk = new THREE.Mesh(
    createTaperedTubeGeometry(curve, 9, 7, isBirch ? 0.12 : 0.17, isBirch ? 0.045 : 0.07, 0.02, 4),
    isBirch ? cache.birchBarkMat : cache.darkBarkMat,
  )
  g.add(trunk)

  const crownMats = isBirch
    ? [cache.birchGoldMat, cache.birchAmberMat]
    : [cache.mapleCrimsonMat, cache.mapleScarletMat, cache.mapleBurntMat]
  const tip = curve.getPointAt(1)
  const puffOffsets: Array<[number, number, number, number]> = isBirch
    ? [
        [0, 0.22, 0, 1.0],
        [0.42, -0.18, 0.26, 0.78],
        [-0.38, -0.08, 0.3, 0.82],
        [0.14, 0.45, -0.28, 0.72],
        [-0.24, -0.34, -0.32, 0.68],
      ]
    : [
        [0, 0.16, 0, 1.12],
        [0.54, -0.1, 0.28, 0.88],
        [-0.5, -0.06, 0.32, 0.9],
        [0.24, 0.3, -0.44, 0.82],
        [-0.36, 0.14, -0.38, 0.76],
      ]

  for (let i = 0; i < puffOffsets.length; i += 1) {
    const [ox, oy, oz, sc] = puffOffsets[i]
    const puff = new THREE.Mesh(
      i % 2 === 0 ? cache.foliagePuffGeo : cache.foliagePuffFlatGeo,
      crownMats[(i + Math.floor(seed * 7)) % crownMats.length],
    )
    puff.position.set(tip.x + ox, tip.y + oy, tip.z + oz)
    puff.scale.setScalar(sc)
    puff.rotation.y = seed * TAU + i * 1.2
    g.add(puff)
  }

  g.scale.setScalar(scale)
  enableShadows(g, true, true)
  return g
}

function buildFrenchSycamore(scale: number, seed: number): THREE.Group {
  const cache = getRegionalCache()
  const g = new THREE.Group()
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.7, 0),
    new THREE.Vector3((seed - 0.5) * 0.25, 1.15, (seed - 0.5) * 0.2),
    new THREE.Vector3((seed - 0.5) * 0.4, 2.35, 0),
  ])
  const trunk = new THREE.Mesh(createTaperedTubeGeometry(curve, 8, 7, 0.2, 0.1, 0.03, 5), cache.sycamoreBarkMat)
  g.add(trunk)

  const tip = curve.getPointAt(1)
  const clusters: Array<[number, number, number, number]> = [
    [0, 0.35, 0, 1.18],
    [0.64, 0.05, 0.34, 0.94],
    [-0.6, 0.1, 0.28, 0.92],
    [0.22, 0.18, -0.56, 0.88],
    [-0.32, -0.02, -0.46, 0.82],
  ]
  for (let i = 0; i < clusters.length; i += 1) {
    const [ox, oy, oz, sc] = clusters[i]
    const puff = new THREE.Mesh(
      cache.foliagePuffGeo,
      (i + Math.floor(seed * 5)) % 3 === 0 ? cache.sycamoreAmberMat : cache.sycamoreGreenMat,
    )
    puff.position.set(tip.x + ox, tip.y + oy, tip.z + oz)
    puff.scale.setScalar(sc)
    puff.rotation.y = seed * TAU + i
    g.add(puff)
  }
  g.scale.setScalar(scale)
  enableShadows(g, true, true)
  return g
}

function buildSnowPlumOrWillow(isWillow: boolean, scale: number, seed: number): {
  group: THREE.Group
  swayPart: THREE.Object3D
} {
  const cache = getRegionalCache()
  const g = new THREE.Group()

  if (!isWillow) {
    // 弯曲苍劲傲雪红梅
    const leanDir = seed * TAU
    const dx = Math.cos(leanDir)
    const dz = Math.sin(leanDir)
    const mainCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, -0.65, 0),
      new THREE.Vector3(dx * 0.35, 0.72, dz * 0.35),
      new THREE.Vector3(dx * 0.12, 1.55, dz * 0.55),
      new THREE.Vector3(dx * 0.75, 2.25, dz * 0.42),
    ])
    g.add(new THREE.Mesh(createTaperedTubeGeometry(mainCurve, 10, 6, 0.16, 0.045, 0.06, 6), cache.plumBarkMat))

    const branchCurve = new THREE.CatmullRomCurve3([
      mainCurve.getPointAt(0.55),
      new THREE.Vector3(-dx * 0.35, 1.85, -dz * 0.25),
      new THREE.Vector3(-dx * 0.72, 2.32, -dz * 0.48),
    ])
    g.add(new THREE.Mesh(createTaperedTubeGeometry(branchCurve, 6, 5, 0.075, 0.025, 0.04, 4), cache.plumBarkMat))

    const blossomPivot = new THREE.Group()
    g.add(blossomPivot)
    const matsList = [cache.plumCrimsonMat, cache.plumRoseMat, cache.plumBlushMat]
    const anchorPts = [
      mainCurve.getPointAt(0.72),
      mainCurve.getPointAt(0.88),
      mainCurve.getPointAt(1.0),
      branchCurve.getPointAt(0.65),
      branchCurve.getPointAt(1.0),
    ]
    for (let i = 0; i < anchorPts.length; i += 1) {
      const pt = anchorPts[i]
      const cluster = new THREE.Mesh(cache.plumClusterGeo, matsList[i % matsList.length])
      cluster.position.copy(pt)
      cluster.scale.setScalar(1.35 + (i % 2) * 0.32)
      cluster.rotation.y = seed * TAU + i * 1.4
      blossomPivot.add(cluster)
      if (i % 2 === 0) {
        const snowDot = new THREE.Mesh(cache.foliagePuffFlatGeo, cache.snowMat)
        snowDot.position.set(pt.x, pt.y + 0.18, pt.z)
        snowDot.scale.set(0.32, 0.14, 0.3)
        blossomPivot.add(snowDot)
      }
    }
    g.scale.setScalar(scale)
    enableShadows(g, true, true)
    return { group: g, swayPart: blossomPivot }
  }

  // 覆雪垂柳
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.7, 0),
    new THREE.Vector3(0.28, 1.05, 0.18),
    new THREE.Vector3(0.55, 2.25, 0.26),
  ])
  g.add(new THREE.Mesh(createTaperedTubeGeometry(curve, 9, 6, 0.17, 0.075, 0.04, 5), cache.plumBarkMat))

  const crown = new THREE.Group()
  crown.position.copy(curve.getPointAt(1))
  g.add(crown)

  const dome = new THREE.Mesh(cache.foliagePuffFlatGeo, cache.willowLeafMat)
  dome.scale.set(1.45, 0.95, 1.45)
  crown.add(dome)
  const snowCap = new THREE.Mesh(cache.foliagePuffFlatGeo, cache.snowMat)
  snowCap.position.y = 0.28
  snowCap.scale.set(1.22, 0.42, 1.22)
  crown.add(snowCap)

  // 8 缕优雅垂柳丝带
  const strandGeo = new THREE.CylinderGeometry(0.018, 0.008, 1.65, 4)
  strandGeo.translate(0, -0.82, 0)
  for (let i = 0; i < 8; i += 1) {
    const a = (i / 8) * TAU + seed * 3
    const r = 0.48 + (i % 2) * 0.28
    const strand = new THREE.Mesh(strandGeo, cache.willowStrandMat)
    strand.position.set(Math.cos(a) * r, -0.05, Math.sin(a) * r)
    strand.rotation.z = (i % 2 === 0 ? 1 : -1) * 0.06
    crown.add(strand)
  }

  g.scale.setScalar(scale)
  enableShadows(g, true, true)
  return { group: g, swayPart: crown }
}

function buildLoessPillarAndShrub(scale: number, seed: number): THREE.Group {
  const cache = getRegionalCache()
  const g = new THREE.Group()

  // 赭红黄土风蚀岩柱
  const h = 1.9 + seed * 1.15
  const pillarGeo = new THREE.CylinderGeometry(0.32, 0.58, h, 7, 3)
  const pos = pillarGeo.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i)
    const y = pos.getY(i)
    const z = pos.getZ(i)
    const step = 1 + Math.sin(y * 3.8 + seed * 9) * 0.14
    pos.setXYZ(i, x * step, y, z * step)
  }
  pillarGeo.computeVertexNormals()
  const pillar = new THREE.Mesh(pillarGeo, cache.loessStrataMat)
  pillar.position.y = h * 0.5 - 0.55
  g.add(pillar)

  // 伴生秋黄坡灌木团
  for (let k = 0; k < 2; k += 1) {
    const a = seed * TAU + k * 2.4
    const shrub = new THREE.Mesh(cache.foliagePuffFlatGeo, cache.loessShrubMat)
    shrub.position.set(Math.cos(a) * 0.56, 0.12 + k * 0.12, Math.sin(a) * 0.56)
    shrub.scale.setScalar(0.58 + k * 0.18)
    g.add(shrub)
  }

  g.scale.setScalar(scale)
  enableShadows(g, true, true)
  return g
}

/** 构造 5 棵本土特色树/岩柱（沿非码头扇区均匀分布，Lv.1=2 / Lv.2=3 / Lv.3=5 渐进显现） */
function buildRegionalTrees(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  facingAngle: number,
  fisheryKey: RegionalChinaFisheryKey,
): { nodes: THREE.Group[]; sways: RegionalSwayNode[] } {
  const nodes: THREE.Group[] = []
  const sways: RegionalSwayNode[] = []
  const treeCount = 5

  for (let i = 0; i < treeCount; i += 1) {
    const span = TAU - 1.45
    const ang =
      facingAngle +
      0.72 +
      ((i + 0.5) / treeCount) * span +
      (hashUnit(`${placement.id}:rtA:${i}`) - 0.5) * 0.2
    const dist = placement.radius * (0.63 + hashUnit(`${placement.id}:rtD:${i}`) * 0.17)
    const lx = Math.sin(ang) * dist
    const lz = Math.cos(ang) * dist
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (gy < 0.2) continue

    const seed = hashUnit(`${placement.id}:rtS:${i}`, 17)
    const sc = 0.85 + hashUnit(`${placement.id}:rtH:${i}`, 29) * 0.34
    let treeGroup: THREE.Group
    let swayTarget: THREE.Object3D | null = null

    if (fisheryKey === 'sailimu') {
      treeGroup = buildTianshanSpruce(sc, seed)
      swayTarget = treeGroup
    } else if (fisheryKey === 'jiuzhaigou') {
      treeGroup = buildAutumnMapleOrBirch(i % 2 === 1, sc, seed)
      swayTarget = treeGroup
    } else if (fisheryKey === 'wuhan') {
      treeGroup = buildFrenchSycamore(sc, seed)
      swayTarget = treeGroup
    } else if (fisheryKey === 'duanqiao') {
      const built = buildSnowPlumOrWillow(i % 2 === 1, sc, seed)
      treeGroup = built.group
      swayTarget = built.swayPart
    } else {
      treeGroup = buildLoessPillarAndShrub(sc, seed)
    }

    treeGroup.position.set(lx, gy, lz)
    treeGroup.rotation.y = ang + seed * 1.8
    treeGroup.visible = i < 2
    nodes.push(treeGroup)

    if (swayTarget) {
      sways.push({
        obj: swayTarget,
        baseRotX: swayTarget.rotation.x,
        baseRotY: swayTarget.rotation.y,
        baseRotZ: swayTarget.rotation.z,
        ampX: fisheryKey === 'duanqiao' ? 0.032 : 0.022,
        ampY: 0,
        ampZ: fisheryKey === 'duanqiao' ? 0.042 : 0.026,
        speed: 1.15 + seed * 0.65,
        phase: seed * TAU * 2,
      })
    }
  }

  return { nodes, sways }
}

/** 构造 5 大中国钓场地面特色点缀（野花丛/钙华石/青石栏灯柱/雪石/红灯笼灌木，分 Lv.1/Lv.2/Lv.3） */
function buildRegionalGroundAccents(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  lanternMat: THREE.MeshStandardMaterial,
  facingAngle: number,
  fisheryKey: RegionalChinaFisheryKey,
): { baseGroup: THREE.Group; lv2Group: THREE.Group; lv3Group: THREE.Group } {
  const cache = getRegionalCache()
  const prims = getSharedPrimitives()
  const baseGroup = new THREE.Group()
  const lv2Group = new THREE.Group()
  const lv3Group = new THREE.Group()

  // Lv.1 海岸岩石/护栏/灯柱基底
  for (let i = 0; i < 4; i += 1) {
    const ang = (i / 4) * TAU + facingAngle + 0.9
    const diff = Math.atan2(Math.sin(ang - facingAngle), Math.cos(ang - facingAngle))
    if (Math.abs(diff) < 0.55) continue
    const dist = placement.radius * (0.78 + (i % 2) * 0.1)
    const lx = Math.sin(ang) * dist
    const lz = Math.cos(ang) * dist
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (gy < 0.04) continue

    if (fisheryKey === 'sailimu') {
      // 蓝冰岸石组合
      const rock = new THREE.Mesh(prims.reefBoulder, cache.alpineRockMat)
      rock.position.set(lx, gy - 0.03, lz)
      rock.scale.set(0.7, 0.48, 0.65)
      baseGroup.add(rock)
      const ice = new THREE.Mesh(cache.iceShardGeo, cache.blueIceMat)
      ice.position.set(lx + 0.22, gy + 0.12, lz - 0.1)
      ice.rotation.set(0.25, ang, -0.2)
      ice.scale.set(0.85, 1.15, 0.65)
      baseGroup.add(ice)
    } else if (fisheryKey === 'jiuzhaigou') {
      // 金黄钙华岸石
      const rock = new THREE.Mesh(prims.reefBoulder, cache.travertineMat)
      rock.position.set(lx, gy - 0.03, lz)
      rock.scale.set(0.85, 0.46, 0.72)
      baseGroup.add(rock)
    } else if (fisheryKey === 'wuhan') {
      // 青石岸栏（双柱 + 雕花横栏）+ 暖光江滩灯柱
      const railGroup = new THREE.Group()
      railGroup.position.set(lx, gy, lz)
      railGroup.rotation.y = ang
      for (const rx of [-0.42, 0.42]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.6, 0.18), cache.bluestoneMat)
        post.position.set(rx, 0.28, 0)
        railGroup.add(post)
      }
      const topRail = new THREE.Mesh(new THREE.BoxGeometry(1.02, 0.1, 0.14), cache.bluestoneMat)
      topRail.position.set(0, 0.52, 0)
      railGroup.add(topRail)
      const midRail = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.08, 0.1), cache.bluestoneMat)
      midRail.position.set(0, 0.28, 0)
      railGroup.add(midRail)
      if (i % 2 === 0) {
        const lampPole = new THREE.Mesh(new THREE.CylinderGeometry(0.038, 0.052, 1.55, 6), mats.darkWood)
        lampPole.position.set(0.42, 0.88, 0)
        railGroup.add(lampPole)
        const globe = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 6), lanternMat)
        globe.position.set(0.42, 1.68, 0)
        railGroup.add(globe)
      }
      baseGroup.add(railGroup)
    } else if (fisheryKey === 'duanqiao') {
      // 覆雪青石太湖岩
      const rock = new THREE.Mesh(prims.reefBoulder, cache.bluestoneMat)
      rock.position.set(lx, gy - 0.03, lz)
      rock.scale.set(0.74, 0.56, 0.68)
      baseGroup.add(rock)
      const snow = new THREE.Mesh(prims.reefBoulder, cache.snowMat)
      snow.position.set(lx, gy + 0.16, lz)
      snow.scale.set(0.52, 0.18, 0.48)
      baseGroup.add(snow)
    } else {
      // 黄河红灯笼木柱
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.056, 1.48, 6), mats.darkWood)
      pole.position.set(lx, gy + 0.72, lz)
      baseGroup.add(pole)
      const lantern = createHangingRedLantern(cache, 0.88)
      lantern.position.set(lx + Math.cos(ang) * 0.16, gy + 1.42, lz + Math.sin(ang) * 0.16)
      baseGroup.add(lantern)
    }
  }

  // Lv.2 / Lv.3 渐进丰茂野花丛/秋灌木/灯饰
  const flowerMats = [cache.wildflowerGoldMat, cache.wildflowerAmberMat, cache.wildflowerVioletMat]
  for (let i = 0; i < 6; i += 1) {
    const rawAng = (i / 6) * TAU + placement.seed * 3.1
    const diff = Math.atan2(Math.sin(rawAng - facingAngle), Math.cos(rawAng - facingAngle))
    if (Math.abs(diff) < 0.65) continue
    const dist = placement.radius * (0.47 + hashUnit(`${placement.id}:rg:${i}`) * 0.17)
    const lx = Math.sin(rawAng) * dist
    const lz = Math.cos(rawAng) * dist
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (gy < 0.36) continue

    const cluster = new THREE.Group()
    cluster.position.set(lx, gy - 0.02, lz)

    if (fisheryKey === 'sailimu') {
      // 金黄高原野花丛
      for (let k = 0; k < 5; k += 1) {
        const ka = (k / 5) * TAU + i
        const head = new THREE.Mesh(cache.wildflowerHeadGeo, flowerMats[k === 4 ? 2 : k % 2])
        head.position.set(Math.cos(ka) * 0.2, 0.14 + (k % 2) * 0.08, Math.sin(ka) * 0.2)
        cluster.add(head)
      }
    } else if (fisheryKey === 'jiuzhaigou') {
      for (let k = 0; k < 3; k += 1) {
        const ka = (k / 3) * TAU + i
        const puff = new THREE.Mesh(
          cache.foliagePuffFlatGeo,
          k === 0 ? cache.mapleCrimsonMat : k === 1 ? cache.birchGoldMat : cache.mapleScarletMat,
        )
        puff.position.set(Math.cos(ka) * 0.16, 0.18, Math.sin(ka) * 0.16)
        puff.scale.setScalar(0.38)
        cluster.add(puff)
      }
    } else if (fisheryKey === 'wuhan') {
      // 江滩石栏横梁与绿植花坛
      const hedge = new THREE.Mesh(cache.foliagePuffFlatGeo, i % 2 === 0 ? cache.sycamoreGreenMat : cache.sycamoreAmberMat)
      hedge.position.y = 0.2
      hedge.scale.set(0.52, 0.42, 0.52)
      cluster.add(hedge)
    } else if (fisheryKey === 'duanqiao') {
      // 落雪红梅小盆景与雪堆
      const bush = new THREE.Mesh(cache.foliagePuffFlatGeo, cache.willowLeafMat)
      bush.position.y = 0.16
      bush.scale.setScalar(0.42)
      cluster.add(bush)
      const snowTop = new THREE.Mesh(cache.foliagePuffFlatGeo, cache.snowMat)
      snowTop.position.y = 0.28
      snowTop.scale.set(0.36, 0.14, 0.36)
      cluster.add(snowTop)
    } else {
      // 秋黄坡灌木丛
      for (let k = 0; k < 3; k += 1) {
        const ka = (k / 3) * TAU + i
        const bush = new THREE.Mesh(cache.foliagePuffFlatGeo, cache.loessShrubMat)
        bush.position.set(Math.cos(ka) * 0.18, 0.16, Math.sin(ka) * 0.18)
        bush.scale.setScalar(0.42)
        cluster.add(bush)
      }
    }

    if (i < 3) lv2Group.add(cluster)
    else lv3Group.add(cluster)
  }

  enableShadows(baseGroup, true, true)
  enableShadows(lv2Group, true, true)
  enableShadows(lv3Group, true, true)
  return { baseGroup, lv2Group, lv3Group }
}

// ============================================================================
// 5b. 五大中国钓场 Lv.1 / Lv.2 / Lv.3 专属地域建筑升级体系
// ============================================================================

interface RegionalBuildingsResult {
  lv1Group: THREE.Group
  lv2Group: THREE.Group
  lv3Group: THREE.Group
  lv1PeakOffset: number
  lv2PeakOffset: number
  lv3PeakOffset: number
  sways: RegionalSwayNode[]
  rotors: RegionalRotorNode[]
}

/** 构造精致白色哈萨克毡房（红蓝民族几何纹围带 + 暖光雕门 + 天窗毡顶） */
function createMiniKazakhYurt(
  cache: RegionalSharedCache,
  lanternMat: THREE.MeshStandardMaterial,
  radius: number,
  wallH: number,
): THREE.Group {
  const g = new THREE.Group()
  const wall = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius * 1.03, wallH, 16), cache.yurtFeltMat)
  wall.position.y = wallH * 0.5
  g.add(wall)

  // 红蓝民族纹饰环带
  const band = new THREE.Mesh(
    new THREE.CylinderGeometry(radius * 1.022, radius * 1.032, wallH * 0.32, 16, 1, true),
    cache.yurtBandMat,
  )
  band.position.y = wallH * 0.64
  g.add(band)

  // 优雅毡房穹顶
  const domePts = [
    new THREE.Vector2(radius * 1.04, 0),
    new THREE.Vector2(radius * 0.86, wallH * 0.36),
    new THREE.Vector2(radius * 0.44, wallH * 0.72),
    new THREE.Vector2(radius * 0.18, wallH * 0.84),
    new THREE.Vector2(0.01, wallH * 0.88),
  ]
  const dome = new THREE.Mesh(new THREE.LatheGeometry(domePts, 16), cache.yurtFeltMat)
  dome.position.y = wallH - 0.04
  g.add(dome)

  const crownRing = new THREE.Mesh(new THREE.TorusGeometry(radius * 0.22, 0.045, 7, 14), cache.yurtDoorMat)
  crownRing.rotation.x = Math.PI * 0.5
  crownRing.position.y = wallH + wallH * 0.82
  g.add(crownRing)

  // 朱红雕花木门与暖光门窗
  const doorFrame = new THREE.Mesh(createRoundedSolid(radius * 0.58, 0.16, wallH * 0.82, 0.08, 0.02), cache.yurtDoorMat)
  doorFrame.position.set(0, 0.02, radius * 0.96)
  g.add(doorFrame)
  const doorGlow = new THREE.Mesh(new THREE.PlaneGeometry(radius * 0.34, wallH * 0.56), lanternMat)
  doorGlow.position.set(0, wallH * 0.42, radius * 1.05)
  g.add(doorGlow)

  return g
}

function buildRegionalBuildings(
  fisheryKey: RegionalChinaFisheryKey,
  mats: AtollMaterialLibrary,
  lanternMat: THREE.MeshStandardMaterial,
  seed: number,
): RegionalBuildingsResult {
  const cache = getRegionalCache()
  const lv1Group = new THREE.Group()
  const lv2Group = new THREE.Group()
  const lv3Group = new THREE.Group()
  const sways: RegionalSwayNode[] = []
  const rotors: RegionalRotorNode[] = []

  if (fisheryKey === 'sailimu') {
    // --- 新疆赛里木湖：Lv.1 草原小牧帐 → Lv.2 哈萨克毡房 → Lv.3 双毡房+蓝白观湖小灯塔 ---
    const deck1 = new THREE.Mesh(new THREE.CylinderGeometry(1.38, 1.52, 0.72, 14), mats.wood)
    deck1.position.y = -0.22
    lv1Group.add(deck1)
    const tentCone = new THREE.Mesh(new THREE.ConeGeometry(1.06, 1.38, 10), cache.yurtFeltMat)
    tentCone.position.y = 0.82
    lv1Group.add(tentCone)
    const trimBand = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 1.04, 0.24, 10, 1, true), cache.yurtBandMat)
    trimBand.position.y = 0.34
    lv1Group.add(trimBand)
    const campGlow = new THREE.Mesh(new THREE.OctahedronGeometry(0.11, 1), lanternMat)
    campGlow.position.set(0, 0.96, 0.88)
    lv1Group.add(campGlow)

    // Lv.2 红蓝民族纹白色哈萨克毡房
    const deck2 = new THREE.Mesh(new THREE.CylinderGeometry(2.48, 2.68, 1.35, 18), mats.wood)
    deck2.position.y = -0.46
    lv2Group.add(deck2)
    const mainYurt = createMiniKazakhYurt(cache, lanternMat, 1.32, 1.15)
    mainYurt.position.set(-0.18, 0.2, -0.45)
    lv2Group.add(mainYurt)

    // Lv.3 副毡房 + 蓝白观湖小灯塔（零穿模错落布局）
    const sideYurt = createMiniKazakhYurt(cache, lanternMat, 0.72, 0.74)
    sideYurt.position.set(-1.58, 0.2, 1.12)
    sideYurt.rotation.y = 0.55
    lv3Group.add(sideYurt)

    const lh = new THREE.Group()
    lh.position.set(1.74, 0.2, -0.22)
    const lhBase = new THREE.Mesh(new THREE.CylinderGeometry(0.46, 0.58, 0.5, 12), cache.alpineRockMat)
    lhBase.position.y = 0.25
    lh.add(lhBase)
    const lhShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.42, 2.35, 12), cache.lighthouseWhiteMat)
    lhShaft.position.y = 1.65
    lh.add(lhShaft)
    for (const sy of [1.25, 2.25]) {
      const stripe = new THREE.Mesh(new THREE.CylinderGeometry(0.33, 0.37, 0.32, 12), cache.lighthouseBlueMat)
      stripe.position.y = sy
      lh.add(stripe)
    }
    const gallery = new THREE.Mesh(new THREE.CylinderGeometry(0.44, 0.4, 0.14, 12), cache.lighthouseBlueMat)
    gallery.position.y = 2.86
    lh.add(gallery)
    const glass = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.26, 0.52, 10), lanternMat)
    glass.position.y = 3.18
    lh.add(glass)
    const lhRoof = new THREE.Mesh(new THREE.ConeGeometry(0.42, 0.58, 12), cache.lighthouseBlueMat)
    lhRoof.position.y = 3.72
    lh.add(lhRoof)
    lv3Group.add(lh)

    enableShadows(lv1Group, true, true)
    enableShadows(lv2Group, true, true)
    enableShadows(lv3Group, true, true)
    return {
      lv1Group,
      lv2Group,
      lv3Group,
      lv1PeakOffset: 2.0,
      lv2PeakOffset: 2.8,
      lv3PeakOffset: 4.35,
      sways,
      rotors,
    }
  }

  if (fisheryKey === 'jiuzhaigou') {
    // --- 四川九寨沟：Lv.1 五彩经幡营亭 → Lv.2 藏式彩绘木阁 → Lv.3 双层飞檐藏式经幡观瀑楼 ---
    const plinth1 = new THREE.Mesh(createRoundedSolid(2.2, 2.2, 0.72, 0.22, 0.04), cache.travertineMat)
    plinth1.position.y = -0.52
    lv1Group.add(plinth1)
    for (const sx of [-0.72, 0.72]) {
      for (const sz of [-0.72, 0.72]) {
        const col = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.075, 1.38, 7), cache.tibetanRedMat)
        col.position.set(sx, 0.86, sz)
        lv1Group.add(col)
      }
    }
    const roof1 = new THREE.Mesh(createRegionalCurvedEaveRoof(0.12, 1.52, 0.78, 4, 0.15), cache.tibetanSlateMat)
    roof1.position.y = 1.52
    roof1.rotation.y = Math.PI * 0.25
    lv1Group.add(roof1)
    const lantern1 = new THREE.Mesh(new THREE.OctahedronGeometry(0.11, 1), lanternMat)
    lantern1.position.set(0, 1.36, 0)
    lv1Group.add(lantern1)
    // 五彩经幡挂绳
    for (let f = 0; f < 5; f += 1) {
      const flag = new THREE.Mesh(cache.prayerFlagGeo, cache.prayerFlagMats[f % 5])
      flag.position.set(-0.56 + f * 0.28, 1.44, 0.74)
      lv1Group.add(flag)
      sways.push({
        obj: flag,
        baseRotX: 0,
        baseRotY: 0,
        baseRotZ: 0,
        ampX: 0.22,
        ampY: 0.08,
        ampZ: 0.06,
        speed: 3.1 + f * 0.35,
        phase: seed * TAU + f * 0.9,
      })
    }

    // Lv.2 藏式彩绘木阁
    const plinth2 = new THREE.Mesh(createRoundedSolid(3.9, 3.3, 1.38, 0.34, 0.05), cache.travertineMat)
    plinth2.position.y = -1.14
    lv2Group.add(plinth2)
    const body2 = new THREE.Mesh(createRoundedSolid(2.7, 2.25, 1.62, 0.16, 0.04), cache.yurtFeltMat)
    body2.position.set(0, 0.24, -0.22)
    lv2Group.add(body2)
    const frieze = new THREE.Mesh(new THREE.BoxGeometry(2.84, 0.42, 2.38), cache.tibetanFriezeMat)
    frieze.position.set(0, 1.66, -0.22)
    lv2Group.add(frieze)
    for (const px of [-1.22, 1.22]) {
      const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.095, 1.68, 8), cache.tibetanRedMat)
      pillar.position.set(px, 1.06, 1.12)
      lv2Group.add(pillar)
    }
    const winGlow = new THREE.Mesh(new THREE.PlaneGeometry(0.95, 0.62), lanternMat)
    winGlow.position.set(0, 1.02, 0.93)
    lv2Group.add(winGlow)
    const roof2 = new THREE.Mesh(createRegionalCurvedEaveRoof(0.45, 2.25, 0.95, 4, 0.2), cache.tibetanSlateMat)
    roof2.position.set(0, 1.88, -0.1)
    roof2.rotation.y = Math.PI * 0.25
    lv2Group.add(roof2)

    // Lv.3 双层飞檐藏式经幡观瀑楼
    const upperBody = new THREE.Mesh(createRoundedSolid(1.65, 1.48, 1.05, 0.14, 0.03), cache.tibetanRedMat)
    upperBody.position.set(0, 2.48, -0.15)
    lv3Group.add(upperBody)
    const upperWin = new THREE.Mesh(new THREE.PlaneGeometry(0.85, 0.46), lanternMat)
    upperWin.position.set(0, 2.98, 0.6)
    lv3Group.add(upperWin)
    const upperRoof = new THREE.Mesh(createRegionalCurvedEaveRoof(0.14, 1.68, 0.88, 4, 0.22), cache.tibetanSlateMat)
    upperRoof.position.set(0, 3.48, -0.15)
    upperRoof.rotation.y = Math.PI * 0.25
    lv3Group.add(upperRoof)
    const finial = new THREE.Mesh(new THREE.ConeGeometry(0.12, 0.56, 8), cache.tibetanGoldMat)
    finial.position.set(0, 4.58, -0.15)
    lv3Group.add(finial)
    for (let f = 0; f < 5; f += 1) {
      const flag = new THREE.Mesh(cache.prayerFlagGeo, cache.prayerFlagMats[f % 5])
      flag.position.set(-1.05 + f * 0.52, 2.38, 1.14)
      lv3Group.add(flag)
      sways.push({
        obj: flag,
        baseRotX: 0,
        baseRotY: 0,
        baseRotZ: 0,
        ampX: 0.24,
        ampY: 0.1,
        ampZ: 0.06,
        speed: 3.4 + f * 0.3,
        phase: seed * TAU + f * 1.1,
      })
    }

    enableShadows(lv1Group, true, true)
    enableShadows(lv2Group, true, true)
    enableShadows(lv3Group, true, true)
    return {
      lv1Group,
      lv2Group,
      lv3Group,
      lv1PeakOffset: 2.35,
      lv2PeakOffset: 3.2,
      lv3PeakOffset: 4.9,
      sways,
      rotors,
    }
  }

  if (fisheryKey === 'wuhan') {
    // --- 湖北武汉长江：Lv.1 江畔茶棚 → Lv.2 飞檐江滩驿站 → Lv.3 金顶迷你黄鹤亭 + 江城霓虹牌 ---
    const plinth1 = new THREE.Mesh(createRoundedSolid(2.3, 2.1, 0.72, 0.2, 0.04), cache.bluestoneMat)
    plinth1.position.y = -0.52
    lv1Group.add(plinth1)
    for (const sx of [-0.82, 0.82]) {
      for (const sz of [-0.72, 0.72]) {
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.065, 1.48, 7), mats.darkWood)
        post.position.set(sx, 0.9, sz)
        lv1Group.add(post)
      }
    }
    for (let i = 0; i < 5; i += 1) {
      const strip = new THREE.Mesh(
        new THREE.BoxGeometry(0.4, 0.06, 1.88),
        i % 2 === 0 ? cache.awningRedMat : cache.awningCreamMat,
      )
      strip.position.set(-0.8 + i * 0.4, 1.66, 0)
      strip.rotation.x = 0.14
      lv1Group.add(strip)
    }
    const teaTable = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.32, 0.42, 10), mats.wood)
    teaTable.position.set(0, 0.4, 0.1)
    lv1Group.add(teaTable)
    const teaLamp = new THREE.Mesh(new THREE.OctahedronGeometry(0.1, 1), lanternMat)
    teaLamp.position.set(0, 1.44, 0.42)
    lv1Group.add(teaLamp)

    // Lv.2 飞檐江滩驿站
    const plinth2 = new THREE.Mesh(createRoundedSolid(4.0, 3.4, 1.38, 0.28, 0.05), cache.bluestoneMat)
    plinth2.position.y = -1.14
    lv2Group.add(plinth2)
    const hall = new THREE.Mesh(createRoundedSolid(2.7, 2.2, 1.62, 0.16, 0.04), cache.jiangnanWallMat)
    hall.position.set(0, 0.24, -0.22)
    lv2Group.add(hall)
    for (const px of [-1.24, 0, 1.24]) {
      const col = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.09, 1.68, 8), cache.vermilionMat)
      col.position.set(px, 1.06, 1.06)
      lv2Group.add(col)
    }
    const win2 = new THREE.Mesh(new THREE.PlaneGeometry(1.18, 0.68), lanternMat)
    win2.position.set(0, 1.04, 0.9)
    lv2Group.add(win2)
    const roof2 = new THREE.Mesh(createRegionalCurvedEaveRoof(0.45, 2.32, 0.88, 6, 0.18), cache.tibetanSlateMat)
    roof2.position.set(0, 1.88, -0.12)
    lv2Group.add(roof2)

    // Lv.3 金顶迷你黄鹤亭 + 江城霓虹牌
    const craneBody = new THREE.Mesh(new THREE.CylinderGeometry(0.86, 0.94, 0.98, 8), cache.vermilionMat)
    craneBody.position.set(0, 2.9, -0.12)
    lv3Group.add(craneBody)
    const craneGlow = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.9, 0.36, 8), lanternMat)
    craneGlow.position.set(0, 2.92, -0.12)
    lv3Group.add(craneGlow)
    const goldEave1 = new THREE.Mesh(createRegionalCurvedEaveRoof(0.68, 1.56, 0.56, 8, 0.18), cache.huangheGoldRoofMat)
    goldEave1.position.set(0, 3.36, -0.12)
    lv3Group.add(goldEave1)
    const goldEave2 = new THREE.Mesh(createRegionalCurvedEaveRoof(0.08, 1.12, 0.72, 8, 0.16), cache.huangheGoldRoofMat)
    goldEave2.position.set(0, 3.92, -0.12)
    lv3Group.add(goldEave2)
    const spire = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.62, 8), cache.tibetanGoldMat)
    spire.position.set(0, 4.86, -0.12)
    lv3Group.add(spire)

    // 江城码头赛博霓虹牌
    const neonFrame = new THREE.Group()
    neonFrame.position.set(1.68, 0.24, 1.12)
    neonFrame.rotation.y = -0.32
    for (const px of [-0.52, 0.52]) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.048, 1.65, 6), mats.darkWood)
      pole.position.set(px, 0.82, 0)
      neonFrame.add(pole)
    }
    const board = new THREE.Mesh(new THREE.BoxGeometry(1.36, 0.62, 0.09), cache.wuhanNeonSignMat)
    board.position.set(0, 1.46, 0)
    neonFrame.add(board)
    lv3Group.add(neonFrame)

    enableShadows(lv1Group, true, true)
    enableShadows(lv2Group, true, true)
    enableShadows(lv3Group, true, true)
    return {
      lv1Group,
      lv2Group,
      lv3Group,
      lv1PeakOffset: 2.1,
      lv2PeakOffset: 3.1,
      lv3PeakOffset: 5.15,
      sways,
      rotors,
    }
  }

  if (fisheryKey === 'duanqiao') {
    // --- 杭州断桥残雪：Lv.1 宋韵油纸伞亭 → Lv.2 黛瓦白墙江南水榭 → Lv.3 飞檐观雪阁 + 迷你三潭石灯 ---
    const plinth1 = new THREE.Mesh(new THREE.CylinderGeometry(1.25, 1.42, 0.7, 12), cache.bluestoneMat)
    plinth1.position.y = -0.2
    lv1Group.add(plinth1)
    const pole1 = new THREE.Mesh(new THREE.CylinderGeometry(0.058, 0.072, 1.85, 8), mats.darkWood)
    pole1.position.y = 1.04
    lv1Group.add(pole1)
    const umbrella = new THREE.Mesh(new THREE.ConeGeometry(1.32, 0.52, 16, 1, true), cache.umbrellaRedMat)
    umbrella.position.y = 1.98
    lv1Group.add(umbrella)
    const umbrellaSnow = new THREE.Mesh(new THREE.ConeGeometry(1.12, 0.34, 16), cache.snowMat)
    umbrellaSnow.position.y = 2.08
    lv1Group.add(umbrellaSnow)
    const lamp1 = new THREE.Mesh(new THREE.OctahedronGeometry(0.095, 1), lanternMat)
    lamp1.position.set(0.45, 1.56, 0.32)
    lv1Group.add(lamp1)

    // Lv.2 黛瓦白墙江南水榭
    const plinth2 = new THREE.Mesh(createRoundedSolid(4.0, 3.35, 1.38, 0.3, 0.05), cache.bluestoneMat)
    plinth2.position.y = -1.14
    lv2Group.add(plinth2)
    const wall2 = new THREE.Mesh(createRoundedSolid(2.75, 2.2, 1.58, 0.14, 0.04), cache.jiangnanWallMat)
    wall2.position.set(0, 0.24, -0.25)
    lv2Group.add(wall2)
    // 江南月洞窗与木格暖窗
    const moonRing = new THREE.Mesh(new THREE.TorusGeometry(0.42, 0.06, 8, 18), mats.darkWood)
    moonRing.position.set(0, 1.02, 0.87)
    lv2Group.add(moonRing)
    const moonGlow = new THREE.Mesh(new THREE.CircleGeometry(0.39, 16), lanternMat)
    moonGlow.position.set(0, 1.02, 0.88)
    lv2Group.add(moonGlow)
    const tileRoof = new THREE.Mesh(createCurvedGableRoof(2.85, 2.35, 1.06, 0.44), cache.jiangnanTileMat)
    tileRoof.position.set(0, 1.78, -0.25)
    lv2Group.add(tileRoof)
    const roofSnow = new THREE.Mesh(createCurvedGableRoof(2.45, 2.08, 0.88, 0.24), cache.snowMat)
    roofSnow.position.set(0, 1.92, -0.25)
    lv2Group.add(roofSnow)

    // Lv.3 飞檐观雪阁 + 迷你三潭石灯
    const pavilion = new THREE.Group()
    pavilion.position.set(0, 2.55, -0.25)
    const pavBody = new THREE.Mesh(new THREE.CylinderGeometry(0.84, 0.9, 0.92, 6), cache.jiangnanWallMat)
    pavBody.position.y = 0.46
    pavilion.add(pavBody)
    const pavGlow = new THREE.Mesh(new THREE.CylinderGeometry(0.88, 0.88, 0.34, 6), lanternMat)
    pavGlow.position.y = 0.5
    pavilion.add(pavGlow)
    const pavRoof = new THREE.Mesh(createRegionalCurvedEaveRoof(0.1, 1.48, 0.78, 6, 0.18), cache.jiangnanTileMat)
    pavRoof.position.y = 0.92
    pavilion.add(pavRoof)
    const pavSnow = new THREE.Mesh(createRegionalCurvedEaveRoof(0.08, 1.24, 0.62, 6, 0.1), cache.snowMat)
    pavSnow.position.y = 1.06
    pavilion.add(pavSnow)
    lv3Group.add(pavilion)

    // 迷你三潭石灯（立于水榭前侧）
    const santan = new THREE.Group()
    santan.position.set(1.56, 0.22, 1.08)
    const stBase = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.42, 0.38, 6), cache.bluestoneMat)
    stBase.position.y = 0.19
    santan.add(stBase)
    const stSphere = new THREE.Mesh(new THREE.SphereGeometry(0.26, 10, 8), cache.bluestoneMat)
    stSphere.position.y = 0.64
    santan.add(stSphere)
    const stGlow = new THREE.Mesh(new THREE.SphereGeometry(0.275, 10, 8), lanternMat)
    stGlow.scale.set(1, 0.42, 1)
    stGlow.position.y = 0.64
    santan.add(stGlow)
    const stCap = new THREE.Mesh(createRegionalCurvedEaveRoof(0.06, 0.42, 0.28, 6, 0.08), cache.bluestoneMat)
    stCap.position.y = 0.88
    santan.add(stCap)
    const stGourd = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6), cache.bluestoneMat)
    stGourd.position.y = 1.22
    santan.add(stGourd)
    lv3Group.add(santan)

    enableShadows(lv1Group, true, true)
    enableShadows(lv2Group, true, true)
    enableShadows(lv3Group, true, true)
    return {
      lv1Group,
      lv2Group,
      lv3Group,
      lv1PeakOffset: 2.35,
      lv2PeakOffset: 3.15,
      lv3PeakOffset: 4.55,
      sways,
      rotors,
    }
  }

  // --- 陕晋黄河：Lv.1 黄河木筏棚 → Lv.2 挂红灯笼拱形黄土窑洞 → Lv.3 龙门金瓦阁 + 迷你旋转木水车 ---
  const plinth1 = new THREE.Mesh(createRoundedSolid(2.35, 2.15, 0.72, 0.24, 0.04), cache.loessRockMat)
  plinth1.position.y = -0.52
  lv1Group.add(plinth1)
  for (const sx of [-0.82, 0.82]) {
    for (const sz of [-0.7, 0.7]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.075, 1.38, 7), cache.waterwheelWoodMat)
      post.position.set(sx, 0.84, sz)
      lv1Group.add(post)
    }
  }
  const thatchRoof = new THREE.Mesh(createCurvedGableRoof(2.15, 1.85, 0.78, 0.28), cache.thatchMat)
  thatchRoof.position.set(0, 1.48, 0)
  lv1Group.add(thatchRoof)
  const lv1Lantern = createHangingRedLantern(cache, 0.9)
  lv1Lantern.position.set(0, 1.54, 0.82)
  lv1Group.add(lv1Lantern)

  // Lv.2 挂红灯笼拱形黄土窑洞
  const mound = new THREE.Mesh(createRoundedSolid(3.9, 3.2, 2.05, 0.55, 0.14), cache.loessStrataMat)
  mound.position.set(0, -0.35, -0.32)
  lv2Group.add(mound)
  const facade = new THREE.Mesh(createRoundedSolid(2.65, 0.42, 1.62, 0.14, 0.03), cache.yaodongWallMat)
  facade.position.set(0, 0.18, 1.12)
  lv2Group.add(facade)
  // 拱形窑洞暖光窗花门洞
  const archShape = new THREE.Shape()
  archShape.moveTo(-0.56, 0)
  archShape.lineTo(-0.56, 0.62)
  archShape.absarc(0, 0.62, 0.56, Math.PI, 0, true)
  archShape.lineTo(0.56, 0)
  archShape.closePath()
  const archWin = new THREE.Mesh(new THREE.ShapeGeometry(archShape, 12), cache.yaodongWindowMat)
  archWin.position.set(0, 0.24, 1.36)
  lv2Group.add(archWin)
  for (const dir of [-1, 1]) {
    const l = createHangingRedLantern(cache, 0.95)
    l.position.set(dir * 0.96, 1.52, 1.38)
    lv2Group.add(l)
    sways.push({
      obj: l,
      baseRotX: 0,
      baseRotY: 0,
      baseRotZ: 0,
      ampX: 0.06,
      ampY: 0,
      ampZ: 0.11,
      speed: 2.2 + (dir > 0 ? 0.35 : 0),
      phase: seed * TAU + dir,
    })
  }

  // Lv.3 龙门金瓦阁 + 迷你旋转木水车
  const longmen = new THREE.Group()
  longmen.position.set(0, 1.72, -0.32)
  const lmBase = new THREE.Mesh(createRoundedSolid(2.15, 1.85, 0.36, 0.14, 0.03), cache.loessRockMat)
  longmen.add(lmBase)
  for (const sx of [-0.76, 0.76]) {
    for (const sz of [-0.62, 0.62]) {
      const col = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.088, 1.32, 8), cache.vermilionMat)
      col.position.set(sx, 0.98, sz)
      longmen.add(col)
    }
  }
  const lmCore = new THREE.Mesh(createRoundedSolid(1.26, 1.02, 1.05, 0.1, 0.02), lanternMat)
  lmCore.position.set(0, 0.42, 0)
  longmen.add(lmCore)
  const lmRoof = new THREE.Mesh(createRegionalCurvedEaveRoof(0.22, 1.72, 0.88, 4, 0.22), cache.huangheGoldRoofMat)
  lmRoof.position.y = 1.6
  lmRoof.rotation.y = Math.PI * 0.25
  longmen.add(lmRoof)
  const lmFinial = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.48, 8), cache.tibetanGoldMat)
  lmFinial.position.y = 2.66
  longmen.add(lmFinial)
  lv3Group.add(longmen)

  // 迷你旋转木水车（置于窑洞侧畔，update() 零分配匀速转动）
  const wheelStand = new THREE.Group()
  wheelStand.position.set(2.18, 0.25, 0.65)
  for (const dx of [-0.26, 0.26]) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.07, 1.38, 6), cache.waterwheelWoodMat)
    leg.position.set(dx, 0.56, 0)
    wheelStand.add(leg)
  }
  const wheelRotor = new THREE.Group()
  wheelRotor.position.set(0, 0.92, 0)
  const rim = new THREE.Mesh(new THREE.TorusGeometry(0.84, 0.058, 7, 18), cache.waterwheelWoodMat)
  rim.rotation.y = Math.PI * 0.5
  wheelRotor.add(rim)
  for (let s = 0; s < 6; s += 1) {
    const a = (s / 6) * TAU
    const spoke = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 1.66, 5), cache.waterwheelWoodMat)
    spoke.rotation.x = a
    wheelRotor.add(spoke)
    const bucket = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.1, 0.14), cache.thatchMat)
    bucket.position.set(0, Math.cos(a) * 0.84, Math.sin(a) * 0.84)
    bucket.rotation.x = a
    wheelRotor.add(bucket)
  }
  wheelStand.add(wheelRotor)
  lv3Group.add(wheelStand)
  rotors.push({ obj: wheelRotor, axis: 'x', speed: -1.15 })

  enableShadows(lv1Group, true, true)
  enableShadows(lv2Group, true, true)
  enableShadows(lv3Group, true, true)
  return {
    lv1Group,
    lv2Group,
    lv3Group,
    lv1PeakOffset: 2.25,
    lv2PeakOffset: 2.6,
    lv3PeakOffset: 4.55,
    sways,
    rotors,
  }
}

// ============================================================================
// 主入口：构建单座 3D 岛屿或空沙洲完整动画句柄（支持全中国 6 大钓场差异化地域主题）
// ============================================================================

export function buildIslandGroup(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  options?: FisheryKey | BuildIslandOptions,
): AnimatedIslandHandle {
  const fisheryKey: FisheryKey =
    typeof options === 'string' ? options : options?.fisheryKey ?? 'xisha'
  const group = new THREE.Group()
  group.position.set(placement.x, 0, placement.z)

  // 仅西沙保留热带珊瑚礁；其余 5 座中国钓场铺设本地特色浅水岸石/蓝冰/枯荷/钙华
  if (fisheryKey === 'xisha') {
    group.add(buildSubmergedCoralGardens(placement, islands, mats))
  } else {
    group.add(buildRegionalShallowAccents(placement, islands, fisheryKey))
  }

  // 不可见拾取胶囊球（保持 visible = true 以便 Raycaster 稳定命中）
  const hitGeo = new THREE.CylinderGeometry(
    placement.radius * (placement.kind === 'pond' ? 1.15 : 1.05),
    placement.radius * (placement.kind === 'pond' ? 1.2 : 1.1),
    placement.kind === 'pond' ? 5.0 : 2.2,
    18,
  )
  const hitMat = new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0,
    depthWrite: false,
    colorWrite: false,
  })
  const hitMesh = new THREE.Mesh(hitGeo, hitMat)
  hitMesh.position.y = placement.kind === 'pond' ? 2.1 : 0.9
  hitMesh.userData = { islandId: placement.id, kind: placement.kind }
  group.add(hitMesh)

  if (placement.kind === 'slot') {
    const cay =
      fisheryKey === 'xisha'
        ? buildEmptySlotCay(placement, islands, mats)
        : buildRegionalEmptySlotCay(placement, islands, mats, fisheryKey)
    group.add(cay.group)
    const dockTip = new THREE.Vector3(placement.x, 0.25, placement.z + placement.radius * 0.9)
    const labelAnchor = new THREE.Vector3(placement.x, cay.peakY + 2.15, placement.z)

    return {
      id: placement.id,
      kind: 'slot',
      placement,
      group,
      hitMesh,
      dockTip,
      labelAnchor,
      update(time, _dt, opts) {
        cay.flagPivot.rotation.y = Math.sin(time * 3.8 + placement.seed * 8) * 0.26
        cay.flagPivot.rotation.z = Math.cos(time * 2.5 + placement.seed * 5) * 0.08
        const pulse = 0.5 + 0.5 * Math.sin(time * 2.4 + placement.seed * 6)
        const boost = opts.hovered || opts.selected ? 1 : 0
        cay.ringMat.opacity = 0.24 + pulse * 0.26 + boost * 0.34
        const sc = 1 + pulse * 0.06 + boost * 0.07
        cay.ringMesh.scale.set(sc, sc, 1)
      },
    }
  }

  // --- 非西沙 5 大中国钓场专属池塘岛屿（木栈道码头 + 本土植被 + Lv.1/2/3 地域建筑） ---
  if (fisheryKey !== 'xisha') {
    const facingAngle = (placement.seed - 0.5) * 1.15
    const centerY = sampleTerrainHeight(placement.x, placement.z, islands)
    const lanternMat = mats.lanternGlow.clone()
    const baseY = Math.max(0.82, centerY - 0.18)

    const built = buildRegionalBuildings(fisheryKey, mats, lanternMat, placement.seed)

    const lv1Pivot = new THREE.Group()
    lv1Pivot.position.set(0, baseY + 0.14, 0)
    lv1Pivot.rotation.y = facingAngle
    lv1Pivot.add(built.lv1Group)
    group.add(lv1Pivot)

    const lv2Pivot = new THREE.Group()
    lv2Pivot.position.set(0, baseY, 0)
    lv2Pivot.rotation.y = facingAngle
    lv2Pivot.visible = false
    lv2Pivot.add(built.lv2Group)
    built.lv3Group.visible = false
    lv2Pivot.add(built.lv3Group)
    group.add(lv2Pivot)

    // 保留与 dockTip 一致的木栈道码头供钓手站立抛竿
    const pier = buildCoastalPier(placement, islands, mats, lanternMat, facingAngle, 3.15)
    group.add(pier.group)

    // 本土特色植被（绝不出现热带椰子树！）
    const trees = buildRegionalTrees(placement, islands, facingAngle, fisheryKey)
    for (const node of trees.nodes) group.add(node)

    const groundAccents = buildRegionalGroundAccents(
      placement,
      islands,
      mats,
      lanternMat,
      facingAngle,
      fisheryKey,
    )
    groundAccents.lv2Group.visible = false
    groundAccents.lv3Group.visible = false
    group.add(groundAccents.baseGroup)
    group.add(groundAccents.lv2Group)
    group.add(groundAccents.lv3Group)

    const allSways: RegionalSwayNode[] = [...built.sways, ...trees.sways]
    const allRotors: RegionalRotorNode[] = built.rotors

    const haloMat = new THREE.MeshBasicMaterial({
      color: placement.accentColor || '#38bdf8',
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthWrite: false,
    })
    const haloRing = new THREE.Mesh(
      new THREE.RingGeometry(placement.radius + 0.45, placement.radius + 0.85, 48),
      haloMat,
    )
    haloRing.rotation.x = -Math.PI * 0.5
    haloRing.position.y = 0.08
    group.add(haloRing)

    const lv1LabelY = baseY + built.lv1PeakOffset + 0.95
    const lv2LabelY = baseY + built.lv2PeakOffset + 0.78
    const lv3LabelY = baseY + built.lv3PeakOffset + 0.72
    const labelAnchor = new THREE.Vector3(placement.x, lv1LabelY, placement.z)
    let currentAppliedLevel: 1 | 2 | 3 = 1
    let upgradeSpring = 1

    const applyRegionalLevel = (lvl: 1 | 2 | 3) => {
      const prev = currentAppliedLevel
      currentAppliedLevel = lvl
      const showLv2 = lvl >= 2
      lv1Pivot.visible = !showLv2
      lv2Pivot.visible = showLv2
      built.lv3Group.visible = lvl >= 3
      groundAccents.lv2Group.visible = lvl >= 2
      groundAccents.lv3Group.visible = lvl >= 3

      const visibleTreeCount = lvl === 1 ? 2 : lvl === 2 ? 3 : trees.nodes.length
      for (let i = 0; i < trees.nodes.length; i += 1) {
        trees.nodes[i].visible = i < visibleTreeCount
      }
      labelAnchor.y = lvl >= 3 ? lv3LabelY : showLv2 ? lv2LabelY : lv1LabelY
      if (lvl > prev) upgradeSpring = 0.05
    }

    return {
      id: placement.id,
      kind: 'pond',
      placement,
      group,
      hitMesh,
      dockTip: pier.dockTip,
      labelAnchor,
      update(time, dt, opts) {
        const targetLevel = opts.islandLevel ?? 1
        if (targetLevel !== currentAppliedLevel) {
          applyRegionalLevel(targetLevel)
        }
        const safeDt = Math.min(dt, 0.05)
        if (upgradeSpring < 1) {
          upgradeSpring = Math.min(1, upgradeSpring + safeDt * 3.0)
          const s = 1 + Math.sin(upgradeSpring * Math.PI) * 0.14 * (1 - upgradeSpring * 0.5)
          if (lv2Pivot.visible) lv2Pivot.scale.setScalar(0.35 + 0.65 * upgradeSpring * s)
        } else if (lv2Pivot.scale.x !== 1) {
          lv2Pivot.scale.setScalar(1)
        }

        for (let i = 0; i < allSways.length; i += 1) {
          const sw = allSways[i]
          if (!sw.obj.visible) continue
          const w = Math.sin(time * sw.speed + sw.phase)
          const w2 = Math.cos(time * sw.speed * 0.78 + sw.phase)
          sw.obj.rotation.x = sw.baseRotX + w * sw.ampX
          if (sw.ampY !== 0) sw.obj.rotation.y = sw.baseRotY + w2 * sw.ampY
          sw.obj.rotation.z = sw.baseRotZ + w2 * sw.ampZ
        }

        for (let i = 0; i < allRotors.length; i += 1) {
          const r = allRotors[i]
          if (!lv2Pivot.visible || !built.lv3Group.visible) continue
          const delta = r.speed * safeDt
          if (r.axis === 'x') r.obj.rotation.x += delta
          else if (r.axis === 'y') r.obj.rotation.y += delta
          else r.obj.rotation.z += delta
        }

        const glowTarget =
          Math.max(0.35, opts.lanternIntensity) + (opts.selected ? 0.55 : opts.hovered ? 0.3 : 0)
        lanternMat.emissiveIntensity = glowTarget
        for (let i = 0; i < pier.lanternLights.length; i += 1) {
          pier.lanternLights[i].intensity =
            Math.max(0.15, opts.lanternIntensity * 0.95) *
            (0.94 + 0.06 * Math.sin(time * 5.2 + placement.seed * 9))
        }

        const targetOpacity = opts.selected
          ? 0.58
          : opts.hovered
            ? 0.34
            : opts.hasLegendary
              ? 0.42
              : 0
        haloMat.opacity += (targetOpacity - haloMat.opacity) * Math.min(1, dt * 8)
        if (opts.hasLegendary && !opts.selected) {
          haloMat.color.set('#fbbf24')
        } else {
          haloMat.color.set(placement.accentColor || '#38bdf8')
        }
        const pulse = 1 + Math.sin(time * 2.4 + placement.seed * 5) * 0.025
        haloRing.scale.set(pulse, pulse, 1)
      },
    }
  }

  // --- 西沙原版热带池塘岛屿（100% 保留原有热带椰林、珊瑚礁、帐篷→渔港小屋→灯塔/风车/花架体系） ---
  const facingAngle = (placement.seed - 0.5) * 1.15
  const centerY = sampleTerrainHeight(placement.x, placement.z, islands)
  const lanternMat = mats.lanternGlow.clone()
  const baseY = Math.max(0.82, centerY - 0.18)

  // 1a. Lv.1 荒岛露营帐篷（初始清爽留白）
  const campPivot = new THREE.Group()
  campPivot.position.set(0, baseY + 0.16, 0)
  campPivot.rotation.y = facingAngle
  const campBuilt = buildStarterCampTent(mats, lanternMat, placement.archetype)
  campPivot.add(campBuilt.group)
  group.add(campPivot)

  // 1b. Lv.2/Lv.3 进阶建筑主体（默认隐藏，岛屿升至 Lv.2 自动显形）
  const buildingPivot = new THREE.Group()
  buildingPivot.position.set(0, baseY, 0)
  buildingPivot.rotation.y = facingAngle
  buildingPivot.visible = false
  group.add(buildingPivot)

  let windmillRotor: THREE.Group | null = null
  let craneBoom: THREE.Group | null = null
  let crateSwing: THREE.Group | null = null
  let lv3BuildingExtra: THREE.Group | null = null
  let peakOffset = 3.8

  if (placement.archetype === 'workshop') {
    const built = buildWorkshopStudio(mats, lanternMat)
    buildingPivot.add(built.group)
    windmillRotor = built.windmillRotor
    peakOffset = built.peakOffset
  } else if (placement.archetype === 'shipyard') {
    const built = buildShipyardBoathouse(mats, lanternMat)
    buildingPivot.add(built.group)
    craneBoom = built.craneBoom
    crateSwing = built.crateSwing
    peakOffset = built.peakOffset
  } else {
    const built = buildHarbourCottage(mats, lanternMat)
    buildingPivot.add(built.group)
    lv3BuildingExtra = built.lv3Group
    lv3BuildingExtra.visible = false
    peakOffset = built.peakOffset
  }

  // 2. 海岸木栈桥与暖光灯柱
  const pier = buildCoastalPier(placement, islands, mats, lanternMat, facingAngle, 3.15)
  group.add(pier.group)

  // 3. 5 棵曲干椰子树（Lv.1 仅显 2 棵舒展留白、Lv.2 显 3 棵、Lv.3 显满 5 棵）
  const palms: PalmRig[] = []
  const palmCount = 5
  for (let i = 0; i < palmCount; i += 1) {
    const span = TAU - 1.4
    const ang = facingAngle + 0.7 + ((i + 0.5) / palmCount) * span + (hashUnit(`${placement.id}:pa:${i}`) - 0.5) * 0.2
    const dist = placement.radius * (0.62 + hashUnit(`${placement.id}:pd:${i}`) * 0.18)
    const lx = Math.sin(ang) * dist
    const lz = Math.cos(ang) * dist
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (gy < 0.2) continue

    const h = 3.25 + hashUnit(`${placement.id}:ph:${i}`) * 1.35
    const lean = 0.75 + hashUnit(`${placement.id}:pl:${i}`) * 0.6
    const outwardAz = Math.atan2(lz, lx)
    const { group: palmGroup, rig } = buildPalmTree(mats, h, lean, outwardAz, placement.seed + i * 0.37)
    palmGroup.position.set(lx, gy, lz)
    palmGroup.visible = i < 2
    group.add(palmGroup)
    palms.push(rig)
  }

  // 4. 分层海岸卵石与花丛（Lv.1 仅卵石留白，Lv.2/3 逐级绽放）
  const gardens = buildIslandGardens(placement, islands, mats, facingAngle)
  gardens.lv2BushesGroup.visible = false
  gardens.lv3BushesGroup.visible = false
  group.add(gardens.rocksGroup)
  group.add(gardens.lv2BushesGroup)
  group.add(gardens.lv3BushesGroup)

  // 5. 选中 / 悬停 / 鱼王金光海面柔环
  const haloMat = new THREE.MeshBasicMaterial({
    color: placement.accentColor || '#38bdf8',
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    depthWrite: false,
  })
  const haloRing = new THREE.Mesh(new THREE.RingGeometry(placement.radius + 0.45, placement.radius + 0.85, 48), haloMat)
  haloRing.rotation.x = -Math.PI * 0.5
  haloRing.position.y = 0.08
  group.add(haloRing)

  const lv1LabelY = baseY + campBuilt.peakOffset + 1.0
  const lv2LabelY = baseY + peakOffset + 0.75
  const labelAnchor = new THREE.Vector3(placement.x, lv1LabelY, placement.z)
  let currentAppliedLevel: 1 | 2 | 3 = 1
  let upgradeSpring = 1

  const applyIslandLevel = (lvl: 1 | 2 | 3) => {
    const prev = currentAppliedLevel
    currentAppliedLevel = lvl
    const showBuilding = lvl >= 2
    campPivot.visible = !showBuilding
    buildingPivot.visible = showBuilding
    if (lv3BuildingExtra) lv3BuildingExtra.visible = lvl >= 3
    gardens.lv2BushesGroup.visible = lvl >= 2
    gardens.lv3BushesGroup.visible = lvl >= 3

    const visiblePalmCount = lvl === 1 ? 2 : lvl === 2 ? 3 : palms.length
    for (let i = 0; i < palms.length; i += 1) {
      palms[i].group.visible = i < visiblePalmCount
    }
    labelAnchor.y = showBuilding ? lv2LabelY : lv1LabelY
    if (lvl > prev) upgradeSpring = 0.05
  }

  return {
    id: placement.id,
    kind: 'pond',
    placement,
    group,
    hitMesh,
    dockTip: pier.dockTip,
    labelAnchor,
    update(time, dt, opts) {
      const targetLevel = opts.islandLevel ?? 1
      if (targetLevel !== currentAppliedLevel) {
        applyIslandLevel(targetLevel)
      }
      if (upgradeSpring < 1) {
        upgradeSpring = Math.min(1, upgradeSpring + Math.min(dt, 0.05) * 3.0)
        const s = 1 + Math.sin(upgradeSpring * Math.PI) * 0.14 * (1 - upgradeSpring * 0.5)
        if (buildingPivot.visible) buildingPivot.scale.setScalar(0.35 + 0.65 * upgradeSpring * s)
      } else if (buildingPivot.scale.x !== 1) {
        buildingPivot.scale.setScalar(1)
      }

      for (const p of palms) {
        if (!p.group.visible) continue
        p.crown.rotation.x = p.baseRotX + Math.sin(time * 1.15 + p.phase) * 0.055
        p.crown.rotation.z = p.baseRotZ + Math.cos(time * 0.92 + p.phase) * 0.05
        for (let i = 0; i < p.fronds.length; i += 1) {
          p.fronds[i].rotation.z = Math.sin(time * 2.1 + p.phase + i * 1.1) * 0.042
        }
      }

      if (windmillRotor && buildingPivot.visible) {
        const spinSpeed = 0.72 + (opts.hovered || opts.selected ? 0.32 : 0) + Math.min(0.4, opts.hookedCount * 0.08)
        windmillRotor.rotation.z -= spinSpeed * Math.min(dt, 0.05)
      }

      if (craneBoom && crateSwing && buildingPivot.visible) {
        craneBoom.rotation.y = Math.sin(time * 0.48 + placement.seed * 6) * 0.16
        crateSwing.rotation.x = Math.sin(time * 1.65 + placement.seed * 4) * 0.09
        crateSwing.rotation.z = Math.cos(time * 1.32 + placement.seed * 3) * 0.075
      }

      // 窗灯与码头暖灯随昼夜主题与状态呼吸
      const glowTarget = Math.max(0.35, opts.lanternIntensity) + (opts.selected ? 0.55 : opts.hovered ? 0.3 : 0)
      lanternMat.emissiveIntensity = glowTarget
      for (const light of pier.lanternLights) {
        light.intensity = Math.max(0.15, opts.lanternIntensity * 0.95) * (0.94 + 0.06 * Math.sin(time * 5.2 + placement.seed * 9))
      }

      // 选中 / 悬停 / 鱼王光环提示
      const targetOpacity = opts.selected ? 0.58 : opts.hovered ? 0.34 : opts.hasLegendary ? 0.42 : 0
      haloMat.opacity += (targetOpacity - haloMat.opacity) * Math.min(1, dt * 8)
      if (opts.hasLegendary && !opts.selected) {
        haloMat.color.set('#fbbf24')
      } else {
        haloMat.color.set(placement.accentColor || '#38bdf8')
      }
      const pulse = 1 + Math.sin(time * 2.4 + placement.seed * 5) * 0.025
      haloRing.scale.set(pulse, pulse, 1)
    },
  }
}
