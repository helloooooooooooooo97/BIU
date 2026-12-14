import type { StoreCore } from './store-core.ts'

export class RecordPolicyGraphStore {
  constructor(private readonly core: StoreCore) {}

  private get db() {
    return this.core.db
  }

  private get sql() {
    return this.core.sql
  }

  private directExternalRecordIds(workspaceId: string, collection: string): Set<string> {
    if (!workspaceId || !collection) return new Set()
    const rows = this.db
      .prepare(
        `SELECT DISTINCT g.record_id
         FROM record_grants g
         JOIN workspace_members m
           ON m.workspace_id = g.workspace_id AND m.account_id = g.subject_id
         WHERE g.workspace_id = ? AND g.collection = ?
           AND g.subject_type = 'account'
           AND m.member_kind IN ('external', 'guest')`,
      )
      .all(workspaceId, collection) as Array<{ record_id: string }>
    return new Set(rows.map((r) => r.record_id))
  }

  /** 查询某集合内存在外部/访客协作者授权的 record_id 集合（正交外部标记）。 */
  collectionExternalSharedIds(workspaceId: string, collection: string): Set<string> {
    return this.directExternalRecordIds(workspaceId, collection)
  }

  /**
   * 预加载主集合的 `resource_policies`，并为跨集合父子继承提供按需懒查与环路保护的记忆化 DFS 求解器。
   */
  private createCollectionPolicyGraph(workspaceId: string, collection: string) {
    type PolicySummary = {
      record_id: string
      access_mode: string
      owner_account_id: string
      parent_collection: string
      parent_record_id: string
    }
    const policies = this.core.collectionPolicySummaries(workspaceId, collection) as PolicySummary[]
    const policyById = new Map(policies.map((row) => [row.record_id, row]))
    const crossPolicyCache = new Map<string, PolicySummary | null>()

    const getPolicy = (col: string, recId: string): PolicySummary | null => {
      if (col === collection) return policyById.get(recId) ?? null
      const key = `${col}\t${recId}`
      if (crossPolicyCache.has(key)) return crossPolicyCache.get(key) ?? null
      const scoped = this.core.peekScopedCollectionPolicies(workspaceId, col)
      if (scoped) {
        const found = scoped.find((row) => row.record_id === recId) ?? null
        crossPolicyCache.set(key, found)
        return found
      }
      const row = this.db
        .prepare(
          `SELECT record_id, access_mode, owner_account_id, parent_collection, parent_record_id
           FROM resource_policies
           WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        )
        .get(workspaceId, col, recId) as PolicySummary | undefined
      const found = row ?? null
      crossPolicyCache.set(key, found)
      return found
    }

    const createResolver = <T>(
      fallbackOnCycle: T,
      evaluate: (
        col: string,
        recId: string,
        policy: PolicySummary | null,
        resolveParent: (parentCol: string, parentId: string) => T,
      ) => T,
    ) => {
      const memo = new Map<string, T>()
      const walk = (col: string, recId: string, visiting = new Set<string>(), depth = 0): T => {
        const key = `${col}\t${recId}`
        if (memo.has(key)) return memo.get(key)!
        if (visiting.has(key) || depth > 64) return fallbackOnCycle
        visiting.add(key)
        const value = evaluate(col, recId, getPolicy(col, recId), (parentCol, parentId) =>
          walk(parentCol, parentId, visiting, depth + 1),
        )
        visiting.delete(key)
        memo.set(key, value)
        return value
      }
      return walk
    }

    return { policies, policyById, getPolicy, createResolver }
  }

  /** Notion 对齐三态内部域：'workspace'（空间全员） / 'shared'（仅受邀协作者，不论内外，含继承链） / 'personal'（仅创建者）。 */
  collectionOwnership(workspaceId: string, collection: string) {
    const { policies, policyById, createResolver } = this.createCollectionPolicyGraph(workspaceId, collection)

    const grants = this.db
      .prepare(
        `SELECT record_id, subject_type, subject_id
         FROM record_grants
         WHERE workspace_id = ? AND collection = ?`,
      )
      .all(workspaceId, collection) as Array<{ record_id: string; subject_type: string; subject_id: string }>
    const directSharedIds = new Set<string>()
    for (const grant of grants) {
      const ownerId = policyById.get(grant.record_id)?.owner_account_id ?? ''
      if (grant.subject_type === 'account' && ownerId && grant.subject_id === ownerId) continue
      directSharedIds.add(grant.record_id)
    }

    const crossSharedCache = new Map<string, boolean>()
    const hasDirectGrant = (col: string, recId: string, ownerId: string): boolean => {
      if (col === collection) return directSharedIds.has(recId)
      const key = `${col}\t${recId}`
      if (crossSharedCache.has(key)) return crossSharedCache.get(key)!
      const rows = this.db
        .prepare(
          `SELECT subject_type, subject_id FROM record_grants
           WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        )
        .all(workspaceId, col, recId) as Array<{ subject_type: string; subject_id: string }>
      const shared = rows.some((g) => !(g.subject_type === 'account' && ownerId && g.subject_id === ownerId))
      crossSharedCache.set(key, shared)
      return shared
    }

    const resolveScope = createResolver<'personal' | 'workspace' | 'shared'>(
      'personal',
      (col, recId, policy, resolveParent) => {
        if (!policy) {
          return hasDirectGrant(col, recId, '') ? 'shared' : 'personal'
        }
        if (policy.access_mode === 'members') return 'workspace'
        if (policy.access_mode === 'inherit' && policy.parent_record_id) {
          const parentScope = resolveParent(policy.parent_collection || col, policy.parent_record_id)
          if (parentScope === 'workspace') return 'workspace'
          if (parentScope === 'shared' || hasDirectGrant(col, recId, policy.owner_account_id)) return 'shared'
          return 'personal'
        }
        return hasDirectGrant(col, recId, policy.owner_account_id) ? 'shared' : 'personal'
      },
    )

    const map = new Map<string, 'personal' | 'workspace' | 'shared'>()
    for (const row of policies) {
      map.set(row.record_id, resolveScope(collection, row.record_id))
    }
    return map
  }

  /** 返回该集合下存在外部协作者/访客授权的记录 ID 集合（含继承链，正交外部标记，不覆盖内部三态）。 */
  collectionExternalCollaborators(workspaceId: string, collection: string): Set<string> {
    const directSet = this.directExternalRecordIds(workspaceId, collection)
    const { policies, createResolver } = this.createCollectionPolicyGraph(workspaceId, collection)
    const crossExtCache = new Map<string, boolean>()

    const hasDirectExternal = (col: string, recId: string): boolean => {
      if (col === collection) return directSet.has(recId)
      const key = `${col}\t${recId}`
      if (crossExtCache.has(key)) return crossExtCache.get(key)!
      const hit = Boolean(
        this.db
          .prepare(
            `SELECT 1 FROM record_grants g
             JOIN workspace_members m
               ON g.subject_type = 'account'
              AND m.workspace_id = g.workspace_id
              AND m.account_id = g.subject_id
              AND m.member_kind IN ('external', 'guest')
             WHERE g.workspace_id = ? AND g.collection = ? AND g.record_id = ?
             LIMIT 1`,
          )
          .get(workspaceId, col, recId),
      )
      crossExtCache.set(key, hit)
      return hit
    }

    const hasExternalOn = createResolver<boolean>(false, (col, recId, policy, resolveParent) => {
      if (hasDirectExternal(col, recId)) return true
      if (policy?.access_mode === 'inherit' && policy.parent_record_id) {
        return resolveParent(policy.parent_collection || col, policy.parent_record_id)
      }
      return false
    })

    const out = new Set<string>(directSet)
    for (const p of policies) {
      if (p.access_mode === 'inherit' && p.parent_record_id && hasExternalOn(collection, p.record_id)) {
        out.add(p.record_id)
      }
    }
    return out
  }

  /** 查询单条记录的继承配置与祖先链（从顶层祖先到直接父级），不要求当前账号必须先调用 recordAccess。 */
  recordInheritance(workspaceId: string, collection: string, recordId: string) {
    const target = this.core.resolveRecordTarget(collection, recordId)
    return this.core.authorization.inheritanceInfo({
      type: 'record',
      workspaceId,
      collection: target.collection,
      recordId: target.recordId,
    })
  }

  /**
   * 批量解析集合内所有处于 `access_mode = 'inherit'` 的记录，沿继承链向上找到最近的命中 `directKeys` 的祖先。
   * 用于公开链接等随统一继承开关向下传递的能力（不计入本条自身，仅返回继承来源）。
   * `directKeys` 的元素格式为 `${collection}\t${recordId}`。
   */
  collectionInheritedSources(
    workspaceId: string,
    collection: string,
    directKeys: ReadonlySet<string>,
  ): Map<string, { collection: string; recordId: string }> {
    const out = new Map<string, { collection: string; recordId: string }>()
    if (!directKeys.size) return out
    const { policies, createResolver } = this.createCollectionPolicyGraph(workspaceId, collection)

    const findHitOrAncestor = createResolver<{ collection: string; recordId: string } | null>(
      null,
      (col, recId, policy, resolveParent) => {
        if (directKeys.has(`${col}\t${recId}`)) return { collection: col, recordId: recId }
        if (policy?.access_mode === 'inherit' && policy.parent_record_id) {
          return resolveParent(policy.parent_collection || col, policy.parent_record_id)
        }
        return null
      },
    )

    for (const p of policies) {
      if (p.access_mode !== 'inherit' || !p.parent_record_id) continue
      const source = findHitOrAncestor(
        p.parent_collection || collection,
        p.parent_record_id,
        new Set([`${collection}\t${p.record_id}`]),
        1,
      )
      if (source) out.set(p.record_id, source)
    }
    return out
  }

  /**
   * 从指定根记录出发，按 BFS 枚举所有处于有效 `access_mode = 'inherit'` 链上的后代记录。
   * 任意节点关闭继承（private / members）即截断该分支，绝不返回其本身及其后代。
   */
  collectInheritingDescendants(
    workspaceId: string,
    collection: string,
    rootRecordId: string,
    maxCount = 2000,
  ): Array<{ collection: string; recordId: string; parentCollection: string; parentRecordId: string }> {
    const out: Array<{ collection: string; recordId: string; parentCollection: string; parentRecordId: string }> = []
    const visited = new Set<string>([`${collection}\t${rootRecordId}`])
    const queue: Array<{ collection: string; recordId: string }> = [{ collection, recordId: rootRecordId }]
    const stmt = this.db.prepare(
      `SELECT collection, record_id, parent_collection, parent_record_id
       FROM resource_policies
       WHERE workspace_id = ?
         AND access_mode = 'inherit'
         AND parent_record_id = ?
         AND (parent_collection = ? OR (parent_collection = '' AND collection = ?))`,
    )
    while (queue.length > 0 && out.length < maxCount) {
      const current = queue.shift()!
      const children = stmt.all(
        workspaceId,
        current.recordId,
        current.collection,
        current.collection,
      ) as Array<{ collection: string; record_id: string; parent_collection: string; parent_record_id: string }>
      for (const child of children) {
        const key = `${child.collection}\t${child.record_id}`
        if (visited.has(key)) continue
        visited.add(key)
        out.push({
          collection: child.collection,
          recordId: child.record_id,
          parentCollection: child.parent_collection || current.collection,
          parentRecordId: child.parent_record_id,
        })
        if (out.length >= maxCount) break
        queue.push({ collection: child.collection, recordId: child.record_id })
      }
    }
    return out
  }

  collectionRecordOwners(workspaceId: string, collection: string) {
    const map = new Map<string, string>()
    const policies = this.db
      .prepare(
        `SELECT record_id, owner_account_id FROM resource_policies
         WHERE workspace_id = ? AND collection = ?`,
      )
      .all(workspaceId, collection) as Array<{ record_id: string; owner_account_id: string }>
    for (const row of policies) {
      if (row.owner_account_id) map.set(row.record_id, row.owner_account_id)
    }
    return map
  }

  externallySharedRecords(actorId: string, workspaceId: string) {
    this.core.requireInternalMember(actorId, workspaceId)
    const rows = this.db
      .prepare(
        `SELECT DISTINCT g.collection, g.record_id
         FROM record_grants g
         JOIN workspace_members m
           ON m.workspace_id = g.workspace_id
          AND m.account_id = g.subject_id
          AND m.member_kind IN ('external', 'guest')
         WHERE g.workspace_id = ? AND g.subject_type = 'account'
         ORDER BY g.created_at DESC`,
      )
      .all(workspaceId) as Array<{ collection: string; record_id: string }>
    return rows
      .filter((row) =>
        this.core.authorization.authorize(
          { type: 'account', accountId: actorId, workspaceId },
          'resource:read',
          { type: 'record', workspaceId, collection: row.collection, recordId: row.record_id },
        ).allowed,
      )
      .map((row) => ({ collection: row.collection, record_id: row.record_id }))
  }

  async collectionRecordOwnersAsync(workspaceId: string, collection: string): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    const policies = await this.sql.query<{ record_id: string; owner_account_id: string }>(
      `SELECT record_id, owner_account_id FROM resource_policies
       WHERE workspace_id = ? AND collection = ?`,
      [workspaceId, collection],
    )
    for (const row of policies) {
      if (row.owner_account_id) map.set(row.record_id, row.owner_account_id)
    }
    return map
  }

  private async directExternalRecordIdsAsync(workspaceId: string, collection: string): Promise<Set<string>> {
    if (!workspaceId || !collection) return new Set()
    const rows = await this.sql.query<{ record_id: string }>(
      `SELECT DISTINCT g.record_id
       FROM record_grants g
       JOIN workspace_members m
         ON m.workspace_id = g.workspace_id AND m.account_id = g.subject_id
       WHERE g.workspace_id = ? AND g.collection = ?
         AND g.subject_type = 'account'
         AND m.member_kind IN ('external', 'guest')`,
      [workspaceId, collection],
    )
    return new Set(rows.map((r) => r.record_id))
  }

  collectionExternalSharedIdsAsync(workspaceId: string, collection: string): Promise<Set<string>> {
    return this.directExternalRecordIdsAsync(workspaceId, collection)
  }

  private async createCollectionPolicyGraphAsync(workspaceId: string, collection: string) {
    type PolicySummary = {
      record_id: string
      access_mode: string
      owner_account_id: string
      parent_collection: string
      parent_record_id: string
    }
    const policies = await this.core.collectionPolicySummariesAsync(workspaceId, collection)
    const policyById = new Map(policies.map((row) => [row.record_id, row]))
    const crossPolicyCache = new Map<string, PolicySummary | null>()

    const getPolicyAsync = async (col: string, recId: string): Promise<PolicySummary | null> => {
      if (col === collection) return policyById.get(recId) ?? null
      const key = `${col}\t${recId}`
      if (crossPolicyCache.has(key)) return crossPolicyCache.get(key) ?? null
      const row = await this.sql.queryOne<PolicySummary>(
        `SELECT record_id, access_mode, owner_account_id, parent_collection, parent_record_id
         FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        [workspaceId, col, recId],
      )
      const found = row ?? null
      crossPolicyCache.set(key, found)
      return found
    }

    const createResolverAsync = <T>(
      fallbackOnCycle: T,
      evaluate: (
        col: string,
        recId: string,
        policy: PolicySummary | null,
        resolveParent: (parentCol: string, parentId: string) => Promise<T>,
      ) => Promise<T>,
    ) => {
      const memo = new Map<string, T>()
      const walk = async (col: string, recId: string, visiting = new Set<string>(), depth = 0): Promise<T> => {
        const key = `${col}\t${recId}`
        if (memo.has(key)) return memo.get(key)!
        if (visiting.has(key) || depth > 64) return fallbackOnCycle
        visiting.add(key)
        const value = await evaluate(col, recId, await getPolicyAsync(col, recId), (parentCol, parentId) =>
          walk(parentCol, parentId, visiting, depth + 1),
        )
        visiting.delete(key)
        memo.set(key, value)
        return value
      }
      return walk
    }

    return { policies, policyById, getPolicyAsync, createResolverAsync }
  }

  async collectionOwnershipAsync(
    workspaceId: string,
    collection: string,
  ): Promise<Map<string, 'personal' | 'workspace' | 'shared'>> {
    const [{ policies, policyById, createResolverAsync }, grants] = await Promise.all([
      this.createCollectionPolicyGraphAsync(workspaceId, collection),
      this.sql.query<{ record_id: string; subject_type: string; subject_id: string }>(
        `SELECT record_id, subject_type, subject_id
         FROM record_grants
         WHERE workspace_id = ? AND collection = ?`,
        [workspaceId, collection],
      ),
    ])
    const directSharedIds = new Set<string>()
    for (const grant of grants) {
      const ownerId = policyById.get(grant.record_id)?.owner_account_id ?? ''
      if (grant.subject_type === 'account' && ownerId && grant.subject_id === ownerId) continue
      directSharedIds.add(grant.record_id)
    }

    const crossSharedCache = new Map<string, boolean>()
    const hasDirectGrantAsync = async (col: string, recId: string, ownerId: string): Promise<boolean> => {
      if (col === collection) return directSharedIds.has(recId)
      const key = `${col}\t${recId}`
      if (crossSharedCache.has(key)) return crossSharedCache.get(key)!
      const rows = await this.sql.query<{ subject_type: string; subject_id: string }>(
        `SELECT subject_type, subject_id FROM record_grants
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        [workspaceId, col, recId],
      )
      const shared = rows.some((g) => !(g.subject_type === 'account' && ownerId && g.subject_id === ownerId))
      crossSharedCache.set(key, shared)
      return shared
    }

    const resolveScope = createResolverAsync<'personal' | 'workspace' | 'shared'>(
      'personal',
      async (col, recId, policy, resolveParent) => {
        if (!policy) {
          return (await hasDirectGrantAsync(col, recId, '')) ? 'shared' : 'personal'
        }
        if (policy.access_mode === 'members') return 'workspace'
        if (policy.access_mode === 'inherit' && policy.parent_record_id) {
          const parentScope = await resolveParent(policy.parent_collection || col, policy.parent_record_id)
          if (parentScope === 'workspace') return 'workspace'
          if (parentScope === 'shared' || (await hasDirectGrantAsync(col, recId, policy.owner_account_id))) {
            return 'shared'
          }
          return 'personal'
        }
        return (await hasDirectGrantAsync(col, recId, policy.owner_account_id)) ? 'shared' : 'personal'
      },
    )

    const map = new Map<string, 'personal' | 'workspace' | 'shared'>()
    for (const row of policies) {
      map.set(row.record_id, await resolveScope(collection, row.record_id))
    }
    return map
  }

  async collectionExternalCollaboratorsAsync(workspaceId: string, collection: string): Promise<Set<string>> {
    const [directSet, { policies, createResolverAsync }] = await Promise.all([
      this.directExternalRecordIdsAsync(workspaceId, collection),
      this.createCollectionPolicyGraphAsync(workspaceId, collection),
    ])
    const crossExtCache = new Map<string, boolean>()

    const hasDirectExternalAsync = async (col: string, recId: string): Promise<boolean> => {
      if (col === collection) return directSet.has(recId)
      const key = `${col}\t${recId}`
      if (crossExtCache.has(key)) return crossExtCache.get(key)!
      const hit = Boolean(
        await this.sql.queryOne(
          `SELECT 1 AS ok FROM record_grants g
           JOIN workspace_members m
             ON g.subject_type = 'account'
            AND m.workspace_id = g.workspace_id
            AND m.account_id = g.subject_id
            AND m.member_kind IN ('external', 'guest')
           WHERE g.workspace_id = ? AND g.collection = ? AND g.record_id = ?
           LIMIT 1`,
          [workspaceId, col, recId],
        ),
      )
      crossExtCache.set(key, hit)
      return hit
    }

    const hasExternalOn = createResolverAsync<boolean>(false, async (col, recId, policy, resolveParent) => {
      if (await hasDirectExternalAsync(col, recId)) return true
      if (policy?.access_mode === 'inherit' && policy.parent_record_id) {
        return resolveParent(policy.parent_collection || col, policy.parent_record_id)
      }
      return false
    })

    const out = new Set<string>(directSet)
    for (const p of policies) {
      if (p.access_mode === 'inherit' && p.parent_record_id && (await hasExternalOn(collection, p.record_id))) {
        out.add(p.record_id)
      }
    }
    return out
  }

  recordInheritanceAsync(workspaceId: string, collection: string, recordId: string) {
    const target = this.core.resolveRecordTarget(collection, recordId)
    return this.core.authorization.inheritanceInfoAsync({
      type: 'record',
      workspaceId,
      collection: target.collection,
      recordId: target.recordId,
    })
  }

  async collectionInheritedSourcesAsync(
    workspaceId: string,
    collection: string,
    directKeys: ReadonlySet<string>,
  ): Promise<Map<string, { collection: string; recordId: string }>> {
    const out = new Map<string, { collection: string; recordId: string }>()
    if (!directKeys.size) return out
    const { policies, createResolverAsync } = await this.createCollectionPolicyGraphAsync(workspaceId, collection)

    const findHitOrAncestor = createResolverAsync<{ collection: string; recordId: string } | null>(
      null,
      async (col, recId, policy, resolveParent) => {
        if (directKeys.has(`${col}\t${recId}`)) return { collection: col, recordId: recId }
        if (policy?.access_mode === 'inherit' && policy.parent_record_id) {
          return resolveParent(policy.parent_collection || col, policy.parent_record_id)
        }
        return null
      },
    )

    for (const p of policies) {
      if (p.access_mode !== 'inherit' || !p.parent_record_id) continue
      const source = await findHitOrAncestor(
        p.parent_collection || collection,
        p.parent_record_id,
        new Set([`${collection}\t${p.record_id}`]),
        1,
      )
      if (source) out.set(p.record_id, source)
    }
    return out
  }

  async externallySharedRecordsAsync(
    actorId: string,
    workspaceId: string,
  ): Promise<Array<{ collection: string; record_id: string }>> {
    await this.core.requireInternalMemberAsync(actorId, workspaceId)
    const rows = await this.sql.query<{ collection: string; record_id: string }>(
      `SELECT DISTINCT g.collection, g.record_id, g.created_at
       FROM record_grants g
       JOIN workspace_members m
         ON m.workspace_id = g.workspace_id
        AND m.account_id = g.subject_id
        AND m.member_kind IN ('external', 'guest')
       WHERE g.workspace_id = ? AND g.subject_type = 'account'
       ORDER BY g.created_at DESC`,
      [workspaceId],
    )
    const out: Array<{ collection: string; record_id: string }> = []
    for (const row of rows) {
      const decision = await this.core.authorization.authorizeAsync(
        { type: 'account', accountId: actorId, workspaceId },
        'resource:read',
        { type: 'record', workspaceId, collection: row.collection, recordId: row.record_id },
      )
      if (decision.allowed) out.push({ collection: row.collection, record_id: row.record_id })
    }
    return out
  }

  async collectInheritingDescendantsAsync(
    workspaceId: string,
    collection: string,
    rootRecordId: string,
    maxCount = 2000,
  ): Promise<Array<{ collection: string; recordId: string; parentCollection: string; parentRecordId: string }>> {
    const out: Array<{ collection: string; recordId: string; parentCollection: string; parentRecordId: string }> = []
    const visited = new Set<string>([`${collection}\t${rootRecordId}`])
    const queue: Array<{ collection: string; recordId: string }> = [{ collection, recordId: rootRecordId }]
    while (queue.length > 0 && out.length < maxCount) {
      const current = queue.shift()!
      const children = await this.sql.query<{
        collection: string
        record_id: string
        parent_collection: string
        parent_record_id: string
      }>(
        `SELECT collection, record_id, parent_collection, parent_record_id
         FROM resource_policies
         WHERE workspace_id = ?
           AND access_mode = 'inherit'
           AND parent_record_id = ?
           AND (parent_collection = ? OR (parent_collection = '' AND collection = ?))`,
        [workspaceId, current.recordId, current.collection, current.collection],
      )
      for (const child of children) {
        const key = `${child.collection}\t${child.record_id}`
        if (visited.has(key)) continue
        visited.add(key)
        out.push({
          collection: child.collection,
          recordId: child.record_id,
          parentCollection: child.parent_collection || current.collection,
          parentRecordId: child.parent_record_id,
        })
        if (out.length >= maxCount) break
        queue.push({ collection: child.collection, recordId: child.record_id })
      }
    }
    return out
  }
}
