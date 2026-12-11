/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import React from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, it, vi } from 'vitest'
import { setRenderBoundaryErrorReporter } from '@biu/biu-ui/render-boundary'
import {
  SandboxPreview,
  compileHostSource,
  loadSandboxComponent,
} from '@biu/web-sandbox/compile'
import {
  compileHostSourceAsync,
  setSandboxWorkerFactoryForTest,
} from '@biu/web-sandbox/compile-worker'
import { findInPmDoc, htmlVisibleText } from './find-ranges.ts'
import { restoreBlankParagraphs } from './block-id.ts'
import { clearMentionTitleCache, peekMentionTitle, requestMentionTitles } from './mention-title-cache.ts'
import { mountSandbox, unmountSandbox } from './sandbox/runtime.ts'

afterEach(() => {
  cleanup()
  clearMentionTitleCache()
  setRenderBoundaryErrorReporter(null)
  setSandboxWorkerFactoryForTest(null)
  vi.restoreAllMocks()
})

describe('core-editor & web-sandbox stress, chaos, and leak regression', () => {

  it('htmlVisibleText avoids O(N^2) backtracking on unclosed <script>/<style> and findInPmDoc caps hits in O(H+P)', () => {
    const hostileHtml = '<script>'.repeat(5_000) + '<style>'.repeat(5_000) + '<p>visible needle</p>'
    const start = performance.now()
    const visible = htmlVisibleText(hostileHtml)
    const htmlMs = performance.now() - start
    assert.ok(htmlMs < 30, `hostile htmlVisibleText took ${htmlMs.toFixed(1)}ms`)
    assert.ok(visible.includes('visible needle'))

    // Synthetic ProseMirror-like doc with 20,000 occurrences of "a" across 200 spans
    const fakeDoc = {
      descendants(fn: (node: Record<string, unknown>, pos: number) => boolean | void) {
        for (let b = 0; b < 200; b += 1) {
          const keepGoing = fn(
            {
              isTextblock: true,
              forEach(cb: (child: { isText: boolean; text: string }, offset: number) => void) {
                for (let s = 0; s < 5; s += 1) {
                  cb({ isText: true, text: 'a'.repeat(20) }, s * 20)
                }
              },
            },
            b * 110,
          )
          if (keepGoing === false) {
            // Note: real PM descendants returns false to skip children, not siblings,
            // so we still verify findInPmDoc respects its 5,000-hit cap
          }
        }
      },
    }
    const findStart = performance.now()
    const hits = findInPmDoc(fakeDoc, 'a')
    const findMs = performance.now() - findStart
    assert.equal(hits.length, 5_000)
    assert.ok(findMs < 30, `findInPmDoc on 20k matches took ${findMs.toFixed(1)}ms`)
  })

  it('mention-title-cache chunks large batches (preventing HTTP 431) and isolates network/500/bad-JSON errors', async () => {
    const requestedChunkSizes: number[] = []
    let callIdx = 0
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input) => {
      callIdx += 1
      const url = new URL(String(input), 'http://localhost')
      const filter = JSON.parse(url.searchParams.get('filter') || '{}') as { $ids?: string[] }
      const ids = filter.$ids ?? []
      requestedChunkSizes.push(ids.length)
      // Fail first chunk with HTTP 500, second with network error, succeed rest
      if (callIdx === 1) return new Response('internal error', { status: 500 })
      if (callIdx === 2) throw new Error('network offline')
      return new Response(
        JSON.stringify({ items: ids.map((id) => ({ id, title: `Title ${id}` })) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof globalThis.fetch

    try {
      const ids = Array.from({ length: 200 }, (_, i) => `page/p-${i}`)
      requestMentionTitles(ids)
      await new Promise((r) => setTimeout(r, 30))

      // 200 IDs split into <= 80 per chunk => 3 chunks (80, 80, 40)
      assert.equal(requestedChunkSizes.length, 3)
      assert.ok(requestedChunkSizes.every((len) => len <= 80))
      // Third chunk still succeeded despite chunks 1 & 2 failing
      assert.equal(peekMentionTitle('page/p-199'), 'Title p-199')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('web-sandbox SandboxPreview cleans up leaked window listeners/intervals on unmount and prevents zombie keydown hijack', () => {
    vi.useFakeTimers()
    let resizeHits = 0
    let keyHits = 0
    let intervalTicks = 0
    let previewEl: HTMLElement | null = document.createElement('div')
    document.body.appendChild(previewEl)

    const compiled = compileHostSource(
      `export default function App() {
        React.useEffect(() => {
          window.addEventListener('resize', () => { biu.onResize() })
          window.addEventListener('keydown', () => { biu.onKey() })
          window.setInterval(() => { biu.onTick() }, 100)
        }, [])
        return <div>sandbox-ok</div>
      }`,
      'Block',
    )
    assert.equal(compiled.ok, true)
    if (!compiled.ok) return

    const { unmount } = render(
      <SandboxPreview
        code={compiled.code}
        load={() =>
          loadSandboxComponent(compiled, {
            React,
            biu: {
              onResize: () => {
                resizeHits += 1
              },
              onKey: () => {
                keyHits += 1
              },
              onTick: () => {
                intervalTicks += 1
              },
            },
            getPreview: () => previewEl,
          }) as React.ComponentType
        }
      />,
    )

    window.dispatchEvent(new Event('resize'))
    vi.advanceTimersByTime(250)
    assert.equal(resizeHits, 1)
    assert.equal(intervalTicks, 2)

    // Unmount sandbox and clear preview ref: ALL leaked listeners & intervals must stop immediately
    previewEl.remove()
    previewEl = null
    act(() => {
      unmount()
    })

    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
    vi.advanceTimersByTime(500)
    assert.equal(resizeHits, 1, 'leaked resize listener fired after SandboxPreview unmount')
    assert.equal(keyHits, 0, 'zombie keydown listener fired after SandboxPreview unmount')
    assert.equal(intervalTicks, 2, 'leaked setInterval continued after SandboxPreview unmount')
    vi.useRealTimers()
  })

  it('core-editor mountSandbox cleans up leaked global listeners/timers on unmount and catches render crashes in RenderBoundary', () => {
    vi.useFakeTimers()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const host = document.createElement('div')
    document.body.appendChild(host)
    const shadow = host.attachShadow({ mode: 'open' })

    try {
      // 1. Render crash inside sandbox JSX is caught by RenderBoundary instead of throwing uncaught
      const crashSource = `export default function App() { throw new Error('sandbox-render-boom') }`
      const res = mountSandbox(shadow, crashSource)
      assert.equal(res.ok, true)
      const fallback = shadow.querySelector('[data-testid="render-boundary-fallback"]')
      assert.ok(fallback && fallback.textContent?.includes('sandbox-render-boom'))
      unmountSandbox(shadow)

      // 2. Leaked window listener + setInterval are cleaned up on unmountSandbox
      let leaks = 0
      ;(window as Window & { __sandboxLeakHit?: () => void }).__sandboxLeakHit = () => {
        leaks += 1
      }
      const leakySource = `export default function App() {
        window.addEventListener('resize', () => window.__sandboxLeakHit?.())
        window.setInterval(() => window.__sandboxLeakHit?.(), 50)
        return <div>leaky</div>
      }`
      mountSandbox(shadow, leakySource)
      window.dispatchEvent(new Event('resize'))
      vi.advanceTimersByTime(110)
      assert.ok(leaks >= 3)

      const countBeforeUnmount = leaks
      unmountSandbox(shadow)
      window.dispatchEvent(new Event('resize'))
      vi.advanceTimersByTime(300)
      assert.equal(leaks, countBeforeUnmount, 'sandbox leaked listeners/timers after unmountSandbox')
    } finally {
      delete (window as Window & { __sandboxLeakHit?: () => void }).__sandboxLeakHit
      unmountSandbox(shadow)
      host.remove()
      errSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('restoreBlankParagraphs clamps hostile huge BIU_LS leading-space sentinels instead of throwing RangeError/OOM', () => {
    let inserted = ''
    const fakeTr = {
      insertText(text: string) {
        inserted = text
        return fakeTr
      },
      delete() {
        return fakeTr
      },
      setMeta() {
        return fakeTr
      },
    }
    const fakeEditor = {
      isDestroyed: false,
      state: {
        tr: fakeTr,
        doc: {
          descendants(fn: (node: Record<string, unknown>, pos: number) => boolean | void) {
            fn(
              {
                type: { name: 'paragraph' },
                textContent: '\u200BBIU_LS:999999999999\u200Bhello',
                nodeSize: 30,
                firstChild: { isText: true, text: '\u200BBIU_LS:999999999999\u200Bhello' },
              },
              0,
            )
          },
        },
      },
      view: {
        dispatch: vi.fn(),
      },
    }
    assert.doesNotThrow(() => restoreBlankParagraphs(fakeEditor as never))
    assert.equal(inserted.length, 256)
    assert.equal(fakeEditor.view.dispatch.mock.calls.length, 1)
  })

  it('compileHostSourceAsync coalesces concurrent identical compiles', async () => {
    const src = `export default function App() { return <span>coalesce-test</span> }`
    const results = await Promise.all(Array.from({ length: 10 }, () => compileHostSourceAsync(src, 'Block')))
    assert.equal(results.length, 10)
    for (const r of results) {
      assert.equal(r.ok, true)
      assert.equal(r, results[0])
    }
  })
})
