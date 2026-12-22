import { memo } from 'react'
import { useI18n } from '@biu/public-i18n/react'
import {
  BellIcon,
  ChatBubbleLeftEllipsisIcon,
  ClockIcon,
  CpuChipIcon,
  CubeIcon,
  DocumentTextIcon,
  EyeIcon,
  PlusIcon,
  PuzzlePieceIcon,
  SparklesIcon,
  StarIcon,
  TableCellsIcon,
  TagIcon,
} from '@heroicons/react/16/solid'
import { RecordIconView } from '@biu/biu-ui'
import { formatRelativeTime } from '@biu/biu-ui/time-format'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { COLLECTION_STAR_VIEW_ID } from '../workbench-nav-rail.tsx'
import { RecentCardCover } from './visual-layers.tsx'
import type { FavoriteCard, RecentVisitCard, RecentVisitedCard } from './types.ts'

function renderRecentRecordFallbackIcon(collection: string) {
  switch (collection) {
    case '/pages':
      return <DocumentTextIcon className="size-4 shrink-0" />
    case '/tags':
      return <TagIcon className="size-4 shrink-0" />
    case '/plugins':
      return <PuzzlePieceIcon className="size-4 shrink-0" />
    case '/skills':
      return <SparklesIcon className="size-4 shrink-0" />
    case '/mcp':
      return <CpuChipIcon className="size-4 shrink-0" />
    case '/notices':
      return <BellIcon className="size-4 shrink-0" />
    case '/comments':
      return <ChatBubbleLeftEllipsisIcon className="size-4 shrink-0" />
    case '/editor-blocks':
      return <CubeIcon className="size-4 shrink-0" />
    default:
      return <TableCellsIcon className="size-4 shrink-0" />
  }
}

export const RecentVisitsWidget = memo(function RecentVisitsWidget({
  recentVisits,
  starredRecordKeys,
  pinnedAgentSet,
  onOpenCard,
  onToggleStar,
  onClear,
}: {
  recentVisits: RecentVisitCard[]
  starredRecordKeys: ReadonlySet<string>
  pinnedAgentSet: ReadonlySet<string>
  onOpenCard: (card: RecentVisitCard) => void
  onToggleStar: (card: RecentVisitCard) => void
  onClear: () => void
}) {
  const { t, locale } = useI18n('shell')
  return (
    <section
      className="workbench-home-section"
      aria-label={t('workbench.home.recentVisits')}
      data-testid="workbench-home-recent-visits-widget"
    >
      <div className="workbench-home-section-head">
        <span className="workbench-home-section-label">
          <EyeIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.recentVisits')}</span>
        </span>
        {recentVisits.length ? (
          <button
            type="button"
            className="workbench-home-subtle-btn"
            data-testid="workbench-home-recent-visits-widget-clear"
            onClick={onClear}
          >
            {t('workbench.home.clearRecentVisits')}
          </button>
        ) : null}
      </div>
      {recentVisits.length ? (
        <div className="workbench-home-recent-rail">
          {recentVisits.map((card) => {
            const isAgent = card.collection === '/agents'
            const coverKind: 'page' | 'record' | 'session' = isAgent ? 'session' : card.kind
            const kindLabel = card.kind === 'page' ? t('search.scope.page') : card.collectionLabel
            const timeText = card.visitedAt && locale ? formatRelativeTime(card.visitedAt) : ''
            const starred = isAgent
              ? pinnedAgentSet.has(card.recordId) || starredRecordKeys.has(`/agents\0${card.recordId}`)
              : starredRecordKeys.has(`${card.collection}\0${card.recordId}`)
            return (
              <div
                key={card.key}
                role="button"
                tabIndex={0}
                className="workbench-home-recent-card workbench-home-fav-card"
                data-testid={`workbench-home-visited-${card.kind}-${card.recordId}`}
                data-collection={card.collection}
                onClick={() => onOpenCard(card)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onOpenCard(card)
                  }
                }}
              >
                <RecentCardCover kind={coverKind} banner={card.banner} />
                <button
                  type="button"
                  className={`workbench-home-card-star${starred ? ' is-starred' : ''}`}
                  aria-pressed={starred}
                  title={starred ? t('workbench.home.unstar') : t('workbench.home.star')}
                  aria-label={
                    starred
                      ? t('workbench.home.unstarItem', { title: card.title })
                      : t('workbench.home.starItem', { title: card.title })
                  }
                  data-testid={`workbench-home-visited-star-${card.kind}-${card.recordId}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    onToggleStar(card)
                  }}
                >
                  <StarIcon className="size-3.5 shrink-0" />
                </button>
                <div className="workbench-home-recent-body">
                  <span className="workbench-home-recent-icon" aria-hidden>
                    {card.emoji ? (
                      <RecordIconView value={card.emoji} className="workbench-home-recent-emoji" />
                    ) : isAgent ? (
                      <SidebarMascot
                        size={20}
                        agentId={card.recordId}
                        identity={resolveSessionMascot(card.recordId, card.mascot)}
                        animate={false}
                        title=""
                      />
                    ) : (
                      renderRecentRecordFallbackIcon(card.collection)
                    )}
                  </span>
                  <span className="workbench-home-recent-title">{card.title}</span>
                  <span className="workbench-home-recent-meta">
                    {timeText ? `${kindLabel} · ${timeText}` : kindLabel}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <div className="workbench-home-fav-empty" data-testid="workbench-home-recent-visits-empty">
          <span>{t('workbench.home.recentVisitsEmpty')}</span>
        </div>
      )}
    </section>
  )
})

export const RecentlyVisitedWidget = memo(function RecentlyVisitedWidget({
  recentVisited,
  starredRecordKeys,
  starredViewKeys,
  pinnedAgentSet,
  creatingPage,
  onOpenCard,
  onToggleStar,
  onCreatePage,
}: {
  recentVisited: RecentVisitedCard[]
  starredRecordKeys: ReadonlySet<string>
  starredViewKeys: ReadonlySet<string>
  pinnedAgentSet: ReadonlySet<string>
  creatingPage: boolean
  onOpenCard: (card: RecentVisitedCard) => void
  onToggleStar: (card: RecentVisitedCard) => void
  onCreatePage: () => void
}) {
  const { t, locale } = useI18n('shell')
  return (
    <section
      className="workbench-home-section"
      aria-label={t('workbench.home.recentlyVisited')}
      data-testid="workbench-home-recent"
    >
      <div className="workbench-home-section-head">
        <span className="workbench-home-section-label">
          <ClockIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.recentlyVisited')}</span>
        </span>
      </div>
      <div className="workbench-home-recent-rail">
        {recentVisited.map((card) => {
          const kindLabel =
            card.kind === 'page'
              ? t('search.scope.page')
              : card.kind === 'record'
                ? card.collectionLabel
                : card.kind === 'view'
                  ? t('search.scope.view')
                  : t('search.scope.session')
          const timeText = card.updatedAt && locale ? formatRelativeTime(card.updatedAt) : ''
          const starred =
            card.kind === 'page'
              ? starredRecordKeys.has(`/pages\0${card.id}`)
              : card.kind === 'record'
                ? starredRecordKeys.has(`${card.collection}\0${card.id}`)
                : card.kind === 'view'
                  ? starredViewKeys.has(`${card.tablePath}\0${card.viewId}`)
                  : pinnedAgentSet.has(card.id) || starredRecordKeys.has(`/agents\0${card.id}`)
          return (
            <div
              key={card.key}
              role="button"
              tabIndex={0}
              className="workbench-home-recent-card workbench-home-fav-card"
              data-testid={`workbench-home-recent-${card.kind}-${card.id}`}
              data-collection={
                card.kind === 'page'
                  ? '/pages'
                  : card.kind === 'record'
                    ? card.collection
                    : undefined
              }
              onClick={() => onOpenCard(card)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onOpenCard(card)
                }
              }}
            >
              <RecentCardCover kind={card.kind} banner={card.banner} />
              <button
                type="button"
                className={`workbench-home-card-star${starred ? ' is-starred' : ''}`}
                aria-pressed={starred}
                title={starred ? t('workbench.home.unstar') : t('workbench.home.star')}
                aria-label={
                  starred
                    ? t('workbench.home.unstarItem', { title: card.title })
                    : t('workbench.home.starItem', { title: card.title })
                }
                data-testid={`workbench-home-recent-star-${card.kind}-${card.id}`}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggleStar(card)
                }}
              >
                <StarIcon className="size-3.5 shrink-0" />
              </button>
              <div className="workbench-home-recent-body">
                <span className="workbench-home-recent-icon" aria-hidden>
                  {card.kind === 'page' || card.kind === 'record' ? (
                    card.emoji ? (
                      <RecordIconView value={card.emoji} className="workbench-home-recent-emoji" />
                    ) : (
                      renderRecentRecordFallbackIcon(card.kind === 'page' ? '/pages' : card.collection)
                    )
                  ) : card.kind === 'view' ? (
                    <TableCellsIcon className="size-4 shrink-0" />
                  ) : (
                    <SidebarMascot
                      size={20}
                      agentId={card.id}
                      identity={resolveSessionMascot(card.id, card.mascot)}
                      animate={false}
                      title=""
                    />
                  )}
                </span>
                <span className="workbench-home-recent-title">{card.title}</span>
                <span className="workbench-home-recent-meta">
                  {timeText ? `${kindLabel} · ${timeText}` : kindLabel}
                </span>
              </div>
            </div>
          )
        })}
        <button
          type="button"
          className="workbench-home-recent-card is-new"
          disabled={creatingPage}
          onClick={onCreatePage}
        >
          <PlusIcon className="size-5 shrink-0" />
          <span>{t('workbench.home.newPage')}</span>
        </button>
      </div>
    </section>
  )
})

export const FavoritesWidget = memo(function FavoritesWidget({
  favoriteCards,
  onOpenCard,
  onUnstarCard,
}: {
  favoriteCards: FavoriteCard[]
  onOpenCard: (card: FavoriteCard) => void
  onUnstarCard: (card: FavoriteCard) => void
}) {
  const { t } = useI18n('shell')
  return (
    <section
      className="workbench-home-section"
      aria-label={t('workbench.home.myFavorites')}
      data-testid="workbench-home-favorites"
    >
      <div className="workbench-home-section-head">
        <span className="workbench-home-section-label">
          <StarIcon className="size-3.5 shrink-0 workbench-home-fav-head-star" />
          <span>{t('workbench.home.myFavorites')}</span>
          {favoriteCards.length ? (
            <span className="workbench-home-section-count">{favoriteCards.length}</span>
          ) : null}
        </span>
      </div>
      {favoriteCards.length ? (
        <div className="workbench-home-recent-rail">
          {favoriteCards.map((card) => {
            const coverKind: 'page' | 'view' | 'session' =
              card.kind === 'view'
                ? 'view'
                : card.kind === 'agent' || (card.kind === 'record' && card.path === '/agents')
                  ? 'session'
                  : 'page'
            const metaText =
              card.kind === 'record'
                ? card.collectionLabel
                : card.kind === 'view'
                  ? card.viewId === COLLECTION_STAR_VIEW_ID
                    ? t('workbench.home.directory')
                    : t('workbench.navRail.subView', { collection: card.collectionLabel })
                  : t('search.scope.session')
            return (
              <div
                key={card.key}
                role="button"
                tabIndex={0}
                className="workbench-home-recent-card workbench-home-fav-card"
                data-testid={
                  card.kind === 'record'
                    ? `workbench-home-fav-record-${card.recordId}`
                    : card.kind === 'view'
                      ? `workbench-home-fav-view-${card.viewId}`
                      : `workbench-home-fav-agent-${card.id}`
                }
                onClick={() => onOpenCard(card)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onOpenCard(card)
                  }
                }}
              >
                <RecentCardCover kind={coverKind} banner={card.banner} />
                <button
                  type="button"
                  className="workbench-home-fav-unstar"
                  title={t('workbench.home.unstar')}
                  aria-label={t('workbench.home.unstarItem', { title: card.title })}
                  onClick={(event) => {
                    event.stopPropagation()
                    onUnstarCard(card)
                  }}
                >
                  <StarIcon className="size-3.5 shrink-0" />
                </button>
                <div className="workbench-home-recent-body">
                  <span className="workbench-home-recent-icon" aria-hidden>
                    {card.kind === 'record' ? (
                      card.emoji ? (
                        <RecordIconView value={card.emoji} className="workbench-home-recent-emoji" />
                      ) : (
                        <DocumentTextIcon className="size-4 shrink-0" />
                      )
                    ) : card.kind === 'view' ? (
                      <TableCellsIcon className="size-4 shrink-0" />
                    ) : (
                      <SidebarMascot
                        size={20}
                        agentId={card.id}
                        identity={resolveSessionMascot(card.id, card.mascot)}
                        animate={false}
                        title=""
                      />
                    )}
                  </span>
                  <span className="workbench-home-recent-title">{card.title}</span>
                  <span className="workbench-home-recent-meta">{metaText}</span>
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <div className="workbench-home-fav-empty" data-testid="workbench-home-favorites-empty">
          <span>{t('workbench.home.favoritesEmpty')}</span>
        </div>
      )}
    </section>
  )
})
