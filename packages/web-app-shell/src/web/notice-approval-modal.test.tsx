// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { NoticeApprovalModal } from './notice-approval-modal.tsx'

const originalFetch = globalThis.fetch

afterEach(() => {
  cleanup()
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

describe('NoticeApprovalModal', () => {
  test('loads approval notice, defaults to editor role, approves request, and marks notice read', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url.includes('/api/db/content')) {
        return new Response(
          JSON.stringify({
            value: {
              type: 'access-request',
              requestId: 'areq_42',
              collection: '/pages',
              recordId: 'p100',
              recordTitle: '个人页面',
              requesterId: 'acc-lulu',
              requesterName: 'lulu',
              requesterEmail: 'lulu@example.com',
              requestedRole: 'editor',
              note: '来自聊天预览卡片申请访问',
              status: 'pending',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/account/access-requests/areq_42/decide')) {
        return new Response(
          JSON.stringify({
            request: { status: 'approved', grantedRole: 'editor', handledByName: '97' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/db/update')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const resolved = vi.fn()
    const revealed: unknown[] = []
    const onReveal = (e: Event) => revealed.push((e as CustomEvent).detail)
    window.addEventListener('biu:inspector-reveal', onReveal)

    const view = render(
      <NoticeApprovalModal noticeId="n-1" noticeTitle="权限申请" onClose={() => undefined} onResolved={resolved} />,
    )

    await waitFor(() => {
      expect(view.getByTestId('notice-approval-approve')).toBeTruthy()
    })
    expect(document.body.textContent).toContain('lulu')
    expect(document.body.textContent).toContain('个人页面')
    expect(view.getByTestId('notice-approval-role-manager')).toBeTruthy()
    expect(view.getByTestId('notice-approval-role-editor').getAttribute('aria-checked')).toBe('true')
    expect(view.getByTestId('notice-approval-role-commenter')).toBeTruthy()
    expect(view.getByTestId('notice-approval-role-viewer')).toBeTruthy()

    fireEvent.click(view.getByTestId('notice-approval-open-record'))
    expect(revealed).toEqual([{ collection: '/pages', recordId: 'p100', unique: true }])

    fireEvent.change(view.getByTestId('notice-approval-note'), { target: { value: '同意编辑' } })
    fireEvent.click(view.getByTestId('notice-approval-approve'))

    await waitFor(() => {
      expect(view.getByTestId('notice-approval-result').textContent).toContain('已同意申请（授予可编辑权限）')
    })
    const decideCall = calls.find((c) => c.url.includes('/decide'))
    expect(JSON.parse(decideCall?.body || '{}')).toEqual({
      decision: 'approve',
      grantedRole: 'editor',
      decisionNote: '同意编辑',
    })
    const readCall = calls.find((c) => c.url.includes('/api/db/update'))
    expect(JSON.parse(readCall?.body || '{}')).toEqual({
      path: '/notices/n-1',
      content: { read: true },
    })
    expect(resolved).toHaveBeenCalledTimes(1)

    window.removeEventListener('biu:inspector-reveal', onReveal)
  })

  test('rejects request and displays rejected status', async () => {
    const calls: Array<{ url: string; body?: string }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url.includes('/api/db/content')) {
        return new Response(
          JSON.stringify({
            value: {
              type: 'access-request',
              requestId: 'areq_99',
              collection: '/pages',
              recordId: 'p200',
              recordTitle: '机密页面',
              requesterId: 'acc-bob',
              requesterName: 'bob',
              requesterEmail: 'bob@example.com',
              requestedRole: 'editor',
              note: '',
              status: 'pending',
            },
          }),
          { status: 200 },
        )
      }
      if (url.includes('/decide')) {
        return new Response(JSON.stringify({ request: { status: 'rejected', handledByName: '97' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const view = render(<NoticeApprovalModal noticeId="n-2" onClose={() => undefined} />)
    await waitFor(() => {
      expect(view.getByTestId('notice-approval-reject')).toBeTruthy()
    })

    fireEvent.click(view.getByTestId('notice-approval-reject'))
    await waitFor(() => {
      expect(view.getByTestId('notice-approval-result').textContent).toContain('已拒绝该权限申请')
    })
    const decideCall = calls.find((c) => c.url.includes('/decide'))
    expect(JSON.parse(decideCall?.body || '{}')).toEqual({ decision: 'reject' })
  })

  test('marks notice read automatically when approval payload is missing or already resolved', async () => {
    const calls: Array<{ url: string; body?: string }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url.includes('/api/db/content')) {
        return new Response(JSON.stringify({ value: '' }), { status: 200 })
      }
      if (url.includes('/api/db/update')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const resolved = vi.fn()
    const view = render(<NoticeApprovalModal noticeId="n-res" onClose={() => undefined} onResolved={resolved} />)
    await waitFor(() => {
      expect(calls.some((c) => c.url.includes('/api/db/update'))).toBe(true)
    })
    expect(view.container).toBeTruthy()
    const readCall = calls.find((c) => c.url.includes('/api/db/update'))
    expect(JSON.parse(readCall?.body || '{}')).toEqual({
      path: '/notices/n-res',
      content: { read: true },
    })
    await waitFor(() => {
      expect(resolved).toHaveBeenCalledTimes(1)
    })
  })
})
