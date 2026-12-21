import { realpathSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Context } from 'cordis'
import type { WebSocket } from 'ws'
import '@biu/host-http'
import { getAccountPort, getCloudBridgePort, getMcpPort } from '@biu/host-runtime/ports'
import { currentAccountId, runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { buildTerminalAgentHandoff, findAcpRemoteSessionForCli } from '@biu/host-sessions/handoff'
import type { AgentRuntimeAdapter, RuntimeCapabilities } from '@biu/types/agent-loop'
import {
  isAgentStateActive,
  type AgentTerminalEngineBinding,
  type HostAgentStateSnapshot,
  type SessionConfig,
  type SessionEvent,
  type SessionRuntime,
} from '@biu/types/session'
import {
  TERMINAL_WS_BIN_TAG_OUTPUT,
  TERMINAL_WS_BIN_TAG_REPLAY,
  TERMINAL_WS_BIN_TAG_SNAPSHOT,
  findTerminalCliLauncher,
  normalizeTerminalCliId,
  type CreateTerminalSessionRequest,
  type RestartTerminalSessionRequest,
  type TerminalClientFrame,
  type TerminalServerFrame,
  type TerminalStatusResponse,
  type UpdateTerminalSessionRequest,
} from '../shared/index.ts'
import { isInstallTerminalTitle, resolveInteractiveCliCommand } from '../shared/cli-launchers.ts'
import {
  requestBearerToken,
  resolveBiuCliTarget,
  resolveValidatedWorkspaceId,
  type BiuCliTargetDeps,
} from './biu-cli-target.ts'
import {
  TerminalCliMessageBridge,
  type ExternalCliBinding,
  type ExternalCliMessageBridgeDeps,
  type ExternalCliTurnDelivery,
} from './cli-message-bridge.ts'
import {
  TerminalCliSyncManager,
  normalizeSyncCliId,
  type CliSyncSessionEventInput,
  type CliTranscriptSyncSink,
  type IngestCliHookInput,
} from './cli-transcript-sync.ts'
import {
  PersistentTerminalPool,
  type PersistentTerminalPoolOptions,
} from './pty-daemon-client.ts'
import {
  isExecutableOnPath,
  type TerminalAgentResumeExtras,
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

export interface CoreTerminalHostConfig extends PersistentTerminalPoolOptions {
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
  /** 可选：自定义 CLI 消息桥接时序配置（测试用）。 */
  cliBridgeOptions?: Partial<
    Pick<
      ExternalCliMessageBridgeDeps,
      'submitDelayMs' | 'userInputBackoffMs' | 'busyPollMs' | 'fireSpacingMs' | 'waitTimeoutMs'
    >
  >
  /** 可选：覆盖 Agent 会话恢复/交接上下文解析（默认通过 sessions 服务与 buildTerminalAgentHandoff 解析） */
  resolveAgentResume?: (input: TerminalAgentResumeInput) => Promise<TerminalAgentResumeResult | null>
}

export const TERMINAL_CLI_RUNTIME_CAPABILITIES: RuntimeCapabilities = {
  supportsMidTurnSteer: false,
  supportsGoalAutoContinue: false,
  supportsCloudDistributed: false,
  supportsPrePostStepHooks: false,
  supportsLiveUiContext: false,
  ownsExternalQueue: true,
}

interface AgentsLookupService {
  registerRuntimeAdapter?: (adapter: AgentRuntimeAdapter) => () => void
}

interface AgentStateLookupService {
  reportTerminalState?: (
    agentId: string,
    report: {
      working?: boolean
      waiting?: boolean
      step?: number
      exitCode?: number
      clearBinding?: boolean
      scope?: { accountId?: string; workspaceId?: string }
    },
  ) => void
  setTerminalBinding?: (
    agentId: string,
    binding: AgentTerminalEngineBinding | null,
    scope?: { accountId?: string; workspaceId?: string },
  ) => void
}

interface EngineCoordinatorLookupService {
  registerTerminalProvisioner?: (provisioner: {
    provision(input: {
      agentId: string
      cliId: string
      cwd?: string
      terminalSessionId?: string
      title?: string
      workspaceId?: string
      accountId?: string
      request?: unknown
    }): Promise<{
      id: string
      cliId?: string
      agentId?: string
      title?: string
      cwd?: string
      exited?: boolean
    }>
    getBoundSession(agentId: string): {
      id: string
      cliId?: string
      agentId?: string
      title?: string
      cwd?: string
      exited?: boolean
    } | null
  }) => () => void
}

interface SessionsLookupService {
  get?: (id: string) => Promise<{ config?: SessionConfig; events?: readonly SessionEvent[] } | undefined>
  peek?: (id: string) => { config?: SessionConfig } | undefined
  peekSummary?: (id: string) => { config?: SessionConfig } | null | undefined
  append?: (id: string, event: CliSyncSessionEventInput) => Promise<{ seq?: number } | void>
  patchConfig?: (id: string, patch: Partial<SessionConfig>) => Promise<unknown>
  inWorkspaceAsync?: (id: string) => Promise<boolean>
}

interface AcpRuntimeLookupService {
  disposeSession?: (agentId: string) => boolean | void
}

interface AgentLoopLookupService {
  disposeAcpSession?: (agentId: string) => boolean | void
}

export {
  TERMINAL_WS_BIN_TAG_OUTPUT,
  TERMINAL_WS_BIN_TAG_REPLAY,
  TERMINAL_WS_BIN_TAG_SNAPSHOT,
}

export function encodeTerminalBinaryFrame(tag: number, data: string): Buffer {
  const byteLength = Buffer.byteLength(data, 'utf8')
  const buf = Buffer.allocUnsafe(1 + byteLength)
  buf[0] = tag & 0xff
  if (byteLength > 0) {
    buf.write(data, 1, byteLength, 'utf8')
  }
  return buf
}

function sendWsFrame(socket: WebSocket, frame: TerminalServerFrame): void {
  if (socket.readyState !== socket.OPEN) return
  try {
    socket.send(JSON.stringify(frame))
  } catch {
    /* ignore broken socket */
  }
}

function sendWsBinaryFrame(socket: WebSocket, tag: number, data: string): void {
  if (socket.readyState !== socket.OPEN) return
  try {
    socket.send(encodeTerminalBinaryFrame(tag, data))
  } catch {
    /* ignore broken socket */
  }
}

function parseWsQueryParams(request: IncomingMessage): {
  sessionId: string
  binaryMode: boolean
  initialVisible: boolean
} {
  try {
    const url = new URL(request.url ?? '', 'http://localhost')
    const sessionId = url.searchParams.get('id')?.trim() ?? ''
    const binaryMode = url.searchParams.get('bin') === '1'
    const initialVisible = url.searchParams.get('visible') !== '0'
    return { sessionId, binaryMode, initialVisible }
  } catch {
    return { sessionId: '', binaryMode: false, initialVisible: true }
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

function canonicalizePathForContainment(rawPath: string): string {
  const abs = resolve(rawPath)
  try {
    return realpathSync(abs)
  } catch {
    let current = abs
    const tail: string[] = []
    for (;;) {
      const parent = dirname(current)
      if (parent === current) return abs
      tail.unshift(basename(current))
      current = parent
      try {
        return join(realpathSync(current), ...tail)
      } catch {
        /* walk up to deepest existing ancestor */
      }
    }
  }
}

function expectedTranscriptRootsForProvider(cliId: string | undefined, homeDir: string): string[] | null {
  const claudeRoot = join(homeDir, '.claude', 'projects')
  const codexRoots = [join(homeDir, '.codex', 'sessions')]
  const envCodexHome = process.env.CODEX_HOME?.trim()
  if (homeDir === homedir() && envCodexHome) {
    codexRoots.push(join(envCodexHome, 'sessions'))
  }
  const geminiRoot = join(homeDir, '.gemini')

  if (!cliId?.trim()) {
    return [claudeRoot, ...codexRoots, geminiRoot]
  }
  const provider = normalizeSyncCliId(cliId)
  if (!provider) return null
  if (provider === 'claude') return [claudeRoot]
  if (provider === 'codex') return codexRoots
  return [geminiRoot]
}

export function validateCliSyncTranscriptPath(
  rawPath: string,
  cliId: string | undefined,
  homeDir: string = homedir(),
): string | null {
  const trimmed = rawPath.trim()
  if (!trimmed) return null
  const roots = expectedTranscriptRootsForProvider(cliId, homeDir)
  if (!roots || roots.length === 0) return null
  const canonicalTarget = canonicalizePathForContainment(trimmed)
  for (const root of roots) {
    const canonicalRoot = canonicalizePathForContainment(root)
    const rel = relative(canonicalRoot, canonicalTarget)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return canonicalTarget
    }
  }
  return null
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
      const acpRuntime = (ctx as unknown as { get?: (name: string) => unknown }).get?.('acpRuntime') as
        | AcpRuntimeLookupService
        | undefined
      if (acpRuntime?.disposeSession) {
        acpRuntime.disposeSession(agentId)
        return
      }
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
    theme?: 'light' | 'dark',
  ): Promise<TerminalSessionSpawnExtras & { workspaceId?: string; accountId?: string }> => {
    // Drop non-member / stale ids (e.g. a legacy "default") before they reach MCP or the PTY env.
    const workspaceId = await resolveValidatedWorkspaceId(request, requestedWorkspaceId, buildCliTargetDeps())
    const [mcpEndpoint, biuCli] = await Promise.all([resolveLocalMcpEndpoint(workspaceId), resolveCliTarget(request, workspaceId)])
    const mcpAttached = Boolean(mcpEndpoint?.url?.trim() && mcpEndpoint?.token?.trim())
    const agentResume = await resolveAgentResume(request, agentId, cliId, workspaceId, mcpAttached)
    const accountId = await resolveRequestAccountId(request)
    const themeEnv: Record<string, string> | undefined =
      theme === 'light'
        ? { BIU_THEME: 'light', COLORFGBG: '0;15' }
        : theme === 'dark'
          ? { BIU_THEME: 'dark', COLORFGBG: '15;0' }
          : undefined
    return { mcpEndpoint, biuCli, agentResume, workspaceId, accountId, ...(themeEnv ? { extraEnv: themeEnv } : {}) }
  }

  const lookupSessions = (): SessionsLookupService | undefined =>
    (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessions') as SessionsLookupService | undefined

  const lookupAgentState = (): AgentStateLookupService | undefined =>
    (ctx as unknown as { get?: (name: string) => unknown }).get?.('agentState') as AgentStateLookupService | undefined

  const lookupEngineCoordinator = (): EngineCoordinatorLookupService | undefined =>
    (ctx as unknown as { get?: (name: string) => unknown }).get?.('engineCoordinator') as
      | EngineCoordinatorLookupService
      | undefined

  const resolveFallbackKind = (agentId: string): SessionRuntime => {
    const sessions = lookupSessions()
    const cfg = sessions?.peek?.(agentId)?.config ?? sessions?.peekSummary?.(agentId)?.config
    return cfg?.runtime === 'acp' ? 'acp' : 'native'
  }

  const runInScope = <T>(scope: { accountId?: string; workspaceId?: string }, fn: () => Promise<T>): Promise<T> =>
    runWithAccount(scope.accountId ?? '', () => runWithRequestWorkspace(scope.workspaceId ?? '', fn))

  const cliSyncSink: CliTranscriptSyncSink = {
    async getSession(agentId, scope) {
      const sessions = lookupSessions()
      if (!sessions?.get) throw new Error('cli_sync_sessions_unavailable')
      return (await runInScope(scope, () => sessions.get!(agentId))) ?? null
    },
    async appendEvent(agentId, event, scope) {
      const sessions = lookupSessions()
      if (!sessions?.append) throw new Error('cli_sync_sessions_unavailable')
      return runInScope(scope, async () => (await sessions.append!(agentId, event)) ?? undefined)
    },
    async patchConfig(agentId, patch, scope) {
      const sessions = lookupSessions()
      if (!sessions?.patchConfig) throw new Error('cli_sync_sessions_unavailable')
      await runInScope(scope, async () => {
        await sessions.patchConfig!(agentId, patch)
      })
    },
    emitAgentStatus(agentId, status, scope, step) {
      try {
        messageBridge.onAgentStatus(agentId, status)
        if (status === 'running' && !messageBridge.getBinding(agentId)) return
        lookupAgentState()?.reportTerminalState?.(agentId, {
          working: status === 'running',
          ...(status === 'running' ? { ...(typeof step === 'number' ? { step } : {}) } : { waiting: false }),
          scope,
        })
      } catch {
        /* best-effort status report */
      }
    },
  }
  const sessionScopeById = new Map<string, { agentId?: string; cliId?: string; workspaceId?: string; accountId?: string }>()
  const syncHomeDir = config?.cliSyncOptions?.homeDir ?? homedir()
  const pool = new PersistentTerminalPool({
    ...config,
    onSessionExit: (sessionId, info) => {
      const scope = sessionScopeById.get(sessionId)
      const agentId = info?.agentId ?? scope?.agentId
      const effectiveCliId = (info as { cliId?: string } | undefined)?.cliId ?? scope?.cliId
      const wasBound = Boolean(
        agentId && messageBridge.getBinding(agentId)?.terminalSessionId === sessionId,
      )
      messageBridge.unbindByTerminal(sessionId, 'external CLI process exited')
      sessionScopeById.delete(sessionId)
      void syncManager.flushAndUnregister(sessionId).catch(() => undefined)
      const exitCode = info?.exitCode
      const workspaceId = info?.workspaceId ?? scope?.workspaceId
      const accountId = info?.accountId ?? scope?.accountId
      if (agentId && (wasBound || isExternalCliId(effectiveCliId))) {
        const stateSvc = lookupAgentState()
        const stateScope = {
          ...(workspaceId ? { workspaceId } : {}),
          ...(accountId ? { accountId } : {}),
        }
        stateSvc?.reportTerminalState?.(agentId, {
          working: false,
          waiting: false,
          clearBinding: true,
          ...(typeof exitCode === 'number' ? { exitCode } : {}),
          scope: stateScope,
        })
      }
      const exitPayload: { sessionId: string; agentId?: string; exitCode?: number } = {
        sessionId,
        ...(agentId ? { agentId } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
      try {
        ;(
          ctx.http as {
            broadcast?: (type: string, payload: unknown, workspaceId?: string, accountId?: string) => void
          }
        ).broadcast?.('terminal/session-exit', exitPayload, workspaceId, accountId)
      } catch {
        /* best-effort WS broadcast */
      }
      config?.onSessionExit?.(sessionId, info)
    },
    onPtySignal: (signal) => {
      syncManager.reportPtySignal(signal)
      const scope = sessionScopeById.get(signal.sessionId)
      const agentId = scope?.agentId?.trim()
      if (agentId && messageBridge.getBinding(agentId)?.terminalSessionId === signal.sessionId) {
        const stateScope = {
          ...(scope?.workspaceId ? { workspaceId: scope.workspaceId } : {}),
          ...(scope?.accountId ? { accountId: scope.accountId } : {}),
        }
        if (signal.state === 'waiting') {
          lookupAgentState()?.reportTerminalState?.(agentId, { waiting: true, scope: stateScope })
        } else if (signal.state === 'working') {
          const isExplicitWorking =
            signal.source !== 'output_activity' ||
            signal.hasActiveSpinner ||
            Boolean(signal.hasActiveBackgroundWorkers)
          if (isExplicitWorking) {
            lookupAgentState()?.reportTerminalState?.(agentId, { working: true, waiting: false, scope: stateScope })
          }
        } else if (signal.state === 'activity') {
          lookupAgentState()?.reportTerminalState?.(agentId, { waiting: false, scope: stateScope })
        } else if (signal.state === 'idle') {
          const stillBusy = syncManager.isAgentBusy(agentId)
          lookupAgentState()?.reportTerminalState?.(agentId, {
            waiting: false,
            ...(!stillBusy ? { working: false } : {}),
            scope: stateScope,
          })
        }
      }
      config?.onPtySignal?.(signal)
    },
  })
  const syncManager =
    config?.cliSyncManager ??
    new TerminalCliSyncManager(cliSyncSink, {
      ...config?.cliSyncOptions,
      onCursorCommitted: (terminalSessionId, info) => {
        config?.cliSyncOptions?.onCursorCommitted?.(terminalSessionId, info)
        void pool
          .updateSyncMeta(terminalSessionId, {
            transcriptFile: info.filePath,
            transcriptByteOffset: info.byteOffset,
            ...(info.ino !== undefined ? { transcriptIno: info.ino } : {}),
            ...(info.messageCount !== undefined ? { transcriptMessageCount: info.messageCount } : {}),
            ...(info.remoteSessionId ? { remoteSessionId: info.remoteSessionId } : {}),
          })
          .catch(() => undefined)
      },
    })
  const messageBridge = new TerminalCliMessageBridge({
    writePty: (terminalSessionId, data) => {
      syncManager.notePtyInput?.(terminalSessionId, data)
      return pool.write(terminalSessionId, data)
    },
    isAgentBusy: (agentId) => syncManager.isAgentBusy(agentId),
    ...config?.cliBridgeOptions,
  })

  const lookupAgents = (): AgentsLookupService | undefined =>
    (ctx as unknown as { get?: (name: string) => unknown }).get?.('agents') as AgentsLookupService | undefined

  /** Serialize terminal spawn/rebind operations per agentId so concurrent POSTs never spawn two CLIs. */
  const agentSpawnChains = new Map<string, Promise<unknown>>()
  const runSerializedForAgent = <T>(agentId: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const key = agentId?.trim()
    if (!key) return fn()
    const prev = agentSpawnChains.get(key) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    const tracked = next.finally(() => {
      if (agentSpawnChains.get(key) === tracked) agentSpawnChains.delete(key)
    })
    agentSpawnChains.set(key, tracked)
    return next
  }
  const registerCliSync = (
    session: { id: string; cwd: string; cliId?: string; exited?: boolean },
    agentId: string | undefined,
    cliId: string | undefined,
    extras: TerminalSessionSpawnExtras & { workspaceId?: string; accountId?: string },
    opts?: {
      startedAt?: number
      initialFilePath?: string
      initialByteOffset?: number
      initialIno?: number
      initialMessageCount?: number
      catchUpExisting?: boolean
    },
  ): void => {
    const cleanAgentId = agentId?.trim()
    const effectiveCliId = (cliId ?? session.cliId)?.trim()
    if (!cleanAgentId || !effectiveCliId || !isExternalCliId(effectiveCliId)) return
    if (!session.exited) {
      messageBridge.bind(cleanAgentId, session.id, effectiveCliId)
      lookupAgentState()?.setTerminalBinding?.(
        cleanAgentId,
        {
          cliId: effectiveCliId,
          terminalSessionId: session.id,
          fallbackKind: resolveFallbackKind(cleanAgentId),
        },
        {
          ...(extras.workspaceId ? { workspaceId: extras.workspaceId } : {}),
          ...(extras.accountId ? { accountId: extras.accountId } : {}),
        },
      )
    }
    try {
      syncManager.registerTerminal({
        terminalSessionId: session.id,
        agentId: cleanAgentId,
        cliId: effectiveCliId,
        cwd: session.cwd,
        workspaceId: extras.workspaceId,
        accountId: extras.accountId,
        initialRemoteSessionId: extras.agentResume?.remoteSessionId,
        requireInputBeforeDiscovery: true,
        ...(extras.agentResume?.handoffText?.trim() ? { hasInitialPrompt: true } : {}),
        ...(opts?.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
        ...(opts?.initialFilePath ? { initialFilePath: opts.initialFilePath } : {}),
        ...(opts?.initialByteOffset !== undefined ? { initialByteOffset: opts.initialByteOffset } : {}),
        ...(opts?.initialIno !== undefined ? { initialIno: opts.initialIno } : {}),
        ...(opts?.initialMessageCount !== undefined ? { initialMessageCount: opts.initialMessageCount } : {}),
        ...(opts?.catchUpExisting ? { catchUpExisting: true } : {}),
      })
    } catch {
      /* sync is best-effort; never block terminal creation */
    }
  }
  const routeOpts = { scope: 'host' as const }

  let disposed = false
  let reattachStarted = false
  const reattachDaemonSessions = async (): Promise<void> => {
    if (disposed || reattachStarted || !isDesktopAllowed() || !pool.isDaemon) return
    reattachStarted = true
    try {
      const connected = await pool.connectIfRunning()
      if (!connected || disposed) return
      const { sessions: liveSessions, syncMeta } = await pool.listWithMeta()
      if (disposed) return
      for (const session of liveSessions) {
        if (disposed || session.exited) continue
        const meta = syncMeta[session.id] ?? {}
        sessionScopeById.set(session.id, {
          ...(session.agentId ? { agentId: session.agentId } : {}),
          ...(session.cliId ? { cliId: session.cliId } : {}),
          ...(meta.workspaceId ? { workspaceId: meta.workspaceId } : {}),
          ...(meta.accountId ? { accountId: meta.accountId } : {}),
        })
        const cleanAgentId = session.agentId?.trim()
        const effectiveCliId = session.cliId?.trim()
        if (!cleanAgentId || !effectiveCliId || !isExternalCliId(effectiveCliId)) continue
        let remoteSessionId: string | undefined
        try {
          const sessionsSvc = lookupSessions()
          if (sessionsSvc?.get) {
            const record = await runInScope(meta, () => sessionsSvc.get!(cleanAgentId))
            remoteSessionId = findAcpRemoteSessionForCli(record?.config, effectiveCliId)?.sessionId
          }
        } catch {
          /* best-effort lookup */
        }
        if (disposed) return
        const effectiveRemoteSessionId = remoteSessionId ?? meta.remoteSessionId
        registerCliSync(
          session,
          cleanAgentId,
          effectiveCliId,
          {
            workspaceId: meta.workspaceId,
            accountId: meta.accountId,
            ...(effectiveRemoteSessionId ? { agentResume: { agentId: cleanAgentId, remoteSessionId: effectiveRemoteSessionId } } : {}),
          },
          {
            startedAt: session.createdAt,
            ...(meta.transcriptFile ? { initialFilePath: meta.transcriptFile } : {}),
            ...(meta.transcriptByteOffset !== undefined ? { initialByteOffset: meta.transcriptByteOffset } : {}),
            ...(meta.transcriptIno !== undefined ? { initialIno: meta.transcriptIno } : {}),
            ...(meta.transcriptMessageCount !== undefined
              ? { initialMessageCount: meta.transcriptMessageCount }
              : {}),
          },
        )
        void syncManager.syncTerminal(session.id).catch(() => undefined)
      }
    } catch {
      /* best-effort reconnect on startup */
    }
  }

  const releaseExternalTerminalsForAgent = async (
    agentId: string,
    opts?: { flush?: boolean; reason?: string },
  ): Promise<void> => {
    const cleanAgentId = agentId?.trim()
    if (!cleanAgentId) return
    const reason = opts?.reason ?? 'external CLI released'
    const initialBoundId = messageBridge.getBinding(cleanAgentId)?.terminalSessionId
    messageBridge.unbindByAgent(cleanAgentId, reason)
    await runSerializedForAgent(cleanAgentId, async () => {
      if (disposed) return
      const terminalIds = new Set<string>()
      if (initialBoundId) terminalIds.add(initialBoundId)
      const reboundId = messageBridge.getBinding(cleanAgentId)?.terminalSessionId
      if (reboundId) {
        terminalIds.add(reboundId)
        messageBridge.unbindByAgent(cleanAgentId, reason)
      }
      const liveList = await pool.list().catch(() => [])
      for (const session of liveList) {
        if (session.agentId?.trim() === cleanAgentId && isExternalCliId(session.cliId)) {
          terminalIds.add(session.id)
        }
      }
      for (const terminalSessionId of terminalIds) {
        if (disposed) return
        messageBridge.unbindByTerminal(terminalSessionId, reason)
        await syncManager.flushAndUnregister(terminalSessionId).catch(() => undefined)
        sessionScopeById.delete(terminalSessionId)
        await pool.destroy(terminalSessionId).catch(() => undefined)
      }
      lookupAgentState()?.setTerminalBinding?.(cleanAgentId, null)
    })
  }

  const terminalRuntimeAdapter: AgentRuntimeAdapter = {
    kind: 'terminal-cli',
    capabilities: TERMINAL_CLI_RUNTIME_CAPABILITIES,
    owns: (agentId) => messageBridge.isTakenOver(agentId),
    dispatch: (agentId, input) =>
      messageBridge.deliver({
        agentId,
        text: input.text,
        wait: input.wait,
        ...(input.sender ? { sender: input.sender } : {}),
        ...(input.images ? { images: input.images } : {}),
      }),
    steer: (agentId, input) => {
      void messageBridge
        .deliver({
          agentId,
          text: input.text,
          wait: false,
          ...(input.sender ? { sender: input.sender } : {}),
          ...(input.images ? { images: input.images } : {}),
        })
        .catch(() => undefined)
    },
    cancel: (agentId) => messageBridge.cancel(agentId),
    release: (agentId, opts) => releaseExternalTerminalsForAgent(agentId, opts),
  }

  const spawnOrReuseExternalTerminal = async (
    body: CreateTerminalSessionRequest,
    request: IncomingMessage,
  ) => {
    const cleanAgentId = body.agentId?.trim()
    const requestedCliId = body.cliId?.trim()
    const isExternalAgent = Boolean(cleanAgentId && isExternalCliId(requestedCliId))
    return runSerializedForAgent(isExternalAgent ? cleanAgentId : undefined, async () => {
      if (isExternalAgent && cleanAgentId) {
        const liveList = await pool.list()
        const normalizedReqCli = normalizeTerminalCliId(requestedCliId)
        const liveForAgent = liveList.filter(
          (s) => !s.exited && s.agentId?.trim() === cleanAgentId && isExternalCliId(s.cliId),
        )
        const sameEngine = liveForAgent.find((s) => normalizeTerminalCliId(s.cliId) === normalizedReqCli)
        if (sameEngine) {
          const reused = (await pool.createOrGet({ ...body, id: sameEngine.id })).session
          const effectiveCliId = reused.cliId ?? requestedCliId!
          messageBridge.bind(cleanAgentId, reused.id, effectiveCliId)
          lookupAgentState()?.setTerminalBinding?.(cleanAgentId, {
            cliId: effectiveCliId,
            terminalSessionId: reused.id,
            fallbackKind: resolveFallbackKind(cleanAgentId),
          })
          return reused
        }
        for (const conflicting of liveForAgent) {
          messageBridge.unbindByTerminal(conflicting.id, 'replaced by another external CLI')
          await syncManager.flushAndUnregister(conflicting.id).catch(() => undefined)
          sessionScopeById.delete(conflicting.id)
          await pool.destroy(conflicting.id).catch(() => undefined)
        }
      }

      const workspaceId = extractWorkspaceId(request, body.workspaceId)
      const extras = await resolveSpawnExtras(request, workspaceId, body.agentId, body.cliId, body.theme)
      const { session: createdSession, created } = await pool.createOrGet(body, extras)
      sessionScopeById.set(createdSession.id, {
        ...(createdSession.agentId
          ? { agentId: createdSession.agentId }
          : body.agentId
            ? { agentId: body.agentId }
            : {}),
        ...(createdSession.cliId
          ? { cliId: createdSession.cliId }
          : body.cliId
            ? { cliId: body.cliId }
            : {}),
        ...(extras.workspaceId ? { workspaceId: extras.workspaceId } : {}),
        ...(extras.accountId ? { accountId: extras.accountId } : {}),
      })
      if (created) {
        registerCliSync(createdSession, body.agentId ?? createdSession.agentId, body.cliId ?? createdSession.cliId, extras)
      } else if (!createdSession.exited && cleanAgentId && isExternalCliId(body.cliId ?? createdSession.cliId)) {
        const effectiveCliId = (body.cliId ?? createdSession.cliId)!
        messageBridge.bind(cleanAgentId, createdSession.id, effectiveCliId)
        lookupAgentState()?.setTerminalBinding?.(
          cleanAgentId,
          {
            cliId: effectiveCliId,
            terminalSessionId: createdSession.id,
            fallbackKind: resolveFallbackKind(cleanAgentId),
          },
          {
            ...(extras.workspaceId ? { workspaceId: extras.workspaceId } : {}),
            ...(extras.accountId ? { accountId: extras.accountId } : {}),
          },
        )
      }
      return createdSession
    })
  }

  const terminalProvisioner = {
    async provision(input: {
      agentId: string
      cliId: string
      cwd?: string
      terminalSessionId?: string
      title?: string
      workspaceId?: string
      accountId?: string
      request?: unknown
    }) {
      const fakeReq = (input.request as IncomingMessage | undefined) ?? ({ headers: {} } as IncomingMessage)
      const launcher = findTerminalCliLauncher(input.cliId)
      const initialCommand = launcher
        ? launcher.fallbackRunCommand
          ? resolveInteractiveCliCommand(
              launcher,
              config?.commandExists
                ? config.commandExists(launcher.runCommand.split(/\s+/)[0] ?? '', {
                    ...(process.env as Record<string, string>),
                    ...config.extraEnv,
                  })
                : isExecutableOnPath(launcher.runCommand, config?.extraEnv?.PATH ?? process.env.PATH),
            )
          : launcher.runCommand
        : undefined
      const session = await spawnOrReuseExternalTerminal(
        {
          id: input.terminalSessionId?.trim() || `agent-${input.agentId}`,
          agentId: input.agentId,
          cliId: input.cliId,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.title ? { title: input.title } : {}),
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          ...(initialCommand ? { initialCommand } : {}),
        },
        fakeReq,
      )
      return {
        id: session.id,
        cliId: session.cliId,
        agentId: session.agentId,
        title: session.title,
        cwd: session.cwd,
        exited: session.exited,
      }
    },
    getBoundSession(agentId: string) {
      const binding = messageBridge.getBinding(agentId)
      if (!binding) return null
      return {
        id: binding.terminalSessionId,
        cliId: binding.cliId,
        agentId: binding.agentId,
        exited: false,
      }
    },
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessions' as never], () => {
      // Gate daemon reattachment on `sessions` readiness so startup never drops transcript events.
      void reattachDaemonSessions()
    })
    ctx.inject(['agents' as never], (inner) => {
      const agents = (inner as unknown as { agents?: AgentsLookupService }).agents
      const unregister = agents?.registerRuntimeAdapter?.(terminalRuntimeAdapter)
      if (!unregister) return
      if (typeof inner.effect === 'function') {
        inner.effect(() => unregister, 'core-terminal.runtime-adapter')
      } else {
        return unregister
      }
    })
    ctx.inject(['engineCoordinator' as never], (inner) => {
      const coordinator = (inner as unknown as { engineCoordinator?: EngineCoordinatorLookupService })
        .engineCoordinator
      const unregister = coordinator?.registerTerminalProvisioner?.(terminalProvisioner)
      if (!unregister) return
      if (typeof inner.effect === 'function') {
        inner.effect(() => unregister, 'core-terminal.engine-provisioner')
      } else {
        return unregister
      }
    })
  }

  ctx.effect(() => {
    if (typeof ctx.inject !== 'function') {
      void reattachDaemonSessions()
    }
    const unregisterAdapterFallback =
      typeof ctx.inject !== 'function'
        ? lookupAgents()?.registerRuntimeAdapter?.(terminalRuntimeAdapter)
        : undefined
    const unregisterProvisionerFallback =
      typeof ctx.inject !== 'function'
        ? lookupEngineCoordinator()?.registerTerminalProvisioner?.(terminalProvisioner)
        : undefined
    const offAgentEvent = ctx.on?.('agent/event', (payload: { agentId?: string; event?: { type?: string; text?: string } }) => {
      if (payload?.agentId && payload?.event) {
        messageBridge.onAgentEvent(payload.agentId, payload.event)
      }
    })
    const offAgentState = ctx.on?.('agent/state', (payload: HostAgentStateSnapshot) => {
      if (payload?.agentId) {
        messageBridge.onAgentStatus(payload.agentId, isAgentStateActive(payload.state) ? 'running' : 'idle')
      }
    })
    const offAgentDisposed = ctx.on?.('agent/disposed', (payload: { agentId?: string }) => {
      if (disposed || !isDesktopAllowed()) return
      const cleanAgentId = payload?.agentId?.trim()
      if (!cleanAgentId) return
      void releaseExternalTerminalsForAgent(cleanAgentId, { flush: true, reason: 'agent disposed' }).catch(
        () => undefined,
      )
    })
    const offSessionDeleted = ctx.on?.('session/deleted', (payload: { agentId?: string }) => {
      if (disposed || !isDesktopAllowed()) return
      const cleanAgentId = payload?.agentId?.trim()
      if (!cleanAgentId) return
      void releaseExternalTerminalsForAgent(cleanAgentId, { flush: true, reason: 'session deleted' }).catch(
        () => undefined,
      )
    })
    return () => {
      disposed = true
      offAgentEvent?.()
      offAgentState?.()
      offAgentDisposed?.()
      offSessionDeleted?.()
      unregisterAdapterFallback?.()
      unregisterProvisionerFallback?.()
      messageBridge.disposeAll()
      sessionScopeById.clear()
      pool.cleanupOnHostStop()
      syncManager.disposeAll()
    }
  }, 'core-terminal.cleanup')

  ctx.http.route(
    'GET',
    '/api/terminal/status',
    async (rc) => {
      const supported = isDesktopAllowed()
      const defaultShell = supported ? resolveDefaultShell().file : ''
      const payload: TerminalStatusResponse = {
        supported,
        platform: process.platform,
        defaultShell,
        activeCount: supported ? await pool.activeCount() : 0,
        maxSessions: pool.maxSessions,
      }
      rc.send(200, payload)
    },
    routeOpts,
  )

  ctx.http.route(
    'GET',
    '/api/terminal/sessions',
    async (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      rc.send(200, { sessions: await pool.list() })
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
        const session = await spawnOrReuseExternalTerminal(body, rc.req)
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
      const updated = await pool.rename(id, body.title, body.titleLocked ?? true)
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
      let previouslyBoundAgentId: string | undefined
      try {
        const existing = await pool.get(id)
        if (!existing) {
          rc.send(404, { error: 'terminal_not_found' })
          return
        }
        const workspaceId = extractWorkspaceId(rc.req, body.workspaceId)
        const effectiveCliId = body.cliId !== undefined ? body.cliId : existing.cliId
        const effectiveAgentId = body.agentId !== undefined ? body.agentId : existing.agentId
        const prevScope = sessionScopeById.get(id)
        const prevAgent = existing.agentId?.trim() || prevScope?.agentId?.trim()
        if (prevAgent && messageBridge.getBinding(prevAgent)?.terminalSessionId === id) {
          previouslyBoundAgentId = prevAgent
        }
        // The previous CLI process is gone after restart: flush its final turns first so the
        // resume lookup below sees the freshest remoteSessionId, then re-register.
        messageBridge.unbindByTerminal(id, 'external CLI terminal restarted')
        await syncManager.flushAndUnregister(id).catch(() => undefined)
        const extras = await resolveSpawnExtras(rc.req, workspaceId, effectiveAgentId, effectiveCliId, body.theme)
        const launcher = effectiveCliId ? findTerminalCliLauncher(effectiveCliId) : undefined
        const isInstallTab = isInstallTerminalTitle(existing.title, launcher)
        const resolvedInitialCommand =
          body.initialCommand?.trim() ||
          (launcher && !isInstallTab
            ? launcher.fallbackRunCommand
              ? resolveInteractiveCliCommand(
                  launcher,
                  config?.commandExists
                    ? config.commandExists(launcher.runCommand.split(/\s+/)[0] ?? '', {
                        ...(process.env as Record<string, string>),
                        ...config.extraEnv,
                      })
                    : isExecutableOnPath(launcher.runCommand, config?.extraEnv?.PATH ?? process.env.PATH),
                )
              : launcher.runCommand
            : undefined)
        const restartBody: RestartTerminalSessionRequest =
          resolvedInitialCommand && !body.initialCommand?.trim()
            ? { ...body, initialCommand: resolvedInitialCommand }
            : body
        const restarted = await pool.restart(id, restartBody, extras)
        if (!restarted) {
          sessionScopeById.delete(id)
          if (previouslyBoundAgentId) {
            lookupAgentState()?.setTerminalBinding?.(previouslyBoundAgentId, null)
          }
          rc.send(404, { error: 'terminal_not_found' })
          return
        }
        sessionScopeById.set(restarted.id, {
          ...(restarted.agentId ? { agentId: restarted.agentId } : effectiveAgentId ? { agentId: effectiveAgentId } : {}),
          ...(restarted.cliId ? { cliId: restarted.cliId } : effectiveCliId ? { cliId: effectiveCliId } : {}),
          ...(extras.workspaceId ? { workspaceId: extras.workspaceId } : {}),
          ...(extras.accountId ? { accountId: extras.accountId } : {}),
        })
        registerCliSync(restarted, effectiveAgentId, effectiveCliId, extras)
        rc.send(200, { session: restarted })
      } catch (err) {
        sessionScopeById.delete(id)
        if (previouslyBoundAgentId) {
          lookupAgentState()?.setTerminalBinding?.(previouslyBoundAgentId, null)
        }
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
      const scope = sessionScopeById.get(id)
      const boundAgentId =
        scope?.agentId && messageBridge.getBinding(scope.agentId)?.terminalSessionId === id
          ? scope.agentId
          : undefined
      messageBridge.unbindByTerminal(id, 'external CLI terminal destroyed')
      await syncManager.flushAndUnregister(id).catch(() => undefined)
      sessionScopeById.delete(id)
      const removed = await pool.destroy(id)
      if (boundAgentId) {
        lookupAgentState()?.setTerminalBinding?.(boundAgentId, null, {
          ...(scope?.workspaceId ? { workspaceId: scope.workspaceId } : {}),
          ...(scope?.accountId ? { accountId: scope.accountId } : {}),
        })
      }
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
        const terminalSessionId = pickString(body.terminalSessionId)
        const sessionInfo = terminalSessionId ? await pool.get(terminalSessionId) : null
        const agentId = pickString(body.agentId)
        const effectiveAgentId = agentId ?? sessionInfo?.agentId
        const cliId = pickString(body.cliId)
        const effectiveCliId = cliId ?? sessionInfo?.cliId
        const rawTranscriptPath = pickString(body.transcriptPath)
        let validatedTranscriptPath: string | undefined
        if (rawTranscriptPath) {
          const canonical = validateCliSyncTranscriptPath(rawTranscriptPath, effectiveCliId, syncHomeDir)
          if (!canonical) {
            rc.send(400, { error: 'invalid_transcript_path' })
            return
          }
          validatedTranscriptPath = canonical
        }
        const sessions = lookupSessions()
        if (effectiveAgentId && sessions?.inWorkspaceAsync) {
          const allowed = await runInScope(
            { accountId: accountId || undefined, workspaceId },
            () => sessions.inWorkspaceAsync!(effectiveAgentId),
          )
          if (!allowed) {
            rc.send(403, { error: 'agent_not_in_workspace' })
            return
          }
        }
        const result = await syncManager.ingestHook({
          agentId,
          terminalSessionId,
          cliId,
          remoteSessionId: pickString(body.remoteSessionId),
          transcriptPath: validatedTranscriptPath,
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
    const { sessionId, binaryMode, initialVisible } = parseWsQueryParams(request)
    if (!sessionId) {
      socket.close(4400, 'missing_session_id')
      return
    }

    let closed = false
    let detachFn: (() => void) | null = null
    let attachedReady = false
    let visible = initialVisible
    let missedOutput = false
    let restoringSnapshot = false
    let revealSeq = 0
    const pendingFrames: TerminalClientFrame[] = []

    const sendSnapshotData = (snapshot: string) => {
      if (binaryMode) {
        sendWsBinaryFrame(socket, TERMINAL_WS_BIN_TAG_SNAPSHOT, snapshot)
      } else {
        sendWsFrame(socket, { type: 'snapshot', data: snapshot })
      }
    }

    const handleVisibilityChange = (nextVisible: boolean) => {
      if (!nextVisible) {
        visible = false
        revealSeq += 1
        if (restoringSnapshot) {
          restoringSnapshot = false
          missedOutput = true
        }
        return
      }
      visible = true
      if (!attachedReady || !missedOutput || restoringSnapshot) return

      missedOutput = false
      restoringSnapshot = true
      const seq = ++revealSeq

      // Local pool fast-path: flush any pending output batch and deliver snapshot synchronously
      // so subsequent live output on the same tick cannot race with an async microtask.
      if (!pool.isDaemon) {
        try {
          const snapshot = pool.getSnapshotSync(sessionId)
          if (!closed && visible && seq === revealSeq) {
            restoringSnapshot = false
            if (typeof snapshot === 'string') {
              sendSnapshotData(snapshot)
            }
          } else {
            restoringSnapshot = false
            if (!closed && !visible) missedOutput = true
          }
        } catch {
          restoringSnapshot = false
          if (!closed && !visible) missedOutput = true
        }
        return
      }

      void pool
        .getSnapshot(sessionId)
        .then((snapshot) => {
          if (closed) return
          if (!visible || seq !== revealSeq) {
            if (!visible) missedOutput = true
            return
          }
          restoringSnapshot = false
          if (typeof snapshot === 'string') {
            sendSnapshotData(snapshot)
          }
        })
        .catch(() => {
          if (closed || seq !== revealSeq) return
          restoringSnapshot = false
          missedOutput = true
        })
    }

    const handleClientFrame = (frame: TerminalClientFrame) => {
      if (frame.type === 'input' && typeof frame.data === 'string') {
        messageBridge.noteUserInput(sessionId)
        syncManager.notePtyInput?.(sessionId, frame.data)
        void pool.write(sessionId, frame.data).catch(() => undefined)
      } else if (frame.type === 'resize') {
        void pool.resize(sessionId, frame.cols, frame.rows).catch(() => undefined)
      } else if (frame.type === 'visibility' && typeof frame.visible === 'boolean') {
        handleVisibilityChange(frame.visible)
      } else if (frame.type === 'ping') {
        sendWsFrame(socket, { type: 'pong', ts: frame.ts })
      }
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
      // Apply visibility immediately even before attach resolves so a socket connecting in
      // hidden state never receives useless initial replay or early live output.
      if (frame.type === 'visibility' && typeof frame.visible === 'boolean') {
        handleVisibilityChange(frame.visible)
        return
      }
      if (!detachFn) {
        pendingFrames.push(frame)
        return
      }
      handleClientFrame(frame)
    })

    socket.on('close', () => {
      closed = true
      revealSeq += 1
      restoringSnapshot = false
      pendingFrames.length = 0
      detachFn?.()
      detachFn = null
    })

    void pool
      .attach(sessionId, (event) => {
        if (closed) return
        if (event.type === 'output') {
          if (!visible || restoringSnapshot) {
            if (!visible) missedOutput = true
            return
          }
          if (binaryMode) {
            sendWsBinaryFrame(socket, TERMINAL_WS_BIN_TAG_OUTPUT, event.data)
          } else {
            sendWsFrame(socket, { type: 'output', data: event.data })
          }
        } else if (event.type === 'title') {
          sendWsFrame(socket, { type: 'title', title: event.title })
        } else if (event.type === 'exit') {
          sendWsFrame(socket, { type: 'exit', exitCode: event.exitCode, signal: event.signal })
        }
      })
      .then((attached) => {
        if (closed) {
          attached?.detach()
          return
        }
        if (!attached) {
          socket.close(4404, 'terminal_not_found')
          return
        }
        detachFn = attached.detach
        attachedReady = true
        sendWsFrame(socket, { type: 'ready', session: attached.session })
        if (attached.replay) {
          if (visible) {
            if (binaryMode) {
              sendWsBinaryFrame(socket, TERMINAL_WS_BIN_TAG_REPLAY, attached.replay)
            } else {
              sendWsFrame(socket, { type: 'replay', data: attached.replay })
            }
          } else {
            missedOutput = true
          }
        }
        if (attached.session.exited) {
          sendWsFrame(socket, { type: 'exit', exitCode: attached.session.exitCode ?? 0 })
        }
        for (const frame of pendingFrames.splice(0)) {
          handleClientFrame(frame)
        }
      })
      .catch(() => {
        if (!closed) socket.close(1011, 'terminal_attach_failed')
      })
  })
}

export {
  DEFAULT_MAX_SNAPSHOT_BYTES,
  TerminalSnapshotBuffer,
  compactCarriageReturns,
  compactTerminalReplay,
  type TerminalSnapshotBufferOptions,
  type TrackedTerminalModes,
} from './terminal-snapshot.ts'
export {
  TerminalPtyPool,
  classifyOscTitleSignal,
  detectPtyTailSignals,
  ensureSpawnHelperExecutable,
  isExecutableOnPath,
  parseOsc7501Signals,
  sanitizeTerminalSessionId,
  stripAnsiForSignal,
  type PtySignalEvent,
  type PtySignalSource,
  type PtySignalState,
  type TerminalAgentResumeExtras,
  type TerminalSessionExitInfo,
  type TerminalSessionSpawnExtras,
} from './pty-pool.ts'
export {
  MAX_PTY_DAEMON_FRAME_BYTES,
  PTY_DAEMON_CAPABILITIES,
  PTY_DAEMON_PROTOCOL_VERSION,
  probePtyDaemonSocket,
  resolvePtyDaemonSocketPath,
  resolvePtyDaemonTokenPath,
  startPtyDaemonServer,
  type PtyDaemonHelloResult,
  type PtyDaemonListResult,
  type ResolvePtyDaemonSocketOptions,
  type RunningPtyDaemon,
  type StartPtyDaemonOptions,
  type TerminalSessionSyncMeta,
} from './pty-daemon.ts'
export {
  PersistentTerminalPool,
  PtyDaemonClient,
  shouldUsePtyDaemon,
  shutdownPtyDaemon,
  type PersistentTerminalPoolOptions,
  type PtyDaemonClientOptions,
  type PtyDaemonSessionExitInfo,
} from './pty-daemon-client.ts'
export { requestBearerToken, resolveBiuCliTarget, type BiuCliTargetDeps } from './biu-cli-target.ts'
export {
  TerminalCliMessageBridge,
  formatExternalCliMessage,
  sanitizeBracketedPastePayload,
  type ExternalCliBinding,
  type ExternalCliMessageBridgeDeps,
  type ExternalCliTurnDelivery,
} from './cli-message-bridge.ts'
export {
  DEFAULT_STALE_TURN_TIMEOUT_MS,
  SILENCE_FALLBACK_MS,
  TerminalCliSyncManager,
  isAgyLocalSlashCommand,
  type CliTranscriptSyncSink,
  type CommittedCursorInfo,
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
