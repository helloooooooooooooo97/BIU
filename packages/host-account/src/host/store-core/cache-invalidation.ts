import {
  COLLECTION_POLICY_CACHE_MAX_ENTRIES,
  HOT_CACHE_MAX_ENTRIES,
  setBounded,
  type StoreCoreCacheHost,
} from './types.ts'

export async function isRecordTakenByOtherWorkspaceAsync(
  host: StoreCoreCacheHost,
  workspaceId: string,
  collection: string,
  recordId: string,
): Promise<boolean> {
  if (!workspaceId || !collection || !recordId) return false
  let loadedWorkspacesState = false
  if (host.policyWorkspacesState === null) {
    loadedWorkspacesState = true
    const rows = await host.sql.query<{ workspace_id: string }>(
      'SELECT DISTINCT workspace_id FROM resource_policies LIMIT 2',
    )
    if (rows.length === 0) {
      host.policyWorkspacesState = { kind: 'empty' }
    } else if (rows.length === 1) {
      host.policyWorkspacesState = { kind: 'single', workspaceId: rows[0]!.workspace_id }
    } else {
      host.policyWorkspacesState = { kind: 'multi' }
    }
  }
  if (
    host.policyWorkspacesState.kind === 'empty' ||
    (host.policyWorkspacesState.kind === 'single' && host.policyWorkspacesState.workspaceId === workspaceId)
  ) {
    if (loadedWorkspacesState) host.recordPolicyCacheMisses += 1
    else host.recordPolicyCacheHits += 1
    return false
  }

  const colKey = `${workspaceId}\0${collection}`
  const colHasOther = host.collectionHasOtherPolicyCache.get(colKey)
  if (colHasOther === false) {
    host.recordPolicyCacheHits += 1
    return false
  }

  const recKey = `${workspaceId}\0${collection}\0${recordId}`
  if (host.recordTakenCache.has(recKey)) {
    host.recordPolicyCacheHits += 1
    return host.recordTakenCache.get(recKey)!
  }

  host.recordPolicyCacheMisses += 1
  if (colHasOther === undefined) {
    const otherInCol = await host.sql.queryOne(
      'SELECT 1 AS ok FROM resource_policies WHERE collection = ? AND workspace_id != ? LIMIT 1',
      [collection, workspaceId],
    )
    if (!otherInCol) {
      setBounded(host.collectionHasOtherPolicyCache, colKey, false, COLLECTION_POLICY_CACHE_MAX_ENTRIES)
      return false
    }
    setBounded(host.collectionHasOtherPolicyCache, colKey, true, COLLECTION_POLICY_CACHE_MAX_ENTRIES)
  }

  const elsewhere = await host.sql.queryOne(
    `SELECT 1 AS ok FROM resource_policies
     WHERE collection = ? AND record_id = ? AND workspace_id != ? LIMIT 1`,
    [collection, recordId, workspaceId],
  )
  const taken = Boolean(elsewhere)
  setBounded(host.recordTakenCache, recKey, taken, HOT_CACHE_MAX_ENTRIES)
  return taken
}

export function setWorkspaceOwnerCache(host: StoreCoreCacheHost, workspaceId: string, ownerId: string) {
  const wsId = String(workspaceId ?? '').trim()
  if (!wsId) return
  setBounded(host.workspaceOwnerCache, wsId, String(ownerId ?? ''), HOT_CACHE_MAX_ENTRIES)
}

export function invalidateWorkspaceOwnerCache(host: StoreCoreCacheHost, workspaceId?: string) {
  if (workspaceId) {
    host.workspaceOwnerCache.delete(workspaceId)
  } else {
    host.workspaceOwnerCache.clear()
  }
}

export function hasKnownRecordPolicy(
  host: StoreCoreCacheHost,
  workspaceId: string,
  collection: string,
  recordId: string,
): boolean {
  if (!workspaceId || !collection || !recordId) return false
  const key = `${workspaceId}\0${collection}\0${recordId}`
  if (host.knownRecordPolicyCache.has(key)) {
    host.recordPolicyCacheHits += 1
    return true
  }
  const mine = host.membershipMineCache.get(workspaceId)
  if (mine?.has(`${collection}\t${recordId}`)) {
    setBounded(host.knownRecordPolicyCache, key, true, HOT_CACHE_MAX_ENTRIES)
    host.recordPolicyCacheHits += 1
    return true
  }
  return false
}

export function noteRecordPolicyAttached(
  host: StoreCoreCacheHost,
  workspaceId: string,
  collection: string,
  recordId: string,
) {
  if (!workspaceId || !collection || !recordId) return
  setBounded(host.knownRecordPolicyCache, `${workspaceId}\0${collection}\0${recordId}`, true, HOT_CACHE_MAX_ENTRIES)
  invalidateRecordPolicyCachesForCollection(host, workspaceId, collection, recordId)
}

/** 记录策略行已存在（未发生写入）：只记入已知缓存，不失效任何跨空间归属缓存。 */
export function noteRecordPolicyKnown(
  host: StoreCoreCacheHost,
  workspaceId: string,
  collection: string,
  recordId: string,
) {
  if (!workspaceId || !collection || !recordId) return
  setBounded(host.knownRecordPolicyCache, `${workspaceId}\0${collection}\0${recordId}`, true, HOT_CACHE_MAX_ENTRIES)
}

export function noteRecordPolicyDetached(
  host: StoreCoreCacheHost,
  workspaceId: string,
  collection: string,
  recordId: string,
) {
  if (!workspaceId || !collection || !recordId) return
  host.knownRecordPolicyCache.delete(`${workspaceId}\0${collection}\0${recordId}`)
  host.policyWorkspacesState = null
  dropOtherWorkspacePolicyCaches(host, workspaceId, collection, recordId)
}

export function invalidateRecordPolicyCaches(host: StoreCoreCacheHost) {
  host.policyWorkspacesState = null
  host.collectionHasOtherPolicyCache.clear()
  host.recordTakenCache.clear()
  host.knownRecordPolicyCache.clear()
}

export function invalidateRecordPolicyCachesForCollection(
  host: StoreCoreCacheHost,
  workspaceId: string,
  collection: string,
  recordId?: string,
) {
  if (host.policyWorkspacesState !== null) {
    if (host.policyWorkspacesState.kind === 'empty') {
      host.policyWorkspacesState = { kind: 'single', workspaceId }
    } else if (host.policyWorkspacesState.kind === 'single' && host.policyWorkspacesState.workspaceId !== workspaceId) {
      host.policyWorkspacesState = { kind: 'multi' }
    }
  }
  dropOtherWorkspacePolicyCaches(host, workspaceId, collection, recordId)
}

export function invalidateRemoteRecordPolicyCaches(
  host: StoreCoreCacheHost,
  workspaceId: string,
  collection: string,
  recordId?: string,
) {
  host.authorization.evictPolicyCache(workspaceId, collection, recordId)
  host.policyWorkspacesState = null
  dropOtherWorkspacePolicyCaches(host, workspaceId, collection, recordId)
  if (recordId) {
    host.knownRecordPolicyCache.delete(`${workspaceId}\0${collection}\0${recordId}`)
    host.recordTakenCache.delete(`${workspaceId}\0${collection}\0${recordId}`)
  } else {
    const wsColPrefix = `${workspaceId}\0${collection}\0`
    for (const key of host.knownRecordPolicyCache.keys()) {
      if (key.startsWith(wsColPrefix)) host.knownRecordPolicyCache.delete(key)
    }
    for (const key of host.recordTakenCache.keys()) {
      if (key.startsWith(wsColPrefix)) host.recordTakenCache.delete(key)
    }
  }
  host.collectionHasOtherPolicyCache.delete(`${workspaceId}\0${collection}`)
}

function dropOtherWorkspacePolicyCaches(
  host: StoreCoreCacheHost,
  workspaceId: string,
  collection: string,
  recordId?: string,
) {
  const wsPrefix = `${workspaceId}\0`
  const colSuffix = `\0${collection}`
  for (const key of host.collectionHasOtherPolicyCache.keys()) {
    if (!key.startsWith(wsPrefix) && key.endsWith(colSuffix)) {
      host.collectionHasOtherPolicyCache.delete(key)
    }
  }
  if (recordId) {
    const recSuffix = `\0${collection}\0${recordId}`
    for (const key of host.recordTakenCache.keys()) {
      if (!key.startsWith(wsPrefix) && key.endsWith(recSuffix)) {
        host.recordTakenCache.delete(key)
      }
    }
  } else {
    const colInfix = `\0${collection}\0`
    for (const key of host.recordTakenCache.keys()) {
      if (!key.startsWith(wsPrefix) && key.includes(colInfix)) {
        host.recordTakenCache.delete(key)
      }
    }
  }
}

export function invalidateMembershipCache(host: StoreCoreCacheHost, workspaceId?: string) {
  if (workspaceId) {
    host.membershipMineCache.delete(workspaceId)
  } else {
    host.membershipMineCache.clear()
  }
  host.membershipAnyCache = null
}

export function clearAllCaches(host: StoreCoreCacheHost) {
  host.invalidatePolicyReadScopes()
  host.authorization.clearLocalCaches()
  host.permissionPolicyCache.clear()
  host.memberRoleCache.clear()
  host.memberDisplayCache.clear()
  host.accountBasicCache.clear()
  host.stateValueCache.clear()
  host.accountActiveWorkspaceCache.clear()
  host.tokenAuthCache.clear()
  host.workspaceOwnerCache.clear()
  invalidateRecordPolicyCaches(host)
  invalidateMembershipCache(host)
}

export function invalidateMemberCache(host: StoreCoreCacheHost, workspaceId: string, accountId: string) {
  const key = `${workspaceId}\0${accountId}`
  host.memberRoleCache.delete(key)
  host.memberDisplayCache.delete(key)
  host.authorization.evictMembershipCache(workspaceId, accountId)
}

export function invalidateWorkspaceAuthCaches(host: StoreCoreCacheHost, workspaceId: string) {
  host.invalidatePolicyReadScopes(workspaceId)
  host.authorization.evictWorkspaceCaches(workspaceId)
  host.permissionPolicyCache.delete(workspaceId)
  host.workspaceOwnerCache.delete(workspaceId)
  host.policyWorkspacesState = null
  host.collectionHasOtherPolicyCache.clear()
  host.recordTakenCache.clear()
  invalidateMembershipCache(host, workspaceId)
  const prefix = `${workspaceId}\0`
  for (const key of host.knownRecordPolicyCache.keys()) {
    if (key.startsWith(prefix)) host.knownRecordPolicyCache.delete(key)
  }
  for (const key of host.memberRoleCache.keys()) {
    if (key.startsWith(prefix)) host.memberRoleCache.delete(key)
  }
  for (const key of host.memberDisplayCache.keys()) {
    if (key.startsWith(prefix)) host.memberDisplayCache.delete(key)
  }
  for (const [tok, entry] of host.tokenAuthCache) {
    if (entry.kind === 'guest') host.tokenAuthCache.delete(tok)
  }
}

export function invalidateWorkspaceCaches(host: StoreCoreCacheHost, workspaceId: string) {
  host.presenceByWorkspace.delete(workspaceId)
  for (const [accId, activeWs] of host.accountActiveWorkspaceCache) {
    if (activeWs === workspaceId) host.accountActiveWorkspaceCache.delete(accId)
  }
  invalidateWorkspaceAuthCaches(host, workspaceId)
}

export function invalidateAccountCaches(host: StoreCoreCacheHost, accountId: string) {
  host.accountBasicCache.delete(accountId)
  host.accountActiveWorkspaceCache.delete(accountId)
  const suffix = `\0${accountId}`
  for (const key of host.memberDisplayCache.keys()) {
    if (key.endsWith(suffix)) host.memberDisplayCache.delete(key)
  }
  invalidateTokensForAccount(host, accountId)
}

export function invalidateTokensForAccount(host: StoreCoreCacheHost, accountId: string, keepToken = '') {
  for (const [tok, entry] of host.tokenAuthCache) {
    if (entry.account.id === accountId && (!keepToken || tok !== keepToken)) {
      host.tokenAuthCache.delete(tok)
    }
  }
}

export function invalidateTokenForSession(host: StoreCoreCacheHost, sessionId: string) {
  for (const [tok, entry] of host.tokenAuthCache) {
    if (entry.sessionId === sessionId) host.tokenAuthCache.delete(tok)
  }
}

export function handleAuthorizationInvalidate(
  host: StoreCoreCacheHost,
  scope?: { workspaceId?: string; collection?: string; recordId?: string },
) {
  host.invalidatePolicyReadScopes(scope?.workspaceId, scope?.collection)
  if (!scope?.workspaceId) {
    host.permissionPolicyCache.clear()
    host.workspaceOwnerCache.clear()
    invalidateRecordPolicyCaches(host)
    invalidateMembershipCache(host)
  } else if (!scope.collection) {
    invalidateWorkspaceAuthCaches(host, scope.workspaceId)
  } else {
    if (scope.collection === '/agents' || scope.collection === '/workspace-permissions') {
      host.permissionPolicyCache.delete(scope.workspaceId)
    }
    invalidateRecordPolicyCachesForCollection(host, scope.workspaceId, scope.collection, scope.recordId)
    invalidateMembershipCache(host, scope.workspaceId)
  }
}
