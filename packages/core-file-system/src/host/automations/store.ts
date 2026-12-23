import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import {
  allocateRecordId,
  isAutomationSupportedCollection,
  normalizeAutomationActions,
  normalizeAutomationCollectionPath,
  normalizeAutomationConditionMode,
  normalizeAutomationScope,
  normalizeAutomationStatus,
  normalizeAutomationTrigger,
  redactActionSecrets,
  type AutomationAction,
  type AutomationConditionMode,
  type AutomationRuleView,
  type AutomationRunStatus,
  type AutomationRunView,
  type AutomationScope,
  type AutomationStatus,
  type AutomationStepLogView,
  type AutomationStepStatus,
  type AutomationTrigger,
  type AutomationWebhookInfoView,
  type WebhookAuthMode,
  type WebhookSignaturePreset,
} from '@biu/type-file-system'
import { normalizeFilterGroup } from '../../query-logic.ts'
import { computeNextCronRun, parseCronExpression } from './scheduler.ts'

type AutomationSqlRow = {
  id: string
  workspace_id: string
  collection_path: string
  name: string
  description: string
  scope: string
  status: string
  condition_mode: string
  scope_view_id: string
  trigger_type: string
  trigger_json: string
  condition_json: string
  actions_json: string
  cooldown_sec: number
  created_by: string
  run_as_account_id: string
  last_run_at: number
  last_run_status: string
  consecutive_errors: number
  revision: number
  created_at: number
  updated_at: number
}

type WebhookSqlRow = {
  id: string
  automation_id: string
  workspace_id: string
  token_hash: string
  token_enc: string
  auth_mode: string
  secret_enc: string
  signature_preset: string
  last_used_at: number
  created_at: number
  updated_at: number
}

type ScheduleSqlRow = {
  automation_id: string
  workspace_id: string
  cron_expr: string
  timezone: string
  next_run_at: number
  lease_owner: string
  lease_until: number
  updated_at: number
}

type RunSqlRow = {
  id: string
  automation_id: string
  workspace_id: string
  collection_path: string
  trigger_type: string
  trigger_record_id: string
  trigger_payload_json: string
  cause_root_event_id: string
  cause_depth: number
  status: string
  error_message: string
  duration_ms: number
  started_at: number
  finished_at: number
}

type StepSqlRow = {
  id: string
  run_id: string
  step_index: number
  action_type: string
  status: string
  attempt: number
  next_retry_at: number
  input_json: string
  output_json: string
  error_message: string
  duration_ms: number
  created_at: number
}

export type StoredAutomationRule = {
  id: string
  workspaceId: string
  collectionPath: string
  name: string
  description: string
  scope: AutomationScope
  status: AutomationStatus
  conditionMode: AutomationConditionMode
  scopeViewId: string
  triggerType: AutomationTrigger['type']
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
}

export type StoredWebhookRecord = {
  id: string
  automationId: string
  workspaceId: string
  tokenHash: string
  token: string
  authMode: WebhookAuthMode
  secret: string
  signaturePreset: WebhookSignaturePreset
  lastUsedAt: number
  createdAt: number
  updatedAt: number
}

export type StoredScheduleRecord = {
  automationId: string
  workspaceId: string
  cronExpr: string
  timezone: string
  nextRunAt: number
  leaseOwner: string
  leaseUntil: number
  updatedAt: number
}

export type CreateAutomationInput = {
  workspaceId: string
  collectionPath: string
  name: string
  description?: string
  scope?: AutomationScope
  status?: AutomationStatus
  conditionMode?: AutomationConditionMode
  scopeViewId?: string
  trigger: AutomationTrigger
  conditionTree?: unknown
  actions: AutomationAction[]
  cooldownSec?: number
  createdBy: string
  runAsAccountId?: string
}

export type UpdateAutomationInput = {
  name?: string
  description?: string
  scope?: AutomationScope
  status?: AutomationStatus
  conditionMode?: AutomationConditionMode
  scopeViewId?: string
  trigger?: AutomationTrigger
  conditionTree?: unknown
  actions?: AutomationAction[]
  cooldownSec?: number
  runAsAccountId?: string
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function secretKeyBytes(): Buffer | null {
  const raw = String(process.env.BIU_SECRET_KEY ?? '').trim()
  if (!raw) return null
  return createHash('sha256').update(raw).digest()
}

export function encryptSecret(plain: string): string {
  if (!plain) return ''
  const key = secretKeyBytes()
  if (!key) return `plain:${plain}`
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `enc:v1:${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`
}

export function decryptSecret(stored: string): string {
  if (!stored) return ''
  if (stored.startsWith('plain:')) return stored.slice('plain:'.length)
  if (!stored.startsWith('enc:v1:')) return stored
  const key = secretKeyBytes()
  if (!key) return ''
  const parts = stored.slice('enc:v1:'.length).split('.')
  if (parts.length !== 3) return ''
  try {
    const iv = Buffer.from(parts[0]!, 'base64url')
    const tag = Buffer.from(parts[1]!, 'base64url')
    const data = Buffer.from(parts[2]!, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    return ''
  }
}

export function hashWebhookToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function generateAutomationWebhookToken(): string {
  return `baw_${randomBytes(24).toString('base64url')}`
}

export function generateAutomationWebhookSecret(): string {
  return `bws_${randomBytes(24).toString('base64url')}`
}

export function automationWebhookPathForToken(token: string): string {
  return `/api/webhooks/automations/${encodeURIComponent(token)}`
}

function encryptActionSecrets(actions: AutomationAction[]): AutomationAction[] {
  return actions.map((act) => {
    if (act.type !== 'webhook.post') return act
    return {
      ...act,
      ...(act.signingSecret ? { signingSecret: encryptSecret(act.signingSecret) } : {}),
      ...(act.headers?.length
        ? {
            headers: act.headers.map((h) => (h.secret && h.value ? { ...h, value: encryptSecret(h.value) } : h)),
          }
        : {}),
    }
  })
}

function decryptActionSecrets(actions: AutomationAction[]): AutomationAction[] {
  return actions.map((act) => {
    if (act.type !== 'webhook.post') return act
    return {
      ...act,
      ...(act.signingSecret ? { signingSecret: decryptSecret(act.signingSecret) } : {}),
      ...(act.headers?.length
        ? {
            headers: act.headers.map((h) => (h.secret && h.value ? { ...h, value: decryptSecret(h.value) } : h)),
          }
        : {}),
    }
  })
}

function rowToStoredRule(row: AutomationSqlRow): StoredAutomationRule {
  const trigger = normalizeAutomationTrigger(
    safeJsonParse<Record<string, unknown>>(row.trigger_json, { type: row.trigger_type }),
  )
  const conditionTree = normalizeFilterGroup(safeJsonParse<unknown>(row.condition_json, null)) as unknown as Record<
    string,
    unknown
  >
  const rawActions = safeJsonParse<unknown[]>(row.actions_json, [])
  const actions = decryptActionSecrets(normalizeAutomationActions(rawActions))
  return {
    id: row.id,
    workspaceId: String(row.workspace_id ?? ''),
    collectionPath: normalizeAutomationCollectionPath(row.collection_path),
    name: row.name,
    description: String(row.description ?? ''),
    scope: normalizeAutomationScope(row.scope),
    status: normalizeAutomationStatus(row.status),
    conditionMode: normalizeAutomationConditionMode(row.condition_mode),
    scopeViewId: String(row.scope_view_id ?? ''),
    triggerType: trigger.type,
    trigger,
    conditionTree,
    actions,
    cooldownSec: Math.max(0, Number(row.cooldown_sec ?? 10) || 0),
    createdBy: String(row.created_by ?? ''),
    runAsAccountId: String(row.run_as_account_id ?? row.created_by ?? ''),
    lastRunAt: Number(row.last_run_at ?? 0) || 0,
    lastRunStatus: String(row.last_run_status ?? ''),
    consecutiveErrors: Number(row.consecutive_errors ?? 0) || 0,
    revision: Math.max(1, Number(row.revision ?? 1) || 1),
    createdAt: Number(row.created_at ?? 0) || 0,
    updatedAt: Number(row.updated_at ?? 0) || 0,
  }
}

function rowToStoredWebhook(row: WebhookSqlRow): StoredWebhookRecord {
  const authMode: WebhookAuthMode =
    row.auth_mode === 'hmac_sha256' || row.auth_mode === 'bearer_header' ? row.auth_mode : 'token_only'
  const signaturePreset: WebhookSignaturePreset =
    row.signature_preset === 'github' || row.signature_preset === 'feishu' || row.signature_preset === 'custom'
      ? row.signature_preset
      : 'biu'
  return {
    id: row.id,
    automationId: row.automation_id,
    workspaceId: String(row.workspace_id ?? ''),
    tokenHash: row.token_hash,
    token: decryptSecret(row.token_enc),
    authMode,
    secret: decryptSecret(row.secret_enc),
    signaturePreset,
    lastUsedAt: Number(row.last_used_at ?? 0) || 0,
    createdAt: Number(row.created_at ?? 0) || 0,
    updatedAt: Number(row.updated_at ?? 0) || 0,
  }
}

function rowToSchedule(row: ScheduleSqlRow): StoredScheduleRecord {
  return {
    automationId: row.automation_id,
    workspaceId: String(row.workspace_id ?? ''),
    cronExpr: row.cron_expr,
    timezone: row.timezone || 'UTC',
    nextRunAt: Number(row.next_run_at ?? 0) || 0,
    leaseOwner: String(row.lease_owner ?? ''),
    leaseUntil: Number(row.lease_until ?? 0) || 0,
    updatedAt: Number(row.updated_at ?? 0) || 0,
  }
}

function rowToRunView(row: RunSqlRow, steps?: AutomationStepLogView[]): AutomationRunView {
  return {
    id: row.id,
    automationId: row.automation_id,
    workspaceId: String(row.workspace_id ?? ''),
    collectionPath: normalizeAutomationCollectionPath(row.collection_path),
    triggerType: row.trigger_type,
    triggerRecordId: String(row.trigger_record_id ?? ''),
    triggerPayload: safeJsonParse<Record<string, unknown>>(row.trigger_payload_json, {}),
    causeRootEventId: String(row.cause_root_event_id ?? ''),
    causeDepth: Number(row.cause_depth ?? 0) || 0,
    status: (row.status || 'failed') as AutomationRunStatus,
    errorMessage: String(row.error_message ?? ''),
    durationMs: Number(row.duration_ms ?? 0) || 0,
    startedAt: Number(row.started_at ?? 0) || 0,
    finishedAt: Number(row.finished_at ?? 0) || 0,
    ...(steps ? { steps } : {}),
  }
}

function rowToStepView(row: StepSqlRow): AutomationStepLogView {
  return {
    id: row.id,
    runId: row.run_id,
    stepIndex: Number(row.step_index ?? 0) || 0,
    actionType: row.action_type,
    status: (row.status || 'failed') as AutomationStepStatus,
    attempt: Math.max(1, Number(row.attempt ?? 1) || 1),
    nextRetryAt: Number(row.next_retry_at ?? 0) || 0,
    input: safeJsonParse<Record<string, unknown>>(row.input_json, {}),
    output: safeJsonParse<Record<string, unknown>>(row.output_json, {}),
    errorMessage: String(row.error_message ?? ''),
    durationMs: Number(row.duration_ms ?? 0) || 0,
    createdAt: Number(row.created_at ?? 0) || 0,
  }
}

export class AutomationsStore {
  private driver: SqlDriverPort | null = null
  private schemaReady = false
  private enabledCache = new Map<string, StoredAutomationRule[]>()
  private viewRefCounts = new Map<string, number>()

  setSqlDriver(driver: SqlDriverPort | null) {
    this.driver = driver
    this.schemaReady = false
    this.enabledCache.clear()
    this.viewRefCounts.clear()
  }

  hasSqlDriver(): boolean {
    return this.driver !== null
  }

  private requireDriver(): SqlDriverPort {
    if (!this.driver) throw new Error('automations store has no SQL driver')
    return this.driver
  }

  private async ensureSchemaAsync(): Promise<SqlDriverPort> {
    const driver = this.requireDriver()
    if (this.schemaReady) return driver
    const ddl = [
      `CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL DEFAULT '',
        collection_path TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'personal',
        status TEXT NOT NULL DEFAULT 'enabled',
        condition_mode TEXT NOT NULL DEFAULT 'independent',
        scope_view_id TEXT NOT NULL DEFAULT '',
        trigger_type TEXT NOT NULL,
        trigger_json TEXT NOT NULL DEFAULT '{}',
        condition_json TEXT NOT NULL DEFAULT '{}',
        actions_json TEXT NOT NULL DEFAULT '[]',
        cooldown_sec INTEGER NOT NULL DEFAULT 10,
        created_by TEXT NOT NULL DEFAULT '',
        run_as_account_id TEXT NOT NULL DEFAULT '',
        last_run_at BIGINT NOT NULL DEFAULT 0,
        last_run_status TEXT NOT NULL DEFAULT '',
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS automation_webhooks (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL DEFAULT '',
        token_hash TEXT NOT NULL UNIQUE,
        token_enc TEXT NOT NULL,
        auth_mode TEXT NOT NULL DEFAULT 'token_only',
        secret_enc TEXT NOT NULL DEFAULT '',
        signature_preset TEXT NOT NULL DEFAULT 'biu',
        last_used_at BIGINT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS automation_schedules (
        automation_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL DEFAULT '',
        cron_expr TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        next_run_at BIGINT NOT NULL,
        lease_owner TEXT NOT NULL DEFAULT '',
        lease_until BIGINT NOT NULL DEFAULT 0,
        updated_at BIGINT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS automation_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL DEFAULT '',
        collection_path TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        trigger_record_id TEXT NOT NULL DEFAULT '',
        trigger_payload_json TEXT NOT NULL DEFAULT '{}',
        cause_root_event_id TEXT NOT NULL DEFAULT '',
        cause_depth INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        error_message TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        started_at BIGINT NOT NULL,
        finished_at BIGINT NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS automation_step_logs (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        action_type TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        next_retry_at BIGINT NOT NULL DEFAULT 0,
        input_json TEXT NOT NULL DEFAULT '{}',
        output_json TEXT NOT NULL DEFAULT '{}',
        error_message TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL
      )`,
    ]
    for (const stmt of ddl) {
      try {
        await executeNativeOrFallback(driver, stmt, [])
      } catch {
        /* already exists */
      }
    }
    this.schemaReady = true
    return driver
  }

  private cacheKey(workspaceId: string, collectionPath: string): string {
    return `${workspaceId}\t${normalizeAutomationCollectionPath(collectionPath)}`
  }

  private viewRefKey(workspaceId: string, collectionPath: string, viewId: string): string {
    return `${workspaceId}\t${normalizeAutomationCollectionPath(collectionPath)}\t${viewId}`
  }

  invalidateCache(workspaceId?: string) {
    if (workspaceId === undefined) {
      this.enabledCache.clear()
      this.viewRefCounts.clear()
      return
    }
    const prefix = `${workspaceId}\t`
    for (const key of [...this.enabledCache.keys()]) {
      if (key.startsWith(prefix)) this.enabledCache.delete(key)
    }
    for (const key of [...this.viewRefCounts.keys()]) {
      if (key.startsWith(prefix)) this.viewRefCounts.delete(key)
    }
  }

  /**
   * Hot-path sync check: returns false when the collection is already known to have 0 enabled rules,
   * avoiding extra before-record decoration and SQL queries on high-frequency writes.
   */
  mightHaveEnabledRules(workspaceId: string, collectionPath: string): boolean {
    if (!this.driver) return false
    const normCol = normalizeAutomationCollectionPath(collectionPath)
    if (!isAutomationSupportedCollection(normCol)) return false
    const cached = this.enabledCache.get(this.cacheKey(workspaceId, normCol))
    if (cached !== undefined) return cached.length > 0
    return true
  }

  cachedViewRefCount(workspaceId: string, collectionPath: string, viewId: string): number {
    return this.viewRefCounts.get(this.viewRefKey(workspaceId, collectionPath, viewId)) ?? 0
  }

  async warmViewRefCountsAsync(workspaceId: string): Promise<void> {
    if (!this.driver) return
    const driver = await this.ensureSchemaAsync()
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ collection_path: string; scope_view_id: string; cnt: number }>(
      driver,
      `SELECT collection_path, scope_view_id, COUNT(*) AS cnt
       FROM automations
       WHERE workspace_id = ${p.add(workspaceId)}
         AND status = 'enabled'
         AND condition_mode = 'view_ref'
         AND scope_view_id <> ''
       GROUP BY collection_path, scope_view_id`,
      p.params,
    )
    const prefix = `${workspaceId}\t`
    for (const key of [...this.viewRefCounts.keys()]) {
      if (key.startsWith(prefix)) this.viewRefCounts.delete(key)
    }
    for (const row of rows) {
      this.viewRefCounts.set(this.viewRefKey(workspaceId, row.collection_path, row.scope_view_id), Number(row.cnt) || 0)
    }
  }

  async listEnabledForCollectionAsync(workspaceId: string, collectionPath: string): Promise<StoredAutomationRule[]> {
    if (!this.driver) return []
    const normCol = normalizeAutomationCollectionPath(collectionPath)
    if (!isAutomationSupportedCollection(normCol)) return []
    const key = this.cacheKey(workspaceId, normCol)
    const cached = this.enabledCache.get(key)
    if (cached !== undefined) return cached
    const driver = await this.ensureSchemaAsync()
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<AutomationSqlRow>(
      driver,
      `SELECT * FROM automations
       WHERE workspace_id = ${p.add(workspaceId)}
         AND collection_path = ${p.add(normCol)}
         AND status = 'enabled'
       ORDER BY created_at ASC`,
      p.params,
    )
    const parsed = rows.map(rowToStoredRule)
    this.enabledCache.set(key, parsed)
    return parsed
  }

  async listRulesAsync(workspaceId: string, collectionPath?: string): Promise<StoredAutomationRule[]> {
    if (!this.driver) return []
    const driver = await this.ensureSchemaAsync()
    const p = createSqlParams(driver.dialect)
    const where: string[] = [`workspace_id = ${p.add(workspaceId)}`]
    if (collectionPath && collectionPath !== '/data') {
      where.push(`collection_path = ${p.add(normalizeAutomationCollectionPath(collectionPath))}`)
    }
    const rows = await queryNativeOrFallback<AutomationSqlRow>(
      driver,
      `SELECT * FROM automations WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, created_at DESC`,
      p.params,
    )
    return rows.map(rowToStoredRule)
  }

  async countRulesForQuotaAsync(
    workspaceId: string,
    accountId: string,
  ): Promise<{ workspaceEnabled: number; personalTotal: number }> {
    if (!this.driver) return { workspaceEnabled: 0, personalTotal: 0 }
    const driver = await this.ensureSchemaAsync()
    const p1 = createSqlParams(driver.dialect)
    const wsRow = await queryOneNativeOrFallback<{ cnt: number }>(
      driver,
      `SELECT COUNT(*) AS cnt FROM automations WHERE workspace_id = ${p1.add(workspaceId)} AND status = 'enabled'`,
      p1.params,
    )
    const p2 = createSqlParams(driver.dialect)
    const personalRow = await queryOneNativeOrFallback<{ cnt: number }>(
      driver,
      `SELECT COUNT(*) AS cnt FROM automations
       WHERE workspace_id = ${p2.add(workspaceId)} AND scope = 'personal' AND created_by = ${p2.add(accountId)}`,
      p2.params,
    )
    return {
      workspaceEnabled: Number(wsRow?.cnt ?? 0) || 0,
      personalTotal: Number(personalRow?.cnt ?? 0) || 0,
    }
  }

  async getRuleAsync(id: string): Promise<StoredAutomationRule | null> {
    if (!this.driver) return null
    const driver = await this.ensureSchemaAsync()
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<AutomationSqlRow>(
      driver,
      `SELECT * FROM automations WHERE id = ${p.add(id)}`,
      p.params,
    )
    return row ? rowToStoredRule(row) : null
  }

  async listEnabledByViewRefAsync(
    workspaceId: string,
    collectionPath: string,
    viewId: string,
  ): Promise<StoredAutomationRule[]> {
    if (!this.driver) return []
    const driver = await this.ensureSchemaAsync()
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<AutomationSqlRow>(
      driver,
      `SELECT * FROM automations
       WHERE workspace_id = ${p.add(workspaceId)}
         AND collection_path = ${p.add(normalizeAutomationCollectionPath(collectionPath))}
         AND condition_mode = 'view_ref'
         AND scope_view_id = ${p.add(viewId)}
         AND status = 'enabled'`,
      p.params,
    )
    return rows.map(rowToStoredRule)
  }

  async getWebhookForAutomationAsync(automationId: string): Promise<StoredWebhookRecord | null> {
    if (!this.driver) return null
    const driver = await this.ensureSchemaAsync()
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<WebhookSqlRow>(
      driver,
      `SELECT * FROM automation_webhooks WHERE automation_id = ${p.add(automationId)} LIMIT 1`,
      p.params,
    )
    return row ? rowToStoredWebhook(row) : null
  }

  async findWebhookByTokenAsync(rawToken: string): Promise<StoredWebhookRecord | null> {
    if (!this.driver) return null
    const token = String(rawToken ?? '').trim()
    if (!token) return null
    const driver = await this.ensureSchemaAsync()
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<WebhookSqlRow>(
      driver,
      `SELECT * FROM automation_webhooks WHERE token_hash = ${p.add(hashWebhookToken(token))} LIMIT 1`,
      p.params,
    )
    return row ? rowToStoredWebhook(row) : null
  }

  async toRuleViewAsync(
    rule: StoredAutomationRule,
    opts: { canManage: boolean; includeWebhookSecret?: boolean },
  ): Promise<AutomationRuleView> {
    let webhookView: AutomationWebhookInfoView | undefined
    if (rule.triggerType === 'webhook.received') {
      const wh = await this.getWebhookForAutomationAsync(rule.id)
      if (wh) {
        webhookView = {
          id: wh.id,
          url: opts.canManage ? automationWebhookPathForToken(wh.token) : '',
          token: opts.canManage ? wh.token : '',
          authMode: wh.authMode,
          signaturePreset: wh.signaturePreset,
          hasSecret: Boolean(wh.secret),
          ...(opts.canManage && wh.secret
            ? { secretPreview: opts.includeWebhookSecret ? wh.secret : `••••${wh.secret.slice(-4)}` }
            : {}),
          lastUsedAt: wh.lastUsedAt,
        }
      }
    }
    return {
      ...rule,
      actions: redactActionSecrets(rule.actions, opts.canManage),
      canManage: opts.canManage,
      ...(webhookView ? { webhook: webhookView } : {}),
    }
  }

  private async syncScheduleRowAsync(driver: SqlDriverPort, rule: StoredAutomationRule): Promise<void> {
    if (rule.trigger.type === 'schedule.cron' && rule.status === 'enabled') {
      parseCronExpression(rule.trigger.cron)
      const tz = rule.trigger.timezone || 'Asia/Shanghai'
      const nextRunAt = computeNextCronRun(rule.trigger.cron, tz, Date.now())
      const now = Date.now()
      const pCheck = createSqlParams(driver.dialect)
      const existing = await queryOneNativeOrFallback<ScheduleSqlRow>(
        driver,
        `SELECT * FROM automation_schedules WHERE automation_id = ${pCheck.add(rule.id)}`,
        pCheck.params,
      )
      if (existing) {
        const pu = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `UPDATE automation_schedules
           SET cron_expr = ${pu.add(rule.trigger.cron)},
               timezone = ${pu.add(tz)},
               next_run_at = ${pu.add(nextRunAt)},
               lease_owner = '',
               lease_until = 0,
               updated_at = ${pu.add(now)}
           WHERE automation_id = ${pu.add(rule.id)}`,
          pu.params,
        )
      } else {
        const pi = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `INSERT INTO automation_schedules
            (automation_id, workspace_id, cron_expr, timezone, next_run_at, lease_owner, lease_until, updated_at)
           VALUES (${pi.add(rule.id)}, ${pi.add(rule.workspaceId)}, ${pi.add(rule.trigger.cron)},
                   ${pi.add(tz)}, ${pi.add(nextRunAt)}, '', 0, ${pi.add(now)})`,
          pi.params,
        )
      }
    } else {
      const pd = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `DELETE FROM automation_schedules WHERE automation_id = ${pd.add(rule.id)}`,
        pd.params,
      )
    }
  }

  async deleteScheduleAsync(automationId: string): Promise<void> {
    if (!this.driver) return
    const driver = await this.ensureSchemaAsync()
    const pd = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM automation_schedules WHERE automation_id = ${pd.add(automationId)}`,
      pd.params,
    )
  }

  async getScheduleAsync(automationId: string): Promise<StoredScheduleRecord | null> {
    if (!this.driver) return null
    const driver = await this.ensureSchemaAsync()
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<ScheduleSqlRow>(
      driver,
      `SELECT * FROM automation_schedules WHERE automation_id = ${p.add(automationId)}`,
      p.params,
    )
    return row ? rowToSchedule(row) : null
  }

  async setScheduleNextRunForTestAsync(automationId: string, nextRunAt: number): Promise<void> {
    const driver = await this.ensureSchemaAsync()
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE automation_schedules
       SET next_run_at = ${pu.add(nextRunAt)}, lease_owner = '', lease_until = 0, updated_at = ${pu.add(Date.now())}
       WHERE automation_id = ${pu.add(automationId)}`,
      pu.params,
    )
  }

  async claimDueSchedulesAsync(
    now: number,
    leaseOwner: string,
    leaseDurationMs: number,
    limit = 20,
  ): Promise<StoredScheduleRecord[]> {
    if (!this.driver) return []
    const driver = await this.ensureSchemaAsync()
    const p = createSqlParams(driver.dialect)
    const candidates = await queryNativeOrFallback<ScheduleSqlRow>(
      driver,
      `SELECT * FROM automation_schedules
       WHERE next_run_at <= ${p.add(now)}
         AND (lease_until = 0 OR lease_until < ${p.add(now)})
       ORDER BY next_run_at ASC
       LIMIT ${p.add(Math.max(1, Math.min(100, limit)))}`,
      p.params,
    )
    if (!candidates.length) return []
    const claimed: StoredScheduleRecord[] = []
    const leaseUntil = now + Math.max(10_000, leaseDurationMs)
    for (const row of candidates) {
      const pu = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE automation_schedules
         SET lease_owner = ${pu.add(leaseOwner)},
             lease_until = ${pu.add(leaseUntil)},
             updated_at = ${pu.add(now)}
         WHERE automation_id = ${pu.add(row.automation_id)}
           AND next_run_at <= ${pu.add(now)}
           AND (lease_until = 0 OR lease_until < ${pu.add(now)})`,
        pu.params,
      )
      const pv = createSqlParams(driver.dialect)
      const verified = await queryOneNativeOrFallback<ScheduleSqlRow>(
        driver,
        `SELECT * FROM automation_schedules WHERE automation_id = ${pv.add(row.automation_id)}`,
        pv.params,
      )
      if (verified && verified.lease_owner === leaseOwner && Number(verified.lease_until) === leaseUntil) {
        claimed.push(rowToSchedule(verified))
      }
    }
    return claimed
  }

  async advanceScheduleNextRunAsync(automationId: string, nextRunAt: number): Promise<void> {
    if (!this.driver) return
    const driver = await this.ensureSchemaAsync()
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE automation_schedules
       SET next_run_at = ${pu.add(nextRunAt)},
           lease_owner = '',
           lease_until = 0,
           updated_at = ${pu.add(Date.now())}
       WHERE automation_id = ${pu.add(automationId)}`,
      pu.params,
    )
  }

  async createRuleAsync(
    input: CreateAutomationInput,
  ): Promise<{ rule: StoredAutomationRule; webhook?: StoredWebhookRecord }> {
    const driver = await this.ensureSchemaAsync()
    const collectionPath = normalizeAutomationCollectionPath(input.collectionPath)
    if (!isAutomationSupportedCollection(collectionPath)) {
      throw new Error(`automations are not supported on collection: ${collectionPath}`)
    }
    const name = String(input.name ?? '').trim().slice(0, 80)
    if (!name) throw new Error('自动化名称不能为空')
    const trigger = normalizeAutomationTrigger(input.trigger)
    if (trigger.type === 'schedule.cron') {
      parseCronExpression(trigger.cron)
    }
    const actions = normalizeAutomationActions(input.actions)
    if (!actions.length) throw new Error('至少需要配置一个有效动作')
    const conditionTree = normalizeFilterGroup(input.conditionTree)
    const conditionMode = normalizeAutomationConditionMode(input.conditionMode)
    const scopeViewId = conditionMode === 'view_ref' ? String(input.scopeViewId ?? '').trim() : ''
    const scope = normalizeAutomationScope(input.scope)
    const status = normalizeAutomationStatus(input.status ?? 'enabled')
    const cooldownSec = Math.max(0, Math.min(86_400, Math.floor(Number(input.cooldownSec ?? 10) || 0)))
    const now = Date.now()
    const id = allocateRecordId()
    const encryptedActions = encryptActionSecrets(actions)

    const pi = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO automations
        (id, workspace_id, collection_path, name, description, scope, status, condition_mode, scope_view_id,
         trigger_type, trigger_json, condition_json, actions_json, cooldown_sec, created_by, run_as_account_id,
         last_run_at, last_run_status, consecutive_errors, revision, created_at, updated_at)
       VALUES (${pi.add(id)}, ${pi.add(input.workspaceId)}, ${pi.add(collectionPath)}, ${pi.add(name)},
               ${pi.add(String(input.description ?? '').trim().slice(0, 400))}, ${pi.add(scope)}, ${pi.add(status)},
               ${pi.add(conditionMode)}, ${pi.add(scopeViewId)}, ${pi.add(trigger.type)},
               ${pi.add(JSON.stringify(trigger))}, ${pi.add(JSON.stringify(conditionTree))},
               ${pi.add(JSON.stringify(encryptedActions))}, ${pi.add(cooldownSec)},
               ${pi.add(input.createdBy)}, ${pi.add(input.runAsAccountId || input.createdBy)},
               0, '', 0, 1, ${pi.add(now)}, ${pi.add(now)})`,
      pi.params,
    )

    let webhook: StoredWebhookRecord | undefined
    if (trigger.type === 'webhook.received') {
      webhook = await this.ensureWebhookRowAsync(driver, {
        automationId: id,
        workspaceId: input.workspaceId,
        authMode: trigger.authMode ?? 'token_only',
        signaturePreset: trigger.signaturePreset ?? 'biu',
      })
    }

    const rule = (await this.getRuleAsync(id))!
    await this.syncScheduleRowAsync(driver, rule)
    this.invalidateCache(input.workspaceId)
    return { rule, webhook }
  }

  private async ensureWebhookRowAsync(
    driver: SqlDriverPort,
    opts: {
      automationId: string
      workspaceId: string
      authMode: WebhookAuthMode
      signaturePreset: WebhookSignaturePreset
    },
  ): Promise<StoredWebhookRecord> {
    const existing = await this.getWebhookForAutomationAsync(opts.automationId)
    const now = Date.now()
    if (existing) {
      const nextSecret = existing.secret || (opts.authMode !== 'token_only' ? generateAutomationWebhookSecret() : '')
      const pu = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE automation_webhooks
         SET auth_mode = ${pu.add(opts.authMode)},
             signature_preset = ${pu.add(opts.signaturePreset)},
             secret_enc = ${pu.add(nextSecret ? encryptSecret(nextSecret) : '')},
             updated_at = ${pu.add(now)}
         WHERE id = ${pu.add(existing.id)}`,
        pu.params,
      )
      return (await this.getWebhookForAutomationAsync(opts.automationId))!
    }
    const id = allocateRecordId()
    const token = generateAutomationWebhookToken()
    const secret = generateAutomationWebhookSecret()
    const pi = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO automation_webhooks
        (id, automation_id, workspace_id, token_hash, token_enc, auth_mode, secret_enc, signature_preset, last_used_at, created_at, updated_at)
       VALUES (${pi.add(id)}, ${pi.add(opts.automationId)}, ${pi.add(opts.workspaceId)},
               ${pi.add(hashWebhookToken(token))}, ${pi.add(encryptSecret(token))},
               ${pi.add(opts.authMode)}, ${pi.add(encryptSecret(secret))},
               ${pi.add(opts.signaturePreset)}, 0, ${pi.add(now)}, ${pi.add(now)})`,
      pi.params,
    )
    return (await this.getWebhookForAutomationAsync(opts.automationId))!
  }

  async updateRuleAsync(id: string, patch: UpdateAutomationInput): Promise<StoredAutomationRule> {
    const driver = await this.ensureSchemaAsync()
    const existing = await this.getRuleAsync(id)
    if (!existing) throw new Error(`unknown automation: ${id}`)

    const nextName = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) : existing.name
    if (!nextName) throw new Error('自动化名称不能为空')
    const nextDesc = patch.description !== undefined ? String(patch.description).trim().slice(0, 400) : existing.description
    const nextScope = patch.scope !== undefined ? normalizeAutomationScope(patch.scope) : existing.scope
    const nextStatus = patch.status !== undefined ? normalizeAutomationStatus(patch.status) : existing.status
    const nextConditionMode =
      patch.conditionMode !== undefined ? normalizeAutomationConditionMode(patch.conditionMode) : existing.conditionMode
    const nextScopeViewId =
      nextConditionMode === 'view_ref'
        ? String(patch.scopeViewId !== undefined ? patch.scopeViewId : existing.scopeViewId).trim()
        : ''
    const nextTrigger = patch.trigger !== undefined ? normalizeAutomationTrigger(patch.trigger) : existing.trigger
    if (nextTrigger.type === 'schedule.cron') {
      parseCronExpression(nextTrigger.cron)
    }
    const nextCondition =
      patch.conditionTree !== undefined ? normalizeFilterGroup(patch.conditionTree) : existing.conditionTree

    let nextActions = existing.actions
    if (patch.actions !== undefined) {
      const normalized = normalizeAutomationActions(patch.actions)
      if (!normalized.length) throw new Error('至少需要配置一个有效动作')
      nextActions = normalized.map((act) => {
        if (act.type !== 'webhook.post') return act
        const prev = existing.actions.find((a) => a.id === act.id && a.type === 'webhook.post')
        if (!prev || prev.type !== 'webhook.post') return act
        const signingSecret =
          act.signingSecret && act.signingSecret.startsWith('••••') ? prev.signingSecret : act.signingSecret
        const headers = act.headers?.map((h) => {
          if (!h.secret || !h.value.startsWith('••••')) return h
          const prevH = prev.headers?.find((ph) => ph.key === h.key)
          return prevH ? { ...h, value: prevH.value } : h
        })
        return { ...act, ...(signingSecret ? { signingSecret } : {}), ...(headers ? { headers } : {}) }
      })
    }

    const nextCooldown =
      patch.cooldownSec !== undefined
        ? Math.max(0, Math.min(86_400, Math.floor(Number(patch.cooldownSec) || 0)))
        : existing.cooldownSec
    const nextRunAs = patch.runAsAccountId !== undefined ? patch.runAsAccountId : existing.runAsAccountId
    const resetErrors = nextStatus === 'enabled' && existing.status !== 'enabled'
    const now = Date.now()

    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE automations
       SET name = ${pu.add(nextName)},
           description = ${pu.add(nextDesc)},
           scope = ${pu.add(nextScope)},
           status = ${pu.add(nextStatus)},
           condition_mode = ${pu.add(nextConditionMode)},
           scope_view_id = ${pu.add(nextScopeViewId)},
           trigger_type = ${pu.add(nextTrigger.type)},
           trigger_json = ${pu.add(JSON.stringify(nextTrigger))},
           condition_json = ${pu.add(JSON.stringify(nextCondition))},
           actions_json = ${pu.add(JSON.stringify(encryptActionSecrets(nextActions)))},
           cooldown_sec = ${pu.add(nextCooldown)},
           run_as_account_id = ${pu.add(nextRunAs)},
           consecutive_errors = ${pu.add(resetErrors ? 0 : existing.consecutiveErrors)},
           revision = ${pu.add(existing.revision + 1)},
           updated_at = ${pu.add(now)}
       WHERE id = ${pu.add(id)}`,
      pu.params,
    )

    if (nextTrigger.type === 'webhook.received') {
      await this.ensureWebhookRowAsync(driver, {
        automationId: id,
        workspaceId: existing.workspaceId,
        authMode: nextTrigger.authMode ?? 'token_only',
        signaturePreset: nextTrigger.signaturePreset ?? 'biu',
      })
    }

    const updated = (await this.getRuleAsync(id))!
    await this.syncScheduleRowAsync(driver, updated)
    this.invalidateCache(existing.workspaceId)
    return updated
  }

  async rotateWebhookCredentialsAsync(
    automationId: string,
    opts: { rotateToken?: boolean; rotateSecret?: boolean } = { rotateToken: true, rotateSecret: true },
  ): Promise<StoredWebhookRecord> {
    const driver = await this.ensureSchemaAsync()
    const rule = await this.getRuleAsync(automationId)
    if (!rule || rule.triggerType !== 'webhook.received') {
      throw new Error('该自动化规则未启用 Inbound Webhook 触发器')
    }
    const existing = await this.ensureWebhookRowAsync(driver, {
      automationId,
      workspaceId: rule.workspaceId,
      authMode: rule.trigger.type === 'webhook.received' ? (rule.trigger.authMode ?? 'token_only') : 'token_only',
      signaturePreset: rule.trigger.type === 'webhook.received' ? (rule.trigger.signaturePreset ?? 'biu') : 'biu',
    })
    const nextToken = opts.rotateToken !== false ? generateAutomationWebhookToken() : existing.token
    const nextSecret = opts.rotateSecret !== false ? generateAutomationWebhookSecret() : existing.secret
    const now = Date.now()
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE automation_webhooks
       SET token_hash = ${pu.add(hashWebhookToken(nextToken))},
           token_enc = ${pu.add(encryptSecret(nextToken))},
           secret_enc = ${pu.add(nextSecret ? encryptSecret(nextSecret) : '')},
           updated_at = ${pu.add(now)}
       WHERE id = ${pu.add(existing.id)}`,
      pu.params,
    )
    return (await this.getWebhookForAutomationAsync(automationId))!
  }

  async touchWebhookUsedAsync(webhookId: string): Promise<void> {
    if (!this.driver) return
    const driver = await this.ensureSchemaAsync()
    const now = Date.now()
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE automation_webhooks SET last_used_at = ${pu.add(now)}, updated_at = ${pu.add(now)} WHERE id = ${pu.add(webhookId)}`,
      pu.params,
    )
  }

  async deleteRuleAsync(id: string): Promise<{ ok: true; id: string; workspaceId: string }> {
    const driver = await this.ensureSchemaAsync()
    const existing = await this.getRuleAsync(id)
    if (!existing) throw new Error(`unknown automation: ${id}`)
    const pd1 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM automation_webhooks WHERE automation_id = ${pd1.add(id)}`, pd1.params)
    const pd2 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM automation_schedules WHERE automation_id = ${pd2.add(id)}`, pd2.params)
    const pd3 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM automations WHERE id = ${pd3.add(id)}`, pd3.params)
    this.invalidateCache(existing.workspaceId)
    return { ok: true, id, workspaceId: existing.workspaceId }
  }

  async recordRunOutcomeAsync(
    rule: StoredAutomationRule,
    status: AutomationRunStatus,
    opts?: { circuitBreakerThreshold?: number },
  ): Promise<{ circuitBroken: boolean }> {
    const driver = await this.ensureSchemaAsync()
    const isErr = status === 'failed' || status === 'dead_letter'
    const nextConsecutive = isErr ? rule.consecutiveErrors + 1 : status === 'succeeded' ? 0 : rule.consecutiveErrors
    const threshold = opts?.circuitBreakerThreshold ?? 10
    const circuitBroken = isErr && nextConsecutive >= threshold
    const nextStatus = circuitBroken ? 'paused_circuit_broken' : rule.status
    const now = Date.now()
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE automations
       SET last_run_at = ${pu.add(now)},
           last_run_status = ${pu.add(status)},
           consecutive_errors = ${pu.add(nextConsecutive)},
           status = ${pu.add(nextStatus)},
           updated_at = ${pu.add(now)}
       WHERE id = ${pu.add(rule.id)}`,
      pu.params,
    )
    if (circuitBroken) {
      await this.deleteScheduleAsync(rule.id).catch(() => undefined)
      this.invalidateCache(rule.workspaceId)
    }
    return { circuitBroken }
  }

  async pauseRulesForMissingViewAsync(
    workspaceId: string,
    collectionPath: string,
    viewId: string,
    mode: 'pause' | 'snapshot',
    snapshotFilterTree?: Record<string, unknown>,
  ): Promise<StoredAutomationRule[]> {
    const bound = await this.listEnabledByViewRefAsync(workspaceId, collectionPath, viewId)
    if (!bound.length) return []
    const driver = await this.ensureSchemaAsync()
    const now = Date.now()
    for (const rule of bound) {
      const pu = createSqlParams(driver.dialect)
      if (mode === 'snapshot') {
        await executeNativeOrFallback(
          driver,
          `UPDATE automations
           SET condition_mode = 'independent',
               scope_view_id = '',
               condition_json = ${pu.add(JSON.stringify(normalizeFilterGroup(snapshotFilterTree ?? rule.conditionTree)))},
               updated_at = ${pu.add(now)}
           WHERE id = ${pu.add(rule.id)}`,
          pu.params,
        )
      } else {
        await executeNativeOrFallback(
          driver,
          `UPDATE automations
           SET status = 'paused_view_missing',
               updated_at = ${pu.add(now)}
           WHERE id = ${pu.add(rule.id)}`,
          pu.params,
        )
        await this.deleteScheduleAsync(rule.id).catch(() => undefined)
      }
    }
    this.invalidateCache(workspaceId)
    return bound
  }

  async createRunAsync(input: {
    automationId: string
    workspaceId: string
    collectionPath: string
    triggerType: string
    triggerRecordId?: string
    triggerPayload?: Record<string, unknown>
    causeRootEventId?: string
    causeDepth?: number
    status: AutomationRunStatus
    errorMessage?: string
    startedAt?: number
    finishedAt?: number
    durationMs?: number
  }): Promise<AutomationRunView> {
    const driver = await this.ensureSchemaAsync()
    const id = allocateRecordId()
    const startedAt = input.startedAt ?? Date.now()
    const pi = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO automation_runs
        (id, automation_id, workspace_id, collection_path, trigger_type, trigger_record_id, trigger_payload_json,
         cause_root_event_id, cause_depth, status, error_message, duration_ms, started_at, finished_at)
       VALUES (${pi.add(id)}, ${pi.add(input.automationId)}, ${pi.add(input.workspaceId)},
               ${pi.add(normalizeAutomationCollectionPath(input.collectionPath))}, ${pi.add(input.triggerType)},
               ${pi.add(input.triggerRecordId ?? '')}, ${pi.add(JSON.stringify(input.triggerPayload ?? {}))},
               ${pi.add(input.causeRootEventId ?? '')}, ${pi.add(input.causeDepth ?? 0)},
               ${pi.add(input.status)}, ${pi.add(input.errorMessage ?? '')},
               ${pi.add(input.durationMs ?? 0)}, ${pi.add(startedAt)}, ${pi.add(input.finishedAt ?? 0)})`,
      pi.params,
    )
    return {
      id,
      automationId: input.automationId,
      workspaceId: input.workspaceId,
      collectionPath: normalizeAutomationCollectionPath(input.collectionPath),
      triggerType: input.triggerType,
      triggerRecordId: input.triggerRecordId ?? '',
      triggerPayload: input.triggerPayload ?? {},
      causeRootEventId: input.causeRootEventId ?? '',
      causeDepth: input.causeDepth ?? 0,
      status: input.status,
      errorMessage: input.errorMessage ?? '',
      durationMs: input.durationMs ?? 0,
      startedAt,
      finishedAt: input.finishedAt ?? 0,
      steps: [],
    }
  }

  async finishRunAsync(
    runId: string,
    patch: { status: AutomationRunStatus; errorMessage?: string; durationMs: number; finishedAt?: number },
  ): Promise<void> {
    const driver = await this.ensureSchemaAsync()
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE automation_runs
       SET status = ${pu.add(patch.status)},
           error_message = ${pu.add((patch.errorMessage ?? '').slice(0, 2000))},
           duration_ms = ${pu.add(Math.max(0, Math.round(patch.durationMs)))},
           finished_at = ${pu.add(patch.finishedAt ?? Date.now())}
       WHERE id = ${pu.add(runId)}`,
      pu.params,
    )
  }

  async insertStepLogAsync(input: {
    runId: string
    stepIndex: number
    actionType: string
    status: AutomationStepStatus
    attempt?: number
    input?: Record<string, unknown>
    output?: Record<string, unknown>
    errorMessage?: string
    durationMs?: number
  }): Promise<AutomationStepLogView> {
    const driver = await this.ensureSchemaAsync()
    const id = allocateRecordId()
    const now = Date.now()
    const pi = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO automation_step_logs
        (id, run_id, step_index, action_type, status, attempt, next_retry_at, input_json, output_json, error_message, duration_ms, created_at)
       VALUES (${pi.add(id)}, ${pi.add(input.runId)}, ${pi.add(input.stepIndex)}, ${pi.add(input.actionType)},
               ${pi.add(input.status)}, ${pi.add(input.attempt ?? 1)}, 0,
               ${pi.add(JSON.stringify(input.input ?? {}))}, ${pi.add(JSON.stringify(input.output ?? {}))},
               ${pi.add((input.errorMessage ?? '').slice(0, 2000))}, ${pi.add(Math.max(0, Math.round(input.durationMs ?? 0)))},
               ${pi.add(now)})`,
      pi.params,
    )
    return {
      id,
      runId: input.runId,
      stepIndex: input.stepIndex,
      actionType: input.actionType,
      status: input.status,
      attempt: input.attempt ?? 1,
      nextRetryAt: 0,
      input: input.input ?? {},
      output: input.output ?? {},
      errorMessage: input.errorMessage ?? '',
      durationMs: Math.max(0, Math.round(input.durationMs ?? 0)),
      createdAt: now,
    }
  }

  async listRunsAsync(
    automationId: string,
    opts?: { limit?: number; status?: string },
  ): Promise<AutomationRunView[]> {
    if (!this.driver) return []
    const driver = await this.ensureSchemaAsync()
    const limit = Math.max(1, Math.min(100, Number(opts?.limit ?? 30) || 30))
    const p = createSqlParams(driver.dialect)
    const where: string[] = [`automation_id = ${p.add(automationId)}`]
    if (opts?.status && opts.status !== 'all') {
      where.push(`status = ${p.add(opts.status)}`)
    }
    const rows = await queryNativeOrFallback<RunSqlRow>(
      driver,
      `SELECT * FROM automation_runs WHERE ${where.join(' AND ')} ORDER BY started_at DESC LIMIT ${p.add(limit)}`,
      p.params,
    )
    if (!rows.length) return []
    const runIds = rows.map((r) => r.id)
    const ps = createSqlParams(driver.dialect)
    const stepRows = await queryNativeOrFallback<StepSqlRow>(
      driver,
      `SELECT * FROM automation_step_logs WHERE run_id ${ps.inList(runIds)} ORDER BY step_index ASC, created_at ASC`,
      ps.params,
    )
    const stepsByRun = new Map<string, AutomationStepLogView[]>()
    for (const s of stepRows) {
      const list = stepsByRun.get(s.run_id) ?? []
      list.push(rowToStepView(s))
      stepsByRun.set(s.run_id, list)
    }
    return rows.map((r) => rowToRunView(r, stepsByRun.get(r.id) ?? []))
  }

  async getRunAsync(runId: string): Promise<AutomationRunView | null> {
    if (!this.driver) return null
    const driver = await this.ensureSchemaAsync()
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<RunSqlRow>(
      driver,
      `SELECT * FROM automation_runs WHERE id = ${p.add(runId)}`,
      p.params,
    )
    if (!row) return null
    const ps = createSqlParams(driver.dialect)
    const stepRows = await queryNativeOrFallback<StepSqlRow>(
      driver,
      `SELECT * FROM automation_step_logs WHERE run_id = ${ps.add(runId)} ORDER BY step_index ASC, created_at ASC`,
      ps.params,
    )
    return rowToRunView(row, stepRows.map(rowToStepView))
  }

  async deleteWorkspaceDataAsync(workspaceId: string): Promise<void> {
    if (!this.driver) return
    const driver = await this.ensureSchemaAsync()
    const p1 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM automation_webhooks WHERE workspace_id = ${p1.add(workspaceId)}`, p1.params)
    const p2 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM automation_schedules WHERE workspace_id = ${p2.add(workspaceId)}`, p2.params)
    const p3 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM automation_runs WHERE workspace_id = ${p3.add(workspaceId)}`, p3.params)
    const p4 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM automations WHERE workspace_id = ${p4.add(workspaceId)}`, p4.params)
    this.invalidateCache(workspaceId)
  }
}
