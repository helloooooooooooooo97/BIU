/**
 * 灵池垂钓 · 零依赖原生 WebGL2 3D 灵湖群岛引擎
 * - 6 种低模硬边 3D 几何体（box / cyl / cone / sphere / octa / prism）双 Pass（不透明 + 半透明波纹水体）实例化渲染
 * - 2048×2048 方向光 Shadow Map（PCF 3×3 柔阴影）+ 半球环境光 + 最多 8 盏动态暖灯点光源 + 大气雾效
 * - 专属 3D 半透明水体着色器：GLSL 实时水波法线扰动 + 菲涅尔天光反射 + 日光碎金高光，清晰透视水下 3D 游鱼
 * - 360° 阻尼轨道/平移/缩放/飞镜相机 + 精准 3D 射线 AABB 拾取 + 3D 水花粒子
 */

export type Vec3 = [number, number, number]
export type MeshKind = 'box' | 'cyl' | 'cone' | 'sphere' | 'octa' | 'prism'
export type WorldMood = 'atoll' | 'sunset' | 'night'

export type Instance3D = {
  x: number
  y: number
  z: number
  sx: number
  sy: number
  sz: number
  rx: number
  ry: number
  rz: number
  r: number
  g: number
  b: number
  alpha: number
  emissive: number
  /** 0=常规哑光/石木, 1=波动半透明 3D 水体, 2=光泽陶/金属 */
  material: number
}

export type PointLight3D = {
  x: number
  y: number
  z: number
  r: number
  g: number
  b: number
  radius: number
  intensity: number
}

export type HitBox3D = {
  id: string
  kind: 'pond' | 'build-plot' | 'fish' | 'angler'
  min: Vec3
  max: Vec3
  anchor: Vec3
  payload?: unknown
}

export type Camera3D = {
  yaw: number
  pitch: number
  distance: number
  targetX: number
  targetY: number
  targetZ: number
}

export type SplashParticle = {
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  size: number
  r: number
  g: number
  b: number
  life: number
  maxLife: number
}

export type MoodPreset = {
  key: WorldMood
  label: string
  icon: string
  skyTop: string
  skyBottom: string
  clearRgb: Vec3
  fogColor: Vec3
  sunDir: Vec3
  sunColor: Vec3
  hemiSky: Vec3
  hemiGround: Vec3
  lanternBoost: number
  waterSpec: Vec3
}

export const WORLD_MOODS: Record<WorldMood, MoodPreset> = {
  atoll: {
    key: 'atoll',
    label: '阳光环礁',
    icon: '🏝️',
    skyTop: '#0b4e75',
    skyBottom: '#167ea0',
    clearRgb: [0.05, 0.34, 0.51],
    fogColor: [0.07, 0.42, 0.59],
    sunDir: [0.72, 0.68, 0.42],
    sunColor: [1.05, 0.99, 0.88],
    hemiSky: [0.56, 0.78, 0.9],
    hemiGround: [0.46, 0.44, 0.48], // 暖沙滩柔和蓝紫阴影反弹光，还原参考图高明度干净阴影！
    lanternBoost: 0.3,
    waterSpec: [1.0, 0.98, 0.9],
  },
  sunset: {
    key: 'sunset',
    label: '落日珊瑚',
    icon: '🌅',
    skyTop: '#1c2b4a',
    skyBottom: '#6a4859',
    clearRgb: [0.14, 0.24, 0.36],
    fogColor: [0.28, 0.26, 0.36],
    sunDir: [0.78, 0.44, 0.46],
    sunColor: [1.05, 0.78, 0.54],
    hemiSky: [0.55, 0.46, 0.58],
    hemiGround: [0.3, 0.26, 0.28],
    lanternBoost: 0.95,
    waterSpec: [1.0, 0.86, 0.62],
  },
  night: {
    key: 'night',
    label: '荧光夜海',
    icon: '🌙',
    skyTop: '#061526',
    skyBottom: '#0c2b42',
    clearRgb: [0.03, 0.11, 0.2],
    fogColor: [0.05, 0.14, 0.25],
    sunDir: [-0.45, 0.74, 0.48],
    sunColor: [0.52, 0.74, 1.0],
    hemiSky: [0.22, 0.36, 0.56],
    hemiGround: [0.1, 0.16, 0.22],
    lanternBoost: 1.5,
    waterSpec: [0.74, 0.92, 1.0],
  },
}

const MESH_KINDS: readonly MeshKind[] = ['box', 'cyl', 'cone', 'sphere', 'octa', 'prism'] as const
const FLOATS_PER_INSTANCE = 16 // 4 x vec4: (x,y,z,material), (sx,sy,sz,emissive), (rx,ry,rz,0), (r,g,b,alpha)
const MAX_POINT_LIGHTS = 8
const SHADOW_SIZE = 2048

const colorCache = new Map<string, Vec3>()
export function hexToRgb(hex: string): Vec3 {
  const cached = colorCache.get(hex)
  if (cached) return cached
  let clean = hex.trim().replace(/^#/, '')
  if (clean.length === 3) clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]
  const n = Number.parseInt(clean, 16)
  const out: Vec3 = Number.isFinite(n)
    ? [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
    : [0.5, 0.7, 0.8]
  colorCache.set(hex, out)
  return out
}

export class Pond3DBatch {
  readonly opaque: Record<MeshKind, Instance3D[]> = {
    box: [],
    cyl: [],
    cone: [],
    sphere: [],
    octa: [],
    prism: [],
  }
  readonly translucent: Record<MeshKind, Instance3D[]> = {
    box: [],
    cyl: [],
    cone: [],
    sphere: [],
    octa: [],
    prism: [],
  }

  clear() {
    for (const k of MESH_KINDS) {
      this.opaque[k].length = 0
      this.translucent[k].length = 0
    }
  }

  add(
    kind: MeshKind,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    color: string | Vec3,
    opts?: { rx?: number; ry?: number; rz?: number; alpha?: number; emissive?: number; material?: number },
  ) {
    const [r, g, b] = typeof color === 'string' ? hexToRgb(color) : color
    const alpha = opts?.alpha ?? 1
    const inst: Instance3D = {
      x,
      y,
      z,
      sx,
      sy,
      sz,
      rx: opts?.rx ?? 0,
      ry: opts?.ry ?? 0,
      rz: opts?.rz ?? 0,
      r,
      g,
      b,
      alpha,
      emissive: opts?.emissive ?? 0,
      material: opts?.material ?? 0,
    }
    if (alpha < 0.99 || inst.material === 1) {
      this.translucent[kind].push(inst)
    } else {
      this.opaque[kind].push(inst)
    }
  }
}

/* ==================== 低模 3D 几何体生成器（硬边法线，低多边形立体感极强） ==================== */

function pushTri(out: number[], a: Vec3, b: Vec3, c: Vec3) {
  const ux = b[0] - a[0]
  const uy = b[1] - a[1]
  const uz = b[2] - a[2]
  const vx = c[0] - a[0]
  const vy = c[1] - a[1]
  const vz = c[2] - a[2]
  let nx = uy * vz - uz * vy
  let ny = uz * vx - ux * vz
  let nz = ux * vy - uy * vx
  const len = Math.hypot(nx, ny, nz) || 1
  nx /= len
  ny /= len
  nz /= len
  out.push(a[0], a[1], a[2], nx, ny, nz, b[0], b[1], b[2], nx, ny, nz, c[0], c[1], c[2], nx, ny, nz)
}

function pushQuad(out: number[], a: Vec3, b: Vec3, c: Vec3, d: Vec3) {
  pushTri(out, a, b, c)
  pushTri(out, a, c, d)
}

function buildBoxGeo(): Float32Array {
  const out: number[] = []
  const h = 0.5
  pushQuad(out, [-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h])
  pushQuad(out, [h, -h, -h], [-h, -h, -h], [-h, h, -h], [h, h, -h])
  pushQuad(out, [-h, h, h], [h, h, h], [h, h, -h], [-h, h, -h])
  pushQuad(out, [-h, -h, -h], [h, -h, -h], [h, -h, h], [-h, -h, h])
  pushQuad(out, [h, -h, h], [h, -h, -h], [h, h, -h], [h, h, h])
  pushQuad(out, [-h, -h, -h], [-h, -h, h], [-h, h, h], [-h, h, -h])
  return new Float32Array(out)
}

function buildCylGeo(segs = 14): Float32Array {
  const out: number[] = []
  const r = 0.5
  const h = 0.5
  for (let i = 0; i < segs; i += 1) {
    const a0 = (i / segs) * Math.PI * 2
    const a1 = ((i + 1) / segs) * Math.PI * 2
    const c0 = Math.cos(a0) * r
    const s0 = Math.sin(a0) * r
    const c1 = Math.cos(a1) * r
    const s1 = Math.sin(a1) * r
    pushQuad(out, [c0, -h, s0], [c1, -h, s1], [c1, h, s1], [c0, h, s0])
    pushTri(out, [0, h, 0], [c0, h, s0], [c1, h, s1])
    pushTri(out, [0, -h, 0], [c1, -h, s1], [c0, -h, s0])
  }
  return new Float32Array(out)
}

function buildConeGeo(segs = 10): Float32Array {
  const out: number[] = []
  const r = 0.5
  const h = 0.5
  for (let i = 0; i < segs; i += 1) {
    const a0 = (i / segs) * Math.PI * 2
    const a1 = ((i + 1) / segs) * Math.PI * 2
    const c0 = Math.cos(a0) * r
    const s0 = Math.sin(a0) * r
    const c1 = Math.cos(a1) * r
    const s1 = Math.sin(a1) * r
    pushTri(out, [c0, -h, s0], [c1, -h, s1], [0, h, 0])
    pushTri(out, [0, -h, 0], [c1, -h, s1], [c0, -h, s0])
  }
  return new Float32Array(out)
}

function buildSphereGeo(lat = 6, lon = 10): Float32Array {
  const out: number[] = []
  const r = 0.5
  const pt = (i: number, j: number): Vec3 => {
    const th = (i / lat) * Math.PI
    const ph = (j / lon) * Math.PI * 2
    return [r * Math.sin(th) * Math.cos(ph), r * Math.cos(th), r * Math.sin(th) * Math.sin(ph)]
  }
  for (let i = 0; i < lat; i += 1) {
    for (let j = 0; j < lon; j += 1) {
      const a = pt(i, j)
      const b = pt(i + 1, j)
      const c = pt(i + 1, j + 1)
      const d = pt(i, j + 1)
      if (i > 0) pushTri(out, a, b, d)
      if (i < lat - 1) pushTri(out, b, c, d)
    }
  }
  return new Float32Array(out)
}

function buildOctaGeo(): Float32Array {
  const out: number[] = []
  const h = 0.5
  const top: Vec3 = [0, h, 0]
  const bot: Vec3 = [0, -h, 0]
  const ring: Vec3[] = [
    [h, 0, 0],
    [0, 0, h],
    [-h, 0, 0],
    [0, 0, -h],
  ]
  for (let i = 0; i < 4; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % 4]
    pushTri(out, a, top, b)
    pushTri(out, b, bot, a)
  }
  return new Float32Array(out)
}

function buildPrismGeo(): Float32Array {
  const out: number[] = []
  const h = 0.5
  const fl: Vec3 = [-h, -h, h]
  const fr: Vec3 = [h, -h, h]
  const ft: Vec3 = [0, h, h]
  const bl: Vec3 = [-h, -h, -h]
  const br: Vec3 = [h, -h, -h]
  const bt: Vec3 = [0, h, -h]
  pushTri(out, fl, fr, ft)
  pushTri(out, br, bl, bt)
  pushQuad(out, bl, br, fr, fl)
  pushQuad(out, fr, br, bt, ft)
  pushQuad(out, bl, fl, ft, bt)
  return new Float32Array(out)
}

/* ==================== 矩阵数学（列主序 Float32Array） ==================== */

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad / 2)
  const nf = 1 / (near - far)
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ])
}

function mat4Ortho(l: number, r: number, b: number, t: number, n: number, f: number): Float32Array {
  const lr = 1 / (l - r)
  const bt = 1 / (b - t)
  const nf = 1 / (n - f)
  return new Float32Array([
    -2 * lr, 0, 0, 0,
    0, -2 * bt, 0, 0,
    0, 0, 2 * nf, 0,
    (l + r) * lr, (t + b) * bt, (f + n) * nf, 1,
  ])
}

function mat4LookAt(eye: Vec3, target: Vec3, up: Vec3): Float32Array {
  let zx = eye[0] - target[0]
  let zy = eye[1] - target[1]
  let zz = eye[2] - target[2]
  let len = Math.hypot(zx, zy, zz) || 1
  zx /= len
  zy /= len
  zz /= len

  let xx = up[1] * zz - up[2] * zy
  let xy = up[2] * zx - up[0] * zz
  let xz = up[0] * zy - up[1] * zx
  len = Math.hypot(xx, xy, xz) || 1
  xx /= len
  xy /= len
  xz /= len

  const yx = zy * xz - zz * xy
  const yy = zz * xx - zx * xz
  const yz = zx * xy - zy * xx

  return new Float32Array([
    xx, yx, zx, 0,
    xy, yy, zy, 0,
    xz, yz, zz, 0,
    -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
    -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
    -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
    1,
  ])
}

function mat4Mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16)
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3]
    }
  }
  return out
}

function mat4Invert(m: Float32Array): Float32Array | null {
  const inv = new Float32Array(16)
  inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10]
  inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10]
  inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9]
  inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9]
  inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10]
  inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10]
  inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9]
  inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9]
  inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6]
  inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6]
  inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5]
  inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5]
  inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6]
  inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6]
  inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5]
  inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5]
  const det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12]
  if (!det || Math.abs(det) < 1e-8) return null
  const invDet = 1 / det
  for (let i = 0; i < 16; i += 1) inv[i] *= invDet
  return inv
}

/* ==================== GLSL 着色器（含 3D 波动半透明水体 + PCF 软阴影 + 暖灯点光） ==================== */

const INSTANCE_TRANSFORM_GLSL = `
mat3 rotXYZ(vec3 r) {
  float cx = cos(r.x), sx = sin(r.x);
  float cy = cos(r.y), sy = sin(r.y);
  float cz = cos(r.z), sz = sin(r.z);
  mat3 mx = mat3(1.0,0.0,0.0, 0.0,cx,sx, 0.0,-sx,cx);
  mat3 my = mat3(cy,0.0,-sy, 0.0,1.0,0.0, sy,0.0,cy);
  mat3 mz = mat3(cz,sz,0.0, -sz,cz,0.0, 0.0,0.0,1.0);
  return my * mx * mz;
}
`

const SHADOW_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 2) in vec4 iPosMat;
layout(location = 3) in vec4 iScaleEmis;
layout(location = 4) in vec4 iRot;
uniform mat4 uLightVP;
${INSTANCE_TRANSFORM_GLSL}
void main() {
  mat3 R = rotXYZ(iRot.xyz);
  vec3 worldPos = R * (aPos * iScaleEmis.xyz) + iPosMat.xyz;
  gl_Position = uLightVP * vec4(worldPos, 1.0);
}
`

const SHADOW_FS = `#version 300 es
precision highp float;
void main() {}
`

const MAIN_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNorm;
layout(location = 2) in vec4 iPosMat;
layout(location = 3) in vec4 iScaleEmis;
layout(location = 4) in vec4 iRot;
layout(location = 5) in vec4 iColor;

uniform mat4 uViewProj;
uniform mat4 uLightVP;
uniform float uTime;

out vec3 vWorldPos;
out vec3 vNormal;
out vec4 vColor;
out vec4 vLightPos;
out float vEmissive;
out float vMaterial;

${INSTANCE_TRANSFORM_GLSL}

void main() {
  mat3 R = rotXYZ(iRot.xyz);
  vec3 scaled = aPos * iScaleEmis.xyz;
  vec3 worldPos = R * scaled + iPosMat.xyz;
  vec3 worldNorm = normalize(R * (aNorm / max(iScaleEmis.xyz, vec3(0.001))));

  // 3D 热带海面波动与柔和白沫涟漪
  if (iPosMat.w > 0.5 && iPosMat.w < 1.5 && aPos.y > 0.15) {
    float wave = sin(worldPos.x * 0.95 + uTime * 2.0) * 0.045 + cos(worldPos.z * 1.15 - uTime * 1.6) * 0.04;
    worldPos.y += wave;
  }

  vWorldPos = worldPos;
  vNormal = worldNorm;
  vColor = iColor;
  vEmissive = iScaleEmis.w;
  vMaterial = iPosMat.w;
  vLightPos = uLightVP * vec4(worldPos, 1.0);
  gl_Position = uViewProj * vec4(worldPos, 1.0);
}
`

const MAIN_FS = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vNormal;
in vec4 vColor;
in vec4 vLightPos;
in float vEmissive;
in float vMaterial;

uniform vec3 uCamPos;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uHemiSky;
uniform vec3 uHemiGround;
uniform vec3 uFogColor;
uniform vec3 uWaterSpec;
uniform float uTime;
uniform sampler2D uShadowMap;
uniform int uLightCount;
uniform vec4 uLightPosRad[${MAX_POINT_LIGHTS}];
uniform vec4 uLightColInt[${MAX_POINT_LIGHTS}];

out vec4 outColor;

float sampleShadow(vec4 lp, vec3 N, vec3 L) {
  vec3 proj = lp.xyz / lp.w * 0.5 + 0.5;
  if (proj.x < 0.0 || proj.x > 1.0 || proj.y < 0.0 || proj.y > 1.0 || proj.z > 1.0) return 1.0;
  float bias = max(0.0018 * (1.0 - dot(N, L)), 0.0007);
  vec2 texel = vec2(1.0 / ${SHADOW_SIZE}.0);
  float lit = 0.0;
  for (int x = -1; x <= 1; x++) {
    for (int y = -1; y <= 1; y++) {
      float depth = texture(uShadowMap, proj.xy + vec2(float(x), float(y)) * texel).r;
      lit += (proj.z - bias <= depth) ? 1.0 : 0.0;
    }
  }
  return lit / 9.0;
}

void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(uCamPos - vWorldPos);
  vec3 L = normalize(uSunDir);

  bool isWater = vMaterial > 0.5 && vMaterial < 1.5;

  if (isWater) {
    // 动态多频 3D 水波法线扰动（呈现清澈波光粼粼感）
    float w1 = sin(vWorldPos.x * 2.4 + uTime * 2.3 + vWorldPos.z * 0.9);
    float w2 = cos(vWorldPos.z * 2.8 - uTime * 1.9 + vWorldPos.x * 0.7);
    float w3 = sin((vWorldPos.x - vWorldPos.z) * 4.2 + uTime * 3.1);
    N = normalize(N + vec3((w1 + w3 * 0.4) * 0.11, 0.0, (w2 - w3 * 0.4) * 0.11));
  }

  float NdotL = max(dot(N, L), 0.0);
  float shadow = isWater ? mix(0.65, 1.0, sampleShadow(vLightPos, N, L)) : sampleShadow(vLightPos, N, L);

  // 半球环境光 + 方向主光
  float hemi = N.y * 0.5 + 0.5;
  vec3 ambient = mix(uHemiGround, uHemiSky, hemi);
  vec3 diffuse = uSunColor * NdotL * shadow * 0.85;

  // 柔和镜面高光（水体用锐利波光高光 + 菲涅尔天光反射）
  vec3 H = normalize(L + V);
  float specPow = isWater ? 72.0 : (vMaterial > 1.5 ? 36.0 : 14.0);
  float specAmt = isWater ? 0.95 : (vMaterial > 1.5 ? 0.32 : 0.06);
  vec3 spec = (isWater ? uWaterSpec : uSunColor) * pow(max(dot(N, H), 0.0), specPow) * specAmt * shadow;

  // 动态点光源（栈桥暖灯 + 传说鱼王光环）
  vec3 pointSum = vec3(0.0);
  for (int i = 0; i < ${MAX_POINT_LIGHTS}; i++) {
    if (i >= uLightCount) break;
    vec3 toL = uLightPosRad[i].xyz - vWorldPos;
    float d = length(toL);
    float rad = uLightPosRad[i].w;
    if (d < rad) {
      float att = pow(1.0 - d / rad, 1.75);
      float ndl = isWater ? 0.85 : max(dot(N, toL / max(d, 0.001)), 0.18);
      pointSum += uLightColInt[i].rgb * uLightColInt[i].a * att * ndl;
    }
  }

  vec3 col = vColor.rgb * (ambient + diffuse + pointSum) + spec;

  if (isWater) {
    // 菲涅尔边缘反射 + 明亮阳光浅海动态焦散网纹（还原热带环礁通透清澈感）
    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 2.8);
    float c1 = sin(vWorldPos.x * 2.1 + uTime * 1.7 + sin(vWorldPos.z * 1.3 - uTime * 1.1));
    float c2 = cos(vWorldPos.z * 2.3 - uTime * 1.5 + cos(vWorldPos.x * 1.2 + uTime * 0.9));
    float caustic = smoothstep(0.52, 0.96, c1 * c2);
    col = mix(col, uHemiSky * 1.15 + uWaterSpec * 0.2, fresnel * 0.36);
    col += uWaterSpec * caustic * 0.18;
  }

  col += vColor.rgb * vEmissive * 1.25;

  // 柔和远景海天过渡雾
  float dist = length(uCamPos - vWorldPos);
  float fog = clamp((dist - 44.0) / 86.0, 0.0, 0.65);
  col = mix(col, uFogColor, fog);

  float finalAlpha = isWater ? clamp(vColor.a + pow(1.0 - max(dot(N, V), 0.0), 2.5) * 0.14, 0.34, 0.88) : vColor.a;
  outColor = vec4(col, finalAlpha);
}
`

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!
  gl.shaderSource(s, src)
  gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s)
    gl.deleteShader(s)
    throw new Error(`WebGL2 shader compile failed: ${log}`)
  }
  return s
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  const prog = gl.createProgram()!
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog)
    gl.deleteProgram(prog)
    throw new Error(`WebGL2 program link failed: ${log}`)
  }
  return prog
}

type MeshGpu = {
  vao: WebGLVertexArrayObject
  geoVbo: WebGLBuffer
  instVbo: WebGLBuffer
  vertCount: number
  instCapacity: number
}

export class Pond3DRenderer {
  private readonly gl: WebGL2RenderingContext
  private readonly mainProg: WebGLProgram
  private readonly shadowProg: WebGLProgram
  private readonly shadowFbo: WebGLFramebuffer
  private readonly shadowTex: WebGLTexture
  private readonly meshes: Record<MeshKind, MeshGpu>
  private lastVP: Float32Array = new Float32Array(16)
  private lastInvVP: Float32Array | null = null
  private lastEye: Vec3 = [0, 18, 22]
  private viewW = 1
  private viewH = 1
  private disposed = false

  constructor(private readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: true, powerPreference: 'high-performance' })
    if (!gl) throw new Error('当前浏览器不支持 WebGL2，无法渲染 3D 池塘大地图')
    this.gl = gl
    this.mainProg = linkProgram(gl, MAIN_VS, MAIN_FS)
    this.shadowProg = linkProgram(gl, SHADOW_VS, SHADOW_FS)

    // 创建 2048x2048 深度阴影贴图
    this.shadowTex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, SHADOW_SIZE, SHADOW_SIZE, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    this.shadowFbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowTex, 0)
    gl.drawBuffers([gl.NONE])
    gl.readBuffer(gl.NONE)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

    const geos: Record<MeshKind, Float32Array> = {
      box: buildBoxGeo(),
      cyl: buildCylGeo(14),
      cone: buildConeGeo(10),
      sphere: buildSphereGeo(6, 10),
      octa: buildOctaGeo(),
      prism: buildPrismGeo(),
    }

    const meshes = {} as Record<MeshKind, MeshGpu>
    for (const kind of MESH_KINDS) {
      meshes[kind] = this.createMeshGpu(geos[kind])
    }
    this.meshes = meshes
  }

  private createMeshGpu(data: Float32Array): MeshGpu {
    const gl = this.gl
    const vao = gl.createVertexArray()!
    gl.bindVertexArray(vao)

    const geoVbo = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, geoVbo)
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12)

    const instVbo = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, instVbo)
    const stride = FLOATS_PER_INSTANCE * 4
    for (let i = 0; i < 4; i += 1) {
      const loc = 2 + i
      gl.enableVertexAttribArray(loc)
      gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, stride, i * 16)
      gl.vertexAttribDivisor(loc, 1)
    }

    gl.bindVertexArray(null)
    return { vao, geoVbo, instVbo, vertCount: data.length / 6, instCapacity: 0 }
  }

  private packAndDraw(kind: MeshKind, list: Instance3D[]) {
    if (list.length === 0) return
    const gl = this.gl
    const gpu = this.meshes[kind]
    const buf = new Float32Array(list.length * FLOATS_PER_INSTANCE)
    for (let i = 0; i < list.length; i += 1) {
      const it = list[i]
      const o = i * FLOATS_PER_INSTANCE
      buf[o] = it.x
      buf[o + 1] = it.y
      buf[o + 2] = it.z
      buf[o + 3] = it.material
      buf[o + 4] = it.sx
      buf[o + 5] = it.sy
      buf[o + 6] = it.sz
      buf[o + 7] = it.emissive
      buf[o + 8] = it.rx
      buf[o + 9] = it.ry
      buf[o + 10] = it.rz
      buf[o + 11] = 0
      buf[o + 12] = it.r
      buf[o + 13] = it.g
      buf[o + 14] = it.b
      buf[o + 15] = it.alpha
    }
    gl.bindVertexArray(gpu.vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, gpu.instVbo)
    if (list.length > gpu.instCapacity) {
      gpu.instCapacity = Math.max(list.length, 64)
      gl.bufferData(gl.ARRAY_BUFFER, gpu.instCapacity * FLOATS_PER_INSTANCE * 4, gl.DYNAMIC_DRAW)
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf)
    gl.drawArraysInstanced(gl.TRIANGLES, 0, gpu.vertCount, list.length)
  }

  getEyePosition(cam: Camera3D): Vec3 {
    const cp = Math.cos(cam.pitch)
    return [
      cam.targetX + Math.sin(cam.yaw) * cp * cam.distance,
      cam.targetY + Math.sin(cam.pitch) * cam.distance,
      cam.targetZ + Math.cos(cam.yaw) * cp * cam.distance,
    ]
  }

  render(batch: Pond3DBatch, cam: Camera3D, mood: MoodPreset, lights: PointLight3D[], t: number) {
    if (this.disposed) return
    const gl = this.gl
    const rect = this.canvas.getBoundingClientRect()
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cw = Math.max(2, Math.round(rect.width * dpr))
    const ch = Math.max(2, Math.round(rect.height * dpr))
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw
      this.canvas.height = ch
    }
    this.viewW = Math.max(1, rect.width)
    this.viewH = Math.max(1, rect.height)

    const eye = this.getEyePosition(cam)
    this.lastEye = eye
    const proj = mat4Perspective((40 * Math.PI) / 180, cw / ch, 0.5, 180)
    const view = mat4LookAt(eye, [cam.targetX, cam.targetY, cam.targetZ], [0, 1, 0])
    const vp = mat4Mul(proj, view)
    this.lastVP = vp
    this.lastInvVP = mat4Invert(vp)

    // 方向光正交投影矩阵（覆盖整个大地图）
    const sunLen = Math.hypot(mood.sunDir[0], mood.sunDir[1], mood.sunDir[2]) || 1
    const sdx = mood.sunDir[0] / sunLen
    const sdy = mood.sunDir[1] / sunLen
    const sdz = mood.sunDir[2] / sunLen
    const lightEye: Vec3 = [cam.targetX + sdx * 38, cam.targetY + sdy * 38, cam.targetZ + sdz * 38]
    const lightView = mat4LookAt(lightEye, [cam.targetX, 0, cam.targetZ], [0, 1, 0])
    const lightOrtho = mat4Ortho(-34, 34, -34, 34, 4, 96)
    const lightVP = mat4Mul(lightOrtho, lightView)

    // === Pass 1: 阴影深度 Pass ===
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo)
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE)
    gl.enable(gl.DEPTH_TEST)
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.enable(gl.CULL_FACE)
    gl.cullFace(gl.BACK)
    gl.clear(gl.DEPTH_BUFFER_BIT)
    gl.useProgram(this.shadowProg)
    gl.uniformMatrix4fv(gl.getUniformLocation(this.shadowProg, 'uLightVP'), false, lightVP)
    for (const kind of MESH_KINDS) {
      this.packAndDraw(kind, batch.opaque[kind])
    }

    // === Pass 2: 主场景不透明 Pass ===
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, cw, ch)
    gl.clearColor(0, 0, 0, 0) // 让底层天空 CSS 柔和渐变透出
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.useProgram(this.mainProg)

    gl.uniformMatrix4fv(gl.getUniformLocation(this.mainProg, 'uViewProj'), false, vp)
    gl.uniformMatrix4fv(gl.getUniformLocation(this.mainProg, 'uLightVP'), false, lightVP)
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uCamPos'), eye)
    gl.uniform3f(gl.getUniformLocation(this.mainProg, 'uSunDir'), sdx, sdy, sdz)
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uSunColor'), mood.sunColor)
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uHemiSky'), mood.hemiSky)
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uHemiGround'), mood.hemiGround)
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uFogColor'), mood.fogColor)
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uWaterSpec'), mood.waterSpec)
    gl.uniform1f(gl.getUniformLocation(this.mainProg, 'uTime'), t)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex)
    gl.uniform1i(gl.getUniformLocation(this.mainProg, 'uShadowMap'), 0)

    const lc = Math.min(MAX_POINT_LIGHTS, lights.length)
    const posRad = new Float32Array(MAX_POINT_LIGHTS * 4)
    const colInt = new Float32Array(MAX_POINT_LIGHTS * 4)
    for (let i = 0; i < lc; i += 1) {
      const l = lights[i]
      posRad[i * 4] = l.x
      posRad[i * 4 + 1] = l.y
      posRad[i * 4 + 2] = l.z
      posRad[i * 4 + 3] = l.radius
      colInt[i * 4] = l.r
      colInt[i * 4 + 1] = l.g
      colInt[i * 4 + 2] = l.b
      colInt[i * 4 + 3] = l.intensity * mood.lanternBoost
    }
    gl.uniform1i(gl.getUniformLocation(this.mainProg, 'uLightCount'), lc)
    gl.uniform4fv(gl.getUniformLocation(this.mainProg, 'uLightPosRad'), posRad)
    gl.uniform4fv(gl.getUniformLocation(this.mainProg, 'uLightColInt'), colInt)

    for (const kind of MESH_KINDS) {
      this.packAndDraw(kind, batch.opaque[kind])
    }

    // === Pass 3: 半透明 3D 波动水体与光环 Pass ===
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.depthMask(false)
    gl.disable(gl.CULL_FACE)
    for (const kind of MESH_KINDS) {
      this.packAndDraw(kind, batch.translucent[kind])
    }
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }

  /** 将 3D 世界坐标投影到屏幕像素坐标，用于悬浮 3D 标签与浮标编号。 */
  project(x: number, y: number, z: number): { x: number; y: number; visible: boolean; depth: number } {
    const m = this.lastVP
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12]
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13]
    const cz = m[2] * x + m[6] * y + m[10] * z + m[14]
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15]
    if (cw <= 0.05) return { x: -999, y: -999, visible: false, depth: 999 }
    const ndcX = cx / cw
    const ndcY = cy / cw
    const ndcZ = cz / cw
    const visible = ndcX >= -1.15 && ndcX <= 1.15 && ndcY >= -1.15 && ndcY <= 1.15 && ndcZ >= -1 && ndcZ <= 1
    return {
      x: (ndcX * 0.5 + 0.5) * this.viewW,
      y: (-ndcY * 0.5 + 0.5) * this.viewH,
      visible,
      depth: cw,
    }
  }

  /** 屏幕坐标发射 3D 射线，按优先级与距离精准拾取 3D 浮标/鱼/钓手/池塘/空地。 */
  pick(clientX: number, clientY: number, hitBoxes: readonly HitBox3D[]): HitBox3D | null {
    if (!this.lastInvVP) return null
    const rect = this.canvas.getBoundingClientRect()
    const nx = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1
    const ny = -(((clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1)
    const inv = this.lastInvVP

    const unproj = (nz: number): Vec3 => {
      const x = inv[0] * nx + inv[4] * ny + inv[8] * nz + inv[12]
      const y = inv[1] * nx + inv[5] * ny + inv[9] * nz + inv[13]
      const z = inv[2] * nx + inv[6] * ny + inv[10] * nz + inv[14]
      const w = inv[3] * nx + inv[7] * ny + inv[11] * nz + inv[15] || 1
      return [x / w, y / w, z / w]
    }

    const p0 = unproj(-1)
    const p1 = unproj(1)
    const ox = this.lastEye[0]
    const oy = this.lastEye[1]
    const oz = this.lastEye[2]
    let dx = p1[0] - p0[0]
    let dy = p1[1] - p0[1]
    let dz = p1[2] - p0[2]
    const dlen = Math.hypot(dx, dy, dz) || 1
    dx /= dlen
    dy /= dlen
    dz /= dlen

    // 细分交互物（鱼/钓手）优先于大面积池塘与空地
    const priorityOf = (k: HitBox3D['kind']) => (k === 'fish' || k === 'angler' ? 0 : k === 'pond' ? 1 : 2)
    let best: { hb: HitBox3D; dist: number; prio: number } | null = null

    for (const hb of hitBoxes) {
      let tmin = -Infinity
      let tmax = Infinity
      const axes: Array<[number, number, number, number]> = [
        [ox, dx, hb.min[0], hb.max[0]],
        [oy, dy, hb.min[1], hb.max[1]],
        [oz, dz, hb.min[2], hb.max[2]],
      ]
      let missed = false
      for (const [o, d, bmin, bmax] of axes) {
        if (Math.abs(d) < 1e-6) {
          if (o < bmin || o > bmax) {
            missed = true
            break
          }
        } else {
          let t1 = (bmin - o) / d
          let t2 = (bmax - o) / d
          if (t1 > t2) [t1, t2] = [t2, t1]
          tmin = Math.max(tmin, t1)
          tmax = Math.min(tmax, t2)
          if (tmin > tmax) {
            missed = true
            break
          }
        }
      }
      if (missed || tmax < 0) continue
      const dist = tmin >= 0 ? tmin : tmax
      const prio = priorityOf(hb.kind)
      if (!best || prio < best.prio || (prio === best.prio && dist < best.dist)) {
        best = { hb, dist, prio }
      }
    }
    return best?.hb ?? null
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    const gl = this.gl
    for (const kind of MESH_KINDS) {
      const g = this.meshes[kind]
      gl.deleteBuffer(g.geoVbo)
      gl.deleteBuffer(g.instVbo)
      gl.deleteVertexArray(g.vao)
    }
    gl.deleteFramebuffer(this.shadowFbo)
    gl.deleteTexture(this.shadowTex)
    gl.deleteProgram(this.mainProg)
    gl.deleteProgram(this.shadowProg)
  }
}
