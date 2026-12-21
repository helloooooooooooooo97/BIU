import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { buildCliRemoteSessionPatch, findAcpRemoteSessionForCli } from '@biu/host-sessions/acp'
import type { PtySignalEvent, PtySignalSource, PtySignalState } from '../pty-pool.ts'
import { agyDriver } from './drivers/agy.ts'
import { claudeDriver } from './drivers/claude.ts'
import { codexDriver } from './drivers/codex.ts'
import { geminiDriver } from './drivers/gemini.ts'
import { readIncrementalJsonl } from './jsonl-reader.ts'
import {
  DEFAULT_STALE_TURN_TIMEOUT_MS,
  SILENCE_FALLBACK_MS,
  createParseContext,
  normalizeSyncCliId,
  type CliSyncContext,
  type CliSyncDriver,
  type CliSyncProvider,
  type CliSyncSessionEventInput,
  type CliTranscriptSyncSink,
  type CommittedCursorInfo,
  type DriverDiscoverContext,
  type DriverScanContext,
  type GeminiCursor,
  type IngestCliHookInput,
  type IngestCliHookResult,
  type JsonlCursor,
  type RegisterTerminalSyncInput,
  type TerminalCliSyncManagerOptions,
  type TranscriptParseContext,
} from './types.ts'

const DRIVERS: Record<CliSyncProvider, CliSyncDriver> = {
  claude: claudeDriver,
  codex: codexDriver,
  gemini: geminiDriver,
  agy: agyDriver,
}

const DEFAULT_POLL_MS = 1200
const DEFAULT_MAX_SEEN_PER_AGENT = 10_000
const DEFAULT_UNREGISTERED_HOOK_TTL_MS = 10 * 60 * 1000
const STOP_EVENTS = new Set(['stop', 'sessionend', 'subagentstop', 'agent-turn-complete', 'agentturncomplete'])

/** Coalesce adjacent tool-only assistant/message + tool/call pairs in a batch so parallel tool calls share one assistant/message. */
function coalesceBatchToolCalls(events: CliSyncSessionEventInput[]): {
  events: CliSyncSessionEventInput[]
  mergedExternalIds: Map<CliSyncSessionEventInput, string[]>
} {
  const out: CliSyncSessionEventInput[] = []
  const mergedExternalIds = new Map<CliSyncSessionEventInput, string[]>()
  let i = 0
  while (i < events.length) {
    const cur = events[i]!
    if (cur.type === 'assistant/message' && !cur.text && cur.tool_calls && cur.tool_calls.length > 0) {
      const combinedToolCalls = [...cur.tool_calls]
      const extraIds: string[] = []
      let usage = cur.usage
      const collectedCalls: CliSyncSessionEventInput[] = []
      let j = i + 1
      while (j < events.length) {
        const next = events[j]!
        if (next.type === 'tool/call') {
          collectedCalls.push(next)
          j++
          continue
        }
        if (next.type === 'assistant/message' && !next.text && next.tool_calls && next.tool_calls.length > 0) {
          combinedToolCalls.push(...next.tool_calls)
          if (next.externalId) extraIds.push(next.externalId)
          if (next.usage && !usage) usage = next.usage
          j++
          continue
        }
        break
      }
      if (extraIds.length > 0) {
        const merged: CliSyncSessionEventInput = {
          ...cur,
          tool_calls: combinedToolCalls,
          ...(usage ? { usage } : {}),
        }
        mergedExternalIds.set(merged, extraIds)
        out.push(merged, ...collectedCalls)
        i = j
        continue
      }
    }
    out.push(cur)
    i++
  }
  return { events: out, mergedExternalIds }
}

interface OpenTurnState {
  turn: number
  step: number
  stepOpen: boolean
  sawToolResultInStep: boolean
}

interface SyncState {
  terminalSessionId: string
  agentId: string
  cliId: string
  provider: CliSyncProvider | undefined
  cwd: string
  ctx: CliSyncContext
  startedAt: number
  lastActivityAt: number
  lastTranscriptEventAt: number
  lastTranscriptFileSize?: number
  registered: boolean
  remoteSessionId?: string
  filePath?: string
  cursor: JsonlCursor
  gemini: GeminiCursor
  baseline: Set<string>
  parse: TranscriptParseContext
  seededOffset: number
  needsPrescan: boolean
  persistedSid?: string
  persistedSeq?: number
  lastSeq?: number
  lastAppendedType?: string
  openTurn?: OpenTurnState
  turnCounter?: number
  ptySignalState?: PtySignalState
  ptySignalAt?: number
  ptySignalSource?: PtySignalSource
  lastPtyOutputAt: number
  lastPtyInterruptAt: number
  lastUserSubmitAt: number
  requireInputBeforeDiscovery: boolean
  ptyHasActiveSpinner: boolean
  ptyHasActiveBackgroundWorkers: boolean
  ptyReportedWorking: boolean
  ptyBackgroundWorkersClearedAt?: number
  backgroundBusyHold: boolean
  deferredBackgroundTurnEnd?: { reason: string; externalId?: string }
  lastCommittedCursor?: CommittedCursorInfo
  nextPollAt?: number
  silenceFallbackTimer?: ReturnType<typeof setTimeout>
  chain: Promise<unknown>
  inflight: number
}

export class TerminalCliSyncManager {
  private readonly sink: CliTranscriptSyncSink
  private readonly pollIntervalMs: number
  private readonly homeDir: string
  private readonly maxToolDetailChars: number
  private readonly maxSeenPerAgent: number
  private readonly unregisteredHookTtlMs: number
  private readonly silenceFallbackMs: number
  private readonly staleTurnTimeoutMs: number
  private readonly now: () => number
  private readonly onCursorCommitted?: TerminalCliSyncManagerOptions['onCursorCommitted']
  private readonly states = new Map<string, SyncState>()
  private readonly seenByAgent = new Map<string, Set<string>>()
  private readonly seededAgents = new Set<string>()
  private readonly claimedFiles = new Map<string, string>()
  private pollTimer: ReturnType<typeof setTimeout> | null = null

  constructor(sink: CliTranscriptSyncSink, options?: TerminalCliSyncManagerOptions) {
    this.sink = sink
    this.pollIntervalMs = Math.max(250, options?.pollIntervalMs ?? DEFAULT_POLL_MS)
    this.homeDir = options?.homeDir ?? homedir()
    this.maxToolDetailChars = options?.maxToolDetailChars ?? 8000
    this.maxSeenPerAgent = Math.max(1, options?.maxSeenPerAgent ?? DEFAULT_MAX_SEEN_PER_AGENT)
    this.unregisteredHookTtlMs = Math.max(1, options?.unregisteredHookTtlMs ?? DEFAULT_UNREGISTERED_HOOK_TTL_MS)
    this.silenceFallbackMs = Math.max(0, options?.silenceFallbackMs ?? SILENCE_FALLBACK_MS)
    this.staleTurnTimeoutMs = Math.max(0, options?.staleTurnTimeoutMs ?? DEFAULT_STALE_TURN_TIMEOUT_MS)
    this.now = options?.now ?? Date.now
    this.onCursorCommitted = options?.onCursorCommitted
  }

  registerTerminal(input: RegisterTerminalSyncInput): void {
    const existing = this.states.get(input.terminalSessionId)
    if (existing) this.dropState(existing)
    const provider = normalizeSyncCliId(input.cliId)
    const state = this.newState({
      terminalSessionId: input.terminalSessionId,
      agentId: input.agentId,
      cliId: input.cliId,
      provider,
      cwd: input.cwd,
      ctx: { accountId: input.accountId, workspaceId: input.workspaceId },
      registered: true,
      startedAt: input.startedAt,
      hasInitialPrompt: input.hasInitialPrompt,
      requireInputBeforeDiscovery: input.requireInputBeforeDiscovery,
    })
    this.states.set(input.terminalSessionId, state)
    if (!provider) return
    const driver = DRIVERS[provider]

    try {
      // Always snapshot pre-existing transcript files so an idle reattached terminal never hijacks
      // unrelated brain directories modified after `startedAt`.
      state.baseline = driver.snapshotBaseline(this.scanContext(state), false)
    } catch {
      /* ignore */
    }
    const sid = input.initialRemoteSessionId?.trim()
    const explicitFile = input.initialFilePath?.trim()
    const savedOffset =
      typeof input.initialByteOffset === 'number' &&
      Number.isFinite(input.initialByteOffset) &&
      input.initialByteOffset >= 0
        ? Math.floor(input.initialByteOffset)
        : undefined
    const savedIno =
      typeof input.initialIno === 'number' && Number.isFinite(input.initialIno) && input.initialIno > 0
        ? Math.floor(input.initialIno)
        : undefined
    const savedMessageCount =
      typeof input.initialMessageCount === 'number' &&
      Number.isFinite(input.initialMessageCount) &&
      input.initialMessageCount >= 0
        ? Math.floor(input.initialMessageCount)
        : undefined
    const targetFile =
      (explicitFile && existsSync(explicitFile) ? explicitFile : undefined) ??
      (sid ? driver.locateSessionFile(this.scanContext(state), sid) : undefined)
    if (sid) {
      state.remoteSessionId = sid
      state.persistedSid = sid
    }
    if (targetFile) {
      try {
        const st = statSync(targetFile)
        state.filePath = targetFile
        state.lastTranscriptFileSize = st.size
        if (!state.remoteSessionId) {
          const derivedSid = driver.sessionIdFromFile(targetFile)
          if (derivedSid) {
            state.remoteSessionId = derivedSid
            state.persistedSid = derivedSid
          }
        }
        if (driver.isJsonSnapshot) {
          state.cursor = { byteOffset: st.size, ...(st.ino ? { ino: st.ino } : {}) }
          state.gemini = { mtimeMs: 0, size: 0, messageCount: savedMessageCount ?? 0 }
          state.seededOffset = 0
          state.needsPrescan = false
        } else {
          // If a saved cursor exists for this exact file and the file rotated (ino changed) or shrank
          // (size < savedOffset), reset to byte 0 instead of skipping the new file at st.size!
          // If no saved cursor exists at all (fresh --resume), start at st.size to avoid replaying old turns.
          let resumeOffset: number
          if (savedOffset !== undefined && (!explicitFile || explicitFile === targetFile)) {
            const rotated = savedIno !== undefined && st.ino !== 0 && st.ino !== savedIno
            const shrank = st.size < savedOffset
            resumeOffset = rotated || shrank ? 0 : savedOffset
          } else {
            resumeOffset = st.size
          }
          state.cursor = { byteOffset: resumeOffset, ...(st.ino ? { ino: st.ino } : {}) }
          state.seededOffset = resumeOffset
          state.needsPrescan = resumeOffset > 0 && resumeOffset <= 64 * 1024 * 1024
        }
        this.claimedFiles.set(targetFile, state.terminalSessionId)
        this.notifyCursorCommittedIfChanged(state)
      } catch {
        /* ignore */
      }
    }
    state.nextPollAt = this.now() + this.pollIntervalMs
    this.scheduleNextPoll()
  }

  /**
   * Records raw user/bridge input written to a PTY so global-directory drivers (like `agy`)
   * only scan for brand-new conversations after a real prompt submission (`\r` or `\n`).
   */
  notePtyInput(terminalSessionId: string, data: string, at?: number): void {
    const state = this.states.get(terminalSessionId)
    if (!state || !data) return
    if (/[\r\n]/.test(data)) {
      state.lastUserSubmitAt = at ?? this.now()
    }
  }

  /**
   * Feeds PTY telemetry / OSC 7501 / OSC title / background worker / debounced prompt signals
   * into the multi-facet status tracker (L2 silence fallback + agy swarm worker hold).
   */
  reportPtySignal(signal: PtySignalEvent): void {
    const state = this.states.get(signal.sessionId)
    if (!state) return
    const prevBg = state.ptyHasActiveBackgroundWorkers
    state.ptySignalState = signal.state
    state.ptySignalAt = signal.timestamp
    state.ptySignalSource = signal.source
    state.lastPtyOutputAt = Math.max(state.lastPtyOutputAt, signal.lastOutputAt)
    state.lastPtyInterruptAt = Math.max(state.lastPtyInterruptAt, signal.lastInterruptAt)
    state.ptyHasActiveSpinner = signal.hasActiveSpinner
    state.ptyHasActiveBackgroundWorkers = Boolean(signal.hasActiveBackgroundWorkers)

    const isExplicitWorking =
      signal.state === 'working' &&
      (signal.source !== 'output_activity' ||
        signal.hasActiveSpinner ||
        Boolean(signal.hasActiveBackgroundWorkers))
    if (isExplicitWorking) {
      state.ptyReportedWorking = true
    } else if (signal.state === 'idle') {
      state.ptyReportedWorking = false
    }

    if (state.ptyHasActiveBackgroundWorkers) {
      state.ptyBackgroundWorkersClearedAt = undefined
    } else if (prevBg) {
      state.ptyBackgroundWorkersClearedAt = this.now()
    }

    const driver = state.provider ? DRIVERS[state.provider] : undefined
    if (driver?.supportsBackgroundWorkers) {
      if (state.ptyHasActiveBackgroundWorkers) {
        if (!state.backgroundBusyHold) {
          const wasBusy = this.isAgentBusy(state.agentId)
          state.backgroundBusyHold = true
          if (!wasBusy) {
            this.emitAgentStatusSafe(state.agentId, 'running', state.ctx, state.openTurn?.step ?? 0)
          }
        }
        return
      }
      if (prevBg && !state.ptyHasActiveBackgroundWorkers) {
        if (signal.state === 'idle') {
          void this.syncTerminal(signal.sessionId).catch(() => undefined)
          return
        }
        if (state.backgroundBusyHold && !state.openTurn) {
          if (state.silenceFallbackTimer) {
            clearTimeout(state.silenceFallbackTimer)
            state.silenceFallbackTimer = undefined
          }
          state.silenceFallbackTimer = setTimeout(() => {
            state.silenceFallbackTimer = undefined
            void this.syncTerminal(signal.sessionId).catch(() => undefined)
          }, this.silenceFallbackMs + 5)
          state.silenceFallbackTimer.unref?.()
        }
      }
    }

    if (
      signal.state === 'idle' &&
      !state.ptyHasActiveSpinner &&
      !state.ptyHasActiveBackgroundWorkers &&
      (state.openTurn || state.backgroundBusyHold || state.deferredBackgroundTurnEnd)
    ) {
      if (state.silenceFallbackTimer) {
        clearTimeout(state.silenceFallbackTimer)
        state.silenceFallbackTimer = undefined
      }
      const remaining = this.silenceFallbackMs - (this.now() - state.lastTranscriptEventAt)
      if (
        signal.source !== 'interrupt_prompt' &&
        remaining > 0 &&
        state.openTurn &&
        !state.deferredBackgroundTurnEnd
      ) {
        state.silenceFallbackTimer = setTimeout(() => {
          state.silenceFallbackTimer = undefined
          void this.syncTerminal(signal.sessionId).catch(() => undefined)
        }, remaining + 5)
        state.silenceFallbackTimer.unref?.()
      } else {
        void this.syncTerminal(signal.sessionId).catch(() => undefined)
      }
    }
  }

  syncTerminal(terminalSessionId: string): Promise<IngestCliHookResult> {
    const state = this.states.get(terminalSessionId)
    if (!state) return Promise.resolve({ ok: false, syncedCount: 0 })
    return this.enqueue(state, {})
  }

  async ingestHook(input: IngestCliHookInput): Promise<IngestCliHookResult> {
    this.pruneIdleHookStates()
    let state = input.terminalSessionId ? this.states.get(input.terminalSessionId) : undefined
    if (!state && input.agentId) {
      const provider = normalizeSyncCliId(input.cliId)
      for (const s of this.states.values()) {
        if (s.agentId === input.agentId && (!provider || s.provider === provider)) {
          state = s
          break
        }
      }
    }
    if (!state) {
      const provider = normalizeSyncCliId(input.cliId)
      if (!input.agentId || !provider) return { ok: false, syncedCount: 0 }
      const key = `hook:${input.agentId}:${provider}:${input.remoteSessionId ?? input.transcriptPath ?? ''}`
      state = this.states.get(key)
      if (!state) {
        state = this.newState({
          terminalSessionId: key,
          agentId: input.agentId,
          cliId: input.cliId!,
          provider,
          cwd: input.cwd ?? process.cwd(),
          ctx: { accountId: input.accountId, workspaceId: input.workspaceId },
          registered: false,
        })
        this.states.set(key, state)
      }
    }
    state.lastActivityAt = Date.now()
    if (input.workspaceId) state.ctx.workspaceId = input.workspaceId
    if (input.accountId) state.ctx.accountId = input.accountId
    if (input.cwd && !state.cwd) state.cwd = input.cwd
    const isStop = STOP_EVENTS.has(String(input.event ?? '').trim().toLowerCase())
    try {
      return await this.enqueue(state, {
        remoteSessionId: input.remoteSessionId?.trim() || undefined,
        transcriptPath: input.transcriptPath?.trim() || undefined,
        stop: isStop,
      })
    } finally {
      if (!state.registered && isStop && state.inflight === 0) {
        this.dropState(state)
      }
    }
  }

  isAgentBusy(agentId: string): boolean {
    const clean = agentId?.trim()
    if (!clean) return false
    for (const s of this.states.values()) {
      if (s.agentId === clean && (s.openTurn || s.backgroundBusyHold)) return true
    }
    return false
  }

  getBusyAgentIds(): string[] {
    const ids = new Set<string>()
    for (const s of this.states.values()) {
      if (s.openTurn || s.backgroundBusyHold) ids.add(s.agentId)
    }
    return [...ids]
  }

  async flushAndUnregister(terminalSessionId: string): Promise<IngestCliHookResult> {
    const state = this.states.get(terminalSessionId)
    if (!state) return { ok: false, syncedCount: 0 }
    state.nextPollAt = undefined
    this.scheduleNextPoll()
    try {
      return await this.enqueue(state, { stop: true, closing: true })
    } finally {
      this.dropState(state)
    }
  }

  disposeAll(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    const busyToIdle = new Map<string, CliSyncContext>()
    for (const s of this.states.values()) {
      s.nextPollAt = undefined
      if (s.silenceFallbackTimer) clearTimeout(s.silenceFallbackTimer)
      s.silenceFallbackTimer = undefined
      if (s.openTurn || s.backgroundBusyHold) {
        if (!busyToIdle.has(s.agentId)) busyToIdle.set(s.agentId, s.ctx)
        s.openTurn = undefined
        s.backgroundBusyHold = false
        s.deferredBackgroundTurnEnd = undefined
      }
    }
    this.states.clear()
    this.claimedFiles.clear()
    this.seenByAgent.clear()
    this.seededAgents.clear()
    for (const [agentId, ctx] of busyToIdle) {
      this.emitAgentStatusSafe(agentId, 'idle', ctx)
    }
  }

  // ───────────── internals ─────────────

  /**
   * Single shared self-staggering poll timer across all registered CLI terminals.
   * Replaces per-terminal `setInterval` timers so 10+ terminals share 1 timer handle
   * and never execute synchronous filesystem scans in a thundering-herd burst.
   */
  private scheduleNextPoll(overrideDelayMs?: number): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    let minNextPollAt = Number.POSITIVE_INFINITY
    for (const s of this.states.values()) {
      if (!s.registered || !s.provider || s.nextPollAt === undefined) continue
      if (s.nextPollAt < minNextPollAt) {
        minNextPollAt = s.nextPollAt
      }
    }
    if (!Number.isFinite(minNextPollAt)) return
    const delay =
      overrideDelayMs !== undefined
        ? Math.max(1, Math.floor(overrideDelayMs))
        : Math.max(0, minNextPollAt - this.now())
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      this.runPollTick()
    }, delay)
    this.pollTimer.unref?.()
  }

  private runPollTick(): void {
    const now = this.now()
    let registeredCount = 0
    let picked: SyncState | null = null
    let hasOtherDue = false

    for (const s of this.states.values()) {
      if (!s.registered || !s.provider || s.nextPollAt === undefined) continue
      registeredCount += 1
      if (s.nextPollAt > now) continue
      if (s.inflight > 0) {
        s.nextPollAt = now + this.pollIntervalMs
        continue
      }
      if (!picked) {
        picked = s
      } else if (s.nextPollAt < picked.nextPollAt!) {
        hasOtherDue = true
        picked = s
      } else {
        hasOtherDue = true
      }
    }

    if (picked) {
      picked.nextPollAt = now + this.pollIntervalMs
      void this.syncTerminal(picked.terminalSessionId).catch(() => undefined)
      if (hasOtherDue && registeredCount > 1) {
        const staggerMs = Math.max(25, Math.floor(this.pollIntervalMs / registeredCount))
        this.scheduleNextPoll(staggerMs)
        return
      }
    }

    this.scheduleNextPoll()
  }

  private scanContext(state: SyncState): DriverScanContext {
    return { homeDir: this.homeDir, cwd: state.cwd, startedAt: state.startedAt }
  }

  private discoverContext(state: SyncState): DriverDiscoverContext {
    return {
      ...this.scanContext(state),
      baseline: state.baseline,
      filePath: state.filePath,
      terminalSessionId: state.terminalSessionId,
      claimedFiles: this.claimedFiles,
      now: this.now(),
      lastUserSubmitAt: state.lastUserSubmitAt,
      requireInputBeforeDiscovery: state.requireInputBeforeDiscovery,
    }
  }

  private notifyCursorCommittedIfChanged(state: SyncState): void {
    if (!state.filePath || !this.onCursorCommitted) return
    const isJsonSnapshot = state.provider ? Boolean(DRIVERS[state.provider].isJsonSnapshot) : false
    const next: CommittedCursorInfo = {
      filePath: state.filePath,
      byteOffset: isJsonSnapshot ? state.gemini.size : state.cursor.byteOffset,
      ...(state.cursor.ino !== undefined ? { ino: state.cursor.ino } : {}),
      ...(isJsonSnapshot ? { messageCount: state.gemini.messageCount } : {}),
      ...(state.remoteSessionId ? { remoteSessionId: state.remoteSessionId } : {}),
    }
    const prev = state.lastCommittedCursor
    if (
      prev &&
      prev.filePath === next.filePath &&
      prev.byteOffset === next.byteOffset &&
      prev.ino === next.ino &&
      prev.messageCount === next.messageCount &&
      prev.remoteSessionId === next.remoteSessionId
    ) {
      return
    }
    state.lastCommittedCursor = next
    try {
      this.onCursorCommitted(state.terminalSessionId, next)
    } catch {
      /* best-effort cursor persistence */
    }
  }

  private emitAgentStatusSafe(
    agentId: string,
    status: 'idle' | 'running',
    ctx: CliSyncContext,
    step?: number,
  ): void {
    try {
      this.sink.emitAgentStatus?.(agentId, status, ctx, step)
    } catch {
      /* best-effort status callback */
    }
  }

  private cleanupAgentCachesIfUnused(agentId: string): void {
    for (const s of this.states.values()) {
      if (s.agentId === agentId) return
    }
    this.seenByAgent.delete(agentId)
    this.seededAgents.delete(agentId)
  }

  private newState(
    p: Pick<SyncState, 'terminalSessionId' | 'agentId' | 'cliId' | 'provider' | 'cwd' | 'ctx' | 'registered'> & {
      startedAt?: number
      hasInitialPrompt?: boolean
      requireInputBeforeDiscovery?: boolean
    },
  ): SyncState {
    const now = this.now()
    const startedAt = typeof p.startedAt === 'number' && Number.isFinite(p.startedAt) ? p.startedAt : now
    return {
      terminalSessionId: p.terminalSessionId,
      agentId: p.agentId,
      cliId: p.cliId,
      provider: p.provider,
      cwd: p.cwd,
      ctx: p.ctx,
      registered: p.registered,
      startedAt,
      lastActivityAt: now,
      lastTranscriptEventAt: now,
      cursor: { byteOffset: 0 },
      gemini: { mtimeMs: 0, size: 0, messageCount: 0 },
      baseline: new Set(),
      parse: createParseContext(this.maxToolDetailChars),
      seededOffset: 0,
      needsPrescan: false,
      lastPtyOutputAt: 0,
      lastPtyInterruptAt: 0,
      lastUserSubmitAt: p.hasInitialPrompt ? startedAt : 0,
      requireInputBeforeDiscovery: Boolean(p.requireInputBeforeDiscovery),
      ptyHasActiveSpinner: false,
      ptyHasActiveBackgroundWorkers: false,
      ptyReportedWorking: false,
      backgroundBusyHold: false,
      chain: Promise.resolve(),
      inflight: 0,
    }
  }

  private pruneIdleHookStates(now = this.now()): void {
    for (const s of this.states.values()) {
      if (!s.registered && s.inflight === 0 && now - s.lastActivityAt > this.unregisteredHookTtlMs) {
        this.dropState(s)
      }
    }
  }

  private dropState(state: SyncState): void {
    const hadPoll = state.nextPollAt !== undefined
    state.nextPollAt = undefined
    if (state.silenceFallbackTimer) clearTimeout(state.silenceFallbackTimer)
    state.silenceFallbackTimer = undefined
    const wasBusy = Boolean(state.openTurn || state.backgroundBusyHold)
    state.openTurn = undefined
    state.backgroundBusyHold = false
    state.deferredBackgroundTurnEnd = undefined
    if (this.states.get(state.terminalSessionId) === state) this.states.delete(state.terminalSessionId)
    for (const [file, tid] of this.claimedFiles) if (tid === state.terminalSessionId) this.claimedFiles.delete(file)
    if (hadPoll) this.scheduleNextPoll()
    if (wasBusy && !this.isAgentBusy(state.agentId)) {
      this.emitAgentStatusSafe(state.agentId, 'idle', state.ctx)
    }
    this.cleanupAgentCachesIfUnused(state.agentId)
  }

  private enqueue(
    state: SyncState,
    opts: { remoteSessionId?: string; transcriptPath?: string; stop?: boolean; closing?: boolean },
  ): Promise<IngestCliHookResult> {
    state.inflight++
    const run = state.chain.then(() => this.syncNow(state, opts))
    state.chain = run.catch(() => undefined).finally(() => {
      state.inflight--
    })
    return run.catch(() => ({ ok: false, agentId: state.agentId, remoteSessionId: state.remoteSessionId, syncedCount: 0 }))
  }

  private adoptFile(state: SyncState, driver: CliSyncDriver, file: string, sid?: string): void {
    if (state.filePath) this.claimedFiles.delete(state.filePath)
    state.filePath = file
    state.cursor = { byteOffset: 0 }
    state.seededOffset = 0
    state.needsPrescan = false
    this.claimedFiles.set(file, state.terminalSessionId)
    const id = sid ?? driver.sessionIdFromFile(file)
    if (id) state.remoteSessionId = id
    if (driver.resetParseContextOnAdopt) {
      state.parse = createParseContext(this.maxToolDetailChars)
    }
  }

  private seenSet(agentId: string): Set<string> {
    let seen = this.seenByAgent.get(agentId)
    if (!seen) {
      seen = new Set()
      this.seenByAgent.set(agentId, seen)
    }
    return seen
  }

  private rememberSeen(seen: Set<string>, externalId: string): void {
    if (!externalId || seen.has(externalId)) return
    seen.add(externalId)
    while (seen.size > this.maxSeenPerAgent) {
      const oldest = seen.values().next().value
      if (oldest === undefined) break
      seen.delete(oldest)
    }
  }

  /** 首次写入前，把时间线里已有事件的 externalId 灌入去重集合。 */
  private async ensureAgentSeeded(state: SyncState): Promise<void> {
    if (this.seededAgents.has(state.agentId)) return
    const record = await this.sink.getSession(state.agentId, state.ctx)
    const seen = this.seenSet(state.agentId)
    for (const ev of record?.events ?? []) {
      const ext = (ev as { externalId?: unknown }).externalId
      if (typeof ext === 'string' && ext) {
        this.rememberSeen(seen, ext)
        if (ev.type === 'assistant/message' && ext.startsWith('codex:callmsg:') && Array.isArray(ev.tool_calls)) {
          for (const tc of ev.tool_calls) {
            if (tc?.id) this.rememberSeen(seen, `codex:callmsg:${tc.id}`)
          }
        }
      }
    }
    this.seededAgents.add(state.agentId)
  }

  /** 查询会话已有最大轮次号及未闭合轮次（不修改 state，避免写入失败后重试跳号）。 */
  private async sessionTurnInfo(state: SyncState): Promise<{ maxTurn: number; openTurn: number | null }> {
    let maxTurn = state.turnCounter ?? 0
    let openTurn: number | null = null
    const record = await this.sink.getSession(state.agentId, state.ctx)
    let turnStarts = 0
    for (const ev of record?.events ?? []) {
      if (ev.type === 'turn/start') {
        turnStarts++
        const n = (ev as { turn?: unknown }).turn
        if (typeof n === 'number' && Number.isFinite(n)) {
          maxTurn = Math.max(maxTurn, n)
          openTurn = n
        } else {
          openTurn = Math.max(maxTurn, turnStarts)
        }
      } else if (ev.type === 'turn/end') {
        openTurn = null
      }
    }
    return { maxTurn: Math.max(maxTurn, turnStarts), openTurn }
  }

  /** 将解析出的裸事件补齐 turn/start、step/start、step/end、turn/end 生命周期，使 Web 端展示完整轮次统计。 */
  private async expandWithTurnEnvelope(
    state: SyncState,
    fresh: CliSyncSessionEventInput[],
    seen: Set<string>,
    opts: { stop?: boolean; closing?: boolean },
  ): Promise<{ events: CliSyncSessionEventInput[]; resumedOpenTurn?: number }> {
    const out: CliSyncSessionEventInput[] = []
    let open = state.openTurn ? { ...state.openTurn } : undefined
    let resumedOpenTurn: number | undefined
    let lastContentType = state.lastAppendedType
    let cachedTurnInfo: { maxTurn: number; openTurn: number | null } | undefined

    const getTurnInfo = async (): Promise<{ maxTurn: number; openTurn: number | null }> => {
      if (!cachedTurnInfo) cachedTurnInfo = await this.sessionTurnInfo(state)
      return cachedTurnInfo
    }

    const allocateTurn = async (): Promise<number> => {
      const info = await getTurnInfo()
      info.maxTurn += 1
      info.openTurn = null
      return info.maxTurn
    }

    const resolveTurnForUnopenedEnd = async (): Promise<number> => {
      const info = await getTurnInfo()
      if (info.openTurn !== null) {
        const turn = info.openTurn
        info.openTurn = null
        return turn
      }
      return allocateTurn()
    }

    const hasTrailingTurnEnd = (startIndex: number): boolean => {
      for (let j = startIndex + 1; j < fresh.length; j++) {
        const next = fresh[j]!
        if (next.type === 'user/message') return false
        if (next.type === 'turn/end') return true
      }
      return false
    }

    const shouldOpenTurnForActivity = (ev: CliSyncSessionEventInput, index: number): boolean => {
      if (ev.type === 'tool/call' || ev.type === 'tool/result' || ev.type === 'assistant/chunk') return true
      if (ev.type === 'assistant/message') {
        if (ev.tool_calls && ev.tool_calls.length > 0) return true
        if (opts.stop || hasTrailingTurnEnd(index)) return false
        return true
      }
      return false
    }

    const ensureOpenTurn = async (ev: CliSyncSessionEventInput): Promise<void> => {
      if (open) return
      const info = await getTurnInfo()
      if (info.openTurn !== null) {
        // Session already has an unclosed turn/start (e.g. host restarted or resumed mid-turn):
        // adopt it without emitting a duplicate turn/start.
        open = { turn: info.openTurn, step: 0, stepOpen: true, sawToolResultInStep: false }
        resumedOpenTurn = info.openTurn
        info.openTurn = null
        return
      }
      const turn = await allocateTurn()
      const turnStartExt = ev.externalId ? `${ev.externalId}:turn-start` : undefined
      out.push({
        type: 'turn/start',
        turn,
        ...(turnStartExt ? { externalId: turnStartExt } : {}),
      })
      out.push({
        type: 'step/start',
        turn,
        step: 0,
        ...(ev.externalId ? { externalId: `${ev.externalId}:step-start` } : {}),
      })
      open = { turn, step: 0, stepOpen: true, sawToolResultInStep: false }
    }

    const closeOpenTurn = (reason: string, externalId?: string) => {
      if (!open) return
      if (open.stepOpen) {
        out.push({
          type: 'step/end',
          turn: open.turn,
          step: open.step,
          ...(externalId ? { externalId: `${externalId}:step-end` } : {}),
        })
      }
      out.push({
        type: 'turn/end',
        turn: open.turn,
        reason,
        ...(externalId ? { externalId } : {}),
      })
      open = undefined
      lastContentType = 'turn/end'
    }

    for (let i = 0; i < fresh.length; i++) {
      const ev = fresh[i]!
      if (ev.type === 'user/message') {
        const turnStartExt = ev.externalId ? `${ev.externalId}:turn-start` : undefined
        const resumingSameTurn = Boolean(turnStartExt && seen.has(turnStartExt) && open)
        if (!resumingSameTurn) {
          if (open) {
            closeOpenTurn('interrupted', ev.externalId ? `${ev.externalId}:prev-end` : undefined)
          }
          const turn = await allocateTurn()
          out.push({
            type: 'turn/start',
            turn,
            ...(turnStartExt ? { externalId: turnStartExt } : {}),
          })
          open = { turn, step: 0, stepOpen: false, sawToolResultInStep: false }
        }
        out.push({ ...ev, kind: ev.kind ?? 'wake' })
        if (!open!.stepOpen) {
          out.push({
            type: 'step/start',
            turn: open!.turn,
            step: 0,
            ...(ev.externalId ? { externalId: `${ev.externalId}:step-start` } : {}),
          })
          open = { turn: open!.turn, step: 0, stepOpen: true, sawToolResultInStep: false }
        }
        lastContentType = 'user/message'
        continue
      }

      if (ev.type === 'assistant/chunk' || ev.type === 'assistant/message' || ev.type === 'tool/call') {
        if (!open && shouldOpenTurnForActivity(ev, i)) {
          await ensureOpenTurn(ev)
        }
        if (open && open.sawToolResultInStep) {
          if (open.stepOpen) {
            out.push({
              type: 'step/end',
              turn: open.turn,
              step: open.step,
              ...(ev.externalId ? { externalId: `${ev.externalId}:prev-step-end` } : {}),
            })
          }
          open = { turn: open.turn, step: open.step + 1, stepOpen: true, sawToolResultInStep: false }
          out.push({
            type: 'step/start',
            turn: open.turn,
            step: open.step,
            ...(ev.externalId ? { externalId: `${ev.externalId}:step-start` } : {}),
          })
        }
        out.push(ev)
        lastContentType = ev.type
        continue
      }

      if (ev.type === 'tool/result') {
        if (!open && shouldOpenTurnForActivity(ev, i)) {
          await ensureOpenTurn(ev)
        }
        out.push(ev)
        if (open) open.sawToolResultInStep = true
        lastContentType = ev.type
        continue
      }

      if (ev.type === 'turn/end') {
        if (open) {
          closeOpenTurn(ev.reason ?? 'end_turn', ev.externalId)
        } else if (typeof ev.turn === 'number' && Number.isFinite(ev.turn)) {
          out.push(ev)
          lastContentType = 'turn/end'
        } else {
          const info = await getTurnInfo()
          if (info.openTurn !== null) {
            const turn = info.openTurn
            info.openTurn = null
            out.push({ ...ev, turn, reason: ev.reason ?? 'end_turn' })
            lastContentType = 'turn/end'
          } else if (lastContentType && lastContentType !== 'turn/end') {
            const turn = await allocateTurn()
            out.push({ ...ev, turn, reason: ev.reason ?? 'end_turn' })
            lastContentType = 'turn/end'
          }
          // Skip orphaned turn/end when no turn is open and no content preceded it
        }
        continue
      }

      out.push(ev)
      lastContentType = ev.type
    }

    if (opts.stop && lastContentType === 'assistant/message') {
      const ext = `stop:${state.remoteSessionId ?? state.terminalSessionId}:${state.lastSeq ?? 0}`
      if (open) closeOpenTurn('end_turn', ext)
      else {
        const turn = await resolveTurnForUnopenedEnd()
        out.push({ type: 'turn/end', turn, reason: 'end_turn', externalId: ext })
      }
    } else if (opts.closing && open) {
      const closeReason =
        lastContentType === 'assistant/message' ||
        lastContentType === 'assistant/chunk' ||
        lastContentType === 'tool/call' ||
        lastContentType === 'tool/result'
          ? 'end_turn'
          : 'stopped'
      closeOpenTurn(closeReason, `close:${state.remoteSessionId ?? state.terminalSessionId}:${open.turn}:${state.lastSeq ?? 0}`)
    }
    return { events: out, ...(resumedOpenTurn !== undefined ? { resumedOpenTurn } : {}) }
  }

  private async appendSyntheticTurnClose(
    state: SyncState,
    seen: Set<string>,
    reason: string,
    externalId: string,
  ): Promise<number> {
    const open = state.openTurn
    if (!open) return 0
    let count = 0
    const events: CliSyncSessionEventInput[] = []
    if (open.stepOpen) {
      events.push({
        type: 'step/end',
        turn: open.turn,
        step: open.step,
        externalId: `${externalId}:step-end`,
      })
    }
    events.push({
      type: 'turn/end',
      turn: open.turn,
      reason,
      externalId,
    })
    for (const ev of events) {
      if (ev.externalId && seen.has(ev.externalId)) continue
      const res = await this.sink.appendEvent(state.agentId, ev, state.ctx)
      if (ev.externalId) this.rememberSeen(seen, ev.externalId)
      count++
      const seq = res && typeof res === 'object' ? res.seq : undefined
      if (typeof seq === 'number') state.lastSeq = Math.max(state.lastSeq ?? 0, seq)
    }
    state.turnCounter = Math.max(state.turnCounter ?? 0, open.turn)
    state.openTurn = undefined
    state.backgroundBusyHold = false
    state.ptyReportedWorking = false
    state.deferredBackgroundTurnEnd = undefined
    state.lastAppendedType = 'turn/end'
    if (!this.isAgentBusy(state.agentId)) {
      this.emitAgentStatusSafe(state.agentId, 'idle', state.ctx)
    }
    return count
  }

  private async settlePtyAndWatchdogState(
    state: SyncState,
    seen: Set<string>,
    opts: { closing?: boolean },
  ): Promise<number> {
    if (opts.closing) return 0
    const currentNow = this.now()

    // 1. agy background workers cleared & PTY settled on idle
    if (!state.ptyHasActiveBackgroundWorkers && state.ptySignalState === 'idle' && !state.ptyHasActiveSpinner) {
      if (state.deferredBackgroundTurnEnd && state.openTurn) {
        const deferred = state.deferredBackgroundTurnEnd
        const ext = deferred.externalId ?? `bg-idle:${state.terminalSessionId}:${state.openTurn.turn}`
        return this.appendSyntheticTurnClose(state, seen, deferred.reason, ext)
      }
      if ((state.backgroundBusyHold || state.ptyReportedWorking) && !state.openTurn) {
        state.backgroundBusyHold = false
        state.ptyReportedWorking = false
        state.deferredBackgroundTurnEnd = undefined
        if (!this.isAgentBusy(state.agentId)) {
          this.emitAgentStatusSafe(state.agentId, 'idle', state.ctx)
        }
        return 0
      }
    }

    // 1b. Non-openTurn stuck working/backgroundBusyHold recovery when PTY never matched IDLE_PROMPT_RE
    if (!state.openTurn) {
      if (state.ptyHasActiveBackgroundWorkers || state.ptyHasActiveSpinner || state.ptySignalState === 'waiting') {
        return 0
      }
      if (state.backgroundBusyHold) {
        const clearedAt = state.ptyBackgroundWorkersClearedAt ?? Math.max(state.lastPtyOutputAt, state.ptySignalAt ?? 0)
        if (currentNow - clearedAt >= this.silenceFallbackMs) {
          state.backgroundBusyHold = false
          state.ptyReportedWorking = false
          state.deferredBackgroundTurnEnd = undefined
          if (!this.isAgentBusy(state.agentId)) {
            this.emitAgentStatusSafe(state.agentId, 'idle', state.ctx)
          }
        }
        return 0
      }
      if (state.ptyReportedWorking && this.staleTurnTimeoutMs > 0) {
        const lastActivity = Math.max(state.lastTranscriptEventAt, state.lastPtyOutputAt, state.ptySignalAt ?? 0)
        if (currentNow - lastActivity >= this.staleTurnTimeoutMs) {
          state.ptyReportedWorking = false
          if (!this.isAgentBusy(state.agentId)) {
            this.emitAgentStatusSafe(state.agentId, 'idle', state.ctx)
          }
        }
      }
      return 0
    }
    if (state.ptyHasActiveBackgroundWorkers) return 0

    const transcriptQuietMs = currentNow - state.lastTranscriptEventAt

    // 2. L2 Orca-style Silence Fallback (or immediate explicit `interrupt_prompt` confirmation)
    const immediateInterrupt =
      state.ptySignalSource === 'interrupt_prompt' &&
      state.ptySignalState === 'idle' &&
      !state.ptyHasActiveSpinner &&
      (state.ptySignalAt ?? 0) >= state.lastTranscriptEventAt
    if (
      immediateInterrupt ||
      (state.ptySignalState === 'idle' &&
        !state.ptyHasActiveSpinner &&
        (state.ptySignalAt ?? 0) >= state.lastTranscriptEventAt &&
        transcriptQuietMs >= this.silenceFallbackMs)
    ) {
      const interrupted =
        immediateInterrupt ||
        (state.lastPtyInterruptAt > 0 && state.lastPtyInterruptAt >= state.lastTranscriptEventAt - 2_000)
      const reason =
        immediateInterrupt
          ? 'cancelled'
          : (state.deferredBackgroundTurnEnd?.reason ?? (interrupted ? 'cancelled' : 'end_turn'))
      const ext =
        state.deferredBackgroundTurnEnd?.externalId ??
        `pty-idle:${state.terminalSessionId}:${state.openTurn.turn}`
      return this.appendSyntheticTurnClose(state, seen, reason, ext)
    }

    // 3. L3 Stale Watchdog: zero PTY output AND zero transcript growth AND no active spinner for staleTurnTimeoutMs
    if (
      this.staleTurnTimeoutMs > 0 &&
      !state.ptyHasActiveSpinner &&
      state.ptySignalState !== 'waiting'
    ) {
      const lastActivity = Math.max(state.lastTranscriptEventAt, state.lastPtyOutputAt)
      if (currentNow - lastActivity >= this.staleTurnTimeoutMs) {
        const interrupted =
          state.lastPtyInterruptAt > 0 && state.lastPtyInterruptAt >= state.lastTranscriptEventAt - 2_000
        const reason = interrupted ? 'cancelled' : 'end_turn'
        const ext = `stale-watchdog:${state.terminalSessionId}:${state.openTurn.turn}`
        return this.appendSyntheticTurnClose(state, seen, reason, ext)
      }
    }

    return 0
  }

  private async syncNow(
    state: SyncState,
    opts: { remoteSessionId?: string; transcriptPath?: string; stop?: boolean; closing?: boolean },
  ): Promise<IngestCliHookResult> {
    const fail = (): IngestCliHookResult => ({ ok: false, agentId: state.agentId, remoteSessionId: state.remoteSessionId, syncedCount: 0 })
    if (!state.provider) return fail()
    const driver = DRIVERS[state.provider]

    if (opts.closing) {
      state.ptyHasActiveBackgroundWorkers = false
      state.backgroundBusyHold = false
      state.ptyReportedWorking = false
    }

    // 1. hook 提供的 sid / transcriptPath
    if (opts.transcriptPath && opts.transcriptPath !== state.filePath) {
      const sid = opts.remoteSessionId ?? driver.sessionIdFromFile(opts.transcriptPath)
      this.adoptFile(state, driver, opts.transcriptPath, sid)
      state.gemini = { mtimeMs: 0, size: 0, messageCount: 0 }
    } else if (opts.remoteSessionId && opts.remoteSessionId !== state.remoteSessionId) {
      state.remoteSessionId = opts.remoteSessionId
      if (!state.filePath) {
        const file = driver.locateSessionFile(this.scanContext(state), opts.remoteSessionId)
        if (file) this.adoptFile(state, driver, file, opts.remoteSessionId)
      }
    }

    // 2. 发现新文件（fresh session / fork）
    if (!driver.isJsonSnapshot && state.registered) {
      const found = driver.discoverNewFile(this.discoverContext(state))
      // 尚未追踪任何文件 ⇒ fresh session；或 --resume 种子文件至今没有任何增长而出现新文件 ⇒ CLI fork 了新会话，
      // 改追新文件（其中回放的历史靠 externalId 去重）。
      // 注意：agy 的 brain 目录全局共享且 `--resume` 永远续写原目录，禁止空闲已绑定的 agy 终端借 untouchedSeed 抢占其他终端新建的会话。
      const untouchedSeed =
        driver.allowUntouchedSeedFork && state.seededOffset > 0 && state.cursor.byteOffset === state.seededOffset
      if (found && (!state.filePath || untouchedSeed)) this.adoptFile(state, driver, found)
    }

    const seen = this.seenSet(state.agentId)
    if (!state.filePath) {
      const settled = await this.settlePtyAndWatchdogState(state, seen, opts)
      return { ok: true, agentId: state.agentId, remoteSessionId: state.remoteSessionId, syncedCount: settled }
    }

    // 3. 读取
    const toAppend: CliSyncSessionEventInput[] = []
    let commit: () => void = () => undefined
    let observedFileSize: number | undefined

    const snapshotReader = driver.readSnapshot ?? (state.filePath.endsWith('.json') ? geminiDriver.readSnapshot : undefined)
    if (snapshotReader) {
      const r = await snapshotReader(state.filePath, state.gemini, state.parse, (nextGemini, nextCursor) => {
        state.gemini = nextGemini
        state.cursor = nextCursor
      })
      if (r.sessionId && !state.remoteSessionId) state.remoteSessionId = r.sessionId
      toAppend.push(...r.events)
      observedFileSize = r.fileSize
      commit = r.commit
    } else {
      if (state.needsPrescan) {
        state.needsPrescan = false
        const pre = await readIncrementalJsonl(state.filePath, { byteOffset: 0 }, { endOffset: state.seededOffset })
        for (const line of pre.lines) {
          for (const ev of driver.parseLine?.(line, state.parse, state.remoteSessionId) ?? []) {
            if (ev.externalId) this.rememberSeen(seen, ev.externalId)
          }
        }
        // Preserve unresolved pendingTurnEnd across mid-turn restart prescan so a Claude turn
        // that ended right before Host restart is never left stuck in `working`.
        const unresolvedPendingTurnEnd = state.parse.pendingTurnEnd
        state.parse.lastMessageKey = undefined
        state.parse.codexPendingUsage = undefined
        state.parse.countedUsageMessageIds = undefined
        state.parse.agyPendingTools = undefined
        state.parse.suppressHandoffTurn = undefined
        state.parse.pendingTurnEnd =
          unresolvedPendingTurnEnd && !seen.has(unresolvedPendingTurnEnd.externalId)
            ? unresolvedPendingTurnEnd
            : undefined
      }
      const r = await readIncrementalJsonl(state.filePath, state.cursor)
      if (r.reset) {
        state.parse = createParseContext(this.maxToolDetailChars)
        state.seededOffset = 0
      }
      if (r.exists) {
        observedFileSize = r.cursor.byteOffset
      }
      for (const line of r.lines) toAppend.push(...(driver.parseLine?.(line, state.parse, state.remoteSessionId) ?? []))
      if (driver.flushPending && (r.lines.length === 0 || opts.stop)) toAppend.push(...driver.flushPending(state.parse))
      if (driver.adoptParsedSessionId && state.parse.sessionId && !state.remoteSessionId) {
        state.remoteSessionId = state.parse.sessionId
      }
      commit = () => {
        state.cursor = r.cursor
      }
    }

    if (observedFileSize !== undefined) {
      state.lastTranscriptFileSize = observedFileSize
    }

    // 4. 去重（需先灌入时间线已有的 externalId）并补齐 turn/step 生命周期
    if (toAppend.length > 0 || opts.stop) await this.ensureAgentSeeded(state)
    const fresh = toAppend.filter((ev) => {
      if (ev.externalId && seen.has(ev.externalId)) return false
      // Defense-in-depth: never emit an orphaned historical reasoning chunk whose sibling
      // assistant/message or turn/end from the same step was already synced in an earlier run.
      if (ev.type === 'assistant/chunk' && ev.channel === 'reasoning' && ev.externalId?.endsWith(':think')) {
        const prefix = ev.externalId.slice(0, -':think'.length)
        if (seen.has(`${prefix}:assistant`) || seen.has(`${prefix}:end`)) return false
      }
      return true
    })
    const { events: coalesced, mergedExternalIds } = coalesceBatchToolCalls(fresh)
    const { events: rawDeliver, resumedOpenTurn } = await this.expandWithTurnEnvelope(state, coalesced, seen, opts)

    // Hold interim agy coordinator turn/end while PTY footer reports active background swarm/subagent workers
    let toDeliver = rawDeliver
    if (driver.supportsBackgroundWorkers && state.ptyHasActiveBackgroundWorkers && !opts.closing) {
      const filtered: CliSyncSessionEventInput[] = []
      for (let i = 0; i < rawDeliver.length; i++) {
        const ev = rawDeliver[i]!
        const next = rawDeliver[i + 1]
        if (
          ev.type === 'step/end' &&
          next?.type === 'turn/end' &&
          next.reason !== 'cancelled' &&
          next.reason !== 'error'
        ) {
          continue
        }
        if (ev.type === 'turn/end' && ev.reason !== 'cancelled' && ev.reason !== 'error') {
          state.deferredBackgroundTurnEnd = {
            reason: ev.reason ?? 'complete',
            ...(ev.externalId ? { externalId: ev.externalId } : {}),
          }
          continue
        }
        filtered.push(ev)
      }
      toDeliver = filtered
    }

    // 5. 追加（失败则不提交 cursor，下次重读靠 externalId 去重，openTurn 随真实写入同步推进）
    let synced = 0
    let resumedActive = false
    for (const ev of toDeliver) {
      if (ev.externalId && seen.has(ev.externalId)) continue
      const res = await this.sink.appendEvent(state.agentId, ev, state.ctx)
      if (ev.externalId) this.rememberSeen(seen, ev.externalId)
      const mergedIds = mergedExternalIds.get(ev)
      if (mergedIds) {
        for (const extraId of mergedIds) this.rememberSeen(seen, extraId)
      }
      synced++
      if (
        !state.openTurn &&
        !resumedActive &&
        resumedOpenTurn !== undefined &&
        (ev.type === 'assistant/chunk' ||
          ev.type === 'assistant/message' ||
          ev.type === 'tool/call' ||
          ev.type === 'tool/result')
      ) {
        resumedActive = true
        state.openTurn = {
          turn: resumedOpenTurn,
          step: 0,
          stepOpen: true,
          sawToolResultInStep: ev.type === 'tool/result',
        }
        state.turnCounter = Math.max(state.turnCounter ?? 0, resumedOpenTurn)
        if (!opts.closing) {
          this.emitAgentStatusSafe(state.agentId, 'running', state.ctx, 0)
        }
      }
      if (ev.type === 'turn/start' && typeof ev.turn === 'number') {
        state.openTurn = { turn: ev.turn, step: 0, stepOpen: false, sawToolResultInStep: false }
        state.turnCounter = Math.max(state.turnCounter ?? 0, ev.turn)
        if (!opts.closing) {
          this.emitAgentStatusSafe(state.agentId, 'running', state.ctx, 0)
        }
      } else if (ev.type === 'step/start') {
        if (state.openTurn) {
          state.openTurn.step = ev.step ?? state.openTurn.step
          state.openTurn.stepOpen = true
          state.openTurn.sawToolResultInStep = false
          if (state.openTurn.step > 0 && !opts.closing) {
            this.emitAgentStatusSafe(state.agentId, 'running', state.ctx, state.openTurn.step)
          }
        }
      } else if (ev.type === 'tool/result') {
        if (state.openTurn) state.openTurn.sawToolResultInStep = true
      } else if (ev.type === 'step/end') {
        if (state.openTurn) state.openTurn.stepOpen = false
      } else if (ev.type === 'turn/end') {
        const hadOpenTurn = Boolean(state.openTurn || state.backgroundBusyHold)
        if (typeof ev.turn === 'number' && Number.isFinite(ev.turn)) {
          state.turnCounter = Math.max(state.turnCounter ?? 0, ev.turn)
        }
        state.openTurn = undefined
        state.deferredBackgroundTurnEnd = undefined
        if (!state.ptyHasActiveBackgroundWorkers) {
          state.backgroundBusyHold = false
        }
        if (hadOpenTurn && !this.isAgentBusy(state.agentId)) {
          this.emitAgentStatusSafe(state.agentId, 'idle', state.ctx)
        }
      }
      if (ev.type !== 'turn/start' && ev.type !== 'step/start' && ev.type !== 'step/end') {
        state.lastAppendedType = ev.type
      }
      const seq = res && typeof res === 'object' ? res.seq : undefined
      if (typeof seq === 'number') state.lastSeq = Math.max(state.lastSeq ?? 0, seq)
    }
    if (synced > 0) {
      state.lastTranscriptEventAt = this.now()
    }
    commit()
    this.notifyCursorCommittedIfChanged(state)

    // 5b. L2 silence fallback / agy background worker settle / L3 stale watchdog
    const settled = await this.settlePtyAndWatchdogState(state, seen, opts)
    synced += settled

    // 6. 持久化 remoteSessionId + syncedEventSeq
    const sid = state.remoteSessionId
    if (sid && state.cliId && (synced > 0 || sid !== state.persistedSid)) {
      const current = await this.sink.getSession(state.agentId, state.ctx)
      const cliKey = driver.persistedCliKey ? driver.persistedCliKey(state.cliId) : state.cliId
      const existingSeq = findAcpRemoteSessionForCli(current?.config, cliKey)?.syncedEventSeq ?? state.persistedSeq
      let latest: number | undefined
      if (synced > 0) {
        latest = state.lastSeq
        if (latest === undefined) {
          for (const ev of current?.events ?? []) latest = Math.max(latest ?? 0, ev.seq)
          if (latest !== undefined) state.lastSeq = latest
        }
      } else {
        // Never seed syncedEventSeq from pre-existing Web events when synced === 0; preserve prior high-water mark.
        latest = existingSeq
      }
      if (sid !== state.persistedSid || (synced > 0 && latest !== state.persistedSeq)) {
        const patch = buildCliRemoteSessionPatch(current?.config, cliKey, sid, latest)
        if (patch) {
          await this.sink.patchConfig(state.agentId, patch, state.ctx)
          state.persistedSid = sid
          state.persistedSeq = latest
        }
      }
    }
    state.lastActivityAt = this.now()
    return { ok: true, agentId: state.agentId, ...(sid ? { remoteSessionId: sid } : {}), syncedCount: synced }
  }
}
