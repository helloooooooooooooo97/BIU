import { memo, useCallback, useMemo } from 'react'
import { useI18n } from '@biu/public-i18n/react'
import { Squares2X2Icon } from '@heroicons/react/24/outline'
import { InspectorHomeCatalog, type ShellInspectorCatalogItem } from '../data-bridge.ts'
import { inspectorCollectionMeta } from '../inspector-panels.ts'
import type { WorkbenchTabMeta } from '../workbench-stage-pane.tsx'
import type { EnrichedOffer } from './types.ts'

export const WorkbenchDirectoryView = memo(function WorkbenchDirectoryView({
  leafId,
  homeOffers,
  homeCatalogItems,
  onPickOffer,
}: {
  leafId: string
  homeOffers: WorkbenchTabMeta[]
  homeCatalogItems: ShellInspectorCatalogItem[]
  onPickOffer: (
    item: WorkbenchTabMeta,
    opts: { newTab?: boolean; split?: 'right' } | undefined,
    leafId: string,
  ) => void
}) {
  const { t, locale } = useI18n('shell')
  const enrichedOffers = useMemo<EnrichedOffer[]>(
    () =>
      locale
        ? homeOffers.map((item) => {
            const meta = inspectorCollectionMeta(item.id, item.label, item.description, locale)
            return {
              item: { ...item, label: meta.label },
              path: meta.path,
              group: meta.group,
              groupTone: meta.groupTone,
              description: meta.description,
            }
          })
        : [],
    [homeOffers, locale],
  )

  const handlePick = useCallback(
    (id: string, opts?: { newTab?: boolean; split?: 'right' }) => {
      const hit = homeOffers.find((item) => item.id === id)
      if (hit) onPickOffer(hit, opts, leafId)
    },
    [homeOffers, leafId, onPickOffer],
  )

  const fallbackTable = useMemo(
    () => (
      <div className="inspector-empty-table-wrap">
        <table className="inspector-empty-table" aria-label={t('workbench.tabs.directory')}>
          <thead>
            <tr>
              <th scope="col">{t('workbench.home.tableCol.item')}</th>
              <th scope="col">{t('workbench.home.tableCol.group')}</th>
              <th scope="col">{t('workbench.home.tableCol.desc')}</th>
            </tr>
          </thead>
          <tbody>
            {enrichedOffers.map((offer) => {
              const Icon = offer.item.Icon ?? Squares2X2Icon
              return (
                <tr
                  key={offer.item.id}
                  className="inspector-empty-row"
                  onClick={(event) => {
                    const newTab = event.metaKey || event.ctrlKey
                    onPickOffer(offer.item, newTab ? { newTab: true } : undefined, leafId)
                  }}
                  data-testid={`inspector-empty-${offer.item.id}`}
                >
                  <td className="inspector-empty-name">
                    <span className="inspector-empty-name-in">
                      <Icon className="size-4 shrink-0" />
                      <span>{offer.item.label}</span>
                    </span>
                  </td>
                  <td className="inspector-empty-group">{offer.group}</td>
                  <td className="inspector-empty-desc">{offer.description}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    ),
    [enrichedOffers, leafId, onPickOffer, t],
  )

  return (
    <div className="workbench-home-catalog-stage" data-testid="workbench-directory-stage">
      <InspectorHomeCatalog
        items={homeCatalogItems}
        onPick={handlePick}
        fallback={fallbackTable}
      />
    </div>
  )
})
