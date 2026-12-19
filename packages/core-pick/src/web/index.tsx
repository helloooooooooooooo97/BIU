import type { Context } from 'cordis'
import type { SlotsService } from '@biu/web-slots'
import { useT } from '@biu/public-i18n/react'
import { CursorArrowRaysIcon } from '@heroicons/react/24/outline'
import { PICK_I18N_NS } from './locales/index.ts'
import { PickService, usePickService, usePickState } from './service.ts'
import { PickOverlay } from './overlay.tsx'

export { PickService, getPick, usePickService, usePickState } from './service.ts'
export { formatPicks, formatPick, parsePicks, splitPickStream, dedupePicks, chipLabel, chipCaption, pickKey, pickPreview, pickIdFromText, textPickFromSelection, textPickFromPlain, filePickFromPath, pathLeaf, pickDomAttrs, pickChipAttrs, pickRefFromAttrs, withPickLocus, withHostSource, lineSpanLabel, chipSpanLabel, type PickRef, type PickRangeCell } from './types.ts'
export { PICK_CLIPBOARD_MIME, rememberPickClipboard, clearPickClipboard, readPickClipboard, markPlainPasteIntent, consumePlainPasteIntent } from './clipboard.ts'
export { bindEditorTextHost, editorHostFromNode } from './editor-host.ts'
export { PickChip, PickChipLabel, PickKindGlyph, pickKindIcon, pickKindTone, canonicalPickKind, collectionPickKind, pickInspectCard, inspectPathTarget, revealInspectPath } from './chip.tsx'
export { resolvePickFromNode, resolvePickFromEvent, resolvePickAtPoint, resolvePicksInRect, visiblePickBox, pickSurfaceFromNode, pickSurfaceAtPoint, serializeHtmlPickElement, sandboxInnerFromEvent } from './resolve.ts'
export { bindSandboxPickRelay, SANDBOX_PICK_EVENT } from './sandbox-relay.ts'

export const name = 'pick-ui'
export const inject = ['slots']

function PickToggle() {
  const t = useT(PICK_I18N_NS)
  const pick = usePickService()
  const state = usePickState(pick)
  const label = t('toggle.label')
  return (
    <button
      type="button"
      className={`project-chip project-chip-icon-only project-chip-pick-toggle relative${state.picking ? ' is-active' : ''}`}
      aria-pressed={state.picking}
      aria-label={label}
      data-dock-tip={label}
      data-testid="pick-toggle"
      onClick={() => pick?.toggle()}
    >
      <CursorArrowRaysIcon className="size-4" aria-hidden />
    </button>
  )
}

export function apply(ctx: Context) {
  new PickService(ctx)
  const slots = ctx.slots as SlotsService
  slots.place('root-overlays', PickOverlay, {
    key: 'pick-overlay',
    order: 10,
  })
  slots.place('header-tools', PickToggle, {
    key: 'pick-toggle',
    order: 10,
  })
}

declare module 'cordis' {
  interface Context {
    pick: PickService
  }
}
