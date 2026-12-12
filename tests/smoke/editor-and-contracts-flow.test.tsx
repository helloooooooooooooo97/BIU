/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { callApi } from '@biu/web-client/typed-api'
import { ApiHttpError } from '@biu/web-client/api-client'
import { ACCOUNT_CONTRACTS, CHANNEL_CONTRACTS, FSDB_CONTRACTS } from '@biu/types/api-contracts'
import { SchemaValidationError } from '@biu/types/api-schema'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import { RecordEditor } from '../../packages/core-editor/src/web/record-editor.tsx'
import { getLivePageEditor } from '../../packages/core-editor/src/web/editor-live-instance.ts'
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

const INITIAL_EDITOR_DOC: EditorDoc = {
  type: 'doc',
  content: [
    {
      type: 'heading',
      attrs: { level: 1, blockId: 'blk-h1' },
      content: [{ type: 'text', text: 'Smoke Spec Title' }],
    },
    {
      type: 'paragraph',
      attrs: { blockId: 'blk-p1' },
      content: [{ type: 'text', text: 'Structured EditorDoc paragraph content.' }],
    },
    {
      type: 'bulletList',
      attrs: { blockId: 'blk-ul1' },
      content: [
        {
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'First checklist point' }],
            },
          ],
        },
        {
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'Second checklist point' }],
            },
          ],
        },
      ],
    },
  ],
}

describe('RecordEditor & Typed API Contract end-to-end smoke flow', () => {
  let guard: SmokeRuntimeGuard
  let fetchMock: SmokeFetchMock

  beforeEach(() => {
    installJsdomPolyfills()
    guard = createSmokeRuntimeGuard()
    fetchMock = installFetchMock((req) => {
      if (req.pathname === '/api/account/me') {
        return jsonResponse({
          id: 'acct-smoke-1',
          name: 'Smoke Engineer',
          avatar: 'https://example.com/avatar.png',
          online: true,
          isSuperAdmin: false,
        })
      }
      if (req.pathname === '/api/db/list') {
        return jsonResponse({
          items: [{ id: 'p-1', title: 'Contract Verified Page' }],
          total: 1,
          schema: { path: '/pages' },
        })
      }
      if (req.pathname === '/api/db/read') {
        return jsonResponse({
          id: 'p-1',
          title: 'Contract Verified Page',
        })
      }
      if (req.pathname === '/api/db/create') {
        return jsonResponse({
          id: 'p-new',
          path: '/pages/p-new',
        })
      }
      if (req.pathname === '/api/channels/ch-42/messages') {
        return jsonResponse({
          messages: [
            {
              id: 'm-1',
              channelId: 'ch-42',
              seq: 1,
              senderType: 'account',
              senderId: 'acct-smoke-1',
              senderName: 'Smoke Engineer',
              replyToId: '',
              text: 'Hello contract',
              mentions: [],
              traceId: '',
              ephemeralTo: '',
              createdAt: 1_700_000_000_000,
            },
          ],
          hasMore: false,
        })
      }
      return jsonResponse({})
    })
  })

  afterEach(() => {
    cleanupSmokeDom()
    fetchMock.restore()
    guard.dispose()
  })

  test('mounts real RecordEditor with structured EditorDoc, paints content, and emits edits cleanly', async () => {
    const onChange = vi.fn()
    const view = renderSmoke(
      <RecordEditor
        path="/pages/smoke-doc"
        record={{ id: 'smoke-doc', title: 'Smoke Spec Title' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value="# Smoke Spec Title\n\nStructured EditorDoc paragraph content."
        doc={INITIAL_EDITOR_DOC}
        writable
        onChange={onChange}
      />,
      'record-editor-smoke',
    )

    // 1. Verify structured EditorDoc paints heading, paragraph, and list items
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="page-editor"]')).toBeTruthy()
      expect(view.container.querySelector('h1')?.textContent?.trim()).toBe('Smoke Spec Title')
      expect(view.container.textContent).toContain('Structured EditorDoc paragraph content.')
      expect(view.container.textContent).toContain('First checklist point')
      expect(view.container.textContent).toContain('Second checklist point')
    })

    // 2. Edit the live TipTap editor and verify onChange fires cleanly
    const editor = getLivePageEditor()
    expect(editor).toBeTruthy()
    act(() => {
      editor!.commands.insertContent('\nAppended smoke edit line.')
    })

    await waitFor(() => {
      expect(view.container.textContent).toContain('Appended smoke edit line.')
      expect(onChange).toHaveBeenCalled()
    })

    guard.assertHealthy('record-editor-flow')
  })

  test('RecordEditor renders loading and failed fallback states cleanly without crashing', () => {
    const onRetry = vi.fn()
    const view = renderSmoke(
      <RecordEditor
        path="/pages/smoke-loading"
        record={{ id: 'smoke-loading' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value={null}
        status="loading"
        writable
      />,
      'record-editor-loading-smoke',
    )
    expect(view.container.textContent).not.toContain('渲染失败')

    view.rerender(
      <RecordEditor
        path="/pages/smoke-loading"
        record={{ id: 'smoke-loading' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value={null}
        status="failed"
        onRetry={onRetry}
        writable
      />,
    )
    expect(view.container.textContent).not.toContain('渲染失败')
    guard.assertHealthy('record-editor-status-states')
  })

  test('end-to-end callApi validates ACCOUNT_CONTRACTS, FSDB_CONTRACTS, and CHANNEL_CONTRACTS against mocked fetch', async () => {
    // 1. ACCOUNT_CONTRACTS.me happy path with runtime schema validation
    const me = await callApi(ACCOUNT_CONTRACTS.me, { validateResponse: true })
    expect(me.id).toBe('acct-smoke-1')
    expect(me.name).toBe('Smoke Engineer')
    expect(me.online).toBe(true)

    // 2. FSDB_CONTRACTS.list query serialization + response validation
    const listRes = await callApi(FSDB_CONTRACTS.list, {
      query: { path: '/pages', limit: 20, offset: 0, dir: 'desc' },
      validateRequest: true,
      validateResponse: true,
    })
    expect(listRes.items).toHaveLength(1)
    expect(listRes.total).toBe(1)
    const listReq = fetchMock.requests.find((r) => r.pathname === '/api/db/list')
    expect(listReq?.searchParams.get('path')).toBe('/pages')
    expect(listReq?.searchParams.get('limit')).toBe('20')

    // 3. FSDB_CONTRACTS.create POST body + response validation
    const createRes = await callApi(FSDB_CONTRACTS.create, {
      body: { path: '/pages', records: [{ title: 'New Smoke Page' }], scope: 'workspace' },
      validateRequest: true,
      validateResponse: true,
    })
    expect(createRes.id).toBe('p-new')

    // 4. CHANNEL_CONTRACTS.listMessages path param interpolation + query validation
    const msgsRes = await callApi(CHANNEL_CONTRACTS.listMessages, {
      params: { id: 'ch-42' },
      query: { limit: 50 },
      validateRequest: true,
      validateResponse: true,
    })
    expect(msgsRes.hasMore).toBe(false)
    expect(msgsRes.messages).toHaveLength(1)

    // 5. Runtime schema violation must throw SchemaValidationError
    fetchMock.restore()
    fetchMock = installFetchMock((req) => {
      if (req.pathname === '/api/account/me') {
        return jsonResponse({ id: 123, online: 'not-a-boolean' })
      }
      if (req.pathname === '/api/db/read') {
        return jsonResponse({ error: 'Record forbidden' }, 403)
      }
      return jsonResponse({})
    })

    await expect(
      callApi(ACCOUNT_CONTRACTS.me, { validateResponse: true }),
    ).rejects.toBeInstanceOf(SchemaValidationError)

    // 6. Non-2xx HTTP error must throw ApiHttpError with status
    await expect(
      callApi(FSDB_CONTRACTS.read, { query: { path: '/pages/secret' } }),
    ).rejects.toMatchObject({
      status: 403,
      message: 'Record forbidden',
    })
    await expect(
      callApi(FSDB_CONTRACTS.read, { query: { path: '/pages/secret' } }),
    ).rejects.toBeInstanceOf(ApiHttpError)

    guard.assertHealthy('typed-api-contracts-flow')
  })
})
