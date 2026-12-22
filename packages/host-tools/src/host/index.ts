import { AsyncLocalStorage } from 'node:async_hooks'
import { Service, type Context } from 'cordis'
import { toolNameForApi, stripToolApiName } from './tool-name.ts'
import { currentAccountId, currentPluginId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getAccountPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { TenantStateMap } from '@biu/host-runtime/tenant-state'

export { toolNameForApi, stripToolApiName, TOOL_API_NAME } from './tool-name.ts'

export interface ToolAnnotations {
  /** 是否只读（不产生写入或状态变更副作用）。用于权限拦截与 MCP ToolAnnotations，独立于并发调度 executionMode。 */
  readOnly?: boolean
  /** 是否属于破坏性操作（如删除、覆盖）。 */
  destructive?: boolean
  /** 重复调用是否幂等。 */
  idempotent?: boolean
}

export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
  /**
   * parallel：允许与同一批次里的其它并行工具重叠执行。
   * exclusive / 缺省：作为屏障独占执行，保持既有工具的串行语义。
   */
  execution?: ToolExecutionMode | ((args: Record<string, unknown>) => ToolExecutionMode)
  /** 显式工具安全/语义标注（与 execution 并发调度解耦）。 */
  annotations?: ToolAnnotations | ((args: Record<string, unknown>) => ToolAnnotations)
  execute: (args: Record<string, unknown>, signal: AbortSignal) => unknown | Promise<unknown>
}

export type ToolExecutionMode = 'parallel' | 'exclusive'

export type ToolOrigin = 'core' | 'store'

export interface ToolCatalogItem {
  name: string
  description: string
  origin: ToolOrigin
}

export interface ToolRequest {
  name: string
  args: Record<string, unknown>
  deny?: string
}

export type ToolGuard = (req: ToolRequest, signal?: AbortSignal) => ToolRequest | Promise<ToolRequest>

/**
 * 极简=底座两工具；文件=文件系统 db_*；计划=只读调研（禁止一切写入，先出方案待用户批准）；标准=全部。
 * 旧创造配置并入标准。
 */
export const AGENT_TOOL_MODES = ['minimal', 'file', 'plan', 'standard'] as const
export type AgentToolMode = (typeof AGENT_TOOL_MODES)[number]

export function isAgentToolMode(value: unknown): value is AgentToolMode {
  return value === 'minimal' || value === 'file' || value === 'plan' || value === 'standard'
}

export function normalizeAgentMode(value: unknown, fallback: AgentToolMode = 'standard'): AgentToolMode {
  if (value === 'minimal' || value === 'file' || value === 'plan') return value
  if (value === 'standard' || value === 'create') return 'standard'
  return fallback
}

/**
 * Plan Mode 下始终可见/可调用的内置只读工具（即使工具本身未显式声明 annotations）。
 * `str_replace_editor` 只在 `command === 'view'` 时放行，见 {@link isPlanModeAllowed}。
 */
export const PLAN_MODE_READ_TOOL_NAMES = [
  'db_list',
  'db_read',
  'db_stat',
  'fs_read',
  'fs_list',
  'fs_search',
  'clock_now',
  'job_list',
  'lsp_hover',
  'web_search',
  'web_fetch',
  'workbench_get',
] as const

/** Plan Mode 下允许的会话控制类工具（只改会话元状态，不改工作区数据）。 */
export const PLAN_MODE_CONTROL_TOOL_NAMES = ['goal_complete', 'goal_blocked'] as const

const PLAN_MODE_CONTROL_PREFIXES = ['context_compact_'] as const

export function planModeDenial(name: string): string {
  return (
    `Plan Mode: "${name}" would modify state and is blocked. ` +
    'You are in read-only Plan Mode — only read/inspect tools may run. ' +
    'Do NOT retry mutating tools. Finish your investigation, then present a concrete step-by-step plan ' +
    '(files/pages to change, commands to run, risks) and ask the user to approve it; ' +
    'the user will switch out of Plan Mode to let you execute.'
  )
}

export function fileModeDenial(name: string, reason?: string): string {
  return reason
    ? `File Mode: "${name}" is blocked (${reason}). Only file/database pages, collections, home, and directory targets are allowed in file mode.`
    : `File Mode: "${name}" is blocked. Only file/database tools are allowed in file mode.`
}

export const MINIMAL_TOOL_NAMES = ['bash', 'str_replace_editor'] as const

/** BIU 文件系统 DB 工具；文件模式下只开放这些。 */
export const FILE_TOOL_NAMES = [
  'db_list',
  'db_read',
  'db_update',
  'db_create',
  'db_delete',
  'db_restore',
  'db_stat',
  'db_action',
  'db_content',
  'db_file',
  'db_media',
  'notify',
  'workbench_get',
  'workbench_open',
] as const

/** 本回合 slash 选中的额外工具（极简模式下临时放开）。 */
const extraToolsStorage = new AsyncLocalStorage<ReadonlySet<string>>()

/** 当前 invoke 的增量汇报（agent-loop 写成 partial tool/result）。 */
const toolProgressStorage = new AsyncLocalStorage<(detail: string) => void>()

export function runWithToolProgress<T>(onProgress: (detail: string) => void, fn: () => T): T {
  return toolProgressStorage.run(onProgress, fn)
}

/** 回合级工具策略（会话 config 覆盖全局 mode/extras/allowTools）。 */
const toolPolicyStorage = new AsyncLocalStorage<{
  mode: AgentToolMode
  extras: ReadonlySet<string>
  allowTools?: ReadonlySet<string>
}>()

const toolOriginStorage = new AsyncLocalStorage<ToolOrigin>()

/** 商店插件 apply 期间注册的工具标成 store，标准模式可见。 */
export function runWithToolOrigin<T>(origin: ToolOrigin, fn: () => T): T {
  return toolOriginStorage.run(origin, fn)
}

export function runWithExtraTools<T>(names: readonly string[], fn: () => T): T {
  const cleaned = [...new Set(names.map((n) => n.trim()).filter(Boolean))]
  return extraToolsStorage.run(new Set(cleaned), fn)
}

export function runWithToolPolicy<T>(
  policy: { mode: AgentToolMode; extras?: readonly string[]; allowTools?: readonly string[] },
  fn: () => T,
): T {
  const extras = [...new Set((policy.extras ?? []).map((n) => n.trim()).filter(Boolean))]
  const allowList = [...new Set((policy.allowTools ?? []).map((n) => n.trim()).filter(Boolean))]
  const allowTools = allowList.length > 0 ? new Set(allowList) : undefined
  return toolPolicyStorage.run(
    { mode: policy.mode, extras: new Set(extras), ...(allowTools ? { allowTools } : {}) },
    () => runWithExtraTools(extras, fn),
  )
}

/** 读取当前回合策略中显式绑定的工具模式（未设置时返回 undefined）。 */
export function currentToolMode(): AgentToolMode | undefined {
  return toolPolicyStorage.getStore()?.mode
}

type ToolNoteEntry = {
  text: string
  pluginId?: string
}

type PostExecutePayload = { name: string; ok: boolean; detail: string }
type PostExecuteListener = (payload: PostExecutePayload) => void

const PLUGIN_ACCESS_CACHE_TTL_MS = 10_000
const PLUGIN_ACCESS_CACHE_MAX_ENTRIES = 8_192

export class ToolsService extends Service {
  private tools = new Map<string, ToolSpec>()
  private origins = new Map<string, ToolOrigin>()
  private pluginIds = new Map<string, string>()
  /** 仅用于非 ASCII 工具名到 OpenAI API 安全名的内部映射，不对外提供工具别名。 */
  private sanitizedNames = new Map<string, string>()
  private notes = new Map<string, ToolNoteEntry[]>()
  private guards: ToolGuard[] = []
  private postExecuteListeners: PostExecuteListener[] = []
  private modes: TenantStateMap<AgentToolMode>
  /** 极简模式下常驻额外工具（按账号隔离，随租户吊销自动回收）。 */
  private pinnedExtrasMap: TenantStateMap<string[]>
  /** 短 TTL 插件权限缓存，供同步列表接口 fail-closed 读缓存并与异步鉴权协同去重。 */
  private pluginAccessCache = new Map<string, { allowed: boolean; expiresAt: number }>()
  private lastPluginAccessStore: object | null = null

  constructor(ctx: Context) {
    super(ctx, 'tools')
    this.modes = new TenantStateMap(ctx, { granularity: 'account' })
    this.pinnedExtrasMap = new TenantStateMap(ctx, { granularity: 'account' })
    ctx.on('hub/change', () => {
      this.invalidatePluginAccessCache()
    })
    ctx.on('tenant/revoked', (payload) => {
      this.invalidatePluginAccessCache(
        (meta) => meta.accountId === payload.accountId && (!payload.workspaceId || meta.workspaceId === payload.workspaceId),
      )
    })
    ctx.on('workspace/deleted', (payload) => {
      this.invalidatePluginAccessCache((meta) => meta.workspaceId === payload.workspaceId)
    })
    const postExecuteListeners = this.postExecuteListeners
    ctx.on('internal/listener', function (this: Context, eventName, listener, options) {
      if (eventName !== 'tools/post-execute') return
      const fn = listener as PostExecuteListener
      const prepend = typeof options === 'boolean' ? options : Boolean((options as { prepend?: boolean } | undefined)?.prepend)
      return this.effect(() => {
        if (prepend) postExecuteListeners.unshift(fn)
        else postExecuteListeners.push(fn)
        return () => {
          const idx = postExecuteListeners.indexOf(fn)
          if (idx >= 0) postExecuteListeners.splice(idx, 1)
        }
      }, 'tools.post-execute-listener')
    })
  }

  getMode(): AgentToolMode {
    return this.modes.get() ?? 'standard'
  }

  originOf(name: string): ToolOrigin {
    return this.origins.get(this.resolveName(name)) ?? 'core'
  }

  setMode(mode: AgentToolMode) {
    if (!isAgentToolMode(mode)) throw new Error(`unknown agent tool mode: ${mode}`)
    if ((this.modes.get() ?? 'standard') === mode) return
    this.modes.set(mode)
    this.ctx.emit('hub/change')
  }

  getPinnedExtras() {
    return [...(this.pinnedExtrasMap.get() ?? [])]
  }

  setPinnedExtras(names: readonly string[]) {
    const cleaned = [
      ...new Set(
        names
          .map((name) => name.trim())
          .filter(Boolean)
          .filter((name) => !(MINIMAL_TOOL_NAMES as readonly string[]).includes(name))
          .filter((name) => !(FILE_TOOL_NAMES as readonly string[]).includes(name)),
      ),
    ]
    const prev = this.pinnedExtrasMap.get() ?? []
    const same =
      cleaned.length === prev.length && cleaned.every((name, i) => name === prev[i])
    if (same) return
    this.pinnedExtrasMap.set(cleaned)
    this.ctx.emit('hub/change')
  }

  invalidatePluginAccessCache(predicate?: (meta: { accountId?: string; workspaceId?: string }) => boolean) {
    if (!predicate) {
      this.pluginAccessCache.clear()
      return
    }
    for (const key of [...this.pluginAccessCache.keys()]) {
      const firstSep = key.indexOf('\0')
      const lastSep = key.lastIndexOf('\0')
      if (firstSep < 0 || lastSep <= firstSep) {
        this.pluginAccessCache.delete(key)
        continue
      }
      const accountId = key.slice(0, firstSep)
      const workspaceId = key.slice(firstSep + 1, lastSep)
      if (predicate({ accountId, workspaceId })) {
        this.pluginAccessCache.delete(key)
      }
    }
  }

  private setPluginAccessCache(key: string, allowed: boolean, now: number) {
    if (this.pluginAccessCache.size >= PLUGIN_ACCESS_CACHE_MAX_ENTRIES && !this.pluginAccessCache.has(key)) {
      const oldest = this.pluginAccessCache.keys().next().value
      if (oldest !== undefined) this.pluginAccessCache.delete(oldest)
    }
    this.pluginAccessCache.set(key, { allowed, expiresAt: now + PLUGIN_ACCESS_CACHE_TTL_MS })
  }

  private async canCurrentTenantAccessPluginAsync(pluginId: string | undefined): Promise<boolean> {
    if (!pluginId) return true
    const accountId = currentAccountId()
    if (!accountId) {
      return getRuntimePolicy().authzMode !== 'rbac'
    }
    const store = getAccountPort(this.ctx)?.store
    if (!store?.canAccessPluginAsync) return false
    if (this.lastPluginAccessStore !== store) {
      this.pluginAccessCache.clear()
      this.lastPluginAccessStore = store
    }
    const workspaceId = currentRequestWorkspaceId()
    const key = `${accountId}\0${workspaceId}\0${pluginId}`
    const now = Date.now()
    const cached = this.pluginAccessCache.get(key)
    if (cached && cached.expiresAt > now) {
      return cached.allowed
    }
    const allowed = Boolean(await store.canAccessPluginAsync(accountId, workspaceId, pluginId))
    this.setPluginAccessCache(key, allowed, now)
    return allowed
  }

  private canCurrentTenantAccessPluginCached(pluginId: string | undefined): boolean {
    if (!pluginId) return true
    const accountId = currentAccountId()
    if (!accountId) {
      return getRuntimePolicy().authzMode !== 'rbac'
    }
    const store = getAccountPort(this.ctx)?.store
    if (!store?.canAccessPluginAsync) return false
    if (this.lastPluginAccessStore !== store) {
      this.pluginAccessCache.clear()
      this.lastPluginAccessStore = store
    }
    const workspaceId = currentRequestWorkspaceId()
    const key = `${accountId}\0${workspaceId}\0${pluginId}`
    const cached = this.pluginAccessCache.get(key)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.allowed
    }
    // Fail closed when cache is cold; callers needing authoritative plugin RBAC should await *Async() or preloadTenantPluginAccessAsync().
    return false
  }

  /** 为当前租户预热所有已注册插件工具及注解的 RBAC 权限缓存，供后续同步列表读取。 */
  async preloadTenantPluginAccessAsync(): Promise<void> {
    const ids = new Set<string>()
    for (const pluginId of this.pluginIds.values()) {
      if (pluginId) ids.add(pluginId)
    }
    for (const entries of this.notes.values()) {
      for (const entry of entries) {
        if (entry.pluginId) ids.add(entry.pluginId)
      }
    }
    if (ids.size === 0) return
    await Promise.all([...ids].map((pluginId) => this.canCurrentTenantAccessPluginAsync(pluginId)))
  }

  /** 当前回合生效的工具模式（会话策略优先，其次账号全局模式）。 */
  activeMode(): AgentToolMode {
    return toolPolicyStorage.getStore()?.mode ?? this.getMode()
  }

  /** Plan Mode 可见性：只暴露可能只读的工具（静态只读标注、内置只读白名单、动态标注待 invoke 时判定）。 */
  private visibleInPlanMode(name: string): boolean {
    const canonical = this.resolveName(name)
    if ((PLAN_MODE_READ_TOOL_NAMES as readonly string[]).includes(canonical)) return true
    if ((PLAN_MODE_CONTROL_TOOL_NAMES as readonly string[]).includes(canonical)) return true
    if (PLAN_MODE_CONTROL_PREFIXES.some((prefix) => canonical.startsWith(prefix))) return true
    if (canonical === 'str_replace_editor') return true
    const raw = this.tools.get(canonical)?.annotations
    if (typeof raw === 'function') return true
    return raw?.readOnly === true
  }

  /** Plan Mode 调用期判定：只有本次参数下确定只读的调用才允许执行。 */
  isPlanModeAllowed(name: string, args: Record<string, unknown> = {}): boolean {
    const canonical = this.resolveName(name)
    if (canonical === 'str_replace_editor') return args.command === 'view'
    if ((PLAN_MODE_CONTROL_TOOL_NAMES as readonly string[]).includes(canonical)) return true
    if (PLAN_MODE_CONTROL_PREFIXES.some((prefix) => canonical.startsWith(prefix))) return true
    const ann = this.annotationsOf(canonical, args)
    if ((PLAN_MODE_READ_TOOL_NAMES as readonly string[]).includes(canonical)) return ann.readOnly !== false
    return ann.readOnly === true && ann.destructive !== true
  }

  /** File Mode 调用期判定：阻止 `workbench_open` 在文件模式下打开终端窗口（防止绕过文件模式执行 shell 命令）。 */
  isFileModeAllowed(name: string, args: Record<string, unknown> = {}): boolean {
    const canonical = this.resolveName(name)
    if (!(FILE_TOOL_NAMES as readonly string[]).includes(canonical)) return false
    if (canonical === 'workbench_open') {
      const target = args.target
      if (typeof target === 'string') {
        const lower = target.trim().toLowerCase()
        if (lower === 'terminal' || lower.startsWith('terminal:')) return false
      } else if (isPlainObject(target)) {
        const kind = typeof target.kind === 'string' ? target.kind.trim().toLowerCase() : ''
        if (kind === 'terminal') return false
        if (typeof target.command === 'string' && target.command.trim().length > 0) return false
      }
    }
    return true
  }

  private matchesToolNameSet(set: ReadonlySet<string> | undefined, name: string): boolean {
    if (!set || set.size === 0) return false
    if (set.has(name)) return true
    for (const item of set) {
      if (this.resolveName(item) === name) return true
    }
    return false
  }

  private visibleByPolicy(name: string) {
    const policy = toolPolicyStorage.getStore()
    const mode = policy?.mode ?? this.getMode()
    const pinnedExtras = this.pinnedExtrasMap.get() ?? []
    // 1. Plan mode ALWAYS enforces read-only visibility regardless of allowTools/extras.
    if (mode === 'plan') {
      if (!this.visibleInPlanMode(name)) return false
      if (policy?.allowTools && policy.allowTools.size > 0) {
        return (
          this.matchesToolNameSet(policy.allowTools, name) ||
          this.matchesToolNameSet(policy.extras, name) ||
          this.matchesToolNameSet(extraToolsStorage.getStore(), name)
        )
      }
      return true
    }
    // 2. Explicit allowTools whitelist (non-empty): only allow allowTools ∪ extras;
    //    in file mode, ALSO intersect with FILE_TOOL_NAMES (and forbid store tools).
    if (policy?.allowTools && policy.allowTools.size > 0) {
      if (mode === 'file') {
        if (this.originOf(name) === 'store') return false
        if (!(FILE_TOOL_NAMES as readonly string[]).includes(name)) return false
      }
      if (this.matchesToolNameSet(policy.allowTools, name)) return true
      if (
        this.matchesToolNameSet(policy.extras, name) ||
        this.matchesToolNameSet(extraToolsStorage.getStore(), name)
      ) {
        if (mode === 'minimal' && this.originOf(name) === 'store') return false
        return true
      }
      return false
    }
    // 3. Existing standard / file / minimal + extras logic.
    if (mode === 'standard') return true
    if (this.originOf(name) === 'store') return false
    if (mode === 'file') return (FILE_TOOL_NAMES as readonly string[]).includes(name)
    if ((MINIMAL_TOOL_NAMES as readonly string[]).includes(name)) return true
    if (this.matchesToolNameSet(policy?.extras, name)) return true
    if (!policy && pinnedExtras.includes(name)) return true
    if (!policy && pinnedExtras.some((item) => this.resolveName(item) === name)) return true
    return this.matchesToolNameSet(extraToolsStorage.getStore(), name)
  }

  private visible(name: string) {
    const pluginId = this.pluginIds.get(this.resolveName(name))
    if (!this.canCurrentTenantAccessPluginCached(pluginId)) return false
    return this.visibleByPolicy(name)
  }

  private async visibleAsync(name: string): Promise<boolean> {
    if (!this.visibleByPolicy(name)) return false
    const pluginId = this.pluginIds.get(this.resolveName(name))
    return await this.canCurrentTenantAccessPluginAsync(pluginId)
  }

  private resolveName(name: string) {
    const raw = String(name ?? '').trim()
    const mapped = this.sanitizedNames.get(raw)
    if (mapped) return mapped
    if (this.tools.has(raw)) return raw
    const stripped = stripToolApiName(raw)
    if (stripped && this.tools.has(stripped)) return stripped
    return raw
  }

  /** 插件给已有工具追加说明（卸载时摘掉）。工具尚未注册也可以先挂。 */
  annotate(name: string, text: string) {
    const key = String(name ?? '').trim()
    const note = String(text ?? '').trim()
    if (!key || !note) throw new Error('tools.annotate needs name and text')
    const pluginId = currentPluginId() || undefined
    return this.ctx.effect(() => {
      const entry: ToolNoteEntry = { text: note, ...(pluginId ? { pluginId } : {}) }
      const list = this.notes.get(key) ?? []
      list.push(entry)
      this.notes.set(key, list)
      this.ctx.emit('hub/change')
      return () => {
        const next = (this.notes.get(key) ?? []).filter((item) => item !== entry)
        if (next.length) this.notes.set(key, next)
        else this.notes.delete(key)
        this.ctx.emit('hub/change')
      }
    }, `tools.annotate ${key}`)
  }

  private noteTexts(name: string) {
    const canonical = this.resolveName(name)
    const keys = new Set<string>([canonical, name])
    return [...keys].flatMap((key) =>
      (this.notes.get(key) ?? [])
        .filter((entry) => this.canCurrentTenantAccessPluginCached(entry.pluginId))
        .map((entry) => entry.text),
    )
  }

  private async noteTextsAsync(name: string): Promise<string[]> {
    const canonical = this.resolveName(name)
    const keys = new Set<string>([canonical, name])
    const entries = [...keys].flatMap((key) => this.notes.get(key) ?? [])
    if (!entries.length) return []
    const out: string[] = []
    for (const entry of entries) {
      if (await this.canCurrentTenantAccessPluginAsync(entry.pluginId)) {
        out.push(entry.text)
      }
    }
    return out
  }

  private describe(tool: ToolSpec) {
    const extra = this.noteTexts(tool.name)
    if (!extra.length) return tool.description
    return [tool.description, ...extra].join(' ')
  }

  private async describeAsync(tool: ToolSpec): Promise<string> {
    const extra = await this.noteTextsAsync(tool.name)
    if (!extra.length) return tool.description
    return [tool.description, ...extra].join(' ')
  }

  register(spec: ToolSpec) {
    const original = String(spec.name ?? '').trim()
    const name = toolNameForApi(original, new Set(this.tools.keys()))
    const pluginId = currentPluginId()
    const next = { ...spec, name, parameters: normalizeToolParameters(spec.parameters) }
    return this.ctx.effect(() => {
      if (this.tools.has(name)) throw new Error(`tool already registered: ${name}`)
      this.tools.set(name, next)
      this.origins.set(name, toolOriginStorage.getStore() ?? 'core')
      if (pluginId) this.pluginIds.set(name, pluginId)
      if (original && original !== name) this.sanitizedNames.set(original, name)
      this.ctx.emit('hub/change')
      return () => {
        this.tools.delete(name)
        this.origins.delete(name)
        this.pluginIds.delete(name)
        if (original && original !== name) this.sanitizedNames.delete(original)
        this.ctx.emit('hub/change')
      }
    }, `tools.register ${name}`)
  }

  guard(fn: ToolGuard) {
    return this.ctx.effect(() => {
      this.guards.push(fn)
      return () => {
        this.guards = this.guards.filter((item) => item !== fn)
      }
    }, 'tools.guard')
  }

  /** 全量目录（不受 mode 过滤，但仍强制租户插件隔离），供同步调用方读缓存；冷缓存 fail-closed。 */
  catalog(): ToolCatalogItem[] {
    return [...this.tools.values()]
      .filter((tool) => this.canCurrentTenantAccessPluginCached(this.pluginIds.get(tool.name)))
      .map((tool) => ({
        name: tool.name,
        description: this.describe(tool),
        origin: this.originOf(tool.name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** 全量目录（异步权威 RBAC 校验并预热缓存）。 */
  async catalogAsync(): Promise<ToolCatalogItem[]> {
    const items: ToolCatalogItem[] = []
    for (const tool of this.tools.values()) {
      if (!(await this.canCurrentTenantAccessPluginAsync(this.pluginIds.get(tool.name)))) continue
      items.push({
        name: tool.name,
        description: await this.describeAsync(tool),
        origin: this.originOf(tool.name),
      })
    }
    return items.sort((a, b) => a.name.localeCompare(b.name))
  }

  schemas() {
    return [...this.tools.values()]
      .filter((tool) => this.visible(tool.name))
      .map((tool) => ({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: this.describe(tool),
          parameters: tool.parameters,
        },
      }))
  }

  async schemasAsync() {
    const out: Array<{
      type: 'function'
      function: {
        name: string
        description: string
        parameters: Record<string, unknown>
      }
    }> = []
    for (const tool of this.tools.values()) {
      if (!(await this.visibleAsync(tool.name))) continue
      out.push({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: await this.describeAsync(tool),
          parameters: tool.parameters,
        },
      })
    }
    return out
  }

  names() {
    return [...this.tools.keys()].filter((name) => this.visible(name))
  }

  async namesAsync(): Promise<string[]> {
    const out: string[] = []
    for (const name of this.tools.keys()) {
      if (await this.visibleAsync(name)) out.push(name)
    }
    return out
  }

  executionMode(name: string, args: Record<string, unknown> = {}): ToolExecutionMode {
    const execution = this.tools.get(this.resolveName(name))?.execution
    if (typeof execution !== 'function') return execution ?? 'exclusive'
    try {
      return execution(args)
    } catch {
      // 调度提示不能改变工具原本的报错路径；判断失败时保守串行。
      return 'exclusive'
    }
  }

  annotationsOf(name: string, args: Record<string, unknown> = {}): ToolAnnotations {
    const raw = this.tools.get(this.resolveName(name))?.annotations
    if (!raw) return {}
    if (typeof raw !== 'function') return raw
    try {
      return raw(args) ?? {}
    } catch {
      // 标注求值失败时保守按非只读处理
      return { readOnly: false }
    }
  }

  /**
   * 公开的工具标注查询（供审批引擎 / guard 按 readOnly / destructive / idempotent 动态决策）。
   * 未注册或未标注的工具返回 `{}`；动态标注求值失败时保守返回 `{ readOnly: false }`。
   */
  getAnnotations(name: string, args: Record<string, unknown> = {}): ToolAnnotations {
    return this.annotationsOf(name, isPlainObject(args) ? args : {})
  }

  /** 显式只读判定：优先读 annotations.readOnly，未显式标注时回退到 executionMode === 'parallel'。 */
  isReadOnly(name: string, args: Record<string, unknown> = {}): boolean {
    const ann = this.annotationsOf(name, args)
    if (typeof ann.readOnly === 'boolean') return ann.readOnly
    return this.executionMode(name, args) === 'parallel'
  }

  /** 工具执行中把当前结果推到 UI；无 listener 时为空操作。 */
  report(detail: unknown) {
    const listener = toolProgressStorage.getStore()
    if (!listener) return
    listener(stringifyBounded(detail))
  }

  private hasPostExecuteListeners(): boolean {
    return this.postExecuteListeners.length > 0
  }

  private emitPostExecute(payload: PostExecutePayload): void {
    for (const listener of [...this.postExecuteListeners]) {
      listener(payload)
    }
  }

  async invoke(name: string, args: Record<string, unknown> = {}, signal: AbortSignal = new AbortController().signal) {
    const resolved = this.resolveName(name)
    if (signal.aborted) throw new Error('cancelled')
    if (!(await this.visibleAsync(resolved))) {
      const mode = this.activeMode()
      if (
        mode === 'plan' &&
        this.tools.has(resolved) &&
        (await this.canCurrentTenantAccessPluginAsync(this.pluginIds.get(resolved)))
      ) {
        const deny = planModeDenial(resolved)
        if (this.hasPostExecuteListeners()) {
          this.emitPostExecute({ name: resolved, ok: false, detail: deny })
        }
        throw new Error(deny)
      }
      throw new Error(`tool not available in ${mode} mode: ${resolved}`)
    }
    if (!isPlainObject(args)) {
      throw new Error(`invalid arguments for ${resolved}: expected JSON object`)
    }
    if (this.activeMode() === 'plan' && !this.isPlanModeAllowed(resolved, args)) {
      const deny = planModeDenial(resolved)
      if (this.hasPostExecuteListeners()) {
        this.emitPostExecute({ name: resolved, ok: false, detail: deny })
      }
      throw new Error(deny)
    }
    if (this.activeMode() === 'file' && !this.isFileModeAllowed(resolved, args)) {
      const deny = fileModeDenial(resolved, 'terminal target is forbidden in file mode')
      if (this.hasPostExecuteListeners()) {
        this.emitPostExecute({ name: resolved, ok: false, detail: deny })
      }
      throw new Error(deny)
    }
    let req: ToolRequest = { name: resolved, args }
    for (const guard of this.guards) req = await raceAbort(signal, Promise.resolve(guard(req, signal)))
    req = this.ctx.waterfall('tools/pre-execute', req, () => req)
    if (req.deny) {
      if (this.hasPostExecuteListeners()) {
        this.emitPostExecute({ name: resolved, ok: false, detail: req.deny })
      }
      throw new Error(req.deny)
    }
    const tool = this.tools.get(resolved)
    if (!tool) throw new Error(`unknown tool: ${resolved}`)
    try {
      validateToolArgs(resolved, tool.parameters, req.args)
      const result = await raceAbort(signal, Promise.resolve(tool.execute(req.args, signal)))
      if (this.hasPostExecuteListeners()) {
        this.emitPostExecute({ name: resolved, ok: true, detail: stringifyBounded(result) })
      }
      return result
    } catch (error) {
      if (this.hasPostExecuteListeners()) {
        this.emitPostExecute({ name: resolved, ok: false, detail: clipMiddle(String(error), MAX_TOOL_DETAIL_CHARS) })
      }
      throw error
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeToolParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(parameters)) return { type: 'object', properties: {}, additionalProperties: false }
  if (parameters.type === 'object' && isPlainObject(parameters.properties) && parameters.additionalProperties === undefined) {
    return { ...parameters, additionalProperties: false }
  }
  return parameters
}

function matchesSchemaType(expected: string, value: unknown): boolean {
  if (expected === 'string') return typeof value === 'string'
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value)
  if (expected === 'boolean') return typeof value === 'boolean'
  if (expected === 'array') return Array.isArray(value)
  if (expected === 'object') return isPlainObject(value)
  if (expected === 'null') return value === null
  return true
}

const MAX_SCHEMA_VALIDATE_DEPTH = 32

function validateSchemaValue(
  toolName: string,
  fieldPath: string,
  spec: Record<string, unknown>,
  value: unknown,
  requiredField: boolean,
  depth = 0,
): void {
  if (depth > MAX_SCHEMA_VALIDATE_DEPTH) {
    throw new Error(`argument "${fieldPath}" for ${toolName} exceeds max nesting depth (${MAX_SCHEMA_VALIDATE_DEPTH})`)
  }
  if (value === null && !requiredField) {
    const types = Array.isArray(spec.type) ? spec.type : spec.type ? [spec.type] : []
    if (!types.length || types.includes('null')) return
  }
  const types = Array.isArray(spec.type)
    ? spec.type.filter((item): item is string => typeof item === 'string')
    : typeof spec.type === 'string'
      ? [spec.type]
      : []
  if (types.length && !types.some((t) => matchesSchemaType(t, value))) {
    throw new Error(`invalid argument "${fieldPath}" for ${toolName}: expected ${types.join(' | ')}`)
  }
  if (Array.isArray(spec.enum) && spec.enum.length && !spec.enum.includes(value)) {
    throw new Error(
      `invalid argument "${fieldPath}" for ${toolName}: got ${JSON.stringify(value)}, expected one of ${spec.enum.map((v) => JSON.stringify(v)).join(', ')}`,
    )
  }
  if (Array.isArray(value) && isPlainObject(spec.items)) {
    for (let i = 0; i < value.length; i += 1) {
      validateSchemaValue(toolName, `${fieldPath}[${i}]`, spec.items, value[i], true, depth + 1)
    }
  }
  if (isPlainObject(value) && isPlainObject(spec.properties)) {
    const nestedProps = spec.properties as Record<string, Record<string, unknown>>
    const nestedRequired = Array.isArray(spec.required)
      ? spec.required.filter((item): item is string => typeof item === 'string')
      : []
    for (const reqKey of nestedRequired) {
      if (value[reqKey] === undefined) {
        throw new Error(`missing required argument "${fieldPath}.${reqKey}" for ${toolName}`)
      }
    }
    if (spec.additionalProperties === false) {
      const allowed = Object.keys(nestedProps)
      const unknown = Object.keys(value).filter(
        (k) => value[k] !== undefined && !Object.prototype.hasOwnProperty.call(nestedProps, k),
      )
      if (unknown.length) {
        throw new Error(
          `unknown argument(s) at "${fieldPath}" for ${toolName}: ${unknown.join(', ')}. Allowed: ${allowed.join(', ') || '(none)'}`,
        )
      }
    }
    for (const [k, childSpec] of Object.entries(nestedProps)) {
      if (value[k] === undefined || !isPlainObject(childSpec)) continue
      validateSchemaValue(toolName, `${fieldPath}.${k}`, childSpec, value[k], nestedRequired.includes(k), depth + 1)
    }
  }
}

function validateToolArgs(
  toolName: string,
  parameters: Record<string, unknown>,
  args: Record<string, unknown>,
): void {
  if (!isPlainObject(args)) {
    throw new Error(`invalid arguments for ${toolName}: expected JSON object`)
  }
  if (!isPlainObject(parameters)) return
  const props = isPlainObject(parameters.properties)
    ? (parameters.properties as Record<string, Record<string, unknown>>)
    : null
  const required = Array.isArray(parameters.required)
    ? parameters.required.filter((item): item is string => typeof item === 'string')
    : []

  for (const key of required) {
    if (args[key] === undefined) {
      throw new Error(`missing required argument "${key}" for ${toolName}`)
    }
  }

  if (props && parameters.additionalProperties === false) {
    const allowed = Object.keys(props)
    const unknown = Object.keys(args).filter(
      (key) => args[key] !== undefined && !Object.prototype.hasOwnProperty.call(props, key),
    )
    if (unknown.length) {
      throw new Error(
        `unknown argument(s) for ${toolName}: ${unknown.join(', ')}. Allowed: ${allowed.join(', ') || '(none)'}`,
      )
    }
  }

  if (!props) return
  for (const [key, spec] of Object.entries(props)) {
    const value = args[key]
    if (value === undefined) continue
    if (!isPlainObject(spec)) continue
    validateSchemaValue(toolName, key, spec, value, required.includes(key))
  }
}

function raceAbort<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('cancelled'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export const MAX_TOOL_DETAIL_CHARS = 32_768
const MAX_BOUNDED_DEPTH = 6

function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const half = maxChars >> 1
  return `${text.slice(0, half)}…[${text.length - maxChars} chars clipped]…${text.slice(-half)}`
}

function boundForStringify(
  value: unknown,
  maxStringChars: number,
  budget: { remaining: number },
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === 'string') {
    const clipped = value.length > maxStringChars ? clipMiddle(value, maxStringChars) : value
    budget.remaining -= clipped.length
    return clipped
  }
  if (value == null || typeof value !== 'object') {
    budget.remaining -= 8
    return value
  }
  if (seen.has(value)) return '[Circular]'
  if (depth >= MAX_BOUNDED_DEPTH) return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      let changed = false
      const out: unknown[] = []
      for (let i = 0; i < value.length; i += 1) {
        if (budget.remaining <= 0) {
          out.push(`…[${value.length - i} more items]`)
          changed = true
          break
        }
        const item = value[i]
        const next = boundForStringify(item, maxStringChars, budget, seen, depth + 1)
        if (next !== item) changed = true
        out.push(next)
      }
      return changed ? out : value
    }
    if (value instanceof Uint8Array) {
      budget.remaining -= 32
      return `[Uint8Array(${value.byteLength})]`
    }
    const entries = Object.entries(value as Record<string, unknown>)
    let changed = false
    const out: Record<string, unknown> = {}
    for (let i = 0; i < entries.length; i += 1) {
      const [k, v] = entries[i]!
      if (budget.remaining <= 0) {
        out.__truncated__ = `${entries.length - i} more keys`
        changed = true
        break
      }
      budget.remaining -= k.length + 4
      const next = boundForStringify(v, maxStringChars, budget, seen, depth + 1)
      if (next !== v) changed = true
      out[k] = next
    }
    return changed ? out : value
  } finally {
    seen.delete(value)
  }
}

export function stringifyBounded(value: unknown, maxChars = MAX_TOOL_DETAIL_CHARS): string {
  if (typeof value === 'string') return clipMiddle(value, maxChars)
  try {
    const budget = { remaining: maxChars * 2 }
    const bounded = boundForStringify(value, maxChars, budget, new WeakSet<object>(), 0)
    const serialized = JSON.stringify(bounded)
    if (serialized === undefined) return String(value)
    return clipMiddle(serialized, maxChars)
  } catch {
    return clipMiddle(String(value), maxChars)
  }
}

export const name = 'tools'
export const inject = [] as const

export function apply(ctx: Context) {
  new ToolsService(ctx)
}
