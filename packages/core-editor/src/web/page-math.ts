import { Extension, InputRule, Node, mergeAttributes, type Editor } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { openMathPop } from './math-pop.ts'

type KatexModule = typeof import('katex')
type KatexOptions = {
  throwOnError?: boolean
  displayMode?: boolean
  [key: string]: unknown
}

let cachedKatex: KatexModule['default'] | null = null
let katexLoadPromise: Promise<KatexModule['default'] | null> | null = null

/** 仅当文档真正出现数学公式节点时才按需加载 katex（~265 kB）及其样式与字体，普通文档零开销。 */
export function ensureEditorKatex(): Promise<KatexModule['default'] | null> {
  if (cachedKatex) return Promise.resolve(cachedKatex)
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ])
      .then(([mod]) => {
        cachedKatex = mod.default
        return cachedKatex
      })
      .catch(() => {
        katexLoadPromise = null
        return null
      })
  }
  return katexLoadPromise
}

export function isEditorKatexReady(): boolean {
  return cachedKatex !== null
}

function latexFromMarkdown(raw: unknown) {
  return String(raw ?? '').trim()
}

function mathAnchor(editor: Editor, pos: number) {
  const dom = editor.view.nodeDOM(pos)
  if (dom instanceof Element) return dom
  try {
    const mapped = editor.view.domAtPos(Math.max(0, pos))
    const node = mapped.node
    const el = node instanceof Element ? node : node.parentElement
    return el?.closest('[data-type="inline-math"], [data-type="block-math"]') ?? el
  } catch {
    return null
  }
}

function editLatex(
  editor: Editor | undefined,
  kind: 'block' | 'inline',
  node: { attrs: Record<string, unknown> },
  pos: number,
) {
  if (!editor || editor.isDestroyed) return
  const anchor = mathAnchor(editor, pos)
  if (!(anchor instanceof Element)) return
  const name = kind === 'block' ? 'blockMath' : 'inlineMath'
  openMathPop({
    anchor,
    latex: String(node.attrs.latex ?? ''),
    onCommit: (next) => {
      if (editor.isDestroyed) return
      const current = editor.state.doc.nodeAt(pos)
      if (!current || current.type.name !== name) return
      if (next === String(current.attrs.latex ?? '')) return
      const chain = editor.chain().setNodeSelection(pos)
      if (kind === 'block') chain.updateBlockMath({ latex: next }).focus().run()
      else chain.updateInlineMath({ latex: next }).focus().run()
    },
  })
}

function paintLatexLazy(
  latex: string,
  target: HTMLElement,
  wrapper: HTMLElement,
  errorClass: string,
  katexOptions: KatexOptions | undefined,
  isDestroyed: () => boolean,
) {
  const apply = (katex: KatexModule['default']) => {
    if (isDestroyed()) return
    try {
      katex.render(latex, target, katexOptions)
      wrapper.classList.remove(errorClass)
    } catch {
      target.textContent = latex
      wrapper.classList.add(errorClass)
    }
  }
  if (cachedKatex) {
    apply(cachedKatex)
    return
  }
  target.textContent = latex
  void ensureEditorKatex().then((katex) => {
    if (katex) apply(katex)
  })
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    blockMath: {
      insertBlockMath: (options: { latex: string; pos?: number }) => ReturnType
      deleteBlockMath: (options?: { pos?: number }) => ReturnType
      updateBlockMath: (options?: { latex?: string; pos?: number }) => ReturnType
    }
    inlineMath: {
      insertInlineMath: (options: { latex: string; pos?: number }) => ReturnType
      deleteInlineMath: (options?: { pos?: number }) => ReturnType
      updateInlineMath: (options?: { latex?: string; pos?: number }) => ReturnType
    }
  }
}

export const pageBlockMath = Node.create<{
  onClick?: (node: { attrs: Record<string, unknown> }, pos: number) => void
  katexOptions?: KatexOptions
}>({
  name: 'blockMath',
  group: 'block',
  atom: true,
  addOptions() {
    return {
      onClick: undefined,
      katexOptions: { throwOnError: false, displayMode: true },
    }
  },
  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-latex'),
        renderHTML: (attributes) => ({ 'data-latex': attributes.latex }),
      },
    }
  },
  addCommands() {
    return {
      insertBlockMath:
        (options) =>
        ({ commands, editor }) => {
          const { latex, pos } = options
          if (!latex) return false
          return commands.insertContentAt(pos ?? editor.state.selection.from, {
            type: this.name,
            attrs: { latex },
          })
        },
      deleteBlockMath:
        (options) =>
        ({ editor, tr }) => {
          const pos = options?.pos ?? editor.state.selection.$from.pos
          const node = editor.state.doc.nodeAt(pos)
          if (!node || node.type.name !== this.name) return false
          tr.delete(pos, pos + node.nodeSize)
          return true
        },
      updateBlockMath:
        (options) =>
        ({ editor, tr }) => {
          const latex = options?.latex
          const pos = options?.pos ?? editor.state.selection.$from.pos
          const node = editor.state.doc.nodeAt(pos)
          if (!node || node.type.name !== this.name) return false
          tr.setNodeMarkup(pos, this.type, {
            ...node.attrs,
            latex: latex ?? node.attrs.latex,
          })
          return true
        },
    }
  },
  parseHTML() {
    return [{ tag: 'div[data-type="block-math"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'block-math' })]
  },
  parseMarkdown: (token, helpers) =>
    helpers.createNode('blockMath', { latex: latexFromMarkdown(token.latex) }),
  renderMarkdown: (node) => ['$$', String(node.attrs?.latex ?? ''), '$$'].join('\n'),
  markdownTokenizer: {
    name: 'blockMath',
    level: 'block',
    start: (src) => src.indexOf('$$'),
    tokenize: (src) => {
      const match = src.match(/^\$\$([^$]+)\$\$/)
      if (!match) return
      const [fullMatch, latex] = match
      return {
        type: 'blockMath',
        raw: fullMatch,
        latex: latex.trim(),
      }
    },
  },
  addInputRules() {
    return [
      new InputRule({
        find: /^\$\$\$([^$]+)\$\$\$$/,
        handler: ({ state, range, match }) => {
          const [, latex] = match
          const { tr } = state
          const $from = state.doc.resolve(range.from)
          const node = this.type.create({ latex })
          const replacementRange =
            $from.depth > 0 &&
            $from.parent.isTextblock &&
            range.from === $from.start() &&
            range.to === $from.end() &&
            $from.node(-1).canReplaceWith($from.index(-1), $from.indexAfter(-1), this.type)
              ? { from: $from.before(), to: $from.after() }
              : range
          tr.replaceWith(replacementRange.from, replacementRange.to, node)
        },
      }),
    ]
  },
  addNodeView() {
    const { katexOptions, onClick } = this.options
    return ({ node, getPos }) => {
      let destroyed = false
      const wrapper = document.createElement('div')
      const innerWrapper = document.createElement('div')
      wrapper.className = 'tiptap-mathematics-render'
      if (this.editor.isEditable) wrapper.classList.add('tiptap-mathematics-render--editable')
      innerWrapper.className = 'block-math-inner'
      wrapper.dataset.type = 'block-math'
      wrapper.setAttribute('data-latex', String(node.attrs.latex ?? ''))
      wrapper.appendChild(innerWrapper)
      const handleClick = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : undefined
        if (pos == null) return
        onClick?.(node, pos)
      }
      if (onClick) wrapper.addEventListener('click', handleClick)
      paintLatexLazy(
        String(node.attrs.latex ?? ''),
        innerWrapper,
        wrapper,
        'block-math-error',
        katexOptions,
        () => destroyed,
      )
      return {
        dom: wrapper,
        destroy() {
          destroyed = true
          wrapper.removeEventListener('click', handleClick)
        },
      }
    }
  },
})

export const pageInlineMath = Node.create<{
  onClick?: (node: { attrs: Record<string, unknown> }, pos: number) => void
  katexOptions?: KatexOptions
}>({
  name: 'inlineMath',
  group: 'inline',
  inline: true,
  atom: true,
  addOptions() {
    return {
      onClick: undefined,
      katexOptions: { throwOnError: false, displayMode: false },
    }
  },
  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-latex'),
        renderHTML: (attributes) => ({ 'data-latex': attributes.latex }),
      },
    }
  },
  addCommands() {
    return {
      insertInlineMath:
        (options) =>
        ({ commands }) => {
          const latex = options.latex
          if (!latex) return false
          const content = { type: this.name, attrs: { latex } }
          return options.pos != null ? commands.insertContentAt(options.pos, content) : commands.insertContent(content)
        },
      deleteInlineMath:
        (options) =>
        ({ editor, tr }) => {
          const pos = options?.pos ?? editor.state.selection.$from.pos
          const node = editor.state.doc.nodeAt(pos)
          if (!node || node.type.name !== this.name) return false
          tr.delete(pos, pos + node.nodeSize)
          return true
        },
      updateInlineMath:
        (options) =>
        ({ editor, tr }) => {
          const latex = options?.latex
          const pos = options?.pos ?? editor.state.selection.$from.pos
          const node = editor.state.doc.nodeAt(pos)
          if (!node || node.type.name !== this.name) return false
          tr.setNodeMarkup(pos, this.type, {
            ...node.attrs,
            latex: latex ?? node.attrs.latex,
          })
          return true
        },
    }
  },
  parseHTML() {
    return [{ tag: 'span[data-type="inline-math"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'inline-math' })]
  },
  parseMarkdown: (token, helpers) =>
    helpers.createNode('inlineMath', { latex: latexFromMarkdown(token.latex) }),
  renderMarkdown: (node) => `$${String(node.attrs?.latex ?? '')}$`,
  markdownTokenizer: {
    name: 'inlineMath',
    level: 'inline',
    start: (src) => src.indexOf('$'),
    tokenize: (src) => {
      const match = src.match(/^\$([^$]+)\$(?!\$)/)
      if (!match) return
      const [fullMatch, latex] = match
      return {
        type: 'inlineMath',
        raw: fullMatch,
        latex: latex.trim(),
      }
    },
  },
  addInputRules() {
    return [
      new InputRule({
        find: /(?<!\$)\$([^$\n]+)\$(?!\$)$/,
        handler: ({ state, range, match }) => {
          const latex = match[1].trim()
          if (!latex) return
          state.tr.replaceWith(range.from, range.to, this.type.create({ latex }))
        },
      }),
    ]
  },
  addNodeView() {
    const { katexOptions, onClick } = this.options
    return ({ node, getPos }) => {
      let destroyed = false
      const wrapper = document.createElement('span')
      wrapper.className = 'tiptap-mathematics-render'
      if (this.editor.isEditable) wrapper.classList.add('tiptap-mathematics-render--editable')
      wrapper.dataset.type = 'inline-math'
      wrapper.setAttribute('data-latex', String(node.attrs.latex ?? ''))
      const handleClick = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : undefined
        if (pos == null) return
        onClick?.(node, pos)
      }
      if (onClick) wrapper.addEventListener('click', handleClick)
      paintLatexLazy(
        String(node.attrs.latex ?? ''),
        wrapper,
        wrapper,
        'inline-math-error',
        katexOptions,
        () => destroyed,
      )
      return {
        dom: wrapper,
        destroy() {
          destroyed = true
          wrapper.removeEventListener('click', handleClick)
        },
      }
    }
  },
})

const pageMathPopKey = new PluginKey('page-math-pop')

export const pageMathematics = Extension.create({
  name: 'mathematics',
  addExtensions() {
    return [pageBlockMath, pageInlineMath]
  },
  addProseMirrorPlugins() {
    const editor = this.editor
    return [
      new Plugin({
        key: pageMathPopKey,
        props: {
          handleDOMEvents: {
            click(view, event) {
              const target = event.target
              if (!(target instanceof Element)) return false
              const wrap = target.closest('[data-type="inline-math"], [data-type="block-math"]')
              if (!(wrap instanceof Element) || !view.dom.contains(wrap)) return false
              let pos = -1
              try {
                pos = view.posAtDOM(wrap, 0)
              } catch {
                return false
              }
              let node = view.state.doc.nodeAt(pos)
              if (!node || (node.type.name !== 'inlineMath' && node.type.name !== 'blockMath')) {
                const $pos = view.state.doc.resolve(pos)
                node = $pos.nodeAfter ?? $pos.nodeBefore ?? node
                if ($pos.nodeAfter) pos = $pos.pos
                else if ($pos.nodeBefore) pos = $pos.pos - $pos.nodeBefore.nodeSize
              }
              if (!node || (node.type.name !== 'inlineMath' && node.type.name !== 'blockMath')) return false
              event.preventDefault()
              editLatex(editor, node.type.name === 'blockMath' ? 'block' : 'inline', node, pos)
              return true
            },
          },
        },
      }),
    ]
  },
})
