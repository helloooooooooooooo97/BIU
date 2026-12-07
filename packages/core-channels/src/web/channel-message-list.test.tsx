/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { computeChannelMessageMeta, CHANNEL_VIRTUAL_THRESHOLD } from './channel-message-list.tsx'
import type { ChannelMessageView } from '../shared/channel-types.ts'

function makeMsg(seq: number, dayOffset: number, senderId = 'u2'): ChannelMessageView {
  return {
    id: `m-${seq}`,
    channelId: 'ch1',
    seq,
    senderId,
    senderType: 'account',
    senderName: senderId === 'u1' ? 'Me' : 'Alice',
    text: `Message #${seq}`,
    mentions: [],
    replyToId: '',
    traceId: '',
    ephemeralTo: '',
    createdAt: 1_700_000_000_000 + dayOffset * 86_400_000 + seq * 1000,
  }
}

test('computeChannelMessageMeta precomputes day dividers and single unread divider accurately for virtualized random access', () => {
  const msgs: ChannelMessageView[] = [
    makeMsg(1, 0, 'u2'),
    makeMsg(2, 0, 'u1'),
    makeMsg(3, 1, 'u1'), // own message after unreadDividerSeq=1 should NOT trigger unread divider
    makeMsg(4, 1, 'u2'), // first message from other user after seq=1 -> triggers unread divider
    makeMsg(5, 1, 'u2'), // subsequent message -> no second unread divider
    makeMsg(6, 2, 'u2'),
  ]
  const meta = computeChannelMessageMeta(
    msgs,
    1,
    'u1',
    (ts) => new Date(ts).toISOString().slice(0, 10),
    (ts) => `Day ${new Date(ts).toISOString().slice(0, 10)}`,
  )
  assert.equal(meta.length, 6)
  assert.equal(meta[0]?.showDayDivider, true)
  assert.equal(meta[1]?.showDayDivider, false)
  assert.equal(meta[2]?.showDayDivider, true)
  assert.equal(meta[2]?.showUnreadDivider, false)
  assert.equal(meta[3]?.showUnreadDivider, true)
  assert.equal(meta[4]?.showUnreadDivider, false)
  assert.equal(meta[5]?.showDayDivider, true)
  assert.ok(CHANNEL_VIRTUAL_THRESHOLD >= 40)
})
