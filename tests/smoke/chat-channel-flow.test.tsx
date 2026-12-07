/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { ChannelDetailPayload } from '../../packages/core-channels/src/shared/channel-types.ts'
import { ChannelStage } from '../../packages/core-channels/src/web/channel-view.tsx'
import { resetChannelStore } from '../../packages/core-channels/src/web/channel-store.ts'
import { EmbeddedChatComposer } from '../../packages/core-chat/src/web/composer.tsx'
import type { ChatComposerTarget } from '../../packages/core-chat/src/web/composer-helpers.ts'
import {
  cleanupSmokeDom,
  createSmokeRuntimeGuard,
  installFetchMock,
  installJsdomPolyfills,
  jsonResponse,
  renderSmoke,
  type SmokeFetchMock,
  type SmokeRuntimeGuard,
} from './smoke-helpers.ts'

const CHANNEL_ID = 'ch-smoke-general'

function makeChannelDetail(): ChannelDetailPayload {
  const now = 1_735_000_000_000
  return {
    channel: {
      id: CHANNEL_ID,
      workspaceId: 'ws-smoke',
      kind: 'channel',
      dmKey: '',
      name: 'Smoke Engineering',
      topic: 'Release coordination & smoke testing',
      accessMode: 'workspace',
      shareScope: 'workspace',
      createdBy: 'acct-alice',
      createdAt: now - 3_600_000,
      updatedAt: now,
      memberCount: 2,
      agentCount: 1,
      lastMessageAt: now - 1_000,
      lastMessageText: 'Smoke checks look green!',
      unreadCount: 0,
      lastReadSeq: 2,
      canManage: true,
      canPost: true,
    },
    members: [
      {
        channelId: CHANNEL_ID,
        memberType: 'account',
        memberId: 'acct-alice',
        role: 'owner',
        addedBy: 'acct-alice',
        addedAt: now - 3_600_000,
        name: 'Alice',
        lastReadSeq: 2,
      },
      {
        channelId: CHANNEL_ID,
        memberType: 'agent',
        memberId: 'agent-ops',
        role: 'member',
        addedBy: 'acct-alice',
        addedAt: now - 3_500_000,
        name: 'OpsBot',
        model: 'gpt-4o',
        contextMode: 'summary',
      },
    ],
    messages: [
      {
        id: 'msg-1',
        channelId: CHANNEL_ID,
        seq: 1,
        senderType: 'account',
        senderId: 'acct-alice',
        senderName: 'Alice',
        replyToId: '',
        text: 'Welcome to Smoke Engineering channel!',
        mentions: [],
        attachments: [],
        traceId: '',
        ephemeralTo: '',
        createdAt: now - 60_000,
      },
      {
        id: 'msg-2',
        channelId: CHANNEL_ID,
        seq: 2,
        senderType: 'agent',
        senderId: 'agent-ops',
        senderName: 'OpsBot',
        replyToId: '',
        text: 'Smoke checks look green!',
        mentions: [],
        attachments: [],
        traceId: '',
        ephemeralTo: '',
        createdAt: now - 1_000,
      },
    ],
    activities: [],
    hasMoreMessages: false,
    myAccountId: 'acct-alice',
    canManageMembers: true,
  }
}

describe('Chat Composer & ChannelView end-to-end smoke flow', () => {
  let guard: SmokeRuntimeGuard
  let fetchMock: SmokeFetchMock

  beforeEach(() => {
    installJsdomPolyfills()
    resetChannelStore()
    guard = createSmokeRuntimeGuard()
    const detail = makeChannelDetail()
    fetchMock = installFetchMock((req) => {
      if (req.pathname === `/api/channels/${CHANNEL_ID}` && req.method === 'GET') {
        return jsonResponse(detail)
      }
      if (req.pathname === `/api/channels/${CHANNEL_ID}/read` && req.method === 'POST') {
        return jsonResponse({ ok: true, seq: 2 })
      }
      if (req.pathname === `/api/channels/${CHANNEL_ID}/pins` && req.method === 'GET') {
        return jsonResponse({ messages: [] })
      }
      if (req.pathname === '/api/channels/saved' && req.method === 'GET') {
        return jsonResponse({ items: [] })
      }
      if (req.pathname === '/api/channels/search' && req.method === 'GET') {
        return jsonResponse({ hits: [] })
      }
      if (req.pathname === '/api/chat/config' && req.method === 'GET') {
        return jsonResponse({
          provider: 'openai',
          endpointId: 'default',
          model: 'gpt-4o',
          toolCatalog: [{ name: 'search', description: 'Search workspace' }],
          modelCatalog: [
            { id: 'gpt-4o', label: 'GPT-4o', provider: 'openai', endpointId: 'default', model: 'gpt-4o', endpointConfigured: true },
          ],
          providers: { openai: { configured: true } },
          endpoints: [{ id: 'default', label: 'Default', configured: true }],
        })
      }
      if (req.pathname === '/api/account/workspace-profile') {
        return jsonResponse({
          workspaceId: 'ws-smoke',
          accountId: 'acct-alice',
          name: 'Alice',
          dataLocation: 'cloud',
        })
      }
      if (req.pathname === '/api/workspace/members') {
        return jsonResponse({ members: [] })
      }
      return jsonResponse({})
    })
  })

  afterEach(() => {
    cleanupSmokeDom()
    resetChannelStore()
    fetchMock.restore()
    guard.dispose()
  })

  test('mounts real ChannelStage, renders messages, and toggles header & floating sidebar panels cleanly', async () => {
    const view = renderSmoke(
      <MemoryRouter initialEntries={[`/channels/${CHANNEL_ID}`]}>
        <ChannelStage channelId={CHANNEL_ID} />
      </MemoryRouter>,
      'channel-view-smoke',
    )

    // 1. Wait for channel detail & realistic messages to hydrate and paint
    await waitFor(() => {
      expect(view.getByTestId('channel-title').textContent).toContain('Smoke Engineering')
      expect(view.getByText('Welcome to Smoke Engineering channel!')).toBeTruthy()
      expect(view.getByText('Smoke checks look green!')).toBeTruthy()
    })

    // 2. Toggle channel search in header -> opens floating sidebar search tab
    const searchBtn = view.getByTestId('channel-search-toggle')
    fireEvent.click(searchBtn)
    await waitFor(() => {
      expect(document.body.textContent).not.toContain('渲染失败')
    })

    // 3. Toggle header more menu
    const headerMoreBtn = view.getByTestId('channel-more-menu-btn')
    fireEvent.click(headerMoreBtn)
    await waitFor(() => {
      expect(document.body.textContent).not.toContain('渲染失败')
    })
    fireEvent.click(headerMoreBtn)

    // 4. Verify floating sidebar rail renders member avatars and toggles roster cleanly
    const rail = view.queryByTestId('channel-floating-rail')
    if (rail) {
      fireEvent.click(rail)
      await waitFor(() => {
        expect(view.container.textContent).toContain('Alice')
        expect(view.container.textContent).toContain('OpsBot')
      })
    }

    guard.assertHealthy('channel-view-flow')
  })

  test('mounts real EmbeddedChatComposer, accepts input in Tiptap editor, and submits cleanly', async () => {
    const sent: string[] = []
    const target: ChatComposerTarget = {
      sessionId: 'sess-smoke-1',
      pending: false,
      inbox: [],
      send: vi.fn(async (text: string) => {
        sent.push(text)
      }),
      cancel: vi.fn(async () => undefined),
      flushInbox: vi.fn(async () => true),
      dropInboxItem: vi.fn(async () => true),
      controlGoal: vi.fn(async () => undefined),
      ensureSession: vi.fn(async () => 'sess-smoke-1'),
    }

    const view = renderSmoke(
      <MemoryRouter initialEntries={['/agents/sess-smoke-1']}>
        <EmbeddedChatComposer target={target} />
      </MemoryRouter>,
      'embedded-chat-composer-smoke',
    )

    // 1. Wait for Tiptap ProseMirror contenteditable editor to mount
    let editable: HTMLElement | null = null
    await waitFor(() => {
      editable = view.container.querySelector<HTMLElement>('.ProseMirror[contenteditable="true"]')
      expect(editable).toBeTruthy()
    })

    // 2. Insert text into ProseMirror editor and trigger input/update
    const form = view.container.querySelector<HTMLFormElement>('form')
    expect(form).toBeTruthy()
    await act(async () => {
      editable!.focus()
      const p = editable!.querySelector('p') ?? editable!
      p.textContent = 'Hello from real smoke composer'
      fireEvent.input(editable!)
    })

    // 3. Submit via form submit and verify target.send was invoked cleanly
    await act(async () => {
      fireEvent.submit(form!)
    })

    await waitFor(() => {
      expect(sent.length).toBeGreaterThanOrEqual(1)
      expect(sent[0]).toContain('Hello from real smoke composer')
    })

    guard.assertHealthy('embedded-chat-composer-flow')
  })
})
