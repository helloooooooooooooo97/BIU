import { createHash } from 'node:crypto'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getAccountPort, type AccountServicePort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { normalizeSchemaPack } from '@biu/type-file-system'
import { buildAccessExplanation, type BuildAccessExplanationInput } from '../access-explanation.ts'
import { normalizeAuthzRole } from '../shared/authz-labels.ts'
import {
  TAGS_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  isIndexCollection,
  isPersonalOnlyCollection,
  normalizeCollectionPath,
} from '../paths.ts'
import { matchListFilterRecord } from '../query-logic.ts'
import { resolveScopeTarget } from './access-policy.ts'
import type { StoredView } from './saved-views.ts'
import {
  databaseHttpFailure,
  extractOriginClientId,
  runWithOriginClientId,
  type DatabaseHttpRouteContext,
} from './http-routes-shared.ts'

const BASE64_AVATAR_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif|avif|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$/i
const INLINE_AVATAR_URL_THRESHOLD = 256

function toAccountAvatarUrl(rawAvatar: string, accountId: string, workspaceId?: string): string {
  const trimmed = String(rawAvatar ?? '').trim()
  const id = String(accountId ?? '').trim()
  if (!trimmed || !id || trimmed.length <= INLINE_AVATAR_URL_THRESHOLD) return trimmed
  if (!BASE64_AVATAR_RE.test(trimmed)) return trimmed
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 12)
  const ws = String(workspaceId ?? '').trim()
  const qs = ws ? `ws=${encodeURIComponent(ws)}&v=${hash}` : `v=${hash}`
  return `/api/account/avatar/${encodeURIComponent(id)}?${qs}`
}

export function registerDatabaseViewAndAccessRoutes(routeCtx: DatabaseHttpRouteContext) {
  const { ctx, db, savedViews, shares, tags, activeDataLocation, ensureSeedsForPath, requireSavedViewsPath } = routeCtx

  ctx.http.route('GET', '/api/db/saved-views', async (route) => {
    try {
      const accountId = currentAccountId()
      const singlePath = String(route.query.get('path') ?? '').trim()
      if (singlePath) {
        const normalized = normalizeCollectionPath(singlePath)
        await requireSavedViewsPath(normalized)
        const views = await savedViews.runWithWarmedPolicyAsync(accountId, async () => {
          ensureSeedsForPath(normalized)
          await savedViews.runPreReadHooksAsync(normalized)
          await savedViews.flushAsync()
          return savedViews.clientViewsFor(normalized, accountId)
        })
        route.send(200, { views })
        return
      }
      const rawPaths = String(route.query.get('paths') ?? '').trim()
      const requestedPaths = rawPaths
        ? rawPaths.split(',').map((p) => normalizeCollectionPath(p)).filter((p) => p && p !== '/' && p !== VIEWS_COLLECTION_PATH)
        : db.collectionsList().map((spec) => normalizeCollectionPath(spec.path)).filter((p) => p && p !== '/' && p !== VIEWS_COLLECTION_PATH)
      const allowedPaths: string[] = []
      for (const path of new Set(requestedPaths)) {
        try {
          await requireSavedViewsPath(path)
          allowedPaths.push(path)
        } catch {
          continue
        }
      }
      const viewsByPath = await savedViews.runWithWarmedPolicyAsync(accountId, async () => {
        const out: Record<string, StoredView[]> = {}
        for (const path of allowedPaths) {
          ensureSeedsForPath(path)
          await savedViews.runPreReadHooksAsync(path)
          out[path] = savedViews.clientViewsFor(path, accountId)
        }
        await savedViews.flushAsync()
        return out
      })
      route.send(200, { viewsByPath })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('POST', '/api/db/saved-views', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        /**
         * 默认是字段级增量写：upsert 只合并传入字段并由服务端单调递增 revision，remove 只删指定 id。
         * 需要整份同步的老调用方显式传 replace: true。
         */
        const body = (await route.json()) as {
          path?: string
          views?: StoredView[]
          upsert?: StoredView[]
          remove?: string[]
          replace?: boolean
          detachAutomations?: 'snapshot' | 'pause'
        }
        const path = normalizeCollectionPath(String(body?.path ?? ''))
        const accountId = currentAccountId()
        await requireSavedViewsPath(path)
        const removals = (body.remove ?? []).map(String).filter(Boolean)
        const wsId = currentRequestWorkspaceId() || ''
        try {
          const views = await savedViews.runWithWarmedPolicyAsync(accountId, async () => {
            ensureSeedsForPath(path)
            if (
              removals.length > 0 &&
              (body.detachAutomations === 'snapshot' || body.detachAutomations === 'pause') &&
              db.automations.hasSqlDriver()
            ) {
              const existingViews = savedViews.clientViewsFor(path, accountId, wsId)
              for (const viewId of removals) {
                const target = existingViews.find((v) => String(v.id) === viewId)
                await db.automations.pauseRulesForMissingViewAsync(
                  wsId,
                  path,
                  viewId,
                  body.detachAutomations,
                  target?.filterTree as Record<string, unknown> | undefined,
                )
              }
              await db.automations.warmViewRefCountsAsync(wsId)
            }
            let out: StoredView[] = []
            if (body.replace === true || (body.upsert === undefined && body.remove === undefined)) {
              const next = Array.isArray(body.views) ? body.views : []
              savedViews.replace(path, next, accountId)
              out = savedViews.clientViewsFor(path, accountId)
            } else {
              const result = savedViews.applyPatch(path, { upsert: body.upsert ?? [], remove: removals }, accountId)
              out = result.views
            }
            await savedViews.flushAsync()
            return out
          })
          db.notifyViewCatalog(path)
          route.send(200, { ok: true, views })
        } catch (innerError) {
          const msg = innerError instanceof Error ? innerError.message : String(innerError)
          if (msg.includes('AUTOMATION_VIEW_REFERENCED') && removals.length > 0 && db.automations.hasSqlDriver()) {
            const bound: Array<{ id: string; name: string }> = []
            for (const viewId of removals) {
              const rules = await db.automations.listEnabledByViewRefAsync(wsId, path, viewId)
              for (const r of rules) bound.push({ id: r.id, name: r.name })
            }
            route.send(409, {
              error: msg,
              code: 'AUTOMATION_VIEW_REFERENCED',
              automations: bound,
            })
            return
          }
          throw innerError
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const status =
          msg.includes('MEMBER_VIEW_REFERENCED') || msg.includes('AUTOMATION_VIEW_REFERENCED')
            ? 409
            : msg.includes('permission denied')
              ? 403
              : 400
        route.send(status, { error: msg })
      }
    })
  })

  ctx.http.route('GET', '/api/db/access-explain', async (route) => {
    try {
      const collection = String(route.query.get('collection') ?? '').trim()
      const recordId = String(route.query.get('recordId') ?? '').trim()
      const tableLabel = String(route.query.get('tableLabel') ?? '').trim()
      const builtin = route.query.get('builtin') === '1'
      const fallbackRoleParam = String(route.query.get('role') ?? '').trim()
      if (!collection || !recordId) {
        route.send(400, { error: 'collection and recordId are required' })
        return
      }
      const location = activeDataLocation()
      const localOnly = location !== 'cloud'
      if (builtin) {
        route.send(200, buildAccessExplanation({ collection, recordId, tableLabel, builtin: true, localOnly }))
        return
      }
      await db.requirePath(`${collection}/${recordId}`, 'resource:read')
      const rawRecord = (await db.read(`${collection}/${recordId}`)) as {
        value?: { id?: unknown; title?: unknown; name?: unknown; [key: string]: unknown }
      }
      const record = rawRecord.value ? { id: recordId, ...rawRecord.value } : { id: recordId }
      const target = resolveScopeTarget(collection, recordId, record)
      const recordTitle = String(record.title ?? record.name ?? '').trim() || target.id
      const publicShares: NonNullable<BuildAccessExplanationInput['publicShares']> = (
        await shares.listRecordsAsync(target.collection)
      ).map((share) => ({
        kind: 'record' as const,
        collection: share.collection,
        recordId: share.recordId,
      }))
      let access: BuildAccessExplanationInput['access']
      const recordTitles: Record<string, string> = {
        [`${target.collection}\t${target.id}`]: recordTitle,
      }
      if (!localOnly) {
        const account = getAccountPort(ctx)
        const actorId = currentAccountId()
        if (actorId && account?.store?.recordAccessAsync) {
          access = (await account.store.recordAccessAsync(
            actorId,
            target.collection,
            target.id,
            record,
          )) as NonNullable<BuildAccessExplanationInput['access']>
          const refs = new Map<string, { collection: string; recordId: string }>()
          for (const anc of access.inheritance?.ancestors ?? []) {
            refs.set(`${anc.collection}\t${anc.recordId}`, { collection: anc.collection, recordId: anc.recordId })
          }
          const seenShareCollections = new Set<string>([target.collection])
          for (const anc of access.inheritance?.ancestors ?? []) {
            if (!anc.collection || seenShareCollections.has(anc.collection)) continue
            seenShareCollections.add(anc.collection)
            for (const share of await shares.listRecordsAsync(anc.collection)) {
              publicShares.push({
                kind: 'record',
                collection: share.collection,
                recordId: share.recordId,
              })
            }
          }
          for (const step of access.roleChain ?? []) {
            if (step.collection && step.recordId) {
              refs.set(`${step.collection}\t${step.recordId}`, { collection: step.collection, recordId: step.recordId })
            }
          }
          for (const [key, ref] of refs) {
            if (recordTitles[key]) continue
            try {
              const got = (await db.read(`${ref.collection}/${ref.recordId}`)) as {
                value?: { title?: unknown; name?: unknown }
              }
              const title = String(got.value?.title ?? got.value?.name ?? '').trim()
              if (title) recordTitles[key] = title
            } catch {
              /* 祖先记录当前用户不可读时，保留 ID 兜底 */
            }
          }
        }
      }
      const fallbackRole = normalizeAuthzRole(fallbackRoleParam) ?? (localOnly ? 'owner' : 'viewer')
      const spec = db.collection(target.collection) ?? db.collection(collection)
      const explanation = buildAccessExplanation({
        collection: target.collection,
        recordId: target.id,
        recordTitle,
        tableLabel: tableLabel || spec?.label || '',
        localOnly,
        fallbackRole,
        publicShares,
        recordTitles,
        access,
      })
      route.send(200, explanation)
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('GET', '/api/db/tags', async (route) => {
    try {
      await db.requirePath(TAGS_COLLECTION_PATH, 'resource:read')
      const collect = route.query.get('collect') || ''
      if (collect) {
        route.send(200, await db.collectTag(collect))
        return
      }
      const q = route.query.get('q') || ''
      const allTags = await tags.listAsync(q)
      if (tags.hasSqlDriver()) {
        await tags.deletedIdsAsync(TAGS_COLLECTION_PATH)
      }
      const allowedIds = await db.visibleTagIdsAsync(
        allTags.map((item) => item.id),
        'resource:read',
      )
      const visibleTags = allTags.filter((item) => allowedIds.has(item.id))
      const payload: { tags: ReturnType<typeof tags.list>; filled?: Awaited<ReturnType<typeof tags.filledFieldCountsAsync>> } = {
        tags: visibleTags,
      }
      if (route.query.get('filled')) {
        const allFilled = await tags.filledFieldCountsAsync()
        const filteredFilled: Record<string, Record<string, number>> = {}
        for (const [tagId, counts] of Object.entries(allFilled)) {
          if (allowedIds.has(tagId)) filteredFilled[tagId] = counts
        }
        payload.filled = filteredFilled
      }
      route.send(200, payload)
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/db/tags', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const body = (await route.json()) as { tags?: unknown[] }
        await db.requirePath(TAGS_COLLECTION_PATH, 'resource:update')
        const listed = Array.isArray(body.tags) ? body.tags : []
        const rbac = getRuntimePolicy().authzMode === 'rbac'
        if (tags.hasSqlDriver()) {
          await tags.deletedIdsAsync(TAGS_COLLECTION_PATH)
        }
        for (const item of listed) {
          const pack = normalizeSchemaPack(item)
          if (!pack) continue
          if (
            rbac &&
            (await tags.getAsync(pack.id)) &&
            !(await db.visibleTagIdsAsync([pack.id], 'resource:update')).has(pack.id)
          ) {
            route.send(403, { error: `无权修改标签定义: ${pack.id}` })
            return
          }
          await tags.upsertAsync(pack)
          await db.recordTagOwnershipAsync(pack.id)
        }
        db.notifyTagCatalog()
        const allTags = await tags.listAsync()
        const allowedIds = await db.visibleTagIdsAsync(
          allTags.map((item) => item.id),
          'resource:read',
        )
        route.send(200, { ok: true, tags: allTags.filter((item) => allowedIds.has(item.id)) })
      } catch (error) {
        route.send(400, { error: String(error) })
      }
    })
  })

  const resolveWorkspaceContextAsync = async (account: AccountServicePort | undefined) => {
    const policy = getRuntimePolicy()
    const actorId = currentAccountId()
    const workspaceId =
      currentRequestWorkspaceId() ||
      (policy.allowImplicitActiveWorkspace && account?.store?.activeWorkspaceIdAsync
        ? ((await account.store.activeWorkspaceIdAsync()) ?? '')
        : '') ||
      ''
    return { actorId, workspaceId }
  }

  const resolveMemberViewMatchesAsync = async (
    account: AccountServicePort | undefined,
    actorId: string,
    workspaceId: string,
    view: StoredView,
  ) => {
    const rawMembers = account?.store?.membersAsync
      ? await account.store.membersAsync(actorId, workspaceId)
      : []
    const memberSpec = db.collection(WORKSPACE_MEMBERS_COLLECTION_PATH)
    const filter: Record<string, unknown> = { ...(view.filters ?? {}) }
    if (view.filterTree) filter.$tree = view.filterTree
    const allTags = await db.tags.listAsync()
    const q = String(view.query ?? '').trim().toLowerCase()
    const buildMatches = () => {
      const matched: Array<{ id: string; name: string; email: string; avatar?: string; memberKind: string }> = []
      for (const member of rawMembers) {
        const baseRow = {
          id: member.id,
          title: member.name || member.email,
          name: member.name,
          email: member.email,
          role: member.role,
          membershipKind: member.member_kind,
          joinedAt: member.created_at,
        }
        const taggedRow = memberSpec ? db.applyTagOverlay(memberSpec, baseRow, allTags) : baseRow
        if (!matchListFilterRecord(taggedRow, filter, memberSpec?.schema as never, allTags)) continue
        if (q) {
          const hay = `${member.name} ${member.email} ${member.role}`.toLowerCase()
          if (!hay.includes(q)) continue
        }
        const avatar = member.avatar ? toAccountAvatarUrl(member.avatar, member.id, workspaceId) : ''
        matched.push({
          id: member.id,
          name: member.name || member.email,
          email: member.email,
          ...(avatar ? { avatar } : {}),
          memberKind: member.member_kind,
        })
      }
      return matched
    }
    if (memberSpec && rawMembers.length > 0 && db.tags.hasSqlDriver()) {
      return db.tags.withPrefetchedOverlaysAsync(
        rawMembers.map((member) => ({ collection: WORKSPACE_MEMBERS_COLLECTION_PATH, recordId: member.id })),
        { tags: true },
        buildMatches,
      )
    }
    return buildMatches()
  }

  // 成员视图与聊天组列表：区分「管理员锁定动态成员组」「个人/公开快捷名单」与「动态聊天组」
  ctx.http.route('GET', '/api/db/member-views', async (route) => {
    try {
      const account = getAccountPort(ctx)
      const { actorId, workspaceId } = await resolveWorkspaceContextAsync(account)
      if (!workspaceId) {
        route.send(200, { views: [], channels: [] })
        return
      }
      if (db.tags.hasSqlDriver()) await db.tags.ensureListCachedAsync()
      const visibleViews = await savedViews.runWithWarmedPolicyAsync(
        actorId,
        async () => {
          const views = savedViews.listMemberViews(workspaceId, actorId)
          await savedViews.flushAsync()
          return views
        },
        workspaceId,
      )
      const grantCountsMap = account?.store?.memberViewGrantCountsAsync
        ? await account.store.memberViewGrantCountsAsync(workspaceId)
        : null
      const items = await Promise.all(
        visibleViews.map(async (view) => {
          const isLocked = Boolean(view.locked)
          const matched = await resolveMemberViewMatchesAsync(account, actorId, workspaceId, view)
          const grantCount = isLocked
            ? grantCountsMap
              ? (grantCountsMap.get(String(view.id)) ?? 0)
              : account?.store?.memberViewGrantCountAsync
                ? await account.store.memberViewGrantCountAsync(workspaceId, String(view.id))
                : 0
            : 0
          return {
            id: String(view.id),
            name: String(view.name || view.id),
            locked: isLocked,
            isLocked,
            createdBy: view.createdBy ?? '',
            memberCount: matched.length,
            grantCount,
          }
        }),
      )
      const channels = account?.store?.listGrantableChannelsAsync
        ? await account.store.listGrantableChannelsAsync(actorId, workspaceId)
        : []
      route.send(200, { views: items, channels })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  // 成员视图瞬时展开：返回当前命中的成员名单（用于个人/公开视图的一次性快照授权，或动态组预览）
  ctx.http.route('GET', '/api/db/member-views/:viewId/resolve', async (route) => {
    try {
      const viewId = String(route.params.viewId ?? '').trim()
      if (!viewId) {
        route.send(400, { error: 'viewId required' })
        return
      }
      const account = getAccountPort(ctx)
      const { actorId, workspaceId } = await resolveWorkspaceContextAsync(account)
      if (db.tags.hasSqlDriver()) await db.tags.ensureListCachedAsync()
      const visible = await savedViews.runWithWarmedPolicyAsync(
        actorId,
        async () => {
          const views = savedViews.listMemberViews(workspaceId, actorId)
          await savedViews.flushAsync()
          return views
        },
        workspaceId,
      )
      const view = visible.find((item) => String(item.id) === viewId)
      if (!view) {
        route.send(404, { error: 'member view not found' })
        return
      }
      const members = await resolveMemberViewMatchesAsync(account, actorId, workspaceId, view)
      route.send(200, {
        viewId: String(view.id),
        name: String(view.name || view.id),
        locked: Boolean(view.locked),
        isLocked: Boolean(view.locked),
        members,
      })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  // 解除或删除被引用的管理员锁定成员视图：显式选择「固化为当前名单 (freeze)」或「取消关联授权 (revoke)」
  ctx.http.route('POST', '/api/db/member-views/:viewId/release', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const viewId = String(route.params.viewId ?? '').trim()
        if (!viewId) {
          route.send(400, { error: 'viewId required' })
          return
        }
        const body = (await route.json()) as {
          action?: 'unlock' | 'delete'
          mode?: 'freeze' | 'revoke'
        }
        const action = body?.action === 'delete' ? 'delete' : 'unlock'
        const mode = body?.mode === 'revoke' ? 'revoke' : body?.mode === 'freeze' ? 'freeze' : null
        if (!mode) {
          route.send(400, { error: 'mode must be freeze or revoke' })
          return
        }
        const account = getAccountPort(ctx)
        const { actorId, workspaceId } = await resolveWorkspaceContextAsync(account)
        if (!actorId || !workspaceId || !account?.store) {
          route.send(403, { error: 'permission denied' })
          return
        }
        const role = await account.store.memberRoleAsync?.(actorId, workspaceId)
        if (role !== 'owner' && role !== 'admin') {
          route.send(403, { error: 'permission denied: MEMBER_LOCKED_VIEW_ADMIN_ONLY' })
          return
        }
        await savedViews.ensureWorkspaceHydratedAsync(workspaceId)
        if (db.tags.hasSqlDriver()) await db.tags.ensureListCachedAsync()
        const view = savedViews.getMemberView(workspaceId, viewId)
        if (!view) {
          route.send(404, { error: 'member view not found' })
          return
        }
        let transition: Record<string, unknown> = {}
        if (mode === 'freeze') {
          const matched = await resolveMemberViewMatchesAsync(account, actorId, workspaceId, view)
          transition =
            (await account.store.freezeMemberViewGrantsAsync?.(
              actorId,
              workspaceId,
              viewId,
              matched.map((m) => m.id),
            )) ?? {}
        } else {
          transition = (await account.store.revokeAllMemberViewGrantsAsync?.(actorId, workspaceId, viewId)) ?? {}
        }
        await savedViews.runWithWarmedPolicyAsync(
          actorId,
          async () => {
            savedViews.applyPatch(
              WORKSPACE_MEMBERS_COLLECTION_PATH,
              {
                upsert: [{ id: viewId, locked: false }],
              },
              actorId,
              workspaceId,
            )
            if (action === 'delete') {
              savedViews.remove(`${WORKSPACE_MEMBERS_COLLECTION_PATH}::${viewId}`, actorId, [], workspaceId)
            }
            await savedViews.flushAsync()
          },
          workspaceId,
        )
        db.notifyViewCatalog(WORKSPACE_MEMBERS_COLLECTION_PATH)
        db.notifyShareChange()
        route.send(200, { ok: true, action, mode, ...transition })
      } catch (error) {
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })

  const resolveBatchTargetIds = async (body: {
    collection?: string
    recordIds?: unknown
    viewId?: string
    filter?: Record<string, unknown>
    q?: string
  }) => {
    const collection = normalizeCollectionPath(String(body?.collection ?? ''))
    if (!collection || collection === '/') throw new Error('collection required')
    if (Array.isArray(body?.recordIds) && body.recordIds.length > 0) {
      return {
        collection,
        recordIds: [...new Set(body.recordIds.map((id) => String(id ?? '').trim()).filter(Boolean))],
      }
    }
    let resolvedFilter: Record<string, unknown> | undefined =
      body?.filter && typeof body.filter === 'object' && !Array.isArray(body.filter) ? { ...body.filter } : undefined
    let q = typeof body?.q === 'string' ? body.q : ''
    if (body?.viewId) {
      const actorId = currentAccountId()
      const view = await savedViews.runWithWarmedPolicyAsync(actorId, () =>
        savedViews.viewsFor(collection, actorId).find((item) => String(item.id) === String(body.viewId)),
      )
      if (view) {
        if (!resolvedFilter) {
          const next: Record<string, unknown> = { ...(view.filters ?? {}) }
          if (view.filterTree) next.$tree = view.filterTree
          if (Object.keys(next).length) resolvedFilter = next
        }
        if (!q && view.query) q = String(view.query)
      }
    }
    const listed = await db.list(collection, resolvedFilter, { q, limit: 10000, columns: ['id'] })
    const items = listed.kind === 'collection' ? listed.items : []
    return {
      collection,
      recordIds: [...new Set(items.map((row) => String(row.id ?? '').trim()).filter(Boolean))],
    }
  }

  // 批量静态权限预览：统计命中总数、可管理数与将跳过的无权记录数
  ctx.http.route('POST', '/api/db/batch-permissions/preview', async (route) => {
    try {
      const body = (await route.json()) as {
        collection?: string
        recordIds?: unknown
        viewId?: string
        filter?: Record<string, unknown>
        q?: string
      }
      const { collection, recordIds } = await resolveBatchTargetIds(body)
      if (isPersonalOnlyCollection(collection)) {
        route.send(400, { error: '该数据类型仅自己可见，不支持分享' })
        return
      }
      if (isIndexCollection(collection)) {
        route.send(400, { error: '该衍生数据类型权限跟随源记录，不支持独立分享' })
        return
      }
      if (!db.collectionBatchPermissionsAllowed(collection)) {
        route.send(400, { error: '该数据类型不支持批量授权' })
        return
      }
      const account = getAccountPort(ctx)
      const { actorId } = await resolveWorkspaceContextAsync(account)
      if (!actorId || !account?.store?.previewBatchRecordPermissionsAsync) {
        route.send(200, {
          totalCount: recordIds.length,
          manageableCount: recordIds.length,
          skippedCount: 0,
          manageableIds: recordIds,
        })
        return
      }
      const preview = await account.store.previewBatchRecordPermissionsAsync(actorId, collection, recordIds)
      route.send(200, preview)
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  // 批量静态权限落库：单事务执行增量授权 / 回收 / 通用访问切换，自动跳过无管理权限记录
  ctx.http.route('POST', '/api/db/batch-permissions/apply', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const body = (await route.json()) as {
          collection?: string
          recordIds?: unknown
          viewId?: string
          filter?: Record<string, unknown>
          q?: string
          mode?: 'grant' | 'revoke' | 'access_mode'
          subjects?: Array<{ type?: string; id?: string; subjectType?: string; subjectId?: string }>
          role?: 'viewer' | 'commenter' | 'editor' | 'manager'
          accessMode?: 'private' | 'members'
          memberDefaultRole?: 'viewer' | 'editor'
        }
        const mode = body?.mode === 'grant' || body?.mode === 'revoke' || body?.mode === 'access_mode' ? body.mode : null
        if (!mode) {
          route.send(400, { error: 'mode must be grant, revoke, or access_mode' })
          return
        }
        const { collection, recordIds } = await resolveBatchTargetIds(body)
        if (isPersonalOnlyCollection(collection)) {
          route.send(400, { error: '该数据类型仅自己可见，不支持分享' })
          return
        }
        if (isIndexCollection(collection)) {
          route.send(400, { error: '该衍生数据类型权限跟随源记录，不支持独立分享' })
          return
        }
        if (!db.collectionBatchPermissionsAllowed(collection)) {
          route.send(400, { error: '该数据类型不支持批量授权' })
          return
        }
        const account = getAccountPort(ctx)
        const { actorId } = await resolveWorkspaceContextAsync(account)
        if (!actorId || !account?.store?.batchUpdateRecordPermissionsAsync) {
          route.send(403, { error: 'permission denied' })
          return
        }
        const subjects = Array.isArray(body.subjects)
          ? body.subjects
              .map((s) => {
                const subjectType = s?.subjectType ?? s?.type
                const subjectId = String(s?.subjectId ?? s?.id ?? '').trim()
                return subjectType === 'account' || subjectType === 'member_view' || subjectType === 'channel'
                  ? { subjectType, subjectId }
                  : null
              })
              .filter(
                (s): s is { subjectType: 'account' | 'member_view' | 'channel'; subjectId: string } =>
                  Boolean(s && s.subjectId),
              )
          : undefined
        const applyInput = {
          collection,
          recordIds,
          mode,
          ...(subjects ? { subjects } : {}),
          ...(body.role ? { role: body.role } : {}),
          ...(body.accessMode ? { accessMode: body.accessMode } : {}),
          ...(body.memberDefaultRole ? { memberDefaultRole: body.memberDefaultRole } : {}),
        }
        const result = await account.store.batchUpdateRecordPermissionsAsync(actorId, applyInput)
        if (result.updatedCount > 0) db.notifyShareChange()
        route.send(200, result)
      } catch (error) {
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })
}
