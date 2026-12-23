import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from 'cordis'
import { getAccountPort } from '@biu/host-runtime/ports'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { VIEWS_COLLECTION_PATH, WORKSPACE_MEMBERS_COLLECTION_PATH } from '../../paths.ts'
import { matchListFilterRecord } from '../../query-logic.ts'
import { viewRecordId, type SavedViewsStore } from '../saved-views.ts'
import type { SharesStore } from '../shares-store.ts'
import type { TagStore } from '../tags-store.ts'
import type { AutomationsStore } from '../automations/store.ts'

export interface SavedViewsPolicyDatabaseHost {
  readonly shares: SharesStore
  readonly tags: TagStore
  readonly automations?: AutomationsStore
  collection(pathOrId: string): CollectionSpec | undefined
  applyTagOverlay(spec: CollectionSpec, row: DbRecord, packs?: ReturnType<TagStore['list']>): DbRecord
}

type ViewPolicyRole = 'owner' | 'manager' | 'editor' | 'commenter' | 'viewer'
type ViewPolicyDecision = { allowed: boolean; effectiveRole?: ViewPolicyRole }

type WarmedViewPolicyFrame = {
  workspaceId: string
  accountId: string
  workspaceOwner: string | null
  isWorkspaceAdmin: boolean
  isInternalMember: boolean
  shareScopes: Map<string, 'personal' | 'workspace' | 'shared'>
  externalSharedIds: Set<string>
  memberViewGrantCounts: Map<string, number>
  decisions: Map<string, ViewPolicyDecision>
  pendingEffects: Array<Promise<unknown>>
}

export function bindSavedViewsPolicyGuard(
  ctx: Context,
  savedViews: SavedViewsStore,
  db: SavedViewsPolicyDatabaseHost,
): void {
  const account = getAccountPort(ctx)
  const viewPolicyAls = new AsyncLocalStorage<WarmedViewPolicyFrame>()

  const authorizeViewRecord = (
    workspaceId: string,
    collection: string,
    view: { id: string },
    accountId: string,
    action: 'resource:read' | 'resource:update' | 'resource:manage-permissions' | 'resource:delete',
  ) => {
    if (!account?.authorization || !workspaceId || !accountId) {
      return { allowed: true as const, effectiveRole: 'owner' as const }
    }
    const recId = viewRecordId(collection, view.id)
    if (!recId) return { allowed: false as const, effectiveRole: 'viewer' as const }
    const frame = viewPolicyAls.getStore()
    if (frame && frame.workspaceId === workspaceId && frame.accountId === accountId) {
      const hit = frame.decisions.get(`${action}\0${recId}`)
      if (hit) return hit
    }
    return { allowed: false as const }
  }

  savedViews.setPolicyGuard({
    withWarmedPolicy: async (workspaceId, accountId, viewIds, fn) => {
      if (db.automations?.hasSqlDriver()) {
        await db.automations.warmViewRefCountsAsync(workspaceId)
      }
      if (!account?.store || !workspaceId) return await fn()
      const store = account.store
      const auth = account.authorization
      const [ownerId, role, member, shareScopes, externalSet, shareRows, memberViewGrantCounts] = await Promise.all([
        store.workspaceOwnerIdAsync?.(workspaceId) ?? Promise.resolve(null),
        accountId ? (store.memberRoleAsync?.(accountId, workspaceId) ?? Promise.resolve(null)) : Promise.resolve(null),
        accountId ? (store.memberByIdAsync?.(workspaceId, accountId) ?? Promise.resolve(null)) : Promise.resolve(null),
        store.collectionOwnershipAsync?.(workspaceId, VIEWS_COLLECTION_PATH) ??
          Promise.resolve(new Map<string, 'personal' | 'workspace' | 'shared'>()),
        store.collectionExternalSharedIdsAsync?.(workspaceId, VIEWS_COLLECTION_PATH) ??
          Promise.resolve(new Set<string>()),
        db.shares.listRecordsAsync(VIEWS_COLLECTION_PATH, workspaceId),
        store.memberViewGrantCountsAsync?.(workspaceId) ?? Promise.resolve(new Map<string, number>()),
      ])
      const externalSharedIds = new Set<string>(externalSet)
      for (const share of shareRows) {
        if (!share.workspaceId || share.workspaceId === workspaceId) {
          if (share.recordId) externalSharedIds.add(share.recordId)
        }
      }
      const decisions = new Map<string, ViewPolicyDecision>()
      if (auth && accountId && viewIds.length > 0) {
        const uniqueIds = [...new Set(viewIds)]
        await auth.preloadCollectionAsync(workspaceId, VIEWS_COLLECTION_PATH, accountId)
        try {
          const actor = { type: 'account' as const, accountId, workspaceId }
          const actions = [
            'resource:read',
            'resource:update',
            'resource:manage-permissions',
            'resource:delete',
          ] as const
          await Promise.all(
            uniqueIds.flatMap((recId) =>
              actions.map(async (act) => {
                const res = {
                  type: 'record' as const,
                  workspaceId,
                  collection: VIEWS_COLLECTION_PATH,
                  recordId: recId,
                }
                const dec = await auth.authorizeAsync(actor, act, res)
                decisions.set(
                  `${act}\0${recId}`,
                  dec.allowed ? { allowed: true, effectiveRole: dec.effectiveRole } : { allowed: false },
                )
              }),
            ),
          )
        } finally {
          auth.releaseCollection(workspaceId, VIEWS_COLLECTION_PATH, accountId)
        }
      }
      const frame: WarmedViewPolicyFrame = {
        workspaceId,
        accountId,
        workspaceOwner: ownerId,
        isWorkspaceAdmin: !accountId || ownerId === accountId || role === 'owner' || role === 'admin',
        isInternalMember: !accountId || !member || member.member_kind === 'member',
        shareScopes,
        externalSharedIds,
        memberViewGrantCounts,
        decisions,
        pendingEffects: [],
      }
      const result = await viewPolicyAls.run(frame, fn)
      if (frame.pendingEffects.length > 0) {
        await Promise.all(frame.pendingEffects)
      }
      return result
    },
    workspaceOwner: (workspaceId) => {
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId) return frame.workspaceOwner
      return null
    },
    isWorkspaceAdmin: (workspaceId, accountId) => {
      if (!account?.store || !workspaceId || !accountId) return true
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId && frame.accountId === accountId) return frame.isWorkspaceAdmin
      return false
    },
    isInternalMember: (workspaceId, accountId) => {
      if (!account?.store || !workspaceId || !accountId) return true
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId && frame.accountId === accountId) return frame.isInternalMember
      return true
    },
    memberViewGrantCount: (workspaceId, viewId) => {
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId) {
        return frame.memberViewGrantCounts.get(viewId) ?? 0
      }
      return 0
    },
    automationViewRefCount: (workspaceId, collection, viewId) =>
      db.automations?.cachedViewRefCount(workspaceId, collection, viewId) ?? 0,
    onMemberViewChanged: (workspaceId) => {
      if (workspaceId) account?.authorization?.invalidateWorkspace(workspaceId)
      else account?.authorization?.invalidateAll()
    },
    canSeeView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:read').allowed,
    canModifyView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:update').allowed,
    canManageView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:manage-permissions').allowed,
    canRemoveView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:delete').allowed,
    viewRoleFor: (workspaceId, collection, view, accountId) => {
      const decision = authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:read')
      return decision.allowed ? (decision.effectiveRole ?? null) : null
    },
    shareScopesFor: (workspaceId) => {
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId) return frame.shareScopes
      return new Map()
    },
    externalSharedIdsFor: (workspaceId) => {
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId) return frame.externalSharedIds
      const set = new Set<string>()
      for (const share of db.shares.listRecordsCached(VIEWS_COLLECTION_PATH)) {
        if (!share.workspaceId || share.workspaceId === workspaceId) {
          if (share.recordId) set.add(share.recordId)
        }
      }
      return set
    },
    onCreated: (workspaceId, collection, view, ownerAccountId, initialPolicy) => {
      if (!workspaceId || !account?.store) return
      const recId = viewRecordId(collection, view.id)
      if (!recId) return
      const frame = viewPolicyAls.getStore()
      const ownerId = ownerAccountId || (frame && frame.workspaceId === workspaceId ? frame.workspaceOwner : null) || ''
      if (!ownerId) return
      const policy = {
        accessMode: initialPolicy?.accessMode ?? ('private' as const),
        memberDefaultRole: initialPolicy?.memberDefaultRole ?? ('viewer' as const),
      }
      if (frame && frame.workspaceId === workspaceId) {
        if (!frame.shareScopes.has(recId)) {
          frame.shareScopes.set(recId, policy.accessMode === 'members' ? 'workspace' : 'personal')
        }
        if (frame.accountId && !frame.decisions.has(`resource:read\0${recId}`)) {
          const isOwner = ownerId === frame.accountId
          if (isOwner || frame.isWorkspaceAdmin) {
            const topRole = isOwner ? ('owner' as const) : ('manager' as const)
            frame.decisions.set(`resource:read\0${recId}`, { allowed: true, effectiveRole: topRole })
            frame.decisions.set(`resource:update\0${recId}`, { allowed: true, effectiveRole: topRole })
            frame.decisions.set(`resource:manage-permissions\0${recId}`, { allowed: true, effectiveRole: topRole })
            frame.decisions.set(`resource:delete\0${recId}`, { allowed: true, effectiveRole: topRole })
          } else if (policy.accessMode === 'members' && frame.isInternalMember) {
            const defRole = policy.memberDefaultRole === 'editor' ? ('editor' as const) : ('viewer' as const)
            frame.decisions.set(`resource:read\0${recId}`, { allowed: true, effectiveRole: defRole })
            frame.decisions.set(
              `resource:update\0${recId}`,
              defRole === 'editor' ? { allowed: true, effectiveRole: 'editor' } : { allowed: false },
            )
            frame.decisions.set(`resource:manage-permissions\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:delete\0${recId}`, { allowed: false })
          } else {
            frame.decisions.set(`resource:read\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:update\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:manage-permissions\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:delete\0${recId}`, { allowed: false })
          }
        }
        if (account.store.attachAsAsync) {
          frame.pendingEffects.push(account.store.attachAsAsync(workspaceId, VIEWS_COLLECTION_PATH, recId, ownerId, policy))
        }
        return
      }
      void account.store.attachAsAsync?.(workspaceId, VIEWS_COLLECTION_PATH, recId, ownerId, policy).catch(() => undefined)
    },
    onRemoved: (workspaceId, collection, viewId) => {
      const recId = viewRecordId(collection, viewId)
      if (!recId) return
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId) {
        if (workspaceId && account?.store?.detachRecordAsync) {
          frame.pendingEffects.push(account.store.detachRecordAsync(workspaceId, VIEWS_COLLECTION_PATH, recId))
        }
        frame.pendingEffects.push(db.shares.revokeRecordAsync(VIEWS_COLLECTION_PATH, recId, workspaceId || undefined))
        return
      }
      if (workspaceId && account?.store?.detachRecordAsync) {
        void account.store.detachRecordAsync(workspaceId, VIEWS_COLLECTION_PATH, recId).catch(() => undefined)
      }
      void db.shares.revokeRecordAsync(VIEWS_COLLECTION_PATH, recId).catch(() => undefined)
    },
  })

  account?.authorization?.setMemberViewLockChecker((workspaceId, viewId) =>
    savedViews.isLockedMemberView(workspaceId, viewId),
  )
  account?.authorization?.setMemberViewLockCheckerAsync(async (workspaceId, viewId) => {
    await savedViews.ensureWorkspaceHydratedAsync(workspaceId)
    return savedViews.isLockedMemberView(workspaceId, viewId)
  })
  account?.authorization?.setMemberViewMatcherAsync(async (workspaceId, viewId, accountId) => {
    if (!account.store) return false
    await savedViews.ensureWorkspaceHydratedAsync(workspaceId)
    const view = savedViews.getMemberView(workspaceId, viewId)
    if (!view || !view.locked) return false
    const member = (await account.store.memberByIdAsync?.(workspaceId, accountId)) ?? null
    if (!member) return false
    const memberSpec = db.collection(WORKSPACE_MEMBERS_COLLECTION_PATH)
    const baseRow: DbRecord = {
      id: member.id,
      title: member.name || member.email,
      name: member.name,
      email: member.email,
      role: member.role,
      membershipKind: member.member_kind,
      joinedAt: member.created_at,
    }
    const allTags = await db.tags.listAsync()
    const taggedRow = memberSpec
      ? await db.tags.withPrefetchedOverlaysAsync(
          [{ collection: WORKSPACE_MEMBERS_COLLECTION_PATH, recordId: member.id }],
          { tags: true },
          () => db.applyTagOverlay(memberSpec, baseRow, allTags),
        )
      : baseRow
    const filter: Record<string, unknown> = { ...(view.filters ?? {}) }
    if (view.filterTree) filter.$tree = view.filterTree
    return matchListFilterRecord(taggedRow, filter, memberSpec?.schema as never, allTags)
  })
}
