import { nameFromSessionMascot } from './session-mascot-name.ts'
import {
  findLeaf,
  listLeaves,
  normalizeSplitTree,
  sanitizeSplitTree,
  type SplitNode,
} from '../workbench/split-tree.ts'
export {
  isAutoSessionMascotName,
  localizeSessionMascotTitle,
  MASCOT_COLOR_NAME,
  MASCOT_COLOR_NAME_EN,
  MASCOT_EYE_NAME,
  MASCOT_EYE_NAME_EN,
  MASCOT_SHAPE_NAME,
  MASCOT_SHAPE_NAME_EN,
  nameFromSessionMascot,
} from './session-mascot-name.ts'
export { isSessionCompactPoint, sessionCompactSummaryText } from './compact-point.ts'
export { formatLiveUiContext, sanitizeLiveUiContext, type LiveUiContext } from './live-ui-context.ts'
export {
  PIPELINE_LOOP_DEFAULT_MAX_ITERATIONS,
  PIPELINE_LOOP_MAX_ITERATIONS,
  PIPELINE_LOOP_MIN_ITERATIONS,
  PIPELINE_UNGROUPED_WORKTREE_KEY,
  buildWorktreePipelines,
  detectDependsOnCycle,
  isPipelineBranch,
  isPipelineNodeCompleted,
  isPipelineTurnComplete,
  normalizeDependsOnList,
  normalizeHandoffMode,
  normalizeHandoffTriggeredFrom,
  normalizeLoopIteration,
  normalizeLoopMaxIterations,
  normalizePipelineLoopMode,
  normalizePipelineWorktreeKey,
  parsePipelineBranchName,
  pipelineGroupKey,
  pipelineLoopGroupKey,
  pipelineLoopIterKey,
  type PipelineComponent,
  type PipelineEdge,
  type PipelineHandoffMode,
  type PipelineLoopBrief,
  type PipelineLoopDagInfo,
  type PipelineLoopDagIterationSummary,
  type PipelineLoopIterationRecord,
  type PipelineLoopIterationStatus,
  type PipelineLoopMode,
  type PipelineLoopRun,
  type PipelineLoopStatus,
  type PipelineLoopStopReason,
  type PipelineLoopTemplateNode,
  type PipelineNodeInput,
  type PipelineTopologyNode,
} from './pipeline-dag.ts'
import {
  normalizeDependsOnList,
  normalizeHandoffMode,
  normalizeHandoffTriggeredFrom,
  normalizeLoopIteration,
  type PipelineHandoffMode,
} from './pipeline-dag.ts'
export const SESSION_FORMAT_VERSION = 1

/**
 * wake：触发回合；inject：并入下一回合；steer：回合进行中在步间注入（不打断）。
 */
export type InboxKind = 'wake' | 'inject' | 'steer'

/** 谁写入这条 user/message：真人用户，或其它 agent（如 Live 派工）。缺省按 user。 */
export type MessageSender =
  | { type: 'user' }
  | { type: 'session'; agentId: string }
  | { type: 'agent'; agentId: string }

export type UserMessageImage = {
  name: string
  mime: string
  url: string
  /** 粘贴图落盘后的本机路径，给 agent 工具用；url 仍是 data URL 给模型看。 */
  path?: string
}

/** 写入 append 的正文（不含 seq/ts）；与 SessionEvent 判别联合一一对应。 */
export type SessionEventBody =
  | { type: 'session/open'; version: number }
  | { type: 'turn/start'; turn: number }
  | { type: 'turn/end'; turn: number; reason: string }
  | { type: 'step/start'; turn: number; step: number }
  | { type: 'step/end'; turn: number; step: number }
  | { type: 'system/prompt'; text: string }
  | { type: 'system/compact'; text: string }
  | {
      type: 'user/message'
      text: string
      kind: InboxKind
      sender?: MessageSender
      images?: UserMessageImage[]
      /** 发送该条消息时的动态界面快照（仅投影给 LLM，不在聊天正文展示，避免污染 system/prompt 破坏前缀 KV 缓存）。 */
      liveContext?: string
    }
  | {
      type: 'assistant/message'
      text: string
      tool_calls?: Array<{ id: string; name: string; arguments: string }>
      usage?: {
        inputTokens: number
        outputTokens: number
        totalTokens?: number
        cacheReadTokens?: number
        /** 本次 LLM 输入中「历史 turn」占比（0..1）；由 agent-loop 在 derive 时统计挂载。curPct=1-histPct，无需单独存储。 */
        histPct?: number
      }
    }
  | { type: 'assistant/chunk'; text: string; channel?: 'reasoning' }
  | { type: 'tool/call'; id: string; name: string; arguments: string; argumentsDelta?: string; partial?: boolean }
  | { type: 'tool/result'; id: string; name: string; ok: boolean; detail: string; detailDelta?: string; partial?: boolean }
  | {
      type: 'content/edits'
      turn: number
      files: Array<{
        path: string
        title: string
        added: number
        removed: number
        jump_line: number
        reverted?: boolean
        kind?: 'content' | 'create' | 'update' | 'delete'
      }>
    }

export type SessionEvent = SessionEventBody & {
  seq: number
  ts: number
}

export type ContentEditFile = Extract<SessionEventBody, { type: 'content/edits' }>['files'][number]

/** 同回合多次 content/edits 按 path 合并；后写覆盖同 path，其它 path 保留。 */
export function mergeContentEditFiles<T extends { path: string; kind?: string }>(prev: T[], next: T[]): T[] {
  const map = new Map<string, T>()
  for (const file of prev) {
    const path = String(file.path ?? '').trim()
    if (path) map.set(`${file.kind ?? 'content'}:${path}`, file)
  }
  for (const file of next) {
    const path = String(file.path ?? '').trim()
    if (path) map.set(`${file.kind ?? 'content'}:${path}`, file)
  }
  return [...map.values()]
}

/** Linked git worktree delivery / merge status relative to its target branch. */
export type GitWorktreeStatus = 'dirty' | 'unmerged' | 'merged' | 'clean' | 'removed'

/** 对齐 dsh workspace：Session 绑定 host 本机绝对路径，Agent 工具直接以此为 cwd。 */
export interface SessionProject {
  name: string
  path: string
  boundAt: number
  /** Git 主仓库根目录（当 path 为主仓或 linked worktree 时填充；普通非 git 目录缺省）。 */
  repoRoot?: string
  /** 是否为 Git linked worktree（而非主工作区）。 */
  isWorktree?: boolean
  /** linked worktree 名称（通常为 worktree 目录名或 `.git/worktrees/<name>`）。 */
  worktreeName?: string
  /** 当前检出的 Git 分支名（detached HEAD 时省略）。 */
  branch?: string
  /** 可选显式赛马组标识（优先于 `race/<topic>/<variant>` 分支前缀解析）。 */
  raceId?: string
  /** linked worktree 相对目标分支的交付/合入状态。 */
  worktreeStatus?: GitWorktreeStatus
  /** 用于计算 `worktreeStatus` 的目标/基准分支（如 `origin/main` / `main`）。 */
  targetBranch?: string
  /** 当前分支领先 `targetBranch` 的提交数（`unmerged` 时提供）。 */
  aheadCount?: number
}

/** Per-chat Grok shape+color(+eye) role — assigned once at create and persisted. */
export interface SessionMascot {
  shape: string
  color: string
  /** Resting eye morph frame; legacy records may omit and get backfilled. */
  eye?: number
}

export type SessionGoalStatus = 'pursuing' | 'paused' | 'achieved' | 'blocked'

export interface SessionGoal {
  id: string
  objective: string
  status: SessionGoalStatus
  turns: number
  summary?: string
}

export function normalizeSessionGoal(value: unknown): SessionGoal | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const id = String(raw.id ?? '').trim()
  const objective = String(raw.objective ?? '').replace(/\s+/g, ' ').trim().slice(0, 4000)
  const status = raw.status
  if (!id || !objective) return undefined
  if (status !== 'pursuing' && status !== 'paused' && status !== 'achieved' && status !== 'blocked') return undefined
  const turns = typeof raw.turns === 'number' && Number.isFinite(raw.turns) ? Math.max(0, Math.floor(raw.turns)) : 0
  const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 4000) : ''
  return { id, objective, status, turns, ...(summary ? { summary } : {}) }
}

export type SessionRuntime = 'native' | 'acp'

export type AgentRuntimeKind = 'native' | 'acp' | 'terminal-cli'

export interface AgentTerminalEngineBinding {
  cliId: string
  terminalSessionId: string
  /** Fallback Web engine when the terminal session exits or is released. */
  fallbackKind: SessionRuntime
}

export interface AgentEngineSpec {
  kind: AgentRuntimeKind
  /** Provider override when kind === 'native' (falls back to global default). */
  provider?: 'deepseek' | 'openai' | 'anthropic'
  /** Model override when kind === 'native'. */
  model?: string
  /** Active ACP configuration when kind === 'acp' (or retained fallback when kind === 'terminal-cli' with fallbackKind === 'acp'). */
  acp?: SessionAcpConfig
  /** Live terminal binding when kind === 'terminal-cli'. */
  terminal?: AgentTerminalEngineBinding
}

export type HostAgentState = 'idle' | 'working' | 'waiting' | 'error'
export type AgentActivityState = HostAgentState | 'review'
export type AgentWaitingSource = 'approval' | 'terminal-prompt'

export const AGENT_ACTIVITY_STATE_ORDER: readonly AgentActivityState[] = [
  'waiting',
  'working',
  'error',
  'review',
  'idle',
]

export const AGENT_ACTIVITY_STATE_RANK: Readonly<Record<AgentActivityState, number>> = {
  waiting: 0,
  working: 1,
  error: 2,
  review: 3,
  idle: 4,
}

export function agentActivityStateRank(state: unknown): number {
  if (typeof state === 'string' && Object.prototype.hasOwnProperty.call(AGENT_ACTIVITY_STATE_RANK, state)) {
    return AGENT_ACTIVITY_STATE_RANK[state as AgentActivityState]
  }
  return AGENT_ACTIVITY_STATE_RANK.idle
}

export interface HostAgentStateSnapshot {
  agentId: string
  /** Strictly monotonic per-agent revision; clients drop updates with revision <= localRevision. */
  revision: number
  state: HostAgentState
  /** Present when state === 'working' and a step number is known. */
  step?: number
  /** Present when state === 'waiting'. */
  waitingCount?: number
  /** Source of waiting state ('approval' or 'terminal-prompt'). */
  waitingSource?: AgentWaitingSource
  /** Present when state === 'error'. */
  errorReason?: string
  /** Latest turn completion metadata for orthogonal client-side review calculation. */
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  /** Revision at which the latest turn ended (for monotonic review tracking). */
  lastCompletedRevision?: number
  /** Host-authoritative active execution engine. */
  engine: AgentEngineSpec
  updatedAt: number
}

export type SwitchEngineRequest =
  | {
      kind: 'native'
      provider?: 'deepseek' | 'openai' | 'anthropic'
      model?: string
      setAsDefault?: boolean
    }
  | {
      kind: 'acp'
      acp: SessionAcpConfig
      setAsDefault?: boolean
    }
  | {
      kind: 'terminal-cli'
      cliId: string
      cwd?: string
      /** Optional preferred terminal session id (defaults to `agent-${agentId}`). */
      terminalSessionId?: string
      title?: string
      workspaceId?: string
    }
  | {
      kind: 'release-terminal'
    }

export interface SwitchEngineResponse {
  ok: true
  agentId: string
  agentState: HostAgentStateSnapshot
  config: SessionConfig | null
  /** Populated when kind === 'terminal-cli' (created or reused terminal session id). */
  terminalSessionId?: string
  /** Populated when kind === 'terminal-cli' (created or reused terminal session summary). */
  terminalSession?: {
    id: string
    cliId?: string
    agentId?: string
    title?: string
    cwd?: string
    exited?: boolean
  }
}

const NON_ERROR_TURN_END_REASONS = new Set(['complete', 'end_turn', 'done', 'empty', 'stop'])
const CANCELLED_TURN_END_REASONS = new Set(['cancelled', 'canceled', 'aborted', 'user_cancelled', 'user-cancelled'])
const ERROR_TURN_END_REASONS = new Set([
  'error',
  'llm-error',
  'failed',
  'rate_limit',
  'rate-limit',
  'interrupted',
  'timeout',
  'max-steps',
  'max_steps',
  'tool-loop-detected',
  'host-restart',
])

export function isCancelledTurnEndReason(reason?: string | null): boolean {
  if (typeof reason !== 'string') return false
  const normalized = reason.trim().toLowerCase()
  if (!normalized) return false
  if (CANCELLED_TURN_END_REASONS.has(normalized)) return true
  return normalized.includes('cancel') || normalized.includes('abort')
}

export function isErrorTurnEndReason(reason?: string | null): boolean {
  if (typeof reason !== 'string') return false
  const normalized = reason.trim().toLowerCase()
  if (!normalized) return false
  if (NON_ERROR_TURN_END_REASONS.has(normalized)) return false
  if (isCancelledTurnEndReason(normalized)) return false
  if (ERROR_TURN_END_REASONS.has(normalized)) return true
  return (
    normalized.includes('error') ||
    normalized.includes('fail') ||
    normalized.includes('rate_limit') ||
    normalized.includes('rate-limit') ||
    normalized.includes('interrupt')
  )
}

export function isAgentStateActive(state: HostAgentState | AgentActivityState | undefined): boolean {
  return state === 'working' || state === 'waiting'
}

export type AcpPresetAuthStatus = 'ready' | 'unauthenticated' | 'not_installed'

export interface SessionAcpConfig {
  /** 预设 id（如 'agy' | 'claude-code' | 'codex' | 'opencode' | 'gemini' | 'custom'） */
  preset?: string
  /** 可执行命令（如 'agy'、'/path/to/agy'、'npx'） */
  command: string
  /** 命令参数（如 ['acp']） */
  args?: string[]
  /** 额外环境变量（仅本地桌面/受信任执行端使用） */
  env?: Record<string, string>
  /** 上游 ACP agent 返回的 sessionId，用于同会话续跑或 session/load 恢复 */
  remoteSessionId?: string
  /** 当前 remoteSessionId 已同步到的 BIU session event seq（用于跨引擎来回切换时做增量上下文补同步） */
  syncedEventSeq?: number
  /** 可选：传给 ACP session/set_model 的模型 id */
  model?: string
  /** 可选：传给 ACP session/set_config_option 的动态配置项（如 model / thought_level / mode） */
  configOptions?: Record<string, string>
}

export interface SessionAcpRemoteSessionState {
  sessionId: string
  syncedEventSeq?: number
}

/** 按 ACP 引擎命令与参数生成稳定的会话记忆键（不包含 env 密钥）。 */
export function acpEngineSessionKey(acp?: Pick<SessionAcpConfig, 'command' | 'args'> | null): string {
  const command = acp?.command?.trim() ?? ''
  if (!command) return ''
  const args = Array.isArray(acp?.args) ? acp.args.map((item) => String(item ?? '').trim()).filter(Boolean) : []
  return (args.length ? `${command} ${args.join(' ')}` : command).slice(0, 256)
}

/** 判断两份 ACP 配置是否指向同一个 CLI 引擎（忽略 model/configOptions/remoteSessionId）。 */
export function isSameAcpEngine(
  a?: Pick<SessionAcpConfig, 'command' | 'args' | 'env'> | null,
  b?: Pick<SessionAcpConfig, 'command' | 'args' | 'env'> | null,
): boolean {
  if (!a?.command?.trim() || !b?.command?.trim()) return false
  if (a.command.trim() !== b.command.trim()) return false
  const argsA = Array.isArray(a.args) ? a.args : []
  const argsB = Array.isArray(b.args) ? b.args : []
  if (argsA.length !== argsB.length) return false
  for (let i = 0; i < argsA.length; i += 1) {
    if (argsA[i] !== argsB[i]) return false
  }
  const envA = a.env ?? {}
  const envB = b.env ?? {}
  const keysA = Object.keys(envA)
  const keysB = Object.keys(envB)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (envA[k] !== envB[k]) return false
  }
  return true
}

/** 将命令行字符串拆为 { command, args }（支持单双引号与反斜杠转义）。 */
export function parseAcpCommandLine(raw: string): { command: string; args: string[] } | null {
  const input = String(raw ?? '').trim()
  if (!input) return null
  const tokens: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let escaping = false
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (escaping) {
      cur += ch
      escaping = false
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      else cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\') {
        escaping = true
      } else if (ch === '"') {
        quote = null
      } else {
        cur += ch
      }
      continue
    }
    if (ch === '\\') {
      escaping = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (escaping) cur += '\\'
  if (cur.length > 0) tokens.push(cur)
  if (!tokens.length) return null
  return { command: tokens[0]!, args: tokens.slice(1) }
}

/** 将 SessionAcpConfig 格式化为便于表格编辑的命令行字符串。 */
export function formatAcpCommandLine(acp?: Pick<SessionAcpConfig, 'command' | 'args'> | null): string {
  if (!acp?.command?.trim()) return ''
  const parts = [acp.command.trim(), ...(Array.isArray(acp.args) ? acp.args : [])]
  return parts
    .map((part) => {
      const s = String(part)
      if (!s) return '""'
      return /[\s"'\\]/.test(s) ? `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : s
    })
    .join(' ')
}

export function normalizeSessionAcpConfig(value: unknown): SessionAcpConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const command = typeof raw.command === 'string' ? raw.command.trim().slice(0, 512) : ''
  if (!command) return undefined
  const out: SessionAcpConfig = { command }
  if (typeof raw.preset === 'string' && raw.preset.trim()) {
    out.preset = raw.preset.trim().slice(0, 64)
  }
  if (Array.isArray(raw.args)) {
    const args = raw.args
      .map((item) => String(item ?? '').trim())
      .filter((item) => item.length > 0)
      .slice(0, 64)
      .map((item) => item.slice(0, 4096))
    if (args.length) out.args = args
  }
  if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
      const key = String(k).trim()
      if (!key || key.length > 128) continue
      env[key] = String(v ?? '').slice(0, 2048)
      if (Object.keys(env).length >= 32) break
    }
    if (Object.keys(env).length) out.env = env
  }
  if (typeof raw.remoteSessionId === 'string' && raw.remoteSessionId.trim()) {
    out.remoteSessionId = raw.remoteSessionId.trim().slice(0, 256)
  }
  if (typeof raw.syncedEventSeq === 'number' && Number.isInteger(raw.syncedEventSeq) && raw.syncedEventSeq >= 0) {
    out.syncedEventSeq = raw.syncedEventSeq
  }
  if (typeof raw.model === 'string' && raw.model.trim()) {
    out.model = raw.model.trim().slice(0, 256)
  }
  if (raw.configOptions && typeof raw.configOptions === 'object' && !Array.isArray(raw.configOptions)) {
    const configOptions: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw.configOptions as Record<string, unknown>)) {
      const key = String(k).trim()
      const val = typeof v === 'string' ? v.trim() : ''
      if (!key || !val || key.length > 64 || val.length > 256) continue
      configOptions[key] = val
      if (Object.keys(configOptions).length >= 16) break
    }
    if (Object.keys(configOptions).length) out.configOptions = configOptions
  }
  return out
}

/** 会话级覆盖配置；未设字段回落到全局 chat-config。 */
export interface SessionConfig {
  /** 侧栏显示名；未设则仍用最近 user/message 推导 */
  title?: string
  /** 执行引擎：native（BIU 内置 agent-loop）或 acp（原生 Agent Client Protocol CLI 进程）。 */
  runtime?: SessionRuntime
  /** runtime='acp' 时的 CLI 启动配置。 */
  acp?: SessionAcpConfig
  /** 按 ACP 引擎记忆各自的 remoteSessionId 与已同步 event seq，跨引擎来回切换时无缝恢复并只补同步增量。 */
  acpRemoteSessions?: Record<string, SessionAcpRemoteSessionState>
  provider?: 'deepseek' | 'openai' | 'anthropic'
  model?: string
  systemPrompt?: string
  agentMode?: 'standard' | 'minimal' | 'file' | 'plan'
  /** 引用的代理模板 ID（归属于 /views/agents::<viewId> 或官方内置模板）；未设时逻辑等价于 agentMode ?? 'standard'。 */
  templateId?: string
  /** 会话级绑定的技能 ID 列表（覆盖模板默认 skills）。 */
  skills?: string[]
  /** 会话级显式工具白名单（覆盖模板默认 tools）。 */
  tools?: string[]
  /** 内部元字段：跨进程派生深度（真人创建为 0/未设）。 */
  spawnDepth?: number
  /** 内部元字段：创建此代理的上游代理 ID。 */
  spawnedBy?: string
  /** /goal 挂上的会话目标；与极简/标准/数据无关。未完成前自动续跑。 */
  goal?: SessionGoal
  /** 极简模式下常驻额外工具 */
  extraTools?: string[]
  /** 侧栏置顶 */
  pinned?: boolean
  /** 记录图标 */
  emoji?: string
  /** 标签 */
  tag?: { tags: string[]; values: Record<string, Record<string, unknown>> }
  createdAt?: number
  /** 右侧检查器页签与各栏库路径，跟这条 session 走。 */
  inspector?: SessionInspectorBind
  /**
   * 自动压缩的输入 token 上限。未设则用当前模型上下文窗口。
   * 关不掉；写入时会夹到 1..模型上下文。
   */
  autoCompactInputTokens?: number
  /**
   * 发给模型的投影整段跳过图（Pi 的 context 投影，不是改原始日志）。
   * 用户再贴新图时清掉。已经点名的 omitImageSeqs 仍保留。
   */
  skipLlmImages?: boolean
  /** 上一轮还能聊之后新加、又被供应商拒掉的事件 seq：只省略这些条目上的图。 */
  omitImageSeqs?: number[]
  /** 会话创建/使用的界面语言偏好，作为无请求头时的系统提示与自动命名兜底。 */
  locale?: 'zh-CN' | 'en-US'
  /**
   * 每回合（turn）最多允许的 agent 步数（一次 LLM 调用 + 工具执行算一步）。
   * 未设 / 0 = 不限制（默认，无限步）。正整数表示硬上限，到顶即自动停止并落一条 assistant 消息。
   */
  maxSteps?: number
  /** 流水线 DAG 前置依赖代理 ID 列表（B.dependsOn 含 A.id 表示 A -> B）。 */
  dependsOn?: string[]
  /** 可选：所属流水线自定义标题（缺省取拓扑首节点标题）。 */
  pipelineTitle?: string
  /** 可选：作为下游棒预设的接力任务指令（自动或手动接棒时组装进精简接力包）。 */
  pipelinePrompt?: string
  /** 接力触发模式：'manual'（默认半自动，完成后发通知确认启动）或 'auto'（显式开启全自动接棒）。 */
  handoffMode?: PipelineHandoffMode
  /** 已触发过接棒的上游代理 ID -> 触发时间戳（ms），用于保证每条 (A, B) 边幂等只自动触发一次。 */
  handoffTriggeredFrom?: Record<string, number>
  /** 所属外层有界 Loop 运行 ID（缺省表示普通单次 DAG 或独立会话）。 */
  loopRunId?: string
  /** 所属外层 Loop 的 1-indexed 轮次号。 */
  loopIteration?: number
}

/** 检查器打开的页签和各栏库路径，跟这条 session 走。开合/宽度/跟随只记本机。 */
export type SessionInspectorBind = {
  tab?: string
  opened?: string[]
  pinned?: string[]
  dbPaths?: Record<string, string>
  /** V2 新增：完整分屏树与焦点窗格，缺失时按单叶节点回退，100% 兼容旧数据 */
  splitTree?: SplitNode
  focusedLeafId?: string
  /** V2 新增：非 database 窗口的轻量扩展元信息（如 terminalId / plugin params） */
  windowMeta?: Record<string, Record<string, unknown>>
}

const INSPECTOR_OPENED_MAX = 24
const INSPECTOR_DB_PATHS_MAX = 32
const INSPECTOR_WINDOW_META_MAX = 32

function isInspectorDbPath(value: string) {
  return value === '/database' || value.startsWith('/database/')
}

function normalizeInspectorWindowMeta(raw: unknown): Record<string, Record<string, unknown>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, Record<string, unknown>> = {}
  for (const [windowId, meta] of Object.entries(raw as Record<string, unknown>)) {
    const id = String(windowId).trim().slice(0, 160)
    if (!id || !meta || typeof meta !== 'object' || Array.isArray(meta)) continue
    out[id] = { ...(meta as Record<string, unknown>) }
    if (Object.keys(out).length >= INSPECTOR_WINDOW_META_MAX) break
  }
  return out
}

export function normalizeInspectorBind(value: unknown): SessionInspectorBind | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const next: SessionInspectorBind = {}
  if (typeof raw.tab === 'string') next.tab = raw.tab.trim().slice(0, 160)
  if (Array.isArray(raw.opened)) {
    next.opened = [...new Set(raw.opened.map((item) => String(item).trim()).filter(Boolean))].slice(0, INSPECTOR_OPENED_MAX)
  }
  if (Array.isArray(raw.pinned)) {
    const cleaned = [...new Set(raw.pinned.map((item) => String(item).trim()).filter(Boolean))].slice(0, INSPECTOR_OPENED_MAX)
    next.pinned = next.opened ? cleaned.filter((id) => next.opened!.includes(id)) : cleaned
  }
  if (raw.dbPaths && typeof raw.dbPaths === 'object' && !Array.isArray(raw.dbPaths)) {
    const dbPaths: Record<string, string> = {}
    for (const [paneId, path] of Object.entries(raw.dbPaths as Record<string, unknown>)) {
      const id = String(paneId).trim()
      const stored = String(path ?? '').trim()
      if (!id || !isInspectorDbPath(stored)) continue
      dbPaths[id] = stored
      if (Object.keys(dbPaths).length >= INSPECTOR_DB_PATHS_MAX) break
    }
    next.dbPaths = dbPaths
  }
  if (raw.splitTree && typeof raw.splitTree === 'object' && !Array.isArray(raw.splitTree)) {
    if (next.opened) {
      next.splitTree = normalizeSplitTree(raw.splitTree, next.opened, next.tab ?? '')
    } else {
      const sanitized = sanitizeSplitTree(raw.splitTree, INSPECTOR_OPENED_MAX)
      if (sanitized) next.splitTree = sanitized
    }
  }
  if (typeof raw.focusedLeafId === 'string' && raw.focusedLeafId.trim()) {
    const candidate = raw.focusedLeafId.trim().slice(0, 80)
    next.focusedLeafId = next.splitTree
      ? (findLeaf(next.splitTree, candidate)?.id ?? listLeaves(next.splitTree)[0]?.id ?? candidate)
      : candidate
  }
  const windowMeta = normalizeInspectorWindowMeta(raw.windowMeta)
  if (windowMeta) next.windowMeta = windowMeta
  return Object.keys(next).length ? next : undefined
}

function asSessionTag(raw: unknown): SessionConfig['tag'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const tags = Array.isArray(rec.tags)
    ? [...new Set(rec.tags.map((item) => String(item).trim()).filter(Boolean))].slice(0, 24)
    : []
  const values: Record<string, Record<string, unknown>> = {}
  if (rec.values && typeof rec.values === 'object' && !Array.isArray(rec.values)) {
    for (const [key, bag] of Object.entries(rec.values as Record<string, unknown>)) {
      if (bag && typeof bag === 'object' && !Array.isArray(bag)) values[key] = { ...bag }
    }
  }
  if (!tags.length && !Object.keys(values).length) return undefined
  return { tags, values }
}

/** 旧会话 tags 并进标签：每个标签名就是贴上的标签 id/显示名。 */
function absorbLegacySessionTags(
  current: SessionConfig['tag'] | undefined,
  tags: unknown,
): SessionConfig['tag'] | undefined {
  const extra = Array.isArray(tags)
    ? [...new Set(tags.map((item) => String(item).trim()).filter(Boolean))].slice(0, 24)
    : []
  if (!extra.length) return current
  const tagsNext = [...(current?.tags ?? [])]
  const values = { ...(current?.values ?? {}) }
  for (const tag of extra) {
    if (!tagsNext.includes(tag)) tagsNext.push(tag)
  }
  return { tags: tagsNext.slice(0, 24), values }
}

function normalizeSessionLocale(value: unknown): 'zh-CN' | 'en-US' | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.trim().replace(/_/g, '-').toLowerCase()
  if (!cleaned || cleaned === 'system' || cleaned === '*') return undefined
  if (cleaned === 'zh' || cleaned.startsWith('zh-')) return 'zh-CN'
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en-US'
  return undefined
}

function normalizeAutoCompactInputTokens(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.min(10_000_000, Math.floor(n))
}

/** 每回合最大 agent 步数：未设 / 非正数 / 非数字 = 不限制（返回 undefined）。 */
export const MAX_SESSION_STEPS_CEILING = 10_000
function normalizeMaxSteps(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.min(MAX_SESSION_STEPS_CEILING, Math.floor(n))
}

export function mergeInspectorBind(
  base: SessionInspectorBind | undefined,
  patch: SessionInspectorBind,
): SessionInspectorBind | undefined {
  const next: SessionInspectorBind = {}
  if (typeof base?.tab === 'string') next.tab = base.tab
  if (Array.isArray(base?.opened)) next.opened = [...base.opened]
  if (Array.isArray(base?.pinned)) next.pinned = [...base.pinned]
  if (base?.dbPaths) next.dbPaths = { ...base.dbPaths }
  if (base?.splitTree) next.splitTree = base.splitTree
  if (typeof base?.focusedLeafId === 'string' && base.focusedLeafId.trim()) {
    next.focusedLeafId = base.focusedLeafId.trim().slice(0, 80)
  }
  if (base?.windowMeta) {
    const cloned: Record<string, Record<string, unknown>> = {}
    for (const [k, v] of Object.entries(base.windowMeta)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) cloned[k] = { ...v }
    }
    next.windowMeta = cloned
  }
  if (typeof patch.tab === 'string') next.tab = patch.tab.trim().slice(0, 160)
  if (Array.isArray(patch.opened)) {
    next.opened = [...new Set(patch.opened.map((item) => String(item).trim()).filter(Boolean))].slice(0, INSPECTOR_OPENED_MAX)
  }
  if (Array.isArray(patch.pinned)) {
    next.pinned = [...new Set(patch.pinned.map((item) => String(item).trim()).filter(Boolean))].slice(0, INSPECTOR_OPENED_MAX)
  }
  if (next.opened && next.pinned) {
    next.pinned = next.pinned.filter((id) => next.opened!.includes(id))
  }
  if (patch.dbPaths) {
    const dbPaths = normalizeInspectorBind({ dbPaths: patch.dbPaths })?.dbPaths
    if (dbPaths) next.dbPaths = dbPaths
    else delete next.dbPaths
  }
  if ('splitTree' in patch) {
    if ((patch.splitTree as unknown) === null) {
      delete next.splitTree
    } else if (patch.splitTree) {
      const sanitized = sanitizeSplitTree(patch.splitTree, INSPECTOR_OPENED_MAX)
      if (sanitized) next.splitTree = sanitized
    }
  }
  if (next.splitTree && next.opened && (Array.isArray(patch.opened) || patch.splitTree !== undefined)) {
    next.splitTree = normalizeSplitTree(next.splitTree, next.opened, next.tab ?? '')
  }
  if (typeof patch.focusedLeafId === 'string') {
    const clean = patch.focusedLeafId.trim().slice(0, 80)
    if (clean) next.focusedLeafId = clean
    else delete next.focusedLeafId
  }
  if (next.splitTree && next.focusedLeafId) {
    next.focusedLeafId = findLeaf(next.splitTree, next.focusedLeafId)?.id ?? listLeaves(next.splitTree)[0]?.id
  }
  if (patch.windowMeta) {
    const windowMeta = normalizeInspectorWindowMeta(patch.windowMeta)
    if (windowMeta) next.windowMeta = windowMeta
    else delete next.windowMeta
  }
  return Object.keys(next).length ? next : undefined
}

function normalizeAcpRemoteSessions(
  raw: unknown,
): Record<string, SessionAcpRemoteSessionState> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, SessionAcpRemoteSessionState> = {}
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(rawKey).trim().slice(0, 256)
    if (!key || !rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue
    const rec = rawVal as Record<string, unknown>
    const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim().slice(0, 256) : ''
    if (!sessionId) continue
    const syncedEventSeq =
      typeof rec.syncedEventSeq === 'number' && Number.isInteger(rec.syncedEventSeq) && rec.syncedEventSeq >= 0
        ? rec.syncedEventSeq
        : undefined
    out[key] = syncedEventSeq !== undefined ? { sessionId, syncedEventSeq } : { sessionId }
    if (Object.keys(out).length >= 8) break
  }
  return Object.keys(out).length ? out : undefined
}

export function normalizeSessionConfig(value: unknown): SessionConfig | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const next: SessionConfig = {}
  if (typeof raw.title === 'string' && raw.title.trim()) next.title = raw.title.trim().slice(0, 80)
  if (raw.runtime === 'native' || raw.runtime === 'acp') next.runtime = raw.runtime
  const acp = normalizeSessionAcpConfig(raw.acp)
  if (acp) next.acp = acp
  const acpRemoteSessions = normalizeAcpRemoteSessions(raw.acpRemoteSessions)
  if (acpRemoteSessions) next.acpRemoteSessions = acpRemoteSessions
  if (raw.provider === 'deepseek' || raw.provider === 'openai' || raw.provider === 'anthropic') next.provider = raw.provider
  if (typeof raw.model === 'string' && raw.model.trim()) next.model = raw.model.trim()
  if (typeof raw.systemPrompt === 'string') next.systemPrompt = raw.systemPrompt
  if (raw.agentMode === 'minimal' || raw.agentMode === 'file' || raw.agentMode === 'plan') next.agentMode = raw.agentMode
  if (raw.agentMode === 'standard' || raw.agentMode === 'create') next.agentMode = 'standard'
  if (typeof raw.templateId === 'string' && raw.templateId.trim()) {
    next.templateId = raw.templateId.trim().slice(0, 128)
  }
  if (Array.isArray(raw.skills)) {
    next.skills = [...new Set(raw.skills.map((name) => String(name).trim()).filter(Boolean))].slice(0, 64)
  }
  if (Array.isArray(raw.tools)) {
    next.tools = [...new Set(raw.tools.map((name) => String(name).trim()).filter(Boolean))].slice(0, 128)
  }
  if (typeof raw.spawnDepth === 'number' && Number.isInteger(raw.spawnDepth) && raw.spawnDepth >= 0) {
    next.spawnDepth = Math.min(32, raw.spawnDepth)
  }
  if (typeof raw.spawnedBy === 'string' && raw.spawnedBy.trim()) {
    next.spawnedBy = raw.spawnedBy.trim().slice(0, 128)
  }
  const goal = normalizeSessionGoal(raw.goal)
  if (goal) next.goal = goal
  if (Array.isArray(raw.extraTools)) {
    next.extraTools = [...new Set(raw.extraTools.map((name) => String(name).trim()).filter(Boolean))]
  }
  const tag = absorbLegacySessionTags(asSessionTag(raw.tag), raw.tags)
  if (tag) next.tag = tag
  if (typeof raw.pinned === 'boolean') next.pinned = raw.pinned
  if (typeof raw.emoji === 'string') next.emoji = raw.emoji
  if (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) && raw.createdAt > 0) next.createdAt = raw.createdAt
  const inspector = normalizeInspectorBind(raw.inspector)
  if (inspector) next.inspector = inspector
  const autoCompact = normalizeAutoCompactInputTokens(raw.autoCompactInputTokens)
  if (autoCompact) next.autoCompactInputTokens = autoCompact
  const maxSteps = normalizeMaxSteps(raw.maxSteps)
  if (maxSteps) next.maxSteps = maxSteps
  if (raw.skipLlmImages === true) next.skipLlmImages = true
  if (Array.isArray(raw.omitImageSeqs)) {
    const seqs = [...new Set(raw.omitImageSeqs.filter((seq): seq is number => Number.isInteger(seq) && seq >= 0))]
    if (seqs.length) next.omitImageSeqs = seqs.slice(0, 256)
  }
  const locale = normalizeSessionLocale(raw.locale)
  if (locale) next.locale = locale
  const dependsOn = normalizeDependsOnList(raw.dependsOn)
  if (dependsOn.length) next.dependsOn = dependsOn
  if (typeof raw.pipelineTitle === 'string' && raw.pipelineTitle.trim()) {
    next.pipelineTitle = raw.pipelineTitle.trim().slice(0, 80)
  }
  if (typeof raw.pipelinePrompt === 'string' && raw.pipelinePrompt.trim()) {
    next.pipelinePrompt = raw.pipelinePrompt.trim().slice(0, 16_000)
  }
  const handoffMode = normalizeHandoffMode(raw.handoffMode)
  if (handoffMode) next.handoffMode = handoffMode
  const handoffTriggeredFrom = normalizeHandoffTriggeredFrom(raw.handoffTriggeredFrom)
  if (handoffTriggeredFrom) next.handoffTriggeredFrom = handoffTriggeredFrom
  if (typeof raw.loopRunId === 'string' && raw.loopRunId.trim()) {
    next.loopRunId = raw.loopRunId.trim().slice(0, 128)
  }
  const loopIteration = normalizeLoopIteration(raw.loopIteration)
  if (loopIteration !== undefined) next.loopIteration = loopIteration
  delete (next as { tags?: unknown }).tags
  return Object.keys(next).length ? next : undefined
}

export type SessionAcpConfigPatch = Omit<SessionAcpConfig, 'remoteSessionId' | 'syncedEventSeq'> & {
  remoteSessionId?: string | null
  syncedEventSeq?: number | null
}

/**
 * 构造「清空当前 ACP 远端会话状态（remoteSessionId / syncedEventSeq 及对应 acpRemoteSessions 缓存）」的 patch。
 * 若配置中没有任何 ACP 远端会话信息，返回 null。
 */
export function buildResetAcpRemoteSessionPatch(
  config: SessionConfig | undefined | null,
): {
  acp?: SessionAcpConfigPatch
  acpRemoteSessions?: Record<string, SessionAcpRemoteSessionState> | null
} | null {
  if (!config) return null
  const curAcp = config.acp
  const curRemoteMap = config.acpRemoteSessions
  if (curAcp?.command?.trim()) {
    const engineKey = acpEngineSessionKey(curAcp)
    const hasActiveRemote =
      Boolean(curAcp.remoteSessionId?.trim()) || curAcp.syncedEventSeq !== undefined
    const hasMapEntry = Boolean(engineKey && curRemoteMap && engineKey in curRemoteMap)
    if (!hasActiveRemote && !hasMapEntry) return null
    const nextMap: Record<string, SessionAcpRemoteSessionState> = { ...(curRemoteMap ?? {}) }
    if (engineKey) delete nextMap[engineKey]
    return {
      acp: {
        ...curAcp,
        remoteSessionId: null,
        syncedEventSeq: null,
      },
      acpRemoteSessions: Object.keys(nextMap).length > 0 ? nextMap : null,
    }
  }
  if (curRemoteMap && Object.keys(curRemoteMap).length > 0) {
    return { acpRemoteSessions: null }
  }
  return null
}

export function mergeSessionConfig(
  base: SessionConfig | undefined,
  patch: Omit<
    SessionConfig,
    | 'title'
    | 'runtime'
    | 'acp'
    | 'acpRemoteSessions'
    | 'systemPrompt'
    | 'templateId'
    | 'skills'
    | 'tools'
    | 'spawnDepth'
    | 'spawnedBy'
    | 'inspector'
    | 'goal'
    | 'skipLlmImages'
    | 'locale'
    | 'maxSteps'
    | 'dependsOn'
    | 'pipelineTitle'
    | 'pipelinePrompt'
    | 'handoffMode'
    | 'handoffTriggeredFrom'
    | 'loopRunId'
    | 'loopIteration'
  > & {
    title?: string | null
    runtime?: SessionRuntime | null
    acp?: SessionAcpConfigPatch | null
    acpRemoteSessions?: Record<string, SessionAcpRemoteSessionState> | null
    systemPrompt?: string | null
    templateId?: string | null
    skills?: string[] | null
    tools?: string[] | null
    spawnDepth?: number | null
    spawnedBy?: string | null
    inspector?: SessionInspectorBind | null
    goal?: SessionGoal | null
    skipLlmImages?: boolean | null
    locale?: string | null
    maxSteps?: number | null
    dependsOn?: string[] | null
    pipelineTitle?: string | null
    pipelinePrompt?: string | null
    handoffMode?: PipelineHandoffMode | null
    handoffTriggeredFrom?: Record<string, number> | null
    loopRunId?: string | null
    loopIteration?: number | null
  },
): SessionConfig | undefined {
  const next: SessionConfig = { ...(base ?? {}) }
  if ('title' in patch) {
    if (patch.title == null || !String(patch.title).trim()) delete next.title
    else next.title = String(patch.title).trim().slice(0, 80)
  }
  if ('runtime' in patch) {
    if (patch.runtime === 'acp') next.runtime = 'acp'
    else if (patch.runtime === 'native' || patch.runtime == null) delete next.runtime
  }
  if ('acpRemoteSessions' in patch) {
    const normalizedMap = normalizeAcpRemoteSessions(patch.acpRemoteSessions)
    if (normalizedMap) next.acpRemoteSessions = normalizedMap
    else delete next.acpRemoteSessions
  }
  if ('acp' in patch) {
    const remoteMap: Record<string, SessionAcpRemoteSessionState> = { ...(next.acpRemoteSessions ?? {}) }
    const baseKey = acpEngineSessionKey(base?.acp)
    const explicitClearRemoteSession =
      patch.acp != null &&
      'remoteSessionId' in patch.acp &&
      (patch.acp.remoteSessionId === null || patch.acp.remoteSessionId === '')
    const explicitClearSyncedSeq =
      patch.acp != null &&
      'syncedEventSeq' in patch.acp &&
      patch.acp.syncedEventSeq === null
    if (!explicitClearRemoteSession && baseKey && base?.acp?.remoteSessionId) {
      remoteMap[baseKey] = {
        sessionId: base.acp.remoteSessionId,
        ...(base.acp.syncedEventSeq !== undefined ? { syncedEventSeq: base.acp.syncedEventSeq } : {}),
      }
    }
    if (patch.acp == null) {
      delete next.acp
    } else {
      const normalized = normalizeSessionAcpConfig(patch.acp)
      if (normalized) {
        const mergedAcp: SessionAcpConfig = { ...normalized }
        const nextKey = acpEngineSessionKey(mergedAcp)
        if (explicitClearRemoteSession) {
          delete mergedAcp.remoteSessionId
          delete mergedAcp.syncedEventSeq
          if (nextKey) delete remoteMap[nextKey]
          if (baseKey && isSameAcpEngine(base?.acp, mergedAcp)) delete remoteMap[baseKey]
        } else if (isSameAcpEngine(base?.acp, mergedAcp)) {
          if (!mergedAcp.remoteSessionId && base?.acp?.remoteSessionId) {
            mergedAcp.remoteSessionId = base.acp.remoteSessionId
          }
          if (
            !explicitClearSyncedSeq &&
            mergedAcp.syncedEventSeq === undefined &&
            base?.acp?.syncedEventSeq !== undefined &&
            mergedAcp.remoteSessionId === base?.acp?.remoteSessionId
          ) {
            mergedAcp.syncedEventSeq = base.acp.syncedEventSeq
          }
        } else if (!mergedAcp.remoteSessionId && nextKey && remoteMap[nextKey]) {
          mergedAcp.remoteSessionId = remoteMap[nextKey]!.sessionId
          if (
            !explicitClearSyncedSeq &&
            mergedAcp.syncedEventSeq === undefined &&
            remoteMap[nextKey]!.syncedEventSeq !== undefined
          ) {
            mergedAcp.syncedEventSeq = remoteMap[nextKey]!.syncedEventSeq
          }
        }
        if (nextKey && mergedAcp.remoteSessionId) {
          remoteMap[nextKey] = {
            sessionId: mergedAcp.remoteSessionId,
            ...(mergedAcp.syncedEventSeq !== undefined ? { syncedEventSeq: mergedAcp.syncedEventSeq } : {}),
          }
        }
        next.acp = mergedAcp
      } else {
        delete next.acp
      }
    }
    const normalizedMap = normalizeAcpRemoteSessions(remoteMap)
    if (normalizedMap) next.acpRemoteSessions = normalizedMap
    else delete next.acpRemoteSessions
  }
  if (patch.provider === 'deepseek' || patch.provider === 'openai' || patch.provider === 'anthropic') next.provider = patch.provider
  if (typeof patch.model === 'string') {
    if (!patch.model.trim()) delete next.model
    else next.model = patch.model.trim()
  }
  if ('systemPrompt' in patch) {
    if (patch.systemPrompt == null) delete next.systemPrompt
    else next.systemPrompt = String(patch.systemPrompt)
  }
  const rawMode: string | undefined = patch.agentMode
  if (rawMode === 'minimal' || rawMode === 'file' || rawMode === 'plan') next.agentMode = rawMode
  if (rawMode === 'standard' || rawMode === 'create') next.agentMode = 'standard'
  if ('templateId' in patch) {
    if (patch.templateId == null || !String(patch.templateId).trim()) delete next.templateId
    else next.templateId = String(patch.templateId).trim().slice(0, 128)
  }
  if ('skills' in patch) {
    if (patch.skills == null) delete next.skills
    else if (Array.isArray(patch.skills)) {
      next.skills = [...new Set(patch.skills.map((name) => String(name).trim()).filter(Boolean))].slice(0, 64)
    }
  }
  if ('tools' in patch) {
    if (patch.tools == null) delete next.tools
    else if (Array.isArray(patch.tools)) {
      next.tools = [...new Set(patch.tools.map((name) => String(name).trim()).filter(Boolean))].slice(0, 128)
    }
  }
  if ('spawnDepth' in patch) {
    if (patch.spawnDepth == null) delete next.spawnDepth
    else if (typeof patch.spawnDepth === 'number' && Number.isInteger(patch.spawnDepth) && patch.spawnDepth >= 0) {
      next.spawnDepth = Math.min(32, patch.spawnDepth)
    }
  }
  if ('spawnedBy' in patch) {
    if (patch.spawnedBy == null || !String(patch.spawnedBy).trim()) delete next.spawnedBy
    else next.spawnedBy = String(patch.spawnedBy).trim().slice(0, 128)
  }
  if ('goal' in patch) {
    if (patch.goal == null) delete next.goal
    else {
      const goal = normalizeSessionGoal(patch.goal)
      if (goal) next.goal = goal
      else delete next.goal
    }
  }
  if (Array.isArray(patch.extraTools)) {
    next.extraTools = [...new Set(patch.extraTools.map((name) => String(name).trim()).filter(Boolean))]
  }
  if (Array.isArray((patch as { tags?: unknown }).tags) && !('tag' in patch)) {
    const tag = absorbLegacySessionTags(next.tag, (patch as { tags?: unknown }).tags)
    if (tag) next.tag = tag
    else delete next.tag
  }
  if (typeof patch.pinned === 'boolean') {
    if (patch.pinned) next.pinned = true
    else delete next.pinned
  }
  if ('emoji' in patch) {
    if (patch.emoji == null || !String(patch.emoji)) delete next.emoji
    else next.emoji = String(patch.emoji)
  }
  if ('tag' in patch) {
    if (patch.tag == null) delete next.tag
    else next.tag = patch.tag
  }
  if (typeof patch.createdAt === 'number' && Number.isFinite(patch.createdAt) && patch.createdAt > 0) {
    next.createdAt = patch.createdAt
  }
  if ('inspector' in patch) {
    if (patch.inspector == null) delete next.inspector
    else {
      const incoming = normalizeInspectorBind(patch.inspector) ?? patch.inspector
      const inspector = mergeInspectorBind(next.inspector, incoming)
      if (inspector) next.inspector = inspector
      else delete next.inspector
    }
  }
  if ('autoCompactInputTokens' in patch) {
    const autoCompact = normalizeAutoCompactInputTokens(patch.autoCompactInputTokens)
    if (autoCompact) next.autoCompactInputTokens = autoCompact
    else delete next.autoCompactInputTokens
  }
  if ('skipLlmImages' in patch) {
    if (patch.skipLlmImages) next.skipLlmImages = true
    else delete next.skipLlmImages
  }
  if ('omitImageSeqs' in patch) {
    const seqs = Array.isArray(patch.omitImageSeqs)
      ? [...new Set(patch.omitImageSeqs.filter((seq) => Number.isInteger(seq) && seq >= 0))]
      : []
    if (seqs.length) next.omitImageSeqs = seqs.slice(0, 256)
    else delete next.omitImageSeqs
  }
  if ('locale' in patch) {
    const locale = normalizeSessionLocale(patch.locale)
    if (locale) next.locale = locale
    else delete next.locale
  }
  if ('maxSteps' in patch) {
    const maxSteps = normalizeMaxSteps(patch.maxSteps)
    if (maxSteps) next.maxSteps = maxSteps
    else delete next.maxSteps
  }
  if ('dependsOn' in patch) {
    if (patch.dependsOn == null) {
      delete next.dependsOn
    } else {
      const deps = normalizeDependsOnList(patch.dependsOn)
      if (deps.length) next.dependsOn = deps
      else delete next.dependsOn
    }
  }
  if ('pipelineTitle' in patch) {
    if (patch.pipelineTitle == null || !String(patch.pipelineTitle).trim()) delete next.pipelineTitle
    else next.pipelineTitle = String(patch.pipelineTitle).trim().slice(0, 80)
  }
  if ('pipelinePrompt' in patch) {
    if (patch.pipelinePrompt == null || !String(patch.pipelinePrompt).trim()) delete next.pipelinePrompt
    else next.pipelinePrompt = String(patch.pipelinePrompt).trim().slice(0, 16_000)
  }
  if ('handoffMode' in patch) {
    const mode = normalizeHandoffMode(patch.handoffMode)
    if (mode) next.handoffMode = mode
    else delete next.handoffMode
  }
  if ('handoffTriggeredFrom' in patch) {
    if (patch.handoffTriggeredFrom == null) {
      delete next.handoffTriggeredFrom
    } else {
      const triggered = normalizeHandoffTriggeredFrom(patch.handoffTriggeredFrom)
      if (triggered) next.handoffTriggeredFrom = triggered
      else delete next.handoffTriggeredFrom
    }
  }
  if ('loopRunId' in patch) {
    if (patch.loopRunId == null || !String(patch.loopRunId).trim()) delete next.loopRunId
    else next.loopRunId = String(patch.loopRunId).trim().slice(0, 128)
  }
  if ('loopIteration' in patch) {
    if (patch.loopIteration == null) {
      delete next.loopIteration
    } else {
      const iter = normalizeLoopIteration(patch.loopIteration)
      if (iter !== undefined) next.loopIteration = iter
      else delete next.loopIteration
    }
  }
  delete (next as { tags?: unknown }).tags
  return Object.keys(next).length ? next : undefined
}

export interface SessionRecord {
  id: string
  version: number
  events: SessionEvent[]
  project?: SessionProject
  mascot?: SessionMascot
  config?: SessionConfig
}

/** 侧栏列表用：不必加载整段 events。 */
export interface SessionSummary {
  id: string
  version: number
  eventCount: number
  title: string
  updatedAt: number
  /** 最近一条 user/message 的时间。助手回复、工具和流式片段不算。 */
  lastMessageAt?: number
  /** 最近一次已完成回合的结束时间（若存在未闭合 turn/start 则为空）。 */
  lastTurnEndedAt?: number
  /** 最近一次已完成回合的结束原因（若存在未闭合 turn/start 则为空）。 */
  lastTurnEndReason?: string
  project?: SessionProject
  mascot?: SessionMascot
  config?: SessionConfig
}

/** 侧栏排序用：只认用户发出的消息。助手回复和工具调用不会改这个时间。 */
export function lastSpokenAt(events: SessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'user/message') return event.ts
  }
  return 0
}

function deriveEventTitle(events: SessionEvent[]): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'user/message' && event.text.trim()) return event.text.slice(0, 48)
  }
  return ''
}

export function sessionDisplayTitle(record: {
  id: string
  events: SessionEvent[]
  config?: SessionConfig
  mascot?: SessionMascot
}): string {
  const named = record.config?.title?.trim()
  if (named) return named.slice(0, 80)
  const fromChat = deriveEventTitle(record.events)
  if (fromChat) return fromChat
  if (record.mascot) return nameFromSessionMascot(record.mascot)
  return record.id.slice(0, 8)
}

/**
 * 可选的按工作区下推过滤条件（向后兼容：不传参数时返回全量摘要）。
 */
export interface SessionSummaryFilter {
  workspaceId?: string
  /** 为 true 时额外包含未被任何工作区认领的旧会话（仅本机 home 非 strict 模式）。 */
  includeUnclaimed?: boolean
}

export interface SessionEventsDelta {
  meta: Omit<SessionRecord, 'events'>
  events: SessionEvent[]
  totalEvents: number
  latestSeq: number
}

export interface SessionStore {
  load(id: string): Promise<SessionRecord | undefined>
  loadMany?(ids: string[]): Promise<Map<string, SessionRecord>>
  findHealCandidateIds?(): Promise<string[] | undefined>
  save(record: SessionRecord): Promise<void>
  list(): Promise<string[]>
  listSummaries(filter?: SessionSummaryFilter): Promise<SessionSummary[]>
  /** 可选：按 id 只读摘要，不碰事件日志。取创建人名/形象时优先走它。 */
  peekSummary?(id: string): SessionSummary | undefined
  /** 可选：按 (agentId, seq) 精确读取单条事件，避免加载整条会话全部历史。 */
  loadEvent?(id: string, seq: number): Promise<SessionEvent | undefined>
  /** 可选：按 (agentId, sinceSeq) 增量读取事件切片与轻量元信息。 */
  loadEventsAfter?(agentId: string, sinceSeq: number): Promise<SessionEventsDelta | undefined>
  /** 可选：仅原地更新 mascot 元数据列，不重写事件日志。 */
  patchMascot?(
    id: string,
    mascot: SessionMascot,
    workspaceId?: string | SessionSummaryFilter,
  ): Promise<boolean> | boolean
  /** 可选：注入空间摘要过滤解析器。 */
  setWorkspaceFilterResolver?(resolver: (() => SessionSummaryFilter | undefined) | null): void
  /** 可选：同步读取已缓存的按账号已读水位（reviewedAt）。 */
  getReviewedAt?(agentId: string, accountId?: string): number | undefined
  /** 可选：异步读取按账号已读水位（reviewedAt）并回填缓存。 */
  getReviewedAtAsync?(agentId: string, accountId?: string): Promise<number | undefined>
  /** 可选：批量预热当前账号下指定代理集合的已读水位。 */
  hydrateReviewedAts?(agentIds: ReadonlyArray<string>, accountId?: string): Promise<Map<string, number>>
  /** 可选：按账号单调递增持久化已读水位（MAX(existing, next)）。 */
  markReviewed?(agentId: string, reviewedAt: number, accountId?: string): Promise<number>
  delete(id: string): Promise<boolean>
}
