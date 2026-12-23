import type { Context } from 'cordis'
import {
  normalizeAutomationCollectionPath,
  redactActionSecrets,
  type AutomationAction,
  type AutomationConditionMode,
  type AutomationScope,
  type AutomationStatus,
  type AutomationTrigger,
  type CollectionListQuery,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import { AUTOMATIONS_COLLECTION_PATH } from '../../paths.ts'
import type { SavedViewsStore } from '../saved-views.ts'
import {
  canManageAutomationRule,
  canSeeAutomationRule,
  resolveAutomationActorAsync,
  type AutomationActor,
} from './auth.ts'
import type { AutomationEngine } from './engine.ts'
import type { AutomationsStore, StoredAutomationRule } from './store.ts'

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return fallback
    return JSON.parse(trimmed) as T
  }
  return raw as T
}

function ruleToRecord(rule: StoredAutomationRule): DbRecord {
  const safeActions = redactActionSecrets(rule.actions, false)
  return {
    id: rule.id,
    title: rule.name,
    description: rule.description,
    collectionPath: rule.collectionPath,
    scope: rule.scope,
    status: rule.status,
    conditionMode: rule.conditionMode,
    scopeViewId: rule.scopeViewId,
    triggerType: rule.triggerType,
    trigger: JSON.stringify(rule.trigger),
    conditionTree: JSON.stringify(rule.conditionTree),
    actions: JSON.stringify(safeActions),
    cooldownSec: rule.cooldownSec,
    runAsAccountId: rule.runAsAccountId,
    lastRunAt: rule.lastRunAt || null,
    lastRunStatus: rule.lastRunStatus,
    consecutiveErrors: rule.consecutiveErrors,
    revision: rule.revision,
    createdBy: rule.createdBy ? { accountId: rule.createdBy } : null,
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  }
}

function permissionError(message: string): Error & { status: number } {
  const err = new Error(`permission denied: ${message}`) as Error & { status: number }
  err.status = 403
  return err
}

function assertViewReadable(
  savedViews: SavedViewsStore | undefined,
  actor: AutomationActor,
  collectionPath: string,
  conditionMode: AutomationConditionMode | undefined,
  scopeViewId: string | undefined,
): void {
  if (conditionMode !== 'view_ref' || !scopeViewId) return
  if (!savedViews) return
  const views = savedViews.clientViewsFor(
    normalizeAutomationCollectionPath(collectionPath),
    actor.accountId || undefined,
    actor.workspaceId,
  )
  const found = views.find((v) => String(v.id) === scopeViewId)
  if (!found) {
    throw permissionError(`无权引用视图 ${scopeViewId} 或该视图不存在`)
  }
}

export function automationsCollection(
  ctx: Context,
  store: AutomationsStore,
  engine: AutomationEngine,
  opts: {
    getSavedViews: () => SavedViewsStore | undefined
    activeDataLocation: () => 'device' | 'cloud' | string
  },
): CollectionSpec {
  const resolveActor = () => resolveAutomationActorAsync(ctx, opts.activeDataLocation)

  return {
    id: 'automations',
    path: AUTOMATIONS_COLLECTION_PATH,
    label: '自动化',
    view: {
      moduleId: 'automations-db',
      route: '/db-automations',
      title: '自动化',
      inspector: true,
      blurb:
        '工作区自动化规则（独立权限，不支持公开分享）。管理权限跟规则本身的 scope（personal / workspace）走，执行身份固定绑定 runAsAccountId（只读）。绑定视图 view_ref 仅作可选筛选条件引用。Webhook 凭证与动作密钥在文件系统中自动脱敏，如需轮换密钥或查看运行记录请使用 /api/db/automations。',
      order: 33,
      icon: 'bolt',
    },
    records: {
      create: true,
      update: true,
      delete: true,
      share: false,
      batchPermissions: false,
      allocateId: false,
    },
    schema: {
      labelField: 'title',
      columns: [
        'title',
        'collectionPath',
        'status',
        'scope',
        'triggerType',
        'conditionMode',
        'lastRunAt',
        'lastRunStatus',
      ],
      fields: {
        title: { type: 'string', label: '名称', writable: true },
        description: { type: 'string', label: '描述', writable: true },
        collectionPath: { type: 'string', label: '目标表', writable: true },
        scope: { type: 'select', label: '归属', writable: true, enum: ['personal', 'workspace'] },
        status: {
          type: 'select',
          label: '状态',
          writable: true,
          enum: [
            'enabled',
            'disabled',
            'paused_view_missing',
            'paused_circuit_breaker',
            'paused_auth_revoked',
          ],
        },
        conditionMode: { type: 'select', label: '条件模式', writable: true, enum: ['independent', 'view_ref'] },
        scopeViewId: { type: 'string', label: '绑定视图', writable: true },
        triggerType: { type: 'string', label: '触发类型', computed: true },
        trigger: { type: 'string', label: '触发器', writable: true },
        conditionTree: { type: 'string', label: '条件树', writable: true },
        actions: { type: 'string', label: '动作列表', writable: true },
        cooldownSec: { type: 'number', label: '冷却(秒)', writable: true },
        runAsAccountId: { type: 'string', label: '执行身份', computed: true },
        lastRunAt: { type: 'datetime', label: '最近运行', computed: true },
        lastRunStatus: { type: 'string', label: '最近结果', computed: true },
        consecutiveErrors: { type: 'number', label: '连续失败', computed: true },
        revision: { type: 'number', label: '版本', computed: true },
      },
    },
    list: async (query?: CollectionListQuery) => {
      if (!store.hasSqlDriver()) return []
      const actor = await resolveActor()
      if (actor.isGuest) return []
      const rawCol = typeof query?.filter?.collectionPath === 'string' ? query.filter.collectionPath.trim() : ''
      const collectionPath = rawCol ? normalizeAutomationCollectionPath(rawCol) : undefined
      const rules = await store.listRulesAsync(actor.workspaceId, collectionPath)
      let out = rules.filter((r) => canSeeAutomationRule(r, actor)).map(ruleToRecord)
      if (query?.ids?.length) {
        const want = new Set(query.ids)
        out = out.filter((row) => want.has(row.id))
      }
      const q = query?.q?.trim().toLowerCase() ?? ''
      if (q) {
        out = out.filter((row) =>
          `${row.id} ${row.title} ${row.description ?? ''} ${row.collectionPath ?? ''} ${row.triggerType ?? ''}`
            .toLowerCase()
            .includes(q),
        )
      }
      return out
    },
    get: async (id) => {
      if (!store.hasSqlDriver()) return null
      const actor = await resolveActor()
      if (actor.isGuest) return null
      const rule = await store.getRuleAsync(id)
      if (!rule || rule.workspaceId !== actor.workspaceId) return null
      if (!canSeeAutomationRule(rule, actor)) return null
      return ruleToRecord(rule)
    },
    create: async (rows) => {
      const actor = await resolveActor()
      if (actor.isGuest) {
        throw permissionError('guests cannot create automations')
      }
      const out: DbRecord[] = []
      for (const raw of rows) {
        const rec = raw ?? {}
        const scope: AutomationScope = rec.scope === 'workspace' ? 'workspace' : 'personal'
        if (scope === 'workspace' && !actor.isAdmin) {
          throw permissionError('仅工作区管理员可创建空间级自动化规则')
        }
        const collectionPath = String(rec.collectionPath ?? '')
        const conditionMode =
          rec.conditionMode === 'view_ref' || rec.conditionMode === 'independent'
            ? (rec.conditionMode as AutomationConditionMode)
            : undefined
        const scopeViewId = typeof rec.scopeViewId === 'string' ? rec.scopeViewId.trim() : ''
        assertViewReadable(opts.getSavedViews(), actor, collectionPath, conditionMode, scopeViewId)

        const trigger = parseJsonValue<AutomationTrigger>(rec.trigger, { type: 'record.created' })
        const conditionTree = parseJsonValue<Record<string, unknown>>(rec.conditionTree, {
          kind: 'group',
          combinator: 'and',
          children: [],
        })
        const actions = parseJsonValue<AutomationAction[]>(rec.actions, [])

        const created = await store.createRuleAsync({
          workspaceId: actor.workspaceId,
          collectionPath,
          name: String(rec.title ?? rec.name ?? ''),
          description: typeof rec.description === 'string' ? rec.description : '',
          scope,
          status: rec.status as AutomationStatus | undefined,
          conditionMode,
          scopeViewId,
          trigger,
          conditionTree,
          actions,
          cooldownSec: typeof rec.cooldownSec === 'number' ? rec.cooldownSec : undefined,
          createdBy: actor.accountId,
          runAsAccountId: actor.accountId,
        })
        out.push(ruleToRecord(created.rule))
      }
      return out
    },
    update: async (id, patch) => {
      const actor = await resolveActor()
      const existing = await store.getRuleAsync(id)
      if (!existing || existing.workspaceId !== actor.workspaceId) {
        throw new Error(`unknown automation: ${id}`)
      }
      if (!canManageAutomationRule(existing, actor)) {
        throw permissionError('无权修改该自动化规则')
      }
      if (patch.scope === 'workspace' && !actor.isAdmin) {
        throw permissionError('仅工作区管理员可设为空间级自动化规则')
      }
      const nextConditionMode =
        patch.conditionMode !== undefined
          ? (patch.conditionMode as AutomationConditionMode)
          : existing.conditionMode
      const nextScopeViewId =
        patch.scopeViewId !== undefined ? String(patch.scopeViewId).trim() : existing.scopeViewId
      const nextCollectionPath =
        patch.collectionPath !== undefined ? String(patch.collectionPath) : existing.collectionPath
      if (patch.conditionMode !== undefined || patch.scopeViewId !== undefined) {
        assertViewReadable(opts.getSavedViews(), actor, nextCollectionPath, nextConditionMode, nextScopeViewId)
      }
      const updated = await store.updateRuleAsync(existing.id, {
        ...(patch.title !== undefined ? { name: String(patch.title) } : {}),
        ...(patch.description !== undefined ? { description: String(patch.description) } : {}),
        ...(patch.scope !== undefined ? { scope: patch.scope as AutomationScope } : {}),
        ...(patch.status !== undefined ? { status: patch.status as AutomationStatus } : {}),
        ...(patch.conditionMode !== undefined ? { conditionMode: nextConditionMode } : {}),
        ...(patch.scopeViewId !== undefined ? { scopeViewId: nextScopeViewId } : {}),
        ...(patch.trigger !== undefined
          ? { trigger: parseJsonValue<AutomationTrigger>(patch.trigger, existing.trigger) }
          : {}),
        ...(patch.conditionTree !== undefined
          ? { conditionTree: parseJsonValue<Record<string, unknown>>(patch.conditionTree, existing.conditionTree) }
          : {}),
        ...(patch.actions !== undefined
          ? { actions: parseJsonValue<AutomationAction[]>(patch.actions, existing.actions) }
          : {}),
        ...(patch.cooldownSec !== undefined ? { cooldownSec: Number(patch.cooldownSec) } : {}),
      })
      return ruleToRecord(updated)
    },
    remove: async (query) => {
      const actor = await resolveActor()
      const ids = query.ids ?? []
      const removed: string[] = []
      for (const id of ids) {
        const existing = await store.getRuleAsync(id)
        if (!existing || existing.workspaceId !== actor.workspaceId) {
          throw new Error(`unknown automation: ${id}`)
        }
        if (!canManageAutomationRule(existing, actor)) {
          throw permissionError('无权删除该自动化规则')
        }
        await store.deleteRuleAsync(existing.id)
        removed.push(existing.id)
      }
      return removed
    },
    actions: [
      {
        id: 'enable',
        label: '启用',
        scope: 'record',
        run: async (id) => {
          if (!id) throw new Error('missing automation id')
          const actor = await resolveActor()
          const existing = await store.getRuleAsync(id)
          if (!existing || existing.workspaceId !== actor.workspaceId) throw new Error(`unknown automation: ${id}`)
          if (!canManageAutomationRule(existing, actor)) throw permissionError('无权修改该自动化规则')
          const updated = await store.updateRuleAsync(existing.id, { status: 'enabled' })
          return ruleToRecord(updated)
        },
      },
      {
        id: 'disable',
        label: '停用',
        scope: 'record',
        run: async (id) => {
          if (!id) throw new Error('missing automation id')
          const actor = await resolveActor()
          const existing = await store.getRuleAsync(id)
          if (!existing || existing.workspaceId !== actor.workspaceId) throw new Error(`unknown automation: ${id}`)
          if (!canManageAutomationRule(existing, actor)) throw permissionError('无权修改该自动化规则')
          const updated = await store.updateRuleAsync(existing.id, { status: 'disabled' })
          return ruleToRecord(updated)
        },
      },
      {
        id: 'test',
        label: '试运行',
        scope: 'record',
        run: async (id, _record, args) => {
          if (!id) throw new Error('missing automation id')
          const actor = await resolveActor()
          const existing = await store.getRuleAsync(id)
          if (!existing || existing.workspaceId !== actor.workspaceId) throw new Error(`unknown automation: ${id}`)
          if (!canManageAutomationRule(existing, actor)) throw permissionError('无权试运行该自动化规则')
          return engine.testRuleAsync(existing, {
            recordId: typeof args?.recordId === 'string' ? args.recordId : undefined,
            samplePayload:
              args?.samplePayload && typeof args.samplePayload === 'object'
                ? (args.samplePayload as Record<string, unknown>)
                : undefined,
            dryRun: args?.dryRun !== false,
          })
        },
      },
      {
        id: 'delete',
        label: '删除',
        scope: 'record',
        destructive: true,
        run: async (id) => {
          if (!id) throw new Error('missing automation id')
          const actor = await resolveActor()
          const existing = await store.getRuleAsync(id)
          if (!existing || existing.workspaceId !== actor.workspaceId) throw new Error(`unknown automation: ${id}`)
          if (!canManageAutomationRule(existing, actor)) throw permissionError('无权删除该自动化规则')
          return store.deleteRuleAsync(existing.id)
        },
      },
    ],
  }
}
