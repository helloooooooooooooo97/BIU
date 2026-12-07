/**
 * BIU 环球钓场 · 🇨🇳 中国六大钓场（5 座施工筹备地域名胜 + 历史小镇地标）3D 建模模块
 * 5 座中国绝美名胜筹备钓场（全部 100% 本地植被地貌，严禁热带椰子树）：
 * - 'jiuzhaigou' 💧 四川·九寨沟：珍珠滩叠水瀑布、金黄钙华浅池埂、藏式彩绘木栈道与五彩经幡亭、红枫白桦彩林、水中沉木、山谷轻雾、呆萌 3D 小熊猫、藏式红檐毡帽小 Biu
 * - 'wuhan'      🌉 湖北·武汉长江：多层金顶飞檐黄鹤楼（配轻型竹木修缮架）、跨江双层钢架长江大桥 + 往返 3D 迷你小火车、江城霓虹码头牌、热干面小推车、江滩梧桐树
 * - 'duanqiao'   ❄️ 杭州·断桥残雪：半雪半青石拱断桥、水中 3 座发光三潭印月石塔、远景微缩雷峰塔剪影、覆雪垂柳与傲雪红梅、枯荷叶、江南乌篷画舫、3D 江南细雪
 * - 'huanghe'    🐉 陕晋·黄河钓场：阶梯琥珀熔金壶口瀑布 + 上升水雾 + 3D 七色彩虹拱、持续旋转巨型木质黄河古水车、红灯笼拱形黄土窑洞、威武龙门石牌坊、非遗羊皮筏子、白羊肚手巾小 Biu
 * - 'sailimu'    💎 新疆·赛里木湖：洁白彩纹哈萨克毡房、环湖灯塔与 S 弯木栈道、高大覆雪天山云杉、金黄高原野花丛与远处雪峰岩块、湖畔晶莹蓝冰微光点、新疆花帽小 Biu
 * 共享几何体与程序化 Canvas 贴图缓存，update() 严格零 GC 分配，60fps 丝滑稳定。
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

interface WaterfallStripAnim {
  mesh: THREE.Mesh
  x: number
  startY: number
  endY: number
  startZ: number
  endZ: number
  speed: number
  phase: number
  baseScaleX: number
  baseScaleY: number
}

interface ShuttleTrainAnim {
  group: THREE.Group
  minX: number
  maxX: number
  y: number
  z: number
  transitSec: number
  pauseSec: number
}

interface WheelRotorAnim {
  obj: THREE.Object3D
  axis: 'x' | 'y' | 'z'
  speed: number
}

interface TwinkleNode {
  mesh: THREE.Mesh
  baseScale: number
  amp: number
  speed: number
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
  petalGeo: THREE.BufferGeometry
  snowflakeGeo: THREE.BufferGeometry
  lotusPadGeo: THREE.BufferGeometry
  buntingFlagGeo: THREE.BufferGeometry
  waterfallStreakGeo: THREE.BufferGeometry
  prayerFlagGeo: THREE.BufferGeometry
  spruceTierGeo: THREE.BufferGeometry
  spruceSnowCapGeo: THREE.BufferGeometry
  wildflowerGeo: THREE.BufferGeometry
  iceCrystalGeo: THREE.BufferGeometry
  iceSparkleGeo: THREE.BufferGeometry
  sheepskinBladderGeo: THREE.BufferGeometry
  plumBlossomGeo: THREE.BufferGeometry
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
  // 共享中式建筑 / 自然材质
  graniteStoneMat: THREE.MeshStandardMaterial
  vermilionLacquerMat: THREE.MeshStandardMaterial
  huiSlateRoofMat: THREE.MeshStandardMaterial
  snowWhiteMat: THREE.MeshStandardMaterial
  snowflakeMat: THREE.MeshStandardMaterial
  shojiGlowMat: THREE.MeshStandardMaterial
  wupengCanopyMat: THREE.MeshStandardMaterial
  lighthouseBeamMat: THREE.MeshBasicMaterial
  // 💧 九寨沟材质
  travertineGoldMat: THREE.MeshStandardMaterial
  jiuzhaiPoolMat: THREE.MeshStandardMaterial
  jiuzhaiFallMat: THREE.MeshStandardMaterial
  waterFoamWhiteMat: THREE.MeshStandardMaterial
  tibetanTrimMat: THREE.MeshStandardMaterial
  birchBarkMat: THREE.MeshStandardMaterial
  mapleRedMat: THREE.MeshStandardMaterial
  mapleOrangeMat: THREE.MeshStandardMaterial
  birchGoldMat: THREE.MeshStandardMaterial
  sunkenLogMat: THREE.MeshStandardMaterial
  prayerBlueMat: THREE.MeshStandardMaterial
  prayerWhiteMat: THREE.MeshStandardMaterial
  prayerRedMat: THREE.MeshStandardMaterial
  prayerGreenMat: THREE.MeshStandardMaterial
  prayerYellowMat: THREE.MeshStandardMaterial
  pandaRussetMat: THREE.MeshStandardMaterial
  pandaDarkMat: THREE.MeshStandardMaterial
  pandaCreamMat: THREE.MeshStandardMaterial
  // 🌉 武汉长江材质
  wuhanStoneMat: THREE.MeshStandardMaterial
  huangheTileGoldMat: THREE.MeshStandardMaterial
  wuhanPlaqueMat: THREE.MeshStandardMaterial
  bridgeSteelMat: THREE.MeshStandardMaterial
  bridgeTowerMat: THREE.MeshStandardMaterial
  trainGreenMat: THREE.MeshStandardMaterial
  wuhanNeonSignMat: THREE.MeshStandardMaterial
  neonCyanMat: THREE.MeshStandardMaterial
  neonCoralMat: THREE.MeshStandardMaterial
  reganmianSignMat: THREE.MeshStandardMaterial
  sycamoreBarkMat: THREE.MeshStandardMaterial
  sycamoreLeafMat: THREE.MeshStandardMaterial
  sycamoreGoldLeafMat: THREE.MeshStandardMaterial
  // ❄️ 杭州断桥残雪材质
  duanqiaoBluestoneMat: THREE.MeshStandardMaterial
  leifengBronzeMat: THREE.MeshStandardMaterial
  winterWillowMat: THREE.MeshStandardMaterial
  plumRedMat: THREE.MeshStandardMaterial
  plumPinkMat: THREE.MeshStandardMaterial
  witheredLotusMat: THREE.MeshStandardMaterial
  moonGlintMat: THREE.MeshBasicMaterial
  // 🐉 陕晋黄河材质
  loessCliffMat: THREE.MeshStandardMaterial
  loessLightMat: THREE.MeshStandardMaterial
  hukouWaterMat: THREE.MeshStandardMaterial
  hukouFoamMat: THREE.MeshStandardMaterial
  waterwheelWoodMat: THREE.MeshStandardMaterial
  longmenStoneMat: THREE.MeshStandardMaterial
  longmenPlaqueMat: THREE.MeshStandardMaterial
  sheepskinMat: THREE.MeshStandardMaterial
  loessFoliageMat: THREE.MeshStandardMaterial
  rainbowMats: readonly THREE.MeshBasicMaterial[]
  // 💎 新疆赛里木湖材质
  yurtWhiteMat: THREE.MeshStandardMaterial
  kazakhBandMat: THREE.MeshStandardMaterial
  sailimuBlueMat: THREE.MeshStandardMaterial
  tianshanSpruceMat: THREE.MeshStandardMaterial
  alpineRockMat: THREE.MeshStandardMaterial
  wildflowerGoldMat: THREE.MeshStandardMaterial
  wildflowerAmberMat: THREE.MeshStandardMaterial
  wildflowerVioletMat: THREE.MeshStandardMaterial
  sailimuIceMat: THREE.MeshStandardMaterial
  iceSparkleMat: THREE.MeshBasicMaterial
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

function bakeTibetanTrimTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(256, 64, (ctx, w, h) => {
    ctx.fillStyle = '#8b1e24'
    ctx.fillRect(0, 0, w, h)
    // 顶部金色与青绿松石饰带
    ctx.fillStyle = '#fbbf24'
    ctx.fillRect(0, 0, w, 10)
    ctx.fillStyle = '#14b8a6'
    ctx.fillRect(0, 12, w, 10)
    ctx.fillStyle = '#1d4ed8'
    ctx.fillRect(0, h - 12, w, 12)
    // 藏式回纹金色方格与雪白圆珠
    ctx.strokeStyle = '#fde68a'
    ctx.lineWidth = 3
    for (let x = 8; x < w; x += 32) {
      ctx.strokeRect(x, 26, 20, 20)
      ctx.fillStyle = '#fffbeb'
      ctx.beginPath()
      ctx.arc(x + 10, 36, 4.5, 0, TAU)
      ctx.fill()
    }
  })
}

function bakeBirchBarkTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(128, 128, (ctx, w, h) => {
    ctx.fillStyle = '#f5f3ed'
    ctx.fillRect(0, 0, w, h)
    // 白桦经典横向墨褐树皮皮孔条纹
    ctx.fillStyle = '#3f3a34'
    const marks: Array<[number, number, number, number]> = [
      [10, 14, 38, 4],
      [68, 26, 44, 5],
      [20, 48, 52, 4],
      [78, 64, 36, 6],
      [8, 86, 48, 5],
      [58, 104, 54, 4],
      [34, 118, 28, 3],
    ]
    for (const [x, y, rw, rh] of marks) {
      ctx.fillRect(x, y, rw, rh)
    }
    ctx.fillStyle = 'rgba(120, 110, 95, 0.22)'
    for (let y = 6; y < h; y += 18) {
      ctx.fillRect(0, y, w, 2)
    }
  })
}

function bakeWuhanPlaqueTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(128, 256, (ctx, w, h) => {
    ctx.fillStyle = '#7f1d1d'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = 10
    ctx.strokeRect(8, 8, w - 16, h - 16)
    ctx.strokeStyle = '#fef08a'
    ctx.lineWidth = 3
    ctx.strokeRect(18, 18, w - 36, h - 36)
    ctx.fillStyle = '#fde047'
    ctx.font = 'bold 52px serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('黄', w * 0.5, 68)
    ctx.fillText('鹤', w * 0.5, 132)
    ctx.fillText('楼', w * 0.5, 196)
  })
}

function bakeWuhanNeonTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(256, 128, (ctx, w, h) => {
    ctx.fillStyle = '#0f172a'
    ctx.fillRect(0, 0, w, h)
    // 赛博霓虹青框与橙粉横条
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
    ctx.fillText('江城码头', w * 0.5, 52)
    ctx.fillStyle = '#38bdf8'
    ctx.font = 'bold 20px sans-serif'
    ctx.fillText('WUHAN · YANGTZE', w * 0.5, 94)
  })
}

function bakeReganmianSignTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(256, 96, (ctx, w, h) => {
    ctx.fillStyle = '#fff7ed'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#ea580c'
    ctx.lineWidth = 8
    ctx.strokeRect(4, 4, w - 8, h - 8)
    ctx.fillStyle = '#c2410c'
    ctx.font = 'bold 40px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('武汉热干面', w * 0.5, h * 0.52)
  })
}

function bakeLongmenPlaqueTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(256, 96, (ctx, w, h) => {
    ctx.fillStyle = '#5c341d'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 8
    ctx.strokeRect(6, 6, w - 12, h - 12)
    ctx.fillStyle = '#fde047'
    ctx.font = 'bold 46px serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('跃 龙 门', w * 0.5, h * 0.52)
  })
}

function bakeKazakhBandTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(256, 64, (ctx, w, h) => {
    ctx.fillStyle = '#f8fafc'
    ctx.fillRect(0, 0, w, h)
    // 哈萨克毡房红蓝彩纹几何织带
    ctx.fillStyle = '#1d4ed8'
    ctx.fillRect(0, 0, w, 10)
    ctx.fillRect(0, h - 10, w, 10)
    ctx.fillStyle = '#dc2626'
    ctx.fillRect(0, 12, w, h - 24)
    for (let x = 16; x < w; x += 32) {
      // 金白菱形羊角几何纹
      ctx.fillStyle = '#fef08a'
      ctx.beginPath()
      ctx.moveTo(x, 16)
      ctx.lineTo(x + 12, 32)
      ctx.lineTo(x, 48)
      ctx.lineTo(x - 12, 32)
      ctx.closePath()
      ctx.fill()
      ctx.fillStyle = '#1d4ed8'
      ctx.beginPath()
      ctx.moveTo(x, 23)
      ctx.lineTo(x + 6, 32)
      ctx.lineTo(x, 41)
      ctx.lineTo(x - 6, 32)
      ctx.closePath()
      ctx.fill()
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

  const buntingShape = new THREE.Shape()
  buntingShape.moveTo(-0.12, 0)
  buntingShape.lineTo(0.12, 0)
  buntingShape.lineTo(0, -0.24)
  buntingShape.closePath()
  const buntingFlagGeo = new THREE.ShapeGeometry(buntingShape)

  const waterfallStreakGeo = new THREE.BoxGeometry(0.11, 0.36, 0.06)
  const prayerFlagGeo = new THREE.PlaneGeometry(0.24, 0.19)
  const spruceTierGeo = new THREE.ConeGeometry(0.72, 1.05, 8)
  const spruceSnowCapGeo = new THREE.ConeGeometry(0.56, 0.42, 8)
  const wildflowerGeo = new THREE.DodecahedronGeometry(0.085, 0)
  const iceCrystalGeo = new THREE.OctahedronGeometry(0.18, 0)
  iceCrystalGeo.scale(0.85, 1.45, 0.75)
  const iceSparkleGeo = new THREE.OctahedronGeometry(0.065, 0)
  const sheepskinBladderGeo = new THREE.CapsuleGeometry(0.13, 0.34, 5, 8)
  const plumBlossomGeo = new THREE.IcosahedronGeometry(0.14, 0)

  const hazardTex = bakeHazardStripeTexture()
  const blueprintTex = bakeBlueprintTexture()
  const clockTex = bakeClockFaceTexture()
  const coralStripeTex = bakeStripedAwningTexture('#fb7185')
  const mintStripeTex = bakeStripedAwningTexture('#2dd4bf')
  const sunnyStripeTex = bakeStripedAwningTexture('#fbbf24')
  const shojiTex = bakeShojiLatticeTexture()
  const tibetanTrimTex = bakeTibetanTrimTexture()
  const birchBarkTex = bakeBirchBarkTexture()
  const wuhanPlaqueTex = bakeWuhanPlaqueTexture()
  const wuhanNeonTex = bakeWuhanNeonTexture()
  const reganmianSignTex = bakeReganmianSignTexture()
  const longmenPlaqueTex = bakeLongmenPlaqueTexture()
  const kazakhBandTex = bakeKazakhBandTexture()

  const rainbowColors = ['#ef4444', '#f97316', '#facc15', '#22c55e', '#06b6d4', '#3b82f6', '#a855f7']
  const rainbowMats = rainbowColors.map(
    (hex) =>
      new THREE.MeshBasicMaterial({
        color: hex,
        transparent: true,
        opacity: 0.44,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
  )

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
    buntingFlagGeo,
    waterfallStreakGeo,
    prayerFlagGeo,
    spruceTierGeo,
    spruceSnowCapGeo,
    wildflowerGeo,
    iceCrystalGeo,
    iceSparkleGeo,
    sheepskinBladderGeo,
    plumBlossomGeo,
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
    // 共享中式建筑 / 自然材质
    graniteStoneMat: new THREE.MeshStandardMaterial({
      color: '#8e99a6',
      roughness: 0.88,
      metalness: 0.04,
    }),
    vermilionLacquerMat: new THREE.MeshStandardMaterial({
      color: '#c9362b',
      emissive: '#7f1d1d',
      emissiveIntensity: 0.14,
      roughness: 0.34,
      metalness: 0.08,
    }),
    huiSlateRoofMat: new THREE.MeshStandardMaterial({
      color: '#25303d',
      roughness: 0.68,
      metalness: 0.12,
    }),
    snowWhiteMat: new THREE.MeshStandardMaterial({
      color: '#f8fafc',
      emissive: '#dbeafe',
      emissiveIntensity: 0.16,
      roughness: 0.76,
    }),
    snowflakeMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#e0f2fe',
      emissiveIntensity: 0.65,
      roughness: 0.25,
    }),
    shojiGlowMat: new THREE.MeshStandardMaterial({
      color: shojiTex ? '#ffffff' : '#fef3c7',
      ...(shojiTex ? { map: shojiTex } : {}),
      emissive: '#fde68a',
      emissiveIntensity: 0.58,
      roughness: 0.5,
    }),
    wupengCanopyMat: new THREE.MeshStandardMaterial({
      color: '#1f2937',
      roughness: 0.86,
      side: THREE.DoubleSide,
    }),
    lighthouseBeamMat: new THREE.MeshBasicMaterial({
      color: '#fde68a',
      transparent: true,
      opacity: 0.26,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
    // 💧 四川 · 九寨沟
    travertineGoldMat: new THREE.MeshStandardMaterial({
      color: '#e0ba66',
      roughness: 0.72,
      metalness: 0.04,
    }),
    jiuzhaiPoolMat: new THREE.MeshStandardMaterial({
      color: '#2ee8d4',
      emissive: '#0d9488',
      emissiveIntensity: 0.38,
      roughness: 0.12,
      metalness: 0.12,
      transparent: true,
      opacity: 0.9,
    }),
    jiuzhaiFallMat: new THREE.MeshStandardMaterial({
      color: '#99f6e4',
      emissive: '#2dd4bf',
      emissiveIntensity: 0.35,
      roughness: 0.18,
      transparent: true,
      opacity: 0.78,
      side: THREE.DoubleSide,
    }),
    waterFoamWhiteMat: new THREE.MeshStandardMaterial({
      color: '#f8ffff',
      emissive: '#ccfbf1',
      emissiveIntensity: 0.52,
      roughness: 0.3,
      transparent: true,
      opacity: 0.92,
    }),
    tibetanTrimMat: new THREE.MeshStandardMaterial({
      color: tibetanTrimTex ? '#ffffff' : '#991b1b',
      ...(tibetanTrimTex ? { map: tibetanTrimTex } : {}),
      roughness: 0.54,
      metalness: 0.08,
    }),
    birchBarkMat: new THREE.MeshStandardMaterial({
      color: birchBarkTex ? '#ffffff' : '#f5f3ed',
      ...(birchBarkTex ? { map: birchBarkTex } : {}),
      roughness: 0.78,
    }),
    mapleRedMat: new THREE.MeshStandardMaterial({
      color: '#dc2626',
      emissive: '#991b1b',
      emissiveIntensity: 0.16,
      roughness: 0.62,
    }),
    mapleOrangeMat: new THREE.MeshStandardMaterial({
      color: '#ea580c',
      emissive: '#9a3412',
      emissiveIntensity: 0.14,
      roughness: 0.64,
    }),
    birchGoldMat: new THREE.MeshStandardMaterial({
      color: '#facc15',
      emissive: '#ca8a04',
      emissiveIntensity: 0.18,
      roughness: 0.58,
    }),
    sunkenLogMat: new THREE.MeshStandardMaterial({
      color: '#c7b89c',
      roughness: 0.88,
      metalness: 0.02,
    }),
    prayerBlueMat: new THREE.MeshStandardMaterial({
      color: '#2563eb',
      emissive: '#1d4ed8',
      emissiveIntensity: 0.18,
      roughness: 0.52,
      side: THREE.DoubleSide,
    }),
    prayerWhiteMat: new THREE.MeshStandardMaterial({
      color: '#f8fafc',
      emissive: '#e2e8f0',
      emissiveIntensity: 0.16,
      roughness: 0.56,
      side: THREE.DoubleSide,
    }),
    prayerRedMat: new THREE.MeshStandardMaterial({
      color: '#dc2626',
      emissive: '#991b1b',
      emissiveIntensity: 0.18,
      roughness: 0.52,
      side: THREE.DoubleSide,
    }),
    prayerGreenMat: new THREE.MeshStandardMaterial({
      color: '#16a34a',
      emissive: '#15803d',
      emissiveIntensity: 0.18,
      roughness: 0.52,
      side: THREE.DoubleSide,
    }),
    prayerYellowMat: new THREE.MeshStandardMaterial({
      color: '#eab308',
      emissive: '#a16207',
      emissiveIntensity: 0.18,
      roughness: 0.52,
      side: THREE.DoubleSide,
    }),
    pandaRussetMat: new THREE.MeshStandardMaterial({
      color: '#c84b18',
      emissive: '#7c2d12',
      emissiveIntensity: 0.1,
      roughness: 0.72,
    }),
    pandaDarkMat: new THREE.MeshStandardMaterial({
      color: '#292524',
      roughness: 0.78,
    }),
    pandaCreamMat: new THREE.MeshStandardMaterial({
      color: '#fff7ed',
      roughness: 0.72,
    }),
    // 🌉 湖北 · 武汉长江
    wuhanStoneMat: new THREE.MeshStandardMaterial({
      color: '#738290',
      roughness: 0.86,
      metalness: 0.06,
    }),
    huangheTileGoldMat: new THREE.MeshStandardMaterial({
      color: '#eab308',
      emissive: '#a16207',
      emissiveIntensity: 0.22,
      roughness: 0.3,
      metalness: 0.45,
    }),
    wuhanPlaqueMat: new THREE.MeshStandardMaterial({
      color: wuhanPlaqueTex ? '#ffffff' : '#7f1d1d',
      ...(wuhanPlaqueTex ? { map: wuhanPlaqueTex } : {}),
      emissive: '#b45309',
      emissiveIntensity: 0.26,
      roughness: 0.36,
    }),
    bridgeSteelMat: new THREE.MeshStandardMaterial({
      color: '#475569',
      roughness: 0.44,
      metalness: 0.62,
    }),
    bridgeTowerMat: new THREE.MeshStandardMaterial({
      color: '#d6cfc2',
      roughness: 0.82,
      metalness: 0.05,
    }),
    trainGreenMat: new THREE.MeshStandardMaterial({
      color: '#15803d',
      emissive: '#14532d',
      emissiveIntensity: 0.16,
      roughness: 0.34,
      metalness: 0.24,
    }),
    wuhanNeonSignMat: new THREE.MeshStandardMaterial({
      color: wuhanNeonTex ? '#ffffff' : '#0f172a',
      ...(wuhanNeonTex ? { map: wuhanNeonTex } : {}),
      emissive: '#38bdf8',
      ...(wuhanNeonTex ? { emissiveMap: wuhanNeonTex } : {}),
      emissiveIntensity: 0.85,
      roughness: 0.24,
    }),
    neonCyanMat: new THREE.MeshStandardMaterial({
      color: '#22d3ee',
      emissive: '#06b6d4',
      emissiveIntensity: 1.45,
      roughness: 0.18,
    }),
    neonCoralMat: new THREE.MeshStandardMaterial({
      color: '#fb7185',
      emissive: '#f43f5e',
      emissiveIntensity: 1.35,
      roughness: 0.18,
    }),
    reganmianSignMat: new THREE.MeshStandardMaterial({
      color: reganmianSignTex ? '#ffffff' : '#fff7ed',
      ...(reganmianSignTex ? { map: reganmianSignTex } : {}),
      emissive: '#fed7aa',
      emissiveIntensity: 0.28,
      roughness: 0.46,
    }),
    sycamoreBarkMat: new THREE.MeshStandardMaterial({
      color: '#8f8472',
      roughness: 0.88,
    }),
    sycamoreLeafMat: new THREE.MeshStandardMaterial({
      color: '#4d8b46',
      emissive: '#1f4d24',
      emissiveIntensity: 0.08,
      roughness: 0.68,
    }),
    sycamoreGoldLeafMat: new THREE.MeshStandardMaterial({
      color: '#d9a43b',
      emissive: '#854d0e',
      emissiveIntensity: 0.12,
      roughness: 0.66,
    }),
    // ❄️ 杭州 · 断桥残雪
    duanqiaoBluestoneMat: new THREE.MeshStandardMaterial({
      color: '#4b5a69',
      roughness: 0.72,
      metalness: 0.08,
    }),
    leifengBronzeMat: new THREE.MeshStandardMaterial({
      color: '#8c6d46',
      emissive: '#4a351c',
      emissiveIntensity: 0.14,
      roughness: 0.48,
      metalness: 0.42,
    }),
    winterWillowMat: new THREE.MeshStandardMaterial({
      color: '#7fa18b',
      roughness: 0.74,
      side: THREE.DoubleSide,
    }),
    plumRedMat: new THREE.MeshStandardMaterial({
      color: '#e11d48',
      emissive: '#9f1239',
      emissiveIntensity: 0.24,
      roughness: 0.52,
    }),
    plumPinkMat: new THREE.MeshStandardMaterial({
      color: '#fb7185',
      emissive: '#be123c',
      emissiveIntensity: 0.2,
      roughness: 0.54,
    }),
    witheredLotusMat: new THREE.MeshStandardMaterial({
      color: '#7a5a3a',
      roughness: 0.86,
      side: THREE.DoubleSide,
    }),
    moonGlintMat: new THREE.MeshBasicMaterial({
      color: '#fde68a',
      transparent: true,
      opacity: 0.42,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
    // 🐉 陕晋 · 黄河钓场
    loessCliffMat: new THREE.MeshStandardMaterial({
      color: '#b46535',
      roughness: 0.9,
      metalness: 0.02,
    }),
    loessLightMat: new THREE.MeshStandardMaterial({
      color: '#d4945a',
      roughness: 0.88,
      metalness: 0.02,
    }),
    hukouWaterMat: new THREE.MeshStandardMaterial({
      color: '#f59e0b',
      emissive: '#d97706',
      emissiveIntensity: 0.42,
      roughness: 0.18,
      metalness: 0.12,
      transparent: true,
      opacity: 0.88,
      side: THREE.DoubleSide,
    }),
    hukouFoamMat: new THREE.MeshStandardMaterial({
      color: '#fef3c7',
      emissive: '#fde68a',
      emissiveIntensity: 0.52,
      roughness: 0.34,
      transparent: true,
      opacity: 0.9,
    }),
    waterwheelWoodMat: new THREE.MeshStandardMaterial({
      color: '#7c4a26',
      roughness: 0.82,
      metalness: 0.04,
    }),
    longmenStoneMat: new THREE.MeshStandardMaterial({
      color: '#c4ab8c',
      roughness: 0.82,
      metalness: 0.05,
    }),
    longmenPlaqueMat: new THREE.MeshStandardMaterial({
      color: longmenPlaqueTex ? '#ffffff' : '#5c341d',
      ...(longmenPlaqueTex ? { map: longmenPlaqueTex } : {}),
      emissive: '#b45309',
      emissiveIntensity: 0.24,
      roughness: 0.4,
    }),
    sheepskinMat: new THREE.MeshStandardMaterial({
      color: '#e8c99b',
      roughness: 0.62,
      metalness: 0.02,
    }),
    loessFoliageMat: new THREE.MeshStandardMaterial({
      color: '#7f8c38',
      roughness: 0.78,
    }),
    rainbowMats,
    // 💎 新疆 · 赛里木湖
    yurtWhiteMat: new THREE.MeshStandardMaterial({
      color: '#fbfdff',
      emissive: '#e2e8f0',
      emissiveIntensity: 0.08,
      roughness: 0.72,
    }),
    kazakhBandMat: new THREE.MeshStandardMaterial({
      color: kazakhBandTex ? '#ffffff' : '#dc2626',
      ...(kazakhBandTex ? { map: kazakhBandTex } : {}),
      roughness: 0.54,
    }),
    sailimuBlueMat: new THREE.MeshStandardMaterial({
      color: '#0284c7',
      emissive: '#0369a1',
      emissiveIntensity: 0.22,
      roughness: 0.34,
      metalness: 0.14,
    }),
    tianshanSpruceMat: new THREE.MeshStandardMaterial({
      color: '#175436',
      roughness: 0.76,
    }),
    alpineRockMat: new THREE.MeshStandardMaterial({
      color: '#475569',
      roughness: 0.9,
      metalness: 0.06,
    }),
    wildflowerGoldMat: new THREE.MeshStandardMaterial({
      color: '#facc15',
      emissive: '#eab308',
      emissiveIntensity: 0.28,
      roughness: 0.52,
    }),
    wildflowerAmberMat: new THREE.MeshStandardMaterial({
      color: '#fb923c',
      emissive: '#ea580c',
      emissiveIntensity: 0.22,
      roughness: 0.54,
    }),
    wildflowerVioletMat: new THREE.MeshStandardMaterial({
      color: '#a78bfa',
      emissive: '#7c3aed',
      emissiveIntensity: 0.22,
      roughness: 0.54,
    }),
    sailimuIceMat: new THREE.MeshStandardMaterial({
      color: '#38bdf8',
      emissive: '#0ea5e9',
      emissiveIntensity: 0.46,
      roughness: 0.12,
      metalness: 0.16,
      transparent: true,
      opacity: 0.84,
    }),
    iceSparkleMat: new THREE.MeshBasicMaterial({
      color: '#e0f2fe',
      transparent: true,
      opacity: 0.88,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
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
  waterfallStrips?: WaterfallStripAnim[]
  shuttleTrains?: ShuttleTrainAnim[]
  wheelRotors?: WheelRotorAnim[]
  twinkleNodes?: TwinkleNode[]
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

  const key: string = placement.landmarkKey ?? 'jiuzhaigou'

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
// 4. 🇨🇳 中国 5 大绝美名胜筹备钓场 3D 区域实景微缩景观（全部本地地貌，严禁热带椰子树）
//    - jiuzhaigou 💧 四川 · 九寨沟钓场
//    - wuhan      🌉 湖北 · 武汉长江钓场
//    - duanqiao   ❄️ 杭州 · 断桥残雪钓场
//    - huanghe    🐉 陕晋 · 黄河钓场
//    - sailimu    💎 新疆 · 赛里木湖钓场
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


/** 💧 4a. 四川 · 九寨沟钓场（'jiuzhaigou'）：珍珠滩叠水瀑布 + 金黄钙华池 + 藏式彩绘栈道与五彩经幡亭 + 红枫白桦彩林 + 沉木轻雾 + 呆萌 3D 小熊猫 */
function buildJiuzhaigouDiorama(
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
  const fallingParticles: FallingParticle[] = []
  const waterfallStrips: WaterfallStripAnim[] = []

  // 金黄钙华浅滩礁石（替代热带珊瑚，严禁椰子树）
  outer.add(buildRegionalShoreRocks(placement, islands, cache.travertineGoldMat, cache, 14, 0.96))

  // 1. 珍珠滩多层阶梯钙华叠水瀑布（3 级金黄钙华浅池埂 + 孔雀蓝浅池 + 流动水花条动画）
  const falls = new THREE.Group()
  falls.position.set(-0.85, 0, -0.85)
  group.add(falls)

  // 后山钙华岩壁基座（深埋地形防悬空）
  const cliffBase = new THREE.Mesh(
    createOrganicBlobGeometry(1.75, 1.3, 1.05, 0.18),
    cache.travertineGoldMat,
  )
  cliffBase.position.set(0, 0.72, -1.05)
  cliffBase.scale.set(1.38, 1.32, 0.88)
  falls.add(cliffBase)

  const cliffPeak = new THREE.Mesh(
    createOrganicBlobGeometry(1.15, 2.9, 1.12, 0.2),
    cache.graniteStoneMat,
  )
  cliffPeak.position.set(-0.35, 1.92, -1.45)
  cliffPeak.scale.set(1.25, 0.92, 0.85)
  falls.add(cliffPeak)

  // 3 级阶梯钙华池埂（自上而下逐级拓宽扇形展布）
  const tiers: Array<{ y: number; z: number; rx: number; rz: number; dropH: number; dropW: number }> = [
    { y: 2.02, z: -0.78, rx: 1.25, rz: 0.78, dropH: 0.78, dropW: 1.55 },
    { y: 1.24, z: 0.02, rx: 1.72, rz: 0.92, dropH: 0.78, dropW: 2.15 },
    { y: 0.46, z: 0.92, rx: 2.15, rz: 1.02, dropH: 0.88, dropW: 2.65 },
  ]
  const poolRimGeo = new THREE.TorusGeometry(1, 0.14, 8, 22)
  const poolDiscGeo = new THREE.CylinderGeometry(0.95, 0.98, 0.12, 20)
  const splashGeo = new THREE.SphereGeometry(0.18, 8, 6)

  for (let t = 0; t < tiers.length; t += 1) {
    const tr = tiers[t]
    // 钙华基底承托块
    const ledge = new THREE.Mesh(
      new THREE.CylinderGeometry(tr.rx * 1.02, tr.rx * 1.12, 0.56, 18),
      cache.travertineGoldMat,
    )
    ledge.position.set(0, tr.y - 0.32, tr.z)
    ledge.scale.set(1, 1, tr.rz / tr.rx)
    falls.add(ledge)

    // 金黄钙华圆润池埂堤唇
    const rim = new THREE.Mesh(poolRimGeo, cache.travertineGoldMat)
    rim.rotation.x = Math.PI * 0.5
    rim.position.set(0, tr.y + 0.02, tr.z)
    rim.scale.set(tr.rx, tr.rz, 1)
    falls.add(rim)

    // 孔雀蓝玻璃感浅彩池水面
    const pool = new THREE.Mesh(poolDiscGeo, cache.jiuzhaiPoolMat)
    pool.position.set(0, tr.y - 0.02, tr.z)
    pool.scale.set(tr.rx * 0.95, 1, tr.rz * 0.92)
    pool.receiveShadow = true
    falls.add(pool)

    // 半透明叠水瀑布水帘
    const curtainZ = tr.z + tr.rz * 0.96
    const curtain = new THREE.Mesh(
      new THREE.PlaneGeometry(tr.dropW, tr.dropH + 0.1),
      cache.jiuzhaiFallMat,
    )
    curtain.position.set(0, tr.y - tr.dropH * 0.48, curtainZ + 0.06)
    curtain.rotation.x = -0.22
    curtain.castShadow = false
    falls.add(curtain)

    // 6 条流动水花条动画（沿瀑布斜面顺流滑落）
    const streakCount = 6
    for (let s = 0; s < streakCount; s += 1) {
      const sx = ((s + 0.5) / streakCount - 0.5) * (tr.dropW * 0.88)
      const streak = new THREE.Mesh(cache.waterfallStreakGeo, cache.waterFoamWhiteMat)
      streak.rotation.x = -0.22
      streak.castShadow = false
      falls.add(streak)
      waterfallStrips.push({
        mesh: streak,
        x: sx,
        startY: tr.y + 0.02,
        endY: tr.y - tr.dropH + 0.06,
        startZ: curtainZ + 0.05,
        endZ: curtainZ + 0.22,
        speed: 1.05 + (s % 3) * 0.22,
        phase: (t * 0.31 + s * 0.17) % 1,
        baseScaleX: 0.75 + (s % 2) * 0.35,
        baseScaleY: 0.72 + (t === 2 ? 0.24 : 0),
      })
    }

    // 跌水底部翻涌珍珠白浪泡
    for (let b = 0; b < 5; b += 1) {
      const bx = ((b + 0.5) / 5 - 0.5) * tr.dropW * 0.85
      const foam = new THREE.Mesh(splashGeo, cache.waterFoamWhiteMat)
      foam.position.set(bx, tr.y - tr.dropH + 0.06, curtainZ + 0.24)
      foam.scale.set(1.25, 0.55, 0.88)
      foam.castShadow = false
      falls.add(foam)
    }
  }
  enableShadows(falls, true, true)
  // 保持水帘与水花不投硬阴影
  for (let i = 0; i < waterfallStrips.length; i += 1) {
    waterfallStrips[i].mesh.castShadow = false
  }

  // 2. 藏式五彩经幡亭 + 藏式彩绘木栈道（位于彩池右侧高坡）
  const pav = new THREE.Group()
  pav.position.set(1.92, 0.04, -0.35)
  pav.rotation.y = -0.34
  group.add(pav)

  const pavPlinth = new THREE.Mesh(
    createRoundedSolid(2.35, 2.15, 1.38, 0.14, 0.03),
    cache.travertineGoldMat,
  )
  pavPlinth.position.set(0, -1.06, 0)
  pav.add(pavPlinth)

  // 4 根朱红藏式木柱 + 石柱础
  const pillarGeo = new THREE.CylinderGeometry(0.088, 0.105, 1.88, 9)
  const pOffsets: Array<[number, number]> = [
    [-0.82, -0.74],
    [0.82, -0.74],
    [0.82, 0.74],
    [-0.82, 0.74],
  ]
  for (const [px, pz] of pOffsets) {
    const p = new THREE.Mesh(pillarGeo, cache.vermilionLacquerMat)
    p.position.set(px, 1.08, pz)
    pav.add(p)
  }

  // 藏式彩绘檐带（程序化红金蓝绿彩绘织锦纹）
  const frieze = new THREE.Mesh(new THREE.BoxGeometry(2.08, 0.32, 1.88), cache.tibetanTrimMat)
  frieze.position.set(0, 2.06, 0)
  pav.add(frieze)

  // 藏式金顶歇山重檐 + 金色宝瓶刹顶
  const lowerRoof = new THREE.Mesh(new THREE.ConeGeometry(1.92, 0.68, 4), cache.goldMat)
  lowerRoof.position.set(0, 2.52, 0)
  lowerRoof.rotation.y = Math.PI * 0.25
  pav.add(lowerRoof)

  const upperTier = new THREE.Mesh(new THREE.BoxGeometry(1.06, 0.34, 1.06), cache.tibetanTrimMat)
  upperTier.position.set(0, 2.86, 0)
  pav.add(upperTier)

  const upperRoof = new THREE.Mesh(new THREE.ConeGeometry(1.16, 0.56, 4), cache.goldMat)
  upperRoof.position.set(0, 3.26, 0)
  upperRoof.rotation.y = Math.PI * 0.25
  pav.add(upperRoof)

  const kalasha = new THREE.Mesh(new THREE.SphereGeometry(0.14, 10, 8), cache.goldMat)
  kalasha.position.set(0, 3.62, 0)
  pav.add(kalasha)
  const kalashaTip = new THREE.Mesh(new THREE.ConeGeometry(0.075, 0.28, 8), cache.goldMat)
  kalashaTip.position.set(0, 3.84, 0)
  pav.add(kalashaTip)

  // 檐下暖光藏风灯笼
  const pavLantern = new THREE.Group()
  pavLantern.position.set(0, 1.92, 0.88)
  const lBody = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.32, 8), lanternMat)
  lBody.position.y = -0.24
  pavLantern.add(lBody)
  const lCap = new THREE.Mesh(new THREE.ConeGeometry(0.19, 0.12, 8), cache.goldMat)
  lCap.position.y = -0.04
  pavLantern.add(lCap)
  pav.add(pavLantern)
  lanternSwings.push(pavLantern)

  // 轻巧局部木质修缮架（仅依附亭后右侧）
  const scaff = buildPartialScaffolding(
    1.18,
    0.16,
    -0.25,
    0.92,
    1.28,
    2.18,
    mats.wood,
    mats.darkWood,
    cache,
  )
  pav.add(scaff.group)
  cautionLights.push(scaff.beacon)
  enableShadows(pav, true, true)

  // 五彩经幡柱 + 2 道随风轻摆的五色经幡绳（蓝/白/红/绿/黄）
  const prayerMats = [
    cache.prayerBlueMat,
    cache.prayerWhiteMat,
    cache.prayerRedMat,
    cache.prayerGreenMat,
    cache.prayerYellowMat,
  ]
  const poleCoords: Array<[number, number]> = [
    [-2.55, 0.68],
    [0.65, 2.35],
  ]
  const prayerPoleGeo = new THREE.CylinderGeometry(0.055, 0.075, 3.05, 7)
  const ropeTargets: Array<[THREE.Vector3, THREE.Vector3]> = [
    [new THREE.Vector3(1.18, baseY + 2.18, -0.15), new THREE.Vector3(-2.55, baseY + 2.25, 0.68)],
    [new THREE.Vector3(1.65, baseY + 2.12, 0.35), new THREE.Vector3(0.65, baseY + 1.88, 2.35)],
  ]
  for (let p = 0; p < poleCoords.length; p += 1) {
    const [px, pz] = poleCoords[p]
    const gy = Math.max(0.2, sampleTerrainHeight(placement.x + px, placement.z + pz, islands))
    const pole = new THREE.Mesh(prayerPoleGeo, mats.darkWood)
    pole.position.set(px, gy + 1.38, pz)
    pole.castShadow = true
    pole.receiveShadow = true
    outer.add(pole)
    const cap = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.24, 7), cache.goldMat)
    cap.position.set(px, gy + 2.96, pz)
    outer.add(cap)
  }
  for (let r = 0; r < ropeTargets.length; r += 1) {
    const [a, b] = ropeTargets[r]
    const flagCount = 10
    outer.add(createStrutBetween(a, b, 0.014, cache.creamTrimMat, 4))
    const heading = Math.atan2(b.x - a.x, b.z - a.z) + Math.PI * 0.5
    for (let f = 0; f < flagCount; f += 1) {
      const t = (f + 0.6) / (flagCount + 0.2)
      const sag = Math.sin(t * Math.PI) * 0.22
      const fx = THREE.MathUtils.lerp(a.x, b.x, t)
      const fy = THREE.MathUtils.lerp(a.y, b.y, t) - sag
      const fz = THREE.MathUtils.lerp(a.z, b.z, t)
      const flagPivot = new THREE.Group()
      flagPivot.position.set(fx, fy, fz)
      flagPivot.rotation.y = heading
      const flag = new THREE.Mesh(cache.prayerFlagGeo, prayerMats[(f + r * 2) % prayerMats.length])
      flag.position.y = -0.11
      flag.castShadow = true
      flagPivot.add(flag)
      outer.add(flagPivot)
      swayNodes.push({
        obj: flagPivot,
        baseRotX: 0.08,
        baseRotY: heading,
        baseRotZ: 0,
        ampX: 0.26,
        ampY: 0.06,
        ampZ: 0.14,
        speed: 3.1 + (f % 3) * 0.45,
        phase: f * 0.55 + r * 1.4,
      })
    }
  }

  // 藏式彩绘木栈道（蜿蜒沿彩池右侧直抵水畔观景台）
  const walkwayCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(1.85, baseY + 0.22, 0.68),
    new THREE.Vector3(1.45, baseY + 0.02, 1.88),
    new THREE.Vector3(0.45, 0.34, 2.72),
    new THREE.Vector3(-0.78, 0.24, 3.32),
  ])
  const plankGeo = createRoundedSolid(0.95, 0.24, 0.075, 0.02, 0.01)
  const railPostGeo = new THREE.CylinderGeometry(0.036, 0.042, 0.52, 6)
  const walkwayGroup = new THREE.Group()
  const plankCount = 15
  for (let i = 0; i < plankCount; i += 1) {
    const t = i / (plankCount - 1)
    const pt = walkwayCurve.getPointAt(t)
    const tan = walkwayCurve.getTangentAt(t)
    const yaw = Math.atan2(tan.x, tan.z)
    const pMesh = new THREE.Mesh(plankGeo, i % 3 === 0 ? mats.darkWood : mats.wood)
    pMesh.position.copy(pt)
    pMesh.rotation.y = yaw
    walkwayGroup.add(pMesh)

    if (i % 3 === 0) {
      const nx = Math.cos(yaw) * 0.42
      const nz = -Math.sin(yaw) * 0.42
      for (const side of [-1, 1]) {
        const post = new THREE.Mesh(railPostGeo, cache.vermilionLacquerMat)
        post.position.set(pt.x + nx * side, pt.y + 0.26, pt.z + nz * side)
        walkwayGroup.add(post)
        const knob = new THREE.Mesh(new THREE.SphereGeometry(0.052, 7, 6), cache.goldMat)
        knob.position.set(pt.x + nx * side, pt.y + 0.54, pt.z + nz * side)
        walkwayGroup.add(knob)
      }
      // 栈道木桩深入池底
      const stilt = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, 0.95, 6), mats.darkWood)
      stilt.position.set(pt.x, pt.y - 0.48, pt.z)
      walkwayGroup.add(stilt)
    }
  }
  enableShadows(walkwayGroup, true, true)
  outer.add(walkwayGroup)

  // 3. 秋日红枫与金黄白桦彩林（4 棵红枫 + 4 棵金黄白桦，100% 非热带！）
  const mapleSpots: Array<[number, number, number]> = [
    [-2.95, -1.65, 1.08],
    [-3.45, -0.15, 0.95],
    [2.95, -1.68, 1.02],
    [3.15, 0.85, 0.88],
  ]
  const trunkGeo = new THREE.CylinderGeometry(0.095, 0.165, 1.85, 7)
  const mapleCanopyA = createOrganicBlobGeometry(0.78, 3.1, 0.66, 0.18)
  const mapleCanopyB = createOrganicBlobGeometry(0.58, 7.4, 0.64, 0.16)

  for (let i = 0; i < mapleSpots.length; i += 1) {
    const [mx, mz, sc] = mapleSpots[i]
    const gy = sampleTerrainHeight(placement.x + mx, placement.z + mz, islands)
    if (gy < 0.08) continue
    const tree = new THREE.Group()
    tree.position.set(mx, gy - 0.08, mz)
    tree.scale.setScalar(sc)

    const trunk = new THREE.Mesh(trunkGeo, mats.darkWood)
    trunk.position.y = 0.88
    trunk.rotation.z = (i % 2 === 0 ? 1 : -1) * 0.08
    tree.add(trunk)

    const crown = new THREE.Group()
    crown.position.set(0, 1.82, 0)
    const c1 = new THREE.Mesh(mapleCanopyA, i % 2 === 0 ? cache.mapleRedMat : cache.mapleOrangeMat)
    c1.position.set(0, 0.12, 0)
    crown.add(c1)
    const c2 = new THREE.Mesh(mapleCanopyB, i % 2 === 0 ? cache.mapleOrangeMat : cache.mapleRedMat)
    c2.position.set(0.46, -0.06, 0.24)
    crown.add(c2)
    const c3 = new THREE.Mesh(mapleCanopyB, cache.mapleRedMat)
    c3.position.set(-0.42, 0.24, -0.22)
    crown.add(c3)
    tree.add(crown)

    enableShadows(tree, true, true)
    outer.add(tree)
    swayNodes.push({
      obj: crown,
      baseRotX: 0,
      baseRotY: i * 0.8,
      baseRotZ: 0,
      ampX: 0.04,
      ampY: 0,
      ampZ: 0.05,
      speed: 1.4 + i * 0.18,
      phase: i * 1.1,
    })
  }

  const birchSpots: Array<[number, number, number]> = [
    [-1.75, -2.65, 1.12],
    [0.65, -2.55, 1.06],
    [2.15, -2.25, 0.96],
    [-2.55, 1.12, 0.9],
  ]
  const birchTrunkGeo = new THREE.CylinderGeometry(0.068, 0.105, 2.35, 8)
  const birchCrownGeo = createOrganicBlobGeometry(0.68, 5.2, 0.78, 0.16)
  for (let i = 0; i < birchSpots.length; i += 1) {
    const [bx, bz, sc] = birchSpots[i]
    const gy = sampleTerrainHeight(placement.x + bx, placement.z + bz, islands)
    if (gy < 0.08) continue
    const birch = new THREE.Group()
    birch.position.set(bx, gy - 0.08, bz)
    birch.scale.setScalar(sc)

    const trunk = new THREE.Mesh(birchTrunkGeo, cache.birchBarkMat)
    trunk.position.y = 1.14
    birch.add(trunk)

    const crown = new THREE.Group()
    crown.position.set(0, 2.28, 0)
    const g1 = new THREE.Mesh(birchCrownGeo, cache.birchGoldMat)
    crown.add(g1)
    const g2 = new THREE.Mesh(birchCrownGeo, cache.birchGoldMat)
    g2.position.set(0.32, 0.36, 0.16)
    g2.scale.setScalar(0.68)
    crown.add(g2)
    birch.add(crown)

    enableShadows(birch, true, true)
    outer.add(birch)
    swayNodes.push({
      obj: crown,
      baseRotX: 0,
      baseRotY: i * 0.9,
      baseRotZ: 0,
      ampX: 0.045,
      ampY: 0,
      ampZ: 0.055,
      speed: 1.55 + i * 0.14,
      phase: i * 1.3 + 0.5,
    })
  }

  // 飘落秋叶（12 片红枫/金桦落叶）
  for (let i = 0; i < 12; i += 1) {
    const leaf = new THREE.Mesh(
      cache.petalGeo,
      i % 3 === 0 ? cache.birchGoldMat : i % 2 === 0 ? cache.mapleRedMat : cache.mapleOrangeMat,
    )
    leaf.scale.setScalar(1.35)
    outer.add(leaf)
    fallingParticles.push({
      mesh: leaf,
      baseX: (hashUnit(`${placement.id}:leafx:${i}`) - 0.5) * 6.8,
      baseZ: (hashUnit(`${placement.id}:leafz:${i}`) - 0.5) * 6.2,
      minY: 0.12,
      maxY: 4.55,
      speed: 0.12 + hashUnit(`${placement.id}:leafs:${i}`) * 0.07,
      swirlRadius: 0.48 + (i % 3) * 0.18,
      swirlSpeed: 0.95 + (i % 3) * 0.25,
      tumbleSpeed: 1.8 + (i % 4) * 0.4,
      phase: hashUnit(`${placement.id}:leafp:${i}`),
    })
  }

  // 4. 水中沉木（3 根钙化浅白古沉木静卧在清澈孔雀蓝浅滩中）
  const logConfigs: Array<[number, number, number, number]> = [
    [-2.65, 3.85, 0.55, 2.35],
    [2.75, 3.72, -0.72, 2.05],
    [-4.15, 1.55, 1.18, 1.9],
  ]
  for (let i = 0; i < logConfigs.length; i += 1) {
    const [lx, lz, rotY, len] = logConfigs[i]
    const logGroup = new THREE.Group()
    logGroup.position.set(lx, -0.04, lz)
    logGroup.rotation.set(0.06, rotY, 0.08)
    const mainLog = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.16, len, 8),
      cache.sunkenLogMat,
    )
    mainLog.rotation.z = Math.PI * 0.5
    logGroup.add(mainLog)
    const branch = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.085, len * 0.45, 6),
      cache.sunkenLogMat,
    )
    branch.position.set(len * 0.16, 0.12, 0.22)
    branch.rotation.set(0.55, 0.2, 0.9)
    logGroup.add(branch)
    enableShadows(logGroup, true, true)
    outer.add(logGroup)
  }

  // 5. 岸边探头摇尾的呆萌 3D 小熊猫（蹲在彩池岸边探头好奇张望并欢快摇尾巴）
  const pandaX = -2.18
  const pandaZ = 2.05
  const pandaGy = Math.max(0.24, sampleTerrainHeight(placement.x + pandaX, placement.z + pandaZ, islands))
  const redPanda = new THREE.Group()
  redPanda.position.set(pandaX, pandaGy - 0.02, pandaZ)
  redPanda.rotation.y = 0.62

  // 圆润橘红身体
  const pBody = new THREE.Mesh(new THREE.SphereGeometry(0.26, 12, 10), cache.pandaRussetMat)
  pBody.scale.set(0.95, 0.85, 1.32)
  pBody.position.set(0, 0.24, 0)
  redPanda.add(pBody)

  // 4 只深咖小短腿
  const pawGeo = new THREE.CapsuleGeometry(0.065, 0.1, 4, 6)
  const pawCoords: Array<[number, number]> = [
    [-0.14, 0.18],
    [0.14, 0.18],
    [-0.14, -0.18],
    [0.14, -0.18],
  ]
  for (const [px, pz] of pawCoords) {
    const paw = new THREE.Mesh(pawGeo, cache.pandaDarkMat)
    paw.position.set(px, 0.1, pz)
    redPanda.add(paw)
  }

  // 可左右歪头探望的呆萌大脑袋
  const headPivot = new THREE.Group()
  headPivot.position.set(0, 0.42, 0.28)
  const pHead = new THREE.Mesh(new THREE.SphereGeometry(0.21, 12, 10), cache.pandaRussetMat)
  pHead.scale.set(1.12, 0.96, 1.0)
  headPivot.add(pHead)
  // 洁白萌脸腮与吻部
  const muzzle = new THREE.Mesh(new THREE.SphereGeometry(0.11, 10, 8), cache.pandaCreamMat)
  muzzle.position.set(0, -0.04, 0.15)
  muzzle.scale.set(1.25, 0.82, 0.78)
  headPivot.add(muzzle)
  const nose = new THREE.Mesh(new THREE.SphereGeometry(0.036, 8, 6), cache.pandaDarkMat)
  nose.position.set(0, -0.01, 0.23)
  headPivot.add(nose)
  const earGeo = new THREE.ConeGeometry(0.075, 0.13, 6)
  for (const dir of [-1, 1]) {
    const ear = new THREE.Mesh(earGeo, cache.pandaCreamMat)
    ear.position.set(dir * 0.14, 0.16, 0.02)
    ear.rotation.z = -dir * 0.32
    headPivot.add(ear)
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.034, 8, 6), cache.pandaDarkMat)
    eye.position.set(dir * 0.088, 0.045, 0.185)
    headPivot.add(eye)
    const cheek = new THREE.Mesh(new THREE.SphereGeometry(0.068, 8, 6), cache.pandaCreamMat)
    cheek.position.set(dir * 0.13, -0.02, 0.12)
    headPivot.add(cheek)
  }
  redPanda.add(headPivot)
  swayNodes.push({
    obj: headPivot,
    baseRotX: 0.08,
    baseRotY: 0,
    baseRotZ: 0,
    ampX: 0.08,
    ampY: 0.24,
    ampZ: 0.14,
    speed: 1.9,
    phase: 0.3,
  })

  // 标志性橘白环纹蓬松大尾巴（欢快左右摇摆！）
  const tailPivot = new THREE.Group()
  tailPivot.position.set(0, 0.24, -0.28)
  const tailSegGeo = new THREE.SphereGeometry(0.105, 8, 6)
  for (let s = 0; s < 5; s += 1) {
    const seg = new THREE.Mesh(tailSegGeo, s % 2 === 0 ? cache.pandaRussetMat : cache.pandaCreamMat)
    seg.position.set(0, 0.05 + s * 0.04, -0.1 - s * 0.12)
    seg.scale.set(1.05 - s * 0.08, 1.0 - s * 0.06, 1.15)
    tailPivot.add(seg)
  }
  redPanda.add(tailPivot)
  swayNodes.push({
    obj: tailPivot,
    baseRotX: 0.12,
    baseRotY: 0,
    baseRotZ: 0,
    ampX: 0.05,
    ampY: 0.42,
    ampZ: 0.08,
    speed: 3.4,
    phase: 0.9,
  })

  enableShadows(redPanda, true, true)
  outer.add(redPanda)

  // 6. 山谷轻雾（7 团轻柔白雾在瀑布水潭与秋林间缓缓蒸腾）
  const mistCoords: Array<[number, number, number]> = [
    [-1.4, 0.42, 1.65],
    [-0.1, 0.48, 1.85],
    [-2.5, 0.55, 0.25],
    [1.6, 0.55, 1.95],
    [-0.85, 1.25, 0.45],
    [2.65, 0.62, -0.95],
    [-1.95, 0.62, -1.65],
  ]
  for (let i = 0; i < mistCoords.length; i += 1) {
    const [mx, my, mz] = mistCoords[i]
    const puff = new THREE.Mesh(cache.steamSphere, cache.steamMat)
    puff.position.set(mx, my, mz)
    puff.castShadow = false
    outer.add(puff)
    steamPuffs.push({
      mesh: puff,
      baseX: mx,
      baseY: my,
      baseZ: mz,
      phase: i / mistCoords.length,
      driftX: Math.cos(i * 1.3) * 0.48,
      driftZ: Math.sin(i * 1.3) * 0.36,
    })
  }

  // 7. 施工道具 + 2 只戴藏式红檐毡帽（'tibetan'）的小 Biu 工匠
  attachRegionalConstructionCrew({
    outer,
    placement,
    islands,
    mats,
    cache,
    easelPos: [2.25, 1.72, -0.58],
    cones: [
      [1.22, 2.38],
      [-0.35, 2.68],
      [2.65, 0.88],
    ],
    lumberPos: [2.42, 0.48, -0.45],
    barricadePos: [1.85, 2.15, -0.35],
    builders: [
      {
        color: '#06b6d4',
        hat: 'tibetan',
        x: 1.05,
        z: 1.38,
        rotY: -2.25,
        mode: 'builder',
        withHammer: true,
        scale: 0.96,
        phase: 0.2,
      },
      {
        color: '#f59e0b',
        hat: 'tibetan',
        x: -0.95,
        z: 2.28,
        rotY: 1.85,
        mode: 'bounce',
        withHammer: false,
        scale: 0.9,
        phase: 1.7,
      },
    ],
    blobs,
    sparkMotes,
    cautionLights,
  })

  const pointLight = new THREE.PointLight('#67e8f9', 0.95, 11, 1.7)
  pointLight.position.set(1.6, baseY + 2.2, 0.4)
  outer.add(pointLight)

  return {
    group: outer,
    peakOffset: 4.55,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    sparkMotes,
    steamPuffs,
    cautionLights,
    lanternSwings,
    swayNodes,
    fallingParticles,
    waterfallStrips,
    pointLight,
  }
}

/** 🌉 4b. 湖北 · 武汉长江钓场（'wuhan'）：多层金顶飞檐黄鹤楼 + 跨江双层钢架长江大桥与往返 3D 小火车 + 霓虹码头牌 + 热干面小推车 + 江滩梧桐 */
function buildWuhanDiorama(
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
  const shuttleTrains: ShuttleTrainAnim[] = []
  const twinkleNodes: TwinkleNode[] = []

  // 青灰江滩石堤礁石（严禁热带椰子树与珊瑚）
  outer.add(buildRegionalShoreRocks(placement, islands, cache.wuhanStoneMat, cache, 14, 0.98))

  // 1. 多层金顶飞檐黄鹤楼主体（位于蛇山高台）
  const tower = new THREE.Group()
  tower.position.set(-0.75, 0, -0.92)
  group.add(tower)

  // 厚重青石江崖台基（深埋入地形）
  const basePlinth = new THREE.Mesh(
    createRoundedSolid(3.35, 3.05, 1.48, 0.14, 0.03),
    cache.wuhanStoneMat,
  )
  basePlinth.position.set(0, -1.04, 0)
  tower.add(basePlinth)

  // 汉白玉围栏台座与正面阶梯
  const terraceRim = new THREE.Mesh(
    createRoundedSolid(3.05, 2.75, 0.24, 0.1, 0.02),
    cache.creamTrimMat,
  )
  terraceRim.position.set(0, 0.38, 0)
  tower.add(terraceRim)

  const stair = new THREE.Mesh(
    createRoundedSolid(1.18, 0.65, 0.34, 0.03, 0.015),
    cache.plazaStoneMat,
  )
  stair.position.set(0, 0.16, 1.56)
  tower.add(stair)

  // 3 层递收八角重檐金顶主体
  const stories: Array<{ y: number; bodyR: number; bodyH: number; roofR: number; roofH: number }> = [
    { y: 0.62, bodyR: 1.24, bodyH: 1.02, roofR: 1.98, roofH: 0.68 },
    { y: 1.88, bodyR: 0.96, bodyH: 0.88, roofR: 1.56, roofH: 0.58 },
    { y: 2.98, bodyR: 0.72, bodyH: 0.76, roofR: 1.22, roofH: 0.62 },
  ]
  const cornerEaveGeo = new THREE.BoxGeometry(0.46, 0.09, 0.2)

  for (let s = 0; s < stories.length; s += 1) {
    const st = stories[s]
    // 八角朱红回廊柱身
    const core = new THREE.Mesh(
      new THREE.CylinderGeometry(st.bodyR * 0.94, st.bodyR, st.bodyH, 8),
      cache.vermilionLacquerMat,
    )
    core.position.y = st.y + st.bodyH * 0.5
    core.rotation.y = Math.PI / 8
    tower.add(core)

    // 暖光镂空花窗环带
    const winBand = new THREE.Mesh(
      new THREE.CylinderGeometry(st.bodyR * 0.98, st.bodyR * 0.98, st.bodyH * 0.44, 8),
      lanternMat,
    )
    winBand.position.y = st.y + st.bodyH * 0.52
    winBand.rotation.y = Math.PI / 8
    tower.add(winBand)

    // 8 根朱红立柱绕廊
    for (let c = 0; c < 8; c += 1) {
      const a = (c / 8) * TAU + Math.PI / 8
      const col = new THREE.Mesh(
        new THREE.CylinderGeometry(0.055, 0.062, st.bodyH + 0.08, 6),
        cache.vermilionLacquerMat,
      )
      col.position.set(Math.cos(a) * (st.bodyR + 0.06), st.y + st.bodyH * 0.5, Math.sin(a) * (st.bodyR + 0.06))
      tower.add(col)
    }

    // 灿烂金黄琉璃瓦飞檐大屋顶
    const roof = new THREE.Mesh(
      new THREE.ConeGeometry(st.roofR, st.roofH, 8),
      cache.huangheTileGoldMat,
    )
    roof.position.y = st.y + st.bodyH + st.roofH * 0.44
    roof.rotation.y = Math.PI / 8
    tower.add(roof)

    // 8 翼高翘飞檐翅角
    for (let c = 0; c < 8; c += 1) {
      const a = (c / 8) * TAU + Math.PI / 8
      const wing = new THREE.Mesh(cornerEaveGeo, cache.huangheTileGoldMat)
      wing.position.set(
        Math.cos(a) * (st.roofR * 0.94),
        st.y + st.bodyH + 0.14,
        Math.sin(a) * (st.roofR * 0.94),
      )
      wing.rotation.y = -a
      wing.rotation.z = 0.46
      wing.scale.setScalar(1 - s * 0.16)
      tower.add(wing)
    }
  }

  // 顶层攒尖金色葫芦宝顶
  const spireBase = new THREE.Mesh(new THREE.SphereGeometry(0.2, 10, 8), cache.goldMat)
  spireBase.position.y = 4.38
  tower.add(spireBase)
  const spireMid = new THREE.Mesh(new THREE.SphereGeometry(0.13, 8, 6), cache.goldMat)
  spireMid.position.y = 4.62
  tower.add(spireMid)
  const spireTip = new THREE.Mesh(new THREE.ConeGeometry(0.08, 0.36, 8), cache.goldMat)
  spireTip.position.y = 4.88
  tower.add(spireTip)

  // 正面竖悬「黄鹤楼」金字红底匾额
  const plaque = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.88, 0.08), cache.wuhanPlaqueMat)
  plaque.position.set(0, 2.38, 1.18)
  tower.add(plaque)

  // 底层檐下 2 盏摇曳宫灯
  for (const lx of [-0.88, 0.88]) {
    const lGroup = new THREE.Group()
    lGroup.position.set(lx, 1.62, 1.38)
    const cord = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.2, 5), cache.goldMat)
    cord.position.y = -0.1
    lGroup.add(cord)
    const globe = new THREE.Mesh(new THREE.SphereGeometry(0.15, 10, 8), cache.vermilionLacquerMat)
    globe.scale.set(1, 1.25, 1)
    globe.position.y = -0.32
    lGroup.add(globe)
    const core = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 6), lanternMat)
    core.position.y = -0.32
    lGroup.add(core)
    tower.add(lGroup)
    lanternSwings.push(lGroup)
  }

  // 右侧轻型竹木修缮架（仅包覆一角，保持黄鹤楼正立面全貌雄伟清晰）
  const scaff = buildPartialScaffolding(
    1.56,
    0.42,
    -0.28,
    0.96,
    1.25,
    2.55,
    mats.wood,
    mats.darkWood,
    cache,
  )
  tower.add(scaff.group)
  cautionLights.push(scaff.beacon)
  enableShadows(tower, true, true)

  // 2. 跨江双层钢架武汉长江大桥 + 定时往返滑行的 3D 迷你小火车
  const bridge = new THREE.Group()
  bridge.position.set(0, 0, 3.25)
  outer.add(bridge)

  const spanLen = 7.8
  const lowerDeckY = 1.08
  const upperDeckY = 1.98
  const deckW = 1.12

  // 双座古典苏中合璧桥头堡石塔墩（扎根江底）
  for (const dir of [-1, 1]) {
    const px = dir * (spanLen * 0.44)
    const pier = new THREE.Mesh(new THREE.BoxGeometry(0.88, 3.45, 1.52), cache.bridgeTowerMat)
    pier.position.set(px, 0.92, 0)
    bridge.add(pier)
    const archBand = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.22, 1.62), cache.wuhanStoneMat)
    archBand.position.set(px, 2.02, 0)
    bridge.add(archBand)
    // 桥头堡顶层琉璃亭顶
    const capPav = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.48, 0.96), cache.creamTrimMat)
    capPav.position.set(px, 2.82, 0)
    bridge.add(capPav)
    const capRoof = new THREE.Mesh(new THREE.ConeGeometry(0.76, 0.42, 4), cache.huangheTileGoldMat)
    capRoof.position.set(px, 3.24, 0)
    capRoof.rotation.y = Math.PI * 0.25
    bridge.add(capRoof)
  }

  // 下层铁路桥面 + 上层公路桥面
  const lowerDeck = new THREE.Mesh(new THREE.BoxGeometry(spanLen, 0.14, deckW), cache.bridgeSteelMat)
  lowerDeck.position.set(0, lowerDeckY, 0)
  bridge.add(lowerDeck)

  const upperDeck = new THREE.Mesh(new THREE.BoxGeometry(spanLen, 0.14, deckW + 0.14), cache.wuhanStoneMat)
  upperDeck.position.set(0, upperDeckY, 0)
  bridge.add(upperDeck)

  // 双层钢架 X 形桁架（南北两侧 8 跨）
  const bayCount = 8
  const bayW = (spanLen * 0.84) / bayCount
  const startX = -spanLen * 0.42
  for (const sideZ of [-deckW * 0.48, deckW * 0.48]) {
    // 上下水平钢弦杆
    bridge.add(
      createStrutBetween(
        new THREE.Vector3(startX, lowerDeckY + 0.06, sideZ),
        new THREE.Vector3(-startX, lowerDeckY + 0.06, sideZ),
        0.042,
        cache.bridgeSteelMat,
        5,
      ),
    )
    bridge.add(
      createStrutBetween(
        new THREE.Vector3(startX, upperDeckY - 0.04, sideZ),
        new THREE.Vector3(-startX, upperDeckY - 0.04, sideZ),
        0.042,
        cache.bridgeSteelMat,
        5,
      ),
    )
    for (let b = 0; b <= bayCount; b += 1) {
      const bx = startX + b * bayW
      bridge.add(
        createStrutBetween(
          new THREE.Vector3(bx, lowerDeckY + 0.06, sideZ),
          new THREE.Vector3(bx, upperDeckY - 0.04, sideZ),
          0.036,
          cache.bridgeSteelMat,
          5,
        ),
      )
      if (b < bayCount) {
        const nx = bx + bayW
        bridge.add(
          createStrutBetween(
            new THREE.Vector3(bx, lowerDeckY + 0.06, sideZ),
            new THREE.Vector3(nx, upperDeckY - 0.04, sideZ),
            0.026,
            cache.bridgeSteelMat,
            4,
          ),
        )
        bridge.add(
          createStrutBetween(
            new THREE.Vector3(nx, lowerDeckY + 0.06, sideZ),
            new THREE.Vector3(bx, upperDeckY - 0.04, sideZ),
            0.026,
            cache.bridgeSteelMat,
            4,
          ),
        )
      }
    }
  }

  // 上层公路暖黄玉兰路灯（6 盏）
  const lampPostGeo = new THREE.CylinderGeometry(0.02, 0.025, 0.42, 5)
  const lampGlobeGeo = new THREE.SphereGeometry(0.065, 7, 6)
  for (let i = 0; i < 6; i += 1) {
    const lx = THREE.MathUtils.lerp(-2.5, 2.5, i / 5)
    const lp = new THREE.Mesh(lampPostGeo, cache.bridgeSteelMat)
    lp.position.set(lx, upperDeckY + 0.24, deckW * 0.45)
    bridge.add(lp)
    const lg = new THREE.Mesh(lampGlobeGeo, lanternMat)
    lg.position.set(lx, upperDeckY + 0.48, deckW * 0.45)
    bridge.add(lg)
  }

  // 定时往返滑行的 3D 迷你小火车（经典复古绿皮+金腰线车厢，行驶在长江大桥下层铁路层！）
  const trainGroup = new THREE.Group()
  const carCount = 3
  const carBodyGeo = createRoundedSolid(0.76, 0.36, 0.42, 0.06, 0.015)
  const carStripeGeo = new THREE.BoxGeometry(0.78, 0.065, 0.38)
  const carWinGeo = new THREE.BoxGeometry(0.56, 0.13, 0.39)
  for (let c = 0; c < carCount; c += 1) {
    const cx = (1 - c) * 0.84
    const body = new THREE.Mesh(carBodyGeo, cache.trainGreenMat)
    body.position.set(cx, 0.04, 0)
    trainGroup.add(body)
    const stripe = new THREE.Mesh(carStripeGeo, cache.goldMat)
    stripe.position.set(cx, 0.16, 0)
    trainGroup.add(stripe)
    const win = new THREE.Mesh(carWinGeo, lanternMat)
    win.position.set(cx, 0.31, 0)
    trainGroup.add(win)
    if (c === 0) {
      // 车头明亮暖白车灯
      const headLight = new THREE.Mesh(new THREE.SphereGeometry(0.07, 7, 6), lanternMat)
      headLight.position.set(cx + 0.4, 0.2, 0)
      trainGroup.add(headLight)
    }
  }
  trainGroup.position.set(-2.2, lowerDeckY + 0.08, 0.06)
  bridge.add(trainGroup)
  shuttleTrains.push({
    group: trainGroup,
    minX: -2.35,
    maxX: 2.35,
    y: lowerDeckY + 0.08,
    z: 0.06,
    transitSec: 5.5,
    pauseSec: 2.2,
  })
  enableShadows(bridge, true, true)

  // 3. 江城霓虹码头牌（赛博霓虹青粉灯管 + 发光江城码头匾）
  const neonX = 2.48
  const neonZ = 1.48
  const neonGy = Math.max(0.24, sampleTerrainHeight(placement.x + neonX, placement.z + neonZ, islands))
  const neonGate = new THREE.Group()
  neonGate.position.set(neonX, neonGy - 0.04, neonZ)
  neonGate.rotation.y = -0.45

  const gantryPostGeo = new THREE.CylinderGeometry(0.065, 0.075, 2.25, 7)
  for (const sx of [-0.88, 0.88]) {
    const post = new THREE.Mesh(gantryPostGeo, cache.bridgeSteelMat)
    post.position.set(sx, 1.12, 0)
    neonGate.add(post)
  }
  const signBoard = new THREE.Mesh(new THREE.BoxGeometry(1.92, 0.92, 0.14), cache.wuhanNeonSignMat)
  signBoard.position.set(0, 1.88, 0)
  neonGate.add(signBoard)

  // 上下脉冲霓虹灯管
  const topTube = new THREE.Mesh(new THREE.BoxGeometry(2.04, 0.08, 0.18), cache.neonCyanMat)
  topTube.position.set(0, 2.38, 0)
  neonGate.add(topTube)
  const botTube = new THREE.Mesh(new THREE.BoxGeometry(2.04, 0.08, 0.18), cache.neonCoralMat)
  botTube.position.set(0, 1.38, 0)
  neonGate.add(botTube)
  twinkleNodes.push(
    { mesh: topTube, baseScale: 1, amp: 0.06, speed: 3.4, phase: 0.2 },
    { mesh: botTube, baseScale: 1, amp: 0.06, speed: 3.4, phase: 1.8 },
  )
  enableShadows(neonGate, true, true)
  outer.add(neonGate)

  // 4. 武汉热干面小推车（带条纹雨棚、招牌、铜面锅与袅袅热气！）
  const cartX = 1.62
  const cartZ = 0.22
  const cartGy = Math.max(0.28, sampleTerrainHeight(placement.x + cartX, placement.z + cartZ, islands))
  const cart = new THREE.Group()
  cart.position.set(cartX, cartGy - 0.02, cartZ)
  cart.rotation.y = -0.35

  const cartBody = new THREE.Mesh(createRoundedSolid(1.28, 0.76, 0.72, 0.05, 0.015), mats.wood)
  cartBody.position.set(0, 0.26, 0)
  cart.add(cartBody)

  // 2 只车轮 + 推手
  const wheelGeo = new THREE.CylinderGeometry(0.24, 0.24, 0.08, 12)
  wheelGeo.rotateX(Math.PI * 0.5)
  for (const wz of [-0.42, 0.42]) {
    const wheel = new THREE.Mesh(wheelGeo, mats.darkWood)
    wheel.position.set(-0.32, 0.24, wz)
    cart.add(wheel)
  }
  const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.76, 6), cache.bridgeSteelMat)
  handle.rotation.x = Math.PI * 0.5
  handle.position.set(0.78, 0.88, 0)
  cart.add(handle)

  // 4 根顶棚支柱 + 珊瑚条纹小遮阳棚 + 「武汉热干面」招牌
  for (const [px, pz] of [
    [-0.56, -0.32],
    [0.56, -0.32],
    [0.56, 0.32],
    [-0.56, 0.32],
  ]) {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.026, 0.96, 6), mats.darkWood)
    pole.position.set(px, 1.42, pz)
    cart.add(pole)
  }
  const awning = new THREE.Mesh(new THREE.BoxGeometry(1.48, 0.09, 0.96), cache.awningCoralMat)
  awning.position.set(0, 1.92, 0)
  awning.rotation.x = 0.08
  cart.add(awning)

  const noodleSign = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.38, 0.07), cache.reganmianSignMat)
  noodleSign.position.set(0, 1.96, 0.49)
  cart.add(noodleSign)

  // 铜制热干面烫面锅 + 芝麻酱调味碗
  const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.21, 0.18, 0.24, 12), cache.copperMat)
  pot.position.set(-0.24, 1.08, 0.02)
  cart.add(pot)
  const bowlA = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.07, 0.11, 10), cache.creamTrimMat)
  bowlA.position.set(0.24, 1.03, 0.14)
  cart.add(bowlA)
  const bowlB = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.07, 0.11, 10), cache.creamTrimMat)
  bowlB.position.set(0.32, 1.03, -0.14)
  cart.add(bowlB)
  enableShadows(cart, true, true)
  outer.add(cart)

  // 热干面锅升腾香气热雾（4 团）
  for (let i = 0; i < 4; i += 1) {
    const puff = new THREE.Mesh(cache.steamSphere, cache.steamMat)
    puff.castShadow = false
    outer.add(puff)
    steamPuffs.push({
      mesh: puff,
      baseX: cartX - 0.18,
      baseY: cartGy + 1.24,
      baseZ: cartZ + 0.04,
      phase: i / 4,
      driftX: 0.15,
      driftZ: 0.12,
    })
  }

  // 5. 江滩梧桐树（3 棵茂密斑驳树皮法国梧桐，叶冠青绿交错金秋暖色，零椰子树！）
  const sycamoreSpots: Array<[number, number, number]> = [
    [-3.15, -1.25, 1.08],
    [2.75, -1.65, 1.02],
    [-3.05, 1.22, 0.92],
  ]
  const sycTrunkGeo = new THREE.CylinderGeometry(0.12, 0.19, 1.95, 8)
  const sycLeafBig = createOrganicBlobGeometry(0.92, 4.4, 0.68, 0.15)
  const sycLeafSmall = createOrganicBlobGeometry(0.65, 8.9, 0.7, 0.16)
  for (let i = 0; i < sycamoreSpots.length; i += 1) {
    const [sx, sz, sc] = sycamoreSpots[i]
    const gy = sampleTerrainHeight(placement.x + sx, placement.z + sz, islands)
    if (gy < 0.08) continue
    const tree = new THREE.Group()
    tree.position.set(sx, gy - 0.08, sz)
    tree.scale.setScalar(sc)

    const trunk = new THREE.Mesh(sycTrunkGeo, cache.sycamoreBarkMat)
    trunk.position.y = 0.94
    tree.add(trunk)

    const crown = new THREE.Group()
    crown.position.set(0, 2.02, 0)
    const c1 = new THREE.Mesh(sycLeafBig, cache.sycamoreLeafMat)
    crown.add(c1)
    const c2 = new THREE.Mesh(sycLeafSmall, i % 2 === 0 ? cache.sycamoreGoldLeafMat : cache.sycamoreLeafMat)
    c2.position.set(0.55, 0.14, 0.25)
    crown.add(c2)
    const c3 = new THREE.Mesh(sycLeafSmall, cache.sycamoreGoldLeafMat)
    c3.position.set(-0.52, -0.05, -0.22)
    crown.add(c3)
    tree.add(crown)

    enableShadows(tree, true, true)
    outer.add(tree)
    swayNodes.push({
      obj: crown,
      baseRotX: 0,
      baseRotY: i * 1.1,
      baseRotZ: 0,
      ampX: 0.035,
      ampY: 0,
      ampZ: 0.045,
      speed: 1.32 + i * 0.18,
      phase: i * 0.95,
    })
  }

  // 6. 施工小道具 + 戴 'bucket'（渔夫帽）和 'goggles'（墨镜/护目镜）的武汉施工小 Biu
  attachRegionalConstructionCrew({
    outer,
    placement,
    islands,
    mats,
    cache,
    easelPos: [-2.12, 1.48, 0.48],
    cones: [
      [-1.08, 2.05],
      [0.45, 2.02],
      [2.25, 0.72],
    ],
    lumberPos: [1.82, -1.05, -0.35],
    barricadePos: [0.88, 1.92, -0.25],
    builders: [
      {
        color: '#f97316',
        hat: 'bucket',
        x: 0.55,
        z: 1.18,
        rotY: -2.4,
        mode: 'builder',
        withHammer: true,
        scale: 0.96,
        phase: 0.3,
      },
      {
        color: '#38bdf8',
        hat: 'goggles',
        x: -1.18,
        z: 1.38,
        rotY: 2.15,
        mode: 'bounce',
        withHammer: false,
        scale: 0.92,
        phase: 1.6,
      },
    ],
    blobs,
    sparkMotes,
    cautionLights,
  })

  const pointLight = new THREE.PointLight('#ffb86c', 1.15, 13, 1.6)
  pointLight.position.set(-0.4, baseY + 3.4, 0.5)
  outer.add(pointLight)

  return {
    group: outer,
    peakOffset: 5.25,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    sparkMotes,
    steamPuffs,
    cautionLights,
    lanternSwings,
    swayNodes,
    shuttleTrains,
    twinkleNodes,
    pointLight,
  }
}

/** ❄️ 4c. 杭州 · 断桥残雪钓场（'duanqiao'）：半雪半青石拱断桥 + 3 座发光三潭印月石塔 + 微缩雷峰塔 + 覆雪垂柳与傲雪红梅 + 枯荷 + 乌篷画舫 + 3D 细雪 */
function buildDuanqiaoDiorama(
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
  const twinkleNodes: TwinkleNode[] = []

  // 西湖冬日青石浅岸（严禁热带椰子树与珊瑚）
  outer.add(buildRegionalShoreRocks(placement, islands, cache.graniteStoneMat, cache, 12, 0.92))

  // 1. 标志性「半雪半青」石拱断桥（向阳青石、背阴覆白雪，形成「断桥不断」冬雪奇观！）
  const bridge = new THREE.Group()
  bridge.position.set(-0.15, 0.18, 1.68)
  bridge.rotation.y = 0.24
  outer.add(bridge)

  const archSpan = 4.65
  const archH = 1.24
  const segCount = 13
  const halfSlabGeo = createRoundedSolid(0.42, 0.72, 0.16, 0.03, 0.01)
  const snowBlanketGeo = createRoundedSolid(0.44, 0.74, 0.09, 0.04, 0.015)
  const postGeo = new THREE.CylinderGeometry(0.048, 0.056, 0.48, 6)
  const finialGeo = new THREE.SphereGeometry(0.068, 7, 6)

  for (let i = 0; i < segCount; i += 1) {
    const t = (i + 0.5) / segCount
    const bx = (t - 0.5) * archSpan
    const by = Math.sin(t * Math.PI) * archH
    const slope = Math.cos(t * Math.PI) * ((archH * Math.PI) / archSpan)
    const rotZ = Math.atan(slope)

    // 向阳前侧（+Z）：融雪露出的润泽江南青石板
    const sunnySlab = new THREE.Mesh(halfSlabGeo, cache.duanqiaoBluestoneMat)
    sunnySlab.position.set(bx, by, 0.34)
    sunnySlab.rotation.z = rotZ
    bridge.add(sunnySlab)

    // 背阴后侧（-Z）：覆盖皑皑冬雪的半边桥面（并在拱肩两端自然微延，呈现残雪视觉）
    const shadedSlab = new THREE.Mesh(halfSlabGeo, cache.graniteStoneMat)
    shadedSlab.position.set(bx, by, -0.34)
    shadedSlab.rotation.z = rotZ
    bridge.add(shadedSlab)

    const snowCap = new THREE.Mesh(snowBlanketGeo, cache.snowWhiteMat)
    snowCap.position.set(bx, by + 0.09, -0.34)
    snowCap.rotation.z = rotZ
    bridge.add(snowCap)

    // 两侧低洼桥肩向阳端也点缀少量残雪
    if (i <= 2 || i >= segCount - 3) {
      const shoulderSnow = new THREE.Mesh(snowBlanketGeo, cache.snowWhiteMat)
      shoulderSnow.position.set(bx, by + 0.09, 0.34)
      shoulderSnow.rotation.z = rotZ
      shoulderSnow.scale.set(0.88, 0.8, 0.72)
      bridge.add(shoulderSnow)
    }

    if (i % 2 === 0) {
      for (const side of [-1, 1]) {
        const rz = side * 0.66
        const post = new THREE.Mesh(postGeo, cache.graniteStoneMat)
        post.position.set(bx, by + 0.28, rz)
        bridge.add(post)
        const ball = new THREE.Mesh(finialGeo, side < 0 ? cache.snowWhiteMat : cache.plazaStoneMat)
        ball.position.set(bx, by + 0.54, rz)
        bridge.add(ball)
      }
    }
  }
  // 桥头石墩深埋水底
  for (const dir of [-1, 1]) {
    const pier = new THREE.Mesh(new THREE.BoxGeometry(0.68, 1.35, 1.56), cache.duanqiaoBluestoneMat)
    pier.position.set(dir * (archSpan * 0.48), -0.42, 0)
    bridge.add(pier)
  }
  enableShadows(bridge, true, true)

  // 2. 水中 3 座发光「三潭印月」石塔（呈经典品字形矗立西湖碧波中）
  const moonTowerCoords: Array<[number, number]> = [
    [-3.55, 3.65],
    [3.42, 3.45],
    [0.05, 4.95],
  ]
  const towerBaseGeo = new THREE.CylinderGeometry(0.32, 0.42, 0.78, 6)
  const towerSphereGeo = new THREE.SphereGeometry(0.28, 12, 10)
  const towerRoofGeo = new THREE.ConeGeometry(0.42, 0.28, 6)
  const glintDiscGeo = new THREE.CircleGeometry(0.55, 18)

  for (let i = 0; i < moonTowerCoords.length; i += 1) {
    const [tx, tz] = moonTowerCoords[i]
    const pagoda = new THREE.Group()
    pagoda.position.set(tx, 0, tz)

    const plinth = new THREE.Mesh(towerBaseGeo, cache.graniteStoneMat)
    plinth.position.y = -0.14
    pagoda.add(plinth)

    // 3 根立柱支托镂空石球
    for (let p = 0; p < 3; p += 1) {
      const pa = (p / 3) * TAU
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 0.46, 6), cache.graniteStoneMat)
      leg.position.set(Math.cos(pa) * 0.16, 0.42, Math.sin(pa) * 0.16)
      pagoda.add(leg)
    }

    // 标志性镂空球形石灯体 + 暖金透光内芯 + 5 枚圆孔月窗
    const sphere = new THREE.Mesh(towerSphereGeo, cache.graniteStoneMat)
    sphere.position.y = 0.84
    pagoda.add(sphere)
    const coreGlow = new THREE.Mesh(new THREE.SphereGeometry(0.22, 10, 8), lanternMat)
    coreGlow.position.y = 0.84
    pagoda.add(coreGlow)
    for (let w = 0; w < 5; w += 1) {
      const wa = (w / 5) * TAU
      const moonHole = new THREE.Mesh(new THREE.CylinderGeometry(0.072, 0.072, 0.08, 10), lanternMat)
      moonHole.position.set(Math.cos(wa) * 0.265, 0.84, Math.sin(wa) * 0.265)
      moonHole.rotation.z = Math.PI * 0.5
      moonHole.rotation.y = -wa
      pagoda.add(moonHole)
    }

    // 六角石檐顶 + 覆雪薄帽 + 葫芦刹
    const roof = new THREE.Mesh(towerRoofGeo, cache.graniteStoneMat)
    roof.position.y = 1.24
    pagoda.add(roof)
    const roofSnow = new THREE.Mesh(new THREE.ConeGeometry(0.32, 0.16, 6), cache.snowWhiteMat)
    roofSnow.position.y = 1.32
    pagoda.add(roofSnow)
    const finial = new THREE.Mesh(new THREE.SphereGeometry(0.085, 8, 6), cache.graniteStoneMat)
    finial.position.y = 1.46
    pagoda.add(finial)

    enableShadows(pagoda, true, true)
    outer.add(pagoda)

    // 湖面金色印月倒影微光
    const glint = new THREE.Mesh(glintDiscGeo, cache.moonGlintMat)
    glint.rotation.x = -Math.PI * 0.5
    glint.position.set(tx, 0.05, tz)
    glint.castShadow = false
    outer.add(glint)
    twinkleNodes.push({
      mesh: glint,
      baseScale: 1.0,
      amp: 0.16,
      speed: 2.1 + i * 0.4,
      phase: i * 1.4,
    })
  }

  // 3. 远景微缩雷峰塔剪影（矗立在北侧覆雪孤山坡顶）
  const leifeng = new THREE.Group()
  leifeng.position.set(-1.35, 0.08, -1.68)
  group.add(leifeng)

  const lfPlinth = new THREE.Mesh(
    new THREE.CylinderGeometry(1.12, 1.32, 1.15, 8),
    cache.duanqiaoBluestoneMat,
  )
  lfPlinth.position.y = -0.35
  leifeng.add(lfPlinth)

  for (let tier = 0; tier < 5; tier += 1) {
    const ty = 0.28 + tier * 0.64
    const rBody = 0.84 - tier * 0.11
    const rRoof = 1.18 - tier * 0.14
    const body = new THREE.Mesh(
      new THREE.CylinderGeometry(rBody * 0.94, rBody, 0.44, 8),
      cache.leifengBronzeMat,
    )
    body.position.y = ty + 0.22
    leifeng.add(body)

    const glowSlit = new THREE.Mesh(
      new THREE.CylinderGeometry(rBody * 0.98, rBody * 0.98, 0.16, 8),
      lanternMat,
    )
    glowSlit.position.y = ty + 0.24
    leifeng.add(glowSlit)

    const roof = new THREE.Mesh(new THREE.ConeGeometry(rRoof, 0.28, 8), cache.huiSlateRoofMat)
    roof.position.y = ty + 0.54
    leifeng.add(roof)

    const snowRim = new THREE.Mesh(new THREE.ConeGeometry(rRoof * 0.88, 0.14, 8), cache.snowWhiteMat)
    snowRim.position.y = ty + 0.62
    leifeng.add(snowRim)
  }
  const lfSpire = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.72, 8), cache.goldMat)
  lfSpire.position.y = 3.92
  leifeng.add(lfSpire)
  enableShadows(leifeng, true, true)

  // 东侧宋风石台与轻型修缮木架（体现断桥筹备维护氛围）
  const songPav = new THREE.Group()
  songPav.position.set(1.88, 0.02, -1.15)
  group.add(songPav)
  const spBase = new THREE.Mesh(
    createRoundedSolid(1.85, 1.65, 1.1, 0.12, 0.02),
    cache.graniteStoneMat,
  )
  spBase.position.y = -0.78
  songPav.add(spBase)
  const spSnow = new THREE.Mesh(
    createRoundedSolid(1.72, 1.52, 0.12, 0.1, 0.02),
    cache.snowWhiteMat,
  )
  spSnow.position.y = -0.2
  songPav.add(spSnow)
  const scaff = buildPartialScaffolding(
    0.08,
    -0.14,
    0.05,
    1.18,
    1.12,
    1.78,
    mats.wood,
    mats.darkWood,
    cache,
  )
  songPav.add(scaff.group)
  cautionLights.push(scaff.beacon)
  enableShadows(songPav, true, true)

  // 4. 覆雪垂柳（2 棵冬日覆雪垂柳，枝条随寒风轻摆）
  const willowSpots: Array<[number, number, number]> = [
    [-2.95, 0.45, 1.0],
    [2.75, 0.15, 0.92],
  ]
  const tendrilGeo = new THREE.CylinderGeometry(0.016, 0.036, 1.48, 5)
  tendrilGeo.translate(0, -0.74, 0)
  for (let w = 0; w < willowSpots.length; w += 1) {
    const [wx, wz, sc] = willowSpots[w]
    const gy = Math.max(0.2, sampleTerrainHeight(placement.x + wx, placement.z + wz, islands))
    const willow = new THREE.Group()
    willow.position.set(wx, gy - 0.08, wz)
    willow.scale.setScalar(sc)

    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, -0.2, 0),
      new THREE.Vector3(w === 0 ? 0.16 : -0.16, 0.95, 0.12),
      new THREE.Vector3(w === 0 ? 0.35 : -0.35, 2.08, 0.28),
    ])
    willow.add(new THREE.Mesh(createTaperedTubeGeometry(curve, 8, 6, 0.2, 0.095, 0.03, 5), mats.darkWood))

    const crown = new THREE.Group()
    crown.position.set(w === 0 ? 0.35 : -0.35, 2.15, 0.28)
    const canopy = new THREE.Mesh(createOrganicBlobGeometry(0.88, 2.5 + w, 0.62, 0.14), cache.winterWillowMat)
    crown.add(canopy)
    const snowTop = new THREE.Mesh(createOrganicBlobGeometry(0.76, 6.2 + w, 0.42, 0.12), cache.snowWhiteMat)
    snowTop.position.set(0, 0.32, 0)
    crown.add(snowTop)

    for (let i = 0; i < 9; i += 1) {
      const a = (i / 9) * TAU
      const r = 0.52 + (i % 2) * 0.24
      const tMesh = new THREE.Mesh(tendrilGeo, cache.winterWillowMat)
      tMesh.position.set(Math.cos(a) * r, -0.05, Math.sin(a) * r)
      crown.add(tMesh)
      swayNodes.push({
        obj: tMesh,
        baseRotX: 0,
        baseRotY: 0,
        baseRotZ: 0,
        ampX: 0.08,
        ampY: 0,
        ampZ: 0.12,
        speed: 1.5 + (i % 3) * 0.2,
        phase: i * 0.7 + w * 1.5,
      })
    }
    willow.add(crown)
    enableShadows(willow, true, true)
    outer.add(willow)
  }

  // 5. 傲雪盛放红梅树（2 株虬枝寒梅，红梅瓣与白雪交相辉映！）
  const plumSpots: Array<[number, number, number]> = [
    [-2.05, -0.45, 0.55],
    [1.65, 0.65, -0.78],
  ]
  for (let p = 0; p < plumSpots.length; p += 1) {
    const [px, pz, rotY] = plumSpots[p]
    const gy = Math.max(0.24, sampleTerrainHeight(placement.x + px, placement.z + pz, islands))
    const plum = new THREE.Group()
    plum.position.set(px, gy - 0.06, pz)
    plum.rotation.y = rotY

    const trunkCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, -0.15, 0),
      new THREE.Vector3(0.18, 0.72, 0.08),
      new THREE.Vector3(-0.08, 1.48, 0.26),
      new THREE.Vector3(0.45, 2.02, 0.42),
    ])
    plum.add(new THREE.Mesh(createTaperedTubeGeometry(trunkCurve, 8, 6, 0.16, 0.06, 0.05, 6), mats.darkWood))

    const branchCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.05, 1.18, 0.18),
      new THREE.Vector3(-0.55, 1.55, -0.12),
      new THREE.Vector3(-0.92, 1.72, 0.15),
    ])
    plum.add(new THREE.Mesh(createTaperedTubeGeometry(branchCurve, 6, 5, 0.085, 0.035, 0.04, 4), mats.darkWood))

    // 傲雪红梅花簇（红梅 + 粉梅 + 点点残雪）
    const bloomCoords: Array<[number, number, number, number]> = [
      [0.45, 2.04, 0.42, 1.25],
      [0.12, 1.88, 0.35, 1.08],
      [-0.48, 1.62, -0.05, 1.18],
      [-0.88, 1.75, 0.16, 1.12],
      [0.72, 1.92, 0.18, 0.96],
      [-0.18, 1.46, 0.42, 0.92],
      [0.24, 2.22, 0.22, 0.88],
      [-0.65, 1.88, 0.02, 0.85],
    ]
    for (let b = 0; b < bloomCoords.length; b += 1) {
      const [bx, by, bz, sc] = bloomCoords[b]
      const blossom = new THREE.Mesh(
        cache.plumBlossomGeo,
        b % 3 === 0 ? cache.plumPinkMat : cache.plumRedMat,
      )
      blossom.position.set(bx, by, bz)
      blossom.scale.setScalar(sc * 1.45)
      plum.add(blossom)
      if (b % 2 === 0) {
        const snowDot = new THREE.Mesh(cache.plumBlossomGeo, cache.snowWhiteMat)
        snowDot.position.set(bx, by + 0.14, bz)
        snowDot.scale.set(sc * 0.9, sc * 0.55, sc * 0.9)
        plum.add(snowDot)
      }
    }
    enableShadows(plum, true, true)
    outer.add(plum)
  }

  // 6. 枯荷叶（8 片冬日枯棕残荷摇曳湖面）
  const witheredSpots: Array<[number, number, number]> = [
    [-1.65, 4.15, 0.98],
    [-2.42, 4.45, 0.82],
    [-0.82, 4.35, 0.88],
    [1.62, 4.18, 0.92],
    [2.15, 4.65, 0.78],
    [-3.75, 2.15, 0.85],
    [3.85, 2.05, 0.88],
    [0.92, 4.58, 0.74],
  ]
  const stemGeo = new THREE.CylinderGeometry(0.014, 0.018, 0.42, 5)
  for (let i = 0; i < witheredSpots.length; i += 1) {
    const [lx, lz, sc] = witheredSpots[i]
    const padGroup = new THREE.Group()
    padGroup.position.set(lx, 0.04, lz)
    padGroup.rotation.y = i * 1.25
    const pad = new THREE.Mesh(cache.lotusPadGeo, cache.witheredLotusMat)
    pad.scale.set(sc, 1, sc * 0.86)
    pad.rotation.x = 0.08 * (i % 2 === 0 ? 1 : -1)
    pad.receiveShadow = true
    padGroup.add(pad)
    if (i % 2 === 0) {
      const stem = new THREE.Mesh(stemGeo, cache.witheredLotusMat)
      stem.position.set(0.08, 0.18, 0)
      stem.rotation.z = 0.42
      padGroup.add(stem)
    }
    outer.add(padGroup)
    bobbingProps.push({
      obj: padGroup,
      baseY: 0.04,
      baseRotX: 0,
      baseRotZ: 0,
      bobAmp: 0.022,
      tiltAmp: 0.028,
      speed: 1.25 + (i % 3) * 0.22,
      phase: i * 0.85,
    })
  }

  // 7. 水面轻晃江南乌篷画舫（雕花画舫舱 + 乌黑竹篷 + 暖光花窗 + 摇橹 + 红灯笼）
  const boat = new THREE.Group()
  boat.position.set(2.58, 0.09, 2.95)
  boat.rotation.y = -0.68
  const hullPts = [
    new THREE.Vector2(0.01, -1.35),
    new THREE.Vector2(0.35, -0.88),
    new THREE.Vector2(0.5, 0.0),
    new THREE.Vector2(0.36, 0.88),
    new THREE.Vector2(0.01, 1.38),
  ]
  const hullGeo = new THREE.LatheGeometry(hullPts, 10)
  hullGeo.rotateX(Math.PI * 0.5)
  hullGeo.scale(1.0, 0.46, 1.0)
  const hull = new THREE.Mesh(hullGeo, mats.darkWood)
  hull.position.y = 0.05
  boat.add(hull)

  // 朱红描金画舫舱壁 + 暖光窗
  const cabin = new THREE.Mesh(new THREE.BoxGeometry(0.74, 0.34, 1.15), cache.vermilionLacquerMat)
  cabin.position.set(0, 0.24, -0.05)
  boat.add(cabin)
  const cabinWin = new THREE.Mesh(new THREE.BoxGeometry(0.78, 0.18, 0.84), lanternMat)
  cabinWin.position.set(0, 0.26, -0.05)
  boat.add(cabinWin)

  // 标志性乌黑拱形竹篷（顶部薄覆白雪）
  const canopy = new THREE.Mesh(
    new THREE.CylinderGeometry(0.46, 0.48, 1.36, 12, 1, true, -Math.PI * 0.5, Math.PI),
    cache.wupengCanopyMat,
  )
  canopy.rotation.x = Math.PI * 0.5
  canopy.rotation.z = Math.PI * 0.5
  canopy.position.set(0, 0.26, -0.05)
  boat.add(canopy)

  const oar = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.03, 1.48, 6), mats.wood)
  oar.position.set(0.26, 0.24, -1.2)
  oar.rotation.set(1.18, 0.22, -0.18)
  boat.add(oar)

  const bowLantern = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 6), lanternMat)
  bowLantern.position.set(0, 0.48, 1.18)
  boat.add(bowLantern)
  const bowPole = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.02, 0.48, 5), mats.darkWood)
  bowPole.position.set(0, 0.28, 1.12)
  boat.add(bowPole)
  enableShadows(boat, true, true)
  outer.add(boat)
  bobbingProps.push({
    obj: boat,
    baseY: 0.09,
    baseRotX: 0,
    baseRotZ: 0,
    bobAmp: 0.058,
    tiltAmp: 0.048,
    speed: 1.42,
    phase: 0.5,
  })

  // 8. 慢飘 3D 江南细雪粒子（28 枚晶莹细雪在断桥与红梅间缓缓飞舞）
  for (let i = 0; i < 28; i += 1) {
    const flake = new THREE.Mesh(cache.snowflakeGeo, cache.snowflakeMat)
    flake.scale.setScalar(0.75 + (i % 3) * 0.28)
    flake.castShadow = false
    outer.add(flake)
    fallingParticles.push({
      mesh: flake,
      baseX: (hashUnit(`${placement.id}:snx:${i}`) - 0.5) * 8.4,
      baseZ: (hashUnit(`${placement.id}:snz:${i}`) - 0.5) * 8.2,
      minY: 0.08,
      maxY: 5.2,
      speed: 0.09 + hashUnit(`${placement.id}:sns:${i}`) * 0.055,
      swirlRadius: 0.36 + (i % 4) * 0.14,
      swirlSpeed: 0.72 + (i % 3) * 0.22,
      tumbleSpeed: 1.15 + (i % 3) * 0.35,
      phase: hashUnit(`${placement.id}:snp:${i}`),
    })
  }

  // 9. 施工小道具 + 2 只戴宋风斗笠（'bamboo'）的小 Biu 工匠
  attachRegionalConstructionCrew({
    outer,
    placement,
    islands,
    mats,
    cache,
    easelPos: [1.62, -0.05, -0.52],
    cones: [
      [-1.45, 0.68],
      [1.25, 0.85],
      [2.15, -0.45],
    ],
    lumberPos: [0.65, -1.72, 0.32],
    barricadePos: [0.35, -0.45, 0.18],
    builders: [
      {
        color: '#93c5fd',
        hat: 'bamboo',
        x: 0.65,
        z: 0.32,
        rotY: -2.1,
        mode: 'builder',
        withHammer: true,
        scale: 0.95,
        phase: 0.35,
      },
      {
        color: '#fb7185',
        hat: 'bamboo',
        x: -1.12,
        z: 0.42,
        rotY: 2.2,
        mode: 'bounce',
        withHammer: false,
        scale: 0.9,
        phase: 1.95,
      },
    ],
    blobs,
    sparkMotes,
    cautionLights,
  })

  const pointLight = new THREE.PointLight('#fde68a', 0.92, 12, 1.7)
  pointLight.position.set(0.15, baseY + 2.2, 1.2)
  outer.add(pointLight)

  return {
    group: outer,
    peakOffset: 4.85,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    sparkMotes,
    cautionLights,
    swayNodes,
    bobbingProps,
    fallingParticles,
    twinkleNodes,
    pointLight,
  }
}

/** 🐉 4d. 陕晋 · 黄河钓场（'huanghe'）：阶梯琥珀熔金壶口瀑布 + 3D 七色彩虹拱 + 旋转巨型黄河古水车 + 红灯笼拱形黄土窑洞 + 龙门石牌坊 + 非遗羊皮筏子 */
function buildHuangheDiorama(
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
  const waterfallStrips: WaterfallStripAnim[] = []
  const wheelRotors: WheelRotorAnim[] = []

  // 黄土高原红褐河岸砾石（严禁热带椰子树与珊瑚）
  outer.add(buildRegionalShoreRocks(placement, islands, cache.loessCliffMat, cache, 14, 1.02))

  // 1. 阶梯琥珀熔金壶口瀑布跌水 + 上升水雾 + 半透明 3D 七色彩虹拱
  const hukou = new THREE.Group()
  hukou.position.set(-1.35, 0, -0.82)
  group.add(hukou)

  // 层叠红褐黄土峡谷崖壁（深埋入地形防悬空）
  const cliffLeft = new THREE.Mesh(
    createRoundedSolid(1.45, 2.55, 2.75, 0.14, 0.04),
    cache.loessCliffMat,
  )
  cliffLeft.position.set(-1.42, -0.35, -0.45)
  hukou.add(cliffLeft)

  const cliffRight = new THREE.Mesh(
    createRoundedSolid(1.25, 2.35, 2.45, 0.14, 0.04),
    cache.loessLightMat,
  )
  cliffRight.position.set(1.38, -0.35, -0.55)
  hukou.add(cliffRight)

  const cliffBack = new THREE.Mesh(
    createRoundedSolid(2.55, 1.35, 2.55, 0.12, 0.04),
    cache.loessCliffMat,
  )
  cliffBack.position.set(0, -0.22, -1.22)
  hukou.add(cliffBack)

  // 2 级气势磅礴的琥珀熔金阶梯跌水
  const fallSteps: Array<{ y: number; z: number; w: number; h: number }> = [
    { y: 2.02, z: -0.52, w: 1.85, h: 0.92 },
    { y: 1.08, z: 0.25, w: 2.15, h: 1.12 },
  ]
  for (let s = 0; s < fallSteps.length; s += 1) {
    const st = fallSteps[s]
    // 上方奔涌金色河床池面
    const basin = new THREE.Mesh(new THREE.BoxGeometry(st.w, 0.16, 0.85), cache.hukouWaterMat)
    basin.position.set(0, st.y, st.z - 0.35)
    hukou.add(basin)

    // 倾斜熔金水帘
    const curtain = new THREE.Mesh(new THREE.PlaneGeometry(st.w, st.h + 0.12), cache.hukouWaterMat)
    curtain.position.set(0, st.y - st.h * 0.48, st.z + 0.12)
    curtain.rotation.x = -0.2
    curtain.castShadow = false
    hukou.add(curtain)

    // 8 条奔腾金白水花条动画
    for (let k = 0; k < 8; k += 1) {
      const kx = ((k + 0.5) / 8 - 0.5) * (st.w * 0.88)
      const streak = new THREE.Mesh(cache.waterfallStreakGeo, cache.hukouFoamMat)
      streak.rotation.x = -0.2
      streak.castShadow = false
      hukou.add(streak)
      waterfallStrips.push({
        mesh: streak,
        x: kx,
        startY: st.y + 0.04,
        endY: st.y - st.h + 0.05,
        startZ: st.z + 0.08,
        endZ: st.z + 0.28,
        speed: 1.35 + (k % 3) * 0.28,
        phase: (s * 0.37 + k * 0.13) % 1,
        baseScaleX: 0.88 + (k % 2) * 0.36,
        baseScaleY: 0.92,
      })
    }
  }

  // 底部翻滚金色壶口水潭泡沫
  const churnPool = new THREE.Mesh(new THREE.CylinderGeometry(1.32, 1.4, 0.16, 18), cache.hukouWaterMat)
  churnPool.position.set(0, 0.02, 0.92)
  churnPool.scale.set(1.1, 1, 0.78)
  hukou.add(churnPool)
  enableShadows(hukou, true, true)
  for (let i = 0; i < waterfallStrips.length; i += 1) {
    waterfallStrips[i].mesh.castShadow = false
  }

  // 半透明 3D 七色彩虹拱（横跨在壶口瀑布腾起的水雾之上！）
  const rainbowGroup = new THREE.Group()
  rainbowGroup.position.set(-1.25, baseY + 0.42, 0.38)
  rainbowGroup.rotation.y = 0.28
  for (let r = 0; r < cache.rainbowMats.length; r += 1) {
    const rad = 1.65 - r * 0.068
    const arcGeo = new THREE.TorusGeometry(rad, 0.036, 6, 28, Math.PI)
    const arc = new THREE.Mesh(arcGeo, cache.rainbowMats[r])
    arc.castShadow = false
    arc.receiveShadow = false
    rainbowGroup.add(arc)
  }
  outer.add(rainbowGroup)

  // 壶口腾起金色水雾（8 团持续上升雾团）
  for (let i = 0; i < 8; i += 1) {
    const puff = new THREE.Mesh(cache.steamSphere, cache.steamMat)
    puff.castShadow = false
    outer.add(puff)
    steamPuffs.push({
      mesh: puff,
      baseX: -1.35 + ((i % 4) - 1.5) * 0.55,
      baseY: baseY + 0.12 + (i % 2) * 0.25,
      baseZ: 0.08 + (i % 3) * 0.24,
      phase: i / 8,
      driftX: Math.cos(i * 1.1) * 0.38,
      driftZ: 0.42 + (i % 2) * 0.22,
    })
  }

  // 2. 持续旋转的巨型木质黄河古水车（置于西侧临水急流岸边）
  const wheelSite = new THREE.Group()
  const wheelX = -2.88
  const wheelZ = 1.92
  wheelSite.position.set(wheelX, 0.12, wheelZ)
  wheelSite.rotation.y = 0.42
  outer.add(wheelSite)

  // 稳固木质人字支架 + 引水高架木槽（水槽）
  const legSpread = 0.82
  const axleY = 1.56
  for (const sideX of [-0.46, 0.46]) {
    wheelSite.add(
      createStrutBetween(
        new THREE.Vector3(sideX, -0.45, -legSpread),
        new THREE.Vector3(sideX, axleY + 0.06, 0),
        0.075,
        cache.waterwheelWoodMat,
        6,
      ),
    )
    wheelSite.add(
      createStrutBetween(
        new THREE.Vector3(sideX, -0.45, legSpread),
        new THREE.Vector3(sideX, axleY + 0.06, 0),
        0.075,
        cache.waterwheelWoodMat,
        6,
      ),
    )
  }
  // 水平木轴
  const axle = new THREE.Mesh(
    new THREE.CylinderGeometry(0.11, 0.11, 1.22, 10),
    cache.waterwheelWoodMat,
  )
  axle.rotation.z = Math.PI * 0.5
  axle.position.set(0, axleY, 0)
  wheelSite.add(axle)

  // 顶部接水木槽（将古水车舀起的黄河水引入岸上）
  const flume = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.18, 1.95), mats.wood)
  flume.position.set(0.58, axleY + 1.02, -0.58)
  flume.rotation.x = 0.12
  wheelSite.add(flume)

  // 巨型双轮辐木水车转子（直径 2.55m，12 根辐条 + 12 只斜挂木水斗，持续匀速旋转！）
  const wheelRotor = new THREE.Group()
  wheelRotor.position.set(0, axleY, 0)
  const wheelR = 1.28
  const rimGeo = new THREE.TorusGeometry(wheelR, 0.068, 7, 24)
  const innerRimGeo = new THREE.TorusGeometry(wheelR * 0.62, 0.042, 6, 20)
  for (const sx of [-0.18, 0.18]) {
    const outerRim = new THREE.Mesh(rimGeo, cache.waterwheelWoodMat)
    outerRim.rotation.y = Math.PI * 0.5
    outerRim.position.x = sx
    wheelRotor.add(outerRim)
    const innerRim = new THREE.Mesh(innerRimGeo, mats.wood)
    innerRim.rotation.y = Math.PI * 0.5
    innerRim.position.x = sx
    wheelRotor.add(innerRim)
  }
  const spokeGeo = new THREE.BoxGeometry(0.055, wheelR * 1.96, 0.085)
  const bucketGeo = new THREE.BoxGeometry(0.38, 0.16, 0.24)
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * Math.PI
    const spoke = new THREE.Mesh(spokeGeo, mats.darkWood)
    spoke.rotation.x = a
    wheelRotor.add(spoke)
  }
  for (let i = 0; i < 12; i += 1) {
    const a = (i / 12) * TAU
    const bucket = new THREE.Mesh(bucketGeo, mats.wood)
    bucket.position.set(0, Math.cos(a) * wheelR, Math.sin(a) * wheelR)
    bucket.rotation.x = a + 0.35
    wheelRotor.add(bucket)
  }
  wheelSite.add(wheelRotor)
  wheelRotors.push({ obj: wheelRotor, axis: 'x', speed: 0.78 })
  enableShadows(wheelSite, true, true)

  // 3. 挂红灯笼的拱形黄土窑洞（依东北黄土山坡而筑的双孔窑洞）
  const yaodong = new THREE.Group()
  yaodong.position.set(1.75, 0.05, -1.25)
  yaodong.rotation.y = -0.42
  group.add(yaodong)

  // 黄土崖体与窑顶土丘（深埋地形防悬空）
  const mound = new THREE.Mesh(
    createRoundedSolid(2.85, 2.05, 2.35, 0.22, 0.05),
    cache.loessLightMat,
  )
  mound.position.set(0, -0.78, -0.22)
  yaodong.add(mound)

  const roofCap = new THREE.Mesh(
    createOrganicBlobGeometry(1.45, 3.8, 0.45, 0.12),
    cache.loessCliffMat,
  )
  roofCap.position.set(0, 1.56, -0.26)
  roofCap.scale.set(1.15, 0.72, 0.85)
  yaodong.add(roofCap)

  // 双孔标志性砖砌拱形窑洞门窗
  const archFrameGeo = new THREE.TorusGeometry(0.46, 0.075, 8, 16, Math.PI)
  const doorGlowGeo = new THREE.BoxGeometry(0.76, 0.72, 0.08)
  const archGlowGeo = new THREE.CircleGeometry(0.42, 14, 0, Math.PI)
  for (const dx of [-0.66, 0.66]) {
    const recess = new THREE.Mesh(new THREE.BoxGeometry(0.88, 0.86, 0.22), mats.darkWood)
    recess.position.set(dx, 0.44, 0.78)
    yaodong.add(recess)

    const archFrame = new THREE.Mesh(archFrameGeo, cache.longmenStoneMat)
    archFrame.position.set(dx, 0.86, 0.84)
    yaodong.add(archFrame)

    const lowerWin = new THREE.Mesh(doorGlowGeo, cache.shojiGlowMat)
    lowerWin.position.set(dx, 0.48, 0.9)
    yaodong.add(lowerWin)

    const upperArchWin = new THREE.Mesh(archGlowGeo, lanternMat)
    upperArchWin.position.set(dx, 0.86, 0.905)
    yaodong.add(upperArchWin)

    // 窑洞拱门旁红辣椒/金玉米丰收挂串点缀
    const chili = new THREE.Mesh(new THREE.ConeGeometry(0.055, 0.24, 6), cache.vermilionLacquerMat)
    chili.position.set(dx + 0.5, 0.76, 0.88)
    chili.rotation.x = Math.PI
    yaodong.add(chili)
  }

  // 窑洞檐前 2 盏摇曳陕北大红灯笼
  for (const lx of [-1.18, 1.18]) {
    const lPivot = new THREE.Group()
    lPivot.position.set(lx, 1.38, 0.94)
    const cord = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.18, 5), cache.goldMat)
    cord.position.y = -0.09
    lPivot.add(cord)
    const globe = new THREE.Mesh(new THREE.SphereGeometry(0.18, 10, 8), cache.vermilionLacquerMat)
    globe.scale.set(1.05, 1.18, 1.05)
    globe.position.y = -0.32
    lPivot.add(globe)
    const glow = new THREE.Mesh(new THREE.SphereGeometry(0.12, 8, 6), lanternMat)
    glow.position.y = -0.32
    lPivot.add(glow)
    const tassel = new THREE.Mesh(new THREE.ConeGeometry(0.04, 0.18, 6), cache.goldMat)
    tassel.position.y = -0.58
    lPivot.add(tassel)
    yaodong.add(lPivot)
    lanternSwings.push(lPivot)
  }

  // 窑洞右侧轻型修缮木架
  const scaff = buildPartialScaffolding(
    1.52,
    0.04,
    0.15,
    0.85,
    1.05,
    1.62,
    mats.wood,
    mats.darkWood,
    cache,
  )
  yaodong.add(scaff.group)
  cautionLights.push(scaff.beacon)
  enableShadows(yaodong, true, true)

  // 4. 威武「跃龙门」石牌坊（四柱三间重檐飞角石牌楼）
  const archway = new THREE.Group()
  const archX = 1.25
  const archZ = 1.48
  const archGy = Math.max(0.24, sampleTerrainHeight(placement.x + archX, placement.z + archZ, islands))
  archway.position.set(archX, archGy - 0.06, archZ)
  archway.rotation.y = -0.32
  outer.add(archway)

  const pillarXs = [-1.18, -0.48, 0.48, 1.18]
  const pillarHs = [1.82, 2.28, 2.28, 1.82]
  for (let i = 0; i < 4; i += 1) {
    const px = pillarXs[i]
    const ph = pillarHs[i]
    const drum = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.34, 0.32), cache.longmenStoneMat)
    drum.position.set(px, 0.17, 0)
    archway.add(drum)
    const col = new THREE.Mesh(new THREE.BoxGeometry(0.14, ph, 0.16), cache.longmenStoneMat)
    col.position.set(px, ph * 0.5 + 0.15, 0)
    archway.add(col)
  }
  // 主次横梁与斗拱檐顶
  const mainBeam = new THREE.Mesh(new THREE.BoxGeometry(2.58, 0.18, 0.22), cache.longmenStoneMat)
  mainBeam.position.set(0, 1.86, 0)
  archway.add(mainBeam)

  const centerRoof = new THREE.Mesh(
    createCurvedGableRoof(0.68, 1.38, 0.36, 0.14),
    cache.huangheTileGoldMat,
  )
  centerRoof.rotation.y = Math.PI * 0.5
  centerRoof.position.set(0, 2.48, 0)
  archway.add(centerRoof)

  for (const sx of [-0.88, 0.88]) {
    const sideRoof = new THREE.Mesh(
      createCurvedGableRoof(0.54, 0.82, 0.26, 0.1),
      cache.huangheTileGoldMat,
    )
    sideRoof.rotation.y = Math.PI * 0.5
    sideRoof.position.set(sx, 2.02, 0)
    archway.add(sideRoof)
  }

  // 牌坊正中「跃龙门」金字匾额
  const longmenPlaque = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.34, 0.12), cache.longmenPlaqueMat)
  longmenPlaque.position.set(0, 2.18, 0.04)
  archway.add(longmenPlaque)
  enableShadows(archway, true, true)

  // 5. 岸边漂浮非遗「羊皮筏子」（12 只鼓胀羊皮气囊 + 井字木排框架 + 撑篙木桨，随黄河波浪轻晃）
  const raft = new THREE.Group()
  raft.position.set(2.55, 0.08, 3.68)
  raft.rotation.y = -0.58

  // 3 排 × 4 只充气羊皮浑脱气囊
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      const bladder = new THREE.Mesh(cache.sheepskinBladderGeo, cache.sheepskinMat)
      bladder.rotation.x = Math.PI * 0.5
      bladder.position.set((col - 1.5) * 0.32, 0.04, (row - 1) * 0.58)
      raft.add(bladder)
    }
  }
  // 顶部井字绑扎杨木杆框架
  const longPoleGeo = new THREE.CylinderGeometry(0.03, 0.032, 1.88, 6)
  for (const rx of [-0.46, 0, 0.46]) {
    const pole = new THREE.Mesh(longPoleGeo, mats.wood)
    pole.rotation.x = Math.PI * 0.5
    pole.position.set(rx, 0.19, 0)
    raft.add(pole)
  }
  const crossPoleGeo = new THREE.CylinderGeometry(0.028, 0.03, 1.24, 6)
  for (const rz of [-0.66, 0, 0.66]) {
    const pole = new THREE.Mesh(crossPoleGeo, mats.darkWood)
    pole.rotation.z = Math.PI * 0.5
    pole.position.set(0, 0.23, rz)
    raft.add(pole)
  }
  // 筏边长柄木桨
  const paddle = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.03, 1.68, 6), mats.wood)
  paddle.position.set(0.42, 0.36, -0.78)
  paddle.rotation.set(1.12, 0.16, -0.22)
  raft.add(paddle)
  enableShadows(raft, true, true)
  outer.add(raft)
  bobbingProps.push({
    obj: raft,
    baseY: 0.08,
    baseRotX: 0,
    baseRotZ: 0,
    bobAmp: 0.072,
    tiltAmp: 0.062,
    speed: 1.72,
    phase: 0.65,
  })

  // 6. 黄土高原耐旱枣树 / 河岸旱柳（3 棵，严禁椰子树！）
  const treeSpots: Array<[number, number, number]> = [
    [2.88, -0.55, 0.96],
    [-2.95, -1.65, 1.02],
    [0.12, -2.52, 0.9],
  ]
  const lTrunkGeo = new THREE.CylinderGeometry(0.09, 0.15, 1.48, 7)
  const lCanopyGeo = createOrganicBlobGeometry(0.72, 6.1, 0.64, 0.2)
  for (let i = 0; i < treeSpots.length; i += 1) {
    const [tx, tz, sc] = treeSpots[i]
    const gy = sampleTerrainHeight(placement.x + tx, placement.z + tz, islands)
    if (gy < 0.08) continue
    const tree = new THREE.Group()
    tree.position.set(tx, gy - 0.08, tz)
    tree.scale.setScalar(sc)
    const trunk = new THREE.Mesh(lTrunkGeo, mats.darkWood)
    trunk.position.y = 0.72
    trunk.rotation.z = (i % 2 === 0 ? 1 : -1) * 0.14
    tree.add(trunk)
    const crown = new THREE.Mesh(lCanopyGeo, cache.loessFoliageMat)
    crown.position.set(0, 1.56, 0)
    tree.add(crown)
    enableShadows(tree, true, true)
    outer.add(tree)
    swayNodes.push({
      obj: crown,
      baseRotX: 0,
      baseRotY: i * 0.9,
      baseRotZ: 0,
      ampX: 0.035,
      ampY: 0,
      ampZ: 0.045,
      speed: 1.5 + i * 0.2,
      phase: i * 1.2,
    })
  }

  // 7. 施工小道具 + 2 只扎陕北白羊肚手巾（'shaanbei'）的施工小 Biu 工匠
  attachRegionalConstructionCrew({
    outer,
    placement,
    islands,
    mats,
    cache,
    easelPos: [-0.28, 1.88, 0.42],
    cones: [
      [-1.12, 2.38],
      [0.32, 2.52],
      [2.45, 0.82],
    ],
    lumberPos: [2.42, 0.25, -0.45],
    barricadePos: [-0.55, 2.48, 0.28],
    builders: [
      {
        color: '#f59e0b',
        hat: 'shaanbei',
        x: 0.42,
        z: 1.02,
        rotY: -2.15,
        mode: 'builder',
        withHammer: true,
        scale: 0.96,
        phase: 0.25,
      },
      {
        color: '#ef4444',
        hat: 'shaanbei',
        x: -1.15,
        z: 1.65,
        rotY: 1.85,
        mode: 'bounce',
        withHammer: false,
        scale: 0.92,
        phase: 1.75,
      },
    ],
    blobs,
    sparkMotes,
    cautionLights,
  })

  const pointLight = new THREE.PointLight('#ffbb66', 1.15, 13, 1.6)
  pointLight.position.set(0.4, baseY + 2.4, 0.6)
  outer.add(pointLight)

  return {
    group: outer,
    peakOffset: 4.35,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    sparkMotes,
    steamPuffs,
    cautionLights,
    lanternSwings,
    swayNodes,
    bobbingProps,
    waterfallStrips,
    wheelRotors,
    pointLight,
  }
}

/** 💎 4e. 新疆 · 赛里木湖钓场（'sailimu'）：洁白彩纹哈萨克毡房 + 环湖灯塔与 S 弯木栈道 + 覆雪天山云杉 + 金黄高原野花丛与雪峰岩块 + 晶莹蓝冰微光点 */
function buildSailimuDiorama(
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
  const swayNodes: SwayNode[] = []
  const twinkleNodes: TwinkleNode[] = []

  // 高原冰川青灰岸石（严禁热带椰子树与珊瑚）
  outer.add(buildRegionalShoreRocks(placement, islands, cache.alpineRockMat, cache, 14, 0.96))

  // 1. 洁白带红蓝彩纹围带的哈萨克毡房（圆顶 + 烟囱 + 红蓝彩纹织带 + 雕花木门 + 袅袅炊烟）
  const yurt = new THREE.Group()
  yurt.position.set(-0.78, 0.04, -0.48)
  yurt.rotation.y = 0.24
  group.add(yurt)

  // 圆石垫基（深埋入地形防悬空）
  const yurtBase = new THREE.Mesh(
    new THREE.CylinderGeometry(1.62, 1.76, 1.15, 22),
    cache.alpineRockMat,
  )
  yurtBase.position.y = -0.52
  yurt.add(yurtBase)

  // 洁白毛毡圆柱壁
  const yurtWall = new THREE.Mesh(
    new THREE.CylinderGeometry(1.46, 1.5, 1.12, 22),
    cache.yurtWhiteMat,
  )
  yurtWall.position.y = 0.58
  yurt.add(yurtWall)

  // 标志性哈萨克红蓝金几何彩纹围带（程序化 Canvas 织带贴图！）
  const yurtBand = new THREE.Mesh(
    new THREE.CylinderGeometry(1.515, 1.525, 0.36, 24, 1, true),
    cache.kazakhBandMat,
  )
  yurtBand.position.y = 0.72
  yurt.add(yurtBand)

  // 顶部蓝红滚边环
  const eaveTrim = new THREE.Mesh(new THREE.TorusGeometry(1.48, 0.055, 8, 24), cache.sailimuBlueMat)
  eaveTrim.rotation.x = Math.PI * 0.5
  eaveTrim.position.y = 1.12
  yurt.add(eaveTrim)

  // 饱满白色毛毡圆穹顶
  const yurtDome = new THREE.Mesh(
    new THREE.SphereGeometry(1.48, 22, 14, 0, TAU, 0, Math.PI * 0.48),
    cache.yurtWhiteMat,
  )
  yurtDome.scale.set(1, 0.68, 1)
  yurtDome.position.y = 1.1
  yurt.add(yurtDome)

  // 穹顶天窗木轮（恰木拉克）+ 红彩饰环
  const crownRing = new THREE.Mesh(new THREE.TorusGeometry(0.42, 0.06, 8, 18), cache.vermilionLacquerMat)
  crownRing.rotation.x = Math.PI * 0.5
  crownRing.position.y = 2.02
  yurt.add(crownRing)

  const crownCap = new THREE.Mesh(new THREE.ConeGeometry(0.46, 0.24, 14), cache.sailimuBlueMat)
  crownCap.position.y = 2.16
  yurt.add(crownCap)

  // 毡房铁皮暖炉烟囱（带防雨小帽 + 柔和炊烟）
  const chimney = new THREE.Mesh(
    new THREE.CylinderGeometry(0.065, 0.072, 0.78, 8),
    cache.alpineRockMat,
  )
  chimney.position.set(0.46, 2.18, -0.22)
  yurt.add(chimney)
  const chimneyHat = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.09, 8), cache.alpineRockMat)
  chimneyHat.position.set(0.46, 2.62, -0.22)
  yurt.add(chimneyHat)

  // 毡房雕花朱红木门框 + 温暖室内透光 + 门口彩毯
  const doorFrame = new THREE.Mesh(createRoundedSolid(0.76, 0.22, 1.02, 0.05, 0.015), cache.vermilionLacquerMat)
  doorFrame.position.set(0, 0.06, 1.44)
  yurt.add(doorFrame)
  const doorGlow = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.84, 0.08), lanternMat)
  doorGlow.position.set(0, 0.52, 1.54)
  yurt.add(doorGlow)
  const welcomeRug = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.04, 0.62), cache.kazakhBandMat)
  welcomeRug.position.set(0, 0.07, 1.88)
  yurt.add(welcomeRug)
  enableShadows(yurt, true, true)

  // 毡房烟囱缓缓升腾的 4 团白色炊烟
  for (let i = 0; i < 4; i += 1) {
    const puff = new THREE.Mesh(cache.steamSphere, cache.steamMat)
    puff.castShadow = false
    outer.add(puff)
    steamPuffs.push({
      mesh: puff,
      baseX: -0.32,
      baseY: baseY + 2.68,
      baseZ: -0.68,
      phase: i / 4,
      driftX: 0.45,
      driftZ: -0.18,
    })
  }

  // 2. 赛里木湖环湖灯塔（蓝白圣湖灯塔 + 旋转金色灯束）与 S 弯木栈道
  const lhX = 2.48
  const lhZ = 0.92
  const lhGy = Math.max(0.24, sampleTerrainHeight(placement.x + lhX, placement.z + lhZ, islands))
  const lighthouse = new THREE.Group()
  lighthouse.position.set(lhX, lhGy - 0.12, lhZ)
  outer.add(lighthouse)

  const lhPlinth = new THREE.Mesh(
    new THREE.CylinderGeometry(0.78, 0.92, 0.95, 10),
    cache.alpineRockMat,
  )
  lhPlinth.position.y = 0.25
  lighthouse.add(lhPlinth)

  const lhBody = new THREE.Mesh(
    new THREE.CylinderGeometry(0.46, 0.66, 2.75, 14),
    cache.yurtWhiteMat,
  )
  lhBody.position.y = 2.02
  lighthouse.add(lhBody)

  // 赛里木蓝宝石环带装饰
  for (const by of [1.45, 2.45]) {
    const ring = new THREE.Mesh(
      new THREE.CylinderGeometry(0.56 - (by - 1.45) * 0.08, 0.58 - (by - 1.45) * 0.08, 0.26, 14),
      cache.sailimuBlueMat,
    )
    ring.position.y = by
    lighthouse.add(ring)
  }

  // 观景廊台 + 暖光灯笼室 + 蓝顶穹帽
  const gallery = new THREE.Mesh(new THREE.CylinderGeometry(0.68, 0.56, 0.16, 14), cache.sailimuBlueMat)
  gallery.position.y = 3.42
  lighthouse.add(gallery)

  const lampChamber = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.4, 0.52, 12), lanternMat)
  lampChamber.position.y = 3.76
  lighthouse.add(lampChamber)

  const lhCap = new THREE.Mesh(new THREE.ConeGeometry(0.52, 0.44, 12), cache.sailimuBlueMat)
  lhCap.position.y = 4.24
  lighthouse.add(lhCap)

  // 旋转灯塔光束
  const beaconRotor = new THREE.Group()
  beaconRotor.position.y = 3.76
  const beamGeo = new THREE.ConeGeometry(0.62, 3.6, 12, 1, true)
  beamGeo.rotateX(Math.PI * 0.5)
  beamGeo.translate(0, 0, 1.8)
  const beamA = new THREE.Mesh(beamGeo, cache.lighthouseBeamMat)
  beamA.castShadow = false
  beaconRotor.add(beamA)
  const beamB = new THREE.Mesh(beamGeo, cache.lighthouseBeamMat)
  beamB.rotation.y = Math.PI
  beamB.castShadow = false
  beaconRotor.add(beamB)
  lighthouse.add(beaconRotor)

  // 灯塔旁轻型木质修缮架
  const scaff = buildPartialScaffolding(
    -0.68,
    0.52,
    -0.38,
    0.82,
    0.92,
    1.88,
    mats.wood,
    mats.darkWood,
    cache,
  )
  lighthouse.add(scaff.group)
  cautionLights.push(scaff.beacon)
  enableShadows(lighthouse, true, true)
  beamA.castShadow = false
  beamB.castShadow = false

  // 网红 S 弯木栈道（优美 S 曲线从毡房坡地盘旋延伸至湖畔与灯塔！）
  const sCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.35, baseY + 0.14, 1.18),
    new THREE.Vector3(-1.38, baseY - 0.18, 2.02),
    new THREE.Vector3(0.18, 0.42, 2.75),
    new THREE.Vector3(1.65, 0.34, 2.42),
    new THREE.Vector3(2.32, 0.38, 1.72),
  ])
  const sPlankGeo = createRoundedSolid(0.82, 0.22, 0.075, 0.02, 0.01)
  const sPostGeo = new THREE.CylinderGeometry(0.032, 0.038, 0.48, 6)
  const sWalkway = new THREE.Group()
  const sCount = 20
  for (let i = 0; i < sCount; i += 1) {
    const t = i / (sCount - 1)
    const pt = sCurve.getPointAt(t)
    const tan = sCurve.getTangentAt(t)
    const yaw = Math.atan2(tan.x, tan.z)
    const plank = new THREE.Mesh(sPlankGeo, i % 2 === 0 ? mats.wood : mats.darkWood)
    plank.position.copy(pt)
    plank.rotation.y = yaw
    sWalkway.add(plank)

    if (i % 4 === 0) {
      const nx = Math.cos(yaw) * 0.36
      const nz = -Math.sin(yaw) * 0.36
      for (const side of [-1, 1]) {
        const post = new THREE.Mesh(sPostGeo, mats.darkWood)
        post.position.set(pt.x + nx * side, pt.y + 0.24, pt.z + nz * side)
        sWalkway.add(post)
      }
      const stilt = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 0.85, 5), mats.darkWood)
      stilt.position.set(pt.x, pt.y - 0.42, pt.z)
      sWalkway.add(stilt)
    }
  }
  enableShadows(sWalkway, true, true)
  outer.add(sWalkway)

  // 3. 远处天山雪峰岩块（北侧矗立 3 座棱角雪顶冰峰）
  const peakConfigs: Array<[number, number, number, number]> = [
    [-2.15, -2.55, 1.38, 2.85],
    [0.15, -2.85, 1.62, 3.45],
    [2.12, -2.35, 1.24, 2.55],
  ]
  for (let i = 0; i < peakConfigs.length; i += 1) {
    const [px, pz, rad, h] = peakConfigs[i]
    const gy = Math.max(0.16, sampleTerrainHeight(placement.x + px, placement.z + pz, islands))
    const peakGroup = new THREE.Group()
    peakGroup.position.set(px, gy - 0.35, pz)
    peakGroup.rotation.y = i * 1.15

    const crag = new THREE.Mesh(new THREE.ConeGeometry(rad, h, 6), cache.alpineRockMat)
    crag.position.y = h * 0.5
    peakGroup.add(crag)

    // 峰顶洁白万年积雪冠
    const snowCap = new THREE.Mesh(
      new THREE.ConeGeometry(rad * 0.54, h * 0.48, 6),
      cache.snowWhiteMat,
    )
    snowCap.position.y = h * 0.78
    peakGroup.add(snowCap)

    enableShadows(peakGroup, true, true)
    outer.add(peakGroup)
  }

  // 4. 高大覆雪天山云杉（6 棵苍翠层叠塔松 + 枝头覆白雪，100% 高原寒温带，严禁椰子树！）
  const spruceSpots: Array<[number, number, number]> = [
    [-3.18, -1.25, 1.15],
    [-2.55, -1.95, 1.02],
    [-3.32, 0.42, 0.94],
    [1.12, -2.15, 1.12],
    [2.95, -1.35, 1.05],
    [3.25, -0.25, 0.88],
  ]
  const spruceTrunkGeo = new THREE.CylinderGeometry(0.085, 0.14, 1.2, 6)
  for (let i = 0; i < spruceSpots.length; i += 1) {
    const [sx, sz, sc] = spruceSpots[i]
    const gy = sampleTerrainHeight(placement.x + sx, placement.z + sz, islands)
    if (gy < 0.08) continue
    const spruce = new THREE.Group()
    spruce.position.set(sx, gy - 0.1, sz)
    spruce.scale.setScalar(sc)

    const trunk = new THREE.Mesh(spruceTrunkGeo, mats.darkWood)
    trunk.position.y = 0.56
    spruce.add(trunk)

    const foliage = new THREE.Group()
    foliage.position.y = 0.95
    for (let t = 0; t < 4; t += 1) {
      const tierScale = 1.05 - t * 0.21
      const ty = t * 0.58
      const tier = new THREE.Mesh(cache.spruceTierGeo, cache.tianshanSpruceMat)
      tier.position.y = ty + 0.35
      tier.scale.set(tierScale, 0.95, tierScale)
      tier.rotation.y = t * 0.6
      foliage.add(tier)

      const cap = new THREE.Mesh(cache.spruceSnowCapGeo, cache.snowWhiteMat)
      cap.position.y = ty + 0.68
      cap.scale.set(tierScale * 0.92, 0.85, tierScale * 0.92)
      cap.rotation.y = t * 0.6
      foliage.add(cap)
    }
    spruce.add(foliage)
    enableShadows(spruce, true, true)
    outer.add(spruce)
    swayNodes.push({
      obj: foliage,
      baseRotX: 0,
      baseRotY: 0,
      baseRotZ: 0,
      ampX: 0.028,
      ampY: 0,
      ampZ: 0.036,
      speed: 1.35 + (i % 3) * 0.18,
      phase: i * 0.88,
    })
  }

  // 5. 坡面金黄高原野花丛（28 簇金莲花/毛茛/紫菀点缀阳光草坡）
  const flowerMats = [cache.wildflowerGoldMat, cache.wildflowerGoldMat, cache.wildflowerAmberMat, cache.wildflowerVioletMat]
  const flowerGroup = new THREE.Group()
  for (let i = 0; i < 28; i += 1) {
    const ang = hashUnit(`${placement.id}:wfa:${i}`, 17) * TAU
    const r = 1.65 + hashUnit(`${placement.id}:wfr:${i}`, 29) * 2.55
    const fx = Math.cos(ang) * r
    const fz = Math.sin(ang) * r
    // 避开毡房正中心
    if (Math.hypot(fx + 0.78, fz + 0.48) < 1.72) continue
    const gy = sampleTerrainHeight(placement.x + fx, placement.z + fz, islands)
    if (gy < 0.24) continue
    const fl = new THREE.Mesh(cache.wildflowerGeo, flowerMats[i % flowerMats.length])
    const sc = 0.82 + hashUnit(`${placement.id}:wfs:${i}`, 37) * 0.75
    fl.position.set(fx, gy + 0.05, fz)
    fl.scale.set(sc * 1.2, sc * 0.85, sc * 1.2)
    fl.rotation.y = i * 0.9
    flowerGroup.add(fl)
  }
  enableShadows(flowerGroup, false, true)
  outer.add(flowerGroup)

  // 6. 湖畔晶莹蓝冰块与璀璨蓝冰微光点（赛里木湖「大西洋最后一滴眼泪」晶莹蓝冰奇观）
  const iceSpots: Array<[number, number, number]> = [
    [-3.45, 2.85, 1.15],
    [-2.35, 3.92, 0.96],
    [-0.65, 4.45, 1.08],
    [1.35, 4.28, 1.0],
    [3.12, 3.35, 1.12],
    [4.12, 1.85, 0.92],
    [-4.22, 1.12, 0.98],
    [0.35, 4.78, 0.86],
  ]
  for (let i = 0; i < iceSpots.length; i += 1) {
    const [ix, iz, sc] = iceSpots[i]
    const shard = new THREE.Mesh(cache.iceCrystalGeo, cache.sailimuIceMat)
    shard.position.set(ix, 0.14, iz)
    shard.scale.setScalar(sc * 1.25)
    shard.rotation.set(0.18 * (i % 2 === 0 ? 1 : -1), i * 0.85, 0.22 * (i % 3 - 1))
    shard.castShadow = true
    shard.receiveShadow = true
    outer.add(shard)

    // 冰晶旁悬浮微光菱点（柔和呼吸闪烁）
    const glint = new THREE.Mesh(cache.iceSparkleGeo, cache.iceSparkleMat)
    glint.position.set(ix + 0.14, 0.42 + (i % 3) * 0.12, iz + 0.08)
    glint.castShadow = false
    outer.add(glint)
    twinkleNodes.push({
      mesh: glint,
      baseScale: 1.0,
      amp: 0.48,
      speed: 2.6 + (i % 4) * 0.55,
      phase: i * 0.9,
    })
  }
  // 额外 6 枚湖面蓝冰气泡微光点
  for (let i = 0; i < 6; i += 1) {
    const ang = (i / 6) * TAU + 0.45
    const dist = 4.65 + (i % 2) * 0.42
    const bubble = new THREE.Mesh(cache.iceSparkleGeo, cache.iceSparkleMat)
    bubble.position.set(Math.cos(ang) * dist, 0.08, Math.sin(ang) * dist)
    bubble.castShadow = false
    outer.add(bubble)
    twinkleNodes.push({
      mesh: bubble,
      baseScale: 0.88,
      amp: 0.52,
      speed: 2.2 + i * 0.35,
      phase: i * 1.25,
    })
  }

  // 7. 施工小道具 + 2 只戴新疆花帽朵帕（'doppa'）的施工小 Biu 工匠
  attachRegionalConstructionCrew({
    outer,
    placement,
    islands,
    mats,
    cache,
    easelPos: [1.15, 1.02, -0.45],
    cones: [
      [-1.78, 1.55],
      [0.65, 2.05],
      [1.85, 0.25],
    ],
    lumberPos: [1.28, -0.82, 0.35],
    barricadePos: [-2.12, 0.82, 0.55],
    builders: [
      {
        color: '#38bdf8',
        hat: 'doppa',
        x: 0.92,
        z: 0.45,
        rotY: -2.25,
        mode: 'builder',
        withHammer: true,
        scale: 0.96,
        phase: 0.2,
      },
      {
        color: '#facc15',
        hat: 'doppa',
        x: -1.62,
        z: 1.15,
        rotY: 1.95,
        mode: 'bounce',
        withHammer: false,
        scale: 0.92,
        phase: 1.65,
      },
    ],
    blobs,
    sparkMotes,
    cautionLights,
  })

  const pointLight = new THREE.PointLight('#bae6fd', 1.05, 13, 1.6)
  pointLight.position.set(1.2, baseY + 2.8, 0.5)
  outer.add(pointLight)

  return {
    group: outer,
    peakOffset: 5.05,
    dockTip: computeSouthernDockTip(placement, islands),
    blobs,
    beaconRotor,
    sparkMotes,
    steamPuffs,
    cautionLights,
    swayNodes,
    twinkleNodes,
    pointLight,
  }
}

type ChinaDioramaBuilder = (
  placement: IslandPlacement,
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
  cache: SharedLandmarkCache,
  lanternMat: THREE.MeshStandardMaterial,
  baseY: number,
) => DistrictBuildResult

/** 🇨🇳 中国 5 大绝美筹备钓场 3D 实景构建映射表（TypeScript 编译期 100% 强制覆盖所有 TownLandmarkKey） */
const CHINA_DIORAMA_BUILDERS: Record<TownLandmarkKey, ChinaDioramaBuilder> = {
  jiuzhaigou: buildJiuzhaigouDiorama,
  wuhan: buildWuhanDiorama,
  duanqiao: buildDuanqiaoDiorama,
  huanghe: buildHuangheDiorama,
  sailimu: buildSailimuDiorama,
}

// ============================================================================
// 主导出入口：构建中国 5 大名胜筹备钓场 3D 实景岛屿或历史地标岛屿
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

  const chinaBuilder =
    placement.kind === 'construction' && placement.landmarkKey
      ? CHINA_DIORAMA_BUILDERS[placement.landmarkKey]
      : undefined

  // 2. 热带浅滩珊瑚礁与曲干椰林绝不用于中国 5 大名胜钓场（严禁出现热带椰子树！）
  let palms: PalmRig[] = []
  if (!chinaBuilder) {
    group.add(buildTownCoralEdge(placement, islands, mats, cache))
    const palmBundle = buildFramingPalms(placement, islands, mats, cache)
    group.add(palmBundle.group)
    palms = palmBundle.palms
  }

  // 3. 岛屿独立暖光窗灯材质（响应昼夜氛围与选中高亮）
  const lanternMat = mats.lanternGlow.clone()
  const centerY = sampleTerrainHeight(placement.x, placement.z, islands)
  const baseY = Math.max(0.82, centerY - 0.16)

  // 4. 分发构建中国 5 大名胜筹备钓场 3D 微缩实景，或历史小镇地标/通用施工岛
  let built: DistrictBuildResult
  if (chinaBuilder) {
    built = chinaBuilder(placement, islands, mats, cache, lanternMat, baseY)
  } else if (placement.kind === 'construction') {
    built = buildConstructionIsland(placement, islands, mats, cache, baseY)
  } else {
    const legacyKey: string = placement.landmarkKey ?? ''
    if (legacyKey === 'guild') {
      built = buildGuildHallLandmark(placement, islands, mats, cache, lanternMat, baseY)
    } else if (legacyKey === 'farm') {
      built = buildFarmLandmark(placement, islands, mats, cache, lanternMat, baseY)
    } else if (legacyKey === 'market') {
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

  // 缓存句柄字段，确保 update() 严格零 GC 分配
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
  const waterfallStrips = built.waterfallStrips
  const shuttleTrains = built.shuttleTrains
  const wheelRotors = built.wheelRotors
  const twinkleNodes = built.twinkleNodes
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

      // 1. 椰林海风轻拂（仅限历史热带岛屿）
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

      // 3. 地标与区域特色动态机关（风车、赛里木灯塔光束、旗帜、喷泉、灯笼、黄河古水车）
      if (windmillRotor) {
        const spin = 0.85 + (opts.hovered || opts.selected ? 0.45 : 0)
        windmillRotor.rotation.z -= spin * clampedDt
      }

      if (beaconRotor) {
        beaconRotor.rotation.y += (0.72 + (opts.selected ? 0.35 : 0)) * clampedDt
      }

      if (wheelRotors) {
        for (let i = 0; i < wheelRotors.length; i += 1) {
          const wr = wheelRotors[i]
          const delta = wr.speed * clampedDt
          if (wr.axis === 'x') wr.obj.rotation.x += delta
          else if (wr.axis === 'y') wr.obj.rotation.y += delta
          else wr.obj.rotation.z += delta
        }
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

      // 4. 区域自然风动与生灵互动（五彩经幡 / 红枫白桦 / 呆萌小熊猫探头摇尾 / 梧桐 / 覆雪垂柳 / 天山云杉）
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

      // 5. 水面轻摇漂浮物（江南乌篷画舫 / 枯荷叶 / 非遗羊皮筏子）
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

      // 6. 3D 飘落江南细雪 / 九寨秋叶粒子（零分配循环飘洒）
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

      // 7. 瀑布流动水花条动画（九寨珍珠滩叠水 / 壶口熔金瀑布，严格零分配）
      if (waterfallStrips) {
        for (let i = 0; i < waterfallStrips.length; i += 1) {
          const wf = waterfallStrips[i]
          const u = (time * wf.speed + wf.phase) % 1
          wf.mesh.position.set(
            wf.x,
            wf.startY + (wf.endY - wf.startY) * u,
            wf.startZ + (wf.endZ - wf.startZ) * u,
          )
          const fade = Math.sin(u * Math.PI)
          wf.mesh.scale.set(
            wf.baseScaleX * (0.72 + fade * 0.45),
            wf.baseScaleY * (0.45 + fade * 0.85),
            1,
          )
        }
      }

      // 8. 武汉长江大桥 3D 迷你小火车定时往返滑行（平滑加减速 + 桥头停靠）
      if (shuttleTrains) {
        for (let i = 0; i < shuttleTrains.length; i += 1) {
          const tr = shuttleTrains[i]
          const halfCycle = tr.transitSec + tr.pauseSec
          const fullCycle = halfCycle * 2
          const ct = time % fullCycle
          let x = tr.minX
          let heading = 0
          if (ct < tr.transitSec) {
            const u = ct / tr.transitSec
            const s = u * u * (3 - 2 * u)
            x = tr.minX + (tr.maxX - tr.minX) * s
            heading = 0
          } else if (ct < halfCycle) {
            x = tr.maxX
            heading = 0
          } else if (ct < halfCycle + tr.transitSec) {
            const u = (ct - halfCycle) / tr.transitSec
            const s = u * u * (3 - 2 * u)
            x = tr.maxX + (tr.minX - tr.maxX) * s
            heading = Math.PI
          } else {
            x = tr.minX
            heading = Math.PI
          }
          tr.group.position.set(x, tr.y, tr.z)
          tr.group.rotation.y = heading
        }
      }

      // 9. 微光点呼吸闪烁（赛里木蓝冰微光 / 三潭印月水光 / 江城霓虹灯管）
      if (twinkleNodes) {
        for (let i = 0; i < twinkleNodes.length; i += 1) {
          const tw = twinkleNodes[i]
          const sc = tw.baseScale * (1 + Math.sin(time * tw.speed + tw.phase) * tw.amp)
          tw.mesh.scale.setScalar(sc > 0.01 ? sc : 0.01)
        }
      }

      // 10. 施工敲击火星 + 山谷雾气/热干面热气/壶口水雾/毡房炊烟 + 警示灯闪烁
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

      // 11. 暖光灯笼与点光源响应昼夜主题
      lanternMat.emissiveIntensity =
        Math.max(0.38, opts.lanternIntensity) + (opts.selected ? 0.55 : opts.hovered ? 0.28 : 0)
      if (pointLight) {
        pointLight.intensity =
          Math.max(0.22, opts.lanternIntensity * 0.9) * (0.94 + 0.06 * Math.sin(time * 4.6 + seed * 8))
      }

      // 12. 海平面主题选中 / 悬停柔光环
      const baseIdle = isConstruction ? 0.12 : 0
      const targetOpacity = opts.selected ? 0.62 : opts.hovered ? 0.36 : baseIdle
      haloMat.opacity += (targetOpacity - haloMat.opacity) * Math.min(1, clampedDt * 8)
      const pulse = 1 + Math.sin(time * 2.4 + seed * 5) * 0.026
      haloRing.scale.set(pulse, pulse, 1)
    },
  }
}
