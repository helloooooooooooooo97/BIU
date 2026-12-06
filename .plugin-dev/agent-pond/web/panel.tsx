/** 灵池垂钓（agent-pond）主工作台：月夜禅意锦鲤池 + 项目立题硬锚点 + 自建池塘 + 紧凑四键收菜。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  FISH_STATE_LABEL,
  POND_TEMPLATES,
  RARITY_META,
  RELEASE_REASON_TAGS,
  SOURCE_KIND_META,
  type FishRecordView,
  type PondConfig,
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
import { DeepDiveModal } from './modals/DeepDiveModal.tsx'
import { PondModal } from './modals/PondModal.tsx'
import { SCENE_PALETTES, type TimeOfDay } from './pixel-scene.ts'
import { PondCanvas } from './pond-canvas.tsx'

type FishTab = 'hooked' | 'kept' | 'released'
const TIME_STORAGE_KEY = 'biu.agent-pond.timeOfDay'

function readSavedTimeOfDay(): TimeOfDay {
  try {
    const v = window.localStorage.getItem(TIME_STORAGE_KEY)
    if (v === 'sunset' || v === 'dawn' || v === 'night') return v
  } catch {
    /* ignore */
  }
  return 'sunset'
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

  const [activePondId, setActivePondId] = useState<string>('pond-req')
  const [timeOfDay, setTimeOfDay] = useState<TimeOfDay>(readSavedTimeOfDay)
  const [fishTab, setFishTab] = useState<FishTab>('hooked')
  const [selectedFishPath, setSelectedFishPath] = useState<string | null>(null)
  const [releasingPath, setReleasingPath] = useState<string | null>(null)

  const [pondModalMode, setPondModalMode] = useState<'create' | 'edit' | null>(null)
  const [actionModal, setActionModal] = useState<{ mode: 'dig_deeper' | 'feed_to_pond'; fish: FishRecordView } | null>(null)

  // 快速立题表单状态（当池塘尚未设定目标项目/主题时内联呈现）
  const [quickProject, setQuickProject] = useState('')
  const [quickProjectPath, setQuickProjectPath] = useState('')
  const [quickTopic, setQuickTopic] = useState('')
  const [quickUsers, setQuickUsers] = useState('')
  const [syncToAllPonds, setSyncToAllPonds] = useState(true)

  // 丢种子/调鱼饵
  const [seedInput, setSeedInput] = useState('')
  const [seedName, setSeedName] = useState('')

  const cardRefs = useRef<Map<string, HTMLElement>>(new Map())

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev))
    }, 3600)
  }, [])

  const refresh = useCallback(async (bootstrap = false) => {
    try {
      const next = await fetchPondState(bootstrap)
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
  }, [])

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

  // 切换池塘时同步立题输入框初值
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

  const hookedIndexMap = useMemo(() => {
    const m = new Map<string, number>()
    hookedFish.forEach((f, idx) => m.set(f.path, idx + 1))
    return m
  }, [hookedFish])

  const activeList = fishTab === 'hooked' ? hookedFish : fishTab === 'kept' ? keptFish : releasedFish
  const pondBaits = useMemo(() => {
    if (!state || !activePond) return []
    return state.config.baits.filter((b) => !b.pondId || b.pondId === activePond.id)
  }, [state, activePond])

  const handleSelectFishFromCanvas = (fishPath: string) => {
    setSelectedFishPath(fishPath)
    const hit = pondFish.find((f) => f.path === fishPath)
    if (hit) {
      if (hit.state === 'hooked' || hit.state === 'diving') setFishTab('hooked')
      else if (hit.state === 'kept') setFishTab('kept')
      else if (hit.state === 'released') setFishTab('released')
    }
    requestAnimationFrame(() => {
      const el = cardRefs.current.get(fishPath)
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
  }

  const handleSaveQuickTopic = async (andCast: boolean) => {
    if (!activePond) return
    if (!quickProject.trim() && !quickTopic.trim()) {
      showToast('请至少填写「目标项目名」或「池塘聚焦主题」')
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
          if (p.id === activePond.id) continue
          if (!p.subject.projectName) {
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
      }
      setState(latestState)

      if (andCast) {
        const castRes = await castLineApi({ pondId: activePond.id, manual: true })
        setState(castRes.state)
        showToast(castRes.message)
      } else {
        showToast(`已绑定主题：${subject.projectName || subject.topic}`)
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
    try {
      const res = await castLineApi({
        pondId: activePond.id,
        baitId,
        customPrompt,
        manual: true,
      })
      setState(res.state)
      showToast(res.message)
      if (res.needsSetup) {
        setPondModalMode('edit')
      }
    } catch (err) {
      showToast(`抛竿失败：${String(err)}`)
    } finally {
      setBusyKey(null)
    }
  }

  const handleClearHooked = async () => {
    if (!activePond) return
    setBusyKey('clear-hooked')
    try {
      const res = await clearHookedFishApi(activePond.id)
      setState(res.state)
      setSelectedFishPath(null)
      showToast(`已清空本池 ${res.cleared} 条待提竿鱼，水面已重置`)
    } catch (err) {
      showToast(String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handlePreset = async () => {
    setBusyKey('preset')
    try {
      const res = await applyStarterPresetApi()
      setState(res.state)
      showToast(`已投放 ${res.created.length} 条体验活鱼`)
    } catch (err) {
      showToast(`预设投放失败：${String(err)}`)
    } finally {
      setBusyKey(null)
    }
  }

  const handleSavePond = async (payload: Partial<PondConfig> & { templateKey?: PondTemplateKey }) => {
    setBusyKey('save-pond')
    try {
      const res = await upsertPondApi(payload)
      setState(res.state)
      setActivePondId(res.pond.id)
      setPondModalMode(null)
      showToast(`已保存池塘「${res.pond.name}」`)
    } catch (err) {
      showToast(`保存失败：${String(err)}`)
    } finally {
      setBusyKey(null)
    }
  }

  const handleDeletePond = async (pondId: string) => {
    setBusyKey('delete-pond')
    try {
      const res = await deletePondApi(pondId)
      setState(res.state)
      setActivePondId(res.state.config.ponds[0]?.id ?? '')
      setPondModalMode(null)
      showToast('已删除池塘')
    } catch (err) {
      showToast(`删除失败：${String(err)}`)
    } finally {
      setBusyKey(null)
    }
  }

  const handleQuickKeep = async (fish: FishRecordView) => {
    setBusyKey(`keep:${fish.path}`)
    try {
      const res = await actOnFishApi({ fishPath: fish.path, action: 'keep' })
      setState(res.state)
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
    try {
      const res = await actOnFishApi({ fishPath: fish.path, action: 'release', reasonTag })
      setState(res.state)
      setReleasingPath(null)
      showToast(res.message)
    } catch (err) {
      showToast(String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleConfirmModalAction = async (opts: {
    note: string
    targetPondId?: string
    autoCastDownstream?: boolean
  }) => {
    if (!actionModal) return
    setBusyKey(`modal:${actionModal.fish.path}`)
    try {
      const res = await actOnFishApi({
        fishPath: actionModal.fish.path,
        action: actionModal.mode,
        note: opts.note,
        targetPondId: opts.targetPondId,
        autoCastDownstream: opts.autoCastDownstream,
      })
      setState(res.state)
      setActionModal(null)
      showToast(res.message)
    } catch (err) {
      showToast(String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleExportMd = async (fish: FishRecordView) => {
    setBusyKey(`export:${fish.path}`)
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
        const castRes = await castLineApi({
          pondId: activePond.id,
          baitId: res.bait.id,
          manual: true,
        })
        setState(castRes.state)
        showToast(castRes.message)
      } else {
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
    const res = await upsertPondApi({
      ...activePond,
      angler: { ...activePond.angler, activeBaitId: baitId || null },
    })
    setState(res.state)
    showToast(baitId ? '已切换当前鱼饵' : '已卸下鱼饵')
  }

  if (loading) {
    return (
      <div className="ap-root ap-center">
        <style>{POND_STYLES}</style>
        <div className="ap-loading">正在注水蓄池…</div>
      </div>
    )
  }

  if (error || !state || !activePond) {
    return (
      <div className="ap-root ap-center">
        <style>{POND_STYLES}</style>
        <div className="ap-error-box">
          <strong>灵池加载失败</strong>
          <p>{error || '未找到可用池塘配置'}</p>
          <button type="button" className="ap-btn is-primary" onClick={() => void refresh(true)}>
            重试
          </button>
        </div>
      </div>
    )
  }

  const needsSetup = Boolean(activeStats?.needsSetup)
  const anglerLabel = needsSetup
    ? '等待立题'
    : activeStats?.anglerState === 'casting'
      ? '垂钓中'
      : activeStats?.anglerState === 'paused_full'
        ? '满额停竿'
        : activeStats?.anglerState === 'paused_manual'
          ? '休渔'
          : '待命'

  return (
    <div className="ap-root">
      <style>{POND_STYLES}</style>

      {/* 顶部极简导航栏：池塘切换 + 自建池塘 + 核心动作 */}
      <header className="ap-topbar">
        <div className="ap-pond-tabs">
          {ponds.map((p) => {
            const st = state.pondStats[p.id]
            const active = p.id === activePond.id
            return (
              <button
                key={p.id}
                type="button"
                className={`ap-pond-tab${active ? ' is-active' : ''}`}
                onClick={() => {
                  setActivePondId(p.id)
                  setSelectedFishPath(null)
                  setReleasingPath(null)
                }}
              >
                <span className="ap-tab-dot" style={{ background: p.accentColor }} />
                <span>{p.name}</span>
                <span className={`ap-pill${st?.isFull ? ' is-full' : ''}`}>
                  {st?.hookedCount ?? 0}/{p.maxPendingHooks}
                </span>
              </button>
            )
          })}
          <button type="button" className="ap-pond-tab is-add" onClick={() => setPondModalMode('create')}>
            ＋ 自建池塘
          </button>
        </div>

        <div className="ap-top-actions">
          <div className="ap-sky-switcher" title="切换湖面天光氛围">
            {(['sunset', 'dawn', 'night'] as TimeOfDay[]).map((key) => {
              const pal = SCENE_PALETTES[key]
              return (
                <button
                  key={key}
                  type="button"
                  className={`ap-sky-btn${timeOfDay === key ? ' is-active' : ''}`}
                  onClick={() => {
                    setTimeOfDay(key)
                    try {
                      window.localStorage.setItem(TIME_STORAGE_KEY, key)
                    } catch {
                      /* ignore */
                    }
                  }}
                >
                  {pal.icon} {pal.label.slice(0, 2)}
                </button>
              )
            })}
          </div>
          <button type="button" className="ap-btn" onClick={() => setPondModalMode('edit')}>
            池塘设置
          </button>
          <button
            type="button"
            className={`ap-btn ${needsSetup ? 'is-amber' : activeStats?.isFull ? 'is-warn' : 'is-primary'}`}
            disabled={busyKey === 'cast'}
            onClick={() => (needsSetup ? setPondModalMode('edit') : void handleCast())}
          >
            {busyKey === 'cast'
              ? '抛竿中…'
              : needsSetup
                ? '先设定项目与主题'
                : activeStats?.isFull
                  ? `浮标已满 (${activeStats.hookedCount}/${activePond.maxPendingHooks})`
                  : '抛竿垂钓'}
          </button>
        </div>
      </header>

      {/* 《Cast n Chill》16-bit 宽屏像素画卷 Hero 区 */}
      <section className="ap-hero">
        <PondCanvas
          pond={activePond}
          stats={activeStats}
          timeOfDay={timeOfDay}
          hookedOrdered={hookedFish}
          keptFish={keptFish}
          selectedFishPath={selectedFishPath}
          onSelectFish={handleSelectFishFromCanvas}
          onClickAngler={() => {
            if (activePond.angler.agentId) openAgentSession(activePond.angler.agentId)
            else setPondModalMode('edit')
          }}
        />

        {/* 左上角：项目与主题硬锚点胶囊（一眼看清池塘服务哪个项目） */}
        <button
          type="button"
          className="ap-subject-pill"
          onClick={() => setPondModalMode('edit')}
          title="点击修改目标项目、代码目录与聚焦主题"
        >
          <span className="ap-subject-dot" style={{ background: needsSetup ? '#f59e0b' : activePond.accentColor }} />
          {needsSetup ? (
            <span>未绑定项目与主题 · 点击立题</span>
          ) : (
            <span>
              <strong>{activePond.subject.projectName || '已立题'}</strong>
              {activePond.subject.topic ? ` · ${activePond.subject.topic}` : ''}
            </span>
          )}
        </button>

        {/* 右上角：克制玻璃态 HUD 指标条 */}
        <div className="ap-hero-hud">
          <div className="ap-hud-chip">
            <span className="ap-hud-k">浮标</span>
            <strong className={activeStats?.isFull ? 'is-warn-text' : ''}>
              {activeStats?.hookedCount ?? 0}/{activePond.maxPendingHooks}
            </strong>
          </div>
          <div className="ap-hud-chip">
            <span className="ap-hud-k">肥沃度</span>
            <strong>{activeStats?.fertilityScore ?? 50}%</strong>
          </div>
          <div className="ap-hud-chip">
            <span className="ap-hud-k">拦截杂鱼</span>
            <strong>{activePond.noiseBlockedCount}</strong>
          </div>
          <button
            type="button"
            className="ap-hud-chip is-clickable"
            onClick={() => {
              if (activePond.angler.agentId) openAgentSession(activePond.angler.agentId)
              else setPondModalMode('edit')
            }}
            title="点击直达钓手 Agent 实时会话"
          >
            <span className="ap-hud-k">{activePond.angler.name}</span>
            <strong>{anglerLabel}</strong>
          </button>
        </div>
      </section>

      {toast && <div className="ap-toast">{toast}</div>}

      {/* 下方双栏工作台 */}
      <main className="ap-workspace">
        {/* 左栏：立题引导（未立题时） + 紧凑聚焦收菜区 */}
        <section className="ap-main-col">
          {/* 未立题硬引导卡片：避免无方向瞎钓 */}
          {needsSetup && (
            <div className="ap-setup-banner">
              <div className="ap-setup-head">
                <div>
                  <strong>先给「{activePond.name}」设定目标项目与主题</strong>
                  <p>告诉钓手这是哪个项目、你想捞什么方向，它才不会去公海乱捞无关泛资讯。</p>
                </div>
                {hookedFish.length > 0 && (
                  <button
                    type="button"
                    className="ap-btn is-danger"
                    disabled={busyKey === 'clear-hooked'}
                    onClick={() => void handleClearHooked()}
                  >
                    清空旧的 {hookedFish.length} 条乱钓鱼
                  </button>
                )}
              </div>
              <div className="ap-row-2">
                <input
                  className="ap-input"
                  value={quickProject}
                  onChange={(e) => setQuickProject(e.target.value)}
                  placeholder="目标项目 / 产品名（例：BIU 插件系统）"
                />
                <input
                  className="ap-input"
                  value={quickProjectPath}
                  onChange={(e) => setQuickProjectPath(e.target.value)}
                  placeholder="本地项目目录（可选，让钓手先读项目代码/文档）"
                />
              </div>
              <div className="ap-row-2">
                <input
                  className="ap-input"
                  value={quickTopic}
                  onChange={(e) => setQuickTopic(e.target.value)}
                  placeholder="聚焦主题（例：降低开发者调试插件的成本与心智负担）"
                />
                <input
                  className="ap-input"
                  value={quickUsers}
                  onChange={(e) => setQuickUsers(e.target.value)}
                  placeholder="目标用户（可选，例：个人开发者 / 研发团队）"
                />
              </div>
              <div className="ap-setup-foot">
                <label className="ap-checkbox-row" style={{ marginTop: 0 }}>
                  <input
                    type="checkbox"
                    checked={syncToAllPonds}
                    onChange={(e) => setSyncToAllPonds(e.target.checked)}
                  />
                  <span>同步该项目锚点到方案池 / 任务池</span>
                </label>
                <div className="ap-btn-row">
                  <button
                    type="button"
                    className="ap-btn"
                    disabled={busyKey === 'quick-topic'}
                    onClick={() => void handleSaveQuickTopic(false)}
                  >
                    仅保存立题
                  </button>
                  <button
                    type="button"
                    className="ap-btn is-primary"
                    disabled={busyKey === 'quick-topic'}
                    onClick={() => void handleSaveQuickTopic(true)}
                  >
                    {busyKey === 'quick-topic' ? '保存中…' : '保存立题并抛第一竿'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 列表子 Tab + 快捷清空 */}
          <div className="ap-subtabs">
            <button
              type="button"
              className={`ap-subtab${fishTab === 'hooked' ? ' is-active' : ''}`}
              onClick={() => setFishTab('hooked')}
            >
              咬钩待提 <span>{hookedFish.length}</span>
            </button>
            <button
              type="button"
              className={`ap-subtab${fishTab === 'kept' ? ' is-active' : ''}`}
              onClick={() => setFishTab('kept')}
            >
              鱼篓资产 <span>{keptFish.length}</span>
            </button>
            <button
              type="button"
              className={`ap-subtab${fishTab === 'released' ? ' is-active' : ''}`}
              onClick={() => setFishTab('released')}
            >
              已放生样本 <span>{releasedFish.length}</span>
            </button>
            <span className="ap-subtab-spacer" />
            {fishTab === 'hooked' && hookedFish.length > 0 && (
              <button
                type="button"
                className="ap-link-btn is-muted-link"
                disabled={busyKey === 'clear-hooked'}
                onClick={() => void handleClearHooked()}
                title="将当前待提竿鱼归档清空（不污染水质负样本）"
              >
                清空待提竿
              </button>
            )}
          </div>

          {activeList.length === 0 ? (
            <div className="ap-empty-card">
              {fishTab === 'hooked' ? (
                <>
                  <strong>{needsSetup ? '立题后即可开竿垂钓' : '水面暂无咬钩浮标'}</strong>
                  <p>
                    {needsSetup
                      ? '在上方填写项目名与聚焦主题，或者直接点右上角「＋ 自建池塘」打造你的专属工作水域。'
                      : '点击右上角「抛竿垂钓」派钓手围绕当前项目探索，或在右侧丢一颗灵感种子下水。'}
                  </p>
                  <div className="ap-btn-row">
                    {!needsSetup && (
                      <button type="button" className="ap-btn is-primary" onClick={() => void handleCast()}>
                        抛竿垂钓
                      </button>
                    )}
                    <button type="button" className="ap-btn" onClick={() => setPondModalMode('create')}>
                      ＋ 自建新池塘
                    </button>
                    {state.fish.length === 0 && (
                      <button type="button" className="ap-btn" disabled={busyKey === 'preset'} onClick={() => void handlePreset()}>
                        加载示例数据体验
                      </button>
                    )}
                  </div>
                </>
              ) : fishTab === 'kept' ? (
                <>
                  <strong>鱼篓暂无沉淀资产</strong>
                  <p>把「咬钩待提」里有价值的需求/方案收入鱼篓，多次跨源佐证会自动长成鱼王。</p>
                </>
              ) : (
                <>
                  <strong>暂无放生样本</strong>
                  <p>放生不合胃口的线索会自动沉淀进水质偏好，让钓手越钓越准。</p>
                </>
              )}
            </div>
          ) : (
            <div className="ap-fish-list">
              {activeList.map((fish) => {
                const rarity = RARITY_META[fish.rarity]
                const isSel = selectedFishPath === fish.path
                const showReleaseMenu = releasingPath === fish.path
                const slotNo = hookedIndexMap.get(fish.path)
                const isKing = activeStats?.kingFishPath === fish.path && fish.weight >= 3

                return (
                  <article
                    key={fish.path}
                    ref={(el) => {
                      if (el) cardRefs.current.set(fish.path, el)
                      else cardRefs.current.delete(fish.path)
                    }}
                    className={`ap-fish-card${isSel ? ' is-selected' : ''}${fish.state === 'diving' ? ' is-diving' : ''}`}
                    style={{ borderLeftColor: rarity.color }}
                    onClick={() => setSelectedFishPath(isSel ? null : fish.path)}
                  >
                    <div className="ap-fish-head">
                      <div className="ap-fish-badges">
                        {slotNo !== undefined && <span className="ap-slot-num">#{slotNo}</span>}
                        <span className="ap-rarity-dot" style={{ background: rarity.color }} />
                        <span className="ap-meta-chip" style={{ color: rarity.color }}>
                          {rarity.label}
                        </span>
                        <span className="ap-meta-chip">{fish.species}</span>
                        <span className="ap-meta-chip">{fish.weight} 斤</span>
                        <span className="ap-meta-chip">{fish.corroborationCount} 佐证</span>
                        {fish.version > 1 && <span className="ap-meta-chip is-cyan">v{fish.version}</span>}
                        {isKing && <span className="ap-meta-chip is-gold">👑 鱼王</span>}
                        {fish.state === 'diving' && <span className="ap-meta-chip is-cyan">深潜中…</span>}
                        {fish.hasUnreadUpdate && <span className="ap-meta-chip is-gold">已进化</span>}
                      </div>
                      <div className="ap-head-right">
                        <span className="ap-state-text">{FISH_STATE_LABEL[fish.state]}</span>
                        <button
                          type="button"
                          className="ap-link-btn"
                          onClick={(e) => {
                            e.stopPropagation()
                            revealRecordInWorkbench(fish.collection, fish.recordId)
                          }}
                        >
                          原页 ↗
                        </button>
                      </div>
                    </div>

                    <div className="ap-fish-title">{fish.title}</div>
                    <p className={`ap-fish-summary${isSel ? ' is-expanded' : ''}`}>{fish.summary}</p>

                    {/* 选中/展开态才呈现 3 栏结构化洞察与详细来源，平时保持高信息密度紧凑扫读 */}
                    {isSel && Object.keys(fish.payload).length > 0 && (
                      <div className="ap-payload-grid">
                        {Object.entries(fish.payload).map(([k, v]) => (
                          <div key={k} className="ap-payload-item">
                            <span>{k}</span>
                            <strong>{v}</strong>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="ap-fish-meta">
                      <span>{fish.sourceLabel}</span>
                      {fish.sourceUrl && (
                        <a
                          href={fish.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                        >
                          原链接 ↗
                        </a>
                      )}
                      {fish.parentFishPath && (
                        <button
                          type="button"
                          className="ap-link-btn"
                          onClick={(e) => {
                            e.stopPropagation()
                            const parts = fish.parentFishPath!.replace(/^\//, '').split('/')
                            if (parts.length >= 2) revealRecordInWorkbench(`/${parts[0]}`, parts[1])
                          }}
                        >
                          ↖ 上游血缘
                        </button>
                      )}
                      {fish.fedDownstreamCount > 0 && <span>已投喂下游 {fish.fedDownstreamCount} 次</span>}
                      {fish.releaseReason && <span className="is-warn-text">放生：{fish.releaseReason}</span>}
                      {!isSel && Object.keys(fish.payload).length > 0 && (
                        <span className="ap-expand-tip">点击卡片展开详情</span>
                      )}
                    </div>

                    {/* 克制统一的四键微操条 */}
                    {fish.state !== 'released' && (
                      <div className="ap-fish-actions" onClick={(e) => e.stopPropagation()}>
                        {fish.state === 'hooked' && (
                          <button
                            type="button"
                            className="ap-act-btn is-keep"
                            disabled={busyKey === `keep:${fish.path}`}
                            onClick={() => void handleQuickKeep(fish)}
                          >
                            留进鱼篓
                          </button>
                        )}
                        <button
                          type="button"
                          className={`ap-act-btn is-release${showReleaseMenu ? ' is-open' : ''}`}
                          onClick={() => setReleasingPath(showReleaseMenu ? null : fish.path)}
                        >
                          放生
                        </button>
                        <button
                          type="button"
                          className="ap-act-btn"
                          disabled={fish.state === 'diving'}
                          onClick={() => setActionModal({ mode: 'dig_deeper', fish })}
                        >
                          放回深挖
                        </button>
                        {ponds.length > 1 && (
                          <button
                            type="button"
                            className="ap-act-btn"
                            onClick={() => setActionModal({ mode: 'feed_to_pond', fish })}
                          >
                            投喂下游
                          </button>
                        )}
                        <button
                          type="button"
                          className="ap-act-btn is-ghost"
                          disabled={busyKey === `export:${fish.path}`}
                          onClick={() => void handleExportMd(fish)}
                        >
                          导出 MD
                        </button>
                      </div>
                    )}

                    {showReleaseMenu && (
                      <div className="ap-release-bar" onClick={(e) => e.stopPropagation()}>
                        <span className="ap-release-label">点选放生原因（立即沉淀进水质过滤）：</span>
                        <div className="ap-reason-pills">
                          {RELEASE_REASON_TAGS.map((tag) => (
                            <button
                              key={tag}
                              type="button"
                              className="ap-reason-pill"
                              disabled={busyKey === `release:${fish.path}`}
                              onClick={() => void handleQuickRelease(fish, tag)}
                            >
                              {tag}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          )}
        </section>

        {/* 右栏：独立滚动、绝不被 Flex 压缩截断 */}
        <aside className="ap-side-col">
          {/* 1. 当前立题锚点 */}
          <div className="ap-side-card">
            <div className="ap-side-head">
              <strong>当前立题锚点</strong>
              <button type="button" className="ap-link-btn" onClick={() => setPondModalMode('edit')}>
                修改
              </button>
            </div>
            {needsSetup ? (
              <p className="ap-muted">尚未绑定项目与主题，请在左侧填写后开竿。</p>
            ) : (
              <div className="ap-anchor-kv">
                {activePond.subject.projectName && (
                  <div>
                    <span>项目</span>
                    <strong>{activePond.subject.projectName}</strong>
                  </div>
                )}
                {activePond.subject.topic && (
                  <div>
                    <span>主题</span>
                    <strong>{activePond.subject.topic}</strong>
                  </div>
                )}
                {activePond.subject.projectPath && (
                  <div>
                    <span>目录</span>
                    <strong className="ap-mono">{activePond.subject.projectPath}</strong>
                  </div>
                )}
                {activePond.subject.targetUsers && (
                  <div>
                    <span>用户</span>
                    <strong>{activePond.subject.targetUsers}</strong>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 2. 丢灵感种子 / 挂鱼饵 */}
          <div className="ap-side-card">
            <div className="ap-side-head">
              <strong>丢灵感 / 调鱼饵</strong>
              <span className="ap-side-sub">定向引导下一竿</span>
            </div>
            <input
              className="ap-input"
              value={seedName}
              onChange={(e) => setSeedName(e.target.value)}
              placeholder="鱼饵名称（可选）"
            />
            <textarea
              className="ap-textarea"
              rows={2}
              value={seedInput}
              onChange={(e) => setSeedInput(e.target.value)}
              placeholder="输入一个细分方向或灵感线索…"
            />
            <div className="ap-btn-row">
              <button
                type="button"
                className="ap-btn"
                style={{ flex: 1 }}
                disabled={!seedInput.trim() || busyKey === 'seed'}
                onClick={() => void handleDropSeedBait(false)}
              >
                挂上鱼钩
              </button>
              <button
                type="button"
                className="ap-btn is-primary"
                style={{ flex: 1 }}
                disabled={!seedInput.trim() || busyKey === 'seed'}
                onClick={() => void handleDropSeedBait(true)}
              >
                挂饵并抛竿
              </button>
            </div>
            {pondBaits.length > 0 && (
              <div className="ap-bait-picker">
                <label>当前挂钩</label>
                <select
                  value={activePond.angler.activeBaitId ?? ''}
                  onChange={(e) => void handleEquipBait(e.target.value)}
                >
                  <option value="">（无特定鱼饵 · 按池塘主题探索）</option>
                  {pondBaits.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}（用{b.timesUsed} · 留{b.fishKept}）
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* 3. 水质偏好与数据源 */}
          <div className="ap-side-card">
            <div className="ap-side-head">
              <strong>水质进化与水源</strong>
              <span className="ap-side-sub">留存 {Math.round((activeStats?.keepRate ?? 0) * 100)}%</span>
            </div>
            <div className="ap-water-taste">
              {activePond.waterMemory.tasteProfile || '留/放鱼获后会自动沉淀池主品味并屏蔽同类杂鱼。'}
            </div>
            {activePond.waterMemory.antiPatterns.length > 0 && (
              <div className="ap-anti-list">
                {activePond.waterMemory.antiPatterns.slice(0, 6).map((a) => (
                  <span key={a.reasonTag} className="ap-anti-chip" title={a.summary}>
                    过滤 {a.reasonTag} ×{a.hitCount}
                  </span>
                ))}
              </div>
            )}
            {activePond.sources.length > 0 && (
              <div className="ap-src-list">
                {activePond.sources.map((s) => (
                  <div key={s.id} className="ap-src-item">
                    <span>
                      {SOURCE_KIND_META[s.kind].label} · <strong>{s.name}</strong>
                    </span>
                    <small>{s.target}</small>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 4. 灵池动态 */}
          <div className="ap-side-card">
            <div className="ap-side-head">
              <strong>近期动态</strong>
              <span className="ap-side-sub">{state.logs.length}</span>
            </div>
            <div className="ap-log-list">
              {state.logs.length === 0 ? (
                <p className="ap-muted">等待第一竿入水…</p>
              ) : (
                state.logs.slice(0, 10).map((log) => (
                  <div key={log.id} className={`ap-log-item is-${log.tone}`}>
                    <span>{log.text}</span>
                    {log.sessionId && (
                      <button
                        type="button"
                        className="ap-link-btn"
                        onClick={() => openAgentSession(log.sessionId!)}
                      >
                        会话 ↗
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </aside>
      </main>

      {pondModalMode && (
        <PondModal
          initialPond={pondModalMode === 'edit' ? activePond : null}
          allPonds={ponds}
          agents={state.agents}
          saving={busyKey === 'save-pond' || busyKey === 'delete-pond'}
          onClose={() => setPondModalMode(null)}
          onSave={handleSavePond}
          onDelete={pondModalMode === 'edit' ? handleDeletePond : undefined}
        />
      )}

      {actionModal && (
        <DeepDiveModal
          mode={actionModal.mode}
          fish={actionModal.fish}
          ponds={ponds}
          defaultTargetPondId={activePond.downstreamPondId}
          busy={busyKey === `modal:${actionModal.fish.path}`}
          onClose={() => setActionModal(null)}
          onConfirm={handleConfirmModalAction}
        />
      )}
    </div>
  )
}

const POND_STYLES = `
.ap-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: #10151b;
  color: #e6dfd1;
  font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", sans-serif;
  overflow: hidden;
}
.ap-center { align-items: center; justify-content: center; }
.ap-loading, .ap-error-box {
  padding: 20px 24px;
  border-radius: 12px;
  background: #171f28;
  border: 1px solid rgba(243,234,216,0.1);
  font-size: 13px;
}

.ap-topbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 14px;
  background: #131920;
  border-bottom: 1px solid rgba(243,234,216,0.08);
  flex-wrap: wrap;
}
.ap-pond-tabs { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ap-pond-tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 11px;
  border-radius: 8px;
  border: 1px solid rgba(243,234,216,0.08);
  background: rgba(243,234,216,0.025);
  color: #9aa7b4;
  font-size: 12.5px;
  cursor: pointer;
  transition: all .15s;
}
.ap-pond-tab:hover { background: rgba(243,234,216,0.06); color: #f3ead8; }
.ap-pond-tab.is-active {
  background: rgba(232,184,109,0.12);
  border-color: rgba(232,184,109,0.34);
  color: #f7efe0;
  font-weight: 500;
}
.ap-pond-tab.is-add { border-style: dashed; color: #e8b86d; border-color: rgba(232,184,109,0.32); }
.ap-tab-dot { width: 7px; height: 7px; border-radius: 999px; flex-shrink: 0; }
.ap-pill {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(0,0,0,0.34);
  font-size: 11px;
  color: #9aa7b4;
}
.ap-pill.is-full { background: rgba(232, 184, 109, 0.24); color: #f4cf86; }

.ap-top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ap-sky-switcher {
  display: inline-flex;
  padding: 2px;
  border-radius: 8px;
  background: rgba(0,0,0,0.28);
  border: 1px solid rgba(243,234,216,0.08);
}
.ap-sky-btn {
  padding: 3px 8px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: #9aa7b4;
  font-size: 11.5px;
  cursor: pointer;
  transition: all .14s;
}
.ap-sky-btn:hover { color: #f3ead8; }
.ap-sky-btn.is-active {
  background: rgba(232,184,109,0.18);
  color: #f7efe0;
  font-weight: 500;
}

.ap-btn {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid rgba(243,234,216,0.12);
  background: rgba(243,234,216,0.04);
  color: #e6dfd1;
  font-size: 12.5px;
  cursor: pointer;
  transition: all .15s;
}
.ap-btn:hover:not(:disabled) { background: rgba(243,234,216,0.09); border-color: rgba(243,234,216,0.24); color: #fff; }
.ap-btn:disabled { opacity: .45; cursor: not-allowed; }
.ap-btn.is-primary { background: #2a8579; border-color: #3ca395; color: #f7efe0; font-weight: 500; }
.ap-btn.is-primary:hover:not(:disabled) { background: #237268; }
.ap-btn.is-amber { background: rgba(232,184,109,0.18); border-color: rgba(232,184,109,0.48); color: #f7dfad; font-weight: 500; }
.ap-btn.is-warn { background: rgba(232,184,109,0.14); border-color: rgba(232,184,109,0.38); color: #f4cf86; }
.ap-btn.is-danger { background: rgba(224,108,101,0.14); border-color: rgba(224,108,101,0.38); color: #f4a49f; }

.ap-hero {
  flex-shrink: 0;
  position: relative;
  height: 224px;
  border-bottom: 1px solid rgba(243,234,216,0.1);
  background: #141a24;
  overflow: hidden;
}
.ap-pond-canvas {
  width: 100%;
  height: 100%;
  display: block;
  cursor: pointer;
  image-rendering: pixelated;
  image-rendering: crisp-edges;
}

.ap-subject-pill {
  position: absolute;
  top: 10px;
  left: 12px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 44%;
  padding: 5px 11px;
  border-radius: 8px;
  background: rgba(16, 21, 27, 0.72);
  border: 1px solid rgba(243,234,216,0.14);
  backdrop-filter: blur(6px);
  color: #d6cebe;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ap-subject-pill:hover { border-color: rgba(232,184,109,0.45); color: #fff; }
.ap-subject-pill strong { color: #f7efe0; font-weight: 600; }
.ap-subject-dot { width: 7px; height: 7px; border-radius: 999px; flex-shrink: 0; }

.ap-hero-hud {
  position: absolute;
  top: 10px;
  right: 12px;
  display: flex;
  gap: 6px;
  pointer-events: none;
}
.ap-hud-chip {
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 4px 10px;
  border-radius: 8px;
  background: rgba(16, 21, 27, 0.72);
  border: 1px solid rgba(243,234,216,0.12);
  backdrop-filter: blur(6px);
  color: #f3ead8;
  text-align: left;
}
.ap-hud-chip.is-clickable { cursor: pointer; }
.ap-hud-chip.is-clickable:hover { border-color: rgba(232,184,109,0.5); }
.ap-hud-k { font-size: 10px; color: #a7b1bc; }
.ap-hud-chip strong { font-size: 12px; font-weight: 600; }
.is-warn-text { color: #f4cf86; }

.ap-toast {
  position: fixed;
  bottom: 18px;
  right: 22px;
  z-index: 60;
  padding: 9px 14px;
  border-radius: 10px;
  background: #1a222c;
  border: 1px solid rgba(232,184,109,0.4);
  color: #f7efe0;
  font-size: 12.5px;
  box-shadow: 0 12px 32px rgba(0,0,0,0.5);
}

.ap-workspace {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 304px;
  gap: 14px;
  padding: 12px 14px;
  overflow: hidden;
}
@media (max-width: 960px) {
  .ap-workspace { grid-template-columns: 1fr; overflow-y: auto; }
}

.ap-main-col {
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: 10px;
  overflow: hidden;
}

.ap-setup-banner {
  flex-shrink: 0;
  padding: 14px 16px;
  border-radius: 12px;
  background: linear-gradient(180deg, rgba(232, 184, 109, 0.1), rgba(22, 29, 37, 0.94));
  border: 1px solid rgba(232, 184, 109, 0.3);
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.ap-setup-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
.ap-setup-head strong { font-size: 13.5px; color: #f7efe0; }
.ap-setup-head p { margin: 2px 0 0; font-size: 12px; color: #9aa7b4; }
.ap-setup-foot { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }

.ap-subtabs {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}
.ap-subtab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: #9aa7b4;
  font-size: 12.5px;
  cursor: pointer;
}
.ap-subtab:hover { color: #f3ead8; background: rgba(243,234,216,0.04); }
.ap-subtab.is-active {
  background: rgba(243,234,216,0.08);
  border-color: rgba(243,234,216,0.12);
  color: #f7efe0;
  font-weight: 500;
}
.ap-subtab span { padding: 0 6px; border-radius: 999px; background: rgba(0,0,0,0.32); font-size: 11px; }
.ap-subtab-spacer { flex: 1; }
.is-muted-link { color: #9aa7b4 !important; }

.ap-fish-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-right: 4px;
}
.ap-empty-card {
  padding: 28px 20px;
  border-radius: 12px;
  border: 1px dashed rgba(243,234,216,0.14);
  background: rgba(243,234,216,0.02);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
}
.ap-empty-card p { margin: 0; font-size: 12.5px; color: #9aa7b4; }

.ap-fish-card {
  flex-shrink: 0;
  padding: 12px 14px;
  border-radius: 10px;
  background: #161d25;
  border: 1px solid rgba(243,234,216,0.07);
  border-left: 3px solid #64748b;
  display: flex;
  flex-direction: column;
  gap: 7px;
  cursor: pointer;
  transition: background .15s, border-color .15s;
}
.ap-fish-card:hover { background: #1a232d; border-color: rgba(243,234,216,0.15); }
.ap-fish-card.is-selected {
  background: #1d2732;
  border-color: rgba(232, 184, 109, 0.5);
}
.ap-fish-card.is-diving { border-color: rgba(56, 189, 248, 0.48); }

.ap-fish-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.ap-fish-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ap-slot-num {
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(232,184,109,0.16);
  color: #f4cf86;
  font-size: 11px;
  font-weight: 600;
}
.ap-rarity-dot { width: 6px; height: 6px; border-radius: 999px; }
.ap-meta-chip { font-size: 11.5px; color: #9aa7b4; }
.ap-meta-chip.is-cyan { color: #7dd3fc; }
.ap-meta-chip.is-gold { color: #f4cf86; font-weight: 500; }
.ap-head-right { display: flex; align-items: center; gap: 10px; }
.ap-state-text { font-size: 11px; color: #758392; }

.ap-fish-title {
  color: #f7efe0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.42;
}
.ap-fish-summary {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.54;
  color: #a9b4bf;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.ap-fish-summary.is-expanded {
  display: block;
  color: #d6d1c6;
}

.ap-payload-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 6px;
  margin-top: 2px;
}
.ap-payload-item {
  padding: 7px 9px;
  border-radius: 8px;
  background: rgba(243,234,216,0.03);
  border: 1px solid rgba(243,234,216,0.07);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ap-payload-item span { font-size: 10.5px; color: #758392; }
.ap-payload-item strong { font-size: 12px; font-weight: 500; color: #e6dfd1; line-height: 1.42; }

.ap-fish-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 11.5px;
  color: #758392;
}
.ap-expand-tip { color: #5b6877; margin-left: auto; }
.ap-fish-meta a, .ap-link-btn {
  background: none;
  border: none;
  padding: 0;
  color: #e8b86d;
  font-size: 11.5px;
  cursor: pointer;
  text-decoration: none;
}
.ap-fish-meta a:hover, .ap-link-btn:hover { text-decoration: underline; }

.ap-fish-actions { display: flex; gap: 6px; flex-wrap: wrap; padding-top: 2px; }
.ap-act-btn {
  padding: 4px 10px;
  border-radius: 7px;
  border: 1px solid rgba(243,234,216,0.1);
  background: rgba(243,234,216,0.03);
  color: #d6cebe;
  font-size: 12px;
  cursor: pointer;
  transition: all .14s;
}
.ap-act-btn:hover:not(:disabled) { background: rgba(243,234,216,0.09); color: #fff; border-color: rgba(243,234,216,0.22); }
.ap-act-btn:disabled { opacity: .45; cursor: not-allowed; }
.ap-act-btn.is-keep { background: rgba(47,158,143,0.16); border-color: rgba(60,184,167,0.42); color: #82e3d4; font-weight: 500; }
.ap-act-btn.is-release.is-open, .ap-act-btn.is-release:hover { background: rgba(224,108,101,0.16); border-color: rgba(224,108,101,0.42); color: #f4a49f; }
.ap-act-btn.is-ghost { border-color: transparent; color: #9aa7b4; }

.ap-release-bar {
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(127, 29, 29, 0.22);
  border: 1px solid rgba(224, 108, 101, 0.3);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ap-release-label { font-size: 11.5px; color: #f8c5c1; }
.ap-reason-pills { display: flex; gap: 6px; flex-wrap: wrap; }
.ap-reason-pill {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid rgba(244,164,159,0.36);
  background: rgba(16,21,27,0.68);
  color: #f8c5c1;
  font-size: 11.5px;
  cursor: pointer;
}
.ap-reason-pill:hover { background: rgba(224,108,101,0.36); color: #fff; }

.ap-side-col {
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
  padding-right: 3px;
}
.ap-side-card {
  flex-shrink: 0;
  padding: 12px;
  border-radius: 10px;
  background: #161d25;
  border: 1px solid rgba(243,234,216,0.07);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ap-side-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12.5px; color: #f7efe0; }
.ap-side-sub { font-size: 11px; color: #758392; }

.ap-anchor-kv { display: flex; flex-direction: column; gap: 6px; font-size: 12px; }
.ap-anchor-kv > div { display: flex; gap: 8px; align-items: baseline; }
.ap-anchor-kv span { width: 32px; flex-shrink: 0; color: #758392; font-size: 11px; }
.ap-anchor-kv strong { color: #e6dfd1; font-weight: 500; word-break: break-word; }
.ap-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #9aa7b4 !important; }

.ap-input, .ap-textarea, .ap-bait-picker select, .ap-field input, .ap-field textarea, .ap-field select {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid rgba(243,234,216,0.11);
  background: #10151b;
  color: #f3ead8;
  font-size: 12.5px;
  font-family: inherit;
}
.ap-input:focus, .ap-textarea:focus, .ap-field input:focus, .ap-field textarea:focus {
  outline: none;
  border-color: rgba(232, 184, 109, 0.55);
}
.ap-bait-picker { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; color: #9aa7b4; }
.ap-btn-row { display: flex; gap: 6px; align-items: center; }

.ap-water-taste { font-size: 12px; color: #9aa7b4; line-height: 1.5; padding: 7px 9px; border-radius: 8px; background: rgba(243,234,216,0.025); }
.ap-anti-list { display: flex; flex-wrap: wrap; gap: 5px; }
.ap-anti-chip {
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(224,108,101,0.14);
  color: #f4a49f;
  font-size: 11px;
}

.ap-src-list { display: flex; flex-direction: column; gap: 5px; }
.ap-src-item { display: flex; flex-direction: column; gap: 2px; padding: 6px 8px; border-radius: 7px; background: rgba(243,234,216,0.025); font-size: 11.5px; }
.ap-src-item small { color: #758392; font-size: 11px; word-break: break-all; }
.ap-muted { margin: 0; font-size: 12px; color: #758392; }

.ap-log-list { display: flex; flex-direction: column; gap: 5px; max-height: 180px; overflow-y: auto; }
.ap-log-item {
  font-size: 11.5px;
  line-height: 1.4;
  padding: 5px 8px;
  border-radius: 6px;
  background: rgba(243,234,216,0.025);
  display: flex;
  justify-content: space-between;
  gap: 6px;
  color: #d6cebe;
}
.ap-log-item.is-good { border-left: 2px solid #3ca395; }
.ap-log-item.is-warn { border-left: 2px solid #e8b86d; }
.ap-log-item.is-error { border-left: 2px solid #e06c65; }
.ap-log-item.is-info { border-left: 2px solid #60a5fa; }

.ap-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: rgba(6, 9, 14, 0.78);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.ap-modal {
  width: min(680px, 95vw);
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  background: #161d25;
  border: 1px solid rgba(243,234,216,0.14);
  box-shadow: 0 24px 60px rgba(0,0,0,0.65);
  overflow: hidden;
}
.ap-modal.is-compact { width: min(460px, 94vw); }
.ap-modal-head, .ap-modal-foot {
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid rgba(243,234,216,0.08);
}
.ap-modal-foot { border-bottom: none; border-top: 1px solid rgba(243,234,216,0.08); }
.ap-modal-head h3 { margin: 0; font-size: 14.5px; font-weight: 600; color: #f7efe0; }
.ap-modal-body { padding: 14px 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
.ap-section-box {
  padding: 11px 12px;
  border-radius: 10px;
  background: rgba(232, 184, 109, 0.08);
  border: 1px solid rgba(232, 184, 109, 0.24);
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.ap-section-title { font-size: 12px; font-weight: 600; color: #e8b86d; }
.ap-hint-inline { font-size: 12px; color: #758392; padding: 6px 8px; border-radius: 7px; background: rgba(243,234,216,0.02); }
.ap-color-row { display: flex; gap: 8px; align-items: center; height: 32px; }
.ap-color-dot {
  width: 20px;
  height: 20px;
  border-radius: 999px;
  border: 2px solid transparent;
  cursor: pointer;
}
.ap-color-dot.is-active { border-color: #f7efe0; transform: scale(1.12); }

.ap-icon-btn { background: none; border: none; color: #9aa7b4; cursor: pointer; font-size: 14px; padding: 4px 6px; }
.ap-icon-btn:hover { color: #fff; }
.ap-field { display: flex; flex-direction: column; gap: 5px; }
.ap-field label { font-size: 11.5px; color: #9aa7b4; }
.ap-field-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.ap-mini-btn { padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(243,234,216,0.12); background: rgba(243,234,216,0.04); color: #d6cebe; font-size: 11px; cursor: pointer; }
.ap-mini-btn:hover { background: rgba(243,234,216,0.09); color: #fff; }
.ap-tpl-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.ap-tpl-btn {
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid rgba(243,234,216,0.08);
  background: rgba(243,234,216,0.025);
  color: #e6dfd1;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ap-tpl-btn span { font-size: 11px; color: #9aa7b4; }
.ap-tpl-btn.is-active { border-color: #e8b86d; background: rgba(232,184,109,0.14); }
.ap-row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.ap-row-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.ap-source-list { display: flex; flex-direction: column; gap: 6px; }
.ap-source-edit-row { display: flex; gap: 6px; align-items: center; }
.ap-quote-box { padding: 9px 11px; border-radius: 9px; background: rgba(243,234,216,0.03); border-left: 3px solid #e8b86d; display: flex; flex-direction: column; gap: 3px; font-size: 12.5px; }
.ap-quote-box span { font-size: 11px; color: #9aa7b4; }
.ap-checkbox-row { display: flex !important; flex-direction: row !important; align-items: center; gap: 6px; margin-top: 4px; color: #d6cebe !important; font-size: 12px; cursor: pointer; }
.ap-checkbox-row input { width: auto; }
`
