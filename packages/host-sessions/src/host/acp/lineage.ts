import { getSessionsEnvConfig } from '@biu/host-runtime'
import type { AgentTokenContext } from '@biu/host-runtime/data-paths'
import type { SessionConfig } from '@biu/types/session'

export const DEFAULT_AGENT_MAX_SPAWN_DEPTH = 3
export const DEFAULT_AGENT_MAX_ACTIVE_CHILDREN = 6
export const DEFAULT_ANCESTOR_CHAIN_MAX_HOPS = 8

export type TemplateBaseMode = 'standard' | 'minimal' | 'file' | 'plan'

export type AgentGuardErrorCode =
  | 'AGENT_SPAWN_DEPTH_EXCEEDED'
  | 'AGENT_CALL_CYCLE_DETECTED'
  | 'AGENT_SELF_SEND_DENIED'
  | 'AGENT_MAX_HOPS_EXCEEDED'
  | 'AGENT_MAX_CHILDREN_EXCEEDED'
  | 'AGENT_READONLY_PLAN_DENIED'

export class AgentGuardError extends Error {
  readonly status: number
  readonly code: AgentGuardErrorCode

  constructor(status: number, code: AgentGuardErrorCode, message: string) {
    super(message)
    this.name = 'AgentGuardError'
    this.status = status
    this.code = code
  }
}

export function agentMaxSpawnDepth(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BIU_AGENT_MAX_SPAWN_DEPTH?.trim()
  if (!raw) return DEFAULT_AGENT_MAX_SPAWN_DEPTH
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_AGENT_MAX_SPAWN_DEPTH
  return Math.floor(parsed)
}

export function agentMaxActiveChildren(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BIU_AGENT_MAX_ACTIVE_CHILDREN?.trim()
  if (!raw) return DEFAULT_AGENT_MAX_ACTIVE_CHILDREN
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_AGENT_MAX_ACTIVE_CHILDREN
  return Math.floor(parsed)
}

export function normalizeTemplateBaseMode(raw: unknown): TemplateBaseMode | undefined {
  if (raw === 'standard' || raw === 'minimal' || raw === 'file' || raw === 'plan') return raw
  return undefined
}

export async function reconstructAgentAncestorChain(
  agentId: string,
  lookupConfig: (id: string) => Promise<SessionConfig | null | undefined> | SessionConfig | null | undefined,
  maxHops = DEFAULT_ANCESTOR_CHAIN_MAX_HOPS,
): Promise<string[]> {
  const selfId = String(agentId ?? '').trim()
  if (!selfId) return []
  const visited = new Set<string>([selfId])
  const ancestors: string[] = []
  let currentId = selfId
  const cap = Math.max(0, Math.floor(maxHops))
  for (let hop = 0; hop < cap; hop += 1) {
    let config: SessionConfig | null | undefined
    try {
      config = await lookupConfig(currentId)
    } catch {
      break
    }
    const parentId = typeof config?.spawnedBy === 'string' ? config.spawnedBy.trim() : ''
    if (!parentId || visited.has(parentId)) break
    visited.add(parentId)
    ancestors.push(parentId)
    currentId = parentId
  }
  ancestors.reverse()
  ancestors.push(selfId)
  return ancestors
}

export function buildAgentTokenContextForSession(opts: {
  agentId: string
  sessionConfig?: SessionConfig | null
  parentCallChain?: readonly string[]
  templateBaseMode?: TemplateBaseMode
  ttlMs?: number
  now?: number
}): AgentTokenContext {
  const agentId = String(opts.agentId ?? '').trim()
  const rawDepth = opts.sessionConfig?.spawnDepth
  const spawnDepth =
    typeof rawDepth === 'number' && Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.floor(rawDepth) : 0

  const chain: string[] = []
  const pushUnique = (id: string | undefined) => {
    const trimmed = String(id ?? '').trim()
    if (trimmed && !chain.includes(trimmed)) chain.push(trimmed)
  }
  if (Array.isArray(opts.parentCallChain)) {
    for (const id of opts.parentCallChain) pushUnique(id)
  }
  if (opts.sessionConfig?.spawnedBy) {
    pushUnique(opts.sessionConfig.spawnedBy)
  }
  pushUnique(agentId)

  const templateBaseMode =
    normalizeTemplateBaseMode(opts.templateBaseMode) ?? normalizeTemplateBaseMode(opts.sessionConfig?.agentMode)
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now()
  const expiresAt =
    typeof opts.ttlMs === 'number' && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? now + opts.ttlMs : undefined

  return {
    callerAgentId: agentId,
    spawnDepth,
    callChain: chain,
    ...(templateBaseMode ? { templateBaseMode } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  }
}

export function assertCanSpawnChildAgent(opts: {
  callerTokenCtx?: AgentTokenContext | null
  callerAgentId?: string
  callerSpawnDepth?: number
  activeChildCount?: number
  maxDepth?: number
  maxActiveChildren?: number
}): { spawnedBy?: string; spawnDepth?: number } {
  const tokenCtx = opts.callerTokenCtx ?? null
  const callerId = (tokenCtx?.callerAgentId ?? opts.callerAgentId ?? '').trim()
  // Human callers (no bound agent token and no ALS agent id) are unrestricted.
  if (!tokenCtx && !callerId) {
    return {}
  }

  if (tokenCtx?.templateBaseMode === 'plan') {
    throw new AgentGuardError(
      403,
      'AGENT_READONLY_PLAN_DENIED',
      '只读 plan 模板代理禁止创建或派生子代理 [AGENT_READONLY_PLAN_DENIED]',
    )
  }

  const maxDepth =
    typeof opts.maxDepth === 'number' && Number.isFinite(opts.maxDepth) && opts.maxDepth >= 0
      ? Math.floor(opts.maxDepth)
      : agentMaxSpawnDepth()
  const rawDepth = tokenCtx?.spawnDepth ?? opts.callerSpawnDepth ?? 0
  const callerDepth = Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.floor(rawDepth) : 0
  if (callerDepth >= maxDepth) {
    throw new AgentGuardError(
      403,
      'AGENT_SPAWN_DEPTH_EXCEEDED',
      `代理派生深度已达上限（当前深度 ${callerDepth}，上限 ${maxDepth}）[AGENT_SPAWN_DEPTH_EXCEEDED]`,
    )
  }

  const maxChildren =
    typeof opts.maxActiveChildren === 'number' &&
    Number.isFinite(opts.maxActiveChildren) &&
    opts.maxActiveChildren >= 0
      ? Math.floor(opts.maxActiveChildren)
      : agentMaxActiveChildren()
  if (
    typeof opts.activeChildCount === 'number' &&
    Number.isFinite(opts.activeChildCount) &&
    opts.activeChildCount >= maxChildren
  ) {
    throw new AgentGuardError(
      403,
      'AGENT_MAX_CHILDREN_EXCEEDED',
      `活跃子代理数量已达上限（当前 ${opts.activeChildCount}，上限 ${maxChildren}）[AGENT_MAX_CHILDREN_EXCEEDED]`,
    )
  }

  return {
    ...(callerId ? { spawnedBy: callerId } : {}),
    spawnDepth: callerDepth + 1,
  }
}

export function assertCanSendToAgent(opts: {
  targetAgentId: string
  callerTokenCtx?: AgentTokenContext | null
  callerAgentId?: string
  callChain?: readonly string[]
  maxHops?: number
}): { nextChain: string[] } {
  const targetId = String(opts.targetAgentId ?? '').trim()
  const tokenCtx = opts.callerTokenCtx ?? null
  const callerId = (tokenCtx?.callerAgentId ?? opts.callerAgentId ?? '').trim()

  if (tokenCtx?.templateBaseMode === 'plan') {
    throw new AgentGuardError(
      403,
      'AGENT_READONLY_PLAN_DENIED',
      '只读 plan 模板代理禁止向其他代理发送执行指令 [AGENT_READONLY_PLAN_DENIED]',
    )
  }

  const baseChain: string[] = []
  const pushUnique = (id: string | undefined) => {
    const trimmed = String(id ?? '').trim()
    if (trimmed && !baseChain.includes(trimmed)) baseChain.push(trimmed)
  }
  if (tokenCtx?.callChain?.length) {
    for (const id of tokenCtx.callChain) pushUnique(id)
  }
  if (opts.callChain?.length) {
    for (const id of opts.callChain) pushUnique(id)
  }
  if (callerId && baseChain.length === 0) {
    baseChain.push(callerId)
  }

  // Human callers (no caller agent and no active call chain) are allowed.
  if (!callerId && baseChain.length === 0) {
    return { nextChain: targetId ? [targetId] : [] }
  }

  if (callerId && callerId === targetId) {
    throw new AgentGuardError(400, 'AGENT_SELF_SEND_DENIED', 'cannot send message to self')
  }

  if (targetId && baseChain.includes(targetId)) {
    throw new AgentGuardError(
      400,
      'AGENT_CALL_CYCLE_DETECTED',
      `检测到代理互发死循环（调用链：${[...baseChain, targetId].join(' → ')}），已拒绝发送 [AGENT_CALL_CYCLE_DETECTED]`,
    )
  }

  const maxHops =
    typeof opts.maxHops === 'number' && Number.isFinite(opts.maxHops) && opts.maxHops >= 0
      ? Math.floor(opts.maxHops)
      : getSessionsEnvConfig().agentMaxHops
  if (baseChain.length > maxHops) {
    throw new AgentGuardError(
      400,
      'AGENT_MAX_HOPS_EXCEEDED',
      `代理互发链长度已达上限（最多 ${maxHops} 跳），已拒绝继续转发 [AGENT_MAX_HOPS_EXCEEDED]`,
    )
  }

  return { nextChain: [...baseChain, targetId] }
}

export const PLAN_MODE_READ_ONLY_DB_ACTIONS = new Set([
  'progress',
  'inspect',
  'read',
  'list',
  'stat',
  'search',
  'diff',
  'get',
  'query',
  'status',
  'retrieve',
  'preview',
])

const PLAN_MODE_READ_ONLY_TOOLS = new Set([
  'db_list',
  'db_read',
  'db_stat',
  'skill_list',
  'skill_read',
  'fs_list',
  'fs_read',
  'clock_now',
  'web_search',
  'web_fetch',
  'job_list',
  'subagent_list',
  'subagent_status',
  'workbench_get',
])

function isReadOnlyToolCall(toolName: string, args: unknown): boolean {
  const name = toolName.trim()
  if (!name) return false
  if (PLAN_MODE_READ_ONLY_TOOLS.has(name)) return true
  if (name === 'db_content') {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return true
    const rec = args as Record<string, unknown>
    return rec.value === undefined && rec.doc === undefined && rec.patch === undefined
  }
  if (name === 'db_action') {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return false
    const action = String((args as Record<string, unknown>).action ?? '').trim().toLowerCase()
    return PLAN_MODE_READ_ONLY_DB_ACTIONS.has(action)
  }
  return false
}

/**
 * Determine whether an HTTP API request from an agent bound to `templateBaseMode === 'plan'`
 * attempts a mutating operation and must be rejected with HTTP 403 `AGENT_READONLY_PLAN_DENIED`.
 */
export function isReadOnlyPlanTokenBlockedRequest(
  method: string,
  pathname: string,
  body?: unknown,
): boolean {
  const upperMethod = String(method ?? 'GET').trim().toUpperCase()
  if (upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'OPTIONS') {
    return false
  }
  const path = String(pathname ?? '').trim()
  if (!path.startsWith('/api/')) return false

  // Known read-only POST query endpoints
  if (upperMethod === 'POST' && (path === '/api/db/grouped-list' || path === '/api/db/view-bootstrap')) {
    return false
  }

  // /api/db/action: allow read-only inspection/progress actions; deny mutating actions (send, delete, cancel, duplicate, etc.)
  if (upperMethod === 'POST' && path === '/api/db/action') {
    const action =
      body && typeof body === 'object' && !Array.isArray(body)
        ? String((body as Record<string, unknown>).action ?? '').trim().toLowerCase()
        : ''
    return !PLAN_MODE_READ_ONLY_DB_ACTIONS.has(action)
  }

  // /api/db/tool: allow only read-only db tools
  if (upperMethod === 'POST' && path === '/api/db/tool') {
    const rec = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
    const name = typeof rec?.name === 'string' ? rec.name : ''
    return !isReadOnlyToolCall(name, rec?.args)
  }

  // /api/mcp: allow read-only JSON-RPC methods and read-only tools/call
  if (upperMethod === 'POST' && (path === '/api/mcp' || path.startsWith('/api/mcp/'))) {
    const rec = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
    const rpcMethod = typeof rec?.method === 'string' ? rec.method.trim() : ''
    if (rpcMethod !== 'tools/call') return false
    const params =
      rec?.params && typeof rec.params === 'object' && !Array.isArray(rec.params)
        ? (rec.params as Record<string, unknown>)
        : null
    const name = typeof params?.name === 'string' ? params.name : ''
    return !isReadOnlyToolCall(name, params?.arguments)
  }

  // Explicitly block mutating agent, db, chat, profile, and page routes
  if (
    path === '/api/agents' ||
    path.startsWith('/api/agents/') ||
    path === '/api/db/create' ||
    path === '/api/db/update' ||
    path === '/api/db/batch-update' ||
    path === '/api/db/delete' ||
    path === '/api/db/restore' ||
    path === '/api/db/duplicate' ||
    path === '/api/db/content' ||
    path.startsWith('/api/db/content/') ||
    path.startsWith('/api/db/file') ||
    path.startsWith('/api/db/pages/') ||
    path.startsWith('/api/db/banner-gallery') ||
    path === '/api/page/sandbox/patch' ||
    path.startsWith('/api/chat/') ||
    path === '/api/profile'
  ) {
    return true
  }

  // Conservative default: block any other PUT / PATCH / DELETE on /api/* for plan tokens
  if (upperMethod === 'PUT' || upperMethod === 'PATCH' || upperMethod === 'DELETE') {
    return true
  }

  return false
}
