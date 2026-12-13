import type { Context } from 'cordis'
import {
  emptyActivationBundle,
  normalizeAgentIds,
  normalizeTargetMode,
  resolveAgentActivation,
  resolveViewerActivation,
  type ActivationResourceKind,
  type ActivationScopeKind,
  type ActivationTargetMode,
} from '@biu/host-storage/activation'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getDatabasePort, getHttpPort, getMcpPort, getPluginStorePort, getSkillsPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { RouteContext } from '@biu/types/http'
import type { AccountService } from './index.ts'
import { ACCOUNT_ERROR_CODES } from './error-codes.ts'
import { CollabError } from './store.ts'
import { bearer, fail } from './route-helpers.ts'

function parseKind(raw: unknown): ActivationResourceKind | null {
  const s = String(raw ?? '').trim().toLowerCase()
  if (s === 'plugin' || s === 'mcp' || s === 'skill') return s
  return null
}

function collectionForKind(kind: ActivationResourceKind): '/plugins' | '/mcp' | '/skills' {
  if (kind === 'plugin') return '/plugins'
  if (kind === 'mcp') return '/mcp'
  return '/skills'
}

export function registerActivationRoutes(ctx: Context, account: AccountService) {
  const resolveActorAsync = async (route: RouteContext) => {
    const token = bearer(route)
    const found = token ? await account.store.accountByTokenAsync(token) : null
    const accountId = found?.id || currentAccountId().trim()
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && !accountId) throw new CollabError('需要登录', 401)
    const effectiveAccount = accountId || 'local'
    const requestedWs =
      String(route.query.get('workspaceId') ?? '').trim() ||
      currentRequestWorkspaceId().trim() ||
      (effectiveAccount !== 'local' ? ((await account.store.accountActiveWorkspaceAsync(effectiveAccount)) ?? '') : '') ||
      (await account.store.activeWorkspaceIdAsync()) ||
      ''
    if (rbac && !requestedWs) throw new CollabError('需要空间', 400)
    if (rbac && !(await account.store.isMemberAsync(effectiveAccount, requestedWs))) {
      throw new CollabError('不在这个空间', 403)
    }
    const workspaceId = requestedWs || 'default'
    const canManageWorkspace =
      !rbac || (await account.store.canManageWorkspaceActivationAsync(effectiveAccount, workspaceId))
    return { accountId: effectiveAccount, workspaceId, rbac, canManageWorkspace }
  }

  const canReadAsync = async (
    accountId: string,
    workspaceId: string,
    rbac: boolean,
    kind: ActivationResourceKind,
    id: string,
  ) => {
    if (!rbac) return true
    if (kind === 'plugin') {
      const pluginStore = getPluginStorePort(ctx)
      if (pluginStore?.isBuiltin?.(id)) return true
    }
    if (kind === 'mcp' && id === 'echo') return true
    return (
      await account.store.authorization.authorizeAsync(
        { type: 'account', accountId, workspaceId },
        'resource:read',
        { type: 'record', workspaceId, collection: collectionForKind(kind), recordId: id },
      )
    ).allowed
  }

  const isRecordPrivateAsync = async (
    workspaceId: string,
    rbac: boolean,
    kind: ActivationResourceKind,
    id: string,
  ): Promise<boolean> => {
    if (!rbac) return false
    if (kind === 'plugin') {
      const pluginStore = getPluginStorePort(ctx)
      if (pluginStore?.isBuiltin?.(id)) return false
    }
    if (kind === 'mcp' && id === 'echo') return false
    return (
      (await account.store.authorization.effectiveAccessModeAsync({
        type: 'record',
        workspaceId,
        collection: collectionForKind(kind),
        recordId: id,
      })) === 'private'
    )
  }

  const bundleForAsync = async (input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    accountId?: string
    agentOwnerAccountId?: string
  }) => {
    const rows = await account.store.sql.query<{
      scope_kind: string
      account_id: string
      agent_id: string
      enabled: number
      target_mode: string
      agent_ids_json: string
      updated_by: string
      updated_at: number
    }>(
      `SELECT scope_kind, account_id, agent_id, enabled, target_mode, agent_ids_json, updated_by, updated_at
       FROM resource_activations
       WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ?`,
      [input.workspaceId, input.resourceKind, input.resourceId],
    )
    const bundle = emptyActivationBundle()
    const acc = String(input.accountId ?? '').trim()
    const owner = String(input.agentOwnerAccountId ?? acc).trim()
    for (const r of rows) {
      if (r.scope_kind === 'account' && r.account_id === acc && !r.agent_id) {
        let agentIds: string[] = []
        try {
          agentIds = normalizeAgentIds(JSON.parse(r.agent_ids_json || '[]'))
        } catch {
          agentIds = []
        }
        bundle.personalRule = {
          enabled: Number(r.enabled) !== 0,
          targetMode: normalizeTargetMode(r.target_mode, input.resourceKind),
          agentIds,
          updatedBy: r.updated_by,
          updatedAt: Number(r.updated_at) || 0,
        }
      } else if (r.scope_kind === 'agent' && r.agent_id && (!owner || r.account_id === owner)) {
        bundle.agentRules.set(r.agent_id, Number(r.enabled) !== 0)
      }
    }
    return bundle
  }

  const bundlesForKindAsync = async (input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    accountId?: string
    agentOwnerAccountId?: string
  }) => {
    const rows = await account.store.sql.query<{
      resource_id: string
      scope_kind: string
      account_id: string
      agent_id: string
      enabled: number
      target_mode: string
      agent_ids_json: string
      updated_by: string
      updated_at: number
    }>(
      `SELECT resource_id, scope_kind, account_id, agent_id, enabled, target_mode, agent_ids_json, updated_by, updated_at
       FROM resource_activations
       WHERE workspace_id = ? AND resource_kind = ?`,
      [input.workspaceId, input.resourceKind],
    )
    const out = new Map<string, ReturnType<typeof emptyActivationBundle>>()
    const acc = String(input.accountId ?? '').trim()
    const owner = String(input.agentOwnerAccountId ?? acc).trim()
    for (const r of rows) {
      let bundle = out.get(r.resource_id)
      if (!bundle) {
        bundle = emptyActivationBundle()
        out.set(r.resource_id, bundle)
      }
      if (r.scope_kind === 'account' && r.account_id === acc && !r.agent_id) {
        let agentIds: string[] = []
        try {
          agentIds = normalizeAgentIds(JSON.parse(r.agent_ids_json || '[]'))
        } catch {
          agentIds = []
        }
        bundle.personalRule = {
          enabled: Number(r.enabled) !== 0,
          targetMode: normalizeTargetMode(r.target_mode, input.resourceKind),
          agentIds,
          updatedBy: r.updated_by,
          updatedAt: Number(r.updated_at) || 0,
        }
      } else if (r.scope_kind === 'agent' && r.agent_id && (!owner || r.account_id === owner)) {
        bundle.agentRules.set(r.agent_id, Number(r.enabled) !== 0)
      }
    }
    return out
  }

  const setRuleAsync = async (input: {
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
  }) => {
    const now = input.now ?? Date.now()
    const accountId = String(input.accountId ?? '').trim()
    const agentId = input.scopeKind === 'agent' ? String(input.agentId ?? '').trim() : ''
    const targetMode = normalizeTargetMode(input.targetMode, input.resourceKind)
    const agentIds = normalizeAgentIds(input.agentIds)
    await account.store.sql.execute(
      `INSERT INTO resource_activations
        (workspace_id, resource_kind, resource_id, scope_kind, account_id, agent_id, enabled, target_mode, agent_ids_json, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, resource_kind, resource_id, scope_kind, account_id, agent_id)
       DO UPDATE SET enabled = excluded.enabled, target_mode = excluded.target_mode,
                     agent_ids_json = excluded.agent_ids_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      [
        input.workspaceId,
        input.resourceKind,
        input.resourceId,
        input.scopeKind,
        accountId,
        agentId,
        input.enabled ? 1 : 0,
        targetMode,
        JSON.stringify(agentIds),
        String(input.updatedBy ?? ''),
        now,
      ],
    )
  }

  const listAgents = async (): Promise<Array<{ id: string; title: string }>> => {
    const db = getDatabasePort(ctx)
    if (!db?.list) return []
    try {
      const res = await db.list('/agents', { limit: 200 })
      return (res.items ?? []).map((item) => ({
        id: String(item.id ?? ''),
        title: String(item.title ?? item.name ?? item.id ?? ''),
      })).filter((a) => a.id)
    } catch {
      return []
    }
  }

  const broadcastCollection = (collection: string) => {
    const http = getHttpPort(ctx)
    http?.broadcast?.('database', { ts: Date.now(), collection })
  }

  // 1. 单个资源启用范围详情（供 /plugins、/mcp、/skills 表格的启用范围浮窗使用）
  ctx.http.route('GET', '/api/activations/resource', async (route) => {
    try {
      const actor = await resolveActorAsync(route)
      const kind = parseKind(route.query.get('kind'))
      const id = String(route.query.get('id') ?? '').trim()
      if (!kind || !id) {
        route.send(400, { error: '缺少 kind 或 id', code: ACCOUNT_ERROR_CODES.BAD_REQUEST })
        return
      }
      if (!(await canReadAsync(actor.accountId, actor.workspaceId, actor.rbac, kind, id))) {
        route.send(404, { error: 'not found', code: ACCOUNT_ERROR_CODES.NOT_FOUND })
        return
      }
      const bundle = await bundleForAsync({
        workspaceId: actor.workspaceId,
        resourceKind: kind,
        resourceId: id,
        accountId: actor.accountId,
      })
      let legacyEnabled = false
      if (kind === 'plugin') {
        legacyEnabled = await account.store.hasPluginLoadAsync(actor.accountId, actor.workspaceId, id)
      } else if (kind === 'mcp') {
        const mcp = getMcpPort(ctx)
        legacyEnabled = Boolean(mcp?.listServers?.().find((s) => s.id === id)?.enabled)
      } else {
        const skills = getSkillsPort(ctx)
        legacyEnabled = Boolean(skills?.list?.().find((s) => s.id === id)?.enabled)
      }
      const effective = resolveViewerActivation(kind, bundle, legacyEnabled)
      const isPrivate = await isRecordPrivateAsync(actor.workspaceId, actor.rbac, kind, id)
      const agents = kind === 'plugin' ? [] : await listAgents()
      route.send(200, {
        kind,
        id,
        canManageWorkspace: actor.canManageWorkspace && !isPrivate,
        isPrivate,
        effective,
        agents,
      })
    } catch (error) {
      fail(route, error)
    }
  })

  // 2. 单个 Agent 聊天右上角的「能力总览浮窗」接口（展示 MCP + Skills 的有效状态、来源与覆盖开关）
  ctx.http.route('GET', '/api/activations/agent/:agentId', async (route) => {
    try {
      const actor = await resolveActorAsync(route)
      const agentId = String(route.params.agentId ?? '').trim()
      if (!agentId) {
        route.send(400, { error: '缺少 agentId', code: ACCOUNT_ERROR_CODES.BAD_REQUEST })
        return
      }
      if (actor.rbac) {
        const readable = (
          await account.store.authorization.authorizeAsync(
            { type: 'account', accountId: actor.accountId, workspaceId: actor.workspaceId },
            'resource:read',
            { type: 'record', workspaceId: actor.workspaceId, collection: '/agents', recordId: agentId },
          )
        ).allowed
        if (!readable) {
          route.send(404, { error: 'not found', code: ACCOUNT_ERROR_CODES.NOT_FOUND })
          return
        }
      }
      const agentOwner =
        (await account.store.tenantForRecordAsync('/agents', agentId))?.accountId?.trim() || actor.accountId
      const isOwner = !actor.rbac || actor.accountId === 'local' || actor.accountId === agentOwner
      const canEditAgentOverride =
        !actor.rbac ||
        isOwner ||
        (
          await account.store.authorization.authorizeAsync(
            { type: 'account', accountId: actor.accountId, workspaceId: actor.workspaceId },
            'resource:update',
            { type: 'record', workspaceId: actor.workspaceId, collection: '/agents', recordId: agentId },
          )
        ).allowed

      const mcpSvc = getMcpPort(ctx)
      const [mcpBundles, skillBundles] = await Promise.all([
        bundlesForKindAsync({
          workspaceId: actor.workspaceId,
          resourceKind: 'mcp',
          accountId: actor.accountId,
          agentOwnerAccountId: agentOwner,
        }),
        bundlesForKindAsync({
          workspaceId: actor.workspaceId,
          resourceKind: 'skill',
          accountId: actor.accountId,
          agentOwnerAccountId: agentOwner,
        }),
      ])
      const mcpCandidates = mcpSvc?.listServers?.() ?? []
      const mcps = []
      for (const row of mcpCandidates) {
        if (!row.builtin && !(await canReadAsync(actor.accountId, actor.workspaceId, actor.rbac, 'mcp', row.id))) {
          continue
        }
        if (row.builtin) {
          mcps.push({
            id: row.id,
            name: row.id,
            status: row.status,
            builtin: true,
            toolCount: row.toolCount,
            totalToolCount: row.totalToolCount,
            error: row.error ?? '',
            active: true,
            autoInject: true,
            reason: 'all',
            sourceLabel: '内置',
          })
          continue
        }
        const bundle = mcpBundles.get(row.id) ?? emptyActivationBundle()
        const resolved = resolveAgentActivation('mcp', bundle, {
          agentId,
          usePersonalOverride: isOwner,
          legacyEnabled: row.enabled,
        })
        mcps.push({
          id: row.id,
          name: row.id,
          status: row.status,
          builtin: false,
          toolCount: row.toolCount,
          totalToolCount: row.totalToolCount,
          error: row.error ?? '',
          active: resolved.active,
          autoInject: resolved.autoInject,
          reason: resolved.reason,
          sourceLabel: resolved.sourceLabel,
        })
      }

      const skillSvc = getSkillsPort(ctx)
      const skillCandidates = skillSvc?.list?.() ?? []
      const skills = []
      for (const row of skillCandidates) {
        if (!(await canReadAsync(actor.accountId, actor.workspaceId, actor.rbac, 'skill', row.id))) continue
        const bundle = skillBundles.get(row.id) ?? emptyActivationBundle()
        const resolved = resolveAgentActivation('skill', bundle, {
          agentId,
          usePersonalOverride: isOwner,
          legacyEnabled: row.enabled,
        })
        skills.push({
          id: row.id,
          name: row.name,
          description: row.description,
          source: row.source,
          active: resolved.active,
          autoInject: resolved.autoInject,
          reason: resolved.reason,
          sourceLabel: resolved.sourceLabel,
        })
      }

      route.send(200, {
        agentId,
        isOwner,
        canEdit: canEditAgentOverride,
        canManageWorkspace: actor.canManageWorkspace,
        mcps,
        skills,
      })
    } catch (error) {
      fail(route, error)
    }
  })

  // 3. 统一修改启用范围 / 个人覆盖 / 单个 Agent 覆盖
  ctx.http.route('POST', '/api/activations/set', async (route) => {
    try {
      const actor = await resolveActorAsync(route)
      const body = (await route.json().catch(() => ({}))) as {
        resourceKind?: unknown
        resourceId?: unknown
        scopeKind?: unknown
        enabled?: unknown
        targetMode?: unknown
        agentIds?: unknown
        agentId?: unknown
        override?: unknown
        reset?: unknown
      }
      const kind = parseKind(body.resourceKind)
      const resourceId = String(body.resourceId ?? '').trim()
      const scopeKind = String(body.scopeKind ?? '').trim() as ActivationScopeKind
      if (!kind || !resourceId || (scopeKind !== 'account' && scopeKind !== 'agent')) {
        route.send(400, {
          error: '参数无效：需要 resourceKind、resourceId 与 scopeKind (account | agent)',
          code: ACCOUNT_ERROR_CODES.BAD_REQUEST,
        })
        return
      }
      if (!(await canReadAsync(actor.accountId, actor.workspaceId, actor.rbac, kind, resourceId))) {
        route.send(404, { error: 'not found', code: ACCOUNT_ERROR_CODES.NOT_FOUND })
        return
      }

      if (scopeKind === 'account') {
        const wantsEnabled = body.enabled !== false
        if (kind === 'plugin') {
          await account.store.setPluginLoadAsync(actor.accountId, actor.workspaceId, resourceId, wantsEnabled)
        } else {
          await setRuleAsync({
            workspaceId: actor.workspaceId,
            resourceKind: kind,
            resourceId,
            scopeKind: 'account',
            accountId: actor.accountId,
            enabled: wantsEnabled,
            targetMode: normalizeTargetMode(body.targetMode, kind) as ActivationTargetMode,
            agentIds: normalizeAgentIds(body.agentIds),
            updatedBy: actor.accountId,
          })
        }
      } else {
        // scopeKind === 'agent'
        if (kind === 'plugin') {
          route.send(400, {
            error: '纯界面插件不支持按单个代理开关',
            code: ACCOUNT_ERROR_CODES.ACTIVATION_UNSUPPORTED_FOR_PLUGIN,
          })
          return
        }
        const agentId = String(body.agentId ?? '').trim()
        if (!agentId) {
          route.send(400, { error: '缺少 agentId', code: ACCOUNT_ERROR_CODES.BAD_REQUEST })
          return
        }
        const agentOwner =
          (await account.store.tenantForRecordAsync('/agents', agentId))?.accountId?.trim() || actor.accountId
        if (actor.rbac) {
          const editable =
            actor.accountId === agentOwner ||
            (
              await account.store.authorization.authorizeAsync(
                { type: 'account', accountId: actor.accountId, workspaceId: actor.workspaceId },
                'resource:update',
                { type: 'record', workspaceId: actor.workspaceId, collection: '/agents', recordId: agentId },
              )
            ).allowed
          if (!editable) {
            route.send(403, { error: '无权修改该代理的能力配置', code: ACCOUNT_ERROR_CODES.PERMISSION_DENIED })
            return
          }
        }
        const targetOwner = agentOwner || actor.accountId
        const on =
          body.override === 'on'
            ? true
            : body.override === 'off'
              ? false
              : body.enabled !== false
        await setRuleAsync({
          workspaceId: actor.workspaceId,
          resourceKind: kind,
          resourceId,
          scopeKind: 'agent',
          accountId: targetOwner,
          agentId,
          enabled: on,
          targetMode: 'all',
          updatedBy: actor.accountId,
        })
      }

      // 触发运行时挂载 / 连接同步 + 广播表格刷新
      if (kind === 'plugin') {
        const pluginStore = getPluginStorePort(ctx)
        await pluginStore?.syncActivationMount?.(resourceId)
      } else if (kind === 'mcp') {
        const mcpSvc = getMcpPort(ctx)
        await mcpSvc?.syncActivationConnection?.(resourceId)
      }
      broadcastCollection(collectionForKind(kind))

      const bundle = await bundleForAsync({
        workspaceId: actor.workspaceId,
        resourceKind: kind,
        resourceId,
        accountId: actor.accountId,
      })
      const effective = resolveViewerActivation(
        kind,
        bundle,
        kind === 'plugin' ? await account.store.hasPluginLoadAsync(actor.accountId, actor.workspaceId, resourceId) : false,
      )
      route.send(200, { ok: true, effective })
    } catch (error) {
      fail(route, error)
    }
  })

  // 4. 非动态一次性批量启停：按群聊、成员视图或 Agent 视图直接批量写入每个成员 / Agent 的独立开关
  ctx.http.route('POST', '/api/activations/batch', async (route) => {
    try {
      const actor = await resolveActorAsync(route)
      const body = (await route.json().catch(() => ({}))) as {
        resourceKind?: unknown
        resourceId?: unknown
        enabled?: unknown
        channelIds?: unknown
        accountIds?: unknown
        agentIds?: unknown
      }
      const kind = parseKind(body.resourceKind)
      const resourceId = String(body.resourceId ?? '').trim()
      if (!kind || !resourceId) {
        route.send(400, { error: '参数无效：需要 resourceKind 与 resourceId', code: ACCOUNT_ERROR_CODES.BAD_REQUEST })
        return
      }
      if (!(await canReadAsync(actor.accountId, actor.workspaceId, actor.rbac, kind, resourceId))) {
        route.send(404, { error: 'not found', code: ACCOUNT_ERROR_CODES.NOT_FOUND })
        return
      }
      const enabled = body.enabled !== false
      const toIdList = (raw: unknown): string[] =>
        Array.isArray(raw)
          ? [...new Set(raw.map((v) => String(v ?? '').trim()).filter(Boolean))]
          : []
      const channelIds = toIdList(body.channelIds)
      const targetAccounts = new Set<string>(toIdList(body.accountIds))
      const targetAgents = new Set<string>(kind === 'plugin' ? [] : toIdList(body.agentIds))

      for (const channelId of channelIds) {
        const participants = await account.store.channelBatchParticipantsAsync(actor.workspaceId, channelId)
        for (const accId of participants.accountIds) {
          if (actor.canManageWorkspace || accId === actor.accountId) {
            targetAccounts.add(accId)
          }
        }
        if (kind !== 'plugin') {
          for (const agId of participants.agentIds) {
            targetAgents.add(agId)
          }
        }
      }

      if (targetAccounts.size === 0 && targetAgents.size === 0) {
        route.send(400, { error: '请至少选择一个群聊、成员视图或代理视图', code: ACCOUNT_ERROR_CODES.BAD_REQUEST })
        return
      }

      let updatedAccounts = 0
      let updatedAgents = 0
      let skipped = 0

      for (const targetAccountId of targetAccounts) {
        const canTouchAccount = actor.canManageWorkspace || targetAccountId === actor.accountId
        if (!canTouchAccount || !(await canReadAsync(targetAccountId, actor.workspaceId, actor.rbac, kind, resourceId))) {
          skipped += 1
          continue
        }
        if (kind === 'plugin') {
          await account.store.setPluginLoadAsync(targetAccountId, actor.workspaceId, resourceId, enabled)
          await setRuleAsync({
            workspaceId: actor.workspaceId,
            resourceKind: 'plugin',
            resourceId,
            scopeKind: 'account',
            accountId: targetAccountId,
            enabled,
            targetMode: 'all',
            updatedBy: actor.accountId,
          })
        } else {
          await setRuleAsync({
            workspaceId: actor.workspaceId,
            resourceKind: kind,
            resourceId,
            scopeKind: 'account',
            accountId: targetAccountId,
            enabled,
            targetMode: 'all',
            updatedBy: actor.accountId,
          })
        }
        updatedAccounts += 1
      }

      if (kind !== 'plugin') {
        for (const targetAgentId of targetAgents) {
          const agentOwner =
            (await account.store.tenantForRecordAsync('/agents', targetAgentId))?.accountId?.trim() || actor.accountId
          if (actor.rbac) {
            const editable =
              actor.canManageWorkspace ||
              actor.accountId === agentOwner ||
              (
                await account.store.authorization.authorizeAsync(
                  { type: 'account', accountId: actor.accountId, workspaceId: actor.workspaceId },
                  'resource:update',
                  { type: 'record', workspaceId: actor.workspaceId, collection: '/agents', recordId: targetAgentId },
                )
              ).allowed
            if (!editable) {
              skipped += 1
              continue
            }
          }
          await setRuleAsync({
            workspaceId: actor.workspaceId,
            resourceKind: kind,
            resourceId,
            scopeKind: 'agent',
            accountId: agentOwner || actor.accountId,
            agentId: targetAgentId,
            enabled,
            targetMode: 'all',
            updatedBy: actor.accountId,
          })
          updatedAgents += 1
        }
      }

      if (updatedAccounts === 0 && updatedAgents === 0) {
        route.send(403, {
          error: '没有可批量修改的成员或代理（请确认权限及记录可见范围）',
          code: ACCOUNT_ERROR_CODES.PERMISSION_DENIED,
        })
        return
      }

      if (kind === 'plugin') {
        const pluginStore = getPluginStorePort(ctx)
        await pluginStore?.syncActivationMount?.(resourceId)
      } else if (kind === 'mcp') {
        const mcpSvc = getMcpPort(ctx)
        await mcpSvc?.syncActivationConnection?.(resourceId)
      }
      broadcastCollection(collectionForKind(kind))

      route.send(200, {
        ok: true,
        enabled,
        updatedAccounts,
        updatedAgents,
        skipped,
      })
    } catch (error) {
      fail(route, error)
    }
  })
}
