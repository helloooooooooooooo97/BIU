/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { Context } from 'cordis'
import { PickService, filePickFromPath } from '@biu/core-pick/web'
import { bindSessionView, type SessionViewService, type SessionViewState } from '@biu/web-session-view'
import { ChatComposer, EmbeddedChatComposer, type ChatComposerTarget } from './composer.tsx'

beforeEach(() => {
  localStorage.clear()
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

function makeSessionView(initialAgentId: string) {
  const listeners = new Set<() => void>()
  let state = {
    agentId: initialAgentId,
    sessions: [
      { id: initialAgentId, title: '左侧代理', eventCount: 1, updatedAt: 1 },
      { id: 'agent-right', title: '右侧详情代理', eventCount: 1, updatedAt: 2 },
    ],
    nodes: [],
    events: [],
    inbox: [],
    agentStates: {},
    approvalMode: 'auto' as const,
    approvals: [],
    error: undefined,
  } as unknown as SessionViewState

  const service = {
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get: () => state,
    send: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    flushInbox: vi.fn(async () => false),
    dropInboxItem: vi.fn(async () => true),
    controlGoal: vi.fn(async () => undefined),
    ensureSession: vi.fn(async () => state.agentId ?? initialAgentId),
    refreshSessions: vi.fn(async () => undefined),
  } as unknown as SessionViewService

  const setAgentId = (nextId: string) => {
    state = { ...state, agentId: nextId }
    for (const fn of listeners) fn()
  }

  return { service, useSessionView: bindSessionView(service), setAgentId }
}

function makeEmbeddedTarget(agentId: string): ChatComposerTarget {
  return {
    agentId,
    pending: false,
    inbox: [],
    send: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    flushInbox: vi.fn(async () => false),
    dropInboxItem: vi.fn(async () => true),
    controlGoal: vi.fn(async () => undefined),
    ensureSession: vi.fn(async () => agentId),
  }
}

function makeFileTransfer(files: File[]): DataTransfer {
  return {
    files: files as unknown as FileList,
    items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })) as unknown as DataTransferItemList,
    types: ['Files'],
    getData: () => '',
  } as unknown as DataTransfer
}

test('pasting or dropping a file in primary composer never leaks into side-by-side embedded composer for another agent', async () => {
  const uploadedUrls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/chat/config') {
        return new Response(
          JSON.stringify({ provider: 'deepseek', model: 'deepseek-v4', toolCatalog: [], providers: { deepseek: { configured: true } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.pathname.endsWith('/artifacts') && init?.method === 'POST') {
        uploadedUrls.push(`${url.pathname}${url.search}`)
        const name = url.searchParams.get('name') || 'file.bin'
        const agentMatch = url.pathname.match(/\/api\/agents\/([^/]+)\/artifacts/)
        const aid = agentMatch?.[1] ?? 'unknown'
        return new Response(JSON.stringify({ path: `/tmp/.biu/artifacts/${aid}/${name}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }),
  )

  const ctx = new Context()
  const globalPick = new PickService(ctx)
  const { service, useSessionView } = makeSessionView('agent-left')
  const rightTarget = makeEmbeddedTarget('agent-right')

  const view = render(
    <MemoryRouter initialEntries={['/agents/record/agent-right']}>
      <div data-testid="left-pane">
        <ChatComposer sessionView={service} useSessionView={useSessionView} pick={globalPick} renderSlot={() => null} />
      </div>
      <div data-testid="right-pane">
        <EmbeddedChatComposer embed target={rightTarget} sessionView={service} />
      </div>
    </MemoryRouter>,
  )

  const leftPane = view.getByTestId('left-pane')
  const rightPane = view.getByTestId('right-pane')

  const [leftTextbox, rightTextbox] = await waitFor(() => {
    const left = leftPane.querySelector<HTMLElement>('[role="textbox"]')
    const right = rightPane.querySelector<HTMLElement>('[role="textbox"]')
    assert.ok(left && right)
    return [left, right] as const
  })

  // 1) Paste _POC_-202609.docx into left composer -> uploads to agent-left, appears ONLY in left pane
  const docx = new File(['docx-bytes'], '_POC_-202609.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })
  const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(pasteEvent, 'clipboardData', {
    value: makeFileTransfer([docx]),
    configurable: true,
  })
  act(() => {
    leftTextbox.dispatchEvent(pasteEvent)
  })

  await waitFor(() => {
    assert.ok(uploadedUrls.some((u) => u.includes('/api/agents/agent-left/artifacts?name=_POC_-202609.docx')))
    assert.ok(leftPane.querySelector('[data-pick-chip]'))
    assert.match(leftPane.textContent ?? '', /_POC_-202609\.docx/)
  })
  assert.equal(globalPick.refs.length, 0, 'local pasted file must not pollute global PickService')
  assert.equal(rightPane.querySelector('[data-pick-chip]'), null, 'right embedded composer must not receive left file')
  assert.doesNotMatch(rightPane.textContent ?? '', /_POC_-202609\.docx/)
  assert.ok(leftPane.querySelector('form.composer-pill.has-chips'), 'left composer form should reflect has-chips')
  assert.equal(rightPane.querySelector('form.composer-pill.has-chips'), null)

  // 2) Drop a file onto left composer -> appears ONLY in left pane, never right pane
  const pdf = new File(['pdf-bytes'], 'spec.pdf', { type: 'application/pdf' })
  const leftForm = leftPane.querySelector('form.composer-pill') as HTMLFormElement
  fireEvent.drop(leftForm, { dataTransfer: makeFileTransfer([pdf]) })
  await waitFor(() => {
    assert.match(leftPane.textContent ?? '', /spec\.pdf/)
  })
  assert.equal(rightPane.querySelector('[data-pick-chip]'), null)
  assert.doesNotMatch(rightPane.textContent ?? '', /spec\.pdf/)

  // 3) External global pick (e.g. Cmd+L) targets primary composer ONLY, never isolated EmbeddedChatComposer
  const pickedRef = filePickFromPath('/tmp/cmd-l-picked.md', '/pages/p1')!
  act(() => {
    globalPick.add(pickedRef)
  })
  await waitFor(() => {
    assert.match(leftPane.textContent ?? '', /cmd-l-picked\.md/)
  })
  assert.equal(rightPane.querySelector('[data-pick-chip]'), null)
  assert.doesNotMatch(rightPane.textContent ?? '', /cmd-l-picked\.md/)

  // 4) Pasting a file directly in right embedded composer stays strictly inside right pane (never leaks left)
  const rightDoc = new File(['right-bytes'], 'right-only.txt', { type: 'text/plain' })
  const rightPaste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(rightPaste, 'clipboardData', {
    value: makeFileTransfer([rightDoc]),
    configurable: true,
  })
  act(() => {
    rightTextbox.dispatchEvent(rightPaste)
  })
  await waitFor(() => {
    assert.ok(uploadedUrls.some((u) => u.includes('/api/agents/agent-right/artifacts?name=right-only.txt')))
    assert.match(rightPane.textContent ?? '', /right-only\.txt/)
  })
  assert.doesNotMatch(leftPane.textContent ?? '', /right-only\.txt/)
})

test('async file upload that finishes after switching agents writes to the original agent draft instead of polluting the new agent composer', async () => {
  let resolveUpload: ((res: Response) => void) | null = null
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/chat/config') {
        return new Response(
          JSON.stringify({ provider: 'deepseek', model: 'deepseek-v4', toolCatalog: [], providers: { deepseek: { configured: true } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.pathname === '/api/agents/agent-a/artifacts' && init?.method === 'POST') {
        return new Promise<Response>((resolve) => {
          resolveUpload = resolve
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }),
  )

  const ctx = new Context()
  const globalPick = new PickService(ctx)
  const { service, useSessionView, setAgentId } = makeSessionView('agent-a')

  const view = render(
    <MemoryRouter initialEntries={['/agents/agent-a']}>
      <ChatComposer sessionView={service} useSessionView={useSessionView} pick={globalPick} renderSlot={() => null} />
    </MemoryRouter>,
  )

  const form = await waitFor(() => {
    const el = view.container.querySelector('form.composer-pill') as HTMLFormElement | null
    assert.ok(el)
    assert.ok(view.container.querySelector('[role="textbox"]'))
    return el
  })

  const slowFile = new File(['slow'], 'slow-report.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })
  fireEvent.drop(form, { dataTransfer: makeFileTransfer([slowFile]) })

  await waitFor(() => {
    assert.ok(resolveUpload, 'upload request for agent-a should be in flight')
  })

  // Switch primary composer to agent-b before agent-a upload finishes
  act(() => {
    setAgentId('agent-b')
  })

  // Complete agent-a upload
  await act(async () => {
    resolveUpload!(
      new Response(JSON.stringify({ path: '/tmp/.biu/artifacts/agent-a/slow-report.docx' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
  })

  // agent-b composer must remain completely clean
  assert.equal(view.container.querySelector('[data-pick-chip]'), null)
  assert.doesNotMatch(view.container.textContent ?? '', /slow-report\.docx/)

  // agent-a's persisted draft received the uploaded file chip
  const drafts = JSON.parse(localStorage.getItem('chat.draft') ?? '{}') as Record<string, string>
  assert.match(drafts['agent-a'] ?? '', /slow-report\.docx/)
  assert.equal(drafts['agent-b'], undefined)
})
