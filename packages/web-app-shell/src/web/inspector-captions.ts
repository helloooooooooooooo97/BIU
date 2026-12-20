import type { AgentActivityState, AgentStatusMascot } from '@biu/web-client/agent-status'
import { emitAppEvent, onAppEvent, type InspectorCaptionStatusDot } from '@biu/web-client/app-events'
import { createExternalStore } from '@biu/web-client/external-store'
import './recent-visits.ts'

export type { AgentActivityState, AgentStatusMascot, InspectorCaptionStatusDot }

export type InspectorCaption = {
  label: string
  kind?: string
  mode?: string
  icon?: string
  emoji?: string
  statusDot?: InspectorCaptionStatusDot
  subtitle?: string
  agentId?: string
  agentStatus?: AgentActivityState
  agentMascot?: AgentStatusMascot
  statusSummary?: string
}

const VALID_STATUS_DOTS: ReadonlySet<string> = new Set<InspectorCaptionStatusDot>([
  'connected',
  'connecting',
  'reconnecting',
  'exited',
  'error',
])

const VALID_AGENT_STATUSES: ReadonlySet<string> = new Set<AgentActivityState>([
  'idle',
  'working',
  'waiting',
  'review',
  'error',
])

function parseStatusDot(value: unknown): InspectorCaptionStatusDot | undefined {
  return typeof value === 'string' && VALID_STATUS_DOTS.has(value)
    ? (value as InspectorCaptionStatusDot)
    : undefined
}

function parseAgentStatus(value: unknown): AgentActivityState | undefined {
  return typeof value === 'string' && VALID_AGENT_STATUSES.has(value)
    ? (value as AgentActivityState)
    : undefined
}

function parseTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function parseAgentMascot(value: unknown): AgentStatusMascot | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as { shape?: unknown; color?: unknown; eye?: unknown }
  const shape = typeof raw.shape === 'string' ? raw.shape.trim() : ''
  const color = typeof raw.color === 'string' ? raw.color.trim() : ''
  if (!shape || !color) return undefined
  return {
    shape,
    color,
    ...(typeof raw.eye === 'number' && Number.isFinite(raw.eye) ? { eye: raw.eye } : {}),
  }
}

function sameAgentMascot(a?: AgentStatusMascot, b?: AgentStatusMascot): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.shape === b.shape && a.color === b.color && a.eye === b.eye
}

const captionsStore = createExternalStore<ReadonlyMap<string, InspectorCaption>>(new Map())

function applyCaptionDetail(detail: Record<string, unknown> | undefined) {
  const id = typeof detail?.id === 'string' ? detail.id : ''
  if (!id) return
  const label = typeof detail?.label === 'string' ? detail.label.trim() : ''
  const prevMap = captionsStore.getSnapshot()
  if (!label) {
    if (!prevMap.has(id)) return
    const nextMap = new Map(prevMap)
    nextMap.delete(id)
    captionsStore.set(nextMap)
    return
  }
  const next: InspectorCaption = {
    label,
    kind: typeof detail?.kind === 'string' ? detail.kind : undefined,
    mode: typeof detail?.mode === 'string' ? detail.mode : undefined,
    icon: typeof detail?.icon === 'string' ? detail.icon : undefined,
    emoji: typeof detail?.emoji === 'string' ? detail.emoji : undefined,
    statusDot: parseStatusDot(detail?.statusDot),
    subtitle: parseTrimmedString(detail?.subtitle),
    agentId: parseTrimmedString(detail?.agentId),
    agentStatus: parseAgentStatus(detail?.agentStatus),
    agentMascot: parseAgentMascot(detail?.agentMascot),
    statusSummary: parseTrimmedString(detail?.statusSummary),
  }
  const prev = prevMap.get(id)
  if (
    prev &&
    prev.label === next.label &&
    prev.kind === next.kind &&
    prev.mode === next.mode &&
    prev.icon === next.icon &&
    prev.emoji === next.emoji &&
    prev.statusDot === next.statusDot &&
    prev.subtitle === next.subtitle &&
    prev.agentId === next.agentId &&
    prev.agentStatus === next.agentStatus &&
    sameAgentMascot(prev.agentMascot, next.agentMascot) &&
    prev.statusSummary === next.statusSummary
  ) {
    return
  }
  const nextMap = new Map(prevMap)
  nextMap.set(id, next)
  captionsStore.set(nextMap)
}

if (typeof window !== 'undefined') {
  onAppEvent('biu:inspector-caption', (detail) => applyCaptionDetail(detail))
}

export function subscribeInspectorCaptions(fn: () => void) {
  return captionsStore.subscribe(fn)
}

export function getInspectorCaptionVersion() {
  return captionsStore.getVersion()
}

export function getInspectorCaption(id: string) {
  return captionsStore.getSnapshot().get(id)
}

export function reportInspectorCaption(id: string, caption: InspectorCaption | null) {
  emitAppEvent('biu:inspector-caption', caption ? { id, ...caption } : { id, label: '' })
}
