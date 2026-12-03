/** 《文明：代码》简化版《文明 6》深海蓝与古铜金 HUD + 超轻量 WebGL2 六边形战略沙盘。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  BUILDING_STYLE_LABELS,
  BUILDING_STYLE_META,
  BUILDING_STYLE_ROLE,
  CIV_COMMON_STATUS_ENUM,
  CIV_ROLES,
  CIV_UNIT_ROLE_META,
  DEFAULT_INCIDENT_STATES,
  DEFAULT_MILESTONE_STATES,
  DEFAULT_WORK_STATES,
  DISTRICT_PALETTE,
  ROLE_BUILDING_STYLE,
  ROLE_MOTIF_COLOR,
  TILE_COLOR_PALETTE,
  hexKey,
  type BuildingStyleKey,
  type CivAgentSummary,
  type CivDispatchRequest,
  type CivHexTile,
  type CivPickablePage,
  type CivSnapshotEntry,
  type CivTurnAction,
  type CivUnit,
  type CivUnitRole,
  type CivViewFilter,
  type CivWorldSnapshot,
  type DistrictColorKey,
  type HexCoord,
  type RdNode,
  type RdNodeKind,
  type TileColorKey,
} from '../shared/types.ts'
import {
  WONDER_BUILDING_META,
  getDefaultGreatPerson,
  getGreatPeopleByRole,
  resolveGreatPerson,
  type GreatPersonSpec,
} from '../shared/great-people.ts'
import {
  applyCivStarterPreset,
  archiveCivSnapshot,
  attachCivPage,
  createCivChildPage,
  createCivNode,
  createCivUnit,
  deleteCivNode,
  deleteCivUnit,
  dispatchCivAction,
  fetchCivPickables,
  fetchCivState,
  moveCivUnit,
  openAgentSession,
  pinCivNodeCoord,
  revealRecordInWorkbench,
  unpinCivNode,
  updateCivNode,
} from './api.ts'
import {
  buildCivDynamicScene,
  buildCivStaticScene,
  type SceneLabel,
} from './civ-scene.ts'
import {
  HexBatch,
  HexRenderer,
  axialToWorld,
  type CameraState,
} from './hex-engine.ts'
import { ConfigDrawer } from './modals/ConfigDrawer.tsx'
import { CreateNodeModal } from './modals/CreateNodeModal.tsx'

const DEFAULT_CAMERA: CameraState = {
  yaw: 0.44,
  pitch: 0.78,
  distance: 19,
  targetX: 0,
  targetY: 0,
  targetZ: 0,
}

const KIND_LABEL: Record<RdNodeKind, string> = {
  domain: '产品',
  incident: '设计',
  work_item: '开发',
  quality_gate: '测试',
  milestone: '项目',
}

/** 5 大超标签与奇观建筑夜间主题色（严格对齐 3D 沙盘地块与发光边框色） */
const TAG_COLOR_BY_KIND: Record<RdNodeKind, string> = {
  domain: '#E5BE5C', // #产品
  incident: '#E06D53', // #设计
  work_item: '#3B82F6', // #开发
  quality_gate: '#3BA676', // #测试
  milestone: '#8B5CF6', // #项目
}

const VIEW_FILTER_ITEMS: ReadonlyArray<{ id: CivViewFilter; label: string; icon: string; accent: string }> = [
  { id: 'default', label: '默认视图', icon: '🗺️', accent: '#E5BE5C' },
  { id: 'alerts', label: '阻塞与告警', icon: '🚨', accent: '#E06D53' },
  { id: 'load', label: '并发负载', icon: '⚡', accent: '#3B82F6' },
  { id: 'pipeline', label: '研发链路', icon: '🔗', accent: '#8B5CF6' },
]

const BIOME_LABEL: Record<CivHexTile['biome'], string> = {
  capital: '硅谷中心',
  plains: '园区草坪',
  hills: '丘陵空地',
  forest: '红杉林地',
  coast: '湾区岸线',
  ocean: '午夜海湾',
  fog: '蓝图网格',
  volcanic: '告警地带',
}

const STAGE_LABEL: Record<RdNode['stage'], string> = {
  backlog: '待开始',
  active: '进行中',
  verifying: '待验收',
  done: '已完成',
  blocked: '阻塞',
}

const TURN_CATEGORY_ICON: Record<CivTurnAction['category'], string> = {
  unblock: '⚔️',
  defend_gate: '🛡️',
  reset_fuse: '🔓',
  fix_incident: '⚔️',
  verify: '🛡️',
  build: '🏗️',
  complete_wonder: '📜',
  scout: '🔭',
}

type ToastState = {
  id: number
  tone: 'info' | 'good' | 'warn' | 'bad'
  text: string
  sessionId?: string
  recordLink?: { collection: string; recordId: string; label?: string }
}

type EventAlertItem = {
  id: string
  tone: 'good' | 'bad' | 'info'
  icon: string
  title: string
  sub: string
  nodeId?: string
  unitId?: string
  coord?: HexCoord
}

type MonitorTab = 'tasks' | 'agents' | 'snapshots'

type PrimaryCta = {
  label: string
  tone: 'terracotta' | 'gold' | 'cobalt' | 'emerald'
  request: CivDispatchRequest
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function formatTimer(sec: number): string {
  const safe = Math.max(0, Math.floor(sec))
  const mm = Math.floor(safe / 60)
  const ss = safe % 60
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
}

function getPrimaryCta(node: RdNode): PrimaryCta {
  if (node.fused) {
    return {
      label: '🔓 解除熔断',
      tone: 'terracotta',
      request: { action: 'reset-fuse', targetNodeId: node.id },
    }
  }
  if (node.kind === 'quality_gate') {
    return {
      label: '🛡️ 运行门禁',
      tone: node.gate?.passed === false ? 'terracotta' : 'gold',
      request: { action: 'run-gate', targetNodeId: node.id, spawnIncidentOnFail: true },
    }
  }
  if (node.kind === 'incident') {
    if (node.stage === 'verifying') {
      return {
        label: '🛡️ 派 QA 验收',
        tone: 'gold',
        request: { action: 'verify', targetNodeId: node.id, role: 'qa' },
      }
    }
    if (node.stage === 'done') {
      return {
        label: '📜 生成复盘',
        tone: 'cobalt',
        request: { action: 'chronicle', targetNodeId: node.id, role: 'chronicler' },
      }
    }
    return {
      label: node.blockingIds.length > 0 ? '⚔️ 派修复解阻' : '⚔️ 派修复处理',
      tone: 'terracotta',
      request: { action: 'fix', targetNodeId: node.id, role: 'fixer' },
    }
  }
  if (node.kind === 'work_item') {
    if (node.stage === 'verifying') {
      return {
        label: '🛡️ 派 QA 验收',
        tone: 'gold',
        request: { action: 'verify', targetNodeId: node.id, role: 'qa' },
      }
    }
    if (node.stage === 'done') {
      return {
        label: '📜 生成复盘',
        tone: 'cobalt',
        request: { action: 'chronicle', targetNodeId: node.id, role: 'chronicler' },
      }
    }
    return {
      label: '🏗️ 派开发推进',
      tone: 'gold',
      request: { action: 'build', targetNodeId: node.id, role: 'builder' },
    }
  }
  if (node.kind === 'milestone') {
    if (node.stage === 'done' || node.progress >= 1) {
      return {
        label: '📜 生成复盘',
        tone: 'gold',
        request: { action: 'chronicle', targetNodeId: node.id, role: 'chronicler' },
      }
    }
    return {
      label: '🔭 巡检里程碑',
      tone: 'cobalt',
      request: { action: 'scout', targetNodeId: node.id, role: 'scout' },
    }
  }
  return {
    label: '🔭 巡检模块',
    tone: 'cobalt',
    request: { action: 'scout', targetNodeId: node.id, role: 'scout' },
  }
}

function getQuickStatusChoices(_node: RdNode): string[] {
  return [...CIV_COMMON_STATUS_ENUM]
}

function formatSnapshotTime(ts: number): string {
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

function SnapshotTrendSparkline({ history }: { history: CivSnapshotEntry[] }) {
  if (history.length < 2) return null
  // Chronological order (oldest -> newest)
  const ordered = [...history].sort((a, b) => a.at - b.at).slice(-14)
  const w = 320
  const h = 64
  const padX = 8
  const padY = 8

  const passPoints = ordered
    .map((entry, idx) => {
      const x = padX + (idx / Math.max(1, ordered.length - 1)) * (w - padX * 2)
      const pct = clamp(entry.gatePassRate, 0, 100)
      const y = h - padY - (pct / 100) * (h - padY * 2)
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const maxDone = Math.max(1, ...ordered.map((e) => e.totalNodes || e.doneNodes || 1))
  const donePoints = ordered
    .map((entry, idx) => {
      const x = padX + (idx / Math.max(1, ordered.length - 1)) * (w - padX * 2)
      const ratio = clamp(entry.doneNodes / maxDone, 0, 1)
      const y = h - padY - ratio * (h - padY * 2)
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  return (
    <div className="civ-monitor-spark-wrap">
      <div className="civ-monitor-spark-legend">
        <span><i style={{ background: '#3BA676' }} /> 测试通过率 %</span>
        <span><i style={{ background: '#E5BE5C' }} /> 完工占比</span>
      </div>
      <svg className="civ-monitor-spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-label="阶段快照趋势折线">
        <line x1={padX} y1={h / 2} x2={w - padX} y2={h / 2} stroke="rgba(148,163,184,0.18)" strokeDasharray="3 3" />
        <polyline fill="none" stroke="#3BA676" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" points={passPoints} />
        <polyline fill="none" stroke="#E5BE5C" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" points={donePoints} />
      </svg>
    </div>
  )
}

function GateSparkline({
  history,
  threshold,
  passed,
}: {
  history: number[]
  threshold: number | null
  passed: boolean | null
}) {
  if (history.length < 2) return null
  const w = 128
  const h = 28
  const pad = 3
  const vals = threshold !== null ? [...history, threshold] : history
  const minV = Math.min(...vals)
  const maxV = Math.max(...vals)
  const span = Math.max(1e-6, maxV - minV)

  const points = history
    .map((v, idx) => {
      const x = pad + (idx / Math.max(1, history.length - 1)) * (w - pad * 2)
      const y = h - pad - ((v - minV) / span) * (h - pad * 2)
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const threshY =
    threshold !== null
      ? h - pad - ((threshold - minV) / span) * (h - pad * 2)
      : null

  const stroke = passed === false ? '#d2624a' : '#c7a65c'

  return (
    <svg className="civ-sparkline" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-label="门禁趋势">
      {threshY !== null ? (
        <line
          x1={pad}
          y1={threshY}
          x2={w - pad}
          y2={threshY}
          stroke="rgba(210, 98, 74, 0.55)"
          strokeDasharray="3 2"
          strokeWidth="1"
        />
      ) : null}
      <polyline fill="none" stroke={stroke} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" points={points} />
    </svg>
  )
}

function CivEmblem() {
  return (
    <svg className="civ-emblem" width="24" height="24" viewBox="0 0 28 28" aria-hidden="true">
      <circle cx="14" cy="14" r="12.2" fill="#101b2e" stroke="#c7a65c" strokeWidth="1.4" />
      <circle cx="14" cy="14" r="9.6" fill="none" stroke="rgba(199,166,92,0.45)" strokeWidth="0.8" />
      <path
        d="M9.5 18.5c-2.2-1.8-2.8-5.3-1.2-8.2M18.5 18.5c2.2-1.8 2.8-5.3 1.2-8.2M11 20h6M12 10v8M16 10v8M14 8.5v9.5"
        fill="none"
        stroke="#dec27e"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  )
}

export function CivPanel() {
  const [snapshot, setSnapshot] = useState<CivWorldSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [webglUnavailable, setWebglUnavailable] = useState(false)

  const [selectedHexKey, setSelectedHexKey] = useState<string>('')
  const [selectedUnitId, setSelectedUnitId] = useState<string>('')
  const [hoveredHexKey, setHoveredHexKey] = useState<string>('')
  const [showRelations, setShowRelations] = useState<boolean>(true)
  const [viewFilter, setViewFilter] = useState<CivViewFilter>('default')
  const [leftCollapsed, setLeftCollapsed] = useState<boolean>(false)

  const [createModalKind, setCreateModalKind] = useState<RdNodeKind | null>(null)
  const [createCoord, setCreateCoord] = useState<HexCoord | null>(null)
  const [pickingTileForCreate, setPickingTileForCreate] = useState<boolean>(false)
  const [configOpen, setConfigOpen] = useState<boolean>(false)
  const [monitorOpen, setMonitorOpen] = useState<boolean>(false)
  const [monitorTab, setMonitorTab] = useState<MonitorTab>('tasks')
  const [monitorStatusFilter, setMonitorStatusFilter] = useState<string>('all')
  const [dismissedAlertIds, setDismissedAlertIds] = useState<Record<string, true>>({})
  const [newChildTitle, setNewChildTitle] = useState<string>('')

  // Freeform Dock placement, drag-to-map, relocation & pickables state
  type DockPlacePayload =
    | { kind: 'building'; style: BuildingStyleKey; label: string; emoji: string; accent: string }
    | { kind: 'agent'; role: CivUnitRole; personaId?: string; label: string; emoji: string; accent: string }
    | { kind: 'existing_page'; page: CivPickablePage; label: string; emoji: string; accent: string }
    | { kind: 'existing_agent'; agent: CivAgentSummary; role: CivUnitRole; label: string; emoji: string; accent: string }

  type RelocateTarget =
    | { kind: 'node'; nodeId: string; title: string }
    | { kind: 'unit'; agentId: string; title: string }

  const [pendingPlace, setPendingPlace] = useState<DockPlacePayload | null>(null)
  const [relocating, setRelocating] = useState<RelocateTarget | null>(null)
  const [dockPopover, setDockPopover] = useState<'pages' | 'agents' | null>(null)
  const [dockRosterRole, setDockRosterRole] = useState<CivUnitRole | null>(null)
  const [pickables, setPickables] = useState<{ pages: CivPickablePage[]; agents: CivAgentSummary[] }>({
    pages: [],
    agents: [],
  })
  // Zero-re-render Dock drag: state only toggles active payload on pointerdown/pointerup;
  // live (x, y) & ghost DOM transform are driven purely via refs on pointermove.
  const [dockDrag, setDockDrag] = useState<{ payload: DockPlacePayload } | null>(null)
  const dockDragPosRef = useRef<{
    x: number
    y: number
    startX: number
    startY: number
    moved: boolean
    coord: HexCoord | null
  }>({ x: 0, y: 0, startX: 0, startY: 0, moved: false, coord: null })
  const dragGhostElRef = useRef<HTMLDivElement | null>(null)
  const dragGhostCoordElRef = useRef<HTMLSpanElement | null>(null)
  const rosterPopoverElRef = useRef<HTMLDivElement | null>(null)
  const [confirmDeleteUnitId, setConfirmDeleteUnitId] = useState<string>('')

  const startDockDrag = useCallback(
    (payload: DockPlacePayload, e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return
      e.preventDefault()
      dockDragPosRef.current = {
        x: e.clientX,
        y: e.clientY,
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
        coord: null,
      }
      setDockDrag({ payload })
    },
    [],
  )

  const openCreateModal = useCallback((kind: RdNodeKind, coord?: HexCoord | null) => {
    setCreateCoord(coord ?? null)
    setPickingTileForCreate(false)
    setPendingPlace(null)
    setRelocating(null)
    setCreateModalKind(kind)
  }, [])

  const [busyAction, setBusyAction] = useState<string>('')
  const [toast, setToast] = useState<ToastState | null>(null)
  const [nowTick, setNowTick] = useState<number>(() => Date.now())

  // Projected label state (metadata only; positions updated via DOM refs in RAF)
  const [sceneLabels, setSceneLabels] = useState<SceneLabel[]>([])

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const rendererRef = useRef<HexRenderer | null>(null)
  const staticBatchRef = useRef<HexBatch>(new HexBatch())
  const dynamicBatchRef = useRef<HexBatch>(new HexBatch())
  const labelElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const latestLabelsRef = useRef<SceneLabel[]>([])

  const snapshotRef = useRef<CivWorldSnapshot | null>(null)
  const tileByKeyRef = useRef<Map<string, CivHexTile>>(new Map())
  const selectedHexRef = useRef<string>('')
  const selectedUnitIdRef = useRef<string>('')
  const hoveredHexRef = useRef<string>('')
  const dragPreviewHexRef = useRef<string>('')
  const showRelationsRef = useRef<boolean>(true)
  const viewFilterRef = useRef<CivViewFilter>('default')
  const dirtyRef = useRef<boolean>(true)
  const prevNodeStagesRef = useRef<Map<string, string>>(new Map())
  const celebrationsRef = useRef<Map<string, number>>(new Map())

  const curCamRef = useRef<CameraState>({ ...DEFAULT_CAMERA })
  const targetCamRef = useRef<CameraState>({ ...DEFAULT_CAMERA })

  const dragRef = useRef<{
    active: boolean
    mode: 'orbit' | 'pan'
    button: number
    startX: number
    startY: number
    lastX: number
    lastY: number
    moved: boolean
  }>({
    active: false,
    mode: 'orbit',
    button: 0,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
  })

  const showToast = useCallback(
    (
      text: string,
      tone: ToastState['tone'] = 'info',
      sessionId?: string,
      recordLink?: ToastState['recordLink'],
    ) => {
      const id = Date.now()
      setToast({ id, tone, text, sessionId, recordLink })
      window.setTimeout(() => {
        setToast((cur) => (cur?.id === id ? null : cur))
      }, 4800)
    },
    [],
  )

  const refreshState = useCallback(async (bootstrap = false) => {
    try {
      const next = await fetchCivState(bootstrap)
      setSnapshot(next)
      setLoadError('')
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  // Initial load with bootstrap=1
  useEffect(() => {
    void refreshState(true)
  }, [refreshState])

  // Smart background refresh (faster when units are active, pauses when tab hidden)
  const hasActiveUnits = useMemo(
    () => Boolean(snapshot?.units.some((u) => u.state !== 'idle')),
    [snapshot],
  )

  useEffect(() => {
    const intervalMs = hasActiveUnits ? 4000 : 12000
    const timer = window.setInterval(() => {
      if (document.hidden) return
      void refreshState(false)
    }, intervalMs)
    return () => window.clearInterval(timer)
  }, [hasActiveUnits, refreshState])

  // Ticking elapsed clock only when an agent unit is actively working
  useEffect(() => {
    if (!hasActiveUnits) return
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasActiveUnits])

  // Indexed lookups from snapshot
  const nodeById = useMemo(() => {
    const map = new Map<string, RdNode>()
    if (snapshot) {
      for (const n of snapshot.graph.nodes) map.set(n.id, n)
    }
    return map
  }, [snapshot])

  const tileByKey = useMemo(() => {
    const map = new Map<string, CivHexTile>()
    if (snapshot) {
      for (const t of snapshot.tiles) map.set(hexKey(t.coord), t)
    }
    return map
  }, [snapshot])

  const tileByNodeId = useMemo(() => {
    const map = new Map<string, CivHexTile>()
    if (snapshot) {
      for (const t of snapshot.tiles) {
        if (t.nodeId) map.set(t.nodeId, t)
      }
    }
    return map
  }, [snapshot])

  const selectedTile = selectedHexKey ? tileByKey.get(selectedHexKey) : undefined
  const selectedNode = selectedTile?.nodeId ? nodeById.get(selectedTile.nodeId) : undefined
  const selectedUnit = useMemo<CivUnit | undefined>(() => {
    if (!snapshot || !selectedUnitId) return undefined
    return snapshot.units.find((u) => u.unitId === selectedUnitId)
  }, [snapshot, selectedUnitId])

  const activeUnitOnSelected = useMemo<CivUnit | undefined>(() => {
    if (!snapshot || !selectedNode) return undefined
    return snapshot.units.find(
      (u) => u.targetNodeId === selectedNode.id && u.state !== 'idle',
    )
  }, [snapshot, selectedNode])

  // Sync refs for RAF loop
  useEffect(() => {
    snapshotRef.current = snapshot
    dirtyRef.current = true
  }, [snapshot])

  useEffect(() => {
    tileByKeyRef.current = tileByKey
  }, [tileByKey])

  useEffect(() => {
    selectedHexRef.current = selectedHexKey
    dirtyRef.current = true
  }, [selectedHexKey])

  useEffect(() => {
    selectedUnitIdRef.current = selectedUnitId
    dirtyRef.current = true
  }, [selectedUnitId])

  useEffect(() => {
    hoveredHexRef.current = hoveredHexKey
    dirtyRef.current = true
  }, [hoveredHexKey])

  useEffect(() => {
    showRelationsRef.current = showRelations
    dirtyRef.current = true
  }, [showRelations])

  useEffect(() => {
    viewFilterRef.current = viewFilter
    dirtyRef.current = true
  }, [viewFilter])

  // Fly camera smoothly to a hex coordinate
  const flyToCoord = useCallback((coord: HexCoord, zoomDistance?: number) => {
    const [wx, wz] = axialToWorld(coord)
    targetCamRef.current = {
      ...targetCamRef.current,
      targetX: wx,
      targetZ: wz,
      distance: zoomDistance ?? clamp(targetCamRef.current.distance, 10, 22),
    }
    dirtyRef.current = true
  }, [])

  const selectAndFlyToNode = useCallback(
    (nodeId: string) => {
      const tile = tileByNodeId.get(nodeId)
      if (tile) {
        setSelectedUnitId('')
        setSelectedHexKey(hexKey(tile.coord))
        flyToCoord(tile.coord, 15)
      }
    },
    [tileByNodeId, flyToCoord],
  )

  const selectAndFlyToCoord = useCallback(
    (coord: HexCoord, nodeId?: string) => {
      setSelectedUnitId('')
      if (nodeId) {
        const nodeTile = tileByNodeId.get(nodeId)
        if (nodeTile) {
          setSelectedHexKey(hexKey(nodeTile.coord))
          flyToCoord(nodeTile.coord, 15)
          return
        }
      }
      setSelectedHexKey(hexKey(coord))
      flyToCoord(coord, 16)
    },
    [tileByNodeId, flyToCoord],
  )

  // Rebuild static scene batch only when snapshot changes
  useEffect(() => {
    const renderer = rendererRef.current
    if (!renderer || !snapshot) return
    const batch = staticBatchRef.current
    batch.clear()
    buildCivStaticScene(batch, snapshot)
    renderer.setStaticBatch(batch)
    dirtyRef.current = true
  }, [snapshot])

  // Initialize WebGL2 renderer & dirty-frame RAF loop (with visibility pause + 30fps idle throttle)
  useEffect(() => {
    const canvas = canvasRef.current
    const container = viewportRef.current
    if (!canvas || !container) return

    let renderer: HexRenderer
    try {
      renderer = new HexRenderer(canvas)
    } catch {
      setWebglUnavailable(true)
      return
    }
    rendererRef.current = renderer
    setWebglUnavailable(false)

    const syncSize = () => {
      const rect = container.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        renderer.resize(rect.width, rect.height)
        dirtyRef.current = true
      }
    }
    syncSize()

    const ro = new ResizeObserver(syncSize)
    ro.observe(container)

    if (snapshotRef.current) {
      const batch = staticBatchRef.current
      batch.clear()
      buildCivStaticScene(batch, snapshotRef.current)
      renderer.setStaticBatch(batch)
      dirtyRef.current = true
    }

    let rafId = 0
    let lastLabelSig = ''
    let lastRenderMs = 0

    const frame = (nowMs: number) => {
      if (document.hidden) {
        rafId = 0
        return
      }
      rafId = window.requestAnimationFrame(frame)
      const snap = snapshotRef.current
      if (!snap) return

      const cur = curCamRef.current
      const tgt = targetCamRef.current

      const dYaw = tgt.yaw - cur.yaw
      const dPitch = tgt.pitch - cur.pitch
      const dDist = tgt.distance - cur.distance
      const dX = tgt.targetX - cur.targetX
      const dY = tgt.targetY - cur.targetY
      const dZ = tgt.targetZ - cur.targetZ

      const isLerping =
        Math.abs(dYaw) > 0.002 ||
        Math.abs(dPitch) > 0.002 ||
        Math.abs(dDist) > 0.002 ||
        Math.abs(dX) > 0.002 ||
        Math.abs(dY) > 0.002 ||
        Math.abs(dZ) > 0.002

      const nowSec = nowMs * 0.001
      // Prune expired completion celebrations (> 2.45s)
      for (const [id, startedAt] of celebrationsRef.current.entries()) {
        if (nowSec - startedAt > 2.45) celebrationsRef.current.delete(id)
      }

      const unitsActive = snap.units.some((u) => u.state !== 'idle')
      const hasRenovatingNode = snap.graph.nodes.some(
        (n) => n.stage !== 'done' && (Boolean(n.busy) || (n.kind === 'work_item' && n.stage === 'active')),
      )
      const hasAnimatedWonder = snap.graph.nodes.some(
        (n) => Boolean(n.buildingStyle) || n.kind === 'milestone',
      )
      const hasCelebration = celebrationsRef.current.size > 0

      const idleOnlyWonders =
        !dirtyRef.current &&
        !isLerping &&
        !unitsActive &&
        !hasRenovatingNode &&
        !hasCelebration

      // Dirty-Frame Idle Sleep: skip WebGL draw completely when idle (~0% GPU)
      if (idleOnlyWonders && !hasAnimatedWonder) {
        return
      }

      // Throttle idle permanent Wonder micro-animations to ~30fps
      if (idleOnlyWonders && hasAnimatedWonder && nowMs - lastRenderMs < 33) {
        return
      }
      lastRenderMs = nowMs

      if (isLerping) {
        const k = 0.16
        cur.yaw += dYaw * k
        cur.pitch += dPitch * k
        cur.distance += dDist * k
        cur.targetX += dX * k
        cur.targetY += dY * k
        cur.targetZ += dZ * k
      } else {
        cur.yaw = tgt.yaw
        cur.pitch = tgt.pitch
        cur.distance = tgt.distance
        cur.targetX = tgt.targetX
        cur.targetY = tgt.targetY
        cur.targetZ = tgt.targetZ
      }

      // Live dispatch preview path when a unit is selected and hovering over a building tile (O(1) lookup)
      let dispatchPreviewPath: HexCoord[] | undefined
      if (selectedUnitIdRef.current && hoveredHexRef.current) {
        const selUnit = snap.units.find((u) => u.unitId === selectedUnitIdRef.current)
        const hovTile = tileByKeyRef.current.get(hoveredHexRef.current)
        if (selUnit && hovTile?.nodeId && hexKey(selUnit.coord) !== hoveredHexRef.current) {
          dispatchPreviewPath = [selUnit.coord, hovTile.coord]
        }
      }

      const dyn = dynamicBatchRef.current
      dyn.clear()
      const sceneRes = buildCivDynamicScene(dyn, snap, {
        selectedHexKey: selectedHexRef.current,
        hoveredHexKey: hoveredHexRef.current,
        selectedUnitId: selectedUnitIdRef.current,
        dragPreviewHexKey: dragPreviewHexRef.current || undefined,
        dispatchPreviewPath,
        celebrations: celebrationsRef.current,
        showRelations: showRelationsRef.current,
        viewFilter: viewFilterRef.current,
        time: nowSec,
      })

      renderer.render(dyn, cur)
      dirtyRef.current = false

      // Sync label metadata list only when label identities/titles change
      latestLabelsRef.current = sceneRes.labels
      const sig = sceneRes.labels.map((l) => `${l.id}:${l.title}:${l.badge ?? ''}:${l.busy ? 1 : 0}`).join('|')
      if (sig !== lastLabelSig) {
        lastLabelSig = sig
        setSceneLabels(sceneRes.labels)
      }

      // Project label positions + bidirectional screen-space collision avoidance & canvas clamping
      const zoomDist = cur.distance
      const cw = canvas.clientWidth || container.clientWidth || 1200
      const ch = canvas.clientHeight || container.clientHeight || 720
      const pad = 24
      const projected: Array<{
        lbl: SceneLabel
        el: HTMLDivElement
        x: number
        y: number
        w: number
        h: number
        rank: number
      }> = []

      for (const lbl of sceneRes.labels) {
        const el = labelElsRef.current.get(lbl.id)
        if (!el) continue
        const hideByZoom =
          lbl.priority === 'low' && zoomDist > 28 && hexKey(lbl.coord) !== selectedHexRef.current
        if (hideByZoom) {
          el.style.opacity = '0'
          el.style.pointerEvents = 'none'
          continue
        }
        const p = renderer.project(lbl.anchor)
        if (!p.visible) {
          el.style.opacity = '0'
          el.style.pointerEvents = 'none'
          continue
        }
        const rank =
          lbl.id === selectedUnitIdRef.current || hexKey(lbl.coord) === selectedHexRef.current
            ? 3
            : lbl.priority === 'high'
              ? 2
              : lbl.priority === 'normal'
                ? 1
                : 0
        const estW = Math.min(200, Math.max(88, lbl.title.length * 11 + (lbl.badge ? 46 : 22)))
        const estH = 28
        const clampedX = clamp(p.x, pad + estW * 0.5, Math.max(pad + estW * 0.5, cw - pad - estW * 0.5))
        const clampedY = clamp(p.y, pad + estH, Math.max(pad + estH, ch - pad))
        projected.push({ lbl, el, x: clampedX, y: clampedY, w: estW, h: estH, rank })
      }

      // Sort highest priority first so important labels stay anchored and lower ones nudge bidirectionally
      projected.sort((a, b) => b.rank - a.rank)
      for (let pass = 0; pass < 3; pass++) {
        for (let i = 0; i < projected.length; i++) {
          for (let j = i + 1; j < projected.length; j++) {
            const a = projected[i]!
            const b = projected[j]!
            const overlapX = (a.w + b.w) * 0.5 + 8 - Math.abs(a.x - b.x)
            const overlapY = (a.h + b.h) * 0.5 + 4 - Math.abs(a.y - b.y)
            if (overlapX > 0 && overlapY > 0) {
              const step = overlapY + 2
              const minY = pad + b.h
              const maxY = Math.max(minY, ch - pad)
              const preferDown = b.y >= a.y || b.y - step < minY
              if (preferDown && b.y + step <= maxY) {
                b.y += step
              } else if (b.y - step >= minY) {
                b.y -= step
              } else {
                b.y = clamp(preferDown ? b.y + step : b.y - step, minY, maxY)
              }
            }
          }
        }
      }

      for (const item of projected) {
        item.el.style.opacity = '1'
        item.el.style.pointerEvents = 'auto'
        item.el.style.transform = `translate3d(${item.x.toFixed(1)}px, ${item.y.toFixed(1)}px, 0) translate(-50%, -100%)`
      }
    }

    const startLoop = () => {
      if (!document.hidden && rafId === 0) {
        dirtyRef.current = true
        rafId = window.requestAnimationFrame(frame)
      }
    }

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId)
          rafId = 0
        }
      } else {
        startLoop()
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    startLoop()

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (rafId !== 0) window.cancelAnimationFrame(rafId)
      ro.disconnect()
      renderer.dispose()
      rendererRef.current = null
    }
  }, [])

  // Keyboard shortcuts (Esc to close / deselect, R to reset camera to Capital)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return
      if (e.key === 'Escape') {
        if (pendingPlace) setPendingPlace(null)
        else if (relocating) setRelocating(null)
        else if (dockPopover) setDockPopover(null)
        else if (dockRosterRole) setDockRosterRole(null)
        else if (pickingTileForCreate) setPickingTileForCreate(false)
        else if (monitorOpen) setMonitorOpen(false)
        else if (createModalKind) {
          setCreateModalKind(null)
          setCreateCoord(null)
        } else if (configOpen) setConfigOpen(false)
        else {
          setSelectedUnitId('')
          setSelectedHexKey('')
        }
      } else if (e.key === 'r' || e.key === 'R') {
        targetCamRef.current = { ...DEFAULT_CAMERA }
        dirtyRef.current = true
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pendingPlace, relocating, dockPopover, dockRosterRole, pickingTileForCreate, monitorOpen, createModalKind, configOpen])

  // Dispatch helper
  const runDispatch = useCallback(
    async (req: CivDispatchRequest, label: string, flyCoord?: HexCoord) => {
      setBusyAction(label)
      try {
        const res = await dispatchCivAction(req)
        if (res.state) {
          setSnapshot(res.state)
        } else {
          await refreshState(false)
        }
        const targetCoord = res.action?.coord ?? flyCoord
        if (targetCoord) {
          selectAndFlyToCoord(targetCoord, res.action?.nodeId ?? req.targetNodeId)
        }
        const tone: ToastState['tone'] =
          res.ok === false || res.gatePassed === false ? 'warn' : 'good'
        showToast(res.message || `${label}已执行`, tone, res.sessionId)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'bad')
      } finally {
        setBusyAction('')
      }
    },
    [refreshState, selectAndFlyToCoord, showToast],
  )

  const handleArchiveSnapshot = useCallback(async () => {
    setBusyAction('归档快照')
    try {
      const res = await archiveCivSnapshot()
      if (res.state) {
        setSnapshot(res.state)
      } else {
        await refreshState(false)
      }
      const createdNodeId = res.nodeId || res.entry?.nodeId || ''
      const recordId = createdNodeId.includes(':') ? createdNodeId.split(':').slice(1).join(':') : createdNodeId
      showToast(
        `已归档本轮阶段快照「${res.title || '阶段总结快照'}」`,
        'good',
        undefined,
        recordId ? { collection: '/pages', recordId, label: '打开快照 Page' } : undefined,
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'bad')
    } finally {
      setBusyAction('')
    }
  }, [refreshState, showToast])

  const handleUnpinNode = useCallback(
    async (node: RdNode) => {
      setBusyAction('移出沙盘')
      try {
        const res = await unpinCivNode(node.id)
        if (res.state) setSnapshot(res.state)
        else await refreshState(false)
        setConfirmDeleteNodeId('')
        setSelectedHexKey('')
        showToast(`已将「${node.title}」移出沙盘（源 BIU Page 已完整保留）`, 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'bad')
      } finally {
        setBusyAction('')
      }
    },
    [refreshState, showToast],
  )

  const handleCreateChildPage = useCallback(
    async (parentNode: RdNode) => {
      const title = newChildTitle.trim()
      if (!title) return
      setBusyAction('新建子Page')
      try {
        const res = await createCivChildPage({
          parentNodeId: parentNode.id,
          title,
        })
        if (res.state) setSnapshot(res.state)
        else await refreshState(false)
        setNewChildTitle('')
        showToast(
          `已在「${parentNode.title}」下新建子 Page「${res.title || title}」`,
          'good',
          undefined,
          res.recordId ? { collection: '/pages', recordId: res.recordId, label: '打开子 Page' } : undefined,
        )
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'bad')
      } finally {
        setBusyAction('')
      }
    },
    [newChildTitle, refreshState, showToast],
  )

  const handleApplyPreset = useCallback(async () => {
    setBusyAction('生成示例项目')
    try {
      const res = await applyCivStarterPreset()
      if (res.state) {
        setSnapshot(res.state)
      } else {
        await refreshState(false)
      }
      targetCamRef.current = { ...DEFAULT_CAMERA }
      dirtyRef.current = true
      showToast(`已生成示例研发项目（创建 ${res.created?.length ?? 0} 个原生 BIU Page 节点）`, 'good')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'bad')
    } finally {
      setBusyAction('')
    }
  }, [refreshState, showToast])

  const handleQuickStatus = useCallback(
    async (node: RdNode, nextStatus: string) => {
      setBusyAction('更新状态')
      try {
        const values: Record<string, unknown> = { 状态: nextStatus }
        if (node.kind === 'work_item' || node.kind === 'milestone') {
          if (nextStatus === '已完成' || nextStatus === DEFAULT_WORK_STATES.done) values['完成进度'] = 100
          else if (nextStatus === '待验收' || nextStatus === DEFAULT_WORK_STATES.verifying) values['完成进度'] = 85
          else if (nextStatus === '进行中' || nextStatus === DEFAULT_WORK_STATES.active) values['完成进度'] = Math.max(25, Math.round(node.progress * 100))
          else if (nextStatus === '待开始') values['完成进度'] = 0
        }
        const res = await updateCivNode({ nodeId: node.id, values })
        if (res.state) setSnapshot(res.state)
        else await refreshState(false)
        showToast(`「${node.title}」状态已更新为「${nextStatus}」`, 'good')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'bad')
      } finally {
        setBusyAction('')
      }
    },
    [refreshState, showToast],
  )

  const [confirmDeleteNodeId, setConfirmDeleteNodeId] = useState<string>('')

  const handleAppearanceUpdate = useCallback(
    async (node: RdNode, values: Record<string, unknown>, label: string) => {
      setBusyAction('更新外观')
      try {
        const res = await updateCivNode({ nodeId: node.id, values })
        if (res.state) setSnapshot(res.state)
        else await refreshState(false)
        showToast(`已同步「${node.title}」的${label}至超标签`, 'good')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'bad')
      } finally {
        setBusyAction('')
      }
    },
    [refreshState, showToast],
  )

  const handleDeleteNode = useCallback(
    async (node: RdNode) => {
      setBusyAction('删除节点')
      try {
        const res = await deleteCivNode(node.id)
        if (res.state) setSnapshot(res.state)
        else await refreshState(false)
        setConfirmDeleteNodeId('')
        setSelectedHexKey('')
        showToast(`已删除「${node.title}」（对应 Page 已移入回收站）`, 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'bad')
      } finally {
        setBusyAction('')
      }
    },
    [refreshState, showToast],
  )

  // Detect node stage transitions -> 'done' to trigger completion celebration sparkles!
  useEffect(() => {
    if (!snapshot) return
    const prev = prevNodeStagesRef.current
    const nowSec = performance.now() * 0.001
    let triggered = false
    for (const node of snapshot.graph.nodes) {
      const oldStage = prev.get(node.id)
      if (oldStage && oldStage !== 'done' && node.stage === 'done') {
        celebrationsRef.current.set(node.id, nowSec)
        triggered = true
      }
      prev.set(node.id, node.stage)
    }
    if (triggered) {
      dirtyRef.current = true
    }
  }, [snapshot])

  const handleDeleteUnit = useCallback(
    async (unit: CivUnit) => {
      setBusyAction('删除小人')
      try {
        const res = await deleteCivUnit({
          unitId: unit.unitId,
          agentId: unit.agentId,
          deleteAgent: true,
        })
        if (res.state) setSnapshot(res.state)
        else await refreshState(false)
        setConfirmDeleteUnitId('')
        setSelectedUnitId('')
        setSelectedHexKey('')
        showToast(`已删除「${unit.title}」（对应原生 Agent 已同步删除）`, 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'bad')
      } finally {
        setBusyAction('')
      }
    },
    [refreshState, showToast],
  )

  const handleRelocateTo = useCallback(
    async (target: RelocateTarget, coord: HexCoord) => {
      setBusyAction('搬家中')
      try {
        if (target.kind === 'node') {
          const res = await pinCivNodeCoord(target.nodeId, coord)
          if (res.state) setSnapshot(res.state)
          else await refreshState(false)
          setSelectedHexKey(hexKey(coord))
          showToast(`已将「${target.title}」搬迁至 (${coord.q}, ${coord.r})`, 'good')
        } else {
          const res = await moveCivUnit({ agentId: target.agentId, coord })
          if (res.state) setSnapshot(res.state)
          else await refreshState(false)
          setSelectedUnitId(`unit:${target.agentId}`)
          setSelectedHexKey(hexKey(coord))
          showToast(`已将「${target.title}」迁移至 (${coord.q}, ${coord.r})`, 'good')
        }
        setRelocating(null)
        flyToCoord(coord, Math.min(curCamRef.current.distance, 24))
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'bad')
      } finally {
        setBusyAction('')
      }
    },
    [flyToCoord, refreshState, showToast],
  )

  const executeDockPlace = useCallback(
    async (payload: DockPlacePayload, coord: HexCoord) => {
      const targetKey = hexKey(coord)
      const existingTile = tileByKey.get(targetKey)
      const existingNode = existingTile?.nodeId ? nodeById.get(existingTile.nodeId) : undefined

      setBusyAction('放置中')
      try {
        if (payload.kind === 'building') {
          if (existingNode) {
            showToast(`地块 (${coord.q}, ${coord.r}) 已有建筑「${existingNode.title}」`, 'warn')
            return
          }
          const styleLabel = BUILDING_STYLE_META[payload.style].label
          const wonderMeta = WONDER_BUILDING_META[payload.style]
          const role = BUILDING_STYLE_ROLE[payload.style]
          const kindByStyle: Record<BuildingStyleKey, RdNodeKind> = {
            dome: 'domain',
            fortress: 'incident',
            workshop: 'work_item',
            tower: 'quality_gate',
            academy: 'milestone',
          }
          const res = await createCivNode({
            kind: kindByStyle[payload.style],
            title: `${wonderMeta.wonderName} (${coord.q},${coord.r})`,
            coord,
            values: {
              建筑样式: styleLabel,
              状态: '待开始',
              优先级: 'P1',
            },
          })
          if (res.state) setSnapshot(res.state)
          else await refreshState(false)
          setSelectedUnitId('')
          setSelectedHexKey(targetKey)
          showToast(`已在 (${coord.q}, ${coord.r}) 落成「${wonderMeta.wonderName}」（#${KIND_LABEL[kindByStyle[payload.style]]} · ${CIV_UNIT_ROLE_META[role].shortLabel}）`, 'good')
        } else if (payload.kind === 'existing_page') {
          if (existingNode) {
            showToast(`地块 (${coord.q}, ${coord.r}) 已有建筑占用`, 'warn')
            return
          }
          const res = await attachCivPage({
            recordId: payload.page.recordId,
            collection: payload.page.collection,
            kind: 'work_item',
            coord,
          })
          if (res.state) setSnapshot(res.state)
          else await refreshState(false)
          setSelectedUnitId('')
          setSelectedHexKey(targetKey)
          showToast(`已将 Page「${payload.page.title}」放置到 (${coord.q}, ${coord.r})`, 'good')
        } else if (payload.kind === 'agent' || payload.kind === 'existing_agent') {
          const role = payload.role
          const agentId = payload.kind === 'existing_agent' ? payload.agent.id : undefined
          const personaId = payload.kind === 'agent' ? payload.personaId : undefined
          const res = await createCivUnit({
            role,
            ...(agentId ? { agentId } : {}),
            ...(personaId ? { personaId, title: payload.label } : {}),
            coord,
          })
          if (res.state) setSnapshot(res.state)
          else await refreshState(false)

          // If dropped directly onto an existing building -> immediately start renovating/working on it!
          if (existingNode && res.agentId) {
            const action: CivDispatchRequest['action'] =
              existingNode.kind === 'incident'
                ? 'fix'
                : existingNode.kind === 'quality_gate'
                  ? 'run-gate'
                  : role === 'qa'
                    ? 'verify'
                    : role === 'chronicler'
                      ? 'chronicle'
                      : 'build'
            const disp = await dispatchCivAction({
              action,
              targetNodeId: existingNode.id,
              role,
              agentId: res.agentId,
            })
            if (disp.state) setSnapshot(disp.state)
            setSelectedUnitId(res.unitId || '')
            setSelectedHexKey(targetKey)
            showToast(`已派「${res.title || payload.label}」直接开工翻修「${existingNode.title}」`, 'good', disp.sessionId)
          } else {
            setSelectedUnitId(res.unitId || '')
            setSelectedHexKey(targetKey)
            showToast(`已在 (${coord.q}, ${coord.r}) 创建并放置原生 Agent「${res.title || payload.label}」`, 'good')
          }
        }
        setPendingPlace(null)
        setDockPopover(null)
        setDockRosterRole(null)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'bad')
      } finally {
        setBusyAction('')
      }
    },
    [nodeById, refreshState, showToast, tileByKey],
  )

  const openDockPopover = useCallback(async (kind: 'pages' | 'agents') => {
    setDockRosterRole(null)
    setDockPopover((cur) => (cur === kind ? null : kind))
    try {
      const data = await fetchCivPickables()
      setPickables(data)
    } catch {
      /* keep previous list */
    }
  }, [])

  // Canvas pointer & wheel interactions
  const pickTileFromEvent = useCallback(
    (clientX: number, clientY: number): { coord: HexCoord; tile?: CivHexTile } | null => {
      const renderer = rendererRef.current
      const canvas = canvasRef.current
      if (!renderer || !canvas) return null
      const rect = canvas.getBoundingClientRect()
      const coord = renderer.pickHex(clientX - rect.left, clientY - rect.top)
      if (!coord) return null
      return { coord, tile: tileByKey.get(hexKey(coord)) }
    },
    [tileByKey],
  )

  // Global pointer tracking for Zero-Re-Render Dock drag-to-3D-map + cancel-safe drop
  useEffect(() => {
    if (!dockDrag) return
    const payload = dockDrag.payload

    const clearDrag = () => {
      dragPreviewHexRef.current = ''
      dirtyRef.current = true
      if (rosterPopoverElRef.current) {
        rosterPopoverElRef.current.style.opacity = ''
        rosterPopoverElRef.current.style.pointerEvents = ''
      }
      setDockDrag(null)
    }

    const onMove = (e: PointerEvent) => {
      const pos = dockDragPosRef.current
      const moved = pos.moved || Math.hypot(e.clientX - pos.startX, e.clientY - pos.startY) > 6
      const overCanvas = e.target === canvasRef.current
      const picked = moved && overCanvas ? pickTileFromEvent(e.clientX, e.clientY) : null
      pos.x = e.clientX
      pos.y = e.clientY
      pos.moved = moved
      pos.coord = picked?.coord ?? null

      const nextKey = moved && picked ? hexKey(picked.coord) : ''
      if (nextKey !== dragPreviewHexRef.current) {
        dragPreviewHexRef.current = nextKey
        dirtyRef.current = true
      }

      // Direct DOM mutation — ZERO React setState on pointermove!
      const ghost = dragGhostElRef.current
      if (ghost) {
        ghost.style.opacity = moved ? '1' : '0'
        ghost.style.transform = `translate3d(${e.clientX}px, ${e.clientY}px, 0) translate(-50%, -135%)`
      }
      const coordEl = dragGhostCoordElRef.current
      if (coordEl) {
        coordEl.textContent = picked ? `(${picked.coord.q}, ${picked.coord.r})` : overCanvas ? '' : '松手取消'
      }
      if (moved && rosterPopoverElRef.current) {
        rosterPopoverElRef.current.style.opacity = '0.2'
        rosterPopoverElRef.current.style.pointerEvents = 'none'
      }
    }

    const onUp = (e: PointerEvent) => {
      const pos = dockDragPosRef.current
      const moved = pos.moved || Math.hypot(e.clientX - pos.startX, e.clientY - pos.startY) > 6
      const droppedOnCanvas = e.target === canvasRef.current
      const picked = droppedOnCanvas ? pickTileFromEvent(e.clientX, e.clientY) : null
      clearDrag()

      if (moved) {
        if (droppedOnCanvas && picked) {
          void executeDockPlace(payload, picked.coord)
        }
        // Releasing over Dock, side panels, or outside canvas cleanly cancels!
      } else {
        // Click (no drag) -> enter click-to-place mode
        setPendingPlace((cur) => (cur && cur.kind === payload.kind && cur.label === payload.label ? null : payload))
        setRelocating(null)
        setDockPopover(null)
        setDockRosterRole(null)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', clearDrag)
    window.addEventListener('blur', clearDrag)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', clearDrag)
      window.removeEventListener('blur', clearDrag)
    }
  }, [dockDrag, executeDockPlace, pickTileFromEvent])

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    const mode: 'orbit' | 'pan' = e.button === 2 || e.button === 1 ? 'pan' : 'orbit'
    dragRef.current = {
      active: true,
      mode,
      button: e.button,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }, [])

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const d = dragRef.current
      if (!d.active) {
        const picked = pickTileFromEvent(e.clientX, e.clientY)
        // Allow hovering ANY hex coordinate (q, r) — including ocean, fog, and blank canvas!
        const nextHover = picked ? hexKey(picked.coord) : ''
        if (nextHover !== hoveredHexRef.current) {
          setHoveredHexKey(nextHover)
        }
        return
      }

      const dx = e.clientX - d.lastX
      const dy = e.clientY - d.lastY
      d.lastX = e.clientX
      d.lastY = e.clientY

      if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) > 5) {
        d.moved = true
      }

      if (d.mode === 'orbit') {
        targetCamRef.current = {
          ...targetCamRef.current,
          yaw: targetCamRef.current.yaw - dx * 0.0075,
          pitch: clamp(targetCamRef.current.pitch + dy * 0.0065, 0.34, 1.36),
        }
      } else {
        const yaw = curCamRef.current.yaw
        const scale = curCamRef.current.distance * 0.0018
        const rightX = Math.cos(yaw)
        const rightZ = -Math.sin(yaw)
        const fwdX = -Math.sin(yaw)
        const fwdZ = -Math.cos(yaw)
        targetCamRef.current = {
          ...targetCamRef.current,
          targetX: clamp(targetCamRef.current.targetX - (dx * rightX - dy * fwdX) * scale, -48, 48),
          targetZ: clamp(targetCamRef.current.targetZ - (dx * rightZ - dy * fwdZ) * scale, -48, 48),
        }
      }
      dirtyRef.current = true
    },
    [pickTileFromEvent],
  )

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const d = dragRef.current
      if (!d.active) return
      d.active = false
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }

      if (d.moved) return

      const picked = pickTileFromEvent(e.clientX, e.clientY)

      // 1. Click-to-place from bottom Dock
      if (pendingPlace && d.button === 0) {
        if (!picked) return
        void executeDockPlace(pendingPlace, picked.coord)
        return
      }

      // 2. Relocate mode (move building or Agent to any hex)
      if (relocating && d.button === 0) {
        if (!picked) return
        if (relocating.kind === 'node' && picked.tile?.nodeId && picked.tile.nodeId !== relocating.nodeId) {
          showToast('目标地块已有建筑占用，请选择空闲地块', 'warn')
          return
        }
        void handleRelocateTo(relocating, picked.coord)
        return
      }

      if (pickingTileForCreate && d.button === 0) {
        if (!picked) return
        if (picked.tile?.nodeId) {
          showToast('该地块已有节点占用，请选择空闲地块', 'warn')
          return
        }
        setCreateCoord(picked.coord)
        setSelectedHexKey(hexKey(picked.coord))
        setPickingTileForCreate(false)
        flyToCoord(picked.coord, 22)
        showToast(`已选定落地地块 (${picked.coord.q}, ${picked.coord.r})`, 'good')
        return
      }

      if (!picked) {
        if (d.button === 0) {
          setSelectedUnitId('')
          setSelectedHexKey('')
        }
        return
      }

      const key = hexKey(picked.coord)
      if (d.button === 0) {
        // 3. Click selected Agent -> click target Building to dispatch directly!
        const activeSelectedUnit = selectedUnitIdRef.current
          ? snapshotRef.current?.units.find((u) => u.unitId === selectedUnitIdRef.current)
          : undefined
        const targetNode = picked.tile?.nodeId ? nodeById.get(picked.tile.nodeId) : undefined
        if (activeSelectedUnit && targetNode && hexKey(activeSelectedUnit.coord) !== key) {
          const action: CivDispatchRequest['action'] =
            targetNode.kind === 'incident'
              ? 'fix'
              : targetNode.kind === 'quality_gate'
                ? 'run-gate'
                : activeSelectedUnit.role === 'qa'
                  ? 'verify'
                  : activeSelectedUnit.role === 'chronicler'
                    ? 'chronicle'
                    : 'build'
          void runDispatch(
            {
              action,
              targetNodeId: targetNode.id,
              role: activeSelectedUnit.role,
              agentId: activeSelectedUnit.agentId,
            },
            `派「${activeSelectedUnit.title}」开工`,
            picked.coord,
          )
          setSelectedHexKey(key)
          return
        }

        const unitOnTile = snapshotRef.current?.units.find((u) => hexKey(u.coord) === key)
        if (unitOnTile && !picked.tile?.nodeId) {
          setSelectedUnitId(unitOnTile.unitId)
          setSelectedHexKey(key)
        } else {
          setSelectedUnitId('')
          setSelectedHexKey(key)
        }
      } else if (d.button === 2) {
        // Right-click without dragging -> smart-dispatch that hex immediately!
        setSelectedUnitId('')
        setSelectedHexKey(key)
        const node = picked.tile?.nodeId ? nodeById.get(picked.tile.nodeId) : undefined
        if (node) {
          const cta = getPrimaryCta(node)
          void runDispatch(cta.request, cta.label, picked.coord)
        }
      }
    },
    [
      pickTileFromEvent,
      pickingTileForCreate,
      pendingPlace,
      relocating,
      executeDockPlace,
      handleRelocateTo,
      nodeById,
      runDispatch,
      flyToCoord,
      showToast,
    ],
  )

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      const picked = pickTileFromEvent(e.clientX, e.clientY)
      const node = picked?.tile?.nodeId ? nodeById.get(picked.tile.nodeId) : undefined
      if (node) {
        revealRecordInWorkbench(node.collection, node.recordId)
      }
    },
    [pickTileFromEvent, nodeById],
  )

  const handleWheel = useCallback((e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault()
    const zoomingIn = e.deltaY < 0
    const factor = zoomingIn ? 0.92 : 1.09
    const prev = targetCamRef.current
    const nextDistance = clamp(prev.distance * factor, 7, 62)

    let nextTargetX = prev.targetX
    let nextTargetZ = prev.targetZ

    if (zoomingIn) {
      let focus: [number, number] | null = null
      const selKey = selectedHexRef.current
      if (selKey) {
        const [sq, sr] = selKey.split(',').map(Number)
        if (Number.isFinite(sq) && Number.isFinite(sr)) {
          focus = axialToWorld({ q: sq, r: sr })
        }
      } else {
        const renderer = rendererRef.current
        const canvas = canvasRef.current
        if (renderer && canvas) {
          const rect = canvas.getBoundingClientRect()
          focus = renderer.pickGroundPoint(e.clientX - rect.left, e.clientY - rect.top)
        }
      }

      if (focus) {
        const blend = 1 - factor
        nextTargetX = clamp(prev.targetX + (focus[0] - prev.targetX) * blend, -48, 48)
        nextTargetZ = clamp(prev.targetZ + (focus[1] - prev.targetZ) * blend, -48, 48)
      }
    }

    targetCamRef.current = {
      ...prev,
      distance: nextDistance,
      targetX: nextTargetX,
      targetZ: nextTargetZ,
    }
    dirtyRef.current = true
  }, [])

  const metrics = snapshot?.metrics
  const wonderPct = metrics?.activeWonder ? Math.round(metrics.activeWonder.progress * 100) : 0
  const selectedCta = selectedNode ? getPrimaryCta(selectedNode) : null
  const selectedDomainRecordId =
    selectedNode?.kind === 'domain'
      ? selectedNode.recordId
      : selectedNode?.domainId
        ? nodeById.get(selectedNode.domainId)?.recordId ?? ''
        : selectedTile?.domainId
          ? nodeById.get(selectedTile.domainId)?.recordId ?? ''
          : ''

  // Real-time R&D Observability Metrics for Top Bar
  const hudStats = useMemo(() => {
    const nodes = snapshot?.graph.nodes ?? []
    const units = snapshot?.units ?? []
    const totalNodes = nodes.length
    const activeNodes = nodes.filter((n) => n.stage === 'active' || n.stage === 'verifying' || n.busy).length
    const doneNodes = nodes.filter((n) => n.stage === 'done').length
    const gates = nodes.filter((n) => n.kind === 'quality_gate')
    const passedGates = gates.filter((g) => g.gate?.passed === true || g.stage === 'done').length
    const failedGates = gates.filter((g) => g.gate?.passed === false).length
    const gatePassRate = gates.length > 0 ? Math.round((passedGates / gates.length) * 100) : 100
    const blockedNodes = nodes.filter(
      (n) => n.stage === 'blocked' || n.fused || n.blockedByIds.length > 0 || n.gate?.passed === false,
    ).length
    const activeUnits = units.filter((u) => u.state !== 'idle').length
    const totalUnits = units.length
    const stageProgressPct =
      metrics?.activeWonder
        ? Math.round(metrics.activeWonder.progress * 100)
        : totalNodes > 0
          ? Math.round((doneNodes / totalNodes) * 100)
          : 0
    return {
      totalNodes,
      activeNodes,
      doneNodes,
      gatesCount: gates.length,
      failedGates,
      gatePassRate,
      blockedNodes,
      activeUnits,
      totalUnits,
      stageProgressPct,
    }
  }, [snapshot, metrics])

  // Compact Right-Side Event Alert Bubbles (🎉 完工 / 🚨 阻塞或测试失败 / ⚡ 待命)
  const eventAlerts = useMemo<EventAlertItem[]>(() => {
    if (!snapshot) return []
    const list: EventAlertItem[] = []
    for (const node of snapshot.graph.nodes) {
      if (node.stage === 'blocked' || node.fused || node.gate?.passed === false) {
        const id = `alert:block:${node.id}:${node.stage}:${node.gate?.passed ?? ''}`
        if (!dismissedAlertIds[id]) {
          list.push({
            id,
            tone: 'bad',
            icon: '🚨',
            title: node.title,
            sub: node.gate?.passed === false ? '测试未通过' : node.fused ? '节点已熔断' : '阻塞告警',
            nodeId: node.id,
          })
        }
      }
    }
    for (const node of snapshot.graph.nodes) {
      if (node.stage === 'done') {
        const id = `alert:done:${node.id}`
        if (!dismissedAlertIds[id]) {
          list.push({
            id,
            tone: 'good',
            icon: '🎉',
            title: node.title,
            sub: `${KIND_LABEL[node.kind]} 已完工`,
            nodeId: node.id,
          })
        }
      }
    }
    for (const unit of snapshot.units) {
      if (unit.state === 'idle') {
        const id = `alert:idle:${unit.unitId}`
        if (!dismissedAlertIds[id]) {
          list.push({
            id,
            tone: 'info',
            icon: '⚡',
            title: unit.title,
            sub: `${CIV_UNIT_ROLE_META[unit.role].shortLabel} 待命`,
            unitId: unit.unitId,
            coord: unit.coord,
          })
        }
      }
    }
    return list.slice(0, 6)
  }, [snapshot, dismissedAlertIds])

  // Build relation rows for the right floating Page context card
  const relationRows = useMemo(() => {
    if (!selectedNode) return []
    const rows: Array<{ label: string; tone: 'neutral' | 'gold' | 'red' | 'blue'; nodes: RdNode[] }> = []

    const pushSingle = (label: string, id: string | undefined, tone: 'neutral' | 'gold' | 'red' | 'blue') => {
      if (!id) return
      const target = nodeById.get(id)
      if (target) rows.push({ label, tone, nodes: [target] })
    }
    const pushMany = (label: string, ids: string[], tone: 'neutral' | 'gold' | 'red' | 'blue') => {
      const list = ids.map((id) => nodeById.get(id)).filter((n): n is RdNode => Boolean(n))
      if (list.length > 0) rows.push({ label, tone, nodes: list })
    }

    pushSingle('关联上游', selectedNode.domainId, 'neutral')
    pushSingle('所属项目', selectedNode.milestoneId, 'gold')
    pushSingle('触发来源', selectedNode.triggeredById, 'blue')
    pushMany('前置阻塞', selectedNode.blockedByIds, 'red')
    pushMany('阻塞目标', selectedNode.blockingIds, 'red')
    pushMany('验证门禁', selectedNode.gateIds, 'blue')

    return rows
  }, [selectedNode, nodeById])

  const selectedUnitElapsed = useMemo(() => {
    const startedAt = activeUnitOnSelected?.telemetry?.startedAt
    if (!startedAt) return activeUnitOnSelected?.telemetry?.elapsedSec ?? 0
    return Math.max(0, Math.floor((nowTick - startedAt) / 1000))
  }, [activeUnitOnSelected, nowTick])

  const isEmptyWorld = Boolean(
    snapshot && snapshot.graph.nodes.length === 0 && snapshot.units.length === 0,
  )

  return (
    <div className="civ-root">
      <style>{CIV_STYLES}</style>

      {/* Low-Glare Night Mode Silicon Valley Top Observability Bar */}
      <header className="civ-topbar">
        <div className="civ-brand">
          <CivEmblem />
          <span className="civ-brand-title">研发沙盘</span>
          {snapshot?.config.project.name ? (
            <span className="civ-brand-project">{snapshot.config.project.name}</span>
          ) : null}
        </div>

        {/* 5 Clickable Real-Time Engineering Metrics */}
        <div className="civ-yields" aria-label="研发可观测指标">
          <button
            type="button"
            className="civ-yield-pill is-clickable is-tag-dev"
            title="进行中 / 已完成建筑任务 — 点击打开任务与建筑总览"
            onClick={() => {
              setMonitorTab('tasks')
              setMonitorOpen(true)
            }}
          >
            <span className="civ-yield-dot" style={{ background: '#3B82F6' }} />
            <span className="civ-yield-label">进行/完工</span>
            <strong className="civ-yield-val">
              {hudStats.activeNodes}/{hudStats.doneNodes}
            </strong>
          </button>

          <button
            type="button"
            className={`civ-yield-pill is-clickable is-tag-qa ${hudStats.failedGates > 0 ? 'is-alert' : ''}`}
            title={`测试通过率（共 ${hudStats.gatesCount} 个 #测试 节点）— 点击查看阶段快照趋势`}
            onClick={() => {
              if (hudStats.failedGates > 0) {
                setViewFilter((cur) => (cur === 'alerts' ? 'default' : 'alerts'))
              } else {
                setMonitorTab('snapshots')
                setMonitorOpen(true)
              }
            }}
          >
            <span className="civ-yield-dot" style={{ background: hudStats.failedGates > 0 ? '#E06D53' : '#3BA676' }} />
            <span className="civ-yield-label">测试通过率</span>
            <strong className="civ-yield-val">{hudStats.gatePassRate}%</strong>
          </button>

          <button
            type="button"
            className={`civ-yield-pill is-clickable is-tag-design ${
              hudStats.blockedNodes > 0 || viewFilter === 'alerts' ? 'is-alert' : ''
            }`}
            title="阻塞、熔断或测试失败告警 — 点击切换「阻塞与告警」3D 滤镜"
            onClick={() => setViewFilter((cur) => (cur === 'alerts' ? 'default' : 'alerts'))}
          >
            <span className="civ-yield-dot" style={{ background: '#E06D53' }} />
            <span className="civ-yield-label">阻塞告警</span>
            <strong className="civ-yield-val">{hudStats.blockedNodes}</strong>
          </button>

          <button
            type="button"
            className="civ-yield-pill is-clickable is-tag-product"
            title="当前在场 Agent 并发负载 — 点击打开 Agent 运行监控"
            onClick={() => {
              setMonitorTab('agents')
              setMonitorOpen(true)
            }}
          >
            <span className="civ-yield-dot" style={{ background: '#E5BE5C' }} />
            <span className="civ-yield-label">Agent 负载</span>
            <strong className="civ-yield-val">
              {hudStats.activeUnits}/{hudStats.totalUnits}
            </strong>
          </button>

          <button
            type="button"
            className="civ-yield-pill is-clickable is-tag-project"
            title={
              metrics?.activeWonder
                ? `${metrics.activeWonder.title}（${metrics.activeWonder.doneCount}/${metrics.activeWonder.totalCount}）— 点击定位项目`
                : `当前阶段完成进度 ${hudStats.stageProgressPct}% — 点击查看阶段快照趋势`
            }
            onClick={() => {
              if (metrics?.activeWonder) {
                selectAndFlyToNode(metrics.activeWonder.milestoneId)
              } else {
                setMonitorTab('snapshots')
                setMonitorOpen(true)
              }
            }}
          >
            <span className="civ-yield-dot" style={{ background: '#8B5CF6' }} />
            <span className="civ-yield-label">阶段进度</span>
            <strong className="civ-yield-val">{hudStats.stageProgressPct || wonderPct}%</strong>
          </button>
        </div>

        <div className="civ-top-right">
          <div className="civ-era-badge" title="点击复位镜头至湾区中心 (0, 0)" onClick={() => {
            targetCamRef.current = { ...DEFAULT_CAMERA }
            dirtyRef.current = true
          }}>
            <span>{metrics?.eraLabel ?? '夜间沙盘'}</span>
            <span className="civ-era-dot">·</span>
            <span>快照 {snapshot?.snapshotHistory?.length ?? 0}</span>
          </div>

          <div className="civ-top-actions">
            <button
              type="button"
              className={`civ-tool-btn ${monitorOpen ? 'is-active' : ''}`}
              onClick={() => setMonitorOpen((v) => !v)}
              title="打开全局监控面板（任务总览 / Agent 监控 / 阶段快照趋势）"
            >
              📊 全局监控
            </button>
            <button
              type="button"
              className={`civ-tool-btn ${showRelations ? 'is-active' : ''}`}
              onClick={() => setShowRelations((v) => !v)}
              title="切换显示 ref / multi-ref 关系连线"
            >
              🔗 关系
            </button>
            <button
              type="button"
              className="civ-tool-btn is-gold"
              onClick={() =>
                openCreateModal(
                  'work_item',
                  selectedTile && !selectedTile.nodeId && !(selectedTile.coord.q === 0 && selectedTile.coord.r === 0)
                    ? selectedTile.coord
                    : null,
                )
              }
              title="新建原生 BIU Page 节点（支持自选地块）"
            >
              + 新建
            </button>
            <button
              type="button"
              className="civ-tool-btn"
              onClick={() => setConfigOpen(true)}
              title="配置项目绑定、Agent 角色与安全阀门"
            >
              ⚙️ 配置
            </button>
          </div>
        </div>
      </header>

      {/* Main 3D Hex Map Viewport (or Clean 2D Fallback) */}
      <main className="civ-viewport" ref={viewportRef}>
        {webglUnavailable ? (
          <div className="civ-fallback-wrap">
            <div className="civ-fallback-banner">
              当前环境未启用 WebGL2，已自动切换为《文明：代码》2D 战略沙盘视图（全部研发图谱与派单功能完整可用）。
            </div>
            <div className="civ-fallback-grid">
              {(snapshot?.graph.nodes ?? []).map((node) => {
                const tile = tileByNodeId.get(node.id)
                const key = tile ? hexKey(tile.coord) : node.id
                const isSelected = selectedHexKey === key
                return (
                  <button
                    key={node.id}
                    type="button"
                    className={`civ-fallback-card ${isSelected ? 'is-selected' : ''} is-kind-${node.kind}`}
                    onClick={() => {
                      if (tile) setSelectedHexKey(hexKey(tile.coord))
                    }}
                    onDoubleClick={() => revealRecordInWorkbench(node.collection, node.recordId)}
                  >
                    <div className="civ-fallback-head">
                      <span className="civ-pill">{KIND_LABEL[node.kind]}</span>
                      <span className={`civ-stage-dot is-stage-${node.stage}`}>{node.statusText || STAGE_LABEL[node.stage]}</span>
                    </div>
                    <div className="civ-fallback-title">{node.title}</div>
                    <div className="civ-fallback-meta">
                      <span>{node.priority}</span>
                      {node.blockingIds.length > 0 ? <span className="is-red">阻塞 {node.blockingIds.length} 项</span> : null}
                      {node.blockedByIds.length > 0 ? <span className="is-red">被 {node.blockedByIds.length} 项阻塞</span> : null}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        ) : (
          <>
            <canvas
              ref={canvasRef}
              className={`civ-canvas ${pickingTileForCreate ? 'is-picking' : ''}`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onDoubleClick={handleDoubleClick}
              onWheel={handleWheel}
              onContextMenu={(e) => e.preventDefault()}
            />

            {pickingTileForCreate ? (
              <div className="civ-pick-banner" role="status">
                <span>📍 请在地图上点击一个空闲地块作为新建节点的位置</span>
                <button
                  type="button"
                  className="civ-btn civ-btn-ghost civ-btn-xs"
                  onClick={() => setPickingTileForCreate(false)}
                >
                  取消选地块
                </button>
              </div>
            ) : null}

            {/* Projected crisp HTML anchors synced directly in RAF */}
            <div className="civ-label-layer" aria-hidden="true">
              {sceneLabels.map((lbl) => {
                const key = hexKey(lbl.coord)
                const isSelected =
                  lbl.kind === 'unit' ? lbl.id === selectedUnitId : !selectedUnitId && key === selectedHexKey
                return (
                  <div
                    key={lbl.id}
                    ref={(el) => {
                      if (el) labelElsRef.current.set(lbl.id, el)
                      else labelElsRef.current.delete(lbl.id)
                    }}
                    className={`civ-map-label is-kind-${lbl.kind} is-tone-${lbl.tone ?? 'neutral'} ${isSelected ? 'is-selected' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (lbl.kind === 'unit') {
                        setSelectedUnitId(lbl.id)
                        setSelectedHexKey(key)
                        flyToCoord(lbl.coord, 15)
                      } else {
                        setSelectedUnitId('')
                        setSelectedHexKey(key)
                        flyToCoord(lbl.coord, 15)
                      }
                    }}
                  >
                    {lbl.busy ? <span className="civ-label-pulse" /> : null}
                    <span className="civ-map-label-title">{lbl.title}</span>
                    {lbl.badge ? <span className="civ-map-label-badge">{lbl.badge}</span> : null}
                  </div>
                )
              })}
            </div>
          </>
        )}

        {/* Loading / Error Banner */}
        {loading ? (
          <div className="civ-center-overlay">
            <div className="civ-welcome-card is-compact">
              <div className="civ-welcome-title">正在加载研发图谱…</div>
            </div>
          </div>
        ) : loadError ? (
          <div className="civ-center-overlay">
            <div className="civ-welcome-card is-compact">
              <div className="civ-welcome-title">无法加载沙盘快照</div>
              <p className="civ-welcome-desc">{loadError}</p>
              <button type="button" className="civ-btn civ-btn-gold" onClick={() => void refreshState(true)}>
                重新连接
              </button>
            </div>
          </div>
        ) : null}

        {/* Non-blocking Blank Map Hint Banner (100% open & freeform interactive map!) */}
        {!loading && !loadError && isEmptyWorld && !pendingPlace && !relocating ? (
          <div className="civ-mode-banner">
            <span>🌉 硅谷湾区空白沙盘：从下方 Dock 拖拽或点击「产品/设计/开发/测试/项目」奇观建筑或伟人到任意格子开拓</span>
            <button
              type="button"
              className="civ-mode-banner-btn"
              disabled={Boolean(busyAction)}
              onClick={() => void handleApplyPreset()}
            >
              ✨ 一键示例
            </button>
          </div>
        ) : null}

        {/* Active Click-to-Place / Relocate Mode Banner */}
        {pendingPlace || relocating ? (
          <div className="civ-mode-banner is-active">
            <span>
              {pendingPlace
                ? `🎯 点击地图任意六边形放置「${pendingPlace.label}」（点建筑可直接派工 · Esc 取消）`
                : relocating
                  ? `📍 点击任意目标六边形将「${relocating.title}」搬迁至此（Esc 取消）`
                  : ''}
            </span>
            <button
              type="button"
              className="civ-mode-banner-btn"
              onClick={() => {
                setPendingPlace(null)
                setRelocating(null)
              }}
            >
              取消
            </button>
          </div>
        ) : null}

        {/* Left Collapsible Card: 模块总览 / 待办队列 */}
        {snapshot && !isEmptyWorld ? (
          leftCollapsed ? (
            <button
              type="button"
              className="civ-left-pill"
              onClick={() => setLeftCollapsed(false)}
              title="展开模块总览与待办队列"
            >
              <span>🏛️ 模块 ({snapshot.districts.length})</span>
              <span className="civ-era-dot">·</span>
              <span>待办 ({snapshot.turnQueue.length})</span>
              <span className="civ-chevron">▾</span>
            </button>
          ) : (
            <aside className="civ-card civ-left-card" aria-label="模块总览与待办队列">
              <div className="civ-card-head">
                <span className="civ-card-title">模块总览</span>
                <button
                  type="button"
                  className="civ-icon-btn"
                  onClick={() => setLeftCollapsed(true)}
                  aria-label="收起左侧面板"
                  title="收起以获得完整地图视野"
                >
                  ▴
                </button>
              </div>

              <div className="civ-district-list">
                {snapshot.districts.length === 0 ? (
                  <div className="civ-muted-empty">尚无 #模块 节点</div>
                ) : (
                  snapshot.districts.map((dist) => {
                    const pal = DISTRICT_PALETTE[dist.color] ?? DISTRICT_PALETTE.cobalt
                    const active = selectedNode?.id === dist.id || selectedNode?.domainId === dist.id
                    return (
                      <button
                        key={dist.id}
                        type="button"
                        className={`civ-district-item ${active ? 'is-active' : ''}`}
                        onClick={() => selectAndFlyToCoord(dist.center, dist.id)}
                      >
                        <span className="civ-district-left">
                          <span className="civ-color-dot" style={{ background: pal.badge }} />
                          <span className="civ-district-name">{dist.title}</span>
                          {dist.shielded ? (
                            <span className="civ-shield-mark" title="有已达标质量门禁守护">
                              🛡️
                            </span>
                          ) : null}
                        </span>
                        <span className="civ-district-counts">
                          {dist.activeIncidents > 0 ? (
                            <span className="civ-inc-badge" title={`${dist.activeIncidents} 个活跃缺陷`}>
                              !{dist.activeIncidents}
                            </span>
                          ) : null}
                          <span className="civ-count-num">{dist.nodeCount}</span>
                        </span>
                      </button>
                    )
                  })
                )}
              </div>

              <div className="civ-divider" />

              <div className="civ-subhead">
                <span>待办队列</span>
                <span className="civ-subhead-meta">Top {Math.min(5, snapshot.turnQueue.length)}</span>
              </div>

              <div className="civ-queue-list">
                {snapshot.turnQueue.slice(0, 5).map((act, idx) => {
                  const key = hexKey(act.coord)
                  const isSel = selectedHexKey === key || (act.nodeId && selectedNode?.id === act.nodeId)
                  return (
                    <button
                      key={act.id}
                      type="button"
                      className={`civ-queue-item ${isSel ? 'is-active' : ''}`}
                      onClick={() => selectAndFlyToCoord(act.coord, act.nodeId)}
                    >
                      <div className="civ-queue-row1">
                        <span className="civ-queue-rank">{idx + 1}</span>
                        <span className="civ-queue-ico">{TURN_CATEGORY_ICON[act.category]}</span>
                        <span className="civ-queue-title">{act.title}</span>
                      </div>
                      <div className="civ-queue-reason">{act.reason}</div>
                    </button>
                  )
                })}
              </div>
            </aside>
          )
        ) : null}

        {/* Right Floating Context Card: Agent Unit / Page Node / Empty Tile */}
        {selectedUnit ? (() => {
          const roleMeta = CIV_UNIT_ROLE_META[selectedUnit.role]
          const persona = resolveGreatPerson(selectedUnit.personaId, selectedUnit.role)
          const targetNode = selectedUnit.targetNodeId ? nodeById.get(selectedUnit.targetNodeId) : undefined
          const matchingAction = snapshot?.turnQueue.find((a) => a.dispatch.role === selectedUnit.role)
          const unitElapsed = selectedUnit.telemetry?.startedAt
            ? Math.max(0, Math.floor((nowTick - selectedUnit.telemetry.startedAt) / 1000))
            : selectedUnit.telemetry?.elapsedSec ?? 0
          const stateLabel =
            selectedUnit.state === 'working'
              ? '执行中'
              : selectedUnit.state === 'moving'
                ? '行进中'
                : '待命中'
          const canCreateHere = Boolean(
            selectedTile &&
              !selectedTile.nodeId &&
              !(selectedTile.coord.q === 0 && selectedTile.coord.r === 0),
          )
          return (
            <aside className="civ-card civ-right-card" aria-label="Agent 详情卡">
              <div className="civ-right-head">
                <div className="civ-right-title-wrap">
                  <h3 className="civ-right-title">
                    {roleMeta.emoji} {selectedUnit.title}
                  </h3>
                  <button
                    type="button"
                    className="civ-icon-btn"
                    onClick={() => {
                      setSelectedUnitId('')
                      setSelectedHexKey('')
                    }}
                    aria-label="关闭 Agent 卡片"
                  >
                    ✕
                  </button>
                </div>
                <div className="civ-right-badges-row">
                  <div className="civ-right-pills">
                    <span
                      className={`civ-status-pill ${selectedUnit.state !== 'idle' ? 'is-stage-done' : ''}`}
                    >
                      {persona.professionLabel} · {persona.buildingName} · {stateLabel}
                    </span>
                    <span className="civ-status-pill">
                      坐标 ({selectedUnit.coord.q}, {selectedUnit.coord.r})
                    </span>
                  </div>
                  {selectedUnit.agentId ? (
                    <button
                      type="button"
                      className="civ-open-page-btn"
                      onClick={() => openAgentSession(selectedUnit.agentId || '')}
                    >
                      💬 打开会话
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="civ-persona-meta">
                道具：{persona.propLabel} · {persona.tagline}
              </div>

              <div className="civ-empty-tile-desc">{roleMeta.blurb}</div>

              {targetNode ? (
                <div className="civ-relations">
                  <div className="civ-rel-row">
                    <span className="civ-rel-label">当前目标</span>
                    <span className="civ-rel-colon">:</span>
                    <div className="civ-rel-pills">
                      <button
                        type="button"
                        className="civ-rel-pill is-tone-gold"
                        onClick={() => selectAndFlyToNode(targetNode.id)}
                      >
                        {targetNode.title}
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              {selectedUnit.state !== 'idle' ? (
                <div className="civ-telemetry-strip">
                  <div className="civ-telemetry-left">
                    <span className="civ-telemetry-dot is-live" />
                    <span className="civ-telemetry-text">
                      {selectedUnit.telemetry?.stepSummary ||
                        selectedUnit.telemetry?.toolName ||
                        '正在执行任务'}{' '}
                      · {formatTimer(unitElapsed)}
                    </span>
                  </div>
                </div>
              ) : null}

              {selectedUnit.role === 'scout' ? (
                <button
                  type="button"
                  className="civ-cta-btn is-tone-cobalt"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runDispatch({ action: 'scout', role: 'scout' }, '仓库巡检', selectedUnit.coord)}
                >
                  {busyAction === '仓库巡检' ? '正在派发 Agent…' : '🔭 立即执行仓库巡检'}
                </button>
              ) : matchingAction ? (
                <button
                  type="button"
                  className="civ-cta-btn is-tone-gold"
                  disabled={Boolean(busyAction)}
                  onClick={() =>
                    void runDispatch(matchingAction.dispatch, matchingAction.ctaLabel, matchingAction.coord)
                  }
                >
                  {busyAction === matchingAction.ctaLabel
                    ? '正在派发 Agent…'
                    : `${matchingAction.ctaLabel}：${matchingAction.title}`}
                </button>
              ) : (
                <button
                  type="button"
                  className="civ-cta-btn is-tone-cobalt"
                  onClick={() => setConfigOpen(true)}
                >
                  ⚙️ 配置 {roleMeta.label} 绑定与指令
                </button>
              )}

              <div className="civ-empty-tile-quick">
                {selectedUnit.agentId ? (
                  <button
                    type="button"
                    className="civ-quick-pill"
                    onClick={() => {
                      setRelocating({ kind: 'unit', agentId: selectedUnit.agentId!, title: selectedUnit.title })
                      setPendingPlace(null)
                    }}
                  >
                    📍 搬家（迁移地块）
                  </button>
                ) : null}
                <button
                  type="button"
                  className="civ-quick-pill"
                  onClick={() => setConfigOpen(true)}
                >
                  ⚙️ 角色配置
                </button>
                {canCreateHere && selectedTile ? (
                  <button
                    type="button"
                    className="civ-quick-pill"
                    onClick={() => openCreateModal('work_item', selectedTile.coord)}
                  >
                    + 在此新建建筑
                  </button>
                ) : null}
              </div>

              <div className="civ-empty-tile-desc" style={{ marginTop: 2 }}>
                💡 选中状态可直接点击任意建筑派工开工
              </div>

              {/* Delete Native Agent Unit */}
              <div className="civ-danger-row">
                {confirmDeleteUnitId === selectedUnit.unitId ? (
                  <div className="civ-delete-confirm">
                    <span className="civ-delete-confirm-text">
                      删除后将同步删除对应的 BIU 原生 Agent，确认？
                    </span>
                    <div className="civ-delete-confirm-actions">
                      <button
                        type="button"
                        className="civ-delete-btn is-confirm"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handleDeleteUnit(selectedUnit)}
                      >
                        {busyAction === '删除小人' ? '删除中…' : '确认删除'}
                      </button>
                      <button
                        type="button"
                        className="civ-delete-cancel-btn"
                        disabled={Boolean(busyAction)}
                        onClick={() => setConfirmDeleteUnitId('')}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="civ-delete-btn"
                    disabled={Boolean(busyAction)}
                    onClick={() => setConfirmDeleteUnitId(selectedUnit.unitId)}
                  >
                    🗑️ 删除小人（删除原生 Agent）
                  </button>
                )}
              </div>
            </aside>
          )
        })() : selectedNode ? (
          <aside className="civ-card civ-right-card" aria-label="Page 上下文卡">
            <div className="civ-right-head">
              <div className="civ-right-title-wrap">
                <h3 className="civ-right-title">{selectedNode.title}</h3>
                <button
                  type="button"
                  className="civ-icon-btn"
                  onClick={() => setSelectedHexKey('')}
                  aria-label="关闭上下文卡"
                >
                  ✕
                </button>
              </div>
              <div className="civ-right-badges-row">
                <div className="civ-right-pills">
                  {selectedNode.buildingStyle ? (() => {
                    const wonder = WONDER_BUILDING_META[selectedNode.buildingStyle]
                    return (
                      <span
                        className="civ-status-pill civ-prof-badge"
                        style={{
                          borderColor: `${wonder.flagColor}bb`,
                          background: `${wonder.flagColor}2e`,
                        }}
                      >
                        {wonder.professionLabel} · {wonder.wonderName}
                      </span>
                    )
                  })() : null}
                  <span
                    className={`civ-status-pill is-kind-${selectedNode.kind} is-stage-${selectedNode.stage}`}
                  >
                    {selectedNode.kind === 'incident' || selectedNode.kind === 'work_item'
                      ? `${selectedNode.priority} `
                      : ''}
                    {KIND_LABEL[selectedNode.kind]}
                    {selectedNode.blockingIds.length > 0
                      ? ` · 阻塞 ${selectedNode.blockingIds.length} 项`
                      : ` · ${selectedNode.statusText || STAGE_LABEL[selectedNode.stage]}`}
                  </span>
                  {selectedNode.fused ? <span className="civ-status-pill is-fused">已熔断</span> : null}
                </div>
                <button
                  type="button"
                  className="civ-open-page-btn"
                  onClick={() => revealRecordInWorkbench(selectedNode.collection, selectedNode.recordId)}
                >
                  📄 打开源 Page
                </button>
              </div>
            </div>

            {/* Native BIU ref / multi-ref Relation Pills */}
            {relationRows.length > 0 ? (
              <div className="civ-relations">
                {relationRows.map((row) => (
                  <div key={row.label} className="civ-rel-row">
                    <span className="civ-rel-label">{row.label}</span>
                    <span className="civ-rel-colon">:</span>
                    <div className="civ-rel-pills">
                      {row.nodes.map((target) => (
                        <button
                          key={target.id}
                          type="button"
                          className={`civ-rel-pill is-tone-${row.tone}`}
                          onClick={() => selectAndFlyToNode(target.id)}
                          title={`点击飞往「${target.title}」`}
                        >
                          {target.title}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}

            {/* Domain details */}
            {selectedNode.kind === 'domain' && selectedNode.codeDir ? (
              <div className="civ-meta-box">
                <span className="civ-meta-key">代码目录</span>
                <code className="civ-code-inline">{selectedNode.codeDir}</code>
              </div>
            ) : null}

            {/* Milestone progress */}
            {selectedNode.kind === 'milestone' ? (
              <div className="civ-meta-box">
                <div className="civ-progress-head">
                  <span>里程碑进度</span>
                  <strong>{Math.round(selectedNode.progress * 100)}%</strong>
                </div>
                <div className="civ-progress-track">
                  <div
                    className="civ-progress-fill"
                    style={{ width: `${clamp(Math.round(selectedNode.progress * 100), 0, 100)}%` }}
                  />
                </div>
                {selectedNode.targetDate ? (
                  <div className="civ-meta-sub">目标日期：{selectedNode.targetDate}</div>
                ) : null}
              </div>
            ) : null}

            {/* Quality Gate telemetry + mini sparkline */}
            {selectedNode.kind === 'quality_gate' && selectedNode.gate ? (
              <div className="civ-gate-box">
                <div className="civ-gate-top">
                  <div>
                    <div className="civ-gate-metric">{selectedNode.gate.metric || '质量指标'}</div>
                    <div className="civ-gate-vals">
                      <strong>{selectedNode.gate.latest ?? '—'}</strong>
                      <span className="civ-gate-sep">/</span>
                      <span>阈值 {selectedNode.gate.threshold ?? '—'}</span>
                    </div>
                  </div>
                  <span
                    className={`civ-gate-status ${
                      selectedNode.gate.passed === true
                        ? 'is-pass'
                        : selectedNode.gate.passed === false
                          ? 'is-fail'
                          : ''
                    }`}
                  >
                    {selectedNode.gate.passed === true
                      ? '已达标'
                      : selectedNode.gate.passed === false
                        ? '未达标'
                        : '未运行'}
                  </span>
                </div>
                {selectedNode.gate.history.length >= 2 ? (
                  <GateSparkline
                    history={selectedNode.gate.history}
                    threshold={selectedNode.gate.threshold}
                    passed={selectedNode.gate.passed}
                  />
                ) : null}
                {selectedNode.gate.command ? (
                  <code className="civ-code-block">{selectedNode.gate.command}</code>
                ) : null}
              </div>
            ) : null}

            {/* Failure summary */}
            {selectedNode.failureSummary ? (
              <div className="civ-failure-box">{selectedNode.failureSummary}</div>
            ) : null}

            {/* Active Agent Telemetry Strip */}
            {activeUnitOnSelected || selectedNode.busy || selectedNode.sessionId ? (
              <div className="civ-telemetry-strip">
                <div className="civ-telemetry-left">
                  <span className={`civ-telemetry-dot ${activeUnitOnSelected || selectedNode.busy ? 'is-live' : ''}`} />
                  <span className="civ-telemetry-text">
                    {activeUnitOnSelected
                      ? `${CIV_UNIT_ROLE_META[activeUnitOnSelected.role].label} ${
                          activeUnitOnSelected.telemetry?.stepSummary ||
                          activeUnitOnSelected.telemetry?.toolName ||
                          '正在执行'
                        } · ${formatTimer(selectedUnitElapsed)}`
                      : selectedNode.busy
                        ? 'Agent 正在执行中…'
                        : '已关联 Agent 会话'}
                  </span>
                </div>
                {selectedNode.sessionId ? (
                  <button
                    type="button"
                    className="civ-session-btn"
                    onClick={() => openAgentSession(selectedNode.sessionId || '')}
                  >
                    💬 会话
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* Primary Dignified CTA Button */}
            {selectedCta ? (
              <button
                type="button"
                className={`civ-cta-btn is-tone-${selectedCta.tone}`}
                disabled={Boolean(busyAction)}
                onClick={() =>
                  void runDispatch(
                    selectedCta.request,
                    selectedCta.label,
                    selectedTile?.coord,
                  )
                }
              >
                {busyAction === selectedCta.label ? '正在派发 Agent…' : selectedCta.label}
              </button>
            ) : null}

            {/* Quick Manual Status Advance */}
            {getQuickStatusChoices(selectedNode).length > 0 ? (
              <div className="civ-quick-status">
                <span className="civ-quick-label">快捷推进</span>
                <div className="civ-quick-pills">
                  {getQuickStatusChoices(selectedNode).map((st) => {
                    const isCurrent = selectedNode.statusText === st
                    return (
                      <button
                        key={st}
                        type="button"
                        className={`civ-quick-pill ${isCurrent ? 'is-current' : ''}`}
                        disabled={isCurrent || Boolean(busyAction)}
                        onClick={() => void handleQuickStatus(selectedNode, st)}
                      >
                        {st}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {/* Appearance Customization (Building Style & Tile Color -> Synced to BIU Super-Tag) */}
            <div className="civ-appearance-box">
              <div className="civ-appearance-row">
                <span className="civ-quick-label">
                  {selectedNode.kind === 'milestone' ? '地标样式' : '建筑样式'}
                </span>
                <div className="civ-quick-pills">
                  {selectedNode.kind === 'milestone'
                    ? (
                        [
                          ['obelisk', '尖碑'],
                          ['temple', '圣殿'],
                          ['lighthouse', '灯塔'],
                        ] as const
                      ).map(([key, label]) => {
                        const isCur = (selectedNode.wonderStyle ?? 'obelisk') === key
                        return (
                          <button
                            key={key}
                            type="button"
                            className={`civ-quick-pill ${isCur ? 'is-current' : ''}`}
                            disabled={isCur || Boolean(busyAction)}
                            onClick={() =>
                              void handleAppearanceUpdate(selectedNode, { 奇观形态: label }, `地标样式（${label}）`)
                            }
                          >
                            {label}
                          </button>
                        )
                      })
                    : BUILDING_STYLE_LABELS.map((label) => {
                        const curLabel = selectedNode.buildingStyle
                          ? BUILDING_STYLE_META[selectedNode.buildingStyle].label
                          : ''
                        const isCur = curLabel === label
                        return (
                          <button
                            key={label}
                            type="button"
                            className={`civ-quick-pill ${isCur ? 'is-current' : ''}`}
                            disabled={isCur || Boolean(busyAction)}
                            onClick={() =>
                              void handleAppearanceUpdate(selectedNode, { 建筑样式: label }, `建筑样式（${label}）`)
                            }
                          >
                            {label}
                          </button>
                        )
                      })}
                </div>
              </div>

              <div className="civ-appearance-row">
                <span className="civ-quick-label">地块颜色</span>
                <div className="civ-color-swatch-row">
                  {(Object.keys(TILE_COLOR_PALETTE) as TileColorKey[]).map((key) => {
                    const item = TILE_COLOR_PALETTE[key]
                    const curKey: TileColorKey = selectedNode.tileColor ?? 'default'
                    const isCur = curKey === key
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`civ-color-swatch ${isCur ? 'is-active' : ''}`}
                        disabled={isCur || Boolean(busyAction)}
                        title={item.label}
                        onClick={() =>
                          void handleAppearanceUpdate(selectedNode, { 地块颜色: item.label }, `地块颜色（${item.label}）`)
                        }
                      >
                        <span
                          className="civ-color-swatch-dot"
                          style={{
                            background:
                              item.hex || 'linear-gradient(135deg, #94a856 50%, #d8b65a 50%)',
                          }}
                        />
                        <span>{item.label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {selectedNode.kind === 'domain' ? (
                <div className="civ-appearance-row">
                  <span className="civ-quick-label">模块色系</span>
                  <div className="civ-color-swatch-row">
                    {(Object.keys(DISTRICT_PALETTE) as DistrictColorKey[]).map((key) => {
                      const pal = DISTRICT_PALETTE[key]
                      const isCur = (selectedNode.districtColor ?? 'cobalt') === key
                      return (
                        <button
                          key={key}
                          type="button"
                          className={`civ-color-swatch ${isCur ? 'is-active' : ''}`}
                          disabled={isCur || Boolean(busyAction)}
                          onClick={() =>
                            void handleAppearanceUpdate(selectedNode, { 城区色系: pal.label }, `模块色系（${pal.label}）`)
                          }
                        >
                          <span className="civ-color-swatch-dot" style={{ background: pal.badge }} />
                          <span>{pal.label}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              ) : null}
            </div>

            {/* Child Pages Container (原生 parentId 子 Page 树) */}
            <div className="civ-children-box">
              <div className="civ-children-head">
                <span>📦 子 Page 容器</span>
                <span className="civ-children-count">
                  {selectedNode.doneChildCount ?? 0}/{selectedNode.childCount ?? 0}
                </span>
              </div>
              {selectedNode.children && selectedNode.children.length > 0 ? (
                <div className="civ-children-list">
                  {selectedNode.children.map((child) => (
                    <button
                      key={child.id}
                      type="button"
                      className={`civ-child-item ${child.done ? 'is-done' : ''}`}
                      onClick={() => revealRecordInWorkbench('/pages', child.recordId)}
                      title={`打开子 Page「${child.title}」`}
                    >
                      <span className="civ-child-check">{child.done ? '✅' : '○'}</span>
                      <span className="civ-child-title">{child.title}</span>
                      {child.statusText ? (
                        <span className="civ-child-status">{child.statusText}</span>
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="civ-children-empty">暂无子 Page，可在下方直接新建挂载</div>
              )}
              <form
                className="civ-child-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void handleCreateChildPage(selectedNode)
                }}
              >
                <input
                  type="text"
                  className="civ-child-input"
                  placeholder="+ 新建子 Page 标题…"
                  value={newChildTitle}
                  disabled={Boolean(busyAction)}
                  onChange={(e) => setNewChildTitle(e.target.value)}
                />
                <button
                  type="submit"
                  className="civ-child-add-btn"
                  disabled={!newChildTitle.trim() || Boolean(busyAction)}
                >
                  {busyAction === '新建子Page' ? '…' : '+ 添加'}
                </button>
              </form>
            </div>

            {/* Relocate, Unpin (Keep Source Page) & Delete Node (Move Source Page to Trash) */}
            <div className="civ-danger-row">
              <div className="civ-danger-actions-row">
                <button
                  type="button"
                  className="civ-quick-pill"
                  disabled={Boolean(busyAction)}
                  onClick={() => {
                    setRelocating({ kind: 'node', nodeId: selectedNode.id, title: selectedNode.title })
                    setPendingPlace(null)
                  }}
                >
                  📍 搬家
                </button>
                <button
                  type="button"
                  className="civ-unpin-btn"
                  disabled={Boolean(busyAction)}
                  onClick={() => void handleUnpinNode(selectedNode)}
                  title="仅从 3D 沙盘移出腾出地块，保留源 BIU Page"
                >
                  {busyAction === '移出沙盘' ? '移出中…' : '📤 移出沙盘（保留源 Page）'}
                </button>
              </div>
              {confirmDeleteNodeId === selectedNode.id ? (
                <div className="civ-delete-confirm">
                  <span className="civ-delete-confirm-text">
                    删除后对应源 Page 将移入回收站，确认？
                  </span>
                  <div className="civ-delete-confirm-actions">
                    <button
                      type="button"
                      className="civ-delete-btn is-confirm"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleDeleteNode(selectedNode)}
                    >
                      {busyAction === '删除节点' ? '删除中…' : '确认删除'}
                    </button>
                    <button
                      type="button"
                      className="civ-delete-cancel-btn"
                      disabled={Boolean(busyAction)}
                      onClick={() => setConfirmDeleteNodeId('')}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="civ-delete-btn"
                  disabled={Boolean(busyAction)}
                  onClick={() => setConfirmDeleteNodeId(selectedNode.id)}
                  title="删除该建筑并同步将源 BIU Page 移入回收站"
                >
                  🗑️ 删除建筑（删除源 Page）
                </button>
              )}
            </div>
          </aside>
        ) : selectedHexKey && !pickingTileForCreate ? (() => {
          const [sq, sr] = selectedHexKey.split(',').map(Number)
          const selCoord: HexCoord = { q: Number.isFinite(sq) ? sq : 0, r: Number.isFinite(sr) ? sr : 0 }
          return (
          <aside className="civ-card civ-right-card civ-empty-tile-card" aria-label="空闲地块操作卡">
            <div className="civ-right-head">
              <div className="civ-right-title-wrap">
                <h3 className="civ-right-title">
                  开拓地块 ({selCoord.q}, {selCoord.r})
                </h3>
                <button
                  type="button"
                  className="civ-icon-btn"
                  onClick={() => setSelectedHexKey('')}
                  aria-label="关闭地块卡片"
                >
                  ✕
                </button>
              </div>
              <div className="civ-right-pills">
                <span className="civ-status-pill">
                  {selectedTile ? BIOME_LABEL[selectedTile.biome] : '蓝图空地'}
                </span>
                {selectedTile?.domainId && nodeById.get(selectedTile.domainId) ? (
                  <span className="civ-status-pill">
                    归属：{nodeById.get(selectedTile.domainId)?.title}
                  </span>
                ) : null}
              </div>
            </div>

            <div className="civ-empty-tile-desc">
              落位建筑或原生 Agent 后，该坐标将自动开垦为夜间硅谷园区地块并持久化。
            </div>

            <button
              type="button"
              className="civ-cta-btn is-tone-gold"
              onClick={() => openCreateModal('work_item', selCoord)}
            >
              + 在此建造新建筑（原生 Page）
            </button>

            <div className="civ-empty-tile-quick">
              {(
                [
                  ['domain', '#产品', '#E5BE5C'],
                  ['incident', '#设计', '#E06D53'],
                  ['work_item', '#开发', '#3B82F6'],
                  ['quality_gate', '#测试', '#3BA676'],
                  ['milestone', '#项目', '#8B5CF6'],
                ] as const
              ).map(([k, lbl, col]) => (
                <button
                  key={k}
                  type="button"
                  className="civ-quick-pill"
                  style={{ borderColor: `${col}88` }}
                  onClick={() => openCreateModal(k, selCoord)}
                >
                  + {lbl}
                </button>
              ))}
            </div>
          </aside>
          )
        })() : null}

        {/* Bottom Floating Creation Dock (Buildings + Native Agents, Drag-to-Map & Click-to-Place) */}
        {snapshot && !webglUnavailable ? (
          <div className="civ-bottom-dock" aria-label="建造与小人 Dock">
            {dockPopover ? (
              <div className="civ-dock-popover">
                <div className="civ-dock-popover-head">
                  <span>{dockPopover === 'pages' ? '选择已有 BIU Page 放置到地图' : '选择已有原生 Agent 放置到地图'}</span>
                  <button type="button" className="civ-icon-btn" onClick={() => setDockPopover(null)}>
                    ✕
                  </button>
                </div>
                <div className="civ-dock-popover-list">
                  {dockPopover === 'pages' ? (
                    pickables.pages.length > 0 ? (
                      pickables.pages.map((pg) => (
                        <button
                          key={pg.id}
                          type="button"
                          className="civ-dock-popover-item"
                          onClick={() => {
                            const payload: DockPlacePayload = {
                              kind: 'existing_page',
                              page: pg,
                              label: pg.title,
                              emoji: '📄',
                              accent: '#d9b562',
                            }
                            setPendingPlace(payload)
                            setDockPopover(null)
                          }}
                        >
                          <span>📄 {pg.title}</span>
                          <span className="civ-dock-popover-sub">{pg.recordId}</span>
                        </button>
                      ))
                    ) : (
                      <div className="civ-dock-popover-empty">暂无未放置的 BIU Page</div>
                    )
                  ) : pickables.agents.length > 0 ? (
                    pickables.agents.map((ag) => (
                      <button
                        key={ag.id}
                        type="button"
                        className="civ-dock-popover-item"
                        onClick={() => {
                          const payload: DockPlacePayload = {
                            kind: 'existing_agent',
                            agent: ag,
                            role: 'builder',
                            label: ag.title,
                            emoji: '🤖',
                            accent: ROLE_MOTIF_COLOR.builder.light,
                          }
                          setPendingPlace(payload)
                          setDockPopover(null)
                        }}
                      >
                        <span>🤖 {ag.title}</span>
                        <span className="civ-dock-popover-sub">{ag.busy ? '忙碌' : '空闲'}</span>
                      </button>
                    ))
                  ) : (
                    <div className="civ-dock-popover-empty">暂无未放置的原生 Agent</div>
                  )}
                </div>
              </div>
            ) : dockRosterRole ? (() => {
              const roleMeta = CIV_UNIT_ROLE_META[dockRosterRole]
              const wonderMeta = WONDER_BUILDING_META[ROLE_BUILDING_STYLE[dockRosterRole]]
              const rosterPeople: GreatPersonSpec[] = getGreatPeopleByRole(dockRosterRole)
              return (
                <div
                  ref={rosterPopoverElRef}
                  className="civ-dock-popover civ-dock-roster-popover"
                >
                  <div className="civ-dock-popover-head">
                    <span>
                      {roleMeta.emoji} {wonderMeta.professionLabel} · {wonderMeta.wonderName}（选择专家）
                    </span>
                    <button type="button" className="civ-icon-btn" onClick={() => setDockRosterRole(null)}>
                      ✕
                    </button>
                  </div>
                  <div className="civ-dock-popover-list">
                    {rosterPeople.map((gp) => {
                      const accent = gp.visual.accentColor || ROLE_MOTIF_COLOR[gp.role].light
                      const profAccent = wonderMeta.flagColor || ROLE_MOTIF_COLOR[gp.role].light
                      const payload: DockPlacePayload = {
                        kind: 'agent',
                        role: gp.role,
                        personaId: gp.id,
                        label: gp.name,
                        emoji: roleMeta.emoji,
                        accent,
                      }
                      const isActive = pendingPlace?.kind === 'agent' && pendingPlace.personaId === gp.id
                      return (
                        <button
                          key={gp.id}
                          type="button"
                          className={`civ-dock-popover-item civ-dock-roster-item ${isActive ? 'is-active' : ''}`}
                          title={`拖拽或点击放置「${gp.name}」（${gp.propLabel}）`}
                          onPointerDown={(e) => startDockDrag(payload, e)}
                        >
                          <div className="civ-dock-roster-top">
                            <span className="civ-dock-roster-name-wrap">
                              <span className="civ-dock-dot" style={{ background: accent }} />
                              <span
                                className="civ-dock-prof-pill"
                                style={{
                                  borderColor: `${profAccent}aa`,
                                  background: `${profAccent}30`,
                                }}
                              >
                                {gp.professionLabel}
                              </span>
                              <span className="civ-dock-roster-name">{gp.name}</span>
                            </span>
                            <span className="civ-dock-roster-prop">{gp.propLabel}</span>
                          </div>
                          <div className="civ-dock-roster-tagline">{gp.tagline}</div>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )
            })() : null}

            <div className="civ-dock-bar">
              <div className="civ-dock-group">
                <span className="civ-dock-group-label">建筑</span>
                {CIV_ROLES.map((role) => {
                  const style = ROLE_BUILDING_STYLE[role]
                  const wonderMeta = WONDER_BUILDING_META[style]
                  const roleMeta = CIV_UNIT_ROLE_META[role]
                  const accent = wonderMeta.flagColor || ROLE_MOTIF_COLOR[role].light
                  const payload: DockPlacePayload = {
                    kind: 'building',
                    style,
                    label: wonderMeta.wonderName,
                    emoji: roleMeta.emoji,
                    accent,
                  }
                  const isActive = pendingPlace?.kind === 'building' && pendingPlace.style === style
                  return (
                    <button
                      key={style}
                      type="button"
                      className={`civ-dock-item ${isActive ? 'is-active' : ''}`}
                      title={`拖拽或点击放置「${wonderMeta.wonderName} · ${wonderMeta.subtitle}」（1:1 关联${wonderMeta.professionLabel}）`}
                      onPointerDown={(e) => startDockDrag(payload, e)}
                    >
                      <span
                        className="civ-dock-prof-pill"
                        style={{
                          borderColor: `${accent}aa`,
                          background: `${accent}30`,
                        }}
                      >
                        {wonderMeta.professionLabel}
                      </span>
                      <span className="civ-dock-item-name">{wonderMeta.wonderName}</span>
                    </button>
                  )
                })}
                <button
                  type="button"
                  className={`civ-dock-item is-ghost ${dockPopover === 'pages' ? 'is-active' : ''}`}
                  onClick={() => void openDockPopover('pages')}
                  title="将已有 BIU Page 放置到地图"
                >
                  +已有Page
                </button>
              </div>

              <div className="civ-dock-divider" />

              <div className="civ-dock-group">
                <span className="civ-dock-group-label">专家</span>
                {CIV_ROLES.map((role) => {
                  const roleMeta = CIV_UNIT_ROLE_META[role]
                  const wonderMeta = WONDER_BUILDING_META[ROLE_BUILDING_STYLE[role]]
                  const flagship = getDefaultGreatPerson(role)
                  const profAccent = wonderMeta.flagColor || ROLE_MOTIF_COLOR[role].light
                  const accent = flagship.visual.accentColor || profAccent
                  const payload: DockPlacePayload = {
                    kind: 'agent',
                    role,
                    personaId: flagship.id,
                    label: flagship.name,
                    emoji: roleMeta.emoji,
                    accent,
                  }
                  const isActive =
                    pendingPlace?.kind === 'agent' &&
                    pendingPlace.role === role &&
                    (!pendingPlace.personaId || pendingPlace.personaId === flagship.id)
                  const isRosterOpen = dockRosterRole === role
                  return (
                    <div key={role} className="civ-dock-split">
                      <button
                        type="button"
                        className={`civ-dock-item civ-dock-split-main ${isActive ? 'is-active' : ''}`}
                        title={`拖拽或点击放置「${flagship.name}」（${flagship.professionLabel} · ${flagship.tagline}）；拖到建筑上立即开工`}
                        onPointerDown={(e) => startDockDrag(payload, e)}
                      >
                        <span
                          className="civ-dock-prof-pill"
                          style={{
                            borderColor: `${profAccent}aa`,
                            background: `${profAccent}30`,
                          }}
                        >
                          {flagship.professionLabel}
                        </span>
                        <span className="civ-dock-item-name">{flagship.name}</span>
                      </button>
                      <button
                        type="button"
                        className={`civ-dock-caret ${isRosterOpen ? 'is-active' : ''}`}
                        aria-label={`展开${flagship.professionLabel}专家库`}
                        title={`展开全部 5 位${flagship.professionLabel}专家`}
                        onClick={() => {
                          setDockPopover(null)
                          setDockRosterRole((cur) => (cur === role ? null : role))
                        }}
                      >
                        ▾
                      </button>
                    </div>
                  )
                })}
                <button
                  type="button"
                  className={`civ-dock-item is-ghost ${dockPopover === 'agents' ? 'is-active' : ''}`}
                  onClick={() => void openDockPopover('agents')}
                  title="放置已有 BIU 原生 Agent"
                >
                  +已有Agent
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* Zero-Re-Render Floating Ghost Pill (driven directly via DOM ref on pointermove) */}
        {dockDrag ? (
          <div
            ref={dragGhostElRef}
            className="civ-drag-ghost"
            style={{
              left: 0,
              top: 0,
              opacity: 0,
              borderColor: dockDrag.payload.accent,
              transform: `translate3d(${dockDragPosRef.current.x}px, ${dockDragPosRef.current.y}px, 0) translate(-50%, -135%)`,
            }}
          >
            <span>{dockDrag.payload.emoji}</span>
            <span>{dockDrag.payload.label}</span>
            <span ref={dragGhostCoordElRef} className="civ-drag-ghost-coord" />
          </div>
        ) : null}

        {/* Right-Side Compact Event Alert Bubbles (Left-click fly, Right-click dismiss) */}
        {!webglUnavailable && eventAlerts.length > 0 && !selectedNode && !selectedUnit && !selectedHexKey ? (
          <div className="civ-alert-stack" aria-label="实时事件提醒">
            {eventAlerts.map((alert) => (
              <button
                key={alert.id}
                type="button"
                className={`civ-alert-bubble is-tone-${alert.tone}`}
                title="左键直达现场 · 右键标记已读"
                onClick={() => {
                  if (alert.nodeId) {
                    selectAndFlyToNode(alert.nodeId)
                  } else if (alert.unitId && alert.coord) {
                    setSelectedUnitId(alert.unitId)
                    setSelectedHexKey(hexKey(alert.coord))
                    flyToCoord(alert.coord, 15)
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setDismissedAlertIds((prev) => ({ ...prev, [alert.id]: true }))
                }}
              >
                <span className="civ-alert-ico">{alert.icon}</span>
                <span className="civ-alert-body">
                  <span className="civ-alert-title">{alert.title}</span>
                  <span className="civ-alert-sub">{alert.sub}</span>
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {/* Bottom-Left 3D View Filter Bar (默认视图 / 阻塞与告警 / 并发负载 / 研发链路) */}
        {snapshot && !webglUnavailable ? (
          <div className="civ-filter-bar" role="group" aria-label="3D 视图滤镜">
            {VIEW_FILTER_ITEMS.map((item) => {
              const active = viewFilter === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`civ-filter-pill ${active ? 'is-active' : ''}`}
                  style={
                    active
                      ? { borderColor: item.accent, background: `${item.accent}28`, color: '#f8fafc' }
                      : undefined
                  }
                  onClick={() => setViewFilter(item.id)}
                >
                  <span>{item.icon}</span>
                  <span>{item.label}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        {/* Bottom-Right Stage Snapshot Archive Button («📸 归档本轮快照») */}
        {snapshot ? (
          <div className="civ-turn-dock">
            <button
              type="button"
              className={`civ-snapshot-btn ${busyAction === '归档快照' ? 'is-busy' : ''}`}
              disabled={Boolean(busyAction)}
              onClick={() => void handleArchiveSnapshot()}
              title="冻结当前沙盘指标，自动生成一篇 #项目 阶段总结快照 Page"
            >
              <span className="civ-snapshot-ico">📸</span>
              <span className="civ-snapshot-text">
                {busyAction === '归档快照' ? '正在归档快照…' : '归档本轮快照'}
              </span>
            </button>
          </div>
        ) : null}

        {/* Night Mode Toast with Optional Session / Snapshot Page Link */}
        {toast ? (
          <div className={`civ-toast is-tone-${toast.tone}`} role="status">
            <span>{toast.text}</span>
            {toast.recordLink ? (
              <button
                type="button"
                className="civ-toast-link"
                onClick={() =>
                  revealRecordInWorkbench(toast.recordLink!.collection, toast.recordLink!.recordId)
                }
              >
                {toast.recordLink.label || '打开 Page'}
              </button>
            ) : null}
            {toast.sessionId ? (
              <button
                type="button"
                className="civ-toast-link"
                onClick={() => openAgentSession(toast.sessionId || '')}
              >
                查看会话
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Global Monitor Modal/Drawer (3 Tabs: 任务与建筑总览 / Agent 运行监控 / 阶段快照趋势) */}
        {monitorOpen && snapshot ? (
          <div className="civ-modal-backdrop" onClick={() => setMonitorOpen(false)}>
            <div
              className="civ-monitor-modal"
              role="dialog"
              aria-label="全局研发监控面板"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="civ-monitor-head">
                <div className="civ-monitor-title-row">
                  <h3>📊 全局监控面板</h3>
                  <div className="civ-monitor-tabs" role="tablist">
                    {(
                      [
                        ['tasks', `任务与建筑总览 (${snapshot.graph.nodes.length})`],
                        ['agents', `Agent 运行监控 (${snapshot.units.length})`],
                        ['snapshots', `阶段快照趋势 (${snapshot.snapshotHistory?.length ?? 0})`],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        aria-selected={monitorTab === id}
                        className={`civ-monitor-tab ${monitorTab === id ? 'is-active' : ''}`}
                        onClick={() => setMonitorTab(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <button
                  type="button"
                  className="civ-icon-btn"
                  onClick={() => setMonitorOpen(false)}
                  aria-label="关闭全局监控"
                >
                  ✕
                </button>
              </div>

              <div className="civ-monitor-body">
                {monitorTab === 'tasks' ? (() => {
                  const statusChoices = ['all', 'active', 'verifying', 'blocked', 'done', 'backlog'] as const
                  const statusLabels: Record<(typeof statusChoices)[number], string> = {
                    all: '全部',
                    active: '进行中',
                    verifying: '待验收',
                    blocked: '阻塞',
                    done: '已完成',
                    backlog: '待开始',
                  }
                  const filteredNodes = snapshot.graph.nodes.filter((n) =>
                    monitorStatusFilter === 'all' ? true : n.stage === monitorStatusFilter,
                  )
                  return (
                    <div className="civ-monitor-pane">
                      <div className="civ-monitor-filter-row">
                        {statusChoices.map((st) => (
                          <button
                            key={st}
                            type="button"
                            className={`civ-quick-pill ${monitorStatusFilter === st ? 'is-current' : ''}`}
                            onClick={() => setMonitorStatusFilter(st)}
                          >
                            {statusLabels[st]}
                          </button>
                        ))}
                      </div>
                      {filteredNodes.length === 0 ? (
                        <div className="civ-monitor-empty">当前筛选条件下暂无沙盘建筑</div>
                      ) : (
                        <div className="civ-monitor-list">
                          {filteredNodes.map((node) => {
                            const tagColor = TAG_COLOR_BY_KIND[node.kind]
                            const assignedUnit = snapshot.units.find((u) => u.targetNodeId === node.id)
                            return (
                              <button
                                key={node.id}
                                type="button"
                                className="civ-monitor-row"
                                onClick={() => {
                                  selectAndFlyToNode(node.id)
                                  setMonitorOpen(false)
                                }}
                              >
                                <span
                                  className="civ-monitor-badge"
                                  style={{ borderColor: `${tagColor}aa`, background: `${tagColor}28`, color: tagColor }}
                                >
                                  #{KIND_LABEL[node.kind]}
                                </span>
                                <span className="civ-monitor-row-title">{node.title}</span>
                                {(node.childCount ?? 0) > 0 ? (
                                  <span className="civ-monitor-chip">
                                    子页 {node.doneChildCount ?? 0}/{node.childCount}
                                  </span>
                                ) : null}
                                {assignedUnit ? (
                                  <span className="civ-monitor-chip is-agent">
                                    {CIV_UNIT_ROLE_META[assignedUnit.role].emoji} {assignedUnit.title}
                                  </span>
                                ) : null}
                                <span className={`civ-status-pill is-stage-${node.stage}`}>
                                  {node.statusText || STAGE_LABEL[node.stage]}
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })() : monitorTab === 'agents' ? (
                  <div className="civ-monitor-pane">
                    {snapshot.units.length === 0 ? (
                      <div className="civ-monitor-empty">沙盘暂无在场 Agent，可从底部 Dock 拖入专家</div>
                    ) : (
                      <div className="civ-monitor-list">
                        {snapshot.units.map((unit) => {
                          const persona = resolveGreatPerson(unit.personaId, unit.role)
                          const wonderMeta = WONDER_BUILDING_META[ROLE_BUILDING_STYLE[unit.role]]
                          const elapsed = unit.telemetry?.startedAt
                            ? Math.max(0, Math.floor((nowTick - unit.telemetry.startedAt) / 1000))
                            : unit.telemetry?.elapsedSec ?? 0
                          const target = unit.targetNodeId ? nodeById.get(unit.targetNodeId) : undefined
                          return (
                            <div key={unit.unitId} className="civ-monitor-agent-row">
                              <button
                                type="button"
                                className="civ-monitor-agent-main"
                                onClick={() => {
                                  setSelectedUnitId(unit.unitId)
                                  setSelectedHexKey(hexKey(unit.coord))
                                  flyToCoord(unit.coord, 15)
                                  setMonitorOpen(false)
                                }}
                              >
                                <span
                                  className="civ-monitor-badge"
                                  style={{
                                    borderColor: `${wonderMeta.flagColor}aa`,
                                    background: `${wonderMeta.flagColor}28`,
                                    color: wonderMeta.flagColor,
                                  }}
                                >
                                  {persona.professionLabel}
                                </span>
                                <span className="civ-monitor-row-title">{unit.title}</span>
                                <span className="civ-monitor-chip">
                                  {unit.state === 'idle'
                                    ? '待命中'
                                    : `${unit.telemetry?.stepSummary || unit.telemetry?.toolName || '执行中'} · ${formatTimer(elapsed)}`}
                                </span>
                                {target ? (
                                  <span className="civ-monitor-chip">→ {target.title}</span>
                                ) : null}
                              </button>
                              {unit.agentId ? (
                                <button
                                  type="button"
                                  className="civ-session-btn"
                                  onClick={() => openAgentSession(unit.agentId || '')}
                                >
                                  💬 会话
                                </button>
                              ) : null}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                ) : (() => {
                  const history = [...(snapshot.snapshotHistory ?? [])].sort((a, b) => b.at - a.at)
                  return (
                    <div className="civ-monitor-pane">
                      <div className="civ-monitor-snap-top">
                        <SnapshotTrendSparkline history={history} />
                        <button
                          type="button"
                          className="civ-tool-btn is-gold"
                          disabled={Boolean(busyAction)}
                          onClick={() => void handleArchiveSnapshot()}
                        >
                          📸 立即归档快照
                        </button>
                      </div>
                      {history.length === 0 ? (
                        <div className="civ-monitor-empty">尚无阶段快照记录，点击右下角「📸 归档本轮快照」生成首份阶段总结</div>
                      ) : (
                        <div className="civ-monitor-list">
                          {history.map((entry) => {
                            const recId = entry.nodeId.includes(':')
                              ? entry.nodeId.split(':').slice(1).join(':')
                              : entry.nodeId
                            return (
                              <div key={entry.id} className="civ-monitor-agent-row">
                                <div className="civ-monitor-snap-info">
                                  <div className="civ-monitor-snap-title">
                                    <span className="civ-monitor-badge" style={{ borderColor: '#8B5CF6aa', background: '#8B5CF628', color: '#c4b5fd' }}>
                                      #项目
                                    </span>
                                    <span>{entry.title}</span>
                                    <span className="civ-monitor-snap-time">{formatSnapshotTime(entry.at)}</span>
                                  </div>
                                  <div className="civ-monitor-snap-metrics">
                                    <span>完工 {entry.doneNodes}/{entry.totalNodes}</span>
                                    <span>进行中 {entry.activeNodes}</span>
                                    <span>阻塞 {entry.blockedNodes}</span>
                                    <span>测试通过率 {entry.gatePassRate}%</span>
                                    <span>活跃 Agent {entry.activeAgents}</span>
                                  </div>
                                </div>
                                {recId ? (
                                  <button
                                    type="button"
                                    className="civ-open-page-btn"
                                    onClick={() => revealRecordInWorkbench('/pages', recId)}
                                  >
                                    📄 打开
                                  </button>
                                ) : null}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })()}
              </div>
            </div>
          </div>
        ) : null}
      </main>

      {/* Modals */}
      {createModalKind && snapshot ? (
        <CreateNodeModal
          initialKind={createModalKind}
          defaultCollection={snapshot.config.project.defaultCollection}
          collections={snapshot.collections}
          existingNodes={snapshot.graph.nodes}
          defaultDomainRecordId={selectedDomainRecordId}
          selectedCoord={createCoord}
          hidden={pickingTileForCreate}
          onRequestPickTile={() => setPickingTileForCreate(true)}
          onClearCoord={() => setCreateCoord(null)}
          onClose={() => {
            setCreateModalKind(null)
            setCreateCoord(null)
            setPickingTileForCreate(false)
          }}
          onCreated={(msg, res, coord) => {
            const nextState = res.state
            if (nextState) setSnapshot(nextState)
            else void refreshState(false)
            const createdNodeId = res.nodeId ?? res.id
            const landedTile =
              (createdNodeId && nextState?.tiles.find((t) => t.nodeId === createdNodeId)) ||
              (coord ? { coord } : undefined)
            if (landedTile) {
              setSelectedHexKey(hexKey(landedTile.coord))
              flyToCoord(landedTile.coord, 21)
            }
            setCreateCoord(null)
            setPickingTileForCreate(false)
            showToast(msg, 'good')
          }}
        />
      ) : null}

      {configOpen && snapshot ? (
        <ConfigDrawer
          config={snapshot.config}
          agents={snapshot.agents}
          collections={snapshot.collections}
          onClose={() => setConfigOpen(false)}
          onSaved={(msg) => {
            void refreshState(false)
            showToast(msg, 'good')
          }}
        />
      ) : null}
    </div>
  )
}

const CIV_STYLES = `
.civ-root {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 520px;
  background: #101b2e;
  color: #f3ead8;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  overflow: hidden;
  user-select: none;
}

.civ-root * {
  box-sizing: border-box;
}

/* Top Bar */
.civ-topbar {
  position: relative;
  z-index: 20;
  height: 50px;
  flex: 0 0 50px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 16px;
  background: linear-gradient(180deg, #172742 0%, #111e34 100%);
  border-bottom: 1px solid rgba(199, 166, 92, 0.58);
  box-shadow: 0 2px 10px rgba(6, 11, 20, 0.45);
}

.civ-brand {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.civ-emblem {
  flex: 0 0 auto;
}

.civ-brand-title {
  font-family: "Songti SC", "STSong", "Noto Serif SC", Georgia, serif;
  font-size: 17px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: #e2c57e;
  white-space: nowrap;
}

.civ-brand-project {
  font-size: 11px;
  color: #b7ad9a;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid rgba(199, 166, 92, 0.32);
  background: rgba(16, 27, 46, 0.72);
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.civ-yields {
  display: flex;
  align-items: center;
  gap: 8px;
}

.civ-yield-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 999px;
  background: rgba(13, 22, 38, 0.85);
  border: 1px solid rgba(199, 166, 92, 0.35);
  color: #f3ead8;
  font-size: 12px;
  line-height: 1.2;
}

.civ-yield-pill.is-clickable {
  cursor: pointer;
  transition: border-color 0.16s ease, background 0.16s ease;
}

.civ-yield-pill.is-clickable:hover {
  border-color: rgba(226, 197, 126, 0.78);
  background: rgba(26, 42, 68, 0.92);
}

.civ-yield-pill.is-golden {
  border-color: rgba(226, 197, 126, 0.85);
  background: linear-gradient(180deg, rgba(199, 166, 92, 0.22), rgba(19, 32, 54, 0.92));
}

.civ-yield-ico {
  font-size: 12px;
}

.civ-yield-label {
  color: #c8beab;
  font-size: 11px;
}

.civ-yield-val {
  color: #f6eedf;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.civ-top-right {
  display: flex;
  align-items: center;
  gap: 10px;
}

.civ-era-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  border-radius: 999px;
  background: rgba(14, 24, 42, 0.92);
  border: 1px solid rgba(199, 166, 92, 0.58);
  color: #e4c985;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.civ-era-badge:hover {
  border-color: #dec27e;
  background: #1a2d4c;
}

.civ-era-dot {
  opacity: 0.55;
}

.civ-top-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.civ-tool-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid rgba(199, 166, 92, 0.42);
  background: rgba(19, 32, 54, 0.88);
  color: #efe5d1;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.civ-tool-btn:hover:not(:disabled) {
  background: #1d3152;
  border-color: rgba(226, 197, 126, 0.78);
}

.civ-tool-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.civ-tool-btn.is-active {
  background: rgba(199, 166, 92, 0.22);
  border-color: #dec27e;
  color: #f6e7be;
}

.civ-tool-btn.is-gold {
  background: linear-gradient(180deg, #b8944a 0%, #8f6e30 100%);
  border-color: #e2c57e;
  color: #121c2d;
  font-weight: 600;
}

.civ-tool-btn.is-gold:hover:not(:disabled) {
  background: linear-gradient(180deg, #c9a559 0%, #9f7c37 100%);
}

/* Viewport & Canvas */
.civ-viewport {
  position: relative;
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #d9c295;
}

.civ-canvas {
  display: block;
  width: 100%;
  height: 100%;
  cursor: grab;
  touch-action: none;
}

.civ-canvas:active {
  cursor: grabbing;
}

/* Projected Map Labels */
.civ-label-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  z-index: 5;
}

.civ-map-label {
  position: absolute;
  top: 0;
  left: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 4px;
  background: rgba(19, 32, 54, 0.88);
  border: 1px solid rgba(199, 166, 92, 0.52);
  color: #f3ead8;
  font-size: 11px;
  line-height: 1.3;
  white-space: nowrap;
  box-shadow: 0 2px 6px rgba(8, 14, 24, 0.42);
  cursor: pointer;
  will-change: transform;
  transition: border-color 0.15s ease;
}

.civ-map-label.is-kind-capital {
  border-color: #dec27e;
  background: rgba(24, 38, 63, 0.94);
  font-weight: 600;
  color: #f3d893;
}

.civ-map-label.is-tone-red {
  border-color: rgba(208, 92, 68, 0.8);
}

.civ-map-label.is-tone-gold {
  border-color: rgba(222, 194, 126, 0.8);
}

.civ-map-label.is-tone-green {
  border-color: rgba(74, 164, 114, 0.72);
}

.civ-map-label.is-selected {
  border-color: #f0d793;
  background: #1a2d4c;
  z-index: 8;
}

.civ-map-label-title {
  max-width: 132px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.civ-map-label-badge {
  font-size: 10px;
  padding: 0 4px;
  border-radius: 3px;
  background: rgba(199, 166, 92, 0.2);
  color: #e4c985;
}

.civ-label-pulse {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #e2b857;
}

/* Shared Floating Deep-Navy & Antique-Gold Card */
.civ-card {
  position: absolute;
  z-index: 15;
  background: rgba(19, 32, 54, 0.93);
  border: 1px solid rgba(199, 166, 92, 0.58);
  border-radius: 10px;
  box-shadow: 0 10px 28px rgba(7, 13, 24, 0.52), inset 0 0 0 1px rgba(243, 234, 216, 0.05);
  color: #f3ead8;
  backdrop-filter: blur(8px);
}

/* Left Collapsible Card */
.civ-left-card {
  top: 16px;
  left: 16px;
  width: 244px;
  max-height: calc(100% - 70px);
  display: flex;
  flex-direction: column;
  padding: 12px;
  overflow: hidden;
}

.civ-left-pill {
  position: absolute;
  top: 16px;
  left: 16px;
  z-index: 15;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 13px;
  border-radius: 999px;
  background: rgba(19, 32, 54, 0.93);
  border: 1px solid rgba(199, 166, 92, 0.58);
  color: #f3ead8;
  font-size: 12px;
  cursor: pointer;
  box-shadow: 0 6px 18px rgba(7, 13, 24, 0.45);
}

.civ-left-pill:hover {
  border-color: #dec27e;
  background: #1a2d4c;
}

.civ-chevron {
  color: #c7a65c;
}

.civ-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}

.civ-card-title {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: #e4c985;
}

.civ-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 5px;
  border: 1px solid transparent;
  background: transparent;
  color: #c8beab;
  cursor: pointer;
  font-size: 13px;
}

.civ-icon-btn:hover {
  color: #f3ead8;
  border-color: rgba(199, 166, 92, 0.4);
  background: rgba(255, 255, 255, 0.06);
}

.civ-district-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 170px;
  overflow-y: auto;
}

.civ-district-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: rgba(13, 23, 40, 0.55);
  color: #efe5d1;
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}

.civ-district-item:hover {
  background: rgba(30, 48, 79, 0.78);
  border-color: rgba(199, 166, 92, 0.35);
}

.civ-district-item.is-active {
  background: rgba(199, 166, 92, 0.16);
  border-color: rgba(199, 166, 92, 0.65);
}

.civ-district-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.civ-color-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex: 0 0 auto;
}

.civ-district-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.civ-shield-mark {
  font-size: 11px;
}

.civ-district-counts {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
}

.civ-inc-badge {
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(185, 64, 56, 0.28);
  border: 1px solid rgba(210, 98, 74, 0.58);
  color: #f3b2a6;
  font-size: 10px;
  font-weight: 600;
}

.civ-count-num {
  color: #c8beab;
  font-variant-numeric: tabular-nums;
  font-size: 12px;
}

.civ-divider {
  height: 1px;
  margin: 10px 0;
  background: rgba(199, 166, 92, 0.28);
}

.civ-subhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  color: #e4c985;
  margin-bottom: 7px;
}

.civ-subhead-meta {
  font-size: 11px;
  font-weight: 400;
  color: #a99f8c;
}

.civ-queue-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow-y: auto;
}

.civ-queue-item {
  width: 100%;
  padding: 7px 8px;
  border-radius: 6px;
  border: 1px solid rgba(199, 166, 92, 0.22);
  background: rgba(13, 23, 40, 0.62);
  color: #f3ead8;
  text-align: left;
  cursor: pointer;
}

.civ-queue-item:hover {
  border-color: rgba(199, 166, 92, 0.55);
  background: rgba(28, 46, 76, 0.8);
}

.civ-queue-item.is-active {
  border-color: #dec27e;
  background: rgba(199, 166, 92, 0.16);
}

.civ-queue-row1 {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 500;
}

.civ-queue-rank {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  background: rgba(199, 166, 92, 0.2);
  color: #e4c985;
  font-size: 10px;
  flex: 0 0 auto;
}

.civ-queue-ico {
  font-size: 11px;
  flex: 0 0 auto;
}

.civ-queue-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.civ-queue-reason {
  margin-top: 3px;
  font-size: 11px;
  color: #b7ad9a;
  line-height: 1.35;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.civ-muted-empty {
  font-size: 12px;
  color: #9e9584;
  padding: 6px 2px;
}

/* Right Floating Page Context Card */
.civ-right-card {
  top: 16px;
  right: 16px;
  width: 336px;
  max-height: calc(100% - 148px);
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: 15px;
  overflow-y: auto;
}

.civ-right-head {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.civ-right-title-wrap {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.civ-right-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  color: #f7f0e2;
  word-break: break-word;
}

.civ-right-badges-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.civ-right-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.civ-status-pill {
  display: inline-flex;
  align-items: center;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: rgba(199, 166, 92, 0.16);
  border: 1px solid rgba(199, 166, 92, 0.45);
  color: #ead39c;
}

.civ-status-pill.is-kind-incident,
.civ-status-pill.is-stage-blocked,
.civ-status-pill.is-fused {
  background: rgba(168, 56, 48, 0.34);
  border-color: rgba(214, 102, 86, 0.62);
  color: #f5c3ba;
}

.civ-status-pill.is-stage-done {
  background: rgba(45, 114, 78, 0.32);
  border-color: rgba(88, 178, 130, 0.58);
  color: #c2ebd4;
}

.civ-status-pill.civ-prof-badge {
  color: #fbf5e8;
  font-weight: 600;
}

.civ-persona-meta {
  font-size: 11.5px;
  line-height: 1.45;
  color: #eddcb8;
  padding: 6px 9px;
  border-radius: 6px;
  background: rgba(199, 166, 92, 0.11);
  border: 1px solid rgba(199, 166, 92, 0.3);
}

.civ-open-page-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid rgba(199, 166, 92, 0.45);
  background: rgba(12, 22, 38, 0.8);
  color: #efe5d1;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}

.civ-open-page-btn:hover {
  border-color: #dec27e;
  background: #1d3152;
}

/* Native BIU ref / multi-ref Relation Pills */
.civ-relations {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 0;
  border-top: 1px solid rgba(199, 166, 92, 0.25);
  border-bottom: 1px solid rgba(199, 166, 92, 0.25);
}

.civ-rel-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12px;
}

.civ-rel-label {
  flex: 0 0 54px;
  color: #b7ad9a;
  line-height: 22px;
}

.civ-rel-colon {
  color: #8b816f;
  line-height: 22px;
}

.civ-rel-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  flex: 1 1 auto;
}

.civ-rel-pill {
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid rgba(199, 166, 92, 0.36);
  background: rgba(25, 42, 70, 0.85);
  color: #f3ead8;
  font-size: 11px;
  line-height: 18px;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}

.civ-rel-pill:hover {
  border-color: #e2c57e;
  background: rgba(42, 66, 106, 0.92);
}

.civ-rel-pill.is-tone-red {
  border-color: rgba(210, 98, 74, 0.5);
  background: rgba(120, 42, 36, 0.34);
}

.civ-rel-pill.is-tone-gold {
  border-color: rgba(222, 194, 126, 0.56);
  background: rgba(132, 102, 38, 0.26);
}

/* Metadata & Gate Telemetry Boxes */
.civ-meta-box,
.civ-gate-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 7px;
  background: rgba(12, 22, 38, 0.72);
  border: 1px solid rgba(199, 166, 92, 0.28);
  font-size: 12px;
}

.civ-meta-key,
.civ-meta-sub {
  font-size: 11px;
  color: #b7ad9a;
}

.civ-progress-head {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: #e4c985;
}

.civ-progress-track {
  height: 7px;
  border-radius: 999px;
  background: rgba(243, 234, 216, 0.12);
  overflow: hidden;
}

.civ-progress-fill {
  height: 100%;
  background: linear-gradient(90deg, #b08b3e, #e2c57e);
  border-radius: 999px;
}

.civ-gate-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.civ-gate-metric {
  font-size: 11px;
  color: #b7ad9a;
}

.civ-gate-vals {
  display: flex;
  align-items: baseline;
  gap: 5px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.civ-gate-sep {
  color: #8b816f;
}

.civ-gate-status {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  border: 1px solid rgba(199, 166, 92, 0.4);
  color: #dfd3bd;
}

.civ-gate-status.is-pass {
  border-color: rgba(74, 164, 114, 0.65);
  background: rgba(45, 114, 78, 0.28);
  color: #bfe8d1;
}

.civ-gate-status.is-fail {
  border-color: rgba(210, 98, 74, 0.65);
  background: rgba(168, 56, 48, 0.3);
  color: #f5c3ba;
}

.civ-sparkline {
  display: block;
  margin-top: 2px;
}

.civ-code-inline,
.civ-code-block {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  color: #e2cfa1;
  background: rgba(8, 14, 26, 0.72);
  border: 1px solid rgba(199, 166, 92, 0.22);
  border-radius: 5px;
  padding: 4px 7px;
  word-break: break-all;
}

.civ-failure-box {
  padding: 8px 10px;
  border-radius: 7px;
  background: rgba(145, 48, 42, 0.24);
  border: 1px solid rgba(210, 98, 74, 0.45);
  color: #f3cbc2;
  font-size: 12px;
  line-height: 1.45;
  word-break: break-word;
}

/* Agent Telemetry Strip */
.civ-telemetry-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 7px;
  background: rgba(14, 24, 42, 0.86);
  border: 1px solid rgba(199, 166, 92, 0.34);
}

.civ-telemetry-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.civ-telemetry-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: #8f846e;
  flex: 0 0 auto;
}

.civ-telemetry-dot.is-live {
  background: #e2b857;
}

.civ-telemetry-text {
  font-size: 12px;
  color: #e6dac2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.civ-session-btn {
  flex: 0 0 auto;
  padding: 3px 8px;
  border-radius: 5px;
  border: 1px solid rgba(199, 166, 92, 0.45);
  background: rgba(28, 46, 76, 0.85);
  color: #f3ead8;
  font-size: 11px;
  cursor: pointer;
}

.civ-session-btn:hover {
  border-color: #dec27e;
}

/* Dignified Primary CTA Button */
.civ-cta-btn {
  width: 100%;
  height: 38px;
  border-radius: 7px;
  border: 1px solid rgba(226, 197, 126, 0.65);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.03em;
  cursor: pointer;
  transition: filter 0.15s ease, transform 0.1s ease;
}

.civ-cta-btn:hover:not(:disabled) {
  filter: brightness(1.07);
}

.civ-cta-btn:active:not(:disabled) {
  transform: translateY(1px);
}

.civ-cta-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.civ-cta-btn.is-tone-terracotta {
  background: linear-gradient(180deg, #cb6534 0%, #a54822 100%);
  border-color: #e09c6e;
  color: #fcf5ea;
}

.civ-cta-btn.is-tone-gold {
  background: linear-gradient(180deg, #c6a151 0%, #98752f 100%);
  border-color: #ead08c;
  color: #131f33;
}

.civ-cta-btn.is-tone-cobalt {
  background: linear-gradient(180deg, #325a92 0%, #22406c 100%);
  border-color: #8ab0e0;
  color: #f3ead8;
}

.civ-cta-btn.is-tone-emerald {
  background: linear-gradient(180deg, #327a56 0%, #23583d 100%);
  border-color: #82c8a3;
  color: #f3ead8;
}

/* Quick Manual Status Advance */
.civ-quick-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 2px;
}

.civ-quick-label {
  font-size: 11px;
  color: #a99f8c;
  flex: 0 0 auto;
}

.civ-quick-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  justify-content: flex-end;
}

.civ-quick-pill {
  padding: 2px 7px;
  border-radius: 4px;
  border: 1px solid rgba(199, 166, 92, 0.3);
  background: rgba(13, 23, 40, 0.72);
  color: #cfc5b2;
  font-size: 11px;
  cursor: pointer;
}

.civ-quick-pill:hover:not(:disabled) {
  border-color: #dec27e;
  color: #f3ead8;
}

.civ-quick-pill.is-current {
  background: rgba(199, 166, 92, 0.22);
  border-color: #dec27e;
  color: #f2da9a;
  cursor: default;
}

/* Iconic Bottom-Right Circular «下一回合» Button */
.civ-turn-dock {
  position: absolute;
  right: 18px;
  bottom: 18px;
  z-index: 16;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 9px;
}

.civ-turn-hint {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 310px;
  padding: 6px 11px;
  border-radius: 7px;
  background: rgba(19, 32, 54, 0.94);
  border: 1px solid rgba(199, 166, 92, 0.58);
  color: #f3ead8;
  font-size: 12px;
  cursor: pointer;
  box-shadow: 0 6px 18px rgba(7, 13, 24, 0.45);
}

.civ-turn-hint:hover {
  border-color: #e6ca83;
  background: #1b2f50;
}

.civ-turn-hint-tag {
  color: #e2c57e;
  font-weight: 600;
  white-space: nowrap;
}

.civ-turn-hint-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #e7decb;
}

.civ-next-turn-btn {
  width: 68px;
  height: 68px;
  padding: 4px;
  border-radius: 999px;
  border: 2px solid #dec27e;
  background: linear-gradient(145deg, #d7b86e 0%, #8b6a2c 52%, #c9a75c 100%);
  box-shadow: 0 8px 22px rgba(6, 11, 20, 0.62);
  cursor: pointer;
  transition: transform 0.14s ease, filter 0.14s ease;
}

.civ-next-turn-btn:hover:not(:disabled) {
  filter: brightness(1.08);
  transform: scale(1.03);
}

.civ-next-turn-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.civ-next-turn-btn:disabled {
  opacity: 0.7;
  cursor: default;
}

.civ-next-turn-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  width: 100%;
  height: 100%;
  border-radius: 999px;
  background: radial-gradient(circle at 35% 30%, #22385e 0%, #111e34 75%);
  border: 1px solid rgba(235, 208, 140, 0.72);
  color: #f0d793;
}

.civ-turn-chevrons {
  color: #e2c57e;
}

.civ-next-turn-label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: #f3ead8;
}

/* Controls Hint & Toast */
.civ-controls-hint {
  position: absolute;
  left: 16px;
  bottom: 14px;
  z-index: 12;
  padding: 4px 10px;
  border-radius: 6px;
  background: rgba(19, 32, 54, 0.78);
  border: 1px solid rgba(199, 166, 92, 0.3);
  color: #c8beab;
  font-size: 11px;
  pointer-events: none;
}

.civ-toast {
  position: absolute;
  left: 50%;
  bottom: 20px;
  transform: translateX(-50%);
  z-index: 30;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  border-radius: 8px;
  background: rgba(19, 32, 54, 0.96);
  border: 1px solid rgba(199, 166, 92, 0.65);
  color: #f3ead8;
  font-size: 12px;
  box-shadow: 0 8px 24px rgba(6, 11, 20, 0.55);
}

.civ-toast.is-tone-good {
  border-color: rgba(102, 184, 136, 0.75);
}

.civ-toast.is-tone-warn {
  border-color: rgba(214, 162, 74, 0.8);
}

.civ-toast.is-tone-bad {
  border-color: rgba(210, 98, 74, 0.82);
}

.civ-toast-link {
  border: 1px solid rgba(199, 166, 92, 0.55);
  background: rgba(199, 166, 92, 0.18);
  color: #ebd08c;
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 5px;
  cursor: pointer;
}

/* Welcome / Empty State Card */
.civ-center-overlay {
  position: absolute;
  inset: 0;
  z-index: 18;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(12, 20, 34, 0.36);
}

.civ-welcome-card {
  width: 100%;
  max-width: 440px;
  padding: 26px 28px;
  border-radius: 12px;
  background: rgba(19, 32, 54, 0.96);
  border: 1px solid rgba(199, 166, 92, 0.68);
  box-shadow: 0 18px 42px rgba(6, 11, 20, 0.62);
  text-align: center;
}

.civ-welcome-card.is-compact {
  max-width: 320px;
  padding: 20px;
}

.civ-welcome-emblem {
  display: flex;
  justify-content: center;
  margin-bottom: 10px;
}

.civ-welcome-title {
  margin: 0 0 8px;
  font-family: "Songti SC", "STSong", "Noto Serif SC", Georgia, serif;
  font-size: 20px;
  color: #e4c985;
}

.civ-welcome-desc {
  margin: 0 0 18px;
  font-size: 13px;
  line-height: 1.6;
  color: #d0c6b2;
}

.civ-welcome-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
}

/* 2D Fallback Grid */
.civ-fallback-wrap {
  width: 100%;
  height: 100%;
  overflow-y: auto;
  padding: 18px 20px 100px 276px;
  background: #132036;
}

.civ-fallback-banner {
  margin-bottom: 14px;
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid rgba(199, 166, 92, 0.45);
  background: rgba(199, 166, 92, 0.12);
  color: #ead39c;
  font-size: 12px;
}

.civ-fallback-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 12px;
}

.civ-fallback-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: 9px;
  border: 1px solid rgba(199, 166, 92, 0.4);
  background: rgba(14, 24, 42, 0.9);
  color: #f3ead8;
  text-align: left;
  cursor: pointer;
}

.civ-fallback-card:hover,
.civ-fallback-card.is-selected {
  border-color: #e2c57e;
  background: #1a2d4c;
}

.civ-fallback-head {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
}

.civ-pill {
  color: #e2c57e;
}

.civ-stage-dot {
  color: #c8beab;
}

.civ-fallback-title {
  font-size: 13px;
  font-weight: 600;
}

.civ-fallback-meta {
  display: flex;
  gap: 8px;
  font-size: 11px;
  color: #b7ad9a;
}

.civ-fallback-meta .is-red {
  color: #e89688;
}

/* Shared Modal & Drawer Styles (CreateNodeModal + ConfigDrawer) */
.civ-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(7, 12, 22, 0.68);
  backdrop-filter: blur(4px);
}

.civ-modal-backdrop.is-drawer {
  justify-content: flex-end;
  padding: 0;
}

.civ-modal {
  width: 100%;
  max-width: 600px;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  background: #132036;
  border: 1px solid rgba(199, 166, 92, 0.62);
  box-shadow: 0 20px 50px rgba(4, 8, 16, 0.72);
  color: #f3ead8;
  overflow: hidden;
}

.civ-drawer {
  width: 100%;
  max-width: 520px;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: #132036;
  border-left: 1px solid rgba(199, 166, 92, 0.62);
  box-shadow: -14px 0 36px rgba(4, 8, 16, 0.62);
  color: #f3ead8;
}

.civ-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 15px 18px;
  background: linear-gradient(180deg, #182946 0%, #132036 100%);
  border-bottom: 1px solid rgba(199, 166, 92, 0.35);
}

.civ-modal-title {
  font-size: 15px;
  font-weight: 600;
  color: #e4c985;
}

.civ-modal-subtitle {
  margin-top: 3px;
  font-size: 12px;
  color: #b7ad9a;
}

.civ-kind-tabs {
  display: flex;
  gap: 6px;
  padding: 10px 18px;
  background: rgba(12, 21, 37, 0.85);
  border-bottom: 1px solid rgba(199, 166, 92, 0.25);
  overflow-x: auto;
}

.civ-kind-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 11px;
  border-radius: 6px;
  border: 1px solid rgba(199, 166, 92, 0.3);
  background: rgba(19, 32, 54, 0.85);
  color: #d6cbb7;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.civ-kind-tab.is-active {
  background: rgba(199, 166, 92, 0.22);
  border-color: #dec27e;
  color: #f4de9f;
  font-weight: 600;
}

.civ-modal-body,
.civ-drawer-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.civ-modal-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  padding: 13px 18px;
  background: rgba(12, 21, 37, 0.9);
  border-top: 1px solid rgba(199, 166, 92, 0.32);
}

.civ-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.civ-grid-3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.civ-span-2 {
  grid-column: span 2;
}

.civ-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: #d9cfb9;
}

.civ-field-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.civ-field-hint {
  font-size: 11px;
  color: #9e9584;
}

.civ-field input,
.civ-field select,
.civ-field textarea,
.civ-unit-controls select,
.civ-unit-prompt {
  width: 100%;
  padding: 7px 9px;
  border-radius: 6px;
  border: 1px solid rgba(199, 166, 92, 0.38);
  background: #0d182b;
  color: #f3ead8;
  font-size: 12px;
  outline: none;
  font-family: inherit;
}

.civ-field input:focus,
.civ-field select:focus,
.civ-field textarea:focus,
.civ-unit-controls select:focus,
.civ-unit-prompt:focus {
  border-color: #e2c57e;
}

.civ-chip-picker {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 112px;
  overflow-y: auto;
  padding: 7px;
  border-radius: 7px;
  border: 1px solid rgba(199, 166, 92, 0.28);
  background: #0d182b;
}

.civ-pick-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 5px;
  border: 1px solid rgba(199, 166, 92, 0.3);
  background: rgba(24, 39, 66, 0.85);
  color: #dfd5c1;
  font-size: 11px;
  cursor: pointer;
}

.civ-pick-chip.is-selected {
  border-color: #dec27e;
  background: rgba(199, 166, 92, 0.24);
  color: #f7e3a8;
}

.civ-pick-check {
  color: #c7a65c;
  font-weight: 700;
}

.civ-pick-meta {
  font-size: 10px;
  color: #e89688;
}

.civ-empty-picker {
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px dashed rgba(199, 166, 92, 0.25);
  color: #9e9584;
  font-size: 11px;
}

.civ-cfg-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-bottom: 14px;
  border-bottom: 1px solid rgba(199, 166, 92, 0.22);
}

.civ-cfg-section:last-of-type {
  border-bottom: none;
}

.civ-cfg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.civ-cfg-head h4 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: #e4c985;
}

.civ-cfg-hint {
  margin: 0;
  font-size: 11px;
  color: #a99f8c;
}

.civ-mode-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.civ-mode-card {
  padding: 9px;
  border-radius: 7px;
  border: 1px solid rgba(199, 166, 92, 0.3);
  background: #0d182b;
  color: #f3ead8;
  text-align: left;
  cursor: pointer;
}

.civ-mode-card.is-active {
  border-color: #dec27e;
  background: rgba(199, 166, 92, 0.16);
}

.civ-mode-title {
  font-size: 12px;
  font-weight: 600;
  color: #ead39c;
}

.civ-mode-desc {
  margin-top: 4px;
  font-size: 11px;
  line-height: 1.4;
  color: #b7ad9a;
}

.civ-unit-list {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.civ-unit-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid rgba(199, 166, 92, 0.28);
  background: #0d182b;
}

.civ-unit-row-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.civ-unit-identity {
  display: flex;
  align-items: center;
  gap: 7px;
}

.civ-unit-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
}

.civ-unit-name {
  font-size: 12px;
  font-weight: 600;
}

.civ-unit-short {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(199, 166, 92, 0.16);
  color: #e2c57e;
}

.civ-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: #c8beab;
  cursor: pointer;
}

.civ-unit-blurb {
  font-size: 11px;
  color: #a99f8c;
  line-height: 1.4;
}

.civ-unit-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}

.civ-unit-prompt {
  margin-top: 2px;
  line-height: 1.45;
  resize: vertical;
}

.civ-inline-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.civ-tag-pills-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11px;
}

.civ-tag-pills-row span {
  padding: 3px 8px;
  border-radius: 5px;
  border: 1px solid rgba(199, 166, 92, 0.3);
  background: #0d182b;
  color: #d9cfb9;
}

.civ-error-banner {
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(168, 56, 48, 0.28);
  border: 1px solid rgba(210, 98, 74, 0.58);
  color: #f5c3ba;
  font-size: 12px;
}

.civ-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 32px;
  padding: 0 14px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.civ-btn:disabled {
  opacity: 0.58;
  cursor: default;
}

.civ-btn-xs {
  height: 26px;
  padding: 0 9px;
  font-size: 11px;
}

.civ-btn-ghost {
  border: 1px solid rgba(199, 166, 92, 0.42);
  background: rgba(19, 32, 54, 0.85);
  color: #f3ead8;
}

.civ-btn-ghost:hover:not(:disabled) {
  border-color: #dec27e;
  background: #1d3152;
}

.civ-btn-gold {
  border: 1px solid #ead08c;
  background: linear-gradient(180deg, #c6a151 0%, #98752f 100%);
  color: #131f33;
  font-weight: 600;
}

.civ-btn-gold:hover:not(:disabled) {
  filter: brightness(1.07);
}

.civ-canvas.is-picking {
  cursor: crosshair;
}

.civ-pick-banner {
  position: absolute;
  top: 16px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 25;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  border-radius: 999px;
  background: rgba(19, 32, 54, 0.95);
  border: 1px solid #e2c57e;
  box-shadow: 0 8px 24px rgba(7, 13, 24, 0.56);
  color: #f6e7be;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}

.civ-tile-pick-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 11px;
  margin-bottom: 12px;
  border-radius: 7px;
  background: rgba(12, 22, 38, 0.78);
  border: 1px solid rgba(199, 166, 92, 0.36);
}

.civ-tile-pick-info {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  min-width: 0;
}

.civ-tile-pick-label {
  color: #b7ad9a;
  font-weight: 500;
}

.civ-tile-pick-coord {
  color: #e4c985;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.civ-tile-pick-auto {
  color: #a99f8c;
}

.civ-tile-pick-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}

.civ-empty-tile-desc {
  font-size: 12px;
  line-height: 1.5;
  color: #c8beab;
}

.civ-empty-tile-quick {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.civ-appearance-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 9px;
  border-top: 1px solid rgba(199, 166, 92, 0.22);
}

.civ-appearance-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.civ-color-swatch-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.civ-color-swatch {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 5px;
  border: 1px solid rgba(199, 166, 92, 0.28);
  background: rgba(13, 23, 40, 0.72);
  color: #dfd3bd;
  font-size: 11px;
  cursor: pointer;
}

.civ-color-swatch:hover:not(:disabled) {
  border-color: rgba(226, 197, 126, 0.72);
  background: rgba(28, 46, 76, 0.85);
}

.civ-color-swatch.is-active {
  border-color: #e2c57e;
  background: rgba(199, 166, 92, 0.22);
  color: #f6e7be;
  font-weight: 500;
  cursor: default;
}

.civ-color-swatch-dot {
  width: 9px;
  height: 9px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.28);
  flex: 0 0 auto;
}

.civ-danger-row {
  padding-top: 8px;
  border-top: 1px solid rgba(199, 166, 92, 0.18);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.civ-delete-btn {
  width: 100%;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid rgba(199, 78, 70, 0.42);
  background: rgba(132, 34, 30, 0.22);
  color: #f0b3ae;
  font-size: 11.5px;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}

.civ-delete-btn:hover:not(:disabled) {
  background: rgba(168, 44, 38, 0.38);
  border-color: rgba(224, 102, 92, 0.72);
  color: #ffe3e0;
}

.civ-delete-btn.is-confirm {
  width: auto;
  flex: 1;
  background: rgba(185, 52, 44, 0.78);
  border-color: #e67c73;
  color: #fff5f4;
  font-weight: 600;
}

.civ-delete-confirm {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 6px;
  border: 1px solid rgba(214, 88, 78, 0.55);
  background: rgba(102, 24, 22, 0.34);
}

.civ-delete-confirm-text {
  font-size: 11px;
  color: #f5cfc9;
  line-height: 1.4;
}

.civ-delete-confirm-actions {
  display: flex;
  gap: 6px;
}

.civ-delete-cancel-btn {
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid rgba(199, 166, 92, 0.32);
  background: rgba(15, 25, 42, 0.72);
  color: #d9cfb8;
  font-size: 11.5px;
  cursor: pointer;
}

.civ-delete-cancel-btn:hover:not(:disabled) {
  border-color: rgba(226, 197, 126, 0.7);
}

.civ-mode-banner {
  position: absolute;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 25;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 14px;
  border-radius: 999px;
  border: 1px solid rgba(212, 178, 102, 0.48);
  background: rgba(15, 27, 46, 0.88);
  backdrop-filter: blur(8px);
  color: #f3e6c8;
  font-size: 12px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  pointer-events: auto;
}

.civ-mode-banner.is-active {
  border-color: rgba(108, 224, 164, 0.72);
  background: rgba(14, 38, 36, 0.92);
  color: #dcffec;
}

.civ-mode-banner-btn {
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid rgba(226, 197, 126, 0.55);
  background: rgba(199, 166, 92, 0.22);
  color: #f6e7be;
  font-size: 11px;
  cursor: pointer;
}

.civ-mode-banner-btn:hover {
  background: rgba(199, 166, 92, 0.36);
}

.civ-bottom-dock {
  position: absolute;
  bottom: 34px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 26;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  pointer-events: none;
  max-width: calc(100% - 160px);
}

.civ-dock-bar {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 14px;
  border: 1px solid rgba(212, 178, 102, 0.44);
  background: rgba(13, 24, 42, 0.9);
  backdrop-filter: blur(10px);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
  user-select: none;
  overflow-x: auto;
  max-width: 100%;
}

.civ-dock-group {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}

.civ-dock-group-label {
  font-size: 10.5px;
  color: #b7a98c;
  padding: 0 3px;
  letter-spacing: 0.04em;
  flex: 0 0 auto;
}

.civ-dock-divider {
  width: 1px;
  height: 22px;
  background: rgba(212, 178, 102, 0.28);
  flex: 0 0 auto;
}

.civ-dock-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 7px;
  border-radius: 8px;
  border: 1px solid rgba(199, 166, 92, 0.28);
  background: rgba(22, 38, 64, 0.8);
  color: #efe4cc;
  font-size: 11px;
  cursor: grab;
  white-space: nowrap;
  flex: 0 0 auto;
  transition: transform 110ms ease, border-color 110ms ease, background 110ms ease;
}

.civ-dock-prof-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid rgba(226, 197, 126, 0.55);
  background: rgba(199, 166, 92, 0.22);
  color: #f8f2e4;
  font-size: 10px;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: 0.02em;
  flex: 0 0 auto;
}

.civ-dock-item:hover {
  transform: translateY(-2px);
  border-color: rgba(232, 200, 120, 0.78);
  background: rgba(34, 56, 92, 0.9);
}

.civ-dock-item.is-active {
  border-color: #6ce0a4;
  background: rgba(24, 72, 58, 0.85);
  color: #e6fff2;
}

.civ-dock-item.is-ghost {
  cursor: pointer;
  background: rgba(15, 27, 46, 0.6);
  color: #d4c4a1;
  border-style: dashed;
}

.civ-dock-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex: 0 0 auto;
}

.civ-dock-emoji {
  font-size: 12px;
  line-height: 1;
}

.civ-dock-item-name {
  font-weight: 500;
}

.civ-dock-split {
  display: inline-flex;
  align-items: stretch;
  flex: 0 0 auto;
}

.civ-dock-split-main {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
  border-right: none;
}

.civ-dock-caret {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 6px;
  border-radius: 0 8px 8px 0;
  border: 1px solid rgba(199, 166, 92, 0.28);
  border-left: 1px solid rgba(199, 166, 92, 0.22);
  background: rgba(18, 32, 54, 0.86);
  color: #cbb994;
  font-size: 10px;
  cursor: pointer;
  transition: border-color 110ms ease, background 110ms ease, color 110ms ease;
}

.civ-dock-caret:hover {
  border-color: rgba(232, 200, 120, 0.78);
  background: rgba(34, 56, 92, 0.92);
  color: #f6e7be;
}

.civ-dock-caret.is-active {
  border-color: #e2c57e;
  background: rgba(199, 166, 92, 0.24);
  color: #f6e7be;
}

.civ-dock-roster-popover {
  width: 390px;
  max-height: 320px;
}

.civ-dock-roster-item {
  flex-direction: column;
  align-items: stretch;
  gap: 3px;
  padding: 7px 10px;
  cursor: grab;
}

.civ-dock-roster-item.is-active {
  border-color: #6ce0a4;
  background: rgba(24, 72, 58, 0.72);
}

.civ-dock-roster-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.civ-dock-roster-name-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.civ-dock-roster-name {
  font-weight: 600;
  color: #f5ead2;
  font-size: 12px;
  white-space: nowrap;
}

.civ-dock-roster-prop {
  font-size: 10px;
  color: #dec27e;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(199, 166, 92, 0.14);
  border: 1px solid rgba(199, 166, 92, 0.28);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 190px;
}

.civ-dock-roster-tagline {
  font-size: 11px;
  color: #b7ad9a;
  line-height: 1.35;
  padding-left: 14px;
}

.civ-dock-popover {
  pointer-events: auto;
  width: 320px;
  max-height: 240px;
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  border: 1px solid rgba(212, 178, 102, 0.48);
  background: rgba(13, 24, 42, 0.96);
  backdrop-filter: blur(10px);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.5);
  overflow: hidden;
}

.civ-dock-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 11px;
  border-bottom: 1px solid rgba(199, 166, 92, 0.22);
  font-size: 11.5px;
  color: #e9d9b4;
}

.civ-dock-popover-list {
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  padding: 5px;
  gap: 3px;
}

.civ-dock-popover-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 9px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: #efe4cc;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.civ-dock-popover-item:hover {
  background: rgba(34, 56, 92, 0.72);
  border-color: rgba(212, 178, 102, 0.36);
}

.civ-dock-popover-sub {
  font-size: 10.5px;
  color: #9e9176;
  flex: 0 0 auto;
}

.civ-dock-popover-empty {
  padding: 14px 10px;
  text-align: center;
  font-size: 11.5px;
  color: #9e9176;
}

.civ-drag-ghost {
  position: fixed;
  will-change: transform, opacity;
  z-index: 90;
  pointer-events: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1.5px solid #E5BE5C;
  background: rgba(13, 21, 36, 0.94);
  color: #f8fafc;
  font-size: 12px;
  font-weight: 500;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
}

.civ-drag-ghost-coord {
  font-size: 10.5px;
  color: #3BA676;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

/* ─── Cohesive Night Mode Dark Surfaces (#0B111C / #0D1524 / #131E31) + 5 Tag Accents ─── */
.civ-root {
  background: #0B111C;
  color: #e2e8f0;
}

.civ-topbar {
  background: linear-gradient(180deg, #131E31 0%, #0D1524 100%);
  border-bottom: 1px solid rgba(229, 190, 92, 0.34);
  box-shadow: 0 4px 16px rgba(3, 7, 15, 0.65);
}

.civ-card,
.civ-dock-bar,
.civ-dock-popover {
  background: rgba(13, 21, 36, 0.94);
  border-color: rgba(148, 163, 184, 0.24);
  box-shadow: 0 14px 36px rgba(2, 6, 16, 0.65);
}

.civ-yield-pill {
  background: rgba(19, 30, 49, 0.88);
  border-color: rgba(148, 163, 184, 0.25);
  color: #e2e8f0;
}

.civ-yield-pill.is-tag-product:hover { border-color: #E5BE5C; }
.civ-yield-pill.is-tag-design:hover { border-color: #E06D53; }
.civ-yield-pill.is-tag-dev:hover { border-color: #3B82F6; }
.civ-yield-pill.is-tag-qa:hover { border-color: #3BA676; }
.civ-yield-pill.is-tag-project:hover { border-color: #8B5CF6; }

.civ-yield-pill.is-alert {
  border-color: rgba(224, 109, 83, 0.85);
  background: rgba(224, 109, 83, 0.16);
  color: #fecaca;
}

.civ-yield-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex: 0 0 auto;
}

/* Bottom-Left 3D View Filter Bar */
.civ-filter-bar {
  position: absolute;
  left: 14px;
  bottom: 14px;
  z-index: 16;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 6px;
  border-radius: 11px;
  background: rgba(13, 21, 36, 0.92);
  border: 1px solid rgba(148, 163, 184, 0.24);
  backdrop-filter: blur(10px);
  box-shadow: 0 10px 28px rgba(2, 6, 16, 0.55);
}

.civ-filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 9px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: rgba(19, 30, 49, 0.72);
  color: #cbd5e1;
  font-size: 11.5px;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
}

.civ-filter-pill:hover {
  border-color: rgba(229, 190, 92, 0.45);
  color: #f8fafc;
}

/* Right-Side Event Alert Bubbles */
.civ-alert-stack {
  position: absolute;
  top: 14px;
  right: 14px;
  z-index: 15;
  display: flex;
  flex-direction: column;
  gap: 7px;
  width: 248px;
  pointer-events: none;
}

.civ-alert-bubble {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 10px;
  border: 1px solid rgba(148, 163, 184, 0.26);
  background: rgba(13, 21, 36, 0.92);
  backdrop-filter: blur(10px);
  color: #f1f5f9;
  text-align: left;
  cursor: pointer;
  box-shadow: 0 8px 22px rgba(2, 6, 16, 0.52);
  transition: transform 0.14s ease, border-color 0.14s ease;
}

.civ-alert-bubble:hover {
  transform: translateX(-2px);
}

.civ-alert-bubble.is-tone-bad {
  border-color: rgba(224, 109, 83, 0.72);
  background: linear-gradient(90deg, rgba(224, 109, 83, 0.2), rgba(13, 21, 36, 0.94));
}

.civ-alert-bubble.is-tone-good {
  border-color: rgba(59, 166, 118, 0.68);
  background: linear-gradient(90deg, rgba(59, 166, 118, 0.18), rgba(13, 21, 36, 0.94));
}

.civ-alert-bubble.is-tone-info {
  border-color: rgba(59, 130, 246, 0.6);
  background: linear-gradient(90deg, rgba(59, 130, 246, 0.16), rgba(13, 21, 36, 0.94));
}

.civ-alert-ico {
  font-size: 14px;
  flex: 0 0 auto;
}

.civ-alert-body {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}

.civ-alert-title {
  font-size: 12px;
  font-weight: 600;
  color: #f8fafc;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.civ-alert-sub {
  font-size: 10.5px;
  color: #94a3b8;
}

/* Bottom-Right Stage Snapshot Archive Button */
.civ-snapshot-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  border-radius: 999px;
  border: 1.5px solid rgba(139, 92, 246, 0.78);
  background: linear-gradient(135deg, rgba(139, 92, 246, 0.34), rgba(19, 30, 49, 0.96));
  color: #f8fafc;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 10px 28px rgba(2, 6, 16, 0.62), 0 0 16px rgba(139, 92, 246, 0.25);
  transition: transform 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}

.civ-snapshot-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  border-color: #E5BE5C;
  box-shadow: 0 12px 30px rgba(2, 6, 16, 0.72), 0 0 20px rgba(229, 190, 92, 0.32);
}

.civ-snapshot-btn:disabled {
  opacity: 0.65;
  cursor: wait;
}

.civ-snapshot-ico {
  font-size: 15px;
}

/* Right Inspector: Child Pages Container & Unpin Button */
.civ-children-box {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border-radius: 9px;
  background: rgba(19, 30, 49, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.22);
}

.civ-children-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  font-weight: 600;
  color: #e2e8f0;
}

.civ-children-count {
  font-size: 11px;
  color: #E5BE5C;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.civ-children-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 132px;
  overflow-y: auto;
}

.civ-child-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 7px;
  border-radius: 6px;
  border: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(13, 21, 36, 0.72);
  color: #e2e8f0;
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}

.civ-child-item:hover {
  border-color: rgba(59, 130, 246, 0.55);
  background: rgba(30, 48, 78, 0.72);
}

.civ-child-item.is-done .civ-child-title {
  color: #94a3b8;
  text-decoration: line-through;
}

.civ-child-check {
  flex: 0 0 auto;
  font-size: 11px;
}

.civ-child-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.civ-child-status {
  flex: 0 0 auto;
  font-size: 10px;
  color: #94a3b8;
}

.civ-children-empty {
  font-size: 11px;
  color: #64748b;
  padding: 2px 0;
}

.civ-child-form {
  display: flex;
  gap: 6px;
}

.civ-child-input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: #0B111C;
  color: #f8fafc;
  font-size: 11.5px;
  outline: none;
}

.civ-child-input:focus {
  border-color: #3B82F6;
}

.civ-child-add-btn {
  flex: 0 0 auto;
  padding: 5px 9px;
  border-radius: 6px;
  border: 1px solid rgba(59, 130, 246, 0.65);
  background: rgba(59, 130, 246, 0.24);
  color: #dbeafe;
  font-size: 11.5px;
  cursor: pointer;
}

.civ-child-add-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.civ-danger-actions-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.civ-unpin-btn {
  flex: 1 1 auto;
  padding: 5px 9px;
  border-radius: 7px;
  border: 1px solid rgba(229, 190, 92, 0.45);
  background: rgba(229, 190, 92, 0.12);
  color: #fde68a;
  font-size: 11.5px;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}

.civ-unpin-btn:hover:not(:disabled) {
  background: rgba(229, 190, 92, 0.22);
  border-color: #E5BE5C;
}

/* Global Monitor Modal (3 Tabs) */
.civ-modal-backdrop {
  position: absolute;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(5, 9, 18, 0.68);
  backdrop-filter: blur(4px);
  padding: 20px;
}

.civ-monitor-modal {
  width: min(760px, 94vw);
  max-height: min(600px, 84vh);
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 1px solid rgba(229, 190, 92, 0.42);
  background: #0D1524;
  color: #f1f5f9;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.75);
  overflow: hidden;
}

.civ-monitor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  background: #131E31;
  border-bottom: 1px solid rgba(148, 163, 184, 0.22);
}

.civ-monitor-title-row {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}

.civ-monitor-title-row h3 {
  margin: 0;
  font-size: 14.5px;
  font-weight: 700;
  color: #E5BE5C;
}

.civ-monitor-tabs {
  display: inline-flex;
  gap: 6px;
}

.civ-monitor-tab {
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid rgba(148, 163, 184, 0.24);
  background: rgba(13, 21, 36, 0.8);
  color: #cbd5e1;
  font-size: 12px;
  cursor: pointer;
}

.civ-monitor-tab.is-active {
  border-color: #3B82F6;
  background: rgba(59, 130, 246, 0.24);
  color: #f8fafc;
  font-weight: 600;
}

.civ-monitor-body {
  padding: 14px 16px;
  overflow-y: auto;
  flex: 1 1 auto;
}

.civ-monitor-pane {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.civ-monitor-filter-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.civ-monitor-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.civ-monitor-row,
.civ-monitor-agent-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid rgba(148, 163, 184, 0.18);
  background: rgba(19, 30, 49, 0.72);
  color: #f1f5f9;
  font-size: 12px;
  text-align: left;
}

.civ-monitor-row {
  cursor: pointer;
}

.civ-monitor-row:hover,
.civ-monitor-agent-row:hover {
  border-color: rgba(229, 190, 92, 0.45);
  background: rgba(26, 40, 66, 0.86);
}

.civ-monitor-agent-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: left;
  padding: 0;
}

.civ-monitor-badge {
  flex: 0 0 auto;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid;
  font-size: 10.5px;
  font-weight: 600;
}

.civ-monitor-row-title {
  flex: 1 1 auto;
  min-width: 0;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.civ-monitor-chip {
  flex: 0 0 auto;
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(11, 17, 28, 0.75);
  border: 1px solid rgba(148, 163, 184, 0.2);
  color: #cbd5e1;
  font-size: 11px;
}

.civ-monitor-chip.is-agent {
  border-color: rgba(59, 130, 246, 0.4);
  color: #93c5fd;
}

.civ-monitor-empty {
  padding: 28px 12px;
  text-align: center;
  color: #64748b;
  font-size: 12.5px;
}

.civ-monitor-snap-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.civ-monitor-spark-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 9px;
  background: rgba(19, 30, 49, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.2);
}

.civ-monitor-spark-legend {
  display: flex;
  gap: 12px;
  font-size: 10.5px;
  color: #94a3b8;
}

.civ-monitor-spark-legend i {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  margin-right: 4px;
  vertical-align: middle;
}

.civ-monitor-snap-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.civ-monitor-snap-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
}

.civ-monitor-snap-time {
  font-size: 11px;
  color: #94a3b8;
  font-weight: 400;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.civ-monitor-snap-metrics {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 11px;
  color: #94a3b8;
}
`
