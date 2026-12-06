/** 灵池垂钓（agent-pond）主工作台：轻动态小池塘 + 浮标上限背压 + 极简四键收菜 + 水质进化侧栏。 */
import { useCallback, useEffect, useMemo, useState } from 'react'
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
  deletePondApi,
  fetchPondState,
  openAgentSession,
  revealRecordInWorkbench,
  upsertPondApi,
} from './api.ts'
import { DeepDiveModal } from './modals/DeepDiveModal.tsx'
import { PondModal } from './modals/PondModal.tsx'
import { PondCanvas } from './pond-canvas.tsx'

type FishTab = 'hooked' | 'kept' | 'released'

export function AgentPondPanel() {
  const [state, setState] = useState<PondStatePayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const [activePondId, setActivePondId] = useState<string>('pond-req')
  const [fishTab, setFishTab] = useState<FishTab>('hooked')
  const [selectedFishPath, setSelectedFishPath] = useState<string | null>(null)
  const [releasingPath, setReleasingPath] = useState<string | null>(null)

  const [pondModalMode, setPondModalMode] = useState<'create' | 'edit' | null>(null)
  const [actionModal, setActionModal] = useState<{ mode: 'dig_deeper' | 'feed_to_pond'; fish: FishRecordView } | null>(null)

  const [seedInput, setSeedInput] = useState('')
  const [seedName, setSeedName] = useState('')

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

  const pondFish = useMemo(() => {
    if (!state || !activePond) return []
    return state.fish.filter((f) => f.pondId === activePond.id)
  }, [state, activePond])

  const hookedFish = useMemo(
    () => pondFish.filter((f) => f.state === 'hooked' || f.state === 'diving'),
    [pondFish],
  )
  const keptFish = useMemo(
    () => [...pondFish.filter((f) => f.state === 'kept')].sort((a, b) => b.weight - a.weight || b.updatedAt - a.updatedAt),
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

  const handleSelectFishFromCanvas = (fishPath: string) => {
    setSelectedFishPath(fishPath)
    const hit = pondFish.find((f) => f.path === fishPath)
    if (hit) {
      if (hit.state === 'hooked' || hit.state === 'diving') setFishTab('hooked')
      else if (hit.state === 'kept') setFishTab('kept')
      else if (hit.state === 'released') setFishTab('released')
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
    } catch (err) {
      showToast(`抛竿失败：${String(err)}`)
    } finally {
      setBusyKey(null)
    }
  }

  const handlePreset = async () => {
    setBusyKey('preset')
    try {
      const res = await applyStarterPresetApi()
      setState(res.state)
      showToast(`✨ 已投放 ${res.created.length} 条体验活鱼，快试试四键收菜！`)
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
      showToast(`🧺 ${res.message}`)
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
      showToast(`🌊 ${res.message}`)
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
        showToast(`📤 已导出「${fish.title}」Markdown 并复制到剪贴板`)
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
        showToast(`🌱 已将灵感种子挂上鱼钩：${res.bait.name}`)
      }
    } catch (err) {
      showToast(String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleEquipBait = async (baitId: string) => {
    if (!activePond) return
    await upsertPondApi({
      ...activePond,
      angler: {
        ...activePond.angler,
        activeBaitId: baitId || null,
      },
    }).then((res) => {
      setState(res.state)
      showToast(baitId ? '🪱 已切换当前鱼饵' : '已卸下鱼饵')
    })
  }

  if (loading) {
    return (
      <div className="ap-root ap-center">
        <style>{POND_STYLES}</style>
        <div className="ap-loading">🎣 正在注水建池并加载 #鱼获 超标签…</div>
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

  const totalFishAllPonds = state.fish.length
  const anglerLabel =
    activeStats?.anglerState === 'casting'
      ? '垂钓中…'
      : activeStats?.anglerState === 'paused_full'
        ? '浮标满额停竿'
        : activeStats?.anglerState === 'paused_manual'
          ? '休渔中'
          : '待命中'

  return (
    <div className="ap-root">
      <style>{POND_STYLES}</style>

      {/* 顶部池塘切换与全局工具栏 */}
      <header className="ap-topbar">
        <div className="ap-pond-tabs">
          {ponds.map((p) => {
            const st = state.pondStats[p.id]
            const tpl = POND_TEMPLATES[p.templateKey]
            const active = p.id === activePond.id
            return (
              <button
                key={p.id}
                type="button"
                className={`ap-pond-tab${active ? ' is-active' : ''}`}
                style={active ? { borderColor: p.accentColor } : undefined}
                onClick={() => {
                  setActivePondId(p.id)
                  setSelectedFishPath(null)
                  setReleasingPath(null)
                }}
              >
                <span>{tpl.emoji}</span>
                <span>{p.name}</span>
                <span className={`ap-pill${st?.isFull ? ' is-full' : ''}`}>
                  {st?.hookedCount ?? 0}/{p.maxPendingHooks}
                </span>
              </button>
            )
          })}
          <button type="button" className="ap-pond-tab is-add" onClick={() => setPondModalMode('create')}>
            ＋ 建池塘
          </button>
        </div>

        <div className="ap-top-actions">
          {totalFishAllPonds === 0 && (
            <button
              type="button"
              className="ap-btn is-amber"
              disabled={busyKey === 'preset'}
              onClick={() => void handlePreset()}
            >
              {busyKey === 'preset' ? '投放中…' : '✨ 一键体验预设'}
            </button>
          )}
          <button type="button" className="ap-btn" onClick={() => setPondModalMode('edit')}>
            ⚙️ 池塘设置
          </button>
          <button
            type="button"
            className={`ap-btn ${activeStats?.isFull ? 'is-warn' : 'is-primary'}`}
            disabled={busyKey === 'cast'}
            onClick={() => void handleCast()}
          >
            {busyKey === 'cast'
              ? '抛竿中…'
              : activeStats?.isFull
                ? `🛟 浮标已满 (${activeStats.hookedCount}/${activePond.maxPendingHooks})`
                : '🎣 立即抛竿'}
          </button>
        </div>
      </header>

      {/* 轻动态小池塘 Hero 区 */}
      <section className="ap-hero">
        <PondCanvas
          pond={activePond}
          stats={activeStats}
          fish={pondFish}
          selectedFishPath={selectedFishPath}
          onSelectFish={handleSelectFishFromCanvas}
          onClickAngler={() => {
            if (activePond.angler.agentId) openAgentSession(activePond.angler.agentId)
            else setPondModalMode('edit')
          }}
        />
        <div className="ap-hero-hud">
          <div className="ap-hud-chip">
            <span className="ap-hud-k">浮标背压</span>
            <strong className={activeStats?.isFull ? 'is-warn-text' : ''}>
              {activeStats?.hookedCount ?? 0} / {activePond.maxPendingHooks}
            </strong>
          </div>
          <div className="ap-hud-chip">
            <span className="ap-hud-k">池塘肥沃度</span>
            <strong>{activeStats?.fertilityScore ?? 50}%</strong>
          </div>
          <div className="ap-hud-chip">
            <span className="ap-hud-k">留存命中率</span>
            <strong>{Math.round((activeStats?.keepRate ?? 0) * 100)}%</strong>
          </div>
          <div className="ap-hud-chip">
            <span className="ap-hud-k">拦截杂鱼</span>
            <strong>🛡️ {activePond.noiseBlockedCount}</strong>
          </div>
          <button
            type="button"
            className="ap-hud-chip is-clickable"
            onClick={() => {
              if (activePond.angler.agentId) openAgentSession(activePond.angler.agentId)
              else setPondModalMode('edit')
            }}
            title="点击直达钓手 Agent 实时会话，或配置绑定"
          >
            <span className="ap-hud-k">钓手 · {activePond.angler.name}</span>
            <strong>
              {activeStats?.anglerBusy ? '⚡ ' : ''}
              {anglerLabel}
            </strong>
          </button>
        </div>
      </section>

      {toast && <div className="ap-toast">{toast}</div>}

      {/* 下方双栏高信息密度工作台 */}
      <main className="ap-workspace">
        {/* 左栏：鱼获收菜区 & 鱼篓资产 */}
        <section className="ap-main-col">
          <div className="ap-subtabs">
            <button
              type="button"
              className={`ap-subtab${fishTab === 'hooked' ? ' is-active' : ''}`}
              onClick={() => setFishTab('hooked')}
            >
              🎣 咬钩待提 <span>{hookedFish.length}</span>
            </button>
            <button
              type="button"
              className={`ap-subtab${fishTab === 'kept' ? ' is-active' : ''}`}
              onClick={() => setFishTab('kept')}
            >
              🧺 鱼篓资产 <span>{keptFish.length}</span>
            </button>
            <button
              type="button"
              className={`ap-subtab${fishTab === 'released' ? ' is-active' : ''}`}
              onClick={() => setFishTab('released')}
            >
              🌊 已放生样本 <span>{releasedFish.length}</span>
            </button>
            <span className="ap-subtab-spacer" />
            <span className="ap-subtab-hint">
              {fishTab === 'hooked'
                ? '浮标满额自动停竿，留/放即可释放坑位并进化水质'
                : fishTab === 'kept'
                  ? '按斤两降序排列，多次跨源佐证自动长成 👑 鱼王'
                  : '放生样本自动进入负反馈拦截库，防止钓手反复报重复噪声'}
            </span>
          </div>

          {activeList.length === 0 ? (
            <div className="ap-empty-card">
              {fishTab === 'hooked' ? (
                <>
                  <strong>水面暂无咬钩浮标</strong>
                  <p>点右上角「🎣 立即抛竿」派钓手按双水源探索，或在右侧丢一颗灵感种子下水；也可以一键投放体验预设。</p>
                  <div className="ap-btn-row">
                    <button type="button" className="ap-btn is-primary" onClick={() => void handleCast()}>
                      🎣 立即抛竿
                    </button>
                    <button type="button" className="ap-btn is-amber" onClick={() => void handlePreset()}>
                      ✨ 投放体验预设
                    </button>
                  </div>
                </>
              ) : fishTab === 'kept' ? (
                <>
                  <strong>鱼篓还是空的</strong>
                  <p>去「咬钩待提」把真正有价值的需求/方案鱼收入鱼篓吧。</p>
                </>
              ) : (
                <>
                  <strong>还没有放生样本</strong>
                  <p>放生不合胃口的杂鱼，会让池塘的水质偏好越来越精准。</p>
                </>
              )}
            </div>
          ) : (
            <div className="ap-fish-list">
              {activeList.map((fish) => {
                const rarity = RARITY_META[fish.rarity]
                const isSel = selectedFishPath === fish.path
                const showReleaseMenu = releasingPath === fish.path
                const isKing = activeStats?.kingFishPath === fish.path && fish.weight >= 3

                return (
                  <article
                    key={fish.path}
                    className={`ap-fish-card${isSel ? ' is-selected' : ''}${fish.state === 'diving' ? ' is-diving' : ''}`}
                    onClick={() => setSelectedFishPath(fish.path)}
                  >
                    <div className="ap-fish-head">
                      <div className="ap-fish-badges">
                        <span className="ap-badge" style={{ borderColor: rarity.color, color: rarity.color }}>
                          {fish.rarity === 'legendary' ? '👑 ' : ''}
                          {rarity.label}
                        </span>
                        <span className="ap-badge is-neutral">{fish.species}</span>
                        <span className="ap-badge is-weight">⚖️ {fish.weight} 斤</span>
                        <span className="ap-badge is-neutral">📎 {fish.corroborationCount} 佐证</span>
                        {fish.version > 1 && <span className="ap-badge is-cyan">v{fish.version}</span>}
                        {isKing && <span className="ap-badge is-gold">池塘鱼王</span>}
                        {fish.state === 'diving' && <span className="ap-badge is-cyan">🤿 深潜挖掘中…</span>}
                        {fish.hasUnreadUpdate && <span className="ap-badge is-gold">✨ 新进化</span>}
                      </div>
                      <span className="ap-state-text">{FISH_STATE_LABEL[fish.state]}</span>
                    </div>

                    <button
                      type="button"
                      className="ap-fish-title"
                      onClick={(e) => {
                        e.stopPropagation()
                        revealRecordInWorkbench(fish.collection, fish.recordId)
                      }}
                      title="点击在 BIU 右侧分屏打开真实 /pages 原文"
                    >
                      {fish.title}
                      <span className="ap-open-hint">打开原页 ↗</span>
                    </button>

                    <p className="ap-fish-summary">{fish.summary}</p>

                    {Object.keys(fish.payload).length > 0 && (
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
                      <span>来源：{fish.sourceLabel}</span>
                      {fish.sourceUrl && (
                        <a
                          href={fish.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                        >
                          查看原链接 ↗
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
                          ↖ 上游血缘：{fish.parentFishPath}
                        </button>
                      )}
                      {fish.fedDownstreamCount > 0 && <span>🪱 已投喂下游 {fish.fedDownstreamCount} 次</span>}
                      {fish.releaseReason && <span className="is-warn-text">放生原因：{fish.releaseReason}</span>}
                    </div>

                    {/* 极简四键操作条 */}
                    {fish.state !== 'released' && (
                      <div className="ap-fish-actions" onClick={(e) => e.stopPropagation()}>
                        {fish.state === 'hooked' && (
                          <button
                            type="button"
                            className="ap-act-btn is-keep"
                            disabled={busyKey === `keep:${fish.path}`}
                            onClick={() => void handleQuickKeep(fish)}
                          >
                            🧺 留进鱼篓
                          </button>
                        )}
                        <button
                          type="button"
                          className={`ap-act-btn is-release${showReleaseMenu ? ' is-open' : ''}`}
                          onClick={() => setReleasingPath(showReleaseMenu ? null : fish.path)}
                        >
                          🌊 放生
                        </button>
                        <button
                          type="button"
                          className="ap-act-btn is-dive"
                          disabled={fish.state === 'diving'}
                          onClick={() => setActionModal({ mode: 'dig_deeper', fish })}
                        >
                          🤿 放回深挖
                        </button>
                        {ponds.length > 1 && (
                          <button
                            type="button"
                            className="ap-act-btn is-feed"
                            onClick={() => setActionModal({ mode: 'feed_to_pond', fish })}
                          >
                            🪱 投喂下游
                          </button>
                        )}
                        <button
                          type="button"
                          className="ap-act-btn"
                          disabled={busyKey === `export:${fish.path}`}
                          onClick={() => void handleExportMd(fish)}
                        >
                          📤 导出 MD
                        </button>
                      </div>
                    )}

                    {/* 一键放生快捷原因胶囊（点即放生并进化水质） */}
                    {showReleaseMenu && (
                      <div className="ap-release-bar" onClick={(e) => e.stopPropagation()}>
                        <span className="ap-release-label">选个放生原因（立刻沉淀进水质过滤）：</span>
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

        {/* 右栏：投种子/调鱼饵、双水源、水质进化记忆与运行日志 */}
        <aside className="ap-side-col">
          {/* 1. 快速丢灵感种子 / 调鱼饵 */}
          <div className="ap-side-card">
            <div className="ap-side-head">
              <strong>🌱 丢种子 / 调鱼饵</strong>
              <span className="ap-side-sub">引导钓手下一竿方向</span>
            </div>
            <input
              className="ap-input"
              value={seedName}
              onChange={(e) => setSeedName(e.target.value)}
              placeholder="鱼饵名（可选，如：AI 降本痛点）"
            />
            <textarea
              className="ap-textarea"
              rows={2}
              value={seedInput}
              onChange={(e) => setSeedInput(e.target.value)}
              placeholder="输入灵感碎片、想深挖的方向，或想捞的具体用户群体…"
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
                <label>当前挂钩鱼饵</label>
                <select
                  value={activePond.angler.activeBaitId ?? ''}
                  onChange={(e) => void handleEquipBait(e.target.value)}
                >
                  <option value="">（无特定鱼饵 · 自由巡钓）</option>
                  {pondBaits.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.kind === 'fish_ref' ? '🐟 ' : b.kind === 'seed_idea' ? '🌱 ' : '🪱 '}
                      {b.name}（用{b.timesUsed}次 · 留{b.fishKept}条）
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* 2. 水质记忆（越养越懂人） */}
          <div className="ap-side-card">
            <div className="ap-side-head">
              <strong>🧪 水质进化记忆</strong>
              <span className="ap-side-sub">肥沃度 {activeStats?.fertilityScore ?? 50}%</span>
            </div>
            <p className="ap-water-goal">{activePond.waterMemory.goal}</p>
            <div className="ap-water-taste">
              <span>当前池主品味：</span>
              {activePond.waterMemory.tasteProfile || '尚未积累足够留/放反馈，放生几条杂鱼试试！'}
            </div>
            {activePond.waterMemory.antiPatterns.length > 0 && (
              <div className="ap-anti-list">
                {activePond.waterMemory.antiPatterns.slice(0, 6).map((a) => (
                  <span key={a.reasonTag} className="ap-anti-chip" title={a.summary}>
                    🚫 {a.reasonTag} ×{a.hitCount}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* 3. 双水源状态 */}
          <div className="ap-side-card">
            <div className="ap-side-head">
              <strong>💧 池塘双水源</strong>
              <button type="button" className="ap-link-btn" onClick={() => setPondModalMode('edit')}>
                配置
              </button>
            </div>
            {activePond.sources.length === 0 ? (
              <p className="ap-muted">暂未配置水源，点右上角「配置」接入外部搜索或灵感种子。</p>
            ) : (
              <div className="ap-src-list">
                {activePond.sources.map((s) => (
                  <div key={s.id} className="ap-src-item">
                    <span>
                      {SOURCE_KIND_META[s.kind].icon} <strong>{s.name}</strong>
                    </span>
                    <small>{s.target || '（未填目标）'}</small>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 4. 实时日志 */}
          <div className="ap-side-card">
            <div className="ap-side-head">
              <strong>📜 灵池动态</strong>
              <span className="ap-side-sub">{state.logs.length} 条</span>
            </div>
            <div className="ap-log-list">
              {state.logs.length === 0 ? (
                <p className="ap-muted">等待第一竿入水…</p>
              ) : (
                state.logs.slice(0, 12).map((log) => (
                  <div key={log.id} className={`ap-log-item is-${log.tone}`}>
                    <span>{log.text}</span>
                    {log.sessionId && (
                      <button
                        type="button"
                        className="ap-link-btn"
                        onClick={() => openAgentSession(log.sessionId!)}
                      >
                        看会话 ↗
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
  background: #06131d;
  color: #e2e8f0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  overflow: hidden;
}
.ap-center { align-items: center; justify-content: center; }
.ap-loading, .ap-error-box { padding: 24px; border-radius: 12px; background: #0d2130; border: 1px solid rgba(148,163,184,0.2); }

.ap-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  background: #081926;
  border-bottom: 1px solid rgba(148,163,184,0.14);
  flex-wrap: wrap;
}
.ap-pond-tabs { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ap-pond-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: 999px;
  border: 1px solid rgba(148,163,184,0.22);
  background: rgba(15, 34, 50, 0.72);
  color: #cbd5e1;
  font-size: 12.5px;
  cursor: pointer;
  transition: all .15s;
}
.ap-pond-tab:hover { background: rgba(30, 58, 82, 0.9); color: #fff; }
.ap-pond-tab.is-active { background: rgba(14, 116, 144, 0.25); color: #fff; font-weight: 600; }
.ap-pond-tab.is-add { border-style: dashed; color: #7dd3fc; }
.ap-pill {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(15,23,42,0.75);
  font-size: 11px;
  color: #94a3b8;
}
.ap-pill.is-full { background: rgba(245, 158, 11, 0.28); color: #fcd34d; }

.ap-top-actions { display: flex; align-items: center; gap: 8px; }
.ap-btn {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid rgba(148,163,184,0.24);
  background: rgba(15, 34, 50, 0.85);
  color: #e2e8f0;
  font-size: 12.5px;
  cursor: pointer;
  transition: all .15s;
}
.ap-btn:hover:not(:disabled) { border-color: rgba(125,211,252,0.5); color: #fff; }
.ap-btn:disabled { opacity: .5; cursor: not-allowed; }
.ap-btn.is-primary { background: linear-gradient(135deg, #0284c7, #0d9488); border-color: transparent; color: #fff; font-weight: 600; }
.ap-btn.is-amber { background: linear-gradient(135deg, #d97706, #ea580c); border-color: transparent; color: #fff; font-weight: 600; }
.ap-btn.is-warn { background: rgba(245,158,11,0.2); border-color: rgba(251,191,36,0.5); color: #fde68a; }
.ap-btn.is-danger { background: rgba(220,38,38,0.18); border-color: rgba(248,113,113,0.45); color: #fca5a5; }

.ap-hero {
  position: relative;
  height: 204px;
  min-height: 184px;
  border-bottom: 1px solid rgba(148,163,184,0.16);
  background: #071a26;
}
.ap-pond-canvas {
  width: 100%;
  height: 100%;
  display: block;
  cursor: pointer;
}
.ap-hero-hud {
  position: absolute;
  top: 10px;
  right: 12px;
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
  pointer-events: none;
}
.ap-hud-chip {
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 5px 10px;
  border-radius: 9px;
  background: rgba(6, 19, 29, 0.78);
  border: 1px solid rgba(148,163,184,0.2);
  backdrop-filter: blur(6px);
  color: #e2e8f0;
  text-align: left;
}
.ap-hud-chip.is-clickable { cursor: pointer; }
.ap-hud-chip.is-clickable:hover { border-color: #38bdf8; }
.ap-hud-k { font-size: 10px; color: #94a3b8; }
.ap-hud-chip strong { font-size: 12.5px; }
.is-warn-text { color: #fbbf24; }

.ap-toast {
  position: fixed;
  bottom: 18px;
  right: 22px;
  z-index: 60;
  padding: 9px 14px;
  border-radius: 10px;
  background: rgba(15, 23, 42, 0.95);
  border: 1px solid rgba(56, 189, 248, 0.45);
  color: #f8fafc;
  font-size: 12.5px;
  box-shadow: 0 10px 30px rgba(0,0,0,0.45);
}

.ap-workspace {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 310px;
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
}
.ap-subtabs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ap-subtab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: 8px;
  border: 1px solid rgba(148,163,184,0.18);
  background: rgba(13, 33, 48, 0.7);
  color: #94a3b8;
  font-size: 12.5px;
  cursor: pointer;
}
.ap-subtab.is-active { background: rgba(56,189,248,0.16); border-color: rgba(56,189,248,0.45); color: #f8fafc; font-weight: 600; }
.ap-subtab span { padding: 0 6px; border-radius: 999px; background: rgba(15,23,42,0.7); font-size: 11px; }
.ap-subtab-spacer { flex: 1; }
.ap-subtab-hint { font-size: 11.5px; color: #64748b; }

.ap-fish-list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-right: 4px;
}
.ap-empty-card {
  padding: 28px 20px;
  border-radius: 12px;
  border: 1px dashed rgba(148,163,184,0.25);
  background: rgba(10, 26, 39, 0.65);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
}
.ap-empty-card p { margin: 0; font-size: 12.5px; color: #94a3b8; }

.ap-fish-card {
  padding: 13px 15px;
  border-radius: 12px;
  background: rgba(11, 29, 43, 0.88);
  border: 1px solid rgba(148,163,184,0.16);
  display: flex;
  flex-direction: column;
  gap: 8px;
  transition: border-color .15s, background .15s;
}
.ap-fish-card:hover { border-color: rgba(125,211,252,0.34); }
.ap-fish-card.is-selected { border-color: #facc15; background: rgba(15, 39, 58, 0.96); }
.ap-fish-card.is-diving { border-color: rgba(56, 189, 248, 0.55); }

.ap-fish-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.ap-fish-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ap-badge {
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid rgba(148,163,184,0.28);
  font-size: 11px;
  font-weight: 500;
}
.ap-badge.is-neutral { color: #cbd5e1; background: rgba(15,23,42,0.55); }
.ap-badge.is-weight { color: #fde68a; border-color: rgba(251,191,36,0.35); background: rgba(251,191,36,0.08); }
.ap-badge.is-cyan { color: #7dd3fc; border-color: rgba(56,189,248,0.4); background: rgba(56,189,248,0.12); }
.ap-badge.is-gold { color: #fef08a; border-color: rgba(250,204,21,0.5); background: rgba(250,204,21,0.16); }
.ap-state-text { font-size: 11.5px; color: #94a3b8; }

.ap-fish-title {
  background: none;
  border: none;
  padding: 0;
  color: #f8fafc;
  font-size: 14.5px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
}
.ap-fish-title:hover { color: #7dd3fc; }
.ap-open-hint { font-size: 11px; color: #38bdf8; font-weight: 400; opacity: .8; }
.ap-fish-summary { margin: 0; font-size: 12.8px; line-height: 1.55; color: #cbd5e1; }

.ap-payload-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 6px;
}
.ap-payload-item {
  padding: 6px 9px;
  border-radius: 8px;
  background: rgba(6, 19, 29, 0.72);
  border: 1px solid rgba(148,163,184,0.12);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ap-payload-item span { font-size: 10.5px; color: #64748b; }
.ap-payload-item strong { font-size: 12px; font-weight: 500; color: #e2e8f0; }

.ap-fish-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 11.5px;
  color: #94a3b8;
}
.ap-fish-meta a, .ap-link-btn {
  background: none;
  border: none;
  padding: 0;
  color: #38bdf8;
  font-size: 11.5px;
  cursor: pointer;
  text-decoration: none;
}
.ap-fish-meta a:hover, .ap-link-btn:hover { text-decoration: underline; }

.ap-fish-actions { display: flex; gap: 7px; flex-wrap: wrap; padding-top: 2px; }
.ap-act-btn {
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid rgba(148,163,184,0.22);
  background: rgba(15, 34, 50, 0.8);
  color: #e2e8f0;
  font-size: 12px;
  cursor: pointer;
  transition: all .15s;
}
.ap-act-btn:hover:not(:disabled) { border-color: rgba(226,232,240,0.45); background: rgba(30,58,82,0.95); }
.ap-act-btn:disabled { opacity: .45; cursor: not-allowed; }
.ap-act-btn.is-keep { border-color: rgba(52,211,153,0.45); background: rgba(16,185,129,0.14); color: #6ee7b7; }
.ap-act-btn.is-release.is-open, .ap-act-btn.is-release:hover { border-color: rgba(248,113,113,0.45); background: rgba(239,68,68,0.14); color: #fca5a5; }
.ap-act-btn.is-dive { border-color: rgba(56,189,248,0.4); color: #7dd3fc; }
.ap-act-btn.is-feed { border-color: rgba(192,132,252,0.4); color: #d8b4fe; }

.ap-release-bar {
  padding: 8px 10px;
  border-radius: 9px;
  background: rgba(127, 29, 29, 0.22);
  border: 1px solid rgba(248, 113, 113, 0.3);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ap-release-label { font-size: 11.5px; color: #fecaca; }
.ap-reason-pills { display: flex; gap: 6px; flex-wrap: wrap; }
.ap-reason-pill {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid rgba(252,165,165,0.4);
  background: rgba(15,23,42,0.7);
  color: #fecaca;
  font-size: 11.5px;
  cursor: pointer;
}
.ap-reason-pill:hover { background: rgba(239,68,68,0.35); color: #fff; }

.ap-side-col {
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
  padding-right: 2px;
}
.ap-side-card {
  padding: 12px;
  border-radius: 12px;
  background: rgba(10, 26, 39, 0.86);
  border: 1px solid rgba(148,163,184,0.15);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ap-side-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; }
.ap-side-sub { font-size: 11px; color: #64748b; }
.ap-input, .ap-textarea, .ap-bait-picker select, .ap-field input, .ap-field textarea, .ap-field select {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid rgba(148,163,184,0.22);
  background: rgba(6, 19, 29, 0.9);
  color: #f1f5f9;
  font-size: 12.5px;
  font-family: inherit;
}
.ap-bait-picker { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; color: #94a3b8; }
.ap-btn-row { display: flex; gap: 6px; align-items: center; }

.ap-water-goal { margin: 0; font-size: 12px; color: #cbd5e1; line-height: 1.45; }
.ap-water-taste { font-size: 11.8px; color: #94a3b8; line-height: 1.45; padding: 7px 9px; border-radius: 8px; background: rgba(6,19,29,0.7); }
.ap-water-taste span { color: #7dd3fc; font-weight: 500; }
.ap-anti-list { display: flex; flex-wrap: wrap; gap: 5px; }
.ap-anti-chip {
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(239,68,68,0.12);
  border: 1px solid rgba(248,113,113,0.28);
  color: #fca5a5;
  font-size: 11px;
}

.ap-src-list { display: flex; flex-direction: column; gap: 6px; }
.ap-src-item { display: flex; flex-direction: column; gap: 2px; padding: 6px 8px; border-radius: 8px; background: rgba(6,19,29,0.65); font-size: 12px; }
.ap-src-item small { color: #94a3b8; font-size: 11px; word-break: break-all; }
.ap-muted { margin: 0; font-size: 12px; color: #64748b; }

.ap-log-list { display: flex; flex-direction: column; gap: 6px; max-height: 200px; overflow-y: auto; }
.ap-log-item {
  font-size: 11.5px;
  line-height: 1.4;
  padding: 5px 7px;
  border-radius: 7px;
  background: rgba(6,19,29,0.65);
  display: flex;
  justify-content: space-between;
  gap: 6px;
}
.ap-log-item.is-good { border-left: 2px solid #34d399; }
.ap-log-item.is-warn { border-left: 2px solid #fbbf24; }
.ap-log-item.is-error { border-left: 2px solid #f87171; }
.ap-log-item.is-info { border-left: 2px solid #38bdf8; }

.ap-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: rgba(2, 6, 23, 0.72);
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
  background: #0a1c2b;
  border: 1px solid rgba(125,211,252,0.28);
  box-shadow: 0 24px 60px rgba(0,0,0,0.55);
  overflow: hidden;
}
.ap-modal.is-compact { width: min(480px, 94vw); }
.ap-modal-head, .ap-modal-foot {
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid rgba(148,163,184,0.14);
}
.ap-modal-foot { border-bottom: none; border-top: 1px solid rgba(148,163,184,0.14); }
.ap-modal-head h3 { margin: 0; font-size: 15px; }
.ap-modal-body { padding: 14px 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
.ap-icon-btn { background: none; border: none; color: #94a3b8; cursor: pointer; font-size: 14px; padding: 4px 6px; }
.ap-icon-btn:hover { color: #fff; }
.ap-field { display: flex; flex-direction: column; gap: 5px; }
.ap-field label { font-size: 12px; color: #94a3b8; }
.ap-field-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.ap-mini-btn { padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(148,163,184,0.25); background: rgba(15,34,50,0.8); color: #cbd5e1; font-size: 11px; cursor: pointer; }
.ap-tpl-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.ap-tpl-btn {
  padding: 9px 10px;
  border-radius: 10px;
  border: 1px solid rgba(148,163,184,0.2);
  background: rgba(6,19,29,0.75);
  color: #e2e8f0;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ap-tpl-btn span { font-size: 11px; color: #94a3b8; }
.ap-tpl-btn.is-active { border-color: #38bdf8; background: rgba(14,116,144,0.22); }
.ap-row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.ap-row-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.ap-source-list { display: flex; flex-direction: column; gap: 6px; }
.ap-source-edit-row { display: flex; gap: 6px; align-items: center; }
.ap-quote-box { padding: 9px 11px; border-radius: 9px; background: rgba(6,19,29,0.8); border-left: 3px solid #38bdf8; display: flex; flex-direction: column; gap: 3px; font-size: 12.5px; }
.ap-quote-box span { font-size: 11px; color: #94a3b8; }
.ap-checkbox-row { display: flex !important; flex-direction: row !important; align-items: center; gap: 6px; margin-top: 4px; color: #cbd5e1 !important; cursor: pointer; }
.ap-checkbox-row input { width: auto; }
`
