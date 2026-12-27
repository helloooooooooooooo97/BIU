import { apiFetch } from '@biu/web-client/api-client'
import { IMAGE_MIMES } from '@biu/biu-ui/clipboard-files'
import { ANNOTATOR_IGNORE_ATTR } from './dom-sampler.ts'

export const ANNOTATOR_IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const ANNOTATOR_MAX_SCREENSHOTS = 6

export type CapturedElementScreenshot = {
  blob: Blob
  width: number
  height: number
  mimeType: 'image/png'
}

const SKIP_CLONE_TAGS = new Set(['SCRIPT', 'NOSCRIPT', 'STYLE', 'IFRAME', 'LINK', 'META', 'TEMPLATE'])
const MAX_CLONED_NODES = 600

const VISUAL_STYLE_PROPS = [
  'box-sizing',
  'display',
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'z-index',
  'flex-direction',
  'flex-wrap',
  'justify-content',
  'justify-items',
  'justify-self',
  'align-items',
  'align-content',
  'align-self',
  'flex',
  'gap',
  'row-gap',
  'column-gap',
  'grid-template-columns',
  'grid-template-rows',
  'width',
  'min-width',
  'max-width',
  'height',
  'min-height',
  'max-height',
  'margin',
  'padding',
  'overflow',
  'overflow-x',
  'overflow-y',
  'color',
  'background-color',
  'background-image',
  'background-size',
  'background-position',
  'background-repeat',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-radius',
  'box-shadow',
  'opacity',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-decoration',
  'text-overflow',
  'white-space',
  'word-break',
  'vertical-align',
  'fill',
  'stroke',
  'stroke-width',
] as const

export function validateAnnotatorImage(file: Blob): string | null {
  if (!file || file.size <= 0) return 'empty'
  if (file.size > ANNOTATOR_IMAGE_MAX_BYTES) return 'too-large'
  const mime = (file.type || '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (mime && !IMAGE_MIMES.has(mime)) return 'unsupported-type'
  return null
}

function safeFileName(name: string): string {
  const base = name.replace(/^.*[/\\]/, '').replace(/[^\p{L}\p{N}._-]+/gu, '-')
  return base || `ui-shot-${Date.now()}.png`
}

function extFromMime(mime: string): string {
  const clean = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (clean === 'image/jpeg') return 'jpg'
  if (clean === 'image/webp') return 'webp'
  if (clean === 'image/gif') return 'gif'
  return 'png'
}

/**
 * Upload a captured or pasted screenshot blob to BIU's content-addressed asset endpoint
 * under `/comments` and return its `/api/db/file/...` URL.
 */
export async function uploadUiAnnotatorImage(blob: Blob, filename?: string): Promise<string | null> {
  if (validateAnnotatorImage(blob)) return null
  const ext = extFromMime(blob.type || 'image/png')
  const rawName = filename?.trim() || `ui-annotator-${Date.now()}.${ext}`
  const hint = `${Date.now()}-${safeFileName(rawName)}`
  const resource = '/comments'
  const res = await apiFetch(`/api/db/file/hash/${encodeURIComponent(hint)}?path=${encodeURIComponent(resource)}`, {
    method: 'PUT',
    headers: {
      'content-type': blob.type || 'image/png',
      'x-biu-resource-path': resource,
    },
    body: blob,
  })
  const body = (await res.json().catch(() => ({}))) as { error?: string; href?: string; name?: string }
  if (!res.ok) {
    throw new Error(body.error || res.statusText || 'upload failed')
  }
  const storedName = body.name || hint
  return body.href || `/api/db/file/${encodeURIComponent(storedName)}`
}

function isSameOriginAssetUrl(rawSrc: string): boolean {
  if (!rawSrc) return true
  if (rawSrc.startsWith('data:') || rawSrc.startsWith('blob:')) return true
  try {
    const resolved = new URL(rawSrc, window.location.href)
    return resolved.origin === window.location.origin
  } catch {
    return false
  }
}

function pickCaptureRoot(
  target: HTMLElement,
  boxLeft: number,
  boxTop: number,
  boxRight: number,
  boxBottom: number,
): HTMLElement {
  let candidate: HTMLElement = target
  let curr: HTMLElement | null = target.parentElement
  while (curr && curr !== document.documentElement) {
    if (curr.classList.contains('biu-float-overlay')) break
    const rect = curr.getBoundingClientRect()
    if (curr.getElementsByTagName('*').length > MAX_CLONED_NODES) break
    candidate = curr
    if (candidate.classList.contains('biu-float')) break
    if (rect.left <= boxLeft && rect.top <= boxTop && rect.right >= boxRight && rect.bottom >= boxBottom) {
      break
    }
    curr = curr.parentElement
  }
  return candidate
}

function resolveBackgroundColor(el: HTMLElement): string {
  let curr: HTMLElement | null = el
  while (curr && curr !== document.documentElement) {
    const bg = window.getComputedStyle(curr).backgroundColor
    if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') return bg
    curr = curr.parentElement
  }
  const bodyBg = document.body ? window.getComputedStyle(document.body).backgroundColor : ''
  if (bodyBg && bodyBg !== 'transparent' && bodyBg !== 'rgba(0, 0, 0, 0)') return bodyBg
  return '#ffffff'
}

const ROOT_OFFSET_RESET_PROPS = new Set(['position', 'top', 'right', 'bottom', 'left', 'margin'])

function cloneSubtreeWithInlineStyles(
  source: Element,
  stripExternalImages: boolean,
  budget: { remaining: number },
  isRoot = false,
): Node | null {
  if (budget.remaining <= 0) return null
  if (SKIP_CLONE_TAGS.has(source.tagName.toUpperCase())) return null
  if (source.hasAttribute(ANNOTATOR_IGNORE_ATTR)) return null
  budget.remaining -= 1

  if (source instanceof HTMLCanvasElement) {
    try {
      const dataUrl = source.toDataURL('image/png')
      const img = document.createElement('img')
      img.src = dataUrl
      const rect = source.getBoundingClientRect()
      img.style.width = `${Math.max(1, Math.round(rect.width))}px`
      img.style.height = `${Math.max(1, Math.round(rect.height))}px`
      img.style.display = 'block'
      return img
    } catch {
      const placeholder = document.createElement('div')
      const rect = source.getBoundingClientRect()
      placeholder.style.width = `${Math.max(1, Math.round(rect.width))}px`
      placeholder.style.height = `${Math.max(1, Math.round(rect.height))}px`
      placeholder.style.background = '#e5e7eb'
      return placeholder
    }
  }

  if (source instanceof HTMLImageElement) {
    const src = source.currentSrc || source.getAttribute('src') || ''
    if (stripExternalImages && !isSameOriginAssetUrl(src)) {
      const placeholder = document.createElement('div')
      const rect = source.getBoundingClientRect()
      placeholder.style.width = `${Math.max(1, Math.round(rect.width))}px`
      placeholder.style.height = `${Math.max(1, Math.round(rect.height))}px`
      placeholder.style.background = '#e5e7eb'
      placeholder.style.display = 'inline-block'
      return placeholder
    }
  }

  const clone = source.cloneNode(false) as Element
  if (clone instanceof HTMLElement || clone instanceof SVGElement) {
    try {
      const cs = window.getComputedStyle(source)
      const pairs: string[] = []
      const pos = cs.getPropertyValue('position').trim()
      const normalizeRootPosition = isRoot && (pos === 'fixed' || pos === 'sticky' || pos === 'absolute')
      for (const prop of VISUAL_STYLE_PROPS) {
        if (isRoot && prop === 'margin') continue
        if (normalizeRootPosition && ROOT_OFFSET_RESET_PROPS.has(prop)) continue
        const val = cs.getPropertyValue(prop)
        if (!val) continue
        if (prop === 'background-image' && stripExternalImages && val.includes('url(')) continue
        pairs.push(`${prop}:${val}`)
      }
      if (isRoot) {
        if (normalizeRootPosition) {
          pairs.push('position:relative', 'top:auto', 'right:auto', 'bottom:auto', 'left:auto')
        }
        pairs.push('margin:0')
      }
      if (pairs.length) clone.setAttribute('style', pairs.join(';'))
    } catch {
      /* ignore */
    }
  }

  if (source instanceof HTMLInputElement && clone instanceof HTMLInputElement) {
    clone.setAttribute('value', source.value)
    if (source.checked) clone.setAttribute('checked', 'checked')
  } else if (source instanceof HTMLTextAreaElement && clone instanceof HTMLTextAreaElement) {
    clone.textContent = source.value
  } else if (source instanceof HTMLSelectElement) {
    const span = document.createElement('span')
    span.textContent = source.options[source.selectedIndex]?.text ?? source.value
    span.setAttribute('style', clone.getAttribute('style') ?? '')
    return span
  }

  for (const child of Array.from(source.childNodes)) {
    if (budget.remaining <= 0) break
    if (child.nodeType === Node.TEXT_NODE) {
      clone.appendChild(document.createTextNode(child.textContent ?? ''))
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const clonedChild = cloneSubtreeWithInlineStyles(child as Element, stripExternalImages, budget)
      if (clonedChild) clone.appendChild(clonedChild)
    }
  }
  return clone
}

function renderSvgToPngBlob(
  svgMarkup: string,
  width: number,
  height: number,
  highlightRect: { x: number; y: number; w: number; h: number },
  timeoutMs: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    const canvas = document.createElement('canvas')
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.max(1, Math.round(width * dpr))
    canvas.height = Math.max(1, Math.round(height * dpr))
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      resolve(null)
      return
    }
    let settled = false
    const finish = (blob: Blob | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(blob)
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      try {
        ctx.scale(dpr, dpr)
        ctx.drawImage(img, 0, 0, width, height)
        if (highlightRect.w > 2 && highlightRect.h > 2) {
          ctx.save()
          ctx.strokeStyle = '#2563eb'
          ctx.lineWidth = 2
          ctx.fillStyle = 'rgba(37, 99, 235, 0.08)'
          ctx.fillRect(highlightRect.x, highlightRect.y, highlightRect.w, highlightRect.h)
          ctx.strokeRect(highlightRect.x, highlightRect.y, highlightRect.w, highlightRect.h)
          ctx.restore()
        }
        canvas.toBlob((blob) => finish(blob && blob.size > 0 ? blob : null), 'image/png')
      } catch {
        finish(null)
      }
    }
    img.onerror = () => finish(null)
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`
  })
}

/**
 * Capture a cropped local screenshot of the clicked element and its surrounding padding
 * using SVG foreignObject + Canvas. Gracefully returns `null` if unsupported or blocked.
 */
export async function captureElementScreenshot(
  target: HTMLElement,
  options: { padding?: number; maxWidth?: number; maxHeight?: number; timeoutMs?: number } = {},
): Promise<CapturedElementScreenshot | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof XMLSerializer === 'undefined') {
    return null
  }
  const targetRect = target.getBoundingClientRect()
  if (!Number.isFinite(targetRect.width) || !Number.isFinite(targetRect.height)) return null
  if (targetRect.width < 2 || targetRect.height < 2) return null

  const padding = options.padding ?? 28
  const maxWidth = options.maxWidth ?? 1200
  const maxHeight = options.maxHeight ?? 840
  const timeoutMs = options.timeoutMs ?? 2000

  const vw = Math.max(window.innerWidth || 0, Math.ceil(targetRect.right))
  const vh = Math.max(window.innerHeight || 0, Math.ceil(targetRect.bottom))
  const boxLeft = Math.max(0, Math.floor(targetRect.left - padding))
  const boxTop = Math.max(0, Math.floor(targetRect.top - padding))
  const boxRight = Math.min(vw, Math.ceil(targetRect.right + padding))
  const boxBottom = Math.min(vh, Math.ceil(targetRect.bottom + padding))

  const width = Math.max(1, Math.min(maxWidth, Math.round(boxRight - boxLeft)))
  const height = Math.max(1, Math.min(maxHeight, Math.round(boxBottom - boxTop)))

  const captureRoot = pickCaptureRoot(target, boxLeft, boxTop, boxRight, boxBottom)
  const rootRect = captureRoot.getBoundingClientRect()
  const bgColor = resolveBackgroundColor(captureRoot)
  const serializer = new XMLSerializer()

  const buildSvg = (stripExternalImages: boolean): string | null => {
    const cloned = cloneSubtreeWithInlineStyles(
      captureRoot,
      stripExternalImages,
      { remaining: MAX_CLONED_NODES },
      true,
    )
    if (!cloned || !(cloned instanceof Element)) return null

    const wrapper = document.createElement('div')
    wrapper.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml')
    wrapper.setAttribute(
      'style',
      `width:${width}px;height:${height}px;overflow:hidden;position:relative;background:${bgColor};box-sizing:border-box`,
    )
    const inner = document.createElement('div')
    const offsetX = Math.round(rootRect.left - boxLeft)
    const offsetY = Math.round(rootRect.top - boxTop)
    inner.setAttribute(
      'style',
      `position:absolute;left:${offsetX}px;top:${offsetY}px;width:${Math.max(1, Math.round(rootRect.width))}px;height:${Math.max(1, Math.round(rootRect.height))}px`,
    )
    inner.appendChild(cloned)
    wrapper.appendChild(inner)

    const xhtml = serializer.serializeToString(wrapper)
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><foreignObject x="0" y="0" width="100%" height="100%">${xhtml}</foreignObject></svg>`
  }

  const highlightRect = {
    x: Math.max(1, Math.round(targetRect.left - boxLeft)),
    y: Math.max(1, Math.round(targetRect.top - boxTop)),
    w: Math.max(1, Math.min(width - 2, Math.round(targetRect.width))),
    h: Math.max(1, Math.min(height - 2, Math.round(targetRect.height))),
  }

  try {
    const primary = buildSvg(false)
    if (primary) {
      const blob = await renderSvgToPngBlob(primary, width, height, highlightRect, timeoutMs)
      if (blob) return { blob, width, height, mimeType: 'image/png' }
    }
    const fallback = buildSvg(true)
    if (fallback) {
      const blob = await renderSvgToPngBlob(fallback, width, height, highlightRect, timeoutMs)
      if (blob) return { blob, width, height, mimeType: 'image/png' }
    }
  } catch {
    return null
  }
  return null
}
