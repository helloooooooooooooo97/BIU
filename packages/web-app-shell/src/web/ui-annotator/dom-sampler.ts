import {
  normalizeUiRoute,
  type UiCommentComputedStyles,
  type UiCommentRect,
  type UiElementCommentAnchor,
} from '@biu/type-file-system'

export const ANNOTATOR_IGNORE_ATTR = 'data-biu-annotator-ignore'
const ANNOTATOR_IGNORE_SELECTOR = `[${ANNOTATOR_IGNORE_ATTR}], .biu-image-preview`
const PERSISTENT_SHELL_SELECTOR = '.app-side-bar, [data-testid="shell-side-places"], [data-biu-shell-persistent]'
const SKIP_TAGS = new Set(['HTML', 'BODY', 'HEAD', 'SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT'])

const SEMANTIC_CLASS_REJECT_RE =
  /^(?:is-|has-|active|open|hover|focus|selected|disabled|hidden|visible|flex|grid|block|inline|relative|absolute|fixed|sticky|static|overflow-|w-|h-|min-|max-|p-|px-|py-|pt-|pr-|pb-|pl-|m-|mx-|my-|mt-|mr-|mb-|ml-|gap-|text-|bg-|border-|rounded|shadow|z-|size-|shrink|grow|items-|justify-|self-|col-|row-|space-|cursor-|pointer-|select-|opacity-|transition|duration-|animate-)/

function escapeCssIdent(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replace(/([^\w-])/g, '\\$1')
}

function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function clipText(raw: string, max: number): string {
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (normalized.length <= max) return normalized
  return `${normalized.slice(0, Math.max(1, max - 1))}…`
}

export function isAnnotatorIgnoredElement(node: Element | null): boolean {
  if (!node) return true
  return Boolean(node.closest(ANNOTATOR_IGNORE_SELECTOR))
}

/**
 * Resolve the nearest visible HTMLElement under the pointer while ignoring
 * the annotator's own floating UI and non-visual document tags.
 */
export function resolveAnnotatorTarget(start: Element | null): HTMLElement | null {
  if (!start || isAnnotatorIgnoredElement(start)) return null
  let node: Element | null = start
  while (node && node !== document.documentElement) {
    if (isAnnotatorIgnoredElement(node)) return null
    if (node instanceof HTMLElement && !SKIP_TAGS.has(node.tagName)) {
      const rect = node.getBoundingClientRect()
      if (rect.width >= 2 && rect.height >= 2) {
        return node
      }
    }
    node = node.parentElement
  }
  return null
}

function pickSemanticClasses(el: HTMLElement): string[] {
  const raw = typeof el.className === 'string' ? el.className : el.getAttribute('class') ?? ''
  if (!raw.trim()) return []
  const out: string[] = []
  for (const token of raw.trim().split(/\s+/)) {
    if (!token || token.length < 3 || token.length > 48) continue
    if (!/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(token)) continue
    if (SEMANTIC_CLASS_REJECT_RE.test(token)) continue
    out.push(token)
    if (out.length >= 2) break
  }
  return out
}

/**
 * Build a stable CSS selector path prioritizing `data-testid`, then non-numeric `#id`,
 * then semantic class names + `nth-of-type` up to 5 levels deep.
 */
export function buildStableSelector(el: HTMLElement): string {
  const ownTestId = el.getAttribute('data-testid')?.trim()
  if (ownTestId) {
    return `[data-testid="${escapeAttrValue(ownTestId)}"]`
  }
  const ownId = el.id?.trim()
  if (ownId && !/^\d/.test(ownId)) {
    return `#${escapeCssIdent(ownId)}`
  }

  const segments: string[] = []
  let curr: HTMLElement | null = el
  for (let depth = 0; curr && depth < 5 && curr !== document.body && curr !== document.documentElement; depth += 1) {
    const testId = curr.getAttribute('data-testid')?.trim()
    if (testId) {
      segments.unshift(`[data-testid="${escapeAttrValue(testId)}"]`)
      break
    }
    const id = curr.id?.trim()
    if (id && !/^\d/.test(id)) {
      segments.unshift(`#${escapeCssIdent(id)}`)
      break
    }
    const tag = curr.tagName.toLowerCase()
    const semanticClasses = pickSemanticClasses(curr)
    const classPart = semanticClasses.length ? `.${semanticClasses.map(escapeCssIdent).join('.')}` : ''
    const parent: HTMLElement | null = curr.parentElement
    if (parent) {
      const sameTagSiblings = Array.from(parent.children).filter((child) => child.tagName === curr!.tagName)
      if (sameTagSiblings.length > 1) {
        const nth = sameTagSiblings.indexOf(curr) + 1
        segments.unshift(`${tag}${classPart}:nth-of-type(${nth})`)
      } else {
        segments.unshift(`${tag}${classPart}`)
      }
    } else {
      segments.unshift(`${tag}${classPart}`)
    }
    curr = parent
  }

  return segments.join(' > ') || el.tagName.toLowerCase()
}

function readStyle(cs: CSSStyleDeclaration, prop: string): string {
  return (cs.getPropertyValue(prop) || '').trim()
}

function compactBorder(cs: CSSStyleDeclaration): string {
  const width = readStyle(cs, 'border-top-width')
  const style = readStyle(cs, 'border-top-style')
  const color = readStyle(cs, 'border-top-color')
  if (width && style && style !== 'none' && width !== '0px') {
    return [width, style, color].filter(Boolean).join(' ')
  }
  const shorthand = readStyle(cs, 'border')
  if (shorthand && !/^0px\s+none/i.test(shorthand)) return shorthand
  return 'none'
}

/**
 * Sample key visual computed CSS properties from a DOM element for structured UI inspection.
 */
export function sampleElementStyles(el: HTMLElement): UiCommentComputedStyles {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return {}
  }
  const cs = window.getComputedStyle(el)
  const rect = el.getBoundingClientRect()
  const setIf = (raw: string): string | undefined => {
    const clean = raw.trim()
    return clean ? clean : undefined
  }
  const fontSize = setIf(readStyle(cs, 'font-size'))
  const fontWeight = setIf(readStyle(cs, 'font-weight'))
  const lineHeight = setIf(readStyle(cs, 'line-height'))
  const fontFamily = setIf(readStyle(cs, 'font-family'))
  const color = setIf(readStyle(cs, 'color'))
  const backgroundColor = setIf(readStyle(cs, 'background-color'))
  const padding = setIf(readStyle(cs, 'padding'))
  const margin = setIf(readStyle(cs, 'margin'))
  const gap = setIf(readStyle(cs, 'gap'))
  const borderRadius = setIf(readStyle(cs, 'border-radius'))
  const border = setIf(compactBorder(cs))
  const display = setIf(readStyle(cs, 'display'))
  const width = setIf(readStyle(cs, 'width') || (rect.width > 0 ? `${Math.round(rect.width)}px` : ''))
  const height = setIf(readStyle(cs, 'height') || (rect.height > 0 ? `${Math.round(rect.height)}px` : ''))
  const opacityRaw = readStyle(cs, 'opacity')
  const opacity = opacityRaw && opacityRaw !== '1' ? opacityRaw : undefined
  const boxShadowRaw = readStyle(cs, 'box-shadow')
  const boxShadow = boxShadowRaw && boxShadowRaw !== 'none' ? boxShadowRaw : undefined

  return {
    ...(fontSize ? { fontSize } : {}),
    ...(fontWeight ? { fontWeight } : {}),
    ...(lineHeight ? { lineHeight } : {}),
    ...(fontFamily ? { fontFamily } : {}),
    ...(color ? { color } : {}),
    ...(backgroundColor ? { backgroundColor } : {}),
    ...(padding ? { padding } : {}),
    ...(margin ? { margin } : {}),
    ...(gap ? { gap } : {}),
    ...(borderRadius ? { borderRadius } : {}),
    ...(border ? { border } : {}),
    ...(display ? { display } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(opacity ? { opacity } : {}),
    ...(boxShadow ? { boxShadow } : {}),
  }
}

export function extractElementHoverLabel(el: HTMLElement): { label: string; sizeText: string } {
  const rect = el.getBoundingClientRect()
  const sizeText = `${Math.round(rect.width)}×${Math.round(rect.height)}`
  const testId = el.getAttribute('data-testid')?.trim()
  if (testId) return { label: `@${clipText(testId, 36)}`, sizeText }
  const ownId = el.id?.trim()
  if (ownId) return { label: `#${clipText(ownId, 36)}`, sizeText }
  const tag = el.tagName.toLowerCase()
  const semantic = pickSemanticClasses(el)[0]
  if (semantic) return { label: `${tag}.${clipText(semantic, 32)}`, sizeText }
  const aria = el.getAttribute('aria-label')?.trim()
  if (aria) return { label: `${tag} "${clipText(aria, 28)}"`, sizeText }
  return { label: tag, sizeText }
}

export function captureUiElementAnchor(
  el: HTMLElement,
  route: string,
  clientX?: number,
  clientY?: number,
): UiElementCommentAnchor {
  const rect = el.getBoundingClientRect()
  const vw = typeof window !== 'undefined' ? Math.round(window.innerWidth || 0) : 0
  const vh = typeof window !== 'undefined' ? Math.round(window.innerHeight || 0) : 0
  const clamp = (n: number) => Math.max(0, Math.min(1, Math.round(n * 1000) / 1000))
  const offsetRatioX =
    clientX !== undefined && rect.width > 0 ? clamp((clientX - rect.left) / rect.width) : 0.85
  const offsetRatioY =
    clientY !== undefined && rect.height > 0 ? clamp((clientY - rect.top) / rect.height) : 0.15

  const testId = el.getAttribute('data-testid')?.trim() || undefined
  const rawText = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
  const textPreview = rawText ? clipText(rawText, 100) : undefined

  const normalizedRect: UiCommentRect = {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.max(0, Math.round(rect.width)),
    height: Math.max(0, Math.round(rect.height)),
    viewportW: vw,
    viewportH: vh,
  }

  return {
    kind: 'ui-element',
    route: normalizeUiRoute(route, true),
    selector: buildStableSelector(el),
    ...(testId ? { testId } : {}),
    tagName: el.tagName.toLowerCase(),
    ...(textPreview ? { textPreview } : {}),
    rect: normalizedRect,
    computedStyles: sampleElementStyles(el),
    offsetRatioX,
    offsetRatioY,
  }
}

function isVisibleInLayout(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

/**
 * Locate the DOM element referenced by a `UiElementCommentAnchor` with multi-tier fallback:
 * 1. `data-testid`
 * 2. CSS `selector`
 * 3. Unique visible `<tagName>` matching `textPreview`
 */
export function locateUiAnchorElement(anchor: UiElementCommentAnchor): HTMLElement | null {
  if (typeof document === 'undefined') return null

  if (anchor.testId) {
    try {
      const el = document.querySelector<HTMLElement>(`[data-testid="${escapeAttrValue(anchor.testId)}"]`)
      if (el && !isAnnotatorIgnoredElement(el) && isVisibleInLayout(el)) return el
    } catch {
      /* ignore invalid selector */
    }
  }

  if (anchor.selector) {
    try {
      const el = document.querySelector<HTMLElement>(anchor.selector)
      if (el && !isAnnotatorIgnoredElement(el) && isVisibleInLayout(el)) return el
    } catch {
      /* ignore invalid selector */
    }
  }

  if (anchor.textPreview && anchor.tagName) {
    try {
      const candidates = Array.from(document.querySelectorAll<HTMLElement>(anchor.tagName)).filter((node) => {
        if (isAnnotatorIgnoredElement(node) || !isVisibleInLayout(node)) return false
        const text = clipText(node.innerText || node.textContent || node.getAttribute('aria-label') || '', 100)
        return text === anchor.textPreview
      })
      if (candidates.length === 1) return candidates[0]!
    } catch {
      /* ignore */
    }
  }

  return null
}

export function isPersistentShellElement(el: Element | null): boolean {
  if (!el) return false
  return Boolean(el.closest(PERSISTENT_SHELL_SELECTOR))
}

export function describeUiAnchorTarget(anchor: UiElementCommentAnchor): string {
  if (anchor.textPreview) return anchor.textPreview
  if (anchor.testId) return `@${anchor.testId}`
  if (anchor.selector) return anchor.selector
  return `<${anchor.tagName}>`
}

export type UiPinPosition = {
  left: number
  top: number
  inViewport: boolean
  rect: { left: number; top: number; width: number; height: number }
}

export function computeUiPinPosition(el: HTMLElement, anchor: UiElementCommentAnchor): UiPinPosition {
  const rect = el.getBoundingClientRect()
  const rx = anchor.offsetRatioX ?? 0.85
  const ry = anchor.offsetRatioY ?? 0.15
  const left = rect.left + rect.width * rx
  const top = rect.top + rect.height * ry
  const vw = typeof window !== 'undefined' ? window.innerWidth || 0 : 0
  const vh = typeof window !== 'undefined' ? window.innerHeight || 0 : 0
  const inViewport = rect.bottom >= 0 && rect.right >= 0 && rect.top <= vh && rect.left <= vw
  return {
    left,
    top,
    inViewport,
    rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
  }
}
