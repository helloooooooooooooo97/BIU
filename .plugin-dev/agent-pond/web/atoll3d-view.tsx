/**
 * BIU 环球钓场 · 全实时 Three.js 3D 中国六大钓场视口（Atoll3DView）
 * 覆盖海南西沙玻璃海旗舰环礁 + 九寨沟 / 武汉长江 / 杭州断桥残雪 / 陕晋黄河 / 新疆赛里木湖六大实景钓场：
 * - ACESFilmic 色调映射 + PCFSoftShadowMap 柔和日照树影 + 程序化海天 PMREM 环境反射 + 无缝天空穹顶与指数远雾
 * - 34° 长焦等距微缩风镜头、丝滑 360° 阻尼旋转 / 右键与 Shift 平移 / 滚轮缩放 + 一键飞向岛屿/大地图全景
 * - WASD / 方向键实时驾驶 V 型热带快艇、16 点动态船尾 V 形浪花尾迹与音频航速联动
 * - 3D 岛屿射线拾取 + 零 60fps React 重渲染的防重叠悬浮胶囊标签与极简 `+` 空沙洲按钮
 */
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import * as THREE from 'three'
import {
  formatTokenCoins,
  type FishRecordView,
  type PondConfig,
  type PondMapPos,
  type PondRuntimeStats,
} from '../shared/types.ts'
import {
  BIU_TOWN_DISTRICTS,
  buildFisheryScenePlacements,
  resolveWorldAtmosphere,
  type FisheryBiomeOverride,
  type FisheryCameraPreset,
  type FisheryKey,
  type IslandPlacement,
  type IslandScene,
  type TownDistrictSpec,
  type WorldMood,
} from './atoll-layout.ts'
import {
  MAX_WAKE_SAMPLES,
  buildAtollTerrain,
  createOceanSystem,
  sampleTerrainHeight,
  type BoatWakeSample,
  type OceanSystem,
  type TerrainBuildResult,
} from './ocean-terrain.ts'
import {
  createAtollMaterialLibrary,
  createSkyDomeMesh,
  createSkyEnvironmentTexture,
  type AtollMaterialLibrary,
} from './pbr-textures.ts'
import {
  createBoatActor,
  createLagoonLifeSystem,
  type BoatActor,
  type BobberSyncEntry,
  type LagoonLifeSystem,
} from './world-actors.ts'
import {
  buildIslandGroup,
  type AnimatedIslandHandle,
} from './world-islands.ts'
import { buildTownDistrictIsland } from './world-landmarks.ts'
import {
  createIslandAnglerSystem,
  type AnglerIslandAnchor,
  type AnglerPickInfo,
  type IslandAnglerSystem,
} from './world-anglers.ts'
import {
  createIslandDecorSystem,
  type DecorIslandInput,
  type IslandDecorSystem,
} from './world-decor.ts'
import {
  createXishaUnderwaterWorld,
  type XishaUnderwaterWorld,
} from './world-underwater.ts'
import {
  createUnderwaterOpticsSystem,
  createUnderwaterPostProcess,
  type UnderwaterOpticsSystem,
  type UnderwaterPostProcess,
} from './underwater-optics.ts'

export interface Atoll3DViewHandle {
  flyToPond: (pondId: string, closeUp?: boolean) => void
  flyToOverview: () => void
  triggerSplash: (pondId: string, gold?: boolean) => void
  setBoatCamMode: (active: boolean) => void
  setDiveMode: (active: boolean) => void
}

export interface Atoll3DViewProps {
  activeScene: IslandScene
  ponds: readonly PondConfig[]
  fish: readonly FishRecordView[]
  pondStats: Record<string, PondRuntimeStats>
  activePondId: string
  mood: WorldMood
  decorateMode?: boolean
  selectedDecorSlotId?: string | null
  boatCamMode?: boolean
  onBoatCamModeChange?: (active: boolean) => void
  diveMode?: boolean
  onDiveModeChange?: (active: boolean) => void
  onDiveDepthChange?: (depthMeters: number) => void
  onDiveEvent?: (kind: 'dive_in' | 'surface_up') => void
  onSelectPond: (pondId: string) => void
  onClickBuildPlot: (pos: PondMapPos) => void
  onSelectDecorSlot?: (pondId: string, slotId: string) => void
  onClickAngler?: (info: AnglerPickInfo) => void
  onBoatSpeedChange?: (speed01: number) => void
  onHoverIsland?: (islandId: string | null) => void
}

const DEG2RAD = Math.PI / 180
const MIN_POLAR = 24 * DEG2RAD
const MAX_POLAR = 74 * DEG2RAD
const MIN_DISTANCE = 15
const MAX_DISTANCE = 72
const MAX_PAN_RADIUS = 88

const HERO_DISTANCE = 54
const HERO_POLAR = 47 * DEG2RAD
const HERO_AZIMUTH = 0.42
const DEFAULT_SCENIC_CAMERA: FisheryCameraPreset = {
  azimuth: 0.18,
  polar: 1.12,
  distance: 23.5,
  targetX: 2.2,
  targetY: 1.5,
  targetZ: 0.0,
}

function wrapAngleNear(current: number, target: number): number {
  const twoPi = Math.PI * 2
  let diff = (current - target) % twoPi
  if (diff > Math.PI) diff -= twoPi
  else if (diff < -Math.PI) diff += twoPi
  return target + diff
}
const AERIAL_FOV = 34
const HELM_FOV = 54
const DIVE_FOV = 64
const MAX_FREELOOK_YAW = 55 * DEG2RAD
const DIVE_PITCH_LIMIT = 1.22
const DIVE_MIN_Y = -20.8
const DIVE_MAX_Y = -0.35
const DIVE_SPEED_XZ = 7.8
const DIVE_SPEED_Y = 4.6
const UNDERWATER_FOG_DAY = new THREE.Color('#0c7c96')
const UNDERWATER_FOG_DAY_DEEP = new THREE.Color('#073d68')
const UNDERWATER_FOG_SUNSET = new THREE.Color('#154f68')
const UNDERWATER_FOG_SUNSET_DEEP = new THREE.Color('#0b2a47')
const UNDERWATER_FOG_NIGHT = new THREE.Color('#062845')
const UNDERWATER_FOG_NIGHT_DEEP = new THREE.Color('#031226')
const UNDERWATER_FOG_SCRATCH = new THREE.Color()

/** 在游船附近优先寻找水深 >= 6m 的开阔珊瑚海沟落水点，入水即置身壮阔 14m 深海世界 */
function findSafeDiveDrop(
  boatX: number,
  boatZ: number,
  boatHeading: number,
  islands: readonly IslandPlacement[],
): { x: number; y: number; z: number } {
  const fwdX = Math.sin(boatHeading)
  const fwdZ = Math.cos(boatHeading)
  const rightX = -fwdZ
  const rightZ = fwdX

  const candidates: Array<[number, number]> = [
    [boatX + rightX * 3.4, boatZ + rightZ * 3.4],
    [boatX - rightX * 3.4, boatZ - rightZ * 3.4],
    [boatX + fwdX * 4.2, boatZ + fwdZ * 4.2],
    [boatX - fwdX * 4.2, boatZ - fwdZ * 4.2],
  ]

  for (const r of [6.0, 9.0, 12.5, 16.5]) {
    for (let i = 0; i < 12; i += 1) {
      const a = boatHeading + (i / 12) * Math.PI * 2
      candidates.push([boatX + Math.sin(a) * r, boatZ + Math.cos(a) * r])
    }
  }

  let bestX = boatX + rightX * 3.2
  let bestZ = boatZ + rightZ * 3.2
  let bestH = sampleTerrainHeight(bestX, bestZ, islands)

  for (const [cx, cz] of candidates) {
    const h = sampleTerrainHeight(cx, cz, islands)
    if (h <= -8.5) {
      const dropY = clamp(Math.max(h + 3.2, -6.2), DIVE_MIN_Y + 1.5, -4.6)
      return { x: cx, y: dropY, z: cz }
    }
    if (h < bestH) {
      bestH = h
      bestX = cx
      bestZ = cz
    }
  }

  const fallbackY = clamp(Math.max(bestH + 2.0, -5.2), DIVE_MIN_Y + 1.0, -2.6)
  return { x: bestX, y: fallbackY, z: bestZ }
}

export const ADAPTIVE_DPR_MAX = 1.5
export const ADAPTIVE_DPR_MIN = 0.75
export const ADAPTIVE_DPR_LOW_FPS = 35
export const ADAPTIVE_DPR_HIGH_FPS = 52
export const ADAPTIVE_DPR_LOW_SUSTAIN_MS = 1500
export const ADAPTIVE_DPR_HIGH_SUSTAIN_MS = 3000
const ADAPTIVE_DPR_WINDOW_SIZE = 20
const ADAPTIVE_DPR_MAX_VALID_INTERVAL_MS = 500
const REDUCED_MOTION_IDLE_INTERVAL_MS = 500

export interface AdaptiveDprState {
  currentDpr: number
  maxDpr: number
  frameIntervalsMs: number[]
  lowFpsDurationMs: number
  highFpsDurationMs: number
}

export interface AdaptiveDprStepResult {
  nextDpr: number
  changed: boolean
  direction: 'down' | 'up' | 'none'
  avgFps: number
  state: AdaptiveDprState
}

function buildDprLadder(maxDpr: number): number[] {
  const capped = Math.max(ADAPTIVE_DPR_MIN, Math.min(maxDpr, ADAPTIVE_DPR_MAX))
  const candidates = [capped, 1.0, ADAPTIVE_DPR_MIN].filter((v) => v <= capped + 1e-6)
  const unique: number[] = []
  for (const tier of candidates) {
    if (unique.every((existing) => Math.abs(existing - tier) > 1e-4)) {
      unique.push(tier)
    }
  }
  return unique.sort((a, b) => b - a)
}

export function createAdaptiveDprState(devicePixelRatio = 1): AdaptiveDprState {
  const safeDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  const maxDpr = Math.max(ADAPTIVE_DPR_MIN, Math.min(safeDpr, ADAPTIVE_DPR_MAX))
  return {
    currentDpr: maxDpr,
    maxDpr,
    frameIntervalsMs: [],
    lowFpsDurationMs: 0,
    highFpsDurationMs: 0,
  }
}

/**
 * Pure adaptive DPR step helper for rolling FPS monitoring:
 * - Sustained <35fps for >=1.5s steps pixel ratio down: Math.min(dpr, 1.5) -> 1.0 -> 0.75
 * - Sustained >52fps for >=3.0s recovers progressively one tier back toward maxDpr
 */
export function computeNextAdaptiveDpr(
  prev: AdaptiveDprState,
  frameIntervalMs: number,
): AdaptiveDprStepResult {
  if (
    !Number.isFinite(frameIntervalMs) ||
    frameIntervalMs <= 0 ||
    frameIntervalMs > ADAPTIVE_DPR_MAX_VALID_INTERVAL_MS
  ) {
    const existingAvg =
      prev.frameIntervalsMs.length > 0
        ? 1000 / (prev.frameIntervalsMs.reduce((a, b) => a + b, 0) / prev.frameIntervalsMs.length)
        : 60
    return {
      nextDpr: prev.currentDpr,
      changed: false,
      direction: 'none',
      avgFps: existingAvg,
      state: prev,
    }
  }

  const nextIntervals =
    prev.frameIntervalsMs.length >= ADAPTIVE_DPR_WINDOW_SIZE
      ? [...prev.frameIntervalsMs.slice(1), frameIntervalMs]
      : [...prev.frameIntervalsMs, frameIntervalMs]

  const avgInterval =
    nextIntervals.reduce((acc, v) => acc + v, 0) / nextIntervals.length
  const avgFps = 1000 / Math.max(avgInterval, 1)

  let lowFpsDurationMs = prev.lowFpsDurationMs
  let highFpsDurationMs = prev.highFpsDurationMs

  if (avgFps < ADAPTIVE_DPR_LOW_FPS) {
    lowFpsDurationMs += frameIntervalMs
    highFpsDurationMs = 0
  } else if (avgFps > ADAPTIVE_DPR_HIGH_FPS) {
    highFpsDurationMs += frameIntervalMs
    lowFpsDurationMs = 0
  } else {
    lowFpsDurationMs = Math.max(0, lowFpsDurationMs - frameIntervalMs * 0.5)
    highFpsDurationMs = 0
  }

  const ladder = buildDprLadder(prev.maxDpr)
  let tierIdx = ladder.findIndex((t) => Math.abs(t - prev.currentDpr) < 1e-4)
  if (tierIdx === -1) {
    tierIdx = ladder.findIndex((t) => t <= prev.currentDpr + 1e-4)
    if (tierIdx === -1) tierIdx = ladder.length - 1
  }

  if (lowFpsDurationMs >= ADAPTIVE_DPR_LOW_SUSTAIN_MS && tierIdx < ladder.length - 1) {
    const nextDpr = ladder[tierIdx + 1]
    return {
      nextDpr,
      changed: true,
      direction: 'down',
      avgFps,
      state: {
        currentDpr: nextDpr,
        maxDpr: prev.maxDpr,
        frameIntervalsMs: [],
        lowFpsDurationMs: 0,
        highFpsDurationMs: 0,
      },
    }
  }

  if (highFpsDurationMs >= ADAPTIVE_DPR_HIGH_SUSTAIN_MS && tierIdx > 0) {
    const nextDpr = ladder[tierIdx - 1]
    return {
      nextDpr,
      changed: true,
      direction: 'up',
      avgFps,
      state: {
        currentDpr: nextDpr,
        maxDpr: prev.maxDpr,
        frameIntervalsMs: [],
        lowFpsDurationMs: 0,
        highFpsDurationMs: 0,
      },
    }
  }

  return {
    nextDpr: prev.currentDpr,
    changed: false,
    direction: 'none',
    avgFps,
    state: {
      currentDpr: prev.currentDpr,
      maxDpr: prev.maxDpr,
      frameIntervalsMs: nextIntervals,
      lowFpsDurationMs,
      highFpsDurationMs,
    },
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return false
}

/** 释放单座岛屿私有几何体与材质（保留共享 PBR 材质库） */
function disposeIslandGroup(
  group: THREE.Group,
  sharedMaterials: ReadonlySet<THREE.Material>,
): void {
  group.traverse((node: THREE.Object3D) => {
    if (node instanceof THREE.Mesh || node instanceof THREE.Line) {
      node.geometry?.dispose()
      const mat = node.material
      if (Array.isArray(mat)) {
        for (const m of mat) {
          if (!sharedMaterials.has(m)) m.dispose()
        }
      } else if (mat && !sharedMaterials.has(mat)) {
        mat.dispose()
      }
    }
  })
}

/** 计算已开凿池塘群岛的中心点，用于首次载入与全景明信片构图 */
function computeArchipelagoCenter(
  islands: readonly IslandPlacement[],
): THREE.Vector3 | null {
  const pondIslands = islands.filter((i) => i.kind === 'pond')
  if (pondIslands.length === 0) return null
  let cx = 0
  let cz = 0
  for (const isl of pondIslands) {
    cx += isl.x
    cz += isl.z
  }
  cx /= pondIslands.length
  cz /= pondIslands.length
  return new THREE.Vector3(
    clamp(cx, -MAX_PAN_RADIUS, MAX_PAN_RADIUS),
    0.75,
    clamp(cz, -MAX_PAN_RADIUS, MAX_PAN_RADIUS),
  )
}

/** 武汉三镇江岸与桥墩虚拟避障圆（供小轮渡平滑绕岸巡航，不影响地形/水面渲染） */
const WUHAN_SCENIC_NAV_OBSTACLES: readonly IslandPlacement[] = [
  // 武昌南岸蛇山与珞珈樱花山坡（左/中/右三段）
  { id: 'wh-nav-s1', kind: 'slot', archetype: 'harbour', x: -10.5, z: -8.6, radius: 5.4, shoalRadius: 6.2, peakHeight: 1.8, seed: 0.1, gx: 0, gz: 0, accentColor: '#768391' },
  { id: 'wh-nav-s2', kind: 'slot', archetype: 'harbour', x: -1.6, z: -9.4, radius: 6.0, shoalRadius: 6.8, peakHeight: 2.0, seed: 0.2, gx: 0, gz: 0, accentColor: '#768391' },
  { id: 'wh-nav-s3', kind: 'slot', archetype: 'harbour', x: 9.2, z: -8.8, radius: 5.8, shoalRadius: 6.6, peakHeight: 2.0, seed: 0.3, gx: 0, gz: 0, accentColor: '#768391' },
  // 前景左翼：汉口江汉关半岛 & 知音号停泊区
  { id: 'wh-nav-hk', kind: 'slot', archetype: 'harbour', x: -10.4, z: 7.6, radius: 4.5, shoalRadius: 5.2, peakHeight: 1.4, seed: 0.4, gx: 0, gz: 0, accentColor: '#768391' },
  { id: 'wh-nav-zy', kind: 'slot', archetype: 'harbour', x: -7.1, z: 3.45, radius: 2.1, shoalRadius: 2.6, peakHeight: 1.0, seed: 0.45, gx: 0, gz: 0, accentColor: '#768391' },
  // 前景右翼：汉阳晴川阁与户部巷江滩半岛
  { id: 'wh-nav-hy', kind: 'slot', archetype: 'harbour', x: 10.8, z: 8.0, radius: 4.8, shoalRadius: 5.5, peakHeight: 1.4, seed: 0.5, gx: 0, gz: 0, accentColor: '#768391' },
  // 长江大桥 3 座水中桥墩
  { id: 'wh-nav-p1', kind: 'slot', archetype: 'harbour', x: -7.0, z: -1.75, radius: 1.4, shoalRadius: 1.8, peakHeight: 1.2, seed: 0.6, gx: 0, gz: 0, accentColor: '#768391' },
  { id: 'wh-nav-p2', kind: 'slot', archetype: 'harbour', x: -0.6, z: 0.6, radius: 1.4, shoalRadius: 1.8, peakHeight: 1.2, seed: 0.7, gx: 0, gz: 0, accentColor: '#768391' },
  { id: 'wh-nav-p3', kind: 'slot', archetype: 'harbour', x: 5.8, z: 2.95, radius: 1.4, shoalRadius: 1.8, peakHeight: 1.2, seed: 0.8, gx: 0, gz: 0, accentColor: '#768391' },
]

/** 计算当前钓场全景构图（0 池塘中国名胜居中赏景；含池塘群岛时加权居中确保名胜主景居于视觉焦点） */
function computeFisheryOverviewPose(
  isFishingScene: boolean,
  islands: readonly IslandPlacement[],
  biome: FisheryBiomeOverride | null,
  wide = false,
): { target: THREE.Vector3; distance: number; polar: number; azimuth: number } {
  const pondIslands = islands.filter((i) => i.kind === 'pond')
  if (!isFishingScene && pondIslands.length === 0) {
    const preset = biome?.cameraPreset ?? DEFAULT_SCENIC_CAMERA
    return {
      target: new THREE.Vector3(preset.targetX, preset.targetY, preset.targetZ),
      distance: clamp(preset.distance, MIN_DISTANCE, MAX_DISTANCE),
      polar: clamp(preset.polar, MIN_POLAR, MAX_POLAR),
      azimuth: preset.azimuth,
    }
  }
  if (!isFishingScene && pondIslands.length > 0) {
    const focusNodes = islands.filter((i) => i.kind === 'pond' || i.kind === 'construction')
    let cx = 0
    let cz = 0
    let totalWeight = 0
    for (const n of focusNodes) {
      // 给中央名胜主景更高构图权重，避免少量池塘岛把黄鹤楼/断桥等核心地标挤到画面边缘
      const w = n.kind === 'construction' ? 2.6 : 1.0
      cx += n.x * w
      cz += n.z * w
      totalWeight += w
    }
    cx /= Math.max(1, totalWeight)
    cz /= Math.max(1, totalWeight)
    let maxSpan = 0
    for (const n of focusNodes) {
      const d = Math.hypot(n.x - cx, n.z - cz) + n.radius
      if (d > maxSpan) maxSpan = d
    }
    const baseDist = wide ? 37 : 32
    const distance = clamp(baseDist + maxSpan * 0.72, 42, MAX_DISTANCE - 4)
    return {
      target: new THREE.Vector3(
        clamp(cx, -MAX_PAN_RADIUS, MAX_PAN_RADIUS),
        1.55,
        clamp(cz, -MAX_PAN_RADIUS, MAX_PAN_RADIUS),
      ),
      distance,
      polar: biome?.cameraPreset?.polar ?? HERO_POLAR,
      azimuth: biome?.cameraPreset?.azimuth ?? HERO_AZIMUTH,
    }
  }
  const center = computeArchipelagoCenter(islands) ?? new THREE.Vector3(0, 0.75, 0)
  const targetDist = pondIslands.length <= 1 ? 42 : wide ? 60 : HERO_DISTANCE
  return {
    target: center,
    distance: clamp(targetDist, MIN_DISTANCE, MAX_DISTANCE),
    polar: HERO_POLAR,
    azimuth: HERO_AZIMUTH,
  }
}

/** 为初始小艇寻找靠近主岛但水深安全的出生坐标 */
function findSafeBoatSpawn(islands: readonly IslandPlacement[]): [number, number] {
  const firstPond = islands.find((i) => i.kind === 'pond')
  const baseX = firstPond ? firstPond.x : 0
  const baseZ = firstPond ? firstPond.z : 0
  const offsets: Array<[number, number]> = [
    [8.2, 10.2],
    [-8.8, 10.2],
    [10.8, 5.4],
    [0.0, 12.6],
    [12.5, 11.5],
  ]
  for (const [ox, oz] of offsets) {
    const cx = baseX + ox
    const cz = baseZ + oz
    if (sampleTerrainHeight(cx, cz, islands) < -0.65) {
      return [cx, cz]
    }
  }
  return [baseX + 8.5, baseZ + 9.5]
}

interface ProjectedPin {
  id: string
  kind: 'pond' | 'slot' | 'landmark' | 'construction'
  x: number
  y: number
  visible: boolean
}

interface EngineRuntime {
  scene: THREE.Scene
  camera: THREE.PerspectiveCamera
  renderer: THREE.WebGLRenderer
  sunLight: THREE.DirectionalLight
  hemiLight: THREE.HemisphereLight
  fog: THREE.FogExp2
  skyDome: ReturnType<typeof createSkyDomeMesh>
  envTexture: THREE.Texture | null
  mats: AtollMaterialLibrary
  sharedMatSet: Set<THREE.Material>
  terrain: TerrainBuildResult
  ocean: OceanSystem
  boat: BoatActor
  islandsRoot: THREE.Group
  islandHandles: AnimatedIslandHandle[]
  lagoonLife: LagoonLifeSystem
  underwaterWorld: XishaUnderwaterWorld | null
  underwaterLayoutSignature: string
  terrainOpticsApplied: boolean
  appliedLayoutSignature: string
  initialSyncConsumed: boolean
  underwaterOptics: UnderwaterOpticsSystem
  underwaterPost: UnderwaterPostProcess
  diverLight: THREE.PointLight
  anglerSystem: IslandAnglerSystem
  decorSystem: IslandDecorSystem
  wakeTrail: BoatWakeSample[]
  wakeAccumDist: number
  lastBoatX: number
  lastBoatZ: number
  // 相机平滑阻尼状态
  camTarget: THREE.Vector3
  camTargetGoal: THREE.Vector3
  azimuth: number
  azimuthGoal: number
  polar: number
  polarGoal: number
  distance: number
  distanceGoal: number
  // 第一视角开船阻尼状态
  boatCamBlend: number
  freelookYaw: number
  freelookYawGoal: number
  freelookPitch: number
  freelookPitchGoal: number
  smoothBoatRoll: number
  // 西沙玻璃海跳海潜水物理与相机状态
  diveJumpProgress: number
  diveJumpSplashed: boolean
  diveStartPos: THREE.Vector3
  diveLandingPos: THREE.Vector3
  diverPos: THREE.Vector3
  diverVel: THREE.Vector3
  diverYaw: number
  diverYawGoal: number
  diverPitch: number
  diverPitchGoal: number
  smoothDiveRoll: number
  underwaterBlend: number
  surfaceHoldSec: number
  lastReportedDepth: number
  lastAppliedFov: number
  hasCenteredInitially: boolean
  dirty: boolean
  requestImmediateRender: () => void
}

export const Atoll3DView = forwardRef<Atoll3DViewHandle, Atoll3DViewProps>(
  function Atoll3DView(
    {
      activeScene,
      ponds,
      fish,
      pondStats,
      activePondId,
      mood,
      decorateMode = false,
      selectedDecorSlotId = null,
      boatCamMode,
      onBoatCamModeChange,
      diveMode,
      onDiveModeChange,
      onDiveDepthChange,
      onDiveEvent,
      onSelectPond,
      onClickBuildPlot,
      onSelectDecorSlot,
      onClickAngler,
      onBoatSpeedChange,
      onHoverIsland,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null)
    const canvasRef = useRef<HTMLCanvasElement | null>(null)
    const engineRef = useRef<EngineRuntime | null>(null)
    const pinElsRef = useRef<Map<string, HTMLButtonElement>>(new Map())
    const anglerBadgeElsRef = useRef<Map<string, HTMLButtonElement>>(new Map())
    const [webglError, setWebglError] = useState<string | null>(null)

    const isFishingScene = activeScene.kind === 'fishing'
    const sceneKey =
      activeScene.kind === 'fishing' ? 'fishing' : `construction:${activeScene.districtId}`

    const activeConstructionDistrict = useMemo<TownDistrictSpec | null>(() => {
      if (activeScene.kind !== 'construction') return null
      return BIU_TOWN_DISTRICTS.find((d) => d.id === activeScene.districtId) ?? BIU_TOWN_DISTRICTS[0] ?? null
    }, [activeScene])

    const activeBiome = activeConstructionDistrict?.biome ?? null
    const activeFisheryKey: FisheryKey =
      activeScene.kind === 'construction' && activeConstructionDistrict
        ? activeConstructionDistrict.key
        : 'xisha'

    const islands = useMemo<IslandPlacement[]>(
      () => buildFisheryScenePlacements(activeFisheryKey, ponds).islands,
      [activeFisheryKey, ponds],
    )

    // 仅对真实池塘岛与空沙洲生成地域地形与浅滩；中央 (0,0) 的名胜主景不生成圆饼底座
    const terrainIslands = useMemo<IslandPlacement[]>(
      () => islands.filter((i) => i.kind !== 'construction'),
      [islands],
    )

    const layoutSignature = useMemo(
      () =>
        `${sceneKey}::` +
        islands
          .map(
            (i) =>
              `${i.id}:${i.kind}:${i.landmarkKey ?? i.archetype}:${i.gx},${i.gz}:${i.accentColor}`,
          )
          .join('|'),
      [sceneKey, islands],
    )

    const pondById = useMemo(() => {
      const m = new Map<string, PondConfig>()
      for (const p of ponds) m.set(p.id, p)
      return m
    }, [ponds])

    const hookedByPond = useMemo(() => {
      const m = new Map<string, FishRecordView[]>()
      for (const f of fish) {
        if (f.state !== 'hooked' && f.state !== 'diving') continue
        const list = m.get(f.pondId)
        if (list) list.push(f)
        else m.set(f.pondId, [f])
      }
      return m
    }, [fish])

    const districtById = useMemo(() => {
      const m = new Map<string, TownDistrictSpec>()
      for (const d of BIU_TOWN_DISTRICTS) m.set(d.id, d)
      return m
    }, [])

    // 实时同步给渲染循环的轻量 Ref，避免重建 WebGL 上下文
    const latestRef = useRef({
      activeScene,
      isFishingScene,
      activeBiome,
      activeFisheryKey,
      layoutSignature,
      ponds,
      islands,
      terrainIslands,
      pondStats,
      hookedByPond,
      activePondId,
      mood,
      decorateMode,
      selectedDecorSlotId,
      boatCamMode,
      onBoatCamModeChange,
      diveMode,
      onDiveModeChange,
      onDiveDepthChange,
      onDiveEvent,
      onSelectPond,
      onClickBuildPlot,
      onSelectDecorSlot,
      onClickAngler,
      onBoatSpeedChange,
      onHoverIsland,
    })
    latestRef.current = {
      activeScene,
      isFishingScene,
      activeBiome,
      activeFisheryKey,
      layoutSignature,
      ponds,
      islands,
      terrainIslands,
      pondStats,
      hookedByPond,
      activePondId,
      mood,
      decorateMode,
      selectedDecorSlotId,
      boatCamMode,
      onBoatCamModeChange,
      diveMode,
      onDiveModeChange,
      onDiveDepthChange,
      onDiveEvent,
      onSelectPond,
      onClickBuildPlot,
      onSelectDecorSlot,
      onClickAngler,
      onBoatSpeedChange,
      onHoverIsland,
    }

    const hoveredIdRef = useRef<string | null>(null)
    const appliedMoodRef = useRef<WorldMood>(mood)
    const appliedBiomeRef = useRef<FisheryBiomeOverride | null>(activeBiome)
    const boatCamActiveRef = useRef<boolean>(Boolean(boatCamMode && !decorateMode))
    const diveActiveRef = useRef<boolean>(
      Boolean(diveMode && activeFisheryKey === 'xisha' && !decorateMode),
    )

    const applyBoatCamState = (
      next: boolean,
      notifyParent: boolean,
      flyOverviewOnExit: boolean,
    ) => {
      const cur = latestRef.current
      const effective = Boolean(next && !cur.decorateMode)
      if (effective && diveActiveRef.current) {
        applyDiveState(false, true, false)
      }
      const changed = boatCamActiveRef.current !== effective
      boatCamActiveRef.current = effective
      const eng = engineRef.current
      if (eng) {
        eng.freelookYawGoal = 0
        eng.freelookPitchGoal = 0
        eng.boat.setFirstPersonMode(effective)
        if (!effective && changed && flyOverviewOnExit) {
          const pose = computeFisheryOverviewPose(
            cur.isFishingScene,
            cur.islands,
            cur.activeBiome,
            false,
          )
          eng.camTargetGoal.copy(pose.target)
          eng.distanceGoal = pose.distance
          eng.polarGoal = pose.polar
          eng.azimuth = wrapAngleNear(eng.azimuth, pose.azimuth)
          eng.azimuthGoal = pose.azimuth
        }
        eng.requestImmediateRender()
      }
      if (changed && notifyParent) {
        cur.onBoatCamModeChange?.(effective)
      }
    }

    const ensureUnderwaterWorldReady = (
      eng: EngineRuntime,
      curTerrainIslands: readonly IslandPlacement[],
      curLayoutSig: string,
    ): XishaUnderwaterWorld => {
      if (!eng.terrainOpticsApplied) {
        eng.underwaterOptics.applyToMaterial(eng.terrain.material, {
          caustics: 1.15,
          organicNoise: 0.22,
          absorptionScale: 0.95,
        })
        eng.terrainOpticsApplied = true
      }
      if (eng.underwaterWorld && eng.underwaterLayoutSignature !== curLayoutSig) {
        eng.scene.remove(eng.underwaterWorld.group)
        eng.underwaterWorld.dispose()
        eng.underwaterWorld = null
        eng.underwaterLayoutSignature = ''
      }
      if (!eng.underwaterWorld) {
        const uw = createXishaUnderwaterWorld(
          curTerrainIslands,
          eng.mats,
          eng.underwaterOptics.applyToMaterial,
        )
        eng.underwaterWorld = uw
        eng.underwaterLayoutSignature = curLayoutSig
        eng.scene.add(uw.group)
      }
      eng.underwaterWorld.group.visible = true
      return eng.underwaterWorld
    }

    const applyDiveState = (
      next: boolean,
      notifyParent: boolean,
      flyOverviewOnExit: boolean,
    ) => {
      const cur = latestRef.current
      const effective = Boolean(next && cur.activeFisheryKey === 'xisha' && !cur.decorateMode)
      const changed = diveActiveRef.current !== effective
      diveActiveRef.current = effective
      const eng = engineRef.current

      if (effective && boatCamActiveRef.current) {
        boatCamActiveRef.current = false
        if (eng) {
          eng.boat.setFirstPersonMode(false)
          eng.boatCamBlend = 0
        }
        cur.onBoatCamModeChange?.(false)
      }

      if (eng) {
        if (effective && changed) {
          // 潜入海底瞬间按需构建西沙海底世界（首屏水面阶段零构建、零着色器编译、零绘制）
          ensureUnderwaterWorldReady(eng, cur.terrainIslands, cur.layoutSignature)
          // 从游船甲板纵身一跃跳入西沙玻璃海深处
          const drop = findSafeDiveDrop(
            eng.boat.x,
            eng.boat.z,
            eng.boat.heading,
            cur.terrainIslands,
          )
          eng.boat.setFirstPersonMode(false)
          eng.boat.speed *= 0.25
          eng.diveJumpProgress = 0
          eng.diveJumpSplashed = false
          eng.surfaceHoldSec = 0
          eng.diverVel.set(0, 0, 0)
          eng.smoothDiveRoll = 0
          eng.diveStartPos.set(
            eng.boat.x,
            eng.boat.group.position.y + 1.55,
            eng.boat.z,
          )
          eng.diveLandingPos.set(drop.x, drop.y, drop.z)
          eng.diverPos.copy(eng.diveStartPos)
          const jumpYaw = Math.atan2(drop.x - eng.boat.x, drop.z - eng.boat.z)
          eng.diverYaw = jumpYaw
          eng.diverYawGoal = jumpYaw
          eng.diverPitch = -0.22
          eng.diverPitchGoal = -0.14
          eng.lastReportedDepth = -1
        } else if (!effective && changed) {
          // 浮出水面并返回全景视角：立即关闭海底世界渲染与水下光学
          eng.lagoonLife.spawnSplash(eng.diverPos.x, eng.diverPos.z, 1.35, false)
          cur.onDiveEvent?.('surface_up')
          eng.surfaceHoldSec = 0
          eng.diverVel.set(0, 0, 0)
          eng.smoothDiveRoll = 0
          eng.underwaterBlend = 0
          eng.underwaterOptics.uniforms.uUwBlend.value = 0
          if (eng.underwaterWorld) {
            eng.underwaterWorld.group.visible = false
          }
          eng.diverLight.intensity = 0
          eng.skyDome.mesh.visible = true
          if (eng.lastReportedDepth !== 0) {
            eng.lastReportedDepth = 0
            cur.onDiveDepthChange?.(0)
          }
          if (flyOverviewOnExit) {
            const pose = computeFisheryOverviewPose(
              cur.isFishingScene,
              cur.islands,
              cur.activeBiome,
              false,
            )
            eng.camTargetGoal.copy(pose.target)
            eng.distanceGoal = pose.distance
            eng.polarGoal = pose.polar
            eng.azimuth = wrapAngleNear(eng.azimuth, pose.azimuth)
            eng.azimuthGoal = pose.azimuth
          }
        }
        eng.requestImmediateRender()
      }

      if (changed && notifyParent) {
        cur.onDiveModeChange?.(effective)
      }
    }

    // 同步受控 boatCamMode prop，并在进入装扮模式时自动退出第一视角开船（全中国 6 大钓场均可驾船漫游）
    useEffect(() => {
      if (decorateMode) {
        if (boatCamActiveRef.current) {
          applyBoatCamState(false, true, false)
        }
        return
      }
      if (boatCamMode !== undefined && boatCamMode !== boatCamActiveRef.current) {
        applyBoatCamState(boatCamMode, false, true)
      }
    }, [boatCamMode, decorateMode])

    // 同步受控 diveMode prop（仅西沙玻璃海支持跳海潜水；进入装扮模式或切离西沙自动上浮）
    useEffect(() => {
      if (decorateMode || activeFisheryKey !== 'xisha') {
        if (diveActiveRef.current) {
          applyDiveState(false, true, false)
        }
        return
      }
      if (diveMode !== undefined && diveMode !== diveActiveRef.current) {
        applyDiveState(diveMode, false, true)
      }
    }, [diveMode, decorateMode, activeFisheryKey])

    // 扁平化每座池塘上的 3D 钓手列表（全中国 6 大钓场通用展示）
    const anglerBadges = useMemo(() => {
      const list: Array<{
        key: string
        pondId: string
        anglerId: string
        agentId: string
        name: string
        color: string
        phase: PondRuntimeStats['anglers'][number]['phase']
        actionLabel: string
        hookedCount: number
        tokensUsed: number
        inputTokens: number
        outputTokens: number
        note?: string
        isLegendary: boolean
      }> = []
      for (const p of ponds) {
        const st = pondStats[p.id]
        const anglers = st?.anglers ?? []
        for (const a of anglers) {
          list.push({
            key: `${p.id}:${a.id}`,
            pondId: p.id,
            anglerId: a.id,
            agentId: a.agentId,
            name: a.name,
            color: a.outfitColor,
            phase: a.phase,
            actionLabel: a.actionLabel || '待命中',
            hookedCount: a.hookedCount ?? 0,
            tokensUsed: a.tokensUsed ?? 0,
            inputTokens: a.inputTokens ?? 0,
            outputTokens: a.outputTokens ?? 0,
            note: a.note,
            isLegendary: a.phase === 'biting' && a.targetFishRarity === 'legendary',
          })
        }
      }
      return list
    }, [ponds, pondStats])

    // 同步浮标数据到 LagoonLifeSystem（按归属 Agent 绑定到对应钓手竿尖与同色浮漂）
    const syncBobbersNow = () => {
      const eng = engineRef.current
      if (!eng) return
      const { hookedByPond: hMap, activePondId: actId } = latestRef.current
      const castAnchors = eng.anglerSystem.getCastAnchors()
      const entries: BobberSyncEntry[] = []
      for (const h of eng.islandHandles) {
        if (h.kind !== 'pond') continue
        const list = hMap.get(h.id) ?? []
        const pondAnchors = [...castAnchors.values()].filter((a) => a.pondId === h.id)
        const byAnglerId = new Map(pondAnchors.map((a) => [a.anglerId, a]))
        const byAgentId = new Map(
          pondAnchors.filter((a) => a.agentId).map((a) => [a.agentId, a]),
        )

        entries.push({
          pondId: h.id,
          dockTip: h.dockTip,
          isActive: h.id === actId,
          fishList: list.map((f, idx) => {
            const owner =
              (f.anglerId ? byAnglerId.get(f.anglerId) : undefined) ??
              (f.agentId ? byAgentId.get(f.agentId) : undefined) ??
              pondAnchors[0]
            return {
              path: f.path,
              rarity: f.rarity,
              index: idx,
              anglerKey: owner?.key,
              anchorPos: owner?.rodTipPos,
              outDirX: owner?.outDirX,
              outDirZ: owner?.outDirZ,
              castCenterX: owner?.castX,
              castCenterZ: owner?.castZ,
              color: owner?.color,
            }
          }),
        })
      }
      eng.lagoonLife.syncBobbers(entries)
    }

    // 同步 3D 活体钓手与海岛 16 款装饰道具
    const syncAnglersAndDecorNow = () => {
      const eng = engineRef.current
      if (!eng) return
      const {
        ponds: curPonds,
        terrainIslands: curTerrainIslands,
        activeFisheryKey: curFisheryKey,
        pondStats: curStats,
        decorateMode: curDecorMode,
        activePondId: curActiveId,
        selectedDecorSlotId: curSlotId,
      } = latestRef.current
      const pMap = new Map<string, PondConfig>()
      for (const p of curPonds) pMap.set(p.id, p)

      const anglerEntries: AnglerIslandAnchor[] = []
      const decorEntries: DecorIslandInput[] = []
      for (const h of eng.islandHandles) {
        if (h.kind !== 'pond') continue
        const pond = pMap.get(h.id)
        const st = curStats[h.id]
        if (st?.anglers && st.anglers.length > 0) {
          anglerEntries.push({
            pondId: h.id,
            placement: h.placement,
            dockTip: h.dockTip,
            anglers: st.anglers,
          })
        }
        if (pond) {
          decorEntries.push({
            pondId: h.id,
            placement: h.placement,
            dockTip: h.dockTip,
            decorations: pond.decorations ?? [],
            keptCount: st?.keptCount ?? 0,
            hasActiveSources: pond.sources.some((s) => s.enabled && Boolean(s.target.trim())),
            islandLevel: st?.islandLevel ?? 1,
          })
        }
      }
      eng.anglerSystem.sync(anglerEntries, curTerrainIslands, curFisheryKey)
      eng.decorSystem.sync(decorEntries, curTerrainIslands)
      eng.decorSystem.setDecorateTarget(curDecorMode ? curActiveId : null, curSlotId)
    }

    useImperativeHandle(
      ref,
      () => ({
        flyToPond(pondId: string, closeUp = false) {
          const eng = engineRef.current
          if (!eng) return
          if (diveActiveRef.current) {
            applyDiveState(false, true, false)
          }
          if (boatCamActiveRef.current) {
            applyBoatCamState(false, true, false)
          }
          const targetIsl = latestRef.current.islands.find(
            (i) => i.id === pondId,
          )
          if (!targetIsl) return
          eng.camTargetGoal.set(
            clamp(targetIsl.x, -MAX_PAN_RADIUS, MAX_PAN_RADIUS),
            0.85,
            clamp(targetIsl.z, -MAX_PAN_RADIUS, MAX_PAN_RADIUS),
          )
          eng.distanceGoal = closeUp ? 25 : 32
          eng.polarGoal = (closeUp ? 41 : 44) * DEG2RAD
          eng.requestImmediateRender()
        },
        flyToOverview() {
          const eng = engineRef.current
          if (!eng) return
          if (diveActiveRef.current) {
            applyDiveState(false, true, false)
          }
          if (boatCamActiveRef.current) {
            applyBoatCamState(false, true, false)
          }
          const cur = latestRef.current
          const pose = computeFisheryOverviewPose(
            cur.isFishingScene,
            cur.islands,
            cur.activeBiome,
            true,
          )
          eng.camTargetGoal.copy(pose.target)
          eng.distanceGoal = pose.distance
          eng.polarGoal = pose.polar
          eng.azimuth = wrapAngleNear(eng.azimuth, pose.azimuth)
          eng.azimuthGoal = pose.azimuth
          eng.requestImmediateRender()
        },
        triggerSplash(pondId: string, gold = false) {
          const eng = engineRef.current
          if (!eng) return
          const handle = eng.islandHandles.find((h) => h.id === pondId)
          if (handle) {
            // 在码头尖端前方浅海触发水花
            const sx = handle.dockTip.x + (handle.dockTip.x - handle.placement.x) * 0.25
            const sz = handle.dockTip.z + (handle.dockTip.z - handle.placement.z) * 0.25
            eng.lagoonLife.spawnSplash(sx, sz, gold ? 1.55 : 1.15, gold)
          } else {
            eng.lagoonLife.spawnSplash(eng.boat.x, eng.boat.z, gold ? 1.4 : 1.05, gold)
          }
          eng.requestImmediateRender()
        },
        setBoatCamMode(active: boolean) {
          applyBoatCamState(active, true, true)
        },
        setDiveMode(active: boolean) {
          applyDiveState(active, true, true)
        },
      }),
      [],
    )

    // 1. 初始化 Three.js WebGL 渲染器、光影、大洋、快艇与主动画循环
    useEffect(() => {
      const container = containerRef.current
      const canvas = canvasRef.current
      if (!container || !canvas) return

      let renderer: THREE.WebGLRenderer
      try {
        renderer = new THREE.WebGLRenderer({
          canvas,
          antialias: true,
          powerPreference: 'high-performance',
          alpha: false,
        })
      } catch (err) {
        setWebglError(`无法初始化 3D WebGL 渲染器：${String(err)}`)
        return
      }

      const initW = Math.max(container.clientWidth, 1)
      const initH = Math.max(container.clientHeight, 1)
      const initMood = latestRef.current.mood
      const initBiome = latestRef.current.activeBiome
      const initFisheryKey = latestRef.current.activeFisheryKey
      const initAtmo = resolveWorldAtmosphere(initMood, initBiome)

      renderer.toneMapping = THREE.ACESFilmicToneMapping
      renderer.toneMappingExposure = initAtmo.exposure
      renderer.outputColorSpace = THREE.SRGBColorSpace
      renderer.shadowMap.enabled = true
      renderer.shadowMap.type = THREE.PCFSoftShadowMap
      // 封顶 1.5x DPR：Retina 屏削减 44% 像素填充率的同时保持 MSAA 锐利观感，并支持自适应降阶
      let adaptiveDpr = createAdaptiveDprState(window.devicePixelRatio || 1)
      renderer.setPixelRatio(adaptiveDpr.currentDpr)
      renderer.setSize(initW, initH, false)

      const scene = new THREE.Scene()
      scene.background = new THREE.Color(initAtmo.skyHorizon)
      const fog = new THREE.FogExp2(initAtmo.skyHorizon, initAtmo.fogDensity)
      scene.fog = fog

      const camera = new THREE.PerspectiveCamera(AERIAL_FOV, initW / initH, 0.25, 420)

      // 热带暖阳主光 + 1024 高性价比紧凑阴影贴图（4x 降低每帧阴影开销，树影依然清晰）
      const sunLight = new THREE.DirectionalLight(
        initAtmo.sunColor,
        initAtmo.sunIntensity,
      )
      sunLight.position.set(...initAtmo.sunDir)
      sunLight.castShadow = true
      sunLight.shadow.mapSize.set(1024, 1024)
      sunLight.shadow.camera.left = -34
      sunLight.shadow.camera.right = 34
      sunLight.shadow.camera.top = 34
      sunLight.shadow.camera.bottom = -34
      sunLight.shadow.camera.near = 1
      sunLight.shadow.camera.far = 175
      sunLight.shadow.bias = -0.0004
      sunLight.shadow.normalBias = 0.03
      sunLight.shadow.radius = 1.4
      scene.add(sunLight)
      scene.add(sunLight.target)

      // 天空 / 碧海半球补光，避免阴影面发灰死黑
      const hemiLight = new THREE.HemisphereLight(
        initAtmo.hemiSky,
        initAtmo.hemiGround,
        initAtmo.hemiIntensity,
      )
      scene.add(hemiLight)

      // PMREM 海天反射环境贴图 + 无缝渐变天空穹顶
      let envTexture: THREE.Texture | null = null
      try {
        envTexture = createSkyEnvironmentTexture(renderer, initMood, initBiome)
        scene.environment = envTexture
      } catch {
        envTexture = null
      }
      const skyDome = createSkyDomeMesh(initMood, initBiome)
      scene.add(skyDome.mesh)

      // 程序化 PBR 材质库 + 水下物理光学系统 + 地形 + 大洋 + 快艇 + 生态
      const mats = createAtollMaterialLibrary()
      const sharedMatSet = new Set<THREE.Material>(mats.materials)
      const underwaterOptics = createUnderwaterOpticsSystem()
      const underwaterPost = createUnderwaterPostProcess(renderer)
      underwaterPost.resize(initW, initH, adaptiveDpr.currentDpr)
      const initIslands = latestRef.current.islands
      const initIsFishing = latestRef.current.isFishingScene
      const initTerrainIslands = latestRef.current.terrainIslands
      const initLayoutSignature = latestRef.current.layoutSignature

      // 首屏位于海面之上：暂不注入重型水下光学着色器，待真正潜入海底时再按需挂载
      const terrain = buildAtollTerrain(
        initTerrainIslands,
        mats.sandNormalMap,
        initBiome,
      )
      terrain.mesh.visible = initTerrainIslands.length > 0 || initFisheryKey === 'xisha'
      scene.add(terrain.mesh)

      const ocean = createOceanSystem(initTerrainIslands, initMood, initBiome)
      scene.add(ocean.mesh)

      const islandsRoot = new THREE.Group()
      islandsRoot.name = 'atoll-islands-root'
      scene.add(islandsRoot)

      const islandHandles: AnimatedIslandHandle[] = []
      for (const isl of initIslands) {
        const handle =
          isl.kind === 'landmark' || isl.kind === 'construction'
            ? buildTownDistrictIsland(isl, initIslands, mats)
            : buildIslandGroup(isl, initTerrainIslands, mats, { fisheryKey: initFisheryKey })
        islandsRoot.add(handle.group)
        islandHandles.push(handle)
      }

      const initPreferredBoat = !initIsFishing ? initBiome?.boatSpawn : undefined
      const [boatX0, boatZ0] =
        initPreferredBoat &&
        sampleTerrainHeight(initPreferredBoat[0], initPreferredBoat[1], initTerrainIslands) < -0.55
          ? initPreferredBoat
          : findSafeBoatSpawn(initTerrainIslands)
      const boat = createBoatActor(mats, boatX0, boatZ0, initFisheryKey)
      boat.setFirstPersonMode(boatCamActiveRef.current)
      scene.add(boat.group)

      const lagoonLife = createLagoonLifeSystem(initIslands, mats, initFisheryKey)
      scene.add(lagoonLife.group)

      // 海底鱼群与珊瑚世界默认延迟至潜入海底时才构建与渲染，首屏水面 0 DrawCall / 0 着色器编译开销
      let underwaterWorld: XishaUnderwaterWorld | null = null
      let underwaterLayoutSignature = ''
      let terrainOpticsApplied = false
      if (initFisheryKey === 'xisha' && diveActiveRef.current) {
        underwaterOptics.applyToMaterial(terrain.material, {
          caustics: 1.15,
          organicNoise: 0.22,
          absorptionScale: 0.95,
        })
        terrainOpticsApplied = true
        underwaterWorld = createXishaUnderwaterWorld(
          initTerrainIslands,
          mats,
          underwaterOptics.applyToMaterial,
        )
        underwaterLayoutSignature = initLayoutSignature
        scene.add(underwaterWorld.group)
      }

      // 潜水员随身珊瑚探照补光（水面之上 intensity = 0，潜入 14m 深海后柔和点亮珊瑚峡谷、砗磲贝与鱼群）
      const diverLight = new THREE.PointLight('#a6f4ff', 0, 38, 1.15)
      scene.add(diverLight)

      const anglerSystem = createIslandAnglerSystem(mats)
      scene.add(anglerSystem.group)

      const decorSystem = createIslandDecorSystem(mats)
      scene.add(decorSystem.group)

      // 初始明信片构图：含池塘按群岛质心舒适构图，0 池塘中国大山水直接切入专属低仰角机位
      const initPose = computeFisheryOverviewPose(initIsFishing, initIslands, initBiome, false)
      const startTarget = initPose.target
      const startAzimuth = initPose.azimuth
      const startPolar = initPose.polar
      const startDistance = initPose.distance

      const engine: EngineRuntime = {
        scene,
        camera,
        renderer,
        sunLight,
        hemiLight,
        fog,
        skyDome,
        envTexture,
        mats,
        sharedMatSet,
        terrain,
        ocean,
        boat,
        islandsRoot,
        islandHandles,
        lagoonLife,
        underwaterWorld,
        underwaterLayoutSignature,
        terrainOpticsApplied,
        appliedLayoutSignature: initLayoutSignature,
        initialSyncConsumed: false,
        underwaterOptics,
        underwaterPost,
        diverLight,
        anglerSystem,
        decorSystem,
        wakeTrail: [],
        wakeAccumDist: 0,
        lastBoatX: boatX0,
        lastBoatZ: boatZ0,
        camTarget: startTarget.clone(),
        camTargetGoal: startTarget.clone(),
        azimuth: startAzimuth,
        azimuthGoal: startAzimuth,
        polar: startPolar,
        polarGoal: startPolar,
        distance: startDistance,
        distanceGoal: startDistance,
        boatCamBlend: boatCamActiveRef.current ? 1 : 0,
        freelookYaw: 0,
        freelookYawGoal: 0,
        freelookPitch: 0,
        freelookPitchGoal: 0,
        smoothBoatRoll: 0,
        diveJumpProgress: 1,
        diveJumpSplashed: true,
        diveStartPos: new THREE.Vector3(boatX0, 1.55, boatZ0),
        diveLandingPos: new THREE.Vector3(boatX0 + 2.4, -1.85, boatZ0),
        diverPos: new THREE.Vector3(boatX0 + 2.4, -1.85, boatZ0),
        diverVel: new THREE.Vector3(),
        diverYaw: 0,
        diverYawGoal: 0,
        diverPitch: -0.14,
        diverPitchGoal: -0.14,
        smoothDiveRoll: 0,
        underwaterBlend: 0,
        surfaceHoldSec: 0,
        lastReportedDepth: 0,
        lastAppliedFov: AERIAL_FOV,
        hasCenteredInitially:
          !initIsFishing || computeArchipelagoCenter(initIslands) !== null,
        dirty: true,
        requestImmediateRender: () => {
          engine.dirty = true
        },
      }
      engineRef.current = engine
      appliedMoodRef.current = initMood
      appliedBiomeRef.current = initBiome
      syncAnglersAndDecorNow()
      syncBobbersNow()

      // --- 键盘快艇控制、西沙跳海潜水控制与视角切换（忽略输入框） ---
      const keysDown = new Set<string>()
      const onKeyDown = (e: KeyboardEvent) => {
        if (isEditableEventTarget(e.target)) return
        const k = e.key.toLowerCase()
        if (k === 'escape' && diveActiveRef.current) {
          e.preventDefault()
          keysDown.clear()
          applyDiveState(false, true, true)
          return
        }
        if (k === 'escape' && boatCamActiveRef.current) {
          e.preventDefault()
          keysDown.clear()
          applyBoatCamState(false, true, true)
          return
        }
        if (
          k === 'f' &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.altKey &&
          latestRef.current.activeFisheryKey === 'xisha' &&
          !latestRef.current.decorateMode
        ) {
          e.preventDefault()
          keysDown.clear()
          applyDiveState(!diveActiveRef.current, true, true)
          return
        }
        if (
          k === 'v' &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.altKey &&
          !latestRef.current.decorateMode
        ) {
          e.preventDefault()
          applyBoatCamState(!boatCamActiveRef.current, true, true)
          return
        }
        if (
          diveActiveRef.current &&
          (k === ' ' || k === 'e' || k === 'shift' || k === 'q' || k === 'c')
        ) {
          keysDown.add(k)
          engine.dirty = true
          if (k === ' ') e.preventDefault()
          return
        }
        if (
          k === 'w' ||
          k === 'a' ||
          k === 's' ||
          k === 'd' ||
          k === 'arrowup' ||
          k === 'arrowdown' ||
          k === 'arrowleft' ||
          k === 'arrowright'
        ) {
          keysDown.add(k)
          engine.dirty = true
          if (k.startsWith('arrow')) e.preventDefault()
          // 潜水模式下 WASD 控制水下游动；非潜水模式下自动切入第一视角开船
          if (
            !diveActiveRef.current &&
            !latestRef.current.decorateMode &&
            !boatCamActiveRef.current
          ) {
            applyBoatCamState(true, true, false)
          }
        }
      }
      const onKeyUp = (e: KeyboardEvent) => {
        keysDown.delete(e.key.toLowerCase())
      }
      const onWindowBlur = () => {
        keysDown.clear()
      }
      window.addEventListener('keydown', onKeyDown)
      window.addEventListener('keyup', onKeyUp)
      window.addEventListener('blur', onWindowBlur)

      // --- 鼠标 / 触控板丝滑 360° 轨道旋转 + 平移 + 缩放 + 射线拾取 ---
      const raycaster = new THREE.Raycaster()
      const pointerNdc = new THREE.Vector2()
      const dragState = {
        active: false,
        mode: 'orbit' as 'orbit' | 'pan',
        pointerId: -1,
        startX: 0,
        startY: 0,
        lastX: 0,
        lastY: 0,
        movedDist: 0,
      }
      let lastHoverPickMs = 0

      const pickIslandAtClient = (
        clientX: number,
        clientY: number,
      ): AnimatedIslandHandle | null => {
        const rect = canvas.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return null
        pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1
        pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1
        raycaster.setFromCamera(pointerNdc, camera)
        const hits = raycaster.intersectObjects(
          engine.islandHandles.map((h) => h.hitMesh),
          false,
        )
        if (hits.length === 0) return null
        const hitMesh = hits[0].object
        return engine.islandHandles.find((h) => h.hitMesh === hitMesh) ?? null
      }

      const onPointerDown = (e: PointerEvent) => {
        if (e.button !== 0 && e.button !== 2) return
        dragState.active = true
        dragState.pointerId = e.pointerId
        dragState.mode = e.button === 2 || e.shiftKey ? 'pan' : 'orbit'
        dragState.startX = e.clientX
        dragState.startY = e.clientY
        dragState.lastX = e.clientX
        dragState.lastY = e.clientY
        dragState.movedDist = 0
        canvas.style.cursor = 'grabbing'
        try {
          canvas.setPointerCapture(e.pointerId)
        } catch {
          /* ignore */
        }
      }

      const onPointerMove = (e: PointerEvent) => {
        if (dragState.active && e.pointerId === dragState.pointerId) {
          const dx = e.clientX - dragState.lastX
          const dy = e.clientY - dragState.lastY
          dragState.lastX = e.clientX
          dragState.lastY = e.clientY
          dragState.movedDist += Math.hypot(dx, dy)

          if (diveActiveRef.current) {
            // 潜水模式：拖拽鼠标 360° 自由环视海底珊瑚礁、鱼群与头顶波光水面
            engine.diverYawGoal -= dx * 0.0054
            engine.diverPitchGoal = clamp(
              engine.diverPitchGoal - dy * 0.0044,
              -DIVE_PITCH_LIMIT,
              DIVE_PITCH_LIMIT,
            )
            engine.dirty = true
            return
          }

          if (boatCamActiveRef.current) {
            // 第一视角驾驶模式：拖拽鼠标自由环视（±55°），油门前进时柔和回正
            engine.freelookYawGoal = clamp(
              engine.freelookYawGoal - dx * 0.0052,
              -MAX_FREELOOK_YAW,
              MAX_FREELOOK_YAW,
            )
            engine.freelookPitchGoal = clamp(
              engine.freelookPitchGoal - dy * 0.0038,
              -0.24,
              0.32,
            )
            engine.dirty = true
            return
          }

          if (dragState.mode === 'orbit') {
            engine.azimuthGoal -= dx * 0.0056
            engine.polarGoal = clamp(
              engine.polarGoal - dy * 0.0046,
              MIN_POLAR,
              MAX_POLAR,
            )
          } else {
            // 沿相机地平面投影向量平移整个环礁群岛
            const panScale = engine.distance * 0.00145
            const cosA = Math.cos(engine.azimuth)
            const sinA = Math.sin(engine.azimuth)
            // 屏幕右方向 = (cosA, -sinA), 屏幕上方向(前推) = (-sinA, -cosA)
            const moveX = (-dx * cosA - dy * sinA) * panScale
            const moveZ = (dx * sinA - dy * cosA) * panScale
            engine.camTargetGoal.x = clamp(
              engine.camTargetGoal.x + moveX,
              -MAX_PAN_RADIUS,
              MAX_PAN_RADIUS,
            )
            engine.camTargetGoal.z = clamp(
              engine.camTargetGoal.z + moveZ,
              -MAX_PAN_RADIUS,
              MAX_PAN_RADIUS,
            )
          }
          engine.dirty = true
          return
        }

        // 未拖拽时节流悬停射线拾取（最高 ~22Hz，避免高刷鼠标每毫秒触发 Raycast）
        const now = performance.now()
        if (now - lastHoverPickMs < 45) return
        lastHoverPickMs = now
        const hit = pickIslandAtClient(e.clientX, e.clientY)
        const nextId = hit ? hit.id : null
        if (nextId !== hoveredIdRef.current) {
          hoveredIdRef.current = nextId
          engine.dirty = true
          latestRef.current.onHoverIsland?.(nextId)
        }
        canvas.style.cursor = nextId ? 'pointer' : 'grab'
      }

      const onPointerUp = (e: PointerEvent) => {
        if (!dragState.active || e.pointerId !== dragState.pointerId) return
        const wasClick =
          dragState.movedDist <= 5 && dragState.mode === 'orbit' && e.button === 0
        dragState.active = false
        try {
          canvas.releasePointerCapture(e.pointerId)
        } catch {
          /* ignore */
        }

        if (wasClick) {
          if (diveActiveRef.current) {
            canvas.style.cursor = 'grab'
            return
          }
          const rect = canvas.getBoundingClientRect()
          if (rect.width > 0 && rect.height > 0) {
            pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1
            pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1
            raycaster.setFromCamera(pointerNdc, camera)

            // 1. 装扮模式下优先拾取发光装饰插槽
            if (latestRef.current.decorateMode) {
              const slotHits = raycaster.intersectObjects(
                engine.decorSystem.getSlotHitMeshes(),
                false,
              )
              if (slotHits.length > 0) {
                const pickedSlot = engine.decorSystem.resolveSlotHit(slotHits[0].object)
                if (pickedSlot) {
                  latestRef.current.onSelectDecorSlot?.(pickedSlot.pondId, pickedSlot.slotId)
                  canvas.style.cursor = 'pointer'
                  return
                }
              }
            }

            // 2. 拾取 3D 活体钓手（直达该钓手 Agent 会话）
            const anglerHits = raycaster.intersectObjects(
              engine.anglerSystem.getHitMeshes(),
              false,
            )
            if (anglerHits.length > 0) {
              const pickedAngler = engine.anglerSystem.resolveHit(anglerHits[0].object)
              if (pickedAngler) {
                latestRef.current.onClickAngler?.(pickedAngler)
                canvas.style.cursor = 'pointer'
                return
              }
            }
          }

          // 3. 拾取岛屿或空沙洲（全中国 6 大钓场均可点击池塘选中或点击空沙洲开新池；第一视角开船中点击岛屿平滑退回俯视）
          const hit = pickIslandAtClient(e.clientX, e.clientY)
          if (hit && (hit.kind === 'pond' || hit.kind === 'slot')) {
            if (boatCamActiveRef.current) {
              applyBoatCamState(false, true, false)
            }
            if (hit.kind === 'pond') {
              latestRef.current.onSelectPond(hit.id)
            } else if (hit.kind === 'slot') {
              latestRef.current.onClickBuildPlot({
                gx: hit.placement.gx,
                gz: hit.placement.gz,
              })
            }
          }
        }
        canvas.style.cursor = hoveredIdRef.current ? 'pointer' : 'grab'
      }

      const onPointerLeave = () => {
        if (!dragState.active && hoveredIdRef.current !== null) {
          hoveredIdRef.current = null
          engine.dirty = true
          latestRef.current.onHoverIsland?.(null)
        }
      }

      const onWheel = (e: WheelEvent) => {
        e.preventDefault()
        if (diveActiveRef.current) return
        const rawDelta =
          e.deltaMode === 1
            ? e.deltaY * 18
            : e.deltaMode === 2
              ? e.deltaY * 240
              : e.deltaY
        const clamped = clamp(rawDelta, -180, 180)
        engine.distanceGoal = clamp(
          engine.distanceGoal * Math.exp(clamped * 0.00115),
          MIN_DISTANCE,
          MAX_DISTANCE,
        )
        engine.dirty = true
      }

      const onContextMenu = (e: MouseEvent) => {
        e.preventDefault()
      }

      canvas.style.cursor = 'grab'
      canvas.addEventListener('pointerdown', onPointerDown)
      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerUp)
      canvas.addEventListener('pointerleave', onPointerLeave)
      canvas.addEventListener('wheel', onWheel, { passive: false })
      canvas.addEventListener('contextmenu', onContextMenu)

      // --- 响应式画布尺寸 + 面板可见性 / 减弱动效订阅 ---
      let viewportW = initW
      let viewportH = initH
      let isIntersecting = true
      let destroyed = false
      let rafId = 0
      let prevMs = performance.now()
      let lastReducedRenderMs = 0
      let animTime = 0

      const reducedMotionMql =
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? window.matchMedia('(prefers-reduced-motion: reduce)')
          : null
      let prefersReducedMotion = Boolean(reducedMotionMql?.matches)

      const hasVisibleRect = () => {
        if (container.clientWidth > 0 && container.clientHeight > 0) return true
        const rect = container.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }

      const canRunLoop = () =>
        !destroyed && !document.hidden && isIntersecting && hasVisibleRect()

      const stopLoop = () => {
        if (rafId !== 0) {
          cancelAnimationFrame(rafId)
          rafId = 0
        }
      }

      const sunDirVec = new THREE.Vector3(...initAtmo.sunDir)
      const targetSunColor = new THREE.Color(initAtmo.sunColor)
      const targetHemiSky = new THREE.Color(initAtmo.hemiSky)
      const targetHemiGround = new THREE.Color(initAtmo.hemiGround)
      const targetFogColor = new THREE.Color(initAtmo.skyHorizon)
      const surfaceFogColor = new THREE.Color(initAtmo.skyHorizon)
      const targetSunPos = new THREE.Vector3(...initAtmo.sunDir)
      let targetSunIntensity = initAtmo.sunIntensity
      let targetHemiIntensity = initAtmo.hemiIntensity
      let targetFogDensity = initAtmo.fogDensity
      let surfaceFogDensity = initAtmo.fogDensity
      let targetExposure = initAtmo.exposure
      let targetLanternIntensity = initAtmo.lanternIntensity
      let currentLanternIntensity = initAtmo.lanternIntensity

      const projVec = new THREE.Vector3()
      const aerialPos = new THREE.Vector3()
      const helmPos = new THREE.Vector3()
      const helmLook = new THREE.Vector3()
      const finalLook = new THREE.Vector3()
      const diverTargetVel = new THREE.Vector3()
      const camUpVec = new THREE.Vector3(0, 1, 0)
      const boatNavScratch: IslandPlacement[] = []
      const lastPinStyleCache = new Map<
        string,
        { el: HTMLButtonElement; x: number; y: number; visible: boolean }
      >()
      const lastAnglerStyleCache = new Map<
        string,
        { el: HTMLButtonElement; x: number; y: number; visible: boolean }
      >()
      let lastReportedBoatSpeed = -1

      const tick = (nowMs: number) => {
        if (!canRunLoop()) {
          rafId = 0
          return
        }
        rafId = requestAnimationFrame(tick)

        const rawIntervalMs = nowMs - prevMs
        const dt = clamp(rawIntervalMs * 0.001, 0.001, 0.05)
        prevMs = nowMs

        const cur = latestRef.current
        const wantDive = diveActiveRef.current && cur.activeFisheryKey === 'xisha' && !cur.decorateMode
        const wantBoatCam = !wantDive && boatCamActiveRef.current

        // 减弱动效模式：无交互且镜头/氛围已稳定时节流空闲渲染，同时保持点击/悬停拾取即时响应
        if (prefersReducedMotion) {
          const isCameraSettling =
            engine.camTarget.distanceToSquared(engine.camTargetGoal) > 1e-4 ||
            Math.abs(engine.azimuth - engine.azimuthGoal) > 1e-4 ||
            Math.abs(engine.polar - engine.polarGoal) > 1e-4 ||
            Math.abs(engine.distance - engine.distanceGoal) > 1e-3 ||
            Math.abs(engine.boatCamBlend - (wantBoatCam ? 1 : 0)) > 1e-3 ||
            (wantDive && engine.diveJumpProgress < 1)
          const isMoodTransitioning =
            cur.mood !== appliedMoodRef.current ||
            cur.activeBiome !== appliedBiomeRef.current ||
            Math.abs(sunLight.intensity - targetSunIntensity) > 1e-3
          const isBoatMoving = keysDown.size > 0 || Math.abs(boat.speed) > 0.02
          const needsImmediate =
            dragState.active ||
            engine.dirty ||
            isCameraSettling ||
            isMoodTransitioning ||
            isBoatMoving ||
            wantDive
          if (!needsImmediate && nowMs - lastReducedRenderMs < REDUCED_MOTION_IDLE_INTERVAL_MS) {
            return
          }
          lastReducedRenderMs = nowMs
        } else {
          // 常规动画模式：采样滚动帧间隔并动态调节像素比（无需重建 WebGL 上下文）
          const dprStep = computeNextAdaptiveDpr(adaptiveDpr, rawIntervalMs)
          adaptiveDpr = dprStep.state
          if (dprStep.changed) {
            renderer.setPixelRatio(dprStep.nextDpr)
            renderer.setSize(viewportW, viewportH, false)
            engine.underwaterPost.resize(viewportW, viewportH, dprStep.nextDpr)
          }
          animTime += dt
        }

        engine.dirty = false
        const animDt = prefersReducedMotion ? 0 : dt

        // 昼夜情绪 + 中国六大钓场区域 Biome 联合切换（光照、雾、天空穹顶、PMREM 反射）
        if (cur.mood !== appliedMoodRef.current || cur.activeBiome !== appliedBiomeRef.current) {
          appliedMoodRef.current = cur.mood
          appliedBiomeRef.current = cur.activeBiome
          const nextAtmo = resolveWorldAtmosphere(cur.mood, cur.activeBiome)
          skyDome.setMood(cur.mood, cur.activeBiome)
          targetSunColor.set(nextAtmo.sunColor)
          targetHemiSky.set(nextAtmo.hemiSky)
          targetHemiGround.set(nextAtmo.hemiGround)
          targetFogColor.set(nextAtmo.skyHorizon)
          targetSunPos.set(...nextAtmo.sunDir)
          targetSunIntensity = nextAtmo.sunIntensity
          targetHemiIntensity = nextAtmo.hemiIntensity
          targetFogDensity = nextAtmo.fogDensity
          targetExposure = nextAtmo.exposure
          targetLanternIntensity = nextAtmo.lanternIntensity
          try {
            const nextEnv = createSkyEnvironmentTexture(renderer, cur.mood, cur.activeBiome)
            scene.environment = nextEnv
            if (engine.envTexture) engine.envTexture.dispose()
            engine.envTexture = nextEnv
          } catch {
            /* ignore */
          }
        }

        const moodBlend = prefersReducedMotion ? 1 : 1 - Math.exp(-dt * 5.2)
        sunLight.color.lerp(targetSunColor, moodBlend)
        sunLight.intensity += (targetSunIntensity - sunLight.intensity) * moodBlend
        sunDirVec.lerp(targetSunPos, moodBlend)
        hemiLight.color.lerp(targetHemiSky, moodBlend)
        hemiLight.groundColor.lerp(targetHemiGround, moodBlend)
        hemiLight.intensity += (targetHemiIntensity - hemiLight.intensity) * moodBlend
        surfaceFogColor.lerp(targetFogColor, moodBlend)
        surfaceFogDensity += (targetFogDensity - surfaceFogDensity) * moodBlend
        renderer.toneMappingExposure +=
          (targetExposure - renderer.toneMappingExposure) * moodBlend
        currentLanternIntensity +=
          (targetLanternIntensity - currentLanternIntensity) * moodBlend

        // 全中国 6 大钓场统一显示地形（西沙玻璃海始终保留珊瑚海底）、驻岛钓手、海岛装扮与 3D 驾船巡航
        terrain.mesh.visible =
          cur.terrainIslands.length > 0 || cur.activeFisheryKey === 'xisha'
        boat.group.visible = true
        engine.anglerSystem.group.visible = true
        engine.decorSystem.group.visible = true

        let boatForwardInput = 0
        let maxSailRadius = 24
        {
          // 潜水时游船原地系泊随波轻晃，按键改由潜水员接管
          boatForwardInput = wantDive
            ? 0
            : (keysDown.has('w') || keysDown.has('arrowup') ? 1 : 0) -
              (keysDown.has('s') || keysDown.has('arrowdown') ? 1 : 0)
          const turn = wantDive
            ? 0
            : (keysDown.has('d') || keysDown.has('arrowright') ? 1 : 0) -
              (keysDown.has('a') || keysDown.has('arrowleft') ? 1 : 0)

          const boatDt =
            prefersReducedMotion &&
            boatForwardInput === 0 &&
            turn === 0 &&
            Math.abs(boat.speed) <= 0.02
              ? 0
              : dt
          let boatNavIslands: readonly IslandPlacement[] = cur.terrainIslands
          if (cur.activeFisheryKey === 'wuhan') {
            boatNavScratch.length = 0
            for (let i = 0; i < cur.terrainIslands.length; i += 1) {
              boatNavScratch.push(cur.terrainIslands[i])
            }
            for (let i = 0; i < WUHAN_SCENIC_NAV_OBSTACLES.length; i += 1) {
              boatNavScratch.push(WUHAN_SCENIC_NAV_OBSTACLES[i])
            }
            boatNavIslands = boatNavScratch
          }
          boat.update(animTime, boatDt, { forward: boatForwardInput, turn }, boatNavIslands)
          // 航行半径随当前钓场群岛范围动态扩展，避开所有池塘岛并避免驶入远景山幕后方
          let maxIslandDist = 0
          for (let i = 0; i < boatNavIslands.length; i += 1) {
            const isl = boatNavIslands[i]
            const d = Math.hypot(isl.x, isl.z) + isl.radius
            if (d > maxIslandDist) maxIslandDist = d
          }
          maxSailRadius = Math.max(18, maxIslandDist + 14)
          const distFromOrigin = Math.hypot(boat.x, boat.z)
          if (distFromOrigin > maxSailRadius) {
            const scale = maxSailRadius / distFromOrigin
            boat.x *= scale
            boat.z *= scale
            boat.group.position.x = boat.x
            boat.group.position.z = boat.z
          }

          // 记录船尾 16 点动态浪花尾迹
          for (let i = engine.wakeTrail.length - 1; i >= 0; i -= 1) {
            const sample = engine.wakeTrail[i]
            sample.age += dt * 0.45
            if (sample.age >= 1.0) {
              engine.wakeTrail.splice(i, 1)
            }
          }
          const movedStep = Math.hypot(
            boat.x - engine.lastBoatX,
            boat.z - engine.lastBoatZ,
          )
          engine.lastBoatX = boat.x
          engine.lastBoatZ = boat.z
          engine.wakeAccumDist += movedStep
          if (Math.abs(boat.speed) > 0.35 && engine.wakeAccumDist >= 0.38) {
            engine.wakeAccumDist = 0
            const sternX = boat.x - Math.sin(boat.heading) * 1.24
            const sternZ = boat.z - Math.cos(boat.heading) * 1.24
            engine.wakeTrail.push({
              x: sternX,
              z: sternZ,
              age: 0,
              strength: clamp(Math.abs(boat.speed) / 5.5, 0.25, 1),
            })
            if (engine.wakeTrail.length > MAX_WAKE_SAMPLES) {
              engine.wakeTrail.shift()
            }
          }

          // 将归一化航速馈送给音频引擎（动态船艏破浪声）
          const speed01 = clamp(Math.abs(boat.speed) / 6, 0, 1)
          if (Math.abs(speed01 - lastReportedBoatSpeed) > 0.015) {
            lastReportedBoatSpeed = speed01
            cur.onBoatSpeedChange?.(speed01)
          }
        }

        // 相机球面阻尼更新 + 第一视角船长舵位丝滑过渡（零每帧对象分配）
        const camBlend = prefersReducedMotion ? 1 : 1 - Math.exp(-dt * 8.5)
        engine.camTarget.lerp(engine.camTargetGoal, camBlend)
        engine.azimuth += (engine.azimuthGoal - engine.azimuth) * camBlend
        engine.polar += (engine.polarGoal - engine.polar) * camBlend
        engine.distance += (engine.distanceGoal - engine.distance) * camBlend

        const sinP = Math.sin(engine.polar)
        const cosP = Math.cos(engine.polar)
        aerialPos.set(
          engine.camTarget.x + engine.distance * sinP * Math.sin(engine.azimuth),
          engine.camTarget.y + engine.distance * cosP,
          engine.camTarget.z + engine.distance * sinP * Math.cos(engine.azimuth),
        )

        const helmBlendTarget = wantBoatCam ? 1 : 0
        const helmRate = prefersReducedMotion ? 1 : 1 - Math.exp(-dt * 6.2)
        engine.boatCamBlend += (helmBlendTarget - engine.boatCamBlend) * helmRate
        if (Math.abs(engine.boatCamBlend - helmBlendTarget) < 1e-4) {
          engine.boatCamBlend = helmBlendTarget
        }

        // 前进加油且未拖拽鼠标时，第一视角自由环视柔和回正船头方向
        if (wantBoatCam && !dragState.active && boatForwardInput > 0) {
          const recenter = Math.exp(-dt * 2.4)
          engine.freelookYawGoal *= recenter
          engine.freelookPitchGoal *= recenter
        }
        engine.freelookYaw += (engine.freelookYawGoal - engine.freelookYaw) * camBlend
        engine.freelookPitch += (engine.freelookPitchGoal - engine.freelookPitch) * camBlend

        const b = engine.boatCamBlend
        const sb = b * b * (3 - 2 * b)

        if (wantDive) {
          // === 西沙玻璃海跳海潜水模式（抛物线跃入 + 3D 自由水下潜泳 + 珊瑚海底防穿模） ===
          const lookBlend = prefersReducedMotion ? 1 : 1 - Math.exp(-dt * 11.5)
          engine.diverYaw += (engine.diverYawGoal - engine.diverYaw) * lookBlend
          engine.diverPitch += (engine.diverPitchGoal - engine.diverPitch) * lookBlend

          let pitchNow = engine.diverPitch
          let swimRollTarget = 0

          if (engine.diveJumpProgress < 1) {
            // 1.12 秒纵身跃入玻璃海抛物线入水动画
            const jumpStep = prefersReducedMotion ? 1 : dt / 1.12
            engine.diveJumpProgress = Math.min(1, engine.diveJumpProgress + jumpStep)
            const jt = engine.diveJumpProgress
            const easeXZ = jt * jt * (3 - 2 * jt)
            engine.diverPos.x =
              engine.diveStartPos.x +
              (engine.diveLandingPos.x - engine.diveStartPos.x) * easeXZ
            engine.diverPos.z =
              engine.diveStartPos.z +
              (engine.diveLandingPos.z - engine.diveStartPos.z) * easeXZ

            if (jt < 0.48) {
              // 空中起跳弧线：离开甲板跃起再俯冲入水
              const u = jt / 0.48
              const arcPeak = Math.sin(u * Math.PI) * 1.18
              engine.diverPos.y = engine.diveStartPos.y * (1 - u) + arcPeak
              pitchNow = -0.22 - u * 0.34
            } else {
              // 破水瞬间触发大型水花 + 入水音效
              if (!engine.diveJumpSplashed) {
                engine.diveJumpSplashed = true
                engine.lagoonLife.spawnSplash(engine.diverPos.x, engine.diverPos.z, 2.05, false)
                cur.onDiveEvent?.('dive_in')
              }
              const u = (jt - 0.48) / 0.52
              const plungeEase = 1 - Math.pow(1 - u, 2.6)
              const overshoot = Math.sin(u * Math.PI) * 0.28
              engine.diverPos.y = engine.diveLandingPos.y * plungeEase - overshoot
              pitchNow = -0.56 + (engine.diverPitch - -0.56) * plungeEase
            }
          } else {
            // 自由 3D 潜水游动：WASD 沿视线方向游动与横移，Space/E 上浮，Shift/Q/C 下潜
            const fwdInput =
              (keysDown.has('w') || keysDown.has('arrowup') ? 1 : 0) -
              (keysDown.has('s') || keysDown.has('arrowdown') ? 1 : 0)
            const strafeInput =
              (keysDown.has('d') || keysDown.has('arrowright') ? 1 : 0) -
              (keysDown.has('a') || keysDown.has('arrowleft') ? 1 : 0)
            const upInput =
              (keysDown.has(' ') || keysDown.has('e') ? 1 : 0) -
              (keysDown.has('shift') || keysDown.has('q') || keysDown.has('c') ? 1 : 0)

            const cosPitch = Math.cos(engine.diverPitch)
            const sinPitch = Math.sin(engine.diverPitch)
            const sinYaw = Math.sin(engine.diverYaw)
            const cosYaw = Math.cos(engine.diverYaw)
            const rightX = -cosYaw
            const rightZ = sinYaw

            diverTargetVel.set(
              (sinYaw * cosPitch * fwdInput + rightX * strafeInput) * DIVE_SPEED_XZ,
              sinPitch * fwdInput * DIVE_SPEED_XZ * 0.72 + upInput * DIVE_SPEED_Y,
              (cosYaw * cosPitch * fwdInput + rightZ * strafeInput) * DIVE_SPEED_XZ,
            )

            const swimDrag = prefersReducedMotion ? 1 : 1 - Math.exp(-dt * 5.2)
            engine.diverVel.lerp(diverTargetVel, swimDrag)

            const prevX = engine.diverPos.x
            const prevZ = engine.diverPos.z
            engine.diverPos.x += engine.diverVel.x * dt
            engine.diverPos.y += engine.diverVel.y * dt
            engine.diverPos.z += engine.diverVel.z * dt

            // 限制潜水边界半径（完整覆盖西沙 14m 深海珊瑚塔、海底拱门与魔鬼鱼巡游区）
            const maxDiveRadius = Math.max(44, maxSailRadius + 12)
            const radialDist = Math.hypot(engine.diverPos.x, engine.diverPos.z)
            if (radialDist > maxDiveRadius) {
              const rScale = maxDiveRadius / radialDist
              engine.diverPos.x *= rScale
              engine.diverPos.z *= rScale
            }

            // 岛屿海岸防穿模：靠近海岛浅滩斜坡时平滑回弹，永不穿入陆地内部
            let seabedH = sampleTerrainHeight(
              engine.diverPos.x,
              engine.diverPos.z,
              cur.terrainIslands,
            )
            if (seabedH > -0.78) {
              engine.diverPos.x = prevX
              engine.diverPos.z = prevZ
              engine.diverVel.x *= -0.25
              engine.diverVel.z *= -0.25
              seabedH = sampleTerrainHeight(
                engine.diverPos.x,
                engine.diverPos.z,
                cur.terrainIslands,
              )
            }

            const minAllowedY = Math.max(DIVE_MIN_Y, seabedH + 0.56)
            engine.diverPos.y = clamp(engine.diverPos.y, minAllowedY, DIVE_MAX_Y)

            // 靠近海面持续按住 Space / E 上浮 0.42s 自动浮出水面回到全景
            if (engine.diverPos.y >= DIVE_MAX_Y - 0.04 && upInput > 0) {
              engine.surfaceHoldSec += dt
              if (engine.surfaceHoldSec >= 0.42) {
                keysDown.clear()
                applyDiveState(false, true, true)
              }
            } else {
              engine.surfaceHoldSec = 0
            }

            swimRollTarget = -strafeInput * 0.045
          }

          const bobY =
            engine.diveJumpProgress >= 1 ? Math.sin(animTime * 1.45) * 0.045 : 0
          const sinYaw = Math.sin(engine.diverYaw)
          const cosYaw = Math.cos(engine.diverYaw)
          const cosPitch = Math.cos(pitchNow)
          const sinPitch = Math.sin(pitchNow)
          const rightX = -cosYaw
          const rightZ = sinYaw

          engine.smoothDiveRoll += (swimRollTarget - engine.smoothDiveRoll) * lookBlend
          const rollSin = Math.sin(engine.smoothDiveRoll)
          const rollCos = Math.cos(engine.smoothDiveRoll)
          camUpVec.set(rightX * rollSin, rollCos, rightZ * rollSin).normalize()
          camera.up.copy(camUpVec)

          camera.position.set(
            engine.diverPos.x,
            engine.diverPos.y + bobY,
            engine.diverPos.z,
          )
          finalLook.set(
            camera.position.x + sinYaw * cosPitch * 12,
            camera.position.y + sinPitch * 12,
            camera.position.z + cosYaw * cosPitch * 12,
          )
          camera.lookAt(finalLook)

          const depthMeters = Math.max(0, -camera.position.y)
          if (Math.abs(depthMeters - engine.lastReportedDepth) >= 0.1) {
            engine.lastReportedDepth = depthMeters
            cur.onDiveDepthChange?.(Math.round(depthMeters * 10) / 10)
          }
        } else if (sb > 1e-4) {
          const fwdX = Math.sin(boat.heading)
          const fwdZ = Math.cos(boat.heading)
          const rightX = -fwdZ
          const rightZ = fwdX
          const waveY = boat.group.position.y

          // 舵位镜头落于船长小 Biu 后上方，清晰越过木质船头、挡风与飘动船首旗远眺碧海群岛
          helmPos.set(
            boat.x - fwdX * 1.15,
            waveY + 1.50,
            boat.z - fwdZ * 1.15,
          )
          const lookYaw = boat.heading + engine.freelookYaw
          const lookFwdX = Math.sin(lookYaw)
          const lookFwdZ = Math.cos(lookYaw)
          helmLook.set(
            boat.x + lookFwdX * 18.0,
            0.85 + engine.freelookPitch * 6.0 - boat.pitch * 3.8,
            boat.z + lookFwdZ * 18.0,
          )

          const targetRoll = boat.roll * 0.42 * sb
          engine.smoothBoatRoll += (targetRoll - engine.smoothBoatRoll) * camBlend
          const rollSin = Math.sin(engine.smoothBoatRoll)
          const rollCos = Math.cos(engine.smoothBoatRoll)
          camUpVec.set(rightX * rollSin, rollCos, rightZ * rollSin).normalize()
          camera.up.copy(camUpVec)

          camera.position.copy(aerialPos).lerp(helmPos, sb)
          finalLook.copy(engine.camTarget).lerp(helmLook, sb)
          camera.lookAt(finalLook)
        } else {
          engine.smoothBoatRoll = 0
          camera.up.set(0, 1, 0)
          camera.position.copy(aerialPos)
          finalLook.copy(engine.camTarget)
          camera.lookAt(finalLook)
        }

        const targetFov = wantDive
          ? DIVE_FOV
          : AERIAL_FOV + (HELM_FOV - AERIAL_FOV) * sb
        if (Math.abs(targetFov - engine.lastAppliedFov) > 0.02) {
          const fovStep = prefersReducedMotion
            ? targetFov
            : engine.lastAppliedFov + (targetFov - engine.lastAppliedFov) * clamp(dt * 8.5, 0, 1)
          const nextFov = Math.abs(fovStep - targetFov) < 0.05 ? targetFov : fovStep
          camera.fov = nextFov
          engine.lastAppliedFov = nextFov
          camera.updateProjectionMatrix()
        }

        // 水下按水深渐变的透蓝/深海蓝雾气、随身探照补光与天空穹顶过渡（22m 玻璃海高能见度 ~60m）
        const uwBlend = clamp(-camera.position.y / 0.42, 0, 1)
        const depthGrad01 = clamp((-camera.position.y - 2.0) / 18.0, 0, 1)
        engine.underwaterBlend = uwBlend
        if (cur.mood === 'night') {
          UNDERWATER_FOG_SCRATCH.copy(UNDERWATER_FOG_NIGHT).lerp(
            UNDERWATER_FOG_NIGHT_DEEP,
            depthGrad01,
          )
        } else if (cur.mood === 'sunset') {
          UNDERWATER_FOG_SCRATCH.copy(UNDERWATER_FOG_SUNSET).lerp(
            UNDERWATER_FOG_SUNSET_DEEP,
            depthGrad01,
          )
        } else {
          UNDERWATER_FOG_SCRATCH.copy(UNDERWATER_FOG_DAY).lerp(
            UNDERWATER_FOG_DAY_DEEP,
            depthGrad01,
          )
        }
        fog.color.copy(surfaceFogColor).lerp(UNDERWATER_FOG_SCRATCH, uwBlend)
        // 略降指数雾密度，让 Beer-Lambert 光谱吸收与太阳 Mie 前向散射主导层次感而非平涂灰雾
        const targetUwDensity = 0.0085 + depthGrad01 * 0.004
        fog.density = surfaceFogDensity + (targetUwDensity - surfaceFogDensity) * uwBlend
        if (scene.background instanceof THREE.Color) {
          scene.background.copy(fog.color)
        }
        skyDome.mesh.visible = uwBlend < 0.85
        engine.diverLight.position.copy(camera.position)
        engine.diverLight.intensity =
          uwBlend > 0.005
            ? (cur.mood === 'night' ? 3.0 : 2.15 + depthGrad01 * 0.65) * uwBlend
            : 0

        // 天空穹顶跟随相机中心，确保平移至边界依然海天无缝
        skyDome.mesh.position.copy(camera.position)

        // 太阳阴影视锥跟随当前注视中心（潜水/开船时平滑前移至当前区域），确保海底与岛屿阴影锐利
        const shadowFocusX = wantDive
          ? camera.position.x
          : sb > 1e-4
            ? engine.camTarget.x + (boat.x + Math.sin(boat.heading) * 7.5 - engine.camTarget.x) * sb
            : engine.camTarget.x
        const shadowFocusZ = wantDive
          ? camera.position.z
          : sb > 1e-4
            ? engine.camTarget.z + (boat.z + Math.cos(boat.heading) * 7.5 - engine.camTarget.z) * sb
            : engine.camTarget.z
        sunLight.target.position.set(shadowFocusX, 0, shadowFocusZ)
        sunLight.position.set(
          shadowFocusX + sunDirVec.x,
          sunDirVec.y,
          shadowFocusZ + sunDirVec.z,
        )

        // 更新大洋着色器、所有岛屿与生态（减弱动效时冻结持续波浪与起伏时钟）
        ocean.update({
          time: animTime,
          mood: cur.mood,
          biome: cur.activeBiome,
          sunDir: sunDirVec,
          boatX: boat.x,
          boatZ: boat.z,
          boatHeading: boat.heading,
          boatSpeed: Math.abs(boat.speed),
          wakeTrail: engine.wakeTrail,
        })

        for (const h of engine.islandHandles) {
          const list = h.kind === 'pond' ? cur.hookedByPond.get(h.id) : undefined
          const hasLegendary = Boolean(
            list && list.some((f) => f.rarity === 'legendary'),
          )
          const st = h.kind === 'pond' ? cur.pondStats[h.id] : undefined
          const isSelectedIsland = h.kind === 'pond' ? h.id === cur.activePondId : true
          h.update(animTime, animDt, {
            selected: isSelectedIsland,
            hovered: h.id === hoveredIdRef.current,
            lanternIntensity: currentLanternIntensity,
            hookedCount: list?.length ?? 0,
            hasLegendary,
            islandLevel: st?.islandLevel ?? 1,
          })
        }

        engine.anglerSystem.update(
          animTime,
          animDt,
          (sx, sz, gold) => {
            engine.lagoonLife.spawnSplash(sx, sz, gold ? 1.45 : 1.05, Boolean(gold))
          },
          camera.position,
        )
        engine.decorSystem.update(animTime, animDt, currentLanternIntensity)
        engine.lagoonLife.update(animTime, animDt)

        // 仅在潜入海底或水下过渡期才按需构建、展示并更新深海珊瑚与海底鱼群，水面之上完全跳过 0 开销
        const underwaterActive =
          cur.activeFisheryKey === 'xisha' && (wantDive || engine.underwaterBlend > 0.005)
        if (underwaterActive) {
          const uw = ensureUnderwaterWorldReady(
            engine,
            cur.terrainIslands,
            cur.layoutSignature,
          )
          uw.update(animTime, animDt, {
            diverPos: camera.position,
            isDiving: wantDive,
            underwaterBlend: engine.underwaterBlend,
            mood: cur.mood,
          })
        } else if (engine.underwaterWorld && engine.underwaterWorld.group.visible) {
          engine.underwaterWorld.group.visible = false
        }

        if (engine.underwaterBlend > 0.005) {
          engine.underwaterOptics.update({
            time: animTime,
            underwaterBlend: engine.underwaterBlend,
            camera,
            sunDir: sunDirVec,
            mood: cur.mood,
          })
        } else if (engine.underwaterOptics.uniforms.uUwBlend.value !== 0) {
          engine.underwaterOptics.uniforms.uUwBlend.value = 0
        }

        engine.underwaterPost.render(scene, camera, {
          underwaterBlend: engine.underwaterBlend,
          time: animTime,
          reducedMotion: prefersReducedMotion,
        })

        // 潜水模式隐藏水面以上的 2D 岛屿与钓手悬浮标签，让海底世界 100% 纯净沉浸
        const hideSurfaceOverlays = wantDive || engine.underwaterBlend > 0.12

        // 将每座岛屿的 labelAnchor 投影至 2D 屏幕坐标 + 轻量防重叠排斥（零 React 重渲染；中国大山水隐藏多余浮空黑底牌）
        const projected: ProjectedPin[] = []
        for (const h of engine.islandHandles) {
          if (h.kind === 'construction') continue
          if (hideSurfaceOverlays) {
            projected.push({ id: h.id, kind: h.kind, x: -999, y: -999, visible: false })
            continue
          }
          projVec.copy(h.labelAnchor).project(camera)
          const inFront = projVec.z >= -1 && projVec.z <= 1
          const sx = (projVec.x * 0.5 + 0.5) * viewportW
          const sy = (-projVec.y * 0.5 + 0.5) * viewportH
          const visible =
            inFront &&
            sx > -60 &&
            sx < viewportW + 60 &&
            sy > -40 &&
            sy < viewportH + 40
          projected.push({
            id: h.id,
            kind: h.kind,
            x: sx,
            y: sy,
            visible,
          })
        }

        // 垂直防重叠排斥（3 轮松弛，避免相邻池塘胶囊互相遮挡）
        const visiblePins = projected.filter((p) => p.visible)
        for (let iter = 0; iter < 3; iter += 1) {
          for (let i = 0; i < visiblePins.length; i += 1) {
            const a = visiblePins[i]
            for (let j = i + 1; j < visiblePins.length; j += 1) {
              const b = visiblePins[j]
              const xThreshold =
                a.kind === 'pond' && b.kind === 'pond' ? 152 : 96
              const minGapY = a.kind === 'pond' && b.kind === 'pond' ? 36 : 32
              if (Math.abs(a.x - b.x) < xThreshold) {
                const dy = b.y - a.y
                const absDy = Math.abs(dy)
                if (absDy < minGapY) {
                  const push = (minGapY - absDy) * 0.52
                  const dir = dy >= 0 ? 1 : -1
                  a.y -= dir * push
                  b.y += dir * push
                }
              }
            }
          }
        }

        for (const pin of projected) {
          const el = pinElsRef.current.get(pin.id)
          if (!el) continue
          const inSafeHudBounds =
            pin.visible &&
            pin.x >= 24 &&
            pin.x <= viewportW - 24 &&
            pin.y >= 96 &&
            pin.y <= viewportH - 64
          const rx = Math.round(pin.x)
          const ry = Math.round(pin.y)
          const prev = lastPinStyleCache.get(pin.id)
          const sameEl = prev?.el === el
          if (!inSafeHudBounds) {
            if (!sameEl || prev.visible) {
              el.style.opacity = '0'
              el.style.pointerEvents = 'none'
              lastPinStyleCache.set(pin.id, { el, x: rx, y: ry, visible: false })
            }
            continue
          }
          if (!sameEl || !prev.visible || prev.x !== rx || prev.y !== ry) {
            el.style.transform = `translate3d(${rx}px, ${ry}px, 0) translate(-50%, -100%)`
            if (!sameEl || !prev.visible) {
              el.style.opacity = '1'
              el.style.pointerEvents = 'auto'
            }
            lastPinStyleCache.set(pin.id, { el, x: rx, y: ry, visible: true })
          }
        }

        // 投影 3D 活体钓手头顶「名字 + 实时动作」标签 + 防重叠排斥（全中国 6 大钓场通用）
        {
          const activeIdNow = cur.activePondId
          const isDecoratingNow = cur.decorateMode
          const anglerAnchors = engine.anglerSystem.getScreenAnchors()
          const visibleAnglers: Array<{ key: string; x: number; y: number; el: HTMLButtonElement }> = []
          for (const anchor of anglerAnchors) {
            const el = anglerBadgeElsRef.current.get(anchor.key)
            if (!el) continue
            const isImportantPhase =
              anchor.phase === 'casting' ||
              anchor.phase === 'searching' ||
              anchor.phase === 'biting'
            const shouldShow =
              !hideSurfaceOverlays &&
              !isDecoratingNow &&
              (isImportantPhase || anchor.pondId === activeIdNow || engine.distance < 68)
            if (!shouldShow) {
              const prev = lastAnglerStyleCache.get(anchor.key)
              if (prev?.el !== el || prev.visible) {
                el.style.opacity = '0'
                el.style.pointerEvents = 'none'
                lastAnglerStyleCache.set(anchor.key, { el, x: 0, y: 0, visible: false })
              }
              continue
            }
            projVec.copy(anchor.worldHeadPos).project(camera)
            const inFront = projVec.z >= -1 && projVec.z <= 1
            const ax = (projVec.x * 0.5 + 0.5) * viewportW
            const ay = (-projVec.y * 0.5 + 0.5) * viewportH
            if (!inFront || ax < 24 || ax > viewportW - 24 || ay < 76 || ay > viewportH - 52) {
              const prev = lastAnglerStyleCache.get(anchor.key)
              if (prev?.el !== el || prev.visible) {
                el.style.opacity = '0'
                el.style.pointerEvents = 'none'
                lastAnglerStyleCache.set(anchor.key, { el, x: 0, y: 0, visible: false })
              }
              continue
            }
            visibleAnglers.push({ key: anchor.key, x: ax, y: ay, el })
          }
          // 3 轮轻量排斥，确保同一岛上多位钓手名字+动作牌错落散开不重叠
          for (let iter = 0; iter < 3; iter += 1) {
            for (let i = 0; i < visibleAnglers.length; i += 1) {
              const a = visibleAnglers[i]
              for (let j = i + 1; j < visibleAnglers.length; j += 1) {
                const b = visibleAnglers[j]
                const dx = b.x - a.x
                const dy = b.y - a.y
                if (Math.abs(dx) < 138 && Math.abs(dy) < 32) {
                  const pushX = (138 - Math.abs(dx)) * 0.24 * (dx >= 0 ? 1 : -1)
                  const pushY = (32 - Math.abs(dy)) * 0.44 * (dy >= 0 ? 1 : -1)
                  a.x -= pushX
                  b.x += pushX
                  a.y -= pushY
                  b.y += pushY
                }
              }
            }
          }
          for (const item of visibleAnglers) {
            const rx = Math.round(item.x)
            const ry = Math.round(item.y)
            const prev = lastAnglerStyleCache.get(item.key)
            const sameEl = prev?.el === item.el
            if (!sameEl || !prev.visible || prev.x !== rx || prev.y !== ry) {
              item.el.style.transform = `translate3d(${rx}px, ${ry}px, 0) translate(-50%, -100%)`
              if (!sameEl || !prev.visible) {
                item.el.style.opacity = '1'
                item.el.style.pointerEvents = 'auto'
              }
              lastAnglerStyleCache.set(item.key, { el: item.el, x: rx, y: ry, visible: true })
            }
          }
        }
      }

      const syncLoopState = () => {
        if (canRunLoop()) {
          if (rafId === 0) {
            prevMs = performance.now()
            engine.dirty = true
            rafId = requestAnimationFrame(tick)
          }
        } else {
          stopLoop()
        }
      }

      engine.requestImmediateRender = () => {
        engine.dirty = true
        syncLoopState()
      }

      const handleResize = () => {
        const rawW = container.clientWidth
        const rawH = container.clientHeight
        if (rawW <= 0 || rawH <= 0) {
          syncLoopState()
          return
        }
        if (rawW !== viewportW || rawH !== viewportH) {
          viewportW = rawW
          viewportH = rawH
          camera.aspect = rawW / rawH
          camera.updateProjectionMatrix()
          const maxAllowedDpr = Math.max(
            ADAPTIVE_DPR_MIN,
            Math.min(window.devicePixelRatio || 1, ADAPTIVE_DPR_MAX),
          )
          const clampedDpr = Math.min(adaptiveDpr.currentDpr, maxAllowedDpr)
          adaptiveDpr = { ...adaptiveDpr, maxDpr: maxAllowedDpr, currentDpr: clampedDpr }
          renderer.setPixelRatio(clampedDpr)
          renderer.setSize(rawW, rawH, false)
          engine.underwaterPost.resize(rawW, rawH, clampedDpr)
          engine.dirty = true
        }
        syncLoopState()
      }

      const resizeObserver =
        typeof ResizeObserver !== 'undefined' ? new ResizeObserver(handleResize) : null
      resizeObserver?.observe(container)

      const intersectionObserver =
        typeof IntersectionObserver !== 'undefined'
          ? new IntersectionObserver(
              (entries) => {
                const entry = entries[entries.length - 1]
                if (!entry) return
                isIntersecting = entry.isIntersecting && entry.intersectionRatio > 0
                syncLoopState()
              },
              { threshold: [0, 0.01] },
            )
          : null
      intersectionObserver?.observe(container)

      const onReducedMotionChange = (e: MediaQueryListEvent) => {
        prefersReducedMotion = e.matches
        engine.dirty = true
        syncLoopState()
      }
      if (reducedMotionMql) {
        if (typeof reducedMotionMql.addEventListener === 'function') {
          reducedMotionMql.addEventListener('change', onReducedMotionChange)
        } else if (typeof reducedMotionMql.addListener === 'function') {
          reducedMotionMql.addListener(onReducedMotionChange)
        }
      }

      const onVisibilityChange = () => {
        syncLoopState()
      }
      document.addEventListener('visibilitychange', onVisibilityChange)

      syncLoopState()

      return () => {
        destroyed = true
        stopLoop()
        document.removeEventListener('visibilitychange', onVisibilityChange)
        if (reducedMotionMql) {
          if (typeof reducedMotionMql.removeEventListener === 'function') {
            reducedMotionMql.removeEventListener('change', onReducedMotionChange)
          } else if (typeof reducedMotionMql.removeListener === 'function') {
            reducedMotionMql.removeListener(onReducedMotionChange)
          }
        }
        intersectionObserver?.disconnect()
        resizeObserver?.disconnect()
        window.removeEventListener('keydown', onKeyDown)
        window.removeEventListener('keyup', onKeyUp)
        window.removeEventListener('blur', onWindowBlur)
        canvas.removeEventListener('pointerdown', onPointerDown)
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerUp)
        canvas.removeEventListener('pointerleave', onPointerLeave)
        canvas.removeEventListener('wheel', onWheel)
        canvas.removeEventListener('contextmenu', onContextMenu)

        for (const h of engine.islandHandles) {
          islandsRoot.remove(h.group)
          disposeIslandGroup(h.group, engine.sharedMatSet)
        }
        engine.lagoonLife.dispose()
        if (engine.underwaterWorld) {
          scene.remove(engine.underwaterWorld.group)
          engine.underwaterWorld.dispose()
          engine.underwaterWorld = null
        }
        engine.anglerSystem.dispose()
        engine.decorSystem.dispose()
        disposeIslandGroup(boat.group, engine.sharedMatSet)
        terrain.dispose()
        ocean.dispose()
        skyDome.dispose()
        if (engine.envTexture) engine.envTexture.dispose()
        mats.dispose()
        engine.underwaterPost.dispose()
        renderer.dispose()
        engineRef.current = null
      }
    }, [])

    // 2. 池塘/岛屿空间布局变化时原地更新地形、大洋与 3D 岛屿（零 WebGL 重建；跳过首屏挂载重复执行）
    useEffect(() => {
      const eng = engineRef.current
      if (!eng) return
      if (eng.appliedLayoutSignature === layoutSignature) return
      eng.appliedLayoutSignature = layoutSignature

      eng.terrain.mesh.visible = terrainIslands.length > 0 || activeFisheryKey === 'xisha'
      eng.terrain.updateIslands(terrainIslands, activeBiome)
      eng.ocean.setIslands(terrainIslands)

      for (const old of eng.islandHandles) {
        eng.islandsRoot.remove(old.group)
        disposeIslandGroup(old.group, eng.sharedMatSet)
      }
      eng.islandHandles = []
      for (const isl of islands) {
        const handle =
          isl.kind === 'landmark' || isl.kind === 'construction'
            ? buildTownDistrictIsland(isl, islands, eng.mats)
            : buildIslandGroup(isl, terrainIslands, eng.mats, { fisheryKey: activeFisheryKey })
        eng.islandsRoot.add(handle.group)
        eng.islandHandles.push(handle)
      }

      // 更新中国六大钓场专属水域鱼群与生灵栖息地
      eng.scene.remove(eng.lagoonLife.group)
      eng.lagoonLife.dispose()
      eng.lagoonLife = createLagoonLifeSystem(islands, eng.mats, activeFisheryKey)
      eng.scene.add(eng.lagoonLife.group)

      // 释放过期海底世界缓存；仅在当前处于西沙潜水状态时立即重建，水面状态留待下次潜入再按需构建
      if (eng.underwaterWorld) {
        eng.scene.remove(eng.underwaterWorld.group)
        eng.underwaterWorld.dispose()
        eng.underwaterWorld = null
        eng.underwaterLayoutSignature = ''
      }
      if (activeFisheryKey === 'xisha' && diveActiveRef.current) {
        ensureUnderwaterWorldReady(eng, terrainIslands, layoutSignature)
      }

      syncAnglersAndDecorNow()
      syncBobbersNow()

      // 若初次加载完成，则将镜头对准当前场景的英雄构图
      if (!eng.hasCenteredInitially) {
        const center = computeArchipelagoCenter(islands)
        if (center) {
          eng.hasCenteredInitially = true
          eng.camTarget.copy(center)
          eng.camTargetGoal.copy(center)
        }
      }
      eng.requestImmediateRender()
    }, [layoutSignature])

    // 2.5 场景切换（全中国 6 大钓场之间穿梭）时按群岛质心或 0 池塘名胜机位自动构图
    const prevSceneKeyRef = useRef(sceneKey)
    useEffect(() => {
      if (prevSceneKeyRef.current === sceneKey) return
      const prevWasConstruction = prevSceneKeyRef.current.startsWith('construction:')
      prevSceneKeyRef.current = sceneKey
      const eng = engineRef.current
      if (!eng) return
      eng.boat.setStyle(activeFisheryKey)
      const pose = computeFisheryOverviewPose(isFishingScene, islands, activeBiome, false)
      eng.camTargetGoal.copy(pose.target)
      eng.distanceGoal = pose.distance
      eng.polarGoal = pose.polar
      if (activeScene.kind === 'construction') {
        if (!prevWasConstruction) {
          // 从西沙切入中国大山水：落位在风景前方并丝滑推进定格，避免横跨远海视野
          eng.camTarget.set(pose.target.x, pose.target.y + 0.3, pose.target.z)
          eng.distance = clamp(pose.distance + 3.0, MIN_DISTANCE, MAX_DISTANCE)
          eng.polar = clamp(pose.polar - 0.07, MIN_POLAR, MAX_POLAR)
          eng.azimuth = pose.azimuth - 0.12
        } else {
          // 中国各大山水之间切换：取最短方位角丝滑运镜
          eng.azimuth = wrapAngleNear(eng.azimuth, pose.azimuth)
        }
        eng.azimuthGoal = pose.azimuth
        // 将小船平滑移至该山水钓场前景开阔水域出生点（避开已建池塘岛）
        const preferred = activeBiome?.boatSpawn
        const [bx, bz] =
          preferred && sampleTerrainHeight(preferred[0], preferred[1], terrainIslands) < -0.55
            ? preferred
            : findSafeBoatSpawn(terrainIslands)
        eng.boat.x = bx
        eng.boat.z = bz
        eng.boat.heading = activeBiome?.boatHeading ?? Math.PI
        eng.boat.speed = 0
        eng.boat.group.position.set(bx, 0, bz)
        eng.boat.group.rotation.y = eng.boat.heading
        eng.lastBoatX = bx
        eng.lastBoatZ = bz
        eng.wakeTrail.length = 0
      } else {
        eng.camTarget.copy(pose.target)
        eng.distance = clamp(pose.distance + 6, MIN_DISTANCE, MAX_DISTANCE)
        eng.polar = pose.polar
        eng.azimuth = wrapAngleNear(eng.azimuth, pose.azimuth)
        eng.azimuthGoal = pose.azimuth
        const [bx, bz] = findSafeBoatSpawn(terrainIslands)
        eng.boat.x = bx
        eng.boat.z = bz
        eng.boat.speed = 0
        eng.boat.group.position.set(bx, 0, bz)
        eng.lastBoatX = bx
        eng.lastBoatZ = bz
        eng.wakeTrail.length = 0
      }
      eng.requestImmediateRender()
    }, [sceneKey, isFishingScene, activeScene.kind, activeBiome, islands, terrainIslands, ponds.length])

    // 3. 钓手编队、实时阶段、海岛装扮与归属浮标统一按顺序增量同步（先同步钓手锚点再同步浮标；跳过首屏重复同步）
    useEffect(() => {
      const eng = engineRef.current
      if (!eng) return
      if (!eng.initialSyncConsumed) {
        eng.initialSyncConsumed = true
        return
      }
      syncAnglersAndDecorNow()
      syncBobbersNow()
      eng.requestImmediateRender()
    }, [activeFisheryKey, ponds, pondStats, hookedByPond, activePondId, mood, decorateMode, selectedDecorSlotId, layoutSignature])

    const firstEmptyBuildSlot = useMemo(
      () => islands.find((isl) => isl.kind === 'slot') ?? null,
      [islands],
    )

    const fallbackBackdrop =
      mood === 'sunset'
        ? 'radial-gradient(circle at 50% 30%, #2d4c68 0%, #162a44 55%, #0d182b 100%)'
        : mood === 'night'
          ? 'radial-gradient(circle at 50% 30%, #0d455e 0%, #062138 55%, #03101f 100%)'
          : 'radial-gradient(circle at 50% 30%, #15758a 0%, #0a4665 55%, #062a42 100%)'

    return (
      <div ref={containerRef} className="ap3-world-wrap">
        <canvas
          ref={canvasRef}
          className="ap3-canvas"
          style={webglError ? { display: 'none' } : undefined}
        />

        {webglError && (
          <div
            className="ap3-fallback-2d"
            data-testid="atoll-2d-fallback"
            style={{
              position: 'absolute',
              inset: 0,
              background: fallbackBackdrop,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '84px 24px 68px',
              overflowY: 'auto',
              gap: '18px',
              boxSizing: 'border-box',
              color: '#f6f1e3',
            }}
          >
            <div
              role="status"
              className="ap3-fallback-notice"
              title={webglError}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                padding: '7px 14px',
                borderRadius: '999px',
                background: 'rgba(11, 38, 42, 0.86)',
                border: '1px solid rgba(110, 231, 183, 0.34)',
                fontSize: '12.5px',
                color: '#d1fae5',
                maxWidth: 'min(640px, 100%)',
                textAlign: 'center',
              }}
            >
              <span>🗺️</span>
              <span>3D WebGL 暂不可用，已自动切换至 2D 环礁平面模式 · 点击池塘继续管理</span>
            </div>

            {!isFishingScene && activeConstructionDistrict && (
              <div
                className="ap3-fallback-construction"
                style={{
                  padding: '12px 18px',
                  borderRadius: '14px',
                  background: 'rgba(10, 42, 44, 0.88)',
                  border: `1px solid ${activeConstructionDistrict.accentColor}66`,
                  maxWidth: '520px',
                  textAlign: 'center',
                }}
              >
                <strong style={{ display: 'block', fontSize: '15px' }}>
                  {activeConstructionDistrict.emoji} {activeConstructionDistrict.name}
                </strong>
                <p style={{ margin: '4px 0 0', fontSize: '12px', opacity: 0.85 }}>
                  ✨ 已开业 · {activeConstructionDistrict.region} · {activeConstructionDistrict.tagline}
                </p>
              </div>
            )}

            <div
              className="ap3-fallback-grid"
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 260px))',
                  justifyContent: 'center',
                  gap: '14px',
                  width: '100%',
                  maxWidth: '920px',
                }}
              >
                {ponds.map((pond) => {
                  const st = pondStats[pond.id]
                  const hookedList = hookedByPond.get(pond.id) ?? []
                  const hookedCount = st?.hookedCount ?? hookedList.length
                  const isFull = Boolean(st?.isFull) || hookedCount >= pond.maxPendingHooks
                  const needsSetup = Boolean(st?.needsSetup)
                  const isSelected = pond.id === activePondId
                  const hasLegendary = hookedList.some((f) => f.rarity === 'legendary')
                  const anglerCount = st?.anglers?.length ?? pond.anglers?.length ?? 1
                  const statusLabel = needsSetup
                    ? '⚠ 待立题'
                    : isFull
                      ? '🛟 已满标'
                      : st?.autoFishing || st?.anglerBusy
                        ? '🎣 垂钓中'
                        : '💤 待命中'

                  return (
                    <button
                      key={pond.id}
                      type="button"
                      className={`ap3-fallback-card${isSelected ? ' is-selected' : ''}${isFull ? ' is-full' : ''}`}
                      aria-pressed={isSelected}
                      onClick={() => {
                  if (boatCamActiveRef.current) {
                    applyBoatCamState(false, true, false)
                  }
                  onSelectPond(pond.id)
                }}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'stretch',
                        gap: '10px',
                        padding: '14px 16px',
                        borderRadius: '16px',
                        textAlign: 'left',
                        cursor: 'pointer',
                        color: '#f6f1e3',
                        background: isSelected
                          ? 'rgba(18, 66, 58, 0.94)'
                          : 'rgba(10, 42, 44, 0.86)',
                        border: isSelected
                          ? '1.5px solid #fde047'
                          : '1px solid rgba(246, 241, 227, 0.24)',
                        boxShadow: isSelected
                          ? '0 0 0 2px rgba(253, 224, 71, 0.2), 0 10px 24px rgba(3, 18, 28, 0.36)'
                          : '0 6px 18px rgba(3, 18, 28, 0.28)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                        }}
                      >
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '8px',
                            fontWeight: 700,
                            fontSize: '14px',
                            color: '#fffaf0',
                          }}
                        >
                          <span
                            className="ap3-tag-dot"
                            style={{
                              width: '10px',
                              height: '10px',
                              borderRadius: '999px',
                              background: pond.accentColor,
                              flexShrink: 0,
                            }}
                          />
                          <span>{pond.name}</span>
                        </span>
                        {hasLegendary && <span title="传说鱼王咬钩！">👑</span>}
                      </div>

                      <div
                        style={{
                          fontSize: '12px',
                          color: 'rgba(226, 244, 238, 0.78)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {pond.subject.projectName || pond.subject.topic || '点击进入池塘配置主题'}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          fontSize: '12px',
                        }}
                      >
                        <span
                          style={{
                            padding: '2px 8px',
                            borderRadius: '999px',
                            background: isFull
                              ? 'rgba(245, 158, 11, 0.28)'
                              : 'rgba(45, 212, 191, 0.18)',
                            border: isFull
                              ? '1px solid rgba(251, 191, 36, 0.55)'
                              : '1px solid rgba(94, 234, 212, 0.34)',
                            color: isFull ? '#fde68a' : '#ccfbf1',
                            fontWeight: 600,
                          }}
                        >
                          浮标 {hookedCount}/{pond.maxPendingHooks}
                        </span>
                        <span style={{ color: 'rgba(226, 244, 238, 0.85)' }}>
                          🧑‍🌾 {anglerCount} · {statusLabel}
                        </span>
                      </div>
                    </button>
                  )
                })}

                {firstEmptyBuildSlot && (
                  <button
                    type="button"
                    className="ap3-fallback-card is-build-slot"
                    onClick={() =>
                      onClickBuildPlot({
                        gx: firstEmptyBuildSlot.gx,
                        gz: firstEmptyBuildSlot.gz,
                      })
                    }
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '6px',
                      minHeight: '104px',
                      padding: '14px 16px',
                      borderRadius: '16px',
                      cursor: 'pointer',
                      color: '#ccfbf1',
                      background: 'rgba(10, 42, 44, 0.56)',
                      border: '1px dashed rgba(94, 234, 212, 0.42)',
                      fontSize: '13px',
                      fontWeight: 600,
                    }}
                  >
                    <span style={{ fontSize: '20px', lineHeight: 1 }}>＋</span>
                    <span>开凿新池塘</span>
                  </button>
                )}
              </div>
          </div>
        )}

        {/* 悬浮岛屿胶囊与极简 '+' 空沙洲按钮层（坐标由 rAF 直接更新 transform，零重渲染） */}
        {!webglError && (
        <div className="ap3-labels-layer">
          {islands.map((isl) => {
            if (isl.kind === 'slot') {
              return (
                <button
                  key={isl.id}
                  type="button"
                  ref={(el) => {
                    if (el) pinElsRef.current.set(isl.id, el)
                    else pinElsRef.current.delete(isl.id)
                  }}
                  className="ap3-slot-pin"
                  style={{ opacity: 0, pointerEvents: 'none' }}
                  onClick={() => {
                    if (boatCamActiveRef.current) {
                      applyBoatCamState(false, true, false)
                    }
                    onClickBuildPlot({ gx: isl.gx, gz: isl.gz })
                  }}
                  title="在此空白沙洲开凿新池塘"
                >
                  <span className="ap3-slot-plus">＋</span>
                  <span className="ap3-slot-label">开凿新池塘</span>
                </button>
              )
            }

            if (isl.kind === 'construction') {
              // 中国大山水场景已有右侧明信片与顶栏标题，隐藏多余浮空黑底标签避免遮挡远山、屋顶与桥拱
              return null
            }

            if (isl.kind === 'landmark') {
              const dist = districtById.get(isl.id)
              if (!dist) return null
              return (
                <button
                  key={isl.id}
                  type="button"
                  ref={(el) => {
                    if (el) pinElsRef.current.set(isl.id, el)
                    else pinElsRef.current.delete(isl.id)
                  }}
                  className="ap3-world-tag is-construction is-selected"
                  style={{ opacity: 0, pointerEvents: 'none', cursor: 'default' }}
                  title={`${dist.name} · ${dist.tagline}`}
                >
                  <span>{dist.flag}</span>
                  <span className="ap3-pin-name">{dist.name}</span>
                  <span className="ap3-pin-wip">🚧 筹备中 {dist.progress}%</span>
                </button>
              )
            }

            const pond = pondById.get(isl.id)
            if (!pond) return null
            const st = pondStats[pond.id]
            const hookedList = hookedByPond.get(pond.id) ?? []
            const hookedCount = st?.hookedCount ?? hookedList.length
            const hasLegendary = hookedList.some((f) => f.rarity === 'legendary')
            const isSelected = pond.id === activePondId
            const needsSetup = Boolean(st?.needsSetup)

            return (
              <button
                key={isl.id}
                type="button"
                ref={(el) => {
                  if (el) pinElsRef.current.set(isl.id, el)
                  else pinElsRef.current.delete(isl.id)
                }}
                className={`ap3-world-tag${isSelected ? ' is-selected' : ''}${needsSetup ? ' is-setup' : ''}`}
                style={{ opacity: 0, pointerEvents: 'none' }}
                onClick={() => {
                  if (boatCamActiveRef.current) {
                    applyBoatCamState(false, true, false)
                  }
                  onSelectPond(pond.id)
                }}
              >
                <span
                  className="ap3-tag-dot"
                  style={{ background: pond.accentColor }}
                />
                <span className="ap3-pin-name">{pond.name}</span>
                <span
                  className="ap3-pin-anglers"
                  title={`驻岛钓手 ${st?.anglers?.length ?? pond.anglers?.length ?? 1} 名`}
                >
                  🧑‍🌾{st?.anglers?.length ?? pond.anglers?.length ?? 1}
                </span>
                <span
                  className={`ap3-tag-count${st?.isFull ? ' is-full' : ''}`}
                >
                  {hookedCount}/{pond.maxPendingHooks}
                </span>
                {hasLegendary && (
                  <span className="ap3-pin-crown" title="传说鱼王咬钩！">
                    👑
                  </span>
                )}
                {needsSetup && <span className="ap3-pin-warn">⚠ 待立题</span>}
              </button>
            )
          })}

          {/* 3D 活体钓手头顶「名字 + 实时动作」标牌（点击直达 Agent 会话） */}
          {anglerBadges.map((b) => {
            const phaseIcon =
              b.phase === 'biting'
                ? b.isLegendary
                  ? '👑'
                  : '❗'
                : b.phase === 'casting'
                  ? '🎣'
                  : b.phase === 'searching'
                    ? '🔍'
                    : b.phase === 'resting'
                      ? '☕'
                      : b.phase === 'needs_setup'
                        ? '❓'
                        : '💤'
            const phaseLabel =
              b.actionLabel ||
              (b.phase === 'biting'
                ? b.isLegendary
                  ? '鱼王咬钩!'
                  : '溜鱼中'
                : b.phase === 'casting'
                  ? '抛竿中'
                  : b.phase === 'searching'
                    ? '检索中'
                    : b.phase === 'resting'
                      ? '歇息中'
                      : b.phase === 'needs_setup'
                        ? '待立题'
                        : '待命中')
            const coinText = formatTokenCoins(b.tokensUsed)
            const tokenDetail =
              b.tokensUsed > 0
                ? ` · 已消耗 🪙 ${coinText} 金币（${b.tokensUsed.toLocaleString()} tokens：入 ${b.inputTokens.toLocaleString()} / 出 ${b.outputTokens.toLocaleString()}）`
                : ''
            return (
              <button
                key={b.key}
                type="button"
                ref={(el) => {
                  if (el) anglerBadgeElsRef.current.set(b.key, el)
                  else anglerBadgeElsRef.current.delete(b.key)
                }}
                className={`ap3-angler-badge is-${b.phase}${b.isLegendary ? ' is-legendary' : ''}`}
                style={{ opacity: 0, pointerEvents: 'none' }}
                onClick={() =>
                  onClickAngler?.({
                    pondId: b.pondId,
                    anglerId: b.anglerId,
                    agentId: b.agentId,
                    name: b.name,
                  })
                }
                title={`${b.name} · ${phaseLabel}${b.note ? `（${b.note}）` : ''}${tokenDetail} — 点击在右侧筛选该钓手鱼获`}
              >
                <span className="ap3-angler-badge-dot" style={{ background: b.color }} />
                <span className="ap3-angler-badge-name">{b.name}</span>
                <span className="ap3-angler-badge-act">
                  {phaseIcon} {phaseLabel}
                  {b.hookedCount > 0 ? `(${b.hookedCount})` : ''}
                </span>
                {coinText && (
                  <span className="ap3-angler-badge-coin" aria-label={`消耗 ${coinText} 金币`}>
                    🪙{coinText}
                  </span>
                )}
              </button>
            )
          })}
        </div>
        )}
      </div>
    )
  },
)
