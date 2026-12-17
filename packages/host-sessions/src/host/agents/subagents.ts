import { AsyncLocalStorage } from 'node:async_hooks'
import { Service, type Context } from 'cordis'
import { getSessionsEnvConfig } from '@biu/host-runtime'
import { currentSessionId } from '../session-scope.ts'
import type { AgentHandle } from '@biu/types/agent-loop'

export const DEFAULT_SUBAGENT_MAX_DEPTH = 3
export const DEFAULT_SUBAGENT_MAX_PER_PARENT = 4
export const DEFAULT_SUBAGENT_MAX_GLOBAL = 16

const subagentDepthStorage = new AsyncLocalStorage<number>()

function resolvePositiveLimit(override: number | undefined, envValue: number, fallback: number): number {
  if (override !== undefined) {
    return Number.isInteger(override) && override > 0 ? override : fallback
  }
  return envValue
}

export interface SubagentsConfig {
  /** 最大嵌套递归深度（默认读 `BIU_SUBAGENT_MAX_DEPTH` 或 3）。 */
  maxDepth?: number
  /** 同一父会话并发运行子 agent 上限（默认读 `BIU_SUBAGENT_MAX_PER_PARENT` 或 4）。 */
  maxPerParent?: number
  /** 全局并发运行子 agent 上限（默认读 `BIU_SUBAGENT_MAX_GLOBAL` 或 16）。 */
  maxGlobal?: number
}

export interface SpawnOptions {
  prompt: string
  /** true：fork 父会话日志；默认空会话隔离。 */
  inherit?: boolean
  parentSessionId?: string
  /** 父会话取消信号：父会话中断时级联取消子 agent。 */
  signal?: AbortSignal
}

export class SubagentsService extends Service {
  private activeGlobal = 0
  private activeByParent = new Map<string, number>()

  constructor(
    ctx: Context,
    private readonly config: SubagentsConfig = {},
  ) {
    super(ctx, 'subagents')
  }

  activeCount(): number {
    return this.activeGlobal
  }

  async spawn(options: SpawnOptions | string) {
    const opts: SpawnOptions = typeof options === 'string' ? { prompt: options } : options
    if (opts.signal?.aborted) throw new Error('cancelled')

    const sessionsEnv = getSessionsEnvConfig()
    const maxDepth = resolvePositiveLimit(
      this.config.maxDepth,
      sessionsEnv.subagentMaxDepth,
      DEFAULT_SUBAGENT_MAX_DEPTH,
    )
    const nextDepth = (subagentDepthStorage.getStore() ?? 0) + 1
    if (nextDepth > maxDepth) {
      throw new Error(`subagent recursion depth limit exceeded (max ${maxDepth})`)
    }

    const maxGlobal = resolvePositiveLimit(
      this.config.maxGlobal,
      sessionsEnv.subagentMaxGlobal,
      DEFAULT_SUBAGENT_MAX_GLOBAL,
    )
    if (this.activeGlobal >= maxGlobal) {
      throw new Error(`subagent global concurrency limit reached (max ${maxGlobal})`)
    }

    const parentKey = opts.parentSessionId?.trim() || currentSessionId()?.trim() || ''
    const maxPerParent = resolvePositiveLimit(
      this.config.maxPerParent,
      sessionsEnv.subagentMaxPerParent,
      DEFAULT_SUBAGENT_MAX_PER_PARENT,
    )
    if (parentKey && (this.activeByParent.get(parentKey) ?? 0) >= maxPerParent) {
      throw new Error(`subagent per-parent concurrency limit reached (max ${maxPerParent})`)
    }

    this.activeGlobal += 1
    if (parentKey) this.activeByParent.set(parentKey, (this.activeByParent.get(parentKey) ?? 0) + 1)

    let agent: AgentHandle | undefined
    const onAbort = () => {
      agent?.dispose()
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const forkFrom = opts.parentSessionId?.trim() || currentSessionId()?.trim()
      const child = opts.inherit && forkFrom
        ? await this.ctx.sessions.fork(forkFrom)
        : await this.ctx.sessions.create()
      if (opts.signal?.aborted) throw new Error('cancelled')
      agent = await this.ctx.agents.create(child.id)
      if (opts.signal?.aborted) {
        agent.cancel()
        throw new Error('cancelled')
      }
      const turn = await subagentDepthStorage.run(nextDepth, () => agent!.send(opts.prompt))
      if (opts.signal?.aborted) throw new Error('cancelled')
      return { sessionId: child.id, text: turn.text, steps: turn.steps, inherited: Boolean(opts.inherit) }
    } finally {
      opts.signal?.removeEventListener('abort', onAbort)
      // 子 agent 完成后立即释放 LiveAgent 内存句柄，不等待 30 分钟空闲淘汰
      agent?.dispose()
      this.activeGlobal = Math.max(0, this.activeGlobal - 1)
      if (parentKey) {
        const nextCount = (this.activeByParent.get(parentKey) ?? 1) - 1
        if (nextCount <= 0) this.activeByParent.delete(parentKey)
        else this.activeByParent.set(parentKey, nextCount)
      }
    }
  }
}

export const name = 'subagents'
export const inject = ['sessions', 'agents', 'tools']

export function apply(ctx: Context, config: SubagentsConfig = {}) {
  const subagents = new SubagentsService(ctx, config)
  ctx.tools.register({
    name: 'subagent_spawn',
    description: '在独立 session 中跑一个子 agent；inherit=true 时 fork 父代理上下文',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        inherit: { type: 'boolean' },
        parentSessionId: { type: 'string' },
      },
      required: ['prompt'],
    },
    execute: (args, signal) =>
      subagents.spawn({
        prompt: String(args.prompt),
        inherit: Boolean(args.inherit),
        parentSessionId: args.parentSessionId ? String(args.parentSessionId) : currentSessionId(),
        signal,
      }),
  })
  ctx.tools.register({
    name: 'clock_now',
    description: '读取当前 ISO 时间',
    parameters: { type: 'object', properties: {} },
    execution: 'parallel',
    annotations: { readOnly: true, idempotent: true },
    execute: () => new Date().toISOString(),
  })
}
