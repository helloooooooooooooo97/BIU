import {
  Node,
  mergeAttributes,
  parseIndentedBlocks,
  renderNestedMarkdownContent,
  wrappingInputRule,
  type JSONContent,
} from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Markdown } from '@tiptap/markdown'
import type * as Y from 'yjs'
import type { Awareness } from 'y-protocols/awareness'
import { sanitizeTextblockChildren, type EditorNode } from '@biu/type-file-system/editor-doc'
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight'
import { pageImage } from './editor-image.ts'
import { pageFileDrop } from './page-file-drop.ts'
import Placeholder from '@tiptap/extension-placeholder'
import { TableKit } from '@tiptap/extension-table'
import { pageTable, pageTableCell, pageTableHeader } from './editor-table.ts'
import StarterKit from '@tiptap/starter-kit'
import { Paragraph } from '@tiptap/extension-paragraph'
import { onEditorLowlightReady, pageLowlight } from './editor-lowlight.ts'
import { pageTextStyle, pageHighlight, Color } from './color-marks.ts'
import { headingSkin } from './heading-skin.ts'
import { pageBlock } from './page-block.ts'
import { pageTrailingLine } from './trailing-paragraph.ts'
import { slideExtensions } from './slide.ts'
import { columnsExtensions } from './columns.ts'
import { pageFind } from './find-plugin.ts'
import { editorComments } from './comment-plugin.ts'
import { pageBlockIds } from './block-id.ts'
import { pageFilter } from './filter-plugin.ts'
import { pageOutline } from './outline-plugin.ts'
import { pageAgentEdit } from './agent-edit-plugin.ts'
import { inlineEditDiff } from './inline-edit-diff-plugin.ts'
import { slashCommand } from './slash.ts'
import { pageMention } from './mention.ts'
import { pageMathematics } from './page-math.ts'
import { createCodeBlockNodeView } from './page-mermaid.ts'
import { formatCodeFence, takeCodeFence } from './code-md.ts'
import { isPageBlockId } from '../page-block-fence.ts'
import { tEditor } from './locales/index.ts'
import {
  createYjsAgentHighlightExtension,
  createYjsAwarenessCursorExtension,
  type YjsAwarenessUser,
} from './yjs-agent-awareness.ts'

function isBlankParagraph(node: { content?: unknown } | null | undefined) {
  const content = Array.isArray(node?.content) ? node.content : []
  if (content.length === 0) return true
  if (content.length !== 1) return false
  const item = content[0] as { type?: string; text?: string }
  if (item?.type !== 'text') return false
  const text = String(item.text ?? '')
    .replace(/\u00a0/g, '')
    .replace(/&nbsp;/gi, '')
    .trim()
  return !text
}

/** 官方空段会写成 &nbsp;，源码/正文里会直接看见这串字符。空段改成真正的空行。 */
const pageParagraph = Paragraph.extend({
  renderMarkdown: (node, h) => {
    if (!node || isBlankParagraph(node)) return ''
    return h.renderChildren(Array.isArray(node.content) ? node.content : [])
  },
})

function sanitizeMarkdownJson(doc: JSONContent): JSONContent {
  if (!doc || typeof doc !== 'object' || typeof doc.type !== 'string') return doc
  return sanitizeTextblockChildren(doc as EditorNode) as JSONContent
}

/**
 * `@tiptap/markdown` 会把 `{{![alt](src)}}`、`前文 ![alt](src)`、表格单元格图片或列表项图片
 * 解析为 `paragraph`/`heading` 内部嵌套块级 `image`（`inline: false`）。
 * ProseMirror 随后在 `setNodeMarkup`（如 `block-id` 插件分配 ID）校验内容时会抛出
 * `RangeError: Invalid content for node type paragraph`。
 * 在 Markdown 解析出口统一把混排块级节点提升为同级块，保证所有解析路径产出合法文档树。
 */
const pageMarkdown = Markdown.extend({
  onBeforeCreate(event) {
    this.parent?.(event)
    const manager = this.editor.markdown
    if (!manager) return
    const originalParse = manager.parse.bind(manager)
    manager.parse = (markdown: string) => sanitizeMarkdownJson(originalParse(markdown))
    const initial = this.editor.options.content
    if (initial && typeof initial === 'object' && !Array.isArray(initial) && (initial as JSONContent).type === 'doc') {
      this.editor.options.content = sanitizeMarkdownJson(initial as JSONContent)
    }
  },
})

const pageLowlightRefreshKey = new PluginKey('page-lowlight-refresh')

const pageCodeBlock = CodeBlockLowlight.extend({
  addProseMirrorPlugins() {
    const parent = this.parent?.() ?? []
    const editor = this.editor
    return [
      ...parent,
      new Plugin({
        key: pageLowlightRefreshKey,
        view(view) {
          const off = onEditorLowlightReady(() => {
            if (editor.isDestroyed) return
            // 重新触发 CodeBlockLowlight 装饰计算：使用一次不入撤销栈的元数据事务
            const tr = view.state.tr
            let hasCode = false
            view.state.doc.descendants((node, pos) => {
              if (node.type.name === 'codeBlock') {
                hasCode = true
                tr.setNodeMarkup(pos, undefined, { ...node.attrs })
              }
            })
            if (hasCode) {
              tr.setMeta('addToHistory', false)
              view.dispatch(tr)
            }
          })
          return {
            destroy() {
              off()
            },
          }
        },
      }),
    ]
  },
  addNodeView() {
    const languageClassPrefix = this.options.languageClassPrefix ?? 'language-'
    const baseHTMLAttributes = this.options.HTMLAttributes
    return (props) =>
      createCodeBlockNodeView(props, {
        languageClassPrefix,
        baseHTMLAttributes,
      })
  },
  renderHTML({ node, HTMLAttributes }) {
    const language = String(node.attrs.language ?? '').trim()
    return [
      'pre',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, language ? { 'data-language': language } : {}),
      [
        'code',
        {
          class: language ? `${this.options.languageClassPrefix}${language} hljs` : 'hljs',
          ...(language ? { 'data-language': language } : {}),
        },
        0,
      ],
    ]
  },
  parseMarkdown: (token, helpers) => {
    const raw = String(token.raw ?? '')
    const fence = /^:{3,}code\b/.test(raw)
    const ticks = raw.startsWith('```') || raw.startsWith('~~~') || token.codeBlockStyle === 'indented'
    if (!fence && !ticks) return []
    const language = String(token.language ?? token.lang ?? '').trim()
    const id = String(token.id ?? '').trim()
    const text = String(token.text ?? '')
    return helpers.createNode(
      'codeBlock',
      { language: language || null, ...(isPageBlockId(id) ? { blockId: id } : {}) },
      text ? [helpers.createTextNode(text)] : [],
    )
  },
  renderMarkdown: (node, h) => {
    const language = String(node.attrs?.language ?? '').trim()
    const id = isPageBlockId(node.attrs?.blockId) ? String(node.attrs?.blockId).trim() : ''
    const body = node.content ? String(h.renderChildren(node.content) ?? '') : ''
    return formatCodeFence(language, id, body)
  },
  markdownTokenizer: {
    name: 'pageCode',
    level: 'block',
    start(src) {
      return /^:{3,}code\b/.test(src) ? 0 : -1
    },
    tokenize(src) {
      const taken = takeCodeFence(src)
      if (!taken) return undefined
      return {
        type: 'code',
        raw: taken.raw,
        language: taken.language,
        lang: taken.language,
        id: taken.id,
        text: taken.body,
      }
    },
  },
}).configure({
  lowlight: pageLowlight,
  defaultLanguage: null,
})

const TASK_ITEM_LINE_RE = /^(\s*)([-+*])\s+\[([ xX])\](?:\s+(.*)|\s*)$/
const TASK_ITEM_INPUT_RE = /^\s*(\[([ xX])\])\s$/

const pageTaskList = Node.create({
  name: 'taskList',
  group: 'block list',
  content: 'taskItem+',
  parseHTML() {
    return [{ tag: 'ul[data-type="taskList"]', priority: 51 }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['ul', mergeAttributes(HTMLAttributes, { 'data-type': 'taskList' }), 0]
  },
  parseMarkdown: (token, h) => {
    const items = Array.isArray((token as { items?: unknown }).items) ? (token as { items: unknown[] }).items : []
    return h.createNode('taskList', {}, h.parseChildren(items as never))
  },
  renderMarkdown: (node, h) => {
    if (!node.content) return ''
    return h.renderChildren(node.content, '\n')
  },
  markdownTokenizer: {
    name: 'taskList',
    level: 'block',
    start(src) {
      const idx = src.match(/^\s*[-+*]\s+\[([ xX])\](?:\s|$)/m)?.index
      return idx !== undefined ? idx : -1
    },
    tokenize(src, _tokens, lexer) {
      const parseTaskListContent = (content: string): unknown[] => {
        const nestedResult = parseIndentedBlocks(
          content,
          {
            itemPattern: TASK_ITEM_LINE_RE,
            extractItemData: (match) => ({
              indentLevel: match[1]?.length ?? 0,
              mainContent: match[4] ?? '',
              checked: (match[3] ?? '').toLowerCase() === 'x',
            }),
            createToken: (data, nestedTokens) => ({
              type: 'taskItem',
              raw: '',
              mainContent: data.mainContent,
              indentLevel: data.indentLevel,
              checked: data.checked,
              text: data.mainContent,
              tokens: lexer.inlineTokens(data.mainContent),
              nestedTokens,
            }),
            customNestedParser: parseTaskListContent as never,
          },
          lexer,
        )
        if (nestedResult) {
          const taskListToken = {
            type: 'taskList',
            raw: nestedResult.raw,
            items: nestedResult.items,
          }
          const remainder = content.slice(nestedResult.raw.length)
          if (remainder.trim()) return [taskListToken, ...lexer.blockTokens(remainder)]
          return [taskListToken]
        }
        return lexer.blockTokens(content)
      }
      const result = parseIndentedBlocks(
        src,
        {
          itemPattern: TASK_ITEM_LINE_RE,
          extractItemData: (match) => ({
            indentLevel: match[1]?.length ?? 0,
            mainContent: match[4] ?? '',
            checked: (match[3] ?? '').toLowerCase() === 'x',
          }),
          createToken: (data, nestedTokens) => ({
            type: 'taskItem',
            raw: '',
            mainContent: data.mainContent,
            indentLevel: data.indentLevel,
            checked: data.checked,
            text: data.mainContent,
            tokens: lexer.inlineTokens(data.mainContent),
            nestedTokens,
          }),
          customNestedParser: parseTaskListContent as never,
        },
        lexer,
      )
      if (!result) return undefined
      return {
        type: 'taskList',
        raw: result.raw,
        items: result.items,
      }
    },
  },
  markdownOptions: {
    indentsContent: true,
  },
  addKeyboardShortcuts() {
    return {
      'Mod-Shift-9': () => this.editor.commands.toggleList('taskList', 'taskItem'),
    }
  },
})

const pageTaskItem = Node.create({
  name: 'taskItem',
  content: 'paragraph block*',
  defining: true,
  addAttributes() {
    return {
      checked: {
        default: false,
        keepOnSplit: false,
        parseHTML: (element) => {
          const dataChecked = element.getAttribute('data-checked')
          return dataChecked === '' || dataChecked === 'true'
        },
        renderHTML: (attributes) => ({
          'data-checked': Boolean(attributes.checked),
        }),
      },
    }
  },
  parseHTML() {
    return [
      {
        tag: 'li[data-type="taskItem"]',
        priority: 51,
        contentElement: (element) => element.querySelector('div') ?? element,
      },
    ]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'li',
      mergeAttributes(HTMLAttributes, { 'data-type': 'taskItem' }),
      [
        'label',
        ['input', { type: 'checkbox', checked: node.attrs.checked ? 'checked' : null }],
        ['span'],
      ],
      ['div', 0],
    ]
  },
  parseMarkdown: (token, h) => {
    const content = []
    const tok = token as { tokens?: unknown[]; text?: string; nestedTokens?: unknown[]; checked?: boolean }
    if (Array.isArray(tok.tokens) && tok.tokens.length > 0) {
      content.push(h.createNode('paragraph', {}, h.parseInline(tok.tokens as never)))
    } else if (tok.text) {
      content.push(h.createNode('paragraph', {}, [h.createTextNode(tok.text)]))
    } else {
      content.push(h.createNode('paragraph', {}, []))
    }
    if (Array.isArray(tok.nestedTokens) && tok.nestedTokens.length > 0) {
      content.push(...h.parseChildren(tok.nestedTokens as never))
    }
    return h.createNode('taskItem', { checked: Boolean(tok.checked) }, content)
  },
  renderMarkdown: (node, h) => {
    const prefix = `- [${node.attrs?.checked ? 'x' : ' '}] `
    return renderNestedMarkdownContent(node, h, prefix)
  },
  addKeyboardShortcuts() {
    return {
      Enter: () => this.editor.commands.splitListItem('taskItem'),
      Tab: () => this.editor.commands.sinkListItem('taskItem'),
      'Shift-Tab': () => this.editor.commands.liftListItem('taskItem'),
    }
  },
  addInputRules() {
    return [
      wrappingInputRule({
        find: TASK_ITEM_INPUT_RE,
        type: this.type,
        getAttributes: (match) => ({
          checked: (match[match.length - 1] ?? '').toLowerCase() === 'x',
        }),
      }),
    ]
  },
  addNodeView() {
    return ({ node, HTMLAttributes, getPos, editor }) => {
      const listItem = document.createElement('li')
      const checkboxWrapper = document.createElement('label')
      const checkboxStyler = document.createElement('span')
      const checkbox = document.createElement('input')
      const content = document.createElement('div')

      checkboxWrapper.contentEditable = 'false'
      checkbox.type = 'checkbox'
      checkbox.addEventListener('mousedown', (event) => event.preventDefault())
      checkbox.addEventListener('change', (event) => {
        if (!editor.isEditable) {
          checkbox.checked = !checkbox.checked
          return
        }
        const checked = (event.target as HTMLInputElement).checked
        if (typeof getPos === 'function') {
          editor
            .chain()
            .focus(undefined, { scrollIntoView: false })
            .command(({ tr }) => {
              const position = getPos()
              if (typeof position !== 'number') return false
              const currentNode = tr.doc.nodeAt(position)
              if (!currentNode) return false
              tr.setNodeMarkup(position, undefined, {
                ...currentNode.attrs,
                checked,
              })
              return true
            })
            .run()
        }
      })

      listItem.dataset.type = 'taskItem'
      listItem.dataset.checked = String(Boolean(node.attrs.checked))
      checkbox.checked = Boolean(node.attrs.checked)
      checkboxWrapper.append(checkbox, checkboxStyler)
      listItem.append(checkboxWrapper, content)
      for (const [key, value] of Object.entries(HTMLAttributes)) {
        if (value !== null && value !== undefined) {
          listItem.setAttribute(key, String(value))
        }
      }

      return {
        dom: listItem,
        contentDOM: content,
        update: (updatedNode) => {
          if (updatedNode.type !== this.type) return false
          listItem.dataset.checked = String(Boolean(updatedNode.attrs.checked))
          checkbox.checked = Boolean(updatedNode.attrs.checked)
          return true
        },
      }
    }
  },
})

export type RecordEditorCollaborationOptions = {
  document: Y.Doc
  field?: string
  awareness?: Awareness
  user?: YjsAwarenessUser
}

export type RecordEditorExtensionsOptions = {
  collaboration?: RecordEditorCollaborationOptions
}

export function recordEditorExtensions(opts?: RecordEditorExtensionsOptions) {
  const collaboration = opts?.collaboration
  return [
    StarterKit.configure({
      ...(collaboration ? { undoRedo: false, trailingNode: false } : {}),
      heading: { levels: [1, 2, 3] },
      codeBlock: false,
      paragraph: false,
      gapcursor: false,
      dropcursor: {
        color: 'var(--biu-color-emphasis)',
        width: 2,
      },
    }),
    pageParagraph,
    pageTaskList,
    pageTaskItem,
    pageCodeBlock,
    pageMarkdown,
    pageTextStyle,
    Color,
    pageHighlight,
    pageImage,
    pageFileDrop,
    TableKit.configure({
      table: false,
      tableCell: false,
      tableHeader: false,
      tableRow: {},
    }),
    pageTableCell,
    pageTableHeader,
    pageTable.configure({ resizable: true, allowTableNodeSelection: true }),
    pageMathematics,
    Placeholder.configure({
      placeholder: ({ node }) => {
        if (node.type.name === 'heading') return tEditor('kind.headingLevel', { level: node.attrs.level })
        return tEditor('kit.placeholder')
      },
      showOnlyWhenEditable: true,
      showOnlyCurrent: true,
      includeChildren: false,
    }),
    headingSkin,
    ...slideExtensions,
    ...columnsExtensions,
    pageBlock,
    pageTrailingLine,
    pageBlockIds,
    pageFilter,
    pageOutline,
    pageFind,
    editorComments,
    pageAgentEdit,
    inlineEditDiff,
    slashCommand,
    pageMention,
    ...(collaboration
      ? [
          Collaboration.configure({
            document: collaboration.document,
            field: collaboration.field ?? 'default',
          }),
          createYjsAgentHighlightExtension(),
          ...(collaboration.awareness
            ? [createYjsAwarenessCursorExtension(collaboration.awareness, collaboration.user)]
            : []),
        ]
      : []),
  ]
}
