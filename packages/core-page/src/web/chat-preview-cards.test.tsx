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
  extractPageSummaryMeta,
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

  test('extractMarkdownExcerpt and extractPageSummaryMeta strip fences and internal system fields', () => {
    const md = '# 标题\n\n:::pageBlock {id="a1" kind="html"}\n<div>hi</div>\n:::\n\n这是一段 **加粗** 的说明。'
    expect(extractMarkdownExcerpt(md)).toBe('标题 [组件] 这是一段 加粗 的说明。')

    const meta = extractPageSummaryMeta({
      id: 'p1',
      title: '个人页面',
      emoji: '🚀',
      dependsOn: ['p0'],
      views: '[]',
      propViews: '[]',
      parentId: 'gvpjwircvxx1',
      shareScope: '私人',
      shareRole: '管理',
      tag: { tags: ['tag-1'], values: { 'tag-1': { 状态: '进行中' } } },
    })
    expect(meta.props.map((p) => p.key)).toEqual(['状态'])
  })
})

describe('PageRecordPreviewCard', () => {
  test('renders page metadata + excerpt, opens in inspector, and grants to group channel via role menu', async () => {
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
              parentId: 'parent_xyz',
              shareScope: '私人',
              shareRole: '管理',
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
        isDm={false}
        messageId="m-1"
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-p100')).toBeTruthy()
    })
    expect(view.container.textContent).toContain('Q4 架构设计')
    expect(view.container.textContent).toContain('进行中')
    expect(view.container.textContent).not.toContain('parent_xyz')
    expect(view.container.textContent).toContain('支持多租户插件化预览卡片')

    fireEvent.click(view.getByTestId('chat-page-preview-open-p100'))
    expect(revealed).toEqual([{ collection: '/pages', recordId: 'p100', unique: true }])

    fireEvent.click(view.getByTestId('chat-page-preview-grant-p100'))
    const menu = document.body.querySelector('[data-testid="chat-page-preview-grant-menu-p100"]') as HTMLElement | null
    expect(menu).toBeTruthy()
    expect(menu?.style.position).toBe('fixed')
    expect(view.container.contains(menu)).toBe(false)
    fireEvent.click(menu!.querySelector('[data-testid="chat-page-preview-grant-role-viewer-p100"]')!)
    await waitFor(() => {
      expect(view.container.textContent).toContain('已授权给本群（可查看）')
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

  test('in DM grants directly to peer accountId instead of channelId and surfaces grant errors', async () => {
    const posted: string[] = []
    let failOnce = true
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/db/read?path=%2Fpages%2Fp200')) {
        return new Response(
          JSON.stringify({ value: { id: 'p200', title: '个人页面', shareScope: '私人', shareRole: '管理' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/db/content?path=%2Fpages%2Fp200')) {
        return new Response(JSON.stringify({ value: '私密笔记' }), { status: 200 })
      }
      if (url.includes('/api/account/access')) {
        posted.push(String(init?.body ?? ''))
        if (failOnce) {
          failOnce = false
          return new Response(JSON.stringify({ error: '对方不是当前空间的成员' }), { status: 409 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const view = render(
      <PageRecordPreviewCard
        pick={{ kind: 'page', id: 'p200', label: '个人页面', path: '/pages/p200', route: '/database/pages/record/p200' }}
        channelId="dm-1"
        isDm
        peerAccountId="acc-lulu"
        peerName="lulu"
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-grant-p200').textContent).toContain('授权给lulu')
    })

    // 首次失败必须明确展示错误，绝不静默吞错或藏按钮
    fireEvent.click(view.getByTestId('chat-page-preview-grant-p200'))
    fireEvent.click(document.body.querySelector('[data-testid="chat-page-preview-grant-role-editor-p200"]')!)
    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-grant-error-p200').textContent).toContain('对方不是当前空间的成员')
    })

    // 重试成功发送 accountId（而非 channelId）
    fireEvent.click(view.getByTestId('chat-page-preview-grant-p200'))
    fireEvent.click(document.body.querySelector('[data-testid="chat-page-preview-grant-role-editor-p200"]')!)
    await waitFor(() => {
      expect(view.container.textContent).toContain('已授权给lulu（可编辑）')
    })
    const payload = JSON.parse(posted[1] || '{}')
    expect(payload).toEqual({
      collection: '/pages',
      recordId: 'p200',
      role: 'editor',
      accountId: 'acc-lulu',
    })
  })

  test('in DM falls back to workspace-members email when older backend rejects accountId with 邮箱不能为空', async () => {
    const accessBodies: Array<Record<string, unknown>> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/db/read?path=%2Fpages%2Fp205')) {
        return new Response(
          JSON.stringify({ value: { id: 'p205', title: '分享测试', shareScope: '共享', shareRole: '管理' } }),
          { status: 200 },
        )
      }
      if (url.includes('/api/db/content?path=%2Fpages%2Fp205')) {
        return new Response(JSON.stringify({ value: '正文' }), { status: 200 })
      }
      if (url.includes('/api/db/read?path=%2Fworkspace-members%2Facc-lulu')) {
        return new Response(
          JSON.stringify({ value: { id: 'acc-lulu', email: 'lulu@example.com', membershipKind: 'member' } }),
          { status: 200 },
        )
      }
      if (url.includes('/api/account/access')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        accessBodies.push(body)
        if (!body.email) {
          return new Response(JSON.stringify({ error: '邮箱不能为空' }), { status: 400 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const view = render(
      <PageRecordPreviewCard
        pick={{ kind: 'page', id: 'p205', label: '分享测试', path: '/pages/p205', route: '/database/pages/record/p205' }}
        channelId="dm-1"
        isDm
        peerAccountId="acc-lulu"
        peerName="lulu"
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-grant-p205')).toBeTruthy()
    })
    fireEvent.click(view.getByTestId('chat-page-preview-grant-p205'))
    fireEvent.click(document.body.querySelector('[data-testid="chat-page-preview-grant-role-editor-p205"]')!)

    await waitFor(() => {
      expect(view.container.textContent).toContain('已授权给lulu（可编辑）')
    })
    expect(accessBodies).toHaveLength(2)
    expect(accessBodies[1]).toEqual({
      collection: '/pages',
      recordId: 'p205',
      role: 'editor',
      email: 'lulu@example.com',
      collaboratorKind: 'internal',
    })
  })

  test('hides grant button when viewer only has non-manager shareRole', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/db/read')) {
        return new Response(
          JSON.stringify({ value: { id: 'p-ro', title: '只读文档', shareScope: '空间', shareRole: '查看' } }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ value: '' }), { status: 200 })
    }) as typeof fetch

    const view = render(
      <PageRecordPreviewCard
        pick={{ kind: 'page', id: 'p-ro', label: '只读文档', path: '/pages/p-ro', route: '/database/pages/record/p-ro' }}
        channelId="ch-1"
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-p-ro')).toBeTruthy()
    })
    expect(view.queryByTestId('chat-page-preview-grant-p-ro')).toBeNull()
  })

  test('distinguishes forbidden (with access request) vs deleted (without access request) via /api/db/preview-status', async () => {
    let granted = false
    const posted: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/account/access-requests')) {
        posted.push(String(init?.body ?? ''))
        return new Response(JSON.stringify({ submitted: true }), { status: 200 })
      }
      if (url.includes('/api/db/preview-status') && url.includes('deleted1')) {
        return new Response(JSON.stringify({ status: 'deleted' }), { status: 200 })
      }
      if (url.includes('/api/db/preview-status') && url.includes('secret1')) {
        return new Response(JSON.stringify({ status: 'forbidden', canRequest: true }), { status: 200 })
      }
      if (!granted) {
        return new Response(JSON.stringify({ code: 'NOT_FOUND', error: 'not found' }), { status: 404 })
      }
      if (url.includes('/api/db/read')) {
        return new Response(JSON.stringify({ value: { id: 'secret1', title: '机密页面' } }), { status: 200 })
      }
      if (url.includes('/api/db/content')) {
        return new Response(JSON.stringify({ value: '授权后可见正文' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const view = render(
      <>
        <PageRecordPreviewCard
          pick={{ kind: 'page', id: 'secret1', label: '机密标题', path: '/pages/secret1', route: '/database/pages/record/secret1' }}
          channelId="ch-1"
        />
        <PageRecordPreviewCard
          pick={{ kind: 'page', id: 'deleted1', label: '旧页', path: '/pages/deleted1', route: '/database/pages/record/deleted1' }}
          channelId="ch-1"
        />
      </>,
    )

    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-locked-secret1')).toBeTruthy()
      expect(view.getByTestId('chat-page-preview-deleted-deleted1')).toBeTruthy()
    })
    expect(view.getByTestId('chat-page-preview-locked-secret1').textContent).toContain('无权查看此页面')
    expect(view.getByTestId('chat-page-preview-locked-secret1').textContent).not.toContain('机密标题')
    expect(view.getByTestId('chat-page-preview-deleted-deleted1').textContent).toContain('页面已删除或移入回收站')
    expect(view.queryByTestId('chat-page-preview-request-deleted1')).toBeNull()

    fireEvent.click(view.getByTestId('chat-page-preview-request-secret1'))
    await waitFor(() => {
      expect(view.container.textContent).toContain('已提交申请')
    })
    expect(JSON.parse(posted[0] || '{}')).toMatchObject({
      collection: '/pages',
      recordId: 'secret1',
      requestedRole: 'editor',
    })

    // 授权后收到 fsdb:change 自动刷新并亮起
    granted = true
    window.dispatchEvent(new Event('fsdb:change'))
    await waitFor(() => {
      expect(view.getByTestId('chat-page-preview-secret1')).toBeTruthy()
    })
    expect(view.container.textContent).toContain('机密页面')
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
      expect(observed.length).toBe(1)
      expect(view.container.textContent).not.toContain('组件滚出视口已暂停渲染')
      expect(view.container.querySelector('[data-testid="page-block-stage"]')).toBeTruthy()
    } finally {
      globalThis.IntersectionObserver = origIO
    }
  })

  test('renders removed block with source page link when viewer CAN read parent page', async () => {
    const id = '/pages::p200::bb11cc22'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('editor-blocks') && url.includes('/api/db/read')) {
        return new Response(
          JSON.stringify({
            value: { id, title: 'bb11cc22', collection: '/pages', pageId: 'p200', blockId: 'bb11cc22' },
          }),
          { status: 200 },
        )
      }
      if (url.includes('editor-blocks') && url.includes('/api/db/content')) {
        return new Response(JSON.stringify({ value: '' }), { status: 200 })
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

  test('renders exact forbidden block vs deleted block and self-heals on already-authorized error', async () => {
    const id = '/pages::p300::cc22dd33'
    const deletedId = '/pages::p301::dd33ee44'
    const posted: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/account/access-requests')) {
        posted.push(String(init?.body ?? ''))
        return new Response(JSON.stringify({ submitted: true }), { status: 200 })
      }
      if (url.includes('/api/db/preview-status') && url.includes('p301')) {
        return new Response(JSON.stringify({ status: 'deleted', sourcePageStatus: 'deleted' }), { status: 200 })
      }
      if (url.includes('/api/db/preview-status') && url.includes('p300')) {
        return new Response(JSON.stringify({ status: 'forbidden', canRequest: true, sourcePageStatus: 'forbidden' }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 })
    }) as typeof fetch

    const view = render(
      <>
        <PageBlockPreviewCard
          pick={{
            kind: 'block',
            id,
            label: '私密组件',
            path: `/editor-blocks/${id}`,
            route: `/database/editor-blocks/record/${encodeURIComponent(id)}`,
          }}
        />
        <PageBlockPreviewCard
          pick={{
            kind: 'block',
            id: deletedId,
            label: '已删组件',
            path: `/editor-blocks/${deletedId}`,
            route: `/database/editor-blocks/record/${encodeURIComponent(deletedId)}`,
          }}
        />
      </>,
    )

    await waitFor(() => {
      expect(view.getByTestId(`chat-block-preview-locked-${id}`)).toBeTruthy()
      expect(view.getByTestId(`chat-block-preview-deleted-${deletedId}`)).toBeTruthy()
    })
    expect(view.getByTestId(`chat-block-preview-locked-${id}`).textContent).toContain('无权查看此组件')
    expect(view.getByTestId(`chat-block-preview-deleted-${deletedId}`).textContent).toContain('原页面或组件已删除')
    expect(view.queryByTestId(`chat-block-preview-request-${deletedId}`)).toBeNull()
    fireEvent.click(view.getByTestId(`chat-block-preview-request-${id}`))
    await waitFor(() => {
      expect(view.container.textContent).toContain('已提交申请')
    })
    expect(JSON.parse(posted[0] || '{}')).toMatchObject({
      collection: '/pages',
      recordId: 'p300',
      requestedRole: 'editor',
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
    expect(entries.map((e) => e.id)).toEqual(['page-record-preview', 'page-range-preview', 'page-block-preview'])
  })
})
