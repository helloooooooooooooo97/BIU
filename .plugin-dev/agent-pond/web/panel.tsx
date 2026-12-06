/**
 * 灵池垂钓 · 全实时 Three.js 3D 热带珊瑚环礁工作台
 * - 全实时 3D 连续平滑地形 + 水深透明大洋着色器（浅海绿松石、日光焦散、双层海岸泡沫、16 点船尾 V 形浪花尾迹）
 * - 程序化 PBR 纹理岛屿建筑（渔港小屋、风车工坊、热带船坞、曲干椰林与水下珊瑚花园）+ 可 WASD 驾驶快艇
 * - Web Audio 程序化海洋声景与垂钓交互音效 + Nowsome 风极简深松绿胶囊 HUD + 完整 BIU 收菜抽屉
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  FISH_STATE_LABEL,
  RARITY_META,
  RELEASE_REASON_TAGS,
  SOURCE_KIND_META,
  type FishRecordView,
  type PondConfig,
  type PondMapPos,
  type PondStatePayload,
  type PondTemplateKey,
} from '../shared/types.ts'
import {
  actOnFishApi,
  addBaitApi,
  applyStarterPresetApi,
  castLineApi,
  clearHookedFishApi,
  deletePondApi,
  fetchPondState,
  openAgentSession,
  revealRecordInWorkbench,
  upsertPondApi,
} from './api.ts'
import { WORLD_MOODS, type WorldMood } from './atoll-layout.ts'
import { Atoll3DView, type Atoll3DViewHandle } from './atoll3d-view.tsx'
import { DeepDiveModal } from './modals/DeepDiveModal.tsx'
import { PondModal } from './modals/PondModal.tsx'
import { createPondAudioEngine, type PondAudioEngine } from './pond-audio.ts'

type FishTab = 'hooked' | 'kept' | 'released'
const MOOD_STORAGE_KEY = 'biu.agent-pond.worldMood'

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
  const [toast, setToast] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const [mood, setMood] = useState<WorldMood>(readSavedMood)
  const [activePondId, setActivePondId] = useState<string>('pond-req')
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false)
  const [fishTab, setFishTab] = useState<FishTab>('hooked')
  const [selectedFishPath, setSelectedFishPath] = useState<string | null>(null)
  const [releasingPath, setReleasingPath] = useState<string | null>(null)

  const [pondModal, setPondModal] = useState<{ mode: 'create' | 'edit'; mapPos?: PondMapPos | null } | null>(null)
  const [actionModal, setActionModal] = useState<{ mode: 'dig_deeper' | 'feed_to_pond'; fish: FishRecordView } | null>(null)

  const [quickProject, setQuickProject] = useState('')
  const [quickProjectPath, setQuickProjectPath] = useState('')
  const [quickTopic, setQuickTopic] = useState('')
  const [quickUsers, setQuickUsers] = useState('')
  const [syncToAllPonds, setSyncToAllPonds] = useState(true)

  const [seedInput, setSeedInput] = useState('')
  const [seedName, setSeedName] = useState('')
  const [audioMuted, setAudioMuted] = useState(false)

  const worldRef = useRef<Atoll3DViewHandle | null>(null)
  const audioRef = useRef<PondAudioEngine | null>(null)
  const prevHookedCountsRef = useRef<Map<string, number> | null>(null)
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map())

  // 初始化 Web Audio 声景与交互音效引擎，并在首次用户交互时解锁
  useEffect(() => {
    const engine = createPondAudioEngine()
    audioRef.current = engine
    setAudioMuted(engine.isMuted())
    engine.setMood(mood)

    const unlockOnce = () => {
      engine.unlock()
    }
    window.addEventListener('pointerdown', unlockOnce, { passive: true })
    window.addEventListener('keydown', unlockOnce, { passive: true })

    return () => {
      window.removeEventListener('pointerdown', unlockOnce)
      window.removeEventListener('keydown', unlockOnce)
      engine.dispose()
      audioRef.current = null
    }
  }, [])

  // 昼夜主题切换时平滑过渡海洋声景
  useEffect(() => {
    audioRef.current?.setMood(mood)
  }, [mood])

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev))
    }, 3400)
  }, [])

  const flyToPond = useCallback((pondId: string) => {
    worldRef.current?.flyToPond(pondId)
  }, [])

  const flyToOverview = useCallback(() => {
    audioRef.current?.play('ui_click')
    worldRef.current?.flyToOverview()
  }, [])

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
          if (next.config.ponds.some((p) => p.id === prev)) return prev
          return next.config.ponds[0]?.id ?? prev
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
  const activePond = useMemo(
    () => ponds.find((p) => p.id === activePondId) ?? ponds[0] ?? null,
    [ponds, activePondId],
  )
  const activeStats = activePond ? state?.pondStats[activePond.id] : undefined

  useEffect(() => {
    if (!activePond) return
    setQuickProject(activePond.subject.projectName)
    setQuickProjectPath(activePond.subject.projectPath)
    setQuickTopic(activePond.subject.topic)
    setQuickUsers(activePond.subject.targetUsers)
  }, [activePond?.id, activePond?.subject.projectName, activePond?.subject.topic])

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
  const activeList = fishTab === 'hooked' ? hookedFish : fishTab === 'kept' ? keptFish : releasedFish
  const pondBaits = useMemo(() => {
    if (!state || !activePond) return []
    return state.config.baits.filter((b) => !b.pondId || b.pondId === activePond.id)
  }, [state, activePond])

  const handleSelectPond = useCallback(
    (pondId: string) => {
      audioRef.current?.play('ui_click')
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
      showToast(String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleCast = async (customPrompt?: string, baitId?: string | null) => {
    if (!activePond) return
    setBusyKey('cast')
    audioRef.current?.play('cast')
    worldRef.current?.triggerSplash(activePond.id, false)
    try {
      const res = await castLineApi({ pondId: activePond.id, baitId, customPrompt, manual: true })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      showToast(res.message)
      if (res.needsSetup) setDrawerOpen(true)
    } catch (err) {
      showToast(`抛竿失败：${String(err)}`)
    } finally {
      setBusyKey(null)
    }
  }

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
      showToast(String(err))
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
      showToast(String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleSavePond = async (payload: Partial<PondConfig> & { templateKey?: PondTemplateKey }) => {
    setBusyKey('save-pond')
    const isCreating = !payload.id
    try {
      const res = await upsertPondApi(payload)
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
      showToast(`🏝️ 岛屿池塘「${res.pond.name}」已落成！`)
      setTimeout(() => {
        flyToPond(res.pond.id)
        if (isCreating) {
          worldRef.current?.triggerSplash(res.pond.id, true)
        }
      }, 150)
    } catch (err) {
      showToast(`保存失败：${String(err)}`)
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
      setActivePondId(res.state.config.ponds[0]?.id ?? '')
      setPondModal(null)
      showToast('已移除池塘岛屿')
    } catch (err) {
      showToast(`删除失败：${String(err)}`)
    } finally {
      setBusyKey(null)
    }
  }

  const handleQuickKeep = async (fish: FishRecordView) => {
    setBusyKey(`keep:${fish.path}`)
    const isKing = fish.rarity === 'legendary'
    audioRef.current?.play(isKing ? 'kingfish' : 'keep')
    worldRef.current?.triggerSplash(fish.pondId, isKing)
    try {
      const res = await actOnFishApi({ fishPath: fish.path, action: 'keep' })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      setReleasingPath(null)
      showToast(res.message)
    } catch (err) {
      showToast(String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleQuickRelease = async (fish: FishRecordView, reasonTag: string) => {
    setBusyKey(`release:${fish.path}`)
    audioRef.current?.play('release')
    worldRef.current?.triggerSplash(fish.pondId, false)
    try {
      const res = await actOnFishApi({ fishPath: fish.path, action: 'release', reasonTag })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      setReleasingPath(null)
      showToast(res.message)
    } catch (err) {
      showToast(String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleConfirmModalAction = async (opts: { note: string; targetPondId?: string; autoCastDownstream?: boolean }) => {
    if (!actionModal) return
    setBusyKey(`modal:${actionModal.fish.path}`)
    audioRef.current?.play(actionModal.mode === 'dig_deeper' ? 'cast' : 'keep')
    worldRef.current?.triggerSplash(actionModal.fish.pondId, false)
    try {
      const res = await actOnFishApi({
        fishPath: actionModal.fish.path,
        action: actionModal.mode,
        note: opts.note,
        targetPondId: opts.targetPondId,
        autoCastDownstream: opts.autoCastDownstream,
      })
      setState(res.state)
      syncHookedCountsAndNotifyBite(res.state, false)
      setActionModal(null)
      showToast(res.message)
      if (actionModal.mode === 'feed_to_pond' && opts.targetPondId) {
        setActivePondId(opts.targetPondId)
        flyToPond(opts.targetPondId)
        worldRef.current?.triggerSplash(opts.targetPondId, false)
      }
    } catch (err) {
      showToast(String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleExportMd = async (fish: FishRecordView) => {
    setBusyKey(`export:${fish.path}`)
    audioRef.current?.play('ui_click')
    try {
      const res = await actOnFishApi({ fishPath: fish.path, action: 'export' })
      setState(res.state)
      if (res.markdown && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(res.markdown).catch(() => undefined)
        showToast(`已复制「${fish.title}」Markdown`)
      } else {
        showToast(res.message)
      }
    } catch (err) {
      showToast(String(err))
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
      showToast(String(err))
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

  const needsSetup = Boolean(activeStats?.needsSetup)

  return (
    <div className="ap3-root">
      <style>{WORLD3D_STYLES}</style>

      {/* === 100% 全实时 Three.js 3D 热带珊瑚环礁视口 === */}
      <Atoll3DView
        ref={worldRef}
        ponds={ponds}
        fish={state?.fish ?? []}
        pondStats={state?.pondStats ?? {}}
        activePondId={activePondId}
        mood={mood}
        onSelectPond={handleSelectPond}
        onClickBuildPlot={(pos) => {
          audioRef.current?.play('ui_click')
          setPondModal({ mode: 'create', mapPos: pos })
        }}
        onBoatSpeedChange={handleBoatSpeedChange}
        onHoverIsland={handleHoverIsland}
      />

      {/* === 顶部左上极简深松绿胶囊 === */}
      <div className="ap3-hud-tl">
        <div className="ap3-brand-pill">
          <span className="ap3-brand-icon">🏝️</span>
          <div>
            <strong>灵池环礁</strong>
            <small>AGENT ATOLL 3D</small>
          </div>
        </div>

        <div className="ap3-nav-pill">
          <button type="button" className="ap3-nav-btn" onClick={flyToOverview}>
            🗺️ 大地图全景
          </button>
          {ponds.map((p) => {
            const st = state?.pondStats[p.id]
            const active = p.id === activePond?.id
            return (
              <button
                key={p.id}
                type="button"
                className={`ap3-nav-btn${active ? ' is-active' : ''}`}
                onClick={() => handleSelectPond(p.id)}
              >
                <span className="ap3-tag-dot" style={{ background: p.accentColor }} />
                <span>{p.name}</span>
                <span className="ap3-mini-num">{st?.hookedCount ?? 0}/{p.maxPendingHooks}</span>
              </button>
            )
          })}
          <button
            type="button"
            className="ap3-nav-btn is-create"
            onClick={() => {
              audioRef.current?.play('ui_click')
              setPondModal({ mode: 'create' })
            }}
          >
            ＋ 自建池塘
          </button>
        </div>
      </div>

      {/* === 顶部右上极简深松绿胶囊 === */}
      <div className="ap3-hud-tr">
        <div className="ap3-nav-pill">
          {(['atoll', 'sunset', 'night'] as WorldMood[]).map((k) => (
            <button
              key={k}
              type="button"
              className={`ap3-nav-btn${mood === k ? ' is-active' : ''}`}
              onClick={() => {
                audioRef.current?.play('ui_click')
                setMood(k)
                try {
                  window.localStorage.setItem(MOOD_STORAGE_KEY, k)
                } catch {
                  /* ignore */
                }
              }}
            >
              {WORLD_MOODS[k].emoji} {WORLD_MOODS[k].label.slice(0, 2)}
            </button>
          ))}
        </div>

        <button
          type="button"
          className={`ap3-nav-pill ap3-mute-btn${audioMuted ? ' is-muted' : ''}`}
          onClick={handleToggleMute}
          title={audioMuted ? '开启海浪与垂钓音效' : '静音'}
          aria-label={audioMuted ? '取消静音' : '静音'}
        >
          {audioMuted ? '🔇' : '🔊'}
        </button>

        {activePond && (
          <button
            type="button"
            className={`ap3-cta-pill${needsSetup ? ' is-amber' : activeStats?.isFull ? ' is-warn' : ''}`}
            disabled={busyKey === 'cast'}
            onClick={() => {
              if (needsSetup) {
                audioRef.current?.play('ui_click')
                setDrawerOpen(true)
              } else {
                void handleCast()
              }
            }}
          >
            {busyKey === 'cast'
              ? '抛竿中…'
              : needsSetup
                ? '🧭 先给岛屿立题'
                : activeStats?.isFull
                  ? `🛟 浮标已满 (${activeStats.hookedCount}/${activePond.maxPendingHooks})`
                  : '🎣 抛竿垂钓'}
          </button>
        )}

        <button
          type="button"
          className="ap3-nav-pill ap3-drawer-toggle"
          onClick={() => {
            audioRef.current?.play('ui_click')
            setDrawerOpen((v) => !v)
          }}
        >
          {drawerOpen ? '隐藏抽屉' : '📋 打开收菜抽屉'}
        </button>
      </div>

      {/* === 底部中央极简提示胶囊 === */}
      <div className="ap3-hud-bottom">
        左键拖拽 360° 环视 · 右键 / Shift 平移 · 滚轮缩放 · WASD / 方向键驾驶快艇 · 点击 ＋ 沙洲开凿新池塘
      </div>

      {toast && <div className="ap3-toast">{toast}</div>}

      {(loading || error) && (
        <div className="ap3-center-banner">{loading ? '🏝️ 正在加载阳光环礁大地图…' : error}</div>
      )}

      {/* === 右侧可收起深松绿玻璃收菜抽屉 === */}
      {drawerOpen && activePond && state && (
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
              <button type="button" className="ap3-mini-pill" onClick={() => setPondModal({ mode: 'edit' })}>
                设置
              </button>
              <button type="button" className="ap3-icon-btn" onClick={() => setDrawerOpen(false)} title="收起抽屉">
                ✕
              </button>
            </div>
          </div>

          <div className="ap3-metrics-row">
            <div>
              <span>浮标</span>
              <strong>{activeStats?.hookedCount ?? 0}/{activePond.maxPendingHooks}</strong>
            </div>
            <div>
              <span>肥沃度</span>
              <strong>{activeStats?.fertilityScore ?? 50}%</strong>
            </div>
            <div>
              <span>拦截杂鱼</span>
              <strong>{activePond.noiseBlockedCount}</strong>
            </div>
            <button
              type="button"
              className="ap3-angler-chip"
              onClick={() => {
                if (activePond.angler.agentId) openAgentSession(activePond.angler.agentId)
                else setPondModal({ mode: 'edit' })
              }}
            >
              <span>{activePond.angler.name}</span>
              <strong>{activeStats?.anglerBusy ? '垂钓中 ↗' : '会话 ↗'}</strong>
            </button>
          </div>

          <div className="ap3-drawer-scroll">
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
                <button type="button" className="ap3-link-btn" style={{ marginLeft: 'auto' }} onClick={() => void handleClearHooked()}>
                  清空
                </button>
              )}
            </div>

            {activeList.length === 0 ? (
              <div className="ap3-empty">
                <p>
                  {fishTab === 'hooked'
                    ? needsSetup
                      ? '填完上方项目与主题即可开竿，也可以直接点击大海里的空白沙洲新建池塘。'
                      : '当前水面没有待提竿鱼，点右上角「🎣 抛竿垂钓」派钓手出海！'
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
                        <span>{fish.sourceLabel}</span>
                        <span>{FISH_STATE_LABEL[fish.state]}</span>
                        {fish.releaseReason && <span className="is-warn">放生：{fish.releaseReason}</span>}
                      </div>

                      {fish.state !== 'released' && (
                        <div className="ap3-actions" onClick={(e) => e.stopPropagation()}>
                          {fish.state === 'hooked' && (
                            <button type="button" className="ap3-act is-keep" onClick={() => void handleQuickKeep(fish)}>
                              留进鱼篓
                            </button>
                          )}
                          <button
                            type="button"
                            className={`ap3-act is-rel${showRel ? ' is-open' : ''}`}
                            onClick={() => setReleasingPath(showRel ? null : fish.path)}
                          >
                            放生
                          </button>
                          <button type="button" className="ap3-act" disabled={fish.state === 'diving'} onClick={() => setActionModal({ mode: 'dig_deeper', fish })}>
                            深挖
                          </button>
                          {ponds.length > 1 && (
                            <button type="button" className="ap3-act" onClick={() => setActionModal({ mode: 'feed_to_pond', fish })}>
                              投喂下游
                            </button>
                          )}
                          <button type="button" className="ap3-act" onClick={() => void handleExportMd(fish)}>
                            MD
                          </button>
                        </div>
                      )}

                      {showRel && (
                        <div className="ap3-rel-bar" onClick={(e) => e.stopPropagation()}>
                          {RELEASE_REASON_TAGS.map((tag) => (
                            <button key={tag} type="button" className="ap3-rel-pill" onClick={() => void handleQuickRelease(fish, tag)}>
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

const WORLD3D_STYLES = `
.ap3-root {
  position: relative;
  width: 100%;
  height: 100%;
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
  background: rgba(16, 48, 45, 0.84);
  border: 1px solid rgba(246, 241, 227, 0.28);
  backdrop-filter: blur(8px);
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
.ap3-pin-crown { font-size: 12px; line-height: 1; filter: drop-shadow(0 0 4px rgba(251, 191, 36, 0.7)); }
.ap3-pin-warn { padding: 1px 6px; border-radius: 999px; background: rgba(245, 158, 11, 0.28); border: 1px solid rgba(251, 191, 36, 0.5); color: #fde68a; font-size: 10px; font-weight: 600; }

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
  background: rgba(16, 74, 68, 0.78);
  border: 1px solid rgba(110, 231, 183, 0.65);
  backdrop-filter: blur(8px);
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

.ap3-hud-tl {
  position: absolute;
  top: 14px;
  left: 14px;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  max-width: calc(100% - 410px);
}
.ap3-hud-tr {
  position: absolute;
  top: 14px;
  right: 14px;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ap3-brand-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 13px;
  border-radius: 999px;
  background: rgba(19, 55, 50, 0.88);
  border: 1px solid rgba(247, 241, 225, 0.22);
  backdrop-filter: blur(10px);
  box-shadow: 0 8px 24px rgba(5, 25, 36, 0.26);
}
.ap3-brand-icon { font-size: 15px; }
.ap3-brand-pill strong { display: block; font-size: 12.5px; line-height: 1.1; color: #f7f1e1; }
.ap3-brand-pill small { display: block; font-size: 9px; letter-spacing: 0.1em; color: #9fd4c5; }

.ap3-nav-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border-radius: 999px;
  background: rgba(19, 55, 50, 0.86);
  border: 1px solid rgba(247, 241, 225, 0.2);
  backdrop-filter: blur(10px);
  box-shadow: 0 8px 24px rgba(5, 25, 36, 0.24);
  color: #f7f1e1;
}
.ap3-nav-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 999px;
  border: none;
  background: transparent;
  color: #d7e8e2;
  font-size: 12px;
  cursor: pointer;
  transition: all .14s;
}
.ap3-nav-btn:hover { background: rgba(255, 255, 255, 0.12); color: #fff; }
.ap3-nav-btn.is-active { background: rgba(247, 241, 225, 0.18); color: #fff; font-weight: 600; }
.ap3-nav-btn.is-create { color: #fde68a; font-weight: 500; }
.ap3-mini-num { font-size: 10.5px; opacity: .8; }

.ap3-cta-pill {
  padding: 7px 14px;
  border-radius: 999px;
  border: 1px solid rgba(254, 243, 199, 0.45);
  background: linear-gradient(135deg, #259687, #167a72);
  color: #fffdf7;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 8px 22px rgba(6, 36, 40, 0.32);
}
.ap3-cta-pill:hover:not(:disabled) { filter: brightness(1.08); }
.ap3-cta-pill:disabled { opacity: .55; cursor: not-allowed; }
.ap3-cta-pill.is-amber { background: linear-gradient(135deg, #d97706, #c2641a); }
.ap3-cta-pill.is-warn { background: rgba(180, 98, 22, 0.9); }

.ap3-drawer-toggle { padding: 7px 12px; font-size: 12px; cursor: pointer; }
.ap3-drawer-toggle:hover { background: rgba(26, 74, 67, 0.94); }
.ap3-mute-btn { padding: 6px 10px; font-size: 13px; cursor: pointer; line-height: 1; }
.ap3-mute-btn:hover { background: rgba(26, 74, 67, 0.94); border-color: rgba(253, 224, 71, 0.45); }
.ap3-mute-btn.is-muted { opacity: 0.72; border-color: rgba(248, 113, 113, 0.42); }

.ap3-hud-bottom {
  position: absolute;
  bottom: 14px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 15;
  padding: 5px 14px;
  border-radius: 999px;
  background: rgba(16, 48, 45, 0.82);
  border: 1px solid rgba(247, 241, 225, 0.22);
  backdrop-filter: blur(8px);
  color: #e4efe9;
  font-size: 11.5px;
  pointer-events: none;
  white-space: nowrap;
}

.ap3-toast {
  position: absolute;
  bottom: 48px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 40;
  padding: 8px 15px;
  border-radius: 999px;
  background: rgba(17, 46, 44, 0.94);
  border: 1px solid rgba(253, 224, 71, 0.48);
  color: #fef9e7;
  font-size: 12.5px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.36);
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
  background: rgba(13, 36, 38, 0.88);
  border: 1px solid rgba(247, 241, 225, 0.2);
  backdrop-filter: blur(16px);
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
.ap3-act.is-keep { background: rgba(36, 143, 130, 0.34); border-color: rgba(60, 192, 176, 0.55); color: #a7f3d0; font-weight: 600; }
.ap3-act.is-rel.is-open, .ap3-act.is-rel:hover { background: rgba(224, 108, 101, 0.25); border-color: rgba(248, 113, 113, 0.5); color: #fecaca; }
.ap3-rel-bar { display: flex; gap: 5px; flex-wrap: wrap; padding-top: 2px; }
.ap3-rel-pill { padding: 2px 8px; border-radius: 999px; border: 1px solid rgba(248, 113, 113, 0.45); background: rgba(127, 29, 29, 0.35); color: #fecaca; font-size: 11px; cursor: pointer; }
.ap3-rel-pill:hover { background: rgba(220, 38, 38, 0.55); color: #fff; }

.ap3-muted { margin: 0; font-size: 11.5px; color: #a7c7be; line-height: 1.45; }
.ap3-chip-row { display: flex; gap: 5px; flex-wrap: wrap; }
.ap3-anti-chip { padding: 2px 7px; border-radius: 6px; background: rgba(239, 68, 68, 0.18); color: #fecaca; font-size: 11px; }
.ap3-src-mini { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: #b7d3ca; }

.ap-modal-backdrop { position: fixed; inset: 0; z-index: 80; background: rgba(4, 18, 22, 0.72); backdrop-filter: blur(5px); display: flex; align-items: center; justify-content: center; padding: 16px; }
.ap-modal { width: min(660px, 94vw); max-height: 86vh; display: flex; flex-direction: column; border-radius: 16px; background: #102a2c; border: 1px solid rgba(247, 241, 225, 0.22); box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55); overflow: hidden; color: #f7f1e1; }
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
`
