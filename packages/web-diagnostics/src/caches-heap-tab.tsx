import { useT } from '@biu/public-i18n/react'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import {
  formatBytes,
  formatCount,
  formatPercent,
  type DiagnosticsCacheEntry,
  type DiagnosticsSnapshot,
} from './types.ts'

ensureDiagnosticsLocales()

function utilizationTone(ratio: number): '' | 'is-warn' | 'is-danger' {
  if (ratio >= 0.9) return 'is-danger'
  if (ratio >= 0.75) return 'is-warn'
  return ''
}

function hitRateTone(hitRate: number): 'ok' | 'warn' | 'danger' {
  if (hitRate >= 0.7) return 'ok'
  if (hitRate >= 0.3) return 'warn'
  return 'danger'
}

function sortCaches(caches: DiagnosticsCacheEntry[]): DiagnosticsCacheEntry[] {
  return caches.slice().sort((a, b) => b.utilization - a.utilization || b.size - a.size)
}

export function DiagnosticsCachesHeapTab({ snapshot }: { snapshot: DiagnosticsSnapshot }) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const caches = sortCaches(snapshot.caches)
  const heapSpaces = snapshot.profiler.heapSpaces
  const { dbFiles, memory, activeResources } = snapshot.runtime
  const { sessionCacheEntries, sessionCacheBytes } = snapshot.agentAndRuntime
  const resourceEntries = activeResources ? Object.entries(activeResources.byType) : []

  return (
    <div className="biu-diag-section" data-testid="diag-tab-caches-heap">
      <div className="biu-diag-section">
        <div className="biu-diag-section-head">
          <h4 className="biu-diag-section-title">{t('caches.boundedTitle', { count: caches.length })}</h4>
          <span className="biu-diag-muted">{t('caches.boundedSubtitle')}</span>
        </div>

        {caches.length === 0 ? (
          <div className="biu-diag-empty">{t('caches.boundedEmpty')}</div>
        ) : (
          <div className="biu-diag-grid-2" data-testid="diag-caches-grid">
            {caches.map((cache) => {
              const ratio = Number.isFinite(cache.utilization)
                ? Math.max(0, Math.min(1, cache.utilization))
                : cache.maxSize > 0
                  ? Math.min(1, cache.size / cache.maxSize)
                  : 0
              const tone = utilizationTone(ratio)
              const hasHitStats =
                typeof cache.hitRate === 'number' ||
                typeof cache.hits === 'number' ||
                typeof cache.misses === 'number'
              const hits = cache.hits ?? 0
              const misses = cache.misses ?? 0
              const computedHitRate =
                typeof cache.hitRate === 'number' && Number.isFinite(cache.hitRate)
                  ? cache.hitRate
                  : hits + misses > 0
                    ? hits / (hits + misses)
                    : 0
              return (
                <div key={cache.name} className="biu-diag-card is-flat">
                  <div className="biu-diag-card-head">
                    <span className="biu-diag-code">{cache.name}</span>
                    <div className="biu-diag-controls">
                      {hasHitStats ? (
                        <span
                          className={`biu-diag-tag is-${hitRateTone(computedHitRate)}`}
                          data-testid={`diag-cache-hitrate-${cache.name}`}
                        >
                          {t('caches.hitRateTag', { pct: formatPercent(computedHitRate) })}
                        </span>
                      ) : null}
                      <span className={`biu-diag-tag ${tone}`}>
                        {formatCount(cache.size)} / {formatCount(cache.maxSize)} ({formatPercent(ratio)})
                      </span>
                    </div>
                  </div>
                  <div className="biu-diag-progress">
                    <div
                      className={`biu-diag-progress-fill ${tone}`}
                      style={{ width: `${Math.round(ratio * 100)}%` }}
                    />
                  </div>
                  {hasHitStats ? (
                    <div className="biu-diag-muted">
                      {t('caches.hitsMissesMeta', {
                        hits: formatCount(hits),
                        misses: formatCount(misses),
                      })}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div className="biu-diag-section">
        <div className="biu-diag-section-head">
          <h4 className="biu-diag-section-title">{t('caches.heapTitle')}</h4>
          <span className="biu-diag-muted">
            External {formatBytes(memory.externalBytes)} · ArrayBuffers {formatBytes(memory.arrayBuffersBytes)}
          </span>
        </div>

        {heapSpaces.length === 0 ? (
          <div className="biu-diag-empty">{t('caches.heapEmpty')}</div>
        ) : (
          <div className="biu-diag-table-wrap">
            <table className="biu-diag-table" data-testid="diag-heap-spaces-table">
              <thead>
                <tr>
                  <th>{t('caches.colSpaceName')}</th>
                  <th className="is-num">{t('caches.colUsed')}</th>
                  <th className="is-num">{t('caches.colTotal')}</th>
                  <th className="is-num">{t('caches.colAvailable')}</th>
                  <th style={{ width: 120 }}>{t('caches.colUtilization')}</th>
                </tr>
              </thead>
              <tbody>
                {heapSpaces.map((space) => {
                  const ratio = space.sizeBytes > 0 ? Math.min(1, space.usedBytes / space.sizeBytes) : 0
                  const tone = utilizationTone(ratio)
                  return (
                    <tr key={space.name}>
                      <td>
                        <span className="biu-diag-code">{space.name}</span>
                      </td>
                      <td className="is-num">{formatBytes(space.usedBytes)}</td>
                      <td className="is-num">{formatBytes(space.sizeBytes)}</td>
                      <td className="is-num">{formatBytes(space.availableBytes)}</td>
                      <td>
                        <div className="biu-diag-controls" style={{ justifyContent: 'flex-end' }}>
                          <div className="biu-diag-progress" style={{ width: 68 }}>
                            <div
                              className={`biu-diag-progress-fill ${tone}`}
                              style={{ width: `${Math.round(ratio * 100)}%` }}
                            />
                          </div>
                          <span className="biu-diag-muted" style={{ minWidth: 32, textAlign: 'right' }}>
                            {formatPercent(ratio)}
                          </span>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="biu-diag-section">
        <div className="biu-diag-section-head">
          <h4 className="biu-diag-section-title">{t('caches.sqliteTitle')}</h4>
          <span className="biu-diag-muted">{t('caches.sqliteSubtitle')}</span>
        </div>
        <div className="biu-diag-grid-3" data-testid="diag-db-files-grid">
          <div className="biu-diag-card is-flat">
            <div className="biu-diag-card-label">biu.sqlite</div>
            <div className="biu-diag-kv-list">
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('caches.mainDbSize')}</span>
                <span className="biu-diag-kv-val">{formatBytes(dbFiles.biuBytes)}</span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('caches.walSize')}</span>
                <span className="biu-diag-kv-val">{formatBytes(dbFiles.biuWalBytes)}</span>
              </div>
            </div>
          </div>

          <div className="biu-diag-card is-flat">
            <div className="biu-diag-card-label">events.sqlite</div>
            <div className="biu-diag-kv-list">
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('caches.mainDbSize')}</span>
                <span className="biu-diag-kv-val">{formatBytes(dbFiles.eventsBytes)}</span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('caches.walSize')}</span>
                <span className="biu-diag-kv-val">{formatBytes(dbFiles.eventsWalBytes)}</span>
              </div>
            </div>
          </div>

          <div className="biu-diag-card is-flat">
            <div className="biu-diag-card-label">{t('caches.poolCardTitle')}</div>
            <div className="biu-diag-kv-list">
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('caches.poolConnRefs')}</span>
                <span className="biu-diag-kv-val">
                  {formatCount(dbFiles.poolConnections)} / {formatCount(dbFiles.poolRefs)}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('overview.sessionCache')}</span>
                <span className="biu-diag-kv-val">
                  {t('caches.sessionCacheMeta', {
                    count: formatCount(sessionCacheEntries),
                    size: formatBytes(sessionCacheBytes),
                  })}
                </span>
              </div>
              {(dbFiles.workspaceWalBytes ?? 0) > 0 ? (
                <div className="biu-diag-kv" data-testid="diag-workspace-wal-kv">
                  <span className="biu-diag-kv-key">{t('caches.workspaceWalSize')}</span>
                  <span className="biu-diag-kv-val">{formatBytes(dbFiles.workspaceWalBytes)}</span>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {activeResources && resourceEntries.length > 0 ? (
        <div className="biu-diag-section" data-testid="diag-active-resources-section">
          <div className="biu-diag-section-head">
            <h4 className="biu-diag-section-title">
              {t('caches.resourcesTitle', { count: formatCount(activeResources.total) })}
            </h4>
            <span className="biu-diag-muted">{t('caches.resourcesSubtitle')}</span>
          </div>
          <div className="biu-diag-chips">
            {resourceEntries.map(([kind, count]) => (
              <span key={kind} className="biu-diag-chip">
                {kind}: <strong>{formatCount(count)}</strong>
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
