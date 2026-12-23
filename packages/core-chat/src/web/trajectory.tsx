import { apiFetch } from '@biu/web-client/api-client'
import { onAppEvent } from '@biu/web-client/app-events'
import { runWithFinally } from '@biu/web-client/async-utils'
import { callApiResult } from '@biu/web-client/typed-api'
import { SESSION_CONTRACTS } from '@biu/types/api-contracts'
import './trajectory.css'
import { memo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowPathIcon, ArrowUpIcon } from '@heroicons/react/16/solid'
import type { SlotProps } from '@biu/web-slots'
import {
  bindSessionView,
  TRAJECTORY_TAIL_TURNS,
  useSessionViewValue,
  type SessionViewService,
} from '@biu/web-session-view'
import {
  formatTokens,
  sumTrajectoryRowUsage,
  type DerivedMessage,
  type SessionEvent,
  type TrajectoryRow,
  type TrajectoryUsage,
} from '@biu/web-session-view'
import { UsageInline } from './usage-inline.tsx'
import { pickDomAttrs, pickPreview } from '@biu/core-pick/web'
import { useT } from '@biu/public-i18n/react'
import { CHAT_I18N_NS, tChat } from './locales/index.ts'
import {
  buildRulerTicks,
  buildTrajectoryWaterfall,
  computeBarGeometry,
  filterWaterfallTurns,
  formatDurationMs,
  groupRowsByTurn,
  type WaterfallFilter,
  type WaterfallSpan,
  type WaterfallSpanStatus,
  type WaterfallStepEnvelope,
  type WaterfallTurnGroup,
} from './trajectory-waterfall.ts'

type TagTone = 'user' | 'assistant' | 'tool' | 'system' | 'turn' | 'step'
type TrajectoryViewMode = 'waterfall' | 'raw'

export type TrajectorySnapshotBus = {
  onMessage?: (type: string, handler: (payload: unknown) => void) => () => void
  subscribeAgent?: (agentId: string) => () => void
}

interface SelectedDetail {
  agentId: string | null
  activeSeq: number
  title?: string
  callSeq?: number
  resultSeq?: number
  status?: WaterfallSpanStatus
  durationMs?: number
  spanId?: string
}

async function loadEventDetail(agentId: string, seq: number): Promise<SessionEvent | null> {
  const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/events/${seq}`)
  if (!res.ok) throw new Error(tChat('traj.loadEventFailed', { status: res.status }))
  const body = (await res.json()) as { event?: SessionEvent }
  return body.event ?? null
}

async function loadEventRequest(agentId: string, seq: number): Promise<{ messages: DerivedMessage[]; toolsTokens: number }> {
  const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/events/${seq}/request`)
  if (!res.ok) throw new Error(tChat('traj.loadRequestFailed', { status: res.status }))
  const body = (await res.json()) as { messages?: DerivedMessage[]; toolsTokens?: number }
  return {
    messages: Array.isArray(body.messages) ? body.messages : [],
    toolsTokens: typeof body.toolsTokens === 'number' ? body.toolsTokens : 0,
  }
}

function toneOf(type: TrajectoryRow['type']): TagTone {
  if (type.startsWith('user/')) return 'user'
  if (type.startsWith('assistant/')) return 'assistant'
  if (type.startsWith('tool/')) return 'tool'
  if (type.startsWith('system/')) return 'system'
  if (type.startsWith('turn/')) return 'turn'
  if (type.startsWith('step/')) return 'step'
  return 'system'
}

const toneClass: Record<TagTone, string> = {
  user: 'traj-tag traj-tag-user',
  assistant: 'traj-tag traj-tag-assistant',
  tool: 'traj-tag traj-tag-tool',
  system: 'traj-tag traj-tag-system',
  turn: 'traj-tag traj-tag-turn',
  step: 'traj-tag traj-tag-step',
}

function UsageCard({ usage, label = 'Token usage' }: { usage: TrajectoryUsage; label?: string }) {
  const total = usage.totalTokens ?? usage.inputTokens + usage.outputTokens
  return (
    <section className="traj-usage-card" aria-label={label}>
      <div className="traj-usage-card-title">{label}</div>
      <div className="traj-usage-card-row">
        <UsageInline usage={usage} />
        <span className="traj-usage-total">total {formatTokens(total)}</span>
      </div>
    </section>
  )
}

function FoldCaret({ open }: { open: boolean }) {
  return (
    <span className={`traj-caret${open ? ' is-open' : ''}`} aria-hidden>
      ▸
    </span>
  )
}

function spanBarTone(span: WaterfallSpan): string {
  if (span.status === 'error') return 'is-error'
  if (span.status === 'pending') return 'is-pending'
  if (span.kind === 'llm') return 'is-llm'
  if (span.kind === 'tool') return 'is-tool'
  if (span.kind === 'user' || span.kind === 'edits') return 'is-user'
  return 'is-system'
}

function spanKindBadgeLabel(span: WaterfallSpan, t: ReturnType<typeof useT>): string {
  if (span.kind === 'llm') return t('traj.spanLlm')
  if (span.kind === 'user') return t('traj.spanUser')
  if (span.kind === 'system') return t('traj.spanSystem')
  if (span.kind === 'edits') return t('traj.spanEdits')
  return span.title
}

function WaterfallBarCell({
  offsetMs,
  durationMs,
  scaleMs,
  toneClassName,
  isPoint,
  hasTiming,
}: {
  offsetMs: number | undefined
  durationMs: number | undefined
  scaleMs: number
  toneClassName: string
  isPoint?: boolean
  hasTiming: boolean
}) {
  const geom = computeBarGeometry(offsetMs, durationMs, scaleMs)
  const tooltip =
    offsetMs !== undefined
      ? durationMs !== undefined && !isPoint
        ? `+${formatDurationMs(offsetMs)} · ${formatDurationMs(durationMs)}`
        : `+${formatDurationMs(offsetMs)}`
      : undefined
  return (
    <span className="traj-wf-col-bar" title={tooltip}>
      <span className="traj-wf-track" aria-hidden>
        <span className="traj-wf-grid-line" style={{ left: '25%' }} />
        <span className="traj-wf-grid-line" style={{ left: '50%' }} />
        <span className="traj-wf-grid-line" style={{ left: '75%' }} />
        {geom ? (
          <span
            className={`traj-wf-bar ${toneClassName}${isPoint ? ' is-point' : ''}`}
            style={{
              left: `${geom.leftPct.toFixed(3)}%`,
              width: `${geom.widthPct.toFixed(3)}%`,
            }}
          />
        ) : hasTiming ? (
          <span className="traj-wf-bar-missing" />
        ) : (
          <span className="traj-wf-bar-missing" />
        )}
      </span>
    </span>
  )
}

const TRAJ_NEAR_BOTTOM_PX = 96
const EMPTY_TRAJECTORY_ROWS: TrajectoryRow[] = []

function trajectoryRowsEqual(prev: TrajectoryRow[], next: TrajectoryRow[]): boolean {
  return (
    prev.length === next.length &&
    prev.every(
      (row, index) =>
        row.seq === next[index]?.seq &&
        row.type === next[index]?.type &&
        row.ts === next[index]?.ts &&
        row.ok === next[index]?.ok &&
        row.summary === next[index]?.summary,
    )
  )
}

async function fetchScopedTrajectoryPage(
  agentId: string,
  opts: { beforeSeq?: number; signal?: AbortSignal } = {},
): Promise<{ rows: TrajectoryRow[]; hasMore: boolean }> {
  const res = await callApiResult(SESSION_CONTRACTS.trajectory, {
    params: { id: agentId },
    query: {
      ...(opts.beforeSeq != null ? { beforeSeq: opts.beforeSeq } : {}),
      turns: TRAJECTORY_TAIL_TURNS,
    },
    signal: opts.signal,
    fetchInit: { cache: 'no-store' },
  })
  if (!res.ok) {
    throw new Error(
      opts.beforeSeq != null
        ? tChat('traj.loadOlderFailed', { status: res.status })
        : tChat('traj.loadFailed', { status: res.status }),
    )
  }
  const body = res.data as { rows?: unknown; hasMore?: unknown }
  return {
    rows: Array.isArray(body.rows) ? (body.rows as TrajectoryRow[]) : [],
    hasMore: Boolean(body.hasMore),
  }
}

interface ScopedTrajectoryState {
  agentId: string | null
  rows: TrajectoryRow[]
  hasMore: boolean
  loading: boolean
  error?: string
}

/**
 * 独立按 targetAgentId 拉取与维护轨迹数据：
 * - 不读取也不覆写左侧主代理 sessionView.state.trajectory；
 * - targetAgentId 变化时立即隔离旧状态并中止旧请求，通过 monotonic gen + AbortSignal 防止慢响应回写串台。
 */
export function useScopedTrajectory(
  targetAgentId: string | null | undefined,
  opts?: { snapshot?: TrajectorySnapshotBus },
) {
  const normalizedAgentId =
    typeof targetAgentId === 'string' && targetAgentId.trim() ? targetAgentId.trim() : null

  const [state, setState] = useState<ScopedTrajectoryState>(() => ({
    agentId: normalizedAgentId,
    rows: EMPTY_TRAJECTORY_ROWS,
    hasMore: false,
    loading: Boolean(normalizedAgentId),
    error: undefined,
  }))

  const stateRef = useRef(state)
  useLayoutEffect(() => {
    stateRef.current = state
  })

  const agentGenRef = useRef(0)
  const requestGenRef = useRef(0)
  const inflightRef = useRef<AbortController | null>(null)

  const fetchTail = useCallback(async (agentId: string, mode: 'initial' | 'refresh' | 'silent') => {
    if (mode === 'silent' && inflightRef.current) return
    if (mode !== 'silent') {
      inflightRef.current?.abort()
    }
    const ac = new AbortController()
    inflightRef.current = ac
    const agentGen = agentGenRef.current
    const reqGen = ++requestGenRef.current

    if (mode === 'initial') {
      setState({
        agentId,
        rows: EMPTY_TRAJECTORY_ROWS,
        hasMore: false,
        loading: true,
        error: undefined,
      })
    } else if (mode === 'refresh') {
      setState((prev) =>
        prev.agentId === agentId
          ? { ...prev, loading: true, error: undefined }
          : {
              agentId,
              rows: EMPTY_TRAJECTORY_ROWS,
              hasMore: false,
              loading: true,
              error: undefined,
            },
      )
    }

    try {
      const got = await fetchScopedTrajectoryPage(agentId, { signal: ac.signal })
      if (agentGen !== agentGenRef.current || reqGen !== requestGenRef.current || ac.signal.aborted) {
        return
      }
      setState((prev) => {
        if (
          prev.agentId === agentId &&
          !prev.error &&
          prev.loading === false &&
          prev.hasMore === got.hasMore &&
          trajectoryRowsEqual(prev.rows, got.rows)
        ) {
          return prev
        }
        return {
          agentId,
          rows: got.rows,
          hasMore: got.hasMore,
          loading: false,
          error: undefined,
        }
      })
    } catch (error) {
      if (agentGen !== agentGenRef.current || reqGen !== requestGenRef.current || ac.signal.aborted) {
        return
      }
      if (mode === 'silent') return
      const errMsg = error instanceof Error ? error.message : String(error)
      setState((prev) =>
        prev.agentId === agentId
          ? { ...prev, loading: false, error: errMsg }
          : {
              agentId,
              rows: EMPTY_TRAJECTORY_ROWS,
              hasMore: false,
              loading: false,
              error: errMsg,
            },
      )
    } finally {
      if (inflightRef.current === ac) inflightRef.current = null
    }
  }, [])

  useEffect(() => {
    agentGenRef.current += 1
    requestGenRef.current += 1
    inflightRef.current?.abort()
    inflightRef.current = null

    if (!normalizedAgentId) {
      setState({
        agentId: null,
        rows: EMPTY_TRAJECTORY_ROWS,
        hasMore: false,
        loading: false,
        error: undefined,
      })
      return
    }

    void fetchTail(normalizedAgentId, 'initial')

    const offDetailRefresh = onAppEvent('fsdb:detail-refresh', (_detail, event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail
      if (detail?.id && detail.id !== normalizedAgentId) return
      void fetchTail(normalizedAgentId, 'refresh')
    })

    return () => {
      agentGenRef.current += 1
      requestGenRef.current += 1
      inflightRef.current?.abort()
      inflightRef.current = null
      offDetailRefresh()
    }
  }, [normalizedAgentId, fetchTail])

  useEffect(() => {
    if (!normalizedAgentId || !opts?.snapshot?.onMessage) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const offSub = opts.snapshot.subscribeAgent?.(normalizedAgentId)
    const offSession = opts.snapshot.onMessage('session', (payload) => {
      const detail = payload as { agentId?: string; event?: { type?: string; partial?: boolean } } | undefined
      if (!detail || detail.agentId !== normalizedAgentId || !detail.event) return
      if (detail.event.type === 'assistant/chunk' || (detail.event.type === 'tool/call' && detail.event.partial)) {
        return
      }
      if (timer != null) return
      timer = setTimeout(() => {
        timer = null
        void fetchTail(normalizedAgentId, 'silent')
      }, 250)
    })
    return () => {
      if (timer != null) clearTimeout(timer)
      offSub?.()
      offSession()
    }
  }, [normalizedAgentId, opts?.snapshot, fetchTail])

  const refresh = useCallback(async () => {
    if (!normalizedAgentId) return
    await fetchTail(normalizedAgentId, 'refresh')
  }, [normalizedAgentId, fetchTail])

  const loadOlder = useCallback(async (): Promise<boolean> => {
    const cur = stateRef.current
    if (!normalizedAgentId || cur.agentId !== normalizedAgentId || !cur.hasMore || cur.loading) {
      return false
    }
    const beforeSeq = cur.rows[0]?.seq
    if (beforeSeq == null) return false

    inflightRef.current?.abort()
    const ac = new AbortController()
    inflightRef.current = ac
    const agentGen = agentGenRef.current
    const reqGen = ++requestGenRef.current

    setState((prev) =>
      prev.agentId === normalizedAgentId ? { ...prev, loading: true, error: undefined } : prev,
    )

    try {
      const got = await fetchScopedTrajectoryPage(normalizedAgentId, { beforeSeq, signal: ac.signal })
      if (agentGen !== agentGenRef.current || reqGen !== requestGenRef.current || ac.signal.aborted) {
        return false
      }
      if (!got.rows.length) {
        setState((prev) =>
          prev.agentId === normalizedAgentId ? { ...prev, hasMore: false, loading: false } : prev,
        )
        return false
      }
      setState((prev) => {
        if (prev.agentId !== normalizedAgentId) return prev
        const seen = new Set(prev.rows.map((row) => row.seq))
        const merged = [...got.rows.filter((row) => !seen.has(row.seq)), ...prev.rows].sort(
          (a, b) => a.seq - b.seq,
        )
        return {
          agentId: normalizedAgentId,
          rows: merged,
          hasMore: got.hasMore,
          loading: false,
          error: undefined,
        }
      })
      return true
    } catch (error) {
      if (agentGen !== agentGenRef.current || reqGen !== requestGenRef.current || ac.signal.aborted) {
        return false
      }
      const errMsg = error instanceof Error ? error.message : String(error)
      setState((prev) =>
        prev.agentId === normalizedAgentId ? { ...prev, loading: false, error: errMsg } : prev,
      )
      return false
    } finally {
      if (inflightRef.current === ac) inflightRef.current = null
    }
  }, [normalizedAgentId])

  const isCurrent = state.agentId === normalizedAgentId
  return {
    agentId: normalizedAgentId,
    rows: isCurrent ? state.rows : EMPTY_TRAJECTORY_ROWS,
    hasMore: isCurrent ? state.hasMore : false,
    loading: isCurrent ? state.loading : Boolean(normalizedAgentId),
    error: isCurrent ? state.error : undefined,
    refresh,
    loadOlder,
  }
}

async function loadTrajectoryEventDetailBundle(
  fetchDetail: ((seq: number) => Promise<SessionEvent | null>) | undefined,
  fetchRequest: ((seq: number) => Promise<{ messages: DerivedMessage[]; toolsTokens: number }>) | undefined,
  agentId: string | null,
  selectedSeq: number,
  isCancelled: () => boolean,
  onEvent: (event: SessionEvent | null) => void,
  onRequest: (request: { messages: DerivedMessage[]; toolsTokens: number }) => void,
  onError: (error: string) => void,
) {
  try {
    const event = fetchDetail
      ? await fetchDetail(selectedSeq)
      : agentId
        ? await loadEventDetail(agentId, selectedSeq)
        : null
    if (isCancelled()) return
    onEvent(event)
    if (event?.type === 'assistant/message') {
      const request = fetchRequest
        ? await fetchRequest(selectedSeq)
        : agentId
          ? await loadEventRequest(agentId, selectedSeq)
          : { messages: [], toolsTokens: 0 }
      if (!isCancelled()) onRequest(request)
    }
  } catch (error) {
    if (!isCancelled()) onError(String(error))
  }
}

export interface TrajectoryPanelProps {
  agentId: string | null
  rows: TrajectoryRow[]
  focusCallId?: string | null
  trajectoryHasMore: boolean
  trajectoryLoading: boolean
  error?: string
  onLoadOlder?: () => Promise<unknown> | void
  onRefresh?: () => Promise<unknown> | void
  fetchEventDetail?: (seq: number) => Promise<SessionEvent | null>
  fetchEventRequest?: (seq: number) => Promise<{ messages: DerivedMessage[]; toolsTokens: number }>
}

export const TrajectoryPanel = memo(function TrajectoryPanel({
  agentId,
  rows,
  focusCallId = null,
  trajectoryHasMore,
  trajectoryLoading,
  error,
  onLoadOlder,
  onRefresh,
  fetchEventDetail,
  fetchEventRequest,
}: TrajectoryPanelProps) {
  const t = useT(CHAT_I18N_NS)

  const [viewMode, setViewMode] = useState<TrajectoryViewMode>('waterfall')
  const [filter, setFilter] = useState<WaterfallFilter>('all')
  const [selected, setSelected] = useState<SelectedDetail | null>(null)
  const [detailEvent, setDetailEvent] = useState<SessionEvent | null>(null)
  const [detailRequest, setDetailRequest] = useState<{ messages: DerivedMessage[]; toolsTokens: number } | null>(
    null,
  )
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | undefined>()
  /** turn key → collapsed */
  const [collapsedTurns, setCollapsedTurns] = useState<Record<string, boolean>>({})
  /** step key → collapsed */
  const [collapsedSteps, setCollapsedSteps] = useState<Record<string, boolean>>({})

  const waterfall = useMemo(() => buildTrajectoryWaterfall(rows), [rows])
  const visibleTurns = useMemo(() => filterWaterfallTurns(waterfall.turns, filter), [waterfall.turns, filter])
  const rulerTicks = useMemo(() => buildRulerTicks(waterfall.scaleMs), [waterfall.scaleMs])
  const rawGroups = useMemo(() => groupRowsByTurn(rows), [rows])
  const cumulative = useMemo(() => sumTrajectoryRowUsage(rows), [rows])

  const activeSelected = selected && selected.agentId === agentId ? selected : null
  const selectedSeq = activeSelected?.activeSeq ?? null

  // 自动滚动到最新：当轨迹更新且用户靠近底部时，滚动到最新部分
  const listRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const prevAgentIdRef = useRef(agentId)

  useEffect(() => {
    if (prevAgentIdRef.current !== agentId) {
      prevAgentIdRef.current = agentId
      setSelected(null)
      setDetailEvent(null)
      setDetailRequest(null)
      setDetailError(undefined)
      setDetailLoading(false)
      setCollapsedTurns({})
      setCollapsedSteps({})
    }
    stickToBottomRef.current = true
  }, [agentId])

  useEffect(() => {
    const el = listRef.current
    if (!el) return

    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight
      stickToBottomRef.current = distance <= TRAJ_NEAR_BOTTOM_PX
    }
    onScroll()
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
    }
  }, [agentId, rows.length > 0, viewMode])

  const sticksKey = `${rows.length}:${waterfall.turns.length}:${viewMode}`

  useLayoutEffect(() => {
    if (!stickToBottomRef.current || rows.length === 0) return
    const el = listRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [sticksKey, rows.length, waterfall.turns.length])

  useEffect(() => {
    if (!focusCallId) return
    for (const turn of waterfall.turns) {
      const span = turn.allSpans.find((item) => item.callId === focusCallId)
      if (span) {
        setFilter('all')
        setCollapsedTurns((prev) => (prev[turn.key] ? { ...prev, [turn.key]: false } : prev))
        if (span.step != null) {
          const stepKey = `${turn.key}:step:${span.step}`
          setCollapsedSteps((prev) => (prev[stepKey] ? { ...prev, [stepKey]: false } : prev))
        }
        setSelected({
          agentId,
          spanId: span.id,
          title: span.title,
          callSeq: span.callSeq,
          resultSeq: span.resultSeq,
          status: span.status,
          durationMs: span.durationMs,
          activeSeq: span.status === 'error' && span.resultSeq != null ? span.resultSeq : span.primarySeq,
        })
        break
      }
    }
    document.getElementById(`traj-call-${focusCallId}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [agentId, focusCallId, waterfall.turns])

  const selectedRowKey = useMemo(() => {
    if (selectedSeq == null) return null
    const hit = rows.find((row) => row.seq === selectedSeq)
    return hit ? `${hit.seq}:${hit.type}` : null
  }, [rows, selectedSeq])

  useEffect(() => {
    if (selectedSeq == null) {
      setDetailEvent(null)
      setDetailRequest(null)
      setDetailError(undefined)
      return
    }
    if (selectedRowKey == null) {
      setSelected(null)
      return
    }
    let cancelled = false
    setDetailLoading(true)
    setDetailError(undefined)
    setDetailEvent(null)
    setDetailRequest(null)
    void runWithFinally(
      () =>
        loadTrajectoryEventDetailBundle(
          fetchEventDetail,
          fetchEventRequest,
          agentId,
          selectedSeq,
          () => cancelled,
          setDetailEvent,
          setDetailRequest,
          setDetailError,
        ),
      () => {
        if (!cancelled) setDetailLoading(false)
      },
    )
    return () => {
      cancelled = true
    }
  }, [selectedSeq, selectedRowKey, agentId, fetchEventDetail, fetchEventRequest])

  const openSpanDetail = (span: WaterfallSpan) => {
    const initialSeq =
      span.status === 'error' && span.resultSeq != null ? span.resultSeq : span.primarySeq
    setSelected({
      agentId,
      spanId: span.id,
      title: span.kind === 'tool' ? span.title : spanKindBadgeLabel(span, t),
      callSeq: span.callSeq,
      resultSeq: span.resultSeq,
      status: span.status,
      durationMs: span.durationMs,
      activeSeq: initialSeq,
    })
  }

  const openRawRowDetail = (row: TrajectoryRow) => {
    setSelected({
      agentId,
      activeSeq: row.seq,
      title: row.type,
    })
  }

  if (!agentId) {
    return (
      <div className="traj-empty">
        <p className="traj-empty-title">{t('traj.noSessionTitle')}</p>
        <p className="traj-empty-body">{t('traj.noSessionBody')}</p>
      </div>
    )
  }

  if (!rows.length && trajectoryLoading) {
    return (
      <div className="traj-empty">
        <p className="traj-empty-title">{t('traj.loadingLog')}</p>
      </div>
    )
  }

  if (!rows.length && error && !trajectoryLoading) {
    return (
      <div className="traj-empty" data-testid="traj-error">
        <p className="traj-empty-title">{error}</p>
        {onRefresh ? (
          <button
            type="button"
            className="traj-mode-btn"
            data-testid="traj-retry"
            onClick={() => void onRefresh()}
          >
            {t('traj.refresh')}
          </button>
        ) : null}
      </div>
    )
  }

  const filterItems: Array<{ key: WaterfallFilter; label: string; count?: number; isDanger?: boolean }> = [
    { key: 'all', label: t('traj.filter.all') },
    { key: 'tools', label: t('traj.filter.tools'), count: waterfall.totalTools || undefined },
    { key: 'llm', label: t('traj.filter.llm'), count: waterfall.totalLlm || undefined },
    {
      key: 'errors',
      label: t('traj.filter.errors'),
      count: waterfall.totalErrors || undefined,
      isDanger: waterfall.totalErrors > 0,
    },
  ]

  const renderSpanRow = (span: WaterfallSpan, indented: boolean) => {
    const isFocused =
      Boolean(focusCallId && span.callId === focusCallId) ||
      (activeSelected?.spanId ? activeSelected.spanId === span.id : selectedSeq === span.primarySeq)
    const badgeLabel = spanKindBadgeLabel(span, t)
    const showSubtitle = Boolean(span.subtitle && span.subtitle !== badgeLabel)
    return (
      <button
        key={span.id}
        type="button"
        id={span.callId ? `traj-call-${span.callId}` : undefined}
        role="row"
        data-testid={`traj-span-${span.id}`}
        data-span-kind={span.kind}
        data-span-status={span.status}
        className={`traj-wf-row traj-wf-span${indented ? ' is-indented' : ''}${isFocused ? ' traj-row-focus' : ''}${
          span.status === 'error' ? ' is-error' : ''
        }${span.kind === 'llm' ? ' is-llm' : ''}`}
        onClick={() => openSpanDetail(span)}
        {...pickDomAttrs(
          'event',
          String(span.primarySeq),
          pickPreview(`${span.title} ${span.subtitle}`) || span.title,
        )}
      >
        <span className="traj-wf-col-name">
          <span className={`traj-wf-dot ${spanBarTone(span)}`} aria-hidden />
          <span className={`traj-wf-kind ${spanBarTone(span)}`} title={span.rawType}>
            {badgeLabel}
          </span>
          {span.status === 'error' ? (
            <span className="traj-wf-status-pill is-error">{t('traj.status.error')}</span>
          ) : span.status === 'pending' ? (
            <span className="traj-wf-status-pill is-pending">{t('traj.status.pending')}</span>
          ) : null}
          {showSubtitle ? (
            <span className="traj-wf-subtitle" title={span.subtitle}>
              {span.subtitle}
            </span>
          ) : null}
        </span>
        <span className="traj-wf-col-dur">{formatDurationMs(span.durationMs)}</span>
        <span className="traj-wf-col-usage">
          <UsageInline usage={span.usage} histPct={span.usage?.histPct} />
        </span>
        <WaterfallBarCell
          offsetMs={span.offsetMs}
          durationMs={span.durationMs}
          scaleMs={waterfall.scaleMs}
          toneClassName={spanBarTone(span)}
          isPoint={span.isPoint}
          hasTiming={waterfall.hasTiming}
        />
      </button>
    )
  }

  const renderStepSection = (turn: WaterfallTurnGroup, step: WaterfallStepEnvelope) => {
    const stepCollapsed = Boolean(collapsedSteps[step.key])
    const stepSummaryParts: string[] = []
    if (step.toolCount > 0) stepSummaryParts.push(`${step.toolCount} tool${step.toolCount > 1 ? 's' : ''}`)
    if (step.llmCount > 0) stepSummaryParts.push(`${step.llmCount} LLM`)
    if (step.errorCount > 0) stepSummaryParts.push(`${step.errorCount} err`)
    return (
      <div key={step.key} className={`traj-wf-step-group${stepCollapsed ? ' is-collapsed' : ''}`}>
        <button
          type="button"
          className="traj-wf-row traj-wf-step-bar"
          aria-expanded={!stepCollapsed}
          data-testid={`traj-step-${turn.turn ?? 'meta'}-${step.step}`}
          onClick={() => setCollapsedSteps((prev) => ({ ...prev, [step.key]: !prev[step.key] }))}
        >
          <span className="traj-wf-col-name">
            <FoldCaret open={!stepCollapsed} />
            <span className="traj-wf-step-label">Step {step.step}</span>
            {stepSummaryParts.length > 0 ? (
              <span className="traj-wf-step-meta">{stepSummaryParts.join(' · ')}</span>
            ) : null}
          </span>
          <span className="traj-wf-col-dur">{formatDurationMs(step.durationMs)}</span>
          <span className="traj-wf-col-usage">
            <UsageInline usage={step.usage} />
          </span>
          <WaterfallBarCell
            offsetMs={step.offsetMs}
            durationMs={step.durationMs}
            scaleMs={waterfall.scaleMs}
            toneClassName={step.errorCount > 0 ? 'is-step-error' : 'is-step'}
            hasTiming={waterfall.hasTiming}
          />
        </button>
        {stepCollapsed ? null : step.spans.map((span) => renderSpanRow(span, true))}
      </div>
    )
  }

  return (
    <div
      className={`traj-root${selectedSeq != null ? ' traj-root-split' : ''}${!rows.length ? ' traj-root-empty' : ''}`}
      data-traj-agent-id={agentId}
    >
      <div className="traj-pane">
        <div className="traj-meta">
          {trajectoryHasMore ? (
            <button
              type="button"
              className="traj-meta-earlier"
              title={t('traj.loadEarlierTurns')}
              aria-label={t('traj.loadEarlierTurns')}
              disabled={trajectoryLoading || !onLoadOlder}
              onClick={() => void onLoadOlder?.()}
            >
              <ArrowUpIcon aria-hidden className="size-3" />
            </button>
          ) : null}

          {onRefresh ? (
            <button
              type="button"
              className="traj-meta-earlier"
              data-testid="traj-refresh"
              title={t('traj.refresh')}
              aria-label={t('traj.refresh')}
              disabled={trajectoryLoading}
              onClick={() => void onRefresh()}
            >
              <ArrowPathIcon aria-hidden className={`size-3${trajectoryLoading ? ' animate-spin' : ''}`} />
            </button>
          ) : null}

          {viewMode === 'waterfall' ? (
            <div className="traj-filters" role="group" aria-label="Filter trajectory spans">
              {filterItems.map((item) => {
                const active = filter === item.key
                return (
                  <button
                    key={item.key}
                    type="button"
                    data-testid={`traj-filter-${item.key}`}
                    aria-pressed={active}
                    className={`traj-filter-btn${active ? ' is-active' : ''}${item.isDanger ? ' is-danger' : ''}`}
                    onClick={() => setFilter(item.key)}
                  >
                    <span>{item.label}</span>
                    {item.count ? <span className="traj-filter-count">{item.count}</span> : null}
                  </button>
                )
              })}
            </div>
          ) : null}

          <button
            type="button"
            data-testid="traj-mode-toggle"
            className={`traj-mode-btn${viewMode === 'raw' ? ' is-active' : ''}`}
            aria-pressed={viewMode === 'raw'}
            onClick={() => setViewMode((prev) => (prev === 'waterfall' ? 'raw' : 'waterfall'))}
          >
            {viewMode === 'waterfall' ? t('traj.mode.raw') : t('traj.mode.waterfall')}
          </button>

          <span className="traj-meta-stat">
            {rows.length} events
            <span className="traj-meta-sep">·</span>
            {waterfall.turns.length} turns
          </span>
          <span className="traj-meta-usage" title={t('traj.usageTitle')}>
            <span className="traj-meta-usage-label">usage</span>
            <UsageInline usage={cumulative} />
          </span>
        </div>

        {viewMode === 'waterfall' ? (
          <>
            <div className="traj-wf-head" role="row">
              <span className="traj-wf-col-name">{t('traj.col.name')}</span>
              <span className="traj-wf-col-dur">{t('traj.col.duration')}</span>
              <span className="traj-wf-col-usage">{t('traj.col.usage')}</span>
              <span className="traj-wf-col-bar traj-wf-ruler" data-testid="traj-wf-ruler" aria-label={t('traj.col.waterfall')}>
                {rulerTicks.map((tick) => (
                  <span
                    key={tick.pct}
                    className={`traj-wf-tick${tick.pct === 0 ? ' is-start' : tick.pct === 100 ? ' is-end' : ''}`}
                    style={{ left: `${tick.pct}%` }}
                  >
                    {tick.label}
                  </span>
                ))}
              </span>
            </div>

            <div ref={listRef} className="traj-list" role="rowgroup" data-testid="traj-waterfall-list">
              {visibleTurns.length === 0 && rows.length > 0 ? (
                <div className="traj-filter-empty">{t('traj.emptyFilter')}</div>
              ) : null}
              {visibleTurns.map((turn) => {
                const turnCollapsed = Boolean(collapsedTurns[turn.key])
                const showSteps = turn.steps.length > 1 || (turn.steps.length === 1 && turn.steps[0]!.spans.length > 0)
                return (
                  <div key={turn.key} className={`traj-group${turnCollapsed ? ' is-collapsed' : ''}`}>
                    <button
                      type="button"
                      className={`traj-wf-row traj-wf-turn-bar${turn.status === 'error' ? ' is-error' : ''}`}
                      aria-expanded={!turnCollapsed}
                      data-testid={`traj-turn-${turn.turn ?? 'meta'}`}
                      onClick={() => setCollapsedTurns((prev) => ({ ...prev, [turn.key]: !prev[turn.key] }))}
                      {...pickDomAttrs(
                        'turn',
                        turn.turn == null ? 'meta' : String(turn.turn),
                        turn.turn == null ? 'meta' : `Turn ${turn.turn}`,
                      )}
                    >
                      <span className="traj-wf-col-name">
                        <FoldCaret open={!turnCollapsed} />
                        <span className="traj-wf-turn-title">
                          {turn.turn == null ? 'meta' : `Turn ${turn.turn}`}
                        </span>
                        <span className="traj-wf-turn-count">{turn.allSpans.length}</span>
                        {turn.reason && turn.reason !== 'complete' ? (
                          <span className={`traj-wf-reason is-${turn.status}`}>{turn.reason}</span>
                        ) : null}
                      </span>
                      <span className="traj-wf-col-dur">{formatDurationMs(turn.durationMs)}</span>
                      <span className="traj-wf-col-usage">
                        <UsageInline usage={turn.usage} />
                      </span>
                      <WaterfallBarCell
                        offsetMs={turn.startTs !== undefined ? 0 : undefined}
                        durationMs={turn.durationMs}
                        scaleMs={waterfall.scaleMs}
                        toneClassName={turn.status === 'error' ? 'is-turn-error' : 'is-turn'}
                        hasTiming={waterfall.hasTiming}
                      />
                    </button>

                    {turnCollapsed ? null : (
                      <>
                        {turn.looseSpans.map((span) => renderSpanRow(span, false))}
                        {showSteps ? turn.steps.map((step) => renderStepSection(turn, step)) : null}
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          </>
        ) : (
          <>
            <div className="traj-head" role="row">
              <span className="traj-col-seq">#</span>
              <span className="traj-col-type">type</span>
              <span className="traj-col-summary">summary</span>
              <span className="traj-col-usage">usage</span>
            </div>

            <div ref={listRef} className="traj-list" role="rowgroup" data-testid="traj-raw-list">
              {rawGroups.map((group) => {
                const turnKey = group.key
                const turnCollapsed = Boolean(collapsedTurns[turnKey])
                const visibleRows = turnCollapsed
                  ? []
                  : filterCollapsedSteps(group.rows, group.turn, collapsedSteps)
                return (
                  <div key={group.key} className={`traj-group${turnCollapsed ? ' is-collapsed' : ''}`}>
                    <button
                      type="button"
                      className="traj-group-bar"
                      aria-expanded={!turnCollapsed}
                      onClick={() => setCollapsedTurns((prev) => ({ ...prev, [turnKey]: !prev[turnKey] }))}
                      {...pickDomAttrs(
                        'turn',
                        group.turn == null ? 'meta' : String(group.turn),
                        group.turn == null ? 'meta' : `Turn ${group.turn}`,
                      )}
                    >
                      <span className="traj-group-bar-left">
                        <FoldCaret open={!turnCollapsed} />
                        <span>{group.turn == null ? 'meta' : `Turn ${group.turn}`}</span>
                      </span>
                      <span>{group.rows.length}</span>
                    </button>
                    {visibleRows.map((row) => {
                      const focused =
                        Boolean(focusCallId && row.callId === focusCallId) || selectedSeq === row.seq
                      const tone = toneOf(row.type)
                      const isStepStart = row.type === 'step/start'
                      const stepKey =
                        isStepStart && row.turn != null && row.step != null
                          ? `raw:${row.turn}:${row.step}`
                          : null
                      const stepCollapsed = stepKey ? Boolean(collapsedSteps[stepKey]) : false
                      return (
                        <div key={row.id ?? `tr-${row.seq}`} className="traj-row-wrap">
                          {isStepStart && stepKey ? (
                            <button
                              type="button"
                              className="traj-step-fold"
                              aria-expanded={!stepCollapsed}
                              aria-label={stepCollapsed ? 'Expand step' : 'Collapse step'}
                              onClick={(event) => {
                                event.stopPropagation()
                                setCollapsedSteps((prev) => ({ ...prev, [stepKey]: !prev[stepKey] }))
                              }}
                            >
                              <FoldCaret open={!stepCollapsed} />
                            </button>
                          ) : (
                            <span className="traj-step-fold-spacer" aria-hidden />
                          )}
                          <button
                            type="button"
                            id={row.callId ? `traj-call-${row.callId}` : undefined}
                            role="row"
                            className={`traj-row traj-depth-${row.depth ?? 0}${focused ? ' traj-row-focus' : ''}${
                              row.type === 'assistant/message' ? ' traj-row-assistant' : ''
                            }`}
                            onClick={() => openRawRowDetail(row)}
                            {...pickDomAttrs(
                              'event',
                              String(row.seq),
                              pickPreview(`${row.type} ${row.summary}`) || row.type,
                            )}
                          >
                            <span className="traj-col-seq">{row.seq}</span>
                            <span className="traj-col-type">
                              <span className={toneClass[tone]} title={row.type}>
                                {row.type}
                              </span>
                            </span>
                            <span className="traj-col-summary" title={row.summary}>
                              {row.summary}
                            </span>
                            <span className="traj-col-usage">
                              <UsageInline usage={row.usage} histPct={row.usage?.histPct} />
                            </span>
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>

      {selectedSeq != null ? (
        <aside className="traj-detail" aria-label="Event detail" data-testid="traj-detail-pane">
          <div className="traj-detail-head">
            <div className="traj-detail-head-main">
              <div className="traj-detail-title-row">
                <span className="traj-detail-title">
                  {activeSelected?.title ? `${activeSelected.title} · #${selectedSeq}` : `#${selectedSeq}`}
                </span>
                {activeSelected?.durationMs !== undefined ? (
                  <span className="traj-detail-dur">{formatDurationMs(activeSelected.durationMs)}</span>
                ) : null}
                {activeSelected?.status === 'error' ? (
                  <span className="traj-wf-status-pill is-error">{t('traj.status.error')}</span>
                ) : activeSelected?.status === 'pending' ? (
                  <span className="traj-wf-status-pill is-pending">{t('traj.status.pending')}</span>
                ) : null}
              </div>
              <div className="traj-detail-type">{detailEvent?.type ?? (detailLoading ? 'loading…' : '—')}</div>
              {activeSelected?.callSeq != null && activeSelected?.resultSeq != null ? (
                <div className="traj-detail-switcher" role="tablist" aria-label="Tool span events">
                  <button
                    type="button"
                    role="tab"
                    data-testid="traj-detail-tab-call"
                    aria-selected={activeSelected.activeSeq === activeSelected.callSeq}
                    className={`traj-detail-switch-btn${activeSelected.activeSeq === activeSelected.callSeq ? ' is-active' : ''}`}
                    onClick={() =>
                      setSelected((prev) => (prev && prev.callSeq != null ? { ...prev, activeSeq: prev.callSeq } : prev))
                    }
                  >
                    {t('traj.detail.call')} #{activeSelected.callSeq}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    data-testid="traj-detail-tab-result"
                    aria-selected={activeSelected.activeSeq === activeSelected.resultSeq}
                    className={`traj-detail-switch-btn${activeSelected.activeSeq === activeSelected.resultSeq ? ' is-active' : ''}`}
                    onClick={() =>
                      setSelected((prev) =>
                        prev && prev.resultSeq != null ? { ...prev, activeSeq: prev.resultSeq } : prev,
                      )
                    }
                  >
                    {t('traj.detail.result')} #{activeSelected.resultSeq}
                  </button>
                </div>
              ) : null}
            </div>
            <button type="button" className="traj-detail-close" onClick={() => setSelected(null)}>
              {t('traj.close')}
            </button>
          </div>
          {detailLoading ? <div className="traj-detail-body">{t('traj.loadingDetail')}</div> : null}
          {detailError ? <div className="traj-detail-body">{detailError}</div> : null}
          {!detailLoading && detailEvent ? (
            <EventDetailBody event={detailEvent} request={detailRequest ?? undefined} />
          ) : null}
        </aside>
      ) : null}
    </div>
  )
})

export const ScopedTrajectoryView = memo(function ScopedTrajectoryView({
  targetAgentId,
  snapshot,
}: {
  targetAgentId: string | null | undefined
  snapshot?: TrajectorySnapshotBus
}) {
  const scoped = useScopedTrajectory(targetAgentId, { snapshot })
  return (
    <TrajectoryPanel
      agentId={scoped.agentId}
      rows={scoped.rows}
      trajectoryHasMore={scoped.hasMore}
      trajectoryLoading={scoped.loading}
      error={scoped.error}
      onLoadOlder={scoped.loadOlder}
      onRefresh={scoped.refresh}
    />
  )
})

const SessionTrajectoryView = memo(function SessionTrajectoryView(props: SlotProps) {
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView>
  const sessionView = props.sessionView as SessionViewService | undefined
  const sessionSource = sessionView ?? useSessionView
  const rows = useSessionViewValue(sessionSource, (state) => state.trajectory)
  const focusCallId = useSessionViewValue(sessionSource, (state) => state.focusCallId)
  const agentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const trajectoryHasMore = useSessionViewValue(sessionSource, (state) => state.trajectoryHasMore)
  const trajectoryLoading = useSessionViewValue(sessionSource, (state) => state.trajectoryLoading)

  const onLoadOlder = useMemo(
    () =>
      typeof sessionView?.loadOlderTrajectory === 'function'
        ? () => sessionView.loadOlderTrajectory()
        : undefined,
    [sessionView],
  )
  const onRefresh = useMemo(
    () =>
      typeof sessionView?.refreshTrajectoryIndex === 'function'
        ? () => sessionView.refreshTrajectoryIndex()
        : undefined,
    [sessionView],
  )
  const fetchEventDetail = useMemo(
    () =>
      typeof sessionView?.fetchEventDetail === 'function'
        ? (seq: number) => sessionView.fetchEventDetail(seq)
        : undefined,
    [sessionView],
  )
  const fetchEventRequest = useMemo(
    () =>
      typeof sessionView?.fetchEventRequest === 'function'
        ? (seq: number) => sessionView.fetchEventRequest(seq)
        : undefined,
    [sessionView],
  )

  return (
    <TrajectoryPanel
      agentId={agentId}
      rows={rows}
      focusCallId={focusCallId}
      trajectoryHasMore={trajectoryHasMore}
      trajectoryLoading={trajectoryLoading}
      onLoadOlder={onLoadOlder}
      onRefresh={onRefresh}
      fetchEventDetail={fetchEventDetail}
      fetchEventRequest={fetchEventRequest}
    />
  )
})

export type TrajectoryViewProps = SlotProps & {
  /** 指定目标 agentId 时走完全隔离的独立轨迹状态，绝不读取或覆盖左侧主代理 sessionView.state.trajectory。 */
  targetAgentId?: string | null
  snapshot?: TrajectorySnapshotBus
}

export const TrajectoryView = memo(function TrajectoryView(props: TrajectoryViewProps) {
  if (props.targetAgentId !== undefined) {
    return <ScopedTrajectoryView targetAgentId={props.targetAgentId} snapshot={props.snapshot} />
  }
  return <SessionTrajectoryView {...props} />
})

/** 折叠的 step（原始模式）：隐藏 step/start 之后到对应 step/end（含）之间的行，start 行本身保留。 */
function filterCollapsedSteps(
  rows: TrajectoryRow[],
  turn: number | null,
  collapsedSteps: Record<string, boolean>,
): TrajectoryRow[] {
  const out: TrajectoryRow[] = []
  let hiding: string | null = null
  for (const row of rows) {
    if (hiding) {
      if (row.type === 'step/end' && turn != null && row.step != null && `raw:${turn}:${row.step}` === hiding) {
        hiding = null
      }
      continue
    }
    out.push(row)
    if (row.type === 'step/start' && turn != null && row.step != null) {
      const key = `raw:${turn}:${row.step}`
      if (collapsedSteps[key]) hiding = key
    }
  }
  return out
}

export function EventDetailBody({
  event,
  request,
}: {
  event: SessionEvent
  request?: { messages: DerivedMessage[]; toolsTokens: number }
}) {
  const fields = detailFields(event, request?.messages)
  const usage = event.type === 'assistant/message' ? event.usage : undefined
  return (
    <div className="traj-detail-body">
      <dl className="traj-detail-meta">
        <div>
          <dt>seq</dt>
          <dd>{event.seq}</dd>
        </div>
        <div>
          <dt>ts</dt>
          <dd>{typeof event.ts === 'number' && Number.isFinite(event.ts) ? new Date(event.ts).toISOString() : '—'}</dd>
        </div>
        {fields.map((field) => (
          <div key={field.label}>
            <dt>{field.label}</dt>
            <dd>{field.value}</dd>
          </div>
        ))}
      </dl>
      {usage ? <UsageCard usage={usage} /> : null}
      {request ? <RequestDetail request={request.messages} toolsTokens={request.toolsTokens} /> : null}
      {event.type === 'assistant/message' ? (
        <ResponsePanel event={event} />
      ) : (
        <pre className="traj-detail-json">{JSON.stringify(event, null, 2)}</pre>
      )}
    </div>
  )
}

function msgContent(m: DerivedMessage): string {
  if (typeof m.content === 'string' && m.content) return m.content
  if (m.tool_calls?.length) return JSON.stringify(m.tool_calls)
  if (m.tool_call_id) return `#${m.tool_call_id}`
  return ''
}

interface SplitRequest {
  system?: DerivedMessage
  toolsTokens: number
  history: DerivedMessage[]
  current?: DerivedMessage
}

/** 把 request 切分为 系统提示 / 工具定义 / 历史上下文 / 本轮消息 四类。 */
function splitRequest(messages: DerivedMessage[], toolsTokens: number): SplitRequest {
  let system: DerivedMessage | undefined
  let lastUserIndex = -1
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'system' && !system) system = m
    if (m.role === 'user') lastUserIndex = i
  }
  const history: DerivedMessage[] = []
  let current: DerivedMessage | undefined
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m === system) continue
    if (i === lastUserIndex) current = m
    else history.push(m)
  }
  return { system, toolsTokens, history, current }
}

/** 单个 message 的内容块（含 role 标签与摘要）。 */
function MessageEntry({ message, index }: { message: DerivedMessage; index: number }) {
  const t = useT(CHAT_I18N_NS)
  const preview = msgContent(message)
  const truncated = preview.length > 240 ? `${preview.slice(0, 240)}…` : preview
  const expanded = preview.length <= 240
  return (
    <article key={`${message.role}-${index}`} className="traj-io-msg">
      <header className="traj-io-msg-head">
        <span className={`traj-io-role traj-io-role-${message.role}`}>{message.role}</span>
        {message.tool_call_id ? <span className="traj-io-meta">#{message.tool_call_id}</span> : null}
        {message.tool_calls?.length ? (
          <span className="traj-io-meta">{message.tool_calls.length} tool_calls</span>
        ) : null}
      </header>
      {expanded ? (
        <>
          {message.content ? <pre className="traj-io-msg-body">{message.content}</pre> : null}
          {message.tool_calls?.length ? (
            <pre className="traj-io-msg-body traj-io-msg-tools">{JSON.stringify(message.tool_calls, null, 2)}</pre>
          ) : null}
          {!message.content && !message.tool_calls?.length ? (
            <pre className="traj-io-msg-body traj-io-msg-empty">(empty content)</pre>
          ) : null}
        </>
      ) : (
        <details className="traj-io-msg-folds">
          <summary className="traj-io-msg-folds-summary">{t('traj.charsParen', { count: preview.length })}</summary>
          <pre className="traj-io-msg-body">{truncated}</pre>
          {message.tool_calls?.length ? (
            <pre className="traj-io-msg-body traj-io-msg-tools">{JSON.stringify(message.tool_calls, null, 2)}</pre>
          ) : null}
        </details>
      )}
    </article>
  )
}

/** 折叠块：标题 + 可展开内容。 */
function CollapseSection({
  label,
  badge,
  children,
}: {
  label: string
  badge?: string | number
  children: ReactNode
}) {
  return (
    <details className="traj-sec" open>
      <summary className="traj-sec-summary">
        <span className="traj-sec-label">{label}</span>
        {badge != null ? <span className="traj-sec-badge">{badge}</span> : null}
      </summary>
      <div className="traj-sec-body">{children}</div>
    </details>
  )
}

/** 历史上下文：默认展示最近 HISTORY_PAGE 条，向下滚动加载更早（分页）。 */
const HISTORY_PAGE = 10
function HistorySection({ history }: { history: DerivedMessage[] }) {
  const t = useT(CHAT_I18N_NS)
  const [shown, setShown] = useState(HISTORY_PAGE)
  const desc = useMemo(() => [...history].reverse(), [history])
  const visible = desc.slice(0, shown)
  const hasMore = shown < desc.length
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 80 && hasMore) {
      setShown((p) => Math.min(desc.length, p + HISTORY_PAGE))
    }
  }
  return (
    <div className="traj-sec-history" onScroll={onScroll}>
      {visible.map((m, i) => (
        <MessageEntry key={`h-${i}`} message={m} index={i} />
      ))}
      <div className="traj-sec-history-more">
        {hasMore ? (
          <button type="button" onClick={() => setShown((p) => Math.min(desc.length, p + HISTORY_PAGE))}>
            {t('traj.loadMoreHistory', { count: history.length - shown })}
          </button>
        ) : (
          <span>{t('traj.allHistoryLoaded', { count: history.length })}</span>
        )}
      </div>
    </div>
  )
}

/** 详情：4 个可折叠区块（系统提示 / 工具定义 / 历史上下文 / 本轮消息）。 */
function RequestDetail({ request, toolsTokens }: { request: DerivedMessage[]; toolsTokens: number }) {
  const t = useT(CHAT_I18N_NS)
  const split = useMemo(() => splitRequest(request, toolsTokens), [request, toolsTokens])
  return (
    <div className="traj-detail-sections">
      <CollapseSection label={t('traj.section.systemPrompt')} badge={split.system ? `${split.system.content?.length ?? 0} chars` : '—'}>
        {split.system ? (
          <pre className="traj-io-msg-body">{split.system.content}</pre>
        ) : (
          <pre className="traj-io-msg-body traj-io-msg-empty">{t('traj.section.noSystemPrompt')}</pre>
        )}
      </CollapseSection>

      <CollapseSection label={t('traj.section.toolDefs')} badge={`≈ ${formatTokens(toolsTokens)}`}>
        <pre className="traj-io-msg-body traj-io-msg-empty">
          {t('traj.section.toolSchemaOmitted', { tokens: formatTokens(toolsTokens) })}
        </pre>
      </CollapseSection>

      <CollapseSection label={t('traj.section.history')} badge={t('traj.section.historyCount', { count: split.history.length })}>
        {split.history.length ? (
          <HistorySection history={split.history} />
        ) : (
          <pre className="traj-io-msg-body traj-io-msg-empty">{t('traj.section.noHistory')}</pre>
        )}
      </CollapseSection>

      <CollapseSection label={t('traj.section.currentTurn')} badge={split.current ? `${split.current.content?.length ?? 0} chars` : '—'}>
        {split.current ? (
          <pre className="traj-io-msg-body">{split.current.content}</pre>
        ) : (
          <pre className="traj-io-msg-body traj-io-msg-empty">{t('traj.section.noCurrentTurn')}</pre>
        )}
      </CollapseSection>
    </div>
  )
}

function ResponsePanel({ event }: { event: Extract<SessionEvent, { type: 'assistant/message' }> }) {
  return (
    <section className="traj-io-card" aria-label="LLM response">
      <div className="traj-io-card-title">Response · assistant/message</div>
      {event.text ? <pre className="traj-io-msg-body">{event.text}</pre> : null}
      {event.tool_calls?.length ? (
        <pre className="traj-io-msg-body traj-io-msg-tools">{JSON.stringify(event.tool_calls, null, 2)}</pre>
      ) : null}
      {!event.text && !event.tool_calls?.length ? <pre className="traj-io-msg-body traj-io-msg-empty">(empty)</pre> : null}
    </section>
  )
}

function detailFields(
  event: SessionEvent,
  request?: DerivedMessage[],
): Array<{ label: string; value: string }> {
  if (event.type === 'user/message' || event.type === 'assistant/chunk' || event.type === 'system/prompt') {
    return [
      ...(event.type === 'user/message' && event.kind ? [{ label: 'kind', value: event.kind }] : []),
      { label: 'text', value: `${event.text.length} chars` },
    ]
  }
  if (event.type === 'assistant/message') {
    const rows = [{ label: 'text', value: `${event.text.length} chars` }]
    if (event.tool_calls?.length) rows.push({ label: 'tool_calls', value: String(event.tool_calls.length) })
    if (request) rows.push({ label: 'request', value: `${request.length} messages (derived)` })
    return rows
  }
  if (event.type === 'tool/call') {
    return [
      { label: 'name', value: event.name },
      { label: 'id', value: event.id },
      { label: 'arguments', value: `${event.arguments.length} chars` },
    ]
  }
  if (event.type === 'tool/result') {
    return [
      { label: 'name', value: event.name },
      { label: 'ok', value: event.ok ? 'true' : 'false' },
      { label: 'detail', value: `${event.detail.length} chars` },
    ]
  }
  if (event.type === 'turn/start' || event.type === 'turn/end') {
    return [
      { label: 'turn', value: String(event.turn) },
      ...('reason' in event ? [{ label: 'reason', value: event.reason }] : []),
    ]
  }
  if (event.type === 'step/start' || event.type === 'step/end') {
    return [
      { label: 'turn', value: String(event.turn) },
      { label: 'step', value: String(event.step) },
    ]
  }
  return []
}
