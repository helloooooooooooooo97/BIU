import { apiFetch } from '@biu/web-client/api-client'
import { useEffect, useState } from 'react'
import type { DbRecord } from '@biu/type-file-system'
import { FSDB_CHANGE_EVENT, parseFsdbChange, type FsdbChangeDetail } from '@biu/type-file-system'
import { CLIENT_TAB_ID } from './db-client.ts'
import { subscribeEntity, upsertEntity } from './entity-store.ts'
import { parseFsdbChangeMeta, type FsdbChangeMeta } from './fsdb-events.ts'
import { peekPrefetchedContent } from './record-prefetch.ts'
import { hydrateRecordViewCatalog } from './record-view-catalog.ts'

export async function readDbRecord(path: string): Promise<DbRecord | null> {
  const want = String(path ?? '').trim()
  if (!want) return null
  try {
    const res = await apiFetch(`/api/db/read?path=${encodeURIComponent(want)}`, { cache: 'no-store' })
    if (!res.ok) return null
    const data = (await res.json().catch(() => ({}))) as { value?: DbRecord }
    return data.value?.id ? data.value : null
  } catch {
    return null
  }
}

/** Agent / 其它页改完记录后，属性沙箱自己再拉一次，不指望父组件把 record 换掉。 */
export function liveRecordShouldPull(
  change: FsdbChangeDetail,
  collectionPath: string,
  recordId: string,
  meta?: FsdbChangeMeta,
  localKnownVersion?: number,
) {
  const want = `${collectionPath}/${recordId}`
  if (change.scope === 'views') return Boolean(change.path) && change.path === want
  if (change.scope !== 'records' && change.scope !== 'content') return false
  if (change.path !== want) return false
  if (meta?.originClientId && meta.originClientId === CLIENT_TAB_ID) return false
  if (
    change.scope === 'content' &&
    typeof meta?.version === 'number' &&
    typeof localKnownVersion === 'number' &&
    meta.version <= localKnownVersion
  ) {
    return false
  }
  return true
}

export function useLiveDbRecord(collectionPath: string, record: DbRecord) {
  const recordId = String(record.id ?? '').trim()
  const [live, setLive] = useState(record)
  useEffect(() => {
    setLive(record)
  }, [record])
  useEffect(() => {
    if (!collectionPath || !recordId) return
    let gone = false
    const want = `${collectionPath}/${recordId}`
    // 跨分屏 0ms 瞬时同步：任一面板写入/乐观更新同一条记录时直接推送，无需等待二次 HTTP 拉取
    const unsubEntity = subscribeEntity(want, (row) => {
      if (gone || !row?.id || row.id !== recordId) return
      setLive((prev) => ({ ...prev, ...row }))
    })
    const pull = () => {
      void readDbRecord(want).then((row) => {
        if (gone || !row?.id || row.id !== recordId) return
        upsertEntity(want, row)
        setLive((prev) => ({ ...prev, ...row }))
      })
    }
    const onChange = (event: Event) => {
      const change = parseFsdbChange(event)
      const meta = parseFsdbChangeMeta(event)
      if (change.scope === 'views') {
        if (!change.path || change.path !== want) return
        void readDbRecord(want).then((row) => {
          if (gone || !row?.id || row.id !== recordId) return
          hydrateRecordViewCatalog(collectionPath, recordId, row)
          upsertEntity(want, row)
          setLive((prev) => ({
            ...prev,
            views: row.views,
            propViews: row.propViews,
            layouts: row.layouts,
          }))
        })
        return
      }
      if (change.scope === 'content' && change.path && change.path !== want) return
      const localKnownVersion = peekPrefetchedContent(want)?.version
      if (!liveRecordShouldPull(change, collectionPath, recordId, meta, localKnownVersion)) return
      pull()
    }
    window.addEventListener(FSDB_CHANGE_EVENT, onChange)
    return () => {
      gone = true
      unsubEntity()
      window.removeEventListener(FSDB_CHANGE_EVENT, onChange)
    }
  }, [collectionPath, recordId])
  return [live, setLive] as const
}
