/**
 * BIU 小岛（BIU Island）小镇核心地标（kind: 'landmark'）与「🚧 装修中」施工岛屿（kind: 'construction'）3D 建模模块
 * 灵感融合 QQ 企鹅小镇 × 《Nowsome: The Atoll》 × 《动物森友会》：
 * - 4 座已开业 BIU 小镇地标：🏛️ BIU 市政厅、🧭 Agent 冒险者公会、🌾 乐高研发牧场、🏪 贝壳百货码头
 * - 4 座「🚧 装修中」未来地标：☕ 自动化咖啡馆、📮 漂流瓶邮局、🔭 记忆观星台、♨️ 小 Biu 温泉广场
 * - 全岛由可爱 Q 弹的 3D 珠光果冻小 Biu 居民与戴安全帽敲木锤的施工小 Biu 镇守
 * - 共享几何体与程序化 Canvas 贴图缓存，update() 严格零分配，60fps 丝滑稳定
 */
import * as THREE from 'three'
import {
  hashUnit,
  sampleTerrainHeight,
  type IslandPlacement,
  type TownLandmarkKey,
} from './atoll-layout.ts'
import type { AtollMaterialLibrary } from './pbr-textures.ts'
import {
  createBiuBlobCharacter,
  updateBiuBlobBlink,
  type BiuBlobRig,
} from './world-biu-blob.ts'
import type { AnimatedIslandHandle } from './world-islands.ts'

const TAU = Math.PI * 2
const UP_AXIS = new THREE.Vector3(0, 1, 0)

// ============================================================================
// 共享几何工具与程序化 PBR 纹理缓存（全岛复用，零冗余分配）
// ============================================================================

interface PalmRig {
  crown: THREE.Group
  fronds: THREE.Object3D[]
  phase: number
  baseRotX: number
  baseRotZ: number
}

interface TownBlobActor {
  rig: BiuBlobRig
  mode: 'stroll' | 'bounce' | 'builder'
  baseX: number
  baseY: number
  baseZ: number
  baseRotY: number
  phase: number
  speed: number
  strollRadius: number
}

interface SparkMote {
  mesh: THREE.Mesh
  originX: number
  originY: number
  originZ: number
  dirX: number
  dirZ: number
  phaseOffset: number
}

interface SteamPuff {
  mesh: THREE.Mesh
  baseX: number
  baseY: number
  baseZ: number
  phase: number
  driftX: number
  driftZ: number
}

interface FountainDrop {
  mesh: THREE.Mesh
  angle: number
  phase: number
}

interface SharedLandmarkCache {
  frondLong: THREE.BufferGeometry
  frondShort: THREE.BufferGeometry
  coconut: THREE.BufferGeometry
  reefBoulder: THREE.BufferGeometry
  coralPolyp: THREE.BufferGeometry
  crate: THREE.BufferGeometry
  coneBody: THREE.BufferGeometry
  coneStripe: THREE.BufferGeometry
  coneBase: THREE.BufferGeometry
  sparkOcta: THREE.BufferGeometry
  steamSphere: THREE.BufferGeometry
  fountainDrop: THREE.BufferGeometry
  plazaStoneMat: THREE.MeshStandardMaterial
  creamTrimMat: THREE.MeshStandardMaterial
  goldMat: THREE.MeshStandardMaterial
  copperMat: THREE.MeshStandardMaterial
  barnRedMat: THREE.MeshStandardMaterial
  mailboxRedMat: THREE.MeshStandardMaterial
  azureFlagMat: THREE.MeshStandardMaterial
  guildStripeBlueMat: THREE.MeshStandardMaterial
  hazardMat: THREE.MeshStandardMaterial
  blueprintMat: THREE.MeshStandardMaterial
  clockFaceMat: THREE.MeshStandardMaterial
  awningCoralMat: THREE.MeshStandardMaterial
  awningMintMat: THREE.MeshStandardMaterial
  awningSunnyMat: THREE.MeshStandardMaterial
  coneOrangeMat: THREE.MeshStandardMaterial
  coneWhiteMat: THREE.MeshStandardMaterial
  coneBaseMat: THREE.MeshStandardMaterial
  soilMat: THREE.MeshStandardMaterial
  cropGreenMat: THREE.MeshStandardMaterial
  cropLimeMat: THREE.MeshStandardMaterial
  cropGoldMat: THREE.MeshStandardMaterial
  waterPoolMat: THREE.MeshStandardMaterial
  fountainWaterMat: THREE.MeshStandardMaterial
  sparkGoldMat: THREE.MeshStandardMaterial
  sparkWoodMat: THREE.MeshStandardMaterial
  steamMat: THREE.MeshStandardMaterial
  coralMat: THREE.MeshStandardMaterial
  cautionGlowMat: THREE.MeshStandardMaterial
  stoneFoundationMat: THREE.MeshStandardMaterial
}

let sharedCache: SharedLandmarkCache | null = null

function enableShadows(obj: THREE.Object3D, cast = true, receive = true): void {
  obj.traverse((node) => {
    if (node instanceof THREE.Mesh) {
      node.castShadow = cast
      node.receiveShadow = receive
    }
  })
}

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

function createTaperedTubeGeometry(
  curve: THREE.CatmullRomCurve3,
  tubularSegs: number,
  radialSegs: number,
  rBottom: number,
  rTop: number,
  ringAmp = 0.055,
  ringCount = 12,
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

function createCurvedPalmFrondGeometry(length: number, maxWidth: number): THREE.BufferGeometry {
  const segs = 11
  const cols = 5
  const xs = [-1, -0.46, 0, 0.46, 1]
  const verts: number[] = []
  const uvs: number[] = []
  const indices: number[] = []

  for (let i = 0; i <= segs; i += 1) {
    const u = i / segs
    const z = u * length
    const yArch = Math.sin(u * Math.PI * 0.72) * length * 0.34 - Math.pow(u, 2.05) * length * 0.52
    const env =
      u < 0.1
        ? 0.14 + (u / 0.1) * 0.55
        : Math.sin(Math.pow(Math.max(0, (u - 0.04) / 0.96), 0.74) * Math.PI)
    const notch =
      u > 0.12 && u < 0.94 ? 1 - 0.18 * Math.pow(Math.abs(Math.sin(u * 10 * Math.PI)), 3) : 1
    const halfW = Math.max(0.014, maxWidth * 0.5 * env * notch)

    for (let c = 0; c < cols; c += 1) {
      const s = xs[c]
      const x = s * halfW
      const vDrop = -Math.pow(Math.abs(s), 1.35) * halfW * 0.48 + (c === 2 ? 0.02 : 0)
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

function createRoundedSolid(
  w: number,
  d: number,
  h: number,
  radius: number,
  bevel = 0.04,
): THREE.BufferGeometry {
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
    curveSegments: 5,
  })
  geo.rotateX(-Math.PI * 0.5)
  geo.translate(0, bevel, 0)
  geo.computeVertexNormals()
  return geo
}

function createCurvedGableRoof(
  width: number,
  length: number,
  height: number,
  overhang = 0.32,
): THREE.BufferGeometry {
  const halfSpan = width * 0.5 + overhang
  const thick = 0.14
  const steps = 5
  const shape = new THREE.Shape()
  shape.moveTo(-halfSpan, 0)
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps
    shape.lineTo(-halfSpan * (1 - t), height * Math.pow(t, 1.38))
  }
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps
    shape.lineTo(halfSpan * t, height * Math.pow(1 - t, 1.38))
  }
  shape.lineTo(halfSpan, -thick)
  shape.lineTo(0, height - thick * 1.2)
  shape.lineTo(-halfSpan, -thick)
  shape.closePath()

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: length + overhang * 1.35,
    bevelEnabled: true,
    bevelThickness: 0.03,
    bevelSize: 0.03,
    bevelSegments: 2,
  })
  geo.translate(0, 0, -(length + overhang * 1.35) * 0.5)
  geo.computeVertexNormals()
  return geo
}

function createOrganicBlobGeometry(
  radius: number,
  seed: number,
  squashY = 0.7,
  amp = 0.16,
): THREE.BufferGeometry {
  const geo = new THREE.IcosahedronGeometry(radius, 1)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  const p = new THREE.Vector3()
  const dir = new THREE.Vector3()
  for (let i = 0; i < pos.count; i += 1) {
    p.fromBufferAttribute(pos, i)
    dir.copy(p).normalize()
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

function createStrutBetween(
  a: THREE.Vector3,
  b: THREE.Vector3,
  radius: number,
  mat: THREE.Material,
  radialSegs = 6,
): THREE.Mesh {
  const diff = new THREE.Vector3().subVectors(b, a)
  const len = Math.max(0.01, diff.length())
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, len, radialSegs), mat)
  mesh.position.addVectors(a, b).multiplyScalar(0.5)
  mesh.quaternion.setFromUnitVectors(UP_AXIS, diff.normalize())
  mesh.castShadow = true
  mesh.receiveShadow = true
  return mesh
}

function createProceduralCanvasTexture(
  w: number,
  h: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null
  try {
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    draw(ctx, w, h)
    const tex = new THREE.CanvasTexture(canvas)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.wrapS = THREE.RepeatWrapping
    tex.wrapT = THREE.RepeatWrapping
    tex.anisotropy = 4
    tex.needsUpdate = true
    return tex
  } catch {
    return null
  }
}

function bakeHazardStripeTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(128, 64, (ctx, w, h) => {
    ctx.fillStyle = '#facc15'
    ctx.fillRect(0, 0, w, h)
    ctx.fillStyle = '#18181b'
    const stripeW = 22
    for (let x = -h; x < w + h; x += stripeW * 2) {
      ctx.beginPath()
      ctx.moveTo(x, h)
      ctx.lineTo(x + stripeW, h)
      ctx.lineTo(x + stripeW + h * 0.72, 0)
      ctx.lineTo(x + h * 0.72, 0)
      ctx.closePath()
      ctx.fill()
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.22)'
    ctx.lineWidth = 3
    ctx.strokeRect(2, 2, w - 4, h - 4)
  })
}

function bakeBlueprintTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(128, 96, (ctx, w, h) => {
    ctx.fillStyle = '#0ea5e9'
    ctx.fillRect(0, 0, w, h)

    // 柔和青蓝图纸网格
    ctx.strokeStyle = 'rgba(224, 242, 254, 0.36)'
    ctx.lineWidth = 1
    for (let x = 8; x < w; x += 12) {
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, h)
      ctx.stroke()
    }
    for (let y = 8; y < h; y += 12) {
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(w, y)
      ctx.stroke()
    }

    // 亮白建筑草图与标尺边框
    ctx.strokeStyle = '#f0f9ff'
    ctx.lineWidth = 2.2
    ctx.strokeRect(7, 7, w - 14, h - 14)

    // 居中圆顶小屋线稿
    ctx.beginPath()
    ctx.moveTo(28, 72)
    ctx.lineTo(28, 44)
    ctx.lineTo(64, 22)
    ctx.lineTo(100, 44)
    ctx.lineTo(100, 72)
    ctx.closePath()
    ctx.stroke()

    ctx.beginPath()
    ctx.arc(64, 54, 10, 0, TAU)
    ctx.stroke()
  })
}

function bakeClockFaceTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(128, 128, (ctx, w, h) => {
    const cx = w * 0.5
    const cy = h * 0.5
    ctx.fillStyle = '#fff9e6'
    ctx.fillRect(0, 0, w, h)

    ctx.strokeStyle = '#d97706'
    ctx.lineWidth = 8
    ctx.beginPath()
    ctx.arc(cx, cy, 56, 0, TAU)
    ctx.stroke()

    // 12 刻度
    ctx.strokeStyle = '#3b2b1a'
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * TAU
      const r0 = i % 3 === 0 ? 38 : 43
      ctx.lineWidth = i % 3 === 0 ? 4 : 2.2
      ctx.beginPath()
      ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0)
      ctx.lineTo(cx + Math.cos(a) * 50, cy + Math.sin(a) * 50)
      ctx.stroke()
    }

    // 指针（10:10 经典优雅微笑角度）
    ctx.lineCap = 'round'
    ctx.strokeStyle = '#1e293b'
    ctx.lineWidth = 5
    ctx.beginPath()
    ctx.moveTo(cx, cy)
    ctx.lineTo(cx - 22, cy - 16)
    ctx.stroke()

    ctx.lineWidth = 3.5
    ctx.beginPath()
    ctx.moveTo(cx, cy)
    ctx.lineTo(cx + 28, cy - 22)
    ctx.stroke()

    ctx.fillStyle = '#f59e0b'
    ctx.beginPath()
    ctx.arc(cx, cy, 5.5, 0, TAU)
    ctx.fill()
  })
}

function bakeStripedAwningTexture(stripeHex: string): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(128, 64, (ctx, w, h) => {
    const bands = 8
    const bw = w / bands
    for (let i = 0; i < bands; i += 1) {
      ctx.fillStyle = i % 2 === 0 ? stripeHex : '#fffcf5'
      ctx.fillRect(i * bw, 0, bw + 0.5, h)
    }
    ctx.fillStyle = 'rgba(0,0,0,0.08)'
    ctx.fillRect(0, h - 8, w, 8)
  })
}

function getSharedCache(): SharedLandmarkCache {
  if (sharedCache) return sharedCache

  const frondLong = createCurvedPalmFrondGeometry(2.25, 0.74)
  const frondShort = createCurvedPalmFrondGeometry(1.55, 0.52)
  const coconut = new THREE.SphereGeometry(0.12, 8, 6)
  coconut.scale(0.95, 1.18, 0.95)
  const reefBoulder = createOrganicBlobGeometry(0.42, 0.42, 0.56, 0.2)

  // 合并一簇轻量珊瑚息肉几何体（InstancedMesh 仅需 1 次 draw call）
  const coralParts: THREE.BufferGeometry[] = []
  const polypOffsets: Array<[number, number, number]> = [
    [0, 0, 0.22],
    [0.19, 0.08, 0.16],
    [-0.17, 0.12, 0.17],
    [0.04, -0.17, 0.14],
  ]
  for (const [ox, oz, r] of polypOffsets) {
    const g = createOrganicBlobGeometry(r, ox * 5 + oz * 3, 0.82, 0.18)
    g.translate(ox, r * 0.46, oz)
    coralParts.push(g)
  }
  const coralPolyp = mergeGeometries(coralParts)

  const crate = createRoundedSolid(0.48, 0.48, 0.44, 0.05, 0.015)
  const coneBody = new THREE.ConeGeometry(0.19, 0.54, 10)
  coneBody.translate(0, 0.29, 0)
  const coneStripe = new THREE.CylinderGeometry(0.088, 0.128, 0.12, 10)
  coneStripe.translate(0, 0.30, 0)
  const coneBase = createRoundedSolid(0.44, 0.44, 0.06, 0.06, 0.01)

  const sparkOcta = new THREE.OctahedronGeometry(0.068, 0)
  const steamSphere = new THREE.SphereGeometry(0.24, 9, 7)
  const fountainDrop = new THREE.SphereGeometry(0.072, 7, 6)

  const hazardTex = bakeHazardStripeTexture()
  const blueprintTex = bakeBlueprintTexture()
  const clockTex = bakeClockFaceTexture()
  const coralStripeTex = bakeStripedAwningTexture('#fb7185')
  const mintStripeTex = bakeStripedAwningTexture('#2dd4bf')
  const sunnyStripeTex = bakeStripedAwningTexture('#fbbf24')

  sharedCache = {
    frondLong,
    frondShort,
    coconut,
    reefBoulder,
    coralPolyp,
    crate,
    coneBody,
    coneStripe,
    coneBase,
    sparkOcta,
    steamSphere,
    fountainDrop,
    plazaStoneMat: new THREE.MeshStandardMaterial({
      color: '#e6ded0',
      roughness: 0.86,
      metalness: 0.04,
    }),
    creamTrimMat: new THREE.MeshStandardMaterial({
      color: '#fff8eb',
      roughness: 0.72,
      metalness: 0.03,
    }),
    goldMat: new THREE.MeshStandardMaterial({
      color: '#fbbf24',
      emissive: '#b45309',
      emissiveIntensity: 0.18,
      roughness: 0.28,
      metalness: 0.72,
    }),
    copperMat: new THREE.MeshStandardMaterial({
      color: '#d97745',
      emissive: '#7c2d12',
      emissiveIntensity: 0.12,
      roughness: 0.30,
      metalness: 0.74,
    }),
    barnRedMat: new THREE.MeshStandardMaterial({
      color: '#c94a38',
      roughness: 0.74,
      metalness: 0.04,
    }),
    mailboxRedMat: new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#991b1b',
      emissiveIntensity: 0.12,
      roughness: 0.36,
      metalness: 0.18,
    }),
    azureFlagMat: new THREE.MeshStandardMaterial({
      color: '#38bdf8',
      emissive: '#0284c7',
      emissiveIntensity: 0.28,
      roughness: 0.45,
      side: THREE.DoubleSide,
    }),
    guildStripeBlueMat: new THREE.MeshStandardMaterial({
      color: '#2563eb',
      roughness: 0.62,
      metalness: 0.05,
    }),
    hazardMat: new THREE.MeshStandardMaterial({
      color: hazardTex ? '#ffffff' : '#facc15',
      map: hazardTex ?? undefined,
      roughness: 0.52,
      metalness: 0.05,
    }),
    blueprintMat: new THREE.MeshStandardMaterial({
      color: blueprintTex ? '#ffffff' : '#0ea5e9',
      map: blueprintTex ?? undefined,
      emissive: '#38bdf8',
      emissiveIntensity: 0.38,
      roughness: 0.42,
      metalness: 0.04,
    }),
    clockFaceMat: new THREE.MeshStandardMaterial({
      color: clockTex ? '#ffffff' : '#fff9e6',
      map: clockTex ?? undefined,
      emissive: '#fef3c7',
      emissiveIntensity: 0.26,
      roughness: 0.42,
    }),
    awningCoralMat: new THREE.MeshStandardMaterial({
      color: coralStripeTex ? '#ffffff' : '#fb7185',
      map: coralStripeTex ?? undefined,
      roughness: 0.62,
      side: THREE.DoubleSide,
    }),
    awningMintMat: new THREE.MeshStandardMaterial({
      color: mintStripeTex ? '#ffffff' : '#2dd4bf',
      map: mintStripeTex ?? undefined,
      roughness: 0.62,
      side: THREE.DoubleSide,
    }),
    awningSunnyMat: new THREE.MeshStandardMaterial({
      color: sunnyStripeTex ? '#ffffff' : '#fbbf24',
      map: sunnyStripeTex ?? undefined,
      roughness: 0.62,
      side: THREE.DoubleSide,
    }),
    coneOrangeMat: new THREE.MeshStandardMaterial({
      color: '#f97316',
      emissive: '#ea580c',
      emissiveIntensity: 0.22,
      roughness: 0.42,
    }),
    coneWhiteMat: new THREE.MeshStandardMaterial({
      color: '#f8fafc',
      emissive: '#e2e8f0',
      emissiveIntensity: 0.16,
      roughness: 0.35,
    }),
    coneBaseMat: new THREE.MeshStandardMaterial({
      color: '#334155',
      roughness: 0.85,
    }),
    soilMat: new THREE.MeshStandardMaterial({
      color: '#5c3c24',
      roughness: 0.94,
    }),
    cropGreenMat: new THREE.MeshStandardMaterial({
      color: '#22c55e',
      emissive: '#15803d',
      emissiveIntensity: 0.12,
      roughness: 0.62,
    }),
    cropLimeMat: new THREE.MeshStandardMaterial({
      color: '#84cc16',
      emissive: '#4d7c0f',
      emissiveIntensity: 0.12,
      roughness: 0.62,
    }),
    cropGoldMat: new THREE.MeshStandardMaterial({
      color: '#facc15',
      emissive: '#ca8a04',
      emissiveIntensity: 0.15,
      roughness: 0.56,
    }),
    waterPoolMat: new THREE.MeshStandardMaterial({
      color: '#2dd4bf',
      emissive: '#14b8a6',
      emissiveIntensity: 0.45,
      roughness: 0.12,
      metalness: 0.12,
      transparent: true,
      opacity: 0.88,
    }),
    fountainWaterMat: new THREE.MeshStandardMaterial({
      color: '#67e8f9',
      emissive: '#22d3ee',
      emissiveIntensity: 0.42,
      roughness: 0.14,
      transparent: true,
      opacity: 0.86,
    }),
    sparkGoldMat: new THREE.MeshStandardMaterial({
      color: '#fde047',
      emissive: '#f59e0b',
      emissiveIntensity: 0.95,
      roughness: 0.22,
    }),
    sparkWoodMat: new THREE.MeshStandardMaterial({
      color: '#fed7aa',
      emissive: '#fb923c',
      emissiveIntensity: 0.72,
      roughness: 0.35,
    }),
    steamMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#e0f2fe',
      emissiveIntensity: 0.22,
      roughness: 0.9,
      transparent: true,
      opacity: 0.46,
      depthWrite: false,
    }),
    coralMat: new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.52,
      metalness: 0.04,
    }),
    cautionGlowMat: new THREE.MeshStandardMaterial({
      color: '#fde047',
      emissive: '#f59e0b',
      emissiveIntensity: 1.4,
      roughness: 0.2,
    }),
    stoneFoundationMat: new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      roughness: 0.88,
      metalness: 0.04,
    }),
  }

  return sharedCache
}

// ============================================================================
// 1. 共享海岛基底组件：轻量珊瑚群、曲干椰林、南岸停泊点
// ============================================================================

function buildTownCoralEdge(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
): THREE.Group {
  const group = new THREE.Group()
  const targetCount = 16
  const palette = [
    new THREE.Color('#ff5e8e'),
    new THREE.Color('#ffb703'),
    new THREE.Color('#22d3ee'),
    new THREE.Color('#a855f7'),
    new THREE.Color('#fb7185'),
  ]

  const boulderMatrices: THREE.Matrix4[] = []
  const polypEntries: Array<{ m: THREE.Matrix4; c: THREE.Color }> = []
  const dummy = new THREE.Object3D()

  for (let i = 0; i < targetCount * 2 && boulderMatrices.length < targetCount; i += 1) {
    const ang = hashUnit(`${placement.id}:tcrA:${i}`, 13) * TAU
    const frac = 0.16 + hashUnit(`${placement.id}:tcrR:${i}`, 19) * 0.78
    const dist = THREE.MathUtils.lerp(placement.radius + 0.38, placement.shoalRadius - 0.35, frac)
    const lx = Math.cos(ang) * dist
    const lz = Math.sin(ang) * dist
    const y = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (y < -1.42 || y > -0.15) continue

    const sc = 0.65 + hashUnit(`${placement.id}:tcrS:${i}`, 29) * 0.72
    const rotY = hashUnit(`${placement.id}:tcrY:${i}`, 31) * TAU

    dummy.position.set(lx, y - 0.08, lz)
    dummy.rotation.set(0, rotY, 0)
    dummy.scale.set(sc * 0.94, sc * 0.64, sc * 0.86)
    dummy.updateMatrix()
    boulderMatrices.push(dummy.matrix.clone())

    dummy.position.set(lx, y + 0.05, lz)
    dummy.scale.setScalar(sc * 1.28)
    dummy.updateMatrix()
    const col = palette[Math.floor(hashUnit(`${placement.id}:tcrC:${i}`, 37) * palette.length)]
    polypEntries.push({ m: dummy.matrix.clone(), c: col })
  }

  if (boulderMatrices.length > 0) {
    const boulders = new THREE.InstancedMesh(cache.reefBoulder, mats.coralRock, boulderMatrices.length)
    boulderMatrices.forEach((m, idx) => boulders.setMatrixAt(idx, m))
    boulders.receiveShadow = true
    group.add(boulders)
  }

  if (polypEntries.length > 0) {
    const polyps = new THREE.InstancedMesh(cache.coralPolyp, cache.coralMat, polypEntries.length)
    polypEntries.forEach((entry, idx) => {
      polyps.setMatrixAt(idx, entry.m)
      polyps.setColorAt(idx, entry.c)
    })
    if (polyps.instanceColor) polyps.instanceColor.needsUpdate = true
    polyps.receiveShadow = true
    group.add(polyps)
  }

  return group
}

function buildCurvedPalm(
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
  height: number,
  leanDist: number,
  leanAngle: number,
  seed: number,
): { group: THREE.Group; rig: PalmRig } {
  const group = new THREE.Group()
  const dx = Math.cos(leanAngle)
  const dz = Math.sin(leanAngle)

  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.85, 0),
    new THREE.Vector3(dx * leanDist * 0.28, height * 0.34, dz * leanDist * 0.28),
    new THREE.Vector3(dx * leanDist * 0.74, height * 0.74, dz * leanDist * 0.74),
    new THREE.Vector3(dx * leanDist, height, dz * leanDist),
  ])
  const trunkGeo = createTaperedTubeGeometry(curve, 11, 7, 0.22, 0.09, 0.055, 11)
  const trunk = new THREE.Mesh(trunkGeo, mats.palmBark)
  trunk.castShadow = true
  trunk.receiveShadow = true
  group.add(trunk)

  const crown = new THREE.Group()
  crown.position.copy(curve.getPointAt(1))
  crown.rotation.set(dz * 0.16, seed * TAU, -dx * 0.16)
  group.add(crown)

  for (let i = 0; i < 3; i += 1) {
    const a = (i / 3) * TAU + seed * 3
    const coco = new THREE.Mesh(cache.coconut, mats.darkWood)
    coco.position.set(Math.cos(a) * 0.13, -0.13, Math.sin(a) * 0.13)
    coco.castShadow = true
    crown.add(coco)
  }

  mats.palmFrond.side = THREE.DoubleSide
  mats.palmFrond.shadowSide = THREE.DoubleSide

  const fronds: THREE.Object3D[] = []
  const lowerCount = 5
  for (let i = 0; i < lowerCount; i += 1) {
    const pivot = new THREE.Group()
    pivot.rotation.y = (i / lowerCount) * TAU + (hashUnit(`tfl:${seed}:${i}`) - 0.5) * 0.2
    pivot.rotation.x = 0.07 + hashUnit(`tfp:${seed}:${i}`) * 0.12
    const mesh = new THREE.Mesh(cache.frondLong, mats.palmFrond)
    mesh.scale.setScalar(0.88 + hashUnit(`tfs:${seed}:${i}`) * 0.2)
    mesh.castShadow = true
    mesh.receiveShadow = true
    pivot.add(mesh)
    crown.add(pivot)
    fronds.push(pivot)
  }

  for (let i = 0; i < 2; i += 1) {
    const pivot = new THREE.Group()
    pivot.rotation.y = ((i + 0.5) / 2) * TAU + seed * 2.2
    pivot.rotation.x = -0.34 - i * 0.08
    const mesh = new THREE.Mesh(cache.frondShort, mats.palmFrond)
    mesh.castShadow = true
    mesh.receiveShadow = true
    pivot.add(mesh)
    crown.add(pivot)
    fronds.push(pivot)
  }

  return {
    group,
    rig: {
      crown,
      fronds,
      phase: seed * TAU * 2,
      baseRotX: crown.rotation.x,
      baseRotZ: crown.rotation.z,
    },
  }
}

function buildFramingPalms(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
): { group: THREE.Group; palms: PalmRig[] } {
  const group = new THREE.Group()
  const palms: PalmRig[] = []

  // 背侧与左右两翼 2~3 棵椰树，留出南向正面广场/施工入口完整视野
  const candidateAngles =
    placement.kind === 'landmark'
      ? [-2.55, 2.52, -1.62]
      : [-2.48, 2.38]

  for (let i = 0; i < candidateAngles.length; i += 1) {
    const ang = candidateAngles[i] + (hashUnit(`${placement.id}:tpa:${i}`) - 0.5) * 0.22
    const dist = placement.radius * (0.68 + hashUnit(`${placement.id}:tpd:${i}`) * 0.14)
    const lx = Math.sin(ang) * dist
    const lz = Math.cos(ang) * dist
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (gy < 0.14) continue

    const h = 3.15 + hashUnit(`${placement.id}:tph:${i}`) * 1.1
    const lean = 0.72 + hashUnit(`${placement.id}:tpl:${i}`) * 0.48
    const outwardAz = Math.atan2(lz, lx)
    const built = buildCurvedPalm(mats, cache, h, lean, outwardAz, placement.seed + i * 0.41)
    built.group.position.set(lx, gy, lz)
    group.add(built.group)
    palms.push(built.rig)
  }

  return { group, palms }
}

function computeSouthernDockTip(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
): THREE.Vector3 {
  let along = placement.radius * 0.9
  for (let step = 0; step < 12; step += 1) {
    if (sampleTerrainHeight(placement.x, placement.z + along, islands) <= -0.25) break
    along += 0.28
  }
  return new THREE.Vector3(placement.x, 0.36, placement.z + along)
}

/** 轻量南向海岸木栈桥（供公会与百货码头直接停靠小艇） */
function buildSouthernJetty(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  startZ: number,
  targetLen: number,
  width = 1.44,
): { group: THREE.Group; dockTip: THREE.Vector3 } {
  const group = new THREE.Group()
  const deckY = 0.56
  let endZ = startZ + targetLen
  for (let step = 0; step < 10; step += 1) {
    if (sampleTerrainHeight(placement.x, placement.z + endZ, islands) <= -0.35) break
    endZ += 0.25
  }
  const actualLen = endZ - startZ
  const plankCount = Math.max(6, Math.round(actualLen / 0.36))
  const plankGeo = createRoundedSolid(width, 0.28, 0.08, 0.04, 0.014)

  for (let i = 0; i < plankCount; i += 1) {
    const z = startZ + ((i + 0.5) / plankCount) * actualLen
    const plank = new THREE.Mesh(plankGeo, i % 3 === 0 ? mats.darkWood : mats.wood)
    plank.position.set(0, deckY, z)
    plank.castShadow = true
    plank.receiveShadow = true
    group.add(plank)
  }

  const beamGeo = new THREE.CylinderGeometry(0.06, 0.06, actualLen, 6)
  beamGeo.rotateX(Math.PI * 0.5)
  for (const side of [-width * 0.38, width * 0.38]) {
    const beam = new THREE.Mesh(beamGeo, mats.darkWood)
    beam.position.set(side, deckY - 0.05, (startZ + endZ) * 0.5)
    beam.castShadow = true
    group.add(beam)
  }

  const pilingStops = 3
  for (let i = 0; i < pilingStops; i += 1) {
    const z = THREE.MathUtils.lerp(startZ + 0.25, endZ - 0.2, i / (pilingStops - 1))
    for (const side of [-width * 0.42, width * 0.42]) {
      const gy = sampleTerrainHeight(placement.x + side, placement.z + z, islands)
      const topY = i === pilingStops - 1 ? deckY + 0.42 : deckY + 0.14
      const bottomY = Math.min(gy - 0.45, deckY - 0.85)
      const h = topY - bottomY
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.098, h, 7), mats.darkWood)
      post.position.set(side, bottomY + h * 0.5, z)
      post.castShadow = true
      post.receiveShadow = true
      group.add(post)
    }
  }

  const rope = new THREE.Mesh(new THREE.TorusGeometry(0.13, 0.036, 6, 12), mats.sailCloth)
  rope.rotation.x = Math.PI * 0.5
  rope.position.set(-width * 0.32, deckY + 0.1, endZ - 0.42)
  group.add(rope)

  return {
    group,
    dockTip: new THREE.Vector3(placement.x, deckY + 0.08, placement.z + endZ + 0.14),
  }
}

// ============================================================================
// 2. 4 座已开业 BIU 小镇核心地标（kind: 'landmark'）
// ============================================================================

interface DistrictBuildResult {
  group: THREE.Group
  peakOffset: number
  dockTip: THREE.Vector3
  blobs: TownBlobActor[]
  windmillRotor?: THREE.Group
  beaconRotor?: THREE.Group
  flagPivot?: THREE.Group
  fountainDrops?: FountainDrop[]
  cropMounds?: THREE.Object3D[]
  lanternSwings?: THREE.Object3D[]
  sparkMotes?: SparkMote[]
  steamPuffs?: SteamPuff[]
  cautionLights?: THREE.Mesh[]
  pointLight?: THREE.PointLight
}

/** 2a. 🏛️ BIU 市政厅 · 知识图书馆（'hall'） */
function buildTownHallLandmark(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
  lanternMat: THREE.MeshStandardMaterial,
  baseY: number,
): DistrictBuildResult {
  const group = new THREE.Group()
  group.position.y = baseY

  // 圆形地中海石材广场基座（深埋地形零悬空）
  const plinthLower = new THREE.Mesh(
    new THREE.CylinderGeometry(3.65, 3.92, 1.48, 24),
    cache.plazaStoneMat,
  )
  plinthLower.position.y = -0.62
  group.add(plinthLower)

  const plinthTop = new THREE.Mesh(
    new THREE.CylinderGeometry(3.38, 3.48, 0.16, 24),
    cache.creamTrimMat,
  )
  plinthTop.position.y = 0.16
  group.add(plinthTop)

  // 中央奶油灰泥主厅 + 东西双翼图书馆
  const mainBody = new THREE.Mesh(createRoundedSolid(2.75, 2.1, 1.88, 0.24, 0.05), mats.stucco)
  mainBody.position.set(0, 0.22, -0.58)
  group.add(mainBody)

  for (const dir of [-1, 1]) {
    const wing = new THREE.Mesh(createRoundedSolid(1.18, 1.62, 1.38, 0.18, 0.04), mats.stucco)
    wing.position.set(dir * 1.62, 0.22, -0.68)
    group.add(wing)

    const wingRoof = new THREE.Mesh(
      createRoundedSolid(1.36, 1.82, 0.18, 0.14, 0.03),
      mats.terracottaRoof,
    )
    wingRoof.position.set(dir * 1.62, 1.56, -0.68)
    group.add(wingRoof)

    // 侧翼拱形暖光窗
    const win = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.62), lanternMat)
    win.position.set(dir * 1.62, 0.95, 0.15)
    group.add(win)
  }

  // 顶部檐口线脚
  const cornice = new THREE.Mesh(createRoundedSolid(2.94, 2.28, 0.16, 0.2, 0.03), cache.creamTrimMat)
  cornice.position.set(0, 2.04, -0.58)
  group.add(cornice)

  // 赤陶穹顶亭（Domed Cupola）+ 金色顶饰球
  const drum = new THREE.Mesh(new THREE.CylinderGeometry(0.86, 0.94, 0.42, 16), cache.creamTrimMat)
  drum.position.set(0, 2.38, -0.58)
  group.add(drum)

  const domePts = [
    new THREE.Vector2(0.94, 0),
    new THREE.Vector2(0.88, 0.28),
    new THREE.Vector2(0.68, 0.66),
    new THREE.Vector2(0.32, 0.92),
    new THREE.Vector2(0.01, 1.02),
  ]
  const dome = new THREE.Mesh(new THREE.LatheGeometry(domePts, 16), mats.terracottaRoof)
  dome.position.set(0, 2.58, -0.58)
  group.add(dome)

  const cupolaFinial = new THREE.Mesh(new THREE.SphereGeometry(0.13, 10, 8), cache.goldMat)
  cupolaFinial.position.set(0, 3.66, -0.58)
  group.add(cupolaFinial)

  // 纤细市政钟楼（带金色双面时钟表盘 + 四面发光灯笼钟窗）
  const towerX = 1.28
  const towerZ = -1.28
  const clockTower = new THREE.Mesh(createRoundedSolid(0.92, 0.92, 3.45, 0.14, 0.03), mats.stucco)
  clockTower.position.set(towerX, 0.22, towerZ)
  group.add(clockTower)

  const belfryTrim = new THREE.Mesh(
    createRoundedSolid(1.06, 1.06, 0.14, 0.12, 0.02),
    cache.creamTrimMat,
  )
  belfryTrim.position.set(towerX, 3.62, towerZ)
  group.add(belfryTrim)

  const belfrySpire = new THREE.Mesh(new THREE.ConeGeometry(0.76, 0.98, 4), mats.terracottaRoof)
  belfrySpire.rotation.y = Math.PI * 0.25
  belfrySpire.position.set(towerX, 4.22, towerZ)
  group.add(belfrySpire)

  const spireOrb = new THREE.Mesh(new THREE.SphereGeometry(0.1, 8, 6), cache.goldMat)
  spireOrb.position.set(towerX, 4.74, towerZ)
  group.add(spireOrb)

  // 金色大表盘（南向主视角 + 北向背面）
  const clockRingGeo = new THREE.TorusGeometry(0.31, 0.04, 8, 18)
  const clockDialGeo = new THREE.CircleGeometry(0.29, 18)
  for (const dir of [1, -1]) {
    const rim = new THREE.Mesh(clockRingGeo, cache.goldMat)
    rim.position.set(towerX, 2.95, towerZ + dir * 0.48)
    group.add(rim)
    const dial = new THREE.Mesh(clockDialGeo, cache.clockFaceMat)
    dial.position.set(towerX, 2.95, towerZ + dir * 0.49)
    if (dir === -1) dial.rotation.y = Math.PI
    group.add(dial)
  }

  // 钟楼四面暖光窗
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * TAU
    const belfryWin = new THREE.Mesh(new THREE.PlaneGeometry(0.34, 0.48), lanternMat)
    belfryWin.position.set(towerX + Math.sin(a) * 0.48, 2.08, towerZ + Math.cos(a) * 0.48)
    belfryWin.rotation.y = a
    group.add(belfryWin)
  }

  // 正门拱门柱廊与前阶梯
  const porticoRoof = new THREE.Mesh(
    createCurvedGableRoof(1.62, 0.68, 0.56, 0.14),
    mats.terracottaRoof,
  )
  porticoRoof.position.set(0, 1.66, 0.72)
  group.add(porticoRoof)

  const colGeo = new THREE.CylinderGeometry(0.072, 0.088, 1.42, 8)
  for (const cx of [-0.66, -0.26, 0.26, 0.66]) {
    const col = new THREE.Mesh(colGeo, cache.creamTrimMat)
    col.position.set(cx, 0.94, 0.92)
    group.add(col)
  }

  // 暖光拱门
  const archDoor = new THREE.Mesh(createRoundedSolid(0.72, 0.14, 1.15, 0.34, 0.02), lanternMat)
  archDoor.position.set(0, 0.24, 0.48)
  group.add(archDoor)

  // 三级宽台阶
  for (let i = 0; i < 3; i += 1) {
    const step = new THREE.Mesh(
      createRoundedSolid(1.58 + i * 0.24, 0.32, 0.12, 0.06, 0.015),
      cache.plazaStoneMat,
    )
    step.position.set(0, 0.2 - i * 0.07, 1.06 + i * 0.24)
    group.add(step)
  }

  // 前广场冒泡迷你喷泉
  const fountainZ = 2.24
  const basinRim = new THREE.Mesh(new THREE.TorusGeometry(0.62, 0.12, 8, 18), cache.plazaStoneMat)
  basinRim.rotation.x = Math.PI * 0.5
  basinRim.position.set(0, 0.34, fountainZ)
  group.add(basinRim)

  const basinWater = new THREE.Mesh(new THREE.CircleGeometry(0.58, 16), cache.fountainWaterMat)
  basinWater.rotation.x = -Math.PI * 0.5
  basinWater.position.set(0, 0.37, fountainZ)
  group.add(basinWater)

  const spoutBase = new THREE.Mesh(
    new THREE.CylinderGeometry(0.11, 0.18, 0.56, 10),
    cache.creamTrimMat,
  )
  spoutBase.position.set(0, 0.52, fountainZ)
  group.add(spoutBase)

  const spoutBowl = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.12, 0.12, 12), cache.creamTrimMat)
  spoutBowl.position.set(0, 0.78, fountainZ)
  group.add(spoutBowl)

  const fountainDrops: FountainDrop[] = []
  for (let i = 0; i < 4; i += 1) {
    const drop = new THREE.Mesh(cache.fountainDrop, cache.fountainWaterMat)
    drop.position.set(0, 0.85, fountainZ)
    group.add(drop)
    fountainDrops.push({ mesh: drop, angle: (i / 4) * TAU, phase: i * 0.25 })
  }

  // 一盏柔和市政厅暖光点光源
  const pointLight = new THREE.PointLight('#ffd27d', 0.5, 11, 1.6)
  pointLight.position.set(0, 1.4, 1.4)
  group.add(pointLight)

  enableShadows(group, true, true)

  // 2 只在广场欢快蹦跳漫步的小 Biu（翠绿 #26d09c + 阳光琥珀 #f59e0b）
  const blobs: TownBlobActor[] = []
  const plazaY = 0.24

  const hallBlobA = createBiuBlobCharacter({
    color: '#26d09c',
    hat: 'none',
    mats,
    scale: 0.92,
    seed: placement.seed + 0.11,
  })
  hallBlobA.root.position.set(-1.38, plazaY, 2.02)
  hallBlobA.root.rotation.y = 0.45
  group.add(hallBlobA.root)
  blobs.push({
    rig: hallBlobA,
    mode: 'stroll',
    baseX: -1.38,
    baseY: plazaY,
    baseZ: 2.02,
    baseRotY: 0.45,
    phase: 0.4,
    speed: 1.5,
    strollRadius: 0.34,
  })

  const hallBlobB = createBiuBlobCharacter({
    color: '#f59e0b',
    hat: 'straw',
    mats,
    scale: 0.86,
    seed: placement.seed + 0.67,
  })
  hallBlobB.root.position.set(1.42, plazaY, 1.94)
  hallBlobB.root.rotation.y = -0.52
  group.add(hallBlobB.root)
  blobs.push({
    rig: hallBlobB,
    mode: 'bounce',
    baseX: 1.42,
    baseY: plazaY,
    baseZ: 1.94,
    baseRotY: -0.52,
    phase: 2.1,
    speed: 2.8,
    strollRadius: 0,
  })

  return {
    group,
    peakOffset: 4.95,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    fountainDrops,
    pointLight,
  }
}

/** 2b. 🧭 Agent 冒险者公会（'guild'） */
function buildGuildHallLandmark(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
  lanternMat: THREE.MeshStandardMaterial,
  baseY: number,
): DistrictBuildResult {
  const outer = new THREE.Group()
  const group = new THREE.Group()
  group.position.y = baseY
  outer.add(group)

  // 木石海岸公会露台基础
  const deck = new THREE.Mesh(createRoundedSolid(4.1, 3.25, 1.42, 0.36, 0.05), mats.wood)
  deck.position.set(0, -1.14, -0.15)
  group.add(deck)

  // 石木结构公会主大厅
  const stoneBase = new THREE.Mesh(
    createRoundedSolid(2.58, 2.18, 0.72, 0.2, 0.04),
    cache.plazaStoneMat,
  )
  stoneBase.position.set(0.55, 0.24, -0.35)
  group.add(stoneBase)

  const upperHall = new THREE.Mesh(createRoundedSolid(2.44, 2.04, 1.24, 0.18, 0.04), mats.stucco)
  upperHall.position.set(0.55, 0.88, -0.35)
  group.add(upperHall)

  // 粗犷深色木框架角柱与门楣
  for (const dx of [-1.18, 1.18]) {
    for (const dz of [-0.98, 0.98]) {
      const timber = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.075, 1.92, 6), mats.darkWood)
      timber.position.set(0.55 + dx, 1.2, -0.35 + dz)
      group.add(timber)
    }
  }

  // 石板蓝人字坡顶
  const roof = new THREE.Mesh(createCurvedGableRoof(2.58, 2.24, 1.28, 0.38), mats.slateRoof)
  roof.position.set(0.55, 2.04, -0.35)
  group.add(roof)

  // 暖光公会大门与圆盾牌徽章
  const door = new THREE.Mesh(createRoundedSolid(0.76, 0.12, 1.12, 0.28, 0.02), lanternMat)
  door.position.set(0.55, 0.28, 0.72)
  group.add(door)

  const emblem = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.07, 12), cache.goldMat)
  emblem.rotation.x = Math.PI * 0.5
  emblem.position.set(0.55, 1.72, 0.74)
  group.add(emblem)

  // 高耸蓝白条纹海岸灯塔（顶部带旋转暖光探照灯笼）
  const towerX = -1.32
  const towerZ = -0.52
  const stripeHeights = [0.76, 0.72, 0.72, 0.68]
  let curY = 0.24
  for (let i = 0; i < stripeHeights.length; i += 1) {
    const h = stripeHeights[i]
    const rBot = 0.74 - i * 0.08
    const rTop = 0.66 - i * 0.08
    const seg = new THREE.Mesh(
      new THREE.CylinderGeometry(rTop, rBot, h, 14),
      i % 2 === 0 ? cache.creamTrimMat : cache.guildStripeBlueMat,
    )
    seg.position.set(towerX, curY + h * 0.5, towerZ)
    group.add(seg)
    curY += h
  }

  const gallery = new THREE.Mesh(new THREE.CylinderGeometry(0.68, 0.6, 0.14, 14), mats.darkWood)
  gallery.position.set(towerX, curY + 0.06, towerZ)
  group.add(gallery)

  const lanternCore = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.38, 0.56, 12), lanternMat)
  lanternCore.position.set(towerX, curY + 0.4, towerZ)
  group.add(lanternCore)

  // 旋转暖光探照灯架
  const beaconRotor = new THREE.Group()
  beaconRotor.position.set(towerX, curY + 0.42, towerZ)
  const beamMat = new THREE.MeshBasicMaterial({
    color: '#fde68a',
    transparent: true,
    opacity: 0.28,
    side: THREE.DoubleSide,
    depthWrite: false,
  })
  for (const dir of [-1, 1]) {
    const beam = new THREE.Mesh(new THREE.ConeGeometry(0.42, 2.2, 10, 1, true), beamMat)
    beam.rotation.z = dir * Math.PI * 0.5
    beam.position.x = dir * 1.25
    beaconRotor.add(beam)
  }
  group.add(beaconRotor)

  const towerCap = new THREE.Mesh(new THREE.ConeGeometry(0.58, 0.62, 12), mats.slateRoof)
  towerCap.position.set(towerX, curY + 0.96, towerZ)
  group.add(towerCap)

  const pointLight = new THREE.PointLight('#ffd075', 0.55, 11, 1.6)
  pointLight.position.set(towerX, curY + 0.45, towerZ)
  group.add(pointLight)

  // 迎风飘扬的蔚蓝公会三角旗
  const flagPole = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.055, 2.35, 7), mats.darkWood)
  flagPole.position.set(1.78, 1.4, 1.12)
  group.add(flagPole)

  const flagPivot = new THREE.Group()
  flagPivot.position.set(1.81, 2.36, 1.12)
  const flagShape = new THREE.Shape()
  flagShape.moveTo(0, 0.26)
  flagShape.quadraticCurveTo(0.56, 0.16, 1.12, 0.0)
  flagShape.quadraticCurveTo(0.56, -0.18, 0, -0.26)
  flagShape.closePath()
  const flagMesh = new THREE.Mesh(new THREE.ShapeGeometry(flagShape, 6), cache.azureFlagMat)
  flagPivot.add(flagMesh)
  group.add(flagPivot)

  enableShadows(group, true, true)

  // 南向探险木栈桥（直接延伸至南侧浅海）
  const jetty = buildSouthernJetty(placement, islands, mats, placement.radius * 0.44, 3.0, 1.42)
  outer.add(jetty.group)

  // 2 只探险者小 Biu：青色护目镜 + 钴蓝船长帽
  const blobs: TownBlobActor[] = []
  const deckTopY = 0.28

  const explorerA = createBiuBlobCharacter({
    color: '#22d3ee',
    hat: 'goggles',
    withCreel: true,
    mats,
    scale: 0.9,
    seed: placement.seed + 0.23,
  })
  explorerA.root.position.set(-0.62, deckTopY, 1.12)
  explorerA.root.rotation.y = 0.24
  group.add(explorerA.root)
  blobs.push({
    rig: explorerA,
    mode: 'bounce',
    baseX: -0.62,
    baseY: deckTopY,
    baseZ: 1.12,
    baseRotY: 0.24,
    phase: 0.7,
    speed: 2.5,
    strollRadius: 0,
  })

  const explorerB = createBiuBlobCharacter({
    color: '#3b82f6',
    hat: 'captain',
    mats,
    scale: 0.94,
    seed: placement.seed + 0.79,
  })
  explorerB.root.position.set(1.16, deckTopY, 1.18)
  explorerB.root.rotation.y = -0.3
  group.add(explorerB.root)
  blobs.push({
    rig: explorerB,
    mode: 'stroll',
    baseX: 1.16,
    baseY: deckTopY,
    baseZ: 1.18,
    baseRotY: -0.3,
    phase: 1.9,
    speed: 1.4,
    strollRadius: 0.26,
  })

  return {
    group: outer,
    peakOffset: 4.55,
    dockTip: jetty.dockTip,
    blobs,
    beaconRotor,
    flagPivot,
    pointLight,
  }
}

/** 2c. 🌾 乐高研发牧场 · 开心农场（'farm'） */
function buildFarmLandmark(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
  lanternMat: THREE.MeshStandardMaterial,
  baseY: number,
): DistrictBuildResult {
  const group = new THREE.Group()
  group.position.y = baseY

  // 农场木石地台（深埋地形）
  const pad = new THREE.Mesh(createRoundedSolid(4.3, 3.6, 1.38, 0.38, 0.05), mats.wood)
  pad.position.set(0, -1.16, -0.15)
  group.add(pad)

  // 温暖赤陶红海岛谷仓
  const barnX = -0.78
  const barnZ = -0.62
  const barnWall = new THREE.Mesh(createRoundedSolid(2.25, 1.96, 1.62, 0.2, 0.04), cache.barnRedMat)
  barnWall.position.set(barnX, 0.2, barnZ)
  group.add(barnWall)

  const barnRoof = new THREE.Mesh(createCurvedGableRoof(2.34, 2.08, 1.16, 0.34), mats.terracottaRoof)
  barnRoof.position.set(barnX, 1.78, barnZ)
  group.add(barnRoof)

  // 白色 X 交叉谷仓双开门 + 暖光阁楼窗
  const barnDoorFrame = new THREE.Mesh(
    createRoundedSolid(0.96, 0.1, 1.08, 0.06, 0.015),
    cache.creamTrimMat,
  )
  barnDoorFrame.position.set(barnX, 0.24, barnZ + 0.99)
  group.add(barnDoorFrame)

  const barnDoorInner = new THREE.Mesh(
    createRoundedSolid(0.8, 0.12, 0.94, 0.04, 0.01),
    cache.barnRedMat,
  )
  barnDoorInner.position.set(barnX, 0.31, barnZ + 1.0)
  group.add(barnDoorInner)

  const xBarGeo = new THREE.BoxGeometry(0.86, 0.07, 0.04)
  for (const ang of [0.78, -0.78]) {
    const xBar = new THREE.Mesh(xBarGeo, cache.creamTrimMat)
    xBar.position.set(barnX, 0.78, barnZ + 1.06)
    xBar.rotation.z = ang
    group.add(xBar)
  }

  const loftWin = new THREE.Mesh(new THREE.CircleGeometry(0.24, 14), lanternMat)
  loftWin.position.set(barnX, 2.25, barnZ + 1.14)
  group.add(loftWin)

  // 4 叶旋转木构农场大风车
  const millX = 1.44
  const millZ = -0.68
  const millTower = new THREE.Mesh(new THREE.CylinderGeometry(0.58, 0.88, 2.65, 12), mats.stucco)
  millTower.position.set(millX, 1.52, millZ)
  group.add(millTower)

  const millCap = new THREE.Mesh(new THREE.ConeGeometry(0.76, 0.78, 12), mats.sageRoof)
  millCap.position.set(millX, 3.2, millZ)
  group.add(millCap)

  const windmillRotor = new THREE.Group()
  windmillRotor.position.set(millX, 2.52, millZ + 0.64)
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.18, 0.28, 10), mats.darkWood)
  hub.rotation.x = Math.PI * 0.5
  windmillRotor.add(hub)

  mats.sailCloth.side = THREE.DoubleSide
  const bladeSailGeo = new THREE.PlaneGeometry(0.38, 1.32)
  for (let i = 0; i < 4; i += 1) {
    const blade = new THREE.Group()
    blade.rotation.z = (i / 4) * TAU
    const spar = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.048, 1.88, 6), mats.darkWood)
    spar.position.y = 0.94
    blade.add(spar)

    const sail = new THREE.Mesh(bladeSailGeo, mats.sailCloth)
    sail.position.set(0.21, 1.1, 0.02)
    sail.rotation.y = 0.18
    blade.add(sail)
    windmillRotor.add(blade)
  }
  group.add(windmillRotor)

  // 3 块多彩高架木框菜圃（含翠绿/金黄发芽土包）
  const cropMounds: THREE.Object3D[] = []
  const bedConfigs: Array<{ x: number; z: number; cropMat: THREE.MeshStandardMaterial }> = [
    { x: -1.42, z: 1.38, cropMat: cache.cropGreenMat },
    { x: 0.0, z: 1.58, cropMat: cache.cropGoldMat },
    { x: 1.42, z: 1.38, cropMat: cache.cropLimeMat },
  ]
  const bedFrameGeo = createRoundedSolid(1.16, 0.72, 0.26, 0.06, 0.015)
  const bedSoilGeo = createRoundedSolid(1.02, 0.58, 0.22, 0.04, 0.01)
  const moundGeo = createOrganicBlobGeometry(0.17, 1.3, 0.85, 0.14)

  for (let b = 0; b < bedConfigs.length; b += 1) {
    const cfg = bedConfigs[b]
    const bedGroup = new THREE.Group()
    bedGroup.position.set(cfg.x, 0.2, cfg.z)

    bedGroup.add(new THREE.Mesh(bedFrameGeo, mats.darkWood))
    const soil = new THREE.Mesh(bedSoilGeo, cache.soilMat)
    soil.position.y = 0.06
    bedGroup.add(soil)

    for (let m = 0; m < 3; m += 1) {
      const sprout = new THREE.Mesh(moundGeo, cfg.cropMat)
      sprout.position.set((m - 1) * 0.31, 0.34, (m % 2 === 0 ? 1 : -1) * 0.06)
      bedGroup.add(sprout)
      cropMounds.push(sprout)
    }
    group.add(bedGroup)
  }

  enableShadows(group, true, true)

  // 1 只戴草帽的开心农夫小 Biu（#22c55e + 'straw'）
  const farmer = createBiuBlobCharacter({
    color: '#22c55e',
    hat: 'straw',
    mats,
    scale: 0.96,
    seed: placement.seed + 0.31,
  })
  farmer.root.position.set(0.28, 0.22, 0.78)
  farmer.root.rotation.y = 0.12
  group.add(farmer.root)

  const blobs: TownBlobActor[] = [
    {
      rig: farmer,
      mode: 'stroll',
      baseX: 0.28,
      baseY: 0.22,
      baseZ: 0.78,
      baseRotY: 0.12,
      phase: 1.1,
      speed: 1.65,
      strollRadius: 0.36,
    },
  ]

  return {
    group,
    peakOffset: 4.35,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    windmillRotor,
    cropMounds,
  }
}

/** 2d. 🏪 贝壳百货码头 · 插件商店（'market'） */
function buildMarketLandmark(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
  lanternMat: THREE.MeshStandardMaterial,
  baseY: number,
): DistrictBuildResult {
  const outer = new THREE.Group()
  const group = new THREE.Group()
  group.position.y = baseY
  outer.add(group)

  // 宽阔海港木栈道平台
  const deck = new THREE.Mesh(createRoundedSolid(4.55, 3.55, 1.4, 0.34, 0.05), mats.wood)
  deck.position.set(0, -1.14, -0.05)
  group.add(deck)

  // 3 座缤纷条纹海港摊位（珊瑚白 / 薄荷白 / 晴阳白）
  const stalls: Array<{
    x: number
    z: number
    rotY: number
    width: number
    awningMat: THREE.MeshStandardMaterial
    goodsColor: string
  }> = [
    { x: -1.48, z: -0.25, rotY: 0.34, width: 1.38, awningMat: cache.awningCoralMat, goodsColor: '#fda4af' },
    { x: 0.0, z: -0.96, rotY: 0.0, width: 1.68, awningMat: cache.awningMintMat, goodsColor: '#5eead4' },
    { x: 1.48, z: -0.25, rotY: -0.34, width: 1.38, awningMat: cache.awningSunnyMat, goodsColor: '#fde047' },
  ]

  for (const st of stalls) {
    const stallGroup = new THREE.Group()
    stallGroup.position.set(st.x, 0.24, st.z)
    stallGroup.rotation.y = st.rotY

    // 木质摊位柜台
    const counter = new THREE.Mesh(createRoundedSolid(st.width, 0.72, 0.68, 0.08, 0.02), mats.wood)
    stallGroup.add(counter)

    const counterTop = new THREE.Mesh(
      createRoundedSolid(st.width + 0.12, 0.82, 0.09, 0.06, 0.015),
      cache.creamTrimMat,
    )
    counterTop.position.y = 0.66
    stallGroup.add(counterTop)

    // 四角细立柱
    const postGeo = new THREE.CylinderGeometry(0.042, 0.048, 1.56, 6)
    for (const px of [-st.width * 0.44, st.width * 0.44]) {
      for (const pz of [-0.28, 0.28]) {
        const post = new THREE.Mesh(postGeo, mats.darkWood)
        post.position.set(px, 0.82, pz)
        stallGroup.add(post)
      }
    }

    // 彩色条纹坡面雨篷（BoxGeometry 保证 0..1 精准 UV，条纹清晰笔直）
    const awning = new THREE.Mesh(
      new THREE.BoxGeometry(st.width + 0.26, 0.08, 1.12),
      st.awningMat,
    )
    awning.position.set(0, 1.66, 0.08)
    awning.rotation.x = 0.24
    stallGroup.add(awning)

    // 柜台陈列小货品（闪亮贝壳/插件彩球）
    const goodsMat = new THREE.MeshStandardMaterial({
      color: st.goodsColor,
      emissive: st.goodsColor,
      emissiveIntensity: 0.16,
      roughness: 0.35,
    })
    for (let g = 0; g < 3; g += 1) {
      const item = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 6), goodsMat)
      item.position.set((g - 1) * 0.32, 0.82, 0.08)
      stallGroup.add(item)
    }

    group.add(stallGroup)
  }

  // 码放整齐的港口补给木箱堆
  const cratePositions: Array<[number, number, number, number]> = [
    [-1.68, 0.24, 0.92, 0.2],
    [-1.22, 0.24, 1.05, -0.3],
    [-1.48, 0.68, 0.96, 0.45],
    [1.62, 0.24, 0.88, -0.22],
    [1.46, 0.68, 0.9, 0.15],
  ]
  for (const [cx, cy, cz, ry] of cratePositions) {
    const crate = new THREE.Mesh(cache.crate, mats.darkWood)
    crate.position.set(cx, cy, cz)
    crate.rotation.y = ry
    group.add(crate)
  }

  // 跨越码头的暖光串灯绳 + 5 盏摇曳纸灯笼
  const poleL = new THREE.Vector3(-1.95, 2.38, 1.05)
  const poleR = new THREE.Vector3(1.95, 2.38, 1.05)
  for (const px of [-1.95, 1.95]) {
    const p = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.072, 2.25, 7), mats.darkWood)
    p.position.set(px, 1.34, 1.05)
    group.add(p)
  }
  const stringCurve = new THREE.CatmullRomCurve3([
    poleL,
    new THREE.Vector3(-0.95, 2.02, 1.08),
    new THREE.Vector3(0, 1.88, 1.1),
    new THREE.Vector3(0.95, 2.02, 1.08),
    poleR,
  ])
  const stringMesh = new THREE.Mesh(
    createTaperedTubeGeometry(stringCurve, 12, 5, 0.018, 0.018, 0, 1),
    mats.darkWood,
  )
  group.add(stringMesh)

  const lanternSwings: THREE.Object3D[] = []
  const bulbGeo = new THREE.SphereGeometry(0.115, 8, 7)
  for (let i = 0; i < 5; i += 1) {
    const t = 0.14 + (i / 4) * 0.72
    const pt = stringCurve.getPointAt(t)
    const swing = new THREE.Group()
    swing.position.copy(pt)
    const bulb = new THREE.Mesh(bulbGeo, lanternMat)
    bulb.position.y = -0.14
    swing.add(bulb)
    group.add(swing)
    lanternSwings.push(swing)
  }

  enableShadows(group, true, true)

  // 南向小型靠泊栈桥
  const jetty = buildSouthernJetty(placement, islands, mats, placement.radius * 0.42, 2.6, 1.48)
  outer.add(jetty.group)

  // 1 只热情迎客的粉红渔夫帽小 Biu 店长（#f472b6 + 'bucket'）
  const merchant = createBiuBlobCharacter({
    color: '#f472b6',
    hat: 'bucket',
    mats,
    scale: 0.95,
    seed: placement.seed + 0.53,
  })
  merchant.root.position.set(0.0, 0.25, 0.42)
  merchant.root.rotation.y = 0.05
  group.add(merchant.root)

  const blobs: TownBlobActor[] = [
    {
      rig: merchant,
      mode: 'bounce',
      baseX: 0.0,
      baseY: 0.25,
      baseZ: 0.42,
      baseRotY: 0.05,
      phase: 0.3,
      speed: 3.1,
      strollRadius: 0,
    },
  ]

  return {
    group: outer,
    peakOffset: 3.15,
    dockTip: jetty.dockTip,
    blobs,
    lanternSwings,
  }
}

// ============================================================================
// 3. 4 座「🚧 装修中」未来地标岛屿（kind: 'construction'）
// ============================================================================

/** 黄黑斜纹施工护栏路障（Sawhorse Barricade） */
function buildSawhorseBarricade(
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
): { group: THREE.Group; warningLamp: THREE.Mesh } {
  const g = new THREE.Group()

  // A 字形木支撑腿
  const legGeo = new THREE.CylinderGeometry(0.036, 0.042, 0.86, 6)
  for (const sx of [-0.52, 0.52]) {
    for (const sz of [-0.16, 0.16]) {
      const leg = new THREE.Mesh(legGeo, mats.darkWood)
      leg.position.set(sx, 0.4, sz)
      leg.rotation.x = sz > 0 ? -0.22 : 0.22
      leg.castShadow = true
      g.add(leg)
    }
  }

  // 黄黑警戒条纹主横板（BoxGeometry 保证正反面 0..1 精准斜纹 UV）
  const board = new THREE.Mesh(new THREE.BoxGeometry(1.42, 0.34, 0.09), cache.hazardMat)
  board.position.set(0, 0.71, 0)
  board.castShadow = true
  board.receiveShadow = true
  g.add(board)

  // 顶部闪烁警示小黄灯
  const warningLamp = new THREE.Mesh(new THREE.SphereGeometry(0.075, 8, 6), cache.cautionGlowMat)
  warningLamp.position.set(0.56, 0.95, 0)
  g.add(warningLamp)

  return { group: g, warningLamp }
}

/** 亮橙白反光安全交通锥 */
function buildTrafficCone(cache: SharedLandmarkCache): THREE.Group {
  const g = new THREE.Group()
  const base = new THREE.Mesh(cache.coneBase, cache.coneBaseMat)
  base.castShadow = true
  base.receiveShadow = true
  g.add(base)

  const body = new THREE.Mesh(cache.coneBody, cache.coneOrangeMat)
  body.castShadow = true
  g.add(body)

  const stripe = new THREE.Mesh(cache.coneStripe, cache.coneWhiteMat)
  g.add(stripe)
  return g
}

/** 木质建筑蓝图画架（倾斜发光青色施工图纸） */
function buildBlueprintEasel(
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
): THREE.Group {
  const g = new THREE.Group()

  // 三脚木画架
  const legGeo = new THREE.CylinderGeometry(0.03, 0.036, 1.38, 6)
  const frontL = new THREE.Mesh(legGeo, mats.darkWood)
  frontL.position.set(-0.28, 0.65, 0.14)
  frontL.rotation.set(0.14, 0, -0.14)
  g.add(frontL)

  const frontR = new THREE.Mesh(legGeo, mats.darkWood)
  frontR.position.set(0.28, 0.65, 0.14)
  frontR.rotation.set(0.14, 0, 0.14)
  g.add(frontR)

  const backLeg = new THREE.Mesh(legGeo, mats.darkWood)
  backLeg.position.set(0, 0.64, -0.34)
  backLeg.rotation.x = -0.38
  g.add(backLeg)

  // 倾斜木画板托架与亮青建筑蓝图
  const boardPivot = new THREE.Group()
  boardPivot.position.set(0, 0.96, 0.12)
  boardPivot.rotation.x = -0.26

  const frame = new THREE.Mesh(createRoundedSolid(1.06, 0.06, 0.78, 0.04, 0.01), mats.wood)
  frame.position.y = -0.39
  boardPivot.add(frame)

  const sheet = new THREE.Mesh(new THREE.PlaneGeometry(0.92, 0.64), cache.blueprintMat)
  sheet.position.z = 0.042
  boardPivot.add(sheet)

  g.add(boardPivot)
  enableShadows(g, true, true)
  return g
}

/** 专属主题在建核心线索（区分 4 座施工岛的未来主题） */
function buildConstructionCenterpiece(
  key: TownLandmarkKey,
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
): { group: THREE.Group; steamPuffs: SteamPuff[] } {
  const group = new THREE.Group()
  const steamPuffs: SteamPuff[] = []

  if (key === 'home') {
    // 🏠 小 Biu 之家：圆润珍珠白穹顶小屋雏形 + 金色鱼王荣誉底座
    const domeBase = new THREE.Mesh(
      new THREE.CylinderGeometry(1.12, 1.22, 0.72, 16),
      cache.creamTrimMat,
    )
    domeBase.position.set(0, 0.36, 0.05)
    group.add(domeBase)

    const domeCap = new THREE.Mesh(
      new THREE.SphereGeometry(1.12, 16, 12, 0, TAU, 0, Math.PI * 0.46),
      cache.awningMintMat,
    )
    domeCap.position.set(0, 0.72, 0.05)
    group.add(domeCap)

    // 可爱拱门门框
    const archFrame = new THREE.Mesh(
      new THREE.TorusGeometry(0.36, 0.06, 8, 16, Math.PI),
      mats.wood,
    )
    archFrame.position.set(0, 0.34, 1.14)
    group.add(archFrame)

    // 门前金色鱼王奖杯陈列台
    const pedestal = new THREE.Mesh(
      new THREE.CylinderGeometry(0.28, 0.34, 0.44, 12),
      cache.plazaStoneMat,
    )
    pedestal.position.set(-0.92, 0.22, 0.88)
    group.add(pedestal)

    const trophyStar = new THREE.Mesh(new THREE.OctahedronGeometry(0.22, 0), cache.goldMat)
    trophyStar.position.set(-0.92, 0.68, 0.88)
    group.add(trophyStar)
  } else if (key === 'market') {
    // 🛍️ 贝壳百货码头：海港彩条货棚柜台 + 巨型珍珠贝壳招牌雏形
    const stallCounter = new THREE.Mesh(
      createRoundedSolid(2.05, 0.78, 0.72, 0.1, 0.02),
      mats.wood,
    )
    stallCounter.position.set(0, 0.36, 0.35)
    group.add(stallCounter)

    // 珊瑚粉条纹摊位顶棚
    const awning = new THREE.Mesh(
      createRoundedSolid(2.26, 1.18, 0.12, 0.08, 0.02),
      cache.awningCoralMat,
    )
    awning.position.set(0, 1.62, 0.15)
    awning.rotation.x = 0.22
    group.add(awning)

    for (const sx of [-0.95, 0.95]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.055, 1.25, 8), mats.darkWood)
      post.position.set(sx, 1.0, 0.56)
      group.add(post)
    }

    // 柜台中央璀璨巨型贝壳与珍珠
    const shell = new THREE.Mesh(
      new THREE.SphereGeometry(0.46, 12, 10, 0, Math.PI, 0, Math.PI * 0.65),
      cache.creamTrimMat,
    )
    shell.position.set(0, 0.95, 0.28)
    shell.rotation.x = -0.35
    group.add(shell)

    const pearl = new THREE.Mesh(new THREE.SphereGeometry(0.2, 12, 10), cache.goldMat)
    pearl.position.set(0, 0.92, 0.36)
    group.add(pearl)
  } else if (key === 'cafe') {
    // ☕ 自动化咖啡馆：木制吧台框架 + 闪亮红铜咖啡壶圆顶雏形
    const counter = new THREE.Mesh(createRoundedSolid(1.75, 0.95, 0.78, 0.12, 0.02), mats.wood)
    counter.position.set(0, 0.0, 0.18)
    group.add(counter)

    const kettlePts = [
      new THREE.Vector2(0.76, 0),
      new THREE.Vector2(0.72, 0.32),
      new THREE.Vector2(0.56, 0.74),
      new THREE.Vector2(0.26, 1.02),
      new THREE.Vector2(0.01, 1.08),
    ]
    const kettleDome = new THREE.Mesh(new THREE.LatheGeometry(kettlePts, 16), cache.copperMat)
    kettleDome.position.set(0, 0.76, 0.12)
    group.add(kettleDome)

    const lidKnob = new THREE.Mesh(new THREE.SphereGeometry(0.12, 8, 6), cache.goldMat)
    lidKnob.position.set(0, 1.9, 0.12)
    group.add(lidKnob)

    // 标志性弯曲红铜咖啡壶嘴
    const spoutCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.58, 1.05, 0.12),
      new THREE.Vector3(0.95, 1.25, 0.12),
      new THREE.Vector3(1.12, 1.56, 0.12),
    ])
    group.add(new THREE.Mesh(createTaperedTubeGeometry(spoutCurve, 8, 6, 0.11, 0.05, 0, 1), cache.copperMat))
  } else if (key === 'post') {
    // 📮 漂流瓶邮局：标志性巨型圆顶大红海岸邮筒雏形
    const plinth = new THREE.Mesh(
      new THREE.CylinderGeometry(0.78, 0.88, 0.3, 14),
      cache.plazaStoneMat,
    )
    plinth.position.y = 0.15
    group.add(plinth)

    const body = new THREE.Mesh(
      new THREE.CylinderGeometry(0.58, 0.62, 1.24, 16),
      cache.mailboxRedMat,
    )
    body.position.y = 0.9
    group.add(body)

    const cap = new THREE.Mesh(
      new THREE.SphereGeometry(0.59, 14, 10, 0, TAU, 0, Math.PI * 0.52),
      cache.mailboxRedMat,
    )
    cap.position.y = 1.52
    group.add(cap)

    const slot = new THREE.Mesh(
      createRoundedSolid(0.56, 0.14, 0.14, 0.04, 0.01),
      cache.coneBaseMat,
    )
    slot.position.set(0, 1.24, 0.56)
    group.add(slot)

    const brassBand = new THREE.Mesh(new THREE.TorusGeometry(0.61, 0.04, 8, 18), cache.goldMat)
    brassBand.rotation.x = Math.PI * 0.5
    brassBand.position.y = 1.48
    group.add(brassBand)
  } else if (key === 'observatory') {
    // 🔭 记忆观星台：半建圆形石砌天文台环墙 + 闪亮黄铜望远镜三脚架
    const wallRadius = 1.05
    const blockCount = 10
    const blockGeo = createRoundedSolid(0.54, 0.34, 0.44, 0.05, 0.015)
    for (let i = 0; i < blockCount; i += 1) {
      // 留出南面开口与未完工参差错层石块
      const ang = 0.45 + (i / (blockCount - 1)) * (TAU - 0.9)
      const bx = Math.sin(ang) * wallRadius
      const bz = Math.cos(ang) * wallRadius
      const lower = new THREE.Mesh(blockGeo, cache.plazaStoneMat)
      lower.position.set(bx, 0.0, bz)
      lower.rotation.y = ang
      group.add(lower)

      if (i > 1 && i < blockCount - 2) {
        const upper = new THREE.Mesh(blockGeo, cache.stoneFoundationMat)
        upper.position.set(bx, 0.44, bz)
        upper.rotation.y = ang + 0.08
        group.add(upper)
      }
    }

    // 中央黄铜望远镜三脚架
    const apex = new THREE.Vector3(0, 1.32, 0)
    for (let i = 0; i < 3; i += 1) {
      const a = (i / 3) * TAU + 0.4
      const foot = new THREE.Vector3(Math.cos(a) * 0.55, 0.04, Math.sin(a) * 0.55)
      group.add(createStrutBetween(foot, apex, 0.045, cache.goldMat, 7))
    }
    const mountHub = new THREE.Mesh(new THREE.SphereGeometry(0.16, 10, 8), cache.goldMat)
    mountHub.position.copy(apex)
    group.add(mountHub)

    const brassTube = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.16, 0.92, 10), cache.copperMat)
    brassTube.position.set(0.12, 1.56, 0.18)
    brassTube.rotation.set(0.75, 0.3, -0.22)
    group.add(brassTube)
  } else {
    // ♨️ 小 Biu 温泉广场：热气腾腾的绿松石圆形温泉岩池 + 袅袅上升白雾
    const poolWater = new THREE.Mesh(new THREE.CylinderGeometry(1.06, 1.06, 0.18, 18), cache.waterPoolMat)
    poolWater.position.y = 0.12
    group.add(poolWater)

    for (let i = 0; i < 11; i += 1) {
      const a = (i / 11) * TAU
      const r = 1.08 + (i % 2) * 0.08
      const rock = new THREE.Mesh(
        createOrganicBlobGeometry(0.3 + (i % 3) * 0.06, i * 1.3, 0.62, 0.18),
        mats.coralRock,
      )
      rock.position.set(Math.cos(a) * r, 0.18, Math.sin(a) * r)
      rock.rotation.y = a
      group.add(rock)
    }

    // 池边可爱小木桶
    const tub = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.18, 0.28, 10), mats.wood)
    tub.position.set(0.95, 0.4, 0.65)
    group.add(tub)

    // 5 团缓慢上升循环的半透明温泉蒸汽
    for (let i = 0; i < 5; i += 1) {
      const puff = new THREE.Mesh(cache.steamSphere, cache.steamMat)
      const a = (i / 5) * TAU
      const bx = Math.cos(a) * 0.42
      const bz = Math.sin(a) * 0.42
      puff.position.set(bx, 0.45, bz)
      group.add(puff)
      steamPuffs.push({
        mesh: puff,
        baseX: bx,
        baseY: 0.35,
        baseZ: bz,
        phase: i * 0.2,
        driftX: Math.cos(a) * 0.18,
        driftZ: Math.sin(a) * 0.18,
      })
    }
  }

  enableShadows(group, true, true)
  return { group, steamPuffs }
}

/** 通用「🚧 装修中」施工岛屿完整装配（地基 + 3D 木脚手架 + 警示路障 + 交通锥 + 蓝图画架 + 2 只安全帽小 Biu 工匠） */
function buildConstructionIsland(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
  baseY: number,
): DistrictBuildResult {
  const outer = new THREE.Group()
  const group = new THREE.Group()
  group.position.y = baseY
  outer.add(group)

  const key: TownLandmarkKey = placement.landmarkKey ?? 'cafe'

  // 1. 未完工石木地基（深埋入地形，四周露出铺设一半的木梁）
  const foundation = new THREE.Mesh(
    createRoundedSolid(3.75, 3.25, 1.38, 0.26, 0.04),
    cache.stoneFoundationMat,
  )
  foundation.position.set(0, -1.16, -0.22)
  group.add(foundation)

  const joistGeo = createRoundedSolid(3.45, 0.16, 0.12, 0.03, 0.01)
  for (let i = 0; i < 4; i += 1) {
    const joist = new THREE.Mesh(joistGeo, mats.wood)
    joist.position.set(0, 0.22, -1.35 + i * 0.72)
    group.add(joist)
  }

  // 2. 极具辨识度的 3D 木质脚手架框架（4 根立杆 + 双层横杆 + 对角斜撑 + 高空作业木踏板）
  const scW = 1.56
  const scD = 1.34
  const scZOff = -0.25
  const scH = 2.68
  const midY = 1.52
  const topY = 2.62

  const corners: Array<[number, number]> = [
    [-scW, scZOff - scD],
    [scW, scZOff - scD],
    [scW, scZOff + scD],
    [-scW, scZOff + scD],
  ]

  // 4 根转角竖立木杆
  const poleGeo = new THREE.CylinderGeometry(0.068, 0.078, scH + 0.35, 7)
  for (const [cx, cz] of corners) {
    const pole = new THREE.Mesh(poleGeo, mats.darkWood)
    pole.position.set(cx, 0.2 + scH * 0.5, cz)
    group.add(pole)
  }

  // 水平横杆（左、右、后三面双层，正面顶层单横梁留出开阔视角）
  const railPairs: Array<[number, number, number]> = [
    [0, 1, midY],
    [0, 1, topY],
    [1, 2, midY],
    [1, 2, topY],
    [3, 0, midY],
    [3, 0, topY],
    [2, 3, topY],
  ]
  for (const [iA, iB, y] of railPairs) {
    const pA = new THREE.Vector3(corners[iA][0], y, corners[iA][1])
    const pB = new THREE.Vector3(corners[iB][0], y, corners[iB][1])
    group.add(createStrutBetween(pA, pB, 0.048, mats.wood, 6))
  }

  // 两侧与背面经典 X 形对角斜撑（远景一眼认出施工脚手架！）
  const braceFaces: Array<[number, number]> = [
    [0, 1],
    [1, 2],
    [3, 0],
  ]
  for (const [iA, iB] of braceFaces) {
    const aBot = new THREE.Vector3(corners[iA][0], 0.32, corners[iA][1])
    const bMid = new THREE.Vector3(corners[iB][0], midY, corners[iB][1])
    const bBot = new THREE.Vector3(corners[iB][0], 0.32, corners[iB][1])
    const aMid = new THREE.Vector3(corners[iA][0], midY, corners[iA][1])
    group.add(createStrutBetween(aBot, bMid, 0.036, mats.darkWood, 5))
    group.add(createStrutBetween(bBot, aMid, 0.036, mats.darkWood, 5))
  }

  // 高空脚手架木走道踏板（背面 + 右侧）
  const walkwayBack = new THREE.Mesh(createRoundedSolid(scW * 2.08, 0.48, 0.09, 0.04, 0.015), mats.wood)
  walkwayBack.position.set(0, midY + 0.05, scZOff - scD + 0.16)
  group.add(walkwayBack)

  const walkwaySide = new THREE.Mesh(createRoundedSolid(0.46, scD * 1.9, 0.09, 0.04, 0.015), mats.wood)
  walkwaySide.position.set(scW - 0.16, midY + 0.05, scZOff)
  group.add(walkwaySide)

  // 脚手架顶角醒目暖黄施工警示灯
  const cautionLights: THREE.Mesh[] = []
  const topBeacon = new THREE.Mesh(new THREE.SphereGeometry(0.14, 10, 8), cache.cautionGlowMat)
  topBeacon.position.set(scW, topY + 0.34, scZOff + scD)
  group.add(topBeacon)
  cautionLights.push(topBeacon)

  // 3. 专属主题在建核心线索（居中嵌入脚手架内）
  const centerpiece = buildConstructionCenterpiece(key, mats, cache)
  centerpiece.group.position.set(0, 0.24, scZOff)
  group.add(centerpiece.group)

  // 4. 堆叠原木板材与施工补给木箱（右侧地面）
  const lumberGeo = createRoundedSolid(1.18, 0.22, 0.1, 0.025, 0.01)
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 2; col += 1) {
      const plank = new THREE.Mesh(lumberGeo, row % 2 === 0 ? mats.wood : mats.darkWood)
      plank.position.set(1.78 + (row % 2) * 0.04, 0.24 + row * 0.11, 0.85 + col * 0.24)
      plank.rotation.y = 0.28 + (row % 2) * 0.08
      group.add(plank)
    }
  }
  const supplyCrate = new THREE.Mesh(cache.crate, mats.wood)
  supplyCrate.position.set(1.96, 0.24, -0.68)
  supplyCrate.rotation.y = -0.32
  group.add(supplyCrate)

  enableShadows(group, true, true)

  // 5. 前滩双黄黑条纹施工路障 + 3 只亮橙白交通锥 + 建筑蓝图画架（独立采样真实地形高度，零悬空）
  const placeOnTerrain = (obj: THREE.Object3D, lx: number, lz: number, rotY: number) => {
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    obj.position.set(lx, Math.max(0.12, gy - 0.03), lz)
    obj.rotation.y = rotY
    outer.add(obj)
  }

  const barricadeL = buildSawhorseBarricade(mats, cache)
  placeOnTerrain(barricadeL.group, -1.42, 2.12, 0.34)
  cautionLights.push(barricadeL.warningLamp)

  const barricadeR = buildSawhorseBarricade(mats, cache)
  placeOnTerrain(barricadeR.group, 1.44, 2.08, -0.32)
  cautionLights.push(barricadeR.warningLamp)

  const coneCoords: Array<[number, number]> = [
    [-0.46, 2.38],
    [0.54, 2.34],
    [-2.28, 1.05],
  ]
  for (const [cx, cz] of coneCoords) {
    placeOnTerrain(buildTrafficCone(cache), cx, cz, cx)
  }

  const easel = buildBlueprintEasel(mats, cache)
  placeOnTerrain(easel, -1.98, 0.82, 0.56)

  // 6. 2 只戴黄色安全帽挥舞小木锤的施工小 Biu 工匠 + 敲击金色/木屑闪烁火花
  const blobs: TownBlobActor[] = []
  const sparkMotes: SparkMote[] = []
  const isAltCool = key === 'post' || key === 'onsen'
  const builderConfigs = [
    {
      color: isAltCool ? '#22d3ee' : '#26d09c',
      x: -0.82,
      z: 0.96,
      rotY: 2.45, // 面向脚手架与在建主体
      scale: 0.94,
      phase: 0.2,
    },
    {
      color: isAltCool ? '#fbbf24' : '#f97316',
      x: 0.94,
      z: 0.88,
      rotY: -2.35,
      scale: 0.88,
      phase: 1.85,
    },
  ]

  for (let b = 0; b < builderConfigs.length; b += 1) {
    const cfg = builderConfigs[b]
    const rig = createBiuBlobCharacter({
      color: cfg.color,
      hat: 'hardhat',
      withHammer: true,
      mats,
      scale: cfg.scale,
      seed: placement.seed + b * 0.43,
    })
    rig.root.position.set(cfg.x, 0.25, cfg.z)
    rig.root.rotation.y = cfg.rotY
    group.add(rig.root)

    blobs.push({
      rig,
      mode: 'builder',
      baseX: cfg.x,
      baseY: 0.25,
      baseZ: cfg.z,
      baseRotY: cfg.rotY,
      phase: cfg.phase,
      speed: 4.4,
      strollRadius: 0,
    })

    // 每个工匠木锤敲击点附近 4 颗上升金/木火花微粒
    const strikeX = cfg.x + Math.sin(cfg.rotY) * 0.52
    const strikeZ = cfg.z + Math.cos(cfg.rotY) * 0.52
    for (let s = 0; s < 4; s += 1) {
      const ang = (s / 4) * TAU + b * 0.7
      const spark = new THREE.Mesh(
        cache.sparkOcta,
        s % 2 === 0 ? cache.sparkGoldMat : cache.sparkWoodMat,
      )
      spark.position.set(strikeX, 0.65, strikeZ)
      group.add(spark)
      sparkMotes.push({
        mesh: spark,
        originX: strikeX,
        originY: 0.58,
        originZ: strikeZ,
        dirX: Math.cos(ang) * 0.34,
        dirZ: Math.sin(ang) * 0.34,
        phaseOffset: cfg.phase + s * 0.35,
      })
    }
  }

  return {
    group: outer,
    peakOffset: 3.45,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    sparkMotes,
    steamPuffs: centerpiece.steamPuffs,
    cautionLights,
  }
}

// ============================================================================
// 主导出入口：构建 BIU 小镇地标岛屿或「🚧 装修中」施工岛屿动画句柄
// ============================================================================

export function buildTownDistrictIsland(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
): AnimatedIslandHandle {
  const cache = getSharedCache()
  const group = new THREE.Group()
  group.position.set(placement.x, 0, placement.z)

  // 1. 不可见点击命中圆柱（与 world-islands.ts 拾取协议完全一致）
  const hitGeo = new THREE.CylinderGeometry(
    placement.radius * 1.12,
    placement.radius * 1.16,
    5.0,
    16,
  )
  const hitMat = new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0,
    colorWrite: false,
    depthWrite: false,
  })
  const hitMesh = new THREE.Mesh(hitGeo, hitMat)
  hitMesh.position.y = 2.2
  hitMesh.userData = {
    islandId: placement.id,
    kind: placement.kind,
    landmarkKey: placement.landmarkKey,
  }
  group.add(hitMesh)

  // 2. 轻量水下浅滩珊瑚礁群（~16 簇 InstancedMesh）
  group.add(buildTownCoralEdge(placement, islands, mats, cache))

  // 3. 2~3 棵背侧/两翼优雅曲干椰子树
  const palmBundle = buildFramingPalms(placement, islands, mats, cache)
  group.add(palmBundle.group)

  // 4. 岛屿独立暖光窗灯材质（响应昼夜氛围与选中高亮）
  const lanternMat = mats.lanternGlow.clone()
  const centerY = sampleTerrainHeight(placement.x, placement.z, islands)
  const baseY = Math.max(0.82, centerY - 0.16)

  // 5. 分发构建 4 座已开业地标或 4 座「🚧 装修中」施工岛
  let built: DistrictBuildResult
  if (placement.kind === 'construction') {
    built = buildConstructionIsland(placement, islands, mats, cache, baseY)
  } else {
    const key = placement.landmarkKey ?? 'hall'
    if (key === 'guild') {
      built = buildGuildHallLandmark(placement, islands, mats, cache, lanternMat, baseY)
    } else if (key === 'farm') {
      built = buildFarmLandmark(placement, islands, mats, cache, lanternMat, baseY)
    } else if (key === 'market') {
      built = buildMarketLandmark(placement, islands, mats, cache, lanternMat, baseY)
    } else {
      built = buildTownHallLandmark(placement, islands, mats, cache, lanternMat, baseY)
    }
  }
  group.add(built.group)

  // 6. 海平面脉冲选中 / 悬停主题柔光环
  const haloMat = new THREE.MeshBasicMaterial({
    color: placement.accentColor || '#38bdf8',
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    depthWrite: false,
  })
  const haloRing = new THREE.Mesh(
    new THREE.RingGeometry(placement.radius + 0.42, placement.radius + 0.84, 48),
    haloMat,
  )
  haloRing.rotation.x = -Math.PI * 0.5
  haloRing.position.y = 0.08
  group.add(haloRing)

  const labelAnchor = new THREE.Vector3(placement.x, baseY + built.peakOffset + 0.72, placement.z)

  // 缓存句柄字段，确保 update() 严格零分配
  const palms = palmBundle.palms
  const blobs = built.blobs
  const windmillRotor = built.windmillRotor
  const beaconRotor = built.beaconRotor
  const flagPivot = built.flagPivot
  const fountainDrops = built.fountainDrops
  const cropMounds = built.cropMounds
  const lanternSwings = built.lanternSwings
  const sparkMotes = built.sparkMotes
  const steamPuffs = built.steamPuffs
  const cautionLights = built.cautionLights
  const pointLight = built.pointLight
  const seed = placement.seed
  const isConstruction = placement.kind === 'construction'

  return {
    id: placement.id,
    kind: placement.kind,
    placement,
    group,
    hitMesh,
    dockTip: built.dockTip,
    labelAnchor,
    update(time, dt, opts) {
      const clampedDt = dt > 0.05 ? 0.05 : dt

      // 1. 椰林海风轻拂
      for (let i = 0; i < palms.length; i += 1) {
        const p = palms[i]
        p.crown.rotation.x = p.baseRotX + Math.sin(time * 1.12 + p.phase) * 0.05
        p.crown.rotation.z = p.baseRotZ + Math.cos(time * 0.88 + p.phase) * 0.045
        for (let f = 0; f < p.fronds.length; f += 1) {
          p.fronds[f].rotation.z = Math.sin(time * 2.0 + p.phase + f * 1.1) * 0.04
        }
      }

      // 2. 3D 果冻小 Biu 居民 / 敲木锤工匠动画（Q 弹挤压 + 挥手/挥锤 + 可爱眨眼）
      for (let i = 0; i < blobs.length; i += 1) {
        const b = blobs[i]
        updateBiuBlobBlink(b.rig, time)

        if (b.mode === 'builder') {
          // 节奏明快的「叮叮当当」敲锤动画 + Q 弹下压回弹
          const beat = time * b.speed + b.phase
          const wave = Math.sin(beat)
          const strike = wave > 0 ? Math.pow(wave, 2.2) : -Math.pow(-wave, 0.7) * 0.55
          b.rig.rightArmPivot.rotation.x = strike * 1.05
          b.rig.leftArmPivot.rotation.x = -strike * 0.28

          const sy = 1.0 - Math.max(0, strike) * 0.14 + Math.max(0, -strike) * 0.09
          const sxz = 1 / Math.sqrt(sy)
          b.rig.squashGroup.scale.set(sxz, sy, sxz)
          b.rig.root.position.y = b.baseY + Math.max(0, -strike) * 0.11
          b.rig.root.rotation.y = b.baseRotY + Math.sin(time * 1.4 + b.phase) * 0.12
        } else if (b.mode === 'stroll') {
          const t = time * b.speed + b.phase
          const hop = Math.abs(Math.sin(t * 1.6))
          const ox = Math.sin(t * 0.55) * b.strollRadius
          const oz = Math.cos(t * 0.55) * (b.strollRadius * 0.52)
          b.rig.root.position.set(b.baseX + ox, b.baseY + hop * 0.12, b.baseZ + oz)
          b.rig.root.rotation.y = b.baseRotY + Math.cos(t * 0.55) * 0.42
          const sy = 0.94 + hop * 0.12
          const sxz = 1 / Math.sqrt(sy)
          b.rig.squashGroup.scale.set(sxz, sy, sxz)
          b.rig.leftArmPivot.rotation.z = Math.sin(t * 2.2) * 0.25
          b.rig.rightArmPivot.rotation.z = -Math.sin(t * 2.2) * 0.25
        } else {
          // 欢快迎客 Q 弹蹦跳
          const t = time * b.speed + b.phase
          const hop = Math.abs(Math.sin(t))
          b.rig.root.position.y = b.baseY + hop * 0.14
          b.rig.root.rotation.y = b.baseRotY + Math.sin(time * 1.2 + b.phase) * 0.22
          const sy = 0.92 + hop * 0.15
          const sxz = 1 / Math.sqrt(sy)
          b.rig.squashGroup.scale.set(sxz, sy, sxz)
          b.rig.rightArmPivot.rotation.x = -0.35 + Math.sin(t * 2) * 0.35
          b.rig.leftArmPivot.rotation.x = -0.2 + Math.cos(t * 2) * 0.28
        }
      }

      // 3. 地标特色动态机关
      if (windmillRotor) {
        const spin = 0.85 + (opts.hovered || opts.selected ? 0.45 : 0)
        windmillRotor.rotation.z -= spin * clampedDt
      }

      if (beaconRotor) {
        beaconRotor.rotation.y += (0.72 + (opts.selected ? 0.35 : 0)) * clampedDt
      }

      if (flagPivot) {
        flagPivot.rotation.y = Math.sin(time * 3.6 + seed * 7) * 0.26
        flagPivot.rotation.z = Math.cos(time * 2.4 + seed * 5) * 0.08
      }

      if (fountainDrops) {
        for (let i = 0; i < fountainDrops.length; i += 1) {
          const d = fountainDrops[i]
          const u = (time * 0.95 + d.phase) % 1
          const r = 0.08 + u * 0.42
          const y = 0.84 + Math.sin(u * Math.PI) * 0.38 - u * 0.42
          d.mesh.position.set(Math.cos(d.angle) * r, y, 2.24 + Math.sin(d.angle) * r)
          const sc = 0.55 + Math.sin(u * Math.PI) * 0.6
          d.mesh.scale.setScalar(sc)
        }
      }

      if (cropMounds) {
        for (let i = 0; i < cropMounds.length; i += 1) {
          const s = 1 + Math.sin(time * 2.2 + i * 0.85) * 0.06
          cropMounds[i].scale.set(s, 1 / Math.sqrt(s), s)
        }
      }

      if (lanternSwings) {
        for (let i = 0; i < lanternSwings.length; i += 1) {
          lanternSwings[i].rotation.z = Math.sin(time * 2.1 + i * 1.1) * 0.1
        }
      }

      // 4. 施工敲击火星 + 温泉蒸汽 + 警示灯闪烁
      if (sparkMotes) {
        for (let i = 0; i < sparkMotes.length; i += 1) {
          const sp = sparkMotes[i]
          const u = (time * 1.45 + sp.phaseOffset) % 1
          sp.mesh.position.set(
            sp.originX + sp.dirX * u,
            sp.originY + u * 0.68 - u * u * 0.22,
            sp.originZ + sp.dirZ * u,
          )
          const sc = Math.sin(u * Math.PI) * 1.15
          sp.mesh.scale.setScalar(sc > 0.02 ? sc : 0.001)
          sp.mesh.rotation.y = time * 4 + i
        }
      }

      if (steamPuffs) {
        for (let i = 0; i < steamPuffs.length; i += 1) {
          const st = steamPuffs[i]
          const u = (time * 0.42 + st.phase) % 1
          st.mesh.position.set(
            st.baseX + st.driftX * u + Math.sin(time * 1.5 + i) * 0.08,
            st.baseY + u * 1.65,
            st.baseZ + st.driftZ * u,
          )
          const sc = Math.sin(u * Math.PI) * (0.55 + u * 0.95)
          st.mesh.scale.setScalar(sc > 0.02 ? sc : 0.001)
        }
      }

      if (cautionLights) {
        const blink = 0.7 + 0.3 * Math.sin(time * 5.2 + seed * 9)
        for (let i = 0; i < cautionLights.length; i += 1) {
          const sc = 0.88 + blink * 0.24
          cautionLights[i].scale.setScalar(sc)
        }
      }

      // 5. 暖光灯笼与点光源响应昼夜主题
      lanternMat.emissiveIntensity =
        Math.max(0.38, opts.lanternIntensity) + (opts.selected ? 0.55 : opts.hovered ? 0.28 : 0)
      if (pointLight) {
        pointLight.intensity =
          Math.max(0.22, opts.lanternIntensity * 0.9) * (0.94 + 0.06 * Math.sin(time * 4.6 + seed * 8))
      }

      // 6. 海平面主题选中 / 悬停柔光环
      const baseIdle = isConstruction ? 0.12 : 0
      const targetOpacity = opts.selected ? 0.62 : opts.hovered ? 0.36 : baseIdle
      haloMat.opacity += (targetOpacity - haloMat.opacity) * Math.min(1, clampedDt * 8)
      const pulse = 1 + Math.sin(time * 2.4 + seed * 5) * 0.026
      haloRing.scale.set(pulse, pulse, 1)
    },
  }
}
