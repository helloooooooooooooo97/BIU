import {
  SESSION_FORMAT_VERSION,
  lastSpokenAt,
  nameFromSessionMascot,
  normalizeSessionConfig,
  sessionDisplayTitle,
  type SessionConfig,
  type SessionEvent,
  type SessionMascot,
  type SessionProject,
  type SessionRecord,
  type SessionSummary,
} from '@biu/types/session'

export interface SessionLastTurnEnd {
  endedAt: number
  reason?: string
}

/**
 * Derive the latest completed `turn/end` timestamp & reason from a session's event list.
 * Returns `undefined` if a newer `turn/start` is open or no `turn/end` exists.
 */
export function extractLastTurnEnd(events: readonly SessionEvent[]): SessionLastTurnEnd | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'turn/start') return undefined
    if (ev.type === 'turn/end') {
      const endedAt = typeof ev.ts === 'number' && Number.isFinite(ev.ts) && ev.ts > 0 ? ev.ts : 0
      if (endedAt <= 0) return undefined
      const reason = typeof ev.reason === 'string' && ev.reason.trim() ? ev.reason.trim() : undefined
      return reason ? { endedAt, reason } : { endedAt }
    }
  }
  return undefined
}
import {
  ensureSessionMascot,
  isSessionMascot,
  mascotFromSessionId,
  parseSessionMascot,
} from './session-mascot.ts'

const JSON_PARSE_CACHE_MAX = 2048
const projectParseCache = new Map<string, SessionProject | null>()
const mascotParseCache = new Map<string, SessionMascot | null>()
const flatConfigParseCache = new Map<string, SessionConfig>()

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V) {
  if (cache.size >= JSON_PARSE_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

function isFlatSessionConfig(cfg: SessionConfig): boolean {
  return (
    cfg.goal === undefined &&
    cfg.extraTools === undefined &&
    cfg.tag === undefined &&
    cfg.inspector === undefined &&
    cfg.omitImageSeqs === undefined
  )
}

export function parseSessionProjectJson(raw: string | null): SessionProject | undefined {
  if (!raw || raw === 'null') return undefined
  const cached = projectParseCache.get(raw)
  if (cached !== undefined) return cached ? { ...cached } : undefined
  try {
    const parsed = JSON.parse(raw) as SessionProject | null
    const valid = parsed && typeof parsed === 'object' ? parsed : null
    setBoundedCache(projectParseCache, raw, valid)
    return valid ? { ...valid } : undefined
  } catch {
    setBoundedCache(projectParseCache, raw, null)
    return undefined
  }
}

export function parseSessionMascotJson(raw: string | null): SessionMascot | undefined {
  if (!raw || raw === 'null') return undefined
  const cached = mascotParseCache.get(raw)
  if (cached !== undefined) return cached ? { ...cached } : undefined
  const parsed = parseSessionMascot(raw)
  const valid = parsed && isSessionMascot(parsed) ? parsed : null
  setBoundedCache(mascotParseCache, raw, valid)
  return valid ? { ...valid } : undefined
}

export function parseSessionConfigJson(raw: string | null): SessionConfig | undefined {
  if (!raw || raw === 'null') return undefined
  const cached = flatConfigParseCache.get(raw)
  if (cached !== undefined) return { ...cached }
  try {
    const parsed = normalizeSessionConfig(JSON.parse(raw))
    if (parsed && isFlatSessionConfig(parsed)) {
      setBoundedCache(flatConfigParseCache, raw, parsed)
      return { ...parsed }
    }
    return parsed
  } catch {
    return undefined
  }
}

export interface SessionSummaryInput {
  id: string
  version?: number
  eventCount?: number
  title?: string
  updatedAt?: number
  lastMessageAt?: number
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  firstEventAt?: number
  project?: SessionProject
  mascot?: SessionMascot
  config?: SessionConfig
}

export function buildSessionSummary(input: SessionSummaryInput): SessionSummary {
  const id = input.id
  const version = Number(input.version) || SESSION_FORMAT_VERSION
  const eventCount = Number(input.eventCount) || 0
  const updatedAt = Number(input.updatedAt) || 0
  const lastMessageAt = Number(input.lastMessageAt) || 0
  const lastTurnEndedAt =
    typeof input.lastTurnEndedAt === 'number' && Number.isFinite(input.lastTurnEndedAt) && input.lastTurnEndedAt > 0
      ? input.lastTurnEndedAt
      : 0
  const lastTurnEndReason =
    typeof input.lastTurnEndReason === 'string' && input.lastTurnEndReason.trim()
      ? input.lastTurnEndReason.trim()
      : ''
  const firstEventAt = Number(input.firstEventAt) || 0
  const mascot =
    input.mascot && isSessionMascot(input.mascot)
      ? ensureSessionMascot(id, input.mascot)
      : mascotFromSessionId(id)
  const explicitTitle = input.config?.title?.trim()
  const rawTitle = input.title?.trim() ?? ''
  const title = explicitTitle
    ? explicitTitle.slice(0, 80)
    : rawTitle && rawTitle !== id.slice(0, 8)
      ? rawTitle
      : nameFromSessionMascot(mascot)
  const createdAt = Number(input.config?.createdAt)
  const stamp =
    Number.isFinite(createdAt) && createdAt > 0
      ? createdAt
      : firstEventAt > 0
        ? firstEventAt
        : updatedAt
  return {
    id,
    version,
    eventCount,
    title,
    updatedAt,
    ...(lastMessageAt > 0 ? { lastMessageAt } : {}),
    ...(lastTurnEndedAt > 0 ? { lastTurnEndedAt } : {}),
    ...(lastTurnEndedAt > 0 && lastTurnEndReason ? { lastTurnEndReason } : {}),
    ...(input.project ? { project: { ...input.project } } : {}),
    mascot: { ...mascot },
    ...(input.config || stamp > 0
      ? { config: { ...(input.config ?? {}), ...(stamp > 0 ? { createdAt: stamp } : {}) } }
      : {}),
  }
}

export function recordToSessionSummary(record: SessionRecord, updatedAt?: number): SessionSummary {
  const persistedCount = record.events.reduce((n, ev) => (ev.seq >= 0 ? n + 1 : n), 0)
  const touched = updatedAt ?? record.events.at(-1)?.ts ?? 0
  const spoken = lastSpokenAt(record.events)
  const lastTurnEnd = extractLastTurnEnd(record.events)
  const firstEventAt = record.events[0]?.ts ?? 0
  return buildSessionSummary({
    id: record.id,
    version: record.version,
    eventCount: persistedCount,
    title: sessionDisplayTitle(record),
    updatedAt: touched,
    lastMessageAt: spoken,
    ...(lastTurnEnd ? { lastTurnEndedAt: lastTurnEnd.endedAt, lastTurnEndReason: lastTurnEnd.reason } : {}),
    firstEventAt,
    project: record.project,
    mascot: record.mascot,
    config: record.config,
  })
}

export type SqlSessionSummaryRow = {
  id: string
  version: number
  project_json: string | null
  mascot_json: string | null
  config_json: string | null
  event_count: number
  title: string
  updated_at: number
  last_message_at?: number | null
  first_event_at?: number | null
  last_turn_ended_at?: number | null
  last_turn_end_reason?: string | null
}

export function sqlRowToSessionSummary(row: SqlSessionSummaryRow): SessionSummary {
  return buildSessionSummary({
    id: row.id,
    version: row.version,
    eventCount: row.event_count,
    title: row.title,
    updatedAt: row.updated_at,
    lastMessageAt: Number(row.last_message_at) || 0,
    firstEventAt: Number(row.first_event_at) || 0,
    ...(row.last_turn_ended_at ? { lastTurnEndedAt: Number(row.last_turn_ended_at) } : {}),
    ...(row.last_turn_end_reason ? { lastTurnEndReason: row.last_turn_end_reason } : {}),
    project: parseSessionProjectJson(row.project_json),
    mascot: parseSessionMascotJson(row.mascot_json),
    config: parseSessionConfigJson(row.config_json),
  })
}
