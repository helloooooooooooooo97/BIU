import DOMPurify from 'dompurify'

export type MermaidTheme = 'dark' | 'default'

export type MermaidRenderResult = {
  svg: string
  bindFunctions?: (el: Element) => void
}

export type MermaidApi = {
  initialize: (config: Record<string, unknown>) => void
  render: (
    id: string,
    text: string,
    container?: Element,
  ) => Promise<{ svg: string; bindFunctions?: (el: Element) => void }>
}

type MermaidLoader = () => Promise<MermaidApi>

const defaultLoader: MermaidLoader = async () => {
  const mod = await import('mermaid')
  return mod.default as unknown as MermaidApi
}

let activeLoader: MermaidLoader = defaultLoader
let cachedMermaid: MermaidApi | null = null
let mermaidLoadPromise: Promise<MermaidApi> | null = null
let lastAppliedTheme: MermaidTheme | null = null
let renderSeq = 0
let renderQueue: Promise<unknown> = Promise.resolve()

const SVG_CACHE_LIMIT = 64
const svgCache = new Map<string, string>()

function cacheGet(key: string): string | undefined {
  const value = svgCache.get(key)
  if (value === undefined) return undefined
  svgCache.delete(key)
  svgCache.set(key, value)
  return value
}

function cacheSet(key: string, value: string): void {
  if (svgCache.has(key)) svgCache.delete(key)
  svgCache.set(key, value)
  if (svgCache.size > SVG_CACHE_LIMIT) {
    const oldest = svgCache.keys().next().value
    if (oldest !== undefined) svgCache.delete(oldest)
  }
}

export function isMermaidLanguage(language: string | null | undefined): boolean {
  return String(language ?? '').trim().toLowerCase() === 'mermaid'
}

export function getMermaidTheme(): MermaidTheme {
  if (typeof document === 'undefined') return 'default'
  return document.documentElement.classList.contains('dark') ? 'dark' : 'default'
}

const themeListeners = new Set<(theme: MermaidTheme) => void>()
let themeObserver: MutationObserver | null = null
let observedTheme: MermaidTheme | null = null

export function subscribeMermaidTheme(listener: (theme: MermaidTheme) => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {}
  }
  themeListeners.add(listener)
  if (!themeObserver) {
    observedTheme = getMermaidTheme()
    themeObserver = new MutationObserver(() => {
      const next = getMermaidTheme()
      if (next === observedTheme) return
      observedTheme = next
      for (const fn of themeListeners) {
        try {
          fn(next)
        } catch {
          /* isolate subscriber errors */
        }
      }
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
  }
  return () => {
    themeListeners.delete(listener)
    if (themeListeners.size === 0 && themeObserver) {
      themeObserver.disconnect()
      themeObserver = null
      observedTheme = null
    }
  }
}

/** 仅当文档或消息真正出现 Mermaid 代码块时才按需动态加载 mermaid，普通页面零下载开销。 */
export function ensureMermaid(): Promise<MermaidApi> {
  if (cachedMermaid) return Promise.resolve(cachedMermaid)
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = activeLoader()
      .then((api) => {
        cachedMermaid = api
        return api
      })
      .catch((err) => {
        mermaidLoadPromise = null
        throw err
      })
  }
  return mermaidLoadPromise
}

export function isMermaidReady(): boolean {
  return cachedMermaid !== null
}

export function sanitizeMermaidSvg(svg: string): string {
  if (typeof window === 'undefined') return svg
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ['foreignObject'],
    ADD_ATTR: ['dominant-baseline', 'text-anchor', 'xmlns', 'xmlns:xlink', 'xlink:href', 'marker-end', 'marker-start'],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur', 'onmouseenter', 'onmouseleave'],
  })
}

export function formatMermaidError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim() || error.name
  }
  const text = String(error ?? '').trim()
  return text || 'Mermaid syntax error'
}

export function renderMermaidSvg(
  source: string,
  options?: { theme?: MermaidTheme },
): Promise<MermaidRenderResult> {
  const code = source.trim()
  const theme = options?.theme ?? getMermaidTheme()
  if (!code) return Promise.resolve({ svg: '' })

  const cacheKey = `${theme}\0${code}`
  const cached = cacheGet(cacheKey)
  if (cached !== undefined) {
    return Promise.resolve({ svg: cached })
  }

  const task = renderQueue
    .catch(() => {})
    .then(async (): Promise<MermaidRenderResult> => {
      const hitAfterWait = cacheGet(cacheKey)
      if (hitAfterWait !== undefined) {
        return { svg: hitAfterWait }
      }
      const mermaid = await ensureMermaid()
      if (lastAppliedTheme !== theme) {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
          theme,
          fontFamily: 'inherit',
        })
        lastAppliedTheme = theme
      }
      const id = `biu-mermaid-${++renderSeq}`
      try {
        const rendered = await mermaid.render(id, code)
        const svg = sanitizeMermaidSvg(rendered.svg)
        cacheSet(cacheKey, svg)
        return { svg, bindFunctions: rendered.bindFunctions }
      } finally {
        if (typeof document !== 'undefined') {
          document.getElementById(`d${id}`)?.remove()
        }
      }
    })

  renderQueue = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

/** 测试用：替换懒加载实现并清空缓存 */
export function setMermaidLoaderForTests(loader: MermaidLoader | null): void {
  activeLoader = loader ?? defaultLoader
  cachedMermaid = null
  mermaidLoadPromise = null
  lastAppliedTheme = null
  svgCache.clear()
}

export function resetMermaidCacheForTests(): void {
  svgCache.clear()
  lastAppliedTheme = null
}
