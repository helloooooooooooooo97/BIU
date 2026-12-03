import { useEffect, useMemo, useState } from 'react'
import { ArrowPathIcon } from '@heroicons/react/16/solid'
import { PickOption, PickPanel } from '@biu/biu-ui/db-search'
import { parseFsdbChange, type DbRecord, type FieldSpec } from '@biu/type-file-system'
import { PAGES_COLLECTION_PATH } from './database-path.ts'
import { listCollection, readJson } from './db-client.ts'
import { getDatabaseUi } from './database-ui.ts'
import { FSDB_CHANGE_EVENT, FSDB_SHARES_CHANGE_EVENT } from './fsdb-events.ts'
import { showRecordInInspector } from './inspector-db-route.ts'
import { RecordMark, recordMarkStub } from './record-mark.tsx'
import { crumbRecordLabel, normalizeRecordEmoji } from './sidebar-preview.ts'
import { isSingleRefField, recordLinkIds } from './fields.ts'
import { registerWorkspaceCache } from './workspace-client-store.ts'

export type RecordLinkPeer = { id: string; label: string; emoji: string }

function labelOf(row: DbRecord, labelField?: string) {
  return crumbRecordLabel(row, labelField)
}

function asPeers(rows: DbRecord[], labelField?: string): RecordLinkPeer[] {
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

const TABLE_PAGE = 200
const TABLE_CAP = 500

async function loadTablePeers(path: string, labelField?: string): Promise<RecordLinkPeer[]> {
  const first = await listCollection({ path, limit: TABLE_PAGE, offset: 0, sortField: 'id', columns: ['label', 'emoji'] })
  const rows = [...first.items]
  while (rows.length < first.total && rows.length < TABLE_CAP) {
    const more = await listCollection({ path, limit: TABLE_PAGE, offset: rows.length, sortField: 'id', columns: ['label', 'emoji'] })
    if (!more.items.length) break
    rows.push(...more.items)
  }
  return asPeers(rows, labelField ?? first.schema?.labelField)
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

function missingPeerLabel(fieldKey: string) {
  return isParentRefField(fieldKey) ? '上级已移除' : '已移除'
}

function missingPeerTitle(fieldKey: string) {
  return isParentRefField(fieldKey) ? '上级页面已移入回收站或无权查看' : '关联记录已移入回收站或无权查看'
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

function readPeer(collectionPath: string, id: string, labelField?: string): Promise<RecordLinkPeer | null> {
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

function linkCollection(field: FieldSpec | undefined, fallback?: string) {
  const raw = typeof field?.collection === 'string' ? field.collection.trim() : ''
  return raw || fallback || ''
}

function collectionMarkIcon(path: string) {
  return path.replace(/\/+$/, '') === PAGES_COLLECTION_PATH ? 'document' : undefined
}

function PeerMark({ id, emoji, collectionPath }: { id: string; emoji?: string; collectionPath: string }) {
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

function jumpRecord(collectionPath: string | undefined, id: string, onOpen?: (id: string) => void) {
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
              title={missingPeerTitle(fieldKey)}
            >
              <span className="fsdb-ref-chip-title">{missingPeerLabel(fieldKey)}</span>
            </span>
          )
        }
        const label = (peer?.label ?? '').replace(/\s+/g, ' ').trim()
        return (
          <button
            key={id}
            type="button"
            className="fsdb-ref-chip"
            title={onOpen ? (label || '打开') : label ? `在右侧打开 ${label}` : '在右侧打开'}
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

export function RecordPickPanel({
  field,
  fieldKey,
  value,
  collectionPath,
  excludeId,
  labelField,
  seed,
  onChange,
  onPicked,
  onJump,
}: {
  field?: FieldSpec
  fieldKey: string
  value: unknown
  collectionPath: string
  excludeId?: string
  labelField?: string
  seed?: DbRecord[]
  onChange: (next: unknown) => void
  onPicked?: () => void
  onJump?: () => void
}) {
  const multiple = !isSingleRefField(field, fieldKey)
  const peerPath = linkCollection(field, collectionPath)
  const selected = recordLinkIds(field, value, fieldKey)
  const [query, setQuery] = useState('')
  const [peers, setPeers] = useState<RecordLinkPeer[]>(() => asPeers(seed ?? [], labelField))
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void loadTablePeers(peerPath, labelField)
      .then((rows) => {
        if (!cancelled) setPeers(rows)
      })
      .catch(() => {
        if (!cancelled) setPeers(asPeers(seed ?? [], labelField))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [peerPath, labelField])

  const byId = useMemo(() => new Map(peers.map((item) => [item.id, item])), [peers])
  const selectedKey = selected.join('\0')
  const [extra, setExtra] = useState<Record<string, RecordLinkPeer | null>>({})
  useEffect(() => {
    const missing = selected.filter((id) => !byId.has(id))
    if (!missing.length) {
      setExtra({})
      return
    }
    let cancelled = false
    void Promise.all(missing.map((id) => readPeer(peerPath, id, labelField))).then((rows) => {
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
  }, [byId, peerPath, labelField, selectedKey])
  const peerOf = (id: string): RecordLinkPeer | null | undefined => {
    const hit = byId.get(id)
    if (hit) return hit
    return Object.prototype.hasOwnProperty.call(extra, id) ? extra[id] : undefined
  }
  const titleOf = (id: string) => {
    const peer = peerOf(id)
    if (peer === null) return missingPeerLabel(fieldKey)
    const labeled = peer?.label
    return labeled && labeled.trim() ? labeled : ''
  }
  const q = query.trim().toLowerCase()
  const available = peers.filter(
    (item) =>
      item.id !== excludeId &&
      (!q || item.label.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)),
  )

  function commit(nextIds: string[]) {
    if (multiple) onChange(nextIds)
    else onChange(nextIds[0] ?? '')
  }

  function pick(id: string) {
    if (!id || id === excludeId) return
    if (multiple) {
      commit(selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id])
    } else {
      commit(id === selected[0] ? [] : [id])
      onPicked?.()
    }
    setQuery('')
  }

  function jump(id: string) {
    jumpRecord(peerPath, id)
    onJump?.()
  }

  return (
    <PickPanel
      className="fsdb-ref-pick"
      query={query}
      onQuery={setQuery}
      placeholder="搜索本表记录"
      onEnter={() => {
        if (available[0]) pick(available[0].id)
      }}
      picked={
        selected.length
          ? selected.map((id) => {
              const peer = peerOf(id)
              return (
                <div key={id} className="fsdb-ref-picked-row">
                  {peer === null ? (
                    <span
                      className="fsdb-ref-jump is-missing"
                      data-testid="fsdb-ref-missing"
                      title={missingPeerTitle(fieldKey)}
                    >
                      <span className="fsdb-ref-title">{missingPeerLabel(fieldKey)}</span>
                    </span>
                  ) : (
                    <button type="button" className="fsdb-ref-jump" onClick={() => jump(id)} title={titleOf(id) || '在右侧打开'}>
                      <PeerMark id={id} emoji={peer?.emoji} collectionPath={peerPath} />
                      <span className="fsdb-ref-title">{titleOf(id) || '…'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="fsdb-ref-x"
                    aria-label={`取消引用 ${titleOf(id) || '记录'}`}
                    onClick={() => commit(selected.filter((item) => item !== id))}
                  >
                    ×
                  </button>
                </div>
              )
            })
          : null
      }
      empty={
        loading ? (
          <div className="fsdb-person-loading">
            <ArrowPathIcon className="size-[14px] fsdb-spin" aria-hidden />
            加载本表…
          </div>
        ) : !available.length ? (
          <div className="fsdb-person-loading">本表没有可选项</div>
        ) : null
      }
    >
      {available.map((item) => (
        <PickOption
          key={item.id}
          className="fsdb-ref-row"
          selected={selected.includes(item.id)}
          title={item.label}
          onClick={() => pick(item.id)}
        >
          <PeerMark id={item.id} emoji={item.emoji} collectionPath={peerPath} />
          <span className="fsdb-ref-title">{item.label}</span>
        </PickOption>
      ))}
    </PickPanel>
  )
}
