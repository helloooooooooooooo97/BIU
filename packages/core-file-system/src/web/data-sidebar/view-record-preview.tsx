import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore, type MouseEvent } from 'react'
import { useT } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { ChatCount } from '@biu/biu-ui/chat-count'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import { ChevronRightIcon, PlusIcon, StarIcon } from '@heroicons/react/24/outline'
import { SidebarRow, SidebarRowMain } from '@biu/web-session-view/sidebar-row'
import { FSDB_CHANGE_EVENT, type DbRecord } from '@biu/type-file-system'
import { getDatabaseUi } from '../database-ui.ts'
import { readJson } from '../db-client.ts'
import { parentFieldKey } from '../fields.ts'
import { FS_NAMESPACE } from '../locales/index.ts'
import { pickDomAttrs } from '../pick-dom.ts'
import { RecordMark } from '../record-mark.tsx'
import type { SavedView } from '../saved-view.ts'
import {
  fetchViewPreview,
  getPreviewTotalsVersion,
  previewCacheKey,
  recordPreviewEmoji,
  recordPreviewLabel,
  rememberPreviewTotal,
  subscribePreviewTotals,
  whenListIdle,
  writeRecordEmoji,
} from '../sidebar-preview.ts'
import { useStarredRecords } from '../starred-storage.ts'
import {
  getStarredRecords,
  isRecordStarred,
  persistStarredRecords,
  rememberRecords,
  toggleStarredRecord,
} from '../view-storage.ts'
import {
  EMPTY_RECORD_TRAIL,
  buildTreeChildrenMap,
  previewCache,
  type PreviewState,
} from './preview-cache.ts'
import { onSidebarRowClick } from './sidebar-shared.tsx'

const RecordEmojiBoard = lazy(() => import('@biu/biu-ui/emoji-board').then((m) => ({ default: m.RecordEmojiBoard })))

export function ViewRecordPreview({
  path,
  view,
  open,
  recordKind,
  tableIcon,
  rootId,
  onOpenRecord,
}: {
  path: string
  view: SavedView
  open: boolean
  recordKind: string
  tableIcon?: string
  rootId: string
  onOpenRecord?: (recordId: string, row?: DbRecord) => void
}) {
  const t = useT(FS_NAMESPACE)
  const key = previewCacheKey(path, view)
  const cached = previewCache.get(key)
  const [state, setState] = useState<PreviewState>(() =>
    cached
      ? { items: cached.items, total: cached.total, schema: cached.schema, loading: false, error: '' }
      : { items: [], total: 0, loading: true, error: '' },
  )
  const [openKids, setOpenKids] = useState<Record<string, boolean>>({})
  const [pickerId, setPickerId] = useState<string | null>(null)
  const [pickerAnchor, setPickerAnchor] = useState<HTMLElement | null>(null)
  const chromeIcon = getDatabaseUi()?.chrome(path).Icon
  const totalsVersion = useSyncExternalStore(subscribePreviewTotals, getPreviewTotalsVersion, () => 0)
  const starredRecords = useStarredRecords()

  useEffect(() => {
    if (!open) return
    const hit = previewCache.get(key)
    if (hit) {
      setState({ items: hit.items, total: hit.total, schema: hit.schema, loading: false, error: '' })
      return
    }
    let cancelled = false
    setState((prev) => ({ ...prev, loading: true, error: '' }))
    const stop = whenListIdle(() => {
      if (cancelled) return
      void fetchViewPreview(path, view, 0).then(
        (page) => {
          if (cancelled) return
          previewCache.set(key, { items: page.items, total: page.total, schema: page.schema })
          rememberPreviewTotal(key, page.total)
          setState({ items: page.items, total: page.total, schema: page.schema, loading: false, error: '' })
        },
        (err: unknown) => {
          if (cancelled) return
          setState((prev) => ({ ...prev, loading: false, error: String(err) }))
        },
      )
    })
    return () => {
      cancelled = true
      stop()
    }
  }, [key, open, path, totalsVersion, view.id, view.query, view.sortField, view.sortDir, view.filters, view.groupBy])

  function saveEmoji(row: DbRecord, next: string) {
    void writeRecordEmoji(path, row.id, next).then(
      (emoji) => {
        const items = state.items.map((item) => (item.id === row.id ? { ...item, emoji } : item))
        previewCache.set(key, { items, total: state.total, schema: state.schema })
        setState((prev) => ({ ...prev, items }))
        setPickerId(null)
        setPickerAnchor(null)
        emitAppEvent(FSDB_CHANGE_EVENT)
      },
      (err: unknown) => {
        const errorText = String(err)
        setState((prev) => ({ ...prev, error: errorText }))
      },
    )
  }

  const parentKey = parentFieldKey(state.schema, state.items) ?? 'parentId'
  const itemsChildrenMap = useMemo(
    () => buildTreeChildrenMap(state.items, parentKey),
    [parentKey, state.items],
  )

  function toggleKid(id: string) {
    setOpenKids((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  function toggleRecordStar(row: DbRecord) {
    const label = recordPreviewLabel(row)
    const emoji = recordPreviewEmoji(row)
    rememberRecords(path, [{ id: row.id, label, emoji }])
    persistStarredRecords(toggleStarredRecord(getStarredRecords(), path, row.id, { label, emoji }))
  }

  function createChild(row: DbRecord) {
    void readJson<{ items?: Array<{ value?: DbRecord }> }>('/api/db/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, records: [{ [parentKey]: row.id }] }),
    }).then(
      (data) => {
        const created = data.items?.[0]?.value
        const items = created ? [...state.items, created] : state.items
        const total = state.total + (created ? 1 : 0)
        previewCache.set(key, { items, total, schema: state.schema })
        rememberPreviewTotal(key, total)
        setState((prev) => ({ ...prev, items, total }))
        setOpenKids((prev) => ({ ...prev, [row.id]: true }))
        emitAppEvent(FSDB_CHANGE_EVENT)
        if (created?.id) onOpenRecord?.(created.id, created)
      },
      (err: unknown) => {
        const errorText = String(err)
        setState((prev) => ({ ...prev, error: errorText }))
      },
    )
  }

  function recordFace(row: DbRecord) {
    const emoji = recordPreviewEmoji(row)
    return emoji ? (
      <RecordIconView value={emoji} className="fsdb-record-emoji" />
    ) : (
      <RecordMark record={row} tableIcon={tableIcon} Icon={chromeIcon} />
    )
  }

  function emojiBoard(row: DbRecord) {
    if (pickerId !== row.id || !pickerAnchor) return null
    return (
      <Suspense fallback={null}>
        <RecordEmojiBoard
          anchor={pickerAnchor}
          value={recordPreviewEmoji(row)}
          resourcePath={`${path}/${row.id}`}
          onPick={(next) => void saveEmoji(row, next)}
          onClear={() => void saveEmoji(row, '')}
          onClose={() => {
            setPickerId(null)
            setPickerAnchor(null)
          }}
        />
      </Suspense>
    )
  }

  function openEmojiPicker(event: MouseEvent<HTMLElement>, row: DbRecord) {
    event.preventDefault()
    event.stopPropagation()
    const btn = event.currentTarget
    setPickerId((prev) => {
      if (prev === row.id) {
        setPickerAnchor(null)
        return null
      }
      setPickerAnchor(btn)
      return row.id
    })
  }

  function renderRecords(
    scope: DbRecord[],
    parentId: string,
    trail?: ReadonlySet<string>,
    childrenByParent?: Map<string, DbRecord[]>,
  ) {
    const seen = trail ?? EMPTY_RECORD_TRAIL
    const index =
      childrenByParent ?? (scope === state.items ? itemsChildrenMap : buildTreeChildrenMap(scope, parentKey))
    const rows = index.get(parentId) ?? []
    return rows.map((row) => {
      if (seen.has(row.id)) return null
      const nextTrail = new Set(seen)
      nextTrail.add(row.id)
      const label = recordPreviewLabel(row)
      const kids = index.get(row.id) ?? []
      const kidCount = kids.length
      const expanded = Boolean(openKids[row.id])
      const starred = isRecordStarred(starredRecords, path, row.id)
      return (
        <div key={row.id} className="min-w-0" role="listitem">
          <SidebarRow
            pinned={starred}
            onClick={onSidebarRowClick}
            attrs={pickDomAttrs(recordKind, row.id, label)}
            main={
              <SidebarRowMain>
                <button
                  type="button"
                  className="relative grid size-6 shrink-0 place-items-center border-0 bg-transparent p-0 text-inherit"
                  title={expanded ? t('browser.collapseChildren') : t('browser.expandChildren')}
                  aria-expanded={expanded}
                  onClick={() => toggleKid(row.id)}
                  onContextMenu={(event) => openEmojiPicker(event, row)}
                >
                  <span className="sidebar-rail-icon sidebar-group-fold">
                    <span className="sidebar-group-fold-face">{recordFace(row)}</span>
                    <span className="sidebar-group-fold-chevron">
                      <ChevronRightIcon
                        className={`size-4 shrink-0 opacity-80 sidebar-chevron${expanded ? ' is-open' : ''}`}
                      />
                    </span>
                  </span>
                  {emojiBoard(row)}
                </button>
                <button
                  type="button"
                  className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-medium text-inherit"
                  title={label}
                  onClick={(event) => {
                    event.stopPropagation()
                    onOpenRecord?.(row.id, row)
                  }}
                >
                  {label}
                </button>
              </SidebarRowMain>
            }
            trail={
              <>
                <ChatCount count={kidCount} title={t('sidebar.childCount', { count: kidCount })} />
                <button
                  type="button"
                  className="sidebar-add"
                  title={t('sidebar.addChildUnder', { label })}
                  aria-label={t('sidebar.addChildUnder', { label })}
                  onClick={(event) => {
                    event.stopPropagation()
                    void createChild(row)
                  }}
                >
                  <PlusIcon className="size-4 shrink-0" />
                </button>
              </>
            }
            onStar={() => toggleRecordStar(row)}
            starOn={starred}
            starLabel={starred ? t('sidebar.unstarItem', { label }) : t('sidebar.starItem', { label })}
            starIcon={<StarIcon className="size-4 shrink-0" />}
          />
          <SidebarFold open={expanded}>
            <div className="fsdb-record-kids">{renderRecords(scope, row.id, nextTrail, index)}</div>
          </SidebarFold>
        </div>
      )
    })
  }

  return (
    <div className="fsdb-view-preview" role="list">
      {renderRecords(state.items, rootId)}
      {state.loading && !state.items.length ? (
        <div className="fsdb-view-preview-hint">{t('browser.loading')}</div>
      ) : null}
      {state.error ? <div className="fsdb-view-preview-hint">{state.error}</div> : null}
    </div>
  )
}
