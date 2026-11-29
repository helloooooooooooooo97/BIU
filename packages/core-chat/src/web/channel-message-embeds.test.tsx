// @vitest-environment jsdom
import { afterEach, describe, expect, test } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { Context } from 'cordis'
import { SlotsService } from '@biu/web-slots'
import {
  CHANNEL_MESSAGE_EMBED_SLOT,
  ChannelMessageEmbeds,
  extractMessageEmbedPicks,
  type ChannelMessageEmbedProps,
} from './channel-message-embeds.tsx'

afterEach(() => {
  cleanup()
})

describe('extractMessageEmbedPicks', () => {
  test('extracts pick chips and pasted record URLs with deduplication', () => {
    const text = [
      '看看这个页面 <pick kind="page" id="p1" label="架构文档" path="/pages/p1" route="/database/pages/record/p1" />',
      '以及重复贴的链接 https://biu.example/database/pages/record/p1 。',
      '还有组件链接 /database/editor-blocks/record/%2Fpages%3A%3Ap1%3A%3Aaabb1122',
      '代码块里的不算：`https://biu.example/database/pages/record/ignored1`',
      '```txt\n/database/pages/record/ignored2\n```',
    ].join('\n')

    const picks = extractMessageEmbedPicks(text)
    expect(picks).toHaveLength(2)
    expect(picks[0]).toMatchObject({ kind: 'page', id: 'p1', path: '/pages/p1' })
    expect(picks[1]).toMatchObject({
      kind: 'block',
      id: '/pages::p1::aabb1122',
      path: '/editor-blocks//pages::p1::aabb1122',
    })
  })
})

describe('ChannelMessageEmbeds', () => {
  test('renders registered Cordis slot plugins and collapses beyond 3 embeds', () => {
    const ctx = new Context()
    const slots = new SlotsService(ctx)
    slots.fill('root', () => null, {
      key: 'test-host',
      children: { [CHANNEL_MESSAGE_EMBED_SLOT]: { kind: 'list' } },
    })

    function FakeCard({ pick, channelId }: ChannelMessageEmbedProps) {
      return (
        <div data-testid={`fake-embed-${pick.id}`} data-channel={channelId}>
          {pick.label}
        </div>
      )
    }

    slots.place(CHANNEL_MESSAGE_EMBED_SLOT, FakeCard as never, { key: 'fake-card', order: 10 })

    const text = [
      '<pick kind="page" id="p1" label="页面1" path="/pages/p1" route="/database/pages/record/p1" />',
      '<pick kind="page" id="p2" label="页面2" path="/pages/p2" route="/database/pages/record/p2" />',
      '<pick kind="page" id="p3" label="页面3" path="/pages/p3" route="/database/pages/record/p3" />',
      '<pick kind="page" id="p4" label="页面4" path="/pages/p4" route="/database/pages/record/p4" />',
    ].join(' ')

    const view = render(
      <ChannelMessageEmbeds slots={slots} text={text} channelId="ch-1" messageId="m-1" />,
    )

    expect(view.queryByTestId('fake-embed-p1')?.getAttribute('data-channel')).toBe('ch-1')
    expect(view.queryByTestId('fake-embed-p3')).toBeTruthy()
    expect(view.queryByTestId('fake-embed-p4')).toBeNull()

    const toggle = view.getByTestId('channel-msg-embeds-toggle-m-1')
    expect(toggle.textContent).toContain('展开其余 1 个引用预览')
    fireEvent.click(toggle)
    expect(view.queryByTestId('fake-embed-p4')).toBeTruthy()
  })
})
