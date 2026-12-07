/**
 * 灵池环礁 3D 场景 · 启动期程序化 PBR CanvasTexture 烘焙工厂与天空环境系统
 * 灵感融合《Saltline》《Nowsome: The Atoll》《塞尔达：风之杖》：
 * - 零外部图片 URL，启动 <40ms 内烘焙 16 组 256×256 无缝平铺 Albedo(sRGB) + Sobel 切线空间法线贴图 + 粗糙度贴图
 * - 完整 Node/SSR/Vitest 兜底安全（无 document/2D canvas 时优雅降级为纯色 MeshStandardMaterial）
 * - 程序化 PMREM 热带海天反射环境贴图 + 无缝衔接 FogExp2 的渐变天空穹顶着色器
 */
import * as THREE from 'three'
import {
  resolveWorldAtmosphere,
  type FisheryBiomeOverride,
  type WorldMood,
} from './atoll-layout'

const TEX_SIZE = 256
const TEX_MASK = TEX_SIZE - 1
const TEX_PIXELS = TEX_SIZE * TEX_SIZE
const INV_SIZE = 1 / TEX_SIZE
const TAU = Math.PI * 2

export interface AtollMaterialLibrary {
  sand: THREE.MeshStandardMaterial
  grass: THREE.MeshStandardMaterial
  stucco: THREE.MeshStandardMaterial
  terracottaRoof: THREE.MeshStandardMaterial
  sageRoof: THREE.MeshStandardMaterial
  slateRoof: THREE.MeshStandardMaterial
  wood: THREE.MeshStandardMaterial
  darkWood: THREE.MeshStandardMaterial
  palmBark: THREE.MeshStandardMaterial
  palmFrond: THREE.MeshStandardMaterial
  foliage: THREE.MeshStandardMaterial
  coralRock: THREE.MeshStandardMaterial
  boatHull: THREE.MeshStandardMaterial
  boatTrim: THREE.MeshStandardMaterial
  sailCloth: THREE.MeshStandardMaterial
  lanternGlow: THREE.MeshStandardMaterial
  sandNormalMap: THREE.CanvasTexture | null
  textures: THREE.Texture[]
  materials: THREE.Material[]
  dispose: () => void
}

interface CanvasSurface {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
}

interface BakedMapSet {
  albedo: THREE.CanvasTexture | null
  normal: THREE.CanvasTexture | null
  roughness: THREE.CanvasTexture | null
  normalCanvas: HTMLCanvasElement | null
}

// ============================================================================
// 高性能零分配周期噪声与像素烘焙工具（启动烘焙 <40ms）
// ============================================================================

const PERM = new Uint8Array(512)
const VALS = new Float32Array(256)

;(() => {
  const base = new Uint8Array(256)
  for (let i = 0; i < 256; i += 1) {
    base[i] = i
    VALS[i] = i / 255
  }
  let state = 0x9e3779b9
  for (let i = 255; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const j = state % (i + 1)
    const tmp = base[i]
    base[i] = base[j]
    base[j] = tmp
  }
  for (let i = 0; i < 512; i += 1) {
    PERM[i] = base[i & 255]
  }
})()

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = (x - edge0) / (edge1 - edge0)
  if (t <= 0) return 0
  if (t >= 1) return 1
  return t * t * (3 - 2 * t)
}

function hash2i(ix: number, iy: number, seed: number): number {
  return VALS[PERM[(PERM[(ix + seed) & 255] + iy) & 255]]
}

/** 100% 无缝平铺二维周期值噪声（freqX / freqY 为 2 的幂次，零取模零分配） */
function periodicNoise2D(
  u: number,
  v: number,
  freqX: number,
  freqY: number,
  seed: number,
): number {
  const gx = u * freqX
  const gy = v * freqY
  const fx0 = gx | 0
  const fy0 = gy | 0
  const tx = gx - fx0
  const ty = gy - fy0
  const sx = tx * tx * (3 - 2 * tx)
  const sy = ty * ty * (3 - 2 * ty)

  const mx = freqX - 1
  const my = freqY - 1
  const ix0 = fx0 & mx
  const ix1 = (fx0 + 1) & mx
  const iy0 = fy0 & my
  const iy1 = (fy0 + 1) & my

  const s = seed & 255
  const p0 = PERM[ix0 + s]
  const p1 = PERM[ix1 + s]

  const a = VALS[PERM[p0 + iy0]]
  const b = VALS[PERM[p1 + iy0]]
  const c = VALS[PERM[p0 + iy1]]
  const d = VALS[PERM[p1 + iy1]]

  const ab = a + (b - a) * sx
  return ab + (c + (d - c) * sx - ab) * sy
}

function periodicFbm2(
  u: number,
  v: number,
  freqX: number,
  freqY: number,
  seed: number,
): number {
  return (
    periodicNoise2D(u, v, freqX, freqY, seed) * 0.6667 +
    periodicNoise2D(u, v, freqX << 1, freqY << 1, seed + 37) * 0.3333
  )
}

function periodicFbm3(
  u: number,
  v: number,
  freqX: number,
  freqY: number,
  seed: number,
): number {
  return (
    periodicNoise2D(u, v, freqX, freqY, seed) * 0.5714 +
    periodicNoise2D(u, v, freqX << 1, freqY << 1, seed + 37) * 0.2857 +
    periodicNoise2D(u, v, freqX << 2, freqY << 2, seed + 74) * 0.1429
  )
}

// ============================================================================
// Canvas 表面与 Sobel 法线贴图烘焙器
// ============================================================================

function canBakeCanvas(): boolean {
  if (typeof document === 'undefined') return false
  try {
    const test = document.createElement('canvas')
    test.width = 2
    test.height = 2
    return test.getContext('2d') !== null
  } catch {
    return false
  }
}

function createSurface(size = TEX_SIZE): CanvasSurface | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  return { canvas, ctx }
}

/** 使用 3×3 周期环绕 Sobel 算子将高度场烘焙为 OpenGL 切线空间法线贴图 */
function bakeNormalCanvasFromHeight(
  height: Float32Array,
  strength: number,
): HTMLCanvasElement | null {
  const surface = createSurface(TEX_SIZE)
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const out = img.data

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const ym = ((y - 1) & TEX_MASK) * TEX_SIZE
    const yc = y * TEX_SIZE
    const yp = ((y + 1) & TEX_MASK) * TEX_SIZE

    for (let x = 0; x < TEX_SIZE; x += 1) {
      const xm = (x - 1) & TEX_MASK
      const xp = (x + 1) & TEX_MASK

      const tl = height[ym + xm]
      const t = height[ym + x]
      const tr = height[ym + xp]
      const l = height[yc + xm]
      const r = height[yc + xp]
      const bl = height[yp + xm]
      const b = height[yp + x]
      const br = height[yp + xp]

      // Canvas Y 向下，Three.js CanvasTexture 默认 flipY=true（+V 向上）
      // +U 方向高度上升 -> 法线偏 -X；+canvasY (-V) 方向高度上升 -> 法线偏 +Y
      const dX = tr + 2 * r + br - (tl + 2 * l + bl)
      const dY = bl + 2 * b + br - (tl + 2 * t + tr)

      const nx = -dX * strength
      const ny = dY * strength
      const invLen = 127.5 / Math.sqrt(nx * nx + ny * ny + 1.0)

      const p = (yc + x) << 2
      out[p] = (nx * invLen + 128) | 0
      out[p + 1] = (ny * invLen + 128) | 0
      out[p + 2] = (invLen + 128) | 0
      out[p + 3] = 255
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return surface.canvas
}

function bakeRoughnessCanvas(rough: Float32Array): HTMLCanvasElement | null {
  const surface = createSurface(TEX_SIZE)
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const out = img.data
  for (let i = 0; i < TEX_PIXELS; i += 1) {
    const raw = rough[i]
    const v = raw <= 0 ? 0 : raw >= 1 ? 255 : (raw * 255 + 0.5) | 0
    const p = i << 2
    out[p] = v
    out[p + 1] = v
    out[p + 2] = v
    out[p + 3] = 255
  }
  surface.ctx.putImageData(img, 0, 0)
  return surface.canvas
}

function makeCanvasTexture(
  canvas: HTMLCanvasElement,
  opts: {
    srgb?: boolean
    repeatX?: number
    repeatY?: number
    anisotropy?: number
  } = {},
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas)
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  tex.colorSpace = opts.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace
  tex.anisotropy = opts.anisotropy ?? 4
  if (opts.repeatX !== undefined || opts.repeatY !== undefined) {
    tex.repeat.set(opts.repeatX ?? 1, opts.repeatY ?? 1)
  }
  tex.needsUpdate = true
  return tex
}

/** 3×3 周期环绕绘制，保证笔触跨越边界时依然完美无缝平铺 */
function drawWrapped(
  x: number,
  y: number,
  margin: number,
  draw: (ox: number, oy: number) => void,
): void {
  draw(0, 0)
  const nearL = x < margin
  const nearR = x > TEX_SIZE - margin
  const nearT = y < margin
  const nearB = y > TEX_SIZE - margin
  if (nearL) draw(TEX_SIZE, 0)
  if (nearR) draw(-TEX_SIZE, 0)
  if (nearT) draw(0, TEX_SIZE)
  if (nearB) draw(0, -TEX_SIZE)
  if (nearL && nearT) draw(TEX_SIZE, TEX_SIZE)
  if (nearR && nearT) draw(-TEX_SIZE, TEX_SIZE)
  if (nearL && nearB) draw(TEX_SIZE, -TEX_SIZE)
  if (nearR && nearB) draw(-TEX_SIZE, -TEX_SIZE)
}

function finalizeMapSet(
  albedoSurface: CanvasSurface,
  height: Float32Array | null,
  rough: Float32Array | null,
  opts: {
    normalStrength?: number
    repeatX?: number
    repeatY?: number
    textures: THREE.Texture[]
  },
): BakedMapSet {
  const albedo = makeCanvasTexture(albedoSurface.canvas, {
    srgb: true,
    repeatX: opts.repeatX,
    repeatY: opts.repeatY,
  })
  opts.textures.push(albedo)

  let normal: THREE.CanvasTexture | null = null
  let normalCanvas: HTMLCanvasElement | null = null
  if (height) {
    normalCanvas = bakeNormalCanvasFromHeight(height, opts.normalStrength ?? 1.6)
    if (normalCanvas) {
      normal = makeCanvasTexture(normalCanvas, {
        srgb: false,
        repeatX: opts.repeatX,
        repeatY: opts.repeatY,
      })
      opts.textures.push(normal)
    }
  }

  let roughness: THREE.CanvasTexture | null = null
  if (rough) {
    const roughCanvas = bakeRoughnessCanvas(rough)
    if (roughCanvas) {
      roughness = makeCanvasTexture(roughCanvas, {
        srgb: false,
        repeatX: opts.repeatX,
        repeatY: opts.repeatY,
      })
      opts.textures.push(roughness)
    }
  }

  return { albedo, normal, roughness, normalCanvas }
}

// ============================================================================
// 16 种手工感程序化 PBR 材质烘焙器（256×256，复用暂存缓冲零 GC 抖动）
// ============================================================================

/** 1. 热带阳光金奶油沙滩：柔和风成涟漪 + 细密石英星点 + 暖贝壳微粒 */
function bakeSandMaps(
  textures: THREE.Texture[],
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    const vWave = v * 6 * TAU
    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x

      const warp = periodicFbm2(u, v, 4, 4, 11) * 2.9
      const rippleWave = Math.sin(u * 2 * TAU + vWave + warp) * 0.5 + 0.5
      const softRidge = smoothstep(0.12, 0.88, rippleWave)
      const grain = periodicNoise2D(u, v, 64, 64, 23)
      const micro = hash2i(x, y, 31)

      height[idx] = 0.42 + softRidge * 0.34 + grain * 0.16 + micro * 0.08

      // #e7c88d (231,200,141) -> #f4deb0 (244,222,176)
      const tone = softRidge * 0.62 + grain * 0.28 + micro * 0.1
      let r = 231 + 13 * tone
      let g = 200 + 22 * tone
      let b = 141 + 35 * tone
      let ro = 0.84 + (1 - softRidge) * 0.08 + grain * 0.04

      if (micro > 0.988) {
        r = 255
        g = 250
        b = 234
        ro = 0.34
      } else if (micro < 0.015) {
        r = 216
        g = 175
        b = 122
      }

      const p = idx << 2
      data[p] = r | 0
      data[p + 1] = g | 0
      data[p + 2] = b | 0
      data[p + 3] = 255
      rough[idx] = ro
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, rough, {
    normalStrength: 1.5,
    repeatX: 4,
    repeatY: 4,
    textures,
  })
}

/** 2. 热带海岛手绘草坪：温暖日光斑驳 + 柔和笔触草叶 */
function bakeGrassMaps(
  textures: THREE.Texture[],
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x

      const patch = periodicFbm3(u, v, 4, 4, 41)
      const tuft = periodicNoise2D(u, v, 32, 16, 47)
      const blade = periodicNoise2D(u, v, 64, 32, 53)

      const h = patch * 0.45 + tuft * 0.35 + blade * 0.2
      height[idx] = h

      // #3ea34a (62,163,74) -> #5ec95b (94,201,91)
      const t = patch * 0.65 + tuft * 0.25 + blade * 0.1
      let r = 62 + 32 * t
      let g = 163 + 38 * t
      let b = 74 + 17 * t
      if (patch > 0.68) {
        const sunAmt = smoothstep(0.68, 0.92, patch) * 0.35
        r += (134 - r) * sunAmt
        g += (218 - g) * sunAmt
        b += (92 - b) * sunAmt
      }

      const p = idx << 2
      data[p] = r | 0
      data[p + 1] = g | 0
      data[p + 2] = b | 0
      data[p + 3] = 255
      rough[idx] = 0.78 + (1 - h) * 0.14
    }
  }

  surface.ctx.putImageData(img, 0, 0)

  // 叠加柔和无缝手绘草叶笔触（Wind Waker / Nowsome 温暖手绘感）
  const ctx = surface.ctx
  ctx.lineCap = 'round'
  for (let i = 0; i < 150; i += 1) {
    const bx = hash2i(i, 1, 59) * TEX_SIZE
    const by = hash2i(i, 2, 59) * TEX_SIZE
    const len = 6 + hash2i(i, 3, 59) * 8
    const tilt = (hash2i(i, 4, 59) - 0.5) * 6
    const bright = hash2i(i, 5, 59)
    ctx.strokeStyle =
      bright > 0.55
        ? 'rgba(136, 222, 98, 0.38)'
        : bright > 0.22
          ? 'rgba(72, 178, 79, 0.34)'
          : 'rgba(42, 132, 58, 0.30)'
    ctx.lineWidth = 1.4 + hash2i(i, 6, 59) * 1.1

    drawWrapped(bx, by, 14, (ox, oy) => {
      ctx.beginPath()
      ctx.moveTo(bx + ox, by + oy)
      ctx.quadraticCurveTo(
        bx + ox + tilt * 0.4,
        by + oy - len * 0.55,
        bx + ox + tilt,
        by + oy - len,
      )
      ctx.stroke()
    })
  }

  return finalizeMapSet(surface, height, rough, {
    normalStrength: 1.25,
    repeatX: 3,
    repeatY: 3,
    textures,
  })
}

/** 3. 地中海暖白海岸灰泥墙：手工抹刀肌理 + 温和阳光暖度 */
function bakeStuccoMaps(
  textures: THREE.Texture[],
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x

      const wx = periodicNoise2D(u, v, 4, 4, 71) * 0.14
      const wy = periodicNoise2D(u, v, 4, 4, 73) * 0.14
      const uW = u + wx
      const vW = v + wy
      const trowel = periodicFbm2(uW >= 1 ? uW - 1 : uW, vW >= 1 ? vW - 1 : vW, 8, 8, 79)
      const fine = periodicNoise2D(u, v, 32, 32, 83)
      const grit = hash2i(x, y, 89)

      height[idx] = trowel * 0.65 + fine * 0.25 + grit * 0.1

      // #f0e6d4 (240,230,212) -> #fbf6ec (251,246,236)
      const t = trowel * 0.8 + fine * 0.2
      const p = idx << 2
      data[p] = (240 + 11 * t) | 0
      data[p + 1] = (230 + 16 * t) | 0
      data[p + 2] = (212 + 24 * t) | 0
      data[p + 3] = 255
      rough[idx] = 0.84 + (1 - trowel) * 0.08 + grit * 0.04
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, rough, {
    normalStrength: 1.15,
    repeatX: 2,
    repeatY: 2,
    textures,
  })
}

/** 4. 阳光赤陶圆筒瓦屋顶：清晰横向叠瓦层 + 圆弧瓦垄 + 深邃叠缝阴影与强法线 */
function bakeTerracottaRoofMaps(
  textures: THREE.Texture[],
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  const rows = 6
  const cols = 8
  const barrelLut = new Float32Array(TEX_SIZE)
  const valleyLut = new Float32Array(TEX_SIZE)
  const colIdxLut = new Uint8Array(TEX_SIZE)
  for (let x = 0; x < TEX_SIZE; x += 1) {
    const colF = (x * INV_SIZE) * cols
    const colIdx = (colF | 0) % cols
    const cf = colF - (colF | 0)
    colIdxLut[x] = colIdx
    barrelLut[x] = Math.sin(cf * Math.PI)
    valleyLut[x] = smoothstep(0.03, 0.18, cf) * smoothstep(0.03, 0.18, 1 - cf)
  }

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    const rowF = v * rows
    const rowIdx = (rowF | 0) % rows
    const rf = rowF - (rowF | 0)
    const lipShadow = smoothstep(0.0, 0.14, rf)
    const rowSlope = (0.45 + 0.55 * rf) * lipShadow
    const rowAo = 0.58 + 0.42 * lipShadow

    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x
      const barrel = barrelLut[x]
      const valley = valleyLut[x]
      const clayGrain = periodicFbm2(u, v, 16, 16, 101)
      const tileTint = hash2i(colIdxLut[x], rowIdx, 107)

      height[idx] = barrel * 0.62 * rowSlope + 0.18 * rowSlope + clayGrain * 0.08

      // #c95228 (201,82,40) -> #df6b3b (223,107,59)
      const t = barrel * 0.68 + tileTint * 0.32
      const ao = rowAo * (0.72 + 0.28 * valley)
      const gShift = (clayGrain - 0.5) * 14
      const r = (192 + 40 * t) * ao + gShift
      const g = (74 + 40 * t) * ao + gShift * 0.7
      const b = (34 + 28 * t) * ao + gShift * 0.5

      const p = idx << 2
      data[p] = r < 0 ? 0 : r > 255 ? 255 : r | 0
      data[p + 1] = g < 0 ? 0 : g > 255 ? 255 : g | 0
      data[p + 2] = b < 0 ? 0 : b > 255 ? 255 : b | 0
      data[p + 3] = 255
      rough[idx] = clamp01(0.62 + (1 - barrel) * 0.22 + (1 - lipShadow) * 0.12)
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, rough, {
    normalStrength: 2.35,
    repeatX: 2,
    repeatY: 2,
    textures,
  })
}

/** 5. 海岸海沫/鼠尾草绿鱼鳞瓦屋顶：交错弧形瓦片 + 叠层法线 */
function bakeSageRoofMaps(
  textures: THREE.Texture[],
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  const rows = 8
  const cols = 8

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    const rowF = v * rows
    const rowIdx = (rowF | 0) & 7
    const rf = rowF - (rowF | 0)
    const stagger = (rowIdx & 1) * 0.5
    const lipShadow = smoothstep(0.0, 0.16, rf)
    const rowAo = 0.64 + 0.36 * lipShadow

    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x
      const rawCol = u * cols + stagger
      const colIdx = (rawCol | 0) & 7
      const cf = rawCol - (rawCol | 0)

      const edgeX = Math.abs(cf - 0.5) * 2
      const curveLip = 1.0 - edgeX * edgeX * 0.22
      const inOverlap = rf < curveLip
      const activeRow = inOverlap ? rowIdx : (rowIdx + 1) & 7
      const activeCol = inOverlap
        ? colIdx
        : ((u * cols + (activeRow & 1) * 0.5) | 0) & 7

      const seamX = smoothstep(0.02, 0.11, cf < 1 - cf ? cf : 1 - cf)
      const tileVar = hash2i(activeCol, activeRow, 131)
      const grain = periodicNoise2D(u, v, 32, 16, 137)

      const dome = 1 - edgeX * edgeX * 0.3
      height[idx] = (0.35 + rf * 0.45) * dome * seamX + grain * 0.08

      // #357f73 (53,127,115) -> #489b8d (72,155,141)
      const t = clamp01(tileVar * 0.52 + rf * 0.35 + (1 - edgeX) * 0.18)
      const ao = rowAo * (0.76 + 0.24 * seamX)
      const gShift = (grain - 0.5) * 10
      const r = (53 + 29 * t) * ao + gShift
      const g = (127 + 39 * t) * ao + gShift
      const b = (115 + 37 * t) * ao + gShift

      const p = idx << 2
      data[p] = r < 0 ? 0 : r > 255 ? 255 : r | 0
      data[p + 1] = g < 0 ? 0 : g > 255 ? 255 : g | 0
      data[p + 2] = b < 0 ? 0 : b > 255 ? 255 : b | 0
      data[p + 3] = 255
      rough[idx] = clamp01(0.58 + (1 - lipShadow) * 0.22 + (1 - seamX) * 0.12)
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, rough, {
    normalStrength: 2.05,
    repeatX: 2,
    repeatY: 2,
    textures,
  })
}

/** 6. 航海暖石板蓝屋顶：交错石板瓦 + 清晰横纵凹槽与海风缎面光泽 */
function bakeSlateRoofMaps(
  textures: THREE.Texture[],
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  const rows = 8
  const cols = 6

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    const rowF = v * rows
    const rowIdx = (rowF | 0) & 7
    const rf = rowF - (rowF | 0)
    const stagger = (rowIdx & 1) * 0.5
    const bevelY = smoothstep(0.0, 0.12, rf) * smoothstep(0.0, 0.06, 1 - rf)
    const rowAo = 0.62 + 0.38 * bevelY

    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x
      const rawCol = u * cols + stagger
      const colIdx = (rawCol | 0) % cols
      const cf = rawCol - (rawCol | 0)

      const bevelX = smoothstep(0.0, 0.08, cf) * smoothstep(0.0, 0.08, 1 - cf)
      const strata = periodicNoise2D(u, v, 8, 64, 151)
      const tileVar = hash2i(colIdx, rowIdx, 157)

      height[idx] = (0.35 + rf * 0.45) * bevelX * bevelY + strata * 0.12

      // #396585 (57,101,133) -> #4c7ea1 (76,126,161)
      const t = tileVar * 0.55 + strata * 0.25 + rf * 0.2
      const ao = rowAo * (0.72 + 0.28 * bevelX)
      const p = idx << 2
      data[p] = ((57 + 31 * t) * ao) | 0
      data[p + 1] = ((101 + 38 * t) * ao) | 0
      data[p + 2] = ((133 + 42 * t) * ao) | 0
      data[p + 3] = 255
      rough[idx] = clamp01(0.52 + (1 - bevelY) * 0.24 + (1 - strata) * 0.12)
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, rough, {
    normalStrength: 1.9,
    repeatX: 2,
    repeatY: 2,
    textures,
  })
}

/** 7 & 8. 暖蜜色柚木栈道板 & 深雪松木梁：木板拼缝 + 流动木纹纤维 + 铁钉孔 + 法线 */
function bakeWoodMaps(
  textures: THREE.Texture[],
  variant: 'honey' | 'cedar',
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  const isHoney = variant === 'honey'
  const planks = isHoney ? 6 : 4
  const seedBase = isHoney ? 173 : 211

  // Honey teak: #c98c53 | Dark cedar: #7d5130
  const loR = isHoney ? 168 : 92
  const loG = isHoney ? 110 : 58
  const loB = isHoney ? 60 : 32
  const dR = (isHoney ? 216 : 142) - loR
  const dG = (isHoney ? 156 : 94) - loG
  const dB = (isHoney ? 98 : 56) - loB
  const baseRough = isHoney ? 0.62 : 0.68

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    const plankF = v * planks
    const plankIdx = (plankF | 0) % planks
    const pf = plankF - (plankF | 0)
    const plankTone = hash2i(plankIdx, 0, seedBase)
    const buttPos = 0.15 + hash2i(plankIdx, 3, seedBase) * 0.7
    const seamY = smoothstep(0.0, 0.075, pf) * smoothstep(0.0, 0.075, 1 - pf)
    const dyNail1 = (pf - 0.24) / planks
    const dyNail2 = (pf - 0.76) / planks
    const dyMinSq = dyNail1 * dyNail1 < dyNail2 * dyNail2 ? dyNail1 * dyNail1 : dyNail2 * dyNail2
    const canHitNailRow = dyMinSq < 0.00017
    const ringBase = (pf * 4.5 + plankIdx * 1.7) * TAU

    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x

      const ringWarp = periodicNoise2D(u, v, 2, 8, seedBase + 5) * 1.8 * TAU
      const grainRing = Math.sin(ringBase + ringWarp) * 0.5 + 0.5
      const fiber = periodicNoise2D(u, v, 8, 64, seedBase + 11)
      const fineFiber = periodicNoise2D(u, v, 16, 128, seedBase + 17)

      let duButt = Math.abs(u - buttPos)
      if (duButt > 0.5) duButt = 1 - duButt
      const seamX = smoothstep(0.004, 0.015, duButt)

      let nailMask = 0
      if (canHitNailRow && duButt < 0.06) {
        let duN = Math.abs(duButt - 0.036)
        const dSq = duN * duN + dyMinSq
        if (dSq < 0.000169) {
          nailMask = smoothstep(0.013, 0.004, Math.sqrt(dSq))
        }
      }

      const woodVal = grainRing * 0.42 + fiber * 0.36 + fineFiber * 0.22
      const groove = seamY * seamX
      height[idx] = clamp01(
        (0.55 + woodVal * 0.32) * (0.28 + 0.72 * groove) - nailMask * 0.35,
      )

      const t = woodVal * 0.68 + plankTone * 0.32
      const ao = 0.44 + 0.56 * groove
      let r = (loR + dR * t) * ao
      let g = (loG + dG * t) * ao
      let b = (loB + dB * t) * ao

      if (nailMask > 0.01) {
        const nm = nailMask * 0.85
        r += (46 - r) * nm
        g += (34 - g) * nm
        b += (26 - b) * nm
      }

      const p = idx << 2
      data[p] = r | 0
      data[p + 1] = g | 0
      data[p + 2] = b | 0
      data[p + 3] = 255
      rough[idx] = clamp01(baseRough + (1 - woodVal) * 0.16 + (1 - groove) * 0.18)
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, rough, {
    normalStrength: isHoney ? 1.85 : 2.0,
    repeatX: 2,
    repeatY: 2,
    textures,
  })
}

/** 9. 椰子树环纹树干：水平堆叠叶痕环节 + 纵向纤维肌理 + 强法线凹凸 */
function bakePalmBarkMaps(
  textures: THREE.Texture[],
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  const rings = 10
  const waveLut = new Float32Array(TEX_SIZE)
  for (let x = 0; x < TEX_SIZE; x += 1) {
    waveLut[x] = Math.sin(x * INV_SIZE * TAU * 2) * 0.14
  }

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    const vRings = v * rings + rings
    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x

      const wave = waveLut[x] + (periodicNoise2D(u, v, 4, 8, 239) - 0.5) * 0.25
      const ringF = (vRings + wave) % rings
      const ringIdx = ringF | 0
      const rf = ringF - ringIdx

      const groove = smoothstep(0.0, 0.16, rf)
      const lipHighlight = smoothstep(0.74, 0.96, rf)
      const fibers = periodicNoise2D(u, v, 64, 8, 241)
      const ringTone = hash2i(ringIdx, 1, 251)

      height[idx] = (0.32 + rf * 0.48) * (0.35 + 0.65 * groove) + fibers * 0.18

      // #6f4c30 (111,76,48) -> #9c714c (156,113,76)
      const t = rf * 0.45 + fibers * 0.35 + ringTone * 0.2
      const ao = 0.56 + 0.44 * groove
      const r = (111 + 53 * t) * ao + lipHighlight * 18
      const g = (76 + 45 * t) * ao + lipHighlight * 14
      const b = (48 + 34 * t) * ao + lipHighlight * 10

      const p = idx << 2
      data[p] = r > 255 ? 255 : r | 0
      data[p + 1] = g > 255 ? 255 : g | 0
      data[p + 2] = b > 255 ? 255 : b | 0
      data[p + 3] = 255
      rough[idx] = 0.84 + (1 - fibers) * 0.1
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, rough, {
    normalStrength: 2.25,
    repeatX: 1,
    repeatY: 3,
    textures,
  })
}

/** 10. 热带椰树羽状叶：温润翡翠绿羽叶 + 柔和自然叶脉肌理（告别刺眼浅绿斑马纹） */
function bakePalmFrondMaps(
  textures: THREE.Texture[],
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  const distMidLut = new Float32Array(TEX_SIZE)
  const midribLut = new Float32Array(TEX_SIZE)
  for (let x = 0; x < TEX_SIZE; x += 1) {
    const dm = Math.abs(x * INV_SIZE - 0.5) * 2
    distMidLut[x] = dm
    midribLut[x] = smoothstep(0.095, 0.0, dm)
  }

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    const vPhase = v * 20 * TAU
    // 叶基略深沉、叶梢略受暖阳提亮
    const tipWarmth = smoothstep(0.18, 0.96, 1 - v) * 0.24

    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x

      const distMid = distMidLut[x]
      const midrib = midribLut[x]
      const organicWarp = (periodicNoise2D(u, v, 4, 8, 263) - 0.5) * 0.45
      const chevronPhase = vPhase - distMid * 3.0 * TAU + organicWarp
      const leafletWave = Math.sin(chevronPhase) * 0.5 + 0.5
      // 柔和的羽叶明暗过渡，避免高对比斑马条纹
      const leafletShade = 0.3 + 0.42 * smoothstep(0.12, 0.88, leafletWave)
      const fineVein = Math.sin(chevronPhase * 2.0) * 0.5 + 0.5
      const macroTone = periodicFbm2(u, v, 4, 8, 269)

      height[idx] = clamp01(
        0.42 + midrib * 0.36 + leafletShade * 0.2 + fineVein * 0.05,
      )

      // 深邃热带翡翠绿 #2f842a (47,132,42) -> 暖阳润绿 #4eb53b (78,181,59)
      const t = clamp01(
        leafletShade * 0.52 + tipWarmth + macroTone * 0.26 + distMid * 0.08,
      )
      let r = 38 + 44 * t
      let g = 114 + 68 * t
      let b = 36 + 24 * t
      // 温润暖翠中脉（不再过曝发白）
      if (midrib > 0.01) {
        const m = midrib * 0.72
        r += (104 - r) * m
        g += (194 - g) * m
        b += (68 - b) * m
      }

      const p = idx << 2
      data[p] = r | 0
      data[p + 1] = g | 0
      data[p + 2] = b | 0
      data[p + 3] = 255
      rough[idx] = clamp01(0.56 + (1 - leafletShade) * 0.16 - midrib * 0.06)
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, rough, {
    normalStrength: 1.35,
    repeatX: 1,
    repeatY: 1,
    textures,
  })
}

/** 11. 热带灌木丛树冠：重叠手绘润泽深翠叶片 + 柔和暖阳叶尖 */
function bakeFoliageMaps(
  textures: THREE.Texture[],
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const ctx = surface.ctx

  ctx.fillStyle = '#1d5a2b'
  ctx.fillRect(0, 0, TEX_SIZE, TEX_SIZE)

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x
      const clump = periodicFbm2(u, v, 8, 8, 281)
      height[idx] = clump * 0.55
      rough[idx] = 0.62 + (1 - clump) * 0.16
    }
  }

  // 分 3 层绘制无缝平铺手绘叶片（深影翠 -> 浓郁热植绿 -> 暖阳翡翠叶尖）
  const leafCount = 170
  for (let i = 0; i < leafCount; i += 1) {
    const layer = i / leafCount
    const cx = hash2i(i, 1, 293) * TEX_SIZE
    const cy = hash2i(i, 2, 293) * TEX_SIZE
    const rx = 7 + hash2i(i, 3, 293) * 9
    const ry = 4.5 + hash2i(i, 4, 293) * 5.5
    const rot = hash2i(i, 5, 293) * TAU

    const fill =
      layer < 0.34 ? '#256f34' : layer < 0.72 ? '#318e42' : '#47aa48'
    const vein =
      layer < 0.72
        ? 'rgba(102, 186, 92, 0.18)'
        : 'rgba(136, 212, 104, 0.24)'

    drawWrapped(cx, cy, 20, (ox, oy) => {
      ctx.save()
      ctx.translate(cx + ox, cy + oy)
      ctx.rotate(rot)
      ctx.fillStyle = fill
      ctx.beginPath()
      ctx.ellipse(0, 0, rx, ry, 0, 0, TAU)
      ctx.fill()

      ctx.strokeStyle = vein
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(-rx * 0.65, 0)
      ctx.lineTo(rx * 0.65, 0)
      ctx.stroke()
      ctx.restore()
    })

    const rMax = Math.ceil(rx)
    const invR2 = 1 / (rx * rx)
    const cxI = Math.round(cx)
    const cyI = Math.round(cy)
    const boost = 0.25 + layer * 0.45
    const leafRough = 0.56 + (1 - layer) * 0.14
    for (let dy = -rMax; dy <= rMax; dy += 1) {
      const pyOff = ((cyI + dy) & TEX_MASK) * TEX_SIZE
      const dy2 = dy * dy
      for (let dx = -rMax; dx <= rMax; dx += 1) {
        const d2 = (dx * dx + dy2) * invR2
        if (d2 < 1) {
          const idx = pyOff + ((cxI + dx) & TEX_MASK)
          const bump = (1 - d2) * boost
          if (bump > height[idx]) {
            height[idx] = bump > 1 ? 1 : bump
            rough[idx] = leafRough
          }
        }
      }
    }
  }

  return finalizeMapSet(surface, height, rough, {
    normalStrength: 1.5,
    repeatX: 2,
    repeatY: 2,
    textures,
  })
}

/** 12. 海岸苔藓石灰岩/珊瑚礁岩：温润礁石质感 + 细密多孔气孔 + 淡海苔点缀 */
function bakeCoralRockMaps(
  textures: THREE.Texture[],
  height: Float32Array,
  rough: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x

      const macro = periodicFbm3(u, v, 4, 4, 311)
      const detail = periodicNoise2D(u, v, 32, 32, 313)
      const poreNoise = periodicNoise2D(u, v, 64, 64, 317)
      const pore = smoothstep(0.24, 0.08, poreNoise)
      const moss = smoothstep(0.62, 0.84, periodicFbm2(u, v, 8, 8, 331))

      height[idx] = clamp01(macro * 0.62 + detail * 0.26 - pore * 0.34 + 0.12)

      // #5e7675 (94,118,117) -> #7a8d89 (122,141,137)
      const t = macro * 0.72 + detail * 0.28
      let r = 94 + 40 * t
      let g = 118 + 34 * t
      let b = 117 + 30 * t
      if (moss > 0.001) {
        const m = moss * 0.42
        r += (84 - r) * m
        g += (130 - g) * m
        b += (98 - b) * m
      }
      const poreAo = 1 - pore * 0.32
      const p = idx << 2
      data[p] = (r * poreAo) | 0
      data[p + 1] = (g * poreAo) | 0
      data[p + 2] = (b * poreAo) | 0
      data[p + 3] = 255
      rough[idx] = clamp01(0.72 + pore * 0.22 + (1 - macro) * 0.12)
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, rough, {
    normalStrength: 1.95,
    repeatX: 2,
    repeatY: 2,
    textures,
  })
}

/** 13 & 14. 船体乳白玻璃钢 & 薄荷松石船体饰条：游艇级海面微光漆面 */
function bakeBoatPaintMaps(
  textures: THREE.Texture[],
  variant: 'hull' | 'trim',
  height: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  const isHull = variant === 'hull'
  const seed = isHull ? 353 : 367
  const r0 = isHull ? 240 : 58
  const g0 = isHull ? 244 : 184
  const b0 = isHull ? 243 : 158
  const dR = (isHull ? 251 : 78) - r0
  const dG = (isHull ? 252 : 212) - g0
  const dB = (isHull ? 250 : 185) - b0

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    const strake = Math.sin(v * TAU * 8) * 0.5 + 0.5
    const hBase = 0.5 + (strake - 0.5) * 0.08
    const strakeWeight = strake * (isHull ? 0.3 : 0.35)
    const sheenWeight = isHull ? 0.7 : 0.65

    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x

      const sheen = periodicNoise2D(u, v, 4, 8, seed)
      const micro = periodicNoise2D(u, v, 32, 32, seed + 7)
      height[idx] = hBase + (micro - 0.5) * 0.05

      const t = sheen * sheenWeight + strakeWeight
      const p = idx << 2
      data[p] = (r0 + dR * t) | 0
      data[p + 1] = (g0 + dG * t) | 0
      data[p + 2] = (b0 + dB * t) | 0
      data[p + 3] = 255
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, null, {
    normalStrength: 0.35,
    repeatX: 1,
    repeatY: 1,
    textures,
  })
}

/** 15. 阳光暖帆布：亚麻经纬织纹 + 横向缝线拼接 */
function bakeSailClothMaps(
  textures: THREE.Texture[],
  height: Float32Array,
): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  const panels = 4
  const warpLut = new Float32Array(TEX_SIZE)
  for (let x = 0; x < TEX_SIZE; x += 1) {
    warpLut[x] = Math.sin(x * INV_SIZE * TAU * 64) * 0.5 + 0.5
  }

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const v = y * INV_SIZE
    const rowOff = y * TEX_SIZE
    const pf = (v * panels) % 1
    const edgeDist = pf < 1 - pf ? pf : 1 - pf
    const nearSeam = smoothstep(0.045, 0.0, edgeDist)
    const weft = Math.sin(v * TAU * 64) * 0.5 + 0.5
    const seamBlend = nearSeam * 0.45

    for (let x = 0; x < TEX_SIZE; x += 1) {
      const u = x * INV_SIZE
      const idx = rowOff + x

      const weave = (warpLut[x] + weft) * 0.5
      const stitch = nearSeam > 0.35 && ((x >> 2) & 1) === 0 ? nearSeam * 0.5 : 0
      const sunTone = periodicNoise2D(u, v, 4, 4, 389)

      height[idx] = 0.45 + weave * 0.25 + nearSeam * 0.2 - stitch * 0.15

      // #fff7e8 (255,247,232) 暖白帆布
      const t = sunTone * 0.6 + weave * 0.4
      let r = 243 + 12 * t
      let g = 232 + 17 * t
      let b = 211 + 26 * t
      if (seamBlend > 0.02) {
        r += (224 - r) * seamBlend
        g += (208 - g) * seamBlend
        b += (182 - b) * seamBlend
      }

      const p = idx << 2
      data[p] = r | 0
      data[p + 1] = g | 0
      data[p + 2] = b | 0
      data[p + 3] = 255
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, height, null, {
    normalStrength: 0.9,
    repeatX: 2,
    repeatY: 2,
    textures,
  })
}

/** 16. 暖琥珀发光灯笼玻璃：柔暖中心灯芯光晕 + 细密竖棱玻璃折射感 */
function bakeLanternGlowMaps(textures: THREE.Texture[]): BakedMapSet | null {
  const surface = createSurface()
  if (!surface) return null
  const img = surface.ctx.createImageData(TEX_SIZE, TEX_SIZE)
  const data = img.data

  const fluteLut = new Float32Array(TEX_SIZE)
  for (let x = 0; x < TEX_SIZE; x += 1) {
    fluteLut[x] = (Math.sin(x * INV_SIZE * TAU * 12) * 0.5 + 0.5) * 0.22
  }

  for (let y = 0; y < TEX_SIZE; y += 1) {
    const dy = (y * INV_SIZE - 0.5) * 2
    const core = clamp01(1 - dy * dy * 0.72) * 0.78
    const rowOff = y * TEX_SIZE
    for (let x = 0; x < TEX_SIZE; x += 1) {
      const t = core + fluteLut[x]
      const p = (rowOff + x) << 2
      // #f5a638 -> #ffcf6e -> #fff4c9
      data[p] = (248 + 7 * t) | 0
      data[p + 1] = (178 + 66 * t) | 0
      data[p + 2] = (72 + 128 * t) | 0
      data[p + 3] = 255
    }
  }

  surface.ctx.putImageData(img, 0, 0)
  return finalizeMapSet(surface, null, null, {
    repeatX: 1,
    repeatY: 1,
    textures,
  })
}

// ============================================================================
// 材质库组装（含 Node/SSR 无 DOM 安全兜底）
// ============================================================================

function buildStandardMaterial(
  maps: BakedMapSet | null,
  params: {
    fallbackColor: string
    fallbackRoughness: number
    metalness?: number
    normalScale?: number
    envMapIntensity?: number
    side?: THREE.Side
    emissive?: string
    emissiveIntensity?: number
    useAlbedoAsEmissiveMap?: boolean
  },
): THREE.MeshStandardMaterial {
  const hasAlbedo = Boolean(maps?.albedo)
  const hasRough = Boolean(maps?.roughness)
  return new THREE.MeshStandardMaterial({
    color: hasAlbedo ? 0xffffff : params.fallbackColor,
    map: maps?.albedo ?? null,
    normalMap: maps?.normal ?? null,
    normalScale:
      maps?.normal && params.normalScale !== undefined
        ? new THREE.Vector2(params.normalScale, params.normalScale)
        : new THREE.Vector2(0.7, 0.7),
    roughnessMap: maps?.roughness ?? null,
    roughness: hasRough ? 1.0 : params.fallbackRoughness,
    metalness: params.metalness ?? 0.0,
    envMapIntensity: params.envMapIntensity ?? 0.75,
    side: params.side ?? THREE.FrontSide,
    emissive: params.emissive
      ? new THREE.Color(params.emissive)
      : new THREE.Color(0x000000),
    emissiveIntensity: params.emissiveIntensity ?? 0,
    emissiveMap:
      params.useAlbedoAsEmissiveMap && maps?.albedo ? maps.albedo : null,
  })
}

export function createAtollMaterialLibrary(): AtollMaterialLibrary {
  const textures: THREE.Texture[] = []
  const bakeEnabled = canBakeCanvas()

  let sandMaps: BakedMapSet | null = null
  let grassMaps: BakedMapSet | null = null
  let stuccoMaps: BakedMapSet | null = null
  let terracottaMaps: BakedMapSet | null = null
  let sageMaps: BakedMapSet | null = null
  let slateMaps: BakedMapSet | null = null
  let woodMaps: BakedMapSet | null = null
  let darkWoodMaps: BakedMapSet | null = null
  let palmBarkMaps: BakedMapSet | null = null
  let palmFrondMaps: BakedMapSet | null = null
  let foliageMaps: BakedMapSet | null = null
  let coralRockMaps: BakedMapSet | null = null
  let boatHullMaps: BakedMapSet | null = null
  let boatTrimMaps: BakedMapSet | null = null
  let sailClothMaps: BakedMapSet | null = null
  let lanternMaps: BakedMapSet | null = null

  if (bakeEnabled) {
    const scratchH = new Float32Array(TEX_PIXELS)
    const scratchR = new Float32Array(TEX_PIXELS)
    sandMaps = bakeSandMaps(textures, scratchH, scratchR)
    grassMaps = bakeGrassMaps(textures, scratchH, scratchR)
    stuccoMaps = bakeStuccoMaps(textures, scratchH, scratchR)
    terracottaMaps = bakeTerracottaRoofMaps(textures, scratchH, scratchR)
    sageMaps = bakeSageRoofMaps(textures, scratchH, scratchR)
    slateMaps = bakeSlateRoofMaps(textures, scratchH, scratchR)
    woodMaps = bakeWoodMaps(textures, 'honey', scratchH, scratchR)
    darkWoodMaps = bakeWoodMaps(textures, 'cedar', scratchH, scratchR)
    palmBarkMaps = bakePalmBarkMaps(textures, scratchH, scratchR)
    palmFrondMaps = bakePalmFrondMaps(textures, scratchH, scratchR)
    foliageMaps = bakeFoliageMaps(textures, scratchH, scratchR)
    coralRockMaps = bakeCoralRockMaps(textures, scratchH, scratchR)
    boatHullMaps = bakeBoatPaintMaps(textures, 'hull', scratchH)
    boatTrimMaps = bakeBoatPaintMaps(textures, 'trim', scratchH)
    sailClothMaps = bakeSailClothMaps(textures, scratchH)
    lanternMaps = bakeLanternGlowMaps(textures)
  }

  // 供外部连续地形独立平铺（如 repeat 36×36）而不影响 mats.sand.normalMap 的 repeat
  let sandNormalMap: THREE.CanvasTexture | null = null
  if (sandMaps?.normalCanvas) {
    sandNormalMap = makeCanvasTexture(sandMaps.normalCanvas, {
      srgb: false,
      repeatX: 1,
      repeatY: 1,
      anisotropy: 4,
    })
    textures.push(sandNormalMap)
  }

  const sand = buildStandardMaterial(sandMaps, {
    fallbackColor: '#edd39f',
    fallbackRoughness: 0.88,
    normalScale: 0.55,
    envMapIntensity: 0.62,
  })

  const grass = buildStandardMaterial(grassMaps, {
    fallbackColor: '#4eb652',
    fallbackRoughness: 0.84,
    normalScale: 0.5,
    envMapIntensity: 0.55,
  })

  const stucco = buildStandardMaterial(stuccoMaps, {
    fallbackColor: '#fbf6ec',
    fallbackRoughness: 0.88,
    normalScale: 0.45,
    envMapIntensity: 0.52,
  })

  const terracottaRoof = buildStandardMaterial(terracottaMaps, {
    fallbackColor: '#d45e31',
    fallbackRoughness: 0.72,
    normalScale: 0.95,
    envMapIntensity: 0.72,
  })

  const sageRoof = buildStandardMaterial(sageMaps, {
    fallbackColor: '#3f8d80',
    fallbackRoughness: 0.68,
    normalScale: 0.85,
    envMapIntensity: 0.78,
  })

  const slateRoof = buildStandardMaterial(slateMaps, {
    fallbackColor: '#437193',
    fallbackRoughness: 0.62,
    normalScale: 0.8,
    envMapIntensity: 0.88,
  })

  const wood = buildStandardMaterial(woodMaps, {
    fallbackColor: '#c98c53',
    fallbackRoughness: 0.72,
    normalScale: 0.75,
    envMapIntensity: 0.72,
  })

  const darkWood = buildStandardMaterial(darkWoodMaps, {
    fallbackColor: '#7d5130',
    fallbackRoughness: 0.76,
    normalScale: 0.85,
    envMapIntensity: 0.65,
  })

  const palmBark = buildStandardMaterial(palmBarkMaps, {
    fallbackColor: '#865e3e',
    fallbackRoughness: 0.88,
    normalScale: 0.95,
    envMapIntensity: 0.45,
  })

  const palmFrond = buildStandardMaterial(palmFrondMaps, {
    fallbackColor: '#3f9c32',
    fallbackRoughness: 0.64,
    normalScale: 0.6,
    envMapIntensity: 0.48,
    side: THREE.DoubleSide,
  })

  const foliage = buildStandardMaterial(foliageMaps, {
    fallbackColor: '#2d853d',
    fallbackRoughness: 0.66,
    normalScale: 0.62,
    envMapIntensity: 0.5,
  })

  const coralRock = buildStandardMaterial(coralRockMaps, {
    fallbackColor: '#6c817f',
    fallbackRoughness: 0.82,
    normalScale: 0.85,
    envMapIntensity: 0.64,
  })

  const boatHull = buildStandardMaterial(boatHullMaps, {
    fallbackColor: '#f7f9f8',
    fallbackRoughness: 0.18,
    metalness: 0.06,
    normalScale: 0.16,
    envMapIntensity: 1.4,
  })

  const boatTrim = buildStandardMaterial(boatTrimMaps, {
    fallbackColor: '#43c6ac',
    fallbackRoughness: 0.24,
    metalness: 0.08,
    normalScale: 0.16,
    envMapIntensity: 1.3,
  })

  const sailCloth = buildStandardMaterial(sailClothMaps, {
    fallbackColor: '#fff7e8',
    fallbackRoughness: 0.82,
    normalScale: 0.4,
    envMapIntensity: 0.5,
    side: THREE.DoubleSide,
  })

  const lanternGlow = buildStandardMaterial(lanternMaps, {
    fallbackColor: '#ffcf6e',
    fallbackRoughness: 0.22,
    metalness: 0.05,
    envMapIntensity: 1.1,
    emissive: '#ffaa33',
    emissiveIntensity: 1.35,
    useAlbedoAsEmissiveMap: true,
  })

  const materials: THREE.Material[] = [
    sand,
    grass,
    stucco,
    terracottaRoof,
    sageRoof,
    slateRoof,
    wood,
    darkWood,
    palmBark,
    palmFrond,
    foliage,
    coralRock,
    boatHull,
    boatTrim,
    sailCloth,
    lanternGlow,
  ]

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const tex of textures) tex.dispose()
    for (const mat of materials) mat.dispose()
  }

  return {
    sand,
    grass,
    stucco,
    terracottaRoof,
    sageRoof,
    slateRoof,
    wood,
    darkWood,
    palmBark,
    palmFrond,
    foliage,
    coralRock,
    boatHull,
    boatTrim,
    sailCloth,
    lanternGlow,
    sandNormalMap,
    textures,
    materials,
    dispose,
  }
}

// ============================================================================
// 程序化 PMREM 热带海天 IBL 反射环境贴图
// ============================================================================

const PMREM_SKY_VS = /* glsl */ `
varying vec3 vLocalDir;
void main() {
  vLocalDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`

const PMREM_SKY_FS = /* glsl */ `
uniform vec3 uZenithColor;
uniform vec3 uHorizonColor;
uniform vec3 uOceanMid;
uniform vec3 uOceanDeep;
uniform vec3 uSunColor;
uniform vec3 uSunDir;
uniform float uSunPower;

varying vec3 vLocalDir;

void main() {
  vec3 dir = normalize(vLocalDir);
  float y = dir.y;

  vec3 col;
  if (y >= 0.0) {
    float t = pow(y, 0.56);
    col = mix(uHorizonColor, uZenithColor, t);
    // 柔和高空暖云散射增益，丰富 PBR 漫反射与镜面层次
    float cloudBand = smoothstep(0.12, 0.45, y) * smoothstep(0.88, 0.45, y);
    col += mix(uHorizonColor, vec3(1.0), 0.35) * cloudBand * 0.14;
  } else {
    // 下半球海洋绿松石 -> 深蓝宝石反射弹光，避免船底与屋檐背光发灰发死
    float d = pow(-y, 0.62);
    vec3 oceanGrad = mix(uOceanMid, uOceanDeep, d);
    col = mix(uHorizonColor, oceanGrad, smoothstep(0.0, 0.22, -y));
  }

  float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
  float sunHalo = pow(sunDot, 10.0) * 0.55 + pow(sunDot, 48.0) * 1.15;
  float sunDisc = smoothstep(0.992, 0.9985, sunDot) * 4.2;
  float aboveHorizon = smoothstep(-0.08, 0.06, y);
  col += uSunColor * (sunHalo + sunDisc) * uSunPower * aboveHorizon;

  gl_FragColor = vec4(col, 1.0);
}
`

export function createSkyEnvironmentTexture(
  renderer: THREE.WebGLRenderer,
  mood: WorldMood,
  biome?: FisheryBiomeOverride | null,
): THREE.Texture {
  const spec = resolveWorldAtmosphere(mood, biome ?? null)
  const sunDir = new THREE.Vector3(
    spec.sunDir[0],
    spec.sunDir[1],
    spec.sunDir[2],
  ).normalize()

  const envScene = new THREE.Scene()
  const geo = new THREE.SphereGeometry(40, 32, 20)
  const mat = new THREE.ShaderMaterial({
    vertexShader: PMREM_SKY_VS,
    fragmentShader: PMREM_SKY_FS,
    side: THREE.BackSide,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      uZenithColor: { value: new THREE.Color(spec.skyZenith) },
      uHorizonColor: { value: new THREE.Color(spec.skyHorizon) },
      uOceanMid: { value: new THREE.Color(spec.waterMid) },
      uOceanDeep: { value: new THREE.Color(spec.waterDeep) },
      uSunColor: { value: new THREE.Color(spec.sunColor) },
      uSunDir: { value: sunDir },
      uSunPower: { value: mood === 'night' ? 0.52 : mood === 'sunset' ? 1.25 : 1.08 },
    },
  })

  const skyMesh = new THREE.Mesh(geo, mat)
  envScene.add(skyMesh)

  const pmrem = new THREE.PMREMGenerator(renderer)
  const renderTarget = pmrem.fromScene(envScene, 0.025)

  geo.dispose()
  mat.dispose()
  pmrem.dispose()

  const envTex = renderTarget.texture
  let disposed = false
  const origDispose = envTex.dispose.bind(envTex)
  envTex.dispose = () => {
    if (disposed) return
    disposed = true
    renderTarget.dispose()
    origDispose()
  }

  return envTex
}

// ============================================================================
// 无缝海天渐变天空穹顶（radius = 260，与 FogExp2 零接缝融合）
// ============================================================================

const SKY_DOME_VS = /* glsl */ `
varying vec3 vWorldDir;
void main() {
  vWorldDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`

const SKY_DOME_FS = /* glsl */ `
uniform vec3 uZenithColor;
uniform vec3 uHorizonColor;
uniform vec3 uSunColor;
uniform vec3 uSunDir;
uniform vec3 uCloudTint;
// x: sunGlowStrength, y: sunDiscBoost, z: cloudOpacity, w: starOpacity
uniform vec4 uMoodParams;

varying vec3 vWorldDir;

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float vNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float cloudFbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    v += a * vNoise(p);
    p = rot * p * 2.04 + vec2(1.7, 3.1);
    a *= 0.5;
  }
  return v;
}

void main() {
  vec3 dir = normalize(vWorldDir);
  float elev = max(dir.y, 0.0);

  // 地平线以下与地平线处严格锁定 uHorizonColor，确保与 FogExp2 海天零接缝！
  float lift = smoothstep(0.015, 0.16, elev);
  float zenithT = pow(elev, 0.60);
  vec3 midSky = mix(uHorizonColor, uZenithColor, 0.36);
  vec3 col = mix(uHorizonColor, midSky, lift);
  col = mix(col, uZenithColor, zenithT);

  // 太阳/月亮光晕与柔和光盘（地平线边缘平滑淡出，不破坏海天接缝）
  vec3 sunN = normalize(uSunDir);
  float sunDot = max(dot(dir, sunN), 0.0);
  float horizonGuard = smoothstep(0.015, 0.09, dir.y);
  float wideScatter = pow(sunDot, 5.0) * 0.34 + pow(sunDot, 22.0) * 0.42;
  float sunDisc = smoothstep(0.9968, 0.9992, sunDot) * uMoodParams.y;
  col += uSunColor * (wideScatter * uMoodParams.x + sunDisc) * horizonGuard;

  // 热带高空手绘柔云（近地平线自然消隐，保持地平线纯净无缝）
  if (uMoodParams.z > 0.01 && dir.y > 0.04) {
    vec2 cloudUv = dir.xz / (dir.y + 0.28) * 1.45;
    float c1 = cloudFbm(cloudUv + vec2(0.4, -0.2));
    float c2 = cloudFbm(cloudUv * 2.1 + vec2(-1.3, 0.9));
    float cloudShape = smoothstep(0.52, 0.78, c1 * 0.72 + c2 * 0.28);
    float cloudFade = smoothstep(0.06, 0.26, dir.y) * smoothstep(0.95, 0.55, dir.y);
    vec3 litCloud = mix(uCloudTint, uSunColor * 1.15, pow(sunDot, 4.0) * 0.45);
    col = mix(col, litCloud, cloudShape * cloudFade * uMoodParams.z);
  }

  // 荧光夜海繁星穹顶
  if (uMoodParams.w > 0.01 && dir.y > 0.12) {
    vec2 starGrid = floor((dir.xz / (dir.y + 0.45)) * 135.0);
    float rnd = hash21(starGrid);
    float star = smoothstep(0.9935, 0.9995, rnd);
    float starMask = smoothstep(0.14, 0.46, dir.y);
    vec3 starColor = mix(vec3(0.78, 0.92, 1.0), vec3(1.0, 0.95, 0.82), fract(rnd * 97.3));
    col += starColor * star * starMask * uMoodParams.w * 1.35;
  }

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`

function moodSkyParams(mood: WorldMood): {
  params: [number, number, number, number]
  cloudTint: string
} {
  if (mood === 'sunset') {
    return {
      params: [0.95, 2.2, 0.34, 0.0],
      cloudTint: '#ffd6b0',
    }
  }
  if (mood === 'night') {
    return {
      params: [0.35, 1.55, 0.08, 0.9],
      cloudTint: '#3b648c',
    }
  }
  return {
    params: [0.52, 1.75, 0.28, 0.0],
    cloudTint: '#fffdf7',
  }
}

export function createSkyDomeMesh(
  mood: WorldMood,
  initialBiome?: FisheryBiomeOverride | null,
): {
  mesh: THREE.Mesh
  setMood: (mood: WorldMood, biome?: FisheryBiomeOverride | null) => void
  setCustomColors: (zenith: string, horizon: string, sunColor?: string) => void
  dispose: () => void
} {
  const initialSpec = resolveWorldAtmosphere(mood, initialBiome ?? null)
  const initialMeta = moodSkyParams(mood)
  const initStars = Math.max(initialMeta.params[3], initialSpec.starOpacity)

  const geometry = new THREE.SphereGeometry(260, 48, 32)
  const material = new THREE.ShaderMaterial({
    vertexShader: SKY_DOME_VS,
    fragmentShader: SKY_DOME_FS,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    toneMapped: true,
    uniforms: {
      uZenithColor: { value: new THREE.Color(initialSpec.skyZenith) },
      uHorizonColor: { value: new THREE.Color(initialSpec.skyHorizon) },
      uSunColor: { value: new THREE.Color(initialSpec.sunColor) },
      uSunDir: {
        value: new THREE.Vector3(
          initialSpec.sunDir[0],
          initialSpec.sunDir[1],
          initialSpec.sunDir[2],
        ).normalize(),
      },
      uCloudTint: { value: new THREE.Color(initialBiome ? initialSpec.hemiSky : initialMeta.cloudTint) },
      uMoodParams: {
        value: new THREE.Vector4(
          initialMeta.params[0],
          initialMeta.params[1],
          initialMeta.params[2],
          initStars,
        ),
      },
    },
  })

  const mesh = new THREE.Mesh(geometry, material)
  mesh.name = 'atoll-sky-dome'
  mesh.renderOrder = -10
  mesh.frustumCulled = false

  const setMood = (
    nextMood: WorldMood,
    biome?: FisheryBiomeOverride | null,
  ): void => {
    const spec = resolveWorldAtmosphere(nextMood, biome ?? null)
    const meta = moodSkyParams(nextMood)
    const stars = Math.max(meta.params[3], spec.starOpacity)
    const cloudOpacity =
      biome && (biome.fogDensity ?? 0) >= 0.006
        ? Math.max(meta.params[2], 0.36)
        : stars > 0.5
          ? Math.min(meta.params[2], 0.14)
          : meta.params[2]
    material.uniforms.uZenithColor.value.set(spec.skyZenith)
    material.uniforms.uHorizonColor.value.set(spec.skyHorizon)
    material.uniforms.uSunColor.value.set(spec.sunColor)
    material.uniforms.uSunDir.value
      .set(spec.sunDir[0], spec.sunDir[1], spec.sunDir[2])
      .normalize()
    material.uniforms.uCloudTint.value.set(biome ? spec.hemiSky : meta.cloudTint)
    material.uniforms.uMoodParams.value.set(
      meta.params[0],
      meta.params[1],
      cloudOpacity,
      stars,
    )
  }

  const setCustomColors = (
    zenith: string,
    horizon: string,
    sunColor?: string,
  ): void => {
    material.uniforms.uZenithColor.value.set(zenith)
    material.uniforms.uHorizonColor.value.set(horizon)
    if (sunColor) material.uniforms.uSunColor.value.set(sunColor)
  }

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    geometry.dispose()
    material.dispose()
  }

  return { mesh, setMood, setCustomColors, dispose }
}
