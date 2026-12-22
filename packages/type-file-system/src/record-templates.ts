export type ViewTemplateBaseMode = 'minimal' | 'file' | 'plan' | 'standard'
export type ViewTemplateRuntime = '' | 'native' | 'acp'
export type ViewTemplateProvider = '' | 'deepseek' | 'openai' | 'anthropic'

export const BUILTIN_AGENT_VIEW_TEMPLATE_IDS = ['minimal', 'file', 'standard', 'plan'] as const
export type BuiltinAgentViewTemplateId = (typeof BUILTIN_AGENT_VIEW_TEMPLATE_IDS)[number]

const BUILTIN_AGENT_ID_SET = new Set<string>(BUILTIN_AGENT_VIEW_TEMPLATE_IDS)

export function isBuiltinAgentViewTemplateId(id: unknown): id is BuiltinAgentViewTemplateId {
  return typeof id === 'string' && BUILTIN_AGENT_ID_SET.has(id.trim())
}

/** Agent-specific configuration stored inside a view's record template (`/views/agents::<viewId>`). */
export interface ViewRecordTemplateAgentConfig {
  baseMode: ViewTemplateBaseMode
  tools: string[]
  extraTools: string[]
  skills: string[]
  runtime: ViewTemplateRuntime
  provider: ViewTemplateProvider
  model: string
  acpCommand: string
  acpModel: string
  acpConfigOptions: string
}

/**
 * Generic view-owned record template (`SavedView.recordTemplates`).
 * - Generic fields (`id`, `title`, `emoji`, `description`, `defaults`, `body`) work across tables (`/pages`, `/tasks`, `/agents`, ...).
 * - `agent` carries agent-specific execution/tool/skill defaults for `/agents` views.
 * - `builtin: true` is used only in read/display projections for globally read-only official templates; never persisted in view storage.
 */
export interface ViewRecordTemplate {
  id: string
  title: string
  emoji?: string
  description?: string
  builtin?: boolean
  /** Generic default field values for future table templates (e.g. `/pages`, `/tasks`). */
  defaults?: Record<string, unknown>
  /** Default Markdown body (or `systemPrompt` for `/agents` templates). */
  body?: string
  /** Agent-specific template settings for `/agents` views. */
  agent?: ViewRecordTemplateAgentConfig
  createdAt?: number
  updatedAt?: number
}

const VALID_BASE_MODES = new Set<ViewTemplateBaseMode>(['minimal', 'file', 'plan', 'standard'])

export function normalizeViewTemplateId(raw: unknown): string {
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

function normalizeBaseMode(raw: unknown, fallback: ViewTemplateBaseMode = 'standard'): ViewTemplateBaseMode {
  return typeof raw === 'string' && VALID_BASE_MODES.has(raw as ViewTemplateBaseMode)
    ? (raw as ViewTemplateBaseMode)
    : fallback
}

function normalizeRuntime(raw: unknown): ViewTemplateRuntime {
  return raw === 'native' || raw === 'acp' ? raw : ''
}

function normalizeProvider(raw: unknown): ViewTemplateProvider {
  return raw === 'deepseek' || raw === 'openai' || raw === 'anthropic' ? raw : ''
}

export function parseViewTemplateAcpConfigOptions(raw: unknown): Record<string, string> | undefined {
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
  const parsed = parseViewTemplateAcpConfigOptions(raw)
  return parsed ? JSON.stringify(parsed) : ''
}

function hasAnyAgentFields(rec: Record<string, unknown>): boolean {
  if (rec.agent && typeof rec.agent === 'object' && !Array.isArray(rec.agent)) return true
  return (
    'baseMode' in rec ||
    'tools' in rec ||
    'extraTools' in rec ||
    'skills' in rec ||
    'runtime' in rec ||
    'provider' in rec ||
    'model' in rec ||
    'acpCommand' in rec ||
    'acpModel' in rec ||
    'acpConfigOptions' in rec ||
    'systemPrompt' in rec
  )
}

function normalizeAgentConfig(raw: Record<string, unknown>): ViewRecordTemplateAgentConfig {
  const src =
    raw.agent && typeof raw.agent === 'object' && !Array.isArray(raw.agent)
      ? (raw.agent as Record<string, unknown>)
      : raw
  return {
    baseMode: normalizeBaseMode(src.baseMode, 'standard'),
    tools: normalizeStringList(src.tools, 128),
    extraTools: normalizeStringList(src.extraTools, 128),
    skills: normalizeStringList(src.skills, 64),
    runtime: normalizeRuntime(src.runtime),
    provider: normalizeProvider(src.provider),
    model: typeof src.model === 'string' ? src.model.trim().slice(0, 256) : '',
    acpCommand: typeof src.acpCommand === 'string' ? src.acpCommand.trim().slice(0, 512) : '',
    acpModel: typeof src.acpModel === 'string' ? src.acpModel.trim().slice(0, 256) : '',
    acpConfigOptions: normalizeAcpConfigOptionsString(src.acpConfigOptions),
  }
}

function normalizeDefaults(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k).trim()
    if (!key || v === undefined) continue
    out[key] = v
  }
  return Object.keys(out).length ? out : undefined
}

export function normalizeViewRecordTemplate(
  raw: unknown,
  opts?: { allowBuiltin?: boolean; rejectAgentBuiltinIds?: boolean },
): ViewRecordTemplate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (!opts?.allowBuiltin && rec.builtin === true) return null
  const id = normalizeViewTemplateId(rec.id)
  if (!id) return null
  if (opts?.rejectAgentBuiltinIds && !opts?.allowBuiltin && isBuiltinAgentViewTemplateId(id)) return null
  const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 80) : ''
  if (!title) return null
  const emoji = typeof rec.emoji === 'string' ? rec.emoji.trim().slice(0, 32) : ''
  const description = typeof rec.description === 'string' ? rec.description.trim().slice(0, 500) : ''
  const rawBody =
    typeof rec.body === 'string'
      ? rec.body
      : typeof rec.systemPrompt === 'string'
        ? rec.systemPrompt
        : ''
  const body = rawBody ? rawBody.slice(0, 64_000) : ''
  const defaults = normalizeDefaults(rec.defaults)
  const agent = hasAnyAgentFields(rec) ? normalizeAgentConfig(rec) : undefined
  const createdAt =
    typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) && rec.createdAt > 0
      ? rec.createdAt
      : undefined
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
      ? rec.updatedAt
      : createdAt
  return {
    id,
    title,
    ...(emoji ? { emoji } : {}),
    ...(description ? { description } : {}),
    ...(opts?.allowBuiltin && rec.builtin === true ? { builtin: true } : {}),
    ...(defaults ? { defaults } : {}),
    ...(body ? { body } : {}),
    ...(agent ? { agent } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

export function parseViewRecordTemplates(
  raw: unknown,
  opts?: { allowBuiltin?: boolean; rejectAgentBuiltinIds?: boolean },
): ViewRecordTemplate[] {
  let list: unknown = raw
  if (typeof raw === 'string' && raw.trim()) {
    try {
      list = JSON.parse(raw) as unknown
    } catch {
      return []
    }
  }
  if (!Array.isArray(list)) return []
  const out: ViewRecordTemplate[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const normalized = normalizeViewRecordTemplate(item, opts)
    if (!normalized || seen.has(normalized.id)) continue
    seen.add(normalized.id)
    out.push(normalized)
  }
  return out
}

/** Detects whether a raw template payload attempts to inject or modify a reserved agent built-in template. */
export function findReservedAgentBuiltinTemplateIds(raw: unknown): string[] {
  let list: unknown = raw
  if (typeof raw === 'string' && raw.trim()) {
    try {
      list = JSON.parse(raw) as unknown
    } catch {
      return []
    }
  }
  if (!Array.isArray(list)) return []
  const found: string[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = String(rec.id ?? '').trim()
    if (rec.builtin === true || isBuiltinAgentViewTemplateId(id)) {
      found.push(id || '(builtin)')
    }
  }
  return [...new Set(found)]
}
