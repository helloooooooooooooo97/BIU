import type { CollectionInfo } from '@biu/type-file-system'
import type { SavedView, ViewRole, ViewShareScope } from '../../shared/saved-view.ts'
import { normalizeCollectionPath } from '../../paths.ts'

export type StoredView = Partial<SavedView> &
  Pick<SavedView, 'id' | 'name'> & {
    createdBy?: string
    createdAt?: number
    locked?: boolean
    revision?: number
  }

export type InitialViewPolicy = {
  accessMode: 'private' | 'members'
  memberDefaultRole?: 'viewer' | 'editor'
}

export type PolicyViewGuard = {
  workspaceOwner?(workspaceId: string): string | null
  isWorkspaceAdmin?(workspaceId: string, accountId: string): boolean
  isInternalMember?(workspaceId: string, accountId: string): boolean
  memberViewGrantCount?(workspaceId: string, viewId: string): number
  automationViewRefCount?(workspaceId: string, collection: string, viewId: string): number
  onMemberViewChanged?(workspaceId: string, viewId: string): void
  canSeeView?(workspaceId: string, collection: string, view: StoredView, accountId: string): boolean
  canModifyView?(workspaceId: string, collection: string, view: StoredView, accountId: string): boolean
  canManageView?(workspaceId: string, collection: string, view: StoredView, accountId: string): boolean
  canRemoveView?(workspaceId: string, collection: string, view: StoredView, accountId: string): boolean
  viewRoleFor?(workspaceId: string, collection: string, view: StoredView, accountId: string): ViewRole | null
  shareScopesFor?(workspaceId: string): Map<string, ViewShareScope>
  externalSharedIdsFor?(workspaceId: string): Set<string>
  onCreated?(
    workspaceId: string,
    collection: string,
    view: StoredView,
    ownerAccountId: string,
    policy?: InitialViewPolicy,
  ): void
  onRemoved?(workspaceId: string, collection: string, viewId: string): void
  withWarmedPolicy?<T>(
    workspaceId: string,
    accountId: string,
    viewIds: readonly string[],
    fn: () => Promise<T> | T,
  ): Promise<T>
}

export type ViewRow = {
  workspace_id?: string
  collection: string
  view_id?: string
  payload_json: string
  revision?: number
}

export const PATCH_META_KEYS = new Set([
  'id',
  'updatedAt',
  'createdAt',
  'createdBy',
  'revision',
  'baseRevision',
  'baseUpdatedAt',
  'shareScope',
  'viewRole',
  'hasExternal',
  'ephemeral',
  'accessMode',
  'memberDefaultRole',
])

export function bucketKey(workspaceId: string, collectionPath: string) {
  return `${workspaceId}\t${normalizeCollectionPath(collectionPath)}`
}

export function viewRecordId(collectionPath: string, viewId: string): string {
  const table = normalizeCollectionPath(collectionPath).replace(/^\/+/, '')
  const id = String(viewId ?? '').trim()
  if (!table || !id) return ''
  return `${table}::${id}`
}

export function parseViewRowId(id: string) {
  const cut = id.indexOf('::')
  const tablePath = cut >= 0 ? normalizeCollectionPath(id.slice(0, cut)) : ''
  return { tablePath, viewId: tablePath ? id.slice(cut + 2) : id }
}

export function tableLabelOf(table: CollectionInfo | undefined, tablePath: string) {
  return table?.view?.title ?? table?.label ?? tablePath
}

export function tablePathOf(fields: Record<string, unknown>) {
  const raw = fields.tablePath ?? (typeof fields.table === 'string' && String(fields.table).startsWith('/') ? fields.table : '')
  return normalizeCollectionPath(String(raw ?? ''))
}

export function uniqueViewName(base: string, views: StoredView[]) {
  const names = new Set(views.map((view) => view.name))
  if (base === '新视图') return base
  if (!names.has(base)) return base
  let n = 2
  while (names.has(`${base} ${n}`)) n += 1
  return `${base} ${n}`
}
