import { lazy, Suspense } from 'react'
import { createPageBlockId } from '../../page-block-fence.ts'
import { tEditor } from '../locales/index.ts'
import { BASIC_BLOCK_TYPE, type BlockEditorService, type PageBlockViewProps } from '../service.ts'
import { markFreshSandboxAssets } from '../sandbox/page-file.ts'

export const HTML_BLOCK_PLUGIN_NAME = 'page-html-blocks'
const HTML_FRAME_DEFAULT_HEIGHT = 400

const LazyHtmlDirectCard = lazy(() =>
  import('./block.tsx').then((m) => ({ default: m.HtmlDirectCard })),
)

const LazyHtmlFrameCard = lazy(() =>
  import('./block.tsx').then((m) => ({ default: m.HtmlFrameCard })),
)

function newHtmlFile() {
  const file = `assets/html-${createPageBlockId()}.html`
  markFreshSandboxAssets(file)
  return file
}

function htmlBlockAssets(data: Record<string, unknown>) {
  const out: string[] = []
  if (typeof data.file === 'string') out.push(data.file)
  const html = String(data.html ?? '')
  for (const match of html.matchAll(/<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
    out.push(match[1] ?? '')
  }
  return out
}

function LazyHtmlDirectView(props: PageBlockViewProps) {
  return (
    <Suspense fallback={<div className="page-block-loading" style={{ minHeight: 200 }} />}>
      <LazyHtmlDirectCard {...props} />
    </Suspense>
  )
}

function LazyHtmlFrameView(props: PageBlockViewProps) {
  return (
    <Suspense fallback={<div className="page-block-loading" style={{ minHeight: HTML_FRAME_DEFAULT_HEIGHT }} />}>
      <LazyHtmlFrameCard {...props} />
    </Suspense>
  )
}

/**
 * 轻量注册内置 HTML 块（静态 HTML + 动态 HTML）：仅在页面实际渲染 HTML 块时按需加载实现与 sucrase 编译器。
 */
export function registerHtmlBlocksLazy(blockEditor: BlockEditorService) {
  const disposeDirect = blockEditor.registerBlock({
    kind: 'html',
    plugin: HTML_BLOCK_PLUGIN_NAME,
    get label() {
      return tEditor('html.staticLabel')
    },
    blockType: BASIC_BLOCK_TYPE,
    get blockTypeLabel() {
      return tEditor('slash.basicGroup')
    },
    get hint() {
      return tEditor('html.staticHint')
    },
    aliases: ['html', 'static html', 'html直', '静态html', '排版', '直接渲染', '静态渲染', '静态演示'],
    assets: htmlBlockAssets,
    defaults: () => ({ file: newHtmlFile(), deck: true, title: tEditor('html.staticLabel') }),
    View: LazyHtmlDirectView,
  })
  const disposeFrame = blockEditor.registerBlock({
    kind: 'htmlframe',
    plugin: HTML_BLOCK_PLUGIN_NAME,
    get label() {
      return tEditor('html.dynamicLabel')
    },
    blockType: BASIC_BLOCK_TYPE,
    get blockTypeLabel() {
      return tEditor('slash.basicGroup')
    },
    get hint() {
      return tEditor('html.dynamicHint')
    },
    aliases: ['iframe', 'htmlf', 'frame', 'htmlframe', 'dynamic html', '小网页', '动态html', '动态演示'],
    assets: htmlBlockAssets,
    defaults: () => ({ file: newHtmlFile(), height: HTML_FRAME_DEFAULT_HEIGHT, deck: true, title: tEditor('html.dynamicLabel') }),
    View: LazyHtmlFrameView,
  })
  return () => {
    disposeDirect()
    disposeFrame()
  }
}
