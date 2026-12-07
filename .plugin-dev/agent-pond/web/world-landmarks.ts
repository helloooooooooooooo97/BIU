/**
 * BIU 小岛（BIU Island）小镇核心地标（kind: 'landmark'）与「🚧 装修中」施工岛屿（kind: 'construction'）3D 建模模块
 * 灵感融合 QQ 企鹅小镇 × 《Nowsome: The Atoll》 × 《动物森友会》：
 * - 4 座 BIU 小镇地标：🏛️ BIU 市政厅、🧭 Agent 冒险者公会、🌾 海风牧场、🏪 贝壳百货码头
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
  type BiuBlobHat,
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

interface SwayNode {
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

interface BobbingProp {
  obj: THREE.Object3D
  baseY: number
  baseRotX: number
  baseRotZ: number
  bobAmp: number
  tiltAmp: number
  speed: number
  phase: number
}

interface FallingParticle {
  mesh: THREE.Mesh
  baseX: number
  baseZ: number
  minY: number
  maxY: number
  speed: number
  swirlRadius: number
  swirlSpeed: number
  tumbleSpeed: number
  phase: number
}

interface LeapingMarlinRig {
  pivot: THREE.Group
  tail: THREE.Object3D
  splashRing: THREE.Mesh
  centerX: number
  centerZ: number
  headingY: number
  arcRadius: number
  peakHeight: number
  cycleSec: number
  leapDurationSec: number
  phaseOffset: number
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
  petalGeo: THREE.BufferGeometry
  snowflakeGeo: THREE.BufferGeometry
  lotusPadGeo: THREE.BufferGeometry
  codFishGeo: THREE.BufferGeometry
  buntingFlagGeo: THREE.BufferGeometry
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
  // 🇨🇳 千岛湖材质
  bambooCulmMat: THREE.MeshStandardMaterial
  bambooNodeMat: THREE.MeshStandardMaterial
  bambooLeafMat: THREE.MeshStandardMaterial
  willowLeafMat: THREE.MeshStandardMaterial
  huiPlasterMat: THREE.MeshStandardMaterial
  huiSlateRoofMat: THREE.MeshStandardMaterial
  vermilionLacquerMat: THREE.MeshStandardMaterial
  lotusPadMat: THREE.MeshStandardMaterial
  lotusPinkMat: THREE.MeshStandardMaterial
  wupengCanopyMat: THREE.MeshStandardMaterial
  // 🇯🇵 濑户内海材质
  sakuraBarkMat: THREE.MeshStandardMaterial
  sakuraPinkLightMat: THREE.MeshStandardMaterial
  sakuraPinkDeepMat: THREE.MeshStandardMaterial
  sakuraWhiteMat: THREE.MeshStandardMaterial
  sakuraPetalMat: THREE.MeshStandardMaterial
  toriiRedMat: THREE.MeshStandardMaterial
  toriiDarkMat: THREE.MeshStandardMaterial
  shojiGlowMat: THREE.MeshStandardMaterial
  koinoRedMat: THREE.MeshStandardMaterial
  koinoBlueMat: THREE.MeshStandardMaterial
  graniteStoneMat: THREE.MeshStandardMaterial
  // 🇳🇴 罗弗敦材质
  nordicRedMat: THREE.MeshStandardMaterial
  snowWhiteMat: THREE.MeshStandardMaterial
  fjordCragMat: THREE.MeshStandardMaterial
  nordicPineMat: THREE.MeshStandardMaterial
  iceFloeTopMat: THREE.MeshStandardMaterial
  iceFloeKeelMat: THREE.MeshStandardMaterial
  silverFishMat: THREE.MeshStandardMaterial
  snowflakeMat: THREE.MeshStandardMaterial
  // 🇬🇷 圣托里尼材质
  aegeanWhiteMat: THREE.MeshStandardMaterial
  santoriniCobaltMat: THREE.MeshStandardMaterial
  terracottaPotMat: THREE.MeshStandardMaterial
  bougainvilleaMat: THREE.MeshStandardMaterial
  bougainvilleaDeepMat: THREE.MeshStandardMaterial
  cypressGreenMat: THREE.MeshStandardMaterial
  oliveLeafMat: THREE.MeshStandardMaterial
  aegeanStripeMat: THREE.MeshStandardMaterial
  volcanicRockMat: THREE.MeshStandardMaterial
  // 🇺🇸 佛罗里达礁岛材质
  lighthouseStripeMat: THREE.MeshStandardMaterial
  lighthouseBeamMat: THREE.MeshBasicMaterial
  yachtHullMat: THREE.MeshStandardMaterial
  yachtTealMat: THREE.MeshStandardMaterial
  yachtGlassMat: THREE.MeshStandardMaterial
  keyLimeLeafMat: THREE.MeshStandardMaterial
  keyLimeFruitMat: THREE.MeshStandardMaterial
  marlinBackMat: THREE.MeshStandardMaterial
  marlinBellyMat: THREE.MeshStandardMaterial
  pelicanWhiteMat: THREE.MeshStandardMaterial
  pelicanBeakMat: THREE.MeshStandardMaterial
  splashRingMat: THREE.MeshBasicMaterial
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

function bakeShojiLatticeTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(128, 128, (ctx, w, h) => {
    ctx.fillStyle = '#fff5d6'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#4a3220'
    ctx.lineWidth = 6
    ctx.strokeRect(3, 3, w - 6, h - 6)
    ctx.lineWidth = 3.5
    for (let i = 1; i < 4; i += 1) {
      const p = (i / 4) * w
      ctx.beginPath()
      ctx.moveTo(p, 0)
      ctx.lineTo(p, h)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(0, p)
      ctx.lineTo(w, p)
      ctx.stroke()
    }
  })
}

function bakeLighthouseSpiralTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(256, 256, (ctx, w, h) => {
    ctx.fillStyle = '#fffaf4'
    ctx.fillRect(0, 0, w, h)
    ctx.fillStyle = '#dc2626'
    const bandW = 52
    for (let x = -h * 1.5; x < w + h * 1.5; x += bandW * 2.2) {
      ctx.beginPath()
      ctx.moveTo(x, h)
      ctx.lineTo(x + bandW, h)
      ctx.lineTo(x + bandW + h * 0.72, 0)
      ctx.lineTo(x + h * 0.72, 0)
      ctx.closePath()
      ctx.fill()
    }
  })
}

function bakeNordicPlankTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(128, 128, (ctx, w, h) => {
    ctx.fillStyle = '#9f1d22'
    ctx.fillRect(0, 0, w, h)
    ctx.fillStyle = 'rgba(20, 4, 6, 0.22)'
    for (let x = 0; x < w; x += 16) {
      ctx.fillRect(x, 0, 2, h)
    }
    ctx.fillStyle = 'rgba(255, 220, 200, 0.06)'
    for (let x = 4; x < w; x += 16) {
      ctx.fillRect(x, 0, 4, h)
    }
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

  // 区域特色轻量共享粒子/装饰几何体
  const petalShape = new THREE.Shape()
  petalShape.moveTo(0, 0.085)
  petalShape.quadraticCurveTo(0.065, 0.02, 0.032, -0.075)
  petalShape.lineTo(0, -0.045)
  petalShape.lineTo(-0.032, -0.075)
  petalShape.quadraticCurveTo(-0.065, 0.02, 0, 0.085)
  const petalGeo = new THREE.ShapeGeometry(petalShape, 4)

  const snowflakeGeo = new THREE.OctahedronGeometry(0.058, 0)
  snowflakeGeo.scale(1.15, 0.36, 1.15)

  const lotusPadGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.028, 14, 1, false, 0.22, TAU - 0.44)

  const codFishGeo = new THREE.ConeGeometry(0.065, 0.38, 6)
  codFishGeo.scale(0.55, 1, 1)

  const buntingShape = new THREE.Shape()
  buntingShape.moveTo(-0.12, 0)
  buntingShape.lineTo(0.12, 0)
  buntingShape.lineTo(0, -0.24)
  buntingShape.closePath()
  const buntingFlagGeo = new THREE.ShapeGeometry(buntingShape)

  const hazardTex = bakeHazardStripeTexture()
  const blueprintTex = bakeBlueprintTexture()
  const clockTex = bakeClockFaceTexture()
  const coralStripeTex = bakeStripedAwningTexture('#fb7185')
  const mintStripeTex = bakeStripedAwningTexture('#2dd4bf')
  const sunnyStripeTex = bakeStripedAwningTexture('#fbbf24')
  const aegeanStripeTex = bakeStripedAwningTexture('#1d4ed8')
  const shojiTex = bakeShojiLatticeTexture()
  const lighthouseSpiralTex = bakeLighthouseSpiralTexture()
  const nordicPlankTex = bakeNordicPlankTexture()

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
    petalGeo,
    snowflakeGeo,
    lotusPadGeo,
    codFishGeo,
    buntingFlagGeo,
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
    // 🇨🇳 千岛湖 · 烟雨江南湾
    bambooCulmMat: new THREE.MeshStandardMaterial({
      color: '#5fa852',
      roughness: 0.52,
      metalness: 0.04,
    }),
    bambooNodeMat: new THREE.MeshStandardMaterial({
      color: '#3c6e35',
      roughness: 0.64,
    }),
    bambooLeafMat: new THREE.MeshStandardMaterial({
      color: '#2f854a',
      emissive: '#14532d',
      emissiveIntensity: 0.12,
      roughness: 0.58,
      side: THREE.DoubleSide,
    }),
    willowLeafMat: new THREE.MeshStandardMaterial({
      color: '#6ec97a',
      emissive: '#166534',
      emissiveIntensity: 0.1,
      roughness: 0.62,
      side: THREE.DoubleSide,
    }),
    huiPlasterMat: new THREE.MeshStandardMaterial({
      color: '#f6f7f5',
      roughness: 0.82,
      metalness: 0.02,
    }),
    huiSlateRoofMat: new THREE.MeshStandardMaterial({
      color: '#25303d',
      roughness: 0.68,
      metalness: 0.12,
    }),
    vermilionLacquerMat: new THREE.MeshStandardMaterial({
      color: '#c9362b',
      emissive: '#7f1d1d',
      emissiveIntensity: 0.12,
      roughness: 0.34,
      metalness: 0.08,
    }),
    lotusPadMat: new THREE.MeshStandardMaterial({
      color: '#2e8b57',
      roughness: 0.56,
      side: THREE.DoubleSide,
    }),
    lotusPinkMat: new THREE.MeshStandardMaterial({
      color: '#f9a8d4',
      emissive: '#ec4899',
      emissiveIntensity: 0.18,
      roughness: 0.44,
      side: THREE.DoubleSide,
    }),
    wupengCanopyMat: new THREE.MeshStandardMaterial({
      color: '#1f2937',
      roughness: 0.86,
      side: THREE.DoubleSide,
    }),
    // 🇯🇵 濑户内海 · 樱花渔港
    sakuraBarkMat: new THREE.MeshStandardMaterial({
      color: '#4a3531',
      roughness: 0.88,
    }),
    sakuraPinkLightMat: new THREE.MeshStandardMaterial({
      color: '#fbcfe8',
      emissive: '#f472b6',
      emissiveIntensity: 0.16,
      roughness: 0.68,
    }),
    sakuraPinkDeepMat: new THREE.MeshStandardMaterial({
      color: '#f472b6',
      emissive: '#db2777',
      emissiveIntensity: 0.14,
      roughness: 0.66,
    }),
    sakuraWhiteMat: new THREE.MeshStandardMaterial({
      color: '#fff1f5',
      emissive: '#fbcfe8',
      emissiveIntensity: 0.16,
      roughness: 0.66,
    }),
    sakuraPetalMat: new THREE.MeshStandardMaterial({
      color: '#fbcfe8',
      emissive: '#f472b6',
      emissiveIntensity: 0.28,
      roughness: 0.45,
      side: THREE.DoubleSide,
    }),
    toriiRedMat: new THREE.MeshStandardMaterial({
      color: '#dc2626',
      emissive: '#991b1b',
      emissiveIntensity: 0.18,
      roughness: 0.38,
      metalness: 0.06,
    }),
    toriiDarkMat: new THREE.MeshStandardMaterial({
      color: '#1e1f24',
      roughness: 0.64,
      metalness: 0.14,
    }),
    shojiGlowMat: new THREE.MeshStandardMaterial({
      color: shojiTex ? '#ffffff' : '#fef3c7',
      ...(shojiTex ? { map: shojiTex } : {}),
      emissive: '#fde68a',
      emissiveIntensity: 0.58,
      roughness: 0.5,
    }),
    koinoRedMat: new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#b91c1c',
      emissiveIntensity: 0.18,
      roughness: 0.46,
      side: THREE.DoubleSide,
    }),
    koinoBlueMat: new THREE.MeshStandardMaterial({
      color: '#0ea5e9',
      emissive: '#0369a1',
      emissiveIntensity: 0.18,
      roughness: 0.46,
      side: THREE.DoubleSide,
    }),
    graniteStoneMat: new THREE.MeshStandardMaterial({
      color: '#8e99a6',
      roughness: 0.88,
      metalness: 0.04,
    }),
    // 🇳🇴 罗弗敦 · 极光峡湾
    nordicRedMat: new THREE.MeshStandardMaterial({
      color: nordicPlankTex ? '#ffffff' : '#9f1d22',
      ...(nordicPlankTex ? { map: nordicPlankTex } : {}),
      roughness: 0.72,
      metalness: 0.04,
    }),
    snowWhiteMat: new THREE.MeshStandardMaterial({
      color: '#f8fafc',
      emissive: '#dbeafe',
      emissiveIntensity: 0.18,
      roughness: 0.76,
    }),
    fjordCragMat: new THREE.MeshStandardMaterial({
      color: '#334155',
      roughness: 0.9,
      metalness: 0.08,
    }),
    nordicPineMat: new THREE.MeshStandardMaterial({
      color: '#165336',
      roughness: 0.78,
    }),
    iceFloeTopMat: new THREE.MeshStandardMaterial({
      color: '#f0f9ff',
      emissive: '#bae6fd',
      emissiveIntensity: 0.24,
      roughness: 0.34,
      metalness: 0.08,
    }),
    iceFloeKeelMat: new THREE.MeshStandardMaterial({
      color: '#38bdf8',
      emissive: '#0284c7',
      emissiveIntensity: 0.28,
      roughness: 0.18,
      transparent: true,
      opacity: 0.84,
    }),
    silverFishMat: new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      emissive: '#64748b',
      emissiveIntensity: 0.14,
      roughness: 0.26,
      metalness: 0.62,
    }),
    snowflakeMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#e0f2fe',
      emissiveIntensity: 0.65,
      roughness: 0.25,
    }),
    // 🇬🇷 圣托里尼 · 爱琴海崖港
    aegeanWhiteMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#f1f5f9',
      emissiveIntensity: 0.08,
      roughness: 0.72,
    }),
    santoriniCobaltMat: new THREE.MeshStandardMaterial({
      color: '#1d4ed8',
      emissive: '#1e3a8a',
      emissiveIntensity: 0.22,
      roughness: 0.34,
      metalness: 0.1,
    }),
    terracottaPotMat: new THREE.MeshStandardMaterial({
      color: '#d96543',
      roughness: 0.78,
    }),
    bougainvilleaMat: new THREE.MeshStandardMaterial({
      color: '#ec4899',
      emissive: '#be185d',
      emissiveIntensity: 0.24,
      roughness: 0.56,
    }),
    bougainvilleaDeepMat: new THREE.MeshStandardMaterial({
      color: '#db2777',
      emissive: '#9d174d',
      emissiveIntensity: 0.22,
      roughness: 0.58,
    }),
    cypressGreenMat: new THREE.MeshStandardMaterial({
      color: '#195434',
      roughness: 0.74,
    }),
    oliveLeafMat: new THREE.MeshStandardMaterial({
      color: '#88a88b',
      roughness: 0.72,
    }),
    aegeanStripeMat: new THREE.MeshStandardMaterial({
      color: aegeanStripeTex ? '#ffffff' : '#1d4ed8',
      ...(aegeanStripeTex ? { map: aegeanStripeTex } : {}),
      roughness: 0.56,
      side: THREE.DoubleSide,
    }),
    volcanicRockMat: new THREE.MeshStandardMaterial({
      color: '#57534e',
      roughness: 0.92,
      metalness: 0.04,
    }),
    // 🇺🇸 佛罗里达 · 落日海明威港
    lighthouseStripeMat: new THREE.MeshStandardMaterial({
      color: lighthouseSpiralTex ? '#ffffff' : '#dc2626',
      ...(lighthouseSpiralTex ? { map: lighthouseSpiralTex } : {}),
      roughness: 0.46,
      metalness: 0.06,
    }),
    lighthouseBeamMat: new THREE.MeshBasicMaterial({
      color: '#fde68a',
      transparent: true,
      opacity: 0.26,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
    yachtHullMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.28,
      metalness: 0.08,
    }),
    yachtTealMat: new THREE.MeshStandardMaterial({
      color: '#0d9488',
      emissive: '#115e59',
      emissiveIntensity: 0.12,
      roughness: 0.34,
      metalness: 0.14,
    }),
    yachtGlassMat: new THREE.MeshStandardMaterial({
      color: '#0f172a',
      emissive: '#1e3a5f',
      emissiveIntensity: 0.24,
      roughness: 0.14,
      metalness: 0.42,
    }),
    keyLimeLeafMat: new THREE.MeshStandardMaterial({
      color: '#4ea832',
      roughness: 0.64,
    }),
    keyLimeFruitMat: new THREE.MeshStandardMaterial({
      color: '#bef264',
      emissive: '#84cc16',
      emissiveIntensity: 0.2,
      roughness: 0.36,
    }),
    marlinBackMat: new THREE.MeshStandardMaterial({
      color: '#1d4ed8',
      emissive: '#1e40af',
      emissiveIntensity: 0.22,
      roughness: 0.22,
      metalness: 0.52,
    }),
    marlinBellyMat: new THREE.MeshStandardMaterial({
      color: '#e2e8f0',
      emissive: '#94a3b8',
      emissiveIntensity: 0.18,
      roughness: 0.2,
      metalness: 0.62,
    }),
    pelicanWhiteMat: new THREE.MeshStandardMaterial({
      color: '#f8fafc',
      roughness: 0.58,
    }),
    pelicanBeakMat: new THREE.MeshStandardMaterial({
      color: '#f59e0b',
      roughness: 0.42,
    }),
    splashRingMat: new THREE.MeshBasicMaterial({
      color: '#e0f2fe',
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
      side: THREE.DoubleSide,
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
  swayNodes?: SwayNode[]
  bobbingProps?: BobbingProp[]
  fallingParticles?: FallingParticle[]
  auroraUniforms?: { uTime: { value: number } }
  leapingMarlin?: LeapingMarlinRig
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

/** 2c. 🌾 海风牧场（'farm'） */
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

/** 专属主题在建核心线索（兼容历史小镇施工岛） */
function buildConstructionCenterpiece(
  key: string,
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

  const key: string = placement.landmarkKey ?? 'qiandaohu'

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
// 4. 全球 5 大特色筹备钓场 3D 区域实景微缩景观（Regional 3D Dioramas）
//    - qiandaohu   🇨🇳 千岛湖 · 烟雨江南湾
//    - setouchi    🇯🇵 濑户内海 · 樱花渔港
//    - lofoten     🇳🇴 罗弗敦 · 极光峡湾
//    - santorini   🇬🇷 圣托里尼 · 爱琴海崖港
//    - floridakeys 🇺🇸 佛罗里达 · 落日海明威港
// ============================================================================

/** 非热带海岸浅滩礁石圈（花岗岩 / 火山玄武岩 / 江南青石，替代热带珊瑚） */
function buildRegionalShoreRocks(
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  rockMat: THREE.Material,
  cache: SharedLandmarkCache,
  count = 14,
  scaleBoost = 1.0,
): THREE.Group {
  const group = new THREE.Group()
  const matrices: THREE.Matrix4[] = []
  const dummy = new THREE.Object3D()

  for (let i = 0; i < count * 2 && matrices.length < count; i += 1) {
    const ang = hashUnit(`${placement.id}:rsrA:${i}`, 41) * TAU
    const frac = 0.12 + hashUnit(`${placement.id}:rsrR:${i}`, 43) * 0.72
    const dist = THREE.MathUtils.lerp(placement.radius + 0.25, placement.shoalRadius - 0.6, frac)
    const lx = Math.cos(ang) * dist
    const lz = Math.sin(ang) * dist
    const y = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    if (y < -1.1 || y > 0.12) continue

    const sc = (0.72 + hashUnit(`${placement.id}:rsrS:${i}`, 47) * 0.85) * scaleBoost
    const rotY = hashUnit(`${placement.id}:rsrY:${i}`, 53) * TAU
    dummy.position.set(lx, y - 0.04, lz)
    dummy.rotation.set(0, rotY, 0)
    dummy.scale.set(sc * 1.15, sc * 0.68, sc * 0.92)
    dummy.updateMatrix()
    matrices.push(dummy.matrix.clone())
  }

  if (matrices.length > 0) {
    const inst = new THREE.InstancedMesh(cache.reefBoulder, rockMat, matrices.length)
    for (let i = 0; i < matrices.length; i += 1) inst.setMatrixAt(i, matrices[i])
    inst.castShadow = true
    inst.receiveShadow = true
    group.add(inst)
  }
  return group
}

/** 轻量局部施工脚手架（仅包覆主建筑一侧或上檐，保留 90% 地标主体清晰展示） */
function buildPartialScaffolding(
  x: number,
  y: number,
  z: number,
  w: number,
  d: number,
  h: number,
  poleMat: THREE.Material,
  plankMat: THREE.Material,
  cache: SharedLandmarkCache,
): { group: THREE.Group; beacon: THREE.Mesh } {
  const g = new THREE.Group()
  g.position.set(x, y, z)
  const hw = w * 0.5
  const hd = d * 0.5
  const midY = h * 0.54
  const corners: Array<[number, number]> = [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ]

  const poleGeo = new THREE.CylinderGeometry(0.048, 0.056, h + 0.28, 6)
  for (const [cx, cz] of corners) {
    const pole = new THREE.Mesh(poleGeo, poleMat)
    pole.position.set(cx, h * 0.5, cz)
    g.add(pole)
  }

  const railEdges: Array<[number, number, number]> = [
    [0, 1, midY],
    [0, 1, h],
    [1, 2, midY],
    [1, 2, h],
    [2, 3, h],
    [3, 0, midY],
    [3, 0, h],
  ]
  for (const [a, b, ry] of railEdges) {
    g.add(
      createStrutBetween(
        new THREE.Vector3(corners[a][0], ry, corners[a][1]),
        new THREE.Vector3(corners[b][0], ry, corners[b][1]),
        0.036,
        poleMat,
        5,
      ),
    )
  }

  // 一侧经典 X 形斜撑
  g.add(
    createStrutBetween(
      new THREE.Vector3(corners[1][0], 0.14, corners[1][1]),
      new THREE.Vector3(corners[2][0], midY, corners[2][1]),
      0.028,
      poleMat,
      5,
    ),
  )
  g.add(
    createStrutBetween(
      new THREE.Vector3(corners[2][0], 0.14, corners[2][1]),
      new THREE.Vector3(corners[1][0], midY, corners[1][1]),
      0.028,
      poleMat,
      5,
    ),
  )

  const plank = new THREE.Mesh(createRoundedSolid(w + 0.18, 0.36, 0.07, 0.03, 0.01), plankMat)
  plank.position.set(0, midY + 0.04, 0)
  g.add(plank)

  const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.115, 9, 7), cache.cautionGlowMat)
  beacon.position.set(hw, h + 0.24, hd)
  g.add(beacon)

  enableShadows(g, true, true)
  return { group: g, beacon }
}

/** 区域筹备通用小道具：蓝图画架 + 交通锥 + 原木垛 + 2 只戴当地特色帽饰的小 Biu 工匠与敲锤火花 */
function attachRegionalConstructionCrew(opts: {
  outer: THREE.Group
  placement: IslandPlacement
  islands: readonly IslandPlacement[]
  mats: AtollMaterialLibrary
  cache: SharedLandmarkCache
  easelPos: [number, number, number]
  cones: Array<[number, number]>
  lumberPos: [number, number, number]
  barricadePos?: [number, number, number]
  builders: Array<{
    color: string
    hat: BiuBlobHat
    x: number
    z: number
    yOverride?: number
    rotY: number
    mode: 'builder' | 'bounce'
    withHammer?: boolean
    scale?: number
    phase: number
  }>
  blobs: TownBlobActor[]
  sparkMotes: SparkMote[]
  cautionLights: THREE.Mesh[]
}): void {
  const { outer, placement, islands, mats, cache, blobs, sparkMotes, cautionLights } = opts

  const placeOnTerrain = (obj: THREE.Object3D, lx: number, lz: number, rotY: number) => {
    const gy = sampleTerrainHeight(placement.x + lx, placement.z + lz, islands)
    obj.position.set(lx, Math.max(0.14, gy - 0.03), lz)
    obj.rotation.y = rotY
    outer.add(obj)
  }

  // 蓝图画架
  const easel = buildBlueprintEasel(mats, cache)
  placeOnTerrain(easel, opts.easelPos[0], opts.easelPos[1], opts.easelPos[2])

  // 亮橙安全锥
  for (const [cx, cz] of opts.cones) {
    placeOnTerrain(buildTrafficCone(cache), cx, cz, cx * 0.7)
  }

  // 堆叠木材 & 补给箱
  const lumberGroup = new THREE.Group()
  const plankGeo = createRoundedSolid(0.98, 0.2, 0.09, 0.02, 0.01)
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 2; col += 1) {
      const p = new THREE.Mesh(plankGeo, row % 2 === 0 ? mats.wood : mats.darkWood)
      p.position.set((row % 2) * 0.04, 0.04 + row * 0.1, col * 0.22 - 0.11)
      p.rotation.y = (row % 2) * 0.08
      lumberGroup.add(p)
    }
  }
  const crate = new THREE.Mesh(cache.crate, mats.wood)
  crate.position.set(0.68, 0.02, -0.1)
  crate.rotation.y = 0.24
  lumberGroup.add(crate)
  enableShadows(lumberGroup, true, true)
  placeOnTerrain(lumberGroup, opts.lumberPos[0], opts.lumberPos[1], opts.lumberPos[2])

  if (opts.barricadePos) {
    const bar = buildSawhorseBarricade(mats, cache)
    placeOnTerrain(bar.group, opts.barricadePos[0], opts.barricadePos[1], opts.barricadePos[2])
    cautionLights.push(bar.warningLamp)
  }

  // 2 只佩戴当地标志性帽饰的 3D 小 Biu 工匠
  for (let i = 0; i < opts.builders.length; i += 1) {
    const cfg = opts.builders[i]
    const gy =
      cfg.yOverride !== undefined
        ? cfg.yOverride
        : Math.max(0.22, sampleTerrainHeight(placement.x + cfg.x, placement.z + cfg.z, islands) - 0.02)
    const rig = createBiuBlobCharacter({
      color: cfg.color,
      hat: cfg.hat,
      withHammer: cfg.withHammer ?? cfg.mode === 'builder',
      mats,
      scale: cfg.scale ?? 0.94,
      seed: placement.seed + i * 0.47,
    })
    rig.root.position.set(cfg.x, gy, cfg.z)
    rig.root.rotation.y = cfg.rotY
    outer.add(rig.root)

    blobs.push({
      rig,
      mode: cfg.mode,
      baseX: cfg.x,
      baseY: gy,
      baseZ: cfg.z,
      baseRotY: cfg.rotY,
      phase: cfg.phase,
      speed: cfg.mode === 'builder' ? 4.35 : 3.1,
      strollRadius: 0,
    })

    if (cfg.mode === 'builder') {
      const strikeX = cfg.x + Math.sin(cfg.rotY) * 0.52
      const strikeZ = cfg.z + Math.cos(cfg.rotY) * 0.52
      for (let s = 0; s < 4; s += 1) {
        const ang = (s / 4) * TAU + i * 0.7
        const spark = new THREE.Mesh(
          cache.sparkOcta,
          s % 2 === 0 ? cache.sparkGoldMat : cache.sparkWoodMat,
        )
        spark.position.set(strikeX, gy + 0.42, strikeZ)
        outer.add(spark)
        sparkMotes.push({
          mesh: spark,
          originX: strikeX,
          originY: gy + 0.36,
          originZ: strikeZ,
          dirX: Math.cos(ang) * 0.34,
          dirZ: Math.sin(ang) * 0.34,
          phaseOffset: cfg.phase + s * 0.35,
        })
      }
    }
  }
}

/** 🇨🇳 4a. 千岛湖 · 烟雨江南湾（'qiandaohu'） */
function buildQiandaohuDiorama(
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

  const blobs: TownBlobActor[] = []
  const sparkMotes: SparkMote[] = []
  const steamPuffs: SteamPuff[] = []
  const cautionLights: THREE.Mesh[] = []
  const lanternSwings: THREE.Object3D[] = []
  const swayNodes: SwayNode[] = []
  const bobbingProps: BobbingProp[] = []

  // 青石岸边卵石（替代珊瑚）
  outer.add(buildRegionalShoreRocks(placement, islands, cache.graniteStoneMat, cache, 12, 0.92))

  // 1. 徽派江南水榭凉亭（白墙黛瓦马头墙 + 朱红漆柱 + 重檐翘角飞檐 + 大红灯笼）
  const pav = new THREE.Group()
  pav.position.set(-0.2, 0, -0.55)
  group.add(pav)

  // 青石台基（深埋入地形防悬空）
  const plinth = new THREE.Mesh(
    createRoundedSolid(3.35, 2.9, 1.32, 0.16, 0.03),
    cache.graniteStoneMat,
  )
  plinth.position.set(0, -1.04, 0)
  pav.add(plinth)

  // 阶梯青石踏步
  const stepMesh = new THREE.Mesh(
    createRoundedSolid(1.42, 0.56, 0.22, 0.04, 0.015),
    cache.plazaStoneMat,
  )
  stepMesh.position.set(0, 0.06, 1.56)
  pav.add(stepMesh)

  // 后侧经典徽派白墙马头墙（三级阶梯山墙 + 黛瓦翘顶 + 圆形月亮门洞意象）
  const wallTiers: Array<[number, number, number, number]> = [
    [0, 1.35, 1.75, 2.55],
    [-1.12, 1.05, 0.72, 1.98],
    [1.12, 1.05, 0.72, 1.98],
  ]
  for (const [wx, wy, ww, wh] of wallTiers) {
    const wMesh = new THREE.Mesh(createRoundedSolid(ww, 0.28, wh, 0.03, 0.015), cache.huiPlasterMat)
    wMesh.position.set(wx, 0.24, -1.16)
    pav.add(wMesh)
    // 黛瓦马头墙翘檐帽
    const cap = new THREE.Mesh(createRoundedSolid(ww + 0.24, 0.44, 0.14, 0.03, 0.015), cache.huiSlateRoofMat)
    cap.position.set(wx, 0.24 + wh, -1.16)
    pav.add(cap)
    // 墙檐两端微翘脊饰
    for (const dir of [-1, 1]) {
      const tip = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.16, 0.36), cache.huiSlateRoofMat)
      tip.position.set(wx + dir * (ww * 0.5 + 0.08), 0.36 + wh, -1.16)
      tip.rotation.z = dir * 0.36
      pav.add(tip)
    }
    void wy
  }
  // 白墙中央圆形月亮门框（深木圆环 + 淡暖影壁）
  const moonRing = new THREE.Mesh(new THREE.TorusGeometry(0.56, 0.065, 8, 22), mats.darkWood)
  moonRing.position.set(0, 1.24, -1.01)
  pav.add(moonRing)
  const moonInner = new THREE.Mesh(new THREE.CircleGeometry(0.52, 20), cache.creamTrimMat)
  moonInner.position.set(0, 1.24, -1.015)
  pav.add(moonInner)

  // 4 根朱红漆柱 + 青石柱础
  const pillarCoords: Array<[number, number]> = [
    [-1.15, 0.98],
    [1.15, 0.98],
    [-1.15, -0.78],
    [1.15, -0.78],
  ]
  const pillarGeo = new THREE.CylinderGeometry(0.105, 0.12, 2.02, 10)
  const drumGeo = new THREE.CylinderGeometry(0.16, 0.19, 0.22, 10)
  for (const [px, pz] of pillarCoords) {
    const drum = new THREE.Mesh(drumGeo, cache.graniteStoneMat)
    drum.position.set(px, 0.35, pz)
    pav.add(drum)
    const pillar = new THREE.Mesh(pillarGeo, cache.vermilionLacquerMat)
    pillar.position.set(px, 1.38, pz)
    pav.add(pillar)
  }

  // 朱红额枋横梁与飞檐斗拱层
  const beamFront = new THREE.Mesh(createRoundedSolid(2.55, 0.16, 0.2, 0.03, 0.01), cache.vermilionLacquerMat)
  beamFront.position.set(0, 2.24, 0.98)
  pav.add(beamFront)
  for (const sx of [-1.15, 1.15]) {
    const sideBeam = new THREE.Mesh(createRoundedSolid(0.16, 1.92, 0.2, 0.03, 0.01), cache.vermilionLacquerMat)
    sideBeam.position.set(sx, 2.24, 0.1)
    pav.add(sideBeam)
  }

  // 下层重檐黛瓦攒尖顶（宽大飘逸）
  const lowerRoof = new THREE.Mesh(new THREE.ConeGeometry(2.58, 0.92, 4), cache.huiSlateRoofMat)
  lowerRoof.position.set(0, 2.74, 0.1)
  lowerRoof.rotation.y = Math.PI * 0.25
  pav.add(lowerRoof)

  // 四角翘起飞檐翅角
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * TAU + Math.PI * 0.25
    const wing = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.1, 0.26), cache.huiSlateRoofMat)
    wing.position.set(Math.cos(a) * 1.84, 2.42, 0.1 + Math.sin(a) * 1.84)
    wing.rotation.y = -a
    wing.rotation.z = 0.42
    pav.add(wing)
  }

  // 上层收束二层小檐 + 金色宝顶葫芦
  const upperDrum = new THREE.Mesh(new THREE.BoxGeometry(1.38, 0.48, 1.38), cache.vermilionLacquerMat)
  upperDrum.position.set(0, 3.24, 0.1)
  pav.add(upperDrum)
  const upperRoof = new THREE.Mesh(new THREE.ConeGeometry(1.68, 0.92, 4), cache.huiSlateRoofMat)
  upperRoof.position.set(0, 3.84, 0.1)
  upperRoof.rotation.y = Math.PI * 0.25
  pav.add(upperRoof)
  const finialBase = new THREE.Mesh(new THREE.SphereGeometry(0.16, 10, 8), cache.goldMat)
  finialBase.position.set(0, 4.35, 0.1)
  pav.add(finialBase)
  const finialTip = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.34, 8), cache.goldMat)
  finialTip.position.set(0, 4.6, 0.1)
  pav.add(finialTip)

  // 檐下 2 盏摇曳江南大红丝绸灯笼
  for (const lx of [-0.62, 0.62]) {
    const swing = new THREE.Group()
    swing.position.set(lx, 2.26, 1.08)
    const cord = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.22, 5), cache.goldMat)
    cord.position.y = -0.11
    swing.add(cord)
    const body = new THREE.Mesh(new THREE.SphereGeometry(0.18, 12, 10), cache.vermilionLacquerMat)
    body.scale.set(1.0, 1.24, 1.0)
    body.position.y = -0.34
    swing.add(body)
    const glowCore = new THREE.Mesh(new THREE.SphereGeometry(0.13, 8, 6), lanternMat)
    glowCore.position.y = -0.34
    swing.add(glowCore)
    const capT = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.11, 0.06, 8), cache.goldMat)
    capT.position.y = -0.16
    swing.add(capT)
    const tassel = new THREE.Mesh(new THREE.ConeGeometry(0.045, 0.22, 6), cache.vermilionLacquerMat)
    tassel.position.y = -0.62
    swing.add(tassel)
    pav.add(swing)
    lanternSwings.push(swing)
  }

  // 右翼轻巧翠竹脚手架（体现江南筹备修缮感，丝毫不挡亭台）
  const bambooScaff = buildPartialScaffolding(
    1.58,
    0.24,
    0.35,
    1.28,
    1.55,
    2.45,
    cache.bambooCulmMat,
    mats.wood,
    cache,
  )
  pav.add(bambooScaff.group)
  cautionLights.push(bambooScaff.beacon)

  // 2. 太湖假山石（置于水榭左前侧）
  const taihu = new THREE.Group()
  const rockA = new THREE.Mesh(createOrganicBlobGeometry(0.56, 2.1, 1.38, 0.24), cache.graniteStoneMat)
  rockA.position.set(0, 0.56, 0)
  taihu.add(rockA)
  const rockB = new THREE.Mesh(createOrganicBlobGeometry(0.36, 4.7, 1.15, 0.22), cache.graniteStoneMat)
  rockB.position.set(0.34, 0.34, 0.22)
  taihu.add(rockB)
  enableShadows(taihu, true, true)
  const taihuY = sampleTerrainHeight(placement.x - 2.28, placement.z + 0.65, islands)
  taihu.position.set(-2.28, Math.max(0.18, taihuY - 0.06), 0.65)
  outer.add(taihu)

  // 3. 摇曳翠竹林（左右后方 2 簇竹林，分节竹竿 + 层叠竹叶簇 — 零椰子树！）
  const bambooGroves: Array<{ cx: number; cz: number; count: number; seedOff: number }> = [
    { cx: -2.95, cz: -1.65, count: 6, seedOff: 1.1 },
    { cx: 2.85, cz: -1.55, count: 6, seedOff: 3.7 },
  ]
  const culmSegGeo = new THREE.CylinderGeometry(0.068, 0.076, 0.68, 7)
  const nodeRingGeo = new THREE.TorusGeometry(0.076, 0.015, 5, 10)
  const leafClusterGeo = new THREE.ConeGeometry(0.42, 0.96, 6)
  leafClusterGeo.scale(1.25, 0.55, 0.72)

  for (const grove of bambooGroves) {
    for (let i = 0; i < grove.count; i += 1) {
      const ang = (i / grove.count) * TAU + grove.seedOff
      const rad = 0.25 + (i % 3) * 0.34
      const bx = grove.cx + Math.cos(ang) * rad
      const bz = grove.cz + Math.sin(ang) * rad
      const gy = sampleTerrainHeight(placement.x + bx, placement.z + bz, islands)
      if (gy < 0.08) continue

      const culmPivot = new THREE.Group()
      culmPivot.position.set(bx, gy - 0.08, bz)
      const tiltX = (hashUnit(`${placement.id}:bmx:${i}:${grove.seedOff}`) - 0.5) * 0.16
      const tiltZ = (hashUnit(`${placement.id}:bmz:${i}:${grove.seedOff}`) - 0.5) * 0.16
      culmPivot.rotation.set(tiltX, ang, tiltZ)

      const segs = 4 + (i % 3)
      for (let s = 0; s < segs; s += 1) {
        const seg = new THREE.Mesh(culmSegGeo, cache.bambooCulmMat)
        seg.position.y = s * 0.66 + 0.34
        seg.scale.setScalar(1 - s * 0.05)
        culmPivot.add(seg)
        const ring = new THREE.Mesh(nodeRingGeo, cache.bambooNodeMat)
        ring.rotation.x = Math.PI * 0.5
        ring.position.y = (s + 1) * 0.66
        ring.scale.setScalar(1 - s * 0.05)
        culmPivot.add(ring)
      }
      // 顶部 3 簇飘逸翠竹叶
      const topH = segs * 0.66
      for (let l = 0; l < 3; l += 1) {
        const la = (l / 3) * TAU + i
        const leaf = new THREE.Mesh(leafClusterGeo, cache.bambooLeafMat)
        leaf.position.set(Math.cos(la) * 0.32, topH - l * 0.26, Math.sin(la) * 0.32)
        leaf.rotation.set(0.32, la, 0.45)
        culmPivot.add(leaf)
      }
      enableShadows(culmPivot, true, true)
      outer.add(culmPivot)
      swayNodes.push({
        obj: culmPivot,
        baseRotX: tiltX,
        baseRotY: ang,
        baseRotZ: tiltZ,
        ampX: 0.045,
        ampY: 0,
        ampZ: 0.055,
        speed: 1.45 + (i % 3) * 0.2,
        phase: i * 0.8 + grove.seedOff,
      })
    }
  }

  // 4. 岸边婆娑垂柳（曲干 + 柳冠 + 10 缕随风轻摆的细长垂柳枝条）
  const willowX = -3.25
  const willowZ = 1.05
  const willowGy = Math.max(0.22, sampleTerrainHeight(placement.x + willowX, placement.z + willowZ, islands))
  const willow = new THREE.Group()
  willow.position.set(willowX, willowGy - 0.08, willowZ)
  const wCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.25, 0),
    new THREE.Vector3(-0.18, 0.95, 0.14),
    new THREE.Vector3(0.22, 1.95, 0.32),
    new THREE.Vector3(0.42, 2.55, 0.45),
  ])
  willow.add(new THREE.Mesh(createTaperedTubeGeometry(wCurve, 9, 7, 0.24, 0.11, 0.03, 5), mats.darkWood))
  const willowCrown = new THREE.Group()
  willowCrown.position.set(0.42, 2.65, 0.45)
  const canopyOffsets: Array<[number, number, number, number]> = [
    [0, 0.28, 0, 0.96],
    [-0.65, 0.05, 0.25, 0.72],
    [0.68, 0.08, -0.18, 0.75],
    [0.12, 0.12, 0.62, 0.68],
  ]
  for (const [cx, cy, cz, r] of canopyOffsets) {
    const puff = new THREE.Mesh(createOrganicBlobGeometry(r, cx * 4 + cz, 0.68, 0.14), cache.willowLeafMat)
    puff.position.set(cx, cy, cz)
    willowCrown.add(puff)
  }
  const tendrilGeo = new THREE.CylinderGeometry(0.018, 0.042, 1.55, 5)
  tendrilGeo.translate(0, -0.78, 0)
  for (let i = 0; i < 10; i += 1) {
    const a = (i / 10) * TAU
    const r = 0.56 + (i % 2) * 0.28
    const tendril = new THREE.Mesh(tendrilGeo, cache.willowLeafMat)
    tendril.position.set(Math.cos(a) * r, -0.04, Math.sin(a) * r)
    willowCrown.add(tendril)
    swayNodes.push({
      obj: tendril,
      baseRotX: 0,
      baseRotY: 0,
      baseRotZ: 0,
      ampX: 0.09,
      ampY: 0,
      ampZ: 0.13,
      speed: 1.65 + (i % 3) * 0.18,
      phase: i * 0.65,
    })
  }
  willow.add(willowCrown)
  enableShadows(willow, true, true)
  outer.add(willow)

  // 5. 江南青石小拱桥（跨过南西浅水湾）
  const bridge = new THREE.Group()
  bridge.position.set(-2.25, 0.02, 3.65)
  bridge.rotation.y = 0.58
  const bridgeSegs = 9
  const archSpan = 3.2
  const archH = 0.92
  const slabGeo = createRoundedSolid(0.46, 1.18, 0.14, 0.03, 0.01)
  const postGeo = new THREE.CylinderGeometry(0.045, 0.052, 0.44, 6)
  for (let i = 0; i < bridgeSegs; i += 1) {
    const t = (i + 0.5) / bridgeSegs
    const bx = (t - 0.5) * archSpan
    const by = Math.sin(t * Math.PI) * archH
    const slope = Math.cos(t * Math.PI) * (archH * Math.PI / archSpan)
    const slab = new THREE.Mesh(slabGeo, cache.plazaStoneMat)
    slab.position.set(bx, by, 0)
    slab.rotation.z = Math.atan(slope)
    bridge.add(slab)
    if (i % 2 === 0) {
      for (const rz of [-0.52, 0.52]) {
        const post = new THREE.Mesh(postGeo, cache.graniteStoneMat)
        post.position.set(bx, by + 0.28, rz)
        bridge.add(post)
        const ball = new THREE.Mesh(new THREE.SphereGeometry(0.06, 7, 6), cache.creamTrimMat)
        ball.position.set(bx, by + 0.52, rz)
        bridge.add(ball)
      }
    }
  }
  // 拱桥石墩扎根水底
  for (const dir of [-1, 1]) {
    const pier = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.85, 1.24), cache.graniteStoneMat)
    pier.position.set(dir * (archSpan * 0.48), -0.32, 0)
    bridge.add(pier)
  }
  enableShadows(bridge, true, true)
  outer.add(bridge)

  // 6. 摇曳在水面的江南黑篷乌篷船（船身 + 弧形黑竹篷 + 摇橹桨 + 暖黄船头小灯笼）
  const wupeng = new THREE.Group()
  wupeng.position.set(2.55, 0.09, 4.35)
  wupeng.rotation.y = -0.62
  const hullPts = [
    new THREE.Vector2(0.01, -1.25),
    new THREE.Vector2(0.32, -0.82),
    new THREE.Vector2(0.46, 0.0),
    new THREE.Vector2(0.34, 0.84),
    new THREE.Vector2(0.01, 1.28),
  ]
  const hullGeo = new THREE.LatheGeometry(hullPts, 10)
  hullGeo.rotateX(Math.PI * 0.5)
  hullGeo.scale(1.0, 0.46, 1.0)
  const hull = new THREE.Mesh(hullGeo, mats.darkWood)
  hull.position.y = 0.04
  wupeng.add(hull)
  // 标志性乌黑拱形竹编船篷
  const canopy = new THREE.Mesh(
    new THREE.CylinderGeometry(0.42, 0.44, 1.24, 12, 1, true, -Math.PI * 0.5, Math.PI),
    cache.wupengCanopyMat,
  )
  canopy.rotation.x = Math.PI * 0.5
  canopy.rotation.z = Math.PI * 0.5
  canopy.position.set(0, 0.14, -0.05)
  wupeng.add(canopy)
  // 船尾摇橹木桨
  const oar = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.032, 1.45, 6), mats.wood)
  oar.position.set(0.24, 0.24, -1.15)
  oar.rotation.set(1.18, 0.22, -0.18)
  wupeng.add(oar)
  // 船头暖黄小灯笼
  const bowLantern = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 6), lanternMat)
  bowLantern.position.set(0, 0.42, 1.12)
  wupeng.add(bowLantern)
  const bowPole = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.02, 0.44, 5), mats.darkWood)
  bowPole.position.set(0, 0.26, 1.08)
  wupeng.add(bowPole)
  enableShadows(wupeng, true, true)
  outer.add(wupeng)
  bobbingProps.push({
    obj: wupeng,
    baseY: 0.09,
    baseRotX: 0,
    baseRotZ: 0,
    bobAmp: 0.065,
    tiltAmp: 0.055,
    speed: 1.55,
    phase: 0.4,
  })

  // 7. 碧水荷叶与盛开粉荷花（8 片荷叶 + 4 朵层叠粉荷）
  const lotusSpots: Array<[number, number, number, boolean]> = [
    [-0.15, 4.95, 1.05, true],
    [0.75, 5.25, 0.86, false],
    [1.35, 4.55, 0.96, true],
    [-1.12, 4.78, 0.84, false],
    [3.85, 2.85, 1.02, true],
    [4.45, 2.15, 0.78, false],
    [-3.75, 2.85, 0.94, true],
    [-4.35, 2.1, 0.76, false],
  ]
  const petalCone = new THREE.ConeGeometry(0.095, 0.24, 5)
  for (let i = 0; i < lotusSpots.length; i += 1) {
    const [lx, lz, sc, hasBloom] = lotusSpots[i]
    const padGroup = new THREE.Group()
    padGroup.position.set(lx, 0.04, lz)
    padGroup.rotation.y = i * 1.15
    const pad = new THREE.Mesh(cache.lotusPadGeo, cache.lotusPadMat)
    pad.scale.setScalar(sc)
    pad.receiveShadow = true
    padGroup.add(pad)
    if (hasBloom) {
      for (let p = 0; p < 6; p += 1) {
        const pa = (p / 6) * TAU
        const pet = new THREE.Mesh(petalCone, cache.lotusPinkMat)
        pet.position.set(Math.cos(pa) * 0.11, 0.11, Math.sin(pa) * 0.11)
        pet.rotation.set(Math.sin(pa) * 0.55, pa, -Math.cos(pa) * 0.55)
        padGroup.add(pet)
      }
      const center = new THREE.Mesh(new THREE.SphereGeometry(0.075, 7, 6), cache.goldMat)
      center.position.y = 0.12
      padGroup.add(center)
    }
    outer.add(padGroup)
    bobbingProps.push({
      obj: padGroup,
      baseY: 0.04,
      baseRotX: 0,
      baseRotZ: 0,
      bobAmp: 0.025,
      tiltAmp: 0.03,
      speed: 1.3 + (i % 3) * 0.25,
      phase: i * 0.9,
    })
  }

  // 8. 袅袅湖面烟雨晨雾（7 团柔和白雾在水榭与垂柳间缓缓升腾）
  const mistCoords: Array<[number, number, number]> = [
    [-2.4, 0.35, 2.4],
    [1.8, 0.35, 3.1],
    [-3.6, 0.45, 0.4],
    [3.2, 0.42, 1.5],
    [0.2, 0.38, 3.8],
    [-1.4, 0.5, -2.1],
    [2.1, 0.45, -1.8],
  ]
  for (let i = 0; i < mistCoords.length; i += 1) {
    const [mx, my, mz] = mistCoords[i]
    const puff = new THREE.Mesh(cache.steamSphere, cache.steamMat)
    puff.position.set(mx, my, mz)
    outer.add(puff)
    steamPuffs.push({
      mesh: puff,
      baseX: mx,
      baseY: my,
      baseZ: mz,
      phase: i / mistCoords.length,
      driftX: Math.cos(i * 1.4) * 0.55,
      driftZ: Math.sin(i * 1.4) * 0.42,
    })
  }

  // 9. 筹备施工道具 + 2 只戴竹编斗笠（'bamboo'）的江南施工小 Biu 工匠
  attachRegionalConstructionCrew({
    outer,
    placement,
    islands,
    mats,
    cache,
    easelPos: [-1.75, 1.75, 0.52],
    cones: [
      [-0.42, 2.48],
      [0.82, 2.38],
      [2.25, 1.45],
    ],
    lumberPos: [2.15, 0.72, -0.35],
    barricadePos: [1.45, 2.25, -0.38],
    builders: [
      {
        color: '#2dd4bf',
        hat: 'bamboo',
        x: 0.78,
        z: 1.32,
        rotY: -2.55,
        mode: 'builder',
        withHammer: true,
        scale: 0.96,
        phase: 0.2,
      },
      {
        color: '#f59e0b',
        hat: 'bamboo',
        x: -0.95,
        z: 1.55,
        rotY: 2.35,
        mode: 'builder',
        withHammer: true,
        scale: 0.9,
        phase: 1.9,
      },
    ],
    blobs,
    sparkMotes,
    cautionLights,
  })

  const pointLight = new THREE.PointLight('#ff9a62', 0.9, 10, 1.8)
  pointLight.position.set(-0.2, baseY + 2.1, 0.65)
  outer.add(pointLight)
  enableShadows(pav, true, true)

  return {
    group: outer,
    peakOffset: 4.95,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    sparkMotes,
    steamPuffs,
    cautionLights,
    lanternSwings,
    swayNodes,
    bobbingProps,
    pointLight,
  }
}

/** 🇯🇵 4b. 濑户内海 · 樱花渔港（'setouchi'） */
function buildSetouchiDiorama(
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

  const blobs: TownBlobActor[] = []
  const sparkMotes: SparkMote[] = []
  const cautionLights: THREE.Mesh[] = []
  const lanternSwings: THREE.Object3D[] = []
  const swayNodes: SwayNode[] = []
  const fallingParticles: FallingParticle[] = []

  // 濑户内海花岗岩礁石（替代热带珊瑚）
  outer.add(buildRegionalShoreRocks(placement, islands, cache.graniteStoneMat, cache, 14, 0.96))

  // 1. 标志性朱红「海上大鸟居」（矗立于岛屿右前方浅海之中！）
  const torii = new THREE.Group()
  torii.position.set(2.35, 0.0, 5.15)
  torii.rotation.y = -0.34
  outer.add(torii)

  const pillarSpan = 2.1
  const toriiH = 3.25
  for (const dir of [-1, 1]) {
    // 水线黑色石座（根卷）
    const baseStone = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.3, 0.72, 10), cache.toriiDarkMat)
    baseStone.position.set(dir * (pillarSpan * 0.5), 0.14, 0)
    torii.add(baseStone)
    // 主朱红立柱
    const mainPillar = new THREE.Mesh(new THREE.CylinderGeometry(0.155, 0.185, toriiH, 12), cache.toriiRedMat)
    mainPillar.position.set(dir * (pillarSpan * 0.5), toriiH * 0.5 + 0.1, 0)
    mainPillar.rotation.z = -dir * 0.03
    torii.add(mainPillar)
    // 严岛神社风格前后四脚稚儿柱支撑
    for (const fz of [-0.46, 0.46]) {
      const subP = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.11, 1.85, 8), cache.toriiRedMat)
      subP.position.set(dir * (pillarSpan * 0.5), 0.86, fz)
      torii.add(subP)
      const tie = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.12, 0.98), cache.toriiRedMat)
      tie.position.set(dir * (pillarSpan * 0.5), 1.68, 0)
      torii.add(tie)
    }
  }
  // 下层贯木（Nuki）
  const nuki = new THREE.Mesh(createRoundedSolid(3.05, 0.16, 0.24, 0.03, 0.01), cache.toriiRedMat)
  nuki.position.set(0, 2.55, 0)
  torii.add(nuki)
  // 顶层反翘笠木（Kasagi）+ 乌黑瓦顶（Shimaki）
  const kasagi = new THREE.Mesh(createRoundedSolid(3.55, 0.32, 0.24, 0.04, 0.015), cache.toriiRedMat)
  kasagi.position.set(0, 3.24, 0)
  torii.add(kasagi)
  const shimaki = new THREE.Mesh(createRoundedSolid(3.72, 0.38, 0.14, 0.04, 0.01), cache.toriiDarkMat)
  shimaki.position.set(0, 3.46, 0)
  torii.add(shimaki)
  // 笠木左右优雅上翘翼尖
  for (const dir of [-1, 1]) {
    const tip = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.18, 0.34), cache.toriiDarkMat)
    tip.position.set(dir * 1.96, 3.6, 0)
    tip.rotation.z = dir * 0.38
    torii.add(tip)
  }
  // 中央黑底金字额束牌匾（Gakuzuka）
  const plaque = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.56, 0.18), cache.toriiDarkMat)
  plaque.position.set(0, 2.95, 0.04)
  torii.add(plaque)
  const plaqueGold = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.34, 0.2), cache.goldMat)
  plaqueGold.position.set(0, 2.95, 0.05)
  torii.add(plaqueGold)
  enableShadows(torii, true, true)

  // 2. 传统日式町家渔港木屋（深瓦入母屋顶 + 暖光障子格窗 + 摇曳红白提灯）
  const machiya = new THREE.Group()
  machiya.position.set(-0.35, 0, -0.58)
  group.add(machiya)

  const mBase = new THREE.Mesh(createRoundedSolid(3.25, 2.55, 1.24, 0.12, 0.025), cache.graniteStoneMat)
  mBase.position.set(0, -1.0, 0)
  machiya.add(mBase)

  // 一楼深色烤杉木壁板 + 障子暖光拉门
  const body = new THREE.Mesh(createRoundedSolid(2.92, 2.24, 1.62, 0.06, 0.02), cache.huiPlasterMat)
  body.position.set(0, 0.22, 0)
  machiya.add(body)

  // 木格子墙裙与立柱
  for (const sx of [-1.42, 0, 1.42]) {
    const col = new THREE.Mesh(new THREE.BoxGeometry(0.14, 1.66, 0.14), mats.darkWood)
    col.position.set(sx, 1.05, 1.1)
    machiya.add(col)
  }
  const shojiWinL = new THREE.Mesh(new THREE.PlaneGeometry(1.06, 1.12), cache.shojiGlowMat)
  shojiWinL.position.set(-0.7, 1.02, 1.14)
  machiya.add(shojiWinL)
  const shojiWinR = new THREE.Mesh(new THREE.PlaneGeometry(1.06, 1.12), cache.shojiGlowMat)
  shojiWinR.position.set(0.7, 1.02, 1.14)
  machiya.add(shojiWinR)

  // 日式暖帘（Noren）挂在门口上方
  for (let n = 0; n < 3; n += 1) {
    const flap = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.42, 0.04), cache.guildStripeBlueMat)
    flap.position.set(0.36 + n * 0.35, 1.48, 1.22)
    machiya.add(flap)
  }

  // 优雅曲面深色本瓦屋顶（Irimoya 屋檐）
  const roof = new THREE.Mesh(createCurvedGableRoof(3.15, 2.55, 1.26, 0.42), cache.toriiDarkMat)
  roof.position.set(0, 1.88, 0)
  machiya.add(roof)
  // 白色屋脊端头鬼瓦
  const ridge = new THREE.Mesh(createRoundedSolid(0.24, 3.05, 0.2, 0.04, 0.01), cache.huiPlasterMat)
  ridge.position.set(0, 3.12, 0)
  machiya.add(ridge)

  // 檐下 2 盏红白和风提灯（Chochin）
  for (const lx of [-1.22, 1.22]) {
    const swing = new THREE.Group()
    swing.position.set(lx, 1.82, 1.38)
    const capT = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.06, 8), cache.toriiDarkMat)
    capT.position.y = -0.14
    swing.add(capT)
    const bodyL = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 0.34, 10), lanternMat)
    bodyL.position.y = -0.34
    swing.add(bodyL)
    const redBand = new THREE.Mesh(new THREE.CylinderGeometry(0.156, 0.156, 0.1, 10), cache.toriiRedMat)
    redBand.position.y = -0.34
    swing.add(redBand)
    const capB = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.06, 8), cache.toriiDarkMat)
    capB.position.y = -0.52
    swing.add(capB)
    machiya.add(swing)
    lanternSwings.push(swing)
  }

  // 町家左前侧轻木脚手架（筹备感）
  const woodScaff = buildPartialScaffolding(
    -1.66,
    0.22,
    0.42,
    1.15,
    1.45,
    2.15,
    mats.darkWood,
    mats.wood,
    cache,
  )
  machiya.add(woodScaff.group)
  cautionLights.push(woodScaff.beacon)
  enableShadows(machiya, true, true)

  // 3. 3 棵盛开粉色樱花树（苍劲深棕树干 + 层叠蓬松粉白樱花冠 — 零椰子树！）
  const sakuraSpecs: Array<{ x: number; z: number; scale: number; rotY: number }> = [
    { x: -2.95, z: -1.45, scale: 1.15, rotY: 0.4 },
    { x: 2.75, z: -1.65, scale: 1.05, rotY: 2.1 },
    { x: -3.15, z: 1.15, scale: 0.92, rotY: -0.9 },
  ]
  const blossomMats = [cache.sakuraPinkLightMat, cache.sakuraPinkDeepMat, cache.sakuraWhiteMat]
  for (let i = 0; i < sakuraSpecs.length; i += 1) {
    const sp = sakuraSpecs[i]
    const gy = Math.max(0.18, sampleTerrainHeight(placement.x + sp.x, placement.z + sp.z, islands))
    const tree = new THREE.Group()
    tree.position.set(sp.x, gy - 0.1, sp.z)
    tree.rotation.y = sp.rotY
    tree.scale.setScalar(sp.scale)

    const trunkCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, -0.25, 0),
      new THREE.Vector3(-0.14, 0.85, 0.08),
      new THREE.Vector3(0.18, 1.72, 0.22),
      new THREE.Vector3(0.32, 2.38, 0.28),
    ])
    tree.add(new THREE.Mesh(createTaperedTubeGeometry(trunkCurve, 9, 7, 0.24, 0.1, 0.03, 5), cache.sakuraBarkMat))
    const branchCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.08, 1.35, 0.14),
      new THREE.Vector3(-0.55, 1.85, -0.22),
      new THREE.Vector3(-0.92, 2.18, -0.35),
    ])
    tree.add(new THREE.Mesh(createTaperedTubeGeometry(branchCurve, 6, 6, 0.11, 0.05, 0, 1), cache.sakuraBarkMat))

    const crown = new THREE.Group()
    crown.position.set(0.15, 2.48, 0.18)
    const puffSpecs: Array<[number, number, number, number, number]> = [
      [0.12, 0.22, 0.08, 0.92, 0],
      [-0.78, -0.1, -0.26, 0.78, 1],
      [0.72, -0.05, 0.32, 0.74, 2],
      [-0.22, 0.42, 0.48, 0.68, 0],
      [0.34, 0.06, -0.58, 0.66, 1],
    ]
    for (const [px, py, pz, r, mIdx] of puffSpecs) {
      const puff = new THREE.Mesh(
        createOrganicBlobGeometry(r, px * 3 + i * 2, 0.72, 0.16),
        blossomMats[mIdx],
      )
      puff.position.set(px, py, pz)
      crown.add(puff)
    }
    tree.add(crown)
    enableShadows(tree, true, true)
    outer.add(tree)
    swayNodes.push({
      obj: crown,
      baseRotX: 0,
      baseRotY: 0,
      baseRotZ: 0,
      ampX: 0.035,
      ampY: 0.02,
      ampZ: 0.045,
      speed: 1.35 + i * 0.22,
      phase: i * 1.4,
    })
  }

  // 4. 传统日式石灯笼（Toro）
  const toro = new THREE.Group()
  const toroY = Math.max(0.16, sampleTerrainHeight(placement.x - 2.38, placement.z + 2.12, islands))
  toro.position.set(-2.38, toroY - 0.04, 2.12)
  toro.add(new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.34, 0.22, 6), cache.graniteStoneMat))
  const tShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.16, 0.68, 6), cache.graniteStoneMat)
  tShaft.position.y = 0.44
  toro.add(tShaft)
  const tFirebox = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.34, 0.32), lanternMat)
  tFirebox.position.y = 0.94
  toro.add(tFirebox)
  const tCap = new THREE.Mesh(new THREE.ConeGeometry(0.46, 0.34, 6), cache.graniteStoneMat)
  tCap.position.y = 1.28
  toro.add(tCap)
  enableShadows(toro, true, true)
  outer.add(toro)

  // 5. 高耸竹竿 + 2 条随海风飘扬的彩色鲤鱼旗（Koinobori）
  const koinoBaseY = Math.max(0.2, sampleTerrainHeight(placement.x + 2.35, placement.z - 0.15, islands))
  const koinoPoleGroup = new THREE.Group()
  koinoPoleGroup.position.set(2.35, koinoBaseY - 0.06, -0.15)
  const kPole = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.08, 4.45, 8), cache.bambooCulmMat)
  kPole.position.y = 2.22
  koinoPoleGroup.add(kPole)
  // 金色旋转矢车风轮（Yaguruma）
  const yaguruma = new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.032, 6, 12), cache.goldMat)
  yaguruma.position.y = 4.42
  koinoPoleGroup.add(yaguruma)

  const koinoSpecs: Array<{ y: number; len: number; r: number; mat: THREE.Material; phase: number }> = [
    { y: 3.92, len: 1.38, r: 0.21, mat: cache.koinoRedMat, phase: 0.2 },
    { y: 3.16, len: 1.08, r: 0.17, mat: cache.koinoBlueMat, phase: 1.7 },
  ]
  for (const ks of koinoSpecs) {
    const carpPivot = new THREE.Group()
    carpPivot.position.set(0.08, ks.y, 0)
    const body = new THREE.Mesh(new THREE.ConeGeometry(ks.r, ks.len, 10), ks.mat)
    body.rotation.z = -Math.PI * 0.5
    body.position.x = ks.len * 0.5
    carpPivot.add(body)
    // 白色鱼头环与大眼睛
    const ring = new THREE.Mesh(new THREE.TorusGeometry(ks.r * 0.92, 0.024, 6, 12), cache.aegeanWhiteMat)
    ring.rotation.y = Math.PI * 0.5
    ring.position.x = 0.06
    carpPivot.add(ring)
    for (const ez of [-ks.r * 0.72, ks.r * 0.72]) {
      const eye = new THREE.Mesh(new THREE.SphereGeometry(0.052, 7, 6), cache.aegeanWhiteMat)
      eye.position.set(0.24, 0.04, ez)
      carpPivot.add(eye)
    }
    // 分叉燕尾鳍
    const tail = new THREE.Mesh(new THREE.ConeGeometry(ks.r * 0.85, 0.34, 4), ks.mat)
    tail.rotation.z = Math.PI * 0.5
    tail.position.x = ks.len + 0.12
    carpPivot.add(tail)
    koinoPoleGroup.add(carpPivot)
    swayNodes.push({
      obj: carpPivot,
      baseRotX: 0,
      baseRotY: 0.35,
      baseRotZ: -0.08,
      ampX: 0.06,
      ampY: 0.26,
      ampZ: 0.12,
      speed: 3.4,
      phase: ks.phase,
    })
  }
  enableShadows(koinoPoleGroup, true, true)
  outer.add(koinoPoleGroup)

  // 6. 渔港木栈桥（左前方伸入海湾）
  const jetty = buildSouthernJetty(placement, islands, mats, placement.radius * 0.44, 2.5, 1.38)
  jetty.group.position.x = -1.25
  outer.add(jetty.group)

  // 7. 20 片随海风缓缓飘落旋转的 3D 粉色樱花花瓣粒子
  for (let i = 0; i < 20; i += 1) {
    const petal = new THREE.Mesh(cache.petalGeo, cache.sakuraPetalMat)
    const ang = hashUnit(`${placement.id}:skpA:${i}`, 61) * TAU
    const dist = 0.6 + hashUnit(`${placement.id}:skpR:${i}`, 67) * 3.8
    const bx = Math.cos(ang) * dist
    const bz = Math.sin(ang) * dist
    petal.position.set(bx, 2.2, bz)
    outer.add(petal)
    fallingParticles.push({
      mesh: petal,
      baseX: bx,
      baseZ: bz,
      minY: 0.35,
      maxY: 4.85,
      speed: 0.14 + hashUnit(`${placement.id}:skpS:${i}`, 71) * 0.09,
      swirlRadius: 0.42 + hashUnit(`${placement.id}:skpW:${i}`, 73) * 0.45,
      swirlSpeed: 1.4 + (i % 4) * 0.35,
      tumbleSpeed: 2.6 + (i % 3) * 0.9,
      phase: i / 20,
    })
  }

  // 8. 筹备施工道具 + 2 只戴和风红白头巾（'hachimaki'）的樱花港施工小 Biu
  attachRegionalConstructionCrew({
    outer,
    placement,
    islands,
    mats,
    cache,
    easelPos: [1.85, 1.55, -0.58],
    cones: [
      [-1.78, 2.15],
      [0.48, 2.48],
      [1.45, 2.32],
    ],
    lumberPos: [2.25, 0.95, 0.35],
    barricadePos: [0.95, 2.22, -0.25],
    builders: [
      {
        color: '#fb7185',
        hat: 'hachimaki',
        x: -1.12,
        z: 1.38,
        rotY: 2.6,
        mode: 'builder',
        withHammer: true,
        scale: 0.95,
        phase: 0.3,
      },
      {
        color: '#38bdf8',
        hat: 'hachimaki',
        x: 0.68,
        z: 1.48,
        rotY: -2.4,
        mode: 'builder',
        withHammer: true,
        scale: 0.9,
        phase: 1.75,
      },
    ],
    blobs,
    sparkMotes,
    cautionLights,
  })

  const pointLight = new THREE.PointLight('#ffb884', 0.95, 11, 1.7)
  pointLight.position.set(-0.35, baseY + 1.9, 1.15)
  outer.add(pointLight)

  return {
    group: outer,
    peakOffset: 4.75,
    dockTip: jetty.dockTip.clone().setX(placement.x - 1.25),
    blobs,
    sparkMotes,
    cautionLights,
    lanternSwings,
    swayNodes,
    fallingParticles,
    pointLight,
  }
}

/** 🇳🇴 4c. 罗弗敦 · 极光峡湾（'lofoten'） */
function buildLofotenDiorama(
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

  const blobs: TownBlobActor[] = []
  const sparkMotes: SparkMote[] = []
  const cautionLights: THREE.Mesh[] = []
  const swayNodes: SwayNode[] = []
  const bobbingProps: BobbingProp[] = []
  const fallingParticles: FallingParticle[] = []

  // 北极深灰花岗岩海岸礁石（绝无热带珊瑚！）
  outer.add(buildRegionalShoreRocks(placement, islands, cache.fjordCragMat, cache, 14, 1.08))

  // 1. 巍峨覆雪暗黑花岗岩峡湾绝壁峰岩（环抱岛屿北侧背景）
  const cragSpecs: Array<{ x: number; z: number; r: number; h: number; rotY: number }> = [
    { x: -2.4, z: -2.55, r: 1.55, h: 4.35, rotY: 0.4 },
    { x: 0.25, z: -3.05, r: 1.85, h: 5.25, rotY: 1.1 },
    { x: 2.65, z: -2.35, r: 1.48, h: 3.95, rotY: 2.2 },
    { x: -3.65, z: -1.15, r: 1.18, h: 2.85, rotY: 0.9 },
  ]
  for (const cs of cragSpecs) {
    const crag = new THREE.Group()
    crag.position.set(cs.x, 0.35, cs.z)
    crag.rotation.y = cs.rotY
    const rock = new THREE.Mesh(new THREE.ConeGeometry(cs.r, cs.h, 6), cache.fjordCragMat)
    rock.position.y = cs.h * 0.45
    crag.add(rock)
    // 尖峰覆雪帽
    const snowCap = new THREE.Mesh(
      new THREE.ConeGeometry(cs.r * 0.52, cs.h * 0.46, 6),
      cache.snowWhiteMat,
    )
    snowCap.position.y = cs.h * 0.72
    crag.add(snowCap)
    enableShadows(crag, true, true)
    outer.add(crag)
  }

  // 2. 标志性挪威暗红木高脚渔屋（Rorbu Stilt Cabin：覆雪陡坡屋顶 + 白框暖灯窗 + 伸入峡湾的高脚木桩平台）
  const rorbu = new THREE.Group()
  rorbu.position.set(0.35, 0, 0.45)
  group.add(rorbu)

  // 木桩高脚甲板平台（后接山岩、前伸峡湾水面）
  const deck = new THREE.Mesh(createRoundedSolid(3.35, 3.15, 0.16, 0.06, 0.015), mats.darkWood)
  deck.position.set(0, 0.18, 0.48)
  rorbu.add(deck)
  for (const sx of [-1.42, 0, 1.42]) {
    for (const sz of [-0.88, 0.48, 1.84]) {
      const stilt = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.1, 2.25, 7), mats.darkWood)
      stilt.position.set(sx, -0.92, sz)
      rorbu.add(stilt)
    }
  }

  // 挪威深红垂直木板屋身
  const cabinBody = new THREE.Mesh(createRoundedSolid(2.55, 2.05, 1.58, 0.05, 0.015), cache.nordicRedMat)
  cabinBody.position.set(0, 0.28, -0.05)
  rorbu.add(cabinBody)

  // 洁白转角木框线（极具北欧辨识度！）
  for (const cx of [-1.26, 1.26]) {
    for (const cz of [-1.06, 0.96]) {
      const trim = new THREE.Mesh(new THREE.BoxGeometry(0.11, 1.62, 0.11), cache.snowWhiteMat)
      trim.position.set(cx, 1.08, cz)
      rorbu.add(trim)
    }
  }

  // 正面两扇洁白窗框 + 温暖橘黄室内灯火
  for (const wx of [-0.62, 0.62]) {
    const wFrame = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.68, 0.1), cache.snowWhiteMat)
    wFrame.position.set(wx, 1.12, 0.97)
    rorbu.add(wFrame)
    const wGlass = new THREE.Mesh(new THREE.PlaneGeometry(0.48, 0.54), lanternMat)
    wGlass.position.set(wx, 1.12, 1.03)
    rorbu.add(wGlass)
    // 十字窗棂
    const barV = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.56, 0.03), cache.snowWhiteMat)
    barV.position.set(wx, 1.12, 1.04)
    rorbu.add(barV)
    const barH = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.045, 0.03), cache.snowWhiteMat)
    barH.position.set(wx, 1.12, 1.04)
    rorbu.add(barH)
  }

  // 陡峭北欧人字屋顶 + 厚实蓬松洁白积雪层
  const gableRoof = new THREE.Mesh(createCurvedGableRoof(2.72, 2.28, 1.38, 0.34), cache.fjordCragMat)
  gableRoof.position.set(0, 1.88, -0.05)
  rorbu.add(gableRoof)
  const snowRoof = new THREE.Mesh(createCurvedGableRoof(2.82, 2.36, 1.42, 0.38), cache.snowWhiteMat)
  snowRoof.position.set(0, 1.98, -0.05)
  rorbu.add(snowRoof)

  // 屋顶烟囱
  const chimney = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.72, 0.32), cache.fjordCragMat)
  chimney.position.set(-0.68, 3.05, -0.45)
  rorbu.add(chimney)

  // 渔屋右翼木脚手架（筹备感）
  const rorbuScaff = buildPartialScaffolding(
    1.48,
    0.26,
    0.15,
    1.08,
    1.55,
    2.25,
    mats.darkWood,
    mats.wood,
    cache,
  )
  rorbu.add(rorbuScaff.group)
  cautionLights.push(rorbuScaff.beacon)
  enableShadows(rorbu, true, true)

  // 3. 传统北极鳕鱼晾晒木架（Hjell：A 字风化木架 + 8 条随风轻晃的银蓝北极鳕鱼）
  const hjell = new THREE.Group()
  const hjellY = Math.max(0.24, sampleTerrainHeight(placement.x - 2.25, placement.z + 1.05, islands))
  hjell.position.set(-2.25, hjellY - 0.04, 1.05)
  hjell.rotation.y = 0.42
  for (const sx of [-0.92, 0.92]) {
    hjell.add(createStrutBetween(new THREE.Vector3(sx, 0, -0.48), new THREE.Vector3(sx, 1.62, 0), 0.05, mats.darkWood))
    hjell.add(createStrutBetween(new THREE.Vector3(sx, 0, 0.48), new THREE.Vector3(sx, 1.62, 0), 0.05, mats.darkWood))
  }
  const topPole = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 2.25, 6), mats.wood)
  topPole.rotation.z = Math.PI * 0.5
  topPole.position.y = 1.56
  hjell.add(topPole)
  for (let f = 0; f < 8; f += 1) {
    const fx = -0.78 + (f / 7) * 1.56
    const fishPivot = new THREE.Group()
    fishPivot.position.set(fx, 1.54, (f % 2 === 0 ? 1 : -1) * 0.06)
    const fish = new THREE.Mesh(cache.codFishGeo, cache.silverFishMat)
    fish.position.y = -0.24
    fishPivot.add(fish)
    hjell.add(fishPivot)
    swayNodes.push({
      obj: fishPivot,
      baseRotX: 0,
      baseRotY: 0,
      baseRotZ: 0,
      ampX: 0.08,
      ampY: 0.14,
      ampZ: 0.16,
      speed: 2.1 + (f % 3) * 0.35,
      phase: f * 0.6,
    })
  }
  enableShadows(hjell, true, true)
  outer.add(hjell)

  // 4. 5 棵覆雪北欧云杉 / 冷杉（深绿锥形层叠树冠 + 洁白积雪顶帽 — 零椰子树！）
  const spruceSpecs: Array<{ x: number; z: number; scale: number }> = [
    { x: -3.25, z: -0.25, scale: 1.12 },
    { x: -1.55, z: -1.85, scale: 1.02 },
    { x: 2.85, z: -0.85, scale: 1.18 },
    { x: 3.35, z: 0.55, scale: 0.88 },
    { x: -2.95, z: 2.05, scale: 0.84 },
  ]
  for (let i = 0; i < spruceSpecs.length; i += 1) {
    const sp = spruceSpecs[i]
    const gy = Math.max(0.16, sampleTerrainHeight(placement.x + sp.x, placement.z + sp.z, islands))
    const tree = new THREE.Group()
    tree.position.set(sp.x, gy - 0.1, sp.z)
    tree.scale.setScalar(sp.scale)

    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.15, 1.0, 7), mats.darkWood)
    trunk.position.y = 0.45
    tree.add(trunk)

    const tiers = 4
    for (let t = 0; t < tiers; t += 1) {
      const r = 0.92 - t * 0.18
      const h = 0.92 - t * 0.1
      const ty = 0.98 + t * 0.56
      const pine = new THREE.Mesh(new THREE.ConeGeometry(r, h, 7), cache.nordicPineMat)
      pine.position.y = ty
      tree.add(pine)
      const snow = new THREE.Mesh(new THREE.ConeGeometry(r * 0.72, h * 0.54, 7), cache.snowWhiteMat)
      snow.position.y = ty + h * 0.26
      tree.add(snow)
    }
    enableShadows(tree, true, true)
    outer.add(tree)
    swayNodes.push({
      obj: tree,
      baseRotX: 0,
      baseRotY: i * 0.7,
      baseRotZ: 0,
      ampX: 0.022,
      ampY: 0,
      ampZ: 0.028,
      speed: 1.15 + (i % 2) * 0.25,
      phase: i * 1.1,
    })
  }

  // 5. 4 块漂浮在深蓝峡湾水面的晶莹冰山浮冰（白色冰盖 + 冰蓝半透明水下冰脊）
  const floeSpecs: Array<[number, number, number, number]> = [
    [-4.65, 3.25, 1.15, 0.3],
    [4.75, 2.75, 1.02, 1.4],
    [-3.55, 5.25, 0.88, 2.5],
    [3.45, 5.1, 0.96, 3.8],
  ]
  for (let i = 0; i < floeSpecs.length; i += 1) {
    const [fx, fz, sc, rot] = floeSpecs[i]
    const floe = new THREE.Group()
    floe.position.set(fx, 0.06, fz)
    floe.rotation.y = rot
    floe.scale.setScalar(sc)
    const topSlab = new THREE.Mesh(new THREE.CylinderGeometry(0.76, 0.92, 0.26, 6), cache.iceFloeTopMat)
    topSlab.position.y = 0.1
    floe.add(topSlab)
    const ridge = new THREE.Mesh(new THREE.ConeGeometry(0.44, 0.42, 5), cache.snowWhiteMat)
    ridge.position.set(0.14, 0.32, -0.08)
    floe.add(ridge)
    const keel = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.48, 0.42, 6), cache.iceFloeKeelMat)
    keel.position.y = -0.2
    floe.add(keel)
    enableShadows(floe, true, true)
    outer.add(floe)
    bobbingProps.push({
      obj: floe,
      baseY: 0.06,
      baseRotX: 0,
      baseRotZ: 0,
      bobAmp: 0.06,
      tiltAmp: 0.055,
      speed: 1.2 + i * 0.18,
      phase: i * 1.3,
    })
  }

  // 6. 凌空舞动的 3D 极光光幕丝带（Additive Translucent GPU Shader：翡翠绿 -> 电光青 -> 梦幻紫）
  const auroraUniforms = { uTime: { value: 0 } }
  const segsX = 32
  const segsY = 4
  const aPositions: number[] = []
  const aUvs: number[] = []
  const aIndices: number[] = []
  for (let iy = 0; iy <= segsY; iy += 1) {
    const v = iy / segsY
    for (let ix = 0; ix <= segsX; ix += 1) {
      const u = ix / segsX
      const angle = (u - 0.5) * 1.55
      const arcR = 7.4
      const x = Math.sin(angle) * arcR
      const z = -4.2 - (arcR - Math.cos(angle) * arcR) * 0.55 + Math.sin(u * Math.PI * 3.0) * 0.9
      const y = 4.55 + Math.sin(u * Math.PI) * 1.15 + v * 3.35
      aPositions.push(x, y, z)
      aUvs.push(u, v)
    }
  }
  const stride = segsX + 1
  for (let iy = 0; iy < segsY; iy += 1) {
    for (let ix = 0; ix < segsX; ix += 1) {
      const a = iy * stride + ix
      const b = a + 1
      const c = a + stride
      const d = c + 1
      aIndices.push(a, c, b, b, c, d)
    }
  }
  const auroraGeo = new THREE.BufferGeometry()
  auroraGeo.setAttribute('position', new THREE.Float32BufferAttribute(aPositions, 3))
  auroraGeo.setAttribute('uv', new THREE.Float32BufferAttribute(aUvs, 2))
  auroraGeo.setIndex(aIndices)

  const auroraMat = new THREE.ShaderMaterial({
    uniforms: auroraUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    vertexShader: `
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec3 p = position;
        float wave = sin(uv.x * 10.5 + uTime * 1.15) * 0.52 + cos(uv.x * 18.0 - uTime * 0.85) * 0.26;
        p.z += wave * (0.45 + uv.y * 0.85);
        p.y += sin(uv.x * 7.0 + uTime * 0.7) * 0.22;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        float edgeFade = smoothstep(0.0, 0.16, vUv.x) * smoothstep(1.0, 0.84, vUv.x);
        float vertFade = smoothstep(0.0, 0.22, vUv.y) * smoothstep(1.0, 0.12, vUv.y);
        float rays = 0.55 + 0.45 * sin(vUv.x * 38.0 + uTime * 1.9 + sin(vUv.x * 11.0 - uTime * 0.9) * 2.2);
        vec3 emerald = vec3(0.18, 0.96, 0.64);
        vec3 cyan = vec3(0.16, 0.86, 0.98);
        vec3 violet = vec3(0.68, 0.34, 0.98);
        vec3 col = mix(emerald, cyan, smoothstep(0.15, 0.58, vUv.y));
        col = mix(col, violet, smoothstep(0.55, 0.96, vUv.y));
        float alpha = edgeFade * vertFade * rays * 0.62;
        gl_FragColor = vec4(col, alpha);
      }
    `,
  })
  const auroraMesh = new THREE.Mesh(auroraGeo, auroraMat)
  auroraMesh.frustumCulled = false
  outer.add(auroraMesh)

  // 7. 20 颗轻柔飘落的 3D 洁白雪花粒子
  for (let i = 0; i < 20; i += 1) {
    const flake = new THREE.Mesh(cache.snowflakeGeo, cache.snowflakeMat)
    const ang = hashUnit(`${placement.id}:snA:${i}`, 79) * TAU
    const dist = 0.5 + hashUnit(`${placement.id}:snR:${i}`, 83) * 4.1
    const bx = Math.cos(ang) * dist
    const bz = Math.sin(ang) * dist
    flake.position.set(bx, 2.8, bz)
    outer.add(flake)
    fallingParticles.push({
      mesh: flake,
      baseX: bx,
      baseZ: bz,
      minY: 0.35,
      maxY: 5.3,
      speed: 0.12 + hashUnit(`${placement.id}:snS:${i}`, 89) * 0.08,
      swirlRadius: 0.34 + hashUnit(`${placement.id}:snW:${i}`, 97) * 0.38,
      swirlSpeed: 1.1 + (i % 4) * 0.25,
      tumbleSpeed: 1.8 + (i % 3) * 0.7,
      phase: i / 20,
    })
  }

  // 8. 筹备施工道具 + 2 只戴北欧红毛线绒球帽（'beanie'）的极光峡湾小 Biu 工匠
  attachRegionalConstructionCrew({
    outer,
    placement,
    islands,
    mats,
    cache,
    easelPos: [-1.45, 2.32, 0.45],
    cones: [
      [-0.55, 2.75],
      [1.75, 2.45],
      [-2.45, 2.38],
    ],
    lumberPos: [2.25, 1.38, -0.45],
    barricadePos: [-0.85, 2.78, 0.32],
    builders: [
      {
        color: '#38bdf8',
        hat: 'beanie',
        x: 0.45,
        z: 1.98,
        yOverride: baseY + 0.26,
        rotY: 2.95,
        mode: 'builder',
        withHammer: true,
        scale: 0.95,
        phase: 0.25,
      },
      {
        color: '#f43f5e',
        hat: 'beanie',
        x: -1.42,
        z: 1.48,
        rotY: -1.85,
        mode: 'builder',
        withHammer: true,
        scale: 0.9,
        phase: 1.75,
      },
    ],
    blobs,
    sparkMotes,
    cautionLights,
  })

  const pointLight = new THREE.PointLight('#ffbd7a', 1.0, 11, 1.65)
  pointLight.position.set(0.35, baseY + 1.55, 1.65)
  outer.add(pointLight)

  return {
    group: outer,
    peakOffset: 5.45,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    sparkMotes,
    cautionLights,
    swayNodes,
    bobbingProps,
    fallingParticles,
    auroraUniforms,
    pointLight,
  }
}

/** 🇬🇷 4d. 圣托里尼 · 爱琴海崖港（'santorini'） */
function buildSantoriniDiorama(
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

  const blobs: TownBlobActor[] = []
  const sparkMotes: SparkMote[] = []
  const cautionLights: THREE.Mesh[] = []
  const lanternSwings: THREE.Object3D[] = []
  const swayNodes: SwayNode[] = []

  // 爱琴海深褐火山崖岸礁石（绝无热带珊瑚！）
  outer.add(buildRegionalShoreRocks(placement, islands, cache.volcanicRockMat, cache, 14, 1.02))

  // 1. 标志性白色蓝顶爱琴海悬崖教堂（阶梯白墙 + 钴蓝穹顶 + 金色十字架 + 三孔钟楼拱墙）
  const chapel = new THREE.Group()
  chapel.position.set(-0.78, 0, -0.45)
  group.add(chapel)

  // 层叠白色悬崖露台基座（深埋入地形零悬空）
  const terraceA = new THREE.Mesh(createRoundedSolid(3.25, 2.75, 1.35, 0.14, 0.03), cache.aegeanWhiteMat)
  terraceA.position.set(0.15, -1.06, 0.15)
  chapel.add(terraceA)

  // 蓝白相间阶梯石阶（顺着南侧悬崖蜿蜒而下）
  for (let s = 0; s < 4; s += 1) {
    const step = new THREE.Mesh(
      createRoundedSolid(1.18, 0.36, 0.16, 0.03, 0.01),
      s % 2 === 0 ? cache.aegeanWhiteMat : cache.santoriniCobaltMat,
    )
    step.position.set(0.15, 0.18 - s * 0.14, 1.56 + s * 0.32)
    chapel.add(step)
  }

  // 主礼拜堂白墙方体 + 钴蓝拱门
  const nave = new THREE.Mesh(createRoundedSolid(2.15, 2.05, 1.72, 0.14, 0.04), cache.aegeanWhiteMat)
  nave.position.set(0, 0.24, -0.05)
  chapel.add(nave)
  const blueDoor = new THREE.Mesh(createRoundedSolid(0.68, 0.14, 1.04, 0.08, 0.015), cache.santoriniCobaltMat)
  blueDoor.position.set(0, 0.26, 0.95)
  chapel.add(blueDoor)
  const doorArch = new THREE.Mesh(
    new THREE.TorusGeometry(0.34, 0.06, 8, 16, Math.PI),
    cache.santoriniCobaltMat,
  )
  doorArch.position.set(0, 1.26, 0.99)
  chapel.add(doorArch)

  // 圆柱形白鼓座 + 圣托里尼钴蓝穹顶 + 金色小十字架
  const drum = new THREE.Mesh(new THREE.CylinderGeometry(0.76, 0.82, 0.56, 18), cache.aegeanWhiteMat)
  drum.position.set(0, 2.18, -0.05)
  chapel.add(drum)
  const blueDome = new THREE.Mesh(
    new THREE.SphereGeometry(0.77, 18, 12, 0, TAU, 0, Math.PI * 0.52),
    cache.santoriniCobaltMat,
  )
  blueDome.position.set(0, 2.45, -0.05)
  chapel.add(blueDome)
  const crossV = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.42, 0.06), cache.goldMat)
  crossV.position.set(0, 3.42, -0.05)
  chapel.add(crossV)
  const crossH = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.06, 0.06), cache.goldMat)
  crossH.position.set(0, 3.48, -0.05)
  chapel.add(crossH)

  // 左侧白墙双孔钟楼拱门（悬挂金色小钟 + 暖光吊灯）
  const bellWall = new THREE.Mesh(createRoundedSolid(0.95, 0.28, 1.52, 0.08, 0.02), cache.aegeanWhiteMat)
  bellWall.position.set(-1.32, 0.98, 0.42)
  chapel.add(bellWall)
  for (const bx of [-1.52, -1.12]) {
    const bell = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.2, 8), cache.goldMat)
    bell.position.set(bx, 1.98, 0.42)
    chapel.add(bell)
    const bArch = new THREE.Mesh(new THREE.TorusGeometry(0.17, 0.045, 6, 12, Math.PI), cache.aegeanWhiteMat)
    bArch.position.set(bx, 2.48, 0.42)
    chapel.add(bArch)
  }
  const bellLantern = new THREE.Group()
  bellLantern.position.set(-1.32, 1.56, 0.62)
  const bGlow = new THREE.Mesh(new THREE.SphereGeometry(0.13, 8, 6), lanternMat)
  bGlow.position.y = -0.18
  bellLantern.add(bGlow)
  chapel.add(bellLantern)
  lanternSwings.push(bellLantern)

  // 教堂右侧轻巧施工木脚手架
  const chapelScaff = buildPartialScaffolding(
    1.28,
    0.26,
    0.25,
    1.02,
    1.32,
    2.18,
    mats.wood,
    mats.darkWood,
    cache,
  )
  chapel.add(chapelScaff.group)
  cautionLights.push(chapelScaff.beacon)
  enableShadows(chapel, true, true)

  // 2. 圣托里尼标志性白色圆筒风车塔（8 辐木架 + 缓慢旋转的洁白三角布帆！）
  const mill = new THREE.Group()
  mill.position.set(2.08, 0, -0.82)
  group.add(mill)

  const millBase = new THREE.Mesh(new THREE.CylinderGeometry(0.92, 1.08, 1.05, 16), cache.aegeanWhiteMat)
  millBase.position.y = -0.45
  mill.add(millBase)
  const millTower = new THREE.Mesh(new THREE.CylinderGeometry(0.76, 0.94, 2.38, 18), cache.aegeanWhiteMat)
  millTower.position.y = 1.24
  mill.add(millTower)
  const millCap = new THREE.Mesh(new THREE.ConeGeometry(0.92, 0.96, 16), mats.wood)
  millCap.position.y = 2.86
  mill.add(millCap)
  const millWin = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.44, 0.1), cache.santoriniCobaltMat)
  millWin.position.set(0, 1.2, 0.86)
  mill.add(millWin)

  const windmillRotor = new THREE.Group()
  windmillRotor.position.set(0, 2.28, 0.92)
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 0.36, 10), mats.darkWood)
  hub.rotation.x = Math.PI * 0.5
  windmillRotor.add(hub)
  const sailShape = new THREE.Shape()
  sailShape.moveTo(0.03, 0.32)
  sailShape.lineTo(0.42, 1.48)
  sailShape.lineTo(0.03, 1.56)
  sailShape.closePath()
  const sailGeo = new THREE.ShapeGeometry(sailShape)
  for (let i = 0; i < 8; i += 1) {
    const arm = new THREE.Group()
    arm.rotation.z = (i / 8) * TAU
    const spar = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.032, 1.68, 5), mats.darkWood)
    spar.position.y = 0.84
    arm.add(spar)
    const sail = new THREE.Mesh(sailGeo, mats.sailCloth)
    sail.material.side = THREE.DoubleSide
    sail.position.z = 0.03
    arm.add(sail)
    windmillRotor.add(arm)
  }
  mill.add(windmillRotor)
  enableShadows(mill, true, true)

  // 3. 飘扬在教堂钟楼与风车之间的蓝白爱琴海三角彩旗串（Bunting Flags）
  const buntingStart = new THREE.Vector3(-1.32, 2.55, -0.02)
  const buntingEnd = new THREE.Vector3(2.08, 2.75, -0.78)
  const ropePts: THREE.Vector3[] = []
  const flagCount = 9
  for (let i = 0; i <= flagCount; i += 1) {
    const t = i / flagCount
    const p = new THREE.Vector3().lerpVectors(buntingStart, buntingEnd, t)
    p.y -= Math.sin(t * Math.PI) * 0.45
    ropePts.push(p)
  }
  const ropeCurve = new THREE.CatmullRomCurve3(ropePts)
  group.add(new THREE.Mesh(createTaperedTubeGeometry(ropeCurve, 14, 4, 0.016, 0.016, 0, 1), mats.darkWood))
  for (let i = 1; i < flagCount; i += 1) {
    const pt = ropePts[i]
    const flag = new THREE.Mesh(
      cache.buntingFlagGeo,
      i % 2 === 0 ? cache.santoriniCobaltMat : cache.aegeanWhiteMat,
    )
    flag.material.side = THREE.DoubleSide
    flag.position.copy(pt)
    flag.rotation.y = 0.22
    group.add(flag)
    swayNodes.push({
      obj: flag,
      baseRotX: 0,
      baseRotY: 0.22,
      baseRotZ: 0,
      ampX: 0.28,
      ampY: 0.12,
      ampZ: 0.08,
      speed: 3.4 + (i % 3) * 0.35,
      phase: i * 0.55,
    })
  }

  // 4. 纤细地中海柏树（3 棵）+ 银绿橄榄树（1 棵）+ 垂坠九重葛洋红花瀑（零椰子树！）
  const cypressCoords: Array<[number, number, number]> = [
    [-2.75, -1.75, 1.18],
    [0.65, -2.55, 1.06],
    [3.25, -0.45, 0.94],
  ]
  for (let i = 0; i < cypressCoords.length; i += 1) {
    const [cx, cz, sc] = cypressCoords[i]
    const gy = Math.max(0.18, sampleTerrainHeight(placement.x + cx, placement.z + cz, islands))
    const cyp = new THREE.Group()
    cyp.position.set(cx, gy - 0.08, cz)
    cyp.scale.setScalar(sc)
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.11, 0.72, 6), mats.darkWood)
    trunk.position.y = 0.32
    cyp.add(trunk)
    const flameA = new THREE.Mesh(new THREE.ConeGeometry(0.42, 2.65, 9), cache.cypressGreenMat)
    flameA.position.y = 1.72
    cyp.add(flameA)
    const flameB = new THREE.Mesh(new THREE.SphereGeometry(0.4, 9, 8), cache.cypressGreenMat)
    flameB.scale.set(1.0, 1.55, 1.0)
    flameB.position.y = 1.15
    cyp.add(flameB)
    enableShadows(cyp, true, true)
    outer.add(cyp)
    swayNodes.push({
      obj: cyp,
      baseRotX: 0,
      baseRotY: 0,
      baseRotZ: 0,
      ampX: 0.028,
      ampY: 0,
      ampZ: 0.036,
      speed: 1.35 + i * 0.2,
      phase: i * 1.2,
    })
  }

  // 银绿橄榄树（左侧悬崖）
  const oliveGy = Math.max(0.18, sampleTerrainHeight(placement.x - 2.95, placement.z + 0.95, islands))
  const olive = new THREE.Group()
  olive.position.set(-2.95, oliveGy - 0.08, 0.95)
  const oCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.15, 0),
    new THREE.Vector3(0.14, 0.65, -0.06),
    new THREE.Vector3(-0.08, 1.35, 0.12),
  ])
  olive.add(new THREE.Mesh(createTaperedTubeGeometry(oCurve, 7, 6, 0.19, 0.1, 0.04, 4), mats.darkWood))
  for (const [ox, oy, oz, r] of [
    [-0.08, 1.65, 0.12, 0.74],
    [-0.58, 1.48, -0.18, 0.56],
    [0.48, 1.52, 0.26, 0.58],
  ]) {
    const puff = new THREE.Mesh(createOrganicBlobGeometry(r, ox * 5 + oz, 0.72, 0.15), cache.oliveLeafMat)
    puff.position.set(ox, oy, oz)
    olive.add(puff)
  }
  enableShadows(olive, true, true)
  outer.add(olive)

  // 艳丽洋红九重葛花瀑（垂坠在白墙、钟楼与露台边）
  const bougClusters: Array<[number, number, number, number]> = [
    [-1.72, 1.28, 0.56, 0.34],
    [-1.54, 0.88, 0.78, 0.3],
    [-1.82, 0.56, 0.92, 0.28],
    [-0.52, 1.72, 0.98, 0.32],
    [0.52, 1.72, 0.98, 0.3],
    [0.82, 0.68, 1.12, 0.32],
    [1.15, 0.42, 1.24, 0.26],
  ]
  for (let i = 0; i < bougClusters.length; i += 1) {
    const [bx, by, bz, r] = bougClusters[i]
    const flower = new THREE.Mesh(
      createOrganicBlobGeometry(r, i * 2.1, 0.85, 0.22),
      i % 2 === 0 ? cache.bougainvilleaMat : cache.bougainvilleaDeepMat,
    )
    flower.position.set(bx, by, bz)
    chapel.add(flower)
  }

  // 5. 希腊红陶双耳罐（Amphora）+ 蓝白条纹爱琴海遮阳伞
  const amphoraPts = [
    new THREE.Vector2(0.01, 0),
    new THREE.Vector2(0.11, 0.04),
    new THREE.Vector2(0.22, 0.26),
    new THREE.Vector2(0.19, 0.46),
    new THREE.Vector2(0.09, 0.58),
    new THREE.Vector2(0.14, 0.68),
  ]
  const amphoraGeo = new THREE.LatheGeometry(amphoraPts, 10)
  for (const [ax, az, sc] of [
    [-1.95, 1.65, 1.0],
    [-1.58, 1.88, 0.78],
    [1.18, 1.15, 0.88],
  ]) {
    const ay = Math.max(0.18, sampleTerrainHeight(placement.x + ax, placement.z + az, islands))
    const pot = new THREE.Mesh(amphoraGeo, cache.terracottaPotMat)
    pot.position.set(ax, ay - 0.02, az)
    pot.scale.setScalar(sc)
    pot.castShadow = true
    pot.receiveShadow = true
    outer.add(pot)
  }

  // 蓝白条纹海景遮阳伞 + 小圆桌
  const umbY = Math.max(0.18, sampleTerrainHeight(placement.x + 2.15, placement.z + 1.52, islands))
  const umbrella = new THREE.Group()
  umbrella.position.set(2.15, umbY - 0.04, 1.52)
  const uPole = new THREE.Mesh(new THREE.CylinderGeometry(0.038, 0.045, 1.75, 7), mats.wood)
  uPole.position.y = 0.88
  umbrella.add(uPole)
  const uTop = new THREE.Mesh(new THREE.ConeGeometry(1.06, 0.44, 12), cache.aegeanStripeMat)
  uTop.position.y = 1.78
  umbrella.add(uTop)
  const tableTop = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, 0.07, 12), cache.aegeanWhiteMat)
  tableTop.position.y = 0.66
  umbrella.add(tableTop)
  enableShadows(umbrella, true, true)
  outer.add(umbrella)

  // 6. 筹备施工道具 + 2 只戴爱琴海水手帽（'sailor'）的小 Biu 工匠
  attachRegionalConstructionCrew({
    outer,
    placement,
    islands,
    mats,
    cache,
    easelPos: [-2.18, 2.25, 0.62],
    cones: [
      [-1.08, 2.55],
      [0.45, 2.58],
      [2.65, 0.65],
    ],
    lumberPos: [2.72, 0.35, 0.25],
    barricadePos: [1.35, 2.45, -0.34],
    builders: [
      {
        color: '#0ea5e9',
        hat: 'sailor',
        x: -0.35,
        z: 1.75,
        rotY: 2.85,
        mode: 'builder',
        withHammer: true,
        scale: 0.95,
        phase: 0.35,
      },
      {
        color: '#fbbf24',
        hat: 'sailor',
        x: 1.15,
        z: 1.48,
        rotY: -2.2,
        mode: 'builder',
        withHammer: true,
        scale: 0.9,
        phase: 1.85,
      },
    ],
    blobs,
    sparkMotes,
    cautionLights,
  })

  const pointLight = new THREE.PointLight('#ffe2a8', 0.85, 10, 1.8)
  pointLight.position.set(-1.1, baseY + 1.8, 0.65)
  outer.add(pointLight)

  return {
    group: outer,
    peakOffset: 4.35,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    windmillRotor,
    sparkMotes,
    cautionLights,
    lanternSwings,
    swayNodes,
    pointLight,
  }
}

/** 🇺🇸 4e. 佛罗里达 · 落日海明威港（'floridakeys'） */
function buildFloridaKeysDiorama(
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

  const blobs: TownBlobActor[] = []
  const sparkMotes: SparkMote[] = []
  const cautionLights: THREE.Mesh[] = []
  const bobbingProps: BobbingProp[] = []

  // 1. 高耸红白螺旋纹佛罗里达礁岛灯塔（+ 旋转金色体积光束锥！）
  const lighthouse = new THREE.Group()
  lighthouse.position.set(-1.12, 0, -0.68)
  group.add(lighthouse)

  const lhBase = new THREE.Mesh(new THREE.CylinderGeometry(1.18, 1.38, 1.25, 18), cache.plazaStoneMat)
  lhBase.position.y = -0.45
  lighthouse.add(lhBase)

  const lhTower = new THREE.Mesh(
    new THREE.CylinderGeometry(0.62, 0.98, 3.85, 20),
    cache.lighthouseStripeMat,
  )
  lhTower.position.y = 2.02
  lighthouse.add(lhTower)

  // 观景廊台与黑色铸铁栏杆
  const gallery = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 0.78, 0.22, 18), cache.toriiDarkMat)
  gallery.position.y = 3.98
  lighthouse.add(gallery)
  const railRing = new THREE.Mesh(new THREE.TorusGeometry(0.9, 0.032, 6, 20), cache.toriiDarkMat)
  railRing.rotation.x = Math.PI * 0.5
  railRing.position.y = 4.35
  lighthouse.add(railRing)

  // 暖光玻璃灯室 + 暗红圆顶 + 金色避雷尖顶
  const lanternRoom = new THREE.Mesh(new THREE.CylinderGeometry(0.54, 0.54, 0.72, 14), lanternMat)
  lanternRoom.position.y = 4.44
  lighthouse.add(lanternRoom)
  const cupola = new THREE.Mesh(new THREE.ConeGeometry(0.66, 0.68, 14), cache.toriiRedMat)
  cupola.position.y = 5.1
  lighthouse.add(cupola)
  const spire = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.045, 0.42, 6), cache.goldMat)
  spire.position.y = 5.6
  lighthouse.add(spire)

  // 旋转暖金体积光束双锥（Additive Blending，白天落日黑夜都一眼震撼！）
  const beaconRotor = new THREE.Group()
  beaconRotor.position.set(0, 4.46, 0)
  const beamGeo = new THREE.ConeGeometry(1.22, 6.2, 16, 1, true)
  beamGeo.translate(0, -3.1, 0)
  beamGeo.rotateX(Math.PI * 0.5)
  for (const dir of [-1, 1]) {
    const beam = new THREE.Mesh(beamGeo, cache.lighthouseBeamMat)
    beam.rotation.y = dir > 0 ? 0 : Math.PI
    beam.rotation.x = 0.14
    beaconRotor.add(beam)
  }
  lighthouse.add(beaconRotor)

  // 环绕灯塔中上部的轻巧施工木脚手架
  const lhScaff = buildPartialScaffolding(
    0.85,
    1.15,
    0.35,
    1.05,
    1.25,
    2.55,
    mats.wood,
    mats.darkWood,
    cache,
  )
  lighthouse.add(lhScaff.group)
  cautionLights.push(lhScaff.beacon)
  enableShadows(lighthouse, true, true)

  // 2. 茂密佛罗里达青柠灌木丛（Key-Lime Shrubs，配椰子树！）
  const limeSpots: Array<[number, number, number]> = [
    [-2.48, -0.15, 0.95],
    [-2.25, -1.55, 0.82],
    [0.35, -1.65, 0.88],
    [-0.18, 0.72, 0.72],
  ]
  for (let i = 0; i < limeSpots.length; i += 1) {
    const [sx, sz, sc] = limeSpots[i]
    const gy = Math.max(0.18, sampleTerrainHeight(placement.x + sx, placement.z + sz, islands))
    const bush = new THREE.Group()
    bush.position.set(sx, gy - 0.04, sz)
    bush.scale.setScalar(sc)
    const mound = new THREE.Mesh(createOrganicBlobGeometry(0.56, i * 1.9, 0.72, 0.18), cache.keyLimeLeafMat)
    mound.position.y = 0.34
    bush.add(mound)
    for (let k = 0; k < 4; k += 1) {
      const ka = (k / 4) * TAU + i
      const lime = new THREE.Mesh(new THREE.SphereGeometry(0.085, 7, 6), cache.keyLimeFruitMat)
      lime.position.set(Math.cos(ka) * 0.42, 0.42 + (k % 2) * 0.12, Math.sin(ka) * 0.42)
      bush.add(lime)
    }
    enableShadows(bush, true, true)
    outer.add(bush)
  }

  // 3. 海明威基韦斯特木栈桥 + 马林鱼过磅龙门架（Marlin Weigh-In Gantry）+ 栖息在木桩上的可爱鹈鹕
  const jetty = buildSouthernJetty(placement, islands, mats, placement.radius * 0.38, 3.05, 1.56)
  jetty.group.position.x = 1.15
  outer.add(jetty.group)

  // 马林鱼过磅木质龙门架（矗立在栈桥入口处）
  const gantryY = Math.max(0.24, sampleTerrainHeight(placement.x + 1.15, placement.z + 2.15, islands))
  const gantry = new THREE.Group()
  gantry.position.set(1.15, gantryY - 0.04, 2.15)
  for (const gx of [-0.92, 0.92]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.105, 2.38, 7), mats.darkWood)
    post.position.set(gx, 1.19, 0)
    gantry.add(post)
    // 斜撑
    gantry.add(
      createStrutBetween(
        new THREE.Vector3(gx, 1.72, 0),
        new THREE.Vector3(gx * 0.48, 2.28, 0),
        0.048,
        mats.wood,
      ),
    )
  }
  const crossBeam = new THREE.Mesh(createRoundedSolid(2.26, 0.22, 0.24, 0.03, 0.01), mats.wood)
  crossBeam.position.set(0, 2.26, 0)
  gantry.add(crossBeam)
  // 复古过磅木牌与黄铜大秤钩
  const board = new THREE.Mesh(createRoundedSolid(1.18, 0.1, 0.34, 0.03, 0.01), cache.yachtTealMat)
  board.position.set(0, 2.52, 0.04)
  gantry.add(board)
  const scaleChain = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.56, 5), cache.goldMat)
  scaleChain.position.set(0, 1.96, 0)
  gantry.add(scaleChain)
  const hook = new THREE.Mesh(new THREE.TorusGeometry(0.11, 0.028, 6, 12, Math.PI * 1.4), cache.goldMat)
  hook.position.set(0, 1.62, 0)
  hook.rotation.z = Math.PI
  gantry.add(hook)
  enableShadows(gantry, true, true)
  outer.add(gantry)

  // 栈桥尽头木桩上的 2 只可爱佛罗里达海滨鹈鹕（Pelicans）
  for (const [px, pz, rot] of [
    [0.48, 5.12, 0.5],
    [1.82, 5.12, -0.6],
  ]) {
    const peli = new THREE.Group()
    peli.position.set(px, 1.0, pz)
    peli.rotation.y = rot
    const pBody = new THREE.Mesh(new THREE.SphereGeometry(0.18, 8, 7), cache.pelicanWhiteMat)
    pBody.scale.set(0.85, 1.15, 1.15)
    pBody.position.y = 0.14
    peli.add(pBody)
    const pHead = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 7), cache.pelicanWhiteMat)
    pHead.position.set(0, 0.36, 0.08)
    peli.add(pHead)
    const pBeak = new THREE.Mesh(new THREE.ConeGeometry(0.065, 0.32, 6), cache.pelicanBeakMat)
    pBeak.rotation.x = Math.PI * 0.52
    pBeak.position.set(0, 0.33, 0.28)
    peli.add(pBeak)
    enableShadows(peli, true, false)
    outer.add(peli)
  }

  // 4. 海明威复古远洋海钓游艇（白船身 + 青绿水线饰带 + 飞桥驾驶舱 + 双斜撑远洋海钓支架！）
  const yacht = new THREE.Group()
  yacht.position.set(3.65, 0.14, 4.45)
  yacht.rotation.y = -0.22
  // 流线型游艇白船身
  const yHull = new THREE.Mesh(createRoundedSolid(1.52, 3.65, 0.68, 0.42, 0.08), cache.yachtHullMat)
  yHull.position.set(0, -0.04, 0)
  yacht.add(yHull)
  // 经典复古青绿水线腰带
  const tealBand = new THREE.Mesh(createRoundedSolid(1.58, 3.55, 0.16, 0.4, 0.02), cache.yachtTealMat)
  tealBand.position.set(0, 0.24, 0)
  yacht.add(tealBand)
  // 船尾柚木海钓甲板与钓椅
  const sternDeck = new THREE.Mesh(createRoundedSolid(1.32, 1.25, 0.08, 0.1, 0.01), mats.wood)
  sternDeck.position.set(0, 0.62, -1.05)
  yacht.add(sternDeck)
  const chair = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.14, 0.36, 8), cache.yachtHullMat)
  chair.position.set(0, 0.84, -1.12)
  yacht.add(chair)
  // 白色船舱与环绕深色防风玻璃
  const cabin = new THREE.Mesh(createRoundedSolid(1.24, 1.55, 0.68, 0.18, 0.04), cache.yachtHullMat)
  cabin.position.set(0, 0.64, 0.35)
  yacht.add(cabin)
  const windshield = new THREE.Mesh(createRoundedSolid(1.16, 0.92, 0.36, 0.12, 0.02), cache.yachtGlassMat)
  windshield.position.set(0, 0.9, 0.66)
  yacht.add(windshield)
  // 飞桥（Flying Bridge）与顶棚
  const bridgeRail = new THREE.Mesh(createRoundedSolid(0.96, 0.85, 0.34, 0.12, 0.02), cache.yachtHullMat)
  bridgeRail.position.set(0, 1.32, 0.22)
  yacht.add(bridgeRail)
  const bimini = new THREE.Mesh(createRoundedSolid(1.18, 1.05, 0.08, 0.08, 0.01), cache.yachtTealMat)
  bimini.position.set(0, 2.02, 0.15)
  yacht.add(bimini)
  for (const bx of [-0.48, 0.48]) {
    for (const bz of [-0.24, 0.56]) {
      const strut = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.68, 5), cache.silverFishMat)
      strut.position.set(bx, 1.68, bz)
      yacht.add(strut)
    }
  }
  // 标志性双斜撑远洋海钓支架（Outrigger Fishing Poles）
  for (const dir of [-1, 1]) {
    const outrigger = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.032, 3.05, 6), cache.silverFishMat)
    outrigger.position.set(dir * 1.25, 2.15, -0.45)
    outrigger.rotation.set(-0.48, 0, -dir * 0.62)
    yacht.add(outrigger)
  }
  enableShadows(yacht, true, true)
  outer.add(yacht)
  bobbingProps.push({
    obj: yacht,
    baseY: 0.14,
    baseRotX: 0,
    baseRotZ: 0,
    bobAmp: 0.08,
    tiltAmp: 0.06,
    speed: 1.48,
    phase: 0.8,
  })

  // 5. 周期性凌空跃出水面的 3D 银蓝大旗鱼（Leaping Atlantic Blue Marlin！）
  const marlinPivot = new THREE.Group()
  const marlinBody = new THREE.Mesh(new THREE.ConeGeometry(0.18, 1.48, 9), cache.marlinBackMat)
  marlinBody.rotation.x = Math.PI * 0.5
  marlinBody.scale.set(0.72, 1.0, 1.08)
  marlinPivot.add(marlinBody)
  const marlinBelly = new THREE.Mesh(new THREE.ConeGeometry(0.145, 1.32, 8), cache.marlinBellyMat)
  marlinBelly.rotation.x = Math.PI * 0.5
  marlinBelly.position.set(0, -0.055, -0.04)
  marlinPivot.add(marlinBelly)
  // 锐利细长枪嘴（Spear Bill）
  const bill = new THREE.Mesh(new THREE.ConeGeometry(0.032, 0.62, 6), cache.marlinBackMat)
  bill.rotation.x = Math.PI * 0.5
  bill.position.set(0, 0.01, 0.98)
  marlinPivot.add(bill)
  // 高耸旗鱼帆状背鳍
  const sailFin = new THREE.Mesh(new THREE.ConeGeometry(0.24, 0.56, 4), cache.marlinBackMat)
  sailFin.scale.set(0.14, 1.0, 1.55)
  sailFin.position.set(0, 0.26, 0.04)
  sailFin.rotation.x = -0.32
  marlinPivot.add(sailFin)
  // 新月形分叉尾鳍（独立尾枢轴实现空中甩尾！）
  const tailPivot = new THREE.Group()
  tailPivot.position.set(0, 0, -0.72)
  const tailTop = new THREE.Mesh(new THREE.ConeGeometry(0.12, 0.44, 4), cache.marlinBackMat)
  tailTop.scale.set(0.18, 1.0, 0.65)
  tailTop.position.set(0, 0.16, -0.14)
  tailTop.rotation.x = -0.62
  tailPivot.add(tailTop)
  const tailBot = new THREE.Mesh(new THREE.ConeGeometry(0.12, 0.44, 4), cache.marlinBellyMat)
  tailBot.scale.set(0.18, 1.0, 0.65)
  tailBot.position.set(0, -0.16, -0.14)
  tailBot.rotation.x = Math.PI + 0.62
  tailPivot.add(tailBot)
  marlinPivot.add(tailPivot)
  enableShadows(marlinPivot, true, false)
  outer.add(marlinPivot)

  const splashRing = new THREE.Mesh(new THREE.RingGeometry(0.25, 0.58, 18), cache.splashRingMat)
  splashRing.rotation.x = -Math.PI * 0.5
  splashRing.position.set(-3.15, 0.06, 4.45)
  splashRing.visible = false
  outer.add(splashRing)

  const leapingMarlin: LeapingMarlinRig = {
    pivot: marlinPivot,
    tail: tailPivot,
    splashRing,
    centerX: -3.15,
    centerZ: 4.45,
    headingY: 0.65,
    arcRadius: 1.55,
    peakHeight: 2.15,
    cycleSec: 4.4,
    leapDurationSec: 1.55,
    phaseOffset: 0.8,
  }

  // 6. 筹备施工道具 + 2 只戴船长帽（'captain'）与潜水面镜（'goggles'）的小 Biu 工匠
  attachRegionalConstructionCrew({
    outer,
    placement,
    islands,
    mats,
    cache,
    easelPos: [-2.12, 1.78, 0.55],
    cones: [
      [-1.02, 2.38],
      [-0.08, 2.48],
      [2.32, 1.48],
    ],
    lumberPos: [2.25, 0.48, -0.35],
    barricadePos: [-0.88, 2.55, 0.25],
    builders: [
      {
        color: '#14b8a6',
        hat: 'captain',
        x: 0.48,
        z: 1.62,
        rotY: -2.4,
        mode: 'builder',
        withHammer: true,
        scale: 0.96,
        phase: 0.2,
      },
      {
        color: '#fb923c',
        hat: 'goggles',
        x: -1.18,
        z: 1.38,
        rotY: 2.75,
        mode: 'builder',
        withHammer: true,
        scale: 0.9,
        phase: 1.65,
      },
    ],
    blobs,
    sparkMotes,
    cautionLights,
  })

  const pointLight = new THREE.PointLight('#ffe08a', 1.15, 13, 1.6)
  pointLight.position.set(-1.12, baseY + 4.45, -0.68)
  outer.add(pointLight)

  return {
    group: outer,
    peakOffset: 5.95,
    dockTip: jetty.dockTip.clone().setX(placement.x + 1.15),
    blobs,
    beaconRotor,
    sparkMotes,
    cautionLights,
    bobbingProps,
    leapingMarlin,
    pointLight,
  }
}

// ============================================================================
// 主导出入口：构建 BIU 小镇地标岛屿或 5 大全球特色筹备钓场 3D 实景岛屿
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

  const landmarkKey: string = placement.landmarkKey ?? ''
  const isNonTropicalGlobalFishery =
    placement.kind === 'construction' &&
    (landmarkKey === 'qiandaohu' ||
      landmarkKey === 'setouchi' ||
      landmarkKey === 'lofoten' ||
      landmarkKey === 'santorini')

  // 2. 热带浅滩珊瑚礁与曲干椰林仅用于佛罗里达礁岛及热带岛屿（中/日/挪/希全部使用 100% 本地植被与海岸！）
  let palms: PalmRig[] = []
  if (!isNonTropicalGlobalFishery) {
    group.add(buildTownCoralEdge(placement, islands, mats, cache))
    const palmBundle = buildFramingPalms(placement, islands, mats, cache)
    group.add(palmBundle.group)
    palms = palmBundle.palms
    if (landmarkKey === 'floridakeys') {
      // 佛罗里达礁岛额外点缀 2 棵经典优雅海风椰树（灯塔右后与海岸西翼）
      const extraPalms: Array<[number, number, number, number, number]> = [
        [2.35, -1.75, 4.1, 1.15, -0.55],
        [-2.95, 0.95, 3.55, 0.95, 2.55],
      ]
      for (let i = 0; i < extraPalms.length; i += 1) {
        const [px, pz, h, lean, az] = extraPalms[i]
        const gy = Math.max(0.24, sampleTerrainHeight(placement.x + px, placement.z + pz, islands))
        const builtPalm = buildCurvedPalm(mats, cache, h, lean, az, placement.seed + 2.3 + i * 0.7)
        builtPalm.group.position.set(px, gy, pz)
        group.add(builtPalm.group)
        palms.push(builtPalm.rig)
      }
    }
  }

  // 3. 岛屿独立暖光窗灯材质（响应昼夜氛围与选中高亮）
  const lanternMat = mats.lanternGlow.clone()
  const centerY = sampleTerrainHeight(placement.x, placement.z, islands)
  const baseY = Math.max(0.82, centerY - 0.16)

  // 4. 分发构建 5 大全球特色筹备钓场 3D 微缩实景，或历史地标/通用施工岛
  let built: DistrictBuildResult
  if (placement.kind === 'construction') {
    if (landmarkKey === 'qiandaohu') {
      built = buildQiandaohuDiorama(placement, islands, mats, cache, lanternMat, baseY)
    } else if (landmarkKey === 'setouchi') {
      built = buildSetouchiDiorama(placement, islands, mats, cache, lanternMat, baseY)
    } else if (landmarkKey === 'lofoten') {
      built = buildLofotenDiorama(placement, islands, mats, cache, lanternMat, baseY)
    } else if (landmarkKey === 'santorini') {
      built = buildSantoriniDiorama(placement, islands, mats, cache, lanternMat, baseY)
    } else if (landmarkKey === 'floridakeys') {
      built = buildFloridaKeysDiorama(placement, islands, mats, cache, lanternMat, baseY)
    } else {
      built = buildConstructionIsland(placement, islands, mats, cache, baseY)
    }
  } else {
    if (landmarkKey === 'guild') {
      built = buildGuildHallLandmark(placement, islands, mats, cache, lanternMat, baseY)
    } else if (landmarkKey === 'farm') {
      built = buildFarmLandmark(placement, islands, mats, cache, lanternMat, baseY)
    } else if (landmarkKey === 'market') {
      built = buildMarketLandmark(placement, islands, mats, cache, lanternMat, baseY)
    } else {
      built = buildTownHallLandmark(placement, islands, mats, cache, lanternMat, baseY)
    }
  }
  group.add(built.group)

  // 5. 海平面脉冲选中 / 悬停主题柔光环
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
  const swayNodes = built.swayNodes
  const bobbingProps = built.bobbingProps
  const fallingParticles = built.fallingParticles
  const auroraUniforms = built.auroraUniforms
  const leapingMarlin = built.leapingMarlin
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

      // 1. 椰林海风轻拂（仅热带岛屿）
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

      // 3. 地标与区域特色动态机关（风车、灯塔光束、旗帜、喷泉、灯笼）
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

      // 4. 区域自然风动（竹林/垂柳/樱花冠/鲤鱼旗/云杉/晾晒鳕鱼/彩旗）
      if (swayNodes) {
        for (let i = 0; i < swayNodes.length; i += 1) {
          const s = swayNodes[i]
          const w1 = Math.sin(time * s.speed + s.phase)
          const w2 = Math.cos(time * (s.speed * 0.78) + s.phase * 1.3)
          s.obj.rotation.x = s.baseRotX + w1 * s.ampX
          s.obj.rotation.y = s.baseRotY + w2 * s.ampY
          s.obj.rotation.z = s.baseRotZ + w1 * s.ampZ
        }
      }

      // 5. 水面轻摇漂浮物（乌篷船 / 荷叶 / 北极浮冰 / 海明威海钓游艇）
      if (bobbingProps) {
        for (let i = 0; i < bobbingProps.length; i += 1) {
          const bp = bobbingProps[i]
          const wave = Math.sin(time * bp.speed + bp.phase)
          const cross = Math.cos(time * (bp.speed * 0.82) + bp.phase * 1.2)
          bp.obj.position.y = bp.baseY + wave * bp.bobAmp
          bp.obj.rotation.x = bp.baseRotX + cross * bp.tiltAmp
          bp.obj.rotation.z = bp.baseRotZ + wave * bp.tiltAmp
        }
      }

      // 6. 3D 飘落樱花花瓣 / 北极雪花粒子（零分配循环飘洒）
      if (fallingParticles) {
        for (let i = 0; i < fallingParticles.length; i += 1) {
          const fp = fallingParticles[i]
          const u = (time * fp.speed + fp.phase) % 1
          const y = fp.maxY - u * (fp.maxY - fp.minY)
          const sw = time * fp.swirlSpeed + fp.phase * TAU
          fp.mesh.position.set(
            fp.baseX + Math.sin(sw) * fp.swirlRadius,
            y,
            fp.baseZ + Math.cos(sw * 0.85) * fp.swirlRadius,
          )
          fp.mesh.rotation.set(
            time * fp.tumbleSpeed + i,
            time * (fp.tumbleSpeed * 0.7) + i,
            Math.sin(sw) * 0.8,
          )
        }
      }

      // 7. 挪威峡湾极光光幕 GPU 波动
      if (auroraUniforms) {
        auroraUniforms.uTime.value = time
      }

      // 8. 佛罗里达大西洋蓝枪鱼周期性破水凌空跃弧
      if (leapingMarlin) {
        const m = leapingMarlin
        const localT = (time + m.phaseOffset) % m.cycleSec
        if (localT < m.leapDurationSec) {
          const u = localT / m.leapDurationSec
          const sinU = Math.sin(u * Math.PI)
          const cosU = Math.cos(u * Math.PI)
          const along = (u - 0.5) * 2 * m.arcRadius
          const dirX = Math.sin(m.headingY)
          const dirZ = Math.cos(m.headingY)
          const y = sinU * m.peakHeight - 0.52
          const dy = cosU * Math.PI * m.peakHeight
          const dAlong = 2 * m.arcRadius
          const pitch = -Math.atan2(dy, dAlong)

          m.pivot.visible = true
          m.pivot.position.set(m.centerX + dirX * along, y, m.centerZ + dirZ * along)
          m.pivot.rotation.set(pitch, m.headingY, Math.sin(u * Math.PI * 3) * 0.14)
          m.tail.rotation.y = Math.sin(time * 22) * 0.34

          // 破水与入水瞬间的白浪涟漪环
          if (u < 0.28) {
            const su = u / 0.28
            m.splashRing.visible = true
            m.splashRing.position.set(
              m.centerX - dirX * m.arcRadius * 0.82,
              0.06,
              m.centerZ - dirZ * m.arcRadius * 0.82,
            )
            m.splashRing.scale.setScalar(0.6 + su * 1.45)
          } else if (u > 0.74) {
            const su = (u - 0.74) / 0.26
            m.splashRing.visible = true
            m.splashRing.position.set(
              m.centerX + dirX * m.arcRadius * 0.82,
              0.06,
              m.centerZ + dirZ * m.arcRadius * 0.82,
            )
            m.splashRing.scale.setScalar(0.6 + su * 1.55)
          } else {
            m.splashRing.visible = false
          }
        } else {
          m.pivot.visible = false
          m.splashRing.visible = false
        }
      }

      // 9. 施工敲击火星 + 江南烟雨/温泉蒸汽 + 警示灯闪烁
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

      // 10. 暖光灯笼与点光源响应昼夜主题
      lanternMat.emissiveIntensity =
        Math.max(0.38, opts.lanternIntensity) + (opts.selected ? 0.55 : opts.hovered ? 0.28 : 0)
      if (pointLight) {
        pointLight.intensity =
          Math.max(0.22, opts.lanternIntensity * 0.9) * (0.94 + 0.06 * Math.sin(time * 4.6 + seed * 8))
      }

      // 11. 海平面主题选中 / 悬停柔光环
      const baseIdle = isConstruction ? 0.12 : 0
      const targetOpacity = opts.selected ? 0.62 : opts.hovered ? 0.36 : baseIdle
      haloMat.opacity += (targetOpacity - haloMat.opacity) * Math.min(1, clampedDt * 8)
      const pulse = 1 + Math.sin(time * 2.4 + seed * 5) * 0.026
      haloRing.scale.set(pulse, pulse, 1)
    },
  }
}
