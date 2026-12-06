/**
 * 灵池环礁 3D 岛屿建筑、曲干椰林、水下珊瑚礁花园与空沙洲建模模块
 * 灵感融合《Nowsome: The Atoll》× 吉卜力海岸小镇 × 《塞尔达：风之杖》：
 * - 所有建筑、栈桥立柱、椰树与礁石均精确贴合 sampleTerrainHeight 连续地形高度场，零悬空
 * - 零方盒子：圆角灰泥墙体、微翘曲线海岸屋檐、曲线变径椰树干、V 折垂弧椰叶与 InstancedMesh 珊瑚花园
 */
import * as THREE from 'three'
import { hashUnit, type IslandPlacement } from './atoll-layout'
import type { AtollMaterialLibrary } from './pbr-textures'
import { sampleTerrainHeight } from './ocean-terrain'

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
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.105, h, 8), mats.darkWood)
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
  const lampPost = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.07, 1.55, 7), mats.darkWood)
  lampPost.position.set(lampLoc.lx, deckY + 0.78, lampLoc.lz)
  lampPost.castShadow = true
  group.add(lampPost)

  const armLoc = toLocal(endDist - 0.24, lampSide - 0.22)
  const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.038, 0.48, 6), mats.darkWood)
  arm.rotation.z = Math.PI * 0.5
  arm.rotation.y = facingAngle
  arm.position.set(armLoc.lx, deckY + 1.48, armLoc.lz)
  group.add(arm)

  const globeLoc = toLocal(endDist - 0.24, lampSide - 0.38)
  const lanternCap = new THREE.Mesh(new THREE.ConeGeometry(0.17, 0.14, 6), mats.darkWood)
  lanternCap.position.set(globeLoc.lx, deckY + 1.37, globeLoc.lz)
  group.add(lanternCap)
  const lanternBulb = new THREE.Mesh(new THREE.OctahedronGeometry(0.115, 1), lanternMat)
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
// 主入口：构建单座 3D 岛屿或空沙洲完整动画句柄
// ============================================================================

export function buildIslandGroup(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
): AnimatedIslandHandle {
  const group = new THREE.Group()
  group.position.set(placement.x, 0, placement.z)

  // 所有岛屿与空沙洲周边浅海都铺设丰富的水下彩色珊瑚礁花园
  group.add(buildSubmergedCoralGardens(placement, islands, mats))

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
    const cay = buildEmptySlotCay(placement, islands, mats)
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

  // --- 正式池塘岛屿（支持 Lv.1 荒岛营地 → Lv.2 兴旺渔港小屋 → Lv.3 璀璨满级灵池岛 平滑演化） ---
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
