import type { CollectionAction, CollectionListQuery, CollectionSpec, DbRecord } from '@biu/type-file-system'
import { recordBuiltinValues } from '@biu/type-file-system'
import { TRASH_COLLECTION_PATH } from '../paths.ts'
import { isBuiltinPluginRow } from './access-policy.ts'
import type { AssetGcHooks } from './asset-gc-run.ts'
import { listWorkspaceGcCandidates, previewWorkspaceAssetGc, runWorkspaceAssetGc } from './asset-gc-run.ts'
import { parseStampRecordId, stampRecordId } from './tags-collection.ts'
import type { TagStore } from './tags-store.ts'

export type TrashItem = {
  id: string
  path: string
  collection: string
  collectionLabel: string
  title: string
  deletedAt: number
}

export type TrashStore = {
  listTrash(): Promise<{ items: TrashItem[] }>
  getTrashItem?(collection: string, recordId: string): Promise<TrashItem | null>
  restore(path: string, query: CollectionListQuery): Promise<unknown>
  remove(path: string, query: CollectionListQuery): Promise<unknown>
  tags?: Pick<TagStore, 'recordMetaAsync'>
  collection?(pathOrId: string): CollectionSpec | undefined
}

function asRow(item: TrashItem): DbRecord {
  const id = stampRecordId(item.collection, item.id)
  return {
    id,
    title: item.title,
    table: item.collectionLabel,
    tablePath: item.collection,
    sourceId: item.id,
    sourcePath: item.path,
    deletedAt: item.deletedAt,
    ...recordBuiltinValues({ createdAt: item.deletedAt, updatedAt: item.deletedAt }),
  }
}

async function rowsOf(store: TrashStore) {
  const listed = await store.listTrash()
  return listed.items.map(asRow)
}

function assetGcActions(hooks: () => AssetGcHooks): CollectionAction[] {
  return [
    {
      id: 'preview',
      label: '预览资产',
      description: '列出本轮会进观察期或删除的附件，不删。path=/trash/status。',
      for: 'agent',
      placement: [],
      allowMissing: true,
      requiredAction: 'resource:delete',
      run: () => previewWorkspaceAssetGc(hooks()),
    },
    {
      id: 'run',
      label: '清理资产',
      description: '按候选制跑一轮附件 GC。观察期内的文件不会立刻删。path=/trash/status。',
      for: 'agent',
      placement: [],
      allowMissing: true,
      requiredAction: 'resource:delete',
      confirm: '确定清理未引用附件？观察期满的文件会被删除。',
      run: () => runWorkspaceAssetGc(hooks()),
    },
    {
      id: 'candidates',
      label: '资产观察期',
      description: '列出 gc_candidates。path=/trash/status。',
      for: 'agent',
      placement: [],
      allowMissing: true,
      requiredAction: 'resource:delete',
      run: () => listWorkspaceGcCandidates(hooks()),
    },
  ]
}

export function trashCollection(store: TrashStore, hooks?: () => AssetGcHooks): CollectionSpec {
  return {
    id: 'trash',
    path: TRASH_COLLECTION_PATH,
    label: '回收站',
    view: {
      moduleId: 'trash',
      route: '/db-trash',
      title: '回收站',
      inspector: false,
      icon: 'trash',
      blurb:
        '已软删除的记录仍在原表，只是列表不显示。列表 db_list /trash。恢复 db_action /trash/<表名::记录id> action=restore。彻底删除 db_action /trash/<表名::记录id> action=delete。附件清理是后台事务：预览 db_action /trash/status action=preview，执行 action=run，观察期 action=candidates。不要对原表 purge，除非确定不要了。',
      order: 20,
    },
    records: { update: false, create: false, delete: false },
    schema: {
      builtins: ['appearance'],
      columns: ['title', 'table', 'deletedAt'],
      fields: {
        title: { type: 'string', label: '标题' },
        table: { type: 'string', label: '来源', computed: true },
        tablePath: { type: 'string', label: '表路径', computed: true },
        sourceId: { type: 'string', label: '记录', computed: true },
        sourcePath: { type: 'string', label: '原路径', computed: true },
        deletedAt: { type: 'datetime', label: '删除时间', computed: true, sortable: true },
      },
    },
    actions: [
      {
        id: 'restore',
        label: '恢复',
        description: '去掉删除标记，记录回到原来的表。',
        placement: ['row', 'detail'],
        run: async (id) => {
          const stamp = parseStampRecordId(id)
          if (!stamp) throw new Error(`unknown trash row: ${id}`)
          return store.restore(stamp.collection, { ids: [stamp.recordId] })
        },
      },
      {
        id: 'delete',
        label: '删除',
        description: '从原表彻底删掉，不可恢复。',
        tone: 'danger',
        placement: ['row', 'detail'],
        confirm: '确定彻底删除？不可恢复。',
        run: async (id) => {
          const stamp = parseStampRecordId(id)
          if (!stamp) throw new Error(`unknown trash row: ${id}`)
          return store.remove(stamp.collection, { ids: [stamp.recordId], purge: true })
        },
      },
      ...(hooks ? assetGcActions(hooks) : []),
    ],
    list: async (query?: CollectionListQuery) => {
      let listed = await rowsOf(store)
      if (query?.ids?.length) {
        const want = new Set(query.ids)
        listed = listed.filter((row) => want.has(row.id))
      }
      const q = query?.q?.trim().toLowerCase() ?? ''
      if (q) {
        listed = listed.filter((row) =>
          `${row.id} ${row.title} ${row.table ?? ''} ${row.tablePath ?? ''}`.toLowerCase().includes(q),
        )
      }
      return listed
    },
    get: async (id) => {
      const stamp = parseStampRecordId(id)
      if (!stamp) return null
      if (typeof store.getTrashItem === 'function') {
        const item = await store.getTrashItem(stamp.collection, stamp.recordId)
        return item ? asRow(item) : null
      }
      if (store.tags && typeof store.collection === 'function') {
        const meta = await store.tags.recordMetaAsync(stamp.collection, stamp.recordId)
        if (!meta?.deletedAt || meta.deletedAt <= 0) return null
        const spec = store.collection(stamp.collection)
        if (!spec) return null
        const record = await spec.get(stamp.recordId)
        if (!record) return null
        if (isBuiltinPluginRow(stamp.collection, record as { builtin?: unknown })) return null
        const title = String(record.title ?? record.name ?? record.id).trim() || record.id
        return asRow({
          id: record.id,
          path: `${spec.path}/${record.id}`,
          collection: spec.path,
          collectionLabel: spec.label ?? spec.id,
          title,
          deletedAt: meta.deletedAt,
        })
      }
      const listed = await rowsOf(store)
      return listed.find((row) => row.id === id) ?? null
    },
  }
}
