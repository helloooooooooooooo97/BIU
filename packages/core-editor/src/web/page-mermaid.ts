import type { NodeViewRendererProps } from '@tiptap/core'
import type { NodeView } from '@tiptap/pm/view'
import {
  formatMermaidError,
  getMermaidTheme,
  isMermaidLanguage,
  renderMermaidSvg,
  subscribeMermaidTheme,
} from '@biu/biu-ui/mermaid'
import { tEditor } from './locales/index.ts'

export type MermaidViewMode = 'preview' | 'split' | 'source'

type CodeBlockNodeViewOptions = {
  languageClassPrefix: string
  baseHTMLAttributes?: Record<string, unknown>
}

const MERMAID_DEBOUNCE_MS = 220

function applyAttributes(el: HTMLElement, attrs: Record<string, unknown> | undefined) {
  if (!attrs) return
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue
    if (key === 'class') {
      const classes = String(value).trim().split(/\s+/).filter(Boolean)
      if (classes.length) el.classList.add(...classes)
      continue
    }
    el.setAttribute(key, value === true ? '' : String(value))
  }
}

function syncBlockIdAttr(el: HTMLElement, blockId: unknown) {
  const id = typeof blockId === 'string' ? blockId.trim() : ''
  if (id) el.setAttribute('data-block-id', id)
  else el.removeAttribute('data-block-id')
}

function createPlainCodeBlockNodeView(
  props: NodeViewRendererProps,
  options: CodeBlockNodeViewOptions,
): NodeView {
  let currentNode = props.node
  const pre = document.createElement('pre')
  const code = document.createElement('code')

  applyAttributes(pre, options.baseHTMLAttributes)
  applyAttributes(pre, props.HTMLAttributes)

  const syncLanguage = (langRaw: unknown) => {
    const language = String(langRaw ?? '').trim()
    if (language) {
      pre.setAttribute('data-language', language)
      code.setAttribute('data-language', language)
      code.className = `${options.languageClassPrefix}${language} hljs`
    } else {
      pre.removeAttribute('data-language')
      code.removeAttribute('data-language')
      code.className = 'hljs'
    }
  }

  syncLanguage(currentNode.attrs.language)
  syncBlockIdAttr(pre, currentNode.attrs.blockId)
  pre.appendChild(code)

  return {
    dom: pre,
    contentDOM: code,
    update(updatedNode) {
      if (updatedNode.type !== currentNode.type) return false
      if (isMermaidLanguage(updatedNode.attrs.language)) return false
      currentNode = updatedNode
      syncLanguage(updatedNode.attrs.language)
      syncBlockIdAttr(pre, updatedNode.attrs.blockId)
      return true
    },
  }
}

function createMermaidCodeBlockNodeView(
  props: NodeViewRendererProps,
  options: CodeBlockNodeViewOptions,
): NodeView {
  let currentNode = props.node
  let lastSource = currentNode.textContent
  let destroyed = false
  let renderToken = 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let mode: MermaidViewMode = 'preview'

  const editable = props.editor.isEditable

  const root = document.createElement('div')
  root.className = 'page-mermaid-block'
  applyAttributes(root, options.baseHTMLAttributes)
  applyAttributes(root, props.HTMLAttributes)
  root.setAttribute('data-language', String(currentNode.attrs.language ?? 'mermaid').trim() || 'mermaid')
  root.setAttribute('data-mermaid-mode', mode)
  root.setAttribute('data-testid', 'page-mermaid-block')
  syncBlockIdAttr(root, currentNode.attrs.blockId)

  // Header toolbar (non-editable)
  const bar = document.createElement('div')
  bar.className = 'page-mermaid-bar'
  bar.contentEditable = 'false'

  const badge = document.createElement('span')
  badge.className = 'page-mermaid-badge'
  badge.textContent = 'Mermaid'

  const tabs = document.createElement('div')
  tabs.className = 'page-mermaid-tabs'
  tabs.setAttribute('role', 'tablist')

  const tabButtons = new Map<MermaidViewMode, HTMLButtonElement>()
  const modes: Array<{ id: MermaidViewMode; label: string }> = editable
    ? [
        { id: 'preview', label: tEditor('mermaid.preview') },
        { id: 'split', label: tEditor('mermaid.split') },
        { id: 'source', label: tEditor('mermaid.source') },
      ]
    : [
        { id: 'preview', label: tEditor('mermaid.preview') },
        { id: 'source', label: tEditor('mermaid.source') },
      ]

  const setMode = (nextMode: MermaidViewMode, focusSource = false) => {
    if (mode === nextMode && !focusSource) return
    mode = nextMode
    root.setAttribute('data-mermaid-mode', mode)
    for (const [id, btn] of tabButtons) {
      const active = id === mode
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-selected', String(active))
    }
    if (focusSource && mode !== 'preview' && typeof props.getPos === 'function') {
      const pos = props.getPos()
      if (typeof pos === 'number') {
        props.editor.commands.focus(pos + 1, { scrollIntoView: false })
      }
    }
  }

  for (const item of modes) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `page-mermaid-tab${item.id === mode ? ' is-active' : ''}`
    btn.textContent = item.label
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(item.id === mode))
    btn.setAttribute('data-mermaid-tab', item.id)
    btn.setAttribute('data-testid', `mermaid-tab-${item.id}`)
    btn.addEventListener('mousedown', (event) => {
      event.preventDefault()
    })
    btn.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      setMode(item.id, item.id === 'source')
    })
    tabs.appendChild(btn)
    tabButtons.set(item.id, btn)
  }

  bar.append(badge, tabs)

  // Body: preview pane + source pane (contentDOM)
  const body = document.createElement('div')
  body.className = 'page-mermaid-body'

  const preview = document.createElement('div')
  preview.className = 'page-mermaid-preview'
  preview.contentEditable = 'false'
  preview.setAttribute('data-testid', 'mermaid-preview')

  const svgHost = document.createElement('div')
  svgHost.className = 'page-mermaid-svg'
  svgHost.setAttribute('data-testid', 'mermaid-svg')

  const statusHost = document.createElement('div')
  statusHost.className = 'page-mermaid-status'

  preview.append(svgHost, statusHost)

  if (editable) {
    preview.addEventListener('dblclick', (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (mode === 'preview') setMode('split', true)
    })
  }

  const sourceWrap = document.createElement('div')
  sourceWrap.className = 'page-mermaid-source'
  sourceWrap.setAttribute('data-testid', 'mermaid-source')

  const pre = document.createElement('pre')
  const lang = String(currentNode.attrs.language ?? 'mermaid').trim() || 'mermaid'
  pre.setAttribute('data-language', lang)
  const code = document.createElement('code')
  code.className = `${options.languageClassPrefix}${lang} hljs`
  code.setAttribute('data-language', lang)
  pre.appendChild(code)
  sourceWrap.appendChild(pre)

  body.append(preview, sourceWrap)
  root.append(bar, body)

  const clearStatus = () => {
    statusHost.textContent = ''
    statusHost.hidden = true
  }

  const showHint = (message: string, kind: 'loading' | 'empty') => {
    statusHost.hidden = false
    statusHost.textContent = ''
    const span = document.createElement('span')
    span.className = `page-mermaid-${kind}`
    span.textContent = message
    statusHost.appendChild(span)
  }

  const showError = (message: string) => {
    statusHost.hidden = false
    statusHost.textContent = ''
    const box = document.createElement('div')
    box.className = 'page-mermaid-error'
    box.setAttribute('data-testid', 'mermaid-error')

    const header = document.createElement('div')
    header.className = 'page-mermaid-error-head'

    const title = document.createElement('span')
    title.className = 'page-mermaid-error-title'
    title.textContent = tEditor('mermaid.errorTitle')
    header.appendChild(title)

    if (editable && mode === 'preview') {
      const editBtn = document.createElement('button')
      editBtn.type = 'button'
      editBtn.className = 'page-mermaid-error-btn'
      editBtn.textContent = tEditor('mermaid.editSource')
      editBtn.addEventListener('mousedown', (event) => event.preventDefault())
      editBtn.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        setMode('split', true)
      })
      header.appendChild(editBtn)
    }

    const detail = document.createElement('pre')
    detail.className = 'page-mermaid-error-msg'
    detail.textContent = message

    box.append(header, detail)
    statusHost.appendChild(box)
  }

  const runRender = () => {
    if (destroyed) return
    const source = currentNode.textContent
    const token = ++renderToken

    if (!source.trim()) {
      svgHost.textContent = ''
      root.classList.remove('is-loading', 'is-error')
      root.classList.add('is-empty')
      showHint(tEditor('mermaid.empty'), 'empty')
      return
    }

    root.classList.remove('is-empty')
    if (!svgHost.firstChild) {
      root.classList.add('is-loading')
      showHint(tEditor('mermaid.rendering'), 'loading')
    }

    const theme = getMermaidTheme()
    void renderMermaidSvg(source, { theme }).then(
      (result) => {
        if (destroyed || token !== renderToken) return
        root.classList.remove('is-loading', 'is-error', 'is-empty')
        clearStatus()
        svgHost.innerHTML = result.svg
        if (result.bindFunctions) {
          try {
            result.bindFunctions(svgHost)
          } catch {
            /* ignore optional bind errors */
          }
        }
      },
      (err) => {
        if (destroyed || token !== renderToken) return
        root.classList.remove('is-loading', 'is-empty')
        root.classList.add('is-error')
        svgHost.textContent = ''
        showError(formatMermaidError(err))
      },
    )
  }

  const scheduleRender = (immediate: boolean) => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (immediate) {
      runRender()
      return
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      runRender()
    }, MERMAID_DEBOUNCE_MS)
  }

  const unsubscribeTheme = subscribeMermaidTheme(() => {
    scheduleRender(true)
  })

  // Initial render
  scheduleRender(true)

  return {
    dom: root,
    contentDOM: code,
    update(updatedNode) {
      if (updatedNode.type !== currentNode.type) return false
      if (!isMermaidLanguage(updatedNode.attrs.language)) return false
      currentNode = updatedNode
      syncBlockIdAttr(root, updatedNode.attrs.blockId)
      const nextSource = updatedNode.textContent
      if (nextSource !== lastSource) {
        lastSource = nextSource
        scheduleRender(false)
      }
      return true
    },
    stopEvent(event) {
      const target = event.target
      if (target instanceof Node && sourceWrap.contains(target)) {
        return false
      }
      return true
    },
    ignoreMutation(mutation) {
      if (mutation.type === 'selection') return false
      if (sourceWrap.contains(mutation.target)) return false
      return true
    },
    destroy() {
      destroyed = true
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      unsubscribeTheme()
    },
  }
}

export function createCodeBlockNodeView(
  props: NodeViewRendererProps,
  options: CodeBlockNodeViewOptions,
): NodeView {
  if (isMermaidLanguage(props.node.attrs.language)) {
    return createMermaidCodeBlockNodeView(props, options)
  }
  return createPlainCodeBlockNodeView(props, options)
}
