/**
 * 灵池垂钓 · 全实时 Three.js 3D 热带珊瑚环礁工作台
 * - 全实时 3D 连续平滑地形 + 水深透明大洋着色器（浅海绿松石、日光焦散、双层海岸泡沫、16 点船尾 V 形浪花尾迹）
 * - 程序化 PBR 纹理岛屿建筑（渔港小屋、风车工坊、热带船坞、曲干椰林与水下珊瑚花园）+ 可 WASD 驾驶快艇
 * - Web Audio 程序化海洋声景与垂钓交互音效 + Nowsome 风极简深松绿胶囊 HUD + 完整 BIU 收菜抽屉
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  FISH_STATE_LABEL,
  formatDecorUnlockHint,
  formatTokenCoins,
  getMaxAnglersForPond,
  ISLAND_DECOR_CATALOG,
  ISLAND_DECOR_SLOT_IDS,
  isDecorItemUnlocked,
  RARITY_META,
  RELEASE_REASON_TAGS,
  SOURCE_KIND_META,
  type AnglerLivePhase,
  type FishRarity,
  type FishRecordView,
  type IslandDecorCategory,
  type PondConfig,
  type PondMapPos,
  type PondStatePayload,
  type PondTemplateKey,
} from '../shared/types.ts'
import {
  actOnFishApi,
  addBaitApi,
  applyStarterPresetApi,
  batchActOnFishApi,
  castLineApi,
  clearHookedFishApi,
  deletePondApi,
  fetchPondState,
  managePondAnglerApi,
  openAgentSession,
  revealRecordInWorkbench,
  stopFishingApi,
  updatePondDecorationApi,
  upsertPondApi,
} from './api.ts'
import {
  BIU_TOWN_DISTRICTS,
  FISHING_COVE_MAP_META,
  isFisheryUnlocked,
  resolvePondFisheryKey,
  WORLD_MOODS,
  type FisheryKey,
  type IslandScene,
  type TownDistrictSpec,
  type WorldMood,
} from './atoll-layout.ts'
import { Atoll3DView, type Atoll3DViewHandle } from './atoll3d-view.tsx'
import {
  IslandMiniMapWidget,
  IslandWorldMapModal,
  type IslandMapStats,
} from './island-minimap.tsx'
import { AgentMascotAvatar } from './mascot-avatar.tsx'
import { DeepDiveModal } from './modals/DeepDiveModal.tsx'
import { PondModal } from './modals/PondModal.tsx'
import {
  createPondAudioEngine,
  readStoredAmbientMuted,
  readStoredAudioMuted,
  type PondAudioEngine,
} from './pond-audio.ts'
import type { AnglerPickInfo } from './world-anglers.ts'

const MOOD_ORDER: readonly WorldMood[] = ['atoll', 'sunset', 'night']

const ANGLER_PHASE_META: Record<AnglerLivePhase, { icon: string; label: string; cls: string }> = {
  idle: { icon: '💤', label: '待命', cls: 'is-idle' },
  needs_setup: { icon: '❓', label: '待立题', cls: 'is-warn' },
  casting: { icon: '🎣', label: '抛竿中', cls: 'is-active' },
  searching: { icon: '🔍', label: '检索中', cls: 'is-active' },
  biting: { icon: '❗', label: '溜鱼中', cls: 'is-biting' },
  resting: { icon: '☕', label: '满标歇息', cls: 'is-rest' },
}

type FishTab = 'hooked' | 'kept' | 'released'
type ToastTone = 'info' | 'error'
interface ToastState {
  message: string
  tone: ToastTone
}
interface VoyageToastState {
  destinationName: string
  emoji: string
  flag: string
  region: string
  coordinates: string
  shortCoord: string
  boatLabel: string
  climateLabel: string
  accentColor: string
  isOpen: boolean
}
type FisheryAwareAudioEngine = PondAudioEngine & {
  setFishery?: (key: FisheryKey) => void
}
const MOOD_STORAGE_KEY = 'biu.agent-pond.worldMood'

function extractLatitudeStamp(coordinates: string): string {
  const first = coordinates.split(',')[0]?.trim()
  return first || coordinates
}

function readSavedMood(): WorldMood {
  try {
    const v = window.localStorage.getItem(MOOD_STORAGE_KEY)
    if (v === 'atoll' || v === 'sunset' || v === 'night') return v
  } catch {
    /* ignore */
  }
  return 'atoll'
}

function sortFishByValue(list: FishRecordView[]): FishRecordView[] {
  return [...list].sort(
    (a, b) =>
      RARITY_META[b.rarity].rank - RARITY_META[a.rarity].rank ||
      b.weight - a.weight ||
      b.updatedAt - a.updatedAt,
  )
}

export function AgentPondPanel() {
  const [state, setState] = useState<PondStatePayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<ToastState | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const [mood, setMood] = useState<WorldMood>(readSavedMood)
  const [activePondId, setActivePondId] = useState<string | null>('pond-req')
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false)
  const [fishTab, setFishTab] = useState<FishTab>('hooked')
  const [selectedFishPath, setSelectedFishPath] = useState<string | null>(null)
  const [releasingPath, setReleasingPath] = useState<string | null>(null)
  const [anglerFilterId, setAnglerFilterId] = useState<string | null>(null)
  const [rarityFilter, setRarityFilter] = useState<FishRarity | 'all'>('all')
  const [batchSelectedPaths, setBatchSelectedPaths] = useState<Set<string>>(() => new Set())
  const [batchReleasing, setBatchReleasing] = useState(false)
  const [confirmKey, setConfirmKey] = useState<string | null>(null)

  const [pondModal, setPondModal] = useState<{
    mode: 'create' | 'edit'
    mapPos?: PondMapPos | null
    cloneSourceId?: string | null
    fisheryKey?: FisheryKey
  } | null>(null)
  const [actionModal, setActionModal] = useState<{ mode: 'dig_deeper' | 'feed_to_pond'; fish: FishRecordView } | null>(null)

  const [quickProject, setQuickProject] = useState('')
  const [quickProjectPath, setQuickProjectPath] = useState('')
  const [quickTopic, setQuickTopic] = useState('')
  const [quickUsers, setQuickUsers] = useState('')
  const [syncToAllPonds, setSyncToAllPonds] = useState(true)

  const [seedInput, setSeedInput] = useState('')
  const [seedName, setSeedName] = useState('')
  const [audioMuted, setAudioMuted] = useState<boolean>(readStoredAudioMuted)
  const [ambientMuted, setAmbientMuted] = useState<boolean>(readStoredAmbientMuted)

  const [decorateMode, setDecorateMode] = useState(false)
  const [boatCamMode, setBoatCamMode] = useState(false)
  const [diveMode, setDiveMode] = useState(false)
  const [diveDepth, setDiveDepth] = useState(0)
  const [selectedDecorSlotId, setSelectedDecorSlotId] = useState<string>('slot-0')
  const [decorCat, setDecorCat] = useState<IslandDecorCategory>('leisure')
  const [activeScene, setActiveScene] = useState<IslandScene>({ kind: 'fishing' })
  const [scenicGuideOpen, setScenicGuideOpen] = useState(false)
  const [worldMapOpen, setWorldMapOpen] = useState(false)
  const [voyageToast, setVoyageToast] = useState<VoyageToastState | null>(null)
  const [cheerCounts, setCheerCounts] = useState<Record<string, number>>({})
  const travelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const runWithConfirm = useCallback((key: string, fn: () => void | Promise<void>) => {
    if (confirmKey === key) {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current)
      setConfirmKey(null)
      void fn()
      return
    }
    audioRef.current?.play('ui_click')
    setConfirmKey(key)
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current)
    confirmTimerRef.current = setTimeout(() => {
      setConfirmKey((prev) => (prev === key ? null : prev))
    }, 3000)
  }, [confirmKey])

  const rootRef = useRef<HTMLDivElement | null>(null)
  const worldRef = useRef<Atoll3DViewHandle | null>(null)
  const audioRef = useRef<PondAudioEngine | null>(null)
  const prevHookedCountsRef = useRef<Map<string, number> | null>(null)
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map())

  // 初始化 Web Audio 声景与交互音效引擎，并在插件根容器首次用户交互时解锁
  useEffect(() => {
    const engine = createPondAudioEngine()
    audioRef.current = engine
    setAudioMuted(engine.isMuted())
    setAmbientMuted(engine.isAmbientMuted())
    engine.setMood(mood)

    const rootEl = rootRef.current
    const unlockOnce = () => {
      engine.unlock()
    }
    rootEl?.addEventListener('pointerdown', unlockOnce, { passive: true })
    rootEl?.addEventListener('keydown', unlockOnce, { passive: true })

    return () => {
      rootEl?.removeEventListener('pointerdown', unlockOnce)
      rootEl?.removeEventListener('keydown', unlockOnce)
      engine.dispose()
      audioRef.current = null
    }
  }, [])

  // 昼夜主题切换时平滑过渡海洋声景
  useEffect(() => {
    audioRef.current?.setMood(mood)
  }, [mood])

  const showToast = useCallback((msg: string, tone: ToastTone = 'info') => {
    setToast({ message: msg, tone })
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => {
      setToast((prev) => (prev?.message === msg ? null : prev))
    }, 3400)
  }, [])

  const flyToPond = useCallback((pondId: string) => {
    worldRef.current?.flyToPond(pondId)
  }, [])

  const flyToOverview = useCallback(() => {
    audioRef.current?.play('ui_click')
    setDecorateMode(false)
    setBoatCamMode(false)
    setDiveMode(false)
    setDiveDepth(0)
    audioRef.current?.setUnderwater(false)
    worldRef.current?.flyToOverview()
  }, [])

  const handleBoatCamModeChange = useCallback((active: boolean) => {
    setBoatCamMode(active)
    if (active) {
      setDrawerOpen(false)
      setDecorateMode(false)
      setDiveMode(false)
      setDiveDepth(0)
      audioRef.current?.setUnderwater(false)
    }
  }, [])

  const handleToggleBoatCam = useCallback(() => {
    audioRef.current?.play('ui_click')
    setBoatCamMode((prev) => {
      const next = !prev
      if (next) {
        setDrawerOpen(false)
        setScenicGuideOpen(false)
        setDecorateMode(false)
        setDiveMode(false)
        setDiveDepth(0)
        audioRef.current?.setUnderwater(false)
      }
      worldRef.current?.setBoatCamMode?.(next)
      return next
    })
  }, [])

  const handleDiveModeChange = useCallback((active: boolean) => {
    setDiveMode(active)
    if (active) {
      setBoatCamMode(false)
      setDrawerOpen(false)
      setScenicGuideOpen(false)
      setDecorateMode(false)
    } else {
      setDiveDepth(0)
      audioRef.current?.setUnderwater(false)
    }
  }, [])

  const handleToggleDiveMode = useCallback(() => {
    audioRef.current?.play('ui_click')
    setDiveMode((prev) => {
      const next = !prev
      if (next) {
        setBoatCamMode(false)
        setDrawerOpen(false)
        setScenicGuideOpen(false)
        setDecorateMode(false)
      } else {
        setDiveDepth(0)
        audioRef.current?.setUnderwater(false)
      }
      worldRef.current?.setDiveMode?.(next)
      return next
    })
  }, [])

  const handleDiveDepthChange = useCallback((depthMeters: number) => {
    setDiveDepth(depthMeters)
  }, [])

  const handleDiveEvent = useCallback((kind: 'dive_in' | 'surface_up') => {
    audioRef.current?.play(kind)
    audioRef.current?.setUnderwater(kind === 'dive_in')
  }, [])

  const activeConstructionDistrict = useMemo<TownDistrictSpec | null>(() => {
    if (activeScene.kind !== 'construction') return null
    return (
      BIU_TOWN_DISTRICTS.find((d) => d.id === activeScene.districtId) ??
      BIU_TOWN_DISTRICTS[0] ??
      null
    )
  }, [activeScene])

  const activeFisheryKey = useMemo<FisheryKey>(() => {
    if (activeScene.kind === 'fishing') return 'xisha'
    return activeConstructionDistrict?.key ?? 'xisha'
  }, [activeScene.kind, activeConstructionDistrict])

  const activeFisheryShortName = useMemo<string>(() => {
    if (activeScene.kind === 'fishing') return FISHING_COVE_MAP_META.shortName
    return activeConstructionDistrict?.shortName ?? FISHING_COVE_MAP_META.shortName
  }, [activeScene.kind, activeConstructionDistrict])

  // 切换钓场时同步地域化程序声景
  useEffect(() => {
    const engine = audioRef.current as FisheryAwareAudioEngine | null
    engine?.setFishery?.(activeFisheryKey)
  }, [activeFisheryKey])

  const handleTravelToScene = useCallback(
    (nextScene: IslandScene) => {
      audioRef.current?.play('ui_click')
      if (nextScene.kind === 'construction') {
        const targetDist = BIU_TOWN_DISTRICTS.find((x) => x.id === nextScene.districtId)
        if (!targetDist || !isFisheryUnlocked(targetDist.key)) {
          showToast(`🔒 「${targetDist?.shortName ?? '该钓场'}」暂未解锁，当前仅开放海南 · 西沙玻璃海`)
          return
        }
      }
      setWorldMapOpen(false)
      const isSame =
        activeScene.kind === nextScene.kind &&
        (nextScene.kind === 'fishing' ||
          (activeScene.kind === 'construction' &&
            activeScene.districtId === nextScene.districtId))
      if (isSame) return

      setDecorateMode(false)
      setBoatCamMode(false)
      setDiveMode(false)
      setDiveDepth(0)
      audioRef.current?.setUnderwater(false)
      setDrawerOpen(false)
      setScenicGuideOpen(false)
      const nextToast: VoyageToastState =
        nextScene.kind === 'fishing'
          ? {
              destinationName: FISHING_COVE_MAP_META.name,
              emoji: FISHING_COVE_MAP_META.emoji,
              flag: FISHING_COVE_MAP_META.flag,
              region: FISHING_COVE_MAP_META.region,
              coordinates: FISHING_COVE_MAP_META.coordinates,
              shortCoord: extractLatitudeStamp(FISHING_COVE_MAP_META.coordinates),
              boatLabel: FISHING_COVE_MAP_META.boatLabel,
              climateLabel: FISHING_COVE_MAP_META.climateLabel,
              accentColor: FISHING_COVE_MAP_META.accentColor,
              isOpen: true,
            }
          : (() => {
              const d = BIU_TOWN_DISTRICTS.find((x) => x.id === nextScene.districtId)
              if (!d) {
                return {
                  destinationName: '中国传奇钓场',
                  emoji: '🧭',
                  flag: '🇨🇳',
                  region: '🇨🇳 中国',
                  coordinates: '30.0°N, 114.0°E',
                  shortCoord: '30.0°N',
                  boatLabel: '⛵ 探险轻舟',
                  climateLabel: '晴空水域',
                  accentColor: '#38bdf8',
                  isOpen: true,
                }
              }
              return {
                destinationName: d.name,
                emoji: d.emoji,
                flag: d.flag,
                region: d.region,
                coordinates: d.coordinates,
                shortCoord: extractLatitudeStamp(d.coordinates),
                boatLabel: d.boatLabel,
                climateLabel: d.climateLabel,
                accentColor: d.accentColor,
                isOpen: true,
              }
            })()
      setVoyageToast(nextToast)
      setActiveScene(nextScene)
      const nextFisheryKey: FisheryKey =
        nextScene.kind === 'fishing'
          ? 'xisha'
          : (BIU_TOWN_DISTRICTS.find((x) => x.id === nextScene.districtId)?.key ?? 'xisha')
      const nextFirstPond =
        (state?.config.ponds ?? []).find((p) => resolvePondFisheryKey(p) === nextFisheryKey) ?? null
      setActivePondId(nextFirstPond?.id ?? null)
      if (travelTimerRef.current) clearTimeout(travelTimerRef.current)
      travelTimerRef.current = setTimeout(() => {
        setVoyageToast(null)
      }, 2400)
    },
    [activeScene, showToast, state?.config.ponds],
  )

  useEffect(() => {
    return () => {
      if (travelTimerRef.current) clearTimeout(travelTimerRef.current)
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    }
  }, [])

  const handleCheerDistrict = (dist: TownDistrictSpec) => {
    audioRef.current?.play('decor_place')
    worldRef.current?.triggerSplash(dist.id, false)
    setCheerCounts((prev) => ({ ...prev, [dist.id]: (prev[dist.id] ?? 0) + 1 }))
    showToast(`✨ 已为「${dist.name}」点赞打卡！${dist.mascotOutfit}邀你开竿丰收～`)
  }

  const handleTurnDistrictIntoBait = async (dist: TownDistrictSpec) => {
    const distPonds = ponds.filter((p) => resolvePondFisheryKey(p) === dist.key)
    const reqPond =
      distPonds.find((p) => p.templateKey === 'requirement') ??
      distPonds[0] ??
      ponds.find((p) => p.templateKey === 'requirement') ??
      ponds[0]
    if (!reqPond) return
    setBusyKey(`dist-bait:${dist.id}`)
    try {
      const res = await addBaitApi({
        pondId: reqPond.id,
        name: `催更蓝图：${dist.name}`,
        kind: 'seed_idea',
        prompt: dist.seedPrompt,
        equipNow: true,
      })
      setState(res.state)
      audioRef.current?.play('keep')
      setBoatCamMode(false)
      const targetFishery = resolvePondFisheryKey(reqPond)
      if (targetFishery === 'xisha' || !isFisheryUnlocked(targetFishery)) {
        setActiveScene({ kind: 'fishing' })
      } else {
        const targetDist = BIU_TOWN_DISTRICTS.find((d) => d.key === targetFishery)
        if (targetDist) setActiveScene({ kind: 'construction', districtId: targetDist.id })
      }
      setActivePondId(reqPond.id)
      setDrawerOpen(true)
      setTimeout(() => {
        worldRef.current?.flyToPond(reqPond.id)
        worldRef.current?.triggerSplash(reqPond.id, true)
      }, 120)
      showToast(`🎣 已将「${dist.name}」筹备蓝图做成灵感鱼饵挂入「${reqPond.name}」！`)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const syncHookedCountsAndNotifyBite = useCallback((next: PondStatePayload, notifyBite: boolean) => {
    const nextCounts = new Map<string, number>()
    const legendaryPonds = new Set<string>()
    for (const f of next.fish) {
      if (f.state !== 'hooked' && f.state !== 'diving') continue
      nextCounts.set(f.pondId, (nextCounts.get(f.pondId) ?? 0) + 1)
      if (f.rarity === 'legendary') legendaryPonds.add(f.pondId)
    }

    const prevCounts = prevHookedCountsRef.current
    if (notifyBite && prevCounts) {
      let playedBite = false
      for (const [pondId, count] of nextCounts) {
        const before = prevCounts.get(pondId) ?? 0
        if (count > before) {
          if (!playedBite) {
            audioRef.current?.play('bite')
            playedBite = true
          }
          worldRef.current?.triggerSplash(pondId, legendaryPonds.has(pondId))
        }
      }
    }
    prevHookedCountsRef.current = nextCounts
  }, [])

  const refresh = useCallback(
    async (bootstrap = false) => {
      try {
        const next = await fetchPondState(bootstrap)
        syncHookedCountsAndNotifyBite(next, !bootstrap)
        setState(next)
        setError(null)
        setActivePondId((prev) => {
          if (prev && next.config.ponds.some((p) => p.id === prev)) return prev
          return prev
        })
      } catch (err) {
        setError(String(err))
      } finally {
        setLoading(false)
      }
    },
    [syncHookedCountsAndNotifyBite],
  )

  useEffect(() => {
    void refresh(true)
    const timer = setInterval(() => {
      void refresh(false)
    }, 12_000)
    return () => clearInterval(timer)
  }, [refresh])

  const ponds = state?.config.ponds ?? []
  const scenePonds = useMemo(
    () => ponds.filter((p) => resolvePondFisheryKey(p) === activeFisheryKey),
    [ponds, activeFisheryKey],
  )
  const activePond = useMemo(
    () =>
      activePondId
        ? scenePonds.find((p) => p.id === activePondId) ?? scenePonds[0] ?? null
        : scenePonds[0] ?? null,
    [scenePonds, activePondId],
  )
  const activeStats = activePond ? state?.pondStats[activePond.id] : undefined

  // 切换钓场或当前钓场池塘列表变更时，自动将 activePondId 对齐到该钓场第 1 个池塘（0 池塘时为 null）
  useEffect(() => {
    setActivePondId((prev) => {
      if (prev && scenePonds.some((p) => p.id === prev)) return prev
      return scenePonds[0]?.id ?? null
    })
  }, [activeFisheryKey, scenePonds])

  useEffect(() => {
    setAnglerFilterId(null)
    setRarityFilter('all')
    setBatchSelectedPaths(new Set())
    setBatchReleasing(false)
    setConfirmKey(null)
    if (!activePond) return
    setQuickProject(activePond.subject.projectName)
    setQuickProjectPath(activePond.subject.projectPath)
    setQuickTopic(activePond.subject.topic)
    setQuickUsers(activePond.subject.targetUsers)
  }, [activePond?.id, activePond?.subject.projectName, activePond?.subject.topic])

  useEffect(() => {
    setBatchSelectedPaths(new Set())
    setBatchReleasing(false)
  }, [fishTab])

  const pondFish = useMemo(() => {
    if (!state || !activePond) return []
    return state.fish.filter((f) => f.pondId === activePond.id)
  }, [state, activePond])

  const hookedFish = useMemo(
    () => sortFishByValue(pondFish.filter((f) => f.state === 'hooked' || f.state === 'diving')),
    [pondFish],
  )
  const keptFish = useMemo(
    () => sortFishByValue(pondFish.filter((f) => f.state === 'kept')),
    [pondFish],
  )
  const releasedFish = useMemo(
    () => pondFish.filter((f) => f.state === 'released'),
    [pondFish],
  )
  const rawActiveList = fishTab === 'hooked' ? hookedFish : fishTab === 'kept' ? keptFish : releasedFish
  const activeAnglers = activeStats?.anglers ?? []
  const activeFilterAngler = useMemo(
    () => (anglerFilterId ? activeAnglers.find((a) => a.id === anglerFilterId) ?? null : null),
    [anglerFilterId, activeAnglers],
  )
  const anglerFilteredList = useMemo(() => {
    if (!activeFilterAngler) return rawActiveList
    return rawActiveList.filter(
      (f) =>
        f.anglerId === activeFilterAngler.id ||
        (Boolean(activeFilterAngler.agentId) && f.agentId === activeFilterAngler.agentId),
    )
  }, [rawActiveList, activeFilterAngler])
  const rarityCounts = useMemo(() => {
    const counts: Record<FishRarity, number> = { legendary: 0, epic: 0, rare: 0, common: 0 }
    for (const f of anglerFilteredList) counts[f.rarity] += 1
    return counts
  }, [anglerFilteredList])
  const activeList = useMemo(() => {
    if (rarityFilter === 'all') return anglerFilteredList
    return anglerFilteredList.filter((f) => f.rarity === rarityFilter)
  }, [anglerFilteredList, rarityFilter])
  const pondBaits = useMemo(() => {
    if (!state || !activePond) return []
    return state.config.baits.filter((b) => !b.pondId || b.pondId === activePond.id)
  }, [state, activePond])

  const handleSelectPond = useCallback(
    (pondId: string) => {
      audioRef.current?.play('ui_click')
      setBoatCamMode(false)
      setActivePondId(pondId)
      setDrawerOpen(true)
      flyToPond(pondId)
    },
    [flyToPond],
  )

  const handleBoatSpeedChange = useCallback((speed01: number) => {
    audioRef.current?.setBoatSpeed(speed01)
  }, [])

  const handleHoverIsland = useCallback((islandId: string | null) => {
    if (islandId) audioRef.current?.play('hover')
  }, [])

  const handleToggleMute = useCallback(() => {
    const engine = audioRef.current
    if (!engine) return
    engine.unlock()
    const nextMuted = engine.toggleMute()
    setAudioMuted(nextMuted)
    if (!nextMuted) engine.play('ui_click')
  }, [])

  const handleToggleAmbient = useCallback(() => {
    const engine = audioRef.current
    if (!engine) return
    engine.unlock()
    const nextAmbientMuted = engine.toggleAmbientMute()
    setAmbientMuted(nextAmbientMuted)
    if (!nextAmbientMuted && !engine.isMuted()) engine.play('ui_click')
  }, [])

  const handleSaveQuickTopic = async (andCast: boolean) => {
    if (!activePond) return
    if (!quickProject.trim() && !quickTopic.trim()) {
      showToast('请至少填写「目标项目名」或「聚焦主题」')
      return
    }
    setBusyKey('quick-topic')
    try {
      const subject = {
        projectName: quickProject.trim(),
        projectPath: quickProjectPath.trim(),
        topic: quickTopic.trim(),
        targetUsers: quickUsers.trim(),
      }
      const saved = await upsertPondApi({ ...activePond, subject })
      let latestState = saved.state
      if (syncToAllPonds) {
        for (const p of latestState.config.ponds) {
          if (p.id === activePond.id || p.subject.projectName) continue
          const subRes = await upsertPondApi({
            ...p,
            subject: {
              ...p.subject,
              projectName: subject.projectName,
              projectPath: subject.projectPath,
              targetUsers: p.subject.targetUsers || subject.targetUsers,
            },
          })
          latestState = subRes.state
        }
      }
      setState(latestState)
      syncHookedCountsAndNotifyBite(latestState, false)
      if (andCast) {
        audioRef.current?.play('cast')
        worldRef.current?.triggerSplash(activePond.id, false)
        const castRes = await castLineApi({ pondId: activePond.id, manual: true })
        setState(castRes.state)
        syncHookedCountsAndNotifyBite(castRes.state, false)
        showToast(castRes.message)
      } else {
        audioRef.current?.play('ui_click')
        showToast(`已立题：${subject.projectName || subject.topic}`)
      }
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleCast = async (customPrompt?: string, baitId?: string | null) => {
    if (!activePond || busyKey === 'cast') return
    setBusyKey('cast')
    try {
      const res = await castLineApi({ pondId: activePond.id, baitId, customPrompt, manual: true })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      if (res.ok) {
        audioRef.current?.play('cast')
        worldRef.current?.triggerSplash(activePond.id, false)
      } else {
        audioRef.current?.play('ui_click')
      }
      showToast(res.message)
      if (res.needsSetup) setDrawerOpen(true)
    } catch (err) {
      showToast(`抛竿失败：${String(err)}`, 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleStopFishing = async (anglerId?: string) => {
    if (!activePond) return
    const key = anglerId ? `stop:${anglerId}` : 'cast'
    if (busyKey === key) return
    setBusyKey(key)
    audioRef.current?.play('ui_click')
    try {
      const res = await stopFishingApi(activePond.id, anglerId)
      setState(res.state)
      showToast(res.message)
    } catch (err) {
      showToast(`停竿失败：${String(err)}`, 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleCycleMood = useCallback(() => {
    audioRef.current?.play('ui_click')
    setMood((prev) => {
      const next = MOOD_ORDER[(MOOD_ORDER.indexOf(prev) + 1) % MOOD_ORDER.length]
      try {
        window.localStorage.setItem(MOOD_STORAGE_KEY, next)
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  const handleClearHooked = async () => {
    if (!activePond) return
    setBusyKey('clear-hooked')
    audioRef.current?.play('ui_click')
    try {
      const res = await clearHookedFishApi(activePond.id)
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      setSelectedFishPath(null)
      showToast(`已清空本池 ${res.cleared} 条待提竿鱼`)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handlePreset = async () => {
    setBusyKey('preset')
    audioRef.current?.play('ui_click')
    try {
      const res = await applyStarterPresetApi()
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, true)
      showToast(`已向环礁投放 ${res.created.length} 条体验活鱼`)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleSavePond = async (payload: Partial<PondConfig> & { templateKey?: PondTemplateKey }) => {
    setBusyKey('save-pond')
    const isCreating = !payload.id
    const targetFisheryKey: FisheryKey = isCreating
      ? (pondModal?.fisheryKey ?? activeFisheryKey)
      : (payload.fisheryKey ?? activePond?.fisheryKey ?? activeFisheryKey)
    try {
      const res = await upsertPondApi({ ...payload, fisheryKey: targetFisheryKey })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      setActivePondId(res.pond.id)
      setPondModal(null)
      setDrawerOpen(true)
      if (isCreating) {
        audioRef.current?.play('dig_pond')
      } else {
        audioRef.current?.play('ui_click')
      }
      showToast(`🏝️ 岛屿池塘「${res.pond.name}」已在「${activeFisheryShortName}」落成！`)
      setTimeout(() => {
        flyToPond(res.pond.id)
        if (isCreating) {
          worldRef.current?.triggerSplash(res.pond.id, true)
        }
      }, 150)
    } catch (err) {
      showToast(`保存失败：${String(err)}`, 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleBatchKeep = async () => {
    const paths = activeList.filter((f) => f.state === 'hooked' && batchSelectedPaths.has(f.path)).map((f) => f.path)
    if (paths.length === 0) return
    setBusyKey('batch:keep')
    audioRef.current?.play('keep')
    if (activePond) worldRef.current?.triggerSplash(activePond.id, false)
    try {
      const res = await batchActOnFishApi({ fishPaths: paths, action: 'keep' })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      setBatchSelectedPaths(new Set())
      setBatchReleasing(false)
      showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleBatchRelease = async (reasonTag: string) => {
    const paths = activeList.filter((f) => f.state === 'hooked' && batchSelectedPaths.has(f.path)).map((f) => f.path)
    if (paths.length === 0) return
    setBusyKey('batch:release')
    audioRef.current?.play('release')
    if (activePond) worldRef.current?.triggerSplash(activePond.id, false)
    try {
      const res = await batchActOnFishApi({ fishPaths: paths, action: 'release', reasonTag })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      setBatchSelectedPaths(new Set())
      setBatchReleasing(false)
      showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleDeletePond = async (pondId: string) => {
    setBusyKey('delete-pond')
    audioRef.current?.play('ui_click')
    try {
      const res = await deletePondApi(pondId)
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      const nextSceneFirst =
        res.state.config.ponds.find((p) => resolvePondFisheryKey(p) === activeFisheryKey) ?? null
      setActivePondId(nextSceneFirst?.id ?? null)
      if (!nextSceneFirst) {
        setDrawerOpen(false)
        setDecorateMode(false)
      }
      setPondModal(null)
      showToast('已移除池塘岛屿')
    } catch (err) {
      showToast(`删除失败：${String(err)}`, 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleQuickKeep = async (fish: FishRecordView) => {
    if (busyKey !== null) return
    setBusyKey(`keep:${fish.path}`)
    const isKing = fish.rarity === 'legendary'
    try {
      const res = await actOnFishApi({ fishPath: fish.path, action: 'keep' })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      setReleasingPath(null)
      audioRef.current?.play(isKing ? 'kingfish' : 'keep')
      worldRef.current?.triggerSplash(fish.pondId, isKing)
      showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleQuickRelease = async (fish: FishRecordView, reasonTag: string) => {
    if (busyKey !== null) return
    setBusyKey(`release:${fish.path}`)
    try {
      const res = await actOnFishApi({ fishPath: fish.path, action: 'release', reasonTag })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      setReleasingPath(null)
      audioRef.current?.play('release')
      worldRef.current?.triggerSplash(fish.pondId, false)
      showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleConfirmModalAction = async (opts: { note: string; targetPondId?: string; autoCastDownstream?: boolean }) => {
    if (!actionModal || busyKey !== null) return
    const { mode, fish } = actionModal
    setBusyKey(`modal:${fish.path}`)
    try {
      const res = await actOnFishApi({
        fishPath: fish.path,
        action: mode,
        note: opts.note,
        targetPondId: opts.targetPondId,
        autoCastDownstream: opts.autoCastDownstream,
      })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      setActionModal(null)
      audioRef.current?.play(mode === 'dig_deeper' ? 'cast' : 'keep')
      worldRef.current?.triggerSplash(fish.pondId, false)
      showToast(res.message)
      if (mode === 'feed_to_pond' && opts.targetPondId) {
        const targetPond = res.state.config.ponds.find((p) => p.id === opts.targetPondId)
        if (targetPond) {
          const targetFishery = resolvePondFisheryKey(targetPond)
          if (targetFishery !== activeFisheryKey) {
            if (targetFishery === 'xisha' || !isFisheryUnlocked(targetFishery)) {
              setActiveScene({ kind: 'fishing' })
            } else {
              const targetDist = BIU_TOWN_DISTRICTS.find((d) => d.key === targetFishery)
              if (targetDist) setActiveScene({ kind: 'construction', districtId: targetDist.id })
            }
          }
        }
        setActivePondId(opts.targetPondId)
        setTimeout(() => {
          flyToPond(opts.targetPondId!)
          worldRef.current?.triggerSplash(opts.targetPondId!, false)
        }, 80)
      }
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleExportMd = async (fish: FishRecordView) => {
    if (busyKey !== null) return
    setBusyKey(`export:${fish.path}`)
    try {
      const res = await actOnFishApi({ fishPath: fish.path, action: 'export' })
      setState(res.state)
      audioRef.current?.play('ui_click')
      if (res.markdown && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(res.markdown).catch(() => undefined)
        showToast(`已复制「${fish.title}」Markdown`)
      } else {
        showToast(res.message)
      }
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleDropSeedBait = async (andCast: boolean) => {
    if (!activePond || !seedInput.trim()) return
    setBusyKey('seed')
    try {
      const res = await addBaitApi({
        pondId: activePond.id,
        name: seedName.trim() || `灵感饵：${seedInput.trim().slice(0, 14)}`,
        kind: 'seed_idea',
        prompt: seedInput.trim(),
        equipNow: true,
      })
      setState(res.state)
      setSeedInput('')
      setSeedName('')
      if (andCast) {
        audioRef.current?.play('cast')
        worldRef.current?.triggerSplash(activePond.id, false)
        const castRes = await castLineApi({ pondId: activePond.id, baitId: res.bait.id, manual: true })
        setState(castRes.state)
        syncHookedCountsAndNotifyBite(castRes.state, false)
        showToast(castRes.message)
      } else {
        audioRef.current?.play('ui_click')
        showToast(`已挂上鱼饵：${res.bait.name}`)
      }
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleEquipBait = async (baitId: string) => {
    if (!activePond) return
    const res = await upsertPondApi({ ...activePond, angler: { ...activePond.angler, activeBaitId: baitId || null } })
    setState(res.state)
    showToast(baitId ? '已切换当前鱼饵' : '已卸下鱼饵')
  }

  const handleToggleDecorateMode = () => {
    if (!activePond) return
    audioRef.current?.play('ui_click')
    setDecorateMode((prev) => {
      const next = !prev
      if (next) {
        setDrawerOpen(false)
        setBoatCamMode(false)
        setDiveMode(false)
        setDiveDepth(0)
        audioRef.current?.setUnderwater(false)
        setSelectedDecorSlotId((cur) => cur || 'slot-0')
        worldRef.current?.flyToPond(activePond.id, true)
      }
      return next
    })
  }

  const handlePlaceDecor = async (itemId: string) => {
    if (!activePond) return
    setBusyKey(`decor:${itemId}`)
    try {
      const res = await updatePondDecorationApi(activePond.id, {
        action: 'place',
        slotId: selectedDecorSlotId,
        itemId,
      })
      setState(res.state)
      if (res.ok) audioRef.current?.play('decor_place')
      else audioRef.current?.play('ui_click')
      showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleRotateDecor = async () => {
    if (!activePond) return
    setBusyKey('decor:rotate')
    try {
      const res = await updatePondDecorationApi(activePond.id, {
        action: 'rotate',
        slotId: selectedDecorSlotId,
      })
      setState(res.state)
      audioRef.current?.play('ui_click')
      if (!res.ok) showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleRemoveDecor = async () => {
    if (!activePond) return
    setBusyKey('decor:remove')
    try {
      const res = await updatePondDecorationApi(activePond.id, {
        action: 'remove',
        slotId: selectedDecorSlotId,
      })
      setState(res.state)
      audioRef.current?.play('ui_click')
      showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleClearAllDecor = async () => {
    if (!activePond || (activePond.decorations?.length ?? 0) === 0) return
    setBusyKey('decor:clear-all')
    try {
      const res = await updatePondDecorationApi(activePond.id, { action: 'clear_all' })
      setState(res.state)
      audioRef.current?.play('ui_click')
      showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleAddAngler = async () => {
    if (!activePond) return
    setBusyKey('angler:add')
    try {
      const res = await managePondAnglerApi(activePond.id, { action: 'add' })
      setState(res.state)
      if (res.ok) {
        audioRef.current?.play('angler_join')
        worldRef.current?.triggerSplash(activePond.id, false)
      } else {
        audioRef.current?.play('ui_click')
      }
      showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleRemoveAngler = async (anglerId: string) => {
    if (!activePond) return
    setBusyKey(`angler:rm:${anglerId}`)
    try {
      const res = await managePondAnglerApi(activePond.id, { action: 'remove', anglerId })
      setState(res.state)
      audioRef.current?.play('ui_click')
      showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleCastForAngler = async (anglerId: string) => {
    if (!activePond) return
    const targetAngler = activeAnglers.find((a) => a.id === anglerId)
    if (targetAngler?.busy) {
      showToast(`钓手「${targetAngler.name}」已在垂钓中，如需中断请点 ⏹ 停止`)
      return
    }
    setBusyKey(`cast:${anglerId}`)
    try {
      const res = await castLineApi({ pondId: activePond.id, anglerId, manual: true })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      if (res.ok) {
        audioRef.current?.play('cast')
        worldRef.current?.triggerSplash(activePond.id, false)
      } else {
        audioRef.current?.play('ui_click')
      }
      showToast(res.message)
    } catch (err) {
      showToast(String(err), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const handleClick3DAngler = useCallback(
    (info: AnglerPickInfo) => {
      audioRef.current?.play('ui_click')
      setActivePondId(info.pondId)
      setDrawerOpen(true)
      setFishTab('hooked')
      setAnglerFilterId(info.anglerId)
      worldRef.current?.flyToPond(info.pondId, false)
      showToast(
        info.agentId
          ? `已定位钓手「${info.name}」的鱼获，点右侧 ↗ 可进入实时会话`
          : `已选中钓手「${info.name}」，点击 🎣 抛竿即可唤醒专属 Agent`,
      )
    },
    [showToast],
  )

  const handleSelectDecorSlot = useCallback((pondId: string, slotId: string) => {
    audioRef.current?.play('ui_click')
    setActivePondId(pondId)
    setSelectedDecorSlotId(slotId)
  }, [])

  const progression = state?.progression ?? { totalKept: 0, totalLegendary: 0, unlockedItemIds: [] }
  const activeDecorMap = useMemo(() => {
    const m = new Map<string, string>()
    for (const d of activePond?.decorations ?? []) m.set(d.slotId, d.itemId)
    return m
  }, [activePond?.decorations])
  const selectedSlotItemId = activeDecorMap.get(selectedDecorSlotId) ?? null
  const maxAnglers = activePond ? getMaxAnglersForPond(activePond) : 5
  const isFishingScene = activeScene.kind === 'fishing'

  const mapStats = useMemo<IslandMapStats>(() => {
    let totalHooked = 0
    let totalAnglers = 0
    const byFishery: Partial<
      Record<FisheryKey, { pondCount: number; hookedCount: number; anglerCount: number }>
    > = {
      xisha: { pondCount: 0, hookedCount: 0, anglerCount: 0 },
      jiuzhaigou: { pondCount: 0, hookedCount: 0, anglerCount: 0 },
      wuhan: { pondCount: 0, hookedCount: 0, anglerCount: 0 },
      duanqiao: { pondCount: 0, hookedCount: 0, anglerCount: 0 },
      huanghe: { pondCount: 0, hookedCount: 0, anglerCount: 0 },
      sailimu: { pondCount: 0, hookedCount: 0, anglerCount: 0 },
    }
    for (const p of ponds) {
      const st = state?.pondStats[p.id]
      const hooked = st?.hookedCount ?? 0
      const anglers = st?.anglers?.length ?? p.anglers?.length ?? 1
      totalHooked += hooked
      totalAnglers += anglers
      const fk = resolvePondFisheryKey(p)
      const bucket = byFishery[fk] ?? { pondCount: 0, hookedCount: 0, anglerCount: 0 }
      bucket.pondCount += 1
      bucket.hookedCount += hooked
      bucket.anglerCount += anglers
      byFishery[fk] = bucket
    }
    return {
      pondCount: ponds.length,
      totalHooked,
      totalKept: progression.totalKept,
      totalAnglers,
      byFishery,
    }
  }, [ponds, state?.pondStats, progression.totalKept])

  const needsSetup = Boolean(activeStats?.needsSetup)
  const activeHookedCount = activeStats?.hookedCount ?? 0
  const isActiveFull = Boolean(
    activePond && (activeStats?.isFull || activeHookedCount >= activePond.maxPendingHooks),
  )
  const busyAnglerCount = useMemo(
    () => activeAnglers.filter((a) => a.busy).length,
    [activeAnglers],
  )
  const isFishingActive = Boolean(activeStats?.autoFishing || busyAnglerCount > 0)
  const selectableHookedPaths = useMemo(
    () => activeList.filter((f) => f.state === 'hooked').map((f) => f.path),
    [activeList],
  )
  const selectedBatchCount = useMemo(
    () => selectableHookedPaths.filter((p) => batchSelectedPaths.has(p)).length,
    [selectableHookedPaths, batchSelectedPaths],
  )
  const allVisibleSelected =
    selectableHookedPaths.length > 0 && selectedBatchCount === selectableHookedPaths.length

  return (
    <div ref={rootRef} className="ap3-root">
      <style>{WORLD3D_STYLES}</style>

      {/* === 100% 全实时 Three.js 3D 独立场景视口（全中国 6 大钓场各自拥有独立多池塘群岛） === */}
      <Atoll3DView
        ref={worldRef}
        activeScene={activeScene}
        ponds={scenePonds}
        fish={state?.fish ?? []}
        pondStats={state?.pondStats ?? {}}
        activePondId={activePond?.id ?? ''}
        mood={mood}
        decorateMode={Boolean(decorateMode && activePond)}
        selectedDecorSlotId={selectedDecorSlotId}
        boatCamMode={boatCamMode}
        onBoatCamModeChange={handleBoatCamModeChange}
        diveMode={diveMode && isFishingScene}
        onDiveModeChange={handleDiveModeChange}
        onDiveDepthChange={handleDiveDepthChange}
        onDiveEvent={handleDiveEvent}
        onSelectPond={handleSelectPond}
        onClickBuildPlot={(pos) => {
          audioRef.current?.play('ui_click')
          setBoatCamMode(false)
          setDiveMode(false)
          setPondModal({ mode: 'create', mapPos: pos, fisheryKey: activeFisheryKey })
        }}
        onSelectDecorSlot={handleSelectDecorSlot}
        onClickAngler={handleClick3DAngler}
        onBoatSpeedChange={handleBoatSpeedChange}
        onHoverIsland={handleHoverIsland}
      />

      {/* === 顶部极简统一 Flex HUD 栏（零重叠、窄屏自适配、严格场景隔离） === */}
      <header className="ap3-hud-top">
        <div className="ap3-hud-left">
          <button
            type="button"
            className="ap3-brand-pill is-clickable"
            onClick={() => {
              audioRef.current?.play('ui_click')
              setWorldMapOpen(true)
            }}
            title="打开 BIU 环球钓场世界地图"
          >
            <span className="ap3-biu-blob-logo" aria-hidden="true">
              <svg viewBox="0 0 36 36" width="20" height="20" fill="none">
                <defs>
                  <radialGradient id="biuBlobGrad" cx="35%" cy="28%" r="72%">
                    <stop offset="0%" stopColor="#6ef7d8" />
                    <stop offset="55%" stopColor="#20c997" />
                    <stop offset="100%" stopColor="#0b7285" />
                  </radialGradient>
                </defs>
                <path
                  d="M18 4C25.8 4 31.5 9.8 31.5 18.2C31.5 26.2 25.8 31.5 18 31.5C10.2 31.5 4.5 26.2 4.5 18.2C4.5 9.8 10.2 4 18 4Z"
                  fill="url(#biuBlobGrad)"
                />
                <ellipse cx="14.2" cy="18.2" rx="2.1" ry="4.4" transform="rotate(-8 14.2 18.2)" fill="#fff" />
                <ellipse cx="22.1" cy="17.2" rx="2.1" ry="4.4" transform="rotate(8 22.1 17.2)" fill="#fff" />
              </svg>
            </span>
            <span className="ap3-brand-text">
              <strong>BIU 环球钓场</strong>
              <small>
                {isFishingScene
                  ? FISHING_COVE_MAP_META.name
                  : activeConstructionDistrict
                    ? activeConstructionDistrict.name
                    : FISHING_COVE_MAP_META.name}
              </small>
            </span>
          </button>

          <div className="ap3-nav-pill ap3-pond-strip">
            <button
              type="button"
              className="ap3-nav-btn is-map"
              onClick={() => {
                audioRef.current?.play('ui_click')
                setWorldMapOpen(true)
              }}
              title="打开 BIU 环球钓场世界地图，当前已开放海南 · 西沙玻璃海旗舰钓场"
            >
              🌍 <span className="ap3-hide-narrow">世界地图</span>
            </button>
            <span className="ap3-nav-sep" />
            <button
              type="button"
              className="ap3-nav-btn ap3-icon-only"
              onClick={flyToOverview}
              title={isFishingScene ? '环礁全景' : '恢复最佳风景机位'}
              aria-label={isFishingScene ? '环礁全景' : '恢复最佳风景机位'}
            >
              🔍
            </button>
            <span className="ap3-nav-sep" />
            <div className="ap3-pond-scroll">
              {scenePonds.length === 0 ? (
                <button
                  type="button"
                  className="ap3-nav-btn is-create is-first-pond"
                  onClick={() => {
                    audioRef.current?.play('ui_click')
                    setBoatCamMode(false)
                    setPondModal({ mode: 'create', fisheryKey: activeFisheryKey })
                  }}
                  title={`在「${activeFisheryShortName}」开凿首座池塘`}
                >
                  ＋ 在「{activeFisheryShortName}」开凿首座池塘
                </button>
              ) : (
                scenePonds.map((p) => {
                  const st = state?.pondStats[p.id]
                  const active = p.id === activePond?.id
                  const hookedCount = st?.hookedCount ?? 0
                  const isPondFull = Boolean(st?.isFull) || hookedCount >= p.maxPendingHooks
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`ap3-nav-btn${active ? ' is-active' : ''}`}
                      onClick={() => handleSelectPond(p.id)}
                    >
                      <span className="ap3-tag-dot" style={{ background: p.accentColor }} />
                      <span className="ap3-pond-btn-name">{p.name}</span>
                      <span className={`ap3-mini-num${isPondFull ? ' is-full' : ''}`}>
                        {hookedCount}/{p.maxPendingHooks}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
            {scenePonds.length > 0 && (
              <button
                type="button"
                className="ap3-nav-btn is-create ap3-icon-only"
                onClick={() => {
                  audioRef.current?.play('ui_click')
                  setBoatCamMode(false)
                  setPondModal({ mode: 'create', fisheryKey: activeFisheryKey })
                }}
                title={`在「${activeFisheryShortName}」新建池塘`}
                aria-label="新建池塘"
              >
                ＋
              </button>
            )}
          </div>
        </div>

        <div className="ap3-hud-right">
          <div className="ap3-nav-pill">
            <button
              type="button"
              className="ap3-nav-btn ap3-icon-only"
              onClick={handleCycleMood}
              title={`切换氛围（当前：${WORLD_MOODS[mood].label}）`}
              aria-label={`切换氛围（当前：${WORLD_MOODS[mood].label}）`}
            >
              {WORLD_MOODS[mood].emoji}
            </button>
            <button
              type="button"
              className={`ap3-nav-btn ap3-icon-only${ambientMuted || audioMuted ? ' is-muted' : ''}`}
              onClick={handleToggleAmbient}
              title={ambientMuted ? '开启海浪环境声' : '关闭海浪环境声'}
              aria-label={ambientMuted ? '开启海浪环境声' : '关闭海浪环境声'}
              aria-pressed={!ambientMuted}
            >
              🌊
            </button>
            <button
              type="button"
              className={`ap3-nav-btn ap3-icon-only${audioMuted ? ' is-muted' : ''}`}
              onClick={handleToggleMute}
              title={audioMuted ? '开启垂钓音效' : '静音全部声音'}
              aria-label={audioMuted ? '取消静音' : '静音'}
              aria-pressed={!audioMuted}
            >
              {audioMuted ? '🔇' : '🔊'}
            </button>
          </div>

          <button
            type="button"
            className={`ap3-nav-pill ap3-boat-toggle${boatCamMode ? ' is-active' : ''}`}
            onClick={handleToggleBoatCam}
            title={
              boatCamMode
                ? '退出第一视角返回风景视角（按 ESC 或 V）'
                : '切换至第一视角开船（WASD 掌舵 / V 键切换）'
            }
            aria-pressed={boatCamMode}
          >
            <span>{boatCamMode ? '🦅' : '🚤'}</span>
            <span className="ap3-hide-narrow">{boatCamMode ? '退出船视角' : '第一视角开船'}</span>
          </button>

          {isFishingScene && (
            <button
              type="button"
              className={`ap3-nav-pill ap3-dive-toggle${diveMode ? ' is-active' : ''}`}
              onClick={handleToggleDiveMode}
              title={
                diveMode
                  ? '上浮返回西沙海面（按 ESC 或 F）'
                  : '从游船纵身跳入西沙玻璃海潜水，观赏珊瑚礁、热带鱼群与海龟（按 F 键切换）'
              }
              aria-pressed={diveMode}
            >
              <span>{diveMode ? '⛵' : '🤿'}</span>
              <span className="ap3-hide-narrow">{diveMode ? '返回水面' : '跳海潜水'}</span>
            </button>
          )}

          {!boatCamMode && !diveMode && activePond && (
            <button
              type="button"
              className={`ap3-cta-pill${needsSetup ? ' is-amber' : isActiveFull ? ' is-warn' : isFishingActive ? ' is-stop' : ''}`}
              disabled={busyKey === 'cast'}
              title={
                isFishingActive && !isActiveFull
                  ? `当前 ${busyAnglerCount}/${activeAnglers.length} 名钓手运行中，点击立即停止全岛垂钓`
                  : needsSetup
                    ? '先设定目标项目与主题'
                    : isActiveFull
                      ? '浮标已满，请先留进鱼篓或放生后再抛竿'
                      : '派出全部空闲钓手并持续钓至满标'
              }
              onClick={() => {
                if (needsSetup) {
                  audioRef.current?.play('ui_click')
                  setScenicGuideOpen(false)
                  setDrawerOpen(true)
                } else if (isActiveFull) {
                  audioRef.current?.play('ui_click')
                  setScenicGuideOpen(false)
                  setDrawerOpen(true)
                  setFishTab('hooked')
                  showToast('浮标已满，请先将待提竿鱼「留进鱼篓」或「放生」后再继续抛竿')
                } else if (isFishingActive) {
                  void handleStopFishing()
                } else {
                  void handleCast()
                }
              }}
            >
              {busyKey === 'cast'
                ? '处理中…'
                : needsSetup
                  ? '🧭 立题'
                  : isActiveFull
                    ? `🛟 已满 ${activeHookedCount}/${activePond.maxPendingHooks}`
                    : isFishingActive
                      ? `⏹ 停止 (${busyAnglerCount}/${activeAnglers.length})`
                      : '🎣 抛竿'}
            </button>
          )}

          {!boatCamMode && !diveMode && activePond && (
            <button
              type="button"
              className={`ap3-nav-pill ap3-decor-toggle${decorateMode ? ' is-active' : ''}`}
              onClick={handleToggleDecorateMode}
              title="开启海岛 8 格插槽装扮模式"
            >
              {decorateMode ? '✓ 完成' : '🎨'}
            </button>
          )}

          {!isFishingScene && !boatCamMode && activeConstructionDistrict && (
            <button
              type="button"
              className={`ap3-nav-pill ap3-decor-toggle${scenicGuideOpen ? ' is-active' : ''}`}
              onClick={() => {
                audioRef.current?.play('ui_click')
                setDrawerOpen(false)
                setScenicGuideOpen((v) => !v)
              }}
              title={scenicGuideOpen ? '收起钓场风物明信片' : '查看本钓场特色鱼种、伴手礼与风物介绍'}
              aria-pressed={scenicGuideOpen}
            >
              <span>📍</span>
              <span className="ap3-hide-narrow">{scenicGuideOpen ? '收起风物' : '钓场风物'}</span>
            </button>
          )}

          {!boatCamMode && !diveMode && activePond && (
            <button
              type="button"
              className={`ap3-nav-pill ap3-drawer-toggle${drawerOpen ? ' is-active' : ''}`}
              onClick={() => {
                audioRef.current?.play('ui_click')
                setDecorateMode(false)
                setScenicGuideOpen(false)
                setDrawerOpen((v) => !v)
              }}
              title={drawerOpen ? '收起鱼获面板' : '打开鱼获面板'}
            >
              <span>🐟</span>
              <span className="ap3-hide-narrow">{drawerOpen ? '收起' : '鱼获'}</span>
            </button>
          )}
        </div>
      </header>

      {/* === 底部：仅装扮模式展示装扮坞（全中国 6 大钓场有池塘时均可装扮） === */}
      {decorateMode && activePond && (
        <div className="ap3-decor-dock">
          <div className="ap3-decor-dock-top">
            <div className="ap3-decor-dock-title">
              <strong>🎨 装扮「{activePond.name}」</strong>
              <span className="ap3-decor-prog">
                {activeStats?.islandLevel === 1
                  ? '⛺ Lv.1 荒岛营地（留鱼2条或摆3件升小屋）'
                  : activeStats?.islandLevel === 2
                    ? '🏠 Lv.2 兴旺渔港（留鱼5条或鱼王升满级）'
                    : '✨ Lv.3 璀璨灵池岛'}
                {' · '}🐟 留鱼 {progression.totalKept} · 👑 鱼王 {progression.totalLegendary}
              </span>
            </div>
            <div className="ap3-decor-slots-bar">
              {ISLAND_DECOR_SLOT_IDS.map((sid, idx) => {
                const placedId = activeDecorMap.get(sid)
                const placedSpec = placedId ? ISLAND_DECOR_CATALOG.find((x) => x.id === placedId) : null
                return (
                  <button
                    key={sid}
                    type="button"
                    className={`ap3-slot-chip${selectedDecorSlotId === sid ? ' is-active' : ''}${placedSpec ? ' is-filled' : ''}`}
                    onClick={() => {
                      audioRef.current?.play('ui_click')
                      setSelectedDecorSlotId(sid)
                    }}
                    title={placedSpec ? `插槽 #${idx + 1}：${placedSpec.name}` : `空插槽 #${idx + 1}`}
                  >
                    <span>{placedSpec ? placedSpec.emoji : `#${idx + 1}`}</span>
                  </button>
                )
              })}
            </div>
            <div className="ap3-decor-actions">
              <button
                type="button"
                className="ap3-mini-pill"
                disabled={!selectedSlotItemId || busyKey !== null}
                onClick={() => void handleRotateDecor()}
              >
                ↻ 旋转
              </button>
              <button
                type="button"
                className="ap3-mini-pill"
                disabled={!selectedSlotItemId || busyKey !== null}
                onClick={() => void handleRemoveDecor()}
              >
                🗑️ 拆除
              </button>
              <button
                type="button"
                className={`ap3-mini-pill${confirmKey === 'clear-decor' ? ' is-confirming' : ''}`}
                disabled={(activePond.decorations?.length ?? 0) === 0 || busyKey !== null}
                onClick={() => runWithConfirm('clear-decor', handleClearAllDecor)}
                title="清空本岛全部已摆装饰，恢复白手起家空沙滩（需再次点击确认）"
              >
                {confirmKey === 'clear-decor' ? '确认清空？' : '🧹 清空本岛'}
              </button>
              <button
                type="button"
                className="ap3-mini-pill is-done"
                onClick={handleToggleDecorateMode}
              >
                完成
              </button>
            </div>
          </div>

          <div className="ap3-decor-cats">
            {(
              [
                ['leisure', '🏖️ 休闲氛围'],
                ['fishing', '⚓ 渔业功能'],
                ['trophy', '👑 稀有纪念'],
              ] as Array<[IslandDecorCategory, string]>
            ).map(([cat, label]) => (
              <button
                key={cat}
                type="button"
                className={`ap3-decor-cat-btn${decorCat === cat ? ' is-active' : ''}`}
                onClick={() => {
                  audioRef.current?.play('ui_click')
                  setDecorCat(cat)
                }}
              >
                {label}
              </button>
            ))}
            <span className="ap3-decor-tip">直接点击岛上发光圆环切换插槽，点下方道具即时摆放</span>
          </div>

          <div className="ap3-decor-items">
            {ISLAND_DECOR_CATALOG.filter((item) => item.category === decorCat).map((item) => {
              const unlocked = isDecorItemUnlocked(item, progression)
              const isEquippedHere = selectedSlotItemId === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={!unlocked || busyKey !== null}
                  className={`ap3-decor-card${isEquippedHere ? ' is-equipped' : ''}${!unlocked ? ' is-locked' : ''}`}
                  onClick={() => void handlePlaceDecor(item.id)}
                  title={item.blurb}
                >
                  <div className="ap3-decor-card-head">
                    <span className="ap3-decor-emoji">{item.emoji}</span>
                    <strong>{item.name}</strong>
                  </div>
                  <p>{item.blurb}</p>
                  <span className={`ap3-decor-badge${unlocked ? ' is-free' : ' is-lock'}`}>
                    {unlocked ? (isEquippedHere ? '✓ 当前已摆' : '点击摆放') : `🔒 ${formatDecorUnlockHint(item, progression)}`}
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {toast && (
        <div
          className={`ap3-toast${toast.tone === 'error' ? ' is-error' : ''}`}
          role={toast.tone === 'error' ? 'alert' : 'status'}
          aria-live={toast.tone === 'error' ? 'assertive' : 'polite'}
        >
          {toast.message}
        </div>
      )}

      {/* === 左下角环球垂钓缩略世界小地图（装扮模式与海底潜水模式自动避让） === */}
      {!(decorateMode && activePond) && !diveMode && (
        <IslandMiniMapWidget
          activeScene={activeScene}
          stats={mapStats}
          onOpenWorldMap={() => {
            audioRef.current?.play('ui_click')
            setWorldMapOpen(true)
          }}
        />
      )}

      {/* === 潜水模式：透蓝潜水面镜边缘微光晕（纯渐变、零重绘滤镜） === */}
      {diveMode && isFishingScene && <div className="ap3-dive-mask" aria-hidden="true" />}

      {/* === 底部居中：西沙玻璃海潜水深度与操作提示条 === */}
      {diveMode && isFishingScene && (
        <div className="ap3-dive-hud" role="status" aria-live="polite">
          <span className="ap3-dive-depth-badge">
            🤿 水深 {diveDepth.toFixed(1)}m
          </span>
          <span className="ap3-dive-hint">
            西沙珊瑚海底 · WASD 潜泳 · 鼠标 360° 环视 · Space 上浮 · Shift 下潜 · ESC / F 返回水面
          </span>
          <button
            type="button"
            className="ap3-mini-pill is-surface"
            onClick={handleToggleDiveMode}
          >
            ⛵ 返回水面
          </button>
        </div>
      )}

      {/* === 底部居中：第一视角开船掌舵轻量提示条（全中国 6 大钓场第一视角驾驶均可显示） === */}
      {boatCamMode && (
        <div className="ap3-boat-helm-hud" role="status" aria-live="polite">
          <span>
            {(isFishingScene
              ? FISHING_COVE_MAP_META.boatLabel
              : activeConstructionDistrict?.boatLabel ?? FISHING_COVE_MAP_META.boatLabel)}{' '}
            · 第一视角驾驶中 · WASD 掌舵 · 鼠标环视 · 按 ESC / V 退出船视角
          </span>
          {isFishingScene && (
            <button
              type="button"
              className="ap3-mini-pill is-dive-jump"
              onClick={handleToggleDiveMode}
              title="从当前游船位置纵身跳入西沙玻璃海潜水（F 键）"
            >
              🤿 跳海潜水
            </button>
          )}
          <button
            type="button"
            className="ap3-mini-pill"
            onClick={handleToggleBoatCam}
          >
            退出
          </button>
        </div>
      )}

      {/* === 跨钓场旅游登机牌 + 彩色落地邮戳仪式横幅 === */}
      {voyageToast && (
        <div className="ap3-voyage-toast" role="status" aria-live="polite">
          <div
            className="ap3-voyage-card"
            style={{ borderColor: `${voyageToast.accentColor}cc` }}
          >
            <div className="ap3-voyage-main">
              <div className="ap3-voyage-title">
                🎫 航旅登机牌 · 抵达 {voyageToast.emoji} {voyageToast.destinationName}
              </div>
              <div className="ap3-voyage-sub">
                <span>{voyageToast.boatLabel}</span>
                <span>·</span>
                <span>{voyageToast.region}</span>
                <span>·</span>
                <span>{voyageToast.climateLabel}</span>
              </div>
            </div>
            <div className="ap3-voyage-divider" aria-hidden="true" />
            <div
              className="ap3-voyage-stamp"
              style={{
                borderColor: voyageToast.accentColor,
                color: voyageToast.accentColor,
              }}
            >
              <strong>📍 {voyageToast.shortCoord} · 已抵达</strong>
              <span>BIU WORLD FISHERY</span>
            </div>
          </div>
        </div>
      )}

      {/* === 中国名胜钓场可收起右侧「钓场风物明信片」（默认收起，把 100% 宽屏大山水还给画面） === */}
      {!isFishingScene && !boatCamMode && scenicGuideOpen && activeConstructionDistrict && (
        <aside
          className="ap3-district-card is-open-guide"
          style={{ borderColor: `${activeConstructionDistrict.accentColor}99` }}
        >
          <div className="ap3-district-head">
            <div className="ap3-district-title">
              <span className="ap3-district-emoji">{activeConstructionDistrict.emoji}</span>
              <div>
                <strong>{activeConstructionDistrict.name}</strong>
                <small>
                  {activeConstructionDistrict.region} · {activeConstructionDistrict.coordinates}
                </small>
              </div>
            </div>
            <button
              type="button"
              className="ap3-mini-pill"
              onClick={() => setScenicGuideOpen(false)}
              title="收起风物明信片"
            >
              ✕ 收起
            </button>
          </div>

          <div className="ap3-district-body">
            {/* 区域气候地貌 & 驻场小 Biu 穿搭 & 专属船只徽章区 */}
            <div className="ap3-fishery-badges">
              <div
                className="ap3-fishery-badge is-climate-full"
                style={{ borderColor: `${activeConstructionDistrict.accentColor}66` }}
              >
                <span>🌌 气候地貌</span>
                <strong>{activeConstructionDistrict.climateLabel}</strong>
              </div>
              <div className="ap3-fishery-badge is-outfit">
                <span>🧶 驻场穿搭</span>
                <strong>{activeConstructionDistrict.mascotOutfit}</strong>
              </div>
              <div className="ap3-fishery-badge is-boat">
                <span>⛵ 专属船只</span>
                <strong>{activeConstructionDistrict.boatLabel}</strong>
              </div>
            </div>

            <div className="ap3-wip-banner is-grand-open">
              <span>✨ 已正式开张营业 · 欢迎开竿垂钓与泛舟</span>
              <strong>100%</strong>
            </div>
            <div className="ap3-builder-quote">
              <span>🎣</span>
              <p>「{activeConstructionDistrict.builderQuote}」</p>
            </div>
            <p className="ap3-district-desc">{activeConstructionDistrict.description}</p>

            {/* 当地特色鱼种（3 种） */}
            <div className="ap3-fishery-section">
              <strong>🐟 当地特色鱼种与生灵</strong>
              <div className="ap3-fishery-fish-list">
                {activeConstructionDistrict.localFish.map((fish) => (
                  <div key={fish.name} className="ap3-fishery-fish-item">
                    <span className="ap3-fishery-fish-emoji">{fish.emoji}</span>
                    <div className="ap3-fishery-fish-text">
                      <em>{fish.name}</em>
                      <small>{fish.trait}</small>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* 当地旅游伴手礼与限定装扮（4 种） */}
            <div className="ap3-fishery-section">
              <strong>🎁 当地旅游伴手礼</strong>
              <div className="ap3-fishery-decor-grid">
                {activeConstructionDistrict.localDecor.map((decor) => (
                  <span key={decor.name} className="ap3-fishery-decor-chip">
                    <span>{decor.emoji}</span>
                    <em>{decor.name}</em>
                  </span>
                ))}
              </div>
            </div>

            {/* 本地特色玩法亮点 */}
            <div className="ap3-blueprint-box">
              <strong>✨ 本地特色风物亮点</strong>
              <ul>
                {activeConstructionDistrict.plannedFeatures.map((feat) => (
                  <li key={feat}>{feat}</li>
                ))}
              </ul>
            </div>

            <div className="ap3-district-ops">
              <button
                type="button"
                className="ap3-btn"
                onClick={() => handleCheerDistrict(activeConstructionDistrict)}
              >
                ✨ 打卡点赞
                {(cheerCounts[activeConstructionDistrict.id] ?? 0) > 0
                  ? ` (${cheerCounts[activeConstructionDistrict.id]})`
                  : ''}
              </button>
              <button
                type="button"
                className="ap3-btn is-primary"
                disabled={busyKey === `dist-bait:${activeConstructionDistrict.id}`}
                onClick={() => void handleTurnDistrictIntoBait(activeConstructionDistrict)}
              >
                🎣 以本景点挂灵感鱼饵
              </button>
            </div>

            <div className="ap3-district-quickjump">
              <div className="ap3-quickjump-head">
                <span>🗺️ 中国钓场航点</span>
                <button
                  type="button"
                  className="ap3-link-btn"
                  onClick={() => {
                    audioRef.current?.play('ui_click')
                    setWorldMapOpen(true)
                  }}
                >
                  🌍 世界地图
                </button>
              </div>
              <div className="ap3-quickjump-row">
                <button
                  type="button"
                  className="ap3-quickjump-chip"
                  onClick={() => handleTravelToScene({ kind: 'fishing' })}
                  title={`启航前往 ${FISHING_COVE_MAP_META.name}`}
                >
                  <span>{FISHING_COVE_MAP_META.emoji}</span>
                  <em>{FISHING_COVE_MAP_META.shortName}</em>
                </button>
                {BIU_TOWN_DISTRICTS.filter((d) => d.id !== activeConstructionDistrict.id).map(
                  (other) => {
                    const unlocked = isFisheryUnlocked(other.key)
                    return (
                      <button
                        key={other.id}
                        type="button"
                        className="ap3-quickjump-chip"
                        disabled={!unlocked}
                        onClick={() =>
                          handleTravelToScene({ kind: 'construction', districtId: other.id })
                        }
                        title={unlocked ? `启航前往 ${other.name}` : `🔒 ${other.name} 暂未解锁`}
                      >
                        <span>{unlocked ? other.emoji : '🔒'}</span>
                        <em>{other.shortName}</em>
                      </button>
                    )
                  },
                )}
              </div>
            </div>
          </div>
        </aside>
      )}

      {/* === 全岛交互世界地图弹窗 === */}
      <IslandWorldMapModal
        open={worldMapOpen}
        activeScene={activeScene}
        stats={mapStats}
        mood={mood}
        onClose={() => setWorldMapOpen(false)}
        onTravel={handleTravelToScene}
      />

      {(loading || error) && (
        <div className="ap3-center-banner">{loading ? '🏝️ 正在加载 BIU 环球钓场…' : error}</div>
      )}

      {/* === 右侧可收起深松绿玻璃收菜抽屉（全中国 6 大已开业钓场通用） === */}
      {!boatCamMode && drawerOpen && activePond && state && (
        <aside className="ap3-drawer">
          <div className="ap3-drawer-head">
            <div className="ap3-drawer-title">
              <span className="ap3-tag-dot" style={{ background: activePond.accentColor, width: 9, height: 9 }} />
              <div>
                <strong>{activePond.name}</strong>
                <small>
                  {activePond.subject.projectName
                    ? `${activePond.subject.projectName}${activePond.subject.topic ? ` · ${activePond.subject.topic}` : ''}`
                    : '尚未设定目标项目与主题'}
                </small>
              </div>
            </div>
            <div className="ap3-btn-row">
              <button
                type="button"
                className="ap3-mini-pill"
                onClick={() => {
                  audioRef.current?.play('ui_click')
                  setPondModal({ mode: 'create', cloneSourceId: activePond.id, fisheryKey: activeFisheryKey })
                }}
                title="基于当前池塘的配置（主题、水源、浮标上限与钓手编队）打开预填拷贝弹窗"
              >
                拷贝
              </button>
              <button type="button" className="ap3-mini-pill" onClick={() => setPondModal({ mode: 'edit' })}>
                设置
              </button>
              <button type="button" className="ap3-icon-btn" onClick={() => setDrawerOpen(false)} title="收起鱼获面板">
                ✕
              </button>
            </div>
          </div>

          <div className="ap3-metrics-row">
            <div className={`ap3-metric-buoy${isActiveFull ? ' is-full' : ''}`}>
              <span>浮标</span>
              <strong>{activeHookedCount}/{activePond.maxPendingHooks}</strong>
            </div>
            <div>
              <span>肥沃度</span>
              <strong>{activeStats?.fertilityScore ?? 50}%</strong>
            </div>
            <div>
              <span>拦截杂鱼</span>
              <strong>{activePond.noiseBlockedCount}</strong>
            </div>
            <div className={`ap3-metric-run${busyAnglerCount > 0 ? ' is-running' : ''}`}>
              <span>运行中</span>
              <strong>
                {busyAnglerCount}/{activeAnglers.length}
              </strong>
            </div>
          </div>

          <div className="ap3-drawer-scroll">
            {isActiveFull && (
              <div className="ap3-full-banner is-full" role="status">
                <div className="ap3-full-banner-text">
                  <strong>🛟 浮标已满（{activeHookedCount}/{activePond.maxPendingHooks}），已暂停抛竿</strong>
                  <span>请先将待提竿鱼「留进鱼篓」或「放生」，腾出空位即可恢复抛竿。</span>
                </div>
                {fishTab !== 'hooked' && (
                  <button
                    type="button"
                    className="ap3-mini-pill is-warn"
                    onClick={() => {
                      audioRef.current?.play('ui_click')
                      setFishTab('hooked')
                    }}
                  >
                    去处理
                  </button>
                )}
              </div>
            )}
            {/* 驻岛 2.5D 活体钓手编队（1~5 名，实时可见状态、单人抛竿与直达会话） */}
            <div className="ap3-roster-card">
              <div className="ap3-roster-head">
                <strong>
                  🧑‍🌾 驻岛钓手 ({activeAnglers.length}/{maxAnglers}) · Lv.{activeStats?.islandLevel ?? 1}
                </strong>
                <div className="ap3-btn-row">
                  <button
                    type="button"
                    className="ap3-mini-pill"
                    onClick={handleToggleDecorateMode}
                  >
                    🎨 装扮({activePond.decorations?.length ?? 0}/8)
                  </button>
                  <button
                    type="button"
                    className="ap3-mini-pill is-add"
                    disabled={busyKey === 'angler:add' || activeAnglers.length >= maxAnglers}
                    onClick={() => void handleAddAngler()}
                    title={
                      activeAnglers.length >= maxAnglers
                        ? `当前岛屿已满员（最多 ${maxAnglers} 名钓手）`
                        : '增派一名新钓手登岛垂钓'
                    }
                  >
                    ＋ 增派钓手
                  </button>
                </div>
              </div>
              <div className="ap3-roster-list">
                {activeAnglers.map((ag) => {
                  const meta = ANGLER_PHASE_META[ag.phase]
                  const isFiltered = anglerFilterId === ag.id
                  const liveActionText =
                    ag.actionLabel ||
                    (ag.phase === 'biting' && ag.targetFishRarity === 'legendary' ? '鱼王咬钩!' : meta.label)
                  const coinText = formatTokenCoins(ag.tokensUsed)
                  const rmConfirmKey = `rm-angler:${ag.id}`
                  return (
                    <div
                      key={ag.id}
                      className={`ap3-roster-row is-filterable${isFiltered ? ' is-selected' : ''}`}
                      onClick={() => {
                        audioRef.current?.play('ui_click')
                        setAnglerFilterId((prev) => (prev === ag.id ? null : ag.id))
                      }}
                      title={`点击按「${ag.name}」筛选下方鱼获（已绑定 ${ag.hookedCount} 条待提竿鱼）`}
                    >
                      <AgentMascotAvatar
                        mascot={ag.mascot}
                        fallbackSeed={ag.agentId || ag.id}
                        size={30}
                        busy={ag.busy}
                        title={ag.name}
                      />
                      <div className="ap3-roster-info">
                        <div className="ap3-roster-name">
                          <span className="ap3-roster-title">{ag.name}</span>
                          <span className={`ap3-phase-pill ${meta.cls}`}>
                            {meta.icon} {liveActionText}
                          </span>
                          {ag.hookedCount > 0 && (
                            <span className="ap3-roster-fish-cnt" style={{ borderColor: ag.outfitColor }}>
                              🐟 {ag.hookedCount}
                            </span>
                          )}
                          {coinText && (
                            <span
                              className="ap3-roster-coin"
                              title={`已消耗 🪙 ${coinText} 金币（约 ${(ag.tokensUsed ?? 0).toLocaleString()} tokens：入 ${(ag.inputTokens ?? 0).toLocaleString()} / 出 ${(ag.outputTokens ?? 0).toLocaleString()}）`}
                            >
                              🪙 {coinText}
                            </span>
                          )}
                        </div>
                        {ag.note && <small>{ag.note}</small>}
                      </div>
                      <div className="ap3-roster-ops" onClick={(e) => e.stopPropagation()}>
                        {ag.busy ? (
                          <button
                            type="button"
                            className="ap3-tiny-btn is-stop"
                            disabled={busyKey === `stop:${ag.id}`}
                            onClick={() => void handleStopFishing(ag.id)}
                            title="立即向该钓手发送停止指令，中断当前回合"
                          >
                            ⏹
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="ap3-tiny-btn"
                            disabled={needsSetup || Boolean(activeStats?.isFull) || busyKey === `cast:${ag.id}`}
                            onClick={() => void handleCastForAngler(ag.id)}
                            title="让这名钓手抛竿"
                          >
                            🎣
                          </button>
                        )}
                        {ag.agentId && (
                          <button
                            type="button"
                            className="ap3-tiny-btn"
                            onClick={() => openAgentSession(ag.agentId)}
                            title="打开该钓手 Agent 实时会话"
                          >
                            ↗
                          </button>
                        )}
                        {activeAnglers.length > 1 && (
                          <button
                            type="button"
                            className={`ap3-tiny-btn is-rm${confirmKey === rmConfirmKey ? ' is-confirming' : ''}`}
                            disabled={busyKey === `angler:rm:${ag.id}`}
                            onClick={() => runWithConfirm(rmConfirmKey, () => handleRemoveAngler(ag.id))}
                            title="撤回这名钓手（需再次点击确认）"
                          >
                            {confirmKey === rmConfirmKey ? '确认?' : '✕'}
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            {needsSetup && (
              <div className="ap3-setup-box">
                <div className="ap3-setup-head">
                  <strong>🧭 给「{activePond.name}」设定目标项目与主题</strong>
                  {hookedFish.length > 0 && (
                    <button type="button" className="ap3-link-btn is-danger-link" onClick={() => void handleClearHooked()}>
                      清空旧鱼({hookedFish.length})
                    </button>
                  )}
                </div>
                <input
                  className="ap3-input"
                  value={quickProject}
                  onChange={(e) => setQuickProject(e.target.value)}
                  placeholder="目标项目 / 产品名（例：BIU 插件系统）"
                />
                <input
                  className="ap3-input"
                  value={quickProjectPath}
                  onChange={(e) => setQuickProjectPath(e.target.value)}
                  placeholder="本地项目目录（可选，让钓手先读代码/文档）"
                />
                <input
                  className="ap3-input"
                  value={quickTopic}
                  onChange={(e) => setQuickTopic(e.target.value)}
                  placeholder="聚焦主题（例：提升开发者调试插件的体验）"
                />
                <label className="ap3-check-row">
                  <input type="checkbox" checked={syncToAllPonds} onChange={(e) => setSyncToAllPonds(e.target.checked)} />
                  <span>同步该项目锚点到方案池 / 任务池</span>
                </label>
                <div className="ap3-btn-row">
                  <button type="button" className="ap3-btn" style={{ flex: 1 }} disabled={busyKey === 'quick-topic'} onClick={() => void handleSaveQuickTopic(false)}>
                    仅保存立题
                  </button>
                  <button type="button" className="ap3-btn is-primary" style={{ flex: 1 }} disabled={busyKey === 'quick-topic'} onClick={() => void handleSaveQuickTopic(true)}>
                    保存并抛第一竿
                  </button>
                </div>
              </div>
            )}

            <div className="ap3-subtabs">
              <button
                type="button"
                className={`ap3-subtab${fishTab === 'hooked' ? ' is-active' : ''}`}
                onClick={() => {
                  audioRef.current?.play('ui_click')
                  setFishTab('hooked')
                }}
              >
                咬钩待提 <span>{hookedFish.length}</span>
              </button>
              <button
                type="button"
                className={`ap3-subtab${fishTab === 'kept' ? ' is-active' : ''}`}
                onClick={() => {
                  audioRef.current?.play('ui_click')
                  setFishTab('kept')
                }}
              >
                鱼篓 <span>{keptFish.length}</span>
              </button>
              <button
                type="button"
                className={`ap3-subtab${fishTab === 'released' ? ' is-active' : ''}`}
                onClick={() => {
                  audioRef.current?.play('ui_click')
                  setFishTab('released')
                }}
              >
                已放生 <span>{releasedFish.length}</span>
              </button>
              {fishTab === 'hooked' && hookedFish.length > 0 && (
                <button
                  type="button"
                  className={`ap3-link-btn${confirmKey === 'clear-hooked' ? ' is-confirming' : ''}`}
                  style={{ marginLeft: 'auto' }}
                  disabled={busyKey === 'clear-hooked'}
                  onClick={() => runWithConfirm('clear-hooked', handleClearHooked)}
                  title="归档清空本池全部待提竿鱼（需再次点击确认）"
                >
                  {confirmKey === 'clear-hooked' ? '确认清空？' : '清空'}
                </button>
              )}
            </div>

            {anglerFilteredList.length > 0 && (
              <div className="ap3-rarity-bar" role="group" aria-label="按稀有度筛选">
                <button
                  type="button"
                  className={`ap3-rarity-chip${rarityFilter === 'all' ? ' is-active' : ''}`}
                  onClick={() => setRarityFilter('all')}
                >
                  全部 {anglerFilteredList.length}
                </button>
                {(['legendary', 'epic', 'rare', 'common'] as FishRarity[]).map((rk) => {
                  const cnt = rarityCounts[rk]
                  if (cnt === 0 && rarityFilter !== rk) return null
                  const rm = RARITY_META[rk]
                  return (
                    <button
                      key={rk}
                      type="button"
                      className={`ap3-rarity-chip${rarityFilter === rk ? ' is-active' : ''}`}
                      style={rarityFilter === rk ? { borderColor: rm.color, color: rm.color } : undefined}
                      onClick={() => setRarityFilter((prev) => (prev === rk ? 'all' : rk))}
                    >
                      {rm.label} {cnt}
                    </button>
                  )
                })}
              </div>
            )}

            {fishTab === 'hooked' && selectableHookedPaths.length > 0 && (
              <div className="ap3-batch-wrap">
                <div className="ap3-batch-bar">
                  <label className="ap3-batch-check">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      onChange={() => {
                        setBatchSelectedPaths((prev) => {
                          const next = new Set(prev)
                          if (allVisibleSelected) {
                            for (const p of selectableHookedPaths) next.delete(p)
                          } else {
                            for (const p of selectableHookedPaths) next.add(p)
                          }
                          return next
                        })
                      }}
                    />
                    <span>
                      {selectedBatchCount > 0 ? `已选 ${selectedBatchCount} 条` : `全选 (${selectableHookedPaths.length})`}
                    </span>
                  </label>
                  <div className="ap3-btn-row">
                    <button
                      type="button"
                      className="ap3-mini-pill is-add"
                      disabled={selectedBatchCount === 0 || busyKey !== null}
                      onClick={() => void handleBatchKeep()}
                    >
                      {busyKey === 'batch:keep' ? '入篓中…' : `🧺 批量入篓${selectedBatchCount > 0 ? `(${selectedBatchCount})` : ''}`}
                    </button>
                    <button
                      type="button"
                      className={`ap3-mini-pill${batchReleasing ? ' is-active' : ''}`}
                      disabled={selectedBatchCount === 0 || busyKey !== null}
                      onClick={() => setBatchReleasing((v) => !v)}
                    >
                      {busyKey === 'batch:release' ? '放生中…' : '🌊 批量放生'}
                    </button>
                  </div>
                </div>
                {batchReleasing && selectedBatchCount > 0 && (
                  <div className="ap3-release-row">
                    <span>批量放生原因（同步进化水质）：</span>
                    {RELEASE_REASON_TAGS.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className="ap3-reason-chip"
                        disabled={busyKey !== null}
                        onClick={() => void handleBatchRelease(tag)}
                      >
                        {tag}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {activeFilterAngler && (
              <div className="ap3-filter-bar">
                <AgentMascotAvatar
                  mascot={activeFilterAngler.mascot}
                  fallbackSeed={activeFilterAngler.agentId || activeFilterAngler.id}
                  size={18}
                />
                <span>
                  只看 <strong>{activeFilterAngler.name}</strong> 钓起的鱼（{activeList.length} 条）
                </span>
                <button type="button" className="ap3-link-btn" onClick={() => setAnglerFilterId(null)}>
                  查看全部
                </button>
              </div>
            )}

            {activeList.length === 0 ? (
              <div className="ap3-empty">
                <p>
                  {activeFilterAngler
                    ? `「${activeFilterAngler.name}」在此分类下暂无鱼获。`
                    : fishTab === 'hooked'
                      ? needsSetup
                        ? '填完上方项目与主题即可开竿，也可以直接点击大海里的空白沙洲新建池塘。'
                        : '当前水面没有待提竿鱼，点右上角「🎣 抛竿」派钓手出海！'
                      : fishTab === 'kept'
                        ? '鱼篓暂无资产，把高价值鱼获收入鱼篓吧。'
                        : '暂无放生样本。'}
                </p>
                {fishTab === 'hooked' && state.fish.length === 0 && (
                  <button type="button" className="ap3-btn" disabled={busyKey === 'preset'} onClick={() => void handlePreset()}>
                    ✨ 投放体验示例鱼
                  </button>
                )}
              </div>
            ) : (
              <div className="ap3-fish-list">
                {activeList.map((fish, idx) => {
                  const rarity = RARITY_META[fish.rarity]
                  const isSel = selectedFishPath === fish.path
                  const showRel = releasingPath === fish.path
                  const ownerAngler =
                    (fish.anglerId ? activeAnglers.find((a) => a.id === fish.anglerId) : undefined) ??
                    (fish.agentId ? activeAnglers.find((a) => a.agentId === fish.agentId) : undefined)
                  const ownerAgent = fish.agentId ? state.agents.find((a) => a.id === fish.agentId) : undefined
                  const ownerName = ownerAngler?.name || fish.anglerName || ownerAgent?.title
                  const ownerMascot = ownerAngler?.mascot ?? ownerAgent?.mascot
                  const ownerColor = ownerAngler?.outfitColor
                  return (
                    <article
                      key={fish.path}
                      ref={(el) => {
                        if (el) cardRefs.current.set(fish.path, el)
                        else cardRefs.current.delete(fish.path)
                      }}
                      className={`ap3-fish-card${isSel ? ' is-selected' : ''}`}
                      style={{ borderLeftColor: rarity.color }}
                      onClick={() => setSelectedFishPath(isSel ? null : fish.path)}
                    >
                      <div className="ap3-fish-head">
                        <div className="ap3-fish-tags">
                          {fishTab === 'hooked' && fish.state === 'hooked' && (
                            <input
                              type="checkbox"
                              className="ap3-fish-check"
                              aria-label={`选择「${fish.title}」`}
                              checked={batchSelectedPaths.has(fish.path)}
                              onClick={(e) => e.stopPropagation()}
                              onChange={() => {
                                setBatchSelectedPaths((prev) => {
                                  const next = new Set(prev)
                                  if (next.has(fish.path)) next.delete(fish.path)
                                  else next.add(fish.path)
                                  return next
                                })
                              }}
                            />
                          )}
                          {fishTab === 'hooked' && <span className="ap3-num">#{idx + 1}</span>}
                          <span style={{ color: rarity.color, fontWeight: 600 }}>{rarity.label}</span>
                          <span>{fish.species}</span>
                          <span>{fish.weight}斤</span>
                          {fish.version > 1 && <span className="is-cyan">v{fish.version}</span>}
                        </div>
                        <button
                          type="button"
                          className="ap3-link-btn"
                          onClick={(e) => {
                            e.stopPropagation()
                            revealRecordInWorkbench(fish.collection, fish.recordId)
                          }}
                        >
                          原页 ↗
                        </button>
                      </div>
                      <div className="ap3-fish-title">{fish.title}</div>
                      <p className={`ap3-fish-summary${isSel ? ' is-expanded' : ''}`}>{fish.summary}</p>

                      {isSel && Object.keys(fish.payload).length > 0 && (
                        <div className="ap3-payload-list">
                          {Object.entries(fish.payload).map(([k, v]) => (
                            <div key={k}>
                              <span>{k}：</span>
                              <strong>{v}</strong>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="ap3-fish-meta">
                        {ownerName && (
                          <button
                            type="button"
                            className="ap3-fish-owner-chip"
                            style={ownerColor ? { borderColor: `${ownerColor}66` } : undefined}
                            onClick={(e) => {
                              e.stopPropagation()
                              if (ownerAngler) {
                                setAnglerFilterId((prev) => (prev === ownerAngler.id ? null : ownerAngler.id))
                              } else if (fish.agentId) {
                                openAgentSession(fish.agentId)
                              }
                            }}
                            title={ownerAngler ? `由「${ownerName}」钓起 — 点击筛选该钓手鱼获` : `由「${ownerName}」钓起`}
                          >
                            <AgentMascotAvatar
                              mascot={ownerMascot}
                              fallbackSeed={fish.agentId || fish.anglerId || ownerName}
                              size={15}
                            />
                            <span>{ownerName}</span>
                          </button>
                        )}
                        <span>{fish.sourceLabel}</span>
                        <span>{FISH_STATE_LABEL[fish.state]}</span>
                        {fish.releaseReason && <span className="is-warn">放生：{fish.releaseReason}</span>}
                      </div>

                      {fish.state !== 'released' && (() => {
                        const isKeeping = busyKey === `keep:${fish.path}`
                        const isReleasing = busyKey === `release:${fish.path}`
                        const isExporting = busyKey === `export:${fish.path}`
                        const isDivingModal = busyKey === `modal:${fish.path}` && actionModal?.mode === 'dig_deeper'
                        const isFeedingModal = busyKey === `modal:${fish.path}` && actionModal?.mode === 'feed_to_pond'
                        return (
                          <div className="ap3-actions" onClick={(e) => e.stopPropagation()}>
                            {fish.state === 'hooked' && (
                              <button
                                type="button"
                                className={`ap3-act is-keep${isKeeping ? ' is-busy' : ''}`}
                                disabled={busyKey !== null}
                                onClick={() => void handleQuickKeep(fish)}
                              >
                                {isKeeping ? '入篓中…' : '留进鱼篓'}
                              </button>
                            )}
                            <button
                              type="button"
                              className={`ap3-act is-rel${showRel ? ' is-open' : ''}${isReleasing ? ' is-busy' : ''}`}
                              disabled={busyKey !== null}
                              onClick={() => setReleasingPath(showRel ? null : fish.path)}
                            >
                              {isReleasing ? '放生中…' : '放生'}
                            </button>
                            <button
                              type="button"
                              className={`ap3-act${isDivingModal ? ' is-busy' : ''}`}
                              disabled={fish.state === 'diving' || busyKey !== null}
                              onClick={() => setActionModal({ mode: 'dig_deeper', fish })}
                            >
                              {isDivingModal ? '深潜中…' : '深挖'}
                            </button>
                            {ponds.length > 1 && (
                              <button
                                type="button"
                                className={`ap3-act${isFeedingModal ? ' is-busy' : ''}`}
                                disabled={busyKey !== null}
                                onClick={() => setActionModal({ mode: 'feed_to_pond', fish })}
                              >
                                {isFeedingModal ? '投喂中…' : '投喂下游'}
                              </button>
                            )}
                            <button
                              type="button"
                              className={`ap3-act${isExporting ? ' is-busy' : ''}`}
                              disabled={busyKey !== null}
                              title="导出 Markdown"
                              onClick={() => void handleExportMd(fish)}
                            >
                              {isExporting ? '导出中…' : 'MD'}
                            </button>
                          </div>
                        )
                      })()}

                      {showRel && (
                        <div className="ap3-rel-bar" onClick={(e) => e.stopPropagation()}>
                          {RELEASE_REASON_TAGS.map((tag) => (
                            <button
                              key={tag}
                              type="button"
                              className="ap3-rel-pill"
                              disabled={busyKey !== null}
                              onClick={() => void handleQuickRelease(fish, tag)}
                            >
                              {tag}
                            </button>
                          ))}
                        </div>
                      )}
                    </article>
                  )
                })}
              </div>
            )}

            <div className="ap3-box">
              <strong>🌱 丢灵感 / 挂鱼饵</strong>
              <input className="ap3-input" value={seedName} onChange={(e) => setSeedName(e.target.value)} placeholder="鱼饵名称（可选）" />
              <textarea className="ap3-input" rows={2} value={seedInput} onChange={(e) => setSeedInput(e.target.value)} placeholder="输入一个想重点深挖的细分方向…" />
              <div className="ap3-btn-row">
                <button type="button" className="ap3-btn" style={{ flex: 1 }} disabled={!seedInput.trim()} onClick={() => void handleDropSeedBait(false)}>
                  挂上鱼钩
                </button>
                <button type="button" className="ap3-btn is-primary" style={{ flex: 1 }} disabled={!seedInput.trim()} onClick={() => void handleDropSeedBait(true)}>
                  挂饵并抛竿
                </button>
              </div>
              {pondBaits.length > 0 && (
                <select className="ap3-input" value={activePond.angler.activeBaitId ?? ''} onChange={(e) => void handleEquipBait(e.target.value)}>
                  <option value="">（无特定鱼饵 · 按池塘主题探索）</option>
                  {pondBaits.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}（用{b.timesUsed} · 留{b.fishKept}）
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="ap3-box">
              <strong>🧪 水质偏好与数据源</strong>
              <p className="ap3-muted">{activePond.waterMemory.tasteProfile || '留/放鱼获后会自动沉淀池主品味并屏蔽同类杂鱼。'}</p>
              {activePond.waterMemory.antiPatterns.length > 0 && (
                <div className="ap3-chip-row">
                  {activePond.waterMemory.antiPatterns.slice(0, 6).map((a) => (
                    <span key={a.reasonTag} className="ap3-anti-chip">
                      过滤 {a.reasonTag} ×{a.hitCount}
                    </span>
                  ))}
                </div>
              )}
              {activePond.sources.length > 0 && (
                <div className="ap3-src-mini">
                  {activePond.sources.map((s) => (
                    <div key={s.id}>
                      {SOURCE_KIND_META[s.kind].icon} {s.name}：{s.target}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </aside>
      )}

      {pondModal && (
        <PondModal
          initialPond={pondModal.mode === 'edit' ? activePond : null}
          initialCloneSourceId={pondModal.mode === 'create' ? pondModal.cloneSourceId : null}
          presetMapPos={pondModal.mode === 'create' ? pondModal.mapPos : null}
          allPonds={ponds}
          agents={state?.agents ?? []}
          saving={busyKey === 'save-pond' || busyKey === 'delete-pond'}
          onClose={() => setPondModal(null)}
          onSave={handleSavePond}
          onDelete={pondModal.mode === 'edit' ? handleDeletePond : undefined}
        />
      )}

      {actionModal && (
        <DeepDiveModal
          mode={actionModal.mode}
          fish={actionModal.fish}
          ponds={ponds}
          defaultTargetPondId={activePond?.downstreamPondId ?? null}
          busy={busyKey === `modal:${actionModal.fish.path}`}
          onClose={() => setActionModal(null)}
          onConfirm={handleConfirmModalAction}
        />
      )}
    </div>
  )
}

export const WORLD3D_STYLES = `
.ap3-root {
  position: relative;
  width: 100%;
  height: 100vh;
  height: 100dvh;
  max-height: 100%;
  overflow: hidden;
  background: #0a466e;
  font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", sans-serif;
  color: #f6f1e3;
  user-select: none;
}
.ap3-world-wrap, .ap3-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
}
.ap3-labels-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
}

.ap3-world-tag {
  position: absolute;
  top: 0;
  left: 0;
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  background: rgba(14, 46, 43, 0.92);
  border: 1px solid rgba(246, 241, 227, 0.30);
  color: #f7f1e1;
  font-size: 12px;
  cursor: pointer;
  box-shadow: 0 6px 18px rgba(4, 24, 34, 0.34);
  white-space: nowrap;
  will-change: transform;
  transition: border-color .15s, background .15s, opacity .15s;
}
.ap3-world-tag:hover { background: rgba(22, 68, 62, 0.95); border-color: #fde68a; }
.ap3-world-tag.is-selected { border-color: #fde047; background: rgba(20, 66, 58, 0.94); box-shadow: 0 0 0 2px rgba(253, 224, 71, 0.22), 0 8px 20px rgba(4, 24, 34, 0.38); }
.ap3-world-tag.is-setup { border-color: rgba(251, 191, 36, 0.72); }
.ap3-pin-name { font-size: 12px; font-weight: 600; color: #fffaf0; }
.ap3-pin-anglers { padding: 1px 6px; border-radius: 999px; background: rgba(45, 212, 191, 0.22); border: 1px solid rgba(94, 234, 212, 0.35); color: #ccfbf1; font-size: 10.5px; font-weight: 600; }
.ap3-pin-crown { font-size: 12px; line-height: 1; filter: drop-shadow(0 0 4px rgba(251, 191, 36, 0.7)); }
.ap3-pin-warn { padding: 1px 6px; border-radius: 999px; background: rgba(245, 158, 11, 0.28); border: 1px solid rgba(251, 191, 36, 0.5); color: #fde68a; font-size: 10px; font-weight: 600; }
.ap3-world-tag.is-landmark { border-color: rgba(251, 191, 36, 0.45); background: rgba(16, 48, 52, 0.94); }
.ap3-world-tag.is-construction { border-color: rgba(250, 204, 21, 0.72); background: rgba(48, 36, 14, 0.93); }
.ap3-pin-open { padding: 1px 6px; border-radius: 999px; background: rgba(16, 185, 129, 0.25); color: #6ee7b7; font-size: 10px; font-weight: 600; }
.ap3-pin-wip { padding: 1px 6px; border-radius: 999px; background: rgba(250, 204, 21, 0.24); border: 1px solid rgba(250, 204, 21, 0.5); color: #fef08a; font-size: 10px; font-weight: 600; }
.ap3-biu-blob-logo { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.ap3-nav-sep { width: 1px; height: 16px; background: rgba(247, 241, 225, 0.2); margin: 0 2px; }

/* BIU 全球筹备钓场专属明信片 & 勘探蓝图卡（严格零 backdrop-filter） */
.ap3-district-card {
  position: absolute;
  top: 64px;
  right: 14px;
  width: 372px;
  max-width: calc(100vw - 28px);
  max-height: calc(100vh - 82px);
  max-height: calc(100dvh - 82px);
  overflow-y: auto;
  z-index: 26;
  border-radius: 16px;
  background: rgba(10, 31, 36, 0.96);
  border: 1.5px solid rgba(251, 191, 36, 0.42);
  box-shadow: 0 18px 46px rgba(3, 18, 28, 0.56);
  color: #f8fafc;
}
.ap3-district-card.is-construction { border-color: rgba(250, 204, 21, 0.62); }
.ap3-district-head {
  padding: 10px 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-bottom: 1px solid rgba(247, 241, 225, 0.12);
}
.ap3-district-title { display: flex; align-items: center; gap: 9px; min-width: 0; }
.ap3-district-emoji { font-size: 21px; line-height: 1; flex-shrink: 0; }
.ap3-district-title strong { display: block; font-size: 13.5px; color: #fffaf0; line-height: 1.2; }
.ap3-district-title small { display: block; font-size: 10.5px; color: #9fd4c5; margin-top: 2px; }
.ap3-mini-pill.is-return-home {
  flex-shrink: 0;
  background: rgba(16, 185, 129, 0.22);
  border-color: rgba(52, 211, 153, 0.52);
  color: #d1fae5;
  font-weight: 600;
}
.ap3-mini-pill.is-return-home:hover {
  background: rgba(16, 185, 129, 0.36);
  color: #ffffff;
}
.ap3-district-body { padding: 8px 12px 10px; display: flex; flex-direction: column; gap: 6px; }

/* 区域气候地貌 & 驻场穿搭 & 专属船只徽章区（900px 视口零裁切紧凑布局） */
.ap3-fishery-badges {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}
.ap3-fishery-badge {
  padding: 5px 8px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.055);
  border: 1px solid rgba(110, 231, 183, 0.28);
  display: flex;
  flex-direction: column;
  gap: 1.5px;
  min-width: 0;
}
.ap3-fishery-badge.is-climate-full {
  grid-column: 1 / -1;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 9px;
}
.ap3-fishery-badge.is-outfit {
  border-color: rgba(251, 191, 36, 0.34);
  background: rgba(251, 191, 36, 0.08);
}
.ap3-fishery-badge.is-boat {
  border-color: rgba(56, 189, 248, 0.38);
  background: rgba(14, 165, 233, 0.11);
}
.ap3-fishery-badge span { font-size: 9.8px; color: #94b8ae; font-weight: 600; flex-shrink: 0; }
.ap3-fishery-badge strong {
  font-size: 11px;
  color: #fffaf0;
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 当地特色鱼种预览 & 旅游伴手礼 */
.ap3-fishery-section {
  padding: 7px 9px;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.045);
  border: 1px solid rgba(247, 241, 225, 0.12);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ap3-fishery-section > strong {
  font-size: 11px;
  color: #fde68a;
  letter-spacing: 0.01em;
}
.ap3-fishery-fish-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ap3-fishery-fish-item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 7px;
  border-radius: 7px;
  background: rgba(7, 25, 31, 0.66);
  border: 1px solid rgba(125, 211, 252, 0.18);
}
.ap3-fishery-fish-emoji { font-size: 15px; line-height: 1; flex-shrink: 0; }
.ap3-fishery-fish-text { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.ap3-fishery-fish-text em { font-style: normal; font-size: 11.2px; font-weight: 600; color: #f0f9ff; line-height: 1.2; }
.ap3-fishery-fish-text small { font-size: 10px; color: #94c5b8; line-height: 1.2; }

.ap3-fishery-decor-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}
.ap3-fishery-decor-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 7px;
  border-radius: 7px;
  background: rgba(16, 48, 52, 0.72);
  border: 1px solid rgba(253, 230, 138, 0.24);
  font-size: 10.6px;
  color: #fef3c7;
}
.ap3-fishery-decor-chip em {
  font-style: normal;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ap3-wip-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 9px;
  border-radius: 9px;
  background: repeating-linear-gradient(-45deg, rgba(250, 204, 21, 0.16), rgba(250, 204, 21, 0.16) 8px, rgba(15, 23, 42, 0.45) 8px, rgba(15, 23, 42, 0.45) 16px);
  border: 1px solid rgba(250, 204, 21, 0.45);
  font-size: 11.5px;
  color: #fef08a;
}
.ap3-wip-bar { height: 6px; border-radius: 999px; background: rgba(255, 255, 255, 0.1); overflow: hidden; }
.ap3-wip-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #f59e0b, #facc15); }
.ap3-open-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  border-radius: 10px;
  background: rgba(16, 185, 129, 0.18);
  border: 1px solid rgba(52, 211, 153, 0.36);
  font-size: 12px;
  color: #a7f3d0;
}
.ap3-builder-quote {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 6px 9px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.06);
  font-size: 11px;
  color: #fef3c7;
}
.ap3-builder-quote p { margin: 0; line-height: 1.38; }
.ap3-district-desc {
  margin: 0;
  font-size: 11px;
  line-height: 1.42;
  color: #cbd5e1;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.ap3-blueprint-box {
  padding: 7px 10px;
  border-radius: 9px;
  background: rgba(14, 165, 233, 0.1);
  border: 1px solid rgba(56, 189, 248, 0.25);
  font-size: 10.8px;
}
.ap3-blueprint-box strong { display: block; margin-bottom: 4px; color: #bae6fd; }
.ap3-blueprint-box ul { margin: 0; padding-left: 15px; display: flex; flex-direction: column; gap: 2.5px; color: #e2e8f0; line-height: 1.36; }
.ap3-town-stats { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; }
.ap3-town-stats > div {
  padding: 7px 9px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(247, 241, 225, 0.1);
  display: flex;
  justify-content: space-between;
  font-size: 11.5px;
}
.ap3-town-stats span { color: #94a3b8; }
.ap3-town-stats strong { color: #fef9e7; }
.ap3-guild-agents { display: flex; flex-direction: column; gap: 6px; font-size: 11.5px; color: #bae6fd; }
.ap3-guild-list { display: flex; flex-wrap: wrap; gap: 6px; }
.ap3-guild-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid rgba(56, 189, 248, 0.34);
  background: rgba(14, 116, 144, 0.24);
  color: #f0f9ff;
  font-size: 11px;
  cursor: pointer;
}
.ap3-guild-chip:hover { border-color: #fde68a; background: rgba(14, 116, 144, 0.45); }
.ap3-guild-chip small { color: #7dd3fc; font-size: 10px; }
.ap3-district-ops { display: flex; gap: 8px; }
.ap3-district-ops .ap3-btn { flex: 1; }
.ap3-district-quickjump {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 11px;
  color: #94a3b8;
  padding-top: 8px;
  border-top: 1px solid rgba(247, 241, 225, 0.12);
}
.ap3-quickjump-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.ap3-quickjump-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}
.ap3-quickjump-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 8px;
  border-radius: 9px;
  border: 1px solid rgba(247, 241, 225, 0.18);
  background: rgba(255, 255, 255, 0.06);
  color: #e6f2ed;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color .14s, background .14s, color .14s;
}
.ap3-quickjump-chip:hover {
  border-color: #fde047;
  background: rgba(253, 224, 71, 0.16);
  color: #fffbeb;
}
.ap3-quickjump-chip em {
  font-style: normal;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 3D 活体钓手头顶「名字 + 实时动作」标牌（无毛玻璃，零合成开销） */
.ap3-angler-badge {
  position: absolute;
  top: 0;
  left: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px 3px 7px;
  border-radius: 999px;
  background: rgba(10, 34, 38, 0.92);
  border: 1px solid rgba(148, 224, 205, 0.42);
  color: #ecfdf5;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  box-shadow: 0 4px 14px rgba(4, 20, 28, 0.42);
  will-change: transform;
  transition: opacity .15s, border-color .15s;
}
.ap3-angler-badge:hover { border-color: #fde68a; background: rgba(18, 62, 56, 0.96); }
.ap3-angler-badge-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
  box-shadow: 0 0 6px currentColor;
}
.ap3-angler-badge-name {
  font-size: 11px;
  font-weight: 600;
  color: #f8fafc;
  max-width: 84px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ap3-angler-badge-act {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.1);
  color: #ccfbf1;
}
.ap3-angler-badge.is-searching, .ap3-angler-badge.is-casting { border-color: #38bdf8; }
.ap3-angler-badge.is-searching .ap3-angler-badge-act,
.ap3-angler-badge.is-casting .ap3-angler-badge-act { background: rgba(56, 189, 248, 0.24); color: #e0f2fe; }
.ap3-angler-badge.is-biting { border-color: #f97316; background: rgba(68, 28, 16, 0.92); }
.ap3-angler-badge.is-biting .ap3-angler-badge-act { background: rgba(249, 115, 22, 0.3); color: #ffedd5; }
.ap3-angler-badge.is-legendary { border-color: #fbbf24; background: rgba(88, 52, 12, 0.95); box-shadow: 0 0 12px rgba(251, 191, 36, 0.45); }
.ap3-angler-badge.is-legendary .ap3-angler-badge-act { background: rgba(251, 191, 36, 0.28); color: #fef08a; }
.ap3-angler-badge.is-resting { border-color: rgba(148, 163, 184, 0.45); }
.ap3-angler-badge.is-resting .ap3-angler-badge-act { color: #cbd5e1; }

.ap3-decor-toggle { padding: 7px 12px; font-size: 12px; cursor: pointer; color: #fef3c7; }
.ap3-decor-toggle:hover { background: rgba(26, 74, 67, 0.96); border-color: rgba(253, 224, 71, 0.55); }
.ap3-decor-toggle.is-active { background: linear-gradient(135deg, #d97706, #b45309); border-color: #fde68a; color: #fffbeb; font-weight: 600; }

/* 底部海岛装扮道具坞（纯半透深松绿底色，无 backdrop-filter，保 60fps） */
.ap3-decor-dock {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  width: min(920px, calc(100vw - 28px));
  z-index: 26;
  border-radius: 16px;
  padding: 10px 12px 12px;
  background: rgba(11, 34, 36, 0.95);
  border: 1px solid rgba(253, 224, 71, 0.36);
  box-shadow: 0 18px 44px rgba(3, 18, 26, 0.55);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ap3-decor-dock-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.ap3-decor-dock-title { display: flex; align-items: center; gap: 10px; }
.ap3-decor-dock-title strong { font-size: 13px; color: #fef9e7; }
.ap3-decor-prog { font-size: 11px; color: #a7f3d0; padding: 2px 8px; border-radius: 999px; background: rgba(16, 185, 129, 0.16); border: 1px solid rgba(52, 211, 153, 0.3); }
.ap3-decor-slots-bar { display: flex; align-items: center; gap: 5px; }
.ap3-slot-chip {
  min-width: 30px;
  height: 26px;
  padding: 0 6px;
  border-radius: 8px;
  border: 1px solid rgba(247, 241, 225, 0.22);
  background: rgba(255, 255, 255, 0.06);
  color: #cbd5e1;
  font-size: 11px;
  cursor: pointer;
}
.ap3-slot-chip.is-filled { border-color: rgba(251, 191, 36, 0.45); background: rgba(251, 191, 36, 0.14); color: #fef3c7; }
.ap3-slot-chip.is-active { border-color: #fde047; background: rgba(253, 224, 71, 0.26); color: #fff; box-shadow: 0 0 0 2px rgba(253, 224, 71, 0.25); }
.ap3-decor-actions { display: flex; align-items: center; gap: 6px; }
.ap3-mini-pill.is-done { background: #16a34a; border-color: #4ade80; color: #fff; }
.ap3-mini-pill.is-add { background: rgba(16, 185, 129, 0.24); border-color: rgba(52, 211, 153, 0.5); color: #d1fae5; }
.ap3-mini-pill:disabled { opacity: 0.45; cursor: not-allowed; }
.ap3-decor-cats { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ap3-decor-cat-btn {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid rgba(247, 241, 225, 0.16);
  background: rgba(255, 255, 255, 0.05);
  color: #cbd5e1;
  font-size: 11.5px;
  cursor: pointer;
}
.ap3-decor-cat-btn.is-active { background: rgba(247, 241, 225, 0.18); border-color: #fde68a; color: #fff; font-weight: 600; }
.ap3-decor-tip { margin-left: auto; font-size: 11px; color: #94a3b8; }
.ap3-decor-items {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(148px, 1fr));
  gap: 8px;
  max-height: 158px;
  overflow-y: auto;
  padding-right: 2px;
}
.ap3-decor-card {
  text-align: left;
  padding: 8px 9px;
  border-radius: 11px;
  border: 1px solid rgba(247, 241, 225, 0.16);
  background: rgba(18, 50, 52, 0.85);
  color: #f8fafc;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: border-color .14s, background .14s;
}
.ap3-decor-card:hover:not(:disabled) { border-color: #fde68a; background: rgba(24, 68, 68, 0.95); }
.ap3-decor-card.is-equipped { border-color: #34d399; background: rgba(16, 72, 64, 0.92); }
.ap3-decor-card.is-locked { opacity: 0.58; cursor: not-allowed; }
.ap3-decor-card-head { display: flex; align-items: center; gap: 6px; font-size: 12px; }
.ap3-decor-emoji { font-size: 16px; line-height: 1; }
.ap3-decor-card p { margin: 0; font-size: 10.5px; line-height: 1.35; color: #cbd5e1; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ap3-decor-badge { margin-top: auto; font-size: 10px; font-weight: 600; }
.ap3-decor-badge.is-free { color: #6ee7b7; }
.ap3-decor-badge.is-lock { color: #fcd34d; }

/* 抽屉内：驻岛钓手编队卡片 */
.ap3-roster-card {
  padding: 10px;
  border-radius: 12px;
  background: rgba(18, 52, 54, 0.72);
  border: 1px solid rgba(110, 231, 183, 0.22);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ap3-roster-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; color: #ecfdf5; }
.ap3-roster-list { display: flex; flex-direction: column; gap: 6px; }
.ap3-roster-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 10px;
  background: rgba(7, 25, 29, 0.56);
  border: 1px solid rgba(247, 241, 225, 0.1);
  transition: border-color .14s, background .14s;
}
.ap3-roster-row.is-filterable { cursor: pointer; }
.ap3-roster-row.is-filterable:hover { border-color: rgba(110, 231, 183, 0.42); background: rgba(12, 38, 42, 0.78); }
.ap3-roster-row.is-selected { border-color: #fde047; background: rgba(20, 56, 54, 0.88); }
.ap3-mascot-avatar {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.ap3-mascot-busy-dot {
  position: absolute;
  right: -1px;
  bottom: -1px;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: #34d399;
  border: 1.5px solid #092024;
  box-shadow: 0 0 6px rgba(52, 211, 153, 0.85);
}
.ap3-roster-info { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 2px; }
.ap3-roster-name { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; font-size: 12px; font-weight: 600; color: #f8fafc; }
.ap3-roster-title { max-width: 102px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ap3-roster-fish-cnt {
  padding: 0 5px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(110, 231, 183, 0.4);
  color: #e2f8f3;
}
.ap3-filter-bar {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 9px;
  border-radius: 9px;
  background: rgba(253, 224, 71, 0.1);
  border: 1px solid rgba(253, 224, 71, 0.34);
  font-size: 11.5px;
  color: #fef3c7;
}
.ap3-filter-bar span { flex: 1; min-width: 0; }
.ap3-fish-owner-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px 1px 4px;
  border-radius: 999px;
  border: 1px solid rgba(148, 224, 205, 0.34);
  background: rgba(16, 52, 54, 0.72);
  color: #e2f8f3;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
}
.ap3-fish-owner-chip:hover { border-color: #fde68a; background: rgba(24, 72, 70, 0.9); }
.ap3-roster-info small { font-size: 10.5px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ap3-phase-pill { padding: 1px 6px; border-radius: 999px; font-size: 10px; font-weight: 600; background: rgba(148, 163, 184, 0.2); color: #e2e8f0; }
.ap3-phase-pill.is-active { background: rgba(56, 189, 248, 0.24); color: #bae6fd; }
.ap3-phase-pill.is-biting { background: rgba(249, 115, 22, 0.3); color: #fed7aa; }
.ap3-phase-pill.is-warn { background: rgba(245, 158, 11, 0.28); color: #fde68a; }
.ap3-phase-pill.is-rest { background: rgba(100, 116, 139, 0.28); color: #cbd5e1; }
.ap3-roster-ops { display: flex; align-items: center; gap: 4px; }
.ap3-tiny-btn {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  border: 1px solid rgba(247, 241, 225, 0.2);
  background: rgba(255, 255, 255, 0.08);
  color: #f8fafc;
  font-size: 11px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.ap3-tiny-btn:hover:not(:disabled) { border-color: #fde68a; background: rgba(255, 255, 255, 0.16); }
.ap3-tiny-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.ap3-tiny-btn.is-rm:hover:not(:disabled) { border-color: #f87171; color: #fca5a5; }

/* 空沙洲极简 28×28 '+' 翡翠玻璃圆钮，悬停丝滑展开为 '+ 开凿新池塘'，彻底杜绝杂乱大横幅 */
.ap3-slot-pin {
  position: absolute;
  top: 0;
  left: 0;
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 999px;
  background: rgba(14, 70, 64, 0.90);
  border: 1px solid rgba(110, 231, 183, 0.65);
  color: #ecfdf5;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  box-shadow: 0 5px 14px rgba(4, 24, 34, 0.3);
  white-space: nowrap;
  overflow: hidden;
  will-change: transform;
  transition: padding .18s ease, background .18s ease, border-color .18s ease, opacity .15s;
}
.ap3-slot-plus {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  flex-shrink: 0;
  line-height: 1;
}
.ap3-slot-label {
  max-width: 0;
  opacity: 0;
  overflow: hidden;
  font-size: 11.5px;
  font-weight: 600;
  color: #fef3c7;
  transition: max-width .2s ease, opacity .16s ease, margin .18s ease;
}
.ap3-slot-pin:hover {
  padding: 0 11px 0 4px;
  background: rgba(20, 92, 82, 0.94);
  border-color: #fde68a;
}
.ap3-slot-pin:hover .ap3-slot-label {
  max-width: 92px;
  opacity: 1;
  margin-left: 2px;
}

.ap3-tag-dot { width: 7px; height: 7px; border-radius: 999px; flex-shrink: 0; }
.ap3-tag-count { padding: 1px 6px; border-radius: 999px; background: rgba(0, 0, 0, 0.28); font-size: 10.5px; color: #d1fae5; }
.ap3-tag-count.is-full { background: rgba(245, 158, 11, 0.32); color: #fde68a; }

.ap3-hud-top {
  position: absolute;
  top: 12px;
  left: 14px;
  right: 14px;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  pointer-events: none;
}
.ap3-hud-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
  pointer-events: none;
}
.ap3-hud-left > * { pointer-events: auto; }
.ap3-hud-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  pointer-events: none;
}
.ap3-hud-right > * { pointer-events: auto; }
.ap3-brand-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 11px;
  border-radius: 999px;
  background: rgba(16, 50, 46, 0.93);
  border: 1px solid rgba(247, 241, 225, 0.24);
  box-shadow: 0 8px 24px rgba(5, 25, 36, 0.26);
  flex-shrink: 0;
}
.ap3-brand-text { display: flex; flex-direction: column; }
.ap3-brand-pill strong { display: block; font-size: 12px; line-height: 1.15; color: #f7f1e1; }
.ap3-brand-pill small { display: block; font-size: 9.5px; color: #9fd4c5; }

.ap3-nav-pill {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 999px;
  background: rgba(16, 50, 46, 0.92);
  border: 1px solid rgba(247, 241, 225, 0.22);
  box-shadow: 0 8px 24px rgba(5, 25, 36, 0.24);
  color: #f7f1e1;
}
.ap3-pond-strip {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
}
.ap3-pond-scroll {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.ap3-pond-scroll::-webkit-scrollbar { display: none; }
.ap3-pond-btn-name {
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ap3-nav-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px;
  border-radius: 999px;
  border: none;
  background: transparent;
  color: #d7e8e2;
  font-size: 12px;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: all .14s;
}
.ap3-nav-btn.ap3-icon-only { padding: 5px 8px; font-size: 13px; line-height: 1; }
.ap3-nav-btn.is-muted { opacity: 0.65; }
.ap3-nav-btn:hover { background: rgba(255, 255, 255, 0.12); color: #fff; }
.ap3-nav-btn.is-active { background: rgba(247, 241, 225, 0.18); color: #fff; font-weight: 600; }
.ap3-nav-btn.is-create { color: #fde68a; font-weight: 600; }
.ap3-nav-btn.is-first-pond {
  padding: 5px 12px;
  background: linear-gradient(135deg, rgba(245, 158, 11, 0.28), rgba(16, 185, 129, 0.26));
  border: 1px solid rgba(253, 224, 71, 0.56);
  color: #fef08a;
  font-weight: 700;
}
.ap3-nav-btn.is-first-pond:hover {
  background: linear-gradient(135deg, rgba(245, 158, 11, 0.42), rgba(16, 185, 129, 0.38));
  border-color: #fde047;
  color: #fffbeb;
}
.ap3-mini-num { font-size: 10.5px; opacity: .8; }
.ap3-mini-num.is-full {
  opacity: 1;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.3);
  border: 1px solid rgba(251, 191, 36, 0.6);
  color: #fde68a;
  font-weight: 700;
}

.ap3-cta-pill {
  padding: 6px 13px;
  border-radius: 999px;
  border: 1px solid rgba(254, 243, 199, 0.45);
  background: linear-gradient(135deg, #259687, #167a72);
  color: #fffdf7;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: 0 8px 22px rgba(6, 36, 40, 0.32);
}
.ap3-cta-pill:hover:not(:disabled) { filter: brightness(1.08); }
.ap3-cta-pill:disabled { opacity: .55; cursor: not-allowed; }
.ap3-cta-pill.is-amber { background: linear-gradient(135deg, #d97706, #c2641a); }
.ap3-cta-pill.is-warn { background: rgba(180, 98, 22, 0.9); }
.ap3-cta-pill.is-autofish {
  background: linear-gradient(135deg, #0d9488, #0f766e);
  border-color: #6ee7b7;
  box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.28), 0 8px 22px rgba(6, 36, 40, 0.36);
}

.ap3-drawer-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 11px;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}
.ap3-drawer-toggle:hover, .ap3-drawer-toggle.is-active { background: rgba(26, 74, 67, 0.94); border-color: rgba(253, 224, 71, 0.42); }

.ap3-toast {
  position: absolute;
  bottom: 22px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 40;
  max-width: min(560px, calc(100vw - 32px));
  padding: 8px 15px;
  border-radius: 18px;
  background: rgba(17, 46, 44, 0.94);
  border: 1px solid rgba(253, 224, 71, 0.48);
  color: #fef9e7;
  font-size: 12.5px;
  line-height: 1.4;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: center;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.36);
}
.ap3-toast.is-error {
  background: rgba(68, 18, 24, 0.96);
  border-color: rgba(248, 113, 113, 0.72);
  color: #fee2e2;
}
.ap3-center-banner {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  z-index: 30;
  padding: 14px 20px;
  border-radius: 14px;
  background: rgba(16, 48, 45, 0.92);
  border: 1px solid rgba(247, 241, 225, 0.24);
  font-size: 13px;
}

.ap3-drawer {
  position: absolute;
  top: 62px;
  right: 14px;
  bottom: 14px;
  width: 374px;
  max-width: calc(100vw - 28px);
  z-index: 25;
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  background: rgba(11, 32, 35, 0.95);
  border: 1px solid rgba(247, 241, 225, 0.22);
  box-shadow: 0 18px 46px rgba(3, 20, 28, 0.46);
  overflow: hidden;
  user-select: text;
}
.ap3-drawer-head {
  flex-shrink: 0;
  padding: 12px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-bottom: 1px solid rgba(247, 241, 225, 0.12);
}
.ap3-drawer-title { display: flex; align-items: center; gap: 9px; min-width: 0; }
.ap3-drawer-title strong { display: block; font-size: 14px; color: #fffaf0; }
.ap3-drawer-title small { display: block; font-size: 11px; color: #a7c7be; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 210px; }

.ap3-metrics-row {
  flex-shrink: 0;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid rgba(247, 241, 225, 0.1);
}
.ap3-metrics-row > div, .ap3-angler-chip {
  padding: 5px 7px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.06);
  display: flex;
  flex-direction: column;
  gap: 1px;
  text-align: left;
  border: 1px solid transparent;
  color: #f7f1e1;
}
.ap3-metrics-row span { font-size: 10px; color: #9fc0b7; }
.ap3-metrics-row strong { font-size: 12px; font-weight: 600; }
.ap3-metrics-row > div.is-full,
.ap3-metric-buoy.is-full {
  background: rgba(245, 158, 11, 0.18);
  border-color: rgba(251, 191, 36, 0.58);
}
.ap3-metrics-row > div.is-full span,
.ap3-metrics-row > div.is-full strong,
.ap3-metric-buoy.is-full span,
.ap3-metric-buoy.is-full strong {
  color: #fde68a;
}
.ap3-full-banner {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 11px;
  border-radius: 10px;
  background: rgba(245, 158, 11, 0.16);
  border: 1px solid rgba(251, 191, 36, 0.55);
  color: #fef3c7;
  font-size: 11.5px;
  line-height: 1.45;
}
.ap3-full-banner-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.ap3-full-banner-text strong {
  color: #fde68a;
  font-size: 12px;
}
.ap3-mini-pill.is-warn {
  flex-shrink: 0;
  background: rgba(245, 158, 11, 0.28);
  border-color: rgba(251, 191, 36, 0.65);
  color: #fef08a;
  font-weight: 600;
}
.ap3-angler-chip { cursor: pointer; border-color: rgba(253, 224, 71, 0.25); }
.ap3-angler-chip:hover { background: rgba(255, 255, 255, 0.12); }

.ap3-drawer-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ap3-setup-box, .ap3-box {
  flex-shrink: 0;
  padding: 11px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.055);
  border: 1px solid rgba(247, 241, 225, 0.14);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.ap3-setup-box { border-color: rgba(253, 224, 71, 0.36); background: rgba(232, 184, 109, 0.12); }
.ap3-setup-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 12.5px; }

.ap3-input {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid rgba(247, 241, 225, 0.18);
  background: rgba(7, 22, 24, 0.72);
  color: #f7f1e1;
  font-size: 12px;
  font-family: inherit;
}
.ap3-input:focus { outline: none; border-color: #fde68a; }
.ap3-check-row { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: #d7e8e2; cursor: pointer; }

.ap3-btn-row { display: flex; gap: 6px; align-items: center; }
.ap3-btn { padding: 6px 10px; border-radius: 8px; border: 1px solid rgba(247, 241, 225, 0.18); background: rgba(255, 255, 255, 0.07); color: #f7f1e1; font-size: 12px; cursor: pointer; }
.ap3-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.14); }
.ap3-btn:disabled { opacity: .45; cursor: not-allowed; }
.ap3-btn.is-primary { background: #248f82; border-color: #3cc0b0; font-weight: 600; }
.ap3-mini-pill { padding: 4px 9px; border-radius: 999px; border: 1px solid rgba(247, 241, 225, 0.22); background: rgba(255, 255, 255, 0.08); color: #f7f1e1; font-size: 11.5px; cursor: pointer; }
.ap3-icon-btn { background: none; border: none; color: #b5d2c9; cursor: pointer; font-size: 14px; padding: 3px 6px; }
.ap3-icon-btn:hover { color: #fff; }
.ap3-link-btn { background: none; border: none; padding: 0; color: #fde68a; font-size: 11.5px; cursor: pointer; }
.ap3-link-btn:hover { text-decoration: underline; }
.is-danger-link { color: #fca5a5 !important; }

.ap3-subtabs { flex-shrink: 0; display: flex; align-items: center; gap: 5px; }
.ap3-subtab { padding: 4px 9px; border-radius: 8px; border: 1px solid transparent; background: transparent; color: #a7c7be; font-size: 12px; cursor: pointer; }
.ap3-subtab.is-active { background: rgba(255, 255, 255, 0.12); border-color: rgba(247, 241, 225, 0.18); color: #fff; font-weight: 600; }
.ap3-subtab span { margin-left: 3px; opacity: .8; font-size: 11px; }

.ap3-empty { padding: 16px 12px; border-radius: 10px; border: 1px dashed rgba(247, 241, 225, 0.2); font-size: 12px; color: #b7d3ca; display: flex; flex-direction: column; gap: 8px; }
.ap3-empty p { margin: 0; line-height: 1.5; }

.ap3-fish-list { display: flex; flex-direction: column; gap: 8px; }
.ap3-fish-card { flex-shrink: 0; padding: 10px 11px; border-radius: 10px; background: rgba(8, 25, 28, 0.72); border: 1px solid rgba(247, 241, 225, 0.12); border-left: 3px solid #38bdf8; display: flex; flex-direction: column; gap: 6px; cursor: pointer; }
.ap3-fish-card.is-selected { border-color: #fde047; background: rgba(15, 44, 46, 0.9); }
.ap3-fish-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 11px; color: #a7c7be; }
.ap3-fish-tags { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ap3-num { padding: 0 5px; border-radius: 4px; background: rgba(253, 224, 71, 0.2); color: #fef08a; font-weight: 700; }
.is-cyan { color: #7dd3fc; }
.is-warn { color: #fde68a; }
.ap3-fish-title { font-size: 13px; font-weight: 600; color: #fffaf0; line-height: 1.38; }
.ap3-fish-summary { margin: 0; font-size: 11.8px; color: #bed6ce; line-height: 1.48; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ap3-fish-summary.is-expanded { display: block; color: #edf6f2; }
.ap3-payload-list { display: flex; flex-direction: column; gap: 4px; padding: 6px 8px; border-radius: 7px; background: rgba(255, 255, 255, 0.05); font-size: 11.5px; }
.ap3-payload-list span { color: #94b8ae; }
.ap3-payload-list strong { color: #f7f1e1; font-weight: 500; }
.ap3-fish-meta { display: flex; gap: 8px; flex-wrap: wrap; font-size: 11px; color: #8cb2a7; }
.ap3-actions { display: flex; gap: 5px; flex-wrap: wrap; }
.ap3-act { padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(247, 241, 225, 0.16); background: rgba(255, 255, 255, 0.05); color: #e6f2ed; font-size: 11.5px; cursor: pointer; }
.ap3-act:hover:not(:disabled) { background: rgba(255, 255, 255, 0.14); color: #fff; }
.ap3-act:disabled, .ap3-rel-pill:disabled { opacity: 0.45; cursor: not-allowed; }
.ap3-act.is-busy { opacity: 0.72; }
.ap3-act.is-keep { background: rgba(36, 143, 130, 0.34); border-color: rgba(60, 192, 176, 0.55); color: #a7f3d0; font-weight: 600; }
.ap3-act.is-rel.is-open, .ap3-act.is-rel:hover:not(:disabled) { background: rgba(224, 108, 101, 0.25); border-color: rgba(248, 113, 113, 0.5); color: #fecaca; }
.ap3-rel-bar { display: flex; gap: 5px; flex-wrap: wrap; padding-top: 2px; }
.ap3-rel-pill { padding: 2px 8px; border-radius: 999px; border: 1px solid rgba(248, 113, 113, 0.45); background: rgba(127, 29, 29, 0.35); color: #fecaca; font-size: 11px; cursor: pointer; }
.ap3-rel-pill:hover:not(:disabled) { background: rgba(220, 38, 38, 0.55); color: #fff; }

.ap3-muted { margin: 0; font-size: 11.5px; color: #a7c7be; line-height: 1.45; }
.ap3-chip-row { display: flex; gap: 5px; flex-wrap: wrap; }
.ap3-anti-chip { padding: 2px 7px; border-radius: 6px; background: rgba(239, 68, 68, 0.18); color: #fecaca; font-size: 11px; }
.ap3-src-mini { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: #b7d3ca; }

.ap-modal-backdrop { position: fixed; inset: 0; z-index: 80; background: rgba(4, 18, 22, 0.78); display: flex; align-items: center; justify-content: center; padding: 16px; }
.ap-modal { width: min(660px, 94vw); max-height: 86vh; max-height: 86dvh; display: flex; flex-direction: column; border-radius: 16px; background: #102a2c; border: 1px solid rgba(247, 241, 225, 0.22); box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55); overflow: hidden; color: #f7f1e1; }
.ap-modal.is-compact { width: min(460px, 94vw); }
.ap-modal-head, .ap-modal-foot { padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid rgba(247, 241, 225, 0.12); }
.ap-modal-foot { border-bottom: none; border-top: 1px solid rgba(247, 241, 225, 0.12); }
.ap-modal-head h3 { margin: 0; font-size: 14.5px; }
.ap-modal-body { padding: 14px 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 11px; }
.ap-section-box { padding: 11px 12px; border-radius: 10px; background: rgba(253, 224, 71, 0.08); border: 1px solid rgba(253, 224, 71, 0.26); display: flex; flex-direction: column; gap: 8px; }
.ap-section-title { font-size: 12px; font-weight: 600; color: #fde68a; }
.ap-field { display: flex; flex-direction: column; gap: 4px; }
.ap-field label { font-size: 11.5px; color: #b7d3ca; }
.ap-field input, .ap-field textarea, .ap-field select { width: 100%; box-sizing: border-box; padding: 7px 9px; border-radius: 8px; border: 1px solid rgba(247, 241, 225, 0.18); background: rgba(7, 22, 24, 0.8); color: #f7f1e1; font-size: 12.5px; font-family: inherit; }
.ap-field-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.ap-btn-row { display: flex; gap: 6px; align-items: center; }
.ap-btn { padding: 6px 12px; border-radius: 8px; border: 1px solid rgba(247, 241, 225, 0.2); background: rgba(255, 255, 255, 0.08); color: #f7f1e1; font-size: 12.5px; cursor: pointer; }
.ap-btn.is-primary { background: #248f82; border-color: #3cc0b0; font-weight: 600; }
.ap-btn.is-danger { background: rgba(220, 38, 38, 0.22); border-color: rgba(248, 113, 113, 0.45); color: #fecaca; }
.ap-mini-btn { padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(247, 241, 225, 0.2); background: rgba(255, 255, 255, 0.06); color: #e6f2ed; font-size: 11px; cursor: pointer; }
.ap-icon-btn { background: none; border: none; color: #b7d3ca; cursor: pointer; font-size: 14px; }
.ap-tpl-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.ap-tpl-btn { padding: 9px 10px; border-radius: 9px; border: 1px solid rgba(247, 241, 225, 0.14); background: rgba(255, 255, 255, 0.04); color: #f7f1e1; text-align: left; cursor: pointer; display: flex; flex-direction: column; gap: 3px; }
.ap-tpl-btn span { font-size: 11px; color: #a7c7be; }
.ap-tpl-btn.is-active { border-color: #fde68a; background: rgba(253, 224, 71, 0.14); }
.ap-row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
.ap-row-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 9px; }
.ap-source-list { display: flex; flex-direction: column; gap: 6px; }
.ap-source-edit-row { display: flex; gap: 6px; align-items: center; }
.ap-hint-inline { font-size: 11.5px; color: #a7c7be; padding: 6px 8px; border-radius: 7px; background: rgba(255, 255, 255, 0.04); }
.ap-color-row { display: flex; gap: 8px; align-items: center; height: 32px; }
.ap-color-dot { width: 20px; height: 20px; border-radius: 999px; border: 2px solid transparent; cursor: pointer; }
.ap-color-dot.is-active { border-color: #fff; transform: scale(1.12); }
.ap-quote-box { padding: 9px 11px; border-radius: 9px; background: rgba(255, 255, 255, 0.05); border-left: 3px solid #fde68a; display: flex; flex-direction: column; gap: 3px; font-size: 12.5px; }
.ap-quote-box span { font-size: 11px; color: #a7c7be; }
.ap-checkbox-row { display: flex !important; flex-direction: row !important; align-items: center; gap: 6px; font-size: 12px; color: #e6f2ed !important; cursor: pointer; }
.ap-checkbox-row input { width: auto; }

/* 可点击品牌胶囊与地图/返回导航 */
.ap3-brand-pill.is-clickable {
  cursor: pointer;
  text-align: left;
  transition: border-color .15s, background .15s;
}
.ap3-brand-pill.is-clickable:hover {
  border-color: rgba(253, 224, 71, 0.58);
  background: rgba(20, 62, 58, 0.96);
}
.ap3-nav-btn.is-map {
  background: rgba(253, 224, 71, 0.16);
  color: #fef08a;
  font-weight: 600;
}
.ap3-nav-btn.is-map:hover {
  background: rgba(253, 224, 71, 0.28);
  color: #fffbeb;
}
.ap3-nav-btn.is-back {
  background: rgba(52, 211, 153, 0.18);
  color: #a7f3d0;
  font-weight: 600;
}
.ap3-nav-btn.is-back:hover {
  background: rgba(52, 211, 153, 0.3);
  color: #ecfdf5;
}
.ap3-scene-crumb {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 600;
  color: #fef9e7;
}
.ap3-scene-crumb em {
  font-style: normal;
  font-size: 10.5px;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(250, 204, 21, 0.22);
  border: 1px solid rgba(250, 204, 21, 0.45);
  color: #fde047;
}

/* 第一视角开船按钮 & 底部掌舵轻提示条（零 backdrop-filter，保 60fps） */
.ap3-boat-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 11px;
  font-size: 12px;
  font-weight: 600;
  color: #bae6fd;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color .15s, background .15s, color .15s;
}
.ap3-boat-toggle:hover {
  background: rgba(14, 72, 92, 0.96);
  border-color: rgba(125, 211, 252, 0.65);
  color: #ffffff;
}
.ap3-boat-toggle.is-active {
  background: linear-gradient(135deg, #0284c7, #0369a1);
  border-color: #7dd3fc;
  color: #f0f9ff;
  box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.3), 0 8px 20px rgba(3, 24, 38, 0.45);
}
.ap3-boat-helm-hud {
  position: absolute;
  left: 50%;
  bottom: 18px;
  transform: translateX(-50%);
  z-index: 24;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  max-width: calc(100vw - 260px);
  padding: 7px 12px 7px 15px;
  border-radius: 999px;
  background: rgba(8, 32, 42, 0.94);
  border: 1.5px solid rgba(125, 211, 252, 0.58);
  color: #e0f2fe;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  box-shadow: 0 12px 30px rgba(2, 16, 28, 0.52);
}

/* 左下角环球垂钓缩略世界小地图卡片（严格零 backdrop-filter，锁定 60fps） */
@keyframes ap3MiniPulse {
  0% { transform: translate(-50%, -50%) scale(0.72); opacity: 0.92; }
  70% { transform: translate(-50%, -50%) scale(1.65); opacity: 0; }
  100% { transform: translate(-50%, -50%) scale(1.65); opacity: 0; }
}
@keyframes ap3BlobBob {
  0%, 100% { transform: translate(-50%, -58%) translateY(0px); }
  50% { transform: translate(-50%, -58%) translateY(-3px); }
}
.ap3-minimap-card {
  position: absolute;
  left: 14px;
  bottom: 14px;
  z-index: 22;
  width: 224px;
  padding: 0;
  border-radius: 15px;
  overflow: hidden;
  border: 2px solid rgba(253, 230, 138, 0.52);
  background: rgba(9, 32, 42, 0.96);
  box-shadow: 0 14px 34px rgba(3, 16, 26, 0.58);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  text-align: left;
  transition: transform .16s ease, border-color .16s ease, box-shadow .16s ease;
}
.ap3-minimap-card:hover {
  transform: translateY(-2px);
  border-color: #fde047;
  box-shadow: 0 18px 40px rgba(3, 18, 28, 0.7);
}
.ap3-minimap-card:hover .ap3-minimap-img {
  transform: scale(1.04);
}
.ap3-minimap-sea {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  background: #0d4b63;
}
.ap3-minimap-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  transition: transform .25s ease;
}
.ap3-minimap-dot {
  position: absolute;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  transform: translate(-50%, -50%);
  border: 1.5px solid #fffbeb;
  box-shadow: 0 0 7px rgba(254, 240, 138, 0.85);
  pointer-events: none;
}
.ap3-minimap-dot.is-open {
  width: 8px;
  height: 8px;
  background: #34d399;
  box-shadow: 0 0 8px rgba(52, 211, 153, 0.95);
}
.ap3-minimap-pulse {
  position: absolute;
  width: 22px;
  height: 22px;
  border-radius: 999px;
  border: 2.5px solid #fef08a;
  box-shadow: 0 0 10px rgba(250, 204, 21, 0.75);
  pointer-events: none;
  animation: ap3MiniPulse 1.8s ease-out infinite;
}
.ap3-minimap-avatar {
  position: absolute;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  filter: drop-shadow(0 2px 4px rgba(3, 18, 28, 0.7));
  animation: ap3BlobBob 1.7s ease-in-out infinite;
}
.ap3-minimap-compass {
  position: absolute;
  left: 6px;
  top: 5px;
  font-size: 12px;
  line-height: 1;
  filter: drop-shadow(0 1px 3px rgba(0, 0, 0, 0.65));
  pointer-events: none;
}
.ap3-minimap-fish-dot {
  position: absolute;
  top: 5px;
  right: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(180, 83, 9, 0.95);
  border: 1px solid rgba(254, 240, 138, 0.8);
  color: #fffbeb;
  font-size: 10px;
  font-weight: 700;
  box-shadow: 0 3px 8px rgba(0, 0, 0, 0.4);
}
.ap3-minimap-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 9px;
  background: rgba(10, 35, 42, 0.98);
  border-top: 1px solid rgba(253, 230, 138, 0.22);
}
.ap3-minimap-loc {
  font-size: 11px;
  font-weight: 700;
  color: #fffaf0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ap3-minimap-open-pill {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(253, 224, 71, 0.22);
  color: #fde047;
}

/* 手绘真实世界全景航海图弹窗（BIU 环球垂钓航海图 · 零 backdrop-filter） */
.ap3-wmap-backdrop {
  background: rgba(4, 18, 28, 0.82);
}
.ap3-wmap-shell {
  width: min(980px, 95vw);
  max-height: 94vh;
  max-height: 94dvh;
  border-radius: 22px;
  background: #08232d;
  border: 2px solid rgba(253, 230, 138, 0.44);
  box-shadow: 0 32px 84px rgba(2, 12, 24, 0.82);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  color: #f7f1e1;
}
.ap3-wmap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 18px;
  background: linear-gradient(180deg, rgba(12, 42, 50, 0.98), rgba(8, 30, 38, 0.98));
  border-bottom: 1px solid rgba(253, 230, 138, 0.2);
}
.ap3-wmap-title {
  display: flex;
  align-items: center;
  gap: 10px;
}
.ap3-wmap-emblem { display: inline-flex; align-items: center; }
.ap3-wmap-title h3 { margin: 0; font-size: 15px; color: #fffaf0; letter-spacing: 0.02em; }
.ap3-wmap-title p { margin: 2px 0 0; font-size: 11px; color: #9fd4c5; }
.ap3-wmap-zoom-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 999px;
  background: rgba(4, 18, 26, 0.88);
  border: 1px solid rgba(253, 230, 138, 0.28);
  flex-shrink: 0;
}
.ap3-wmap-zoom-btn {
  padding: 5px 12px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: transparent;
  color: #cbd5e1;
  font-size: 11.8px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
  transition: background .15s ease, color .15s ease, border-color .15s ease;
}
.ap3-wmap-zoom-btn:hover {
  background: rgba(255, 255, 255, 0.08);
  color: #ffffff;
}
.ap3-wmap-zoom-btn.is-active {
  background: linear-gradient(135deg, #0f766e, #0d9488);
  border-color: rgba(253, 224, 71, 0.72);
  color: #fffdf5;
  box-shadow: 0 4px 14px rgba(4, 24, 34, 0.45);
}
.ap3-wmap-legend {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.ap3-wmap-leg {
  font-size: 11px;
  font-weight: 700;
  padding: 3px 9px;
  border-radius: 999px;
}
.ap3-wmap-leg.is-open {
  background: rgba(16, 185, 129, 0.24);
  border: 1px solid rgba(52, 211, 153, 0.55);
  color: #a7f3d0;
}
.ap3-wmap-leg.is-wip {
  background: rgba(245, 158, 11, 0.22);
  border: 1px solid rgba(251, 191, 36, 0.5);
  color: #fde68a;
}
.ap3-wmap-leg.is-fog {
  background: rgba(241, 245, 249, 0.2);
  border: 1px solid rgba(226, 232, 240, 0.58);
  color: #f8fafc;
}

.ap3-wmap-canvas {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  max-height: 56vh;
  max-height: 56dvh;
  overflow: hidden;
  user-select: none;
  background: #0a3c56;
}
.ap3-wmap-art {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.ap3-wmap-vignette {
  position: absolute;
  inset: 0;
  pointer-events: none;
  box-shadow: inset 0 0 38px rgba(2, 14, 26, 0.52);
}

/* 透明发光钓场热区：露出手绘真实地标，悬停亮起柔和光环 + 错位停靠的精巧游戏彩带 */
.ap3-wmap-hotspot {
  position: absolute;
  transform: translate(-50%, -50%);
  width: 72px;
  height: 72px;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  overflow: visible;
  z-index: 3;
}
.ap3-wmap-hotspot.is-hero {
  width: 88px;
  height: 88px;
  z-index: 4;
}
.ap3-wmap-hotspot:hover,
.ap3-wmap-hotspot:focus-visible {
  outline: none;
  z-index: 12;
}
.ap3-wmap-halo {
  position: absolute;
  inset: 4px;
  border-radius: 999px;
  border: 2.5px solid rgba(254, 240, 138, 0.25);
  background: radial-gradient(circle, rgba(254, 240, 138, 0.22) 0%, rgba(254, 240, 138, 0) 70%);
  opacity: 0.35;
  transform: scale(0.92);
  transition: opacity .18s ease, transform .18s ease, border-color .18s ease;
  pointer-events: none;
}
.ap3-wmap-hotspot:hover .ap3-wmap-halo,
.ap3-wmap-hotspot:focus-visible .ap3-wmap-halo {
  opacity: 1;
  transform: scale(1.08);
  border-color: rgba(254, 240, 138, 0.92);
}
.ap3-wmap-hotspot.is-here .ap3-wmap-halo {
  opacity: 0.9;
  border-color: rgba(110, 231, 183, 0.9);
  background: radial-gradient(circle, rgba(110, 231, 183, 0.24) 0%, rgba(110, 231, 183, 0) 72%);
}

/* 活蹦乱跳的「我在这里」果冻小 Biu 头像定位针 */
@keyframes ap3PinFloat {
  0%, 100% { transform: translateX(-50%) translateY(0px); }
  50% { transform: translateX(-50%) translateY(-5px); }
}
@keyframes ap3PinFloatSide {
  0%, 100% { transform: translateY(-50%) translateX(0px); }
  50% { transform: translateY(-50%) translateX(4px); }
}
.ap3-wmap-here-avatar {
  position: absolute;
  bottom: calc(50% + 22px);
  left: 50%;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px 2px 3px;
  border-radius: 999px;
  background: rgba(254, 249, 195, 0.98);
  border: 2px solid #0f766e;
  color: #134e4a;
  font-size: 10.5px;
  font-weight: 800;
  white-space: nowrap;
  box-shadow: 0 6px 16px rgba(4, 24, 34, 0.5);
  animation: ap3PinFloat 1.8s ease-in-out infinite;
  pointer-events: none;
  z-index: 6;
}
.ap3-wmap-hotspot.is-hero .ap3-wmap-here-avatar {
  bottom: auto;
  top: 50%;
  left: auto;
  right: calc(50% + 36px);
  animation: ap3PinFloatSide 1.8s ease-in-out infinite;
}
.ap3-wmap-hotspot.is-here-below .ap3-wmap-here-avatar {
  bottom: auto;
  top: calc(50% + 24px);
}
.ap3-wmap-hotspot.is-here-side .ap3-wmap-here-avatar {
  bottom: auto;
  top: 50%;
  left: calc(50% + 28px);
  animation: ap3PinFloatSide 1.8s ease-in-out infinite;
}
.ap3-wmap-here-avatar em { font-style: normal; }

/* 轻巧紧凑游戏风地标名牌（贴靠手绘地标外侧，绝不遮挡鸟居/灯塔/教堂/水榭） */
.ap3-wmap-ribbon {
  position: absolute;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3.5px 9px;
  border-radius: 999px;
  border: 1.8px solid #fffbeb;
  box-shadow: 0 6px 18px rgba(4, 20, 32, 0.52);
  white-space: nowrap;
  transition: transform .16s ease, box-shadow .16s ease, border-color .16s ease;
  z-index: 5;
}
.ap3-wmap-hotspot.is-dock-bottom .ap3-wmap-ribbon {
  top: calc(50% + 21px);
  left: 50%;
  transform: translateX(-50%);
}
.ap3-wmap-hotspot.is-hero.is-dock-bottom .ap3-wmap-ribbon {
  top: calc(50% + 26px);
}
.ap3-wmap-hotspot.is-dock-bottom-left .ap3-wmap-ribbon {
  top: calc(50% + 20px);
  right: 16%;
  left: auto;
  transform: none;
}
.ap3-wmap-hotspot.is-dock-bottom-right .ap3-wmap-ribbon {
  top: calc(50% + 20px);
  left: 16%;
  transform: none;
}
.ap3-wmap-hotspot.is-dock-top-left .ap3-wmap-ribbon {
  bottom: calc(50% + 20px);
  right: 16%;
  left: auto;
  transform: none;
}
.ap3-wmap-hotspot.is-dock-top-right .ap3-wmap-ribbon {
  bottom: calc(50% + 20px);
  left: 16%;
  transform: none;
}
.ap3-wmap-hotspot.is-dock-bottom:hover .ap3-wmap-ribbon,
.ap3-wmap-hotspot.is-dock-bottom:focus-visible .ap3-wmap-ribbon {
  transform: translateX(-50%) translateY(-2px) scale(1.05);
  border-color: #fde047;
  box-shadow: 0 10px 24px rgba(4, 20, 32, 0.66);
}
.ap3-wmap-hotspot.is-dock-bottom-left:hover .ap3-wmap-ribbon,
.ap3-wmap-hotspot.is-dock-bottom-left:focus-visible .ap3-wmap-ribbon,
.ap3-wmap-hotspot.is-dock-bottom-right:hover .ap3-wmap-ribbon,
.ap3-wmap-hotspot.is-dock-bottom-right:focus-visible .ap3-wmap-ribbon,
.ap3-wmap-hotspot.is-dock-top-left:hover .ap3-wmap-ribbon,
.ap3-wmap-hotspot.is-dock-top-left:focus-visible .ap3-wmap-ribbon,
.ap3-wmap-hotspot.is-dock-top-right:hover .ap3-wmap-ribbon,
.ap3-wmap-hotspot.is-dock-top-right:focus-visible .ap3-wmap-ribbon {
  transform: translateY(-2px) scale(1.05);
  border-color: #fde047;
  box-shadow: 0 10px 24px rgba(4, 20, 32, 0.66);
}
.ap3-wmap-ribbon.is-open {
  background: linear-gradient(135deg, #0f766e, #065f46);
  border-color: #fef08a;
  color: #fffdf5;
  padding: 4.5px 11px;
}
.ap3-wmap-ribbon.is-wip {
  background: linear-gradient(135deg, rgba(16, 42, 54, 0.96), rgba(10, 28, 38, 0.96));
  border-color: rgba(253, 230, 138, 0.86);
  color: #fffaf0;
}
.ap3-wmap-halo.is-fog {
  border-style: dashed;
  border-color: rgba(241, 245, 249, 0.65);
  background: radial-gradient(circle, rgba(248, 250, 252, 0.34) 0%, rgba(241, 245, 249, 0) 72%);
  opacity: 0.72;
}
.ap3-wmap-hotspot.is-selected-fog .ap3-wmap-halo.is-fog {
  opacity: 1;
  border-color: #ffffff;
  transform: scale(1.08);
}
.ap3-wmap-ribbon.is-fog {
  background: rgba(241, 245, 249, 0.93);
  border-color: rgba(255, 255, 255, 0.96);
  color: #1e293b;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.42);
}
.ap3-wmap-hotspot.is-selected-fog .ap3-wmap-ribbon.is-fog {
  border-color: #fde047;
  background: #ffffff;
}
.ap3-wmap-r-flag { font-size: 13px; line-height: 1; }
.ap3-wmap-ribbon strong { font-size: 11.5px; letter-spacing: 0.01em; }
.ap3-wmap-badge {
  font-size: 10px;
  font-weight: 800;
  padding: 1px 6px;
  border-radius: 999px;
  white-space: nowrap;
}
.ap3-wmap-badge.is-open {
  background: #fde047;
  color: #14532d;
}
.ap3-wmap-badge.is-wip {
  background: rgba(245, 158, 11, 0.28);
  border: 1px solid rgba(253, 224, 71, 0.6);
  color: #fde68a;
}
.ap3-wmap-badge.is-fog {
  background: rgba(148, 163, 184, 0.24);
  border: 1px solid rgba(100, 116, 139, 0.42);
  color: #334155;
}
.ap3-wmap-preview-head .ap3-wmap-badge.is-fog {
  background: rgba(241, 245, 249, 0.2);
  border-color: rgba(226, 232, 240, 0.52);
  color: #f8fafc;
}
.ap3-wmap-pond-chip {
  font-size: 10px;
  font-weight: 800;
  padding: 1px 6px;
  border-radius: 999px;
  background: #fde047;
  color: #14532d;
  white-space: nowrap;
}
.ap3-wmap-fish-chip {
  font-size: 10px;
  font-weight: 800;
  padding: 1px 6px;
  border-radius: 999px;
  background: #f97316;
  color: #fffbeb;
}

/* 底部悬停旅行明信片简报栏 */
.ap3-wmap-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 18px 14px;
  background: rgba(8, 29, 37, 0.98);
  border-top: 1px solid rgba(253, 230, 138, 0.24);
  overflow-y: auto;
}
.ap3-wmap-preview-info {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ap3-wmap-preview-head {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  font-size: 13.5px;
}
.ap3-wmap-preview-flag { font-size: 15px; line-height: 1; }
.ap3-wmap-preview-head strong { color: #fffaf0; }
.ap3-wmap-coord-pill {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 8px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.16);
  border: 1px solid rgba(148, 163, 184, 0.34);
  color: #cbd5e1;
  font-variant-numeric: tabular-nums;
}
.ap3-wmap-stat-inline {
  font-size: 11px;
  color: #a7f3d0;
  margin-left: 2px;
}
.ap3-wmap-meta-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ap3-wmap-meta-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(247, 241, 225, 0.18);
  color: #e2e8f0;
}
.ap3-wmap-meta-pill.is-biome {
  background: rgba(20, 72, 76, 0.56);
  color: #d1fae5;
}
.ap3-wmap-meta-pill.is-outfit {
  background: rgba(245, 158, 11, 0.14);
  border-color: rgba(251, 191, 36, 0.38);
  color: #fef3c7;
}
.ap3-wmap-meta-pill.is-boat {
  background: rgba(14, 165, 233, 0.16);
  border-color: rgba(56, 189, 248, 0.44);
  color: #e0f2fe;
}
.ap3-wmap-fog-unlock {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 6px 10px;
  border-radius: 10px;
  background: rgba(241, 245, 249, 0.1);
  border: 1px dashed rgba(226, 232, 240, 0.45);
  font-size: 11.5px;
  color: #cbd5e1;
}
.ap3-wmap-fog-unlock strong { color: #fef08a; }
.ap3-wmap-foot-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}
.ap3-wmap-desc {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.42;
  color: #cbd5e1;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.ap3-wmap-postcard-rows {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ap3-wmap-chip-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}
.ap3-wmap-group-label {
  font-size: 10.5px;
  font-weight: 700;
  color: #94b8ae;
  margin-right: 2px;
}
.ap3-wmap-fish-tag {
  font-size: 10.5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(56, 189, 248, 0.15);
  border: 1px solid rgba(56, 189, 248, 0.34);
  color: #bae6fd;
}
.ap3-wmap-decor-tag {
  font-size: 10.5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(251, 191, 36, 0.13);
  border: 1px solid rgba(251, 191, 36, 0.34);
  color: #fef3c7;
}
.ap3-wmap-go {
  flex-shrink: 0;
  padding: 10px 16px !important;
  font-size: 12.5px !important;
  border-radius: 12px !important;
  font-weight: 700;
}
.ap3-wmap-go.is-here-btn {
  background: rgba(16, 185, 129, 0.24);
  border-color: rgba(52, 211, 153, 0.58);
  color: #a7f3d0;
}

/* 跨钓场旅游登机牌 + 彩色落地邮戳仪式横幅（严格零 backdrop-filter） */
@keyframes ap3VoyageArrive {
  0% { transform: translateY(-10px) scale(0.96); opacity: 0; }
  14% { transform: translateY(0) scale(1); opacity: 1; }
  88% { transform: translateY(0) scale(1); opacity: 1; }
  100% { transform: translateY(-6px) scale(0.98); opacity: 0; }
}
.ap3-voyage-toast {
  position: absolute;
  top: 66px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 36;
  pointer-events: none;
  max-width: calc(100vw - 28px);
}
.ap3-voyage-card {
  display: inline-flex;
  align-items: center;
  gap: 14px;
  padding: 10px 16px 10px 18px;
  border-radius: 16px;
  background: rgba(9, 34, 42, 0.96);
  border: 1.5px solid rgba(253, 224, 71, 0.78);
  box-shadow: 0 18px 44px rgba(2, 14, 24, 0.62);
  color: #fffdf7;
  animation: ap3VoyageArrive 2.4s ease forwards;
}
.ap3-voyage-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.ap3-voyage-title {
  font-size: 13.5px;
  font-weight: 800;
  color: #fffaf0;
  letter-spacing: 0.015em;
  white-space: nowrap;
}
.ap3-voyage-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11px;
  color: #a7d7ca;
}
.ap3-voyage-divider {
  width: 0;
  align-self: stretch;
  border-left: 1.5px dashed rgba(247, 241, 225, 0.28);
}
.ap3-voyage-stamp {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1px;
  padding: 5px 10px;
  border-radius: 10px;
  border: 2px solid #34d399;
  background: rgba(255, 255, 255, 0.05);
  transform: rotate(-5deg);
  flex-shrink: 0;
  white-space: nowrap;
}
.ap3-voyage-stamp strong {
  font-size: 11.5px;
  font-weight: 800;
  letter-spacing: 0.02em;
}
.ap3-voyage-stamp span {
  font-size: 8.5px;
  font-weight: 700;
  letter-spacing: 0.12em;
  opacity: 0.86;
}

/* 窄屏响应式布局：防止 HUD、抽屉与底部提示条裁切或重叠 */
@media (max-width: 860px) {
  .ap3-brand-text small, .ap3-hide-narrow { display: none; }
  .ap3-hud-top {
    top: 8px;
    left: 8px;
    right: 8px;
    gap: 6px;
    flex-wrap: wrap;
  }
  .ap3-hud-left {
    gap: 6px;
    flex: 1 1 220px;
  }
  .ap3-hud-right {
    gap: 4px;
    margin-left: auto;
  }
  .ap3-brand-pill {
    padding: 4px 8px;
    gap: 5px;
  }
  .ap3-pond-btn-name {
    max-width: 68px;
  }
  .ap3-cta-pill {
    padding: 5px 10px;
    font-size: 11.5px;
  }
  .ap3-drawer,
  .ap3-district-card {
    top: 96px;
    right: 8px;
    left: 8px;
    width: auto;
    max-width: none;
    bottom: 10px;
  }
  .ap3-district-card {
    bottom: auto;
    max-height: calc(100vh - 114px);
    max-height: calc(100dvh - 114px);
  }
  .ap3-hud-bottom {
    bottom: 8px;
    max-width: calc(100vw - 16px);
    padding: 5px 10px;
    font-size: 10.5px;
    line-height: 1.35;
    white-space: normal;
    text-align: center;
    border-radius: 14px;
  }
  .ap3-toast {
    bottom: 64px;
    max-width: calc(100vw - 24px);
  }
  .ap3-decor-dock {
    bottom: 8px;
    width: calc(100vw - 16px);
    padding: 8px 10px;
  }
  .ap3-minimap-card {
    left: 8px;
    bottom: 8px;
    width: 170px;
  }
  .ap3-boat-helm-hud {
    bottom: 8px;
    max-width: calc(100vw - 16px);
    white-space: normal;
    text-align: center;
    border-radius: 14px;
    font-size: 11px;
  }
  .ap3-wmap-foot {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
  }
}

/* 3D 钓手头顶 & 列表金币消耗徽章（1 🪙 = 1,000 tokens） */
.ap3-angler-badge-coin {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.24);
  border: 1px solid rgba(251, 191, 36, 0.45);
  color: #fde68a;
  font-variant-numeric: tabular-nums;
}
.ap3-roster-coin {
  font-size: 10px;
  font-weight: 600;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.16);
  border: 1px solid rgba(251, 191, 36, 0.36);
  color: #fde68a;
  font-variant-numeric: tabular-nums;
}

/* 运行中停止按钮 & 原地 3 秒二次确认高亮 */
.ap3-cta-pill.is-stop {
  background: linear-gradient(135deg, #b91c1c, #991b1b);
  border-color: rgba(252, 165, 165, 0.65);
  color: #fef2f2;
  box-shadow: 0 0 0 2px rgba(248, 113, 113, 0.25), 0 8px 22px rgba(38, 10, 14, 0.42);
}
.ap3-tiny-btn.is-stop {
  border-color: rgba(248, 113, 113, 0.62);
  background: rgba(185, 28, 28, 0.32);
  color: #fecaca;
}
.ap3-tiny-btn.is-stop:hover:not(:disabled) {
  border-color: #f87171;
  background: rgba(220, 38, 38, 0.55);
  color: #fff;
}
.ap3-tiny-btn.is-confirming,
.ap3-mini-pill.is-confirming,
.ap3-link-btn.is-confirming,
.ap-btn.is-danger.is-confirming {
  border-color: #f87171 !important;
  background: rgba(220, 38, 38, 0.88) !important;
  color: #fff !important;
  padding-inline: 7px;
  width: auto;
  font-weight: 600;
}

/* 指标栏第 4 格：全岛实时运行状态 */
.ap3-metric-run.is-running {
  border-color: rgba(52, 211, 153, 0.48);
  background: rgba(16, 185, 129, 0.14);
}
.ap3-metric-run.is-running strong {
  color: #6ee7b7;
}

/* 稀有度快捷筛选条 + 批量入篓/批量放生工具栏 */
.ap3-rarity-bar {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.ap3-rarity-chip {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid rgba(247, 241, 225, 0.18);
  background: rgba(255, 255, 255, 0.05);
  color: #cbd5e1;
  font-size: 11px;
  cursor: pointer;
  transition: border-color .14s, background .14s, color .14s;
}
.ap3-rarity-chip:hover {
  border-color: rgba(253, 224, 71, 0.45);
  color: #fff;
}
.ap3-rarity-chip.is-active {
  background: rgba(247, 241, 225, 0.16);
  border-color: #fde68a;
  color: #fff;
  font-weight: 600;
}
.ap3-batch-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ap3-batch-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 9px;
  border-radius: 10px;
  background: rgba(14, 44, 46, 0.78);
  border: 1px solid rgba(110, 231, 183, 0.22);
}
.ap3-batch-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: #e2e8f0;
  cursor: pointer;
  user-select: none;
}
.ap3-batch-check input,
.ap3-fish-check {
  accent-color: #34d399;
  width: 14px;
  height: 14px;
  cursor: pointer;
  margin: 0;
  flex-shrink: 0;
}
.ap3-mini-pill.is-active {
  border-color: #fde68a;
  background: rgba(245, 158, 11, 0.25);
  color: #fef3c7;
}
.ap3-dive-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 11px;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  border-color: rgba(56, 224, 240, 0.42);
  background: rgba(8, 56, 74, 0.88);
  color: #cffafe;
}
.ap3-dive-toggle:hover {
  background: rgba(12, 78, 102, 0.94);
  border-color: rgba(103, 232, 249, 0.72);
  color: #ffffff;
}
.ap3-dive-toggle.is-active {
  background: linear-gradient(135deg, rgba(8, 145, 178, 0.94), rgba(13, 148, 136, 0.94));
  border-color: rgba(165, 243, 252, 0.85);
  color: #ffffff;
  box-shadow: 0 0 0 2px rgba(34, 211, 238, 0.28), 0 8px 22px rgba(4, 34, 48, 0.44);
}
.ap3-dive-mask {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 8;
  background: radial-gradient(
    ellipse at 50% 48%,
    rgba(24, 180, 210, 0) 56%,
    rgba(6, 78, 108, 0.22) 84%,
    rgba(3, 38, 58, 0.46) 100%
  );
  box-shadow: inset 0 0 42px rgba(103, 232, 249, 0.14);
}
.ap3-dive-hud {
  position: absolute;
  left: 50%;
  bottom: 18px;
  transform: translateX(-50%);
  z-index: 24;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  max-width: calc(100vw - 28px);
  padding: 7px 12px 7px 10px;
  border-radius: 999px;
  background: rgba(5, 38, 54, 0.90);
  border: 1px solid rgba(103, 232, 249, 0.45);
  box-shadow: 0 12px 30px rgba(2, 20, 32, 0.48);
  color: #ecfeff;
  font-size: 12px;
}
.ap3-dive-depth-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  background: rgba(34, 211, 238, 0.20);
  border: 1px solid rgba(103, 232, 249, 0.50);
  color: #a5f3fc;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.ap3-dive-hint {
  color: #cffafe;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ap3-mini-pill.is-dive-jump,
.ap3-mini-pill.is-surface {
  background: rgba(14, 116, 144, 0.38);
  border-color: rgba(103, 232, 249, 0.58);
  color: #ecfeff;
  font-weight: 600;
  white-space: nowrap;
}
.ap3-mini-pill.is-dive-jump:hover,
.ap3-mini-pill.is-surface:hover {
  background: rgba(8, 145, 178, 0.62);
  color: #ffffff;
}

/* 尊重系统减少动态效果偏好：停用无限循环动画（ap3MiniPulse / ap3BlobBob / ap3PinFloat）但保持所有元素可见 */
@media (prefers-reduced-motion: reduce) {
  .ap3-wmap-here-avatar,
  .ap3-minimap-pulse,
  .ap3-minimap-avatar,
  .ap3-voyage-card {
    animation: none;
  }
  .ap3-wmap-here-avatar {
    transform: translateX(-50%);
  }
  .ap3-wmap-hotspot.is-here-side .ap3-wmap-here-avatar {
    transform: translateY(-50%);
  }
  .ap3-minimap-pulse {
    transform: translate(-50%, -50%);
  }
  .ap3-minimap-avatar {
    transform: translate(-50%, -58%);
  }
  .ap3-world-tag,
  .ap3-angler-badge,
  .ap3-slot-pin,
  .ap3-slot-label,
  .ap3-nav-btn,
  .ap3-wmap-halo,
  .ap3-wmap-ribbon {
    transition: none;
  }
}
`
