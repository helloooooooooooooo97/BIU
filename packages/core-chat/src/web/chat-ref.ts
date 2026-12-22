import { emitAppEvent } from '@biu/web-client/app-events'
import {
  peekRecordTitle,
  requestRecordTitles,
  subscribeRecordTitles,
} from '@biu/web-client/record-title-cache'

export type ChatRefKind = 'agent' | 'page' | 'skill' | 'task' | 'notice'

export interface ParsedChatRef {
  /** Canonical ref path, e.g. `/pages/jap8veq06fue` */
  ref: string
  /** Canonical safe internal href, e.g. `/pages/jap8veq06fue` */
  href: string
  /** Collection path, e.g. `/pages` */
  collection: string
  /** Chip object kind */
  kind: ChatRefKind
  /** Record ID, e.g. `jap8veq06fue` */
  recordId: string
}

const INSPECTOR_REVEAL_EVENT = 'biu:inspector-reveal'

const COLLECTION_TO_KIND: Record<string, ChatRefKind> = {
  agents: 'agent',
  pages: 'page',
  skills: 'skill',
  tasks: 'task',
  notices: 'notice',
}

const RESERVED_SEGMENTS = new Set(['record', 'view', 'views', 'new', 'edit', 'settings', 'index'])

const FILE_EXTENSION_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|css|scss|less|html|htm|json|md|mdx|yaml|yml|toml|xml|svg|png|jpe?g|gif|webp|ico|pdf|txt|log|sh|bash|zsh|py|go|rs|java|kt|c|cc|cpp|h|hpp|sql|env|lock|map|wasm)$/i

const CHAT_REF_PATH_RE =
  /^(?:\/w\/[A-Za-z0-9._-]{1,64})?(?:\/database)?\/(agents|pages|skills|tasks|notices)(?:(?:\/view\/[A-Za-z0-9._-]{1,64})?\/record)?\/([A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9_-]))$/

const QUICK_REF_HINT_RE = /\/(?:agents|pages|skills|tasks|notices)\//

const BARE_REF_RE =
  /(?:\/w\/[A-Za-z0-9._-]{1,64})?(?:\/database)?\/(?:agents|pages|skills|tasks|notices)(?:(?:\/view\/[A-Za-z0-9._-]{1,64})?\/record)?\/[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9_-])/g

const HREF_ATTR_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i

const PREV_FORBIDDEN_RE = /[A-Za-z0-9._/~=-]/
const NEXT_FORBIDDEN_RE = /[A-Za-z0-9_/-]/

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function unescapeHtml(text: string): string {
  if (!text.includes('&')) return text
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
}

export function parseChatRefPath(
  raw: string,
  opts?: { allowQueryOrHash?: boolean },
): ParsedChatRef | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//')) return null
  if (/[\s\\]/.test(trimmed) || trimmed.includes('..')) return null

  let candidate = trimmed
  if (opts?.allowQueryOrHash) {
    const hashIdx = candidate.indexOf('#')
    if (hashIdx >= 0) candidate = candidate.slice(0, hashIdx)
    const queryIdx = candidate.indexOf('?')
    if (queryIdx >= 0) candidate = candidate.slice(0, queryIdx)
    if (candidate.endsWith('/') && candidate.length > 1) {
      candidate = candidate.slice(0, -1)
    }
  }

  const match = CHAT_REF_PATH_RE.exec(candidate)
  if (!match) return null
  const col = match[1]!
  const recordId = match[2]!
  const kind = COLLECTION_TO_KIND[col]
  if (!kind) return null
  if (RESERVED_SEGMENTS.has(recordId.toLowerCase())) return null
  if (FILE_EXTENSION_RE.test(recordId)) return null

  const collection = `/${col}`
  const ref = `${collection}/${recordId}`
  const href = `${collection}/${encodeURIComponent(recordId)}`
  return { ref, href, collection, kind, recordId }
}

function buildChipHtml(parsed: ParsedChatRef, labelHtml: string, needsTitle: boolean): string {
  const needsAttr = needsTitle ? ' data-needs-title="1"' : ''
  return `<a class="biu-ref-chip" href="${escapeHtml(parsed.href)}" data-biu-ref="${escapeHtml(parsed.ref)}" data-kind="${parsed.kind}"${needsAttr}><span class="biu-ref-chip-label">${labelHtml}</span></a>`
}

function replaceBareRefsInText(text: string): string {
  if (!QUICK_REF_HINT_RE.test(text)) return text
  BARE_REF_RE.lastIndex = 0
  let out = ''
  let last = 0
  let match: RegExpExecArray | null
  while ((match = BARE_REF_RE.exec(text)) !== null) {
    const start = match.index
    const raw = match[0]!
    const end = start + raw.length

    if (start > 0) {
      const prev = text[start - 1]!
      if (PREV_FORBIDDEN_RE.test(prev)) continue
      // Block scheme-like prefixes such as `file:/pages/abc` or `javascript:/pages/abc`
      if (prev === ':' && start > 1 && /[A-Za-z]/.test(text[start - 2]!)) continue
    }
    if (end < text.length) {
      const next = text[end]!
      if (NEXT_FORBIDDEN_RE.test(next)) continue
      if (next === '.' && end + 1 < text.length && /[A-Za-z0-9]/.test(text[end + 1]!)) continue
    }

    const parsed = parseChatRefPath(raw)
    if (!parsed) continue

    out += text.slice(last, start)
    out += buildChipHtml(parsed, escapeHtml(parsed.recordId), true)
    last = end
  }
  if (last === 0) return text
  return out + text.slice(last)
}

function findClosingTagEnd(html: string, tagName: string, fromIndex: number): { innerEnd: number; tagEnd: number } | null {
  const re = new RegExp(`</${tagName}\\s*>`, 'gi')
  re.lastIndex = fromIndex
  const match = re.exec(html)
  if (!match) return null
  return { innerEnd: match.index, tagEnd: match.index + match[0].length }
}

/**
 * 轻量 HTML 后处理：把站内 `<a href="...">`、行内 `<code>`、非代码块裸路径升级为纯 HTML `.biu-ref-chip`。
 * 严格跳过 `<pre>` 代码块、`<script>`、`<style>`、`<textarea>`；未命中路径关键字时 O(1) 零分配直返。
 */
export function enhanceChatRefHtml(html: string): string {
  if (!html || !QUICK_REF_HINT_RE.test(html)) return html

  let out = ''
  let cursor = 0
  let preDepth = 0
  let skipDepth = 0
  const len = html.length

  while (cursor < len) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) {
      const tail = html.slice(cursor)
      out += preDepth === 0 && skipDepth === 0 ? replaceBareRefsInText(tail) : tail
      break
    }

    if (lt > cursor) {
      const chunk = html.slice(cursor, lt)
      out += preDepth === 0 && skipDepth === 0 ? replaceBareRefsInText(chunk) : chunk
    }

    // HTML comment <!-- ... -->
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4)
      const next = endComment === -1 ? len : endComment + 3
      out += html.slice(lt, next)
      cursor = next
      continue
    }

    const gt = html.indexOf('>', lt + 1)
    if (gt === -1) {
      out += html.slice(lt)
      break
    }

    const tagRaw = html.slice(lt, gt + 1)
    const tagMatch = /^<\s*(\/?)\s*([A-Za-z][A-Za-z0-9-]*)/.exec(tagRaw)
    if (!tagMatch) {
      out += tagRaw
      cursor = gt + 1
      continue
    }

    const isClosing = tagMatch[1] === '/'
    const tagName = tagMatch[2]!.toLowerCase()
    const isSelfClosing = tagRaw.endsWith('/>')

    if (tagName === 'pre') {
      if (isClosing) preDepth = Math.max(0, preDepth - 1)
      else if (!isSelfClosing) preDepth += 1
      out += tagRaw
      cursor = gt + 1
      continue
    }

    if (tagName === 'script' || tagName === 'style' || tagName === 'textarea') {
      if (isClosing) skipDepth = Math.max(0, skipDepth - 1)
      else if (!isSelfClosing) skipDepth += 1
      out += tagRaw
      cursor = gt + 1
      continue
    }

    if (preDepth === 0 && skipDepth === 0 && !isClosing && !isSelfClosing && tagName === 'a') {
      const close = findClosingTagEnd(html, 'a', gt + 1)
      if (close) {
        const innerHtml = html.slice(gt + 1, close.innerEnd)
        const hrefMatch = HREF_ATTR_RE.exec(tagRaw)
        const rawHref = unescapeHtml(hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '')
        const parsed = parseChatRefPath(rawHref, { allowQueryOrHash: true })
        if (parsed) {
          const plainText = unescapeHtml(innerHtml.replace(/<[^>]*>/g, '')).trim()
          const textRef = plainText ? parseChatRefPath(plainText, { allowQueryOrHash: true }) : null
          const isBareLabel =
            !plainText ||
            plainText === rawHref.trim() ||
            plainText === parsed.ref ||
            plainText === parsed.recordId ||
            textRef?.ref === parsed.ref
          out += isBareLabel
            ? buildChipHtml(parsed, escapeHtml(parsed.recordId), true)
            : buildChipHtml(parsed, innerHtml, false)
        } else {
          out += html.slice(lt, close.tagEnd)
        }
        cursor = close.tagEnd
        continue
      }
    }

    if (preDepth === 0 && skipDepth === 0 && !isClosing && !isSelfClosing && tagName === 'code') {
      const close = findClosingTagEnd(html, 'code', gt + 1)
      if (close) {
        const innerHtml = html.slice(gt + 1, close.innerEnd)
        if (!innerHtml.includes('<')) {
          const text = unescapeHtml(innerHtml).trim()
          const parsed = parseChatRefPath(text)
          if (parsed) {
            out += buildChipHtml(parsed, escapeHtml(parsed.recordId), true)
            cursor = close.tagEnd
            continue
          }
        }
        out += html.slice(lt, close.tagEnd)
        cursor = close.tagEnd
        continue
      }
    }

    out += tagRaw
    cursor = gt + 1
  }

  return out
}

export function openChatRef(rawRef: string): boolean {
  const parsed = parseChatRefPath(rawRef, { allowQueryOrHash: true })
  if (!parsed || typeof window === 'undefined') return false
  emitAppEvent(INSPECTOR_REVEAL_EVENT, {
    collection: parsed.collection,
    recordId: parsed.recordId,
    unique: true,
  })
  return true
}

export interface ChatRefClickEventLike {
  target: EventTarget | null
  button: number
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  defaultPrevented: boolean
  preventDefault(): void
  stopPropagation(): void
}

/** 单点事件委托：忽略 Cmd/Ctrl/Shift/Alt/中键新开等操作，左键点击站内 ref chip 时打开检查器。 */
export function handleChatRefClick(event: ChatRefClickEventLike): boolean {
  if (event.defaultPrevented) return false
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return false
  }
  const anchor = event.target instanceof Element ? event.target.closest('a[data-biu-ref]') : null
  if (!anchor) return false
  const ref = anchor.getAttribute('data-biu-ref') ?? ''
  if (!openChatRef(ref)) return false
  event.preventDefault()
  event.stopPropagation()
  return true
}

/**
 * 仅对已定稿 DOM 容器内带 `data-needs-title="1"` 的裸路径 chip 做标题回填：
 * 先查同步缓存（0 请求），未命中的走共享批量缓存合并拉取，到达后仅原地更新对应节点文本（零 React 重渲染）。
 */
export function hydrateChatRefTitles(root: HTMLElement): () => void {
  const chips = Array.from(root.querySelectorAll<HTMLAnchorElement>('a[data-biu-ref][data-needs-title="1"]'))
  if (chips.length === 0) return () => undefined

  const applyAvailable = (): string[] => {
    const missing = new Set<string>()
    for (const chip of chips) {
      if (!chip.isConnected) continue
      const ref = chip.getAttribute('data-biu-ref') ?? ''
      if (!ref) continue
      const title = peekRecordTitle(ref)
      if (title) {
        const labelEl = chip.querySelector<HTMLElement>('.biu-ref-chip-label') ?? chip
        if (labelEl.textContent !== title) labelEl.textContent = title
        if (chip.getAttribute('title') !== title) chip.setAttribute('title', title)
      } else {
        missing.add(ref)
      }
    }
    return [...missing]
  }

  const missing = applyAvailable()
  if (missing.length === 0) return () => undefined

  let disposed = false
  let unsubscribe: (() => void) | null = null
  unsubscribe = subscribeRecordTitles(() => {
    if (disposed) return
    const remaining = applyAvailable()
    if (remaining.length === 0 && unsubscribe) {
      const off = unsubscribe
      unsubscribe = null
      off()
    }
  })

  requestRecordTitles(missing)

  return () => {
    disposed = true
    if (unsubscribe) {
      const off = unsubscribe
      unsubscribe = null
      off()
    }
  }
}
