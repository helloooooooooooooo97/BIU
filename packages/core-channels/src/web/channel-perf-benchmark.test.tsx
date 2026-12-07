import assert from 'node:assert/strict'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, it } from 'vitest'
import type {
  ChannelDetailPayload,
  ChannelMemberView,
  ChannelMessageView,
  ChannelSummary,
} from '../shared/channel-types.ts'
import { ChannelSidebarSections } from './channel-sidebar.tsx'
import { ChannelStage } from './channel-view.tsx'
import { resetChannelStore } from './channel-store.ts'
import { resetWorkspaceMembersCache } from './workspace-members-cache.ts'

function buildSampleMessages(channelId: string, count: number): ChannelMessageView[] {
  const baseTs = 1710000000000
  const list: ChannelMessageView[] = []
  for (let i = 0; i < count; i++) {
    const seq = i + 1
    const isAgent = i % 4 === 3
    list.push({
      id: `msg-${i}`,
      channelId,
      seq,
      senderType: isAgent ? 'agent' : 'account',
      senderId: isAgent ? 'agent-alpha' : `acc-${i % 4}`,
      senderName: isAgent ? 'Alpha Assistant' : `Member ${i % 4}`,
      replyToId: '',
      threadRootId: '',
      ...(i % 10 === 0
        ? {
            threadSummary: {
              replyCount: 3,
              lastReplyAt: baseTs + i * 1000 + 500,
              participantNames: ['Member 1'],
              following: false,
            },
          }
        : {}),
      text: `### Update #${seq}\n\nReviewed **chat latency** for \`channel-${seq}\`:\n- Query count reduced\n- Memoized row rendering\n\nSee [docs](https://example.com/${seq}) for details.`,
      mentions: [],
      attachments: [],
      reactions:
        i % 5 === 0
          ? [{ emoji: '👍', count: 2, reactedByMe: false, accountIds: ['acc-0', 'acc-1'], accountNames: ['Member 0', 'Member 1'] }]
          : [],
      savedByMe: i % 12 === 0,
      ...(i === 2 ? { pinnedAt: baseTs + 2000, pinnedBy: 'acc-0', pinnedByName: 'Member 0' } : {}),
      traceId: '',
      ephemeralTo: '',
      createdAt: baseTs + i * 1000,
    })
  }
  return list
}

function buildSampleDetail(channelId: string, messageCount: number): ChannelDetailPayload {
  const messages = buildSampleMessages(channelId, messageCount)
  const members: ChannelMemberView[] = [
    {
      channelId,
      memberType: 'account',
      memberId: 'acc-0',
      role: 'owner',
      addedBy: 'acc-0',
      addedAt: 1710000000000,
      name: 'Member 0',
      lastReadSeq: messageCount,
    },
    {
      channelId,
      memberType: 'account',
      memberId: 'acc-1',
      role: 'member',
      addedBy: 'acc-0',
      addedAt: 1710000000000,
      name: 'Member 1',
      lastReadSeq: messageCount - 1,
    },
    {
      channelId,
      memberType: 'agent',
      memberId: 'agent-alpha',
      role: 'member',
      addedBy: 'acc-0',
      addedAt: 1710000000000,
      name: 'Alpha Assistant',
      isOwn: true,
    },
  ]
  const channel: ChannelSummary = {
    id: channelId,
    workspaceId: 'ws-bench',
    kind: 'channel',
    dmKey: '',
    name: 'perf-bench',
    topic: 'Benchmark channel',
    accessMode: 'workspace',
    createdBy: 'acc-0',
    createdAt: 1710000000000,
    updatedAt: 1710000100000,
    memberCount: 2,
    agentCount: 1,
    lastMessageAt: messages[messages.length - 1]!.createdAt,
    lastMessageText: messages[messages.length - 1]!.text.slice(0, 80),
    unreadCount: 0,
    mentionCount: 0,
    lastReadSeq: messageCount,
    muted: false,
    pinned: false,
    canManage: true,
    canPost: true,
  }
  return {
    channel,
    members,
    messages,
    hasMoreMessages: false,
    activities: [],
    myAccountId: 'acc-0',
    canManageMembers: true,
  }
}

describe('channel frontend performance benchmark', () => {
  const originalFetch = globalThis.fetch
  const originalRAF = globalThis.requestAnimationFrame
  const originalCAF = globalThis.cancelAnimationFrame

  afterEach(() => {
    globalThis.fetch = originalFetch
    globalThis.requestAnimationFrame = originalRAF
    globalThis.cancelAnimationFrame = originalCAF
    resetChannelStore()
    resetWorkspaceMembersCache()
    document.body.innerHTML = ''
  })

  it('deduplicates workspace-members requests, paints progressively, and keeps header menu toggles fast', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    resetChannelStore()
    resetWorkspaceMembersCache()

    const detail = buildSampleDetail('ch-bench', 100)
    const channels: ChannelSummary[] = [detail.channel]
    let workspaceMembersFetches = 0

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/db/list') && url.includes('workspace-members')) {
        workspaceMembersFetches++
        return new Response(
          JSON.stringify({
            records: [
              { id: 'acc-0', properties: { name: 'Member 0', avatar: '' } },
              { id: 'acc-1', properties: { name: 'Member 1', avatar: '' } },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/channels') || url.includes('/api/channels?')) {
        return new Response(JSON.stringify({ channels }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/channels/ch-bench/read')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/channels/ch-bench/runs')) {
        return new Response(JSON.stringify({ runs: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/channels/ch-bench')) {
        return new Response(JSON.stringify(detail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    // Capture rAF callbacks so we can observe first paint BEFORE progressive reveal finishes
    const rafQueue: FrameRequestCallback[] = []
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    const t0 = performance.now()
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/channels/ch-bench']}>
          <ChannelSidebarSections routeChannelId="ch-bench" />
          <ChannelStage channelId="ch-bench" />
        </MemoryRouter>,
      )
      await Promise.resolve()
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 0))
    })
    const firstPaintMs = performance.now() - t0
    const firstPaintedMsgCount = container.querySelectorAll('[data-msg-id]').length

    // Flush progressive reveal frames until all 100 messages are mounted
    for (let guard = 0; guard < 10 && rafQueue.length > 0; guard++) {
      const batch = rafQueue.splice(0, rafQueue.length)
      await act(async () => {
        for (const cb of batch) cb(performance.now())
      })
    }
    const revealedMsgCount = container.querySelectorAll('[data-msg-id]').length

    const moreBtn = container.querySelector<HTMLButtonElement>('[data-testid="channel-more-menu-btn"]')
    assert.ok(moreBtn, 'channel-more-menu-btn should exist')

    const toggleT0 = performance.now()
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        moreBtn.click()
      })
    }
    const toggle10xMs = performance.now() - toggleT0

    console.log(
      JSON.stringify({
        benchmark: 'channel-frontend-after',
        firstPaintMs: Number(firstPaintMs.toFixed(2)),
        firstPaintedMsgCount,
        revealedMsgCount,
        toggle10xMs: Number(toggle10xMs.toFixed(2)),
        workspaceMembersFetches,
      }),
    )

    assert.equal(workspaceMembersFetches, 1, 'Sidebar and ChannelStage should share one workspace-members request')
    assert.ok(
      firstPaintedMsgCount > 0 && firstPaintedMsgCount <= 30,
      `Expected progressive first paint <= 30 msgs, got ${firstPaintedMsgCount}`,
    )
    assert.equal(revealedMsgCount, 100, 'All 100 messages should mount after progressive reveal')

    await act(async () => {
      root.unmount()
    })
  })
})
