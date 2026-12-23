import { Service, type Context } from 'cordis'
import { dataHome } from '@biu/host-runtime/data-paths'
import { dataPath } from '@biu/host-storage/data-dir'
import { bindObservability } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import type { AgentRuntimeAdapter, RuntimeCapabilities } from '@biu/types/agent-loop'
import type { SessionAcpConfig, SessionConfig } from '@biu/types/session'
import { listAcpPresetsWithAvailability } from './presets.ts'
import { AcpAgentRunner, AcpSessionPool, type AcpModelCatalog } from './runner.ts'

export const ACP_RUNTIME_CAPABILITIES: RuntimeCapabilities = {
  supportsMidTurnSteer: false,
  supportsGoalAutoContinue: true,
  supportsCloudDistributed: false,
  supportsPrePostStepHooks: false,
  supportsLiveUiContext: true,
  ownsExternalQueue: false,
}

interface AgentsAdapterRegistry {
  registerRuntimeAdapter?: (adapter: AgentRuntimeAdapter) => () => void
  cancelLiveTurn?: (agentId: string) => boolean
}

/**
 * Independent ACP Runtime Service: owns `AcpSessionPool`, startup warmup,
 * model catalog probing/caching, hot-swapping via `session/config-changed`,
 * and registers the peer `acp` `AgentRuntimeAdapter` on `AgentsService`.
 */
export class AcpRuntimeService extends Service {
  readonly pool: AcpSessionPool

  constructor(ctx: Context) {
    super(ctx, 'acpRuntime')
    const cacheFilePath = getRuntimeCapabilities().allowLocalDiskState
      ? dataPath(dataHome(), 'acp-model-catalogs.json')
      : undefined
    this.pool = new AcpSessionPool({ cacheFilePath })

    ctx.effect(() => {
      let warmupTimer: ReturnType<typeof setTimeout> | null = null
      let disposed = false
      const offConfigChanged = ctx.on('session/config-changed', (payload) => {
        if (!payload?.agentId) return
        void this.onConfigChanged(payload.agentId, payload.prev, payload.next).catch(() => undefined)
      })
      const offDisposed = ctx.on('agent/disposed', (payload) => {
        if (payload?.agentId) this.disposeSession(payload.agentId)
      })
      const offDeleted = ctx.on('session/deleted', (payload) => {
        if (payload?.agentId) this.disposeSession(payload.agentId)
      })

      // 桌面端启动后静默预热已安装的原生 ACP CLI（不拉起 npx），提前落盘模型目录缓存
      if (cacheFilePath && !process.env.VITEST) {
        warmupTimer = setTimeout(() => {
          void (async () => {
            try {
              const presets = await listAcpPresetsWithAvailability()
              for (const preset of presets) {
                if (disposed) return
                if (!preset.installedNative || preset.viaNpx) continue
                const cfg = { preset: preset.id, command: preset.command, args: preset.args }
                if (this.pool.getModels('__acp_warmup__', cfg)) continue
                await this.pool.probeModels(cfg).catch(() => null)
              }
            } catch {
              /* best-effort warmup */
            }
          })()
        }, 1_500)
        warmupTimer.unref?.()
      }

      return () => {
        disposed = true
        if (warmupTimer) clearTimeout(warmupTimer)
        offConfigChanged()
        offDisposed()
        offDeleted()
        this.pool.disposeAll()
      }
    }, 'acpRuntime.pool')

    if (typeof ctx.inject === 'function') {
      ctx.inject(['agents' as never], (inner) => {
        const agents = (inner as unknown as { agents?: AgentsAdapterRegistry }).agents
        const unregister = agents?.registerRuntimeAdapter?.(this.createAdapter())
        if (!unregister) return
        if (typeof inner.effect === 'function') {
          inner.effect(() => unregister, 'acpRuntime.adapter')
        } else {
          return unregister
        }
      })
    }

    bindObservability(ctx, 'acpRuntime.observability', (obs) =>
      obs.registerGauge('acpRuntime', () => {
        const stats = this.pool.getPoolStats()
        return {
          acpProcesses: stats.size,
          maxLiveProcesses: stats.maxLiveProcesses,
          loadableProcesses: stats.loadableCount,
          ephemeralProcesses: stats.ephemeralCount,
          pinnedProcesses: stats.pinnedCount,
          evictedProcesses: stats.evictedCount,
        }
      }),
    )
  }

  /** Whether the agent is currently configured to use ACP runtime. */
  owns(agentId: string): boolean {
    const sessions =
      typeof this.ctx.get === 'function'
        ? (this.ctx.get('sessions' as never) as
            | {
                peek?: (id: string) => { config?: SessionConfig } | undefined
                peekSummary?: (id: string) => { config?: SessionConfig } | null | undefined
              }
            | undefined)
        : undefined
    const config = sessions?.peek?.(agentId)?.config ?? sessions?.peekSummary?.(agentId)?.config
    return config?.runtime === 'acp' && Boolean(config.acp?.command?.trim())
  }

  /** Create a runner bound to this service's persistent ACP process pool. */
  createRunner(agentId: string, signal: AbortSignal): AcpAgentRunner {
    return new AcpAgentRunner(this.ctx, this.pool, agentId, signal)
  }

  /** Close and clean up a pooled ACP CLI process for the given agent. */
  disposeSession(agentId: string): boolean {
    return this.pool.dispose(agentId)
  }

  /** Read available models/configOptions from active process or shared catalog cache. */
  getModels(agentId: string, fallbackAcp?: SessionAcpConfig): AcpModelCatalog | undefined {
    return this.pool.getModels(agentId, fallbackAcp)
  }

  /** Probe and cache available models/configOptions for an ACP CLI command. */
  probeModels(acp: SessionAcpConfig, cwd?: string): Promise<AcpModelCatalog | null> {
    return this.pool.probeModels(acp, cwd)
  }

  /** Hot-switch model on an active ACP process without restarting. */
  setModel(agentId: string, modelId: string): Promise<boolean> {
    return this.pool.setModel(agentId, modelId)
  }

  /** Hot-switch a dynamic configOption (e.g. model / thought_level / mode) on an active ACP process. */
  setConfigOption(agentId: string, configId: string, value: string): Promise<boolean> {
    return this.pool.setConfigOption(agentId, configId, value)
  }

  poolSize(): number {
    return this.pool.size()
  }

  /** React to session config changes (hot-swap model/configOptions or tear down stale process). */
  async onConfigChanged(
    agentId: string,
    prev: SessionConfig | undefined,
    next: SessionConfig | undefined,
  ): Promise<void> {
    const prevAcp = prev?.acp
    const nextAcp = next?.acp
    const runtimeDisabled = next?.runtime !== 'acp'
    const acpCleared = !nextAcp
    const remoteSessionReset = Boolean(prevAcp?.remoteSessionId?.trim()) && !nextAcp?.remoteSessionId?.trim()
    const commandOrEnvChanged =
      Boolean(prevAcp && nextAcp) &&
      (prevAcp!.command !== nextAcp!.command ||
        JSON.stringify(prevAcp!.args ?? []) !== JSON.stringify(nextAcp!.args ?? []) ||
        JSON.stringify(prevAcp!.env ?? {}) !== JSON.stringify(nextAcp!.env ?? {}))
    const modelChanged = Boolean(prevAcp && nextAcp) && (prevAcp!.model ?? '') !== (nextAcp!.model ?? '')
    const prevOpts = prevAcp?.configOptions ?? {}
    const nextOpts = nextAcp?.configOptions ?? {}
    const changedOptionEntries = Object.entries(nextOpts).filter(([k, v]) => prevOpts[k] !== v)
    const removedOptionKeys = Object.keys(prevOpts).filter((k) => !(k in nextOpts))

    if (runtimeDisabled || acpCleared || remoteSessionReset || commandOrEnvChanged || removedOptionKeys.length > 0) {
      this.disposeSession(agentId)
      return
    }
    if (changedOptionEntries.length > 0 || (modelChanged && nextAcp?.model)) {
      const syncTasks: Array<Promise<boolean>> = []
      for (const [k, v] of changedOptionEntries) {
        syncTasks.push(this.setConfigOption(agentId, k, v))
      }
      if (modelChanged && nextAcp?.model) {
        syncTasks.push(this.setModel(agentId, nextAcp.model))
      }
      try {
        const results = await Promise.all(syncTasks)
        if (results.some((ok) => ok === false)) {
          this.disposeSession(agentId)
        }
      } catch {
        this.disposeSession(agentId)
      }
      return
    }
    if (modelChanged) {
      this.disposeSession(agentId)
    }
  }

  createAdapter(): AgentRuntimeAdapter {
    return {
      kind: 'acp',
      capabilities: ACP_RUNTIME_CAPABILITIES,
      owns: (agentId) => this.owns(agentId),
      dispatch: async () => {
        // ACP turns flow through AgentsService inbox scheduler + AgentLoopService/createRunner
        throw new Error('ACP runtime dispatches through AgentsService inbox scheduler')
      },
      cancel: async (agentId) => {
        const agents = this.ctx.get('agents' as never) as AgentsAdapterRegistry | undefined
        return Boolean(agents?.cancelLiveTurn?.(agentId))
      },
      release: async (agentId) => {
        this.disposeSession(agentId)
      },
      onConfigChanged: (agentId, prev, next) => this.onConfigChanged(agentId, prev, next),
    }
  }
}

export const name = 'acp-runtime'
export const inject = ['sessions']

export function apply(ctx: Context) {
  if (!ctx.get('acpRuntime' as never)) {
    new AcpRuntimeService(ctx)
  }
}
