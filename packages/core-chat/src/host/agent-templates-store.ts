import { allocateRecordId } from '@biu/type-file-system'
import { currentPromptLocale, currentTenantScope } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import {
  FILE_TOOL_NAMES,
  MINIMAL_TOOL_NAMES,
  normalizeAgentMode,
  type AgentToolMode,
} from '@biu/host-tools'

const KEY_PREFIX = 'agent_template:'

export const BUILTIN_AGENT_TEMPLATE_IDS = ['minimal', 'file', 'standard', 'plan'] as const
export type BuiltinAgentTemplateId = (typeof BUILTIN_AGENT_TEMPLATE_IDS)[number]

export type AgentTemplateRuntime = '' | 'native' | 'acp'
export type AgentTemplateProvider = '' | 'deepseek' | 'openai' | 'anthropic'

export interface AgentTemplate {
  id: string
  workspaceId?: string
  title: string
  emoji: string
  description: string
  builtin: boolean
  baseMode: AgentToolMode
  tools: string[]
  extraTools: string[]
  skills: string[]
  runtime: AgentTemplateRuntime
  provider: AgentTemplateProvider
  model: string
  acpCommand: string
  acpModel: string
  acpConfigOptions: string
  systemPrompt: string
  createdAt: number
  updatedAt: number
}

export interface AgentTemplateScopeOverride {
  workspaceId?: string
}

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

const BUILTIN_ID_SET = new Set<string>(BUILTIN_AGENT_TEMPLATE_IDS)

export function isBuiltinTemplateId(id: unknown): id is BuiltinAgentTemplateId {
  return typeof id === 'string' && BUILTIN_ID_SET.has(id.trim())
}

function httpError(status: number, message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number }
  err.status = status
  return err
}

function normalizeWorkspaceKey(workspaceId: string | undefined): string {
  return String(workspaceId ?? '').trim() || 'default'
}

function storageKey(workspaceId: string, id: string): string {
  return `${KEY_PREFIX}${normalizeWorkspaceKey(workspaceId)}:${id}`
}

function storagePrefix(workspaceId: string): string {
  return `${KEY_PREFIX}${normalizeWorkspaceKey(workspaceId)}:`
}

function cleanTemplateId(raw: unknown): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  return /^[a-zA-Z0-9_-]{1,128}$/.test(trimmed) ? trimmed : ''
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

export function parseTemplateAcpConfigOptions(raw: unknown): Record<string, string> | undefined {
  if (raw == null || raw === '') return undefined
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    try {
      obj = JSON.parse(trimmed) as unknown
    } catch {
      return undefined
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = String(k).trim()
    const val = typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim()
    if (!key || !val || key.length > 64 || val.length > 256) continue
    out[key] = val
    if (Object.keys(out).length >= 16) break
  }
  return Object.keys(out).length ? out : undefined
}

function normalizeAcpConfigOptionsString(raw: unknown): string {
  const parsed = parseTemplateAcpConfigOptions(raw)
  return parsed ? JSON.stringify(parsed) : ''
}

const BUILTIN_TEMPLATE_DEFS: ReadonlyArray<{
  id: BuiltinAgentTemplateId
  titleZh: string
  titleEn: string
  emoji: string
  descriptionZh: string
  descriptionEn: string
  baseMode: AgentToolMode
  tools: readonly string[]
}> = [
  {
    id: 'minimal',
    titleZh: '极简',
    titleEn: 'Minimal',
    emoji: '⚡',
    descriptionZh: '只开放 bash 和文件编辑。上下文更省，适合改一小段、少打扰。',
    descriptionEn: 'Only exposes bash and file editing for minimal context overhead.',
    baseMode: 'minimal',
    tools: [...MINIMAL_TOOL_NAMES],
  },
  {
    id: 'file',
    titleZh: '数据',
    titleEn: 'Data',
    emoji: '🗃️',
    descriptionZh: '只开放 BIU 数据表的 db 工具，用来查表、改记录。',
    descriptionEn: 'Only exposes BIU database tools for querying and editing records.',
    baseMode: 'file',
    tools: [...FILE_TOOL_NAMES],
  },
  {
    id: 'standard',
    titleZh: '标准',
    titleEn: 'Standard',
    emoji: '✨',
    descriptionZh: '内置 Agent 工具和已安装商店插件全开。',
    descriptionEn: 'Enables all built-in agent tools and installed store plugins.',
    baseMode: 'standard',
    tools: [],
  },
  {
    id: 'plan',
    titleZh: '计划',
    titleEn: 'Plan',
    emoji: '🧭',
    descriptionZh: '只读规划模式，禁止写入。',
    descriptionEn: 'Read-only planning mode; all write operations are blocked.',
    baseMode: 'plan',
    tools: [],
  },
]

const BUILTIN_ORDER = new Map<string, number>(BUILTIN_AGENT_TEMPLATE_IDS.map((id, idx) => [id, idx]))

export function buildBuiltinAgentTemplate(
  id: BuiltinAgentTemplateId,
  locale?: string | null,
): AgentTemplate {
  const def = BUILTIN_TEMPLATE_DEFS.find((item) => item.id === id) ?? BUILTIN_TEMPLATE_DEFS[2]!
  const isEn = (locale ?? currentPromptLocale()) === 'en-US'
  return {
    id: def.id,
    title: isEn ? def.titleEn : def.titleZh,
    emoji: def.emoji,
    description: isEn ? def.descriptionEn : def.descriptionZh,
    builtin: true,
    baseMode: def.baseMode,
    tools: [...def.tools],
    extraTools: [],
    skills: [],
    runtime: '',
    provider: '',
    model: '',
    acpCommand: '',
    acpModel: '',
    acpConfigOptions: '',
    systemPrompt: '',
    createdAt: 0,
    updatedAt: 0,
  }
}

export function listBuiltinAgentTemplates(locale?: string | null): AgentTemplate[] {
  return BUILTIN_AGENT_TEMPLATE_IDS.map((id) => buildBuiltinAgentTemplate(id, locale))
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

function sortTemplates(items: AgentTemplate[]): AgentTemplate[] {
  return items.sort((a, b) => {
    const orderA = BUILTIN_ORDER.get(a.id)
    const orderB = BUILTIN_ORDER.get(b.id)
    if (orderA !== undefined && orderB !== undefined) return orderA - orderB
    if (orderA !== undefined) return -1
    if (orderB !== undefined) return 1
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return a.id.localeCompare(b.id)
  })
}

export class AgentTemplatesStore {
  private sqlDriver: SqlDriverPort | null = null
  private ownsDriver = false
  private workspaceResolver: (() => string) | null = null
  /** In-memory storage fallback when no SqlDriverPort is attached (or collab_state is absent). */
  private memory = new Map<string, AgentTemplate>()
  /** Per-workspace warm cache for synchronous peek() / peekAll() access. */
  private cache = new Map<string, Map<string, AgentTemplate>>()
  private hydratedWorkspaces = new Set<string>()
  private lastTs = 0

  constructor(driver?: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    if (driver) {
      this.attachSqlDriver(driver, opts)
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
    this.hydratedWorkspaces.clear()
    if (prev && owned) {
      void prev.close().catch(() => undefined)
    }
    return this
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

  private driverFor(workspaceId: string): SqlDriverPort | null {
    if (!this.sqlDriver) return null
    const rawWs = workspaceId === 'default' ? '' : workspaceId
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

  private setCached(workspaceId: string, tpl: AgentTemplate) {
    this.workspaceCache(workspaceId).set(tpl.id, structuredClone(tpl))
  }

  private deleteCached(workspaceId: string, id: string) {
    this.cache.get(workspaceId)?.delete(id)
  }

  private async readAllCustomFromStorageAsync(workspaceId: string): Promise<AgentTemplate[]> {
    const prefix = storagePrefix(workspaceId)
    const driver = this.driverFor(workspaceId)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const pattern = `${prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
        const rows = await queryNativeOrFallback<{ key: string; value: string }>(
          driver,
          `SELECT key, value FROM collab_state WHERE key LIKE ${p.add(pattern)} ESCAPE '\\'`,
          p.params,
        )
        const out: AgentTemplate[] = []
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.value) as unknown
            const tpl = normalizeCustomTemplate(parsed, workspaceId)
            if (tpl && tpl.workspaceId === workspaceId) out.push(tpl)
          } catch {
            /* skip corrupt row */
          }
        }
        return out
      } catch {
        // Fall through to in-memory map if collab_state is unavailable in minimal test drivers
      }
    }
    const out: AgentTemplate[] = []
    for (const [k, tpl] of this.memory.entries()) {
      if (k.startsWith(prefix)) out.push(structuredClone(tpl))
    }
    return out
  }

  private async readOneCustomFromStorageAsync(workspaceId: string, id: string): Promise<AgentTemplate | null> {
    const key = storageKey(workspaceId, id)
    const driver = this.driverFor(workspaceId)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const row = await queryOneNativeOrFallback<{ value: string }>(
          driver,
          `SELECT value FROM collab_state WHERE key = ${p.add(key)}`,
          p.params,
        )
        if (!row) return null
        return normalizeCustomTemplate(JSON.parse(row.value) as unknown, workspaceId)
      } catch {
        // Fall through to in-memory map
      }
    }
    const hit = this.memory.get(key)
    return hit ? structuredClone(hit) : null
  }

  private async writeOneToStorageAsync(workspaceId: string, tpl: AgentTemplate): Promise<void> {
    const key = storageKey(workspaceId, tpl.id)
    const driver = this.driverFor(workspaceId)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `INSERT INTO collab_state (key, value) VALUES (${p.add(key)}, ${p.add(JSON.stringify(tpl))})
           ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`,
          p.params,
        )
        this.setCached(workspaceId, tpl)
        return
      } catch {
        // Fall through to in-memory map
      }
    }
    this.memory.set(key, structuredClone(tpl))
    this.setCached(workspaceId, tpl)
  }

  private async deleteOneFromStorageAsync(workspaceId: string, id: string): Promise<boolean> {
    const key = storageKey(workspaceId, id)
    const driver = this.driverFor(workspaceId)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const res = await executeNativeOrFallback(
          driver,
          `DELETE FROM collab_state WHERE key = ${p.add(key)}`,
          p.params,
        )
        this.deleteCached(workspaceId, id)
        return Number(res.changes) > 0
      } catch {
        // Fall through to in-memory map
      }
    }
    this.deleteCached(workspaceId, id)
    return this.memory.delete(key)
  }

  /** Warm the in-memory workspace cache from storage so synchronous peek() sees persisted custom templates. */
  async hydrateAsync(override?: AgentTemplateScopeOverride): Promise<AgentTemplate[]> {
    const workspaceId = this.resolveWorkspaceId(override)
    const custom = await this.readAllCustomFromStorageAsync(workspaceId)
    const wsMap = new Map<string, AgentTemplate>()
    for (const tpl of custom) {
      wsMap.set(tpl.id, structuredClone(tpl))
    }
    this.cache.set(workspaceId, wsMap)
    this.hydratedWorkspaces.add(workspaceId)
    return sortTemplates([...listBuiltinAgentTemplates(), ...custom])
  }

  /** Synchronous read from built-in defs + warm workspace cache (no I/O). */
  peek(id: string, override?: AgentTemplateScopeOverride): AgentTemplate | null {
    const raw = String(id ?? '').trim()
    if (!raw) return null
    if (isBuiltinTemplateId(raw)) {
      return buildBuiltinAgentTemplate(raw)
    }
    const clean = cleanTemplateId(raw)
    if (!clean) return null
    const workspaceId = this.resolveWorkspaceId(override)
    const cached = this.cache.get(workspaceId)?.get(clean)
    if (cached) return structuredClone(cached)
    const mem = this.memory.get(storageKey(workspaceId, clean))
    return mem ? structuredClone(mem) : null
  }

  /** Synchronous list from built-in defs + warm workspace cache (no I/O). */
  peekAll(override?: AgentTemplateScopeOverride): AgentTemplate[] {
    const workspaceId = this.resolveWorkspaceId(override)
    const byId = new Map<string, AgentTemplate>()
    const cached = this.cache.get(workspaceId)
    if (cached) {
      for (const [id, tpl] of cached.entries()) {
        byId.set(id, structuredClone(tpl))
      }
    } else {
      const prefix = storagePrefix(workspaceId)
      for (const [k, tpl] of this.memory.entries()) {
        if (k.startsWith(prefix)) byId.set(tpl.id, structuredClone(tpl))
      }
    }
    return sortTemplates([...listBuiltinAgentTemplates(), ...byId.values()])
  }

  async listAsync(override?: AgentTemplateScopeOverride): Promise<AgentTemplate[]> {
    return this.hydrateAsync(override)
  }

  async getAsync(id: string, override?: AgentTemplateScopeOverride): Promise<AgentTemplate | null> {
    const raw = String(id ?? '').trim()
    if (!raw) return null
    if (isBuiltinTemplateId(raw)) {
      return buildBuiltinAgentTemplate(raw)
    }
    const clean = cleanTemplateId(raw)
    if (!clean) return null
    const workspaceId = this.resolveWorkspaceId(override)
    const found = await this.readOneCustomFromStorageAsync(workspaceId, clean)
    if (found) {
      this.setCached(workspaceId, found)
    } else {
      this.deleteCached(workspaceId, clean)
    }
    return found
  }

  async createAsync(
    input: CreateAgentTemplateInput,
    override?: AgentTemplateScopeOverride,
  ): Promise<AgentTemplate> {
    const workspaceId = this.resolveWorkspaceId(override)
    const title = String(input.title ?? '').trim().slice(0, 80)
    if (!title) {
      throw httpError(400, 'template title is required')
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
      const existing = await this.readOneCustomFromStorageAsync(workspaceId, id)
      if (existing) {
        throw httpError(400, `template already exists: ${id}`)
      }
    } else {
      id = `tpl_${allocateRecordId()}`
      for (let tries = 0; tries < 8; tries += 1) {
        const exists = await this.readOneCustomFromStorageAsync(workspaceId, id)
        if (!exists) break
        id = `tpl_${allocateRecordId()}`
      }
    }

    const now = this.nextTs()
    const tpl: AgentTemplate = {
      id,
      workspaceId,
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

    await this.writeOneToStorageAsync(workspaceId, tpl)
    return structuredClone(tpl)
  }

  async updateAsync(
    id: string,
    patch: UpdateAgentTemplateInput,
    override?: AgentTemplateScopeOverride,
  ): Promise<AgentTemplate> {
    const rawId = String(id ?? '').trim()
    if (!rawId) throw httpError(404, `unknown record: /agent-templates/${id}`)
    if (isBuiltinTemplateId(rawId)) {
      throw httpError(403, `built-in template "${rawId}" is read-only and cannot be modified`)
    }
    const clean = cleanTemplateId(rawId)
    if (!clean) throw httpError(404, `unknown record: /agent-templates/${id}`)
    const workspaceId = this.resolveWorkspaceId(override)
    const current = await this.readOneCustomFromStorageAsync(workspaceId, clean)
    if (!current) {
      throw httpError(404, `unknown record: /agent-templates/${clean}`)
    }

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

    await this.writeOneToStorageAsync(workspaceId, next)
    return structuredClone(next)
  }

  async removeAsync(id: string, override?: AgentTemplateScopeOverride): Promise<boolean> {
    const rawId = String(id ?? '').trim()
    if (!rawId) throw httpError(404, `unknown record: /agent-templates/${id}`)
    if (isBuiltinTemplateId(rawId)) {
      throw httpError(403, `built-in template "${rawId}" is read-only and cannot be deleted`)
    }
    const clean = cleanTemplateId(rawId)
    if (!clean) throw httpError(404, `unknown record: /agent-templates/${id}`)
    const workspaceId = this.resolveWorkspaceId(override)
    const current = await this.readOneCustomFromStorageAsync(workspaceId, clean)
    if (!current) {
      throw httpError(404, `unknown record: /agent-templates/${clean}`)
    }
    return this.deleteOneFromStorageAsync(workspaceId, clean)
  }

  async duplicateAsync(
    id: string,
    opts?: { title?: string; id?: string } & AgentTemplateScopeOverride,
  ): Promise<AgentTemplate> {
    const src = await this.getAsync(id, opts)
    if (!src) {
      throw httpError(404, `unknown record: /agent-templates/${id}`)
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
      opts,
    )
  }

  async purgeWorkspaceAsync(workspaceId: string): Promise<void> {
    const ws = normalizeWorkspaceKey(workspaceId)
    const prefix = storagePrefix(ws)
    this.cache.delete(ws)
    this.hydratedWorkspaces.delete(ws)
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
    this.memory.clear()
    this.cache.clear()
    this.hydratedWorkspaces.clear()
    if (prev && owned) {
      void prev.close().catch(() => undefined)
    }
  }
}
