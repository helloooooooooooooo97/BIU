import { Service, type Context } from 'cordis'
import { runWithAccount, runWithPromptLocale, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { getAgentsPort, getObservabilityPort, type AgentDispatchPort } from '@biu/host-runtime/ports'

export class LocalAgentDispatchDriver extends Service implements AgentDispatchPort {
  readonly driver = 'in-process'
  readonly isDistributed = false

  constructor(ctx: Context) {
    super(ctx, 'agentDispatch')
  }

  async dispatchSessionTurn(input: {
    sessionId: string
    prompt: string
    workspaceId?: string
    accountId?: string
    locale?: string
    traceId?: string
    clientRoute?: string
  }): Promise<{ text: string; sessionId: string; steps?: number }> {
    const sessionId = String(input.sessionId ?? '').trim()
    if (!sessionId) {
      throw new Error('sessionId is required to dispatch agent turn')
    }
    const agents = getAgentsPort(this.ctx)
    if (!agents || (typeof agents.get !== 'function' && typeof agents.create !== 'function')) {
      throw new Error('agents service is not available on this host')
    }

    const obs = getObservabilityPort(this.ctx)
    const activeTrace = obs?.currentTrace?.()
    const traceId = input.traceId || activeTrace?.traceId || undefined
    const clientRoute = input.clientRoute || activeTrace?.clientRoute || undefined

    const execute = async () => {
      const existing = agents.get?.(sessionId)
      const handle = existing && typeof existing.send === 'function'
        ? existing
        : await agents.create?.(sessionId)
      if (!handle || typeof handle.send !== 'function') {
        throw new Error(`unable to resolve agent handle for session: ${sessionId}`)
      }
      const turn = await handle.send(input.prompt, input.locale ? { locale: input.locale } : undefined)
      return {
        text: String(turn?.text ?? ''),
        sessionId: handle.sessionId || sessionId,
        ...(Array.isArray(turn?.steps) ? { steps: turn.steps.length } : {}),
      }
    }

    const withTrace = () => {
      if (typeof obs?.runWithTrace === 'function' && obs.currentTrace?.()?.kind !== 'agent') {
        return Promise.resolve(
          obs.runWithTrace(
            {
              method: 'AGENT',
              pattern: 'agent:turn',
              ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
              ...(traceId ? { parentTraceId: traceId } : {}),
              ...(clientRoute ? { clientRoute } : {}),
              kind: 'agent',
            },
            execute,
          ),
        )
      }
      return execute()
    }
    const withLocale = () => (input.locale ? runWithPromptLocale(input.locale, withTrace) : withTrace())
    const withWorkspace = () =>
      input.workspaceId ? runWithRequestWorkspace(input.workspaceId, withLocale) : withLocale()
    return input.accountId ? runWithAccount(input.accountId, withWorkspace) : withWorkspace()
  }

  cancelSessionTurn(sessionId: string): boolean {
    const id = String(sessionId ?? '').trim()
    if (!id) return false
    const handle = getAgentsPort(this.ctx)?.get?.(id)
    if (!handle || typeof handle.cancel !== 'function') return false
    handle.cancel()
    return true
  }
}

export const name = 'driver-agent-dispatch-local'
export const inject = [] as const

export function apply(ctx: Context) {
  new LocalAgentDispatchDriver(ctx)
}
