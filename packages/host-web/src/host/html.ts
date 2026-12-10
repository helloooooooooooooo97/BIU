import { load } from 'cheerio'

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'dd', 'details', 'dialog',
  'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'title', 'tr', 'ul',
])
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template'])
const IMAGE_META_NAMES = new Set(['og:image', 'twitter:image'])
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|bmp)(\?|#|$)/i
const IMAGE_MIME_EXT = /(png|jpe?g|gif|webp|svg|avif|bmp)/i
const BROWSER_HEADERS = {
  Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
}

const cleanText = (s: string) => s.replace(/\s+/g, ' ').trim()

export type SearchHit = { url: string; title: string; snippet: string }

interface DomNodeLike {
  type?: string
  name?: string
  data?: string
  attribs?: Record<string, string>
  children?: DomNodeLike[]
}

function extractTextFromDom(root: DomNodeLike, maxChars?: number): string {
  const parts: string[] = []
  let approxLen = 0
  let lastWasSpace = true
  const limit = maxChars && maxChars > 0 ? maxChars : Number.POSITIVE_INFINITY

  const pushSpace = () => {
    if (!lastWasSpace) {
      parts.push(' ')
      approxLen += 1
      lastWasSpace = true
    }
  }

  const pushText = (raw: string) => {
    if (!raw || approxLen >= limit) return
    const cleaned = raw.replace(/\s+/g, ' ')
    const startsSpace = cleaned.startsWith(' ')
    const endsSpace = cleaned.endsWith(' ')
    const trimmed = cleaned.trim()
    if (!trimmed) {
      pushSpace()
      return
    }
    if (startsSpace) pushSpace()
    if (approxLen >= limit) return
    parts.push(trimmed)
    approxLen += trimmed.length
    lastWasSpace = false
    if (endsSpace) pushSpace()
  }

  // Iterative DFS avoids call-stack overflow on maliciously deep DOM nesting (e.g. 5000 nested <div>s).
  const stack: Array<{ node: DomNodeLike; exitBlock?: boolean }> = [{ node: root }]
  while (stack.length > 0 && approxLen < limit) {
    const frame = stack.pop()!
    if (frame.exitBlock) {
      pushSpace()
      continue
    }
    const node = frame.node
    if (node.type === 'text') {
      if (node.data) pushText(node.data)
      continue
    }
    const tag = node.name?.toLowerCase()
    if (tag && SKIP_TAGS.has(tag)) continue
    const isBlock = Boolean(tag && BLOCK_TAGS.has(tag))
    if (isBlock) pushSpace()
    const children = node.children
    if (children && children.length > 0) {
      if (isBlock) stack.push({ node, exitBlock: true })
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push({ node: children[i]! })
      }
    }
  }

  return parts.join('').trim()
}

function collectImagesFromDom(root: DomNodeLike, pageUrl: string, limit: number): string[] {
  const metaUrls: string[] = []
  const imgUrls: string[] = []
  const stack: DomNodeLike[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    const tag = node.name?.toLowerCase()
    if (tag === 'meta' && node.attribs) {
      const prop = (node.attribs.property ?? node.attribs.name ?? '').toLowerCase()
      if (IMAGE_META_NAMES.has(prop) && node.attribs.content) {
        metaUrls.push(node.attribs.content)
      }
    } else if (tag === 'img' && node.attribs?.src && imgUrls.length < limit * 4) {
      imgUrls.push(node.attribs.src)
    }
    const children = node.children
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push(children[i]!)
      }
    }
  }
  const out = new Set<string>()
  const push = (raw?: string) => {
    const href = raw?.trim()
    if (!href || out.size >= limit || href.startsWith('data:')) return
    try {
      const url = new URL(href, pageUrl)
      if (url.protocol === 'http:' || url.protocol === 'https:') out.add(url.href)
    } catch {
      /* ignore invalid url */
    }
  }
  for (const raw of metaUrls) {
    push(raw)
    if (out.size >= limit) break
  }
  if (out.size < limit) {
    for (const raw of imgUrls) {
      push(raw)
      if (out.size >= limit) break
    }
  }
  return [...out]
}

export function stripTags(html: string): string {
  if (!html) return ''
  const $ = load(html)
  const root = $.root()[0] as unknown as DomNodeLike | undefined
  if (!root) return ''
  return extractTextFromDom(root)
}

/** Single-pass HTML text + image extraction (avoids parsing large HTML DOMs twice or mutating nodes). */
export function extractHtmlContentAndImages(
  html: string,
  pageUrl: string,
  opts?: { maxChars?: number; imageLimit?: number },
): { content: string; images: string[] } {
  if (!html) return { content: '', images: [] }
  const $ = load(html)
  const root = $.root()[0] as unknown as DomNodeLike | undefined
  if (!root) return { content: '', images: [] }
  const content = extractTextFromDom(root, opts?.maxChars)
  const images = collectImagesFromDom(root, pageUrl, opts?.imageLimit ?? 12)
  return { content, images }
}

export function unwrapDuckHref(href: string) {
  try {
    const url = new URL(href, 'https://duckduckgo.com')
    return url.searchParams.get('uddg') || url.href
  } catch {
    return href
  }
}

export function unwrapBingHref(href: string) {
  try {
    const url = new URL(href, 'https://www.bing.com')
    const raw = url.searchParams.get('u')
    if (raw?.startsWith('a1')) return Buffer.from(raw.slice(2), 'base64').toString('utf8')
    return /^https?:/i.test(href) && !/bing\.com\/ck\//i.test(href) ? href : url.href
  } catch {
    return href
  }
}

export function parseDuckDuckGoHtml(html: string): SearchHit[] {
  const $ = load(html)
  const hits = new Map<string, SearchHit>()
  let current: SearchHit | null = null
  $('a.result__a, .result__snippet').each((_, el) => {
    const $el = $(el)
    if ($el.is('a.result__a')) {
      const url = unwrapDuckHref($el.attr('href') ?? '')
      const title = cleanText($el.text())
      current = title && url && !hits.has(url) ? { title, url, snippet: '' } : null
      if (current) hits.set(url, current)
    } else if (current && !current.snippet) {
      current.snippet = cleanText($el.text())
    }
  })
  return [...hits.values()]
}

export function parseBingHtml(html: string): SearchHit[] {
  const $ = load(html)
  const hits = new Map<string, SearchHit>()
  $('li.b_algo').each((_, el) => {
    const $item = $(el)
    const $link = $item.find('h2 a[href]').first()
    const url = unwrapBingHref($link.attr('href') ?? '')
    const title = cleanText($link.text())
    if (title && /^https?:/i.test(url) && !/bing\.com\/(ck|search|aclick)/i.test(url) && !hits.has(url)) {
      hits.set(url, { title, url, snippet: cleanText($item.find('p').first().text()) })
    }
  })
  return [...hits.values()]
}

export function parseWikiOpenSearch(raw: unknown): SearchHit[] {
  if (!Array.isArray(raw) || !Array.isArray(raw[1]) || !Array.isArray(raw[3])) return []
  const snippets = Array.isArray(raw[2]) ? raw[2] : []
  return raw[1].flatMap((t, i) => {
    const title = String(t ?? '').trim()
    const url = String(raw[3][i] ?? '').trim()
    return title && url ? [{ title, url, snippet: String(snippets[i] ?? '').trim() }] : []
  })
}

export const fetchHeaders = (extra?: Record<string, string>) => ({ ...BROWSER_HEADERS, ...extra })

export function looksLikeImageUrl(raw: string) {
  try {
    return IMAGE_EXT.test(new URL(raw).pathname)
  } catch {
    return IMAGE_EXT.test(raw)
  }
}

export const isImageContentType = (type: string) => type.toLowerCase().startsWith('image/')

export function extForImage(type: string, url: string) {
  const match = IMAGE_MIME_EXT.exec(type) ?? IMAGE_EXT.exec(url)
  return match ? `.${match[1]!.toLowerCase().replace('jpeg', 'jpg')}` : '.bin'
}

export function extractPageImages(html: string, pageUrl: string, limit = 12): string[] {
  if (!html) return []
  const $ = load(html)
  const root = $.root()[0] as unknown as DomNodeLike | undefined
  if (!root) return []
  return collectImagesFromDom(root, pageUrl, limit)
}

export function combineSignals(signal?: AbortSignal, timeoutMs = 12_000) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}
