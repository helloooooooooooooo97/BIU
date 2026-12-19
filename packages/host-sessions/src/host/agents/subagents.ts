import { AsyncLocalStorage } from 'node:async_hooks'
import { Service, type Context } from 'cordis'
import { getSessionsEnvConfig } from '@biu/host-runtime'
import { currentAgentId } from '../session-scope.ts'
import type { AgentHandle, AgentTurn } from '@biu/types/agent-loop'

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

export type SubagentRole = 'general' | 'explore' | 'plan' | 'verify'
export type SubagentStatus = 'running' | 'idle' | 'completed' | 'failed' | 'killed'

const SUBAGENT_ROLES: readonly SubagentRole[] = ['general', 'explore', 'plan', 'verify']
/** 只读角色：子会话固定为 plan 模式，不能改文件。 */
const READ_ONLY_ROLES: ReadonlySet<SubagentRole> = new Set(['explore', 'plan'])
const MAX_SUMMARY_CHARS = 2000
const MAX_TRACKED_SUBAGENTS = 256

export function parseSubagentRole(value: unknown): SubagentRole {
  if (typeof value === 'string' && (SUBAGENT_ROLES as readonly string[]).includes(value)) {
    return value as SubagentRole
  }
  return 'general'
}

export interface SpawnOptions {
  prompt: string
  /** true：fork 父会话日志；默认空会话隔离。 */
  inherit?: boolean
  parentAgentId?: string
  /** 父会话取消信号：父会话中断时级联取消子 agent。 */
  signal?: AbortSignal
  /** 角色：explore / plan 会把子会话设为 plan（只读）模式。默认 general。 */
  role?: SubagentRole
  /** 子会话模型覆盖（写入子会话 config.model）。 */
  model?: string
  /** true：立即返回 `{ agentId, status: 'running' }`，完成后自动通知父 agent。隐含 keepAlive。 */
  background?: boolean
  /** true：回合结束后不销毁句柄，可用 `subagent_send` 继续对话，直到 kill / 父会话销毁。 */
  keepAlive?: boolean
}

export interface SubagentInfo {
  agentId: string
  parentAgentId: string
  role: SubagentRole
  model?: string
  status: SubagentStatus
  inherited: boolean
  keepAlive: boolean
  background: boolean
  steps: number
  turns: number
  lastResult: string
  error?: string
  createdAt: number
  updatedAt: number
  finishedAt?: number
}

export interface SpawnResult {
  agentId: string
  text: string
  steps: AgentTurn['steps']
  inherited: boolean
  role: SubagentRole
  status: SubagentStatus
}

export interface BackgroundSpawnResult {
  agentId: string
  status: 'running'
  role: SubagentRole
  inherited: boolean
}

interface ManagedSubagent extends SubagentInfo {
  handle?: AgentHandle
  abort: AbortController
  depth: number
  /** 当前是否占用并发槽位（仅回合运行期间占用）。 */
  slotHeld: boolean
  /** 每次发起回合自增；过期回合（已 kill / 被新回合取代）的收尾不再改写状态。 */
  runId: number
  detachParent?: () => void
}

function clip(text: string): string {
  return text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS)}…` : text
}

function isCancelError(error: unknown): boolean {
  return /cancelled|AbortError|aborted/i.test(String(error))
}

export class SubagentsService extends Service {
  private activeGlobal = 0
  private activeByParent = new Map<string, number>()
  private managed = new Map<string, ManagedSubagent>()

  constructor(
    ctx: Context,
    private readonly config: SubagentsConfig = {},
  ) {
    super(ctx, 'subagents')
    ctx.effect(() => () => this.disposeAll(), 'subagents.cascade-dispose')
  }

  /** 当前占用并发槽位（正在跑回合）的子 agent 数。 */
  activeCount(): number {
    return this.activeGlobal
  }

  private acquireSlot(parentKey: string): void {
    const sessionsEnv = getSessionsEnvConfig()
    const maxGlobal = resolvePositiveLimit(
      this.config.maxGlobal,
      sessionsEnv.subagentMaxGlobal,
      DEFAULT_SUBAGENT_MAX_GLOBAL,
    )
    if (this.activeGlobal >= maxGlobal) {
      throw new Error(`subagent global concurrency limit reached (max ${maxGlobal})`)
    }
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
  }

  private releaseSlotFor(parentKey: string): void {
    this.activeGlobal = Math.max(0, this.activeGlobal - 1)
    if (parentKey) {
      const nextCount = (this.activeByParent.get(parentKey) ?? 1) - 1
      if (nextCount <= 0) this.activeByParent.delete(parentKey)
      else this.activeByParent.set(parentKey, nextCount)
    }
  }

  private releaseSlot(rec: ManagedSubagent): void {
    if (!rec.slotHeld) return
    rec.slotHeld = false
    this.releaseSlotFor(rec.parentAgentId)
  }

  private prune(): void {
    if (this.managed.size <= MAX_TRACKED_SUBAGENTS) return
    for (const [id, rec] of this.managed) {
      if (this.managed.size <= MAX_TRACKED_SUBAGENTS) break
      if (rec.status === 'running' || rec.handle) continue
      this.managed.delete(id)
    }
  }

  /** 读状态时避免 TS 把赋值后的字面量窄化（状态会被异步 kill 改写）。 */
  private statusOf(rec: ManagedSubagent): SubagentStatus {
    return rec.status
  }

  private snapshot(rec: ManagedSubagent): SubagentInfo {
    return {
      agentId: rec.agentId,
      parentAgentId: rec.parentAgentId,
      role: rec.role,
      ...(rec.model ? { model: rec.model } : {}),
      status: rec.status,
      inherited: rec.inherited,
      keepAlive: rec.keepAlive,
      background: rec.background,
      steps: rec.steps,
      turns: rec.turns,
      lastResult: rec.lastResult,
      ...(rec.error ? { error: rec.error } : {}),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      ...(rec.finishedAt ? { finishedAt: rec.finishedAt } : {}),
    }
  }

  /** 子 agent 的父会话 key：显式参数优先，其次当前 agent 上下文。 */
  private resolveParentKey(parentAgentId?: string): string {
    return parentAgentId?.trim() || currentAgentId()?.trim() || ''
  }

  list(parentAgentId?: string): SubagentInfo[] {
    const key = parentAgentId?.trim() || currentAgentId()?.trim() || ''
    return [...this.managed.values()]
      .filter((rec) => !key || rec.parentAgentId === key)
      .map((rec) => this.snapshot(rec))
  }

  status(agentId: string): SubagentInfo {
    return this.snapshot(this.require(agentId))
  }

  private require(agentId: string): ManagedSubagent {
    const rec = this.managed.get(String(agentId ?? '').trim())
    if (!rec) throw new Error(`unknown subagent: ${agentId}`)
    const caller = currentAgentId()?.trim()
    if (caller && rec.parentAgentId && rec.parentAgentId !== caller) {
      throw new Error(`subagent ${rec.agentId} does not belong to the current agent`)
    }
    return rec
  }

  /** 角色 / 模型落进子会话 config；只读角色必须真的进入 plan 模式，否则回退到最小模式。 */
  private async configureChild(childId: string, role: SubagentRole, model?: string): Promise<void> {
    const patch: Record<string, unknown> = {}
    if (READ_ONLY_ROLES.has(role)) patch.agentMode = 'plan'
    if (model?.trim()) patch.model = model.trim()
    if (!Object.keys(patch).length) return
    let updated = await this.ctx.sessions.patchConfig(childId, patch as never)
    if (patch.agentMode === 'plan' && (updated?.config?.agentMode as string | undefined) !== 'plan') {
      // 宿主尚未识别 plan 模式：退到最小工具集，宁可少给也不让只读角色拿到写权限。
      updated = await this.ctx.sessions.patchConfig(childId, { agentMode: 'minimal' })
    }
  }

  private async runTurn(rec: ManagedSubagent, prompt: string, notifyParent: boolean): Promise<AgentTurn> {
    const runId = ++rec.runId
    rec.status = 'running'
    rec.updatedAt = Date.now()
    delete rec.finishedAt
    delete rec.error
    const handle = rec.handle
    if (!handle) throw new Error(`subagent ${rec.agentId} has no live handle`)
    try {
      const turn = await subagentDepthStorage.run(rec.depth, () => handle.send(prompt))
      if (rec.runId !== runId || this.statusOf(rec) === 'killed') {
        throw new Error('cancelled')
      }
      if (rec.abort.signal.aborted) throw new Error('cancelled')
      rec.turns += 1
      rec.steps += turn.steps.length
      rec.lastResult = clip(turn.text)
      rec.status = rec.keepAlive ? 'idle' : 'completed'
      rec.finishedAt = rec.updatedAt = Date.now()
      this.finishTurn(rec, runId)
      if (notifyParent) this.notifyParent(rec)
      return turn
    } catch (error) {
      if (rec.runId === runId && this.statusOf(rec) !== 'killed') {
        const cancelled = isCancelError(error)
        rec.status = cancelled ? 'killed' : 'failed'
        if (!cancelled) rec.error = error instanceof Error ? error.message : String(error)
        rec.finishedAt = rec.updatedAt = Date.now()
        this.teardown(rec)
        if (notifyParent && !cancelled) this.notifyParent(rec)
      }
      throw error
    }
  }

  /** 回合正常结束：释放槽位；非 keepAlive 则立即销毁句柄。 */
  private finishTurn(rec: ManagedSubagent, runId: number): void {
    if (rec.runId !== runId) return
    this.releaseSlot(rec)
    if (!rec.keepAlive) this.teardown(rec)
  }

  /** 释放句柄 / 槽位 / 父信号监听，但保留记录供 list/status 查看。 */
  private teardown(rec: ManagedSubagent): void {
    this.releaseSlot(rec)
    rec.detachParent?.()
    rec.detachParent = undefined
    const handle = rec.handle
    rec.handle = undefined
    handle?.dispose()
    this.prune()
  }

  private notifyParent(rec: ManagedSubagent): void {
    if (!rec.parentAgentId) return
    const parent = this.ctx.agents?.get?.(rec.parentAgentId)
    if (!parent) return
    const head = `[subagent ${rec.agentId} (${rec.role}) ${rec.status === 'failed' ? 'failed' : 'finished'}]`
    const body = rec.status === 'failed' ? `error: ${rec.error ?? 'unknown'}` : rec.lastResult || '(no output)'
    try {
      void parent
        .send(`${head}\n${body}`, { wait: false, sender: { type: 'agent', agentId: rec.agentId } })
        .catch(() => undefined)
    } catch {
      // 父会话已销毁 / inbox 满：状态仍可通过 subagent_status 拉取。
    }
  }

  async spawn(options: SpawnOptions | string): Promise<SpawnResult | BackgroundSpawnResult> {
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

    const parentKey = this.resolveParentKey(opts.parentAgentId)
    this.acquireSlot(parentKey)

    const role = parseSubagentRole(opts.role)
    const background = Boolean(opts.background)
    const rec: ManagedSubagent = {
      agentId: '',
      parentAgentId: parentKey,
      role,
      ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
      status: 'running',
      inherited: Boolean(opts.inherit),
      keepAlive: background || Boolean(opts.keepAlive),
      background,
      steps: 0,
      turns: 0,
      lastResult: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      abort: new AbortController(),
      depth: nextDepth,
      slotHeld: true,
      runId: 0,
    }

    const onAbort = () => {
      rec.abort.abort()
      if (rec.agentId) this.killRecord(rec)
      else rec.status = 'killed'
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    rec.detachParent = () => opts.signal?.removeEventListener('abort', onAbort)

    try {
      const forkFrom = opts.parentAgentId?.trim() || currentAgentId()?.trim()
      const child = opts.inherit && forkFrom
        ? await this.ctx.sessions.fork(forkFrom)
        : await this.ctx.sessions.create()
      rec.agentId = child.id
      if (opts.signal?.aborted) throw new Error('cancelled')
      await this.configureChild(child.id, role, rec.model)
      rec.handle = await this.ctx.agents.create(child.id)
      if (opts.signal?.aborted || this.statusOf(rec) === 'killed') {
        rec.handle.cancel()
        throw new Error('cancelled')
      }
      this.managed.set(child.id, rec)
    } catch (error) {
      rec.status = this.statusOf(rec) === 'killed' ? 'killed' : 'failed'
      this.teardown(rec)
      throw error
    }

    if (background) {
      void this.runTurn(rec, opts.prompt, true).catch(() => undefined)
      return { agentId: rec.agentId, status: 'running', role, inherited: rec.inherited }
    }

    // 同步路径：与 v1 行为一致，回合结束（成功 / 失败 / 取消）即销毁句柄，除非 keepAlive。
    try {
      const turn = await this.runTurn(rec, opts.prompt, false)
      return {
        agentId: rec.agentId,
        text: turn.text,
        steps: turn.steps,
        inherited: rec.inherited,
        role,
        status: rec.status,
      }
    } finally {
      if (!rec.keepAlive || this.statusOf(rec) === 'failed' || this.statusOf(rec) === 'killed') this.teardown(rec)
    }
  }

  /** 给已有子 agent 发后续消息（会话已落盘，句柄被销毁后也可恢复）。 */
  async send(
    agentId: string,
    prompt: string,
    opts: { background?: boolean; signal?: AbortSignal } = {},
  ): Promise<SpawnResult | (BackgroundSpawnResult & { queued?: boolean })> {
    const rec = this.require(agentId)
    if (rec.status === 'killed') throw new Error(`subagent ${rec.agentId} was killed`)
    if (opts.signal?.aborted) throw new Error('cancelled')

    if (rec.status === 'running' && rec.handle) {
      // 正在跑：并入它的 inbox，下一步纠偏，不占新槽位。
      await rec.handle.send(prompt, { wait: false, sender: { type: 'agent', agentId: rec.parentAgentId || rec.agentId } })
      return { agentId: rec.agentId, status: 'running', role: rec.role, inherited: rec.inherited, queued: true }
    }

    this.acquireSlot(rec.parentAgentId)
    rec.slotHeld = true
    try {
      if (!rec.handle) rec.handle = await this.ctx.agents.create(rec.agentId)
    } catch (error) {
      this.releaseSlot(rec)
      throw error
    }
    rec.keepAlive = rec.keepAlive || Boolean(opts.background)
    rec.background = Boolean(opts.background)
    rec.abort = new AbortController()

    if (opts.background) {
      void this.runTurn(rec, prompt, true).catch(() => undefined)
      return { agentId: rec.agentId, status: 'running', role: rec.role, inherited: rec.inherited }
    }
    const onAbort = () => this.killRecord(rec)
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const turn = await this.runTurn(rec, prompt, false)
      return {
        agentId: rec.agentId,
        text: turn.text,
        steps: turn.steps,
        inherited: rec.inherited,
        role: rec.role,
        status: rec.status,
      }
    } finally {
      opts.signal?.removeEventListener('abort', onAbort)
      if (!rec.keepAlive || this.statusOf(rec) === 'failed' || this.statusOf(rec) === 'killed') this.teardown(rec)
    }
  }

  private killRecord(rec: ManagedSubagent): void {
    if (rec.status === 'killed') return
    rec.status = 'killed'
    rec.runId += 1
    rec.finishedAt = rec.updatedAt = Date.now()
    rec.abort.abort()
    rec.handle?.cancel()
    this.teardown(rec)
  }

  /** 取消并销毁子 agent，释放并发槽位。 */
  kill(agentId: string): SubagentInfo {
    const rec = this.require(agentId)
    this.killRecord(rec)
    return this.snapshot(rec)
  }

  private disposeAll(): void {
    for (const rec of [...this.managed.values()]) {
      if (rec.status === 'running' || rec.handle) this.killRecord(rec)
    }
    this.managed.clear()
  }
}

export const name = 'subagents'
export const inject = ['sessions', 'agents', 'tools']

export function apply(ctx: Context, config: SubagentsConfig = {}) {
  const subagents = new SubagentsService(ctx, config)
  ctx.tools.register({
    name: 'subagent_spawn',
    description:
      '在独立 session 中跑一个子 agent；inherit=true 时 fork 父代理上下文；role=explore/plan 为只读；background=true 立即返回并在完成后自动通知；keepAlive=true 可用 subagent_send 继续',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        inherit: { type: 'boolean' },
        parentAgentId: { type: 'string' },
        role: { type: 'string', enum: [...SUBAGENT_ROLES] },
        background: { type: 'boolean' },
        keepAlive: { type: 'boolean' },
        model: { type: 'string' },
      },
      required: ['prompt'],
    },
    execute: (args, signal) =>
      subagents.spawn({
        prompt: String(args.prompt),
        inherit: Boolean(args.inherit),
        parentAgentId: args.parentAgentId ? String(args.parentAgentId) : currentAgentId(),
        signal,
        ...(args.role ? { role: parseSubagentRole(args.role) } : {}),
        ...(args.model ? { model: String(args.model) } : {}),
        ...(args.background ? { background: true } : {}),
        ...(args.keepAlive ? { keepAlive: true } : {}),
      }),
  })
  ctx.tools.register({
    name: 'subagent_send',
    description: '给已存在的子 agent 发后续消息（复用其会话），可选 background 异步执行',
    parameters: {
      type: 'object',
      properties: {
        agentId: { type: 'string' },
        prompt: { type: 'string' },
        background: { type: 'boolean' },
      },
      required: ['agentId', 'prompt'],
    },
    execute: (args, signal) =>
      subagents.send(String(args.agentId), String(args.prompt), {
        background: Boolean(args.background),
        signal,
      }),
  })
  ctx.tools.register({
    name: 'subagent_status',
    description: '查看子 agent 的状态、最近输出与步数',
    parameters: {
      type: 'object',
      properties: { agentId: { type: 'string' } },
      required: ['agentId'],
    },
    execution: 'parallel',
    annotations: { readOnly: true, idempotent: true },
    execute: (args) => subagents.status(String(args.agentId)),
  })
  ctx.tools.register({
    name: 'subagent_list',
    description: '列出当前父会话派生的子 agent',
    parameters: {
      type: 'object',
      properties: { parentAgentId: { type: 'string' } },
    },
    execution: 'parallel',
    annotations: { readOnly: true, idempotent: true },
    execute: (args) => ({
      subagents: subagents.list(args.parentAgentId ? String(args.parentAgentId) : undefined),
    }),
  })
  ctx.tools.register({
    name: 'subagent_kill',
    description: '取消并销毁运行中 / 空闲的子 agent，释放并发槽位',
    parameters: {
      type: 'object',
      properties: { agentId: { type: 'string' } },
      required: ['agentId'],
    },
    execute: (args) => subagents.kill(String(args.agentId)),
  })
  ctx.tools.register({
    name: 'clock_now',
    description: '读取当前时间，返回 { iso, epochMs }（iso 为 ISO 8601 字符串，epochMs 为 Unix 毫秒时间戳，可直接用于 BIU datetime 字段）',
    parameters: { type: 'object', properties: {} },
    execution: 'parallel',
    annotations: { readOnly: true, idempotent: true },
    execute: () => {
      const now = new Date()
      return { iso: now.toISOString(), epochMs: now.getTime() }
    },
  })
}
