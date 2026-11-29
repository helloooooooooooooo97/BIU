/**
 * 统一的资源启用范围与代理覆盖模型（/plugins、/mcp、/skills 共用）。
 *
 * 两层正交维度：
 * 1. 谁启用（Who）：
 *    - workspace（空间默认启用，空间管理员 owner/admin 可设，非私人记录）
 *    - account（个人覆盖，任何成员可针对自己设为开启/关闭或自定义 Agent 范围，也可清除恢复继承空间默认）
 * 2. 对谁生效（Target，用于 mcp / skill）：
 *    - all（全部 Agent）
 *    - selected（指定 Agent 列表）
 *    - manual（仅手动触发，不自动注入系统提示词/默认列表，显式调用时仍可用）
 * 3. 单个 Agent 反向覆盖（agent）：
 *    - inherit（继承上述规则）
 *    - on（对该 Agent 强制开启，即使全局/个人默认为关闭或 manual）
 *    - off（对该 Agent 强制屏蔽，即使全局/个人默认为 all）
 */

type DatabaseSync = import('node:sqlite').DatabaseSync

export type ActivationResourceKind = 'plugin' | 'mcp' | 'skill'
export type ActivationScopeKind = 'workspace' | 'account' | 'agent'
export type ActivationTargetMode = 'all' | 'selected' | 'manual'
export type AgentOverrideState = 'inherit' | 'on' | 'off'

export interface ActivationRule {
  enabled: boolean
  targetMode: ActivationTargetMode
  agentIds: string[]
  updatedBy?: string
  updatedAt?: number
}

export interface ResourceActivationRow {
  workspaceId: string
  resourceKind: ActivationResourceKind
  resourceId: string
  scopeKind: ActivationScopeKind
  accountId: string
  agentId: string
  enabled: boolean
  targetMode: ActivationTargetMode
  agentIds: string[]
  updatedBy: string
  updatedAt: number
}

export interface ResourceActivationBundle {
  workspaceDefault: ActivationRule | null
  personalOverride: ActivationRule | null
  agentOverrides: Map<string, 'on' | 'off'>
}

export interface EffectiveViewerActivation {
  enabled: boolean
  targetMode: ActivationTargetMode
  agentIds: string[]
  source: 'workspace' | 'personal' | 'legacy' | 'agent-only' | 'off'
  summary: string
  workspaceDefault: ActivationRule | null
  personalOverride: ActivationRule | null
  agentOnIds: string[]
  agentOffIds: string[]
}

export interface EffectiveAgentActivation {
  active: boolean
  autoInject: boolean
  reason: 'agent-on' | 'agent-off' | 'all' | 'selected' | 'manual' | 'off'
  sourceLabel: string
  agentOverride: AgentOverrideState
  inheritedActive: boolean
  inheritedAutoInject: boolean
  inheritedSourceLabel: string
}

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
    source: EffectiveViewerActivation['source']
    workspaceDefaultEnabled: boolean
    agentOnCount: number
  },
): string {
  if (!opts.enabled) {
    if (opts.agentOnCount > 0 && kind !== 'plugin') {
      return `仅代理单独开启 (${opts.agentOnCount})`
    }
    if (opts.workspaceDefaultEnabled && opts.source === 'personal') {
      return '空间默认（已个人关闭）'
    }
    return '停用'
  }
  const who = opts.source === 'workspace' ? '空间默认' : '仅自己'
  if (kind === 'plugin') return who
  if (opts.targetMode === 'manual') return `${who} · 仅手动`
  if (opts.targetMode === 'selected') return `${who} · ${opts.agentIds.length} 个代理`
  return `${who} · 全部代理`
}

export function resolveViewerActivation(
  kind: ActivationResourceKind,
  bundle: ResourceActivationBundle,
  legacyEnabled: boolean,
): EffectiveViewerActivation {
  const ws = bundle.workspaceDefault
  const personal = bundle.personalOverride
  const agentOnIds: string[] = []
  const agentOffIds: string[] = []
  for (const [agentId, state] of bundle.agentOverrides.entries()) {
    if (state === 'on') agentOnIds.push(agentId)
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
    source = 'personal'
  } else if (ws) {
    enabled = ws.enabled
    targetMode = normalizeTargetMode(ws.targetMode, kind)
    agentIds = ws.agentIds
    source = 'workspace'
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
      source,
      workspaceDefaultEnabled: Boolean(ws?.enabled),
      agentOnCount: agentOnIds.length,
    }),
    workspaceDefault: ws,
    personalOverride: personal,
    agentOnIds,
    agentOffIds,
  }
}

export function resolveAgentActivation(
  kind: ActivationResourceKind,
  bundle: ResourceActivationBundle,
  opts: {
    agentId: string
    /** 当前触发人是否为该 Agent 的归属人（或本机单人模式）。群聊里他人 @ 时应为 false，避免泄露归属人的个人开关。 */
    usePersonalOverride: boolean
    legacyEnabled: boolean
  },
): EffectiveAgentActivation {
  const ws = bundle.workspaceDefault
  const personal = opts.usePersonalOverride ? bundle.personalOverride : null
  const baseRule = personal ?? ws
  const baseSource = personal ? '个人默认' : ws ? '空间默认' : opts.legacyEnabled ? '默认开启' : '默认关闭'
  const baseEnabled = baseRule ? baseRule.enabled : opts.legacyEnabled
  const baseMode = baseRule ? normalizeTargetMode(baseRule.targetMode, kind) : 'all'
  const baseAgents = baseRule ? baseRule.agentIds : []

  let inheritedActive = false
  let inheritedAutoInject = false
  let inheritedReason: EffectiveAgentActivation['reason'] = 'off'
  let inheritedSourceLabel = '默认关闭'

  if (!baseEnabled) {
    inheritedActive = false
    inheritedAutoInject = false
    inheritedReason = 'off'
    inheritedSourceLabel = ws?.enabled && personal && !personal.enabled ? '空间默认（个人已关）' : '默认关闭'
  } else if (kind === 'plugin' || baseMode === 'all') {
    inheritedActive = true
    inheritedAutoInject = true
    inheritedReason = 'all'
    inheritedSourceLabel = baseSource
  } else if (baseMode === 'manual') {
    inheritedActive = true
    inheritedAutoInject = false
    inheritedReason = 'manual'
    inheritedSourceLabel = `${baseSource} · 仅手动`
  } else {
    const hit = baseAgents.includes(opts.agentId)
    inheritedActive = hit
    inheritedAutoInject = hit
    inheritedReason = hit ? 'selected' : 'off'
    inheritedSourceLabel = hit ? `${baseSource} · 指定代理` : `${baseSource} · 未选中此代理`
  }

  const agentOverride: AgentOverrideState = bundle.agentOverrides.get(opts.agentId) ?? 'inherit'
  if (agentOverride === 'on') {
    return {
      active: true,
      autoInject: true,
      reason: 'agent-on',
      sourceLabel: '本代理单独开启',
      agentOverride: 'on',
      inheritedActive,
      inheritedAutoInject,
      inheritedSourceLabel,
    }
  }
  if (agentOverride === 'off') {
    return {
      active: false,
      autoInject: false,
      reason: 'agent-off',
      sourceLabel: '本代理已屏蔽',
      agentOverride: 'off',
      inheritedActive,
      inheritedAutoInject,
      inheritedSourceLabel,
    }
  }
  return {
    active: inheritedActive,
    autoInject: inheritedAutoInject,
    reason: inheritedReason,
    sourceLabel: inheritedSourceLabel,
    agentOverride: 'inherit',
    inheritedActive,
    inheritedAutoInject,
    inheritedSourceLabel,
  }
}

export class ResourceActivationStore {
  constructor(private readonly db: DatabaseSync) {}

  private ensureTable() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS resource_activations (
        workspace_id TEXT NOT NULL,
        resource_kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 0,
        target_mode TEXT NOT NULL DEFAULT 'all',
        agent_ids_json TEXT NOT NULL DEFAULT '[]',
        updated_by TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, resource_kind, resource_id, scope_kind, account_id, agent_id)
      );
      CREATE INDEX IF NOT EXISTS resource_activations_lookup
        ON resource_activations(workspace_id, resource_kind, resource_id);
      CREATE INDEX IF NOT EXISTS resource_activations_agent
        ON resource_activations(workspace_id, agent_id, resource_kind);
    `)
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

  setRule(input: {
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
    this.ensureTable()
    const workspaceId = input.workspaceId.trim() || 'default'
    const resourceId = input.resourceId.trim()
    if (!resourceId) throw new Error('resourceId is required')
    const accountId = input.scopeKind === 'workspace' ? '' : (input.accountId ?? '').trim() || 'local'
    const agentId = input.scopeKind === 'agent' ? (input.agentId ?? '').trim() : ''
    if (input.scopeKind === 'agent' && !agentId) throw new Error('agentId is required for agent override')
    const targetMode = normalizeTargetMode(input.targetMode, input.resourceKind)
    const agentIds = targetMode === 'selected' ? normalizeAgentIds(input.agentIds) : []
    const now = input.now ?? Date.now()
    const updatedBy = (input.updatedBy ?? accountId).trim()
    this.db
      .prepare(
        `INSERT INTO resource_activations (
           workspace_id, resource_kind, resource_id, scope_kind, account_id, agent_id,
           enabled, target_mode, agent_ids_json, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, resource_kind, resource_id, scope_kind, account_id, agent_id)
         DO UPDATE SET
           enabled = excluded.enabled,
           target_mode = excluded.target_mode,
           agent_ids_json = excluded.agent_ids_json,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        workspaceId,
        input.resourceKind,
        resourceId,
        input.scopeKind,
        accountId,
        agentId,
        input.enabled ? 1 : 0,
        targetMode,
        JSON.stringify(agentIds),
        updatedBy,
        now,
      )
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

  clearRule(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    scopeKind: ActivationScopeKind
    accountId?: string
    agentId?: string
  }) {
    this.ensureTable()
    const workspaceId = input.workspaceId.trim() || 'default'
    const resourceId = input.resourceId.trim()
    const accountId = input.scopeKind === 'workspace' ? '' : (input.accountId ?? '').trim() || 'local'
    const agentId = input.scopeKind === 'agent' ? (input.agentId ?? '').trim() : ''
    this.db
      .prepare(
        `DELETE FROM resource_activations
         WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ?
           AND scope_kind = ? AND account_id = ? AND agent_id = ?`,
      )
      .run(workspaceId, input.resourceKind, resourceId, input.scopeKind, accountId, agentId)
  }

  deleteResource(resourceKind: ActivationResourceKind, resourceId: string, workspaceId?: string) {
    this.ensureTable()
    const cleanId = resourceId.trim()
    if (!cleanId) return
    if (workspaceId?.trim()) {
      this.db
        .prepare(
          `DELETE FROM resource_activations
           WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ?`,
        )
        .run(workspaceId.trim(), resourceKind, cleanId)
    } else {
      this.db
        .prepare(`DELETE FROM resource_activations WHERE resource_kind = ? AND resource_id = ?`)
        .run(resourceKind, cleanId)
    }
  }

  bundleFor(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    accountId?: string
    agentOwnerAccountId?: string
  }): ResourceActivationBundle {
    this.ensureTable()
    const workspaceId = input.workspaceId.trim() || 'default'
    const accountId = (input.accountId ?? '').trim() || 'local'
    const agentAccountId = (input.agentOwnerAccountId ?? '').trim() || accountId
    const rows = this.db
      .prepare(
        `SELECT * FROM resource_activations
         WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ?`,
      )
      .all(workspaceId, input.resourceKind, input.resourceId.trim()) as Array<Record<string, unknown>>
    return this.buildBundle(rows.map((r) => this.toRow(r)), accountId, agentAccountId)
  }

  bundlesForKind(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    accountId?: string
    agentOwnerAccountId?: string
  }): Map<string, ResourceActivationBundle> {
    this.ensureTable()
    const workspaceId = input.workspaceId.trim() || 'default'
    const accountId = (input.accountId ?? '').trim() || 'local'
    const agentAccountId = (input.agentOwnerAccountId ?? '').trim() || accountId
    const rows = this.db
      .prepare(
        `SELECT * FROM resource_activations
         WHERE workspace_id = ? AND resource_kind = ?`,
      )
      .all(workspaceId, input.resourceKind) as Array<Record<string, unknown>>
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
    let workspaceDefault: ActivationRule | null = null
    let personalOverride: ActivationRule | null = null
    const agentOverrides = new Map<string, 'on' | 'off'>()
    for (const row of rows) {
      if (row.scopeKind === 'workspace') {
        workspaceDefault = {
          enabled: row.enabled,
          targetMode: row.targetMode,
          agentIds: row.agentIds,
          updatedBy: row.updatedBy,
          updatedAt: row.updatedAt,
        }
      } else if (row.scopeKind === 'account' && row.accountId === accountId) {
        personalOverride = {
          enabled: row.enabled,
          targetMode: row.targetMode,
          agentIds: row.agentIds,
          updatedBy: row.updatedBy,
          updatedAt: row.updatedAt,
        }
      } else if (row.scopeKind === 'agent' && row.agentId) {
        if (row.accountId === agentAccountId || row.accountId === accountId) {
          // 若 agentOwner 与 viewer 不同，优先归属人的代理覆盖
          if (!agentOverrides.has(row.agentId) || row.accountId === agentAccountId) {
            agentOverrides.set(row.agentId, row.enabled ? 'on' : 'off')
          }
        }
      }
    }
    return { workspaceDefault, personalOverride, agentOverrides }
  }

  workspaceDefaultEnabledIds(resourceKind: ActivationResourceKind, workspaceId?: string): string[] {
    this.ensureTable()
    const rows = workspaceId?.trim()
      ? (this.db
          .prepare(
            `SELECT DISTINCT resource_id FROM resource_activations
             WHERE workspace_id = ? AND resource_kind = ? AND scope_kind = 'workspace' AND enabled = 1
             ORDER BY resource_id`,
          )
          .all(workspaceId.trim(), resourceKind) as Array<{ resource_id: string }>)
      : (this.db
          .prepare(
            `SELECT DISTINCT resource_id FROM resource_activations
             WHERE resource_kind = ? AND scope_kind = 'workspace' AND enabled = 1
             ORDER BY resource_id`,
          )
          .all(resourceKind) as Array<{ resource_id: string }>)
    return rows.map((r) => r.resource_id)
  }

  hasAnyEnabledRule(workspaceId: string, resourceKind: ActivationResourceKind, resourceId: string): boolean {
    this.ensureTable()
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM resource_activations
         WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ? AND enabled = 1
         LIMIT 1`,
      )
      .get(workspaceId.trim() || 'default', resourceKind, resourceId.trim()) as { ok?: number } | undefined
    return Boolean(row)
  }
}

export function emptyActivationBundle(): ResourceActivationBundle {
  return { workspaceDefault: null, personalOverride: null, agentOverrides: new Map() }
}
