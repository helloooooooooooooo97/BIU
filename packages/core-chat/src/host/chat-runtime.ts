import { createHash } from 'node:crypto'
import type { Context } from 'cordis'
import { probeLlmConnection, type LlmConfig } from '@biu/host-llm'
import { getRuntimeCapabilities, getRuntimePolicy } from '@biu/host-runtime/runtime'
import { enrichSessionProject, resolveAcpContextWindowTokens } from '@biu/host-sessions'
import { sliceTailTurns } from '@biu/host-sessions/window'
import { runWithToolPolicy } from '@biu/host-tools'
import type { HostAgentStateSnapshot, SessionConfig, SessionEvent } from '@biu/types/session'
import {
  CHAT_PROVIDERS,
  applyModeToLlm,
  defaultModelFor,
  describeProvider,
  findEndpointPreset,
  hasKnob,
  inferModelCapabilities,
  normalizeBaseUrl,
  type ChatProvider,
  type ContextWindow,
  type ModelModeValues,
} from '../shared/model-catalog.ts'
import {
  allEndpoints,
  allModels,
  effectiveBaseUrl,
  endpointConfigured,
  hint,
  isLocalEndpoint,
  prefKey,
  resolveEndpoint,
  type ChatConfig,
} from './chat-config.ts'
import {
  buildBuiltinAgentTemplate,
  isBuiltinTemplateId,
  type AgentTemplate,
  type AgentTemplatesStore,
} from './agent-templates-store.ts'

export interface TurnStat {
  turn: number
  stepCount: number
  startTs?: number
  endTs?: number
  durationMs?: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  totalTokens: number
}

/**
 * 按 turn 计算会话运行统计（纯函数）：
 * - stepCount：该 turn 内 step/start 数
 * - startTs/endTs/durationMs：turn/start → turn/end 的起止与耗时
 * - 额度消耗：该 turn 内所有 assistant/message 事件 usage 的 input/output/cacheRead 汇总
 * targetTurn 传入时只计算/返回该 turn 的单条统计；否则返回 { turn → stat } 映射。
 */
export function computeTurnStats(events: SessionEvent[], targetTurn?: number): Record<string, TurnStat> | TurnStat {
  const stats: Record<string, TurnStat> = {}
  let turn: number | null = null
  let stepCount = 0
  let startTs: number | null = null
  let endTs: number | null = null
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let totalTokens = 0
  const flush = (t: number) => {
    if (!turn || turn !== t) return
    if (targetTurn != null && turn !== targetTurn) return
    stats[String(turn)] = {
      turn,
      stepCount,
      ...(startTs != null ? { startTs } : {}),
      ...(endTs != null ? { endTs } : {}),
      ...(startTs != null && endTs != null ? { durationMs: endTs - startTs } : {}),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      totalTokens,
    }
  }
  for (const event of events) {
    if (event.type === 'turn/start') {
      if (turn != null) flush(turn)
      turn = event.turn
      stepCount = 0
      startTs = event.ts
      endTs = null
      inputTokens = 0
      outputTokens = 0
      cacheReadTokens = 0
      totalTokens = 0
    } else if (event.type === 'turn/end' && turn === event.turn) {
      endTs = event.ts
    } else if (event.type === 'step/start' && turn === event.turn) {
      stepCount += 1
    } else if (event.type === 'assistant/message' && event.usage && turn != null) {
      inputTokens += event.usage.inputTokens || 0
      outputTokens += event.usage.outputTokens || 0
      cacheReadTokens += event.usage.cacheReadTokens || 0
      totalTokens += event.usage.totalTokens || (event.usage.inputTokens || 0) + (event.usage.outputTokens || 0)
    }
  }
  if (turn != null) flush(turn)
  if (targetTurn != null) return stats[String(targetTurn)]
  return stats
}

export function databaseOf(ctx: Context) {
  return ctx.get('database') as
    | {
        tags: {
          isDeleted: (collection: string, id: string) => boolean
          isDeletedAsync?: (collection: string, id: string) => Promise<boolean>
          deletedIds: (collection: string) => Set<string>
          deletedIdsAsync?: (collection: string) => Promise<Set<string>>
          recordMetasBatchAsync?: (
            collection: string,
            ids: ReadonlyArray<string>,
          ) => Promise<
            Map<
              string,
              {
                createdBy?: {
                  kind?: string
                  agentId?: string
                  name?: string
                  mascot?: { shape: string; color: string; eye?: number }
                } | null
              }
            >
          >
        }
        remove: (path: string, query: { ids: string[] }) => Promise<unknown>
      }
    | undefined
}

export function liveSessionItems<T extends { id: string }>(ctx: Context, items: T[]) {
  const hidden = databaseOf(ctx)?.tags.deletedIds('/agents')
  if (!hidden?.size) return items
  return items.filter((item) => !hidden.has(item.id))
}

/**
 * Native async filter removing soft-deleted `/agents` sessions.
 * Uses `TagStore.deletedIdsAsync('/agents')` (workspace-scoped on PostgreSQL 16;
 * shard-overrides-base on desktop sharded SQLite) so list and detail routes share
 * the exact same deleted-state source of truth with zero synchronous SQLite calls in cloud.
 */
export async function liveSessionItemsAsync<T extends { id: string }>(ctx: Context, items: T[]) {
  const tags = databaseOf(ctx)?.tags
  if (!tags) return items
  const hidden =
    typeof tags.deletedIdsAsync === 'function'
      ? await tags.deletedIdsAsync('/agents')
      : tags.deletedIds('/agents')
  if (!hidden?.size) return items
  return items.filter((item) => !hidden.has(item.id))
}

/** Native async soft-delete check for a single `/agents` session (falls back to sync only for legacy test mocks). */
export async function isSessionDeletedAsync(ctx: Context, id: string): Promise<boolean> {
  const tags = databaseOf(ctx)?.tags
  if (!tags) return false
  if (typeof tags.isDeletedAsync === 'function') {
    return tags.isDeletedAsync('/agents', id)
  }
  return Boolean(tags.isDeleted('/agents', id))
}

export function readAgentStateSnapshot(
  ctx: Context,
  id: string,
  hints?: {
    config?: SessionConfig
    events?: readonly SessionEvent[]
    lastTurnEndedAt?: number
    lastTurnEndReason?: string
  },
): HostAgentStateSnapshot {
  const stateSvc =
    typeof ctx.get === 'function'
      ? (ctx.get('agentState' as never) as
          | {
              getSnapshot?: (
                agentId: string,
                h?: {
                  config?: SessionConfig
                  events?: readonly SessionEvent[]
                  lastTurnEndedAt?: number
                  lastTurnEndReason?: string
                },
              ) => HostAgentStateSnapshot
            }
          | undefined)
      : undefined
  if (stateSvc?.getSnapshot) {
    return stateSvc.getSnapshot(id, hints)
  }
  const working = Boolean(ctx.agents?.isBusy?.(id))
  const cfg = hints?.config
  const engine =
    cfg?.runtime === 'acp' && cfg.acp?.command?.trim()
      ? { kind: 'acp' as const, acp: cfg.acp }
      : {
          kind: 'native' as const,
          ...(cfg?.provider ? { provider: cfg.provider } : {}),
          ...(cfg?.model ? { model: cfg.model } : {}),
        }
  return {
    agentId: id,
    revision: 1,
    state: working ? 'working' : 'idle',
    ...(working ? { step: 0 } : {}),
    engine,
    updatedAt: Date.now(),
  }
}

export const DEFAULT_AGENT_TAIL_TURNS = 20
export const TOOL_RESULT_DETAIL_MAX_BYTES = 4096

function truncateUtf8String(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8')
  if (buf.byteLength <= maxBytes) return input
  let end = maxBytes
  // Walk back past UTF-8 continuation bytes (10xxxxxx) so we never split a codepoint
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return buf.subarray(0, end).toString('utf8')
}

export function slimSessionEventsForHttp(
  events: SessionEvent[],
  opts?: { full?: boolean; maxToolResultBytes?: number },
): SessionEvent[] {
  if (opts?.full) return events
  const maxBytes = opts?.maxToolResultBytes ?? TOOL_RESULT_DETAIL_MAX_BYTES
  let changed = false
  const out = events.map((event) => {
    if (event.type === 'system/prompt' && typeof event.text === 'string' && event.text.length > 0) {
      changed = true
      return {
        ...event,
        text: '',
        truncated: true,
        originalBytes: Buffer.byteLength(event.text, 'utf8'),
      } as SessionEvent
    }
    if (event.type === 'tool/result') {
      if (typeof event.detail === 'string') {
        const byteLength = Buffer.byteLength(event.detail, 'utf8')
        if (byteLength > maxBytes) {
          changed = true
          return {
            ...event,
            detail: truncateUtf8String(event.detail, maxBytes),
            truncated: true,
            originalBytes: byteLength,
          } as SessionEvent
        }
      } else if (
        event.detail &&
        typeof event.detail === 'object' &&
        (event.detail as { _truncated?: unknown })._truncated === true
      ) {
        const bytes = Number((event.detail as { bytes?: unknown }).bytes)
        changed = true
        return {
          ...event,
          detail: '',
          truncated: true,
          ...(Number.isFinite(bytes) && bytes >= 0 ? { originalBytes: bytes } : {}),
        } as SessionEvent
      }
    }
    return event
  })
  return changed ? out : events
}

export interface CachedChatConfigResponse {
  etag: string
  body: Buffer
  createdAt: number
}

const CHAT_CONFIG_CACHE_MAX_ENTRIES = 128
const CHAT_CONFIG_CLOUD_TTL_MS = 5_000

export class ChatConfigResponseCache {
  private readonly entries = new Map<string, CachedChatConfigResponse>()

  getOrBuild(accountKey: string, buildView: () => unknown): CachedChatConfigResponse {
    const key = accountKey || '__local__'
    const now = Date.now()
    const existing = this.entries.get(key)
    const isCloud = getRuntimeCapabilities().isCloudMode
    if (existing && (!isCloud || now - existing.createdAt < CHAT_CONFIG_CLOUD_TTL_MS)) {
      return existing
    }
    const json = JSON.stringify(buildView()) ?? '{}'
    const body = Buffer.from(json, 'utf8')
    const digest = createHash('sha256').update(body).digest('base64url').slice(0, 16)
    const entry: CachedChatConfigResponse = {
      etag: `W/"cfg-${digest}"`,
      body,
      createdAt: now,
    }
    this.entries.delete(key)
    if (this.entries.size >= CHAT_CONFIG_CACHE_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(key, entry)
    return entry
  }

  invalidate(accountKey?: string): void {
    if (accountKey === undefined) {
      this.entries.clear()
      return
    }
    this.entries.delete(accountKey || '__local__')
  }

  get size(): number {
    return this.entries.size
  }
}

export async function openSessionHttpPayload(
  ctx: Context,
  id: string,
  limitTurns: number,
  opts?: { full?: boolean },
) {
  const record = await ctx.sessions.get(id)
  const sessions = ctx.sessions as typeof ctx.sessions & {
    inWorkspaceAsync?: (agentId: string) => Promise<boolean>
  }
  const inWs = record
    ? typeof sessions.inWorkspaceAsync === 'function'
      ? await sessions.inWorkspaceAsync(id)
      : sessions.inWorkspace(id)
    : false
  if (!record || !inWs) return { status: 404 as const, body: { error: 'unknown session' } }
  if (await isSessionDeletedAsync(ctx, record.id)) {
    return { status: 404 as const, body: { error: 'unknown session' } }
  }
  const window = sliceTailTurns(record.events, limitTurns)
  const events = slimSessionEventsForHttp(window.events, opts)
  const agentState = readAgentStateSnapshot(ctx, record.id, {
    config: record.config,
    events: record.events,
  })
  const project =
    record.project && getRuntimePolicy().allowHostPathBinding
      ? await enrichSessionProject(record.project, { mode: 'deep', nonBlocking: true })
      : record.project
  const payload: Record<string, unknown> = {
    id: record.id,
    version: record.version,
    agentState,
    events,
    hasMore: window.hasMore,
    totalTurns: window.totalTurns,
    totalEvents: window.totalEvents,
    oldestSeq: window.oldestSeq,
    newestSeq: window.newestSeq,
    ...(project ? { project } : {}),
    ...(record.mascot ? { mascot: record.mascot } : {}),
    ...(record.config ? { config: record.config } : {}),
  }
  return { status: 200 as const, body: payload }
}

function lookupTemplateSync(
  templatesStore: AgentTemplatesStore | undefined,
  templateId: string | undefined,
): AgentTemplate | null {
  const id = String(templateId ?? '').trim()
  if (!id) return null
  if (templatesStore) return templatesStore.peek(id)
  return isBuiltinTemplateId(id) ? buildBuiltinAgentTemplate(id) : null
}

export function buildChatPublicView(
  ctx: Context,
  config: ChatConfig,
  templatesStore?: AgentTemplatesStore,
) {
  const endpoints = allEndpoints(config)
  const models = allModels(config)
  const current = resolveEndpoint(config, config.endpointId)
  const activeTemplateId = config.templateId || config.agentMode
  const activeTemplate = lookupTemplateSync(templatesStore, activeTemplateId)
  const activeMode = activeTemplate ? activeTemplate.baseMode : config.agentMode
  const activeAllowTools =
    activeTemplate && !activeTemplate.builtin && activeTemplate.tools.length > 0
      ? [...activeTemplate.tools]
      : undefined
  const activeExtraTools =
    config.extraTools.length > 0
      ? config.extraTools
      : activeTemplate && activeTemplate.extraTools.length > 0
        ? activeTemplate.extraTools
        : config.extraTools
  const providers: Record<string, { label: string; configured: boolean; hint: string; baseUrl: string; group: string; protocol: string }> = {}
  for (const ep of endpoints) {
    providers[ep.id] = {
      label: ep.label,
      configured: endpointConfigured(config, ep),
      hint: hint(config.apiKeys[ep.id] ?? ''),
      baseUrl: effectiveBaseUrl(config, ep),
      group: ep.group,
      protocol: ep.protocol,
    }
  }
  // 兼容旧前端：三家协议维度也暴露
  for (const p of CHAT_PROVIDERS) {
    if (!providers[p]) {
      providers[p] = {
        label: describeProvider(p),
        configured: Boolean((config.apiKeys[p] ?? '').trim()),
        hint: hint(config.apiKeys[p] ?? ''),
        baseUrl: findEndpointPreset(p)?.baseUrl ?? '',
        group: 'official',
        protocol: p === 'anthropic' ? 'anthropic' : 'openai-compat',
      }
    }
  }
  return {
    endpointId: config.endpointId,
    provider: config.provider,
    model: config.model,
    systemPrompt: config.systemPrompt,
    agentMode: activeMode,
    templateId: activeTemplateId,
    thinking: config.thinking,
    reasoningEffort: config.reasoningEffort,
    contextWindow: config.contextWindow,
    speed: config.speed,
    capabilities: inferModelCapabilities(config.model, config.provider),
    /** 当前默认入口是否已配置（兼容旧语义，供 banner 等使用）。 */
    configured: current ? endpointConfigured(config, current) : Boolean((config.apiKeys[config.provider] ?? '').trim()),
    acceptsApiKeys: getRuntimePolicy().acceptsUserApiKeys,
    secretsLocalOnly: !getRuntimePolicy().encryptSecretsAtRest,
    hint: hint(config.apiKeys[config.endpointId] ?? config.apiKeys[config.provider] ?? ''),
    baseUrl: current ? effectiveBaseUrl(config, current) : '',
    /** 各入口是否已配置 key + baseUrl。 */
    providers,
    endpoints: endpoints.map((ep) => ({
      id: ep.id,
      label: ep.label,
      group: ep.group,
      protocol: ep.protocol,
      provider: ep.provider,
      baseUrl: effectiveBaseUrl(config, ep),
      defaultBaseUrl: ep.baseUrl,
      configured: endpointConfigured(config, ep),
      hint: hint(config.apiKeys[ep.id] ?? ''),
      placeholder: ep.placeholder ?? 'sk-…',
      note: ep.note,
      builtin: ep.builtin !== false && ep.group !== 'custom',
    })),
    modelCatalog: models.map((m) => ({
      ...m,
      capabilities: inferModelCapabilities(m.model, m.provider),
      // 方便前端按入口过滤
      endpointConfigured: (() => {
        const ep = resolveEndpoint(config, m.endpointId)
        return ep ? endpointConfigured(config, ep) : false
      })(),
    })),
    tools: runWithToolPolicy(
      {
        mode: activeMode,
        extras: activeExtraTools,
        ...(activeAllowTools?.length ? { allowTools: activeAllowTools } : {}),
      },
      () => ctx.tools.names(),
    ),
    toolCatalog: [
      {
        name: 'goal',
        description: '挂上目标并一直做到完成。/goal 目标；/goal pause、resume、clear',
        origin: 'core' as const,
      },
      {
        name: 'clear',
        description: '清空当前上下文并重置远端会话（历史记录仍保留）',
        origin: 'core' as const,
      },
      {
        name: 'compact',
        description: '压缩当前上下文为交接摘要并开启新上下文',
        origin: 'core' as const,
      },
      ...ctx.tools
        .catalog()
        .filter((item) => item.name !== 'goal' && item.name !== 'clear' && item.name !== 'compact'),
    ],
    extraTools: config.extraTools,
  }
}

/** 全局默认 + 模板动态引用 + 会话覆盖（不含 apiKey）。 */
export function resolveEffectiveSessionConfig(
  ctx: Context,
  config: ChatConfig,
  agentId?: string | null,
  templatesStore?: AgentTemplatesStore,
) {
  const defaultTemplateId = config.templateId || config.agentMode || 'standard'
  const defaultTemplate = lookupTemplateSync(templatesStore, defaultTemplateId)
  const defaultTemplateMissing = Boolean(
    defaultTemplateId && !isBuiltinTemplateId(defaultTemplateId) && !defaultTemplate,
  )
  const defaultAgentMode = defaultTemplate ? defaultTemplate.baseMode : config.agentMode
  const defaultSystemPrompt =
    defaultTemplate && defaultTemplate.systemPrompt.trim().length > 0
      ? defaultTemplate.systemPrompt
      : config.systemPrompt
  const defaultExtraTools =
    config.extraTools.length > 0
      ? [...config.extraTools]
      : defaultTemplate && defaultTemplate.extraTools.length > 0
        ? [...defaultTemplate.extraTools]
        : [...config.extraTools]
  const defaultTools =
    defaultTemplate && !defaultTemplate.builtin && defaultTemplate.tools.length > 0
      ? [...defaultTemplate.tools]
      : []
  const defaultSkills = defaultTemplate && defaultTemplate.skills.length > 0 ? [...defaultTemplate.skills] : []

  const defaultsView = {
    endpointId: config.endpointId,
    provider: config.provider,
    model: config.model,
    systemPrompt: defaultSystemPrompt,
    agentMode: defaultAgentMode,
    templateId: defaultTemplateId,
    templateMissing: defaultTemplateMissing,
    extraTools: defaultExtraTools,
    tools: defaultTools,
    skills: defaultSkills,
  }
  if (!agentId) return { defaults: defaultsView, config: undefined as SessionConfig | undefined, effective: defaultsView }
  const sessionConfig = ctx.sessions.peek(agentId)?.config
  // 会话仍可覆盖 provider/model；endpoint 跟随模型所属入口或全局（引擎与模型仅快照，不随模板后续编辑覆盖）
  const provider = (sessionConfig?.provider as ChatProvider | undefined) ?? defaultsView.provider
  const model = sessionConfig?.model ?? defaultsView.model
  let endpointId = defaultsView.endpointId
  const matched = allModels(config).find((m) => m.model === model && m.provider === provider)
  if (matched) endpointId = matched.endpointId
  else if (sessionConfig?.provider && CHAT_PROVIDERS.includes(sessionConfig.provider as ChatProvider)) {
    endpointId = sessionConfig.provider as string
  }

  // 解析生效模板：session.config.templateId > session.config.agentMode（旧会话）> config.templateId > config.agentMode ?? 'standard'
  const requestedTemplateId =
    (typeof sessionConfig?.templateId === 'string' && sessionConfig.templateId.trim()) ||
    (sessionConfig?.agentMode ? sessionConfig.agentMode : '') ||
    (typeof config.templateId === 'string' && config.templateId.trim()) ||
    config.agentMode ||
    'standard'

  const tpl = lookupTemplateSync(templatesStore, requestedTemplateId)
  const templateMissing = Boolean(
    requestedTemplateId && !isBuiltinTemplateId(requestedTemplateId) && !tpl,
  )

  const agentMode = tpl
    ? tpl.baseMode
    : (sessionConfig?.agentMode ?? config.agentMode ?? 'standard')

  const systemPrompt =
    typeof sessionConfig?.systemPrompt === 'string' && sessionConfig.systemPrompt.trim().length > 0
      ? sessionConfig.systemPrompt
      : tpl && tpl.systemPrompt.trim().length > 0
        ? tpl.systemPrompt
        : config.systemPrompt

  const extraTools =
    Array.isArray(sessionConfig?.extraTools) && sessionConfig.extraTools.length > 0
      ? [...sessionConfig.extraTools]
      : tpl && tpl.extraTools.length > 0
        ? [...tpl.extraTools]
        : Array.isArray(sessionConfig?.extraTools)
          ? [...sessionConfig.extraTools]
          : [...config.extraTools]

  const tools =
    Array.isArray(sessionConfig?.tools) && sessionConfig.tools.length > 0
      ? [...sessionConfig.tools]
      : tpl && !tpl.builtin && tpl.tools.length > 0
        ? [...tpl.tools]
        : []

  const skills =
    Array.isArray(sessionConfig?.skills) && sessionConfig.skills.length > 0
      ? [...sessionConfig.skills]
      : tpl && tpl.skills.length > 0
        ? [...tpl.skills]
        : []

  const effective = {
    endpointId,
    runtime: sessionConfig?.runtime === 'acp' ? ('acp' as const) : ('native' as const),
    ...(sessionConfig?.acp ? { acp: sessionConfig.acp } : {}),
    provider,
    model,
    systemPrompt,
    agentMode,
    templateId: requestedTemplateId,
    templateMissing,
    extraTools,
    tools,
    skills,
    ...(typeof sessionConfig?.maxSteps === 'number' && sessionConfig.maxSteps > 0
      ? { maxSteps: sessionConfig.maxSteps }
      : {}),
    ...(sessionConfig?.title ? { title: sessionConfig.title } : {}),
  }
  return { defaults: defaultsView, config: sessionConfig, effective }
}

/** 这条会话当前模型实际用的上下文窗口。 */
export function resolveContextWindowFor(ctx: Context, config: ChatConfig, agentId?: string | null): ContextWindow {
  const { config: sessionConfig, effective } = resolveEffectiveSessionConfig(ctx, config, agentId)
  if (sessionConfig?.runtime === 'acp' && sessionConfig.acp?.command?.trim()) {
    const acpRuntime =
      typeof ctx.get === 'function'
        ? (ctx.get('acpRuntime' as never) as {
            getModels?: (id: string, fallbackAcp?: SessionConfig['acp']) => { currentModelId?: string } | undefined
          } | undefined)
        : undefined
    const currentModelId = agentId ? acpRuntime?.getModels?.(agentId, sessionConfig.acp)?.currentModelId : undefined
    const tokens = resolveAcpContextWindowTokens(sessionConfig.acp, { currentModelId })
    return tokens >= 1_000_000 ? '1m' : '200k'
  }
  const provider = effective.provider as ChatProvider
  const caps = inferModelCapabilities(effective.model, provider)
  const endpointId = (effective as { endpointId?: string }).endpointId ?? config.endpointId
  const prefs = config.modelPrefs[prefKey(endpointId, effective.model)]
  if (hasKnob(caps, 'context')) return prefs?.contextWindow ?? config.contextWindow
  return '200k'
}

/** 根据有效入口取对应 apiKey + baseUrl。 */
export function resolveLlmForSession(ctx: Context, config: ChatConfig, agentId?: string | null): LlmConfig {
  const { effective } = resolveEffectiveSessionConfig(ctx, config, agentId)
  const endpointId = (effective as { endpointId?: string }).endpointId ?? config.endpointId
  const endpoint = resolveEndpoint(config, endpointId) ?? resolveEndpoint(config, effective.provider)
  const provider: ChatProvider = endpoint?.provider ?? effective.provider
  const apiKey =
    (endpoint ? config.apiKeys[endpoint.id] : undefined) ??
    config.apiKeys[provider] ??
    ''
  // 本地入口允许空 Key：上游常不校验，填占位避免部分网关拒空 Authorization
  const key = apiKey.trim() || (endpoint && isLocalEndpoint(endpoint) ? 'local' : '')
  const caps = inferModelCapabilities(effective.model, provider)
  const prefs = config.modelPrefs[prefKey(endpointId, effective.model)]
  const mode: ModelModeValues = {
    thinking: prefs?.thinking ?? config.thinking,
    speed: prefs?.speed ?? config.speed,
    effort: prefs?.reasoningEffort ?? config.reasoningEffort,
    context: prefs?.contextWindow ?? config.contextWindow,
  }
  return {
    provider,
    apiKey: key,
    model: effective.model,
    ...(endpoint ? { baseUrl: effectiveBaseUrl(config, endpoint) } : {}),
    ...applyModeToLlm(caps, mode),
  }
}

/** 探测指定入口连通性；可临时覆盖草稿 Key / URL / model（不落盘）。 */
export async function probeChatEndpointConnection(
  config: ChatConfig,
  opts?: {
    endpointId?: string
    apiKey?: string
    baseUrl?: string
    model?: string
  },
) {
  const endpointId = (opts?.endpointId || config.endpointId || config.provider).trim()
  const endpoint = resolveEndpoint(config, endpointId)
  if (!endpoint) {
    return { ok: false as const, latencyMs: 0, detail: `未知入口：${endpointId}`, endpointId }
  }
  const draftKey = typeof opts?.apiKey === 'string' ? opts.apiKey.trim() : ''
  const storedKey = (config.apiKeys[endpointId] ?? '').trim()
  const apiKey = draftKey || storedKey || (isLocalEndpoint(endpoint) ? 'local' : '')
  const baseUrl =
    typeof opts?.baseUrl === 'string' && opts.baseUrl.trim()
      ? normalizeBaseUrl(opts.baseUrl)
      : effectiveBaseUrl(config, endpoint)
  const model =
    (typeof opts?.model === 'string' && opts.model.trim()) ||
    allModels(config).find((m) => m.endpointId === endpointId)?.model ||
    config.model ||
    defaultModelFor(endpoint.provider)

  const result = await probeLlmConnection({
    provider: endpoint.provider,
    apiKey,
    model,
    baseUrl,
  })
  return { ...result, endpointId, baseUrl, model }
}
