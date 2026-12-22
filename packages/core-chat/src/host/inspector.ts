import type { Context } from 'cordis'
import {
  FILE_TOOL_NAMES,
  MINIMAL_TOOL_NAMES,
  PLAN_MODE_CONTROL_TOOL_NAMES,
  PLAN_MODE_READ_TOOL_NAMES,
  normalizeAgentMode,
  type AgentToolMode,
} from '@biu/host-tools'
import type { SessionAcpConfig, SessionRecord } from '@biu/types/session'
import { readAgentStateSnapshot } from './chat-runtime.ts'

const PLAN_MODE_CONTROL_PREFIXES = ['context_compact_'] as const

function isStaticPlanModeTool(name: string): boolean {
  return (
    (PLAN_MODE_READ_TOOL_NAMES as readonly string[]).includes(name) ||
    (PLAN_MODE_CONTROL_TOOL_NAMES as readonly string[]).includes(name) ||
    PLAN_MODE_CONTROL_PREFIXES.some((prefix) => name.startsWith(prefix))
  )
}

export type ToolSourceId = 'minimal' | 'db' | 'plugin' | 'store'

export interface InspectorToolRow {
  name: string
  description: string
  source: ToolSourceId
  active: boolean
  configurable: boolean
}

export interface InspectorSourceInfo {
  id: ToolSourceId
  label: string
  description: string
}

const SOURCE_INFO: InspectorSourceInfo[] = [
  {
    id: 'minimal',
    label: '极简模式',
    description: 'agentMode=minimal 时的底座工具（bash、str_replace_editor）。',
  },
  {
    id: 'db',
    label: '数据库',
    description: 'agentMode=file 时仅开放这些 db_* 工具（BIU 文件系统）。',
  },
  {
    id: 'plugin',
    label: '插件注册',
    description: '内置 seams 工具；标准模式全开，极简需勾选常驻或 slash 临时放开。',
  },
  {
    id: 'store',
    label: '商店插件',
    description: '已安装商店插件注册的工具，标准模式可调用。',
  },
]

export function toolSourceOf(name: string, origin?: 'core' | 'store'): ToolSourceId {
  if ((MINIMAL_TOOL_NAMES as readonly string[]).includes(name)) return 'minimal'
  if ((FILE_TOOL_NAMES as readonly string[]).includes(name)) return 'db'
  if (origin === 'store') return 'store'
  return 'plugin'
}

export function isToolActiveForSession(opts: {
  name: string
  mode: AgentToolMode
  pinnedExtras: readonly string[]
  allowTools?: readonly string[]
  origin?: 'core' | 'store'
  planModeAllowed?: boolean
}): boolean {
  if (opts.mode === 'plan') {
    const allowedInPlan =
      typeof opts.planModeAllowed === 'boolean' ? opts.planModeAllowed : isStaticPlanModeTool(opts.name)
    if (!allowedInPlan) return false
    if (opts.allowTools && opts.allowTools.length > 0) {
      return opts.allowTools.includes(opts.name) || opts.pinnedExtras.includes(opts.name)
    }
    return true
  }
  if (opts.allowTools && opts.allowTools.length > 0) {
    const isStore = opts.origin === 'store' || toolSourceOf(opts.name, opts.origin) === 'store'
    if (opts.mode === 'file') {
      if (isStore) return false
      if (!(FILE_TOOL_NAMES as readonly string[]).includes(opts.name)) return false
    }
    if (opts.allowTools.includes(opts.name)) return true
    if (opts.pinnedExtras.includes(opts.name)) {
      if (opts.mode === 'minimal' && isStore) return false
      return true
    }
    return false
  }
  if (opts.mode === 'standard') return true
  if (opts.origin === 'store' || toolSourceOf(opts.name, opts.origin) === 'store') return false
  if (opts.mode === 'file') return (FILE_TOOL_NAMES as readonly string[]).includes(opts.name)
  if ((MINIMAL_TOOL_NAMES as readonly string[]).includes(opts.name)) return true
  return opts.pinnedExtras.includes(opts.name)
}

export function buildInspectorTools(
  catalog: Array<{ name: string; description: string; origin?: 'core' | 'store' }>,
  opts: {
    mode: AgentToolMode
    pinnedExtras: readonly string[]
    allowTools?: readonly string[]
    isPlanModeAllowed?: (name: string) => boolean
  },
): InspectorToolRow[] {
  return catalog
    .map((item) => {
      const source = toolSourceOf(item.name, item.origin)
      const planModeAllowed =
        opts.mode === 'plan' && typeof opts.isPlanModeAllowed === 'function'
          ? opts.isPlanModeAllowed(item.name)
          : undefined
      return {
        name: item.name,
        description: item.description,
        source,
        active: isToolActiveForSession({
          name: item.name,
          mode: opts.mode,
          pinnedExtras: opts.pinnedExtras,
          allowTools: opts.allowTools,
          origin: item.origin,
          planModeAllowed,
        }),
        configurable: opts.mode === 'minimal' && source === 'plugin',
      }
    })
    .sort((a, b) => {
      const order = { minimal: 0, db: 1, plugin: 2, store: 3 } as const
      const diff = order[a.source] - order[b.source]
      return diff !== 0 ? diff : a.name.localeCompare(b.name)
    })
}

export function registerChatInspectorRoutes(
  ctx: Context,
  visibleSession: (id: string) => Promise<SessionRecord | null>,
) {
  ctx.http.route('GET', '/api/agents/:id/inspector', async (route) => {
    const id = route.params.id
    const record = await visibleSession(id)
    if (!record) return route.send(404, { error: 'unknown session' })
    await ctx.chat.activateAccount()
    const resolved =
      typeof ctx.chat.resolveEffectiveAsync === 'function'
        ? await ctx.chat.resolveEffectiveAsync(id)
        : ctx.chat.resolveEffective(id)
    const mode: AgentToolMode = normalizeAgentMode(resolved.effective.agentMode)
    const pinnedExtras = Array.isArray(resolved.effective.extraTools) ? resolved.effective.extraTools : []
    const toolsWhitelist = Array.isArray((resolved.effective as { tools?: unknown }).tools)
      ? ((resolved.effective as { tools?: string[] }).tools ?? [])
      : []
    const skills = Array.isArray((resolved.effective as { skills?: unknown }).skills)
      ? ((resolved.effective as { skills?: string[] }).skills ?? [])
      : []
    const templateId =
      typeof (resolved.effective as { templateId?: unknown }).templateId === 'string'
        ? ((resolved.effective as { templateId?: string }).templateId ?? mode)
        : mode
    const templateMissing = Boolean(
      (resolved.effective as { templateMissing?: unknown }).templateMissing,
    )
    const tools = buildInspectorTools(ctx.tools.catalog(), {
      mode,
      pinnedExtras,
      allowTools: toolsWhitelist,
      isPlanModeAllowed:
        typeof ctx.tools.isPlanModeAllowed === 'function'
          ? (name) => ctx.tools.isPlanModeAllowed(name)
          : undefined,
    })
    const title =
      'title' in resolved.effective && typeof resolved.effective.title === 'string'
        ? resolved.effective.title
        : record.config?.title ?? null
    const acpRuntime =
      typeof ctx.get === 'function'
        ? (ctx.get('acpRuntime' as never) as {
            getModels?: (agentId: string, fallbackAcp?: SessionAcpConfig) => unknown
          } | undefined)
        : undefined
    const loop =
      typeof ctx.get === 'function'
        ? (ctx.get('agentLoop' as never) as {
            getAcpModels?: (agentId: string, fallbackAcp?: SessionAcpConfig) => unknown
          } | undefined)
        : undefined
    const acpModels = acpRuntime?.getModels?.(id, record.config?.acp) ?? loop?.getAcpModels?.(id, record.config?.acp) ?? null
    const agentState = readAgentStateSnapshot(ctx, id, {
      config: record.config,
      events: record.events,
    })
    const body: Record<string, unknown> = {
      agentId: id,
      title,
      agentMode: mode,
      templateId,
      templateMissing,
      extraTools: pinnedExtras,
      skills,
      toolsWhitelist,
      agentState,
      defaults: resolved.defaults,
      config: resolved.config ?? null,
      effective: resolved.effective,
      ...(acpModels ? { acpModels } : {}),
      sources: SOURCE_INFO,
      tools,
      contextWindow: ctx.chat.contextWindowFor(id),
      contextWindowTokens: ctx.chat.contextWindowFor(id) === '1m' ? 1_000_000 : 200_000,
    }
    route.send(200, body)
  })
}
