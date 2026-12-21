import type { Context } from 'cordis'
import {
  DATABASE_CHANNEL,
  databaseChannelPayload,
  parseContentJump,
  type CollectionListQuery,
} from '@biu/type-file-system'
import { databaseRevealForTool } from '../paths.ts'
import { currentAccountId, currentAgentId } from '@biu/host-runtime/data-paths'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import { getHttpPort } from '@biu/host-runtime/ports'
import { AgentDbCompact } from './agent-payload.ts'
import { resolveContentCommand } from './content-edit.ts'
import { clientViewFromDbRow } from './saved-views.ts'
import { asColumnKeys, asCreateRecords, asDeleteQuery, asFilter } from './schema-coerce.ts'

export const DATABASE_TOOL_NAMES = new Set([
  'db_list',
  'db_read',
  'db_update',
  'db_create',
  'db_delete',
  'db_restore',
  'db_action',
  'db_stat',
  'db_content',
  'db_media',
  'db_file',
])

export type DatabaseToolsTarget = {
  list(
    path: string,
    filter?: Record<string, unknown>,
    page?: {
      q?: string
      sortField?: string
      sortDir?: 'asc' | 'desc'
      limit?: number
      offset?: number
      columns?: string[]
    },
  ): Promise<unknown>
  read(path: string): Promise<unknown>
  update(path: string, content: unknown): Promise<unknown>
  resolveViewFilter?(
    collectionPath: string,
    viewId: string,
  ): {
    viewId: string
    viewName: string
    filter: Record<string, unknown>
    q?: string
    sortField?: string
    sortDir?: 'asc' | 'desc'
  }
  resolveViewFilterAsync?(
    collectionPath: string,
    viewId: string,
  ): Promise<{
    viewId: string
    viewName: string
    filter: Record<string, unknown>
    q?: string
    sortField?: string
    sortDir?: 'asc' | 'desc'
  }>
  batchUpdate?(
    collectionPath: string,
    options: {
      ids?: string[]
      viewId?: string
      filter?: Record<string, unknown>
      q?: string
      fields?: Record<string, unknown>
      updates?: Array<{ id: string; fields: Record<string, unknown> }>
      dryRun?: boolean
      maxRecords?: number
    },
  ): Promise<unknown>
  create(
    path: string,
    content?: unknown,
    options?: { scope?: 'personal' | 'workspace' | 'shared' | 'local' },
  ): Promise<unknown>
  remove(path: string, query?: CollectionListQuery): Promise<unknown>
  restore(path: string, query?: CollectionListQuery): Promise<unknown>
  action(path: string, actionId: string, args?: Record<string, unknown>): Promise<unknown>
  stat(path: string): Promise<unknown>
  editContent(path: string, args?: Record<string, unknown>): Promise<unknown>
  editAsset(path: string, args?: Record<string, unknown>): Promise<unknown>
  editDoc(path: string, args?: Record<string, unknown>): Promise<unknown>
}

const agentDbCompact = new AgentDbCompact()

function rowFromToolResult(result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined
  const rec = result as { kind?: unknown; items?: unknown; value?: unknown }
  if (rec.kind === 'created') {
    const items = rec.items
    if (!Array.isArray(items) || !items[0] || typeof items[0] !== 'object') return undefined
    const value = (items[0] as { value?: unknown }).value
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    return value as Record<string, unknown>
  }
  if (rec.kind === 'record') {
    const value = rec.value
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    return value as Record<string, unknown>
  }
  return undefined
}

function savedViewFromToolResult(result: unknown) {
  return clientViewFromDbRow(rowFromToolResult(result))
}

function broadcastInspectorReveal(
  ctx: Context,
  path: string,
  result: unknown,
  dropRecord: boolean,
  phase: 'working' | 'done',
) {
  const reveal = databaseRevealForTool({ path, result, dropRecord })
  if (!reveal) return
  const http = getHttpPort(ctx)
  const contentJump = phase === 'done' ? parseContentJump(result) : null
  const savedView = savedViewFromToolResult(result)
  const workspaceId = resolveScopedWorkspaceId(ctx)
  const accountId = currentAccountId()
  http?.broadcast?.(
    DATABASE_CHANNEL,
    databaseChannelPayload(savedView ? 'views' : 'records', {
      reveal,
      phase,
      agentId: currentAgentId(),
      ...(accountId && !savedView ? { private: true } : {}),
      ...(savedView ? { savedView } : {}),
      ...(contentJump ? { contentJump } : {}),
    }),
    workspaceId || undefined,
    accountId || undefined,
  )
}

async function withInspectorReveal<T>(
  ctx: Context,
  path: string,
  op: () => T | Promise<T>,
  dropRecord = false,
) {
  const agentId = currentAgentId()?.trim()
  if (!agentId) {
    const result = await op()
    const savedView = savedViewFromToolResult(result)
    if (savedView) {
      const http = getHttpPort(ctx)
      const workspaceId = resolveScopedWorkspaceId(ctx)
      const accountId = currentAccountId()
      http?.broadcast?.(
        DATABASE_CHANNEL,
        databaseChannelPayload('views', { savedView }),
        workspaceId || undefined,
        accountId || undefined,
      )
    }
    return result
  }
  broadcastInspectorReveal(ctx, path, undefined, dropRecord, 'working')
  try {
    const result = await op()
    broadcastInspectorReveal(ctx, path, result, dropRecord, 'done')
    return result
  } catch (error) {
    broadcastInspectorReveal(ctx, path, undefined, dropRecord, 'done')
    throw error
  }
}

const TAG_FIELD_ALLOWED_KEYS = [
  'key',
  'label',
  'type',
  'writable',
  'deleted',
  'description',
  'enum',
  'enumLabels',
  'views',
] as const

const TAG_FIELD_ECHO_KEYS = new Set(['observedOptions', 'example'])

const TOP_LEVEL_SIDE_CHANNEL_KEYS = new Set([
  'id',
  'content',
  'banner',
  'scope',
  'tag',
  'views',
  'propViews',
  'layouts',
  'emoji',
  'sortOrder',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyTagValue(value: unknown): unknown {
  if (!isPlainRecord(value)) return null
  const tag = value.tag
  if (!isPlainRecord(tag)) return null
  const tags = tag.tags
  if (!Array.isArray(tags) || !tags.length) return null
  return tag
}

function parseFieldSpecArray(raw: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is Record<string, unknown> => isPlainRecord(item))
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('[')) return null
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (!Array.isArray(parsed)) return null
      return parsed.filter((item): item is Record<string, unknown> => isPlainRecord(item))
    } catch {
      return null
    }
  }
  return null
}

function isTagsPath(path: string): boolean {
  return path === '/tags' || path.startsWith('/tags/')
}

function collectTagFieldWarnings(requestedFields: unknown, persistedFields: unknown): string[] {
  const reqList = parseFieldSpecArray(requestedFields)
  const savedList = parseFieldSpecArray(persistedFields)
  if (!reqList?.length || !savedList) return []
  const warnings: string[] = []
  const allowedText = TAG_FIELD_ALLOWED_KEYS.join(', ')
  for (const req of reqList) {
    const reqKey = typeof req.key === 'string' ? req.key.trim() : ''
    const reqLabel = typeof req.label === 'string' ? req.label.trim() : ''
    const name = reqLabel || reqKey || '(unnamed)'
    const matched =
      (reqKey ? savedList.find((item) => String(item.key ?? '').trim() === reqKey) : undefined) ??
      (reqLabel ? savedList.find((item) => String(item.label ?? '').trim() === reqLabel) : undefined) ??
      (reqKey ? savedList.find((item) => String(item.label ?? '').trim() === reqKey) : undefined)
    if (!matched) {
      warnings.push(`标签字段「${name}」在写入后未出现在 fields 中`)
      continue
    }
    for (const [k, v] of Object.entries(req)) {
      if (v === undefined || v === null || v === '') continue
      if (k === 'key' || k === 'label' || k === 'writable' || TAG_FIELD_ECHO_KEYS.has(k)) continue
      if (k === 'deleted' && v === false) continue
      if (k === 'description' && typeof v === 'string' && !v.trim()) continue
      if (k === 'views' && Array.isArray(v) && v.length === 0) continue
      if (k === 'enumLabels' && (!isPlainRecord(v) || Object.keys(v).length === 0)) continue
      if (!(k in matched) || matched[k] === undefined) {
        warnings.push(`标签字段「${name}」的属性「${k}」未被保留（允许键：${allowedText}）`)
      }
    }
  }
  return warnings
}

function collectWriteWarnings(
  targetPath: string,
  requested: Record<string, unknown> | undefined,
  persisted: unknown,
): string[] {
  if (!requested || !isPlainRecord(persisted)) return []
  const warnings: string[] = []
  if (isTagsPath(targetPath) && 'fields' in requested) {
    warnings.push(...collectTagFieldWarnings(requested.fields, persisted.fields))
  }
  for (const [k, v] of Object.entries(requested)) {
    if (TOP_LEVEL_SIDE_CHANNEL_KEYS.has(k)) continue
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v) && v.length === 0) continue
    if (isPlainRecord(v) && Object.keys(v).length === 0) continue
    if (!(k in persisted) || persisted[k] === undefined) {
      warnings.push(`字段「${k}」在写入后未出现在返回记录中，请检查是否被忽略或为只读字段`)
    }
  }
  return warnings
}

function formatWriteResult(
  rawResult: unknown,
  targetPath: string,
  requestedPayloads?: Record<string, unknown>[],
) {
  const compact = agentDbCompact.write(rawResult)
  if (!isPlainRecord(compact) || !isPlainRecord(rawResult)) return compact
  const warnings: string[] = []
  if (Array.isArray(rawResult.warnings)) {
    for (const item of rawResult.warnings) {
      const text = String(item ?? '').trim()
      if (text) warnings.push(text)
    }
  }
  if (rawResult.kind === 'record' && requestedPayloads?.[0]) {
    warnings.push(...collectWriteWarnings(targetPath, requestedPayloads[0], rawResult.value))
  } else if (rawResult.kind === 'created' && Array.isArray(rawResult.items)) {
    const items = rawResult.items
    if (items.length > 1) {
      const taggedItems: Array<{ id: string; tag: unknown }> = []
      for (const item of items) {
        if (!isPlainRecord(item)) continue
        const val = item.value
        const id =
          isPlainRecord(val) && typeof val.id === 'string'
            ? val.id
            : typeof item.path === 'string'
              ? item.path.slice(item.path.lastIndexOf('/') + 1)
              : ''
        const tag = nonEmptyTagValue(val)
        if (id && tag) taggedItems.push({ id, tag })
      }
      if (taggedItems.length > 0 && !('tags' in compact)) {
        compact.tags = taggedItems
      }
    }
    if (requestedPayloads?.length) {
      if (items.length === requestedPayloads.length) {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (isPlainRecord(item)) {
            warnings.push(...collectWriteWarnings(targetPath, requestedPayloads[i], item.value))
          }
        }
      } else {
        for (const item of items) {
          if (!isPlainRecord(item) || !isPlainRecord(item.value)) continue
          const id = typeof item.value.id === 'string' ? item.value.id : ''
          if (!id) continue
          const req = requestedPayloads.find((r) => typeof r.id === 'string' && r.id.trim() === id)
          if (req) warnings.push(...collectWriteWarnings(targetPath, req, item.value))
        }
      }
    }
  }
  const uniqueWarnings = [...new Set(warnings)]
  if (uniqueWarnings.length > 0) {
    compact.warnings = uniqueWarnings
  }
  return compact
}

export function registerDatabaseTools(ctx: Context, db: DatabaseToolsTarget) {
  const registerDbTool = (def: Parameters<typeof ctx.tools.register>[0]) => {
    ctx.tools.register(def)
  }
  registerDbTool({
    name: 'db_list',
    description:
      '列出 File System 路径：/ 为已登记表（path、中文名、view.blurb 说明书），/<表> 返回列式 JSON { columns: string[], rows: unknown[][], total }（表级 blurb 每调用只含一次，传 include_blurb=false 可省略省 token；不含 content、默认不含 createdAt/updatedAt/createdBy/updatedBy）。默认每页 20，最多 200。可传 view_id（视图 id 或名称）直接按已保存视图的筛选/排序条件查询；按标签筛选记录用 filter: { tag: "<标签id>" } 或 { "tag::<标签id>::<字段key>": 值 }（filter.tagId 仅用于 /tags 表，且未传 columns 时默认只返回 title、tablePath、sourceId、tagId）。columns 参数只取需要的列；count_only=true 只返回 { path, total } 省 token。表结构用 db_stat，读单条记录（含 /tags/<id> 的 fields 定义）用 db_read。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '集合路径，如 /、/pages、/tags（/tags/<id>/fields 不是可列路径，请用 db_read /tags/<id>）',
        },
        view_id: {
          type: 'string',
          description: '可选，按已保存视图的 id 或名称复用其筛选与排序条件（规范参数名）',
        },
        viewId: { type: 'string', description: '旧别名，等价于 view_id（推荐用 view_id）' },
        filter: {
          type: 'object',
          description:
            '可选，按列等值过滤。在业务表（如 /pages）筛带某标签的记录用 { tag: "<标签id>" }，筛标签属性用 { "tag::<标签id>::<字段key>": 值 }；注意 filter.tagId 仅适用于 /tags 表。',
        },
        q: { type: 'string', description: '可选，全文搜索' },
        sort_field: { type: 'string', description: '排序字段名（规范参数名）' },
        sort_dir: { type: 'string', enum: ['asc', 'desc'], description: '排序方向（规范参数名）' },
        sortField: { type: 'string', description: '旧别名，等价于 sort_field（推荐用 sort_field）' },
        sortDir: { type: 'string', enum: ['asc', 'desc'], description: '旧别名，等价于 sort_dir（推荐用 sort_dir）' },
        limit: { type: 'number', description: '每页条数，默认 20，最大 200' },
        offset: { type: 'number' },
        columns: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选，只返回这些列。始终带 id。label 等于标题列（默认 title）。不传则除 content 外全返回（但 /tags 且传了 filter.tagId 时默认只返回 title、tablePath、sourceId、tagId，避免输出庞大 tag JSON）。标签属性列写成 tag::<标签id>::<字段key>，例如 tag::tag-2::导演。',
        },
        count_only: {
          type: 'boolean',
          description: 'true 时仅返回 { path, total }，不返回任何行数据，适合统计数量',
        },
        include_blurb: {
          type: 'boolean',
          description: '默认 true；传 false 时省略表级 blurb（重复列同一张表时省 token，完整说明书见 db_stat）',
        },
      },
      required: ['path'],
    },
    execution: 'parallel',
    annotations: { readOnly: true, idempotent: true },
    execute: async (args) => {
      const path = String(args.path)
      const countOnly = args.count_only === true
      const rawViewId = args.view_id ?? args.viewId
      const viewResolved =
        typeof rawViewId === 'string' && rawViewId.trim()
          ? db.resolveViewFilterAsync
            ? await db.resolveViewFilterAsync(path, rawViewId.trim())
            : db.resolveViewFilter
              ? db.resolveViewFilter(path, rawViewId.trim())
              : null
          : null
      const explicitFilter = asFilter(args.filter)
      const mergedFilter =
        viewResolved || explicitFilter
          ? { ...(viewResolved?.filter ?? {}), ...(explicitFilter ?? {}) }
          : undefined
      const rawSortField = args.sort_field ?? args.sortField ?? viewResolved?.sortField
      const rawSortDir = args.sort_dir ?? args.sortDir ?? viewResolved?.sortDir
      const q = args.q != null ? String(args.q) : (viewResolved?.q ?? '')
      const explicitColumns = asColumnKeys(args.columns)
      const isTagsRefQuery =
        path.trim().replace(/\/+$/, '') === '/tags' &&
        typeof mergedFilter?.tagId === 'string' &&
        mergedFilter.tagId.trim().length > 0
      const resolvedColumns = countOnly
        ? ['id']
        : explicitColumns?.length
          ? explicitColumns
          : isTagsRefQuery
            ? ['title', 'tablePath', 'sourceId', 'tagId']
            : undefined
      return withInspectorReveal(ctx, path, () =>
        db
          .list(path, mergedFilter && Object.keys(mergedFilter).length ? mergedFilter : undefined, {
            q,
            sortField: rawSortField != null ? String(rawSortField) : '',
            sortDir: rawSortDir === 'desc' ? 'desc' : 'asc',
            limit: countOnly ? 1 : args.limit != null ? Number(args.limit) : undefined,
            offset: countOnly ? 0 : args.offset != null ? Number(args.offset) : undefined,
            columns: resolvedColumns,
          })
          .then((body) => {
            if (countOnly) {
              const total =
                body && typeof body === 'object' && typeof (body as { total?: unknown }).total === 'number'
                  ? (body as { total: number }).total
                  : Array.isArray((body as { items?: unknown[] })?.items)
                    ? (body as { items: unknown[] }).items.length
                    : 0
              return { path, total }
            }
            return agentDbCompact.query(body, args.include_blurb === false ? { includeBlurb: false } : undefined)
          }),
      )
    },
  })
  registerDbTool({
    name: 'db_read',
    description:
      '读取单条或多条记录（path 或 paths）：返回记录 JSON（空字段省略）。默认不含正文；传 include_content=true 可在同一次调用里附带前 content_lines（默认 80）行正文预览，省去再调 db_content。带标签记录返回分组形状 tag: { tags: [...], values: { "<标签id>": { ... } } }；标签定义（/tags/<id>）直接包含结构化 fields 数组（无 /tags/<id>/fields 子路径）。查表列表请用 db_list。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '单条记录路径，如 /pages/<id>' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '批量读取多条记录路径（与 path 二选一），一次返回 { items } 减少轮次；单条失败不中断整批，失败项返回 { path, ok: false, error }',
        },
        include_content: {
          type: 'boolean',
          description: 'true 时同时返回正文预览（前 content_lines 行），避免再调一次 db_content',
        },
        content_lines: {
          type: 'integer',
          description: 'include_content=true 时返回的最大正文行数，默认 80',
        },
      },
    },
    execution: 'parallel',
    annotations: { readOnly: true, idempotent: true },
    execute: async (args, signal) => {
      const includeContent = args.include_content === true
      const contentLines = typeof args.content_lines === 'number' && args.content_lines > 0 ? args.content_lines : 80
      const readOne = async (targetPath: string) => {
        if (signal.aborted) throw new Error('cancelled')
        const row = agentDbCompact.query(await db.read(targetPath))
        if (!includeContent) return row
        try {
          const content = agentDbCompact.query(
            await db.editContent(targetPath, { command: 'view', view_range: [1, contentLines] }),
          )
          if (row && typeof row === 'object' && !Array.isArray(row)) {
            return { ...(row as Record<string, unknown>), content }
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          if (row && typeof row === 'object' && !Array.isArray(row) && !/no content field/i.test(msg)) {
            return { ...(row as Record<string, unknown>), contentError: msg }
          }
        }
        return row
      }
      if (Array.isArray(args.paths) && args.paths.length > 0) {
        const list = args.paths.map((item) => String(item).trim()).filter(Boolean)
        if (!list.length) throw new Error('paths must contain at least one path')
        const items = []
        for (const p of list) {
          if (signal.aborted) throw new Error('cancelled')
          try {
            items.push(await readOne(p))
          } catch (error) {
            if (signal.aborted) throw new Error('cancelled')
            const message = error instanceof Error ? error.message : String(error)
            items.push({ path: p, ok: false, error: message })
          }
        }
        return { items }
      }
      if (typeof args.path !== 'string' || !args.path.trim()) {
        throw new Error('path or paths is required for db_read')
      }
      const target = String(args.path)
      return withInspectorReveal(ctx, target, () => readOne(target))
    },
  })
  registerDbTool({
    name: 'db_update',
    description:
      '按表结构 schema 的可写字段更新已有记录，支持单条与批量两种模式：1）单条更新：path 为 /<表>/<id>，属性对象传在 fields 中，可选传 content 整篇覆写正文（也可只传 content 单独覆写正文）；2）批量更新（非原子操作：部分失败时返回 ok: false、updated 与 failed）：path 为表路径 /<表>（如 /pages），传 view_id（视图 id 或名称）、ids、filter、q 之一配合 fields 统一打补丁，或传 updates=[{id, fields}] 逐条异构更新；可先传 dry_run=true 预览命中条数。标签 tag 统一按标签 id 分组写 values：{tags:["tag-2"],values:{"tag-2":{导演:"查泽雷"}}}（支持直接传对象或 JSON 字符串，含 + / - 等符号键名均可）；传入 tag.tags 会替换该记录的标签集合，省略 tags 则合并更新当前已贴标签的属性，不撕掉其它标签。成功返回 {ok, path}（带标签时附带 tag，有丢弃/忽略字段时附带 warnings，有返回值时带 result）。新建用 db_create，局部改正文用 db_content。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '单条路径 /<表>/<id>，或批量模式表路径 /<表>' },
        fields: {
          type: 'object',
          description:
            '要更新的字段对象（单条模式传 content 时可省略）。标签写 tag：{tag:{tags:["tag-2"],values:{"tag-2":{导演:"查泽雷"}}}}（支持对象或 JSON 字符串）。传入 tag.tags 会替换该记录的标签集合；省略 tags 只合并当前已贴标签的属性，不撕掉其它标签。',
        },
        content: {
          type: 'string',
          description: '可选（单条模式）：整篇覆写该记录的 Markdown 正文（可与 fields 同传或单独传入），省去再调一次 db_content',
        },
        view_id: {
          type: 'string',
          description: '可选（批量模式）：按已保存视图的 id 或名称命中全部记录',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: '可选（批量模式）：显式要更新的记录 id 列表',
        },
        filter: {
          type: 'object',
          description:
            '可选（批量模式）：按列等值过滤命中记录（业务表筛标签用 { tag: "<标签id>" } 或 { "tag::<标签id>::<字段key>": 值 }；tagId 仅用于 /tags）',
        },
        q: {
          type: 'string',
          description: '可选（批量模式）：全文搜索条件',
        },
        updates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              fields: { type: 'object' },
            },
            required: ['id', 'fields'],
          },
          description: '可选（批量模式）：每条记录写不同值的异构更新数组',
        },
        dry_run: {
          type: 'boolean',
          description: '可选（批量模式）：true 时仅预览命中条数与样本 ID，不落库',
        },
        max_records: {
          type: 'number',
          description: '可选（批量模式）：单次最大更新条数，默认 200，上限 500',
        },
      },
      required: ['path'],
    },
    annotations: { readOnly: false, idempotent: true },
    execute: (args) => {
      const target = String(args.path)
      const segments = target.split('/').filter(Boolean)
      const isBatch =
        segments.length === 1 ||
        args.view_id != null ||
        Array.isArray(args.ids) ||
        Array.isArray(args.updates) ||
        args.dry_run === true
      if (isBatch) {
        if (!db.batchUpdate) throw new Error('batch update is not supported by this database target')
        return withInspectorReveal(ctx, target, () =>
          db.batchUpdate!(target, {
            ids: Array.isArray(args.ids) ? args.ids.map((item) => String(item)) : undefined,
            viewId: typeof args.view_id === 'string' ? args.view_id : undefined,
            filter: asFilter(args.filter),
            q: typeof args.q === 'string' ? args.q : undefined,
            fields:
              args.fields && typeof args.fields === 'object' && !Array.isArray(args.fields)
                ? (args.fields as Record<string, unknown>)
                : undefined,
            updates: Array.isArray(args.updates)
              ? (args.updates as Array<{ id: string; fields: Record<string, unknown> }>)
              : undefined,
            dryRun: args.dry_run === true,
            maxRecords: args.max_records != null ? Number(args.max_records) : undefined,
          }),
        ).then((body) => formatWriteResult(body, target))
      }
      const payload = (args.fields && typeof args.fields === 'object' && !Array.isArray(args.fields)
        ? args.fields
        : {}) as Record<string, unknown>
      const hasFields = Object.keys(payload).length > 0
      const hasContent = typeof args.content === 'string'
      if (!hasFields && !hasContent) {
        throw new Error('fields must include at least one field to update')
      }
      return withInspectorReveal(ctx, target, async () => {
        const updated = hasFields ? await db.update(target, payload) : { kind: 'record' as const, path: target }
        if (hasContent) {
          await db.editContent(target, { command: 'write', value: args.content as string })
        }
        return updated
      }).then((body) => formatWriteResult(body, target, hasFields ? [payload] : undefined))
    },
  })
  registerDbTool({
    name: 'db_create',
    description:
      '在已登记且允许新建的表中新增记录。路径为 /<表>，传 records 非空对象数组；记录内可直接附带正文（字段名 content）及标签 tag（统一分组形状 {tags:["tag-2"],values:{"tag-2":{...}}}，支持对象或 JSON 字符串，含 + / - 等符号键名均可一步写入）。在 /agents 创建时，单条记录内可附带可选字符串 prompt，创建后会自动异步触发（等效 db_action send wait=false）并在返回中带上 queued 状态。成功返回 {ok, path, ids}（单条带标签附带 tag，多条带标签附带 tags:[{id,tag}]，有丢弃/忽略字段时附带 warnings）。能否新建看 db_stat 的 caps。新建标签用 db_create path=/tags records=[{title}]。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        records: {
          type: 'array',
          items: { type: 'object' },
          description:
            '要创建的记录（非空对象数组），按 schema 可写字段给初值；正文用 content 字段，标签 tag 统一用分组形状 {tags:["tag-2"],values:{"tag-2":{...}}}（支持对象或 JSON 字符串）；/agents 可附带可选字符串 prompt 创建后异步触发',
        },
        scope: {
          type: 'string',
          enum: ['personal', 'workspace', 'shared', 'local'],
          description: '根记录归属：personal 私人（默认，仅自己可见）；workspace 空间（成员可编辑）；shared 公开链接，所有人可查看；local 存在本机，仍属于当前账号和空间。子记录始终继承父记录。',
        },
      },
      required: ['path', 'records'],
    },
    annotations: { readOnly: false },
    execute: (args) => {
      const target = String(args.path)
      const isAgentsCollection = target.trim().replace(/\/+$/, '') === '/agents'
      const rawRecords = asCreateRecords(args)
      const promptsByIndex: Array<string | undefined> = []
      const records = isAgentsCollection
        ? rawRecords.map((item) => {
            if (!isPlainRecord(item) || typeof item.prompt !== 'string') {
              promptsByIndex.push(undefined)
              return item
            }
            const trimmed = item.prompt.trim()
            promptsByIndex.push(trimmed || undefined)
            const rest: Record<string, unknown> = { ...item }
            delete rest.prompt
            return rest
          })
        : rawRecords
      const hasPrompts = promptsByIndex.some(Boolean)
      const requestedPayloads = records.filter((item): item is Record<string, unknown> => isPlainRecord(item))
      return withInspectorReveal(ctx, target, async () => {
        const body = await db.create(target, records, {
          scope: (args.scope as 'personal' | 'workspace' | 'shared' | 'local' | undefined) ?? 'personal',
        })
        const out = formatWriteResult(body, target, requestedPayloads)
        if (!hasPrompts || !isPlainRecord(out) || !Array.isArray(out.ids)) return out
        const ids = out.ids.map((id) => String(id))
        const queuedResults: Array<{ id: string; queued: boolean; error?: string }> = []
        for (let i = 0; i < ids.length; i += 1) {
          const prompt = promptsByIndex[i]
          if (!prompt) continue
          const id = ids[i]!
          try {
            await db.action(`/agents/${id}`, 'send', { text: prompt, wait: false })
            queuedResults.push({ id, queued: true })
          } catch (error) {
            queuedResults.push({ id, queued: false, error: error instanceof Error ? error.message : String(error) })
          }
        }
        if (!queuedResults.length) return out
        if (ids.length === 1 && queuedResults.length === 1) {
          const first = queuedResults[0]!
          return {
            ...out,
            queued: first.queued,
            ...(first.error ? { promptError: first.error } : {}),
          }
        }
        return {
          ...out,
          queued: queuedResults.every((item) => item.queued),
          queuedResults,
        }
      })
    },
  })
  registerDbTool({
    name: 'db_delete',
    description: '按条件把记录放进回收站（软删除）。路径为 /<表>，必须带 ids、q 或 filter 之一。purge=true 才从原表彻底删掉。成功返回 {ok, path, ids}（传了显式 ids 且有未找到/未删除项时附带 notFound）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' }, description: '要删除的 id 列表' },
        q: { type: 'string', description: '全文搜索条件' },
        filter: { type: 'object', description: '按列等值过滤' },
        purge: { type: 'boolean', description: 'true 时彻底删除，不再进回收站' },
      },
      required: ['path'],
    },
    annotations: { readOnly: false, destructive: true },
    execute: (args) => {
      const target = String(args.path)
      const query = asDeleteQuery(args)
      return withInspectorReveal(ctx, target, () => db.remove(target, query), true).then((body) => {
        const out = agentDbCompact.write(body)
        if (isPlainRecord(out) && query.ids?.length && Array.isArray(out.ids)) {
          const deletedSet = new Set(out.ids.map((id) => String(id)))
          const seenMissing = new Set<string>()
          const notFound: string[] = []
          for (const rawId of query.ids) {
            const id = String(rawId)
            if (!deletedSet.has(id) && !seenMissing.has(id)) {
              seenMissing.add(id)
              notFound.push(id)
            }
          }
          if (notFound.length > 0) {
            return { ...out, notFound }
          }
        }
        return out
      })
    },
  })
  registerDbTool({
    name: 'db_restore',
    description: '从回收站恢复记录。路径为 /<表>，必须带 ids、q 或 filter 之一。记录仍在原表，只是去掉删除标记。成功返回 {ok: true, kind: "restored", path, ids}。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' }, description: '要恢复的 id 列表' },
        q: { type: 'string' },
        filter: { type: 'object' },
      },
      required: ['path'],
    },
    annotations: { readOnly: false, idempotent: true },
    execute: (args) =>
      withInspectorReveal(ctx, String(args.path), () => db.restore(String(args.path), asDeleteQuery(args))).then(
        (body) => {
          const out = agentDbCompact.write(body)
          if (isPlainRecord(out) && out.kind === 'restored') {
            return { ok: true, ...out }
          }
          return out
        },
      ),
  })
  registerDbTool({
    name: 'db_action',
    description:
      '对一条记录执行该表登记的动作。路径为 /<表>/<id>，action 为动作 id（见 db_stat 的 schema.actions）。成功返回 {ok, path}，有返回值时带 result，不回整行。需要参数时放在 args。代理发消息/压缩/进度、插件创建/打包一律走这里。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        action: { type: 'string' },
        args: { type: 'object', description: '可选，动作参数（见 schema.actions[].parameters）' },
      },
      required: ['path', 'action'],
    },
    annotations: { readOnly: false },
    execute: (args) =>
      withInspectorReveal(ctx, String(args.path), () =>
        db.action(
          String(args.path),
          String(args.action),
          args.args && typeof args.args === 'object' && !Array.isArray(args.args)
            ? (args.args as Record<string, unknown>)
            : undefined,
        ),
      ).then((body) => agentDbCompact.write(body)),
  })
  registerDbTool({
    name: 'db_stat',
    description: `${agentDbCompact.statBlurb} 传 include_tags=true 可一次附带工作区标签定义摘要（id、名称、属性名与类型），写标签属性前无需再额外查 /tags。`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        include_tags: {
          type: 'boolean',
          description: 'true 时附带工作区标签定义摘要（id、title、fields），省去再查 /tags',
        },
      },
      required: ['path'],
    },
    execution: 'parallel',
    annotations: { readOnly: true, idempotent: true },
    execute: async (args) => {
      const stat = agentDbCompact.query(await db.stat(String(args.path)))
      if (args.include_tags !== true || !stat || typeof stat !== 'object' || Array.isArray(stat)) return stat
      try {
        const listed = (await db.list('/tags', undefined, { limit: 200 })) as {
          items?: Array<Record<string, unknown>>
        }
        const tags = (listed.items ?? []).map((item) => {
          let fields: unknown = item.fields
          if (typeof fields === 'string') {
            try {
              fields = JSON.parse(fields)
            } catch {
              fields = []
            }
          }
          const summary = Array.isArray(fields)
            ? fields
                .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
                .map((f) => ({
                  key: String(f.key ?? ''),
                  type: String(f.type ?? 'string'),
                  ...(f.example !== undefined ? { example: f.example } : {}),
                }))
            : []
          return { id: String(item.id ?? ''), title: String(item.title ?? ''), fields: summary }
        })
        return { ...(stat as Record<string, unknown>), tags }
      } catch (error) {
        return {
          ...(stat as Record<string, unknown>),
          tagsError: error instanceof Error ? error.message : String(error),
        }
      }
    },
  })
  registerDbTool({
    name: 'db_content',
    description: [
      '读写一条记录的正文（一篇，只要 path）。list/read 不含正文。path 为 /<表>/<id>。',
      '【文本/Markdown 命令】',
      'command=view：带行号读一段正文，默认前 80 行，可用 view_range=[start,end]（1-based，end=-1 到末尾）或 grep 关键字过滤定位行号；truncated 表示还有未读行。引用形如 [@ id="page/<id>"]，view 会补当前 label；落盘只留 id，写回时不要依赖 label。',
      'command=outline：只返回 Markdown 标题目录与行号，长文档快速定位章节，省去翻页。',
      'command=str_replace：old_str 必须在正文里唯一，替换为 new_str（短文本）或 from 文件内容（长文本）。',
      'command=replace_lines：按 1-based 闭区间 start_line..end_line 换成 new_str（短）或 from 文件内容（长）。',
      'command=insert：在 insert_line 之后插入。短文本用 new_str；长文本用 from=<本地文件>。',
      'command=find_replace：批量替换。默认等价 str_replace（old_str 必须唯一）；all=true 替换所有匹配（可用 count 限制次数），regex=true 时 old_str 按正则解释。返回 replaced 为实际替换次数。新文本同样：短用 new_str，长用 from。',
      'command=write：整篇覆盖。短全文用 value 内联，长全文用 from=<本地文件路径>（工作区或 /tmp）。new_str / value 与 from 都保留；同时给时以 from 为准。写成功只返回 {ok, path}，不含全文。str_replace / find_replace / replace_lines / insert 成功额外返回 start_line、end_line（改后正文的 1-based 行）。',
      '【递归块树命令（适合分栏/表格/幻灯片/插件块精准编辑）】',
      'command=blocks：同时返回 tree（紧凑缩进块树大纲字符串）与 blocks（结构化扁平数组，含 blockId、parentId、rank、type、attrs、summary），支持任意嵌套层级（column、tableCell、tableHeader、slide、blockquote、listItem）。',
      'command=insert_block：在文档顶层或任意容器块（parent_id，如某列 column 或单元格 tableCell 的 blockId）中插入新块；after_block_id 指定插在哪个兄弟块后（"" 插到开头，"$end" 或省略追加到末尾）。内容支持 new_str/markdown/from，也支持结构化 columns={ratios?, columns:[...]} 或 table={rows:[[...]]} 直接创建分栏/表格。',
      'command=replace_block：按 block_id 替换任意层级的块（支持 new_str/markdown/from/columns/table）。',
      'command=move_block：将 block_id 移动到 target_parent_id（或 parent_id，省略则按 after_block_id 所在容器或文档根）下、after_block_id 之后，完整保留原 blockId 及所有子树 ID。',
      'command=patch_block：按 block_id 原地修补属性，支持 attrs（如 columns 的 {ratios:[1,2]}、tableCell 的 {background,align,colspan,rowspan}、codeBlock 的 {language}、heading 的 {level}）以及 editorBlock 的 data/plugin/replace。',
      'command=delete_block：按 block_id 删除任意层级的块（容器删空时自动保留有效空段落）。',
      '页面插图：不要把 data URL / base64 写进正文。先把图片文件落到工作区（下载或生成），再用 db_media command=write name=<逻辑名.ext> from=<本地路径> 入库（内容寻址，返回 name=<哈希.ext>），然后 insert/str_replace 写入一行 Markdown：![说明](/api/db/file/<哈希.ext>)。也可以先写这一行再 write 附件。',
      '写 :::editorBlock 前先 db_content /plugins/<plugin> 读介绍里的「示例写法」，不要猜围栏，也不要把块源码写进围栏体。',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        command: {
          type: 'string',
          enum: [
            'view',
            'outline',
            'blocks',
            'str_replace',
            'find_replace',
            'replace_lines',
            'insert',
            'write',
            'replace_block',
            'insert_block',
            'delete_block',
            'move_block',
            'patch_block',
          ],
          description:
            'view | outline | blocks | str_replace | find_replace | replace_lines | insert | write | replace_block | insert_block | delete_block | move_block | patch_block。省略时：有 value 或 from 则 write，否则 view。',
        },
        value: { type: 'string', description: 'command=write 的全文内容（必填 value 或 from，示例：{"path":"/pages/<id>","command":"write","value":"# 标题\\n正文"}）。' },
        from: {
          type: 'string',
          description:
            '长文本：从该本地文件路径（工作区或 /tmp）读入。write 对应 value；insert / str_replace / find_replace / replace_lines / insert_block / replace_block 对应 new_str。与短文本字段可同时出现，有 from 时用文件。',
        },
        old_str: { type: 'string', description: 'str_replace / find_replace 要替换的原文；find_replace 且 regex=true 时按正则解释' },
        new_str: {
          type: 'string',
          description: 'str_replace / find_replace / insert / replace_lines / insert_block / replace_block 的短新文本。长文本用 from。',
        },
        markdown: {
          type: 'string',
          description: 'insert_block / replace_block 的 Markdown 内容（与 new_str 等价）',
        },
        regex: { type: 'boolean', description: 'find_replace：old_str 是否按正则解释（默认 false）' },
        all: { type: 'boolean', description: 'find_replace：是否替换所有匹配（默认 false，等价 str_replace 的唯一性要求）' },
        count: { type: 'integer', description: 'find_replace：最多替换几处（默认不限）' },
        insert_line: { type: 'integer', description: 'insert：在该行之后插入' },
        start_line: { type: 'integer', description: 'replace_lines 起始行（含）' },
        end_line: { type: 'integer', description: 'replace_lines 结束行（含）' },
        view_range: {
          type: 'array',
          items: { type: 'integer' },
          description: 'view 的行区间，如 [11, 20] 或 [80, -1]',
        },
        grep: {
          type: 'string',
          description: 'view 时按子串（不区分大小写）过滤匹配行并返回行号，长文档精准定位用',
        },
        block_id: {
          type: 'string',
          description: 'replace_block / delete_block / move_block / patch_block 目标块 id（先用 command=blocks 获取，支持任意嵌套层级）',
        },
        parent_id: {
          type: 'string',
          description: 'insert_block（或 move_block）目标容器块 id（如 column / tableCell / tableHeader / slide / blockquote），省略表示文档根或跟随 after_block_id 所在容器',
        },
        target_parent_id: {
          type: 'string',
          description: 'move_block 目标容器块 id（等价于 parent_id；省略则移到 after_block_id 所在容器或文档根）',
        },
        after_block_id: {
          type: 'string',
          description: 'insert_block / move_block 插入在该兄弟块之后（"" 插到容器/文档开头，"$end" 或省略追加到末尾）',
        },
        columns: {
          type: 'object',
          description: 'insert_block / replace_block 结构化创建分栏：{ ratios?: number[], columns: string[] }（每列为 Markdown 字符串，2~5 列）',
        },
        table: {
          type: 'object',
          description: 'insert_block / replace_block 结构化创建表格：{ rows: Array<Array<string | { text?: string, markdown?: string, header?: boolean, background?: string, align?: "left"|"center"|"right", colspan?: number, rowspan?: number }>> }',
        },
        attrs: {
          type: 'object',
          description: 'patch_block 修补任意块属性（如 columns 的 { ratios: [1, 2] }、tableCell 的 { background: "#fef3c7", align: "center", colspan: 2 }、codeBlock 的 { language: "ts" }、heading 的 { level: 2 }）',
        },
        data: {
          type: 'object',
          description: 'patch_block 修改 editorBlock 的 data 对象（默认合并，replace=true 时整份替换）',
        },
        plugin: {
          type: 'string',
          description: 'patch_block 可选覆盖 editorBlock 的 plugin id',
        },
        replace: {
          type: 'boolean',
          description: 'patch_block 是否整份替换 data（默认 false 合并）',
        },
      },
      required: ['path'],
    },
    execution: (args) => {
      const cmd = resolveContentCommand(args)
      return cmd === 'view' || cmd === 'outline' || cmd === 'blocks' ? 'parallel' : 'exclusive'
    },
    annotations: (args) => {
      const cmd = resolveContentCommand(args)
      const ro = cmd === 'view' || cmd === 'outline' || cmd === 'blocks'
      return { readOnly: ro, ...(ro ? { idempotent: true } : cmd === 'write' ? { destructive: true } : {}) }
    },
    execute: (args) =>
      withInspectorReveal(ctx, String(args.path), () =>
        db.editContent(String(args.path), args).then((body) => {
          const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
          if (rec) {
            const cmd = rec.command
            if (cmd === 'blocks') {
              return {
                path: rec.path,
                ...(typeof rec.version === 'number' ? { version: rec.version } : {}),
                ...(typeof rec.tree === 'string' ? { tree: rec.tree } : {}),
                blocks: rec.blocks,
              }
            }
            if (
              cmd === 'replace_block' ||
              cmd === 'insert_block' ||
              cmd === 'delete_block' ||
              cmd === 'move_block' ||
              cmd === 'patch_block'
            ) {
              return {
                ok: true,
                path: rec.path,
                command: cmd,
                ...(typeof rec.block_id === 'string' && rec.block_id ? { block_id: rec.block_id } : {}),
                ...(typeof rec.parent_id === 'string' && rec.parent_id ? { parent_id: rec.parent_id } : {}),
                ...(typeof rec.rank === 'number' ? { rank: rec.rank } : {}),
                ...(typeof rec.version === 'number' ? { version: rec.version } : {}),
              }
            }
          }
          return agentDbCompact.query(body)
        }),
      ),
  })
  registerDbTool({
    name: 'db_media',
    description: [
      '读写一条记录的不可变附件（图片、音频、导入文件）。可变文件（画板、沙盒 jsx）用 db_file。正文用 db_content。',
      'path 为 /<表>/<id>。write 落盘 .biu/assets/hash/<2>/<2>/<哈希>.<ext>，返回 name=<哈希.ext>。引用写成 /api/db/file/<哈希.ext>。',
      'command=view：列出已引用附件；带 name 读该文件。missing=true 合法。',
      'command=write：内容寻址，只增不改。可带 block_id / source / kind=core|asset；refs 为该块当前引用完整列表。',
      '插图：write from=本地路径，再用返回的 name 插入 ![说明](/api/db/file/<name>)。',
      '写成功只返回 {ok, path, name, etag}（不可变内容寻址写入中 etag 等于 name，保留该字段以兼容旧调用方）。',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        name: { type: 'string', description: '附件文件名，如 画板-ab12cd.json' },
        command: {
          type: 'string',
          enum: ['view', 'write'],
          description: 'view | write。省略时：有 value 或 from 则 write，否则 view。',
        },
        value: { type: 'string', description: 'write 的全文（json/文本）。大文件用 from，不要把整段 JSON 贴进来。' },
        from: {
          type: 'string',
          description: 'write 时读这个本地文件作为内容，代替 value。相对工作区根，或绝对路径。',
        },
        block_id: { type: 'string', description: '块级归属，写入 block_refs' },
        source: { type: 'string', description: '引用子键，如 block:<id>:bgm' },
        kind: { type: 'string', description: 'core（永不自动回收）或 asset' },
        refs: {
          type: 'array',
          items: { type: 'object' },
          description: '该 block_id 当前引用的完整列表 [{name, source}]，宿主 diff 后写 block_refs',
        },
      },
      required: ['path'],
    },
    execution: (args) => (resolveContentCommand(args) === 'view' ? 'parallel' : 'exclusive'),
    annotations: (args) => {
      const ro = resolveContentCommand(args) === 'view'
      return { readOnly: ro, ...(ro ? { idempotent: true } : {}) }
    },
    execute: (args) =>
      withInspectorReveal(ctx, String(args.path), () =>
        db.editAsset(String(args.path), args).then((body) => agentDbCompact.query(body)),
      ),
  })
  registerDbTool({
    name: 'db_file',
    description: [
      '读写一条记录上的可变文件（画板、视频脚本、htmlframe、页面沙盒 jsx、外部视图详情模板 jsx）。不可变附件用 db_media。正文用 db_content。',
      'path 为 /<表>/<id>，name 为稳定逻辑名，且必须已被该记录引用（例如来自 sandbox/html 围栏或 db_media write；db_file write 只覆盖已有引用）。单页沙盒用 path=/pages/<id> name=view-<id>-<viewId>.jsx；外部视图共享详情模板用 path=/views/<表名>::<viewId> name=<file>（如 path=/views/pages::xxx name=view-prop-xxx.jsx，具体文件名见 db_read /views/<表名>::<viewId> 的 detailPropViews / detailViews）。',
      '命令与 db_content 相同：view / str_replace / find_replace / replace_lines / insert / write。局部改写会先读当前文件再覆盖，不必先 view 再带 etag；并发冲突仍返回 etag conflict。write 整篇覆盖。',
      'command=view：不带 name 列出引用；带 name 按行号读（可用 view_range）。',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        name: { type: 'string', description: '稳定逻辑名，如 view-p194-8fdbc4f8.jsx（必须已被该记录引用；不传 name 调 command=view 可列出已有引用）' },
        command: {
          type: 'string',
          enum: ['view', 'outline', 'str_replace', 'find_replace', 'replace_lines', 'insert', 'write'],
          description:
            'view | outline | str_replace | find_replace | replace_lines | insert | write。省略时：有 value 或 from 则 write，否则 view。',
        },
        value: {
          type: 'string',
          description:
            'command=write 的全文内容（必填 value 或 from，且 name 必须已被该记录引用，示例：{"path":"/pages/<id>","name":"view-<id>-<viewId>.jsx","command":"write","value":"export default () => null"}）。',
        },
        from: {
          type: 'string',
          description:
            '长文本：从本地文件读入。write 对应 value；insert / str_replace / find_replace / replace_lines 对应 new_str。',
        },
        old_str: { type: 'string', description: 'str_replace / find_replace 要替换的原文' },
        new_str: {
          type: 'string',
          description: 'str_replace / find_replace / insert / replace_lines 的短新文本。长文本用 from。',
        },
        regex: { type: 'boolean', description: 'find_replace：old_str 是否按正则解释' },
        all: { type: 'boolean', description: 'find_replace：是否替换所有匹配' },
        count: { type: 'integer', description: 'find_replace：最多替换几处' },
        insert_line: { type: 'integer', description: 'insert：在该行之后插入' },
        start_line: { type: 'integer', description: 'replace_lines 起始行（含）' },
        end_line: { type: 'integer', description: 'replace_lines 结束行（含）' },
        view_range: {
          type: 'array',
          items: { type: 'integer' },
          description: 'view 的行区间，如 [11, 20] 或 [80, -1]',
        },
        grep: {
          type: 'string',
          description: 'view 时按子串（不区分大小写）过滤匹配行并返回行号',
        },
        etag: { type: 'string', description: '可选 If-Match；省略则用刚读到的当前 etag' },
        block_id: { type: 'string' },
        source: { type: 'string' },
        kind: { type: 'string' },
      },
      required: ['path'],
    },
    execution: (args) => {
      const cmd = resolveContentCommand(args)
      return cmd === 'view' || cmd === 'outline' ? 'parallel' : 'exclusive'
    },
    annotations: (args) => {
      const cmd = resolveContentCommand(args)
      const ro = cmd === 'view' || cmd === 'outline'
      return { readOnly: ro, ...(ro ? { idempotent: true } : cmd === 'write' ? { destructive: true } : {}) }
    },
    execute: (args) =>
      withInspectorReveal(ctx, String(args.path), () =>
        db.editDoc(String(args.path), args).then((body) => agentDbCompact.query(body)),
      ),
  })
}
