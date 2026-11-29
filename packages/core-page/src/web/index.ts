import type { ComponentType } from 'react'
import type { Context } from 'cordis'
import type { DatabaseUi } from '@biu/type-file-system/ui'
import { disposeSlot, type SlotProps, type SlotsService } from '@biu/web-slots'
import { pageBlocksCollectionView, PageBlockContent } from './page-blocks-view.tsx'
import {
  CHAT_MESSAGE_EMBED_SLOT,
  PageBlockPreviewCard,
  PageRecordPreviewCard,
} from './chat-preview-cards.tsx'
import { PageRangePreviewCard } from './page-range-preview-card.tsx'

export {
  PageBlockContent,
  PageBlocksView,
  buildBlockPickRef,
  pageBlocksCollectionView,
  PAGE_BLOCKS_VIEW_ID,
} from './page-blocks-view.tsx'
export {
  CHAT_MESSAGE_EMBED_SLOT,
  PageBlockPreviewCard,
  PageRecordPreviewCard,
  extractMarkdownExcerpt,
  extractPageSummaryMeta,
  invalidateChatPreviewCache,
  resolveBlockRecordId,
  resolvePageRecordId,
} from './chat-preview-cards.tsx'
export { PageRangePreviewCard, resolvePageRangePick } from './page-range-preview-card.tsx'

export const name = 'page-ui'
export const inject = ['databaseUi']

export function apply(ctx: Context) {
  const ui = ctx.get('databaseUi') as DatabaseUi
  ctx.effect(() => ui.decorate('/editor-blocks', { Content: PageBlockContent }).dispose)
  ctx.effect(() => ui.registerView('/editor-blocks', pageBlocksCollectionView).dispose)
  ctx.inject(['slots'], (inner) => {
    const slots = inner.get('slots') as SlotsService
    const pageEmbed = slots.place(
      CHAT_MESSAGE_EMBED_SLOT,
      PageRecordPreviewCard as unknown as ComponentType<SlotProps>,
      {
        key: 'page-record-preview',
        order: 10,
      },
    )
    const rangeEmbed = slots.place(
      CHAT_MESSAGE_EMBED_SLOT,
      PageRangePreviewCard as unknown as ComponentType<SlotProps>,
      {
        key: 'page-range-preview',
        order: 15,
      },
    )
    const blockEmbed = slots.place(
      CHAT_MESSAGE_EMBED_SLOT,
      PageBlockPreviewCard as unknown as ComponentType<SlotProps>,
      {
        key: 'page-block-preview',
        order: 20,
      },
    )
    return () => {
      disposeSlot(pageEmbed)
      disposeSlot(rangeEmbed)
      disposeSlot(blockEmbed)
    }
  })
}
