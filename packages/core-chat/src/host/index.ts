import {
  currentAccountId,
  currentAgentId,
  currentPromptLocale,
  currentRequestWorkspaceId,
  normalizePromptLocale,
} from '@biu/host-runtime/data-paths'
import { getAccountPort, getAgentDispatchPort, getSqlDriverPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities, getRuntimePolicy, resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import { TenantStateMap } from '@biu/host-runtime/tenant-state'
import { Service, type Context } from 'cordis'
import type { LlmConfig } from '@biu/host-llm'
import { isAgentToolMode, runWithToolPolicy, type AgentToolMode } from '@biu/host-tools'
import { parseViewRecordTemplates, type ViewRecordTemplate } from '@biu/type-file-system'
import {
  AgentTemplatesStore,
  BUILTIN_AGENT_TEMPLATE_IDS,
  DEFAULT_AGENT_TEMPLATES_VIEW_ID,
  buildBuiltinAgentTemplate,
  isBuiltinTemplateId,
  listBuiltinAgentTemplates,
  parseTemplateAcpConfigOptions,
  type AgentTemplate,
  type AgentTemplateProvider,
  type AgentTemplateRuntime,
  type AgentTemplateScopeOverride,
  type BuiltinAgentTemplateId,
  type CreateAgentTemplateInput,
  type UpdateAgentTemplateInput,
  type ViewTemplateSource,
  type ViewTemplatesBackend,
} from './agent-templates-store.ts'
import type { ChatMessage } from './chat-types.ts'
import type { ContextWindow } from '../shared/model-catalog.ts'
import {
  DEFAULT_CHAT_SYSTEM_PROMPT_EN,
  DEFAULT_CHAT_SYSTEM_PROMPT_ZH,
  applyChatConfigPatch,
  defaults,
  invalidateConfigEndpoint,
  markConfigEndpointReachable,
  mergePersisted,
  readPersistedAsync,
  readPersistedSync,
  stripAcpRemoteSessionId,
  writePersistedAsync,
  type ChatConfig,
  type ChatConfigPatch,
} from './chat-config.ts'
import {
  buildChatPublicView,
  probeChatEndpointConnection,
  resolveContextWindowFor,
  resolveEffectiveSessionConfig,
  resolveLlmForSession,
} from './chat-runtime.ts'
import { registerChatHttpRoutes } from './chat-http-routes.ts'
import { registerChatInspectorRoutes } from './inspector.ts'
import { attachPipelineHandoffWatcher } from './pipeline-handoff.ts'
import {
  attachPipelineLoopWatcher,
  reconcileRunningLoopsAsync,
} from './pipeline-loop.ts'
import { PipelineLoopStore } from './pipeline-loop-store.ts'

export type {
  ChatProvider,
  LlmModelDef,
  LlmEndpointDef,
  ReasoningEffort,
  ThinkingMode,
  ContextWindow,
  SpeedMode,
  ModelCapabilities,
} from '../shared/model-catalog.ts'
export { LLM_ENDPOINT_PRESETS, LLM_MODEL_CATALOG } from '../shared/model-catalog.ts'
export type { ChatMessage, AgentToolMode }
export {
  DEFAULT_CHAT_SYSTEM_PROMPT_EN,
  DEFAULT_CHAT_SYSTEM_PROMPT_ZH,
  assertChatSecretKeyConfigured,
  cloudSafePersistedConfig,
  decryptChatSecret,
  encryptChatSecret,
  persistedChatConfig,
  readPersistedFromSqlAsync,
  redactCloudSessionSecrets,
  writePersistedToSqlAsync,
  type ChatConfig,
  type ChatConfigPatch,
} from './chat-config.ts'
export { computeTurnStats, openSessionHttpPayload, type TurnStat } from './chat-runtime.ts'
export {
  AgentTemplatesStore,
  BUILTIN_AGENT_TEMPLATE_IDS,
  DEFAULT_AGENT_TEMPLATES_VIEW_ID,
  buildBuiltinAgentTemplate,
  isBuiltinTemplateId,
  listBuiltinAgentTemplates,
  parseTemplateAcpConfigOptions,
  type AgentTemplate,
  type AgentTemplateProvider,
  type AgentTemplateRuntime,
  type AgentTemplateScopeOverride,
  type BuiltinAgentTemplateId,
  type CreateAgentTemplateInput,
  type UpdateAgentTemplateInput,
  type ViewTemplateSource,
  type ViewTemplatesBackend,
} from './agent-templates-store.ts'
export {
  HANDOFF_GIT_MAX_CHARS,
  HANDOFF_PREVIEW_REPLY_MAX_CHARS,
  HANDOFF_REPLY_MAX_CHARS,
  PipelineBlockedError,
  PipelineCycleError,
  attachPipelineHandoffWatcher,
  buildHandoffPacket,
  buildPipelineDagSummary,
  collectWorktreeGitSummary,
  extractLastAssistantReply,
  triggerAgentHandoff,
  validateAgentDependsOnCycle,
  type HandoffPacketInput,
  type HandoffUpstreamReply,
  type PipelineDagNodeSummary,
  type PipelineDagSummary,
  type PipelineHandoffWatcherOptions,
  type TriggerHandoffOptions,
  type TriggerHandoffResult,
} from './pipeline-handoff.ts'

export {
  PipelineLoopStore,
  normalizePipelineLoopRun,
  pipelineLoopStorageKey,
  toPipelineLoopBrief,
  type PipelineLoopScopeOverride,
} from './pipeline-loop-store.ts'
export {
  LOOP_CONVERGED_RE,
  LOOP_CUMULATIVE_LEDGER_MAX_CHARS,
  LOOP_LEDGER_ITER_MAX_CHARS,
  LOOP_SEED_PROMPT_MAX_CHARS,
  PipelineLoopError,
  attachPipelineLoopWatcher,
  buildCumulativeLedger,
  buildLoopRoundSeedPacket,
  buildPipelineLoopDagInfo,
  collectWorktreeGitFingerprint,
  continuePipelineLoop,
  enablePipelineLoop,
  evaluateIterationCompletion,
  extractIterationLedger,
  hasConvergedSignal,
  patchPipelineLoop,
  reconcileRunningLoopsAsync,
  stopPipelineLoop,
  withLoopLock,
  type EnablePipelineLoopInput,
  type PatchPipelineLoopInput,
  type PipelineLoopRuntimeOptions,
} from './pipeline-loop.ts'

export class ChatService extends Service {
  readonly templatesStore = new AgentTemplatesStore()
  readonly pipelineLoopStore = new PipelineLoopStore()
  private activeAccountId = ''
  private configs: TenantStateMap<ChatConfig>
  private loadingConfigs = new Map<string, Promise<ChatConfig>>()

  private currentAccountKey() {
    const scoped = currentAccountId().trim()
    // 云端多租户模式下绝不回退到进程级 activeAccountId，避免脱离请求上下文时串用上一个用户的配置与密钥。
    if (getRuntimePolicy().authzMode === 'rbac') return scoped
    return scoped || this.activeAccountId
  }

  private scopeFor(accountId: string) {
    const clean = accountId.trim()
    return { accountId: clean, workspaceId: '', key: `${clean}\0` }
  }

  private get config(): ChatConfig {
    const key = this.currentAccountKey()
    return this.configs.getOrCreate(() => mergePersisted(defaults(), readPersistedSync(key)), this.scopeFor(key))
  }

  private set config(next: ChatConfig) {
    this.configs.set(next, this.scopeFor(this.currentAccountKey()))
  }

  constructor(ctx: Context) {
    super(ctx, 'chat')
    this.configs = new TenantStateMap(ctx, { granularity: 'account' })
    this.templatesStore.setWorkspaceResolver(() => resolveScopedWorkspaceId(ctx))
    this.pipelineLoopStore.setWorkspaceResolver(() => resolveScopedWorkspaceId(ctx))
    const initialDriver = getSqlDriverPort(ctx)
    if (initialDriver) {
      this.templatesStore.attachSqlDriver(initialDriver)
      void this.templatesStore.hydrateAsync().catch(() => undefined)
      this.pipelineLoopStore.attachSqlDriver(initialDriver)
      void this.pipelineLoopStore
        .hydrateAsync()
        .then(() => reconcileRunningLoopsAsync(this.ctx, this.pipelineLoopStore))
        .catch(() => undefined)
    }
    ctx.inject(['sqlDriver'], (inner) => {
      const driver = getSqlDriverPort(inner)
      if (!driver) return
      this.templatesStore.attachSqlDriver(driver)
      void this.templatesStore.hydrateAsync().catch(() => undefined)
      this.pipelineLoopStore.attachSqlDriver(driver)
      void this.pipelineLoopStore
        .hydrateAsync()
        .then(() => reconcileRunningLoopsAsync(this.ctx, this.pipelineLoopStore))
        .catch(() => undefined)
      return () => {
        if (this.templatesStore.sqlDriverPort() === driver) {
          this.templatesStore.attachSqlDriver(null)
        }
        if (this.pipelineLoopStore.sqlDriverPort() === driver) {
          this.pipelineLoopStore.attachSqlDriver(null)
        }
      }
    })
    ctx.inject(['database'], (inner) => {
      type SavedViewsLike = {
        runWithWarmedPolicyAsync: <T>(accountId: string, fn: () => Promise<T> | T, explicitWorkspaceId?: string) => Promise<T>
        ensureSeedViews: (collectionPath: string, table?: { path: string; label?: string; view?: { title?: string } | null }, workspaceId?: string) => unknown[]
        clientViewsFor: (collectionPath: string, accountId?: string, workspaceId?: string) => Array<{
          id: string
          name: string
          locked?: boolean
          viewRole?: string
          recordTemplates?: ViewRecordTemplate[]
        }>
        applyPatch: (
          collectionPath: string,
          patch: { upsert?: Array<{ id: string; recordTemplates?: ViewRecordTemplate[] | null }>; remove?: string[] },
          accountId?: string,
          workspaceId?: string,
        ) => { views: Array<{ id: string; name: string; locked?: boolean; viewRole?: string; recordTemplates?: ViewRecordTemplate[] }> }
        flushAsync: () => Promise<void>
        registerPreReadHook?: (collectionPath: string, hook: (workspaceId: string) => Promise<void> | void) => () => void
      }
      const db = inner.database as typeof inner.database & {
        savedViews?: SavedViewsLike
        collection?: (path: string) => { path: string; label?: string; view?: { title?: string } | null } | undefined
        notifyViewCatalog?: (path?: string) => void
      }

      const toViewSource = (v: {
        id: string
        name?: string
        title?: string
        locked?: boolean
        viewRole?: string
        recordTemplates?: unknown
      }): ViewTemplateSource => ({
        id: String(v.id ?? '').trim(),
        name: String(v.name ?? v.title ?? v.id ?? '').trim(),
        ...(v.locked !== undefined ? { locked: Boolean(v.locked) } : {}),
        ...(typeof v.viewRole === 'string' ? { viewRole: v.viewRole } : {}),
        recordTemplates: parseViewRecordTemplates(v.recordTemplates, { rejectAgentBuiltinIds: true }),
      })

      const agentsTableRef = () =>
        db.collection?.('/agents') ?? { path: '/agents', label: '代理', view: { title: '代理' } }

      const backend: ViewTemplatesBackend = {
        listAgentViewsAsync: async (opts) => {
          if (db.savedViews) {
            const acc = opts?.accountId ?? currentAccountId()
            const ws = opts?.workspaceId
            return db.savedViews.runWithWarmedPolicyAsync(
              acc,
              async () => {
                db.savedViews!.ensureSeedViews('/agents', agentsTableRef(), ws)
                await db.savedViews!.flushAsync()
                return db.savedViews!.clientViewsFor('/agents', acc, ws).map(toViewSource)
              },
              ws,
            )
          }
          const res = (await db.list('/views', { tablePath: '/agents' }, { limit: 200 })) as {
            items?: Array<Record<string, unknown>>
          } | null
          const items = Array.isArray(res?.items) ? res.items : []
          return items
            .map((row) =>
              toViewSource({
                id: String(row.viewId ?? row.id ?? '').replace(/^agents::/, ''),
                title: typeof row.title === 'string' ? row.title : undefined,
                locked: Boolean(row.locked),
                viewRole: typeof row.viewRole === 'string' ? row.viewRole : undefined,
                recordTemplates: row.recordTemplates,
              }),
            )
            .filter((v) => Boolean(v.id))
        },
        saveAgentViewTemplatesAsync: async (viewId, templates, opts) => {
          if (db.savedViews) {
            const acc = opts?.systemMigration ? '' : (opts?.accountId ?? currentAccountId())
            const ws = opts?.workspaceId
            const saved = await db.savedViews.runWithWarmedPolicyAsync(
              acc,
              async () => {
                db.savedViews!.ensureSeedViews('/agents', agentsTableRef(), ws)
                const out = db.savedViews!.applyPatch(
                  '/agents',
                  { upsert: [{ id: viewId, recordTemplates: templates }] },
                  acc,
                  ws,
                )
                await db.savedViews!.flushAsync()
                const hit = out.views.find((v) => v.id === viewId)
                return hit ? toViewSource(hit) : { id: viewId, name: viewId, recordTemplates: templates }
              },
              ws,
            )
            db.notifyViewCatalog?.('/agents')
            this.ctx.emit('hub/change')
            return saved
          }
          const updated = (await db.update(`/views/agents::${viewId}`, {
            recordTemplates: templates,
          })) as { value?: Record<string, unknown> } | null
          const val = updated?.value ?? {}
          this.ctx.emit('hub/change')
          return toViewSource({
            id: viewId,
            title: typeof val.title === 'string' ? val.title : viewId,
            locked: Boolean(val.locked),
            viewRole: typeof val.viewRole === 'string' ? val.viewRole : undefined,
            recordTemplates: val.recordTemplates ?? templates,
          })
        },
      }

      this.templatesStore.attachViewBackend(backend)
      const offPreRead = db.savedViews?.registerPreReadHook?.('/agents', async (ws) => {
        await this.templatesStore.migrateLegacyToViewsAsync({ workspaceId: ws })
      })
      const offDbChange = inner.on('database/change', (changedPath) => {
        if (!changedPath || changedPath === '/views' || changedPath === '/agents') {
          void this.templatesStore.hydrateAsync().catch(() => undefined)
        }
      })
      void this.templatesStore.hydrateAsync().catch(() => undefined)
      return () => {
        offPreRead?.()
        offDbChange()
        if (this.templatesStore.viewBackendPort() === backend) {
          this.templatesStore.attachViewBackend(null)
        }
      }
    })
    ctx.on('workspace/deleted', (payload) => {
      void this.templatesStore.purgeWorkspaceAsync(payload.workspaceId).catch(() => undefined)
      void this.pipelineLoopStore.purgeWorkspaceAsync(payload.workspaceId).catch(() => undefined)
    })
    ctx.effect(() => () => {
      this.templatesStore.dispose()
      this.pipelineLoopStore.dispose()
    }, 'chat.templates.dispose')

    ctx.systemPrompt.register('chat.persona', () => {
      const isEn = currentPromptLocale() === 'en-US'
      const agentId = currentAgentId()
      const resolvedPrompt = this.resolveEffective(agentId || undefined).effective.systemPrompt
      if (typeof resolvedPrompt === 'string') {
        if (isEn && resolvedPrompt.trim() === DEFAULT_CHAT_SYSTEM_PROMPT_ZH) {
          return DEFAULT_CHAT_SYSTEM_PROMPT_EN
        }
        return resolvedPrompt
      }
      if (isEn && this.config.systemPrompt.trim() === DEFAULT_CHAT_SYSTEM_PROMPT_ZH) {
        return DEFAULT_CHAT_SYSTEM_PROMPT_EN
      }
      return this.config.systemPrompt
    })
    ctx.systemPrompt.register('chat.goal', () => {
      const agentId = currentAgentId()
      if (!agentId) return ''
      const goal = this.ctx.sessions.peek(agentId)?.config?.goal
      if (!goal || goal.status !== 'pursuing') return ''
      if (currentPromptLocale() === 'en-US') {
        return [
          'The user attached an active goal via /goal. Keep making concrete progress until it is achieved; do not stop at a plan or verbal "almost done".',
          `Objective: ${goal.objective}`,
          `goal_id=${goal.id}`,
          'When finished, you must call goal_complete({ goal_id, summary }) with concrete evidence (tests, files, verification results).',
          'Call goal_blocked({ goal_id, reason, evidence }) only if you are genuinely blocked.',
          'This is independent of minimal / standard / file tool modes: Goal is a task contract on the agent, while available tools are still determined by the current Agent mode.',
        ].join('\n')
      }
      return [
        '用户用 /goal 挂上了当前目标。持续推进直到完成，不要停在计划或口头「差不多了」。',
        `目标：${goal.objective}`,
        `goal_id=${goal.id}`,
        '完成后必须调用 goal_complete({ goal_id, summary })，summary 写具体证据（测试、文件、验收）。',
        '只有真正卡住才调用 goal_blocked({ goal_id, reason, evidence })。',
        '这与极简 / 标准 / 数据工具模式无关：Goal 是代理上的目标合同，工具集仍由当前 Agent 模式决定。',
      ].join('\n')
    })
    this.syncLlm()
    this.syncToolsMode()
  }

  private sqlDriver() {
    return getSqlDriverPort(this.ctx) ?? null
  }

  async activateAccount(accountId = currentAccountId()): Promise<void> {
    const next = accountId.trim()
    const scope = this.scopeFor(next)
    const sql = this.sqlDriver()
    const alwaysRefreshFromSql = getRuntimeCapabilities().isCloudMode && Boolean(sql)
    if (alwaysRefreshFromSql || !this.configs.get(scope)) {
      let pending = this.loadingConfigs.get(scope.key)
      if (!pending) {
        pending = (async () => {
          const saved = await readPersistedAsync(next, sql)
          if (!alwaysRefreshFromSql) {
            const existing = this.configs.get(scope)
            if (existing) return existing
          }
          const merged = mergePersisted(defaults(), saved)
          this.configs.set(merged, scope)
          return merged
        })().finally(() => {
          this.loadingConfigs.delete(scope.key)
        })
        this.loadingConfigs.set(scope.key, pending)
      }
      await pending
    }
    if (getRuntimePolicy().authzMode === 'rbac') {
      return
    }
    if (next === this.activeAccountId) return
    this.activeAccountId = next
    this.syncLlm()
    this.syncToolsMode()
  }

  publicView() {
    return buildChatPublicView(this.ctx, this.config, this.templatesStore)
  }

  /** 全局默认 + 模板引用 + 会话覆盖（不含 apiKey）。 */
  resolveEffective(agentId?: string | null) {
    return resolveEffectiveSessionConfig(this.ctx, this.config, agentId, this.templatesStore)
  }

  /** 异步预热账号配置与模板缓存后再解析会话有效配置。 */
  async resolveEffectiveAsync(agentId?: string | null) {
    await this.activateAccount()
    await this.templatesStore.hydrateAsync().catch(() => undefined)
    return resolveEffectiveSessionConfig(this.ctx, this.config, agentId, this.templatesStore)
  }

  /** 读取当前账号的新建代理默认执行引擎与 ACP CLI 配置（不含 remoteSessionId / 任何密钥）。 */
  getDefaultAcpRuntime(): { runtime: 'native' | 'acp'; acp?: ReturnType<typeof stripAcpRemoteSessionId> } {
    const runtime = this.config.defaultRuntime === 'acp' ? 'acp' : 'native'
    const acp = stripAcpRemoteSessionId(this.config.defaultAcp)
    return acp ? { runtime, acp } : { runtime }
  }

  /** 这条会话当前模型实际用的上下文窗口。 */
  contextWindowFor(agentId?: string | null): ContextWindow {
    return resolveContextWindowFor(this.ctx, this.config, agentId)
  }

  /** 根据有效入口取对应 apiKey + baseUrl。 */
  resolveLlm(agentId?: string | null): LlmConfig {
    return resolveLlmForSession(this.ctx, this.config, agentId)
  }

  /** 探测指定入口连通性；可临时覆盖草稿 Key / URL / model（不落盘）。 */
  async testConnection(opts?: {
    endpointId?: string
    apiKey?: string
    baseUrl?: string
    model?: string
  }) {
    return probeChatEndpointConnection(this.config, opts)
  }

  /**
   * 探测失败：拉黑入口（绿点变灰、模型下拉不可选）。
   * 保留已存 Key 便于改 URL 后重试；若当前默认就是该入口，切到其它已配置入口。
   */
  async invalidateEndpoint(endpointId: string, opts?: { persist?: boolean }) {
    if (!invalidateConfigEndpoint(this.config, endpointId)) return this.publicView()
    this.syncLlm()
    if (opts?.persist !== false) {
      try {
        await writePersistedAsync(this.config, this.currentAccountKey(), this.sqlDriver())
      } catch (error) {
        console.warn('[chat] failed to persist config', error)
      }
    }
    return this.publicView()
  }

  /** 探测成功：解除拉黑（Key 仍由调用方决定是否写入）。 */
  async markEndpointReachable(endpointId: string, opts?: { persist?: boolean; apiKey?: string; baseUrl?: string }) {
    if (!markConfigEndpointReachable(this.config, endpointId, opts)) return this.publicView()
    this.syncLlm()
    if (opts?.persist !== false) {
      try {
        await writePersistedAsync(this.config, this.currentAccountKey(), this.sqlDriver())
      } catch (error) {
        console.warn('[chat] failed to persist config', error)
      }
    }
    return this.publicView()
  }

  /**
   * 更新配置。endpointId/provider/model/systemPrompt/agentMode/extraTools 直接覆盖；
   * setApiKey / setBaseUrl 按入口写入；空串表示保留原值，仅非空时更新。
   * addEndpoint / addModel / removeCustom* 管理自定义入口与模型。
   */
  async patch(next: ChatConfigPatch, opts?: { persist?: boolean }) {
    const resolvedPatch: ChatConfigPatch = { ...next }
    if (typeof resolvedPatch.templateId === 'string' && resolvedPatch.templateId.trim()) {
      const tid = resolvedPatch.templateId.trim()
      const tpl = await this.templatesStore.getAsync(tid)
      if (tpl && !isAgentToolMode(resolvedPatch.agentMode)) {
        resolvedPatch.agentMode = tpl.baseMode
      }
    }
    applyChatConfigPatch(this.config, resolvedPatch)
    this.syncLlm()
    this.syncToolsMode()
    if (opts?.persist !== false) {
      try {
        await writePersistedAsync(this.config, this.currentAccountKey(), this.sqlDriver())
      } catch (error) {
        console.warn('[chat] failed to persist config', error)
      }
    }
    return this.publicView()
  }

  async complete(messages: ChatMessage[], agentId?: string, opts?: { locale?: string | null }) {
    const last = messages.filter((item) => item.role === 'user').at(-1)?.content?.trim() ?? ''
    const resolvedLocale = normalizePromptLocale(opts?.locale) ?? currentPromptLocale()
    const dispatch = getAgentDispatchPort(this.ctx)
    if (dispatch?.isDistributed === true) {
      const targetAgentId =
        agentId?.trim() || (await this.ctx.sessions.create(undefined, resolvedLocale ? { locale: resolvedLocale } : {})).id
      const accountId = currentAccountId().trim() || undefined
      const accountStore = getAccountPort(this.ctx)?.store
      const workspaceId =
        currentRequestWorkspaceId().trim() ||
        (await accountStore?.activeWorkspaceIdAsync?.())?.trim() ||
        undefined
      const turn = await dispatch.dispatchSessionTurn({
        agentId: targetAgentId,
        prompt: last,
        ...(workspaceId ? { workspaceId } : {}),
        ...(accountId ? { accountId } : {}),
        ...(resolvedLocale ? { locale: resolvedLocale } : {}),
      })
      ;(this.ctx.sessions as { invalidateCache?: (id: string) => void }).invalidateCache?.(
        turn.agentId || targetAgentId,
      )
      return turn
    }
    await this.activateAccount()
    this.syncLlm()
    this.syncToolsMode()
    const agent = await this.ctx.agents.create(agentId)
    const effective = (await this.resolveEffectiveAsync(agent.agentId)).effective
    const result = await runWithToolPolicy(
      {
        mode: effective.agentMode,
        extras: effective.extraTools,
        ...(effective.tools?.length ? { allowTools: effective.tools } : {}),
      },
      () => agent.send(last, resolvedLocale ? { locale: resolvedLocale } : undefined),
    )
    return { text: result.text, agentId: agent.agentId, steps: result.steps }
  }

  /** Sync in-memory LLM config into local AgentsService without mutating modelPrefs or tools state. */
  syncRuntimeLlm(): void {
    this.syncLlm()
  }

  private syncLlm() {
    // 云端多租户下不写入全局 AgentsService.llm 单例，每次回合通过 chat.resolveLlm() 按当前请求账号动态解析。
    if (getRuntimePolicy().authzMode === 'rbac') return
    const llm = this.resolveLlm()
    this.ctx.agents.configure(llm)
  }

  private syncToolsMode() {
    // 云端多租户下不修改共享 ToolsService 状态，避免并发用户互相覆写并触发全局 hub/change 广播风暴；
    // 每次视图渲染与回合执行通过 runWithToolPolicy 按当前请求账号/会话动态解析。
    if (getRuntimePolicy().authzMode === 'rbac') return
    this.ctx.tools.setMode(this.config.agentMode)
    this.ctx.tools.setPinnedExtras(this.config.extraTools)
  }
}

export const name = 'chat'
export const inject = ['hub', 'agents', 'sessions', 'systemPrompt', 'tools', 'llm']

declare module 'cordis' {
  interface Context {
    chat: ChatService
  }
}

export function apply(ctx: Context) {
  const chat = new ChatService(ctx)
  ctx.effect(() => {
    const watcher = attachPipelineHandoffWatcher(ctx)
    return () => {
      watcher.dispose()
    }
  }, 'chat.pipeline-handoff')
  ctx.effect(() => {
    const loopWatcher = attachPipelineLoopWatcher(ctx, chat.pipelineLoopStore)
    return () => {
      loopWatcher.dispose()
    }
  }, 'chat.pipeline-loop')
  ctx.inject(['http'], (httpCtx) => {
    const { visibleSession } = registerChatHttpRoutes(httpCtx, chat)
    registerChatInspectorRoutes(httpCtx, visibleSession)
  })
}
