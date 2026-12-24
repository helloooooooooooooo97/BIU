/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { cleanup, render, fireEvent } from '@testing-library/react'
import {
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
  setMermaidLoaderForTests(null)
  resetMermaidCacheForTests()
  resetMarkdownRenderForTests()
  document.documentElement.classList.remove('dark')
})

describe('MarkdownBody mermaid rendering', () => {
  test('renders fenced mermaid block in chat markdown and toggles preview/source', async () => {
    const fakeMermaid: MermaidApi = {
      initialize() {},
      async render(id, text) {
        return { svg: `<svg id="${id}"><text>${text}</text></svg>` }
      },
    }
    setMermaidLoaderForTests(async () => fakeMermaid)

    const md = 'Before\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\nAfter'
    const { container } = render(<MarkdownBody text={md} />)
    await flushAsync(40)

    const block = container.querySelector('[data-testid="chat-mermaid-block"]') as HTMLElement | null
    assert.ok(block, 'chat mermaid wrapper should exist')
    assert.equal(block.getAttribute('data-mermaid-mode'), 'preview')

    const svg = block.querySelector('[data-testid="chat-mermaid-svg"] svg')
    assert.ok(svg, 'SVG should be rendered in chat preview')
    assert.match(svg.textContent ?? '', /flowchart TD/)

    const sourceBtn = block.querySelector('[data-testid="chat-mermaid-tab-source"]') as HTMLButtonElement
    fireEvent.click(sourceBtn)
    assert.equal(block.getAttribute('data-mermaid-mode'), 'source')

    const previewBtn = block.querySelector('[data-testid="chat-mermaid-tab-preview"]') as HTMLButtonElement
    fireEvent.click(previewBtn)
    assert.equal(block.getAttribute('data-mermaid-mode'), 'preview')
  })

  test('shows readable error banner on invalid mermaid syntax in chat', async () => {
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

    const err = container.querySelector('[data-testid="chat-mermaid-error"]')
    assert.ok(err, 'chat mermaid error banner should appear')
    assert.match(err.textContent ?? '', /Syntax error in diagram/)
    assert.match(
      container.querySelector('[data-testid="chat-mermaid-source"]')?.textContent ?? '',
      /bad syntax/,
    )
  })
})
