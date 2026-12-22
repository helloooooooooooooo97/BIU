import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  formatNoticePreviewText,
  isNoticeBodyExpandable,
  parseNoticeBody,
  ShellSidePlaces,
  shouldSilenceToast,
} from './shell-notices.tsx'

const LONG_PR_BODY =
  'PR #3001 已 squash 合并到 main (https://github.com/helloooooooooooooo97/BIU/pull/3001, merge commit 605a80794)。改动摘要：1) biu CLI 明确 desktop-runtime 仅提供 host URL（不放 token），优化 profiles / doctor 引导并补齐单测；2) db_list 支持 include_blurb: false。'

describe('shell-notices formatting helpers', () => {
  it('compacts long raw URLs while preserving surrounding punctuation and converting inline markdown links', () => {
    const compacted = formatNoticePreviewText(LONG_PR_BODY)
    assert.ok(compacted.includes('(github.com/…/pull/3001,'), compacted)
    assert.ok(!compacted.includes('helloooooooooooooo97'), compacted)

    const withMdLink = formatNoticePreviewText('请查看 [PR #3002](https://github.com/org/repo/pull/3002) 的变更。')
    assert.equal(withMdLink, '请查看 PR #3002 的变更。')
  })

  it('separates plain text, standalone image attachments, and standalone file links in parseNoticeBody', () => {
    const parsed = parseNoticeBody(
      [
        '构建已完成，详见 https://github.com/helloooooooooooooo97/BIU/actions/runs/1234567890。',
        '![preview](/api/blob/img-1.png)',
        '[report.pdf](/api/blob/report.pdf)',
      ].join('\n'),
    )
    assert.ok(parsed.previewText.includes('github.com/…/runs/1234567890。'), parsed.previewText)
    assert.ok(parsed.fullText.includes('https://github.com/helloooooooooooooo97/BIU/actions/runs/1234567890。'))
    assert.deepEqual(parsed.images, [{ alt: 'preview', src: '/api/blob/img-1.png' }])
    assert.deepEqual(parsed.files, [{ name: 'report.pdf', href: '/api/blob/report.pdf' }])
    assert.equal(isNoticeBodyExpandable(parseNoticeBody(LONG_PR_BODY)), true)
    assert.equal(isNoticeBodyExpandable(parseNoticeBody('简短提醒')), false)
  })

  it('silences toast only when silentIfFocused, page is visible, and viewing the same agent', () => {
    assert.equal(
      shouldSilenceToast({ agentId: 'a1', href: '/agents/a1', silentIfFocused: true }, '/agents/a1', 'visible'),
      true,
    )
    assert.equal(
      shouldSilenceToast({ href: '/agents/a1', silentIfFocused: true }, '/agents/a1', 'visible'),
      true,
    )
    assert.equal(
      shouldSilenceToast({ agentId: 'a1', href: '/agents/a1', silentIfFocused: true }, '/agents/a2', 'visible'),
      false,
    )
    assert.equal(
      shouldSilenceToast({ agentId: 'a1', href: '/agents/a1', silentIfFocused: true }, '/agents/a1', 'hidden'),
      false,
    )
    assert.equal(
      shouldSilenceToast({ agentId: 'a1', href: '/agents/a1', silentIfFocused: false }, '/agents/a1', 'visible'),
      false,
    )
  })
})

describe('ShellSidePlaces notice popover and toast UI', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
  })

  it('renders clamped preview with compacted URL, supports inline expand/collapse and single-item mark-read', async () => {
    const rows = [
      {
        id: 'n-pr-3001',
        title: 'PR #3001 已合并：CLI 鉴权引导、db_list 降噪与 db_create /agents prompt',
        body: LONG_PR_BODY,
        kind: 'task',
        read: false,
        href: '/pages/page-1',
        updatedAt: Date.now(),
      },
      {
        id: 'n-short',
        title: '任务完成',
        body: '所有测试已通过',
        kind: 'system',
        read: false,
        href: '',
        updatedAt: Date.now() - 10_000,
      },
    ]
    const updates: Array<Record<string, unknown>> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/db/list')) {
        return new Response(JSON.stringify({ items: rows }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/db/update')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path?: string; content?: { read?: boolean } }
        updates.push(body)
        const id = body.path?.replace('/notices/', '')
        for (const r of rows) {
          if (r.id === id && body.content?.read === true) r.read = true
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const view = render(
      <MemoryRouter initialEntries={['/']}>
        <ShellSidePlaces onSettings={() => {}} />
      </MemoryRouter>,
    )

    await waitFor(() => {
      assert.equal(view.getByTestId('chrome-notify-badge').textContent, '2')
    })

    fireEvent.click(view.getByTestId('chrome-notify'))

    const pop = await waitFor(() => view.getByTestId('chrome-notify-pop'))
    assert.equal(pop.style.overflow, 'hidden')
    assert.equal(view.getByTestId('chrome-notify-count').textContent, '2')

    const markAllBtn = view.getByTestId('chrome-notify-clear')
    assert.ok(markAllBtn.getAttribute('title'))
    assert.ok(markAllBtn.getAttribute('aria-label'))
    const viewAllBtn = view.getByTestId('chrome-notify-all')
    assert.ok(viewAllBtn.getAttribute('title'))
    assert.ok(viewAllBtn.getAttribute('aria-label'))

    // Preview text compacts the long GitHub URL
    const items = view.getAllByTestId('chrome-notify-item')
    assert.equal(items.length, 2)
    assert.ok(items[0]!.textContent?.includes('github.com/…/pull/3001'))
    assert.ok(!items[0]!.textContent?.includes('helloooooooooooooo97'))

    // Expand toggle reveals full original URL in-place without closing the popover
    const expandBtn = view.getByTestId('chrome-notify-expand')
    assert.equal(expandBtn.getAttribute('aria-expanded'), 'false')
    fireEvent.click(expandBtn)
    assert.equal(expandBtn.getAttribute('aria-expanded'), 'true')
    assert.ok(view.getAllByTestId('chrome-notify-item')[0]!.textContent?.includes('https://github.com/helloooooooooooooo97/BIU/pull/3001'))

    // Collapse back
    fireEvent.click(expandBtn)
    assert.equal(expandBtn.getAttribute('aria-expanded'), 'false')

    // Single-item mark-read dismisses just that notification without closing popover
    const readButtons = view.getAllByTestId('chrome-notify-item-read')
    assert.equal(readButtons.length, 2)
    fireEvent.click(readButtons[0]!)
    await waitFor(() => {
      assert.equal(view.getAllByTestId('chrome-notify-item').length, 1)
    })
    assert.equal(updates.length, 1)
    assert.deepEqual(updates[0], { path: '/notices/n-pr-3001', content: { read: true } })
    assert.ok(view.getByTestId('chrome-notify-pop'))
  })

  it('renders toast with compacted URL preview and supports dismiss', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as typeof fetch

    const view = render(
      <MemoryRouter initialEntries={['/']}>
        <ShellSidePlaces onSettings={() => {}} />
      </MemoryRouter>,
    )

    act(() => {
      emitAppEvent('biu:toast', {
        id: 't-1',
        title: 'PR 已合并',
        body: LONG_PR_BODY,
        level: 'success',
        durationMs: 10_000,
      })
    })

    const toast = await waitFor(() => view.getByTestId('shell-toast-item'))
    assert.equal(toast.getAttribute('data-toast-level'), 'success')
    assert.ok(toast.textContent?.includes('github.com/…/pull/3001'))
    assert.ok(!toast.textContent?.includes('helloooooooooooooo97'))

    fireEvent.click(toast.querySelector('.shell-toast-close')!)
    await waitFor(() => {
      assert.equal(view.queryByTestId('shell-toast-item'), null)
    })
  })

  it('enforces overflow containment, line clamping, box-sizing, and token-only colors in shell-notices.css', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'packages/web-app-shell/src/web/shell-notices.css'),
      'utf8',
    )
    assert.match(css, /\.shell-notify-pop[\s\S]*overflow:\s*hidden;/)
    assert.match(css, /\.shell-notify-list[\s\S]*overflow-x:\s*hidden;/)
    assert.match(css, /\.shell-notify-body-text[\s\S]*-webkit-line-clamp:\s*3;/)
    assert.match(css, /\.shell-notify-body-text[\s\S]*overflow-wrap:\s*anywhere;/)
    assert.match(css, /\.shell-notify-title[\s\S]*-webkit-line-clamp:\s*2;/)
    assert.match(css, /\.shell-toast-body[\s\S]*-webkit-line-clamp:\s*3;/)
    assert.match(css, /box-sizing:\s*border-box;/)
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'shell-notices.css should use --biu-* tokens without hardcoded hex colors')
  })

  it('skips rendering toast when silentIfFocused matches the active visible agent route', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as typeof fetch

    const origVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    try {
      const view = render(
        <MemoryRouter initialEntries={['/agents/a1']}>
          <ShellSidePlaces onSettings={() => {}} />
        </MemoryRouter>,
      )

      act(() => {
        emitAppEvent('biu:toast', {
          id: 't-silent',
          title: '研发助手 已完成',
          level: 'success',
          href: '/agents/a1',
          agentId: 'a1',
          silentIfFocused: true,
        })
      })
      assert.equal(view.queryByTestId('shell-toast-item'), null)

      act(() => {
        emitAppEvent('biu:toast', {
          id: 't-other',
          title: '其他代理 已完成',
          level: 'success',
          href: '/agents/a2',
          agentId: 'a2',
          silentIfFocused: true,
        })
      })
      const toast = await waitFor(() => view.getByTestId('shell-toast-item'))
      assert.ok(toast.textContent?.includes('其他代理 已完成'))
    } finally {
      if (origVisibility) {
        Object.defineProperty(document, 'visibilityState', origVisibility)
      }
    }
  })
})
