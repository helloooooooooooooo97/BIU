export type AutomationScope = 'personal' | 'workspace'

export type AutomationStatus =
  | 'enabled'
  | 'disabled'
  | 'paused_view_missing'
  | 'paused_auth_revoked'
  | 'paused_circuit_broken'

export type AutomationConditionMode = 'independent' | 'view_ref'

export type AutomationTriggerType =
  | 'record.created'
  | 'record.updated'
  | 'record.deleted'
  | 'record.restored'
  | 'webhook.received'
  | 'schedule.cron'

export type FieldTransitionOp =
  | 'any_change'
  | 'changed_to'
  | 'changed_from'
  | 'tag_added'
  | 'tag_removed'

export type FieldTransitionRule = {
  field: string
  op: FieldTransitionOp
  value?: string
}

export type WebhookAuthMode = 'token_only' | 'hmac_sha256' | 'bearer_header'
export type WebhookSignaturePreset = 'biu' | 'github' | 'feishu' | 'custom'
export type WebhookIngestMode = 'passthrough' | 'create_record' | 'upsert_record'

export type AutomationTrigger =
  | {
      type: 'record.created'
      ignoreBatchImport?: boolean
    }
  | {
      type: 'record.updated'
      watchFields?: string[]
      transition?: FieldTransitionRule
      onlyWhenMatchedChanged?: boolean
      includeContent?: boolean
    }
  | {
      type: 'record.deleted'
      mode?: 'trash' | 'purge' | 'any'
    }
  | {
      type: 'record.restored'
    }
  | {
      type: 'webhook.received'
      authMode?: WebhookAuthMode
      signaturePreset?: WebhookSignaturePreset
      headerName?: string
      ingestMode?: WebhookIngestMode
      upsertKeyField?: string
      fieldMapping?: Record<string, string>
      bodyTemplate?: string
    }
  | {
      type: 'schedule.cron'
      cron: string
      timezone?: string
      mode?: 'once' | 'per_matching_record'
      maxRecords?: number
    }

export type AutomationActionType =
  | 'agent.send'
  | 'agent.spawn'
  | 'webhook.post'
  | 'record.update'
  | 'record.create'
  | 'notice.send'

export type OutboundWebhookHeader = {
  key: string
  value: string
  secret?: boolean
}

export type AutomationAction =
  | {
      id: string
      type: 'agent.send'
      targetAgentId: string
      promptTemplate: string
      busyPolicy?: 'queue' | 'skip_if_busy'
    }
  | {
      id: string
      type: 'agent.spawn'
      templateRef?: string
      titleTemplate: string
      promptTemplate: string
      parentAgentId?: string
      recordScope?: 'personal' | 'workspace'
    }
  | {
      id: string
      type: 'webhook.post'
      url: string
      method?: 'POST' | 'PUT'
      headers?: OutboundWebhookHeader[]
      bodyTemplate?: string
      signingSecret?: string
      timeoutMs?: number
      allowPrivateUrl?: boolean
    }
  | {
      id: string
      type: 'record.update'
      patch: Record<string, unknown>
    }
  | {
      id: string
      type: 'record.create'
      targetCollection: string
      fields: Record<string, unknown>
      bodyTemplate?: string
      recordScope?: 'personal' | 'workspace'
    }
  | {
      id: string
      type: 'notice.send'
      recipientMode?: 'creator' | 'record_owner' | 'specific_accounts'
      accountIds?: string[]
      titleTemplate: string
      bodyTemplate?: string
      hrefTemplate?: string
      toast?: boolean
    }

export type AutomationWebhookInfoView = {
  id: string
  url: string
  token: string
  authMode: WebhookAuthMode
  signaturePreset: WebhookSignaturePreset
  hasSecret: boolean
  secretPreview?: string
  lastUsedAt: number
}

export type AutomationRuleView = {
  id: string
  workspaceId: string
  collectionPath: string
  name: string
  description: string
  scope: AutomationScope
  status: AutomationStatus
  conditionMode: AutomationConditionMode
  scopeViewId: string
  triggerType: AutomationTriggerType
  trigger: AutomationTrigger
  conditionTree: Record<string, unknown>
  actions: AutomationAction[]
  cooldownSec: number
  createdBy: string
  runAsAccountId: string
  lastRunAt: number
  lastRunStatus: string
  consecutiveErrors: number
  revision: number
  createdAt: number
  updatedAt: number
  canManage: boolean
  webhook?: AutomationWebhookInfoView
}

export type AutomationRunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'partial_failed'
  | 'failed'
  | 'dead_letter'
  | 'skipped_loop'
  | 'skipped_cooldown'
  | 'skipped_condition'

export type AutomationStepStatus = 'running' | 'succeeded' | 'retrying' | 'failed' | 'dead_letter'

export type AutomationStepLogView = {
  id: string
  runId: string
  stepIndex: number
  actionType: AutomationActionType | string
  status: AutomationStepStatus
  attempt: number
  nextRetryAt: number
  input: Record<string, unknown>
  output: Record<string, unknown>
  errorMessage: string
  durationMs: number
  createdAt: number
}

export type AutomationRunView = {
  id: string
  automationId: string
  workspaceId: string
  collectionPath: string
  triggerType: AutomationTriggerType | string
  triggerRecordId: string
  triggerPayload: Record<string, unknown>
  causeRootEventId: string
  causeDepth: number
  status: AutomationRunStatus
  errorMessage: string
  durationMs: number
  startedAt: number
  finishedAt: number
  steps?: AutomationStepLogView[]
}

export const AUTOMATION_TRIGGER_TYPES: readonly AutomationTriggerType[] = [
  'record.created',
  'record.updated',
  'record.deleted',
  'record.restored',
  'webhook.received',
  'schedule.cron',
] as const

export const AUTOMATION_ACTION_TYPES: readonly AutomationActionType[] = [
  'agent.send',
  'agent.spawn',
  'webhook.post',
  'record.update',
  'record.create',
  'notice.send',
] as const

export const MAX_AUTOMATION_ACTIONS = 8
export const MAX_AUTOMATION_DEPTH = 3

const UNSUPPORTED_AUTOMATION_COLLECTIONS = new Set<string>(['/', '/trash', '/views', '/notices', '/data'])

export function normalizeAutomationCollectionPath(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed || trimmed === '/') return '/'
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.replace(/\/+$/, '') || '/'
}

export function isAutomationSupportedCollection(collectionPath: string): boolean {
  const normalized = normalizeAutomationCollectionPath(collectionPath)
  if (!normalized || normalized === '/') return false
  return !UNSUPPORTED_AUTOMATION_COLLECTIONS.has(normalized)
}

export function normalizeAutomationScope(raw: unknown): AutomationScope {
  return raw === 'workspace' ? 'workspace' : 'personal'
}

export function normalizeAutomationStatus(raw: unknown): AutomationStatus {
  if (
    raw === 'enabled' ||
    raw === 'disabled' ||
    raw === 'paused_view_missing' ||
    raw === 'paused_auth_revoked' ||
    raw === 'paused_circuit_broken'
  ) {
    return raw
  }
  return 'enabled'
}

export function normalizeAutomationConditionMode(raw: unknown): AutomationConditionMode {
  return raw === 'view_ref' ? 'view_ref' : 'independent'
}

export function normalizeAutomationTrigger(raw: unknown): AutomationTrigger {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const type = String(obj.type ?? 'record.created').trim() as AutomationTriggerType
  switch (type) {
    case 'record.updated': {
      const watchFields = Array.isArray(obj.watchFields)
        ? [...new Set(obj.watchFields.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 32)
        : undefined
      let transition: FieldTransitionRule | undefined
      if (obj.transition && typeof obj.transition === 'object' && !Array.isArray(obj.transition)) {
        const t = obj.transition as Record<string, unknown>
        const field = String(t.field ?? '').trim()
        const op = String(t.op ?? 'any_change').trim() as FieldTransitionOp
        if (
          field &&
          (op === 'any_change' ||
            op === 'changed_to' ||
            op === 'changed_from' ||
            op === 'tag_added' ||
            op === 'tag_removed')
        ) {
          transition = {
            field,
            op,
            ...(t.value !== undefined && t.value !== null ? { value: String(t.value) } : {}),
          }
        }
      }
      return {
        type: 'record.updated',
        ...(watchFields?.length ? { watchFields } : {}),
        ...(transition ? { transition } : {}),
        onlyWhenMatchedChanged: obj.onlyWhenMatchedChanged !== false,
        ...(obj.includeContent === true ? { includeContent: true } : {}),
      }
    }
    case 'record.deleted': {
      const mode = obj.mode === 'trash' || obj.mode === 'purge' ? obj.mode : 'any'
      return { type: 'record.deleted', mode }
    }
    case 'record.restored':
      return { type: 'record.restored' }
    case 'webhook.received': {
      const authMode: WebhookAuthMode =
        obj.authMode === 'hmac_sha256' || obj.authMode === 'bearer_header' ? obj.authMode : 'token_only'
      const signaturePreset: WebhookSignaturePreset =
        obj.signaturePreset === 'github' || obj.signaturePreset === 'feishu' || obj.signaturePreset === 'custom'
          ? obj.signaturePreset
          : 'biu'
      const ingestMode: WebhookIngestMode =
        obj.ingestMode === 'create_record' || obj.ingestMode === 'upsert_record' ? obj.ingestMode : 'passthrough'
      const fieldMapping: Record<string, string> = {}
      if (obj.fieldMapping && typeof obj.fieldMapping === 'object' && !Array.isArray(obj.fieldMapping)) {
        for (const [k, v] of Object.entries(obj.fieldMapping as Record<string, unknown>)) {
          const key = String(k).trim()
          if (!key || v == null) continue
          fieldMapping[key] = String(v)
          if (Object.keys(fieldMapping).length >= 32) break
        }
      }
      return {
        type: 'webhook.received',
        authMode,
        signaturePreset,
        ...(typeof obj.headerName === 'string' && obj.headerName.trim()
          ? { headerName: obj.headerName.trim().slice(0, 64) }
          : {}),
        ingestMode,
        ...(typeof obj.upsertKeyField === 'string' && obj.upsertKeyField.trim()
          ? { upsertKeyField: obj.upsertKeyField.trim().slice(0, 128) }
          : {}),
        ...(Object.keys(fieldMapping).length ? { fieldMapping } : {}),
        ...(typeof obj.bodyTemplate === 'string' && obj.bodyTemplate
          ? { bodyTemplate: obj.bodyTemplate.slice(0, 32_000) }
          : {}),
      }
    }
    case 'schedule.cron': {
      const cron = typeof obj.cron === 'string' && obj.cron.trim() ? obj.cron.trim().slice(0, 64) : '0 9 * * *'
      const timezone =
        typeof obj.timezone === 'string' && obj.timezone.trim() ? obj.timezone.trim().slice(0, 64) : 'Asia/Shanghai'
      const mode = obj.mode === 'per_matching_record' ? 'per_matching_record' : 'once'
      const rawMax = Number(obj.maxRecords)
      const maxRecords = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(200, Math.floor(rawMax)) : 50
      return { type: 'schedule.cron', cron, timezone, mode, maxRecords }
    }
    case 'record.created':
    default:
      return {
        type: 'record.created',
        ...(obj.ignoreBatchImport === true ? { ignoreBatchImport: true } : {}),
      }
  }
}

export function normalizeAutomationActions(raw: unknown): AutomationAction[] {
  if (!Array.isArray(raw)) return []
  const out: AutomationAction[] = []
  for (let i = 0; i < raw.length && out.length < MAX_AUTOMATION_ACTIONS; i += 1) {
    const item = raw[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = String(rec.id ?? '').trim() || `act_${i + 1}`
    const type = String(rec.type ?? '').trim() as AutomationActionType
    if (type === 'agent.send') {
      const targetAgentId = String(rec.targetAgentId ?? '').trim().slice(0, 128)
      const promptTemplate = String(rec.promptTemplate ?? '').slice(0, 32_000)
      if (!targetAgentId || !promptTemplate.trim()) continue
      out.push({
        id,
        type,
        targetAgentId,
        promptTemplate,
        busyPolicy: rec.busyPolicy === 'skip_if_busy' ? 'skip_if_busy' : 'queue',
      })
    } else if (type === 'agent.spawn') {
      const titleTemplate = String(rec.titleTemplate ?? '').trim().slice(0, 200) || '自动化任务：{{record.title}}'
      const promptTemplate = String(rec.promptTemplate ?? '').slice(0, 32_000)
      if (!promptTemplate.trim()) continue
      const templateRef = typeof rec.templateRef === 'string' ? rec.templateRef.trim().slice(0, 256) : ''
      const parentAgentId = typeof rec.parentAgentId === 'string' ? rec.parentAgentId.trim().slice(0, 128) : ''
      out.push({
        id,
        type,
        ...(templateRef ? { templateRef } : {}),
        titleTemplate,
        promptTemplate,
        ...(parentAgentId ? { parentAgentId } : {}),
        recordScope: rec.recordScope === 'workspace' ? 'workspace' : 'personal',
      })
    } else if (type === 'webhook.post') {
      const url = String(rec.url ?? '').trim().slice(0, 2048)
      if (!url) continue
      const headers: OutboundWebhookHeader[] = []
      if (Array.isArray(rec.headers)) {
        for (const h of rec.headers) {
          if (!h || typeof h !== 'object' || Array.isArray(h)) continue
          const hr = h as Record<string, unknown>
          const key = String(hr.key ?? '').trim().slice(0, 128)
          if (!key) continue
          headers.push({
            key,
            value: String(hr.value ?? '').slice(0, 2048),
            ...(hr.secret === true ? { secret: true } : {}),
          })
          if (headers.length >= 20) break
        }
      }
      const timeoutMs =
        typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs)
          ? Math.max(1000, Math.min(30_000, Math.floor(rec.timeoutMs)))
          : 10_000
      out.push({
        id,
        type,
        url,
        method: rec.method === 'PUT' ? 'PUT' : 'POST',
        ...(headers.length ? { headers } : {}),
        ...(typeof rec.bodyTemplate === 'string' && rec.bodyTemplate
          ? { bodyTemplate: rec.bodyTemplate.slice(0, 64_000) }
          : {}),
        ...(typeof rec.signingSecret === 'string' && rec.signingSecret
          ? { signingSecret: rec.signingSecret.slice(0, 512) }
          : {}),
        timeoutMs,
        ...(rec.allowPrivateUrl === true ? { allowPrivateUrl: true } : {}),
      })
    } else if (type === 'record.update') {
      if (!rec.patch || typeof rec.patch !== 'object' || Array.isArray(rec.patch)) continue
      const patch: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(rec.patch as Record<string, unknown>)) {
        const key = String(k).trim()
        if (!key || v === undefined) continue
        patch[key] = v
      }
      if (!Object.keys(patch).length) continue
      out.push({ id, type, patch })
    } else if (type === 'record.create') {
      const targetCollection = normalizeAutomationCollectionPath(String(rec.targetCollection ?? ''))
      if (!isAutomationSupportedCollection(targetCollection)) continue
      const fields: Record<string, unknown> = {}
      if (rec.fields && typeof rec.fields === 'object' && !Array.isArray(rec.fields)) {
        for (const [k, v] of Object.entries(rec.fields as Record<string, unknown>)) {
          const key = String(k).trim()
          if (!key || v === undefined) continue
          fields[key] = v
        }
      }
      out.push({
        id,
        type,
        targetCollection,
        fields,
        ...(typeof rec.bodyTemplate === 'string' && rec.bodyTemplate
          ? { bodyTemplate: rec.bodyTemplate.slice(0, 64_000) }
          : {}),
        recordScope: rec.recordScope === 'workspace' ? 'workspace' : 'personal',
      })
    } else if (type === 'notice.send') {
      const titleTemplate = String(rec.titleTemplate ?? '').trim().slice(0, 200)
      if (!titleTemplate) continue
      const recipientMode =
        rec.recipientMode === 'record_owner' || rec.recipientMode === 'specific_accounts'
          ? rec.recipientMode
          : 'creator'
      const accountIds = Array.isArray(rec.accountIds)
        ? [...new Set(rec.accountIds.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 32)
        : undefined
      out.push({
        id,
        type,
        recipientMode,
        ...(accountIds?.length ? { accountIds } : {}),
        titleTemplate,
        ...(typeof rec.bodyTemplate === 'string' && rec.bodyTemplate
          ? { bodyTemplate: rec.bodyTemplate.slice(0, 2000) }
          : {}),
        ...(typeof rec.hrefTemplate === 'string' && rec.hrefTemplate
          ? { hrefTemplate: rec.hrefTemplate.slice(0, 512) }
          : {}),
        ...(rec.toast === true ? { toast: true } : {}),
      })
    }
  }
  return out
}

const TEMPLATE_TOKEN_RE = /\{\{\s*([a-zA-Z0-9_.:-]+)\s*\}\}/g

export function resolveTemplatePath(context: Record<string, unknown>, path: string): unknown {
  const trimmed = String(path ?? '').trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('record.') && context.record && typeof context.record === 'object') {
    const rec = context.record as Record<string, unknown>
    const recKey = trimmed.slice('record.'.length)
    if (Object.prototype.hasOwnProperty.call(rec, recKey)) {
      return rec[recKey]
    }
    // Support {{record.tag.<packId>.<fieldKey>}} and {{record.tag::<packId>::<fieldKey>}}
    if (recKey.startsWith('tag::') || recKey.startsWith('tag.')) {
      const tagObj = rec.tag as { values?: Record<string, Record<string, unknown>> } | undefined
      if (tagObj && typeof tagObj === 'object' && tagObj.values && typeof tagObj.values === 'object') {
        if (recKey.startsWith('tag::')) {
          const rest = recKey.slice('tag::'.length)
          const sep = rest.indexOf('::')
          if (sep > 0) {
            const packId = rest.slice(0, sep)
            const fieldKey = rest.slice(sep + 2)
            return tagObj.values[packId]?.[fieldKey]
          }
        } else {
          const parts = recKey.slice('tag.'.length).split('.')
          if (parts.length >= 2 && parts[0] !== 'tags' && parts[0] !== 'values') {
            const packId = parts[0]!
            const fieldKey = parts.slice(1).join('.')
            if (tagObj.values[packId] && Object.prototype.hasOwnProperty.call(tagObj.values[packId], fieldKey)) {
              return tagObj.values[packId][fieldKey]
            }
          }
        }
      }
    }
  }
  const parts = trimmed.split('.')
  let cur: unknown = context
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined
    if (Array.isArray(cur)) {
      const idx = Number(part)
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined
      cur = cur[idx]
    } else {
      cur = (cur as Record<string, unknown>)[part]
    }
  }
  return cur
}

function stringifyTemplateValue(val: unknown): string {
  if (val == null) return ''
  if (typeof val === 'string') return val
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  try {
    return JSON.stringify(val)
  } catch {
    return String(val)
  }
}

export function renderAutomationTemplate(template: string, context: Record<string, unknown>): string {
  if (!template) return ''
  return template.replace(TEMPLATE_TOKEN_RE, (_m, path: string) => {
    const val = resolveTemplatePath(context, path)
    return stringifyTemplateValue(val)
  })
}

export function renderAutomationValue(value: unknown, context: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const exactMatch = value.match(/^\{\{\s*([a-zA-Z0-9_.:-]+)\s*\}\}$/)
    if (exactMatch) {
      const resolved = resolveTemplatePath(context, exactMatch[1]!)
      return resolved === undefined ? '' : resolved
    }
    return renderAutomationTemplate(value, context)
  }
  if (Array.isArray(value)) {
    return value.map((item) => renderAutomationValue(item, context))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = renderAutomationValue(v, context)
    }
    return out
  }
  return value
}

export function renderAutomationJsonTemplate(template: string, context: Record<string, unknown>): string {
  const trimmed = String(template ?? '').trim()
  if (!trimmed) return JSON.stringify(context)
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return JSON.stringify(renderAutomationValue(parsed, context))
  } catch {
    return trimmed.replace(TEMPLATE_TOKEN_RE, (_m, path: string) => {
      const str = stringifyTemplateValue(resolveTemplatePath(context, path))
      return JSON.stringify(str).slice(1, -1)
    })
  }
}

export function redactActionSecrets(actions: readonly AutomationAction[], canManage: boolean): AutomationAction[] {
  return actions.map((act) => {
    if (act.type !== 'webhook.post') return act
    const headers = act.headers?.map((h) => {
      if (!h.secret) return h
      const mask = h.value ? `••••${h.value.slice(-4)}` : ''
      return { ...h, value: canManage ? mask : '••••' }
    })
    const signingSecret = act.signingSecret
      ? canManage
        ? `••••${act.signingSecret.slice(-4)}`
        : '••••'
      : undefined
    return {
      ...act,
      ...(headers ? { headers } : {}),
      ...(signingSecret !== undefined ? { signingSecret } : {}),
    }
  })
}
