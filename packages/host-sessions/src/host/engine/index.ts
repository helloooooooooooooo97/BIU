import { Service, type Context } from 'cordis'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import {
  acpEngineSessionKey,
  isSameAcpEngine,
  normalizeSessionAcpConfig,
  type SessionAcpConfig,
  type SessionConfig,
  type SessionRuntime,
  type SwitchEngineRequest,
  type SwitchEngineResponse,
} from '@biu/types/session'

export interface TerminalEngineProvisionInput {
  agentId: string
  cliId: string
  cwd?: string
  terminalSessionId?: string
  title?: string
  workspaceId?: string
  accountId?: string
  request?: unknown
}

export interface TerminalEngineSessionInfo {
  id: string
  cliId?: string
  agentId?: string
  title?: string
  cwd?: string
  exited?: boolean
}

export interface TerminalEngineProvisioner {
  provision(input: TerminalEngineProvisionInput): Promise<TerminalEngineSessionInfo>
  getBoundSession(agentId: string): TerminalEngineSessionInfo | null
}

export interface SwitchEngineOptions {
  workspaceId?: string
  accountId?: string
  request?: unknown
  setDefaultRuntime?: (runtime: SessionRuntime, acp?: SessionAcpConfig) => Promise<void>
}

function normalizeCliId(cliId?: string): string {
  const raw = String(cliId ?? '').trim().toLowerCase()
  if (!raw) return ''
  if (raw === 'claude') return 'claude-code'
  if (raw === 'antigravity') return 'agy'
  if (raw === 'cursor-agent' || raw === 'agent') return 'cursor'
  return raw
}

function stripRemoteSession(acp: SessionAcpConfig): SessionAcpConfig {
  const { remoteSessionId: _sid, syncedEventSeq: _seq, ...rest } = acp
  return rest
}

/**
 * Single authoritative entry point for atomic per-agent engine transitions:
 * Native <-> ACP <-> Terminal CLI <-> Release Terminal.
 *
 * Guarantees per-agent mutual exclusion and 6-step ordered handoff:
 * 1. Validate & idempotency check (including in-place ACP model/configOptions hot-switch).
 * 2. Await release of old runtime (flush transcript / save syncedEventSeq / cancel / kill).
 * 3. Persist updated session config (NEVER mutating global default unless `setAsDefault: true`).
 * 4. Initialize target runtime (e.g., spawn/reuse terminal-cli with post-flush handoff).
 * 5. Synchronize `AgentStateService`.
 * 6. Broadcast `agent/state` and return `SwitchEngineResponse`.
 */
export class AgentEngineCoordinator extends Service {
  private readonly locks = new Map<string, Promise<unknown>>()
  private terminalProvisioner: TerminalEngineProvisioner | null = null

  constructor(ctx: Context) {
    super(ctx, 'engineCoordinator')
  }

  registerTerminalProvisioner(provisioner: TerminalEngineProvisioner): () => void {
    this.terminalProvisioner = provisioner
    return () => {
      if (this.terminalProvisioner === provisioner) {
        this.terminalProvisioner = null
      }
    }
  }

  private runSerialized<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const key = agentId.trim()
    const prev = this.locks.get(key) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    const tracked = next.finally(() => {
      if (this.locks.get(key) === tracked) this.locks.delete(key)
    })
    this.locks.set(key, tracked)
    return next
  }

  async switchEngine(
    agentId: string,
    req: SwitchEngineRequest,
    opts: SwitchEngineOptions = {},
  ): Promise<SwitchEngineResponse> {
    const cleanId = agentId.trim()
    if (!cleanId) throw new Error('missing agentId')
    return this.runSerialized(cleanId, () => this.switchEngineLocked(cleanId, req, opts))
  }

  private async switchEngineLocked(
    agentId: string,
    req: SwitchEngineRequest,
    opts: SwitchEngineOptions,
  ): Promise<SwitchEngineResponse> {
    const sessionsSvc = this.ctx.get('sessions' as never) as unknown as Context['sessions']
    const agentStateSvc = this.ctx.get('agentState' as never) as unknown as Context['agentState']
    const agentsSvc = this.ctx.get('agents' as never) as unknown as Context['agents'] | undefined
    const record = await sessionsSvc.get(agentId)
    if (!record) {
      throw new Error('unknown session')
    }
    const currentSnapshot = agentStateSvc.getSnapshot(agentId, {
      config: record.config,
      events: record.events,
    })
    const currentKind = currentSnapshot.engine.kind

    // Step 1: Validate request & check idempotency / fast-path hot-switch
    if (req.kind === 'release-terminal') {
      if (currentKind !== 'terminal-cli') {
        return {
          ok: true,
          agentId,
          agentState: currentSnapshot,
          config: record.config ?? null,
        }
      }
      const terminalAdapter = agentsSvc?.getRuntimeAdapter?.('terminal-cli')
      if (terminalAdapter) {
        await terminalAdapter.release(agentId, { flush: true, reason: 'released to web engine' })
      } else {
        agentStateSvc.setTerminalBinding(agentId, null, {
          workspaceId: opts.workspaceId,
          accountId: opts.accountId,
        })
      }
      const freshRecord = await sessionsSvc.get(agentId)
      const nextState = agentStateSvc.notifyConfigChanged(agentId, freshRecord?.config, {
        scope: { workspaceId: opts.workspaceId, accountId: opts.accountId },
      })
      return {
        ok: true,
        agentId,
        agentState: nextState,
        config: freshRecord?.config ?? null,
      }
    }

    if (req.kind === 'terminal-cli') {
      if (!getRuntimeCapabilities().allowLocalDiskState) {
        throw new Error('terminal_desktop_only')
      }
      const cleanCliId = normalizeCliId(req.cliId)
      if (!cleanCliId || cleanCliId === 'biu') {
        throw new Error('invalid terminal cliId')
      }
      if (!this.terminalProvisioner) {
        throw new Error('terminal runtime unavailable')
      }

      // Idempotent reuse when already bound to the exact same external CLI
      const bound = this.terminalProvisioner.getBoundSession(agentId)
      if (bound && !bound.exited && normalizeCliId(bound.cliId) === cleanCliId) {
        const fallbackKind: SessionRuntime = record.config?.runtime === 'acp' ? 'acp' : 'native'
        const state = agentStateSvc.setTerminalBinding(
          agentId,
          { cliId: bound.cliId ?? req.cliId.trim(), terminalSessionId: bound.id, fallbackKind },
          { workspaceId: opts.workspaceId, accountId: opts.accountId },
        )
        return {
          ok: true,
          agentId,
          agentState: state,
          config: record.config ?? null,
          terminalSessionId: bound.id,
          terminalSession: bound,
        }
      }

      // Step 2: Release previous active runtime cleanly (await completion!)
      await this.releaseOldRuntime(agentId, currentKind, `switched to terminal-cli:${cleanCliId}`)

      // Step 3: Reload latest session record after Step 2 flush (preserve persisted fallbackKind)
      const freshRecord = (await sessionsSvc.get(agentId)) ?? record
      const fallbackKind: SessionRuntime = freshRecord.config?.runtime === 'acp' ? 'acp' : 'native'

      // Step 4: Provision new terminal-cli with post-flush handoff
      const session = await this.terminalProvisioner.provision({
        agentId,
        cliId: req.cliId.trim(),
        cwd: req.cwd,
        terminalSessionId: req.terminalSessionId,
        title: req.title,
        workspaceId: req.workspaceId ?? opts.workspaceId,
        accountId: opts.accountId,
        request: opts.request,
      })

      // Step 5 & 6: Synchronize AgentStateService & emit agent/state
      const nextState = agentStateSvc.setTerminalBinding(
        agentId,
        {
          cliId: session.cliId ?? req.cliId.trim(),
          terminalSessionId: session.id,
          fallbackKind,
        },
        { workspaceId: opts.workspaceId, accountId: opts.accountId },
      )
      return {
        ok: true,
        agentId,
        agentState: nextState,
        config: freshRecord.config ?? null,
        terminalSessionId: session.id,
        terminalSession: session,
      }
    }

    if (req.kind === 'acp') {
      if (!getRuntimeCapabilities().allowLocalDiskState) {
        throw new Error('acp_desktop_only')
      }
      const normalizedAcp = normalizeSessionAcpConfig(req.acp)
      if (!normalizedAcp?.command) {
        throw new Error('invalid ACP configuration')
      }

      // Fast-path: already on the SAME ACP engine -> hot-switch model/configOptions without tearing down process
      if (currentKind === 'acp' && isSameAcpEngine(record.config?.acp, normalizedAcp)) {
        const mergedAcp: SessionAcpConfig = {
          ...normalizedAcp,
          ...(record.config?.acp?.remoteSessionId ? { remoteSessionId: record.config.acp.remoteSessionId } : {}),
          ...(record.config?.acp?.syncedEventSeq !== undefined
            ? { syncedEventSeq: record.config.acp.syncedEventSeq }
            : {}),
        }
        const updated = await sessionsSvc.patchConfig(agentId, {
          runtime: 'acp',
          acp: mergedAcp,
        })
        if (req.setAsDefault === true) {
          await opts.setDefaultRuntime?.('acp', stripRemoteSession(mergedAcp))
        }
        const nextState = agentStateSvc.notifyConfigChanged(agentId, updated.config, {
          scope: { workspaceId: opts.workspaceId, accountId: opts.accountId },
        })
        return {
          ok: true,
          agentId,
          agentState: nextState,
          config: updated.config ?? null,
        }
      }

      // Step 2: Release old runtime cleanly before switching
      await this.releaseOldRuntime(agentId, currentKind, `switched to acp:${normalizedAcp.preset ?? normalizedAcp.command}`)

      // Step 3: Reload latest config (may have freshly flushed acpRemoteSessions from terminal-cli!)
      const freshRecord = (await sessionsSvc.get(agentId)) ?? record
      const engineKey = acpEngineSessionKey(normalizedAcp)
      const savedRemote = engineKey ? freshRecord.config?.acpRemoteSessions?.[engineKey] : undefined
      const nextAcp: SessionAcpConfig = {
        ...stripRemoteSession(normalizedAcp),
        ...(savedRemote?.sessionId ? { remoteSessionId: savedRemote.sessionId } : {}),
        ...(savedRemote?.syncedEventSeq !== undefined ? { syncedEventSeq: savedRemote.syncedEventSeq } : {}),
      }
      const updated = await sessionsSvc.patchConfig(agentId, {
        runtime: 'acp',
        acp: nextAcp,
      })
      if (req.setAsDefault === true) {
        await opts.setDefaultRuntime?.('acp', stripRemoteSession(nextAcp))
      }

      // Step 5 & 6: Synchronize AgentStateService & return
      const nextState = agentStateSvc.notifyConfigChanged(agentId, updated.config, {
        scope: { workspaceId: opts.workspaceId, accountId: opts.accountId },
      })
      return {
        ok: true,
        agentId,
        agentState: nextState,
        config: updated.config ?? null,
      }
    }

    if (req.kind === 'native') {
      // Step 2: Release old runtime if switching away from terminal-cli or acp
      if (currentKind !== 'native') {
        await this.releaseOldRuntime(agentId, currentKind, 'switched to native')
      }

      // Step 3: Persist native config (never mutating global default unless setAsDefault === true)
      const patch: {
        runtime: 'native'
        provider?: 'deepseek' | 'openai' | 'anthropic'
        model?: string
      } = { runtime: 'native' }
      if (req.provider === 'deepseek' || req.provider === 'openai' || req.provider === 'anthropic') {
        patch.provider = req.provider
      }
      if (typeof req.model === 'string' && req.model.trim()) {
        patch.model = req.model.trim()
      }
      const updated = await sessionsSvc.patchConfig(agentId, patch)
      if (req.setAsDefault === true) {
        await opts.setDefaultRuntime?.('native')
      }

      // Step 5 & 6: Synchronize AgentStateService & return
      const nextState = agentStateSvc.notifyConfigChanged(agentId, updated.config, {
        scope: { workspaceId: opts.workspaceId, accountId: opts.accountId },
      })
      return {
        ok: true,
        agentId,
        agentState: nextState,
        config: updated.config ?? null,
      }
    }

    throw new Error(`unsupported engine kind: ${String((req as { kind?: unknown }).kind)}`)
  }

  private async releaseOldRuntime(
    agentId: string,
    currentKind: 'native' | 'acp' | 'terminal-cli',
    reason: string,
  ): Promise<void> {
    const agentsSvc = this.ctx.get('agents' as never) as unknown as Context['agents'] | undefined
    const agentStateSvc = this.ctx.get('agentState' as never) as unknown as Context['agentState'] | undefined
    const acpRuntimeSvc = this.ctx.get('acpRuntime' as never) as unknown as Context['acpRuntime'] | undefined
    if (currentKind === 'terminal-cli') {
      const terminalAdapter = agentsSvc?.getRuntimeAdapter?.('terminal-cli')
      if (terminalAdapter) {
        await terminalAdapter.release(agentId, { flush: true, reason })
      } else {
        agentStateSvc?.setTerminalBinding(agentId, null)
      }
      return
    }
    if (currentKind === 'acp') {
      if (agentsSvc?.isBusy?.(agentId)) {
        await agentsSvc.cancelAgent(agentId)
        await agentsSvc.waitIdle(agentId)
      }
      const acpAdapter = agentsSvc?.getRuntimeAdapter?.('acp')
      if (acpAdapter) {
        await acpAdapter.release(agentId, { reason })
      } else {
        acpRuntimeSvc?.disposeSession?.(agentId)
      }
      return
    }
    // currentKind === 'native'
    if (agentsSvc?.isBusy?.(agentId)) {
      await agentsSvc.cancelAgent(agentId)
      await agentsSvc.waitIdle(agentId)
    }
  }
}

export const name = 'engine-coordinator'
export const inject = ['sessions', 'agents', 'agentState']

export function apply(ctx: Context) {
  if (!ctx.get('engineCoordinator' as never)) {
    new AgentEngineCoordinator(ctx)
  }
}
