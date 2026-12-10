export type FindHit = { from: number; to: number; node?: boolean }

type TextPiece = { flatFrom: number; pos: number; text: string }

export function wrapFindIndex(index: number, total: number) {
  if (total <= 0) return 0
  return ((index % total) + total) % total
}

export function findRanges(text: string, query: string): FindHit[] {
  const needle = query.trim()
  if (!needle) return []
  const hay = text.toLowerCase()
  const q = needle.toLowerCase()
  const hits: FindHit[] = []
  let from = 0
  while (from <= hay.length - q.length) {
    const at = hay.indexOf(q, from)
    if (at < 0) break
    hits.push({ from: at, to: at + needle.length })
    from = at + Math.max(q.length, 1)
  }
  return hits
}

const MAX_FIND_HITS = 5_000

/** Linear-time O(N) removal of `<script>...</script>` or `<style>...</style>` blocks (no regex backtracking). */
function stripTagBlocks(input: string, tag: 'script' | 'style'): string {
  const lower = input.toLowerCase()
  const openToken = `<${tag}`
  const closeToken = `</${tag}>`
  let out = ''
  let cursor = 0
  while (cursor < input.length) {
    const start = lower.indexOf(openToken, cursor)
    if (start < 0) {
      out += input.slice(cursor)
      break
    }
    const afterName = lower.charCodeAt(start + openToken.length)
    // Ensure word boundary after `<script` / `<style` (e.g. not `<scripting>`)
    const isWordChar =
      (afterName >= 48 && afterName <= 57) ||
      (afterName >= 97 && afterName <= 122) ||
      afterName === 95
    if (isWordChar) {
      out += input.slice(cursor, start + openToken.length)
      cursor = start + openToken.length
      continue
    }
    const openEnd = lower.indexOf('>', start + openToken.length)
    if (openEnd < 0) {
      out += input.slice(cursor)
      break
    }
    const closeIdx = lower.indexOf(closeToken, openEnd + 1)
    if (closeIdx < 0) {
      // Unclosed tag: emit remainder after stripping nothing further, O(N) guaranteed
      out += input.slice(cursor)
      break
    }
    out += input.slice(cursor, start)
    cursor = closeIdx + closeToken.length
  }
  return out
}

/** HTML 块预览里能看见的字：去掉标签，留给 TipTap 搜索。 */
export function htmlVisibleText(html: string) {
  const withoutBlocks = stripTagBlocks(stripTagBlocks(String(html ?? ''), 'script'), 'style')
  return withoutBlocks
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
}

function pageBlockHtmlText(node: {
  type?: { name?: string }
  attrs?: { kind?: unknown; data?: unknown }
}) {
  if (node.type?.name !== 'editorBlock') return ''
  const kind = String(node.attrs?.kind ?? '')
  const data = node.attrs?.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ''
  const rec = data as { html?: unknown; source?: unknown }
  if (kind === 'sandbox') {
    const source = typeof rec.source === 'string' ? rec.source : typeof rec.html === 'string' ? rec.html : ''
    return source ? htmlVisibleText(source) : ''
  }
  if (kind !== 'html' && kind !== 'htmlframe') return ''
  return typeof rec.html === 'string' ? htmlVisibleText(rec.html) : ''
}

function posFromFlatCursor(pieces: TextPiece[], offset: number, cursor: { idx: number }) {
  if (!pieces.length) return 0
  if (offset <= 0) return pieces[0]!.pos
  while (cursor.idx < pieces.length - 1) {
    const piece = pieces[cursor.idx]!
    if (offset <= piece.flatFrom + piece.text.length) break
    cursor.idx += 1
  }
  const piece = pieces[cursor.idx]!
  const end = piece.flatFrom + piece.text.length
  if (offset <= end) return piece.pos + (offset - piece.flatFrom)
  const last = pieces[pieces.length - 1]!
  return last.pos + last.text.length
}

/** 在同一段落内跨 mark 搜可见文字；HTML / htmlframe 块只看整块是否含关键字。 */
export function findInPmDoc(
  doc: {
    descendants: (
      fn: (
        node: {
          isTextblock?: boolean
          nodeSize?: number
          type?: { name?: string }
          attrs?: { kind?: unknown; data?: unknown }
          forEach?: (cb: (child: { isText?: boolean; text?: string | null }, offset: number) => void) => void
        },
        pos: number,
      ) => boolean | void,
    ) => void
  },
  query: string,
): FindHit[] {
  const needle = query.trim()
  if (!needle) return []
  const q = needle.toLowerCase()
  const hits: FindHit[] = []
  doc.descendants((node, pos) => {
    if (hits.length >= MAX_FIND_HITS) return false
    const htmlText = pageBlockHtmlText(node)
    if (htmlText) {
      if (htmlText.toLowerCase().includes(q)) {
        const size = node.nodeSize ?? 1
        hits.push({ from: pos, to: pos + size, node: true })
      }
      return false
    }
    if (!node.isTextblock || typeof node.forEach !== 'function') return
    const pieces: TextPiece[] = []
    let flat = ''
    node.forEach((child, offset) => {
      if (!child.isText || !child.text) return
      pieces.push({ flatFrom: flat.length, pos: pos + 1 + offset, text: child.text })
      flat += child.text
    })
    if (!flat) return false
    const hay = flat.toLowerCase()
    const cursor = { idx: 0 }
    let from = 0
    while (from <= hay.length - q.length && hits.length < MAX_FIND_HITS) {
      const at = hay.indexOf(q, from)
      if (at < 0) break
      const startPos = posFromFlatCursor(pieces, at, cursor)
      const endCursor = { idx: cursor.idx }
      const endPos = posFromFlatCursor(pieces, at + q.length, endCursor)
      hits.push({
        from: startPos,
        to: Math.max(startPos, endPos),
      })
      from = at + Math.max(q.length, 1)
    }
    return false
  })
  return hits
}
