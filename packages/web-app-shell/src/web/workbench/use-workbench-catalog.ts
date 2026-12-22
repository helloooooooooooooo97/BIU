import { useLayoutEffect, useMemo, useRef, type ComponentType } from 'react'
import { HomeIcon, TableCellsIcon } from '@heroicons/react/16/solid'
import { t as globalT, type TranslateFn } from '@biu/public-i18n'
import { useSlotEntries, type SlotsService } from '@biu/web-slots'
import { isInspectorPaneAbandoned } from '../data-bridge.ts'
import {
  INSPECTOR_KEEP_ALIVE_LIMIT,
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
  agentId: string | null
  t: TranslateFn
  locale: string
}) {
  const { slots, agentId, t, locale } = params
  const workbenchEntries = useSlotEntries(slots, 'workbench-tabs')
  const legacyExtras = useSlotEntries(slots, 'inspector-panels')

  const extraTabs = useMemo<WorkbenchTabMeta[]>(() => {
    const byId = new Map<string, WorkbenchTabMeta & { priority: number; order: number }>()
    const collect = (entries: typeof legacyExtras, priority: number) => {
      for (const entry of [...entries].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))) {
        const extra = entry.props?.() ?? {}
        if (!inspectorPanelMatches(extra, agentId)) continue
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
          leadingMascot: Boolean(extra.tabLeadingMascot) || id === 'trajectory',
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
  }, [legacyExtras, workbenchEntries, agentId, t, locale])

  const allowedTabs = useMemo(
    () => [...extraTabs.map((item) => item.id), WORKBENCH_CATALOG_TAB_ID, WORKBENCH_DIRECTORY_TAB_ID],
    [extraTabs],
  )
  const displayTabs = useMemo(() => extraTabs.filter((item) => !item.action), [extraTabs])
  const focusTabId = extraTabs.find((item) => item.focusOnCall)?.id
  const allowedTabsKey = allowedTabs.join('|')

  return { extraTabs, allowedTabs, allowedTabsKey, displayTabs, focusTabId }
}

function sameTabMeta(a: WorkbenchTabMeta, b: WorkbenchTabMeta): boolean {
  return (
    a.entry === b.entry &&
    a.id === b.id &&
    a.label === b.label &&
    a.Icon === b.Icon &&
    a.iconName === b.iconName &&
    Boolean(a.leadingMascot) === Boolean(b.leadingMascot) &&
    a.description === b.description &&
    a.Tab === b.Tab &&
    a.ensureTrajectory === b.ensureTrajectory &&
    a.focusOnCall === b.focusOnCall &&
    a.common === b.common &&
    a.repeatable === b.repeatable &&
    a.action === b.action
  )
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

  const displayTabById = useMemo(
    () => new Map(displayTabs.map((tabItem) => [tabItem.id, tabItem])),
    [displayTabs],
  )

  const tabMetaCacheRef = useRef<Map<string, WorkbenchTabMeta>>(new Map())
  const headerTabsRef = useRef<WorkbenchTabMeta[]>([])
  const headerTabByIdRef = useRef<Map<string, WorkbenchTabMeta>>(new Map())

  const { headerTabs, headerTabById, nextTabMetaCache } = useMemo(() => {
    const prevCache = tabMetaCacheRef.current
    const nextCache = new Map<string, WorkbenchTabMeta>()
    const nextList: WorkbenchTabMeta[] = []
    for (const openedId of opened) {
      if (isInspectorPaneAbandoned(openedId)) continue
      const baseId = slotTabId(openedId)
      let candidate: WorkbenchTabMeta | null = null
      if (baseId === WORKBENCH_CATALOG_TAB_ID) {
        candidate = {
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
        }
      } else if (baseId === WORKBENCH_DIRECTORY_TAB_ID) {
        candidate = {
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
        }
      } else {
        const item = displayTabById.get(baseId)
        if (!item) continue
        const meta = inspectorCollectionMeta(item.id, item.label, item.description, locale)
        candidate = { ...item, id: openedId, label: meta.path ? meta.label : item.label }
      }
      const prev = prevCache.get(openedId)
      const resolved = prev && sameTabMeta(prev, candidate) ? prev : candidate
      nextCache.set(openedId, resolved)
      nextList.push(resolved)
    }

    const prevList = headerTabsRef.current
    const listUnchanged =
      prevList.length === nextList.length && nextList.every((item, idx) => item === prevList[idx])
    const stableList = listUnchanged ? prevList : nextList
    const stableMap = listUnchanged && headerTabByIdRef.current.size === nextCache.size ? headerTabByIdRef.current : nextCache
    return { headerTabs: stableList, headerTabById: stableMap, nextTabMetaCache: nextCache }
  }, [displayTabById, locale, opened, t])

  const mountedRef = useRef<string[] | null>(null)
  if (mountedRef.current === null) {
    mountedRef.current = computeInitialMountedPanes(open, layoutStore.getState().splitTree)
  }
  const mountedSetRef = useRef<Set<string> | null>(null)

  const { nextMountedPanes, mountedSet } = useMemo(() => {
    const prev = mountedRef.current ?? []
    let next = prev
    if (open) {
      const visibleTabs = listLeaves(splitTree)
        .map((leaf) => leaf.activeTab)
        .filter(
          (id) =>
            Boolean(id) &&
            slotTabId(id) !== WORKBENCH_CATALOG_TAB_ID &&
            slotTabId(id) !== WORKBENCH_DIRECTORY_TAB_ID,
        )
      const limit = Math.max(INSPECTOR_KEEP_ALIVE_LIMIT, visibleTabs.length + 3)
      for (const activeId of visibleTabs) {
        next = touchInspectorMountedPanes(next, activeId, opened, limit)
      }
      if (!visibleTabs.length) {
        next = touchInspectorMountedPanes(next, '', opened, limit)
      }
    } else {
      next = touchInspectorMountedPanes(next, '', opened, Math.max(INSPECTOR_KEEP_ALIVE_LIMIT, prev.length))
    }
    const stableList = sameStringList(next, prev) ? prev : next
    const prevSet = mountedSetRef.current
    const stableSet =
      prevSet && prevSet.size === stableList.length && stableList.every((id) => prevSet.has(id))
        ? prevSet
        : new Set(stableList)
    return { nextMountedPanes: stableList, mountedSet: stableSet }
  }, [open, splitTree, opened])

  const homeOffersRef = useRef<WorkbenchTabMeta[]>([])
  const homeOffers = useMemo(() => {
    const next = displayTabs
      .filter((item) => isInspectorHomeOffer(item.id))
      .filter((item) => item.repeatable || !opened.some((id) => slotTabId(id) === item.id))
      .slice()
      .sort((a, b) => inspectorHomeRank(a.id) - inspectorHomeRank(b.id))
    const prev = homeOffersRef.current
    if (prev.length === next.length && next.every((item, idx) => item === prev[idx])) {
      return prev
    }
    return next
  }, [displayTabs, opened])

  useLayoutEffect(() => {
    tabMetaCacheRef.current = nextTabMetaCache
    headerTabsRef.current = headerTabs
    headerTabByIdRef.current = headerTabById
    mountedRef.current = nextMountedPanes
    mountedSetRef.current = mountedSet
    homeOffersRef.current = homeOffers
  }, [headerTabById, headerTabs, homeOffers, mountedSet, nextMountedPanes, nextTabMetaCache])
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
