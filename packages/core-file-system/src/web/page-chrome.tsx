import { lazy, Suspense, type ComponentProps } from 'react'
import type { CollectionChrome } from '@biu/type-file-system/ui'

const PageBacklinksBoardLazy = lazy(() =>
  import('./page-backlinks-board.tsx').then((m) => ({ default: m.PageBacklinksBoard })),
)

export function PageBacklinksBoard(props: ComponentProps<typeof PageBacklinksBoardLazy>) {
  return (
    <Suspense fallback={null}>
      <PageBacklinksBoardLazy {...props} />
    </Suspense>
  )
}

export const pagesChrome: CollectionChrome = {
  Board: PageBacklinksBoard,
}
