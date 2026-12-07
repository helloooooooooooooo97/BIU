import { onAppEvent } from '@biu/web-client/app-events'
import { bindSandboxPickRelay } from '@biu/core-pick/web'

const SKIP = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'BR', 'HR'])
const HIT = new Set([
  'DIV',
  'SPAN',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'P',
  'BUTTON',
  'A',
  'IMG',
  'TABLE',
  'VIDEO',
  'AUDIO',
  'FIGURE',
  'LI',
  'ARTICLE',
  'SECTION',
])
const SHORT_LABEL_TAGS = new Set(['DIV', 'SPAN', 'H1', 'H2', 'H3', 'H4', 'P', 'BUTTON', 'A'])
const MAX_LABEL_LEN = 80

export const PAGE_HOST_PICK_KIND = 'sandbox'
export const PAGE_HOST_PICK_MARK = 'data-sandbox-pick'

const stampedByRoot = new WeakMap<HTMLElement, Set<HTMLElement>>()

function normalizeText(value: string | null | undefined) {
  return (value ?? '').replace(/\s+/g, ' ').trim()
}

function appendSnippet(acc: string, part: string) {
  if (!part || acc.length >= MAX_LABEL_LEN) return acc
  return acc ? `${acc} ${part}`.slice(0, MAX_LABEL_LEN) : part.slice(0, MAX_LABEL_LEN)
}

function setAttrIfChanged(el: HTMLElement, name: string, value: string) {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value)
}

function isNestedHost(el: HTMLElement, root: HTMLElement) {
  if (el === root) return false
  if (el.hasAttribute('data-sandbox')) return true
  if (el.hasAttribute('data-page-block') || el.classList.contains('page-block')) return true
  if (el.hasAttribute('data-biu-ignore')) return true
  return false
}

function isSurface(el: HTMLElement, hasText: boolean) {
  if (SKIP.has(el.tagName)) return false
  const kind = el.getAttribute('data-biu-kind')
  if (kind && kind !== PAGE_HOST_PICK_KIND) return false
  return HIT.has(el.tagName) || el.childElementCount === 0 || hasText
}

function isPickModeActive() {
  if (typeof document === 'undefined') return false
  return document.documentElement.classList.contains('pick-mode') || document.documentElement.hasAttribute('data-pick-mode')
}

export function pageHostPickKey(pageId: string, viewId: string) {
  return `page-host-${String(pageId ?? '').trim()}-${String(viewId ?? '').trim()}`
}

export function pagePropHostPickKey(pageId: string, viewId: string) {
  return `page-prop-host-${String(pageId ?? '').trim()}-${String(viewId ?? '').trim()}`
}

export function recordPropHostPickKey(collectionPath: string, recordId: string, viewId: string) {
  return `record-prop-host-${String(collectionPath ?? '').trim()}-${String(recordId ?? '').trim()}-${String(viewId ?? '').trim()}`
}

/** 内容 / 属性 / 其它宿主预览只要挂上 data-sandbox，都走这一处打戳。 */
export function bindSandboxPickPane(
  pane: HTMLElement | null,
  blockKey: string,
  source?: { path?: string; name?: string; title?: string },
) {
  if (!pane) return () => {}
  let observer: MutationObserver | null = null
  let rafId = 0

  const run = () => stampPageHostPickSurfaces(pane, blockKey, source)
  const schedule = () => {
    if (rafId) return
    rafId = requestAnimationFrame(() => {
      rafId = 0
      if (!isPickModeActive()) return
      run()
    })
  }

  const syncObserver = (active: boolean) => {
    if (!active) {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      observer?.disconnect()
      observer = null
      return
    }
    run()
    if (!observer && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => schedule())
      observer.observe(pane, { childList: true, subtree: true })
    }
  }

  // Initial O(N) stamp for static surfaces; MutationObserver only connects while pick mode is active.
  run()
  if (isPickModeActive()) syncObserver(true)

  const stopPickMode = onAppEvent('biu:pick-mode', (detail) => {
    const picking = Boolean((detail as { picking?: boolean } | undefined)?.picking ?? isPickModeActive())
    syncObserver(picking)
  })
  const stopRelay = bindSandboxPickRelay(pane)
  return () => {
    stopPickMode()
    syncObserver(false)
    stopRelay()
  }
}

export function stampPageHostPickSurfaces(
  root: HTMLElement,
  blockKey: string,
  source?: { path?: string; name?: string; title?: string },
) {
  const prefix = `${PAGE_HOST_PICK_KIND}:${blockKey}`
  const prevStamped = stampedByRoot.get(root)
  const nextStamped = new Set<HTMLElement>()

  const stamp = (el: HTMLElement, path: string, descShort: string, text: string) => {
    const named =
      el.getAttribute('alt') ||
      el.getAttribute('title') ||
      el.getAttribute('aria-label') ||
      (el instanceof HTMLAnchorElement ? text : '')
    const label = normalizeText(named || descShort || text || el.tagName.toLowerCase()).slice(0, MAX_LABEL_LEN)
    setAttrIfChanged(el, PAGE_HOST_PICK_MARK, '')
    setAttrIfChanged(el, 'data-biu-kind', PAGE_HOST_PICK_KIND)
    setAttrIfChanged(el, 'data-biu-id', `${prefix}:${path}`)
    if (label) setAttrIfChanged(el, 'data-biu-label', label)
    else if (el.hasAttribute('data-biu-label')) el.removeAttribute('data-biu-label')
    if (source?.path) setAttrIfChanged(el, 'data-biu-path', source.path)
    if (source?.name) setAttrIfChanged(el, 'data-biu-name', source.name)
    if (source?.title) setAttrIfChanged(el, 'data-biu-title', source.title)
    nextStamped.add(el)
  }

  const walk = (el: Element, path: string, allowStamp: boolean): { short: string; text: string } => {
    if (el instanceof HTMLElement && isNestedHost(el, root)) {
      return { short: '', text: '' }
    }
    if (el.childElementCount === 0) {
      const fullText = normalizeText(el.textContent)
      const text = fullText.slice(0, MAX_LABEL_LEN)
      if (allowStamp && el instanceof HTMLElement && isSurface(el, Boolean(text))) {
        stamp(el, path, '', text)
      }
      const ownShort = SHORT_LABEL_TAGS.has(el.tagName) && fullText.length >= 2 && fullText.length <= 40 ? fullText : ''
      return { short: ownShort, text }
    }

    let firstShort = ''
    let text = ''
    let childIndex = 0
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (text.length < MAX_LABEL_LEN) {
          text = appendSnippet(text, normalizeText(node.textContent))
        }
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const child = node as Element
        const nextPath = `${path}/${childIndex}`
        childIndex += 1
        const info = walk(child, nextPath, true)
        if (!firstShort && info.short) firstShort = info.short
        if (text.length < MAX_LABEL_LEN && info.text) {
          text = appendSnippet(text, info.text)
        }
      }
    }

    if (allowStamp && el instanceof HTMLElement && isSurface(el, Boolean(text))) {
      stamp(el, path, firstShort, text)
    }

    return { short: firstShort, text }
  }

  const rootInfo = walk(root, '0', false)
  stamp(root, 'root', rootInfo.short, rootInfo.text)

  if (prevStamped) {
    for (const el of prevStamped) {
      if (nextStamped.has(el) || el === root) continue
      if (el.hasAttribute(PAGE_HOST_PICK_MARK) && (el.getAttribute('data-biu-id') || '').startsWith(prefix)) {
        el.removeAttribute(PAGE_HOST_PICK_MARK)
        if (el.getAttribute('data-biu-kind') === PAGE_HOST_PICK_KIND) {
          el.removeAttribute('data-biu-kind')
          el.removeAttribute('data-biu-id')
          el.removeAttribute('data-biu-label')
        }
      }
    }
  }
  stampedByRoot.set(root, nextStamped)
}
