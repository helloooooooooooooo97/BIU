import { useEffect, useState } from 'react'
import { AtSymbolIcon, ChevronRightIcon, LinkIcon } from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import {
  BacklinksMentionsList,
  BacklinksRelationsList,
  useRecordBacklinks,
} from './backlinks-panel.tsx'
import { PAGES_COLLECTION_PATH } from './database-path.ts'
import { FS_NAMESPACE } from './locales/index.ts'

type PageBacklinksTab = 'mentions' | 'relations'

export function PageBacklinksBoard({
  record,
  openRecord,
}: {
  record: { id: string }
  openRecord?: (recordId: string, collection?: string) => void
}) {
  const t = useT(FS_NAMESPACE)
  const pageId = String(record.id ?? '').trim()
  const backlinks = useRecordBacklinks(pageId ? `${PAGES_COLLECTION_PATH}/${pageId}` : null)
  const [expanded, setExpanded] = useState(false)
  const [selectedTab, setSelectedTab] = useState<PageBacklinksTab>('mentions')

  useEffect(() => {
    setExpanded(false)
    setSelectedTab('mentions')
  }, [pageId])

  if (!pageId || backlinks.counts.total === 0) return null

  const hasMentions = backlinks.counts.mentions > 0
  const hasRelations = backlinks.counts.relations > 0
  const activeTab: PageBacklinksTab =
    selectedTab === 'relations' && hasRelations
      ? 'relations'
      : selectedTab === 'mentions' && hasMentions
        ? 'mentions'
        : hasMentions
          ? 'mentions'
          : 'relations'

  const handleTabClick = (next: PageBacklinksTab) => {
    if (expanded && activeTab === next) {
      setExpanded(false)
      return
    }
    setSelectedTab(next)
    setExpanded(true)
  }

  return (
    <div
      className={`fsdb-tag-collect is-backlinks-board${expanded ? '' : ' is-collapsed'}`}
      data-testid="fsdb-page-backlinks"
      data-collapsed={expanded ? 'false' : 'true'}
    >
      <div className="fsdb-tag-board-tabs-wrap">
        <div className="fsdb-tag-board-tabs" role="tablist" aria-label={t('backlinks.tabsAria')}>
          <button
            type="button"
            className={`fsdb-tag-board-toggle${expanded ? ' is-open' : ''}`}
            aria-expanded={expanded}
            aria-label={expanded ? t('backlinks.collapseAria') : t('backlinks.expandAria')}
            title={expanded ? t('backlinks.collapseAria') : t('backlinks.expandAria')}
            data-testid="fsdb-page-backlinks-toggle"
            onClick={() => setExpanded((prev) => !prev)}
          >
            <ChevronRightIcon aria-hidden className="size-3.5" />
          </button>
          {hasMentions ? (
            <button
              type="button"
              role="tab"
              id="fsdb-page-tab-mentions"
              aria-selected={expanded && activeTab === 'mentions'}
              aria-controls="fsdb-page-panel-mentions"
              className={`fsdb-tag-board-tab${expanded && activeTab === 'mentions' ? ' is-on' : ''}`}
              data-testid="fsdb-page-tab-mentions"
              onClick={() => handleTabClick('mentions')}
            >
              <AtSymbolIcon aria-hidden className="size-3.5" />
              <span>{t('backlinks.tabMentions')}</span>
              <span className="fsdb-tag-board-tab-count">{backlinks.counts.mentions}</span>
            </button>
          ) : null}
          {hasRelations ? (
            <button
              type="button"
              role="tab"
              id="fsdb-page-tab-relations"
              aria-selected={expanded && activeTab === 'relations'}
              aria-controls="fsdb-page-panel-relations"
              className={`fsdb-tag-board-tab${expanded && activeTab === 'relations' ? ' is-on' : ''}`}
              data-testid="fsdb-page-tab-relations"
              onClick={() => handleTabClick('relations')}
            >
              <LinkIcon aria-hidden className="size-3.5" />
              <span>{t('backlinks.tabRelations')}</span>
              <span className="fsdb-tag-board-tab-count">{backlinks.counts.relations}</span>
            </button>
          ) : null}
        </div>
      </div>

      {expanded ? (
        activeTab === 'mentions' ? (
          <div
            id="fsdb-page-panel-mentions"
            role="tabpanel"
            aria-labelledby="fsdb-page-tab-mentions"
            className="fsdb-tag-board-panel is-backlinks"
            data-testid="fsdb-page-panel-mentions"
          >
            <div className="fsdb-tag-board-tabs-wrap">
              <BacklinksMentionsList
                items={backlinks.mentions}
                highlightId={`page/${pageId}`}
                loading={backlinks.loading}
                onOpenRecord={openRecord}
              />
            </div>
          </div>
        ) : (
          <div
            id="fsdb-page-panel-relations"
            role="tabpanel"
            aria-labelledby="fsdb-page-tab-relations"
            className="fsdb-tag-board-panel is-backlinks"
            data-testid="fsdb-page-panel-relations"
          >
            <div className="fsdb-tag-board-tabs-wrap">
              <BacklinksRelationsList
                items={backlinks.relations}
                loading={backlinks.loading}
                onOpenRecord={openRecord}
              />
            </div>
          </div>
        )
      ) : null}
    </div>
  )
}
