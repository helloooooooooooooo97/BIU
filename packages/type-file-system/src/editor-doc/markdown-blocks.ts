import { IMMEDIATE_OUTER_RE, type EditorDoc, type EditorNode } from './types.ts'
import {
  createEditorBlockId,
  editorNodeBlockId,
  isEditorBlockId,
  normalizeColumnRatiosInternal,
  setEditorNodeBlockId,
  stripTrailingStamp,
} from './block-ids.ts'
import {
  matchFenceCloseLine,
  parseEditorBlockData,
  parseEditorBlockMeta,
  parseFenceAttrs,
  parseFenceOpenLine,
  takeEditorBlockFence,
} from './fences.ts'
import { parseGfmTableToNode, parseInlineMarkdownToNodes } from './markdown-inline.ts'

function parseCellFenceAttrsHost(raw?: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {}
  const parsed = parseFenceAttrs(raw)
  const out: Record<string, unknown> = {}
  if (parsed.bg) out.background = parsed.bg
  if (parsed.background) out.background = parsed.background
  const align = (parsed.align ?? '').toLowerCase()
  if (align === 'left' || align === 'center' || align === 'right') out.align = align
  const colspan = Number(parsed.colspan)
  if (Number.isFinite(colspan) && colspan > 1) out.colspan = Math.round(colspan)
  const rowspan = Number(parsed.rowspan)
  if (Number.isFinite(rowspan) && rowspan > 1) out.rowspan = Math.round(rowspan)
  return out
}

type ActiveCodeFence = {
  char: '`' | '~' | ':'
  len: number
}

function stepCodeFenceState(
  lines: readonly string[],
  idx: number,
  active: ActiveCodeFence | null,
): { next: ActiveCodeFence | null; consumed: boolean } {
  const line = lines[idx]!
  const trimmed = line.trimStart()

  if (active) {
    if (active.char === ':') {
      const closeColons = matchFenceCloseLine(line, active.len)
      if (closeColons > 0) {
        const afterLine = lines[idx + 1]
        const boundary =
          active.len >= 4 ||
          afterLine === undefined ||
          !afterLine.trim() ||
          IMMEDIATE_OUTER_RE.test(afterLine)
        if (boundary) return { next: null, consumed: true }
      }
      return { next: active, consumed: true }
    }
    const closeRe = active.char === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
    const cm = closeRe.exec(trimmed)
    if (cm && cm[1]!.length >= active.len) {
      return { next: null, consumed: true }
    }
    return { next: active, consumed: true }
  }

  const tickOpen = /^(`{3,}|~{3,})(.*)$/.exec(trimmed)
  if (tickOpen) {
    const ch = tickOpen[1]![0] as '`' | '~'
    if (ch !== '`' || !(tickOpen[2] ?? '').includes('`')) {
      return { next: { char: ch, len: tickOpen[1]!.length }, consumed: true }
    }
  }

  const colonOpen = parseFenceOpenLine(line)
  if (colonOpen && colonOpen.name === 'code') {
    return { next: { char: ':', len: colonOpen.colons }, consumed: true }
  }

  return { next: null, consumed: false }
}

function parseContainerFenceToNode(
  rootName: 'columns' | 'table' | 'slide',
  header: string,
  innerLines: string[],
): EditorNode {
  const attrs = parseFenceAttrs(header)

  if (rootName === 'slide') {
    const cells: string[] = []
    let curCell: string[] | null = null
    let curCellColons = 3
    let subDepth = 0
    let activeCodeFence: ActiveCodeFence | null = null
    let sawCellFence = false
    for (let i = 0; i < innerLines.length; i += 1) {
      const line = innerLines[i]!
      const fenceStep = stepCodeFenceState(innerLines, i, activeCodeFence)
      if (fenceStep.consumed) {
        activeCodeFence = fenceStep.next
        curCell?.push(line)
        continue
      }
      const glued = /^(:{6,})(cell\b[^\n]*)$/.exec(line)
      if (glued && subDepth === 0) {
        sawCellFence = true
        if (curCell) cells.push(curCell.join('\n').replace(/^\n+|\n+$/g, ''))
        curCell = []
        curCellColons = 3
        continue
      }
      const open = parseFenceOpenLine(line)
      if (open) {
        if (!curCell && open.name === 'cell' && subDepth === 0) {
          sawCellFence = true
          curCell = []
          curCellColons = open.colons
          continue
        }
        if (open.name === 'editorBlock' || open.name === 'pageBlock') {
          const taken = takeEditorBlockFence(innerLines.slice(i).join('\n'))
          if (taken) {
            if (curCell) {
              for (const part of taken.raw.split('\n')) curCell.push(part)
            }
            i += taken.raw.split('\n').length - 1
            continue
          }
        }
        subDepth += 1
        curCell?.push(line)
        continue
      }
      if (matchFenceCloseLine(line, subDepth === 0 ? curCellColons : 3) > 0) {
        if (subDepth > 0) {
          subDepth -= 1
          curCell?.push(line)
          continue
        }
        if (curCell) {
          cells.push(curCell.join('\n').replace(/^\n+|\n+$/g, ''))
          curCell = null
          curCellColons = 3
        }
        continue
      }
      curCell?.push(line)
    }
    if (curCell) cells.push(curCell.join('\n').replace(/^\n+|\n+$/g, ''))

    let cellNodes: EditorNode[]
    if (sawCellFence) {
      cellNodes = (cells.length ? cells : ['']).map((cellMd) => {
        const kids = cellMd.trim() ? parseMarkdownBlocksRaw(cellMd).doc.content : [{ type: 'paragraph' }]
        return { type: 'slideCell', content: kids.length ? kids : [{ type: 'paragraph' }] }
      })
    } else {
      const innerMd = innerLines.join('\n').trim()
      const children = innerMd ? parseMarkdownBlocksRaw(innerMd).doc.content : [{ type: 'paragraph' }]
      cellNodes = [{ type: 'slideCell', content: children.length ? children : [{ type: 'paragraph' }] }]
    }
    return {
      type: 'slide',
      attrs: {
        ...(attrs.layout ? { layout: attrs.layout } : {}),
        ...(attrs.bg ? { bg: attrs.bg } : {}),
        ...(attrs.title ? { title: attrs.title } : {}),
      },
      content: cellNodes,
    }
  }

  if (rootName === 'columns') {
    const cols: string[] = []
    let curCol: string[] | null = null
    let curColColons = 3
    let subDepth = 0
    let activeCodeFence: ActiveCodeFence | null = null
    for (let i = 0; i < innerLines.length; i += 1) {
      const line = innerLines[i]!
      if (curCol) {
        const fenceStep = stepCodeFenceState(innerLines, i, activeCodeFence)
        if (fenceStep.consumed) {
          activeCodeFence = fenceStep.next
          curCol.push(line)
          continue
        }
      }
      const glued = /^(:{6,})(column\b[^\n]*)$/.exec(line)
      if (glued && subDepth === 0) {
        if (curCol) cols.push(curCol.join('\n').replace(/^\n+|\n+$/g, ''))
        curCol = []
        curColColons = 3
        continue
      }
      const open = parseFenceOpenLine(line)
      if (open) {
        if (!curCol && open.name === 'column' && subDepth === 0) {
          curCol = []
          curColColons = open.colons
          continue
        }
        if (curCol && (open.name === 'editorBlock' || open.name === 'pageBlock')) {
          const taken = takeEditorBlockFence(innerLines.slice(i).join('\n'))
          if (taken) {
            for (const part of taken.raw.split('\n')) curCol.push(part)
            i += taken.raw.split('\n').length - 1
            continue
          }
        }
        subDepth += 1
        curCol?.push(line)
        continue
      }
      if (matchFenceCloseLine(line, subDepth === 0 ? curColColons : 3) > 0) {
        if (subDepth > 0) {
          subDepth -= 1
          curCol?.push(line)
          continue
        }
        if (curCol) {
          cols.push(curCol.join('\n').replace(/^\n+|\n+$/g, ''))
          curCol = null
          curColColons = 3
        }
        continue
      }
      curCol?.push(line)
    }
    if (curCol) cols.push(curCol.join('\n').replace(/^\n+|\n+$/g, ''))
    while (cols.length < 2) cols.push('')
    const colNodes: EditorNode[] = cols.slice(0, 5).map((colMd) => {
      const kids = colMd.trim() ? parseMarkdownBlocksRaw(colMd).doc.content : [{ type: 'paragraph' }]
      return { type: 'column', attrs: {}, content: kids.length ? kids : [{ type: 'paragraph' }] }
    })
    const ratios = normalizeColumnRatiosInternal(attrs.ratios, colNodes.length)
    return { type: 'columns', attrs: { ratios }, content: colNodes }
  }

  // rootName === 'table'
  const rows: Array<Array<{ kind: 'th' | 'td'; attrs: Record<string, unknown>; lines: string[] }>> = []
  let curRow: Array<{ kind: 'th' | 'td'; attrs: Record<string, unknown>; lines: string[] }> | null = null
  let curCell: { kind: 'th' | 'td'; attrs: Record<string, unknown>; lines: string[] } | null = null
  let curRowColons = 3
  let curCellColons = 3
  let subDepth = 0
  let activeCodeFence: ActiveCodeFence | null = null

  const ensureRow = () => {
    if (!curRow) {
      curRow = []
      rows.push(curRow)
    }
  }

  for (let i = 0; i < innerLines.length; i += 1) {
    const line = innerLines[i]!
    if (curCell) {
      const fenceStep = stepCodeFenceState(innerLines, i, activeCodeFence)
      if (fenceStep.consumed) {
        activeCodeFence = fenceStep.next
        curCell.lines.push(line)
        continue
      }
    }
    const open = parseFenceOpenLine(line)
    if (open) {
      if (subDepth === 0 && open.name === 'row') {
        curCell = null
        curRow = []
        curRowColons = open.colons
        curCellColons = 3
        rows.push(curRow)
        continue
      }
      if (subDepth === 0 && (open.name === 'th' || open.name === 'td' || open.name === 'cell')) {
        ensureRow()
        curCell = {
          kind: open.name === 'th' ? 'th' : 'td',
          attrs: parseCellFenceAttrsHost(open.header),
          lines: [],
        }
        curCellColons = open.colons
        curRow!.push(curCell)
        continue
      }
      if (curCell && (open.name === 'editorBlock' || open.name === 'pageBlock')) {
        const taken = takeEditorBlockFence(innerLines.slice(i).join('\n'))
        if (taken) {
          for (const part of taken.raw.split('\n')) curCell.lines.push(part)
          i += taken.raw.split('\n').length - 1
          continue
        }
      }
      subDepth += 1
      curCell?.lines.push(line)
      continue
    }
    const minCloseColons = subDepth > 0 ? 3 : curCell ? curCellColons : curRow ? curRowColons : 3
    if (matchFenceCloseLine(line, minCloseColons) > 0) {
      if (subDepth > 0) {
        subDepth -= 1
        curCell?.lines.push(line)
        continue
      }
      if (curCell) {
        curCell = null
        curCellColons = 3
      } else if (curRow) {
        curRow = null
        curRowColons = 3
      }
      continue
    }
    curCell?.lines.push(line)
  }

  const rowNodes: EditorNode[] = rows
    .filter((r) => r.length > 0)
    .map((cells) => ({
      type: 'tableRow',
      attrs: {},
      content: cells.map((cell) => {
        const md = cell.lines.join('\n').trim()
        const kids = md ? parseMarkdownBlocksRaw(md).doc.content : [{ type: 'paragraph' }]
        return {
          type: cell.kind === 'th' ? 'tableHeader' : 'tableCell',
          attrs: cell.attrs,
          content: kids.length ? kids : [{ type: 'paragraph' }],
        }
      }),
    }))

  return {
    type: 'table',
    attrs: {},
    content: rowNodes.length
      ? rowNodes
      : [{ type: 'tableRow', attrs: {}, content: [{ type: 'tableCell', attrs: {}, content: [{ type: 'paragraph' }] }] }],
  }
}

export function parseMarkdownBlocksRaw(rawMarkdown: string): { doc: EditorDoc; rawBlocks: Map<string, string> } {
  const src = String(rawMarkdown ?? '').replace(/\r\n/g, '\n')
  if (!src) return { doc: { type: 'doc', content: [] }, rawBlocks: new Map() }
  const content: EditorNode[] = []
  const rawBlocks = new Map<string, string>()
  const seen = new Set<string>()

  const claimId = (preferred?: string) => {
    const clean = isEditorBlockId(preferred) ? preferred.trim() : ''
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      return clean
    }
    let id = createEditorBlockId()
    while (seen.has(id)) id = createEditorBlockId()
    seen.add(id)
    return id
  }

  const pushNode = (node: EditorNode, raw: string, preferredId?: string) => {
    const id = claimId(preferredId || editorNodeBlockId(node))
    const stamped = setEditorNodeBlockId(node, id)
    content.push(stamped)
    rawBlocks.set(id, raw)
  }

  const lines = src.split('\n')
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      i += 1
      continue
    }

    // 1. Custom :::+ fences (editorBlock, pageBlock, code, table, slide)
    const fenceOpen = parseFenceOpenLine(line)
    if (fenceOpen) {
      if (fenceOpen.name === 'editorBlock' || fenceOpen.name === 'pageBlock') {
        const rest = lines.slice(i).join('\n')
        const taken = takeEditorBlockFence(rest)
        if (taken) {
          const meta = parseEditorBlockMeta(taken.header)
          const data = parseEditorBlockData(meta.kind, taken.body, meta.extras)
          const preferredId = meta.id || fenceOpen.trailingStampId
          pushNode(
            {
              type: 'editorBlock',
              attrs: { kind: meta.kind, plugin: meta.plugin, id: preferredId, blockId: preferredId, data },
            },
            taken.raw,
            preferredId,
          )
          i += taken.raw.split('\n').length
          continue
        }
      }
      if (fenceOpen.name === 'code') {
        const attrs = parseFenceAttrs(fenceOpen.header)
        const lang = (attrs.lang ?? attrs.language ?? '').trim()
        const id = (attrs.id ?? fenceOpen.trailingStampId ?? '').trim()
        let end = -1
        const bodyLines: string[] = []
        for (let j = i + 1; j < lines.length; j += 1) {
          const closeColons = matchFenceCloseLine(lines[j]!, fenceOpen.colons)
          if (closeColons > 0) {
            const afterLine = lines[j + 1]
            const boundary =
              fenceOpen.colons >= 4 ||
              afterLine === undefined ||
              !afterLine.trim() ||
              IMMEDIATE_OUTER_RE.test(afterLine)
            if (boundary) {
              end = j
              break
            }
          }
          bodyLines.push(lines[j]!)
        }
        if (end >= 0) {
          const body = bodyLines.join('\n')
          const raw = lines.slice(i, end + 1).join('\n')
          pushNode(
            {
              type: 'codeBlock',
              attrs: { language: lang || null },
              content: body ? [{ type: 'text', text: body }] : [],
            },
            raw,
            id,
          )
          i = end + 1
          continue
        }
      }
      if (fenceOpen.name === 'table' || fenceOpen.name === 'slide' || fenceOpen.name === 'columns') {
        const rootName = fenceOpen.name
        let depth = 1
        let end = -1
        let activeCodeFence: ActiveCodeFence | null = null
        for (let j = i + 1; j < lines.length; j += 1) {
          const fenceStep = stepCodeFenceState(lines, j, activeCodeFence)
          if (fenceStep.consumed) {
            activeCodeFence = fenceStep.next
            continue
          }
          const cur = lines[j]!
          const subOpen = parseFenceOpenLine(cur)
          if (subOpen) {
            if (subOpen.name === 'editorBlock' || subOpen.name === 'pageBlock') {
              const taken = takeEditorBlockFence(lines.slice(j).join('\n'))
              if (taken) {
                j += taken.raw.split('\n').length - 1
                continue
              }
            }
            depth += 1
            continue
          }
          if (matchFenceCloseLine(cur, depth === 1 ? fenceOpen.colons : 3) > 0) {
            depth -= 1
            if (depth <= 0) {
              end = j
              break
            }
          }
        }
        if (end >= 0) {
          const raw = lines.slice(i, end + 1).join('\n')
          const innerLines = lines.slice(i + 1, end)
          const parsedContainer = parseContainerFenceToNode(rootName, fenceOpen.header, innerLines)
          pushNode(parsedContainer, raw, fenceOpen.trailingStampId)
          i = end + 1
          continue
        }
      }
    }

    // 2. Standard backtick/tilde code fence
    const tickOpen = /^(`{3,}|~{3,})(.*)$/.exec(line)
    if (tickOpen) {
      const markerChar = tickOpen[1]![0]!
      const markerLen = tickOpen[1]!.length
      const { line: infoClean, id } = stripTrailingStamp(tickOpen[2] ?? '')
      const lang = infoClean.trim().split(/\s+/)[0] ?? ''
      let end = lines.length - 1
      const bodyLines: string[] = []
      for (let j = i + 1; j < lines.length; j += 1) {
        const closeRe = markerChar === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
        const cm = closeRe.exec(lines[j]!.trimStart())
        if (cm && cm[1]!.length >= markerLen) {
          end = j
          break
        }
        bodyLines.push(lines[j]!)
      }
      const body = bodyLines.join('\n')
      const raw = lines.slice(i, end + 1).join('\n')
      pushNode(
        {
          type: 'codeBlock',
          attrs: { language: lang || null },
          content: body ? [{ type: 'text', text: body }] : [],
        },
        raw,
        id,
      )
      i = end + 1
      continue
    }

    // 3. Heading
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      const { line: text, id } = stripTrailingStamp(heading[2] ?? '')
      pushNode(
        {
          type: 'heading',
          attrs: { level: Math.min(3, heading[1]!.length) },
          content: parseInlineMarkdownToNodes(text.trim()),
        },
        line,
        id,
      )
      i += 1
      continue
    }

    // 4. Horizontal rule
    const hrClean = stripTrailingStamp(line)
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(hrClean.line.trim())) {
      pushNode({ type: 'horizontalRule', attrs: {} }, line, hrClean.id)
      i += 1
      continue
    }

    // 5. Block math ($$ ... $$)
    if (line.trimStart().startsWith('$$')) {
      const { line: firstClean, id } = stripTrailingStamp(line.trim())
      if (firstClean.length > 4 && firstClean.endsWith('$$')) {
        const latex = firstClean.slice(2, -2).trim()
        pushNode({ type: 'blockMath', attrs: { latex } }, line, id)
        i += 1
        continue
      }
      let end = i
      const mathLines: string[] = []
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j]!.trim() === '$$') {
          end = j
          break
        }
        mathLines.push(lines[j]!)
      }
      if (end > i) {
        pushNode({ type: 'blockMath', attrs: { latex: mathLines.join('\n').trim() } }, lines.slice(i, end + 1).join('\n'), id)
        i = end + 1
        continue
      }
    }

    // 6. Standalone image (Markdown or <img>)
    const imgClean = stripTrailingStamp(line)
    const mdImg = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\s*$/.exec(imgClean.line.trim())
    if (mdImg) {
      pushNode(
        {
          type: 'image',
          attrs: { src: mdImg[2]!, alt: mdImg[1] ?? '', title: mdImg[3] ?? null, align: 'left' },
        },
        line,
        imgClean.id,
      )
      i += 1
      continue
    }
    if (/^<img\b[^>]*>\s*$/i.test(imgClean.line.trim())) {
      const src = /\bsrc="([^"]*)"/i.exec(imgClean.line)?.[1] ?? ''
      const alt = /\balt="([^"]*)"/i.exec(imgClean.line)?.[1] ?? ''
      const width = Number(/\bwidth="(\d+)"/i.exec(imgClean.line)?.[1] ?? '') || null
      const align = /\bdata-align="(left|center|right)"/i.exec(imgClean.line)?.[1] ?? 'left'
      pushNode({ type: 'image', attrs: { src, alt, width, align } }, line, imgClean.id)
      i += 1
      continue
    }

    // 7. Paragraph / list / blockquote / GFM table block (until next blank line or fence)
    const start = i
    const blockLines: string[] = []
    while (i < lines.length && lines[i]!.trim() !== '') {
      if (i > start && (parseFenceOpenLine(lines[i]!) || /^(`{3,}|~{3,})/.test(lines[i]!))) break
      blockLines.push(lines[i]!)
      i += 1
    }
    const raw = blockLines.join('\n')
    const first = stripTrailingStamp(blockLines[0] ?? '')
    const restLines = [first.line, ...blockLines.slice(1)]
    let blockStampId = first.id
    if (!blockStampId && restLines.length > 1) {
      const last = stripTrailingStamp(restLines[restLines.length - 1] ?? '')
      if (last.id) {
        blockStampId = last.id
        restLines[restLines.length - 1] = last.line
      }
    }
    const cleaned = restLines.join('\n')
    const firstTrim = first.line.trimStart()

    if (firstTrim.startsWith('> ') || firstTrim === '>') {
      const inner = restLines.map((l) => l.replace(/^\s*>\s?/, '')).join('\n').trim()
      const kids = inner ? parseMarkdownBlocksRaw(inner).doc.content : [{ type: 'paragraph' }]
      pushNode({ type: 'blockquote', attrs: {}, content: kids.length ? kids : [{ type: 'paragraph' }] }, raw, blockStampId)
    } else if (/^[-*+]\s+\[([ xX])\]\s*/.test(firstTrim)) {
      const items: EditorNode[] = restLines
        .filter((l) => l.trim().length > 0)
        .map((l) => {
          const m = /^\s*[-*+]\s+\[([ xX])\]\s*(.*)$/.exec(l)
          const checked = m ? m[1]!.toLowerCase() === 'x' : false
          const itemText = m ? m[2]!.trim() : l.trim()
          return {
            type: 'taskItem',
            attrs: { checked },
            content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(itemText) }],
          }
        })
      pushNode({ type: 'taskList', attrs: {}, content: items }, raw, blockStampId)
    } else if (/^[-*+]\s/.test(firstTrim)) {
      const items: EditorNode[] = restLines
        .filter((l) => l.trim().length > 0)
        .map((l) => {
          const itemText = l.replace(/^\s*[-*+]\s+/, '').trim()
          return {
            type: 'listItem',
            attrs: {},
            content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(itemText) }],
          }
        })
      pushNode({ type: 'bulletList', attrs: {}, content: items }, raw, blockStampId)
    } else if (/^\d+[.)]\s/.test(firstTrim)) {
      const startNum = Number(/^\s*(\d+)[.)]\s/.exec(first.line)?.[1] ?? '1') || 1
      const items: EditorNode[] = restLines
        .filter((l) => l.trim().length > 0)
        .map((l) => {
          const itemText = l.replace(/^\s*\d+[.)]\s+/, '').trim()
          return {
            type: 'listItem',
            attrs: {},
            content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(itemText) }],
          }
        })
      pushNode({ type: 'orderedList', attrs: startNum > 1 ? { start: startNum } : {}, content: items }, raw, blockStampId)
    } else if (blockLines.length >= 2 && blockLines[0]!.includes('|') && /^\s*\|?[\s:-]+\|/.test(blockLines[1]!)) {
      pushNode(parseGfmTableToNode(restLines), raw, blockStampId)
    } else {
      pushNode(
        {
          type: 'paragraph',
          attrs: {},
          content: parseInlineMarkdownToNodes(cleaned),
        },
        raw,
        blockStampId,
      )
    }
  }

  return { doc: { type: 'doc', content }, rawBlocks }
}
