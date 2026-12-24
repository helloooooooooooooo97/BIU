/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Editor } from '@tiptap/core'
import {
  isMermaidLanguage,
  MERMAID_FONT_FAMILY,
  renderMermaidSvg,
  resetMermaidCacheForTests,
  sanitizeMermaidSvg,
  setMermaidLoaderForTests,
  type MermaidApi,
} from '@biu/biu-ui/mermaid'
import { recordEditorExtensions } from './kit.ts'

async function flushAsync(ms = 20) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

afterEach(() => {
  setMermaidLoaderForTests(null)
  resetMermaidCacheForTests()
  document.documentElement.classList.remove('dark')
})

describe('pageCodeBlock mermaid support', () => {
  test('isMermaidLanguage matches case-insensitively', () => {
    assert.equal(isMermaidLanguage('mermaid'), true)
    assert.equal(isMermaidLanguage('MERMAID'), true)
    assert.equal(isMermaidLanguage('  Mermaid  '), true)
    assert.equal(isMermaidLanguage('ts'), false)
    assert.equal(isMermaidLanguage(null), false)
  })

  test('renders mermaid codeBlock as SVG preview, switches modes, and debounces re-render on edit', async () => {
    const calls: Array<{ text: string; theme: unknown; darkMode: unknown }> = []
    let currentConfig: Record<string, unknown> = {}
    const fakeMermaid: MermaidApi = {
      initialize(cfg) {
        currentConfig = cfg
      },
      async render(id, text) {
        const themeVars = currentConfig.themeVariables as Record<string, unknown> | undefined
        const mode = themeVars?.darkMode ? 'dark' : 'default'
        calls.push({ text, theme: currentConfig.theme, darkMode: themeVars?.darkMode })
        if (text.includes('SYNTAX_BAD')) {
          throw new Error('Parse error on line 1: SYNTAX_BAD')
        }
        return {
          svg: `<svg id="${id}" data-theme="${mode}" data-base="${String(currentConfig.theme)}"><g>${text}</g></svg>`,
        }
      },
    }
    setMermaidLoaderForTests(async () => fakeMermaid)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const editor = new Editor({
      element: host,
      extensions: recordEditorExtensions(),
      content: ':::code {lang=MERMAID id=ba05e011}\nflowchart LR\n  A --> B\n:::\n',
      contentType: 'markdown',
    })

    await flushAsync(40)

    const block = host.querySelector('[data-testid="page-mermaid-block"]') as HTMLElement | null
    assert.ok(block, 'mermaid block wrapper should mount')
    assert.equal(block.getAttribute('data-mermaid-mode'), 'preview')
    assert.equal(block.getAttribute('data-block-id'), 'ba05e011')

    const svgEl = block.querySelector('[data-testid="mermaid-svg"] svg')
    assert.ok(svgEl, 'rendered SVG should appear in preview')
    assert.equal(svgEl.getAttribute('data-base'), 'base')
    assert.equal(svgEl.getAttribute('data-theme'), 'default')
    assert.equal(currentConfig.fontFamily, MERMAID_FONT_FAMILY)
    assert.equal(currentConfig.fontSize, 13)
    assert.match(svgEl.textContent ?? '', /flowchart LR/)

    // Switch to source mode and split mode
    const sourceTab = block.querySelector('[data-testid="mermaid-tab-source"]') as HTMLButtonElement
    const splitTab = block.querySelector('[data-testid="mermaid-tab-split"]') as HTMLButtonElement
    const previewTab = block.querySelector('[data-testid="mermaid-tab-preview"]') as HTMLButtonElement
    sourceTab.click()
    assert.equal(block.getAttribute('data-mermaid-mode'), 'source')
    splitTab.click()
    assert.equal(block.getAttribute('data-mermaid-mode'), 'split')
    previewTab.click()
    assert.equal(block.getAttribute('data-mermaid-mode'), 'preview')

    // Edit the ProseMirror codeBlock text -> debounced re-render
    const codePos = 1
    const oldNode = editor.state.doc.nodeAt(0)
    assert.equal(oldNode?.type.name, 'codeBlock')
    editor.view.dispatch(
      editor.state.tr.insertText('\n  B --> C', codePos + (oldNode?.textContent.length ?? 0)),
    )
    await flushAsync(280)
    const updatedSvg = block.querySelector('[data-testid="mermaid-svg"] svg')
    assert.match(updatedSvg?.textContent ?? '', /B --> C/)

    // Dark mode toggle triggers re-render with dark theme
    document.documentElement.classList.add('dark')
    await flushAsync(40)
    const darkSvg = block.querySelector('[data-testid="mermaid-svg"] svg')
    assert.equal(darkSvg?.getAttribute('data-theme'), 'dark')

    editor.destroy()
    host.remove()
  })

  test('syntax error gracefully falls back to error banner without losing node content', async () => {
    const fakeMermaid: MermaidApi = {
      initialize() {},
      async render() {
        throw new Error('Error at line 1: unexpected token')
      },
    }
    setMermaidLoaderForTests(async () => fakeMermaid)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const originalBody = 'flowchart LR\n  A --> --> B'
    const editor = new Editor({
      element: host,
      extensions: recordEditorExtensions(),
      content: `:::code {lang=mermaid id=err12345}\n${originalBody}\n:::\n`,
      contentType: 'markdown',
    })

    await flushAsync(40)

    const errBox = host.querySelector('[data-testid="mermaid-error"]')
    assert.ok(errBox, 'error banner should be rendered')
    assert.match(errBox.textContent ?? '', /unexpected token/)

    // Node content and blockId must remain completely intact
    const firstNode = editor.state.doc.child(0)
    assert.equal(firstNode.type.name, 'codeBlock')
    assert.equal(firstNode.attrs.language, 'mermaid')
    assert.equal(firstNode.attrs.blockId, 'err12345')
    assert.equal(firstNode.textContent, originalBody)

    editor.destroy()
    host.remove()
  })

  test('roundtrip serialization preserves :::code {lang=mermaid id=...} and ```mermaid', () => {
    const fakeMermaid: MermaidApi = {
      initialize() {},
      async render(id) {
        return { svg: `<svg id="${id}"></svg>` }
      },
    }
    setMermaidLoaderForTests(async () => fakeMermaid)

    const fenced = ':::code {lang=mermaid id=ba05e011}\nflowchart LR\n  GW["gateway"] --> ENG["engine"]\n:::\n'
    const editor = new Editor({
      extensions: recordEditorExtensions(),
      content: fenced,
      contentType: 'markdown',
    })
    const md = editor.getMarkdown()
    assert.match(md, /:::code \{lang=mermaid id=ba05e011\}/)
    assert.match(md, /GW\["gateway"\] --> ENG\["engine"\]/)
    editor.destroy()

    const backtick = '```mermaid\nsequenceDiagram\n  Alice->>Bob: Hi\n```\n'
    const editor2 = new Editor({
      extensions: recordEditorExtensions(),
      content: backtick,
      contentType: 'markdown',
    })
    const first = editor2.state.doc.child(0)
    assert.equal(first.type.name, 'codeBlock')
    assert.equal(first.attrs.language, 'mermaid')
    assert.match(editor2.getMarkdown(), /:::code \{lang=mermaid/)
    assert.match(editor2.getMarkdown(), /Alice->>Bob: Hi/)
    editor2.destroy()
  })

  test('real mermaid v13 renders flowchart SVG and DOMPurify strips script tags', async () => {
    const result = await renderMermaidSvg('flowchart LR\n  A["Rust 数据面"] --> B["Engine"]')
    assert.match(result.svg, /<svg\b/)
    assert.match(result.svg, /Rust 数据面/)

    const sanitized = sanitizeMermaidSvg(
      '<svg><style>.node rect{fill:#262626}</style><foreignObject width="60" height="20"><div xmlns="http://www.w3.org/1999/xhtml" style="line-height:1.4"><span>ok</span><script>alert(3)</script></div></foreignObject><script>alert(1)</script><g onclick="alert(2)">ok</g></svg>',
    )
    assert.doesNotMatch(sanitized, /<script/i)
    assert.doesNotMatch(sanitized, /onclick=/i)
    assert.match(sanitized, /<style>\.node rect\{fill:#262626\}<\/style>/)
    assert.match(sanitized, /<span>ok<\/span>/)
    assert.match(sanitized, /<g>ok<\/g>/)
  })

  test('editor.css isolates mermaid SVG typography and enables horizontal scrolling for wide diagrams', () => {
    const css = readFileSync(resolve(import.meta.dirname, './editor.css'), 'utf8')
    assert.match(css, /\.page-mermaid-svg\{[^}]*font-size:13px/)
    assert.match(css, /\.page-mermaid-svg\{[^}]*line-height:1\.4/)
    assert.match(css, /\.page-mermaid-svg\{[^}]*letter-spacing:normal/)
    assert.match(css, /\.page-mermaid-svg\{[^}]*PingFang SC/)
    assert.match(css, /\.page-mermaid-svg svg\{[^}]*max-width:none/)
    assert.match(css, /\.page-mermaid-svg foreignObject p\{[^}]*margin:0[^}]*min-height:0/)
  })
})
