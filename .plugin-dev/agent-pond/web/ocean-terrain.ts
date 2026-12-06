/**
 * 灵池环礁 3D 连续平滑地形高度场与水深驱动透明大洋着色器。
 *
 * 设计核心：
 * - TypeScript 纯函数 `sampleTerrainHeight` / `sampleCoastSignedDistance` 与 GLSL 着色器运行完全一致的解析高度公式，
 *   确保海岸双层浪花泡沫、浅海透底渐层、水下珊瑚礁与 3D 沙滩严丝合缝。
 * - 岛屿从深海海床 (y = -4.6) 经宽阔珊瑚礁浅滩 (-1.5 .. -0.1) 平滑越过海平面 (y = 0)，
 *   过渡到自然多瓣弧形金色沙滩 (0 .. 0.68) 与丰茂圆润草丘穹顶 (0.68 .. peakHeight)。
 * - 大洋着色器融合精确水深半透明渐层、双层旋转 Voronoi 水底焦散（仅浅/中海可见）、
 *   有机 FBM 海岸双层呼吸泡沫、Gerstner 柔和海浪（近岸自动衰减）、
 *   菲涅尔天空反射与克制日光碎闪、动态 3D 渔船 V 形尾迹，以及与 FogExp2 无缝融合的圆形海平面。
 */
import * as THREE from 'three'
import { WORLD_MOODS, type IslandPlacement, type WorldMood } from './atoll-layout'

export const MAX_SHADER_ISLANDS = 24
export const MAX_WAKE_SAMPLES = 16

const SEABED_DEPTH = -4.6
const TERRAIN_SEGMENTS = 220
const TERRAIN_INNER_SPAN = 65
const TERRAIN_OUTER_BOOST = 40 // 总覆盖范围 [-105, 105] (210x210m)，内部 [-65, 65] 高密度
const OCEAN_RADIUS = 230
const OCEAN_RADIAL_RINGS = 110
const OCEAN_ANGULAR_SEGMENTS = 160

export interface BoatWakeSample {
  x: number
  z: number
  age: number
  strength: number
}

export interface TerrainBuildResult {
  mesh: THREE.Mesh
  geometry: THREE.BufferGeometry
  material: THREE.MeshStandardMaterial
  updateIslands: (islands: readonly IslandPlacement[]) => void
  dispose: () => void
}

export interface OceanSystem {
  mesh: THREE.Mesh
  material: THREE.ShaderMaterial
  update: (params: {
    time: number
    mood: WorldMood
    sunDir: THREE.Vector3
    boatX: number
    boatZ: number
    boatHeading: number
    boatSpeed: number
    wakeTrail: readonly BoatWakeSample[]
  }) => void
  setIslands: (islands: readonly IslandPlacement[]) => void
  dispose: () => void
}

// ============================================================================
// 共享解析地形数学（纯 JS/TS，零 DOM 依赖，与 GLSL 着色器逐项完全等价）
// ============================================================================

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1)
  return t * t * (3 - 2 * t)
}

function smin(a: number, b: number, k: number): number {
  const h = clamp(0.5 + (0.5 * (b - a)) / k, 0, 1)
  return b * (1 - h) + a * h - k * h * (1 - h)
}

/** 保持零基准不变的平滑最大值，两座岛的浅滩相遇时自然融合成绿松石沙洲水道 */
function smaxElev(a: number, b: number, k: number): number {
  const ke = Math.min(k, Math.min(a, b) * 1.2)
  if (ke <= 1e-5) return Math.max(a, b)
  const h = clamp(0.5 + (0.5 * (b - a)) / ke, 0, 1)
  return a * (1 - h) + b * h + ke * h * (1 - h)
}

/** 单座岛屿的有机极坐标轮廓半径（自然海湾与半岛曲线，绝非正圆或正多边形） */
function evalIslandRadii(
  dx: number,
  dz: number,
  dist: number,
  radius: number,
  shoalRadius: number,
  seed: number,
): { effR: number; effShelf: number } {
  const angle = dist > 1e-4 ? Math.atan2(dz, dx) : 0
  const phi2 = seed * 6.2831853 + 0.7
  const phi3 = seed * 11.31 + 1.9
  const phi4 = seed * 17.13 + 3.1

  const lobe =
    0.095 * Math.cos(2 * angle + phi2) +
    0.068 * Math.sin(3 * angle + phi3) +
    0.028 * Math.cos(4 * angle + phi4)
  const effR = radius * (1 + lobe)

  const shelfBase = Math.max(shoalRadius - radius, 1.2)
  const shoalWarp =
    0.16 * Math.sin(2 * angle + phi2 + 0.8) +
    0.10 * Math.cos(3 * angle + phi3 - 0.5)
  const effShelf = shelfBase * (1 + shoalWarp)

  return { effR, effShelf }
}

/**
 * 采样连续 3D 环礁地形高度（水面为 y = 0）。
 * - 深海床：约 -4.6
 * - 浅海珊瑚礁台：-1.5 .. -0.05
 * - 湿/干金色沙滩：0.0 .. 0.68
 * - 池塘岛草丘穹顶：0.68 .. peakHeight (~1.55..1.90)
 * - 空沙洲 ('slot')：0.0 .. peakHeight (~0.68..0.84)
 */
export function sampleTerrainHeight(
  x: number,
  z: number,
  islands: readonly IslandPlacement[],
): number {
  let elev = 0

  for (let i = 0; i < islands.length; i += 1) {
    const isl = islands[i]
    const dx = x - isl.x
    const dz = z - isl.z
    const distSq = dx * dx + dz * dz

    const shelfBase = Math.max(isl.shoalRadius - isl.radius, 1.2)
    const maxInfluence = isl.radius * 1.22 + shelfBase * 3.05
    if (distSq >= maxInfluence * maxInfluence) continue

    const dist = Math.sqrt(distSq)
    const { effR, effShelf } = evalIslandRadii(
      dx,
      dz,
      dist,
      isl.radius,
      isl.shoalRadius,
      isl.seed,
    )

    const s = dist - effR
    let h: number
    if (s <= 0) {
      const t = clamp(-s / Math.max(effR, 0.25), 0, 1)
      const dome = 2 * t - t * t
      if (isl.kind === 'pond') {
        const crown = smoothstep(0.18, 0.92, t)
        h = isl.peakHeight * (0.42 * dome + 0.58 * crown)
      } else {
        const cayCrown = smoothstep(0.22, 0.95, t)
        h = isl.peakHeight * (0.66 * dome + 0.34 * cayCrown)
      }
    } else {
      const q = s / Math.max(effShelf, 0.5)
      const qa = clamp(q, 0, 1)
      // C1 平滑三次 Hermite 浅滩曲线: f(0)=0, f(1)=1, f'(0)=0.85, f'(1)=0
      const shelfCurve = qa * (0.85 + qa * (1.30 - 1.15 * qa))
      const shelf = -1.50 * shelfCurve
      const drop = -3.10 * smoothstep(0.70, 2.35, q)
      h = shelf + drop
    }

    const islandElev = Math.max(0, h - SEABED_DEPTH)
    elev = smaxElev(elev, islandElev, 0.45)
  }

  const deepMask = 1 - smoothstep(0, 1.2, elev)
  const seabedWave =
    (Math.sin(x * 0.065 + 0.4) * Math.cos(z * 0.058 - 0.7) * 0.18 +
      Math.sin((x + z) * 0.035) * 0.12) *
    deepMask

  return SEABED_DEPTH + elev + seabedWave
}

/**
 * 采样到最近岛屿有机海岸线的有向距离（单位：米）。
 * - 负值：陆地内部
 * - 0：精确海平面海岸线（与 sampleTerrainHeight === 0 毫米级对齐）
 * - 正值：海域离岸距离
 */
export function sampleCoastSignedDistance(
  x: number,
  z: number,
  islands: readonly IslandPlacement[],
): number {
  if (islands.length === 0) return 999

  let sd = 999
  for (let i = 0; i < islands.length; i += 1) {
    const isl = islands[i]
    const dx = x - isl.x
    const dz = z - isl.z
    const dist = Math.sqrt(dx * dx + dz * dz)
    const { effR } = evalIslandRadii(
      dx,
      dz,
      dist,
      isl.radius,
      isl.shoalRadius,
      isl.seed,
    )
    const d = dist - effR
    sd = i === 0 ? d : smin(sd, d, 1.4)
  }
  return sd
}

// ============================================================================
// 地形顶点色噪声与平滑连续 3D 地形网格构建 (buildAtollTerrain)
// ============================================================================

function hash21JS(px: number, pz: number): number {
  let x = (px * 123.34) % 1
  if (x < 0) x += 1
  let y = (pz * 456.21) % 1
  if (y < 0) y += 1
  const d = x * (x + 45.32) + y * (y + 45.32)
  x += d
  y += d
  const prod = x * y
  return prod - Math.floor(prod)
}

function valueNoise2D(px: number, pz: number): number {
  const ix = Math.floor(px)
  const iz = Math.floor(pz)
  const fx = px - ix
  const fz = pz - iz
  const ux = fx * fx * (3 - 2 * fx)
  const uz = fz * fz * (3 - 2 * fz)
  const a = hash21JS(ix, iz)
  const b = hash21JS(ix + 1, iz)
  const c = hash21JS(ix, iz + 1)
  const d = hash21JS(ix + 1, iz + 1)
  return (a * (1 - ux) + b * ux) * (1 - uz) + (c * (1 - ux) + d * ux) * uz
}

function fbm2D(px: number, pz: number): number {
  let v = 0
  let amp = 0.5
  let x = px
  let z = pz
  for (let i = 0; i < 3; i += 1) {
    v += amp * valueNoise2D(x, z)
    const nx = (0.8 * x + 0.6 * z) * 2.02
    const nz = (-0.6 * x + 0.8 * z) * 2.02
    x = nx
    z = nz
    amp *= 0.5
  }
  return v
}

/** 计算位置 (x, z) 属于 'pond' 岛而非 'slot' 沙洲的平滑权重 [0, 1] */
function samplePondCrownWeight(x: number, z: number, islands: readonly IslandPlacement[]): number {
  let pondWeight = 0
  let slotWeight = 0
  for (let i = 0; i < islands.length; i += 1) {
    const isl = islands[i]
    const dx = x - isl.x
    const dz = z - isl.z
    const limit = isl.radius * 1.45
    const distSq = dx * dx + dz * dz
    if (distSq >= limit * limit) continue
    const w = 1 - Math.sqrt(distSq) / limit
    const w2 = w * w
    if (isl.kind === 'pond') {
      if (w2 > pondWeight) pondWeight = w2
    } else if (w2 > slotWeight) {
      slotWeight = w2
    }
  }
  const sum = pondWeight + slotWeight
  if (sum <= 1e-4) return 0
  return pondWeight / sum
}

/** 非均匀平滑网格坐标：在 [-65, 65] 群岛核心区保持高顶点密度，外围平滑延展至 [-105, 105] */
function warpTerrainCoord(u: number): number {
  return TERRAIN_INNER_SPAN * u + TERRAIN_OUTER_BOOST * u * u * u
}

export function buildAtollTerrain(
  islands: readonly IslandPlacement[],
  sandDetailNormal?: THREE.CanvasTexture | null,
): TerrainBuildResult {
  const segs = TERRAIN_SEGMENTS
  const stride = segs + 1
  const vertexCount = stride * stride

  const positions = new Float32Array(vertexCount * 3)
  const uvs = new Float32Array(vertexCount * 2)
  const colors = new Float32Array(vertexCount * 3)
  const indices = new Uint32Array(segs * segs * 6)

  for (let iz = 0; iz <= segs; iz += 1) {
    const vz = (iz / segs) * 2 - 1
    const wz = warpTerrainCoord(vz)
    for (let ix = 0; ix <= segs; ix += 1) {
      const vx = (ix / segs) * 2 - 1
      const wx = warpTerrainCoord(vx)
      const idx = iz * stride + ix

      positions[idx * 3] = wx
      positions[idx * 3 + 1] = SEABED_DEPTH
      positions[idx * 3 + 2] = wz

      // 线性世界空间 UV（避免网格边缘缩放造成沙粒法线贴图拉伸）
      uvs[idx * 2] = (wx + 80) / 160
      uvs[idx * 2 + 1] = (wz + 80) / 160
    }
  }

  let ptr = 0
  for (let iz = 0; iz < segs; iz += 1) {
    for (let ix = 0; ix < segs; ix += 1) {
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

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  geometry.setIndex(new THREE.BufferAttribute(indices, 1))

  // 地形高程调色板（THREE.Color 自动 sRGB -> Linear，温润金沙与浓绿草丘，避免强光发白）
  const colDeepSeabed = new THREE.Color('#0a4866')
  const colReefSlope = new THREE.Color('#348f94')
  const colShallowMint = new THREE.Color('#9ed0b4')
  const colShallowSand = new THREE.Color('#b8d7a8')
  const colWetSand = new THREE.Color('#b58449')
  const colDrySand = new THREE.Color('#e4be7e')
  const colCayDune = new THREE.Color('#b9c07c')
  const colGrassLight = new THREE.Color('#5ab250')
  const colGrassLush = new THREE.Color('#388c3e')
  const colGrassWarm = new THREE.Color('#6ec052')
  const tmpColor = new THREE.Color()
  const tmpGrass = new THREE.Color()

  const applyIslands = (nextIslands: readonly IslandPlacement[]) => {
    const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute
    const colAttr = geometry.getAttribute('color') as THREE.BufferAttribute
    const posArr = posAttr.array as Float32Array
    const colArr = colAttr.array as Float32Array

    for (let i = 0; i < vertexCount; i += 1) {
      const wx = posArr[i * 3]
      const wz = posArr[i * 3 + 2]
      const y = sampleTerrainHeight(wx, wz, nextIslands)
      posArr[i * 3 + 1] = y

      const nLarge = fbm2D(wx * 0.16 + 4.3, wz * 0.16 - 2.1)
      const nFine = valueNoise2D(wx * 0.68 - 7.2, wz * 0.68 + 5.9)
      const noiseOffset = (nLarge - 0.5) * 0.14 + (nFine - 0.5) * 0.05

      // 1. 海底 -> 礁坡 -> 透亮浅海沙台
      if (y < -1.45) {
        const tReef = smoothstep(-3.0, -1.9, y + noiseOffset)
        const tShelf = smoothstep(-2.1, -1.42, y + noiseOffset * 0.6)
        tmpColor.copy(colDeepSeabed).lerp(colReefSlope, tReef).lerp(colShallowMint, tShelf)
      } else if (y < -0.08) {
        const tSand = smoothstep(-1.45, -0.14, y + noiseOffset * 0.8)
        tmpColor.copy(colShallowMint).lerp(colShallowSand, tSand)
      } else if (y < 0.24) {
        // 潮湿海岸线深金琥珀沙（与细密白色海蕾丝浪花形成温暖清晰对比）
        const tWet = smoothstep(-0.10, 0.02, y)
        const tDryStart = smoothstep(0.08, 0.24, y + noiseOffset * 0.35)
        tmpColor.copy(colShallowSand).lerp(colWetSand, tWet).lerp(colDrySand, tDryStart)
      } else {
        // 阳光暖金色沙滩
        tmpColor.copy(colDrySand)
        // 细微风吹沙纹暖色层次
        tmpColor.offsetHSL(0, (nFine - 0.5) * 0.03, (nLarge - 0.5) * 0.03)
      }

      // 2. 草丘穹顶（仅 'pond' 池塘岛；'slot' 空沙洲保持暖沙洲，仅顶梢点缀一抹淡沙丘草）
      if (y > 0.54) {
        const pondW = samplePondCrownWeight(wx, wz, nextIslands)
        if (pondW > 0.05) {
          const grassBlend = smoothstep(0.58, 0.78, y + (nLarge - 0.5) * 0.14) * pondW
          const crownDepth = smoothstep(0.74, 1.58, y)
          tmpGrass.copy(colGrassLight).lerp(colGrassLush, crownDepth)
          tmpGrass.lerp(colGrassWarm, smoothstep(0.54, 0.82, nLarge) * 0.38)
          tmpColor.lerp(tmpGrass, grassBlend)
        } else {
          // 空沙洲顶部的微弱沙丘草质感
          const duneBlend = smoothstep(0.66, 0.86, y + (nLarge - 0.5) * 0.08) * 0.28
          tmpColor.lerp(colCayDune, duneBlend)
        }
      }

      colArr[i * 3] = tmpColor.r
      colArr[i * 3 + 1] = tmpColor.g
      colArr[i * 3 + 2] = tmpColor.b
    }

    posAttr.needsUpdate = true
    colAttr.needsUpdate = true
    geometry.computeVertexNormals()
    geometry.computeBoundingSphere()
  }

  let clonedNormal: THREE.CanvasTexture | null = null
  if (sandDetailNormal) {
    clonedNormal = sandDetailNormal.clone()
    clonedNormal.wrapS = THREE.RepeatWrapping
    clonedNormal.wrapT = THREE.RepeatWrapping
    clonedNormal.repeat.set(36, 36)
    clonedNormal.needsUpdate = true
  }

  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.9,
    metalness: 0.02,
    envMapIntensity: 0.32,
    normalMap: clonedNormal,
    normalScale: new THREE.Vector2(0.32, 0.32),
  })

  applyIslands(islands)

  const mesh = new THREE.Mesh(geometry, material)
  mesh.name = 'atoll-terrain'
  mesh.receiveShadow = true
  mesh.castShadow = false

  return {
    mesh,
    geometry,
    material,
    updateIslands: applyIslands,
    dispose: () => {
      geometry.dispose()
      material.dispose()
      if (clonedNormal) clonedNormal.dispose()
    },
  }
}

// ============================================================================
// 水深驱动 3D 透明热带大洋着色器系统 (createOceanSystem)
// ============================================================================

/** 构建高密度自适应极坐标圆形海面几何体：群岛区细密平滑、外缘大圆半径 230m 无方角 */
function createAdaptiveOceanDiscGeometry(): THREE.BufferGeometry {
  const rings = OCEAN_RADIAL_RINGS
  const segs = OCEAN_ANGULAR_SEGMENTS
  const vertexCount = 1 + rings * segs
  const positions = new Float32Array(vertexCount * 3)
  const uvs = new Float32Array(vertexCount * 2)

  // 中心点 (0, 0, 0)
  positions[0] = 0
  positions[1] = 0
  positions[2] = 0
  uvs[0] = 0.5
  uvs[1] = 0.5

  let vPtr = 1
  for (let ir = 1; ir <= rings; ir += 1) {
    const t = ir / rings
    // 在群岛核心区 (r < 95) 保持高径向密度，外围平滑舒展至 OCEAN_RADIUS = 230
    const r = OCEAN_RADIUS * (0.36 * t + 0.64 * t * t * t)
    for (let ia = 0; ia < segs; ia += 1) {
      const theta = (ia / segs) * Math.PI * 2
      const x = Math.cos(theta) * r
      const z = Math.sin(theta) * r
      positions[vPtr * 3] = x
      positions[vPtr * 3 + 1] = 0
      positions[vPtr * 3 + 2] = z
      uvs[vPtr * 2] = 0.5 + x / (OCEAN_RADIUS * 2)
      uvs[vPtr * 2 + 1] = 0.5 + z / (OCEAN_RADIUS * 2)
      vPtr += 1
    }
  }

  // 中心扇面 + 外圈四边格
  const triCount = segs + (rings - 1) * segs * 2
  const indices = new Uint32Array(triCount * 3)
  let iPtr = 0

  for (let ia = 0; ia < segs; ia += 1) {
    const nextA = (ia + 1) % segs
    indices[iPtr++] = 0
    indices[iPtr++] = 1 + nextA
    indices[iPtr++] = 1 + ia
  }

  for (let ir = 0; ir < rings - 1; ir += 1) {
    const ringStart = 1 + ir * segs
    const nextRingStart = 1 + (ir + 1) * segs
    for (let ia = 0; ia < segs; ia += 1) {
      const nextA = (ia + 1) % segs
      const a = ringStart + ia
      const b = ringStart + nextA
      const c = nextRingStart + ia
      const d = nextRingStart + nextA
      indices[iPtr++] = a
      indices[iPtr++] = b
      indices[iPtr++] = c
      indices[iPtr++] = b
      indices[iPtr++] = d
      indices[iPtr++] = c
    }
  }

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  geometry.setIndex(new THREE.BufferAttribute(indices, 1))
  geometry.computeVertexNormals()
  geometry.computeBoundingSphere()
  return geometry
}

/** 共享 GLSL 地形高度函数（与 TS sampleTerrainHeight 数学完全一致） */
const SHARED_GLSL_TERRAIN = /* glsl */ `
const float SEABED_DEPTH = -4.6;

float smaxElev(float a, float b, float k) {
  float ke = min(k, min(a, b) * 1.2);
  if (ke <= 1e-5) return max(a, b);
  float h = clamp(0.5 + 0.5 * (b - a) / ke, 0.0, 1.0);
  return mix(a, b, h) + ke * h * (1.0 - h);
}

float sampleTerrainHeightGLSL(vec2 xz) {
  float elev = 0.0;
  for (int i = 0; i < ${MAX_SHADER_ISLANDS}; i++) {
    if (i >= uIslandCount) break;
    vec4 pr = uIslandPosRad[i];
    vec4 meta = uIslandMeta[i];
    vec2 dvec = xz - pr.xy;
    float distSq = dot(dvec, dvec);

    float shelfBase = max(pr.w - pr.z, 1.2);
    float maxInf = pr.z * 1.22 + shelfBase * 3.05;
    if (distSq >= maxInf * maxInf) continue;

    float dist = sqrt(distSq);
    float angle = (dist > 1e-4) ? atan(dvec.y, dvec.x) : 0.0;
    float seed = meta.y;
    float phi2 = seed * 6.2831853 + 0.7;
    float phi3 = seed * 11.31 + 1.9;
    float phi4 = seed * 17.13 + 3.1;

    float lobe =
      0.095 * cos(2.0 * angle + phi2) +
      0.068 * sin(3.0 * angle + phi3) +
      0.028 * cos(4.0 * angle + phi4);
    float effR = pr.z * (1.0 + lobe);

    float shoalWarp =
      0.16 * sin(2.0 * angle + phi2 + 0.8) +
      0.10 * cos(3.0 * angle + phi3 - 0.5);
    float effShelf = shelfBase * (1.0 + shoalWarp);

    float s = dist - effR;
    float h;
    if (s <= 0.0) {
      float t = clamp(-s / max(effR, 0.25), 0.0, 1.0);
      float dome = 2.0 * t - t * t;
      if (meta.z < 0.5) {
        float crown = smoothstep(0.18, 0.92, t);
        h = meta.x * (0.42 * dome + 0.58 * crown);
      } else {
        float cayCrown = smoothstep(0.22, 0.95, t);
        h = meta.x * (0.66 * dome + 0.34 * cayCrown);
      }
    } else {
      float q = s / max(effShelf, 0.5);
      float qa = clamp(q, 0.0, 1.0);
      float shelfCurve = qa * (0.85 + qa * (1.30 - 1.15 * qa));
      float shelf = -1.50 * shelfCurve;
      float drop = -3.10 * smoothstep(0.70, 2.35, q);
      h = shelf + drop;
    }

    float islandElev = max(0.0, h - SEABED_DEPTH);
    elev = smaxElev(elev, islandElev, 0.45);
  }

  float deepMask = 1.0 - smoothstep(0.0, 1.2, elev);
  float seabedWave = (
    sin(xz.x * 0.065 + 0.4) * cos(xz.y * 0.058 - 0.7) * 0.18 +
    sin((xz.x + xz.y) * 0.035) * 0.12
  ) * deepMask;

  return SEABED_DEPTH + elev + seabedWave;
}
`

const OCEAN_VERTEX_SHADER = /* glsl */ `
uniform float uTime;
uniform int uIslandCount;
uniform vec4 uIslandPosRad[${MAX_SHADER_ISLANDS}];
uniform vec4 uIslandMeta[${MAX_SHADER_ISLANDS}];

varying vec3 vWorldPos;
varying vec3 vWaveNormal;
varying float vWaveCrest;

${SHARED_GLSL_TERRAIN}

void addGerstnerWave(
  vec2 pos,
  vec2 dir,
  float steepness,
  float wavelength,
  float speed,
  float damp,
  inout vec3 disp,
  inout vec3 tangent,
  inout vec3 binormal
) {
  float k = 6.2831853 / wavelength;
  float phase = k * dot(dir, pos) - speed * uTime;
  float a = (steepness / k) * damp;
  float cosP = cos(phase);
  float sinP = sin(phase);

  disp.x += dir.x * (a * cosP);
  disp.y += a * sinP;
  disp.z += dir.y * (a * cosP);

  float wa = k * a;
  tangent += vec3(
    -dir.x * dir.x * wa * sinP,
    dir.x * wa * cosP,
    -dir.x * dir.y * wa * sinP
  );
  binormal += vec3(
    -dir.x * dir.y * wa * sinP,
    dir.y * wa * cosP,
    -dir.y * dir.y * wa * sinP
  );
}

void main() {
  vec4 worldInit = modelMatrix * vec4(position, 1.0);
  vec2 xz = worldInit.xz;

  // 在近岸浅滩处平滑衰减 3D 顶点波浪，防止水面与沙滩异常穿插
  float terrainH = sampleTerrainHeightGLSL(xz);
  float depth = max(0.0, -terrainH);
  float shoreDamp = smoothstep(0.16, 2.35, depth);
  // 远海地平线处柔和收敛，保持天际线宁静顺滑
  float farDamp = 1.0 - smoothstep(135.0, 225.0, length(xz));
  float damp = shoreDamp * (0.25 + 0.75 * farDamp);

  vec3 disp = vec3(0.0);
  vec3 tangent = vec3(1.0, 0.0, 0.0);
  vec3 binormal = vec3(0.0, 0.0, 1.0);

  addGerstnerWave(xz, normalize(vec2(0.84, 0.54)), 0.042, 16.5, 1.08, damp, disp, tangent, binormal);
  addGerstnerWave(xz, normalize(vec2(-0.46, 0.89)), 0.032, 10.8, 1.32, damp, disp, tangent, binormal);
  addGerstnerWave(xz, normalize(vec2(0.28, -0.96)), 0.020, 6.9, 1.62, damp, disp, tangent, binormal);

  vec3 displacedWorld = worldInit.xyz + disp;
  vWorldPos = displacedWorld;
  vWaveNormal = normalize(cross(binormal, tangent));
  vWaveCrest = clamp(disp.y * 5.2 + 0.5, 0.0, 1.0);

  gl_Position = projectionMatrix * viewMatrix * vec4(displacedWorld, 1.0);
}
`

const OCEAN_FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform float uMoodIndex;
uniform float uFogDensity;
uniform vec3 uWaterShallow;
uniform vec3 uWaterMid;
uniform vec3 uWaterDeep;
uniform vec3 uFoamColor;
uniform vec3 uCausticColor;
uniform vec3 uSkyHorizon;
uniform vec3 uSkyZenith;
uniform vec3 uSunColor;
uniform vec3 uSunDir;
uniform int uIslandCount;
uniform vec4 uIslandPosRad[${MAX_SHADER_ISLANDS}];
uniform vec4 uIslandMeta[${MAX_SHADER_ISLANDS}];
uniform vec4 uBoat; // (boatX, boatZ, sinHeading, cosHeading)
uniform float uBoatSpeed;
uniform int uWakeCount;
uniform vec4 uWake[${MAX_WAKE_SAMPLES}]; // (x, z, age, strength)

varying vec3 vWorldPos;
varying vec3 vWaveNormal;
varying float vWaveCrest;

${SHARED_GLSL_TERRAIN}

vec2 hash22(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(p) * 43758.5453123);
}

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 3; i++) {
    v += a * valueNoise(p);
    p = rot * p * 2.03;
    a *= 0.5;
  }
  return v;
}

// 细胞 Voronoi 边缘网纹焦散（双层旋转叠加，彻底杜绝规则波点）
float voronoiCaustic(vec2 x, float time) {
  vec2 n = floor(x);
  vec2 f = fract(x);
  float md1 = 8.0;
  float md2 = 8.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 o = hash22(n + g);
      o = 0.5 + 0.41 * sin(time * 0.92 + 6.2831853 * o);
      vec2 r = g + o - f;
      float d = dot(r, r);
      if (d < md1) {
        md2 = md1;
        md1 = d;
      } else if (d < md2) {
        md2 = d;
      }
    }
  }
  float edge = sqrt(md2) - sqrt(md1);
  return smoothstep(0.17, 0.0, edge);
}

// 丝滑连续海面涟漪法线扰动（无高频噪点闪烁）
vec2 rippleSlope(vec2 xz, float time) {
  float e = 0.18;
  vec2 p1 = xz * 0.42 + vec2(time * 0.24, -time * 0.16);
  vec2 p2 = mat2(0.76, -0.65, 0.65, 0.76) * xz * 0.78 + vec2(-time * 0.19, time * 0.27);
  float h0 = valueNoise(p1) * 0.62 + valueNoise(p2) * 0.38;
  float hx = valueNoise(p1 + vec2(e, 0.0)) * 0.62 + valueNoise(p2 + vec2(e * 0.76, e * 0.65)) * 0.38;
  float hz = valueNoise(p1 + vec2(0.0, e)) * 0.62 + valueNoise(p2 + vec2(-e * 0.65, e * 0.76)) * 0.38;
  return vec2(hx - h0, hz - h0) / e;
}

void main() {
  vec2 xz = vWorldPos.xz;
  float radialDist = length(xz);

  // 1. 精确解析水深（与 3D 地形网格毫秒/毫米级完全同步）
  float terrainH = sampleTerrainHeightGLSL(xz);
  float depth = -terrainH;

  // 陆地内部极轻微提前丢弃，保留岸边柔软羽化过渡
  if (depth < -0.04) discard;
  float safeDepth = max(depth, 0.0);

  // 2. Nowsome 风格三段透亮水深色彩渐层
  float tMid = smoothstep(0.32, 1.85, safeDepth);
  float tDeep = smoothstep(1.65, 4.10, safeDepth);
  vec3 waterCol = mix(uWaterShallow, uWaterMid, tMid);
  waterCol = mix(waterCol, uWaterDeep, tDeep);

  // 深海柔和洋流明暗波纹 + 缓慢漂移柔云投影，消除大面积死板纯色
  float swellTint = fbm(xz * 0.055 + vec2(uTime * 0.025, -uTime * 0.018));
  waterCol *= mix(0.91, 1.09, swellTint) * (0.96 + 0.08 * vWaveCrest);

  float cloudFbm = fbm(xz * 0.024 + vec2(uTime * 0.016, uTime * 0.009));
  float cloudShadow = smoothstep(0.56, 0.84, cloudFbm);
  waterCol *= 1.0 - cloudShadow * (uMoodIndex > 1.5 ? 0.06 : 0.11);

  // 3. 强流体域扭曲的双层旋转 Voronoi 水底日光焦散（柔波光丝，仅浅/中海 depth < 2.8 可见）
  float causticMask = smoothstep(0.08, 0.42, safeDepth) * (1.0 - smoothstep(1.55, 2.80, safeDepth));
  if (causticMask > 0.004) {
    vec2 warp = vec2(
      fbm(xz * 0.34 + vec2(uTime * 0.09, -uTime * 0.06)),
      fbm(xz * 0.34 + vec2(-uTime * 0.07, uTime * 0.10) + 5.7)
    ) - 0.5;
    vec2 uvA = (xz + warp * 1.55) * 0.92 + vec2(uTime * 0.11, uTime * 0.07);
    mat2 rot37 = mat2(0.7986, -0.6018, 0.6018, 0.7986);
    vec2 uvB = rot37 * ((xz - warp * 1.35) * 1.38) + vec2(-uTime * 0.09, uTime * 0.12);
    float c1 = pow(max(voronoiCaustic(uvA, uTime), 0.0), 2.3);
    float c2 = pow(max(voronoiCaustic(uvB, uTime * 1.14 + 2.3), 0.0), 2.3);
    float caustic = clamp(c1 * 0.62 + c2 * 0.50, 0.0, 1.0) * causticMask;
    float causticStrength = (uMoodIndex > 1.5) ? 0.26 : 0.15;
    waterCol = mix(waterCol, uCausticColor, caustic * causticStrength);
  }

  // 4. 表面法线 + 菲涅尔天空反射 + 克制清脆的日光波光碎闪
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uSunDir);
  float farNormalAtten = 1.0 - smoothstep(85.0, 195.0, radialDist);
  vec2 rSlope = rippleSlope(xz, uTime) * (0.16 * farNormalAtten * smoothstep(0.05, 0.9, safeDepth));
  vec3 N = normalize(vWaveNormal + vec3(-rSlope.x, 0.0, -rSlope.y));

  float NdotV = clamp(dot(N, V), 0.0, 1.0);
  float fresnel = 0.04 + 0.96 * pow(max(1.0 - NdotV, 0.0), 4.2);
  vec3 R = reflect(-V, N);
  vec3 skyReflect = mix(uSkyHorizon, uSkyZenith, smoothstep(0.02, 0.52, max(R.y, 0.0)));
  // 浅水保持清透见底，中深海与掠射角显现柔和天空倒影
  float reflectStrength = fresnel * mix(0.24, 0.62, smoothstep(0.25, 2.2, safeDepth));
  waterCol = mix(waterCol, skyReflect, reflectStrength);

  // 柔和太阳光路 + 清澈水波高光（基于平滑波面法线，绝不闪烁成噪点）
  vec3 H = normalize(L + V);
  float NdotH = max(dot(N, H), 0.0);
  float broadGlint = pow(NdotH, 46.0) * 0.24;
  float crispSparkle = smoothstep(0.935, 0.992, pow(NdotH, 18.0)) * 0.48 * farNormalAtten;
  float sunVis = smoothstep(0.02, 0.16, L.y);
  waterCol += uSunColor * (broadGlint + crispSparkle) * sunVis * smoothstep(0.05, 0.35, safeDepth);

  // 5. 紧贴 3D 弧形湿沙滩呼吸涌动的轻柔有机双层海蕾丝泡沫（无生硬青边圈）
  float foamNoise = fbm(xz * 0.78 + vec2(uTime * 0.13, -uTime * 0.10));
  float foamLace = fbm(xz * 2.15 - vec2(uTime * 0.20, uTime * 0.15));
  float laceMask = smoothstep(0.36, 0.72, foamNoise * 0.52 + foamLace * 0.48);
  float warpedDepth = safeDepth + (foamNoise - 0.5) * 0.42 + (foamLace - 0.5) * 0.12;

  // 内层亲吻湿金沙的细腻海蕾丝白沫 (depth 0.01 .. 0.15)
  float shorePulse = 0.065 + 0.030 * sin(uTime * 1.75 + foamNoise * 5.2);
  float innerRibbon = smoothstep(0.004, 0.024, safeDepth)
    * (1.0 - smoothstep(0.045, 0.145, abs(warpedDepth - shorePulse)))
    * (0.36 + 0.64 * laceMask);

  // 外层轻柔退涌的薄雾浪花带 (warpedDepth 0.20 .. 0.42)
  float wavePhase = sin(warpedDepth * 15.0 - uTime * 1.95 + foamNoise * 4.2);
  float outerRibbon = smoothstep(0.56, 0.94, wavePhase)
    * smoothstep(0.14, 0.24, warpedDepth)
    * (1.0 - smoothstep(0.34, 0.50, warpedDepth))
    * laceMask;

  float coastFoam = clamp(innerRibbon * 0.88 + outerRibbon * 0.66, 0.0, 0.92);

  // 6. 丝滑连续的 3D 小渔船 V 形浪花尾迹与船首破浪涟漪（无离散圆环肋条）
  float wakeFoam = 0.0;
  for (int i = 0; i < ${MAX_WAKE_SAMPLES}; i++) {
    if (i >= uWakeCount) break;
    vec4 wp = uWake[i];
    float age01 = clamp(wp.z, 0.0, 1.0);
    float strength = clamp(wp.w, 0.0, 1.5);
    float fade = (1.0 - age01) * (1.0 - age01) * strength;
    if (fade <= 0.005) continue;

    float d = length(xz - wp.xy);
    float plumeR = 0.48 + age01 * 1.35;
    float plumeNorm = d / plumeR;
    float plume = exp(-(plumeNorm * plumeNorm) * 1.65) * 0.42;
    float ringR = 0.32 + age01 * 1.65;
    float ringW = 0.34 + age01 * 0.48;
    float ringDelta = (d - ringR) / ringW;
    float ring = exp(-(ringDelta * ringDelta)) * 0.36;
    wakeFoam += (ring + plume) * fade;
  }

  // 船身局部 V 形破浪与怠速柔波
  vec2 toBoat = xz - uBoat.xy;
  vec2 fwd = vec2(uBoat.z, uBoat.w);
  vec2 right = vec2(uBoat.w, -uBoat.z);
  float along = dot(toBoat, fwd);
  float side = abs(dot(toBoat, right));
  float boatDist = length(toBoat);

  // 船尾展开的 V 形双翼浪花（随航速增强）
  float speedFactor = clamp(uBoatSpeed * 0.28, 0.0, 1.0);
  float behind = clamp(-along + 0.65, 0.0, 6.2);
  float vArmDist = abs(side - (0.32 + behind * 0.34));
  float vArmNorm = vArmDist / (0.22 + behind * 0.11);
  float vWake = exp(-(vArmNorm * vArmNorm))
    * smoothstep(0.0, 0.55, -along + 0.55)
    * (1.0 - smoothstep(2.4, 5.8, behind))
    * speedFactor * 0.68;

  // 船周呼吸涟漪（停泊时也温柔泛起水环）
  float idleRingR = 0.78 + sin(uTime * 2.8) * 0.06;
  float boatRingNorm = (boatDist - idleRingR) / 0.20;
  float boatRipple = exp(-(boatRingNorm * boatRingNorm)) * (0.24 + 0.22 * speedFactor);

  float wakeMask = clamp(wakeFoam + vWake + boatRipple, 0.0, 0.88)
    * smoothstep(0.04, 0.18, safeDepth)
    * (0.68 + 0.32 * foamLace);

  float totalFoam = clamp(coastFoam + wakeMask, 0.0, 0.94);
  waterCol = mix(waterCol, uFoamColor, totalFoam);

  // 7. 玻璃般清透浅滩透明度曲线：岸边零青圈渐入 -> 珊瑚礁台 0.26 清透见底 -> 中深海 0.86..0.97
  float alphaEdge = smoothstep(0.005, 0.18, safeDepth) * 0.07;
  float alphaShelf = smoothstep(0.14, 0.85, safeDepth) * 0.19;
  float alphaMid = smoothstep(0.82, 2.55, safeDepth) * 0.60;
  float alphaDeep = smoothstep(2.50, 4.40, safeDepth) * 0.11;
  float baseAlpha = clamp(alphaEdge + alphaShelf + alphaMid + alphaDeep, 0.0, 0.97);
  // 泡沫区域实度提升，令细腻白浪自然浮于湿润金沙之上
  float waterAlpha = clamp(max(baseAlpha, totalFoam * 0.90 * smoothstep(0.004, 0.024, safeDepth)), 0.0, 0.98);

  // 8. 与 Three.js FogExp2 严密对齐的指数距离雾 + 远海地平线无缝隐入天空
  float distToCam = length(cameraPosition - vWorldPos);
  float fogArg = uFogDensity * distToCam;
  float fogFactor = 1.0 - exp(-fogArg * fogArg);
  float horizonBlend = smoothstep(175.0, 226.0, radialDist);
  float totalFog = clamp(max(fogFactor, horizonBlend), 0.0, 1.0);

  vec3 finalCol = mix(waterCol, uSkyHorizon, totalFog);
  float finalAlpha = mix(waterAlpha, 1.0, smoothstep(0.32, 0.88, totalFog));

  gl_FragColor = vec4(finalCol, finalAlpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`

function moodToIndex(mood: WorldMood): number {
  if (mood === 'sunset') return 1
  if (mood === 'night') return 2
  return 0
}

export function createOceanSystem(
  islands: readonly IslandPlacement[],
  initialMood: WorldMood,
): OceanSystem {
  const geometry = createAdaptiveOceanDiscGeometry()
  const spec = WORLD_MOODS[initialMood]

  const islandPosRad: THREE.Vector4[] = []
  const islandMeta: THREE.Vector4[] = []
  for (let i = 0; i < MAX_SHADER_ISLANDS; i += 1) {
    islandPosRad.push(new THREE.Vector4(0, 0, 1, 2))
    islandMeta.push(new THREE.Vector4(1, 0, 0, 0))
  }

  const wakeUniforms: THREE.Vector4[] = []
  for (let i = 0; i < MAX_WAKE_SAMPLES; i += 1) {
    wakeUniforms.push(new THREE.Vector4(0, 0, 1, 0))
  }

  const initialSunDir = new THREE.Vector3(...spec.sunDir).normalize()

  const uniforms = {
    uTime: { value: 0 },
    uMoodIndex: { value: moodToIndex(initialMood) },
    uFogDensity: { value: spec.fogDensity },
    uWaterShallow: { value: new THREE.Color(spec.waterShallow) },
    uWaterMid: { value: new THREE.Color(spec.waterMid) },
    uWaterDeep: { value: new THREE.Color(spec.waterDeep) },
    uFoamColor: { value: new THREE.Color(spec.foamColor) },
    uCausticColor: { value: new THREE.Color(spec.causticColor) },
    uSkyHorizon: { value: new THREE.Color(spec.skyHorizon) },
    uSkyZenith: { value: new THREE.Color(spec.skyZenith) },
    uSunColor: { value: new THREE.Color(spec.sunColor) },
    uSunDir: { value: initialSunDir },
    uIslandCount: { value: 0 },
    uIslandPosRad: { value: islandPosRad },
    uIslandMeta: { value: islandMeta },
    uBoat: { value: new THREE.Vector4(0, 0, 0, 1) },
    uBoatSpeed: { value: 0 },
    uWakeCount: { value: 0 },
    uWake: { value: wakeUniforms },
  }

  const setIslands = (nextIslands: readonly IslandPlacement[]) => {
    const count = Math.min(nextIslands.length, MAX_SHADER_ISLANDS)
    uniforms.uIslandCount.value = count
    for (let i = 0; i < count; i += 1) {
      const isl = nextIslands[i]
      islandPosRad[i].set(isl.x, isl.z, isl.radius, isl.shoalRadius)
      islandMeta[i].set(isl.peakHeight, isl.seed, isl.kind === 'pond' ? 0 : 1, 0)
    }
  }

  setIslands(islands)

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: OCEAN_VERTEX_SHADER,
    fragmentShader: OCEAN_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.FrontSide,
  })

  const mesh = new THREE.Mesh(geometry, material)
  mesh.name = 'atoll-ocean'
  mesh.position.y = 0
  mesh.renderOrder = 2
  mesh.frustumCulled = false

  // 缓存目标主题色用于帧间平滑过渡
  const targetShallow = new THREE.Color(spec.waterShallow)
  const targetMid = new THREE.Color(spec.waterMid)
  const targetDeep = new THREE.Color(spec.waterDeep)
  const targetFoam = new THREE.Color(spec.foamColor)
  const targetCaustic = new THREE.Color(spec.causticColor)
  const targetHorizon = new THREE.Color(spec.skyHorizon)
  const targetZenith = new THREE.Color(spec.skyZenith)
  const targetSun = new THREE.Color(spec.sunColor)

  let activeMood: WorldMood = initialMood
  let lastTime: number | null = null

  const update: OceanSystem['update'] = (params) => {
    const dt = lastTime === null ? 0 : params.time - lastTime
    lastTime = params.time

    uniforms.uTime.value = params.time
    uniforms.uSunDir.value.copy(params.sunDir)
    if (uniforms.uSunDir.value.lengthSq() > 1e-6) {
      uniforms.uSunDir.value.normalize()
    } else {
      uniforms.uSunDir.value.set(0.5, 0.75, 0.4).normalize()
    }

    if (params.mood !== activeMood) {
      activeMood = params.mood
      const next = WORLD_MOODS[activeMood]
      targetShallow.set(next.waterShallow)
      targetMid.set(next.waterMid)
      targetDeep.set(next.waterDeep)
      targetFoam.set(next.foamColor)
      targetCaustic.set(next.causticColor)
      targetHorizon.set(next.skyHorizon)
      targetZenith.set(next.skyZenith)
      targetSun.set(next.sunColor)
    }

    const moodSpec = WORLD_MOODS[activeMood]
    const targetMoodIdx = moodToIndex(activeMood)
    const blend = dt > 0 && dt < 0.5 ? 1 - Math.exp(-dt * 5.5) : 1

    uniforms.uMoodIndex.value += (targetMoodIdx - uniforms.uMoodIndex.value) * blend
    uniforms.uFogDensity.value += (moodSpec.fogDensity - uniforms.uFogDensity.value) * blend
    uniforms.uWaterShallow.value.lerp(targetShallow, blend)
    uniforms.uWaterMid.value.lerp(targetMid, blend)
    uniforms.uWaterDeep.value.lerp(targetDeep, blend)
    uniforms.uFoamColor.value.lerp(targetFoam, blend)
    uniforms.uCausticColor.value.lerp(targetCaustic, blend)
    uniforms.uSkyHorizon.value.lerp(targetHorizon, blend)
    uniforms.uSkyZenith.value.lerp(targetZenith, blend)
    uniforms.uSunColor.value.lerp(targetSun, blend)

    uniforms.uBoat.value.set(
      params.boatX,
      params.boatZ,
      Math.sin(params.boatHeading),
      Math.cos(params.boatHeading),
    )
    uniforms.uBoatSpeed.value = params.boatSpeed

    const wakeCount = Math.min(params.wakeTrail.length, MAX_WAKE_SAMPLES)
    uniforms.uWakeCount.value = wakeCount
    for (let i = 0; i < wakeCount; i += 1) {
      const sample = params.wakeTrail[i]
      wakeUniforms[i].set(sample.x, sample.z, sample.age, sample.strength)
    }
  }

  return {
    mesh,
    material,
    update,
    setIslands,
    dispose: () => {
      geometry.dispose()
      material.dispose()
    },
  }
}
