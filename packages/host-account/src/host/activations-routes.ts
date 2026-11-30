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
  type AgentOverrideState,
} from '@biu/host-plugin-loader/activation'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-plugin-loader/data-dir'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import type { RouteContext } from '@biu/types/http'
import type { AccountService } from './index.ts'
import { CollabError } from './store.ts'
import { bearer, fail } from './route-helpers.ts'

type DbPort = {
  list?: (path: string, opts?: Record<string, unknown>) => Promise<{ items?: Array<Record<string, unknown>> }>
}

type PluginStorePort = {
  list?: () => Promise<Array<{ id: string; name: string; enabled: boolean; builtin?: boolean }>>
  syncActivationMount?: (id: string) => Promise<void>
  openPlugin?: (id: string) => Promise<unknown>
  close?: (id: string) => Promise<void>
  isBuiltin?: (id: string) => boolean
}

type McpPort = {
  listServers?: () => Array<{
    id: string
    status: string
    enabled: boolean
    builtin: boolean
    toolCount: number
    totalToolCount: number
    error?: string
  }>
  configOf?: (id: string) => { enabled: boolean }
  syncActivationConnection?: (id: string) => Promise<void>
}

type SkillsPort = {
  list?: () => Array<{ id: string; name: string; description: string; source: string; enabled: boolean }>
}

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
  const resolveActor = (route: RouteContext) => {
    const token = bearer(route)
    const found = token ? account.store.accountByToken(token) : null
    const accountId = found?.id || currentAccountId().trim()
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && !accountId) throw new CollabError('需要登录', 401)
    const effectiveAccount = accountId || 'local'
    const requestedWs =
      String(route.query.get('workspaceId') ?? '').trim() ||
      currentRequestWorkspaceId().trim() ||
      (effectiveAccount !== 'local' ? account.store.accountActiveWorkspace(effectiveAccount) ?? '' : '') ||
      account.store.activeWorkspaceId() ||
      ''
    if (rbac && !requestedWs) throw new CollabError('需要空间', 400)
    if (rbac && !account.store.isMember(effectiveAccount, requestedWs)) {
      throw new CollabError('不在这个空间', 403)
    }
    const workspaceId = requestedWs || 'default'
    const canManageWorkspace =
      !rbac || account.store.canManageWorkspaceActivation(effectiveAccount, workspaceId)
    return { accountId: effectiveAccount, workspaceId, rbac, canManageWorkspace }
  }

  const canRead = (accountId: string, workspaceId: string, rbac: boolean, kind: ActivationResourceKind, id: string) => {
    if (!rbac) return true
    if (kind === 'plugin') {
      const pluginStore = ctx.get('pluginStore' as never) as PluginStorePort | undefined
      if (pluginStore?.isBuiltin?.(id)) return true
    }
    if (kind === 'mcp' && id === 'echo') return true
    return account.store.authorization.authorize(
      { type: 'account', accountId, workspaceId },
      'resource:read',
      { type: 'record', workspaceId, collection: collectionForKind(kind), recordId: id },
    ).allowed
  }

  const isRecordPrivate = (workspaceId: string, rbac: boolean, kind: ActivationResourceKind, id: string): boolean => {
    if (!rbac) return false
    if (kind === 'plugin') {
      const pluginStore = ctx.get('pluginStore' as never) as PluginStorePort | undefined
      if (pluginStore?.isBuiltin?.(id)) return false
    }
    if (kind === 'mcp' && id === 'echo') return false
    return (
      account.store.authorization.effectiveAccessMode({
        type: 'record',
        workspaceId,
        collection: collectionForKind(kind),
        recordId: id,
      }) === 'private'
    )
  }

  const listAgents = async (): Promise<Array<{ id: string; title: string }>> => {
    const db = ctx.get('database' as never) as DbPort | undefined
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
    const http = ctx.get('http' as never) as { broadcast?: (type: string, payload: unknown) => void } | undefined
    http?.broadcast?.('database', { ts: Date.now(), collection })
  }

  // 1. 单个资源启用范围详情（供 /plugins、/mcp、/skills 表格的启用范围浮窗使用）
  ctx.http.route('GET', '/api/activations/resource', async (route) => {
    try {
      const actor = resolveActor(route)
      const kind = parseKind(route.query.get('kind'))
      const id = String(route.query.get('id') ?? '').trim()
      if (!kind || !id) {
        route.send(400, { error: '缺少 kind 或 id' })
        return
      }
      if (!canRead(actor.accountId, actor.workspaceId, actor.rbac, kind, id)) {
        route.send(404, { error: 'not found' })
        return
      }
      const bundle = account.store.activations.bundleFor({
        workspaceId: actor.workspaceId,
        resourceKind: kind,
        resourceId: id,
        accountId: actor.accountId,
      })
      let legacyEnabled = false
      if (kind === 'plugin') {
        legacyEnabled = account.store.hasPluginLoad(actor.accountId, actor.workspaceId, id)
      } else if (kind === 'mcp') {
        const mcp = ctx.get('mcp' as never) as McpPort | undefined
        legacyEnabled = Boolean(mcp?.listServers?.().find((s) => s.id === id)?.enabled)
      } else {
        const skills = ctx.get('skills' as never) as SkillsPort | undefined
        legacyEnabled = Boolean(skills?.list?.().find((s) => s.id === id)?.enabled)
      }
      const effective = resolveViewerActivation(kind, bundle, legacyEnabled)
      const isPrivate = isRecordPrivate(actor.workspaceId, actor.rbac, kind, id)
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
      const actor = resolveActor(route)
      const agentId = String(route.params.agentId ?? '').trim()
      if (!agentId) {
        route.send(400, { error: '缺少 agentId' })
        return
      }
      if (actor.rbac) {
        const readable = account.store.authorization.authorize(
          { type: 'account', accountId: actor.accountId, workspaceId: actor.workspaceId },
          'resource:read',
          { type: 'record', workspaceId: actor.workspaceId, collection: '/agents', recordId: agentId },
        ).allowed
        if (!readable) {
          route.send(404, { error: 'not found' })
          return
        }
      }
      const agentOwner =
        account.store.tenantForRecord('/agents', agentId)?.accountId?.trim() || actor.accountId
      const isOwner = !actor.rbac || actor.accountId === 'local' || actor.accountId === agentOwner
      const canEditAgentOverride =
        !actor.rbac ||
        isOwner ||
        account.store.authorization.authorize(
          { type: 'account', accountId: actor.accountId, workspaceId: actor.workspaceId },
          'resource:update',
          { type: 'record', workspaceId: actor.workspaceId, collection: '/agents', recordId: agentId },
        ).allowed

      const mcpSvc = ctx.get('mcp' as never) as McpPort | undefined
      const mcpBundles = account.store.activations.bundlesForKind({
        workspaceId: actor.workspaceId,
        resourceKind: 'mcp',
        accountId: actor.accountId,
        agentOwnerAccountId: agentOwner,
      })
      const mcps = (mcpSvc?.listServers?.() ?? [])
        .filter((row) => row.builtin || canRead(actor.accountId, actor.workspaceId, actor.rbac, 'mcp', row.id))
        .map((row) => {
          if (row.builtin) {
            return {
              id: row.id,
              name: row.id,
              status: row.status,
              builtin: true,
              toolCount: row.toolCount,
              totalToolCount: row.totalToolCount,
              error: row.error ?? '',
              agentOverride: 'inherit' as AgentOverrideState,
              active: true,
              autoInject: true,
              reason: 'all',
              sourceLabel: '内置',
              inheritedSourceLabel: '内置',
            }
          }
          const bundle = mcpBundles.get(row.id) ?? emptyActivationBundle()
          const resolved = resolveAgentActivation('mcp', bundle, {
            agentId,
            usePersonalOverride: isOwner,
            legacyEnabled: row.enabled,
          })
          return {
            id: row.id,
            name: row.id,
            status: row.status,
            builtin: false,
            toolCount: row.toolCount,
            totalToolCount: row.totalToolCount,
            error: row.error ?? '',
            agentOverride: resolved.agentOverride,
            active: resolved.active,
            autoInject: resolved.autoInject,
            reason: resolved.reason,
            sourceLabel: resolved.sourceLabel,
            inheritedSourceLabel: resolved.inheritedSourceLabel,
          }
        })

      const skillSvc = ctx.get('skills' as never) as SkillsPort | undefined
      const skillBundles = account.store.activations.bundlesForKind({
        workspaceId: actor.workspaceId,
        resourceKind: 'skill',
        accountId: actor.accountId,
        agentOwnerAccountId: agentOwner,
      })
      const skills = (skillSvc?.list?.() ?? [])
        .filter((row) => canRead(actor.accountId, actor.workspaceId, actor.rbac, 'skill', row.id))
        .map((row) => {
          const bundle = skillBundles.get(row.id) ?? emptyActivationBundle()
          const resolved = resolveAgentActivation('skill', bundle, {
            agentId,
            usePersonalOverride: isOwner,
            legacyEnabled: row.enabled,
          })
          return {
            id: row.id,
            name: row.name,
            description: row.description,
            source: row.source,
            agentOverride: resolved.agentOverride,
            active: resolved.active,
            autoInject: resolved.autoInject,
            reason: resolved.reason,
            sourceLabel: resolved.sourceLabel,
            inheritedSourceLabel: resolved.inheritedSourceLabel,
          }
        })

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
      const actor = resolveActor(route)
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
      if (!kind || !resourceId || (scopeKind !== 'workspace' && scopeKind !== 'account' && scopeKind !== 'agent')) {
        route.send(400, { error: '参数无效：需要 resourceKind、resourceId 与 scopeKind' })
        return
      }
      if (!canRead(actor.accountId, actor.workspaceId, actor.rbac, kind, resourceId)) {
        route.send(404, { error: 'not found' })
        return
      }

      if (scopeKind === 'workspace') {
        if (!actor.canManageWorkspace) {
          route.send(403, { error: '只有空间管理员可以修改空间默认启用范围' })
          return
        }
        const wantsEnabled = body.enabled !== false
        if (wantsEnabled && isRecordPrivate(actor.workspaceId, actor.rbac, kind, resourceId)) {
          route.send(400, { error: '私人记录不能设为空间默认启用，请先将分享范围改为「空间」' })
          return
        }
        if (body.reset === true) {
          account.store.activations.clearRule({
            workspaceId: actor.workspaceId,
            resourceKind: kind,
            resourceId,
            scopeKind: 'workspace',
          })
        } else {
          account.store.activations.setRule({
            workspaceId: actor.workspaceId,
            resourceKind: kind,
            resourceId,
            scopeKind: 'workspace',
            enabled: wantsEnabled,
            targetMode: normalizeTargetMode(body.targetMode, kind) as ActivationTargetMode,
            agentIds: normalizeAgentIds(body.agentIds),
            updatedBy: actor.accountId,
          })
        }
      } else if (scopeKind === 'account') {
        if (body.reset === true) {
          account.store.activations.clearRule({
            workspaceId: actor.workspaceId,
            resourceKind: kind,
            resourceId,
            scopeKind: 'account',
            accountId: actor.accountId,
          })
        } else {
          account.store.activations.setRule({
            workspaceId: actor.workspaceId,
            resourceKind: kind,
            resourceId,
            scopeKind: 'account',
            accountId: actor.accountId,
            enabled: body.enabled !== false,
            targetMode: normalizeTargetMode(body.targetMode, kind) as ActivationTargetMode,
            agentIds: normalizeAgentIds(body.agentIds),
            updatedBy: actor.accountId,
          })
        }
      } else {
        // scopeKind === 'agent'
        if (kind === 'plugin') {
          route.send(400, { error: '纯界面插件不支持按单个代理覆盖' })
          return
        }
        const agentId = String(body.agentId ?? '').trim()
        if (!agentId) {
          route.send(400, { error: '缺少 agentId' })
          return
        }
        const agentOwner =
          account.store.tenantForRecord('/agents', agentId)?.accountId?.trim() || actor.accountId
        if (actor.rbac) {
          const editable =
            actor.accountId === agentOwner ||
            account.store.authorization.authorize(
              { type: 'account', accountId: actor.accountId, workspaceId: actor.workspaceId },
              'resource:update',
              { type: 'record', workspaceId: actor.workspaceId, collection: '/agents', recordId: agentId },
            ).allowed
          if (!editable) {
            route.send(403, { error: '无权修改该代理的能力配置' })
            return
          }
        }
        const override = String(body.override ?? '').trim() as AgentOverrideState
        const targetOwner = agentOwner || actor.accountId
        if (body.reset === true || override === 'inherit') {
          account.store.activations.clearRule({
            workspaceId: actor.workspaceId,
            resourceKind: kind,
            resourceId,
            scopeKind: 'agent',
            accountId: targetOwner,
            agentId,
          })
        } else {
          const on = override ? override === 'on' : body.enabled !== false
          account.store.activations.setRule({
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
      }

      // 触发运行时挂载 / 连接同步 + 广播表格刷新
      if (kind === 'plugin') {
        const pluginStore = ctx.get('pluginStore' as never) as PluginStorePort | undefined
        await pluginStore?.syncActivationMount?.(resourceId)
      } else if (kind === 'mcp') {
        const mcpSvc = ctx.get('mcp' as never) as McpPort | undefined
        await mcpSvc?.syncActivationConnection?.(resourceId)
      }
      broadcastCollection(collectionForKind(kind))

      const bundle = account.store.activations.bundleFor({
        workspaceId: actor.workspaceId,
        resourceKind: kind,
        resourceId,
        accountId: actor.accountId,
      })
      const effective = resolveViewerActivation(
        kind,
        bundle,
        kind === 'plugin' ? account.store.hasPluginLoad(actor.accountId, actor.workspaceId, resourceId) : false,
      )
      route.send(200, { ok: true, effective })
    } catch (error) {
      fail(route, error)
    }
  })

  // 4. 非动态一次性批量启停：按群聊、成员视图或 Agent 视图直接批量写入每个成员 / Agent 的独立开关
  ctx.http.route('POST', '/api/activations/batch', async (route) => {
    try {
      const actor = resolveActor(route)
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
        route.send(400, { error: '参数无效：需要 resourceKind 与 resourceId' })
        return
      }
      if (!canRead(actor.accountId, actor.workspaceId, actor.rbac, kind, resourceId)) {
        route.send(404, { error: 'not found' })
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
        const participants = account.store.channelBatchParticipants(actor.workspaceId, channelId)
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
        route.send(400, { error: '请至少选择一个群聊、成员视图或代理视图' })
        return
      }

      let updatedAccounts = 0
      let updatedAgents = 0
      let skipped = 0

      for (const targetAccountId of targetAccounts) {
        const canTouchAccount = actor.canManageWorkspace || targetAccountId === actor.accountId
        if (!canTouchAccount || !canRead(targetAccountId, actor.workspaceId, actor.rbac, kind, resourceId)) {
          skipped += 1
          continue
        }
        if (kind === 'plugin') {
          account.store.setPluginLoad(targetAccountId, actor.workspaceId, resourceId, enabled)
          account.store.activations.setRule({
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
          account.store.activations.setRule({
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
            account.store.tenantForRecord('/agents', targetAgentId)?.accountId?.trim() || actor.accountId
          if (actor.rbac) {
            const editable =
              actor.canManageWorkspace ||
              actor.accountId === agentOwner ||
              account.store.authorization.authorize(
                { type: 'account', accountId: actor.accountId, workspaceId: actor.workspaceId },
                'resource:update',
                { type: 'record', workspaceId: actor.workspaceId, collection: '/agents', recordId: targetAgentId },
              ).allowed
            if (!editable) {
              skipped += 1
              continue
            }
          }
          account.store.activations.setRule({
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
        route.send(403, { error: '没有可批量修改的成员或代理（请确认权限及记录可见范围）' })
        return
      }

      if (kind === 'plugin') {
        const pluginStore = ctx.get('pluginStore' as never) as PluginStorePort | undefined
        await pluginStore?.syncActivationMount?.(resourceId)
      } else if (kind === 'mcp') {
        const mcpSvc = ctx.get('mcp' as never) as McpPort | undefined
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
