import { load, type Cheerio } from 'cheerio'

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'caption',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'title',
  'tr',
  'ul',
])

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template'])

type DomLikeNode = {
  type?: string
  name?: string
  data?: string
  children?: unknown[]
}

function collectVisibleText(node: DomLikeNode, chunks: string[]): void {
  if (node.type === 'text') {
    if (node.data) chunks.push(node.data)
    return
  }
  const tag = node.name?.toLowerCase()
  if (tag && SKIP_TAGS.has(tag)) return
  const isBlock = Boolean(tag && BLOCK_TAGS.has(tag))
  if (isBlock) chunks.push(' ')
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      if (child && typeof child === 'object') {
        collectVisibleText(child as DomLikeNode, chunks)
      }
    }
  }
  if (isBlock) chunks.push(' ')
}

function extractSelectionText(selection: Cheerio<unknown>): string {
  const chunks: string[] = []
  selection.each((_, node) => {
    if (node && typeof node === 'object') {
      collectVisibleText(node as DomLikeNode, chunks)
    }
  })
  return chunks.join('').replace(/\s+/g, ' ').trim()
}

export function stripTags(html: string): string {
  if (!html) return ''
  const isFullDoc = /<(?:!doctype|html|head|body)\b/i.test(html)
  const $ = load(html, null, isFullDoc)
  return extractSelectionText($.root())
}

export type SearchHit = { url: string; title: string; snippet: string }

export function unwrapDuckHref(href: string) {
  try {
    const url = new URL(href, 'https://duckduckgo.com')
    const uddg = url.searchParams.get('uddg')
    if (uddg) return uddg
    return url.href
  } catch {
    return href
  }
}

export function unwrapBingHref(href: string) {
  try {
    const url = new URL(href, 'https://www.bing.com')
    const raw = url.searchParams.get('u')
    if (raw?.startsWith('a1')) {
      return Buffer.from(raw.slice(2), 'base64').toString('utf8')
    }
    if (/^https?:/i.test(href) && !/bing\.com\/ck\//i.test(href)) return href
    return url.href
  } catch {
    return href
  }
}

export function parseDuckDuckGoHtml(html: string): SearchHit[] {
  const $ = load(html)
  const hits: SearchHit[] = []
  const seen = new Set<string>()
  let current: SearchHit | null = null

  $('a.result__a, .result__snippet').each((_, el) => {
    const $el = $(el)
    if ($el.is('a.result__a')) {
      const url = unwrapDuckHref($el.attr('href') ?? '')
      const title = extractSelectionText($el)
      if (!title || !url || seen.has(url)) {
        current = null
        return
      }
      seen.add(url)
      current = { title, url, snippet: '' }
      hits.push(current)
    } else if (current && !current.snippet) {
      current.snippet = extractSelectionText($el)
    }
  })

  return hits
}

export function parseBingHtml(html: string): SearchHit[] {
  const $ = load(html)
  const hits: SearchHit[] = []
  const seen = new Set<string>()

  $('li.b_algo').each((_, el) => {
    const $item = $(el)
    const $link = $item.find('h2 a[href]').first()
    if (!$link.length) return
    const url = unwrapBingHref($link.attr('href') ?? '')
    const title = extractSelectionText($link)
    const snippet = extractSelectionText($item.find('p').first())
    if (!title || !/^https?:/i.test(url) || /bing\.com\/(ck|search|aclick)/i.test(url) || seen.has(url)) return
    seen.add(url)
    hits.push({ title, url, snippet })
  })

  return hits
}

export function parseWikiOpenSearch(raw: unknown): SearchHit[] {
  if (!Array.isArray(raw) || raw.length < 4) return []
  const titles = raw[1]
  const snippets = raw[2]
  const urls = raw[3]
  if (!Array.isArray(titles) || !Array.isArray(urls)) return []
  const hits: SearchHit[] = []
  for (let i = 0; i < titles.length; i += 1) {
    const title = String(titles[i] ?? '').trim()
    const url = String(urls[i] ?? '').trim()
    const snippet = String(Array.isArray(snippets) ? snippets[i] ?? '' : '').trim()
    if (!title || !url) continue
    hits.push({ title, url, snippet })
  }
  return hits
}

const BROWSER_HEADERS = {
  Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
}

export function fetchHeaders(extra?: Record<string, string>) {
  return { ...BROWSER_HEADERS, ...extra }
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|bmp)(\?|#|$)/i

export function looksLikeImageUrl(raw: string) {
  try {
    return IMAGE_EXT.test(new URL(raw).pathname)
  } catch {
    return IMAGE_EXT.test(raw)
  }
}

export function isImageContentType(type: string) {
  return type.toLowerCase().startsWith('image/')
}

export function extForImage(type: string, url: string) {
  const mime = type.toLowerCase()
  if (mime.includes('png')) return '.png'
  if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg'
  if (mime.includes('gif')) return '.gif'
  if (mime.includes('webp')) return '.webp'
  if (mime.includes('svg')) return '.svg'
  if (mime.includes('avif')) return '.avif'
  if (mime.includes('bmp')) return '.bmp'
  const match = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i.exec(url.split('?')[0] ?? '')
  return match ? match[0].toLowerCase().replace('jpeg', 'jpg') : '.bin'
}

export function extractPageImages(html: string, pageUrl: string, limit = 12): string[] {
  const $ = load(html)
  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: string | undefined) => {
    if (!raw || out.length >= limit) return
    const href = raw.trim()
    if (!href || href.startsWith('data:')) return
    let url: URL
    try {
      url = new URL(href, pageUrl)
    } catch {
      return
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return
    if (seen.has(url.href)) return
    seen.add(url.href)
    out.push(url.href)
  }

  $('meta[content]').each((_, el) => {
    if (out.length >= limit) return false
    const $el = $(el)
    const key = ($el.attr('property') ?? $el.attr('name') ?? '').trim().toLowerCase()
    if (key === 'og:image' || key === 'twitter:image') {
      push($el.attr('content'))
    }
    return undefined
  })

  if (out.length < limit) {
    $('img[src]').each((_, el) => {
      if (out.length >= limit) return false
      push($(el).attr('src'))
      return undefined
    })
  }

  return out
}

export function combineSignals(signal?: AbortSignal, timeoutMs = 12_000) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}
