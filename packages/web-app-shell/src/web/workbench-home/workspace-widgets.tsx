import { memo, startTransition, useMemo, useState, type CSSProperties, type MouseEvent } from 'react'
import { useI18n } from '@biu/public-i18n/react'
import {
  BellIcon,
  DocumentTextIcon,
  PlusIcon,
  SparklesIcon,
  Squares2X2Icon,
  TableCellsIcon,
} from '@heroicons/react/16/solid'
import { RecordIconView } from '@biu/biu-ui'
import { emitAppEvent } from '@biu/web-client/app-events'
import { formatRelativeTime } from '@biu/biu-ui/time-format'
import { formatUnreadNoticeBadge } from '../notice-open.ts'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { localizeSessionMascotTitle } from '@biu/types/session'
import { localizeBuiltinViewTitle } from '../inspector-panels.ts'
import type { SessionHint } from '../shell-search.tsx'
import type { WorkbenchTabMeta } from '../workbench-stage-pane.tsx'
import type { OfferGroup, RecentNoticeRow, RecentPageRow, RecentViewRow } from './types.ts'

export const QuickAccessWidget = memo(function QuickAccessWidget({
  groupedOffers,
  onOpenOffer,
  onOpenDirectoryClick,
}: {
  groupedOffers: OfferGroup[]
  onOpenOffer: (item: WorkbenchTabMeta, opts?: { newTab?: boolean; split?: 'right' }) => void
  onOpenDirectoryClick: (event: MouseEvent) => void
}) {
  const { t } = useI18n('shell')
  return (
    <section className="workbench-home-section" aria-label={t('workbench.home.quickShortcuts')}>
      <div className="workbench-home-section-head">
        <span className="workbench-home-section-label">
          <Squares2X2Icon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.quickShortcuts')}</span>
        </span>
        <button
          type="button"
          className="workbench-home-subtle-btn"
          title={t('workbench.home.tableDirectoryTitle')}
          data-testid="workbench-home-view-table"
          onClick={onOpenDirectoryClick}
        >
          <TableCellsIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.tableDirectory')}</span>
        </button>
      </div>
      <div className="workbench-home-shortcut-groups" data-testid="workbench-home-grid">
        <div className="workbench-home-shortcut-groups-row">
          {groupedOffers.map((group) => {
            const cols = Math.max(2, Math.min(4, Math.ceil(group.offers.length / 2)))
            return (
              <div
                key={group.id}
                className="workbench-home-shortcut-group"
                data-group-tone={group.tone}
                style={{ '--quick-group-cols': cols } as CSSProperties}
              >
                <div className="workbench-home-shortcut-group-head">
                  <span className="workbench-home-shortcut-group-title">
                    <span className={`workbench-home-shortcut-group-dot is-tone-${group.tone}`} aria-hidden />
                    <span>{group.label}</span>
                  </span>
                  <span className="workbench-home-shortcut-group-count">{group.offers.length}</span>
                </div>
                <div className="workbench-home-shortcuts">
                  {group.offers.map((offer) => {
                    const Icon = offer.item.Icon ?? Squares2X2Icon
                    return (
                      <div
                        key={offer.item.id}
                        className={`workbench-home-shortcut is-tone-${offer.groupTone}`}
                        role="button"
                        tabIndex={0}
                        title={offer.description}
                        data-testid={`inspector-empty-${offer.item.id}`}
                        data-collection-path={offer.path}
                        onClick={(event) =>
                          onOpenOffer(offer.item, event.metaKey || event.ctrlKey ? { newTab: true } : undefined)
                        }
                        onAuxClick={(event) => {
                          if (event.button === 1) {
                            event.preventDefault()
                            onOpenOffer(offer.item, { newTab: true })
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            onOpenOffer(
                              offer.item,
                              event.metaKey || event.ctrlKey ? { newTab: true } : undefined,
                            )
                          }
                        }}
                      >
                        <span className={`workbench-home-shortcut-icon is-tone-${offer.groupTone}`} aria-hidden>
                          <Icon className="size-3.5 shrink-0" />
                        </span>
                        <span className="workbench-home-shortcut-label">{offer.item.label}</span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
})

export const RecentPagesWidget = memo(function RecentPagesWidget({
  recentPages,
  creatingPage,
  onCreatePage,
  onOpenCollection,
}: {
  recentPages: RecentPageRow[]
  creatingPage: boolean
  onCreatePage: () => void
  onOpenCollection: (path: string) => void
}) {
  const { t, locale } = useI18n('shell')
  return (
    <div className="workbench-home-widget" data-testid="workbench-home-pages-widget">
      <div className="workbench-home-widget-head">
        <span className="workbench-home-section-label">
          <DocumentTextIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.recentPages')}</span>
        </span>
        <div className="workbench-home-widget-actions">
          <button
            type="button"
            className="workbench-home-subtle-btn"
            disabled={creatingPage}
            onClick={onCreatePage}
          >
            <PlusIcon className="size-3.5 shrink-0" />
            <span>{t('workbench.home.new')}</span>
          </button>
          <button
            type="button"
            className="workbench-home-subtle-btn"
            onClick={() => onOpenCollection('/pages')}
          >
            {t('workbench.home.all')}
          </button>
        </div>
      </div>
      <div className="workbench-home-widget-list">
        {recentPages.length ? (
          recentPages.slice(0, 5).map((page) => (
            <button
              key={page.id}
              type="button"
              className="workbench-home-widget-row"
              onClick={() =>
                emitAppEvent('biu:inspector-reveal', {
                  collection: '/pages',
                  recordId: page.id,
                  unique: true,
                })
              }
            >
              <span className="workbench-home-widget-row-icon" aria-hidden>
                {page.emoji ? (
                  <RecordIconView value={page.emoji} className="fsdb-record-emoji" />
                ) : (
                  <DocumentTextIcon className="size-4 shrink-0" />
                )}
              </span>
              <span className="workbench-home-widget-row-title">
                {page.title === '未命名页面' ? t('workbench.home.unnamedPage') : page.title}
              </span>
              {page.updatedAt && locale ? (
                <span className="workbench-home-widget-row-time">
                  {formatRelativeTime(page.updatedAt)}
                </span>
              ) : null}
            </button>
          ))
        ) : (
          <div className="workbench-home-widget-empty">
            <span>{t('workbench.home.noRecentPages')}</span>
            <button
              type="button"
              className="workbench-home-subtle-btn"
              disabled={creatingPage}
              onClick={onCreatePage}
            >
              {t('workbench.home.createFirstPage')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
})

/**
 * 局部持有通知/视图切换状态的活动小组件：点击 Tab 不再触发整个首页重渲染。
 */
export const ActivityWidget = memo(function ActivityWidget({
  recentNotices,
  unreadNoticeCount,
  recentViews,
  onOpenNotice,
  onOpenCollection,
}: {
  recentNotices: RecentNoticeRow[]
  unreadNoticeCount?: number
  recentViews: RecentViewRow[]
  onOpenNotice: (notice: RecentNoticeRow) => void
  onOpenCollection: (path: string) => void
}) {
  const { t, locale } = useI18n('shell')
  const [rightCardTab, setRightCardTab] = useState<'notices' | 'views'>('notices')
  const resolvedUnreadNoticeCount = useMemo(
    () =>
      typeof unreadNoticeCount === 'number' && Number.isFinite(unreadNoticeCount)
        ? Math.max(0, Math.floor(unreadNoticeCount))
        : recentNotices.filter((item) => !item.read).length,
    [recentNotices, unreadNoticeCount],
  )
  const unreadBadge = formatUnreadNoticeBadge(resolvedUnreadNoticeCount)
  const effectiveRightTab =
    rightCardTab === 'notices' && !recentNotices.length && recentViews.length ? 'views' : rightCardTab

  return (
    <div className="workbench-home-widget" data-testid="workbench-home-activity-widget">
      <div className="workbench-home-widget-head">
        <div className="workbench-home-widget-tabs" role="tablist" aria-label={t('workbench.home.activityTabsAria')}>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveRightTab === 'notices'}
            className={`workbench-home-widget-tab${effectiveRightTab === 'notices' ? ' is-active' : ''}`}
            onClick={() => startTransition(() => setRightCardTab('notices'))}
          >
            <BellIcon className="size-3.5 shrink-0" />
            <span>{t('workbench.home.notices')}</span>
            {unreadBadge ? (
              <span
                className="workbench-home-unread-dot"
                data-testid="workbench-home-unread-badge"
                aria-label={t('workbench.home.unreadCount', { count: resolvedUnreadNoticeCount })}
              >
                {unreadBadge}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveRightTab === 'views'}
            className={`workbench-home-widget-tab${effectiveRightTab === 'views' ? ' is-active' : ''}`}
            onClick={() => startTransition(() => setRightCardTab('views'))}
          >
            <TableCellsIcon className="size-3.5 shrink-0" />
            <span>{t('workbench.home.views')}</span>
          </button>
        </div>
        <button
          type="button"
          className="workbench-home-subtle-btn"
          onClick={() => onOpenCollection(effectiveRightTab === 'notices' ? '/notices' : '/views')}
        >
          {t('workbench.home.all')}
        </button>
      </div>
      <div className="workbench-home-widget-list">
        {effectiveRightTab === 'notices' ? (
          recentNotices.length ? (
            recentNotices.slice(0, 5).map((notice) => (
              <button
                key={notice.id}
                type="button"
                className="workbench-home-widget-row"
                onClick={() => onOpenNotice(notice)}
              >
                <span
                  className={`workbench-home-notice-dot${notice.read ? '' : ' is-unread'}`}
                  aria-hidden
                />
                <span className="workbench-home-widget-row-title">{notice.title}</span>
                {notice.updatedAt && locale ? (
                  <span className="workbench-home-widget-row-time">
                    {formatRelativeTime(notice.updatedAt)}
                  </span>
                ) : null}
              </button>
            ))
          ) : (
            <div className="workbench-home-widget-empty">
              <span>{t('workbench.home.noNotices')}</span>
            </div>
          )
        ) : recentViews.length ? (
          recentViews.slice(0, 5).map((view) => (
            <button
              key={view.id}
              type="button"
              className="workbench-home-widget-row"
              onClick={() =>
                emitAppEvent('biu:inspector-reveal', {
                  collection: view.tablePath,
                  viewId: view.viewId,
                  unique: true,
                })
              }
            >
              <span className="workbench-home-widget-row-icon" aria-hidden>
                <TableCellsIcon className="size-4 shrink-0" />
              </span>
              <span className="workbench-home-widget-row-title">
                {localizeBuiltinViewTitle(view.title, view.tablePath, view.viewId, locale)}
              </span>
              {view.updatedAt && locale ? (
                <span className="workbench-home-widget-row-time">
                  {formatRelativeTime(view.updatedAt)}
                </span>
              ) : null}
            </button>
          ))
        ) : (
          <div className="workbench-home-widget-empty">
            <span>{t('workbench.home.noViews')}</span>
          </div>
        )}
      </div>
    </div>
  )
})

export const ActiveAgentsWidget = memo(function ActiveAgentsWidget({
  sessions,
  onOpenCollection,
}: {
  sessions: SessionHint[]
  onOpenCollection: (path: string) => void
}) {
  const { t, locale } = useI18n('shell')
  return (
    <div className="workbench-home-widget" data-testid="workbench-home-agents-widget">
      <div className="workbench-home-widget-head">
        <span className="workbench-home-section-label">
          <SparklesIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.widgets.activeAgentsTitle')}</span>
        </span>
        <button
          type="button"
          className="workbench-home-subtle-btn"
          onClick={() => onOpenCollection('/agents')}
        >
          {t('workbench.home.all')}
        </button>
      </div>
      <div className="workbench-home-widget-list">
        {sessions.length ? (
          sessions.slice(0, 5).map((session) => {
            const title =
              localizeSessionMascotTitle(session.title, session.mascot, locale) ||
              session.title ||
              session.id
            return (
              <button
                key={session.id}
                type="button"
                className="workbench-home-widget-row"
                onClick={() => {
                  emitAppEvent('biu:inspector-reveal', {
                    collection: '/agents',
                    recordId: session.id,
                    unique: true,
                  })
                }}
              >
                <span className="workbench-home-widget-row-icon" aria-hidden>
                  <SidebarMascot
                    size={16}
                    agentId={session.id}
                    identity={resolveSessionMascot(session.id, session.mascot)}
                    animate={false}
                    title=""
                  />
                </span>
                <span className="workbench-home-widget-row-title">{title}</span>
                {session.updatedAt && locale ? (
                  <span className="workbench-home-widget-row-time">
                    {formatRelativeTime(session.updatedAt)}
                  </span>
                ) : null}
              </button>
            )
          })
        ) : (
          <div className="workbench-home-widget-empty">
            <span>{t('workbench.home.widgets.noAgents')}</span>
          </div>
        )}
      </div>
    </div>
  )
})
