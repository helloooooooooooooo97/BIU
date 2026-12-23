import {
  allocateRecordId,
  normalizeViewTemplateId,
  parseViewRecordTemplates,
  type ViewRecordTemplate,
} from '@biu/type-file-system'
import { currentAccountId, currentPromptLocale, currentTenantScope } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { normalizeAgentMode, type AgentToolMode } from '@biu/host-tools'
import {
  BUILTIN_AGENT_TEMPLATE_IDS,
  agentTemplateToViewTemplate,
  buildBuiltinAgentTemplate as buildBuiltinShared,
  isBuiltinTemplateId,
  listBuiltinAgentTemplates as listBuiltinShared,
  parseTemplateAcpConfigOptions,
  sortAgentTemplates,
  viewTemplateToAgentTemplate,
  type AgentTemplate,
  type AgentTemplateProvider,
  type AgentTemplateRuntime,
  type BuiltinAgentTemplateId,
} from '../shared/builtin-agent-templates.ts'

const LEGACY_KEY_PREFIX = 'agent_template:'
export const DEFAULT_AGENT_TEMPLATES_VIEW_ID = 'all'

export {
  BUILTIN_AGENT_TEMPLATE_IDS,
  isBuiltinTemplateId,
  parseTemplateAcpConfigOptions,
  type AgentTemplate,
  type AgentTemplateProvider,
  type AgentTemplateRuntime,
  type BuiltinAgentTemplateId,
}

export function buildBuiltinAgentTemplate(
  id: BuiltinAgentTemplateId,
  locale?: string | null,
): AgentTemplate {
  return buildBuiltinShared(id, locale ?? currentPromptLocale())
}

export function listBuiltinAgentTemplates(locale?: string | null): AgentTemplate[] {
  return listBuiltinShared(locale ?? currentPromptLocale())
}

export interface ViewTemplateSource {
  id: string
  name: string
  locked?: boolean
  viewRole?: string
  recordTemplates?: ViewRecordTemplate[]
}

export interface ViewTemplatesBackend {
  listAgentViewsAsync(opts?: { accountId?: string; workspaceId?: string }): Promise<ViewTemplateSource[]>
  saveAgentViewTemplatesAsync(
    viewId: string,
    templates: ViewRecordTemplate[],
    opts?: { accountId?: string; workspaceId?: string; systemMigration?: boolean },
  ): Promise<ViewTemplateSource>
  /** Optional monotonic version token for `/views` so `hydrateAsync()` invalidates immediately on view changes. */
  viewsVersion?: (opts?: { accountId?: string; workspaceId?: string }) => string | number
}

export interface AgentTemplateScopeOverride {
  workspaceId?: string
  viewId?: string
  accountId?: string
}

export interface AgentTemplateHydrateOptions extends AgentTemplateScopeOverride {
  force?: boolean
}

const DEFAULT_HYDRATE_CACHE_TTL_MS = 15_000
const MAX_HYDRATE_CACHE_ENTRIES = 256

export interface CreateAgentTemplateInput {
  id?: string
  title: string
  emoji?: string
  description?: string
  baseMode?: AgentToolMode | string
  tools?: readonly string[] | string
  extraTools?: readonly string[] | string
  skills?: readonly string[] | string
  runtime?: AgentTemplateRuntime | string
  provider?: AgentTemplateProvider | string
  model?: string
  acpCommand?: string
  acpModel?: string
  acpConfigOptions?: string | Record<string, unknown> | null
  systemPrompt?: string
}

export interface UpdateAgentTemplateInput {
  title?: string
  emoji?: string | null
  description?: string | null
  baseMode?: AgentToolMode | string
  tools?: readonly string[] | string | null
  extraTools?: readonly string[] | string | null
  skills?: readonly string[] | string | null
  runtime?: AgentTemplateRuntime | string | null
  provider?: AgentTemplateProvider | string | null
  model?: string | null
  acpCommand?: string | null
  acpModel?: string | null
  acpConfigOptions?: string | Record<string, unknown> | null
  systemPrompt?: string | null
}

function httpError(status: number, message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number }
  err.status = status
  return err
}

function mapViewMutationError(err: unknown): Error & { status: number } {
  if (err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number') {
    return err as Error & { status: number }
  }
  const msg = err instanceof Error ? err.message : String(err)
  if (msg.includes('permission denied') || msg.includes('VIEW_LOCKED') || msg.includes('BUILTIN_TEMPLATE_READONLY')) {
    return httpError(403, msg)
  }
  if (msg.includes('unknown view')) {
    return httpError(404, msg)
  }
  return httpError(400, msg)
}

function normalizeWorkspaceKey(workspaceId: string | undefined): string {
  return String(workspaceId ?? '').trim() || 'default'
}

function rawWorkspaceId(workspaceKey: string): string {
  return workspaceKey === 'default' ? '' : workspaceKey
}

function legacyStorageKey(workspaceId: string, id: string): string {
  return `${LEGACY_KEY_PREFIX}${normalizeWorkspaceKey(workspaceId)}:${id}`
}

function legacyStoragePrefix(workspaceId: string): string {
  return `${LEGACY_KEY_PREFIX}${normalizeWorkspaceKey(workspaceId)}:`
}

function cleanTemplateId(raw: unknown): string {
  return normalizeViewTemplateId(raw)
}

function parseQualifiedTemplateRef(raw: string): { viewId?: string; id: string } {
  const trimmed = String(raw ?? '').trim()
  const cut = trimmed.indexOf('::')
  if (cut > 0) {
    const viewId = trimmed.slice(0, cut).trim()
    const id = trimmed.slice(cut + 2).trim()
    if (viewId && id) return { viewId, id }
  }
  return { id: trimmed }
}

function normalizeStringList(raw: unknown, maxLen: number): string[] {
  if (raw == null || raw === '') return []
  let items: unknown[]
  if (Array.isArray(raw)) {
    items = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        items = Array.isArray(parsed) ? parsed : []
      } catch {
        items = []
      }
    } else {
      items = trimmed.split(',')
    }
  } else {
    return []
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const clean = String(item ?? '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean.slice(0, 128))
    if (out.length >= maxLen) break
  }
  return out
}

function normalizeRuntime(raw: unknown): AgentTemplateRuntime {
  if (raw === 'native' || raw === 'acp') return raw
  return ''
}

function normalizeProvider(raw: unknown): AgentTemplateProvider {
  if (raw === 'deepseek' || raw === 'openai' || raw === 'anthropic') return raw
  return ''
}

function normalizeAcpConfigOptionsString(raw: unknown): string {
  const parsed = parseTemplateAcpConfigOptions(raw)
  return parsed ? JSON.stringify(parsed) : ''
}

function normalizeCustomTemplate(raw: unknown, fallbackWorkspaceId: string): AgentTemplate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = cleanTemplateId(rec.id)
  if (!id || isBuiltinTemplateId(id)) return null
  const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 80) : ''
  if (!title) return null
  const workspaceId = normalizeWorkspaceKey(
    typeof rec.workspaceId === 'string' ? rec.workspaceId : fallbackWorkspaceId,
  )
  const createdAt =
    typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) && rec.createdAt > 0
      ? rec.createdAt
      : Date.now()
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
      ? rec.updatedAt
      : createdAt
  return {
    id,
    workspaceId,
    ...(typeof rec.viewId === 'string' && rec.viewId.trim() ? { viewId: rec.viewId.trim() } : {}),
    ...(typeof rec.viewName === 'string' && rec.viewName.trim() ? { viewName: rec.viewName.trim() } : {}),
    title,
    emoji: typeof rec.emoji === 'string' ? rec.emoji.trim().slice(0, 32) : '',
    description: typeof rec.description === 'string' ? rec.description.trim().slice(0, 500) : '',
    builtin: false,
    baseMode: normalizeAgentMode(rec.baseMode, 'standard'),
    tools: normalizeStringList(rec.tools, 128),
    extraTools: normalizeStringList(rec.extraTools, 128),
    skills: normalizeStringList(rec.skills, 64),
    runtime: normalizeRuntime(rec.runtime),
    provider: normalizeProvider(rec.provider),
    model: typeof rec.model === 'string' ? rec.model.trim().slice(0, 256) : '',
    acpCommand: typeof rec.acpCommand === 'string' ? rec.acpCommand.trim().slice(0, 512) : '',
    acpModel: typeof rec.acpModel === 'string' ? rec.acpModel.trim().slice(0, 256) : '',
    acpConfigOptions: normalizeAcpConfigOptionsString(rec.acpConfigOptions),
    systemPrompt: typeof rec.systemPrompt === 'string' ? rec.systemPrompt.slice(0, 64_000) : '',
    createdAt,
    updatedAt,
  }
}

function orderViewsDefaultFirst(views: readonly ViewTemplateSource[]): ViewTemplateSource[] {
  return [...views].sort((a, b) => {
    const aDef = a.id === DEFAULT_AGENT_TEMPLATES_VIEW_ID ? 0 : 1
    const bDef = b.id === DEFAULT_AGENT_TEMPLATES_VIEW_ID ? 0 : 1
    if (aDef !== bDef) return aDef - bDef
    return a.id.localeCompare(b.id)
  })
}

export class AgentTemplatesStore {
  private sqlDriver: SqlDriverPort | null = null
  private ownsDriver = false
  private viewBackend: ViewTemplatesBackend | null = null
  private workspaceResolver: (() => string) | null = null
  /** Fallback in-memory storage when no ViewTemplatesBackend or SqlDriverPort is attached. */
  private memory = new Map<string, AgentTemplate>()
  /** Per-workspace warm cache for synchronous peek() / peekAll() access. */
  private cache = new Map<string, Map<string, AgentTemplate>>()
  /** Per-workspace warm cache indexed by `${viewId}::${id}` for view-qualified lookups. */
  private qualifiedCache = new Map<string, Map<string, AgentTemplate>>()
  /** Short-lived hydrateAsync() cache keyed by `(workspaceId, accountId, viewId, viewsVersion)`. */
  private hydrateCache = new Map<string, { custom: AgentTemplate[]; expiresAt: number }>()
  private inflightHydrates = new Map<string, Promise<AgentTemplate[]>>()
  private hydrateCacheTtlMs = DEFAULT_HYDRATE_CACHE_TTL_MS
  private migratedWorkspaces = new Set<string>()
  private inflightMigrations = new Map<string, Promise<number>>()
  private lastTs = 0

  constructor(
    driver?: SqlDriverPort | null,
    opts?: { ownsDriver?: boolean; viewBackend?: ViewTemplatesBackend | null; hydrateCacheTtlMs?: number },
  ) {
    if (typeof opts?.hydrateCacheTtlMs === 'number' && Number.isFinite(opts.hydrateCacheTtlMs) && opts.hydrateCacheTtlMs >= 0) {
      this.hydrateCacheTtlMs = opts.hydrateCacheTtlMs
    }
    if (driver) {
      this.attachSqlDriver(driver, opts)
    }
    if (opts?.viewBackend) {
      this.attachViewBackend(opts.viewBackend)
    }
  }

  private nextTs(): number {
    const now = Date.now()
    this.lastTs = now > this.lastTs ? now : this.lastTs + 1
    return this.lastTs
  }

  setWorkspaceResolver(resolver: (() => string) | null) {
    this.workspaceResolver = resolver
  }

  attachViewBackend(backend: ViewTemplatesBackend | null) {
    if (this.viewBackend === backend) return this
    this.viewBackend = backend
    this.cache.clear()
    this.qualifiedCache.clear()
    this.hydrateCache.clear()
    this.inflightHydrates.clear()
    this.migratedWorkspaces.clear()
    this.inflightMigrations.clear()
    return this
  }

  viewBackendPort(): ViewTemplatesBackend | null {
    return this.viewBackend
  }

  attachSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    if (this.sqlDriver === driver) {
      if (opts?.ownsDriver !== undefined) this.ownsDriver = Boolean(driver && opts.ownsDriver)
      return this
    }
    const prev = this.sqlDriver
    const owned = this.ownsDriver
    this.sqlDriver = driver
    this.ownsDriver = Boolean(driver && opts?.ownsDriver)
    this.cache.clear()
    this.qualifiedCache.clear()
    this.hydrateCache.clear()
    this.inflightHydrates.clear()
    this.migratedWorkspaces.clear()
    this.inflightMigrations.clear()
    if (prev && owned) {
      void prev.close().catch(() => undefined)
    }
    return this
  }

  /** Invalidate cached `hydrateAsync()` results (for one workspace or all workspaces). */
  invalidateCache(workspaceId?: string): void {
    if (!workspaceId) {
      this.hydrateCache.clear()
      this.inflightHydrates.clear()
      return
    }
    const prefix = `${normalizeWorkspaceKey(workspaceId)}\0`
    for (const key of [...this.hydrateCache.keys()]) {
      if (key.startsWith(prefix)) this.hydrateCache.delete(key)
    }
    for (const key of [...this.inflightHydrates.keys()]) {
      if (key.startsWith(prefix)) this.inflightHydrates.delete(key)
    }
  }

  private hydrateCacheKey(workspaceKey: string, override?: AgentTemplateScopeOverride): string {
    const accountId = this.resolveAccountId(override)
    const wantViewId = override?.viewId?.trim() ?? ''
    const wsRaw = rawWorkspaceId(workspaceKey)
    const viewsVer = this.viewBackend?.viewsVersion?.({ accountId, workspaceId: wsRaw })
    const verStr = viewsVer === undefined || viewsVer === null ? '' : String(viewsVer)
    return `${workspaceKey}\0${accountId}\0${wantViewId}\0${verStr}`
  }

  private setHydrateCache(key: string, custom: AgentTemplate[]): void {
    if (this.hydrateCache.has(key)) {
      this.hydrateCache.delete(key)
    } else if (this.hydrateCache.size >= MAX_HYDRATE_CACHE_ENTRIES) {
      const oldest = this.hydrateCache.keys().next().value
      if (oldest !== undefined) this.hydrateCache.delete(oldest)
    }
    this.hydrateCache.set(key, {
      custom: custom.map((t) => structuredClone(t)),
      expiresAt: Date.now() + this.hydrateCacheTtlMs,
    })
  }

  sqlDriverPort(): SqlDriverPort | null {
    return this.sqlDriver
  }

  private resolveWorkspaceId(override?: AgentTemplateScopeOverride): string {
    const scope = currentTenantScope()
    const rawWs =
      (override?.workspaceId ?? '').trim() ||
      scope.workspaceId ||
      (this.workspaceResolver?.() ?? '').trim()
    return normalizeWorkspaceKey(rawWs)
  }

  private resolveAccountId(override?: AgentTemplateScopeOverride): string {
    return (override?.accountId ?? currentAccountId() ?? '').trim()
  }

  private driverFor(workspaceKey: string): SqlDriverPort | null {
    if (!this.sqlDriver) return null
    const rawWs = rawWorkspaceId(workspaceKey)
    if (rawWs && typeof this.sqlDriver.forWorkspace === 'function') {
      return this.sqlDriver.forWorkspace(rawWs)
    }
    return this.sqlDriver
  }

  private workspaceCache(workspaceId: string): Map<string, AgentTemplate> {
    let map = this.cache.get(workspaceId)
    if (!map) {
      map = new Map<string, AgentTemplate>()
      this.cache.set(workspaceId, map)
    }
    return map
  }

  private workspaceQualifiedCache(workspaceId: string): Map<string, AgentTemplate> {
    let map = this.qualifiedCache.get(workspaceId)
    if (!map) {
      map = new Map<string, AgentTemplate>()
      this.qualifiedCache.set(workspaceId, map)
    }
    return map
  }

  private setCached(workspaceId: string, tpl: AgentTemplate) {
    this.workspaceCache(workspaceId).set(tpl.id, structuredClone(tpl))
    if (tpl.viewId) {
      this.workspaceQualifiedCache(workspaceId).set(`${tpl.viewId}::${tpl.id}`, structuredClone(tpl))
    }
  }

  private deleteCached(workspaceId: string, id: string, viewId?: string) {
    this.cache.get(workspaceId)?.delete(id)
    const qMap = this.qualifiedCache.get(workspaceId)
    if (qMap) {
      if (viewId) qMap.delete(`${viewId}::${id}`)
      else {
        for (const k of [...qMap.keys()]) {
          if (k.endsWith(`::${id}`)) qMap.delete(k)
        }
      }
    }
  }

  private async readLegacyCollabTemplatesAsync(workspaceKey: string): Promise<{ keys: string[]; templates: AgentTemplate[] }> {
    const prefix = legacyStoragePrefix(workspaceKey)
    const driver = this.driverFor(workspaceKey)
    if (!driver) return { keys: [], templates: [] }
    try {
      const p = createSqlParams(driver.dialect)
      const pattern = `${prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
      const rows = await queryNativeOrFallback<{ key: string; value: string }>(
        driver,
        `SELECT key, value FROM collab_state WHERE key LIKE ${p.add(pattern)} ESCAPE '\\'`,
        p.params,
      )
      const keys: string[] = []
      const templates: AgentTemplate[] = []
      for (const row of rows) {
        keys.push(row.key)
        try {
          const parsed = JSON.parse(row.value) as unknown
          const tpl = normalizeCustomTemplate(parsed, workspaceKey)
          if (tpl && tpl.workspaceId === workspaceKey) templates.push(tpl)
        } catch {
          /* skip corrupt row */
        }
      }
      return { keys, templates }
    } catch {
      return { keys: [], templates: [] }
    }
  }

  private async deleteLegacyCollabKeysAsync(workspaceKey: string, keys: readonly string[]): Promise<void> {
    if (!keys.length) return
    const driver = this.driverFor(workspaceKey)
    if (!driver) return
    try {
      for (const key of keys) {
        const p = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `DELETE FROM collab_state WHERE key = ${p.add(key)}`,
          p.params,
        )
      }
    } catch {
      /* ignore cleanup error */
    }
  }

  /**
   * Idempotently migrates legacy `collab_state` `agent_template:<ws>:*` records into the workspace's
   * default `/agents` view (`all`) `recordTemplates`. Never overwrites templates already present in
   * any `/agents` view and only removes legacy keys after the view write succeeds.
   */
  async migrateLegacyToViewsAsync(override?: AgentTemplateScopeOverride): Promise<number> {
    if (!this.viewBackend || !this.sqlDriver) return 0
    const workspaceKey = this.resolveWorkspaceId(override)
    if (this.migratedWorkspaces.has(workspaceKey)) return 0
    const inflight = this.inflightMigrations.get(workspaceKey)
    if (inflight) return inflight

    const task = (async () => {
      try {
        const { keys, templates } = await this.readLegacyCollabTemplatesAsync(workspaceKey)
        if (!keys.length) {
          this.migratedWorkspaces.add(workspaceKey)
          return 0
        }
        const wsRaw = rawWorkspaceId(workspaceKey)
        const views = orderViewsDefaultFirst(
          await this.viewBackend!.listAgentViewsAsync({ accountId: '', workspaceId: wsRaw }),
        )
        const targetView = views.find((v) => v.id === DEFAULT_AGENT_TEMPLATES_VIEW_ID) ?? views[0]
        if (!targetView) {
          // Views not initialized yet; retry on next read
          return 0
        }
        const existingIds = new Set<string>()
        for (const v of views) {
          for (const item of parseViewRecordTemplates(v.recordTemplates, { rejectAgentBuiltinIds: true })) {
            existingIds.add(item.id)
          }
        }
        const currentTarget = parseViewRecordTemplates(targetView.recordTemplates, { rejectAgentBuiltinIds: true })
        const toAdd: ViewRecordTemplate[] = []
        for (const legacy of templates) {
          if (existingIds.has(legacy.id) || isBuiltinTemplateId(legacy.id)) continue
          existingIds.add(legacy.id)
          toAdd.push(agentTemplateToViewTemplate(legacy))
        }
        if (toAdd.length > 0) {
          await this.viewBackend!.saveAgentViewTemplatesAsync(
            targetView.id,
            [...currentTarget, ...toAdd],
            { accountId: '', workspaceId: wsRaw, systemMigration: true },
          )
          this.invalidateCache(workspaceKey)
        }
        await this.deleteLegacyCollabKeysAsync(workspaceKey, keys)
        this.migratedWorkspaces.add(workspaceKey)
        return toAdd.length
      } catch {
        // Keep legacy keys intact for retry on failure
        return 0
      } finally {
        this.inflightMigrations.delete(workspaceKey)
      }
    })()

    this.inflightMigrations.set(workspaceKey, task)
    return task
  }

  private async readAllCustomFromBackendAsync(
    workspaceKey: string,
    override?: AgentTemplateScopeOverride,
  ): Promise<AgentTemplate[]> {
    if (this.viewBackend) {
      await this.migrateLegacyToViewsAsync({ workspaceId: workspaceKey })
      const wsRaw = rawWorkspaceId(workspaceKey)
      const accountId = this.resolveAccountId(override)
      const views = orderViewsDefaultFirst(
        await this.viewBackend.listAgentViewsAsync({ accountId, workspaceId: wsRaw }),
      )
      const wantViewId = override?.viewId?.trim()
      const scopedViews = wantViewId ? views.filter((v) => v.id === wantViewId) : views
      const byId = new Map<string, AgentTemplate>()
      const qMap = this.workspaceQualifiedCache(workspaceKey)
      if (!wantViewId) qMap.clear()
      for (const view of scopedViews) {
        const items = parseViewRecordTemplates(view.recordTemplates, { rejectAgentBuiltinIds: true })
        for (const vt of items) {
          const tpl = viewTemplateToAgentTemplate(vt, {
            viewId: view.id,
            viewName: view.name,
            workspaceId: workspaceKey,
          })
          qMap.set(`${view.id}::${tpl.id}`, structuredClone(tpl))
          const prev = byId.get(tpl.id)
          if (!prev) {
            byId.set(tpl.id, tpl)
          }
        }
      }
      return [...byId.values()]
    }

    const legacy = await this.readLegacyCollabTemplatesAsync(workspaceKey)
    if (legacy.templates.length || this.driverFor(workspaceKey)) {
      return legacy.templates
    }
    const prefix = legacyStoragePrefix(workspaceKey)
    const out: AgentTemplate[] = []
    for (const [k, tpl] of this.memory.entries()) {
      if (k.startsWith(prefix)) out.push(structuredClone(tpl))
    }
    return out
  }

  private async readOneCustomFromFallbackAsync(workspaceKey: string, id: string): Promise<AgentTemplate | null> {
    const key = legacyStorageKey(workspaceKey, id)
    const driver = this.driverFor(workspaceKey)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const row = await queryOneNativeOrFallback<{ value: string }>(
          driver,
          `SELECT value FROM collab_state WHERE key = ${p.add(key)}`,
          p.params,
        )
        if (!row) return null
        return normalizeCustomTemplate(JSON.parse(row.value) as unknown, workspaceKey)
      } catch {
        // Fall through to in-memory map
      }
    }
    const hit = this.memory.get(key)
    return hit ? structuredClone(hit) : null
  }

  private async writeOneToFallbackAsync(workspaceKey: string, tpl: AgentTemplate): Promise<void> {
    const key = legacyStorageKey(workspaceKey, tpl.id)
    const driver = this.driverFor(workspaceKey)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `INSERT INTO collab_state (key, value) VALUES (${p.add(key)}, ${p.add(JSON.stringify(tpl))})
           ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`,
          p.params,
        )
        this.setCached(workspaceKey, tpl)
        this.invalidateCache(workspaceKey)
        return
      } catch {
        // Fall through to in-memory map
      }
    }
    this.memory.set(key, structuredClone(tpl))
    this.setCached(workspaceKey, tpl)
    this.invalidateCache(workspaceKey)
  }

  private async deleteOneFromFallbackAsync(workspaceKey: string, id: string): Promise<boolean> {
    const key = legacyStorageKey(workspaceKey, id)
    const driver = this.driverFor(workspaceKey)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const res = await executeNativeOrFallback(
          driver,
          `DELETE FROM collab_state WHERE key = ${p.add(key)}`,
          p.params,
        )
        this.deleteCached(workspaceKey, id)
        this.invalidateCache(workspaceKey)
        return Number(res.changes) > 0
      } catch {
        // Fall through to in-memory map
      }
    }
    this.deleteCached(workspaceKey, id)
    this.invalidateCache(workspaceKey)
    return this.memory.delete(key)
  }

  /** Warm the in-memory workspace cache from view storage so synchronous peek() sees persisted custom templates. */
  async hydrateAsync(override?: AgentTemplateHydrateOptions): Promise<AgentTemplate[]> {
    const workspaceKey = this.resolveWorkspaceId(override)
    const cacheEnabled =
      !override?.force &&
      this.hydrateCacheTtlMs > 0 &&
      process.env.BIU_AGENT_TEMPLATES_CACHE !== '0'
    const cacheKey = this.hydrateCacheKey(workspaceKey, override)

    if (cacheEnabled) {
      const hit = this.hydrateCache.get(cacheKey)
      if (hit && hit.expiresAt > Date.now()) {
        if (!override?.viewId && !this.cache.has(workspaceKey)) {
          const wsMap = new Map<string, AgentTemplate>()
          for (const tpl of hit.custom) wsMap.set(tpl.id, structuredClone(tpl))
          this.cache.set(workspaceKey, wsMap)
        }
        return sortAgentTemplates([
          ...listBuiltinAgentTemplates(),
          ...hit.custom.map((tpl) => structuredClone(tpl)),
        ])
      }
      const pending = this.inflightHydrates.get(cacheKey)
      if (pending) {
        const res = await pending
        return res.map((tpl) => structuredClone(tpl))
      }
    }

    const task = (async () => {
      const custom = await this.readAllCustomFromBackendAsync(workspaceKey, override)
      if (!override?.viewId) {
        const wsMap = new Map<string, AgentTemplate>()
        for (const tpl of custom) {
          wsMap.set(tpl.id, structuredClone(tpl))
        }
        this.cache.set(workspaceKey, wsMap)
      }
      if (cacheEnabled) {
        this.setHydrateCache(cacheKey, custom)
      }
      return sortAgentTemplates([...listBuiltinAgentTemplates(), ...custom])
    })().finally(() => {
      if (this.inflightHydrates.get(cacheKey) === task) {
        this.inflightHydrates.delete(cacheKey)
      }
    })

    if (cacheEnabled) {
      this.inflightHydrates.set(cacheKey, task)
    }
    const result = await task
    return result.map((tpl) => structuredClone(tpl))
  }

  /** Synchronous read from built-in defs + warm workspace cache (no I/O). */
  peek(id: string, override?: AgentTemplateScopeOverride): AgentTemplate | null {
    const raw = String(id ?? '').trim()
    if (!raw) return null
    const qualified = parseQualifiedTemplateRef(raw)
    if (isBuiltinTemplateId(qualified.id)) {
      return buildBuiltinAgentTemplate(qualified.id)
    }
    const clean = cleanTemplateId(qualified.id)
    if (!clean) return null
    const workspaceKey = this.resolveWorkspaceId(override)
    const targetViewId = override?.viewId?.trim() || qualified.viewId
    if (targetViewId) {
      const qHit = this.qualifiedCache.get(workspaceKey)?.get(`${targetViewId}::${clean}`)
      if (qHit) return structuredClone(qHit)
    }
    const cached = this.cache.get(workspaceKey)?.get(clean)
    if (cached && (!targetViewId || !cached.viewId || cached.viewId === targetViewId)) {
      return structuredClone(cached)
    }
    const mem = this.memory.get(legacyStorageKey(workspaceKey, clean))
    return mem ? structuredClone(mem) : null
  }

  /** Synchronous list from built-in defs + warm workspace cache (no I/O). */
  peekAll(override?: AgentTemplateScopeOverride): AgentTemplate[] {
    const workspaceKey = this.resolveWorkspaceId(override)
    const wantViewId = override?.viewId?.trim()
    const byId = new Map<string, AgentTemplate>()
    if (wantViewId) {
      const qMap = this.qualifiedCache.get(workspaceKey)
      if (qMap) {
        for (const tpl of qMap.values()) {
          if (tpl.viewId === wantViewId) byId.set(tpl.id, structuredClone(tpl))
        }
      }
    } else {
      const cached = this.cache.get(workspaceKey)
      if (cached) {
        for (const [id, tpl] of cached.entries()) {
          byId.set(id, structuredClone(tpl))
        }
      } else {
        const prefix = legacyStoragePrefix(workspaceKey)
        for (const [k, tpl] of this.memory.entries()) {
          if (k.startsWith(prefix)) byId.set(tpl.id, structuredClone(tpl))
        }
      }
    }
    return sortAgentTemplates([...listBuiltinAgentTemplates(), ...byId.values()])
  }

  async listAsync(override?: AgentTemplateScopeOverride): Promise<AgentTemplate[]> {
    return this.hydrateAsync(override)
  }

  async getAsync(id: string, override?: AgentTemplateScopeOverride): Promise<AgentTemplate | null> {
    const raw = String(id ?? '').trim()
    if (!raw) return null
    const qualified = parseQualifiedTemplateRef(raw)
    if (isBuiltinTemplateId(qualified.id)) {
      return buildBuiltinAgentTemplate(qualified.id)
    }
    const clean = cleanTemplateId(qualified.id)
    if (!clean) return null
    const workspaceKey = this.resolveWorkspaceId(override)
    const targetViewId = override?.viewId?.trim() || qualified.viewId

    if (this.viewBackend) {
      const all = await this.readAllCustomFromBackendAsync(workspaceKey, {
        ...override,
        ...(targetViewId ? { viewId: targetViewId } : {}),
      })
      const hit = all.find((item) => item.id === clean) ?? null
      if (hit) {
        this.setCached(workspaceKey, hit)
      } else if (!targetViewId) {
        this.deleteCached(workspaceKey, clean)
      }
      return hit
    }

    const found = await this.readOneCustomFromFallbackAsync(workspaceKey, clean)
    if (found) {
      this.setCached(workspaceKey, found)
    } else {
      this.deleteCached(workspaceKey, clean)
    }
    return found
  }

  async createAsync(
    input: CreateAgentTemplateInput,
    override?: AgentTemplateScopeOverride,
  ): Promise<AgentTemplate> {
    const workspaceKey = this.resolveWorkspaceId(override)
    const title = String(input.title ?? '').trim().slice(0, 80)
    if (!title) {
      throw httpError(400, 'template title is required')
    }

    if (this.viewBackend) {
      await this.migrateLegacyToViewsAsync({ workspaceId: workspaceKey })
      const wsRaw = rawWorkspaceId(workspaceKey)
      const accountId = this.resolveAccountId(override)
      const views = orderViewsDefaultFirst(
        await this.viewBackend.listAgentViewsAsync({ accountId, workspaceId: wsRaw }),
      )
      const requestedViewId = override?.viewId?.trim()
      const targetView = requestedViewId
        ? views.find((v) => v.id === requestedViewId)
        : (views.find((v) => v.id === DEFAULT_AGENT_TEMPLATES_VIEW_ID) ?? views[0])
      if (!targetView) {
        throw httpError(404, `unknown view: /views/agents::${requestedViewId || DEFAULT_AGENT_TEMPLATES_VIEW_ID}`)
      }
      const existing = parseViewRecordTemplates(targetView.recordTemplates, { rejectAgentBuiltinIds: true })
      const existingIds = new Set(existing.map((item) => item.id))

      let id = ''
      if (input.id !== undefined && String(input.id).trim()) {
        const rawId = String(input.id).trim()
        if (isBuiltinTemplateId(rawId)) {
          throw httpError(400, `template id "${rawId}" is reserved for a built-in template`)
        }
        id = cleanTemplateId(rawId)
        if (!id) throw httpError(400, `invalid template id: "${rawId}"`)
        if (existingIds.has(id)) throw httpError(400, `template already exists: ${id}`)
      } else {
        id = `tpl_${allocateRecordId()}`
        for (let tries = 0; tries < 8 && existingIds.has(id); tries += 1) {
          id = `tpl_${allocateRecordId()}`
        }
      }

      const now = this.nextTs()
      const tpl: AgentTemplate = {
        id,
        workspaceId: workspaceKey,
        viewId: targetView.id,
        viewName: targetView.name,
        title,
        emoji: typeof input.emoji === 'string' ? input.emoji.trim().slice(0, 32) : '',
        description: typeof input.description === 'string' ? input.description.trim().slice(0, 500) : '',
        builtin: false,
        baseMode: normalizeAgentMode(input.baseMode, 'standard'),
        tools: normalizeStringList(input.tools, 128),
        extraTools: normalizeStringList(input.extraTools, 128),
        skills: normalizeStringList(input.skills, 64),
        runtime: normalizeRuntime(input.runtime),
        provider: normalizeProvider(input.provider),
        model: typeof input.model === 'string' ? input.model.trim().slice(0, 256) : '',
        acpCommand: typeof input.acpCommand === 'string' ? input.acpCommand.trim().slice(0, 512) : '',
        acpModel: typeof input.acpModel === 'string' ? input.acpModel.trim().slice(0, 256) : '',
        acpConfigOptions: normalizeAcpConfigOptionsString(input.acpConfigOptions),
        systemPrompt: typeof input.systemPrompt === 'string' ? input.systemPrompt.slice(0, 64_000) : '',
        createdAt: now,
        updatedAt: now,
      }
      const nextList = [...existing, agentTemplateToViewTemplate(tpl)]
      try {
        await this.viewBackend.saveAgentViewTemplatesAsync(targetView.id, nextList, {
          accountId,
          workspaceId: wsRaw,
        })
      } catch (err) {
        throw mapViewMutationError(err)
      }
      this.setCached(workspaceKey, tpl)
      this.invalidateCache(workspaceKey)
      return structuredClone(tpl)
    }

    let id = ''
    if (input.id !== undefined && String(input.id).trim()) {
      const rawId = String(input.id).trim()
      if (isBuiltinTemplateId(rawId)) {
        throw httpError(400, `template id "${rawId}" is reserved for a built-in template`)
      }
      id = cleanTemplateId(rawId)
      if (!id) {
        throw httpError(400, `invalid template id: "${rawId}"`)
      }
      const existing = await this.readOneCustomFromFallbackAsync(workspaceKey, id)
      if (existing) {
        throw httpError(400, `template already exists: ${id}`)
      }
    } else {
      id = `tpl_${allocateRecordId()}`
      for (let tries = 0; tries < 8; tries += 1) {
        const exists = await this.readOneCustomFromFallbackAsync(workspaceKey, id)
        if (!exists) break
        id = `tpl_${allocateRecordId()}`
      }
    }

    const now = this.nextTs()
    const tpl: AgentTemplate = {
      id,
      workspaceId: workspaceKey,
      viewId: override?.viewId?.trim() || DEFAULT_AGENT_TEMPLATES_VIEW_ID,
      title,
      emoji: typeof input.emoji === 'string' ? input.emoji.trim().slice(0, 32) : '',
      description: typeof input.description === 'string' ? input.description.trim().slice(0, 500) : '',
      builtin: false,
      baseMode: normalizeAgentMode(input.baseMode, 'standard'),
      tools: normalizeStringList(input.tools, 128),
      extraTools: normalizeStringList(input.extraTools, 128),
      skills: normalizeStringList(input.skills, 64),
      runtime: normalizeRuntime(input.runtime),
      provider: normalizeProvider(input.provider),
      model: typeof input.model === 'string' ? input.model.trim().slice(0, 256) : '',
      acpCommand: typeof input.acpCommand === 'string' ? input.acpCommand.trim().slice(0, 512) : '',
      acpModel: typeof input.acpModel === 'string' ? input.acpModel.trim().slice(0, 256) : '',
      acpConfigOptions: normalizeAcpConfigOptionsString(input.acpConfigOptions),
      systemPrompt: typeof input.systemPrompt === 'string' ? input.systemPrompt.slice(0, 64_000) : '',
      createdAt: now,
      updatedAt: now,
    }

    await this.writeOneToFallbackAsync(workspaceKey, tpl)
    return structuredClone(tpl)
  }

  private applyPatchToTemplate(current: AgentTemplate, patch: UpdateAgentTemplateInput): AgentTemplate {
    const next: AgentTemplate = { ...current, builtin: false }
    if (patch.title !== undefined) {
      const trimmed = String(patch.title ?? '').trim().slice(0, 80)
      if (!trimmed) throw httpError(400, 'template title cannot be empty')
      next.title = trimmed
    }
    if (patch.emoji !== undefined) {
      next.emoji = patch.emoji === null ? '' : String(patch.emoji).trim().slice(0, 32)
    }
    if (patch.description !== undefined) {
      next.description = patch.description === null ? '' : String(patch.description).trim().slice(0, 500)
    }
    if (patch.baseMode !== undefined) {
      next.baseMode = normalizeAgentMode(patch.baseMode, current.baseMode)
    }
    if (patch.tools !== undefined) {
      next.tools = patch.tools === null ? [] : normalizeStringList(patch.tools, 128)
    }
    if (patch.extraTools !== undefined) {
      next.extraTools = patch.extraTools === null ? [] : normalizeStringList(patch.extraTools, 128)
    }
    if (patch.skills !== undefined) {
      next.skills = patch.skills === null ? [] : normalizeStringList(patch.skills, 64)
    }
    if (patch.runtime !== undefined) {
      next.runtime = patch.runtime === null ? '' : normalizeRuntime(patch.runtime)
    }
    if (patch.provider !== undefined) {
      next.provider = patch.provider === null ? '' : normalizeProvider(patch.provider)
    }
    if (patch.model !== undefined) {
      next.model = patch.model === null ? '' : String(patch.model).trim().slice(0, 256)
    }
    if (patch.acpCommand !== undefined) {
      next.acpCommand = patch.acpCommand === null ? '' : String(patch.acpCommand).trim().slice(0, 512)
    }
    if (patch.acpModel !== undefined) {
      next.acpModel = patch.acpModel === null ? '' : String(patch.acpModel).trim().slice(0, 256)
    }
    if (patch.acpConfigOptions !== undefined) {
      next.acpConfigOptions = patch.acpConfigOptions === null ? '' : normalizeAcpConfigOptionsString(patch.acpConfigOptions)
    }
    if (patch.systemPrompt !== undefined) {
      next.systemPrompt = patch.systemPrompt === null ? '' : String(patch.systemPrompt).slice(0, 64_000)
    }
    next.updatedAt = this.nextTs()
    return next
  }

  async updateAsync(
    id: string,
    patch: UpdateAgentTemplateInput,
    override?: AgentTemplateScopeOverride,
  ): Promise<AgentTemplate> {
    const rawId = String(id ?? '').trim()
    if (!rawId) throw httpError(404, `unknown template: ${id}`)
    const qualified = parseQualifiedTemplateRef(rawId)
    if (isBuiltinTemplateId(qualified.id)) {
      throw httpError(403, `built-in template "${qualified.id}" is read-only and cannot be modified`)
    }
    const clean = cleanTemplateId(qualified.id)
    if (!clean) throw httpError(404, `unknown template: ${id}`)
    const workspaceKey = this.resolveWorkspaceId(override)

    if (this.viewBackend) {
      await this.migrateLegacyToViewsAsync({ workspaceId: workspaceKey })
      const wsRaw = rawWorkspaceId(workspaceKey)
      const accountId = this.resolveAccountId(override)
      const views = orderViewsDefaultFirst(
        await this.viewBackend.listAgentViewsAsync({ accountId, workspaceId: wsRaw }),
      )
      const targetViewId = override?.viewId?.trim() || qualified.viewId
      const searchViews = targetViewId ? views.filter((v) => v.id === targetViewId) : views
      for (const view of searchViews) {
        const items = parseViewRecordTemplates(view.recordTemplates, { rejectAgentBuiltinIds: true })
        const idx = items.findIndex((item) => item.id === clean)
        if (idx < 0) continue
        const current = viewTemplateToAgentTemplate(items[idx]!, {
          viewId: view.id,
          viewName: view.name,
          workspaceId: workspaceKey,
        })
        const next = this.applyPatchToTemplate(current, patch)
        const nextList = items.slice()
        nextList[idx] = agentTemplateToViewTemplate(next)
        try {
          await this.viewBackend.saveAgentViewTemplatesAsync(view.id, nextList, {
            accountId,
            workspaceId: wsRaw,
          })
        } catch (err) {
          throw mapViewMutationError(err)
        }
        this.setCached(workspaceKey, next)
        this.invalidateCache(workspaceKey)
        return structuredClone(next)
      }
      throw httpError(404, `unknown template: ${clean}`)
    }

    const current = await this.readOneCustomFromFallbackAsync(workspaceKey, clean)
    if (!current) {
      throw httpError(404, `unknown template: ${clean}`)
    }
    const next = this.applyPatchToTemplate(current, patch)
    await this.writeOneToFallbackAsync(workspaceKey, next)
    return structuredClone(next)
  }

  async removeAsync(id: string, override?: AgentTemplateScopeOverride): Promise<boolean> {
    const rawId = String(id ?? '').trim()
    if (!rawId) throw httpError(404, `unknown template: ${id}`)
    const qualified = parseQualifiedTemplateRef(rawId)
    if (isBuiltinTemplateId(qualified.id)) {
      throw httpError(403, `built-in template "${qualified.id}" is read-only and cannot be deleted`)
    }
    const clean = cleanTemplateId(qualified.id)
    if (!clean) throw httpError(404, `unknown template: ${id}`)
    const workspaceKey = this.resolveWorkspaceId(override)

    if (this.viewBackend) {
      await this.migrateLegacyToViewsAsync({ workspaceId: workspaceKey })
      const wsRaw = rawWorkspaceId(workspaceKey)
      const accountId = this.resolveAccountId(override)
      const views = orderViewsDefaultFirst(
        await this.viewBackend.listAgentViewsAsync({ accountId, workspaceId: wsRaw }),
      )
      const targetViewId = override?.viewId?.trim() || qualified.viewId
      const searchViews = targetViewId ? views.filter((v) => v.id === targetViewId) : views
      for (const view of searchViews) {
        const items = parseViewRecordTemplates(view.recordTemplates, { rejectAgentBuiltinIds: true })
        const nextList = items.filter((item) => item.id !== clean)
        if (nextList.length === items.length) continue
        try {
          await this.viewBackend.saveAgentViewTemplatesAsync(view.id, nextList, {
            accountId,
            workspaceId: wsRaw,
          })
        } catch (err) {
          throw mapViewMutationError(err)
        }
        this.deleteCached(workspaceKey, clean, view.id)
        this.invalidateCache(workspaceKey)
        return true
      }
      throw httpError(404, `unknown template: ${clean}`)
    }

    const current = await this.readOneCustomFromFallbackAsync(workspaceKey, clean)
    if (!current) {
      throw httpError(404, `unknown template: ${clean}`)
    }
    return this.deleteOneFromFallbackAsync(workspaceKey, clean)
  }

  async duplicateAsync(
    id: string,
    opts?: { title?: string; id?: string } & AgentTemplateScopeOverride,
  ): Promise<AgentTemplate> {
    const src = await this.getAsync(id, opts)
    if (!src) {
      throw httpError(404, `unknown template: ${id}`)
    }
    const title = opts?.title?.trim() || `${src.title} 副本`
    return this.createAsync(
      {
        ...(opts?.id ? { id: opts.id } : {}),
        title,
        emoji: src.emoji,
        description: src.description,
        baseMode: src.baseMode,
        tools: [...src.tools],
        extraTools: [...src.extraTools],
        skills: [...src.skills],
        runtime: src.runtime,
        provider: src.provider,
        model: src.model,
        acpCommand: src.acpCommand,
        acpModel: src.acpModel,
        acpConfigOptions: src.acpConfigOptions,
        systemPrompt: src.systemPrompt,
      },
      {
        ...opts,
        viewId: opts?.viewId || src.viewId || DEFAULT_AGENT_TEMPLATES_VIEW_ID,
      },
    )
  }

  async purgeWorkspaceAsync(workspaceId: string): Promise<void> {
    const ws = normalizeWorkspaceKey(workspaceId)
    const prefix = legacyStoragePrefix(ws)
    this.cache.delete(ws)
    this.qualifiedCache.delete(ws)
    this.invalidateCache(ws)
    this.migratedWorkspaces.delete(ws)
    for (const key of [...this.memory.keys()]) {
      if (key.startsWith(prefix)) this.memory.delete(key)
    }
    const driver = this.driverFor(ws)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const pattern = `${prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
        await executeNativeOrFallback(
          driver,
          `DELETE FROM collab_state WHERE key LIKE ${p.add(pattern)} ESCAPE '\\'`,
          p.params,
        )
      } catch {
        /* ignore */
      }
    }
  }

  dispose() {
    const prev = this.sqlDriver
    const owned = this.ownsDriver
    this.sqlDriver = null
    this.ownsDriver = false
    this.viewBackend = null
    this.memory.clear()
    this.cache.clear()
    this.qualifiedCache.clear()
    this.hydrateCache.clear()
    this.inflightHydrates.clear()
    this.migratedWorkspaces.clear()
    this.inflightMigrations.clear()
    if (prev && owned) {
      void prev.close().catch(() => undefined)
    }
  }
}
