import type { ShellInspectorCatalogItem } from '../data-bridge.ts'
import type { SearchHit, SessionHint } from '../shell-search.tsx'
import type {
  HomeSection,
  StarredRecordItem,
  StarredViewItem,
} from '../workbench-nav-rail.tsx'
import type { WorkbenchTabMeta } from '../workbench-stage-pane.tsx'

export type { HomeSection }

export type RecentCardBanner =
  | { kind: 'image'; url: string; positionY: number; fallbackBg?: string }
  | { kind: 'html' | 'htmlframe'; html: string }

export type RecentPageRow = {
  id: string
  title: string
  emoji?: string
  banner?: RecentCardBanner
  updatedAt: number
  record: Record<string, unknown>
}

export type RecentDataRow = {
  id: string
  collection: string
  collectionLabel: string
  title: string
  emoji?: string
  banner?: RecentCardBanner
  updatedAt: number
  record: Record<string, unknown>
}

export type RecentViewRow = {
  id: string
  title: string
  tablePath: string
  viewId: string
  banner?: RecentCardBanner
  updatedAt: number
  record: Record<string, unknown>
}

export type RecentNoticeRow = {
  id: string
  title: string
  read: boolean
  href?: string
  updatedAt: number
  record: Record<string, unknown>
}

export type RecentVisitCard = {
  key: string
  kind: 'page' | 'record'
  collection: string
  collectionLabel: string
  recordId: string
  title: string
  emoji?: string
  banner?: RecentCardBanner
  mascot?: { shape: string; color: string; eye?: number }
  visitedAt: number
}

export type RecentVisitedCard =
  | {
      key: string
      kind: 'page'
      id: string
      title: string
      emoji?: string
      banner?: RecentCardBanner
      updatedAt: number
      record: Record<string, unknown>
    }
  | {
      key: string
      kind: 'record'
      collection: string
      collectionLabel: string
      id: string
      title: string
      emoji?: string
      banner?: RecentCardBanner
      updatedAt: number
      record: Record<string, unknown>
    }
  | {
      key: string
      kind: 'view'
      id: string
      title: string
      tablePath: string
      viewId: string
      banner?: RecentCardBanner
      updatedAt: number
      record: Record<string, unknown>
    }
  | {
      key: string
      kind: 'session'
      id: string
      title: string
      mascot?: { shape: string; color: string; eye?: number }
      banner?: RecentCardBanner
      updatedAt: number
    }

export type FavoriteCard =
  | {
      key: string
      kind: 'record'
      path: string
      recordId: string
      title: string
      emoji?: string
      banner?: RecentCardBanner
      collectionLabel: string
    }
  | {
      key: string
      kind: 'view'
      path: string
      viewId: string
      title: string
      banner?: RecentCardBanner
      collectionLabel: string
    }
  | {
      key: string
      kind: 'agent'
      id: string
      title: string
      mascot?: { shape: string; color: string; eye?: number }
      banner?: RecentCardBanner
    }

export type EnrichedOffer = {
  item: WorkbenchTabMeta
  path: string
  group: string
  groupTone: 'overview' | 'core' | 'public' | 'system' | 'custom'
  description: string
}

export type OfferGroup = {
  id: string
  label: string
  tone: string
  offers: EnrichedOffer[]
}

export type UnifiedSearchEntry =
  | { kind: 'catalog'; offer: EnrichedOffer }
  | { kind: 'hit'; hit: SearchHit }

export type StarredRecordMeta = {
  title?: string
  emoji?: string
  banner?: RecentCardBanner
}

export type HomeFeedSnapshot = {
  recentData?: RecentDataRow[]
  recentPages?: RecentPageRow[]
  recentViews?: RecentViewRow[]
  recentNotices?: RecentNoticeRow[]
  unreadNoticeCount?: number
  agentBanners?: Record<string, RecentCardBanner>
  starredViews?: StarredViewItem[]
  starredRecords?: StarredRecordItem[]
  pinnedAgents?: string[]
}

export interface WorkbenchHomeProps {
  leafId: string
  active?: boolean
  homeOffers: WorkbenchTabMeta[]
  homeCatalogItems: ShellInspectorCatalogItem[]
  sessions: SessionHint[]
  onNavigate?: (to: string, opts?: { replace?: boolean }) => void
  onPickOffer: (
    item: WorkbenchTabMeta,
    opts: { newTab?: boolean; split?: 'right' } | undefined,
    leafId: string,
  ) => void
  onOpenDirectory?: (opts: { newTab?: boolean; split?: 'right' } | undefined, leafId: string) => void
  hideNavRail?: boolean
}
