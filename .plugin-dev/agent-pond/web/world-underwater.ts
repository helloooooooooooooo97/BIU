/**
 * BIU 环球钓场 · 海南西沙玻璃海 14m 深海珊瑚峡谷与热带鱼群生态（world-underwater.ts）
 * - 专为「跳海潜水」打造的深海全景奇观：
 *   1. 6 座高耸珊瑚礁塔 + 2 座海底珊瑚石拱门 + 64 组多层次珊瑚礁（鹿角珊瑚 / 桌形珊瑚 / 摇曳大海扇 / 发光海葵 / 巨型开合珍珠砗磲贝 / 沙滩海星）
 *   2. 95 株 3.5m–7.2m 随暗流柔美摇曳的深海巨型海带林与浅坡海草
 *   3. 320+ 条热带鱼群：
 *      - 240 条 InstancedMesh 高密度鱼群（2 股银蓝杰克鱼/沙丁鱼风暴漩涡 + 3 股蓝倒吊/蓝梅鲷长丝带鱼阵 + 橘金蝴蝶鱼云 + 紫罗兰珊瑚雀鲷群）
 *      - 36 条动态伴游金青雀鲷群（柔和向潜水员所在珊瑚海区聚拢，走到哪都有鱼群环绕）
 *      - 48 条精细多部件明星鱼（小丑鱼 / 黑白黄条纹神仙鱼 / 蓝倒吊 / 七彩鹦嘴鱼）
 *   4. 大型深海生灵：3 只翼展 3.4m 的南海魔鬼鱼（蝠鲼）+ 4 只优雅划水绿海龟 + 10 只深海发光水母
 *   5. 零硬边柔化 GLSL 丁达尔圣光柱（顶部/底部/轮廓边缘全柔化）+ 圆形光斑浮游生物（夜海生物荧光）+ 40 颗上升潜水气泡
 * - 零 GC update() 循环 + 批量 InstancedMesh，锁定 60fps 丝滑深潜体验。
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

/** 构造一体化流线热带鱼 BufferGeometry（身体+尾鳍合并，供 InstancedMesh 单 DrawCall 渲染数百条鱼） */
function createStreamlinedFishGeometry(): THREE.BufferGeometry {
  // 简化纺锤体 + 燕尾三角鳍（朝向 +Z 前进）
  const positions: number[] = []
  const normals: number[] = []

  const pushTri = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
  ) => {
    const ux = bx - ax, uy = by - ay, uz = bz - az
    const vx = cx - ax, vy = cy - ay, vz = cz - az
    let nx = uy * vz - uz * vy
    let ny = uz * vx - ux * vz
    let nz = ux * vy - uy * vx
    const len = Math.hypot(nx, ny, nz) || 1
    nx /= len; ny /= len; nz /= len
    positions.push(ax, ay, az, bx, by, bz, cx, cy, cz)
    normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz)
  }

  // 鱼身菱形截面：鼻尖 (+Z 0.34), 背脊 (+Y 0.14), 腹底 (-Y 0.13), 左右侧腹 (±X 0.068), 尾柄 (-Z 0.24)
  const nose: [number, number, number] = [0, 0.01, 0.34]
  const top: [number, number, number] = [0, 0.15, 0.04]
  const bot: [number, number, number] = [0, -0.13, 0.03]
  const left: [number, number, number] = [-0.072, 0.0, 0.06]
  const right: [number, number, number] = [0.072, 0.0, 0.06]
  const tailBase: [number, number, number] = [0, 0.0, -0.25]

  // 前半身 4 面
  pushTri(...nose, ...top, ...right)
  pushTri(...nose, ...right, ...bot)
  pushTri(...nose, ...bot, ...left)
  pushTri(...nose, ...left, ...top)

  // 后半身 4 面
  pushTri(...tailBase, ...right, ...top)
  pushTri(...tailBase, ...bot, ...right)
  pushTri(...tailBase, ...left, ...bot)
  pushTri(...tailBase, ...top, ...left)

  // 燕尾分叉尾鳍（双面，确保左右视角清晰饱满）
  const tailTop: [number, number, number] = [0, 0.15, -0.44]
  const tailMid: [number, number, number] = [0, 0.0, -0.35]
  const tailBot: [number, number, number] = [0, -0.15, -0.44]
  pushTri(...tailBase, ...tailTop, ...tailMid)
  pushTri(...tailBase, ...tailMid, ...tailTop)
  pushTri(...tailBase, ...tailMid, ...tailBot)
  pushTri(...tailBase, ...tailBot, ...tailMid)

  // 灵动背鳍（双面）
  const finFront: [number, number, number] = [0, 0.13, 0.10]
  const finPeak: [number, number, number] = [0, 0.24, -0.06]
  const finBack: [number, number, number] = [0, 0.08, -0.17]
  pushTri(...finFront, ...finPeak, ...finBack)
  pushTri(...finFront, ...finBack, ...finPeak)

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  return geo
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
  minTerrainY = -15.5,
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

  // --- 1. 宏伟深海珊瑚礁塔 (6 座) + 2 座海底珊瑚石拱门 ---
  for (let i = 0; i < 6; i += 1) {
    const pt = pickDeepWaterPoint('bommie', i * 37 + 11, islands, 9, 34, -6.5, -15.5)
    if (!pt) continue
    const h = 3.8 + hashUnit('bommie-h', i) * 3.4
    const rad = 1.8 + hashUnit('bommie-r', i) * 1.35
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
    const pt = pickDeepWaterPoint('arch', a * 53 + 29, islands, 11, 28, -8.0, -15.5)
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
      -15.5,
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
    const pt = pickDeepWaterPoint('star2', i * 29 + 7, islands, 6, 36, -1.6, -15.5)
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
    const pt = pickDeepWaterPoint('kelp2', i * 31 + 13, islands, 6, 40, -2.0, -15.5)
    if (!pt) continue
    const kelpCluster = new THREE.Group()
    kelpCluster.position.set(pt.x, pt.y - 0.08, pt.z)

    const depthAvailable = Math.max(1.2, -pt.y - 1.2)
    const blades = 3 + (i % 3)
    const kMat = kelpMats[i % kelpMats.length]
    for (let b = 0; b < blades; b += 1) {
      const blade = new THREE.Mesh(kelpBladeGeo, kMat)
      const maxH = Math.min(depthAvailable * 0.62, 7.2)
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

  // --- 5. 276 条 InstancedMesh 高密度热带鱼群（5 大色系鱼群 + 36 条伴游金青雀鲷群） ---
  const instFishGeo = trackGeo(createStreamlinedFishGeometry())
  const schoolSpecs: Array<{
    name: string
    color: string
    emissive: string
    roughness: number
    metalness: number
    members: InstancedFishMember[]
  }> = [
    {
      name: 'sardine-tornado',
      color: '#d8f5ff',
      emissive: '#38bdf8',
      roughness: 0.20,
      metalness: 0.68,
      members: [],
    },
    {
      name: 'blue-tang-ribbon',
      color: '#1e90ff',
      emissive: '#0ea5e9',
      roughness: 0.30,
      metalness: 0.22,
      members: [],
    },
    {
      name: 'golden-butterfly-cloud',
      color: '#ffbe0b',
      emissive: '#f59e0b',
      roughness: 0.28,
      metalness: 0.24,
      members: [],
    },
    {
      name: 'coral-anthias-magenta',
      color: '#ff5d8f',
      emissive: '#e03177',
      roughness: 0.30,
      metalness: 0.18,
      members: [],
    },
    {
      name: 'escort-neon-chromis',
      color: '#3cf2d6',
      emissive: '#14b8a6',
      roughness: 0.24,
      metalness: 0.35,
      members: [],
    },
  ]

  // 5A. 2 股巨型银蓝杰克鱼/沙丁鱼风暴漩涡（共 96 条）
  for (let v = 0; v < 2; v += 1) {
    const center =
      pickDeepWaterPoint('vortex', v * 61 + 3, islands, 9, 24, -7.5, -15.5) ?? {
        x: v === 0 ? 11 : -12,
        z: v === 0 ? 10 : -9,
        y: -13.0,
      }
    const count = 48
    for (let i = 0; i < count; i += 1) {
      const layer = (i / count) * 2 - 1 // -1..1
      const ringR = 2.6 + (1 - Math.abs(layer)) * 2.4 + hashUnit('vr', v * 100 + i) * 1.4
      schoolSpecs[0].members.push({
        schoolCenterX: center.x,
        schoolCenterZ: center.z,
        schoolBaseY: -6.2 + layer * 3.4,
        orbitRx: ringR,
        orbitRz: ringR * (0.88 + hashUnit('vrz', i) * 0.24),
        angle: (i / count) * TAU * 3 + v * 1.5,
        angularVel: (v === 0 ? 1 : -1) * (0.38 + hashUnit('vv', i) * 0.14),
        offsetX: (hashUnit('vox', i) - 0.5) * 0.9,
        offsetY: (hashUnit('voy', i) - 0.5) * 0.85,
        offsetZ: (hashUnit('voz', i) - 0.5) * 0.9,
        bobAmp: 0.35,
        bobFreq: 1.4 + hashUnit('vbf', i) * 0.6,
        phase: i * 0.45,
        scale: 1.05 + hashUnit('vsc', i) * 0.45,
        verticalHelix: 0.85,
        isEscort: false,
      })
    }
  }

  // 5B. 3 股西沙蓝倒吊 & 蓝梅鲷长丝带鱼阵（共 66 条）
  for (let s = 0; s < 3; s += 1) {
    const center =
      pickDeepWaterPoint('blue-rib', s * 43 + 7, islands, 7, 28, -5.0, -15.5) ?? {
        x: Math.cos(s * 2.1) * 14,
        z: Math.sin(s * 2.1) * 14,
        y: -11.5,
      }
    const count = 22
    const rx = 5.5 + s * 1.6
    const rz = 4.2 + s * 1.3
    const dir = s % 2 === 0 ? 1 : -1
    const baseY = -3.4 - s * 2.2
    for (let i = 0; i < count; i += 1) {
      schoolSpecs[1].members.push({
        schoolCenterX: center.x,
        schoolCenterZ: center.z,
        schoolBaseY: baseY,
        orbitRx: rx + (hashUnit('brx', s * 30 + i) - 0.5) * 1.6,
        orbitRz: rz + (hashUnit('brz', s * 30 + i) - 0.5) * 1.4,
        angle: s * 2.0 + i * 0.14,
        angularVel: dir * (0.28 + s * 0.03),
        offsetX: (hashUnit('box', s * 30 + i) - 0.5) * 1.6,
        offsetY: (hashUnit('boy', s * 30 + i) - 0.5) * 1.5,
        offsetZ: (hashUnit('boz', s * 30 + i) - 0.5) * 1.6,
        bobAmp: 0.32,
        bobFreq: 1.2 + (i % 4) * 0.22,
        phase: i * 0.55 + s,
        scale: 1.18 + hashUnit('bsc', s * 30 + i) * 0.55,
        verticalHelix: 0.45,
        isEscort: false,
      })
    }
  }

  // 5C. 橘金蝴蝶鱼 & 花鮨鱼云（54 条，环绕珊瑚礁塔与拱门盘旋）
  for (let i = 0; i < 54; i += 1) {
    const anchor =
      bommieAnchors.length > 0
        ? bommieAnchors[i % bommieAnchors.length]
        : { x: Math.cos(i) * 12, topY: -6.0, z: Math.sin(i) * 12 }
    const ring = 2.4 + hashUnit('gcr', i) * 4.5
    schoolSpecs[2].members.push({
      schoolCenterX: anchor.x,
      schoolCenterZ: anchor.z,
      schoolBaseY: Math.min(-2.0, anchor.topY + 0.8 + (hashUnit('gcy', i) - 0.5) * 3.0),
      orbitRx: ring,
      orbitRz: ring * (0.82 + hashUnit('gcrz', i) * 0.36),
      angle: hashUnit('gca', i) * TAU,
      angularVel: (i % 2 === 0 ? 1 : -1) * (0.24 + hashUnit('gcv', i) * 0.18),
      offsetX: (hashUnit('gcox', i) - 0.5) * 1.3,
      offsetY: (hashUnit('gcoy', i) - 0.5) * 1.4,
      offsetZ: (hashUnit('gcoz', i) - 0.5) * 1.3,
      bobAmp: 0.34,
      bobFreq: 1.35 + (i % 5) * 0.18,
      phase: i * 0.7,
      scale: 1.1 + hashUnit('gcsc', i) * 0.52,
      verticalHelix: 0.35,
      isEscort: false,
    })
  }

  // 5D. 珊瑚粉紫花鮨 / 紫罗兰雀鲷群（34 条，活跃在深海珊瑚壁附近）
  for (let i = 0; i < 34; i += 1) {
    const anchor =
      bommieAnchors.length > 0
        ? bommieAnchors[(i + 2) % bommieAnchors.length]
        : { x: -10, topY: -7.5, z: 12 }
    const ring = 2.0 + hashUnit('pmr', i) * 4.0
    schoolSpecs[3].members.push({
      schoolCenterX: anchor.x,
      schoolCenterZ: anchor.z,
      schoolBaseY: Math.min(-3.2, anchor.topY - 0.5 + (hashUnit('pmy', i) - 0.5) * 3.4),
      orbitRx: ring,
      orbitRz: ring * 0.9,
      angle: hashUnit('pma', i) * TAU,
      angularVel: (i % 2 === 0 ? 1 : -1) * (0.30 + hashUnit('pmv', i) * 0.16),
      offsetX: (hashUnit('pmox', i) - 0.5) * 1.1,
      offsetY: (hashUnit('pmoy', i) - 0.5) * 1.3,
      offsetZ: (hashUnit('pmoz', i) - 0.5) * 1.1,
      bobAmp: 0.28,
      bobFreq: 1.5,
      phase: i * 0.65,
      scale: 1.0 + hashUnit('pmsc', i) * 0.45,
      verticalHelix: 0.4,
      isEscort: false,
    })
  }

  // 5E. 36 条动态伴游翠青热带雀鲷群（始终柔和游弋在潜水员附近 5~13m 珊瑚区，视野永不空旷！）
  for (let i = 0; i < 36; i += 1) {
    const subGroup = i < 18 ? 0 : 1
    const baseR = subGroup === 0 ? 5.2 + (i % 5) * 0.7 : 7.8 + (i % 6) * 0.85
    schoolSpecs[4].members.push({
      schoolCenterX: 0,
      schoolCenterZ: 0,
      schoolBaseY: subGroup === 0 ? -0.4 : 0.6,
      orbitRx: baseR,
      orbitRz: baseR * (0.78 + hashUnit('erz', i) * 0.38),
      angle: subGroup * Math.PI + (i % 18) * 0.16,
      angularVel: (subGroup === 0 ? 1 : -1) * (0.34 + (i % 4) * 0.025),
      offsetX: (hashUnit('eox', i) - 0.5) * 1.4,
      offsetY: (hashUnit('eoy', i) - 0.5) * 2.2,
      offsetZ: (hashUnit('eoz', i) - 0.5) * 1.4,
      bobAmp: 0.36,
      bobFreq: 1.45 + (i % 3) * 0.25,
      phase: i * 0.4,
      scale: 1.02 + hashUnit('esc', i) * 0.42,
      verticalHelix: 0.5,
      isEscort: true,
    })
  }

  const instancedBatches: InstancedSchoolBatch[] = []
  for (const spec of schoolSpecs) {
    const mat = trackMat(
      new THREE.MeshStandardMaterial({
        color: spec.color,
        emissive: spec.emissive,
        emissiveIntensity: 0.22,
        roughness: spec.roughness,
        metalness: spec.metalness,
      }),
    )
    const mesh = new THREE.InstancedMesh(instFishGeo, mat, spec.members.length)
    mesh.name = `school-${spec.name}`
    mesh.frustumCulled = false
    wildlifeGroup.add(mesh)
    instancedBatches.push({ mesh, members: spec.members })
  }

  // --- 6. 48 条精细多部件明星热带鱼（大体型、醒目条纹、摆动尾鳍） ---
  const fishBodyGeo = trackGeo(new THREE.SphereGeometry(0.24, 12, 9))
  const fishTailGeo = trackGeo(new THREE.ConeGeometry(0.18, 0.28, 4))
  fishTailGeo.rotateX(Math.PI * 0.5)
  fishTailGeo.translate(0, 0, -0.14)
  const fishStripeGeo = trackGeo(new THREE.CylinderGeometry(0.245, 0.245, 0.10, 12))
  fishStripeGeo.rotateX(Math.PI * 0.5)
  const bannerDorsalGeo = trackGeo(new THREE.ConeGeometry(0.11, 0.62, 4))
  bannerDorsalGeo.rotateX(-0.42)
  bannerDorsalGeo.translate(0, 0.26, -0.06)
  const fishEyeGeo = trackGeo(new THREE.SphereGeometry(0.036, 7, 6))

  const tangBodyMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#1b6ef3', emissive: '#0b47a1', emissiveIntensity: 0.18, roughness: 0.30 }),
  )
  const tangYellowMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#ffe033', emissive: '#e6b800', emissiveIntensity: 0.22, roughness: 0.32 }),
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
  const darkEyeMat = trackMat(new THREE.MeshStandardMaterial({ color: '#0b1016', roughness: 0.18 }))

  const heroFish: HeroFishActor[] = []
  const spawnHeroFish = (
    species: 'tang' | 'idol' | 'clown' | 'parrot',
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
            : parrotGreenMat

    const body = new THREE.Mesh(fishBodyGeo, bodyMat)
    body.scale.set(
      species === 'idol' ? 0.38 : 0.52,
      species === 'idol' ? 1.25 : 0.88,
      species === 'parrot' ? 1.85 : 1.55,
    )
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
      b1.scale.set(0.42, 1.22, 1.15)
      b1.position.z = 0.08
      rootFish.add(b1)
      const b2 = new THREE.Mesh(fishStripeGeo, tangYellowMat)
      b2.scale.set(0.41, 1.18, 1.05)
      b2.position.z = -0.10
      rootFish.add(b2)
      const dorsal = new THREE.Mesh(bannerDorsalGeo, whiteStripeMat)
      rootFish.add(dorsal)
    } else if (species === 'tang') {
      const stripe = new THREE.Mesh(fishStripeGeo, idolBlackMat)
      stripe.scale.set(0.55, 0.58, 1.2)
      stripe.position.set(0, 0.05, 0.02)
      rootFish.add(stripe)
    } else {
      const belly = new THREE.Mesh(fishStripeGeo, parrotPinkMat)
      belly.scale.set(0.54, 0.82, 1.15)
      belly.position.z = 0.04
      rootFish.add(belly)
    }

    const eyeL = new THREE.Mesh(fishEyeGeo, darkEyeMat)
    eyeL.position.set(0.10, 0.04, 0.24)
    const eyeR = new THREE.Mesh(fishEyeGeo, darkEyeMat)
    eyeR.position.set(-0.10, 0.04, 0.24)
    rootFish.add(eyeL, eyeR)

    const tailPivot = new THREE.Group()
    tailPivot.position.set(0, 0, -0.32)
    const tailMat =
      species === 'tang' || species === 'idol'
        ? tangYellowMat
        : species === 'parrot'
          ? parrotPinkMat
          : clownBodyMat
    const tail = new THREE.Mesh(fishTailGeo, tailMat)
    tail.scale.set(0.32, 1.05, 1.05)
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
      tailFreq: species === 'clown' ? 11.5 : 8.8,
      prevX: startX,
      prevZ: startZ,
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
      Math.min(-1.4, anchor.y + 0.55 + (i % 2) * 0.35),
      0.95 + (i % 3) * 0.38,
      0.85 + ((i + 1) % 3) * 0.35,
      (i % 2 === 0 ? 1 : -1) * 0.65,
      0.95 + hashUnit('clown-s', i) * 0.28,
    )
  }
  // 14 条黑白黄条纹神仙鱼 / 镰鱼
  for (let i = 0; i < 14; i += 1) {
    const anchor =
      bommieAnchors.length > 0
        ? bommieAnchors[i % bommieAnchors.length]
        : { x: 10, topY: -6, z: 8 }
    spawnHeroFish(
      'idol',
      i,
      anchor.x,
      anchor.z,
      -2.8 - (i % 6) * 1.45,
      3.8 + (i % 4) * 1.4,
      3.4 + ((i + 1) % 4) * 1.3,
      (i % 2 === 0 ? 1 : -1) * 0.28,
      1.15 + hashUnit('idol-s', i) * 0.38,
    )
  }
  // 12 条大体型蓝倒吊
  for (let i = 0; i < 12; i += 1) {
    const pt = pickDeepWaterPoint('htang', i * 19, islands, 7, 26, -4.0, -15.5) ?? {
      x: Math.cos(i) * 13,
      z: Math.sin(i) * 13,
      y: -11,
    }
    spawnHeroFish(
      'tang',
      i,
      pt.x,
      pt.z,
      -3.0 - (i % 5) * 1.6,
      4.5 + (i % 3) * 1.8,
      4.0 + ((i + 2) % 3) * 1.5,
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
      -4.5 - (i % 4) * 1.65,
      5.2 + (i % 3) * 1.6,
      4.6 + ((i + 1) % 3) * 1.5,
      (i % 2 === 0 ? 1 : -1) * 0.24,
      1.35 + hashUnit('parrot-s', i) * 0.35,
    )
  }

  // --- 7. 3 只南海巨型魔鬼鱼（蝠鲼 Manta Rays，翼展 ~3.4m，在深蓝光束中优雅展翼滑翔） ---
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
  for (let m = 0; m < 3; m += 1) {
    const mRoot = new THREE.Group()
    mRoot.scale.setScalar(1.05 + m * 0.16)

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

    const rx = 14 + m * 5.2
    const rz = 12 + m * 4.5
    const ang = m * 2.1 + 0.5
    const sx = Math.cos(ang) * rx
    const sz = Math.sin(ang) * rz
    const baseY = -4.8 - m * 2.35
    mRoot.position.set(sx, baseY, sz)
    wildlifeGroup.add(mRoot)

    mantaRays.push({
      root: mRoot,
      wingL,
      wingR,
      tail,
      homeX: m === 0 ? 3 : m === 1 ? -5 : 2,
      homeZ: m === 0 ? 4 : m === 1 ? -4 : -6,
      orbitRx: rx,
      orbitRz: rz,
      angle: ang,
      angularVel: (m % 2 === 0 ? 1 : -1) * (0.095 - m * 0.012),
      baseY,
      phase: m * 2.3,
      prevX: sx,
      prevZ: sz,
    })
  }

  // --- 8. 4 只优雅划水西沙绿海龟 ---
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
  for (let t = 0; t < 4; t += 1) {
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

    const rx = 10.5 + t * 3.8
    const rz = 9.5 + ((t + 1) % 3) * 3.4
    const ang = t * 1.6 + 0.3
    const sx = Math.cos(ang) * rx
    const sz = Math.sin(ang) * rz
    const baseY = -2.8 - t * 2.1
    tRoot.position.set(sx, baseY, sz)
    wildlifeGroup.add(tRoot)

    turtles.push({
      root: tRoot,
      flipperL,
      flipperR,
      homeX: t % 2 === 0 ? 3 : -4,
      homeZ: t < 2 ? 3 : -4,
      orbitRx: rx,
      orbitRz: rz,
      angle: ang,
      angularVel: (t % 2 === 0 ? 1 : -1) * (0.11 - t * 0.01),
      baseY,
      phase: t * 1.9,
      prevX: sx,
      prevZ: sz,
    })
  }

  // --- 9. 10 只深海半透明发光海月水母 ---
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
  for (let j = 0; j < 10; j += 1) {
    const pt = pickDeepWaterPoint('jelly', j * 41 + 9, islands, 9, 34, -7.5, -15.5) ?? {
      x: Math.cos(j * 0.65) * 16,
      z: Math.sin(j * 0.65) * 16,
      y: -13.2,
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

    const baseY = -6.2 - hashUnit('jy', j) * 5.2
    const jScale = 0.78 + hashUnit('jsc', j) * 0.55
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

  // --- 10. 18 道柔化边缘 GLSL 丁达尔深海圣光柱（从海面垂直斜射至 -14m 深海，零切割硬边！） ---
  const godRayGeo = trackGeo(new THREE.CylinderGeometry(1.15, 3.85, 16.5, 20, 1, true))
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
    mesh.position.set(Math.cos(ang) * dist, -8.1, Math.sin(ang) * dist)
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

  // --- 11. 140 颗圆形柔和光斑水下浮游生物（彻底告别方块噪点！） ---
  const planktonCount = 140
  const planktonBase = new Float32Array(planktonCount * 3)
  const planktonPos = new Float32Array(planktonCount * 3)
  for (let i = 0; i < planktonCount; i += 1) {
    planktonBase[i * 3] = (hashUnit('px2', i) - 0.5) * 34
    planktonBase[i * 3 + 1] = -0.5 - hashUnit('py2', i) * 12.8
    planktonBase[i * 3 + 2] = (hashUnit('pz2', i) - 0.5) * 34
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
  const escortCenter = new THREE.Vector3(0, -5.0, 0)
  let escortInitialized = false
  const dayRayColor = new THREE.Color('#9df7ff')
  const sunsetRayColor = new THREE.Color('#ffcb8e')
  const nightRayColor = new THREE.Color('#42e3ff')

  return {
    group: root,
    update(time, dt, { diverPos, underwaterBlend, mood }) {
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

      // 3. 伴游鱼群中心平滑跟随潜水员所在深水区（永不生硬瞬移）
      const targetEscortY = Math.min(-2.2, Math.max(-11.5, diverPos.y - 0.5))
      if (!escortInitialized) {
        escortCenter.set(diverPos.x, targetEscortY, diverPos.z)
        escortInitialized = true
      } else {
        const followRate = 1 - Math.exp(-Math.max(dt, 0.016) * 0.65)
        escortCenter.x += (diverPos.x - escortCenter.x) * followRate
        escortCenter.y += (targetEscortY - escortCenter.y) * followRate
        escortCenter.z += (diverPos.z - escortCenter.z) * followRate
      }

      // 4. 276 条 InstancedMesh 高密度鱼群更新（单次批量 Matrix 更新，零 GC）
      for (let b = 0; b < instancedBatches.length; b += 1) {
        const batch = instancedBatches[b]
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
          const nx = cx + cosA * f.orbitRx + f.offsetX
          const nz = cz + sinA * f.orbitRz + f.offsetZ
          const ny =
            cy +
            f.offsetY +
            Math.sin(time * f.bobFreq + f.phase) * f.bobAmp +
            Math.sin(a * 2.0 + f.phase) * f.verticalHelix

          // 解析切线方向确定鱼头朝向 + 轻微摆尾侧偏
          const vx = -sinA * f.orbitRx * f.angularVel
          const vz = cosA * f.orbitRz * f.angularVel
          const wiggle = Math.sin(time * 9.5 + f.phase) * 0.14
          const yaw = Math.atan2(vx, vz) + wiggle
          const pitch = -Math.cos(time * f.bobFreq + f.phase) * 0.12

          dummyPos.set(nx, Math.min(-0.85, Math.max(-13.2, ny)), nz)
          dummyEuler.set(pitch, yaw, wiggle * 0.35)
          dummyQuat.setFromEuler(dummyEuler)
          dummyScale.setScalar(f.scale)
          dummyMat.compose(dummyPos, dummyQuat, dummyScale)
          batch.mesh.setMatrixAt(i, dummyMat)
        }
        batch.mesh.instanceMatrix.needsUpdate = true
      }

      // 5. 48 条精细明星鱼（小丑鱼 / 神仙鱼 / 蓝倒吊 / 鹦嘴鱼）
      for (let i = 0; i < heroFish.length; i += 1) {
        const f = heroFish[i]
        f.angle += f.angularVel * dt
        const nx = f.homeX + Math.cos(f.angle) * f.orbitRx
        const nz = f.homeZ + Math.sin(f.angle) * f.orbitRz
        const floorY = sampleTerrainHeight(nx, nz, islands) + 0.55
        const targetY = f.baseY + Math.sin(time * f.bobFreq + f.phase) * f.bobAmp
        const ny = Math.max(floorY, Math.min(-0.85, targetY))

        const dx = nx - f.prevX
        const dz = nz - f.prevZ
        if (dx * dx + dz * dz > 1e-8) {
          f.root.rotation.y = Math.atan2(dx, dz)
        }
        f.root.position.set(nx, ny, nz)
        f.tail.rotation.y = Math.sin(time * f.tailFreq + f.phase) * 0.42
        f.prevX = nx
        f.prevZ = nz
      }

      // 6. 3 只南海巨型魔鬼鱼（蝠鲼）展翼滑翔
      for (let i = 0; i < mantaRays.length; i += 1) {
        const m = mantaRays[i]
        m.angle += m.angularVel * dt
        const nx = m.homeX + Math.cos(m.angle) * m.orbitRx
        const nz = m.homeZ + Math.sin(m.angle) * m.orbitRz
        const floorY = sampleTerrainHeight(nx, nz, islands) + 1.35
        const ny = Math.max(floorY, Math.min(-1.6, m.baseY + Math.sin(time * 0.55 + m.phase) * 0.95))

        const dx = nx - m.prevX
        const dz = nz - m.prevZ
        if (dx * dx + dz * dz > 1e-8) {
          m.root.rotation.y = Math.atan2(dx, dz)
        }
        const flap = Math.sin(time * 1.45 + m.phase)
        m.root.position.set(nx, ny, nz)
        m.root.rotation.z = (m.angularVel > 0 ? -0.14 : 0.14) + flap * 0.04
        m.root.rotation.x = Math.cos(time * 0.55 + m.phase) * 0.08
        m.wingL.rotation.z = flap * 0.34
        m.wingR.rotation.z = -flap * 0.34
        m.tail.rotation.y = Math.sin(time * 1.9 + m.phase) * 0.16
        m.prevX = nx
        m.prevZ = nz
      }

      // 7. 4 只绿海龟舒缓巡游
      for (let i = 0; i < turtles.length; i += 1) {
        const t = turtles[i]
        t.angle += t.angularVel * dt
        const nx = t.homeX + Math.cos(t.angle) * t.orbitRx
        const nz = t.homeZ + Math.sin(t.angle) * t.orbitRz
        const floorY = sampleTerrainHeight(nx, nz, islands) + 0.85
        const ny = Math.max(floorY, Math.min(-1.1, t.baseY + Math.sin(time * 0.65 + t.phase) * 0.65))

        const dx = nx - t.prevX
        const dz = nz - t.prevZ
        if (dx * dx + dz * dz > 1e-8) {
          t.root.rotation.y = Math.atan2(dx, dz)
        }
        t.root.position.set(nx, ny, nz)
        const stroke = Math.sin(time * 1.95 + t.phase)
        t.flipperL.rotation.z = stroke * 0.44
        t.flipperL.rotation.y = Math.cos(time * 1.95 + t.phase) * 0.28
        t.flipperR.rotation.z = -stroke * 0.44
        t.flipperR.rotation.y = -Math.cos(time * 1.95 + t.phase) * 0.28
        t.prevX = nx
        t.prevZ = nz
      }

      // 8. 10 只深海发光水母律动上浮
      for (let i = 0; i < jellyfishes.length; i += 1) {
        const j = jellyfishes[i]
        const pulse = Math.sin(time * j.pulseFreq + j.phase)
        j.root.position.set(
          j.baseX + Math.cos(time * 0.25 + j.phase) * j.driftR,
          j.baseY + Math.sin(time * 0.48 + j.phase) * 0.85,
          j.baseZ + Math.sin(time * 0.22 + j.phase) * j.driftR,
        )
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
        dx = (((dx + 17) % 34) + 34) % 34 - 17
        dz = (((dz + 17) % 34) + 34) % 34 - 17
        pArr[i * 3] = diverPos.x + dx
        pArr[i * 3 + 1] = by + Math.sin(time * 0.52 + i * 0.8) * 0.36
        pArr[i * 3 + 2] = diverPos.z + dz
      }
      planktonPosAttr.needsUpdate = true

      // 40 颗晶莹上升潜水气泡
      bubbleMat.opacity = 0.50 * underwaterBlend
      const bubbleSpan = 9.5
      for (let i = 0; i < bubbles.length; i += 1) {
        const b = bubbles[i]
        b.yOffset = (b.yOffset + (b.speed * dt) / bubbleSpan) % 1
        const by = Math.min(-0.22, diverPos.y - 2.6 + b.yOffset * bubbleSpan)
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
