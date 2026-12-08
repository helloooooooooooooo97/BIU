/**
 * 西沙玻璃海 · 100% 纯代码水下物理光学与后处理系统（underwater-optics.ts）
 *
 * 零外部贴图 / 模型依赖，提供两大可组合模块：
 * 1. `createUnderwaterOpticsSystem()`：
 *    - 共享全局水下光学 Uniforms（水下混合权重、相机位置、太阳方向、浅/深海散射色、焦散强度、潜水探照灯）
 *    - `applyToMaterial(mat, opts)`：无损串联任意既有 `onBeforeCompile`（如 GPU 鱼群摆尾 Shader）与 `customProgramCacheKey`，
 *      完整支持普通 Mesh 与 `InstancedMesh`（`USE_INSTANCING` / `USE_BATCHING`），仅在水下（`uUwBlend > 0.005`）生效：
 *      (a) 世界空间程序化微表面质感与钙化扰动（`organicNoise`）
 *      (b) 双层太阳方向投影 RGB 色散动态水底焦散（`caustics`）
 *      (c) 逆光次表面半透光与掠射菲涅尔边缘光（`translucency`）
 *      (d) 物理 Beer-Lambert 光谱衰减 + 潜水手电暖白复色光锥 + 太阳前向 Mie 散射入光
 * 2. `createUnderwaterPostProcess(renderer)`：
 *    - 离屏 HDR `WebGLRenderTarget`（优先 HalfFloatType + WebGL2 MSAA，安全回退 UnsignedByteType）与全屏后处理三角形
 *    - 仅在 `underwaterBlend > 0.015` 时启用（水面之上 0 额外开销）
 *    - 实现柔和折射水波畸变、潜水面镜边缘色散、高亮 5-tap 柔和泛光（Snell 天窗/光柱/发光水母/珍珠）与水下微对比暗角
 */
import * as THREE from 'three'
import type { WorldMood } from './atoll-layout.ts'

export interface UnderwaterMaterialOpticsOptions {
  /** World-space RGB caustics intensity (default 0.85, 0 to disable) */
  caustics?: number
  /** Backlit subsurface translucency / rim strength (default 0.0) */
  translucency?: number
  /** Procedural world-space micro-grain / calcification breakup (default 0.0) */
  organicNoise?: number
  /** Multiplier on Beer-Lambert spectral absorption (default 1.0) */
  absorptionScale?: number
}

export type UnderwaterMaterialOpticsFn = (
  mat: THREE.MeshStandardMaterial,
  opts?: UnderwaterMaterialOpticsOptions,
) => void

export interface UnderwaterOpticsUniforms {
  uUwTime: { value: number }
  uUwBlend: { value: number }
  uUwCameraPos: { value: THREE.Vector3 }
  uUwSunDir: { value: THREE.Vector3 }
  uUwShallowCol: { value: THREE.Color }
  uUwDeepCol: { value: THREE.Color }
  uUwSunScatterCol: { value: THREE.Color }
  uUwCausticStrength: { value: number }
  uUwFlashlightDir: { value: THREE.Vector3 }
  uUwFlashlightStrength: { value: number }
}

export interface UnderwaterOpticsUpdateParams {
  time: number
  underwaterBlend: number
  camera: THREE.Camera
  sunDir: THREE.Vector3
  mood: WorldMood
}

export interface UnderwaterOpticsSystem {
  uniforms: UnderwaterOpticsUniforms
  applyToMaterial: UnderwaterMaterialOpticsFn
  update: (params: UnderwaterOpticsUpdateParams) => void
}

export interface UnderwaterPostProcessRenderOptions {
  underwaterBlend: number
  time: number
  reducedMotion?: boolean
}

export interface UnderwaterPostProcess {
  render: (
    scene: THREE.Scene,
    camera: THREE.Camera,
    opts: UnderwaterPostProcessRenderOptions,
  ) => void
  resize: (width: number, height: number, dpr: number) => void
  dispose: () => void
}

interface MaterialOpticsState {
  uUwCaustics: { value: number }
  uUwTranslucency: { value: number }
  uUwOrganicNoise: { value: number }
  uUwAbsorbScale: { value: number }
}

const UW_OPTICS_USERDATA_KEY = '__xishaUwOpticsState'

// 水下三套情绪调色板（Linear 空间渲染，与 ACESFilmic 无缝匹配）
const DAY_SHALLOW_COL = new THREE.Color('#0c89a6')
const DAY_DEEP_COL = new THREE.Color('#04284c')
const DAY_SUN_SCATTER_COL = new THREE.Color('#6fe8f2')

const SUNSET_SHALLOW_COL = new THREE.Color('#145a76')
const SUNSET_DEEP_COL = new THREE.Color('#081f3a')
const SUNSET_SUN_SCATTER_COL = new THREE.Color('#e6a672')

const NIGHT_SHALLOW_COL = new THREE.Color('#072f4c')
const NIGHT_DEEP_COL = new THREE.Color('#020e22')
const NIGHT_SUN_SCATTER_COL = new THREE.Color('#4ab6d4')

const UW_VERTEX_PARS = /* glsl */ `
varying vec3 vUwWorldPos;
varying vec3 vUwWorldNormal;
`

const UW_VERTEX_BODY = /* glsl */ `
{
  vec4 uwWp = vec4( transformed, 1.0 );
  #ifdef USE_BATCHING
    uwWp = batchingMatrix * uwWp;
  #endif
  #ifdef USE_INSTANCING
    uwWp = instanceMatrix * uwWp;
  #endif
  uwWp = modelMatrix * uwWp;
  vUwWorldPos = uwWp.xyz;

  vec3 uwWn = objectNormal;
  #ifdef USE_BATCHING
    mat3 uwBm = mat3( batchingMatrix );
    uwWn /= max( vec3( dot( uwBm[ 0 ], uwBm[ 0 ] ), dot( uwBm[ 1 ], uwBm[ 1 ] ), dot( uwBm[ 2 ], uwBm[ 2 ] ) ), vec3( 1e-6 ) );
    uwWn = uwBm * uwWn;
  #endif
  #ifdef USE_INSTANCING
    mat3 uwIm = mat3( instanceMatrix );
    uwWn /= max( vec3( dot( uwIm[ 0 ], uwIm[ 0 ] ), dot( uwIm[ 1 ], uwIm[ 1 ] ), dot( uwIm[ 2 ], uwIm[ 2 ] ) ), vec3( 1e-6 ) );
    uwWn = uwIm * uwWn;
  #endif
  mat3 uwMm = mat3( modelMatrix );
  uwWn /= max( vec3( dot( uwMm[ 0 ], uwMm[ 0 ] ), dot( uwMm[ 1 ], uwMm[ 1 ] ), dot( uwMm[ 2 ], uwMm[ 2 ] ) ), vec3( 1e-6 ) );
  uwWn = uwMm * uwWn;
  vUwWorldNormal = normalize( uwWn );
}
`

const UW_FRAGMENT_PARS = /* glsl */ `
varying vec3 vUwWorldPos;
varying vec3 vUwWorldNormal;

uniform float uUwTime;
uniform float uUwBlend;
uniform vec3 uUwCameraPos;
uniform vec3 uUwSunDir;
uniform vec3 uUwShallowCol;
uniform vec3 uUwDeepCol;
uniform vec3 uUwSunScatterCol;
uniform float uUwCausticStrength;
uniform vec3 uUwFlashlightDir;
uniform float uUwFlashlightStrength;

uniform float uUwCaustics;
uniform float uUwTranslucency;
uniform float uUwOrganicNoise;
uniform float uUwAbsorbScale;

// 轻量 3D 程序化微粒/钙化噪声（零贴图采样，打破塑料平滑感）
float uwOrganicNoise3D( vec3 p ) {
  vec3 q = p * 2.15;
  float n1 = sin( q.x * 1.7 + cos( q.z * 1.9 + q.y * 1.3 ) )
           * cos( q.y * 2.1 - sin( q.x * 1.5 - q.z * 1.7 ) );
  vec3 r = p * 6.4 + vec3( 1.9, -3.1, 2.7 );
  float n2 = sin( r.x + sin( r.z * 1.27 + r.y * 0.93 ) )
           * cos( r.z - cos( r.x * 1.13 - r.y * 1.31 ) );
  float h = fract( sin( dot( floor( p * 11.0 ), vec3( 127.1, 311.7, 74.7 ) ) ) * 43758.5453 );
  return clamp( 0.5 + n1 * 0.24 + n2 * 0.16 + ( h - 0.5 ) * 0.12, 0.0, 1.0 );
}

// 单层域扭曲波浪干涉焦散网纹（非均匀旋转晶格，杜绝棋盘感）
float uwCausticLayer( vec2 uv, float t ) {
  vec2 p = uv;
  float acc = 0.0;
  float amp = 0.55;
  mat2 rot = mat2( 0.80, -0.60, 0.60, 0.80 );
  for ( int i = 0; i < 3; i++ ) {
    p = rot * p * 1.18 + vec2( sin( p.y * 1.35 + t ), cos( p.x * 1.28 - t * 0.84 ) ) * 0.46;
    float ridge = 1.0 - abs( sin( p.x + t * 0.35 ) + cos( p.y - t * 0.29 ) ) * 0.5;
    acc += pow( clamp( ridge, 0.0, 1.0 ), 4.2 ) * amp;
    amp *= 0.62;
  }
  return clamp( acc * 1.15, 0.0, 1.4 );
}

// 双尺度折射水底焦散（主太阳网纹 + 细碎高光涟漪）
float uwCausticPattern( vec2 xz, float t ) {
  float cA = uwCausticLayer( xz * 0.62 + vec2( t * 0.11, -t * 0.08 ), t * 0.95 );
  mat2 rotB = mat2( 0.54, 0.84, -0.84, 0.54 );
  float cB = uwCausticLayer( rotB * xz * 0.94 + vec2( -t * 0.09, t * 0.13 ), -t * 0.78 + 2.4 );
  return clamp( cA * 0.62 + cB * 0.52 + cA * cB * 0.38, 0.0, 1.5 );
}
`

const UW_FRAGMENT_COLOR_PATCH = /* glsl */ `
#include <color_fragment>
if ( uUwBlend > 0.005 && uUwOrganicNoise > 0.001 ) {
  float uwSubC = smoothstep( 0.12, -0.22, vUwWorldPos.y ) * uUwBlend;
  if ( uwSubC > 0.001 ) {
    float uwMicro = uwOrganicNoise3D( vUwWorldPos );
    diffuseColor.rgb *= 1.0 + ( uwMicro - 0.5 ) * uUwOrganicNoise * 0.44 * uwSubC;
  }
}
`

const UW_FRAGMENT_ROUGHNESS_PATCH = /* glsl */ `
#include <roughnessmap_fragment>
if ( uUwBlend > 0.005 && uUwOrganicNoise > 0.001 ) {
  float uwSubR = smoothstep( 0.12, -0.22, vUwWorldPos.y ) * uUwBlend;
  if ( uwSubR > 0.001 ) {
    float uwMicroR = uwOrganicNoise3D( vUwWorldPos * 1.43 + vec3( 3.7, -1.9, 2.3 ) );
    roughnessFactor = clamp( roughnessFactor + ( uwMicroR - 0.5 ) * uUwOrganicNoise * 0.24 * uwSubR, 0.08, 0.98 );
  }
}
`

const UW_FRAGMENT_OPTICS_PATCH = /* glsl */ `
if ( uUwBlend > 0.005 ) {
  vec3 uwToFrag = vUwWorldPos - uUwCameraPos;
  float uwViewDist = length( uwToFrag );
  vec3 uwRayDir = uwToFrag / max( uwViewDist, 1e-4 );
  vec3 uwViewDir = -uwRayDir;
  vec3 uwSunDir = normalize( uUwSunDir );
  vec3 uwN = normalize( vUwWorldNormal );
  if ( !gl_FrontFacing ) uwN = -uwN;

  float uwDepth = max( 0.0, -vUwWorldPos.y );
  float uwSubmerge = smoothstep( 0.05, -0.25, vUwWorldPos.y );
  float uwActive = uUwBlend * uwSubmerge;

  // (b) 世界空间 RGB 色散动态水底焦散
  if ( uUwCaustics > 0.001 && uUwCausticStrength > 0.001 && uwActive > 0.001 ) {
    float uwUpMask = smoothstep( -0.05, 0.72, uwN.y );
    float uwDepthFade = exp( -uwDepth * 0.095 );
    float uwCausticWeight = uwUpMask * uwDepthFade * uwActive * uUwCaustics * uUwCausticStrength;
    if ( uwCausticWeight > 0.002 ) {
      // 沿太阳方向投射焦散，并限制深渊拉伸幅度
      vec2 uwSunProj = uwSunDir.xz / max( uwSunDir.y, 0.36 );
      vec2 uwCausticXZ = vUwWorldPos.xz - uwSunProj * min( uwDepth, 12.0 ) * 0.42;
      vec2 uwDispDir = normalize( uwSunDir.xz + vec2( 0.35, 0.22 ) );
      float cR = uwCausticPattern( uwCausticXZ + uwDispDir * 0.035, uUwTime );
      float cG = uwCausticPattern( uwCausticXZ, uUwTime );
      float cB = uwCausticPattern( uwCausticXZ - uwDispDir * 0.035, uUwTime );
      vec3 uwCausticRGB = vec3( cR, cG, cB ) * mix( vec3( 0.92, 0.99, 1.0 ), uUwSunScatterCol * 1.22, 0.38 );
      outgoingLight += ( diffuseColor.rgb * 1.18 + vec3( 0.12, 0.16, 0.18 ) ) * uwCausticRGB * uwCausticWeight * 0.78;
    }
  }

  // (c) 逆光次表面半透光与掠射菲涅尔边缘光（海带、珊瑚尖端、鱼鳍透光呼吸感）
  if ( uUwTranslucency > 0.001 && uwActive > 0.001 ) {
    float uwForwardSun = pow( max( dot( -uwViewDir, uwSunDir ), 0.0 ), 3.0 );
    float uwFresnelRim = pow( 1.0 - max( dot( uwN, uwViewDir ), 0.0 ), 2.6 );
    float uwSssDepth = exp( -uwDepth * 0.065 );
    vec3 uwSssCol = mix( diffuseColor.rgb * 1.2 + vec3( 0.04, 0.13, 0.12 ), uUwSunScatterCol, 0.44 );
    outgoingLight += uwSssCol * ( uwForwardSun * 0.68 + uwFresnelRim * 0.34 ) * uUwTranslucency * uwSssDepth * uwActive;
  }

  // (d) 物理 Beer-Lambert 光谱衰减 + 潜水手电暖色复原 + 太阳前向 Mie 散射入光
  if ( uwActive > 0.001 ) {
    vec3 uwAbsorb = exp( -( uwViewDist * 0.65 + uwDepth * 0.35 ) * vec3( 0.185, 0.052, 0.022 ) * uUwAbsorbScale );
    vec3 uwAbsorbFactor = mix( vec3( 1.0 ), uwAbsorb, uwActive );

    // 潜水员随身探照手电光锥（约 42° 柔边光锥，<9.5m 恢复近处珊瑚与鱼群的真实暖色）
    float uwFlashMask = 0.0;
    if ( uUwFlashlightStrength > 0.001 && uwViewDist < 10.2 ) {
      float uwFlashDot = dot( uwRayDir, normalize( uUwFlashlightDir ) );
      float uwConeOuter = smoothstep( 0.74, 0.93, uwFlashDot );
      float uwConeCore = smoothstep( 0.88, 0.985, uwFlashDot );
      float uwFlashDist = smoothstep( 9.5, 0.9, uwViewDist );
      uwFlashMask = clamp( ( uwConeOuter * 0.65 + uwConeCore * 0.45 ) * uwFlashDist * uUwFlashlightStrength * uwActive, 0.0, 1.0 );
      // 光锥内显著恢复被水吸收的红/橙通道，避免近景死蓝
      uwAbsorbFactor = mix( uwAbsorbFactor, vec3( 1.0 ), uwFlashMask * 0.84 );
    }

    outgoingLight *= uwAbsorbFactor;

    if ( uwFlashMask > 0.002 ) {
      float uwFacing = 0.42 + 0.58 * max( dot( uwN, uwViewDir ), 0.0 );
      outgoingLight += diffuseColor.rgb * vec3( 1.06, 0.99, 0.90 ) * uwFlashMask * uwFacing * 0.36;
    }

    // 太阳前向 Mie 散射水体入光（随水深与视线朝向太阳自然变化）
    float uwDepthFactor = exp( -uwDepth * 0.075 );
    float uwSunScatter = pow( max( dot( uwRayDir, uwSunDir ), 0.0 ), 4.0 );
    vec3 uwScatterCol = mix( uUwDeepCol, uUwShallowCol, uwDepthFactor ) + uUwSunScatterCol * uwSunScatter * 0.48;
    float uwOpticalDepth = ( 1.0 - exp( -uwViewDist * 0.042 ) ) * uwActive;
    outgoingLight = mix( outgoingLight, uwScatterCol, clamp( uwOpticalDepth, 0.0, 0.92 ) );
  }
}
#include <opaque_fragment>
`

export function createUnderwaterOpticsSystem(): UnderwaterOpticsSystem {
  const uniforms: UnderwaterOpticsUniforms = {
    uUwTime: { value: 0 },
    uUwBlend: { value: 0 },
    uUwCameraPos: { value: new THREE.Vector3() },
    uUwSunDir: { value: new THREE.Vector3(0.5, 0.75, 0.4).normalize() },
    uUwShallowCol: { value: DAY_SHALLOW_COL.clone() },
    uUwDeepCol: { value: DAY_DEEP_COL.clone() },
    uUwSunScatterCol: { value: DAY_SUN_SCATTER_COL.clone() },
    uUwCausticStrength: { value: 1.0 },
    uUwFlashlightDir: { value: new THREE.Vector3(0, 0, -1) },
    uUwFlashlightStrength: { value: 0.92 },
  }

  const scratchFlashDir = new THREE.Vector3()

  const applyToMaterial: UnderwaterMaterialOpticsFn = (mat, opts) => {
    const caustics = opts?.caustics ?? 0.85
    const translucency = opts?.translucency ?? 0.0
    const organicNoise = opts?.organicNoise ?? 0.0
    const absorptionScale = opts?.absorptionScale ?? 1.0

    const existing = mat.userData?.[UW_OPTICS_USERDATA_KEY] as MaterialOpticsState | undefined
    if (existing) {
      existing.uUwCaustics.value = caustics
      existing.uUwTranslucency.value = translucency
      existing.uUwOrganicNoise.value = organicNoise
      existing.uUwAbsorbScale.value = absorptionScale
      return
    }

    const state: MaterialOpticsState = {
      uUwCaustics: { value: caustics },
      uUwTranslucency: { value: translucency },
      uUwOrganicNoise: { value: organicNoise },
      uUwAbsorbScale: { value: absorptionScale },
    }
    if (!mat.userData) mat.userData = {}
    mat.userData[UW_OPTICS_USERDATA_KEY] = state

    const prevOnBeforeCompile = mat.onBeforeCompile
    const prevCacheKey = mat.customProgramCacheKey
    const hasCustomOnBeforeCompile =
      typeof prevOnBeforeCompile === 'function' &&
      prevOnBeforeCompile !== THREE.Material.prototype.onBeforeCompile
    const hasCustomCacheKey =
      typeof prevCacheKey === 'function' &&
      prevCacheKey !== THREE.Material.prototype.customProgramCacheKey

    mat.onBeforeCompile = (
      shader: THREE.WebGLProgramParametersWithUniforms,
      renderer: THREE.WebGLRenderer,
    ) => {
      if (hasCustomOnBeforeCompile) {
        prevOnBeforeCompile.call(mat, shader, renderer)
      }

      // 绑定共享水下光学 Uniforms 与逐材质参数
      shader.uniforms.uUwTime = uniforms.uUwTime
      shader.uniforms.uUwBlend = uniforms.uUwBlend
      shader.uniforms.uUwCameraPos = uniforms.uUwCameraPos
      shader.uniforms.uUwSunDir = uniforms.uUwSunDir
      shader.uniforms.uUwShallowCol = uniforms.uUwShallowCol
      shader.uniforms.uUwDeepCol = uniforms.uUwDeepCol
      shader.uniforms.uUwSunScatterCol = uniforms.uUwSunScatterCol
      shader.uniforms.uUwCausticStrength = uniforms.uUwCausticStrength
      shader.uniforms.uUwFlashlightDir = uniforms.uUwFlashlightDir
      shader.uniforms.uUwFlashlightStrength = uniforms.uUwFlashlightStrength

      shader.uniforms.uUwCaustics = state.uUwCaustics
      shader.uniforms.uUwTranslucency = state.uUwTranslucency
      shader.uniforms.uUwOrganicNoise = state.uUwOrganicNoise
      shader.uniforms.uUwAbsorbScale = state.uUwAbsorbScale

      // 顶点着色器：传递世界空间位置与世界空间法线（完整兼容普通 Mesh、InstancedMesh 与鱼群摆尾形变）
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${UW_VERTEX_PARS}`)
        .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\n${UW_VERTEX_BODY}`)

      // 片元着色器：注入微粒扰动、RGB 焦散、逆光次表面透光、Beer-Lambert 吸收、手电复色与 Mie 散射
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${UW_FRAGMENT_PARS}`)
        .replace('#include <color_fragment>', UW_FRAGMENT_COLOR_PATCH)
        .replace('#include <roughnessmap_fragment>', UW_FRAGMENT_ROUGHNESS_PATCH)
        .replace('#include <opaque_fragment>', UW_FRAGMENT_OPTICS_PATCH)
    }

    mat.customProgramCacheKey = () => {
      const baseKey = hasCustomCacheKey
        ? prevCacheKey.call(mat)
        : hasCustomOnBeforeCompile
          ? prevOnBeforeCompile.toString()
          : ''
      return baseKey ? `${baseKey}|xisha-uw-optics-v1` : 'xisha-uw-optics-v1'
    }

    mat.needsUpdate = true
  }

  const update = (params: UnderwaterOpticsUpdateParams) => {
    const blend = Math.max(0, Math.min(1, params.underwaterBlend))
    uniforms.uUwTime.value = params.time
    uniforms.uUwBlend.value = blend
    uniforms.uUwCameraPos.value.copy(params.camera.position)

    uniforms.uUwSunDir.value.copy(params.sunDir)
    if (uniforms.uUwSunDir.value.lengthSq() > 1e-6) {
      uniforms.uUwSunDir.value.normalize()
    } else {
      uniforms.uUwSunDir.value.set(0.5, 0.75, 0.4).normalize()
    }

    params.camera.getWorldDirection(scratchFlashDir)
    if (scratchFlashDir.lengthSq() > 1e-6) {
      uniforms.uUwFlashlightDir.value.copy(scratchFlashDir).normalize()
    }

    if (params.mood === 'night') {
      uniforms.uUwShallowCol.value.copy(NIGHT_SHALLOW_COL)
      uniforms.uUwDeepCol.value.copy(NIGHT_DEEP_COL)
      uniforms.uUwSunScatterCol.value.copy(NIGHT_SUN_SCATTER_COL)
      uniforms.uUwCausticStrength.value = 0.36
      uniforms.uUwFlashlightStrength.value = 1.18
    } else if (params.mood === 'sunset') {
      uniforms.uUwShallowCol.value.copy(SUNSET_SHALLOW_COL)
      uniforms.uUwDeepCol.value.copy(SUNSET_DEEP_COL)
      uniforms.uUwSunScatterCol.value.copy(SUNSET_SUN_SCATTER_COL)
      uniforms.uUwCausticStrength.value = 0.78
      uniforms.uUwFlashlightStrength.value = 0.98
    } else {
      uniforms.uUwShallowCol.value.copy(DAY_SHALLOW_COL)
      uniforms.uUwDeepCol.value.copy(DAY_DEEP_COL)
      uniforms.uUwSunScatterCol.value.copy(DAY_SUN_SCATTER_COL)
      uniforms.uUwCausticStrength.value = 1.0
      uniforms.uUwFlashlightStrength.value = 0.90
    }
  }

  return {
    uniforms,
    applyToMaterial,
    update,
  }
}

// ============================================================================
// 水下光学后处理管线（折射微扰 + 潜水面镜色散 + 5-tap 高亮柔晕 + 微对比暗角）
// ============================================================================

const POST_VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`

const POST_FRAGMENT_SHADER = /* glsl */ `
uniform sampler2D tDiffuse;
uniform float uTime;
uniform float uBlend;
uniform float uReducedMotion;
uniform vec2 uTexelSize;

varying vec2 vUv;

float uwLuma( vec3 c ) {
  return dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
}

void main() {
  vec2 uv = vUv;
  float b = clamp( uBlend, 0.0, 1.0 );

  // 1. 轻柔有机水下波纹折射微畸变（减弱动效模式自动关闭）
  if ( uReducedMotion < 0.5 ) {
    float edgeDamp = smoothstep( 0.0, 0.08, uv.x )
                   * smoothstep( 0.0, 0.08, 1.0 - uv.x )
                   * smoothstep( 0.0, 0.08, uv.y )
                   * smoothstep( 0.0, 0.08, 1.0 - uv.y );
    float wx = sin( uv.y * 19.0 + uTime * 1.45 ) * cos( uv.x * 11.0 - uTime * 0.92 );
    float wy = cos( uv.x * 16.0 - uTime * 1.22 ) * sin( uv.y * 13.0 + uTime * 0.86 );
    uv += vec2( wx, wy ) * ( 0.00145 * b * edgeDamp );
  }

  // 2. 潜水面镜边缘径向色散（仅靠近画幅四角显现，保持画面中央 100% 锐利）
  vec2 centered = uv - 0.5;
  float r2 = dot( centered, centered );
  vec2 caOffset = centered * ( r2 * 0.0028 * b );
  vec2 uvR = clamp( uv + caOffset, vec2( 0.001 ), vec2( 0.999 ) );
  vec2 uvG = clamp( uv, vec2( 0.001 ), vec2( 0.999 ) );
  vec2 uvB = clamp( uv - caOffset, vec2( 0.001 ), vec2( 0.999 ) );

  vec3 col = vec3(
    texture2D( tDiffuse, uvR ).r,
    texture2D( tDiffuse, uvG ).g,
    texture2D( tDiffuse, uvB ).b
  );

  // 3. 轻量 5-tap 高亮柔和泛光（为斯涅尔天窗、圣光柱、发光水母与珍珠镶上清透水光晕）
  vec2 d1 = uTexelSize * 2.4;
  vec2 d2 = uTexelSize * 4.6;
  vec3 s0 = col;
  vec3 s1 = texture2D( tDiffuse, clamp( uvG + vec2(  d1.x,  d1.y ), vec2( 0.001 ), vec2( 0.999 ) ) ).rgb;
  vec3 s2 = texture2D( tDiffuse, clamp( uvG + vec2( -d1.x,  d1.y ), vec2( 0.001 ), vec2( 0.999 ) ) ).rgb;
  vec3 s3 = texture2D( tDiffuse, clamp( uvG + vec2(  d2.x, -d2.y ), vec2( 0.001 ), vec2( 0.999 ) ) ).rgb;
  vec3 s4 = texture2D( tDiffuse, clamp( uvG + vec2( -d2.x, -d2.y ), vec2( 0.001 ), vec2( 0.999 ) ) ).rgb;

  vec3 bloomAccum =
    s0 * smoothstep( 0.76, 1.65, uwLuma( s0 ) ) * 0.28 +
    s1 * smoothstep( 0.76, 1.65, uwLuma( s1 ) ) * 0.22 +
    s2 * smoothstep( 0.76, 1.65, uwLuma( s2 ) ) * 0.22 +
    s3 * smoothstep( 0.76, 1.65, uwLuma( s3 ) ) * 0.14 +
    s4 * smoothstep( 0.76, 1.65, uwLuma( s4 ) ) * 0.14;
  col += bloomAccum * vec3( 0.88, 1.0, 1.06 ) * ( 0.34 * b );

  // 4. 柔和面镜暗角与清透微对比度润色（保持通透锐度，绝不发灰浑浊）
  float vig = 1.0 - smoothstep( 0.24, 0.78, r2 ) * ( 0.24 * b );
  col *= mix( vec3( 0.76, 0.92, 1.0 ), vec3( 1.0 ), vig );

  // 轻度微对比度提亮高光与加深暗部层次
  vec3 contrasted = col * ( 0.97 + 0.09 * smoothstep( 0.08, 0.92, uwLuma( col ) ) );
  col = mix( col, contrasted, 0.65 * b );

  gl_FragColor = vec4( max( col, vec3( 0.0 ) ), 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`

function pickRenderTargetType(renderer: THREE.WebGLRenderer): THREE.TextureDataType {
  try {
    const caps = renderer.capabilities as { isWebGL2?: boolean; floatFragmentTextures?: boolean } | undefined
    const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null
    if (caps?.isWebGL2) {
      if (gl && gl.getExtension('EXT_color_buffer_float')) {
        return THREE.HalfFloatType
      }
      if (gl && gl.getExtension('EXT_color_buffer_half_float')) {
        return THREE.HalfFloatType
      }
      return THREE.UnsignedByteType
    }
    if (
      gl &&
      gl.getExtension('OES_texture_half_float') &&
      gl.getExtension('OES_texture_half_float_linear')
    ) {
      return THREE.HalfFloatType
    }
  } catch {
    /* fallback to UnsignedByteType */
  }
  return THREE.UnsignedByteType
}

export function createUnderwaterPostProcess(
  renderer: THREE.WebGLRenderer,
): UnderwaterPostProcess {
  let rt: THREE.WebGLRenderTarget | null = null
  let rtFailed = false
  let rtWidth = 1
  let rtHeight = 1

  const uniforms = {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uBlend: { value: 0 },
    uReducedMotion: { value: 0 },
    uTexelSize: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
  }

  // 全屏大三角形（3 顶点零接缝，性能最优）
  const quadGeo = new THREE.BufferGeometry()
  quadGeo.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
  )
  quadGeo.setAttribute(
    'uv',
    new THREE.BufferAttribute(new Float32Array([0, 0, 2, 0, 0, 2]), 2),
  )

  const quadMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: POST_VERTEX_SHADER,
    fragmentShader: POST_FRAGMENT_SHADER,
    depthTest: false,
    depthWrite: false,
    toneMapped: true,
  })

  const postScene = new THREE.Scene()
  const postMesh = new THREE.Mesh(quadGeo, quadMat)
  postMesh.frustumCulled = false
  postScene.add(postMesh)
  const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)

  const ensureRenderTarget = (w: number, h: number): THREE.WebGLRenderTarget | null => {
    if (rtFailed) return null
    const safeW = Math.max(1, Math.round(w))
    const safeH = Math.max(1, Math.round(h))
    if (rt) {
      if (rtWidth !== safeW || rtHeight !== safeH) {
        rtWidth = safeW
        rtHeight = safeH
        rt.setSize(safeW, safeH)
        uniforms.uTexelSize.value.set(1 / safeW, 1 / safeH)
      }
      return rt
    }
    try {
      const caps = renderer.capabilities as { isWebGL2?: boolean } | undefined
      const type = pickRenderTargetType(renderer)
      const samples = caps?.isWebGL2 ? 4 : 0
      const target = new THREE.WebGLRenderTarget(safeW, safeH, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type,
        depthBuffer: true,
        stencilBuffer: false,
        samples,
      })
      target.texture.generateMipmaps = false
      rt = target
      rtWidth = safeW
      rtHeight = safeH
      uniforms.tDiffuse.value = target.texture
      uniforms.uTexelSize.value.set(1 / safeW, 1 / safeH)
      return target
    } catch {
      // 回退为无 MSAA 的标准 8-bit RenderTarget，若仍失败则降级为直接渲染
      try {
        const fallbackTarget = new THREE.WebGLRenderTarget(safeW, safeH, {
          minFilter: THREE.LinearFilter,
          magFilter: THREE.LinearFilter,
          format: THREE.RGBAFormat,
          type: THREE.UnsignedByteType,
          depthBuffer: true,
          stencilBuffer: false,
          samples: 0,
        })
        fallbackTarget.texture.generateMipmaps = false
        rt = fallbackTarget
        rtWidth = safeW
        rtHeight = safeH
        uniforms.tDiffuse.value = fallbackTarget.texture
        uniforms.uTexelSize.value.set(1 / safeW, 1 / safeH)
        return fallbackTarget
      } catch {
        rtFailed = true
        return null
      }
    }
  }

  let logicalW = 1
  let logicalH = 1
  let currentDpr = 1

  const resize = (width: number, height: number, dpr: number) => {
    logicalW = Math.max(1, width)
    logicalH = Math.max(1, height)
    currentDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
    if (rt) {
      const pw = Math.max(1, Math.round(logicalW * currentDpr))
      const ph = Math.max(1, Math.round(logicalH * currentDpr))
      if (pw !== rtWidth || ph !== rtHeight) {
        rtWidth = pw
        rtHeight = ph
        rt.setSize(pw, ph)
        uniforms.uTexelSize.value.set(1 / pw, 1 / ph)
      }
    }
  }

  const render: UnderwaterPostProcess['render'] = (scene, camera, opts) => {
    const blend = Math.max(0, Math.min(1, opts.underwaterBlend))
    // 水面之上 0 开销：直接渲染至主屏幕缓冲
    if (blend <= 0.015 || rtFailed) {
      renderer.render(scene, camera)
      return
    }

    const pw = Math.max(1, Math.round(logicalW * currentDpr))
    const ph = Math.max(1, Math.round(logicalH * currentDpr))
    const target = ensureRenderTarget(pw, ph)
    if (!target) {
      renderer.render(scene, camera)
      return
    }

    try {
      const prevTarget = renderer.getRenderTarget()
      renderer.setRenderTarget(target)
      renderer.render(scene, camera)
      renderer.setRenderTarget(prevTarget)

      uniforms.tDiffuse.value = target.texture
      uniforms.uTime.value = opts.time
      uniforms.uBlend.value = blend
      uniforms.uReducedMotion.value = opts.reducedMotion ? 1.0 : 0.0
      renderer.render(postScene, postCam)
    } catch {
      rtFailed = true
      renderer.setRenderTarget(null)
      renderer.render(scene, camera)
    }
  }

  const dispose = () => {
    if (rt) {
      rt.dispose()
      rt = null
    }
    quadGeo.dispose()
    quadMat.dispose()
  }

  return {
    render,
    resize,
    dispose,
  }
}
