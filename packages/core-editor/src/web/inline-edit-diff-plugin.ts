import { Extension, type Editor, type JSONContent } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { lineDiff, textDiff } from '@biu/types/text-diff'
import { encodeBlankParagraphsForParse } from './block-id.ts'
import { stripMarkdownLine } from './content-jump.ts'
import { tEditor } from './locales/index.ts'

export type InlineEditDiffPreview = {
  from: number
  to: number
  originalText: string
  proposedText: string
  streaming: boolean
}

export type InlineEditDiffStats = {
  mode: 'line' | 'char'
  added: number
  removed: number
}

export type InlineEditMappedRange = {
  from: number
  to: number
  hadSelection: boolean
  invalidated: boolean
  /** True when a concurrent document edit overlapped this target range while inline-edit was active. */
  modifiedRemotely?: boolean
}

type InlineEditDiffState = {
  targetRange: InlineEditMappedRange | null
  preview: InlineEditDiffPreview | null
  decorations: DecorationSet
}

type InlineEditDiffMeta =
  | { kind: 'target'; range: { from: number; to: number } | null }
  | { preview: InlineEditDiffPreview | null; keepTargetRange?: boolean }

export const INLINE_EDIT_DIFF_PLUGIN = new PluginKey<InlineEditDiffState>('page-inline-edit-diff')

export function computeInlineEditDiffStats(originalText: string, proposedText: string): InlineEditDiffStats {
  const orig = originalText.replace(/\r\n?/g, '\n')
  const prop = proposedText.replace(/\r\n?/g, '\n')
  if (orig.includes('\n') || prop.includes('\n')) {
    const origLines = orig
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join('\n')
    const propLines = prop
      .split('\n')
      .map((l) => stripMarkdownLine(l))
      .filter(Boolean)
      .join('\n')
    const diff = lineDiff(origLines, propLines)
    let added = 0
    let removed = 0
    for (const row of diff) {
      if (row.type === 'add') added += 1
      else if (row.type === 'remove') removed += 1
    }
    return { mode: 'line', added, removed }
  }
  const propPlain = stripMarkdownLine(prop)
  const diff = textDiff(orig, propPlain)
  let added = 0
  let removed = 0
  for (const span of diff) {
    if (span.type === 'add') added += span.text.length
    else if (span.type === 'remove') removed += span.text.length
  }
  if (added === 0 && removed === 0 && prop.trim() !== orig.trim()) {
    return { mode: 'char', added: propPlain.length, removed: orig.length }
  }
  return { mode: 'char', added, removed }
}

/** 将行内 Markdown 片段安全渲染为纯 DOM 节点（不使用 innerHTML）。 */
function appendInlineMarkdownDom(parent: HTMLElement, text: string) {
  const tokenRe =
    /(\*\*[^*]+\*\*|~~[^~]+~~|`[^`]+`|\[[^\]]+\]\([^)]+\)|(?:^|[^\w*])\*[^*]+\*(?=[^\w*]|$))/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(text)) !== null) {
    const raw = match[0]!
    let start = match.index
    let prefix = ''
    if (raw.length > 2 && raw[1] === '*' && raw[0] !== '*') {
      prefix = raw[0]!
      start += 1
    }
    if (start > last) parent.appendChild(document.createTextNode(text.slice(last, start)))
    if (prefix) parent.appendChild(document.createTextNode(prefix))
    const tok = prefix ? raw.slice(1) : raw
    if (tok.startsWith('**') && tok.endsWith('**')) {
      const el = document.createElement('strong')
      el.textContent = tok.slice(2, -2)
      parent.appendChild(el)
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      const el = document.createElement('s')
      el.textContent = tok.slice(2, -2)
      parent.appendChild(el)
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      const el = document.createElement('code')
      el.textContent = tok.slice(1, -1)
      parent.appendChild(el)
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      const el = document.createElement('em')
      el.textContent = tok.slice(1, -1)
      parent.appendChild(el)
    } else if (tok.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\([^)]+\)$/.exec(tok)
      const el = document.createElement('span')
      el.className = 'editor-inline-diff-link'
      el.textContent = linkMatch ? linkMatch[1]! : tok
      parent.appendChild(el)
    } else {
      parent.appendChild(document.createTextNode(tok))
    }
    last = match.index + raw.length
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)))
}

function createInlineAddWidget(text: string, streaming: boolean, renderMarkdown = false) {
  return () => {
    const span = document.createElement('span')
    span.className = streaming ? 'editor-inline-diff-add is-streaming' : 'editor-inline-diff-add'
    span.dataset.inlineDiff = 'add'
    span.contentEditable = 'false'
    if (text) {
      if (renderMarkdown) appendInlineMarkdownDom(span, text)
      else span.textContent = text
    } else if (streaming) {
      span.textContent = tEditor('inlineEdit.generating')
    }
    if (streaming && text) {
      const caret = document.createElement('span')
      caret.className = 'editor-inline-diff-caret'
      caret.setAttribute('aria-hidden', 'true')
      span.appendChild(caret)
    }
    return span
  }
}

function createBlockAddWidget(lines: readonly string[], streaming: boolean, inlineContainer = false) {
  return () => {
    const wrap = document.createElement(inlineContainer ? 'span' : 'div')
    wrap.className = streaming ? 'editor-inline-diff-block-add is-streaming' : 'editor-inline-diff-block-add'
    wrap.dataset.inlineDiff = 'add'
    wrap.contentEditable = 'false'

    let inCode = false
    const rendered = lines.length ? lines : streaming ? [''] : []
    for (let i = 0; i < rendered.length; i += 1) {
      const rawLine = rendered[i]!
      const trimmed = rawLine.trim()
      if (/^(`{3,}|~{3,})/.test(trimmed)) {
        inCode = !inCode
        continue
      }
      const lineEl = document.createElement(inlineContainer ? 'span' : 'div')
      lineEl.className = 'editor-inline-diff-block-line'
      if (inCode) {
        lineEl.classList.add('is-code')
        lineEl.textContent = rawLine
      } else if (/^#{1,6}\s+/.test(trimmed)) {
        lineEl.classList.add('is-heading')
        appendInlineMarkdownDom(lineEl, trimmed.replace(/^#{1,6}\s+/, ''))
      } else if (/^>\s+/.test(trimmed)) {
        lineEl.classList.add('is-quote')
        appendInlineMarkdownDom(lineEl, trimmed.replace(/^>\s+/, ''))
      } else if (/^[-*+]\s+/.test(trimmed)) {
        lineEl.classList.add('is-list')
        appendInlineMarkdownDom(lineEl, `• ${trimmed.replace(/^[-*+]\s+/, '')}`)
      } else if (trimmed) {
        appendInlineMarkdownDom(lineEl, rawLine)
      } else if (streaming && rendered.length === 1) {
        lineEl.classList.add('is-placeholder')
        lineEl.textContent = tEditor('inlineEdit.generating')
      } else {
        continue
      }
      if (streaming && i === rendered.length - 1 && trimmed) {
        const caret = document.createElement('span')
        caret.className = 'editor-inline-diff-caret'
        caret.setAttribute('aria-hidden', 'true')
        lineEl.appendChild(caret)
      }
      wrap.appendChild(lineEl)
    }

    if (!wrap.childNodes.length && streaming) {
      const lineEl = document.createElement(inlineContainer ? 'span' : 'div')
      lineEl.className = 'editor-inline-diff-block-line is-placeholder'
      lineEl.textContent = tEditor('inlineEdit.generating')
      wrap.appendChild(lineEl)
    }
    return wrap
  }
}

function extractInlineSliceMap(doc: PmNode, from: number, to: number) {
  let text = ''
  const posMap: number[] = []
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isText && node.text) {
      const start = Math.max(0, from - pos)
      const end = Math.min(node.text.length, to - pos)
      if (end > start) {
        text += node.text.slice(start, end)
        for (let i = start; i < end; i += 1) {
          posMap.push(pos + i)
        }
      }
      return false
    }
    if (node.isInline && node.isLeaf && pos >= from && pos < to) {
      text += '\ufffc'
      posMap.push(pos)
      return false
    }
  })
  return { text, posMap }
}

type SelectedBlock = {
  blockPos: number
  nodeSize: number
  selFrom: number
  selTo: number
  fullBlock: boolean
  text: string
}

function collectSelectedBlocks(doc: PmNode, from: number, to: number): SelectedBlock[] {
  const blocks: SelectedBlock[] = []
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return
    const contentStart = pos + 1
    const contentEnd = pos + node.nodeSize - 1
    const selFrom = Math.max(from, contentStart)
    const selTo = Math.min(to, contentEnd)
    if (selTo < selFrom) return false
    const text = doc.textBetween(selFrom, selTo, '\n')
    blocks.push({
      blockPos: pos,
      nodeSize: node.nodeSize,
      selFrom,
      selTo,
      fullBlock: selFrom <= contentStart && selTo >= contentEnd,
      text,
    })
    return false
  })
  return blocks
}

function isBlockBoundaryPos(doc: PmNode, pos: number): boolean {
  if (pos < 0 || pos > doc.content.size) return false
  try {
    const $pos = doc.resolve(pos)
    return $pos.parent.isBlock && !$pos.parent.isTextblock
  } catch {
    return false
  }
}

function parseLogicalMarkdownLines(raw: string): Array<{ raw: string; plain: string }> {
  const norm = raw.replace(/\r\n?/g, '\n')
  const out: Array<{ raw: string; plain: string }> = []
  let inFence = false
  for (const line of norm.split('\n')) {
    const trimmed = line.trim()
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence
      out.push({ raw: line, plain: '' })
      continue
    }
    if (inFence) {
      out.push({ raw: line, plain: line })
      continue
    }
    if (!trimmed) continue
    out.push({ raw: line, plain: stripMarkdownLine(line) })
  }
  return out
}

export function buildInlineEditDiffDecorations(
  doc: PmNode,
  preview: InlineEditDiffPreview | null,
): DecorationSet {
  if (!preview) return DecorationSet.empty
  const size = doc.content.size
  const from = Math.min(Math.max(0, preview.from), size)
  const to = Math.min(Math.max(from, preview.to), size)
  const proposed = preview.proposedText.replace(/\r\n?/g, '\n')
  const decos: Decoration[] = []

  // Case 1: Cursor insertion (empty selection)
  if (to <= from) {
    if (!proposed.trim() && !preview.streaming) return DecorationSet.empty
    if (proposed.includes('\n')) {
      const lines = proposed.split('\n').filter((l) => l.trim().length > 0)
      decos.push(
        Decoration.widget(from, createBlockAddWidget(lines, preview.streaming, true), {
          side: 1,
          key: `inline-add-cursor-block-${preview.streaming ? 's' : 'r'}-${proposed.length}`,
        }),
      )
    } else {
      decos.push(
        Decoration.widget(from, createInlineAddWidget(proposed, preview.streaming, true), {
          side: 1,
          key: `inline-add-cursor-${preview.streaming ? 's' : 'r'}-${proposed.length}`,
        }),
      )
    }
    return DecorationSet.create(doc, decos)
  }

  let isSingleBlock = false
  try {
    const $from = doc.resolve(from)
    const $to = doc.resolve(to)
    isSingleBlock = $from.sameParent($to) && $from.parent.isTextblock
  } catch {
    isSingleBlock = false
  }
  const isProposedMultiLine = proposed.includes('\n')

  // Case 2A: Single-block inline edit -> char/word-level inline red/green diff
  if (isSingleBlock && !isProposedMultiLine) {
    if (preview.streaming) {
      decos.push(
        Decoration.inline(from, to, {
          class: 'editor-inline-diff-del',
          'data-inline-diff': 'del',
        }),
      )
      decos.push(
        Decoration.widget(to, createInlineAddWidget(proposed, true, true), {
          side: 1,
          key: `inline-stream-add-${proposed.length}`,
        }),
      )
      return DecorationSet.create(doc, decos)
    }

    const { text: origText, posMap } = extractInlineSliceMap(doc, from, to)
    const proposedPlain = stripMarkdownLine(proposed)
    if (!origText || !posMap.length || proposedPlain === origText) {
      if (proposed.trim() && proposed.trim() !== origText.trim()) {
        decos.push(
          Decoration.inline(from, to, {
            class: 'editor-inline-diff-del',
            'data-inline-diff': 'del',
          }),
        )
        decos.push(
          Decoration.widget(to, createInlineAddWidget(proposed, false, true), {
            side: 1,
            key: `inline-format-add-${proposed.length}`,
          }),
        )
      }
      return decos.length ? DecorationSet.create(doc, decos) : DecorationSet.empty
    }

    const spans = textDiff(origText, proposedPlain)
    let cursor = 0
    let widgetSeq = 0
    for (const span of spans) {
      if (span.type === 'equal') {
        cursor += span.text.length
        continue
      }
      if (span.type === 'remove') {
        const startPos = posMap[cursor]
        const endPos = posMap[cursor + span.text.length - 1]
        if (startPos != null && endPos != null) {
          decos.push(
            Decoration.inline(startPos, endPos + 1, {
              class: 'editor-inline-diff-del',
              'data-inline-diff': 'del',
            }),
          )
        }
        cursor += span.text.length
        continue
      }
      // insert
      const anchorPos = cursor === 0 ? from : cursor < posMap.length ? posMap[cursor - 1]! + 1 : to
      const side = cursor === 0 ? -1 : 1
      decos.push(
        Decoration.widget(anchorPos, createInlineAddWidget(span.text, false, false), {
          side,
          key: `inline-word-add-${widgetSeq++}-${anchorPos}`,
        }),
      )
    }
    return decos.length ? DecorationSet.create(doc, decos) : DecorationSet.empty
  }

  // Case 2B: Multi-block / Multi-line edit -> block-level red-above / green-below diff
  const blocks = collectSelectedBlocks(doc, from, to)
  if (!blocks.length) return DecorationSet.empty

  const placeBlockAddWidget = (afterBlock: SelectedBlock | null, firstBlock: SelectedBlock, addLines: string[], seq: number) => {
    if (!addLines.length && !preview.streaming) return
    if (afterBlock) {
      const boundary = afterBlock.blockPos + afterBlock.nodeSize
      if (isBlockBoundaryPos(doc, boundary)) {
        decos.push(
          Decoration.widget(boundary, createBlockAddWidget(addLines, preview.streaming, false), {
            side: -1,
            key: `block-add-${seq}-${boundary}-${addLines.length}`,
          }),
        )
        return
      }
      decos.push(
        Decoration.widget(afterBlock.selTo, createBlockAddWidget(addLines, preview.streaming, true), {
          side: 1,
          key: `block-add-inline-${seq}-${afterBlock.selTo}-${addLines.length}`,
        }),
      )
      return
    }
    const beforeBoundary = firstBlock.blockPos
    if (isBlockBoundaryPos(doc, beforeBoundary)) {
      decos.push(
        Decoration.widget(beforeBoundary, createBlockAddWidget(addLines, preview.streaming, false), {
          side: -1,
          key: `block-add-head-${seq}-${beforeBoundary}-${addLines.length}`,
        }),
      )
    } else {
      decos.push(
        Decoration.widget(firstBlock.selFrom, createBlockAddWidget(addLines, preview.streaming, true), {
          side: -1,
          key: `block-add-head-inline-${seq}-${firstBlock.selFrom}-${addLines.length}`,
        }),
      )
    }
  }

  if (preview.streaming) {
    for (const blk of blocks) {
      if (blk.selTo > blk.selFrom) {
        decos.push(
          Decoration.inline(blk.selFrom, blk.selTo, {
            class: 'editor-inline-diff-del',
            'data-inline-diff': 'del',
          }),
        )
      }
      if (blk.fullBlock) {
        decos.push(Decoration.node(blk.blockPos, blk.blockPos + blk.nodeSize, { class: 'editor-inline-diff-del-block' }))
      }
    }
    const streamLines = proposed ? proposed.split('\n') : []
    placeBlockAddWidget(blocks[blocks.length - 1]!, blocks[0]!, streamLines, 0)
    return DecorationSet.create(doc, decos)
  }

  const parsedProp = parseLogicalMarkdownLines(proposed)
  const comparableProp = parsedProp.filter((item) => item.plain.length > 0)

  // Map every original diff line back to its owning SelectedBlock and exact ProseMirror span so
  // multi-line blocks (e.g. codeBlock containing internal '\n') stay 1-to-1 with lineDiff rows.
  type OrigDiffLine = {
    block: SelectedBlock
    blockIdx: number
    text: string
    lineFrom: number
    lineTo: number
    isWholeBlock: boolean
  }
  const origLines: OrigDiffLine[] = []
  const blockLineTotals = new Array<number>(blocks.length).fill(0)
  for (let blockIdx = 0; blockIdx < blocks.length; blockIdx += 1) {
    const blk = blocks[blockIdx]!
    if (!blk.text.includes('\n')) {
      origLines.push({
        block: blk,
        blockIdx,
        text: blk.text.replace(/\r/g, ''),
        lineFrom: blk.selFrom,
        lineTo: blk.selTo,
        isWholeBlock: true,
      })
      blockLineTotals[blockIdx] = 1
      continue
    }
    const { text: sliceText, posMap } = extractInlineSliceMap(doc, blk.selFrom, blk.selTo)
    let lineStart = 0
    let addedForBlock = 0
    for (let idx = 0; idx <= sliceText.length; idx += 1) {
      if (idx < sliceText.length && sliceText[idx] !== '\n') continue
      const cleanPart = sliceText.slice(lineStart, idx).replace(/\r$/, '')
      if (cleanPart.length > 0) {
        const startPos = posMap[lineStart]
        const endPos = posMap[lineStart + cleanPart.length - 1]
        origLines.push({
          block: blk,
          blockIdx,
          text: cleanPart,
          lineFrom: startPos ?? blk.selFrom,
          lineTo: startPos != null && endPos != null ? endPos + 1 : startPos ?? blk.selFrom,
          isWholeBlock: false,
        })
        addedForBlock += 1
      }
      lineStart = idx + 1
    }
    if (addedForBlock === 0) {
      origLines.push({
        block: blk,
        blockIdx,
        text: '',
        lineFrom: blk.selFrom,
        lineTo: blk.selTo,
        isWholeBlock: true,
      })
      blockLineTotals[blockIdx] = 1
    } else {
      blockLineTotals[blockIdx] = addedForBlock
    }
  }

  const diff = lineDiff(
    origLines.map((item) => item.text).join('\n'),
    comparableProp.map((item) => item.plain).join('\n'),
  )

  const removedPerBlock = new Array<number>(blocks.length).fill(0)
  let origIdx = 0
  let propIdx = 0
  let lastBlock: SelectedBlock | null = null
  let widgetSeq = 0
  let i = 0

  while (i < diff.length) {
    const row = diff[i]!
    if (row.type === 'equal') {
      const entry = origLines[origIdx]
      if (entry) lastBlock = entry.block
      origIdx += 1
      propIdx += 1
      i += 1
      continue
    }
    if (row.type === 'remove') {
      const entry = origLines[origIdx]
      if (entry) {
        if (entry.lineTo > entry.lineFrom) {
          decos.push(
            Decoration.inline(entry.lineFrom, entry.lineTo, {
              class: 'editor-inline-diff-del',
              'data-inline-diff': 'del',
            }),
          )
        }
        removedPerBlock[entry.blockIdx] = (removedPerBlock[entry.blockIdx] ?? 0) + 1
        if (entry.block.fullBlock && removedPerBlock[entry.blockIdx] === blockLineTotals[entry.blockIdx]) {
          decos.push(
            Decoration.node(entry.block.blockPos, entry.block.blockPos + entry.block.nodeSize, {
              class: 'editor-inline-diff-del-block',
            }),
          )
        }
        lastBlock = entry.block
      }
      origIdx += 1
      i += 1
      continue
    }
    // Contiguous run of 'add' lines
    const addLines: string[] = []
    while (i < diff.length && diff[i]!.type === 'add') {
      const entry = comparableProp[propIdx]
      addLines.push(entry ? entry.raw : diff[i]!.text)
      propIdx += 1
      i += 1
    }
    placeBlockAddWidget(lastBlock, blocks[0]!, addLines, widgetSeq++)
  }

  return decos.length ? DecorationSet.create(doc, decos) : DecorationSet.empty
}

function doesTransactionOverlapRange(
  tr: Transaction,
  baseFrom: number,
  baseTo: number,
): boolean {
  let curFrom = baseFrom
  let curTo = baseTo
  for (const step of tr.steps) {
    const map = step.getMap()
    let overlaps = false
    map.forEach((oldStart, oldEnd, newStart, newEnd) => {
      if (overlaps) return
      if (curTo > curFrom) {
        if (oldStart === oldEnd) {
          if (oldStart > curFrom && oldStart < curTo) {
            overlaps = true
          }
        } else if (oldStart < curTo && oldEnd > curFrom) {
          overlaps = true
        }
      } else if (oldStart === oldEnd) {
        if (oldStart === curFrom && newEnd > newStart) {
          overlaps = true
        }
      } else if (oldStart < curFrom && oldEnd > curFrom) {
        overlaps = true
      }
    })
    if (overlaps) return true
    curFrom = map.map(curFrom, 1)
    curTo = map.map(curTo, -1)
  }
  return false
}

export const inlineEditDiff = Extension.create({
  name: 'inlineEditDiff',
  addProseMirrorPlugins() {
    return [
      new Plugin<InlineEditDiffState>({
        key: INLINE_EDIT_DIFF_PLUGIN,
        state: {
          init: () => ({ targetRange: null, preview: null, decorations: DecorationSet.empty }),
          apply(tr, prev) {
            const meta = tr.getMeta(INLINE_EDIT_DIFF_PLUGIN) as InlineEditDiffMeta | undefined
            if (meta !== undefined) {
              if ('kind' in meta) {
                if (!meta.range) {
                  return { targetRange: null, preview: null, decorations: DecorationSet.empty }
                }
                const size = tr.doc.content.size
                const from = Math.max(0, Math.min(meta.range.from, size))
                const to = Math.max(from, Math.min(meta.range.to, size))
                return {
                  targetRange: { from, to, hadSelection: to > from, invalidated: false, modifiedRemotely: false },
                  preview: null,
                  decorations: DecorationSet.empty,
                }
              }
              if (!meta.preview) {
                return {
                  targetRange: meta.keepTargetRange ? prev.targetRange : null,
                  preview: null,
                  decorations: DecorationSet.empty,
                }
              }
              if (prev.targetRange?.invalidated) {
                return {
                  targetRange: prev.targetRange,
                  preview: null,
                  decorations: DecorationSet.empty,
                }
              }
              const size = tr.doc.content.size
              const from = Math.max(0, Math.min(meta.preview.from, size))
              const to = Math.max(from, Math.min(meta.preview.to, size))
              const targetRange: InlineEditMappedRange = prev.targetRange
                ? { ...prev.targetRange, from, to }
                : { from, to, hadSelection: to > from, invalidated: false, modifiedRemotely: false }
              const nextPreview: InlineEditDiffPreview = { ...meta.preview, from, to }
              return {
                targetRange,
                preview: nextPreview,
                decorations: buildInlineEditDiffDecorations(tr.doc, nextPreview),
              }
            }
            if (tr.docChanged && (prev.targetRange || prev.preview)) {
              const baseRange: InlineEditMappedRange = prev.targetRange ?? {
                from: prev.preview!.from,
                to: prev.preview!.to,
                hadSelection: prev.preview!.to > prev.preview!.from,
                invalidated: false,
                modifiedRemotely: false,
              }
              let nextTargetRange = baseRange
              if (!baseRange.invalidated) {
                const overlapped =
                  Boolean(baseRange.modifiedRemotely) ||
                  doesTransactionOverlapRange(tr, baseRange.from, baseRange.to)
                const fromRes = tr.mapping.mapResult(baseRange.from, 1)
                const toRes = tr.mapping.mapResult(baseRange.to, -1)
                const collapsed = baseRange.hadSelection ? toRes.pos <= fromRes.pos : fromRes.deleted
                const size = tr.doc.content.size
                const from = Math.max(0, Math.min(fromRes.pos, size))
                const to = Math.max(from, Math.min(toRes.pos, size))
                nextTargetRange = {
                  from,
                  to,
                  hadSelection: baseRange.hadSelection,
                  invalidated: collapsed,
                  modifiedRemotely: overlapped,
                }
              }
              if (nextTargetRange.invalidated || !prev.preview) {
                return {
                  targetRange: nextTargetRange,
                  preview: null,
                  decorations: DecorationSet.empty,
                }
              }
              const nextPreview: InlineEditDiffPreview = {
                ...prev.preview,
                from: nextTargetRange.from,
                to: nextTargetRange.to,
              }
              return {
                targetRange: nextTargetRange,
                preview: nextPreview,
                decorations: buildInlineEditDiffDecorations(tr.doc, nextPreview),
              }
            }
            return prev
          },
        },
        props: {
          decorations(state) {
            return INLINE_EDIT_DIFF_PLUGIN.getState(state)?.decorations ?? DecorationSet.empty
          },
        },
      }),
    ]
  },
})

export function setInlineEditTargetRange(editor: Editor, range: { from: number; to: number } | null) {
  if (editor.isDestroyed) return
  editor.view.dispatch(editor.state.tr.setMeta(INLINE_EDIT_DIFF_PLUGIN, { kind: 'target', range } satisfies InlineEditDiffMeta))
}

export function getInlineEditDiffRange(editor: Editor): InlineEditMappedRange | null {
  if (editor.isDestroyed) return null
  const state = INLINE_EDIT_DIFF_PLUGIN.getState(editor.state)
  if (!state) return null
  if (state.targetRange) return state.targetRange
  if (state.preview) {
    return {
      from: state.preview.from,
      to: state.preview.to,
      hadSelection: state.preview.to > state.preview.from,
      invalidated: false,
      modifiedRemotely: false,
    }
  }
  return null
}

export function setInlineEditDiffPreview(
  editor: Editor,
  preview: InlineEditDiffPreview | null,
  opts?: { keepTargetRange?: boolean },
) {
  if (editor.isDestroyed) return
  if (preview === null) {
    const prev = INLINE_EDIT_DIFF_PLUGIN.getState(editor.state)
    if (prev && prev.preview === null && (opts?.keepTargetRange || prev.targetRange === null)) {
      return
    }
  }
  editor.view.dispatch(
    editor.state.tr.setMeta(INLINE_EDIT_DIFF_PLUGIN, {
      preview,
      ...(opts?.keepTargetRange ? { keepTargetRange: true } : {}),
    } satisfies InlineEditDiffMeta),
  )
}

/**
 * 将审阅确认后的 Markdown 结果按编辑器同源 schema 写回选区（单次事务，支持 ⌘Z 一步撤销）。
 * - 单段无换行的普通文本/行内样式（加粗、斜体、链接、行内代码等）原地行内替换，不拆分当前块；
 * - 多段或块级结构（标题、列表、引用、代码块等）完整按块级 AST 替换。
 */
export function applyMarkdownInlineEdit(
  editor: Editor,
  range: { from: number; to: number },
  text: string,
): boolean {
  if (editor.isDestroyed) return false
  const size = editor.state.doc.content.size
  const from = Math.max(0, Math.min(range.from, size))
  const to = Math.max(from, Math.min(range.to, size))
  const norm = text.replace(/\r\n?/g, '\n')
  const manager = (
    editor.storage as { markdown?: { manager?: { parse?: (md: string) => JSONContent } } }
  )?.markdown?.manager

  let isSingleBlock = false
  try {
    const $from = editor.state.doc.resolve(from)
    const $to = editor.state.doc.resolve(to)
    isSingleBlock = $from.sameParent($to) && $from.parent.isTextblock
  } catch {
    isSingleBlock = false
  }

  let content: string | JSONContent | JSONContent[] = norm
  if (manager?.parse && norm.trim()) {
    try {
      const parsed = manager.parse(encodeBlankParagraphsForParse(norm))
      const blocks = Array.isArray(parsed?.content) ? parsed.content : []
      if (isSingleBlock && !norm.includes('\n') && blocks.length === 1 && blocks[0]?.type === 'paragraph') {
        const inlineNodes = Array.isArray(blocks[0]!.content) ? blocks[0]!.content : []
        if (inlineNodes.length) content = inlineNodes
      } else if (blocks.length > 0) {
        content = blocks
      }
    } catch {
      /* 解析异常时退回纯文本写回 */
    }
  }

  return editor.chain().focus().insertContentAt({ from, to }, content).run()
}
