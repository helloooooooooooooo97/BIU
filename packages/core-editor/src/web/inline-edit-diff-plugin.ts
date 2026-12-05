import { Extension, type Editor, type JSONContent } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { lineDiff, textDiff } from '@biu/types/text-diff'
import { encodeBlankParagraphsForParse } from './block-id.ts'
import { stripMarkdownLine } from './content-jump.ts'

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

type InlineEditDiffState = {
  preview: InlineEditDiffPreview | null
  decorations: DecorationSet
}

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
      span.textContent = '生成中…'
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
        lineEl.textContent = '生成中…'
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
      lineEl.textContent = '生成中…'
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
  const origComparable = blocks.map((b) => b.text)
  const diff = lineDiff(origComparable.join('\n'), comparableProp.map((item) => item.plain).join('\n'))

  let origIdx = 0
  let propIdx = 0
  let lastBlock: SelectedBlock | null = null
  let widgetSeq = 0
  let i = 0

  while (i < diff.length) {
    const row = diff[i]!
    if (row.type === 'equal') {
      lastBlock = blocks[origIdx] ?? lastBlock
      origIdx += 1
      propIdx += 1
      i += 1
      continue
    }
    if (row.type === 'remove') {
      const blk = blocks[origIdx]
      if (blk) {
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
        lastBlock = blk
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

export const inlineEditDiff = Extension.create({
  name: 'inlineEditDiff',
  addProseMirrorPlugins() {
    return [
      new Plugin<InlineEditDiffState>({
        key: INLINE_EDIT_DIFF_PLUGIN,
        state: {
          init: () => ({ preview: null, decorations: DecorationSet.empty }),
          apply(tr, prev) {
            const meta = tr.getMeta(INLINE_EDIT_DIFF_PLUGIN) as { preview: InlineEditDiffPreview | null } | undefined
            if (meta !== undefined) {
              return {
                preview: meta.preview,
                decorations: buildInlineEditDiffDecorations(tr.doc, meta.preview),
              }
            }
            if (tr.docChanged && prev.preview) {
              const from = tr.mapping.map(prev.preview.from, 1)
              const to = tr.mapping.map(prev.preview.to, -1)
              const nextPreview = { ...prev.preview, from, to: Math.max(from, to) }
              return {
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

export function setInlineEditDiffPreview(editor: Editor, preview: InlineEditDiffPreview | null) {
  if (editor.isDestroyed) return
  editor.view.dispatch(editor.state.tr.setMeta(INLINE_EDIT_DIFF_PLUGIN, { preview }))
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
