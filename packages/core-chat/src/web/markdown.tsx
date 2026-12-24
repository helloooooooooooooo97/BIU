import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import './chat-thread.css'
import { handleChatRefClick, hydrateChatRefTitles } from './chat-ref.ts'
import { bindCodeCopyClicks, enhanceCodeCopy } from './code-copy.ts'
import { enhanceChatMermaid } from './mermaid-enhance.ts'
import {
  ensureMarkdownHighlight,
  getCachedMarkdownHtml,
  isMarkdownHighlightReady,
  onMarkdownHighlightReady,
  parseMarkdownLiveParts,
  parseMarkdownSync,
} from './markdown-render.ts'
import { reconcileLiveMarkdownDom, useSmoothedStreamText } from './stream-smooth.tsx'

/**
 * 已定稿前缀容器：只在 frozenHtml 字符串变化时更新 innerHTML 并按需补充一次代码复制按钮。
 * 60Hz 流式追加尾部段落时 frozenHtml 引用完全不变，本组件零重绘，前文 DOM 与文本选区绝不丢失。
 */
const FrozenMarkdownHtml = memo(function FrozenMarkdownHtml({
  html,
  hasPre,
  hasMermaid,
  hasNeedsTitle,
}: {
  html: string
  hasPre: boolean
  hasMermaid: boolean
  hasNeedsTitle: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!hasPre) return
    const el = ref.current
    if (!el) return
    enhanceCodeCopy(el)
    if (!hasMermaid) return
    return enhanceChatMermaid(el)
  }, [html, hasPre, hasMermaid])

  useLayoutEffect(() => {
    if (!hasNeedsTitle) return
    const el = ref.current
    if (!el) return
    return hydrateChatRefTitles(el)
  }, [html, hasNeedsTitle])

  return (
    <div
      ref={ref}
      className="chat-md-frozen"
      data-testid="chat-md-frozen"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
})

/** 尾部正在流式增长的段落/未闭合围栏：增量 DOM 对账 + 新到达词段柔焦淡入，不触碰已定稿前缀 DOM。 */
const LiveMarkdownHtml = memo(function LiveMarkdownHtml({ html }: { html: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const animateNew = mountedRef.current
    mountedRef.current = true
    reconcileLiveMarkdownDom(el, html, animateNew)
  }, [html])

  return (
    <div
      ref={ref}
      className="chat-md-live"
      data-testid="chat-md-live"
    />
  )
})

/**
 * 对话气泡内的 Markdown（GFM）。
 *
 * 定稿后：渲染期同步取 LRU 缓存；未命中则同步 parse 一次并写入缓存。
 * 虚表滚走再滚回 = 同 text 必命中缓存 → 首帧就是 HTML，不再闪「加载一下」。
 * 代码高亮：仅当渲染结果含 <pre> 时按需异步加载 highlight.js，首帧零阻塞。
 * 流式：已闭合的段落与 ``` 代码块挂载到 memo 化的 FrozenMarkdownHtml；
 *       未闭合围栏与当前尾段挂载到 LiveMarkdownHtml，60Hz 流式不重建前文 DOM、不重绑事件委托。
 */
function resolveMarkdownParts(
  text: string,
  streaming: boolean,
  _hlVersion: number,
): { frozenHtml: string; liveHtml: string } {
  if (!text) return { frozenHtml: '', liveHtml: '' }
  if (streaming) return parseMarkdownLiveParts(text)
  return {
    frozenHtml: getCachedMarkdownHtml(text) ?? parseMarkdownSync(text),
    liveHtml: '',
  }
}

export const MarkdownBody = memo(function MarkdownBody({
  text,
  className = '',
  streaming = false,
}: {
  text: string
  className?: string
  /** 流式中：闭合代码块高亮，未闭合围栏轻量 parse */
  streaming?: boolean
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [hlVersion, setHlVersion] = useState(() => (isMarkdownHighlightReady() ? 1 : 0))
  const displayText = useSmoothedStreamText(text, streaming)

  const hlReady = hlVersion > 0 || isMarkdownHighlightReady()
  const { frozenHtml, liveHtml } = resolveMarkdownParts(displayText, streaming, hlVersion)

  const frozenHasPre = frozenHtml.includes('<pre')
  const frozenHasMermaid = frozenHasPre && /language-mermaid/i.test(frozenHtml)
  const hasPre = frozenHasPre || liveHtml.includes('<pre')
  const frozenHasNeedsTitle = frozenHtml.includes('data-needs-title="1"')
  const hasRefChip = frozenHtml.includes('data-biu-ref=') || liveHtml.includes('data-biu-ref=')

  useEffect(() => {
    if (!hasPre || hlReady) return
    const off = onMarkdownHighlightReady(() => setHlVersion((v) => v + 1))
    void ensureMarkdownHighlight()
    return off
  }, [hasPre, hlReady])

  // 事件委托只绑定一次（当首块 <pre> 出现时），流式帧不再反复解绑/重绑与全量扫 pre
  useEffect(() => {
    if (!hasPre) return
    const root = rootRef.current
    if (!root) return
    return bindCodeCopyClicks(root)
  }, [hasPre])

  if (!text) return null

  return (
    <div
      ref={rootRef}
      className={`chat-md${streaming ? ' chat-md-stream' : ''} ${className}`.trim()}
      onClick={hasRefChip ? handleChatRefClick : undefined}
    >
      {frozenHtml ? (
        <FrozenMarkdownHtml
          html={frozenHtml}
          hasPre={frozenHasPre}
          hasMermaid={frozenHasMermaid}
          hasNeedsTitle={frozenHasNeedsTitle}
        />
      ) : null}
      {liveHtml ? <LiveMarkdownHtml html={liveHtml} /> : null}
    </div>
  )
})
