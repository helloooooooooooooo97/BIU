import { useEffect, useMemo, useState } from 'react'
import type { TranslateFn } from '@biu/public-i18n'
import { useLocale, useT } from '@biu/public-i18n/react'
import type { DbRecord } from '@biu/type-file-system'
import { readJson } from './db-client.ts'
import { FS_NAMESPACE, fsT } from './locales/index.ts'
import { localizedRoleActionLabel } from './share-controls.tsx'

type ActivityCategory = 'data' | 'access' | 'member' | 'session' | 'automation'

type MemberActivityPayload = {
  member: {
    id: string
    name: string
    displayName: string
    email: string
    role: string
    memberKind: 'member' | 'external' | 'guest'
    status: 'online' | 'active' | 'expired'
    joinedAt: number
    lastActiveAt: number
  }
  stats: {
    totalEvents: number
    activeDays: number
    currentStreak: number
    last30Days: number
    byCategory: Record<ActivityCategory, number>
    byVia: { user: number; agent: number; mcp: number }
  }
  heatmap: Array<{ date: string; count: number; level: 0 | 1 | 2 | 3 | 4 }>
  recent: Array<{
    id: number
    via: 'user' | 'agent' | 'mcp'
    category: ActivityCategory
    action: string
    collection: string
    recordId: string
    recordTitle: string
    detail: string
    count: number
    createdAt: number
    updatedAt: number
  }>
  grants: {
    records: Array<{ collection: string; recordId: string; role: string; title?: string; collectionLabel?: string }>
    views: Array<{ collection: string; viewId: string; role: string; viewName?: string; collectionLabel?: string }>
  }
}

function getCategoryTabs(t: TranslateFn): Array<{ key: 'all' | ActivityCategory; label: string }> {
  return [
    { key: 'all', label: t('member.activity.tabAll') },
    { key: 'data', label: t('member.activity.tabData') },
    { key: 'access', label: t('member.activity.tabAccess') },
    { key: 'automation', label: t('member.activity.tabAutomation') },
    { key: 'member', label: t('member.activity.tabMember') },
  ]
}

function formatDayKey(ts: number) {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function formatDayHeading(dayKey: string, t: TranslateFn) {
  const today = formatDayKey(Date.now())
  const yesterday = formatDayKey(Date.now() - 24 * 60 * 60 * 1000)
  if (dayKey === today) return t('member.activity.today')
  if (dayKey === yesterday) return t('member.activity.yesterday')
  return dayKey
}

function formatTime(ts: number) {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function actionVerb(action: string, detail: string, t: TranslateFn) {
  switch (action) {
    case 'record.create':
      return t('member.activity.verbCreate')
    case 'record.update':
      return t('member.activity.verbUpdate')
    case 'record.delete':
      return detail || t('member.activity.verbDelete')
    case 'record.restore':
      return t('member.activity.verbRestore')
    case 'access.grant':
      return t('member.activity.verbAccessGrant')
    case 'access.revoke':
      return t('member.activity.verbAccessRevoke')
    case 'access.inherit':
      return detail || t('member.activity.verbAccessInherit')
    case 'access.view_grant':
      return t('member.activity.verbViewGrant')
    case 'access.view_revoke':
      return t('member.activity.verbViewRevoke')
    case 'mcp.call':
      return detail || t('member.activity.verbMcpCall')
    default:
      return detail || action
  }
}

export function MemberActivityPane({
  record,
  openRecord,
}: {
  record: DbRecord
  openRecord?: (recordId: string, collection?: string) => void
}) {
  const t = useT(FS_NAMESPACE)
  const locale = useLocale()
  const [data, setData] = useState<MemberActivityPayload | null>(null)
  const [error, setError] = useState('')
  const [category, setCategory] = useState<'all' | ActivityCategory>('all')
  const [selectedDay, setSelectedDay] = useState('')

  useEffect(() => {
    let cancelled = false
    setError('')
    setSelectedDay('')
    void readJson<MemberActivityPayload>(
      `/api/account/member-activity?memberId=${encodeURIComponent(record.id)}&days=182`,
      undefined,
      { fresh: true },
    )
      .then((res) => {
        if (!cancelled) setData(res)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : fsT('member.activity.loadFailed'))
      })
    return () => {
      cancelled = true
    }
  }, [record.id])

  // 将 182 天按周列分组，模拟 GitHub 贡献热力图网格（每列 7 天，周日到周六）
  const weeks = useMemo(() => {
    const cells = data?.heatmap ?? []
    if (!cells.length) return [] as Array<{ monthLabel: string; days: Array<MemberActivityPayload['heatmap'][number] | null> }>
    const monthFmt = new Intl.DateTimeFormat(locale, { month: 'short' })
    const firstDate = new Date(`${cells[0]!.date}T00:00:00`)
    const leadingEmpty = firstDate.getDay()
    const padded: Array<MemberActivityPayload['heatmap'][number] | null> = [
      ...Array.from({ length: leadingEmpty }, () => null),
      ...cells,
    ]
    const cols: Array<{ monthLabel: string; days: Array<MemberActivityPayload['heatmap'][number] | null> }> = []
    let lastMonth = -1
    for (let i = 0; i < padded.length; i += 7) {
      const slice = padded.slice(i, i + 7)
      while (slice.length < 7) slice.push(null)
      const firstReal = slice.find(Boolean)
      let monthLabel = ''
      if (firstReal) {
        const m = Number(firstReal.date.slice(5, 7))
        if (m !== lastMonth) {
          monthLabel = monthFmt.format(new Date(2026, m - 1, 1))
          lastMonth = m
        }
      }
      cols.push({ monthLabel, days: slice })
    }
    return cols
  }, [data?.heatmap, locale])

  const filteredRecent = useMemo(() => {
    const list = data?.recent ?? []
    return list.filter((item) => {
      if (category !== 'all' && item.category !== category) return false
      if (selectedDay && formatDayKey(item.updatedAt) !== selectedDay) return false
      return true
    })
  }, [data?.recent, category, selectedDay])

  const groupedRecent = useMemo(() => {
    const groups = new Map<string, typeof filteredRecent>()
    for (const item of filteredRecent) {
      const key = formatDayKey(item.updatedAt)
      const bucket = groups.get(key) ?? []
      bucket.push(item)
      groups.set(key, bucket)
    }
    return [...groups.entries()]
  }, [filteredRecent])

  if (error) {
    return (
      <section className="fsdb-member-panel" data-testid="fsdb-member-activity">
        <p className="fsdb-member-empty">{error}</p>
      </section>
    )
  }

  if (!data) {
    return (
      <section className="fsdb-member-panel" data-testid="fsdb-member-activity">
        <p className="fsdb-member-empty">{t('member.activity.loading')}</p>
      </section>
    )
  }

  const categoryTabs = getCategoryTabs(t)
  const statusText =
    data.member.status === 'online'
      ? t('member.activity.statusOnline')
      : data.member.status === 'expired'
        ? t('member.activity.statusExpired')
        : t('member.activity.statusActive')

  return (
    <div className="fsdb-member-panel" data-testid="fsdb-member-activity">
      <section className="fsdb-member-kpis" aria-label={t('member.activity.kpiAria')}>
        <div className="fsdb-member-kpi">
          <span>{t('member.activity.kpiStatus')}</span>
          <strong className={`fsdb-member-status is-${data.member.status}`}>
            <i aria-hidden />
            {statusText}
          </strong>
        </div>
        <div className="fsdb-member-kpi">
          <span>{t('member.activity.kpiHalfYear')}</span>
          <strong>{data.stats.totalEvents}</strong>
        </div>
        <div className="fsdb-member-kpi">
          <span>{t('member.activity.kpiLast30Days')}</span>
          <strong>{data.stats.last30Days}</strong>
        </div>
        <div className="fsdb-member-kpi">
          <span>{t('member.activity.kpiActiveDaysStreak')}</span>
          <strong>
            {t('member.activity.daysCount', { count: data.stats.activeDays })}
            {data.stats.currentStreak > 0 ? <em>{t('member.activity.streakCount', { count: data.stats.currentStreak })}</em> : null}
          </strong>
        </div>
      </section>

      <section className="fsdb-member-card" aria-label={t('member.activity.heatmapAria')}>
        <header className="fsdb-member-card-head">
          <div>
            <h3>{t('member.activity.heatmapTitle')}</h3>
            <em>{t('member.activity.heatmapSubtitle', { count: data.stats.totalEvents })}</em>
          </div>
          <div className="fsdb-member-legend" aria-hidden>
            <span>{t('member.activity.legendLess')}</span>
            <i className="is-l0" />
            <i className="is-l1" />
            <i className="is-l2" />
            <i className="is-l3" />
            <i className="is-l4" />
            <span>{t('member.activity.legendMore')}</span>
          </div>
        </header>
        <div className="fsdb-member-heatmap-wrap">
          <div className="fsdb-member-heatmap-weekdays" aria-hidden>
            <span />
            <span>{t('member.activity.weekdayMon')}</span>
            <span />
            <span>{t('member.activity.weekdayWed')}</span>
            <span />
            <span>{t('member.activity.weekdayFri')}</span>
            <span />
          </div>
          <div className="fsdb-member-heatmap-scroll">
            <div className="fsdb-member-heatmap-months" aria-hidden>
              {weeks.map((week, idx) => (
                <span key={idx}>{week.monthLabel}</span>
              ))}
            </div>
            <div className="fsdb-member-heatmap-grid" role="grid" aria-label={t('member.activity.heatmapGridAria')}>
              {weeks.map((week, wIdx) => (
                <div className="fsdb-member-heatmap-col" key={wIdx}>
                  {week.days.map((cell, dIdx) =>
                    cell ? (
                      <button
                        key={cell.date}
                        type="button"
                        className={`fsdb-member-heatmap-cell is-l${cell.level}${selectedDay === cell.date ? ' is-selected' : ''}`}
                        title={t('member.activity.heatmapCellLabel', { date: cell.date, count: cell.count })}
                        aria-label={t('member.activity.heatmapCellLabel', { date: cell.date, count: cell.count })}
                        onClick={() => setSelectedDay((prev) => (prev === cell.date ? '' : cell.date))}
                      />
                    ) : (
                      <span key={`pad-${wIdx}-${dIdx}`} className="fsdb-member-heatmap-pad" aria-hidden />
                    ),
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="fsdb-member-card" aria-label={t('member.activity.timelineAria')}>
        <header className="fsdb-member-card-head">
          <h3>{t('member.activity.timelineTitle')}</h3>
          <div className="fsdb-member-tabs" role="tablist" aria-label={t('member.activity.filterByTypeAria')}>
            {categoryTabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={category === tab.key}
                className={category === tab.key ? 'is-on' : ''}
                onClick={() => setCategory(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </header>

        {selectedDay ? (
          <div className="fsdb-member-day-filter">
            <span>{t('member.activity.filteredDate', { date: selectedDay })}</span>
            <button type="button" onClick={() => setSelectedDay('')}>{t('member.activity.clearFilter')}</button>
          </div>
        ) : null}

        {!groupedRecent.length ? (
          <p className="fsdb-member-empty">
            {selectedDay ? t('member.activity.emptyForDate', { date: selectedDay }) : t('member.activity.empty')}
          </p>
        ) : (
          <div className="fsdb-member-feed">
            {groupedRecent.map(([dayKey, items]) => (
              <div className="fsdb-member-day" key={dayKey}>
                <h4>{formatDayHeading(dayKey, t)}</h4>
                <ul>
                  {items.map((item) => {
                    const targetLabel = item.recordTitle || item.recordId
                    const clickable = Boolean(openRecord && item.collection && item.recordId)
                    return (
                      <li key={item.id}>
                        <span className={`fsdb-member-dot is-${item.category}`} aria-hidden />
                        <div className="fsdb-member-event-copy">
                          <span className="fsdb-member-event-main">
                            <span>{actionVerb(item.action, item.detail, t)}</span>
                            {targetLabel ? (
                              clickable ? (
                                <button
                                  type="button"
                                  className="fsdb-member-record-link"
                                  onClick={() => openRecord?.(item.recordId, item.collection)}
                                >
                                  {t('member.activity.quotedTarget', { label: targetLabel })}
                                </button>
                              ) : (
                                <strong>{t('member.activity.quotedTarget', { label: targetLabel })}</strong>
                              )
                            ) : null}
                            {item.count > 1 ? (
                              <em className="fsdb-member-count">{t('member.activity.eventCount', { count: item.count })}</em>
                            ) : null}
                            {item.via !== 'user' ? (
                              <span className="fsdb-member-via">{item.via === 'mcp' ? 'MCP' : 'Agent'}</span>
                            ) : null}
                          </span>
                          {item.detail && item.action !== 'mcp.call' && item.action !== 'access.inherit' && item.action !== 'record.delete' ? (
                            <em className="fsdb-member-event-detail">{item.detail}</em>
                          ) : null}
                        </div>
                        <time>{formatTime(item.updatedAt)}</time>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>

      {data.grants.records.length > 0 || data.grants.views.length > 0 ? (
        <section className="fsdb-member-card" aria-label={t('member.activity.grantsAria')}>
          <header className="fsdb-member-card-head">
            <div>
              <h3>{t('member.activity.grantsTitle')}</h3>
              <em>{t('member.activity.grantsSummary', { records: data.grants.records.length, views: data.grants.views.length })}</em>
            </div>
          </header>
          <ul className="fsdb-member-grants">
            {data.grants.records.slice(0, 12).map((grant) => {
              const displayTitle = grant.title?.trim() || grant.recordId
              const colLabel = grant.collectionLabel?.trim() || grant.collection.replace(/^\//, '')
              return (
                <li key={`rec:${grant.collection}:${grant.recordId}`}>
                  <span className="fsdb-member-grant-main">
                    {openRecord ? (
                      <button
                        type="button"
                        className="fsdb-member-record-link"
                        onClick={() => openRecord(grant.recordId, grant.collection)}
                      >
                        {displayTitle}
                      </button>
                    ) : (
                      <span>{displayTitle}</span>
                    )}
                    {colLabel ? <span className="fsdb-member-grant-col">{colLabel}</span> : null}
                  </span>
                  <em>{localizedRoleActionLabel(grant.role, t)}</em>
                </li>
              )
            })}
            {data.grants.views.slice(0, 12).map((grant) => {
              const displayView = grant.viewName?.trim() || grant.viewId
              const colLabel = grant.collectionLabel?.trim() || grant.collection.replace(/^\//, '')
              return (
                <li key={`view:${grant.collection}:${grant.viewId}`}>
                  <span className="fsdb-member-grant-main">
                    <span>{t('member.activity.viewGrantLabel', { name: displayView })}</span>
                    {colLabel ? <span className="fsdb-member-grant-col">{colLabel}</span> : null}
                  </span>
                  <em>{localizedRoleActionLabel(grant.role, t)}</em>
                </li>
              )
            })}
          </ul>
        </section>
      ) : null}
    </div>
  )
}
