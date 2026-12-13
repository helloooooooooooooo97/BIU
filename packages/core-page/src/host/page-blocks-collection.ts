import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { parsePageBlockRecordId } from '@biu/core-editor/host'
import { patchEditorBlock, patchEditorBlockAsync } from '@biu/host-storage/editor-content'
import type { PagesStore } from './store.ts'
import { PageBlocksIndex } from './page-blocks-index.ts'

function asDataObject(raw: unknown): Record<string, unknown> | undefined {
  if (raw == null) return undefined
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('data must be a JSON object')
    return parsed as Record<string, unknown>
  }
  throw new Error('data must be a JSON object')
}

async function recordOf(index: PageBlocksIndex, id: string) {
  const hit = await index.get(id)
  if (hit) return hit
  const parsed = parsePageBlockRecordId(id)
  if (!parsed) return null
  await index.reindexRecord(parsed.collection, parsed.pageId)
  return index.get(id)
}

async function hydratedRecord(index: PageBlocksIndex, row: DbRecord | null) {
  if (!row) return null
  const [next] = await index.hydrateRecords([row])
  return next ?? row
}

export function pageBlocksCollection(store: PagesStore, index: PageBlocksIndex): CollectionSpec {
  return {
    id: 'editor-blocks',
    path: '/editor-blocks',
    label: '组件',
    view: {
      moduleId: 'editor-blocks',
      route: '/editor-blocks',
      title: '组件',
      inspector: true,
      sidebar: false,
      blurb:
        '各集合正文里嵌的 html、画板、算法题等。记录 id 为 <collection>::<pageId>::<blockId>。每块都有 title：有就用自己的，没有则默认「页面名 + 类型名」。改标题用 db_update 的 title。组件回写 data（历史、sid 等）不会覆盖 title。索引记 last_run_at，每拍只扫最近改过的正文（热窗口优先，再少量补旧），不会一次重建全部。改属性用 db_update：data 为 JSON 对象（默认合并）。不能从本表新建或删除。',
      order: 26,
      icon: 'rectangle-group',
    },
    schema: {
      builtins: ['audit'],
      contentField: 'data',
      columns: ['title', 'blockKind', 'plugin', 'pageId'],
      fields: {
        title: { type: 'string', label: '标题', writable: true },
        collection: { type: 'string', label: '集合' },
        pageId: { type: 'ref', label: '记录', collection: '/pages' },
        blockId: { type: 'string', label: '块 id' },
        blockKind: { type: 'select', label: '类型' },
        plugin: { type: 'select', label: '插件', writable: true },
        data: {
          type: 'string',
          label: '属性',
          writable: true,
          description: '块 data 的 JSON。默认与现有字段合并；replace=true 时整份替换。',
        },
      },
    },
    records: { update: true },
    list: async (query) => {
      await index.syncIfStale()
      if (query?.ids?.length) {
        const rows: DbRecord[] = []
        for (const id of query.ids) {
          const row = await recordOf(index, id)
          if (row) rows.push(row)
        }
        return index.hydrateRecords(rows)
      }
      return index.hydrateRecords(await index.list())
    },
    listPage: async (query) => {
      await index.syncIfStale()
      return index.listPage(query)
    },
    get: async (id) => {
      await index.syncIfStale()
      return hydratedRecord(index, await recordOf(index, id))
    },
    update: async (id, patch) => {
      const parsed = parsePageBlockRecordId(id)
      if (!parsed) throw new Error(`unknown pageBlock: ${id}`)
      const driver = store.sqlDriverForWorkspace?.()
      if (driver) {
        if (parsed.collection === '/pages') {
          const exists = await store.has(parsed.pageId)
          if (!exists) throw new Error(`unknown page: ${parsed.pageId}`)
        }
        const data = asDataObject(patch.data)
        const extras: Record<string, unknown> = { ...(data ?? {}) }
        if (typeof patch.title === 'string') extras.title = patch.title
        else if (patch.replace !== true) delete extras.title
        if ('deck' in patch) extras.deck = patch.deck
        if ('width' in patch) extras.width = patch.width
        if ('height' in patch) extras.height = patch.height
        await patchEditorBlockAsync(driver, parsed.collection, parsed.pageId, parsed.blockId, {
          plugin: typeof patch.plugin === 'string' ? patch.plugin : undefined,
          data: Object.keys(extras).length ? extras : undefined,
          replace: patch.replace === true,
        })
      } else {
        const db = await store.sqlite()
        if (parsed.collection === '/pages') {
          const exists =
            typeof store.has === 'function'
              ? await store.has(parsed.pageId)
              : Boolean(db.prepare('SELECT 1 FROM pages WHERE id = ?').get(parsed.pageId))
          if (!exists) {
            throw new Error(`unknown page: ${parsed.pageId}`)
          }
        }
        const data = asDataObject(patch.data)
        const extras: Record<string, unknown> = { ...(data ?? {}) }
        if (typeof patch.title === 'string') extras.title = patch.title
        else if (patch.replace !== true) delete extras.title
        if ('deck' in patch) extras.deck = patch.deck
        if ('width' in patch) extras.width = patch.width
        if ('height' in patch) extras.height = patch.height
        patchEditorBlock(db, parsed.collection, parsed.pageId, parsed.blockId, {
          plugin: typeof patch.plugin === 'string' ? patch.plugin : undefined,
          data: Object.keys(extras).length ? extras : undefined,
          replace: patch.replace === true,
        })
      }
      if (parsed.collection === '/pages') {
        const next = await store.update(parsed.pageId, { updatedAt: Date.now() }, { persistContent: false })
        await index.reindexPage(next)
      } else {
        await index.reindexRecord(parsed.collection, parsed.pageId)
      }
      const row = await index.get(id)
      if (!row) throw new Error(`unknown pageBlock: ${id}`)
      const hydrated = await hydratedRecord(index, row)
      if (!hydrated) throw new Error(`unknown pageBlock: ${id}`)
      return hydrated
    },
  }
}
