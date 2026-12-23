import type {
  CollectionListPageQuery,
  CollectionListPageResult,
  CollectionSpec,
  DbRecord,
} from '@biu/type-file-system'
import { getSessionsEnvConfig } from '@biu/host-runtime'
import { hostCtxBudget } from '@biu/host-runtime/env'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  caseInsensitiveOrderSql,
  castBigIntSql,
  createSqlParams,
  jsonFieldTextSql,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { attachRecordWarnings, recordBuiltinValues, normalizeSchemaValue } from '@biu/type-file-system'
import {
  AGENT_ACTIVITY_STATE_ORDER,
  agentActivityStateRank,
  buildResetAcpRemoteSessionPatch,
  detectDependsOnCycle,
  formatAcpCommandLine,
  isAgentStateActive,
  isCancelledTurnEndReason,
  isErrorTurnEndReason,
  isSessionCompactPoint,
  nameFromSessionMascot,
  normalizeDependsOnList,
  normalizeHandoffMode,
  normalizeSessionConfig,
  parseAcpCommandLine,
  type AgentActivityState,
  type HostAgentStateSnapshot,
  type MessageSender,
  type PipelineHandoffMode,
  type SessionAcpConfig,
  type SessionAcpConfigPatch,
  type SessionAcpRemoteSessionState,
  type SessionConfig,
  type SessionEvent,
  type SessionEventBody,
  type SessionRuntime,
  type SessionSummary,
} from '@biu/types/session'
import { buildAcpConfigFromPreset, inferAcpPreset } from './acp/presets.ts'
import { assertCanSendToAgent, assertCanSpawnChildAgent } from './acp/lineage.ts'
import { COMPACT_GUIDE, lastUsageBeforeCompact, retrieveHistory } from './session-compact.ts'
import { findEvent, projectTrajectoryRows } from './trajectory-index.ts'
import { GROK_COLORS, GROK_SHAPES, ensureSessionMascot, isSessionMascot, mascotFromSessionId } from './session-mascot.ts'
import { sqlRowToSessionSummary, type SqlSessionSummaryRow } from './session-summary.ts'
import { currentAgentId } from './session-scope.ts'
import {
  currentAgentCallChain,
  currentAgentTokenContext,
  currentAutomationCause,
  currentPromptLocale,
  normalizePromptLocale,
  runWithAgentCallChain,
  type AgentCallChain,
} from '@biu/host-runtime/data-paths'

function agentMaxHops(): number {
  return getSessionsEnvConfig().agentMaxHops
}

function agentSendTimeoutMs(): number {
  return getSessionsEnvConfig().agentSendTimeoutMs
}

type SessionRecordLike = {
  id: string
  events: SessionEvent[]
  config?: SessionConfig | null
  project?: { path?: string; name?: string } | null
}

export type SessionActivityState = AgentActivityState
export { isCancelledTurnEndReason, isErrorTurnEndReason }

export function computeSessionActivityState(input: {
  waitingApprovals?: number
  busy?: boolean
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  reviewedAt?: number
}): SessionActivityState {
  if (typeof input.waitingApprovals === 'number' && input.waitingApprovals > 0) return 'waiting'
  if (input.busy) return 'working'
  const endedAt =
    typeof input.lastTurnEndedAt === 'number' && Number.isFinite(input.lastTurnEndedAt) && input.lastTurnEndedAt > 0
      ? input.lastTurnEndedAt
      : 0
  const reviewedAt =
    typeof input.reviewedAt === 'number' && Number.isFinite(input.reviewedAt) && input.reviewedAt > 0
      ? input.reviewedAt
      : undefined
  const unreviewed = reviewedAt === undefined || (endedAt > 0 && endedAt > reviewedAt)
  if (isErrorTurnEndReason(input.lastTurnEndReason) && unreviewed) return 'error'
  if (
    endedAt > 0 &&
    !isErrorTurnEndReason(input.lastTurnEndReason) &&
    !isCancelledTurnEndReason(input.lastTurnEndReason) &&
    unreviewed
  ) {
    return 'review'
  }
  return 'idle'
}

type SessionLiveActivityHooks = {
  getAgentState?: (
    id: string,
    hints?: { config?: SessionConfig; lastTurnEndedAt?: number; lastTurnEndReason?: string },
  ) => HostAgentStateSnapshot | undefined
  isBusy?: (id: string) => boolean
  waitingApprovals?: (id: string) => number
  getLastTurnEnd?: (id: string) => { endedAt: number; reason?: string } | undefined
  getReviewedAt?: (id: string) => number | undefined
}

type SessionsLike = {
  listSummaries: () => Promise<SessionSummary[]>
  listPage?: (query: CollectionListPageQuery) => Promise<CollectionListPageResult | null> | CollectionListPageResult | null
  sqlDriver?: () => SqlDriverPort | null | undefined
  rename: (id: string, title: string) => Promise<unknown>
  patchConfig: (
    id: string,
    patch: Omit<
      SessionConfig,
      'maxSteps' | 'runtime' | 'acp' | 'acpRemoteSessions' | 'dependsOn' | 'pipelineTitle' | 'pipelinePrompt' | 'handoffMode'
    > & {
      maxSteps?: number | null
      runtime?: SessionRuntime | null
      acp?: SessionAcpConfigPatch | null
      acpRemoteSessions?: Record<string, SessionAcpRemoteSessionState> | null
      dependsOn?: string[] | null
      pipelineTitle?: string | null
      pipelinePrompt?: string | null
      handoffMode?: PipelineHandoffMode | null
    },
  ) => Promise<unknown>
  delete: (id: string) => Promise<boolean>
  create?: (opts?: { id?: string; title?: string; config?: SessionConfig }) => Promise<{ id: string }>
  require?: (id: string) => Promise<SessionRecordLike>
  append?: (id: string, body: SessionEventBody) => Promise<unknown>
  disposeAcpSession?: (id: string) => boolean | void | Promise<boolean | void>
  setProject?: (id: string, project: { path: string } | null) => Promise<unknown>
  getAgentState?: (
    id: string,
    hints?: { config?: SessionConfig; lastTurnEndedAt?: number; lastTurnEndReason?: string },
  ) => HostAgentStateSnapshot | undefined
  isBusy?: (id: string) => boolean
  waitingApprovals?: (id: string) => number
  getLastTurnEnd?: (id: string) => { endedAt: number; reason?: string } | undefined
  hydrateLastTurnEnds?: (
    items: ReadonlyArray<{ id: string; eventCount: number; updatedAt: number }>,
  ) => Promise<Map<string, { endedAt: number; reason?: string } | undefined>>
  getReviewedAt?: (id: string) => number | undefined
  hydrateReviewedAts?: (ids: ReadonlyArray<string>) => Promise<Map<string, number>>
  inboxPending?: (id: string) => number
  /**
   * 同步读一条会话的轻量摘要（不碰 events）。
   * 创建人/编辑人列只要 title + mascot，走这个就不会把整条会话日志读进内存。
   */
  peekSummary?: (id: string) => SessionSummary | null | undefined
  peekSummaryAsync?: (id: string) => Promise<SessionSummary | null | undefined>
  /** 根据用户消息起标题；不要把这次调用写进该 session 的时间线。 */
  suggestTitle?: (id: string, messages: UserTitleMessage[], locale?: string | null) => Promise<string>
  /** 向指定代理发送一条消息并驱动回合。 */
  sendMessage?: (
    id: string,
    text: string,
    opts?: { wait?: boolean; sender?: MessageSender },
  ) => Promise<{ text: string; steps?: unknown[] }>
  /** 从指定代理复制一份独立副本（可查看权限即可）。 */
  fork?: (id: string) => Promise<{ id: string; config?: { title?: string } | null }>
  /** 立即中断指定代理正在执行的当前回合（abort 生成/工具调用，且不再自动续跑排队任务）。 */
  cancel?: (id: string) => boolean | void | Promise<boolean | void>
}

export type UserTitleMessage = { text: string; ts: number }

function sessionCreatedAt(row: SessionSummary) {
  const fromConfig = Number(row.config?.createdAt)
  if (Number.isFinite(fromConfig) && fromConfig > 0) return fromConfig
  const fromUpdated = Number(row.updatedAt)
  return Number.isFinite(fromUpdated) && fromUpdated > 0 ? fromUpdated : 0
}

function applyLiveActivityFields(
  record: DbRecord,
  hooks?: SessionLiveActivityHooks,
  config?: SessionConfig,
): DbRecord {
  const id = String(record.id ?? '')
  const fallbackEndedAt =
    typeof record.lastTurnEndedAt === 'number' && Number.isFinite(record.lastTurnEndedAt) && record.lastTurnEndedAt > 0
      ? record.lastTurnEndedAt
      : undefined
  const fallbackEndReason =
    typeof record.lastTurnEndReason === 'string' && record.lastTurnEndReason.trim()
      ? record.lastTurnEndReason.trim()
      : undefined

  const snapshot = id
    ? hooks?.getAgentState?.(id, {
        ...(config ? { config } : {}),
        lastTurnEndedAt: fallbackEndedAt,
        lastTurnEndReason: fallbackEndReason,
      })
    : undefined

  if (snapshot) {
    const active = isAgentStateActive(snapshot.state)
    const reviewedAt = hooks?.getReviewedAt?.(id)
    const endedAt =
      typeof snapshot.lastTurnEndedAt === 'number' &&
      Number.isFinite(snapshot.lastTurnEndedAt) &&
      snapshot.lastTurnEndedAt > 0
        ? snapshot.lastTurnEndedAt
        : 0
    const normalizedReviewedAt =
      typeof reviewedAt === 'number' && Number.isFinite(reviewedAt) && reviewedAt > 0
        ? reviewedAt
        : undefined
    const unreviewed = normalizedReviewedAt === undefined || (endedAt > 0 && endedAt > normalizedReviewedAt)
    const activityState: SessionActivityState =
      snapshot.state === 'idle' &&
      endedAt > 0 &&
      !isErrorTurnEndReason(snapshot.lastTurnEndReason) &&
      !isCancelledTurnEndReason(snapshot.lastTurnEndReason) &&
      unreviewed
        ? 'review'
        : snapshot.state === 'error' &&
            normalizedReviewedAt !== undefined &&
            endedAt > 0 &&
            endedAt <= normalizedReviewedAt
          ? 'idle'
          : snapshot.state
    const next: DbRecord = { ...record, activityState, agentState: snapshot }
    if (!active && snapshot.lastTurnEndedAt) next.lastTurnEndedAt = snapshot.lastTurnEndedAt
    else delete next.lastTurnEndedAt
    if (!active && snapshot.lastTurnEndReason) next.lastTurnEndReason = snapshot.lastTurnEndReason
    else delete next.lastTurnEndReason
    return next
  }

  const waitingApprovals = id ? Number(hooks?.waitingApprovals?.(id) ?? 0) : 0
  const busy = Boolean(id && hooks?.isBusy?.(id))
  const trackedEnd = !busy && id ? hooks?.getLastTurnEnd?.(id) : undefined
  const rawEndedAt = trackedEnd?.endedAt ?? fallbackEndedAt
  const rawEndReason = trackedEnd?.reason ?? fallbackEndReason
  const reviewedAt = id ? hooks?.getReviewedAt?.(id) : undefined
  const activityState = computeSessionActivityState({
    waitingApprovals,
    busy,
    lastTurnEndedAt: busy ? undefined : rawEndedAt,
    lastTurnEndReason: busy ? undefined : rawEndReason,
    reviewedAt,
  })
  const next: DbRecord = { ...record, activityState }
  if (!busy && rawEndedAt) next.lastTurnEndedAt = rawEndedAt
  else delete next.lastTurnEndedAt
  if (!busy && rawEndReason) next.lastTurnEndReason = rawEndReason
  else delete next.lastTurnEndReason
  return next
}

function isSameAcpCommand(
  cur: SessionAcpConfig | undefined,
  parsed: { command: string; args: string[] },
): boolean {
  if (!cur?.command?.trim()) return false
  if (cur.command.trim() !== parsed.command.trim()) return false
  const curArgs = Array.isArray(cur.args) ? cur.args : []
  if (curArgs.length !== parsed.args.length) return false
  for (let i = 0; i < curArgs.length; i += 1) {
    if (curArgs[i] !== parsed.args[i]) return false
  }
  return true
}

type ParsedAcpModelPatch = { present: false } | { present: true; value: string }

type ParsedAcpConfigOptionsPatch =
  | { present: false }
  | { present: true; kind: 'clear' }
  | { present: true; kind: 'merge'; set: Record<string, string>; remove: string[] }

function parseAcpModelPatch(patch: Record<string, unknown>): ParsedAcpModelPatch {
  if (!('acpModel' in patch) || patch.acpModel === undefined) return { present: false }
  const raw = patch.acpModel
  if (raw === null) return { present: true, value: '' }
  if (typeof raw !== 'string') {
    throw new Error('invalid acpModel: expected string or null')
  }
  const value = raw.trim()
  if (value.length > 256) {
    throw new Error('invalid acpModel: value exceeds 256 characters')
  }
  return { present: true, value }
}

function parseAcpConfigOptionsObject(raw: Record<string, unknown>): ParsedAcpConfigOptionsPatch {
  const entries = Object.entries(raw)
  if (entries.length === 0) return { present: true, kind: 'clear' }
  const set: Record<string, string> = {}
  const remove: string[] = []
  for (const [rawKey, rawVal] of entries) {
    const key = String(rawKey).trim()
    if (!key || key.length > 64) {
      throw new Error(`invalid acpConfigOptions key: ${JSON.stringify(rawKey)}`)
    }
    if (rawVal === undefined) continue
    if (rawVal === null) {
      remove.push(key)
      continue
    }
    if (typeof rawVal !== 'string') {
      throw new Error(`invalid acpConfigOptions.${key}: expected string or null`)
    }
    const val = rawVal.trim()
    if (!val) {
      remove.push(key)
      continue
    }
    if (val.length > 256) {
      throw new Error(`invalid acpConfigOptions.${key}: value exceeds 256 characters`)
    }
    set[key] = val
  }
  if (Object.keys(set).length > 16) {
    throw new Error('invalid acpConfigOptions: at most 16 entries allowed')
  }
  return { present: true, kind: 'merge', set, remove }
}

function parseAcpConfigOptionsPatch(patch: Record<string, unknown>): ParsedAcpConfigOptionsPatch {
  if (!('acpConfigOptions' in patch) || patch.acpConfigOptions === undefined) return { present: false }
  const raw = patch.acpConfigOptions
  if (raw === null) return { present: true, kind: 'clear' }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { present: true, kind: 'clear' }
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new Error(
        'invalid acpConfigOptions: expected a key-value object or JSON object string, e.g. {"model":"gemini-helium","thought_level":"high"}',
      )
    }
    if (parsed === null) return { present: true, kind: 'clear' }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(
        'invalid acpConfigOptions: expected a key-value object, e.g. {"model":"gemini-helium","thought_level":"high"}',
      )
    }
    return parseAcpConfigOptionsObject(parsed as Record<string, unknown>)
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return parseAcpConfigOptionsObject(raw as Record<string, unknown>)
  }
  throw new Error(
    'invalid acpConfigOptions: expected a key-value object, e.g. {"model":"gemini-helium","thought_level":"high"}',
  )
}

function hasNonEmptyAcpOptionValues(
  modelPatch: ParsedAcpModelPatch,
  optionsPatch: ParsedAcpConfigOptionsPatch,
): boolean {
  if (modelPatch.present && modelPatch.value.length > 0) return true
  if (optionsPatch.present && optionsPatch.kind === 'merge' && Object.keys(optionsPatch.set).length > 0) return true
  return false
}

function collectEngineFieldWarnings(input: {
  effectiveRuntime: SessionRuntime
  hasNativeModel: boolean
  hasNativeProvider: boolean
  hasAcpModel: boolean
  hasAcpConfigOptions: boolean
}): string[] {
  const warnings: string[] = []
  if (input.effectiveRuntime === 'acp') {
    const nativeFields: string[] = []
    if (input.hasNativeModel) nativeFields.push('model')
    if (input.hasNativeProvider) nativeFields.push('provider')
    if (nativeFields.length > 0) {
      warnings.push(
        `当前生效执行引擎为 acp，顶层 native 字段（${nativeFields.join('、')}）不会对 ACP 生效；请改用 acpModel 或 acpConfigOptions（例如 {"model":"gemini-helium","thought_level":"high"}）。`,
      )
    }
  } else {
    const acpFields: string[] = []
    if (input.hasAcpModel) acpFields.push('acpModel')
    if (input.hasAcpConfigOptions) acpFields.push('acpConfigOptions')
    if (acpFields.length > 0) {
      warnings.push(
        `当前生效执行引擎为 native，ACP 字段（${acpFields.join('、')}）不会生效；如需使用 ACP，请设置 runtime="acp" 并提供 acpCommand（例如 "agy acp" 或 "gemini --acp"）。`,
      )
    }
  }
  return warnings
}

const MAX_RAW_DATA_URL_CHARS = 4096
const MAX_RAW_STRING_CHARS = 65_536

function truncateRawString(value: string, fieldPath: string, truncatedFields: string[], maxChars: number): string {
  if (value.length <= maxChars) return value
  truncatedFields.push(`${fieldPath} (${value.length} chars)`)
  const previewLen = value.startsWith('data:') ? 128 : Math.min(maxChars, 16_384)
  return `${value.slice(0, previewLen)}…[truncated from ${value.length} chars]`
}

function sanitizeRawEventValue(
  value: unknown,
  fieldPath: string,
  truncatedFields: string[],
): unknown {
  if (typeof value === 'string') {
    const isDataUrl = value.startsWith('data:')
    const cap = isDataUrl ? MAX_RAW_DATA_URL_CHARS : MAX_RAW_STRING_CHARS
    return truncateRawString(value, fieldPath, truncatedFields, cap)
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => sanitizeRawEventValue(item, `${fieldPath}[${idx}]`, truncatedFields))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue
      const nextPath = fieldPath ? `${fieldPath}.${k}` : k
      out[k] = sanitizeRawEventValue(v, nextPath, truncatedFields)
    }
    return out
  }
  return value
}

function sanitizeRawEvent(event: SessionEvent): { event: Record<string, unknown>; truncatedFields?: string[] } {
  const truncatedFields: string[] = []
  const sanitized = sanitizeRawEventValue(event, '', truncatedFields) as Record<string, unknown>
  return {
    event: sanitized,
    ...(truncatedFields.length ? { truncatedFields } : {}),
  }
}

function applyAcpModelAndConfigOptions(
  base: SessionAcpConfig,
  modelPatch: ParsedAcpModelPatch,
  optionsPatch: ParsedAcpConfigOptionsPatch,
): SessionAcpConfig {
  const next: SessionAcpConfig = {
    ...base,
    ...(base.configOptions ? { configOptions: { ...base.configOptions } } : {}),
  }

  let configOptionsTouchedModel = false
  if (optionsPatch.present) {
    if (optionsPatch.kind === 'clear') {
      delete next.configOptions
    } else {
      const merged: Record<string, string> = { ...(next.configOptions ?? {}) }
      for (const key of optionsPatch.remove) {
        delete merged[key]
        if (key === 'model') configOptionsTouchedModel = true
      }
      for (const [key, val] of Object.entries(optionsPatch.set)) {
        merged[key] = val
        if (key === 'model') configOptionsTouchedModel = true
      }
      if (Object.keys(merged).length > 16) {
        throw new Error('invalid acpConfigOptions: at most 16 entries allowed')
      }
      if (Object.keys(merged).length > 0) {
        next.configOptions = merged
      } else {
        delete next.configOptions
      }
      if ('model' in optionsPatch.set) {
        delete next.model
      }
    }
  }

  if (modelPatch.present) {
    const val = modelPatch.value
    if (!val) {
      delete next.model
      if (!configOptionsTouchedModel && next.configOptions && 'model' in next.configOptions) {
        delete next.configOptions.model
        if (Object.keys(next.configOptions).length === 0) {
          delete next.configOptions
        }
      }
    } else if (!configOptionsTouchedModel) {
      if (next.configOptions && 'model' in next.configOptions) {
        next.configOptions.model = val
        delete next.model
      } else {
        next.model = val
      }
    }
  }

  return next
}

function asRecord(
  row: SessionSummary,
  hooks?: SessionLiveActivityHooks,
  peekSummary?: (id: string) => SessionSummary | null | undefined,
): DbRecord {
  const mascot =
    row.mascot && isSessionMascot(row.mascot) ? ensureSessionMascot(row.id, row.mascot) : mascotFromSessionId(row.id)
  const isAcp = row.config?.runtime === 'acp'
  const acpPreset = isAcp
    ? (row.config?.acp?.preset ??
      (row.config?.acp?.command ? inferAcpPreset(row.config.acp.command, row.config.acp.args) : undefined))
    : undefined
  const acpModel = isAcp
    ? (row.config?.acp?.configOptions?.model?.trim() || row.config?.acp?.model?.trim() || '')
    : ''
  const acpConfigOptions =
    isAcp && row.config?.acp?.configOptions && Object.keys(row.config.acp.configOptions).length > 0
      ? { ...row.config.acp.configOptions }
      : undefined
  const spawnedBy =
    typeof row.config?.spawnedBy === 'string' && row.config.spawnedBy.trim() && row.config.spawnedBy.trim() !== row.id
      ? row.config.spawnedBy.trim()
      : ''
  const spawnDepth =
    typeof row.config?.spawnDepth === 'number' && Number.isFinite(row.config.spawnDepth) && row.config.spawnDepth > 0
      ? Math.floor(row.config.spawnDepth)
      : 0
  const parentSummary = spawnedBy ? peekSummary?.(spawnedBy) : null
  const parentMascot =
    parentSummary?.mascot && isSessionMascot(parentSummary.mascot)
      ? ensureSessionMascot(parentSummary.id, parentSummary.mascot)
      : undefined
  const spawnedByPerson = spawnedBy
    ? {
        kind: 'agent' as const,
        agentId: spawnedBy,
        name: parentSummary?.title?.trim() || spawnedBy.slice(0, 8),
        ...(parentMascot ? { mascot: parentMascot } : {}),
      }
    : undefined
  const base: DbRecord = {
    id: row.id,
    title: row.title,
    eventCount: row.eventCount,
    projectPath: row.project?.path ?? '',
    runtime: isAcp ? 'acp' : 'native',
    acpCommand: isAcp ? formatAcpCommandLine(row.config?.acp) : '',
    ...(acpPreset ? { acpPreset } : {}),
    acpModel,
    ...(acpConfigOptions ? { acpConfigOptions } : {}),
    model: row.config?.model ?? '',
    provider: row.config?.provider ?? '',
    systemPrompt: row.config?.systemPrompt ?? '',
    agentMode: row.config?.agentMode ?? '',
    templateId: row.config?.templateId ?? '',
    spawnedBy,
    spawnDepth,
    extraTools: Array.isArray(row.config?.extraTools) ? row.config.extraTools.map(String) : [],
    autoCompactInputTokens: row.config?.autoCompactInputTokens ?? 0,
    maxSteps: row.config?.maxSteps ?? 0,
    pipelineTitle: row.config?.pipelineTitle ?? '',
    pipelinePrompt: row.config?.pipelinePrompt ?? '',
    handoffMode: row.config?.handoffMode ?? 'manual',
    ...(typeof row.lastTurnEndedAt === 'number' && Number.isFinite(row.lastTurnEndedAt) && row.lastTurnEndedAt > 0
      ? { lastTurnEndedAt: row.lastTurnEndedAt }
      : {}),
    ...(typeof row.lastTurnEndReason === 'string' && row.lastTurnEndReason.trim()
      ? { lastTurnEndReason: row.lastTurnEndReason.trim() }
      : {}),
    mascot,
    mascotName: nameFromSessionMascot(mascot),
    mascotShape: mascot.shape,
    mascotColor: mascot.color,
    mascotEye: mascot.eye,
    ...recordBuiltinValues({
      createdAt: sessionCreatedAt(row),
      updatedAt: row.updatedAt,
      emoji: row.config?.emoji,
      tag: row.config?.tag,
      dependsOn: row.config?.dependsOn ?? [],
      ...(spawnedByPerson ? { createdBy: spawnedByPerson } : {}),
    }),
  }
  return applyLiveActivityFields(base, hooks, row.config)
}

const RENAME_USER_LIMIT = 100

export const TITLE_FROM_USER_PROMPT =
  '你要给这个 agent 起一个准确的名字。下面是用户发给这个 agent 的消息（带时间戳），用来判断这个 agent 在做什么。名字是给 agent 的，不是给某一条消息起标题。只输出名字本身，不要引号、不要解释。中文优先，不超过 20 个字。'

export const TITLE_FROM_USER_PROMPT_EN =
  'Generate an accurate, concise name for this agent. Below are the messages the user sent to this agent (with timestamps) to understand what this agent works on. Name the agent itself, not a single message. Output only the name itself — no quotes, no prefix, no explanation. Prefer English (2-6 words, max 40 characters) unless the user clearly communicates in another language.'

export function titlePromptForLocale(locale?: string | null): string {
  return normalizePromptLocale(locale) === 'en-US' ? TITLE_FROM_USER_PROMPT_EN : TITLE_FROM_USER_PROMPT
}

export function lastUserMessages(events: SessionEvent[], limit = RENAME_USER_LIMIT): UserTitleMessage[] {
  const out: UserTitleMessage[] = []
  for (let i = events.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const event = events[i]!
    if (event.type !== 'user/message') continue
    const text = String(event.text ?? '').trim()
    if (!text) continue
    out.push({ text, ts: Number(event.ts) || 0 })
  }
  return out.reverse()
}

export function formatUserMessagesForTitle(messages: UserTitleMessage[]) {
  return messages
    .map((item, index) => {
      const when = item.ts > 0 ? new Date(item.ts).toISOString() : ''
      const text = item.text.slice(0, 2000)
      return when ? `${index + 1}. [${when}] ${text}` : `${index + 1}. ${text}`
    })
    .join('\n')
}

export function sanitizeGeneratedTitle(raw: string) {
  let line = String(raw ?? '').split(/\r?\n/)[0]?.trim() ?? ''
  line = line.replace(/^(?:标题|名称|agent\s+name|agent|title|name)\s*[:：]\s*/i, '')
  line = line.replace(/^["'`「『“”]+/, '').replace(/["'`」』“”]+$/, '')
  line = line.replace(/[.。!！?？]+$/g, '').trim()
  if (!line) return ''
  return line.slice(0, 40)
}

function recentMessages(events: SessionEvent[], limit = 12) {
  const out: Array<{ role: string; text: string; kind?: string }> = []
  for (let i = events.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const event = events[i]!
    if (event.type === 'user/message') {
      out.push({ role: 'user', text: event.text, kind: event.kind })
    } else if (event.type === 'assistant/message' && event.text.trim()) {
      out.push({ role: 'assistant', text: event.text.slice(0, 800) })
    }
  }
  return out.reverse()
}

function sessionProgress(
  record: SessionRecordLike,
  opts: {
    afterSeq?: number
    textLimit?: number
    agentState?: HostAgentStateSnapshot
    busy?: boolean
    inboxPending?: number
  },
) {
  const textLimit = Math.min(2000, Math.max(80, opts.textLimit ?? 600))
  const afterSeq = opts.afterSeq == null || !Number.isFinite(opts.afterSeq) ? undefined : opts.afterSeq
  let turn: number | null = null
  let step: number | null = null
  let reason: string | undefined
  let openTurn = false
  let lastTool: { name: string; ok?: boolean } | null = null
  let assistantText = ''
  let usageInputTokens = 0
  let usageOutputTokens = 0
  let usageTotalTokens = 0
  for (const event of record.events) {
    const inDelta = afterSeq == null || event.seq > afterSeq
    if (event.type === 'turn/start') {
      turn = event.turn
      step = null
      reason = undefined
      openTurn = true
      assistantText = ''
    } else if (event.type === 'turn/end') {
      turn = event.turn
      reason = event.reason
      openTurn = false
      step = null
    } else if (event.type === 'step/start') {
      turn = event.turn
      step = event.step
      openTurn = true
    } else if (event.type === 'step/end') {
      turn = event.turn
      step = event.step
    } else if (event.type === 'tool/call' && inDelta) lastTool = { name: event.name }
    else if (event.type === 'tool/result' && inDelta) lastTool = { name: event.name, ok: event.ok }
    else if (event.type === 'assistant/message') {
      if (event.text.trim() && inDelta) assistantText = event.text
      if (event.usage) {
        const inTok = Number(event.usage.inputTokens) || 0
        const outTok = Number(event.usage.outputTokens) || 0
        const tot = Number(event.usage.totalTokens) || inTok + outTok
        usageInputTokens += inTok
        usageOutputTokens += outTok
        usageTotalTokens += tot
      }
    }
  }
  if (assistantText.length > textLimit) assistantText = `${assistantText.slice(0, textLimit)}…`
  const newest = record.events.at(-1)
  const state = opts.agentState?.state ?? ((opts.busy ?? openTurn) ? 'working' : 'idle')
  const active = isAgentStateActive(state)
  return {
    state,
    status: active ? 'running' : 'idle',
    ...(opts.agentState ? { agentState: opts.agentState } : {}),
    turn,
    step: opts.agentState?.step ?? step,
    ...(reason ? { reason } : {}),
    lastTool,
    assistantText,
    eventCount: record.events.length,
    newestSeq: newest?.seq ?? -1,
    updatedAt: newest?.ts ?? 0,
    inboxPending: opts.inboxPending ?? 0,
    usage: {
      inputTokens: usageInputTokens,
      outputTokens: usageOutputTokens,
      totalTokens: usageTotalTokens,
    },
  }
}

/**
 * Native async `SqlDriverPort` pushdown query for `/agents` (equal first-class SQLite + PostgreSQL).
 * Zero `sqlite_master`, `PRAGMA table_info`, `json_each`, `json_extract`, or 32-bit `CAST(... AS INTEGER)`.
 */
export async function queryAgentsListPageAsync(
  driver: SqlDriverPort,
  query: CollectionListPageQuery,
): Promise<CollectionListPageResult | null> {
  const dialect = driver.dialect
  const joinSqls: string[] = []
  const joinParams: unknown[] = []
  const whereSqls: string[] = []
  const whereParams: unknown[] = []

  // Build fragments cleanly so positional `?` (SQLite) and `$1..$N` (PG) are always aligned
  const addJoin = (sqlWithQ: string, ...vals: unknown[]) => {
    joinSqls.push(sqlWithQ)
    joinParams.push(...vals)
  }
  const addWhere = (sqlWithQ: string, ...vals: unknown[]) => {
    whereSqls.push(sqlWithQ)
    whereParams.push(...vals)
  }

  // Validate filter & sort SQL pushdown eligibility FIRST (0 SQL) so ineligible queries
  // (e.g. grouped-list filtering by computed `activityState`) return null without hitting `record_meta`.
  if (query.tagId) {
    addJoin(`INNER JOIN tag_stamps ts ON ts.collection = '/agents' AND ts.record_id = a.id AND ts.tag_id = ?`, query.tagId)
  }

  let idsFilter: string[] | null = null
  if (query.ids?.length) {
    idsFilter = query.ids
  }

  const q = String(query.q ?? '').trim().toLowerCase()
  if (q) {
    const pat = `%${q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
    addWhere(
      `(lower(a.id) LIKE ? ESCAPE '\\' OR lower(a.title) LIKE ? ESCAPE '\\' OR lower(COALESCE(a.project_json, '')) LIKE ? ESCAPE '\\')`,
      pat,
      pat,
      pat,
    )
  }

  if (query.filter) {
    let attrIdx = 0
    for (const [key, rawVal] of Object.entries(query.filter)) {
      if (rawVal === undefined || rawVal === '') continue
      if (key === 'tag') continue
      if (key === '$tree' || key === '$treeRoot' || key.startsWith('$')) return null
      if (key === 'id' && typeof rawVal === 'string') {
        addWhere('a.id = ?', rawVal)
        continue
      }
      if (key === 'title' && typeof rawVal === 'string') {
        addWhere('a.title = ?', rawVal)
        continue
      }
      if (key === 'eventCount') {
        const n = Number(rawVal)
        if (!Number.isFinite(n)) return null
        addWhere('a.event_count = ?', n)
        continue
      }
      if (key === 'provider' && typeof rawVal === 'string') {
        addWhere(`${jsonFieldTextSql(dialect, 'a.config_json', 'provider')} = ?`, rawVal)
        continue
      }
      if (key === 'runtime' && typeof rawVal === 'string') {
        if (rawVal === 'acp') {
          addWhere(`${jsonFieldTextSql(dialect, 'a.config_json', 'runtime')} = 'acp'`)
        } else {
          addWhere(`COALESCE(${jsonFieldTextSql(dialect, 'a.config_json', 'runtime')}, 'native') = ?`, rawVal)
        }
        continue
      }
      if (key === 'model' && typeof rawVal === 'string') {
        addWhere(`${jsonFieldTextSql(dialect, 'a.config_json', 'model')} = ?`, rawVal)
        continue
      }
      if (key === 'agentMode' && typeof rawVal === 'string') {
        addWhere(`${jsonFieldTextSql(dialect, 'a.config_json', 'agentMode')} = ?`, rawVal)
        continue
      }
      if (key === 'templateId' && typeof rawVal === 'string') {
        addWhere(`${jsonFieldTextSql(dialect, 'a.config_json', 'templateId')} = ?`, rawVal)
        continue
      }
      if (key === 'spawnedBy' && typeof rawVal === 'string') {
        addWhere(`${jsonFieldTextSql(dialect, 'a.config_json', 'spawnedBy')} = ?`, rawVal)
        continue
      }
      if (key === 'projectPath' && typeof rawVal === 'string') {
        addWhere(`COALESCE(${jsonFieldTextSql(dialect, 'a.project_json', 'path')}, '') = ?`, rawVal)
        continue
      }
      if (key.startsWith('tag::')) {
        const rest = key.slice(5)
        const split = rest.indexOf('::')
        if (split <= 0) return null
        if (typeof rawVal !== 'string' && typeof rawVal !== 'number' && typeof rawVal !== 'boolean') return null
        const packId = rest.slice(0, split)
        const fieldKey = rest.slice(split + 2)
        const alias = `ai_${attrIdx++}`
        addJoin(
          `INNER JOIN tag_attr_index ${alias} ON ${alias}.collection = '/agents' AND ${alias}.pack_id = ? AND ${alias}.field_key = ? AND ${alias}.record_id = a.id`,
          packId,
          fieldKey,
        )
        if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
          addWhere(`${alias}.val_num = ?`, rawVal)
        } else {
          addWhere(
            `${alias}.val_text = ?`,
            typeof rawVal === 'boolean' ? (rawVal ? 'true' : 'false') : String(rawVal),
          )
        }
        continue
      }
      return null
    }
  }

  const specs = query.sorts?.length ? query.sorts : [{ field: query.sortField, dir: query.sortDir }]
  const orderTerms: string[] = []
  for (const spec of specs) {
    const dir = spec.dir === 'desc' ? 'DESC' : 'ASC'
    const field = spec.field.trim() || 'updatedAt'
    if (field === 'updatedAt') orderTerms.push(`a.updated_at ${dir}`)
    else if (field === 'createdAt') {
      orderTerms.push(
        `COALESCE(${castBigIntSql(dialect, jsonFieldTextSql(dialect, 'a.config_json', 'createdAt'))}, a.updated_at) ${dir}`,
      )
    } else if (field === 'title') orderTerms.push(caseInsensitiveOrderSql(dialect, 'a.title', dir))
    else if (field === 'eventCount') orderTerms.push(`a.event_count ${dir}`)
    else if (field === 'id') orderTerms.push(`a.id ${dir}`)
    else return null
  }
  const tieDir = specs[0]?.dir === 'desc' ? 'DESC' : 'ASC'
  orderTerms.push(`a.id ${tieDir}`)

  let hasMeta = true
  let anyDeleted = false
  try {
    const hit = await queryOneNativeOrFallback<{ ok?: number }>(
      driver,
      `SELECT 1 AS ok FROM record_meta WHERE collection = '/agents' AND deleted_at IS NOT NULL LIMIT 1`,
    )
    anyDeleted = Boolean(hit)
  } catch {
    hasMeta = false
  }

  if (query.trash) {
    if (!hasMeta) return { rows: [], total: 0 }
    addJoin(`INNER JOIN record_meta rm ON rm.collection = '/agents' AND rm.record_id = a.id AND rm.deleted_at IS NOT NULL`)
  } else if (hasMeta && anyDeleted) {
    addWhere(
      `NOT EXISTS (SELECT 1 FROM record_meta rm WHERE rm.collection = '/agents' AND rm.record_id = a.id AND rm.deleted_at IS NOT NULL)`,
    )
  }

  // Render portable placeholders in exact left-to-right textual order: joins -> where -> ids -> limit/offset
  const p = createSqlParams(dialect)
  const bindQs = (sqlWithQ: string, vals: readonly unknown[]) => {
    let idx = 0
    return sqlWithQ.replace(/\?/g, () => p.add(vals[idx++]))
  }
  const renderedJoins = bindQs(joinSqls.join('\n'), joinParams)
  const renderedWhereParts: string[] = []
  if (whereSqls.length > 0) {
    renderedWhereParts.push(bindQs(whereSqls.join(' AND '), whereParams))
  }
  if (idsFilter) {
    renderedWhereParts.push(`a.id ${p.inList(idsFilter, 'text')}`)
  }
  const whereClause = renderedWhereParts.length ? `WHERE ${renderedWhereParts.join(' AND ')}` : ''

  const countRow = await queryOneNativeOrFallback<{ total?: number }>(
    driver,
    `SELECT COUNT(*) AS total FROM agents a ${renderedJoins} ${whereClause}`,
    p.params,
  )
  const total = Number(countRow?.total ?? 0)
  if (total === 0 || query.offset >= total) return { rows: [], total }

  const limPh = p.add(query.limit)
  const offPh = p.add(query.offset)
  const sqlRows = await queryNativeOrFallback<SqlSessionSummaryRow>(
    driver,
    `SELECT a.id, a.version, a.project_json, a.mascot_json, a.config_json, a.event_count, a.title, a.updated_at, a.last_message_at, a.first_event_at
     FROM agents a
     ${renderedJoins}
     ${whereClause}
     ORDER BY ${orderTerms.join(', ')}
     LIMIT ${limPh} OFFSET ${offPh}`,
    p.params,
  )

  return { rows: sqlRows.map((row) => asRecord(sqlRowToSessionSummary(row))), total }
}

function summarySortValue(row: SessionSummary, field: string): number | string {
  if (field === 'updatedAt') return Number(row.updatedAt) || 0
  if (field === 'createdAt') return sessionCreatedAt(row)
  if (field === 'eventCount') return Number(row.eventCount) || 0
  if (field === 'title') return row.title ?? ''
  if (field === 'id') return row.id
  return ''
}

export function sessionsCollection(sessions: SessionsLike): CollectionSpec & { peek: (id: string) => DbRecord | undefined } {
  const toRecord = (row: SessionSummary) => asRecord(row, sessions, sessions.peekSummary)
  const list = async () => {
    const summaries = await sessions.listSummaries()
    if (!summaries.length) return []
    const [ends] = await Promise.all([
      typeof sessions.hydrateLastTurnEnds === 'function'
        ? sessions.hydrateLastTurnEnds(summaries)
        : Promise.resolve(new Map<string, { endedAt: number; reason?: string } | undefined>()),
      typeof sessions.hydrateReviewedAts === 'function'
        ? sessions.hydrateReviewedAts(summaries.map((s) => s.id))
        : Promise.resolve(new Map<string, number>()),
    ])
    if (!ends.size) return summaries.map(toRecord)
    return summaries.map((row) => {
      const end = ends.get(row.id)
      if (!end) return toRecord(row)
      return toRecord({
        ...row,
        lastTurnEndedAt: end.endedAt,
        ...(end.reason ? { lastTurnEndReason: end.reason } : {}),
      })
    })
  }
  return {
    id: 'agents',
    path: '/agents',
    label: '代理',
    view: {
      moduleId: 'sessions-db',
      route: '/db-agents',
      title: '代理',
      inspector: true,
      blurb: '这张表的每一行是一个代理（agent）。一个代理 = 一个 session，id 就是代理 id。用户说「再开一个 agent / 叫另一个代理去做」= 在本表 db_create 新建一行（caps.create 为真时），或直接给已有代理发消息（action=send），不要去建插件。你自己也是其中一个代理。列表 db_list /agents。新建或改标题/emoji/标签/执行引擎（runtime=native|acp）/ACP 命令（acpCommand，如 gemini --acp 或 agy acp）/ACP 子模型（acpModel，写入 config.acp.model）/ACP 动态配置项（acpConfigOptions，对象或 JSON 字符串，写入 config.acp.configOptions；如 agy acp 传 {"model":"gemini-helium","thought_level":"high"}，update 时与现有项合并，单键传 null/"" 删除，整体传 null/""/{} 清空；单独改 acpModel/acpConfigOptions 或传相同 acpCommand 会保留已有 ACP 命令与会话状态）/native 模型（model）/服务商/系统提示/模式/额外工具/自动压缩输入 token/项目路径：db_create /agents 或 db_update /agents/<id>。聊天记录不在这张表，不能用 db_update 写对话。删除 db_delete 进回收站（记录还在）；彻底删除用 purge=true 或 db_action /trash/agents::<id> action=delete。本表动作（db_action path=/agents/<代理id> action=…）：fork=从这个代理复制一份独立副本（可查看权限即可）；send=直接给另一个代理发消息并驱动它回复（仅代理创建者本人可用；必填 args.text；可选 args.wait 默认 true 等待它回复，false 异步入队后再用 progress 查进度）；cancel=立即中断这个代理正在执行的当前回合（仅代理创建者本人可用，用于满标或任务完成后及时停机止损）；inspect=看这个代理的配置和最近几句对话（可选 args.limit；传 args.seq 时按精确序号返回该条完整原始事件 JSON）；query=在这一行代理的时间线里查事件（args.query 匹配类型或摘要，可再传 args.type；传 args.seq 精确读取单条事件并默认返回完整原始事件 JSON；传 args.raw=true 返回完整原始事件对象含 images/tool_calls/参数与结果；不传 query 返回最近若干条）；progress=看它当前回合忙不忙、在用什么工具、刚说了什么以及累计 token 消耗（轮询时把上次返回的 newestSeq 当作 afterSeq）；status=看它上下文 token 用了多少；compact=压缩它的旧上下文（第一次不传 text 会返回该怎么写摘要，第二次把摘要放进 args.text）；clear=丢掉摘要、硬切压缩点；retrieve=按关键词找回被压缩的旧内容（必填 args.query）；rename=根据用户发给这个代理的最近 100 条消息（带时间戳）给这个 agent 起准确名字。',
      order: 18,
      icon: 'cursor',
    },
    records: { update: true, create: Boolean(sessions.create), delete: true, allocateId: true },
    schema: {
      builtins: ['appearance', 'tag', 'tree', 'deps', 'order', 'audit', 'recordViews'],
      contentField: 'events',
      contentBackend: 'computed',
      columns: ['title', 'activityState', 'tag', 'eventCount', 'projectPath', 'updatedAt'],
      fields: {
        events: { type: 'file', label: '会话', writable: false },
        title: { type: 'string', label: '标题', writable: true },
        activityState: {
          type: 'select',
          label: '状态',
          enum: [...AGENT_ACTIVITY_STATE_ORDER],
          computed: true,
          writable: false,
          sortable: true,
        },
        lastTurnEndedAt: { type: 'datetime', label: '最近回合结束', computed: true, writable: false },
        lastTurnEndReason: { type: 'string', label: '最近结束原因', computed: true, writable: false },
        eventCount: { type: 'number', label: '事件数', computed: true, sortable: true },
        projectPath: { type: 'string', label: '项目路径', writable: true },
        runtime: { type: 'select', label: '执行引擎', enum: ['native', 'acp'], writable: true },
        acpCommand: { type: 'string', label: 'ACP 命令', writable: true },
        acpModel: {
          type: 'string',
          label: 'ACP 模型',
          writable: true,
          description:
            'ACP 引擎子模型 id（写入 config.acp.model；若引擎使用动态 configOptions 如 agy acp，也可直接写 acpConfigOptions.model）。传空字符串或 null 清空。',
          example: 'gemini-2.5-pro',
        },
        acpConfigOptions: {
          type: 'string',
          label: 'ACP 配置项',
          writable: true,
          description:
            'ACP 动态配置项键值对对象（或等价 JSON 字符串），写入 config.acp.configOptions（如 model、thought_level、mode）。update 时与已有项合并；单键传 null 或 "" 删除该键；整体传 null、"" 或 {} 清空。',
          example: { model: 'gemini-helium', thought_level: 'high' },
        },
        model: { type: 'string', label: '模型', writable: true },
        provider: { type: 'select', label: '服务商', enum: ['deepseek', 'openai', 'anthropic'], writable: true },
        systemPrompt: { type: 'string', label: '系统提示', writable: true },
        agentMode: { type: 'select', label: '模式', enum: ['standard', 'file', 'minimal'], writable: true },
        templateId: { type: 'string', label: '模板', writable: true },
        spawnedBy: { type: 'string', label: '派生来源代理', computed: true, writable: false },
        spawnDepth: { type: 'number', label: '派生深度', computed: true, writable: false },
        extraTools: { type: 'multi-select', label: '额外工具', writable: true },
        autoCompactInputTokens: { type: 'number', label: '自动压缩上限', writable: true },
        maxSteps: { type: 'number', label: '单回合最大步数', writable: true },
        pipelineTitle: { type: 'string', label: '流水线名称', writable: true },
        pipelinePrompt: { type: 'string', label: '接力任务指令', writable: true },
        handoffMode: { type: 'select', label: '接力模式', enum: ['manual', 'auto'], writable: true },
        updatedAt: { type: 'datetime', label: '更新时间', sortable: true },
        mascotName: { type: 'string', label: '形象', computed: true },
        mascotShape: { type: 'select', label: '外形', enum: [...GROK_SHAPES], computed: true },
        mascotColor: { type: 'select', label: '颜色', enum: [...GROK_COLORS], computed: true },
        mascotEye: { type: 'number', label: '眼睛', computed: true },
      },
    },
    list,
    listPage: async (query) => {
      const enrichPage = async (
        page: CollectionListPageResult | null,
        alreadyHydratedReviewedAts: boolean,
      ): Promise<CollectionListPageResult | null> => {
        if (!page) return null
        if (!alreadyHydratedReviewedAts && page.rows.length && typeof sessions.hydrateReviewedAts === 'function') {
          await sessions.hydrateReviewedAts(page.rows.map((r) => String(r.id ?? '')).filter(Boolean))
        }
        return {
          ...page,
          rows: page.rows.map((row) => applyLiveActivityFields(row, sessions)),
        }
      }
      if (typeof sessions.listPage === 'function') {
        // session-lifecycle's listPage already hydrates reviewedAts alongside lastTurnEnds.
        return enrichPage(await sessions.listPage(query), true)
      }
      const driver = sessions.sqlDriver?.()
      if (driver) {
        return enrichPage(await queryAgentsListPageAsync(driver, query), false)
      }
      // Without direct SQLite access, only push down pre-authorized ID-scoped requests (trash already resolved by RBAC)
      if (!query.ids?.length || query.trash || query.tagId) return null
      if (query.filter) {
        for (const [key, rawVal] of Object.entries(query.filter)) {
          if (rawVal === undefined || rawVal === '') continue
          if (key === 'tag') continue
          if (key === '$tree' || key === '$treeRoot' || key.startsWith('$')) return null
          if (
            ![
              'id',
              'title',
              'activityState',
              'runtime',
              'provider',
              'model',
              'agentMode',
              'templateId',
              'spawnedBy',
              'projectPath',
              'eventCount',
            ].includes(key)
          ) {
            return null
          }
        }
      }
      const specs = query.sorts?.length ? query.sorts : [{ field: query.sortField, dir: query.sortDir }]
      const sortable = new Set(['updatedAt', 'createdAt', 'eventCount', 'title', 'id', 'activityState'])
      if (specs.some((s) => !sortable.has(s.field.trim() || 'updatedAt'))) return null

      const allowSet = new Set(query.ids)
      const q = String(query.q ?? '').trim().toLowerCase()
      const all = await sessions.listSummaries()
      if (all.length && typeof sessions.hydrateReviewedAts === 'function') {
        await sessions.hydrateReviewedAts(all.map((item) => item.id))
      }
      const projectedAll = all.map((item) => ({ item, record: toRecord(item) }))
      const matched = projectedAll.filter(({ item, record }) => {
        if (!allowSet.has(item.id)) return false
        if (q) {
          const hay = `${item.id} ${item.title} ${item.project?.path ?? ''} ${item.config?.model ?? ''} ${item.config?.provider ?? ''}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        if (query.filter) {
          for (const [key, val] of Object.entries(query.filter)) {
            if (val === undefined || val === '' || key === 'tag') continue
            if (key === 'id' && item.id !== String(val)) return false
            if (key === 'title' && item.title !== String(val)) return false
            if (key === 'activityState' && record.activityState !== String(val)) return false
            if (key === 'runtime' && (item.config?.runtime === 'acp' ? 'acp' : 'native') !== String(val)) return false
            if (key === 'provider' && (item.config?.provider ?? '') !== String(val)) return false
            if (key === 'model' && (item.config?.model ?? '') !== String(val)) return false
            if (key === 'agentMode' && (item.config?.agentMode ?? '') !== String(val)) return false
            if (key === 'templateId' && (item.config?.templateId ?? '') !== String(val)) return false
            if (key === 'spawnedBy' && (item.config?.spawnedBy ?? '') !== String(val)) return false
            if (key === 'projectPath' && (item.project?.path ?? '') !== String(val)) return false
            if (key === 'eventCount' && Number(item.eventCount) !== Number(val)) return false
          }
        }
        return true
      })

      matched.sort((a, b) => {
        for (const spec of specs) {
          const field = spec.field.trim() || 'updatedAt'
          if (field === 'activityState') {
            const cmp = agentActivityStateRank(a.record.activityState) - agentActivityStateRank(b.record.activityState)
            if (cmp !== 0) return spec.dir === 'desc' ? -cmp : cmp
            continue
          }
          const av = summarySortValue(a.item, field)
          const bv = summarySortValue(b.item, field)
          const cmp =
            typeof av === 'number' && typeof bv === 'number'
              ? av - bv
              : String(av).localeCompare(String(bv), 'zh')
          if (cmp !== 0) return spec.dir === 'desc' ? -cmp : cmp
        }
        if (specs.some((s) => s.field.trim() === 'activityState')) {
          const uCmp = (Number(b.item.updatedAt) || 0) - (Number(a.item.updatedAt) || 0)
          if (uCmp !== 0) return uCmp
        }
        return a.item.id.localeCompare(b.item.id)
      })

      const total = matched.length
      if (total === 0 || query.offset >= total) return { rows: [], total }
      return {
        rows: matched.slice(query.offset, query.offset + query.limit).map((entry) => entry.record),
        total,
      }
    },
    get: async (id) => {
      // 只有真正要读正文（events）时才 require；列表投影只需要摘要字段。
      // 不要在这里 await list()：那是全表重列 + 逐条 mascot 迁移，会把表格卡住。
      if (typeof sessions.hydrateReviewedAts === 'function') {
        await sessions.hydrateReviewedAts([id])
      }
      const peeked = sessions.peekSummaryAsync ? await sessions.peekSummaryAsync(id) : sessions.peekSummary?.(id)
      if (peeked) return toRecord(peeked)
      const row = (await list()).find((item) => item.id === id) ?? null
      if (!row) return null
      if (!sessions.require) return row
      try {
        const full = await sessions.require(id)
        return { ...row, events: full.events }
      } catch {
        return row
      }
    },
    /** 同步 peek：只读摘要，不碰 events。页面表格的创建人列靠它，避免渲染时读会话日志。 */
    peek: (id: string) => {
      const peeked = sessions.peekSummary?.(id)
      return peeked ? toRecord(peeked) : undefined
    },
    update: async (id, patch) => {
      const acpModelPatch = parseAcpModelPatch(patch)
      const acpConfigOptionsPatch = parseAcpConfigOptionsPatch(patch)
      if (typeof patch.title === 'string') await sessions.rename(id, patch.title)
      const config: Omit<
        SessionConfig,
        'maxSteps' | 'runtime' | 'acp' | 'dependsOn' | 'pipelineTitle' | 'pipelinePrompt' | 'handoffMode'
      > & {
        maxSteps?: number | null
        runtime?: SessionRuntime | null
        acp?: SessionAcpConfig | null
        dependsOn?: string[] | null
        pipelineTitle?: string | null
        pipelinePrompt?: string | null
        handoffMode?: PipelineHandoffMode | null
      } = {}
      if ('emoji' in patch) config.emoji = String(patch.emoji ?? '')
      if ('tag' in patch) config.tag = normalizeSchemaValue(patch.tag)
      if (typeof patch.createdAt === 'number') config.createdAt = patch.createdAt
      if (patch.runtime === 'native' || patch.runtime === 'acp') {
        config.runtime = patch.runtime
      }
      const hasAcpCommand = 'acpCommand' in patch && patch.acpCommand !== undefined
      const hasNativeModel = typeof patch.model === 'string' && patch.model.trim().length > 0
      const hasNativeProvider = typeof patch.provider === 'string' && patch.provider.trim().length > 0
      const hasAcpModel = acpModelPatch.present && acpModelPatch.value.length > 0
      const hasAcpConfigOptions =
        acpConfigOptionsPatch.present &&
        acpConfigOptionsPatch.kind === 'merge' &&
        Object.keys(acpConfigOptionsPatch.set).length > 0
      let cachedCurConfig: SessionConfig | null | undefined
      const readCurrentConfig = async (): Promise<SessionConfig | undefined> => {
        if (cachedCurConfig !== undefined) return cachedCurConfig ?? undefined
        const peeked = sessions.peekSummaryAsync ? await sessions.peekSummaryAsync(id) : sessions.peekSummary?.(id)
        if (peeked) {
          cachedCurConfig = peeked.config ?? null
          return peeked.config
        }
        if (sessions.require) {
          try {
            const loaded = (await sessions.require(id))?.config ?? undefined
            cachedCurConfig = loaded ?? null
            return loaded
          } catch {
            /* fallback to listSummaries */
          }
        }
        const fromList = (await sessions.listSummaries()).find((row) => row.id === id)?.config
        cachedCurConfig = fromList ?? null
        return fromList
      }

      if (config.runtime === 'native') {
        config.acp = null
      } else if (hasAcpCommand) {
        const parsed = parseAcpCommandLine(String(patch.acpCommand ?? ''))
        if (parsed) {
          const curAcp = (await readCurrentConfig())?.acp
          const preset = inferAcpPreset(parsed.command, parsed.args)
          const baseAcp: SessionAcpConfig = isSameAcpCommand(curAcp, parsed)
            ? {
                ...curAcp!,
                ...(curAcp!.preset ? {} : preset ? { preset } : {}),
                command: parsed.command,
                ...(parsed.args.length ? { args: parsed.args } : {}),
              }
            : {
                ...(preset ? { preset } : {}),
                command: parsed.command,
                ...(parsed.args.length ? { args: parsed.args } : {}),
              }
          config.acp = applyAcpModelAndConfigOptions(baseAcp, acpModelPatch, acpConfigOptionsPatch)
          if (!('runtime' in patch)) config.runtime = 'acp'
        } else {
          config.acp = null
          if (!('runtime' in patch)) config.runtime = 'native'
        }
      } else if (config.runtime === 'acp' || acpModelPatch.present || acpConfigOptionsPatch.present) {
        const curAcp = (await readCurrentConfig())?.acp
        if (curAcp?.command?.trim()) {
          if (acpModelPatch.present || acpConfigOptionsPatch.present) {
            config.acp = applyAcpModelAndConfigOptions(curAcp, acpModelPatch, acpConfigOptionsPatch)
          }
        } else if (config.runtime === 'acp') {
          const defaultAcp =
            buildAcpConfigFromPreset('gemini') ?? { preset: 'gemini', command: 'gemini', args: ['--acp'] }
          config.acp = applyAcpModelAndConfigOptions(defaultAcp, acpModelPatch, acpConfigOptionsPatch)
        } else if (hasNonEmptyAcpOptionValues(acpModelPatch, acpConfigOptionsPatch)) {
          throw new Error(
            'cannot set acpModel or acpConfigOptions without an ACP command; set runtime="acp" and acpCommand first (e.g. "agy acp" or "gemini --acp")',
          )
        }
      }
      const effectiveRuntime: SessionRuntime =
        config.runtime === 'acp' || config.runtime === 'native'
          ? config.runtime
          : hasNativeModel || hasNativeProvider
            ? (await readCurrentConfig())?.runtime === 'acp'
              ? 'acp'
              : 'native'
            : 'native'
      const warnings = collectEngineFieldWarnings({
        effectiveRuntime,
        hasNativeModel,
        hasNativeProvider,
        hasAcpModel,
        hasAcpConfigOptions,
      })
      if (typeof patch.model === 'string') config.model = patch.model
      if (patch.provider === 'deepseek' || patch.provider === 'openai' || patch.provider === 'anthropic') {
        config.provider = patch.provider
      }
      if (typeof patch.systemPrompt === 'string') config.systemPrompt = patch.systemPrompt
      if (patch.agentMode === 'minimal' || patch.agentMode === 'file' || patch.agentMode === 'plan') config.agentMode = patch.agentMode
      if (patch.agentMode === 'standard' || patch.agentMode === 'create') config.agentMode = 'standard'
      if ('templateId' in patch) {
        config.templateId = typeof patch.templateId === 'string' ? patch.templateId.trim().slice(0, 128) : ''
      }
      if (Array.isArray(patch.extraTools)) config.extraTools = patch.extraTools.map((item) => String(item))
      if ('autoCompactInputTokens' in patch) {
        const n = Number(patch.autoCompactInputTokens)
        config.autoCompactInputTokens = Number.isFinite(n) ? Math.floor(n) : 0
      }
      if ('maxSteps' in patch) {
        // 0 / 空 = 清空会话级上限（传 null，确保经 JSON 序列化不丢失键）；正数 = 每回合硬上限。
        const n = Number(patch.maxSteps)
        config.maxSteps = Number.isFinite(n) && n > 0 ? Math.floor(n) : null
      }
      if ('dependsOn' in patch) {
        if (patch.dependsOn == null) {
          config.dependsOn = null
        } else {
          const rawDeps = Array.isArray(patch.dependsOn)
            ? patch.dependsOn.map((item) => String(item ?? '').trim()).filter(Boolean)
            : []
          if (rawDeps.includes(id)) {
            throw new Error(`检测到依赖环路（${id} → ${id}）：代理不能依赖自身`)
          }
          const nextDeps = normalizeDependsOnList(rawDeps, id)
          if (nextDeps.length) {
            const allSummaries = await sessions.listSummaries()
            const depsMap = new Map<string, readonly string[] | undefined>()
            for (const row of allSummaries) {
              depsMap.set(row.id, row.config?.dependsOn)
            }
            const cycle = detectDependsOnCycle(id, nextDeps, depsMap)
            if (cycle) {
              throw new Error(`检测到依赖环路（${cycle.join(' → ')}），已拒绝写入 dependsOn`)
            }
          }
          config.dependsOn = nextDeps.length ? nextDeps : null
        }
      }
      if ('pipelineTitle' in patch) {
        const val = typeof patch.pipelineTitle === 'string' ? patch.pipelineTitle.trim() : ''
        config.pipelineTitle = val ? val.slice(0, 80) : null
      }
      if ('pipelinePrompt' in patch) {
        const val = typeof patch.pipelinePrompt === 'string' ? patch.pipelinePrompt.trim() : ''
        config.pipelinePrompt = val ? val.slice(0, 16_000) : null
      }
      if ('handoffMode' in patch) {
        config.handoffMode = normalizeHandoffMode(patch.handoffMode) ?? null
      }
      if (Object.keys(config).length) await sessions.patchConfig(id, config)
      if ('projectPath' in patch && sessions.setProject) {
        const path = String(patch.projectPath ?? '').trim()
        await sessions.setProject(id, path ? { path } : null)
      }
      const peeked = sessions.peekSummaryAsync ? await sessions.peekSummaryAsync(id) : sessions.peekSummary?.(id)
      const next = peeked ? toRecord(peeked) : (await list()).find((row) => row.id === id)
      if (!next) throw new Error(`unknown session: ${id}`)
      return attachRecordWarnings(next, warnings)
    },
    create: sessions.create
      ? async (rows) => {
          const callerTokenCtx = currentAgentTokenContext()
          const callerAgentId = callerTokenCtx?.callerAgentId ?? currentAgentId()
          let callerSpawnDepth: number | undefined = callerTokenCtx?.spawnDepth
          let activeChildCount: number | undefined
          if (callerTokenCtx || callerAgentId) {
            if (callerSpawnDepth === undefined && callerAgentId) {
              const callerSummary = sessions.peekSummaryAsync
                ? await sessions.peekSummaryAsync(callerAgentId)
                : sessions.peekSummary?.(callerAgentId)
              callerSpawnDepth = callerSummary?.config?.spawnDepth ?? 0
            }
            if (callerAgentId) {
              const allSummaries = await sessions.listSummaries()
              let active = 0
              for (const row of allSummaries) {
                if (row.config?.spawnedBy !== callerAgentId) continue
                const snap = sessions.getAgentState?.(row.id, { config: row.config })
                const isActive = snap
                  ? isAgentStateActive(snap.state)
                  : Boolean(sessions.isBusy?.(row.id)) || Number(sessions.waitingApprovals?.(row.id) ?? 0) > 0
                if (isActive) active += 1
              }
              activeChildCount = active
            }
          }
          const lineage = assertCanSpawnChildAgent({
            callerTokenCtx,
            callerAgentId,
            callerSpawnDepth,
            activeChildCount,
          })
          const out = []
          for (const fields of rows) {
            const acpModelPatch = parseAcpModelPatch(fields)
            const acpConfigOptionsPatch = parseAcpConfigOptionsPatch(fields)
            const hasNativeModel = typeof fields.model === 'string' && fields.model.trim().length > 0
            const hasNativeProvider = typeof fields.provider === 'string' && fields.provider.trim().length > 0
            const hasAcpModel = acpModelPatch.present && acpModelPatch.value.length > 0
            const hasAcpConfigOptions =
              acpConfigOptionsPatch.present &&
              acpConfigOptionsPatch.kind === 'merge' &&
              Object.keys(acpConfigOptionsPatch.set).length > 0
            const initConfig: SessionConfig = {}
            if (lineage.spawnedBy) initConfig.spawnedBy = lineage.spawnedBy
            if (typeof lineage.spawnDepth === 'number') initConfig.spawnDepth = lineage.spawnDepth
            if (typeof fields.templateId === 'string' && fields.templateId.trim()) {
              initConfig.templateId = fields.templateId.trim().slice(0, 128)
            }
            if (typeof fields.systemPrompt === 'string' && fields.systemPrompt.trim()) {
              initConfig.systemPrompt = fields.systemPrompt
            }
            if (fields.agentMode === 'minimal' || fields.agentMode === 'file' || fields.agentMode === 'plan') {
              initConfig.agentMode = fields.agentMode
            } else if (fields.agentMode === 'standard' || fields.agentMode === 'create') {
              initConfig.agentMode = 'standard'
            }
            if (Array.isArray(fields.extraTools)) {
              initConfig.extraTools = fields.extraTools.map((item) => String(item))
            }
            if (fields.runtime === 'acp' || fields.runtime === 'native') {
              initConfig.runtime = fields.runtime
            }
            if (initConfig.runtime !== 'native' && typeof fields.acpCommand === 'string' && fields.acpCommand.trim()) {
              const parsed = parseAcpCommandLine(fields.acpCommand)
              if (parsed) {
                const preset = inferAcpPreset(parsed.command, parsed.args)
                const baseAcp: SessionAcpConfig = {
                  ...(preset ? { preset } : {}),
                  command: parsed.command,
                  ...(parsed.args.length ? { args: parsed.args } : {}),
                }
                initConfig.acp = applyAcpModelAndConfigOptions(baseAcp, acpModelPatch, acpConfigOptionsPatch)
                if (!initConfig.runtime) initConfig.runtime = 'acp'
              }
            } else if (initConfig.runtime === 'acp') {
              const defaultAcp =
                buildAcpConfigFromPreset('gemini') ?? { preset: 'gemini', command: 'gemini', args: ['--acp'] }
              initConfig.acp = applyAcpModelAndConfigOptions(defaultAcp, acpModelPatch, acpConfigOptionsPatch)
            } else if (initConfig.runtime !== 'native' && hasNonEmptyAcpOptionValues(acpModelPatch, acpConfigOptionsPatch)) {
              throw new Error(
                'cannot set acpModel or acpConfigOptions without an ACP command; set runtime="acp" and acpCommand first (e.g. "agy acp" or "gemini --acp")',
              )
            }
            const effectiveRuntime: SessionRuntime = initConfig.runtime === 'acp' ? 'acp' : 'native'
            const warnings = collectEngineFieldWarnings({
              effectiveRuntime,
              hasNativeModel,
              hasNativeProvider,
              hasAcpModel,
              hasAcpConfigOptions,
            })
            if (fields.provider === 'deepseek' || fields.provider === 'openai' || fields.provider === 'anthropic') {
              initConfig.provider = fields.provider
            }
            if (typeof fields.model === 'string' && fields.model.trim()) {
              initConfig.model = fields.model.trim()
            }
            const requestedId = typeof fields.id === 'string' && fields.id.trim() ? fields.id.trim() : undefined
            if (Array.isArray(fields.dependsOn)) {
              const rawDeps = fields.dependsOn.map((item) => String(item ?? '').trim()).filter(Boolean)
              if (requestedId && rawDeps.includes(requestedId)) {
                throw new Error(`检测到依赖环路（${requestedId} → ${requestedId}）：代理不能依赖自身`)
              }
              const nextDeps = normalizeDependsOnList(rawDeps, requestedId)
              if (nextDeps.length && requestedId) {
                const allSummaries = await sessions.listSummaries()
                const depsMap = new Map<string, readonly string[] | undefined>()
                for (const row of allSummaries) depsMap.set(row.id, row.config?.dependsOn)
                const cycle = detectDependsOnCycle(requestedId, nextDeps, depsMap)
                if (cycle) {
                  throw new Error(`检测到依赖环路（${cycle.join(' → ')}），已拒绝创建`)
                }
              }
              if (nextDeps.length) initConfig.dependsOn = nextDeps
            }
            if (typeof fields.pipelineTitle === 'string' && fields.pipelineTitle.trim()) {
              initConfig.pipelineTitle = fields.pipelineTitle.trim().slice(0, 80)
            }
            if (typeof fields.pipelinePrompt === 'string' && fields.pipelinePrompt.trim()) {
              initConfig.pipelinePrompt = fields.pipelinePrompt.trim().slice(0, 16_000)
            }
            const mode = normalizeHandoffMode(fields.handoffMode)
            if (mode) initConfig.handoffMode = mode
            const rec = await sessions.create!({
              ...(requestedId ? { id: requestedId } : {}),
              ...(typeof fields.title === 'string' ? { title: fields.title } : {}),
              ...(Object.keys(initConfig).length ? { config: initConfig } : {}),
            })
            if (typeof fields.projectPath === 'string' && fields.projectPath.trim() && sessions.setProject) {
              await sessions.setProject(rec.id, { path: fields.projectPath.trim() })
            }
            const peeked = sessions.peekSummaryAsync
              ? await sessions.peekSummaryAsync(rec.id)
              : sessions.peekSummary?.(rec.id)
            const next = peeked ? toRecord(peeked) : (await list()).find((row) => row.id === rec.id)
            if (!next) throw new Error(`unknown session: ${rec.id}`)
            out.push(attachRecordWarnings(next, warnings))
          }
          return out
        }
      : undefined,
    remove: async (query) => {
      const ids = query.ids ?? []
      for (const id of ids) {
        if (!(await sessions.delete(id))) throw new Error(`unknown session: ${id}`)
      }
      return ids
    },
    actions: [
      {
        id: 'chat',
        requiredAction: 'resource:read',
        label: '会话',
        for: 'user',
        placement: ['row', 'detail'],
        description: '把当前代理换成这一行，打开会话。',
        run: async (id) => ({ ok: true, agentId: id }),
      },
      {
        id: 'fork',
        requiredAction: 'resource:read',
        label: 'Fork',
        for: 'both',
        placement: ['row', 'detail'],
        description: '从这个代理复制一份独立的副本（含历史对话与配置），新代理归自己所有。可查看权限即可使用。',
        run: async (id) => {
          if (!sessions.fork) throw new Error('session fork unavailable')
          const child = await sessions.fork(id)
          return {
            ok: true,
            agentId: child.id,
            parentId: id,
            ...(child.config?.title ? { title: child.config.title } : {}),
          }
        },
      },
      {
        id: 'rename',
        requiredAction: 'resource:update',
        label: '命名',
        for: 'both',
        placement: ['row', 'detail'],
        description:
          '根据用户发给这个代理的最近 100 条消息（带时间戳）给这个 agent 起一个准确的名字，并写回 title。不是给某条消息起标题。也不会把这次调用写进对话。',
        run: async (id, _record, args) => {
          if (!sessions.require) throw new Error('session rename unavailable')
          if (!sessions.suggestTitle) throw new Error('session title model unavailable')
          const record = await sessions.require(id)
          const initialTitle = record.config?.title?.trim() ?? ''
          const userMessages = lastUserMessages(record.events, RENAME_USER_LIMIT)
          if (!userMessages.length) throw new Error('没有用户消息，无法生成标题')
          const resolvedLocale =
            normalizePromptLocale(typeof args?.locale === 'string' ? args.locale : undefined) ??
            currentPromptLocale() ??
            normalizePromptLocale(record.config?.locale)
          const title = sanitizeGeneratedTitle(
            await (resolvedLocale
              ? sessions.suggestTitle(id, userMessages, resolvedLocale)
              : sessions.suggestTitle(id, userMessages)),
          )
          if (!title) throw new Error('模型没有给出标题')
          if (args?.onlyIfUnchanged === true) {
            const latest = await sessions.require(id)
            if ((latest.config?.title?.trim() ?? '') !== initialTitle) {
              return { ok: true, agentId: id, title: latest.config?.title ?? '', skipped: true }
            }
          }
          await sessions.rename(id, title)
          return { ok: true, agentId: id, title }
        },
      },
      {
        id: 'send',
        requiredAction: 'resource:manage-permissions',
        label: '发消息',
        for: 'agent',
        placement: [],
        description:
          '直接给这个代理发一条消息并驱动它执行/回复。必填 args.text；可选 args.wait 默认 true（等待这一轮回复并返回 text），传 false 则立即入队异步执行（之后可用 progress 轮询）。不能给自己发消息。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要发给该代理的消息内容' },
            wait: {
              type: 'boolean',
              description: '默认 true（等待对方回复并返回结果）；false 为异步入队立即返回',
            },
          },
          required: ['text'],
        },
        run: async (id, _record, args) => {
          if (!sessions.sendMessage) throw new Error('session send unavailable')
          const text = String(args?.text ?? '').trim()
          if (!text) throw new Error('args.text is required')
          const callerTokenCtx = currentAgentTokenContext()
          const callerId = callerTokenCtx?.callerAgentId ?? currentAgentId()
          const outerChain = currentAgentCallChain()
          const { nextChain: nextChainEntries } = assertCanSendToAgent({
            targetAgentId: id,
            callerTokenCtx,
            callerAgentId: callerId,
            callChain: outerChain?.chain,
            maxHops: agentMaxHops(),
          })
          await sessions.require?.(id)
          const wait = args?.wait !== false
          const sender: MessageSender | undefined = callerId ? { type: 'session', agentId: callerId } : undefined
          const activeAutomationCause = currentAutomationCause() ?? outerChain?.automationCause
          const nextChain: AgentCallChain = {
            chain: nextChainEntries,
            ...(activeAutomationCause ? { automationCause: activeAutomationCause } : {}),
          }
          const invoke = () =>
            runWithAgentCallChain(nextChain, () =>
              sessions.sendMessage!(id, text, { wait, ...(sender ? { sender } : {}) }),
            )
          if (!wait) {
            await invoke()
            return { ok: true, agentId: id, queued: true, wait: false }
          }
          const timeoutMs = agentSendTimeoutMs()
          let timer: ReturnType<typeof setTimeout> | null = null
          const turn =
            timeoutMs > 0
              ? await Promise.race([
                  invoke().finally(() => {
                    if (timer) clearTimeout(timer)
                  }),
                  new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(
                      () => reject(new Error(`等待代理 ${id} 回复超时（>${Math.round(timeoutMs / 1000)}s），已中断等待`)),
                      timeoutMs,
                    )
                  }),
                ])
              : await invoke()
          const rawText = String(turn?.text ?? '')
          const replyText = rawText.length > 4000 ? `${rawText.slice(0, 4000)}…` : rawText
          return {
            ok: true,
            agentId: id,
            queued: false,
            wait: true,
            text: replyText,
            steps: Array.isArray(turn?.steps) ? turn.steps.length : 0,
          }
        },
      },
      {
        id: 'cancel',
        requiredAction: 'resource:manage-permissions',
        label: '停止',
        for: 'agent',
        placement: [],
        description:
          '立即中断该代理正在执行的当前回合（abort 当前生成与工具调用，且不再自动续跑排队任务）。',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: '可选：中断原因说明' },
          },
        },
        run: async (id) => {
          if (!sessions.cancel) throw new Error('session cancel unavailable')
          await sessions.require?.(id)
          const wasBusy = Boolean(await sessions.cancel(id))
          return { ok: true, agentId: id, cancelled: true, wasBusy }
        },
      },
      {
        id: 'inspect',
        requiredAction: 'resource:read',
        label: '检查',
        for: 'agent',
        placement: [],
        description:
          '看这一个代理（这一行 session）的配置和最近几句对话。args.limit 默认 12、最大 40。传入 args.seq 时按精确序号返回该条完整原始事件 JSON（含 images、tool_calls、参数与结果等）。要跟它当前回合用 progress。',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: '最近消息条数，默认 12，最大 40' },
            seq: {
              type: 'number',
              description: '可选：按精确序号读取单条完整原始事件 JSON（含 images、tool_calls、参数与结果等字段）',
            },
            raw: {
              type: 'boolean',
              description: '可选：配合 seq 控制是否返回完整原始事件对象（传了 seq 时默认为 true）',
            },
          },
        },
        run: async (id, _record, args) => {
          if (!sessions.require) throw new Error('session inspect unavailable')
          const record = await sessions.require(id)
          const hasSeq = args?.seq !== undefined && args?.seq !== null && args?.seq !== ''
          if (hasSeq) {
            const seq = Number(args.seq)
            if (!Number.isInteger(seq)) throw new Error('invalid seq: expected an integer event sequence number')
            const found = findEvent(record.events, seq)
            if (!found) {
              return { ok: true, id: record.id, agentId: record.id, seq, hits: 0, event: null }
            }
            const raw = args?.raw !== false
            if (raw) {
              const { event, truncatedFields } = sanitizeRawEvent(found)
              return {
                ok: true,
                id: record.id,
                agentId: record.id,
                seq,
                hits: 1,
                event,
                ...(truncatedFields ? { truncatedFields } : {}),
              }
            }
            const row = projectTrajectoryRows(record.events).find((item) => item.seq === seq)
            return {
              ok: true,
              id: record.id,
              agentId: record.id,
              seq,
              hits: 1,
              summary: row
                ? { seq: row.seq, type: row.type, turn: row.turn, step: row.step, summary: row.summary }
                : { seq: found.seq, type: found.type, turn: null, step: null, summary: found.type },
            }
          }
          const limit = Math.min(40, Math.max(1, Number(args?.limit) || 12))
          const agentState = sessions.getAgentState?.(id, { config: record.config ?? undefined })
          const active = agentState ? isAgentStateActive(agentState.state) : Boolean(sessions.isBusy?.(id))
          return {
            id: record.id,
            state: agentState?.state ?? (active ? 'working' : 'idle'),
            status: active ? 'running' : 'idle',
            ...(agentState ? { agentState } : {}),
            title: record.config?.title,
            config: record.config ?? null,
            project: record.project ?? null,
            tag: record.config?.tag ?? { tags: [], values: {} },
            eventCount: record.events.length,
            recent: recentMessages(record.events, limit),
          }
        },
      },
      {
        id: 'query',
        requiredAction: 'resource:read',
        label: '查询',
        for: 'agent',
        placement: [],
        description:
          '在这一个代理的时间线里查事件。args.query 匹配类型或摘要；args.type 可限定事件类型；args.seq 按精确序号定位单条事件（传入时默认返回完整原始事件 JSON）；args.raw=true 时返回完整原始事件对象（含 images、tool_calls、参数与结果等字段，不再截断成 summary）。不传 query 返回最近若干条。只查这一行 session。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词，匹配类型或摘要' },
            type: { type: 'string', description: '只看这一类事件，如 tool/call、user/message' },
            limit: { type: 'number', description: '最多几条，默认 40，最大 80' },
            seq: {
              type: 'number',
              description: '按精确序号定位单条事件；传入时默认返回完整原始事件 JSON（含 images、tool_calls、参数与结果等字段）',
            },
            raw: {
              type: 'boolean',
              description: '是否返回完整原始事件 JSON（默认 false 返回精简 summary；传了 seq 时默认为 true）',
            },
          },
        },
        run: async (id, _record, args) => {
          if (!sessions.require) throw new Error('session query unavailable')
          const record = await sessions.require(id)
          const hasSeq = args?.seq !== undefined && args?.seq !== null && args?.seq !== ''
          const raw = args?.raw === true || (hasSeq && args?.raw !== false)
          if (hasSeq) {
            const seq = Number(args.seq)
            if (!Number.isInteger(seq)) throw new Error('invalid seq: expected an integer event sequence number')
            const found = findEvent(record.events, seq)
            if (!found) {
              return { ok: true, agentId: id, seq, hits: 0, results: [], ...(raw ? { event: null } : {}) }
            }
            if (raw) {
              const { event, truncatedFields } = sanitizeRawEvent(found)
              return {
                ok: true,
                agentId: id,
                seq,
                hits: 1,
                event,
                results: [event],
                ...(truncatedFields ? { truncatedFields } : {}),
              }
            }
            const row = projectTrajectoryRows(record.events).find((item) => item.seq === seq)
            const compact = row
              ? { seq: row.seq, type: row.type, turn: row.turn, step: row.step, summary: row.summary }
              : { seq: found.seq, type: found.type, turn: null, step: null, summary: found.type }
            return {
              ok: true,
              agentId: id,
              seq,
              hits: 1,
              results: [compact],
            }
          }
          const limit = Math.min(80, Math.max(1, Number(args?.limit) || 40))
          const q = String(args?.query ?? '').trim().toLowerCase()
          const type = String(args?.type ?? '').trim()
          let rows = projectTrajectoryRows(record.events)
          if (type) rows = rows.filter((row) => row.type === type)
          if (q) rows = rows.filter((row) => `${row.type} ${row.summary}`.toLowerCase().includes(q))
          const matched = rows.slice(-limit)
          if (!raw) {
            return {
              ok: true,
              agentId: id,
              hits: matched.length,
              results: matched.map((row) => ({
                seq: row.seq,
                type: row.type,
                turn: row.turn,
                step: row.step,
                summary: row.summary,
              })),
            }
          }
          const allTruncatedFields: string[] = []
          const rawResults = matched.map((row) => {
            const found = findEvent(record.events, row.seq)
            if (!found) {
              return { seq: row.seq, type: row.type, turn: row.turn, step: row.step, summary: row.summary }
            }
            const { event, truncatedFields } = sanitizeRawEvent(found)
            if (truncatedFields) {
              for (const f of truncatedFields) allTruncatedFields.push(`seq:${row.seq}.${f}`)
            }
            return {
              seq: row.seq,
              type: row.type,
              turn: row.turn,
              step: row.step,
              summary: row.summary,
              event,
            }
          })
          return {
            ok: true,
            agentId: id,
            hits: rawResults.length,
            results: rawResults,
            ...(allTruncatedFields.length ? { truncatedFields: allTruncatedFields } : {}),
          }
        },
      },
      {
        id: 'progress',
        requiredAction: 'resource:read',
        label: '进度',
        for: 'agent',
        placement: [],
        description:
          '看这一个代理当前回合：忙不忙、第几 turn、在用什么工具、刚说了什么。轮询时把上次 newestSeq 当作 afterSeq。',
        parameters: {
          type: 'object',
          properties: {
            afterSeq: { type: 'number', description: '只看该 seq 之后的工具/助手输出；轮询时用上次 newestSeq' },
            textLimit: { type: 'number', description: 'assistantText 字数上限，默认 600' },
          },
        },
        run: async (id, _record, args) => {
          if (!sessions.require) throw new Error('session progress unavailable')
          const record = await sessions.require(id)
          const agentState = sessions.getAgentState?.(id, { config: record.config ?? undefined })
          return {
            agentId: record.id,
            ...sessionProgress(record, {
              afterSeq: args?.afterSeq == null ? undefined : Number(args.afterSeq),
              textLimit: args?.textLimit == null ? undefined : Number(args.textLimit),
              agentState,
              busy: agentState ? isAgentStateActive(agentState.state) : sessions.isBusy?.(id),
              inboxPending: sessions.inboxPending?.(id),
            }),
          }
        },
      },
      {
        id: 'compact',
        label: '压缩上下文',
        for: 'agent',
        placement: [],
        description:
          '压缩这一个代理的旧上下文。第一次不要传 text，返回该怎么写摘要；再调用并把摘要放进 args.text。旧细节用 retrieve。',
        parameters: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description:
                '第 2 次调用必填。压缩摘要：当前位置/进度、关键决策、约束偏好、未完成事项。不传则只返回指南。',
            },
          },
        },
        run: async (id, _record, args) => {
          const text = String(args?.text ?? '').trim()
          if (!text) {
            return {
              kind: 'guide',
              note: '尚未压缩。按指南写摘要后，再 db_action action=compact 并传 args.text。',
              guide: COMPACT_GUIDE,
            }
          }
          if (!sessions.require) throw new Error('session compact unavailable')
          const record = await sessions.require(id)
          if (sessions.append) {
            await sessions.append(id, { type: 'system/compact', text })
          }
          const resetPatch = buildResetAcpRemoteSessionPatch(record.config)
          if (resetPatch) {
            await sessions.patchConfig(id, resetPatch)
          }
          const disposed = Boolean(await sessions.disposeAcpSession?.(id))
          const acpReset = Boolean(resetPatch) || disposed
          return {
            ok: true,
            kind: 'compacted',
            agentId: id,
            ...(acpReset ? { acpReset: true } : {}),
            note: acpReset
              ? '已提交压缩点并重置 ACP 远端会话：下一轮将开启全新远端上下文并注入摘要。旧细节用 action=retrieve。'
              : '已提交压缩点：本次压缩点即新前缀。旧细节用 action=retrieve。',
          }
        },
      },
      {
        id: 'clear',
        label: '清空上下文',
        for: 'agent',
        placement: [],
        description:
          '丢掉这一个代理的摘要，硬切压缩点。比 compact 更狠。旧细节仍可用 retrieve。',
        run: async (id) => {
          if (!sessions.require) throw new Error('session clear unavailable')
          const record = await sessions.require(id)
          if (sessions.append) {
            await sessions.append(id, { type: 'system/compact', text: '' })
          }
          const resetPatch = buildResetAcpRemoteSessionPatch(record.config)
          if (resetPatch) {
            await sessions.patchConfig(id, resetPatch)
          }
          const disposed = Boolean(await sessions.disposeAcpSession?.(id))
          const acpReset = Boolean(resetPatch) || disposed
          return {
            ok: true,
            agentId: id,
            ...(acpReset ? { acpReset: true } : {}),
            note: acpReset
              ? '已清空上下文并重置 ACP 远端会话：下一轮将开启全新远端上下文且不保留摘要。旧细节用 action=retrieve。'
              : '已清空上下文：本次压缩点不保留摘要。旧细节用 action=retrieve。',
          }
        },
      },
      {
        id: 'retrieve',
        requiredAction: 'resource:read',
        label: '检索历史',
        for: 'agent',
        placement: [],
        description:
          '按关键词从这一个代理被压缩的历史里找回片段。必填 args.query。只搜这一行 session，不是所有代理。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词' },
            limit: { type: 'number', description: '最多几条，默认 5，最大 10' },
          },
          required: ['query'],
        },
        run: async (id, _record, args) => {
          if (!sessions.require) throw new Error('session retrieve unavailable')
          const query = String(args?.query ?? '')
          const limit = Math.min(10, Math.max(1, Number(args?.limit ?? 5) || 5))
          const hits = retrieveHistory((await sessions.require(id)).events, query, limit)
          if (hits.length === 0) {
            return { ok: true, hits: 0, agentId: id, results: [], note: '未找到与查询相关的内容。' }
          }
          return {
            ok: true,
            hits: hits.length,
            agentId: id,
            results: hits.map((item) => ({ kind: item.kind, ts: item.ts, excerpt: item.text.slice(0, 800) })),
          }
        },
      },
      {
        id: 'status',
        requiredAction: 'resource:read',
        label: '上下文占用',
        for: 'agent',
        placement: [],
        description:
          '看这一个代理最近一次模型调用用了多少 token。超预算再 compact。',
        run: async (id) => {
          if (!sessions.require) throw new Error('session status unavailable')
          const events = (await sessions.require(id)).events
          const usage = lastUsageBeforeCompact(events)
          const tokens = usage.inputTokens
          const budget = hostCtxBudget()
          const compacted = events.some((event) => isSessionCompactPoint(event))
          return {
            ok: true,
            agentId: id,
            events: events.length,
            usage,
            budget,
            overBudget: tokens > budget,
            compactedAlready: compacted,
            note: !usage.found
              ? '当前代理暂无 LLM 调用 usage 数据。'
              : tokens > budget
                ? `最近一次输入上下文 ${tokens} token > 预算 ${budget}，已超界，建议按需压缩。`
                : `最近一次输入上下文 ${tokens} / ${budget} token，${budget - tokens} 余量，${tokens / budget > 0.8 ? '接近上限，可考虑尽早压缩' : '暂不紧迫'}`,
          }
        },
      },
    ],
  }
}
