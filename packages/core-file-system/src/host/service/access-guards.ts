import type { Context } from 'cordis'
import { BoundedMap } from '@biu/web-client/cache'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import type { AccountStorePort, AuthorizationPort, PermissionAction } from '@biu/host-runtime/ports'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import type { CollectionSpec } from '@biu/type-file-system'
import {
  COMMENTS_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../../paths.ts'
import type { DatabaseAccessPolicy } from '../access-policy.ts'
import { isHashedAssetName } from '../assets-store.ts'
import { splitPath } from '../db-query-helpers.ts'
import type { TagStore } from '../tags-store.ts'

export interface AccessGuardsHost {
  readonly ctx: Context
  readonly tags: TagStore
  readonly access: DatabaseAccessPolicy
  collection(pathOrId: string): CollectionSpec | undefined
  collabStore(): AccountStorePort | undefined
  authorization(): AuthorizationPort | undefined
  deviceWorkspace(): boolean
  markDeviceRecord(collection: string, id: string): void
}

export class DatabaseAccessGuards {
  private readonly recentAssetUploaders = new BoundedMap<string, { accountId: string; workspaceId: string }>(2048)

  constructor(private readonly host: AccessGuardsHost) {}

  async recordTagOwnershipAsync(id: string): Promise<void> {
    const accountId = currentAccountId().trim()
    if (!accountId) return
    const existing = await this.host.tags.recordMetaAsync(TAGS_COLLECTION_PATH, id)
    if (!existing?.createdBy?.accountId) {
      await this.host.tags.writeRecordMetaAsync(TAGS_COLLECTION_PATH, id, {
        createdBy: { kind: 'user', accountId, name: accountId },
      })
    }
    if (!(await this.host.access.recordOwnerAsync(TAGS_COLLECTION_PATH, id))) {
      await this.host.access.attachWorkspaceRecordAsync(TAGS_COLLECTION_PATH, id, { accessMode: 'private' })
    }
  }

  private pluginCreateScope(args?: Record<string, unknown>): 'personal' | 'workspace' | 'shared' {
    const raw = String(args?.scope ?? '').trim()
    const device = this.host.deviceWorkspace()
    if (raw === 'shared') return 'shared'
    if (raw === 'workspace' && !device) return 'workspace'
    return 'personal'
  }

  stampPluginCreateScope(recordId: string, args?: Record<string, unknown>): void {
    const scope = this.pluginCreateScope(args)
    this.host.access.rememberScope(PLUGINS_COLLECTION_PATH, recordId, scope)
    const raw = String(args?.scope ?? '').trim()
    if ((raw === 'local' || this.host.deviceWorkspace()) && scope !== 'shared') {
      this.host.markDeviceRecord(PLUGINS_COLLECTION_PATH, recordId)
    }
  }

  async stampPluginCreateScopeAsync(recordId: string, args?: Record<string, unknown>): Promise<void> {
    const scope = this.pluginCreateScope(args)
    await this.host.access.rememberScopeAsync(PLUGINS_COLLECTION_PATH, recordId, scope)
    const raw = String(args?.scope ?? '').trim()
    if ((raw === 'local' || this.host.deviceWorkspace()) && scope !== 'shared') {
      this.host.markDeviceRecord(PLUGINS_COLLECTION_PATH, recordId)
    }
  }

  async requirePath(path: string, action: PermissionAction): Promise<void> {
    const parts = splitPath(path)
    if (parts.length === 1) {
      const spec = this.host.collection(`/${parts[0]}`)
      if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
      const authorization = this.host.authorization()
      const actor = authorization ? await authorization.currentActorAsync() : null
      if (authorization && !actor) throw new Error('permission denied: UNAUTHENTICATED')
      if (authorization) {
        if (spec.path === COMMENTS_COLLECTION_PATH && action === 'resource:update') {
          return
        }
        await authorization.requireCurrentAsync(action, {
          type: 'collection',
          workspaceId: actor!.workspaceId,
          collection: spec.path,
        })
      }
      return
    }
    if (parts.length !== 2) throw new Error(`invalid resource path: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const record = await spec.get(parts[1]!)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    if (this.host.tags.hasSqlDriver()) {
      await this.host.tags.deletedIdsAsync(spec.path)
    }
    await this.host.access.assertLiveRecordAsync(spec, record.id, action, record)
  }

  rememberAssetUploader(name: string): void {
    const file = String(name ?? '').trim()
    if (!file) return
    const accountId = currentAccountId()
    const workspaceId = resolveScopedWorkspaceId(this.host.ctx) || (this.host.collabStore()?.peekActiveWorkspaceId?.() ?? '')
    if (accountId && workspaceId) {
      this.recentAssetUploaders.set(file, { accountId, workspaceId })
      return
    }
    const authorization = this.host.authorization()
    if (!authorization) return
    void authorization
      .currentActorAsync()
      .then((actor) => {
        const fallbackAccountId = actor?.accountId || accountId
        const fallbackWorkspaceId = actor?.workspaceId || workspaceId
        if (fallbackAccountId && fallbackWorkspaceId) {
          this.recentAssetUploaders.set(file, { accountId: fallbackAccountId, workspaceId: fallbackWorkspaceId })
        }
      })
      .catch(() => undefined)
  }

  async requireAssetAsync(name: string, action: 'resource:read' | 'resource:update'): Promise<void> {
    const authorization = this.host.authorization()
    if (!authorization) return
    const actor = await authorization.currentActorAsync()
    if (!actor) throw new Error('permission denied: UNAUTHENTICATED')
    const refs = await this.host.tags.recordsReferencingAssetAsync(name)
    let allowed = false
    for (const ref of refs) {
      if (ref.collection === COMMENTS_COLLECTION_PATH) {
        const spec = this.host.collection(COMMENTS_COLLECTION_PATH)
        if (spec) {
          try {
            const rec = await spec.get(ref.record_id)
            if (rec) {
              await this.host.access.assertLiveRecordAsync(spec, rec.id, action, rec)
              allowed = true
              break
            }
          } catch {
            /* fall through */
          }
        }
        continue
      }
      const resource = {
        type: 'record' as const,
        workspaceId: actor.workspaceId,
        collection: ref.collection,
        recordId: ref.record_id,
      }
      const dec = await authorization.authorizeAsync(actor, action, resource)
      if (dec.allowed) {
        allowed = true
        break
      }
    }
    if (allowed) return
    if (refs.length === 0) {
      const uploader = this.recentAssetUploaders.get(name)
      if (action === 'resource:read') {
        if (uploader && uploader.workspaceId === actor.workspaceId && uploader.accountId === actor.accountId) {
          return
        }
        throw new Error('permission denied: INSUFFICIENT_PERMISSION')
      }
      if (action === 'resource:update') {
        if (
          !isHashedAssetName(name) &&
          uploader &&
          uploader.workspaceId === actor.workspaceId &&
          uploader.accountId !== actor.accountId
        ) {
          throw new Error('permission denied: INSUFFICIENT_PERMISSION')
        }
        await authorization.requireCurrentAsync('resource:create', {
          type: 'collection',
          workspaceId: actor.workspaceId,
          collection: PAGES_COLLECTION_PATH,
        })
        return
      }
    }
    throw new Error('permission denied: INSUFFICIENT_PERMISSION')
  }

  /** 校验目标 path 的读写权，并防止用自己有权限的 path 跨页读取或覆写归属于其他记录的文件。 */
  async requireAssetForPath(
    name: string,
    path: string,
    action: 'resource:read' | 'resource:update',
  ): Promise<void> {
    await this.requirePath(path, action)
    const authorization = this.host.authorization()
    if (!authorization) return
    const actor = await authorization.currentActorAsync()
    if (!actor) throw new Error('permission denied: UNAUTHENTICATED')
    const refs = await this.host.tags.recordsReferencingAssetAsync(name)
    if (refs.length === 0) {
      const uploader = this.recentAssetUploaders.get(name)
      if (action === 'resource:update') {
        if (
          !isHashedAssetName(name) &&
          uploader &&
          uploader.workspaceId === actor.workspaceId &&
          uploader.accountId !== actor.accountId
        ) {
          throw new Error('permission denied: INSUFFICIENT_PERMISSION')
        }
        return
      }
      // 严禁凭任意自有页面的 resource:read 越权读取未关联（孤儿/已移除）附件；仅允许同空间上传者读取刚上传的未落库附件
      if (uploader && uploader.workspaceId === actor.workspaceId && uploader.accountId === actor.accountId) {
        return
      }
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    const parts = splitPath(path)
    if (parts.length === 2) {
      const collection = normalizeCollectionPath(`/${parts[0]}`)
      const recordId = parts[1]!
      if (refs.some((ref) => normalizeCollectionPath(ref.collection) === collection && ref.record_id === recordId)) {
        return
      }
    }
    await this.requireAssetAsync(name, action)
  }
}
