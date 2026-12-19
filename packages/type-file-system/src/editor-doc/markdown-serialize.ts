import type { EditorDoc, EditorNode } from './types.ts'
import { editorNodeBlockId, normalizeColumnRatiosInternal } from './block-ids.ts'
import { extractNodePlainText, fenceMarkerForBody, formatEditorBlockFence } from './fences.ts'
import { repairLegacyContainerNode } from './normalize.ts'

function serializeInlineNodeMarkdown(node: EditorNode): string {
  if (node.type === 'hardBreak') return '  \n'
  if (node.type === 'image') {
    const src = String(node.attrs?.src ?? '')
    const alt = String(node.attrs?.alt ?? '')
    return `![${alt}](${src})`
  }
  if (node.type === 'mention') {
    const id = String(node.attrs?.id ?? '')
    const label = String(node.attrs?.label ?? id)
    return `[${label}](${id})`
  }
  if (node.type === 'inlineMath') {
    return `$${String(node.attrs?.latex ?? '')}$`
  }
  if (node.type === 'text') {
    let text = String(node.text ?? '')
    const marks = Array.isArray(node.marks) ? node.marks : []
    for (const mark of marks) {
      if (mark.type === 'code') text = `\`${text}\``
      else if (mark.type === 'bold') text = `**${text}**`
      else if (mark.type === 'italic') text = `*${text}*`
      else if (mark.type === 'strike') text = `~~${text}~~`
      else if (mark.type === 'link') {
        const href = String(mark.attrs?.href ?? '')
        text = `[${text}](${href})`
      }
    }
    return text
  }
  if (Array.isArray(node.content)) {
    return node.content.map(serializeInlineNodeMarkdown).join('')
  }
  return ''
}

function isSimpleGfmTableNode(node: EditorNode): boolean {
  const rows = Array.isArray(node.content) ? node.content : []
  if (rows.length === 0) return false
  for (const row of rows) {
    const cells = Array.isArray(row.content) ? row.content : []
    for (const cell of cells) {
      const a = cell.attrs ?? {}
      if (a.background || Number(a.colspan) > 1 || Number(a.rowspan) > 1) return false
      const kids = Array.isArray(cell.content) ? cell.content : []
      if (kids.length > 1) return false
      if (kids.length === 1 && kids[0]!.type !== 'paragraph') return false
    }
  }
  return true
}

function serializeGfmTableMarkdown(node: EditorNode): string {
  const rows = Array.isArray(node.content) ? node.content : []
  if (!rows.length) return ''
  const matrix: string[][] = []
  const aligns: Array<string | null> = []
  let maxCols = 0
  for (const row of rows) {
    const cells = Array.isArray(row.content) ? row.content : []
    maxCols = Math.max(maxCols, cells.length)
    const line: string[] = []
    cells.forEach((cell, idx) => {
      if (aligns[idx] === undefined && typeof cell.attrs?.align === 'string') {
        aligns[idx] = cell.attrs.align
      }
      const text = serializeInlineNodeMarkdown(cell).replace(/\|/g, '\\|').replace(/\n/g, ' ').trim()
      line.push(text)
    })
    matrix.push(line)
  }
  if (maxCols === 0) return ''
  const padRow = (r: string[]) => {
    const copy = r.slice()
    while (copy.length < maxCols) copy.push('')
    return `| ${copy.join(' | ')} |`
  }
  const sep = `| ${Array.from({ length: maxCols }, (_, i) => {
    const a = aligns[i]
    if (a === 'center') return ':---:'
    if (a === 'right') return '---:'
    if (a === 'left') return ':---'
    return '---'
  }).join(' | ')} |`
  const out = [padRow(matrix[0]!), sep]
  for (let i = 1; i < matrix.length; i += 1) out.push(padRow(matrix[i]!))
  return out.join('\n')
}

function formatCellFenceAttrsMd(attrs?: Record<string, unknown>): string {
  if (!attrs) return ''
  const parts: string[] = []
  if (typeof attrs.background === 'string' && attrs.background.trim()) parts.push(`bg=${JSON.stringify(attrs.background.trim())}`)
  if (attrs.align === 'left' || attrs.align === 'center' || attrs.align === 'right') parts.push(`align=${attrs.align}`)
  if (Number(attrs.colspan) > 1) parts.push(`colspan=${Math.round(Number(attrs.colspan))}`)
  if (Number(attrs.rowspan) > 1) parts.push(`rowspan=${Math.round(Number(attrs.rowspan))}`)
  return parts.length ? ` {${parts.join(' ')}}` : ''
}

function serializeNodeMarkdownInternal(node: EditorNode, opts: { includeIds: boolean }): string {
  const id = opts.includeIds ? editorNodeBlockId(node) : ''
  const stamp = id ? ` <!-- biu:${id} -->` : ''

  if (node.type === 'editorBlock') {
    const kind = String(node.attrs?.kind ?? 'card')
    const plugin = String(node.attrs?.plugin ?? '')
    const data =
      node.attrs?.data && typeof node.attrs.data === 'object' && !Array.isArray(node.attrs.data)
        ? (node.attrs.data as Record<string, unknown>)
        : {}
    return formatEditorBlockFence(kind, plugin, data, editorNodeBlockId(node))
  }
  if (node.type === 'codeBlock') {
    const lang = String(node.attrs?.language ?? '').trim()
    const body = extractNodePlainText(node)
    if (!opts.includeIds) {
      const tickLen = Math.max(3, ...Array.from(body.matchAll(/`{3,}/g), (m) => m[0].length + 1))
      const ticks = '`'.repeat(tickLen)
      return `${ticks}${lang}\n${body}\n${ticks}`
    }
    const bits: string[] = []
    if (lang) bits.push(`lang=${lang}`)
    if (id) bits.push(`id=${id}`)
    const marker = fenceMarkerForBody(body, 3)
    const open = bits.length ? `${marker}code {${bits.join(' ')}}` : `${marker}code`
    return `${open}\n${body}\n${marker}`
  }
  if (node.type === 'columns') {
    const cols = Array.isArray(node.content) ? node.content : []
    const ratios = normalizeColumnRatiosInternal(node.attrs?.ratios, cols.length || 2)
    const colChunks = cols.map((col) => {
      const kids = Array.isArray(col.content) ? col.content : []
      const inner = kids.map((child) => serializeNodeMarkdownInternal(child, { includeIds: false })).join('\n\n').trim()
      const colMarker = fenceMarkerForBody(inner, 3)
      return `${colMarker}column\n${inner}\n${colMarker}`
    })
    const body = colChunks.join('\n\n')
    const outerMarker = fenceMarkerForBody(body, opts.includeIds ? 3 : 4)
    return `${outerMarker}columns {ratios=${ratios.join(',')}}${stamp}\n${body}\n${outerMarker}`
  }
  if (node.type === 'column') {
    const kids = Array.isArray(node.content) ? node.content : []
    const inner = kids.map((child) => serializeNodeMarkdownInternal(child, { includeIds: false })).join('\n\n').trim()
    const marker = fenceMarkerForBody(inner, 3)
    return `${marker}column\n${inner}\n${marker}`
  }
  if (node.type === 'table') {
    const safeNode = repairLegacyContainerNode(node)
    if (isSimpleGfmTableNode(safeNode)) {
      const gfm = serializeGfmTableMarkdown(safeNode)
      if (!gfm) return ''
      if (!stamp) return gfm
      const nl = gfm.indexOf('\n')
      return nl < 0 ? `${gfm}${stamp}` : `${gfm.slice(0, nl)}${stamp}${gfm.slice(nl)}`
    }
    const rows = Array.isArray(safeNode.content) ? safeNode.content : []
    const rowChunks = rows.map((row) => {
      const cells = Array.isArray(row.content) ? row.content : []
      const cellChunks = cells.map((cell) => {
        const tag = cell.type === 'tableHeader' ? 'th' : 'td'
        const kids = Array.isArray(cell.content) ? cell.content : []
        const inner = kids.map((child) => serializeNodeMarkdownInternal(child, { includeIds: false })).join('\n\n').trim()
        const cellMarker = fenceMarkerForBody(inner, 3)
        return `${cellMarker}${tag}${formatCellFenceAttrsMd(cell.attrs)}\n${inner}\n${cellMarker}`
      })
      const rowBody = cellChunks.join('\n\n')
      const rowMarker = fenceMarkerForBody(rowBody, 4)
      return `${rowMarker}row\n${rowBody}\n${rowMarker}`
    })
    const tableBody = rowChunks.join('\n\n')
    const tableMarker = fenceMarkerForBody(tableBody, 5)
    return `${tableMarker}table${stamp}\n${tableBody}\n${tableMarker}`
  }
  if (node.type === 'slideCell') {
    const kids = Array.isArray(node.content) ? node.content : []
    const inner = kids.map((child) => serializeNodeMarkdownInternal(child, { includeIds: false })).join('\n\n').trim()
    const marker = fenceMarkerForBody(inner, 3)
    return `${marker}cell\n${inner}\n${marker}`
  }
  if (node.type === 'slide') {
    const safeNode = repairLegacyContainerNode(node)
    const kids = Array.isArray(safeNode.content) ? safeNode.content : []
    const bits: string[] = []
    if (typeof safeNode.attrs?.layout === 'string' && safeNode.attrs.layout) bits.push(`layout=${safeNode.attrs.layout}`)
    if (typeof safeNode.attrs?.bg === 'string' && safeNode.attrs.bg) bits.push(`bg=${safeNode.attrs.bg}`)
    if (typeof safeNode.attrs?.title === 'string' && safeNode.attrs.title) bits.push(`title=${JSON.stringify(safeNode.attrs.title)}`)
    const inner = kids.map((child) => serializeNodeMarkdownInternal(child, { includeIds: false })).join('\n\n').trim()
    const marker = fenceMarkerForBody(inner, opts.includeIds ? 3 : 4)
    const head = bits.length ? `${marker}slide {${bits.join(' ')}}` : `${marker}slide`
    return `${head}${stamp}\n${inner}\n${marker}`
  }
  if (typeof node.attrs?.rawMarkdown === 'string' && node.attrs.rawMarkdown.trim()) {
    return node.attrs.rawMarkdown
  }
  if (node.type === 'heading') {
    const level = Math.max(1, Math.min(6, Number(node.attrs?.level) || 1))
    const text = serializeInlineNodeMarkdown(node)
    return `${'#'.repeat(level)} ${text}${stamp}`
  }
  if (node.type === 'horizontalRule') {
    return `---${stamp}`
  }
  if (node.type === 'blockMath') {
    const latex = String(node.attrs?.latex ?? '').trim()
    return `$$\n${latex}\n$$${stamp}`
  }
  if (node.type === 'image') {
    const src = String(node.attrs?.src ?? '')
    const alt = String(node.attrs?.alt ?? '')
    const width = Number(node.attrs?.width) || 0
    const align = String(node.attrs?.align ?? 'left')
    const base =
      width || align !== 'left'
        ? `<img src="${src}" alt="${alt}"${width ? ` width="${width}"` : ''}${align !== 'left' ? ` data-align="${align}"` : ''}>`
        : `![${alt}](${src})`
    return `${base}${stamp}`
  }
  if (node.type === 'blockquote' && Array.isArray(node.content)) {
    const safeNode = repairLegacyContainerNode(node)
    const kids = Array.isArray(safeNode.content) ? safeNode.content : []
    const lines = kids
      .map((child) => serializeNodeMarkdownInternal(child, { includeIds: false }))
      .join('\n\n')
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
    return `${lines}${stamp}`
  }
  if (node.type === 'bulletList' && Array.isArray(node.content)) {
    const safeNode = repairLegacyContainerNode(node)
    const items = Array.isArray(safeNode.content) ? safeNode.content : []
    const lines = items.map((item) => `- ${serializeInlineNodeMarkdown(item)}`).join('\n')
    return `${lines}${stamp}`
  }
  if (node.type === 'orderedList' && Array.isArray(node.content)) {
    const safeNode = repairLegacyContainerNode(node)
    const items = Array.isArray(safeNode.content) ? safeNode.content : []
    const start = Math.max(1, Number(safeNode.attrs?.start) || 1)
    const lines = items.map((item, idx) => `${start + idx}. ${serializeInlineNodeMarkdown(item)}`).join('\n')
    return `${lines}${stamp}`
  }
  if (node.type === 'taskList' && Array.isArray(node.content)) {
    const safeNode = repairLegacyContainerNode(node)
    const items = Array.isArray(safeNode.content) ? safeNode.content : []
    const lines = items
      .map((item) => `- [${item.attrs?.checked ? 'x' : ' '}] ${serializeInlineNodeMarkdown(item)}`)
      .join('\n')
    return `${lines}${stamp}`
  }
  const text = serializeInlineNodeMarkdown(node) || extractNodePlainText(node)
  if (!text) return ''
  return `${text}${stamp}`
}

/**
 * Clean, human-readable Markdown projection with ZERO `<!-- biu:... -->` comment stamps.
 * Used for read-only Source view, Copy/Export Markdown, and clean display projections.
 */
export function serializeNodeCleanMarkdown(node: EditorNode): string {
  return serializeNodeMarkdownInternal(node, { includeIds: false })
}

function isEmptyTrailingParagraphNode(node: EditorNode | undefined): boolean {
  if (!node || node.type !== 'paragraph') return false
  return !Array.isArray(node.content) || node.content.length === 0
}

export function serializeDocCleanMarkdown(doc: EditorDoc): string {
  const nodes = doc.content
  let end = nodes.length
  if (end > 1 && isEmptyTrailingParagraphNode(nodes[end - 1])) {
    end -= 1
  }
  return nodes
    .slice(0, end)
    .map((node) => serializeNodeCleanMarkdown(node))
    .join('\n\n')
}

/**
 * Fallback deterministic Markdown projection for host-side operations when a doc is mutated
 * structurally on the host (e.g., `patchEditorBlock` / block-level `db_content` / `EditorDocPatch`).
 */
export function serializeNodeFallbackMarkdown(node: EditorNode): string {
  return serializeNodeMarkdownInternal(node, { includeIds: true })
}

export function serializeDocFallbackMarkdown(doc: EditorDoc): string {
  return doc.content.map((node) => serializeNodeFallbackMarkdown(node)).join('\n\n')
}
