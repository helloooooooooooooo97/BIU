/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import {
  resetWorkspaceEndpoint,
  setWorkspaceEndpoint,
  updateWorkspaceAssetTicket,
} from '@biu/web-client/workspace-transport'
import type { ChatNode } from '@biu/web-session-view'
import { extractUserBubbleMedia, NodeViewMemo } from './node-view.tsx'

afterEach(() => {
  cleanup()
  resetWorkspaceEndpoint()
})

const noopInspect = () => undefined
const noopFork = () => undefined

describe('NodeView user image presentation', () => {
  it('renders pasted image thumbs above text without a file chip when server appends file:paste pick', () => {
    const node: ChatNode = {
      id: 'u-1',
      kind: 'user',
      text: '？？？\n<pick>{"kind":"file","id":"file:paste:image-1.png","label":"image-1.png","title":"image-1.png","path":"/tmp/.biu/artifacts/agent-1/image-1.png"}</pick>',
      images: [{ name: 'image-1.png', mime: 'image/png', url: '/api/agents/agent-1/artifacts/image-1.png' }],
      ts: 1000,
    }
    const { container } = render(
      <NodeViewMemo node={node} agentId="agent-1" onInspect={noopInspect} onFork={noopFork} />,
    )

    const thumbs = container.querySelector('[data-testid="composer-image-thumbs"]')
    const bubble = container.querySelector('[data-testid="user-bubble"]')
    expect(thumbs).toBeTruthy()
    expect(bubble).toBeTruthy()
    // Image thumbs appear BEFORE text bubble, matching the composer layout
    expect(Boolean(thumbs!.compareDocumentPosition(bubble!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(thumbs!.querySelector('img')?.getAttribute('src')).toBe('/api/agents/agent-1/artifacts/image-1.png')
    // No blue file chip for pasted image
    expect(container.querySelector('[data-testid="user-pick-chip"]')).toBeNull()
    expect(bubble!.textContent).toBe('？？？')
  })

  it('recovers image thumbs from historical file:paste picks when node.images was not persisted', () => {
    const node: ChatNode = {
      id: 'u-2',
      kind: 'user',
      text: '看看这张图\n<pick>{"kind":"file","id":"file:paste:shot-2.png","label":"shot-2.png","title":"shot-2.png","path":"/Users/a/.biu/artifacts/agent-9/shot-2.png"}</pick>',
      ts: 2000,
    }
    const { container } = render(
      <NodeViewMemo node={node} agentId="agent-9" onInspect={noopInspect} onFork={noopFork} />,
    )

    const thumbs = container.querySelector('[data-testid="composer-image-thumbs"]')
    const bubble = container.querySelector('[data-testid="user-bubble"]')
    expect(thumbs).toBeTruthy()
    expect(thumbs!.querySelector('img')?.getAttribute('src')).toBe('/api/agents/agent-9/artifacts/shot-2.png')
    expect(container.querySelector('[data-testid="user-pick-chip"]')).toBeNull()
    expect(bubble?.textContent).toBe('看看这张图')
  })

  it('renders image-only messages as thumbs without synthetic placeholder text or chip', () => {
    const node: ChatNode = {
      id: 'u-3',
      kind: 'user',
      text: '（图片）\n<pick>{"kind":"file","id":"file:paste:only.png","label":"only.png","title":"only.png","path":"/tmp/.biu/artifacts/agent-3/only.png"}</pick>',
      images: [{ name: 'only.png', mime: 'image/png', url: '/api/agents/agent-3/artifacts/only.png' }],
      ts: 3000,
    }
    const { container } = render(
      <NodeViewMemo node={node} agentId="agent-3" onInspect={noopInspect} onFork={noopFork} />,
    )

    expect(container.querySelector('[data-testid="composer-image-thumbs"] img')?.getAttribute('src')).toBe(
      '/api/agents/agent-3/artifacts/only.png',
    )
    expect(container.querySelector('[data-testid="user-bubble"]')).toBeNull()
    expect(container.querySelector('[data-testid="user-pick-chip"]')).toBeNull()
  })

  it('preserves regular pick chips inline while rendering pasted image thumbs above', () => {
    const text =
      '看 <pick kind="task" id="t1" action="open" route="/tasks" label="写需求" /> 吧\n<pick>{"kind":"file","id":"file:paste:shot.png","label":"shot.png","title":"shot.png","path":"/tmp/.biu/artifacts/a1/shot.png"}</pick>'
    const extracted = extractUserBubbleMedia(
      text,
      [{ name: 'shot.png', mime: 'image/png', url: '/api/agents/a1/artifacts/shot.png' }],
      'a1',
    )
    expect(extracted.displayImages).toHaveLength(1)
    expect(extracted.displayText).toBe('看 <pick kind="task" id="t1" action="open" route="/tasks" label="写需求" /> 吧')
  })

  it('resolves pasted image artifact URLs with active local workspaceId and reactively updates on asset ticket', () => {
    setWorkspaceEndpoint({
      mode: 'local',
      origin: '',
      workspaceId: 'ws_local_97',
    })
    const node: ChatNode = {
      id: 'u-ws',
      kind: 'user',
      text: '发出去的图片\n<pick>{"kind":"file","id":"file:paste:image-3.png","label":"image-3.png","title":"image-3.png","path":".local-data/.biu/artifacts/ag-1/image-3.png"}</pick>',
      images: [{ name: 'image-3.png', mime: 'image/png', url: '/api/agents/ag-1/artifacts/image-3.png' }],
      ts: 4000,
    }
    const { container } = render(
      <NodeViewMemo node={node} agentId="ag-1" onInspect={noopInspect} onFork={noopFork} />,
    )
    expect(container.querySelector('[data-testid="composer-image-thumbs"] img')?.getAttribute('src')).toBe(
      '/api/agents/ag-1/artifacts/image-3.png?workspaceId=ws_local_97',
    )

    const exp = Date.now() + 60_000
    act(() => {
      updateWorkspaceAssetTicket({ uid: 'acc_1', ws: 'ws_local_97', exp, sig: 'sig_97' })
    })
    expect(container.querySelector('[data-testid="composer-image-thumbs"] img')?.getAttribute('src')).toBe(
      `/api/agents/ag-1/artifacts/image-3.png?uid=acc_1&ws=ws_local_97&exp=${exp}&sig=sig_97`,
    )
  })
})
