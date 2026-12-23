import { currentAccountId } from '@biu/host-runtime/data-paths'
import type { PermissionAction } from '@biu/host-runtime/ports'
import type { DbRecord } from '@biu/type-file-system'
import {
  MCP_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../../paths.ts'
import { matchActionWhen } from '../../shared/fields.ts'
import { isBuiltinPluginRecord } from '../access-policy.ts'
import { splitPath, withoutContent } from '../db-query-helpers.ts'
import type { DatabaseMutationHost, DeleteRecordsResult, RemoveRecordsFn } from './types.ts'

export async function executeRecordAction(
  host: DatabaseMutationHost,
  path: string,
  actionId: string,
  args: Record<string, unknown> | undefined,
  removeRecords: RemoveRecordsFn,
): Promise<
  | { kind: 'record'; path: string; value: DbRecord; result?: unknown }
  | DeleteRecordsResult
> {
  const rewritten = host.rewriteOverviewRecordPath(path)
  if (rewritten) return executeRecordAction(host, rewritten, actionId, args, removeRecords)
  const parts = splitPath(path)
  if (parts.length !== 2) throw new Error(`cannot action: ${normalizeCollectionPath(path)}`)
  const spec = host.collection(`/${parts[0]}`)
  if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
  const action = spec.actions?.find((item) => item.id === actionId)
  if (!action) {
    const allowedIds = (spec.actions ?? []).map((item) => item.id).filter(Boolean)
    throw new Error(`unknown action: ${actionId}. Allowed: ${allowedIds.length ? allowedIds.join(', ') : '(none)'}`)
  }
  const loaded = await spec.get(parts[1]!)
  const record = loaded ?? (action.allowMissing ? { id: parts[1]! } : null)
  if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
  const personalLoad =
    spec.path === PLUGINS_COLLECTION_PATH &&
    (actionId === 'start' ||
      actionId === 'stop' ||
      actionId === 'install_version' ||
      actionId === 'uninstall_mine' ||
      actionId === 'versions')
  const pluginTakedown =
    spec.path === PLUGINS_COLLECTION_PATH && (actionId === 'takedown' || actionId === 'lift_takedown')
  const pluginAuthor =
    spec.path === PLUGINS_COLLECTION_PATH &&
    (actionId === 'sandbox' ||
      actionId === 'pack' ||
      actionId === 'repack' ||
      actionId === 'write_file' ||
      actionId === 'rollback_source' ||
      actionId === 'submit_public')
  const builtinPlugin = isBuiltinPluginRecord(spec, parts[1]!, record)
  await host.tags.deletedIdsAsync(spec.path)
  const assertLive = (id: string, act: PermissionAction, rec?: { id?: unknown }) =>
    host.assertLiveRecordAsync(spec, id, act, rec)
  if (pluginTakedown) {
    const store = host.collabStore()
    const isAdmin = store?.isSuperAdminAsync ? await store.isSuperAdminAsync(currentAccountId()) : false
    if (!host.deviceWorkspace() && !isAdmin) {
      throw new Error('只有超级管理员可以执行合规下架操作')
    }
  } else if (pluginAuthor) {
    await host.requirePath(spec.path, 'resource:read')
    if (!builtinPlugin && (await host.access.isRecordTakenByOtherWorkspaceAsync(spec.path, record.id))) {
      throw new Error(`unknown record: ${spec.path}/${record.id}`)
    }
    if (loaded && !builtinPlugin) {
      const owner = await host.access.recordOwnerAsync(spec.path, record.id)
      if (!owner) {
        if (host.stampPluginCreateScopeAsync) await host.stampPluginCreateScopeAsync(record.id, args)
        else host.stampPluginCreateScope(record.id, args)
      } else {
        await assertLive(record.id, 'resource:update', record)
      }
    } else if (loaded && builtinPlugin) {
      await assertLive(record.id, 'resource:update', record)
    }
  } else if (personalLoad) {
    await assertLive(record.id, 'resource:read', record)
  } else if (loaded || !action.allowMissing) {
    await assertLive(record.id, (action.requiredAction ?? 'resource:update') as PermissionAction, record)
  } else {
    await host.requirePath(spec.path, (action.requiredAction ?? 'resource:update') as PermissionAction)
  }
  if (!matchActionWhen(record, action.when)) throw new Error(`action not available: ${actionId}`)
  if ((actionId === 'delete' || actionId === 'trash') && spec.path !== TRASH_COLLECTION_PATH) {
    return removeRecords(spec.path, { ids: [parts[1]!] })
  }
  if (actionId === 'duplicate') {
    await host.requirePath(spec.path, 'resource:create')
  }
  if (!action.run) throw new Error(`action has no handler: ${actionId}`)
  let result: unknown
  try {
    result = await action.run(parts[1]!, record, args)
  } catch (error) {
    // MCP 启用动作会先落盘 enabled=true 再尝试连接；若连接失败抛错，仍需刷新列表缓存与广播，避免按钮停留在「启用」。
    if (spec.path === MCP_COLLECTION_PATH && (actionId === 'enable' || actionId === 'disable')) {
      host.bump(spec.path)
    }
    throw error
  }
  if (actionId === 'add-child' && result && typeof result === 'object' && 'id' in result) {
    const childId = String((result as { id?: unknown }).id ?? '').trim()
    if (childId && spec.path !== WORKSPACE_MEMBERS_COLLECTION_PATH) {
      await host.stampActor(spec.path, childId)
      const childPolicy = {
        accessMode: 'inherit' as const,
        parentCollection: spec.path,
        parentRecordId: parts[1]!,
      }
      if (host.attachWorkspaceRecordAsync) {
        await host.attachWorkspaceRecordAsync(spec.path, childId, childPolicy)
      } else {
        host.attachWorkspaceRecord(spec.path, childId, childPolicy)
      }
    }
  }
  if (actionId === 'duplicate' && result && typeof result === 'object' && 'id' in result) {
    const copyId = String((result as { id?: unknown }).id ?? '').trim()
    if (copyId && copyId !== parts[1]! && spec.path !== WORKSPACE_MEMBERS_COLLECTION_PATH) {
      await host.stampActor(spec.path, copyId)
      const copyPolicy = { accessMode: 'private' as const }
      if (host.attachWorkspaceRecordAsync) {
        await host.attachWorkspaceRecordAsync(spec.path, copyId, copyPolicy)
      } else {
        host.attachWorkspaceRecord(spec.path, copyId, copyPolicy)
      }
      if (host.deviceWorkspace()) host.markDeviceRecord(spec.path, copyId)
    }
  }
  const afterRun =
    spec.path === PLUGINS_COLLECTION_PATH ? ((await spec.get(parts[1]!)) ?? record) : null
  const isNowBuiltin = builtinPlugin || (afterRun != null && isBuiltinPluginRecord(spec, parts[1]!, afterRun))
  if (
    spec.path === PLUGINS_COLLECTION_PATH &&
    actionId === 'sandbox' &&
    !isNowBuiltin &&
    !(await host.access.recordOwnerAsync(spec.path, parts[1]!))
  ) {
    if (host.stampPluginCreateScopeAsync) await host.stampPluginCreateScopeAsync(parts[1]!, args)
    else host.stampPluginCreateScope(parts[1]!, args)
  }
  if (
    spec.path === PLUGINS_COLLECTION_PATH &&
    !isNowBuiltin &&
    (actionId === 'sandbox' || actionId === 'pack' || actionId === 'repack' || actionId === 'write_file')
  ) {
    await host.stampActor(spec.path, parts[1]!)
  }
  const next = afterRun ?? (await spec.get(parts[1]!)) ?? record
  await host.indexTagRecordAsync!(spec, next)
  host.bump(
    spec.path === TRASH_COLLECTION_PATH || spec.path === PLUGINS_COLLECTION_PATH ? undefined : spec.path,
  )
  return {
    kind: 'record' as const,
    path: `${spec.path}/${next.id}`,
    value: withoutContent(spec, next),
    ...(result !== undefined ? { result } : {}),
  }
}
