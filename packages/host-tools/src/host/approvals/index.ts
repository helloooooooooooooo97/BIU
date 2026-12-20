import { Service, type Context } from 'cordis'
import type { ToolAnnotations, ToolRequest } from '../index.ts'
import { currentActorContext, currentTenantScope } from '@biu/host-runtime/data-paths'
import { bindObservability } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { TenantStateMap } from '@biu/host-runtime/tenant-state'

/** 多租户云端默认超时：避免挂起的审批长期占用 worker 槽位。 */
export const DEFAULT_HOLD_TIMEOUT_MS = 60_000

/**
 * 默认审批等待时长：
 * - 云端多租户（enforceTenantQuotas）保持 60s 自动拒绝，避免槽位泄漏；
 * - 桌面交互模式返回 0 = 无限等待，直到用户决定或 abort 信号触发（不再 60s 静默拒绝）。
 */
export function defaultHoldTimeoutMs(): number {
  try {
    return getRuntimePolicy().enforceTenantQuotas ? DEFAULT_HOLD_TIMEOUT_MS : 0
  } catch {
    return DEFAULT_HOLD_TIMEOUT_MS
  }
}

/**
 * - `auto`：全部放行（群聊跨人委派调用仍需 Owner 审批）。
 * - `accept-edits`：自动放行只读工具与工作区文件/页面编辑；shell、删除、外部 MCP / 子代理 / 频道发送需审批。
 * - `hold`：所有非只读工具都需审批。
 */
export type ApprovalMode = 'auto' | 'accept-edits' | 'hold'
export const APPROVAL_MODES: readonly ApprovalMode[] = ['auto', 'accept-edits', 'hold']

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === 'auto' || value === 'accept-edits' || value === 'hold'
}

/** once=仅本次；session=当前会话（agent/频道）内记住；always=当前账号内记住。 */
export type ApprovalScope = 'once' | 'session' | 'always'

export interface ApprovalDecideOptions {
  scope?: ApprovalScope
  /** 规则模式：`tool`、`tool:argGlob`，工具名与参数均支持 `*` / `?` 通配（如 `bash:git status*`、`mcp_*`）。 */
  pattern?: string
}

export interface ApprovalRule {
  id: string
  pattern: string
  scope: 'session' | 'always'
  /** session 规则绑定的会话键（agentId，其次频道 id）；缺省表示账号内通用。 */
  sessionKey?: string
  createdAt: number
}

export interface ApprovalNotifyPayload {
  id: string
  name: string
  args: Record<string, unknown>
  accountId?: string
  workspaceId?: string
  channelId?: string
  runId?: string
  agentId?: string
  invokerId?: string
  /** 规则建议：前端「总是允许」按钮的默认模式。 */
  suggestedPattern?: string
}

type DecidePayload = {
  id: string
  allow: boolean
  channelId?: string
  runId?: string
  agentId?: string
  workspaceId?: string
  accountId: string
  scope?: ApprovalScope
  pattern?: string
}

export interface ApprovalResolvedPayload {
  id: string
  allow: boolean
  reason: 'decided' | 'rule' | 'timeout' | 'aborted' | 'revoked'
  accountId?: string
  workspaceId?: string
  channelId?: string
  runId?: string
  agentId?: string
  /** Remaining pending approvals for this agentId in the same tenant/workspace. */
  count?: number
}

type PendingItem = {
  req: ToolRequest
  accountId: string
  workspaceId: string
  channelId?: string
  runId?: string
  agentId?: string
  invokerId?: string
  /** 外部（ACP）桥接请求。 */
  external?: boolean
  /** 群聊跨人委派调用：审批绑定 Owner，允许规则不得自动放行。 */
  delegated?: boolean
  resolve: (allow: boolean) => void
  timer?: ReturnType<typeof setTimeout>
}

const MAX_RULES_PER_ACCOUNT = 256
const MAX_PATTERN_CHARS = 1_000

export class ApprovalsService extends Service {
  private modes: TenantStateMap<ApprovalMode>
  private rules: TenantStateMap<ApprovalRule[]>
  /** 0 表示无限等待（仅受 abort 信号与用户决定约束）。 */
  holdTimeoutMs = defaultHoldTimeoutMs()
  private notify: ((payload: ApprovalNotifyPayload) => void) | undefined
  private notifyListeners = new Set<(payload: ApprovalNotifyPayload) => void>()
  private decideListeners = new Set<(payload: DecidePayload) => void>()
  private resolvedListeners = new Set<(payload: ApprovalResolvedPayload) => void>()
  private pending = new Map<string, PendingItem>()

  get mode(): ApprovalMode {
    return this.modes.get() ?? 'auto'
  }

  set mode(next: ApprovalMode) {
    if (!isApprovalMode(next)) throw new Error(`unknown approval mode: ${String(next)}`)
    this.modes.set(next)
  }

  constructor(ctx: Context) {
    super(ctx, 'approvals')
    this.modes = new TenantStateMap(ctx, { granularity: 'account' })
    this.rules = new TenantStateMap(ctx, { granularity: 'account' })
    ctx.effect(() => {
      const rejectMatching = (predicate: (item: { accountId: string; workspaceId: string }) => boolean) => {
        for (const [id, item] of [...this.pending]) {
          if (!predicate(item)) continue
          this.pending.delete(id)
          if (item.timer) clearTimeout(item.timer)
          item.resolve(false)
          this.emitResolved(id, item, false, 'revoked')
        }
      }
      const offRevoked = ctx.on('tenant/revoked', (payload) => {
        rejectMatching(
          (item) =>
            item.accountId === payload.accountId &&
            (!payload.workspaceId || item.workspaceId === payload.workspaceId),
        )
      })
      const offDeleted = ctx.on('workspace/deleted', (payload) => {
        rejectMatching((item) => item.workspaceId === payload.workspaceId)
      })
      return () => {
        offRevoked()
        offDeleted()
        rejectMatching(() => true)
      }
    }, 'approvals.tenant-lifecycle')

    bindObservability(ctx, 'approvals.observability', (obs) =>
      obs.registerGauge('approvals', () => ({ pending: this.pending.size })),
    )
    ctx.tools.guard(async (req, signal) => {
      if (signal?.aborted) throw new Error('cancelled')
      const actor = currentActorContext()
      const delegatedGroupCall = isDelegatedGroupCall(actor)
      const annotations = safeAnnotations(ctx, req)
      if (!needsApproval(req, this.mode, delegatedGroupCall, annotations)) return req
      // 允许规则只对本人会话生效；群聊跨人委派必须逐次由 Owner 审批，规则不可绕过。
      if (!delegatedGroupCall && this.matchRule(req.name, req.args, sessionKeyOf(actor))) return req
      if (signal?.aborted) throw new Error('cancelled')
      const allow = await this.enqueue(req, actor, delegatedGroupCall, signal, undefined, false)
      return allow ? req : { ...req, deny: `denied: ${req.name}` }
    })
  }

  /**
   * 外部代理（如 ACP CLI 进程）发起的权限审批桥接：
   * - mode === 'auto'（且非群聊跨人委派）直接放行；
   * - mode === 'accept-edits' 时放行 ACP read/search/think/edit 类请求，其余排队；
   * - mode === 'hold' 时复用 BIU 同一套审批队列、超时与前端通知卡片。
   * 已命中的允许规则（非委派调用）直接放行。
   */
  async requestExternal(
    req: { name: string; args: Record<string, unknown>; agentId?: string },
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) throw new Error('cancelled')
    const actor = currentActorContext()
    const delegatedGroupCall = isDelegatedGroupCall(actor)
    if (!delegatedGroupCall) {
      if (this.mode === 'auto') return true
      if (this.mode === 'accept-edits' && externalAutoAllowedInAcceptEdits(req.args)) return true
      const sessionKey = req.agentId || sessionKeyOf(actor)
      if (this.matchRule(req.name, req.args, sessionKey)) return true
    }
    if (signal?.aborted) throw new Error('cancelled')
    return this.enqueue({ name: req.name, args: req.args }, actor, delegatedGroupCall, signal, req.agentId, true)
  }

  private enqueue(
    req: ToolRequest,
    actor: ReturnType<typeof currentActorContext>,
    delegatedGroupCall: boolean,
    signal: AbortSignal | undefined,
    agentIdOverride: string | undefined,
    external: boolean,
  ): Promise<boolean> {
    const id = crypto.randomUUID()
    const tenant = currentTenantScope()
    // 群聊跨人调用 Agent 触发敏感工具时，审批强绑定给 Agent Owner（delegatedBy），他人无法代点允许
    const accountId = (delegatedGroupCall && actor?.delegatedBy) || tenant.accountId
    const workspaceId = tenant.workspaceId
    const channelId = actor?.roomContext?.channelId
    const runId = actor?.runId
    const agentId = agentIdOverride || (actor?.type === 'agent' ? actor.actorId : undefined)
    const invokerId = actor?.invokerId
    const timeoutMs = this.holdTimeoutMs
    return new Promise<boolean>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        signal?.removeEventListener('abort', onAbort)
      }
      const finishResolve = (value: boolean) => {
        if (settled) return
        settled = true
        this.pending.delete(id)
        cleanup()
        resolve(value)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        const existing = this.pending.get(id)
        this.pending.delete(id)
        cleanup()
        if (existing) this.emitResolved(id, existing, false, 'aborted')
        reject(new Error('cancelled'))
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          const existing = this.pending.get(id)
          finishResolve(false)
          if (existing) this.emitResolved(id, existing, false, 'timeout')
        }, timeoutMs)
        timer.unref?.()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        req,
        accountId,
        workspaceId,
        ...(channelId ? { channelId } : {}),
        ...(runId ? { runId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(invokerId ? { invokerId } : {}),
        ...(external ? { external } : {}),
        ...(delegatedGroupCall ? { delegated: true } : {}),
        resolve: finishResolve,
        timer,
      })
      const payload: ApprovalNotifyPayload = {
        id,
        name: req.name,
        args: req.args,
        ...(accountId ? { accountId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(channelId ? { channelId } : {}),
        ...(runId ? { runId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(invokerId ? { invokerId } : {}),
        suggestedPattern: suggestPattern(req.name, req.args),
      }
      this.notify?.(payload)
      for (const fn of this.notifyListeners) {
        try {
          fn(payload)
        } catch {
          /* ignore */
        }
      }
    })
  }

  setNotify(notify: (payload: ApprovalNotifyPayload) => void) {
    this.notify = notify
  }

  onNotify(fn: (payload: ApprovalNotifyPayload) => void): () => void {
    this.notifyListeners.add(fn)
    return () => this.notifyListeners.delete(fn)
  }

  onDecide(fn: (payload: DecidePayload) => void): () => void {
    this.decideListeners.add(fn)
    return () => this.decideListeners.delete(fn)
  }

  onResolved(fn: (payload: ApprovalResolvedPayload) => void): () => void {
    this.resolvedListeners.add(fn)
    return () => this.resolvedListeners.delete(fn)
  }

  private matchesCurrentTenant(item: { accountId: string; workspaceId: string }) {
    const { accountId, workspaceId } = currentTenantScope()
    if (item.accountId !== accountId) return false
    if (item.workspaceId && item.workspaceId !== workspaceId) return false
    return true
  }

  private countForScope(accountId: string, workspaceId: string, agentId: string): number {
    if (!agentId) return 0
    let count = 0
    for (const item of this.pending.values()) {
      if (item.agentId !== agentId) continue
      if (item.accountId !== accountId) continue
      if (workspaceId && item.workspaceId && item.workspaceId !== workspaceId) continue
      count += 1
    }
    return count
  }

  /** Fast O(pending) in-memory map of pending approval counts per agentId in the current tenant/workspace. */
  pendingCountsByAgent(): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const item of this.pending.values()) {
      if (!this.matchesCurrentTenant(item)) continue
      if (!item.agentId) continue
      counts[item.agentId] = (counts[item.agentId] ?? 0) + 1
    }
    return counts
  }

  /** Fast O(pending) in-memory count of pending approvals for a single agentId. */
  pendingCountForAgent(agentId: string, scope?: { accountId?: string; workspaceId?: string }): number {
    if (!agentId) return 0
    if (scope && (scope.accountId !== undefined || scope.workspaceId !== undefined)) {
      return this.countForScope(scope.accountId ?? '', scope.workspaceId ?? '', agentId)
    }
    let count = 0
    for (const item of this.pending.values()) {
      if (!this.matchesCurrentTenant(item)) continue
      if (item.agentId === agentId) count += 1
    }
    return count
  }

  list() {
    return [...this.pending.entries()]
      .filter(([, item]) => this.matchesCurrentTenant(item))
      .map(([id, item]) => ({
        id,
        name: item.req.name,
        args: item.req.args,
        ...(item.agentId ? { agentId: item.agentId } : {}),
      }))
  }

  decide(id: string, allow: boolean, opts: ApprovalDecideOptions = {}) {
    const item = this.pending.get(id)
    if (!item || !this.matchesCurrentTenant(item)) throw new Error(`unknown approval: ${id}`)
    const scope: ApprovalScope = opts.scope === 'session' || opts.scope === 'always' ? opts.scope : 'once'
    let rule: ApprovalRule | undefined
    if (allow && scope !== 'once') {
      // 先校验模式，非法模式直接报错且不消费审批，用户可修正后重试。
      const pattern = normalizePattern(opts.pattern) || suggestPattern(item.req.name, item.req.args)
      rule = this.addRule({
        pattern,
        scope,
        ...(scope === 'session' && (item.agentId || item.channelId)
          ? { sessionKey: item.agentId || item.channelId }
          : {}),
      })
    }
    this.pending.delete(id)
    if (item.timer) clearTimeout(item.timer)
    item.resolve(allow)
    this.emitDecide({
      id,
      allow,
      channelId: item.channelId,
      runId: item.runId,
      agentId: item.agentId,
      workspaceId: item.workspaceId,
      accountId: item.accountId,
      ...(scope !== 'once' && allow ? { scope } : {}),
      ...(rule ? { pattern: rule.pattern } : {}),
    })
    this.emitResolved(id, item, allow, 'decided')
    if (rule) this.flushPendingMatching(rule)
    return { ok: true, ...(rule ? { rule } : {}) }
  }

  private emitDecide(payload: DecidePayload) {
    for (const fn of this.decideListeners) {
      try {
        fn(payload)
      } catch {
        /* ignore */
      }
    }
  }

  private emitResolved(
    id: string,
    item: PendingItem,
    allow: boolean,
    reason: ApprovalResolvedPayload['reason'],
  ) {
    const count = item.agentId
      ? this.countForScope(item.accountId, item.workspaceId, item.agentId)
      : undefined
    const payload: ApprovalResolvedPayload = {
      id,
      allow,
      reason,
      ...(item.accountId ? { accountId: item.accountId } : {}),
      ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
      ...(item.channelId ? { channelId: item.channelId } : {}),
      ...(item.runId ? { runId: item.runId } : {}),
      ...(item.agentId ? { agentId: item.agentId } : {}),
      ...(typeof count === 'number' ? { count } : {}),
    }
    for (const fn of this.resolvedListeners) {
      try {
        fn(payload)
      } catch {
        /* ignore */
      }
    }
  }

  /** 新规则落地后，自动放行当前租户内同样命中的其它挂起审批（并发工具调用不必逐个点）。 */
  private flushPendingMatching(rule: ApprovalRule) {
    for (const [id, item] of [...this.pending]) {
      if (!this.matchesCurrentTenant(item)) continue
      // 委派调用的审批绑定给 Owner，规则不能替代逐次确认。
      if (item.delegated) continue
      const sessionKey = item.agentId || item.channelId
      if (!ruleAppliesToSession(rule, sessionKey)) continue
      if (!matchRulePattern(rule.pattern, item.req.name, item.req.args)) continue
      this.pending.delete(id)
      if (item.timer) clearTimeout(item.timer)
      item.resolve(true)
      this.emitDecide({
        id,
        allow: true,
        channelId: item.channelId,
        runId: item.runId,
        agentId: item.agentId,
        workspaceId: item.workspaceId,
        accountId: item.accountId,
        scope: rule.scope,
        pattern: rule.pattern,
      })
      this.emitResolved(id, item, true, 'rule')
    }
  }

  /** 当前账号的允许规则（session 规则全部列出，带 sessionKey）。 */
  listRules(): ApprovalRule[] {
    return [...(this.rules.get() ?? [])].map((rule) => ({ ...rule }))
  }

  addRule(input: { pattern: string; scope?: 'session' | 'always'; sessionKey?: string }): ApprovalRule {
    const pattern = normalizePattern(input.pattern)
    if (!pattern) throw new Error('approval rule needs a non-empty pattern')
    if (pattern.length > MAX_PATTERN_CHARS) throw new Error(`approval rule pattern too long (max ${MAX_PATTERN_CHARS})`)
    const scope = input.scope === 'session' ? 'session' : 'always'
    const sessionKey = scope === 'session' ? String(input.sessionKey ?? '').trim() || undefined : undefined
    const current = this.rules.get() ?? []
    const existing = current.find(
      (rule) => rule.pattern === pattern && rule.scope === scope && rule.sessionKey === sessionKey,
    )
    if (existing) return { ...existing }
    const rule: ApprovalRule = {
      id: `rule-${crypto.randomUUID()}`,
      pattern,
      scope,
      ...(sessionKey ? { sessionKey } : {}),
      createdAt: Date.now(),
    }
    const next = [...current, rule]
    this.rules.set(next.length > MAX_RULES_PER_ACCOUNT ? next.slice(-MAX_RULES_PER_ACCOUNT) : next)
    return { ...rule }
  }

  /** 按 id 或 pattern 删除；均不传则清空当前账号全部规则。返回删除条数。 */
  removeRules(filter: { id?: string; pattern?: string; sessionKey?: string } = {}): number {
    const current = this.rules.get() ?? []
    const id = String(filter.id ?? '').trim()
    const pattern = normalizePattern(filter.pattern)
    const sessionKey = String(filter.sessionKey ?? '').trim()
    const keep = current.filter((rule) => {
      if (id) return rule.id !== id
      if (pattern) return rule.pattern !== pattern
      if (sessionKey) return rule.sessionKey !== sessionKey
      return false
    })
    const removed = current.length - keep.length
    if (removed > 0) this.rules.set(keep)
    return removed
  }

  /** 会话结束时清理该会话的 session 规则。 */
  clearSessionRules(sessionKey: string): number {
    const key = String(sessionKey ?? '').trim()
    if (!key) return 0
    const current = this.rules.get() ?? []
    const keep = current.filter((rule) => !(rule.scope === 'session' && rule.sessionKey === key))
    if (keep.length !== current.length) this.rules.set(keep)
    return current.length - keep.length
  }

  /** 当前账号下是否有允许规则命中本次调用。 */
  matchRule(name: string, args: Record<string, unknown> = {}, sessionKey?: string): ApprovalRule | undefined {
    const rules = this.rules.get()
    if (!rules?.length) return undefined
    return rules.find(
      (rule) => ruleAppliesToSession(rule, sessionKey) && matchRulePattern(rule.pattern, name, args),
    )
  }
}

type ActorContext = ReturnType<typeof currentActorContext>

function isDelegatedGroupCall(actor: ActorContext): boolean {
  return Boolean(
    actor?.type === 'agent' && actor.roomContext && actor.invokerId && actor.invokerId !== actor.delegatedBy,
  )
}

function sessionKeyOf(actor: ActorContext): string | undefined {
  if (actor?.type === 'agent' && actor.actorId) return actor.actorId
  return actor?.roomContext?.channelId || undefined
}

function ruleAppliesToSession(rule: ApprovalRule, sessionKey: string | undefined): boolean {
  if (rule.scope === 'always') return true
  if (!rule.sessionKey) return true
  return rule.sessionKey === sessionKey
}

function safeAnnotations(ctx: Context, req: ToolRequest): ToolAnnotations {
  try {
    const tools = ctx.tools as unknown as {
      getAnnotations?: (name: string, args?: Record<string, unknown>) => ToolAnnotations
    }
    return tools.getAnnotations?.(req.name, req.args) ?? {}
  } catch {
    return { readOnly: false }
  }
}

function normalizeActionPath(raw: unknown): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  const prefixed = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const collapsed = prefixed.replace(/\/+/g, '/')
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed
}

export function isChannelSendAction(req: ToolRequest): boolean {
  if (req.name !== 'db_action') return false
  const normalizedPath = normalizeActionPath(req.args?.path)
  const action = String(req.args?.action ?? '').trim()
  return (normalizedPath === '/channels' || normalizedPath.startsWith('/channels/')) && action === 'send'
}

/** 工作区文件/页面编辑工具：accept-edits 下自动放行。 */
export const EDIT_TOOL_NAMES = ['fs_write', 'str_replace_editor', 'db_update', 'db_create', 'db_content'] as const

/** 未标注时的敏感兜底名单（shell、删除、进程、子代理、MCP 安装）。 */
export const SENSITIVE_TOOL_NAMES = [
  'fs_write',
  'str_replace_editor',
  'bash',
  'job_start',
  'lsp_start',
  'subagent_spawn',
  'mcp_add_stdio',
  'db_delete',
] as const

function sensitive(name: string) {
  return (SENSITIVE_TOOL_NAMES as readonly string[]).includes(name)
}

function isExternalMcp(name: string) {
  return name.startsWith('mcp_')
}

/**
 * 审批判定（纯函数，便于测试）：
 * - 群聊跨人委派：敏感 / MCP / 频道发送 / 破坏性 → 必审（保持既有安全不变量，任何模式都生效）。
 * - auto：放行。
 * - 频道发送：accept-edits 与 hold 都需审批。
 * - 显式只读（annotations.readOnly === true 且非破坏性）：放行。
 * - accept-edits：编辑类工具放行；shell / 删除 / MCP / 子代理 / 破坏性 / 显式写入的其它工具需审批。
 * - hold：敏感兜底名单、MCP、破坏性、显式非只读 → 需审批；完全未标注的普通工具保持放行（向后兼容）。
 */
export function needsApproval(
  req: ToolRequest,
  mode: ApprovalMode,
  delegatedGroupCall = false,
  annotations: ToolAnnotations = {},
): boolean {
  const { name } = req
  if (delegatedGroupCall) {
    return sensitive(name) || isExternalMcp(name) || isChannelSendAction(req) || annotations.destructive === true
  }
  if (mode === 'auto') return false
  if (isChannelSendAction(req)) return true
  if (annotations.readOnly === true && annotations.destructive !== true) return false
  // 编辑工具（fs_write 标注为 destructive=覆盖写）在 accept-edits 下按「工作区编辑」整体放行。
  if (mode === 'accept-edits' && (EDIT_TOOL_NAMES as readonly string[]).includes(name)) return false
  if (sensitive(name) || isExternalMcp(name)) return true
  if (annotations.destructive === true) return true
  return annotations.readOnly === false
}

const ACP_AUTO_KINDS_ACCEPT_EDITS = new Set(['read', 'search', 'think', 'edit'])

function externalAutoAllowedInAcceptEdits(args: Record<string, unknown>): boolean {
  const kind = String(args?.kind ?? '').trim().toLowerCase()
  return ACP_AUTO_KINDS_ACCEPT_EDITS.has(kind)
}

// ----------------------------- 规则匹配 -----------------------------

const SHELL_TOOL_NAMES = new Set(['bash', 'job_start'])
/** shell 参数规则不匹配带控制符的命令，防止 `git status; rm -rf /` 借前缀规则绕过。 */
const SHELL_CONTROL_RE = /[;&|`\n\r<>]|\$\(/

function normalizePattern(raw: unknown): string {
  return String(raw ?? '').trim()
}

function escapeGlob(text: string): string {
  return text.replace(/[\\*?]/g, (ch) => `\\${ch}`)
}

function globToRegExp(glob: string): RegExp {
  let out = ''
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!
    if (ch === '\\' && i + 1 < glob.length) {
      out += glob[i + 1]!.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
      i += 1
    } else if (ch === '*') {
      out += '[\\s\\S]*'
    } else if (ch === '?') {
      out += '[\\s\\S]'
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    }
  }
  return new RegExp(`^${out}$`)
}

/** 规则参数部分匹配的主参数：command → path → url → query → 其余 JSON。 */
export function primaryArgOf(name: string, args: Record<string, unknown> = {}): string {
  for (const key of ['command', 'path', 'url', 'query']) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  if (name.startsWith('acp:') && typeof args?.input === 'string') return args.input.trim()
  try {
    return JSON.stringify(args ?? {})
  } catch {
    return ''
  }
}

/** 解析 `tool` / `tool:argGlob`；ACP 工具名自带 `acp:` 前缀，其规则写作 `acp:<tool>` 或 `acp:<tool>:<argGlob>`。 */
function splitPattern(pattern: string): { tool: string; arg?: string } {
  const startsAcp = pattern.startsWith('acp:')
  const searchFrom = startsAcp ? 4 : 0
  const idx = pattern.indexOf(':', searchFrom)
  if (idx < 0) return { tool: pattern }
  return { tool: pattern.slice(0, idx), arg: pattern.slice(idx + 1) }
}

export function matchRulePattern(pattern: string, name: string, args: Record<string, unknown> = {}): boolean {
  const normalized = normalizePattern(pattern)
  if (!normalized) return false
  const { tool, arg } = splitPattern(normalized)
  if (!tool || !globToRegExp(tool).test(name)) return false
  if (arg === undefined) return true
  const primary = primaryArgOf(name, args)
  if (SHELL_TOOL_NAMES.has(name) && SHELL_CONTROL_RE.test(primary)) return false
  return globToRegExp(arg.trim()).test(primary)
}

/** 默认「记住」规则：shell 精确到当前命令；其余工具按工具名。 */
export function suggestPattern(name: string, args: Record<string, unknown> = {}): string {
  if (SHELL_TOOL_NAMES.has(name)) {
    const command = typeof args?.command === 'string' ? args.command.trim() : ''
    if (command && !SHELL_CONTROL_RE.test(command)) return `${name}:${escapeGlob(command)}`
  }
  return name
}

export const name = 'approvals'
export const inject = ['tools']

async function readJsonObject(route: {
  json: () => Promise<unknown>
  send: (status: number, body: unknown) => void
}): Promise<Record<string, unknown> | null> {
  let raw: unknown
  try {
    raw = await route.json()
  } catch {
    route.send(400, { error: 'invalid JSON body' })
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    route.send(400, { error: 'expected JSON object' })
    return null
  }
  return raw as Record<string, unknown>
}

export function apply(ctx: Context) {
  const approvals = new ApprovalsService(ctx)
  ctx.inject(['http'], (inner) => {
    approvals.setNotify((payload) => {
      inner.http.broadcast('approval', payload, payload.workspaceId, payload.accountId)
      if (payload.agentId) {
        const count = approvals.pendingCountForAgent(payload.agentId, {
          accountId: payload.accountId ?? '',
          workspaceId: payload.workspaceId ?? '',
        })
        inner.http.broadcast(
          'agent/approvals',
          {
            agentId: payload.agentId,
            count: count > 0 ? count : 1,
            ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
            ...(payload.accountId ? { accountId: payload.accountId } : {}),
          },
          payload.workspaceId,
          payload.accountId,
        )
      }
    })
    const offResolved = approvals.onResolved((payload) => {
      inner.http.broadcast('approval/resolved', payload, payload.workspaceId, payload.accountId)
      if (payload.agentId) {
        inner.http.broadcast(
          'agent/approvals',
          {
            agentId: payload.agentId,
            count: typeof payload.count === 'number' ? payload.count : 0,
            ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
            ...(payload.accountId ? { accountId: payload.accountId } : {}),
          },
          payload.workspaceId,
          payload.accountId,
        )
      }
    })
    inner.effect(() => offResolved, 'approvals.ws-resolved')
    inner.http.route('GET', '/api/approvals', (route) => {
      route.send(200, { mode: approvals.mode, pending: approvals.list(), rules: approvals.listRules() })
    })
    inner.http.route('POST', '/api/approvals/mode', async (route) => {
      const payload = await readJsonObject(route)
      if (!payload) return
      if (isApprovalMode(payload.mode)) approvals.mode = payload.mode
      route.send(200, { mode: approvals.mode })
    })
    inner.http.route('GET', '/api/approvals/rules', (route) => {
      route.send(200, { rules: approvals.listRules() })
    })
    inner.http.route('POST', '/api/approvals/rules', async (route) => {
      const payload = await readJsonObject(route)
      if (!payload) return
      try {
        const rule = approvals.addRule({
          pattern: String(payload.pattern ?? ''),
          scope: payload.scope === 'session' ? 'session' : 'always',
          ...(typeof payload.sessionKey === 'string' ? { sessionKey: payload.sessionKey } : {}),
        })
        route.send(200, { rule, rules: approvals.listRules() })
      } catch (error) {
        route.send(400, { error: String(error) })
      }
    })
    inner.http.route('DELETE', '/api/approvals/rules', async (route) => {
      let payload: Record<string, unknown> = {}
      try {
        const raw = await route.json()
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) payload = raw as Record<string, unknown>
      } catch {
        /* 空 body = 清空全部 */
      }
      const removed = approvals.removeRules({
        ...(typeof payload.id === 'string' ? { id: payload.id } : {}),
        ...(typeof payload.pattern === 'string' ? { pattern: payload.pattern } : {}),
        ...(typeof payload.sessionKey === 'string' ? { sessionKey: payload.sessionKey } : {}),
      })
      route.send(200, { removed, rules: approvals.listRules() })
    })
    inner.http.route('POST', '/api/approvals/:id', async (route) => {
      const payload = await readJsonObject(route)
      if (!payload) return
      const scope =
        payload.scope === 'session' || payload.scope === 'always' || payload.scope === 'once'
          ? payload.scope
          : undefined
      try {
        route.send(
          200,
          approvals.decide(route.params.id, Boolean(payload.allow), {
            ...(scope ? { scope } : {}),
            ...(typeof payload.pattern === 'string' ? { pattern: payload.pattern } : {}),
          }),
        )
      } catch (error) {
        route.send(400, { error: String(error) })
      }
    })
  })
}
