/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { ChannelImageLightbox } from './channel-view-overlays.tsx'
import { ChannelStage } from './channel-view.tsx'
import { resetChannelStore } from './channel-store.ts'

beforeEach(() => {
  localStorage.clear()
  resetChannelStore()
  const rect = () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) })
  if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = (() => [rect()]) as unknown as Range['getClientRects']
    Range.prototype.getBoundingClientRect = rect as unknown as Range['getBoundingClientRect']
  }
  if (typeof Element !== 'undefined' && !Element.prototype.getClientRects) {
    Element.prototype.getClientRects = (() => [rect()]) as unknown as Element['getClientRects']
  }
  if (typeof Text !== 'undefined' && !(Text.prototype as unknown as { getClientRects?: unknown }).getClientRects) {
    ;(Text.prototype as unknown as { getClientRects: unknown }).getClientRects = () => [rect()]
  }
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function LocationProbe() {
  const loc = useLocation()
  return <div data-testid="loc-probe">{`${loc.pathname}${loc.search}`}</div>
}

test('ChannelImageLightbox renders role="dialog" via shared ImageLightbox and closes on Escape', () => {
  const onClose = vi.fn()
  render(<ChannelImageLightbox image={{ url: '/img/demo.png', name: 'demo.png' }} onClose={onClose} />)

  const dialog = screen.getByRole('dialog', { name: 'demo.png' })
  assert.equal(dialog.getAttribute('data-testid'), 'channel-image-lightbox')
  assert.ok(screen.getByText('下载原图'))

  fireEvent.keyDown(dialog, { key: 'Escape' })
  assert.equal(onClose.mock.calls.length, 1)
})

test('embedded ChannelStage renders real IM messages (with PickChip, not raw markdown), includes composer, and keeps thread state local', async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://test.local')
    if (url.pathname === '/api/channels/ch-space' && (!init?.method || init.method === 'GET')) {
      return new Response(
        JSON.stringify({
          myAccountId: 'acc-97',
          canManageMembers: true,
          channel: {
            id: 'ch-space',
            workspaceId: 'ws-1',
            kind: 'channel',
            dmKey: '',
            name: '空间群',
            topic: '',
            accessMode: 'workspace',
            createdBy: 'acc-97',
            createdAt: 1,
            updatedAt: 2,
            memberCount: 2,
            agentCount: 1,
            lastMessageAt: 2000,
            lastMessageText: 'hi',
          },
          members: [
            { id: 'm-1', channelId: 'ch-space', memberType: 'account', memberId: 'acc-97', name: '97', role: 'owner', createdAt: 1 },
          ],
          messages: [
            {
              id: 'msg-1',
              channelId: 'ch-space',
              seq: 1,
              senderType: 'account',
              senderId: 'acc-97',
              senderName: '97',
              text: '你好 <pick>{"kind":"block","id":"/pages/p1::b1","label":"1. Two Sum"}</pick>',
              mentions: [],
              attachments: [],
              reactions: [],
              createdAt: 1000,
              threadSummary: { replyCount: 1, lastReplyAt: 1500, participantCount: 1, participantNames: ['97'] },
            },
          ],
          activities: [],
          hasMoreMessages: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.pathname === '/api/channels/ch-space/threads/msg-1') {
      return new Response(
        JSON.stringify({
          root: {
            id: 'msg-1',
            channelId: 'ch-space',
            seq: 1,
            senderType: 'account',
            senderId: 'acc-97',
            senderName: '97',
            text: '你好',
            mentions: [],
            attachments: [],
            reactions: [],
            createdAt: 1000,
          },
          replies: [
            {
              id: 'msg-r1',
              channelId: 'ch-space',
              seq: 2,
              senderType: 'account',
              senderId: 'acc-97',
              senderName: '97',
              threadRootId: 'msg-1',
              text: '讨论串里的回复',
              mentions: [],
              attachments: [],
              reactions: [],
              createdAt: 1500,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.pathname === '/api/channels/ch-space/read') {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)

  const view = render(
    <MemoryRouter initialEntries={['/database/channels/record/ch-space']}>
      <LocationProbe />
      <ChannelStage channelId="ch-space" embed />
    </MemoryRouter>,
  )

  await waitFor(() => {
    assert.ok(view.getByTestId('channel-record-chat'))
    assert.ok(view.getByTestId('channel-messages'))
    assert.ok(view.getByText('1. Two Sum'))
    assert.ok(view.getByTestId('channel-record-composer'))
    assert.ok(view.container.querySelector('form.composer-pill'))
  })

  // 嵌入态不应重复渲染顶部主频道 header 或右侧悬浮头像轨
  assert.equal(view.queryByTestId('channel-title'), null)
  assert.equal(view.queryByTestId('channel-floating-rail'), null)
  // 嵌入态 ChatStage 必须走 embed 变体（避免 @layer utilities 的 overflow-y-auto/overscroll-contain 截留滚轮）
  const embedStage = view.container.querySelector('.chat-stage') as HTMLElement | null
  assert.ok(embedStage)
  assert.match(embedStage.className, /\bflex-none\b/)
  assert.match(embedStage.className, /\boverflow-visible\b/)
  assert.match(embedStage.className, /\boverscroll-auto\b/)
  assert.doesNotMatch(embedStage.className, /\bflex-1\b|\boverflow-y-auto\b|\boverscroll-contain\b/)
  // 原文中的 <pick> JSON 不应作为纯文本裸露
  assert.doesNotMatch(view.getByTestId('channel-messages').textContent ?? '', /<pick>/)

  // 点击讨论串时应保持在本地状态，不污染记录详情 URL 的 searchParams
  const threadBtn = view.getByTestId('channel-thread-bar-msg-1')
  fireEvent.click(threadBtn)
  await waitFor(() => {
    assert.ok(view.getByText('讨论串里的回复'))
    assert.ok(view.getByTestId('channel-breadcrumb-parent'))
  })
  assert.equal(view.getByTestId('loc-probe').textContent, '/database/channels/record/ch-space')
})

test('embedded ChannelStage lazily mounts recent messages, reveals older on demand, and auto-scrolls outer scroller to bottom', async () => {
  const manyMessages = Array.from({ length: 16 }, (_, i) => ({
    id: `m-${i + 1}`,
    channelId: 'ch-many',
    seq: i + 1,
    senderType: 'account' as const,
    senderId: 'acc-97',
    senderName: '97',
    text: `频道消息-${i + 1}`,
    mentions: [],
    attachments: [],
    reactions: [],
    createdAt: 1000 + i * 100,
  }))
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/channels/ch-many' && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            myAccountId: 'acc-97',
            canManageMembers: true,
            channel: {
              id: 'ch-many',
              workspaceId: 'ws-1',
              kind: 'channel',
              dmKey: '',
              name: '长聊天频道',
              topic: '',
              accessMode: 'workspace',
              createdBy: 'acc-97',
              createdAt: 1,
              updatedAt: 2,
              memberCount: 1,
              agentCount: 0,
              lastMessageAt: 3000,
              lastMessageText: '频道消息-16',
            },
            members: [
              { id: 'm-1', channelId: 'ch-many', memberType: 'account', memberId: 'acc-97', name: '97', role: 'owner', createdAt: 1 },
            ],
            messages: manyMessages,
            activities: [],
            hasMoreMessages: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true, members: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )

  const view = render(
    <MemoryRouter initialEntries={['/database/channels/record/ch-many']}>
      <div className="fsdb-right-body" data-testid="channel-embed-scroller">
        <ChannelStage channelId="ch-many" embed />
      </div>
    </MemoryRouter>,
  )

  const scroller = view.getByTestId('channel-embed-scroller')
  Object.defineProperty(scroller, 'scrollHeight', { value: 1800, configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true })

  // 首屏仅挂载最近 12 条（5..16），更早的 1..4 暂不挂载
  await waitFor(() => {
    assert.ok(view.getByText('频道消息-16'))
    assert.ok(view.getByText('频道消息-5'))
    assert.ok(view.getByTestId('channel-load-older'))
  })
  assert.equal(view.queryByText('频道消息-1'), null)
  assert.equal(scroller.scrollTop, 1800)

  // 点击加载更早消息后才展开 1..4
  fireEvent.click(view.getByTestId('channel-load-older'))
  await waitFor(() => {
    assert.ok(view.getByText('频道消息-1'))
  })
})
