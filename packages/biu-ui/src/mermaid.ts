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

export const MERMAID_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'

export const MERMAID_FONT_SIZE = '13px'

const DARK_THEME_VARIABLES: Record<string, string | boolean> = {
  darkMode: true,
  background: '#191919',
  fontFamily: MERMAID_FONT_FAMILY,
  fontSize: MERMAID_FONT_SIZE,
  primaryColor: '#262626',
  primaryTextColor: '#e5e5e3',
  primaryBorderColor: '#454542',
  secondaryColor: '#222221',
  secondaryTextColor: '#d4d4d4',
  secondaryBorderColor: '#3a3a37',
  tertiaryColor: '#1e1e1d',
  tertiaryTextColor: '#d4d4d4',
  tertiaryBorderColor: '#353532',
  mainBkg: '#262626',
  nodeBorder: '#454542',
  nodeTextColor: '#e5e5e3',
  clusterBkg: '#1d1d1c',
  clusterBorder: '#3a3a37',
  titleColor: '#e5e5e3',
  lineColor: '#7c7b77',
  arrowheadColor: '#8c8b87',
  defaultLinkColor: '#7c7b77',
  textColor: '#d4d4d4',
  edgeLabelBackground: '#202020',
  stateBkg: '#262626',
  stateLabelColor: '#e5e5e3',
  stateEdgeLabelBackground: '#202020',
  stateEdgeLabelColor: '#d4d4d4',
  flowchartEdgeLabelBackground: '#202020',
  flowchartEdgeLabelColor: '#d4d4d4',
  transitionColor: '#7c7b77',
  transitionLabelColor: '#d4d4d4',
  compositeBackground: '#1d1d1c',
  compositeTitleBackground: '#242422',
  compositeTitleColor: '#e5e5e3',
  compositeBorder: '#3a3a37',
  altBackground: '#1f1f1e',
  innerEndBackground: '#d4d4d4',
  specialStateColor: '#9c9b96',
  labelBackgroundColor: '#202020',
  labelBoxBkgColor: '#262626',
  labelBoxBorderColor: '#454542',
  labelTextColor: '#e5e5e3',
  actorBkg: '#262626',
  actorBorder: '#454542',
  actorTextColor: '#e5e5e3',
  actorLineColor: '#4a4a46',
  signalColor: '#8c8b87',
  signalTextColor: '#e5e5e3',
  loopTextColor: '#d4d4d4',
  activationBkgColor: '#30302e',
  activationBorderColor: '#52524e',
  sequenceNumberColor: '#191919',
  noteBkgColor: '#2a261e',
  noteBorderColor: '#5c5236',
  noteTextColor: '#e5dec9',
  errorBkgColor: '#3d1d1f',
  errorTextColor: '#f5b5b0',
}

const LIGHT_THEME_VARIABLES: Record<string, string | boolean> = {
  darkMode: false,
  background: '#ffffff',
  fontFamily: MERMAID_FONT_FAMILY,
  fontSize: MERMAID_FONT_SIZE,
  primaryColor: '#f9f8f7',
  primaryTextColor: '#2c2c2b',
  primaryBorderColor: '#d8d6d0',
  secondaryColor: '#f3f2ef',
  secondaryTextColor: '#2c2c2b',
  secondaryBorderColor: '#d8d6d0',
  tertiaryColor: '#f5f4f1',
  tertiaryTextColor: '#4d4c49',
  tertiaryBorderColor: '#e2e0da',
  mainBkg: '#f9f8f7',
  nodeBorder: '#d8d6d0',
  nodeTextColor: '#2c2c2b',
  clusterBkg: '#f5f4f1',
  clusterBorder: '#e2e0da',
  titleColor: '#2c2c2b',
  lineColor: '#787773',
  arrowheadColor: '#666560',
  defaultLinkColor: '#787773',
  textColor: '#2c2c2b',
  edgeLabelBackground: '#f9f8f7',
  stateBkg: '#f9f8f7',
  stateLabelColor: '#2c2c2b',
  stateEdgeLabelBackground: '#f9f8f7',
  stateEdgeLabelColor: '#4d4c49',
  flowchartEdgeLabelBackground: '#f9f8f7',
  flowchartEdgeLabelColor: '#4d4c49',
  transitionColor: '#787773',
  transitionLabelColor: '#4d4c49',
  compositeBackground: '#f5f4f1',
  compositeTitleBackground: '#efede9',
  compositeTitleColor: '#2c2c2b',
  compositeBorder: '#dfddd7',
  altBackground: '#f5f4f1',
  innerEndBackground: '#2c2c2b',
  specialStateColor: '#4d4c49',
  labelBackgroundColor: '#f9f8f7',
  labelBoxBkgColor: '#f0efed',
  labelBoxBorderColor: '#d8d6d0',
  labelTextColor: '#2c2c2b',
  actorBkg: '#f9f8f7',
  actorBorder: '#d8d6d0',
  actorTextColor: '#2c2c2b',
  actorLineColor: '#cfcdc7',
  signalColor: '#666560',
  signalTextColor: '#2c2c2b',
  loopTextColor: '#4d4c49',
  activationBkgColor: '#ecebe7',
  activationBorderColor: '#cfcdc7',
  sequenceNumberColor: '#ffffff',
  noteBkgColor: '#fdf7c8',
  noteBorderColor: '#e2d78a',
  noteTextColor: '#4a4218',
  errorBkgColor: '#fedfdb',
  errorTextColor: '#bc1123',
}

export function getMermaidThemeVariables(theme: MermaidTheme): Record<string, string | boolean> {
  return { ...(theme === 'dark' ? DARK_THEME_VARIABLES : LIGHT_THEME_VARIABLES) }
}

/** 统一构造 BIU 配色与排版参数；使用 base 主题与固定字体避免 Canvas/SVG 测量偏差。 */
export function buildMermaidConfig(theme: MermaidTheme): Record<string, unknown> {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: 'base',
    fontFamily: MERMAID_FONT_FAMILY,
    fontSize: 13,
    themeVariables: getMermaidThemeVariables(theme),
    flowchart: {
      nodeSpacing: 52,
      rankSpacing: 56,
      padding: 16,
      useMaxWidth: false,
    },
    state: {
      nodeSpacing: 56,
      rankSpacing: 60,
      padding: 14,
      useMaxWidth: false,
    },
    sequence: {
      actorMargin: 52,
      messageMargin: 38,
      boxMargin: 12,
      noteMargin: 12,
      diagramMarginX: 24,
      diagramMarginY: 16,
      useMaxWidth: false,
    },
  }
}

export function sanitizeMermaidSvg(svg: string): string {
  if (typeof window === 'undefined') return svg
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ['foreignObject', 'style'],
    ADD_ATTR: [
      'dominant-baseline',
      'text-anchor',
      'xmlns',
      'xmlns:xlink',
      'xlink:href',
      'marker-end',
      'marker-start',
      'style',
    ],
    // Preserve HTML layout markup inside <foreignObject> while still sanitizing nested XSS vectors.
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form'],
    FORBID_ATTR: [
      'onerror',
      'onload',
      'onclick',
      'onmouseover',
      'onfocus',
      'onblur',
      'onmouseenter',
      'onmouseleave',
    ],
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
        mermaid.initialize(buildMermaidConfig(theme))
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
