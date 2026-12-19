import { useEffect, useMemo, useState } from 'react'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema, type DbRecord } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import type { TranslateFn } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { renderMentionSnippetNodes } from './backlinks-panel.tsx'
import { CollectionBrowser } from './browser.tsx'
import { TAGS_COLLECTION_PATH } from './database-path.ts'
import type { BacklinkMentionItem } from './db-client.ts'
import { FS_NAMESPACE, fsT } from './locales/index.ts'
import type { SavedView } from './saved-view.ts'
import type { StaticCollectionSource } from './static-collection.ts'

function pageBucketKey(item: BacklinkMentionItem): string {
  return `${item.sourceCollection}/${item.sourceId}`
}

function pageBucketLabel(item: BacklinkMentionItem): string {
  const title = item.sourceTitle || item.sourceId
  return item.sourceEmoji ? `${item.sourceEmoji} ${title}` : title
}

function buildTagMentionsSchema(
  items: BacklinkMentionItem[],
  t: TranslateFn,
): CollectionSchema {
  const pageEnum: string[] = []
  const pageEnumLabels: Record<string, string> = {}
  const sourceEnum: string[] = []
  for (const item of items) {
    const key = pageBucketKey(item)
    if (!(key in pageEnumLabels)) {
      pageEnum.push(key)
      pageEnumLabels[key] = pageBucketLabel(item)
    }
    const sourceLabel = item.sourceCollectionLabel || item.sourceCollection
    if (sourceLabel && !sourceEnum.includes(sourceLabel)) {
      sourceEnum.push(sourceLabel)
    }
  }
  return {
    labelField: 'title',
    columns: ['title', 'source', 'updatedAt'],
    records: {
      create: false,
      update: false,
      delete: false,
      share: false,
      batchPermissions: false,
    },
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: {
        type: 'string',
        label: t('tag.mentions.col.snippet'),
        writable: false,
        sortable: true,
      },
      page: {
        type: 'select',
        label: t('tag.mentions.col.page'),
        writable: false,
        sortable: true,
        enum: pageEnum,
        enumLabels: pageEnumLabels,
      },
      source: {
        type: 'select',
        label: t('tag.mentions.col.source'),
        writable: false,
        sortable: true,
        enum: sourceEnum,
      },
      updatedAt: {
        type: 'datetime',
        label: t('tag.mentions.col.updatedAt'),
        writable: false,
        sortable: true,
      },
    },
  }
}

function buildDefaultTagMentionsViews(title: string, t: TranslateFn = fsT): SavedView[] {
  return [
    {
      id: 'by-page',
      name: title || t('tag.collect.tabMentions'),
      mode: 'table',
      sortField: 'updatedAt',
      sortDir: 'desc',
      sorts: [{ id: 'updated-desc', field: 'updatedAt', dir: 'desc' }],
      filters: {},
      columns: ['title', 'source', 'updatedAt'],
      groupBy: 'page',
      wrap: true,
    },
  ]
}

function flattenMentionsToRecords(items: BacklinkMentionItem[]): Array<DbRecord & { path?: string }> {
  const rows: Array<DbRecord & { path?: string }> = []
  for (const item of items) {
    const key = pageBucketKey(item)
    const sourceLabel = item.sourceCollectionLabel || item.sourceCollection
    const snippets = item.snippets.length ? item.snippets : [{ blockId: '0', text: item.sourceTitle }]
    for (let idx = 0; idx < snippets.length; idx += 1) {
      const snippet = snippets[idx]!
      rows.push({
        id: `${key}#${snippet.blockId || idx}-${idx}`,
        title: snippet.text,
        page: key,
        source: sourceLabel,
        updatedAt: item.updatedAt,
        sourceId: item.sourceId,
        sourceCollection: item.sourceCollection,
        sourceTitle: item.sourceTitle,
      })
    }
  }
  return rows
}

export function TagMentionsTable({
  tagId,
  tagTitle,
  items,
  highlightId,
  onOpenRecord,
}: {
  tagId: string
  tagTitle: string
  items: BacklinkMentionItem[]
  highlightId?: string
  onOpenRecord?: (recordId: string, collection?: string) => void
}) {
  const t = useT(FS_NAMESPACE)
  const [viewState, setViewState] = useState<{ views: SavedView[]; activeViewId: string }>(() => {
    const defaults = buildDefaultTagMentionsViews(tagTitle, t)
    return { views: defaults, activeViewId: defaults[0]!.id }
  })

  useEffect(() => {
    const defaults = buildDefaultTagMentionsViews(tagTitle, t)
    setViewState({ views: defaults, activeViewId: defaults[0]!.id })
  }, [tagId, tagTitle, t])

  const staticSource = useMemo<StaticCollectionSource>(() => {
    const schema = buildTagMentionsSchema(items, t)
    return {
      stat: { schema },
      items: flattenMentionsToRecords(items),
    }
  }, [items, t])

  const chrome = useMemo<CollectionChrome>(
    () => ({
      Title: ({ label }) => (
        <span className="fsdb-tag-mention-cell">
          {renderMentionSnippetNodes(label, highlightId)}
        </span>
      ),
      openRow: (row) => {
        const sourceId = String(row.sourceId ?? '').trim()
        const sourceCollection = String(row.sourceCollection ?? '').trim() || undefined
        if (!sourceId) return false
        return { kind: 'record' as const, recordId: sourceId, collection: sourceCollection }
      },
    }),
    [highlightId],
  )

  const externalViews = useMemo(
    () => ({
      views: viewState.views,
      activeViewId: viewState.activeViewId,
      onChange: (nextViews: SavedView[], nextActiveId: string) => {
        setViewState({ views: nextViews, activeViewId: nextActiveId })
      },
    }),
    [viewState],
  )

  return (
    <div className="fsdb-tag-fields-browser" data-testid="fsdb-tag-mentions-panel">
      <CollectionBrowser
        embed
        sheet
        openOnRowClick
        collectionPath={`${TAGS_COLLECTION_PATH}/${tagId}/mentions`}
        title={tagTitle || t('tag.collect.tabMentions')}
        blurb=""
        chrome={chrome}
        staticSource={staticSource}
        externalViews={externalViews}
        onOpenRecord={(recordId, _viewId, collection) => onOpenRecord?.(recordId, collection)}
        onOpenRow={(row) => {
          const sourceId = String(row.sourceId ?? '').trim()
          const sourceCollection = String(row.sourceCollection ?? '').trim() || undefined
          if (sourceId) onOpenRecord?.(sourceId, sourceCollection)
          return true
        }}
      />
    </div>
  )
}
