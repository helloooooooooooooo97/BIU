import type { AuthorizationPort } from '@biu/host-runtime/ports'
import type { CollectionSpec } from '@biu/type-file-system'
import { EDITOR_BLOCKS_COLLECTION_PATH, PAGES_COLLECTION_PATH } from '../../paths.ts'
import {
  type DatabaseAccessPolicy,
  isRecordInWorkspace,
  resolveScopeTarget,
} from '../access-policy.ts'
import { splitPath } from '../db-query-helpers.ts'
import type { TagStore } from '../tags-store.ts'

export type PreviewStatusHost = {
  collection: (pathOrId: string) => CollectionSpec | undefined
  tags: Pick<TagStore, 'isDeleted'> & Partial<Pick<TagStore, 'isDeletedAsync' | 'hasSqlDriver'>>
  access: Pick<DatabaseAccessPolicy, 'workspaceMembership'> &
    Partial<Pick<DatabaseAccessPolicy, 'isRecordInWorkspaceAsync'>>
  authorization: () => AuthorizationPort | undefined
}

export async function computePreviewStatus(
  host: PreviewStatusHost,
  path: string,
): Promise<{
  status: 'accessible' | 'forbidden' | 'deleted'
  canRequest?: boolean
  sourcePageStatus?: 'accessible' | 'forbidden' | 'deleted'
}> {
  const parts = splitPath(path)
  if (parts.length !== 2) return { status: 'deleted' }
  const collection = `/${parts[0]}`
  const recordId = parts[1]!
  if (collection !== PAGES_COLLECTION_PATH && collection !== EDITOR_BLOCKS_COLLECTION_PATH) {
    return { status: 'deleted' }
  }
  const authorization = host.authorization()
  const actor = authorization ? await authorization.currentActorAsync() : null
  if (authorization && !actor) {
    throw new Error('permission denied: UNAUTHENTICATED')
  }
  const membership =
    typeof host.access.isRecordInWorkspaceAsync === 'function' ? null : host.access.workspaceMembership()

  const checkRecord = async (
    col: string,
    id: string,
  ): Promise<'accessible' | 'forbidden' | 'deleted'> => {
    const spec = host.collection(col)
    if (!spec) return 'deleted'
    const rec = await spec.get(id)
    const deleted =
      typeof host.tags.isDeletedAsync === 'function'
        ? await host.tags.isDeletedAsync(col, id)
        : host.tags.isDeleted(col, id)
    if (!rec || deleted) return 'deleted'
    if (typeof host.access.isRecordInWorkspaceAsync === 'function') {
      if (!(await host.access.isRecordInWorkspaceAsync(col, id))) return 'deleted'
    } else if (membership && !isRecordInWorkspace(membership, col, id)) {
      return 'deleted'
    }
    if (authorization && actor) {
      const resource = {
        type: 'record' as const,
        workspaceId: actor.workspaceId,
        collection: col,
        recordId: id,
        record: rec as Record<string, unknown>,
      }
      const decision = await authorization.authorizeAsync(actor, 'resource:read', resource)
      if (!decision.allowed) return 'forbidden'
    }
    return 'accessible'
  }

  if (collection === PAGES_COLLECTION_PATH) {
    const status = await checkRecord(PAGES_COLLECTION_PATH, recordId)
    return { status, ...(status === 'forbidden' ? { canRequest: true } : {}) }
  }

  const parent = resolveScopeTarget(EDITOR_BLOCKS_COLLECTION_PATH, recordId)
  if (parent.collection === EDITOR_BLOCKS_COLLECTION_PATH || !parent.id) {
    return { status: 'deleted', sourcePageStatus: 'deleted' }
  }
  const parentStatus = await checkRecord(parent.collection, parent.id)
  if (parentStatus === 'deleted') {
    return { status: 'deleted', sourcePageStatus: 'deleted' }
  }
  if (parentStatus === 'forbidden') {
    return {
      status: 'forbidden',
      canRequest: parent.collection === PAGES_COLLECTION_PATH,
      sourcePageStatus: 'forbidden',
    }
  }

  const blockSpec = host.collection(EDITOR_BLOCKS_COLLECTION_PATH)
  const block = blockSpec ? await blockSpec.get(recordId) : null
  const hasPayload = Boolean(
    block &&
      (String(block.blockKind ?? block.kind ?? '').trim() ||
        String(block.plugin ?? '').trim() ||
        (block.data != null &&
          (typeof block.data === 'string'
            ? block.data.trim().length > 0
            : Object.keys(block.data as Record<string, unknown>).length > 0))),
  )
  return {
    status: hasPayload ? 'accessible' : 'deleted',
    sourcePageStatus: 'accessible',
  }
}
