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

export const SANDBOX_PICK_KIND = 'sandbox'
export const SANDBOX_PICK_MARK = 'data-sandbox-pick'

const stampedByRoot = new WeakMap<HTMLElement, Set<HTMLElement>>()

function hashText(value: string) {
  let hash = 2166136261
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).slice(0, 8)
}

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

function clearElementAttrs(el: Element) {
  el.removeAttribute(SANDBOX_PICK_MARK)
  el.removeAttribute('data-biu-kind')
  el.removeAttribute('data-biu-id')
  el.removeAttribute('data-biu-label')
  el.removeAttribute('data-biu-plugin')
}

export function isSandboxPickSurface(el: Element, _root?: Element) {
  if (!(el instanceof HTMLElement)) return false
  if (SKIP.has(el.tagName)) return false
  return HIT.has(el.tagName) || el.childElementCount === 0 || Boolean(el.textContent?.trim())
}

export function sandboxBlockKey(host: Element | null, source: string) {
  const scope = host?.closest('.tiptap, [data-testid="page-editor"]') ?? host?.parentElement
  const blocks = scope?.querySelectorAll('[data-page-block="sandbox"]')
  const index = host && blocks ? [...blocks].indexOf(host as Element) : 0
  return `${Math.max(0, index)}-${hashText(source)}`
}

export function clearSandboxPickSurfaces(root: ParentNode) {
  if (root instanceof HTMLElement) {
    const prev = stampedByRoot.get(root)
    if (prev) {
      for (const el of prev) clearElementAttrs(el)
      stampedByRoot.delete(root)
    }
  }
  const nodes = 'querySelectorAll' in root ? [...root.querySelectorAll(`[${SANDBOX_PICK_MARK}]`)] : []
  if (root instanceof Element && root.hasAttribute(SANDBOX_PICK_MARK)) nodes.push(root)
  for (const el of nodes) clearElementAttrs(el)
}

export function stampSandboxPickSurfaces(root: HTMLElement, blockKey: string, opts?: { includeRoot?: boolean; plugin?: string }) {
  const prevStamped = stampedByRoot.get(root)
  const nextStamped = new Set<HTMLElement>()
  const prefix = `${SANDBOX_PICK_KIND}:${blockKey}`
  const plugin =
    opts?.plugin?.trim() ||
    root.closest('[data-biu-plugin], [data-page-block-plugin], [data-plugin-id]')?.getAttribute('data-biu-plugin') ||
    root.closest('[data-page-block-plugin]')?.getAttribute('data-page-block-plugin') ||
    root.closest('[data-plugin-id]')?.getAttribute('data-plugin-id') ||
    ''

  const stamp = (el: HTMLElement, path: string, descShort: string, text: string) => {
    const named =
      el.getAttribute('alt') ||
      el.getAttribute('title') ||
      el.getAttribute('aria-label') ||
      (el instanceof HTMLAnchorElement ? text : '')
    const label = normalizeText(named || descShort || text || el.tagName.toLowerCase()).slice(0, MAX_LABEL_LEN)
    setAttrIfChanged(el, SANDBOX_PICK_MARK, '')
    setAttrIfChanged(el, 'data-biu-kind', SANDBOX_PICK_KIND)
    setAttrIfChanged(el, 'data-biu-id', `${prefix}:${path}`)
    if (label) setAttrIfChanged(el, 'data-biu-label', label)
    else if (el.hasAttribute('data-biu-label')) el.removeAttribute('data-biu-label')
    if (plugin) setAttrIfChanged(el, 'data-biu-plugin', plugin)
    else if (el.hasAttribute('data-biu-plugin')) el.removeAttribute('data-biu-plugin')
    nextStamped.add(el)
  }

  const walk = (el: Element, path: string, allowStamp: boolean): { short: string; text: string } => {
    if (el.childElementCount === 0) {
      const fullText = normalizeText(el.textContent)
      const text = fullText.slice(0, MAX_LABEL_LEN)
      if (allowStamp && el instanceof HTMLElement && !SKIP.has(el.tagName)) {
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

    if (
      allowStamp &&
      el instanceof HTMLElement &&
      !SKIP.has(el.tagName) &&
      (HIT.has(el.tagName) || Boolean(text))
    ) {
      stamp(el, path, firstShort, text)
    }

    return { short: firstShort, text }
  }

  const includeRoot = opts?.includeRoot !== false
  const rootInfo = walk(root, '0', false)
  if (includeRoot && !SKIP.has(root.tagName) && (HIT.has(root.tagName) || root.childElementCount === 0 || Boolean(rootInfo.text))) {
    stamp(root, 'root', rootInfo.short, rootInfo.text)
  }

  if (prevStamped) {
    for (const el of prevStamped) {
      if (!nextStamped.has(el)) clearElementAttrs(el)
    }
  }
  stampedByRoot.set(root, nextStamped)
}
