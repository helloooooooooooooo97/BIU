/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Context } from 'cordis'
import { SlotsService } from '@biu/web-slots'
import { bindSessionView, SessionViewService } from '@biu/web-session-view'
import {
  CHAT_AGENT_DRAG_MIME,
  CHAT_AGENT_DRAG_PREFIX,
  createChatSplitStore,
  extractDragAgentId,
  getFocusedSplitAgentId,
  hasAgentDragPayload,
  setAgentDragPayload,
} from './chat-split-store.ts'
import { ChatSplitStage } from './chat-split-pane.tsx'
import { ROOT_LEAF_ID, isSplitTree, listLeaves } from './workbench-split-tree.ts'

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

function makeDataTransfer() {
  const data = new Map<string, string>()
  return {
    effectAllowed: '',
    dropEffect: '',
    get types() {
      return [...data.keys()]
    },
    setData(type: string, value: string) {
      data.set(type, value)
    },
    getData(type: string) {
      return data.get(type) ?? ''
    },
  } as unknown as DataTransfer
}

describe('chat-split-store', () => {
  it('supports recursive splits, center replace/navigate, close, collapse, and ratio clamping', () => {
    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('agent-main')

    // Split root right with agent-b
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'agent-b')
    expect(isSplitTree(store.getState().splitTree)).toBe(true)
    const afterFirst = listLeaves(store.getState().splitTree)
    expect(afterFirst).toHaveLength(2)
    expect(afterFirst[0]?.id).toBe(ROOT_LEAF_ID)
    expect(afterFirst[1]?.activeTab).toBe('agent-b')

    const secondLeafId = afterFirst[1]!.id
    // Recursively split the right leaf bottom with agent-c
    store.getState().splitLeafWithAgent(secondLeafId, 'bottom', 'agent-c')
    const afterSecond = listLeaves(store.getState().splitTree)
    expect(afterSecond).toHaveLength(3)
    expect(afterSecond.map((l) => l.activeTab)).toEqual(['agent-main', 'agent-b', 'agent-c'])

    // Dropping on center of a secondary leaf replaces that leaf's agent
    const replaceOutcome = store.getState().dropAgentOnLeaf('agent-d', secondLeafId, 'center')
    expect(replaceOutcome?.kind).toBe('updated')
    expect(listLeaves(store.getState().splitTree).find((l) => l.id === secondLeafId)?.activeTab).toBe('agent-d')

    // Dropping on center of the root leaf requests navigation
    const navOutcome = store.getState().dropAgentOnLeaf('agent-e', ROOT_LEAF_ID, 'center')
    expect(navOutcome).toEqual({ kind: 'navigate', agentId: 'agent-e' })

    // Split ratio updates and clamps within [0.15, 0.85]
    const tree = store.getState().splitTree
    expect(tree.kind).toBe('split')
    if (tree.kind === 'split') {
      store.getState().setSplitRatio(tree.id, 0.99)
      const updated = store.getState().splitTree
      expect(updated.kind === 'split' && updated.ratio).toBe(0.85)
    }

    // Close secondary leaf collapses back to 2 leaves
    store.getState().closeLeaf(secondLeafId)
    expect(listLeaves(store.getState().splitTree)).toHaveLength(2)

    // Focus the remaining secondary leaf and verify collapseAll keeps the focused agent
    const remainingSecondary = listLeaves(store.getState().splitTree)[1]!
    expect(store.getState().focusLeaf(remainingSecondary.id)).toBe('agent-c')
    expect(getFocusedSplitAgentId(store.getState())).toBe('agent-c')

    store.getState().collapseAll()
    expect(isSplitTree(store.getState().splitTree)).toBe(false)
    expect(listLeaves(store.getState().splitTree)[0]?.id).toBe(ROOT_LEAF_ID)
    expect(listLeaves(store.getState().splitTree)[0]?.activeTab).toBe('agent-c')

    // Closing ROOT_LEAF_ID promotes the neighbor leaf's agent into ROOT_LEAF_ID
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'agent-f')
    store.getState().closeLeaf(ROOT_LEAF_ID)
    expect(isSplitTree(store.getState().splitTree)).toBe(false)
    expect(listLeaves(store.getState().splitTree)[0]?.activeTab).toBe('agent-f')

    // Moving a leaf to another leaf's center swaps their agents
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'agent-g')
    const rightLeafId = listLeaves(store.getState().splitTree)[1]!.id
    const swapOutcome = store.getState().moveLeaf(rightLeafId, ROOT_LEAF_ID, 'center')
    expect(swapOutcome?.kind).toBe('moved')
    expect(swapOutcome?.rootAgentChanged).toBe('agent-g')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['agent-g', 'agent-f'])
  })

  it('encodes and extracts sidebar agent drag payloads via MIME and text/plain fallback', () => {
    const store = createChatSplitStore()
    const dt = makeDataTransfer()
    setAgentDragPayload(dt, 'ag-42')
    expect(dt.getData(CHAT_AGENT_DRAG_MIME)).toBe('ag-42')
    expect(dt.getData('text/plain')).toBe(`${CHAT_AGENT_DRAG_PREFIX}ag-42`)
    expect(hasAgentDragPayload(store, { dataTransfer: dt })).toBe(true)
    expect(extractDragAgentId(store, { dataTransfer: dt })).toBe('ag-42')
  })
})

function fireDragEvent(
  el: Element,
  type: 'dragover' | 'drop',
  init: { clientX: number; clientY: number; dataTransfer: DataTransfer },
) {
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clientX', { value: init.clientX })
  Object.defineProperty(ev, 'clientY', { value: init.clientY })
  Object.defineProperty(ev, 'dataTransfer', { value: init.dataTransfer })
  fireEvent(el, ev)
}

describe('ChatSplitStage', () => {
  it('recursively splits via drag-and-drop while preserving primary pane DOM identity', async () => {
    const ctx = new Context()
    const slots = new SlotsService(ctx)
    const sessionView = new SessionViewService(ctx)
    const useSessionView = bindSessionView(sessionView)
    sessionView.replace({
      agentId: 'ag-1',
      sessions: [
        { id: 'ag-1', title: 'Primary Agent', eventCount: 1, updatedAt: 10, project: { name: 'biu', path: '/biu' } },
        { id: 'ag-2', title: 'Split Agent Two', eventCount: 1, updatedAt: 20, project: { name: 'sxkh', path: '/sxkh' } },
        { id: 'ag-3', title: 'Split Agent Three', eventCount: 1, updatedAt: 30, project: { name: 'biu', path: '/biu' } },
      ],
    })
    slots.fill('root', () => null, {
      key: 'root-shell',
      children: { 'chat-split-pane': { kind: 'single' } },
    })
    slots.place('chat-split-pane', function FakeEmbedChat(props: { record?: { id?: string } }) {
      return <div data-testid={`fake-embed-${props.record?.id}`}>chat:{props.record?.id}</div>
    }, { key: 'fake' })

    const store = createChatSplitStore()
    const onOpenInMain = vi.fn()
    const onFocusAgent = vi.fn()

    render(
      <ChatSplitStage
        store={store}
        sessionSource={sessionView}
        sessionView={sessionView}
        useSessionView={useSessionView}
        primaryAgentId="ag-1"
        slots={slots}
        onOpenInMain={onOpenInMain}
        onFocusAgent={onFocusAgent}
      >
        <div data-testid="primary-chat-node">primary</div>
      </ChatSplitStage>,
    )

    const primaryNodeBefore = screen.getByTestId('primary-chat-node')
    const rootLeaf = screen.getByTestId('chat-split-root')
    Object.defineProperty(rootLeaf, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }),
    })

    // Drag ag-2 onto the right edge of root leaf
    const dt1 = makeDataTransfer()
    setAgentDragPayload(dt1, 'ag-2')
    store.getState().setDraggingAgentId('ag-2')
    fireDragEvent(rootLeaf, 'dragover', { clientX: 760, clientY: 300, dataTransfer: dt1 })
    expect(screen.getByTestId('inspector-split-drop-right')).toBeTruthy()
    fireDragEvent(rootLeaf, 'drop', { clientX: 760, clientY: 300, dataTransfer: dt1 })

    // Primary pane node was NOT remounted
    expect(screen.getByTestId('primary-chat-node')).toBe(primaryNodeBefore)
    expect(screen.getByTestId('fake-embed-ag-2')).toBeTruthy()
    expect(screen.getByTestId('inspector-split-branch-row')).toBeTruthy()

    // Recursively drag ag-3 onto the bottom edge of ag-2's leaf
    const secondLeafId = listLeaves(store.getState().splitTree)[1]!.id
    const secondLeafEl = screen.getByTestId(`chat-split-leaf-${secondLeafId}`)
    Object.defineProperty(secondLeafEl, 'getBoundingClientRect', {
      value: () => ({ left: 400, top: 0, width: 400, height: 600, right: 800, bottom: 600 }),
    })
    const dt2 = makeDataTransfer()
    setAgentDragPayload(dt2, 'ag-3')
    store.getState().setDraggingAgentId('ag-3')
    fireDragEvent(secondLeafEl, 'dragover', { clientX: 600, clientY: 560, dataTransfer: dt2 })
    expect(screen.getByTestId('inspector-split-drop-bottom')).toBeTruthy()
    fireDragEvent(secondLeafEl, 'drop', { clientX: 600, clientY: 560, dataTransfer: dt2 })

    expect(screen.getByTestId('primary-chat-node')).toBe(primaryNodeBefore)
    expect(screen.getByTestId('fake-embed-ag-2')).toBeTruthy()
    expect(screen.getByTestId('fake-embed-ag-3')).toBeTruthy()
    expect(screen.getByTestId('inspector-split-branch-column')).toBeTruthy()

    // Secondary leaf renders the unified breadcrumb (root/project/leaf) and full ChatHeaderMoreMenu
    const secondLeafNode = screen.getByTestId(`chat-split-leaf-${secondLeafId}`)
    const secondScope = within(secondLeafNode)
    expect(secondScope.getByTestId('agent-chat-breadcrumb')).toBeTruthy()
    expect(secondScope.getByTestId('chat-crumb-root')).toBeTruthy()
    expect(secondScope.getByTestId('chat-crumb-project').textContent).toContain('sxkh')
    expect(secondScope.getByTestId('chat-crumb-agent').textContent).toContain('Split Agent Two')
    expect(secondScope.getByTestId('chat-header-more')).toBeTruthy()
    expect(secondScope.getByTestId(`chat-split-drag-${secondLeafId}`).getAttribute('draggable')).toBe('true')

    // Focusing/clicking inside a leaf makes that leaf focused and reports its agent globally
    onFocusAgent.mockClear()
    fireEvent.pointerDown(screen.getByTestId('fake-embed-ag-2'))
    expect(secondLeafNode.getAttribute('data-focused')).toBe('true')
    expect(onFocusAgent).toHaveBeenCalledWith('ag-2', secondLeafId)

    // Focusing back into primary leaf reports ag-1 globally
    onFocusAgent.mockClear()
    fireEvent.pointerDown(screen.getByTestId('primary-chat-node'))
    expect(screen.getByTestId(`chat-split-leaf-${ROOT_LEAF_ID}`).getAttribute('data-focused')).toBe('true')
    expect(onFocusAgent).toHaveBeenCalledWith('ag-1', ROOT_LEAF_ID)

    // Closing second leaf keeps third leaf and primary intact
    fireEvent.click(screen.getByTestId(`chat-split-close-${secondLeafId}`))
    expect(screen.queryByTestId('fake-embed-ag-2')).toBeNull()
    expect(screen.getByTestId('fake-embed-ag-3')).toBeTruthy()
    expect(screen.getByTestId('primary-chat-node')).toBe(primaryNodeBefore)
  })
})
