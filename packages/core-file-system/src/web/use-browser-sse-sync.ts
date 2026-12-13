import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { fsdbRecordChangeReloadsList, parseFsdbChange, type DbRecord } from '@biu/type-file-system'
import type { SortRule } from '../query-logic.ts'
import { CLIENT_TAB_ID } from './db-client.ts'
import { canApplyDeltaInPlace, patchRecordsWithDelta, type ExtendedRecordDelta } from './delta-sync.ts'
import type { GroupBucket } from './fields.ts'
import { FSDB_CHANGE_EVENT, FSDB_SHARES_CHANGE_EVENT, parseFsdbChangeMeta } from './fsdb-events.ts'
import { isElementInInactivePane, observePaneActive } from './inspector-pane-cost.ts'
import { peekPrefetchedContent } from './record-prefetch.ts'
import { applyRecordDelta, invalidateCollection } from './record-repository.ts'
import { pullTags } from './tag-catalog.ts'

function extractCreateDelta(event: Event): ExtendedRecordDelta | undefined {
  const detail = (event as CustomEvent<{ delta?: unknown } | undefined>).detail
  const raw = detail?.delta
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (rec.op !== 'create') return undefined
  const collection = String(rec.collection ?? '').trim()
  const recordId = String(rec.recordId ?? '').trim()
  const record = rec.record
  if (!collection.startsWith('/') || !recordId || !record || typeof record !== 'object' || Array.isArray(record)) {
    return undefined
  }
  return {
    op: 'create',
    collection,
    recordId,
    record: record as DbRecord,
    ...(typeof rec.rev === 'number' && Number.isFinite(rec.rev) ? { rev: rec.rev } : {}),
  }
}

export interface UseBrowserSseSyncOptions {
  hasStaticSource: boolean
  collectionPath: string
  dataPath: string
  dataPathRef: RefObject<string>
  detailIdRef: RefObject<string | null>
  contentVersionsRef?: RefObject<Map<string, number>>
  pageRef: RefObject<HTMLDivElement | null>
  itemsRef: RefObject<DbRecord[]>
  totalRef: RefObject<number>
  groupByRef: RefObject<string>
  quietUntilRef: RefObject<number>
  treeKidsByParentRef: RefObject<Record<string, DbRecord[]>>
  loadTreeKidsRef: RefObject<(parentId: string, force?: boolean) => Promise<void>>
  reloadRef: RefObject<
    (opts?: { force?: boolean; reuseGroups?: boolean; coalesce?: boolean }) => Promise<boolean>
  >
  syncViewsRef: RefObject<() => Promise<void>>
  deltaView: {
    q: string
    filter: Record<string, unknown> | undefined
    sortField: string
    sorts: SortRule[]
    groupBy: string
    parentField: string | undefined
    treeOn: boolean
  }
  applyPendingDetailPatches: (row: DbRecord) => DbRecord
  setItems: Dispatch<SetStateAction<DbRecord[]>>
  setTotal: Dispatch<SetStateAction<number>>
  setGroupBuckets: Dispatch<SetStateAction<GroupBucket[]>>
  setDetailRow: Dispatch<SetStateAction<DbRecord | null>>
  pullDetailBody: () => void
  pullDetailRecord: () => void
  refreshOpenDetail: () => void
}

/**
 * 无头 SSE 增量同步控制器：
 * - 监听 fsdb:change / fsdb:shares-change 事件
 * - 满足条件时直接 0-HTTP 原地 patch 列表、分组桶与详情记录
 * - 后台保活标签页自动冻结刷新并累计脏标记，切回激活态时一次性合并刷盘
 */
export function useBrowserSseSync(opts: UseBrowserSseSyncOptions) {
  const {
    hasStaticSource,
    collectionPath,
    dataPath,
    dataPathRef,
    detailIdRef,
    contentVersionsRef,
    pageRef,
    itemsRef,
    totalRef,
    groupByRef,
    quietUntilRef,
    treeKidsByParentRef,
    loadTreeKidsRef,
    reloadRef,
    syncViewsRef,
    deltaView,
    applyPendingDetailPatches,
    setItems,
    setTotal,
    setGroupBuckets,
    setDetailRow,
    pullDetailBody,
    pullDetailRecord,
    refreshOpenDetail,
  } = opts

  const deltaViewRef = useRef(deltaView)
  deltaViewRef.current = deltaView

  useEffect(() => {
    if (hasStaticSource) return
    let debounce = 0
    let pendingViews = false
    let pendingTags = false
    let pendingData = false
    let pendingShares = false
    let pendingContent = false

    const flush = () => {
      const viewsTouched = pendingViews
      const tagsTouched = pendingTags
      const dataTouched = pendingData
      const sharesTouched = pendingShares
      const contentTouched = pendingContent
      pendingViews = false
      pendingTags = false
      pendingData = false
      pendingShares = false
      pendingContent = false
      if (contentTouched && detailIdRef.current) {
        pullDetailBody()
      }
      if (dataTouched) {
        if (tagsTouched || dataPathRef.current === '/tags') void pullTags()
        if (detailIdRef.current) {
          if (sharesTouched) {
            refreshOpenDetail()
            for (const parentId of Object.keys(treeKidsByParentRef.current)) {
              void loadTreeKidsRef.current(parentId, true)
            }
          } else if (Date.now() >= quietUntilRef.current) {
            // Pure field-only record updates only refresh record metadata, never re-downloading document body.
            pullDetailRecord()
          }
        } else if (!sharesTouched && Date.now() < quietUntilRef.current) {
          // 刚创建的子行还在本地树里；立刻 force 顶层列表会把子节点从分组里冲掉。
        } else {
          void reloadRef.current({ force: true })
        }
      } else if (tagsTouched) {
        void pullTags()
      }
      if (viewsTouched) void syncViewsRef.current()
    }

    const onChange = (event: Event) => {
      if (event.type === FSDB_SHARES_CHANGE_EVENT) {
        invalidateCollection()
        pendingShares = true
        pendingData = true
      } else {
        const change = parseFsdbChange(event)
        const meta = parseFsdbChangeMeta(event)
        if (change.scope === 'content') {
          const path = String(change.path ?? '')
          const id = detailIdRef.current
          if (id && path.endsWith(`/${id}`)) {
            if (meta.originClientId === CLIENT_TAB_ID) return
            const localKnownVersion = contentVersionsRef?.current.get(path) ?? peekPrefetchedContent(path)?.version
            if (
              typeof meta.version === 'number' &&
              typeof localKnownVersion === 'number' &&
              meta.version <= localKnownVersion
            ) {
              return
            }
            if (isElementInInactivePane(pageRef.current)) {
              pendingContent = true
            } else {
              pullDetailBody()
            }
          }
          return
        }
        if (change.scope === 'records' && !fsdbRecordChangeReloadsList(change, dataPathRef.current)) return
        if (change.scope === 'records' && change.delta) {
          applyRecordDelta(change.delta)
        }
        const effectiveDelta: ExtendedRecordDelta | undefined =
          change.scope === 'records' ? (change.delta ?? extractCreateDelta(event)) : undefined
        if (change.scope === 'records' && effectiveDelta && effectiveDelta.collection === dataPathRef.current) {
          const delta = effectiveDelta
          if (delta.op === 'update' && detailIdRef.current && detailIdRef.current === delta.recordId) {
            setDetailRow((prev) =>
              prev && String(prev.id) === delta.recordId
                ? applyPendingDetailPatches({ ...prev, ...delta.patch })
                : prev,
            )
          }
          const sortOpts = {
            sortField: deltaViewRef.current.sortField,
            sorts: deltaViewRef.current.sorts,
          }
          const inPlace = canApplyDeltaInPlace(delta, {
            dataPath: dataPathRef.current,
            ...deltaViewRef.current,
            records: itemsRef.current,
            total: totalRef.current,
            detailId: detailIdRef.current ?? undefined,
          })
          if (inPlace) {
            const hadRow = itemsRef.current.some((row) => String(row.id) === delta.recordId)
            setItems((prev) => {
              const patched = patchRecordsWithDelta(prev, delta, sortOpts)
              return patched.changed ? patched.next : prev
            })
            if (delta.op === 'delete' && hadRow) {
              setTotal((prev) => Math.max(0, prev - 1))
            } else if (delta.op === 'create' && !hadRow) {
              setTotal((prev) => prev + 1)
            }
            if (groupByRef.current) {
              setGroupBuckets((prev) => {
                if (!prev?.length) return prev
                let bucketsChanged = false
                const next = prev.map((bucket) => {
                  const patched = patchRecordsWithDelta(bucket.rows, delta, sortOpts)
                  if (!patched.changed) return bucket
                  bucketsChanged = true
                  return {
                    ...bucket,
                    rows: patched.next,
                    ...(patched.removed && bucket.total != null
                      ? { total: Math.max(0, bucket.total - 1) }
                      : {}),
                  }
                })
                return bucketsChanged ? next : prev
              })
            }
            return
          }
        }
        if (change.scope === 'records' && meta.originClientId === CLIENT_TAB_ID && detailIdRef.current) {
          return
        }
        if (change.scope === 'views') pendingViews = true
        else if (change.scope === 'tags') pendingTags = true
        else pendingData = true
      }
      if (isElementInInactivePane(pageRef.current)) {
        window.clearTimeout(debounce)
        debounce = 0
        return
      }
      window.clearTimeout(debounce)
      debounce = window.setTimeout(flush, 120)
    }

    const onWsReconnect = () => {
      pendingData = true
      pendingViews = true
      if (isElementInInactivePane(pageRef.current)) {
        window.clearTimeout(debounce)
        debounce = 0
        return
      }
      window.clearTimeout(debounce)
      debounce = window.setTimeout(flush, 120)
    }

    const stopPaneActive = observePaneActive(pageRef.current, () => {
      if (!pendingViews && !pendingTags && !pendingData && !pendingShares && !pendingContent) return
      window.clearTimeout(debounce)
      debounce = 0
      flush()
    })
    window.addEventListener(FSDB_CHANGE_EVENT, onChange)
    window.addEventListener(FSDB_SHARES_CHANGE_EVENT, onChange)
    window.addEventListener('ws/reconnect', onWsReconnect)
    window.addEventListener('biu:ws-reconnect', onWsReconnect)
    return () => {
      window.clearTimeout(debounce)
      stopPaneActive()
      window.removeEventListener(FSDB_CHANGE_EVENT, onChange)
      window.removeEventListener(FSDB_SHARES_CHANGE_EVENT, onChange)
      window.removeEventListener('ws/reconnect', onWsReconnect)
      window.removeEventListener('biu:ws-reconnect', onWsReconnect)
    }
  }, [
    applyPendingDetailPatches,
    collectionPath,
    dataPath,
    dataPathRef,
    detailIdRef,
    contentVersionsRef,
    groupByRef,
    hasStaticSource,
    itemsRef,
    loadTreeKidsRef,
    pageRef,
    pullDetailBody,
    pullDetailRecord,
    quietUntilRef,
    refreshOpenDetail,
    reloadRef,
    setDetailRow,
    setGroupBuckets,
    setItems,
    setTotal,
    syncViewsRef,
    totalRef,
    treeKidsByParentRef,
  ])
}
