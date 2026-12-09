import { useEffect, useState } from 'react'
import type { TranslateFn } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { parseFsdbChange, type DbRecord, type FieldSpec } from '@biu/type-file-system'
import { PAGES_COLLECTION_PATH } from './database-path.ts'
import { listCollection, readJson } from './db-client.ts'
import { getDatabaseUi } from './database-ui.ts'
import { FSDB_CHANGE_EVENT, FSDB_SHARES_CHANGE_EVENT } from './fsdb-events.ts'
import { showRecordInInspector } from './inspector-db-route.ts'
import { FS_NAMESPACE, fsT } from './locales/index.ts'
import { RecordMark, recordMarkStub } from './record-mark.tsx'
import { crumbRecordLabel, normalizeRecordEmoji } from './sidebar-preview.ts'
import { recordLinkIds } from './fields.ts'
import { registerWorkspaceCache } from './workspace-client-store.ts'

export type RecordLinkPeer = { id: string; label: string; emoji: string }

function labelOf(row: DbRecord, labelField?: string) {
  return crumbRecordLabel(row, labelField)
}

export function asPeers(rows: DbRecord[], labelField?: string): RecordLinkPeer[] {
  return rows.map((row) => ({ id: row.id, label: labelOf(row, labelField), emoji: normalizeRecordEmoji(row.emoji) }))
}

const EMPTY_PEER_MAP: ReadonlyMap<string, RecordLinkPeer> = new Map()
const peerMapCache = new WeakMap<DbRecord[], Map<string, ReadonlyMap<string, RecordLinkPeer>>>()

function peerMapOf(rows: DbRecord[] | undefined, labelField?: string): ReadonlyMap<string, RecordLinkPeer> {
  if (!rows?.length) return EMPTY_PEER_MAP
  let byLabel = peerMapCache.get(rows)
  if (!byLabel) {
    byLabel = new Map()
    peerMapCache.set(rows, byLabel)
  }
  const key = labelField ?? ''
  let map = byLabel.get(key)
  if (!map) {
    const built = new Map<string, RecordLinkPeer>()
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!
      built.set(row.id, { id: row.id, label: labelOf(row, labelField), emoji: normalizeRecordEmoji(row.emoji) })
    }
    byLabel.set(key, built)
    map = built
  }
  return map
}

const peerReads = new Map<string, Promise<RecordLinkPeer | null>>()

type PendingPeerBatch = {
  collectionPath: string
  labelField?: string
  entries: Map<string, { resolve: (value: RecordLinkPeer | null) => void }>
  scheduled: boolean
}

const pendingPeerBatches = new Map<string, PendingPeerBatch>()

registerWorkspaceCache('record-link-peers', () => {
  peerReads.clear()
  pendingPeerBatches.clear()
})

function invalidatePeerReadsForPath(changedPath: string, changedId?: string) {
  const trimmed = changedPath.replace(/\/+$/, '')
  if (!trimmed) {
    peerReads.clear()
    return
  }
  for (const key of peerReads.keys()) {
    const sep1 = key.indexOf('\0')
    if (sep1 < 0) continue
    const colPath = key.slice(0, sep1).replace(/\/+$/, '')
    const sep2 = key.indexOf('\0', sep1 + 1)
    const id = sep2 >= 0 ? key.slice(sep1 + 1, sep2) : key.slice(sep1 + 1)
    if (changedId) {
      if (colPath === trimmed && id === changedId) peerReads.delete(key)
    } else if (colPath === trimmed || `${colPath}/${id}` === trimmed) {
      peerReads.delete(key)
    }
  }
}

if (typeof window !== 'undefined') {
  const onFsdbChange = (event: Event) => {
    const change = parseFsdbChange(event)
    if (change.scope === 'tags' || change.scope === 'views' || change.scope === 'content') return
    if (change.path) {
      const changedId = change.delta && 'id' in change.delta && typeof change.delta.id === 'string'
        ? change.delta.id
        : undefined
      invalidatePeerReadsForPath(change.path, changedId)
      return
    }
    peerReads.clear()
  }
  const clearPeers = () => {
    peerReads.clear()
  }
  window.addEventListener(FSDB_CHANGE_EVENT, onFsdbChange)
  window.addEventListener(FSDB_SHARES_CHANGE_EVENT, clearPeers)
}

function isParentRefField(fieldKey: string) {
  return fieldKey === 'parentId' || fieldKey === 'parent'
}

export function missingPeerLabel(fieldKey: string, t: TranslateFn = fsT) {
  return isParentRefField(fieldKey) ? t('record.link.missingParent') : t('record.link.missing')
}

export function missingPeerTitle(fieldKey: string, t: TranslateFn = fsT) {
  return isParentRefField(fieldKey) ? t('record.link.missingParentTitle') : t('record.link.missingTitle')
}

async function fetchSinglePeer(collectionPath: string, id: string, labelField?: string): Promise<RecordLinkPeer | null> {
  try {
    const body = await readJson<{ value?: DbRecord }>(
      `/api/db/read?path=${encodeURIComponent(`${collectionPath}/${id}`)}`,
    )
    const row = body.value
    if (!row?.id) return null
    return { id: row.id, label: labelOf(row, labelField), emoji: normalizeRecordEmoji(row.emoji) }
  } catch {
    return null
  }
}

function flushPeerBatch(batchKey: string) {
  const batch = pendingPeerBatches.get(batchKey)
  if (!batch) return
  pendingPeerBatches.delete(batchKey)
  const ids = [...batch.entries.keys()]
  if (!ids.length) return
  if (ids.length === 1) {
    const id = ids[0]!
    const entry = batch.entries.get(id)!
    void fetchSinglePeer(batch.collectionPath, id, batch.labelField).then(entry.resolve)
    return
  }
  void listCollection({
    path: batch.collectionPath,
    limit: ids.length,
    offset: 0,
    sortField: 'id',
    filters: { $ids: ids },
    columns: batch.labelField ? [batch.labelField, 'emoji'] : ['label', 'emoji'],
    includeSchema: false,
  })
    .then((page) => {
      const found = new Map<string, RecordLinkPeer>()
      for (const row of page.items) {
        if (!row?.id) continue
        found.set(row.id, {
          id: row.id,
          label: labelOf(row, batch.labelField ?? page.schema?.labelField),
          emoji: normalizeRecordEmoji(row.emoji),
        })
      }
      for (const [id, entry] of batch.entries) {
        entry.resolve(found.get(id) ?? null)
      }
    })
    .catch(() => {
      for (const [id, entry] of batch.entries) {
        void fetchSinglePeer(batch.collectionPath, id, batch.labelField).then(entry.resolve)
      }
    })
}

export function readPeer(collectionPath: string, id: string, labelField?: string): Promise<RecordLinkPeer | null> {
  const key = `${collectionPath}\0${id}\0${labelField ?? ''}`
  const pending = peerReads.get(key)
  if (pending) return pending
  const batchKey = `${collectionPath}\0${labelField ?? ''}`
  let batch = pendingPeerBatches.get(batchKey)
  if (!batch) {
    batch = { collectionPath, labelField, entries: new Map(), scheduled: false }
    pendingPeerBatches.set(batchKey, batch)
  }
  const request = new Promise<RecordLinkPeer | null>((resolve) => {
    batch!.entries.set(id, { resolve })
  })
  peerReads.set(key, request)
  if (!batch.scheduled) {
    batch.scheduled = true
    queueMicrotask(() => flushPeerBatch(batchKey))
  }
  return request
}

export function linkCollection(field: FieldSpec | undefined, fallback?: string) {
  const raw = typeof field?.collection === 'string' ? field.collection.trim() : ''
  return raw || fallback || ''
}

function collectionMarkIcon(path: string) {
  return path.replace(/\/+$/, '') === PAGES_COLLECTION_PATH ? 'document' : undefined
}

export function PeerMark({ id, emoji, collectionPath }: { id: string; emoji?: string; collectionPath: string }) {
  const Icon = getDatabaseUi()?.chrome(collectionPath).Icon
  return (
    <span className="fsdb-ref-mark">
      <RecordMark
        emoji={emoji}
        record={recordMarkStub({ id, emoji })}
        Icon={Icon}
        tableIcon={collectionMarkIcon(collectionPath)}
        className="size-4"
      />
    </span>
  )
}

export function jumpRecord(collectionPath: string | undefined, id: string, onOpen?: (id: string) => void) {
  if (!id) return
  if (onOpen) {
    onOpen(id)
    return
  }
  if (!collectionPath) return
  showRecordInInspector(collectionPath, id)
}

function useResolvedPeerLabels(
  ids: string[],
  seedMap: ReadonlyMap<string, RecordLinkPeer>,
  collectionPath: string | undefined,
  labelField?: string,
  deferMissing?: boolean,
) {
  const idKey = ids.join('\0')
  const [extra, setExtra] = useState<Record<string, RecordLinkPeer | null>>({})
  useEffect(() => {
    const missing = ids.filter((id) => !seedMap.has(id))
    if (deferMissing || !collectionPath || !missing.length) {
      setExtra({})
      return
    }
    let cancelled = false
    void Promise.all(missing.map((id) => readPeer(collectionPath, id, labelField))).then((rows) => {
      if (cancelled) return
      const next: Record<string, RecordLinkPeer | null> = {}
      missing.forEach((id, index) => {
        next[id] = rows[index] ?? null
      })
      setExtra(next)
    })
    return () => {
      cancelled = true
    }
  }, [collectionPath, deferMissing, idKey, labelField, seedMap])
  return (id: string): RecordLinkPeer | null | undefined => {
    const hit = seedMap.get(id)
    if (hit) return hit
    return Object.prototype.hasOwnProperty.call(extra, id) ? extra[id] : undefined
  }
}

export function RecordLinkChips({
  field,
  fieldKey,
  value,
  records,
  collectionPath,
  labelField,
  deferMissing,
  onOpen,
}: {
  field?: FieldSpec
  fieldKey: string
  value: unknown
  records?: DbRecord[]
  collectionPath?: string
  labelField?: string
  deferMissing?: boolean
  /** 分享页里跳到同一条分享链接下的记录，而不是打开本机检查器。 */
  onOpen?: (id: string) => void
}) {
  const t = useT(FS_NAMESPACE)
  const ids = recordLinkIds(field, value, fieldKey)
  const peerPath = linkCollection(field, collectionPath)
  const seedMap = peerMapOf(records, labelField)
  const labelOfId = useResolvedPeerLabels(ids, seedMap, peerPath, labelField, deferMissing)
  if (!ids.length) return null
  return (
    <span className="fsdb-ref-chips">
      {ids.map((id) => {
        const peer = labelOfId(id)
        if (peer === null) {
          return (
            <span
              key={id}
              className="fsdb-ref-chip is-missing"
              data-testid="fsdb-ref-missing"
              title={missingPeerTitle(fieldKey, t)}
            >
              <span className="fsdb-ref-chip-title">{missingPeerLabel(fieldKey, t)}</span>
            </span>
          )
        }
        const label = (peer?.label ?? '').replace(/\s+/g, ' ').trim()
        return (
          <button
            key={id}
            type="button"
            className="fsdb-ref-chip"
            title={
              onOpen
                ? label || t('record.link.open')
                : label
                  ? t('record.link.openRightNamed', { label })
                  : t('record.link.openRight')
            }
            onClick={(event) => {
              event.stopPropagation()
              jumpRecord(peerPath, id, onOpen)
            }}
          >
            <PeerMark id={id} emoji={peer?.emoji} collectionPath={peerPath} />
            <span className="fsdb-ref-chip-title">{label || (deferMissing ? id : '…')}</span>
          </button>
        )
      })}
    </span>
  )
}
