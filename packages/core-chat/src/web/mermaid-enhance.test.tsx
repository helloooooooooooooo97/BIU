/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import {
  MERMAID_FONT_FAMILY,
  resetMermaidCacheForTests,
  setMermaidLoaderForTests,
  type MermaidApi,
} from '@biu/biu-ui/mermaid'
import { MarkdownBody } from './markdown.tsx'
import { resetMarkdownRenderForTests } from './markdown-render.ts'

async function flushAsync(ms = 30) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setMermaidLoaderForTests(null)
  resetMermaidCacheForTests()
  resetMarkdownRenderForTests()
  document.documentElement.classList.remove('dark')
})

describe('MarkdownBody mermaid rendering', () => {
  test('renders fenced mermaid block (including stateDiagram-v2) and toggles preview/source', async () => {
    const fakeMermaid: MermaidApi = {
      initialize() {},
      async render(id, text) {
        return { svg: `<svg id="${id}"><text>${text}</text></svg>` }
      },
    }
    setMermaidLoaderForTests(async () => fakeMermaid)

    const md = 'Before\n\n```mermaid\nstateDiagram-v2\n  [*] --> Stage0\n```\n\nAfter'
    const { container } = render(<MarkdownBody text={md} />)
    await flushAsync(40)

    const block = container.querySelector('[data-testid="chat-mermaid-block"]') as HTMLElement | null
    assert.ok(block, 'chat mermaid wrapper should exist')
    assert.equal(block.getAttribute('data-mermaid-mode'), 'preview')

    const svg = block.querySelector('[data-testid="chat-mermaid-svg"] svg')
    assert.ok(svg, 'SVG should be rendered in chat preview')
    assert.match(svg.textContent ?? '', /stateDiagram-v2/)

    const sourceBtn = block.querySelector('[data-testid="chat-mermaid-tab-source"]') as HTMLButtonElement
    fireEvent.click(sourceBtn)
    assert.equal(block.getAttribute('data-mermaid-mode'), 'source')

    const previewBtn = block.querySelector('[data-testid="chat-mermaid-tab-preview"]') as HTMLButtonElement
    fireEvent.click(previewBtn)
    assert.equal(block.getAttribute('data-mermaid-mode'), 'preview')
  })

  test('keeps copy button accessible in toolbar during preview mode and copies raw mermaid source', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })

    const fakeMermaid: MermaidApi = {
      initialize() {},
      async render(id, text) {
        return { svg: `<svg id="${id}"><text>${text}</text></svg>` }
      },
    }
    setMermaidLoaderForTests(async () => fakeMermaid)

    const md = '```mermaid\nflowchart TD\n  A --> B\n```'
    const { container } = render(<MarkdownBody text={md} />)
    await flushAsync(40)

    const bar = container.querySelector('.chat-mermaid-bar')
    const copyBtn = bar?.querySelector('button.chat-code-copy') as HTMLButtonElement | null
    assert.ok(copyBtn, 'copy button should reside in .chat-mermaid-bar so it stays accessible in preview mode')

    fireEvent.click(copyBtn)
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('flowchart TD\n  A --> B')
    })
  })

  test('degrades gracefully on invalid mermaid syntax with error banner and visible source', async () => {
    const fakeMermaid: MermaidApi = {
      initialize() {},
      async render() {
        throw new Error('Syntax error in diagram')
      },
    }
    setMermaidLoaderForTests(async () => fakeMermaid)

    const md = '```mermaid\nbad syntax\n```'
    const { container } = render(<MarkdownBody text={md} />)
    await flushAsync(40)

    const block = container.querySelector('[data-testid="chat-mermaid-block"]')
    assert.ok(block?.classList.contains('is-error'), 'wrapper should be marked is-error')

    const err = container.querySelector('[data-testid="chat-mermaid-error"]')
    assert.ok(err, 'chat mermaid error banner should appear')
    assert.match(err.textContent ?? '', /Syntax error in diagram/)
    assert.match(
      container.querySelector('[data-testid="chat-mermaid-source"]')?.textContent ?? '',
      /bad syntax/,
    )

    const css = readFileSync(resolve(import.meta.dirname, './chat-thread.css'), 'utf8')
    assert.match(css, /\.chat-mermaid\.is-error\s+\.chat-mermaid-source\s*\{[^}]*display:\s*block/)
  })

  test('leaves non-mermaid code blocks untouched and does not load mermaid', async () => {
    const loader = vi.fn(async (): Promise<MermaidApi> => ({
      initialize() {},
      async render(id) {
        return { svg: `<svg id="${id}"></svg>` }
      },
    }))
    setMermaidLoaderForTests(loader)

    const md = '```ts\nconst answer = 42\n```\n\n```bash\necho hi\n```'
    const { container } = render(<MarkdownBody text={md} />)
    await flushAsync(30)

    assert.equal(loader.mock.calls.length, 0)
    assert.equal(container.querySelector('[data-testid="chat-mermaid-block"]'), null)
    const codes = container.querySelectorAll('.chat-code')
    assert.equal(codes.length, 2)
    assert.ok(codes[0]?.querySelector('button.chat-code-copy'))
  })

  test('does not trigger mermaid parsing for unclosed streaming mermaid fences', async () => {
    const loader = vi.fn(async (): Promise<MermaidApi> => ({
      initialize() {},
      async render(id, text) {
        return { svg: `<svg id="${id}"><text>${text}</text></svg>` }
      },
    }))
    setMermaidLoaderForTests(loader)

    const { container, rerender } = render(
      <MarkdownBody text={'```mermaid\nflowchart TD\n  A -->'} streaming />,
    )
    await flushAsync(30)
    assert.equal(loader.mock.calls.length, 0)
    assert.equal(container.querySelector('[data-testid="chat-mermaid-block"]'), null)
    assert.ok(container.querySelector('[data-testid="chat-md-live"]'))

    // Once the fence closes, it moves into frozen HTML and renders as Mermaid
    rerender(<MarkdownBody text={'```mermaid\nflowchart TD\n  A --> B\n```\n\nDone'} streaming />)
    await vi.waitFor(
      () => {
        expect(loader).toHaveBeenCalledTimes(1)
        expect(container.querySelector('[data-testid="chat-mermaid-svg"] svg')).toBeTruthy()
      },
      { timeout: 2000 },
    )
  })

  test('re-renders mermaid diagram with base theme when document dark class toggles', async () => {
    const configs: Array<Record<string, unknown>> = []
    const fakeMermaid: MermaidApi = {
      initialize(config) {
        configs.push(config)
      },
      async render(id, text) {
        const last = configs.at(-1)
        const themeVars = last?.themeVariables as Record<string, unknown> | undefined
        const mode = themeVars?.darkMode ? 'dark' : 'default'
        return {
          svg: `<svg id="${id}" data-base="${String(last?.theme ?? '')}" data-theme="${mode}"><text>${text}</text></svg>`,
        }
      },
    }
    setMermaidLoaderForTests(async () => fakeMermaid)

    const { container } = render(<MarkdownBody text={'```mermaid\ngraph LR\n  A --> B\n```'} />)
    await flushAsync(40)
    const lightSvg = container.querySelector('[data-testid="chat-mermaid-svg"] svg')
    assert.equal(lightSvg?.getAttribute('data-base'), 'base')
    assert.equal(lightSvg?.getAttribute('data-theme'), 'default')
    assert.equal(configs[0]?.fontFamily, MERMAID_FONT_FAMILY)
    assert.equal(configs[0]?.fontSize, 13)

    await act(async () => {
      document.documentElement.classList.add('dark')
      await flushAsync(40)
    })

    const darkSvg = container.querySelector('[data-testid="chat-mermaid-svg"] svg')
    assert.equal(darkSvg?.getAttribute('data-base'), 'base')
    assert.equal(darkSvg?.getAttribute('data-theme'), 'dark')
  })

  test('chat-thread.css isolates mermaid SVG typography and enables horizontal scrolling for wide diagrams', () => {
    const css = readFileSync(resolve(import.meta.dirname, './chat-thread.css'), 'utf8')
    assert.match(css, /\.chat-mermaid-svg\s*\{[^}]*font-size:\s*13px/)
    assert.match(css, /\.chat-mermaid-svg\s*\{[^}]*line-height:\s*1\.4/)
    assert.match(css, /\.chat-mermaid-svg\s*\{[^}]*letter-spacing:\s*normal/)
    assert.match(css, /\.chat-mermaid-svg\s*\{[^}]*PingFang SC/)
    assert.match(css, /\.chat-mermaid-svg svg\s*\{[^}]*max-width:\s*none/)
    assert.match(css, /\.chat-mermaid-svg foreignObject p\s*\{[^}]*margin:\s*0[^}]*min-height:\s*0/)
  })
})
