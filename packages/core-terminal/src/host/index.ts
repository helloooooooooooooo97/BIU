import type { IncomingMessage } from 'node:http'
import type { Context } from 'cordis'
import type { WebSocket } from 'ws'
import '@biu/host-http'
import { getAccountPort, getCloudBridgePort, getMcpPort } from '@biu/host-runtime/ports'
import { currentAccountId, runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { buildTerminalAgentHandoff } from '@biu/host-sessions/acp'
import type { SessionConfig, SessionEvent } from '@biu/types/session'
import {
  type CreateTerminalSessionRequest,
  type RestartTerminalSessionRequest,
  type TerminalClientFrame,
  type TerminalServerFrame,
  type TerminalStatusResponse,
  type UpdateTerminalSessionRequest,
} from '../shared/index.ts'
import {
  requestBearerToken,
  resolveBiuCliTarget,
  resolveValidatedWorkspaceId,
  type BiuCliTargetDeps,
} from './biu-cli-target.ts'
import {
  TerminalCliSyncManager,
  type CliSyncSessionEventInput,
  type CliTranscriptSyncSink,
  type IngestCliHookInput,
} from './cli-transcript-sync.ts'
import {
  TerminalPtyPool,
  type TerminalAgentResumeExtras,
  type TerminalPtyPoolOptions,
  type TerminalSessionSpawnExtras,
} from './pty-pool.ts'
import { resolveDefaultShell, type TerminalBiuCliTarget, type TerminalMcpEndpoint } from './shell-env.ts'

export const name = 'core-terminal'
export const inject = ['http'] as const

export interface TerminalAgentResumeInput {
  agentId: string
  cliId?: string
  workspaceId?: string
  mcpAttached: boolean
  request: IncomingMessage
}

export interface TerminalAgentResumeResult {
  remoteSessionId?: string
  handoffText?: string
}

/** CLI ids that run an external agent whose transcript is mirrored into the bound BIU agent. */
function isExternalCliId(cliId?: string): boolean {
  const normalized = cliId?.trim().toLowerCase()
  return Boolean(normalized) && normalized !== 'biu'
}

export interface CoreTerminalHostConfig extends TerminalPtyPoolOptions {
  /** 可选：注入自定义 CLI sidecar 转录同步管理器（测试用）；默认基于 sessions 服务创建。 */
  cliSyncManager?: TerminalCliSyncManager
  /** 可选：默认管理器的构造参数（pollIntervalMs / homeDir / maxToolDetailChars）。 */
  cliSyncOptions?: ConstructorParameters<typeof TerminalCliSyncManager>[1]
  /** 测试可覆盖桌面端能力判断 */
  allowDesktopOverride?: () => boolean
  /** 可选：覆盖本地 BIU MCP endpoint 解析（默认读取 McpPort.getLocalEndpointAsync） */
  resolveMcpEndpoint?: (workspaceId?: string) => Promise<TerminalMcpEndpoint | null>
  /**
   * 可选：覆盖 BIU CLI 目标解析（默认：本机空间 → 本机 host + 请求者会话 token；
   * 关联云端空间 → desktop-cloud-link 中的云端 origin + 云端 token）。结果只注入 PTY env。
   */
  resolveBiuCliTarget?: (request: IncomingMessage, workspaceId?: string) => Promise<TerminalBiuCliTarget | null>
  /** 可选：覆盖 Agent 会话恢复/交接上下文解析（默认通过 sessions 服务与 buildTerminalAgentHandoff 解析） */
  resolveAgentResume?: (input: TerminalAgentResumeInput) => Promise<TerminalAgentResumeResult | null>
}

interface SessionsLookupService {
  get?: (id: string) => Promise<{ config?: SessionConfig; events?: readonly SessionEvent[] } | undefined>
  append?: (id: string, event: CliSyncSessionEventInput) => Promise<{ seq?: number } | void>
  patchConfig?: (id: string, patch: Partial<SessionConfig>) => Promise<unknown>
  registerExternalBusyProvider?: (provider: (agentId: string) => boolean) => () => void
}

interface AgentLoopLookupService {
  disposeAcpSession?: (agentId: string) => boolean | void
}

function sendWsFrame(socket: WebSocket, frame: TerminalServerFrame): void {
  if (socket.readyState !== socket.OPEN) return
  try {
    socket.send(JSON.stringify(frame))
  } catch {
    /* ignore broken socket */
  }
}

function parseQuerySessionId(request: IncomingMessage): string {
  try {
    const url = new URL(request.url ?? '', 'http://localhost')
    return url.searchParams.get('id')?.trim() ?? ''
  } catch {
    return ''
  }
}

function extractWorkspaceId(request: IncomingMessage, bodyWorkspaceId?: string): string | undefined {
  // The `x-biu-workspace-id` header is set by the shell to the real active workspace; a body value
  // from older/buggy clients may be a stale placeholder (e.g. "default"), so the header wins.
  const rawHeader = request.headers?.['x-biu-workspace-id']
  const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  const trimmed = typeof headerValue === 'string' ? headerValue.trim() : ''
  if (trimmed) return trimmed
  const fromBody = typeof bodyWorkspaceId === 'string' ? bodyWorkspaceId.trim() : ''
  return fromBody || undefined
}

function pickString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function apply(ctx: Context, config?: CoreTerminalHostConfig) {
  const isDesktopAllowed = () =>
    config?.allowDesktopOverride ? config.allowDesktopOverride() : getRuntimeCapabilities().allowLocalDiskState

  const resolveLocalMcpEndpoint = async (workspaceId?: string): Promise<TerminalMcpEndpoint | null> => {
    try {
      if (config?.resolveMcpEndpoint) {
        return (await config.resolveMcpEndpoint(workspaceId)) ?? null
      }
      return (await getMcpPort(ctx)?.getLocalEndpointAsync?.(workspaceId)) ?? null
    } catch {
      return null
    }
  }

  let readyPort: number | undefined
  ctx.on?.('http/ready', (event: { port?: number }) => {
    if (typeof event?.port === 'number' && event.port > 0) readyPort = event.port
  })

  const buildCliTargetDeps = (): BiuCliTargetDeps => {
    const store = getAccountPort(ctx)?.store
    return {
      accountByToken: store?.accountByTokenAsync ? (token) => store.accountByTokenAsync!(token) : undefined,
      cloudBridge: getCloudBridgePort(ctx) ?? null,
      activeWorkspaceId: (accountId) =>
        accountId && store?.activeWorkspaceIdAsync
          ? runWithAccount(accountId, () => store.activeWorkspaceIdAsync!())
          : (store?.peekActiveWorkspaceId?.() ?? null),
      isMember: store?.isMemberAsync ? (accountId, wsId) => store.isMemberAsync!(accountId, wsId) : undefined,
      localPort: () => readyPort,
    }
  }

  const resolveCliTarget = async (request: IncomingMessage, workspaceId?: string): Promise<TerminalBiuCliTarget | null> => {
    try {
      if (config?.resolveBiuCliTarget) return (await config.resolveBiuCliTarget(request, workspaceId)) ?? null
      return await resolveBiuCliTarget(request, workspaceId, buildCliTargetDeps())
    } catch {
      return null
    }
  }

  const resolveRequestAccountId = async (request: IncomingMessage): Promise<string> => {
    const scoped = currentAccountId().trim()
    if (scoped) return scoped
    const token = requestBearerToken(request)
    const store = getAccountPort(ctx)?.store
    if (!token || !store?.accountByTokenAsync) return ''
    try {
      return (await store.accountByTokenAsync(token))?.id?.trim() ?? ''
    } catch {
      return ''
    }
  }

  const disposeActiveAcpSession = (agentId: string): void => {
    try {
      const agentLoop = (ctx as unknown as { get?: (name: string) => unknown }).get?.('agentLoop') as
        | AgentLoopLookupService
        | undefined
      agentLoop?.disposeAcpSession?.(agentId)
    } catch {
      /* ignore */
    }
  }

  const resolveAgentResume = async (
    request: IncomingMessage,
    agentId: string | undefined,
    cliId: string | undefined,
    workspaceId: string | undefined,
    mcpAttached: boolean,
  ): Promise<TerminalAgentResumeExtras | null> => {
    const cleanAgentId = agentId?.trim()
    const normalizedCliId = cliId?.trim().toLowerCase()
    if (!cleanAgentId || normalizedCliId === 'biu') return null

    let result: TerminalAgentResumeResult | null = null
    try {
      if (config?.resolveAgentResume) {
        result =
          (await config.resolveAgentResume({
            agentId: cleanAgentId,
            cliId,
            workspaceId,
            mcpAttached,
            request,
          })) ?? null
      } else {
        const sessions = (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessions') as
          | SessionsLookupService
          | undefined
        if (sessions?.get) {
          const accountId = await resolveRequestAccountId(request)
          const record = await runWithAccount(accountId, () =>
            runWithRequestWorkspace(workspaceId ?? '', () => sessions.get!(cleanAgentId)),
          )
          result = buildTerminalAgentHandoff(record, cliId, { biuMcpAttached: mcpAttached })
        }
      }
    } catch {
      result = null
    }

    if (result?.remoteSessionId?.trim()) {
      disposeActiveAcpSession(cleanAgentId)
    }

    return {
      agentId: cleanAgentId,
      ...(result?.remoteSessionId ? { remoteSessionId: result.remoteSessionId } : {}),
      ...(result?.handoffText ? { handoffText: result.handoffText } : {}),
    }
  }

  const resolveSpawnExtras = async (
    request: IncomingMessage,
    requestedWorkspaceId?: string,
    agentId?: string,
    cliId?: string,
  ): Promise<TerminalSessionSpawnExtras & { workspaceId?: string; accountId?: string }> => {
    // Drop non-member / stale ids (e.g. a legacy "default") before they reach MCP or the PTY env.
    const workspaceId = await resolveValidatedWorkspaceId(request, requestedWorkspaceId, buildCliTargetDeps())
    const [mcpEndpoint, biuCli] = await Promise.all([resolveLocalMcpEndpoint(workspaceId), resolveCliTarget(request, workspaceId)])
    const mcpAttached = Boolean(mcpEndpoint?.url?.trim() && mcpEndpoint?.token?.trim())
    const agentResume = await resolveAgentResume(request, agentId, cliId, workspaceId, mcpAttached)
    const accountId = await resolveRequestAccountId(request)
    return { mcpEndpoint, biuCli, agentResume, workspaceId, accountId }
  }

  const lookupSessions = (): SessionsLookupService | undefined =>
    (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessions') as SessionsLookupService | undefined

  const runInScope = <T>(scope: { accountId?: string; workspaceId?: string }, fn: () => Promise<T>): Promise<T> =>
    runWithAccount(scope.accountId ?? '', () => runWithRequestWorkspace(scope.workspaceId ?? '', fn))

  const cliSyncSink: CliTranscriptSyncSink = {
    async getSession(agentId, scope) {
      const sessions = lookupSessions()
      if (!sessions?.get) return null
      return (await runInScope(scope, () => sessions.get!(agentId))) ?? null
    },
    async appendEvent(agentId, event, scope) {
      const sessions = lookupSessions()
      if (!sessions?.append) return undefined
      return runInScope(scope, async () => (await sessions.append!(agentId, event)) ?? undefined)
    },
    async patchConfig(agentId, patch, scope) {
      const sessions = lookupSessions()
      if (!sessions?.patchConfig) return
      await runInScope(scope, async () => {
        await sessions.patchConfig!(agentId, patch)
      })
    },
    emitAgentStatus(agentId, status, scope, step) {
      try {
        runWithAccount(scope.accountId ?? '', () =>
          runWithRequestWorkspace(scope.workspaceId ?? '', () => {
            ;(ctx as unknown as { emit?: (event: string, payload: unknown) => void }).emit?.('agent/status', {
              agentId,
              status,
              ...(typeof step === 'number' ? { step } : {}),
            })
          }),
        )
      } catch {
        /* best-effort status broadcast */
      }
    },
  }
  const syncManager = config?.cliSyncManager ?? new TerminalCliSyncManager(cliSyncSink, config?.cliSyncOptions)
  const externalBusyProvider = (agentId: string): boolean => syncManager.isAgentBusy(agentId)

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessions' as never], (inner) => {
      const sessions = (inner as unknown as { sessions?: SessionsLookupService }).sessions
      const unregister = sessions?.registerExternalBusyProvider?.(externalBusyProvider)
      if (!unregister) return
      if (typeof inner.effect === 'function') {
        inner.effect(() => unregister, 'core-terminal.external-busy')
      } else {
        return unregister
      }
    })
  }

  const pool = new TerminalPtyPool({
    ...config,
    onSessionExit: (sessionId) => {
      void syncManager.flushAndUnregister(sessionId).catch(() => undefined)
      config?.onSessionExit?.(sessionId)
    },
  })

  const registerCliSync = (
    session: { id: string; cwd: string; cliId?: string },
    agentId: string | undefined,
    cliId: string | undefined,
    extras: TerminalSessionSpawnExtras & { workspaceId?: string; accountId?: string },
  ): void => {
    const cleanAgentId = agentId?.trim()
    const effectiveCliId = (cliId ?? session.cliId)?.trim()
    if (!cleanAgentId || !effectiveCliId || !isExternalCliId(effectiveCliId)) return
    try {
      syncManager.registerTerminal({
        terminalSessionId: session.id,
        agentId: cleanAgentId,
        cliId: effectiveCliId,
        cwd: session.cwd,
        workspaceId: extras.workspaceId,
        accountId: extras.accountId,
        initialRemoteSessionId: extras.agentResume?.remoteSessionId,
      })
    } catch {
      /* sync is best-effort; never block terminal creation */
    }
  }
  const routeOpts = { scope: 'host' as const }

  ctx.effect(() => {
    const unregisterFallback =
      typeof ctx.inject !== 'function'
        ? lookupSessions()?.registerExternalBusyProvider?.(externalBusyProvider)
        : undefined
    return () => {
      unregisterFallback?.()
      pool.destroyAll()
      syncManager.disposeAll()
    }
  }, 'core-terminal.cleanup')

  ctx.http.route(
    'GET',
    '/api/terminal/status',
    (rc) => {
      const supported = isDesktopAllowed()
      const defaultShell = supported ? resolveDefaultShell().file : ''
      const payload: TerminalStatusResponse = {
        supported,
        platform: process.platform,
        defaultShell,
        activeCount: supported ? pool.activeCount : 0,
        maxSessions: pool.maxSessions,
      }
      rc.send(200, payload)
    },
    routeOpts,
  )

  ctx.http.route(
    'GET',
    '/api/terminal/sessions',
    (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      rc.send(200, { sessions: pool.list() })
    },
    routeOpts,
  )

  ctx.http.route(
    'POST',
    '/api/terminal/sessions',
    async (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      let body: CreateTerminalSessionRequest = {}
      try {
        body = (await rc.json<CreateTerminalSessionRequest>()) ?? {}
      } catch {
        body = {}
      }
      try {
        const workspaceId = extractWorkspaceId(rc.req, body.workspaceId)
        const extras = await resolveSpawnExtras(rc.req, workspaceId, body.agentId, body.cliId)
        const existedBefore = body.id ? Boolean(pool.get(body.id.trim())) : false
        const session = pool.createOrGet(body, extras)
        if (!existedBefore) registerCliSync(session, body.agentId, body.cliId ?? session.cliId, extras)
        rc.send(200, { session })
      } catch (err) {
        rc.send(500, {
          error: 'terminal_spawn_failed',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    },
    routeOpts,
  )

  ctx.http.route(
    'PATCH',
    '/api/terminal/sessions/:id',
    async (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      const id = decodeURIComponent(rc.params.id ?? '').trim()
      if (!id) {
        rc.send(400, { error: 'missing_session_id' })
        return
      }
      let body: UpdateTerminalSessionRequest = {}
      try {
        body = (await rc.json<UpdateTerminalSessionRequest>()) ?? {}
      } catch {
        body = {}
      }
      if (typeof body.title !== 'string' || !body.title.trim()) {
        rc.send(400, { error: 'invalid_title' })
        return
      }
      const updated = pool.rename(id, body.title, body.titleLocked ?? true)
      if (!updated) {
        rc.send(404, { error: 'terminal_not_found' })
        return
      }
      rc.send(200, { session: updated })
    },
    routeOpts,
  )

  ctx.http.route(
    'POST',
    '/api/terminal/sessions/:id/restart',
    async (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      const id = decodeURIComponent(rc.params.id ?? '').trim()
      if (!id) {
        rc.send(400, { error: 'missing_session_id' })
        return
      }
      let body: RestartTerminalSessionRequest = {}
      try {
        body = (await rc.json<RestartTerminalSessionRequest>()) ?? {}
      } catch {
        body = {}
      }
      try {
        const workspaceId = extractWorkspaceId(rc.req, body.workspaceId)
        const effectiveCliId = body.cliId !== undefined ? body.cliId : pool.get(id)?.cliId
        // The previous CLI process is gone after restart: flush its final turns first so the
        // resume lookup below sees the freshest remoteSessionId, then re-register.
        await syncManager.flushAndUnregister(id).catch(() => undefined)
        const extras = await resolveSpawnExtras(rc.req, workspaceId, body.agentId, effectiveCliId)
        const restarted = pool.restart(id, body, extras)
        if (!restarted) {
          rc.send(404, { error: 'terminal_not_found' })
          return
        }
        registerCliSync(restarted, body.agentId, effectiveCliId, extras)
        rc.send(200, { session: restarted })
      } catch (err) {
        rc.send(500, {
          error: 'terminal_restart_failed',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    },
    routeOpts,
  )

  ctx.http.route(
    'DELETE',
    '/api/terminal/sessions/:id',
    async (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      const id = decodeURIComponent(rc.params.id ?? '').trim()
      if (!id) {
        rc.send(400, { error: 'missing_session_id' })
        return
      }
      // Closing a tab must never lose the final CLI turns: flush the sidecar sync before killing the PTY.
      await syncManager.flushAndUnregister(id).catch(() => undefined)
      const removed = pool.destroy(id)
      rc.send(200, { ok: true, removed })
    },
    routeOpts,
  )

  ctx.http.route(
    'POST',
    '/api/terminal/cli-sync',
    async (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      const accountId = await resolveRequestAccountId(rc.req)
      if (!accountId && getAccountPort(ctx)?.store?.accountByTokenAsync) {
        rc.send(401, { error: 'unauthorized' })
        return
      }
      let body: Partial<IngestCliHookInput> = {}
      try {
        body = (await rc.json<Partial<IngestCliHookInput>>()) ?? {}
      } catch {
        body = {}
      }
      if (!body || typeof body !== 'object') body = {}
      try {
        const workspaceId = await resolveValidatedWorkspaceId(
          rc.req,
          extractWorkspaceId(rc.req, body.workspaceId),
          buildCliTargetDeps(),
        )
        const result = await syncManager.ingestHook({
          agentId: pickString(body.agentId),
          terminalSessionId: pickString(body.terminalSessionId),
          cliId: pickString(body.cliId),
          remoteSessionId: pickString(body.remoteSessionId),
          transcriptPath: pickString(body.transcriptPath),
          cwd: pickString(body.cwd),
          event: pickString(body.event),
          workspaceId,
          accountId: accountId || undefined,
        })
        rc.send(200, result)
      } catch (err) {
        rc.send(500, {
          error: 'terminal_cli_sync_failed',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    },
    routeOpts,
  )

  ctx.http.ws('/ws/terminal', (socket, request) => {
    if (!isDesktopAllowed()) {
      socket.close(4403, 'terminal_desktop_only')
      return
    }
    const sessionId = parseQuerySessionId(request)
    if (!sessionId) {
      socket.close(4400, 'missing_session_id')
      return
    }
    const attached = pool.attach(sessionId, (event) => {
      if (event.type === 'output') {
        sendWsFrame(socket, { type: 'output', data: event.data })
      } else if (event.type === 'title') {
        sendWsFrame(socket, { type: 'title', title: event.title })
      } else if (event.type === 'exit') {
        sendWsFrame(socket, { type: 'exit', exitCode: event.exitCode, signal: event.signal })
      }
    })
    if (!attached) {
      socket.close(4404, 'terminal_not_found')
      return
    }

    sendWsFrame(socket, { type: 'ready', session: attached.session })
    if (attached.replay) {
      sendWsFrame(socket, { type: 'replay', data: attached.replay })
    }
    if (attached.session.exited) {
      sendWsFrame(socket, { type: 'exit', exitCode: attached.session.exitCode ?? 0 })
    }

    socket.on('message', (raw) => {
      let frame: TerminalClientFrame | null = null
      try {
        const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
        frame = JSON.parse(text) as TerminalClientFrame
      } catch {
        return
      }
      if (!frame || typeof frame !== 'object') return
      if (frame.type === 'input' && typeof frame.data === 'string') {
        pool.write(sessionId, frame.data)
      } else if (frame.type === 'resize') {
        pool.resize(sessionId, frame.cols, frame.rows)
      } else if (frame.type === 'ping') {
        sendWsFrame(socket, { type: 'pong', ts: frame.ts })
      }
    })

    socket.on('close', () => {
      attached.detach()
    })
  })
}

export {
  TerminalPtyPool,
  ensureSpawnHelperExecutable,
  type TerminalAgentResumeExtras,
  type TerminalSessionSpawnExtras,
} from './pty-pool.ts'
export { requestBearerToken, resolveBiuCliTarget, type BiuCliTargetDeps } from './biu-cli-target.ts'
export {
  TerminalCliSyncManager,
  type CliTranscriptSyncSink,
  type IngestCliHookInput,
  type IngestCliHookResult,
  type RegisterTerminalSyncInput,
} from './cli-transcript-sync.ts'
export {
  BIU_CLI_ENV_KEYS,
  buildBiuCliEnv,
  buildBiuTerminalContextEnv,
  buildBiuMcpEnv,
  buildTerminalEnv,
  resolveDefaultShell,
  normalizeBiuHostUrl,
  resolveSafeCwd,
  type TerminalBiuCliTarget,
  type TerminalMcpEndpoint,
} from './shell-env.ts'
