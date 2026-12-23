import { currentAccountId } from '@biu/host-runtime/data-paths'
import { getAccountPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy, resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import { normalizeAutomationCollectionPath, type AutomationRuleView } from '@biu/type-file-system'
import { databaseHttpFailure, type DatabaseHttpRouteContext } from '../http-routes-shared.ts'
import type { AutomationEngine } from './engine.ts'
import { validateCronMinimumInterval } from './scheduler.ts'
import type { AutomationsStore, StoredAutomationRule } from './store.ts'

const MAX_ENABLED_RULES_PER_WORKSPACE = 50
const MAX_PERSONAL_RULES_PER_USER = 15

async function resolveActorRoleAsync(routeCtx: DatabaseHttpRouteContext) {
  const workspaceId = resolveScopedWorkspaceId(routeCtx.ctx)
  const accountId = currentAccountId()
  const isDevice = routeCtx.activeDataLocation() !== 'cloud'
  if (isDevice) {
    return { workspaceId, accountId: accountId || 'local', isAdmin: true, isGuest: false, isDevice: true }
  }
  const account = getAccountPort(routeCtx.ctx)
  if (!account?.store || !workspaceId) {
    return { workspaceId, accountId, isAdmin: true, isGuest: false, isDevice: false }
  }
  if (!accountId) {
    return { workspaceId, accountId: '', isAdmin: false, isGuest: true, isDevice: false }
  }
  const [ownerId, role, member] = await Promise.all([
    account.store.workspaceOwnerIdAsync?.(workspaceId) ?? Promise.resolve(null),
    account.store.memberRoleAsync?.(accountId, workspaceId) ?? Promise.resolve(null),
    account.store.memberByIdAsync?.(workspaceId, accountId) ?? Promise.resolve(null),
  ])
  const isGuest = !member || member.member_kind !== 'member'
  const isAdmin = !isGuest && (ownerId === accountId || role === 'owner' || role === 'admin')
  return { workspaceId, accountId, isAdmin, isGuest, isDevice: false }
}

function canSeeRule(
  rule: StoredAutomationRule,
  actor: { accountId: string; isAdmin: boolean; isGuest: boolean },
): boolean {
  if (actor.isGuest) return false
  if (actor.isAdmin) return true
  if (rule.scope === 'workspace') return true
  return rule.createdBy === actor.accountId || rule.createdBy === '' || actor.accountId === 'local'
}

function canManageRule(
  rule: StoredAutomationRule,
  actor: { accountId: string; isAdmin: boolean; isGuest: boolean },
): boolean {
  if (actor.isGuest) return false
  if (actor.isAdmin) return true
  if (rule.scope === 'workspace') return false
  return rule.createdBy === actor.accountId || rule.createdBy === '' || actor.accountId === 'local'
}

async function readRawRequestBodyAsync(route: {
  req?: AsyncIterable<Buffer | string>
  json?: () => Promise<unknown>
}): Promise<string> {
  if (route.req && Symbol.asyncIterator in route.req) {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of route.req) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > 600 * 1024) {
        chunks.push(buf.subarray(0, Math.max(0, 600 * 1024 - (total - buf.length))))
        break
      }
      chunks.push(buf)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  if (typeof route.json === 'function') {
    const parsed = await route.json().catch(() => ({}))
    return JSON.stringify(parsed ?? {})
  }
  return ''
}

export function registerDatabaseAutomationRoutes(
  routeCtx: DatabaseHttpRouteContext,
  store: AutomationsStore,
  engine: AutomationEngine,
): void {
  const { ctx } = routeCtx

  ctx.http.route('GET', '/api/db/automations', async (route) => {
    try {
      const actor = await resolveActorRoleAsync(routeCtx)
      if (actor.isGuest) {
        route.send(403, { error: 'permission denied: guests cannot access automations' })
        return
      }
      const rawCollection = String(route.query.get('collection') ?? '').trim()
      const collectionPath = rawCollection ? normalizeAutomationCollectionPath(rawCollection) : undefined
      const rules = await store.listRulesAsync(actor.workspaceId, collectionPath)
      const visible = rules.filter((r) => canSeeRule(r, actor))
      const views: AutomationRuleView[] = await Promise.all(
        visible.map((r) => store.toRuleViewAsync(r, { canManage: canManageRule(r, actor) })),
      )
      route.send(200, {
        automations: views,
        canCreateWorkspaceRule: actor.isAdmin,
      })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('POST', '/api/db/automations', async (route) => {
    try {
      const actor = await resolveActorRoleAsync(routeCtx)
      if (actor.isGuest) {
        route.send(403, { error: 'permission denied: guests cannot create automations' })
        return
      }
      const body = (await route.json()) as Record<string, unknown>
      const scope = body.scope === 'workspace' ? 'workspace' : 'personal'
      if (scope === 'workspace' && !actor.isAdmin) {
        route.send(403, { error: 'permission denied: 仅工作区管理员可创建空间级自动化规则' })
        return
      }
      const enforceQuotas = !actor.isDevice && getRuntimePolicy().enforceTenantQuotas
      if (enforceQuotas) {
        const triggerObj = body.trigger as { type?: string; cron?: string } | undefined
        if (triggerObj?.type === 'schedule.cron' && triggerObj.cron && !validateCronMinimumInterval(triggerObj.cron, 5)) {
          route.send(400, { error: '云端定时触发器最小间隔为 5 分钟' })
          return
        }
        const quota = await store.countRulesForQuotaAsync(actor.workspaceId, actor.accountId)
        if (quota.workspaceEnabled >= MAX_ENABLED_RULES_PER_WORKSPACE) {
          route.send(429, { error: `工作区启用自动化规则数已达上限 (${MAX_ENABLED_RULES_PER_WORKSPACE})` })
          return
        }
        if (scope === 'personal' && quota.personalTotal >= MAX_PERSONAL_RULES_PER_USER) {
          route.send(429, { error: `个人自动化规则数已达上限 (${MAX_PERSONAL_RULES_PER_USER})` })
          return
        }
      }
      const created = await store.createRuleAsync({
        workspaceId: actor.workspaceId,
        collectionPath: String(body.collectionPath ?? ''),
        name: String(body.name ?? ''),
        description: typeof body.description === 'string' ? body.description : '',
        scope,
        status: body.status as 'enabled' | 'disabled' | undefined,
        conditionMode: body.conditionMode as 'independent' | 'view_ref' | undefined,
        scopeViewId: typeof body.scopeViewId === 'string' ? body.scopeViewId : '',
        trigger: body.trigger as Parameters<AutomationsStore['createRuleAsync']>[0]['trigger'],
        conditionTree: body.conditionTree,
        actions: body.actions as Parameters<AutomationsStore['createRuleAsync']>[0]['actions'],
        cooldownSec: typeof body.cooldownSec === 'number' ? body.cooldownSec : undefined,
        createdBy: actor.accountId,
        runAsAccountId: actor.accountId,
      })
      const view = await store.toRuleViewAsync(created.rule, {
        canManage: true,
        includeWebhookSecret: true,
      })
      route.send(201, { automation: view })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('PATCH', '/api/db/automations/:id', async (route) => {
    try {
      const actor = await resolveActorRoleAsync(routeCtx)
      const existing = await store.getRuleAsync(route.params.id)
      if (!existing || existing.workspaceId !== actor.workspaceId) {
        route.send(404, { error: 'automation not found' })
        return
      }
      if (!canManageRule(existing, actor)) {
        route.send(403, { error: 'permission denied: 无权修改该自动化规则' })
        return
      }
      const body = (await route.json()) as Record<string, unknown>
      if (body.scope === 'workspace' && !actor.isAdmin) {
        route.send(403, { error: 'permission denied: 仅工作区管理员可设为空间级自动化规则' })
        return
      }
      const enforceQuotas = !actor.isDevice && getRuntimePolicy().enforceTenantQuotas
      if (enforceQuotas && body.trigger) {
        const triggerObj = body.trigger as { type?: string; cron?: string }
        if (triggerObj.type === 'schedule.cron' && triggerObj.cron && !validateCronMinimumInterval(triggerObj.cron, 5)) {
          route.send(400, { error: '云端定时触发器最小间隔为 5 分钟' })
          return
        }
      }
      const updated = await store.updateRuleAsync(existing.id, {
        ...(body.name !== undefined ? { name: String(body.name) } : {}),
        ...(body.description !== undefined ? { description: String(body.description) } : {}),
        ...(body.scope !== undefined ? { scope: body.scope as 'personal' | 'workspace' } : {}),
        ...(body.status !== undefined ? { status: body.status as StoredAutomationRule['status'] } : {}),
        ...(body.conditionMode !== undefined
          ? { conditionMode: body.conditionMode as StoredAutomationRule['conditionMode'] }
          : {}),
        ...(body.scopeViewId !== undefined ? { scopeViewId: String(body.scopeViewId) } : {}),
        ...(body.trigger !== undefined
          ? { trigger: body.trigger as StoredAutomationRule['trigger'] }
          : {}),
        ...(body.conditionTree !== undefined ? { conditionTree: body.conditionTree } : {}),
        ...(body.actions !== undefined
          ? { actions: body.actions as StoredAutomationRule['actions'] }
          : {}),
        ...(body.cooldownSec !== undefined ? { cooldownSec: Number(body.cooldownSec) } : {}),
      })
      const view = await store.toRuleViewAsync(updated, { canManage: true })
      route.send(200, { automation: view })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('DELETE', '/api/db/automations/:id', async (route) => {
    try {
      const actor = await resolveActorRoleAsync(routeCtx)
      const existing = await store.getRuleAsync(route.params.id)
      if (!existing || existing.workspaceId !== actor.workspaceId) {
        route.send(404, { error: 'automation not found' })
        return
      }
      if (!canManageRule(existing, actor)) {
        route.send(403, { error: 'permission denied: 无权删除该自动化规则' })
        return
      }
      const res = await store.deleteRuleAsync(existing.id)
      route.send(200, { ok: true, id: res.id })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('POST', '/api/db/automations/:id/test', async (route) => {
    try {
      const actor = await resolveActorRoleAsync(routeCtx)
      const existing = await store.getRuleAsync(route.params.id)
      if (!existing || existing.workspaceId !== actor.workspaceId) {
        route.send(404, { error: 'automation not found' })
        return
      }
      if (!canManageRule(existing, actor)) {
        route.send(403, { error: 'permission denied' })
        return
      }
      const body = ((await route.json().catch(() => ({}))) ?? {}) as {
        recordId?: string
        samplePayload?: Record<string, unknown>
        dryRun?: boolean
      }
      const run = await engine.testRuleAsync(existing, {
        recordId: typeof body.recordId === 'string' ? body.recordId : undefined,
        samplePayload: body.samplePayload,
        dryRun: body.dryRun !== false,
      })
      route.send(200, { ok: true, run })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('POST', '/api/db/automations/:id/webhook/rotate', async (route) => {
    try {
      const actor = await resolveActorRoleAsync(routeCtx)
      const existing = await store.getRuleAsync(route.params.id)
      if (!existing || existing.workspaceId !== actor.workspaceId) {
        route.send(404, { error: 'automation not found' })
        return
      }
      if (!canManageRule(existing, actor)) {
        route.send(403, { error: 'permission denied' })
        return
      }
      const body = ((await route.json().catch(() => ({}))) ?? {}) as {
        rotateToken?: boolean
        rotateSecret?: boolean
      }
      await store.rotateWebhookCredentialsAsync(existing.id, {
        rotateToken: body.rotateToken !== false,
        rotateSecret: body.rotateSecret !== false,
      })
      const view = await store.toRuleViewAsync(existing, { canManage: true, includeWebhookSecret: true })
      route.send(200, { ok: true, automation: view })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('GET', '/api/db/automations/:id/runs', async (route) => {
    try {
      const actor = await resolveActorRoleAsync(routeCtx)
      const existing = await store.getRuleAsync(route.params.id)
      if (!existing || existing.workspaceId !== actor.workspaceId) {
        route.send(404, { error: 'automation not found' })
        return
      }
      if (!canSeeRule(existing, actor)) {
        route.send(403, { error: 'permission denied' })
        return
      }
      const limit = Number(route.query.get('limit') ?? 30) || 30
      const status = String(route.query.get('status') ?? 'all').trim()
      const runs = await store.listRunsAsync(existing.id, { limit, status })
      route.send(200, { runs })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('POST', '/api/db/automations/:id/runs/:runId/replay', async (route) => {
    try {
      const actor = await resolveActorRoleAsync(routeCtx)
      const existing = await store.getRuleAsync(route.params.id)
      if (!existing || existing.workspaceId !== actor.workspaceId) {
        route.send(404, { error: 'automation not found' })
        return
      }
      if (!canManageRule(existing, actor)) {
        route.send(403, { error: 'permission denied' })
        return
      }
      const run = await engine.replayRunAsync(existing, route.params.runId)
      route.send(200, { ok: true, run })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('POST', '/api/webhooks/automations/:token', async (route) => {
    try {
      const rawBody = await readRawRequestBodyAsync(route)
      const result = await engine.handleInboundWebhookAsync({
        token: route.params.token,
        headers: (route.req?.headers ?? {}) as Record<string, string | string[] | undefined>,
        rawBody,
      })
      route.send(result.status, result.body)
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })
}
