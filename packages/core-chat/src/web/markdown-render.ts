import DOMPurify from 'dompurify'
import { Marked, marked } from 'marked'
import { BoundedMap } from '@biu/web-client/cache'
import { enhanceChatRefHtml, parseChatRefPath } from './chat-ref.ts'

marked.setOptions({
  gfm: true,
  breaks: false,
  async: false,
})

let highlightReady = false
let highlightLoadPromise: Promise<void> | null = null
const highlightListeners = new Set<() => void>()

export function isMarkdownHighlightReady(): boolean {
  return highlightReady
}

/** 仅当消息真正出现代码块时才按需加载 highlight.js（~292 kB），纯文本聊天零下载开销。 */
export function ensureMarkdownHighlight(): Promise<void> {
  if (highlightReady) return Promise.resolve()
  if (!highlightLoadPromise) {
    highlightLoadPromise = import('./markdown-highlight.ts')
      .then((mod) => {
        marked.use(mod.markdownHighlight)
        highlightReady = true
        htmlCache.clear()
        streamFrozenCache.clear()
        for (const fn of highlightListeners) {
          try {
            fn()
          } catch {
            /* isolate subscriber errors */
          }
        }
      })
      .catch(() => {
        highlightLoadPromise = null
      })
  }
  return highlightLoadPromise
}

export function onMarkdownHighlightReady(listener: () => void): () => void {
  highlightListeners.add(listener)
  return () => {
    highlightListeners.delete(listener)
  }
}

/** 流式预览：不走 highlight.js，避免每帧高亮整段代码块。 */
const liveMarked = new Marked({
  gfm: true,
  breaks: false,
  async: false,
})

if (typeof window !== 'undefined') {
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const refAttr = node.getAttribute('data-biu-ref')
      if (refAttr !== null) {
        const parsedRef = parseChatRefPath(refAttr)
        const rawHref = node.getAttribute('href') ?? ''
        const parsedHref = parseChatRefPath(rawHref, { allowQueryOrHash: true })
        if (parsedRef && parsedHref && parsedRef.ref === parsedHref.ref) {
          node.setAttribute('href', parsedRef.href)
          node.setAttribute('data-biu-ref', parsedRef.ref)
          node.setAttribute('data-kind', parsedRef.kind)
          if (node.getAttribute('data-needs-title') !== '1') {
            node.removeAttribute('data-needs-title')
          }
          node.removeAttribute('target')
          node.removeAttribute('rel')
          return
        }
        node.removeAttribute('data-biu-ref')
        node.removeAttribute('data-kind')
        node.removeAttribute('data-needs-title')
        node.classList.remove('biu-ref-chip')
      }
      node.setAttribute('target', '_blank')
      node.setAttribute('rel', 'noreferrer noopener')
    }
  })
}

const CACHE_LIMIT = 1200

/** text → 已消毒 HTML；虚表卸载再挂时同步命中，首帧即可贴 HTML */
const htmlCache = new BoundedMap<string, string>(CACHE_LIMIT)

const STREAM_FROZEN_CACHE_LIMIT = 8

/** 流式前缀增量缓存（有界 LRU）：支持多个并发流式 MarkdownBody 实例互不踩踏，把流式长文从 O(N²) 降到 O(N)。 */
const streamFrozenCache = new BoundedMap<string, { prefix: string; html: string }>(STREAM_FROZEN_CACHE_LIMIT)

function streamCacheKey(frozen: string): string {
  return frozen.slice(0, 64)
}

function touchCache(text: string, html: string) {
  htmlCache.set(text, html)
}

export function getCachedMarkdownHtml(text: string): string | undefined {
  return htmlCache.get(text)
}

export function sanitizeMarkdownHtml(dirty: string): string {
  return DOMPurify.sanitize(dirty, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ['target', 'rel', 'data-biu-ref', 'data-kind', 'data-needs-title'],
  })
}

export function parseMarkdownSync(text: string): string {
  const dirty = marked.parse(text, { async: false }) as string
  const html = sanitizeMarkdownHtml(enhanceChatRefHtml(dirty))
  touchCache(text, html)
  return html
}

const FENCE_RE = /^ {0,3}```/gm

function fenceStarts(text: string): number[] {
  if (!text.includes('```')) return []
  const starts: number[] = []
  const re = new RegExp(FENCE_RE.source, FENCE_RE.flags)
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) starts.push(m.index)
  return starts
}

function lineEndAfter(text: string, index: number): number {
  const nl = text.indexOf('\n', index)
  return nl === -1 ? text.length : nl + 1
}

/**
 * 已闭合的围栏和已闭合的段落（`\n\n`）都可以定稿复用；
 * 最后一个未闭合 ``` 或最后一个正在增长的段落只做轻量 parse，避免每帧重解析整篇长文。
 */
export function splitStreamingMarkdown(text: string): { frozen: string; live: string } {
  const starts = fenceStarts(text)
  if (starts.length % 2 === 1) {
    const openAt = starts[starts.length - 1]!
    return { frozen: text.slice(0, openAt), live: text.slice(openAt) }
  }
  const fenceEnd = starts.length > 0 ? lineEndAfter(text, starts[starts.length - 1]!) : 0
  const paraEnd = text.lastIndexOf('\n\n')
  const cut = paraEnd >= fenceEnd ? paraEnd + 2 : fenceEnd
  if (cut <= 0) return { frozen: '', live: text }
  return { frozen: text.slice(0, cut), live: text.slice(cut) }
}

/**
 * 稳定流式尾段 Markdown：
 * 1. 未闭合的 ``` 补上结束围栏，防止后续正文被整段吞进代码块；
 * 2. 代码围栏外自动稳定未闭合的行内 ` / ** / ~~，避免字面符号闪现后突然跳变。
 */
export function stabilizeStreamingMarkdown(text: string): string {
  if (!text) return text
  const starts = fenceStarts(text)
  if (starts.length % 2 === 1) return `${text}\n\`\`\``

  const fenceEnd = starts.length > 0 ? lineEndAfter(text, starts[starts.length - 1]!) : 0
  const prefix = text.slice(0, fenceEnd)
  let tail = text.slice(fenceEnd)
  if (!tail) return text

  let inCode = false
  let codeTicks = 0
  let lastCodeAt = -1
  let boldOpen = false
  let lastBoldAt = -1
  let strikeOpen = false
  let lastStrikeAt = -1

  for (let i = 0; i < tail.length; i += 1) {
    const ch = tail[i]!
    if (ch === '\\' && !inCode) {
      i += 1
      continue
    }
    if (ch === '`') {
      let len = 1
      while (i + len < tail.length && tail[i + len] === '`') len += 1
      if (!inCode) {
        inCode = true
        codeTicks = len
        lastCodeAt = i
      } else if (len === codeTicks) {
        inCode = false
        codeTicks = 0
        lastCodeAt = -1
      }
      i += len - 1
      continue
    }
    if (inCode) continue
    if (ch === '*' && tail[i + 1] === '*') {
      boldOpen = !boldOpen
      lastBoldAt = boldOpen ? i : -1
      i += 1
      continue
    }
    if (ch === '~' && tail[i + 1] === '~') {
      strikeOpen = !strikeOpen
      lastStrikeAt = strikeOpen ? i : -1
      i += 1
      continue
    }
  }

  if (inCode && lastCodeAt >= 0) {
    const after = tail.slice(lastCodeAt + codeTicks)
    tail = after ? `${tail}${'`'.repeat(codeTicks)}` : tail.slice(0, lastCodeAt)
    return prefix + tail
  }

  const unclosed: Array<{ at: number; marker: string }> = []
  if (boldOpen && lastBoldAt >= 0) unclosed.push({ at: lastBoldAt, marker: '**' })
  if (strikeOpen && lastStrikeAt >= 0) unclosed.push({ at: lastStrikeAt, marker: '~~' })
  unclosed.sort((a, b) => b.at - a.at)

  for (const item of unclosed) {
    const after = tail.slice(item.at + item.marker.length)
    if (!after.trim()) {
      tail = tail.slice(0, item.at)
    } else {
      tail += item.marker
    }
  }

  return prefix + tail
}

function parseLiveFragment(text: string): string {
  if (!text) return ''
  const dirty = liveMarked.parse(stabilizeStreamingMarkdown(text), { async: false }) as string
  return sanitizeMarkdownHtml(enhanceChatRefHtml(dirty))
}

function resolveStreamFrozenHtml(frozen: string): string {
  if (!frozen) return ''
  const key = streamCacheKey(frozen)
  const direct = streamFrozenCache.get(key)
  if (direct?.prefix === frozen) return direct.html
  const cached = getCachedMarkdownHtml(frozen)
  if (cached != null) {
    streamFrozenCache.set(key, { prefix: frozen, html: cached })
    return cached
  }

  let bestKey: string | null = null
  let bestEntry: { prefix: string; html: string } | null = null
  if (direct && direct.prefix && frozen.startsWith(direct.prefix)) {
    bestKey = key
    bestEntry = direct
  } else {
    for (const [k, entry] of streamFrozenCache.entries()) {
      if (entry.prefix === frozen) {
        streamFrozenCache.get(k)
        return entry.html
      }
      if (entry.prefix && frozen.startsWith(entry.prefix)) {
        if (!bestEntry || entry.prefix.length > bestEntry.prefix.length) {
          bestKey = k
          bestEntry = entry
        }
      }
    }
  }

  if (bestEntry) {
    const delta = frozen.slice(bestEntry.prefix.length)
    const dirty = marked.parse(delta, { async: false }) as string
    const html = bestEntry.html + sanitizeMarkdownHtml(enhanceChatRefHtml(dirty))
    if (bestKey && bestKey !== key) streamFrozenCache.delete(bestKey)
    streamFrozenCache.set(key, { prefix: frozen, html })
    if (frozen.includes('```')) touchCache(frozen, html)
    return html
  }
  const dirty = marked.parse(frozen, { async: false }) as string
  const html = sanitizeMarkdownHtml(enhanceChatRefHtml(dirty))
  streamFrozenCache.set(key, { prefix: frozen, html })
  if (frozen.includes('```')) touchCache(frozen, html)
  return html
}

/**
 * 流式预览拆分：返回已定稿前缀 HTML（跨帧引用稳定）与正在增长的尾部 HTML，
 * 供 MarkdownBody 挂载到两个互不干扰的兄弟 DOM 容器，避免 60Hz 流式冲毁前文 DOM 与选区。
 */
export function parseMarkdownLiveParts(text: string): { frozenHtml: string; liveHtml: string } {
  if (!text) return { frozenHtml: '', liveHtml: '' }
  const { frozen, live } = splitStreamingMarkdown(text)
  return {
    frozenHtml: resolveStreamFrozenHtml(frozen),
    liveHtml: parseLiveFragment(live),
  }
}

/**
 * 流式预览：闭合代码块与已定稿段落增量缓存；
 * 仅对最后一个正在增长的段落/未闭合围栏做轻量 parse，不把整条未定稿 message 写入 LRU。
 */
export function parseMarkdownLive(text: string): string {
  const { frozenHtml, liveHtml } = parseMarkdownLiveParts(text)
  return frozenHtml + liveHtml
}

/** 测试用：清空缓存 */
export function resetMarkdownRenderForTests() {
  htmlCache.clear()
  streamFrozenCache.clear()
}
