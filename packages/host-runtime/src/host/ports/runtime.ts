import type { Context } from 'cordis'
import type { AccountServicePort, CloudBridgePort } from './account.ts'
import type { ObservabilityPort } from './observability.ts'
import type {
  AgentsPort,
  ChatServicePort,
  DatabasePort,
  FsPort,
  HttpBroadcastPort,
  LlmPort,
  McpPort,
  NoticesServicePort,
  PluginStorePort,
  SessionsPort,
  SkillsPort,
  ToolsInvokePort,
} from './services.ts'
import type {
  AgentDispatchPort,
  BlobStorePort,
  RealtimeBusPort,
  SqlDriverPort,
} from './storage.ts'

function safeGet<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name as never) as T | undefined
  } catch {
    return undefined
  }
}

export function getAccountPort(ctx: Context): AccountServicePort | undefined {
  return safeGet<AccountServicePort>(ctx, 'account')
}

export function getCloudBridgePort(ctx: Context): CloudBridgePort | undefined {
  return safeGet<CloudBridgePort>(ctx, 'cloudBridge')
}

export function getChatPort(ctx: Context): ChatServicePort | undefined {
  return safeGet<ChatServicePort>(ctx, 'chat')
}

export function getNoticesPort(ctx: Context): NoticesServicePort | undefined {
  return safeGet<NoticesServicePort>(ctx, 'notices')
}

export function getHttpPort(ctx: Context): HttpBroadcastPort | undefined {
  return safeGet<HttpBroadcastPort>(ctx, 'http')
}

export function getSessionsPort(ctx: Context): SessionsPort | undefined {
  return safeGet<SessionsPort>(ctx, 'sessions')
}

export function getToolsPort(ctx: Context): ToolsInvokePort | undefined {
  return safeGet<ToolsInvokePort>(ctx, 'tools')
}

export function getAgentsPort(ctx: Context): AgentsPort | undefined {
  return safeGet<AgentsPort>(ctx, 'agents')
}

export function getDatabasePort(ctx: Context): DatabasePort | undefined {
  return safeGet<DatabasePort>(ctx, 'database')
}

export function getFsPort(ctx: Context): FsPort | undefined {
  return safeGet<FsPort>(ctx, 'fs')
}

export function getLlmPort(ctx: Context): LlmPort | undefined {
  return safeGet<LlmPort>(ctx, 'llm')
}

export function getRealtimePort(ctx: Context): RealtimeBusPort | undefined {
  return safeGet<RealtimeBusPort>(ctx, 'realtime')
}

export function getBlobPort(ctx: Context): BlobStorePort | undefined {
  return safeGet<BlobStorePort>(ctx, 'blob')
}

export function getAgentDispatchPort(ctx: Context): AgentDispatchPort | undefined {
  return safeGet<AgentDispatchPort>(ctx, 'agentDispatch')
}

export function getPluginStorePort(ctx: Context): PluginStorePort | undefined {
  return safeGet<PluginStorePort>(ctx, 'pluginStore')
}

export function getMcpPort(ctx: Context): McpPort | undefined {
  return safeGet<McpPort>(ctx, 'mcp')
}

export function getSkillsPort(ctx: Context): SkillsPort | undefined {
  return safeGet<SkillsPort>(ctx, 'skills')
}

export function getObservabilityPort(ctx: Context): ObservabilityPort | undefined {
  return safeGet<ObservabilityPort>(ctx, 'observability')
}

export function bindObservability(
  ctx: Context,
  effectName: string,
  attach: (obs: ObservabilityPort) => (() => void) | Array<() => void>,
): void {
  let attachedObs: ObservabilityPort | undefined
  let detachObs: (() => void) | undefined
  const bindObs = (obs: ObservabilityPort | undefined) => {
    if (!obs || obs === attachedObs) return
    detachObs?.()
    attachedObs = obs
    const cleanup = attach(obs)
    detachObs = Array.isArray(cleanup)
      ? () => {
          for (const dispose of cleanup) dispose()
        }
      : cleanup
  }
  ctx.effect(() => {
    bindObs(getObservabilityPort(ctx))
    return () => {
      detachObs?.()
      detachObs = undefined
      attachedObs = undefined
    }
  }, effectName)
  ctx.inject(['observability'], (obsCtx) => {
    const obs = getObservabilityPort(obsCtx)
    bindObs(obs)
    return () => {
      if (attachedObs === obs) {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }
  })
}

export function getSqlDriverPort(ctx: Context): SqlDriverPort | undefined {
  return safeGet<SqlDriverPort>(ctx, 'sqlDriver')
}
