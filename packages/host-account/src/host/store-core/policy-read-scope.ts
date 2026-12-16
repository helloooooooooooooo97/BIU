import { AsyncLocalStorage } from 'node:async_hooks'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import type { CollectionPolicySummary, PolicyReadScope } from './types.ts'

export class PolicyReadScopeManager {
  private readonly policyReadScopeStorage = new AsyncLocalStorage<PolicyReadScope>()
  private readonly activePolicyReadScopes = new Set<PolicyReadScope>()

  /**
   * 在异步上下文内开启集合策略读缓存：期间 `collectionOwnership` 等对同一 (workspace, collection)
   * 的 `resource_policies` 全集合扫描只执行一次，`attachAs` 对已存在记录也不再发起写语句。
   * 任何本进程内的策略 / 授权变更都会同步失效所有活动作用域中受影响的缓存条目。
   */
  runWithPolicyReadScope<T>(fn: () => T): T {
    if (this.activePolicyReadScope()) return fn()
    const scope: PolicyReadScope = { policies: new Map(), closed: false }
    const release = () => {
      scope.closed = true
      this.activePolicyReadScopes.delete(scope)
      scope.policies.clear()
    }
    this.activePolicyReadScopes.add(scope)
    let result: T
    try {
      result = this.policyReadScopeStorage.run(scope, fn)
    } catch (error) {
      release()
      throw error
    }
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
      ;(result as unknown as PromiseLike<unknown>).then(release, release)
    } else {
      release()
    }
    return result
  }

  /** 当前异步上下文中仍在生效的策略读作用域（已关闭的作用域视为不存在，绝不读写其缓存）。 */
  private activePolicyReadScope(): PolicyReadScope | undefined {
    const scope = this.policyReadScopeStorage.getStore()
    return scope && !scope.closed ? scope : undefined
  }

  hasPolicyReadScope(): boolean {
    return Boolean(this.activePolicyReadScope())
  }

  /** 异步读取集合策略行；处于 `runWithPolicyReadScope` 内时同一 (workspace, collection) 只查询一次。 */
  async collectionPolicySummariesAsync(
    sql: SqlDriverPort,
    workspaceId: string,
    collection: string,
  ): Promise<CollectionPolicySummary[]> {
    const scope = this.activePolicyReadScope()
    const key = `${workspaceId}\0${collection}`
    const hit = scope?.policies.get(key)
    if (hit) return hit
    const rows = await sql.query<CollectionPolicySummary>(
      `SELECT record_id, access_mode, owner_account_id, parent_collection, parent_record_id
       FROM resource_policies
       WHERE workspace_id = ? AND collection = ?`,
      [workspaceId, collection],
    )
    if (scope && !scope.closed) scope.policies.set(key, rows)
    return rows
  }

  /** 仅在已存在作用域缓存时返回该集合的策略行（否则 undefined，不触发查询）。 */
  peekScopedCollectionPolicies(workspaceId: string, collection: string): CollectionPolicySummary[] | undefined {
    return this.activePolicyReadScope()?.policies.get(`${workspaceId}\0${collection}`)
  }

  invalidatePolicyReadScopes(workspaceId?: string, collection?: string) {
    if (this.activePolicyReadScopes.size === 0) return
    const ws = String(workspaceId ?? '').trim()
    const col = String(collection ?? '').trim()
    for (const scope of this.activePolicyReadScopes) {
      if (!ws) {
        scope.policies.clear()
      } else if (col) {
        scope.policies.delete(`${ws}\0${col}`)
      } else {
        const prefix = `${ws}\0`
        for (const key of [...scope.policies.keys()]) {
          if (key.startsWith(prefix)) scope.policies.delete(key)
        }
      }
    }
  }
}
