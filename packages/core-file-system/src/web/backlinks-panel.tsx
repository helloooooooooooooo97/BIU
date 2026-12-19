import { useEffect, useState, type ReactNode } from 'react'
import { DocumentTextIcon, LinkIcon, TagIcon } from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import { listMentionRefs } from '../mention-markup.ts'
import { TAGS_COLLECTION_PATH } from '../paths.ts'
import {
  isAbortError,
  loadRecordBacklinks,
  type BacklinkMentionItem,
  type BacklinkRelationItem,
  type RecordBacklinksResult,
} from './db-client.ts'
import { FSDB_CHANGE_EVENT, onFsdbEvent } from './fsdb-events.ts'
import { FS_NAMESPACE } from './locales/index.ts'

const EMPTY_COUNTS = { mentions: 0, relations: 0, total: 0 }

export function useRecordBacklinks(path: string | null) {
  const [data, setData] = useState<RecordBacklinksResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)

  useEffect(() => {
    if (!path) {
      setData(null)
      setLoading(false)
      return
    }
    let alive = true
    const ac = new AbortController()
    setLoading(true)
    void loadRecordBacklinks(path, { signal: ac.signal })
      .then((res) => {
        if (!alive) return
        setData(res)
        setLoading(false)
      })
      .catch((error) => {
        if (!alive || isAbortError(error)) return
        setLoading(false)
      })
    return () => {
      alive = false
      ac.abort()
    }
  }, [path, reloadTick])

  useEffect(() => {
    if (!path) return
    let timer = 0
    const off = onFsdbEvent(FSDB_CHANGE_EVENT, () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        setReloadTick((prev) => prev + 1)
      }, 180)
    })
    return () => {
      window.clearTimeout(timer)
      off()
    }
  }, [path])

  return {
    mentions: data?.mentions ?? [],
    relations: data?.relations ?? [],
    counts: data?.counts ?? EMPTY_COUNTS,
    loading,
  }
}

export function renderMentionSnippetNodes(text: string, highlightId?: string): ReactNode[] {
  const refs = listMentionRefs(text)
  if (!refs.length) return [text]
  const nodes: ReactNode[] = []
  let cursor = 0
  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i]!
    if (ref.start > cursor) {
      nodes.push(text.slice(cursor, ref.start))
    }
    const isTarget = Boolean(highlightId && ref.id === highlightId)
    const display = ref.label || ref.recordId
    nodes.push(
      <span
        key={`${ref.id}-${ref.start}-${i}`}
        className={`fsdb-backlink-chip${isTarget ? ' is-target' : ''}`}
      >
        @{display}
      </span>,
    )
    cursor = ref.end
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor))
  }
  return nodes
}

function SourceGlyph({ collection, emoji }: { collection: string; emoji?: string }) {
  if (emoji) {
    return (
      <span className="fsdb-backlink-emoji" aria-hidden>
        {emoji}
      </span>
    )
  }
  if (collection === TAGS_COLLECTION_PATH) {
    return <TagIcon aria-hidden className="fsdb-backlink-icon" />
  }
  return <DocumentTextIcon aria-hidden className="fsdb-backlink-icon" />
}

export function BacklinksMentionsList({
  items,
  highlightId,
  loading,
  onOpenRecord,
}: {
  items: BacklinkMentionItem[]
  highlightId?: string
  loading?: boolean
  onOpenRecord?: (recordId: string, collection?: string) => void
}) {
  const t = useT(FS_NAMESPACE)

  if (!items.length) {
    return (
      <div className="fsdb-backlink-empty" data-testid="fsdb-backlinks-mentions-empty">
        {loading ? t('backlinks.loading') : t('backlinks.emptyMentions')}
      </div>
    )
  }

  return (
    <div className="fsdb-backlink-list" role="list" data-testid="fsdb-backlinks-mentions-list">
      {items.map((item) => (
        <div
          key={`${item.sourceCollection}/${item.sourceId}`}
          className="fsdb-backlink-card"
          role="listitem"
        >
          <button
            type="button"
            className="fsdb-backlink-card-head"
            onClick={() => onOpenRecord?.(item.sourceId, item.sourceCollection)}
          >
            <span className="fsdb-backlink-card-title-wrap">
              <SourceGlyph collection={item.sourceCollection} emoji={item.sourceEmoji} />
              <span className="fsdb-backlink-card-title">{item.sourceTitle}</span>
              <span className="fsdb-backlink-source-badge">{item.sourceCollectionLabel}</span>
            </span>
          </button>
          {item.snippets.length > 0 ? (
            <div className="fsdb-backlink-snippets">
              {item.snippets.map((snippet, idx) => (
                <button
                  key={`${snippet.blockId || idx}-${idx}`}
                  type="button"
                  className="fsdb-backlink-snippet"
                  onClick={() => onOpenRecord?.(item.sourceId, item.sourceCollection)}
                >
                  {renderMentionSnippetNodes(snippet.text, highlightId)}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  )
}

export function BacklinksRelationsList({
  items,
  loading,
  onOpenRecord,
}: {
  items: BacklinkRelationItem[]
  loading?: boolean
  onOpenRecord?: (recordId: string, collection?: string) => void
}) {
  const t = useT(FS_NAMESPACE)

  if (!items.length) {
    return (
      <div className="fsdb-backlink-empty" data-testid="fsdb-backlinks-relations-empty">
        {loading ? t('backlinks.loading') : t('backlinks.emptyRelations')}
      </div>
    )
  }

  return (
    <div className="fsdb-backlink-rel-list" role="list" data-testid="fsdb-backlinks-relations-list">
      {items.map((item) => {
        const fieldDisplay = item.tagLabel ? `${item.tagLabel} · ${item.fieldLabel}` : item.fieldLabel
        return (
          <button
            key={`${item.sourceCollection}/${item.sourceId}/${item.fieldKey}`}
            type="button"
            role="listitem"
            className="fsdb-backlink-rel-row"
            onClick={() => onOpenRecord?.(item.sourceId, item.sourceCollection)}
          >
            <span className="fsdb-backlink-card-title-wrap">
              <SourceGlyph collection={item.sourceCollection} emoji={item.sourceEmoji} />
              <span className="fsdb-backlink-card-title">{item.sourceTitle}</span>
              <span className="fsdb-backlink-source-badge">{item.sourceCollectionLabel}</span>
            </span>
            <span className="fsdb-backlink-rel-via">
              <LinkIcon aria-hidden className="size-3" />
              <span>{t('backlinks.viaField', { field: fieldDisplay })}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
