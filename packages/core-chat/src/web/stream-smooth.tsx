import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'

export const STREAM_TOKEN_CLASS = 'chat-stream-token'
export const STREAM_BLOCK_CLASS = 'chat-stream-block-in'
export const STREAM_FRAME_INTERVAL_MS = 33
const MAX_TOKEN_SPANS_PER_PARENT = 48

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && Boolean(document.hidden)
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * 自适应吐字步长：
 * 缓冲区剩余字符越多，推进速度越快（时间常数 ~90ms），既能抹平后端 60ms 批量推送造成的顿挫，
 * 又绝不会在高速模型下越积越慢。
 */
export function computeAdaptiveStreamStep(remaining: number, dtMs: number): number {
  if (remaining <= 0) return 0
  const clampedDt = Math.max(8, Math.min(48, dtMs))
  const charsPerSec = Math.max(48, remaining * 11)
  return Math.max(1, Math.min(remaining, Math.round((charsPerSec * clampedDt) / 1000)))
}

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  )
}

/**
 * 把推进切点贴合到自然语义边界：
 * - 不切碎 UTF-16 代理对（emoji 等）
 * - 不在短英文单词中间硬拆（向前凑满整词，最多 12 字符）
 * - 不在 `**` / `~~` 双字符分隔符中间硬拆
 */
export function snapStreamBoundary(text: string, from: number, proposedEnd: number): number {
  let end = Math.max(from + 1, Math.min(text.length, proposedEnd))
  if (end >= text.length) return text.length

  // Avoid splitting UTF-16 surrogate pair
  const prevCode = text.charCodeAt(end - 1)
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && end < text.length) {
    end += 1
  }
  if (end >= text.length) return text.length

  // Avoid splitting short ASCII words mid-word
  if (isAsciiWordChar(text.charCodeAt(end - 1)) && isAsciiWordChar(text.charCodeAt(end))) {
    let scan = end
    const limit = Math.min(text.length, end + 12)
    while (scan < limit && isAsciiWordChar(text.charCodeAt(scan))) {
      scan += 1
    }
    if (scan < text.length && !isAsciiWordChar(text.charCodeAt(scan))) {
      end = scan
    } else if (scan === text.length) {
      end = text.length
    }
  }

  // Avoid splitting ** or ~~ delimiters
  if (end < text.length) {
    const ch = text[end - 1]
    if ((ch === '*' || ch === '~') && text[end] === ch) {
      end += 1
    }
  }

  return Math.min(text.length, end)
}

/**
 * 流式平滑文本 Hook：
 * - 首帧挂载或非流式状态直接同步返回全文，确保虚拟列表滚动回挂与切会话零延迟；
 * - 流式期间当 `text` 在尾部增长时，通过 `rAF` 按自适应速度平滑追赶到最新内容；
 * - 流式结束或文本重置（非前缀增长）时立即对齐全文并取消 `rAF`。
 */
export function useSmoothedStreamText(text: string, streaming: boolean): string {
  const [displayed, setDisplayed] = useState(text)
  const displayedRef = useRef(displayed)
  const targetRef = useRef(text)
  const streamingRef = useRef(streaming)
  const rafRef = useRef<number | null>(null)
  const lastTsRef = useRef<number | null>(null)

  const tickRef = useRef<(now: number) => void>(() => undefined)

  useLayoutEffect(() => {
    displayedRef.current = displayed
    targetRef.current = text
    streamingRef.current = streaming
    tickRef.current = (now: number) => {
      rafRef.current = null
      if (!streamingRef.current || isDocumentHidden()) {
        lastTsRef.current = null
        return
      }
      const target = targetRef.current
      const cur = displayedRef.current
      if (!target.startsWith(cur) || cur.length >= target.length) {
        lastTsRef.current = null
        if (cur !== target) setDisplayed(target)
        return
      }
      if (lastTsRef.current !== null && now - lastTsRef.current < STREAM_FRAME_INTERVAL_MS) {
        rafRef.current = requestAnimationFrame((nextNow) => tickRef.current(nextNow))
        return
      }
      const dt = lastTsRef.current !== null ? now - lastTsRef.current : STREAM_FRAME_INTERVAL_MS
      lastTsRef.current = now
      const step = computeAdaptiveStreamStep(target.length - cur.length, dt)
      const nextEnd = snapStreamBoundary(target, cur.length, cur.length + step)
      const next = target.slice(0, nextEnd)
      displayedRef.current = next
      setDisplayed(next)
      if (nextEnd < target.length) {
        rafRef.current = requestAnimationFrame((nextNow) => tickRef.current(nextNow))
      } else {
        lastTsRef.current = null
      }
    }
  })

  const canSmooth =
    streaming &&
    !prefersReducedMotion() &&
    typeof requestAnimationFrame === 'function' &&
    text.length > displayed.length &&
    text.startsWith(displayed)

  useEffect(() => {
    const cancel = () => {
      if (rafRef.current != null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current)
      }
      rafRef.current = null
      lastTsRef.current = null
    }

    if (!streaming || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
      cancel()
      if (displayedRef.current !== text) {
        setDisplayed(text)
      }
      return
    }

    const current = displayedRef.current
    if (!text.startsWith(current)) {
      cancel()
      setDisplayed(text)
      return
    }

    if (text.length <= current.length) {
      cancel()
      return
    }

    if (isDocumentHidden()) {
      cancel()
      return
    }

    if (rafRef.current != null) return

    rafRef.current = requestAnimationFrame((now) => tickRef.current(now))
    return undefined
  }, [text, streaming])

  useEffect(() => {
    if (!streaming || typeof document === 'undefined') return
    const onVisibilityChange = () => {
      if (document.hidden) {
        if (rafRef.current != null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafRef.current)
          rafRef.current = null
        }
        lastTsRef.current = null
        return
      }
      const target = targetRef.current
      const cur = displayedRef.current
      if (
        streamingRef.current &&
        !prefersReducedMotion() &&
        typeof requestAnimationFrame === 'function' &&
        rafRef.current == null &&
        target.startsWith(cur) &&
        cur.length < target.length
      ) {
        lastTsRef.current = null
        rafRef.current = requestAnimationFrame((now) => tickRef.current(now))
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [streaming])

  useEffect(() => {
    return () => {
      if (rafRef.current != null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [])

  // 非流式或重置时在渲染期直接返回最新全文，不留一帧旧值
  if (!streaming || (!canSmooth && !text.startsWith(displayed))) {
    return text
  }
  return displayed
}

function isStreamTokenEl(node: Node | null | undefined): node is HTMLSpanElement {
  return (
    node instanceof Element &&
    node.tagName === 'SPAN' &&
    node.classList.contains(STREAM_TOKEN_CLASS)
  )
}

function normalizedClassWithoutBlock(el: Element): string {
  const raw = el.getAttribute('class')
  if (!raw) return ''
  return raw
    .split(/\s+/)
    .filter((token) => token && token !== STREAM_BLOCK_CLASS)
    .join(' ')
}

function sameElementSignature(existing: Element, incoming: Element): boolean {
  if (existing.tagName !== incoming.tagName) return false
  if (normalizedClassWithoutBlock(existing) !== normalizedClassWithoutBlock(incoming)) return false

  let existingCount = 0
  for (let i = 0; i < existing.attributes.length; i += 1) {
    const attr = existing.attributes[i]!
    if (attr.name === 'class') continue
    existingCount += 1
    if (incoming.getAttribute(attr.name) !== attr.value) return false
  }
  let incomingCount = 0
  for (let i = 0; i < incoming.attributes.length; i += 1) {
    if (incoming.attributes[i]!.name === 'class') continue
    incomingCount += 1
  }
  return existingCount === incomingCount
}

type LogicalTargetItem =
  | { kind: 'text'; nodes: Node[]; text: string }
  | { kind: 'el'; el: Element }

type LogicalSourceItem =
  | { kind: 'text'; text: string }
  | { kind: 'el'; el: Element }

function collectTargetItems(parent: Element): LogicalTargetItem[] {
  const items: LogicalTargetItem[] = []
  let child = parent.firstChild
  while (child) {
    if (child.nodeType === Node.TEXT_NODE || isStreamTokenEl(child)) {
      const nodes: Node[] = []
      let text = ''
      while (child && (child.nodeType === Node.TEXT_NODE || isStreamTokenEl(child))) {
        nodes.push(child)
        text += child.textContent ?? ''
        child = child.nextSibling
      }
      items.push({ kind: 'text', nodes, text })
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      items.push({ kind: 'el', el: child as Element })
      child = child.nextSibling
    } else {
      const dead = child
      child = child.nextSibling
      parent.removeChild(dead)
    }
  }
  return items
}

function collectSourceItems(parent: ParentNode): LogicalSourceItem[] {
  const items: LogicalSourceItem[] = []
  let child = parent.firstChild
  while (child) {
    if (child.nodeType === Node.TEXT_NODE) {
      let text = ''
      while (child && child.nodeType === Node.TEXT_NODE) {
        text += child.textContent ?? ''
        child = child.nextSibling
      }
      if (text) items.push({ kind: 'text', text })
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      items.push({ kind: 'el', el: child as Element })
      child = child.nextSibling
    } else {
      child = child.nextSibling
    }
  }
  return items
}

function createTokenNode(doc: Document, text: string, animate: boolean): Node {
  if (!animate) return doc.createTextNode(text)
  const span = doc.createElement('span')
  span.className = STREAM_TOKEN_CLASS
  span.textContent = text
  return span
}

/** 限制单个父节点内淡入 span 上限，把最早已落定的 span 合并回纯文本节点，保证超长单段流式 DOM 恒定 O(1)。 */
function compactTokenRun(parent: Element, nodes: Node[]) {
  if (nodes.length <= MAX_TOKEN_SPANS_PER_PARENT) return
  const mergeCount = Math.floor(nodes.length / 2)
  let merged = ''
  const first = nodes[0]!
  for (let i = 0; i < mergeCount; i += 1) {
    merged += nodes[i]!.textContent ?? ''
  }
  const textNode = parent.ownerDocument.createTextNode(merged)
  parent.insertBefore(textNode, first)
  for (let i = 0; i < mergeCount; i += 1) {
    const node = nodes[i]!
    if (node.parentNode === parent) parent.removeChild(node)
  }
}

function commonPrefixLength(a: string, b: string): number {
  const len = Math.min(a.length, b.length)
  let i = 0
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i += 1
  return i
}

function reconcileChildren(
  target: Element,
  source: ParentNode,
  inCode: boolean,
  animateNew: boolean,
): void {
  const doc = target.ownerDocument
  const tItems = collectTargetItems(target)
  const sItems = collectSourceItems(source)

  // Drop trailing excess target items first
  for (let i = tItems.length - 1; i >= sItems.length; i -= 1) {
    const excess = tItems[i]!
    if (excess.kind === 'text') {
      for (const node of excess.nodes) {
        if (node.parentNode === target) target.removeChild(node)
      }
    } else if (excess.el.parentNode === target) {
      target.removeChild(excess.el)
    }
  }

  for (let i = 0; i < sItems.length; i += 1) {
    const sItem = sItems[i]!
    const tItem = tItems[i]

    if (!tItem) {
      if (sItem.kind === 'text') {
        target.appendChild(createTokenNode(doc, sItem.text, animateNew && !inCode))
      } else {
        const clone = sItem.el.cloneNode(true) as Element
        const tag = clone.tagName
        if (animateNew && !inCode && tag !== 'PRE' && tag !== 'CODE') {
          clone.classList.add(STREAM_BLOCK_CLASS)
        }
        target.appendChild(clone)
      }
      continue
    }

    if (tItem.kind === 'text' && sItem.kind === 'text') {
      if (tItem.text === sItem.text) continue
      const lastNode = tItem.nodes[tItem.nodes.length - 1]!
      if (animateNew && !inCode && sItem.text.startsWith(tItem.text)) {
        const delta = sItem.text.slice(tItem.text.length)
        if (delta) {
          const span = createTokenNode(doc, delta, true)
          target.insertBefore(span, lastNode.nextSibling)
          tItem.nodes.push(span)
          compactTokenRun(target, tItem.nodes)
        }
        continue
      }
      // Text changed (e.g. inside <code> or after delimiter stabilization)
      const firstNode = tItem.nodes[0]!
      const shared = animateNew && !inCode ? commonPrefixLength(tItem.text, sItem.text) : sItem.text.length
      if (shared > 0) {
        target.insertBefore(doc.createTextNode(sItem.text.slice(0, shared)), firstNode)
      }
      if (shared < sItem.text.length) {
        target.insertBefore(createTokenNode(doc, sItem.text.slice(shared), true), firstNode)
      }
      for (const node of tItem.nodes) {
        if (node.parentNode === target) target.removeChild(node)
      }
      continue
    }

    if (tItem.kind === 'el' && sItem.kind === 'el' && sameElementSignature(tItem.el, sItem.el)) {
      const childInCode = inCode || tItem.el.tagName === 'PRE' || tItem.el.tagName === 'CODE'
      reconcileChildren(tItem.el, sItem.el, childInCode, animateNew)
      continue
    }

    // Mismatched node kind or tag: replace in place without flickering existing prefix
    const anchor = tItem.kind === 'text' ? tItem.nodes[0]! : tItem.el
    if (sItem.kind === 'text') {
      target.insertBefore(createTokenNode(doc, sItem.text, animateNew && !inCode), anchor)
    } else {
      const clone = sItem.el.cloneNode(true) as Element
      const tag = clone.tagName
      const alreadyShown =
        tItem.kind === 'text' &&
        Boolean(clone.textContent) &&
        tItem.text.includes(clone.textContent!.slice(0, Math.min(4, clone.textContent!.length)))
      if (animateNew && !inCode && !alreadyShown && tag !== 'PRE' && tag !== 'CODE') {
        clone.classList.add(STREAM_BLOCK_CLASS)
      }
      target.insertBefore(clone, anchor)
    }
    if (tItem.kind === 'text') {
      for (const node of tItem.nodes) {
        if (node.parentNode === target) target.removeChild(node)
      }
    } else if (tItem.el.parentNode === target) {
      target.removeChild(tItem.el)
    }
  }
}

/**
 * 对尾部流式容器做增量 DOM 对账：
 * 保留已渲染的 DOM 节点和动画状态，只对本帧真正新增的文本/节点附加轻量柔焦淡入动画；
 * 代码块（<pre>/<code>）自动跳过，避免语法闪烁与等宽排版抖动。
 */
export function reconcileLiveMarkdownDom(
  container: HTMLElement,
  nextHtml: string,
  animateNew: boolean,
): void {
  if (!nextHtml) {
    container.textContent = ''
    return
  }
  const tpl = container.ownerDocument.createElement('template')
  tpl.innerHTML = nextHtml
  reconcileChildren(container, tpl.content, false, animateNew)
}

const BLANK_LINE_SPLIT_RE = /\r?\n(?:[ \t]*\r?\n)+/

/** 将纯文本按连续空行拆成段落，避免渲染一整行真·空行；保留段内单换行。 */
export function splitPlainParagraphs(text: string): string[] {
  return text.split(BLANK_LINE_SPLIT_RE).filter((para) => para.trim().length > 0)
}

/** 思考区等纯文本流式视图：复用同套自适应平滑与增量淡入，流式结束后回归纯文本零残留 span。 */
export const StreamingPlainText = memo(function StreamingPlainText({
  text,
  streaming,
  className = '',
  paragraphClassName,
}: {
  text: string
  streaming: boolean
  className?: string
  /** 若提供，则将连续空行拆分为紧挨的 `<p className={paragraphClassName}>` 段落，消除空白整行。 */
  paragraphClassName?: string
}) {
  const smoothed = useSmoothedStreamText(text, streaming)
  const ref = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(false)
  const prevTextRef = useRef('')

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const doc = el.ownerDocument

    if (paragraphClassName) {
      const animateNew = streaming && mountedRef.current
      if (!streaming) {
        mountedRef.current = false
        prevTextRef.current = smoothed
        const frag = doc.createDocumentFragment()
        for (const para of splitPlainParagraphs(smoothed)) {
          const p = doc.createElement('p')
          p.className = paragraphClassName
          p.textContent = para
          frag.appendChild(p)
        }
        el.replaceChildren(frag)
        return
      }
      mountedRef.current = true
      const prev = prevTextRef.current
      if (smoothed === prev && el.childNodes.length > 0) return

      const frag = doc.createDocumentFragment()
      for (const para of splitPlainParagraphs(smoothed)) {
        const p = doc.createElement('p')
        p.className = paragraphClassName
        p.textContent = para
        frag.appendChild(p)
      }
      reconcileChildren(el, frag, false, animateNew)
      prevTextRef.current = smoothed
      return
    }

    if (!streaming) {
      mountedRef.current = false
      prevTextRef.current = smoothed
      el.textContent = smoothed
      return
    }
    const animateNew = mountedRef.current
    mountedRef.current = true
    const prev = prevTextRef.current
    if (smoothed === prev && el.childNodes.length > 0) return

    if (animateNew && prev && smoothed.startsWith(prev)) {
      const delta = smoothed.slice(prev.length)
      if (delta) {
        el.appendChild(createTokenNode(doc, delta, true))
        compactTokenRun(el, Array.from(el.childNodes))
      }
    } else {
      el.textContent = smoothed
    }
    prevTextRef.current = smoothed
  }, [smoothed, streaming, paragraphClassName])

  return <div ref={ref} className={className} />
})
