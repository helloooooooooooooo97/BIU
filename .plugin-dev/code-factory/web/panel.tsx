/** 代码工厂（code-factory）极简 Demo 面板：建筑 = Agent 车间，连线 = 传送带，小人 = 流动演化的真实 BIU Page。 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { FactoryBuilding, FactoryLink, FactoryStage, FactoryState, PageWalker } from '../host/index.ts'

const STAGES: Record<FactoryStage, { label: string; building: string; color: string; prop: string }> = {
  product: { label: '产品', building: '灵感穹顶', color: '#E5BE5C', prop: '◆ 蓝图' },
  design: { label: '设计', building: '美学圣殿', color: '#E06D53', prop: '◩ 画板' },
  dev: { label: '开发', building: '黑客工坊', color: '#3B82F6', prop: '▣ 代码块' },
  qa: { label: '测试', building: '守望灯塔', color: '#3BA676', prop: '⬡ 验收盾' },
  project: { label: '项目', building: '战略指挥塔', color: '#8B5CF6', prop: '♛ 里程碑' },
}

const STAGE_ORDER: FactoryStage[] = ['product', 'design', 'dev', 'qa', 'project']

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  return res.json() as Promise<T>
}

interface WalkerAnim {
  walkerId: string
  fromId: string
  toId: string
  progress: number
  advancing: boolean
}

export function CodeFactoryPanel() {
  const [state, setState] = useState<FactoryState>({ buildings: [], links: [], walkers: [] })
  const [selectedBuildingId, setSelectedBuildingId] = useState<string | null>(null)
  const [selectedWalkerId, setSelectedWalkerId] = useState<string | null>(null)
  const [linkMode, setLinkMode] = useState(false)
  const [linkFromId, setLinkFromId] = useState<string | null>(null)
  const [autoStream, setAutoStream] = useState(false)
  const [ideaInput, setIdeaInput] = useState('')
  const [toast, setToast] = useState<string | null>(null)
  const [livePageContent, setLivePageContent] = useState<string | null>(null)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stateRef = useRef<FactoryState>(state)
  stateRef.current = state
  const animsRef = useRef<Map<string, WalkerAnim>>(new Map())
  const dragRef = useRef<{ buildingId: string; dx: number; dy: number; moved: boolean } | null>(null)
  const hoverRef = useRef<{ walkerId: string | null; buildingId: string | null; mx: number; my: number }>({
    walkerId: null, buildingId: null, mx: 0, my: 0,
  })
  const walkerPosRef = useRef<Map<string, { x: number; y: number }>>(new Map())

  const flash = useCallback((msg: string) => {
    setToast(msg)
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2400)
  }, [])

  const loadState = useCallback(async () => {
    const data = await api<FactoryState>('/api/code-factory/state')
    setState(data)
  }, [])

  useEffect(() => { void loadState() }, [loadState])

  // 同步动画进度表：新走动的小人从 0 开始沿传送带行走
  useEffect(() => {
    const map = animsRef.current
    const activeIds = new Set<string>()
    for (const w of state.walkers) {
      if ((w.status === 'walking' || w.status === 'rejected') && w.toBuildingId) {
        activeIds.add(w.id)
        const cur = map.get(w.id)
        if (!cur || cur.fromId !== w.fromBuildingId || cur.toId !== w.toBuildingId) {
          map.set(w.id, { walkerId: w.id, fromId: w.fromBuildingId, toId: w.toBuildingId, progress: 0, advancing: false })
        }
      }
    }
    for (const id of Array.from(map.keys())) {
      if (!activeIds.has(id)) map.delete(id)
    }
  }, [state.walkers])

  // 自动源源不断生产：开启后每 3.2s 让起点建筑产出一个新 Page 小人
  useEffect(() => {
    if (!autoStream) return
    const timer = window.setInterval(async () => {
      const s = stateRef.current
      const autoBuildings = s.buildings.filter((b) => b.autoProduce)
      const targets = autoBuildings.length > 0
        ? autoBuildings
        : s.buildings.filter((b) => !s.links.some((l) => l.toId === b.id)).slice(0, 1)
      for (const b of targets) {
        const res = await api<{ state: FactoryState }>('/api/code-factory/produce', {
          method: 'POST',
          body: JSON.stringify({ buildingId: b.id }),
        })
        if (res.state) setState(res.state)
      }
    }, 3200)
    return () => window.clearInterval(timer)
  }, [autoStream])

  // 读取选中 Page 小人的最新 BIU Page 正文
  const selectedWalker = state.walkers.find((w) => w.id === selectedWalkerId) ?? null
  useEffect(() => {
    if (!selectedWalker) { setLivePageContent(null); return }
    setLivePageContent(selectedWalker.contentPreview)
    void api<{ content: string | null }>(`/api/code-factory/page?pageId=${encodeURIComponent(selectedWalker.pageId)}`)
      .then((res) => { if (res.content) setLivePageContent(res.content) })
      .catch(() => {})
  }, [selectedWalker?.id, selectedWalker?.updatedAt])

  const advanceWalker = useCallback(async (walkerId: string, action: 'pass' | 'reject' = 'pass') => {
    const res = await api<{ state: FactoryState }>('/api/code-factory/advance', {
      method: 'POST',
      body: JSON.stringify({ walkerId, action }),
    })
    if (res.state) setState(res.state)
  }, [])

  const produceFrom = useCallback(async (buildingId: string, title?: string) => {
    const res = await api<{ walker?: PageWalker; state: FactoryState }>('/api/code-factory/produce', {
      method: 'POST',
      body: JSON.stringify({ buildingId, title }),
    })
    if (res.state) setState(res.state)
    if (res.walker) flash(`已产出 Page 小人「${res.walker.title}」`)
  }, [flash])

  const addBuilding = useCallback(async (stage: FactoryStage) => {
    const count = stateRef.current.buildings.length
    const x = 150 + (count % 5) * 175
    const y = 140 + Math.floor(count / 5) * 150 + (count % 2) * 45
    const res = await api<{ building?: FactoryBuilding; state: FactoryState }>('/api/code-factory/buildings', {
      method: 'POST',
      body: JSON.stringify({ stage, x, y }),
    })
    if (res.state) setState(res.state)
    if (res.building) {
      setSelectedBuildingId(res.building.id)
      setSelectedWalkerId(null)
      flash(`落成 ${res.building.name} · 厂长 ${res.building.director}`)
    }
  }, [flash])

  const toggleLink = useCallback(async (fromId: string, toId: string) => {
    const res = await api<{ action?: string; state: FactoryState }>('/api/code-factory/links', {
      method: 'POST',
      body: JSON.stringify({ fromId, toId }),
    })
    if (res.state) setState(res.state)
    flash(res.action === 'removed' ? '已断开产线传送带' : '已连接产线传送带')
  }, [flash])

  // 2.5D 夜间硅谷工厂 Canvas 渲染与 60fps 动画循环
  useEffect(() => {
    let raf = 0
    let lastTs = performance.now()
    const render = (now: number) => {
      const dt = Math.min(0.05, (now - lastTs) / 1000)
      lastTs = now
      const canvas = canvasRef.current
      if (canvas) {
        const rect = canvas.getBoundingClientRect()
        const dpr = window.devicePixelRatio || 1
        if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
          canvas.width = Math.round(rect.width * dpr)
          canvas.height = Math.round(rect.height * dpr)
        }
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.save()
          ctx.scale(dpr, dpr)
          const W = rect.width
          const H = rect.height

          // 背景 + 极简蓝图网格
          ctx.fillStyle = '#0B1220'
          ctx.fillRect(0, 0, W, H)
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)'
          ctx.lineWidth = 1
          for (let gx = 0; gx < W; gx += 44) {
            ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke()
          }
          for (let gy = 0; gy < H; gy += 44) {
            ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke()
          }

          const s = stateRef.current
          const byId = new Map(s.buildings.map((b) => [b.id, b]))

          // 1. 绘制发光传送带连线
          for (const link of s.links) {
            const a = byId.get(link.fromId)
            const b = byId.get(link.toId)
            if (!a || !b) continue
            const col = STAGES[a.stage].color
            ctx.save()
            ctx.strokeStyle = `${col}44`
            ctx.lineWidth = 10
            ctx.lineCap = 'round'
            ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke()

            ctx.strokeStyle = col
            ctx.lineWidth = 2.2
            ctx.setLineDash([10, 10])
            ctx.lineDashOffset = -(now * 0.045)
            ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke()
            ctx.restore()
          }

          // 连线模式预览虚线
          if (linkMode && linkFromId && byId.get(linkFromId)) {
            const src = byId.get(linkFromId)!
            ctx.save()
            ctx.strokeStyle = '#FACC15'
            ctx.lineWidth = 2
            ctx.setLineDash([6, 6])
            ctx.beginPath(); ctx.moveTo(src.x, src.y); ctx.lineTo(hoverRef.current.mx, hoverRef.current.my); ctx.stroke()
            ctx.restore()
          }

          // 2. 绘制 2.5D 建筑车间
          for (const b of s.buildings) {
            const meta = STAGES[b.stage]
            const isSel = b.id === selectedBuildingId || b.id === linkFromId
            const busy = s.walkers.some((w) => (w.status === 'walking' || w.status === 'rejected') && w.toBuildingId === b.id)

            // 地面光环
            ctx.save()
            ctx.beginPath()
            ctx.ellipse(b.x, b.y + 18, 42, 22, 0, 0, Math.PI * 2)
            ctx.fillStyle = isSel ? `${meta.color}38` : `${meta.color}18`
            ctx.fill()
            ctx.strokeStyle = isSel ? '#F8FAFC' : `${meta.color}88`
            ctx.lineWidth = isSel ? 2.2 : 1.3
            ctx.stroke()

            // 建筑 2.5D 底座 + 屋顶
            const pulse = busy ? Math.sin(now * 0.008) * 2.5 : 0
            ctx.fillStyle = '#162238'
            ctx.strokeStyle = meta.color
            ctx.lineWidth = 1.8
            ctx.beginPath()
            ctx.roundRect(b.x - 28, b.y - 24 - pulse, 56, 36, 10)
            ctx.fill()
            ctx.stroke()

            // 顶部职业色灯带
            ctx.fillStyle = meta.color
            ctx.beginPath()
            ctx.roundRect(b.x - 20, b.y - 29 - pulse, 40, 8, 4)
            ctx.fill()

            // 建筑名 + 厂长名
            ctx.fillStyle = '#F8FAFC'
            ctx.font = '600 12px -apple-system, sans-serif'
            ctx.textAlign = 'center'
            ctx.fillText(b.name, b.x, b.y - 4 - pulse)
            ctx.fillStyle = '#94A3B8'
            ctx.font = '10px -apple-system, sans-serif'
            ctx.fillText(b.director, b.x, b.y + 9 - pulse)

            // 产能角标
            ctx.fillStyle = '#CBD5E1'
            ctx.font = '10px monospace'
            ctx.fillText(`产${b.produced} · 过${b.processed}`, b.x, b.y + 34)
            ctx.restore()
          }

          // 3. 更新并绘制源源不断走动的 Page 小人
          const posMap = walkerPosRef.current
          posMap.clear()
          let doneOffset = 0
          for (const w of s.walkers) {
            const fromB = byId.get(w.fromBuildingId)
            const toB = w.toBuildingId ? byId.get(w.toBuildingId) : null
            let wx = fromB ? fromB.x : 120
            let wy = fromB ? fromB.y : 120
            let bob = 0

            if ((w.status === 'walking' || w.status === 'rejected') && fromB && toB) {
              const anim = animsRef.current.get(w.id)
              if (anim) {
                anim.progress = Math.min(1, anim.progress + dt * 0.34)
                const t = anim.progress
                wx = fromB.x + (toB.x - fromB.x) * t
                wy = fromB.y + (toB.y - fromB.y) * t
                bob = Math.abs(Math.sin(now * 0.014 + w.id.length)) * 4
                if (t >= 1 && !anim.advancing) {
                  anim.advancing = true
                  void advanceWalker(w.id, 'pass')
                }
              }
            } else if (fromB) {
              // 已完成入库的成品小人，整齐列队在终点建筑右侧
              const idx = doneOffset++
              wx = fromB.x + 52 + (idx % 4) * 20
              wy = fromB.y - 16 + Math.floor(idx / 4) * 22
            }

            posMap.set(w.id, { x: wx, y: wy })
            const col = w.status === 'rejected' ? '#EF4444' : STAGES[w.stage].color
            const isSel = w.id === selectedWalkerId

            ctx.save()
            // 影子
            ctx.fillStyle = 'rgba(0,0,0,0.45)'
            ctx.beginPath(); ctx.ellipse(wx, wy + 10, 7, 3.5, 0, 0, Math.PI * 2); ctx.fill()
            // 身体
            ctx.fillStyle = col
            ctx.beginPath(); ctx.roundRect(wx - 5, wy - 4 - bob, 10, 12, 4); ctx.fill()
            // 头部
            ctx.fillStyle = '#F8FAFC'
            ctx.beginPath(); ctx.arc(wx, wy - 9 - bob, 4.5, 0, Math.PI * 2); ctx.fill()
            // 头顶阶段产物徽章（发光小几何体）
            ctx.fillStyle = col
            ctx.strokeStyle = '#0F172A'
            ctx.lineWidth = 1
            ctx.beginPath()
            if (w.stage === 'product') {
              ctx.moveTo(wx, wy - 22 - bob); ctx.lineTo(wx + 5, wy - 17 - bob); ctx.lineTo(wx, wy - 12 - bob); ctx.lineTo(wx - 5, wy - 17 - bob); ctx.closePath()
            } else if (w.stage === 'qa' || w.status === 'rejected') {
              ctx.arc(wx, wy - 17 - bob, 4.5, 0, Math.PI * 2)
            } else {
              ctx.rect(wx - 4.5, wy - 21 - bob, 9, 7)
            }
            ctx.fill()
            ctx.stroke()

            if (isSel) {
              ctx.strokeStyle = '#FACC15'
              ctx.lineWidth = 2
              ctx.beginPath(); ctx.arc(wx, wy - 6 - bob, 15, 0, Math.PI * 2); ctx.stroke()
            }
            ctx.restore()
          }

          // 4. 悬停提示气泡（默认隐藏标题，仅悬停显示，绝不拥挤）
          const hovW = hoverRef.current.walkerId ? s.walkers.find((w) => w.id === hoverRef.current.walkerId) : null
          if (hovW) {
            const p = posMap.get(hovW.id)
            if (p) {
              const label = `${STAGES[hovW.stage].prop} ${hovW.title}`
              ctx.save()
              ctx.font = '11px -apple-system, sans-serif'
              const tw = ctx.measureText(label).width + 16
              ctx.fillStyle = 'rgba(15, 23, 42, 0.92)'
              ctx.strokeStyle = STAGES[hovW.stage].color
              ctx.lineWidth = 1.2
              ctx.beginPath(); ctx.roundRect(p.x - tw / 2, p.y - 46, tw, 22, 6); ctx.fill(); ctx.stroke()
              ctx.fillStyle = '#F8FAFC'
              ctx.textAlign = 'center'
              ctx.fillText(label, p.x, p.y - 31)
              ctx.restore()
            }
          }

          ctx.restore()
        }
      }
      raf = requestAnimationFrame(render)
    }
    raf = requestAnimationFrame(render)
    return () => cancelAnimationFrame(raf)
  }, [advanceWalker, linkFromId, linkMode, selectedBuildingId, selectedWalkerId])

  const hitTest = (mx: number, my: number) => {
    for (const [id, p] of walkerPosRef.current.entries()) {
      if (Math.hypot(mx - p.x, my - (p.y - 6)) <= 16) return { type: 'walker' as const, id }
    }
    for (const b of stateRef.current.buildings) {
      if (Math.abs(mx - b.x) <= 36 && Math.abs(my - b.y) <= 28) return { type: 'building' as const, id: b.id }
    }
    return null
  }

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const mx = e.clientX - rect.left
    const my = e.clientY - rect.top
    const hit = hitTest(mx, my)
    if (!hit) {
      setSelectedBuildingId(null)
      setSelectedWalkerId(null)
      setLinkFromId(null)
      return
    }
    if (hit.type === 'walker') {
      setSelectedWalkerId(hit.id)
      setSelectedBuildingId(null)
      return
    }
    if (linkMode) {
      if (!linkFromId) {
        setLinkFromId(hit.id)
        flash('请点击下游建筑以连接/断开传送带')
      } else if (linkFromId !== hit.id) {
        void toggleLink(linkFromId, hit.id)
        setLinkFromId(null)
      } else {
        setLinkFromId(null)
      }
      return
    }
    const b = stateRef.current.buildings.find((item) => item.id === hit.id)
    if (b) {
      setSelectedBuildingId(b.id)
      setSelectedWalkerId(null)
      dragRef.current = { buildingId: b.id, dx: mx - b.x, dy: my - b.y, moved: false }
    }
  }

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const mx = e.clientX - rect.left
    const my = e.clientY - rect.top
    hoverRef.current.mx = mx
    hoverRef.current.my = my
    const drag = dragRef.current
    if (drag) {
      drag.moved = true
      const nx = Math.max(50, Math.min(rect.width - 50, mx - drag.dx))
      const ny = Math.max(50, Math.min(rect.height - 50, my - drag.dy))
      setState((prev) => ({
        ...prev,
        buildings: prev.buildings.map((b) => (b.id === drag.buildingId ? { ...b, x: nx, y: ny } : b)),
      }))
      return
    }
    const hit = hitTest(mx, my)
    hoverRef.current.walkerId = hit?.type === 'walker' ? hit.id : null
    hoverRef.current.buildingId = hit?.type === 'building' ? hit.id : null
    e.currentTarget.style.cursor = hit ? 'pointer' : linkMode ? 'crosshair' : 'default'
  }

  const onPointerUp = () => {
    const drag = dragRef.current
    dragRef.current = null
    if (drag?.moved) {
      const b = stateRef.current.buildings.find((item) => item.id === drag.buildingId)
      if (b) {
        void api('/api/code-factory/buildings', {
          method: 'POST',
          body: JSON.stringify({ id: b.id, x: b.x, y: b.y }),
        })
      }
    }
  }

  const selectedBuilding = state.buildings.find((b) => b.id === selectedBuildingId) ?? null
  const doneCount = state.walkers.filter((w) => w.status === 'done').length
  const movingCount = state.walkers.filter((w) => w.status === 'walking' || w.status === 'rejected').length

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#0B1220', color: '#E2E8F0', fontFamily: '-apple-system, sans-serif' }}>
      {/* 极简顶栏 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '1px solid #1E293B', background: '#0F172A', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 13, marginRight: 6 }}>🏭 代码工厂 Demo</strong>
        {STAGE_ORDER.map((st) => (
          <button
            key={st}
            onClick={() => void addBuilding(st)}
            style={{ fontSize: 11, padding: '4px 8px', borderRadius: 6, border: `1px solid ${STAGES[st].color}88`, background: `${STAGES[st].color}18`, color: '#F8FAFC', cursor: 'pointer' }}
          >
            + {STAGES[st].building}
          </button>
        ))}
        <div style={{ width: 1, height: 18, background: '#334155', margin: '0 2px' }} />
        <button
          onClick={() => { setLinkMode((v) => !v); setLinkFromId(null) }}
          style={{ fontSize: 11, padding: '4px 9px', borderRadius: 6, border: '1px solid #475569', background: linkMode ? '#EAB308' : '#1E293B', color: linkMode ? '#0F172A' : '#E2E8F0', fontWeight: 600, cursor: 'pointer' }}
        >
          {linkMode ? '🔗 连线中(点两座建筑)' : '🔗 连线'}
        </button>
        <button
          onClick={() => {
            const src = selectedBuilding ?? state.buildings[0]
            if (src) void produceFrom(src.id)
          }}
          style={{ fontSize: 11, padding: '4px 10px', borderRadius: 6, border: '1px solid #3B82F6', background: '#2563EB', color: '#FFF', fontWeight: 600, cursor: 'pointer' }}
        >
          ▶ 产一个 Page 小人
        </button>
        <button
          onClick={() => setAutoStream((v) => !v)}
          style={{ fontSize: 11, padding: '4px 10px', borderRadius: 6, border: '1px solid #10B981', background: autoStream ? '#059669' : '#1E293B', color: '#FFF', cursor: 'pointer' }}
        >
          {autoStream ? '⏸ 停止持续生产' : '⚡ 源源不断生产'}
        </button>
        <button
          onClick={() => void api<FactoryState>('/api/code-factory/preset', { method: 'POST' }).then((d) => { setState(d); setSelectedBuildingId(null); setSelectedWalkerId(null); flash('已重置 5 站经典生产线') })}
          style={{ fontSize: 11, padding: '4px 8px', borderRadius: 6, border: '1px solid #334155', background: 'transparent', color: '#94A3B8', cursor: 'pointer' }}
        >
          ↺ 重置
        </button>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: '#94A3B8' }}>
          运行中 {movingCount} · 已入库 {doneCount}
        </span>
      </div>

      {/* 主画布 + 右侧轻量详情抽屉 */}
      <div style={{ flex: 1, display: 'flex', position: 'relative', minHeight: 0 }}>
        <canvas
          ref={canvasRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          style={{ flex: 1, width: '100%', height: '100%', display: 'block' }}
        />

        {toast && (
          <div style={{ position: 'absolute', bottom: 16, left: '50%', transform: 'translateX(-50%)', background: 'rgba(15,23,42,0.92)', border: '1px solid #334155', padding: '6px 14px', borderRadius: 8, fontSize: 12 }}>
            {toast}
          </div>
        )}

        {/* 点击建筑：车间面板 */}
        {selectedBuilding && (
          <div style={{ width: 290, borderLeft: '1px solid #1E293B', background: '#0F172A', padding: 14, display: 'flex', flexDirection: 'column', gap: 10, overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ color: STAGES[selectedBuilding.stage].color }}>{selectedBuilding.name}</strong>
              <button onClick={() => setSelectedBuildingId(null)} style={{ background: 'none', border: 'none', color: '#94A3B8', cursor: 'pointer' }}>✕</button>
            </div>
            <div style={{ fontSize: 12, color: '#94A3B8' }}>
              厂长 Agent：<b style={{ color: '#F8FAFC' }}>{selectedBuilding.director}</b>（{STAGES[selectedBuilding.stage].label}）
            </div>
            <div style={{ fontSize: 12, color: '#CBD5E1' }}>
              已产出 {selectedBuilding.produced} · 已加工 {selectedBuilding.processed}
            </div>
            <input
              value={ideaInput}
              onChange={(e) => setIdeaInput(e.target.value)}
              placeholder="输入产物/需求标题（留空自动生成）"
              style={{ padding: '6px 8px', borderRadius: 6, border: '1px solid #334155', background: '#1E293B', color: '#F8FAFC', fontSize: 12 }}
            />
            <button
              onClick={() => { void produceFrom(selectedBuilding.id, ideaInput); setIdeaInput('') }}
              style={{ padding: '7px 10px', borderRadius: 6, border: 'none', background: '#2563EB', color: '#FFF', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
            >
              ▶ 产出真实 BIU Page 小人
            </button>
            <div style={{ fontSize: 11, color: '#94A3B8', marginTop: 4 }}>下游传送带：</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {state.buildings.filter((b) => b.id !== selectedBuilding.id).map((target) => {
                const linked = state.links.some((l) => l.fromId === selectedBuilding.id && l.toId === target.id)
                return (
                  <button
                    key={target.id}
                    onClick={() => void toggleLink(selectedBuilding.id, target.id)}
                    style={{ textAlign: 'left', fontSize: 11, padding: '5px 8px', borderRadius: 6, border: `1px solid ${linked ? STAGES[target.stage].color : '#334155'}`, background: linked ? `${STAGES[target.stage].color}22` : '#1E293B', color: '#E2E8F0', cursor: 'pointer' }}
                  >
                    {linked ? '✓ 已连向 ' : '+ 连向 '}{target.name}（{target.director}）
                  </button>
                )
              })}
            </div>
            <button
              onClick={() => void api<{ state: FactoryState }>('/api/code-factory/buildings', { method: 'DELETE', body: JSON.stringify({ id: selectedBuilding.id }) }).then((r) => { if (r.state) setState(r.state); setSelectedBuildingId(null) })}
              style={{ marginTop: 'auto', padding: '6px', borderRadius: 6, border: '1px solid #7F1D1D', background: '#450A0A', color: '#FCA5A5', fontSize: 11, cursor: 'pointer' }}
            >
              移除此车间
            </button>
          </div>
        )}

        {/* 点击小人：真实 Page 产物详情 */}
        {selectedWalker && (
          <div style={{ width: 320, borderLeft: '1px solid #1E293B', background: '#0F172A', padding: 14, display: 'flex', flexDirection: 'column', gap: 10, overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: 11, padding: '2px 7px', borderRadius: 99, background: `${STAGES[selectedWalker.stage].color}28`, color: STAGES[selectedWalker.stage].color }}>
                {STAGES[selectedWalker.stage].prop} · {STAGES[selectedWalker.stage].label}
              </span>
              <button onClick={() => setSelectedWalkerId(null)} style={{ background: 'none', border: 'none', color: '#94A3B8', cursor: 'pointer' }}>✕</button>
            </div>
            <strong style={{ fontSize: 14 }}>{selectedWalker.title}</strong>
            <div style={{ fontSize: 11, color: '#64748B' }}>BIU Page ID: /pages/{selectedWalker.pageId}</div>

            {/* 产线流转时间线 */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, background: '#111C30', padding: 8, borderRadius: 8 }}>
              <div style={{ fontSize: 11, color: '#94A3B8', marginBottom: 2 }}>流转轨迹</div>
              {selectedWalker.history.map((h, i) => (
                <div key={i} style={{ fontSize: 11, color: h.action === 'rejected' ? '#FCA5A5' : '#CBD5E1' }}>
                  • {h.note}
                </div>
              ))}
            </div>

            {/* Page 正文预览 */}
            <div style={{ fontSize: 11, color: '#94A3B8' }}>Page 累积产物正文</div>
            <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 11, lineHeight: 1.55, background: '#0B1220', padding: 10, borderRadius: 8, border: '1px solid #1E293B', color: '#E2E8F0', maxHeight: 240, overflowY: 'auto' }}>
              {livePageContent || selectedWalker.contentPreview}
            </pre>

            {selectedWalker.toBuildingId && (
              <div style={{ display: 'flex', gap: 6, marginTop: 'auto' }}>
                <button
                  onClick={() => void advanceWalker(selectedWalker.id, 'pass')}
                  style={{ flex: 1, padding: '7px', borderRadius: 6, border: 'none', background: '#10B981', color: '#052E16', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
                >
                  ⏩ 立刻放行
                </button>
                <button
                  onClick={() => void advanceWalker(selectedWalker.id, 'reject')}
                  style={{ flex: 1, padding: '7px', borderRadius: 6, border: '1px solid #EF4444', background: '#450A0A', color: '#FCA5A5', fontSize: 12, cursor: 'pointer' }}
                >
                  🔁 打回返工
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
