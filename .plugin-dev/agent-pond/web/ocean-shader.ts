/**
 * 灵池垂钓 · 全屏 WebGL2 SDF 流体大洋着色器（仅 2 个三角形，核显稳 60fps）
 * - 基于所有岛屿/沙洲的有机 Smooth-Min SDF（有向距离场）计算真实连续水深：浅金沙滩 -> 透亮薄荷青 -> 珊瑚蓝 -> 无垠深海蓝
 * - 双层真实 Voronoi 细胞网格日光焦散（彻底告别规则波点）
 * - 紧贴每座岛屿海岸线呼吸涌动的双层有机白色浪花泡沫
 * - 实时融合小渔船 V 形浪花尾迹、涟漪与天际缓慢漂移的柔云阴影
 */

export type WorldMood = 'atoll' | 'sunset' | 'night'

export type OceanMoodMeta = {
  key: WorldMood
  label: string
  icon: string
  moodIndex: number
  islandFilter: string
}

export const OCEAN_MOODS: Record<WorldMood, OceanMoodMeta> = {
  atoll: {
    key: 'atoll',
    label: '阳光环礁',
    icon: '🏝️',
    moodIndex: 0,
    islandFilter: 'none',
  },
  sunset: {
    key: 'sunset',
    label: '落日余晖',
    icon: '🌅',
    moodIndex: 1,
    islandFilter: 'sepia(0.22) saturate(1.18) brightness(0.92) hue-rotate(-8deg)',
  },
  night: {
    key: 'night',
    label: '荧光夜海',
    icon: '🌙',
    moodIndex: 2,
    islandFilter: 'brightness(0.58) saturate(1.08) hue-rotate(16deg) contrast(1.08)',
  },
}

export const MAX_OCEAN_ISLANDS = 16
export const MAX_WAKE_POINTS = 24

export type OceanIslandUniform = {
  x: number
  y: number
  radius: number
  isEmpty: boolean
}

export type OceanWakePoint = {
  x: number
  y: number
  age: number // 0..1 (0=刚产生, 1=消散)
  radius: number
}

const OCEAN_VS = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`

const OCEAN_FS = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 outColor;

uniform vec2 uResolution;
uniform float uTime;
uniform vec3 uCamera; // (panX, panY, zoom) - zoom = pixels per world unit
uniform float uMood;  // 0=atoll, 1=sunset, 2=night
uniform int uIslandCount;
uniform vec4 uIslands[${MAX_OCEAN_ISLANDS}]; // (wx, wy, radius, isEmpty)
uniform vec4 uBoat; // (bx, by, sinYaw, cosYaw)
uniform float uBoatSpeed;
uniform int uWakeCount;
uniform vec4 uWake[${MAX_WAKE_POINTS}]; // (wx, wy, age01, radius)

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
  mat2 m = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 3; i++) {
    v += a * valueNoise(p);
    p = m * p * 2.03;
    a *= 0.5;
  }
  return v;
}

// 真实 Voronoi 细胞边缘距离（用于自然液态日光焦散网纹，非规则波点）
float voronoiCaustic(vec2 x, float time) {
  vec2 n = floor(x);
  vec2 f = fract(x);
  float md1 = 8.0;
  float md2 = 8.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 o = hash22(n + g);
      o = 0.5 + 0.42 * sin(time * 0.95 + 6.2831 * o);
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
  return smoothstep(0.18, 0.0, edge);
}

float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

void main() {
  // 屏幕像素坐标 -> 连续世界坐标（与 2.5D 岛屿层完全对齐）
  vec2 screenPx = vec2(vUv.x * uResolution.x, (1.0 - vUv.y) * uResolution.y);
  vec2 centeredPx = screenPx - uResolution * 0.5;
  vec2 world = centeredPx / max(uCamera.z, 1.0) + uCamera.xy;

  // 有机海岸微扰动，让每座沙洲的浅海渐变与浪花曲线自然灵动
  float organicWarp = (fbm(world * 0.32 + vec2(3.1, 7.4)) - 0.5) * 0.85;
  float waveWarp = (fbm(world * 0.55 + vec2(uTime * 0.14, -uTime * 0.11)) - 0.5) * 0.36;

  // 计算到所有岛屿/沙洲的平滑有向距离场（SDF = 真实水深）
  float d = 40.0;
  for (int i = 0; i < ${MAX_OCEAN_ISLANDS}; i++) {
    if (i >= uIslandCount) break;
    vec4 isl = uIslands[i];
    // 2.5D 俯视微压扁比例 (y / 0.84) 贴合 50° 等距透视岛屿轮廓
    vec2 rel = (world - isl.xy) / vec2(1.0, 0.84);
    float di = length(rel) - isl.z + organicWarp * (0.45 + 0.12 * isl.z);
    d = smin(d, di, 1.45);
  }

  // === 三套高审美大洋水色板（严格对标 Nowsome: The Atoll 透亮渐变）===
  vec3 sandWet, aquaShallow, lagoonMid, oceanDeep, foamCol, causticCol, glintCol;
  if (uMood < 0.5) {
    // 🏝️ 阳光环礁（参考图原版高明度清澈浅碧蓝 -> 宝石深海蓝）
    sandWet     = vec3(0.91, 0.83, 0.62);
    aquaShallow = vec3(0.45, 0.85, 0.77);
    lagoonMid   = vec3(0.11, 0.57, 0.68);
    oceanDeep   = vec3(0.04, 0.27, 0.45);
    foamCol     = vec3(0.97, 0.99, 0.98);
    causticCol  = vec3(0.84, 0.98, 0.95);
    glintCol    = vec3(1.00, 0.98, 0.88);
  } else if (uMood < 1.5) {
    // 🌅 落日余晖（暖金晚霞倒映在松石绿与靛蓝海面）
    sandWet     = vec3(0.86, 0.72, 0.54);
    aquaShallow = vec3(0.44, 0.72, 0.70);
    lagoonMid   = vec3(0.16, 0.43, 0.56);
    oceanDeep   = vec3(0.08, 0.19, 0.34);
    foamCol     = vec3(1.00, 0.92, 0.84);
    causticCol  = vec3(1.00, 0.84, 0.64);
    glintCol    = vec3(1.00, 0.82, 0.56);
  } else {
    // 🌙 荧光夜海（深幽海蓝 + 浅滩蓝眼泪微光）
    sandWet     = vec3(0.42, 0.44, 0.45);
    aquaShallow = vec3(0.11, 0.48, 0.58);
    lagoonMid   = vec3(0.05, 0.24, 0.39);
    oceanDeep   = vec3(0.02, 0.10, 0.21);
    foamCol     = vec3(0.56, 0.95, 0.98);
    causticCol  = vec3(0.32, 0.92, 0.96);
    glintCol    = vec3(0.75, 0.94, 1.00);
  }

  // 1. 连续平滑水深渐变（零台阶、零方边！）
  vec3 col = mix(sandWet, aquaShallow, smoothstep(-0.35, 0.65, d));
  col = mix(col, lagoonMid, smoothstep(0.55, 2.85, d));
  col = mix(col, oceanDeep, smoothstep(2.4, 7.2, d));

  // 深海轻柔大尺度洋流明暗层次（消除单调纯色感）
  float swell = fbm(world * 0.14 + vec2(uTime * 0.06, -uTime * 0.04));
  col *= 0.92 + swell * 0.16;

  // 2. 真实双层 Voronoi 水底日光焦散（集中在清澈浅海与中层礁石区）
  float shallowMask = smoothstep(-0.1, 0.4, d) * (1.0 - smoothstep(2.2, 6.8, d));
  float c1 = voronoiCaustic(world * 0.52 + vec2(uTime * 0.11, uTime * 0.07), uTime);
  float c2 = voronoiCaustic(world * 0.86 - vec2(uTime * 0.08, -uTime * 0.12), uTime * 1.15);
  float caustic = (c1 * 0.62 + c2 * 0.48) * shallowMask;
  col = mix(col, causticCol, caustic * (uMood > 1.5 ? 0.34 : 0.24));

  // 深海柔和微浪波光（极克制细闪，不抢焦点）
  float deepWave = valueNoise(world * vec2(1.4, 2.2) + vec2(uTime * 0.45, -uTime * 0.22));
  float glint = smoothstep(0.84, 0.98, deepWave) * smoothstep(0.6, 2.5, d);
  col += glintCol * glint * (uMood > 1.5 ? 0.12 : 0.18);

  // 3. 紧贴海岸呼吸的双层动态白色浪花泡沫（参考图灵魂细节！）
  float dWave = d + waveWarp;
  // 主拍岸浪线（周期向岸边轻柔推涌）
  float surf1Phase = sin(dWave * 7.5 - uTime * 2.15 + organicWarp * 3.0);
  float surf1 = smoothstep(0.76, 0.96, surf1Phase) * smoothstep(-0.08, 0.06, dWave) * (1.0 - smoothstep(0.32, 1.05, dWave));
  // 紧贴沙滩湿边的柔白碎沫
  float edgeFoam = (1.0 - smoothstep(0.0, 0.26, abs(dWave - 0.06))) * (0.55 + 0.45 * sin(uTime * 2.0 + organicWarp * 5.0));
  float totalFoam = clamp(surf1 * 0.68 + edgeFoam * 0.55, 0.0, 0.82);
  col = mix(col, foamCol, totalFoam);

  // 4. 小渔船动态 V 形白色浪花尾迹（直接融合在水面 Shader 里！）
  float wakeFoam = 0.0;
  for (int i = 0; i < ${MAX_WAKE_POINTS}; i++) {
    if (i >= uWakeCount) break;
    vec4 wp = uWake[i];
    float dist = length((world - wp.xy) / vec2(1.0, 0.86));
    float ringR = wp.w * (0.55 + wp.z * 1.45);
    float ring = exp(-pow((dist - ringR) / (0.18 + wp.z * 0.26), 2.0));
    float core = smoothstep(ringR * 0.95, 0.0, dist) * (1.0 - wp.z) * 0.45;
    float fade = (1.0 - wp.z) * (1.0 - wp.z);
    wakeFoam += (ring * 0.55 + core) * fade;
  }
  // 船头劈开水面的微白碎浪
  float boatDist = length((world - uBoat.xy) / vec2(1.0, 0.86));
  float boatRipple = exp(-pow((boatDist - (0.68 + sin(uTime * 3.2) * 0.06)) / 0.14, 2.0)) * 0.42;
  wakeFoam = clamp(wakeFoam + boatRipple, 0.0, 0.82);
  col = mix(col, foamCol, wakeFoam * (0.72 + 0.28 * valueNoise(world * 3.4 - uTime * 2.0)));

  // 5. 缓慢飘过海面的大片柔云阴影（极其高级的自然呼吸感）
  float cloud = fbm(world * 0.055 + vec2(uTime * 0.025, uTime * 0.014));
  float cloudShadow = smoothstep(0.58, 0.82, cloud);
  col *= 1.0 - cloudShadow * (uMood > 1.5 ? 0.08 : 0.11);

  // 微妙柔和暗角，让视线自然聚焦在中央群岛
  float vig = 1.0 - dot(vUv - 0.5, vUv - 0.5) * 0.28;
  col *= vig;

  outColor = vec4(col, 1.0);
}
`

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!
  gl.shaderSource(s, src)
  gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(s)
    gl.deleteShader(s)
    throw new Error(`Ocean shader error: ${info}`)
  }
  return s
}

export class TropicalOceanRenderer {
  private readonly gl: WebGL2RenderingContext
  private readonly prog: WebGLProgram
  private readonly vao: WebGLVertexArrayObject
  private disposed = false

  constructor(private readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance' })
    if (!gl) throw new Error('WebGL2 unavailable')
    this.gl = gl
    const vs = compile(gl, gl.VERTEX_SHADER, OCEAN_VS)
    const fs = compile(gl, gl.FRAGMENT_SHADER, OCEAN_FS)
    const prog = gl.createProgram()!
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Ocean link error: ${gl.getProgramInfoLog(prog)}`)
    }
    this.prog = prog
    this.vao = gl.createVertexArray()!
  }

  render(params: {
    width: number
    height: number
    t: number
    panX: number
    panY: number
    zoom: number
    mood: WorldMood
    islands: OceanIslandUniform[]
    boat: { x: number; y: number; yaw: number; speed: number }
    wake: OceanWakePoint[]
  }) {
    if (this.disposed) return
    const gl = this.gl
    // 海面用 1.0x~1.5x 分辨率即可极其丝滑，核显几乎零压力
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
    const cw = Math.max(2, Math.round(params.width * dpr))
    const ch = Math.max(2, Math.round(params.height * dpr))
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw
      this.canvas.height = ch
    }

    gl.viewport(0, 0, cw, ch)
    gl.useProgram(this.prog)
    gl.bindVertexArray(this.vao)

    gl.uniform2f(gl.getUniformLocation(this.prog, 'uResolution'), params.width, params.height)
    gl.uniform1f(gl.getUniformLocation(this.prog, 'uTime'), params.t)
    gl.uniform3f(gl.getUniformLocation(this.prog, 'uCamera'), params.panX, params.panY, params.zoom)
    gl.uniform1f(gl.getUniformLocation(this.prog, 'uMood'), OCEAN_MOODS[params.mood].moodIndex)

    const ic = Math.min(MAX_OCEAN_ISLANDS, params.islands.length)
    const islData = new Float32Array(MAX_OCEAN_ISLANDS * 4)
    for (let i = 0; i < ic; i += 1) {
      const it = params.islands[i]
      islData[i * 4] = it.x
      islData[i * 4 + 1] = it.y
      islData[i * 4 + 2] = it.radius
      islData[i * 4 + 3] = it.isEmpty ? 1 : 0
    }
    gl.uniform1i(gl.getUniformLocation(this.prog, 'uIslandCount'), ic)
    gl.uniform4fv(gl.getUniformLocation(this.prog, 'uIslands'), islData)

    gl.uniform4f(
      gl.getUniformLocation(this.prog, 'uBoat'),
      params.boat.x,
      params.boat.y,
      Math.sin(params.boat.yaw),
      Math.cos(params.boat.yaw),
    )
    gl.uniform1f(gl.getUniformLocation(this.prog, 'uBoatSpeed'), params.boat.speed)

    const wc = Math.min(MAX_WAKE_POINTS, params.wake.length)
    const wakeData = new Float32Array(MAX_WAKE_POINTS * 4)
    for (let i = 0; i < wc; i += 1) {
      const wp = params.wake[i]
      wakeData[i * 4] = wp.x
      wakeData[i * 4 + 1] = wp.y
      wakeData[i * 4 + 2] = wp.age
      wakeData[i * 4 + 3] = wp.radius
    }
    gl.uniform1i(gl.getUniformLocation(this.prog, 'uWakeCount'), wc)
    gl.uniform4fv(gl.getUniformLocation(this.prog, 'uWake'), wakeData)

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    gl.bindVertexArray(null)
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.gl.deleteVertexArray(this.vao)
    this.gl.deleteProgram(this.prog)
  }
}
