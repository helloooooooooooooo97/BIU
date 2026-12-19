import type { CollectionInfo, CollectionListQuery, CollectionSpec, DbRecord, SchemaPackField } from '@biu/type-file-system'
import { parseAtomicFields, recordBuiltinValues } from '@biu/type-file-system'
import { TagStore, slugTagId } from './tags-store.ts'
import { TAGS_COLLECTION_PATH, normalizeCollectionPath } from '../paths.ts'

const TAG_FIELDS_EXAMPLE = '[{"key":"类别","type":"string"}]'
const TAG_FIELD_EXAMPLE_DATETIME = 1795142384000
const TAG_FIELDS_DESCRIPTION =
  '属性定义（整数组覆盖，非局部合并：更新时漏传的字段会被删除，请先 db_read /tags/<id> 拿完整数组后再改写）。db_update / db_create 可传数组或 JSON 字符串，两种形状等价。完整调用例：db_update { path: "/tags/<id>", fields: { fields: [{"key":"类别","type":"select","label":"类别","description":"说明","enum":["A","B"],"enumLabels":{"A":"甲","B":"乙"}}] } }。字段对象支持的键：key、label、type、description（不是 summary）、enum（不是 options）、enumLabels、writable、deleted、views（其它未知键会被拒绝）。同一标签下属性名不能重复。type 必须是 string|number|boolean|select|multi-select|datetime|url|image|attachment|document|action|tag|person|ref|multi-ref（没有 text，也没有 file：file 是记录正文，用 db_content。document 是可覆盖的命名文档）。其它表读该属性的列 key 为 tag::<本标签id>::<字段key>，例如 tag::tag-2::导演。'

export function tagFieldDefaultExample(
  field: { type?: string; enum?: string[]; example?: unknown },
  observedOptions?: string[],
): unknown {
  if (field.example !== undefined) return field.example
  const options = field.enum?.length ? field.enum : observedOptions
  switch (field.type) {
    case 'datetime':
      return TAG_FIELD_EXAMPLE_DATETIME
    case 'number':
      return 1
    case 'boolean':
      return true
    case 'select':
      return options?.[0] ?? '选项A'
    case 'multi-select':
      return options?.length ? [options[0]!] : ['选项A']
    case 'url':
      return 'https://example.com'
    default:
      return undefined
  }
}

export function stampRecordId(collection: string, recordId: string) {
  const table = normalizeCollectionPath(collection).replace(/^\//, '')
  return `${table}::${recordId}`
}

export function parseStampRecordId(id: string) {
  const raw = String(id ?? '')
  const at = raw.indexOf('::')
  if (at <= 0) return null
  const table = raw.slice(0, at).trim()
  const recordId = raw.slice(at + 2).trim()
  if (!table || !recordId) return null
  return { collection: `/${table}`, recordId }
}

export function tagsCollection(
  store: TagStore,
  tables: () => Array<Pick<CollectionInfo, 'path' | 'label' | 'id'>> = () => [],
): CollectionSpec {
  const asTag = (
    id: string,
    label: string,
    fields: unknown[],
    stampCount: number,
    notes = '',
    createdAt = 0,
    updatedAt = 0,
  ): DbRecord => ({
    id,
    title: label,
    fieldCount: fields.length,
    stampCount,
    fields: JSON.stringify(fields),
    notes,
    ...recordBuiltinValues({ createdAt, updatedAt }),
  })

  const tableLabel = (path: string) => {
    const hit = tables().find((item) => item.path === path)
    return hit?.label ?? hit?.id ?? path
  }

  const enrichTagFieldsAsync = async (tagId: string, fields: SchemaPackField[]) => {
    const observed = await store.observedFieldOptionsAsync(tagId)
    return fields.map((field) => {
      const opts = observed[field.key]
      const example = tagFieldDefaultExample(field, opts)
      return {
        ...field,
        ...(opts?.length ? { observedOptions: opts } : {}),
        ...(example !== undefined ? { example } : {}),
      }
    })
  }

  const fromEntryAsync = async (id: string, stampCount: number) => {
    const item = await store.entryAsync(id)
    if (!item) return asTag(id, id, [], stampCount)
    return asTag(
      item.pack.id,
      item.pack.label,
      await enrichTagFieldsAsync(item.pack.id, item.pack.fields),
      stampCount,
      item.notes,
      item.createdAt,
      item.updatedAt,
    )
  }

  const tagRowsAsync = async (ids?: readonly string[]) => {
    const items = await store.entriesAsync('', ids?.length ? { ids } : undefined)
    if (!items.length) return []
    const counts = await store.stampCountsAsync()
    const out: DbRecord[] = []
    for (const item of items) {
      out.push(
        asTag(
          item.pack.id,
          item.pack.label,
          await enrichTagFieldsAsync(item.pack.id, item.pack.fields),
          counts[item.pack.id] ?? 0,
          item.notes,
          item.createdAt,
          item.updatedAt,
        ),
      )
    }
    return out
  }

  const stampRowsAsync = async (tagId: string) => {
    const found = await store.collectAsync(tagId)
    const id = found.tag?.id ?? tagId
    if (!found.items.length) return []
    const deletedByCol = new Map<string, Set<string>>()
    const cols = [...new Set(found.items.map((item) => item.collection))]
    for (const col of cols) {
      deletedByCol.set(col, await store.deletedIdsAsync(col))
    }
    const liveItems = found.items.filter((item) => !deletedByCol.get(item.collection)?.has(item.id))
    if (!liveItems.length) return []
    const build = () =>
      liveItems.map((item) => ({
        id: stampRecordId(item.collection, item.id),
        title: item.title || item.id,
        table: tableLabel(item.collection),
        tablePath: item.collection,
        sourceId: item.id,
        tagId: id,
        ...recordBuiltinValues({ tag: store.recordTag(item.collection, item.id) }),
      }))
    return store.withPrefetchedOverlaysAsync(
      liveItems.map((item) => ({ collection: item.collection, recordId: item.id })),
      { tags: true },
      build,
    )
  }

  return {
    id: 'tags',
    path: TAGS_COLLECTION_PATH,
    label: '标签',
    view: {
      moduleId: 'tags-db',
      route: '/db-tags',
      title: '标签',
      inspector: true,
      blurb: '工作区全局标签定义，可贴到任意表的记录。列表 db_list /tags；某标签已贴过哪些记录用 filter.tagId。新建 db_create /tags records=[{title}]（id 由标题 slug）。改名或属性 db_update /tags/<id>，fields 传数组或 JSON 字符串均可，例 [{"key":"类别","type":"string"}]；同一标签下属性名不能重复；type 必须是白名单（string 不是 text）。三视图走记录 catalog，源码 db_file path=/tags/<id> name=<file>。其它表 db_list 读属性列用 tag::<标签id>::<字段key>。正文 notes 用 db_content。把标签贴到记录并填属性：db_update 那条记录的 tag。删除 db_delete 或 db_action action=delete（进回收站）。',
      order: 31,
      icon: 'tag',
    },
    records: { update: true, create: true, delete: true, allocateId: false },
    schema: {
      builtins: ['appearance', 'tag', 'order', 'audit', 'recordViews'],
      contentField: 'notes',
      contentBackend: 'editorContent',
      columns: ['title', 'fieldCount', 'stampCount'],
      fields: {
        title: { type: 'string', label: '标签', writable: true },
        fieldCount: { type: 'number', label: '字段', computed: true },
        stampCount: {
          type: 'number',
          label: '引用',
          computed: true,
          sortable: true,
          description: '计算属性。当前标签在各表中未进回收站的已贴记录数；查看明细用 db_list /tags filter={tagId:"<id>"}。',
        },
        fields: {
          type: 'string',
          label: '属性',
          writable: true,
          description: TAG_FIELDS_DESCRIPTION,
          example: TAG_FIELDS_EXAMPLE,
        },
        notes: { type: 'file', label: '正文', writable: true },
        table: { type: 'string', label: '来源表', computed: true },
        tablePath: { type: 'string', label: '表路径', computed: true },
        sourceId: { type: 'string', label: '记录', computed: true },
        tagId: { type: 'string', label: '标签', computed: true },
      },
    },
    list: async (query?: CollectionListQuery) => {
      const tagFilter = String(query?.filter?.tagId ?? '').trim()
      let listed = tagFilter ? await stampRowsAsync(tagFilter) : await tagRowsAsync(query?.ids)
      if (query?.ids?.length) {
        const want = new Set(query.ids)
        listed = listed.filter((row) => want.has(row.id))
      }
      const q = query?.q?.trim().toLowerCase() ?? ''
      if (q) {
        listed = listed.filter((row) => `${row.id} ${row.title} ${row.table ?? ''} ${row.notes ?? ''}`.toLowerCase().includes(q))
      }
      return listed
    },
    get: async (id) => {
      const stamp = parseStampRecordId(id)
      if (stamp) {
        for (const tag of await store.listAsync()) {
          const hit = (await stampRowsAsync(tag.id)).find((row) => row.id === id)
          if (hit) return hit
        }
        return null
      }
      const pack = await store.getAsync(id)
      if (!pack || (await store.isDeletedAsync(TAGS_COLLECTION_PATH, pack.id))) return null
      return fromEntryAsync(pack.id, (await store.stampCountsAsync())[pack.id] ?? 0)
    },
    create: async (rows) => {
      const out: DbRecord[] = []
      for (const fields of rows) {
        const rec = fields ?? {}
        const title = String(rec.title ?? '').trim() || '未命名标签'
        const used = new Set([
          ...(await store.listAsync()).map((tag) => tag.id),
          ...(await store.deletedIdsAsync(TAGS_COLLECTION_PATH)),
        ])
        const id = slugTagId(title, used)
        const pack = await store.upsertAsync(
          { id, label: title, fields: parseAtomicFields(rec.fields) },
          rec.notes != null ? String(rec.notes) : '',
        )
        out.push(await fromEntryAsync(pack.id, 0))
      }
      return out
    },
    update: async (id, patch) => {
      if (parseStampRecordId(id)) throw new Error(`cannot update collected row: ${id}`)
      const current = await store.getAsync(id)
      if (!current) throw new Error(`unknown 标签: ${id}`)
      const label = patch.title != null ? String(patch.title).trim() || current.label : current.label
      const fields = patch.fields != null ? parseAtomicFields(patch.fields, { existingFields: current.fields }) : current.fields
      const notes = patch.notes != null ? String(patch.notes) : await store.notesAsync(current.id)
      const pack = await store.upsertAsync({ id: current.id, label, fields }, notes)
      return fromEntryAsync(pack.id, (await store.stampCountsAsync())[pack.id] ?? 0)
    },
    remove: async (query) => {
      const ids = query.ids ?? []
      for (const id of ids) {
        if (parseStampRecordId(id)) throw new Error(`cannot delete collected row: ${id}`)
        if (!(await store.removeTagAsync(id))) throw new Error(`unknown 标签: ${id}`)
      }
      return ids
    },
    actions: [
      {
        id: 'delete',
        label: '删除',
        for: 'both',
        placement: ['row', 'detail'],
        tone: 'danger',
        when: { sourceId: '' },
        requiredAction: 'resource:delete',
        description: '软删除：把这条标签放进回收站，列表不再显示。恢复走 /trash。',
      },
    ],
  }
}
