import type { Context } from 'cordis'
import { DEFAULT_CHROME_PATH, type DatabaseUi } from '@biu/type-file-system/ui'
import { RecordEditor } from './record-editor.tsx'
import { BlockEditorService } from './service.ts'
import './editor.css'
import { RecordDetailBar } from './record-detail-bar.tsx'
import { registerSandboxBlockLazy } from './sandbox/register.tsx'
import { registerHtmlBlocksLazy } from './html/register.tsx'
import { EDITOR_DETAIL_TOOLS, editorContentViewsWithBody } from './editor-content-views.ts'
import { bindInlineEditSessionView } from './inline-edit-session.ts'
import { commentsChrome } from './comments-chrome.tsx'

export { RecordEditor } from './record-editor.tsx'
export { RecordDetailBar } from './record-detail-bar.tsx'
export {
  BlockEditorService,
  BASIC_BLOCK_TYPE,
  getBlockEditor,
  useBlockEditor,
  useBlockEditorVersion,
} from './service.ts'
export type { HeadingReplacement, EditorBlockSpec, PageBlockViewProps, SlashCommandSpec, SlashInsert } from './service.ts'
export { recordEditorExtensions } from './kit.ts'
export { slideExtensions } from './slide.ts'
export { LayoutPicker, LayoutGlyph, type LayoutPreset } from './layout-picker.tsx'
export { markdownLocusFromRange, markdownLocusFromSelection, markdownLocusFromElement } from './markdown-locus.ts'
export { PageBlockStage } from './page-blocks-view.tsx'
export { isPageBlockId, pageBlockRecordId, parsePageBlockRecordId } from '../page-block-fence.ts'

export const name = 'core-editor-ui'
export const inject = ['databaseUi']

export function apply(ctx: Context) {
  ctx.effect(() => {
    bindInlineEditSessionView(ctx)
    return () => bindInlineEditSessionView(null)
  }, 'core-editor.inline-edit-session')
  new BlockEditorService(ctx)
  registerSandboxBlockLazy(ctx.blockEditor)
  registerHtmlBlocksLazy(ctx.blockEditor)
  const ui = ctx.databaseUi
  // 凡是有 file 正文的表都走 Markdown；没有 contentField 的表不会用到这份 chrome。
  ctx.effect(() => ui.decorate(DEFAULT_CHROME_PATH, { Content: RecordEditor, DetailBar: RecordDetailBar }).dispose)
  ctx.effect(() => ui.decorate('/comments', commentsChrome).dispose)
  ctx.effect(() => {
    const views = editorContentViewsWithBody(RecordEditor).map((view) =>
      ui.registerContentView(DEFAULT_CHROME_PATH, view),
    )
    const tools = ui.registerDetailTools(DEFAULT_CHROME_PATH, EDITOR_DETAIL_TOOLS)
    return () => {
      for (const item of views) item.dispose()
      tools.dispose()
    }
  })
}
