import { lazy, Suspense } from 'react'
import type { Context } from 'cordis'
import { DEFAULT_CHROME_PATH, type FsContentProps, type FsDetailBarProps } from '@biu/type-file-system/ui'
import { BlockEditorService } from './service.ts'
import './editor.css'
import { registerSandboxBlockLazy } from './sandbox/register.tsx'
import { registerHtmlBlocksLazy } from './html/register.tsx'
import { EDITOR_DETAIL_TOOLS, editorContentViewsWithBody } from './editor-content-views.ts'
import { bindInlineEditSessionView } from './inline-edit-session.ts'

const LazyRecordEditorImpl = lazy(() =>
  import('./record-editor.tsx').then((m) => ({ default: m.RecordEditor })),
)

const LazyRecordDetailBarImpl = lazy(() =>
  import('./record-detail-bar.tsx').then((m) => ({ default: m.RecordDetailBar })),
)

function LazyRecordEditor(props: FsContentProps) {
  return (
    <Suspense fallback={<div className="page-editor-loading" aria-busy="true" />}>
      <LazyRecordEditorImpl {...props} />
    </Suspense>
  )
}

function LazyRecordDetailBar(props: FsDetailBarProps) {
  return (
    <Suspense fallback={null}>
      <LazyRecordDetailBarImpl {...props} />
    </Suspense>
  )
}

export const name = 'core-editor-ui'
export const inject = ['databaseUi']

/**
 * 轻量 Cordis 前端插件入口：启动时注册 BlockEditorService 与按需加载的 RecordEditor / RecordDetailBar，
 * 不在冷启动阶段静态引入 Tiptap/ProseMirror 与 70 KB 详情工具栏分包。
 */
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
  ctx.effect(() => ui.decorate(DEFAULT_CHROME_PATH, { Content: LazyRecordEditor, DetailBar: LazyRecordDetailBar }).dispose)
  ctx.effect(() => {
    const views = editorContentViewsWithBody(LazyRecordEditor).map((view) =>
      ui.registerContentView(DEFAULT_CHROME_PATH, view),
    )
    const tools = ui.registerDetailTools(DEFAULT_CHROME_PATH, EDITOR_DETAIL_TOOLS)
    return () => {
      for (const item of views) item.dispose()
      tools.dispose()
    }
  })
}
