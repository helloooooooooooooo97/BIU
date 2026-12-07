/**
 * 灵池环礁 · 全实时 Three.js 3D 热带珊瑚环礁视口（Atoll3DView）
 * 灵感融合《Nowsome: The Atoll》《Saltline》《塞尔达：风之杖》：
 * - ACESFilmic 色调映射 + 2048×2048 PCFSoftShadowMap 柔和椰林沙滩树影 + 程序化海天 PMREM 环境反射 + 无缝天空穹顶与指数远雾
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
import type {
  FishRecordView,
  PondConfig,
  PondMapPos,
  PondRuntimeStats,
} from '../shared/types.ts'
import {
  BIU_TOWN_DISTRICTS,
  WORLD_MOODS,
  buildConstructionScenePlacements,
  buildIslandPlacements,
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

export interface Atoll3DViewHandle {
  flyToPond: (pondId: string, closeUp?: boolean) => void
  flyToOverview: () => void
  triggerSplash: (pondId: string, gold?: boolean) => void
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
  onSelectPond: (pondId: string) => void
  onClickBuildPlot: (pos: PondMapPos) => void
  onSelectDecorSlot?: (pondId: string, slotId: string) => void
  onClickAngler?: (info: AnglerPickInfo) => void
  onBoatSpeedChange?: (speed01: number) => void
  onHoverIsland?: (islandId: string | null) => void
}

const DEG2RAD = Math.PI / 180
const MIN_POLAR = 24 * DEG2RAD
const MAX_POLAR = 68 * DEG2RAD
const MIN_DISTANCE = 15
const MAX_DISTANCE = 128
const MAX_PAN_RADIUS = 88

const HERO_DISTANCE = 54
const HERO_POLAR = 47 * DEG2RAD
const HERO_AZIMUTH = 0.42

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
  hasCenteredInitially: boolean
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

    const islands = useMemo<IslandPlacement[]>(() => {
      if (activeScene.kind === 'construction' && activeConstructionDistrict) {
        return buildConstructionScenePlacements(activeConstructionDistrict)
      }
      return buildIslandPlacements(ponds).islands
    }, [activeScene.kind, activeConstructionDistrict, ponds])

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
      ponds,
      islands,
      pondStats,
      hookedByPond,
      activePondId,
      mood,
      decorateMode,
      selectedDecorSlotId,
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
      ponds,
      islands,
      pondStats,
      hookedByPond,
      activePondId,
      mood,
      decorateMode,
      selectedDecorSlotId,
      onSelectPond,
      onClickBuildPlot,
      onSelectDecorSlot,
      onClickAngler,
      onBoatSpeedChange,
      onHoverIsland,
    }

    const hoveredIdRef = useRef<string | null>(null)
    const appliedMoodRef = useRef<WorldMood>(mood)

    // 扁平化每座池塘上的 3D 钓手列表（仅垂钓湾场景展示）
    const anglerBadges = useMemo(() => {
      if (!isFishingScene) return []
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
            note: a.note,
            isLegendary: a.phase === 'biting' && a.targetFishRarity === 'legendary',
          })
        }
      }
      return list
    }, [isFishingScene, ponds, pondStats])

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
        islands: curIslands,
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
      eng.anglerSystem.sync(anglerEntries, curIslands)
      eng.decorSystem.sync(decorEntries, curIslands)
      eng.decorSystem.setDecorateTarget(curDecorMode ? curActiveId : null, curSlotId)
    }

    useImperativeHandle(
      ref,
      () => ({
        flyToPond(pondId: string, closeUp = false) {
          const eng = engineRef.current
          if (!eng) return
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
        },
        flyToOverview() {
          const eng = engineRef.current
          if (!eng) return
          if (!latestRef.current.isFishingScene) {
            eng.camTargetGoal.set(0, 1.0, 0)
            eng.distanceGoal = 23.5
            eng.polarGoal = 43 * DEG2RAD
            eng.azimuthGoal = 0.4
            return
          }
          const center = computeArchipelagoCenter(latestRef.current.islands)
          if (center) eng.camTargetGoal.copy(center)
          else eng.camTargetGoal.set(0, 0.75, 0)
          const pondCount = latestRef.current.ponds.length
          eng.distanceGoal = pondCount <= 1 ? 42 : 60
          eng.polarGoal = HERO_POLAR
          eng.azimuthGoal = HERO_AZIMUTH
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
      const initMoodSpec = WORLD_MOODS[initMood]

      renderer.toneMapping = THREE.ACESFilmicToneMapping
      renderer.toneMappingExposure = initMoodSpec.exposure
      renderer.outputColorSpace = THREE.SRGBColorSpace
      renderer.shadowMap.enabled = true
      renderer.shadowMap.type = THREE.PCFSoftShadowMap
      // 封顶 1.5x DPR：Retina 屏削减 44% 像素填充率的同时保持 MSAA 锐利观感
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5))
      renderer.setSize(initW, initH, false)

      const scene = new THREE.Scene()
      scene.background = new THREE.Color(initMoodSpec.skyHorizon)
      const fog = new THREE.FogExp2(initMoodSpec.skyHorizon, initMoodSpec.fogDensity)
      scene.fog = fog

      const camera = new THREE.PerspectiveCamera(34, initW / initH, 0.5, 420)

      // 热带暖阳主光 + 1024 高性价比紧凑阴影贴图（4x 降低每帧阴影开销，树影依然清晰）
      const sunLight = new THREE.DirectionalLight(
        initMoodSpec.sunColor,
        initMoodSpec.sunIntensity,
      )
      sunLight.position.set(...initMoodSpec.sunDir)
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
        initMoodSpec.hemiSky,
        initMoodSpec.hemiGround,
        initMoodSpec.hemiIntensity,
      )
      scene.add(hemiLight)

      // PMREM 海天反射环境贴图 + 无缝渐变天空穹顶
      let envTexture: THREE.Texture | null = null
      try {
        envTexture = createSkyEnvironmentTexture(renderer, initMood)
        scene.environment = envTexture
      } catch {
        envTexture = null
      }
      const skyDome = createSkyDomeMesh(initMood)
      scene.add(skyDome.mesh)

      // 程序化 PBR 材质库 + 地形 + 大洋 + 快艇 + 生态
      const mats = createAtollMaterialLibrary()
      const sharedMatSet = new Set<THREE.Material>(mats.materials)
      const initIslands = latestRef.current.islands

      const terrain = buildAtollTerrain(initIslands, mats.sandNormalMap)
      scene.add(terrain.mesh)

      const ocean = createOceanSystem(initIslands, initMood)
      scene.add(ocean.mesh)

      const islandsRoot = new THREE.Group()
      islandsRoot.name = 'atoll-islands-root'
      scene.add(islandsRoot)

      const islandHandles: AnimatedIslandHandle[] = []
      for (const isl of initIslands) {
        const handle =
          isl.kind === 'landmark' || isl.kind === 'construction'
            ? buildTownDistrictIsland(isl, initIslands, mats)
            : buildIslandGroup(isl, initIslands, mats)
        islandsRoot.add(handle.group)
        islandHandles.push(handle)
      }

      const [boatX0, boatZ0] = findSafeBoatSpawn(initIslands)
      const boat = createBoatActor(mats, boatX0, boatZ0)
      scene.add(boat.group)

      const lagoonLife = createLagoonLifeSystem(initIslands, mats)
      scene.add(lagoonLife.group)

      const anglerSystem = createIslandAnglerSystem(mats)
      scene.add(anglerSystem.group)

      const decorSystem = createIslandDecorSystem(mats)
      scene.add(decorSystem.group)

      // 初始明信片构图：以群岛质心为焦点，首屏全景呈现三座灵池岛、珊瑚浅海与热带快艇
      const archipelagoCenter = computeArchipelagoCenter(initIslands)
      const startTarget = archipelagoCenter ?? new THREE.Vector3(0, 0.75, 0)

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
        anglerSystem,
        decorSystem,
        wakeTrail: [],
        wakeAccumDist: 0,
        lastBoatX: boatX0,
        lastBoatZ: boatZ0,
        camTarget: startTarget.clone(),
        camTargetGoal: startTarget.clone(),
        azimuth: HERO_AZIMUTH,
        azimuthGoal: HERO_AZIMUTH,
        polar: HERO_POLAR,
        polarGoal: HERO_POLAR,
        distance: HERO_DISTANCE,
        distanceGoal: HERO_DISTANCE,
        hasCenteredInitially: archipelagoCenter !== null,
      }
      engineRef.current = engine
      appliedMoodRef.current = initMood
      syncAnglersAndDecorNow()
      syncBobbersNow()

      // --- 键盘快艇控制（忽略输入框） ---
      const keysDown = new Set<string>()
      const onKeyDown = (e: KeyboardEvent) => {
        if (isEditableEventTarget(e.target)) return
        const k = e.key.toLowerCase()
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
          if (k.startsWith('arrow')) e.preventDefault()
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
          latestRef.current.onHoverIsland?.(nextId)
        }
        canvas.style.cursor = nextId ? 'pointer' : 'grab'
      }

      const onPointerUp = (e: PointerEvent) => {
        if (!dragState.active || e.pointerId !== dragState.pointerId) return
        const wasClick =
          dragState.movedDist <= 6 && dragState.mode === 'orbit' && e.button === 0
        dragState.active = false
        try {
          canvas.releasePointerCapture(e.pointerId)
        } catch {
          /* ignore */
        }

        if (wasClick) {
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

          // 3. 拾取岛屿或空沙洲（仅垂钓湾场景响应点击）
          const hit = pickIslandAtClient(e.clientX, e.clientY)
          if (hit && latestRef.current.isFishingScene) {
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
          latestRef.current.onHoverIsland?.(null)
        }
      }

      const onWheel = (e: WheelEvent) => {
        e.preventDefault()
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

      // --- 响应式画布尺寸 ---
      let viewportW = initW
      let viewportH = initH
      const handleResize = () => {
        const w = Math.max(container.clientWidth, 1)
        const h = Math.max(container.clientHeight, 1)
        if (w === viewportW && h === viewportH) return
        viewportW = w
        viewportH = h
        camera.aspect = w / h
        camera.updateProjectionMatrix()
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5))
        renderer.setSize(w, h, false)
      }
      const resizeObserver = new ResizeObserver(handleResize)
      resizeObserver.observe(container)

      // --- 60fps 主渲染与物理动画循环 ---
      const sunDirVec = new THREE.Vector3(...initMoodSpec.sunDir)
      const targetSunColor = new THREE.Color(initMoodSpec.sunColor)
      const targetHemiSky = new THREE.Color(initMoodSpec.hemiSky)
      const targetHemiGround = new THREE.Color(initMoodSpec.hemiGround)
      const targetFogColor = new THREE.Color(initMoodSpec.skyHorizon)
      const targetSunPos = new THREE.Vector3(...initMoodSpec.sunDir)
      const projVec = new THREE.Vector3()
      let lastReportedBoatSpeed = -1
      let rafId = 0
      let prevMs = performance.now()
      let elapsed = 0
      let destroyed = false

      const tick = (nowMs: number) => {
        if (destroyed) return
        if (document.hidden) {
          rafId = 0
          return
        }
        rafId = requestAnimationFrame(tick)

        const dt = clamp((nowMs - prevMs) * 0.001, 0.001, 0.05)
        prevMs = nowMs
        elapsed += dt

        const cur = latestRef.current
        const moodSpec = WORLD_MOODS[cur.mood]

        // 昼夜主题切换（光照、雾、天空穹顶、PMREM 反射）
        if (cur.mood !== appliedMoodRef.current) {
          appliedMoodRef.current = cur.mood
          skyDome.setMood(cur.mood)
          targetSunColor.set(moodSpec.sunColor)
          targetHemiSky.set(moodSpec.hemiSky)
          targetHemiGround.set(moodSpec.hemiGround)
          targetFogColor.set(moodSpec.skyHorizon)
          targetSunPos.set(...moodSpec.sunDir)
          try {
            const nextEnv = createSkyEnvironmentTexture(renderer, cur.mood)
            scene.environment = nextEnv
            if (engine.envTexture) engine.envTexture.dispose()
            engine.envTexture = nextEnv
          } catch {
            /* ignore */
          }
        }

        const moodBlend = 1 - Math.exp(-dt * 5.2)
        sunLight.color.lerp(targetSunColor, moodBlend)
        sunLight.intensity += (moodSpec.sunIntensity - sunLight.intensity) * moodBlend
        sunDirVec.lerp(targetSunPos, moodBlend)
        hemiLight.color.lerp(targetHemiSky, moodBlend)
        hemiLight.groundColor.lerp(targetHemiGround, moodBlend)
        hemiLight.intensity += (moodSpec.hemiIntensity - hemiLight.intensity) * moodBlend
        fog.color.lerp(targetFogColor, moodBlend)
        fog.density += (moodSpec.fogDensity - fog.density) * moodBlend
        if (scene.background instanceof THREE.Color) {
          scene.background.lerp(targetFogColor, moodBlend)
        }
        renderer.toneMappingExposure +=
          (moodSpec.exposure - renderer.toneMappingExposure) * moodBlend

        // 相机球面阻尼更新
        const camBlend = 1 - Math.exp(-dt * 8.5)
        engine.camTarget.lerp(engine.camTargetGoal, camBlend)
        engine.azimuth += (engine.azimuthGoal - engine.azimuth) * camBlend
        engine.polar += (engine.polarGoal - engine.polar) * camBlend
        engine.distance += (engine.distanceGoal - engine.distance) * camBlend

        const sinP = Math.sin(engine.polar)
        const cosP = Math.cos(engine.polar)
        camera.position.set(
          engine.camTarget.x + engine.distance * sinP * Math.sin(engine.azimuth),
          engine.camTarget.y + engine.distance * cosP,
          engine.camTarget.z + engine.distance * sinP * Math.cos(engine.azimuth),
        )
        camera.lookAt(engine.camTarget)

        // 天空穹顶跟随相机中心，确保平移至边界依然海天无缝
        skyDome.mesh.position.copy(camera.position)

        // 太阳阴影视锥跟随当前注视中心，确保任何岛屿树影都锐利细腻
        sunLight.target.position.set(engine.camTarget.x, 0, engine.camTarget.z)
        sunLight.position.set(
          engine.camTarget.x + sunDirVec.x,
          sunDirVec.y,
          engine.camTarget.z + sunDirVec.z,
        )

        // 仅在灵池垂钓湾场景显示并驱动 3D 快艇、钓手与海岛装扮
        const inFishing = cur.isFishingScene
        boat.group.visible = inFishing
        engine.anglerSystem.group.visible = inFishing
        engine.decorSystem.group.visible = inFishing

        if (inFishing) {
          // 读取键盘输入并驱动 3D 快艇
          const forward =
            (keysDown.has('w') || keysDown.has('arrowup') ? 1 : 0) -
            (keysDown.has('s') || keysDown.has('arrowdown') ? 1 : 0)
          const turn =
            (keysDown.has('d') || keysDown.has('arrowright') ? 1 : 0) -
            (keysDown.has('a') || keysDown.has('arrowleft') ? 1 : 0)

          boat.update(elapsed, dt, { forward, turn }, cur.islands)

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
        } else {
          if (engine.wakeTrail.length > 0) engine.wakeTrail.length = 0
          if (lastReportedBoatSpeed !== 0) {
            lastReportedBoatSpeed = 0
            cur.onBoatSpeedChange?.(0)
          }
        }

        // 更新大洋着色器、所有岛屿与生态
        ocean.update({
          time: elapsed,
          mood: cur.mood,
          sunDir: sunDirVec,
          boatX: inFishing ? boat.x : 999,
          boatZ: inFishing ? boat.z : 999,
          boatHeading: boat.heading,
          boatSpeed: inFishing ? Math.abs(boat.speed) : 0,
          wakeTrail: engine.wakeTrail,
        })

        for (const h of engine.islandHandles) {
          const list = h.kind === 'pond' ? cur.hookedByPond.get(h.id) : undefined
          const hasLegendary = Boolean(
            list && list.some((f) => f.rarity === 'legendary'),
          )
          const st = h.kind === 'pond' ? cur.pondStats[h.id] : undefined
          const isSelectedIsland = h.kind === 'pond' ? h.id === cur.activePondId : true
          h.update(elapsed, dt, {
            selected: isSelectedIsland,
            hovered: h.id === hoveredIdRef.current,
            lanternIntensity: moodSpec.lanternIntensity,
            hookedCount: list?.length ?? 0,
            hasLegendary,
            islandLevel: st?.islandLevel ?? 1,
          })
        }

        if (inFishing) {
          engine.anglerSystem.update(
            elapsed,
            dt,
            (sx, sz, gold) => {
              engine.lagoonLife.spawnSplash(sx, sz, gold ? 1.45 : 1.05, Boolean(gold))
            },
            camera.position,
          )
          engine.decorSystem.update(elapsed, dt, moodSpec.lanternIntensity)
        }
        engine.lagoonLife.update(elapsed, dt)

        renderer.render(scene, camera)

        // 将每座岛屿的 labelAnchor 投影至 2D 屏幕坐标 + 轻量防重叠排斥（零 React 重渲染）
        const projected: ProjectedPin[] = []
        for (const h of engine.islandHandles) {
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
          if (!inSafeHudBounds) {
            el.style.opacity = '0'
            el.style.pointerEvents = 'none'
            continue
          }
          el.style.transform = `translate3d(${Math.round(pin.x)}px, ${Math.round(pin.y)}px, 0) translate(-50%, -100%)`
          el.style.opacity = '1'
          el.style.pointerEvents = 'auto'
        }

        // 投影 3D 活体钓手头顶「名字 + 实时动作」标签 + 防重叠排斥
        if (inFishing) {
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
              !isDecoratingNow &&
              (isImportantPhase || anchor.pondId === activeIdNow || engine.distance < 68)
            if (!shouldShow) {
              el.style.opacity = '0'
              el.style.pointerEvents = 'none'
              continue
            }
            projVec.copy(anchor.worldHeadPos).project(camera)
            const inFront = projVec.z >= -1 && projVec.z <= 1
            const ax = (projVec.x * 0.5 + 0.5) * viewportW
            const ay = (-projVec.y * 0.5 + 0.5) * viewportH
            if (!inFront || ax < 24 || ax > viewportW - 24 || ay < 76 || ay > viewportH - 52) {
              el.style.opacity = '0'
              el.style.pointerEvents = 'none'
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
            item.el.style.transform = `translate3d(${Math.round(item.x)}px, ${Math.round(item.y)}px, 0) translate(-50%, -100%)`
            item.el.style.opacity = '1'
            item.el.style.pointerEvents = 'auto'
          }
        }
      }

      const onVisibilityChange = () => {
        if (!document.hidden && !destroyed && rafId === 0) {
          prevMs = performance.now()
          rafId = requestAnimationFrame(tick)
        }
      }
      document.addEventListener('visibilitychange', onVisibilityChange)

      rafId = requestAnimationFrame(tick)

      return () => {
        destroyed = true
        cancelAnimationFrame(rafId)
        document.removeEventListener('visibilitychange', onVisibilityChange)
        resizeObserver.disconnect()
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
        engine.anglerSystem.dispose()
        engine.decorSystem.dispose()
        disposeIslandGroup(boat.group, engine.sharedMatSet)
        terrain.dispose()
        ocean.dispose()
        skyDome.dispose()
        if (engine.envTexture) engine.envTexture.dispose()
        mats.dispose()
        renderer.dispose()
        engineRef.current = null
      }
    }, [])

    // 2. 池塘/岛屿空间布局变化时原地更新地形、大洋与 3D 岛屿（零 WebGL 重建）
    useEffect(() => {
      const eng = engineRef.current
      if (!eng) return

      eng.terrain.updateIslands(islands)
      eng.ocean.setIslands(islands)

      for (const old of eng.islandHandles) {
        eng.islandsRoot.remove(old.group)
        disposeIslandGroup(old.group, eng.sharedMatSet)
      }
      eng.islandHandles = []
      for (const isl of islands) {
        const handle =
          isl.kind === 'landmark' || isl.kind === 'construction'
            ? buildTownDistrictIsland(isl, islands, eng.mats)
            : buildIslandGroup(isl, islands, eng.mats)
        eng.islandsRoot.add(handle.group)
        eng.islandHandles.push(handle)
      }

      // 更新浅海鱼群栖息地
      eng.scene.remove(eng.lagoonLife.group)
      eng.lagoonLife.dispose()
      eng.lagoonLife = createLagoonLifeSystem(islands, eng.mats)
      eng.scene.add(eng.lagoonLife.group)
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
    }, [layoutSignature])

    // 2.5 场景切换（灵池垂钓湾 <-> 独立施工现场）时自动切入最佳专属镜头
    const prevSceneKeyRef = useRef(sceneKey)
    useEffect(() => {
      if (prevSceneKeyRef.current === sceneKey) return
      prevSceneKeyRef.current = sceneKey
      const eng = engineRef.current
      if (!eng) return
      if (activeScene.kind === 'construction') {
        eng.camTarget.set(0, 1.0, 0)
        eng.camTargetGoal.set(0, 1.0, 0)
        eng.distance = 25.5
        eng.distanceGoal = 22.8
        eng.polar = 45 * DEG2RAD
        eng.polarGoal = 42 * DEG2RAD
        eng.azimuth = 0.25
        eng.azimuthGoal = 0.42
      } else {
        const center = computeArchipelagoCenter(islands) ?? new THREE.Vector3(0, 0.75, 0)
        eng.camTarget.copy(center)
        eng.camTargetGoal.copy(center)
        const targetDist = ponds.length <= 1 ? 38 : 54
        eng.distance = targetDist + 6
        eng.distanceGoal = targetDist
        eng.polar = HERO_POLAR
        eng.polarGoal = HERO_POLAR
        eng.azimuth = HERO_AZIMUTH
        eng.azimuthGoal = HERO_AZIMUTH
      }
    }, [sceneKey, activeScene.kind, islands, ponds.length])

    // 3. 钓手编队、实时阶段、海岛装扮与归属浮标统一按顺序增量同步（先同步钓手锚点再同步浮标）
    useEffect(() => {
      syncAnglersAndDecorNow()
      syncBobbersNow()
    }, [ponds, pondStats, hookedByPond, activePondId, decorateMode, selectedDecorSlotId, layoutSignature])

    return (
      <div ref={containerRef} className="ap3-world-wrap">
        <canvas ref={canvasRef} className="ap3-canvas" />

        {webglError && (
          <div className="ap3-center-banner">{webglError}</div>
        )}

        {/* 悬浮岛屿胶囊与极简 '+' 空沙洲按钮层（坐标由 rAF 直接更新 transform，零重渲染） */}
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
                  onClick={() => onClickBuildPlot({ gx: isl.gx, gz: isl.gz })}
                  title="在此空白沙洲开凿新池塘"
                >
                  <span className="ap3-slot-plus">＋</span>
                  <span className="ap3-slot-label">开凿新池塘</span>
                </button>
              )
            }

            if (isl.kind === 'landmark' || isl.kind === 'construction') {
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
                  <span>{dist.emoji}</span>
                  <span className="ap3-pin-name">{dist.name}</span>
                  <span className="ap3-pin-wip">🚧 装修中 {dist.progress}%</span>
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
                onClick={() => onSelectPond(pond.id)}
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
                title={`${b.name} · ${phaseLabel}${b.note ? `（${b.note}）` : ''} — 点击查看 Agent 会话`}
              >
                <span className="ap3-angler-badge-dot" style={{ background: b.color }} />
                <span className="ap3-angler-badge-name">{b.name}</span>
                <span className="ap3-angler-badge-act">
                  {phaseIcon} {phaseLabel}
                  {b.hookedCount > 0 ? `(${b.hookedCount})` : ''}
                </span>
              </button>
            )
          })}
        </div>
      </div>
    )
  },
)
