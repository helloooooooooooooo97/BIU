import {
  formatMermaidError,
  getMermaidTheme,
  renderMermaidSvg,
  subscribeMermaidTheme,
} from '@biu/biu-ui/mermaid'
import { tChat } from './locales/index.ts'

const MERMAID_CLASS_RE = /^language-mermaid$/i

function isMermaidCodeElement(el: Element): boolean {
  for (const cls of el.classList) {
    if (MERMAID_CLASS_RE.test(cls)) return true
  }
  return false
}

export function enhanceChatMermaid(root: HTMLElement): () => void {
  const cleanups: Array<() => void> = []
  const targets: Array<{ pre: HTMLElement; source: string }> = []

  for (const code of root.querySelectorAll('pre > code')) {
    if (!isMermaidCodeElement(code)) continue
    const pre = code.parentElement
    if (!pre || pre.closest('.chat-mermaid')) continue
    targets.push({ pre, source: code.textContent ?? '' })
  }

  if (targets.length === 0) return () => {}

  for (const { pre, source } of targets) {
    let disposed = false
    let renderToken = 0
    let mode: 'preview' | 'source' = 'preview'

    const wrap = document.createElement('div')
    wrap.className = 'chat-mermaid chat-code'
    wrap.setAttribute('data-mermaid-mode', mode)
    wrap.setAttribute('data-testid', 'chat-mermaid-block')

    const bar = document.createElement('div')
    bar.className = 'chat-mermaid-bar'

    const badge = document.createElement('span')
    badge.className = 'chat-mermaid-badge'
    badge.textContent = 'Mermaid'

    const tabs = document.createElement('div')
    tabs.className = 'chat-mermaid-tabs'
    tabs.setAttribute('role', 'tablist')

    const previewBtn = document.createElement('button')
    previewBtn.type = 'button'
    previewBtn.className = 'chat-mermaid-tab is-active'
    previewBtn.textContent = tChat('mermaid.preview')
    previewBtn.setAttribute('role', 'tab')
    previewBtn.setAttribute('aria-selected', 'true')
    previewBtn.setAttribute('data-testid', 'chat-mermaid-tab-preview')

    const sourceBtn = document.createElement('button')
    sourceBtn.type = 'button'
    sourceBtn.className = 'chat-mermaid-tab'
    sourceBtn.textContent = tChat('mermaid.source')
    sourceBtn.setAttribute('role', 'tab')
    sourceBtn.setAttribute('aria-selected', 'false')
    sourceBtn.setAttribute('data-testid', 'chat-mermaid-tab-source')

    const setMode = (next: 'preview' | 'source') => {
      if (mode === next) return
      mode = next
      wrap.setAttribute('data-mermaid-mode', mode)
      previewBtn.classList.toggle('is-active', mode === 'preview')
      previewBtn.setAttribute('aria-selected', String(mode === 'preview'))
      sourceBtn.classList.toggle('is-active', mode === 'source')
      sourceBtn.setAttribute('aria-selected', String(mode === 'source'))
    }

    previewBtn.addEventListener('click', () => setMode('preview'))
    sourceBtn.addEventListener('click', () => setMode('source'))

    const actions = document.createElement('div')
    actions.className = 'chat-mermaid-actions'

    tabs.append(previewBtn, sourceBtn)
    actions.append(tabs)
    bar.append(badge, actions)

    const preview = document.createElement('div')
    preview.className = 'chat-mermaid-preview'
    preview.setAttribute('data-testid', 'chat-mermaid-preview')

    const svgHost = document.createElement('div')
    svgHost.className = 'chat-mermaid-svg'
    svgHost.setAttribute('data-testid', 'chat-mermaid-svg')

    const statusHost = document.createElement('div')
    statusHost.className = 'chat-mermaid-status'
    preview.append(svgHost, statusHost)

    const sourceWrap = document.createElement('div')
    sourceWrap.className = 'chat-mermaid-source'
    sourceWrap.setAttribute('data-testid', 'chat-mermaid-source')

    const existingChatCode = pre.closest('.chat-code')
    if (existingChatCode && existingChatCode.parentElement) {
      existingChatCode.replaceWith(wrap)
      sourceWrap.appendChild(pre)
      const copyBtn = existingChatCode.querySelector('button.chat-code-copy')
      if (copyBtn) actions.appendChild(copyBtn)
    } else {
      pre.replaceWith(wrap)
      sourceWrap.appendChild(pre)
    }

    wrap.append(bar, preview, sourceWrap)

    const runRender = () => {
      if (disposed) return
      const token = ++renderToken
      if (!source.trim()) {
        svgHost.textContent = ''
        statusHost.textContent = ''
        statusHost.hidden = true
        return
      }
      if (!svgHost.firstChild) {
        statusHost.hidden = false
        statusHost.textContent = tChat('mermaid.rendering')
        statusHost.className = 'chat-mermaid-status is-loading'
      }
      void renderMermaidSvg(source, { theme: getMermaidTheme() }).then(
        (result) => {
          if (disposed || token !== renderToken) return
          statusHost.textContent = ''
          statusHost.hidden = true
          statusHost.className = 'chat-mermaid-status'
          wrap.classList.remove('is-error')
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
          if (disposed || token !== renderToken) return
          svgHost.textContent = ''
          wrap.classList.add('is-error')
          statusHost.hidden = false
          statusHost.className = 'chat-mermaid-status'
          statusHost.textContent = ''
          const errBox = document.createElement('div')
          errBox.className = 'chat-mermaid-error'
          errBox.setAttribute('data-testid', 'chat-mermaid-error')
          const title = document.createElement('div')
          title.className = 'chat-mermaid-error-title'
          title.textContent = tChat('mermaid.errorTitle')
          const msg = document.createElement('pre')
          msg.className = 'chat-mermaid-error-msg'
          msg.textContent = formatMermaidError(err)
          errBox.append(title, msg)
          statusHost.appendChild(errBox)
        },
      )
    }

    const unsubscribe = subscribeMermaidTheme(() => runRender())
    runRender()
    cleanups.push(() => {
      disposed = true
      unsubscribe()
    })
  }

  return () => {
    for (const fn of cleanups) fn()
  }
}
