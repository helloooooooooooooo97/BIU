import { memo, useEffect, useMemo, useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import {
  ArrowPathIcon,
  CheckIcon,
  DocumentTextIcon,
  LockClosedIcon,
  QueueListIcon,
  TableCellsIcon,
  TrashIcon,
  ViewColumnsIcon,
} from '@heroicons/react/24/outline'
import type { DbRecord } from '@biu/type-file-system'
import type { PickRef } from '@biu/core-pick/web'
import { PAGE_I18N_NS, tPage } from './locales/index.ts'
import { openSourcePage } from './page-blocks-view.tsx'
import {
  ChatGrantMenu,
  canManageRecord,
  extractPageSummaryMeta,
  formatPropValue,
  grantRecordFromChat,
  grantRoleLabel,
  invalidateChatPreviewCache,
  loadPageRecordMeta,
  recordHeaderIcon,
  submitAccessRequest,
  usePreviewRevision,
  useViewportVisibility,
  type ChatEmbedSlotProps,
  type GrantRole,
  type PageMetaFetchResult,
} from './chat-preview-cards.tsx'

export type ResolvedPageRange = {
  recordIds: string[]
  columns: Array<{ field: string; label: string }>
  rowCount: number
  colCount: number
}

const DEFAULT_VISIBLE_ROWS = 5
const BATCH_CONCURRENCY = 6

function extractPageIdFromCell(cell: NonNullable<PickRef['cells']>[number], pickIsPages: boolean): string | null {
  const path = String(cell.path ?? '').trim()
  if (path) {
    if (!path.startsWith('/pages/')) return null
    const id = path.slice('/pages/'.length).split('/')[0]?.trim() ?? ''
    return id || null
  }
  if (!pickIsPages) return null
  const id = String(cell.id ?? '').trim()
  return id || null
}

/** 解析多选页面 Range Pick（带 `cells[]`），提取去重有序的页面 ID 与选中列。 */
export function resolvePageRangePick(pick: PickRef | undefined): ResolvedPageRange | null {
  if (!pick || !Array.isArray(pick.cells) || pick.cells.length === 0) return null
  const kind = String(pick.kind ?? '').trim().toLowerCase()
  const path = String(pick.path ?? '').trim()
  const route = String(pick.route ?? '').trim()
  const pickIsPages =
    path === '/pages' ||
    path.startsWith('/pages/') ||
    route.startsWith('/database/pages') ||
    kind === 'page' ||
    kind === 'pages'

  const recordIds: string[] = []
  const seenIds = new Set<string>()
  const columns: Array<{ field: string; label: string }> = []
  const seenCols = new Set<string>()

  for (const cell of pick.cells) {
    const id = extractPageIdFromCell(cell, pickIsPages)
    if (!id) continue
    if (!seenIds.has(id)) {
      seenIds.add(id)
      recordIds.push(id)
    }
    const field = String(cell.field ?? '').trim()
    if (field && !seenCols.has(field)) {
      seenCols.add(field)
      columns.push({ field, label: String(cell.label ?? '').trim() || field })
    }
  }

  if (recordIds.length === 0) return null
  return {
    recordIds,
    columns,
    rowCount: recordIds.length,
    colCount: columns.length,
  }
}

function readLiveFieldValue(record: DbRecord, field: string): string {
  if (field === 'title' || field === 'name' || field === 'label') {
    const t = String(record.title ?? record.name ?? record.label ?? record.id ?? '').trim()
    return t || String(record.id ?? '')
  }
  if (field in record && record[field] != null) {
    const direct = formatPropValue(record[field])
    if (direct) return direct
  }
  const rawTag = record.tag
  let tagObj: { values?: Record<string, Record<string, unknown>> } | null = null
  if (rawTag && typeof rawTag === 'object' && !Array.isArray(rawTag)) {
    tagObj = rawTag as { values?: Record<string, Record<string, unknown>> }
  } else if (typeof rawTag === 'string' && rawTag.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawTag) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        tagObj = parsed as { values?: Record<string, Record<string, unknown>> }
      }
    } catch {
      /* ignore */
    }
  }
  if (tagObj?.values && typeof tagObj.values === 'object') {
    for (const group of Object.values(tagObj.values)) {
      if (group && typeof group === 'object' && field in group) {
        const formatted = formatPropValue(group[field])
        if (formatted) return formatted
      }
    }
  }
  return ''
}

async function loadPageRangeRows(recordIds: string[]): Promise<Record<string, PageMetaFetchResult>> {
  const results: Record<string, PageMetaFetchResult> = {}
  let cursor = 0
  const workerCount = Math.min(BATCH_CONCURRENCY, recordIds.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < recordIds.length) {
        const idx = cursor++
        const id = recordIds[idx]!
        results[id] = await loadPageRecordMeta(id)
      }
    }),
  )
  return results
}

async function executeBatchPageGrant(
  manageableIds: string[],
  grantTarget: { kind: 'account' | 'channel'; id: string },
  role: GrantRole,
): Promise<{ okCount: number; failCount: number; firstError: string }> {
  let okCount = 0
  let failCount = 0
  let firstError = ''
  for (const id of manageableIds) {
    try {
      const payload =
        grantTarget.kind === 'account'
          ? { collection: '/pages', recordId: id, role, accountId: grantTarget.id }
          : { collection: '/pages', recordId: id, role, channelId: grantTarget.id }
      await grantRecordFromChat(payload)
      okCount += 1
    } catch (err) {
      failCount += 1
      if (!firstError) firstError = err instanceof Error ? err.message : tPage('grant.failed')
    }
  }
  return { okCount, failCount, firstError }
}

/** 聊天流中的多选页面聚合清单/迷你表卡片（按观看者实时批量鉴权、绝不泄露 cells 快照、支持一键批量授权与批量申请访问）。 */
export const PageRangePreviewCard = memo(function PageRangePreviewCard({
  pick,
  channelId,
  isDm,
  peerAccountId,
  peerName,
}: ChatEmbedSlotProps) {
  const t = useT(PAGE_I18N_NS)
  const range = useMemo(() => resolvePageRangePick(pick), [pick])
  const rev = usePreviewRevision()
  const [cardNode, setCardNode] = useState<HTMLDivElement | null>(null)
  const { everVisible } = useViewportVisibility(cardNode)

  const [rowsById, setRowsById] = useState<Record<string, PageMetaFetchResult> | null>(null)
  const [expandedAll, setExpandedAll] = useState(false)
  const [rowReqState, setRowReqState] = useState<Record<string, 'submitting' | 'sent' | 'error'>>({})
  const [batchReqPhase, setBatchReqPhase] = useState<'idle' | 'submitting' | 'done'>('idle')
  const [batchReqSummary, setBatchReqSummary] = useState('')

  const [grantPhase, setGrantPhase] = useState<'idle' | 'granting' | 'granted' | 'error'>('idle')
  const [grantSummary, setGrantSummary] = useState('')
  const [grantError, setGrantError] = useState('')

  const idsKey = range ? range.recordIds.join('\0') : ''

  useEffect(() => {
    if (!range || !everVisible) return
    let alive = true
    void loadPageRangeRows(range.recordIds).then((map) => {
      if (alive) setRowsById(map)
    })
    return () => {
      alive = false
    }
  }, [idsKey, everVisible, rev])

  if (!range) return null

  const grantTarget =
    isDm && peerAccountId
      ? { kind: 'account' as const, id: peerAccountId, label: peerName?.trim() || t('grant.targetPeerFallback') }
      : !isDm && channelId
        ? { kind: 'channel' as const, id: channelId, label: t('grant.targetChannel') }
        : null

  const accessibleIds: string[] = []
  const manageableIds: string[] = []
  const forbiddenIds: string[] = []
  const deletedIds: string[] = []

  if (rowsById) {
    for (const id of range.recordIds) {
      const item = rowsById[id]
      if (item?.status === 'ok') {
        accessibleIds.push(id)
        if (canManageRecord(item.record)) manageableIds.push(id)
      } else if (item?.status === 'deleted') {
        deletedIds.push(id)
      } else {
        forbiddenIds.push(id)
      }
    }
  }

  const runBatchGrant = (role: GrantRole) => {
    if (!grantTarget || manageableIds.length === 0) return
    setGrantPhase('granting')
    setGrantError('')
    setGrantSummary('')
    const skippedNotManageable = range.recordIds.length - manageableIds.length
    void executeBatchPageGrant(manageableIds, grantTarget, role).then(({ okCount, failCount, firstError }) => {
      if (okCount > 0) {
        const skipped = skippedNotManageable + failCount
        const roleText = grantRoleLabel(role)
        setGrantSummary(
          skipped > 0
            ? t('range.batchGrantSummarySkipped', { ok: okCount, role: roleText, skipped })
            : t('range.batchGrantSummary', { ok: okCount, role: roleText }),
        )
        setGrantPhase('granted')
        if (failCount > 0 && firstError) setGrantError(t('range.batchGrantPartialError', { count: failCount, error: firstError }))
      } else {
        setGrantPhase('error')
        setGrantError(firstError || t('grant.batchFailed'))
      }
    })
  }

  const requestOne = (id: string) => {
    setRowReqState((prev) => ({ ...prev, [id]: 'submitting' }))
    void submitAccessRequest('/pages', id, 'editor')
      .then(() => setRowReqState((prev) => ({ ...prev, [id]: 'sent' })))
      .catch(() => setRowReqState((prev) => ({ ...prev, [id]: 'error' })))
  }

  const requestAllForbidden = () => {
    const pendingIds = forbiddenIds.filter((id) => rowReqState[id] !== 'sent')
    if (pendingIds.length === 0) return
    setBatchReqPhase('submitting')
    setBatchReqSummary('')
    void (async () => {
      let sent = 0
      for (const id of pendingIds) {
        setRowReqState((prev) => ({ ...prev, [id]: 'submitting' }))
        try {
          await submitAccessRequest('/pages', id, 'editor')
          setRowReqState((prev) => ({ ...prev, [id]: 'sent' }))
          sent += 1
        } catch {
          setRowReqState((prev) => ({ ...prev, [id]: 'error' }))
        }
      }
      setBatchReqPhase('done')
      setBatchReqSummary(sent > 0 ? t('range.batchReqSummary', { count: sent }) : t('range.batchReqNone'))
    })()
  }

  const isMultiColumn = range.colCount > 1
  const visibleIds = expandedAll ? range.recordIds : range.recordIds.slice(0, DEFAULT_VISIBLE_ROWS)
  const hiddenCount = range.recordIds.length - visibleIds.length
  const showBatchGrant = Boolean(grantTarget && manageableIds.length > 0)
  const showBatchRequest = Boolean(rowsById && forbiddenIds.length > 1)
  const firstSchemaFields = rowsById
    ? Object.values(rowsById).find((r): r is Extract<PageMetaFetchResult, { status: 'ok' }> => r.status === 'ok')
        ?.schemaFields
    : undefined

  return (
    <div ref={setCardNode}>
      <article
        data-testid={`chat-page-range-preview-${pick?.id || 'range'}`}
        className="flex flex-col overflow-hidden rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle)"
      >
        <header className="flex items-center justify-between gap-2 border-b border-(--biu-color-border) bg-(--biu-color-bg-muted)/55 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {isMultiColumn ? (
              <TableCellsIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
            ) : (
              <QueueListIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
            )}
            <span className="truncate text-[12.5px] font-semibold text-(--biu-color-text)">
              {isMultiColumn
                ? t('range.headerMultiCol', { rows: range.rowCount, cols: range.colCount })
                : t('range.headerSingleCol', { rows: range.rowCount })}
            </span>
            {rowsById && (forbiddenIds.length > 0 || deletedIds.length > 0) && accessibleIds.length > 0 ? (
              <span className="shrink-0 rounded bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[10.5px] text-(--biu-color-text-subtle)">
                {t('range.accessibleCount', { accessible: accessibleIds.length, total: range.rowCount })}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
            {showBatchGrant && grantTarget ? (
              <ChatGrantMenu
                targetKind={grantTarget.kind}
                phase={grantPhase}
                buttonTestId="chat-page-range-batch-grant"
                menuTestId="chat-page-range-grant-menu"
                roleOptionTestId={(role) => `chat-page-range-grant-role-${role}`}
                menuWidthClass="w-52"
                buttonPaddingClass="px-1.5 py-0.5"
                minFlipSpace={210}
                title={
                  grantTarget.kind === 'account'
                    ? t('range.batchGrantTitleAccount', { count: manageableIds.length, target: grantTarget.label })
                    : t('range.batchGrantTitleChannel', { count: manageableIds.length })
                }
                idleLabel={t('range.batchGrantTo', { target: grantTarget.label })}
                grantingLabel={t('range.batchGranting')}
                grantedLabel={grantSummary}
                menuHeader={
                  grantTarget.kind === 'account'
                    ? t('range.batchMenuHeaderAccount', { count: manageableIds.length, target: grantTarget.label })
                    : t('range.batchMenuHeaderChannel', { count: manageableIds.length })
                }
                onSelectRole={runBatchGrant}
              />
            ) : null}

            {showBatchRequest ? (
              batchReqPhase === 'done' ? (
                <span
                  data-testid="chat-page-range-batch-req-done"
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
                >
                  <CheckIcon className="size-3.5" />
                  {batchReqSummary}
                </span>
              ) : (
                <button
                  type="button"
                  disabled={batchReqPhase === 'submitting'}
                  data-testid="chat-page-range-batch-request"
                  className="cursor-pointer rounded-md border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-2 py-0.5 text-[11px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                  onClick={requestAllForbidden}
                >
                  {batchReqPhase === 'submitting'
                    ? t('range.batchRequesting')
                    : t('range.batchRequestAll', { count: forbiddenIds.length })}
                </button>
              )
            ) : null}

            <button
              type="button"
              data-testid="chat-page-range-refresh"
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title={t('range.refreshList')}
              aria-label={t('range.refreshList')}
              onClick={() => invalidateChatPreviewCache()}
            >
              <ArrowPathIcon className="size-3.5" />
            </button>
          </div>
        </header>

        {grantError ? (
          <div
            data-testid="chat-page-range-grant-error"
            className="border-b border-(--biu-color-border) px-3 py-1.5 text-[11.5px] text-(--biu-color-danger)"
          >
            {grantError}
          </div>
        ) : null}

        {!rowsById ? (
          <div className="px-3.5 py-3 text-[12px] text-(--biu-color-text-subtle)">
            {t('range.loadingRows', { count: range.rowCount })}
          </div>
        ) : isMultiColumn ? (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[12px]" data-testid="chat-page-range-table">
              <thead>
                <tr className="border-b border-(--biu-color-border) bg-(--biu-color-bg-muted)/30 text-[11px] text-(--biu-color-text-subtle)">
                  {range.columns.map((col) => (
                    <th key={col.field} className="px-3 py-1.5 font-medium whitespace-nowrap">
                      {firstSchemaFields?.[col.field]?.label || col.label}
                    </th>
                  ))}
                  <th className="w-12 px-2 py-1.5 text-right font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-(--biu-color-border)">
                {visibleIds.map((id) => {
                  const rowRes = rowsById[id]
                  if (!rowRes || rowRes.status !== 'ok') {
                    if (rowRes?.status === 'deleted') {
                      return (
                        <tr key={id} data-testid={`chat-page-range-row-deleted-${id}`}>
                          <td
                            colSpan={range.columns.length + 1}
                            className="px-3 py-2 text-(--biu-color-text-subtle)"
                          >
                            <span className="inline-flex min-w-0 items-center gap-1.5">
                              <TrashIcon className="size-3.5 shrink-0 opacity-70" />
                              <span className="truncate">{t('preview.pageDeleted')}</span>
                            </span>
                          </td>
                        </tr>
                      )
                    }
                    const reqStatus = rowReqState[id]
                    return (
                      <tr key={id} data-testid={`chat-page-range-row-locked-${id}`}>
                        <td
                          colSpan={range.columns.length + 1}
                          className="px-3 py-2 text-(--biu-color-text-subtle)"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex min-w-0 items-center gap-1.5">
                              <LockClosedIcon className="size-3.5 shrink-0 opacity-70" />
                              <span className="truncate">{t('preview.pageLocked')}</span>
                            </span>
                            {reqStatus === 'sent' ? (
                              <span className="shrink-0 text-[11px] text-emerald-600 dark:text-emerald-400">
                                {t('range.rowRequested')}
                              </span>
                            ) : (
                              <button
                                type="button"
                                disabled={reqStatus === 'submitting'}
                                data-testid={`chat-page-range-row-request-${id}`}
                                className="shrink-0 cursor-pointer rounded border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-2 py-0.5 text-[11px] text-(--biu-color-text) hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                                onClick={() => requestOne(id)}
                              >
                                {reqStatus === 'submitting' ? '…' : t('range.rowRequest')}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  }
                  const rec = rowRes.record
                  return (
                    <tr
                      key={id}
                      data-testid={`chat-page-range-row-${id}`}
                      className="transition-colors hover:bg-(--biu-color-bg-hover)/50"
                    >
                      {range.columns.map((col, colIdx) => {
                        const val = readLiveFieldValue(rec, col.field)
                        const isTitleCell = colIdx === 0 || col.field === 'title'
                        return (
                          <td key={col.field} className="max-w-[200px] truncate px-3 py-1.5 text-(--biu-color-text)">
                            {isTitleCell ? (
                              <button
                                type="button"
                                className="inline-flex max-w-full cursor-pointer items-center gap-1.5 truncate border-0 bg-transparent p-0 text-left font-medium text-(--biu-color-text) hover:underline"
                                onClick={() => openSourcePage(id)}
                              >
                                <span className="truncate">{val || id}</span>
                              </button>
                            ) : (
                              <span className="text-(--biu-color-text-muted)">{val || '—'}</span>
                            )}
                          </td>
                        )
                      })}
                      <td className="px-2 py-1.5 text-right">
                        <button
                          type="button"
                          data-testid={`chat-page-range-row-open-${id}`}
                          className="inline-flex cursor-pointer items-center rounded border-0 bg-transparent p-1 text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
                          title={t('blocks.card.openInInspector')}
                          aria-label={t('blocks.card.openInInspector')}
                          onClick={() => openSourcePage(id)}
                        >
                          <ViewColumnsIcon className="size-3.5" />
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <ul className="m-0 list-none divide-y divide-(--biu-color-border) p-0" data-testid="chat-page-range-list">
            {visibleIds.map((id) => {
              const rowRes = rowsById[id]
              if (!rowRes || rowRes.status !== 'ok') {
                if (rowRes?.status === 'deleted') {
                  return (
                    <li
                      key={id}
                      data-testid={`chat-page-range-row-deleted-${id}`}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-[12px] text-(--biu-color-text-subtle)"
                    >
                      <TrashIcon className="size-3.5 shrink-0 opacity-70" />
                      <span className="truncate">{t('preview.pageDeleted')}</span>
                    </li>
                  )
                }
                const reqStatus = rowReqState[id]
                return (
                  <li
                    key={id}
                    data-testid={`chat-page-range-row-locked-${id}`}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 text-[12px] text-(--biu-color-text-subtle)"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <LockClosedIcon className="size-3.5 shrink-0 opacity-70" />
                      <span className="truncate">{t('preview.pageLocked')}</span>
                    </span>
                    {reqStatus === 'sent' ? (
                      <span className="shrink-0 text-[11px] text-emerald-600 dark:text-emerald-400">
                        {t('range.rowRequested')}
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={reqStatus === 'submitting'}
                        data-testid={`chat-page-range-row-request-${id}`}
                        className="shrink-0 cursor-pointer rounded border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-2 py-0.5 text-[11px] text-(--biu-color-text) hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                        onClick={() => requestOne(id)}
                      >
                        {reqStatus === 'submitting' ? '…' : t('range.rowRequest')}
                      </button>
                    )}
                  </li>
                )
              }
              const rec = rowRes.record
              const title = String(rec.title ?? rec.name ?? rec.label ?? id).trim() || id
              const icon = recordHeaderIcon(rec)
              const meta = extractPageSummaryMeta(rec, rowRes.schemaFields)
              return (
                <li
                  key={id}
                  data-testid={`chat-page-range-row-${id}`}
                  className="flex items-center justify-between gap-2 px-3 py-1.5 transition-colors hover:bg-(--biu-color-bg-hover)/50"
                >
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left"
                    onClick={() => openSourcePage(id)}
                    title={t('range.openInInspectorWithTitle', { title })}
                  >
                    {icon ? (
                      <span className="shrink-0 text-[13px] leading-none" aria-hidden>
                        {icon}
                      </span>
                    ) : (
                      <DocumentTextIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                    )}
                    <span className="truncate text-[12.5px] font-medium text-(--biu-color-text) hover:underline">
                      {title}
                    </span>
                    {meta.props.slice(0, 2).map((prop) => (
                      <span
                        key={prop.key}
                        className="hidden shrink-0 rounded bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[10.5px] text-(--biu-color-text-muted) sm:inline-block"
                      >
                        {prop.value}
                      </span>
                    ))}
                  </button>
                  <button
                    type="button"
                    data-testid={`chat-page-range-row-open-${id}`}
                    className="inline-flex shrink-0 cursor-pointer items-center rounded border-0 bg-transparent p-1 text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
                    title={t('blocks.card.openInInspector')}
                    aria-label={t('blocks.card.openInInspector')}
                    onClick={() => openSourcePage(id)}
                  >
                    <ViewColumnsIcon className="size-3.5" />
                  </button>
                </li>
              )
            })}
          </ul>
        )}

        {hiddenCount > 0 || (expandedAll && range.recordIds.length > DEFAULT_VISIBLE_ROWS) ? (
          <button
            type="button"
            data-testid="chat-page-range-expand-toggle"
            className="w-full cursor-pointer border-0 border-t border-(--biu-color-border) bg-(--biu-color-bg-muted)/30 py-1.5 text-center text-[11.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
            onClick={() => setExpandedAll((v) => !v)}
          >
            {expandedAll ? t('range.collapseList') : t('range.expandRest', { count: hiddenCount })}
          </button>
        ) : null}
      </article>
    </div>
  )
})
