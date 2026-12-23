import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { Context } from 'cordis'
import { parseOptionalRequestLocale } from '@biu/host-http/locale'
import { CLOUD_VIRTUAL_ROOT, createCloudFolder, listCloudFolders } from '@biu/host-runtime/cloud-folders'
import {
  currentAccountId,
  currentAgentCallChain,
  currentAgentId,
  currentAgentTokenContext,
  currentPromptLocale,
  currentRequestWorkspaceId,
  normalizePromptLocale,
  runWithAgentCallChain,
  runWithPromptLocale,
  type PromptLocale,
} from '@biu/host-runtime/data-paths'
import { getAccountPort, getAgentDispatchPort, getBlobPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities, getRuntimePolicy } from '@biu/host-runtime/runtime'
import {
  applyGitWorktreeInfo,
  enrichSessionProject,
  estimateTokens,
  liftToolImages,
  listGitWorktreeTargetCandidates,
  refreshGitWorktreeStatus,
  resolveGitWorktreeInfoBatch,
  setGitWorktreeTargetBranch,
} from '@biu/host-sessions'
import {
  AgentGuardError,
  assertCanSendToAgent,
  assertCanSpawnChildAgent,
  buildAcpConfigFromPreset,
  inferAcpPreset,
  listAcpPresetsWithAvailability,
  probeAcpAgent,
} from '@biu/host-sessions/acp'
import { persistDroppedFile, persistPastedImages, readArtifactFile, withPastedImagePicks } from '@biu/host-sessions/artifacts'
import {
  DEFAULT_TRAJECTORY_TURNS,
  buildRequestMessages,
  buildTrajectoryBefore,
  buildTrajectoryWindow,
  findEvent,
} from '@biu/host-sessions/trajectory'
import { DEFAULT_TAIL_TURNS, compactSessionEvents, sliceBeforeTurns } from '@biu/host-sessions/window'
import { isAgentToolMode, runWithToolPolicy, type AgentToolMode } from '@biu/host-tools'
import { allocateRecordId, isAssignableRecordId } from '@biu/type-file-system'
import {
  formatLiveUiContext,
  isAgentStateActive,
  isSessionCompactPoint,
  normalizeHandoffMode,
  normalizeSessionAcpConfig,
  parseAcpCommandLine,
  sanitizeLiveUiContext,
  type PipelineHandoffMode,
  type SessionAcpConfig,
  type SessionConfig,
  type SessionRecord,
  type SessionRuntime,
  type SwitchEngineRequest,
} from '@biu/types/session'
import { safeParse } from '@biu/types/api-schema'
import { SESSION_CONTRACTS } from '@biu/types/api-contracts'
import type { ChatConfigPatch } from './chat-config.ts'
import {
  parseTemplateAcpConfigOptions,
  type AgentTemplate,
} from './agent-templates-store.ts'
import { IMMUTABLE_PRIVATE_CACHE_CONTROL, matchesIfNoneMatch, sendBinaryResponse } from '@biu/host-http/binary'
import {
  ChatConfigResponseCache,
  DEFAULT_AGENT_TAIL_TURNS,
  computeTurnStats,
  databaseOf,
  isSessionDeletedAsync,
  liveSessionItemsAsync,
  openSessionHttpPayload,
  readAgentStateSnapshot,
  type TurnStat,
} from './chat-runtime.ts'
import type { ChatMessage } from './chat-types.ts'
import type { ChatService } from './index.ts'
import { stripAcpRemoteSessionId } from './chat-config.ts'
import {
  PipelineBlockedError,
  PipelineCycleError,
  buildPipelineDagSummary,
  triggerAgentHandoff,
  validateAgentDependsOnCycle,
} from './pipeline-handoff.ts'
import {
  PipelineLoopError,
  continuePipelineLoop,
  enablePipelineLoop,
  patchPipelineLoop,
  stopPipelineLoop,
} from './pipeline-loop.ts'

export function createSessionAccessHelpers(ctx: Context) {
  const isInWorkspace = async (id: string): Promise<boolean> => {
    const sessions = ctx.sessions as typeof ctx.sessions & {
      inWorkspaceAsync?: (agentId: string) => Promise<boolean>
    }
    return typeof sessions.inWorkspaceAsync === 'function'
      ? sessions.inWorkspaceAsync(id)
      : sessions.inWorkspace(id)
  }

  const visibleSession = async (id: string): Promise<SessionRecord | null> => {
    const record = await ctx.sessions.get(id)
    return record && (await isInWorkspace(id)) ? record : null
  }

  const checkSessionAction = async (id: string, action: 'resource:update' | 'resource:manage-permissions') => {
    const account = getAccountPort(ctx) as
      | (ReturnType<typeof getAccountPort> & {
          authorization?: {
            currentActor?: () => { accountId: string; workspaceId: string } | null
            currentActorAsync?: () => Promise<{ accountId: string; workspaceId: string } | null>
            authorize?: (
              actor: { accountId: string; workspaceId: string },
              action: string,
              resource: { type: 'record'; workspaceId: string; collection: string; recordId: string },
            ) => { allowed: boolean }
            authorizeAsync?: (
              actor: { accountId: string; workspaceId: string },
              action: string,
              resource: { type: 'record'; workspaceId: string; collection: string; recordId: string },
            ) => Promise<{ allowed: boolean }>
          }
        })
      | undefined
    const auth = account?.authorization
    const actor =
      typeof auth?.currentActorAsync === 'function' ? await auth.currentActorAsync() : auth?.currentActor?.()
    if ((!auth?.authorizeAsync && !auth?.authorize) || !actor) return true
    const resource = {
      type: 'record' as const,
      workspaceId: actor.workspaceId,
      collection: '/agents',
      recordId: id,
    }
    if (typeof auth.authorizeAsync === 'function') {
      return (await auth.authorizeAsync(actor, action, resource)).allowed
    }
    return auth.authorize!(actor, action, resource).allowed
  }

  const canWriteSession = (id: string) => checkSessionAction(id, 'resource:update')
  const canManageSession = (id: string) => checkSessionAction(id, 'resource:manage-permissions')

  const requireWritableSession = async (id: string, route: { send: (status: number, body: unknown) => void }) => {
    const record = await visibleSession(id)
    if (!record) {
      route.send(404, { error: 'unknown session' })
      return null
    }
    if (!(await canWriteSession(id))) {
      route.send(403, { error: '需要「可编辑」或更高权限才能修改代理名称与配置' })
      return null
    }
    return record
  }

  const requireManageableSession = async (id: string, route: { send: (status: number, body: unknown) => void }) => {
    const record = await visibleSession(id)
    if (!record) {
      route.send(404, { error: 'unknown session' })
      return null
    }
    if (!(await canManageSession(id))) {
      route.send(403, { error: '只有代理创建者本人可直接对话或操作此代理；可点击 Fork 复制为自己的代理' })
      return null
    }
    return record
  }

  return { visibleSession, requireWritableSession, requireManageableSession }
}

function registerConfigRoutes(ctx: Context, chat: ChatService, configCache: ChatConfigResponseCache) {
  ctx.http.route('GET', '/api/chat/config', async (route) => {
    await chat.activateAccount()
    const accountKey = currentAccountId().trim()
    const cached = configCache.getOrBuild(accountKey, () => chat.publicView())
    if (matchesIfNoneMatch(route.req?.headers?.['if-none-match'], cached.etag)) {
      route.res.writeHead(304, {
        etag: cached.etag,
        'cache-control': 'private, no-cache',
      })
      route.res.end()
      return
    }
    route.res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(cached.body.byteLength),
      etag: cached.etag,
      'cache-control': 'private, no-cache',
    })
    route.res.end(cached.body)
  })
  ctx.http.route('POST', '/api/chat/config', async (route) => {
    await chat.activateAccount()
    let raw: unknown
    try {
      raw = await route.json()
    } catch {
      route.send(400, { error: 'invalid JSON body' })
      return
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      route.send(400, { error: 'expected JSON object' })
      return
    }
    const payload = raw as ChatConfigPatch
    const includesSecret =
      typeof payload.apiKey === 'string' ||
      Boolean(payload.setApiKey && Object.values(payload.setApiKey).some((value) => typeof value === 'string' && value.length > 0))
    if (getRuntimeCapabilities().isCloudMode && includesSecret && !currentAccountId()) {
      route.send(401, { error: '请先登录后再配置云端 AI API Token' })
      return
    }
    const updated = await chat.patch(payload ?? {})
    configCache.invalidate(currentAccountId().trim())
    route.send(200, updated)
  })
  ctx.http.route('POST', '/api/chat/config/test', async (route) => {
    await chat.activateAccount()
    const payload = ((await route.json().catch(() => null)) ?? {}) as {
      endpointId?: string
      apiKey?: string
      baseUrl?: string
      model?: string
    }
    try {
      if (getRuntimeCapabilities().isCloudMode && typeof payload.apiKey === 'string' && payload.apiKey.trim() && !currentAccountId()) {
        route.send(401, { ok: false, detail: '请先登录后再测试云端 AI API Token' })
        return
      }
      const result = await chat.testConnection(payload)
      if (result.ok) {
        const config = await chat.markEndpointReachable(result.endpointId, {
          ...(typeof payload.apiKey === 'string' && payload.apiKey.trim()
            ? { apiKey: payload.apiKey.trim() }
            : {}),
          ...(typeof payload.baseUrl === 'string' && payload.baseUrl.trim()
            ? { baseUrl: payload.baseUrl.trim() }
            : {}),
        })
        configCache.invalidate(currentAccountId().trim())
        route.send(200, { ...result, config })
        return
      }
      const config = await chat.invalidateEndpoint(result.endpointId)
      configCache.invalidate(currentAccountId().trim())
      route.send(400, { ...result, config })
    } catch (error) {
      route.send(500, { ok: false, detail: String(error) })
    }
  })
  ctx.http.route('GET', '/api/chat/acp/presets', async (route) => {
    const supported = Boolean(getRuntimeCapabilities().allowLocalDiskState)
    try {
      route.send(200, {
        supported,
        presets: supported ? await listAcpPresetsWithAvailability() : [],
      })
    } catch {
      route.send(200, {
        supported,
        presets: [],
      })
    }
  })
  ctx.http.route('POST', '/api/chat/acp/models', async (route) => {
    if (!getRuntimeCapabilities().allowLocalDiskState) {
      route.send(403, { ok: false, models: null, detail: '当前处于云端多租户模式，不允许探测本地 ACP CLI 模型' })
      return
    }
    const payload = ((await route.json().catch(() => null)) ?? {}) as {
      preset?: string
      command?: string
      args?: string[]
      commandLine?: string
      model?: string
      cwd?: string
      env?: Record<string, string>
    }
    let command = typeof payload.command === 'string' ? payload.command.trim() : ''
    let args = Array.isArray(payload.args) ? payload.args.map((item) => String(item)) : []
    if (!command && typeof payload.commandLine === 'string') {
      const parsed = parseAcpCommandLine(payload.commandLine)
      if (parsed) {
        command = parsed.command
        args = parsed.args
      }
    }
    if (!command) {
      route.send(400, { ok: false, models: null, detail: '请提供 ACP 命令（例如 agy acp）' })
      return
    }
    const acpRuntime =
      typeof ctx.get === 'function'
        ? (ctx.get('acpRuntime' as never) as {
            probeModels?: (acp: SessionAcpConfig, cwd?: string) => Promise<{ availableModels?: unknown[]; configOptions?: unknown[] } | null>
          } | undefined)
        : undefined
    const loop =
      typeof ctx.get === 'function'
        ? (ctx.get('agentLoop' as never) as {
            probeAcpModels?: (acp: SessionAcpConfig, cwd?: string) => Promise<{ availableModels?: unknown[]; configOptions?: unknown[] } | null>
          } | undefined)
        : undefined
    const probeAcpModels = acpRuntime?.probeModels?.bind(acpRuntime) ?? loop?.probeAcpModels?.bind(loop)
    if (!probeAcpModels) {
      route.send(200, { ok: false, models: null, detail: 'ACP 探测服务暂不可用' })
      return
    }
    const preset = typeof payload.preset === 'string' && payload.preset.trim()
      ? payload.preset.trim()
      : inferAcpPreset(command, args)
    const acp = stripAcpRemoteSessionId({
      ...(preset ? { preset } : {}),
      command,
      ...(args.length ? { args } : {}),
      ...(typeof payload.model === 'string' && payload.model.trim() ? { model: payload.model.trim() } : {}),
      ...(payload.env && typeof payload.env === 'object' ? { env: payload.env } : {}),
    })
    if (!acp) {
      route.send(400, { ok: false, models: null, detail: '无效的 ACP 配置' })
      return
    }
    const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : undefined
    const models = await probeAcpModels(acp, cwd)
    route.send(200, {
      ok: Boolean(models?.availableModels?.length || models?.configOptions?.length),
      models: models ?? null,
    })
  })
  ctx.http.route('POST', '/api/chat/acp/test', async (route) => {
    if (!getRuntimeCapabilities().allowLocalDiskState) {
      route.send(403, { ok: false, detail: '当前处于云端多租户模式，不允许测试或拉起本地 ACP CLI 进程' })
      return
    }
    const payload = ((await route.json().catch(() => null)) ?? {}) as {
      command?: string
      args?: string[]
      commandLine?: string
      cwd?: string
      env?: Record<string, string>
    }
    let command = typeof payload.command === 'string' ? payload.command.trim() : ''
    let args = Array.isArray(payload.args) ? payload.args.map((item) => String(item)) : []
    if (!command && typeof payload.commandLine === 'string') {
      const parsed = parseAcpCommandLine(payload.commandLine)
      if (parsed) {
        command = parsed.command
        args = parsed.args
      }
    }
    if (!command) {
      route.send(400, { ok: false, detail: '请提供 ACP 命令（例如 gemini --acp）' })
      return
    }
    const result = await probeAcpAgent({
      command,
      args,
      cwd: typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : undefined,
      env: payload.env && typeof payload.env === 'object' ? payload.env : undefined,
    })
    route.send(result.ok ? 200 : 400, result)
  })
}

function registerWorkspaceFolderRoutes(ctx: Context) {
  const requireCloudFolderTenant = async (route: { send: (status: number, body: unknown) => void }) => {
    const accountId = currentAccountId().trim()
    const workspaceId = currentRequestWorkspaceId().trim()
    if (!accountId) {
      route.send(401, { error: '需要登录才能访问个人云端文件夹' })
      return null
    }
    if (!workspaceId) {
      route.send(400, { error: '需要选择工作空间' })
      return null
    }
    if (getRuntimeCapabilities().isMultiTenant) {
      const store = getAccountPort(ctx)?.store
      const isMember = Boolean(await store?.isMemberAsync?.(accountId, workspaceId))
      if (!isMember) {
        route.send(403, { error: '无权访问当前空间的个人文件夹' })
        return null
      }
    }
    return { accountId, workspaceId }
  }
  ctx.http.route('GET', '/api/workspace/folders', async (route) => {
    const tenant = await requireCloudFolderTenant(route)
    if (!tenant) return
    try {
      const parentPath = String(route.query.get('path') ?? '').trim() || CLOUD_VIRTUAL_ROOT
      const listing = await listCloudFolders(tenant.workspaceId, tenant.accountId, parentPath)
      route.send(200, {
        ...listing,
        mode: getRuntimePolicy().allowHostPathBinding ? 'host' : 'cloud',
      })
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })
  ctx.http.route('POST', '/api/workspace/folders', async (route) => {
    const tenant = await requireCloudFolderTenant(route)
    if (!tenant) return
    try {
      const payload = ((await route.json().catch(() => null)) ?? {}) as { parentPath?: unknown; name?: unknown }
      const parentPath = String(payload.parentPath ?? '').trim() || CLOUD_VIRTUAL_ROOT
      const name = String(payload.name ?? '')
      const folder = await createCloudFolder(tenant.workspaceId, tenant.accountId, parentPath, name)
      route.send(201, { ok: true, folder })
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })
}

function resolveRoutePromptLocale(
  headers: Record<string, string | string[] | undefined> | undefined,
  explicit?: string | null,
): PromptLocale | null {
  return normalizePromptLocale(explicit) ?? parseOptionalRequestLocale(headers) ?? currentPromptLocale() ?? null
}

function buildTemplateAcpConfig(tpl: AgentTemplate): SessionAcpConfig | undefined {
  const parsed = tpl.acpCommand ? parseAcpCommandLine(tpl.acpCommand) : null
  const configOptions = parseTemplateAcpConfigOptions(tpl.acpConfigOptions)
  if (!parsed) {
    if (!tpl.acpModel && !configOptions) return undefined
    const fallback = buildAcpConfigFromPreset('gemini')
    if (!fallback) return undefined
    return stripAcpRemoteSessionId({
      ...fallback,
      ...(tpl.acpModel ? { model: tpl.acpModel } : {}),
      ...(configOptions ? { configOptions } : {}),
    })
  }
  const preset = inferAcpPreset(parsed.command, parsed.args)
  return stripAcpRemoteSessionId({
    ...(preset ? { preset } : {}),
    command: parsed.command,
    ...(parsed.args.length ? { args: parsed.args } : {}),
    ...(tpl.acpModel ? { model: tpl.acpModel } : {}),
    ...(configOptions ? { configOptions } : {}),
  })
}

export function registerChatHttpRoutes(ctx: Context, chat: ChatService) {
  const { visibleSession, requireWritableSession, requireManageableSession } = createSessionAccessHelpers(ctx)
  const configCache = new ChatConfigResponseCache()
  const worktreeRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const scheduleWorktreeStatusBroadcast = (workspaceId: string) => {
    const key = workspaceId.trim()
    if (worktreeRefreshTimers.has(key)) return
    const timer = setTimeout(() => {
      worktreeRefreshTimers.delete(key)
      try {
        if (typeof ctx.http?.broadcast === 'function') {
          ctx.http.broadcast('database', { scope: 'records', path: '/agents' }, key || undefined)
        }
      } catch {
        /* ignore broadcast errors on teardown */
      }
    }, 300)
    timer.unref?.()
    worktreeRefreshTimers.set(key, timer)
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const timer of worktreeRefreshTimers.values()) clearTimeout(timer)
      worktreeRefreshTimers.clear()
    })
  }
  if (typeof ctx.on === 'function') {
    ctx.on('hub/change', () => {
      configCache.invalidate()
    })
    ctx.on('database/change' as never, ((changedPath?: string) => {
      if (!changedPath || changedPath === '/views' || changedPath === '/agents') {
        configCache.invalidate()
      }
    }) as never)
  }

  registerConfigRoutes(ctx, chat, configCache)

  ctx.http.route('POST', '/api/agents', async (route) => {
    const payload = ((await route.json().catch(() => null)) ?? {}) as {
      title?: string
      id?: string
      projectPath?: string
      createProject?: boolean
      runtime?: SessionRuntime
      acp?: Record<string, unknown> | null
      provider?: SessionConfig['provider']
      model?: string
      templateId?: string
      templateViewId?: string
      agentMode?: string
      systemPrompt?: string
      extraTools?: string[]
      skills?: string[]
      tools?: string[]
      dependsOn?: string[]
      pipelineTitle?: string
      pipelinePrompt?: string
      handoffMode?: PipelineHandoffMode
    }
    const requestedId = typeof payload.id === 'string' ? payload.id.trim() : ''
    const agentId = isAssignableRecordId(requestedId) ? requestedId : allocateRecordId()
    const rawProjectPath = typeof payload.projectPath === 'string' ? payload.projectPath.trim() : ''
    const requestLocale = resolveRoutePromptLocale(route.req?.headers)
    let seededConfig: SessionConfig | undefined
    const ensureConfig = () => {
      if (!seededConfig) seededConfig = {}
      return seededConfig
    }
    const callerTokenCtx = currentAgentTokenContext()
    const callerAgentId = callerTokenCtx?.callerAgentId ?? currentAgentId()?.trim()
    if (callerTokenCtx || callerAgentId) {
      let callerSpawnDepth = callerTokenCtx?.spawnDepth
      if (callerSpawnDepth === undefined && callerAgentId) {
        const callerSummary = ctx.sessions.peekSummary?.(callerAgentId) ?? (await ctx.sessions.get(callerAgentId))
        callerSpawnDepth = callerSummary?.config?.spawnDepth
      }
      let activeChildCount: number | undefined
      if (callerAgentId) {
        try {
          const summaries = await ctx.sessions.listSummaries()
          activeChildCount = summaries.filter((s) => {
            if (s.config?.spawnedBy !== callerAgentId) return false
            const st = readAgentStateSnapshot(ctx, s.id)?.state
            return st === 'working' || st === 'waiting'
          }).length
        } catch {
          activeChildCount = undefined
        }
      }
      try {
        const lineage = assertCanSpawnChildAgent({
          callerTokenCtx,
          callerAgentId,
          callerSpawnDepth,
          activeChildCount,
        })
        if (lineage.spawnedBy) ensureConfig().spawnedBy = lineage.spawnedBy
        if (lineage.spawnDepth !== undefined) ensureConfig().spawnDepth = lineage.spawnDepth
      } catch (error) {
        if (error instanceof AgentGuardError) {
          return route.send(error.status, { error: error.message, code: error.code })
        }
        throw error
      }
    }
    const rawTemplateId = typeof payload.templateId === 'string' ? payload.templateId.trim() : ''
    const rawTemplateViewId = typeof payload.templateViewId === 'string' ? payload.templateViewId.trim() : ''
    const tpl = rawTemplateId
      ? await chat.templatesStore?.getAsync?.(rawTemplateId, rawTemplateViewId ? { viewId: rawTemplateViewId } : undefined)
      : null
    const allowLocalAcp = Boolean(getRuntimeCapabilities().allowLocalDiskState)
    if (allowLocalAcp) {
      if (payload.runtime === 'acp') {
        const explicitAcp = stripAcpRemoteSessionId(payload.acp)
        const fallbackAcp = explicitAcp ?? stripAcpRemoteSessionId(buildAcpConfigFromPreset('gemini'))
        if (fallbackAcp) {
          ensureConfig().runtime = 'acp'
          ensureConfig().acp = fallbackAcp
        }
      } else if (payload.runtime === 'native') {
        ensureConfig().runtime = 'native'
      } else if (tpl?.runtime === 'acp') {
        const tplAcp = buildTemplateAcpConfig(tpl) ?? stripAcpRemoteSessionId(buildAcpConfigFromPreset('gemini'))
        if (tplAcp) {
          ensureConfig().runtime = 'acp'
          ensureConfig().acp = tplAcp
        }
      } else if (tpl?.runtime === 'native') {
        ensureConfig().runtime = 'native'
      } else {
        await chat.activateAccount?.()
        const defaults = chat.getDefaultAcpRuntime?.()
        if (defaults?.runtime === 'acp' && defaults.acp) {
          const inherited = stripAcpRemoteSessionId(defaults.acp)
          if (inherited) {
            ensureConfig().runtime = 'acp'
            ensureConfig().acp = inherited
          }
        }
      }
    }
    if (rawTemplateId) {
      ensureConfig().templateId = rawTemplateId
      if (tpl) {
        ensureConfig().agentMode = isAgentToolMode(payload.agentMode) ? payload.agentMode : tpl.baseMode
      } else if (isAgentToolMode(rawTemplateId) && !isAgentToolMode(payload.agentMode)) {
        ensureConfig().agentMode = rawTemplateId
      }
    }
    if (isAgentToolMode(payload.agentMode)) {
      ensureConfig().agentMode = payload.agentMode
    }
    if (payload.provider === 'deepseek' || payload.provider === 'openai' || payload.provider === 'anthropic') {
      ensureConfig().provider = payload.provider
    } else if (tpl?.provider === 'deepseek' || tpl?.provider === 'openai' || tpl?.provider === 'anthropic') {
      ensureConfig().provider = tpl.provider
    }
    if (typeof payload.model === 'string' && payload.model.trim()) {
      ensureConfig().model = payload.model.trim()
    } else if (tpl?.model) {
      ensureConfig().model = tpl.model
    }
    if (typeof payload.systemPrompt === 'string') {
      ensureConfig().systemPrompt = payload.systemPrompt
    }
    if (Array.isArray(payload.extraTools)) {
      ensureConfig().extraTools = [...new Set(payload.extraTools.map((n) => String(n).trim()).filter(Boolean))]
    }
    if (Array.isArray(payload.skills)) {
      ensureConfig().skills = [...new Set(payload.skills.map((n) => String(n).trim()).filter(Boolean))]
    }
    if (Array.isArray(payload.tools)) {
      ensureConfig().tools = [...new Set(payload.tools.map((n) => String(n).trim()).filter(Boolean))]
    }
    if (Array.isArray(payload.dependsOn) && payload.dependsOn.length > 0) {
      try {
        const validatedDeps = await validateAgentDependsOnCycle(ctx.sessions, agentId, payload.dependsOn)
        if (validatedDeps.length) ensureConfig().dependsOn = validatedDeps
      } catch (error) {
        if (error instanceof PipelineCycleError) {
          return route.send(400, { error: error.message, code: error.code, cycle: error.cycle })
        }
        return route.send(400, { error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (typeof payload.pipelineTitle === 'string' && payload.pipelineTitle.trim()) {
      ensureConfig().pipelineTitle = payload.pipelineTitle.trim().slice(0, 80)
    }
    if (typeof payload.pipelinePrompt === 'string' && payload.pipelinePrompt.trim()) {
      ensureConfig().pipelinePrompt = payload.pipelinePrompt.trim().slice(0, 16_000)
    }
    const normalizedHandoffMode = normalizeHandoffMode(payload.handoffMode)
    if (normalizedHandoffMode) {
      ensureConfig().handoffMode = normalizedHandoffMode
    }
    const record = await ctx.sessions.create(agentId, {
      ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
      ...(requestLocale ? { locale: requestLocale } : {}),
      ...(seededConfig ? { config: seededConfig } : {}),
    })
    if (rawProjectPath) {
      try {
        await ctx.sessions.setProject(record.id, {
          path: rawProjectPath,
          create: payload.createProject === true,
        })
      } catch (error) {
        await ctx.sessions.delete(record.id).catch(() => undefined)
        const account = getAccountPort(ctx) as
          | (ReturnType<typeof getAccountPort> & {
              store?: {
                activeWorkspaceId?: () => string | null
                activeWorkspaceIdAsync?: () => Promise<string | null>
                detachRecord?: (workspaceId: string, collection: string, recordId: string) => void
                detachRecordAsync?: (workspaceId: string, collection: string, recordId: string) => Promise<void>
              }
            })
          | undefined
        const wsId =
          currentRequestWorkspaceId().trim() ||
          (account?.store?.activeWorkspaceIdAsync
            ? await account.store.activeWorkspaceIdAsync()
            : account?.store?.activeWorkspaceId?.()) ||
          ''
        if (wsId) {
          if (account?.store?.detachRecordAsync) {
            await account.store.detachRecordAsync(wsId, '/agents', record.id)
          } else {
            account?.store?.detachRecord?.(wsId, '/agents', record.id)
          }
        }
        return route.send(400, { error: error instanceof Error ? error.message : String(error) })
      }
    }
    const spawnedBy =
      typeof record.config?.spawnedBy === 'string' &&
      record.config.spawnedBy.trim() &&
      record.config.spawnedBy.trim() !== record.id
        ? record.config.spawnedBy.trim()
        : ''
    let createdByAgent:
      | { kind: 'agent'; agentId: string; name: string; mascot?: { shape: string; color: string; eye?: number } }
      | undefined
    if (spawnedBy) {
      const parentSummary =
        ctx.sessions.peekSummary?.(spawnedBy) ??
        (await ctx.sessions.peekSummaryAsync?.(spawnedBy).catch(() => null)) ??
        null
      createdByAgent = {
        kind: 'agent',
        agentId: spawnedBy,
        name: parentSummary?.title?.trim() || spawnedBy.slice(0, 8),
        ...(parentSummary?.mascot ? { mascot: parentSummary.mascot } : {}),
      }
    }
    route.send(201, {
      id: record.id,
      version: record.version,
      title: record.config?.title,
      ...(record.project ? { project: record.project } : {}),
      ...(record.mascot ? { mascot: record.mascot } : {}),
      ...(record.config ? { config: record.config } : {}),
      ...(spawnedBy ? { spawnedBy } : {}),
      ...(typeof record.config?.spawnDepth === 'number' && record.config.spawnDepth > 0
        ? { spawnDepth: record.config.spawnDepth }
        : {}),
      ...(createdByAgent ? { createdByAgent } : {}),
    })
  })

  ctx.http.route('PATCH', '/api/agents/:id/config', async (route) => {
    if (!(await requireWritableSession(route.params.id, route))) return
    try {
      await chat.activateAccount()
      const payload = ((await route.json().catch(() => null)) ?? {}) as Record<string, unknown>
      const patch: {
        title?: string | null
        runtime?: SessionRuntime | null
        acp?: SessionAcpConfig | null
        model?: string
        provider?: SessionConfig['provider']
        systemPrompt?: string | null
        agentMode?: AgentToolMode
        templateId?: string | null
        skills?: string[] | null
        tools?: string[] | null
        extraTools?: string[]
        tag?: SessionConfig['tag']
        tags?: string[]
        pinned?: boolean
        autoCompactInputTokens?: number | null
        maxSteps?: number | null
        inspector?: SessionConfig['inspector'] | null
        dependsOn?: string[] | null
        pipelineTitle?: string | null
        pipelinePrompt?: string | null
        handoffMode?: PipelineHandoffMode | null
      } = {}
      if (typeof payload.title === 'string' || payload.title === null) patch.title = payload.title as string | null
      if (payload.runtime === 'native' || payload.runtime === 'acp' || payload.runtime === null) {
        patch.runtime = payload.runtime as SessionRuntime | null
      }
      if (payload.acp === null) {
        patch.acp = null
      } else if (payload.acp && typeof payload.acp === 'object' && !Array.isArray(payload.acp)) {
        const normalizedAcp = normalizeSessionAcpConfig(payload.acp)
        if (normalizedAcp) patch.acp = normalizedAcp
      } else if (typeof payload.acpCommand === 'string' || payload.acpCommand === null) {
        const parsed = payload.acpCommand ? parseAcpCommandLine(payload.acpCommand) : null
        if (parsed) {
          const preset = inferAcpPreset(parsed.command, parsed.args)
          patch.acp = {
            ...(preset ? { preset } : {}),
            command: parsed.command,
            ...(parsed.args.length ? { args: parsed.args } : {}),
          }
          if (!('runtime' in patch)) patch.runtime = 'acp'
        } else {
          patch.acp = null
          if (!('runtime' in patch)) patch.runtime = 'native'
        }
      }
      if (typeof payload.model === 'string') patch.model = payload.model
      if (payload.provider === 'deepseek' || payload.provider === 'openai' || payload.provider === 'anthropic') {
        patch.provider = payload.provider
      }
      if (typeof payload.systemPrompt === 'string' || payload.systemPrompt === null) {
        patch.systemPrompt = payload.systemPrompt as string | null
      }
      if (isAgentToolMode(payload.agentMode)) patch.agentMode = payload.agentMode
      if (Array.isArray(payload.extraTools)) patch.extraTools = payload.extraTools.map((name) => String(name))
      if ('skills' in payload) {
        if (payload.skills === null) patch.skills = null
        else if (Array.isArray(payload.skills)) patch.skills = payload.skills.map((name) => String(name))
      }
      if ('tools' in payload) {
        if (payload.tools === null) patch.tools = null
        else if (Array.isArray(payload.tools)) patch.tools = payload.tools.map((name) => String(name))
      }
      if ('templateId' in payload) {
        if (payload.templateId === null || !String(payload.templateId ?? '').trim()) {
          patch.templateId = null
        } else {
          const tid = String(payload.templateId).trim()
          const tvid = typeof payload.templateViewId === 'string' ? payload.templateViewId.trim() : ''
          patch.templateId = tid
          const tpl = await chat.templatesStore?.getAsync?.(tid, tvid ? { viewId: tvid } : undefined)
          if (tpl) {
            if (!('agentMode' in patch)) patch.agentMode = tpl.baseMode
            if (payload.applyTemplateDefaults === true) {
              if (
                tpl.runtime === 'acp' &&
                getRuntimeCapabilities().allowLocalDiskState &&
                !('runtime' in patch) &&
                !('acp' in patch)
              ) {
                const tplAcp = buildTemplateAcpConfig(tpl)
                if (tplAcp) {
                  patch.runtime = 'acp'
                  patch.acp = tplAcp
                }
              } else if (tpl.runtime === 'native' && !('runtime' in patch)) {
                patch.runtime = 'native'
              }
              if (
                (tpl.provider === 'deepseek' || tpl.provider === 'openai' || tpl.provider === 'anthropic') &&
                !('provider' in patch)
              ) {
                patch.provider = tpl.provider
              }
              if (tpl.model && !('model' in patch)) {
                patch.model = tpl.model
              }
            }
          } else if (isAgentToolMode(tid) && !('agentMode' in patch)) {
            patch.agentMode = tid
          }
        }
      } else if (isAgentToolMode(payload.agentMode)) {
        patch.templateId = payload.agentMode
      }
      if (patch.runtime === 'acp' && !patch.acp) {
        const cur = ctx.sessions.peek(route.params.id)?.config ?? (await ctx.sessions.get(route.params.id))?.config
        if (!cur?.acp?.command) {
          patch.acp = buildAcpConfigFromPreset('gemini') ?? { preset: 'gemini', command: 'gemini', args: ['--acp'] }
        }
      }
      if (payload.tag && typeof payload.tag === 'object' && !Array.isArray(payload.tag)) {
        patch.tag = payload.tag as SessionConfig['tag']
      }
      if (Array.isArray(payload.tags)) patch.tags = payload.tags.map((name) => String(name))
      if (typeof payload.pinned === 'boolean') patch.pinned = payload.pinned
      if (
        payload.autoCompactInputTokens === null ||
        (typeof payload.autoCompactInputTokens === 'number' && payload.autoCompactInputTokens <= 0)
      ) {
        patch.autoCompactInputTokens = 0
      } else if (typeof payload.autoCompactInputTokens === 'number' && Number.isFinite(payload.autoCompactInputTokens)) {
        const cap = chat.contextWindowFor(route.params.id) === '1m' ? 1_000_000 : 200_000
        patch.autoCompactInputTokens = Math.min(Math.max(1, Math.floor(payload.autoCompactInputTokens)), cap)
      }
      if (payload.maxSteps === null || (typeof payload.maxSteps === 'number' && payload.maxSteps <= 0)) {
        patch.maxSteps = null
      } else if (typeof payload.maxSteps === 'number' && Number.isFinite(payload.maxSteps)) {
        // 0 / 负数 = 不限制（无限步），正数 = 每回合硬上限（与 SessionConfig 语义一致）。
        patch.maxSteps = Math.floor(payload.maxSteps)
      }
      if (payload.inspector === null) patch.inspector = null
      else if (payload.inspector && typeof payload.inspector === 'object' && !Array.isArray(payload.inspector)) {
        patch.inspector = payload.inspector as SessionConfig['inspector']
      }
      if ('dependsOn' in payload) {
        if (payload.dependsOn === null) {
          patch.dependsOn = null
        } else if (Array.isArray(payload.dependsOn)) {
          const validatedDeps = await validateAgentDependsOnCycle(
            ctx.sessions,
            route.params.id,
            payload.dependsOn.map((item) => String(item ?? '')),
          )
          patch.dependsOn = validatedDeps.length ? validatedDeps : null
        }
      }
      if ('pipelineTitle' in payload) {
        if (payload.pipelineTitle === null) patch.pipelineTitle = null
        else if (typeof payload.pipelineTitle === 'string') patch.pipelineTitle = payload.pipelineTitle
      }
      if ('pipelinePrompt' in payload) {
        if (payload.pipelinePrompt === null) patch.pipelinePrompt = null
        else if (typeof payload.pipelinePrompt === 'string') patch.pipelinePrompt = payload.pipelinePrompt
      }
      if ('handoffMode' in payload) {
        if (payload.handoffMode === null) patch.handoffMode = null
        else {
          const mode = normalizeHandoffMode(payload.handoffMode)
          if (mode) patch.handoffMode = mode
        }
      }
      const record = await ctx.sessions.patchConfig(
        route.params.id,
        patch as SessionConfig & {
          title?: string | null
          runtime?: SessionRuntime | null
          acp?: SessionAcpConfig | null
          systemPrompt?: string | null
          templateId?: string | null
          skills?: string[] | null
          tools?: string[] | null
          inspector?: SessionConfig['inspector'] | null
          dependsOn?: string[] | null
          pipelineTitle?: string | null
          pipelinePrompt?: string | null
          handoffMode?: PipelineHandoffMode | null
        },
      )
      if (getRuntimeCapabilities().allowLocalDiskState && payload.setAsDefault === true && ('runtime' in patch || 'acp' in patch)) {
        if (record.config?.runtime === 'acp' && record.config?.acp?.command) {
          const cleanedDefault = stripAcpRemoteSessionId(record.config.acp)
          if (cleanedDefault) {
            await chat.patch?.({ defaultRuntime: 'acp', defaultAcp: cleanedDefault })
            configCache.invalidate(currentAccountId().trim())
          }
        } else if (patch.runtime === 'native' || patch.runtime === null) {
          await chat.patch?.({ defaultRuntime: 'native' })
          configCache.invalidate(currentAccountId().trim())
        }
      }
      const resolved =
        typeof chat.resolveEffectiveAsync === 'function'
          ? await chat.resolveEffectiveAsync(record.id)
          : chat.resolveEffective(record.id)
      const agentState = readAgentStateSnapshot(ctx, record.id, { config: record.config })
      route.send(200, {
        id: record.id,
        config: record.config ?? null,
        agentState,
        defaults: resolved.defaults,
        effective: resolved.effective,
      })
    } catch (error) {
      if (error instanceof PipelineCycleError) {
        route.send(400, { error: error.message, code: error.code, cycle: error.cycle })
        return
      }
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agents/:id/engine', async (route) => {
    const record = await requireWritableSession(route.params.id, route)
    if (!record) return
    await chat.activateAccount()
    let raw: unknown
    try {
      raw = await route.json()
    } catch {
      return route.send(400, { error: 'invalid JSON body' })
    }
    const parsed = safeParse(SESSION_CONTRACTS.switchEngine.body!, raw)
    if (!parsed.ok) {
      return route.send(400, { error: 'invalid engine switch payload' })
    }
    const coordinator =
      typeof ctx.get === 'function'
        ? (ctx.get('engineCoordinator' as never) as
            | {
                switchEngine: (
                  agentId: string,
                  req: SwitchEngineRequest,
                  opts?: {
                    workspaceId?: string
                    accountId?: string
                    request?: unknown
                    setDefaultRuntime?: (runtime: SessionRuntime, acp?: SessionAcpConfig) => Promise<void>
                  },
                ) => Promise<unknown>
              }
            | undefined)
        : undefined
    if (!coordinator?.switchEngine) {
      return route.send(503, { error: 'engine coordinator unavailable' })
    }
    const accountId = currentAccountId().trim() || undefined
    const accountStore = getAccountPort(ctx)?.store
    const workspaceId =
      currentRequestWorkspaceId().trim() ||
      (await accountStore?.activeWorkspaceIdAsync?.())?.trim() ||
      undefined
    try {
      const result = await coordinator.switchEngine(route.params.id, parsed.data as SwitchEngineRequest, {
        workspaceId,
        accountId,
        request: route.req,
        setDefaultRuntime: async (runtime, acp) => {
          if (runtime === 'acp' && acp) {
            const cleaned = stripAcpRemoteSessionId(acp)
            if (cleaned) {
              await chat.patch?.({ defaultRuntime: 'acp', defaultAcp: cleaned })
              configCache.invalidate(currentAccountId().trim())
            }
          } else {
            await chat.patch?.({ defaultRuntime: 'native' })
            configCache.invalidate(currentAccountId().trim())
          }
        },
      })
      route.send(200, result)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const status = msg === 'terminal_desktop_only' || msg === 'acp_desktop_only' ? 403 : 400
      route.send(status, { error: msg })
    }
  })

  ctx.http.route('GET', '/api/agents', async (route) => {
    let summaries = await ctx.sessions.listSummaries()
    if (summaries.length === 0) {
      const requestLocale = resolveRoutePromptLocale(route.req?.headers)
      await runWithPromptLocale(requestLocale, () => ctx.sessions.ensureDefaultSession())
      summaries = await ctx.sessions.listSummaries()
    }
    let items = await liveSessionItemsAsync(ctx, summaries)
    let pinnedSet: Set<string> | null = null
    let ownerMap: Map<string, string> | null = null
    let accountId = ''
    let workspaceId = ''
    try {
      accountId = currentAccountId()
      const store = getAccountPort(ctx)?.store
      if (accountId && store?.workspacePrefsAsync) {
        const prefs = await store.workspacePrefsAsync(accountId)
        pinnedSet = new Set(prefs.pinnedAgents)
      }
      workspaceId =
        currentRequestWorkspaceId() ||
        (await store?.activeWorkspaceIdAsync?.()) ||
        ''
      if (workspaceId && store?.collectionRecordOwnersAsync) {
        ownerMap = await store.collectionRecordOwnersAsync(workspaceId, '/agents')
      }
    } catch {
      pinnedSet = null
    }
    // 会话页仅展示当前账号自己的会话；他人分享给我的会话在数据模块/分享链接中只读查看聊天记录
    if (accountId && ownerMap) {
      items = items.filter((item) => {
        const owner = ownerMap!.get(item.id)
        return !owner || owner === accountId
      })
    }
    if (!items.length) {
      const requestLocale = resolveRoutePromptLocale(route.req?.headers)
      await ctx.sessions.create(undefined, {
        ...(requestLocale ? { locale: requestLocale } : {}),
      })
      items = await liveSessionItemsAsync(ctx, await ctx.sessions.listSummaries())
      if (accountId && ownerMap) {
        try {
          const store = getAccountPort(ctx)?.store
          const workspaceId =
            currentRequestWorkspaceId() ||
            (await store?.activeWorkspaceIdAsync?.()) ||
            ''
          if (workspaceId && store?.collectionRecordOwnersAsync) {
            ownerMap = await store.collectionRecordOwnersAsync(workspaceId, '/agents')
          }
        } catch {
          /* ignore */
        }
        items = items.filter((item) => {
          const owner = ownerMap!.get(item.id)
          return !owner || owner === accountId
        })
      }
    }
    const uniqueProjectPaths = getRuntimePolicy().allowHostPathBinding
      ? [...new Set(items.map((item) => item.project?.path?.trim() ?? '').filter(Boolean))]
      : []
    const gitInfoByPath =
      uniqueProjectPaths.length > 0
        ? await resolveGitWorktreeInfoBatch(uniqueProjectPaths, {
            // For multi-worktree workspaces (>2 paths), never block GET /api/agents on cold
            // git subprocesses: return pure-FS grouping immediately (<2ms) and push live
            // delivery badges via debounced WS broadcast once background probes settle.
            // Always probe in `deep` mode so squash-merged / cherry-picked PR worktrees
            // accurately report `merged` instead of staying stuck on `unmerged`.
            mode: 'deep',
            nonBlocking: uniqueProjectPaths.length > 2,
            onBackgroundUpdated: () => scheduleWorktreeStatusBroadcast(workspaceId),
          })
        : null
    const sessionsWithCursors = ctx.sessions as typeof ctx.sessions & {
      hydrateReviewedAts?: (ids: ReadonlyArray<string>, accountId?: string) => Promise<Map<string, number>>
    }
    const reviewedCursorMap =
      typeof sessionsWithCursors.hydrateReviewedAts === 'function'
        ? await sessionsWithCursors.hydrateReviewedAts(
            items.map((item) => item.id),
            accountId || undefined,
          )
        : new Map<string, number>()
    if (
      chat.pipelineLoopStore &&
      !chat.pipelineLoopStore.isHydrated?.() &&
      items.some((item) => item.config?.loopRunId && !chat.pipelineLoopStore.peek(item.config.loopRunId))
    ) {
      await chat.pipelineLoopStore.hydrateAsync().catch(() => undefined)
    }
    const itemsById = new Map(items.map((item) => [item.id, item]))
    const tagsStore = databaseOf(ctx)?.tags
    const recordMetaMap =
      typeof tagsStore?.recordMetasBatchAsync === 'function' && items.length > 0
        ? await tagsStore
            .recordMetasBatchAsync(
              '/agents',
              items.map((item) => item.id),
            )
            .catch(() => null)
        : null
    route.send(200, {
      sessions: items.map((item) => {
        const createdBy = ownerMap?.get(item.id)
        const metaCreatedBy = recordMetaMap?.get(item.id)?.createdBy
        const metaAgentId =
          metaCreatedBy?.kind === 'agent' && typeof metaCreatedBy.agentId === 'string'
            ? metaCreatedBy.agentId.trim()
            : ''
        const rawSpawnedBy =
          (typeof item.config?.spawnedBy === 'string' ? item.config.spawnedBy.trim() : '') || metaAgentId
        const spawnedBy = rawSpawnedBy && rawSpawnedBy !== item.id ? rawSpawnedBy : ''
        const parentSummary = spawnedBy ? itemsById.get(spawnedBy) ?? ctx.sessions.peekSummary?.(spawnedBy) : null
        const createdByAgent = spawnedBy
          ? {
              kind: 'agent' as const,
              agentId: spawnedBy,
              name:
                parentSummary?.title?.trim() ||
                (metaCreatedBy?.kind === 'agent' && typeof metaCreatedBy.name === 'string'
                  ? metaCreatedBy.name.trim()
                  : '') ||
                spawnedBy.slice(0, 8),
              ...(parentSummary?.mascot
                ? { mascot: parentSummary.mascot }
                : metaCreatedBy?.kind === 'agent' && metaCreatedBy.mascot
                  ? { mascot: metaCreatedBy.mascot }
                  : {}),
            }
          : undefined
        const itemWithEnd = item as typeof item & { lastTurnEndedAt?: number; lastTurnEndReason?: string }
        const agentState = readAgentStateSnapshot(ctx, item.id, {
          config: item.config,
          lastTurnEndedAt: itemWithEnd.lastTurnEndedAt,
          lastTurnEndReason: itemWithEnd.lastTurnEndReason,
        })
        const reviewedAt = reviewedCursorMap.get(item.id)
        const project =
          item.project && gitInfoByPath
            ? applyGitWorktreeInfo(item.project, gitInfoByPath.get(item.project.path.trim()) ?? null)
            : item.project
        const loopRunId = item.config?.loopRunId
        const loopIteration = item.config?.loopIteration
        const loopMeta =
          loopRunId && chat.pipelineLoopStore
            ? chat.pipelineLoopStore.peekBrief(loopRunId, loopIteration) ??
              (project?.path ? chat.pipelineLoopStore.peekBriefByWorktree(project.path, loopIteration) : null)
            : null
        return {
          id: item.id,
          version: item.version,
          eventCount: item.eventCount,
          title: item.title,
          updatedAt: item.updatedAt,
          ...(item.lastMessageAt ? { lastMessageAt: item.lastMessageAt } : {}),
          agentState,
          ...(typeof reviewedAt === 'number' && reviewedAt > 0 ? { reviewedAt } : {}),
          ...(project ? { project } : {}),
          ...(item.mascot ? { mascot: item.mascot } : {}),
          ...(item.config?.tag ? { tag: item.config.tag } : {}),
          pinned: pinnedSet ? pinnedSet.has(item.id) : Boolean(item.config?.pinned),
          ...(createdBy ? { createdBy } : {}),
          ...(spawnedBy ? { spawnedBy } : {}),
          ...(typeof item.config?.spawnDepth === 'number' && item.config.spawnDepth > 0
            ? { spawnDepth: item.config.spawnDepth }
            : {}),
          ...(createdByAgent ? { createdByAgent } : {}),
          ...(item.config?.inspector ? { inspector: item.config.inspector } : {}),
          ...(item.config?.goal ? { goal: item.config.goal } : {}),
          ...(item.config?.runtime === 'acp' ? { runtime: 'acp' as const } : {}),
          ...(item.config?.acp ? { acp: item.config.acp } : {}),
          ...(item.config?.dependsOn?.length ? { dependsOn: item.config.dependsOn } : {}),
          ...(item.config?.pipelineTitle ? { pipelineTitle: item.config.pipelineTitle } : {}),
          ...(item.config?.pipelinePrompt ? { pipelinePrompt: item.config.pipelinePrompt } : {}),
          ...(item.config?.handoffMode ? { handoffMode: item.config.handoffMode } : {}),
          ...(item.config?.handoffTriggeredFrom && Object.keys(item.config.handoffTriggeredFrom).length
            ? { handoffTriggeredFrom: item.config.handoffTriggeredFrom }
            : {}),
          ...(loopRunId ? { loopRunId } : {}),
          ...(loopIteration !== undefined ? { loopIteration } : {}),
          ...(loopMeta ? { loopMeta } : {}),
        }
      }),
    })
  })

  ctx.http.route('GET', '/api/agents/:id', async (route) => {
    const afterSeqRaw = route.query.get('afterSeq')
    if (afterSeqRaw != null && afterSeqRaw !== '') {
      const afterSeq = Number(afterSeqRaw)
      if (!Number.isInteger(afterSeq) || afterSeq < -1) {
        route.send(400, { error: 'invalid afterSeq' })
        return
      }
      const id = route.params.id
      const sessions = ctx.sessions as typeof ctx.sessions & {
        inWorkspaceAsync?: (agentId: string) => Promise<boolean>
      }
      const inWs =
        typeof sessions.inWorkspaceAsync === 'function'
          ? await sessions.inWorkspaceAsync(id)
          : sessions.inWorkspace(id)
      if (!inWs || (await isSessionDeletedAsync(ctx, id))) {
        route.send(404, { error: 'unknown session' })
        return
      }
      const delta = await ctx.sessions.getEventsAfter(id, afterSeq)
      if (!delta) {
        route.send(404, { error: 'unknown session' })
        return
      }
      const events = compactSessionEvents(delta.events)
      const oldestSeq = events.length > 0 ? events[0]!.seq : null
      const newestSeq = events.length > 0 ? events[events.length - 1]!.seq : delta.latestSeq >= 0 ? delta.latestSeq : null
      const agentState = readAgentStateSnapshot(ctx, delta.meta.id, { config: delta.meta.config })
      const project =
        delta.meta.project && getRuntimePolicy().allowHostPathBinding
          ? await enrichSessionProject(delta.meta.project, { mode: 'deep', nonBlocking: true })
          : delta.meta.project
      route.send(200, {
        id: delta.meta.id,
        version: delta.meta.version,
        agentState,
        incremental: true,
        afterSeq,
        events,
        totalEvents: delta.totalEvents,
        oldestSeq,
        newestSeq,
        ...(project ? { project } : {}),
        ...(delta.meta.mascot ? { mascot: delta.meta.mascot } : {}),
        ...(delta.meta.config ? { config: delta.meta.config } : {}),
      })
      return
    }
    const turnsRaw = route.query.get('turns')
    const limitTurns =
      turnsRaw == null || turnsRaw === ''
        ? DEFAULT_AGENT_TAIL_TURNS
        : turnsRaw === 'all'
          ? 0
          : Math.max(0, Number(turnsRaw) || DEFAULT_AGENT_TAIL_TURNS)
    const full =
      route.query.get('full') === '1' ||
      route.query.get('mode') === 'full' ||
      turnsRaw === 'all'
    const result = await openSessionHttpPayload(ctx, route.params.id, limitTurns, { full })
    route.send(result.status, result.body)
  })

  ctx.http.route('GET', '/api/agents/:id/pipeline', async (route) => {
    const record = await visibleSession(route.params.id)
    if (!record) return route.send(404, { error: 'unknown session' })
    const iterRaw = route.query.get('iteration')?.trim()
    const iteration: number | 'latest' | undefined =
      iterRaw === 'latest'
        ? 'latest'
        : iterRaw && /^\d+$/.test(iterRaw)
          ? Number(iterRaw)
          : undefined
    const summary = await buildPipelineDagSummary(ctx, route.params.id, {
      loopStore: chat.pipelineLoopStore,
      ...(iteration !== undefined ? { iteration } : {}),
    })
    if (!summary) return route.send(404, { error: 'unknown session' })
    route.send(200, summary)
  })

  ctx.http.route('POST', '/api/agents/:id/pipeline/loop', async (route) => {
    const record = await requireManageableSession(route.params.id, route)
    if (!record) return
    await chat.activateAccount()
    chat.syncRuntimeLlm?.()
    const payload = ((await route.json().catch(() => ({}))) ?? {}) as {
      maxIterations?: unknown
      loopMode?: unknown
      stopOnNoChange?: unknown
      seedPrompt?: unknown
      title?: unknown
    }
    try {
      const loop = await enablePipelineLoop(ctx, chat.pipelineLoopStore, route.params.id, {
        ...(typeof payload.maxIterations === 'number' ? { maxIterations: payload.maxIterations } : {}),
        ...(payload.loopMode === 'manual' || payload.loopMode === 'auto' ? { loopMode: payload.loopMode } : {}),
        ...(typeof payload.stopOnNoChange === 'boolean' ? { stopOnNoChange: payload.stopOnNoChange } : {}),
        ...(typeof payload.seedPrompt === 'string' ? { seedPrompt: payload.seedPrompt } : {}),
        ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
      })
      route.send(201, { ok: true, loop })
    } catch (error) {
      if (error instanceof PipelineLoopError) {
        return route.send(error.status, { error: error.message, code: error.code })
      }
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  const resolveVisibleLoopRoot = async (loopRunId: string) => {
    const run = await chat.pipelineLoopStore.getAsync(loopRunId)
    if (!run) return null
    for (let i = run.iterations.length - 1; i >= 0; i -= 1) {
      const iter = run.iterations[i]!
      for (const nodeId of iter.nodeIds) {
        const rec = await visibleSession(nodeId)
        if (rec) return { run, anchorAgentId: nodeId }
      }
    }
    return null
  }

  ctx.http.route('GET', '/api/pipeline-loops/:loopRunId', async (route) => {
    const found = await resolveVisibleLoopRoot(route.params.loopRunId)
    if (!found) return route.send(404, { error: 'unknown pipeline loop' })
    route.send(200, { loop: found.run })
  })

  ctx.http.route('PATCH', '/api/pipeline-loops/:loopRunId', async (route) => {
    const found = await resolveVisibleLoopRoot(route.params.loopRunId)
    if (!found) return route.send(404, { error: 'unknown pipeline loop' })
    if (!(await requireWritableSession(found.anchorAgentId, route))) return
    const payload = ((await route.json().catch(() => ({}))) ?? {}) as {
      loopMode?: unknown
      maxIterations?: unknown
      stopOnNoChange?: unknown
      seedPrompt?: unknown
    }
    try {
      const loop = await patchPipelineLoop(chat.pipelineLoopStore, route.params.loopRunId, {
        ...(payload.loopMode === 'manual' || payload.loopMode === 'auto' ? { loopMode: payload.loopMode } : {}),
        ...(typeof payload.maxIterations === 'number' ? { maxIterations: payload.maxIterations } : {}),
        ...(typeof payload.stopOnNoChange === 'boolean' ? { stopOnNoChange: payload.stopOnNoChange } : {}),
        ...(typeof payload.seedPrompt === 'string' ? { seedPrompt: payload.seedPrompt } : {}),
      })
      route.send(200, { ok: true, loop })
    } catch (error) {
      if (error instanceof PipelineLoopError) {
        return route.send(error.status, { error: error.message, code: error.code })
      }
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/pipeline-loops/:loopRunId/continue', async (route) => {
    const found = await resolveVisibleLoopRoot(route.params.loopRunId)
    if (!found) return route.send(404, { error: 'unknown pipeline loop' })
    if (!(await requireManageableSession(found.anchorAgentId, route))) return
    await chat.activateAccount()
    chat.syncRuntimeLlm?.()
    const payload = ((await route.json().catch(() => ({}))) ?? {}) as { seedPrompt?: unknown }
    try {
      const loop = await continuePipelineLoop(ctx, chat.pipelineLoopStore, route.params.loopRunId, {
        ...(typeof payload.seedPrompt === 'string' ? { seedPrompt: payload.seedPrompt } : {}),
      })
      route.send(200, { ok: true, loop })
    } catch (error) {
      if (error instanceof PipelineLoopError) {
        return route.send(error.status, { error: error.message, code: error.code })
      }
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/pipeline-loops/:loopRunId/stop', async (route) => {
    const found = await resolveVisibleLoopRoot(route.params.loopRunId)
    if (!found) return route.send(404, { error: 'unknown pipeline loop' })
    if (!(await requireManageableSession(found.anchorAgentId, route))) return
    try {
      const loop = await stopPipelineLoop(ctx, chat.pipelineLoopStore, route.params.loopRunId)
      route.send(200, { ok: true, loop })
    } catch (error) {
      if (error instanceof PipelineLoopError) {
        return route.send(error.status, { error: error.message, code: error.code })
      }
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/agents/:id/handoff', async (route) => {
    const record = await requireManageableSession(route.params.id, route)
    if (!record) return
    await chat.activateAccount()
    chat.syncRuntimeLlm?.()
    const payload = ((await route.json().catch(() => ({}))) ?? {}) as {
      prompt?: unknown
      force?: unknown
    }
    try {
      const result = await triggerAgentHandoff(ctx, route.params.id, {
        ...(typeof payload.prompt === 'string' && payload.prompt.trim() ? { prompt: payload.prompt.trim() } : {}),
        force: payload.force === true,
      })
      route.send(200, result)
    } catch (error) {
      if (error instanceof PipelineBlockedError) {
        return route.send(409, {
          error: error.message,
          code: error.code,
          pendingIds: error.pendingIds,
        })
      }
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('GET', '/api/agents/:id/events', async (route) => {
    const record = await visibleSession(route.params.id)
    if (!record) return route.send(404, { error: 'unknown session' })
    const beforeSeq = Number(route.query.get('beforeSeq'))
    if (!Number.isFinite(beforeSeq)) return route.send(400, { error: 'beforeSeq required' })
    const turnsRaw = route.query.get('turns')
    const limitTurns =
      turnsRaw == null || turnsRaw === ''
        ? DEFAULT_TAIL_TURNS
        : Math.max(1, Number(turnsRaw) || DEFAULT_TAIL_TURNS)
    const window = sliceBeforeTurns(record.events, beforeSeq, limitTurns)
    route.send(200, {
      id: record.id,
      events: window.events,
      hasMore: window.hasMore,
      totalTurns: window.totalTurns,
      totalEvents: window.totalEvents,
      oldestSeq: window.oldestSeq,
      newestSeq: window.newestSeq,
    })
  })

  ctx.http.route('GET', '/api/agents/:id/trajectory', async (route) => {
    const record = await visibleSession(route.params.id)
    if (!record) return route.send(404, { error: 'unknown session' })
    const beforeSeqRaw = route.query.get('beforeSeq')
    const turnsRaw = route.query.get('turns')
    const limitTurns =
      turnsRaw == null || turnsRaw === ''
        ? DEFAULT_TRAJECTORY_TURNS
        : turnsRaw === 'all'
          ? 0
          : Math.max(0, Number(turnsRaw) || DEFAULT_TRAJECTORY_TURNS)
    const window =
      beforeSeqRaw != null && beforeSeqRaw !== ''
        ? buildTrajectoryBefore(record.events, Number(beforeSeqRaw), limitTurns || DEFAULT_TRAJECTORY_TURNS)
        : buildTrajectoryWindow(record.events, limitTurns)
    route.send(200, {
      id: record.id,
      rows: window.rows,
      hasMore: window.hasMore,
      totalTurns: window.totalTurns,
      totalEvents: window.totalEvents,
      oldestSeq: window.oldestSeq,
      newestSeq: window.newestSeq,
    })
  })

  // 全量 usage 趋势：提取本会话所有 step（assistant/message 带 usage）的 input/output/cacheRead，供前端折线图。
  ctx.http.route('GET', '/api/agents/:id/usage-trend', async (route) => {
    const record = await visibleSession(route.params.id)
    if (!record) return route.send(404, { error: 'unknown session' })
    const points: Array<{ seq: number; turn: number; input: number; output: number; cache: number }> = []
    const compactions: number[] = []
    let turn = 0
    for (const event of record.events) {
      if (event.type === 'step/start') turn = event.turn
      if (isSessionCompactPoint(event)) {
        compactions.push(event.seq)
        continue
      }
      if (event.type !== 'assistant/message' || !event.usage) continue
      points.push({
        seq: event.seq,
        turn,
        input: event.usage.inputTokens || 0,
        output: event.usage.outputTokens || 0,
        cache: event.usage.cacheReadTokens || 0,
      })
    }
    route.send(200, { points, compactions })
  })

  // 按 turn 取跨 session 统计：给定某 turn，返回 step 数 / 起止 / 耗时 / token 与额度消耗。
  // 供轨迹/统计面板定位指定 session 的单个 turn 运行统计。
  ctx.http.route('GET', '/api/agents/:id/turn-stats', async (route) => {
    const record = await visibleSession(route.params.id)
    if (!record) return route.send(404, { error: 'unknown session' })
    const turnsRaw = route.query.get('turn')
    const targetTurn =
      turnsRaw != null && turnsRaw !== '' && Number.isFinite(Number(turnsRaw)) ? Number(turnsRaw) : undefined
    const result = computeTurnStats(record.events, targetTurn)
    if (targetTurn != null) {
      if (!result) return route.send(404, { error: 'unknown turn' })
      return route.send(200, result)
    }
    route.send(200, { turns: result as Record<string, TurnStat> })
  })

  ctx.http.route('POST', '/api/agents/:id/artifacts', async (route) => {
    const record = await requireWritableSession(route.params.id, route)
    if (!record) return
    try {
      const saved = await persistDroppedFile(
        route.params.id,
        {
          name: String(route.query.get('name') ?? '').trim(),
          mime: String(route.req.headers['content-type'] ?? ''),
          data: await route.bytes(),
        },
        undefined,
        getBlobPort(ctx),
      )
      route.send(200, saved)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      route.send(msg === 'file too large' ? 413 : 400, { error: msg === 'file too large' ? '文件太大' : msg })
    }
  })

  ctx.http.route('GET', '/api/agents/:id/artifacts/:name', async (route) => {
    const record = await visibleSession(route.params.id)
    if (!record) return route.send(404, { error: 'unknown session' })
    const file = await readArtifactFile(route.params.id, route.params.name, undefined, getBlobPort(ctx))
    if (!file) return route.send(404, { error: 'unknown artifact' })
    await sendBinaryResponse(route, {
      data: file.data,
      contentType: file.mime,
      cacheControl: IMMUTABLE_PRIVATE_CACHE_CONTROL,
    })
  })

  ctx.http.route('GET', '/api/agents/:id/events/:seq', async (route) => {
    const seq = Number(route.params.seq)
    if (!Number.isFinite(seq)) return route.send(400, { error: 'invalid seq' })
    if (await isSessionDeletedAsync(ctx, route.params.id)) {
      return route.send(404, { error: 'unknown session' })
    }
    const summary = ctx.sessions.peekSummary?.(route.params.id)
    if (summary !== undefined) {
      const sessions = ctx.sessions as typeof ctx.sessions & {
        inWorkspaceAsync?: (agentId: string) => Promise<boolean>
      }
      const inWs =
        typeof sessions.inWorkspaceAsync === 'function'
          ? await sessions.inWorkspaceAsync(route.params.id)
          : sessions.inWorkspace(route.params.id)
      if (!inWs) return route.send(404, { error: 'unknown session' })
      const event = await ctx.sessions.getEvent(route.params.id, seq)
      if (!event) return route.send(404, { error: 'unknown event' })
      route.send(200, { id: route.params.id, event })
      return
    }
    const record = await visibleSession(route.params.id)
    if (!record) return route.send(404, { error: 'unknown session' })
    const event = findEvent(record.events, seq)
    if (!event) return route.send(404, { error: 'unknown event' })
    route.send(200, { id: record.id, event })
  })

  ctx.http.route('GET', '/api/agents/:id/events/:seq/request', async (route) => {
    const record = await visibleSession(route.params.id)
    if (!record) return route.send(404, { error: 'unknown session' })
    const seq = Number(route.params.seq)
    if (!Number.isFinite(seq)) return route.send(400, { error: 'invalid seq' })
    const event = findEvent(record.events, seq)
    if (!event) return route.send(404, { error: 'unknown event' })
    if (event.type !== 'assistant/message') {
      return route.send(400, { error: 'request derivation only for assistant/message' })
    }
    // 工具定义 token 估算：当前可见工具集合 schema 序列化后的估算值（轨迹回放时各 step 近似恒定）。
    // 与 agent-loop 实际传给 LLM 的 ctx.tools.schemas() 对齐，作为第 4 类「工具定义」占比基线。
    const effectiveTools = chat.resolveEffective(record.id).effective
    const toolsSchemaTokens = estimateTokens(
      JSON.stringify(
        runWithToolPolicy(
          { mode: effectiveTools.agentMode, extras: effectiveTools.extraTools, allowTools: effectiveTools.tools },
          () => ctx.tools.schemas(),
        ),
      ),
    )
    route.send(200, {
      id: record.id,
      seq,
      messages: await liftToolImages(buildRequestMessages(record.events, seq), record.id, { blob: getBlobPort(ctx) }),
      toolsTokens: toolsSchemaTokens,
    })
  })

  registerWorkspaceFolderRoutes(ctx)

  ctx.http.route('PUT', '/api/agents/:id/project', async (route) => {
    if (!(await requireWritableSession(route.params.id, route))) return
    let raw: unknown
    try {
      raw = await route.json()
    } catch {
      return route.send(400, { error: 'invalid JSON body' })
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return route.send(400, { error: 'expected JSON object' })
    }
    const payload = raw as { path?: string | null; name?: string | null; create?: boolean }
    try {
      // path 优先；兼容旧客户端误传 name=null 解绑
      const rawPath = payload.path !== undefined ? payload.path : payload.name
      if (rawPath == null || rawPath === '') {
        await ctx.sessions.setProject(route.params.id, null)
        return route.send(200, { ok: true, project: null })
      }
      const project = await ctx.sessions.setProject(route.params.id, {
        path: String(rawPath),
        create: payload.create === true,
      })
      route.send(200, { ok: true, project })
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/agents/:id/project/pick', async (route) => {
    if (!getRuntimePolicy().allowHostPathBinding) {
      return route.send(403, {
        error: '云端空间不支持选择宿主机目录，请使用云端项目文件夹选择器',
        code: 'CLOUD_FOLDER_PICKER_REQUIRED',
      })
    }
    try {
      const record = await requireWritableSession(route.params.id, route)
      if (!record) return
      const { pickHostDirectory } = await import('@biu/host-exec/workspace-pick')
      const current = record.project?.path
      const path = await pickHostDirectory(current)
      const project = await ctx.sessions.setProject(route.params.id, { path })
      route.send(200, { ok: true, project })
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      if (name === 'DirectoryPickCancelled') return route.send(200, { ok: false, cancelled: true })
      if (name === 'DirectoryPickUnavailable') return route.send(501, { error: String(error) })
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agents/:id/fork', async (route) => {
    try {
      if (!(await visibleSession(route.params.id))) return route.send(404, { error: 'unknown session' })
      const body = (await route.json().catch(() => ({}))) as { upToSeq?: unknown } | null
      const rawUpTo = body?.upToSeq
      const upToSeq =
        typeof rawUpTo === 'number' && Number.isFinite(rawUpTo) && rawUpTo >= 0
          ? Math.floor(rawUpTo)
          : undefined
      const child = await ctx.sessions.fork(
        route.params.id,
        undefined,
        upToSeq != null ? { upToSeq } : undefined,
      )
      route.send(201, {
        id: child.id,
        ...(child.config?.title ? { title: child.config.title } : {}),
        version: child.version,
        parentId: route.params.id,
        ...(child.mascot ? { mascot: child.mascot } : {}),
      })
    } catch (error) {
      if (error instanceof PipelineCycleError) {
        route.send(400, { error: error.message, code: error.code, cycle: error.cycle })
        return
      }
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('DELETE', '/api/agents/:id', async (route) => {
    const id = route.params.id
    const record = await requireManageableSession(id, route)
    if (!record) return
    const db = databaseOf(ctx)
    if (await isSessionDeletedAsync(ctx, id)) return route.send(404, { error: 'unknown session' })
    const existingAgent = ctx.agents.get?.(id)
    if (existingAgent) {
      existingAgent.dispose()
    } else if (ctx.agents.resolveAdapter?.(id)?.capabilities.ownsExternalQueue) {
      ctx.emit?.('agent/disposed', { agentId: id })
    }
    if (db?.remove) {
      await db.remove('/agents', { ids: [id] })
      route.send(200, { ok: true, id, trash: true })
      return
    }
    const ok = await ctx.sessions.delete(id)
    if (!ok) return route.send(404, { error: 'unknown session' })
    route.send(200, { ok: true, id })
  })

  ctx.http.route('POST', '/api/agents/:id/messages', async (route) => {
    await chat.activateAccount()
    let raw: unknown
    try {
      raw = await route.json()
    } catch {
      return route.send(400, { error: 'invalid JSON body' })
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return route.send(400, { error: 'expected JSON object' })
    }
    const payload = raw as {
      text?: string
      kind?: 'wake' | 'inject' | 'steer'
      wait?: boolean
      extraTools?: string[]
      images?: Array<{ name?: string; mime?: string; url?: string }>
      liveContext?: unknown
      locale?: string
    }
    const sessionRecord = await requireManageableSession(route.params.id, route)
    if (!sessionRecord) {
      return
    }
    let nextCallChain: string[] | null = null
    try {
      const checked = assertCanSendToAgent({
        targetAgentId: route.params.id,
        callerTokenCtx: currentAgentTokenContext(),
        callerAgentId: currentAgentId(),
        callChain: currentAgentCallChain()?.chain,
      })
      if (checked.nextChain.length > 0) nextCallChain = checked.nextChain
    } catch (error) {
      if (error instanceof AgentGuardError) {
        return route.send(error.status, { error: error.message, code: error.code })
      }
      throw error
    }
    const liveContext = sanitizeLiveUiContext(payload.liveContext)
    if (liveContext && (liveContext.clientId || liveContext.workbenchMode || liveContext.workbenchId)) {
      const workbench =
        typeof ctx.get === 'function'
          ? (ctx.get('workbench' as never) as
              | {
                  recordAgentClientContext?: (input: {
                    agentId: string
                    clientId?: string
                    workspaceId?: string
                    accountId?: string
                    workbenchMode?: 'follow' | 'independent'
                    workbenchId?: string
                    workbenchOpen?: boolean
                  }) => void
                }
              | undefined)
          : undefined
      if (workbench?.recordAgentClientContext) {
        const accountId = currentAccountId().trim() || undefined
        const accountStore = getAccountPort(ctx)?.store
        const workspaceId =
          currentRequestWorkspaceId().trim() ||
          (await accountStore?.activeWorkspaceIdAsync?.())?.trim() ||
          undefined
        workbench.recordAgentClientContext({
          agentId: route.params.id,
          ...(liveContext.clientId ? { clientId: liveContext.clientId } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(accountId ? { accountId } : {}),
          ...(liveContext.workbenchMode ? { workbenchMode: liveContext.workbenchMode } : {}),
          ...(liveContext.workbenchId ? { workbenchId: liveContext.workbenchId } : {}),
          ...(liveContext.workbenchOpen !== undefined ? { workbenchOpen: liveContext.workbenchOpen } : {}),
        })
      }
    }
    const requestLocale = resolveRoutePromptLocale(route.req?.headers, payload.locale)
    const extraTools = Array.isArray(payload.extraTools)
      ? [...new Set(payload.extraTools.map((name) => String(name).trim()).filter(Boolean))]
      : []
    const incomingImages = Array.isArray(payload.images)
      ? payload.images
          .map((img) => ({
            name: String(img.name ?? '').trim(),
            mime: String(img.mime ?? '').trim(),
            url: String(img.url ?? '').trim(),
          }))
          .filter((img) => img.name && img.mime && img.url)
      : []
    let images = incomingImages
    let text = payload.text ?? ''
    if (incomingImages.length) {
      try {
        images = await persistPastedImages(route.params.id, incomingImages, undefined, getBlobPort(ctx))
        text = withPastedImagePicks(text, images)
      } catch {
        return route.send(400, { error: '粘贴的图片未能保存到本地，请重试' })
      }
    }
    const dispatch = getAgentDispatchPort(ctx)
    if (dispatch?.isDistributed === true) {
      if (payload.kind === 'inject') {
        return route.send(501, { error: 'inject is not supported in distributed dispatch mode' })
      }
      if (extraTools.length) {
        const prevExtras = sessionRecord.config?.extraTools ?? []
        const mergedExtras = [...new Set([...prevExtras, ...extraTools])]
        if (mergedExtras.length !== prevExtras.length) {
          await ctx.sessions.patchConfig(route.params.id, { extraTools: mergedExtras })
        }
      }
      const uiBlock = liveContext ? formatLiveUiContext(liveContext, requestLocale) : ''
      const distributedPrompt = uiBlock ? (text ? `${text}\n\n${uiBlock}` : uiBlock) : text
      const accountId = currentAccountId().trim() || undefined
      const accountStore = getAccountPort(ctx)?.store
      const workspaceId =
        currentRequestWorkspaceId().trim() ||
        (await accountStore?.activeWorkspaceIdAsync?.())?.trim() ||
        undefined
      try {
        const turn = await dispatch.dispatchSessionTurn({
          agentId: route.params.id,
          prompt: distributedPrompt,
          ...(workspaceId ? { workspaceId } : {}),
          ...(accountId ? { accountId } : {}),
          ...(requestLocale ? { locale: requestLocale } : {}),
        })
        const agentId = turn.agentId || route.params.id
        ;(ctx.sessions as { invalidateCache?: (id: string) => void }).invalidateCache?.(agentId)
        return route.send(200, {
          agentId,
          text: turn.text ?? '',
          ...(turn.steps !== undefined ? { steps: turn.steps } : {}),
          agentState: readAgentStateSnapshot(ctx, agentId),
          queued: payload.wait !== true,
          inbox: ctx.agents?.listInbox?.(agentId) ?? [],
        })
      } catch (error) {
        return route.send(500, { error: String(error) })
      }
    }
    const agent = await ctx.agents.create(route.params.id)
    // re-sync in-memory LLM without mutating modelPrefs or tools state
    chat.syncRuntimeLlm?.()
    const sendOpts = {
      ...(extraTools.length ? { extraTools } : {}),
      // 默认不等待整回合：聊天要靠 WS 推 chunk。显式 wait:true 才阻塞 HTTP。
      wait: payload.wait === true,
      ...(images.length ? { images } : {}),
      ...(liveContext ? { liveContext } : {}),
      ...(requestLocale ? { locale: requestLocale } : {}),
    }
    if (payload.kind === 'inject') {
      runWithPromptLocale(requestLocale, () => agent.inject(text, sendOpts))
      return route.send(200, {
        agentId: agent.agentId,
        queued: true,
        agentState: readAgentStateSnapshot(ctx, agent.agentId),
        inbox: ctx.agents.listInbox(agent.agentId),
      })
    }
    // steer：回合进行中步间纠偏（不 abort）；空闲 / 句柄不支持时退化为普通 send，避免 steer 搁浅。
    const preState = readAgentStateSnapshot(ctx, agent.agentId)
    if (payload.kind === 'steer' && agent.steer && isAgentStateActive(preState.state)) {
      runWithPromptLocale(requestLocale, () => agent.steer!(text, sendOpts))
      return route.send(200, {
        agentId: agent.agentId,
        queued: true,
        agentState: readAgentStateSnapshot(ctx, agent.agentId),
        inbox: ctx.agents.listInbox(agent.agentId),
      })
    }
    try {
      const runSend = () => runWithPromptLocale(requestLocale, () => agent.send(text, sendOpts))
      const turn = await (nextCallChain ? runWithAgentCallChain({ chain: nextCallChain }, runSend) : runSend())
      const agentState = readAgentStateSnapshot(ctx, agent.agentId)
      const active = isAgentStateActive(agentState.state)
      route.send(200, {
        agentId: agent.agentId,
        text: turn.text,
        steps: turn.steps,
        agentState,
        queued: Boolean(sendOpts.wait === false || active),
        inbox: ctx.agents.listInbox(agent.agentId),
      })
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  ctx.http.route('GET', '/api/agents/:id/inbox', async (route) => {
    const id = route.params.id
    if (!(await visibleSession(id))) return route.send(404, { error: 'unknown session' })
    route.send(200, { agentId: id, inbox: ctx.agents.listInbox(id) })
  })

  ctx.http.route('POST', '/api/agents/:id/inbox/drop', async (route) => {
    const id = route.params.id
    if (!(await requireManageableSession(id, route))) return
    await ctx.agents.create(id)
    const payload = ((await route.json().catch(() => null)) ?? {}) as { id?: string }
    const itemId = typeof payload.id === 'string' ? payload.id : ''
    if (!ctx.agents.dropInbox(id, itemId)) {
      return route.send(404, { error: 'unknown inbox item', agentId: id, inbox: ctx.agents.listInbox(id) })
    }
    route.send(200, { ok: true, agentId: id, inbox: ctx.agents.listInbox(id) })
  })

  ctx.http.route('POST', '/api/agents/:id/inbox/patch', async (route) => {
    const id = route.params.id
    if (!(await requireManageableSession(id, route))) return
    await ctx.agents.create(id)
    const payload = ((await route.json().catch(() => null)) ?? {}) as { id?: string; text?: string }
    const itemId = typeof payload.id === 'string' ? payload.id : ''
    const text = typeof payload.text === 'string' ? payload.text : ''
    if (!ctx.agents.patchInbox(id, itemId, text)) {
      return route.send(404, { error: 'unknown inbox item', agentId: id, inbox: ctx.agents.listInbox(id) })
    }
    route.send(200, { ok: true, agentId: id, inbox: ctx.agents.listInbox(id) })
  })

  ctx.http.route('POST', '/api/agents/:id/goal', async (route) => {
    const id = route.params.id
    if (!(await requireWritableSession(id, route))) return
    const payload = ((await route.json().catch(() => null)) ?? {}) as { action?: string }
    const action = payload.action
    if (action !== 'pause' && action !== 'resume' && action !== 'clear') {
      return route.send(400, { error: 'action must be pause, resume, or clear' })
    }
    try {
      const result = await ctx.agents.controlGoal(id, action)
      route.send(200, {
        ...result,
        agentState: readAgentStateSnapshot(ctx, id),
      })
    } catch (error) {
      if (error instanceof PipelineCycleError) {
        route.send(400, { error: error.message, code: error.code, cycle: error.cycle })
        return
      }
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agents/:id/review', async (route) => {
    const id = route.params.id
    if (getRuntimeCapabilities().isCloudMode && !currentAccountId().trim()) {
      return route.send(401, { error: 'authentication required' })
    }
    const record = await visibleSession(id)
    if (!record) {
      return route.send(404, { error: 'unknown session' })
    }
    let raw: unknown = {}
    try {
      const parsedBody = await route.json()
      if (parsedBody !== undefined && parsedBody !== null) raw = parsedBody
    } catch {
      raw = {}
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return route.send(400, { error: 'expected JSON object' })
    }
    const rawReviewedAt = (raw as { reviewedAt?: unknown }).reviewedAt
    let requestedTs = Date.now()
    if (rawReviewedAt !== undefined) {
      if (typeof rawReviewedAt !== 'number' || !Number.isFinite(rawReviewedAt) || rawReviewedAt <= 0) {
        return route.send(400, { error: 'invalid reviewedAt: expected positive number' })
      }
      requestedTs = Math.min(Math.floor(rawReviewedAt), Date.now() + 60_000)
    }
    const accountId = currentAccountId().trim() || 'local'
    const sessionsWithCursors = ctx.sessions as typeof ctx.sessions & {
      markReviewed?: (agentId: string, reviewedAt: number, accountId?: string) => Promise<number>
    }
    const saved =
      typeof sessionsWithCursors.markReviewed === 'function'
        ? await sessionsWithCursors.markReviewed(id, requestedTs, accountId)
        : requestedTs
    route.send(200, {
      ok: true,
      agentId: id,
      reviewedAt: saved,
      agentState: readAgentStateSnapshot(ctx, id, { config: record.config }),
    })
  })

  ctx.http.route('POST', '/api/agents/:id/cancel', async (route) => {
    const id = route.params.id
    if (!(await requireWritableSession(id, route))) return
    const dispatch = getAgentDispatchPort(ctx)
    if (dispatch?.isDistributed === true) {
      const cancelled = await dispatch.cancelSessionTurn?.(id)
      route.send(200, {
        ok: true,
        ...(typeof cancelled === 'boolean' ? { cancelled } : {}),
        agentState: readAgentStateSnapshot(ctx, id),
      })
      return
    }
    let cancelled = false
    if (typeof ctx.agents.cancelAgent === 'function') {
      cancelled = await ctx.agents.cancelAgent(id)
    } else {
      const agent = await ctx.agents.create(id)
      agent.cancel()
      cancelled = true
    }
    route.send(200, { ok: true, cancelled, agentState: readAgentStateSnapshot(ctx, id) })
  })

  ctx.http.route('POST', '/api/agents/:id/inbox/flush', async (route) => {
    const id = route.params.id
    if (!(await requireWritableSession(id, route))) {
      return
    }
    const requestLocale = resolveRoutePromptLocale(route.req?.headers)
    const agent = await ctx.agents.create(id)
    chat.syncRuntimeLlm?.()
    try {
      const result = await runWithPromptLocale(requestLocale, () => agent.flush({ wait: false }))
      route.send(200, {
        agentId: id,
        flushed: result.flushed,
        inbox: ctx.agents.listInbox(id),
      })
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agents/:id/inbox/steer', async (route) => {
    const id = route.params.id
    if (!(await requireWritableSession(id, route))) {
      return
    }
    const requestLocale = resolveRoutePromptLocale(route.req?.headers)
    const agent = await ctx.agents.create(id)
    chat.syncRuntimeLlm?.()
    const payload = ((await route.json().catch(() => null)) ?? {}) as { id?: string }
    const itemId = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : undefined
    const wasBusy = ctx.agents.isBusy(id)
    const steered = runWithPromptLocale(requestLocale, () => ctx.agents.steerInbox(id, itemId))
    if (!steered && itemId) {
      return route.send(404, { error: 'unknown inbox item', agentId: id, inbox: ctx.agents.listInbox(id) })
    }
    // 空闲时 steerInbox 已启动消费；仅在尚未进入运行态且队列非空时补一次 flush，
    // 避免空闲且有 ≥2 条 wake 时把刚启动的第一回合（Turn A）立刻 abort 掉。
    if (steered && !wasBusy && !ctx.agents.isBusy(id) && ctx.agents.listInbox(id).length > 0) {
      await runWithPromptLocale(requestLocale, () => agent.flush({ wait: false })).catch(() => undefined)
    }
    route.send(200, {
      ok: true,
      steered,
      agentId: id,
      inbox: ctx.agents.listInbox(id),
    })
  })

  async function normalizeLocalPath(target: string): Promise<string> {
    const abs = resolve(target)
    try {
      return await realpath(abs)
    } catch {
      return abs
    }
  }

  async function assertBoundWorktreePath(
    rawWorktreePath: string,
    route: { send(status: number, body: unknown): void },
  ): Promise<string | null> {
    if (!getRuntimePolicy().allowHostPathBinding) {
      route.send(403, { error: 'host path binding disabled' })
      return null
    }
    const trimmed = String(rawWorktreePath ?? '').trim()
    if (!trimmed || !isAbsolute(trimmed)) {
      route.send(400, { error: 'worktreePath must be an absolute path' })
      return null
    }
    const targetAbs = resolve(trimmed)
    const targetReal = await normalizeLocalPath(trimmed)
    const items = await liveSessionItemsAsync(ctx, await ctx.sessions.listSummaries())
    for (const item of items) {
      const p = item.project?.path?.trim()
      if (!p || !isAbsolute(p)) continue
      const pAbs = resolve(p)
      if (pAbs === targetAbs) return trimmed
      const pReal = await normalizeLocalPath(p)
      if (pReal === targetReal) return trimmed
    }
    route.send(403, { error: 'worktree path is not bound to any visible session' })
    return null
  }

  ctx.http.route('GET', '/api/worktrees/branches', async (route) => {
    const rawPath = route.query.get('worktreePath') ?? ''
    const validatedPath = await assertBoundWorktreePath(rawPath, route)
    if (!validatedPath) return
    const repoRoot = route.query.get('repoRoot')?.trim() || undefined
    const branch = route.query.get('branch')?.trim() || undefined
    try {
      const result = await listGitWorktreeTargetCandidates({
        worktreePath: validatedPath,
        ...(repoRoot && isAbsolute(repoRoot) ? { repoRoot } : {}),
        ...(branch ? { branch } : {}),
      })
      route.send(200, { ok: true, ...result })
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/worktrees/base', async (route) => {
    const payload = ((await route.json().catch(() => null)) ?? null) as {
      worktreePath?: unknown
      repoRoot?: unknown
      branch?: unknown
      targetBranch?: unknown
    } | null
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return route.send(400, { error: 'expected JSON object' })
    }
    const rawPath = typeof payload.worktreePath === 'string' ? payload.worktreePath : ''
    const validatedPath = await assertBoundWorktreePath(rawPath, route)
    if (!validatedPath) return
    const repoRoot = typeof payload.repoRoot === 'string' && isAbsolute(payload.repoRoot.trim())
      ? payload.repoRoot.trim()
      : undefined
    const branch = typeof payload.branch === 'string' && payload.branch.trim()
      ? payload.branch.trim()
      : undefined
    if (payload.targetBranch !== null && typeof payload.targetBranch !== 'string') {
      return route.send(400, { error: 'targetBranch must be a string or null' })
    }
    try {
      const snapshot = await setGitWorktreeTargetBranch({
        worktreePath: validatedPath,
        ...(repoRoot ? { repoRoot } : {}),
        ...(branch ? { branch } : {}),
        targetBranch: payload.targetBranch,
      })
      route.send(200, { ok: true, ...snapshot })
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/worktrees/refresh', async (route) => {
    const payload = ((await route.json().catch(() => null)) ?? null) as {
      worktreePath?: unknown
      repoRoot?: unknown
      branch?: unknown
    } | null
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return route.send(400, { error: 'expected JSON object' })
    }
    const rawPath = typeof payload.worktreePath === 'string' ? payload.worktreePath : ''
    const validatedPath = await assertBoundWorktreePath(rawPath, route)
    if (!validatedPath) return
    const repoRoot = typeof payload.repoRoot === 'string' && isAbsolute(payload.repoRoot.trim())
      ? payload.repoRoot.trim()
      : undefined
    const branch = typeof payload.branch === 'string' && payload.branch.trim()
      ? payload.branch.trim()
      : undefined
    try {
      const snapshot = await refreshGitWorktreeStatus({
        worktreePath: validatedPath,
        ...(repoRoot ? { repoRoot } : {}),
        ...(branch ? { branch } : {}),
      })
      route.send(200, { ok: true, ...snapshot })
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/chat', async (route) => {
    await chat.activateAccount()
    let raw: unknown
    try {
      raw = await route.json()
    } catch {
      return route.send(400, { error: 'invalid JSON body' })
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return route.send(400, { error: 'expected JSON object' })
    }
    const payload = raw as {
      messages?: ChatMessage[]
      agentId?: string
      text?: string
      locale?: string
    }
    const targetAgentId = payload?.agentId
    if (targetAgentId && !(await requireManageableSession(targetAgentId, route))) {
      return
    }
    const requestLocale = resolveRoutePromptLocale(route.req?.headers, payload?.locale)
    const messages = Array.isArray(payload?.messages)
      ? payload.messages
      : [{ role: 'user' as const, content: payload.text ?? '' }]
    try {
      route.send(
        200,
        await runWithPromptLocale(requestLocale, () =>
          chat.complete(messages, targetAgentId, requestLocale ? { locale: requestLocale } : undefined),
        ),
      )
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  return { visibleSession }
}
