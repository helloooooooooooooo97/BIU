import { useEffect, useLayoutEffect, useRef } from 'react'
import type { CollectionInfo } from '@biu/type-file-system'
import { isRecordTreeCollection } from '../database-path.ts'
import { normalizeSavedView, type SavedView } from '../saved-view.ts'
import {
  fetchViewPreview,
  previewCacheKey,
  recordPreviewEmoji,
  recordPreviewLabel,
  rememberPreviewTotal,
  whenListIdle,
} from '../sidebar-preview.ts'
import {
  getStarredRecords,
  getStarredViews,
  hasPulledSavedViews,
  peekRecord,
  persistStarredRecords,
  persistStarredViews,
  rememberRecords,
  type StarredRecord,
  type StarredView,
} from '../view-storage.ts'
import { previewCache, readStarredRecordSafe } from './preview-cache.ts'

export function deriveStarredEntries({
  listedTables,
  starredViews,
  starredRecords,
  viewsFor,
}: {
  listedTables: CollectionInfo[]
  starredViews: StarredView[]
  starredRecords: StarredRecord[]
  viewsFor: (path: string) => SavedView[]
}) {
  const starredRows = starredViews.flatMap((item) => {
    const table = listedTables.find((row) => row.path === item.path)
    if (!table) return []
    const listedView = viewsFor(item.path).find((row) => row.id === item.viewId)
    const storedName = String(item.name ?? '').trim()
    if (!listedView && (hasPulledSavedViews(item.path) || !storedName)) return []
    const view =
      listedView ??
      normalizeSavedView({
        id: item.viewId,
        name: storedName,
        mode: 'table',
        sortField: 'title',
        sortDir: 'asc',
        filters: {},
        columns: [],
      })
    return [{ table, view }]
  })

  const starredRecordRows = starredRecords.flatMap((item) => {
    const table = listedTables.find((row) => row.path === item.path)
    if (!table) return []
    return [{ table, item }]
  })

  return { starredRows, starredRecordRows }
}

export function useStarredHydration({
  favOpen,
  listedTables,
  starredPathsKey,
  starredRecords,
  starredRecordRows,
  views,
  viewsTick,
  viewsFor,
}: {
  favOpen: boolean
  listedTables: CollectionInfo[]
  starredPathsKey: string
  starredRecords: StarredRecord[]
  starredRecordRows: Array<{ table: CollectionInfo; item: StarredRecord }>
  views: SavedView[]
  viewsTick: number
  viewsFor: (path: string) => SavedView[]
}) {
  const viewsForRef = useRef(viewsFor)
  useLayoutEffect(() => {
    viewsForRef.current = viewsFor
  })

  useEffect(() => {
    const current = getStarredViews()
    if (!current.length) return
    const next = current.filter((item) => {
      if (!hasPulledSavedViews(item.path)) return true
      if (!listedTables.some((row) => row.path === item.path)) return true
      return viewsForRef.current(item.path).some((row) => row.id === item.viewId)
    })
    if (next.length !== current.length) persistStarredViews(next)
  }, [listedTables, starredPathsKey, views, viewsTick])

  useEffect(() => {
    let cancelled = false
    const stop = whenListIdle(() => {
      if (cancelled) return
      void Promise.all(
        starredRecords.map(async (item) => {
          if (item.label || peekRecord(item.path, item.recordId)?.label) {
            if (item.label) rememberRecords(item.path, [{ id: item.recordId, label: item.label, emoji: item.emoji }])
            return
          }
          const row = await readStarredRecordSafe(item.path, item.recordId)
          if (cancelled || !row?.id) return
          const label = recordPreviewLabel(row)
          const emoji = recordPreviewEmoji(row)
          rememberRecords(item.path, [{ id: row.id, label, emoji, mascot: row.mascot }])
          persistStarredRecords(
            getStarredRecords().map((entry) =>
              entry.path === item.path && entry.recordId === item.recordId ? { ...entry, label, emoji } : entry,
            ),
          )
        }),
      )
    })
    return () => {
      cancelled = true
      stop()
    }
  }, [starredRecords])

  const starredTreePreviewKey = starredRecordRows
    .filter(({ table }) => isRecordTreeCollection(table.path))
    .map(({ table }) => table.path)
    .sort()
    .join('|')

  useEffect(() => {
    if (!favOpen || !starredTreePreviewKey) return
    let cancelled = false
    const paths = starredTreePreviewKey.split('|')
    const stop = whenListIdle(() => {
      if (cancelled) return
      void Promise.all(
        paths.map((path) => {
          const listed = viewsForRef.current(path)
          const view = listed.find((row) => row.id === 'all') ?? listed[0]
          if (!view) return Promise.resolve()
          const key = previewCacheKey(path, view)
          if (previewCache.get(key)?.items.length) return Promise.resolve()
          return fetchViewPreview(path, view, 0).then(
            (page) => {
              if (cancelled) return
              previewCache.set(key, { items: page.items, total: page.total, schema: page.schema })
              rememberPreviewTotal(key, page.total)
            },
            () => undefined,
          )
        }),
      )
    })
    return () => {
      cancelled = true
      stop()
    }
  }, [favOpen, starredTreePreviewKey])
}
