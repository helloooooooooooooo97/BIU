import type { DbRecord, PersonValue } from '@biu/type-file-system'
import { splitPath } from '../db-query-helpers.ts'
import { runInLocalWriteTx } from './helpers.ts'
import type { BatchUpdateOptions, DatabaseMutationHost, UpdateRecordResult } from './types.ts'

/** 当前账号能读到的记录，带上正文与创建人/编辑人/分享范围等元数据，给本机和集中部署对拷。 */
export async function syncedRecords(host: DatabaseMutationHost) {
  const out: Array<{ path: string; records: DbRecord[] }> = []
  for (const spec of host.collections()) {
    if (!spec.list || !spec.get || spec.path === '/views') continue
    try {
      const listed = await host.list(spec.path)
      if (listed.kind !== 'collection') continue
      const records: DbRecord[] = []
      for (const item of listed.items) {
        const full = await spec.get(String(item.id))
        records.push(full ? ({ ...item, ...(full as DbRecord) } as DbRecord) : item)
      }
      out.push({ path: spec.path, records })
    } catch {
      /* 这张表读不了就跳过，不挡住别的表 */
    }
  }
  return out
}

/** 按 id 写入。cache/云端权威拉取传 force=true，同步正文、创建人/编辑人/标签/分享范围。 */
export async function applySynced(
  host: DatabaseMutationHost,
  path: string,
  records: DbRecord[],
  options?: { force?: boolean },
): Promise<boolean> {
  const spec = host.collection(path)
  if (!spec?.get || !spec.create || !spec.update) return false
  const force = options?.force === true
  let changed = false
  for (const record of records) {
    const id = String(record?.id ?? '')
    if (!id) continue
    try {
      const existing = (await spec.get(id)) as DbRecord | null
      const incomingAt = Number(record.updatedAt) || 0
      const existingAt = Number(existing?.updatedAt) || 0
      if (!force && existing && existingAt >= incomingAt) continue
      if (!existing) {
        await spec.create([{ ...record, id }])
        changed = true
      } else if (!force || JSON.stringify(existing) !== JSON.stringify({ ...existing, ...record })) {
        await spec.update(id, record)
        changed = true
      }
      // 同步创建人、编辑人、图标、标签等记录元数据
      const rec = record as Record<string, unknown>
      const metaPatch: {
        emoji?: string
        tags?: string[]
        createdBy?: PersonValue | null
        updatedBy?: PersonValue[] | PersonValue | null
      } = {}
      if (typeof rec.emoji === 'string') metaPatch.emoji = rec.emoji
      if (Array.isArray(rec.tag)) metaPatch.tags = rec.tag.map((item) => String(item).trim()).filter(Boolean)
      if (rec.createdBy && typeof rec.createdBy === 'object') metaPatch.createdBy = rec.createdBy as PersonValue
      if (Array.isArray(rec.updatedBy)) metaPatch.updatedBy = rec.updatedBy as PersonValue[]
      else if (rec.updatedBy && typeof rec.updatedBy === 'object') metaPatch.updatedBy = [rec.updatedBy as PersonValue]
      if (Object.keys(metaPatch).length) {
        const prevMeta = await host.tags.recordMetaAsync(spec.path, id)
        await host.tags.writeRecordMetaAsync(spec.path, id, metaPatch)
        const nextMeta = await host.tags.recordMetaAsync(spec.path, id)
        if (JSON.stringify(prevMeta) !== JSON.stringify(nextMeta)) changed = true
      }
      // 同步分享范围（personal / workspace / shared）
      const shareScope = String(rec.shareScope ?? '').trim()
      if (shareScope === 'shared') {
        await host.markPublicViewAsync(spec.path, id)
      } else if (shareScope === 'workspace' || shareScope === 'personal') {
        await host.rememberScopeAsync(spec.path, id, shareScope)
      }
    } catch (error) {
      console.warn('[replica] skip', path, id, error)
    }
  }
  return changed
}

export async function batchUpdateRecords(
  host: DatabaseMutationHost,
  collectionPath: string,
  options: BatchUpdateOptions,
  updateRecord: (path: string, content: unknown) => Promise<UpdateRecordResult>,
) {
  const parts = splitPath(collectionPath)
  if (parts.length !== 1) throw new Error(`batchUpdate requires a collection path like /pages, got: ${collectionPath}`)
  const colPath = `/${parts[0]}`
  const spec = host.collection(colPath)
  if (!spec) throw new Error(`unknown collection: ${colPath}`)

  const maxRecords = Math.max(1, Math.min(500, Math.floor(Number(options.maxRecords) || 200)))
  const dryRun = options.dryRun === true

  const hasUpdates = Array.isArray(options.updates) && options.updates.length > 0
  const hasFields = Boolean(options.fields && typeof options.fields === 'object' && !Array.isArray(options.fields) && Object.keys(options.fields).length > 0)
  if (!hasUpdates && !hasFields) {
    throw new Error('batchUpdate requires non-empty fields or updates')
  }

  let targets: Array<{ id: string; fields: Record<string, unknown> }> = []
  let matched = 0

  if (hasUpdates) {
    const list = options.updates!.slice(0, maxRecords)
    matched = options.updates!.length
    for (const item of list) {
      const id = String(item?.id ?? '').trim()
      if (!id) throw new Error('each item in updates must include a non-empty id')
      if (!item.fields || typeof item.fields !== 'object' || Array.isArray(item.fields) || !Object.keys(item.fields).length) {
        throw new Error(`updates item ${id} must include non-empty fields`)
      }
      targets.push({ id, fields: item.fields })
    }
  } else {
    const explicitIds = Array.isArray(options.ids)
      ? [...new Set(options.ids.map((item) => String(item ?? '').trim()).filter(Boolean))]
      : []
    const hasView = typeof options.viewId === 'string' && options.viewId.trim().length > 0
    const hasFilter = Boolean(options.filter && Object.keys(options.filter).length > 0)
    const hasQ = typeof options.q === 'string' && options.q.trim().length > 0

    if (!explicitIds.length && !hasView && !hasFilter && !hasQ) {
      throw new Error('batchUpdate requires at least one selector: view_id, ids, filter, or q')
    }

    if (explicitIds.length) {
      matched = explicitIds.length
      targets = explicitIds.slice(0, maxRecords).map((id) => ({ id, fields: options.fields! }))
    } else {
      const viewResolved = hasView ? await host.query.resolveViewFilterAsync(colPath, options.viewId!) : null
      const mergedFilter: Record<string, unknown> = {
        ...(viewResolved?.filter ?? {}),
        ...(options.filter ?? {}),
      }
      const q = hasQ ? options.q!.trim() : (viewResolved?.q ?? '')
      const listed = (await host.list(
        colPath,
        Object.keys(mergedFilter).length ? mergedFilter : undefined,
        { q, limit: maxRecords, offset: 0, columns: ['id'] },
      )) as { total?: number; items?: Array<{ id?: unknown }> }
      const foundIds = (listed.items ?? []).map((item) => String(item?.id ?? '').trim()).filter(Boolean)
      matched = typeof listed.total === 'number' ? listed.total : foundIds.length
      targets = foundIds.map((id) => ({ id, fields: options.fields! }))
    }
  }

  if (dryRun) {
    return {
      ok: true,
      kind: 'batch_updated' as const,
      path: colPath,
      dryRun: true,
      matched,
      targetCount: targets.length,
      truncated: matched > targets.length,
      sampleIds: targets.slice(0, 10).map((item) => item.id),
    }
  }

  const updatedIds: string[] = []
  const failed: Array<{ id: string; error: string }> = []
  const useSingleTx = targets.length > 0 && host.tags.ensureDriver().dialect === 'sqlite'
  await host.withBatchBump(async () => {
    const runAll = async () => {
      for (const target of targets) {
        try {
          if (useSingleTx) {
            await runInLocalWriteTx(host, () =>
              updateRecord(`${colPath}/${target.id}`, structuredClone(target.fields)),
            )
          } else {
            await updateRecord(`${colPath}/${target.id}`, structuredClone(target.fields))
          }
          updatedIds.push(target.id)
        } catch (error) {
          failed.push({ id: target.id, error: error instanceof Error ? error.message : String(error) })
        }
      }
    }
    if (useSingleTx) {
      await runInLocalWriteTx(host, runAll)
    } else {
      await runAll()
    }
  })
  if (updatedIds.length > 0) host.bump(colPath)

  return {
    ok: failed.length === 0,
    kind: 'batch_updated' as const,
    path: colPath,
    matched,
    updated: updatedIds.length,
    truncated: matched > targets.length,
    ids: updatedIds,
    ...(failed.length ? { failed } : {}),
  }
}
