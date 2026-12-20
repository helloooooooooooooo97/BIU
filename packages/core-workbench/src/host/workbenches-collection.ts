import { recordBuiltinValues, type CollectionListQuery, type CollectionSpec, type DbRecord } from '@biu/type-file-system'
import { normalizeInspectorBind, type SessionInspectorBind } from '@biu/types/session'
import { WORKBENCH_KINDS, normalizeWorkbenchKind, type WorkbenchDefinition } from '@biu/types/workbench'
import { DEFAULT_WORKBENCH_ID, type WorkbenchesStore } from './workbenches-store.ts'

export const WORKBENCHES_COLLECTION_PATH = '/workbenches'

export interface WorkbenchesCollectionHooks {
  checkBindAccess?: (bind: SessionInspectorBind | undefined) => Promise<{ ok: true } | { ok: false; error: string }>
  onCreate?: (wb: WorkbenchDefinition) => void | Promise<void>
  onUpdate?: (wb: WorkbenchDefinition) => void | Promise<void>
  onRemove?: (id: string, fallbackWorkbenchId: string) => void | Promise<void>
}

export function workbenchToRecord(wb: WorkbenchDefinition): DbRecord {
  return {
    id: wb.id,
    title: wb.name,
    name: wb.name,
    kind: wb.kind,
    icon: wb.icon ?? '',
    description: wb.description ?? '',
    preferredWindowKinds: JSON.stringify(wb.preferredWindowKinds ?? []),
    bind: JSON.stringify(wb.bind ?? {}),
    workspaceId: wb.workspaceId,
    ...(wb.ownerAccountId ? { ownerAccountId: wb.ownerAccountId } : {}),
    ...recordBuiltinValues({ createdAt: wb.createdAt, updatedAt: wb.updatedAt }),
  }
}

function parseJsonOrValue<T>(raw: unknown): T | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    try {
      return JSON.parse(trimmed) as T
    } catch {
      return undefined
    }
  }
  return raw as T
}

export function workbenchesCollection(
  store: WorkbenchesStore,
  hooks?: WorkbenchesCollectionHooks,
): CollectionSpec {
  return {
    id: 'workbenches',
    path: WORKBENCHES_COLLECTION_PATH,
    label: '工作台',
    view: {
      moduleId: 'workbenches',
      route: '/db-workbenches',
      title: '工作台',
      inspector: true,
      sidebar: false,
      icon: 'layout',
      blurb:
        '工作台布局集合 /workbenches：存储多工作台定义、预设类型（general/coding/writing/research/ops/custom）与分屏树状态。推荐优先使用 workbench_get / workbench_open / workbench_manage 工具进行实时编排。',
      order: 36,
    },
    records: { create: true, update: true, delete: true, allocateId: true },
    schema: {
      columns: ['title', 'kind', 'icon', 'description', 'updatedAt'],
      fields: {
        title: { type: 'string', label: '名称', writable: true },
        name: { type: 'string', label: '名称', writable: true },
        kind: {
          type: 'select',
          label: '类型',
          enum: [...WORKBENCH_KINDS],
          writable: true,
        },
        icon: { type: 'string', label: '图标', writable: true },
        description: { type: 'string', label: '简介', writable: true },
        preferredWindowKinds: { type: 'string', label: '推荐窗口', writable: true },
        bind: { type: 'string', label: '布局配置', writable: true },
      },
    },
    list: async (query?: CollectionListQuery) => {
      let rows = (await store.listAsync()).map(workbenchToRecord)
      if (query?.ids?.length) {
        const want = new Set(query.ids)
        rows = rows.filter((row) => want.has(row.id))
      }
      if (query?.filter?.kind && typeof query.filter.kind === 'string') {
        rows = rows.filter((row) => row.kind === query.filter!.kind)
      }
      const q = query?.q?.trim().toLowerCase() ?? ''
      if (q) {
        rows = rows.filter((row) =>
          `${row.id} ${row.title} ${row.kind} ${row.description ?? ''}`.toLowerCase().includes(q),
        )
      }
      return rows
    },
    get: async (id) => {
      const wb = await store.getAsync(id)
      return wb ? workbenchToRecord(wb) : null
    },
    create: async (rows) => {
      const created: DbRecord[] = []
      for (const fields of rows) {
        const rec = fields ?? {}
        const name = String(rec.name ?? rec.title ?? '').trim() || '新工作台'
        const kind = normalizeWorkbenchKind(rec.kind, 'custom')
        const preferredWindowKinds = parseJsonOrValue<string[]>(rec.preferredWindowKinds)
        const rawBind = parseJsonOrValue<SessionInspectorBind>(rec.bind)
        const bind = rawBind ? normalizeInspectorBind(rawBind) : undefined
        if (bind && hooks?.checkBindAccess) {
          const access = await hooks.checkBindAccess(bind)
          if (!access.ok) throw new Error(access.error)
        }
        const wb = await store.createAsync({
          ...(typeof rec.id === 'string' && rec.id.trim() ? { id: rec.id.trim() } : {}),
          name,
          kind,
          ...(typeof rec.icon === 'string' ? { icon: rec.icon } : {}),
          ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
          ...(Array.isArray(preferredWindowKinds) ? { preferredWindowKinds } : {}),
          ...(bind ? { bind } : {}),
        })
        await hooks?.onCreate?.(wb)
        created.push(workbenchToRecord(wb))
      }
      return created
    },
    update: async (id, patch) => {
      const nameRaw = patch.name ?? patch.title
      const preferredWindowKinds = parseJsonOrValue<string[]>(patch.preferredWindowKinds)
      const rawBind = parseJsonOrValue<SessionInspectorBind>(patch.bind)
      const bind = rawBind ? normalizeInspectorBind(rawBind) : undefined
      if (bind && hooks?.checkBindAccess) {
        const access = await hooks.checkBindAccess(bind)
        if (!access.ok) throw new Error(access.error)
      }
      const updated = await store.updateAsync(id, {
        ...(nameRaw !== undefined ? { name: String(nameRaw) } : {}),
        ...(patch.kind !== undefined ? { kind: normalizeWorkbenchKind(patch.kind, 'custom') } : {}),
        ...(patch.icon !== undefined ? { icon: patch.icon === null ? null : String(patch.icon) } : {}),
        ...(patch.description !== undefined
          ? { description: patch.description === null ? null : String(patch.description) }
          : {}),
        ...(Array.isArray(preferredWindowKinds) ? { preferredWindowKinds } : {}),
        ...(bind ? { bind } : {}),
      })
      await hooks?.onUpdate?.(updated)
      return workbenchToRecord(updated)
    },
    remove: async (query) => {
      const ids = query.ids ?? []
      for (const id of ids) {
        await store.removeAsync(id)
        if (hooks?.onRemove) {
          const remaining = await store.listAsync()
          const fallbackId = remaining[0]?.id ?? DEFAULT_WORKBENCH_ID
          await hooks.onRemove(id, fallbackId)
        }
      }
      return ids
    },
  }
}
