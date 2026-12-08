/**
 * BIU 环球钓场 · 海南西沙玻璃海 14m 海洋世界深海珊瑚峡谷与高密度热带鱼群生态（world-underwater.ts）
 * - 专为「跳海潜水」打造的海洋馆海底隧道级深海奇观：
 *   1. 6 座高耸珊瑚礁塔 + 2 座海底珊瑚石拱门 + 64 组多层次珊瑚礁（鹿角珊瑚 / 桌形珊瑚 / 摇曳大海扇 / 发光海葵 / 巨型开合珍珠砗磲贝 / 沙滩海星）
 *   2. 95 株 3.5m–7.2m 随暗流柔美摇曳的深海巨型海带林与浅坡海草
 *   3. 810+ 条海洋世界级热带鱼群（全 GPU 顶点 S 形摆尾 Shader + 背腹/尾鳍多色顶点着色 + 地形防穿模 + 贴近潜水员自动分流避让）：
 *      - 740 条 InstancedMesh 高密度鱼群（2 股 220 条银鳞沙丁鱼风暴球 + 3 股 180 条蓝身黄尾梅鲷海洋隧道长丝带 + 90 条宝蓝黄尾倒吊群 + 90 条橘金蝴蝶鱼礁顶云 + 80 条珊瑚粉紫花鮨云 + 120 条三层近身伴游避让大群）
 *      - 72 条精细多部件明星大鱼（小丑鱼 / 黑白黄飘带神仙鱼 / 宝蓝倒吊 / 七彩鹦嘴鱼 / 黄金圆滚河豚）
 *   4. 海洋世界压轴巨兽：2 条 6.5m 温顺棋盘星点鲸鲨（带伴游小鮣鱼）+ 4 只翼展 3.6m 南海魔鬼鱼（蝠鲼）+ 5 只优雅划水绿海龟 + 14 只深海发光水母
 *   5. 零硬边柔化 GLSL 丁达尔圣光柱（顶部/底部/轮廓边缘全柔化）+ 圆形光斑浮游生物（夜海生物荧光）+ 40 颗上升潜水气泡
 * - 零 GC update() 循环 + 仅 6 次 InstancedMesh DrawCall + GPU 顶点摆尾，锁定 60fps 丝滑海洋世界深潜体验。
 */
import * as THREE from 'three'
import { hashUnit, sampleTerrainHeight, type IslandPlacement, type WorldMood } from './atoll-layout.ts'
import type { AtollMaterialLibrary } from './pbr-textures.ts'

export interface XishaUnderwaterWorld {
  group: THREE.Group
  update: (
    time: number,
    dt: number,
    opts: {
      diverPos: THREE.Vector3
      isDiving: boolean
      underwaterBlend: number
      mood: WorldMood
    },
  ) => void
  dispose: () => void
}

const TAU = Math.PI * 2

interface InstancedFishMember {
  schoolCenterX: number
  schoolCenterZ: number
  schoolBaseY: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  offsetX: number
  offsetY: number
  offsetZ: number
  bobAmp: number
  bobFreq: number
  phase: number
  scale: number
  verticalHelix: number
  isEscort: boolean
}

interface InstancedSchoolBatch {
  mesh: THREE.InstancedMesh
  members: InstancedFishMember[]
  timeUniform: { value: number }
}

interface WhaleSharkActor {
  root: THREE.Group
  tailPivot: THREE.Group
  pectoralL: THREE.Group
  pectoralR: THREE.Group
  remoras: THREE.Group[]
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseY: number
  phase: number
  prevX: number
  prevZ: number
}

interface HeroFishActor {
  root: THREE.Group
  tail: THREE.Object3D
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseY: number
  bobAmp: number
  bobFreq: number
  phase: number
  tailFreq: number
  prevX: number
  prevZ: number
  baseScale: number
  pufferPulse?: boolean
}

interface RibbonEelActor {
  root: THREE.Group
  segments: THREE.Object3D[]
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  phase: number
  prevX: number
  prevZ: number
}

interface SeahorseActor {
  root: THREE.Group
  baseX: number
  baseY: number
  baseZ: number
  phase: number
}

interface ReefSharkActor {
  root: THREE.Group
  tailPivot: THREE.Group
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseY: number
  phase: number
  prevX: number
  prevZ: number
}

interface DolphinActor {
  root: THREE.Group
  flukePivot: THREE.Group
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseY: number
  phase: number
  prevX: number
  prevZ: number
}

interface SeaTurtleActor {
  root: THREE.Group
  flipperL: THREE.Group
  flipperR: THREE.Group
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseY: number
  phase: number
  prevX: number
  prevZ: number
}

interface MantaRayActor {
  root: THREE.Group
  wingL: THREE.Group
  wingR: THREE.Group
  tail: THREE.Mesh
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseY: number
  phase: number
  prevX: number
  prevZ: number
}

interface JellyfishActor {
  root: THREE.Group
  bell: THREE.Mesh
  tentacles: THREE.Group
  baseX: number
  baseY: number
  baseZ: number
  driftR: number
  phase: number
  pulseFreq: number
}

interface ClamActor {
  upperShell: THREE.Group
  pearl: THREE.Mesh
  phase: number
}

interface SwayPlant {
  obj: THREE.Object3D
  baseRotX: number
  baseRotZ: number
  phase: number
  speed: number
  amp: number
}

interface GodRayShaft {
  mesh: THREE.Mesh
  mat: THREE.ShaderMaterial
  baseX: number
  baseZ: number
  phase: number
  baseOpacity: number
}

interface BubbleParticle {
  mesh: THREE.Mesh
  ox: number
  oz: number
  yOffset: number
  speed: number
  wobblePhase: number
  wobbleAmp: number
  scale: number
}

/** 生成柔和圆形径向光斑纹理（彻底消除 PointsMaterial 默认方块噪点，Node/SSR 零 DOM 依赖） */
function createCircularBokehTexture(size = 64): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4)
  const half = (size - 1) * 0.5
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = (x - half) / half
      const dy = (y - half) / half
      const d = Math.hypot(dx, dy)
      const alpha = d >= 1 ? 0 : Math.pow(Math.max(0, 1 - d), 2.15)
      const core = d >= 1 ? 0 : Math.pow(Math.max(0, 1 - d), 4.5)
      const idx = (y * size + x) * 4
      data[idx] = Math.min(255, Math.round(215 + 40 * core))
      data[idx + 1] = Math.min(255, Math.round(244 + 11 * core))
      data[idx + 2] = 255
      data[idx + 3] = Math.round(alpha * 255)
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType)
  tex.magFilter = THREE.LinearFilter
  tex.minFilter = THREE.LinearFilter
  tex.needsUpdate = true
  return tex
}

interface OceanFishPalette {
  dorsal: string
  flank: string
  belly: string
  fin: string
}

/** 构造多色顶点着色一体化流线热带鱼 BufferGeometry（含背腹渐变 + 胸鳍/背鳍/燕尾分叉尾鳍，单 DrawCall 渲染百鱼成阵） */
function createOceanFishGeometry(palette: OceanFishPalette): THREE.BufferGeometry {
  const positions: number[] = []
  const normals: number[] = []
  const colors: number[] = []

  const cDorsal = new THREE.Color(palette.dorsal)
  const cFlank = new THREE.Color(palette.flank)
  const cBelly = new THREE.Color(palette.belly)
  const cFin = new THREE.Color(palette.fin)

  const pushTri = (
    a: readonly [number, number, number], ca: THREE.Color,
    b: readonly [number, number, number], cb: THREE.Color,
    c: readonly [number, number, number], cc: THREE.Color,
  ) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2]
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2]
    let nx = uy * vz - uz * vy
    let ny = uz * vx - ux * vz
    let nz = ux * vy - uy * vx
    const len = Math.hypot(nx, ny, nz) || 1
    nx /= len; ny /= len; nz /= len
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2])
    normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz)
    colors.push(ca.r, ca.g, ca.b, cb.r, cb.g, cb.b, cc.r, cc.g, cc.b)
  }

  // 更饱满立体的海洋鱼轮廓（朝向 +Z 前进，全长 ~0.92m * scale）
  const nose: [number, number, number] = [0, 0.015, 0.39]
  const top: [number, number, number] = [0, 0.175, 0.05]
  const bot: [number, number, number] = [0, -0.15, 0.04]
  const left: [number, number, number] = [-0.088, 0.0, 0.07]
  const right: [number, number, number] = [0.088, 0.0, 0.07]
  const tailBase: [number, number, number] = [0, 0.0, -0.28]

  // 前半身 4 面（背色→侧身→亮白腹渐变）
  pushTri(nose, cDorsal, top, cDorsal, right, cFlank)
  pushTri(nose, cFlank, right, cFlank, bot, cBelly)
  pushTri(nose, cFlank, bot, cBelly, left, cFlank)
  pushTri(nose, cDorsal, left, cFlank, top, cDorsal)

  // 后半身 4 面（尾柄过渡到亮色尾鳍）
  pushTri(tailBase, cFin, right, cFlank, top, cDorsal)
  pushTri(tailBase, cFin, bot, cBelly, right, cFlank)
  pushTri(tailBase, cFin, left, cFlank, bot, cBelly)
  pushTri(tailBase, cFin, top, cDorsal, left, cFlank)

  // 舒展燕尾分叉尾鳍（双面，色彩鲜明）
  const tailTop: [number, number, number] = [0, 0.19, -0.52]
  const tailMid: [number, number, number] = [0, 0.0, -0.39]
  const tailBot: [number, number, number] = [0, -0.19, -0.52]
  pushTri(tailBase, cFlank, tailTop, cFin, tailMid, cFin)
  pushTri(tailBase, cFlank, tailMid, cFin, tailTop, cFin)
  pushTri(tailBase, cFlank, tailMid, cFin, tailBot, cFin)
  pushTri(tailBase, cFlank, tailBot, cFin, tailMid, cFin)

  // 灵动高背鳍（双面）
  const finFront: [number, number, number] = [0, 0.15, 0.12]
  const finPeak: [number, number, number] = [0, 0.28, -0.07]
  const finBack: [number, number, number] = [0, 0.08, -0.20]
  pushTri(finFront, cDorsal, finPeak, cFin, finBack, cFin)
  pushTri(finFront, cDorsal, finBack, cFin, finPeak, cFin)

  // 左右微展胸鳍（增强海洋鱼剪影真实感，双面）
  const pecRootL: [number, number, number] = [-0.075, -0.03, 0.11]
  const pecTipL: [number, number, number] = [-0.21, -0.08, -0.05]
  const pecBackL: [number, number, number] = [-0.065, -0.06, -0.02]
  pushTri(pecRootL, cFlank, pecTipL, cFin, pecBackL, cFin)
  pushTri(pecRootL, cFlank, pecBackL, cFin, pecTipL, cFin)

  const pecRootR: [number, number, number] = [0.075, -0.03, 0.11]
  const pecTipR: [number, number, number] = [0.21, -0.08, -0.05]
  const pecBackR: [number, number, number] = [0.065, -0.06, -0.02]
  pushTri(pecRootR, cFlank, pecTipR, cFin, pecBackR, cFin)
  pushTri(pecRootR, cFlank, pecBackR, cFin, pecTipR, cFin)

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
  return geo
}

/** 创建带 GPU 顶点 S 形波浪摆尾动画的海洋鱼群材质（零 CPU 负担实现数百条鱼同时灵动甩尾！） */
function createSwimmingFishMaterial(opts: {
  emissive: string
  emissiveIntensity: number
  roughness: number
  metalness: number
  swimFreq: number
  swimAmp: number
}): { material: THREE.MeshStandardMaterial; timeUniform: { value: number } } {
  const timeUniform = { value: 0 }
  const material = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    vertexColors: true,
    emissive: opts.emissive,
    emissiveIntensity: opts.emissiveIntensity,
    roughness: opts.roughness,
    metalness: opts.metalness,
  })
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uSwimTime = timeUniform
    shader.uniforms.uSwimFreq = { value: opts.swimFreq }
    shader.uniforms.uSwimAmp = { value: opts.swimAmp }
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float aSwimPhase;
uniform float uSwimTime;
uniform float uSwimFreq;
uniform float uSwimAmp;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
float swimBend = clamp((0.30 - position.z) / 0.82, 0.0, 1.0);
float swimWave = sin(uSwimTime * uSwimFreq + aSwimPhase + position.z * 5.6);
transformed.x += swimWave * (swimBend * swimBend) * uSwimAmp;`,
      )
  }
  material.customProgramCacheKey = () =>
    `ocean-swim-fish-${opts.swimFreq.toFixed(2)}-${opts.swimAmp.toFixed(3)}`
  return { material, timeUniform }
}

/** 生成鲸鲨标志性深蓝灰棋盘星点皮肤纹理（零 DOM 依赖 DataTexture） */
function createWhaleSharkSpotTexture(size = 128): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4
      // 柔和深海灰蓝底色
      let r = 34
      let g = 66
      let b = 98
      // 柔和浅色纵横棋盘格条纹
      const gx = (x % 16) / 16
      const gy = (y % 16) / 16
      const gridLine = (Math.abs(gx - 0.5) < 0.055 || Math.abs(gy - 0.5) < 0.055) ? 0.14 : 0
      // 规则又自然的星点圆斑
      const dx = (x % 16) - 8
      const dy = (y % 16) - 8
      const dist = Math.hypot(dx, dy)
      const spot = dist < 2.5 ? Math.max(0, 1 - dist / 2.5) : 0
      // 错位次级小星点
      const dx2 = ((x + 8) % 16) - 8
      const dy2 = ((y + 8) % 16) - 8
      const dist2 = Math.hypot(dx2, dy2)
      const spot2 = dist2 < 1.5 ? Math.max(0, 1 - dist2 / 1.5) * 0.65 : 0

      const highlight = Math.min(1, gridLine + spot * 0.88 + spot2)
      r = Math.round(r + (226 - r) * highlight)
      g = Math.round(g + (244 - g) * highlight)
      b = Math.round(b + (255 - b) * highlight)

      data[idx] = r
      data[idx + 1] = g
      data[idx + 2] = b
      data[idx + 3] = 255
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType)
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  tex.repeat.set(3, 2)
  tex.magFilter = THREE.LinearFilter
  tex.minFilter = THREE.LinearFilter
  tex.needsUpdate = true
  return tex
}

/** 柔化丁达尔圣光柱自定义 GLSL（顶部、底部、轮廓边缘全平滑衰减，零生硬圆锥切割边） */
const GODRAY_VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
varying vec3 vNormalView;
varying vec3 vViewDir;

void main() {
  vUv = uv;
  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
  vNormalView = normalize(normalMatrix * normal);
  vViewDir = normalize(-mvPos.xyz);
  gl_Position = projectionMatrix * mvPos;
}
`

const GODRAY_FRAGMENT_SHADER = /* glsl */ `
uniform vec3 uColor;
uniform float uOpacity;
uniform float uTime;
uniform float uPhase;

varying vec2 vUv;
varying vec3 vNormalView;
varying vec3 vViewDir;

void main() {
  // 边缘法线柔化：轮廓边完全隐去，彻底消除生硬几何感
  float fresnelEdge = pow(abs(dot(normalize(vNormalView), normalize(vViewDir))), 2.25);
  // 垂直柔和淡入淡出：顶端紧贴海面柔化，底部深入海床前自然消融，零硬边切底
  float topFade = smoothstep(1.0, 0.78, vUv.y);
  float bottomFade = smoothstep(0.0, 0.42, vUv.y);
  // 随海面波纹缓慢流动的纵向丝缕光束纹理
  float streakA = 0.65 + 0.35 * sin(vUv.x * 18.8495 + uTime * 0.55 + uPhase);
  float streakB = 0.72 + 0.28 * sin(vUv.x * 37.6991 - uTime * 0.38 + uPhase * 1.7);
  float verticalShimmer = 0.84 + 0.16 * sin(vUv.y * 8.0 - uTime * 1.1 + uPhase);
  float alpha = uOpacity * fresnelEdge * topFade * bottomFade * streakA * streakB * verticalShimmer;
  if (alpha < 0.002) discard;
  gl_FragColor = vec4(uColor, alpha);
}
`

function pickDeepWaterPoint(
  seedKey: string,
  salt: number,
  islands: readonly IslandPlacement[],
  minRadius: number,
  maxRadius: number,
  maxTerrainY = -3.0,
  minTerrainY = -24.0,
): { x: number; z: number; y: number } | null {
  for (let attempt = 0; attempt < 18; attempt += 1) {
    const u1 = hashUnit(seedKey, salt + attempt * 7)
    const u2 = hashUnit(seedKey, salt + attempt * 13 + 3)
    const angle = u1 * TAU
    const radius = minRadius + Math.sqrt(u2) * (maxRadius - minRadius)
    const x = Math.cos(angle) * radius
    const z = Math.sin(angle) * radius
    const gy = sampleTerrainHeight(x, z, islands)
    if (gy <= maxTerrainY && gy >= minTerrainY) {
      return { x, z, y: gy }
    }
  }
  return null
}

/** 创建海南西沙玻璃海 14m 深海珊瑚礁峡谷、320+ 热带鱼群、魔鬼鱼、绿海龟与柔化圣光柱 */
export function createXishaUnderwaterWorld(
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
): XishaUnderwaterWorld {
  const root = new THREE.Group()
  root.name = 'xisha-underwater-world'

  const reefGroup = new THREE.Group()
  reefGroup.name = 'xisha-coral-gardens'
  root.add(reefGroup)

  const wildlifeGroup = new THREE.Group()
  wildlifeGroup.name = 'xisha-reef-wildlife'
  root.add(wildlifeGroup)

  const diveFxGroup = new THREE.Group()
  diveFxGroup.name = 'xisha-dive-fx'
  diveFxGroup.visible = false
  root.add(diveFxGroup)

  const ownedGeos: THREE.BufferGeometry[] = []
  const ownedMats: THREE.Material[] = []
  const ownedTextures: THREE.Texture[] = []

  const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => {
    ownedGeos.push(g)
    return g
  }
  const trackMat = <T extends THREE.Material>(m: T): T => {
    ownedMats.push(m)
    return m
  }

  // --- 共享基础几何体 ---
  const rockGeo = trackGeo(new THREE.DodecahedronGeometry(1, 2))
  const bommieGeo = trackGeo(new THREE.CylinderGeometry(0.68, 1.28, 1, 12, 3))
  const archGeo = trackGeo(new THREE.TorusGeometry(4.2, 0.78, 10, 24, Math.PI))
  const branchGeo = trackGeo(new THREE.CylinderGeometry(0.055, 0.145, 1, 7))
  branchGeo.translate(0, 0.5, 0)
  const branchTipGeo = trackGeo(new THREE.SphereGeometry(0.075, 7, 6))
  const tableDiscGeo = trackGeo(new THREE.CylinderGeometry(0.95, 0.24, 0.24, 14))
  const brainCoralGeo = trackGeo(new THREE.SphereGeometry(0.62, 14, 10, 0, TAU, 0, Math.PI * 0.65))
  const seaFanGeo = trackGeo(new THREE.CircleGeometry(1.15, 12, 0, Math.PI))
  const kelpBladeGeo = trackGeo(new THREE.PlaneGeometry(0.32, 1.0, 2, 6))
  {
    const pos = kelpBladeGeo.attributes.position
    for (let i = 0; i < pos.count; i += 1) {
      const py = pos.getY(i) + 0.5 // 0..1
      const px = pos.getX(i)
      const taper = 1 - py * 0.68
      const wave = Math.sin(py * Math.PI * 3.0) * 0.11
      pos.setX(i, px * taper + wave)
      pos.setY(i, py)
      pos.setZ(i, Math.cos(py * Math.PI * 2.2) * 0.06)
    }
    kelpBladeGeo.computeVertexNormals()
  }
  const tentacleGeo = trackGeo(new THREE.CylinderGeometry(0.024, 0.062, 0.62, 6))
  tentacleGeo.translate(0, 0.31, 0)
  const clamShellGeo = trackGeo(new THREE.SphereGeometry(0.68, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.52))
  const pearlGeo = trackGeo(new THREE.SphereGeometry(0.18, 12, 10))
  const starfishArmGeo = trackGeo(new THREE.ConeGeometry(0.12, 0.44, 5))
  starfishArmGeo.rotateX(Math.PI * 0.5)
  starfishArmGeo.translate(0, 0, 0.22)

  // --- 共享高饱和 PBR 热带珊瑚材质 ---
  const reefRockMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#4e6f78',
      roughness: 0.90,
      metalness: 0.04,
      map: mats.coralRock.map,
      normalMap: mats.coralRock.normalMap,
      normalScale: new THREE.Vector2(0.75, 0.75),
    }),
  )
  const coralPalette = [
    '#ff6b6b', // 珊瑚红
    '#ff8fab', // 粉嫩鹿角
    '#ffa94d', // 热带橘金
    '#c77dff', // 梦幻珊瑚紫
    '#38d9a9', // 翡翠薄荷
    '#ffd43b', // 暖阳柠檬黄
    '#4dabf7', // 湛蓝海葵蓝
  ]
  const coralMats = coralPalette.map((hex, i) =>
    trackMat(
      new THREE.MeshStandardMaterial({
        color: hex,
        emissive: hex,
        emissiveIntensity: i === 4 || i === 6 ? 0.16 : 0.09,
        roughness: 0.60,
        metalness: 0.04,
      }),
    ),
  )
  const seaFanMats = ['#f06595', '#cc5de8', '#ff922b', '#20c997'].map((hex) =>
    trackMat(
      new THREE.MeshStandardMaterial({
        color: hex,
        emissive: hex,
        emissiveIntensity: 0.14,
        roughness: 0.72,
        side: THREE.DoubleSide,
      }),
    ),
  )
  const kelpMats = ['#1e9e68', '#2bb673', '#15826a', '#35b87c'].map((hex) =>
    trackMat(
      new THREE.MeshStandardMaterial({
        color: hex,
        emissive: '#0c523c',
        emissiveIntensity: 0.14,
        roughness: 0.70,
        side: THREE.DoubleSide,
      }),
    ),
  )
  const anemoneGlowMats = [
    trackMat(
      new THREE.MeshStandardMaterial({
        color: '#ff94c2',
        emissive: '#ff5d9e',
        emissiveIntensity: 0.34,
        roughness: 0.44,
      }),
    ),
    trackMat(
      new THREE.MeshStandardMaterial({
        color: '#72efdd',
        emissive: '#2ec4b6',
        emissiveIntensity: 0.36,
        roughness: 0.42,
      }),
    ),
    trackMat(
      new THREE.MeshStandardMaterial({
        color: '#c8b6ff',
        emissive: '#9d4edd',
        emissiveIntensity: 0.34,
        roughness: 0.44,
      }),
    ),
  ]
  const clamOuterMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#c4b8a8', roughness: 0.84 }),
  )
  const clamMantleMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#19b5fe',
      emissive: '#00a8e8',
      emissiveIntensity: 0.42,
      roughness: 0.34,
    }),
  )
  const pearlMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#fff9eb',
      emissive: '#ffe9b8',
      emissiveIntensity: 0.65,
      roughness: 0.14,
      metalness: 0.25,
    }),
  )
  const starfishMats = ['#ff7555', '#ffb703', '#fb5607', '#ff6b9d'].map((hex) =>
    trackMat(new THREE.MeshStandardMaterial({ color: hex, roughness: 0.72 })),
  )

  const swayPlants: SwayPlant[] = []
  const clams: ClamActor[] = []
  const anemoneAnchors: Array<{ x: number; y: number; z: number }> = []
  const bommieAnchors: Array<{ x: number; topY: number; z: number }> = []

  // --- 1. 宏伟深海珊瑚礁塔 (6 座，高达 10m+) + 2 座海底珊瑚石拱门 ---
  for (let i = 0; i < 6; i += 1) {
    const pt = pickDeepWaterPoint('bommie', i * 37 + 11, islands, 9, 34, -6.5, -24.0)
    if (!pt) continue
    const h = 5.4 + hashUnit('bommie-h', i) * 4.8
    const rad = 2.0 + hashUnit('bommie-r', i) * 1.55
    const tower = new THREE.Group()
    tower.position.set(pt.x, pt.y - 0.35, pt.z)

    const pillar = new THREE.Mesh(bommieGeo, reefRockMat)
    pillar.scale.set(rad, h, rad * (0.85 + hashUnit('bommie-z', i) * 0.35))
    pillar.position.y = h * 0.5
    pillar.rotation.y = hashUnit('bommie-rot', i) * TAU
    pillar.receiveShadow = true
    tower.add(pillar)

    // 礁塔分层巨型桌形珊瑚与脑纹珊瑚
    const tierCount = 5 + Math.floor(hashUnit('bommie-tc', i) * 4)
    for (let t = 0; t < tierCount; t += 1) {
      const ty = h * (0.28 + (t / tierCount) * 0.72)
      const ang = (t / tierCount) * TAU + hashUnit('bt-a', i * 19 + t) * 0.7
      const rOff = rad * (1 - (ty / h) * 0.42) * 0.78
      const cMat = coralMats[(i * 3 + t) % coralMats.length]
      if (t % 2 === 0) {
        const disc = new THREE.Mesh(tableDiscGeo, cMat)
        const s = 0.85 + hashUnit('bt-s', i * 23 + t) * 0.95
        disc.scale.set(s, s * 0.85, s * 0.88)
        disc.position.set(Math.cos(ang) * rOff, ty, Math.sin(ang) * rOff)
        disc.rotation.set(0.12, ang, (hashUnit('bt-z', t) - 0.5) * 0.16)
        tower.add(disc)
      } else {
        const brain = new THREE.Mesh(brainCoralGeo, cMat)
        const s = 0.7 + hashUnit('bt-bs', i * 29 + t) * 0.75
        brain.scale.set(s, s * 0.85, s)
        brain.position.set(Math.cos(ang) * rOff * 0.82, ty, Math.sin(ang) * rOff * 0.82)
        tower.add(brain)
      }
    }

    // 礁塔顶部巨型摇曳海扇 + 盛放鹿角珊瑚冠
    for (let f = 0; f < 3; f += 1) {
      const fan = new THREE.Mesh(seaFanGeo, seaFanMats[(i + f) % seaFanMats.length])
      const fScale = 1.05 + hashUnit('fan-s', i * 11 + f) * 0.85
      fan.scale.set(fScale, fScale * 1.15, 1)
      const fa = (f / 3) * TAU + i * 0.7
      fan.position.set(Math.cos(fa) * rad * 0.42, h * 0.88, Math.sin(fa) * rad * 0.42)
      fan.rotation.y = fa + Math.PI * 0.5
      tower.add(fan)
      swayPlants.push({
        obj: fan,
        baseRotX: 0,
        baseRotZ: 0,
        phase: i * 1.4 + f * 2.1,
        speed: 1.05 + f * 0.18,
        amp: 0.12,
      })
    }

    reefGroup.add(tower)
    bommieAnchors.push({ x: pt.x, topY: pt.y + h, z: pt.z })
  }

  // 2 座标志性深海珊瑚石拱门（潜水员可以直接从拱门下穿游而过！）
  for (let a = 0; a < 2; a += 1) {
    const pt = pickDeepWaterPoint('arch', a * 53 + 29, islands, 11, 28, -8.0, -24.0)
    if (!pt) continue
    const archGroup = new THREE.Group()
    archGroup.position.set(pt.x, pt.y - 0.5, pt.z)
    archGroup.rotation.y = a * 1.35 + 0.45

    const archMesh = new THREE.Mesh(archGeo, reefRockMat)
    archMesh.scale.set(1.0 + a * 0.18, 1.15, 1.1)
    archMesh.receiveShadow = true
    archGroup.add(archMesh)

    // 拱门脊背点缀彩色珊瑚与海扇
    for (let k = 0; k < 7; k += 1) {
      const theta = 0.25 + (k / 6) * (Math.PI - 0.5)
      const ax = Math.cos(theta) * 4.2 * (1.0 + a * 0.18)
      const ay = Math.sin(theta) * 4.2 * 1.15 + 0.55
      const cMesh = new THREE.Mesh(
        k % 2 === 0 ? tableDiscGeo : brainCoralGeo,
        coralMats[(a * 2 + k) % coralMats.length],
      )
      const sc = 0.68 + hashUnit('arch-c', a * 13 + k) * 0.55
      cMesh.scale.setScalar(sc)
      cMesh.position.set(ax, ay, (hashUnit('arch-z', k) - 0.5) * 0.6)
      archGroup.add(cMesh)
    }

    reefGroup.add(archGroup)
    bommieAnchors.push({ x: pt.x, topY: pt.y + 4.8, z: pt.z })
  }

  // --- 2. 64 组多深度热带珊瑚礁群（浅坡 -2.2m..-6m + 深海海底 -6m..-14.5m 全覆盖） ---
  const reefClusterCount = 64
  for (let i = 0; i < reefClusterCount; i += 1) {
    const isShallowSlope = i < 20
    const pt = pickDeepWaterPoint(
      'reef-v2',
      i * 17 + 5,
      islands,
      isShallowSlope ? 5 : 9,
      isShallowSlope ? 32 : 42,
      isShallowSlope ? -1.8 : -5.5,
      -24.0,
    )
    if (!pt) continue
    const { x, z, y: gy } = pt

    const cluster = new THREE.Group()
    cluster.position.set(x, gy - 0.12, z)

    const rockScale = 0.72 + hashUnit('rock-s2', i) * 1.25
    const rock = new THREE.Mesh(rockGeo, reefRockMat)
    rock.scale.set(rockScale * 1.25, rockScale * 0.55, rockScale * 1.08)
    rock.rotation.set(
      hashUnit('rkx2', i) * 0.5,
      hashUnit('rky2', i) * TAU,
      hashUnit('rkz2', i) * 0.5,
    )
    rock.receiveShadow = true
    cluster.add(rock)

    const mainMat = coralMats[i % coralMats.length]
    const subMat = coralMats[(i + 3) % coralMats.length]

    // 鹿角珊瑚枝干簇
    const branchCount = 4 + Math.floor(hashUnit('bc2', i) * 5)
    for (let b = 0; b < branchCount; b += 1) {
      const h = 0.55 + hashUnit('bh2', i * 19 + b) * 0.95
      const tilt = 0.16 + hashUnit('bt2', i * 23 + b) * 0.44
      const yaw = (b / branchCount) * TAU + hashUnit('by2', i * 29 + b) * 0.55
      const br = new THREE.Mesh(branchGeo, b % 2 === 0 ? mainMat : subMat)
      br.scale.set(1.05, h, 1.05)
      br.position.set(Math.cos(yaw) * rockScale * 0.32, rockScale * 0.2, Math.sin(yaw) * rockScale * 0.32)
      br.rotation.set(Math.cos(yaw) * tilt, yaw, Math.sin(yaw) * tilt)
      cluster.add(br)

      const tip = new THREE.Mesh(branchTipGeo, b % 2 === 0 ? mainMat : subMat)
      tip.position.set(0, 1.0, 0)
      tip.scale.set(1 / 1.05, 1 / h, 1 / 1.05)
      br.add(tip)
    }

    // 桌形或脑纹珊瑚叠加
    if (i % 2 === 0) {
      const disc = new THREE.Mesh(tableDiscGeo, subMat)
      const ds = 0.65 + hashUnit('ds2', i) * 0.72
      disc.scale.set(ds, ds * 0.85, ds * 0.9)
      disc.position.set(rockScale * 0.36, rockScale * 0.32, -rockScale * 0.18)
      disc.rotation.z = (hashUnit('dz2', i) - 0.5) * 0.22
      cluster.add(disc)
    } else if (i % 3 === 1) {
      const fan = new THREE.Mesh(seaFanGeo, seaFanMats[i % seaFanMats.length])
      const fs = 0.72 + hashUnit('fs2', i) * 0.65
      fan.scale.set(fs, fs * 1.1, 1)
      fan.position.set(-rockScale * 0.22, rockScale * 0.28, rockScale * 0.25)
      fan.rotation.y = hashUnit('fy2', i) * TAU
      cluster.add(fan)
      swayPlants.push({
        obj: fan,
        baseRotX: 0,
        baseRotZ: 0,
        phase: i * 1.1,
        speed: 1.1,
        amp: 0.11,
      })
    }

    // 14 株发光摇曳海葵（小丑鱼栖息之家）
    if (anemoneAnchors.length < 14 && i % 4 === 1) {
      const anemGroup = new THREE.Group()
      anemGroup.position.set(-rockScale * 0.26, rockScale * 0.32, rockScale * 0.22)
      const aMat = anemoneGlowMats[anemoneAnchors.length % anemoneGlowMats.length]
      for (let t = 0; t < 11; t += 1) {
        const ang = (t / 11) * TAU
        const r = t < 4 ? 0.08 : 0.22
        const tent = new THREE.Mesh(tentacleGeo, aMat)
        tent.position.set(Math.cos(ang) * r, 0, Math.sin(ang) * r)
        const baseRx = Math.sin(ang) * (t < 4 ? 0.18 : 0.44)
        const baseRz = -Math.cos(ang) * (t < 4 ? 0.18 : 0.44)
        tent.rotation.set(baseRx, ang, baseRz)
        anemGroup.add(tent)
        swayPlants.push({
          obj: tent,
          baseRotX: baseRx,
          baseRotZ: baseRz,
          phase: i * 1.3 + t * 0.7,
          speed: 2.1 + (t % 3) * 0.3,
          amp: 0.19,
        })
      }
      cluster.add(anemGroup)
      anemoneAnchors.push({ x, y: gy + rockScale * 0.62, z })
    }

    // 10 只西沙巨型开合珍珠砗磲贝
    if (clams.length < 10 && i % 6 === 2) {
      const clamGroup = new THREE.Group()
      clamGroup.position.set(rockScale * 0.48, rockScale * 0.22, rockScale * 0.34)
      clamGroup.rotation.y = hashUnit('clam-y2', i) * TAU
      const clamScale = 0.85 + hashUnit('clam-s2', i) * 0.42
      clamGroup.scale.setScalar(clamScale)

      const lower = new THREE.Mesh(clamShellGeo, clamOuterMat)
      lower.rotation.x = Math.PI
      clamGroup.add(lower)

      const mantle = new THREE.Mesh(clamShellGeo, clamMantleMat)
      mantle.scale.set(0.84, 0.34, 0.84)
      mantle.position.y = 0.04
      clamGroup.add(mantle)

      const pearl = new THREE.Mesh(pearlGeo, pearlMat)
      pearl.position.set(0, 0.22, 0.06)
      clamGroup.add(pearl)

      const upperPivot = new THREE.Group()
      upperPivot.position.set(0, 0.04, -0.58)
      const upper = new THREE.Mesh(clamShellGeo, clamOuterMat)
      upper.position.set(0, 0, 0.58)
      upperPivot.add(upper)
      clamGroup.add(upperPivot)

      cluster.add(clamGroup)
      clams.push({ upperShell: upperPivot, pearl, phase: i * 1.7 })
    }

    reefGroup.add(cluster)
  }

  // --- 3. 26 只海底五角海星 ---
  for (let i = 0; i < 26; i += 1) {
    const pt = pickDeepWaterPoint('star2', i * 29 + 7, islands, 6, 36, -1.6, -24.0)
    if (!pt) continue
    const star = new THREE.Group()
    star.position.set(pt.x, pt.y + 0.07, pt.z)
    star.rotation.y = hashUnit('st-rot2', i) * TAU
    const sMat = starfishMats[i % starfishMats.length]
    const sc = 0.85 + hashUnit('st-sc2', i) * 0.65
    star.scale.setScalar(sc)
    for (let arm = 0; arm < 5; arm += 1) {
      const m = new THREE.Mesh(starfishArmGeo, sMat)
      m.rotation.y = (arm / 5) * TAU
      star.add(m)
    }
    reefGroup.add(star)
  }

  // --- 4. 95 株高大深海海带林与摇曳海草（最高 7.2m，营造深海纵深感！） ---
  for (let i = 0; i < 95; i += 1) {
    const pt = pickDeepWaterPoint('kelp2', i * 31 + 13, islands, 6, 40, -2.0, -24.0)
    if (!pt) continue
    const kelpCluster = new THREE.Group()
    kelpCluster.position.set(pt.x, pt.y - 0.08, pt.z)

    const depthAvailable = Math.max(1.2, -pt.y - 1.2)
    const blades = 3 + (i % 3)
    const kMat = kelpMats[i % kelpMats.length]
    for (let b = 0; b < blades; b += 1) {
      const blade = new THREE.Mesh(kelpBladeGeo, kMat)
      const maxH = Math.min(depthAvailable * 0.62, 10.5)
      const h = Math.max(1.1, (0.45 + hashUnit('kh2', i * 13 + b) * 0.55) * maxH)
      const w = 0.85 + Math.min(0.85, h * 0.14)
      blade.scale.set(w, h, 1)
      const ang = (b / blades) * TAU + hashUnit('ka2', i * 17 + b) * 0.7
      blade.position.set(Math.cos(ang) * 0.24, 0, Math.sin(ang) * 0.24)
      blade.rotation.y = ang
      kelpCluster.add(blade)
      swayPlants.push({
        obj: blade,
        baseRotX: 0,
        baseRotZ: 0,
        phase: i * 0.9 + b * 1.4,
        speed: 0.95 + hashUnit('ks2', i * 7 + b) * 0.55,
        amp: 0.13 + hashUnit('kamp2', b) * 0.07,
      })
    }
    reefGroup.add(kelpCluster)
  }

  // --- 5. 740 条 InstancedMesh 海洋世界高密度鱼群（6 大多色物种批次 + GPU 顶点 S 形摆尾 + 近身智能分流伴游） ---
  const schoolSpecs: Array<{
    name: string
    palette: OceanFishPalette
    emissive: string
    emissiveIntensity: number
    roughness: number
    metalness: number
    swimFreq: number
    swimAmp: number
    members: InstancedFishMember[]
  }> = [
    {
      // 银鳞沙丁鱼/杰克鱼巨型银色风暴球（深海蓝背 + 耀眼金属银侧 + 亮白腹）
      name: 'sardine-tornado',
      palette: { dorsal: '#2678b8', flank: '#e2f6ff', belly: '#ffffff', fin: '#a5e6ff' },
      emissive: '#38bdf8',
      emissiveIntensity: 0.24,
      roughness: 0.16,
      metalness: 0.78,
      swimFreq: 12.5,
      swimAmp: 0.15,
      members: [],
    },
    {
      // 海洋馆海底隧道标志「蓝身黄尾」梅鲷/黄金鲹 S 形长丝带大鱼阵
      name: 'yellowtail-fusilier-ribbon',
      palette: { dorsal: '#0e6cf0', flank: '#38b6ff', belly: '#dff8ff', fin: '#ffe02e' },
      emissive: '#0ea5e9',
      emissiveIntensity: 0.22,
      roughness: 0.24,
      metalness: 0.34,
      swimFreq: 10.5,
      swimAmp: 0.16,
      members: [],
    },
    {
      // 宝蓝倒吊群（电光蓝身 + 鲜明柠檬黄月牙尾）
      name: 'regal-blue-tang-shoal',
      palette: { dorsal: '#0b3dc4', flank: '#1f7aff', belly: '#69b4ff', fin: '#ffd60a' },
      emissive: '#1d4ed8',
      emissiveIntensity: 0.20,
      roughness: 0.28,
      metalness: 0.22,
      swimFreq: 9.6,
      swimAmp: 0.17,
      members: [],
    },
    {
      // 热带橘金蝴蝶鱼云（艳阳金背 + 暖橘侧身 + 奶油腹）
      name: 'golden-butterfly-cloud',
      palette: { dorsal: '#ff9500', flank: '#ffd000', belly: '#fff7d6', fin: '#ffea70' },
      emissive: '#f59e0b',
      emissiveIntensity: 0.24,
      roughness: 0.26,
      metalness: 0.22,
      swimFreq: 10.2,
      swimAmp: 0.16,
      members: [],
    },
    {
      // 珊瑚荧光粉紫花鮨云（浪漫洋红背 + 蜜桃橙侧 + 亮粉尾）
      name: 'coral-anthias-magenta',
      palette: { dorsal: '#e0318b', flank: '#ff6ba8', belly: '#ffd2a8', fin: '#ff94c8' },
      emissive: '#e03177',
      emissiveIntensity: 0.26,
      roughness: 0.28,
      metalness: 0.18,
      swimFreq: 11.4,
      swimAmp: 0.16,
      members: [],
    },
    {
      // 近身海洋世界伴游翡翠金尾雀鲷大群（翡翠绿背 + 霓虹青侧 + 珠光白腹 + 亮金尾）
      name: 'escort-neon-chromis',
      palette: { dorsal: '#00a896', flank: '#3cf2d6', belly: '#e8fffb', fin: '#ffe66d' },
      emissive: '#14b8a6',
      emissiveIntensity: 0.26,
      roughness: 0.22,
      metalness: 0.36,
      swimFreq: 11.2,
      swimAmp: 0.17,
      members: [],
    },
  ]

  // 5A. 2 股巨型银鳞沙丁鱼风暴漩涡（共 220 条：紧密螺旋银色风暴球，一眼海洋馆震撼！）
  for (let v = 0; v < 2; v += 1) {
    const center =
      pickDeepWaterPoint('vortex-ow', v * 61 + 3, islands, 8, 20, -6.5, -24.0) ?? {
        x: v === 0 ? 10 : -11,
        z: v === 0 ? 9 : -8,
        y: -12.5,
      }
    const count = 110
    for (let i = 0; i < count; i += 1) {
      const layer = (i / count) * 2 - 1 // -1..1
      const bulge = Math.sqrt(Math.max(0.08, 1 - layer * layer * 0.85))
      const ringR = 1.8 + bulge * 3.1 + hashUnit('vr2', v * 150 + i) * 1.15
      schoolSpecs[0].members.push({
        schoolCenterX: center.x,
        schoolCenterZ: center.z,
        schoolBaseY: -5.6 + layer * 3.6,
        orbitRx: ringR,
        orbitRz: ringR * (0.88 + hashUnit('vrz2', i) * 0.24),
        angle: (i / count) * TAU * 5 + v * 1.5,
        angularVel: (v === 0 ? 1 : -1) * (0.44 + hashUnit('vv2', i) * 0.14),
        offsetX: (hashUnit('vox2', i) - 0.5) * 0.85,
        offsetY: (hashUnit('voy2', i) - 0.5) * 0.75,
        offsetZ: (hashUnit('voz2', i) - 0.5) * 0.85,
        bobAmp: 0.32,
        bobFreq: 1.5 + hashUnit('vbf2', i) * 0.65,
        phase: i * 0.35 + v * 2.1,
        scale: 0.92 + hashUnit('vsc2', i) * 0.42,
        verticalHelix: 0.95,
        isEscort: false,
      })
    }
  }

  // 5B. 3 股海洋馆隧道「蓝身黄尾」梅鲷/黄金鲹长丝带大鱼阵（共 180 条，整齐成片蜿蜒巡游！）
  for (let s = 0; s < 3; s += 1) {
    const center =
      pickDeepWaterPoint('fusilier-rib', s * 43 + 7, islands, 5, 22, -3.6, -24.0) ?? {
        x: Math.cos(s * 2.1) * 11,
        z: Math.sin(s * 2.1) * 11,
        y: -10.5,
      }
    const count = 60
    const rx = 6.2 + s * 2.1
    const rz = 4.6 + s * 1.5
    const dir = s % 2 === 0 ? 1 : -1
    const baseY = -2.4 - s * 2.4
    for (let i = 0; i < count; i += 1) {
      const rank = Math.floor(i / 4) // 4 排并肩编队成带状游动
      const lane = (i % 4) - 1.5
      schoolSpecs[1].members.push({
        schoolCenterX: center.x,
        schoolCenterZ: center.z,
        schoolBaseY: baseY,
        orbitRx: rx + lane * 0.52 + (hashUnit('brx2', s * 70 + i) - 0.5) * 0.75,
        orbitRz: rz + lane * 0.44 + (hashUnit('brz2', s * 70 + i) - 0.5) * 0.65,
        angle: s * 2.1 + rank * 0.13 + lane * 0.04,
        angularVel: dir * (0.31 + s * 0.025),
        offsetX: (hashUnit('box2', s * 70 + i) - 0.5) * 0.75,
        offsetY: (hashUnit('boy2', s * 70 + i) - 0.5) * 1.45,
        offsetZ: (hashUnit('boz2', s * 70 + i) - 0.5) * 0.75,
        bobAmp: 0.34,
        bobFreq: 1.25 + (i % 4) * 0.16,
        phase: rank * 0.35 + lane * 0.6 + s,
        scale: 1.05 + hashUnit('bsc2', s * 70 + i) * 0.45,
        verticalHelix: 0.65,
        isEscort: false,
      })
    }
  }

  // 5C. 90 条宝蓝黄尾倒吊大群（覆盖浅坡珊瑚带与深水航道，分 3 个紧凑小群）
  for (let g = 0; g < 3; g += 1) {
    const center =
      pickDeepWaterPoint('tang-shoal', g * 37 + 19, islands, 4, 24, -2.2, -14.5) ?? {
        x: Math.cos(g * 2.2 + 0.8) * 10,
        z: Math.sin(g * 2.2 + 0.8) * 10,
        y: -6.5,
      }
    const count = 30
    const rx = 3.8 + g * 1.4
    const rz = 3.2 + g * 1.1
    const baseY = g === 0 ? -2.1 : g === 1 ? -4.8 : -7.6
    for (let i = 0; i < count; i += 1) {
      schoolSpecs[2].members.push({
        schoolCenterX: center.x,
        schoolCenterZ: center.z,
        schoolBaseY: baseY,
        orbitRx: rx + (hashUnit('trx', g * 40 + i) - 0.5) * 1.3,
        orbitRz: rz + (hashUnit('trz', g * 40 + i) - 0.5) * 1.2,
        angle: g * 1.7 + i * 0.15,
        angularVel: (g % 2 === 0 ? 1 : -1) * (0.29 + (i % 3) * 0.02),
        offsetX: (hashUnit('tox', g * 40 + i) - 0.5) * 1.2,
        offsetY: (hashUnit('toy', g * 40 + i) - 0.5) * 1.35,
        offsetZ: (hashUnit('toz', g * 40 + i) - 0.5) * 1.2,
        bobAmp: 0.30,
        bobFreq: 1.3 + (i % 4) * 0.2,
        phase: i * 0.42 + g,
        scale: 1.08 + hashUnit('tsc', g * 40 + i) * 0.42,
        verticalHelix: 0.40,
        isEscort: false,
      })
    }
  }

  // 5D. 90 条橘金蝴蝶鱼礁顶云（环绕珊瑚礁塔、拱门以及浅坡珊瑚带翻飞！）
  for (let i = 0; i < 90; i += 1) {
    const useShallow = i >= 60
    const anchor =
      !useShallow && bommieAnchors.length > 0
        ? bommieAnchors[i % bommieAnchors.length]
        : (() => {
            const pt = pickDeepWaterPoint('bf-shallow', i * 13 + 3, islands, 4, 22, -1.6, -7.5)
            return pt ? { x: pt.x, topY: pt.y + 1.2, z: pt.z } : { x: Math.cos(i) * 10, topY: -2.4, z: Math.sin(i) * 10 }
          })()
    const ring = 2.0 + hashUnit('gcr2', i) * 4.2
    schoolSpecs[3].members.push({
      schoolCenterX: anchor.x,
      schoolCenterZ: anchor.z,
      schoolBaseY: Math.min(-1.5, anchor.topY + 0.7 + (hashUnit('gcy2', i) - 0.5) * 2.6),
      orbitRx: ring,
      orbitRz: ring * (0.82 + hashUnit('gcrz2', i) * 0.36),
      angle: hashUnit('gca2', i) * TAU,
      angularVel: (i % 2 === 0 ? 1 : -1) * (0.25 + hashUnit('gcv2', i) * 0.16),
      offsetX: (hashUnit('gcox2', i) - 0.5) * 1.15,
      offsetY: (hashUnit('gcoy2', i) - 0.5) * 1.2,
      offsetZ: (hashUnit('gcoz2', i) - 0.5) * 1.15,
      bobAmp: 0.34,
      bobFreq: 1.35 + (i % 5) * 0.18,
      phase: i * 0.65,
      scale: 1.02 + hashUnit('gcsc2', i) * 0.48,
      verticalHelix: 0.35,
      isEscort: false,
    })
  }

  // 5E. 80 条珊瑚荧光粉紫花鮨云（紧贴珊瑚塔壁与海葵区成群起舞）
  for (let i = 0; i < 80; i += 1) {
    const anchor =
      i < 48 && bommieAnchors.length > 0
        ? bommieAnchors[(i + 2) % bommieAnchors.length]
        : anemoneAnchors.length > 0
          ? { x: anemoneAnchors[i % anemoneAnchors.length].x, topY: anemoneAnchors[i % anemoneAnchors.length].y + 0.9, z: anemoneAnchors[i % anemoneAnchors.length].z }
          : { x: -9, topY: -5.5, z: 11 }
    const ring = 1.6 + hashUnit('pmr2', i) * 3.6
    schoolSpecs[4].members.push({
      schoolCenterX: anchor.x,
      schoolCenterZ: anchor.z,
      schoolBaseY: Math.min(-1.6, anchor.topY + (hashUnit('pmy2', i) - 0.5) * 2.8),
      orbitRx: ring,
      orbitRz: ring * 0.88,
      angle: hashUnit('pma2', i) * TAU,
      angularVel: (i % 2 === 0 ? 1 : -1) * (0.31 + hashUnit('pmv2', i) * 0.15),
      offsetX: (hashUnit('pmox2', i) - 0.5) * 1.0,
      offsetY: (hashUnit('pmoy2', i) - 0.5) * 1.15,
      offsetZ: (hashUnit('pmoz2', i) - 0.5) * 1.0,
      bobAmp: 0.28,
      bobFreq: 1.55,
      phase: i * 0.6,
      scale: 0.95 + hashUnit('pmsc2', i) * 0.42,
      verticalHelix: 0.38,
      isEscort: false,
    })
  }

  // 5F. 120 条「海洋世界近身伴游大群」：分三层环绕潜水员周身 3m~10m 黄金视域（近景平视 + 中景斜穿 + 头顶海面光斑鱼云）
  // 无论潜到浅水 2.5m 还是深海 13m，眼前永远满屏灵动鱼群，且游近时会自动向两侧分流避让！
  for (let i = 0; i < 120; i += 1) {
    const band = i < 48 ? 0 : i < 88 ? 1 : 2
    const idxInBand = band === 0 ? i : band === 1 ? i - 48 : i - 88
    const countInBand = band === 0 ? 48 : band === 1 ? 40 : 32
    const rank = Math.floor(idxInBand / 3)
    const lane = (idxInBand % 3) - 1
    const baseR =
      band === 0
        ? 3.4 + lane * 0.65 + (idxInBand % 4) * 0.45
        : band === 1
          ? 6.2 + lane * 0.85 + (idxInBand % 5) * 0.55
          : 4.6 + lane * 0.75 + (idxInBand % 4) * 0.6
    const yRel = band === 0 ? -0.25 : band === 1 ? -1.1 : 1.35
    schoolSpecs[5].members.push({
      schoolCenterX: 0,
      schoolCenterZ: 0,
      schoolBaseY: yRel,
      orbitRx: baseR,
      orbitRz: baseR * (0.76 + hashUnit('erz2', i) * 0.36),
      angle: band * 2.1 + (rank / (countInBand / 3)) * TAU * 0.85 + lane * 0.08,
      angularVel: (band % 2 === 0 ? 1 : -1) * (0.36 + band * 0.04 + (idxInBand % 3) * 0.015),
      offsetX: (hashUnit('eox2', i) - 0.5) * 0.95,
      offsetY: (hashUnit('eoy2', i) - 0.5) * (band === 2 ? 0.9 : 1.5),
      offsetZ: (hashUnit('eoz2', i) - 0.5) * 0.95,
      bobAmp: 0.30,
      bobFreq: 1.45 + (i % 4) * 0.2,
      phase: i * 0.38,
      scale: band === 2 ? 0.82 + hashUnit('esc2', i) * 0.3 : 1.0 + hashUnit('esc2', i) * 0.42,
      verticalHelix: band === 1 ? 0.65 : 0.38,
      isEscort: true,
    })
  }

  const instancedBatches: InstancedSchoolBatch[] = []
  for (const spec of schoolSpecs) {
    const geo = trackGeo(createOceanFishGeometry(spec.palette))
    const phaseArr = new Float32Array(spec.members.length)
    for (let i = 0; i < spec.members.length; i += 1) {
      phaseArr[i] = spec.members[i].phase
    }
    geo.setAttribute('aSwimPhase', new THREE.InstancedBufferAttribute(phaseArr, 1))

    const { material, timeUniform } = createSwimmingFishMaterial({
      emissive: spec.emissive,
      emissiveIntensity: spec.emissiveIntensity,
      roughness: spec.roughness,
      metalness: spec.metalness,
      swimFreq: spec.swimFreq,
      swimAmp: spec.swimAmp,
    })
    trackMat(material)

    const mesh = new THREE.InstancedMesh(geo, material, spec.members.length)
    mesh.name = `school-${spec.name}`
    mesh.frustumCulled = false
    wildlifeGroup.add(mesh)
    instancedBatches.push({ mesh, members: spec.members, timeUniform })
  }

  // --- 6. 84 条精细多部件海洋世界明星物种（8 大形态各异的热带明星鱼 + 6 条丝带海鳗 + 10 只珊瑚海马） ---
  const fishBodyGeo = trackGeo(new THREE.SphereGeometry(0.24, 12, 9))
  const fishTailGeo = trackGeo(new THREE.ConeGeometry(0.18, 0.28, 4))
  fishTailGeo.rotateX(Math.PI * 0.5)
  fishTailGeo.translate(0, 0, -0.14)
  const fishStripeGeo = trackGeo(new THREE.CylinderGeometry(0.245, 0.245, 0.10, 12))
  fishStripeGeo.rotateX(Math.PI * 0.5)
  const bannerDorsalGeo = trackGeo(new THREE.ConeGeometry(0.11, 0.62, 4))
  bannerDorsalGeo.rotateX(-0.42)
  bannerDorsalGeo.translate(0, 0.26, -0.06)
  const lionSpineGeo = trackGeo(new THREE.ConeGeometry(0.022, 0.48, 5))
  lionSpineGeo.translate(0, 0.24, 0)
  const pufferSpikeGeo = trackGeo(new THREE.ConeGeometry(0.028, 0.09, 4))
  pufferSpikeGeo.translate(0, 0.045, 0)
  const fishEyeGeo = trackGeo(new THREE.SphereGeometry(0.036, 7, 6))

  const tangBodyMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#1b6ef3', emissive: '#0b47a1', emissiveIntensity: 0.18, roughness: 0.30 }),
  )
  const tangYellowMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#ffe033', emissive: '#e6b800', emissiveIntensity: 0.24, roughness: 0.30 }),
  )
  const clownBodyMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#ff6b1a', emissive: '#cc3d00', emissiveIntensity: 0.18, roughness: 0.34 }),
  )
  const whiteStripeMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#fffdf7', roughness: 0.34 }),
  )
  const idolBlackMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#161b24', roughness: 0.40 }),
  )
  const parrotGreenMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#12b886', emissive: '#099268', emissiveIntensity: 0.20, roughness: 0.28 }),
  )
  const parrotPinkMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#ff6b9d', emissive: '#d6336c', emissiveIntensity: 0.18, roughness: 0.32 }),
  )
  const lionRedMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#b91c1c', emissive: '#7f1d1d', emissiveIntensity: 0.20, roughness: 0.34 }),
  )
  const emperorBlueMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#1d4ed8', emissive: '#1e3a8a', emissiveIntensity: 0.24, roughness: 0.28 }),
  )
  const grammaPurpleMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#c026d3', emissive: '#a21caf', emissiveIntensity: 0.30, roughness: 0.26 }),
  )
  const pufferGoldMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#fbbf24', emissive: '#d97706', emissiveIntensity: 0.20, roughness: 0.38 }),
  )
  const pufferBellyMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#fef3c7', roughness: 0.42 }),
  )
  const darkEyeMat = trackMat(new THREE.MeshStandardMaterial({ color: '#0b1016', roughness: 0.18 }))

  type HeroFishSpecies = 'tang' | 'idol' | 'clown' | 'parrot' | 'puffer' | 'lionfish' | 'emperor' | 'gramma'
  const heroFish: HeroFishActor[] = []
  const spawnHeroFish = (
    species: HeroFishSpecies,
    idx: number,
    homeX: number,
    homeZ: number,
    baseY: number,
    orbitRx: number,
    orbitRz: number,
    angularVel: number,
    scale: number,
  ) => {
    const rootFish = new THREE.Group()
    rootFish.scale.setScalar(scale)

    const bodyMat =
      species === 'tang'
        ? tangBodyMat
        : species === 'idol'
          ? whiteStripeMat
          : species === 'clown'
            ? clownBodyMat
            : species === 'parrot'
              ? parrotGreenMat
              : species === 'puffer'
                ? pufferGoldMat
                : species === 'lionfish'
                  ? lionRedMat
                  : species === 'emperor'
                    ? emperorBlueMat
                    : grammaPurpleMat

    const body = new THREE.Mesh(fishBodyGeo, bodyMat)
    if (species === 'puffer') {
      body.scale.set(1.08, 1.04, 1.16)
    } else if (species === 'idol' || species === 'emperor') {
      body.scale.set(0.36, 1.32, 1.52)
    } else if (species === 'lionfish') {
      body.scale.set(0.50, 0.92, 1.48)
    } else if (species === 'gramma') {
      body.scale.set(0.46, 0.72, 1.72)
    } else {
      body.scale.set(0.52, 0.88, species === 'parrot' ? 1.85 : 1.55)
    }
    rootFish.add(body)

    if (species === 'clown') {
      const s1 = new THREE.Mesh(fishStripeGeo, whiteStripeMat)
      s1.scale.set(0.55, 0.90, 0.88)
      s1.position.z = 0.06
      rootFish.add(s1)
      const s2 = new THREE.Mesh(fishStripeGeo, whiteStripeMat)
      s2.scale.set(0.46, 0.78, 0.72)
      s2.position.z = -0.11
      rootFish.add(s2)
    } else if (species === 'idol') {
      const b1 = new THREE.Mesh(fishStripeGeo, idolBlackMat)
      b1.scale.set(0.40, 1.28, 1.15)
      b1.position.z = 0.08
      rootFish.add(b1)
      const b2 = new THREE.Mesh(fishStripeGeo, tangYellowMat)
      b2.scale.set(0.39, 1.24, 1.05)
      b2.position.z = -0.10
      rootFish.add(b2)
      const dorsal = new THREE.Mesh(bannerDorsalGeo, whiteStripeMat)
      rootFish.add(dorsal)
    } else if (species === 'tang') {
      const stripe = new THREE.Mesh(fishStripeGeo, idolBlackMat)
      stripe.scale.set(0.55, 0.58, 1.2)
      stripe.position.set(0, 0.05, 0.02)
      rootFish.add(stripe)
    } else if (species === 'parrot') {
      const belly = new THREE.Mesh(fishStripeGeo, parrotPinkMat)
      belly.scale.set(0.54, 0.82, 1.15)
      belly.position.z = 0.04
      rootFish.add(belly)
    } else if (species === 'puffer') {
      // 圆滚滚白肚皮 + 浑身可爱小刺 + 萌萌大眼睛
      const belly = new THREE.Mesh(fishBodyGeo, pufferBellyMat)
      belly.scale.set(0.95, 0.78, 1.02)
      belly.position.y = -0.08
      rootFish.add(belly)
      for (let sp = 0; sp < 10; sp += 1) {
        const theta = (sp / 10) * TAU
        const spike = new THREE.Mesh(pufferSpikeGeo, whiteStripeMat)
        spike.position.set(Math.cos(theta) * 0.22, 0.08 + Math.sin(theta * 2) * 0.12, Math.sin(theta) * 0.22)
        spike.rotation.set(Math.sin(theta) * 0.9, 0, -Math.cos(theta) * 0.9)
        rootFish.add(spike)
      }
    } else if (species === 'lionfish') {
      // 红白斑马横纹 + 12 根像孔雀开屏一样舒展的标志性长毒棘背/胸鳍
      for (let st = 0; st < 3; st += 1) {
        const zebra = new THREE.Mesh(fishStripeGeo, whiteStripeMat)
        zebra.scale.set(0.53, 0.94, 0.52)
        zebra.position.z = 0.14 - st * 0.14
        rootFish.add(zebra)
      }
      for (let sp = 0; sp < 6; sp += 1) {
        const dorsalSpine = new THREE.Mesh(lionSpineGeo, sp % 2 === 0 ? whiteStripeMat : lionRedMat)
        dorsalSpine.position.set(0, 0.14, 0.16 - sp * 0.075)
        dorsalSpine.rotation.x = -0.18 - sp * 0.14
        rootFish.add(dorsalSpine)
      }
      for (const side of [-1, 1]) {
        for (let pf = 0; pf < 3; pf += 1) {
          const fanSpine = new THREE.Mesh(lionSpineGeo, pf % 2 === 0 ? lionRedMat : whiteStripeMat)
          fanSpine.position.set(side * 0.10, -0.02, 0.09 - pf * 0.07)
          fanSpine.rotation.set(-0.2 - pf * 0.15, 0, -side * (1.05 + pf * 0.14))
          fanSpine.scale.set(1.15, 1.15, 1.15)
          rootFish.add(fanSpine)
        }
      }
    } else if (species === 'emperor') {
      // 皇后神仙鱼：皇室深蓝底 + 明黄细条纹 + 标志性黑色眼罩面具
      const mask = new THREE.Mesh(fishStripeGeo, idolBlackMat)
      mask.scale.set(0.40, 1.15, 0.68)
      mask.position.set(0, 0.04, 0.17)
      rootFish.add(mask)
      for (let yl = 0; yl < 3; yl += 1) {
        const line = new THREE.Mesh(fishStripeGeo, tangYellowMat)
        line.scale.set(0.40, 0.18, 2.2 - yl * 0.25)
        line.position.set(0, 0.14 - yl * 0.13, -0.04)
        rootFish.add(line)
      }
    } else if (species === 'gramma') {
      // 紫金双色皇室草莓鱼：前半身电光紫红 + 后半身耀眼金黄
      const rearGold = new THREE.Mesh(fishBodyGeo, tangYellowMat)
      rearGold.scale.set(0.44, 0.68, 1.05)
      rearGold.position.z = -0.15
      rootFish.add(rearGold)
    }

    const eyeOffsetX = species === 'puffer' ? 0.19 : 0.10
    const eyeOffsetY = species === 'puffer' ? 0.09 : 0.04
    const eyeOffsetZ = species === 'puffer' ? 0.21 : 0.24
    const eyeScale = species === 'puffer' ? 1.55 : 1.0
    const eyeL = new THREE.Mesh(fishEyeGeo, darkEyeMat)
    eyeL.position.set(eyeOffsetX, eyeOffsetY, eyeOffsetZ)
    eyeL.scale.setScalar(eyeScale)
    const eyeR = new THREE.Mesh(fishEyeGeo, darkEyeMat)
    eyeR.position.set(-eyeOffsetX, eyeOffsetY, eyeOffsetZ)
    eyeR.scale.setScalar(eyeScale)
    rootFish.add(eyeL, eyeR)

    const tailPivot = new THREE.Group()
    tailPivot.position.set(0, 0, species === 'puffer' ? -0.26 : -0.32)
    const tailMat =
      species === 'tang' || species === 'idol' || species === 'emperor' || species === 'gramma'
        ? tangYellowMat
        : species === 'parrot'
          ? parrotPinkMat
          : species === 'lionfish'
            ? whiteStripeMat
            : species === 'puffer'
              ? pufferGoldMat
              : clownBodyMat
    const tail = new THREE.Mesh(fishTailGeo, tailMat)
    tail.scale.set(0.32, species === 'puffer' ? 0.72 : 1.08, species === 'puffer' ? 0.75 : 1.05)
    tailPivot.add(tail)
    rootFish.add(tailPivot)

    const angle = hashUnit(`hf-a-${species}`, idx) * TAU
    const startX = homeX + Math.cos(angle) * orbitRx
    const startZ = homeZ + Math.sin(angle) * orbitRz
    rootFish.position.set(startX, baseY, startZ)
    wildlifeGroup.add(rootFish)

    heroFish.push({
      root: rootFish,
      tail: tailPivot,
      homeX,
      homeZ,
      orbitRx,
      orbitRz,
      angle,
      angularVel,
      baseY,
      bobAmp: 0.24 + hashUnit(`hf-b-${species}`, idx) * 0.28,
      bobFreq: 1.25 + hashUnit(`hf-bf-${species}`, idx) * 0.85,
      phase: idx * 1.13,
      tailFreq: species === 'clown' || species === 'puffer' ? 12.5 : species === 'lionfish' ? 5.2 : 8.8,
      prevX: startX,
      prevZ: startZ,
      baseScale: scale,
      pufferPulse: species === 'puffer',
    })
  }

  // 14 条小丑鱼（守护发光海葵）
  for (let i = 0; i < 14; i += 1) {
    const anchor =
      anemoneAnchors.length > 0
        ? anemoneAnchors[i % anemoneAnchors.length]
        : { x: Math.cos(i) * 10, y: -4.5, z: Math.sin(i) * 10 }
    spawnHeroFish(
      'clown',
      i,
      anchor.x,
      anchor.z,
      Math.min(-1.3, anchor.y + 0.55 + (i % 2) * 0.35),
      0.95 + (i % 3) * 0.38,
      0.85 + ((i + 1) % 3) * 0.35,
      (i % 2 === 0 ? 1 : -1) * 0.65,
      0.95 + hashUnit('clown-s', i) * 0.28,
    )
  }
  // 12 条黑白黄条纹神仙鱼 / 镰鱼
  for (let i = 0; i < 12; i += 1) {
    const anchor =
      bommieAnchors.length > 0
        ? bommieAnchors[i % bommieAnchors.length]
        : { x: 10, topY: -6, z: 8 }
    spawnHeroFish(
      'idol',
      i,
      anchor.x,
      anchor.z,
      -2.2 - (i % 6) * 1.4,
      3.8 + (i % 4) * 1.4,
      3.4 + ((i + 1) % 4) * 1.3,
      (i % 2 === 0 ? 1 : -1) * 0.28,
      1.15 + hashUnit('idol-s', i) * 0.38,
    )
  }
  // 10 条大体型宝蓝倒吊
  for (let i = 0; i < 10; i += 1) {
    const pt = pickDeepWaterPoint('htang', i * 19, islands, 5, 24, -2.5, -24.0) ?? {
      x: Math.cos(i) * 12,
      z: Math.sin(i) * 12,
      y: -9,
    }
    spawnHeroFish(
      'tang',
      i,
      pt.x,
      pt.z,
      -2.4 - (i % 5) * 1.55,
      4.2 + (i % 3) * 1.7,
      3.8 + ((i + 2) % 3) * 1.4,
      (i % 2 === 0 ? 1 : -1) * 0.30,
      1.2 + hashUnit('htang-s', i) * 0.38,
    )
  }
  // 8 条七彩鹦嘴鱼
  for (let i = 0; i < 8; i += 1) {
    const anchor =
      bommieAnchors.length > 0
        ? bommieAnchors[i % bommieAnchors.length]
        : { x: -9, topY: -7, z: -8 }
    spawnHeroFish(
      'parrot',
      i,
      anchor.x,
      anchor.z,
      -3.8 - (i % 4) * 1.65,
      5.0 + (i % 3) * 1.6,
      4.5 + ((i + 1) % 3) * 1.5,
      (i % 2 === 0 ? 1 : -1) * 0.24,
      1.35 + hashUnit('parrot-s', i) * 0.35,
    )
  }
  // 10 条胖乎乎黄金刺豚 / 河豚（浅坡到中层珊瑚随处可见，还会呆萌呼吸鼓气！）
  for (let i = 0; i < 10; i += 1) {
    const pt = pickDeepWaterPoint('puffer', i * 23 + 7, islands, 4, 22, -1.8, -12.0) ?? {
      x: Math.cos(i * 0.7) * 9,
      z: Math.sin(i * 0.7) * 9,
      y: -5.5,
    }
    spawnHeroFish(
      'puffer',
      i,
      pt.x,
      pt.z,
      Math.min(-1.5, pt.y + 1.4 + (i % 3) * 0.8),
      2.2 + (i % 3) * 0.9,
      2.0 + ((i + 1) % 3) * 0.85,
      (i % 2 === 0 ? 1 : -1) * 0.22,
      1.05 + hashUnit('puffer-s', i) * 0.35,
    )
  }
  // 10 条红白斑马孔雀狮子鱼（优雅慢速巡航在珊瑚礁塔与拱门旁，12 根长毒棘极为惊艳！）
  for (let i = 0; i < 10; i += 1) {
    const anchor =
      bommieAnchors.length > 0
        ? bommieAnchors[i % bommieAnchors.length]
        : { x: Math.cos(i) * 11, topY: -5.5, z: Math.sin(i) * 11 }
    spawnHeroFish(
      'lionfish',
      i,
      anchor.x,
      anchor.z,
      Math.min(-2.0, anchor.topY - 0.3 - (i % 3) * 1.1),
      2.6 + (i % 4) * 0.95,
      2.4 + ((i + 1) % 4) * 0.9,
      (i % 2 === 0 ? 1 : -1) * 0.16,
      1.25 + hashUnit('lion-s', i) * 0.32,
    )
  }
  // 10 条皇后神仙鱼（皇室深蓝金纹 + 黑眼罩，成对巡游中浅层珊瑚谷）
  for (let i = 0; i < 10; i += 1) {
    const pt = pickDeepWaterPoint('emperor', i * 31 + 11, islands, 5, 24, -2.4, -14.0) ?? {
      x: Math.cos(i * 0.9) * 11,
      z: Math.sin(i * 0.9) * 11,
      y: -7.5,
    }
    spawnHeroFish(
      'emperor',
      i,
      pt.x,
      pt.z,
      -2.2 - (i % 5) * 1.5,
      4.0 + (i % 3) * 1.3,
      3.5 + ((i + 1) % 3) * 1.2,
      (i % 2 === 0 ? 1 : -1) * 0.25,
      1.28 + hashUnit('emp-s', i) * 0.34,
    )
  }
  // 10 条紫金双色皇室草莓鱼（穿梭在浅坡珊瑚与海葵之间，高饱和撞色极其抢眼）
  for (let i = 0; i < 10; i += 1) {
    const pt = pickDeepWaterPoint('gramma', i * 17 + 5, islands, 4, 20, -1.6, -9.5) ?? {
      x: Math.cos(i * 1.1) * 8,
      z: Math.sin(i * 1.1) * 8,
      y: -4.2,
    }
    spawnHeroFish(
      'gramma',
      i,
      pt.x,
      pt.z,
      Math.min(-1.4, pt.y + 1.1 + (i % 2) * 0.6),
      1.8 + (i % 3) * 0.65,
      1.6 + ((i + 1) % 3) * 0.6,
      (i % 2 === 0 ? 1 : -1) * 0.48,
      0.92 + hashUnit('grm-s', i) * 0.26,
    )
  }

  // --- 6B. 6 条钴蓝金边丝带海鳗（8 节体段 S 形蜿蜒贴近海床珊瑚礁游弋） ---
  const eelSegGeo = trackGeo(new THREE.SphereGeometry(0.11, 8, 6))
  const eelFinGeo = trackGeo(new THREE.BoxGeometry(0.02, 0.13, 0.22))
  const eelBodyMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#0284c7', emissive: '#0369a1', emissiveIntensity: 0.28, roughness: 0.26 }),
  )
  const ribbonEels: RibbonEelActor[] = []
  for (let e = 0; e < 6; e += 1) {
    const pt = pickDeepWaterPoint('eel', e * 47 + 13, islands, 5, 24, -2.5, -14.0) ?? {
      x: Math.cos(e * 1.1) * 10,
      z: Math.sin(e * 1.1) * 10,
      y: -6.5,
    }
    const eRoot = new THREE.Group()
    const segments: THREE.Object3D[] = []
    for (let seg = 0; seg < 8; seg += 1) {
      const segGroup = new THREE.Group()
      const taper = 1 - seg * 0.095
      const bodyBall = new THREE.Mesh(eelSegGeo, eelBodyMat)
      bodyBall.scale.set(0.72 * taper, 0.85 * taper, 1.55)
      segGroup.add(bodyBall)
      const dorsalRibbon = new THREE.Mesh(eelFinGeo, tangYellowMat)
      dorsalRibbon.position.y = 0.11 * taper
      dorsalRibbon.scale.set(1, taper, 1.2)
      segGroup.add(dorsalRibbon)
      if (seg === 0) {
        const eeL = new THREE.Mesh(fishEyeGeo, tangYellowMat)
        eeL.position.set(0.06, 0.04, 0.10)
        eeL.scale.setScalar(0.68)
        const eeR = new THREE.Mesh(fishEyeGeo, tangYellowMat)
        eeR.position.set(-0.06, 0.04, 0.10)
        eeR.scale.setScalar(0.68)
        segGroup.add(eeL, eeR)
      }
      segGroup.position.z = -seg * 0.22
      eRoot.add(segGroup)
      segments.push(segGroup)
    }
    const rx = 3.2 + (e % 3) * 1.4
    const rz = 2.8 + ((e + 1) % 3) * 1.2
    const ang = e * 1.05
    const sx = pt.x + Math.cos(ang) * rx
    const sz = pt.z + Math.sin(ang) * rz
    eRoot.position.set(sx, pt.y + 0.65, sz)
    wildlifeGroup.add(eRoot)
    ribbonEels.push({
      root: eRoot,
      segments,
      homeX: pt.x,
      homeZ: pt.z,
      orbitRx: rx,
      orbitRz: rz,
      angle: ang,
      angularVel: (e % 2 === 0 ? 1 : -1) * 0.26,
      phase: e * 1.7,
      prevX: sx,
      prevZ: sz,
    })
  }

  // --- 6C. 10 只珊瑚海马（直立造型、弯卷小尾、长吻，藏在浅坡海草与海带丛间优雅起伏） ---
  const shBodyGeo = trackGeo(new THREE.SphereGeometry(0.11, 9, 8))
  const shSnoutGeo = trackGeo(new THREE.CylinderGeometry(0.018, 0.032, 0.16, 6))
  shSnoutGeo.rotateX(Math.PI * 0.5)
  const shTailGeo = trackGeo(new THREE.TorusGeometry(0.085, 0.026, 6, 10, Math.PI * 1.45))
  const seahorseMats = ['#f59e0b', '#fb7185', '#fde047', '#fb923c'].map((hex) =>
    trackMat(new THREE.MeshStandardMaterial({ color: hex, emissive: hex, emissiveIntensity: 0.20, roughness: 0.42 })),
  )
  const seahorses: SeahorseActor[] = []
  for (let h = 0; h < 10; h += 1) {
    const pt = pickDeepWaterPoint('seahorse', h * 37 + 3, islands, 4, 22, -1.6, -11.0)
    if (!pt) continue
    const shRoot = new THREE.Group()
    const shMat = seahorseMats[h % seahorseMats.length]
    const torso = new THREE.Mesh(shBodyGeo, shMat)
    torso.scale.set(0.68, 1.35, 0.85)
    shRoot.add(torso)
    const head = new THREE.Mesh(shBodyGeo, shMat)
    head.scale.set(0.62, 0.72, 0.85)
    head.position.set(0, 0.20, 0.05)
    shRoot.add(head)
    const snout = new THREE.Mesh(shSnoutGeo, shMat)
    snout.position.set(0, 0.20, 0.18)
    shRoot.add(snout)
    const curledTail = new THREE.Mesh(shTailGeo, shMat)
    curledTail.position.set(0, -0.19, -0.02)
    curledTail.rotation.y = Math.PI * 0.5
    shRoot.add(curledTail)
    const shEyeL = new THREE.Mesh(fishEyeGeo, darkEyeMat)
    shEyeL.position.set(0.06, 0.22, 0.08)
    shEyeL.scale.setScalar(0.58)
    const shEyeR = new THREE.Mesh(fishEyeGeo, darkEyeMat)
    shEyeR.position.set(-0.06, 0.22, 0.08)
    shEyeR.scale.setScalar(0.58)
    shRoot.add(shEyeL, shEyeR)

    shRoot.scale.setScalar(1.35 + hashUnit('sh-sc', h) * 0.45)
    const baseY = Math.min(-1.2, pt.y + 0.95 + (h % 3) * 0.45)
    shRoot.position.set(pt.x, baseY, pt.z)
    shRoot.rotation.y = hashUnit('sh-r', h) * TAU
    wildlifeGroup.add(shRoot)
    seahorses.push({ root: shRoot, baseX: pt.x, baseY, baseZ: pt.z, phase: h * 1.45 })
  }

  // --- 7. 海洋世界镇馆巨兽：2 条 6.5m 棋盘星点鲸鲨 + 2 条黑鳍礁鲨 + 3 只编队瓶鼻海豚 + 4 只魔鬼鱼 ---
  const whaleSpotTex = createWhaleSharkSpotTexture(128)
  ownedTextures.push(whaleSpotTex)
  const whaleBodyGeo = trackGeo(new THREE.SphereGeometry(0.95, 18, 14))
  const whaleFinGeo = trackGeo(new THREE.ConeGeometry(0.55, 1.55, 5))
  const whaleTailGeo = trackGeo(new THREE.ConeGeometry(0.68, 1.85, 4))
  whaleTailGeo.rotateX(Math.PI * 0.5)
  whaleTailGeo.translate(0, 0, -0.85)
  const whaleSkinMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: whaleSpotTex,
      emissive: '#0c2d48',
      emissiveIntensity: 0.22,
      roughness: 0.34,
      metalness: 0.08,
    }),
  )
  const whaleBellyMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#e6f4fa', emissive: '#94d2e8', emissiveIntensity: 0.14, roughness: 0.44 }),
  )

  const whaleSharks: WhaleSharkActor[] = []
  for (let w = 0; w < 2; w += 1) {
    const wRoot = new THREE.Group()
    wRoot.scale.setScalar(1.12 + w * 0.15)

    // 宽阔流线鲸鲨主躯干 + 宽扁头部 + 亮白腹部
    const trunk = new THREE.Mesh(whaleBodyGeo, whaleSkinMat)
    trunk.scale.set(1.05, 0.66, 2.75)
    wRoot.add(trunk)

    const flatHead = new THREE.Mesh(whaleBodyGeo, whaleSkinMat)
    flatHead.scale.set(1.08, 0.38, 0.95)
    flatHead.position.set(0, -0.05, 1.85)
    wRoot.add(flatHead)

    const belly = new THREE.Mesh(whaleBodyGeo, whaleBellyMat)
    belly.scale.set(0.92, 0.42, 2.45)
    belly.position.set(0, -0.26, 0.18)
    wRoot.add(belly)

    // 高耸第一背鳍 + 第二小背鳍
    const dorsal1 = new THREE.Mesh(whaleFinGeo, whaleSkinMat)
    dorsal1.scale.set(0.24, 0.85, 0.72)
    dorsal1.position.set(0, 0.78, -0.35)
    dorsal1.rotation.x = -0.32
    wRoot.add(dorsal1)

    const dorsal2 = new THREE.Mesh(whaleFinGeo, whaleSkinMat)
    dorsal2.scale.set(0.18, 0.42, 0.45)
    dorsal2.position.set(0, 0.48, -1.55)
    dorsal2.rotation.x = -0.38
    wRoot.add(dorsal2)

    // 宽大胸鳍（左右对称）
    const pectoralL = new THREE.Group()
    pectoralL.position.set(0.86, -0.18, 0.68)
    const pMeshL = new THREE.Mesh(whaleFinGeo, whaleSkinMat)
    pMeshL.scale.set(0.28, 1.15, 0.75)
    pMeshL.rotation.set(-0.22, 0, -1.32)
    pMeshL.position.set(0.68, -0.15, -0.20)
    pectoralL.add(pMeshL)
    wRoot.add(pectoralL)

    const pectoralR = new THREE.Group()
    pectoralR.position.set(-0.86, -0.18, 0.68)
    const pMeshR = new THREE.Mesh(whaleFinGeo, whaleSkinMat)
    pMeshR.scale.set(0.28, 1.15, 0.75)
    pMeshR.rotation.set(-0.22, 0, 1.32)
    pMeshR.position.set(-0.68, -0.15, -0.20)
    pectoralR.add(pMeshR)
    wRoot.add(pectoralR)

    // 优雅摆动的大月牙尾鳍
    const tailPivot = new THREE.Group()
    tailPivot.position.set(0, 0.02, -2.35)
    const upperTail = new THREE.Mesh(whaleTailGeo, whaleSkinMat)
    upperTail.scale.set(0.18, 1.12, 1.0)
    upperTail.rotation.x = 0.42
    const lowerTail = new THREE.Mesh(whaleTailGeo, whaleSkinMat)
    lowerTail.scale.set(0.16, 0.78, 0.82)
    lowerTail.rotation.x = -0.46
    tailPivot.add(upperTail, lowerTail)
    wRoot.add(tailPivot)

    // 3 条忠实伴游在鲸鲨腹侧的小鮣鱼（Remoras）
    const remoras: THREE.Group[] = []
    for (let r = 0; r < 3; r += 1) {
      const rem = new THREE.Group()
      const rb = new THREE.Mesh(fishBodyGeo, whaleBellyMat)
      rb.scale.set(0.32, 0.34, 1.75)
      rem.add(rb)
      const rt = new THREE.Mesh(fishTailGeo, whaleSkinMat)
      rt.position.z = -0.35
      rt.scale.set(0.24, 0.65, 0.72)
      rem.add(rt)
      rem.position.set((r - 1) * 0.78, -0.68 - (r % 2) * 0.16, 0.25 - r * 0.55)
      wRoot.add(rem)
      remoras.push(rem)
    }

    const rx = 14.5 + w * 6.5
    const rz = 12.5 + w * 5.0
    const ang = w * Math.PI + 0.9
    const sx = Math.cos(ang) * rx
    const sz = Math.sin(ang) * rz
    const baseY = w === 0 ? -5.2 : -8.4
    wRoot.position.set(sx, baseY, sz)
    wildlifeGroup.add(wRoot)

    whaleSharks.push({
      root: wRoot,
      tailPivot,
      pectoralL,
      pectoralR,
      remoras,
      homeX: w === 0 ? 2 : -3,
      homeZ: w === 0 ? 3 : -4,
      orbitRx: rx,
      orbitRz: rz,
      angle: ang,
      angularVel: (w === 0 ? 1 : -1) * 0.068,
      baseY,
      phase: w * 2.7,
      prevX: sx,
      prevZ: sz,
    })
  }

  // --- 7B. 2 条黑鳍礁鲨（流线银灰身躯 + 标志性黑尖背鳍） ---
  const sharkSkinMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#70899c', emissive: '#1e3a5f', emissiveIntensity: 0.15, roughness: 0.30, metalness: 0.18 }),
  )
  const reefSharks: ReefSharkActor[] = []
  for (let s = 0; s < 2; s += 1) {
    const sRoot = new THREE.Group()
    sRoot.scale.setScalar(0.95 + s * 0.15)
    const sBody = new THREE.Mesh(whaleBodyGeo, sharkSkinMat)
    sBody.scale.set(0.46, 0.42, 1.72)
    sRoot.add(sBody)
    const sBelly = new THREE.Mesh(whaleBodyGeo, whaleBellyMat)
    sBelly.scale.set(0.38, 0.26, 1.48)
    sBelly.position.y = -0.14
    sRoot.add(sBelly)
    const sDorsal = new THREE.Mesh(whaleFinGeo, sharkSkinMat)
    sDorsal.scale.set(0.14, 0.56, 0.48)
    sDorsal.position.set(0, 0.46, -0.05)
    sDorsal.rotation.x = -0.35
    sRoot.add(sDorsal)
    const sTip = new THREE.Mesh(whaleFinGeo, idolBlackMat)
    sTip.scale.set(0.12, 0.20, 0.20)
    sTip.position.set(0, 0.72, -0.15)
    sTip.rotation.x = -0.35
    sRoot.add(sTip)
    for (const side of [-1, 1]) {
      const sp = new THREE.Mesh(whaleFinGeo, sharkSkinMat)
      sp.scale.set(0.14, 0.62, 0.36)
      sp.position.set(side * 0.46, -0.12, 0.28)
      sp.rotation.set(-0.24, 0, -side * 1.25)
      sRoot.add(sp)
    }
    const sTailPivot = new THREE.Group()
    sTailPivot.position.set(0, 0, -1.48)
    const sTailUp = new THREE.Mesh(whaleTailGeo, sharkSkinMat)
    sTailUp.scale.set(0.11, 0.62, 0.58)
    sTailUp.rotation.x = 0.45
    const sTailDown = new THREE.Mesh(whaleTailGeo, idolBlackMat)
    sTailDown.scale.set(0.10, 0.40, 0.42)
    sTailDown.rotation.x = -0.48
    sTailPivot.add(sTailUp, sTailDown)
    sRoot.add(sTailPivot)

    const rx = 12.5 + s * 4.5
    const rz = 10.5 + s * 4.0
    const ang = s * 3.1 + 1.4
    const sx = Math.cos(ang) * rx
    const sz = Math.sin(ang) * rz
    const baseY = -3.8 - s * 2.8
    sRoot.position.set(sx, baseY, sz)
    wildlifeGroup.add(sRoot)
    reefSharks.push({
      root: sRoot,
      tailPivot: sTailPivot,
      homeX: s === 0 ? -3 : 4,
      homeZ: s === 0 ? 5 : -3,
      orbitRx: rx,
      orbitRz: rz,
      angle: ang,
      angularVel: (s === 0 ? 1 : -1) * 0.145,
      baseY,
      phase: s * 2.1,
      prevX: sx,
      prevZ: sz,
    })
  }

  // --- 7C. 3 只编队瓶鼻海豚（水平尾鳍上下优雅打水，结伴穿游过深海光柱！） ---
  const dolphinTopMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#5c7c99', emissive: '#1e4060', emissiveIntensity: 0.16, roughness: 0.22, metalness: 0.16 }),
  )
  const dolphinSnoutGeo = trackGeo(new THREE.CylinderGeometry(0.06, 0.14, 0.48, 8))
  dolphinSnoutGeo.rotateX(Math.PI * 0.5)
  const dolphins: DolphinActor[] = []
  for (let d = 0; d < 3; d += 1) {
    const dRoot = new THREE.Group()
    dRoot.scale.setScalar(0.92 + (d === 0 ? 0.12 : 0))
    const dBody = new THREE.Mesh(whaleBodyGeo, dolphinTopMat)
    dBody.scale.set(0.42, 0.40, 1.42)
    dRoot.add(dBody)
    const dBelly = new THREE.Mesh(whaleBodyGeo, whaleBellyMat)
    dBelly.scale.set(0.35, 0.24, 1.18)
    dBelly.position.y = -0.14
    dRoot.add(dBelly)
    const dSnout = new THREE.Mesh(dolphinSnoutGeo, dolphinTopMat)
    dSnout.position.set(0, -0.04, 1.38)
    dRoot.add(dSnout)
    const dDorsal = new THREE.Mesh(whaleFinGeo, dolphinTopMat)
    dDorsal.scale.set(0.12, 0.44, 0.36)
    dDorsal.position.set(0, 0.40, -0.08)
    dDorsal.rotation.x = -0.46
    dRoot.add(dDorsal)
    for (const side of [-1, 1]) {
      const dp = new THREE.Mesh(whaleFinGeo, dolphinTopMat)
      dp.scale.set(0.12, 0.48, 0.28)
      dp.position.set(side * 0.38, -0.12, 0.25)
      dp.rotation.set(-0.28, 0, -side * 1.18)
      dRoot.add(dp)
    }
    const flukePivot = new THREE.Group()
    flukePivot.position.set(0, 0, -1.25)
    const fluke = new THREE.Mesh(whaleTailGeo, dolphinTopMat)
    fluke.scale.set(0.92, 0.10, 0.46)
    flukePivot.add(fluke)
    dRoot.add(flukePivot)

    const rx = 11.2 + (d - 1) * 1.25
    const rz = 9.4 + (d - 1) * 1.05
    const ang = 0.4 + d * 0.24
    const sx = Math.cos(ang) * rx
    const sz = Math.sin(ang) * rz
    const baseY = -2.6 - d * 0.48
    dRoot.position.set(sx, baseY, sz)
    wildlifeGroup.add(dRoot)
    dolphins.push({
      root: dRoot,
      flukePivot,
      homeX: 1.5,
      homeZ: 2.0,
      orbitRx: rx,
      orbitRz: rz,
      angle: ang,
      angularVel: 0.19,
      baseY,
      phase: d * 0.85,
      prevX: sx,
      prevZ: sz,
    })
  }

  // --- 7D. 4 只南海巨型魔鬼鱼（蝠鲼 Manta Rays，翼展 ~3.6m，在深蓝光束中优雅展翼滑翔） ---
  const mantaBodyGeo = trackGeo(new THREE.SphereGeometry(0.65, 14, 10))
  const mantaWingGeo = trackGeo(new THREE.ConeGeometry(0.95, 2.05, 4))
  mantaWingGeo.rotateZ(-Math.PI * 0.5)
  mantaWingGeo.scale(1.0, 0.14, 0.92)
  mantaWingGeo.translate(0.98, 0, -0.08)
  const mantaTailGeo = trackGeo(new THREE.CylinderGeometry(0.012, 0.045, 2.35, 6))
  mantaTailGeo.rotateX(Math.PI * 0.5)
  mantaTailGeo.translate(0, 0, -1.18)
  const mantaHornGeo = trackGeo(new THREE.ConeGeometry(0.085, 0.42, 6))
  mantaHornGeo.rotateX(Math.PI * 0.5)

  const mantaTopMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#1b3556',
      emissive: '#0c2340',
      emissiveIntensity: 0.18,
      roughness: 0.36,
      metalness: 0.12,
    }),
  )
  const mantaBellyMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#d8f3ff',
      emissive: '#8fd3fe',
      emissiveIntensity: 0.16,
      roughness: 0.42,
    }),
  )

  const mantaRays: MantaRayActor[] = []
  for (let m = 0; m < 4; m += 1) {
    const mRoot = new THREE.Group()
    mRoot.scale.setScalar(1.05 + (m % 3) * 0.16)

    const bodyTop = new THREE.Mesh(mantaBodyGeo, mantaTopMat)
    bodyTop.scale.set(1.15, 0.24, 1.52)
    mRoot.add(bodyTop)

    const belly = new THREE.Mesh(mantaBodyGeo, mantaBellyMat)
    belly.scale.set(1.05, 0.16, 1.38)
    belly.position.y = -0.07
    mRoot.add(belly)

    // 双头鳍（标志性蝠鲼剪影）
    const hornL = new THREE.Mesh(mantaHornGeo, mantaTopMat)
    hornL.position.set(0.32, -0.02, 0.96)
    const hornR = new THREE.Mesh(mantaHornGeo, mantaTopMat)
    hornR.position.set(-0.32, -0.02, 0.96)
    mRoot.add(hornL, hornR)

    const wingL = new THREE.Group()
    wingL.position.set(0.32, 0.0, 0.06)
    const wMeshL = new THREE.Mesh(mantaWingGeo, mantaTopMat)
    wingL.add(wMeshL)
    mRoot.add(wingL)

    const wingR = new THREE.Group()
    wingR.position.set(-0.32, 0.0, 0.06)
    const wMeshR = new THREE.Mesh(mantaWingGeo, mantaTopMat)
    wMeshR.scale.x = -1
    wingR.add(wMeshR)
    mRoot.add(wingR)

    const tail = new THREE.Mesh(mantaTailGeo, mantaTopMat)
    tail.position.set(0, -0.02, -0.78)
    mRoot.add(tail)

    const rx = 11.5 + m * 4.2
    const rz = 10.0 + m * 3.6
    const ang = m * 1.65 + 0.5
    const sx = Math.cos(ang) * rx
    const sz = Math.sin(ang) * rz
    const baseY = -3.6 - m * 2.1
    mRoot.position.set(sx, baseY, sz)
    wildlifeGroup.add(mRoot)

    mantaRays.push({
      root: mRoot,
      wingL,
      wingR,
      tail,
      homeX: m % 2 === 0 ? 3 : -4,
      homeZ: m < 2 ? 4 : -5,
      orbitRx: rx,
      orbitRz: rz,
      angle: ang,
      angularVel: (m % 2 === 0 ? 1 : -1) * (0.098 - m * 0.008),
      baseY,
      phase: m * 2.3,
      prevX: sx,
      prevZ: sz,
    })
  }

  // --- 8. 5 只优雅划水西沙绿海龟（浅中深全水层覆盖，2.4m 浅潜也能偶遇！） ---
  const turtleShellGeo = trackGeo(new THREE.SphereGeometry(0.62, 14, 10, 0, TAU, 0, Math.PI * 0.55))
  const turtleBellyGeo = trackGeo(new THREE.CylinderGeometry(0.56, 0.48, 0.14, 12))
  const turtleHeadGeo = trackGeo(new THREE.SphereGeometry(0.20, 10, 8))
  const turtleFlipperGeo = trackGeo(new THREE.SphereGeometry(0.18, 8, 6))
  turtleFlipperGeo.scale(2.3, 0.26, 0.86)
  turtleFlipperGeo.translate(0.32, 0, 0)

  const turtleShellMat = trackMat(new THREE.MeshStandardMaterial({ color: '#3b7352', roughness: 0.60 }))
  const turtleRimMat = trackMat(new THREE.MeshStandardMaterial({ color: '#8f9e66', roughness: 0.68 }))
  const turtleSkinMat = trackMat(new THREE.MeshStandardMaterial({ color: '#5fa378', roughness: 0.64 }))

  const turtles: SeaTurtleActor[] = []
  for (let t = 0; t < 5; t += 1) {
    const tRoot = new THREE.Group()
    tRoot.scale.setScalar(1.0 + (t % 2) * 0.24)

    const shell = new THREE.Mesh(turtleShellGeo, turtleShellMat)
    shell.scale.set(0.95, 0.72, 1.24)
    shell.position.y = -0.05
    tRoot.add(shell)

    const belly = new THREE.Mesh(turtleBellyGeo, turtleRimMat)
    belly.scale.set(0.92, 1, 1.18)
    belly.position.y = -0.09
    tRoot.add(belly)

    const head = new THREE.Mesh(turtleHeadGeo, turtleSkinMat)
    head.scale.set(0.86, 0.78, 1.15)
    head.position.set(0, -0.01, 0.82)
    tRoot.add(head)

    const tEyeL = new THREE.Mesh(fishEyeGeo, darkEyeMat)
    tEyeL.position.set(0.13, 0.04, 0.90)
    const tEyeR = new THREE.Mesh(fishEyeGeo, darkEyeMat)
    tEyeR.position.set(-0.13, 0.04, 0.90)
    tRoot.add(tEyeL, tEyeR)

    const flipperL = new THREE.Group()
    flipperL.position.set(0.46, -0.06, 0.34)
    const fMeshL = new THREE.Mesh(turtleFlipperGeo, turtleSkinMat)
    flipperL.add(fMeshL)
    tRoot.add(flipperL)

    const flipperR = new THREE.Group()
    flipperR.position.set(-0.46, -0.06, 0.34)
    const fMeshR = new THREE.Mesh(turtleFlipperGeo, turtleSkinMat)
    fMeshR.scale.x = -1
    flipperR.add(fMeshR)
    tRoot.add(flipperR)

    const backL = new THREE.Mesh(turtleFlipperGeo, turtleSkinMat)
    backL.scale.set(0.46, 0.45, 0.55)
    backL.position.set(0.32, -0.08, -0.56)
    backL.rotation.y = -0.7
    const backR = new THREE.Mesh(turtleFlipperGeo, turtleSkinMat)
    backR.scale.set(-0.46, 0.45, 0.55)
    backR.position.set(-0.32, -0.08, -0.56)
    backR.rotation.y = 0.7
    tRoot.add(backL, backR)

    const rx = 8.5 + t * 3.4
    const rz = 7.8 + ((t + 1) % 3) * 3.2
    const ang = t * 1.3 + 0.3
    const sx = Math.cos(ang) * rx
    const sz = Math.sin(ang) * rz
    const baseY = -2.2 - t * 1.85
    tRoot.position.set(sx, baseY, sz)
    wildlifeGroup.add(tRoot)

    turtles.push({
      root: tRoot,
      flipperL,
      flipperR,
      homeX: t % 2 === 0 ? 2.5 : -3.5,
      homeZ: t < 3 ? 2.5 : -3.5,
      orbitRx: rx,
      orbitRz: rz,
      angle: ang,
      angularVel: (t % 2 === 0 ? 1 : -1) * (0.115 - t * 0.008),
      baseY,
      phase: t * 1.9,
      prevX: sx,
      prevZ: sz,
    })
  }

  // --- 9. 14 只深海半透明发光海月水母 ---
  const jellyBellGeo = trackGeo(new THREE.SphereGeometry(0.42, 14, 10, 0, TAU, 0, Math.PI * 0.58))
  const jellyStrandGeo = trackGeo(new THREE.CylinderGeometry(0.012, 0.006, 0.95, 5))
  jellyStrandGeo.translate(0, -0.475, 0)
  const jellyMats = ['#9cf6ff', '#d8b4fe', '#fda4af'].map((hex) =>
    trackMat(
      new THREE.MeshStandardMaterial({
        color: hex,
        emissive: hex,
        emissiveIntensity: 0.55,
        roughness: 0.25,
        transparent: true,
        opacity: 0.68,
        side: THREE.DoubleSide,
      }),
    ),
  )

  const jellyfishes: JellyfishActor[] = []
  for (let j = 0; j < 14; j += 1) {
    const pt = pickDeepWaterPoint('jelly', j * 41 + 9, islands, 7, 32, -5.0, -24.0) ?? {
      x: Math.cos(j * 0.5) * 14,
      z: Math.sin(j * 0.5) * 14,
      y: -12.5,
    }
    const jRoot = new THREE.Group()
    const jMat = jellyMats[j % jellyMats.length]
    const bell = new THREE.Mesh(jellyBellGeo, jMat)
    jRoot.add(bell)

    const tentGroup = new THREE.Group()
    for (let s = 0; s < 6; s += 1) {
      const sa = (s / 6) * TAU
      const strand = new THREE.Mesh(jellyStrandGeo, jMat)
      strand.position.set(Math.cos(sa) * 0.16, 0.04, Math.sin(sa) * 0.16)
      tentGroup.add(strand)
    }
    jRoot.add(tentGroup)

    const baseY = -4.2 - hashUnit('jy', j) * 6.8
    const jScale = 0.78 + hashUnit('jsc', j) * 0.58
    jRoot.scale.setScalar(jScale)
    jRoot.position.set(pt.x, baseY, pt.z)
    wildlifeGroup.add(jRoot)

    jellyfishes.push({
      root: jRoot,
      bell,
      tentacles: tentGroup,
      baseX: pt.x,
      baseY,
      baseZ: pt.z,
      driftR: 1.4 + hashUnit('jdr', j) * 1.6,
      phase: j * 1.37,
      pulseFreq: 1.4 + hashUnit('jpf', j) * 0.55,
    })
  }

  // --- 10. 18 道柔化边缘 GLSL 丁达尔深海圣光柱（从海面垂直斜射至 -22m 深海，零切割硬边！） ---
  const godRayGeo = trackGeo(new THREE.CylinderGeometry(1.25, 4.65, 25.0, 20, 1, true))
  const godRays: GodRayShaft[] = []
  for (let i = 0; i < 18; i += 1) {
    const ang = (i / 18) * TAU + hashUnit('gr2-a', i) * 0.35
    const dist = 4.5 + hashUnit('gr2-r', i) * 26.0
    const phase = i * 1.15
    const grMat = trackMat(
      new THREE.ShaderMaterial({
        vertexShader: GODRAY_VERTEX_SHADER,
        fragmentShader: GODRAY_FRAGMENT_SHADER,
        uniforms: {
          uColor: { value: new THREE.Color('#9df7ff') },
          uOpacity: { value: 0.11 },
          uTime: { value: 0 },
          uPhase: { value: phase },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      }),
    )
    const mesh = new THREE.Mesh(godRayGeo, grMat)
    const sx = 0.72 + hashUnit('gr2-s', i) * 1.05
    mesh.scale.set(sx, 1.0, sx)
    mesh.position.set(Math.cos(ang) * dist, -12.4, Math.sin(ang) * dist)
    mesh.rotation.set(0.12, ang, -0.16)
    diveFxGroup.add(mesh)
    godRays.push({
      mesh,
      mat: grMat,
      baseX: Math.cos(ang) * dist,
      baseZ: Math.sin(ang) * dist,
      phase,
      baseOpacity: 0.085 + hashUnit('gr2-o', i) * 0.055,
    })
  }

  // --- 11. 160 颗圆形柔和光斑水下浮游生物（覆盖 22m 全深度，彻底告别方块噪点！） ---
  const planktonCount = 160
  const planktonBase = new Float32Array(planktonCount * 3)
  const planktonPos = new Float32Array(planktonCount * 3)
  for (let i = 0; i < planktonCount; i += 1) {
    planktonBase[i * 3] = (hashUnit('px2', i) - 0.5) * 36
    planktonBase[i * 3 + 1] = -0.5 - hashUnit('py2', i) * 20.5
    planktonBase[i * 3 + 2] = (hashUnit('pz2', i) - 0.5) * 36
    planktonPos[i * 3] = planktonBase[i * 3]
    planktonPos[i * 3 + 1] = planktonBase[i * 3 + 1]
    planktonPos[i * 3 + 2] = planktonBase[i * 3 + 2]
  }
  const planktonGeo = trackGeo(new THREE.BufferGeometry())
  const planktonPosAttr = new THREE.BufferAttribute(planktonPos, 3)
  planktonGeo.setAttribute('position', planktonPosAttr)

  const bokehTex = createCircularBokehTexture(64)
  ownedTextures.push(bokehTex)
  const planktonMat = trackMat(
    new THREE.PointsMaterial({
      color: '#d4fcff',
      map: bokehTex,
      size: 0.26,
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true,
    }),
  )
  const planktonPoints = new THREE.Points(planktonGeo, planktonMat)
  planktonPoints.frustumCulled = false
  diveFxGroup.add(planktonPoints)

  // --- 12. 40 颗晶莹上升潜水气泡 ---
  const bubbleGeo = trackGeo(new THREE.SphereGeometry(0.068, 9, 7))
  const bubbleMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: '#ebfcff',
      roughness: 0.05,
      metalness: 0.04,
      transparent: true,
      opacity: 0.52,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
    }),
  )
  const bubbles: BubbleParticle[] = []
  for (let i = 0; i < 40; i += 1) {
    const mesh = new THREE.Mesh(bubbleGeo, bubbleMat)
    const scale = 0.48 + hashUnit('bub2-s', i) * 1.25
    mesh.scale.setScalar(scale)
    diveFxGroup.add(mesh)
    bubbles.push({
      mesh,
      ox: (hashUnit('bub2-x', i) - 0.5) * 14,
      oz: (hashUnit('bub2-z', i) - 0.5) * 14,
      yOffset: hashUnit('bub2-y', i),
      speed: 0.65 + hashUnit('bub2-sp', i) * 0.82,
      wobblePhase: i * 1.4,
      wobbleAmp: 0.14 + hashUnit('bub2-wa', i) * 0.16,
      scale,
    })
  }

  // 零 GC 复用的矩阵与向量缓存
  const dummyMat = new THREE.Matrix4()
  const dummyPos = new THREE.Vector3()
  const dummyQuat = new THREE.Quaternion()
  const dummyScale = new THREE.Vector3()
  const dummyEuler = new THREE.Euler(0, 0, 0, 'YXZ')
  const escortCenter = new THREE.Vector3(0, -5.5, 0)
  let escortInitialized = false
  const dayRayColor = new THREE.Color('#9df7ff')
  const sunsetRayColor = new THREE.Color('#ffcb8e')
  const nightRayColor = new THREE.Color('#42e3ff')

  // 零 GC 水下防登岛 & 绝对水面天花板约束：水平绕开所有岛屿陆地与极浅滩，且任何水下生物永不可突破 maxY (< 0)
  const uwPosScratch = { x: 0, z: 0, y: -2.0, visible: true }
  const resolveUnderwaterPos = (
    x: number,
    z: number,
    targetY: number,
    coastMargin: number,
    bottomClearance: number,
    maxY: number,
  ) => {
    let sx = x
    let sz = z
    for (let pass = 0; pass < 2; pass += 1) {
      for (let i = 0; i < islands.length; i += 1) {
        const isl = islands[i]
        const safeR = isl.radius * 1.16 + coastMargin
        const dx = sx - isl.x
        const dz = sz - isl.z
        const distSq = dx * dx + dz * dz
        if (distSq < safeR * safeR) {
          const dist = Math.sqrt(distSq)
          if (dist > 1e-4) {
            sx = isl.x + (dx / dist) * safeR
            sz = isl.z + (dz / dist) * safeR
          } else {
            sx = isl.x + safeR
          }
        }
      }
    }
    const seabedY = sampleTerrainHeight(sx, sz, islands)
    const floorY = seabedY + bottomClearance
    uwPosScratch.x = sx
    uwPosScratch.z = sz
    if (floorY > maxY) {
      // 极浅双岛夹缝：绝不顶出水面，直接压在水面下并隐藏该帧避免穿沙
      uwPosScratch.y = maxY
      uwPosScratch.visible = seabedY < maxY - 0.12
      return uwPosScratch
    }
    uwPosScratch.y = Math.max(floorY, Math.min(maxY, targetY))
    uwPosScratch.visible = true
    return uwPosScratch
  }

  return {
    group: root,
    update(time, dt, { diverPos, isDiving, underwaterBlend, mood }) {
      // 1. 摇曳海草、海带林、海葵与大海扇
      for (let i = 0; i < swayPlants.length; i += 1) {
        const p = swayPlants[i]
        const s1 = Math.sin(time * p.speed + p.phase)
        const s2 = Math.cos(time * p.speed * 0.72 + p.phase * 1.3)
        p.obj.rotation.x = p.baseRotX + s1 * p.amp
        p.obj.rotation.z = p.baseRotZ + s2 * p.amp * 0.85
      }

      // 2. 巨型珍珠砗磲贝缓慢开合呼吸
      for (let i = 0; i < clams.length; i += 1) {
        const c = clams[i]
        const open01 = 0.5 + 0.5 * Math.sin(time * 0.52 + c.phase)
        c.upperShell.rotation.x = -(0.24 + open01 * 0.62)
        c.pearl.position.y = 0.20 + open01 * 0.08
      }

      // 3. 近身伴游鱼群中心平滑跟随潜水员所在水深（覆盖 -1.8m .. -19.5m 全深度）
      const targetEscortY = Math.min(-1.8, Math.max(-19.5, diverPos.y - 0.35))
      if (!escortInitialized) {
        escortCenter.set(diverPos.x, targetEscortY, diverPos.z)
        escortInitialized = true
      } else {
        const followRate = 1 - Math.exp(-Math.max(dt, 0.016) * 0.75)
        escortCenter.x += (diverPos.x - escortCenter.x) * followRate
        escortCenter.y += (targetEscortY - escortCenter.y) * followRate
        escortCenter.z += (diverPos.z - escortCenter.z) * followRate
      }

      // 4. 780 条 InstancedMesh 海洋世界高密度鱼群更新（GPU 顶点摆尾 + 绕岛避让 + 绝对水面下限 + 潜水员近身避让分流）
      for (let b = 0; b < instancedBatches.length; b += 1) {
        const batch = instancedBatches[b]
        batch.timeUniform.value = time
        const members = batch.members
        for (let i = 0; i < members.length; i += 1) {
          const f = members[i]
          f.angle += f.angularVel * dt
          const a = f.angle
          const cx = f.isEscort ? escortCenter.x : f.schoolCenterX
          const cz = f.isEscort ? escortCenter.z : f.schoolCenterZ
          const cy = f.isEscort ? escortCenter.y + f.schoolBaseY : f.schoolBaseY

          const cosA = Math.cos(a)
          const sinA = Math.sin(a)
          let nx = cx + cosA * f.orbitRx + f.offsetX
          let nz = cz + sinA * f.orbitRz + f.offsetZ
          let ny =
            cy +
            f.offsetY +
            Math.sin(time * f.bobFreq + f.phase) * f.bobAmp +
            Math.sin(a * 2.0 + f.phase) * f.verticalHelix

          // 潜水员游入近身伴游鱼群时，鱼群平滑向两侧和上方礼貌散开让道！
          if (f.isEscort && isDiving) {
            const dxD = nx - diverPos.x
            const dyD = ny - diverPos.y
            const dzD = nz - diverPos.z
            const distSq = dxD * dxD + dyD * dyD + dzD * dzD
            if (distSq < 7.84 && distSq > 1e-4) {
              const dist = Math.sqrt(distSq)
              const push = ((2.8 - dist) / 2.8) * 1.45
              nx += (dxD / dist) * push
              ny += (dyD / dist) * push * 0.45 + push * 0.18
              nz += (dzD / dist) * push
            }
          }

          // 水平绕开岛屿陆地与极浅滩，同时强制严格低于海平面 (-0.75m)
          const safe = resolveUnderwaterPos(nx, nz, ny, 1.35, 0.44, -0.75)

          // 解析切线方向确定鱼头朝向 + 轻微侧倾
          const vx = -sinA * f.orbitRx * f.angularVel
          const vz = cosA * f.orbitRz * f.angularVel
          const wiggle = Math.sin(time * 8.5 + f.phase) * 0.08
          const yaw = Math.atan2(vx, vz) + wiggle
          const pitch = -Math.cos(time * f.bobFreq + f.phase) * 0.12

          dummyPos.set(safe.x, safe.y, safe.z)
          dummyEuler.set(pitch, yaw, wiggle * 0.35)
          dummyQuat.setFromEuler(dummyEuler)
          dummyScale.setScalar(safe.visible ? f.scale : 0)
          dummyMat.compose(dummyPos, dummyQuat, dummyScale)
          batch.mesh.setMatrixAt(i, dummyMat)
        }
        batch.mesh.instanceMatrix.needsUpdate = true
      }

      // 5. 84 条精细多部件明星鱼（含 8 大造型物种 + 河豚呆萌呼吸鼓气）
      for (let i = 0; i < heroFish.length; i += 1) {
        const f = heroFish[i]
        f.angle += f.angularVel * dt
        const rawX = f.homeX + Math.cos(f.angle) * f.orbitRx
        const rawZ = f.homeZ + Math.sin(f.angle) * f.orbitRz
        const targetY = f.baseY + Math.sin(time * f.bobFreq + f.phase) * f.bobAmp
        const safe = resolveUnderwaterPos(rawX, rawZ, targetY, 1.55, 0.52, -0.88)

        f.root.visible = safe.visible
        const dx = safe.x - f.prevX
        const dz = safe.z - f.prevZ
        if (dx * dx + dz * dz > 1e-8) {
          f.root.rotation.y = Math.atan2(dx, dz)
        }
        f.root.position.set(safe.x, safe.y, safe.z)
        f.tail.rotation.y = Math.sin(time * f.tailFreq + f.phase) * 0.42
        if (f.pufferPulse) {
          const puff = 1 + 0.13 * (0.5 + 0.5 * Math.sin(time * 1.45 + f.phase))
          f.root.scale.setScalar(f.baseScale * puff)
        }
        f.prevX = safe.x
        f.prevZ = safe.z
      }

      // 5B. 6 条钴蓝金边丝带海鳗 S 形蜿蜒穿行
      for (let i = 0; i < ribbonEels.length; i += 1) {
        const e = ribbonEels[i]
        e.angle += e.angularVel * dt
        const rawX = e.homeX + Math.cos(e.angle) * e.orbitRx
        const rawZ = e.homeZ + Math.sin(e.angle) * e.orbitRz
        const safe = resolveUnderwaterPos(rawX, rawZ, -18.0, 1.85, 0.55 + Math.sin(time * 1.6 + e.phase) * 0.16, -1.05)
        e.root.visible = safe.visible
        const dx = safe.x - e.prevX
        const dz = safe.z - e.prevZ
        if (dx * dx + dz * dz > 1e-8) {
          e.root.rotation.y = Math.atan2(dx, dz)
        }
        e.root.position.set(safe.x, safe.y, safe.z)
        for (let s = 1; s < e.segments.length; s += 1) {
          e.segments[s].position.x = Math.sin(time * 5.6 - s * 0.72 + e.phase) * (0.06 + s * 0.022)
          e.segments[s].position.y = Math.cos(time * 3.8 - s * 0.55 + e.phase) * 0.035
        }
        e.prevX = safe.x
        e.prevZ = safe.z
      }

      // 5C. 10 只珊瑚海马优雅直立起伏
      for (let i = 0; i < seahorses.length; i += 1) {
        const h = seahorses[i]
        const safe = resolveUnderwaterPos(
          h.baseX + Math.sin(time * 0.75 + h.phase) * 0.18,
          h.baseZ + Math.cos(time * 0.65 + h.phase) * 0.18,
          h.baseY + Math.sin(time * 1.4 + h.phase) * 0.16,
          1.2,
          0.35,
          -0.95,
        )
        h.root.visible = safe.visible
        h.root.position.set(safe.x, safe.y, safe.z)
        h.root.rotation.z = Math.sin(time * 1.2 + h.phase) * 0.08
      }

      // 6. 2 条 6.5m 棋盘星点巨型鲸鲨 + 伴游小鮣鱼
      for (let i = 0; i < whaleSharks.length; i += 1) {
        const w = whaleSharks[i]
        w.angle += w.angularVel * dt
        const rawX = w.homeX + Math.cos(w.angle) * w.orbitRx
        const rawZ = w.homeZ + Math.sin(w.angle) * w.orbitRz
        const safe = resolveUnderwaterPos(rawX, rawZ, w.baseY + Math.sin(time * 0.38 + w.phase) * 1.25, 4.2, 2.4, -3.0)
        w.root.visible = safe.visible
        const dx = safe.x - w.prevX
        const dz = safe.z - w.prevZ
        if (dx * dx + dz * dz > 1e-8) {
          w.root.rotation.y = Math.atan2(dx, dz)
        }
        w.root.position.set(safe.x, safe.y, safe.z)
        w.root.rotation.z = w.angularVel > 0 ? -0.07 : 0.07
        w.tailPivot.rotation.y = Math.sin(time * 1.55 + w.phase) * 0.28
        w.pectoralL.rotation.z = Math.sin(time * 0.9 + w.phase) * 0.06
        w.pectoralR.rotation.z = -Math.sin(time * 0.9 + w.phase) * 0.06
        for (let r = 0; r < w.remoras.length; r += 1) {
          w.remoras[r].rotation.y = Math.sin(time * 6.5 + w.phase + r * 1.4) * 0.14
        }
        w.prevX = safe.x
        w.prevZ = safe.z
      }

      // 6B. 2 条黑鳍礁鲨流畅巡游
      for (let i = 0; i < reefSharks.length; i += 1) {
        const s = reefSharks[i]
        s.angle += s.angularVel * dt
        const rawX = s.homeX + Math.cos(s.angle) * s.orbitRx
        const rawZ = s.homeZ + Math.sin(s.angle) * s.orbitRz
        const safe = resolveUnderwaterPos(rawX, rawZ, s.baseY + Math.sin(time * 0.65 + s.phase) * 0.85, 3.0, 1.45, -2.0)
        s.root.visible = safe.visible
        const dx = safe.x - s.prevX
        const dz = safe.z - s.prevZ
        if (dx * dx + dz * dz > 1e-8) {
          s.root.rotation.y = Math.atan2(dx, dz)
        }
        s.root.position.set(safe.x, safe.y, safe.z)
        s.tailPivot.rotation.y = Math.sin(time * 3.8 + s.phase) * 0.34
        s.prevX = safe.x
        s.prevZ = safe.z
      }

      // 6C. 3 只编队瓶鼻海豚（水平尾鳍上下优雅打水）
      for (let i = 0; i < dolphins.length; i += 1) {
        const d = dolphins[i]
        d.angle += d.angularVel * dt
        const rawX = d.homeX + Math.cos(d.angle) * d.orbitRx
        const rawZ = d.homeZ + Math.sin(d.angle) * d.orbitRz
        const safe = resolveUnderwaterPos(rawX, rawZ, d.baseY + Math.sin(time * 1.15 + d.phase) * 0.72, 2.8, 1.35, -1.5)
        d.root.visible = safe.visible
        const dx = safe.x - d.prevX
        const dz = safe.z - d.prevZ
        if (dx * dx + dz * dz > 1e-8) {
          d.root.rotation.y = Math.atan2(dx, dz)
        }
        d.root.position.set(safe.x, safe.y, safe.z)
        d.root.rotation.x = -Math.cos(time * 1.15 + d.phase) * 0.14
        d.flukePivot.rotation.x = Math.sin(time * 4.6 + d.phase) * 0.38
        d.prevX = safe.x
        d.prevZ = safe.z
      }

      // 6D. 4 只南海巨型魔鬼鱼（蝠鲼）展翼滑翔
      for (let i = 0; i < mantaRays.length; i += 1) {
        const m = mantaRays[i]
        m.angle += m.angularVel * dt
        const rawX = m.homeX + Math.cos(m.angle) * m.orbitRx
        const rawZ = m.homeZ + Math.sin(m.angle) * m.orbitRz
        const safe = resolveUnderwaterPos(rawX, rawZ, m.baseY + Math.sin(time * 0.55 + m.phase) * 0.95, 3.2, 1.35, -1.8)
        m.root.visible = safe.visible
        const dx = safe.x - m.prevX
        const dz = safe.z - m.prevZ
        if (dx * dx + dz * dz > 1e-8) {
          m.root.rotation.y = Math.atan2(dx, dz)
        }
        const flap = Math.sin(time * 1.45 + m.phase)
        m.root.position.set(safe.x, safe.y, safe.z)
        m.root.rotation.z = (m.angularVel > 0 ? -0.14 : 0.14) + flap * 0.04
        m.root.rotation.x = Math.cos(time * 0.55 + m.phase) * 0.08
        m.wingL.rotation.z = flap * 0.34
        m.wingR.rotation.z = -flap * 0.34
        m.tail.rotation.y = Math.sin(time * 1.9 + m.phase) * 0.16
        m.prevX = safe.x
        m.prevZ = safe.z
      }

      // 7. 5 只绿海龟舒缓巡游
      for (let i = 0; i < turtles.length; i += 1) {
        const t = turtles[i]
        t.angle += t.angularVel * dt
        const rawX = t.homeX + Math.cos(t.angle) * t.orbitRx
        const rawZ = t.homeZ + Math.sin(t.angle) * t.orbitRz
        const safe = resolveUnderwaterPos(rawX, rawZ, t.baseY + Math.sin(time * 0.65 + t.phase) * 0.65, 2.2, 0.85, -1.25)
        t.root.visible = safe.visible
        const dx = safe.x - t.prevX
        const dz = safe.z - t.prevZ
        if (dx * dx + dz * dz > 1e-8) {
          t.root.rotation.y = Math.atan2(dx, dz)
        }
        t.root.position.set(safe.x, safe.y, safe.z)
        const stroke = Math.sin(time * 1.95 + t.phase)
        t.flipperL.rotation.z = stroke * 0.44
        t.flipperL.rotation.y = Math.cos(time * 1.95 + t.phase) * 0.28
        t.flipperR.rotation.z = -stroke * 0.44
        t.flipperR.rotation.y = -Math.cos(time * 1.95 + t.phase) * 0.28
        t.prevX = safe.x
        t.prevZ = safe.z
      }

      // 8. 14 只深海发光水母律动上浮
      for (let i = 0; i < jellyfishes.length; i += 1) {
        const j = jellyfishes[i]
        const pulse = Math.sin(time * j.pulseFreq + j.phase)
        const safe = resolveUnderwaterPos(
          j.baseX + Math.cos(time * 0.25 + j.phase) * j.driftR,
          j.baseZ + Math.sin(time * 0.22 + j.phase) * j.driftR,
          j.baseY + Math.sin(time * 0.48 + j.phase) * 0.85,
          2.0,
          1.1,
          -1.6,
        )
        j.root.visible = safe.visible
        j.root.position.set(safe.x, safe.y, safe.z)
        j.bell.scale.set(1 + pulse * 0.14, 1 - pulse * 0.16, 1 + pulse * 0.14)
        j.tentacles.rotation.z = Math.sin(time * 1.2 + j.phase) * 0.14
        j.tentacles.rotation.x = Math.cos(time * 1.05 + j.phase) * 0.14
      }

      // 9. 水下专属光影特效（仅潜入水下渐显）
      const fxVis = underwaterBlend > 0.02
      diveFxGroup.visible = fxVis
      if (!fxVis) return

      const rayCol =
        mood === 'night' ? nightRayColor : mood === 'sunset' ? sunsetRayColor : dayRayColor
      const moodRayScale = mood === 'night' ? 0.58 : mood === 'sunset' ? 0.78 : 1.0

      for (let i = 0; i < godRays.length; i += 1) {
        const r = godRays[i]
        r.mesh.position.x = diverPos.x + r.baseX + Math.sin(time * 0.26 + r.phase) * 1.4
        r.mesh.position.z = diverPos.z + r.baseZ + Math.cos(time * 0.22 + r.phase) * 1.4
        r.mat.uniforms.uColor.value.copy(rayCol)
        r.mat.uniforms.uTime.value = time
        r.mat.uniforms.uOpacity.value =
          r.baseOpacity * moodRayScale * underwaterBlend * (0.76 + 0.24 * Math.sin(time * 0.7 + r.phase))
      }

      // 圆形光斑浮游生物（夜海变身荧光浮游星尘）
      planktonMat.color.set(mood === 'night' ? '#42f5ff' : mood === 'sunset' ? '#ffe0b5' : '#d4fcff')
      planktonMat.opacity = (mood === 'night' ? 0.86 : 0.62) * underwaterBlend
      const pArr = planktonPosAttr.array as Float32Array
      for (let i = 0; i < planktonCount; i += 1) {
        const bx = planktonBase[i * 3]
        const by = planktonBase[i * 3 + 1]
        const bz = planktonBase[i * 3 + 2]
        let dx = bx + Math.sin(time * 0.36 + i) * 0.9 - diverPos.x
        let dz = bz + Math.cos(time * 0.32 + i * 1.3) * 0.9 - diverPos.z
        dx = (((dx + 18) % 36) + 36) % 36 - 18
        dz = (((dz + 18) % 36) + 36) % 36 - 18
        pArr[i * 3] = diverPos.x + dx
        pArr[i * 3 + 1] = by + Math.sin(time * 0.52 + i * 0.8) * 0.36
        pArr[i * 3 + 2] = diverPos.z + dz
      }
      planktonPosAttr.needsUpdate = true

      // 40 颗晶莹上升潜水气泡
      bubbleMat.opacity = 0.50 * underwaterBlend
      const bubbleSpan = 14.5
      for (let i = 0; i < bubbles.length; i += 1) {
        const b = bubbles[i]
        b.yOffset = (b.yOffset + (b.speed * dt) / bubbleSpan) % 1
        const by = Math.min(-0.22, diverPos.y - 3.2 + b.yOffset * bubbleSpan)
        const bx = diverPos.x + b.ox + Math.sin(time * 2.2 + b.wobblePhase) * b.wobbleAmp
        const bz = diverPos.z + b.oz + Math.cos(time * 1.9 + b.wobblePhase) * b.wobbleAmp
        b.mesh.position.set(bx, by, bz)
        const popScale = b.scale * (0.72 + b.yOffset * 0.55)
        b.mesh.scale.setScalar(popScale)
      }
    },
    dispose() {
      for (const g of ownedGeos) g.dispose()
      for (const m of ownedMats) m.dispose()
      for (const t of ownedTextures) t.dispose()
    },
  }
}
