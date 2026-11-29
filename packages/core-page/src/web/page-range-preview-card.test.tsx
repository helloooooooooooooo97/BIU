// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { invalidateChatPreviewCache, resolvePageRecordId } from './chat-preview-cards.tsx'
import { PageRangePreviewCard, resolvePageRangePick } from './page-range-preview-card.tsx'

const originalFetch = globalThis.fetch

beforeEach(() => {
  invalidateChatPreviewCache()
})

afterEach(() => {
  cleanup()
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

describe('resolvePageRangePick', () => {
  test('parses multi-row range pick and never collides with resolvePageRecordId', () => {
    const pick = {
      kind: 'pages',
      id: 'range-1',
      label: '页面 · 6 行 × 1 列',
      path: '/pages',
      route: '/database/pages',
      cells: [
        { path: '/pages/p1', id: 'p1', field: 'title', label: '标题', text: '页1' },
        { path: '/pages/p2', id: 'p2', field: 'title', label: '标题', text: '页2' },
      ],
    }
    expect(resolvePageRecordId(pick)).toBeNull()
    expect(resolvePageRangePick(pick)).toEqual({
      recordIds: ['p1', 'p2'],
      columns: [{ field: 'title', label: '标题' }],
      rowCount: 2,
      colCount: 1,
    })
  })
})

describe('PageRangePreviewCard', () => {
  test('renders compact list for 6x1 range, collapses beyond 5 rows, batch-grants manageable rows, and never leaks unauthorized snapshots', async () => {
    const accessBodies: Array<Record<string, unknown>> = []
    const requestBodies: Array<Record<string, unknown>> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/account/access-requests')) {
        requestBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ submitted: true }), { status: 200 })
      }
      if (url.includes('/api/account/access')) {
        accessBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.includes('/api/db/read?path=')) {
        const match = /%2Fpages%2F(p\d+)/.exec(url)
        const id = match?.[1] ?? ''
        // p5、p6 无权访问（404）
        if (id === 'p5' || id === 'p6') {
          return new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 })
        }
        return new Response(
          JSON.stringify({
            value: { id, title: `实时标题-${id}`, shareRole: '管理' },
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const pick = {
      kind: 'pages',
      id: 'range-6x1',
      label: '页面 · 6 行 × 1 列',
      path: '/pages',
      route: '/database/pages',
      cells: [
        { path: '/pages/p1', id: 'p1', field: 'title', label: '标题', text: '旧快照1' },
        { path: '/pages/p2', id: 'p2', field: 'title', label: '标题', text: '旧快照2' },
        { path: '/pages/p3', id: 'p3', field: 'title', label: '标题', text: '旧快照3' },
        { path: '/pages/p4', id: 'p4', field: 'title', label: '标题', text: '旧快照4' },
        { path: '/pages/p5', id: 'p5', field: 'title', label: '标题', text: '绝密标题5' },
        { path: '/pages/p6', id: 'p6', field: 'title', label: '标题', text: '绝密标题6' },
      ],
    }

    const view = render(
      <PageRangePreviewCard
        pick={pick}
        channelId="dm-1"
        isDm
        peerAccountId="acc-lulu"
        peerName="lulu"
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId('chat-page-range-list')).toBeTruthy()
    })

    // 不泄露任何无权行的 cells 快照文本
    expect(view.container.textContent).not.toContain('绝密标题5')
    expect(view.container.textContent).not.toContain('绝密标题6')
    expect(view.container.textContent).toContain('实时标题-p1')
    // 默认仅展示前 5 项，第 6 项折叠
    expect(view.queryByTestId('chat-page-range-row-locked-p5')).toBeTruthy()
    expect(view.queryByTestId('chat-page-range-row-locked-p6')).toBeNull()

    fireEvent.click(view.getByTestId('chat-page-range-expand-toggle'))
    expect(view.queryByTestId('chat-page-range-row-locked-p6')).toBeTruthy()

    // 一键批量授权 4 个可管理页面给 lulu
    fireEvent.click(view.getByTestId('chat-page-range-batch-grant'))
    fireEvent.click(document.body.querySelector('[data-testid="chat-page-range-grant-role-editor"]')!)
    await waitFor(() => {
      expect(view.container.textContent).toContain('已授权 4 项（可编辑），跳过 2 项')
    })
    expect(accessBodies).toHaveLength(4)
    expect(accessBodies[0]).toEqual({
      collection: '/pages',
      recordId: 'p1',
      role: 'editor',
      accountId: 'acc-lulu',
    })

    // 一键申请全部 2 个无权页面
    fireEvent.click(view.getByTestId('chat-page-range-batch-request'))
    await waitFor(() => {
      expect(view.getByTestId('chat-page-range-batch-req-done').textContent).toContain('已申请 2 项')
    })
    expect(requestBodies.map((b) => b.recordId)).toEqual(['p5', 'p6'])
  })

  test('renders live mini-table for multi-column range selection (2x2) using live record values', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('%2Fpages%2Fp1')) {
        return new Response(
          JSON.stringify({
            value: {
              id: 'p1',
              title: '架构文档',
              tag: { tags: ['t1'], values: { t1: { status: '已完成' } } },
            },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 })
    }) as typeof fetch

    const pick = {
      kind: 'pages',
      id: 'range-2x2',
      label: '页面 · 2 行 × 2 列',
      path: '/pages',
      route: '/database/pages',
      cells: [
        { path: '/pages/p1', id: 'p1', field: 'title', label: '标题', text: '旧名' },
        { path: '/pages/p1', id: 'p1', field: 'status', label: '状态', text: '旧状态' },
        { path: '/pages/p2', id: 'p2', field: 'title', label: '标题', text: '私密名' },
        { path: '/pages/p2', id: 'p2', field: 'status', label: '状态', text: '私密状态' },
      ],
    }

    const view = render(<PageRangePreviewCard pick={pick} channelId="ch-1" />)
    await waitFor(() => {
      expect(view.getByTestId('chat-page-range-table')).toBeTruthy()
    })
    expect(view.container.textContent).toContain('架构文档')
    expect(view.container.textContent).toContain('已完成')
    expect(view.container.textContent).not.toContain('旧状态')
    expect(view.container.textContent).not.toContain('私密名')
    expect(view.getByTestId('chat-page-range-row-locked-p2')).toBeTruthy()
  })
})
