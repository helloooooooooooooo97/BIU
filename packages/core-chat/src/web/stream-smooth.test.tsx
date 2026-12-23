/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { MarkdownBody } from './markdown.tsx'
import {
  computeAdaptiveStreamStep,
  reconcileLiveMarkdownDom,
  snapStreamBoundary,
  STREAM_FRAME_INTERVAL_MS,
  STREAM_TOKEN_CLASS,
  StreamingPlainText,
  useSmoothedStreamText,
} from './stream-smooth.tsx'

afterEach(() => {
  cleanup()
})

describe('stream-smooth', () => {
  it('computes adaptive stream step that accelerates with buffer depth', () => {
    const small = computeAdaptiveStreamStep(4, 16)
    const medium = computeAdaptiveStreamStep(60, 16)
    const large = computeAdaptiveStreamStep(400, 16)
    expect(small).toBeGreaterThanOrEqual(1)
    expect(medium).toBeGreaterThan(small)
    expect(large).toBeGreaterThan(medium)
    expect(computeAdaptiveStreamStep(0, 16)).toBe(0)
  })

  it('snaps stream boundary to whole ASCII words, surrogate pairs, and double delimiters', () => {
    expect(snapStreamBoundary('hello world', 0, 3)).toBe(5) // snaps to end of "hello"
    expect(snapStreamBoundary('hi 😀 there', 0, 4)).toBe(5) // does not split emoji surrogate pair
    expect(snapStreamBoundary('a **bold**', 0, 3)).toBe(4) // does not split **
    expect(snapStreamBoundary('中文流式输出测试', 0, 3)).toBe(3) // CJK advances smoothly
  })

  it('reconcileLiveMarkdownDom animates only newly appended text without rebuilding earlier nodes or code blocks', () => {
    const host = document.createElement('div')
    // Initial mount (animateNew = false) -> no fade spans
    reconcileLiveMarkdownDom(host, '<p>Hello</p>', false)
    const pEl = host.querySelector('p')
    expect(pEl).toBeTruthy()
    expect(host.querySelectorAll(`.${STREAM_TOKEN_CLASS}`).length).toBe(0)

    // First delta -> preserves <p> reference and wraps only new delta in .chat-stream-token
    reconcileLiveMarkdownDom(host, '<p>Hello world</p>', true)
    expect(host.querySelector('p')).toBe(pEl)
    const spans1 = host.querySelectorAll(`.${STREAM_TOKEN_CLASS}`)
    expect(spans1.length).toBe(1)
    expect(spans1[0]?.textContent).toBe(' world')

    // Second delta -> preserves earlier span node identity and appends a second fade span
    const firstSpan = spans1[0]
    reconcileLiveMarkdownDom(host, '<p>Hello world again</p>', true)
    const spans2 = host.querySelectorAll(`.${STREAM_TOKEN_CLASS}`)
    expect(spans2.length).toBe(2)
    expect(spans2[0]).toBe(firstSpan)
    expect(spans2[1]?.textContent).toBe(' again')

    // Code block -> never injects .chat-stream-token inside <pre> or <code>
    const codeHost = document.createElement('div')
    reconcileLiveMarkdownDom(codeHost, '<pre><code>const a = 1</code></pre>', false)
    reconcileLiveMarkdownDom(codeHost, '<pre><code>const a = 123</code></pre>', true)
    expect(codeHost.querySelectorAll(`.${STREAM_TOKEN_CLASS}`).length).toBe(0)
    expect(codeHost.textContent).toBe('const a = 123')
  })

  it('MarkdownBody removes all live fade spans once streaming finishes', () => {
    const { container, rerender } = render(<MarkdownBody text="Hello" streaming />)
    expect(container.querySelector('[data-testid="chat-md-live"]')?.textContent).toContain('Hello')

    // Finalize stream -> live container unmounts, frozen static HTML has 0 stream token spans
    rerender(<MarkdownBody text="Hello world" streaming={false} />)
    expect(container.querySelector('[data-testid="chat-md-live"]')).toBeNull()
    expect(container.querySelector('[data-testid="chat-md-frozen"]')?.textContent).toContain('Hello world')
    expect(container.querySelectorAll(`.${STREAM_TOKEN_CLASS}`).length).toBe(0)
  })

  it('StreamingPlainText smoothly reveals streaming text via rAF and clears spans on completion', async () => {
    const queued: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queued.push(cb)
      return queued.length
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (() => undefined) as typeof cancelAnimationFrame

    try {
      const { container, rerender } = render(<StreamingPlainText text="思考开始" streaming />)
      expect(container.textContent).toBe('思考开始')

      rerender(<StreamingPlainText text="思考开始：正在分析代码结构" streaming />)
      expect(queued.length).toBeGreaterThan(0)

      act(() => {
        let safety = 0
        let ts = 16
        while (queued.length > 0 && safety < 40) {
          const cb = queued.shift()!
          ts += 16
          cb(ts)
          safety += 1
        }
      })

      expect(container.textContent).toBe('思考开始：正在分析代码结构')
      expect(container.querySelectorAll(`.${STREAM_TOKEN_CLASS}`).length).toBeGreaterThan(0)

      rerender(<StreamingPlainText text="思考开始：正在分析代码结构" streaming={false} />)
      expect(container.textContent).toBe('思考开始：正在分析代码结构')
      expect(container.querySelectorAll(`.${STREAM_TOKEN_CLASS}`).length).toBe(0)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
    }
  })

  it('uses pure opacity fade without Gaussian blur filters in chat-thread.css', () => {
    const css = readFileSync(resolve(import.meta.dirname, './chat-thread.css'), 'utf8')
    const keyframes = css.match(/@keyframes\s+chat-stream-fade-in\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
    expect(keyframes).toContain('opacity: 0')
    expect(keyframes).toContain('opacity: 1')
    expect(keyframes).not.toContain('filter:')
    expect(keyframes).not.toContain('blur(')
  })

  it('throttles useSmoothedStreamText rAF commits to ~30Hz (33ms) and pauses while document.hidden', () => {
    const queued: Array<{ id: number; cb: FrameRequestCallback }> = []
    let nextId = 1
    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame
    const origHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden')
    let hidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++
      queued.push({ id, cb })
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      const idx = queued.findIndex((item) => item.id === id)
      if (idx >= 0) queued.splice(idx, 1)
    }) as typeof cancelAnimationFrame

    const commits: string[] = []
    function Probe({ text, streaming }: { text: string; streaming: boolean }) {
      const value = useSmoothedStreamText(text, streaming)
      commits.push(value)
      return <div data-testid="probe">{value}</div>
    }

    try {
      const longTail = ' '.repeat(1) + 'a'.repeat(180)
      const { getByTestId, rerender } = render(<Probe text="start" streaming />)
      rerender(<Probe text={`start${longTail}`} streaming />)
      commits.length = 0

      // Frame 1 at t=100: commits immediately
      act(() => {
        queued.shift()?.cb(100)
      })
      const afterFrame1 = getByTestId('probe').textContent ?? ''
      expect(afterFrame1.length).toBeGreaterThan('start'.length)
      expect(commits.length).toBe(1)

      // Frame 2 at t=116 (16ms < 33ms): throttled, zero React state commit
      act(() => {
        queued.shift()?.cb(116)
      })
      expect(getByTestId('probe').textContent).toBe(afterFrame1)
      expect(commits.length).toBe(1)

      // Frame 3 at t=100 + STREAM_FRAME_INTERVAL_MS: commits next chunk
      act(() => {
        queued.shift()?.cb(100 + STREAM_FRAME_INTERVAL_MS)
      })
      const afterFrame3 = getByTestId('probe').textContent ?? ''
      expect(afterFrame3.length).toBeGreaterThan(afterFrame1.length)
      expect(commits.length).toBe(2)

      // Hide document: rAF cancels and does not advance while hidden
      hidden = true
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(queued.length).toBe(0)
      rerender(<Probe text={`start${longTail}more`} streaming />)
      expect(queued.length).toBe(0)

      // Reveal document: resumes rAF loop cleanly
      hidden = false
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(queued.length).toBe(1)
      act(() => {
        queued.shift()?.cb(300)
      })
      expect((getByTestId('probe').textContent ?? '').length).toBeGreaterThan(afterFrame3.length)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
      if (origHiddenDesc) Object.defineProperty(document, 'hidden', origHiddenDesc)
      else delete (document as unknown as Record<string, unknown>).hidden
    }
  })
})
