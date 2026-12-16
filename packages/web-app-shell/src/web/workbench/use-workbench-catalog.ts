import { useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { HomeIcon, TableCellsIcon } from '@heroicons/react/16/solid'
import { t as globalT, type TranslateFn } from '@biu/public-i18n'
import { useSlotEntries, type SlotsService } from '@biu/web-slots'
import { isInspectorPaneAbandoned } from '../data-bridge.ts'
import {
  inspectorCollectionMeta,
  inspectorHomeRank,
  inspectorPanelMatches,
  isInspectorHomeOffer,
  slotTabId,
  touchInspectorMountedPanes,
} from '../inspector-panels.ts'
import {
  WORKBENCH_CATALOG_TAB_ID,
  WORKBENCH_DIRECTORY_TAB_ID,
  type WorkbenchLayoutStore,
} from '../workbench-layout-store.ts'
import { listLeaves, type SplitNode } from '../workbench-split-tree.ts'
import type { WorkbenchTabMeta } from '../workbench-stage-pane.tsx'
import { computeInitialMountedPanes, sameStringList } from './layout-hydration.ts'

export function useWorkbenchExtraTabs(params: {
  slots: SlotsService
  sessionId: string | null
  t: TranslateFn
  locale: string
}) {
  const { slots, sessionId, t, locale } = params
  const workbenchEntries = useSlotEntries(slots, 'workbench-tabs')
  const legacyExtras = useSlotEntries(slots, 'inspector-panels')

  const extraTabs = useMemo<WorkbenchTabMeta[]>(() => {
    const byId = new Map<string, WorkbenchTabMeta & { priority: number; order: number }>()
    const collect = (entries: typeof legacyExtras, priority: number) => {
      for (const entry of [...entries].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))) {
        const extra = entry.props?.() ?? {}
        if (!inspectorPanelMatches(extra, sessionId)) continue
        const id = String(extra.tabId ?? entry.id)
        const isPlaceholder = Boolean(extra.placeholder)
        const rank = priority * 2 + (isPlaceholder ? 0 : 1)
        const prev = byId.get(id)
        if (prev && prev.priority >= rank) continue
        const fallbackLabel = String(extra.tabLabel ?? t('workbench.tabs.plugin'))
        const resolvedLabel =
          typeof extra.tabLabelKey === 'string' && extra.tabLabelKey
            ? globalT(extra.tabLabelKey, undefined, { fallback: fallbackLabel })
            : fallbackLabel
        const fallbackDesc = typeof extra.tabDescription === 'string' ? extra.tabDescription : ''
        const resolvedDesc =
          typeof extra.tabDescriptionKey === 'string' && extra.tabDescriptionKey
            ? globalT(extra.tabDescriptionKey, undefined, { fallback: fallbackDesc })
            : fallbackDesc
        byId.set(id, {
          entry,
          id,
          label: resolvedLabel,
          Icon: extra.tabIcon as ComponentType<{ className?: string }> | undefined,
          iconName: typeof extra.tabIconName === 'string' ? extra.tabIconName : '',
          description: resolvedDesc,
          Tab: extra.Tab as ComponentType<Record<string, unknown>> | undefined,
          ensureTrajectory: Boolean(extra.ensureTrajectory),
          focusOnCall: Boolean(extra.focusOnCall),
          common: Boolean(extra.common),
          repeatable: Boolean(extra.repeatable),
          action: typeof extra.action === 'string' ? extra.action : '',
          priority: rank,
          order: entry.order,
        })
      }
    }
    collect(legacyExtras, 0)
    collect(workbenchEntries, 1)
    return [...byId.values()]
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .map(({ priority: _priority, order: _order, ...tabItem }) => tabItem)
  }, [legacyExtras, workbenchEntries, sessionId, t, locale])

  const allowedTabs = useMemo(
    () => [...extraTabs.map((item) => item.id), WORKBENCH_CATALOG_TAB_ID, WORKBENCH_DIRECTORY_TAB_ID],
    [extraTabs],
  )
  const displayTabs = useMemo(() => extraTabs.filter((item) => !item.action), [extraTabs])
  const focusTabId = extraTabs.find((item) => item.focusOnCall)?.id
  const allowedTabsKey = allowedTabs.join('|')

  return { extraTabs, allowedTabs, allowedTabsKey, displayTabs, focusTabId }
}

export function useWorkbenchDisplayState(params: {
  open: boolean
  splitTree: SplitNode
  opened: string[]
  displayTabs: WorkbenchTabMeta[]
  layoutStore: WorkbenchLayoutStore
  t: TranslateFn
  locale: string
}) {
  const { open, splitTree, opened, displayTabs, layoutStore, t, locale } = params

  const headerTabs = useMemo<WorkbenchTabMeta[]>(
    () =>
      opened.flatMap((openedId): WorkbenchTabMeta[] => {
        if (isInspectorPaneAbandoned(openedId)) return []
        if (slotTabId(openedId) === WORKBENCH_CATALOG_TAB_ID) {
          return [
            {
              entry: null,
              id: openedId,
              label: t('workbench.tabs.home'),
              Icon: HomeIcon as ComponentType<{ className?: string }> | undefined,
              iconName: '',
              description: '',
              Tab: undefined as ComponentType<Record<string, unknown>> | undefined,
              ensureTrajectory: false,
              focusOnCall: false,
              common: false,
              repeatable: true,
              action: '',
            },
          ]
        }
        if (slotTabId(openedId) === WORKBENCH_DIRECTORY_TAB_ID) {
          return [
            {
              entry: null,
              id: openedId,
              label: t('workbench.tabs.directory'),
              Icon: TableCellsIcon as ComponentType<{ className?: string }> | undefined,
              iconName: '',
              description: '',
              Tab: undefined as ComponentType<Record<string, unknown>> | undefined,
              ensureTrajectory: false,
              focusOnCall: false,
              common: false,
              repeatable: true,
              action: '',
            },
          ]
        }
        const item = displayTabs.find((tabItem) => tabItem.id === slotTabId(openedId))
        if (!item) return []
        const meta = inspectorCollectionMeta(item.id, item.label, item.description, locale)
        return [{ ...item, id: openedId, label: meta.path ? meta.label : item.label }]
      }),
    [displayTabs, locale, opened, t],
  )
  const headerTabById = useMemo(() => new Map(headerTabs.map((item) => [item.id, item])), [headerTabs])

  const mountedRef = useRef<string[]>([])
  const [mountedPanes, setMountedPanes] = useState<string[]>(() =>
    computeInitialMountedPanes(open, layoutStore.getState().splitTree),
  )
  const nextMountedPanes = useMemo(() => {
    let next = mountedPanes
    if (open) {
      const visibleTabs = listLeaves(splitTree)
        .map((leaf) => leaf.activeTab)
        .filter(
          (id) =>
            Boolean(id) &&
            slotTabId(id) !== WORKBENCH_CATALOG_TAB_ID &&
            slotTabId(id) !== WORKBENCH_DIRECTORY_TAB_ID,
        )
      for (const activeId of visibleTabs) {
        next = touchInspectorMountedPanes(next, activeId, opened)
      }
      if (!visibleTabs.length) {
        next = touchInspectorMountedPanes(next, '', opened)
      }
    } else {
      next = touchInspectorMountedPanes(next, '', opened)
    }
    return next
  }, [mountedPanes, open, splitTree, opened])

  useLayoutEffect(() => {
    mountedRef.current = nextMountedPanes
    if (!sameStringList(nextMountedPanes, mountedPanes)) {
      setMountedPanes(nextMountedPanes)
    }
  }, [mountedPanes, nextMountedPanes])
  const mountedSet = useMemo(() => new Set(nextMountedPanes), [nextMountedPanes])

  const homeOffers = useMemo(
    () =>
      displayTabs
        .filter((item) => isInspectorHomeOffer(item.id))
        .filter((item) => item.repeatable || !opened.some((id) => slotTabId(id) === item.id))
        .slice()
        .sort((a, b) => inspectorHomeRank(a.id) - inspectorHomeRank(b.id)),
    [displayTabs, opened],
  )
  const homeCatalogItems = useMemo(
    () =>
      locale
        ? homeOffers.map((item) => {
            const meta = inspectorCollectionMeta(item.id, item.label, item.description, locale)
            return {
              id: item.id,
              label: meta.label,
              path: meta.path,
              group: meta.group,
              description: meta.description,
              icon: item.iconName || undefined,
            }
          })
        : [],
    [homeOffers, locale],
  )

  return { headerTabs, headerTabById, mountedSet, homeOffers, homeCatalogItems }
}
