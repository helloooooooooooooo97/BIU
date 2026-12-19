import { lazy, Suspense, type ComponentProps } from 'react'
import { AtSymbolIcon, LinkIcon } from '@heroicons/react/16/solid'
import type { DbRecord } from '@biu/type-file-system'
import type { CollectionChrome, FsDetailTabProps } from '@biu/type-file-system/ui'
import { fsT } from './locales/index.ts'

const PageBacklinksBoardLazy = lazy(() =>
  import('./page-backlinks-board.tsx').then((m) => ({ default: m.PageBacklinksBoard })),
)

const PageMentionsTabPanelLazy = lazy(() =>
  import('./backlinks-tables.tsx').then((m) => ({ default: m.PageMentionsTabPanel })),
)

const PageRelationsTabPanelLazy = lazy(() =>
  import('./backlinks-tables.tsx').then((m) => ({ default: m.PageRelationsTabPanel })),
)

const PageMentionsCountBadgeLazy = lazy(() =>
  import('./backlinks-tables.tsx').then((m) => ({ default: m.PageMentionsCountBadge })),
)

const PageRelationsCountBadgeLazy = lazy(() =>
  import('./backlinks-tables.tsx').then((m) => ({ default: m.PageRelationsCountBadge })),
)

export function PageBacklinksBoard(props: ComponentProps<typeof PageBacklinksBoardLazy>) {
  return (
    <Suspense fallback={null}>
      <PageBacklinksBoardLazy {...props} />
    </Suspense>
  )
}

function PageMentionsCountBadge(props: { record: DbRecord; collectionPath?: string }) {
  return (
    <Suspense fallback={null}>
      <PageMentionsCountBadgeLazy {...props} />
    </Suspense>
  )
}

function PageRelationsCountBadge(props: { record: DbRecord; collectionPath?: string }) {
  return (
    <Suspense fallback={null}>
      <PageRelationsCountBadgeLazy {...props} />
    </Suspense>
  )
}

function PageMentionsTabPanel(props: FsDetailTabProps) {
  if (!props.active) return null
  return (
    <Suspense fallback={null}>
      <PageMentionsTabPanelLazy {...props} />
    </Suspense>
  )
}

function PageRelationsTabPanel(props: FsDetailTabProps) {
  if (!props.active) return null
  return (
    <Suspense fallback={null}>
      <PageRelationsTabPanelLazy {...props} />
    </Suspense>
  )
}

export const pagesChrome: CollectionChrome = {
  detailTabs: [
    {
      id: 'mentions',
      label: () => fsT('backlinks.tabMentions'),
      Icon: AtSymbolIcon,
      Badge: PageMentionsCountBadge,
      kind: 'browser',
      Panel: PageMentionsTabPanel,
    },
    {
      id: 'relations',
      label: () => fsT('backlinks.tabRelations'),
      Icon: LinkIcon,
      Badge: PageRelationsCountBadge,
      kind: 'browser',
      Panel: PageRelationsTabPanel,
    },
  ],
}
