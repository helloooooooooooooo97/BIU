import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ChannelMemberView } from '../shared/channel-types.ts'
import {
  bindChannelRealtime,
  getChannelStoreState,
  loadChannelDetail,
  resetChannelStore,
} from './channel-store.ts'
import { MessageReadReceipt, computeMessageReadState } from './message-read-receipt.tsx'

afterEach(() => {
  cleanup()
  resetChannelStore()
  vi.restoreAllMocks()
})

function human(id: string, name: string, lastReadSeq = 0): ChannelMemberView {
  return {
    channelId: 'ch-1',
    memberType: 'account',
    memberId: id,
    role: 'member',
    addedBy: 'alice',
    addedAt: 1,
    name,
    lastReadSeq,
  }
}

function agent(id: string, name: string): ChannelMemberView {
  return {
    channelId: 'ch-1',
    memberType: 'agent',
    memberId: id,
    role: 'member',
    addedBy: 'alice',
    addedAt: 1,
    name,
  }
}

test('computeMessageReadState counts only other human members and splits readers vs unreaders', () => {
  const members = [
    human('alice', 'Alice', 5),
    human('bob', 'Bob', 5),
    human('carol', 'Carol', 3),
    agent('agent-1', '小助手'),
  ]
  const atSeq4 = computeMessageReadState(4, 'alice', members)
  expect(atSeq4).toBeTruthy()
  expect(atSeq4!.total).toBe(2)
  expect(atSeq4!.readCount).toBe(1)
  expect(atSeq4!.allRead).toBe(false)
  expect(atSeq4!.readers.map((m) => m.memberId)).toEqual(['bob'])
  expect(atSeq4!.unreaders.map((m) => m.memberId)).toEqual(['carol'])

  const atSeq3 = computeMessageReadState(3, 'alice', members)
  expect(atSeq3!.allRead).toBe(true)
  expect(atSeq3!.readCount).toBe(2)

  // 只有自己和 Agent 时不显示已读统计
  expect(computeMessageReadState(1, 'alice', [human('alice', 'Alice', 1), agent('a1', 'Bot')])).toBeNull()
})

test('MessageReadReceipt renders progress label and toggles read/unread member popover', () => {
  const members = [
    human('alice', 'Alice', 5),
    human('bob', 'Bob', 5),
    human('carol', 'Carol', 2),
  ]
  const view = render(
    <MessageReadReceipt
      messageId="m-1"
      messageSeq={5}
      senderId="alice"
      channelKind="channel"
      members={members}
    />,
  )

  const trigger = view.getByTestId('channel-msg-read-m-1')
  expect(trigger.textContent).toContain('1/2 已读')

  fireEvent.click(trigger)
  const popover = view.getByTestId('channel-msg-read-popover-m-1')
  expect(popover.textContent).toContain('已读 (1)')
  expect(popover.textContent).toContain('未读 (1)')
  expect(popover.textContent).toContain('Bob')
  expect(popover.textContent).not.toContain('Carol')

  fireEvent.click(view.getByTestId('channel-msg-read-tab-unread-m-1'))
  expect(popover.textContent).toContain('Carol')
  expect(popover.textContent).not.toContain('Bob')
})

test('MessageReadReceipt shows DM labels (已读 / 未读) and 全部已读 in groups', () => {
  const dmUnread = render(
    <MessageReadReceipt
      messageId="dm-1"
      messageSeq={2}
      senderId="alice"
      channelKind="dm"
      members={[human('alice', 'Alice', 2), human('bob', 'Bob', 1)]}
    />,
  )
  expect(dmUnread.getByTestId('channel-msg-read-dm-1').textContent).toContain('未读')
  cleanup()

  const dmRead = render(
    <MessageReadReceipt
      messageId="dm-2"
      messageSeq={2}
      senderId="alice"
      channelKind="dm"
      members={[human('alice', 'Alice', 2), human('bob', 'Bob', 2)]}
    />,
  )
  expect(dmRead.getByTestId('channel-msg-read-dm-2').textContent).toContain('已读')
  cleanup()

  const groupAll = render(
    <MessageReadReceipt
      messageId="grp-1"
      messageSeq={2}
      senderId="alice"
      channelKind="channel"
      members={[human('alice', 'Alice', 2), human('bob', 'Bob', 2), human('carol', 'Carol', 3)]}
    />,
  )
  expect(groupAll.getByTestId('channel-msg-read-grp-1').textContent).toContain('全部已读')
})

test('channel/member-read realtime event advances member lastReadSeq without clearing viewer unreadCount', async () => {
  const handlers = new Map<string, (payload: unknown) => void>()
  const stop = bindChannelRealtime({
    onMessage(type, handler) {
      handlers.set(type, handler)
      return () => handlers.delete(type)
    },
  })

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/api/channels/ch-read')) {
      return new Response(
        JSON.stringify({
          channel: {
            id: 'ch-read',
            workspaceId: 'ws-1',
            kind: 'channel',
            dmKey: '',
            name: '研发群',
            topic: '',
            accessMode: 'private',
            createdBy: 'alice',
            createdAt: 1,
            updatedAt: 1,
            memberCount: 3,
            agentCount: 0,
            lastMessageAt: 1,
            lastMessageText: 'hi',
            unreadCount: 2,
            lastReadSeq: 1,
          },
          members: [human('alice', 'Alice', 1), human('bob', 'Bob', 0), human('carol', 'Carol', 0)],
          messages: [],
          activities: [],
          myAccountId: 'alice',
          canManageMembers: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({}), { status: 200 })
  })

  await loadChannelDetail('ch-read')
  act(() => {
    handlers.get('channel/member-read')?.({
      channelId: 'ch-read',
      accountId: 'bob',
      lastReadSeq: 5,
      name: 'Bob',
    })
  })

  const detail = getChannelStoreState().details['ch-read']!
  expect(detail.members.find((m) => m.memberId === 'bob')?.lastReadSeq).toBe(5)
  expect(detail.members.find((m) => m.memberId === 'carol')?.lastReadSeq).toBe(0)
  // Alice 自己的未读数不被 Bob 的已读回执清零
  expect(detail.channel.unreadCount).toBe(2)

  stop()
})
