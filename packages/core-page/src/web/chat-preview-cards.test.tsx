// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Context, Service } from 'cordis'
import * as slotsPlugin from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import type { DatabaseUi } from '@biu/type-file-system/ui'
import {
  CHAT_MESSAGE_EMBED_SLOT,
  PageBlockPreviewCard,
  PageRecordPreviewCard,
  extractMarkdownExcerpt,
  invalidateChatPreviewCache,
  resolveBlockRecordId,
  resolvePageRecordId,
} from './chat-preview-cards.tsx'
import * as pageUi from './index.ts'

const originalFetch = globalThis.fetch

beforeEach(() => {
  invalidateChatPreviewCache()
})

afterEach(() => {
  cleanup()
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

describe('resolvePageRecordId & resolveBlockRecordId', () => {
  test('distinguishes page records, block records, and ⌘L plugin block picks without overlap', () => {
    const pagePick = { kind: 'page', id: 'p001', label: '规划', path: '/pages/p001', route: '/database/pages/record/p001' }
    expect(resolvePageRecordId(pagePick)).toBe('p001')
    expect(resolveBlockRecordId(pagePick)).toBeNull()

    const blockPick = {
      kind: 'block',
      id: '/pages::p001::ab12cd34',
      label: '看板',
      path: '/editor-blocks//pages::p001::ab12cd34',
      route: '/database/editor-blocks/record/%2Fpages%3A%3Ap001%3A%3Aab12cd34',
    }
    expect(resolvePageRecordId(blockPick)).toBeNull()
    expect(resolveBlockRecordId(blockPick)).toBe('/pages::p001::ab12cd34')

    const pickedPluginBlock = {
      kind: 'plugin',
      id: 'ab12cd34',
      label: 'HTML 组件',
      path: '/pages/p001',
      route: '/database/pages/record/p001',
    }
    expect(resolvePageRecordId(pickedPluginBlock)).toBeNull()
    expect(resolveBlockRecordId(pickedPluginBlock)).toBe('/pages::p001::ab12cd34')

    const textSelectionPick = {
      kind: 'text',
      id: 'sel1',
      label: '选区',
      path: '/pages/p001',
      route: '/database/pages/record/p001',
    }
    expect(resolvePageRecordId(textSelectionPick)).toBeNull()
    expect(resolveBlockRecordId(textSelectionPick)).toBeNull()
  })

  test('extractMarkdownExcerpt strips fences and markdown syntax cleanly', () => {
    const md = '# 标题\n\n:::pageBlock {id="a1" kind="html"}\n<div>hi</div>\n:::\n\n这是一段 **加粗** 的说明。'
    expect(extractMarkdownExcerpt(md)).toBe('标题 [组件] 这是一段 加粗 的说明。')
  })
})

describe('PageRecordPreviewCard', () => {
  test('renders page metadata + excerpt, opens in inspector, and grants to channel', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url.includes('/api/db/read?path=%2Fpages%2Fp100')) {
        return new Response(
          JSON.stringify({
            value: {
              id: 'p100',
              title: 'Q4 架构设计',
              icon: '📐',
              tag: { tags: ['tag-1'], values: { 'tag-1': { 状态: '进行中', 优先级: 'P0' } } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/db/content?path=%2Fpages%2Fp100')) {
        return new Response(JSON.stringify({ value: '## 概述\n支持多租户插件化预览卡片。' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/account/access')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const revealed: unknown[] = []
    const onReveal = (e: Event) => revealed.push((e as CustomEvent).detail)
    window.addEventListener('biu:inspector-reveal', onReveal)

    const view = render(
      <PageRecordPreviewCard
        pick={{ kind: 'page', id: 'p100', label: 'Q4 架构设计', path: '/pages/p100', route: '/database/pages/record/p100' }}
        channelId="ch-9"
        messageId="m-1"
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-p100')).toBeTruthy()
    })
    expect(view.container.textContent).toContain('Q4 架构设计')
    expect(view.container.textContent).toContain('进行中')
    expect(view.container.textContent).toContain('支持多租户插件化预览卡片')

    fireEvent.click(view.getByTestId('chat-page-preview-open-p100'))
    expect(revealed).toEqual([{ collection: '/pages', recordId: 'p100', unique: true }])

    fireEvent.click(view.getByTestId('chat-page-preview-grant-p100'))
    await waitFor(() => {
      expect(view.container.textContent).toContain('已授权本聊天')
    })
    const grantCall = calls.find((c) => c.url.includes('/api/account/access'))
    expect(JSON.parse(grantCall?.body || '{}')).toMatchObject({
      collection: '/pages',
      recordId: 'p100',
      role: 'viewer',
      channelId: 'ch-9',
    })

    window.removeEventListener('biu:inspector-reveal', onReveal)
  })

  test('renders locked card on 403 without leaking content and submits access request', async () => {
    const posted: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/db/read')) {
        return new Response(JSON.stringify({ code: 'FORBIDDEN', error: 'permission denied' }), { status: 403 })
      }
      if (url.includes('/api/account/access-requests')) {
        posted.push(String(init?.body ?? ''))
        return new Response(JSON.stringify({ submitted: true }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const view = render(
      <PageRecordPreviewCard
        pick={{ kind: 'page', id: 'secret1', label: '机密标题', path: '/pages/secret1', route: '/database/pages/record/secret1' }}
        channelId="ch-1"
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-locked-secret1')).toBeTruthy()
    })
    expect(view.container.textContent).toContain('无权查看此页面')
    expect(view.container.textContent).not.toContain('机密标题')

    fireEvent.click(view.getByTestId('chat-page-preview-request-secret1'))
    await waitFor(() => {
      expect(view.container.textContent).toContain('已提交申请')
    })
    expect(JSON.parse(posted[0] || '{}')).toMatchObject({
      collection: '/pages',
      recordId: 'secret1',
      requestedRole: 'viewer',
    })
  })

  test('renders deleted tombstone on 404 and revives live on fsdb:change', async () => {
    let alive = false
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (!alive) {
        return new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 })
      }
      if (url.includes('/api/db/read')) {
        return new Response(JSON.stringify({ value: { id: 'p-del', title: '已恢复页面' } }), { status: 200 })
      }
      if (url.includes('/api/db/content')) {
        return new Response(JSON.stringify({ value: '恢复后的正文' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const view = render(
      <PageRecordPreviewCard
        pick={{ kind: 'page', id: 'p-del', label: '旧标题', path: '/pages/p-del', route: '/database/pages/record/p-del' }}
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-deleted-p-del')).toBeTruthy()
    })
    expect(view.container.textContent).toContain('页面已删除或移入回收站')
    expect(view.container.textContent).toContain('原引用：旧标题')

    alive = true
    window.dispatchEvent(new Event('fsdb:change'))
    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-p-del')).toBeTruthy()
    })
    expect(view.container.textContent).toContain('已恢复页面')
  })
})

describe('PageBlockPreviewCard', () => {
  test('renders accessible block with breadcrumb, read-only toggle, expand toggle, and inspector open', async () => {
    const id = '/pages::p150::aa11bb22'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/db/read')) {
        return new Response(
          JSON.stringify({
            value: {
              id,
              title: '发布进度看板',
              pageId: 'p150',
              pageTitle: '发布总览',
              blockId: 'aa11bb22',
              blockKind: 'html',
              plugin: 'page-html',
              data: { html: '<div>ok</div>' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/db/content')) {
        return new Response(JSON.stringify({ value: { html: '<div>ok</div>' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const revealed: unknown[] = []
    const onReveal = (e: Event) => revealed.push((e as CustomEvent).detail)
    window.addEventListener('biu:inspector-reveal', onReveal)

    const view = render(
      <PageBlockPreviewCard
        pick={{
          kind: 'block',
          id,
          label: '发布进度看板',
          path: `/editor-blocks/${id}`,
          route: `/database/editor-blocks/record/${encodeURIComponent(id)}`,
        }}
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId(`chat-block-preview-${id}`)).toBeTruthy()
    })
    expect(view.container.textContent).toContain('发布进度看板')
    expect(view.container.textContent).toContain('发布总览')

    const interactBtn = view.getByTestId(`chat-block-preview-interact-${id}`)
    expect(interactBtn.textContent).toContain('交互')
    fireEvent.click(interactBtn)
    expect(interactBtn.textContent).toContain('交互中')

    const expandBtn = view.getByTestId(`chat-block-preview-expand-${id}`)
    expect(expandBtn.textContent).toContain('展开')
    fireEvent.click(expandBtn)
    expect(expandBtn.textContent).toContain('收起')

    fireEvent.click(view.getByTestId(`chat-block-preview-open-${id}`))
    expect(revealed).toEqual([{ collection: '/editor-blocks', recordId: id, unique: true }])

    window.removeEventListener('biu:inspector-reveal', onReveal)
  })

  test('keeps rendering PageBlockStage across loading->ok when IntersectionObserver is active', async () => {
    const id = '/pages::p160::ee11ff22'
    const observed: Element[] = []
    class FakeIO {
      cb: IntersectionObserverCallback
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb
      }
      observe(el: Element) {
        observed.push(el)
        this.cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
      }
      unobserve() {}
      disconnect() {}
    }
    const origIO = globalThis.IntersectionObserver
    globalThis.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/db/read')) {
        return new Response(
          JSON.stringify({
            value: {
              id,
              title: '静态HTML',
              pageId: 'p160',
              pageTitle: '总结页',
              blockId: 'ee11ff22',
              blockKind: 'html',
              plugin: 'page-html',
              data: { html: '<p>live</p>' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/db/content')) {
        return new Response(JSON.stringify({ value: { html: '<p>live</p>' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    try {
      const view = render(
        <PageBlockPreviewCard
          pick={{
            kind: 'block',
            id,
            label: '静态HTML',
            path: `/editor-blocks/${id}`,
            route: `/database/editor-blocks/record/${encodeURIComponent(id)}`,
          }}
        />,
      )
      await waitFor(() => {
        expect(view.getByTestId(`chat-block-preview-${id}`)).toBeTruthy()
      })
      // 稳定外层容器不应因 loading -> ok 重新挂载或误判为滚出视口
      expect(observed.length).toBe(1)
      expect(view.container.textContent).not.toContain('组件滚出视口已暂停渲染')
      expect(view.container.querySelector('[data-testid="page-block-stage"]')).toBeTruthy()
    } finally {
      globalThis.IntersectionObserver = origIO
    }
  })

  test('treats synthetic missing block records without blockKind/data as deleted', async () => {
    const id = '/pages::p210::d4e38759'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('editor-blocks') && url.includes('/api/db/read')) {
        return new Response(
          JSON.stringify({
            value: { id, title: 'd4e38759', collection: '/pages', pageId: 'p210', blockId: 'd4e38759' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('editor-blocks') && url.includes('/api/db/content')) {
        return new Response(JSON.stringify({ value: '' }), { status: 200 })
      }
      if (url.includes('%2Fpages%2Fp210')) {
        return new Response(JSON.stringify({ value: { id: 'p210', title: '原画板页' } }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const view = render(
      <PageBlockPreviewCard
        pick={{
          kind: 'block',
          id,
          label: '画板',
          path: `/editor-blocks/${id}`,
          route: `/database/editor-blocks/record/${encodeURIComponent(id)}`,
        }}
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId(`chat-block-preview-deleted-${id}`)).toBeTruthy()
    })
    expect(view.container.textContent).toContain('该组件已从原页面移除')
    expect(view.container.textContent).toContain('原引用：画板')
  })

  test('skips /pages 404 probe when synthetic block carries sourcePageAlive and deduplicates fallback probes', async () => {
    const pageReads: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('%2Fpages%2F')) {
        pageReads.push(url)
        return new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 })
      }
      if (url.includes('p-known-dead') && url.includes('/api/db/read')) {
        return new Response(
          JSON.stringify({
            value: {
              id: '/pages::p-known-dead::b1',
              title: 'b1',
              collection: '/pages',
              pageId: 'p-known-dead',
              blockId: 'b1',
              sourcePageAlive: false,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('p-dedup-dead') && url.includes('/api/db/read')) {
        const blockId = url.includes('b2') ? 'b2' : 'b1'
        return new Response(
          JSON.stringify({
            value: {
              id: `/pages::p-dedup-dead::${blockId}`,
              title: blockId,
              collection: '/pages',
              pageId: 'p-dedup-dead',
              blockId,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ value: '' }), { status: 200 })
    }) as typeof fetch

    const view = render(
      <>
        <PageBlockPreviewCard
          pick={{
            kind: 'block',
            id: '/pages::p-known-dead::b1',
            label: '已删页块',
            path: '/editor-blocks//pages::p-known-dead::b1',
            route: '/database/editor-blocks/record/%2Fpages%3A%3Ap-known-dead%3A%3Ab1',
          }}
        />
        <PageBlockPreviewCard
          pick={{
            kind: 'block',
            id: '/pages::p-dedup-dead::b1',
            label: '旧块1',
            path: '/editor-blocks//pages::p-dedup-dead::b1',
            route: '/database/editor-blocks/record/%2Fpages%3A%3Ap-dedup-dead%3A%3Ab1',
          }}
        />
        <PageBlockPreviewCard
          pick={{
            kind: 'block',
            id: '/pages::p-dedup-dead::b2',
            label: '旧块2',
            path: '/editor-blocks//pages::p-dedup-dead::b2',
            route: '/database/editor-blocks/record/%2Fpages%3A%3Ap-dedup-dead%3A%3Ab2',
          }}
        />
      </>,
    )

    await waitFor(() => {
      expect(view.getByTestId('chat-block-preview-deleted-/pages::p-known-dead::b1')).toBeTruthy()
      expect(view.getByTestId('chat-block-preview-deleted-/pages::p-dedup-dead::b1')).toBeTruthy()
      expect(view.getByTestId('chat-block-preview-deleted-/pages::p-dedup-dead::b2')).toBeTruthy()
    })

    // 1. 服务端已携带 sourcePageAlive: false 时，绝不再请求 /pages/p-known-dead 触发 404
    expect(pageReads.filter((u) => u.includes('p-known-dead')).length).toBe(0)
    // 2. 多个块共用同一已删源页且无 sourcePageAlive 时，并发探活只发 1 次请求
    expect(pageReads.filter((u) => u.includes('p-dedup-dead')).length).toBe(1)

    // 3. 无关表（如 /tasks）的 fsdb:change 不应清空预览缓存重发 404
    window.dispatchEvent(new CustomEvent('fsdb:change', { detail: { scope: 'records', path: '/tasks' } }))
    await new Promise((r) => setTimeout(r, 30))
    expect(pageReads.filter((u) => u.includes('p-dedup-dead')).length).toBe(1)
  })

  test('renders deleted block with source page link when parent page still exists', async () => {
    const id = '/pages::p200::bb11cc22'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('editor-blocks')) {
        return new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 })
      }
      if (url.includes('%2Fpages%2Fp200')) {
        return new Response(JSON.stringify({ value: { id: 'p200', title: '源页面' } }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const revealed: unknown[] = []
    const onReveal = (e: Event) => revealed.push((e as CustomEvent).detail)
    window.addEventListener('biu:inspector-reveal', onReveal)

    const view = render(
      <PageBlockPreviewCard
        pick={{
          kind: 'block',
          id,
          label: '旧看板',
          path: `/editor-blocks/${id}`,
          route: `/database/editor-blocks/record/${encodeURIComponent(id)}`,
        }}
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId(`chat-block-preview-deleted-${id}`)).toBeTruthy()
    })
    expect(view.container.textContent).toContain('该组件已从原页面移除')
    fireEvent.click(view.getByTestId(`chat-block-preview-source-page-${id}`))
    expect(revealed).toEqual([{ collection: '/pages', recordId: 'p200', unique: true }])

    window.removeEventListener('biu:inspector-reveal', onReveal)
  })

  test('renders locked block on 403 and requests access to parent page', async () => {
    const id = '/pages::p300::cc22dd33'
    const posted: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/db/read')) {
        return new Response(JSON.stringify({ code: 'FORBIDDEN' }), { status: 403 })
      }
      if (url.includes('/api/account/access-requests')) {
        posted.push(String(init?.body ?? ''))
        return new Response(JSON.stringify({ submitted: true }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const view = render(
      <PageBlockPreviewCard
        pick={{
          kind: 'block',
          id,
          label: '私密组件',
          path: `/editor-blocks/${id}`,
          route: `/database/editor-blocks/record/${encodeURIComponent(id)}`,
        }}
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId(`chat-block-preview-locked-${id}`)).toBeTruthy()
    })
    expect(view.container.textContent).toContain('无权查看此组件')
    fireEvent.click(view.getByTestId(`chat-block-preview-request-${id}`))
    await waitFor(() => {
      expect(view.container.textContent).toContain('已提交申请')
    })
    expect(JSON.parse(posted[0] || '{}')).toMatchObject({
      collection: '/pages',
      recordId: 'p300',
      requestedRole: 'viewer',
    })
  })

  test('page-ui Cordis plugin registers page and block embed cards into slots', async () => {
    const ctx = new Context()
    class StubDatabaseUi extends Service implements Partial<DatabaseUi> {
      constructor(c: Context) {
        super(c, 'databaseUi')
      }
      decorate() {
        return { dispose() {} }
      }
      registerView() {
        return { dispose() {} }
      }
    }
    new StubDatabaseUi(ctx)
    await ctx.plugin(slotsPlugin)
    const slots = ctx.get('slots') as SlotsService
    slots.fill('root', () => null, {
      key: 'test-host',
      children: { [CHAT_MESSAGE_EMBED_SLOT]: { kind: 'list' } },
    })
    await ctx.plugin(pageUi)

    const entries = slots.list(CHAT_MESSAGE_EMBED_SLOT)
    expect(entries.map((e) => e.id)).toEqual(['page-record-preview', 'page-block-preview'])
  })
})
