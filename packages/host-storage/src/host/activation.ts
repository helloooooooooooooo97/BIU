/**
 * 统一的资源启用模型（/plugins、/mcp、/skills 共用，无动态继承）：
 *
 * - account：每个账号对资源独立的个人开/关与（针对 mcp / skill 的）生效代理范围（all / selected / manual）
 * - agent：单个 Agent 的独立开/关（直接生效，不存在继承与覆盖链）
 * - 批量启停（群聊 / 成员视图 / Agent 视图）通过一次性写入对应 account / agent 独立开关完成。
 */

import type {
  ActivationResourceKind,
  ActivationRule,
  ActivationScopeKind,
  ActivationTargetMode,
  EffectiveAgentActivation,
  EffectiveViewerActivation,
  ResourceActivationBundle,
  ResourceActivationRow,
  ResourceActivationStorePort,
  SqlDriverPort,
} from '@biu/host-runtime/ports'
import { bigIntTypeSql, executeNativeOrFallback, upsertSql } from './sql-portable.ts'

export type {
  ActivationResourceKind,
  ActivationRule,
  ActivationScopeKind,
  ActivationTargetMode,
  EffectiveAgentActivation,
  EffectiveViewerActivation,
  ResourceActivationBundle,
  ResourceActivationRow,
  ResourceActivationStorePort,
}

const ensuredActivationDrivers = new WeakSet<SqlDriverPort>()
const ensuringActivationDrivers = new WeakMap<SqlDriverPort, Promise<void>>()

export function normalizeTargetMode(raw: unknown, kind: ActivationResourceKind): ActivationTargetMode {
  if (kind === 'plugin') return 'all'
  const val = String(raw ?? '').trim().toLowerCase()
  if (val === 'selected' || val === 'manual' || val === 'all') return val
  return 'all'
}

export function normalizeAgentIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const id = String(item ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= 200) break
  }
  return out
}

function parseAgentIdsJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    return normalizeAgentIds(JSON.parse(raw))
  } catch {
    return []
  }
}

export function formatViewerActivationSummary(
  kind: ActivationResourceKind,
  opts: {
    enabled: boolean
    targetMode: ActivationTargetMode
    agentIds: string[]
    agentOnCount: number
  },
): string {
  if (!opts.enabled) {
    if (opts.agentOnCount > 0 && kind !== 'plugin') {
      return `已开启 (${opts.agentOnCount} 个代理)`
    }
    return '停用'
  }
  if (kind === 'plugin') return '已启用'
  if (opts.targetMode === 'manual') return '仅手动'
  if (opts.targetMode === 'selected') return `${opts.agentIds.length} 个代理`
  return '全部代理'
}

export function resolveViewerActivation(
  kind: ActivationResourceKind,
  bundle: ResourceActivationBundle,
  legacyEnabled: boolean,
): EffectiveViewerActivation {
  const personal = bundle.personalRule
  const agentOnIds: string[] = []
  const agentOffIds: string[] = []
  for (const [agentId, on] of bundle.agentRules.entries()) {
    if (on) agentOnIds.push(agentId)
    else agentOffIds.push(agentId)
  }
  agentOnIds.sort()
  agentOffIds.sort()

  let enabled: boolean
  let targetMode: ActivationTargetMode
  let agentIds: string[]
  let source: EffectiveViewerActivation['source']

  if (personal) {
    enabled = personal.enabled
    targetMode = normalizeTargetMode(personal.targetMode, kind)
    agentIds = personal.agentIds
    source = personal.enabled ? 'personal' : 'off'
  } else {
    enabled = legacyEnabled
    targetMode = 'all'
    agentIds = []
    source = legacyEnabled ? 'legacy' : 'off'
  }

  if (!enabled && agentOnIds.length > 0 && kind !== 'plugin') {
    source = 'agent-only'
  }

  return {
    enabled,
    targetMode,
    agentIds,
    source,
    summary: formatViewerActivationSummary(kind, {
      enabled,
      targetMode,
      agentIds,
      agentOnCount: agentOnIds.length,
    }),
    personalRule: personal,
    agentOnIds,
    agentOffIds,
  }
}

export function resolveAgentActivation(
  kind: ActivationResourceKind,
  bundle: ResourceActivationBundle,
  opts: {
    agentId: string
    usePersonalOverride: boolean
    legacyEnabled: boolean
  },
): EffectiveAgentActivation {
  const explicitAgent = bundle.agentRules.get(opts.agentId)
  if (explicitAgent === true) {
    return {
      active: true,
      autoInject: true,
      reason: 'agent-on',
      sourceLabel: '已开启',
    }
  }
  if (explicitAgent === false) {
    return {
      active: false,
      autoInject: false,
      reason: 'agent-off',
      sourceLabel: '已关闭',
    }
  }

  const personal = opts.usePersonalOverride ? bundle.personalRule : null
  const baseEnabled = personal ? personal.enabled : opts.legacyEnabled
  const baseMode = personal ? normalizeTargetMode(personal.targetMode, kind) : 'all'
  const baseAgents = personal ? personal.agentIds : []

  if (!baseEnabled) {
    return {
      active: false,
      autoInject: false,
      reason: 'off',
      sourceLabel: '已关闭',
    }
  }
  if (kind === 'plugin' || baseMode === 'all') {
    return {
      active: true,
      autoInject: true,
      reason: 'all',
      sourceLabel: '已开启',
    }
  }
  if (baseMode === 'manual') {
    return {
      active: true,
      autoInject: false,
      reason: 'manual',
      sourceLabel: '仅手动',
    }
  }
  const hit = baseAgents.includes(opts.agentId)
  return {
    active: hit,
    autoInject: hit,
    reason: hit ? 'selected' : 'off',
    sourceLabel: hit ? '已开启' : '已关闭',
  }
}

export class ResourceActivationStore implements ResourceActivationStorePort {
  private sql: SqlDriverPort

  constructor(sql: SqlDriverPort) {
    this.sql = sql
  }

  setSqlDriver(sql: SqlDriverPort) {
    this.sql = sql
  }

  private async ensureTableAsync(sql: SqlDriverPort): Promise<void> {
    if (ensuredActivationDrivers.has(sql)) return
    const inflight = ensuringActivationDrivers.get(sql)
    if (inflight) return inflight
    const intType = bigIntTypeSql(sql.dialect)
    const task = sql
      .execRaw(`
        CREATE TABLE IF NOT EXISTS resource_activations (
          workspace_id TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          scope_kind TEXT NOT NULL,
          account_id TEXT NOT NULL DEFAULT '',
          agent_id TEXT NOT NULL DEFAULT '',
          enabled ${intType} NOT NULL DEFAULT 0,
          target_mode TEXT NOT NULL DEFAULT 'all',
          agent_ids_json TEXT NOT NULL DEFAULT '[]',
          updated_by TEXT NOT NULL DEFAULT '',
          updated_at ${intType} NOT NULL,
          PRIMARY KEY (workspace_id, resource_kind, resource_id, scope_kind, account_id, agent_id)
        );
        CREATE INDEX IF NOT EXISTS resource_activations_lookup
          ON resource_activations(workspace_id, resource_kind, resource_id);
        CREATE INDEX IF NOT EXISTS resource_activations_agent
          ON resource_activations(workspace_id, agent_id, resource_kind);
        CREATE INDEX IF NOT EXISTS resource_activations_account
          ON resource_activations(workspace_id, resource_kind, account_id);
      `)
      .then(() => {
        ensuredActivationDrivers.add(sql)
      })
      .finally(() => {
        ensuringActivationDrivers.delete(sql)
      })
    ensuringActivationDrivers.set(sql, task)
    return task
  }

  private toRow(raw: Record<string, unknown>): ResourceActivationRow {
    const kind = String(raw.resource_kind ?? 'skill') as ActivationResourceKind
    return {
      workspaceId: String(raw.workspace_id ?? ''),
      resourceKind: kind,
      resourceId: String(raw.resource_id ?? ''),
      scopeKind: String(raw.scope_kind ?? 'account') as ActivationScopeKind,
      accountId: String(raw.account_id ?? ''),
      agentId: String(raw.agent_id ?? ''),
      enabled: Number(raw.enabled ?? 0) === 1,
      targetMode: normalizeTargetMode(raw.target_mode, kind),
      agentIds: parseAgentIdsJson(raw.agent_ids_json),
      updatedBy: String(raw.updated_by ?? ''),
      updatedAt: Number(raw.updated_at ?? 0),
    }
  }

  private normalizeSetRuleInput(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    scopeKind: ActivationScopeKind
    accountId?: string
    agentId?: string
    enabled: boolean
    targetMode?: ActivationTargetMode
    agentIds?: string[]
    updatedBy?: string
    now?: number
  }): ResourceActivationRow {
    const workspaceId = input.workspaceId.trim() || 'default'
    const resourceId = input.resourceId.trim()
    if (!resourceId) throw new Error('resourceId is required')
    const accountId = (input.accountId ?? '').trim() || 'local'
    const agentId = input.scopeKind === 'agent' ? (input.agentId ?? '').trim() : ''
    if (input.scopeKind === 'agent' && !agentId) throw new Error('agentId is required for agent rule')
    const targetMode = normalizeTargetMode(input.targetMode, input.resourceKind)
    const agentIds = targetMode === 'selected' ? normalizeAgentIds(input.agentIds) : []
    const now = input.now ?? Date.now()
    const updatedBy = (input.updatedBy ?? accountId).trim()
    return {
      workspaceId,
      resourceKind: input.resourceKind,
      resourceId,
      scopeKind: input.scopeKind,
      accountId,
      agentId,
      enabled: input.enabled,
      targetMode,
      agentIds,
      updatedBy,
      updatedAt: now,
    }
  }

  async setRuleAsync(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    scopeKind: ActivationScopeKind
    accountId?: string
    agentId?: string
    enabled: boolean
    targetMode?: ActivationTargetMode
    agentIds?: string[]
    updatedBy?: string
    now?: number
  }): Promise<ResourceActivationRow> {
    await this.ensureTableAsync(this.sql)
    const row = this.normalizeSetRuleInput(input)
    await executeNativeOrFallback(
      this.sql,
      upsertSql({
        table: 'resource_activations',
        columns: [
          'workspace_id',
          'resource_kind',
          'resource_id',
          'scope_kind',
          'account_id',
          'agent_id',
          'enabled',
          'target_mode',
          'agent_ids_json',
          'updated_by',
          'updated_at',
        ],
        dialect: this.sql.dialect,
        conflictColumns: [
          'workspace_id',
          'resource_kind',
          'resource_id',
          'scope_kind',
          'account_id',
          'agent_id',
        ],
      }),
      [
        row.workspaceId,
        row.resourceKind,
        row.resourceId,
        row.scopeKind,
        row.accountId,
        row.agentId,
        row.enabled ? 1 : 0,
        row.targetMode,
        JSON.stringify(row.agentIds),
        row.updatedBy,
        row.updatedAt,
      ],
    )
    return row
  }

  async clearRuleAsync(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    scopeKind: ActivationScopeKind
    accountId?: string
    agentId?: string
  }): Promise<void> {
    await this.ensureTableAsync(this.sql)
    const workspaceId = input.workspaceId.trim() || 'default'
    const resourceId = input.resourceId.trim()
    const accountId = (input.accountId ?? '').trim() || 'local'
    const agentId = input.scopeKind === 'agent' ? (input.agentId ?? '').trim() : ''
    await this.sql.execute(
      `DELETE FROM resource_activations
       WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ?
         AND scope_kind = ? AND account_id = ? AND agent_id = ?`,
      [workspaceId, input.resourceKind, resourceId, input.scopeKind, accountId, agentId],
    )
  }

  async deleteResourceAsync(
    resourceKind: ActivationResourceKind,
    resourceId: string,
    workspaceId?: string,
  ): Promise<void> {
    await this.ensureTableAsync(this.sql)
    const cleanId = resourceId.trim()
    if (!cleanId) return
    if (workspaceId?.trim()) {
      await this.sql.execute(
        `DELETE FROM resource_activations
         WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ?`,
        [workspaceId.trim(), resourceKind, cleanId],
      )
    } else {
      await this.sql.execute(`DELETE FROM resource_activations WHERE resource_kind = ? AND resource_id = ?`, [
        resourceKind,
        cleanId,
      ])
    }
  }

  /** Strictly workspace-scoped async deletion; never touches other workspaces' activation rules. */
  async deleteResourceForWorkspaceAsync(
    workspaceId: string,
    resourceKind: ActivationResourceKind,
    resourceId: string,
  ): Promise<void> {
    const cleanWs = workspaceId.trim()
    const cleanId = resourceId.trim()
    if (!cleanWs || !cleanId) return
    await this.deleteResourceAsync(resourceKind, cleanId, cleanWs)
  }

  async bundleForAsync(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    accountId?: string
    agentOwnerAccountId?: string
  }): Promise<ResourceActivationBundle> {
    await this.ensureTableAsync(this.sql)
    const workspaceId = input.workspaceId.trim() || 'default'
    const accountId = (input.accountId ?? '').trim() || 'local'
    const agentAccountId = (input.agentOwnerAccountId ?? '').trim() || accountId
    const resourceId = input.resourceId.trim()
    const rows =
      agentAccountId === accountId
        ? await this.sql.query<Record<string, unknown>>(
            `SELECT * FROM resource_activations
             WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ? AND account_id = ?`,
            [workspaceId, input.resourceKind, resourceId, accountId],
          )
        : await this.sql.query<Record<string, unknown>>(
            `SELECT * FROM resource_activations
             WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ? AND account_id IN (?, ?)`,
            [workspaceId, input.resourceKind, resourceId, accountId, agentAccountId],
          )
    return this.buildBundle(rows.map((r) => this.toRow(r)), accountId, agentAccountId)
  }

  async bundlesForKindAsync(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    accountId?: string
    agentOwnerAccountId?: string
  }): Promise<Map<string, ResourceActivationBundle>> {
    await this.ensureTableAsync(this.sql)
    const workspaceId = input.workspaceId.trim() || 'default'
    const accountId = (input.accountId ?? '').trim() || 'local'
    const agentAccountId = (input.agentOwnerAccountId ?? '').trim() || accountId
    const rows =
      agentAccountId === accountId
        ? await this.sql.query<Record<string, unknown>>(
            `SELECT * FROM resource_activations
             WHERE workspace_id = ? AND resource_kind = ? AND account_id = ?`,
            [workspaceId, input.resourceKind, accountId],
          )
        : await this.sql.query<Record<string, unknown>>(
            `SELECT * FROM resource_activations
             WHERE workspace_id = ? AND resource_kind = ? AND account_id IN (?, ?)`,
            [workspaceId, input.resourceKind, accountId, agentAccountId],
          )
    return this.groupBundles(rows, accountId, agentAccountId)
  }

  private groupBundles(
    rows: Array<Record<string, unknown>>,
    accountId: string,
    agentAccountId: string,
  ): Map<string, ResourceActivationBundle> {
    const grouped = new Map<string, ResourceActivationRow[]>()
    for (const raw of rows) {
      const row = this.toRow(raw)
      const list = grouped.get(row.resourceId)
      if (list) list.push(row)
      else grouped.set(row.resourceId, [row])
    }
    const out = new Map<string, ResourceActivationBundle>()
    for (const [id, list] of grouped.entries()) {
      out.set(id, this.buildBundle(list, accountId, agentAccountId))
    }
    return out
  }

  private buildBundle(
    rows: ResourceActivationRow[],
    accountId: string,
    agentAccountId: string,
  ): ResourceActivationBundle {
    let personalRule: ActivationRule | null = null
    const agentRules = new Map<string, boolean>()
    for (const row of rows) {
      if (row.scopeKind === 'account' && row.accountId === accountId) {
        personalRule = {
          enabled: row.enabled,
          targetMode: row.targetMode,
          agentIds: row.agentIds,
          updatedBy: row.updatedBy,
          updatedAt: row.updatedAt,
        }
      } else if (row.scopeKind === 'agent' && row.agentId) {
        if (row.accountId === agentAccountId || row.accountId === accountId) {
          if (!agentRules.has(row.agentId) || row.accountId === agentAccountId) {
            agentRules.set(row.agentId, row.enabled)
          }
        }
      }
    }
    return { personalRule, agentRules }
  }

  async hasAnyEnabledRuleAsync(
    workspaceId: string,
    resourceKind: ActivationResourceKind,
    resourceId: string,
  ): Promise<boolean> {
    await this.ensureTableAsync(this.sql)
    const row = await this.sql.queryOne<{ ok?: number }>(
      `SELECT 1 AS ok FROM resource_activations
       WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ?
         AND scope_kind IN ('account', 'agent') AND enabled = 1
       LIMIT 1`,
      [workspaceId.trim() || 'default', resourceKind, resourceId.trim()],
    )
    return Boolean(row)
  }

  /** Async check whether any workspace (optionally excluding one workspace or account) still has an enabled rule. */
  async hasAnyEnabledRuleAcrossWorkspacesAsync(
    resourceKind: ActivationResourceKind,
    resourceId: string,
    exclude?: { workspaceId?: string; accountId?: string },
  ): Promise<boolean> {
    await this.ensureTableAsync(this.sql)
    const cleanId = resourceId.trim()
    if (!cleanId) return false
    const exWs = exclude?.workspaceId?.trim() ?? ''
    const exAcct = exclude?.accountId?.trim() ?? ''
    if (exWs && exAcct) {
      const row = await this.sql.queryOne<{ ok?: number }>(
        `SELECT 1 AS ok FROM resource_activations
         WHERE resource_kind = ? AND resource_id = ?
           AND scope_kind IN ('account', 'agent') AND enabled = 1
           AND NOT (workspace_id = ? AND account_id = ?)
         LIMIT 1`,
        [resourceKind, cleanId, exWs, exAcct],
      )
      return Boolean(row)
    }
    if (exWs) {
      const row = await this.sql.queryOne<{ ok?: number }>(
        `SELECT 1 AS ok FROM resource_activations
         WHERE resource_kind = ? AND resource_id = ?
           AND scope_kind IN ('account', 'agent') AND enabled = 1
           AND workspace_id != ?
         LIMIT 1`,
        [resourceKind, cleanId, exWs],
      )
      return Boolean(row)
    }
    const row = await this.sql.queryOne<{ ok?: number }>(
      `SELECT 1 AS ok FROM resource_activations
       WHERE resource_kind = ? AND resource_id = ?
         AND scope_kind IN ('account', 'agent') AND enabled = 1
       LIMIT 1`,
      [resourceKind, cleanId],
    )
    return Boolean(row)
  }
}

export function emptyActivationBundle(): ResourceActivationBundle {
  return { personalRule: null, agentRules: new Map() }
}
