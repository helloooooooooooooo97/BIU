/**
 * BIU 环球钓场 · 电影级东方微缩山水 3D 重构（西部与北方 3 大中国钓场）
 * - 'jiuzhaigou' 💧 四川 · 九寨沟：4 级有机肾形金黄钙华叠池 + 孔雀蓝/翡翠绿发光水面 + 丝绢瀑布水雾 + 藏式彩绘木栈道与五彩经幡亭 + 秋日红枫/白桦/冷杉彩林 + 水下沉木 + 呆萌 3D 小熊猫 + 360° 川西远山
 * - 'huanghe'    🐉 陕晋 · 黄河钓场：东西赤红台地黄土大峡谷 + 2 级宽幅壶口熔金瀑布与柔光七色彩虹 + 西岸拱形陕北窑洞 + 直径 4.4m 旋转黄河古水车 + 跨河「跃龙门」金瓦石牌坊（中央净宽 5.2m 净高 3.8m）+ 12 气囊羊皮筏子 + 360° 黄土高原远山
 * - 'sailimu'    💎 新疆 · 赛里木湖：月牙高原草甸与金黄鹅卵石岸 + 平滑连贯 S 弯木栈道与精致蓝白灯塔 + 2 座错落哈萨克毡房与炊烟 + 44+ 簇高原金黄野花 + 8 棵覆雪天山云杉 + 浅水晶莹蓝冰 + 360° 14 座天山雪峰群
 *
 * 彻底破除圆形海岛底座、发光圆环与工地杂物：所有地貌均从 y = 0 开阔水域向上自然雕琢，
 * 共享几何与程序化 Canvas PBR 纹理缓存，update(time, dt, opts) 严格零 GC 分配。
 */
import * as THREE from 'three'
import {
  BIU_TOWN_DISTRICTS,
  buildConstructionScenePlacements,
  type IslandPlacement,
} from './atoll-layout.ts'
import type { AtollMaterialLibrary } from './pbr-textures.ts'
import {
  createBiuBlobCharacter,
  updateBiuBlobBlink,
  type BiuBlobHat,
  type BiuBlobRig,
} from './world-biu-blob.ts'
import type { AnimatedIslandHandle } from './world-islands.ts'

export type ChinaWestKey = 'jiuzhaigou' | 'huanghe' | 'sailimu'

const TAU = Math.PI * 2

// ============================================================================
// 动画追踪结构（严格零 GC 分配）
// ============================================================================

interface ScenicBlobActor {
  rig: BiuBlobRig
  baseY: number
  baseRotY: number
  phase: number
  speed: number
  waveArm: 'left' | 'right' | 'both'
}

interface SwayAnim {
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

interface BobAnim {
  obj: THREE.Object3D
  baseY: number
  baseRotX: number
  baseRotZ: number
  bobAmp: number
  tiltAmp: number
  speed: number
  phase: number
}

interface WaterfallStreakAnim {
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

interface MistPuffAnim {
  mesh: THREE.Mesh
  baseX: number
  baseY: number
  baseZ: number
  riseHeight: number
  driftX: number
  driftZ: number
  speed: number
  phase: number
  baseScale: number
}

interface FallingLeafAnim {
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

interface RotorAnim {
  obj: THREE.Object3D
  axis: 'x' | 'y' | 'z'
  speed: number
}

interface TwinkleAnim {
  mesh: THREE.Mesh
  baseScale: number
  amp: number
  speed: number
  phase: number
}

interface WaterShimmerAnim {
  mat: THREE.MeshStandardMaterial
  baseEmissive: number
  amp: number
  speed: number
  phase: number
}

interface WestSceneBuildResult {
  group: THREE.Group
  dockTip: THREE.Vector3
  labelAnchor: THREE.Vector3
  blobs: ScenicBlobActor[]
  sways: SwayAnim[]
  bobs: BobAnim[]
  waterfalls: WaterfallStreakAnim[]
  mists: MistPuffAnim[]
  leaves: FallingLeafAnim[]
  rotors: RotorAnim[]
  twinkles: TwinkleAnim[]
  shimmers: WaterShimmerAnim[]
  pointLights: Array<{ light: THREE.PointLight; baseIntensity: number; phase: number }>
  glowMats: Array<{ mat: THREE.MeshStandardMaterial; baseEmissive: number }>
}

// ============================================================================
// 共享几何与程序化 PBR CanvasTexture 缓存（Node/SSR 安全）
// ============================================================================

interface WestSharedCache {
  // 共享基础几何体
  sphereUnit: THREE.SphereGeometry
  blobMed: THREE.BufferGeometry
  blobSoft: THREE.BufferGeometry
  rockGeoA: THREE.BufferGeometry
  rockGeoB: THREE.BufferGeometry
  waterfallStreakGeo: THREE.PlaneGeometry
  mistSphereGeo: THREE.IcosahedronGeometry
  mapleLeafGeo: THREE.BufferGeometry
  prayerFlagGeo: THREE.PlaneGeometry
  spruceTierGeos: readonly THREE.BufferGeometry[]
  spruceSnowGeos: readonly THREE.BufferGeometry[]
  iceShardGeo: THREE.OctahedronGeometry
  sparkleGeo: THREE.OctahedronGeometry
  bladderGeo: THREE.SphereGeometry
  lanternBodyGeo: THREE.LatheGeometry
  lanternCapGeo: THREE.CylinderGeometry
  // 共享材质（九寨沟）
  travertineRimMat: THREE.MeshStandardMaterial
  travertineBedMat: THREE.MeshStandardMaterial
  jiuzhaiWaterDeepMat: THREE.MeshStandardMaterial
  jiuzhaiWaterMidMat: THREE.MeshStandardMaterial
  jiuzhaiWaterAquaMat: THREE.MeshStandardMaterial
  jiuzhaiWaterMintMat: THREE.MeshStandardMaterial
  jiuzhaiFallVeilMat: THREE.MeshStandardMaterial
  jiuzhaiFoamStreakMat: THREE.MeshBasicMaterial
  mistSoftMat: THREE.MeshBasicMaterial
  tibetanWoodMat: THREE.MeshStandardMaterial
  tibetanRedMat: THREE.MeshStandardMaterial
  tibetanGoldMat: THREE.MeshStandardMaterial
  tibetanSlateRoofMat: THREE.MeshStandardMaterial
  birchBarkMat: THREE.MeshStandardMaterial
  darkBarkMat: THREE.MeshStandardMaterial
  mapleCrimsonMat: THREE.MeshStandardMaterial
  mapleScarletMat: THREE.MeshStandardMaterial
  mapleBurntMat: THREE.MeshStandardMaterial
  birchGoldMat: THREE.MeshStandardMaterial
  birchAmberMat: THREE.MeshStandardMaterial
  alpineFirMat: THREE.MeshStandardMaterial
  alpineFirDeepMat: THREE.MeshStandardMaterial
  sunkenLogMat: THREE.MeshStandardMaterial
  mossMat: THREE.MeshStandardMaterial
  prayerFlagMats: readonly THREE.MeshStandardMaterial[]
  pandaRussetMat: THREE.MeshStandardMaterial
  pandaDarkMat: THREE.MeshStandardMaterial
  pandaCreamMat: THREE.MeshStandardMaterial
  pandaEyeMat: THREE.MeshStandardMaterial
  // 共享材质（黄河）
  loessStrataMat: THREE.MeshStandardMaterial
  loessDarkRockMat: THREE.MeshStandardMaterial
  loessShrubMat: THREE.MeshStandardMaterial
  hukouFallMat: THREE.MeshStandardMaterial
  hukouFoamMat: THREE.MeshBasicMaterial
  hukouMistMat: THREE.MeshBasicMaterial
  rainbowMats: readonly THREE.MeshBasicMaterial[]
  yaodongWhitewashMat: THREE.MeshStandardMaterial
  yaodongBrickMat: THREE.MeshStandardMaterial
  yaodongWindowMat: THREE.MeshStandardMaterial
  redLanternMat: THREE.MeshStandardMaterial
  cornGoldMat: THREE.MeshStandardMaterial
  chiliRedMat: THREE.MeshStandardMaterial
  waterwheelWoodMat: THREE.MeshStandardMaterial
  waterwheelDarkMat: THREE.MeshStandardMaterial
  bambooScoopMat: THREE.MeshStandardMaterial
  paifangStoneMat: THREE.MeshStandardMaterial
  paifangCarvedMat: THREE.MeshStandardMaterial
  paifangGoldTileMat: THREE.MeshStandardMaterial
  longmenPlaqueMat: THREE.MeshStandardMaterial
  sheepskinMat: THREE.MeshStandardMaterial
  // 共享材质（赛里木湖）
  boardwalkPlankMat: THREE.MeshStandardMaterial
  boardwalkPostMat: THREE.MeshStandardMaterial
  lighthouseWhiteMat: THREE.MeshStandardMaterial
  lighthouseBlueMat: THREE.MeshStandardMaterial
  lighthouseGlassMat: THREE.MeshStandardMaterial
  lighthouseHaloMat: THREE.MeshBasicMaterial
  yurtFeltMat: THREE.MeshStandardMaterial
  yurtBandMat: THREE.MeshStandardMaterial
  yurtDoorMat: THREE.MeshStandardMaterial
  yurtRugMat: THREE.MeshStandardMaterial
  smokeMat: THREE.MeshBasicMaterial
  tianshanSpruceMat: THREE.MeshStandardMaterial
  tianshanSnowMat: THREE.MeshStandardMaterial
  wildflowerGoldMat: THREE.MeshStandardMaterial
  wildflowerAmberMat: THREE.MeshStandardMaterial
  wildflowerVioletMat: THREE.MeshStandardMaterial
  wildflowerStemMat: THREE.MeshStandardMaterial
  blueIceMat: THREE.MeshStandardMaterial
  iceSparkleMat: THREE.MeshBasicMaterial
  alpineBoulderMat: THREE.MeshStandardMaterial
}

let westCache: WestSharedCache | null = null

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

function hash2D(ix: number, iz: number, seed: number): number {
  const h = Math.sin(ix * 127.1 + iz * 311.7 + seed * 74.7) * 43758.5453123
  return h - Math.floor(h)
}

function noise2D(x: number, z: number, seed: number): number {
  const ix = Math.floor(x)
  const iz = Math.floor(z)
  const fx = x - ix
  const fz = z - iz
  const ux = fx * fx * (3 - 2 * fx)
  const uz = fz * fz * (3 - 2 * fz)
  const a = hash2D(ix, iz, seed)
  const b = hash2D(ix + 1, iz, seed)
  const c = hash2D(ix, iz + 1, seed)
  const d = hash2D(ix + 1, iz + 1, seed)
  return (a + (b - a) * ux) * (1 - uz) + (c + (d - c) * ux) * uz
}

function fbm2D(x: number, z: number, seed: number, octaves = 3): number {
  let val = 0
  let amp = 0.5
  let freq = 1
  for (let i = 0; i < octaves; i += 1) {
    val += amp * noise2D(x * freq, z * freq, seed + i * 19.3)
    freq *= 2.04
    amp *= 0.5
  }
  return val
}

function enableShadows(obj: THREE.Object3D, cast = true, receive = true): void {
  obj.traverse((node: THREE.Object3D) => {
    if (node instanceof THREE.Mesh) {
      node.castShadow = cast
      node.receiveShadow = receive
    }
  })
}

function makeProceduralTexture(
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

// ============================================================================
// 有机几何构造工具（告别圆球/单圆锥/方盒子）
// ============================================================================

/** 谐波扰动有机团块（用于多簇自然树冠与岩石） */
function createOrganicBlobGeometry(
  radius: number,
  seed: number,
  squashY = 0.78,
  amp = 0.2,
  detail = 2,
): THREE.BufferGeometry {
  const geo = new THREE.IcosahedronGeometry(radius, detail)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  const v = new THREE.Vector3()
  const dir = new THREE.Vector3()
  for (let i = 0; i < pos.count; i += 1) {
    v.fromBufferAttribute(pos, i)
    dir.copy(v).normalize()
    const w =
      Math.sin(dir.x * 3.2 + seed * 5.7) * Math.cos(dir.z * 2.9 + seed * 7.1) * amp +
      Math.sin(dir.y * 4.1 + dir.x * 2.1 + seed * 11.3) * (amp * 0.55)
    v.multiplyScalar(1 + w)
    v.y *= squashY
    pos.setXYZ(i, v.x, v.y, v.z)
  }
  geo.computeVertexNormals()
  return geo
}

/** 沿 CatmullRomCurve3 生成渐变粗细的弯曲有机树干/枝条 */
function createTaperedBranchGeometry(
  curve: THREE.CatmullRomCurve3,
  tubularSegs: number,
  radialSegs: number,
  rBottom: number,
  rTop: number,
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
    const r = THREE.MathUtils.lerp(rBottom, rTop, Math.pow(t, 0.8))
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

/** 定制扇贝状自然垂枝冷杉/云杉层几何体（彻底告别光滑塑料圆锥） */
function createScallopedSpruceTierGeometry(
  baseRadius: number,
  topRadius: number,
  height: number,
  lobes: number,
  seed: number,
  droop = 0.22,
): THREE.BufferGeometry {
  const radSegs = lobes * 3
  const heightSegs = 4
  const geo = new THREE.CylinderGeometry(topRadius, baseRadius, height, radSegs, heightSegs, false)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i)
    const y = pos.getY(i)
    const z = pos.getZ(i)
    const r = Math.hypot(x, z)
    if (r < 0.001) continue
    const ang = Math.atan2(z, x)
    const hNorm = clamp((y + height * 0.5) / height, 0, 1) // 0=bottom, 1=top
    const boughFactor = 1 - hNorm
    const scallop =
      1 +
      Math.cos(ang * lobes + seed * 6.28) * 0.24 * boughFactor +
      Math.sin(ang * (lobes + 2) + seed * 3.1) * 0.09 * boughFactor
    const droopY = -Math.max(0, Math.cos(ang * lobes + seed * 6.28)) * droop * boughFactor
    pos.setXYZ(i, x * scallop, y + droopY, z * scallop)
  }
  geo.computeVertexNormals()
  return geo
}

/** 定制红枫叶几何体（五裂掌状剪影，零方块感） */
function createMapleLeafGeometry(): THREE.BufferGeometry {
  const s = new THREE.Shape()
  s.moveTo(0, -0.06)
  s.lineTo(-0.075, -0.01)
  s.lineTo(-0.032, 0.005)
  s.lineTo(-0.09, 0.065)
  s.lineTo(-0.025, 0.045)
  s.lineTo(0, 0.11)
  s.lineTo(0.025, 0.045)
  s.lineTo(0.09, 0.065)
  s.lineTo(0.032, 0.005)
  s.lineTo(0.075, -0.01)
  s.closePath()
  const geo = new THREE.ShapeGeometry(s)
  geo.rotateX(-Math.PI * 0.35)
  return geo
}

/** 连续顶点色自由雕刻地形网格（支持任意非圆形崖壁、阶地、草甸与入水护坡） */
function createSculptedTerrainGeometry(
  xMin: number,
  xMax: number,
  zMin: number,
  zMax: number,
  segX: number,
  segZ: number,
  sample: (x: number, z: number, outColor: THREE.Color) => number,
): THREE.BufferGeometry {
  const stride = segX + 1
  const count = (segX + 1) * (segZ + 1)
  const positions = new Float32Array(count * 3)
  const colors = new Float32Array(count * 3)
  const uvs = new Float32Array(count * 2)
  const indices = new Uint32Array(segX * segZ * 6)
  const tmpColor = new THREE.Color()

  for (let iz = 0; iz <= segZ; iz += 1) {
    const vz = iz / segZ
    const wz = zMin + (zMax - zMin) * vz
    for (let ix = 0; ix <= segX; ix += 1) {
      const vx = ix / segX
      const wx = xMin + (xMax - xMin) * vx
      const idx = iz * stride + ix
      const wy = sample(wx, wz, tmpColor)
      positions[idx * 3] = wx
      positions[idx * 3 + 1] = wy
      positions[idx * 3 + 2] = wz
      colors[idx * 3] = tmpColor.r
      colors[idx * 3 + 1] = tmpColor.g
      colors[idx * 3 + 2] = tmpColor.b
      uvs[idx * 2] = vx * 4
      uvs[idx * 2 + 1] = vz * 4
    }
  }

  let ptr = 0
  for (let iz = 0; iz < segZ; iz += 1) {
    for (let ix = 0; ix < segX; ix += 1) {
      const a = iz * stride + ix
      const b = a + 1
      const c = a + stride
      const d = c + 1
      indices[ptr++] = a
      indices[ptr++] = c
      indices[ptr++] = b
      indices[ptr++] = b
      indices[ptr++] = c
      indices[ptr++] = d
    }
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  geo.setIndex(new THREE.BufferAttribute(indices, 1))
  geo.computeVertexNormals()
  return geo
}

/** 360° 远山天际线环带（支持川西青黛秋山 / 黄土高原赤红沟壑 / 天山连绵雪峰，支持自然湖谷缺口与远雾地平线融合） */
function buildPanoramicMountainRing(opts: {
  innerRadius: number
  outerRadius: number
  segments: number
  baseY: number
  peakFn: (angle: number) => number
  baseColorHex: string
  midColorHex: string
  peakColorHex: string
  accentColorHex?: string
  accentMixFn?: (angle: number, hNorm: number) => number
  flatShading?: boolean
}): THREE.Mesh {
  const segs = opts.segments
  const rings = 4 // 0=inner foot, 1=lower slope, 2=ridge crest, 3=outer backskirt
  const stride = segs + 1
  const vCount = (rings + 1) * stride
  const positions = new Float32Array(vCount * 3)
  const colors = new Float32Array(vCount * 3)
  const indices: number[] = []

  const cBase = new THREE.Color(opts.baseColorHex)
  const cMid = new THREE.Color(opts.midColorHex)
  const cPeak = new THREE.Color(opts.peakColorHex)
  const cAccent = opts.accentColorHex ? new THREE.Color(opts.accentColorHex) : null
  const tmp = new THREE.Color()

  // 更宽广平缓的山麓坡度，避免陡峭“火山口”边缘感
  const rFracs = [0.0, 0.28, 0.54, 0.8, 1.0]
  const hFracs = [0.0, 0.36, 1.0, 0.46, 0.0]
  const radialSpan = Math.max(8, opts.outerRadius - opts.innerRadius)

  for (let r = 0; r <= rings; r += 1) {
    const rf = rFracs[r]
    const hf = hFracs[r]
    for (let i = 0; i <= segs; i += 1) {
      const u = i / segs
      const ang = u * TAU
      const peakH = Math.max(0.0, opts.peakFn(ang))
      // 自然的非圆形山脚蜿蜒起伏，消除几何正圆环感
      const meander =
        Math.sin(ang * 2 + 0.5) * (radialSpan * 0.22) +
        Math.cos(ang * 3 - 0.9) * (radialSpan * 0.16)
      const radJitter =
        r === 2
          ? Math.sin(ang * 7 + 1.3) * (radialSpan * 0.14) + Math.cos(ang * 11) * (radialSpan * 0.08)
          : r === 1
            ? Math.sin(ang * 5 + 0.6) * (radialSpan * 0.1)
            : 0
      const rad = THREE.MathUtils.lerp(opts.innerRadius, opts.outerRadius, rf) + meander + radJitter
      const y = opts.baseY + peakH * hf
      const idx = r * stride + i
      positions[idx * 3] = Math.cos(ang) * rad
      positions[idx * 3 + 1] = y
      positions[idx * 3 + 2] = Math.sin(ang) * rad

      if (hf < 0.5) {
        tmp.copy(cBase).lerp(cMid, hf * 2)
      } else {
        tmp.copy(cMid).lerp(cPeak, (hf - 0.5) * 2)
      }
      if (cAccent && opts.accentMixFn) {
        const am = clamp(opts.accentMixFn(ang, hf), 0, 1)
        if (am > 0.001) tmp.lerp(cAccent, am)
      }
      colors[idx * 3] = tmp.r
      colors[idx * 3 + 1] = tmp.g
      colors[idx * 3 + 2] = tmp.b
    }
  }

  for (let r = 0; r < rings; r += 1) {
    for (let i = 0; i < segs; i += 1) {
      const a = r * stride + i
      const b = a + 1
      const c = a + stride
      const d = c + 1
      indices.push(a, b, c, b, d, c)
    }
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  geo.setIndex(indices)
  geo.computeVertexNormals()

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.94,
    metalness: 0.02,
    flatShading: opts.flatShading ?? false,
    side: THREE.DoubleSide,
    fog: true,
  })
  const mesh = new THREE.Mesh(geo, mat)
  mesh.castShadow = false
  mesh.receiveShadow = false
  return mesh
}

/** 构造共享缓存（纹理、材质、复用几何体） */
function getWestCache(): WestSharedCache {
  if (westCache) return westCache

  // 1. 程序化纹理：白桦树皮（纯白底 + 黑色横向皮孔与斑驳纹理）
  const birchTex = makeProceduralTexture(
    256,
    256,
    (ctx, w, h) => {
      const grad = ctx.createLinearGradient(0, 0, w, 0)
      grad.addColorStop(0, '#f4f0e8')
      grad.addColorStop(0.5, '#fbf9f4')
      grad.addColorStop(1, '#ede7db')
      ctx.fillStyle = grad
      ctx.fillRect(0, 0, w, h)
      // 柔和横向浅灰环带
      for (let i = 0; i < 48; i += 1) {
        const y = (i * 5.7) % h
        ctx.fillStyle = i % 3 === 0 ? 'rgba(135,126,114,0.28)' : 'rgba(170,160,145,0.18)'
        ctx.fillRect(0, y, w, 2 + (i % 3))
      }
      // 经典白桦黑色横向皮孔与树疤
      for (let i = 0; i < 64; i += 1) {
        const sx = (i * 73 + 17) % w
        const sy = (i * 39 + 11) % h
        const sw = 18 + ((i * 29) % 44)
        const sh = 2.5 + (i % 4) * 1.4
        ctx.fillStyle = i % 5 === 0 ? '#24201c' : '#3a342d'
        ctx.fillRect(sx, sy, sw, sh)
        if (sx + sw > w) ctx.fillRect(sx - w, sy, sw, sh)
      }
    },
    { repeatX: 1, repeatY: 2 },
  )

  // 2. 程序化纹理：金黄多孔钙华石池埂
  const travertineTex = makeProceduralTexture(
    256,
    256,
    (ctx, w, h) => {
      ctx.fillStyle = '#d9b56a'
      ctx.fillRect(0, 0, w, h)
      for (let y = 0; y < h; y += 6) {
        const tone = Math.sin(y * 0.14) * 16
        ctx.fillStyle = `rgb(${212 + tone}, ${176 + tone * 0.8}, ${102 + tone * 0.6})`
        ctx.fillRect(0, y, w, 6)
      }
      for (let i = 0; i < 120; i += 1) {
        const x = (i * 61) % w
        const y = (i * 37) % h
        ctx.fillStyle = i % 2 === 0 ? 'rgba(255,244,208,0.28)' : 'rgba(138,104,52,0.22)'
        ctx.beginPath()
        ctx.ellipse(x, y, 10 + (i % 14), 2.5 + (i % 3), 0, 0, TAU)
        ctx.fill()
      }
    },
    { repeatX: 3, repeatY: 2 },
  )

  // 3. 程序化纹理：藏式彩绘木雕檐带（朱红/青绿/金莲云纹）
  const tibetanWoodTex = makeProceduralTexture(
    256,
    128,
    (ctx, w, h) => {
      ctx.fillStyle = '#9b2420'
      ctx.fillRect(0, 0, w, h)
      ctx.fillStyle = '#e8b944'
      ctx.fillRect(0, 0, w, 14)
      ctx.fillRect(0, h - 14, w, 14)
      ctx.fillStyle = '#147a74'
      ctx.fillRect(0, 22, w, 26)
      ctx.fillStyle = '#1e4282'
      ctx.fillRect(0, h - 48, w, 26)
      for (let x = 16; x < w; x += 32) {
        ctx.fillStyle = '#f8d25a'
        ctx.beginPath()
        ctx.arc(x, h * 0.5, 11, 0, TAU)
        ctx.fill()
        ctx.fillStyle = '#c83028'
        ctx.beginPath()
        ctx.arc(x, h * 0.5, 6, 0, TAU)
        ctx.fill()
      }
    },
    { repeatX: 2, repeatY: 1 },
  )

  // 4. 程序化纹理：黄土高原赤红层状沉积岩层
  const loessStrataTex = makeProceduralTexture(
    256,
    256,
    (ctx, w, h) => {
      const bands = [
        '#b65b2d',
        '#c97438',
        '#9f4620',
        '#d48d4a',
        '#8c3b1b',
        '#bd6530',
        '#c77f3f',
        '#994422',
      ]
      const bh = h / bands.length
      for (let i = 0; i < bands.length; i += 1) {
        ctx.fillStyle = bands[i]
        ctx.fillRect(0, i * bh, w, bh + 1)
        ctx.fillStyle = 'rgba(65, 24, 10, 0.25)'
        ctx.fillRect(0, (i + 1) * bh - 3, w, 3)
      }
      for (let i = 0; i < 160; i += 1) {
        const x = (i * 53) % w
        const y = (i * 29) % h
        ctx.fillStyle = i % 2 === 0 ? 'rgba(245,200,130,0.16)' : 'rgba(78,30,12,0.18)'
        ctx.fillRect(x, y, 22 + (i % 24), 2 + (i % 3))
      }
    },
    { repeatX: 3, repeatY: 2 },
  )

  // 5. 程序化纹理：陕北窑洞暖光白格拱窗
  const yaodongWindowTex = makeProceduralTexture(256, 256, (ctx, w, h) => {
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.55, 12, w * 0.5, h * 0.55, w * 0.55)
    grad.addColorStop(0, '#fff7cc')
    grad.addColorStop(0.55, '#f6c25b')
    grad.addColorStop(1, '#c87228')
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#f5f1e6'
    ctx.lineWidth = 8
    for (let x = 32; x < w; x += 48) {
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, h)
      ctx.stroke()
    }
    for (let y = 32; y < h; y += 42) {
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(w, y)
      ctx.stroke()
    }
    // 窗花红剪纸菱形点缀
    ctx.fillStyle = 'rgba(206, 38, 32, 0.85)'
    ctx.beginPath()
    ctx.moveTo(w * 0.5, h * 0.36)
    ctx.lineTo(w * 0.62, h * 0.5)
    ctx.lineTo(w * 0.5, h * 0.64)
    ctx.lineTo(w * 0.38, h * 0.5)
    ctx.closePath()
    ctx.fill()
  })

  // 6. 程序化纹理：「跃龙门」金字石牌坊匾额
  const longmenPlaqueTex = makeProceduralTexture(512, 160, (ctx, w, h) => {
    ctx.fillStyle = '#251510'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#f4c54d'
    ctx.lineWidth = 10
    ctx.strokeRect(10, 10, w - 20, h - 20)
    ctx.strokeStyle = '#b45309'
    ctx.lineWidth = 3
    ctx.strokeRect(20, 20, w - 40, h - 40)
    ctx.fillStyle = '#ffd966'
    ctx.font = 'bold 88px "STKaiti", "KaiTi", "Songti SC", serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('跃 龙 门', w * 0.5, h * 0.53)
  })

  // 7. 程序化纹理：哈萨克毡房红蓝民族几何彩纹围带
  const kazakhBandTex = makeProceduralTexture(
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
        ctx.moveTo(x + 16, 38)
        ctx.lineTo(x + 23, h * 0.5)
        ctx.lineTo(x + 16, h - 38)
        ctx.lineTo(x + 9, h * 0.5)
        ctx.closePath()
        ctx.fill()
      }
    },
    { repeatX: 5, repeatY: 1 },
  )

  // 8. 程序化纹理：哈萨克毡房前彩纹毛毯
  const yurtRugTex = makeProceduralTexture(256, 256, (ctx, w, h) => {
    ctx.fillStyle = '#991b1b'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 12
    ctx.strokeRect(14, 14, w - 28, h - 28)
    ctx.strokeStyle = '#1e40af'
    ctx.lineWidth = 8
    ctx.strokeRect(32, 32, w - 64, h - 64)
    ctx.fillStyle = '#fef3c7'
    ctx.beginPath()
    ctx.moveTo(w * 0.5, 48)
    ctx.lineTo(w - 48, h * 0.5)
    ctx.lineTo(w * 0.5, h - 48)
    ctx.lineTo(48, h * 0.5)
    ctx.closePath()
    ctx.fill()
    ctx.fillStyle = '#1d4ed8'
    ctx.beginPath()
    ctx.moveTo(w * 0.5, 76)
    ctx.lineTo(w - 76, h * 0.5)
    ctx.lineTo(w * 0.5, h - 76)
    ctx.lineTo(76, h * 0.5)
    ctx.closePath()
    ctx.fill()
    ctx.fillStyle = '#f59e0b'
    ctx.beginPath()
    ctx.arc(w * 0.5, h * 0.5, 22, 0, TAU)
    ctx.fill()
  })

  // 灯笼旋转体
  const lanternPts = [
    new THREE.Vector2(0.02, -0.22),
    new THREE.Vector2(0.11, -0.18),
    new THREE.Vector2(0.17, -0.07),
    new THREE.Vector2(0.18, 0.0),
    new THREE.Vector2(0.17, 0.08),
    new THREE.Vector2(0.11, 0.18),
    new THREE.Vector2(0.02, 0.22),
  ]
  const lanternBodyGeo = new THREE.LatheGeometry(lanternPts, 12)

  // 多层扇贝云杉几何（5 层自然下垂枝叶 + 对应雪冠）
  const spruceTierGeos = [
    createScallopedSpruceTierGeometry(1.18, 0.34, 1.08, 7, 0.11, 0.22),
    createScallopedSpruceTierGeometry(0.98, 0.26, 0.96, 7, 0.37, 0.19),
    createScallopedSpruceTierGeometry(0.78, 0.2, 0.86, 6, 0.63, 0.16),
    createScallopedSpruceTierGeometry(0.56, 0.14, 0.76, 6, 0.89, 0.13),
    createScallopedSpruceTierGeometry(0.36, 0.04, 0.68, 5, 1.21, 0.09),
  ] as const

  const spruceSnowGeos = [
    createScallopedSpruceTierGeometry(1.06, 0.3, 0.34, 7, 0.11, 0.16),
    createScallopedSpruceTierGeometry(0.88, 0.24, 0.32, 7, 0.37, 0.14),
    createScallopedSpruceTierGeometry(0.7, 0.18, 0.3, 6, 0.63, 0.12),
    createScallopedSpruceTierGeometry(0.5, 0.13, 0.28, 6, 0.89, 0.1),
    createScallopedSpruceTierGeometry(0.32, 0.04, 0.3, 5, 1.21, 0.07),
  ] as const

  const rainbowColors = ['#ef4444', '#f97316', '#facc15', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6']
  const rainbowMats = rainbowColors.map(
    (col) =>
      new THREE.MeshBasicMaterial({
        color: col,
        transparent: true,
        opacity: 0.26,
        side: THREE.DoubleSide,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
  )

  const prayerFlagColors = ['#2563eb', '#f8fafc', '#dc2626', '#16a34a', '#eab308']
  const prayerFlagMats = prayerFlagColors.map(
    (col) =>
      new THREE.MeshStandardMaterial({
        color: col,
        roughness: 0.72,
        side: THREE.DoubleSide,
      }),
  )

  westCache = {
    sphereUnit: new THREE.SphereGeometry(1, 14, 10),
    blobMed: createOrganicBlobGeometry(0.75, 0.42, 0.76, 0.22, 2),
    blobSoft: createOrganicBlobGeometry(0.62, 1.37, 0.82, 0.18, 2),
    rockGeoA: createOrganicBlobGeometry(0.68, 2.13, 0.58, 0.28, 1),
    rockGeoB: createOrganicBlobGeometry(0.52, 4.71, 0.66, 0.32, 1),
    waterfallStreakGeo: new THREE.PlaneGeometry(0.24, 0.86),
    mistSphereGeo: new THREE.IcosahedronGeometry(0.55, 1),
    mapleLeafGeo: createMapleLeafGeometry(),
    prayerFlagGeo: new THREE.PlaneGeometry(0.32, 0.26),
    spruceTierGeos,
    spruceSnowGeos,
    iceShardGeo: new THREE.OctahedronGeometry(0.42, 0),
    sparkleGeo: new THREE.OctahedronGeometry(0.085, 0),
    bladderGeo: new THREE.SphereGeometry(0.23, 10, 8),
    lanternBodyGeo,
    lanternCapGeo: new THREE.CylinderGeometry(0.11, 0.12, 0.05, 10),

    // 九寨沟材质
    travertineRimMat: new THREE.MeshStandardMaterial({
      color: '#e0bc72',
      map: travertineTex,
      roughness: 0.72,
      metalness: 0.04,
    }),
    travertineBedMat: new THREE.MeshStandardMaterial({
      color: '#d4b468',
      roughness: 0.85,
      metalness: 0.02,
    }),
    jiuzhaiWaterDeepMat: new THREE.MeshStandardMaterial({
      color: '#0e9f9c',
      emissive: '#0c7e8c',
      emissiveIntensity: 0.34,
      roughness: 0.1,
      metalness: 0.12,
      transparent: true,
      opacity: 0.86,
    }),
    jiuzhaiWaterMidMat: new THREE.MeshStandardMaterial({
      color: '#18c5d0',
      emissive: '#109fb8',
      emissiveIntensity: 0.38,
      roughness: 0.09,
      metalness: 0.12,
      transparent: true,
      opacity: 0.84,
    }),
    jiuzhaiWaterAquaMat: new THREE.MeshStandardMaterial({
      color: '#2de0c8',
      emissive: '#18b5a8',
      emissiveIntensity: 0.4,
      roughness: 0.08,
      metalness: 0.1,
      transparent: true,
      opacity: 0.8,
    }),
    jiuzhaiWaterMintMat: new THREE.MeshStandardMaterial({
      color: '#5cf0da',
      emissive: '#2bc9be',
      emissiveIntensity: 0.42,
      roughness: 0.07,
      metalness: 0.1,
      transparent: true,
      opacity: 0.76,
    }),
    jiuzhaiFallVeilMat: new THREE.MeshStandardMaterial({
      color: '#e0fcfb',
      emissive: '#a5f3fc',
      emissiveIntensity: 0.45,
      roughness: 0.18,
      transparent: true,
      opacity: 0.68,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
    jiuzhaiFoamStreakMat: new THREE.MeshBasicMaterial({
      color: '#f5fffe',
      transparent: true,
      opacity: 0.86,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
    mistSoftMat: new THREE.MeshBasicMaterial({
      color: '#ecfeff',
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
    }),
    tibetanWoodMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: tibetanWoodTex,
      roughness: 0.56,
      metalness: 0.08,
    }),
    tibetanRedMat: new THREE.MeshStandardMaterial({
      color: '#a8221e',
      roughness: 0.52,
      metalness: 0.06,
    }),
    tibetanGoldMat: new THREE.MeshStandardMaterial({
      color: '#eab308',
      emissive: '#92400e',
      emissiveIntensity: 0.16,
      roughness: 0.3,
      metalness: 0.58,
    }),
    tibetanSlateRoofMat: new THREE.MeshStandardMaterial({
      color: '#344154',
      roughness: 0.68,
      metalness: 0.12,
    }),
    birchBarkMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: birchTex,
      roughness: 0.78,
      metalness: 0.02,
    }),
    darkBarkMat: new THREE.MeshStandardMaterial({
      color: '#4e3524',
      roughness: 0.9,
    }),
    mapleCrimsonMat: new THREE.MeshStandardMaterial({
      color: '#c42424',
      roughness: 0.74,
    }),
    mapleScarletMat: new THREE.MeshStandardMaterial({
      color: '#e44b2b',
      roughness: 0.72,
    }),
    mapleBurntMat: new THREE.MeshStandardMaterial({
      color: '#f27824',
      roughness: 0.72,
    }),
    birchGoldMat: new THREE.MeshStandardMaterial({
      color: '#f4c532',
      emissive: '#854d0e',
      emissiveIntensity: 0.1,
      roughness: 0.7,
    }),
    birchAmberMat: new THREE.MeshStandardMaterial({
      color: '#e49b1e',
      roughness: 0.72,
    }),
    alpineFirMat: new THREE.MeshStandardMaterial({
      color: '#255c42',
      roughness: 0.84,
    }),
    alpineFirDeepMat: new THREE.MeshStandardMaterial({
      color: '#1b4736',
      roughness: 0.86,
    }),
    sunkenLogMat: new THREE.MeshStandardMaterial({
      color: '#9b8d72',
      roughness: 0.82,
    }),
    mossMat: new THREE.MeshStandardMaterial({
      color: '#4d8c40',
      roughness: 0.88,
    }),
    prayerFlagMats,
    pandaRussetMat: new THREE.MeshStandardMaterial({
      color: '#c85322',
      roughness: 0.72,
    }),
    pandaDarkMat: new THREE.MeshStandardMaterial({
      color: '#2a1b14',
      roughness: 0.76,
    }),
    pandaCreamMat: new THREE.MeshStandardMaterial({
      color: '#fbf2e0',
      roughness: 0.68,
    }),
    pandaEyeMat: new THREE.MeshStandardMaterial({
      color: '#141010',
      roughness: 0.12,
      metalness: 0.2,
    }),

    // 黄河材质
    loessStrataMat: new THREE.MeshStandardMaterial({
      color: '#d98a50',
      map: loessStrataTex,
      roughness: 0.88,
      metalness: 0.02,
    }),
    loessDarkRockMat: new THREE.MeshStandardMaterial({
      color: '#7c391a',
      roughness: 0.9,
    }),
    loessShrubMat: new THREE.MeshStandardMaterial({
      color: '#6b7e34',
      roughness: 0.86,
    }),
    hukouFallMat: new THREE.MeshStandardMaterial({
      color: '#f5be52',
      emissive: '#d97706',
      emissiveIntensity: 0.36,
      roughness: 0.22,
      transparent: true,
      opacity: 0.86,
      side: THREE.DoubleSide,
    }),
    hukouFoamMat: new THREE.MeshBasicMaterial({
      color: '#fff8df',
      transparent: true,
      opacity: 0.88,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
    hukouMistMat: new THREE.MeshBasicMaterial({
      color: '#ffefd0',
      transparent: true,
      opacity: 0.32,
      depthWrite: false,
    }),
    rainbowMats,
    yaodongWhitewashMat: new THREE.MeshStandardMaterial({
      color: '#f2e8d4',
      roughness: 0.86,
    }),
    yaodongBrickMat: new THREE.MeshStandardMaterial({
      color: '#69727e',
      roughness: 0.84,
    }),
    yaodongWindowMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: yaodongWindowTex,
      emissive: '#ffb84d',
      emissiveMap: yaodongWindowTex,
      emissiveIntensity: 0.9,
      roughness: 0.35,
    }),
    redLanternMat: new THREE.MeshStandardMaterial({
      color: '#dc2626',
      emissive: '#ef4444',
      emissiveIntensity: 0.82,
      roughness: 0.34,
    }),
    cornGoldMat: new THREE.MeshStandardMaterial({
      color: '#facc15',
      roughness: 0.6,
    }),
    chiliRedMat: new THREE.MeshStandardMaterial({
      color: '#dc2626',
      roughness: 0.48,
    }),
    waterwheelWoodMat: new THREE.MeshStandardMaterial({
      color: '#784824',
      roughness: 0.78,
    }),
    waterwheelDarkMat: new THREE.MeshStandardMaterial({
      color: '#4c2c16',
      roughness: 0.84,
    }),
    bambooScoopMat: new THREE.MeshStandardMaterial({
      color: '#b48a46',
      roughness: 0.68,
    }),
    paifangStoneMat: new THREE.MeshStandardMaterial({
      color: '#d8cfc0',
      roughness: 0.78,
    }),
    paifangCarvedMat: new THREE.MeshStandardMaterial({
      color: '#b8aa96',
      roughness: 0.8,
    }),
    paifangGoldTileMat: new THREE.MeshStandardMaterial({
      color: '#eab308',
      emissive: '#b45309',
      emissiveIntensity: 0.2,
      roughness: 0.28,
      metalness: 0.45,
    }),
    longmenPlaqueMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: longmenPlaqueTex,
      emissive: '#ca8a04',
      emissiveIntensity: 0.16,
      roughness: 0.42,
    }),
    sheepskinMat: new THREE.MeshStandardMaterial({
      color: '#e8d4b0',
      roughness: 0.64,
    }),

    // 赛里木湖材质
    boardwalkPlankMat: new THREE.MeshStandardMaterial({
      color: '#b58452',
      roughness: 0.78,
    }),
    boardwalkPostMat: new THREE.MeshStandardMaterial({
      color: '#6e4a2b',
      roughness: 0.84,
    }),
    lighthouseWhiteMat: new THREE.MeshStandardMaterial({
      color: '#f8fafc',
      roughness: 0.48,
    }),
    lighthouseBlueMat: new THREE.MeshStandardMaterial({
      color: '#1d4ed8',
      roughness: 0.42,
      metalness: 0.08,
    }),
    lighthouseGlassMat: new THREE.MeshStandardMaterial({
      color: '#fef9c3',
      emissive: '#fde047',
      emissiveIntensity: 1.25,
      roughness: 0.12,
      metalness: 0.1,
      transparent: true,
      opacity: 0.88,
    }),
    lighthouseHaloMat: new THREE.MeshBasicMaterial({
      color: '#fde68a',
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
    yurtFeltMat: new THREE.MeshStandardMaterial({
      color: '#f7f4ec',
      roughness: 0.86,
    }),
    yurtBandMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: kazakhBandTex,
      roughness: 0.76,
    }),
    yurtDoorMat: new THREE.MeshStandardMaterial({
      color: '#9f2a1f',
      roughness: 0.56,
    }),
    yurtRugMat: new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: yurtRugTex,
      roughness: 0.88,
    }),
    smokeMat: new THREE.MeshBasicMaterial({
      color: '#f1f5f9',
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
    }),
    tianshanSpruceMat: new THREE.MeshStandardMaterial({
      color: '#1e523a',
      roughness: 0.84,
    }),
    tianshanSnowMat: new THREE.MeshStandardMaterial({
      color: '#f4f9ff',
      roughness: 0.62,
    }),
    wildflowerGoldMat: new THREE.MeshStandardMaterial({
      color: '#facc15',
      emissive: '#ca8a04',
      emissiveIntensity: 0.14,
      roughness: 0.62,
    }),
    wildflowerAmberMat: new THREE.MeshStandardMaterial({
      color: '#fb923c',
      roughness: 0.64,
    }),
    wildflowerVioletMat: new THREE.MeshStandardMaterial({
      color: '#a78bfa',
      roughness: 0.66,
    }),
    wildflowerStemMat: new THREE.MeshStandardMaterial({
      color: '#3f7e3c',
      roughness: 0.84,
    }),
    blueIceMat: new THREE.MeshStandardMaterial({
      color: '#7dd3fc',
      emissive: '#0284c7',
      emissiveIntensity: 0.34,
      roughness: 0.09,
      metalness: 0.14,
      transparent: true,
      opacity: 0.74,
    }),
    iceSparkleMat: new THREE.MeshBasicMaterial({
      color: '#e0f2fe',
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
    }),
    alpineBoulderMat: new THREE.MeshStandardMaterial({
      color: '#8c949e',
      roughness: 0.88,
    }),
  }

  return westCache
}

// ============================================================================
// 共享植物与小饰件装配工具（彻底告别单球/单圆锥塑料感）
// ============================================================================

/** 多簇错落有机落叶树（弯曲树干 + 2-3 分枝 + 5-7 簇不规则彩叶冠） */
function createOrganicBroadleafTree(opts: {
  cache: WestSharedCache
  trunkMat: THREE.Material
  canopyMats: readonly THREE.Material[]
  height: number
  leanX: number
  leanZ: number
  seed: number
  sways: SwayAnim[]
}): THREE.Group {
  const { cache, trunkMat, canopyMats, height, leanX, leanZ, seed, sways } = opts
  const root = new THREE.Group()

  const trunkCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.15, 0),
    new THREE.Vector3(leanX * 0.35, height * 0.36, leanZ * 0.35),
    new THREE.Vector3(leanX * 0.78, height * 0.72, leanZ * 0.78),
    new THREE.Vector3(leanX, height, leanZ),
  ])
  const rBase = 0.14 + height * 0.022
  const rTop = rBase * 0.38
  const trunkMesh = new THREE.Mesh(
    createTaperedBranchGeometry(trunkCurve, 7, 6, rBase, rTop),
    trunkMat,
  )
  root.add(trunkMesh)

  // 2 根向外舒展的弯曲分枝
  const branchOffsets: Array<[number, number, number]> = [
    [Math.cos(seed * 7.1) * 0.75, height * 0.26, Math.sin(seed * 7.1) * 0.75],
    [Math.cos(seed * 7.1 + 2.3) * 0.72, height * 0.32, Math.sin(seed * 7.1 + 2.3) * 0.72],
  ]
  for (let b = 0; b < branchOffsets.length; b += 1) {
    const startT = 0.56 + b * 0.14
    const p0 = trunkCurve.getPointAt(startT)
    const [bx, by, bz] = branchOffsets[b]
    const bCurve = new THREE.CatmullRomCurve3([
      p0,
      new THREE.Vector3(p0.x + bx * 0.5, p0.y + by * 0.55, p0.z + bz * 0.5),
      new THREE.Vector3(p0.x + bx, p0.y + by, p0.z + bz),
    ])
    root.add(
      new THREE.Mesh(
        createTaperedBranchGeometry(bCurve, 4, 5, rTop * 1.15, rTop * 0.42),
        trunkMat,
      ),
    )
  }

  // 多簇错落有机树冠容器（挂载轻拂风动）
  const crown = new THREE.Group()
  crown.position.set(leanX, height * 0.92, leanZ)
  root.add(crown)

  const clusterSpecs: Array<[number, number, number, number, number]> = [
    [0.0, 0.36, 0.0, 1.05, 0],
    [-0.58, 0.08, 0.32, 0.86, 1],
    [0.56, 0.12, -0.26, 0.84, 2],
    [0.24, 0.54, 0.42, 0.72, 1],
    [-0.36, 0.42, -0.44, 0.74, 0],
    [0.54, -0.14, 0.38, 0.66, 2],
    [-0.22, -0.1, 0.58, 0.62, 1],
  ]
  const crownScale = 0.68 + height * 0.12
  for (let i = 0; i < clusterSpecs.length; i += 1) {
    const [cx, cy, cz, sc, matIdx] = clusterSpecs[i]
    const geo = i % 2 === 0 ? cache.blobMed : cache.blobSoft
    const mat = canopyMats[matIdx % canopyMats.length]
    const puff = new THREE.Mesh(geo, mat)
    puff.position.set(cx * crownScale, cy * crownScale, cz * crownScale)
    const sx = sc * crownScale * (0.9 + ((i * 37) % 10) * 0.025)
    const sy = sc * crownScale * (0.74 + ((i * 23) % 10) * 0.022)
    const sz = sc * crownScale * (0.88 + ((i * 41) % 10) * 0.024)
    puff.scale.set(sx, sy, sz)
    puff.rotation.set(seed * 3 + i * 0.7, seed * 5 + i * 1.1, i * 0.4)
    crown.add(puff)
  }

  sways.push({
    obj: crown,
    baseRotX: 0,
    baseRotY: 0,
    baseRotZ: 0,
    ampX: 0.032,
    ampY: 0.014,
    ampZ: 0.038,
    speed: 1.15 + (seed % 1) * 0.45,
    phase: seed * 11.3,
  })

  return root
}

/** 多层级自然枝叶覆雪云杉/冷杉（5 层扇贝垂枝 + 局部覆雪） */
function createLayeredSpruceTree(opts: {
  cache: WestSharedCache
  foliageMat: THREE.Material
  snowy: boolean
  scale: number
  seed: number
  sways: SwayAnim[]
}): THREE.Group {
  const { cache, foliageMat, snowy, scale, seed, sways } = opts
  const root = new THREE.Group()

  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.08 * scale, 0.17 * scale, 2.5 * scale, 7),
    cache.darkBarkMat,
  )
  trunk.position.y = 1.15 * scale
  root.add(trunk)

  const tiersGroup = new THREE.Group()
  root.add(tiersGroup)

  const tierHeights = [1.05, 1.72, 2.34, 2.9, 3.4]
  for (let i = 0; i < cache.spruceTierGeos.length; i += 1) {
    const y = tierHeights[i] * scale
    const rotY = seed * 6.28 + i * 1.25
    const tiltX = Math.sin(seed * 9 + i) * 0.045
    const tiltZ = Math.cos(seed * 7 + i) * 0.045

    const bough = new THREE.Mesh(cache.spruceTierGeos[i], foliageMat)
    bough.position.y = y
    bough.scale.setScalar(scale)
    bough.rotation.set(tiltX, rotY, tiltZ)
    tiersGroup.add(bough)

    if (snowy) {
      const snowCap = new THREE.Mesh(cache.spruceSnowGeos[i], cache.tianshanSnowMat)
      snowCap.position.y = y + 0.24 * scale
      snowCap.scale.setScalar(scale * 0.96)
      snowCap.rotation.set(tiltX, rotY, tiltZ)
      tiersGroup.add(snowCap)
    }
  }

  sways.push({
    obj: tiersGroup,
    baseRotX: 0,
    baseRotY: 0,
    baseRotZ: 0,
    ampX: 0.022,
    ampY: 0.008,
    ampZ: 0.026,
    speed: 0.95 + (seed % 1) * 0.35,
    phase: seed * 13.7,
  })

  return root
}

/** 精致中式/藏式挂灯笼（带摇摆枢轴） */
function createHangingLantern(
  cache: WestSharedCache,
  bodyMat: THREE.Material,
  scale = 1,
): THREE.Group {
  const pivot = new THREE.Group()
  const cord = new THREE.Mesh(
    new THREE.CylinderGeometry(0.012 * scale, 0.012 * scale, 0.18 * scale, 5),
    cache.tibetanGoldMat,
  )
  cord.position.y = -0.09 * scale
  pivot.add(cord)

  const body = new THREE.Mesh(cache.lanternBodyGeo, bodyMat)
  body.position.y = -0.34 * scale
  body.scale.setScalar(scale)
  pivot.add(body)

  const topCap = new THREE.Mesh(cache.lanternCapGeo, cache.tibetanGoldMat)
  topCap.position.y = -0.16 * scale
  topCap.scale.setScalar(scale)
  pivot.add(topCap)

  const botCap = new THREE.Mesh(cache.lanternCapGeo, cache.tibetanGoldMat)
  botCap.position.y = -0.52 * scale
  botCap.scale.setScalar(scale * 0.9)
  pivot.add(botCap)

  const tassel = new THREE.Mesh(
    new THREE.CylinderGeometry(0.024 * scale, 0.008 * scale, 0.16 * scale, 6),
    cache.tibetanGoldMat,
  )
  tassel.position.y = -0.62 * scale
  pivot.add(tassel)

  return pivot
}

/** 在场景自然岸边安放微笑/招手小 Biu（严格使用当地特色帽饰） */
function addScenicBiu(opts: {
  group: THREE.Group
  blobs: ScenicBlobActor[]
  mats: AtollMaterialLibrary
  color: string
  hat: BiuBlobHat
  x: number
  y: number
  z: number
  rotY: number
  scale?: number
  seed: number
  waveArm?: 'left' | 'right' | 'both'
  lanternCache?: WestSharedCache
  lanternMat?: THREE.Material
}): BiuBlobRig {
  const rig = createBiuBlobCharacter({
    color: opts.color,
    hat: opts.hat,
    mats: opts.mats,
    scale: opts.scale ?? 0.96,
    seed: opts.seed,
  })
  rig.root.position.set(opts.x, opts.y, opts.z)
  rig.root.rotation.y = opts.rotY
  opts.group.add(rig.root)

  // 可选：小手提一盏迷你暖光灯笼，添东方烟火气
  if (opts.lanternCache && opts.lanternMat) {
    const miniLantern = createHangingLantern(opts.lanternCache, opts.lanternMat, 0.52)
    miniLantern.position.set(0.08, -0.02, 0.16)
    rig.rightArmPivot.add(miniLantern)
  }

  opts.blobs.push({
    rig,
    baseY: opts.y,
    baseRotY: opts.rotY,
    phase: opts.seed * 7.3,
    speed: 2.15 + (opts.seed % 1) * 0.55,
    waveArm: opts.waveArm ?? 'right',
  })
  return rig
}

// ============================================================================
// 1. 💧 四川 · 九寨沟 · 珍珠滩钙华彩池与秋日彩林
// ============================================================================

/** 生成非圆形有机肾形/新月形钙华池轮廓 THREE.Shape */
function createKidneyPoolShape(
  halfW: number,
  halfD: number,
  seed: number,
  inset = 0,
): THREE.Shape {
  const pts: THREE.Vector2[] = []
  const segs = 40
  const rx = Math.max(0.4, halfW - inset)
  const rz = Math.max(0.35, halfD - inset)
  for (let i = 0; i < segs; i += 1) {
    const ang = (i / segs) * TAU
    const ca = Math.cos(ang)
    const sa = Math.sin(ang)
    // 有机多瓣肾形：前缘（sa > 0）微向外鼓出成圆润叠水弧，后缘微内凹贴合山谷
    const kidneyBend = sa < 0 ? 0.82 + 0.14 * Math.abs(ca) : 1.06 + 0.08 * Math.sin(ang * 2 + seed)
    const scallop =
      1 +
      0.085 * Math.sin(ang * 3 + seed * 5.1) +
      0.048 * Math.cos(ang * 5 + seed * 8.3) +
      0.025 * Math.sin(ang * 7 + seed * 3.7)
    const x = ca * rx * scallop
    const y = sa * rz * kidneyBend * scallop + Math.cos(ang * 2) * 0.14 * rz * (sa > 0 ? 1 : 0.4)
    pts.push(new THREE.Vector2(x, y))
  }
  const shape = new THREE.Shape(pts)
  shape.closePath()
  return shape
}

/** 构造九寨沟呆萌 3D 小熊猫（歪头 + 摇蓬松环纹大尾巴） */
function createCuteRedPanda(
  cache: WestSharedCache,
  sways: SwayAnim[],
): THREE.Group {
  const panda = new THREE.Group()

  // 1. 圆润栗红色身体（伏在青苔倒木上）
  const torso = new THREE.Mesh(cache.sphereUnit, cache.pandaRussetMat)
  torso.scale.set(0.36, 0.27, 0.48)
  torso.position.set(0, 0.24, 0)
  panda.add(torso)

  // 深巧克力色腹毛
  const belly = new THREE.Mesh(cache.sphereUnit, cache.pandaDarkMat)
  belly.scale.set(0.28, 0.16, 0.38)
  belly.position.set(0, 0.14, 0.02)
  panda.add(belly)

  // 四只深褐短爪搭在倒木两侧
  const pawPositions: Array<[number, number, number, number]> = [
    [-0.24, 0.11, 0.25, 0.28],
    [0.24, 0.11, 0.25, -0.28],
    [-0.25, 0.11, -0.22, -0.18],
    [0.25, 0.11, -0.22, 0.18],
  ]
  for (const [px, py, pz, rz] of pawPositions) {
    const paw = new THREE.Mesh(cache.sphereUnit, cache.pandaDarkMat)
    paw.scale.set(0.11, 0.14, 0.12)
    paw.position.set(px, py, pz)
    paw.rotation.z = rz
    panda.add(paw)
  }

  // 2. 可歪头动画的呆萌脑袋枢轴
  const headPivot = new THREE.Group()
  headPivot.position.set(0, 0.36, 0.38)
  panda.add(headPivot)

  const head = new THREE.Mesh(cache.sphereUnit, cache.pandaRussetMat)
  head.scale.set(0.28, 0.24, 0.25)
  headPivot.add(head)

  // 奶白双颊与吻部
  const muzzle = new THREE.Mesh(cache.sphereUnit, cache.pandaCreamMat)
  muzzle.scale.set(0.16, 0.11, 0.13)
  muzzle.position.set(0, -0.04, 0.17)
  headPivot.add(muzzle)

  for (const side of [-1, 1]) {
    // 奶白颊毛
    const cheek = new THREE.Mesh(cache.sphereUnit, cache.pandaCreamMat)
    cheek.scale.set(0.11, 0.085, 0.09)
    cheek.position.set(side * 0.15, -0.04, 0.12)
    headPivot.add(cheek)

    // 标志性奶白眉点
    const brow = new THREE.Mesh(cache.sphereUnit, cache.pandaCreamMat)
    brow.scale.set(0.055, 0.036, 0.035)
    brow.position.set(side * 0.085, 0.105, 0.205)
    headPivot.add(brow)

    // 栗黑泪痕眼罩
    const tear = new THREE.Mesh(cache.sphereUnit, cache.pandaDarkMat)
    tear.scale.set(0.052, 0.065, 0.04)
    tear.position.set(side * 0.095, 0.01, 0.205)
    headPivot.add(tear)

    // 乌亮大圆眼
    const eye = new THREE.Mesh(cache.sphereUnit, cache.pandaEyeMat)
    eye.scale.set(0.038, 0.042, 0.036)
    eye.position.set(side * 0.095, 0.045, 0.222)
    headPivot.add(eye)

    // 白边栗色尖耳
    const earOuter = new THREE.Mesh(
      new THREE.ConeGeometry(0.085, 0.15, 7),
      cache.pandaCreamMat,
    )
    earOuter.position.set(side * 0.18, 0.19, 0.02)
    earOuter.rotation.set(0.12, 0, -side * 0.42)
    headPivot.add(earOuter)

    const earInner = new THREE.Mesh(
      new THREE.ConeGeometry(0.052, 0.11, 6),
      cache.pandaDarkMat,
    )
    earInner.position.set(side * 0.18, 0.185, 0.04)
    earInner.rotation.set(0.14, 0, -side * 0.42)
    headPivot.add(earInner)
  }

  // 黑亮小鼻头
  const nose = new THREE.Mesh(cache.sphereUnit, cache.pandaEyeMat)
  nose.scale.set(0.045, 0.034, 0.038)
  nose.position.set(0, -0.015, 0.285)
  headPivot.add(nose)

  sways.push({
    obj: headPivot,
    baseRotX: 0.06,
    baseRotY: 0.18,
    baseRotZ: 0.08,
    ampX: 0.06,
    ampY: 0.22,
    ampZ: 0.16,
    speed: 1.55,
    phase: 0.8,
  })

  // 3. 蓬松 7 节环纹大尾巴（左右惬意摇摆）
  const tailPivot = new THREE.Group()
  tailPivot.position.set(0, 0.22, -0.44)
  panda.add(tailPivot)

  for (let i = 0; i < 7; i += 1) {
    const t = i / 6
    const mat = i % 2 === 0 ? cache.pandaRussetMat : cache.pandaCreamMat
    const ring = new THREE.Mesh(cache.sphereUnit, mat)
    const r = 0.135 * (0.85 + Math.sin(t * Math.PI) * 0.36)
    ring.scale.set(r, r * 0.92, 0.12)
    ring.position.set(0, Math.sin(t * Math.PI * 0.8) * 0.08 - t * 0.04, -0.08 - i * 0.115)
    tailPivot.add(ring)
  }
  const tailTip = new THREE.Mesh(cache.sphereUnit, cache.pandaDarkMat)
  tailTip.scale.set(0.1, 0.095, 0.12)
  tailTip.position.set(0, 0.02, -0.84)
  tailPivot.add(tailTip)

  sways.push({
    obj: tailPivot,
    baseRotX: -0.14,
    baseRotY: 0,
    baseRotZ: 0,
    ampX: 0.04,
    ampY: 0.34,
    ampZ: 0.08,
    speed: 2.35,
    phase: 1.7,
  })

  return panda
}

/** 构造九寨沟藏式彩绘亭（重檐翘角 + 彩绘额枋 + 暖光吊灯） */
function createTibetanPavilion(
  cache: WestSharedCache,
  lanternMat: THREE.Material,
  sways: SwayAnim[],
): THREE.Group {
  const pav = new THREE.Group()

  // 石砌台基
  const plinth = new THREE.Mesh(
    new THREE.CylinderGeometry(1.65, 1.85, 0.36, 8),
    cache.travertineRimMat,
  )
  plinth.position.y = 0.18
  pav.add(plinth)

  // 木地板
  const deck = new THREE.Mesh(
    new THREE.CylinderGeometry(1.52, 1.56, 0.12, 8),
    cache.boardwalkPlankMat,
  )
  deck.position.y = 0.4
  pav.add(deck)

  // 4 根朱红漆木柱与雕花矮护栏
  const colDist = 1.06
  for (let i = 0; i < 4; i += 1) {
    const ang = (i / 4) * TAU + Math.PI * 0.25
    const cx = Math.cos(ang) * colDist
    const cz = Math.sin(ang) * colDist
    const col = new THREE.Mesh(
      new THREE.CylinderGeometry(0.085, 0.098, 2.05, 8),
      cache.tibetanRedMat,
    )
    col.position.set(cx, 1.46, cz)
    pav.add(col)

    // 柱础金环
    const baseRing = new THREE.Mesh(
      new THREE.CylinderGeometry(0.13, 0.15, 0.14, 8),
      cache.travertineRimMat,
    )
    baseRing.position.set(cx, 0.5, cz)
    pav.add(baseRing)

    // 4 边雕花彩栏（留正面向湖缺口）
    if (i !== 0) {
      const nextAng = ((i + 1) / 4) * TAU + Math.PI * 0.25
      const mx = (cx + Math.cos(nextAng) * colDist) * 0.5
      const mz = (cz + Math.sin(nextAng) * colDist) * 0.5
      const rail = new THREE.Mesh(new THREE.BoxGeometry(1.36, 0.08, 0.08), cache.tibetanRedMat)
      rail.position.set(mx, 0.96, mz)
      rail.rotation.y = -ang - Math.PI * 0.25
      pav.add(rail)
      const panel = new THREE.Mesh(new THREE.BoxGeometry(1.28, 0.34, 0.045), cache.tibetanWoodMat)
      panel.position.set(mx, 0.72, mz)
      panel.rotation.y = -ang - Math.PI * 0.25
      pav.add(panel)
    }
  }

  // 藏式彩绘额枋围带（贴藏式莲纹纹理）
  const frieze = new THREE.Mesh(
    new THREE.CylinderGeometry(1.26, 1.26, 0.34, 8, 1, true),
    cache.tibetanWoodMat,
  )
  frieze.position.y = 2.34
  pav.add(frieze)

  // 一层飞檐瓦顶（微凹曲面）
  const roofPts1 = [
    new THREE.Vector2(1.98, 0.02),
    new THREE.Vector2(1.62, 0.24),
    new THREE.Vector2(1.12, 0.62),
    new THREE.Vector2(0.58, 0.98),
  ]
  const roof1 = new THREE.Mesh(new THREE.LatheGeometry(roofPts1, 8), cache.tibetanSlateRoofMat)
  roof1.position.y = 2.46
  roof1.rotation.y = Math.PI / 8
  pav.add(roof1)

  // 二层重檐与金色宝顶
  const upperBand = new THREE.Mesh(
    new THREE.CylinderGeometry(0.68, 0.72, 0.3, 8),
    cache.tibetanRedMat,
  )
  upperBand.position.y = 3.42
  pav.add(upperBand)

  const roofPts2 = [
    new THREE.Vector2(1.18, 0.0),
    new THREE.Vector2(0.84, 0.22),
    new THREE.Vector2(0.42, 0.58),
    new THREE.Vector2(0.06, 0.88),
  ]
  const roof2 = new THREE.Mesh(new THREE.LatheGeometry(roofPts2, 8), cache.tibetanSlateRoofMat)
  roof2.position.y = 3.52
  roof2.rotation.y = Math.PI / 8
  pav.add(roof2)

  // 金色翘角檐饰与宝瓶顶刹
  const finial = new THREE.Mesh(
    new THREE.ConeGeometry(0.11, 0.44, 8),
    cache.tibetanGoldMat,
  )
  finial.position.y = 4.6
  pav.add(finial)
  const finialOrb = new THREE.Mesh(cache.sphereUnit, cache.tibetanGoldMat)
  finialOrb.scale.setScalar(0.11)
  finialOrb.position.y = 4.44
  pav.add(finialOrb)

  // 檐角 2 盏暖光藏风红灯笼
  for (let i = 0; i < 2; i += 1) {
    const ang = i === 0 ? Math.PI * 0.25 : Math.PI * 0.75
    const lantern = createHangingLantern(cache, lanternMat, 0.85)
    lantern.position.set(Math.cos(ang) * 1.56, 2.48, Math.sin(ang) * 1.56)
    pav.add(lantern)
    sways.push({
      obj: lantern,
      baseRotX: 0,
      baseRotY: 0,
      baseRotZ: 0,
      ampX: 0.05,
      ampY: 0,
      ampZ: 0.09,
      speed: 2.1 + i * 0.35,
      phase: i * 2.1,
    })
  }

  return pav
}

/** 构造九寨沟五彩经幡链（沿悬链线悬挂蓝白红绿黄 5 色风动小旗） */
function addPrayerFlagGarland(
  parent: THREE.Group,
  cache: WestSharedCache,
  start: THREE.Vector3,
  end: THREE.Vector3,
  sag: number,
  flagCount: number,
  seed: number,
  sways: SwayAnim[],
): void {
  const mid = new THREE.Vector3().addVectors(start, end).multiplyScalar(0.5)
  mid.y -= sag
  const curve = new THREE.QuadraticBezierCurve3(start, mid, end)

  // 细绳索
  const ropeGeo = new THREE.TubeGeometry(curve, 14, 0.015, 4, false)
  parent.add(new THREE.Mesh(ropeGeo, cache.darkBarkMat))

  const dir = new THREE.Vector3().subVectors(end, start)
  const yaw = Math.atan2(dir.x, dir.z)

  for (let i = 0; i < flagCount; i += 1) {
    const t = (i + 0.5) / flagCount
    const pt = curve.getPoint(t)
    const pivot = new THREE.Group()
    pivot.position.copy(pt)
    pivot.rotation.y = yaw + Math.PI * 0.5
    const flagMesh = new THREE.Mesh(
      cache.prayerFlagGeo,
      cache.prayerFlagMats[i % cache.prayerFlagMats.length],
    )
    flagMesh.position.y = -0.14
    pivot.add(flagMesh)
    parent.add(pivot)

    sways.push({
      obj: pivot,
      baseRotX: 0,
      baseRotY: yaw + Math.PI * 0.5,
      baseRotZ: 0,
      ampX: 0.24,
      ampY: 0.08,
      ampZ: 0.1,
      speed: 3.1 + (i % 3) * 0.35,
      phase: seed * 5.2 + i * 0.55,
    })
  }
}

function buildJiuzhaigouScene(mats: AtollMaterialLibrary): WestSceneBuildResult {
  const cache = getWestCache()
  const group = new THREE.Group()
  const blobs: ScenicBlobActor[] = []
  const sways: SwayAnim[] = []
  const bobs: BobAnim[] = []
  const waterfalls: WaterfallStreakAnim[] = []
  const mists: MistPuffAnim[] = []
  const leaves: FallingLeafAnim[] = []
  const rotors: RotorAnim[] = []
  const twinkles: TwinkleAnim[] = []
  const shimmers: WaterShimmerAnim[] = []
  const pointLights: Array<{ light: THREE.PointLight; baseIntensity: number; phase: number }> = []
  const glowMats: Array<{ mat: THREE.MeshStandardMaterial; baseEmissive: number }> = []

  const lanternMat = mats.lanternGlow.clone()
  glowMats.push({ mat: lanternMat, baseEmissive: 1.0 })

  // ------------------------------------------------------------------
  // 1. 非圆形川西山谷地貌：从后方山谷 (z=-12, y=5.2) 向前景湖湾 (z=+2.6, y=0) 柔和跌落，
  //    两侧山坡自然围抱中央钙华叠池，前景 z=+3..+10 彻底留白给鱼群！
  // ------------------------------------------------------------------
  const cSubmerged = new THREE.Color('#b69d5c')
  const cTravertine = new THREE.Color('#d7b66b')
  const cMoss = new THREE.Color('#447c45')
  const cForestFloor = new THREE.Color('#32633d')
  const cAutumnSlope = new THREE.Color('#8e532b')
  const cHighRock = new THREE.Color('#5a6764')

  const sampleJzgHeight = (x: number, z: number): number => {
    // 沿 Z 从前景 (+2.6) 向后山 (-12.5) 阶梯爬升
    const zRise = smoothstep(2.8, -11.8, z)
    // 左右两侧山坡向外抬起（中央 x = -4.6 .. +4.4 留出宽阔钙华叠池谷道）
    const valleyDist = Math.abs(x + 0.4)
    const flankLift = smoothstep(3.8, 9.6, valleyDist) * smoothstep(3.8, -4.5, z)
    // 远离核心区的东西边缘与后缘自然压回水下，避免方正边界
    const xFade = 1 - smoothstep(10.8, 14.2, Math.abs(x))
    const backFade = 1 - smoothstep(-11.2, -14.6, z)
    const frontShore = 1 - smoothstep(1.2, 3.6 + Math.sin(x * 0.45) * 0.75, z)

    const n = fbm2D(x * 0.16, z * 0.16, 11.4, 3)
    const rawH =
      zRise * 4.55 +
      flankLift * 3.15 +
      (n - 0.45) * 1.15 * Math.max(zRise, flankLift)

    const mask = xFade * backFade * frontShore
    if (mask <= 0.001) return -0.95
    return -0.95 + (rawH + 0.95) * Math.pow(mask, 0.72)
  }

  const valleyGeo = createSculptedTerrainGeometry(-14.8, 14.8, -14.8, 4.6, 72, 56, (x, z, out) => {
    const h = sampleJzgHeight(x, z)
    const n = fbm2D(x * 0.25 + 4, z * 0.25, 29.1, 2)
    if (h < 0.15) {
      out.copy(cSubmerged).lerp(cTravertine, smoothstep(-0.6, 0.15, h))
    } else if (h < 1.2) {
      out.copy(cTravertine).lerp(cMoss, smoothstep(0.15, 1.15, h))
    } else if (h < 3.6) {
      out.copy(cMoss).lerp(cForestFloor, smoothstep(1.2, 3.2, h))
      if (n > 0.56) out.lerp(cAutumnSlope, (n - 0.56) * 1.35)
    } else {
      out.copy(cForestFloor).lerp(cHighRock, smoothstep(3.6, 5.8, h))
      if (n > 0.5) out.lerp(cAutumnSlope, (n - 0.5) * 0.9)
    }
    return h
  })
  const valleyMesh = new THREE.Mesh(
    valleyGeo,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.03,
    }),
  )
  valleyMesh.receiveShadow = true
  valleyMesh.castShadow = true
  group.add(valleyMesh)

  // ------------------------------------------------------------------
  // 2. 4 级有机肾形金黄钙华叠池 + 孔雀蓝/翡翠绿/碧玉青发光渐变水面
  // ------------------------------------------------------------------
  const poolTiers: Array<{
    cx: number
    cz: number
    halfW: number
    halfD: number
    waterY: number
    wallDepth: number
    seed: number
    waterMat: THREE.MeshStandardMaterial
    rotY: number
  }> = [
    {
      cx: -0.7,
      cz: -9.3,
      halfW: 3.45,
      halfD: 1.95,
      waterY: 3.68,
      wallDepth: 1.55,
      seed: 1.1,
      waterMat: cache.jiuzhaiWaterDeepMat.clone(),
      rotY: 0.08,
    },
    {
      cx: -1.15,
      cz: -5.9,
      halfW: 4.05,
      halfD: 2.05,
      waterY: 2.52,
      wallDepth: 1.48,
      seed: 2.4,
      waterMat: cache.jiuzhaiWaterMidMat.clone(),
      rotY: -0.07,
    },
    {
      cx: -0.45,
      cz: -2.55,
      halfW: 4.45,
      halfD: 2.02,
      waterY: 1.44,
      wallDepth: 1.36,
      seed: 3.7,
      waterMat: cache.jiuzhaiWaterAquaMat.clone(),
      rotY: 0.06,
    },
    {
      cx: -0.85,
      cz: 0.65,
      halfW: 4.75,
      halfD: 1.95,
      waterY: 0.5,
      wallDepth: 0.96,
      seed: 5.2,
      waterMat: cache.jiuzhaiWaterMintMat.clone(),
      rotY: -0.05,
    },
  ]

  for (let i = 0; i < poolTiers.length; i += 1) {
    const t = poolTiers[i]
    const tierGroup = new THREE.Group()
    tierGroup.position.set(t.cx, 0, t.cz)
    tierGroup.rotation.y = t.rotY

    // 外圈圆润阶梯金黄钙华池埂（非圆形肾形，向下延伸入坡体零悬空）
    const outerShape = createKidneyPoolShape(t.halfW, t.halfD, t.seed, 0)
    const rimGeo = new THREE.ExtrudeGeometry(outerShape, {
      depth: t.wallDepth,
      bevelEnabled: true,
      bevelThickness: 0.14,
      bevelSize: 0.16,
      bevelSegments: 2,
      curveSegments: 24,
    })
    rimGeo.rotateX(Math.PI * 0.5)
    const rimMesh = new THREE.Mesh(rimGeo, cache.travertineRimMat)
    rimMesh.position.y = t.waterY + 0.12
    rimMesh.castShadow = true
    rimMesh.receiveShadow = true
    tierGroup.add(rimMesh)

    // 池底浅钙华微亮底面 + 高于池埂顶面 0.03m 的通透发光孔雀蓝/翡翠绿渐变彩池（留出 0.28m 金黄钙华外沿）
    const innerShape = createKidneyPoolShape(t.halfW, t.halfD, t.seed, 0.28)
    const waterGeo = new THREE.ShapeGeometry(innerShape, 24)
    waterGeo.rotateX(-Math.PI * 0.5)
    const waterMesh = new THREE.Mesh(waterGeo, t.waterMat)
    waterMesh.position.y = t.waterY + 0.29
    waterMesh.receiveShadow = true
    tierGroup.add(waterMesh)

    // 彩池中心深色翠玉内芯（模拟九寨沟从金黄浅埂→孔雀蓝→深翡翠的玻璃池渐变层次）
    const coreShape = createKidneyPoolShape(t.halfW, t.halfD, t.seed, 0.92)
    const coreGeo = new THREE.ShapeGeometry(coreShape, 20)
    coreGeo.rotateX(-Math.PI * 0.5)
    const coreMesh = new THREE.Mesh(coreGeo, cache.jiuzhaiWaterDeepMat)
    coreMesh.position.y = t.waterY + 0.305
    tierGroup.add(coreMesh)

    shimmers.push({
      mat: t.waterMat,
      baseEmissive: t.waterMat.emissiveIntensity,
      amp: 0.08,
      speed: 1.5 + i * 0.25,
      phase: i * 1.4,
    })

    // 池埂边缘点缀小巧湿润钙华石块与苔藓
    for (let r = 0; r < 5; r += 1) {
      const ang = -0.3 + (r / 4) * (Math.PI + 0.6)
      const rx = Math.cos(ang) * (t.halfW - 0.1)
      const rz = Math.sin(ang) * (t.halfD - 0.12)
      const rock = new THREE.Mesh(
        r % 2 === 0 ? cache.rockGeoA : cache.rockGeoB,
        r % 3 === 0 ? cache.mossMat : cache.travertineRimMat,
      )
      rock.position.set(rx, t.waterY + 0.14, rz)
      rock.scale.set(0.45 + (r % 3) * 0.12, 0.34, 0.38)
      rock.rotation.y = r * 1.3 + t.seed
      tierGroup.add(rock)
    }

    group.add(tierGroup)

    // ----------------------------------------------------------------
    // 3. 池埂间多股流动柔白丝绢瀑布 + 细腻升腾水雾粒子
    // ----------------------------------------------------------------
    const nextWaterY = i < poolTiers.length - 1 ? poolTiers[i + 1].waterY + 0.05 : -0.04
    const dropH = Math.max(0.45, t.waterY + 0.1 - nextWaterY)
    const lipZ = t.cz + t.halfD * 1.04
    const streamCount = i === 3 ? 6 : 5
    const spanW = t.halfW * 1.24

    for (let s = 0; s < streamCount; s += 1) {
      const u = s / (streamCount - 1) - 0.5
      const sx = t.cx + u * spanW + Math.sin(s * 2.1 + i) * 0.22
      const streamW = 0.42 + ((s + i) % 3) * 0.14

      // 弧形半透明丝绢水幕（紧贴钙华唇口垂落）
      const veilGeo = new THREE.PlaneGeometry(streamW, dropH * 1.12, 2, 5)
      const vPos = veilGeo.getAttribute('position') as THREE.BufferAttribute
      for (let vi = 0; vi < vPos.count; vi += 1) {
        const py = vPos.getY(vi)
        const vNorm = clamp(0.5 - py / (dropH * 1.12), 0, 1) // 0=top, 1=bottom
        const curveOut = Math.sin(vNorm * Math.PI * 0.65) * 0.32 + vNorm * 0.28
        vPos.setZ(vi, curveOut)
      }
      veilGeo.computeVertexNormals()
      const veil = new THREE.Mesh(veilGeo, cache.jiuzhaiFallVeilMat)
      veil.position.set(sx, (t.waterY + nextWaterY) * 0.5 + 0.05, lipZ)
      group.add(veil)

      // 流动白丝水花条动画（每股 2 条错相下落）
      for (let k = 0; k < 2; k += 1) {
        const streak = new THREE.Mesh(cache.waterfallStreakGeo, cache.jiuzhaiFoamStreakMat)
        group.add(streak)
        waterfalls.push({
          mesh: streak,
          x: sx + (k === 0 ? -0.07 : 0.07),
          startY: t.waterY + 0.08,
          endY: nextWaterY + 0.06,
          startZ: lipZ + 0.06,
          endZ: lipZ + 0.46,
          speed: 0.92 + ((s * 7 + k * 3) % 5) * 0.09,
          phase: (s * 0.23 + k * 0.5 + i * 0.17) % 1,
          baseScaleX: streamW * 1.4,
          baseScaleY: clamp(dropH * 0.45, 0.35, 0.85),
        })
      }
    }

    // 瀑布落脚处柔和升腾水雾粒子
    const mistCount = i === 3 ? 7 : 5
    for (let m = 0; m < mistCount; m += 1) {
      const u = m / (mistCount - 1) - 0.5
      const puff = new THREE.Mesh(cache.mistSphereGeo, cache.mistSoftMat)
      group.add(puff)
      mists.push({
        mesh: puff,
        baseX: t.cx + u * t.halfW * 1.3,
        baseY: nextWaterY + 0.15,
        baseZ: lipZ + 0.48,
        riseHeight: 0.95 + (m % 3) * 0.28,
        driftX: (u * 0.35 + ((m % 2) * 2 - 1) * 0.14),
        driftZ: 0.38,
        speed: 0.34 + (m % 4) * 0.06,
        phase: (m * 0.19 + i * 0.31) % 1,
        baseScale: 0.52 + (m % 3) * 0.16,
      })
    }
  }

  // ------------------------------------------------------------------
  // 4. 右侧曲折藏式彩绘木栈道 + 栈道转角藏式彩绘亭 + 三道五彩经幡
  // ------------------------------------------------------------------
  const boardwalkCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(5.35, 2.72, -5.6),
    new THREE.Vector3(5.35, 2.15, -3.5),
    new THREE.Vector3(5.2, 1.72, -1.6),
    new THREE.Vector3(4.95, 1.24, 0.45),
    new THREE.Vector3(4.35, 0.72, 2.05),
    new THREE.Vector3(3.92, 0.48, 3.05),
  ])

  const bwSamples = 36
  const plankGeo = new THREE.BoxGeometry(1.18, 0.09, 0.24)
  const bwPt = new THREE.Vector3()
  const bwTan = new THREE.Vector3()
  for (let i = 0; i <= bwSamples; i += 1) {
    const t = i / bwSamples
    boardwalkCurve.getPointAt(t, bwPt)
    boardwalkCurve.getTangentAt(t, bwTan)
    const yaw = Math.atan2(bwTan.x, bwTan.z)

    const plank = new THREE.Mesh(plankGeo, cache.boardwalkPlankMat)
    plank.position.copy(bwPt)
    plank.rotation.y = yaw
    plank.castShadow = true
    plank.receiveShadow = true
    group.add(plank)

    // 每隔 4 块木板立双侧栈道桩与外侧藏红雕栏立柱
    if (i % 4 === 0) {
      const rightX = Math.cos(yaw)
      const rightZ = -Math.sin(yaw)
      for (const side of [-1, 1]) {
        const px = bwPt.x + rightX * side * 0.52
        const pz = bwPt.z + rightZ * side * 0.52
        const legH = bwPt.y + 0.9
        const leg = new THREE.Mesh(
          new THREE.CylinderGeometry(0.055, 0.065, legH, 6),
          cache.boardwalkPostMat,
        )
        leg.position.set(px, bwPt.y - legH * 0.5, pz)
        group.add(leg)

        // 栈道扶手立柱（临池内侧护栏加金色柱头）
        if (side === -1 || i < bwSamples - 6) {
          const post = new THREE.Mesh(
            new THREE.CylinderGeometry(0.045, 0.05, 0.58, 6),
            cache.tibetanRedMat,
          )
          post.position.set(px, bwPt.y + 0.3, pz)
          group.add(post)
          const knob = new THREE.Mesh(cache.sphereUnit, cache.tibetanGoldMat)
          knob.scale.setScalar(0.06)
          knob.position.set(px, bwPt.y + 0.62, pz)
          group.add(knob)
        }
      }
    }
  }

  // 栈道尽头观景亲水平台
  const deckGeo = new THREE.CylinderGeometry(1.18, 1.24, 0.14, 8)
  const viewDeck = new THREE.Mesh(deckGeo, cache.boardwalkPlankMat)
  viewDeck.position.set(3.92, 0.48, 3.05)
  viewDeck.castShadow = true
  viewDeck.receiveShadow = true
  group.add(viewDeck)
  for (let p = 0; p < 4; p += 1) {
    const ang = (p / 4) * TAU + 0.4
    const pile = new THREE.Mesh(
      new THREE.CylinderGeometry(0.07, 0.08, 1.15, 6),
      cache.boardwalkPostMat,
    )
    pile.position.set(3.92 + Math.cos(ang) * 0.92, -0.08, 3.05 + Math.sin(ang) * 0.92)
    group.add(pile)
  }

  // 栈道转角精雕藏式彩绘亭
  const pavilion = createTibetanPavilion(cache, lanternMat, sways)
  pavilion.position.set(6.05, 1.66, -1.65)
  pavilion.rotation.y = -0.52
  enableShadows(pavilion, true, true)
  group.add(pavilion)

  const pavLight = new THREE.PointLight('#ffca6a', 1.4, 11, 1.8)
  pavLight.position.set(6.05, 3.8, -1.65)
  group.add(pavLight)
  pointLights.push({ light: pavLight, baseIntensity: 1.4, phase: 0.4 })

  // 经幡立杆（跨池畔左侧树林与栈道入口）
  const flagPoleCoords: Array<[number, number, number]> = [
    [4.45, 1.15, 1.4],
    [4.85, 2.58, -5.2],
    [-4.95, 2.35, -3.2],
  ]
  for (const [fx, fy, fz] of flagPoleCoords) {
    const pole = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.075, 3.1, 6),
      cache.tibetanRedMat,
    )
    pole.position.set(fx, fy + 1.45, fz)
    group.add(pole)
    const tip = new THREE.Mesh(cache.sphereUnit, cache.tibetanGoldMat)
    tip.scale.setScalar(0.095)
    tip.position.set(fx, fy + 3.05, fz)
    group.add(tip)
  }

  // 三道随风波浪起伏的五彩经幡
  addPrayerFlagGarland(
    group,
    cache,
    new THREE.Vector3(5.6, 4.15, -1.1),
    new THREE.Vector3(4.45, 4.05, 1.4),
    0.42,
    9,
    1.1,
    sways,
  )
  addPrayerFlagGarland(
    group,
    cache,
    new THREE.Vector3(5.75, 4.18, -2.2),
    new THREE.Vector3(4.85, 5.42, -5.2),
    0.48,
    10,
    2.3,
    sways,
  )
  addPrayerFlagGarland(
    group,
    cache,
    new THREE.Vector3(4.95, 4.15, -1.9),
    new THREE.Vector3(-4.95, 5.25, -3.2),
    0.95,
    18,
    3.7,
    sways,
  )

  // ------------------------------------------------------------------
  // 5. 绝美秋日彩林（深红/绯红枫树 + 纯白黑纹金黄白桦 + 深绿冷杉）
  // ------------------------------------------------------------------
  const mapleMats = [cache.mapleCrimsonMat, cache.mapleScarletMat, cache.mapleBurntMat] as const
  const birchMats = [cache.birchGoldMat, cache.birchAmberMat, cache.birchGoldMat] as const

  // 红枫树（左右山坡与后谷点染浓烈秋色）
  const maplePlacements: Array<[number, number, number, number, number, number]> = [
    [-6.6, -1.2, 2.75, 0.35, 0.2, 0.17],
    [-8.2, -5.4, 3.25, 0.25, -0.18, 0.41],
    [-5.8, -8.8, 2.95, 0.42, 0.15, 0.73],
    [7.5, -4.2, 3.1, -0.32, 0.22, 0.29],
    [8.2, 0.4, 2.65, -0.28, -0.15, 0.62],
    [3.8, -9.8, 3.2, -0.18, 0.26, 0.88],
    [-9.5, -2.5, 2.85, 0.3, 0.12, 0.51],
  ]
  for (const [tx, tz, h, lx, lz, seed] of maplePlacements) {
    const ty = Math.max(0.2, sampleJzgHeight(tx, tz) - 0.12)
    const tree = createOrganicBroadleafTree({
      cache,
      trunkMat: cache.darkBarkMat,
      canopyMats: mapleMats,
      height: h,
      leanX: lx,
      leanZ: lz,
      seed,
      sways,
    })
    tree.position.set(tx, ty, tz)
    enableShadows(tree, true, true)
    group.add(tree)
  }

  // 金黄白桦树（标志性纯白带黑横纹树干！）
  const birchPlacements: Array<[number, number, number, number, number, number]> = [
    [-5.4, -3.5, 3.15, 0.28, 0.18, 1.12],
    [-7.4, -7.8, 3.45, 0.16, 0.25, 1.47],
    [6.6, -6.8, 3.35, -0.25, 0.2, 1.83],
    [7.2, -0.2, 2.95, -0.35, 0.14, 2.15],
    [-4.2, -10.6, 3.3, 0.14, 0.22, 2.54],
    [1.4, -10.8, 3.15, -0.2, 0.18, 2.91],
  ]
  for (const [tx, tz, h, lx, lz, seed] of birchPlacements) {
    const ty = Math.max(0.2, sampleJzgHeight(tx, tz) - 0.12)
    const tree = createOrganicBroadleafTree({
      cache,
      trunkMat: cache.birchBarkMat,
      canopyMats: birchMats,
      height: h,
      leanX: lx,
      leanZ: lz,
      seed,
      sways,
    })
    tree.position.set(tx, ty, tz)
    enableShadows(tree, true, true)
    group.add(tree)
  }

  // 深绿高原冷杉（烘托红枫金桦的电影感色彩反差）
  const firPlacements: Array<[number, number, number, number]> = [
    [-9.6, -6.8, 1.18, 0.2],
    [-8.6, -9.8, 1.28, 0.5],
    [-1.8, -11.8, 1.35, 0.8],
    [5.8, -10.2, 1.22, 1.1],
    [9.4, -6.2, 1.15, 1.4],
    [9.8, -2.4, 1.05, 1.8],
  ]
  for (let i = 0; i < firPlacements.length; i += 1) {
    const [tx, tz, sc, seed] = firPlacements[i]
    const ty = Math.max(0.25, sampleJzgHeight(tx, tz) - 0.18)
    const fir = createLayeredSpruceTree({
      cache,
      foliageMat: i % 2 === 0 ? cache.alpineFirMat : cache.alpineFirDeepMat,
      snowy: false,
      scale: sc,
      seed,
      sways,
    })
    fir.position.set(tx, ty, tz)
    enableShadows(fir, true, true)
    group.add(fir)
  }

  // 24 枚慢飘红枫落叶（穿梭彩池与栈道上空）
  for (let i = 0; i < 24; i += 1) {
    const mat = i % 3 === 0 ? cache.mapleCrimsonMat : i % 3 === 1 ? cache.mapleScarletMat : cache.birchGoldMat
    const leaf = new THREE.Mesh(cache.mapleLeafGeo, mat)
    leaf.scale.setScalar(0.85 + (i % 4) * 0.22)
    group.add(leaf)
    leaves.push({
      mesh: leaf,
      baseX: -7.5 + ((i * 3.7) % 15),
      baseZ: -8.5 + ((i * 2.9) % 12.5),
      minY: 0.15,
      maxY: 5.8 + (i % 4) * 0.9,
      speed: 0.085 + (i % 5) * 0.016,
      swirlRadius: 0.75 + (i % 3) * 0.35,
      swirlSpeed: 0.75 + (i % 4) * 0.22,
      tumbleSpeed: 1.6 + (i % 3) * 0.55,
      phase: (i * 0.137) % 1,
    })
  }

  // ------------------------------------------------------------------
  // 6. 水下前景苍老钙华沉木 (z = +3 .. +5.8，紧贴浅水底清晰可见且不挡鱼群)
  // ------------------------------------------------------------------
  const sunkenLogs: Array<[number, number, number, number, number, number]> = [
    [-4.1, -0.1, 3.9, 2.8, 0.21, 0.52],
    [0.85, -0.14, 4.9, 2.35, 0.18, -0.68],
    [-2.4, -0.16, 5.5, 1.9, 0.15, 1.15],
  ]
  for (let i = 0; i < sunkenLogs.length; i += 1) {
    const [lx, ly, lz, len, rad, rotY] = sunkenLogs[i]
    const logCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-len * 0.5, -0.08, 0),
      new THREE.Vector3(0, 0.06, 0.14),
      new THREE.Vector3(len * 0.5, -0.05, -0.08),
    ])
    const logMesh = new THREE.Mesh(
      createTaperedBranchGeometry(logCurve, 7, 6, rad * 1.18, rad * 0.65),
      cache.sunkenLogMat,
    )
    logMesh.position.set(lx, ly, lz)
    logMesh.rotation.y = rotY
    group.add(logMesh)

    // 沉木上点缀少许翡翠苔藓
    const mossCap = new THREE.Mesh(cache.blobSoft, cache.mossMat)
    mossCap.scale.set(0.36, 0.14, 0.22)
    mossCap.position.set(lx, ly + rad * 0.65, lz)
    group.add(mossCap)
  }

  // ------------------------------------------------------------------
  // 7. 主角彩蛋：前景栈道旁青苔倒木上的呆萌 3D 小熊猫 + 2 位藏帽小 Biu
  // ------------------------------------------------------------------
  const pandaLogCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(1.55, 0.36, 2.55),
    new THREE.Vector3(2.45, 0.6, 2.25),
    new THREE.Vector3(3.35, 0.54, 1.95),
  ])
  const pandaLog = new THREE.Mesh(
    createTaperedBranchGeometry(pandaLogCurve, 7, 7, 0.28, 0.2),
    cache.darkBarkMat,
  )
  pandaLog.castShadow = true
  pandaLog.receiveShadow = true
  group.add(pandaLog)
  const pandaMoss = new THREE.Mesh(cache.blobSoft, cache.mossMat)
  pandaMoss.scale.set(0.75, 0.18, 0.32)
  pandaMoss.position.set(2.45, 0.72, 2.24)
  pandaMoss.rotation.y = 0.3
  group.add(pandaMoss)

  const redPanda = createCuteRedPanda(cache, sways)
  redPanda.position.set(2.46, 0.72, 2.25)
  redPanda.rotation.y = 0.42
  redPanda.scale.setScalar(1.18)
  enableShadows(redPanda, true, true)
  group.add(redPanda)

  // 2 位戴 'tibetan' 藏式红檐毡帽的小 Biu 在栈道边微笑招手
  addScenicBiu({
    group,
    blobs,
    mats,
    color: '#22d3ee',
    hat: 'tibetan',
    x: 3.92,
    y: 0.56,
    z: 2.86,
    rotY: -0.35,
    scale: 0.98,
    seed: 0.31,
    waveArm: 'right',
    lanternCache: cache,
    lanternMat,
  })
  addScenicBiu({
    group,
    blobs,
    mats,
    color: '#fb923c',
    hat: 'tibetan',
    x: 5.05,
    y: 1.56,
    z: -0.45,
    rotY: -0.95,
    scale: 0.92,
    seed: 0.74,
    waveArm: 'left',
  })

  // ------------------------------------------------------------------
  // 8. 远景地平线川西青黛微染秋色连绵远山（半径 95–135m，含开阔山谷缺口与远雾融合）
  // ------------------------------------------------------------------
  const nearMountains = buildPanoramicMountainRing({
    innerRadius: 95,
    outerRadius: 118,
    segments: 112,
    baseY: -2.0,
    peakFn: (a) => {
      // 东南与西南留出宽阔幽谷缺口，避免拉远视角形成闭合圆墙
      const valleyGapSE = 1 - 0.88 * Math.exp(-Math.pow(Math.atan2(Math.sin(a - 0.92), Math.cos(a - 0.92)) / 0.48, 2))
      const valleyGapSW = 1 - 0.72 * Math.exp(-Math.pow(Math.atan2(Math.sin(a - 2.38), Math.cos(a - 2.38)) / 0.42, 2))
      const raw =
        14.5 +
        Math.sin(a * 4 + 0.6) * 5.2 +
        Math.cos(a * 7 - 0.8) * 3.4 +
        Math.sin(a * 11 + 1.9) * 1.8 +
        (Math.sin(a) < 0 ? 5.2 : -1.5)
      return Math.max(0.4, raw * valleyGapSE * valleyGapSW)
    },
    baseColorHex: '#9ac6c4',
    midColorHex: '#3f6e78',
    peakColorHex: '#254a62',
    accentColorHex: '#b46234',
    accentMixFn: (a, hNorm) =>
      hNorm > 0.22 && hNorm < 0.68 ? Math.max(0, Math.sin(a * 6 + 1.2) * 0.42) : 0,
  })
  group.add(nearMountains)

  const farMountains = buildPanoramicMountainRing({
    innerRadius: 113,
    outerRadius: 135,
    segments: 120,
    baseY: -2.2,
    peakFn: (a) => {
      const valleyGap = 1 - 0.78 * Math.exp(-Math.pow(Math.atan2(Math.sin(a - 0.95), Math.cos(a - 0.95)) / 0.52, 2))
      const raw =
        21.0 +
        Math.cos(a * 3 + 1.1) * 7.2 +
        Math.sin(a * 8 + 0.4) * 4.2 +
        Math.cos(a * 13) * 2.1 +
        (Math.sin(a) < 0 ? 5.5 : -2.0)
      return Math.max(0.6, raw * valleyGap)
    },
    baseColorHex: '#b8dbd8',
    midColorHex: '#5c88a2',
    peakColorHex: '#3b6488',
  })
  group.add(farMountains)

  return {
    group,
    dockTip: new THREE.Vector3(3.92, 0.3, 3.4),
    labelAnchor: new THREE.Vector3(0, 6.2, -2.5),
    blobs,
    sways,
    bobs,
    waterfalls,
    mists,
    leaves,
    rotors,
    twinkles,
    shimmers,
    pointLights,
    glowMats,
  }
}

// ============================================================================
// 2. 🐉 陕晋 · 黄河钓场 · 壶口大峡谷、古水车与跃龙门
// ============================================================================

/** 构造地道拱形陕北黄土窑洞（双孔窑洞 + 白格暖光拱窗 + 红灯笼 + 晒玉米辣椒） */
function createYaodongFacade(
  cache: WestSharedCache,
  windowMat: THREE.Material,
  lanternMat: THREE.Material,
  sways: SwayAnim[],
): THREE.Group {
  const g = new THREE.Group()

  // 窑洞黄土石砌厚立面墙体（嵌入西岸崖壁，朝 +X 河道）
  const facadeW = 5.4
  const facadeH = 2.65
  const facadeD = 1.85
  const wall = new THREE.Mesh(
    new THREE.BoxGeometry(facadeD, facadeH, facadeW),
    cache.loessStrataMat,
  )
  wall.position.set(-facadeD * 0.5, facadeH * 0.5, 0)
  g.add(wall)

  // 窑顶青灰砖砌女儿墙（经典陕北窑洞顶檐）
  const parapet = new THREE.Mesh(
    new THREE.BoxGeometry(0.28, 0.34, facadeW + 0.16),
    cache.yaodongBrickMat,
  )
  parapet.position.set(-0.04, facadeH + 0.16, 0)
  g.add(parapet)
  const cornice = new THREE.Mesh(
    new THREE.BoxGeometry(0.42, 0.1, facadeW + 0.24),
    cache.yaodongBrickMat,
  )
  cornice.position.set(0.05, facadeH, 0)
  g.add(cornice)

  // 2 孔并排拱形窑洞（z = -1.25 与 z = +1.25）
  const archOffsets = [-1.25, 1.25]
  for (let i = 0; i < archOffsets.length; i += 1) {
    const az = archOffsets[i]
    const bay = new THREE.Group()
    bay.position.set(0, 0, az)
    g.add(bay)

    // 石砌拱圈外框（半圆拱 + 两侧门柱）
    const archOuter = new THREE.Mesh(
      new THREE.TorusGeometry(0.84, 0.13, 8, 18, Math.PI),
      cache.paifangStoneMat,
    )
    archOuter.rotation.y = Math.PI * 0.5
    archOuter.position.set(0.03, 1.28, 0)
    bay.add(archOuter)

    for (const side of [-1, 1]) {
      const jamb = new THREE.Mesh(
        new THREE.BoxGeometry(0.26, 1.32, 0.24),
        cache.paifangStoneMat,
      )
      jamb.position.set(0.02, 0.66, side * 0.84)
      bay.add(jamb)
    }

    // 白灰粉刷窑脸内壁
    const whiteBack = new THREE.Mesh(
      new THREE.BoxGeometry(0.14, 1.3, 1.56),
      cache.yaodongWhitewashMat,
    )
    whiteBack.position.set(-0.08, 0.65, 0)
    bay.add(whiteBack)
    const archBack = new THREE.Mesh(
      new THREE.CylinderGeometry(0.78, 0.78, 0.14, 16, 1, false, 0, Math.PI),
      cache.yaodongWhitewashMat,
    )
    archBack.rotation.z = Math.PI * 0.5
    archBack.position.set(-0.08, 1.28, 0)
    bay.add(archBack)

    // 上部暖黄发光白格拱窗（贴陕北窗花纹理）
    const archWin = new THREE.Mesh(
      new THREE.CylinderGeometry(0.66, 0.66, 0.08, 16, 1, false, 0, Math.PI),
      windowMat,
    )
    archWin.rotation.z = Math.PI * 0.5
    archWin.position.set(-0.01, 1.28, 0)
    bay.add(archWin)

    // 下部左侧格子暖光窗 + 右侧朱红木板门
    const sideWin = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.76, 0.62), windowMat)
    sideWin.position.set(-0.01, 0.88, -0.34)
    bay.add(sideWin)

    const door = new THREE.Mesh(new THREE.BoxGeometry(0.1, 1.18, 0.56), cache.tibetanRedMat)
    door.position.set(0.0, 0.59, 0.36)
    bay.add(door)

    // 拱檐下摇曳大红灯笼
    const hook = new THREE.Mesh(
      new THREE.CylinderGeometry(0.02, 0.02, 0.42, 6),
      cache.waterwheelDarkMat,
    )
    hook.rotation.z = Math.PI * 0.5
    hook.position.set(0.2, 2.22, 0)
    bay.add(hook)

    const lantern = createHangingLantern(cache, lanternMat, 1.05)
    lantern.position.set(0.36, 2.22, 0)
    bay.add(lantern)
    sways.push({
      obj: lantern,
      baseRotX: 0,
      baseRotY: 0,
      baseRotZ: 0,
      ampX: 0.09,
      ampY: 0,
      ampZ: 0.06,
      speed: 2.0 + i * 0.4,
      phase: i * 1.9,
    })

    // 陕北特色：晒金黄玉米棒与大红辣椒串挂在门柱旁
    for (let c = 0; c < 3; c += 1) {
      const corn = new THREE.Mesh(
        new THREE.CapsuleGeometry(0.045, 0.14, 4, 6),
        cache.cornGoldMat,
      )
      corn.position.set(0.16, 1.42 - c * 0.12, -0.96 - (c % 2) * 0.07)
      corn.rotation.x = (c - 1) * 0.25
      bay.add(corn)

      const chili = new THREE.Mesh(
        new THREE.ConeGeometry(0.036, 0.18, 5),
        cache.chiliRedMat,
      )
      chili.position.set(0.16, 1.38 - c * 0.14, 0.96 + (c % 2) * 0.06)
      chili.rotation.x = Math.PI + (c - 1) * 0.2
      bay.add(chili)
    }
  }

  return g
}

/** 构造直径 4.4m 的旋转巨型黄河古木水车（双辐条轮缘 + 16 叶片 + 16 竹水筒 + 引水槽） */
function createGiantYellowRiverWaterwheel(
  cache: WestSharedCache,
  rotors: RotorAnim[],
): THREE.Group {
  const root = new THREE.Group()
  const R = 2.2 // 直径 4.4m！

  // 1. 稳固木支架与石墩基座（锚定西岸急流边）
  for (const sideX of [-0.52, 0.52]) {
    const legFront = new THREE.Mesh(
      new THREE.BoxGeometry(0.16, 2.95, 0.18),
      cache.waterwheelDarkMat,
    )
    legFront.position.set(sideX, -0.78, 0.72)
    legFront.rotation.x = 0.26
    root.add(legFront)

    const legBack = new THREE.Mesh(
      new THREE.BoxGeometry(0.16, 2.95, 0.18),
      cache.waterwheelDarkMat,
    )
    legBack.position.set(sideX, -0.78, -0.72)
    legBack.rotation.x = -0.26
    root.add(legBack)

    const capBeam = new THREE.Mesh(
      new THREE.BoxGeometry(0.22, 0.22, 0.75),
      cache.waterwheelDarkMat,
    )
    capBeam.position.set(sideX, 0.1, 0)
    root.add(capBeam)
  }

  // 横向主木轴
  const axle = new THREE.Mesh(
    new THREE.CylinderGeometry(0.16, 0.16, 1.48, 10),
    cache.waterwheelDarkMat,
  )
  axle.rotation.z = Math.PI * 0.5
  root.add(axle)

  // 2. 持续匀速旋转的巨型木轮体（绕 X 轴逆水滚动！）
  const wheelRotor = new THREE.Group()
  root.add(wheelRotor)

  // 双层主轮毂与厚重木轮圈（直径 4.4m）
  for (const rimX of [-0.32, 0.32]) {
    const outerRim = new THREE.Mesh(
      new THREE.TorusGeometry(R, 0.085, 8, 28),
      cache.waterwheelWoodMat,
    )
    outerRim.rotation.y = Math.PI * 0.5
    outerRim.position.x = rimX
    wheelRotor.add(outerRim)

    const innerRim = new THREE.Mesh(
      new THREE.TorusGeometry(R * 0.68, 0.055, 6, 24),
      cache.waterwheelDarkMat,
    )
    innerRim.rotation.y = Math.PI * 0.5
    innerRim.position.x = rimX
    wheelRotor.add(innerRim)
  }

  // 16 根粗壮放射木辐条 + 16 块推水桨板 + 16 只倾斜竹水筒
  const spokeCount = 16
  const spokeGeo = new THREE.BoxGeometry(0.08, R * 2.02, 0.09)
  const paddleGeo = new THREE.BoxGeometry(0.76, 0.07, 0.36)
  const scoopGeo = new THREE.CylinderGeometry(0.075, 0.085, 0.44, 8)
  for (let i = 0; i < spokeCount; i += 1) {
    const ang = (i / spokeCount) * TAU
    if (i < spokeCount / 2) {
      for (const sx of [-0.28, 0.28]) {
        const spoke = new THREE.Mesh(spokeGeo, cache.waterwheelWoodMat)
        spoke.position.x = sx
        spoke.rotation.x = ang
        wheelRotor.add(spoke)
      }
    }

    const cy = Math.cos(ang) * R
    const cz = Math.sin(ang) * R

    // 推水木桨板
    const paddle = new THREE.Mesh(paddleGeo, cache.waterwheelWoodMat)
    paddle.position.set(0, cy, cz)
    paddle.rotation.x = ang
    wheelRotor.add(paddle)

    // 挂在轮缘侧面的倾斜竹水筒（汲水高扬倾倒）
    const scoop = new THREE.Mesh(scoopGeo, cache.bambooScoopMat)
    scoop.position.set(-0.42, Math.cos(ang + 0.09) * (R - 0.14), Math.sin(ang + 0.09) * (R - 0.14))
    scoop.rotation.x = ang + 0.55
    wheelRotor.add(scoop)
  }

  rotors.push({ obj: wheelRotor, axis: 'x', speed: -0.68 })

  // 3. 高架木引水槽（从水车顶部承接河水引入西岸台地）
  const troughGroup = new THREE.Group()
  troughGroup.position.set(-1.35, 1.85, 0.3)
  troughGroup.rotation.z = 0.08
  const troughBase = new THREE.Mesh(
    new THREE.BoxGeometry(2.1, 0.1, 0.46),
    cache.waterwheelWoodMat,
  )
  troughGroup.add(troughBase)
  for (const tz of [-0.2, 0.2]) {
    const wall = new THREE.Mesh(
      new THREE.BoxGeometry(2.1, 0.22, 0.06),
      cache.waterwheelDarkMat,
    )
    wall.position.set(0, 0.12, tz)
    troughGroup.add(wall)
  }
  const troughWater = new THREE.Mesh(
    new THREE.BoxGeometry(2.04, 0.05, 0.34),
    cache.hukouFallMat,
  )
  troughWater.position.y = 0.08
  troughGroup.add(troughWater)
  root.add(troughGroup)

  return root
}

/** 构造跨河四柱三间「跃龙门」金瓦石牌坊（中央主门净宽 >5.2m、净高 >3.8m 供大鲤鱼飞跃！） */
function createDragonGatePaifang(
  cache: WestSharedCache,
  lanternMat: THREE.Material,
  sways: SwayAnim[],
): THREE.Group {
  const gate = new THREE.Group()

  // 4 根石柱 X 坐标：内侧两柱间距 5.8m（扣柱径 0.44m -> 净宽 5.36m >= 5.2m！）
  const pillarSpecs: Array<{ x: number; h: number; inner: boolean }> = [
    { x: -5.15, h: 4.35, inner: false },
    { x: -2.9, h: 5.55, inner: true },
    { x: 2.9, h: 5.55, inner: true },
    { x: 5.15, h: 4.35, inner: false },
  ]

  for (let i = 0; i < pillarSpecs.length; i += 1) {
    const p = pillarSpecs[i]
    // 水下河床礁石承台（深入 y=-0.95 确保零悬空）
    const reefFoot = new THREE.Mesh(
      new THREE.CylinderGeometry(0.58, 0.88, 1.35, 8),
      cache.loessDarkRockMat,
    )
    reefFoot.position.set(p.x, -0.35, 0)
    gate.add(reefFoot)

    // 雕花方形须弥座与前后抱鼓石
    const plinth = new THREE.Mesh(
      new THREE.BoxGeometry(0.76, 0.72, 0.82),
      cache.paifangCarvedMat,
    )
    plinth.position.set(p.x, 0.48, 0)
    gate.add(plinth)

    for (const dz of [-0.52, 0.52]) {
      const drum = new THREE.Mesh(
        new THREE.CylinderGeometry(0.28, 0.32, 0.24, 10),
        cache.paifangStoneMat,
      )
      drum.rotation.z = Math.PI * 0.5
      drum.position.set(p.x, 0.58, dz)
      gate.add(drum)
    }

    // 主方石柱（底部高 0.75 起至顶部）
    const shaft = new THREE.Mesh(
      new THREE.BoxGeometry(0.42, p.h, 0.42),
      cache.paifangStoneMat,
    )
    shaft.position.set(p.x, p.h * 0.5 + 0.35, 0)
    gate.add(shaft)

    // 柱顶石雕望天吼小兽底座
    const cap = new THREE.Mesh(
      new THREE.BoxGeometry(0.56, 0.22, 0.56),
      cache.paifangCarvedMat,
    )
    cap.position.set(p.x, p.h + 0.42, 0)
    gate.add(cap)
  }

  // 中央主门横枋（底面 y = 3.92m -> 净高 3.92m >= 3.8m！正中留足 5.36m×3.92m 巨型水门！）
  const mainLowerBeam = new THREE.Mesh(
    new THREE.BoxGeometry(6.2, 0.38, 0.46),
    cache.paifangStoneMat,
  )
  mainLowerBeam.position.set(0, 4.12, 0)
  gate.add(mainLowerBeam)

  const mainUpperBeam = new THREE.Mesh(
    new THREE.BoxGeometry(6.3, 0.36, 0.5),
    cache.paifangCarvedMat,
  )
  mainUpperBeam.position.set(0, 5.25, 0)
  gate.add(mainUpperBeam)

  // 中央「跃龙门」金字石牌匾（双面可见，正背各嵌一块）
  const plaqueFrame = new THREE.Mesh(
    new THREE.BoxGeometry(2.72, 0.96, 0.34),
    cache.paifangCarvedMat,
  )
  plaqueFrame.position.set(0, 4.72, 0)
  gate.add(plaqueFrame)

  const plaqueGeo = new THREE.PlaneGeometry(2.48, 0.78)
  const plaqueFront = new THREE.Mesh(plaqueGeo, cache.longmenPlaqueMat)
  plaqueFront.position.set(0, 4.72, 0.18)
  gate.add(plaqueFront)

  const plaqueBack = new THREE.Mesh(plaqueGeo, cache.longmenPlaqueMat)
  plaqueBack.position.set(0, 4.72, -0.18)
  plaqueBack.rotation.y = Math.PI
  gate.add(plaqueBack)

  // 牌匾两侧雕花云纹石斗拱立柱
  for (const dx of [-1.95, 1.95]) {
    const strut = new THREE.Mesh(
      new THREE.BoxGeometry(0.22, 0.88, 0.32),
      cache.paifangStoneMat,
    )
    strut.position.set(dx, 4.72, 0)
    gate.add(strut)
  }

  // 辅助建造翘角琉璃金瓦庑殿顶
  const buildGoldEaveRoof = (width: number, depth: number, height: number, y: number, cx: number) => {
    const roofGroup = new THREE.Group()
    roofGroup.position.set(cx, y, 0)

    const shape = new THREE.Shape()
    const hd = depth * 0.5
    shape.moveTo(-hd, 0)
    shape.quadraticCurveTo(-hd * 0.45, height * 0.32, 0, height)
    shape.quadraticCurveTo(hd * 0.45, height * 0.32, hd, 0)
    shape.lineTo(hd, -0.12)
    shape.lineTo(0, height - 0.18)
    shape.lineTo(-hd, -0.12)
    shape.closePath()

    const extrude = new THREE.ExtrudeGeometry(shape, {
      depth: width,
      bevelEnabled: true,
      bevelThickness: 0.05,
      bevelSize: 0.05,
      bevelSegments: 2,
    })
    extrude.rotateY(Math.PI * 0.5)
    extrude.translate(-width * 0.5, 0, 0)
    const roofMesh = new THREE.Mesh(extrude, cache.paifangGoldTileMat)
    roofGroup.add(roofMesh)

    // 正脊与两端金色鸱吻翘尾
    const ridge = new THREE.Mesh(
      new THREE.BoxGeometry(width + 0.18, 0.18, 0.18),
      cache.tibetanGoldMat,
    )
    ridge.position.y = height + 0.08
    roofGroup.add(ridge)

    for (const sx of [-1, 1]) {
      const chiwen = new THREE.Mesh(
        new THREE.ConeGeometry(0.14, 0.38, 6),
        cache.tibetanGoldMat,
      )
      chiwen.position.set(sx * (width * 0.5 + 0.06), height + 0.26, 0)
      chiwen.rotation.z = -sx * 0.32
      roofGroup.add(chiwen)
    }
    gate.add(roofGroup)
  }

  // 中央宏伟主楼金瓦顶 + 左右次间阶梯金瓦顶
  buildGoldEaveRoof(6.9, 1.56, 0.92, 5.56, 0)

  for (const side of [-1, 1]) {
    const cx = side * 4.02
    const sideLower = new THREE.Mesh(
      new THREE.BoxGeometry(2.25, 0.3, 0.38),
      cache.paifangStoneMat,
    )
    sideLower.position.set(cx, 3.28, 0)
    gate.add(sideLower)

    const sideUpper = new THREE.Mesh(
      new THREE.BoxGeometry(2.35, 0.3, 0.42),
      cache.paifangCarvedMat,
    )
    sideUpper.position.set(cx, 4.18, 0)
    gate.add(sideUpper)

    buildGoldEaveRoof(2.75, 1.24, 0.68, 4.46, cx)
  }

  // 牌坊主门与次间垂挂 4 盏摇曳大红宫灯
  const lanternXs = [-4.02, -2.1, 2.1, 4.02]
  const lanternYs = [3.12, 3.92, 3.92, 3.12]
  for (let i = 0; i < lanternXs.length; i += 1) {
    const lantern = createHangingLantern(cache, lanternMat, 0.92)
    lantern.position.set(lanternXs[i], lanternYs[i], 0.24)
    gate.add(lantern)
    sways.push({
      obj: lantern,
      baseRotX: 0,
      baseRotY: 0,
      baseRotZ: 0,
      ampX: 0.06,
      ampY: 0,
      ampZ: 0.1,
      speed: 2.25 + i * 0.2,
      phase: i * 1.4,
    })
  }

  return gate
}

/** 构造 12 气囊非遗黄河羊皮筏子 */
function createSheepskinRaft(cache: WestSharedCache): THREE.Group {
  const raft = new THREE.Group()

  // 3 排 × 4 只充气羊皮囊（共 12 气囊！）
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      const bladder = new THREE.Mesh(cache.bladderGeo, cache.sheepskinMat)
      bladder.scale.set(0.92, 0.72, 1.28)
      bladder.position.set((row - 1) * 0.44, 0.02, (col - 1.5) * 0.56)
      raft.add(bladder)
    }
  }

  // 绑扎纵横深褐木杆排架
  for (let row = 0; row < 3; row += 1) {
    const pole = new THREE.Mesh(
      new THREE.CylinderGeometry(0.036, 0.036, 2.38, 6),
      cache.waterwheelDarkMat,
    )
    pole.rotation.x = Math.PI * 0.5
    pole.position.set((row - 1) * 0.44, 0.2, 0)
    raft.add(pole)
  }
  for (let col = 0; col < 4; col += 1) {
    const cross = new THREE.Mesh(
      new THREE.CylinderGeometry(0.032, 0.032, 1.22, 6),
      cache.waterwheelWoodMat,
    )
    cross.rotation.z = Math.PI * 0.5
    cross.position.set(0, 0.24, (col - 1.5) * 0.56)
    raft.add(cross)
  }

  // 长柄木桨斜搁筏面
  const oarShaft = new THREE.Mesh(
    new THREE.CylinderGeometry(0.025, 0.028, 2.25, 6),
    cache.bambooScoopMat,
  )
  oarShaft.rotation.set(Math.PI * 0.46, 0.24, 0)
  oarShaft.position.set(0.28, 0.34, 0.15)
  raft.add(oarShaft)
  const oarBlade = new THREE.Mesh(
    new THREE.BoxGeometry(0.18, 0.03, 0.52),
    cache.waterwheelWoodMat,
  )
  oarBlade.position.set(0.56, 0.2, 1.22)
  oarBlade.rotation.y = 0.24
  raft.add(oarBlade)

  return raft
}

function buildHuangheScene(mats: AtollMaterialLibrary): WestSceneBuildResult {
  const cache = getWestCache()
  const group = new THREE.Group()
  const blobs: ScenicBlobActor[] = []
  const sways: SwayAnim[] = []
  const bobs: BobAnim[] = []
  const waterfalls: WaterfallStreakAnim[] = []
  const mists: MistPuffAnim[] = []
  const leaves: FallingLeafAnim[] = []
  const rotors: RotorAnim[] = []
  const twinkles: TwinkleAnim[] = []
  const shimmers: WaterShimmerAnim[] = []
  const pointLights: Array<{ light: THREE.PointLight; baseIntensity: number; phase: number }> = []
  const glowMats: Array<{ mat: THREE.MeshStandardMaterial; baseEmissive: number }> = []

  const lanternMat = cache.redLanternMat.clone()
  const windowMat = cache.yaodongWindowMat.clone()
  glowMats.push({ mat: lanternMat, baseEmissive: 0.88 })
  glowMats.push({ mat: windowMat, baseEmissive: 0.92 })

  // ------------------------------------------------------------------
  // 1. 震撼东西双岸赤红台地黄土大峡谷（彻底破圆！中央留出宽 9.6m 奔腾黄河河道）
  // ------------------------------------------------------------------
  const cWetBank = new THREE.Color('#8f4c24')
  const cLoessDark = new THREE.Color('#8f3918')
  const cLoessRed = new THREE.Color('#bc5726')
  const cLoessOchre = new THREE.Color('#d88c48')
  const cLoessBuff = new THREE.Color('#e6b26d')
  const cDryGrass = new THREE.Color('#7a7d39')

  const sampleCanyonBank = (x: number, z: number, side: -1 | 1): number => {
    const absX = x * side // > 0 深入该侧崖体
    const n = fbm2D(x * 0.18 + 3.1, z * 0.16, side < 0 ? 41.2 : 67.8, 3)

    // 河岸线在 absX ≈ 4.8，略带自然地质蜿蜒（保证主河道 x = -4.6 .. +4.6 全线畅通！）
    const bankEdge = 4.78 + Math.sin(z * 0.28 + side) * 0.28 + (n - 0.5) * 0.45
    const inland = absX - bankEdge
    if (inland <= -0.35) return -0.95

    // 南北与外侧边缘自然收束入水
    const frontFade = 1 - smoothstep(6.2, 9.4 + Math.sin(absX * 0.5) * 0.6, z)
    const backFade = 1 - smoothstep(-11.8, -14.8, z)
    const outerFade = 1 - smoothstep(11.6, 14.8, absX)
    const env = frontFade * backFade * outerFade
    if (env <= 0.001) return -0.95

    // 西岸窑洞平台平整区（x = -6.7 .. -4.9, z = -3.4 .. +1.6 -> y = 2.05）
    if (side === -1 && z > -3.5 && z < 1.8 && absX > 4.95 && absX < 6.85) {
      const plateauBlend =
        smoothstep(4.85, 5.25, absX) *
        (1 - smoothstep(6.45, 6.95, absX)) *
        smoothstep(-3.6, -3.1, z) *
        (1 - smoothstep(1.3, 1.9, z))
      const rawSlope = smoothstep(0, 5.2, inland) * 5.2
      const stepped = Math.floor(rawSlope / 1.15) * 1.15 + smoothstep(0.15, 0.85, (rawSlope % 1.15) / 1.15) * 1.15
      const hCliff = stepped + (n - 0.48) * 0.6
      return THREE.MathUtils.lerp(hCliff * env, 2.05, plateauBlend)
    }

    // 阶梯台地状黄土高原地质断层感（明显横向岩层台阶！）
    const climb = smoothstep(-0.25, 5.8, inland)
    const baseElev = climb * (side === -1 ? 5.65 : 5.35) * (0.86 + smoothstep(7.0, -9.0, z) * 0.22)
    // 软阶梯函数雕刻横向沉积岩台地
    const stepSize = 1.18
    const stepIdx = Math.floor(baseElev / stepSize)
    const stepFrac = (baseElev - stepIdx * stepSize) / stepSize
    const terraced = (stepIdx + smoothstep(0.12, 0.58, stepFrac)) * stepSize
    const h = terraced + (n - 0.5) * 0.55 * climb
    return -0.95 + (h + 0.95) * Math.pow(env, 0.65)
  }

  const colorCanyonVertex = (h: number, x: number, z: number, out: THREE.Color): void => {
    const strata = Math.sin(h * 4.8 + fbm2D(x * 0.15, z * 0.15, 9.2, 2) * 1.6) * 0.5 + 0.5
    if (h < 0.25) {
      out.copy(cWetBank)
    } else if (h < 1.6) {
      out.copy(cLoessDark).lerp(cLoessRed, strata)
    } else if (h < 4.3) {
      out.copy(cLoessRed).lerp(cLoessOchre, strata)
      if (strata > 0.72) out.lerp(cLoessBuff, (strata - 0.72) * 1.6)
    } else {
      out.copy(cLoessOchre).lerp(cLoessBuff, 0.55)
      const grassPatch = fbm2D(x * 0.25, z * 0.25, 53.1, 2)
      if (grassPatch > 0.52) out.lerp(cDryGrass, (grassPatch - 0.52) * 1.45)
    }
  }

  // 西岸黄土大峡谷崖壁 (x = -14.8 .. -4.1)
  const westCliffGeo = createSculptedTerrainGeometry(-14.8, -4.1, -14.8, 9.6, 44, 62, (x, z, out) => {
    const h = sampleCanyonBank(x, z, -1)
    colorCanyonVertex(h, x, z, out)
    return h
  })
  const westCliff = new THREE.Mesh(
    westCliffGeo,
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.02 }),
  )
  westCliff.castShadow = true
  westCliff.receiveShadow = true
  group.add(westCliff)

  // 东岸黄土大峡谷崖壁 (x = +4.1 .. +14.8)
  const eastCliffGeo = createSculptedTerrainGeometry(4.1, 14.8, -14.8, 9.6, 44, 62, (x, z, out) => {
    const h = sampleCanyonBank(x, z, 1)
    colorCanyonVertex(h, x, z, out)
    return h
  })
  const eastCliff = new THREE.Mesh(
    eastCliffGeo,
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.02 }),
  )
  eastCliff.castShadow = true
  eastCliff.receiveShadow = true
  group.add(eastCliff)

  // 上游壶口峡谷断崖挡坝与高台河道（z = -14.6 .. -8.2, 横跨中央峡谷供给瀑布！）
  const upstreamGeo = createSculptedTerrainGeometry(-6.4, 6.4, -14.8, -7.8, 32, 24, (x, z, out) => {
    const backFade = 1 - smoothstep(-12.2, -14.8, z)
    const ledgeDrop = smoothstep(-7.9, -9.2, z)
    const midShelf = smoothstep(-7.8, -8.35, z) * (1 - ledgeDrop) * 2.18
    const gorgeWall = smoothstep(4.2, 5.8, Math.abs(x)) * 1.15
    const upperBed = ledgeDrop * (4.18 + gorgeWall)
    const h = -0.95 + (Math.max(midShelf, upperBed) + 0.95) * backFade
    colorCanyonVertex(h, x, z, out)
    return h
  })
  const upstreamCliff = new THREE.Mesh(
    upstreamGeo,
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.02 }),
  )
  upstreamCliff.castShadow = true
  upstreamCliff.receiveShadow = true
  group.add(upstreamCliff)

  // 上游峡谷奔腾金黄河面（流向壶口跌水口）
  const upperRiver = new THREE.Mesh(
    new THREE.PlaneGeometry(9.2, 4.4),
    cache.hukouFallMat,
  )
  upperRiver.rotation.x = -Math.PI * 0.5
  upperRiver.position.set(0, 4.24, -11.35)
  group.add(upperRiver)

  // ------------------------------------------------------------------
  // 2. 宏伟 2 级宽幅壶口金黄瀑布 + 翻滚白金水雾团 + 高雅柔光 3D 七色彩虹拱
  // ------------------------------------------------------------------
  const fallTiers = [
    { topY: 4.24, botY: 2.16, topZ: -9.18, botZ: -8.12, width: 9.2 },
    { topY: 2.18, botY: -0.05, topZ: -8.08, botZ: -6.82, width: 9.6 },
  ]
  for (let ti = 0; ti < fallTiers.length; ti += 1) {
    const ft = fallTiers[ti]
    const dropH = ft.topY - ft.botY
    const depthZ = ft.botZ - ft.topZ
    const veilGeo = new THREE.PlaneGeometry(ft.width, dropH * 1.12, 16, 6)
    const vPos = veilGeo.getAttribute('position') as THREE.BufferAttribute
    for (let i = 0; i < vPos.count; i += 1) {
      const vx = vPos.getX(i)
      const vy = vPos.getY(i)
      const vNorm = clamp(0.5 - vy / (dropH * 1.12), 0, 1)
      const surge = Math.sin(vx * 1.6 + ti * 2) * 0.14
      vPos.setZ(i, vNorm * depthZ + Math.sin(vNorm * Math.PI * 0.7) * 0.32 + surge)
    }
    veilGeo.computeVertexNormals()
    const veil = new THREE.Mesh(veilGeo, cache.hukouFallMat)
    veil.position.set(0, (ft.topY + ft.botY) * 0.5, ft.topZ)
    group.add(veil)

    // 每级瀑布 17 条奔腾金白水花条（共 34 条！）
    const streakCount = 17
    for (let s = 0; s < streakCount; s += 1) {
      const u = s / (streakCount - 1) - 0.5
      const sx = u * (ft.width - 0.7)
      const streak = new THREE.Mesh(cache.waterfallStreakGeo, cache.hukouFoamMat)
      group.add(streak)
      waterfalls.push({
        mesh: streak,
        x: sx,
        startY: ft.topY + 0.05,
        endY: ft.botY + 0.12,
        startZ: ft.topZ + 0.08,
        endZ: ft.botZ + 0.25,
        speed: 1.28 + (s % 5) * 0.12,
        phase: (s * 0.17 + ti * 0.37) % 1,
        baseScaleX: 1.35 + (s % 3) * 0.45,
        baseScaleY: 0.78 + (s % 2) * 0.22,
      })
    }
  }

  // 瀑布潭底翻滚白金浪沫带
  const plungeFoam = new THREE.Mesh(
    new THREE.PlaneGeometry(9.8, 1.85),
    cache.hukouFoamMat,
  )
  plungeFoam.rotation.x = -Math.PI * 0.5
  plungeFoam.position.set(0, 0.06, -6.25)
  group.add(plungeFoam)

  // 26 团分层翻滚的柔和白金水雾团
  for (let m = 0; m < 26; m += 1) {
    const u = m / 25 - 0.5
    const puff = new THREE.Mesh(cache.mistSphereGeo, cache.hukouMistMat)
    group.add(puff)
    mists.push({
      mesh: puff,
      baseX: u * 8.6 + Math.sin(m * 3.1) * 0.4,
      baseY: m < 10 ? 2.15 : 0.22,
      baseZ: m < 10 ? -7.95 : -6.15 + (m % 3) * 0.38,
      riseHeight: 1.55 + (m % 4) * 0.36,
      driftX: u * 0.45,
      driftZ: 0.75 + (m % 3) * 0.25,
      speed: 0.36 + (m % 5) * 0.06,
      phase: (m * 0.113) % 1,
      baseScale: 0.75 + (m % 4) * 0.22,
    })
  }

  // 高雅半透明柔光 3D 七色彩虹拱（横跨壶口水雾之上！）
  const rainbowGroup = new THREE.Group()
  rainbowGroup.position.set(0, 1.35, -5.65)
  rainbowGroup.rotation.y = 0.06
  for (let i = 0; i < cache.rainbowMats.length; i += 1) {
    const rad = 5.55 - i * 0.135
    const bandGeo = new THREE.TorusGeometry(rad, 0.068, 6, 40, Math.PI * 0.86)
    const band = new THREE.Mesh(bandGeo, cache.rainbowMats[i])
    band.rotation.z = Math.PI * 0.07
    rainbowGroup.add(band)
  }
  group.add(rainbowGroup)

  // ------------------------------------------------------------------
  // 3. 西岸陕北黄土窑洞（2 孔）+ 旋转直径 4.4m 巨型黄河古水车
  // ------------------------------------------------------------------
  const yaodong = createYaodongFacade(cache, windowMat, lanternMat, sways)
  yaodong.position.set(-6.55, 2.02, -0.75)
  enableShadows(yaodong, true, true)
  group.add(yaodong)

  // 窑洞门前青石庭院台地与木护栏
  const courtyard = new THREE.Mesh(
    new THREE.BoxGeometry(1.75, 0.22, 5.6),
    cache.paifangCarvedMat,
  )
  courtyard.position.set(-5.7, 1.98, -0.75)
  courtyard.receiveShadow = true
  group.add(courtyard)
  for (let p = 0; p < 5; p += 1) {
    const pz = -3.2 + p * 1.22
    const post = new THREE.Mesh(
      new THREE.CylinderGeometry(0.045, 0.05, 0.62, 6),
      cache.waterwheelDarkMat,
    )
    post.position.set(-4.92, 2.38, pz)
    group.add(post)
  }
  const railBar = new THREE.Mesh(
    new THREE.BoxGeometry(0.07, 0.07, 4.95),
    cache.waterwheelWoodMat,
  )
  railBar.position.set(-4.92, 2.62, -0.75)
  group.add(railBar)

  const yaodongLight = new THREE.PointLight('#ffaa44', 1.7, 12, 1.7)
  yaodongLight.position.set(-5.3, 3.6, -0.75)
  group.add(yaodongLight)
  pointLights.push({ light: yaodongLight, baseIntensity: 1.7, phase: 0.9 })

  // 紧贴西岸急流矗立直径 4.4m 持续匀速旋转巨型黄河木水车
  const waterwheel = createGiantYellowRiverWaterwheel(cache, rotors)
  waterwheel.position.set(-4.35, 1.98, -3.75)
  enableShadows(waterwheel, true, true)
  group.add(waterwheel)

  // ------------------------------------------------------------------
  // 4. 跨河「跃龙门」四柱三间金瓦石牌坊（z = +1.8，中央净宽 5.36m 净高 3.92m！）
  // ------------------------------------------------------------------
  const dragonGate = createDragonGatePaifang(cache, lanternMat, sways)
  dragonGate.position.set(0, 0, 1.8)
  enableShadows(dragonGate, true, true)
  group.add(dragonGate)

  const gateLight = new THREE.PointLight('#ffba52', 1.65, 14, 1.6)
  gateLight.position.set(0, 4.2, 2.35)
  group.add(gateLight)
  pointLights.push({ light: gateLight, baseIntensity: 1.65, phase: 2.1 })

  // ------------------------------------------------------------------
  // 5. 12 气囊非遗羊皮筏子 + 崖畔耐旱黄河红枣/旱柳 + 2 位白羊肚手巾小 Biu
  // ------------------------------------------------------------------
  const raft = createSheepskinRaft(cache)
  raft.position.set(-3.75, 0.06, 5.45)
  raft.rotation.y = 0.24
  enableShadows(raft, true, true)
  group.add(raft)
  bobs.push({
    obj: raft,
    baseY: 0.06,
    baseRotX: 0,
    baseRotZ: 0,
    bobAmp: 0.075,
    tiltAmp: 0.055,
    speed: 1.85,
    phase: 0.6,
  })

  // 黄土崖顶苍劲有机旱柳与灌木丛（点缀生机，绝不抢戏）
  const loessTreeCoords: Array<[number, number, -1 | 1, number, number]> = [
    [-8.8, -5.2, -1, 2.4, 0.18],
    [-9.2, 2.8, -1, 2.2, 0.53],
    [7.8, -4.6, 1, 2.5, 0.84],
    [8.6, 0.6, 1, 2.15, 1.22],
    [7.2, 4.2, 1, 2.0, 1.67],
  ]
  const loessLeafMats = [cache.loessShrubMat, cache.birchAmberMat, cache.loessShrubMat] as const
  for (const [tx, tz, side, h, seed] of loessTreeCoords) {
    const ty = Math.max(1.2, sampleCanyonBank(tx, tz, side) - 0.14)
    const tree = createOrganicBroadleafTree({
      cache,
      trunkMat: cache.darkBarkMat,
      canopyMats: loessLeafMats,
      height: h,
      leanX: -side * 0.42,
      leanZ: 0.18,
      seed,
      sways,
    })
    tree.position.set(tx, ty, tz)
    enableShadows(tree, true, true)
    group.add(tree)
  }

  // 两岸崖壁散落风化红褐巨岩
  const rockCoords: Array<[number, number, number, number]> = [
    [-5.1, 0.2, 5.2, 1.1],
    [-5.3, 0.4, 6.6, 0.85],
    [5.1, 0.2, 4.8, 1.15],
    [5.4, 0.4, -1.6, 1.2],
    [5.0, 0.1, -5.4, 1.05],
  ]
  for (let i = 0; i < rockCoords.length; i += 1) {
    const [rx, ry, rz, sc] = rockCoords[i]
    const rock = new THREE.Mesh(i % 2 === 0 ? cache.rockGeoA : cache.rockGeoB, cache.loessDarkRockMat)
    rock.position.set(rx, ry, rz)
    rock.scale.set(sc * 1.2, sc * 0.8, sc)
    rock.rotation.y = i * 1.4
    rock.castShadow = true
    rock.receiveShadow = true
    group.add(rock)
  }

  // 西岸前台亲水石阶（让河畔小 Biu 稳稳站立）
  const riverLedge = new THREE.Mesh(
    new THREE.CylinderGeometry(1.15, 1.42, 1.4, 7),
    cache.loessStrataMat,
  )
  riverLedge.position.set(-5.35, 0.35, 4.35)
  riverLedge.receiveShadow = true
  group.add(riverLedge)

  // 2 位戴 'shaanbei' 白羊肚手巾的小 Biu 守在窑洞平台与河岸
  addScenicBiu({
    group,
    blobs,
    mats,
    color: '#fbbf24',
    hat: 'shaanbei',
    x: -5.45,
    y: 2.1,
    z: -0.72,
    rotY: Math.PI * 0.42,
    scale: 0.98,
    seed: 0.22,
    waveArm: 'both',
  })
  addScenicBiu({
    group,
    blobs,
    mats,
    color: '#f97316',
    hat: 'shaanbei',
    x: -5.25,
    y: 1.05,
    z: 4.32,
    rotY: 0.88,
    scale: 0.94,
    seed: 0.67,
    waveArm: 'right',
    lanternCache: cache,
    lanternMat,
  })

  // ------------------------------------------------------------------
  // 6. 远景地平线连绵雄浑黄土高原台塬远山（半径 95–135m，南北大河峡谷开阔缺口）
  // ------------------------------------------------------------------
  const loessNearRing = buildPanoramicMountainRing({
    innerRadius: 96,
    outerRadius: 119,
    segments: 108,
    baseY: -2.0,
    peakFn: (a) => {
      // 顺南北黄河奔流方向留出开阔河谷缺口（z 轴正负两侧自然敞开地平线）
      const northRiverGap = 1 - 0.9 * Math.exp(-Math.pow(Math.atan2(Math.sin(a + Math.PI * 0.5), Math.cos(a + Math.PI * 0.5)) / 0.36, 2))
      const southRiverGap = 1 - 0.92 * Math.exp(-Math.pow(Math.atan2(Math.sin(a - Math.PI * 0.5), Math.cos(a - Math.PI * 0.5)) / 0.44, 2))
      // 平顶台塬 + 宽缓黄土梁峁轮廓
      const raw =
        13.2 +
        Math.sin(a * 5 + 0.5) * 4.6 +
        Math.cos(a * 9 - 0.7) * 3.1 +
        Math.sin(a * 14) * 1.3
      return Math.max(0.3, Math.min(18.5, raw) * northRiverGap * southRiverGap)
    },
    baseColorHex: '#d7a576',
    midColorHex: '#b25e32',
    peakColorHex: '#8d3c1c',
    flatShading: true,
  })
  group.add(loessNearRing)

  const loessFarRing = buildPanoramicMountainRing({
    innerRadius: 113,
    outerRadius: 135,
    segments: 116,
    baseY: -2.2,
    peakFn: (a) => {
      const southRiverGap = 1 - 0.84 * Math.exp(-Math.pow(Math.atan2(Math.sin(a - Math.PI * 0.5), Math.cos(a - Math.PI * 0.5)) / 0.48, 2))
      const northRiverGap = 1 - 0.76 * Math.exp(-Math.pow(Math.atan2(Math.sin(a + Math.PI * 0.5), Math.cos(a + Math.PI * 0.5)) / 0.38, 2))
      const raw =
        18.6 +
        Math.cos(a * 4 + 1.2) * 5.2 +
        Math.sin(a * 7 - 0.3) * 3.8
      return Math.max(0.5, raw * southRiverGap * northRiverGap)
    },
    baseColorHex: '#e6c298',
    midColorHex: '#c67d4c',
    peakColorHex: '#9c522c',
  })
  group.add(loessFarRing)

  return {
    group,
    dockTip: new THREE.Vector3(-3.6, 0.3, 4.6),
    labelAnchor: new THREE.Vector3(0, 6.8, -1.5),
    blobs,
    sways,
    bobs,
    waterfalls,
    mists,
    leaves,
    rotors,
    twinkles,
    shimmers,
    pointLights,
    glowMats,
  }
}

// ============================================================================
// 3. 💎 新疆 · 赛里木湖 · 蓝宝石圣湖、哈萨克毡房与天山雪峰
// ============================================================================

/** 构造精致哈萨克毡房（红蓝民族几何彩纹围带 + 雕花木门 + 穹顶天窗与炊烟 + 彩纹毛毯） */
function createKazakhYurt(opts: {
  cache: WestSharedCache
  lanternMat: THREE.Material
  scale: number
  mists: MistPuffAnim[]
  worldPos: THREE.Vector3
  seed: number
}): THREE.Group {
  const { cache, lanternMat, scale, mists, worldPos, seed } = opts
  const yurt = new THREE.Group()

  // 1. 圆石木台基（微嵌入草甸确保零悬空）
  const base = new THREE.Mesh(
    new THREE.CylinderGeometry(1.78, 1.94, 0.36, 20),
    cache.boardwalkPostMat,
  )
  base.position.y = 0.04
  yurt.add(base)

  // 2. 洁白毛毡圆柱墙体
  const wall = new THREE.Mesh(
    new THREE.CylinderGeometry(1.66, 1.68, 1.18, 22),
    cache.yurtFeltMat,
  )
  wall.position.y = 0.78
  yurt.add(wall)

  // 标志性红蓝民族几何彩纹围带（上下双道束带）
  const mainBand = new THREE.Mesh(
    new THREE.CylinderGeometry(1.69, 1.69, 0.34, 22, 1, true),
    cache.yurtBandMat,
  )
  mainBand.position.y = 1.12
  yurt.add(mainBand)

  const lowerRope = new THREE.Mesh(
    new THREE.TorusGeometry(1.69, 0.032, 6, 24),
    cache.yurtDoorMat,
  )
  lowerRope.rotation.x = Math.PI * 0.5
  lowerRope.position.y = 0.56
  yurt.add(lowerRope)

  // 3. 柔和微鼓毛毡穹顶（LatheGeometry 完美还原哈萨克毡房饱满弧顶）
  const domePts = [
    new THREE.Vector2(1.72, 0.0),
    new THREE.Vector2(1.56, 0.34),
    new THREE.Vector2(1.16, 0.74),
    new THREE.Vector2(0.62, 1.04),
    new THREE.Vector2(0.32, 1.14),
  ]
  const dome = new THREE.Mesh(new THREE.LatheGeometry(domePts, 22), cache.yurtFeltMat)
  dome.position.y = 1.34
  yurt.add(dome)

  // 穹顶顶部红蓝织锦滚边环
  const domeTrim = new THREE.Mesh(
    new THREE.TorusGeometry(1.68, 0.045, 6, 24),
    cache.yurtDoorMat,
  )
  domeTrim.rotation.x = Math.PI * 0.5
  domeTrim.position.y = 1.36
  yurt.add(domeTrim)

  // 4. 经典木质「恰尼拉克」(Shangyrak) 穹顶天窗与烟囱
  const shangyrakRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.34, 0.042, 7, 16),
    cache.boardwalkPostMat,
  )
  shangyrakRing.rotation.x = Math.PI * 0.5
  shangyrakRing.position.y = 2.48
  yurt.add(shangyrakRing)

  for (let i = 0; i < 3; i += 1) {
    const bar = new THREE.Mesh(
      new THREE.BoxGeometry(0.64, 0.035, 0.035),
      cache.yurtDoorMat,
    )
    bar.position.y = 2.5
    bar.rotation.y = (i / 3) * Math.PI
    yurt.add(bar)
  }

  // 轻袅升腾炊烟粒子
  for (let m = 0; m < 6; m += 1) {
    const puff = new THREE.Mesh(cache.mistSphereGeo, cache.smokeMat)
    mists.push({
      mesh: puff,
      baseX: worldPos.x,
      baseY: worldPos.y + 2.6 * scale,
      baseZ: worldPos.z,
      riseHeight: 2.35 * scale,
      driftX: 0.78,
      driftZ: -0.45,
      speed: 0.22 + (m % 3) * 0.04,
      phase: (seed + m * 0.165) % 1,
      baseScale: (0.28 + (m % 3) * 0.1) * scale,
    })
  }

  // 5. 精致雕花朱红双开木门（朝向 +Z 湖湾，门缝透出暖金光）
  const doorFrame = new THREE.Mesh(
    new THREE.BoxGeometry(0.84, 1.14, 0.24),
    cache.yurtDoorMat,
  )
  doorFrame.position.set(0, 0.74, 1.56)
  yurt.add(doorFrame)

  const doorGlow = new THREE.Mesh(
    new THREE.PlaneGeometry(0.62, 0.94),
    lanternMat,
  )
  doorGlow.position.set(0, 0.72, 1.685)
  yurt.add(doorGlow)

  // 双扇雕花门板微敞
  for (const side of [-1, 1]) {
    const leaf = new THREE.Mesh(
      new THREE.BoxGeometry(0.28, 0.92, 0.05),
      cache.boardwalkPlankMat,
    )
    leaf.position.set(side * 0.22, 0.72, 1.72)
    leaf.rotation.y = side * 0.28
    yurt.add(leaf)
  }
  const lintel = new THREE.Mesh(
    new THREE.BoxGeometry(0.98, 0.14, 0.3),
    cache.tibetanGoldMat,
  )
  lintel.position.set(0, 1.32, 1.58)
  yurt.add(lintel)

  // 6. 毡房前彩纹哈萨克毛毯与小矮木茶几
  const rug = new THREE.Mesh(new THREE.BoxGeometry(1.65, 0.035, 1.25), cache.yurtRugMat)
  rug.position.set(0, 0.12, 2.48)
  yurt.add(rug)

  const table = new THREE.Mesh(
    new THREE.CylinderGeometry(0.32, 0.34, 0.18, 8),
    cache.boardwalkPostMat,
  )
  table.position.set(0, 0.22, 2.48)
  yurt.add(table)

  const campLantern = new THREE.Mesh(
    new THREE.CylinderGeometry(0.06, 0.075, 0.18, 8),
    lanternMat,
  )
  campLantern.position.set(0.08, 0.39, 2.45)
  yurt.add(campLantern)

  yurt.scale.setScalar(scale)
  return yurt
}

/** 构造修长雅致的蓝白环湖灯塔（玻璃灯室散发柔和暖金光晕，严禁不透明白锥片！） */
function createSailimuLighthouse(
  cache: WestSharedCache,
  glassMat: THREE.Material,
  twinkles: TwinkleAnim[],
): THREE.Group {
  const lh = new THREE.Group()

  // 1. 蓝白石砌八角台基
  const plinth = new THREE.Mesh(
    new THREE.CylinderGeometry(0.86, 0.98, 0.44, 12),
    cache.lighthouseBlueMat,
  )
  plinth.position.y = 0.22
  lh.add(plinth)

  // 2. 修长微收洁白塔身 + 两道经典宝石蓝环带
  const tower = new THREE.Mesh(
    new THREE.CylinderGeometry(0.48, 0.74, 2.85, 16),
    cache.lighthouseWhiteMat,
  )
  tower.position.y = 1.82
  lh.add(tower)

  const bandLow = new THREE.Mesh(
    new THREE.CylinderGeometry(0.65, 0.69, 0.32, 16),
    cache.lighthouseBlueMat,
  )
  bandLow.position.y = 1.15
  lh.add(bandLow)

  const bandHigh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.52, 0.56, 0.28, 16),
    cache.lighthouseBlueMat,
  )
  bandHigh.position.y = 2.42
  lh.add(bandHigh)

  // 精致拱形蓝框小门与舷窗
  const door = new THREE.Mesh(
    new THREE.BoxGeometry(0.32, 0.66, 0.14),
    cache.lighthouseBlueMat,
  )
  door.position.set(0, 0.72, 0.68)
  lh.add(door)
  const porthole = new THREE.Mesh(
    new THREE.CylinderGeometry(0.11, 0.11, 0.1, 10),
    glassMat,
  )
  porthole.rotation.x = Math.PI * 0.5
  porthole.position.set(0, 1.84, 0.59)
  lh.add(porthole)

  // 3. 挑出式观景廊台与细栏杆
  const gallery = new THREE.Mesh(
    new THREE.CylinderGeometry(0.76, 0.56, 0.18, 16),
    cache.lighthouseWhiteMat,
  )
  gallery.position.y = 3.28
  lh.add(gallery)

  const railRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.72, 0.028, 6, 20),
    cache.lighthouseBlueMat,
  )
  railRing.rotation.x = Math.PI * 0.5
  railRing.position.y = 3.62
  lh.add(railRing)

  for (let i = 0; i < 8; i += 1) {
    const ang = (i / 8) * TAU
    const stanchion = new THREE.Mesh(
      new THREE.CylinderGeometry(0.018, 0.018, 0.28, 5),
      cache.lighthouseBlueMat,
    )
    stanchion.position.set(Math.cos(ang) * 0.72, 3.48, Math.sin(ang) * 0.72)
    lh.add(stanchion)
  }

  // 4. 晶莹暖金玻璃灯室（柔和球形微光光晕，彻底杜绝丑陋白锥片！）
  const glassRoom = new THREE.Mesh(
    new THREE.CylinderGeometry(0.42, 0.42, 0.62, 14),
    glassMat,
  )
  glassRoom.position.y = 3.68
  lh.add(glassRoom)

  // 6 根精致蓝色窗棂立柱
  for (let i = 0; i < 6; i += 1) {
    const ang = (i / 6) * TAU
    const mullion = new THREE.Mesh(
      new THREE.CylinderGeometry(0.022, 0.022, 0.64, 5),
      cache.lighthouseBlueMat,
    )
    mullion.position.set(Math.cos(ang) * 0.43, 3.68, Math.sin(ang) * 0.43)
    lh.add(mullion)
  }

  // 柔和呼吸暖金玻璃球光晕（AdditiveBlending，温润雅致）
  const halo = new THREE.Mesh(cache.sphereUnit, cache.lighthouseHaloMat)
  halo.position.y = 3.68
  halo.scale.setScalar(0.95)
  lh.add(halo)
  twinkles.push({
    mesh: halo,
    baseScale: 0.95,
    amp: 0.14,
    speed: 2.1,
    phase: 0.3,
  })

  // 5. 宝石蓝弧形穹顶与金色避雷针尖
  const cupola = new THREE.Mesh(
    new THREE.SphereGeometry(0.46, 14, 10, 0, TAU, 0, Math.PI * 0.55),
    cache.lighthouseBlueMat,
  )
  cupola.position.y = 3.96
  lh.add(cupola)

  const finial = new THREE.Mesh(
    new THREE.ConeGeometry(0.06, 0.44, 8),
    cache.tibetanGoldMat,
  )
  finial.position.y = 4.56
  lh.add(finial)

  return lh
}

/** 构造辽阔地平线天山雪峰群天际线（半径 95–135m，宽缓绵延 + 南侧开阔湖谷缺口 + 底部自然融雾，彻底告别“火山口”环） */
function createTianshanSnowPeaksRing(): THREE.Group {
  const range = new THREE.Group()

  // 南/东南宽阔湖谷衰减因子：让赛里木湖开阔湖面向天际线敞开，北/西/东连绵天山雄伟起伏
  const lakeHorizonEnvelope = (a: number): number => {
    const southGap = Math.exp(-Math.pow(Math.atan2(Math.sin(a - 1.38), Math.cos(a - 1.38)) / 0.72, 2))
    const eastGap = Math.exp(-Math.pow(Math.atan2(Math.sin(a - 0.18), Math.cos(a - 0.18)) / 0.42, 2))
    return clamp(1 - southGap * 0.92 - eastGap * 0.55, 0.05, 1)
  }

  // 底层宽缓天山山麓带（半径 95–122m，自然沉入远雾地平线）
  const baseCollar = buildPanoramicMountainRing({
    innerRadius: 95,
    outerRadius: 122,
    segments: 128,
    baseY: -2.4,
    peakFn: (a) => {
      const env = lakeHorizonEnvelope(a)
      const northBoost = Math.sin(a) < 0 ? 1.26 : 0.78
      const raw =
        (13.5 +
          Math.sin(a * 6 + 0.4) * 4.8 +
          Math.cos(a * 10 - 0.9) * 3.4 +
          Math.sin(a * 4 + 2.1) * 3.2) *
        northBoost
      return Math.max(0.2, raw * env)
    },
    baseColorHex: '#9ac4e2',
    midColorHex: '#5b88b8',
    peakColorHex: '#edf6ff',
    flatShading: true,
  })
  range.add(baseCollar)

  // 远层绵延冰川雪山背景带（半径 114–135m），增添纵深层叠感
  const farSnowRidge = buildPanoramicMountainRing({
    innerRadius: 114,
    outerRadius: 135,
    segments: 128,
    baseY: -2.6,
    peakFn: (a) => {
      const env = lakeHorizonEnvelope(a)
      const northBoost = Math.sin(a) < 0 ? 1.3 : 0.72
      const raw =
        (18.5 +
          Math.cos(a * 5 + 1.1) * 6.2 +
          Math.sin(a * 9 - 0.4) * 4.1 +
          Math.cos(a * 13 + 0.8) * 2.0) *
        northBoost
      return Math.max(0.2, raw * env)
    },
    baseColorHex: '#b4d6ee',
    midColorHex: '#7da8d4',
    peakColorHex: '#f4faff',
  })
  range.add(farSnowRidge)

  // 16 座宽肩远景天山主雪峰（半径 104–130m 沿北/西/东天际线连绵错落，敞开南侧广阔湖谷）
  const peakCount = 16
  const cRock = new THREE.Color('#4b6b8c')
  const cGlacierBlue = new THREE.Color('#7fb5e2')
  const cSnowBright = new THREE.Color('#f8fcff')
  const tmpCol = new THREE.Color()

  for (let i = 0; i < peakCount; i += 1) {
    const baseAng = (i / peakCount) * TAU + (i % 2 === 0 ? 0.08 : -0.06)
    const env = lakeHorizonEnvelope(baseAng)
    // 开阔湖谷方位不立陡峰，保持水天一色的辽阔湖景
    if (env < 0.28) continue

    const northBonus = Math.sin(baseAng) < 0 ? 1.24 : 0.86
    const dist = 104 + ((i * 5.7) % 24)
    const peakH = (20.5 + ((i * 6.1) % 11.5)) * northBonus * env
    const peakR = 16.5 + ((i * 4.3) % 9.5)

    // 8 棱宽广平缓山肩雪峰，消除细窄尖刺感，底缘深埋水雾之下
    const geo = new THREE.ConeGeometry(peakR, peakH, 8, 5)
    const pos = geo.getAttribute('position') as THREE.BufferAttribute
    const colors = new Float32Array(pos.count * 3)

    for (let vi = 0; vi < pos.count; vi += 1) {
      let x = pos.getX(vi)
      const y = pos.getY(vi)
      let z = pos.getZ(vi)
      const hNorm = clamp((y + peakH * 0.5) / peakH, 0, 1) // 0=base, 1=summit
      const ang = Math.atan2(z, x)
      // 宽广自然山脊与副肩轮廓
      const ridge = 1 + Math.cos(ang * 3 + i * 1.7) * 0.28 * (1 - hNorm * 0.62)
      // 底部微向外舒展呈宽缓山脚裙边
      const skirt = 1 + Math.pow(1 - hNorm, 2.0) * 0.24
      x *= ridge * skirt
      z *= ridge * skirt
      pos.setXYZ(vi, x, y, z)

      // 朝向太阳（+X/+Z 方向）呈皑皑纯白积雪，背光面呈梦幻冰川蓝，山麓露苍蓝岩脊
      const sunFacing = Math.cos(ang - 0.7) * 0.5 + 0.5
      if (hNorm < 0.34) {
        tmpCol.copy(cRock).lerp(cGlacierBlue, smoothstep(0.05, 0.34, hNorm))
      } else {
        const snowLine = smoothstep(0.32, 0.72, hNorm + sunFacing * 0.18)
        tmpCol.copy(cGlacierBlue).lerp(cSnowBright, snowLine)
        if (sunFacing < 0.45 && hNorm < 0.88) {
          tmpCol.lerp(cGlacierBlue, (0.45 - sunFacing) * 0.85)
        }
      }
      colors[vi * 3] = tmpCol.r
      colors[vi * 3 + 1] = tmpCol.g
      colors[vi * 3 + 2] = tmpCol.b
    }

    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    geo.computeVertexNormals()

    const peakMesh = new THREE.Mesh(
      geo,
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.8,
        metalness: 0.03,
        flatShading: true,
        fog: true,
      }),
    )
    peakMesh.position.set(Math.cos(baseAng) * dist, peakH * 0.5 - 2.6, Math.sin(baseAng) * dist)
    peakMesh.rotation.y = baseAng + i * 0.7
    peakMesh.castShadow = false
    peakMesh.receiveShadow = false
    range.add(peakMesh)
  }

  return range
}

function buildSailimuScene(mats: AtollMaterialLibrary): WestSceneBuildResult {
  const cache = getWestCache()
  const group = new THREE.Group()
  const blobs: ScenicBlobActor[] = []
  const sways: SwayAnim[] = []
  const bobs: BobAnim[] = []
  const waterfalls: WaterfallStreakAnim[] = []
  const mists: MistPuffAnim[] = []
  const leaves: FallingLeafAnim[] = []
  const rotors: RotorAnim[] = []
  const twinkles: TwinkleAnim[] = []
  const shimmers: WaterShimmerAnim[] = []
  const pointLights: Array<{ light: THREE.PointLight; baseIntensity: number; phase: number }> = []
  const glowMats: Array<{ mat: THREE.MeshStandardMaterial; baseEmissive: number }> = []

  const lanternMat = mats.lanternGlow.clone()
  const lhGlassMat = cache.lighthouseGlassMat.clone()
  glowMats.push({ mat: lanternMat, baseEmissive: 1.0 })
  glowMats.push({ mat: lhGlassMat, baseEmissive: 1.25 })

  // ------------------------------------------------------------------
  // 1. 月牙形高原草甸与金黄鹅卵石湖岸（北西侧 x=-14..+7, z=-12..+0.5，
  //    南东侧 z=+1..+14 彻底敞开大片蓝宝石镜面湖湾给白天鹅与高白鲑！）
  // ------------------------------------------------------------------
  const cSubmergedPebble = new THREE.Color('#7ca8b8')
  const cGoldPebble = new THREE.Color('#d8c088')
  const cMeadowBright = new THREE.Color('#6ca84e')
  const cMeadowRich = new THREE.Color('#468440')
  const cHighlandSlate = new THREE.Color('#6d8560')

  const sampleSailimuHeight = (x: number, z: number): number => {
    // 构造自然月牙形湖湾岸线：向东南 (x > -1, z > -1.5) 优雅内弯敞开蓝宝石湖面
    const bayCenterX = 3.2
    const bayCenterZ = 4.6
    const bayDist = Math.hypot((x - bayCenterX) * 0.78, (z - bayCenterZ) * 0.96)
    const n = fbm2D(x * 0.16 + 2.4, z * 0.16 - 1.3, 83.5, 3)

    // 岸线半径随噪声微幅蜿蜒（确保 z > +0.8 区域全在水下，给白天鹅留出开阔镜面！）
    const shoreCut = smoothstep(5.4, 7.6 + (n - 0.5) * 1.4, bayDist)
    const southCut = 1 - smoothstep(-0.8, 1.35 + Math.sin(x * 0.35) * 0.45, z)
    const eastCut = 1 - smoothstep(5.2, 8.2, x)
    const westCut = 1 - smoothstep(-11.8, -14.6, x)
    const northCut = 1 - smoothstep(-10.5, -13.6, z)

    const landMask = shoreCut * southCut * eastCut * westCut * northCut
    if (landMask <= 0.001) return -0.95

    // 越往西北高坡（x < -4, z < -5）草甸越舒缓抬升至 y = 2.65m
    const nwRise = smoothstep(1.5, -10.5, z) * 1.65 + smoothstep(3.5, -11.5, x) * 1.15
    const rolling = (n - 0.42) * 0.72
    const rawH = 0.28 + nwRise + rolling
    return -0.95 + (rawH + 0.95) * Math.pow(landMask, 0.58)
  }

  const meadowGeo = createSculptedTerrainGeometry(-14.8, 8.6, -13.8, 2.2, 74, 56, (x, z, out) => {
    const h = sampleSailimuHeight(x, z)
    const n = fbm2D(x * 0.28, z * 0.28, 37.9, 2)
    if (h < 0.04) {
      out.copy(cSubmergedPebble).lerp(cGoldPebble, smoothstep(-0.55, 0.04, h))
    } else if (h < 0.36) {
      out.copy(cGoldPebble).lerp(cMeadowBright, smoothstep(0.06, 0.36, h))
    } else if (h < 1.85) {
      out.copy(cMeadowBright).lerp(cMeadowRich, smoothstep(0.36, 1.85, h) * 0.75 + n * 0.25)
    } else {
      out.copy(cMeadowRich).lerp(cHighlandSlate, smoothstep(1.85, 3.0, h) * 0.55)
    }
    return h
  })
  const meadowMesh = new THREE.Mesh(
    meadowGeo,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.02,
    }),
  )
  meadowMesh.castShadow = true
  meadowMesh.receiveShadow = true
  group.add(meadowMesh)

  // ------------------------------------------------------------------
  // 2. 优雅平滑连贯 S 弯木栈道（终点 (5.2, 3.2)）+ 精致蓝白环湖灯塔
  // ------------------------------------------------------------------
  const boardwalkY = 0.42
  const sCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.85, boardwalkY, -1.75),
    new THREE.Vector3(2.25, boardwalkY, -0.55),
    new THREE.Vector3(2.82, boardwalkY, 1.05),
    new THREE.Vector3(4.08, boardwalkY, 2.25),
    new THREE.Vector3(5.2, boardwalkY, 3.2),
  ])

  // 左右两条连续光滑弯曲纵梁（确保栈道如丝带般连贯顺滑，绝不散乱！）
  const leftRailPts: THREE.Vector3[] = []
  const rightRailPts: THREE.Vector3[] = []
  const handrailPtsL: THREE.Vector3[] = []
  const handrailPtsR: THREE.Vector3[] = []
  const plankCount = 54
  const plankGeo = new THREE.BoxGeometry(1.18, 0.075, 0.165)
  const pt = new THREE.Vector3()
  const tan = new THREE.Vector3()

  for (let i = 0; i <= plankCount; i += 1) {
    const t = i / plankCount
    sCurve.getPointAt(t, pt)
    sCurve.getTangentAt(t, tan)
    const yaw = Math.atan2(tan.x, tan.z)
    const rightX = Math.cos(yaw)
    const rightZ = -Math.sin(yaw)

    // 紧密顺滑拼接木板
    const plank = new THREE.Mesh(plankGeo, cache.boardwalkPlankMat)
    plank.position.copy(pt)
    plank.rotation.y = yaw
    plank.castShadow = true
    plank.receiveShadow = true
    group.add(plank)

    if (i % 3 === 0 || i === plankCount) {
      leftRailPts.push(new THREE.Vector3(pt.x - rightX * 0.52, boardwalkY - 0.06, pt.z - rightZ * 0.52))
      rightRailPts.push(new THREE.Vector3(pt.x + rightX * 0.52, boardwalkY - 0.06, pt.z + rightZ * 0.52))
      if (i <= plankCount - 4) {
        handrailPtsL.push(new THREE.Vector3(pt.x - rightX * 0.55, boardwalkY + 0.48, pt.z - rightZ * 0.55))
        handrailPtsR.push(new THREE.Vector3(pt.x + rightX * 0.55, boardwalkY + 0.48, pt.z + rightZ * 0.55))
      }
    }

    // 每隔 5 块木板立入水细木桩 + 优雅低护栏短柱
    if (i % 5 === 0 && i < plankCount - 3) {
      for (const side of [-1, 1]) {
        const px = pt.x + rightX * side * 0.55
        const pz = pt.z + rightZ * side * 0.55
        const piling = new THREE.Mesh(
          new THREE.CylinderGeometry(0.048, 0.058, 1.38, 6),
          cache.boardwalkPostMat,
        )
        piling.position.set(px, boardwalkY - 0.65, pz)
        group.add(piling)

        const post = new THREE.Mesh(
          new THREE.CylinderGeometry(0.036, 0.04, 0.52, 6),
          cache.boardwalkPostMat,
        )
        post.position.set(px, boardwalkY + 0.25, pz)
        group.add(post)
      }
    }
  }

  // 连续顺滑底纵梁与细木扶手索
  const railCurveL = new THREE.CatmullRomCurve3(leftRailPts)
  const railCurveR = new THREE.CatmullRomCurve3(rightRailPts)
  group.add(new THREE.Mesh(new THREE.TubeGeometry(railCurveL, 36, 0.055, 5, false), cache.boardwalkPostMat))
  group.add(new THREE.Mesh(new THREE.TubeGeometry(railCurveR, 36, 0.055, 5, false), cache.boardwalkPostMat))
  if (handrailPtsL.length >= 2) {
    group.add(
      new THREE.Mesh(
        new THREE.TubeGeometry(new THREE.CatmullRomCurve3(handrailPtsL), 32, 0.025, 5, false),
        cache.boardwalkPlankMat,
      ),
    )
    group.add(
      new THREE.Mesh(
        new THREE.TubeGeometry(new THREE.CatmullRomCurve3(handrailPtsR), 32, 0.025, 5, false),
        cache.boardwalkPlankMat,
      ),
    )
  }

  // 栈道末端 (5.2, 3.2) 圆形湖心观景木平台 + 蓝白环湖灯塔
  const endDeck = new THREE.Mesh(
    new THREE.CylinderGeometry(1.42, 1.48, 0.14, 18),
    cache.boardwalkPlankMat,
  )
  endDeck.position.set(5.2, boardwalkY, 3.2)
  endDeck.castShadow = true
  endDeck.receiveShadow = true
  group.add(endDeck)

  for (let p = 0; p < 6; p += 1) {
    const ang = (p / 6) * TAU
    const pile = new THREE.Mesh(
      new THREE.CylinderGeometry(0.065, 0.075, 1.35, 6),
      cache.boardwalkPostMat,
    )
    pile.position.set(5.2 + Math.cos(ang) * 1.18, boardwalkY - 0.65, 3.2 + Math.sin(ang) * 1.18)
    group.add(pile)
  }

  const lighthouse = createSailimuLighthouse(cache, lhGlassMat, twinkles)
  lighthouse.position.set(5.2, boardwalkY + 0.06, 3.2)
  lighthouse.rotation.y = -0.55
  enableShadows(lighthouse, true, true)
  group.add(lighthouse)

  const lhLight = new THREE.PointLight('#fde68a', 1.8, 13, 1.7)
  lhLight.position.set(5.2, boardwalkY + 3.75, 3.2)
  group.add(lhLight)
  pointLights.push({ light: lhLight, baseIntensity: 1.8, phase: 0.5 })

  // ------------------------------------------------------------------
  // 3. 2 座错落洁白哈萨克毡房（拉开高坡与缓坡间距 + 轻袅炊烟）
  // ------------------------------------------------------------------
  const yurtSpecs: Array<{ x: number; z: number; rotY: number; scale: number; seed: number }> = [
    { x: -5.65, z: -5.25, rotY: 0.45, scale: 1.12, seed: 0.15 },
    { x: -0.35, z: -7.15, rotY: 0.18, scale: 0.94, seed: 0.62 },
  ]
  for (const ys of yurtSpecs) {
    const y = Math.max(0.45, sampleSailimuHeight(ys.x, ys.z) - 0.06)
    const yurt = createKazakhYurt({
      cache,
      lanternMat,
      scale: ys.scale,
      mists,
      worldPos: new THREE.Vector3(ys.x, y, ys.z),
      seed: ys.seed,
    })
    yurt.position.set(ys.x, y, ys.z)
    yurt.rotation.y = ys.rotY
    enableShadows(yurt, true, true)
    group.add(yurt)

    const campLight = new THREE.PointLight('#ffca72', 1.15, 9, 1.8)
    campLight.position.set(ys.x + Math.sin(ys.rotY) * 1.8, y + 1.2, ys.z + Math.cos(ys.rotY) * 1.8)
    group.add(campLight)
    pointLights.push({ light: campLight, baseIntensity: 1.15, phase: ys.seed * 6 })
  }

  // 把毡房炊烟球体挂入场景
  for (let i = 0; i < mists.length; i += 1) {
    group.add(mists[i].mesh)
  }

  // ------------------------------------------------------------------
  // 4. 8 棵多层级自然枝叶覆雪天山云杉 + 48 簇金黄高原野花 + 高原卵石
  // ------------------------------------------------------------------
  const sprucePlacements: Array<[number, number, number, number]> = [
    [-11.2, -4.4, 1.22, 0.14],
    [-9.6, -7.8, 1.38, 0.37],
    [-8.6, -2.5, 1.05, 0.61],
    [-6.6, -9.5, 1.32, 0.85],
    [-3.1, -10.2, 1.26, 1.12],
    [1.6, -9.0, 1.18, 1.44],
    [4.1, -6.4, 1.12, 1.78],
    [5.4, -4.1, 0.96, 2.05],
  ]
  for (const [sx, sz, sc, seed] of sprucePlacements) {
    const sy = Math.max(0.35, sampleSailimuHeight(sx, sz) - 0.16)
    const spruce = createLayeredSpruceTree({
      cache,
      foliageMat: cache.tianshanSpruceMat,
      snowy: true,
      scale: sc,
      seed,
      sways,
    })
    spruce.position.set(sx, sy, sz)
    enableShadows(spruce, true, true)
    group.add(spruce)
  }

  // 48 簇金黄高原野花（金莲花/金黄毛茛/高原紫鸢尾，错落铺满草甸！）
  const flowerMats = [
    cache.wildflowerGoldMat,
    cache.wildflowerGoldMat,
    cache.wildflowerAmberMat,
    cache.wildflowerVioletMat,
  ] as const
  const flowerBloomGeo = new THREE.DodecahedronGeometry(0.115, 0)
  const flowerTuftGeo = new THREE.ConeGeometry(0.18, 0.18, 5)
  let flowersPlaced = 0
  for (let i = 0; i < 80 && flowersPlaced < 48; i += 1) {
    const fx = -11.4 + hash2D(i, 3, 19.7) * 16.2
    const fz = -10.2 + hash2D(i, 7, 41.3) * 9.6
    // 避开 2 座毡房基底范围
    if (Math.hypot(fx + 5.65, fz + 5.25) < 2.6) continue
    if (Math.hypot(fx + 0.35, fz + 7.15) < 2.2) continue
    const fy = sampleSailimuHeight(fx, fz)
    if (fy < 0.34) continue

    const cluster = new THREE.Group()
    cluster.position.set(fx, fy + 0.02, fz)
    const tuft = new THREE.Mesh(flowerTuftGeo, cache.wildflowerStemMat)
    tuft.position.y = 0.08
    cluster.add(tuft)

    const bloomMat = flowerMats[flowersPlaced % flowerMats.length]
    const subCount = 3 + (flowersPlaced % 2)
    for (let b = 0; b < subCount; b += 1) {
      const ang = (b / subCount) * TAU + flowersPlaced
      const r = 0.08 + (b % 2) * 0.09
      const bloom = new THREE.Mesh(flowerBloomGeo, bloomMat)
      bloom.position.set(Math.cos(ang) * r, 0.17 + (b % 2) * 0.07, Math.sin(ang) * r)
      bloom.scale.setScalar(0.82 + (b % 3) * 0.22)
      cluster.add(bloom)
    }
    group.add(cluster)

    if (flowersPlaced % 3 === 0) {
      sways.push({
        obj: cluster,
        baseRotX: 0,
        baseRotY: 0,
        baseRotZ: 0,
        ampX: 0.08,
        ampY: 0,
        ampZ: 0.09,
        speed: 2.0 + (flowersPlaced % 4) * 0.3,
        phase: flowersPlaced * 0.7,
      })
    }
    flowersPlaced += 1
  }

  // 湖岸散落高原冰川卵石
  const boulderCoords: Array<[number, number, number]> = [
    [-9.5, -0.6, 0.88],
    [-7.1, -1.5, 0.72],
    [-2.5, -1.9, 0.66],
    [2.6, -2.5, 0.78],
    [4.6, -2.2, 0.64],
  ]
  for (let i = 0; i < boulderCoords.length; i += 1) {
    const [bx, bz, sc] = boulderCoords[i]
    const by = Math.max(-0.05, sampleSailimuHeight(bx, bz))
    const boulder = new THREE.Mesh(i % 2 === 0 ? cache.rockGeoA : cache.rockGeoB, cache.alpineBoulderMat)
    boulder.position.set(bx, by + 0.05, bz)
    boulder.scale.set(sc * 1.15, sc * 0.65, sc)
    boulder.rotation.y = i * 1.8
    boulder.castShadow = true
    boulder.receiveShadow = true
    group.add(boulder)
  }

  // ------------------------------------------------------------------
  // 5. 湖畔浅水晶莹半透明蓝冰碎块 + 微光闪点 + 2 位新疆花帽小 Biu
  // ------------------------------------------------------------------
  const iceClusters: Array<[number, number, number]> = [
    [-8.6, 0.35, 1.05],
    [-6.3, -0.35, 0.92],
    [-4.1, -0.85, 0.85],
    [-1.4, -1.05, 0.78],
    [3.2, -1.55, 0.88],
    [5.8, -1.35, 0.96],
  ]
  for (let i = 0; i < iceClusters.length; i += 1) {
    const [ix, iz, sc] = iceClusters[i]
    const iceGroup = new THREE.Group()
    iceGroup.position.set(ix, 0.04, iz)
    for (let k = 0; k < 3; k += 1) {
      const shard = new THREE.Mesh(cache.iceShardGeo, cache.blueIceMat)
      const kAng = k * 2.1 + i
      shard.position.set(Math.cos(kAng) * 0.28 * sc, 0.14 * sc * (1 - k * 0.18), Math.sin(kAng) * 0.24 * sc)
      shard.scale.set(0.65 * sc, (1.15 - k * 0.22) * sc, 0.55 * sc)
      shard.rotation.set(0.18 * (k - 1), kAng, 0.22 * (1 - k))
      iceGroup.add(shard)
    }
    group.add(iceGroup)

    // 冰面微光闪点
    const sparkle = new THREE.Mesh(cache.sparkleGeo, cache.iceSparkleMat)
    sparkle.position.set(ix, 0.42 * sc, iz)
    group.add(sparkle)
    twinkles.push({
      mesh: sparkle,
      baseScale: 0.9,
      amp: 0.65,
      speed: 2.6 + (i % 3) * 0.55,
      phase: i * 1.15,
    })
  }

  // 2 位戴 'doppa' 新疆花帽的小 Biu 在草甸与栈道口欢快挥手
  const biu1Y = Math.max(0.4, sampleSailimuHeight(-3.2, -2.85))
  addScenicBiu({
    group,
    blobs,
    mats,
    color: '#38bdf8',
    hat: 'doppa',
    x: -3.2,
    y: biu1Y + 0.04,
    z: -2.85,
    rotY: 0.32,
    scale: 0.96,
    seed: 0.19,
    waveArm: 'both',
  })

  const biu2Y = Math.max(0.44, sampleSailimuHeight(0.85, -1.65))
  addScenicBiu({
    group,
    blobs,
    mats,
    color: '#f472b6',
    hat: 'doppa',
    x: 0.92,
    y: Math.max(biu2Y, boardwalkY + 0.06),
    z: -1.55,
    rotY: 0.48,
    scale: 0.94,
    seed: 0.78,
    waveArm: 'right',
    lanternCache: cache,
    lanternMat,
  })

  // ------------------------------------------------------------------
  // 6. 震撼 360° 天山雪峰群天际线（14 座雄伟雪山，半径 38–56m）
  // ------------------------------------------------------------------
  group.add(createTianshanSnowPeaksRing())

  return {
    group,
    dockTip: new THREE.Vector3(5.2, 0.48, 3.2),
    labelAnchor: new THREE.Vector3(-1.8, 5.4, -3.5),
    blobs,
    sways,
    bobs,
    waterfalls,
    mists,
    leaves,
    rotors,
    twinkles,
    shimmers,
    pointLights,
    glowMats,
  }
}

// ============================================================================
// 主路由入口：buildChinaScenicWest（零 GC update 循环 + 完整 AnimatedIslandHandle）
// ============================================================================

function resolveWestPlacement(key: ChinaWestKey): IslandPlacement {
  const district = BIU_TOWN_DISTRICTS.find((d) => d.key === key)
  if (district) {
    return buildConstructionScenePlacements(district)[0]
  }
  return {
    id: `fishery-${key}`,
    kind: 'construction',
    archetype: 'harbour',
    landmarkKey: key,
    x: 0,
    z: 0,
    radius: 5.9,
    shoalRadius: 10.7,
    peakHeight: 1.8,
    seed: key === 'jiuzhaigou' ? 0.21 : key === 'huanghe' ? 0.53 : 0.87,
    gx: 0,
    gz: 0,
    accentColor: key === 'jiuzhaigou' ? '#06b6d4' : key === 'huanghe' ? '#f59e0b' : '#38bdf8',
  }
}

export function buildChinaScenicWest(
  key: ChinaWestKey,
  mats: AtollMaterialLibrary,
): AnimatedIslandHandle {
  const placement = resolveWestPlacement(key)
  const rootGroup = new THREE.Group()
  rootGroup.position.set(placement.x, 0, placement.z)

  // 1. 不可见拾取代理体（零视觉遮挡、无发光圆环）
  const hitGeo = new THREE.CylinderGeometry(7.2, 7.6, 5.4, 16)
  const hitMat = new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0,
    colorWrite: false,
    depthWrite: false,
  })
  const hitMesh = new THREE.Mesh(hitGeo, hitMat)
  hitMesh.position.y = 2.4
  hitMesh.userData = {
    islandId: placement.id,
    kind: placement.kind,
    landmarkKey: placement.landmarkKey,
  }
  rootGroup.add(hitMesh)

  // 2. 分发构建 3 座西部/北方中国绝美大山水场景
  const built =
    key === 'jiuzhaigou'
      ? buildJiuzhaigouScene(mats)
      : key === 'huanghe'
        ? buildHuangheScene(mats)
        : buildSailimuScene(mats)

  rootGroup.add(built.group)

  const {
    blobs,
    sways,
    bobs,
    waterfalls,
    mists,
    leaves,
    rotors,
    twinkles,
    shimmers,
    pointLights,
    glowMats,
  } = built

  return {
    id: placement.id,
    kind: placement.kind,
    placement,
    group: rootGroup,
    hitMesh,
    dockTip: built.dockTip,
    labelAnchor: built.labelAnchor,
    update(time, dt, opts) {
      const clampedDt = dt > 0.05 ? 0.05 : dt < 0 ? 0 : dt

      // 1. 岸边当地帽饰小 Biu 欢快招手、轻跳与眨眼
      for (let i = 0; i < blobs.length; i += 1) {
        const b = blobs[i]
        updateBiuBlobBlink(b.rig, time)
        const t = time * b.speed + b.phase
        const hop = Math.abs(Math.sin(t))
        b.rig.root.position.y = b.baseY + hop * 0.1
        b.rig.root.rotation.y = b.baseRotY + Math.sin(time * 1.15 + b.phase) * 0.18
        const sy = 0.94 + hop * 0.11
        const sxz = 1 / Math.sqrt(sy)
        b.rig.squashGroup.scale.set(sxz, sy, sxz)

        if (b.waveArm === 'right' || b.waveArm === 'both') {
          b.rig.rightArmPivot.rotation.x = -0.35 + Math.sin(t * 1.9) * 0.42
        } else {
          b.rig.rightArmPivot.rotation.x = Math.sin(t) * 0.12
        }
        if (b.waveArm === 'left' || b.waveArm === 'both') {
          b.rig.leftArmPivot.rotation.x = -0.35 + Math.cos(t * 1.9) * 0.42
        } else {
          b.rig.leftArmPivot.rotation.x = Math.cos(t) * 0.12
        }
      }

      // 2. 风动自然摆动（树冠 / 经幡 / 灯笼 / 呆萌小熊猫歪头摇尾 / 高原野花）
      for (let i = 0; i < sways.length; i += 1) {
        const s = sways[i]
        const w1 = Math.sin(time * s.speed + s.phase)
        const w2 = Math.cos(time * (s.speed * 0.8) + s.phase * 1.25)
        s.obj.rotation.x = s.baseRotX + w1 * s.ampX
        s.obj.rotation.y = s.baseRotY + w2 * s.ampY
        s.obj.rotation.z = s.baseRotZ + w1 * s.ampZ
      }

      // 3. 水面轻晃漂浮物（非遗羊皮筏子）
      for (let i = 0; i < bobs.length; i += 1) {
        const bp = bobs[i]
        const w = Math.sin(time * bp.speed + bp.phase)
        const c = Math.cos(time * (bp.speed * 0.82) + bp.phase * 1.1)
        bp.obj.position.y = bp.baseY + w * bp.bobAmp
        bp.obj.rotation.x = bp.baseRotX + c * bp.tiltAmp
        bp.obj.rotation.z = bp.baseRotZ + w * bp.tiltAmp
      }

      // 4. 瀑布丝绢水花条流动动画（九寨钙华叠水 / 黄河壶口熔金瀑布）
      for (let i = 0; i < waterfalls.length; i += 1) {
        const wf = waterfalls[i]
        const u = (time * wf.speed + wf.phase) % 1
        wf.mesh.position.set(
          wf.x,
          wf.startY + (wf.endY - wf.startY) * u,
          wf.startZ + (wf.endZ - wf.startZ) * u,
        )
        const fade = Math.sin(u * Math.PI)
        wf.mesh.scale.set(
          wf.baseScaleX * (0.75 + fade * 0.4),
          wf.baseScaleY * (0.45 + fade * 0.85),
          1,
        )
      }

      // 5. 升腾水雾 / 哈萨克毡房轻袅炊烟
      for (let i = 0; i < mists.length; i += 1) {
        const m = mists[i]
        const u = (time * m.speed + m.phase) % 1
        m.mesh.position.set(
          m.baseX + m.driftX * u + Math.sin(time * 1.4 + i) * 0.12,
          m.baseY + u * m.riseHeight,
          m.baseZ + m.driftZ * u,
        )
        const sc = m.baseScale * Math.sin(u * Math.PI) * (0.55 + u * 0.9)
        m.mesh.scale.setScalar(sc > 0.01 ? sc : 0.001)
      }

      // 6. 九寨秋日慢飘红枫落叶
      for (let i = 0; i < leaves.length; i += 1) {
        const lf = leaves[i]
        const u = (time * lf.speed + lf.phase) % 1
        const y = lf.maxY - u * (lf.maxY - lf.minY)
        const sw = time * lf.swirlSpeed + lf.phase * TAU
        lf.mesh.position.set(
          lf.baseX + Math.sin(sw) * lf.swirlRadius,
          y,
          lf.baseZ + Math.cos(sw * 0.84) * lf.swirlRadius,
        )
        lf.mesh.rotation.set(
          time * lf.tumbleSpeed + i,
          time * (lf.tumbleSpeed * 0.7) + i,
          Math.sin(sw) * 0.85,
        )
      }

      // 7. 持续匀速旋转巨型黄河古木水车
      for (let i = 0; i < rotors.length; i += 1) {
        const r = rotors[i]
        const delta = r.speed * clampedDt
        if (r.axis === 'x') r.obj.rotation.x += delta
        else if (r.axis === 'y') r.obj.rotation.y += delta
        else r.obj.rotation.z += delta
      }

      // 8. 蓝冰微光与灯塔暖金光晕呼吸脉动
      for (let i = 0; i < twinkles.length; i += 1) {
        const tw = twinkles[i]
        const sc = tw.baseScale * (1 + Math.sin(time * tw.speed + tw.phase) * tw.amp)
        tw.mesh.scale.setScalar(sc > 0.01 ? sc : 0.01)
      }

      // 9. 九寨沟钙华彩池柔光波纹呼吸
      for (let i = 0; i < shimmers.length; i += 1) {
        const sh = shimmers[i]
        sh.mat.emissiveIntensity =
          sh.baseEmissive + Math.sin(time * sh.speed + sh.phase) * sh.amp
      }

      // 10. 暖光灯笼 / 窑洞窗格 / 灯塔光室响应昼夜与悬停
      const boost = opts.selected ? 0.35 : opts.hovered ? 0.18 : 0
      const lanternScale = Math.max(0.45, opts.lanternIntensity)
      for (let i = 0; i < glowMats.length; i += 1) {
        const gm = glowMats[i]
        gm.mat.emissiveIntensity = gm.baseEmissive * lanternScale + boost
      }
      for (let i = 0; i < pointLights.length; i += 1) {
        const pl = pointLights[i]
        pl.light.intensity =
          pl.baseIntensity *
          Math.max(0.32, opts.lanternIntensity * 0.72) *
          (0.94 + 0.06 * Math.sin(time * 4.2 + pl.phase))
      }
    },
  }
}
