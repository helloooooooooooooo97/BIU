import { useEffect, useMemo, useState } from 'react'
import { ArrowPathIcon } from '@heroicons/react/24/outline'
import { PickOption, PickPanel } from '@biu/biu-ui/db-search'
import { useT } from '@biu/public-i18n/react'
import type { DbRecord, FieldSpec } from '@biu/type-file-system'
import { listCollection } from './db-client.ts'
import { isSingleRefField, recordLinkIds } from './fields.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import {
  PeerMark,
  asPeers,
  jumpRecord,
  linkCollection,
  missingPeerLabel,
  missingPeerTitle,
  readPeer,
  type RecordLinkPeer,
} from './record-link-cell.tsx'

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
  const t = useT(FS_NAMESPACE)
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
    if (peer === null) return missingPeerLabel(fieldKey, t)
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
      placeholder={t('record.pick.searchPlaceholder')}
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
                      title={missingPeerTitle(fieldKey, t)}
                    >
                      <span className="fsdb-ref-title">{missingPeerLabel(fieldKey, t)}</span>
                    </span>
                  ) : (
                    <button type="button" className="fsdb-ref-jump" onClick={() => jump(id)} title={titleOf(id) || t('record.link.openRight')}>
                      <PeerMark id={id} emoji={peer?.emoji} collectionPath={peerPath} />
                      <span className="fsdb-ref-title">{titleOf(id) || '…'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="fsdb-ref-x"
                    aria-label={t('record.pick.removeAria', { label: titleOf(id) || t('record.pick.recordFallback') })}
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
            {t('record.pick.loading')}
          </div>
        ) : !available.length ? (
          <div className="fsdb-person-loading">{t('record.pick.empty')}</div>
        ) : null
      }
    >
      {available.map((item) => (
        <PickOption
          key={item.id}
          value={item.id}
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
