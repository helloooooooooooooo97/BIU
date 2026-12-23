import type { ComponentType } from 'react'
import { Extension } from '@tiptap/core'
import { OVERLAY_Z, overlayZ } from '@biu/biu-ui/overlay-portal'
import { ReactRenderer } from '@tiptap/react'
import Suggestion, { type SuggestionOptions, type SuggestionProps } from '@tiptap/suggestion'
import { flip, offset, shift, size, type Middleware } from '@floating-ui/dom'
import { SlashList } from './slash-list.tsx'
import { slashMayOpen } from './editor-live.ts'
import { notifySlashCatalogOpen } from './slash-memory.ts'
import { filterSlashItems, type SlashItem } from './slash-catalog.ts'

export {
  SLASH_ITEMS,
  activateSlashBlock,
  filterSlashItems,
  slashCatalog,
  slashGroups,
  waitForPageBlock,
  type SlashGroup,
  type SlashItem,
} from './slash-catalog.ts'

type SuggestionMenuRenderProps<TItem = unknown, TSelected = unknown> = SuggestionProps<TItem, TSelected> & {
  mount?: (el: HTMLElement) => () => void
}

export function createSuggestionMenuRenderer<TItem, TSelected>(
  ListComponent: ComponentType<any>,
  onBeforeStart?: () => void,
) {
  return () => {
    let component: ReactRenderer | null = null
    let unmount: (() => void) | undefined
    let cancelled = false
    let pending: SuggestionMenuRenderProps<TItem, TSelected> | null = null

    return {
      onStart(props: SuggestionMenuRenderProps<TItem, TSelected>) {
        cancelled = false
        pending = props
        onBeforeStart?.()
        if (!slashMayOpen(props.editor)) return
        // TipTap 文档：事务是同步的，ReactRenderer 的 flushSync 不能落在 React effect 里。
        queueMicrotask(() => {
          if (cancelled || !pending) return
          const renderer = new ReactRenderer(ListComponent, {
            props: pending,
            editor: pending.editor,
          })
          component = renderer
          const el = renderer.element as HTMLElement
          // Let Floating UI measure and clamp the actual menu box instead of a 0x0 wrapper around a fixed child.
          el.classList.add('page-slash-host')
          el.style.zIndex = String(overlayZ(OVERLAY_Z.expandLift, pending.editor.view?.dom))
          el.style.maxHeight = `${Math.min(SUGGESTION_MENU_MAX_HEIGHT, Math.max(SUGGESTION_MENU_MIN_HEIGHT, window.innerHeight - 16))}px`
          unmount = pending.mount?.(el)
        })
      },
      onUpdate(props: SuggestionMenuRenderProps<TItem, TSelected>) {
        pending = { ...(pending ?? {}), ...props }
        component?.updateProps(props)
      },
      onKeyDown(props: { event: KeyboardEvent }) {
        if (props.event.key === 'Escape') {
          cancelled = true
          unmount?.()
          return true
        }
        const ref = component?.ref as { onKeyDown?: (props: { event: KeyboardEvent }) => boolean } | null
        return ref?.onKeyDown?.(props) ?? false
      },
      onExit() {
        cancelled = true
        pending = null
        unmount?.()
        unmount = undefined
        component?.destroy()
        component = null
      },
    }
  }
}

export const SUGGESTION_MENU_MAX_HEIGHT = 280
const SUGGESTION_MENU_MIN_HEIGHT = 48
const SUGGESTION_MENU_OFFSET = 4
const SUGGESTION_MENU_PADDING = 8

export function createSuggestionFloatingMiddleware(): Middleware[] {
  return [
    {
      name: 'preferRoomierVertical',
      async fn(state) {
        const { rects, placement, middlewareData, platform, elements, strategy } = state
        if (middlewareData.preferRoomierVertical?.checked) return {}
        if (!placement.startsWith('bottom') && !placement.startsWith('top')) return {}
        const clipping = await platform.getClippingRect({
          element: elements.floating,
          boundary: 'clippingAncestors',
          rootBoundary: 'viewport',
          strategy,
        })
        const availableBottom =
          clipping.y +
          clipping.height -
          (rects.reference.y + rects.reference.height) -
          SUGGESTION_MENU_OFFSET -
          SUGGESTION_MENU_PADDING
        const availableTop =
          rects.reference.y - clipping.y - SUGGESTION_MENU_OFFSET - SUGGESTION_MENU_PADDING
        const isBottom = placement.startsWith('bottom')
        const currentAvailable = isBottom ? availableBottom : availableTop
        const oppositeAvailable = isBottom ? availableTop : availableBottom
        if (currentAvailable < SUGGESTION_MENU_MAX_HEIGHT && oppositeAvailable > currentAvailable) {
          const align = placement.endsWith('-end')
            ? '-end'
            : placement.endsWith('-start')
              ? '-start'
              : ''
          return {
            reset: { placement: `${isBottom ? 'top' : 'bottom'}${align}` as typeof placement },
            data: { checked: true },
          }
        }
        return { data: { checked: true } }
      },
    },
    offset(4),
    flip({ padding: 8, crossAxis: false }),
    shift({ padding: 8 }),
    size({
      padding: 8,
      apply({ availableHeight, availableWidth, elements }) {
        const maxHeight = Math.max(
          SUGGESTION_MENU_MIN_HEIGHT,
          Math.min(SUGGESTION_MENU_MAX_HEIGHT, Math.floor(availableHeight)),
        )
        const maxWidth = Math.max(120, Math.floor(availableWidth))
        elements.floating.style.maxHeight = `${maxHeight}px`
        elements.floating.style.maxWidth = `${maxWidth}px`
      },
    }),
  ]
}

export const slashCommand = Extension.create({
  name: 'slash-command',
  addOptions() {
    return {
      suggestion: {
        char: '/',
        allow: ({ editor }) => slashMayOpen(editor),
        items: ({ query }) => filterSlashItems(query),
        command: ({ editor, range, props }) => {
          props.command({ editor, range })
        },
        placement: 'bottom-start',
        offset: { mainAxis: 0, crossAxis: 0 },
        flip: false,
        floatingUi: {
          strategy: 'fixed',
          middleware: createSuggestionFloatingMiddleware(),
        },
        render: createSuggestionMenuRenderer<SlashItem, SlashItem>(SlashList, notifySlashCatalogOpen),
      } satisfies Partial<SuggestionOptions<SlashItem, SlashItem>>,
    }
  },
  addProseMirrorPlugins() {
    return [
      Suggestion({
        editor: this.editor,
        ...this.options.suggestion,
      }),
    ]
  },
})
