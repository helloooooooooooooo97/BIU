import type {
  AgentRuntimeKind,
  InboxKind,
  LiveUiContext,
  MessageSender,
  SessionConfig,
} from './session/index.ts'

export interface AgentTurn {
  text: string
  steps: Array<{ name: string; ok: boolean; detail: string }>
  /** 本回合因模型拒绝结束：inbox kick 不要再自动续 Goal，否则同一份坏上下文会空转。 */
  halt?: boolean
}

export interface AgentSendOptions {
  extraTools?: string[]
  /** false：入队后立即返回，不阻塞等回合结束（Live 派工后可再 progress）。默认 true。 */
  wait?: boolean
  /** 消息来源：Live 派工时传入 { type: 'session', agentId } */
  sender?: MessageSender
  images?: Array<{ name: string; mime: string; url: string; path?: string }>
  liveContext?: LiveUiContext
  /** User UI locale / prompt language preference (e.g. `'en-US'`, `'zh-CN'`). */
  locale?: string | null
}

export interface AgentHandle {
  agentId: string
  send(text: string, opts?: AgentSendOptions): Promise<AgentTurn>
  inject(text: string, opts?: AgentSendOptions): void
  /** 回合进行中在步间纠偏（不 abort）；空闲时退化为 send。 */
  steer?(text: string, opts?: AgentSendOptions): void
  /** 空回车：abort 当前回合，立刻 kick/claim 队列（需至少一条 wake） */
  flush(opts?: { wait?: boolean }): Promise<{ flushed: boolean }>
  cancel(): void
  dispose(): void
}

export interface ClaimedInput {
  kind: InboxKind
  text: string
  id?: string
  extraTools?: string[]
  sender?: MessageSender
  images?: Array<{ name: string; mime: string; url: string; path?: string }>
  /** 发送时的界面快照，写入本回合 system/prompt。 */
  liveContext?: LiveUiContext
  /** User UI locale / prompt language preference captured when queued. */
  locale?: string | null
}

export interface PreStepReq {
  agentId: string
  messages: ClaimedInput[]
  reject?: string
}

/**
 * 一步模型回复落成 assistant/message 之前。
 * 和 agent/pre-step 一样走 waterfall：钩子调用 next() 拿到当前文本，只改 text 做追加。
 * toolCalls / inputTokens / config 是这一步的事实，钩子不要改它们。
 */
export interface PostStepReq {
  agentId: string
  turn: number
  step: number
  text: string
  inputTokens?: number
  /** 当前模型上下文窗口（token）。自动压缩上限不能超过它。 */
  contextWindowTokens?: number
  toolCalls: Array<{ id: string; name: string; arguments: string }>
  config?: SessionConfig
}

export interface AgentRunOptions {
  /** 步与步之间调用：原子领走回合中到达的 steer（及无 wake 排队的 inject），按入队顺序返回。 */
  drainMidTurn?: () => ClaimedInput[]
}

export interface AgentRunner {
  run(claimed: ClaimedInput[], opts?: AgentRunOptions): Promise<AgentTurn>
}

export interface RuntimeCapabilities {
  supportsMidTurnSteer: boolean
  supportsGoalAutoContinue: boolean
  supportsCloudDistributed: boolean
  supportsPrePostStepHooks: boolean
  supportsLiveUiContext: boolean
  ownsExternalQueue: boolean
}

export interface RuntimeDispatchInput {
  text: string
  kind: InboxKind
  wait: boolean
  extraTools?: string[]
  sender?: MessageSender
  images?: AgentSendOptions['images']
  liveContext?: LiveUiContext
  locale?: string | null
  parentTraceId?: string
  clientRoute?: string
}

export interface AgentRuntimeAdapter {
  readonly kind: AgentRuntimeKind
  readonly capabilities: RuntimeCapabilities
  /** Whether this adapter currently owns execution for the given agent. */
  owns(agentId: string): boolean
  /** Dispatch a turn or message to this runtime. */
  dispatch(agentId: string, input: RuntimeDispatchInput): Promise<AgentTurn>
  /** Steer an in-progress turn if supported (or deliver to external runtime). */
  steer?(agentId: string, input: RuntimeDispatchInput): void | Promise<void>
  /** Cancel the active execution (Native abort / ACP cancel / Terminal Ctrl+C). */
  cancel(agentId: string): Promise<boolean>
  /** Release and clean up resources for the agent (engine switch / agent disposal). */
  release(agentId: string, opts?: { flush?: boolean; reason?: string }): Promise<void>
  /** React to session config changes (e.g. ACP hot-swap model/configOptions). */
  onConfigChanged?(agentId: string, prev: SessionConfig | undefined, next: SessionConfig | undefined): Promise<void>
}
