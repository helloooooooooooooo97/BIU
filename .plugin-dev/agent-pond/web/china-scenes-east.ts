/**
 * BIU 环球钓场 · 🇨🇳 东方微缩大山水 3D 场景模块（华中与华东 2 大中国钓场）：
 * - 'duanqiao' ❄️ 杭州 · 断桥残雪：真跨水白堤双岸长堤（中央 6.4m 碧水航道）+ 半雪半青石拱断桥 + 水中品字形发光三潭印月石塔与残荷 + 傲雪红梅 / 覆雪垂柳 + 江南乌篷画舫 + 36 枚 3D 江南细雪 + 远景孤山雷峰塔与 360° 水墨黛青远山群
 * - 'wuhan'    🌉 湖北 · 武汉长江：真双岸夹江格局（武昌蛇山高台青石江滩 + 汉阳江滩公园 + 中央 9.4m 奔流长江主航道）+ 5 层八角重檐金顶黄鹤楼 + 30m 斜跨双层钢架长江大桥与 4 节高辨识复古绿皮小火车 + 热干面小推车 / 江城码头霓虹牌 / 法国梧桐 + 360° 龟山电视塔与江城霓虹天际线
 *
 * 彻底破除圆形海岛底座、发光围栏与工地路障，从 y = 0 开阔水面雕琢真实东方山水；
 * 共享几何体与程序化 Canvas 贴图缓存，SSR/Node 安全，update() 严格零 GC 分配。
 */
import * as THREE from 'three'
import type { IslandPlacement } from './atoll-layout.ts'
import type { AtollMaterialLibrary } from './pbr-textures.ts'
import {
  createBiuBlobCharacter,
  updateBiuBlobBlink,
  type BiuBlobHat,
  type BiuBlobRig,
} from './world-biu-blob.ts'
import type { AnimatedIslandHandle } from './world-islands.ts'

export type ChinaEastKey = 'wuhan' | 'duanqiao'

const TAU = Math.PI * 2
const UP_AXIS = new THREE.Vector3(0, 1, 0)

function seededUnit(n: number): number {
  const s = Math.sin(n * 12.9898 + 78.233) * 43758.5453
  return s - Math.floor(s)
}

// ============================================================================
// 动画数据结构（所有数组在构建期预分配，update() 严格零 GC）
// ============================================================================

interface ScenicBlobActor {
  rig: BiuBlobRig
  mode: 'stroll' | 'bounce'
  baseX: number
  baseY: number
  baseZ: number
  baseRotY: number
  phase: number
  speed: number
  strollRadius: number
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

interface SteamPuff {
  mesh: THREE.Mesh
  baseX: number
  baseY: number
  baseZ: number
  phase: number
  driftX: number
  driftZ: number
}

interface TwinkleNode {
  mesh: THREE.Mesh
  baseScale: number
  amp: number
  speed: number
  phase: number
}

interface ShuttleTrainAnim {
  group: THREE.Group
  minX: number
  maxX: number
  y: number
  z: number
  transitSec: number
  pauseSec: number
  headlightFront: THREE.Mesh
  headlightRear: THREE.Mesh
  whistleBeacon: THREE.Mesh
}

interface CherryPetal {
  mesh: THREE.Mesh
  baseX: number
  baseY: number
  baseZ: number
  phase: number
  speed: number
  driftX: number
  driftZ: number
}

interface BridgeBusAnim {
  group: THREE.Group
  minX: number
  maxX: number
  y: number
  laneZ: number
  dir: 1 | -1
  speed: number
  phase: number
}

interface SharedEastCache {
  // 共享基础与自然几何体
  snowflakeGeo: THREE.BufferGeometry
  cherryPetalGeo: THREE.BufferGeometry
  lotusPadGeo: THREE.BufferGeometry
  steamSphereGeo: THREE.BufferGeometry
  moonGlintGeo: THREE.BufferGeometry
  shoreRockGeo: THREE.BufferGeometry
  plumBlossomClusterGeo: THREE.BufferGeometry
  willowLeafPuffGeo: THREE.BufferGeometry
  sycamorePuffGeo: THREE.BufferGeometry
  pineTierGeo: THREE.BufferGeometry
  // 共享中式山水与建筑材质
  bluestoneMat: THREE.MeshStandardMaterial
  wetBluestoneMat: THREE.MeshStandardMaterial
  graniteMat: THREE.MeshStandardMaterial
  marbleMat: THREE.MeshStandardMaterial
  snowMat: THREE.MeshStandardMaterial
  snowShadeMat: THREE.MeshStandardMaterial
  snowflakeMat: THREE.MeshStandardMaterial
  vermilionMat: THREE.MeshStandardMaterial
  huangheGoldRoofMat: THREE.MeshStandardMaterial
  goldTrimMat: THREE.MeshStandardMaterial
  darkTimberMat: THREE.MeshStandardMaterial
  slateRoofMat: THREE.MeshStandardMaterial
  leifengBronzeMat: THREE.MeshStandardMaterial
  // 断桥植被与水墨远山材质
  plumBarkMat: THREE.MeshStandardMaterial
  plumCrimsonMat: THREE.MeshStandardMaterial
  plumRoseMat: THREE.MeshStandardMaterial
  plumBlushMat: THREE.MeshStandardMaterial
  willowBarkMat: THREE.MeshStandardMaterial
  willowLeafMat: THREE.MeshStandardMaterial
  willowStrandMat: THREE.MeshStandardMaterial
  witheredLotusMat: THREE.MeshStandardMaterial
  witheredStemMat: THREE.MeshStandardMaterial
  wupengCanopyMat: THREE.MeshStandardMaterial
  wupengHullMat: THREE.MeshStandardMaterial
  moonGlintMat: THREE.MeshBasicMaterial
  duanqiaoSteleMat: THREE.MeshStandardMaterial
  inkMountainNearMat: THREE.MeshStandardMaterial
  inkMountainFarMat: THREE.MeshStandardMaterial
  inkPineMat: THREE.MeshStandardMaterial
  // 武汉江城与赛博夜景材质
  snakeHillGrassMat: THREE.MeshStandardMaterial
  snakeHillCliffMat: THREE.MeshStandardMaterial
  wuhanStoneMat: THREE.MeshStandardMaterial
  wuhanPlaqueMat: THREE.MeshStandardMaterial
  wuhanUniArchMat: THREE.MeshStandardMaterial
  whuPeacockTileMat: THREE.MeshStandardMaterial
  whuWallStoneMat: THREE.MeshStandardMaterial
  cherryBlossomPinkMat: THREE.MeshStandardMaterial
  cherryBlossomLightMat: THREE.MeshStandardMaterial
  cherryPetalMat: THREE.MeshBasicMaterial
  bridgeSteelMat: THREE.MeshStandardMaterial
  bridgeDeckRoadMat: THREE.MeshStandardMaterial
  bridgeTowerMat: THREE.MeshStandardMaterial
  bridgeGreenRoofMat: THREE.MeshStandardMaterial
  yingwuzhouOrangeMat: THREE.MeshStandardMaterial
  jianghanguanStoneMat: THREE.MeshStandardMaterial
  copperDomeMat: THREE.MeshStandardMaterial
  jianghanguanClockMat: THREE.MeshStandardMaterial
  qingchuanPlaqueMat: THREE.MeshStandardMaterial
  hubuxiangArchMat: THREE.MeshStandardMaterial
  zhiyinHullMat: THREE.MeshStandardMaterial
  zhiyinSignMat: THREE.MeshStandardMaterial
  busRedMat: THREE.MeshStandardMaterial
  busCreamMat: THREE.MeshStandardMaterial
  railSteelMat: THREE.MeshStandardMaterial
  trainGreenMat: THREE.MeshStandardMaterial
  trainStripeMat: THREE.MeshStandardMaterial
  trainYellowMat: THREE.MeshStandardMaterial
  trainHeadlightRedMat: THREE.MeshBasicMaterial
  trainWhistleGlowMat: THREE.MeshBasicMaterial
  wuhanNeonSignMat: THREE.MeshStandardMaterial
  hanyangCheckinMat: THREE.MeshStandardMaterial
  neonCyanMat: THREE.MeshBasicMaterial
  neonCoralMat: THREE.MeshBasicMaterial
  neonGoldMat: THREE.MeshBasicMaterial
  reganmianSignMat: THREE.MeshStandardMaterial
  awningRedMat: THREE.MeshStandardMaterial
  awningWhiteMat: THREE.MeshStandardMaterial
  steamMat: THREE.MeshStandardMaterial
  sycamoreBarkMat: THREE.MeshStandardMaterial
  sycamoreGreenMat: THREE.MeshStandardMaterial
  sycamoreAmberMat: THREE.MeshStandardMaterial
  sycamoreBronzeMat: THREE.MeshStandardMaterial
  skylineTowerMat: THREE.MeshStandardMaterial
  skylineTowerWarmMat: THREE.MeshStandardMaterial
  skylineHillMat: THREE.MeshStandardMaterial
  tvTowerShaftMat: THREE.MeshStandardMaterial
}

let sharedEastCache: SharedEastCache | null = null

// ============================================================================
// 共享几何与程序化贴图工具函数
// ============================================================================

function enableShadows(obj: THREE.Object3D, cast = true, receive = true): void {
  obj.traverse((node: THREE.Object3D) => {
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

function createRoundedSolid(
  width: number,
  depth: number,
  height: number,
  radius: number,
  bevel = 0.02,
): THREE.BufferGeometry {
  const hw = width * 0.5
  const hd = depth * 0.5
  const r = Math.min(radius, hw * 0.48, hd * 0.48)
  const shape = new THREE.Shape()
  shape.moveTo(-hw + r, -hd)
  shape.lineTo(hw - r, -hd)
  shape.quadraticCurveTo(hw, -hd, hw, -hd + r)
  shape.lineTo(hw, hd - r)
  shape.quadraticCurveTo(hw, hd, hw - r, hd)
  shape.lineTo(-hw + r, hd)
  shape.quadraticCurveTo(-hw, hd, -hw, hd - r)
  shape.lineTo(-hw, -hd + r)
  shape.quadraticCurveTo(-hw, -hd, -hw + r, -hd)

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.02, height - bevel * 2),
    bevelEnabled: bevel > 0.001,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 6,
  })
  geo.rotateX(-Math.PI * 0.5)
  geo.translate(0, bevel, 0)
  return geo
}

function createOrganicBlobGeometry(
  radius: number,
  seed: number,
  squashY = 0.78,
  noiseAmp = 0.22,
  detail = 2,
): THREE.BufferGeometry {
  const geo = new THREE.IcosahedronGeometry(radius, detail)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i)
    const y = pos.getY(i)
    const z = pos.getZ(i)
    const n =
      Math.sin(x * 3.1 + seed * 11.7) *
      Math.cos(y * 2.8 - seed * 7.3) *
      Math.sin(z * 3.4 + seed * 5.9)
    const k = 1 + n * noiseAmp
    pos.setXYZ(i, x * k, y * k * squashY, z * k)
  }
  geo.computeVertexNormals()
  return geo
}

function createTaperedTubeGeometry(
  curve: THREE.CatmullRomCurve3,
  tubularSegs: number,
  radialSegs: number,
  rBottom: number,
  rTop: number,
  ringAmp = 0.04,
  ringCount = 8,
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
    const baseR = THREE.MathUtils.lerp(rBottom, rTop, Math.pow(t, 0.84))
    const r = baseR * (1 + Math.sin(t * ringCount * TAU) * ringAmp)
    const N = frames.normals[i]
    const B = frames.binormals[i]
    for (let j = 0; j <= radialSegs; j += 1) {
      const ang = (j / radialSegs) * TAU
      const ca = Math.cos(ang)
      const sa = Math.sin(ang)
      v.copy(pt).addScaledVector(N, ca * r).addScaledVector(B, sa * r)
      verts.push(v.x, v.y, v.z)
      uvs.push(j / radialSegs, t * 3.5)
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

/** 中式微凹曲面飞檐屋顶（八角/六角/四角），底部外翘呈现真实古建飞檐轮廓 */
function createCurvedEaveRoofGeometry(
  topRadius: number,
  eaveRadius: number,
  height: number,
  sides: number,
  eaveLift = 0.14,
): THREE.BufferGeometry {
  const rings = 6
  const verts: number[] = []
  const uvs: number[] = []
  const indices: number[] = []

  for (let r = 0; r <= rings; r += 1) {
    const t = r / rings // 0 = 顶部, 1 = 檐角
    const rad = THREE.MathUtils.lerp(topRadius, eaveRadius, Math.pow(t, 0.88))
    // 凹曲面曲线 + 檐口轻翘
    const concave = Math.pow(1 - t, 1.38) * height
    const lift = t > 0.72 ? Math.pow((t - 0.72) / 0.28, 2) * eaveLift : 0
    const y = concave + lift

    for (let s = 0; s <= sides; s += 1) {
      const ang = (s / sides) * TAU
      const cornerBoost = 1 + (t > 0.65 ? ((t - 0.65) / 0.35) * 0.08 : 0)
      const cx = Math.cos(ang) * rad * cornerBoost
      const cz = Math.sin(ang) * rad * cornerBoost
      verts.push(cx, y, cz)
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

function createStrutBetween(
  a: THREE.Vector3,
  b: THREE.Vector3,
  radius: number,
  mat: THREE.Material,
  radialSegs = 6,
): THREE.Mesh {
  const dir = new THREE.Vector3().subVectors(b, a)
  const len = dir.length()
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius, Math.max(0.01, len), radialSegs),
    mat,
  )
  mesh.position.copy(a).add(b).multiplyScalar(0.5)
  if (len > 0.0001) {
    mesh.quaternion.setFromUnitVectors(UP_AXIS, dir.normalize())
  }
  return mesh
}

function createProceduralCanvasTexture(
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
  repeat = false,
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
    tex.needsUpdate = true
    if (repeat) {
      tex.wrapS = THREE.RepeatWrapping
      tex.wrapT = THREE.RepeatWrapping
    }
    return tex
  } catch {
    return null
  }
}

// ============================================================================
// 程序化 Canvas 贴图烘焙
// ============================================================================

function bakeWuhanPlaqueTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(160, 320, (ctx, w, h) => {
    ctx.fillStyle = '#7c1717'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 12
    ctx.strokeRect(10, 10, w - 20, h - 20)
    ctx.strokeStyle = '#fef08a'
    ctx.lineWidth = 3.5
    ctx.strokeRect(22, 22, w - 44, h - 44)
    ctx.fillStyle = '#fde047'
    ctx.font = 'bold 68px serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('黄', w * 0.5, 84)
    ctx.fillText('鹤', w * 0.5, 162)
    ctx.fillText('楼', w * 0.5, 240)
  })
}

function bakeWuhanNeonTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(320, 144, (ctx, w, h) => {
    ctx.fillStyle = '#0c1528'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#22d3ee'
    ctx.lineWidth = 7
    ctx.strokeRect(7, 7, w - 14, h - 14)
    ctx.strokeStyle = '#fb7185'
    ctx.lineWidth = 3.5
    ctx.strokeRect(17, 17, w - 34, h - 34)
    ctx.fillStyle = '#fde047'
    ctx.font = 'bold 48px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('江城码头', w * 0.5, 58)
    ctx.fillStyle = '#38bdf8'
    ctx.font = 'bold 22px sans-serif'
    ctx.fillText('WUHAN · YANGTZE', w * 0.5, 106)
  })
}

function bakeHanyangCheckinTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(320, 128, (ctx, w, h) => {
    ctx.fillStyle = '#10182b'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#38bdf8'
    ctx.lineWidth = 6
    ctx.strokeRect(6, 6, w - 12, h - 12)
    ctx.strokeStyle = '#f472b6'
    ctx.lineWidth = 3
    ctx.strokeRect(14, 14, w - 28, h - 28)
    ctx.fillStyle = '#f8fafc'
    ctx.font = 'bold 38px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('汉阳江滩', w * 0.5, 48)
    ctx.fillStyle = '#fb923c'
    ctx.font = 'bold 20px sans-serif'
    ctx.fillText('CYBER JIANGCHENG', w * 0.5, 92)
  })
}

function bakeReganmianSignTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(288, 96, (ctx, w, h) => {
    ctx.fillStyle = '#fff7ed'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#dc2626'
    ctx.lineWidth = 8
    ctx.strokeRect(4, 4, w - 8, h - 8)
    ctx.fillStyle = '#b91c1c'
    ctx.font = 'bold 42px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('武汉热干面', w * 0.5, h * 0.52)
  })
}

function bakeWuhanUniArchTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(320, 96, (ctx, w, h) => {
    ctx.fillStyle = '#f1eee6'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#156d6e'
    ctx.lineWidth = 7
    ctx.strokeRect(5, 5, w - 10, h - 10)
    ctx.strokeStyle = '#b48a3e'
    ctx.lineWidth = 2.5
    ctx.strokeRect(13, 13, w - 26, h - 26)
    ctx.fillStyle = '#144c4d'
    ctx.font = 'bold 40px serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('国立武汉大学', w * 0.5, h * 0.52)
  })
}

function bakeJianghanguanClockTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(192, 192, (ctx, w, h) => {
    const cx = w * 0.5
    const cy = h * 0.5
    ctx.fillStyle = '#fef7e6'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#293548'
    ctx.lineWidth = 10
    ctx.beginPath()
    ctx.arc(cx, cy, 82, 0, TAU)
    ctx.stroke()
    ctx.strokeStyle = '#b48a3e'
    ctx.lineWidth = 3
    ctx.beginPath()
    ctx.arc(cx, cy, 72, 0, TAU)
    ctx.stroke()
    // 12 刻度
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * TAU
      const r0 = i % 3 === 0 ? 52 : 60
      const r1 = 70
      ctx.strokeStyle = '#1e293b'
      ctx.lineWidth = i % 3 === 0 ? 5 : 2.5
      ctx.beginPath()
      ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0)
      ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1)
      ctx.stroke()
    }
    ctx.fillStyle = '#b48a3e'
    ctx.beginPath()
    ctx.arc(cx, cy, 6, 0, TAU)
    ctx.fill()
  })
}

function bakeQingchuanPlaqueTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(224, 96, (ctx, w, h) => {
    ctx.fillStyle = '#123632'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#eab308'
    ctx.lineWidth = 7
    ctx.strokeRect(5, 5, w - 10, h - 10)
    ctx.fillStyle = '#fde047'
    ctx.font = 'bold 46px serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('晴川阁', w * 0.5, h * 0.52)
  })
}

function bakeHubuxiangArchTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(256, 88, (ctx, w, h) => {
    ctx.fillStyle = '#7f1d1d'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 6
    ctx.strokeRect(5, 5, w - 10, h - 10)
    ctx.fillStyle = '#fef08a'
    ctx.font = 'bold 42px serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('户部巷', w * 0.5, h * 0.53)
  })
}

function bakeZhiyinShipSignTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(224, 72, (ctx, w, h) => {
    ctx.fillStyle = '#172336'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 4
    ctx.strokeRect(4, 4, w - 8, h - 8)
    ctx.fillStyle = '#fde68a'
    ctx.font = 'bold 34px serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('知音号', w * 0.5, h * 0.54)
  })
}

function bakeDuanqiaoSteleTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(128, 288, (ctx, w, h) => {
    ctx.fillStyle = '#475569'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#cbd5e1'
    ctx.lineWidth = 5
    ctx.strokeRect(10, 10, w - 20, h - 20)
    ctx.fillStyle = '#f1f5f9'
    ctx.font = 'bold 44px serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('断', w * 0.5, 58)
    ctx.fillText('桥', w * 0.5, 118)
    ctx.fillText('残', w * 0.5, 178)
    ctx.fillText('雪', w * 0.5, 238)
  })
}

function bakeSycamoreBarkTexture(): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(
    128,
    128,
    (ctx, w, h) => {
      ctx.fillStyle = '#8b8372'
      ctx.fillRect(0, 0, w, h)
      // 法国梧桐标志性斑驳脱落树皮块
      const patches: Array<[number, number, number, number, string]> = [
        [12, 10, 42, 30, '#c8bfa7'],
        [68, 18, 48, 28, '#5f5b4f'],
        [24, 52, 54, 34, '#dfd8c3'],
        [82, 64, 38, 36, '#6f6c5c'],
        [8, 92, 46, 28, '#5b564a'],
        [58, 96, 52, 26, '#cfc7b0'],
      ]
      for (const [x, y, rw, rh, col] of patches) {
        ctx.fillStyle = col
        ctx.beginPath()
        ctx.ellipse(x + rw * 0.5, y + rh * 0.5, rw * 0.5, rh * 0.5, 0.25, 0, TAU)
        ctx.fill()
      }
    },
    true,
  )
}

function bakeSkylineWindowTexture(warmBias: boolean): THREE.CanvasTexture | null {
  return createProceduralCanvasTexture(
    128,
    256,
    (ctx, w, h) => {
      // 高级玻璃幕墙渐层底色（避免卡通大黑块）
      const bg = ctx.createLinearGradient(0, 0, 0, h)
      bg.addColorStop(0, warmBias ? '#293852' : '#243550')
      bg.addColorStop(1, '#1a263b')
      ctx.fillStyle = bg
      ctx.fillRect(0, 0, w, h)

      // 细密玻璃幕墙窗带（16x42 高密度，远看像真实江城夜景玻璃幕墙）
      const cols = 16
      const rows = 42
      const cw = w / cols
      const rh = h / rows
      for (let r = 2; r < rows - 2; r += 1) {
        // 每隔 8 层一条极细的建筑结构腰线
        if (r % 8 === 0) {
          ctx.fillStyle = warmBias ? 'rgba(253, 224, 71, 0.22)' : 'rgba(103, 232, 249, 0.22)'
          ctx.fillRect(0, r * rh, w, 1.5)
          continue
        }
        for (let c = 0; c < cols; c += 1) {
          const hVal = seededUnit(r * 23 + c * 11 + (warmBias ? 17 : 53))
          if (hVal < 0.56) continue
          if (warmBias) {
            ctx.fillStyle = hVal > 0.86 ? '#fef3c7' : hVal > 0.72 ? '#fcd34d' : '#93c5fd'
          } else {
            ctx.fillStyle = hVal > 0.86 ? '#a5f3fc' : hVal > 0.72 ? '#fde68a' : '#7dd3fc'
          }
          ctx.fillRect(c * cw + 1.5, r * rh + 1.5, Math.max(1.5, cw - 3.0), Math.max(1.5, rh - 2.8))
        }
      }
    },
    true,
  )
}

function getSharedEastCache(): SharedEastCache {
  if (sharedEastCache) return sharedEastCache

  // 共享几何体
  const snowflakeGeo = new THREE.OctahedronGeometry(0.068, 0)
  snowflakeGeo.scale(1.18, 0.34, 1.18)

  const cherryPetalGeo = new THREE.CircleGeometry(0.085, 5)
  cherryPetalGeo.scale(1.25, 0.78, 1)

  const lotusPadGeo = new THREE.CylinderGeometry(
    0.42,
    0.42,
    0.026,
    14,
    1,
    false,
    0.24,
    TAU - 0.48,
  )
  const steamSphereGeo = new THREE.SphereGeometry(0.24, 9, 7)
  const moonGlintGeo = new THREE.CircleGeometry(0.95, 22)
  const shoreRockGeo = createOrganicBlobGeometry(0.46, 3.7, 0.58, 0.24, 1)

  // 多朵红梅花簇合并几何（低 draw call 呈现繁密梅枝）
  const plumParts: THREE.BufferGeometry[] = []
  const plumPts: Array<[number, number, number, number]> = [
    [0, 0, 0, 0.16],
    [0.14, 0.08, 0.07, 0.13],
    [-0.13, 0.06, 0.09, 0.14],
    [0.05, 0.14, -0.1, 0.12],
    [-0.08, -0.06, -0.12, 0.13],
    [0.12, -0.05, -0.08, 0.11],
  ]
  for (let i = 0; i < plumPts.length; i += 1) {
    const [ox, oy, oz, r] = plumPts[i]
    const g = createOrganicBlobGeometry(r, i * 2.3 + 1.1, 0.84, 0.22, 1)
    g.translate(ox, oy, oz)
    plumParts.push(g)
  }
  const plumBlossomClusterGeo = mergeGeometries(plumParts)

  const willowLeafPuffGeo = createOrganicBlobGeometry(0.68, 9.2, 0.66, 0.24, 2)
  const sycamorePuffGeo = createOrganicBlobGeometry(0.86, 5.4, 0.66, 0.22, 2)
  const pineTierGeo = new THREE.ConeGeometry(0.85, 1.45, 7)

  // 共享程序化贴图
  const wuhanPlaqueTex = bakeWuhanPlaqueTexture()
  const wuhanUniArchTex = bakeWuhanUniArchTexture()
  const jianghanguanClockTex = bakeJianghanguanClockTexture()
  const qingchuanPlaqueTex = bakeQingchuanPlaqueTexture()
  const hubuxiangArchTex = bakeHubuxiangArchTexture()
  const zhiyinSignTex = bakeZhiyinShipSignTexture()
  const wuhanNeonTex = bakeWuhanNeonTexture()
  const hanyangCheckinTex = bakeHanyangCheckinTexture()
  const reganmianSignTex = bakeReganmianSignTexture()
  const duanqiaoSteleTex = bakeDuanqiaoSteleTexture()
  const sycamoreBarkTex = bakeSycamoreBarkTexture()
  const skylineCoolTex = bakeSkylineWindowTexture(false)
  const skylineWarmTex = bakeSkylineWindowTexture(true)

  sharedEastCache = {
    snowflakeGeo,
    cherryPetalGeo,
    lotusPadGeo,
    steamSphereGeo,
    moonGlintGeo,
    shoreRockGeo,
    plumBlossomClusterGeo,
    willowLeafPuffGeo,
    sycamorePuffGeo,
    pineTierGeo,

    bluestoneMat: new THREE.MeshStandardMaterial({
      color: '#6b7b8c',
      roughness: 0.76,
      metalness: 0.08,
    }),
    wetBluestoneMat: new THREE.MeshStandardMaterial({
      color: '#4b5b6b',
      roughness: 0.36,
      metalness: 0.16,
    }),
    graniteMat: new THREE.MeshStandardMaterial({
      color: '#9aa7b4',
      roughness: 0.84,
      metalness: 0.05,
    }),
    marbleMat: new THREE.MeshStandardMaterial({
      color: '#edece6',
      roughness: 0.56,
      metalness: 0.05,
    }),
    snowMat: new THREE.MeshStandardMaterial({
      color: '#f5faff',
      emissive: '#dbeafe',
      emissiveIntensity: 0.12,
      roughness: 0.76,
      metalness: 0.02,
    }),
    snowShadeMat: new THREE.MeshStandardMaterial({
      color: '#dcebf7',
      emissive: '#bfdbfe',
      emissiveIntensity: 0.08,
      roughness: 0.82,
      metalness: 0.02,
    }),
    snowflakeMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#e0f2fe',
      emissiveIntensity: 0.45,
      roughness: 0.32,
      metalness: 0.05,
      transparent: true,
      opacity: 0.9,
    }),
    vermilionMat: new THREE.MeshStandardMaterial({
      color: '#b82524',
      roughness: 0.44,
      metalness: 0.12,
    }),
    huangheGoldRoofMat: new THREE.MeshStandardMaterial({
      color: '#eab308',
      emissive: '#92400e',
      emissiveIntensity: 0.22,
      roughness: 0.28,
      metalness: 0.55,
    }),
    goldTrimMat: new THREE.MeshStandardMaterial({
      color: '#fbbf24',
      emissive: '#b45309',
      emissiveIntensity: 0.26,
      roughness: 0.24,
      metalness: 0.72,
    }),
    darkTimberMat: new THREE.MeshStandardMaterial({
      color: '#462c1c',
      roughness: 0.82,
      metalness: 0.04,
    }),
    slateRoofMat: new THREE.MeshStandardMaterial({
      color: '#344052',
      roughness: 0.62,
      metalness: 0.14,
    }),
    leifengBronzeMat: new THREE.MeshStandardMaterial({
      color: '#73533d',
      roughness: 0.68,
      metalness: 0.24,
    }),

    plumBarkMat: new THREE.MeshStandardMaterial({
      color: '#3d281f',
      roughness: 0.9,
      metalness: 0.03,
    }),
    plumCrimsonMat: new THREE.MeshStandardMaterial({
      color: '#dc1d4b',
      emissive: '#881337',
      emissiveIntensity: 0.2,
      roughness: 0.52,
      metalness: 0.02,
    }),
    plumRoseMat: new THREE.MeshStandardMaterial({
      color: '#f43f5e',
      emissive: '#9f1239',
      emissiveIntensity: 0.16,
      roughness: 0.52,
      metalness: 0.02,
    }),
    plumBlushMat: new THREE.MeshStandardMaterial({
      color: '#fda4af',
      emissive: '#be123c',
      emissiveIntensity: 0.1,
      roughness: 0.56,
      metalness: 0.02,
    }),
    willowBarkMat: new THREE.MeshStandardMaterial({
      color: '#53473c',
      roughness: 0.88,
      metalness: 0.03,
    }),
    willowLeafMat: new THREE.MeshStandardMaterial({
      color: '#6b8677',
      roughness: 0.78,
      metalness: 0.02,
    }),
    willowStrandMat: new THREE.MeshStandardMaterial({
      color: '#89a396',
      roughness: 0.76,
      metalness: 0.02,
    }),
    witheredLotusMat: new THREE.MeshStandardMaterial({
      color: '#6e5c42',
      roughness: 0.86,
      metalness: 0.04,
    }),
    witheredStemMat: new THREE.MeshStandardMaterial({
      color: '#463827',
      roughness: 0.9,
      metalness: 0.03,
    }),
    wupengCanopyMat: new THREE.MeshStandardMaterial({
      color: '#20262e',
      roughness: 0.74,
      metalness: 0.08,
    }),
    wupengHullMat: new THREE.MeshStandardMaterial({
      color: '#6d4428',
      roughness: 0.7,
      metalness: 0.05,
    }),
    moonGlintMat: new THREE.MeshBasicMaterial({
      color: '#fde68a',
      transparent: true,
      opacity: 0.36,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
    duanqiaoSteleMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: duanqiaoSteleTex,
      roughness: 0.72,
      metalness: 0.06,
    }),
    inkMountainNearMat: new THREE.MeshStandardMaterial({
      color: '#5a7384',
      roughness: 0.96,
      metalness: 0.0,
      fog: true,
    }),
    inkMountainFarMat: new THREE.MeshStandardMaterial({
      color: '#88a1b2',
      roughness: 0.98,
      metalness: 0.0,
      fog: true,
    }),
    inkPineMat: new THREE.MeshStandardMaterial({
      color: '#2c484c',
      roughness: 0.86,
      metalness: 0.02,
    }),

    snakeHillGrassMat: new THREE.MeshStandardMaterial({
      color: '#487650',
      roughness: 0.88,
      metalness: 0.02,
    }),
    snakeHillCliffMat: new THREE.MeshStandardMaterial({
      color: '#67737e',
      roughness: 0.9,
      metalness: 0.05,
    }),
    wuhanStoneMat: new THREE.MeshStandardMaterial({
      color: '#768391',
      roughness: 0.82,
      metalness: 0.06,
    }),
    wuhanPlaqueMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: wuhanPlaqueTex,
      emissive: '#92400e',
      emissiveIntensity: 0.35,
      roughness: 0.38,
      metalness: 0.2,
    }),
    wuhanUniArchMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: wuhanUniArchTex,
      emissive: '#f5f0e1',
      emissiveIntensity: 0.14,
      roughness: 0.54,
      metalness: 0.06,
    }),
    whuPeacockTileMat: new THREE.MeshStandardMaterial({
      color: '#176e70',
      emissive: '#0e4547',
      emissiveIntensity: 0.14,
      roughness: 0.34,
      metalness: 0.32,
    }),
    whuWallStoneMat: new THREE.MeshStandardMaterial({
      color: '#d6d1c4',
      roughness: 0.82,
      metalness: 0.04,
    }),
    cherryBlossomPinkMat: new THREE.MeshStandardMaterial({
      color: '#f9b4c8',
      emissive: '#f472b6',
      emissiveIntensity: 0.14,
      roughness: 0.68,
      metalness: 0.02,
    }),
    cherryBlossomLightMat: new THREE.MeshStandardMaterial({
      color: '#fde2ea',
      emissive: '#fbcfe8',
      emissiveIntensity: 0.18,
      roughness: 0.66,
      metalness: 0.02,
    }),
    cherryPetalMat: new THREE.MeshBasicMaterial({
      color: '#fbcfe8',
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.88,
    }),
    bridgeSteelMat: new THREE.MeshStandardMaterial({
      color: '#344759',
      roughness: 0.44,
      metalness: 0.62,
    }),
    bridgeDeckRoadMat: new THREE.MeshStandardMaterial({
      color: '#465260',
      roughness: 0.78,
      metalness: 0.1,
    }),
    bridgeTowerMat: new THREE.MeshStandardMaterial({
      color: '#dfd0b8',
      roughness: 0.7,
      metalness: 0.06,
    }),
    bridgeGreenRoofMat: new THREE.MeshStandardMaterial({
      color: '#1b6d52',
      emissive: '#0c3f30',
      emissiveIntensity: 0.14,
      roughness: 0.34,
      metalness: 0.3,
    }),
    yingwuzhouOrangeMat: new THREE.MeshStandardMaterial({
      color: '#e85124',
      emissive: '#b83214',
      emissiveIntensity: 0.22,
      roughness: 0.44,
      metalness: 0.24,
      fog: true,
    }),
    jianghanguanStoneMat: new THREE.MeshStandardMaterial({
      color: '#dcd6c8',
      roughness: 0.76,
      metalness: 0.04,
    }),
    copperDomeMat: new THREE.MeshStandardMaterial({
      color: '#3f8a75',
      emissive: '#1e4d41',
      emissiveIntensity: 0.12,
      roughness: 0.42,
      metalness: 0.42,
    }),
    jianghanguanClockMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: jianghanguanClockTex,
      emissive: '#fef3c7',
      emissiveMap: jianghanguanClockTex,
      emissiveIntensity: 0.68,
      roughness: 0.32,
      metalness: 0.06,
    }),
    qingchuanPlaqueMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: qingchuanPlaqueTex,
      emissive: '#854d0e',
      emissiveIntensity: 0.28,
      roughness: 0.4,
      metalness: 0.16,
    }),
    hubuxiangArchMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: hubuxiangArchTex,
      emissive: '#92400e',
      emissiveIntensity: 0.3,
      roughness: 0.4,
      metalness: 0.12,
    }),
    zhiyinHullMat: new THREE.MeshStandardMaterial({
      color: '#f3ede0',
      roughness: 0.46,
      metalness: 0.1,
    }),
    zhiyinSignMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: zhiyinSignTex,
      emissive: '#f59e0b',
      emissiveMap: zhiyinSignTex,
      emissiveIntensity: 0.55,
      roughness: 0.34,
      metalness: 0.14,
    }),
    busRedMat: new THREE.MeshStandardMaterial({
      color: '#dc2626',
      emissive: '#7f1d1d',
      emissiveIntensity: 0.16,
      roughness: 0.36,
      metalness: 0.22,
    }),
    busCreamMat: new THREE.MeshStandardMaterial({
      color: '#fef3c7',
      roughness: 0.42,
      metalness: 0.12,
    }),
    railSteelMat: new THREE.MeshStandardMaterial({
      color: '#94a3b8',
      roughness: 0.3,
      metalness: 0.82,
    }),
    trainGreenMat: new THREE.MeshStandardMaterial({
      color: '#1b6e44',
      emissive: '#064e3b',
      emissiveIntensity: 0.16,
      roughness: 0.34,
      metalness: 0.3,
    }),
    trainStripeMat: new THREE.MeshStandardMaterial({
      color: '#fef3c7',
      emissive: '#fbbf24',
      emissiveIntensity: 0.18,
      roughness: 0.4,
      metalness: 0.15,
    }),
    trainYellowMat: new THREE.MeshStandardMaterial({
      color: '#facc15',
      emissive: '#ca8a04',
      emissiveIntensity: 0.32,
      roughness: 0.35,
      metalness: 0.2,
    }),
    trainHeadlightRedMat: new THREE.MeshBasicMaterial({
      color: '#ff4d4f',
    }),
    trainWhistleGlowMat: new THREE.MeshBasicMaterial({
      color: '#fef08a',
      transparent: true,
      opacity: 0.9,
    }),
    wuhanNeonSignMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: wuhanNeonTex,
      emissive: '#38bdf8',
      emissiveMap: wuhanNeonTex,
      emissiveIntensity: 1.05,
      roughness: 0.25,
      metalness: 0.12,
    }),
    hanyangCheckinMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: hanyangCheckinTex,
      emissive: '#f472b6',
      emissiveMap: hanyangCheckinTex,
      emissiveIntensity: 0.95,
      roughness: 0.28,
      metalness: 0.12,
    }),
    neonCyanMat: new THREE.MeshBasicMaterial({ color: '#22d3ee', fog: true }),
    neonCoralMat: new THREE.MeshBasicMaterial({ color: '#fb7185', fog: true }),
    neonGoldMat: new THREE.MeshBasicMaterial({ color: '#fde047', fog: true }),
    reganmianSignMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: reganmianSignTex,
      emissive: '#fdba74',
      emissiveIntensity: 0.24,
      roughness: 0.44,
      metalness: 0.04,
    }),
    awningRedMat: new THREE.MeshStandardMaterial({
      color: '#dc2626',
      roughness: 0.66,
      metalness: 0.04,
    }),
    awningWhiteMat: new THREE.MeshStandardMaterial({
      color: '#fff7ed',
      roughness: 0.68,
      metalness: 0.02,
    }),
    steamMat: new THREE.MeshStandardMaterial({
      color: '#fffaf0',
      emissive: '#fef3c7',
      emissiveIntensity: 0.22,
      transparent: true,
      opacity: 0.56,
      roughness: 1,
      depthWrite: false,
    }),
    sycamoreBarkMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: sycamoreBarkTex,
      roughness: 0.88,
      metalness: 0.03,
    }),
    sycamoreGreenMat: new THREE.MeshStandardMaterial({
      color: '#527848',
      roughness: 0.8,
      metalness: 0.02,
    }),
    sycamoreAmberMat: new THREE.MeshStandardMaterial({
      color: '#c9a056',
      roughness: 0.78,
      metalness: 0.03,
    }),
    sycamoreBronzeMat: new THREE.MeshStandardMaterial({
      color: '#9c7844',
      roughness: 0.82,
      metalness: 0.03,
    }),
    skylineTowerMat: new THREE.MeshStandardMaterial({
      color: '#6b7f9e',
      map: skylineCoolTex,
      emissive: '#38bdf8',
      emissiveMap: skylineCoolTex,
      emissiveIntensity: 0.22,
      roughness: 0.62,
      metalness: 0.26,
      fog: true,
    }),
    skylineTowerWarmMat: new THREE.MeshStandardMaterial({
      color: '#7385a1',
      map: skylineWarmTex,
      emissive: '#f59e0b',
      emissiveMap: skylineWarmTex,
      emissiveIntensity: 0.24,
      roughness: 0.62,
      metalness: 0.22,
      fog: true,
    }),
    skylineHillMat: new THREE.MeshStandardMaterial({
      color: '#4c6278',
      roughness: 0.96,
      metalness: 0.0,
      fog: true,
    }),
    tvTowerShaftMat: new THREE.MeshStandardMaterial({
      color: '#b6c4d8',
      emissive: '#3b82f6',
      emissiveIntensity: 0.14,
      roughness: 0.46,
      metalness: 0.35,
      fog: true,
    }),
  }

  return sharedEastCache
}

// ============================================================================
// 共享有机东方植物构建器（严禁单球/单圆锥低模！）
// ============================================================================

/** 傲雪红梅：深褐弯曲虬枝 + 局部薄雪 + 多簇绯红/粉红梅花云 */
function buildRedPlumTree(
  cache: SharedEastCache,
  seed: number,
  scale = 1.0,
): THREE.Group {
  const tree = new THREE.Group()
  const leanX = (seededUnit(seed * 3.1) - 0.5) * 0.65
  const leanZ = (seededUnit(seed * 5.7) - 0.5) * 0.55

  // 主干弯曲虬枝
  const trunkCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.15, 0),
    new THREE.Vector3(leanX * 0.35, 0.55, leanZ * 0.3),
    new THREE.Vector3(leanX * 0.9, 1.25, leanZ * 0.7),
    new THREE.Vector3(leanX * 1.2, 1.85, leanZ * 1.05),
  ])
  const trunk = new THREE.Mesh(
    createTaperedTubeGeometry(trunkCurve, 10, 7, 0.14, 0.055, 0.06, 6),
    cache.plumBarkMat,
  )
  tree.add(trunk)

  // 4 根向四周苍劲伸展的曲折侧枝 + 枝顶繁密梅花簇
  const branchSpecs: Array<{
    startT: number
    dx: number
    dy: number
    dz: number
    r0: number
    r1: number
  }> = [
    { startT: 0.52, dx: 0.92, dy: 0.48, dz: 0.42, r0: 0.068, r1: 0.022 },
    { startT: 0.65, dx: -0.88, dy: 0.62, dz: 0.36, r0: 0.064, r1: 0.022 },
    { startT: 0.78, dx: 0.38, dy: 0.66, dz: -0.82, r0: 0.058, r1: 0.02 },
    { startT: 0.88, dx: -0.45, dy: 0.58, dz: -0.58, r0: 0.052, r1: 0.018 },
  ]
  const blossomMats = [cache.plumCrimsonMat, cache.plumRoseMat, cache.plumBlushMat]
  const startPt = new THREE.Vector3()

  for (let b = 0; b < branchSpecs.length; b += 1) {
    const spec = branchSpecs[b]
    trunkCurve.getPointAt(spec.startT, startPt)
    const rot = (seededUnit(seed * 7 + b * 3.3) - 0.5) * 0.6
    const cosR = Math.cos(rot)
    const sinR = Math.sin(rot)
    const bx = spec.dx * cosR - spec.dz * sinR
    const bz = spec.dx * sinR + spec.dz * cosR

    const mid = new THREE.Vector3(
      startPt.x + bx * 0.55,
      startPt.y + spec.dy * 0.42,
      startPt.z + bz * 0.55,
    )
    const tip = new THREE.Vector3(
      startPt.x + bx,
      startPt.y + spec.dy,
      startPt.z + bz,
    )
    const bCurve = new THREE.CatmullRomCurve3([startPt.clone(), mid, tip])
    const bMesh = new THREE.Mesh(
      createTaperedTubeGeometry(bCurve, 7, 5, spec.r0, spec.r1, 0.04, 4),
      cache.plumBarkMat,
    )
    tree.add(bMesh)

    // 枝干上方薄雪点缀
    const snowDot = new THREE.Mesh(
      createOrganicBlobGeometry(0.11, seed + b * 4.1, 0.36, 0.16, 1),
      cache.snowMat,
    )
    snowDot.position.set(mid.x, mid.y + 0.07, mid.z)
    tree.add(snowDot)

    // 沿侧枝生长 3 簇繁密绯红/粉红梅花
    for (let c = 0; c < 3; c += 1) {
      const ct = 0.55 + c * 0.22
      const pt = bCurve.getPointAt(ct)
      const cluster = new THREE.Mesh(
        cache.plumBlossomClusterGeo,
        blossomMats[(b + c) % blossomMats.length],
      )
      cluster.position.set(
        pt.x + (seededUnit(seed + b * 11 + c * 5) - 0.5) * 0.22,
        pt.y + 0.06 + (seededUnit(seed + b * 7 + c * 9) - 0.5) * 0.16,
        pt.z + (seededUnit(seed + b * 13 + c * 3) - 0.5) * 0.22,
      )
      cluster.rotation.set(
        seededUnit(seed + b + c) * TAU,
        seededUnit(seed + b * 2 + c) * TAU,
        seededUnit(seed + b * 3 + c) * TAU,
      )
      const sc = 0.85 + seededUnit(seed + b * 5 + c * 11) * 0.55
      cluster.scale.setScalar(sc)
      tree.add(cluster)
    }
  }

  // 主冠顶再补 2 簇盛开红梅
  const crownTop = trunkCurve.getPointAt(1)
  for (let i = 0; i < 2; i += 1) {
    const topCluster = new THREE.Mesh(
      cache.plumBlossomClusterGeo,
      blossomMats[i % blossomMats.length],
    )
    topCluster.position.set(
      crownTop.x + (i === 0 ? 0.12 : -0.14),
      crownTop.y + 0.12,
      crownTop.z + (i === 0 ? -0.08 : 0.14),
    )
    topCluster.scale.setScalar(1.08)
    tree.add(topCluster)
  }

  tree.scale.setScalar(scale)
  return tree
}

/** 覆雪江南垂柳：斜倚弯曲柳干 + 多簇有机冬青树冠 + 薄雪帽 + 随风轻摆垂柳丝束 */
function buildSnowWeepingWillow(
  cache: SharedEastCache,
  seed: number,
  leanAngle: number,
  swayNodes: SwayNode[],
  scale = 1.0,
): THREE.Group {
  const willow = new THREE.Group()
  const lx = Math.cos(leanAngle) * 0.95
  const lz = Math.sin(leanAngle) * 0.95

  // 优雅向湖面轻斜的树干
  const trunkCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.18, 0),
    new THREE.Vector3(lx * 0.28, 0.95, lz * 0.28),
    new THREE.Vector3(lx * 0.72, 1.95, lz * 0.72),
    new THREE.Vector3(lx * 1.05, 2.72, lz * 1.05),
  ])
  const trunk = new THREE.Mesh(
    createTaperedTubeGeometry(trunkCurve, 10, 7, 0.18, 0.08, 0.04, 7),
    cache.willowBarkMat,
  )
  willow.add(trunk)

  // 3 根弧形上挑分枝
  const crownCenter = trunkCurve.getPointAt(0.95)
  const boughAngles = [leanAngle - 0.9, leanAngle + 0.25, leanAngle + 1.35]
  const strandGeo = new THREE.CylinderGeometry(0.014, 0.008, 1.55, 4)
  strandGeo.translate(0, -0.775, 0)

  for (let i = 0; i < boughAngles.length; i += 1) {
    const a = boughAngles[i]
    const bStart = trunkCurve.getPointAt(0.72 + i * 0.1)
    const bMid = new THREE.Vector3(
      bStart.x + Math.cos(a) * 0.58,
      bStart.y + 0.56,
      bStart.z + Math.sin(a) * 0.58,
    )
    const bEnd = new THREE.Vector3(
      bStart.x + Math.cos(a) * 1.08,
      bStart.y + 0.42,
      bStart.z + Math.sin(a) * 1.08,
    )
    const bCurve = new THREE.CatmullRomCurve3([bStart, bMid, bEnd])
    willow.add(
      new THREE.Mesh(
        createTaperedTubeGeometry(bCurve, 6, 5, 0.075, 0.032, 0.03, 4),
        cache.willowBarkMat,
      ),
    )

    // 有机多簇垂柳树冠 + 轻柔冬雪覆盖
    const puff = new THREE.Mesh(cache.willowLeafPuffGeo, cache.willowLeafMat)
    puff.position.set(bEnd.x, bEnd.y + 0.18, bEnd.z)
    puff.scale.set(1.12, 0.88, 1.05)
    willow.add(puff)

    const snowCap = new THREE.Mesh(cache.willowLeafPuffGeo, cache.snowMat)
    snowCap.position.set(bEnd.x, bEnd.y + 0.42, bEnd.z)
    snowCap.scale.set(0.86, 0.34, 0.82)
    willow.add(snowCap)

    // 每枝垂挂 5 束随风轻摆的细长柳丝
    for (let s = 0; s < 5; s += 1) {
      const sa = (s / 5) * TAU + i * 0.7
      const sr = 0.25 + seededUnit(seed + i * 11 + s * 5) * 0.42
      const pivot = new THREE.Group()
      pivot.position.set(
        bEnd.x + Math.cos(sa) * sr,
        bEnd.y + 0.08,
        bEnd.z + Math.sin(sa) * sr,
      )
      const strand = new THREE.Mesh(strandGeo, cache.willowStrandMat)
      const lenScale = 0.72 + seededUnit(seed + i * 7 + s * 13) * 0.52
      strand.scale.set(1, lenScale, 1)
      pivot.add(strand)
      willow.add(pivot)

      swayNodes.push({
        obj: pivot,
        baseRotX: 0,
        baseRotY: 0,
        baseRotZ: 0,
        ampX: 0.06,
        ampY: 0,
        ampZ: 0.14 + seededUnit(seed + s * 3) * 0.06,
        speed: 1.35 + seededUnit(seed + i * 4 + s) * 0.55,
        phase: seed * 3.1 + i * 1.4 + s * 0.85,
      })
    }
  }

  // 主冠顶团与顶雪
  const topPuff = new THREE.Mesh(cache.willowLeafPuffGeo, cache.willowLeafMat)
  topPuff.position.set(crownCenter.x, crownCenter.y + 0.36, crownCenter.z)
  topPuff.scale.set(1.22, 0.92, 1.15)
  willow.add(topPuff)

  const topSnow = new THREE.Mesh(cache.willowLeafPuffGeo, cache.snowMat)
  topSnow.position.set(crownCenter.x, crownCenter.y + 0.66, crownCenter.z)
  topSnow.scale.set(0.95, 0.36, 0.9)
  willow.add(topSnow)

  willow.scale.setScalar(scale)
  return willow
}

/** 武汉江滩法国梧桐：斑驳树皮弯曲分叉主干 + 舒展三色橄榄绿/秋金/焦糖大树冠 */
function buildSycamoreTree(
  cache: SharedEastCache,
  seed: number,
  swayNodes: SwayNode[],
  scale = 1.0,
): THREE.Group {
  const tree = new THREE.Group()
  const leanX = (seededUnit(seed * 4.1) - 0.5) * 0.36
  const leanZ = (seededUnit(seed * 6.3) - 0.5) * 0.36

  const trunkCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.2, 0),
    new THREE.Vector3(leanX * 0.35, 1.05, leanZ * 0.35),
    new THREE.Vector3(leanX, 2.2, leanZ),
  ])
  const trunk = new THREE.Mesh(
    createTaperedTubeGeometry(trunkCurve, 9, 7, 0.22, 0.11, 0.03, 5),
    cache.sycamoreBarkMat,
  )
  tree.add(trunk)

  const crownGroup = new THREE.Group()
  const crownBase = trunkCurve.getPointAt(0.92)
  crownGroup.position.copy(crownBase)
  tree.add(crownGroup)

  const branchOffsets: Array<[number, number, number, number, 0 | 1 | 2]> = [
    [0.0, 0.84, 0.0, 1.24, 0],
    [0.98, 0.44, 0.48, 0.98, 1],
    [-0.98, 0.5, 0.36, 1.0, 0],
    [0.44, 0.48, -0.9, 0.94, 2],
    [-0.58, 0.42, -0.78, 0.9, 1],
    [0.16, 1.12, -0.2, 0.84, 2],
  ]

  for (let i = 0; i < branchOffsets.length; i += 1) {
    const [ox, oy, oz, rScale, tone] = branchOffsets[i]
    if (i > 0 && i < 5) {
      const limb = createStrutBetween(
        new THREE.Vector3(0, -0.1, 0),
        new THREE.Vector3(ox * 0.78, oy * 0.78, oz * 0.78),
        0.07,
        cache.sycamoreBarkMat,
        6,
      )
      crownGroup.add(limb)
    }
    const mat =
      tone === 1
        ? cache.sycamoreAmberMat
        : tone === 2
          ? cache.sycamoreBronzeMat
          : cache.sycamoreGreenMat
    const puff = new THREE.Mesh(cache.sycamorePuffGeo, mat)
    puff.position.set(ox, oy, oz)
    puff.rotation.set(
      seededUnit(seed + i * 3.1) * 1.1,
      seededUnit(seed + i * 7.3) * TAU,
      seededUnit(seed + i * 5.9) * 0.9,
    )
    puff.scale.set(rScale * 1.2, rScale * 0.64, rScale * 1.12)
    crownGroup.add(puff)
  }

  swayNodes.push({
    obj: crownGroup,
    baseRotX: 0,
    baseRotY: 0,
    baseRotZ: 0,
    ampX: 0.026,
    ampY: 0.014,
    ampZ: 0.032,
    speed: 1.05 + seededUnit(seed * 9.7) * 0.45,
    phase: seed * 4.3,
  })

  tree.scale.setScalar(scale)
  return tree
}

/** 武汉大学樱花大道浪漫樱花树：深褐曲干 + 蓬松粉白/樱粉多层花云 */
function buildCherryBlossomTree(
  cache: SharedEastCache,
  seed: number,
  swayNodes: SwayNode[],
  scale = 1.0,
): THREE.Group {
  const tree = new THREE.Group()
  const leanX = (seededUnit(seed * 5.3) - 0.5) * 0.52
  const leanZ = (seededUnit(seed * 7.1) - 0.5) * 0.46

  const trunkCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.18, 0),
    new THREE.Vector3(leanX * 0.4, 0.92, leanZ * 0.4),
    new THREE.Vector3(leanX, 1.92, leanZ),
  ])
  const trunk = new THREE.Mesh(
    createTaperedTubeGeometry(trunkCurve, 8, 7, 0.19, 0.09, 0.025, 4),
    cache.plumBarkMat,
  )
  tree.add(trunk)

  const crownGroup = new THREE.Group()
  crownGroup.position.copy(trunkCurve.getPointAt(0.9))
  tree.add(crownGroup)

  const blossomClouds: Array<[number, number, number, number, boolean]> = [
    [0.0, 0.88, 0.0, 1.16, true],
    [0.92, 0.52, 0.42, 0.96, false],
    [-0.94, 0.56, 0.36, 0.98, true],
    [0.48, 0.46, -0.82, 0.88, false],
    [-0.56, 0.44, -0.76, 0.92, true],
    [0.14, 1.18, -0.16, 0.84, false],
    [0.08, 0.32, 0.84, 0.78, true],
  ]

  for (let i = 0; i < blossomClouds.length; i += 1) {
    const [ox, oy, oz, rScale, isLight] = blossomClouds[i]
    if (i > 0 && i < 5) {
      crownGroup.add(
        createStrutBetween(
          new THREE.Vector3(0, -0.06, 0),
          new THREE.Vector3(ox * 0.76, oy * 0.72, oz * 0.76),
          0.056,
          cache.plumBarkMat,
          5,
        ),
      )
    }
    const cloud = new THREE.Mesh(
      cache.sycamorePuffGeo,
      isLight ? cache.cherryBlossomLightMat : cache.cherryBlossomPinkMat,
    )
    cloud.position.set(ox, oy, oz)
    cloud.rotation.set(
      seededUnit(seed + i * 2.9) * 1.2,
      seededUnit(seed + i * 6.7) * TAU,
      seededUnit(seed + i * 4.3) * 0.8,
    )
    cloud.scale.set(rScale * 1.16, rScale * 0.62, rScale * 1.1)
    crownGroup.add(cloud)
  }

  swayNodes.push({
    obj: crownGroup,
    baseRotX: 0,
    baseRotY: 0,
    baseRotZ: 0,
    ampX: 0.032,
    ampY: 0.016,
    ampZ: 0.038,
    speed: 1.12 + seededUnit(seed * 8.1) * 0.42,
    phase: seed * 3.7,
  })

  tree.scale.setScalar(scale)
  return tree
}

/** 宋风雕花小石灯笼（用于断桥四角与白堤水畔） */
function buildSongStoneLantern(
  cache: SharedEastCache,
  lanternMat: THREE.MeshStandardMaterial,
  withSnowCap = true,
): THREE.Group {
  const lamp = new THREE.Group()
  const base = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.24, 0.16, 6),
    cache.graniteMat,
  )
  base.position.y = 0.08
  lamp.add(base)

  const post = new THREE.Mesh(
    new THREE.CylinderGeometry(0.075, 0.095, 0.68, 6),
    cache.graniteMat,
  )
  post.position.y = 0.48
  lamp.add(post)

  const chamber = new THREE.Mesh(
    new THREE.CylinderGeometry(0.14, 0.14, 0.24, 6),
    lanternMat,
  )
  chamber.position.y = 0.94
  lamp.add(chamber)

  // 六角檐顶
  const roof = new THREE.Mesh(
    createCurvedEaveRoofGeometry(0.05, 0.3, 0.19, 6, 0.04),
    cache.bluestoneMat,
  )
  roof.position.y = 1.04
  lamp.add(roof)

  if (withSnowCap) {
    const snow = new THREE.Mesh(
      createCurvedEaveRoofGeometry(0.04, 0.24, 0.12, 6, 0.02),
      cache.snowMat,
    )
    snow.position.y = 1.12
    lamp.add(snow)
  }

  const finial = new THREE.Mesh(
    new THREE.SphereGeometry(0.055, 7, 6),
    cache.graniteMat,
  )
  finial.position.y = 1.27
  lamp.add(finial)
  return lamp
}

// ============================================================================
// ❄️ 场景 1：杭州 · 断桥残雪（真跨水半雪石拱断桥、三潭印月与水墨西湖）
// ============================================================================

function buildDuanqiaoScenic(
  mats: AtollMaterialLibrary,
  cache: SharedEastCache,
): AnimatedIslandHandle {
  const group = new THREE.Group()
  group.name = 'china-scenic-duanqiao'

  const lanternMat = mats.lanternGlow.clone()
  lanternMat.emissiveIntensity = 1.35

  const blobs: ScenicBlobActor[] = []
  const swayNodes: SwayNode[] = []
  const bobbingProps: BobbingProp[] = []
  const fallingParticles: FallingParticle[] = []
  const twinkleNodes: TwinkleNode[] = []

  // --------------------------------------------------------------------------
  // 1. 真跨水白堤长堤（左堤 (-16,-2.5)->(-3.2,0.2)，右堤 (+3.2,0.2)->(+15,+2.0)）
  //    中央 x = -3.2 .. +3.2 留出 6.4m 开阔水墨青碧湖水道！
  // --------------------------------------------------------------------------
  const buildCausewayArm = (
    points: THREE.Vector3[],
    seedOffset: number,
  ): THREE.Group => {
    const arm = new THREE.Group()
    const curve = new THREE.CatmullRomCurve3(points)
    const segs = 12
    const p0 = new THREE.Vector3()
    const p1 = new THREE.Vector3()

    for (let i = 0; i < segs; i += 1) {
      const t0 = i / segs
      const t1 = (i + 1) / segs
      curve.getPointAt(t0, p0)
      curve.getPointAt(t1, p1)
      const midX = (p0.x + p1.x) * 0.5
      const midZ = (p0.z + p1.z) * 0.5
      const dx = p1.x - p0.x
      const dz = p1.z - p0.z
      const segLen = Math.hypot(dx, dz) + 0.28
      const rotY = -Math.atan2(dz, dx)

      // 靠近桥头处略宽，方便赏雪与植梅柳
      const nearBridge =
        Math.hypot(midX, midZ) < 6.5 ? 1.24 : Math.hypot(midX, midZ) < 10.5 ? 1.08 : 0.94
      const roadW = 2.75 * nearBridge

      const segGroup = new THREE.Group()
      segGroup.position.set(midX, 0, midZ)
      segGroup.rotation.y = rotY

      // 水下深基青石护堤（确保任何视角无悬空）
      const subBase = new THREE.Mesh(
        createRoundedSolid(segLen + 0.16, roadW + 0.95, 1.85, 0.24, 0.02),
        cache.wetBluestoneMat,
      )
      subBase.position.y = -1.65
      segGroup.add(subBase)

      // 堤岸青石主石墙（y = 0.05 .. 0.72）
      const wall = new THREE.Mesh(
        createRoundedSolid(segLen + 0.06, roadW + 0.36, 0.7, 0.14, 0.02),
        cache.graniteMat,
      )
      wall.position.y = 0.02
      segGroup.add(wall)

      // 向阳半侧（+Z）：湿润青灰条石路面
      const sunnyWalk = new THREE.Mesh(
        createRoundedSolid(segLen + 0.04, roadW * 0.5, 0.11, 0.05, 0.015),
        cache.wetBluestoneMat,
      )
      sunnyWalk.position.set(0, 0.67, roadW * 0.24)
      segGroup.add(sunnyWalk)

      // 背阴半侧（-Z）：洁白柔和冬雪覆层
      const shadedSnow = new THREE.Mesh(
        createRoundedSolid(segLen + 0.08, roadW * 0.56, 0.16, 0.1, 0.03),
        cache.snowMat,
      )
      shadedSnow.position.set(0, 0.68, -roadW * 0.24)
      segGroup.add(shadedSnow)

      // 背阴堤坡有机积雪坡丘（破除机械直线边）
      const slopeSnow = new THREE.Mesh(
        createOrganicBlobGeometry(0.72, seedOffset + i * 2.7, 0.34, 0.22, 1),
        cache.snowShadeMat,
      )
      slopeSnow.position.set(0, 0.42, -roadW * 0.54)
      slopeSnow.scale.set(segLen * 0.72, 1.0, 0.76)
      segGroup.add(slopeSnow)

      // 水际自然湖岸太湖石/青石点缀
      if (i % 2 === 0) {
        const rockSide = i % 4 === 0 ? 1 : -1
        const rock = new THREE.Mesh(cache.shoreRockGeo, cache.bluestoneMat)
        rock.position.set(
          (seededUnit(seedOffset + i * 5) - 0.5) * 0.5,
          0.08,
          rockSide * (roadW * 0.56 + 0.35),
        )
        rock.rotation.y = seededUnit(seedOffset + i * 9) * TAU
        const rs = 0.68 + seededUnit(seedOffset + i * 11) * 0.55
        rock.scale.set(rs * 1.15, rs * 0.65, rs)
        segGroup.add(rock)
      }

      arm.add(segGroup)
    }
    return arm
  }

  const leftCauseway = buildCausewayArm(
    [
      new THREE.Vector3(-16.0, 0, -2.5),
      new THREE.Vector3(-11.4, 0, -1.65),
      new THREE.Vector3(-7.0, 0, -0.55),
      new THREE.Vector3(-3.2, 0, 0.2),
    ],
    11,
  )
  enableShadows(leftCauseway, true, true)
  group.add(leftCauseway)

  const rightCauseway = buildCausewayArm(
    [
      new THREE.Vector3(3.2, 0, 0.2),
      new THREE.Vector3(7.2, 0, 0.8),
      new THREE.Vector3(11.2, 0, 1.42),
      new THREE.Vector3(15.0, 0, 2.0),
    ],
    37,
  )
  enableShadows(rightCauseway, true, true)
  group.add(rightCauseway)

  // --------------------------------------------------------------------------
  // 2. 标志性「断桥残雪」大石拱桥（跨度 7.2m，半圆拱洞净高 2.0m，半青石半残雪！）
  // --------------------------------------------------------------------------
  const bridge = new THREE.Group()
  bridge.position.set(0, 0, 0.2)
  group.add(bridge)

  const bridgeSpan = 7.2
  const halfSpan = bridgeSpan * 0.5 // 3.6m
  const archClearHalf = 2.88 // 中央通水拱洞净宽 5.76m，完美倒映湖面且方便锦鲤游过
  const archClearH = 2.0 // 拱洞顶部净高 2.0m
  const deckW = 2.26
  const deckCrownY = 2.38
  const deckBaseY = 0.74

  // 2a. 真石拱桥腹壁与券洞（ExtrudeGeometry 精准挖出优美拱洞！）
  const archWallShape = new THREE.Shape()
  archWallShape.moveTo(-halfSpan, -1.5)
  archWallShape.lineTo(-archClearHalf, -1.5)
  archWallShape.lineTo(-archClearHalf, 0.05)
  // 优雅半圆/扁圆大石拱曲线
  const archSamples = 28
  for (let i = 0; i <= archSamples; i += 1) {
    const a = Math.PI - (i / archSamples) * Math.PI
    const ax = Math.cos(a) * archClearHalf
    const ay = Math.sin(a) * archClearH
    archWallShape.lineTo(ax, ay)
  }
  archWallShape.lineTo(archClearHalf, -1.5)
  archWallShape.lineTo(halfSpan, -1.5)
  archWallShape.lineTo(halfSpan, deckBaseY)
  // 桥面弧形上缘
  for (let i = 0; i <= archSamples; i += 1) {
    const u = 1 - i / archSamples
    const bx = (u - 0.5) * bridgeSpan
    const by = deckBaseY + Math.sin(u * Math.PI) * (deckCrownY - deckBaseY)
    archWallShape.lineTo(bx, by)
  }
  archWallShape.closePath()

  const archBodyGeo = new THREE.ExtrudeGeometry(archWallShape, {
    depth: deckW - 0.16,
    bevelEnabled: true,
    bevelThickness: 0.04,
    bevelSize: 0.03,
    bevelSegments: 2,
  })
  archBodyGeo.translate(0, 0, -(deckW - 0.16) * 0.5)
  const archBody = new THREE.Mesh(archBodyGeo, cache.graniteMat)
  bridge.add(archBody)

  // 拱券雕花放射拱石（前后双侧勾勒清晰石拱轮廓）
  const voussoirGeo = createRoundedSolid(0.32, 0.18, 0.28, 0.03, 0.01)
  const voussoirCount = 19
  for (let i = 0; i < voussoirCount; i += 1) {
    const a = Math.PI - ((i + 0.5) / voussoirCount) * Math.PI
    const vx = Math.cos(a) * (archClearHalf + 0.1)
    const vy = Math.sin(a) * (archClearH + 0.1)
    const rotZ = a - Math.PI * 0.5
    for (const side of [-1, 1]) {
      const vStone = new THREE.Mesh(voussoirGeo, cache.bluestoneMat)
      vStone.position.set(vx, vy, side * (deckW * 0.5 - 0.02))
      vStone.rotation.z = rotZ
      bridge.add(vStone)
    }
  }

  // 2b. 半青石阶、半皑皑残雪的拱形桥面 + 雕花望柱石栏杆
  const deckSegs = 20
  const sunnyStepGeo = createRoundedSolid(0.42, deckW * 0.5, 0.14, 0.03, 0.01)
  const shadedSnowGeo = createRoundedSolid(0.46, deckW * 0.54, 0.15, 0.07, 0.025)
  const railPostGeo = createRoundedSolid(0.14, 0.14, 0.62, 0.02, 0.008)
  const lotusFinialGeo = new THREE.SphereGeometry(0.088, 8, 6)
  const railPanelGeo = createRoundedSolid(0.76, 0.09, 0.42, 0.02, 0.006)
  const handrailGeo = createRoundedSolid(0.84, 0.15, 0.08, 0.02, 0.008)

  for (let i = 0; i < deckSegs; i += 1) {
    const u = (i + 0.5) / deckSegs
    const bx = (u - 0.5) * bridgeSpan
    const by = deckBaseY + Math.sin(u * Math.PI) * (deckCrownY - deckBaseY)
    const slope = Math.cos(u * Math.PI) * (((deckCrownY - deckBaseY) * Math.PI) / bridgeSpan)
    const rotZ = Math.atan(slope)

    // 向阳半侧（+Z）：融雪湿润青石阶
    const sunnyStep = new THREE.Mesh(sunnyStepGeo, cache.wetBluestoneMat)
    sunnyStep.position.set(bx, by + 0.04, deckW * 0.24)
    sunnyStep.rotation.z = rotZ
    bridge.add(sunnyStep)

    // 背阴半侧（-Z）：覆盖厚实柔和冬日残雪
    const snowStep = new THREE.Mesh(shadedSnowGeo, cache.snowMat)
    snowStep.position.set(bx, by + 0.08, -deckW * 0.24)
    snowStep.rotation.z = rotZ
    bridge.add(snowStep)

    // 桥肩两端向阳侧自然残留白雪，凸显「断桥不断、中段雪融」奇观
    if (i <= 3 || i >= deckSegs - 4) {
      const shoulderSnow = new THREE.Mesh(shadedSnowGeo, cache.snowMat)
      shoulderSnow.position.set(bx, by + 0.09, deckW * 0.26)
      shoulderSnow.rotation.z = rotZ
      shoulderSnow.scale.set(0.92, 0.72, 0.78)
      bridge.add(shoulderSnow)
    }

    // 石栏杆立柱与莲花望柱头
    if (i % 2 === 0 || i === deckSegs - 1) {
      for (const side of [-1, 1]) {
        const rz = side * (deckW * 0.48)
        const post = new THREE.Mesh(railPostGeo, cache.graniteMat)
        post.position.set(bx, by + 0.06, rz)
        bridge.add(post)

        const finial = new THREE.Mesh(
          lotusFinialGeo,
          side < 0 ? cache.snowMat : cache.marbleMat,
        )
        finial.scale.set(1, 1.25, 1)
        finial.position.set(bx, by + 0.74, rz)
        bridge.add(finial)
      }
    }

    // 连续石栏板与扶手
    if (i % 2 === 1 && i < deckSegs - 1) {
      for (const side of [-1, 1]) {
        const rz = side * (deckW * 0.48)
        const panel = new THREE.Mesh(railPanelGeo, cache.graniteMat)
        panel.position.set(bx, by + 0.14, rz)
        panel.rotation.z = rotZ
        bridge.add(panel)

        const rail = new THREE.Mesh(
          handrailGeo,
          side < 0 ? cache.snowMat : cache.bluestoneMat,
        )
        rail.position.set(bx, by + 0.56, rz)
        rail.rotation.z = rotZ
        bridge.add(rail)
      }
    }
  }

  // 断桥四角暖光宋风石灯笼
  const bridgeLampCoords: Array<[number, number]> = [
    [-3.55, 1.18],
    [-3.55, -1.18],
    [3.55, 1.18],
    [3.55, -1.18],
  ]
  for (const [lx, lz] of bridgeLampCoords) {
    const lamp = buildSongStoneLantern(cache, lanternMat, true)
    lamp.position.set(lx, 0.72, lz)
    bridge.add(lamp)
  }
  enableShadows(bridge, true, true)

  // 左侧白堤肩部雅致宋风「断桥残雪」御碑亭
  const stelePav = new THREE.Group()
  stelePav.position.set(-7.5, 0.72, -1.78)
  stelePav.rotation.y = 0.24
  const spPlinth = new THREE.Mesh(
    createRoundedSolid(1.85, 1.45, 0.28, 0.08, 0.02),
    cache.graniteMat,
  )
  stelePav.add(spPlinth)
  for (const px of [-0.66, 0.66]) {
    for (const pz of [-0.46, 0.46]) {
      const col = new THREE.Mesh(
        new THREE.CylinderGeometry(0.055, 0.065, 1.72, 7),
        cache.vermilionMat,
      )
      col.position.set(px, 1.12, pz)
      stelePav.add(col)
    }
  }
  const steleBack = new THREE.Mesh(
    createRoundedSolid(0.62, 0.16, 1.28, 0.04, 0.015),
    cache.bluestoneMat,
  )
  steleBack.position.set(0, 0.24, -0.02)
  stelePav.add(steleBack)
  const steleFace = new THREE.Mesh(
    new THREE.BoxGeometry(0.52, 1.16, 0.06),
    cache.duanqiaoSteleMat,
  )
  steleFace.position.set(0, 0.88, 0.06)
  stelePav.add(steleFace)
  const spRoof = new THREE.Mesh(
    createCurvedEaveRoofGeometry(0.18, 1.38, 0.68, 4, 0.14),
    cache.slateRoofMat,
  )
  spRoof.position.y = 1.94
  spRoof.rotation.y = Math.PI * 0.25
  stelePav.add(spRoof)
  const spSnow = new THREE.Mesh(
    createCurvedEaveRoofGeometry(0.14, 1.18, 0.44, 4, 0.08),
    cache.snowMat,
  )
  spSnow.position.y = 2.16
  spSnow.rotation.y = Math.PI * 0.25
  stelePav.add(spSnow)
  enableShadows(stelePav, true, true)
  group.add(stelePav)

  // --------------------------------------------------------------------------
  // 3. 水中三潭印月发光石塔（前景开阔湖心品字形 + 5 圆孔烛光 + 葫芦顶 + 水面光晕）
  // --------------------------------------------------------------------------
  const moonTowerCoords: Array<[number, number]> = [
    [-4.2, 5.8],
    [2.8, 6.6],
    [6.4, 3.8],
  ]
  const towerSubGeo = new THREE.CylinderGeometry(0.36, 0.52, 1.55, 6)
  const towerLotusGeo = new THREE.CylinderGeometry(0.44, 0.34, 0.22, 6)
  const towerLegGeo = new THREE.CylinderGeometry(0.055, 0.068, 0.56, 6)
  const towerSphereGeo = new THREE.SphereGeometry(0.35, 14, 11)
  const towerCoreGeo = new THREE.SphereGeometry(0.28, 10, 8)
  const towerHoleGeo = new THREE.CylinderGeometry(0.09, 0.09, 0.12, 10)
  const towerRoofGeo = createCurvedEaveRoofGeometry(0.08, 0.54, 0.32, 6, 0.08)
  const towerSnowGeo = createCurvedEaveRoofGeometry(0.06, 0.44, 0.2, 6, 0.04)

  for (let i = 0; i < moonTowerCoords.length; i += 1) {
    const [tx, tz] = moonTowerCoords[i]
    const pagoda = new THREE.Group()
    pagoda.position.set(tx, 0, tz)

    // 深埋水下石墩 + 水上莲花座
    const subBase = new THREE.Mesh(towerSubGeo, cache.wetBluestoneMat)
    subBase.position.y = -0.58
    pagoda.add(subBase)
    const lotusBase = new THREE.Mesh(towerLotusGeo, cache.graniteMat)
    lotusBase.position.y = 0.24
    pagoda.add(lotusBase)

    // 3 根弧立石柱托举球形石灯身
    for (let legIdx = 0; legIdx < 3; legIdx += 1) {
      const a = (legIdx / 3) * TAU + i * 0.5
      const leg = new THREE.Mesh(towerLegGeo, cache.graniteMat)
      leg.position.set(Math.cos(a) * 0.2, 0.58, Math.sin(a) * 0.2)
      pagoda.add(leg)
    }

    // 标志性镂空球形灯室 + 温润暖金内芯 + 5 枚圆孔透出烛光
    const sphere = new THREE.Mesh(towerSphereGeo, cache.graniteMat)
    sphere.position.y = 1.08
    pagoda.add(sphere)
    const coreGlow = new THREE.Mesh(towerCoreGeo, lanternMat)
    coreGlow.position.y = 1.08
    pagoda.add(coreGlow)
    for (let h = 0; h < 5; h += 1) {
      const ha = (h / 5) * TAU + i * 0.35
      const hole = new THREE.Mesh(towerHoleGeo, lanternMat)
      hole.position.set(Math.cos(ha) * 0.33, 1.08, Math.sin(ha) * 0.33)
      hole.rotation.z = Math.PI * 0.5
      hole.rotation.y = -ha
      pagoda.add(hole)
    }

    // 六角翘檐石顶 + 覆薄雪 + 雅致双球葫芦顶刹
    const roof = new THREE.Mesh(towerRoofGeo, cache.bluestoneMat)
    roof.position.y = 1.38
    pagoda.add(roof)
    const roofSnow = new THREE.Mesh(towerSnowGeo, cache.snowMat)
    roofSnow.position.y = 1.48
    pagoda.add(roofSnow)
    const gourdLow = new THREE.Mesh(new THREE.SphereGeometry(0.11, 9, 7), cache.graniteMat)
    gourdLow.position.y = 1.74
    pagoda.add(gourdLow)
    const gourdTop = new THREE.Mesh(new THREE.SphereGeometry(0.075, 8, 6), cache.graniteMat)
    gourdTop.position.y = 1.91
    pagoda.add(gourdTop)
    const gourdTip = new THREE.Mesh(new THREE.ConeGeometry(0.04, 0.16, 6), cache.graniteMat)
    gourdTip.position.y = 2.04
    pagoda.add(gourdTip)

    enableShadows(pagoda, true, true)
    group.add(pagoda)

    // 水面暖金烛光倒影光晕
    const glint = new THREE.Mesh(cache.moonGlintGeo, cache.moonGlintMat)
    glint.rotation.x = -Math.PI * 0.5
    glint.position.set(tx, 0.04, tz)
    group.add(glint)
    twinkleNodes.push({
      mesh: glint,
      baseScale: 1.0,
      amp: 0.16,
      speed: 1.8 + i * 0.38,
      phase: i * 1.5,
    })
  }

  // 三潭印月石塔旁与堤岸浅水的古意残荷（枯茎 + 覆薄雪卷荷叶 + 枯莲蓬）
  const lotusSpots: Array<[number, number, number]> = [
    [-5.1, 5.4, 0.92],
    [-3.5, 6.5, 0.78],
    [2.1, 7.2, 0.88],
    [3.6, 6.2, 0.76],
    [5.6, 3.2, 0.9],
    [7.2, 4.3, 0.82],
    [-8.4, 1.15, 0.85],
    [8.2, 2.35, 0.84],
  ]
  for (let i = 0; i < lotusSpots.length; i += 1) {
    const [lx, lz, lScale] = lotusSpots[i]
    const cluster = new THREE.Group()
    cluster.position.set(lx, 0.02, lz)

    // 2 片残荷枯叶（其中 1 片覆薄雪）
    for (let p = 0; p < 2; p += 1) {
      const pad = new THREE.Mesh(cache.lotusPadGeo, cache.witheredLotusMat)
      pad.position.set(p * 0.42 - 0.2, 0.02 + p * 0.03, (p === 0 ? 1 : -1) * 0.18)
      pad.rotation.set(
        (seededUnit(i * 7 + p) - 0.5) * 0.22,
        seededUnit(i * 11 + p * 3) * TAU,
        (seededUnit(i * 5 + p) - 0.5) * 0.22,
      )
      pad.scale.setScalar((0.75 + seededUnit(i * 3 + p) * 0.42) * lScale)
      cluster.add(pad)

      if (p === 0) {
        const frost = new THREE.Mesh(
          createOrganicBlobGeometry(0.18, i * 4.1 + p, 0.16, 0.18, 1),
          cache.snowMat,
        )
        frost.position.set(pad.position.x, pad.position.y + 0.03, pad.position.z)
        cluster.add(frost)
      }
    }

    // 2 根弯曲折断的残荷枯茎与干莲蓬
    for (let st = 0; st < 2; st += 1) {
      const sh = (0.48 + seededUnit(i * 13 + st * 5) * 0.35) * lScale
      const bendX = (seededUnit(i * 9 + st) - 0.5) * 0.36
      const bendZ = (seededUnit(i * 17 + st) - 0.5) * 0.36
      const stemCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(st * 0.24 - 0.1, -0.15, st * 0.16),
        new THREE.Vector3(st * 0.24 - 0.1 + bendX * 0.4, sh * 0.65, st * 0.16 + bendZ * 0.4),
        new THREE.Vector3(st * 0.24 - 0.1 + bendX, sh, st * 0.16 + bendZ),
      ])
      const stem = new THREE.Mesh(
        createTaperedTubeGeometry(stemCurve, 6, 4, 0.018, 0.012, 0.02, 3),
        cache.witheredStemMat,
      )
      cluster.add(stem)

      if (st === 0) {
        const tip = stemCurve.getPointAt(1)
        const pod = new THREE.Mesh(
          new THREE.ConeGeometry(0.065, 0.1, 7),
          cache.witheredStemMat,
        )
        pod.position.copy(tip)
        pod.rotation.x = Math.PI + 0.38
        cluster.add(pod)
      }
    }

    group.add(cluster)
    bobbingProps.push({
      obj: cluster,
      baseY: 0.02,
      baseRotX: 0,
      baseRotZ: 0,
      bobAmp: 0.018,
      tiltAmp: 0.025,
      speed: 1.4 + (i % 3) * 0.25,
      phase: i * 1.2,
    })
  }

  // --------------------------------------------------------------------------
  // 4. 傲雪红梅 & 覆雪垂柳 & 江南乌篷画舫
  // --------------------------------------------------------------------------
  const plumCoords: Array<[number, number, number, number]> = [
    [-4.65, -0.68, 1.15, 1.05],
    [4.75, 0.92, 2.45, 1.02],
    [-10.1, -1.95, 3.8, 0.96],
    [10.2, 0.85, 5.1, 0.94],
  ]
  for (const [px, pz, seed, sc] of plumCoords) {
    const plum = buildRedPlumTree(cache, seed, sc)
    plum.position.set(px, 0.72, pz)
    enableShadows(plum, true, true)
    group.add(plum)
  }

  const willowCoords: Array<[number, number, number, number, number]> = [
    [-6.1, 0.82, 1.32, 1.25, 1.06],
    [6.55, -0.32, 2.75, -1.35, 1.04],
    [-12.8, -1.45, 4.15, 1.48, 0.98],
    [12.4, 2.15, 5.65, 1.22, 0.96],
  ]
  for (const [wx, wz, seed, lean, sc] of willowCoords) {
    const willow = buildSnowWeepingWillow(cache, seed, lean, swayNodes, sc)
    willow.position.set(wx, 0.72, wz)
    enableShadows(willow, true, true)
    group.add(willow)
  }

  // 精致江南乌篷画舫（泊于左侧水道边，黑竹篷 + 船头暖灯 + 摇橹，随波轻晃）
  const boat = new THREE.Group()
  boat.position.set(-6.4, 0.03, 2.55)
  boat.rotation.y = 0.52
  const hullLen = 3.25
  // 优雅两头微翘木船身
  const hullShape = new THREE.Shape()
  hullShape.moveTo(-hullLen * 0.5, 0.18)
  hullShape.quadraticCurveTo(-hullLen * 0.32, -0.14, 0, -0.14)
  hullShape.quadraticCurveTo(hullLen * 0.32, -0.14, hullLen * 0.5, 0.22)
  hullShape.lineTo(hullLen * 0.44, 0.34)
  hullShape.quadraticCurveTo(0, 0.14, -hullLen * 0.44, 0.32)
  hullShape.closePath()
  const hullGeo = new THREE.ExtrudeGeometry(hullShape, {
    depth: 0.92,
    bevelEnabled: true,
    bevelThickness: 0.06,
    bevelSize: 0.05,
    bevelSegments: 2,
  })
  hullGeo.translate(0, 0, -0.46)
  const hullMesh = new THREE.Mesh(hullGeo, cache.wupengHullMat)
  boat.add(hullMesh)

  // 船舱木甲板
  const deck = new THREE.Mesh(
    createRoundedSolid(2.15, 0.84, 0.08, 0.06, 0.01),
    cache.darkTimberMat,
  )
  deck.position.set(0, 0.14, 0)
  boat.add(deck)

  // 弧形黑竹编织乌篷 + 3 道竹拱筋 + 篷顶细雪
  const canopyGeo = new THREE.CylinderGeometry(
    0.49,
    0.52,
    1.56,
    12,
    1,
    true,
    0,
    Math.PI,
  )
  canopyGeo.rotateZ(Math.PI * 0.5)
  canopyGeo.rotateX(-Math.PI * 0.5)
  const canopy = new THREE.Mesh(canopyGeo, cache.wupengCanopyMat)
  canopy.position.set(-0.08, 0.24, 0)
  boat.add(canopy)

  const canopySnow = new THREE.Mesh(
    new THREE.CylinderGeometry(0.515, 0.525, 1.38, 10, 1, true, Math.PI * 0.22, Math.PI * 0.56),
    cache.snowMat,
  )
  canopySnow.rotation.z = Math.PI * 0.5
  canopySnow.rotation.x = -Math.PI * 0.5
  canopySnow.position.set(-0.08, 0.26, 0)
  boat.add(canopySnow)

  // 船头弯木挑杆与暖光画舫小灯笼
  const bowPole = createStrutBetween(
    new THREE.Vector3(1.18, 0.24, 0),
    new THREE.Vector3(1.56, 0.78, 0),
    0.025,
    cache.darkTimberMat,
    5,
  )
  boat.add(bowPole)
  const boatLanternPivot = new THREE.Group()
  boatLanternPivot.position.set(1.56, 0.76, 0)
  const bCord = new THREE.Mesh(
    new THREE.CylinderGeometry(0.012, 0.012, 0.16, 4),
    cache.goldTrimMat,
  )
  bCord.position.y = -0.08
  boatLanternPivot.add(bCord)
  const bLamp = new THREE.Mesh(
    new THREE.SphereGeometry(0.11, 9, 7),
    lanternMat,
  )
  bLamp.scale.set(0.92, 1.24, 0.92)
  bLamp.position.y = -0.22
  boatLanternPivot.add(bLamp)
  boat.add(boatLanternPivot)
  swayNodes.push({
    obj: boatLanternPivot,
    baseRotX: 0,
    baseRotY: 0,
    baseRotZ: 0,
    ampX: 0.08,
    ampY: 0,
    ampZ: 0.14,
    speed: 2.1,
    phase: 0.7,
  })

  // 船尾江南长摇橹
  const oar = createStrutBetween(
    new THREE.Vector3(-1.05, 0.34, 0.22),
    new THREE.Vector3(-2.35, -0.06, 0.58),
    0.026,
    cache.wupengHullMat,
    5,
  )
  boat.add(oar)
  enableShadows(boat, true, true)
  group.add(boat)
  bobbingProps.push({
    obj: boat,
    baseY: 0.03,
    baseRotX: 0,
    baseRotZ: 0,
    bobAmp: 0.048,
    tiltAmp: 0.042,
    speed: 1.55,
    phase: 0.6,
  })

  // --------------------------------------------------------------------------
  // 5. 36 枚轻盈 3D 江南细雪 + 2 位戴 'bamboo' 宋风斗笠小 Biu 堤畔赏雪
  // --------------------------------------------------------------------------
  for (let i = 0; i < 36; i += 1) {
    const flake = new THREE.Mesh(cache.snowflakeGeo, cache.snowflakeMat)
    flake.castShadow = false
    flake.receiveShadow = false
    const bx = (seededUnit(i * 7.3 + 2.1) - 0.5) * 24.0
    const bz = -6.5 + seededUnit(i * 11.9 + 5.3) * 16.0
    const sc = 0.75 + seededUnit(i * 13.7 + 1.1) * 0.7
    flake.scale.setScalar(sc)
    group.add(flake)

    fallingParticles.push({
      mesh: flake,
      baseX: bx,
      baseZ: bz,
      minY: 0.25,
      maxY: 7.8 + seededUnit(i * 3.9) * 2.8,
      speed: 0.068 + seededUnit(i * 17.3) * 0.048,
      swirlRadius: 0.38 + seededUnit(i * 5.7) * 0.55,
      swirlSpeed: 0.85 + seededUnit(i * 9.1) * 0.55,
      tumbleSpeed: 1.4 + seededUnit(i * 6.3) * 1.2,
      phase: seededUnit(i * 19.1 + 0.4),
    })
  }

  const duanqiaoBlobs: Array<{
    x: number
    z: number
    rotY: number
    color: string
    hat: BiuBlobHat
    mode: 'bounce' | 'stroll'
    seed: number
  }> = [
    {
      x: -3.95,
      z: 0.58,
      rotY: 0.65,
      color: '#5eead4',
      hat: 'bamboo',
      mode: 'bounce',
      seed: 101,
    },
    {
      x: 4.25,
      z: 0.72,
      rotY: -0.78,
      color: '#7dd3fc',
      hat: 'bamboo',
      mode: 'stroll',
      seed: 202,
    },
  ]
  for (let i = 0; i < duanqiaoBlobs.length; i += 1) {
    const spec = duanqiaoBlobs[i]
    const rig = createBiuBlobCharacter({
      color: spec.color,
      hat: spec.hat,
      mats,
      scale: 0.92,
      seed: spec.seed,
    })
    rig.root.position.set(spec.x, 0.78, spec.z)
    rig.root.rotation.y = spec.rotY
    group.add(rig.root)
    blobs.push({
      rig,
      mode: spec.mode,
      baseX: spec.x,
      baseY: 0.78,
      baseZ: spec.z,
      baseRotY: spec.rotY,
      phase: i * 1.9 + 0.5,
      speed: 2.0 + i * 0.25,
      strollRadius: 0.36,
    })
  }

  // --------------------------------------------------------------------------
  // 6. 水墨远景：北岸孤岛 (-11, -13) 5 层八角雷峰塔 + 360° 西湖黛青远山群
  // --------------------------------------------------------------------------
  const leifengIsland = new THREE.Group()
  leifengIsland.position.set(-11.0, 0, -13.0)
  group.add(leifengIsland)

  // 覆雪孤山小岛地貌
  const hillBase = new THREE.Mesh(
    createOrganicBlobGeometry(4.4, 7.1, 0.44, 0.22, 2),
    cache.inkMountainNearMat,
  )
  hillBase.position.y = 0.2
  leifengIsland.add(hillBase)
  const hillSnow = new THREE.Mesh(
    createOrganicBlobGeometry(3.6, 8.3, 0.32, 0.18, 2),
    cache.snowShadeMat,
  )
  hillSnow.position.y = 1.05
  leifengIsland.add(hillSnow)

  // 孤山黛色古松剪影
  const pineSpots: Array<[number, number, number, number]> = [
    [-2.4, 0.85, 0.9, 1.05],
    [2.3, 0.9, 0.6, 1.15],
    [-1.7, 1.1, -1.6, 0.95],
    [1.8, 1.0, -1.5, 0.9],
  ]
  for (const [px, py, pz, psc] of pineSpots) {
    const pine = new THREE.Group()
    pine.position.set(px, py, pz)
    const pTrunk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.08, 0.12, 0.7, 5),
      cache.darkTimberMat,
    )
    pTrunk.position.y = 0.35
    pine.add(pTrunk)
    for (let t = 0; t < 3; t += 1) {
      const tier = new THREE.Mesh(cache.pineTierGeo, cache.inkPineMat)
      tier.position.y = 0.85 + t * 0.58
      tier.scale.setScalar((1 - t * 0.22) * 0.72)
      pine.add(tier)
    }
    pine.scale.setScalar(psc)
    leifengIsland.add(pine)
  }

  // 比例雅致、飞檐轻灵的 5 层八角雷峰塔暖灯剪影
  const leifeng = new THREE.Group()
  leifeng.position.set(0, 1.65, 0)
  leifengIsland.add(leifeng)

  const lfPlinth = new THREE.Mesh(
    new THREE.CylinderGeometry(1.48, 1.82, 1.25, 8),
    cache.bluestoneMat,
  )
  lfPlinth.position.y = 0.35
  leifeng.add(lfPlinth)

  for (let tier = 0; tier < 5; tier += 1) {
    const ty = 0.95 + tier * 0.98
    const bodyR = 1.26 - tier * 0.14
    const roofR = 1.82 - tier * 0.18
    const bodyH = 0.64 - tier * 0.03

    const body = new THREE.Mesh(
      new THREE.CylinderGeometry(bodyR * 0.94, bodyR, bodyH, 8),
      cache.leifengBronzeMat,
    )
    body.position.y = ty + bodyH * 0.5
    body.rotation.y = Math.PI / 8
    leifeng.add(body)

    const glowBand = new THREE.Mesh(
      new THREE.CylinderGeometry(bodyR * 0.985, bodyR * 0.985, bodyH * 0.38, 8),
      lanternMat,
    )
    glowBand.position.y = ty + bodyH * 0.52
    glowBand.rotation.y = Math.PI / 8
    leifeng.add(glowBand)

    const roof = new THREE.Mesh(
      createCurvedEaveRoofGeometry(bodyR * 0.72, roofR, 0.42, 8, 0.14),
      cache.slateRoofMat,
    )
    roof.position.y = ty + bodyH - 0.04
    roof.rotation.y = Math.PI / 8
    leifeng.add(roof)

    const roofSnow = new THREE.Mesh(
      createCurvedEaveRoofGeometry(bodyR * 0.68, roofR * 0.88, 0.24, 8, 0.07),
      cache.snowMat,
    )
    roofSnow.position.y = ty + bodyH + 0.12
    roofSnow.rotation.y = Math.PI / 8
    leifeng.add(roofSnow)
  }
  const lfSpire = new THREE.Mesh(
    new THREE.ConeGeometry(0.11, 1.35, 8),
    cache.goldTrimMat,
  )
  lfSpire.position.y = 6.55
  leifeng.add(lfSpire)
  enableShadows(leifengIsland, true, true)

  // 远景地平线淡雅水墨黛青西湖远山群（半径 95–135m，宝石山/北山连绵起伏 + 东南开阔水天缺口，自然融雾）
  const mountainRing = new THREE.Group()
  const peakCount = 28
  for (let i = 0; i < peakCount; i += 1) {
    const a = (i / peakCount) * TAU + (seededUnit(i * 4.7) - 0.5) * 0.14
    // 东南主湖面方向留出宽阔水天一色缺口，告别闭合圆环感
    const seGap = Math.exp(-Math.pow(Math.atan2(Math.sin(a - 0.85), Math.cos(a - 0.85)) / 0.58, 2))
    if (seGap > 0.62) continue

    const isFar = i % 2 === 1
    const dist = isFar
      ? 114 + seededUnit(i * 9.3) * 20
      : 96 + seededUnit(i * 6.1) * 18
    // 北/西北主视背景山势连绵宽缓，南侧轻柔低伏
    const northBoost = Math.sin(a) < 0 ? 1.24 : 0.72
    const gapDamp = 1 - seGap * 0.75
    const h = (11.5 + seededUnit(i * 13.1) * 12.0) * northBoost * gapDamp
    const rx = 22.0 + seededUnit(i * 5.3) * 16.0
    const rz = 13.5 + seededUnit(i * 8.7) * 9.5

    const peak = new THREE.Mesh(
      createOrganicBlobGeometry(1.0, i * 2.9 + 4.1, 0.86, 0.22, 2),
      isFar ? cache.inkMountainFarMat : cache.inkMountainNearMat,
    )
    peak.scale.set(rx, h, rz)
    peak.position.set(Math.cos(a) * dist, h * 0.12 - 2.8, Math.sin(a) * dist)
    peak.rotation.y = -a + Math.PI * 0.5
    peak.castShadow = false
    peak.receiveShadow = false
    mountainRing.add(peak)

    // 山脊顶部淡雪雾冠
    if (h > 15.5 && !isFar) {
      const ridgeSnow = new THREE.Mesh(
        createOrganicBlobGeometry(1.0, i * 3.7 + 1.2, 0.48, 0.18, 1),
        cache.snowShadeMat,
      )
      ridgeSnow.scale.set(rx * 0.55, h * 0.22, rz * 0.44)
      ridgeSnow.position.set(Math.cos(a) * dist, h * 0.74 - 2.6, Math.sin(a) * dist)
      ridgeSnow.rotation.y = -a + Math.PI * 0.5
      ridgeSnow.castShadow = false
      mountainRing.add(ridgeSnow)
    }
  }

  // 东北宝石山脊纤细保俶塔远景剪影（外扩至 r ≈ 103m，绝不遮挡周围池塘岛！）
  const baochu = new THREE.Group()
  baochu.position.set(54.0, 11.4, -88.0)
  baochu.scale.setScalar(1.85)
  const bcShaft = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.52, 5.2, 6),
    cache.inkMountainNearMat,
  )
  bcShaft.position.y = 2.6
  baochu.add(bcShaft)
  const bcSpire = new THREE.Mesh(
    new THREE.ConeGeometry(0.16, 1.8, 6),
    cache.inkMountainNearMat,
  )
  bcSpire.position.y = 6.1
  baochu.add(bcSpire)
  mountainRing.add(baochu)
  group.add(mountainRing)

  // 桥畔柔和暖光点光源（照亮半雪石拱与湖面）
  const warmLight = new THREE.PointLight('#ffe0a3', 1.65, 18, 1.7)
  warmLight.position.set(0, 3.2, 1.4)
  group.add(warmLight)

  // 不可见拾取热区
  const hitMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(6.8, 7.2, 5.5, 16),
    new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      colorWrite: false,
      depthWrite: false,
    }),
  )
  hitMesh.position.set(0, 2.5, 0.2)
  hitMesh.userData = {
    islandId: 'fishery-duanqiao',
    kind: 'construction',
    landmarkKey: 'duanqiao',
  }
  group.add(hitMesh)

  const defaultPlacement: IslandPlacement = {
    id: 'fishery-duanqiao',
    kind: 'construction',
    archetype: 'harbour',
    landmarkKey: 'duanqiao',
    x: 0,
    z: 0,
    radius: 5.8,
    shoalRadius: 7.4,
    peakHeight: 1.66,
    seed: 0.42,
    gx: 0,
    gz: 0,
    accentColor: '#93c5fd',
  }

  return {
    id: defaultPlacement.id,
    kind: 'construction',
    placement: defaultPlacement,
    group,
    hitMesh,
    dockTip: new THREE.Vector3(0, 0.25, 4.2),
    labelAnchor: new THREE.Vector3(0, 4.1, 0.2),
    update(time, _dt, opts) {
      // 1. 2 位宋风斗笠小 Biu 赏雪动画
      for (let i = 0; i < blobs.length; i += 1) {
        const b = blobs[i]
        updateBiuBlobBlink(b.rig, time)
        const t = time * b.speed + b.phase
        if (b.mode === 'stroll') {
          const hop = Math.abs(Math.sin(t * 1.4))
          const ox = Math.sin(t * 0.48) * b.strollRadius
          const oz = Math.cos(t * 0.48) * (b.strollRadius * 0.45)
          b.rig.root.position.set(b.baseX + ox, b.baseY + hop * 0.1, b.baseZ + oz)
          b.rig.root.rotation.y = b.baseRotY + Math.cos(t * 0.48) * 0.36
          const sy = 0.94 + hop * 0.11
          const sxz = 1 / Math.sqrt(sy)
          b.rig.squashGroup.scale.set(sxz, sy, sxz)
          b.rig.leftArmPivot.rotation.z = Math.sin(t * 2.0) * 0.22
          b.rig.rightArmPivot.rotation.z = -Math.sin(t * 2.0) * 0.22
        } else {
          const hop = Math.abs(Math.sin(t))
          b.rig.root.position.y = b.baseY + hop * 0.12
          b.rig.root.rotation.y = b.baseRotY + Math.sin(time * 1.0 + b.phase) * 0.22
          const sy = 0.93 + hop * 0.13
          const sxz = 1 / Math.sqrt(sy)
          b.rig.squashGroup.scale.set(sxz, sy, sxz)
          b.rig.rightArmPivot.rotation.x = -0.3 + Math.sin(t * 1.8) * 0.32
          b.rig.leftArmPivot.rotation.x = -0.18 + Math.cos(t * 1.8) * 0.25
        }
      }

      // 2. 垂柳飘丝与画舫小灯随风轻摆
      for (let i = 0; i < swayNodes.length; i += 1) {
        const s = swayNodes[i]
        const w1 = Math.sin(time * s.speed + s.phase)
        const w2 = Math.cos(time * (s.speed * 0.78) + s.phase * 1.25)
        s.obj.rotation.x = s.baseRotX + w1 * s.ampX
        s.obj.rotation.y = s.baseRotY + w2 * s.ampY
        s.obj.rotation.z = s.baseRotZ + w1 * s.ampZ
      }

      // 3. 江南乌篷画舫与残荷轻波起伏
      for (let i = 0; i < bobbingProps.length; i += 1) {
        const bp = bobbingProps[i]
        const wave = Math.sin(time * bp.speed + bp.phase)
        const cross = Math.cos(time * (bp.speed * 0.8) + bp.phase * 1.3)
        bp.obj.position.y = bp.baseY + wave * bp.bobAmp
        bp.obj.rotation.x = bp.baseRotX + cross * bp.tiltAmp
        bp.obj.rotation.z = bp.baseRotZ + wave * bp.tiltAmp
      }

      // 4. 36 枚 3D 江南细雪慢飘循环（严格零分配）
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
          time * (fp.tumbleSpeed * 0.68) + i,
          Math.sin(sw) * 0.7,
        )
      }

      // 5. 三潭印月水面暖金光晕轻呼吸
      for (let i = 0; i < twinkleNodes.length; i += 1) {
        const tw = twinkleNodes[i]
        const sc = tw.baseScale * (1 + Math.sin(time * tw.speed + tw.phase) * tw.amp)
        tw.mesh.scale.setScalar(sc > 0.05 ? sc : 0.05)
      }

      // 6. 石塔烛光、桥灯与雷峰塔窗灯响应昼夜光影
      lanternMat.emissiveIntensity =
        Math.max(0.75, opts.lanternIntensity * 0.88) +
        (opts.selected ? 0.45 : opts.hovered ? 0.22 : 0)
      warmLight.intensity =
        Math.max(0.55, opts.lanternIntensity * 0.85) *
        (0.95 + 0.05 * Math.sin(time * 3.8))
    },
  }
}

// ============================================================================
// 🌉 场景 2：湖北 · 武汉长江（武汉三镇全景：黄鹤楼 + 武大樱花牌坊老斋舍 + 长江大桥公铁双层 + 江汉关钟楼 + 知音号 + 晴川阁 + 户部巷热干面 + 鹦鹉洲大桥 + 龟山电视塔 + 武汉绿地中心）
// ============================================================================

function buildWuhanScenic(
  mats: AtollMaterialLibrary,
  baseCache: SharedEastCache,
): AnimatedIslandHandle {
  const group = new THREE.Group()
  group.name = 'china-scenic-wuhan'

  // 复刻西沙玻璃海同款 256×256 三通道 PBR（法线凹凸 + 粗糙度 + 微表面肌理），彻底告别纯色塑料低模感！
  const withPbr = (
    src: THREE.MeshStandardMaterial,
    donor: THREE.MeshStandardMaterial,
    normalStrength = 0.65,
    inheritAlbedo = false,
  ): THREE.MeshStandardMaterial => {
    const m = src.clone()
    if (inheritAlbedo && donor.map) m.map = donor.map
    if (donor.normalMap) {
      m.normalMap = donor.normalMap
      m.normalScale = new THREE.Vector2(normalStrength, normalStrength)
    }
    if (donor.roughnessMap) m.roughnessMap = donor.roughnessMap
    return m
  }

  const cache: SharedEastCache = {
    ...baseCache,
    // 苍翠蛇山与江滩草坡：挂载西沙同款草地 Albedo/Normal/Roughness
    snakeHillGrassMat: withPbr(baseCache.snakeHillGrassMat, mats.grass, 0.72, true),
    // 岩壁与亲水青石：挂载珊瑚礁石法线与粗糙度凹凸
    snakeHillCliffMat: withPbr(baseCache.snakeHillCliffMat, mats.coralRock, 0.85, true),
    wetBluestoneMat: withPbr(baseCache.wetBluestoneMat, mats.coralRock, 0.68, false),
    bluestoneMat: withPbr(baseCache.bluestoneMat, mats.coralRock, 0.56, false),
    // 花岗岩、汉白玉、江汉关、武大老斋舍与桥头堡：挂载灰泥/石材微表面法线
    wuhanStoneMat: withPbr(baseCache.wuhanStoneMat, mats.stucco, 0.58, false),
    graniteMat: withPbr(baseCache.graniteMat, mats.stucco, 0.52, false),
    marbleMat: withPbr(baseCache.marbleMat, mats.stucco, 0.34, false),
    bridgeTowerMat: withPbr(baseCache.bridgeTowerMat, mats.stucco, 0.56, false),
    jianghanguanStoneMat: withPbr(baseCache.jianghanguanStoneMat, mats.stucco, 0.52, false),
    whuWallStoneMat: withPbr(baseCache.whuWallStoneMat, mats.stucco, 0.54, false),
    bridgeDeckRoadMat: withPbr(baseCache.bridgeDeckRoadMat, mats.stucco, 0.45, false),
    // 黄鹤楼金顶、武大孔雀绿瓦、桥头堡翡翠瓦、晴川阁青瓦：挂载瓦片起伏法线！阳光下有真实瓦垄高光！
    huangheGoldRoofMat: withPbr(baseCache.huangheGoldRoofMat, mats.terracottaRoof, 0.78, false),
    whuPeacockTileMat: withPbr(baseCache.whuPeacockTileMat, mats.terracottaRoof, 0.76, false),
    bridgeGreenRoofMat: withPbr(baseCache.bridgeGreenRoofMat, mats.terracottaRoof, 0.74, false),
    slateRoofMat: withPbr(baseCache.slateRoofMat, mats.slateRoof, 0.72, false),
    // 朱红廊柱、深木与船体木作：挂载真实木纹法线与粗糙度
    vermilionMat: withPbr(baseCache.vermilionMat, mats.wood, 0.48, false),
    darkTimberMat: withPbr(baseCache.darkTimberMat, mats.darkWood, 0.62, false),
    zhiyinHullMat: withPbr(baseCache.zhiyinHullMat, mats.wood, 0.36, false),
    // 法国梧桐与武大樱花树冠：挂载树叶法线凹凸，告别光滑粘土球
    sycamoreGreenMat: withPbr(baseCache.sycamoreGreenMat, mats.foliage, 0.72, false),
    sycamoreAmberMat: withPbr(baseCache.sycamoreAmberMat, mats.foliage, 0.7, false),
    sycamoreBronzeMat: withPbr(baseCache.sycamoreBronzeMat, mats.foliage, 0.7, false),
    cherryBlossomPinkMat: withPbr(baseCache.cherryBlossomPinkMat, mats.foliage, 0.62, false),
    cherryBlossomLightMat: withPbr(baseCache.cherryBlossomLightMat, mats.foliage, 0.58, false),
  }

  // 有机江畔湿沙卵石浅滩材质（与西沙岛屿自然海岸线呼应）
  const riverBeachMat = mats.sand.clone()
  riverBeachMat.color.set('#b7b09d')
  riverBeachMat.roughness = 0.86

  // 临水江滩芦苇簇材质
  const reedMat = mats.foliage.clone()
  reedMat.color.set('#6f8f5c')

  // 通用有机岸礁与芦苇包边助手（彻底打碎“矩形蛋糕底托”硬边！）
  const addOrganicShoreTrim = (
    parent: THREE.Group,
    boulderSpecs: Array<[number, number, number, number, number, number]>,
    reedSpecs: Array<[number, number, number]>,
  ) => {
    for (let i = 0; i < boulderSpecs.length; i += 1) {
      const [bx, by, bz, sx, sy, sz] = boulderSpecs[i]
      const rock = new THREE.Mesh(
        createOrganicBlobGeometry(1.0, i * 4.13 + bx * 0.7 + bz * 0.5, 0.54, 0.22, 2),
        i % 3 === 0 ? riverBeachMat : i % 2 === 0 ? cache.wetBluestoneMat : cache.snakeHillCliffMat,
      )
      rock.position.set(bx, by, bz)
      rock.scale.set(sx, sy, sz)
      rock.rotation.y = (i * 1.37) % TAU
      parent.add(rock)
    }
    for (let i = 0; i < reedSpecs.length; i += 1) {
      const [rx, ry, rz] = reedSpecs[i]
      const tuft = new THREE.Group()
      tuft.position.set(rx, ry, rz)
      for (let k = 0; k < 5; k += 1) {
        const a = (k / 5) * TAU + i
        const blade = new THREE.Mesh(
          new THREE.ConeGeometry(0.055, 0.68 + (k % 2) * 0.24, 5),
          reedMat,
        )
        blade.position.set(Math.cos(a) * 0.14, 0.28, Math.sin(a) * 0.14)
        blade.rotation.set(Math.sin(a) * 0.24, a, Math.cos(a) * 0.24)
        tuft.add(blade)
      }
      parent.add(tuft)
    }
  }

  const lanternMat = mats.lanternGlow.clone()
  lanternMat.emissiveIntensity = 1.6

  const distantShoreGlowMat = new THREE.MeshBasicMaterial({
    color: '#fde68a',
    transparent: true,
    opacity: 0.0,
    fog: true,
  })

  const blobs: ScenicBlobActor[] = []
  const swayNodes: SwayNode[] = []
  const steamPuffs: SteamPuff[] = []
  const twinkleNodes: TwinkleNode[] = []
  const lanternSwings: THREE.Object3D[] = []
  const cherryPetals: CherryPetal[] = []
  const bridgeBuses: BridgeBusAnim[] = []
  const clockHandMinutePivots: THREE.Object3D[] = []
  const clockHandHourPivots: THREE.Object3D[] = []

  // --------------------------------------------------------------------------
  // 1. 南岸 · 武昌蛇山高台、珞珈樱花山坡与有机亲水青石江滩（x = -15.4 .. +15.2, z = -14.8 .. -4.0）
  // --------------------------------------------------------------------------
  const southBank = new THREE.Group()
  group.add(southBank)

  // 1a. 阶梯青石江滩大堤 + 柔和缓坡浅滩裙边（不再一刀切垂直插入水面！）
  const lowerEmbankment = new THREE.Mesh(
    createRoundedSolid(30.2, 4.6, 2.25, 1.35, 0.05),
    cache.wetBluestoneMat,
  )
  lowerEmbankment.position.set(-0.2, -1.92, -6.05)
  southBank.add(lowerEmbankment)

  const midStep = new THREE.Mesh(
    createRoundedSolid(29.4, 4.0, 0.44, 1.15, 0.04),
    cache.wuhanStoneMat,
  )
  midStep.position.set(-0.2, 0.24, -6.22)
  southBank.add(midStep)

  const plazaSlab = new THREE.Mesh(
    createRoundedSolid(28.6, 3.8, 0.36, 1.05, 0.03),
    cache.graniteMat,
  )
  plazaSlab.position.set(-0.2, 0.54, -6.3)
  southBank.add(plazaSlab)

  // 滨江青石护栏与暖光柱灯（沿 z = -4.5，中央留出亲水石阶码头口）
  const southRailPostGeo = new THREE.BoxGeometry(0.14, 0.56, 0.14)
  for (let rx = -13.8; rx <= 13.4; rx += 1.7) {
    if (rx > -3.6 && rx < -0.2) continue // 亲水江滩石阶通道
    const post = new THREE.Mesh(southRailPostGeo, cache.wuhanStoneMat)
    post.position.set(rx, 1.12, -4.5)
    southBank.add(post)
    if (Math.round(rx) % 3 === 0) {
      const orb = new THREE.Mesh(new THREE.SphereGeometry(0.095, 8, 6), lanternMat)
      orb.position.set(rx, 1.48, -4.5)
      southBank.add(orb)
    }
  }
  const leftRailBeam = new THREE.Mesh(
    new THREE.BoxGeometry(10.2, 0.08, 0.1),
    cache.wuhanStoneMat,
  )
  leftRailBeam.position.set(-8.8, 1.32, -4.5)
  southBank.add(leftRailBeam)
  const rightRailBeam = new THREE.Mesh(
    new THREE.BoxGeometry(13.6, 0.08, 0.1),
    cache.wuhanStoneMat,
  )
  rightRailBeam.position.set(6.6, 1.32, -4.5)
  southBank.add(rightRailBeam)

  // 亲水石阶下水码头（-3.4 .. -0.4）
  for (let s = 0; s < 4; s += 1) {
    const step = new THREE.Mesh(
      createRoundedSolid(3.0, 0.44, 0.2, 0.03, 0.01),
      cache.bluestoneMat,
    )
    step.position.set(-1.9, 0.68 - s * 0.2, -4.3 + s * 0.32)
    southBank.add(step)
  }

  // 1b. 有机起伏的苍翠蛇山 + 珞珈东坡山丘（融合平滑山包与西沙同款 PBR 草地！）
  const snakeHillLower = new THREE.Mesh(
    createRoundedSolid(28.6, 7.6, 2.28, 3.6, 0.18),
    cache.snakeHillGrassMat,
  )
  snakeHillLower.position.set(0.0, -0.32, -10.6)
  southBank.add(snakeHillLower)

  const snakeHillUpper = new THREE.Mesh(
    createRoundedSolid(13.8, 6.0, 1.48, 2.8, 0.16),
    cache.snakeHillGrassMat,
  )
  snakeHillUpper.position.set(-2.2, 1.48, -10.5)
  southBank.add(snakeHillUpper)

  const luojiaHill = new THREE.Mesh(
    createRoundedSolid(10.2, 6.2, 1.82, 2.8, 0.18),
    cache.snakeHillGrassMat,
  )
  luojiaHill.position.set(9.4, 1.12, -10.6)
  southBank.add(luojiaHill)

  // 有机柔和起伏的翠绿山肩（包裹硬边，打造吉卜力风格丘陵轮廓）
  const hillKnolls: Array<[number, number, number, number, number, number]> = [
    [-11.8, 0.7, -11.4, 5.4, 2.3, 4.2],
    [-6.6, 1.25, -13.2, 5.8, 2.6, 3.6],
    [3.4, 1.1, -12.6, 5.2, 2.4, 3.8],
    [13.8, 0.9, -11.4, 4.8, 2.2, 4.0],
    [9.4, 1.4, -13.4, 5.2, 2.4, 3.2],
  ]
  for (let i = 0; i < hillKnolls.length; i += 1) {
    const [kx, ky, kz, sx, sy, sz] = hillKnolls[i]
    const knoll = new THREE.Mesh(
      createOrganicBlobGeometry(1.0, i * 5.1 + 1.3, 0.56, 0.16, 3),
      cache.snakeHillGrassMat,
    )
    knoll.position.set(kx, ky, kz)
    knoll.scale.set(sx, sy, sz)
    southBank.add(knoll)
  }

  // 蛇山、珞珈山自然岩壁与武昌亲水岸礁、芦苇丛
  addOrganicShoreTrim(
    southBank,
    [
      [-12.2, 1.05, -8.8, 2.7, 1.35, 2.3],
      [-8.8, 1.5, -9.2, 2.3, 1.25, 2.0],
      [3.8, 1.4, -9.6, 2.2, 1.25, 1.9],
      [13.8, 1.2, -9.2, 2.6, 1.3, 2.2],
      [-15.2, 0.15, -5.0, 2.6, 1.05, 2.1],
      [-14.6, 0.05, -7.8, 2.8, 1.1, 2.5],
      [14.8, 0.15, -5.1, 2.5, 1.05, 2.0],
      [14.6, 0.1, -7.6, 2.6, 1.15, 2.4],
      [-6.8, -0.05, -3.7, 2.2, 0.65, 1.1],
      [4.2, -0.05, -3.7, 2.4, 0.65, 1.1],
      [10.8, -0.05, -3.7, 2.1, 0.65, 1.1],
    ],
    [
      [-14.2, 0.18, -3.9],
      [-5.4, 0.15, -3.8],
      [3.2, 0.15, -3.8],
      [12.4, 0.18, -3.9],
      [14.4, 0.18, -6.2],
    ],
  )

  // 蛇山正中登楼青石御道长阶
  for (let st = 0; st < 7; st += 1) {
    const stair = new THREE.Mesh(
      createRoundedSolid(3.3 - st * 0.08, 0.54, 0.34, 0.04, 0.01),
      cache.graniteMat,
    )
    stair.position.set(-2.2, 0.92 + st * 0.29, -6.3 - st * 0.38)
    southBank.add(stair)
  }

  // 珞珈樱花坡登顶白石台阶（连接江滩与武大牌坊/老斋舍）
  for (let st = 0; st < 6; st += 1) {
    const stair = new THREE.Mesh(
      createRoundedSolid(2.6 - st * 0.05, 0.48, 0.3, 0.03, 0.01),
      cache.marbleMat,
    )
    stair.position.set(9.4, 0.92 + st * 0.29, -6.2 - st * 0.36)
    southBank.add(stair)
  }
  enableShadows(southBank, true, true)

  // --------------------------------------------------------------------------
  // 2. 雄伟华丽的 5 层八角重檐攒尖金顶「黄鹤楼」（坐镇蛇山高台 C 位！）
  // --------------------------------------------------------------------------
  const huangheLou = new THREE.Group()
  huangheLou.position.set(-2.2, 2.88, -10.4)
  group.add(huangheLou)

  // 汉白玉双层须弥台基与精致白玉石栏杆
  const hlBase = new THREE.Mesh(
    createRoundedSolid(6.8, 6.2, 0.95, 0.28, 0.04),
    cache.wuhanStoneMat,
  )
  hlBase.position.y = -0.35
  huangheLou.add(hlBase)

  const hlTerrace = new THREE.Mesh(
    createRoundedSolid(6.2, 5.6, 0.32, 0.22, 0.03),
    cache.marbleMat,
  )
  hlTerrace.position.y = 0.54
  huangheLou.add(hlTerrace)

  // 汉白玉台基四边石栏柱与横栏（前中央留出登楼通道）
  const balustradePostGeo = new THREE.BoxGeometry(0.11, 0.42, 0.11)
  for (let bx = -2.8; bx <= 2.81; bx += 0.93) {
    if (Math.abs(bx) < 0.95) continue
    const fPost = new THREE.Mesh(balustradePostGeo, cache.marbleMat)
    fPost.position.set(bx, 1.04, 2.68)
    huangheLou.add(fPost)
  }
  for (const sx of [-2.96, 2.96]) {
    for (let bz = -2.4; bz <= 2.5; bz += 1.2) {
      const sPost = new THREE.Mesh(balustradePostGeo, cache.marbleMat)
      sPost.position.set(sx, 1.04, bz)
      huangheLou.add(sPost)
    }
    const sideRail = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, 5.15), cache.marbleMat)
    sideRail.position.set(sx, 1.18, 0.08)
    huangheLou.add(sideRail)
  }
  for (const fx of [-1.96, 1.96]) {
    const frontRail = new THREE.Mesh(new THREE.BoxGeometry(1.96, 0.08, 0.08), cache.marbleMat)
    frontRail.position.set(fx, 1.18, 2.68)
    huangheLou.add(frontRail)
  }

  // 正面汉白玉登楼短阶
  const hlFrontStair = new THREE.Mesh(
    createRoundedSolid(2.1, 1.15, 0.42, 0.04, 0.015),
    cache.marbleMat,
  )
  hlFrontStair.position.set(0, 0.28, 3.15)
  huangheLou.add(hlFrontStair)

  // 5 层八角重檐金顶主体（层层收分、翘角飞檐、朱红廊柱、暖光窗棂！）
  const hlStories: Array<{
    y: number
    bodyR: number
    bodyH: number
    roofR: number
    roofH: number
    hasSubEave: boolean
  }> = [
    { y: 0.86, bodyR: 2.38, bodyH: 1.48, roofR: 3.45, roofH: 0.96, hasSubEave: true },
    { y: 2.58, bodyR: 1.98, bodyH: 1.28, roofR: 2.92, roofH: 0.86, hasSubEave: true },
    { y: 4.12, bodyR: 1.62, bodyH: 1.18, roofR: 2.48, roofH: 0.8, hasSubEave: false },
    { y: 5.56, bodyR: 1.28, bodyH: 1.02, roofR: 2.0, roofH: 0.72, hasSubEave: false },
    { y: 6.82, bodyR: 0.98, bodyH: 0.92, roofR: 1.7, roofH: 0.96, hasSubEave: false },
  ]
  const wingGeo = createRoundedSolid(0.68, 0.26, 0.1, 0.03, 0.01)

  for (let s = 0; s < hlStories.length; s += 1) {
    const st = hlStories[s]
    const core = new THREE.Mesh(
      new THREE.CylinderGeometry(st.bodyR * 0.95, st.bodyR, st.bodyH, 8),
      cache.vermilionMat,
    )
    core.position.y = st.y + st.bodyH * 0.5
    core.rotation.y = Math.PI / 8
    huangheLou.add(core)

    const winBand = new THREE.Mesh(
      new THREE.CylinderGeometry(st.bodyR * 0.99, st.bodyR * 0.99, st.bodyH * 0.44, 8),
      lanternMat,
    )
    winBand.position.y = st.y + st.bodyH * 0.52
    winBand.rotation.y = Math.PI / 8
    huangheLou.add(winBand)

    for (let c = 0; c < 8; c += 1) {
      const a = (c / 8) * TAU + Math.PI / 8
      const col = new THREE.Mesh(
        new THREE.CylinderGeometry(0.072, 0.082, st.bodyH + 0.1, 6),
        cache.vermilionMat,
      )
      col.position.set(
        Math.cos(a) * (st.bodyR + 0.12),
        st.y + st.bodyH * 0.5,
        Math.sin(a) * (st.bodyR + 0.12),
      )
      huangheLou.add(col)
    }

    const bracketRing = new THREE.Mesh(
      new THREE.CylinderGeometry(st.bodyR + 0.2, st.bodyR + 0.1, 0.14, 8),
      cache.goldTrimMat,
    )
    bracketRing.position.y = st.y + st.bodyH + 0.02
    bracketRing.rotation.y = Math.PI / 8
    huangheLou.add(bracketRing)

    if (st.hasSubEave) {
      const subRoof = new THREE.Mesh(
        createCurvedEaveRoofGeometry(st.bodyR * 0.92, st.roofR * 0.94, 0.34, 8, 0.1),
        cache.huangheGoldRoofMat,
      )
      subRoof.position.y = st.y + st.bodyH * 0.62
      subRoof.rotation.y = Math.PI / 8
      huangheLou.add(subRoof)
    }

    const mainRoof = new THREE.Mesh(
      createCurvedEaveRoofGeometry(
        s === hlStories.length - 1 ? 0.12 : st.bodyR * 0.68,
        st.roofR,
        st.roofH,
        8,
        0.24,
      ),
      cache.huangheGoldRoofMat,
    )
    mainRoof.position.y = st.y + st.bodyH + 0.04
    mainRoof.rotation.y = Math.PI / 8
    huangheLou.add(mainRoof)

    for (let c = 0; c < 8; c += 1) {
      const a = (c / 8) * TAU + Math.PI / 8
      const wing = new THREE.Mesh(wingGeo, cache.goldTrimMat)
      wing.position.set(
        Math.cos(a) * (st.roofR * 0.98),
        st.y + st.bodyH + 0.28,
        Math.sin(a) * (st.roofR * 0.98),
      )
      wing.rotation.y = -a
      wing.rotation.z = 0.42
      wing.scale.setScalar(1 - s * 0.12)
      huangheLou.add(wing)
    }
  }

  // 顶层金色葫芦攒尖宝顶
  const spireBase = new THREE.Mesh(new THREE.SphereGeometry(0.32, 12, 9), cache.goldTrimMat)
  spireBase.position.y = 8.76
  huangheLou.add(spireBase)
  const spireMid = new THREE.Mesh(new THREE.SphereGeometry(0.2, 10, 8), cache.goldTrimMat)
  spireMid.position.y = 9.16
  huangheLou.add(spireMid)
  const spireTip = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.66, 8), cache.goldTrimMat)
  spireTip.position.y = 9.64
  huangheLou.add(spireTip)

  // 正立面巨幅「黄鹤楼」金字红底竖匾（精确外挑悬于三层飞檐正外侧，彻底消除与二层屋面穿模！）
  const plaqueGroup = new THREE.Group()
  plaqueGroup.position.set(0, 4.92, 2.26)
  plaqueGroup.rotation.x = 0.08
  const plaqueFrame = new THREE.Mesh(
    new THREE.BoxGeometry(0.92, 1.48, 0.14),
    cache.goldTrimMat,
  )
  plaqueGroup.add(plaqueFrame)
  const plaqueFace = new THREE.Mesh(
    new THREE.BoxGeometry(0.8, 1.36, 0.06),
    cache.wuhanPlaqueMat,
  )
  plaqueFace.position.z = 0.06
  plaqueGroup.add(plaqueFace)
  huangheLou.add(plaqueGroup)

  // 层层摇曳大红暖光宫灯
  const palaceLanternCoords: Array<[number, number, number]> = [
    [-1.65, 2.28, 2.38],
    [1.65, 2.28, 2.38],
    [-1.35, 3.82, 1.98],
    [1.35, 3.82, 1.98],
    [-1.08, 5.26, 1.66],
    [1.08, 5.26, 1.66],
  ]
  for (const [lx, ly, lz] of palaceLanternCoords) {
    const lPivot = new THREE.Group()
    lPivot.position.set(lx, ly, lz)
    const cord = new THREE.Mesh(
      new THREE.CylinderGeometry(0.018, 0.018, 0.24, 5),
      cache.goldTrimMat,
    )
    cord.position.y = -0.12
    lPivot.add(cord)
    const lanternGlobe = new THREE.Mesh(
      new THREE.SphereGeometry(0.18, 10, 8),
      cache.vermilionMat,
    )
    lanternGlobe.scale.set(1, 1.24, 1)
    lanternGlobe.position.y = -0.36
    lPivot.add(lanternGlobe)
    const lanternInner = new THREE.Mesh(
      new THREE.SphereGeometry(0.135, 8, 6),
      lanternMat,
    )
    lanternInner.position.y = -0.36
    lPivot.add(lanternInner)
    huangheLou.add(lPivot)
    lanternSwings.push(lPivot)
  }
  enableShadows(huangheLou, true, true)

  // 黄鹤楼脚下网红「红墙黄瓦打卡长廊 + 千禧吉祥青铜钟亭」（x = +2.4, z = -7.2）
  const bellPavilion = new THREE.Group()
  bellPavilion.position.set(2.45, 2.18, -8.2)
  const bpBase = new THREE.Mesh(
    createRoundedSolid(2.1, 2.1, 0.34, 0.2, 0.02),
    cache.marbleMat,
  )
  bellPavilion.add(bpBase)
  for (const [cx, cz] of [
    [-0.72, -0.72],
    [0.72, -0.72],
    [-0.72, 0.72],
    [0.72, 0.72],
  ]) {
    const col = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.075, 1.55, 6), cache.vermilionMat)
    col.position.set(cx, 1.05, cz)
    bellPavilion.add(col)
  }
  // 吉祥青铜大钟
  const bronzeBell = new THREE.Mesh(
    new THREE.CylinderGeometry(0.24, 0.42, 0.72, 10),
    cache.leifengBronzeMat,
  )
  bronzeBell.position.y = 1.15
  bellPavilion.add(bronzeBell)
  const bpRoof = new THREE.Mesh(
    createCurvedEaveRoofGeometry(0.16, 1.55, 0.68, 4, 0.14),
    cache.huangheGoldRoofMat,
  )
  bpRoof.position.y = 1.82
  bpRoof.rotation.y = Math.PI * 0.25
  bellPavilion.add(bpRoof)
  // 网红红墙黄瓦背景段
  const redWall = new THREE.Mesh(new THREE.BoxGeometry(2.8, 1.28, 0.22), cache.vermilionMat)
  redWall.position.set(-0.2, 0.64, -1.32)
  bellPavilion.add(redWall)
  const redWallCap = new THREE.Mesh(new THREE.BoxGeometry(2.96, 0.16, 0.34), cache.huangheGoldRoofMat)
  redWallCap.position.set(-0.2, 1.32, -1.32)
  bellPavilion.add(redWallCap)
  enableShadows(bellPavilion, true, true)
  group.add(bellPavilion)

  // 黄鹤楼暖金泛光点光源
  const towerLight = new THREE.PointLight('#ffd27d', 2.4, 24, 1.5)
  towerLight.position.set(-2.2, 8.2, -6.5)
  group.add(towerLight)

  // --------------------------------------------------------------------------
  // 2b. 东侧珞珈山：「国立武汉大学」牌坊 + 孔雀绿瓦「老斋舍樱顶」+ 浪漫樱花大道与飘落花瓣！
  // --------------------------------------------------------------------------
  const whuCampus = new THREE.Group()
  group.add(whuCampus)

  // 标志性四柱三门冲天式「国立武汉大学」汉白玉琉璃牌坊（立于珞珈坡前沿，视野完全无遮挡！）
  const whuArch = new THREE.Group()
  whuArch.position.set(9.4, 2.55, -7.8)
  whuArch.rotation.y = -0.18
  whuCampus.add(whuArch)

  const archBase = new THREE.Mesh(
    createRoundedSolid(4.8, 1.1, 0.28, 0.12, 0.02),
    cache.marbleMat,
  )
  whuArch.add(archBase)
  const archPillarXs = [-1.92, -0.78, 0.78, 1.92]
  for (let p = 0; p < archPillarXs.length; p += 1) {
    const px = archPillarXs[p]
    const isInner = p === 1 || p === 2
    const h = isInner ? 2.85 : 2.25
    const pillar = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.14, h, 8),
      cache.marbleMat,
    )
    pillar.position.set(px, 0.25 + h * 0.5, 0)
    whuArch.add(pillar)
    // 柱头抱鼓石
    const drum = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.36, 0.42), cache.marbleMat)
    drum.position.set(px, 0.36, 0)
    whuArch.add(drum)
    // 冲天云龙顶柱冠
    const finial = new THREE.Mesh(new THREE.SphereGeometry(0.14, 8, 6), cache.whuPeacockTileMat)
    finial.position.set(px, 0.28 + h + 0.1, 0)
    whuArch.add(finial)
  }
  // 三门横额与孔雀蓝琉璃瓦顶
  const mainBeam = new THREE.Mesh(new THREE.BoxGeometry(1.72, 0.24, 0.22), cache.marbleMat)
  mainBeam.position.set(0, 2.38, 0)
  whuArch.add(mainBeam)
  const mainSign = new THREE.Mesh(new THREE.BoxGeometry(1.66, 0.52, 0.14), cache.wuhanUniArchMat)
  mainSign.position.set(0, 2.74, 0.04)
  whuArch.add(mainSign)
  const mainArchRoof = new THREE.Mesh(
    createCurvedEaveRoofGeometry(0.32, 1.48, 0.44, 4, 0.12),
    cache.whuPeacockTileMat,
  )
  mainArchRoof.position.set(0, 3.04, 0)
  mainArchRoof.rotation.y = Math.PI * 0.25
  mainArchRoof.scale.set(1.22, 1.0, 0.56)
  whuArch.add(mainArchRoof)

  for (const side of [-1, 1]) {
    const sx = side * 1.35
    const sideBeam = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.2, 0.2), cache.marbleMat)
    sideBeam.position.set(sx, 2.02, 0)
    whuArch.add(sideBeam)
    const sideRoof = new THREE.Mesh(
      createCurvedEaveRoofGeometry(0.22, 0.94, 0.34, 4, 0.1),
      cache.whuPeacockTileMat,
    )
    sideRoof.position.set(sx, 2.24, 0)
    sideRoof.rotation.y = Math.PI * 0.25
    sideRoof.scale.set(1.12, 1.0, 0.56)
    whuArch.add(sideRoof)
  }

  // 武大「老斋舍 / 樱顶城堡」经典孔雀绿歇山瓦顶建筑（矗立牌坊后方山顶！）
  const cherryDorm = new THREE.Group()
  cherryDorm.position.set(10.0, 2.95, -11.4)
  cherryDorm.rotation.y = -0.16
  whuCampus.add(cherryDorm)

  const dormPlinth = new THREE.Mesh(
    createRoundedSolid(5.4, 2.9, 0.55, 0.16, 0.02),
    cache.wuhanStoneMat,
  )
  cherryDorm.add(dormPlinth)
  const dormBody = new THREE.Mesh(
    createRoundedSolid(4.8, 2.3, 2.15, 0.12, 0.02),
    cache.whuWallStoneMat,
  )
  dormBody.position.y = 0.52
  cherryDorm.add(dormBody)
  // 樱顶两层拱券暖光窗排
  for (let row = 0; row < 2; row += 1) {
    for (let col = -2; col <= 2; col += 1) {
      const win = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.58, 0.08), lanternMat)
      win.position.set(col * 0.86, 1.18 + row * 0.88, 1.16)
      cherryDorm.add(win)
    }
  }
  // 标志性大面积孔雀蓝绿歇山重檐瓦顶
  const dormRoofMain = new THREE.Mesh(
    createCurvedEaveRoofGeometry(0.7, 3.6, 1.18, 4, 0.18),
    cache.whuPeacockTileMat,
  )
  dormRoofMain.position.y = 2.66
  dormRoofMain.rotation.y = Math.PI * 0.25
  dormRoofMain.scale.set(1.16, 1.0, 0.68)
  cherryDorm.add(dormRoofMain)
  // 屋脊正中琉璃小亭阁
  const dormCupola = new THREE.Mesh(new THREE.BoxGeometry(1.36, 0.72, 1.04), cache.whuWallStoneMat)
  dormCupola.position.y = 3.55
  cherryDorm.add(dormCupola)
  const dormCupolaWin = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.34, 1.08), lanternMat)
  dormCupolaWin.position.y = 3.58
  cherryDorm.add(dormCupolaWin)
  const dormCupolaRoof = new THREE.Mesh(
    createCurvedEaveRoofGeometry(0.14, 1.28, 0.56, 4, 0.14),
    cache.whuPeacockTileMat,
  )
  dormCupolaRoof.position.y = 3.92
  dormCupolaRoof.rotation.y = Math.PI * 0.25
  cherryDorm.add(dormCupolaRoof)

  enableShadows(whuCampus, true, true)

  // 7 株浪漫粉白「武大樱花大道」樱花树（环绕牌坊、老斋舍与东坡，层次如粉云！）
  const cherryTreeCoords: Array<[number, number, number, number, number]> = [
    [6.1, 2.35, -8.4, 1.3, 1.08],
    [12.7, 2.45, -8.2, 2.7, 1.12],
    [7.0, 2.85, -10.8, 4.1, 1.04],
    [13.4, 2.8, -10.9, 5.5, 1.06],
    [8.2, 1.55, -6.4, 6.9, 0.92],
    [11.4, 1.48, -6.2, 8.3, 0.95],
    [5.1, 1.38, -6.6, 9.6, 0.88],
  ]
  for (const [cx, cy, cz, seed, sc] of cherryTreeCoords) {
    const cTree = buildCherryBlossomTree(cache, seed, swayNodes, sc)
    cTree.position.set(cx, cy, cz)
    enableShadows(cTree, true, true)
    group.add(cTree)
  }

  // 36 片零 GC 飘落樱花瓣粒子（在武大樱花大道上空轻盈飘舞！）
  for (let i = 0; i < 36; i += 1) {
    const petal = new THREE.Mesh(cache.cherryPetalGeo, cache.cherryPetalMat)
    petal.castShadow = false
    petal.receiveShadow = false
    group.add(petal)
    cherryPetals.push({
      mesh: petal,
      baseX: 5.8 + seededUnit(i * 5.7) * 8.2,
      baseY: 6.4 + seededUnit(i * 3.1) * 2.4,
      baseZ: -12.4 + seededUnit(i * 7.9) * 6.8,
      phase: seededUnit(i * 11.3),
      speed: 0.14 + seededUnit(i * 13.7) * 0.1,
      driftX: -0.9 - seededUnit(i * 4.3) * 0.9,
      driftZ: 0.55 + seededUnit(i * 6.1) * 0.75,
    })
  }

  // --------------------------------------------------------------------------
  // 3. 前景左翼 · 汉口江滩半岛：「江汉关」百年欧式钟楼 + 民国「知音号」发光游轮！
  //    （左右分翼布局，正中央 x = -6.0 .. +6.0 彻底留空为宽阔长江主航道！）
  // --------------------------------------------------------------------------
  const hankouBank = new THREE.Group()
  group.add(hankouBank)

  const hkSub = new THREE.Mesh(
    createRoundedSolid(8.4, 5.8, 2.32, 2.45, 0.08),
    cache.wetBluestoneMat,
  )
  hkSub.position.set(-10.5, -1.96, 7.8)
  hankouBank.add(hkSub)

  const hkPromenade = new THREE.Mesh(
    createRoundedSolid(7.8, 5.2, 0.38, 2.1, 0.05),
    cache.graniteMat,
  )
  hkPromenade.position.set(-10.5, 0.36, 7.8)
  hankouBank.add(hkPromenade)

  const hkLawn = new THREE.Mesh(
    createRoundedSolid(6.6, 3.8, 0.24, 1.65, 0.05),
    cache.snakeHillGrassMat,
  )
  hkLawn.position.set(-10.7, 0.64, 8.2)
  hankouBank.add(hkLawn)

  // 汉口江滩有机自然岸礁、卵石浅滩与江畔芦苇
  addOrganicShoreTrim(
    hankouBank,
    [
      [-14.6, 0.12, 7.8, 2.1, 0.85, 2.4],
      [-13.4, 0.05, 5.4, 2.2, 0.72, 1.5],
      [-6.5, 0.06, 8.6, 1.8, 0.72, 1.9],
      [-10.8, 0.02, 10.7, 2.8, 0.68, 1.3],
      [-13.8, 0.04, 10.1, 1.9, 0.66, 1.5],
    ],
    [
      [-14.0, 0.16, 6.1],
      [-6.8, 0.16, 9.8],
      [-12.2, 0.14, 10.5],
    ],
  )

  // 汉口江滩临水码头石阶（面向江心知音号）
  for (let s = 0; s < 3; s += 1) {
    const step = new THREE.Mesh(
      createRoundedSolid(2.4, 0.38, 0.18, 0.03, 0.01),
      cache.bluestoneMat,
    )
    step.position.set(-8.2, 0.58 - s * 0.18, 5.0 - s * 0.28)
    hankouBank.add(step)
  }

  // 🕰️ 百年地标「江汉关大楼」欧式花岗岩钟楼（含四面发光圆钟与转动指针！）
  const jianghanguan = new THREE.Group()
  jianghanguan.position.set(-10.6, 0.86, 7.9)
  jianghanguan.rotation.y = 0.28
  hankouBank.add(jianghanguan)

  // 欧式三层主楼主体与柱廊
  const jhgBase = new THREE.Mesh(
    createRoundedSolid(4.2, 2.5, 0.34, 0.08, 0.02),
    cache.wuhanStoneMat,
  )
  jianghanguan.add(jhgBase)
  const jhgMain = new THREE.Mesh(
    createRoundedSolid(3.9, 2.2, 1.95, 0.08, 0.02),
    cache.jianghanguanStoneMat,
  )
  jhgMain.position.y = 0.32
  jianghanguan.add(jhgMain)
  // 古典山花门廊立柱
  for (const cx of [-1.45, -0.82, 0.82, 1.45]) {
    const col = new THREE.Mesh(
      new THREE.CylinderGeometry(0.085, 0.1, 1.85, 8),
      cache.marbleMat,
    )
    col.position.set(cx, 1.24, 1.12)
    jianghanguan.add(col)
  }
  // 欧式暖光拱窗排
  for (let row = 0; row < 2; row += 1) {
    for (let cx = -1.35; cx <= 1.36; cx += 0.675) {
      const win = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.48, 0.08), lanternMat)
      win.position.set(cx, 0.88 + row * 0.82, 1.1)
      jianghanguan.add(win)
    }
  }
  // 顶部檐口线脚
  const jhgCornice = new THREE.Mesh(
    new THREE.BoxGeometry(4.15, 0.16, 2.42),
    cache.marbleMat,
  )
  jhgCornice.position.y = 2.34
  jianghanguan.add(jhgCornice)

  // 中央高耸方形钟塔（四面发光大圆钟 + 实时转动指针 + 氧化绿铜穹顶！）
  const clockTowerShaft = new THREE.Mesh(
    new THREE.BoxGeometry(1.48, 2.45, 1.48),
    cache.jianghanguanStoneMat,
  )
  clockTowerShaft.position.y = 3.56
  jianghanguan.add(clockTowerShaft)
  const clockTowerTrim = new THREE.Mesh(
    new THREE.BoxGeometry(1.66, 0.16, 1.66),
    cache.marbleMat,
  )
  clockTowerTrim.position.y = 4.82
  jianghanguan.add(clockTowerTrim)

  const clockFaceGeo = new THREE.CircleGeometry(0.54, 18)
  const clockFrameGeo = new THREE.TorusGeometry(0.55, 0.055, 8, 20)
  const clockDirs: Array<[number, number, number, number]> = [
    [0, 3.85, 0.76, 0],
    [0, 3.85, -0.76, Math.PI],
    [0.76, 3.85, 0, Math.PI * 0.5],
    [-0.76, 3.85, 0, -Math.PI * 0.5],
  ]
  for (const [fx, fy, fz, rotY] of clockDirs) {
    const faceGroup = new THREE.Group()
    faceGroup.position.set(fx, fy, fz)
    faceGroup.rotation.y = rotY
    const face = new THREE.Mesh(clockFaceGeo, cache.jianghanguanClockMat)
    faceGroup.add(face)
    const bezel = new THREE.Mesh(clockFrameGeo, cache.goldTrimMat)
    bezel.position.z = 0.01
    faceGroup.add(bezel)

    // 分针 & 时针（随时间缓缓旋转）
    const minPivot = new THREE.Group()
    minPivot.position.z = 0.03
    const minHand = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.38, 0.02), cache.darkTimberMat)
    minHand.position.y = 0.16
    minPivot.add(minHand)
    faceGroup.add(minPivot)
    clockHandMinutePivots.push(minPivot)

    const hrPivot = new THREE.Group()
    hrPivot.position.z = 0.025
    const hrHand = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.25, 0.02), cache.darkTimberMat)
    hrHand.position.y = 0.1
    hrPivot.add(hrHand)
    faceGroup.add(hrPivot)
    clockHandHourPivots.push(hrPivot)

    jianghanguan.add(faceGroup)
  }

  // 钟楼顶部八角望亭 + 标志性绿铜圆穹顶 + 避雷塔尖
  const cupolaCols = new THREE.Mesh(
    new THREE.CylinderGeometry(0.58, 0.64, 0.65, 8),
    lanternMat,
  )
  cupolaCols.position.y = 5.2
  jianghanguan.add(cupolaCols)
  const copperDome = new THREE.Mesh(
    new THREE.SphereGeometry(0.68, 14, 10, 0, TAU, 0, Math.PI * 0.55),
    cache.copperDomeMat,
  )
  copperDome.position.y = 5.5
  jianghanguan.add(copperDome)
  const jhgSpire = new THREE.Mesh(
    new THREE.CylinderGeometry(0.025, 0.06, 0.92, 6),
    cache.goldTrimMat,
  )
  jhgSpire.position.y = 6.52
  jianghanguan.add(jhgSpire)

  enableShadows(hankouBank, true, true)

  // 🚢 民国风情「知音号」三层复古发光游轮（停泊在汉口江滩码头外侧，随江波轻缓摇曳！）
  const zhiyinShip = new THREE.Group()
  zhiyinShip.position.set(-7.1, 0.06, 3.45)
  zhiyinShip.rotation.y = 0.22
  group.add(zhiyinShip)

  const shipHullLow = new THREE.Mesh(
    createRoundedSolid(3.9, 1.15, 0.42, 0.42, 0.02),
    cache.bridgeSteelMat,
  )
  shipHullLow.position.y = -0.14
  zhiyinShip.add(shipHullLow)
  const shipRedStripe = new THREE.Mesh(
    createRoundedSolid(3.75, 1.18, 0.09, 0.4, 0.01),
    cache.vermilionMat,
  )
  shipRedStripe.position.y = 0.26
  zhiyinShip.add(shipRedStripe)
  // 两层民国乳白船舱与暖金走廊窗灯
  const deck1 = new THREE.Mesh(
    createRoundedSolid(3.2, 0.98, 0.52, 0.22, 0.02),
    cache.zhiyinHullMat,
  )
  deck1.position.y = 0.34
  zhiyinShip.add(deck1)
  const deck1Win = new THREE.Mesh(new THREE.BoxGeometry(2.75, 0.22, 1.02), lanternMat)
  deck1Win.position.y = 0.62
  zhiyinShip.add(deck1Win)

  const deck2 = new THREE.Mesh(
    createRoundedSolid(2.55, 0.86, 0.46, 0.18, 0.02),
    cache.zhiyinHullMat,
  )
  deck2.position.y = 0.88
  zhiyinShip.add(deck2)
  const deck2Win = new THREE.Mesh(new THREE.BoxGeometry(2.15, 0.2, 0.9), lanternMat)
  deck2Win.position.y = 1.12
  zhiyinShip.add(deck2Win)

  // 复古双烟囱（黑顶红环）
  for (const fx of [-0.46, 0.34]) {
    const funnel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.14, 0.68, 8),
      cache.vermilionMat,
    )
    funnel.position.set(fx, 1.62, 0)
    zhiyinShip.add(funnel)
    const funnelCap = new THREE.Mesh(
      new THREE.CylinderGeometry(0.115, 0.115, 0.18, 8),
      cache.darkTimberMat,
    )
    funnelCap.position.set(fx, 1.98, 0)
    zhiyinShip.add(funnelCap)
  }
  // 船顶清晰发光「知音号」复古船招
  const zhiyinBoard = new THREE.Mesh(
    new THREE.BoxGeometry(1.42, 0.44, 0.08),
    cache.zhiyinSignMat,
  )
  zhiyinBoard.position.set(0.05, 1.62, 0.48)
  zhiyinShip.add(zhiyinBoard)
  enableShadows(zhiyinShip, true, true)

  // --------------------------------------------------------------------------
  // 4. 前景右翼 · 汉阳江滩公园：「晴川阁」+ 「户部巷」牌坊 + 「武汉热干面」+ 「江城码头」霓虹牌！
  //    （完全位于大桥前景无遮挡开阔岸线，热干面与小 Biu 一眼看清！）
  // --------------------------------------------------------------------------
  const hanyangBank = new THREE.Group()
  group.add(hanyangBank)

  const hySub = new THREE.Mesh(
    createRoundedSolid(9.4, 6.2, 2.34, 2.55, 0.08),
    cache.wetBluestoneMat,
  )
  hySub.position.set(10.8, -1.96, 8.0)
  hanyangBank.add(hySub)

  const hyPromenade = new THREE.Mesh(
    createRoundedSolid(8.8, 5.6, 0.38, 2.25, 0.05),
    cache.graniteMat,
  )
  hyPromenade.position.set(10.8, 0.38, 8.0)
  hanyangBank.add(hyPromenade)

  const hyLawn = new THREE.Mesh(
    createRoundedSolid(6.4, 3.8, 0.24, 1.65, 0.05),
    cache.snakeHillGrassMat,
  )
  hyLawn.position.set(12.0, 0.64, 8.5)
  hanyangBank.add(hyLawn)

  // 汉阳晴川阁禹稷矶头自然岩崖、卵石滩与临水芦苇（呼应“晴川历历汉阳树”）
  addOrganicShoreTrim(
    hanyangBank,
    [
      [15.4, 0.16, 8.2, 2.3, 0.96, 2.6],
      [14.2, 0.1, 10.8, 2.4, 0.78, 1.7],
      [10.2, 0.04, 11.1, 2.9, 0.66, 1.3],
      [6.2, 0.06, 9.4, 1.8, 0.68, 1.7],
      [13.8, 0.12, 5.6, 2.1, 0.76, 1.5],
    ],
    [
      [14.8, 0.18, 6.6],
      [12.6, 0.16, 10.8],
      [6.4, 0.15, 7.6],
      [8.6, 0.14, 10.9],
    ],
  )

  // 汉阳江滩亲水石阶（面朝江豚跃水湾）
  for (let s = 0; s < 3; s += 1) {
    const step = new THREE.Mesh(
      createRoundedSolid(2.4, 0.36, 0.18, 0.03, 0.01),
      cache.bluestoneMat,
    )
    step.position.set(7.6, 0.56 - s * 0.18, 5.2 - s * 0.28)
    hanyangBank.add(step)
  }

  // 🏯 临江名阁「晴川阁」（"晴川历历汉阳树"，与对岸黄鹤楼隔江相望！）
  const qingchuan = new THREE.Group()
  qingchuan.position.set(12.7, 0.88, 8.6)
  qingchuan.rotation.y = -0.34
  hanyangBank.add(qingchuan)

  // 临江禹稷高台石基
  const qcStoneBase = new THREE.Mesh(
    createRoundedSolid(3.4, 2.8, 0.72, 0.28, 0.03),
    cache.wuhanStoneMat,
  )
  qingchuan.add(qcStoneBase)
  const qcHall = new THREE.Mesh(
    createRoundedSolid(2.6, 2.0, 1.38, 0.12, 0.02),
    cache.vermilionMat,
  )
  qcHall.position.y = 0.7
  qingchuan.add(qcHall)
  const qcWin1 = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.56, 2.06), lanternMat)
  qcWin1.position.y = 1.4
  qingchuan.add(qcWin1)
  // 下层黛青重檐
  const qcRoof1 = new THREE.Mesh(
    createCurvedEaveRoofGeometry(0.64, 2.36, 0.64, 4, 0.16),
    cache.slateRoofMat,
  )
  qcRoof1.position.y = 2.08
  qcRoof1.rotation.y = Math.PI * 0.25
  qcRoof1.scale.set(1.12, 1.0, 0.88)
  qingchuan.add(qcRoof1)
  // 二层阁身与顶檐
  const qcUpper = new THREE.Mesh(
    createRoundedSolid(1.86, 1.46, 0.96, 0.1, 0.02),
    cache.vermilionMat,
  )
  qcUpper.position.y = 2.66
  qingchuan.add(qcUpper)
  const qcWin2 = new THREE.Mesh(new THREE.BoxGeometry(1.42, 0.42, 1.52), lanternMat)
  qcWin2.position.y = 3.16
  qingchuan.add(qcWin2)
  const qcRoof2 = new THREE.Mesh(
    createCurvedEaveRoofGeometry(0.14, 1.92, 0.78, 4, 0.16),
    cache.slateRoofMat,
  )
  qcRoof2.position.y = 3.62
  qcRoof2.rotation.y = Math.PI * 0.25
  qcRoof2.scale.set(1.12, 1.0, 0.88)
  qingchuan.add(qcRoof2)
  // 正面清晰「晴川阁」匾额
  const qcPlaque = new THREE.Mesh(
    new THREE.BoxGeometry(1.06, 0.42, 0.08),
    cache.qingchuanPlaqueMat,
  )
  qcPlaque.position.set(0, 2.52, 1.08)
  qingchuan.add(qcPlaque)

  // 🍜 户部巷过早广场：「户部巷」小牌坊 + 「武汉热干面」小推车 + 过早圆桌红板凳（前景无遮挡！）
  const hubuxiangArch = new THREE.Group()
  hubuxiangArch.position.set(9.1, 0.76, 6.2)
  hubuxiangArch.rotation.y = -0.22
  for (const px of [-0.95, 0.95]) {
    const col = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.08, 2.25, 7), cache.vermilionMat)
    col.position.set(px, 1.12, 0)
    hubuxiangArch.add(col)
  }
  const hxBoard = new THREE.Mesh(new THREE.BoxGeometry(1.86, 0.56, 0.12), cache.hubuxiangArchMat)
  hxBoard.position.set(0, 2.02, 0)
  hubuxiangArch.add(hxBoard)
  const hxRoof = new THREE.Mesh(
    createCurvedEaveRoofGeometry(0.24, 1.48, 0.36, 4, 0.1),
    cache.huangheGoldRoofMat,
  )
  hxRoof.position.set(0, 2.34, 0)
  hxRoof.rotation.y = Math.PI * 0.25
  hxRoof.scale.set(1.25, 1.0, 0.48)
  hubuxiangArch.add(hxRoof)
  hanyangBank.add(hubuxiangArch)

  const noodleCart = new THREE.Group()
  noodleCart.position.set(9.2, 0.76, 7.95)
  noodleCart.rotation.y = -0.22
  group.add(noodleCart)

  const cartBody = new THREE.Mesh(
    createRoundedSolid(1.95, 1.08, 0.82, 0.06, 0.015),
    cache.vermilionMat,
  )
  cartBody.position.y = 0.28
  noodleCart.add(cartBody)
  const cartCounter = new THREE.Mesh(
    createRoundedSolid(2.1, 1.18, 0.09, 0.04, 0.01),
    cache.marbleMat,
  )
  cartCounter.position.y = 1.1
  noodleCart.add(cartCounter)
  for (const wx of [-0.68, 0.68]) {
    const wheel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.28, 0.28, 0.08, 12),
      cache.darkTimberMat,
    )
    wheel.rotation.x = Math.PI * 0.5
    wheel.position.set(wx, 0.28, 0.56)
    noodleCart.add(wheel)
  }
  for (const px of [-0.9, 0.9]) {
    for (const pz of [-0.48, 0.48]) {
      const pole = new THREE.Mesh(
        new THREE.CylinderGeometry(0.032, 0.036, 1.28, 6),
        cache.railSteelMat,
      )
      pole.position.set(px, 1.76, pz)
      noodleCart.add(pole)
    }
  }
  for (let st = 0; st < 7; st += 1) {
    const stripe = new THREE.Mesh(
      new THREE.BoxGeometry(0.32, 0.08, 1.48),
      st % 2 === 0 ? cache.awningRedMat : cache.awningWhiteMat,
    )
    stripe.position.set(-0.96 + st * 0.32, 2.46, 0)
    stripe.rotation.x = 0.14
    noodleCart.add(stripe)
  }
  const noodleSign = new THREE.Mesh(
    new THREE.BoxGeometry(1.96, 0.58, 0.08),
    cache.reganmianSignMat,
  )
  noodleSign.position.set(0, 2.18, 0.58)
  noodleCart.add(noodleSign)
  const boilerPot = new THREE.Mesh(
    new THREE.CylinderGeometry(0.3, 0.26, 0.28, 12),
    cache.railSteelMat,
  )
  boilerPot.position.set(-0.38, 1.3, 0)
  noodleCart.add(boilerPot)
  for (let b = 0; b < 2; b += 1) {
    const bowl = new THREE.Mesh(
      new THREE.CylinderGeometry(0.14, 0.09, 0.1, 10),
      cache.awningWhiteMat,
    )
    bowl.position.set(0.35 + b * 0.34, 1.24, 0.14)
    noodleCart.add(bowl)
  }
  // 武汉过早灵魂：小木圆桌 + 经典红塑料矮凳 + 热干面碗！
  const diningTable = new THREE.Group()
  diningTable.position.set(0.25, 0, 1.35)
  const tblTop = new THREE.Mesh(new THREE.CylinderGeometry(0.46, 0.46, 0.06, 12), cache.darkTimberMat)
  tblTop.position.y = 0.54
  diningTable.add(tblTop)
  const tblLeg = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.12, 0.52, 8), cache.darkTimberMat)
  tblLeg.position.y = 0.26
  diningTable.add(tblLeg)
  const tblBowl = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.08, 0.1, 10), cache.awningWhiteMat)
  tblBowl.position.set(0.08, 0.62, 0.04)
  diningTable.add(tblBowl)
  for (const [sx, sz] of [
    [-0.58, 0.12],
    [0.58, -0.06],
  ]) {
    const stool = new THREE.Mesh(
      new THREE.CylinderGeometry(0.16, 0.2, 0.34, 8),
      cache.awningRedMat,
    )
    stool.position.set(sx, 0.17, sz)
    diningTable.add(stool)
  }
  noodleCart.add(diningTable)
  enableShadows(noodleCart, true, true)

  // 6 团升腾的热干面热气（跟随新推车坐标，零分配循环）
  for (let i = 0; i < 6; i += 1) {
    const puff = new THREE.Mesh(cache.steamSphereGeo, cache.steamMat)
    puff.castShadow = false
    group.add(puff)
    steamPuffs.push({
      mesh: puff,
      baseX: 8.85 + (i % 2) * 0.16,
      baseY: 2.26,
      baseZ: 7.95 + (i % 3) * 0.08,
      phase: i / 6,
      driftX: -0.22 - (i % 3) * 0.07,
      driftZ: 0.12,
    })
  }

  // 🌃 赛博「江城码头」霓虹光牌（移至前景无遮挡江滩前沿！）
  const neonPier = new THREE.Group()
  neonPier.position.set(7.05, 0.76, 9.25)
  neonPier.rotation.y = -0.34
  group.add(neonPier)
  for (const px of [-1.28, 1.28]) {
    const post = new THREE.Mesh(
      new THREE.CylinderGeometry(0.07, 0.09, 2.7, 8),
      cache.bridgeSteelMat,
    )
    post.position.set(px, 1.35, 0)
    neonPier.add(post)
    const tube = new THREE.Mesh(
      new THREE.CylinderGeometry(0.03, 0.03, 2.15, 6),
      px < 0 ? cache.neonCyanMat : cache.neonCoralMat,
    )
    tube.position.set(px, 1.38, 0.1)
    neonPier.add(tube)
    twinkleNodes.push({
      mesh: tube,
      baseScale: 1.0,
      amp: 0.12,
      speed: 3.1 + (px < 0 ? 0 : 0.7),
      phase: px < 0 ? 0.2 : 1.8,
    })
  }
  const neonBoard = new THREE.Mesh(
    new THREE.BoxGeometry(2.48, 1.12, 0.15),
    cache.wuhanNeonSignMat,
  )
  neonBoard.position.set(0, 2.14, 0)
  neonPier.add(neonBoard)
  const neonTopBar = new THREE.Mesh(
    new THREE.BoxGeometry(2.68, 0.08, 0.2),
    cache.neonCyanMat,
  )
  neonTopBar.position.set(0, 2.75, 0)
  neonPier.add(neonTopBar)
  enableShadows(neonPier, true, true)

  // 汉口与汉阳江滩暖光滨江灯柱（精致低矮，点缀左右岸线）
  const shoreLamps: Array<[number, number, number]> = [
    [-13.4, 0.74, 6.2],
    [-8.0, 0.74, 9.6],
    [-12.6, 0.74, 9.8],
    [7.2, 0.76, 6.4],
    [10.8, 0.76, 10.3],
    [14.2, 0.76, 6.5],
  ]
  for (const [lx, ly, lz] of shoreLamps) {
    const pole = new THREE.Mesh(
      new THREE.CylinderGeometry(0.042, 0.055, 1.45, 6),
      cache.bridgeSteelMat,
    )
    pole.position.set(lx, ly + 0.72, lz)
    hanyangBank.add(pole)
    const lampHead = new THREE.Mesh(new THREE.SphereGeometry(0.1, 8, 6), lanternMat)
    lampHead.position.set(lx, ly + 1.48, lz)
    hanyangBank.add(lampHead)
  }
  enableShadows(hanyangBank, true, true)

  // 柔美三色秋金法国梧桐林（环绕蛇山、汉口与汉阳江滩，避开核心地标视廊）
  const sycamoreCoords: Array<[number, number, number, number, number]> = [
    [-11.6, 0.88, -6.2, 1.2, 1.08],
    [-7.4, 1.85, -9.2, 2.6, 1.04],
    [3.8, 0.88, -5.6, 3.8, 1.02],
    [-13.2, 1.45, -10.5, 6.4, 1.02],
    [-13.2, 0.82, 8.6, 9.2, 0.96],
    [-7.6, 0.82, 9.4, 10.1, 0.9],
    [14.2, 0.85, 9.8, 10.6, 0.98],
  ]
  for (const [tx, ty, tz, seed, sc] of sycamoreCoords) {
    const tree = buildSycamoreTree(cache, seed, swayNodes, sc)
    tree.position.set(tx, ty, tz)
    enableShadows(tree, true, true)
    group.add(tree)
  }

  // --------------------------------------------------------------------------
  // 5. 宏伟「武汉长江大桥」双层公铁钢架桥 + 绿琉璃桥头堡 + 下层绿皮小火车 + 上层双层观光巴士
  // --------------------------------------------------------------------------
  const pSouth = new THREE.Vector3(-13.6, 0, -4.2)
  const pNorth = new THREE.Vector3(12.4, 0, 5.4)
  const bridgeDx = pNorth.x - pSouth.x
  const bridgeDz = pNorth.z - pSouth.z
  const totalBridgeLen = Math.hypot(bridgeDx, bridgeDz) // ~27.7m
  const bridgeRotY = -Math.atan2(bridgeDz, bridgeDx)

  const bridge = new THREE.Group()
  bridge.position.set((pSouth.x + pNorth.x) * 0.5, 0, (pSouth.z + pNorth.z) * 0.5)
  bridge.rotation.y = bridgeRotY
  group.add(bridge)

  const lowerDeckY = 2.82
  const upperDeckY = 4.42
  const deckW = 2.04
  const mainSpanHalf = 11.4 // 两座经典绿琉璃桥头堡稳落南北双岸，连同斜坡引桥无缝入岸

  // 5a. 3 座深入长江的典雅苏式拱门桥墩（精准错开前景微笑江豚跃水湾，零穿模）
  const pierXs = [-6.8, 0.0, 6.8]
  for (const px of pierXs) {
    const pierGroup = new THREE.Group()
    pierGroup.position.set(px, 0, 0)

    const cutwater = new THREE.Mesh(
      new THREE.CylinderGeometry(0.7, 0.86, 3.0, 6),
      cache.wetBluestoneMat,
    )
    cutwater.scale.set(0.68, 1.0, 0.96)
    cutwater.position.y = -0.82
    pierGroup.add(cutwater)

    for (const sz of [-0.62, 0.62]) {
      const pierCol = new THREE.Mesh(
        createRoundedSolid(0.92, 0.72, 2.42, 0.08, 0.02),
        cache.bridgeTowerMat,
      )
      pierCol.position.set(0, 0.42, sz)
      pierGroup.add(pierCol)
    }
    const pierCap = new THREE.Mesh(
      createRoundedSolid(1.24, 2.38, 0.34, 0.08, 0.02),
      cache.wuhanStoneMat,
    )
    pierCap.position.y = lowerDeckY - 0.34
    pierGroup.add(pierCap)
    bridge.add(pierGroup)
  }

  // 5b. 南北两岸 2 座真实风格「翡翠绿琉璃顶」苏中合璧桥头堡 + 顺岸石拱引桥
  for (const dir of [-1, 1]) {
    const tx = dir * mainSpanHalf
    const bt = new THREE.Group()
    bt.position.set(tx, 0, 0)

    // 稳重花岗岩基座台与桥头堡双塔（中空留出绿皮火车通行门洞）
    for (const sz of [-1.25, 1.25]) {
      const plinth = new THREE.Mesh(
        createRoundedSolid(1.78, 1.24, 2.2, 0.08, 0.02),
        cache.wuhanStoneMat,
      )
      plinth.position.set(0, -1.65, sz)
      bt.add(plinth)

      const twinTower = new THREE.Mesh(
        createRoundedSolid(1.44, 0.94, 7.2, 0.08, 0.02),
        cache.bridgeTowerMat,
      )
      twinTower.position.set(0, 0.15, sz)
      bt.add(twinTower)

      const towerWin = new THREE.Mesh(
        new THREE.BoxGeometry(0.36, 2.1, 0.98),
        lanternMat,
      )
      towerWin.position.set(0, 4.6, sz)
      bt.add(towerWin)

      // 真实武汉长江大桥桥头堡标志性翡翠绿琉璃四角攒尖亭顶
      const pavRoof = new THREE.Mesh(
        createCurvedEaveRoofGeometry(0.14, 1.06, 0.62, 4, 0.12),
        cache.bridgeGreenRoofMat,
      )
      pavRoof.position.set(0, 7.34, sz)
      pavRoof.rotation.y = Math.PI * 0.25
      bt.add(pavRoof)
    }

    const lintel = new THREE.Mesh(
      createRoundedSolid(1.38, 3.28, 0.56, 0.06, 0.02),
      cache.bridgeTowerMat,
    )
    lintel.position.set(0, upperDeckY + 1.55, 0)
    bt.add(lintel)

    // 顺岸石墩引桥（消除桥面两端突兀悬空截断感）
    const approachPier = new THREE.Mesh(
      createRoundedSolid(2.5, 2.2, lowerDeckY + 1.2, 0.12, 0.02),
      cache.wuhanStoneMat,
    )
    approachPier.position.set(dir * 1.9, -1.2, 0)
    bt.add(approachPier)

    bridge.add(bt)
  }

  // 5c. 下层铁路桥面 + 钢轨 + 上层公路桥面 + 一排暖黄路灯
  const lowerDeck = new THREE.Mesh(
    new THREE.BoxGeometry(totalBridgeLen, 0.18, deckW - 0.12),
    cache.bridgeSteelMat,
  )
  lowerDeck.position.set(0, lowerDeckY, 0)
  bridge.add(lowerDeck)

  // 双根亮钢铁路铁轨
  for (const rz of [-0.3, 0.3]) {
    const rail = new THREE.Mesh(
      new THREE.BoxGeometry(totalBridgeLen - 0.4, 0.06, 0.055),
      cache.railSteelMat,
    )
    rail.position.set(0, lowerDeckY + 0.12, rz)
    bridge.add(rail)
  }

  const upperDeck = new THREE.Mesh(
    new THREE.BoxGeometry(totalBridgeLen, 0.18, deckW + 0.28),
    cache.bridgeDeckRoadMat,
  )
  upperDeck.position.set(0, upperDeckY, 0)
  bridge.add(upperDeck)

  // 上层公路护栏与 14 盏暖金桥面路灯
  for (const side of [-1, 1]) {
    const curb = new THREE.Mesh(
      new THREE.BoxGeometry(totalBridgeLen, 0.28, 0.12),
      cache.wuhanStoneMat,
    )
    curb.position.set(0, upperDeckY + 0.22, side * (deckW * 0.5 + 0.1))
    bridge.add(curb)
  }
  const lampSpacing = 3.6
  for (let lx = -10.8; lx <= 10.81; lx += lampSpacing) {
    for (const side of [-1, 1]) {
      const sz = side * (deckW * 0.5 + 0.08)
      const lampPost = new THREE.Mesh(
        new THREE.CylinderGeometry(0.028, 0.036, 1.05, 5),
        cache.bridgeSteelMat,
      )
      lampPost.position.set(lx, upperDeckY + 0.72, sz)
      bridge.add(lampPost)
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.095, 7, 6), lanternMat)
      bulb.position.set(lx, upperDeckY + 1.24, sz - side * 0.08)
      bridge.add(bulb)
    }
  }

  // 5d. 经典双层 X 形钢桁架（12 跨纵横钢梁）
  const bayCount = 12
  const bayW = (mainSpanHalf * 2) / bayCount
  const trussStartX = -mainSpanHalf
  for (const sideZ of [-deckW * 0.48, deckW * 0.48]) {
    // 上下主弦杆
    bridge.add(
      createStrutBetween(
        new THREE.Vector3(trussStartX, lowerDeckY + 0.12, sideZ),
        new THREE.Vector3(-trussStartX, lowerDeckY + 0.12, sideZ),
        0.052,
        cache.bridgeSteelMat,
        5,
      ),
    )
    bridge.add(
      createStrutBetween(
        new THREE.Vector3(trussStartX, upperDeckY - 0.1, sideZ),
        new THREE.Vector3(-trussStartX, upperDeckY - 0.1, sideZ),
        0.052,
        cache.bridgeSteelMat,
        5,
      ),
    )

    for (let b = 0; b <= bayCount; b += 1) {
      const bx = trussStartX + b * bayW
      // 竖杆
      bridge.add(
        createStrutBetween(
          new THREE.Vector3(bx, lowerDeckY + 0.1, sideZ),
          new THREE.Vector3(bx, upperDeckY - 0.1, sideZ),
          0.044,
          cache.bridgeSteelMat,
          5,
        ),
      )
      if (b < bayCount) {
        const nx = bx + bayW
        // X 交叉斜撑
        bridge.add(
          createStrutBetween(
            new THREE.Vector3(bx, lowerDeckY + 0.1, sideZ),
            new THREE.Vector3(nx, upperDeckY - 0.1, sideZ),
            0.032,
            cache.bridgeSteelMat,
            4,
          ),
        )
        bridge.add(
          createStrutBetween(
            new THREE.Vector3(nx, lowerDeckY + 0.1, sideZ),
            new THREE.Vector3(bx, upperDeckY - 0.1, sideZ),
            0.032,
            cache.bridgeSteelMat,
            4,
          ),
        )
      }
    }
  }
  enableShadows(bridge, true, true)

  // 5e. 高辨识度 4 节复古绿皮 / 暖金窗光 3D 迷你小火车（带红色车头灯与定时鸣笛闪灯！）
  const trainGroup = new THREE.Group()
  const trainY = lowerDeckY + 0.16
  trainGroup.position.set(0, trainY, 0)
  bridge.add(trainGroup)

  const carLen = 1.56
  const carGap = 0.14
  const carW = 0.82
  const carH = 0.84
  const totalTrainLen = 4 * carLen + 3 * carGap

  // 4 节编组：车头（+X 端）+ 3 节绿皮客车厢
  let headlightFront!: THREE.Mesh
  let headlightRear!: THREE.Mesh
  let whistleBeacon!: THREE.Mesh

  for (let c = 0; c < 4; c += 1) {
    const cx = -totalTrainLen * 0.5 + carLen * 0.5 + c * (carLen + carGap)
    const isLoco = c === 3
    const car = new THREE.Group()
    car.position.set(cx, 0, 0)

    // 转向架底盘
    const chassis = new THREE.Mesh(
      new THREE.BoxGeometry(carLen * 0.94, 0.16, carW * 0.9),
      cache.bridgeSteelMat,
    )
    chassis.position.y = 0.1
    car.add(chassis)

    // 复古绿皮车体
    const body = new THREE.Mesh(
      createRoundedSolid(carLen, carW, carH, 0.08, 0.02),
      cache.trainGreenMat,
    )
    body.position.y = 0.16
    car.add(body)

    // 经典乳黄腰线
    const stripe = new THREE.Mesh(
      new THREE.BoxGeometry(carLen + 0.02, 0.1, carW + 0.03),
      cache.trainStripeMat,
    )
    stripe.position.y = 0.44
    car.add(stripe)

    // 车顶弧形顶盖
    const roof = new THREE.Mesh(
      createRoundedSolid(carLen * 0.96, carW * 0.86, 0.1, 0.06, 0.02),
      cache.wuhanStoneMat,
    )
    roof.position.y = 0.98
    car.add(roof)

    // 高亮度暖金发光车窗条（一眼就能看清穿桥而过的列车！）
    const winStrip = new THREE.Mesh(
      new THREE.BoxGeometry(carLen * 0.84, 0.28, carW + 0.04),
      lanternMat,
    )
    winStrip.position.y = 0.68
    car.add(winStrip)

    // 车厢连接风挡
    if (c < 3) {
      const coupler = new THREE.Mesh(
        new THREE.BoxGeometry(carGap + 0.06, 0.56, carW * 0.68),
        cache.darkTimberMat,
      )
      coupler.position.set(carLen * 0.5 + carGap * 0.5, 0.54, 0)
      car.add(coupler)
    }

    // 车头专属细节：醒目明黄防撞纹 + 红色车头大灯 + 车顶鸣笛闪光灯
    if (isLoco) {
      const chevron = new THREE.Mesh(
        new THREE.BoxGeometry(0.08, 0.24, carW * 0.88),
        cache.trainYellowMat,
      )
      chevron.position.set(carLen * 0.5 + 0.02, 0.34, 0)
      car.add(chevron)

      const cabWin = new THREE.Mesh(
        new THREE.BoxGeometry(0.08, 0.26, carW * 0.72),
        lanternMat,
      )
      cabWin.position.set(carLen * 0.5 + 0.01, 0.72, 0)
      car.add(cabWin)

      headlightFront = new THREE.Mesh(
        new THREE.SphereGeometry(0.11, 8, 6),
        cache.trainHeadlightRedMat,
      )
      headlightFront.position.set(carLen * 0.5 + 0.07, 0.52, 0)
      car.add(headlightFront)

      whistleBeacon = new THREE.Mesh(
        new THREE.SphereGeometry(0.14, 8, 6),
        cache.trainWhistleGlowMat,
      )
      whistleBeacon.position.set(carLen * 0.2, 1.14, 0)
      car.add(whistleBeacon)
    }
    if (c === 0) {
      headlightRear = new THREE.Mesh(
        new THREE.SphereGeometry(0.095, 8, 6),
        cache.trainHeadlightRedMat,
      )
      headlightRear.position.set(-carLen * 0.5 - 0.06, 0.52, 0)
      car.add(headlightRear)
    }

    trainGroup.add(car)
  }
  enableShadows(trainGroup, true, false)

  const shuttleTrain: ShuttleTrainAnim = {
    group: trainGroup,
    minX: -mainSpanHalf + totalTrainLen * 0.5 + 0.55,
    maxX: mainSpanHalf - totalTrainLen * 0.5 - 0.55,
    y: trainY,
    z: 0,
    transitSec: 7.2,
    pauseSec: 1.5,
    headlightFront,
    headlightRear,
    whistleBeacon,
  }

  // 5f. 上层公路 2 辆双向穿梭的复古「武汉双层观光巴士」（展现公铁两用“上跑汽车、下跑火车”奇观！）
  for (let b = 0; b < 2; b += 1) {
    const dir: 1 | -1 = b === 0 ? 1 : -1
    const bus = new THREE.Group()
    const bodyMat = b === 0 ? cache.busRedMat : cache.whuPeacockTileMat
    const busLower = new THREE.Mesh(
      createRoundedSolid(1.42, 0.54, 0.36, 0.06, 0.015),
      bodyMat,
    )
    busLower.position.y = 0.08
    bus.add(busLower)
    const busUpper = new THREE.Mesh(
      createRoundedSolid(1.36, 0.5, 0.32, 0.06, 0.015),
      cache.busCreamMat,
    )
    busUpper.position.y = 0.44
    bus.add(busUpper)
    const busWin1 = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.16, 0.56), lanternMat)
    busWin1.position.y = 0.28
    bus.add(busWin1)
    const busWin2 = new THREE.Mesh(new THREE.BoxGeometry(1.12, 0.16, 0.52), lanternMat)
    busWin2.position.y = 0.62
    bus.add(busWin2)
    const headLight = new THREE.Mesh(
      new THREE.SphereGeometry(0.055, 6, 5),
      cache.trainWhistleGlowMat,
    )
    headLight.position.set(dir * 0.72, 0.2, 0)
    bus.add(headLight)
    const tailLight = new THREE.Mesh(
      new THREE.SphereGeometry(0.048, 6, 5),
      cache.trainHeadlightRedMat,
    )
    tailLight.position.set(-dir * 0.72, 0.2, 0)
    bus.add(tailLight)
    enableShadows(bus, true, false)
    bridge.add(bus)
    bridgeBuses.push({
      group: bus,
      minX: -mainSpanHalf + 0.6,
      maxX: mainSpanHalf - 0.6,
      y: upperDeckY + 0.1,
      laneZ: dir * 0.46,
      dir,
      speed: 0.095 + b * 0.018,
      phase: b * 0.52,
    })
  }

  // --------------------------------------------------------------------------
  // 6. 2 位戴 'bucket' / 'goggles' 的江城小 Biu 在前景户部巷过早广场吃热干面赏江豚！
  // --------------------------------------------------------------------------
  const wuhanBlobs: Array<{
    x: number
    z: number
    rotY: number
    color: string
    hat: BiuBlobHat
    mode: 'bounce' | 'stroll'
    seed: number
  }> = [
    {
      x: 7.75,
      z: 7.65,
      rotY: 0.72,
      color: '#fb923c',
      hat: 'bucket',
      mode: 'bounce',
      seed: 303,
    },
    {
      x: 10.65,
      z: 8.1,
      rotY: -0.68,
      color: '#38bdf8',
      hat: 'goggles',
      mode: 'stroll',
      seed: 404,
    },
  ]
  for (let i = 0; i < wuhanBlobs.length; i += 1) {
    const spec = wuhanBlobs[i]
    const rig = createBiuBlobCharacter({
      color: spec.color,
      hat: spec.hat,
      mats,
      scale: 0.94,
      seed: spec.seed,
    })
    rig.root.position.set(spec.x, 0.76, spec.z)
    rig.root.rotation.y = spec.rotY
    group.add(rig.root)
    blobs.push({
      rig,
      mode: spec.mode,
      baseX: spec.x,
      baseY: 0.76,
      baseZ: spec.z,
      baseRotY: spec.rotY,
      phase: i * 1.7 + 0.4,
      speed: 2.15 + i * 0.25,
      strollRadius: 0.34,
    })
  }

  // --------------------------------------------------------------------------
  // 7. 远景地平线「大武汉两江四岸」天际线：鹦鹉洲橙红悬索桥 + 完整入画龟山电视塔 + 武汉绿地中心 + 错落退台江城灯光秀
  // --------------------------------------------------------------------------
  const skyline = new THREE.Group()
  group.add(skyline)

  // 7a. 标志性国际橘红三塔四跨悬索「鹦鹉洲长江大桥」（斜跨西南远江，一眼秒认武汉网红地标！）
  const yingwuzhou = new THREE.Group()
  yingwuzhou.position.set(-54.0, 0, -40.0)
  yingwuzhou.rotation.y = 0.42
  skyline.add(yingwuzhou)

  const ywzLen = 58.0
  const ywzDeckY = 4.6
  const ywzTowerXs = [-18.5, 0.0, 18.5]
  const ywzTowerTopY = 16.4

  const ywzDeck = new THREE.Mesh(
    new THREE.BoxGeometry(ywzLen, 0.65, 2.2),
    cache.yingwuzhouOrangeMat,
  )
  ywzDeck.position.y = ywzDeckY
  yingwuzhou.add(ywzDeck)
  // 桥面暖金流光灯带
  const ywzDeckGlow = new THREE.Mesh(
    new THREE.BoxGeometry(ywzLen - 1.2, 0.24, 2.38),
    cache.neonGoldMat,
  )
  ywzDeckGlow.position.y = ywzDeckY + 0.45
  yingwuzhou.add(ywzDeckGlow)

  // 3 座醒目国际橘红主塔（门型双柱 + 上中下三道横梁）
  for (const tx of ywzTowerXs) {
    for (const tz of [-1.25, 1.25]) {
      const leg = new THREE.Mesh(
        new THREE.BoxGeometry(0.95, ywzTowerTopY + 2.0, 0.85),
        cache.yingwuzhouOrangeMat,
      )
      leg.position.set(tx, ywzTowerTopY * 0.5 - 0.8, tz)
      yingwuzhou.add(leg)
    }
    for (const crossY of [ywzDeckY - 0.8, ywzTowerTopY * 0.66, ywzTowerTopY - 0.55]) {
      const crossBeam = new THREE.Mesh(
        new THREE.BoxGeometry(0.85, 0.68, 3.1),
        cache.yingwuzhouOrangeMat,
      )
      crossBeam.position.set(tx, crossY, 0)
      yingwuzhou.add(crossBeam)
    }
  }

  // 优美抛物线悬索主缆（4 跨连贯悬链线 + 密集竖吊索）
  const spanSegs: Array<[number, number, number, number]> = [
    [-ywzLen * 0.5, ywzDeckY + 0.3, ywzTowerXs[0], ywzTowerTopY - 0.3],
    [ywzTowerXs[0], ywzTowerTopY - 0.3, ywzTowerXs[1], ywzTowerTopY - 0.3],
    [ywzTowerXs[1], ywzTowerTopY - 0.3, ywzTowerXs[2], ywzTowerTopY - 0.3],
    [ywzTowerXs[2], ywzTowerTopY - 0.3, ywzLen * 0.5, ywzDeckY + 0.3],
  ]
  for (const sideZ of [-1.15, 1.15]) {
    for (let seg = 0; seg < spanSegs.length; seg += 1) {
      const [x0, y0, x1, y1] = spanSegs[seg]
      const isMainSpan = seg === 1 || seg === 2
      const sag = isMainSpan ? 9.6 : 2.2
      const midX = (x0 + x1) * 0.5
      const midY = (y0 + y1) * 0.5 - sag
      const cableCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(x0, y0, sideZ),
        new THREE.Vector3((x0 + midX) * 0.5, (y0 + midY) * 0.5 - sag * 0.16, sideZ),
        new THREE.Vector3(midX, midY, sideZ),
        new THREE.Vector3((midX + x1) * 0.5, (midY + y1) * 0.5 - sag * 0.16, sideZ),
        new THREE.Vector3(x1, y1, sideZ),
      ])
      const cable = new THREE.Mesh(
        new THREE.TubeGeometry(cableCurve, 14, 0.18, 5, false),
        cache.yingwuzhouOrangeMat,
      )
      yingwuzhou.add(cable)

      // 竖向吊索（仅两侧主跨）
      if (isMainSpan && sideZ > 0) {
        for (let h = 1; h <= 5; h += 1) {
          const pt = cableCurve.getPoint(h / 6)
          const hangerH = Math.max(0.5, pt.y - ywzDeckY)
          const hanger = new THREE.Mesh(
            new THREE.CylinderGeometry(0.06, 0.06, hangerH, 4),
            cache.yingwuzhouOrangeMat,
          )
          hanger.position.set(pt.x, ywzDeckY + hangerH * 0.5, 0)
          yingwuzhou.add(hanger)
        }
      }
    }
  }

  // 7b. 精修细长优雅「龟山电视塔」（西北远岸龟山苍翠缓坡之上，亭亭玉立完整入画，绝不贴顶截断！）
  const tvTower = new THREE.Group()
  tvTower.position.set(-42.0, -1.4, -88.0)
  tvTower.scale.setScalar(0.96)
  skyline.add(tvTower)

  const tvHill = new THREE.Mesh(
    createOrganicBlobGeometry(12.5, 4.4, 0.26, 0.14, 3),
    cache.skylineHillMat,
  )
  tvHill.scale.set(1.85, 0.72, 1.15)
  tvHill.position.y = 0.2
  tvTower.add(tvHill)

  const tvShaftLow = new THREE.Mesh(
    new THREE.CylinderGeometry(0.32, 0.68, 11.4, 12),
    cache.tvTowerShaftMat,
  )
  tvShaftLow.position.y = 6.9
  tvTower.add(tvShaftLow)

  // 龟山电视塔上下双层飞碟观光球舱 + 精致发光霓虹双环
  const tvPodLower = new THREE.Mesh(
    new THREE.SphereGeometry(1.18, 16, 10),
    cache.tvTowerShaftMat,
  )
  tvPodLower.scale.set(1.22, 0.42, 1.22)
  tvPodLower.position.y = 12.2
  tvTower.add(tvPodLower)
  const tvPodUpper = new THREE.Mesh(
    new THREE.SphereGeometry(0.86, 14, 10),
    cache.tvTowerShaftMat,
  )
  tvPodUpper.scale.set(1.15, 0.56, 1.15)
  tvPodUpper.position.y = 13.45
  tvTower.add(tvPodUpper)
  const tvCyanRing = new THREE.Mesh(
    new THREE.TorusGeometry(1.42, 0.09, 8, 24),
    cache.neonCyanMat,
  )
  tvCyanRing.rotation.x = Math.PI * 0.5
  tvCyanRing.position.y = 12.2
  tvTower.add(tvCyanRing)
  const tvCoralRing = new THREE.Mesh(
    new THREE.TorusGeometry(1.02, 0.075, 8, 22),
    cache.neonCoralMat,
  )
  tvCoralRing.rotation.x = Math.PI * 0.5
  tvCoralRing.position.y = 13.45
  tvTower.add(tvCoralRing)

  const tvMast = new THREE.Mesh(
    new THREE.CylinderGeometry(0.055, 0.22, 6.4, 8),
    cache.tvTowerShaftMat,
  )
  tvMast.position.y = 16.9
  tvTower.add(tvMast)

  const tvBeacon = new THREE.Mesh(
    new THREE.SphereGeometry(0.28, 10, 8),
    cache.trainHeadlightRedMat,
  )
  tvBeacon.position.y = 20.2
  tvTower.add(tvBeacon)
  twinkleNodes.push({
    mesh: tvBeacon,
    baseScale: 1.0,
    amp: 0.42,
    speed: 3.4,
    phase: 0.3,
  })

  // 7c. 吉卜力 / 东方水墨风格双层柔和雾化远山（彻底移除廉价方盒“筒子楼”，留出西沙级通透江天留白！）
  const nearRidgeMat = new THREE.MeshStandardMaterial({
    color: '#5f8799',
    roughness: 0.96,
    metalness: 0.0,
    fog: true,
  })
  const farRidgeMat = new THREE.MeshStandardMaterial({
    color: '#88adc0',
    roughness: 0.98,
    metalness: 0.0,
    fog: true,
  })

  // 近层青黛远山（环绕南北远岸，东西长江主航道保持辽阔水天一色）
  for (let i = 0; i < 16; i += 1) {
    const a = (i / 16) * TAU + 0.14
    if (Math.abs(Math.sin(a)) < 0.36) continue
    const dist = 114 + (i % 3) * 8.0
    const sx = Math.cos(a) * dist
    const sz = Math.sin(a) * dist
    const hill = new THREE.Mesh(
      createOrganicBlobGeometry(1.0, i * 4.3 + 1.5, 0.28, 0.12, 3),
      nearRidgeMat,
    )
    hill.scale.set(36.0 + (i % 3) * 10.0, 7.6 + (i % 3) * 2.4, 20.0)
    hill.position.set(sx, -1.9, sz)
    hill.rotation.y = -a + Math.PI * 0.5
    skyline.add(hill)

    // 仅在黄昏/夜晚亮起的极简远岸灯火星点（白天完全隐形，零方盒建筑！）
    for (let d = -1; d <= 1; d += 1) {
      const offsetA = a + d * 0.055
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.45, 6, 5), distantShoreGlowMat)
      dot.position.set(
        Math.cos(offsetA) * (dist - 10),
        0.5 + ((i + d + 3) % 3) * 0.45,
        Math.sin(offsetA) * (dist - 10),
      )
      skyline.add(dot)
    }
  }

  // 远层淡岚水墨群峰（更远更淡，自然融进淡蓝天空雾里）
  for (let i = 0; i < 14; i += 1) {
    const a = (i / 14) * TAU + 0.29
    if (Math.abs(Math.sin(a)) < 0.38) continue
    const dist = 142 + (i % 3) * 10.0
    const farHill = new THREE.Mesh(
      createOrganicBlobGeometry(1.0, i * 6.7 + 3.1, 0.26, 0.14, 3),
      farRidgeMat,
    )
    farHill.scale.set(48.0 + (i % 3) * 12.0, 12.5 + (i % 3) * 3.8, 24.0)
    farHill.position.set(Math.cos(a) * dist, -2.4, Math.sin(a) * dist)
    farHill.rotation.y = -a + Math.PI * 0.5
    skyline.add(farHill)
  }

  // 不可见拾取热区
  const hitMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(7.2, 7.6, 6.5, 16),
    new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      colorWrite: false,
      depthWrite: false,
    }),
  )
  hitMesh.position.set(0, 3.0, 0)
  hitMesh.userData = {
    islandId: 'fishery-wuhan',
    kind: 'construction',
    landmarkKey: 'wuhan',
  }
  group.add(hitMesh)

  const defaultPlacement: IslandPlacement = {
    id: 'fishery-wuhan',
    kind: 'construction',
    archetype: 'harbour',
    landmarkKey: 'wuhan',
    x: 0,
    z: 0,
    radius: 5.9,
    shoalRadius: 7.5,
    peakHeight: 1.7,
    seed: 0.73,
    gx: 0,
    gz: 0,
    accentColor: '#f97316',
  }

  return {
    id: defaultPlacement.id,
    kind: 'construction',
    placement: defaultPlacement,
    group,
    hitMesh,
    dockTip: new THREE.Vector3(-1.9, 0.25, -2.8),
    labelAnchor: new THREE.Vector3(-2.2, 13.5, -10.4),
    update(time, _dt, opts) {
      // 1. 2 位江城小 Biu 在前景户部巷过早广场吃热干面赏江豚
      for (let i = 0; i < blobs.length; i += 1) {
        const b = blobs[i]
        updateBiuBlobBlink(b.rig, time)
        const t = time * b.speed + b.phase
        if (b.mode === 'stroll') {
          const hop = Math.abs(Math.sin(t * 1.45))
          const ox = Math.sin(t * 0.52) * b.strollRadius
          const oz = Math.cos(t * 0.52) * (b.strollRadius * 0.42)
          b.rig.root.position.set(b.baseX + ox, b.baseY + hop * 0.1, b.baseZ + oz)
          b.rig.root.rotation.y = b.baseRotY + Math.cos(t * 0.52) * 0.35
          const sy = 0.94 + hop * 0.11
          const sxz = 1 / Math.sqrt(sy)
          b.rig.squashGroup.scale.set(sxz, sy, sxz)
          b.rig.leftArmPivot.rotation.z = Math.sin(t * 2.1) * 0.24
          b.rig.rightArmPivot.rotation.z = -Math.sin(t * 2.1) * 0.24
        } else {
          const hop = Math.abs(Math.sin(t))
          b.rig.root.position.y = b.baseY + hop * 0.13
          b.rig.root.rotation.y = b.baseRotY + Math.sin(time * 1.15 + b.phase) * 0.22
          const sy = 0.92 + hop * 0.14
          const sxz = 1 / Math.sqrt(sy)
          b.rig.squashGroup.scale.set(sxz, sy, sxz)
          b.rig.rightArmPivot.rotation.x = -0.35 + Math.sin(t * 2.0) * 0.34
          b.rig.leftArmPivot.rotation.x = -0.2 + Math.cos(t * 2.0) * 0.28
        }
      }

      // 2. 下层 4 节绿皮小火车沿钢架桥平稳穿梭 + 江心定时鸣笛闪灯（严格零 GC）
      const halfCycle = shuttleTrain.transitSec + shuttleTrain.pauseSec
      const fullCycle = halfCycle * 2
      const ct = time % fullCycle
      let trainX = shuttleTrain.minX
      let heading = 0
      let whistlePulse = 0

      if (ct < shuttleTrain.transitSec) {
        const u = ct / shuttleTrain.transitSec
        const s = u * u * (3 - 2 * u)
        trainX = shuttleTrain.minX + (shuttleTrain.maxX - shuttleTrain.minX) * s
        heading = 0
        if (u > 0.38 && u < 0.62) {
          whistlePulse = 0.5 + 0.5 * Math.sin((u - 0.38) * Math.PI * 16)
        }
      } else if (ct < halfCycle) {
        trainX = shuttleTrain.maxX
        heading = 0
      } else if (ct < halfCycle + shuttleTrain.transitSec) {
        const u = (ct - halfCycle) / shuttleTrain.transitSec
        const s = u * u * (3 - 2 * u)
        trainX = shuttleTrain.maxX + (shuttleTrain.minX - shuttleTrain.maxX) * s
        heading = Math.PI
        if (u > 0.38 && u < 0.62) {
          whistlePulse = 0.5 + 0.5 * Math.sin((u - 0.38) * Math.PI * 16)
        }
      } else {
        trainX = shuttleTrain.minX
        heading = Math.PI
      }

      shuttleTrain.group.position.set(trainX, shuttleTrain.y, shuttleTrain.z)
      shuttleTrain.group.rotation.y = heading
      const headScale = 1.0 + whistlePulse * 0.65
      shuttleTrain.headlightFront.scale.setScalar(headScale)
      shuttleTrain.headlightRear.scale.setScalar(0.88 + whistlePulse * 0.28)
      shuttleTrain.whistleBeacon.scale.setScalar(
        whistlePulse > 0.08 ? 0.6 + whistlePulse * 1.45 : 0.01,
      )

      // 2b. 上层公路 2 辆双向复古「武汉双层观光巴士」循环过桥
      for (let i = 0; i < bridgeBuses.length; i += 1) {
        const bus = bridgeBuses[i]
        const u = (time * bus.speed + bus.phase) % 1
        const bx =
          bus.dir === 1
            ? bus.minX + (bus.maxX - bus.minX) * u
            : bus.maxX - (bus.maxX - bus.minX) * u
        bus.group.position.set(bx, bus.y, bus.laneZ)
      }

      // 3. 江滩法国梧桐与武大樱花树冠微风轻摇
      for (let i = 0; i < swayNodes.length; i += 1) {
        const s = swayNodes[i]
        const w1 = Math.sin(time * s.speed + s.phase)
        const w2 = Math.cos(time * (s.speed * 0.78) + s.phase * 1.3)
        s.obj.rotation.x = s.baseRotX + w1 * s.ampX
        s.obj.rotation.y = s.baseRotY + w2 * s.ampY
        s.obj.rotation.z = s.baseRotZ + w1 * s.ampZ
      }

      // 3b. 武大樱花大道 36 片浪漫樱花瓣零 GC 飘舞循环
      for (let i = 0; i < cherryPetals.length; i += 1) {
        const cp = cherryPetals[i]
        const u = (time * cp.speed + cp.phase) % 1
        const sway = Math.sin(time * 2.2 + i * 1.7) * 0.36
        cp.mesh.position.set(
          cp.baseX + cp.driftX * u + sway,
          cp.baseY - u * 4.6,
          cp.baseZ + cp.driftZ * u + Math.cos(time * 1.8 + i) * 0.22,
        )
        cp.mesh.rotation.set(time * 1.6 + i, time * 1.2 + i * 0.7, Math.sin(time * 2.1 + i) * 0.9)
      }

      // 3c. 江汉关百年钟楼四面指针缓转 + 「知音号」民国游轮随江波轻晃
      const minAngle = -(time * 0.14) % TAU
      const hrAngle = -(time * 0.012 + 1.2) % TAU
      for (let i = 0; i < clockHandMinutePivots.length; i += 1) {
        clockHandMinutePivots[i].rotation.z = minAngle
        clockHandHourPivots[i].rotation.z = hrAngle
      }
      zhiyinShip.position.y = 0.06 + Math.sin(time * 1.55) * 0.055
      zhiyinShip.rotation.z = Math.sin(time * 1.25 + 0.7) * 0.025
      zhiyinShip.rotation.x = Math.cos(time * 1.4) * 0.018

      // 4. 黄鹤楼檐下宫灯微摆
      for (let i = 0; i < lanternSwings.length; i += 1) {
        lanternSwings[i].rotation.z = Math.sin(time * 2.0 + i * 1.15) * 0.095
      }

      // 5. 热干面热气袅袅上升
      for (let i = 0; i < steamPuffs.length; i += 1) {
        const st = steamPuffs[i]
        const u = (time * 0.44 + st.phase) % 1
        st.mesh.position.set(
          st.baseX + st.driftX * u + Math.sin(time * 1.6 + i) * 0.07,
          st.baseY + u * 1.55,
          st.baseZ + st.driftZ * u,
        )
        const sc = Math.sin(u * Math.PI) * (0.48 + u * 0.85)
        st.mesh.scale.setScalar(sc > 0.02 ? sc : 0.001)
      }

      // 6. 江城霓虹灯管与龟山电视塔航空信标脉动
      for (let i = 0; i < twinkleNodes.length; i += 1) {
        const tw = twinkleNodes[i]
        const sc = tw.baseScale * (1 + Math.sin(time * tw.speed + tw.phase) * tw.amp)
        tw.mesh.scale.setScalar(sc > 0.05 ? sc : 0.05)
      }

      // 7. 黄鹤楼、小火车窗灯、桥面路灯与两江四岸灯光秀响应昼夜氛围
      lanternMat.emissiveIntensity =
        Math.max(0.85, opts.lanternIntensity * 0.92) +
        (opts.selected ? 0.5 : opts.hovered ? 0.25 : 0)
      towerLight.intensity =
        Math.max(0.9, opts.lanternIntensity * 1.05) *
        (0.95 + 0.05 * Math.sin(time * 4.2))
      // 白天远岸纯水墨青山隐入晴空，黄昏/夜晚亮起柔和星点江岸远灯
      const nightFactor = Math.max(0, Math.min(1, (opts.lanternIntensity - 1.2) / 1.4))
      distantShoreGlowMat.opacity = nightFactor * (0.62 + 0.14 * Math.sin(time * 1.6))
    },
  }
}

// ============================================================================
// 主导出入口
// ============================================================================

export function buildChinaScenicEast(
  key: ChinaEastKey,
  mats: AtollMaterialLibrary,
): AnimatedIslandHandle {
  const cache = getSharedEastCache()
  if (key === 'duanqiao') {
    return buildDuanqiaoScenic(mats, cache)
  }
  return buildWuhanScenic(mats, cache)
}
