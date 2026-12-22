import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { noticeToRecord, type NoticesStore } from './notices-store.ts'

export function noticesCollection(store: NoticesStore): CollectionSpec {
  const asRecordAsync = async (id: string): Promise<DbRecord | null> => {
    const row = await store.getAsync(id)
    if (!row) return null
    const rec = noticeToRecord(row)
    const hasStructuredContent =
      row.content !== undefined &&
      row.content !== null &&
      !(typeof row.content === 'string' && row.content.length === 0)
    if (!hasStructuredContent && row.body) {
      rec.content = row.body
    }
    return rec
  }
  return {
    id: 'notices',
    path: '/notices',
    label: '通知',
    view: {
      moduleId: 'notices',
      route: '/db-notices',
      title: '通知',
      inspector: false,
      sidebar: false,
      icon: 'bell',
      blurb: '给人看的收件箱。列表 db_list /notices。未读 read=false。发送通知请使用 notify 工具，不要对 /notices 调用 db_create。',
      order: 18,
    },
    records: { update: true, create: false, delete: true },
    schema: {
      builtins: ['content'],
      columns: ['title', 'kind', 'read', 'body', 'href', 'updatedAt', 'createdAt'],
      fields: {
        title: { type: 'string', label: '标题' },
        body: { type: 'string', label: '摘要' },
        kind: { type: 'select', label: '类型', enum: ['approval', 'task', 'session', 'channel', 'system'] },
        level: { type: 'select', label: '级别', enum: ['info', 'success', 'warning', 'error'] },
        read: { type: 'boolean', label: '已读', writable: true },
        href: { type: 'string', label: '跳转' },
        sourceKey: { type: 'string', label: '来源' },
      },
    },
    list: async () => (await store.listAsync()).map((row) => noticeToRecord(row)),
    listPage: async (query) => store.listPageAsync(query),
    get: async (id) => asRecordAsync(id),
    update: async (id, patch) => {
      const read =
        patch.read === undefined ? undefined : patch.read === true || patch.read === 'true' || patch.read === 1
      return noticeToRecord(await store.updateAsync(id, read === undefined ? {} : { read }))
    },
    remove: async (query) => {
      const ids = query.ids ?? []
      for (const id of ids) await store.removeAsync(id)
      return ids
    },
  }
}
