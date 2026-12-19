import { lazy, Suspense, type ComponentProps } from 'react'
import { TagIcon } from '@heroicons/react/16/solid'
import { tagTone } from '@biu/biu-ui'
import type { DbRecord } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
const TagCollectBoardLazy = lazy(() => import('./tag-collect.tsx').then((m) => ({ default: m.TagCollectBoard })))

export function TagCollectBoard(props: ComponentProps<typeof TagCollectBoardLazy>) {
  return (
    <Suspense fallback={props.children ?? null}>
      <TagCollectBoardLazy {...props} />
    </Suspense>
  )
}

function TagRecordIcon({ record, size = 16 }: { record: DbRecord; size?: number }) {
  return (
    <TagIcon
      aria-hidden
      style={{ width: size, height: size, color: tagTone(record.id) }}
    />
  )
}

export const tagsChrome: CollectionChrome = {
  Board: TagCollectBoard,
  boardPlacement: 'top',
  Icon: TagRecordIcon,
}
