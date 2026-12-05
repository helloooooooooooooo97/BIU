import { load } from 'cheerio'

const BLOCK_SEL =
  'address,article,aside,blockquote,br,caption,dd,details,dialog,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hgroup,hr,li,main,nav,ol,p,pre,section,summary,table,tbody,td,tfoot,th,thead,title,tr,ul'
const IMAGE_META_SEL =
  'meta[property="og:image" i][content],meta[name="og:image" i][content],meta[property="twitter:image" i][content],meta[name="twitter:image" i][content]'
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

export function stripTags(html: string): string {
  if (!html) return ''
  const $ = load(html)
  $('script,style,noscript,template').remove()
  $(BLOCK_SEL).before(' ').after(' ')
  return cleanText($.root().text())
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
  const $ = load(html)
  const out = new Set<string>()
  const push = (raw?: string) => {
    const href = raw?.trim()
    if (!href || out.size >= limit || href.startsWith('data:')) return
    try {
      const url = new URL(href, pageUrl)
      if (url.protocol === 'http:' || url.protocol === 'https:') out.add(url.href)
    } catch { /* ignore invalid url */ }
  }
  $(IMAGE_META_SEL).each((_, el) => { push($(el).attr('content')); return out.size < limit })
  if (out.size < limit) $('img[src]').each((_, el) => { push($(el).attr('src')); return out.size < limit })
  return [...out]
}

export function combineSignals(signal?: AbortSignal, timeoutMs = 12_000) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}
