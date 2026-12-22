import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  formatNoticeFullTime,
  formatNoticePreviewText,
  formatNoticeRelativeTime,
  isNoticeBodyExpandable,
  parseNoticeBody,
  resolveNoticeTone,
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

    assert.equal(formatNoticePreviewText('本轮耗时 151 秒，可前往查看结果'), '耗时 151s')
  })

  it('resolves semantic dot tones from explicit level, legacy sourceKey, kind, and title', () => {
    assert.equal(resolveNoticeTone({ level: 'success', kind: 'session', title: '任意' }), 'ok')
    assert.equal(resolveNoticeTone({ level: 'error', kind: 'session', title: '任意' }), 'danger')
    assert.equal(resolveNoticeTone({ level: 'warning', kind: 'session', title: '任意' }), 'warn')
    assert.equal(resolveNoticeTone({ level: 'info', kind: 'system', title: '任意' }), 'info')

    assert.equal(resolveNoticeTone({ kind: 'session', sourceKey: 'agent-state:a1:idle', title: '控制中心 已完成' }), 'ok')
    assert.equal(resolveNoticeTone({ kind: 'session', sourceKey: 'agent-state:a1:error', title: '控制中心 执行出错' }), 'danger')
    assert.equal(resolveNoticeTone({ kind: 'approval', sourceKey: 'agent-state:a1:waiting:approval', title: '需要审批' }), 'warn')
    assert.equal(resolveNoticeTone({ kind: 'session', sourceKey: 'agent-notify:1', title: '控制中心 已完成' }), 'ok')
    assert.equal(resolveNoticeTone({ kind: 'system', sourceKey: 'agent-notify:2', title: '普通通知' }), 'info')
  })

  it('formats concise relative timestamps with full tooltip datetime', () => {
    const now = new Date(2026, 11, 22, 14, 30, 0).getTime()
    assert.equal(formatNoticeRelativeTime(now - 10_000, now, 'zh-CN'), '刚刚')
    assert.equal(formatNoticeRelativeTime(now - 5 * 60_000, now, 'zh-CN'), '5分钟前')
    assert.equal(formatNoticeRelativeTime(now - 2 * 3600_000, now, 'zh-CN'), '2小时前')
    assert.equal(formatNoticeRelativeTime(now - 3 * 86400_000, now, 'zh-CN'), '3天前')
    assert.equal(formatNoticeRelativeTime(now - 10_000, now, 'en-US'), 'Just now')
    assert.equal(formatNoticeRelativeTime(now - 5 * 60_000, now, 'en-US'), '5m ago')
    assert.equal(formatNoticeRelativeTime(now - 2 * 3600_000, now, 'en-US'), '2h ago')
    assert.equal(formatNoticeRelativeTime(now - 3 * 86400_000, now, 'en-US'), '3d ago')
    assert.match(formatNoticeFullTime(now, 'zh-CN'), /2026\/12\/22 14:30:00/)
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
        level: 'success',
        read: false,
        href: '/pages/page-1',
        updatedAt: Date.now(),
      },
      {
        id: 'n-err',
        title: '控制中心 执行出错',
        body: 'cancelled',
        kind: 'session',
        level: 'error',
        read: false,
        href: '/agents/a1',
        updatedAt: Date.now() - 5 * 60_000,
      },
      {
        id: 'n-wait',
        title: '需要审批',
        body: '有操作等待你的审批',
        kind: 'approval',
        level: 'warning',
        read: false,
        href: '/agents/a1',
        updatedAt: Date.now() - 2 * 3600_000,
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
      assert.equal(view.getByTestId('chrome-notify-badge').textContent, '3')
    })

    fireEvent.click(view.getByTestId('chrome-notify'))

    const pop = await waitFor(() => view.getByTestId('chrome-notify-pop'))
    assert.equal(pop.style.overflow, 'hidden')
    assert.equal(view.getByTestId('chrome-notify-count').textContent, '3')

    const markAllBtn = view.getByTestId('chrome-notify-clear')
    assert.ok(markAllBtn.getAttribute('title'))
    assert.ok(markAllBtn.getAttribute('aria-label'))
    const viewAllBtn = view.getByTestId('chrome-notify-all')
    assert.ok(viewAllBtn.getAttribute('title'))
    assert.ok(viewAllBtn.getAttribute('aria-label'))

    // Semantic dots match ok / danger / warn tones and no chunky kind pill is rendered
    const dots = view.getAllByTestId('chrome-notify-dot')
    assert.deepEqual(
      dots.map((d) => d.getAttribute('data-tone')),
      ['ok', 'danger', 'warn'],
    )
    assert.equal(pop.querySelector('.shell-notify-kind'), null)

    // Relative time renders with full timestamp tooltip
    const times = view.getAllByTestId('chrome-notify-time')
    assert.ok(times[0]!.getAttribute('title'))
    assert.equal(times[0]!.textContent, '刚刚')
    assert.equal(times[1]!.textContent, '5分钟前')
    assert.equal(times[2]!.textContent, '2小时前')

    // Preview text compacts the long GitHub URL
    const items = view.getAllByTestId('chrome-notify-item')
    assert.equal(items.length, 3)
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
    assert.equal(readButtons.length, 3)
    fireEvent.click(readButtons[0]!)
    await waitFor(() => {
      assert.equal(view.getAllByTestId('chrome-notify-item').length, 2)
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

  it('enforces flat divider layout, non-overlapping right slot, semantic dot tokens, and token-only colors in shell-notices.css', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'packages/web-app-shell/src/web/shell-notices.css'),
      'utf8',
    )
    assert.match(css, /\.shell-notify-pop[\s\S]*overflow:\s*hidden;/)
    assert.match(css, /\.shell-notify-list[\s\S]*overflow-x:\s*hidden;/)
    assert.match(css, /\.shell-notify-list[\s\S]*scrollbar-width:\s*none;/)
    assert.match(css, /\.shell-notify-list::-webkit-scrollbar\s*\{\s*display:\s*none;\s*\}/)
    assert.match(css, /\.shell-notify-list[\s\S]*gap:\s*0;/)
    assert.match(css, /\.shell-notify-row[\s\S]*border-bottom:\s*var\(--biu-stroke-width\) solid var\(--biu-color-border\);/)
    assert.match(css, /\.shell-notify-card[\s\S]*background:\s*transparent;/)
    assert.match(css, /\.shell-notify-time,\s*\.shell-notify-item-read\s*\{\s*grid-area:\s*1 \/ 1;/)
    assert.match(css, /\.shell-notify-card\.is-unread:hover \.shell-notify-time[\s\S]*visibility:\s*hidden;/)
    assert.match(css, /\.shell-notify-dot\[data-tone="ok"\][\s\S]*var\(--biu-color-ok\)/)
    assert.match(css, /\.shell-notify-dot\[data-tone="danger"\][\s\S]*var\(--biu-color-danger\)/)
    assert.match(css, /\.shell-notify-dot\[data-tone="warn"\][\s\S]*var\(--biu-color-warning\)/)
    assert.match(css, /\.shell-notify-badge\s*\{[^}]*background:\s*var\(--biu-color-emphasis\);/)
    assert.match(css, /\.shell-notify-badge\s*\{[^}]*color:\s*var\(--biu-color-on-emphasis\);/)
    assert.doesNotMatch(css, /\.shell-notify-badge\s*\{[^}]*var\(--biu-color-danger\)/)
    assert.match(css, /\.shell-notify-title[\s\S]*text-overflow:\s*ellipsis;/)
    assert.match(css, /\.shell-notify-body-text[\s\S]*text-overflow:\s*ellipsis;/)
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
