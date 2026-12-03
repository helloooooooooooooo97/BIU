/**
 * 《文明：代码》超轻量 WebGL2 夜间硅谷湾区微缩沙盘（Nighttime Architectural Maquette）渲染引擎
 *
 * 特性：
 * - Pointy-top 六边形轴坐标 O(1) 世界投影与精确立方体取整拾取
 * - 6 种低模硬边基础几何体（hex / box / cyl / cone / gable / sphere）实例化合批
 * - 静态层（STATIC_DRAW）与动态层（DYNAMIC_DRAW）分离上传
 * - 加州暮夜柔和月光主光（sunDir=[0.58,0.78,0.42]）+ 2048x2048 PCF 软阴影 + 午夜藏青半球环境光
 * - 低眩光午夜硅谷建筑等高线蓝图底板（#0E1726 / #131E30）+ 柔和青灰制图网格，凸显暖金窗格与状态灯效
 */

import type { HexCoord } from '../shared/types.ts'

export const HEX_RADIUS = 2.5

export type Vec3 = [number, number, number]

export type CameraState = {
  yaw: number
  pitch: number
  distance: number
  targetX: number
  targetY: number
  targetZ: number
}

export type MeshKind = 'hex' | 'box' | 'cyl' | 'cone' | 'gable' | 'sphere'

export type PrimitiveOpts = {
  rx?: number
  ry?: number
  rz?: number
  /** 材质提示：0=哑光石木草地, 0.05=现代蓝图未开拓格, 0.35=阳极金属/太阳能光泽, 0.65=加州晴朗海湾, 0.95=外围等高线蓝图 */
  shade?: number
  /** 微弱提亮（用于选中金框或奇观微光，克制不使用霓虹） */
  emissive?: number
}

export type PrimitiveInstance = {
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
  shade: number
  emissive: number
}

const SQRT3 = Math.sqrt(3)
const MESH_KINDS: readonly MeshKind[] = ['hex', 'box', 'cyl', 'cone', 'gable', 'sphere'] as const
const FLOATS_PER_INSTANCE = 16 // 4 x vec4: (x,y,z,shade), (sx,sy,sz,emissive), (rx,ry,rz,0), (r,g,b,1)

/** Pointy-top 轴坐标 -> 世界坐标 (x, z) */
export function axialToWorld(coord: HexCoord): [number, number] {
  const x = HEX_RADIUS * SQRT3 * (coord.q + coord.r * 0.5)
  const z = HEX_RADIUS * 1.5 * coord.r
  return [x === 0 ? 0 : x, z === 0 ? 0 : z]
}

/** 世界坐标 (x, z) -> Pointy-top 轴坐标（精确立方体坐标取整） */
export function worldToAxial(x: number, z: number): HexCoord {
  const qf = ((SQRT3 / 3) * x - z / 3) / HEX_RADIUS
  const rf = ((2 / 3) * z) / HEX_RADIUS
  const sf = -qf - rf

  let rq = Math.round(qf)
  let rr = Math.round(rf)
  const rs = Math.round(sf)

  const dq = Math.abs(rq - qf)
  const dr = Math.abs(rr - rf)
  const ds = Math.abs(rs - sf)

  if (dq > dr && dq > ds) {
    rq = -rr - rs
  } else if (dr > ds) {
    rr = -rq - rs
  }

  return {
    q: rq === 0 ? 0 : rq,
    r: rr === 0 ? 0 : rr,
  }
}

function parseColorHex(hex: string): [number, number, number] {
  let clean = hex.trim()
  if (clean.startsWith('#')) clean = clean.slice(1)
  if (clean.length === 3) {
    clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]
  }
  const num = Number.parseInt(clean, 16)
  if (!Number.isFinite(num)) return [0.75, 0.72, 0.65]
  return [((num >> 16) & 0xff) / 255, ((num >> 8) & 0xff) / 255, (num & 0xff) / 255]
}

export class HexBatch {
  readonly instances: Record<MeshKind, PrimitiveInstance[]> = {
    hex: [],
    box: [],
    cyl: [],
    cone: [],
    gable: [],
    sphere: [],
  }

  clear(): void {
    this.instances.hex.length = 0
    this.instances.box.length = 0
    this.instances.cyl.length = 0
    this.instances.cone.length = 0
    this.instances.gable.length = 0
    this.instances.sphere.length = 0
  }

  get totalCount(): number {
    return (
      this.instances.hex.length +
      this.instances.box.length +
      this.instances.cyl.length +
      this.instances.cone.length +
      this.instances.gable.length +
      this.instances.sphere.length
    )
  }

  private push(
    kind: MeshKind,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    colorHex: string,
    opts?: PrimitiveOpts,
  ): void {
    const [r, g, b] = parseColorHex(colorHex)
    this.instances[kind].push({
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
      shade: opts?.shade ?? 0,
      emissive: opts?.emissive ?? 0,
    })
  }

  hex(
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
    colorHex: string,
    opts?: PrimitiveOpts,
  ): void {
    this.push('hex', x, y, z, radius, height, radius, colorHex, opts)
  }

  box(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    colorHex: string,
    opts?: PrimitiveOpts,
  ): void {
    this.push('box', x, y, z, w, h, d, colorHex, opts)
  }

  cyl(
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
    colorHex: string,
    opts?: PrimitiveOpts,
  ): void {
    this.push('cyl', x, y, z, radius, height, radius, colorHex, opts)
  }

  cone(
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
    colorHex: string,
    opts?: PrimitiveOpts,
  ): void {
    this.push('cone', x, y, z, radius, height, radius, colorHex, opts)
  }

  gable(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    colorHex: string,
    opts?: PrimitiveOpts,
  ): void {
    this.push('gable', x, y, z, w, h, d, colorHex, opts)
  }

  /** Low-poly sphere resting with bottom at y and top at y + 2*radius */
  sphere(
    x: number,
    y: number,
    z: number,
    radius: number,
    colorHex: string,
    opts?: PrimitiveOpts,
  ): void {
    this.push('sphere', x, y, z, radius, radius * 2, radius, colorHex, opts)
  }

  /** Low-poly ellipsoid resting with bottom at y, height h, horizontal radii rx/rz */
  ellipsoid(
    x: number,
    y: number,
    z: number,
    rx: number,
    h: number,
    rz: number,
    colorHex: string,
    opts?: PrimitiveOpts,
  ): void {
    this.push('sphere', x, y, z, rx, h, rz, colorHex, opts)
  }
}

// ─── Procedural Low-Poly Geometry Builders (base y=0 .. top y=1) ───────────────

type MeshData = {
  /** Interleaved pos(3) + normal(3) */
  vertices: Float32Array
  vertexCount: number
}

function pushTri(out: number[], a: Vec3, b: Vec3, c: Vec3): void {
  const abx = b[0] - a[0]
  const aby = b[1] - a[1]
  const abz = b[2] - a[2]
  const acx = c[0] - a[0]
  const acy = c[1] - a[1]
  const acz = c[2] - a[2]
  let nx = aby * acz - abz * acy
  let ny = abz * acx - abx * acz
  let nz = abx * acy - aby * acx
  const len = Math.hypot(nx, ny, nz) || 1
  nx /= len
  ny /= len
  nz /= len
  out.push(
    a[0], a[1], a[2], nx, ny, nz,
    b[0], b[1], b[2], nx, ny, nz,
    c[0], c[1], c[2], nx, ny, nz,
  )
}

function pushQuad(out: number[], a: Vec3, b: Vec3, c: Vec3, d: Vec3): void {
  pushTri(out, a, b, c)
  pushTri(out, a, c, d)
}

function buildHexMesh(): MeshData {
  // Pointy-top hex (vertices at 30°, 90°, 150°, 210°, 270°, 330°), subtle top bevel for crisp tabletop edge catch
  const out: number[] = []
  const sides = 6
  const bevelY = 0.90
  const bevelR = 0.968

  const ring = (r: number, y: number): Vec3[] => {
    const pts: Vec3[] = []
    for (let i = 0; i < sides; i++) {
      const a = (i * Math.PI) / 3 + Math.PI / 6
      pts.push([Math.cos(a) * r, y, Math.sin(a) * r])
    }
    return pts
  }

  const bot = ring(1.0, 0.0)
  const mid = ring(1.0, bevelY)
  const top = ring(bevelR, 1.0)
  const topCenter: Vec3 = [0, 1.0, 0]
  const botCenter: Vec3 = [0, 0.0, 0]

  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides
    // Outer side wall (CCW from outside)
    pushQuad(out, bot[j], bot[i], mid[i], mid[j])
    // Crisp top bevel rim
    pushQuad(out, mid[j], mid[i], top[i], top[j])
    // Flat top cap (CCW looking from +Y -> normal +Y)
    pushTri(out, topCenter, top[j], top[i])
    // Bottom cap (normal -Y) for watertight shadow casting
    pushTri(out, botCenter, bot[i], bot[j])
  }

  return { vertices: new Float32Array(out), vertexCount: out.length / 6 }
}

function buildBoxMesh(): MeshData {
  const out: number[] = []
  const x0 = -0.5, x1 = 0.5
  const y0 = 0.0, y1 = 1.0
  const z0 = -0.5, z1 = 0.5

  // +Y top
  pushQuad(out, [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0])
  // -Y bottom
  pushQuad(out, [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1])
  // +Z front
  pushQuad(out, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1])
  // -Z back
  pushQuad(out, [x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0])
  // +X right
  pushQuad(out, [x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1])
  // -X left
  pushQuad(out, [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0])

  return { vertices: new Float32Array(out), vertexCount: out.length / 6 }
}

function buildCylMesh(segments = 12): MeshData {
  const out: number[] = []
  const topCenter: Vec3 = [0, 1.0, 0]
  const botCenter: Vec3 = [0, 0.0, 0]
  const bot: Vec3[] = []
  const top: Vec3[] = []

  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2
    const c = Math.cos(a)
    const s = Math.sin(a)
    bot.push([c, 0.0, s])
    top.push([c, 1.0, s])
  }

  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % segments
    pushQuad(out, bot[j], bot[i], top[i], top[j])
    pushTri(out, topCenter, top[j], top[i])
    pushTri(out, botCenter, bot[i], bot[j])
  }

  return { vertices: new Float32Array(out), vertexCount: out.length / 6 }
}

function buildConeMesh(segments = 8): MeshData {
  const out: number[] = []
  const apex: Vec3 = [0, 1.0, 0]
  const botCenter: Vec3 = [0, 0.0, 0]
  const bot: Vec3[] = []

  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2 + Math.PI / segments
    bot.push([Math.cos(a), 0.0, Math.sin(a)])
  }

  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % segments
    pushTri(out, bot[j], bot[i], apex)
    pushTri(out, botCenter, bot[i], bot[j])
  }

  return { vertices: new Float32Array(out), vertexCount: out.length / 6 }
}

function buildGableMesh(): MeshData {
  // Classical pitched roof prism: ridge runs along X at z=0, y=1
  const out: number[] = []
  const x0 = -0.5, x1 = 0.5
  const y0 = 0.0, y1 = 1.0
  const z0 = -0.5, z1 = 0.5

  const fl: Vec3 = [x0, y0, z1]
  const fr: Vec3 = [x1, y0, z1]
  const bl: Vec3 = [x0, y0, z0]
  const br: Vec3 = [x1, y0, z0]
  const rl: Vec3 = [x0, y1, 0]
  const rr: Vec3 = [x1, y1, 0]

  // Front roof slope (+Z)
  pushQuad(out, fl, fr, rr, rl)
  // Back roof slope (-Z)
  pushQuad(out, br, bl, rl, rr)
  // Left gable triangle (-X)
  pushTri(out, bl, fl, rl)
  // Right gable triangle (+X)
  pushTri(out, fr, br, rr)
  // Bottom cap
  pushQuad(out, bl, br, fr, fl)

  return { vertices: new Float32Array(out), vertexCount: out.length / 6 }
}

function buildSphereMesh(lonSegs = 10, latSegs = 6): MeshData {
  // Low-poly faceted sphere: base at y=0, top at y=1, horizontal radius=1 (center at (0, 0.5, 0))
  const out: number[] = []
  const ringPt = (latIdx: number, lonIdx: number): Vec3 => {
    const phi = (latIdx / latSegs) * Math.PI // 0 (top) .. PI (bottom)
    const theta = (lonIdx / lonSegs) * Math.PI * 2
    const sinPhi = Math.sin(phi)
    const cosPhi = Math.cos(phi)
    return [sinPhi * Math.cos(theta), 0.5 + 0.5 * cosPhi, sinPhi * Math.sin(theta)]
  }

  for (let lat = 0; lat < latSegs; lat++) {
    for (let lon = 0; lon < lonSegs; lon++) {
      const nextLon = (lon + 1) % lonSegs
      const p00 = ringPt(lat, lon)
      const p01 = ringPt(lat, nextLon)
      const p10 = ringPt(lat + 1, lon)
      const p11 = ringPt(lat + 1, nextLon)
      if (lat === 0) {
        // Top cap triangles (CCW from outside)
        pushTri(out, p00, p11, p10)
      } else if (lat === latSegs - 1) {
        // Bottom cap triangles (CCW from outside)
        pushTri(out, p00, p01, p10)
      } else {
        pushQuad(out, p00, p01, p11, p10)
      }
    }
  }

  return { vertices: new Float32Array(out), vertexCount: out.length / 6 }
}

// ─── Minimal Column-Major Mat4 Math ────────────────────────────────────────────

function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16)
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4 + 0]
    const b1 = b[c * 4 + 1]
    const b2 = b[c * 4 + 2]
    const b3 = b[c * 4 + 3]
    out[c * 4 + 0] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
    out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
    out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
    out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
  }
  return out
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1.0 / Math.tan(fovRad * 0.5)
  const nf = 1 / (near - far)
  const out = new Float32Array(16)
  out[0] = f / aspect
  out[5] = f
  out[10] = (far + near) * nf
  out[11] = -1
  out[14] = 2 * far * near * nf
  return out
}

function mat4Ortho(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number,
): Float32Array {
  const lr = 1 / (left - right)
  const bt = 1 / (bottom - top)
  const nf = 1 / (near - far)
  const out = new Float32Array(16)
  out[0] = -2 * lr
  out[5] = -2 * bt
  out[10] = 2 * nf
  out[12] = (left + right) * lr
  out[13] = (top + bottom) * bt
  out[14] = (far + near) * nf
  out[15] = 1
  return out
}

function mat4LookAt(eye: Vec3, target: Vec3, up: Vec3): Float32Array {
  let zx = eye[0] - target[0]
  let zy = eye[1] - target[1]
  let zz = eye[2] - target[2]
  const zLen = Math.hypot(zx, zy, zz) || 1
  zx /= zLen
  zy /= zLen
  zz /= zLen

  let xx = up[1] * zz - up[2] * zy
  let xy = up[2] * zx - up[0] * zz
  let xz = up[0] * zy - up[1] * zx
  const xLen = Math.hypot(xx, xy, xz) || 1
  xx /= xLen
  xy /= xLen
  xz /= xLen

  const yx = zy * xz - zz * xy
  const yy = zz * xx - zx * xz
  const yz = zx * xy - zy * xx

  const out = new Float32Array(16)
  out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0
  out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0
  out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2])
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2])
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2])
  out[15] = 1
  return out
}

function mat4Invert(m: Float32Array): Float32Array | null {
  const out = new Float32Array(16)
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3]
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7]
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11]
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15]

  const b00 = a00 * a11 - a01 * a10
  const b01 = a00 * a12 - a02 * a10
  const b02 = a00 * a13 - a03 * a10
  const b03 = a01 * a12 - a02 * a11
  const b04 = a01 * a13 - a03 * a11
  const b05 = a02 * a13 - a03 * a12
  const b06 = a20 * a31 - a21 * a30
  const b07 = a20 * a32 - a22 * a30
  const b08 = a20 * a33 - a23 * a30
  const b09 = a21 * a32 - a22 * a31
  const b10 = a21 * a33 - a23 * a31
  const b11 = a22 * a33 - a23 * a32

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06
  if (Math.abs(det) < 1e-10) return null
  det = 1.0 / det

  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det
  return out
}

function mat4TransformVec4(m: Float32Array, x: number, y: number, z: number, w: number): [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    m[3] * x + m[7] * y + m[11] * z + m[15] * w,
  ]
}

// ─── WebGL2 Shaders ────────────────────────────────────────────────────────────

const INSTANCE_TRANSFORM_GLSL = /* glsl */ `
mat3 eulerMat(vec3 r) {
  float cx = cos(r.x), sx = sin(r.x);
  float cy = cos(r.y), sy = sin(r.y);
  float cz = cos(r.z), sz = sin(r.z);
  mat3 rx = mat3(1.0, 0.0, 0.0,  0.0, cx, sx,   0.0, -sx, cx);
  mat3 ry = mat3(cy, 0.0, -sy,   0.0, 1.0, 0.0, sy, 0.0, cy);
  mat3 rz = mat3(cz, sz, 0.0,   -sz, cz, 0.0,   0.0, 0.0, 1.0);
  return ry * rx * rz;
}
`

const SHADOW_VS = /* glsl */ `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_vertPos;
layout(location = 2) in vec4 a_instPos;
layout(location = 3) in vec4 a_instScale;
layout(location = 4) in vec4 a_instRot;

uniform mat4 u_lightVP;
${INSTANCE_TRANSFORM_GLSL}

void main() {
  mat3 rot = eulerMat(a_instRot.xyz);
  vec3 worldPos = rot * (a_vertPos * a_instScale.xyz) + a_instPos.xyz;
  gl_Position = u_lightVP * vec4(worldPos, 1.0);
}
`

const SHADOW_FS = /* glsl */ `#version 300 es
precision highp float;
void main() {}
`

const MAIN_VS = /* glsl */ `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_vertPos;
layout(location = 1) in vec3 a_vertNorm;
layout(location = 2) in vec4 a_instPos;
layout(location = 3) in vec4 a_instScale;
layout(location = 4) in vec4 a_instRot;
layout(location = 5) in vec4 a_instColor;

uniform mat4 u_viewProj;
uniform mat4 u_lightVP;

out vec3 v_worldPos;
out vec3 v_normal;
out vec3 v_color;
out float v_shade;
out float v_emissive;
out vec4 v_lightClip;

${INSTANCE_TRANSFORM_GLSL}

void main() {
  mat3 rot = eulerMat(a_instRot.xyz);
  vec3 scaled = a_vertPos * a_instScale.xyz;
  vec3 worldPos = rot * scaled + a_instPos.xyz;

  vec3 invScale = 1.0 / max(abs(a_instScale.xyz), vec3(0.0001));
  vec3 worldNorm = normalize(rot * (a_vertNorm * invScale));

  v_worldPos = worldPos;
  v_normal = worldNorm;
  v_color = a_instColor.rgb;
  v_shade = a_instPos.w;
  v_emissive = a_instScale.w;
  v_lightClip = u_lightVP * vec4(worldPos, 1.0);
  gl_Position = u_viewProj * vec4(worldPos, 1.0);
}
`

const MAIN_FS = /* glsl */ `#version 300 es
precision highp float;

in vec3 v_worldPos;
in vec3 v_normal;
in vec3 v_color;
in float v_shade;
in float v_emissive;
in vec4 v_lightClip;

uniform vec3 u_sunDir;
uniform vec3 u_eyePos;
uniform sampler2D u_shadowMap;
uniform vec2 u_shadowTexel;

out vec4 fragColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float sampleShadow(vec4 lightClip, float ndotl) {
  vec3 proj = lightClip.xyz / lightClip.w;
  proj = proj * 0.5 + 0.5;
  if (proj.x < 0.01 || proj.x > 0.99 || proj.y < 0.01 || proj.y > 0.99 || proj.z > 0.999) {
    return 1.0;
  }
  float bias = max(0.0022 * (1.0 - ndotl), 0.00065);
  float lit = 0.0;
  for (int x = -1; x <= 1; x++) {
    for (int y = -1; y <= 1; y++) {
      float depth = texture(u_shadowMap, proj.xy + vec2(float(x), float(y)) * u_shadowTexel).r;
      lit += (proj.z - bias <= depth) ? 1.0 : 0.0;
    }
  }
  return lit / 9.0;
}

float blueprintPattern(vec2 xz) {
  // Subtle organic topographic contour rings + crisp architectural drafting grid
  float warp = sin(xz.x * 0.14 + 0.5) * cos(xz.y * 0.13 - 0.3) * 1.45;
  float r = length(xz) + warp;
  float contour = smoothstep(0.085, 0.0, abs(fract(r / 7.5) - 0.5) * 7.5);
  vec2 gMajor = abs(fract(xz / 8.0 + 0.5) - 0.5) * 8.0;
  float gridMajor = smoothstep(0.065, 0.0, min(gMajor.x, gMajor.y));
  vec2 gMinor = abs(fract(xz / 2.0 + 0.5) - 0.5) * 2.0;
  float gridMinor = smoothstep(0.032, 0.0, min(gMinor.x, gMinor.y));
  return clamp(contour * 0.42 + gridMajor * 0.55 + gridMinor * 0.22, 0.0, 1.0);
}

void main() {
  vec3 N = normalize(v_normal);
  vec3 L = normalize(u_sunDir);
  vec3 V = normalize(u_eyePos - v_worldPos);

  vec3 base = v_color;

  // Material 0.05: Low-glare midnight dark-blue tech blueprint tile with soft cyan-slate drafting grid
  if (v_shade > 0.02 && v_shade < 0.12) {
    float bp = blueprintPattern(v_worldPos.xz);
    base = mix(base, vec3(0.24, 0.42, 0.56), bp * 0.26);
  }

  // Material 0.95: Outer midnight architectural blueprint perimeter with topographic contours
  if (v_shade > 0.85) {
    float bp = blueprintPattern(v_worldPos.xz);
    base = mix(base, vec3(0.26, 0.46, 0.62), bp * 0.30);
  }

  // Material 0.65: Deep midnight San Francisco Bay water with gentle moonlit wave shimmer
  if (v_shade > 0.55 && v_shade < 0.80) {
    float wave = sin(v_worldPos.x * 0.55 + v_worldPos.z * 0.35) * cos(v_worldPos.z * 0.48 - v_worldPos.x * 0.22);
    base *= (0.94 + 0.06 * wave);
  }

  float ndotl = max(dot(N, L), 0.0);
  float shadow = (ndotl > 0.01 && v_shade < 0.85) ? sampleShadow(v_lightClip, ndotl) : 1.0;

  // Balanced architectural twilight hemisphere ambient (crisp legibility without muddy blacks)
  vec3 skyCol = vec3(0.34, 0.45, 0.60);
  vec3 gndCol = vec3(0.14, 0.19, 0.28);
  float hemi = N.y * 0.5 + 0.5;
  vec3 ambient = mix(gndCol, skyCol, hemi) * 0.88;

  // Clean directional key light for crisp low-poly architectural facet separation
  vec3 moonCol = vec3(0.90, 0.93, 1.00);
  float litFactor = mix(0.32, 1.0, shadow);
  vec3 diffuse = moonCol * (ndotl * 0.72 * litFactor);

  // Subtle cool-indigo fill bounce from opposite azimuth so dark low-poly facets stay crisp & legible
  vec3 fillDir = normalize(vec3(-L.x, 0.42, -L.z));
  float fill = max(dot(N, fillDir), 0.0) * 0.22;
  vec3 fillLight = vec3(0.32, 0.44, 0.62) * fill;

  vec3 color = base * (ambient + diffuse + fillLight);

  // Subtle moonlight brushed aluminum / solar panel sheen (shade ~ 0.35..0.38) or midnight bay reflection (shade ~ 0.65)
  vec3 H = normalize(L + V);
  if (v_shade > 0.20 && v_shade < 0.50) {
    float spec = pow(max(dot(N, H), 0.0), 32.0) * 0.38 * shadow;
    color += vec3(0.70, 0.82, 0.96) * spec;
  } else if (v_shade > 0.55 && v_shade < 0.80) {
    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
    float spec = pow(max(dot(N, H), 0.0), 48.0) * 0.26 * shadow;
    color += vec3(0.45, 0.62, 0.80) * (fresnel * 0.20 + spec);
  } else {
    // Crisp cool moonlight rim catch so nighttime maquette silhouettes read cleanly
    float rim = pow(1.0 - max(dot(N, V), 0.0), 3.6) * 0.14 * max(N.y, 0.0);
    color += skyCol * rim;
  }

  // Vivid warm emissive pop (building windows, status LEDs, amber bridge beacons, glowing prisms)
  color += base * v_emissive * 0.92;

  // Deep midnight Silicon Valley horizon blend (#0B111C)
  float dist = length(v_worldPos.xz - u_eyePos.xz * 0.15);
  float fogAmt = smoothstep(56.0, 134.0, dist) * 0.56;
  color = mix(color, vec3(0.043, 0.067, 0.110), fogAmt);

  // Clean gentle highlight rolloff (keeps warm emissives luminous without harsh glare)
  color = color / (vec3(1.0) + max(color - vec3(0.88), vec3(0.0)) * 0.38);

  fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`

const BLUEPRINT_VS = /* glsl */ `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_pos;
uniform mat4 u_viewProj;
uniform vec2 u_center;
out vec2 v_worldXZ;

void main() {
  vec2 xz = a_pos * 180.0 + u_center;
  v_worldXZ = xz;
  gl_Position = u_viewProj * vec4(xz.x, -0.36, xz.y, 1.0);
}
`

const BLUEPRINT_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 v_worldXZ;
out vec4 fragColor;

void main() {
  float r = length(v_worldXZ);
  // Low-glare midnight Silicon Valley architectural blueprint baseplate (#101929 center -> #0B111C outer)
  vec3 innerB = vec3(0.063, 0.098, 0.161);
  vec3 outerB = vec3(0.043, 0.067, 0.110);
  vec3 col = mix(innerB, outerB, smoothstep(10.0, 56.0, r));

  // Soft luminous cyan-slate topographic contour rings (organic Bay Area elevation lines)
  float warp = sin(v_worldXZ.x * 0.11 + 0.4) * cos(v_worldXZ.y * 0.10 - 0.6) * 2.2
             + sin((v_worldXZ.x - v_worldXZ.y) * 0.06) * 1.4;
  float topoVal = r + warp;
  float contourMajor = smoothstep(0.095, 0.0, abs(fract(topoVal / 10.0) - 0.5) * 10.0);
  float contourMinor = smoothstep(0.055, 0.0, abs(fract(topoVal / 5.0) - 0.5) * 5.0);

  // Crisp subtle midnight architectural drafting grid lines
  vec2 gMajor = abs(fract(v_worldXZ / 8.0 + 0.5) - 0.5) * 8.0;
  float gridMajor = smoothstep(0.065, 0.0, min(gMajor.x, gMajor.y));
  vec2 gMinor = abs(fract(v_worldXZ / 2.0 + 0.5) - 0.5) * 2.0;
  float gridMinor = smoothstep(0.030, 0.0, min(gMinor.x, gMinor.y));

  // Subtle luminous datum ring around campus center
  float datumRing = smoothstep(0.075, 0.0, abs(r - 24.0)) * 0.65;

  // Fade drafting lines gently in the far distance so horizon melts smoothly into #0E1726
  float fade = 1.0 - smoothstep(42.0, 122.0, r) * 0.78;
  float ink = clamp(
    (contourMajor * 0.42 + contourMinor * 0.16 + gridMajor * 0.34 + gridMinor * 0.14) * fade,
    0.0,
    1.0
  );
  col = mix(col, vec3(0.24, 0.42, 0.56), ink * 0.38);
  col = mix(col, vec3(0.32, 0.56, 0.72), datumRing * fade * 0.36);

  fragColor = vec4(col, 1.0);
}
`

// ─── WebGL2 Program & Buffer Helpers ───────────────────────────────────────────

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('Failed to create WebGL2 shader')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || 'Unknown shader compile error'
    gl.deleteShader(shader)
    throw new Error(`WebGL2 shader compile failed: ${log}`)
  }
  return shader
}

function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  const prog = gl.createProgram()
  if (!prog) throw new Error('Failed to create WebGL2 program')
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || 'Unknown link error'
    gl.deleteProgram(prog)
    throw new Error(`WebGL2 program link failed: ${log}`)
  }
  return prog
}

type GpuMeshLayer = {
  vao: WebGLVertexArrayObject
  instanceBuffer: WebGLBuffer
  count: number
}

type GpuMeshSet = {
  vertexBuffer: WebGLBuffer
  vertexCount: number
  staticLayer: GpuMeshLayer
  dynamicLayer: GpuMeshLayer
}

const SHADOW_SIZE = 2048
const SUN_RAW: Vec3 = [0.58, 0.78, 0.42]
const SUN_LEN = Math.hypot(SUN_RAW[0], SUN_RAW[1], SUN_RAW[2])
const SUN_DIR: Vec3 = [SUN_RAW[0] / SUN_LEN, SUN_RAW[1] / SUN_LEN, SUN_RAW[2] / SUN_LEN]

export class HexRenderer {
  private readonly canvas: HTMLCanvasElement
  private readonly gl: WebGL2RenderingContext

  private readonly mainProg: WebGLProgram
  private readonly shadowProg: WebGLProgram
  private readonly blueprintProg: WebGLProgram

  private readonly mainLoc: {
    viewProj: WebGLUniformLocation | null
    lightVP: WebGLUniformLocation | null
    sunDir: WebGLUniformLocation | null
    eyePos: WebGLUniformLocation | null
    shadowMap: WebGLUniformLocation | null
    shadowTexel: WebGLUniformLocation | null
  }

  private readonly shadowLoc: {
    lightVP: WebGLUniformLocation | null
  }

  private readonly blueprintLoc: {
    viewProj: WebGLUniformLocation | null
    center: WebGLUniformLocation | null
  }

  private readonly shadowFbo: WebGLFramebuffer
  private readonly shadowTex: WebGLTexture
  private readonly blueprintVao: WebGLVertexArrayObject
  private readonly blueprintVbo: WebGLBuffer

  private readonly meshes: Record<MeshKind, GpuMeshSet>
  private scratchArray = new Float32Array(256 * FLOATS_PER_INSTANCE)

  private cssWidth = 1
  private cssHeight = 1
  private dpr = 1
  private lastViewProj: Float32Array | null = null
  private lastInvViewProj: Float32Array | null = null
  private disposed = false

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    const gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      depth: true,
      powerPreference: 'default',
    })
    if (!gl) {
      throw new Error('WebGL2 context is not available')
    }
    this.gl = gl

    this.mainProg = createProgram(gl, MAIN_VS, MAIN_FS)
    this.shadowProg = createProgram(gl, SHADOW_VS, SHADOW_FS)
    this.blueprintProg = createProgram(gl, BLUEPRINT_VS, BLUEPRINT_FS)

    this.mainLoc = {
      viewProj: gl.getUniformLocation(this.mainProg, 'u_viewProj'),
      lightVP: gl.getUniformLocation(this.mainProg, 'u_lightVP'),
      sunDir: gl.getUniformLocation(this.mainProg, 'u_sunDir'),
      eyePos: gl.getUniformLocation(this.mainProg, 'u_eyePos'),
      shadowMap: gl.getUniformLocation(this.mainProg, 'u_shadowMap'),
      shadowTexel: gl.getUniformLocation(this.mainProg, 'u_shadowTexel'),
    }

    this.shadowLoc = {
      lightVP: gl.getUniformLocation(this.shadowProg, 'u_lightVP'),
    }

    this.blueprintLoc = {
      viewProj: gl.getUniformLocation(this.blueprintProg, 'u_viewProj'),
      center: gl.getUniformLocation(this.blueprintProg, 'u_center'),
    }

    // 2048x2048 Depth Shadow Map FBO
    const shadowTex = gl.createTexture()
    const shadowFbo = gl.createFramebuffer()
    if (!shadowTex || !shadowFbo) {
      throw new Error('Failed to create shadow map resources')
    }
    this.shadowTex = shadowTex
    this.shadowFbo = shadowFbo

    gl.bindTexture(gl.TEXTURE_2D, shadowTex)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.DEPTH_COMPONENT24,
      SHADOW_SIZE,
      SHADOW_SIZE,
      0,
      gl.DEPTH_COMPONENT,
      gl.UNSIGNED_INT,
      null,
    )
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, shadowTex, 0)
    gl.drawBuffers([gl.NONE])
    gl.readBuffer(gl.NONE)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindTexture(gl.TEXTURE_2D, null)

    // Architectural blueprint contour baseplate quad
    const blueprintVao = gl.createVertexArray()
    const blueprintVbo = gl.createBuffer()
    if (!blueprintVao || !blueprintVbo) {
      throw new Error('Failed to create blueprint ground buffers')
    }
    this.blueprintVao = blueprintVao
    this.blueprintVbo = blueprintVbo
    gl.bindVertexArray(blueprintVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, blueprintVbo)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]),
      gl.STATIC_DRAW,
    )
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindVertexArray(null)

    // 5 instanced low-poly mesh sets
    this.meshes = {
      hex: this.createMeshSet(buildHexMesh()),
      box: this.createMeshSet(buildBoxMesh()),
      cyl: this.createMeshSet(buildCylMesh(12)),
      cone: this.createMeshSet(buildConeMesh(8)),
      gable: this.createMeshSet(buildGableMesh()),
      sphere: this.createMeshSet(buildSphereMesh(10, 6)),
    }

    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.enable(gl.CULL_FACE)
    gl.cullFace(gl.BACK)

    const rect = canvas.getBoundingClientRect()
    this.resize(rect.width || canvas.clientWidth || 800, rect.height || canvas.clientHeight || 600)
  }

  private createLayer(vertexBuffer: WebGLBuffer): GpuMeshLayer {
    const gl = this.gl
    const vao = gl.createVertexArray()
    const instanceBuffer = gl.createBuffer()
    if (!vao || !instanceBuffer) throw new Error('Failed to create VAO/VBO')

    gl.bindVertexArray(vao)

    // Per-vertex attributes (pos:3, norm:3)
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
    const vStride = 6 * 4
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, vStride, 0)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, vStride, 3 * 4)

    // Per-instance attributes (4 x vec4)
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer)
    const iStride = FLOATS_PER_INSTANCE * 4
    for (let i = 0; i < 4; i++) {
      const loc = 2 + i
      gl.enableVertexAttribArray(loc)
      gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, iStride, i * 4 * 4)
      gl.vertexAttribDivisor(loc, 1)
    }

    gl.bindVertexArray(null)
    return { vao, instanceBuffer, count: 0 }
  }

  private createMeshSet(data: MeshData): GpuMeshSet {
    const gl = this.gl
    const vertexBuffer = gl.createBuffer()
    if (!vertexBuffer) throw new Error('Failed to create mesh vertex buffer')
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, data.vertices, gl.STATIC_DRAW)

    return {
      vertexBuffer,
      vertexCount: data.vertexCount,
      staticLayer: this.createLayer(vertexBuffer),
      dynamicLayer: this.createLayer(vertexBuffer),
    }
  }

  private packInstances(list: PrimitiveInstance[]): Float32Array {
    const needed = list.length * FLOATS_PER_INSTANCE
    if (this.scratchArray.length < needed) {
      this.scratchArray = new Float32Array(Math.max(needed, this.scratchArray.length * 2))
    }
    const buf = this.scratchArray
    for (let i = 0; i < list.length; i++) {
      const inst = list[i]
      const off = i * FLOATS_PER_INSTANCE
      buf[off + 0] = inst.x
      buf[off + 1] = inst.y
      buf[off + 2] = inst.z
      buf[off + 3] = inst.shade

      buf[off + 4] = inst.sx
      buf[off + 5] = inst.sy
      buf[off + 6] = inst.sz
      buf[off + 7] = inst.emissive

      buf[off + 8] = inst.rx
      buf[off + 9] = inst.ry
      buf[off + 10] = inst.rz
      buf[off + 11] = 0

      buf[off + 12] = inst.r
      buf[off + 13] = inst.g
      buf[off + 14] = inst.b
      buf[off + 15] = 1
    }
    return buf.subarray(0, needed)
  }

  private uploadLayer(layer: GpuMeshLayer, list: PrimitiveInstance[], usage: number): void {
    const gl = this.gl
    layer.count = list.length
    if (list.length === 0) return
    const packed = this.packInstances(list)
    gl.bindBuffer(gl.ARRAY_BUFFER, layer.instanceBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, packed, usage)
  }

  resize(w: number, h: number): void {
    if (this.disposed) return
    const safeW = Math.max(1, Math.floor(w))
    const safeH = Math.max(1, Math.floor(h))
    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2)
    this.cssWidth = safeW
    this.cssHeight = safeH
    this.dpr = dpr

    const pixelW = Math.max(1, Math.round(safeW * dpr))
    const pixelH = Math.max(1, Math.round(safeH * dpr))
    if (this.canvas.width !== pixelW || this.canvas.height !== pixelH) {
      this.canvas.width = pixelW
      this.canvas.height = pixelH
    }
  }

  setStaticBatch(batch: HexBatch | null): void {
    if (this.disposed) return
    const gl = this.gl
    for (const kind of MESH_KINDS) {
      const list = batch ? batch.instances[kind] : []
      this.uploadLayer(this.meshes[kind].staticLayer, list, gl.STATIC_DRAW)
    }
  }

  private computeCameraMatrices(cam: CameraState): { eye: Vec3; viewProj: Float32Array; lightVP: Float32Array } {
    const pitch = Math.max(0.28, Math.min(1.48, cam.pitch))
    const dist = Math.max(6.0, Math.min(140.0, cam.distance))

    const eye: Vec3 = [
      cam.targetX + dist * Math.cos(pitch) * Math.sin(cam.yaw),
      cam.targetY + dist * Math.sin(pitch),
      cam.targetZ + dist * Math.cos(pitch) * Math.cos(cam.yaw),
    ]
    const target: Vec3 = [cam.targetX, cam.targetY, cam.targetZ]
    const aspect = Math.max(0.1, this.cssWidth / Math.max(1, this.cssHeight))

    // Ultra-crisp depth precision: near = 1.5, far = 360 (zero Z-fighting!)
    const proj = mat4Perspective((38 * Math.PI) / 180, aspect, 1.5, 360)
    const view = mat4LookAt(eye, target, [0, 1, 0])
    const viewProj = mat4Multiply(proj, view)

    // Shadow frustum snapped cleanly around camera target
    const orthoHalf = Math.max(18, Math.min(52, dist * 0.92))
    const texelWorld = (orthoHalf * 2) / SHADOW_SIZE
    const snapX = Math.round(cam.targetX / texelWorld) * texelWorld
    const snapZ = Math.round(cam.targetZ / texelWorld) * texelWorld
    const lightEye: Vec3 = [
      snapX + SUN_DIR[0] * 60,
      SUN_DIR[1] * 60,
      snapZ + SUN_DIR[2] * 60,
    ]
    const lightView = mat4LookAt(lightEye, [snapX, 0, snapZ], [0, 1, 0])
    const lightProj = mat4Ortho(-orthoHalf, orthoHalf, -orthoHalf, orthoHalf, 6, 140)
    const lightVP = mat4Multiply(lightProj, lightView)

    return { eye, viewProj, lightVP }
  }

  private drawAllMeshes(useDynamic: boolean): void {
    const gl = this.gl
    for (const kind of MESH_KINDS) {
      const set = this.meshes[kind]
      const layer = useDynamic ? set.dynamicLayer : set.staticLayer
      if (layer.count <= 0) continue
      gl.bindVertexArray(layer.vao)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, set.vertexCount, layer.count)
    }
    gl.bindVertexArray(null)
  }

  render(dynamicBatch: HexBatch, cam: CameraState): void {
    if (this.disposed) return
    const gl = this.gl

    // Upload dynamic batch
    for (const kind of MESH_KINDS) {
      this.uploadLayer(this.meshes[kind].dynamicLayer, dynamicBatch.instances[kind], gl.DYNAMIC_DRAW)
    }

    const { eye, viewProj, lightVP } = this.computeCameraMatrices(cam)
    this.lastViewProj = viewProj
    this.lastInvViewProj = mat4Invert(viewProj)

    // ── Pass 1: 2048x2048 Sun Shadow Map ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo)
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE)
    gl.colorMask(false, false, false, false)
    gl.clear(gl.DEPTH_BUFFER_BIT)
    gl.enable(gl.POLYGON_OFFSET_FILL)
    gl.polygonOffset(1.5, 2.5)
    gl.useProgram(this.shadowProg)
    gl.uniformMatrix4fv(this.shadowLoc.lightVP, false, lightVP)
    this.drawAllMeshes(false)
    this.drawAllMeshes(true)
    gl.disable(gl.POLYGON_OFFSET_FILL)
    gl.colorMask(true, true, true, true)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

    // ── Pass 2: Low-Glare Nighttime Silicon Valley Maquette Render ──
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    // Low-glare midnight Silicon Valley blueprint clear (#0B111C)
    gl.clearColor(0.043, 0.067, 0.110, 1.0)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)

    // Draw modern architectural contour-line blueprint baseplate
    gl.disable(gl.CULL_FACE)
    gl.useProgram(this.blueprintProg)
    gl.uniformMatrix4fv(this.blueprintLoc.viewProj, false, viewProj)
    gl.uniform2f(this.blueprintLoc.center, cam.targetX * 0.25, cam.targetZ * 0.25)
    gl.bindVertexArray(this.blueprintVao)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
    gl.bindVertexArray(null)
    gl.enable(gl.CULL_FACE)

    // Draw instanced low-poly static + dynamic world
    gl.useProgram(this.mainProg)
    gl.uniformMatrix4fv(this.mainLoc.viewProj, false, viewProj)
    gl.uniformMatrix4fv(this.mainLoc.lightVP, false, lightVP)
    gl.uniform3f(this.mainLoc.sunDir, SUN_DIR[0], SUN_DIR[1], SUN_DIR[2])
    gl.uniform3f(this.mainLoc.eyePos, eye[0], eye[1], eye[2])
    gl.uniform2f(this.mainLoc.shadowTexel, 1 / SHADOW_SIZE, 1 / SHADOW_SIZE)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex)
    gl.uniform1i(this.mainLoc.shadowMap, 0)

    this.drawAllMeshes(false)
    this.drawAllMeshes(true)

    gl.bindTexture(gl.TEXTURE_2D, null)
  }

  /** 光线与地面 y=0 求交，O(1) 精确拾取六边形轴坐标 */
  pickHex(cssX: number, cssY: number): HexCoord | null {
    if (!this.lastInvViewProj || this.cssWidth <= 0 || this.cssHeight <= 0) return null

    const ndcX = (cssX / this.cssWidth) * 2 - 1
    const ndcY = 1 - (cssY / this.cssHeight) * 2

    const nearP = mat4TransformVec4(this.lastInvViewProj, ndcX, ndcY, -1, 1)
    const farP = mat4TransformVec4(this.lastInvViewProj, ndcX, ndcY, 1, 1)
    if (Math.abs(nearP[3]) < 1e-7 || Math.abs(farP[3]) < 1e-7) return null

    const ox = nearP[0] / nearP[3]
    const oy = nearP[1] / nearP[3]
    const oz = nearP[2] / nearP[3]

    const fx = farP[0] / farP[3]
    const fy = farP[1] / farP[3]
    const fz = farP[2] / farP[3]

    const dx = fx - ox
    const dy = fy - oy
    const dz = fz - oz

    if (Math.abs(dy) < 1e-6) return null
    const t = -oy / dy
    if (t <= 0) return null

    const hitX = ox + dx * t
    const hitZ = oz + dz * t
    return worldToAxial(hitX, hitZ)
  }

  /** 将画布 CSS 坐标反投影到 y=0 地面世界坐标 (x, z)，用于平滑缩放聚焦 */
  pickGroundPoint(canvasX: number, canvasY: number): [number, number] | null {
    if (!this.lastInvViewProj || this.cssWidth <= 0 || this.cssHeight <= 0) return null
    const ndcX = (canvasX / this.cssWidth) * 2 - 1
    const ndcY = 1 - (canvasY / this.cssHeight) * 2
    const near = mat4TransformVec4(this.lastInvViewProj, ndcX, ndcY, -1, 1)
    const far = mat4TransformVec4(this.lastInvViewProj, ndcX, ndcY, 1, 1)
    if (Math.abs(near[3]) < 1e-6 || Math.abs(far[3]) < 1e-6) return null
    const ox = near[0] / near[3]
    const oy = near[1] / near[3]
    const oz = near[2] / near[3]
    const fx = far[0] / far[3]
    const fy = far[1] / far[3]
    const fz = far[2] / far[3]
    const dy = fy - oy
    if (Math.abs(dy) < 1e-6) return null
    const t = -oy / dy
    if (t <= 0) return null
    return [ox + (fx - ox) * t, oz + (fz - oz) * t]
  }

  /** 将 3D 世界坐标投影到 Canvas CSS 像素坐标（供 HTML 锚点标签叠加） */
  project(world: Vec3): { x: number; y: number; visible: boolean; depth: number } {
    if (!this.lastViewProj) {
      return { x: -9999, y: -9999, visible: false, depth: 1 }
    }
    const [cx, cy, cz, cw] = mat4TransformVec4(this.lastViewProj, world[0], world[1], world[2], 1)
    if (cw <= 0.001) {
      return { x: -9999, y: -9999, visible: false, depth: 1 }
    }
    const ndcX = cx / cw
    const ndcY = cy / cw
    const ndcZ = cz / cw
    const x = (ndcX * 0.5 + 0.5) * this.cssWidth
    const y = (1 - (ndcY * 0.5 + 0.5)) * this.cssHeight
    const visible =
      ndcZ >= -1 &&
      ndcZ <= 1 &&
      ndcX >= -1.2 &&
      ndcX <= 1.2 &&
      ndcY >= -1.2 &&
      ndcY <= 1.2
    return { x, y, visible, depth: ndcZ }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const gl = this.gl
    for (const kind of MESH_KINDS) {
      const m = this.meshes[kind]
      gl.deleteBuffer(m.vertexBuffer)
      gl.deleteBuffer(m.staticLayer.instanceBuffer)
      gl.deleteVertexArray(m.staticLayer.vao)
      gl.deleteBuffer(m.dynamicLayer.instanceBuffer)
      gl.deleteVertexArray(m.dynamicLayer.vao)
    }
    gl.deleteBuffer(this.blueprintVbo)
    gl.deleteVertexArray(this.blueprintVao)
    gl.deleteTexture(this.shadowTex)
    gl.deleteFramebuffer(this.shadowFbo)
    gl.deleteProgram(this.mainProg)
    gl.deleteProgram(this.shadowProg)
    gl.deleteProgram(this.blueprintProg)
  }
}
