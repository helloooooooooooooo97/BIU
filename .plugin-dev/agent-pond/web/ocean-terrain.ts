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
import {
  SEABED_DEPTH,
  resolveWorldAtmosphere,
  sampleCoastSignedDistance,
  sampleTerrainHeight,
  type FisheryBiomeOverride,
  type IslandPlacement,
  type WorldMood,
} from './atoll-layout'
import type { UnderwaterMaterialOpticsFn } from './underwater-optics.ts'

export { sampleCoastSignedDistance, sampleTerrainHeight }

export const MAX_SHADER_ISLANDS = 24
export const MAX_WAKE_SAMPLES = 16

const TERRAIN_SEGMENTS = 136
const TERRAIN_INNER_SPAN = 65
const TERRAIN_OUTER_BOOST = 40 // 总覆盖范围 [-105, 105] (210x210m)，内部 [-65, 65] 高密度
const TERRAIN_WORLD_HALF = TERRAIN_INNER_SPAN + TERRAIN_OUTER_BOOST
const OCEAN_RADIUS = 230
const OCEAN_RADIAL_RINGS = 56
const OCEAN_ANGULAR_SEGMENTS = 84
const HEIGHT_TEX_SIZE = 256
const WATER_NOISE_SIZE = 256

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
  updateIslands: (
    islands: readonly IslandPlacement[],
    biome?: FisheryBiomeOverride | null,
  ) => void
  dispose: () => void
}

export interface OceanSystem {
  mesh: THREE.Mesh
  material: THREE.ShaderMaterial
  update: (params: {
    time: number
    mood: WorldMood
    biome?: FisheryBiomeOverride | null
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
// 地形顶点色噪声与平滑连续 3D 地形网格构建 (buildAtollTerrain)
// ============================================================================

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1)
  return t * t * (3 - 2 * t)
}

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
    if (isl.kind !== 'slot') {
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

/**
 * 程序化高频海床波纹沙法线贴图（零 DOM 依赖 DataTexture，Node/Vitest 100% 兼容）：
 * - 非对称海流冲刷平行沙脊 + 柔和蜿蜒分叉 + 细密珊瑚白沙颗粒
 * - 周期无缝平铺，潜水近观海床呈现清晰真实的波浪塑形沙纹质感
 */
export function createSandRipplesNormalTexture(size = 128): THREE.DataTexture {
  const safeSize = Math.max(32, size)
  const heights = new Float32Array(safeSize * safeSize)
  const twoPi = Math.PI * 2

  for (let iy = 0; iy < safeSize; iy += 1) {
    const v = iy / safeSize
    for (let ix = 0; ix < safeSize; ix += 1) {
      const u = ix / safeSize
      // 主海流波纹：带有机蜿蜒偏移的非对称沙脊（每块平铺 6 道波峰）
      const meander =
        Math.sin(v * twoPi * 1.0 + Math.cos(u * twoPi * 1.0) * 0.65) * 0.42 +
        Math.sin(v * twoPi * 2.0 + 1.15) * 0.18 +
        (periodicValueNoise(u, v, 4, 31) - 0.5) * 0.62
      const phase1 = (u * 6.0 + v * 2.0 + meander) * twoPi
      // 非对称沙脊波型（迎流面缓、背流面陡）
      const ripplePrimary = Math.sin(phase1 + 0.36 * Math.sin(phase1))

      // 次级交叉细波纹（营造自然浅海潮汐叠纹）
      const phase2 = (u * 12.0 - v * 4.0 + meander * 0.55) * twoPi
      const rippleSecondary = Math.sin(phase2) * 0.22

      // 细密珊瑚砂颗粒感
      const grainCoarse = (periodicValueNoise(u, v, 32, 73) - 0.5) * 0.32
      const grainFine = (periodicValueNoise(u, v, 64, 139) - 0.5) * 0.18

      heights[iy * safeSize + ix] =
        ripplePrimary * 0.68 + rippleSecondary + grainCoarse + grainFine
    }
  }

  const data = new Uint8Array(safeSize * safeSize * 4)
  const bumpStrength = 2.35
  for (let iy = 0; iy < safeSize; iy += 1) {
    const ym = (iy - 1 + safeSize) % safeSize
    const yp = (iy + 1) % safeSize
    for (let ix = 0; ix < safeSize; ix += 1) {
      const xm = (ix - 1 + safeSize) % safeSize
      const xp = (ix + 1) % safeSize

      const hL = heights[iy * safeSize + xm]
      const hR = heights[iy * safeSize + xp]
      const hD = heights[ym * safeSize + ix]
      const hU = heights[yp * safeSize + ix]

      const dx = (hR - hL) * 0.5 * bumpStrength
      const dy = (hU - hD) * 0.5 * bumpStrength
      const invLen = 1 / Math.hypot(-dx, -dy, 1.0)
      const nx = -dx * invLen
      const ny = -dy * invLen
      const nz = invLen

      const idx = (iy * safeSize + ix) * 4
      data[idx] = Math.round(clamp(nx * 0.5 + 0.5, 0, 1) * 255)
      data[idx + 1] = Math.round(clamp(ny * 0.5 + 0.5, 0, 1) * 255)
      data[idx + 2] = Math.round(clamp(nz * 0.5 + 0.5, 0, 1) * 255)
      data[idx + 3] = 255
    }
  }

  const tex = new THREE.DataTexture(data, safeSize, safeSize, THREE.RGBAFormat, THREE.UnsignedByteType)
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  tex.magFilter = THREE.LinearFilter
  tex.minFilter = THREE.LinearFilter
  tex.generateMipmaps = false
  tex.needsUpdate = true
  return tex
}

let cachedSandRipplesTex: THREE.DataTexture | null = null

function getSharedSandRipplesNormalTexture(): THREE.DataTexture {
  if (cachedSandRipplesTex) return cachedSandRipplesTex
  const tex = createSandRipplesNormalTexture(128)
  tex.repeat.set(46, 46)
  tex.needsUpdate = true
  cachedSandRipplesTex = tex
  return tex
}

export function buildAtollTerrain(
  islands: readonly IslandPlacement[],
  sandDetailNormal?: THREE.CanvasTexture | null,
  initialBiome?: FisheryBiomeOverride | null,
  applyUnderwaterOptics?: UnderwaterMaterialOpticsFn,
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

  // 默认马尔代夫热带环礁高程调色板（THREE.Color 自动 sRGB -> Linear，温润金沙与浓绿草丘，避免强光发白）
  const defaultDeepSeabed = new THREE.Color('#0a4866')
  const defaultReefSlope = new THREE.Color('#348f94')
  const defaultShallowMint = new THREE.Color('#9ed0b4')
  const defaultShallowSand = new THREE.Color('#b8d7a8')
  const defaultWetSand = new THREE.Color('#b58449')
  const defaultDrySand = new THREE.Color('#e4be7e')
  const defaultCayDune = new THREE.Color('#b9c07c')
  const defaultGrassLight = new THREE.Color('#5ab250')
  const defaultGrassLush = new THREE.Color('#388c3e')
  const defaultGrassWarm = new THREE.Color('#6ec052')

  const colDeepSeabed = defaultDeepSeabed.clone()
  const colReefSlope = defaultReefSlope.clone()
  const colShallowMint = defaultShallowMint.clone()
  const colShallowSand = defaultShallowSand.clone()
  const colWetSand = defaultWetSand.clone()
  const colDrySand = defaultDrySand.clone()
  const colCayDune = defaultCayDune.clone()
  const colGrassLight = defaultGrassLight.clone()
  const colGrassLush = defaultGrassLush.clone()
  const colGrassWarm = defaultGrassWarm.clone()

  const colBlack = new THREE.Color('#000000')
  const colWhite = new THREE.Color('#ffffff')
  const colBiomeShore = new THREE.Color()
  const colBiomeUpland = new THREE.Color()
  const colBiomeShallow = new THREE.Color()
  const colBiomeMid = new THREE.Color()
  const colBiomeDeep = new THREE.Color()
  const tmpColor = new THREE.Color()
  const tmpGrass = new THREE.Color()

  const applyIslands = (
    nextIslands: readonly IslandPlacement[],
    biome?: FisheryBiomeOverride | null,
  ) => {
    if (!biome) {
      colDeepSeabed.copy(defaultDeepSeabed)
      colReefSlope.copy(defaultReefSlope)
      colShallowMint.copy(defaultShallowMint)
      colShallowSand.copy(defaultShallowSand)
      colWetSand.copy(defaultWetSand)
      colDrySand.copy(defaultDrySand)
      colCayDune.copy(defaultCayDune)
      colGrassLight.copy(defaultGrassLight)
      colGrassLush.copy(defaultGrassLush)
      colGrassWarm.copy(defaultGrassWarm)
    } else {
      colBiomeShore.set(biome.shoreColor)
      colBiomeUpland.set(biome.uplandColor)
      colBiomeShallow.set(biome.waterShallow)
      colBiomeMid.set(biome.waterMid)
      colBiomeDeep.set(biome.waterDeep)

      colDeepSeabed.copy(colBiomeDeep).lerp(colBlack, 0.25)
      colReefSlope.copy(colBiomeMid).lerp(colBiomeShore, 0.34)
      colShallowMint.copy(colBiomeShallow).lerp(colBiomeShore, 0.42)
      colShallowSand.copy(colBiomeShore).lerp(colBiomeShallow, 0.28)
      colWetSand.copy(colBiomeShore).multiplyScalar(0.72)
      colDrySand.copy(colBiomeShore)
      colCayDune.copy(colBiomeShore).lerp(colBiomeUpland, 0.42)
      colGrassLight.copy(colBiomeUpland)

      const uplandLum =
        colBiomeUpland.r * 0.299 + colBiomeUpland.g * 0.587 + colBiomeUpland.b * 0.114
      if (uplandLum > 0.52) {
        // 冰雪峰顶（罗弗敦）与明亮石灰岩阶地（圣托里尼）：高处保持晶莹高亮
        colGrassLush.copy(colBiomeUpland).lerp(colWhite, 0.34)
        colGrassWarm.copy(colBiomeUpland).lerp(colBiomeShore, 0.16)
      } else {
        colGrassLush.copy(colBiomeUpland).multiplyScalar(0.78)
        colGrassWarm.copy(colBiomeUpland).lerp(colWhite, 0.14)
      }
    }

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

      // 1. 深海珊瑚白沙海床 (-14m) -> 碧蓝珊瑚断崖坡 (-8m..-2m) -> 透亮浅海沙台
      if (y < -1.45) {
        const tWall = smoothstep(-11.5, -4.2, y + noiseOffset * 2.2)
        const tReef = smoothstep(-5.2, -2.2, y + noiseOffset * 1.4)
        const tShelf = smoothstep(-2.4, -1.42, y + noiseOffset * 0.6)
        // 深海海底加入日光珊瑚沙斑层次，避免深潜时一片死黑
        const sandPatch = smoothstep(0.32, 0.78, nLarge * 0.72 + nFine * 0.28)
        tmpColor
          .copy(colDeepSeabed)
          .lerp(colReefSlope, Math.max(tWall * 0.62, sandPatch * 0.44))
          .lerp(colReefSlope, tReef * 0.55)
          .lerp(colShallowMint, tShelf)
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

  // 优先复用模块级缓存的高频海床波纹沙法线贴图（避免重复 CPU 烘焙，兼顾深潜与水面质感）
  const sandRipplesNormal = getSharedSandRipplesNormalTexture()
  void sandDetailNormal

  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.02,
    envMapIntensity: 0.34,
    normalMap: sandRipplesNormal,
    normalScale: new THREE.Vector2(0.56, 0.56),
  })

  if (applyUnderwaterOptics) {
    applyUnderwaterOptics(material, {
      caustics: 1.15,
      organicNoise: 0.22,
      absorptionScale: 0.95,
    })
  }

  applyIslands(islands, initialBiome ?? null)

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

/**
 * 预烘焙 256×256 无缝周期性水体纹理（进程级单例缓存，启动仅需 ~12ms）：
 * - R: 周期性柔波 Voronoi 焦散网纹（替代每像素 2×3×3 Voronoi 循环）
 * - G: 周期性 3-octave FBM（浪涌明暗、柔云投影、岸浪扭曲）
 * - B: 周期性高频海蕾丝 FBM（岸边白沫镂空与细微波纹）
 * - A: 周期性错位 FBM（法线涟漪梯度与焦散域扭曲）
 */
let cachedWaterNoiseTex: THREE.DataTexture | null = null

function hash2Periodic(ix: number, iy: number, period: number, salt: number): number {
  const px = ((ix % period) + period) % period
  const py = ((iy % period) + period) % period
  let h = Math.imul(px + 37, 374761393) ^ Math.imul(py + 91, 668265263) ^ Math.imul(salt + 17, 1442695041)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

function periodicValueNoise(u: number, v: number, period: number, salt: number): number {
  const x = u * period
  const y = v * period
  const ix = Math.floor(x)
  const iy = Math.floor(y)
  const fx = x - ix
  const fy = y - iy
  const ux = fx * fx * (3 - 2 * fx)
  const uy = fy * fy * (3 - 2 * fy)
  const a = hash2Periodic(ix, iy, period, salt)
  const b = hash2Periodic(ix + 1, iy, period, salt)
  const c = hash2Periodic(ix, iy + 1, period, salt)
  const d = hash2Periodic(ix + 1, iy + 1, period, salt)
  return (a * (1 - ux) + b * ux) * (1 - uy) + (c * (1 - ux) + d * ux) * uy
}

function periodicFbm(u: number, v: number, basePeriod: number, salt: number): number {
  const n0 = periodicValueNoise(u, v, basePeriod, salt)
  const n1 = periodicValueNoise(u + 0.17, v - 0.11, basePeriod * 2, salt + 13)
  const n2 = periodicValueNoise(u - 0.23, v + 0.19, basePeriod * 4, salt + 29)
  return n0 * 0.56 + n1 * 0.29 + n2 * 0.15
}

function periodicVoronoiEdge(u: number, v: number, period: number, salt: number): number {
  const x = u * period
  const y = v * period
  const ix = Math.floor(x)
  const iy = Math.floor(y)
  const fx = x - ix
  const fy = y - iy
  let md1 = 8
  let md2 = 8
  for (let j = -1; j <= 1; j += 1) {
    for (let i = -1; i <= 1; i += 1) {
      const ox = 0.14 + 0.72 * hash2Periodic(ix + i, iy + j, period, salt)
      const oy = 0.14 + 0.72 * hash2Periodic(ix + i, iy + j, period, salt + 71)
      const rx = i + ox - fx
      const ry = j + oy - fy
      const d = rx * rx + ry * ry
      if (d < md1) {
        md2 = md1
        md1 = d
      } else if (d < md2) {
        md2 = d
      }
    }
  }
  const edge = Math.sqrt(md2) - Math.sqrt(md1)
  const filament = smoothstep(0.21, 0.0, edge)
  return Math.pow(filament, 2.0)
}

function getSharedWaterNoiseTexture(): THREE.DataTexture {
  if (cachedWaterNoiseTex) return cachedWaterNoiseTex
  const size = WATER_NOISE_SIZE
  const data = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y += 1) {
    const v = y / size
    for (let x = 0; x < size; x += 1) {
      const u = x / size
      const idx = (y * size + x) * 4
      const caustic = periodicVoronoiEdge(u, v, 8, 5)
      const fbmLow = periodicFbm(u, v, 4, 19)
      const fbmLace = periodicFbm(u, v, 8, 43)
      const fbmAlt = periodicFbm(u + 0.37, v + 0.61, 6, 89)
      data[idx] = Math.round(clamp(caustic, 0, 1) * 255)
      data[idx + 1] = Math.round(clamp(fbmLow, 0, 1) * 255)
      data[idx + 2] = Math.round(clamp(fbmLace, 0, 1) * 255)
      data[idx + 3] = Math.round(clamp(fbmAlt, 0, 1) * 255)
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType)
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  tex.magFilter = THREE.LinearFilter
  tex.minFilter = THREE.LinearFilter
  tex.generateMipmaps = false
  tex.needsUpdate = true
  cachedWaterNoiseTex = tex
  return tex
}

/**
 * 预烘焙 384×384 地形高度场纹理（仅在岛屿增删时更新一次，约 ~4ms）：
 * - R: 全量程 [-4.8, +2.4] (7.2m)
 * - G: 近岸高精度波段 [-1.2, +0.6] (1.8m, 7mm/级 + GPU 硬件双线性插值)
 * 将每像素 24 岛三角函数循环降维为 1 次硬件 texture2D 查询！
 */
function bakeTerrainHeightTexture(
  target: THREE.DataTexture | null,
  islands: readonly IslandPlacement[],
): THREE.DataTexture {
  const size = HEIGHT_TEX_SIZE
  const data =
    target && target.image?.data instanceof Uint8Array && target.image.data.length === size * size * 4
      ? target.image.data
      : new Uint8Array(size * size * 4)

  const span = TERRAIN_WORLD_HALF * 2
  const inv = 1 / (size - 1)
  for (let iz = 0; iz < size; iz += 1) {
    const z = -TERRAIN_WORLD_HALF + iz * inv * span
    const rowOff = iz * size
    for (let ix = 0; ix < size; ix += 1) {
      const x = -TERRAIN_WORLD_HALF + ix * inv * span
      const h = sampleTerrainHeight(x, z, islands)
      const r = Math.round(clamp((h + 24.0) / 28.0, 0, 1) * 255)
      const g = Math.round(clamp((h + 1.2) / 1.8, 0, 1) * 255)
      const idx = (rowOff + ix) * 4
      data[idx] = r
      data[idx + 1] = g
      data[idx + 2] = 0
      data[idx + 3] = 255
    }
  }

  if (target) {
    target.needsUpdate = true
    return target
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType)
  tex.wrapS = THREE.ClampToEdgeWrapping
  tex.wrapT = THREE.ClampToEdgeWrapping
  tex.magFilter = THREE.LinearFilter
  tex.minFilter = THREE.LinearFilter
  tex.generateMipmaps = false
  tex.needsUpdate = true
  return tex
}

/** 共享 GLSL 地形高度纹理查表（单次硬件双线性采样替代 24 岛循环） */
const SHARED_GLSL_TERRAIN = /* glsl */ `
uniform sampler2D uTerrainTex;
const float SEABED_DEPTH = -22.0;
const float TERRAIN_HALF = ${TERRAIN_WORLD_HALF.toFixed(1)};
const float TERRAIN_SPAN = ${(TERRAIN_WORLD_HALF * 2).toFixed(1)};

float sampleTerrainHeightGLSL(vec2 xz) {
  vec2 uv = (xz + TERRAIN_HALF) / TERRAIN_SPAN;
  if (uv.x <= 0.002 || uv.x >= 0.998 || uv.y <= 0.002 || uv.y >= 0.998) {
    return SEABED_DEPTH;
  }
  vec2 rg = texture2D(uTerrainTex, uv).rg;
  float hFull = rg.r * 28.0 - 24.0;
  float hNear = rg.g * 1.8 - 1.2;
  float nearBlend = smoothstep(-1.16, -0.94, hFull) * (1.0 - smoothstep(0.36, 0.56, hFull));
  return mix(hFull, hNear, nearBlend);
}
`

const OCEAN_VERTEX_SHADER = /* glsl */ `
uniform float uTime;
uniform float uWaveScale;
uniform vec2 uFlowVel;
uniform vec2 uFlowPhase;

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
  float waveAmp = max(uWaveScale, 0.05);
  float damp = shoreDamp * (0.25 + 0.75 * farDamp) * waveAmp;
  vec2 wavePos = xz - uFlowPhase * 0.65;

  vec3 disp = vec3(0.0);
  vec3 tangent = vec3(1.0, 0.0, 0.0);
  vec3 binormal = vec3(0.0, 0.0, 1.0);

  addGerstnerWave(wavePos, normalize(vec2(0.84, 0.54)), 0.042, 16.5, 1.08, damp, disp, tangent, binormal);
  addGerstnerWave(wavePos, normalize(vec2(-0.46, 0.89)), 0.032, 10.8, 1.32, damp, disp, tangent, binormal);
  addGerstnerWave(wavePos, normalize(vec2(0.28, -0.96)), 0.020, 6.9, 1.62, damp, disp, tangent, binormal);

  // 奔腾江河顺流涌浪（黄河峡谷急流、武汉长江东流）
  float flowMag = length(uFlowVel);
  if (flowMag > 0.35) {
    vec2 flowDir = uFlowVel / flowMag;
    float riverDamp = damp * smoothstep(0.35, 1.45, flowMag) * 0.55;
    addGerstnerWave(xz, flowDir, 0.036, 8.6, 1.85 + flowMag * 0.9, riverDamp, disp, tangent, binormal);
  }

  vec3 displacedWorld = worldInit.xyz + disp;
  vWorldPos = displacedWorld;
  vWaveNormal = normalize(cross(binormal, tangent));
  vWaveCrest = clamp(disp.y * (5.2 / max(waveAmp, 0.45)) + 0.5, 0.0, 1.0);

  gl_Position = projectionMatrix * viewMatrix * vec4(displacedWorld, 1.0);
}
`

const OCEAN_FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform float uMoodIndex;
uniform float uFogDensity;
uniform float uCausticStrength;
uniform float uFoamRingStrength;
uniform float uWaveScale;
uniform vec2 uFlowVel;
uniform vec2 uFlowPhase;
uniform float uOpenWater;
uniform sampler2D uWaterNoiseTex;
uniform vec3 uWaterShallow;
uniform vec3 uWaterMid;
uniform vec3 uWaterDeep;
uniform vec3 uFoamColor;
uniform vec3 uCausticColor;
uniform vec3 uSkyHorizon;
uniform vec3 uSkyZenith;
uniform vec3 uSunColor;
uniform vec3 uSunDir;
uniform vec4 uBoat; // (boatX, boatZ, sinHeading, cosHeading)
uniform float uBoatSpeed;
uniform int uWakeCount;
uniform vec4 uWake[${MAX_WAKE_SAMPLES}]; // (x, z, age, strength)

varying vec3 vWorldPos;
varying vec3 vWaveNormal;
varying float vWaveCrest;

${SHARED_GLSL_TERRAIN}

void main() {
  vec2 xz = vWorldPos.xz;
  float radialDist = length(xz);

  // 0. 水下仰视海面（物理斯涅尔天窗 Snell's Window + 临界角外全内反射深海镜面）：
  //    - 临界锥内 (cosTheta > 0.62, 平滑过渡 0.56..0.76)：通透折射晴空渐变 + 跃动耀眼太阳光盘 + 细碎色散水波高光
  //    - 临界锥外 (cosTheta < 0.56)：物理全内反射（Total Internal Reflection），呈深邃蓝宝石深渊倒影与柔暗波镜
  if (!gl_FrontFacing) {
    vec2 flowOffsetUw = -uFlowPhase;
    // 双层平滑有机涌浪 + 细密毛细涟漪（绝不采样 Voronoi 粗白网格通道 .r）
    vec4 ripA = texture2D(uWaterNoiseTex, xz * 0.044 + vec2(uTime * 0.022, -uTime * 0.016) + flowOffsetUw * 0.045);
    vec4 ripB = texture2D(uWaterNoiseTex, xz * 0.086 + vec2(-uTime * 0.018, uTime * 0.025) + flowOffsetUw * 0.072);
    vec4 ripC = texture2D(uWaterNoiseTex, xz * 0.165 + vec2(uTime * 0.031, uTime * 0.021));

    vec2 slopeMacro = vec2(ripA.g - ripB.g, ripA.a - ripB.a) * 0.30;
    vec2 slopeCapillary = vec2(ripC.g - 0.5, ripC.a - 0.5) * 0.16;
    vec3 Ndown = normalize(vec3(
      -vWaveNormal.x * 0.58 + slopeMacro.x + slopeCapillary.x,
      -1.0,
      -vWaveNormal.z * 0.58 + slopeMacro.y + slopeCapillary.y
    ));

    vec3 V = normalize(cameraPosition - vWorldPos);
    float cosTheta = clamp(dot(Ndown, V), 0.0, 1.0);

    // 物理斯涅尔临界角天窗（水-空气临界角 48.6° -> cosTheta ≈ 0.66，波面扰动形成自然锯齿破碎环）
    float snellWindow = smoothstep(0.56, 0.76, cosTheta);
    float snellRim = smoothstep(0.50, 0.63, cosTheta) * (1.0 - smoothstep(0.67, 0.82, cosTheta));

    // A. 临界锥外：Total Internal Reflection（深海蓝宝石暗面 + 轻柔液态暗波镜面）
    float mirrorUndulate = clamp(ripA.g * 0.52 + ripB.a * 0.34 + ripC.g * 0.14, 0.0, 1.0);
    vec3 abyssDeep = uWaterDeep * (uMoodIndex > 1.5 ? 0.14 : 0.24);
    vec3 abyssMid = mix(uWaterDeep, uWaterMid, 0.38) * (uMoodIndex > 1.5 ? 0.24 : 0.42);
    vec3 tirCol = mix(abyssDeep, abyssMid, smoothstep(0.28, 0.82, mirrorUndulate));
    // 全内反射水波暗谷与微弱深海天顶回光
    float tirFresnel = pow(1.0 - cosTheta, 1.85);
    tirCol += uWaterMid * smoothstep(0.58, 0.90, ripB.g * 0.6 + ripC.a * 0.4) * (0.14 + 0.16 * tirFresnel) * (uMoodIndex > 1.5 ? 0.35 : 0.72);

    // B. 临界锥内：通透折射晴空渐变 + 太阳耀斑 + 色散水波涟漪
    vec3 rayUp = normalize(-V + vec3(Ndown.x, 0.0, Ndown.z) * 0.42);
    float skyElev = smoothstep(0.06, 0.88, clamp(rayUp.y, 0.0, 1.0));
    vec3 refractedSky = mix(uSkyHorizon * 1.08, uSkyZenith * 1.15, skyElev);
    vec3 windowBase = mix(uWaterShallow * 1.24, refractedSky, uMoodIndex > 1.5 ? 0.55 : 0.80);

    // 天窗内细碎色散水波亮纹（沿波坡微小 RGB 通道相移）
    vec2 chromaShift = normalize(vec2(Ndown.x, Ndown.z) + vec2(0.01, 0.01)) * 0.016;
    float wR = texture2D(uWaterNoiseTex, xz * 0.135 + chromaShift + vec2(uTime * 0.024, -uTime * 0.017)).b;
    float wG = texture2D(uWaterNoiseTex, xz * 0.135 + vec2(uTime * 0.024, -uTime * 0.017)).b;
    float wB = texture2D(uWaterNoiseTex, xz * 0.135 - chromaShift + vec2(uTime * 0.024, -uTime * 0.017)).b;
    vec3 chromaRipples = smoothstep(vec3(0.56), vec3(0.92), vec3(wR, wG, wB));
    windowBase += chromaRipples * mix(uWaterShallow, vec3(1.0), 0.55) * (0.28 + 0.32 * snellRim) * (uMoodIndex > 1.5 ? 0.32 : 0.85);

    // 跃动太阳光盘折射耀斑（受水面波浪法线打碎成钻石般的碎光晕）
    vec3 L = normalize(uSunDir);
    float sunVisUw = smoothstep(0.02, 0.18, L.y);
    float sunAlign = max(dot(rayUp, L), 0.0);
    float sunCore = pow(sunAlign, 54.0) * 2.15;
    float sunCorona = pow(sunAlign, 8.0) * 0.62;
    float sunWaveSpark = smoothstep(0.42, 0.88, ripC.b) * pow(sunAlign, 18.0) * 0.85;
    windowBase += uSunColor * (sunCore + sunCorona + sunWaveSpark) * sunVisUw;

    vec3 col = mix(tirCol, windowBase, snellWindow);
    // 斯涅尔临界环波浪破碎的晶莹青银折射边
    col += mix(uWaterShallow, uSunColor, 0.32) * snellRim * smoothstep(0.45, 0.86, ripB.b) * (uMoodIndex > 1.5 ? 0.18 : 0.42);

    float distUw = length(cameraPosition - vWorldPos);
    float uwScatter = 1.0 - exp(-distUw * 0.024);
    vec3 uwHorizonCol = (uMoodIndex > 1.5)
      ? vec3(0.016, 0.08, 0.18)
      : (uMoodIndex > 0.5)
        ? vec3(0.055, 0.22, 0.34)
        : vec3(0.032, 0.31, 0.48);
    vec3 finalUwCol = mix(col, uwHorizonCol, clamp(uwScatter, 0.0, 0.94));
    float finalUwAlpha = mix(0.96, 0.86, snellWindow);
    gl_FragColor = vec4(finalUwCol, finalUwAlpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    return;
  }

  // 1. 单次硬件纹理查表获取精确水深（开阔大山水模式无圆形岛屿 SDF）
  float terrainH = sampleTerrainHeightGLSL(xz);
  float depth = -terrainH;

  if (uOpenWater < 0.5 && depth < -0.04) discard;
  float safeDepth = uOpenWater > 0.5 ? 4.6 : max(depth, 0.0);

  // 2. 水体三段色彩渐层（支持水流方向平流与东方湖/江/河开阔层次）
  vec2 flowOffset = -uFlowPhase;
  float flowMag = length(uFlowVel);
  vec4 macroSample = texture2D(
    uWaterNoiseTex,
    xz * 0.011 + vec2(uTime * 0.0045, -uTime * 0.0032) + flowOffset * 0.018
  );

  float openDepth = mix(0.82, 3.85, smoothstep(5.0, 38.0, radialDist + (macroSample.g - 0.5) * 12.0));
  float colorDepth = mix(safeDepth, openDepth, uOpenWater);

  float tMid = smoothstep(0.32, 1.85, colorDepth);
  float tDeep = smoothstep(1.65, 4.10, colorDepth);
  vec3 waterCol = mix(uWaterShallow, uWaterMid, tMid);
  waterCol = mix(waterCol, uWaterDeep, tDeep);

  waterCol *= mix(0.92, 1.08, macroSample.g) * (0.96 + 0.08 * vWaveCrest);
  float cloudShadow = smoothstep(0.58, 0.86, macroSample.a);
  waterCol *= 1.0 - cloudShadow * (uMoodIndex > 1.5 ? 0.06 : 0.11);

  // 江河顺流丝绢波纹（仅黄河急流 / 武汉长江东流触发，静谧湖泊不触发）
  float riverFlowMask = smoothstep(0.55, 1.65, flowMag) * (1.0 - smoothstep(26.0, 72.0, radialDist));
  if (riverFlowMask > 0.004) {
    vec2 fDir = uFlowVel / max(flowMag, 0.001);
    vec2 fPerp = vec2(-fDir.y, fDir.x);
    float alongPhase = dot(uFlowPhase, fDir);
    vec2 riverUV = vec2(dot(xz, fPerp) * 0.18, dot(xz, fDir) * 0.036 - alongPhase * 0.075);
    vec2 riverUV2 = vec2(dot(xz, fPerp) * 0.31 + 0.37, dot(xz, fDir) * 0.055 - alongPhase * 0.11);
    float streakA = texture2D(uWaterNoiseTex, riverUV).b;
    float streakB = texture2D(uWaterNoiseTex, riverUV2).g;
    float flowStreak = smoothstep(0.54, 0.88, streakA * 0.62 + streakB * 0.38) * riverFlowMask;
    waterCol = mix(waterCol, mix(uWaterShallow, uFoamColor, 0.45), flowStreak * 0.28);
  }

  // 3. 预烘焙双层域扭曲 Voronoi 焦散（由 uCausticStrength 精确调控：热带珊瑚海 1.0，内陆湖河克制至 0.12–0.45）
  float atollCausticMask = smoothstep(0.08, 0.42, safeDepth) * (1.0 - smoothstep(1.55, 2.80, safeDepth));
  float openCausticMask = (1.0 - smoothstep(11.0, 26.0, radialDist)) * 0.72;
  float causticMask = mix(atollCausticMask, openCausticMask, uOpenWater) * clamp(uCausticStrength, 0.0, 1.5);
  if (causticMask > 0.004) {
    vec2 warpSample = texture2D(
      uWaterNoiseTex,
      xz * 0.036 + vec2(uTime * 0.012, -uTime * 0.009) + flowOffset * 0.035
    ).ga - 0.5;
    vec2 uvA = (xz + warpSample * 2.1) * 0.105 + vec2(uTime * 0.018, uTime * 0.011) + flowOffset * 0.055;
    mat2 rot37 = mat2(0.7986, -0.6018, 0.6018, 0.7986);
    vec2 uvB = rot37 * ((xz - warpSample * 1.8) * 0.145) + vec2(-uTime * 0.014, uTime * 0.019) + flowOffset * 0.042;
    float c1 = texture2D(uWaterNoiseTex, uvA).r;
    float c2 = texture2D(uWaterNoiseTex, uvB).r;
    float caustic = clamp(c1 * 0.62 + c2 * 0.50, 0.0, 1.0) * causticMask;
    float causticStrength = (uMoodIndex > 1.5) ? 0.28 : 0.16;
    waterCol = mix(waterCol, uCausticColor, caustic * causticStrength);
  }

  // 4. 轻量双采样水面涟漪法线 + 镜面/菲涅尔天空反射 + 日光碎闪（随 uWaveScale 调控镜面感）
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uSunDir);
  float farNormalAtten = 1.0 - smoothstep(85.0, 195.0, radialDist);
  vec4 ripA = texture2D(uWaterNoiseTex, xz * 0.048 + vec2(uTime * 0.022, -uTime * 0.015) + flowOffset * 0.052);
  vec4 ripB = texture2D(uWaterNoiseTex, xz * 0.082 + vec2(-uTime * 0.017, uTime * 0.024) + flowOffset * 0.082);
  float rippleAmp = mix(0.28, 1.0, clamp(uWaveScale, 0.2, 1.25));
  vec2 rSlope = (vec2(ripA.g - ripB.g, ripA.a - ripB.a)) * (0.34 * rippleAmp * farNormalAtten * smoothstep(0.05, 0.9, colorDepth));
  vec3 N = normalize(vWaveNormal + vec3(-rSlope.x, 0.0, -rSlope.y));

  float NdotV = clamp(dot(N, V), 0.0, 1.0);
  float fresnel = 0.04 + 0.96 * pow(max(1.0 - NdotV, 0.0), 4.2);
  vec3 R = reflect(-V, N);
  vec3 skyReflect = mix(uSkyHorizon, uSkyZenith, smoothstep(0.02, 0.52, max(R.y, 0.0)));
  float calmMirror = uOpenWater * smoothstep(0.75, 0.35, uWaveScale);
  float mirrorFresnel = pow(max(1.0 - NdotV, 0.0), 2.8) * calmMirror * 0.34;
  float reflectStrength = clamp(
    fresnel * mix(0.24, 0.62, smoothstep(0.25, 2.2, colorDepth)) + mirrorFresnel,
    0.0,
    0.78
  );
  waterCol = mix(waterCol, skyReflect, reflectStrength);

  vec3 H = normalize(L + V);
  float NdotH = max(dot(N, H), 0.0);
  float broadGlint = pow(NdotH, 46.0) * 0.24;
  float crispSparkle = smoothstep(0.935, 0.992, pow(NdotH, 18.0)) * 0.48 * farNormalAtten;
  float sunVis = smoothstep(0.02, 0.16, L.y);
  waterCol += uSunColor * (broadGlint + crispSparkle) * sunVis * smoothstep(0.05, 0.35, colorDepth);

  // 5. 紧贴 3D 湿沙滩呼吸涌动的有机海蕾丝泡沫（由 uFoamRingStrength 控制，开阔大山水模式彻底关闭圆形浅滩白线）
  float coastFoam = 0.0;
  float foamLaceVal = ripB.b;
  if (uOpenWater < 0.5 && safeDepth < 0.95 && uFoamRingStrength > 0.005) {
    vec4 fSample = texture2D(uWaterNoiseTex, xz * 0.085 + vec2(uTime * 0.014, -uTime * 0.011));
    float foamNoise = fSample.g;
    float foamLace = fSample.b;
    foamLaceVal = foamLace;
    float laceMask = smoothstep(0.34, 0.72, foamNoise * 0.52 + foamLace * 0.48);
    float warpedDepth = safeDepth + (foamNoise - 0.5) * 0.42 + (foamLace - 0.5) * 0.12;

    float shorePulse = 0.065 + 0.030 * sin(uTime * 1.75 + foamNoise * 5.2);
    float innerRibbon = smoothstep(0.004, 0.024, safeDepth)
      * (1.0 - smoothstep(0.045, 0.145, abs(warpedDepth - shorePulse)))
      * (0.36 + 0.64 * laceMask);

    float wavePhase = sin(warpedDepth * 15.0 - uTime * 1.95 + foamNoise * 4.2);
    float outerRibbon = smoothstep(0.56, 0.94, wavePhase)
      * smoothstep(0.14, 0.24, warpedDepth)
      * (1.0 - smoothstep(0.34, 0.50, warpedDepth))
      * laceMask;

    coastFoam = clamp(innerRibbon * 0.88 + outerRibbon * 0.66, 0.0, 0.92) * clamp(uFoamRingStrength, 0.0, 1.5);
  }

  // 6. 3D 快艇 V 形浪花尾迹（仅在快艇 18m 范围内执行，92%+ 像素直接跳过！）
  float wakeMask = 0.0;
  vec2 toBoat = xz - uBoat.xy;
  float boatDistSq = dot(toBoat, toBoat);
  if (boatDistSq < 324.0) {
    float wakeFoam = 0.0;
    for (int i = 0; i < ${MAX_WAKE_SAMPLES}; i++) {
      if (i >= uWakeCount) break;
      vec4 wp = uWake[i];
      float age01 = clamp(wp.z, 0.0, 1.0);
      float strength = clamp(wp.w, 0.0, 1.5);
      float fade = (1.0 - age01) * (1.0 - age01) * strength;
      if (fade <= 0.005) continue;

      vec2 dw = xz - wp.xy;
      float dSq = dot(dw, dw);
      if (dSq > 16.0) continue;
      float d = sqrt(dSq);
      float plumeR = 0.48 + age01 * 1.35;
      float plumeNorm = d / plumeR;
      float plume = exp(-(plumeNorm * plumeNorm) * 1.65) * 0.42;
      float ringR = 0.32 + age01 * 1.65;
      float ringW = 0.34 + age01 * 0.48;
      float ringDelta = (d - ringR) / ringW;
      float ring = exp(-(ringDelta * ringDelta)) * 0.36;
      wakeFoam += (ring + plume) * fade;
    }

    vec2 fwd = vec2(uBoat.z, uBoat.w);
    vec2 right = vec2(uBoat.w, -uBoat.z);
    float along = dot(toBoat, fwd);
    float side = abs(dot(toBoat, right));
    float boatDist = sqrt(boatDistSq);

    float speedFactor = clamp(uBoatSpeed * 0.28, 0.0, 1.0);
    float behind = clamp(-along + 0.65, 0.0, 6.2);
    float vArmDist = abs(side - (0.32 + behind * 0.34));
    float vArmNorm = vArmDist / (0.22 + behind * 0.11);
    float vWake = exp(-(vArmNorm * vArmNorm))
      * smoothstep(0.0, 0.55, -along + 0.55)
      * (1.0 - smoothstep(2.4, 5.8, behind))
      * speedFactor * 0.68;

    float idleRingR = 0.78 + sin(uTime * 2.8) * 0.06;
    float boatRingNorm = (boatDist - idleRingR) / 0.20;
    float boatRipple = exp(-(boatRingNorm * boatRingNorm)) * (0.24 + 0.22 * speedFactor);

    wakeMask = clamp(wakeFoam + vWake + boatRipple, 0.0, 0.88)
      * smoothstep(0.04, 0.18, safeDepth)
      * (0.68 + 0.32 * foamLaceVal);
  }

  float totalFoam = clamp(coastFoam + wakeMask, 0.0, 0.94);
  waterCol = mix(waterCol, uFoamColor, totalFoam);

  // 7. 玻璃般清透浅滩透明度曲线（开阔湖河模式前景清透可见水下鱼群，远景顺滑不透明）
  float waterAlpha;
  if (uOpenWater > 0.5) {
    float siltOpacity = smoothstep(0.4, 2.2, flowMag) * 0.18;
    float openAlpha = mix(0.54 + siltOpacity, 0.95, smoothstep(7.0, 28.0, radialDist));
    waterAlpha = clamp(max(openAlpha, totalFoam * 0.90), 0.0, 0.98);
  } else {
    float alphaEdge = smoothstep(0.005, 0.18, safeDepth) * 0.07;
    float alphaShelf = smoothstep(0.14, 0.85, safeDepth) * 0.19;
    float alphaMid = smoothstep(0.82, 2.55, safeDepth) * 0.60;
    float alphaDeep = smoothstep(2.50, 4.40, safeDepth) * 0.11;
    float baseAlpha = clamp(alphaEdge + alphaShelf + alphaMid + alphaDeep, 0.0, 0.97);
    waterAlpha = clamp(max(baseAlpha, totalFoam * 0.90 * smoothstep(0.004, 0.024, safeDepth)), 0.0, 0.98);
  }

  // 8. 指数距离雾 + 远海地平线无缝隐入天空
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
  initialBiome?: FisheryBiomeOverride | null,
): OceanSystem {
  const geometry = createAdaptiveOceanDiscGeometry()
  const spec = resolveWorldAtmosphere(initialMood, initialBiome ?? null)
  const terrainTex = bakeTerrainHeightTexture(null, islands)
  const waterNoiseTex = getSharedWaterNoiseTexture()

  const wakeUniforms: THREE.Vector4[] = []
  for (let i = 0; i < MAX_WAKE_SAMPLES; i += 1) {
    wakeUniforms.push(new THREE.Vector4(0, 0, 1, 0))
  }

  const initialSunDir = new THREE.Vector3(...spec.sunDir).normalize()
  const initialOpenWater = islands.length === 0

  const uniforms = {
    uTime: { value: 0 },
    uMoodIndex: { value: moodToIndex(initialMood) },
    uFogDensity: { value: spec.fogDensity },
    uCausticStrength: { value: spec.causticStrength },
    uFoamRingStrength: { value: spec.foamRingStrength },
    uWaveScale: { value: spec.waveScale },
    uFlowVel: { value: new THREE.Vector2(spec.flowSpeed[0], spec.flowSpeed[1]) },
    uFlowPhase: { value: new THREE.Vector2(0, 0) },
    uOpenWater: { value: initialOpenWater ? 1.0 : 0.0 },
    uTerrainTex: { value: terrainTex },
    uWaterNoiseTex: { value: waterNoiseTex },
    uWaterShallow: { value: new THREE.Color(spec.waterShallow) },
    uWaterMid: { value: new THREE.Color(spec.waterMid) },
    uWaterDeep: { value: new THREE.Color(spec.waterDeep) },
    uFoamColor: { value: new THREE.Color(spec.foamColor) },
    uCausticColor: { value: new THREE.Color(spec.causticColor) },
    uSkyHorizon: { value: new THREE.Color(spec.skyHorizon) },
    uSkyZenith: { value: new THREE.Color(spec.skyZenith) },
    uSunColor: { value: new THREE.Color(spec.sunColor) },
    uSunDir: { value: initialSunDir },
    uBoat: { value: new THREE.Vector4(0, 0, 0, 1) },
    uBoatSpeed: { value: 0 },
    uWakeCount: { value: 0 },
    uWake: { value: wakeUniforms },
  }

  // 开阔东方湖/江/河模式下的平坦深水底衬垫（位于 y = -4.2，远低于鱼群，避免隐藏圆形环礁地形后透出下方天空底色）
  const lakebedGeo = new THREE.CircleGeometry(OCEAN_RADIUS, 48)
  lakebedGeo.rotateX(-Math.PI / 2)
  const computeLakebedColor = (deep: THREE.Color, mid: THREE.Color, out: THREE.Color) =>
    out.copy(deep).multiplyScalar(0.56).lerp(mid, 0.16)
  const initialLakebedColor = computeLakebedColor(
    uniforms.uWaterDeep.value,
    uniforms.uWaterMid.value,
    new THREE.Color(),
  )
  const lakebedMat = new THREE.MeshBasicMaterial({
    color: initialLakebedColor,
    fog: true,
    depthWrite: true,
  })
  const lakebedMesh = new THREE.Mesh(lakebedGeo, lakebedMat)
  lakebedMesh.name = 'open-water-lakebed'
  lakebedMesh.position.y = -4.2
  lakebedMesh.renderOrder = 0
  lakebedMesh.frustumCulled = false
  lakebedMesh.visible = initialOpenWater

  const setIslands = (nextIslands: readonly IslandPlacement[]) => {
    bakeTerrainHeightTexture(terrainTex, nextIslands)
    const isOpenWater = nextIslands.length === 0
    uniforms.uOpenWater.value = isOpenWater ? 1.0 : 0.0
    lakebedMesh.visible = isOpenWater
  }

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: OCEAN_VERTEX_SHADER,
    fragmentShader: OCEAN_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
  })

  const mesh = new THREE.Mesh(geometry, material)
  mesh.name = 'atoll-ocean'
  mesh.position.y = 0
  mesh.renderOrder = 2
  mesh.frustumCulled = false
  mesh.add(lakebedMesh)

  // 缓存目标主题色与水体风格参数用于帧间平滑过渡
  const targetShallow = new THREE.Color(spec.waterShallow)
  const targetMid = new THREE.Color(spec.waterMid)
  const targetDeep = new THREE.Color(spec.waterDeep)
  const targetLakebed = computeLakebedColor(targetDeep, targetMid, new THREE.Color())
  const targetFoam = new THREE.Color(spec.foamColor)
  const targetCaustic = new THREE.Color(spec.causticColor)
  const targetHorizon = new THREE.Color(spec.skyHorizon)
  const targetZenith = new THREE.Color(spec.skyZenith)
  const targetSun = new THREE.Color(spec.sunColor)
  let targetFogDensity = spec.fogDensity
  let targetCausticStrength = spec.causticStrength
  let targetFoamRingStrength = spec.foamRingStrength
  let targetWaveScale = spec.waveScale
  const targetFlowVel = new THREE.Vector2(spec.flowSpeed[0], spec.flowSpeed[1])

  let activeMood: WorldMood = initialMood
  let activeBiome: FisheryBiomeOverride | null = initialBiome ?? null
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

    const nextBiome = params.biome ?? null
    if (params.mood !== activeMood || nextBiome !== activeBiome) {
      activeMood = params.mood
      activeBiome = nextBiome
      const next = resolveWorldAtmosphere(activeMood, activeBiome)
      targetShallow.set(next.waterShallow)
      targetMid.set(next.waterMid)
      targetDeep.set(next.waterDeep)
      computeLakebedColor(targetDeep, targetMid, targetLakebed)
      targetFoam.set(next.foamColor)
      targetCaustic.set(next.causticColor)
      targetHorizon.set(next.skyHorizon)
      targetZenith.set(next.skyZenith)
      targetSun.set(next.sunColor)
      targetFogDensity = next.fogDensity
      targetCausticStrength = next.causticStrength
      targetFoamRingStrength = next.foamRingStrength
      targetWaveScale = next.waveScale
      targetFlowVel.set(next.flowSpeed[0], next.flowSpeed[1])
    }

    const targetMoodIdx = moodToIndex(activeMood)
    const blend = dt > 0 && dt < 0.5 ? 1 - Math.exp(-dt * 5.5) : 1

    uniforms.uMoodIndex.value += (targetMoodIdx - uniforms.uMoodIndex.value) * blend
    uniforms.uFogDensity.value += (targetFogDensity - uniforms.uFogDensity.value) * blend
    uniforms.uCausticStrength.value += (targetCausticStrength - uniforms.uCausticStrength.value) * blend
    uniforms.uFoamRingStrength.value += (targetFoamRingStrength - uniforms.uFoamRingStrength.value) * blend
    uniforms.uWaveScale.value += (targetWaveScale - uniforms.uWaveScale.value) * blend
    uniforms.uFlowVel.value.lerp(targetFlowVel, blend)
    if (dt > 0 && dt < 0.5) {
      uniforms.uFlowPhase.value.x += uniforms.uFlowVel.value.x * dt
      uniforms.uFlowPhase.value.y += uniforms.uFlowVel.value.y * dt
    }
    uniforms.uWaterShallow.value.lerp(targetShallow, blend)
    uniforms.uWaterMid.value.lerp(targetMid, blend)
    uniforms.uWaterDeep.value.lerp(targetDeep, blend)
    lakebedMat.color.lerp(targetLakebed, blend)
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
      lakebedGeo.dispose()
      lakebedMat.dispose()
      terrainTex.dispose()
    },
  }
}
