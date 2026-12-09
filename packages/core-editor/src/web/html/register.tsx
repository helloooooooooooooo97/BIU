import { lazy, Suspense } from 'react'
import { createPageBlockId } from '../../page-block-fence.ts'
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
    label: '静态HTML',
    blockType: BASIC_BLOCK_TYPE,
    blockTypeLabel: '基础模块',
    hint: 'HTML/CSS 卡片和刊头，不跑脚本；源码用 db_file 写 .html 附件，围栏只写 {"file":"assets/….html"}',
    aliases: ['html', 'html直', '静态html', '排版', '直接渲染', '静态渲染', '静态演示'],
    assets: htmlBlockAssets,
    defaults: () => ({ file: newHtmlFile(), deck: true, title: '静态HTML' }),
    View: LazyHtmlDirectView,
  })
  const disposeFrame = blockEditor.registerBlock({
    kind: 'htmlframe',
    plugin: HTML_BLOCK_PLUGIN_NAME,
    label: '动态HTML',
    blockType: BASIC_BLOCK_TYPE,
    blockTypeLabel: '基础模块',
    hint: '文档内 Shadow 沙箱跑脚本/React，继承全局样式；源码用 db_file 写 .html 附件，围栏只写 {"file":"assets/….html"}',
    aliases: ['iframe', 'htmlf', 'frame', 'htmlframe', '小网页', '动态html', '动态演示'],
    assets: htmlBlockAssets,
    defaults: () => ({ file: newHtmlFile(), height: HTML_FRAME_DEFAULT_HEIGHT, deck: true, title: '动态HTML' }),
    View: LazyHtmlFrameView,
  })
  return () => {
    disposeDirect()
    disposeFrame()
  }
}
