import type { Context } from 'cordis'
import { getDatabasePort } from '@biu/host-plugin-loader/ports'

export function roleLabelZh(role: string): string {
  return role === 'manager'
    ? '可管理'
    : role === 'editor'
      ? '可编辑'
      : role === 'commenter'
        ? '可评论'
        : '可查看'
}

export async function resolveRecordTitleForNotice(ctx: Context, collection: string, recordId: string): Promise<string> {
  try {
    const db = getDatabasePort(ctx)
    const row = await db?.collection?.(collection)?.get?.(recordId)
    const title = String(row?.title ?? row?.name ?? '').trim()
    if (title) return title
  } catch {
    /* 标题不可读时回退为路径 */
  }
  return `${collection}/${recordId}`
}

type InheritanceRef = { collection: string; recordId: string; title?: string }

export async function enrichInheritanceTitles<
  T extends { parent?: InheritanceRef | null; ancestors?: InheritanceRef[] },
>(ctx: Context, inheritance: T): Promise<T | null> {
  if (!inheritance.ancestors?.length && !inheritance.parent) return null
  const db = getDatabasePort(ctx)
  if (!db?.read) return null
  const titleCache = new Map<string, string>()
  const resolveTitle = async (col: string, recId: string) => {
    const key = `${col}\t${recId}`
    if (titleCache.has(key)) return titleCache.get(key)!
    let title = ''
    try {
      const got = await db.read!(`${col}/${recId}`)
      title = String(got?.value?.title ?? got?.value?.name ?? '').trim()
    } catch {
      /* 祖先记录当前用户无权读取或已删除时回退默认文案 */
    }
    titleCache.set(key, title)
    return title
  }
  const enrichedAncestors = await Promise.all(
    (inheritance.ancestors ?? []).map(async (anc) => {
      const title = await resolveTitle(anc.collection, anc.recordId)
      return title ? { ...anc, title } : anc
    }),
  )
  const parent = inheritance.parent
  const parentTitle = parent ? await resolveTitle(parent.collection, parent.recordId) : ''
  return {
    ...inheritance,
    ...(parent ? { parent: parentTitle ? { ...parent, title: parentTitle } : parent } : {}),
    ancestors: enrichedAncestors,
  }
}

export function mergeNoticeContent(prevContent: unknown, patch: Record<string, unknown>): unknown {
  if (prevContent && typeof prevContent === 'object' && !Array.isArray(prevContent)) {
    return { ...(prevContent as Record<string, unknown>), ...patch }
  }
  return prevContent
}
