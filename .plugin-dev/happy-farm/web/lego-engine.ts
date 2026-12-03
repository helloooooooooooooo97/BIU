/**
 * 零依赖原生 WebGL2 3D 乐高体素引擎：
 * - Instanced 乐高砖块 + 圆柱凸点（stud）双 Pass 实例化渲染（数千积木稳定 60fps）
 * - 真实方向光 Shadow Map（PCF 2x2 柔阴影）+ ABS 塑料高光 + 砖块边缘微倒角着色
 * - 可切换「高清体素 / 复古乐高像素风」分辨率渲染管线
 * - 阻尼 3D 轨道相机（360° 旋转、平移、缩放、预设视角）+ 精准 AABB 射线拾取 + 3D 积木爆裂粒子
 */

export type Vec3 = [number, number, number]

export type BrickInstance = {
  /** 中心位置 (x, y, z) */
  x: number
  y: number
  z: number
  /** 尺寸 (w, h, d) */
  w: number
  h: number
  d: number
  /** RGB 0..1 */
  r: number
  g: number
  b: number
  /** 绕 Y 轴旋转（弧度） */
  rotY?: number
  /** 透明度 0..1（1 为实心不透明） */
  alpha?: number
  /** 自发光强度 0..1（如熔断警灯、灯光、金色成熟光芒） */
  emissive?: number
}

export type StudInstance = {
  x: number
  y: number
  z: number
  radius: number
  height: number
  r: number
  g: number
  b: number
  alpha?: number
  emissive?: number
}

export type HitBox = {
  id: string
  kind:
    | 'plot'
    | 'empty'
    | 'empty-bug'
    | 'empty-issue'
    | 'well'
    | 'empty-well'
    | 'farmer'
    | 'shed'
    | 'barn'
    | 'spawn-pad'
    | 'rocket'
  min: Vec3
  max: Vec3
  anchor: Vec3
  payload?: unknown
}

export type PointLight = {
  x: number
  y: number
  z: number
  r: number
  g: number
  b: number
  radius: number
  intensity: number
}

export type ProjectedAnchor = {
  id: string
  x: number
  y: number
  visible: boolean
  depth: number
}

export type CameraState = {
  yaw: number
  pitch: number
  distance: number
  targetX: number
  targetY: number
  targetZ: number
}

export type Particle = {
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  rotY: number
  vRot: number
  size: number
  r: number
  g: number
  b: number
  life: number
  maxLife: number
}

/** Hex 颜色 (#rrggbb) 转线性友好 0..1 RGB */
const colorCache = new Map<string, [number, number, number]>()
export function hexToRgb(hex: string): [number, number, number] {
  const hit = colorCache.get(hex)
  if (hit) return hit
  const clean = hex.startsWith('#') ? hex.slice(1) : hex
  const num = parseInt(clean, 16)
  const rgb: [number, number, number] = [
    ((num >> 16) & 255) / 255,
    ((num >> 8) & 255) / 255,
    (num & 255) / 255,
  ]
  colorCache.set(hex, rgb)
  return rgb
}

export class LegoBatch {
  bricks: BrickInstance[] = []
  studs: StudInstance[] = []
  hitBoxes: HitBox[] = []
  lights: PointLight[] = []

  clear() {
    this.bricks.length = 0
    this.studs.length = 0
    this.hitBoxes.length = 0
    this.lights.length = 0
  }

  /** 添加一个局部点光源（夜间乐高路灯、警灯、发光水井、建筑暖窗等） */
  light(x: number, y: number, z: number, hex: string, radius = 14, intensity = 1.2) {
    const [r, g, b] = hexToRgb(hex)
    this.lights.push({ x, y, z, r, g, b, radius, intensity })
  }

  /**
   * 添加一块带可选顶面凸点（studs）的乐高积木。
   * (x, y, z) 为底面中心坐标，方便像搭积木一样从 y=0 往上叠放！
   */
  brick(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    hex: string,
    opts?: {
      studs?: boolean
      studStep?: number
      studHeight?: number
      rotY?: number
      alpha?: number
      emissive?: number
      studColor?: string
    },
  ) {
    const [r, g, b] = hexToRgb(hex)
    const rotY = opts?.rotY ?? 0
    const alpha = opts?.alpha ?? 1
    const emissive = opts?.emissive ?? 0
    this.bricks.push({
      x,
      y: y + h * 0.5,
      z,
      w,
      h,
      d,
      r,
      g,
      b,
      rotY,
      alpha,
      emissive,
    })

    if (opts?.studs) {
      const step = opts.studStep ?? 1
      const cols = Math.max(1, Math.floor(w / step + 0.001))
      const rows = Math.max(1, Math.floor(d / step + 0.001))
      const [sr, sg, sb] = opts.studColor ? hexToRgb(opts.studColor) : [r, g, b]
      const radius = step * 0.29
      const studH = opts.studHeight ?? Math.min(0.18, step * 0.19)
      const cos = rotY ? Math.cos(rotY) : 1
      const sin = rotY ? Math.sin(rotY) : 0
      const startX = -((cols - 1) * step) * 0.5
      const startZ = -((rows - 1) * step) * 0.5
      for (let ix = 0; ix < cols; ix++) {
        for (let iz = 0; iz < rows; iz++) {
          const lx = startX + ix * step
          const lz = startZ + iz * step
          const wx = x + lx * cos + lz * sin
          const wz = z - lx * sin + lz * cos
          this.studs.push({
            x: wx,
            y: y + h + studH * 0.5,
            z: wz,
            radius,
            height: studH,
            r: sr,
            g: sg,
            b: sb,
            alpha,
            emissive,
          })
        }
      }
    }
  }

  /** 直接添加一个乐高圆柱件（如人仔脑袋、圆形灯、水桶、凸点） */
  cylinder(
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
    hex: string,
    opts?: { alpha?: number; emissive?: number },
  ) {
    const [r, g, b] = hexToRgb(hex)
    this.studs.push({
      x,
      y: y + height * 0.5,
      z,
      radius,
      height,
      r,
      g,
      b,
      alpha: opts?.alpha ?? 1,
      emissive: opts?.emissive ?? 0,
    })
  }

  addHitBox(box: HitBox) {
    this.hitBoxes.push(box)
  }
}

/* ==================== 矩阵数学（列主序 Float32Array） ==================== */

function mat4Identity(): Float32Array {
  const m = new Float32Array(16)
  m[0] = 1
  m[5] = 1
  m[10] = 1
  m[15] = 1
  return m
}

function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16)
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!
    const b1 = b[col * 4 + 1]!
    const b2 = b[col * 4 + 2]!
    const b3 = b[col * 4 + 3]!
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3
  }
  return out
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad * 0.5)
  const nf = 1 / (near - far)
  const m = new Float32Array(16)
  m[0] = f / aspect
  m[5] = f
  m[10] = (far + near) * nf
  m[11] = -1
  m[14] = 2 * far * near * nf
  return m
}

function mat4Ortho(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number,
): Float32Array {
  const m = new Float32Array(16)
  const lr = 1 / (left - right)
  const bt = 1 / (bottom - top)
  const nf = 1 / (near - far)
  m[0] = -2 * lr
  m[5] = -2 * bt
  m[10] = 2 * nf
  m[12] = (left + right) * lr
  m[13] = (top + bottom) * bt
  m[14] = (far + near) * nf
  m[15] = 1
  return m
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

  const m = mat4Identity()
  m[0] = xx
  m[4] = xy
  m[8] = xz
  m[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2])
  m[1] = yx
  m[5] = yy
  m[9] = yz
  m[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2])
  m[2] = zx
  m[6] = zy
  m[10] = zz
  m[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2])
  return m
}

function mat4Invert(m: Float32Array): Float32Array | null {
  const out = new Float32Array(16)
  const a00 = m[0]!, a01 = m[1]!, a02 = m[2]!, a03 = m[3]!
  const a10 = m[4]!, a11 = m[5]!, a12 = m[6]!, a13 = m[7]!
  const a20 = m[8]!, a21 = m[9]!, a22 = m[10]!, a23 = m[11]!
  const a30 = m[12]!, a31 = m[13]!, a32 = m[14]!, a33 = m[15]!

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
  if (!det) return null
  det = 1 / det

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

function transformVec4(m: Float32Array, x: number, y: number, z: number, w: number): [number, number, number, number] {
  return [
    m[0]! * x + m[4]! * y + m[8]! * z + m[12]! * w,
    m[1]! * x + m[5]! * y + m[9]! * z + m[13]! * w,
    m[2]! * x + m[6]! * y + m[10]! * z + m[14]! * w,
    m[3]! * x + m[7]! * y + m[11]! * z + m[15]! * w,
  ]
}

/* ==================== 几何体生成（立方体 & 圆柱凸点） ==================== */

function createBoxGeometry(): Float32Array {
  // 每个顶点：pos(3) + normal(3) + uv(2) = 8 floats
  const faces: Array<{ n: Vec3; v: Array<[number, number, number, number, number]> }> = [
    // +Y top
    {
      n: [0, 1, 0],
      v: [
        [-0.5, 0.5, 0.5, 0, 1],
        [0.5, 0.5, 0.5, 1, 1],
        [0.5, 0.5, -0.5, 1, 0],
        [-0.5, 0.5, -0.5, 0, 0],
      ],
    },
    // -Y bottom
    {
      n: [0, -1, 0],
      v: [
        [-0.5, -0.5, -0.5, 0, 0],
        [0.5, -0.5, -0.5, 1, 0],
        [0.5, -0.5, 0.5, 1, 1],
        [-0.5, -0.5, 0.5, 0, 1],
      ],
    },
    // +Z front
    {
      n: [0, 0, 1],
      v: [
        [-0.5, -0.5, 0.5, 0, 0],
        [0.5, -0.5, 0.5, 1, 0],
        [0.5, 0.5, 0.5, 1, 1],
        [-0.5, 0.5, 0.5, 0, 1],
      ],
    },
    // -Z back
    {
      n: [0, 0, -1],
      v: [
        [0.5, -0.5, -0.5, 0, 0],
        [-0.5, -0.5, -0.5, 1, 0],
        [-0.5, 0.5, -0.5, 1, 1],
        [0.5, 0.5, -0.5, 0, 1],
      ],
    },
    // +X right
    {
      n: [1, 0, 0],
      v: [
        [0.5, -0.5, 0.5, 0, 0],
        [0.5, -0.5, -0.5, 1, 0],
        [0.5, 0.5, -0.5, 1, 1],
        [0.5, 0.5, 0.5, 0, 1],
      ],
    },
    // -X left
    {
      n: [-1, 0, 0],
      v: [
        [-0.5, -0.5, -0.5, 0, 0],
        [-0.5, -0.5, 0.5, 1, 0],
        [-0.5, 0.5, 0.5, 1, 1],
        [-0.5, 0.5, -0.5, 0, 1],
      ],
    },
  ]

  const out: number[] = []
  const idx = [0, 1, 2, 0, 2, 3]
  for (const f of faces) {
    for (const i of idx) {
      const p = f.v[i]!
      out.push(p[0], p[1], p[2], f.n[0], f.n[1], f.n[2], p[3], p[4])
    }
  }
  return new Float32Array(out)
}

function createCylinderGeometry(segments = 12): Float32Array {
  // 半径 1、高 1（从 y=-0.5 到 y=+0.5）
  const out: number[] = []
  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2
    const a1 = ((i + 1) / segments) * Math.PI * 2
    const c0 = Math.cos(a0)
    const s0 = Math.sin(a0)
    const c1 = Math.cos(a1)
    const s1 = Math.sin(a1)

    // 侧面两三角形
    out.push(c0, -0.5, s0, c0, 0, s0, 0.5, 0.1)
    out.push(c0, 0.5, s0, c0, 0, s0, 0.5, 0.9)
    out.push(c1, 0.5, s1, c1, 0, s1, 0.5, 0.9)

    out.push(c0, -0.5, s0, c0, 0, s0, 0.5, 0.1)
    out.push(c1, 0.5, s1, c1, 0, s1, 0.5, 0.9)
    out.push(c1, -0.5, s1, c1, 0, s1, 0.5, 0.1)

    // 顶盖
    out.push(0, 0.5, 0, 0, 1, 0, 0.5, 0.5)
    out.push(c1, 0.5, s1, 0, 1, 0, 0.5 + c1 * 0.48, 0.5 + s1 * 0.48)
    out.push(c0, 0.5, s0, 0, 1, 0, 0.5 + c0 * 0.48, 0.5 + s0 * 0.48)
  }
  return new Float32Array(out)
}

/* ==================== GLSL 300 es Shaders ==================== */

const SHADOW_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 3) in vec4 aInstPosRot;   // xyz, rotY
layout(location = 4) in vec3 aInstScale;    // w, h, d

uniform mat4 uLightVP;

void main() {
  vec3 p = aPos * aInstScale;
  float c = cos(aInstPosRot.w);
  float s = sin(aInstPosRot.w);
  vec3 rotated = vec3(p.x * c + p.z * s, p.y, -p.x * s + p.z * c);
  vec4 worldPos = vec4(rotated + aInstPosRot.xyz, 1.0);
  gl_Position = uLightVP * worldPos;
}
`

const SHADOW_FRAG = `#version 300 es
precision highp float;
void main() {}
`

const MAIN_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUv;
layout(location = 3) in vec4 aInstPosRot;   // xyz, rotY
layout(location = 4) in vec3 aInstScale;    // w, h, d
layout(location = 5) in vec4 aInstColor;    // rgb, alpha
layout(location = 6) in float aInstEmissive;

uniform mat4 uViewProj;
uniform mat4 uLightVP;

out vec3 vNormal;
out vec3 vWorldPos;
out vec2 vUv;
out vec4 vColor;
out float vEmissive;
out vec4 vShadowCoord;
out vec3 vScale;

void main() {
  vec3 p = aPos * aInstScale;
  float c = cos(aInstPosRot.w);
  float s = sin(aInstPosRot.w);
  vec3 rotated = vec3(p.x * c + p.z * s, p.y, -p.x * s + p.z * c);
  vec3 nRot = vec3(aNormal.x * c + aNormal.z * s, aNormal.y, -aNormal.x * s + aNormal.z * c);
  vec3 worldPos = rotated + aInstPosRot.xyz;

  vNormal = normalize(nRot);
  vWorldPos = worldPos;
  vUv = aUv;
  vColor = aInstColor;
  vEmissive = aInstEmissive;
  vShadowCoord = uLightVP * vec4(worldPos + vNormal * 0.04, 1.0);
  vScale = aInstScale;

  gl_Position = uViewProj * vec4(worldPos, 1.0);
}
`

export const MAX_POINT_LIGHTS = 24

const MAIN_FRAG = `#version 300 es
precision highp float;
precision highp sampler2DShadow;

in vec3 vNormal;
in vec3 vWorldPos;
in vec2 vUv;
in vec4 vColor;
in float vEmissive;
in vec4 vShadowCoord;
in vec3 vScale;

uniform vec3 uCameraPos;
uniform vec3 uSunDir;
uniform sampler2DShadow uShadowMap;
uniform vec2 uShadowTexel;
uniform float uPixelStyle;
uniform float uIsStud;
uniform int uLightCount;
uniform vec4 uLightPosRadius[${MAX_POINT_LIGHTS}];
uniform vec4 uLightColorInt[${MAX_POINT_LIGHTS}];

out vec4 outColor;

float calcShadow(vec4 sc, float ndotl) {
  vec3 proj = sc.xyz / sc.w;
  proj = proj * 0.5 + 0.5;
  if (proj.x < 0.0 || proj.x > 1.0 || proj.y < 0.0 || proj.y > 1.0 || proj.z > 1.0) {
    return 1.0;
  }
  float bias = max(0.0034 * (1.0 - ndotl), 0.0010);
  float z = proj.z - bias;
  float sum = 0.0;
  sum += texture(uShadowMap, vec3(proj.xy + vec2(-0.5, -0.5) * uShadowTexel, z));
  sum += texture(uShadowMap, vec3(proj.xy + vec2( 0.5, -0.5) * uShadowTexel, z));
  sum += texture(uShadowMap, vec3(proj.xy + vec2(-0.5,  0.5) * uShadowTexel, z));
  sum += texture(uShadowMap, vec3(proj.xy + vec2( 0.5,  0.5) * uShadowTexel, z));
  return mix(0.26, 1.0, sum * 0.25);
}

vec3 acesToneMap(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

void main() {
  vec3 N = normalize(vNormal);
  vec3 L = normalize(uSunDir);
  vec3 V = normalize(uCameraPos - vWorldPos);
  vec3 H = normalize(L + V);

  // sRGB -> Linear（乐高高纯度 ABS 塑料色，线性空间精准受光）
  vec3 baseLinear = pow(max(vColor.rgb, vec3(0.001)), vec3(2.2));

  float ndotl = max(dot(N, L), 0.0);
  float shadow = calcShadow(vShadowCoord, ndotl);

  // 真·深邃暗夜果冻乐高布光：丝绒午夜蓝底色 + 银蓝月光主光，衬托透明亚克力果冻砖与 24 路暖/青点光源
  float hemi = N.y * 0.5 + 0.5;
  float isJelly = step(vColor.a, 0.985);
  vec3 ambient = mix(vec3(0.044, 0.056, 0.115), vec3(0.125, 0.172, 0.305), hemi);
  vec3 keyDiffuse = vec3(0.48, 0.58, 0.84) * ndotl * shadow * 0.58;

  // ABS 塑料与果冻亚克力高光（大块地面抑制反白，果冻透明件叠加清漆锐利高光）
  float isLargeGround = smoothstep(8.0, 18.0, max(vScale.x, vScale.z));
  float specPow = mix(64.0, 34.0, uIsStud);
  float specMask = mix(1.0, 0.16, isLargeGround);
  float ndoth = max(dot(N, H), 0.0);
  float spec = pow(ndoth, specPow) * shadow * (0.22 + 0.15 * uIsStud) * specMask;
  float jellyClearCoat = pow(ndoth, 84.0) * (0.55 + 0.35 * shadow) * mix(1.0, 0.45, isLargeGround) * isJelly;

  // 柔和月蓝轮廓边缘光 + 果冻亚克力 Fresnel 透光边缘折射
  float ndotv = max(dot(N, V), 0.0);
  float fresnel = pow(1.0 - ndotv, 2.15);
  float rim = pow(1.0 - ndotv, 3.4) * 0.16 * mix(1.0, 0.22, isLargeGround);
  vec3 rimColor = vec3(0.36, 0.54, 0.98) * rim;
  vec3 jellyRim = mix(baseLinear, vec3(0.95, 0.99, 1.0), 0.42) * fresnel * 0.86 * mix(1.0, 0.58, isLargeGround) * isJelly;

  // 果冻亚克力次表面散射（Fake SSS：内部透亮果冻柔光，背光与侧光均晶莹通透）
  float backlight = pow(clamp(dot(V, -L), 0.0, 1.0), 2.0) * 0.55 + 0.45;
  vec3 jellySSS = baseLinear * (0.34 + 0.40 * backlight) * (0.82 + 0.28 * hemi) * isJelly;

  // 24 路动态局部点光源（琥珀路灯、蘑菇屋暖窗、火箭尾焰、青光水井、红警灯，在乐高凸点边缘折射星光）
  vec3 pointAccum = vec3(0.0);
  vec3 pointSpec = vec3(0.0);
  for (int i = 0; i < ${MAX_POINT_LIGHTS}; i++) {
    if (i >= uLightCount) break;
    vec3 lPos = uLightPosRadius[i].xyz;
    float radius = max(uLightPosRadius[i].w, 0.1);
    vec3 lCol = uLightColorInt[i].rgb;
    float lInt = uLightColorInt[i].w;
    vec3 toL = lPos - vWorldPos;
    float d = length(toL);
    if (d < radius) {
      vec3 lDir = toL / max(d, 0.001);
      float att = 1.0 - smoothstep(0.0, radius, d);
      att = att * att;
      float pNdotL = max(dot(N, lDir), 0.22);
      pointAccum += lCol * (pNdotL * att * lInt * 1.15);
      vec3 pH = normalize(lDir + V);
      float pPow = mix(42.0, 26.0, uIsStud);
      float pS = pow(max(dot(N, pH), 0.0), pPow) * att * lInt * (0.28 + 0.34 * uIsStud) * specMask;
      pointSpec += lCol * pS;
    }
  }

  // 乐高砖块拼接微倒角（不透明件干净暗缝，果冻透明件改为亮晶晶棱边内折射）
  float edgeDist = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
  float seamWidth = mix(0.052, 0.018, clamp(max(vScale.x, vScale.z) / 14.0, 0.0, 1.0));
  float seam = mix(smoothstep(0.0, seamWidth, edgeDist), 1.0, uIsStud * 0.65);
  float bevel = mix(mix(0.78, 1.0, seam), 1.0, isJelly * 0.72);
  float jellyEdge = (1.0 - smoothstep(0.0, seamWidth * 1.55, edgeDist)) * (1.0 - uIsStud * 0.55) * isJelly;
  vec3 jellyEdgeGlow = mix(baseLinear, vec3(1.0), 0.52) * jellyEdge * 0.42;

  // 乐高凸点顶环微高光（月光反射 + 局部彩色点光源环边闪烁）
  float studRim = 0.0;
  if (uIsStud > 0.5 && N.y > 0.8) {
    float r = length(vUv - vec2(0.5));
    studRim = smoothstep(0.30, 0.43, r) * (1.0 - smoothstep(0.43, 0.50, r));
  }
  vec3 studSparkle = (vec3(0.68, 0.78, 1.0) * (0.09 + 0.07 * shadow) + pointAccum * 0.42) * studRim;

  vec3 lit = baseLinear * (ambient + keyDiffuse + pointAccum) * bevel
    + vec3(0.84, 0.89, 1.0) * spec
    + vec3(0.96, 0.99, 1.0) * jellyClearCoat
    + studSparkle
    + pointSpec
    + rimColor * bevel
    + jellySSS
    + jellyRim
    + jellyEdgeGlow;

  // 自发光乐高透明件（暖窗/问号砖/熔岩/能量光束/火箭尾焰/果冻晶核）
  lit += baseLinear * (vEmissive * 2.25);

  // 深空宇宙靛蓝远景雾
  float dist = length(uCameraPos - vWorldPos);
  float fog = clamp((dist - 165.0) / 185.0, 0.0, 0.38);
  vec3 nightFog = vec3(0.014, 0.019, 0.056);
  lit = mix(lit, nightFog, fog);

  // ACES Filmic Tone Mapping + 玩具色彩鲜活度保真 (1.16) + Gamma 2.2
  vec3 mapped = acesToneMap(lit * 1.18);
  float luma = dot(mapped, vec3(0.2126, 0.7152, 0.0722));
  mapped = clamp(mix(vec3(luma), mapped, 1.16), 0.0, 1.0);
  vec3 srgb = pow(mapped, vec3(1.0 / 2.2));

  if (uPixelStyle > 0.5) {
    srgb = floor(srgb * 22.0 + 0.5) / 22.0;
  }

  // 果冻透明件按视角厚度渐变不透明度（中心通透、边缘凝聚晶体质感）
  float finalAlpha = mix(vColor.a, clamp(vColor.a + fresnel * 0.26 + jellyEdge * 0.16, 0.0, 0.96), isJelly);
  outColor = vec4(srgb, finalAlpha);
}
`

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const shader = gl.createShader(type)!
  gl.shaderSource(shader, src)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(`Shader compile error: ${info}`)
  }
  return shader
}

function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  const prog = gl.createProgram()!
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog)
    gl.deleteProgram(prog)
    throw new Error(`Program link error: ${info}`)
  }
  return prog
}

const INSTANCE_FLOATS = 12 // posRot(4) + scale(3) + color(4) + emissive(1)
const SHADOW_SIZE = 2048

export class LegoRenderer {
  private gl: WebGL2RenderingContext
  private canvas: HTMLCanvasElement
  private mainProg: WebGLProgram
  private shadowProg: WebGLProgram

  private boxGeomVbo: WebGLBuffer
  private boxVertCount: number
  private studGeomVbo: WebGLBuffer
  private studVertCount: number

  // 动态批次 VAO / 实例 VBO
  private boxVao: WebGLVertexArrayObject
  private boxInstBuf: WebGLBuffer
  private boxTransVao: WebGLVertexArrayObject
  private boxTransInstBuf: WebGLBuffer
  private studVao: WebGLVertexArrayObject
  private studInstBuf: WebGLBuffer
  private studTransVao: WebGLVertexArrayObject
  private studTransInstBuf: WebGLBuffer

  // 静态批次 VAO / 实例 VBO（setStaticBatch 一次性上传 STATIC_DRAW，60fps 零重复上传）
  private staticBoxVao: WebGLVertexArrayObject
  private staticBoxInstBuf: WebGLBuffer
  private staticBoxTransVao: WebGLVertexArrayObject
  private staticBoxTransInstBuf: WebGLBuffer
  private staticStudVao: WebGLVertexArrayObject
  private staticStudInstBuf: WebGLBuffer
  private staticStudTransVao: WebGLVertexArrayObject
  private staticStudTransInstBuf: WebGLBuffer
  private staticOpaqueBoxCount = 0
  private staticTransBoxCount = 0
  private staticStudCount = 0
  private staticTransStudCount = 0
  private staticLights: PointLight[] = []

  private shadowFbo: WebGLFramebuffer
  private shadowTex: WebGLTexture

  private mainLocs: Record<string, WebGLUniformLocation | null>
  private shadowLocLightVP: WebGLUniformLocation | null

  private boxData = new Float32Array(12288 * INSTANCE_FLOATS)
  private boxTransData = new Float32Array(2048 * INSTANCE_FLOATS)
  private studData = new Float32Array(32768 * INSTANCE_FLOATS)
  private studTransData = new Float32Array(4096 * INSTANCE_FLOATS)
  private lightPosBuf = new Float32Array(MAX_POINT_LIGHTS * 4)
  private lightColBuf = new Float32Array(MAX_POINT_LIGHTS * 4)

  private viewProj = mat4Identity()
  private invViewProj = mat4Identity()
  private lightVP = mat4Identity()
  private pixelStyle = false
  private cssWidth = 800
  private cssHeight = 500
  private disposed = false

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    })
    if (!gl) {
      throw new Error('WebGL2 unavailable')
    }
    this.gl = gl
    this.canvas = canvas
    this.mainProg = createProgram(gl, MAIN_VERT, MAIN_FRAG)
    this.shadowProg = createProgram(gl, SHADOW_VERT, SHADOW_FRAG)

    this.mainLocs = {
      uViewProj: gl.getUniformLocation(this.mainProg, 'uViewProj'),
      uLightVP: gl.getUniformLocation(this.mainProg, 'uLightVP'),
      uCameraPos: gl.getUniformLocation(this.mainProg, 'uCameraPos'),
      uSunDir: gl.getUniformLocation(this.mainProg, 'uSunDir'),
      uShadowMap: gl.getUniformLocation(this.mainProg, 'uShadowMap'),
      uShadowTexel: gl.getUniformLocation(this.mainProg, 'uShadowTexel'),
      uPixelStyle: gl.getUniformLocation(this.mainProg, 'uPixelStyle'),
      uIsStud: gl.getUniformLocation(this.mainProg, 'uIsStud'),
      uLightCount: gl.getUniformLocation(this.mainProg, 'uLightCount'),
      uLightPosRadius: gl.getUniformLocation(this.mainProg, 'uLightPosRadius'),
      uLightColorInt: gl.getUniformLocation(this.mainProg, 'uLightColorInt'),
    }
    this.shadowLocLightVP = gl.getUniformLocation(this.shadowProg, 'uLightVP')

    // 共享立方体几何 VBO + 动态/静态 VAO
    const boxVerts = createBoxGeometry()
    this.boxVertCount = boxVerts.length / 8
    this.boxGeomVbo = this.createGeometryVbo(boxVerts)

    const dynBox = this.createInstancedVao(this.boxGeomVbo)
    this.boxVao = dynBox.vao
    this.boxInstBuf = dynBox.instBuf

    const dynBoxTrans = this.createInstancedVao(this.boxGeomVbo)
    this.boxTransVao = dynBoxTrans.vao
    this.boxTransInstBuf = dynBoxTrans.instBuf

    const stBox = this.createInstancedVao(this.boxGeomVbo)
    this.staticBoxVao = stBox.vao
    this.staticBoxInstBuf = stBox.instBuf

    const stBoxTrans = this.createInstancedVao(this.boxGeomVbo)
    this.staticBoxTransVao = stBoxTrans.vao
    this.staticBoxTransInstBuf = stBoxTrans.instBuf

    // 共享圆柱凸点几何 VBO + 动态/静态 VAO
    const studVerts = createCylinderGeometry(12)
    this.studVertCount = studVerts.length / 8
    this.studGeomVbo = this.createGeometryVbo(studVerts)

    const dynStud = this.createInstancedVao(this.studGeomVbo)
    this.studVao = dynStud.vao
    this.studInstBuf = dynStud.instBuf

    const dynStudTrans = this.createInstancedVao(this.studGeomVbo)
    this.studTransVao = dynStudTrans.vao
    this.studTransInstBuf = dynStudTrans.instBuf

    const stStud = this.createInstancedVao(this.studGeomVbo)
    this.staticStudVao = stStud.vao
    this.staticStudInstBuf = stStud.instBuf

    const stStudTrans = this.createInstancedVao(this.studGeomVbo)
    this.staticStudTransVao = stStudTrans.vao
    this.staticStudTransInstBuf = stStudTrans.instBuf

    // 阴影贴图 FBO
    const shadowTex = gl.createTexture()!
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
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL)
    this.shadowTex = shadowTex

    const shadowFbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, shadowTex, 0)
    gl.drawBuffers([gl.NONE])
    gl.readBuffer(gl.NONE)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    this.shadowFbo = shadowFbo

    // 夜间月光斜射矩阵（覆盖超大分区乐高沙盘）
    const lightView = mat4LookAt([68, 92, 58], [0, 0, 0], [0, 1, 0])
    const lightProj = mat4Ortho(-88, 88, -76, 76, 10, 260)
    this.lightVP = mat4Multiply(lightProj, lightView)
  }

  private createGeometryVbo(verts: Float32Array): WebGLBuffer {
    const gl = this.gl
    const vbo = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW)
    return vbo
  }

  private createInstancedVao(geomVbo: WebGLBuffer): { vao: WebGLVertexArrayObject; instBuf: WebGLBuffer } {
    const gl = this.gl
    const vao = gl.createVertexArray()!
    gl.bindVertexArray(vao)

    gl.bindBuffer(gl.ARRAY_BUFFER, geomVbo)
    const stride = 8 * 4
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 3 * 4)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 6 * 4)

    const instBuf = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf)
    const iStride = INSTANCE_FLOATS * 4
    gl.enableVertexAttribArray(3)
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, iStride, 0)
    gl.vertexAttribDivisor(3, 1)

    gl.enableVertexAttribArray(4)
    gl.vertexAttribPointer(4, 3, gl.FLOAT, false, iStride, 4 * 4)
    gl.vertexAttribDivisor(4, 1)

    gl.enableVertexAttribArray(5)
    gl.vertexAttribPointer(5, 4, gl.FLOAT, false, iStride, 7 * 4)
    gl.vertexAttribDivisor(5, 1)

    gl.enableVertexAttribArray(6)
    gl.vertexAttribPointer(6, 1, gl.FLOAT, false, iStride, 11 * 4)
    gl.vertexAttribDivisor(6, 1)

    gl.bindVertexArray(null)
    return { vao, instBuf }
  }

  /**
   * 打包并一次性上传静态场景批次（地形、地壳、瀑布底座、树木、静态建筑、路灯等）至独立 STATIC_DRAW GPU 缓冲。
   * 后续每帧调用 render(dynamicBatch, particles, cam) 时直接复用静态 VBO，避免每帧 60fps 重复打包上传。
   * 传入 null 可清空静态缓存，完全兼容单批次渲染模式。
   */
  setStaticBatch(batch: LegoBatch | null) {
    if (this.disposed) return
    const gl = this.gl
    if (!batch) {
      this.staticOpaqueBoxCount = 0
      this.staticTransBoxCount = 0
      this.staticStudCount = 0
      this.staticTransStudCount = 0
      this.staticLights = []
      return
    }

    let opaqueCount = 0
    let transCount = 0
    for (let i = 0; i < batch.bricks.length; i++) {
      if ((batch.bricks[i]!.alpha ?? 1) < 0.99) transCount++
      else opaqueCount++
    }

    const opaqueBuf = opaqueCount > 0 ? new Float32Array(opaqueCount * INSTANCE_FLOATS) : null
    const transBuf = transCount > 0 ? new Float32Array(transCount * INSTANCE_FLOATS) : null
    let oi = 0
    let ti = 0
    for (let i = 0; i < batch.bricks.length; i++) {
      const b = batch.bricks[i]!
      const isTrans = (b.alpha ?? 1) < 0.99
      const target = isTrans ? transBuf! : opaqueBuf!
      const o = (isTrans ? ti++ : oi++) * INSTANCE_FLOATS
      target[o] = b.x
      target[o + 1] = b.y
      target[o + 2] = b.z
      target[o + 3] = b.rotY ?? 0
      target[o + 4] = b.w
      target[o + 5] = b.h
      target[o + 6] = b.d
      target[o + 7] = b.r
      target[o + 8] = b.g
      target[o + 9] = b.b
      target[o + 10] = isTrans ? (b.alpha ?? 0.6) : 1
      target[o + 11] = b.emissive ?? 0
    }

    this.staticOpaqueBoxCount = opaqueCount
    this.staticTransBoxCount = transCount
    if (opaqueBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.staticBoxInstBuf)
      gl.bufferData(gl.ARRAY_BUFFER, opaqueBuf, gl.STATIC_DRAW)
    }
    if (transBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.staticBoxTransInstBuf)
      gl.bufferData(gl.ARRAY_BUFFER, transBuf, gl.STATIC_DRAW)
    }

    let stOpaqueStudCount = 0
    let stTransStudCount = 0
    for (let i = 0; i < batch.studs.length; i++) {
      if ((batch.studs[i]!.alpha ?? 1) < 0.99) stTransStudCount++
      else stOpaqueStudCount++
    }
    this.staticStudCount = stOpaqueStudCount
    this.staticTransStudCount = stTransStudCount
    const studOpaqueBuf = stOpaqueStudCount > 0 ? new Float32Array(stOpaqueStudCount * INSTANCE_FLOATS) : null
    const studTransBuf = stTransStudCount > 0 ? new Float32Array(stTransStudCount * INSTANCE_FLOATS) : null
    let soi = 0
    let sti = 0
    for (let i = 0; i < batch.studs.length; i++) {
      const s = batch.studs[i]!
      const isTrans = (s.alpha ?? 1) < 0.99
      const target = isTrans ? studTransBuf! : studOpaqueBuf!
      const o = (isTrans ? sti++ : soi++) * INSTANCE_FLOATS
      target[o] = s.x
      target[o + 1] = s.y
      target[o + 2] = s.z
      target[o + 3] = 0
      target[o + 4] = s.radius
      target[o + 5] = s.height
      target[o + 6] = s.radius
      target[o + 7] = s.r
      target[o + 8] = s.g
      target[o + 9] = s.b
      target[o + 10] = isTrans ? (s.alpha ?? 0.72) : 1
      target[o + 11] = s.emissive ?? 0
    }
    if (studOpaqueBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.staticStudInstBuf)
      gl.bufferData(gl.ARRAY_BUFFER, studOpaqueBuf, gl.STATIC_DRAW)
    }
    if (studTransBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.staticStudTransInstBuf)
      gl.bufferData(gl.ARRAY_BUFFER, studTransBuf, gl.STATIC_DRAW)
    }

    this.staticLights = batch.lights.map((l) => ({ ...l }))
  }

  setPixelStyle(enabled: boolean) {
    this.pixelStyle = enabled
  }

  resize(width: number, height: number) {
    this.cssWidth = Math.max(1, Math.round(width))
    this.cssHeight = Math.max(1, Math.round(height))
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const scale = this.pixelStyle ? 0.34 : dpr
    const targetW = Math.max(160, Math.round(this.cssWidth * scale))
    const targetH = Math.max(120, Math.round(this.cssHeight * scale))
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW
      this.canvas.height = targetH
    }
  }

  private ensureCapacity(buf: Float32Array<ArrayBuffer>, needed: number): Float32Array<ArrayBuffer> {
    if (buf.length >= needed) return buf
    let cap = buf.length
    while (cap < needed) cap *= 2
    return new Float32Array(cap)
  }

  render(batch: LegoBatch, particles: Particle[], cam: CameraState) {
    if (this.disposed) return
    const gl = this.gl

    // 1. 更新相机矩阵
    const cp = Math.cos(cam.pitch)
    const eye: Vec3 = [
      cam.targetX + cam.distance * cp * Math.sin(cam.yaw),
      cam.targetY + cam.distance * Math.sin(cam.pitch),
      cam.targetZ + cam.distance * cp * Math.cos(cam.yaw),
    ]
    const aspect = this.cssWidth / Math.max(1, this.cssHeight)
    const proj = mat4Perspective((36 * Math.PI) / 180, aspect, 1.2, 340)
    const view = mat4LookAt(eye, [cam.targetX, cam.targetY, cam.targetZ], [0, 1, 0])
    this.viewProj = mat4Multiply(proj, view)
    this.invViewProj = mat4Invert(this.viewProj) ?? mat4Identity()

    // 2. 打包动态砖块与粒子实例数据（不透明与半透明分离上传，避免二次覆盖）
    const totalBoxes = batch.bricks.length + particles.length
    this.boxData = this.ensureCapacity(this.boxData, totalBoxes * INSTANCE_FLOATS)

    let opaqueBoxCount = 0
    const transBoxes: BrickInstance[] = []
    for (let i = 0; i < batch.bricks.length; i++) {
      const b = batch.bricks[i]!
      if ((b.alpha ?? 1) < 0.99) {
        transBoxes.push(b)
        continue
      }
      const o = opaqueBoxCount * INSTANCE_FLOATS
      this.boxData[o] = b.x
      this.boxData[o + 1] = b.y
      this.boxData[o + 2] = b.z
      this.boxData[o + 3] = b.rotY ?? 0
      this.boxData[o + 4] = b.w
      this.boxData[o + 5] = b.h
      this.boxData[o + 6] = b.d
      this.boxData[o + 7] = b.r
      this.boxData[o + 8] = b.g
      this.boxData[o + 9] = b.b
      this.boxData[o + 10] = 1
      this.boxData[o + 11] = b.emissive ?? 0
      opaqueBoxCount++
    }
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i]!
      const s = p.size * Math.max(0.1, p.life / p.maxLife)
      const o = opaqueBoxCount * INSTANCE_FLOATS
      this.boxData[o] = p.x
      this.boxData[o + 1] = p.y
      this.boxData[o + 2] = p.z
      this.boxData[o + 3] = p.rotY
      this.boxData[o + 4] = s
      this.boxData[o + 5] = s
      this.boxData[o + 6] = s
      this.boxData[o + 7] = p.r
      this.boxData[o + 8] = p.g
      this.boxData[o + 9] = p.b
      this.boxData[o + 10] = 1
      this.boxData[o + 11] = 0.25
      opaqueBoxCount++
    }

    const transCount = transBoxes.length
    if (transCount > 0) {
      this.boxTransData = this.ensureCapacity(this.boxTransData, transCount * INSTANCE_FLOATS)
      for (let i = 0; i < transCount; i++) {
        const b = transBoxes[i]!
        const o = i * INSTANCE_FLOATS
        this.boxTransData[o] = b.x
        this.boxTransData[o + 1] = b.y
        this.boxTransData[o + 2] = b.z
        this.boxTransData[o + 3] = b.rotY ?? 0
        this.boxTransData[o + 4] = b.w
        this.boxTransData[o + 5] = b.h
        this.boxTransData[o + 6] = b.d
        this.boxTransData[o + 7] = b.r
        this.boxTransData[o + 8] = b.g
        this.boxTransData[o + 9] = b.b
        this.boxTransData[o + 10] = b.alpha ?? 0.6
        this.boxTransData[o + 11] = b.emissive ?? 0
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.boxTransInstBuf)
      gl.bufferData(gl.ARRAY_BUFFER, this.boxTransData.subarray(0, transCount * INSTANCE_FLOATS), gl.DYNAMIC_DRAW)
    }

    // 3. 打包动态凸点/圆柱实例数据（不透明与果冻半透明分离上传）
    let studCount = 0
    const transStuds: StudInstance[] = []
    if (batch.studs.length > 0) {
      this.studData = this.ensureCapacity(this.studData, batch.studs.length * INSTANCE_FLOATS)
      for (let i = 0; i < batch.studs.length; i++) {
        const s = batch.studs[i]!
        if ((s.alpha ?? 1) < 0.99) {
          transStuds.push(s)
          continue
        }
        const o = studCount * INSTANCE_FLOATS
        this.studData[o] = s.x
        this.studData[o + 1] = s.y
        this.studData[o + 2] = s.z
        this.studData[o + 3] = 0
        this.studData[o + 4] = s.radius
        this.studData[o + 5] = s.height
        this.studData[o + 6] = s.radius
        this.studData[o + 7] = s.r
        this.studData[o + 8] = s.g
        this.studData[o + 9] = s.b
        this.studData[o + 10] = 1
        this.studData[o + 11] = s.emissive ?? 0
        studCount++
      }
      if (studCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.studInstBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.studData.subarray(0, studCount * INSTANCE_FLOATS), gl.DYNAMIC_DRAW)
      }
    }
    const transStudCount = transStuds.length
    if (transStudCount > 0) {
      this.studTransData = this.ensureCapacity(this.studTransData, transStudCount * INSTANCE_FLOATS)
      for (let i = 0; i < transStudCount; i++) {
        const s = transStuds[i]!
        const o = i * INSTANCE_FLOATS
        this.studTransData[o] = s.x
        this.studTransData[o + 1] = s.y
        this.studTransData[o + 2] = s.z
        this.studTransData[o + 3] = 0
        this.studTransData[o + 4] = s.radius
        this.studTransData[o + 5] = s.height
        this.studTransData[o + 6] = s.radius
        this.studTransData[o + 7] = s.r
        this.studTransData[o + 8] = s.g
        this.studTransData[o + 9] = s.b
        this.studTransData[o + 10] = s.alpha ?? 0.72
        this.studTransData[o + 11] = s.emissive ?? 0
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.studTransInstBuf)
      gl.bufferData(gl.ARRAY_BUFFER, this.studTransData.subarray(0, transStudCount * INSTANCE_FLOATS), gl.DYNAMIC_DRAW)
    }

    if (opaqueBoxCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.boxInstBuf)
      gl.bufferData(gl.ARRAY_BUFFER, this.boxData.subarray(0, opaqueBoxCount * INSTANCE_FLOATS), gl.DYNAMIC_DRAW)
    }

    // 4. Pass 1: 方向光阴影贴图（静态 + 动态不透明砖块与凸点）
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo)
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE)
    gl.enable(gl.DEPTH_TEST)
    gl.enable(gl.CULL_FACE)
    gl.cullFace(gl.BACK)
    gl.disable(gl.BLEND)
    gl.clear(gl.DEPTH_BUFFER_BIT)

    gl.useProgram(this.shadowProg)
    gl.uniformMatrix4fv(this.shadowLocLightVP, false, this.lightVP)

    if (this.staticOpaqueBoxCount > 0) {
      gl.bindVertexArray(this.staticBoxVao)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, this.boxVertCount, this.staticOpaqueBoxCount)
    }
    if (opaqueBoxCount > 0) {
      gl.bindVertexArray(this.boxVao)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, this.boxVertCount, opaqueBoxCount)
    }
    if (this.staticStudCount > 0) {
      gl.bindVertexArray(this.staticStudVao)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, this.studVertCount, this.staticStudCount)
    }
    if (studCount > 0) {
      gl.bindVertexArray(this.studVao)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, this.studVertCount, studCount)
    }

    // 5. Pass 2: 主画面渲染
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)

    gl.useProgram(this.mainProg)
    gl.uniformMatrix4fv(this.mainLocs.uViewProj, false, this.viewProj)
    gl.uniformMatrix4fv(this.mainLocs.uLightVP, false, this.lightVP)
    gl.uniform3f(this.mainLocs.uCameraPos, eye[0], eye[1], eye[2])
    gl.uniform3f(this.mainLocs.uSunDir, 0.52, 0.78, 0.36)
    gl.uniform2f(this.mainLocs.uShadowTexel, 1 / SHADOW_SIZE, 1 / SHADOW_SIZE)
    gl.uniform1f(this.mainLocs.uPixelStyle, this.pixelStyle ? 1 : 0)

    // 合并上传局部点光源（动态高优光源 + 静态常驻路灯/窗灯，上限 24 路）
    let lightCount = 0
    const writeLight = (l: PointLight) => {
      const o = lightCount * 4
      this.lightPosBuf[o] = l.x
      this.lightPosBuf[o + 1] = l.y
      this.lightPosBuf[o + 2] = l.z
      this.lightPosBuf[o + 3] = l.radius
      this.lightColBuf[o] = Math.pow(Math.max(0.001, l.r), 2.2)
      this.lightColBuf[o + 1] = Math.pow(Math.max(0.001, l.g), 2.2)
      this.lightColBuf[o + 2] = Math.pow(Math.max(0.001, l.b), 2.2)
      this.lightColBuf[o + 3] = l.intensity
      lightCount++
    }
    for (let i = 0; i < batch.lights.length && lightCount < MAX_POINT_LIGHTS; i++) {
      writeLight(batch.lights[i]!)
    }
    for (let i = 0; i < this.staticLights.length && lightCount < MAX_POINT_LIGHTS; i++) {
      writeLight(this.staticLights[i]!)
    }
    gl.uniform1i(this.mainLocs.uLightCount, lightCount)
    if (lightCount > 0) {
      gl.uniform4fv(this.mainLocs.uLightPosRadius, this.lightPosBuf)
      gl.uniform4fv(this.mainLocs.uLightColorInt, this.lightColBuf)
    }

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex)
    gl.uniform1i(this.mainLocs.uShadowMap, 0)

    // 先画静态 + 动态不透明砖块与凸点
    gl.disable(gl.BLEND)
    gl.depthMask(true)
    if (this.staticOpaqueBoxCount > 0 || opaqueBoxCount > 0) {
      gl.uniform1f(this.mainLocs.uIsStud, 0)
      if (this.staticOpaqueBoxCount > 0) {
        gl.bindVertexArray(this.staticBoxVao)
        gl.drawArraysInstanced(gl.TRIANGLES, 0, this.boxVertCount, this.staticOpaqueBoxCount)
      }
      if (opaqueBoxCount > 0) {
        gl.bindVertexArray(this.boxVao)
        gl.drawArraysInstanced(gl.TRIANGLES, 0, this.boxVertCount, opaqueBoxCount)
      }
    }
    if (this.staticStudCount > 0 || studCount > 0) {
      gl.uniform1f(this.mainLocs.uIsStud, 1)
      if (this.staticStudCount > 0) {
        gl.bindVertexArray(this.staticStudVao)
        gl.drawArraysInstanced(gl.TRIANGLES, 0, this.studVertCount, this.staticStudCount)
      }
      if (studCount > 0) {
        gl.bindVertexArray(this.studVao)
        gl.drawArraysInstanced(gl.TRIANGLES, 0, this.studVertCount, studCount)
      }
    }

    // 再画静态 + 动态半透明果冻乐高砖与半透明凸点（水体、果冻作物、选中光环、玻璃窗、能量束等）
    if (
      this.staticTransBoxCount > 0 ||
      transCount > 0 ||
      this.staticTransStudCount > 0 ||
      transStudCount > 0
    ) {
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
      gl.depthMask(false)
      // 先绘静态半透明底板与静态半透明凸点，再绘动态半透明建筑/水体/光环，避免底板凸点盖住上层果冻件
      if (this.staticTransBoxCount > 0) {
        gl.uniform1f(this.mainLocs.uIsStud, 0)
        gl.bindVertexArray(this.staticBoxTransVao)
        gl.drawArraysInstanced(gl.TRIANGLES, 0, this.boxVertCount, this.staticTransBoxCount)
      }
      if (this.staticTransStudCount > 0) {
        gl.uniform1f(this.mainLocs.uIsStud, 1)
        gl.bindVertexArray(this.staticStudTransVao)
        gl.drawArraysInstanced(gl.TRIANGLES, 0, this.studVertCount, this.staticTransStudCount)
      }
      if (transCount > 0) {
        gl.uniform1f(this.mainLocs.uIsStud, 0)
        gl.bindVertexArray(this.boxTransVao)
        gl.drawArraysInstanced(gl.TRIANGLES, 0, this.boxVertCount, transCount)
      }
      if (transStudCount > 0) {
        gl.uniform1f(this.mainLocs.uIsStud, 1)
        gl.bindVertexArray(this.studTransVao)
        gl.drawArraysInstanced(gl.TRIANGLES, 0, this.studVertCount, transStudCount)
      }
      gl.depthMask(true)
      gl.disable(gl.BLEND)
    }

    gl.bindVertexArray(null)
  }

  /** 将世界坐标投影到 Canvas CSS 像素坐标 */
  project(world: Vec3): { x: number; y: number; visible: boolean; depth: number } {
    const [cx, cy, cz, cw] = transformVec4(this.viewProj, world[0], world[1], world[2], 1)
    if (cw <= 0.001) return { x: -9999, y: -9999, visible: false, depth: 999 }
    const ndcX = cx / cw
    const ndcY = cy / cw
    const ndcZ = cz / cw
    const x = (ndcX * 0.5 + 0.5) * this.cssWidth
    const y = (1 - (ndcY * 0.5 + 0.5)) * this.cssHeight
    const visible = ndcZ >= -1 && ndcZ <= 1 && x >= -120 && x <= this.cssWidth + 120 && y >= -80 && y <= this.cssHeight + 80
    return { x, y, visible, depth: ndcZ }
  }

  /** 屏幕 CSS 坐标射线拾取最近的 HitBox */
  pick(cssX: number, cssY: number, hitBoxes: HitBox[]): HitBox | null {
    const ndcX = (cssX / Math.max(1, this.cssWidth)) * 2 - 1
    const ndcY = 1 - (cssY / Math.max(1, this.cssHeight)) * 2

    const near4 = transformVec4(this.invViewProj, ndcX, ndcY, -1, 1)
    const far4 = transformVec4(this.invViewProj, ndcX, ndcY, 1, 1)
    if (Math.abs(near4[3]) < 1e-6 || Math.abs(far4[3]) < 1e-6) return null

    const ox = near4[0] / near4[3]
    const oy = near4[1] / near4[3]
    const oz = near4[2] / near4[3]
    let dx = far4[0] / far4[3] - ox
    let dy = far4[1] / far4[3] - oy
    let dz = far4[2] / far4[3] - oz
    const len = Math.hypot(dx, dy, dz) || 1
    dx /= len
    dy /= len
    dz /= len

    let best: HitBox | null = null
    let bestT = Infinity
    for (let i = 0; i < hitBoxes.length; i++) {
      const b = hitBoxes[i]!
      const t = intersectRayAABB(ox, oy, oz, dx, dy, dz, b.min, b.max)
      if (t !== null && t < bestT) {
        bestT = t
        best = b
      }
    }
    return best
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    const gl = this.gl
    gl.deleteFramebuffer(this.shadowFbo)
    gl.deleteTexture(this.shadowTex)
    gl.deleteVertexArray(this.boxVao)
    gl.deleteVertexArray(this.boxTransVao)
    gl.deleteVertexArray(this.studVao)
    gl.deleteVertexArray(this.studTransVao)
    gl.deleteVertexArray(this.staticBoxVao)
    gl.deleteVertexArray(this.staticBoxTransVao)
    gl.deleteVertexArray(this.staticStudVao)
    gl.deleteVertexArray(this.staticStudTransVao)
    gl.deleteBuffer(this.boxGeomVbo)
    gl.deleteBuffer(this.studGeomVbo)
    gl.deleteBuffer(this.boxInstBuf)
    gl.deleteBuffer(this.boxTransInstBuf)
    gl.deleteBuffer(this.studInstBuf)
    gl.deleteBuffer(this.studTransInstBuf)
    gl.deleteBuffer(this.staticBoxInstBuf)
    gl.deleteBuffer(this.staticBoxTransInstBuf)
    gl.deleteBuffer(this.staticStudInstBuf)
    gl.deleteBuffer(this.staticStudTransInstBuf)
    gl.deleteProgram(this.mainProg)
    gl.deleteProgram(this.shadowProg)
  }
}

function intersectRayAABB(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  min: Vec3,
  max: Vec3,
): number | null {
  let tmin = -Infinity
  let tmax = Infinity

  const axes: Array<[number, number, number, number]> = [
    [ox, dx, min[0], max[0]],
    [oy, dy, min[1], max[1]],
    [oz, dz, min[2], max[2]],
  ]
  for (const [o, d, mn, mx] of axes) {
    if (Math.abs(d) < 1e-8) {
      if (o < mn || o > mx) return null
    } else {
      let t1 = (mn - o) / d
      let t2 = (mx - o) / d
      if (t1 > t2) {
        const tmp = t1
        t1 = t2
        t2 = tmp
      }
      tmin = Math.max(tmin, t1)
      tmax = Math.min(tmax, t2)
      if (tmin > tmax) return null
    }
  }
  if (tmax < 0) return null
  return tmin >= 0 ? tmin : tmax
}
