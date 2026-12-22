import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import {
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PlayIcon,
  PlusIcon,
  StopIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { AcpCliIcon } from '@biu/biu-ui/acp-cli-icon'
import { BiuOfficialAvatar } from '@biu/biu-ui/workspace-avatar'
import { useI18n } from '@biu/public-i18n/react'
import {
  PIPELINE_LOOP_DEFAULT_MAX_ITERATIONS,
  PIPELINE_LOOP_MAX_ITERATIONS,
  PIPELINE_LOOP_MIN_ITERATIONS,
  isPipelineNodeCompleted,
  localizeSessionMascotTitle,
  type PipelineHandoffMode,
  type PipelineLoopDagInfo,
  type PipelineLoopMode,
  type PipelineLoopStopReason,
} from '@biu/types/session'
import { apiFetch } from '@biu/web-client/api-client'
import { runWithFinally } from '@biu/web-client/async-utils'
import { getAgentStatusesSnapshot, subscribeAgentStatuses } from '@biu/web-client/agent-status'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import {
  bindSessionView,
  useSessionViewValue,
  type AgentActivityState,
  type SessionViewService,
} from '@biu/web-session-view'
import type { SlotProps } from '@biu/web-slots'
import { CHAT_I18N_NS } from './locales/index.ts'
import { getPipelineTabTarget } from './pipeline-tab-target.ts'
import './pipeline-dag.css'

export interface PipelineDagNodeDto {
  id: string
  title: string
  layer: number
  dependsOn: string[]
  dependents: string[]
  state: 'idle' | 'working' | 'waiting' | 'error'
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  completed: boolean
  blocked: boolean
  ready: boolean
  prereqCompleted: number
  prereqTotal: number
  handoffMode: PipelineHandoffMode
  pipelinePrompt?: string
  handoffTriggeredFrom?: Record<string, number>
  lastReplySummary: string
  runtime: 'native' | 'acp'
  acp?: { preset?: string; command?: string; model?: string; configOptions?: Record<string, string> }
  model?: string
  provider?: string
  mascot?: { shape: string; color: string; eye?: number }
  updatedAt: number
}

export interface PipelineDagResponseDto {
  pipelineKey: string
  worktreeKey: string
  worktreePath?: string
  branch?: string
  isPipelineBranch?: boolean
  rootAgentId: string
  title: string
  completedCount: number
  totalCount: number
  hadCycle?: boolean
  gitSummary?: string
  nodes: PipelineDagNodeDto[]
  edges: Array<{ from: string; to: string }>
  loop?: PipelineLoopDagInfo
}

const NODE_W = 228
const NODE_H = 104
const COL_GAP = 64
const ROW_GAP = 16
const STAGE_PAD = 24

export interface PositionedDagNode {
  node: PipelineDagNodeDto
  x: number
  y: number
}

export interface DagLayoutResult {
  width: number
  height: number
  nodes: PositionedDagNode[]
  nodeById: Map<string, PositionedDagNode>
}

export function computeLayeredDagLayout(nodes: readonly PipelineDagNodeDto[]): DagLayoutResult {
  const byLayer = new Map<number, PipelineDagNodeDto[]>()
  let maxLayer = 1
  for (const node of nodes) {
    const layer = Math.max(1, node.layer || 1)
    if (layer > maxLayer) maxLayer = layer
    const list = byLayer.get(layer) ?? []
    list.push(node)
    byLayer.set(layer, list)
  }

  let maxRows = 1
  for (const list of byLayer.values()) {
    if (list.length > maxRows) maxRows = list.length
  }

  const contentHeight = maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP
  const width = STAGE_PAD * 2 + maxLayer * NODE_W + Math.max(0, maxLayer - 1) * COL_GAP
  const height = STAGE_PAD * 2 + contentHeight

  const positioned: PositionedDagNode[] = []
  const nodeById = new Map<string, PositionedDagNode>()

  for (let layer = 1; layer <= maxLayer; layer += 1) {
    const col = byLayer.get(layer) ?? []
    if (!col.length) continue
    const colHeight = col.length * NODE_H + Math.max(0, col.length - 1) * ROW_GAP
    const startY = STAGE_PAD + Math.round((contentHeight - colHeight) / 2)
    const x = STAGE_PAD + (layer - 1) * (NODE_W + COL_GAP)
    col.forEach((node, idx) => {
      const item: PositionedDagNode = {
        node,
        x,
        y: startY + idx * (NODE_H + ROW_GAP),
      }
      positioned.push(item)
      nodeById.set(node.id, item)
    })
  }

  return { width, height, nodes: positioned, nodeById }
}

export function extractRootAgentIdFromPaneId(paneId?: string): string {
  if (!paneId) return ''
  const idx = paneId.indexOf('::')
  if (idx < 0) return ''
  const raw = paneId.slice(idx + 2).trim()
  if (raw.startsWith('loop:')) return ''
  return raw
}

export function extractLoopRunIdFromPaneId(paneId?: string): string {
  if (!paneId) return ''
  const prefix = 'pipeline::loop:'
  if (!paneId.startsWith(prefix)) return ''
  return paneId.slice(prefix.length).trim()
}

function buildPreviewHandoffPacket(
  node: PipelineDagNodeDto,
  nodesById: Map<string, PipelineDagNodeDto>,
  gitSummary: string,
): string {
  const sections: string[] = []
  const upstreams = node.dependsOn
    .map((id) => nodesById.get(id))
    .filter((item): item is PipelineDagNodeDto => Boolean(item))
  if (upstreams.length > 0) {
    const lines = upstreams.map((up) => {
      const reply = up.lastReplySummary.trim() || '—'
      return `${up.title} (${up.id}):\n${reply}`
    })
    sections.push(lines.join('\n\n'))
  }
  if (gitSummary.trim()) {
    sections.push(gitSummary.trim())
  }
  if (node.pipelinePrompt?.trim()) {
    sections.push(node.pipelinePrompt.trim())
  }
  return sections.join('\n\n---\n\n')
}

async function fetchPipelineJson(
  agentId: string,
  iteration: number | undefined,
  fallbackError: (status: number) => string,
): Promise<{ data?: PipelineDagResponseDto; error?: string }> {
  try {
    const query = iteration && iteration >= 1 ? `?iteration=${iteration}` : ''
    const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/pipeline${query}`)
    const body = (await res.json().catch(() => null)) as (PipelineDagResponseDto & { error?: string }) | null
    if (!res.ok || !body || !Array.isArray(body.nodes)) {
      return { error: body?.error || fallbackError(res.status) }
    }
    return { data: body }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

async function postEnablePipelineLoop(
  agentId: string,
  payload: {
    maxIterations: number
    loopMode: PipelineLoopMode
    stopOnNoChange: boolean
    seedPrompt?: string
  },
  fallbackError: (status: number) => string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/pipeline/loop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    if (!res.ok) return { ok: false, error: body?.error || fallbackError(res.status) }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function patchPipelineLoopMode(
  loopRunId: string,
  loopMode: PipelineLoopMode,
  fallbackError: (status: number) => string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await apiFetch(`/api/pipeline-loops/${encodeURIComponent(loopRunId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loopMode }),
    })
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    if (!res.ok) return { ok: false, error: body?.error || fallbackError(res.status) }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function postPipelineLoopAction(
  loopRunId: string,
  action: 'continue' | 'stop',
  fallbackError: (status: number) => string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await apiFetch(`/api/pipeline-loops/${encodeURIComponent(loopRunId)}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    if (!res.ok) return { ok: false, error: body?.error || fallbackError(res.status) }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function postHandoffStart(
  nodeId: string,
  fallbackError: (status: number) => string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await apiFetch(`/api/agents/${encodeURIComponent(nodeId)}/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    if (!res.ok) {
      return { ok: false, error: body?.error || fallbackError(res.status) }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function patchHandoffMode(
  nodeId: string,
  nextMode: PipelineHandoffMode,
  fallbackError: (status: number) => string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await apiFetch(`/api/agents/${encodeURIComponent(nodeId)}/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handoffMode: nextMode }),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      return { ok: false, error: body?.error || fallbackError(res.status) }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export const PipelineDagView = memo(function PipelineDagView(props: SlotProps) {
  const { t, locale } = useI18n(CHAT_I18N_NS)
  const sessionView = props.sessionView as SessionViewService | undefined
  const sessionSource = sessionView ?? (props.useSessionView as ReturnType<typeof bindSessionView>)
  const paneId = typeof props.paneId === 'string' ? props.paneId : 'pipeline'
  const active = props.active !== false

  const activeAgentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const sessions = useSessionViewValue(sessionSource, (state) => state.sessions)
  const sessionAgentStates = useSessionViewValue(sessionSource, (state) => state.agentStates)
  const statusSnapshots = useSyncExternalStore(
    subscribeAgentStatuses,
    getAgentStatusesSnapshot,
    getAgentStatusesSnapshot,
  )

  const paneHint = getPipelineTabTarget(paneId)
  const paneLoopRunId = extractLoopRunIdFromPaneId(paneId)
  const loopSessionAnchor = useMemo(() => {
    if (!paneLoopRunId) return ''
    const matching = sessions
      .filter((s) => s.loopRunId === paneLoopRunId)
      .sort((a, b) => (b.loopIteration ?? 0) - (a.loopIteration ?? 0))
    return matching[0]?.id ?? ''
  }, [paneLoopRunId, sessions])

  const targetAgentId =
    extractRootAgentIdFromPaneId(paneId) ||
    paneHint?.rootAgentId ||
    loopSessionAnchor ||
    activeAgentId ||
    ''
  const [requestedIteration, setRequestedIteration] = useState<number | undefined>(() => paneHint?.iteration)
  const [data, setData] = useState<PipelineDagResponseDto | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string>('')
  const [startingId, setStartingId] = useState<string | null>(null)
  const [updatingModeId, setUpdatingModeId] = useState<string | null>(null)
  const [loopActionBusy, setLoopActionBusy] = useState<'mode' | 'continue' | 'stop' | null>(null)
  const [enableDialogOpen, setEnableDialogOpen] = useState(false)
  const [enableMaxIterations, setEnableMaxIterations] = useState(PIPELINE_LOOP_DEFAULT_MAX_ITERATIONS)
  const [enableLoopMode, setEnableLoopMode] = useState<PipelineLoopMode>('manual')
  const [enableStopOnNoChange, setEnableStopOnNoChange] = useState(true)
  const [enableSeedPrompt, setEnableSeedPrompt] = useState('')
  const [enablingLoop, setEnablingLoop] = useState(false)

  useEffect(() => {
    return onAppEvent('biu:open-pipeline-tab', (detail) => {
      if (!detail) return
      const matchesLoop = Boolean(paneLoopRunId && detail.loopRunId === paneLoopRunId)
      const matchesRoot = Boolean(!paneLoopRunId && targetAgentId && detail.rootAgentId === targetAgentId)
      if (!matchesLoop && !matchesRoot) return
      if (typeof detail.iteration === 'number' && detail.iteration >= 1) {
        setRequestedIteration(detail.iteration)
      }
    })
  }, [paneLoopRunId, targetAgentId])

  const sessionsSig = useMemo(
    () =>
      sessions
        .map(
          (s) =>
            `${s.id}:${s.updatedAt}:${s.dependsOn?.join(',') ?? ''}:${s.handoffMode ?? ''}:${s.agentState?.state ?? ''}:${s.agentState?.lastTurnEndReason ?? ''}:${s.loopRunId ?? ''}:${s.loopIteration ?? ''}:${s.loopMeta?.status ?? ''}:${s.loopMeta?.currentIteration ?? ''}`,
        )
        .join('|'),
    [sessions],
  )

  const fetchPipeline = useCallback(
    async (iterOverride?: number | 'latest') => {
      if (!targetAgentId) {
        setData(null)
        return
      }
      const iterToFetch =
        iterOverride === 'latest'
          ? undefined
          : typeof iterOverride === 'number'
            ? iterOverride
            : requestedIteration
      setLoading(true)
      setError(null)
      await runWithFinally(
        async () => {
          const res = await fetchPipelineJson(targetAgentId, iterToFetch, (status) =>
            t('pipeline.loadFailed', { status }),
          )
          if (res.error || !res.data) {
            setError(res.error ?? t('pipeline.loadFailed', { status: 500 }))
            return
          }
          const body = res.data
          setData(body)
          setSelectedId((prev) =>
            prev && body.nodes.some((n) => n.id === prev) ? prev : (body.nodes[0]?.id ?? ''),
          )
          if (paneId.startsWith('pipeline::')) {
            emitAppEvent('biu:inspector-caption', {
              id: paneId,
              label: body.title || t('pipeline.tabLabel'),
            })
          }
        },
        () => setLoading(false),
      )
    },
    [paneId, requestedIteration, t, targetAgentId],
  )

  useEffect(() => {
    if (!active && data) return
    void fetchPipeline()
  }, [active, fetchPipeline, sessionsSig])

  // Overlay live agent activity states onto fetched DAG nodes so card statuses react immediately
  const liveNodes = useMemo<PipelineDagNodeDto[]>(() => {
    if (!data?.nodes.length) return []
    const completedById = new Map<string, boolean>()
    const stateById = new Map<string, AgentActivityState>()

    for (const node of data.nodes) {
      const snap = statusSnapshots.get(node.id)
      const rawState: AgentActivityState =
        sessionAgentStates?.[node.id] ?? snap?.state ?? node.state ?? 'idle'
      const reason = snap?.lastTurnEndReason ?? node.lastTurnEndReason
      stateById.set(node.id, rawState)
      completedById.set(node.id, isPipelineNodeCompleted({ state: rawState, lastTurnEndReason: reason }))
    }

    return data.nodes.map((node) => {
      const rawState = stateById.get(node.id) ?? node.state
      const completed = completedById.get(node.id) === true
      const prereqTotal = node.dependsOn.length
      const prereqCompleted = node.dependsOn.filter((id) => completedById.get(id) === true).length
      const blocked = prereqTotal > 0 && prereqCompleted < prereqTotal
      const ready = !blocked && !completed && rawState !== 'working' && rawState !== 'waiting'
      const effectiveState: PipelineDagNodeDto['state'] =
        blocked
          ? 'idle'
          : rawState === 'review'
            ? 'idle'
            : rawState
      return {
        ...node,
        state: effectiveState,
        completed,
        blocked,
        ready,
        prereqCompleted,
        prereqTotal,
      }
    })
  }, [data, sessionAgentStates, statusSnapshots])

  const liveNodeById = useMemo(() => new Map(liveNodes.map((n) => [n.id, n])), [liveNodes])
  const completedCount = useMemo(() => liveNodes.filter((n) => n.completed).length, [liveNodes])
  const layout = useMemo(() => computeLayeredDagLayout(liveNodes), [liveNodes])
  const selectedNode = (selectedId ? liveNodeById.get(selectedId) : undefined) ?? liveNodes[0] ?? null

  const handleStartNode = async (nodeId: string) => {
    if (startingId) return
    setStartingId(nodeId)
    setError(null)
    await runWithFinally(
      async () => {
        const res = await postHandoffStart(nodeId, (status) =>
          t('pipeline.startFailed', { status }),
        )
        if (!res.ok) {
          setError(res.error ?? t('pipeline.startFailed', { status: 500 }))
          return
        }
        await sessionView?.refreshSessions?.({ refresh: true })
        await fetchPipeline()
      },
      () => setStartingId(null),
    )
  }

  const handleToggleMode = async (node: PipelineDagNodeDto, nextMode: PipelineHandoffMode) => {
    if (updatingModeId || node.handoffMode === nextMode) return
    setUpdatingModeId(node.id)
    setError(null)
    await runWithFinally(
      async () => {
        const res = await patchHandoffMode(node.id, nextMode, (status) =>
          t('pipeline.updateModeFailed', { status }),
        )
        if (!res.ok) {
          setError(res.error ?? t('pipeline.updateModeFailed', { status: 500 }))
          return
        }
        await sessionView?.refreshSessions?.({ refresh: true })
        await fetchPipeline()
      },
      () => setUpdatingModeId(null),
    )
  }

  const statusDisplay = (node: PipelineDagNodeDto): { cls: string; text: string } => {
    if (node.blocked) {
      const text =
        node.prereqTotal > 1
          ? t('pipeline.status.blockedCount', { done: node.prereqCompleted, total: node.prereqTotal })
          : t('pipeline.status.blocked')
      return { cls: 'is-blocked', text }
    }
    if (node.state === 'waiting') return { cls: 'is-waiting', text: t('pipeline.status.waiting') }
    if (node.state === 'error') return { cls: 'is-error', text: t('pipeline.status.error') }
    if (node.state === 'working') return { cls: 'is-working', text: t('pipeline.status.working') }
    if (node.completed) return { cls: 'is-completed', text: t('pipeline.status.completed') }
    if (node.dependsOn.length > 0 && node.ready) return { cls: 'is-ready', text: t('pipeline.status.ready') }
    return { cls: 'is-idle', text: t('pipeline.status.idle') }
  }

  if (!targetAgentId) {
    return (
      <div className="pipeline-dag-root" data-testid="pipeline-dag-empty">
        <div className="pipeline-dag-empty">{t('pipeline.noTarget')}</div>
      </div>
    )
  }

  const loopInfo = data?.loop ?? null
  const viewedIterationRecord = useMemo(() => {
    if (!loopInfo) return null
    return (
      loopInfo.iterations.find((it) => it.iteration === loopInfo.viewedIteration) ??
      loopInfo.iterations[loopInfo.iterations.length - 1] ??
      null
    )
  }, [loopInfo])

  const loopStatusLabel = (status: PipelineLoopDagInfo['status'], stopReason?: PipelineLoopStopReason): string => {
    if (status === 'completed' && stopReason === 'converged') {
      return t('pipeline.loop.reason.converged')
    }
    return t(`pipeline.loop.status.${status}`)
  }

  const loopStopReasonLabel = (reason?: PipelineLoopStopReason): string => {
    if (!reason) return ''
    return t(`pipeline.loop.reason.${reason}`)
  }

  const openEnableLoopDialog = () => {
    const entryNode = liveNodes.find((n) => n.dependsOn.length === 0) ?? liveNodes[0]
    setEnableMaxIterations(PIPELINE_LOOP_DEFAULT_MAX_ITERATIONS)
    setEnableLoopMode('manual')
    setEnableStopOnNoChange(true)
    setEnableSeedPrompt(entryNode?.pipelinePrompt?.trim() || '')
    setEnableDialogOpen(true)
  }

  const handleSubmitEnableLoop = async () => {
    if (enablingLoop || !data) return
    setEnablingLoop(true)
    setError(null)
    await runWithFinally(
      async () => {
        const clampedMax = Math.min(
          PIPELINE_LOOP_MAX_ITERATIONS,
          Math.max(PIPELINE_LOOP_MIN_ITERATIONS, Math.floor(Number(enableMaxIterations) || PIPELINE_LOOP_DEFAULT_MAX_ITERATIONS)),
        )
        const res = await postEnablePipelineLoop(
          data.rootAgentId || targetAgentId,
          {
            maxIterations: clampedMax,
            loopMode: enableLoopMode,
            stopOnNoChange: enableStopOnNoChange,
            ...(enableSeedPrompt.trim() ? { seedPrompt: enableSeedPrompt.trim() } : {}),
          },
          (status) => t('pipeline.loop.enableFailed', { status }),
        )
        if (!res.ok) {
          setError(res.error ?? t('pipeline.loop.enableFailed', { status: 500 }))
          return
        }
        setEnableDialogOpen(false)
        setRequestedIteration(undefined)
        await sessionView?.refreshSessions?.({ refresh: true })
        await fetchPipeline('latest')
      },
      () => setEnablingLoop(false),
    )
  }

  const handleLoopModeChange = async (nextMode: PipelineLoopMode) => {
    if (!loopInfo || loopActionBusy || loopInfo.loopMode === nextMode) return
    setLoopActionBusy('mode')
    setError(null)
    await runWithFinally(
      async () => {
        const res = await patchPipelineLoopMode(loopInfo.loopRunId, nextMode, (status) =>
          t('pipeline.loop.actionFailed', { status }),
        )
        if (!res.ok) {
          setError(res.error ?? t('pipeline.loop.actionFailed', { status: 500 }))
          return
        }
        await sessionView?.refreshSessions?.({ refresh: true })
        await fetchPipeline()
      },
      () => setLoopActionBusy(null),
    )
  }

  const handleLoopContinue = async () => {
    if (!loopInfo || loopActionBusy) return
    setLoopActionBusy('continue')
    setError(null)
    await runWithFinally(
      async () => {
        const res = await postPipelineLoopAction(loopInfo.loopRunId, 'continue', (status) =>
          t('pipeline.loop.actionFailed', { status }),
        )
        if (!res.ok) {
          setError(res.error ?? t('pipeline.loop.actionFailed', { status: 500 }))
          return
        }
        setRequestedIteration(undefined)
        await sessionView?.refreshSessions?.({ refresh: true })
        await fetchPipeline('latest')
      },
      () => setLoopActionBusy(null),
    )
  }

  const handleLoopStop = async () => {
    if (!loopInfo || loopActionBusy) return
    setLoopActionBusy('stop')
    setError(null)
    await runWithFinally(
      async () => {
        const res = await postPipelineLoopAction(loopInfo.loopRunId, 'stop', (status) =>
          t('pipeline.loop.actionFailed', { status }),
        )
        if (!res.ok) {
          setError(res.error ?? t('pipeline.loop.actionFailed', { status: 500 }))
          return
        }
        await sessionView?.refreshSessions?.({ refresh: true })
        await fetchPipeline()
      },
      () => setLoopActionBusy(null),
    )
  }

  const handleSelectIteration = (iteration: number) => {
    setRequestedIteration(iteration)
    void fetchPipeline(iteration)
  }

  const canContinueLoop = Boolean(
    loopInfo &&
      (loopInfo.status === 'paused_manual' || loopInfo.status === 'stopped') &&
      loopInfo.currentIteration < loopInfo.maxIterations,
  )
  const canStopLoop = Boolean(
    loopInfo && (loopInfo.status === 'running' || loopInfo.status === 'paused_manual'),
  )
  const isViewingHistory = Boolean(
    loopInfo && loopInfo.viewedIteration < loopInfo.currentIteration,
  )
  const activeStopReason =
    viewedIterationRecord?.stopReason ??
    (loopInfo && loopInfo.viewedIteration === loopInfo.currentIteration ? loopInfo.stopReason : undefined)

  return (
    <div className="pipeline-dag-root" data-testid="pipeline-dag-view" data-pipeline-root={data?.rootAgentId ?? targetAgentId}>
      <div className="pipeline-dag-toolbar">
        <div className="pipeline-dag-toolbar-left">
          <h2 className="pipeline-dag-title" data-testid="pipeline-dag-title">
            {data?.title || t('pipeline.tabLabel')}
          </h2>
          {loopInfo ? (
            <span
              className={`pipeline-dag-loop-pill is-${loopInfo.status}`}
              data-testid="pipeline-dag-loop-badge"
              data-loop-status={loopInfo.status}
            >
              {t('pipeline.loop.badge', {
                current: loopInfo.currentIteration,
                max: loopInfo.maxIterations,
                status: loopStatusLabel(loopInfo.status, loopInfo.stopReason),
              })}
            </span>
          ) : null}
          {loopInfo && loopInfo.iterations.length > 0 ? (
            loopInfo.iterations.length <= 6 ? (
              <div
                className="pipeline-dag-segment"
                role="tablist"
                aria-label={t('pipeline.loop.roundLabel', { n: loopInfo.viewedIteration })}
                data-testid="pipeline-dag-round-switcher"
              >
                {loopInfo.iterations.map((it) => {
                  const isActiveRound = it.iteration === loopInfo.viewedIteration
                  return (
                    <button
                      key={it.iteration}
                      type="button"
                      role="tab"
                      aria-selected={isActiveRound}
                      className={`pipeline-dag-segment-btn${isActiveRound ? ' is-active' : ''}`}
                      data-testid={`pipeline-dag-round-${it.iteration}`}
                      onClick={() => handleSelectIteration(it.iteration)}
                    >
                      {t('pipeline.loop.roundLabel', { n: it.iteration })}
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="pipeline-dag-segment" data-testid="pipeline-dag-round-switcher">
                <button
                  type="button"
                  className="pipeline-dag-segment-btn"
                  data-testid="pipeline-dag-round-prev"
                  aria-label={t('pipeline.loop.prevRound')}
                  disabled={loopInfo.viewedIteration <= 1}
                  onClick={() => handleSelectIteration(Math.max(1, loopInfo.viewedIteration - 1))}
                >
                  <ChevronLeftIcon className="size-3.5" aria-hidden />
                </button>
                <span className="pipeline-dag-round-range" data-testid="pipeline-dag-round-range">
                  {t('pipeline.loop.roundRange', {
                    current: loopInfo.viewedIteration,
                    total: loopInfo.currentIteration,
                  })}
                </span>
                <button
                  type="button"
                  className="pipeline-dag-segment-btn"
                  data-testid="pipeline-dag-round-next"
                  aria-label={t('pipeline.loop.nextRound')}
                  disabled={loopInfo.viewedIteration >= loopInfo.currentIteration}
                  onClick={() =>
                    handleSelectIteration(Math.min(loopInfo.currentIteration, loopInfo.viewedIteration + 1))
                  }
                >
                  <ChevronRightIcon className="size-3.5" aria-hidden />
                </button>
              </div>
            )
          ) : null}
          {data ? (
            <span className="pipeline-dag-meta-pill" data-testid="pipeline-dag-progress">
              {completedCount}/{liveNodes.length}
            </span>
          ) : null}
          {data?.worktreePath ? (
            <span className="pipeline-dag-meta-pill" title={data.worktreePath}>
              {data.worktreePath.split(/[\\/]/).filter(Boolean).at(-1)}
            </span>
          ) : null}
        </div>
        <div className="pipeline-dag-toolbar-actions">
          {loopInfo ? (
            <>
              <div
                className="pipeline-dag-segment"
                role="radiogroup"
                aria-label={t('pipeline.loop.modeLabel')}
                data-testid="pipeline-dag-loop-mode-group"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={loopInfo.loopMode === 'manual'}
                  className={`pipeline-dag-segment-btn${loopInfo.loopMode === 'manual' ? ' is-active' : ''}`}
                  data-testid="pipeline-dag-loop-mode-manual"
                  disabled={loopActionBusy !== null}
                  onClick={() => void handleLoopModeChange('manual')}
                >
                  {t('pipeline.mode.manualShort')}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={loopInfo.loopMode === 'auto'}
                  className={`pipeline-dag-segment-btn${loopInfo.loopMode === 'auto' ? ' is-active' : ''}`}
                  data-testid="pipeline-dag-loop-mode-auto"
                  disabled={loopActionBusy !== null}
                  onClick={() => void handleLoopModeChange('auto')}
                >
                  {t('pipeline.mode.autoShort')}
                </button>
              </div>
              {canContinueLoop ? (
                <button
                  type="button"
                  className="pipeline-dag-btn is-primary"
                  data-testid="pipeline-dag-loop-continue"
                  disabled={loopActionBusy !== null}
                  onClick={() => void handleLoopContinue()}
                >
                  <PlayIcon className="size-3.5" aria-hidden />
                  <span>
                    {loopActionBusy === 'continue'
                      ? t('pipeline.loop.continuing')
                      : t('pipeline.loop.continueNext', { next: loopInfo.currentIteration + 1 })}
                  </span>
                </button>
              ) : null}
              {canStopLoop ? (
                <button
                  type="button"
                  className="pipeline-dag-btn is-danger"
                  data-testid="pipeline-dag-loop-stop"
                  disabled={loopActionBusy !== null}
                  onClick={() => void handleLoopStop()}
                >
                  <StopIcon className="size-3.5" aria-hidden />
                  <span>{loopActionBusy === 'stop' ? t('pipeline.loop.stopping') : t('pipeline.loop.stop')}</span>
                </button>
              ) : null}
            </>
          ) : liveNodes.length >= 2 && data?.isPipelineBranch !== false ? (
            <button
              type="button"
              className="pipeline-dag-btn"
              data-testid="pipeline-dag-enable-loop"
              onClick={openEnableLoopDialog}
            >
              <ArrowPathIcon className="size-3.5" aria-hidden />
              <span>{t('pipeline.loop.enable')}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="pipeline-dag-btn"
            data-testid="pipeline-dag-refresh"
            disabled={loading}
            onClick={() => void fetchPipeline()}
          >
            <ArrowPathIcon className="size-3.5" aria-hidden />
            <span>{t('pipeline.refresh')}</span>
          </button>
        </div>
      </div>

      {isViewingHistory && loopInfo ? (
        <div className="pipeline-dag-history-banner" data-testid="pipeline-dag-history-banner">
          <span>{t('pipeline.loop.historyBanner', { viewed: loopInfo.viewedIteration })}</span>
          <button
            type="button"
            className="pipeline-dag-btn is-sm"
            data-testid="pipeline-dag-return-latest"
            onClick={() => handleSelectIteration(loopInfo.currentIteration)}
          >
            {t('pipeline.loop.returnLatest', { latest: loopInfo.currentIteration })}
          </button>
        </div>
      ) : null}

      {loopInfo && (viewedIterationRecord?.ledgerSummary || activeStopReason) ? (
        <div className="pipeline-dag-ledger-bar" data-testid="pipeline-dag-ledger-bar">
          <div className="pipeline-dag-ledger-head">
            <span>{t('pipeline.loop.ledgerTitle', { iteration: loopInfo.viewedIteration })}</span>
            {activeStopReason ? (
              <span className="pipeline-dag-meta-pill" data-testid="pipeline-dag-stop-reason">
                {loopStopReasonLabel(activeStopReason)}
              </span>
            ) : null}
          </div>
          {viewedIterationRecord?.ledgerSummary ? (
            <pre className="pipeline-dag-ledger-text" data-testid="pipeline-dag-ledger-text">
              {viewedIterationRecord.ledgerSummary}
            </pre>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <div className="pipeline-dag-error" role="alert" data-testid="pipeline-dag-error">
          {error}
        </div>
      ) : null}

      <div className="pipeline-dag-canvas-wrap">
        {loading && !data ? (
          <div className="pipeline-dag-empty">{t('pipeline.loading')}</div>
        ) : liveNodes.length === 0 ? (
          <div className="pipeline-dag-empty">{t('pipeline.empty')}</div>
        ) : (
          <div
            className="pipeline-dag-stage"
            style={{ width: layout.width, height: layout.height }}
            data-testid="pipeline-dag-stage"
          >
            <svg
              className="pipeline-dag-edges"
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              aria-hidden="true"
            >
              <defs>
                <marker
                  id={`dag-arrow-${paneId}`}
                  viewBox="0 0 10 10"
                  refX="8.5"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="currentColor" />
                </marker>
              </defs>
              {(data?.edges ?? []).map((edge) => {
                const src = layout.nodeById.get(edge.from)
                const dst = layout.nodeById.get(edge.to)
                if (!src || !dst) return null
                const x1 = src.x + NODE_W
                const y1 = src.y + NODE_H / 2
                const x2 = dst.x
                const y2 = dst.y + NODE_H / 2
                const dx = Math.max(28, (x2 - x1) * 0.5)
                const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
                const edgeClass = src.node.completed
                  ? dst.node.state === 'working'
                    ? 'is-active'
                    : 'is-completed'
                  : ''
                return (
                  <path
                    key={`${edge.from}->${edge.to}`}
                    d={d}
                    className={`pipeline-dag-edge-path${edgeClass ? ` ${edgeClass}` : ''}`}
                    style={{
                      color: src.node.completed
                        ? dst.node.state === 'working'
                          ? 'var(--biu-color-emphasis)'
                          : 'var(--biu-color-ok)'
                        : 'var(--biu-color-border-strong)',
                    }}
                    markerEnd={`url(#dag-arrow-${paneId})`}
                    data-testid="pipeline-dag-edge"
                    data-edge-from={edge.from}
                    data-edge-to={edge.to}
                  />
                )
              })}
            </svg>

            {layout.nodes.map(({ node, x, y }) => {
              const displayTitle = localizeSessionMascotTitle(node.title, node.mascot, locale) || node.title
              const st = statusDisplay(node)
              const canStart =
                node.dependsOn.length > 0 &&
                !node.blocked &&
                node.state !== 'working' &&
                node.state !== 'waiting'
              const isSelected = selectedNode?.id === node.id
              return (
                <div
                  key={node.id}
                  role="button"
                  tabIndex={0}
                  className={`pipeline-dag-node${isSelected ? ' is-selected' : ''}${node.blocked ? ' is-blocked' : ''}`}
                  style={{ left: x, top: y, width: NODE_W, height: NODE_H }}
                  data-testid="pipeline-dag-node"
                  data-node-id={node.id}
                  data-node-layer={node.layer}
                  onClick={() => setSelectedId(node.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      setSelectedId(node.id)
                    }
                  }}
                >
                  <div className="pipeline-dag-node-top">
                    <span className="pipeline-dag-layer-chip" data-testid={`pipeline-node-layer-${node.id}`}>
                      L{node.layer}
                    </span>
                    <span className="pipeline-dag-node-title" title={displayTitle}>
                      {displayTitle}
                    </span>
                    <span className="pipeline-dag-node-engine" aria-hidden>
                      {node.runtime === 'acp' && (node.acp?.preset || node.acp?.command) ? (
                        <AcpCliIcon preset={node.acp?.preset} command={node.acp?.command} size={14} />
                      ) : (
                        <BiuOfficialAvatar size={14} />
                      )}
                    </span>
                  </div>

                  <div className="pipeline-dag-node-mid">
                    <span className={`pipeline-dag-status-badge ${st.cls}`} data-testid={`pipeline-node-status-${node.id}`}>
                      <span className="pipeline-dag-status-dot" aria-hidden />
                      <span>{st.text}</span>
                    </span>
                    {node.dependsOn.length > 0 ? (
                      <span className={`pipeline-dag-mode-tag${node.handoffMode === 'auto' ? ' is-auto' : ''}`}>
                        {node.handoffMode === 'auto' ? t('pipeline.mode.autoShort') : t('pipeline.mode.manualShort')}
                      </span>
                    ) : null}
                  </div>

                  <div className="pipeline-dag-node-foot">
                    {canStart ? (
                      <button
                        type="button"
                        className="pipeline-dag-btn is-sm is-primary"
                        data-testid={`pipeline-node-start-${node.id}`}
                        disabled={startingId === node.id}
                        onClick={(event) => {
                          event.stopPropagation()
                          void handleStartNode(node.id)
                        }}
                      >
                        <PlayIcon className="size-3" aria-hidden />
                        <span>{startingId === node.id ? t('pipeline.starting') : t('pipeline.start')}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="pipeline-dag-btn is-sm"
                      data-testid={`pipeline-node-add-next-${node.id}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        emitAppEvent('biu:open-handoff-dialog', { sourceAgentId: node.id })
                      }}
                    >
                      <PlusIcon className="size-3" aria-hidden />
                      <span>{t('pipeline.addNext')}</span>
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {selectedNode ? (
        <div className="pipeline-dag-drawer" data-testid="pipeline-dag-drawer">
          <div className="pipeline-dag-drawer-head">
            <div className="pipeline-dag-drawer-title">
              <span className="pipeline-dag-layer-chip">L{selectedNode.layer}</span>
              <span>
                {localizeSessionMascotTitle(selectedNode.title, selectedNode.mascot, locale) || selectedNode.title}
              </span>
              <span className={`pipeline-dag-status-badge ${statusDisplay(selectedNode).cls}`}>
                <span className="pipeline-dag-status-dot" aria-hidden />
                <span>{statusDisplay(selectedNode).text}</span>
              </span>
            </div>
            <div className="pipeline-dag-drawer-actions">
              {selectedNode.dependsOn.length > 0 ? (
                <div
                  className="pipeline-dag-segment"
                  role="radiogroup"
                  aria-label={t('pipeline.handoffModeLabel')}
                  data-testid="pipeline-drawer-mode-group"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selectedNode.handoffMode === 'manual'}
                    className={`pipeline-dag-segment-btn${selectedNode.handoffMode === 'manual' ? ' is-active' : ''}`}
                    data-testid="pipeline-drawer-mode-manual"
                    title={t('pipeline.mode.manual')}
                    disabled={updatingModeId === selectedNode.id}
                    onClick={() => void handleToggleMode(selectedNode, 'manual')}
                  >
                    {t('pipeline.mode.manualShort')}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selectedNode.handoffMode === 'auto'}
                    className={`pipeline-dag-segment-btn${selectedNode.handoffMode === 'auto' ? ' is-active' : ''}`}
                    data-testid="pipeline-drawer-mode-auto"
                    title={t('pipeline.mode.auto')}
                    disabled={updatingModeId === selectedNode.id}
                    onClick={() => void handleToggleMode(selectedNode, 'auto')}
                  >
                    {t('pipeline.mode.autoShort')}
                  </button>
                </div>
              ) : null}
              {selectedNode.dependsOn.length > 0 &&
              !selectedNode.blocked &&
              selectedNode.state !== 'working' &&
              selectedNode.state !== 'waiting' ? (
                <button
                  type="button"
                  className="pipeline-dag-btn is-primary"
                  data-testid="pipeline-drawer-start"
                  disabled={startingId === selectedNode.id}
                  onClick={() => void handleStartNode(selectedNode.id)}
                >
                  <PlayIcon className="size-3.5" aria-hidden />
                  <span>{startingId === selectedNode.id ? t('pipeline.starting') : t('pipeline.start')}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="pipeline-dag-btn"
                data-testid="pipeline-drawer-open-agent"
                onClick={() => emitAppEvent('biu:open-agent', { agentId: selectedNode.id })}
              >
                <ArrowTopRightOnSquareIcon className="size-3.5" aria-hidden />
                <span>{t('pipeline.openAgent')}</span>
              </button>
            </div>
          </div>

          <div className="pipeline-dag-drawer-grid">
            <div className="pipeline-dag-box">
              <div className="pipeline-dag-box-label">{t('pipeline.lastReplyTitle')}</div>
              <pre className="pipeline-dag-pre" data-testid="pipeline-drawer-last-reply">
                {selectedNode.lastReplySummary.trim() || t('pipeline.noLastReply')}
              </pre>
            </div>

            <div className="pipeline-dag-box">
              <div className="pipeline-dag-box-label">{t('pipeline.handoffPacketTitle')}</div>
              <pre className="pipeline-dag-pre is-mono" data-testid="pipeline-drawer-handoff-packet">
                {buildPreviewHandoffPacket(selectedNode, liveNodeById, data?.gitSummary ?? '') ||
                  t('pipeline.noHandoffPacket')}
              </pre>
            </div>
          </div>
        </div>
      ) : null}

      {enableDialogOpen ? (
        <div
          className="biu-float-overlay"
          role="presentation"
          onClick={() => {
            if (!enablingLoop) setEnableDialogOpen(false)
          }}
        >
          <div
            className="biu-float handoff-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('pipeline.loop.enableTitle')}
            data-testid="pipeline-loop-enable-dialog"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="biu-float-head">
              <span className="biu-float-title">{t('pipeline.loop.enableTitle')}</span>
              <button
                type="button"
                className="biu-float-close"
                aria-label={t('pipeline.loop.cancel')}
                disabled={enablingLoop}
                onClick={() => setEnableDialogOpen(false)}
              >
                <XMarkIcon className="size-4" aria-hidden />
              </button>
            </div>
            <div className="handoff-dialog-body">
              <label className="handoff-field">
                <span className="handoff-field-label">{t('pipeline.loop.maxIterationsLabel')}</span>
                <input
                  type="number"
                  min={PIPELINE_LOOP_MIN_ITERATIONS}
                  max={PIPELINE_LOOP_MAX_ITERATIONS}
                  value={enableMaxIterations}
                  className="handoff-input"
                  data-testid="pipeline-loop-max-input"
                  onChange={(event) => setEnableMaxIterations(Number(event.target.value))}
                />
              </label>

              <div className="handoff-field">
                <span className="handoff-field-label">{t('pipeline.loop.modeLabel')}</span>
                <div className="handoff-mode-group">
                  <button
                    type="button"
                    className={`handoff-mode-option${enableLoopMode === 'manual' ? ' is-active' : ''}`}
                    data-testid="pipeline-loop-mode-manual"
                    onClick={() => setEnableLoopMode('manual')}
                  >
                    <span className="handoff-mode-option-title">{t('pipeline.mode.manualShort')}</span>
                    <span className="handoff-mode-option-desc">{t('pipeline.loop.modeManualDesc')}</span>
                  </button>
                  <button
                    type="button"
                    className={`handoff-mode-option${enableLoopMode === 'auto' ? ' is-active' : ''}`}
                    data-testid="pipeline-loop-mode-auto"
                    onClick={() => setEnableLoopMode('auto')}
                  >
                    <span className="handoff-mode-option-title">{t('pipeline.mode.autoShort')}</span>
                    <span className="handoff-mode-option-desc">{t('pipeline.loop.modeAutoDesc')}</span>
                  </button>
                </div>
              </div>

              <label className="handoff-check-row">
                <input
                  type="checkbox"
                  checked={enableStopOnNoChange}
                  data-testid="pipeline-loop-stop-no-change"
                  onChange={(event) => setEnableStopOnNoChange(event.target.checked)}
                />
                <span>{t('pipeline.loop.stopOnNoChange')}</span>
              </label>

              <label className="handoff-field">
                <span className="handoff-field-label">{t('pipeline.loop.seedPromptLabel')}</span>
                <textarea
                  className="handoff-textarea"
                  value={enableSeedPrompt}
                  placeholder={t('pipeline.loop.seedPromptPlaceholder')}
                  data-testid="pipeline-loop-seed-input"
                  onChange={(event) => setEnableSeedPrompt(event.target.value)}
                />
              </label>
            </div>
            <div className="handoff-dialog-foot">
              <button
                type="button"
                className="pipeline-dag-btn"
                disabled={enablingLoop}
                onClick={() => setEnableDialogOpen(false)}
              >
                {t('pipeline.loop.cancel')}
              </button>
              <button
                type="button"
                className="pipeline-dag-btn is-primary"
                data-testid="pipeline-loop-enable-submit"
                disabled={enablingLoop}
                onClick={() => void handleSubmitEnableLoop()}
              >
                {enablingLoop ? t('pipeline.loop.enabling') : t('pipeline.loop.enableSubmit')}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
})
