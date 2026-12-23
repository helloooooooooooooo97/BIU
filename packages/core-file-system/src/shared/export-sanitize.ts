import { BIU_ARCHIVE_LIMITS } from '@biu/types/archive'
import type { SessionConfig, SessionEvent, SessionProject } from '@biu/types/session'

const REDACTED = '[REDACTED]'
const REDACTED_PRIVATE_KEY = '[REDACTED PRIVATE KEY]'

/** Pure-function secret redaction regexes applied across text, tool arguments, tool results, and config prompts. */
const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replace: string | ((...args: string[]) => string) }> = [
  // PEM private keys
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: REDACTED_PRIVATE_KEY,
  },
  // BIU_TOKEN=... or BIU_TOKEN: ...
  {
    pattern: /\b(BIU_TOKEN\s*[:=]\s*)["']?[^\s"';,]+["']?/gi,
    replace: `$1${REDACTED}`,
  },
  // Authorization: Bearer <token>
  {
    pattern: /(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi,
    replace: `$1${REDACTED}`,
  },
  // Signed query parameters: ?sig=..., &token=..., &access_token=...
  {
    pattern: /([?&](?:sig|token|access_token)=)[^&\s"'<>]+/gi,
    replace: `$1${REDACTED}`,
  },
  // Generic sensitive ENV assignments (e.g. OPENAI_API_KEY=..., DB_PASSWORD=..., MY_SECRET_KEY=...)
  {
    pattern: /\b([A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD|AUTH_TOKEN)\s*=\s*)["']?[^\s"';,]+["']?/gi,
    replace: `$1${REDACTED}`,
  },
  // Vendor key prefixes: Anthropic, OpenAI, Google, GitHub, Slack, AWS
  {
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replace: REDACTED,
  },
  {
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    replace: REDACTED,
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replace: REDACTED,
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
    replace: REDACTED,
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: REDACTED,
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
    replace: REDACTED,
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: REDACTED,
  },
]

export function sanitizeSecretText(text: string): string {
  if (!text) return text
  let next = text
  for (const rule of SECRET_PATTERNS) {
    next = next.replace(rule.pattern, rule.replace as string)
  }
  return next
}

function isAbsoluteHostPath(value: string): boolean {
  const s = value.trim()
  return s.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\')
}

function pathBasename(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(slash + 1) : normalized
}

/** Strip host absolute `path` fields from `<pick>{...}</pick>` blocks, keeping label/title and basename. */
export function sanitizePickTags(text: string): string {
  if (!text || !text.includes('<pick>')) return text
  return text.replace(/<pick>([\s\S]*?)<\/pick>/g, (full, rawJson: string) => {
    try {
      const parsed = JSON.parse(rawJson) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return full
      const rec = { ...(parsed as Record<string, unknown>) }
      if (typeof rec.path === 'string' && isAbsoluteHostPath(rec.path)) {
        const base = pathBasename(rec.path)
        if (!rec.label && base) rec.label = base
        if (!rec.title && base) rec.title = base
        delete rec.path
      }
      return `<pick>${JSON.stringify(rec).replace(/</g, '\\u003c')}</pick>`
    } catch {
      return full
    }
  })
}

export function sanitizeSessionProjectHint(
  project?: Partial<SessionProject> | null,
): { name: string; branch?: string } | null {
  if (!project || typeof project !== 'object') return null
  const name = typeof project.name === 'string' ? project.name.trim() : ''
  const branch = typeof project.branch === 'string' ? project.branch.trim() : ''
  if (!name && !branch) return null
  return {
    name: name || 'project',
    ...(branch ? { branch } : {}),
  }
}

function sanitizeAcpConfig(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const acp = raw as Record<string, unknown>
  const rawCommand = typeof acp.command === 'string' ? acp.command.trim() : ''
  if (!rawCommand) return undefined
  const command = isAbsoluteHostPath(rawCommand) ? pathBasename(rawCommand) : rawCommand
  if (!command) return undefined
  const out: Record<string, unknown> = { command }
  if (typeof acp.preset === 'string' && acp.preset.trim()) {
    out.preset = acp.preset.trim().slice(0, 64)
  }
  if (Array.isArray(acp.args)) {
    const args = acp.args
      .map((item) => sanitizeSecretText(String(item ?? '').trim()))
      .filter((item) => item.length > 0)
      .slice(0, 64)
    if (args.length) out.args = args
  }
  if (typeof acp.model === 'string' && acp.model.trim()) {
    out.model = acp.model.trim().slice(0, 256)
  }
  if (acp.configOptions && typeof acp.configOptions === 'object' && !Array.isArray(acp.configOptions)) {
    const configOptions: Record<string, string> = {}
    for (const [k, v] of Object.entries(acp.configOptions as Record<string, unknown>)) {
      const key = String(k).trim()
      const val = typeof v === 'string' ? sanitizeSecretText(v.trim()) : ''
      if (!key || !val) continue
      configOptions[key] = val
    }
    if (Object.keys(configOptions).length) out.configOptions = configOptions
  }
  // Explicitly NEVER copy env, remoteSessionId, syncedEventSeq
  return out
}

function sanitizeGoal(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const g = raw as Record<string, unknown>
  const id = typeof g.id === 'string' ? g.id.trim() : ''
  const objective = typeof g.objective === 'string' ? sanitizeSecretText(g.objective.trim()) : ''
  const status = g.status
  if (!id || !objective) return undefined
  if (status !== 'pursuing' && status !== 'paused' && status !== 'achieved' && status !== 'blocked') return undefined
  const turns = typeof g.turns === 'number' && Number.isFinite(g.turns) ? Math.max(0, Math.floor(g.turns)) : 0
  const summary = typeof g.summary === 'string' && g.summary.trim() ? sanitizeSecretText(g.summary.trim()) : undefined
  return { id, objective, status, turns, ...(summary ? { summary } : {}) }
}

/**
 * Strict allowlist sanitizer for SessionConfig (used on BOTH export and import for defense in depth).
 * Drops acp.env, acp.remoteSessionId, acp.syncedEventSeq, acpRemoteSessions, inspector, dependsOn, handoffTriggeredFrom, etc.
 */
export function sanitizeSessionConfig(raw?: Partial<SessionConfig> | Record<string, unknown> | null): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const src = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}

  if (typeof src.title === 'string' && src.title.trim()) out.title = src.title.trim()
  if (src.runtime === 'native' || src.runtime === 'acp') out.runtime = src.runtime
  if (src.provider === 'deepseek' || src.provider === 'openai' || src.provider === 'anthropic') out.provider = src.provider
  if (typeof src.model === 'string' && src.model.trim()) out.model = src.model.trim()
  if (typeof src.systemPrompt === 'string' && src.systemPrompt.trim()) {
    out.systemPrompt = sanitizeSecretText(src.systemPrompt)
  }
  if (src.agentMode === 'standard' || src.agentMode === 'minimal' || src.agentMode === 'file' || src.agentMode === 'plan') {
    out.agentMode = src.agentMode
  }
  const goal = sanitizeGoal(src.goal)
  if (goal) out.goal = goal
  if (Array.isArray(src.extraTools)) {
    const extraTools = src.extraTools.map((item) => String(item ?? '').trim()).filter(Boolean)
    if (extraTools.length) out.extraTools = extraTools
  }
  if (typeof src.emoji === 'string' && src.emoji.trim()) out.emoji = src.emoji.trim()
  if (src.tag && typeof src.tag === 'object' && !Array.isArray(src.tag)) {
    const rec = src.tag as Record<string, unknown>
    const tags = Array.isArray(rec.tags) ? rec.tags.map((item) => String(item ?? '').trim()).filter(Boolean) : []
    const values: Record<string, Record<string, unknown>> = {}
    if (rec.values && typeof rec.values === 'object' && !Array.isArray(rec.values)) {
      for (const [k, v] of Object.entries(rec.values as Record<string, unknown>)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) values[k] = { ...(v as Record<string, unknown>) }
      }
    }
    if (tags.length || Object.keys(values).length) out.tag = { tags, values }
  }
  if (typeof src.createdAt === 'number' && Number.isFinite(src.createdAt) && src.createdAt > 0) {
    out.createdAt = src.createdAt
  }
  if (src.locale === 'zh-CN' || src.locale === 'en-US') out.locale = src.locale
  if (typeof src.maxSteps === 'number' && Number.isFinite(src.maxSteps) && src.maxSteps > 0) {
    out.maxSteps = Math.floor(src.maxSteps)
  }
  if (
    typeof src.autoCompactInputTokens === 'number' &&
    Number.isFinite(src.autoCompactInputTokens) &&
    src.autoCompactInputTokens > 0
  ) {
    out.autoCompactInputTokens = Math.floor(src.autoCompactInputTokens)
  }
  if (typeof src.pipelineTitle === 'string' && src.pipelineTitle.trim()) {
    out.pipelineTitle = src.pipelineTitle.trim()
  }
  if (typeof src.pipelinePrompt === 'string' && src.pipelinePrompt.trim()) {
    out.pipelinePrompt = sanitizeSecretText(src.pipelinePrompt)
  }
  if (src.handoffMode === 'manual' || src.handoffMode === 'auto') {
    out.handoffMode = src.handoffMode
  }

  const acp = sanitizeAcpConfig(src.acp)
  if (acp) out.acp = acp

  return out
}

const INTERNAL_MEDIA_URL_RE = /\/api\/(?:agents\/[^/?#\s"')<>]+\/artifacts\/[^/?#\s"')<>]+|(?:db|page|doc)\/file\/[^/?#\s"')<>]+)/g

function truncateToolDetailPreservingUrls(detail: string): { detail: string; truncated: boolean } {
  const maxChars = BIU_ARCHIVE_LIMITS.defaultToolOutputMaxChars
  if (detail.length <= maxChars) return { detail, truncated: false }
  const head = detail.slice(0, BIU_ARCHIVE_LIMITS.defaultToolOutputHeadChars)
  const tail = detail.slice(-BIU_ARCHIVE_LIMITS.defaultToolOutputTailChars)
  const omitted = detail.slice(
    BIU_ARCHIVE_LIMITS.defaultToolOutputHeadChars,
    detail.length - BIU_ARCHIVE_LIMITS.defaultToolOutputTailChars,
  )
  const omittedBytes = new TextEncoder().encode(omitted).byteLength

  // Preserve any internal media / artifact URLs that appeared inside the omitted middle slice
  const alreadyPresent = new Set<string>()
  for (const m of head.matchAll(INTERNAL_MEDIA_URL_RE)) alreadyPresent.add(m[0])
  for (const m of tail.matchAll(INTERNAL_MEDIA_URL_RE)) alreadyPresent.add(m[0])
  const preservedUrls: string[] = []
  for (const m of omitted.matchAll(INTERNAL_MEDIA_URL_RE)) {
    const url = m[0]
    if (!alreadyPresent.has(url)) {
      alreadyPresent.add(url)
      preservedUrls.push(url)
    }
  }
  const urlNote = preservedUrls.length ? `\n[保留媒体链接: ${preservedUrls.join(', ')}]` : ''
  const marker = `\n... [已精简省略 ${omittedBytes} 字节；导出时开启「包含工具完整原始输出」可保留全文] ...${urlNote}\n`
  return {
    detail: `${head}${marker}${tail}`,
    truncated: true,
  }
}

export interface SanitizeEventsResult {
  events: SessionEvent[]
  truncatedTools: number
}

/**
 * Sanitize agent session events for export:
 * - Always strips `liveContext`, `images[].path`, `<pick>` host absolute paths, and redacts secrets.
 * - When `includeRawToolOutput` is false (default): drops redundant streaming partials/chunks when final events exist,
 *   and truncates `tool/result.detail` > 2048 chars while preserving referenced internal artifact/file URLs.
 */
export function sanitizeSessionEventsForExport(
  events: readonly SessionEvent[],
  opts: { includeRawToolOutput?: boolean } = {},
): SanitizeEventsResult {
  const includeRaw = opts.includeRawToolOutput === true
  const finalToolCallIds = new Set<string>()
  const finalToolResultIds = new Set<string>()
  let hasAssistantMessage = false
  if (!includeRaw) {
    for (const ev of events) {
      if (ev.type === 'assistant/message') hasAssistantMessage = true
      if (ev.type === 'tool/call' && !ev.partial && ev.id) finalToolCallIds.add(ev.id)
      if (ev.type === 'tool/result' && !ev.partial && ev.id) finalToolResultIds.add(ev.id)
    }
  }

  const out: SessionEvent[] = []
  let truncatedTools = 0

  for (const ev of events) {
    if (!includeRaw) {
      if (ev.type === 'assistant/chunk' && hasAssistantMessage) continue
      if (ev.type === 'tool/call' && ev.partial && ev.id && finalToolCallIds.has(ev.id)) continue
      if (ev.type === 'tool/result' && ev.partial && ev.id && finalToolResultIds.has(ev.id)) continue
    }

    switch (ev.type) {
      case 'system/prompt':
      case 'system/compact': {
        out.push({
          ...ev,
          text: sanitizeSecretText(ev.text),
        })
        break
      }
      case 'user/message': {
        const cleanText = sanitizeSecretText(sanitizePickTags(ev.text))
        const cleanImages = Array.isArray(ev.images)
          ? ev.images.map((img) => ({
              name: img.name,
              mime: img.mime,
              url: sanitizeSecretText(img.url),
            }))
          : undefined
        const next: SessionEvent = {
          seq: ev.seq,
          ts: ev.ts,
          type: 'user/message',
          kind: ev.kind,
          text: cleanText,
          ...(ev.sender ? { sender: ev.sender } : {}),
          ...(cleanImages?.length ? { images: cleanImages } : {}),
        }
        out.push(next)
        break
      }
      case 'assistant/message': {
        const next: SessionEvent = {
          ...ev,
          text: sanitizeSecretText(ev.text),
          ...(Array.isArray(ev.tool_calls)
            ? {
                tool_calls: ev.tool_calls.map((tc) => ({
                  ...tc,
                  arguments: sanitizeSecretText(tc.arguments),
                })),
              }
            : {}),
        }
        out.push(next)
        break
      }
      case 'assistant/chunk': {
        out.push({
          ...ev,
          text: sanitizeSecretText(ev.text),
        })
        break
      }
      case 'tool/call': {
        out.push({
          ...ev,
          arguments: sanitizeSecretText(ev.arguments),
          ...(typeof ev.argumentsDelta === 'string'
            ? { argumentsDelta: sanitizeSecretText(ev.argumentsDelta) }
            : {}),
        })
        break
      }
      case 'tool/result': {
        const sanitizedDetail = sanitizeSecretText(ev.detail)
        let finalDetail = sanitizedDetail
        if (!includeRaw) {
          const res = truncateToolDetailPreservingUrls(sanitizedDetail)
          finalDetail = res.detail
          if (res.truncated) truncatedTools += 1
        }
        out.push({
          ...ev,
          detail: finalDetail,
          ...(typeof ev.detailDelta === 'string'
            ? { detailDelta: sanitizeSecretText(ev.detailDelta) }
            : {}),
        })
        break
      }
      default: {
        out.push({ ...ev })
        break
      }
    }
  }

  return {
    events: out.map((ev, idx) => ({ ...ev, seq: idx })),
    truncatedTools,
  }
}

/** Generate a flat, collision-free, safe single-segment asset filename preserving extension. */
export function safeArchiveAssetName(originalName: string, used: Set<string>, fallbackExt = '.bin'): string {
  const baseRaw = pathBasename(String(originalName ?? '').trim())
  const cleaned = baseRaw.replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^\.+/, '') || `asset${fallbackExt}`
  const dot = cleaned.lastIndexOf('.')
  const hasExt = dot > 0 && dot < cleaned.length - 1
  const ext = hasExt ? cleaned.slice(dot) : fallbackExt
  const rawStem = hasExt ? cleaned.slice(0, dot) : cleaned
  const stem = rawStem.slice(0, 96) || 'asset'

  let candidate = `${stem}${ext}`
  let counter = 1
  while (used.has(candidate.toLowerCase())) {
    candidate = `${stem}-${counter}${ext}`
    counter += 1
  }
  used.add(candidate.toLowerCase())
  return candidate
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Single-pass replacement of all keys in `replacements` (longest keys first, preventing chained double-rewrites). */
export function rewriteUrlsInText(text: string, replacements: ReadonlyMap<string, string>): string {
  if (!text || replacements.size === 0) return text
  const keys = [...replacements.keys()].filter((k) => k && replacements.get(k) !== k).sort((a, b) => b.length - a.length)
  if (keys.length === 0) return text
  const pattern = new RegExp(keys.map(escapeRegExp).join('|'), 'g')
  return text.replace(pattern, (matched) => replacements.get(matched) ?? matched)
}

/** Recursively rewrite URLs across arbitrary JSON-compatible structures (EditorDoc, banner, views, events). */
export function rewriteUrlsInValue<T>(value: T, replacements: ReadonlyMap<string, string>): T {
  if (value == null || replacements.size === 0) return value
  if (typeof value === 'string') {
    const direct = replacements.get(value)
    if (direct !== undefined) return direct as unknown as T
    return rewriteUrlsInText(value, replacements) as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteUrlsInValue(item, replacements)) as unknown as T
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewriteUrlsInValue(v, replacements)
    }
    return out as T
  }
  return value
}

export function sanitizeDownloadStem(title: string, fallback = 'export'): string {
  const cleaned = String(title ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return cleaned || fallback
}

export function buildAttachmentContentDisposition(filename: string): string {
  const safe = String(filename ?? 'export').replace(/[\r\n"]/g, '')
  const dot = safe.lastIndexOf('.')
  const ext = dot > 0 ? safe.slice(dot) : ''
  const ascii = /^[\x20-\x7e]+$/.test(safe) ? safe : `export${ext}`
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`
}
