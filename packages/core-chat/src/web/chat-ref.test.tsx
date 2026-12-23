import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { clearRecordTitleCache, rememberRecordTitles } from '@biu/web-client/record-title-cache'
import type { ChatNode, SessionListItem } from '@biu/web-session-view'
import { MarkdownBody } from './markdown.tsx'
import { resetMarkdownRenderForTests } from './markdown-render.ts'
import { ChatNodeList } from './thread.tsx'

afterEach(() => {
  cleanup()
  clearRecordTitleCache()
  resetMarkdownRenderForTests()
  vi.restoreAllMocks()
})

describe('chat ref chips: click delegation and title cache backfill', () => {
  it('delegates clicks on a[data-biu-ref] to biu:inspector-reveal and ignores modifier/middle clicks', () => {
    const reveals: Array<Record<string, unknown>> = []
    const onReveal = (event: Event) => {
      reveals.push((event as CustomEvent).detail as Record<string, unknown>)
    }
    window.addEventListener('biu:inspector-reveal', onReveal)
    try {
      const { container } = render(
        <MarkdownBody text="见 [规划书](/pages/jap8veq06fue) 与 [代理](/agents/jcfzg4ybk5bz) 与 [技能](/skills/biu-orchestrate) 与 [外部](https://example.com)" />,
      )

      const pageChip = container.querySelector<HTMLAnchorElement>('a[data-biu-ref="/pages/jap8veq06fue"]')
      const agentChip = container.querySelector<HTMLAnchorElement>('a[data-biu-ref="/agents/jcfzg4ybk5bz"]')
      const skillChip = container.querySelector<HTMLAnchorElement>('a[data-biu-ref="/skills/biu-orchestrate"]')
      const extLink = container.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')
      expect(pageChip).toBeTruthy()
      expect(agentChip).toBeTruthy()
      expect(skillChip).toBeTruthy()
      expect(extLink).toBeTruthy()

      // Left-click on inner label span bubbles to single MarkdownBody handler
      const pageLabel = pageChip!.querySelector('.biu-ref-chip-label')!
      const clickEv = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      pageLabel.dispatchEvent(clickEv)
      expect(clickEv.defaultPrevented).toBe(true)

      fireEvent.click(agentChip!)
      fireEvent.click(skillChip!)

      // Modifier & middle clicks must NOT intercept navigation
      const cmdEv = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true })
      pageChip!.dispatchEvent(cmdEv)
      expect(cmdEv.defaultPrevented).toBe(false)

      const ctrlEv = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true })
      pageChip!.dispatchEvent(ctrlEv)
      expect(ctrlEv.defaultPrevented).toBe(false)

      const shiftEv = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, shiftKey: true })
      pageChip!.dispatchEvent(shiftEv)
      expect(shiftEv.defaultPrevented).toBe(false)

      const middleEv = new MouseEvent('click', { bubbles: true, cancelable: true, button: 1 })
      pageChip!.dispatchEvent(middleEv)
      expect(middleEv.defaultPrevented).toBe(false)

      // External links must NOT emit inspector-reveal
      fireEvent.click(extLink!)

      expect(reveals).toEqual([
        { collection: '/pages', recordId: 'jap8veq06fue', unique: true },
        { collection: '/agents', recordId: 'jcfzg4ybk5bz', unique: true },
        { collection: '/skills', recordId: 'biu-orchestrate', unique: true },
      ])
    } finally {
      window.removeEventListener('biu:inspector-reveal', onReveal)
    }
  })

  it('makes 0 network requests for titled links and sync-cached agent titles', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ items: [] }), { status: 200 }),
    )

    const nodes: ChatNode[] = [
      { id: 'u-1', kind: 'user', text: '进度如何', ts: 1 },
      {
        id: 'r-1',
        kind: 'reply',
        parts: [
          {
            id: 'a-1',
            kind: 'assistant',
            text: '规划书见 [Agent Template 规划书](/pages/jap8veq06fue)，第 1 棒 `/agents/jcfzg4ybk5bz`。',
          },
        ],
        copyText: '',
        finished: true,
      },
    ]
    const sessions: SessionListItem[] = [
      { id: 'jcfzg4ybk5bz', title: '1. 规划: Agent Template 规划书', eventCount: 3, updatedAt: 10 },
    ]

    const { container } = render(
      <ChatNodeList nodes={nodes} sessions={sessions} onInspect={() => {}} onFork={() => {}} />,
    )

    // Let microtasks settle
    await new Promise((r) => setTimeout(r, 10))

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(container.querySelector('a[data-biu-ref="/pages/jap8veq06fue"]')?.textContent).toBe(
      'Agent Template 规划书',
    )
    expect(container.querySelector('a[data-biu-ref="/agents/jcfzg4ybk5bz"]')?.textContent).toBe(
      '1. 规划: Agent Template 规划书',
    )
  })

  it('deduplicates and batches bare-path title fetches into 1 request per collection and updates DOM in place', async () => {
    const requestedUrls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      requestedUrls.push(url)
      const parsed = new URL(url, 'http://localhost')
      const path = parsed.searchParams.get('path')
      const filter = JSON.parse(parsed.searchParams.get('filter') || '{}') as { $ids?: string[] }
      const ids = filter.$ids ?? []
      return new Response(
        JSON.stringify({
          items: ids.map((id) => ({ id, title: `${path?.slice(1)}:${id} 标题` })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    // Pre-seed one agent so only uncached pages should be requested
    rememberRecordTitles([['/agents/a12345678901', '已缓存代理']])

    const { container } = render(
      <div>
        <MarkdownBody text="先看 /pages/p11111111111 和 /pages/p22222222222，再看 /agents/a12345678901" />
        <MarkdownBody text="重复引用 `/pages/p11111111111` 与 /pages/p33333333333" />
      </div>,
    )

    const firstChipEl = container.querySelector('a[data-biu-ref="/pages/p11111111111"]')
    expect(firstChipEl).toBeTruthy()
    // Sync cache hits immediately
    expect(container.querySelector('a[data-biu-ref="/agents/a12345678901"]')?.textContent).toBe('已缓存代理')

    await waitFor(() => {
      expect(container.querySelector('a[data-biu-ref="/pages/p11111111111"]')?.textContent).toBe(
        'pages:p11111111111 标题',
      )
      expect(container.querySelector('a[data-biu-ref="/pages/p22222222222"]')?.textContent).toBe(
        'pages:p22222222222 标题',
      )
      expect(container.querySelector('a[data-biu-ref="/pages/p33333333333"]')?.textContent).toBe(
        'pages:p33333333333 标题',
      )
    })

    // Exact same DOM element reference (in-place text update, zero React re-render)
    expect(container.querySelector('a[data-biu-ref="/pages/p11111111111"]')).toBe(firstChipEl)

    // Coalesced into 1 single batch request for /pages with 3 deduplicated IDs (and 0 for /agents)
    expect(requestedUrls).toHaveLength(1)
    const parsedUrl = new URL(requestedUrls[0]!, 'http://localhost')
    expect(parsedUrl.searchParams.get('path')).toBe('/pages')
    const filter = JSON.parse(parsedUrl.searchParams.get('filter') || '{}') as { $ids?: string[] }
    expect(filter.$ids?.sort()).toEqual(['p11111111111', 'p22222222222', 'p33333333333'])
  })

  it('does not fetch titles during live streaming tail and hydrates once streaming finishes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({ items: [{ id: 'jap8veq06fue', title: '最终规划书' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const { container, rerender } = render(<MarkdownBody text="正在生成 /pages/jap8veq06fue" streaming />)
    await new Promise((r) => setTimeout(r, 15))
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(container.querySelector('a[data-biu-ref="/pages/jap8veq06fue"]')?.textContent).toBe('jap8veq06fue')

    rerender(<MarkdownBody text="正在生成 /pages/jap8veq06fue" streaming={false} />)
    await waitFor(() => {
      expect(container.querySelector('a[data-biu-ref="/pages/jap8veq06fue"]')?.textContent).toBe('最终规划书')
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})

describe('chat ref chips: wrapping CSS contract', () => {
  it('allows biu-ref-chip and its label to wrap naturally without fixed height or nowrap', () => {
    const css = readFileSync(resolve(import.meta.dirname, './chat-thread.css'), 'utf8')
    const chipBlock = css.match(
      /\.chat-md a\.biu-ref-chip,[\s\S]*?\{([^}]*)\}/,
    )?.[1]
    expect(chipBlock).toBeTruthy()
    expect(chipBlock).toContain('min-height: var(--biu-space-5, 20px);')
    expect(chipBlock).toContain('height: auto;')
    expect(chipBlock).toContain('max-width: 100%;')
    expect(chipBlock).toContain('white-space: normal;')
    expect(chipBlock).toContain('overflow-wrap: anywhere;')
    expect(chipBlock).toContain('word-break: break-word;')
    expect(chipBlock).toContain('align-items: flex-start;')
    expect(chipBlock).not.toContain('white-space: nowrap;')

    const labelBlock = css.match(
      /\.chat-md a\.biu-ref-chip \.biu-ref-chip-label\s*\{([^}]*)\}/,
    )?.[1]
    expect(labelBlock).toBeTruthy()
    expect(labelBlock).toContain('white-space: normal;')
    expect(labelBlock).toContain('overflow-wrap: anywhere;')
    expect(labelBlock).toContain('word-break: break-word;')
    expect(labelBlock).not.toContain('white-space: nowrap;')
    expect(labelBlock).not.toContain('text-overflow: ellipsis;')

    const iconBlock = css.match(
      /\.chat-md a\.biu-ref-chip::before\s*\{([^}]*)\}/,
    )?.[1]
    expect(iconBlock).toBeTruthy()
    expect(iconBlock).toContain('margin-top:')

    const tableCellBlock = css.match(
      /\.chat-md th,\s*\.chat-md td\s*\{([^}]*)\}/,
    )?.[1]
    expect(tableCellBlock).toBeTruthy()
    expect(tableCellBlock).toContain('overflow-wrap: anywhere;')
  })
})
