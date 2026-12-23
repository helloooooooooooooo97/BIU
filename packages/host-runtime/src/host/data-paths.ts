import { AsyncLocalStorage } from 'node:async_hooks'

export {
  DEFAULT_SUPER_ADMIN_EMAIL,
  DEFAULT_SUPER_ADMIN_PASSWORD,
  isSuperAdminEmail,
  loadBiuEnv,
  superAdminEmail,
  superAdminPassword,
} from './env.ts'

export const DATA_DIR_NAME = '.biu'
export const LEGACY_DATA_DIR_NAME = '.cordis'
export const LEGACY_PAGE_ROOT = '.page'
export const PAGE_ROOT = `${DATA_DIR_NAME}/page`
export const PAGE_DB = `${DATA_DIR_NAME}/biu.sqlite`

/** Runtime mode is read lazily so tests and embedded hosts can set it before boot. */
export const isOnlineRuntime = () => process.env.BIU_ONLINE === '1'

/** Leftover page-only folder; new files go under `.biu/assets`. */
export const PAGE_ASSETS = `${DATA_DIR_NAME}/page/assets`
export const ASSETS_ROOT = `${DATA_DIR_NAME}/assets`

export type WorkspaceScope = { id: string; root: string }

const workspaceScope = new AsyncLocalStorage<WorkspaceScope>()

export function currentWorkspace() {
  return workspaceScope.getStore()
}

/** 当前请求或任务里的工区。调用方不用把 workspaceId 逐层传下去。 */
export function runWithWorkspace<T>(scope: WorkspaceScope, fn: () => T): T {
  return workspaceScope.run(scope, fn)
}

const accountScope = new AsyncLocalStorage<string>()
const requestWorkspaceScope = new AsyncLocalStorage<string>()
const pluginScope = new AsyncLocalStorage<string>()

export type McpTenant = {
  credentialId: string
  accountId: string
  workspaceId: string
  role: string
  allowedTools: string[]
}

export type ActorRoomContext = {
  channelId: string
  /** 群内默认禁止访问任何人的私人记录（personal），防止主人或他人通过群聊泄露私密数据。 */
  denyPersonal: boolean
  /** 群内是否存在外部协作者/访客成员。 */
  hasExternalMember?: boolean
  /** 群内所有人类成员的 accountId 列表；用于做群可见交集下界（RoomFloor）。 */
  audienceAccountIds?: string[]
}

export type DelegatedActorContext = {
  type: 'agent' | 'mcp'
  actorId: string
  delegatedBy: string
  invokerId?: string
  maxRole?: 'viewer' | 'commenter' | 'editor' | 'manager' | 'owner'
  allowedCollections?: string[] | null
  roomContext?: ActorRoomContext
  runId?: string
}

const mcpTenantScope = new AsyncLocalStorage<McpTenant>()
const actorContextScope = new AsyncLocalStorage<DelegatedActorContext>()
const agentIdScope = new AsyncLocalStorage<string>()

export type PromptLocale = 'zh-CN' | 'en-US'

const promptLocaleScope = new AsyncLocalStorage<PromptLocale>()

/**
 * Normalize a locale tag into a supported prompt locale (`'zh-CN' | 'en-US'`),
 * returning `null` when empty, `'system'`, or unrecognized.
 */
export function normalizePromptLocale(raw?: string | null): PromptLocale | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/_/g, '-').toLowerCase()
  if (!cleaned || cleaned === 'system' || cleaned === '*') return null
  if (cleaned === 'zh' || cleaned.startsWith('zh-')) return 'zh-CN'
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en-US'
  return null
}

/** Run `fn` with a scoped prompt locale (e.g. inherited from an HTTP request or agent turn). */
export function runWithPromptLocale<T>(locale: string | null | undefined, fn: () => T): T {
  const normalized = normalizePromptLocale(locale)
  if (!normalized) return fn()
  return promptLocaleScope.run(normalized, fn)
}

/** Read the active scoped prompt locale, if any. */
export function currentPromptLocale(): PromptLocale | undefined {
  return promptLocaleScope.getStore()
}

export type AutomationCauseContext = {
  /** 触发本次级联执行链的根事件 ID。 */
  rootEventId: string
  /** 当前递归深度（人类/外部首次触发为 0，自动化产生的写入递增为 1，以此类推）。 */
  depth: number
  /** 已触发过的自动化规则 ID 链路，用于拦截自触发与 A→B→A 环路。 */
  chainRuleIds: readonly string[]
}

export type AgentCallChain = {
  /** 代理互发调用链（有序去重前的完整路径，用于检测 A→B→A 死循环与限制最大跳数）。 */
  chain: readonly string[]
  /** 若当前代理回合由文件系统自动化触发，透传因果链以阻止跨 Agent 死循环。 */
  automationCause?: AutomationCauseContext
}

export type AgentTokenContext = {
  /** 签发此临时 token 的代理 ID（服务端绑定，不可被子进程伪造）。 */
  callerAgentId: string
  /** 当前代理所处的派生深度（真人创建为 0，A 派生 B 为 1，以此类推）。 */
  spawnDepth: number
  /** 当前代理的调用链（包含自身 callerAgentId，用于跨进程防环路与防自发）。 */
  callChain: readonly string[]
  /** 若代理回合由自动化触发，透传因果链以拦截跨进程 MCP 回写环路。 */
  automationCause?: AutomationCauseContext
  /** 当前代理生效模板的 baseMode（用于 ACP 回连 BIU API 时的写操作硬拦截，如 'plan' 只读）。 */
  templateBaseMode?: 'standard' | 'minimal' | 'file' | 'plan'
  /** 过期时间戳（ms）。 */
  expiresAt?: number
}

const agentCallChainScope = new AsyncLocalStorage<AgentCallChain>()
const automationCauseScope = new AsyncLocalStorage<AutomationCauseContext>()
const agentTokenContextScope = new AsyncLocalStorage<AgentTokenContext>()
const agentTokenRegistry = new Map<string, AgentTokenContext>()

export function bindAgentTokenContext(token: string, ctx: AgentTokenContext): void {
  const key = String(token ?? '').trim()
  if (!key) return
  agentTokenRegistry.set(key, {
    callerAgentId: ctx.callerAgentId,
    spawnDepth: Math.max(0, Math.floor(ctx.spawnDepth)),
    callChain: [...ctx.callChain],
    ...(ctx.automationCause ? { automationCause: ctx.automationCause } : {}),
    ...(ctx.templateBaseMode ? { templateBaseMode: ctx.templateBaseMode } : {}),
    ...(typeof ctx.expiresAt === 'number' && Number.isFinite(ctx.expiresAt) ? { expiresAt: ctx.expiresAt } : {}),
  })
}

export function resolveAgentTokenContext(token: string | null | undefined): AgentTokenContext | null {
  const key = String(token ?? '').trim()
  if (!key) return null
  const entry = agentTokenRegistry.get(key)
  if (!entry) return null
  if (typeof entry.expiresAt === 'number' && entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
    agentTokenRegistry.delete(key)
    return null
  }
  return entry
}

export function unbindAgentTokenContext(token: string | null | undefined): void {
  const key = String(token ?? '').trim()
  if (!key) return
  agentTokenRegistry.delete(key)
}

export function unbindAgentTokenContextsByAgent(agentId: string | null | undefined): void {
  const id = String(agentId ?? '').trim()
  if (!id) return
  for (const [token, entry] of agentTokenRegistry.entries()) {
    if (entry.callerAgentId === id) {
      agentTokenRegistry.delete(token)
    }
  }
}

export function currentAgentTokenContext(): AgentTokenContext | null {
  return agentTokenContextScope.getStore() ?? null
}

export function runWithAgentTokenContext<T>(ctx: AgentTokenContext | null | undefined, fn: () => T): T {
  if (!ctx) return fn()
  return agentTokenContextScope.run(ctx, fn)
}

export function currentAgentCallChain(): AgentCallChain | null {
  return agentCallChainScope.getStore() ?? null
}

export function runWithAgentCallChain<T>(chain: AgentCallChain | null | undefined, fn: () => T): T {
  if (!chain) return fn()
  return agentCallChainScope.run(chain, fn)
}

export function currentAutomationCause(): AutomationCauseContext | null {
  return (
    automationCauseScope.getStore() ??
    agentCallChainScope.getStore()?.automationCause ??
    agentTokenContextScope.getStore()?.automationCause ??
    null
  )
}

export function runWithAutomationCause<T>(cause: AutomationCauseContext | null | undefined, fn: () => T): T {
  if (!cause) return fn()
  return automationCauseScope.run(cause, fn)
}

export function currentAgentId(): string | undefined {
  return agentIdScope.getStore()
}

export function runWithAgent<T>(agentId: string, fn: () => T): T {
  return agentIdScope.run(agentId, fn)
}

export function currentMcpTenant() {
  return mcpTenantScope.getStore() ?? null
}

export function runWithMcpTenant<T>(tenant: McpTenant, fn: () => T): T {
  return mcpTenantScope.run(tenant, fn)
}

export function currentActorContext(): DelegatedActorContext | null {
  return actorContextScope.getStore() ?? null
}

export function runWithActorContext<T>(actor: DelegatedActorContext | null | undefined, fn: () => T): T {
  if (!actor) return fn()
  return actorContextScope.run(actor, fn)
}

export function currentAccountId() {
  return accountScope.getStore() || ''
}

/** 这次请求绑定的空间。没有请求头时用当前账号的活动空间。 */
export function currentRequestWorkspaceId() {
  return requestWorkspaceScope.getStore() || ''
}

export interface TenantScope {
  accountId: string
  workspaceId: string
  key: string
}

/** 统一当前请求/任务的租户隔离键，供各 host 有状态服务复用。 */
export function currentTenantScope(): TenantScope {
  const accountId = currentAccountId().trim()
  const workspaceId = currentRequestWorkspaceId().trim()
  return { accountId, workspaceId, key: `${accountId}\0${workspaceId}` }
}

/** Store 插件 apply/执行期间的包 ID，供 HTTP、WS 和工具注册边界捕获。 */
export function currentPluginId() {
  return pluginScope.getStore() || ''
}

export function runWithPlugin<T>(pluginId: string, fn: () => T): T {
  if (!pluginId) return fn()
  return pluginScope.run(pluginId, fn)
}

/** 这次 HTTP 请求是哪个登录账号。没有 token 时是空字符串。 */
export function runWithAccount<T>(accountId: string, fn: () => T): T {
  if (!accountId) return fn()
  return accountScope.run(accountId, fn)
}

export function runWithRequestWorkspace<T>(workspaceId: string, fn: () => T): T {
  if (!workspaceId) return fn()
  return requestWorkspaceScope.run(workspaceId, fn)
}

/** Packaged Electron sets BIU_HOME to userData so replacing the .app does not wipe notes. */
export function dataHome(): string {
  return currentWorkspace()?.root || process.env.BIU_HOME || process.cwd()
}
