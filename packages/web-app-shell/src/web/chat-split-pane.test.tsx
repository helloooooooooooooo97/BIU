/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useCallback, useEffect, useRef } from 'react'
import { Link, MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Context } from 'cordis'
import { SlotsService, type SlotProps } from '@biu/web-slots'
import { bindSessionView, parseAppPath, sessionAppPath, SessionViewService, useSessionViewValue } from '@biu/web-session-view'
import { getAppRouteKey } from './index.tsx'
import {
  CHAT_AGENT_DRAG_MIME,
  CHAT_AGENT_DRAG_PREFIX,
  CHAT_LEAF_DRAG_MIME,
  CHAT_SPLIT_STORAGE_KEY,
  createChatSplitStore,
  extractDragAgentId,
  findLeafByAgent,
  getFocusedSplitAgentId,
  hasAgentDragPayload,
  hasLeafDragPayload,
  readStoredChatSplitState,
  resolveActiveSplitSessionRoute,
  resolveColdStartSplitPrimaryAgent,
  sanitizeChatSplitTree,
  setAgentDragPayload,
  setLeafDragPayload,
} from './chat-split-store.ts'
import {
  ChatSplitStage,
  isHeaderInteractiveTarget,
  useChatLeafHeaderDragProps,
} from './chat-split-pane.tsx'
import { ROOT_LEAF_ID, findLeaf, isSplitTree, listLeaves } from './workbench-split-tree.ts'

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  window.sessionStorage.clear()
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

    // Dragging a leaf with real-browser empty getData() during dragover is still recognized
    const dtLeaf = makeDataTransfer()
    setLeafDragPayload(dtLeaf, 'leaf-2', 'ag-2')
    const restrictedDt = {
      effectAllowed: dtLeaf.effectAllowed,
      dropEffect: '',
      types: dtLeaf.types,
      getData: () => '',
      setData: () => {},
    } as unknown as DataTransfer
    expect(hasLeafDragPayload(store, { dataTransfer: restrictedDt })).toBe(true)
    expect(hasAgentDragPayload(store, { dataTransfer: restrictedDt })).toBe(true)
    store.getState().setDraggingLeaf('leaf-2', 'ag-2')
    expect(hasLeafDragPayload(store, { dataTransfer: { types: [], getData: () => '' } as unknown as DataTransfer })).toBe(true)
  })

  it('reorders 2-pane and 3-pane layouts accurately for both root and secondary leaves and persists order', () => {
    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-a')
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-b')
    const leafBId = listLeaves(store.getState().splitTree)[1]!.id

    // 2 panes [A, B]: dragging B to A's left -> [B, A]
    expect(store.getState().moveLeaf(leafBId, ROOT_LEAF_ID, 'left')?.kind).toBe('moved')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-b', 'ag-a'])
    expect(listLeaves(readStoredChatSplitState().splitTree).map((l) => l.activeTab)).toEqual(['ag-b', 'ag-a'])

    // [B, A]: dragging ROOT(A) to B's left -> [A, B] (relocates ROOT cleanly without swapping agents)
    const moveRootLeft = store.getState().moveLeaf(ROOT_LEAF_ID, leafBId, 'left')
    expect(moveRootLeft?.kind).toBe('moved')
    expect(moveRootLeft?.rootAgentChanged).toBeUndefined()
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-a', 'ag-b'])
    expect(findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-a')

    // [A, B]: dragging ROOT(A) to B's left again stays [A, B] (no inverted swap!)
    expect(store.getState().moveLeaf(ROOT_LEAF_ID, leafBId, 'left')?.rootAgentChanged).toBeUndefined()
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-a', 'ag-b'])

    // [A, B]: dragging ROOT(A) to B's right -> [B, A] and persists
    const moveRootRight = store.getState().moveLeaf(ROOT_LEAF_ID, leafBId, 'right')
    expect(moveRootRight?.kind).toBe('moved')
    expect(moveRootRight?.rootAgentChanged).toBeUndefined()
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-b', 'ag-a'])
    expect(findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-a')
    expect(listLeaves(readStoredChatSplitState().splitTree).map((l) => l.activeTab)).toEqual(['ag-b', 'ag-a'])

    // [B, A]: dragging ROOT(A) to B's center swaps agents and reports rootAgentChanged
    const swapFromRoot = store.getState().moveLeaf(ROOT_LEAF_ID, leafBId, 'center')
    expect(swapFromRoot?.kind).toBe('moved')
    expect(swapFromRoot?.rootAgentChanged).toBe('ag-b')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-a', 'ag-b'])

    // 3 panes: row(B, row(C, ROOT[A])) -> dragging ROOT(A) to C's left yields [B, A, C], preserving B on the far left!
    const store3 = createChatSplitStore()
    store3.getState().syncPrimaryAgent('ag-a')
    store3.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'left', 'ag-b')
    const bId = listLeaves(store3.getState().splitTree).find((l) => l.activeTab === 'ag-b')!.id
    store3.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'left', 'ag-c')
    const cId = listLeaves(store3.getState().splitTree).find((l) => l.activeTab === 'ag-c')!.id
    expect(listLeaves(store3.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-b', 'ag-c', 'ag-a'])

    const move3 = store3.getState().moveLeaf(ROOT_LEAF_ID, cId, 'left')
    expect(move3?.kind).toBe('moved')
    expect(move3?.rootAgentChanged).toBeUndefined()
    expect(listLeaves(store3.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-b', 'ag-a', 'ag-c'])
    expect(listLeaves(readStoredChatSplitState().splitTree).map((l) => l.activeTab)).toEqual(['ag-b', 'ag-a', 'ag-c'])

    // 3 panes: drag C to B's left -> [C, B, A]
    expect(store3.getState().moveLeaf(cId, bId, 'left')?.kind).toBe('moved')
    expect(listLeaves(store3.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-c', 'ag-b', 'ag-a'])
    expect(listLeaves(readStoredChatSplitState().splitTree).map((l) => l.activeTab)).toEqual(['ag-c', 'ag-b', 'ag-a'])

    // 3 panes nested geometry: row(B, column(ROOT[A], C)) -> dragging ROOT[A] to C's right keeps B on left
    const nested = createChatSplitStore()
    nested.getState().syncPrimaryAgent('ag-a')
    nested.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'left', 'ag-b')
    nested.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'bottom', 'ag-c')
    const cNestedId = listLeaves(nested.getState().splitTree).find((l) => l.activeTab === 'ag-c')!.id
    expect(nested.getState().moveLeaf(ROOT_LEAF_ID, cNestedId, 'right')?.kind).toBe('moved')
    const nestedTree = nested.getState().splitTree
    expect(nestedTree.kind).toBe('split')
    if (nestedTree.kind === 'split') {
      expect(nestedTree.direction).toBe('row')
      expect(nestedTree.first.kind === 'leaf' && nestedTree.first.activeTab).toBe('ag-b')
      expect(nestedTree.second.kind === 'split' && nestedTree.second.direction).toBe('row')
      expect(listLeaves(nestedTree.second).map((l) => l.activeTab)).toEqual(['ag-c', 'ag-a'])
    }
  })

  it('persists nested splits, ratios, focus, and restores across hard reload without duplicating agents', () => {
    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-main')

    // Split right with ag-2, then split ag-2 down picking the first unopened candidate (ag-3)
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-2')
    const rightLeafId = listLeaves(store.getState().splitTree)[1]!.id
    // Without unopened candidates, splitLeafDuplicate refuses to duplicate an open agent
    expect(store.getState().splitLeafDuplicate(rightLeafId, 'column')).toBeNull()
    expect(store.getState().splitLeafDuplicate(rightLeafId, 'column', ['ag-main', 'ag-2'])).toBeNull()
    expect(store.getState().splitLeafDuplicate(rightLeafId, 'column', ['ag-main', 'ag-2', 'ag-3'])).not.toBeNull()
    const thirdLeafId = listLeaves(store.getState().splitTree)[2]!.id

    // Adjust outer split ratio and focus the second leaf
    const outerBranch = store.getState().splitTree
    expect(outerBranch.kind).toBe('split')
    if (outerBranch.kind === 'split') {
      store.getState().setSplitRatio(outerBranch.id, 0.35)
    }
    store.getState().focusLeaf(rightLeafId)

    // Simulate hard reload: read from localStorage into a brand new store instance
    const restored = readStoredChatSplitState()
    const reloadedStore = createChatSplitStore(restored)
    const reloadedTree = reloadedStore.getState().splitTree
    expect(isSplitTree(reloadedTree)).toBe(true)
    expect(reloadedStore.getState().focusedLeafId).toBe(rightLeafId)
    expect(reloadedTree.kind === 'split' && reloadedTree.ratio).toBe(0.35)
    expect(listLeaves(reloadedStore.getState().splitTree).map((l) => l.activeTab)).toEqual([
      'ag-main',
      'ag-2',
      'ag-3',
    ])

    // Cold-start syncPrimaryAgent(null) must NOT wipe the persisted root agent
    reloadedStore.getState().syncPrimaryAgent(null)
    expect(findLeaf(reloadedStore.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-main')

    // Updating primary agent persists to storage
    reloadedStore.getState().syncPrimaryAgent('ag-main-2')
    expect(
      findLeaf(readStoredChatSplitState().splitTree, ROOT_LEAF_ID)?.activeTab,
    ).toBe('ag-main-2')

    // Changing a secondary leaf's agent and closing the third leaf updates persistence
    reloadedStore.getState().setLeafAgent(rightLeafId, 'ag-9')
    reloadedStore.getState().closeLeaf(thirdLeafId)
    const afterClose = readStoredChatSplitState()
    expect(listLeaves(afterClose.splitTree).map((l) => l.activeTab)).toEqual(['ag-main-2', 'ag-9'])

    // Collapsing back to single pane clears persisted split storage so reload stays single-pane
    reloadedStore.getState().collapseAll()
    expect(isSplitTree(readStoredChatSplitState().splitTree)).toBe(false)
  })

  it('persists sidebar drag onto root/secondary leaves and resolves cold-start primary agent without reverting', () => {
    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-old')
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-side')
    const sideLeafId = listLeaves(store.getState().splitTree)[1]!.id

    // Drag ag-new from sidebar onto ROOT_LEAF_ID center: immediately persists ROOT_LEAF_ID = ag-new
    const outcome = store.getState().dropAgentOnLeaf('ag-new', ROOT_LEAF_ID, 'center')
    expect(outcome).toEqual({ kind: 'navigate', agentId: 'ag-new' })
    expect(findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-new')
    expect(store.getState().focusedLeafId).toBe(ROOT_LEAF_ID)

    // Simulate hard reload cold start (brand new store from localStorage)
    const reloaded = createChatSplitStore(readStoredChatSplitState())
    expect(listLeaves(reloaded.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-new', 'ag-side'])
    expect(reloaded.getState().focusedLeafId).toBe(ROOT_LEAF_ID)

    // Generic routes (/w/default/home, /) must hydrate sessionView with persisted ROOT_LEAF_ID (ag-new), NOT ag-old
    expect(resolveColdStartSplitPrimaryAgent(reloaded.getState(), { kind: 'workbench' })).toEqual({
      rootAgent: 'ag-new',
    })
    expect(resolveColdStartSplitPrimaryAgent(reloaded.getState(), { kind: 'home' })).toEqual({
      rootAgent: 'ag-new',
    })
    // /agents/ag-side focuses the secondary leaf while keeping ROOT_LEAF_ID = ag-new
    expect(
      resolveColdStartSplitPrimaryAgent(reloaded.getState(), { kind: 'session', agentId: 'ag-side' }),
    ).toEqual({ rootAgent: 'ag-new', focusLeafId: sideLeafId })
    // /agents/ag-new already matches rootAgent
    expect(
      resolveColdStartSplitPrimaryAgent(reloaded.getState(), { kind: 'session', agentId: 'ag-new' }),
    ).toBeNull()

    // Drag ag-side-2 onto secondary leaf center: persists immediately across hard reload
    const secOutcome = reloaded.getState().dropAgentOnLeaf('ag-side-2', sideLeafId, 'center')
    expect(secOutcome?.kind).toBe('updated')
    const reloaded2 = createChatSplitStore(readStoredChatSplitState())
    expect(listLeaves(reloaded2.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-new', 'ag-side-2'])
    expect(reloaded2.getState().focusedLeafId).toBe(sideLeafId)
  })

  it('enforces single-window unique agentId invariant across drop, split, switch, syncPrimaryAgent, and sanitize', () => {
    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-1')
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-2')
    const leaf2Id = listLeaves(store.getState().splitTree)[1]!.id

    // 1. Dropping an agent onto the same leaf it already occupies (edge or center) focuses it without duplicating
    expect(store.getState().dropAgentOnLeaf('ag-2', leaf2Id, 'right')?.kind).toBe('updated')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-1', 'ag-2'])
    expect(store.getState().focusedLeafId).toBe(leaf2Id)
    expect(store.getState().dropAgentOnLeaf('ag-1', ROOT_LEAF_ID, 'bottom')?.kind).toBe('updated')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-1', 'ag-2'])
    expect(store.getState().focusedLeafId).toBe(ROOT_LEAF_ID)

    // 2. Dropping an already-open agent onto another leaf's edge moves it instead of creating a second pane
    const moveEdge = store.getState().dropAgentOnLeaf('ag-2', ROOT_LEAF_ID, 'left')
    expect(moveEdge?.kind).toBe('updated')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-2', 'ag-1'])
    expect(findLeafByAgent(store.getState().splitTree, 'ag-2')?.id).toBe(leaf2Id)

    // 3. Dropping an already-open agent onto ROOT_LEAF_ID center swaps panes and reports navigate for new root agent
    const swapCenter = store.getState().dropAgentOnLeaf('ag-2', ROOT_LEAF_ID, 'center')
    expect(swapCenter).toEqual({ kind: 'navigate', agentId: 'ag-2' })
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-1', 'ag-2'])
    expect(findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-2')
    expect(findLeaf(store.getState().splitTree, leaf2Id)?.activeTab).toBe('ag-1')

    // 4. splitLeafWithAgent with already-open agent moves rather than duplicating
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-1')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-2', 'ag-1'])
    expect(listLeaves(store.getState().splitTree)).toHaveLength(2)

    // 5. setLeafAgent switching a leaf to an already-open agent swaps instead of duplicating
    store.getState().setLeafAgent(leaf2Id, 'ag-2')
    expect(findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-1')
    expect(findLeaf(store.getState().splitTree, leaf2Id)?.activeTab).toBe('ag-2')
    expect(listLeaves(store.getState().splitTree)).toHaveLength(2)

    // 6. syncPrimaryAgent switching to an agent already in a secondary leaf swaps them (zero duplicates)
    store.getState().syncPrimaryAgent('ag-2')
    expect(findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-2')
    expect(findLeaf(store.getState().splitTree, leaf2Id)?.activeTab).toBe('ag-1')
    expect(listLeaves(store.getState().splitTree)).toHaveLength(2)

    // 7. sanitizeChatSplitTree strips duplicate agentIds from dirty persisted storage
    const dirty3 = {
      kind: 'split',
      id: 'split-1',
      direction: 'row',
      ratio: 0.5,
      first: { kind: 'leaf', id: ROOT_LEAF_ID, opened: ['ag-1'], activeTab: 'ag-1' },
      second: {
        kind: 'split',
        id: 'split-2',
        direction: 'column',
        ratio: 0.5,
        first: { kind: 'leaf', id: 'leaf-2', opened: ['ag-2'], activeTab: 'ag-2' },
        second: { kind: 'leaf', id: 'leaf-3', opened: ['ag-2'], activeTab: 'ag-2' },
      },
    }
    const cleaned3 = sanitizeChatSplitTree(dirty3)
    expect(cleaned3 && isSplitTree(cleaned3)).toBe(true)
    expect(cleaned3 && listLeaves(cleaned3).map((l) => l.activeTab)).toEqual(['ag-1', 'ag-2'])

    // If all leaves were duplicates of the same agent, tree collapses to null (single-pane default)
    const dirtyAllDup = {
      kind: 'split',
      id: 'split-dup',
      direction: 'row',
      ratio: 0.5,
      first: { kind: 'leaf', id: ROOT_LEAF_ID, opened: ['ag-1'], activeTab: 'ag-1' },
      second: { kind: 'leaf', id: 'leaf-dup', opened: ['ag-1'], activeTab: 'ag-1' },
    }
    expect(sanitizeChatSplitTree(dirtyAllDup)).toBeNull()
  })

  it('isolates persisted chat splits by workspaceId and restores legacy raw SplitNode JSON', () => {
    window.sessionStorage.setItem('biu.workspaceId', 'ws-alpha')
    const storeA = createChatSplitStore()
    storeA.getState().syncPrimaryAgent('a-1')
    storeA.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'a-2')

    // Switch to ws-beta: should start single-pane and not leak ws-alpha's split
    window.sessionStorage.setItem('biu.workspaceId', 'ws-beta')
    storeA.getState().reloadFromStorage()
    expect(isSplitTree(storeA.getState().splitTree)).toBe(false)

    // Create a distinct split in ws-beta
    storeA.getState().syncPrimaryAgent('b-1')
    storeA.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'bottom', 'b-2')

    // Switch back to ws-alpha: restores ws-alpha's split intact
    window.sessionStorage.setItem('biu.workspaceId', 'ws-alpha')
    storeA.getState().reloadFromStorage()
    expect(isSplitTree(storeA.getState().splitTree)).toBe(true)
    expect(listLeaves(storeA.getState().splitTree).map((l) => l.activeTab)).toEqual(['a-1', 'a-2'])

    // Legacy raw SplitNode JSON (without version envelope) still restores cleanly
    window.sessionStorage.setItem('biu.workspaceId', 'ws-legacy')
    window.localStorage.setItem(
      `${CHAT_SPLIT_STORAGE_KEY}::ws:ws-legacy`,
      JSON.stringify({
        kind: 'split',
        id: 'split-legacy',
        direction: 'row',
        ratio: 0.4,
        first: { kind: 'leaf', id: ROOT_LEAF_ID, opened: ['leg-1'], activeTab: 'leg-1' },
        second: { kind: 'leaf', id: 'leaf-leg-2', opened: ['leg-2'], activeTab: 'leg-2' },
      }),
    )
    const legacyRestored = readStoredChatSplitState()
    expect(isSplitTree(legacyRestored.splitTree)).toBe(true)
    expect(listLeaves(legacyRestored.splitTree).map((l) => l.activeTab)).toEqual(['leg-1', 'leg-2'])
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
    const replaceSession = (
      sessionView as unknown as { replace: (patch: Record<string, unknown>) => void }
    ).replace.bind(sessionView)
    replaceSession({
      agentId: 'ag-1',
      sessions: [
        { id: 'ag-1', title: 'Primary Agent', eventCount: 1, updatedAt: 10, project: { name: 'biu', path: '/biu', boundAt: 1 } },
        { id: 'ag-2', title: 'Split Agent Two', eventCount: 1, updatedAt: 20, project: { name: 'sxkh', path: '/sxkh', boundAt: 1 } },
        { id: 'ag-3', title: 'Split Agent Three', eventCount: 1, updatedAt: 30, project: { name: 'biu', path: '/biu', boundAt: 1 } },
      ],
    })
    slots.fill('root', () => null, {
      key: 'root-shell',
      children: { 'chat-split-pane': { kind: 'single' } },
    })
    slots.place('chat-split-pane', function FakeEmbedChat(props: SlotProps) {
      const rec = props.record as { id?: string } | undefined
      return <div data-testid={`fake-embed-${rec?.id}`}>chat:{rec?.id}</div>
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

  it('allows dragging a split leaf from any blank area of its header to reorder panes', () => {
    const ctx = new Context()
    const slots = new SlotsService(ctx)
    const sessionView = new SessionViewService(ctx)
    const useSessionView = bindSessionView(sessionView)
    const replaceSession = (
      sessionView as unknown as { replace: (patch: Record<string, unknown>) => void }
    ).replace.bind(sessionView)
    replaceSession({
      agentId: 'ag-1',
      sessions: [
        { id: 'ag-1', title: 'Primary Agent', eventCount: 1, updatedAt: 10, project: { name: 'biu', path: '/biu', boundAt: 1 } },
        { id: 'ag-2', title: 'Secondary Agent', eventCount: 1, updatedAt: 20, project: { name: 'biu', path: '/biu', boundAt: 1 } },
      ],
    })
    slots.fill('root', () => null, {
      key: 'root-shell',
      children: { 'chat-split-pane': { kind: 'single' } },
    })
    slots.place('chat-split-pane', function FakeEmbedChat(props: SlotProps) {
      const rec = props.record as { id?: string } | undefined
      return <div data-testid={`fake-embed-${rec?.id}`}>chat:{rec?.id}</div>
    }, { key: 'fake' })

    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-1')
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-2')
    const secondLeafId = listLeaves(store.getState().splitTree)[1]!.id
    const onOpenInMain = vi.fn()

    render(
      <ChatSplitStage
        store={store}
        sessionSource={sessionView}
        sessionView={sessionView}
        useSessionView={useSessionView}
        primaryAgentId="ag-1"
        slots={slots}
        onOpenInMain={onOpenInMain}
      >
        <div data-testid="primary-chat-node">primary</div>
      </ChatSplitStage>,
    )

    const rootLeaf = screen.getByTestId(`chat-split-leaf-${ROOT_LEAF_ID}`)
    const secondLeaf = screen.getByTestId(`chat-split-leaf-${secondLeafId}`)
    Object.defineProperty(rootLeaf, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 400, height: 600, right: 400, bottom: 600 }),
    })

    const header = secondLeaf.querySelector<HTMLElement>('header.chat-view-header.chat-split-leaf-header')!
    expect(header).toBeTruthy()
    expect(header.getAttribute('draggable')).toBe('true')
    expect(header.dataset.testid).toBe(`chat-split-drag-${secondLeafId}`)

    // Start dragging from the blank header element itself (outside .chat-header-drag-space)
    const dt = makeDataTransfer()
    fireEvent.pointerDown(header)
    const dragStartEvent = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStartEvent, 'dataTransfer', { value: dt })
    fireEvent(header, dragStartEvent)

    expect(dragStartEvent.defaultPrevented).toBe(false)
    expect(store.getState().draggingLeafId).toBe(secondLeafId)
    expect(dt.getData(CHAT_LEAF_DRAG_MIME)).toBe(secondLeafId)
    expect(header.classList.contains('is-dragging')).toBe(true)

    // Hover and drop on the center of root leaf swaps their agents, with move dropEffect matching effectAllowed='move'
    fireDragEvent(rootLeaf, 'dragover', { clientX: 200, clientY: 300, dataTransfer: dt })
    expect(dt.dropEffect).toBe('move')
    expect(screen.getByTestId('inspector-split-drop-center')).toBeTruthy()
    // Dragging over the source leaf itself does not overwrite dropTarget with itself
    fireDragEvent(secondLeaf, 'dragover', { clientX: 200, clientY: 300, dataTransfer: dt })
    expect(store.getState().dropTarget?.leafId).toBe(ROOT_LEAF_ID)
    fireDragEvent(rootLeaf, 'drop', { clientX: 200, clientY: 300, dataTransfer: dt })

    expect(onOpenInMain).toHaveBeenCalledWith('ag-2')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-2', 'ag-1'])
    expect(store.getState().draggingLeafId).toBeNull()
    expect(header.classList.contains('is-dragging')).toBe(false)

    // Starting drag from .chat-header-drag-space bubbles to header and also works, dragend clears state
    const dragSpace = header.querySelector<HTMLElement>('.chat-header-drag-space')!
    const dt2 = makeDataTransfer()
    fireEvent.pointerDown(dragSpace)
    const spacerDragStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(spacerDragStart, 'dataTransfer', { value: dt2 })
    fireEvent(dragSpace, spacerDragStart)

    expect(store.getState().draggingLeafId).toBe(secondLeafId)
    expect(dt2.getData(CHAT_LEAF_DRAG_MIME)).toBe(secondLeafId)
    fireEvent.dragEnd(header)
    expect(store.getState().draggingLeafId).toBeNull()
    expect(header.classList.contains('is-dragging')).toBe(false)
  })

  it('allows dragging from breadcrumb title buttons to reorder panes while keeping click menus working', () => {
    const ctx = new Context()
    const slots = new SlotsService(ctx)
    const sessionView = new SessionViewService(ctx)
    const useSessionView = bindSessionView(sessionView)
    const replaceSession = (
      sessionView as unknown as { replace: (patch: Record<string, unknown>) => void }
    ).replace.bind(sessionView)
    replaceSession({
      agentId: 'ag-1',
      sessions: [
        { id: 'ag-1', title: 'Primary Agent', eventCount: 1, updatedAt: 10, project: { name: 'sxkh', path: '/sxkh', boundAt: 1 } },
        { id: 'ag-2', title: '安全负责人1', eventCount: 1, updatedAt: 20, project: { name: 'sxkh', path: '/sxkh', boundAt: 1 } },
      ],
    })
    slots.fill('root', () => null, {
      key: 'root-shell',
      children: { 'chat-split-pane': { kind: 'single' } },
    })
    slots.place('chat-split-pane', function FakeEmbedChat(props: SlotProps) {
      const rec = props.record as { id?: string } | undefined
      return <div data-testid={`fake-embed-${rec?.id}`}>chat:{rec?.id}</div>
    }, { key: 'fake' })

    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-1')
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-2')
    const secondLeafId = listLeaves(store.getState().splitTree)[1]!.id
    const onOpenInMain = vi.fn()
    const onFocusAgent = vi.fn()

    function PrimaryHeaderWithDrag() {
      const dragProps = useChatLeafHeaderDragProps({
        leafId: ROOT_LEAF_ID,
        agentId: 'ag-1',
        store,
        enabled: true,
      })
      return (
        <header
          className="chat-view-header chat-split-leaf-header"
          data-testid={`chat-split-drag-${ROOT_LEAF_ID}`}
          {...dragProps}
        >
          <button type="button" className="chat-crumb-btn" data-testid="primary-crumb-btn">
            <span>Primary Agent</span>
          </button>
        </header>
      )
    }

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
        <PrimaryHeaderWithDrag />
        <div data-testid="primary-chat-node">primary</div>
      </ChatSplitStage>,
    )

    const rootLeaf = screen.getByTestId(`chat-split-leaf-${ROOT_LEAF_ID}`)
    const secondLeaf = screen.getByTestId(`chat-split-leaf-${secondLeafId}`)
    Object.defineProperty(rootLeaf, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 400, height: 600, right: 400, bottom: 600 }),
    })
    Object.defineProperty(secondLeaf, 'getBoundingClientRect', {
      value: () => ({ left: 400, top: 0, width: 400, height: 600, right: 800, bottom: 600 }),
    })

    // Drag secondary pane from its breadcrumb agent title text (the exact repro from annotation l6ruequeqyla)
    const secondHeader = within(secondLeaf).getByTestId(`chat-split-drag-${secondLeafId}`)
    const agentCrumbBtn = within(secondHeader).getByTestId('chat-crumb-agent')
    const agentTitleText = agentCrumbBtn.querySelector('.chat-view-project-name')!
    const dt = makeDataTransfer()
    fireEvent.pointerDown(agentTitleText)
    const dragStartFromTitle = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStartFromTitle, 'dataTransfer', { value: dt })
    fireEvent(secondHeader, dragStartFromTitle)

    expect(dragStartFromTitle.defaultPrevented).toBe(false)
    expect(store.getState().draggingLeafId).toBe(secondLeafId)
    expect(dt.effectAllowed).toBe('move')
    expect(dt.getData(CHAT_LEAF_DRAG_MIME)).toBe(secondLeafId)

    // Drop on the left edge of root leaf (with empty getData during dragover like real browsers)
    const restrictedDt = {
      effectAllowed: dt.effectAllowed,
      dropEffect: '',
      types: dt.types,
      getData: () => '',
      setData: () => {},
    } as unknown as DataTransfer
    fireDragEvent(rootLeaf, 'dragover', { clientX: 20, clientY: 300, dataTransfer: restrictedDt })
    expect(restrictedDt.dropEffect).toBe('move')
    expect(screen.getByTestId('inspector-split-drop-left')).toBeTruthy()
    fireDragEvent(rootLeaf, 'drop', { clientX: 20, clientY: 300, dataTransfer: dt })

    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-2', 'ag-1'])
    expect(listLeaves(readStoredChatSplitState().splitTree).map((l) => l.activeTab)).toEqual(['ag-2', 'ag-1'])
    // Both leaf DOM nodes stay mounted with stable IDs across directional reorder
    expect(screen.getByTestId(`chat-split-leaf-${ROOT_LEAF_ID}`)).toBe(rootLeaf)
    expect(screen.getByTestId(`chat-split-leaf-${secondLeafId}`)).toBe(secondLeaf)

    // Drag primary pane from its breadcrumb button onto the left edge of secondary leaf -> [ag-1, ag-2]
    const primaryHeader = within(rootLeaf).getByTestId(`chat-split-drag-${ROOT_LEAF_ID}`)
    const primaryCrumbSpan = within(primaryHeader).getByTestId('primary-crumb-btn').querySelector('span')!
    const dtRoot = makeDataTransfer()
    fireEvent.pointerDown(primaryCrumbSpan)
    const dragStartRoot = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStartRoot, 'dataTransfer', { value: dtRoot })
    fireEvent(primaryHeader, dragStartRoot)

    expect(dragStartRoot.defaultPrevented).toBe(false)
    expect(store.getState().draggingLeafId).toBe(ROOT_LEAF_ID)
    fireDragEvent(secondLeaf, 'dragover', { clientX: 420, clientY: 300, dataTransfer: dtRoot })
    expect(dtRoot.dropEffect).toBe('move')
    expect(screen.getByTestId('inspector-split-drop-left')).toBeTruthy()
    fireDragEvent(secondLeaf, 'drop', { clientX: 420, clientY: 300, dataTransfer: dtRoot })

    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-1', 'ag-2'])
    expect(onOpenInMain).not.toHaveBeenCalled()

    // Center swap on root calls onOpenInMain and does not race by calling onFocusAgent during drop
    const dtSwap = makeDataTransfer()
    fireEvent.pointerDown(agentTitleText)
    const dragStartSwap = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStartSwap, 'dataTransfer', { value: dtSwap })
    fireEvent(secondHeader, dragStartSwap)
    fireDragEvent(rootLeaf, 'dragover', { clientX: 200, clientY: 300, dataTransfer: dtSwap })
    onOpenInMain.mockClear()
    onFocusAgent.mockClear()
    fireDragEvent(rootLeaf, 'drop', { clientX: 200, clientY: 300, dataTransfer: dtSwap })
    expect(onOpenInMain).toHaveBeenCalledWith('ag-2')
    expect(onFocusAgent).not.toHaveBeenCalled()

    // Clicking the breadcrumb button still opens its popover menu normally, and menu carries data-no-drag
    fireEvent.click(agentCrumbBtn)
    const crumbMenu = screen.getByTestId('chat-crumb-menu')
    expect(crumbMenu).toBeTruthy()
    expect(crumbMenu.hasAttribute('data-no-drag')).toBe(true)
    expect(isHeaderInteractiveTarget(crumbMenu.querySelector('button') ?? crumbMenu)).toBe(true)
  })

  it('does not intercept clicks or start drag from interactive header controls', () => {
    const ctx = new Context()
    const slots = new SlotsService(ctx)
    const sessionView = new SessionViewService(ctx)
    const useSessionView = bindSessionView(sessionView)
    const replaceSession = (
      sessionView as unknown as { replace: (patch: Record<string, unknown>) => void }
    ).replace.bind(sessionView)
    replaceSession({
      agentId: 'ag-1',
      sessions: [
        { id: 'ag-1', title: 'Primary Agent', eventCount: 1, updatedAt: 10, project: { name: 'biu', path: '/biu', boundAt: 1 } },
        { id: 'ag-2', title: 'Secondary Agent', eventCount: 1, updatedAt: 20, project: { name: 'biu', path: '/biu', boundAt: 1 } },
      ],
    })
    slots.fill('root', () => null, {
      key: 'root-shell',
      children: { 'chat-split-pane': { kind: 'single' } },
    })
    slots.place('chat-split-pane', function FakeEmbedChat(props: SlotProps) {
      const rec = props.record as { id?: string } | undefined
      return <div data-testid={`fake-embed-${rec?.id}`}>chat:{rec?.id}</div>
    }, { key: 'fake' })

    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-1')
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-2')
    const secondLeafId = listLeaves(store.getState().splitTree)[1]!.id

    render(
      <ChatSplitStage
        store={store}
        sessionSource={sessionView}
        sessionView={sessionView}
        useSessionView={useSessionView}
        primaryAgentId="ag-1"
        slots={slots}
        onOpenInMain={vi.fn()}
      >
        <div data-testid="primary-chat-node">primary</div>
      </ChatSplitStage>,
    )

    const secondLeaf = screen.getByTestId(`chat-split-leaf-${secondLeafId}`)
    const header = secondLeaf.querySelector<HTMLElement>('header.chat-view-header.chat-split-leaf-header')!
    const moreBtn = within(header).getByTestId('chat-header-more')
    const closeBtn = within(header).getByTestId(`chat-split-close-${secondLeafId}`)

    // Browser-style dragstart on header after pressing a button is blocked
    const dt = makeDataTransfer()
    fireEvent.pointerDown(moreBtn)
    const blockedHeaderDrag = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(blockedHeaderDrag, 'dataTransfer', { value: dt })
    fireEvent(header, blockedHeaderDrag)
    expect(blockedHeaderDrag.defaultPrevented).toBe(true)
    expect(store.getState().draggingLeafId).toBeNull()
    expect(dt.getData(CHAT_LEAF_DRAG_MIME)).toBe('')

    // Blocked pointer state is consumed by that dragstart and does NOT stick across subsequent drags
    const dtAfter = makeDataTransfer()
    const nextHeaderDrag = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(nextHeaderDrag, 'dataTransfer', { value: dtAfter })
    fireEvent(header, nextHeaderDrag)
    expect(nextHeaderDrag.defaultPrevented).toBe(false)
    expect(store.getState().draggingLeafId).toBe(secondLeafId)
    fireEvent.dragEnd(header)
    expect(store.getState().draggingLeafId).toBeNull()

    // Synthetic dragstart directly on button/svg target is also blocked
    fireEvent.pointerUp(moreBtn)
    const closeIcon = closeBtn.querySelector('svg') ?? closeBtn
    const blockedIconDrag = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(blockedIconDrag, 'dataTransfer', { value: dt })
    fireEvent(closeIcon, blockedIconDrag)
    expect(blockedIconDrag.defaultPrevented).toBe(true)
    expect(store.getState().draggingLeafId).toBeNull()

    // Normal click on close button still works without drag interference
    fireEvent.click(closeBtn)
    expect(isSplitTree(store.getState().splitTree)).toBe(false)
    expect(screen.queryByTestId('fake-embed-ag-2')).toBeNull()
  })

  it('recognizes interactive controls and disables dragging in single-pane mode', () => {
    const host = document.createElement('div')
    host.innerHTML = [
      '<button type="button"><svg data-icon></svg></button>',
      '<a href="#test">link</a>',
      '<input type="text" />',
      '<textarea></textarea>',
      '<select><option>a</option></select>',
      '<div role="button" data-role-btn>btn</div>',
      '<div contenteditable="true" data-ce-true>edit</div>',
      '<div contenteditable="" data-ce-empty>edit</div>',
      '<div contenteditable="false" data-ce-false>ro</div>',
      '<div class="chat-header-drag-space" data-blank></div>',
      '<button type="button" class="chat-crumb-btn" data-crumb-btn><span data-crumb-label>Agent</span></button>',
      '<button type="button" data-leaf-drag-allowed="" data-allowed-btn><span>Parent</span></button>',
      '<div data-no-drag=""><button type="button" class="chat-crumb-btn" data-blocked-crumb>NoDrag</button></div>',
    ].join('')
    expect(isHeaderInteractiveTarget(host.querySelector('button'))).toBe(true)
    expect(isHeaderInteractiveTarget(host.querySelector('[data-icon]'))).toBe(true)
    expect(isHeaderInteractiveTarget(host.querySelector('a'))).toBe(true)
    expect(isHeaderInteractiveTarget(host.querySelector('input'))).toBe(true)
    expect(isHeaderInteractiveTarget(host.querySelector('textarea'))).toBe(true)
    expect(isHeaderInteractiveTarget(host.querySelector('select'))).toBe(true)
    expect(isHeaderInteractiveTarget(host.querySelector('[data-role-btn]'))).toBe(true)
    expect(isHeaderInteractiveTarget(host.querySelector('[data-ce-true]'))).toBe(true)
    expect(isHeaderInteractiveTarget(host.querySelector('[data-ce-empty]'))).toBe(true)
    expect(isHeaderInteractiveTarget(host.querySelector('[data-ce-false]'))).toBe(false)
    expect(isHeaderInteractiveTarget(host.querySelector('[data-blank]'))).toBe(false)
    expect(isHeaderInteractiveTarget(host.querySelector('[data-crumb-btn]'))).toBe(false)
    expect(isHeaderInteractiveTarget(host.querySelector('[data-crumb-label]'))).toBe(false)
    expect(isHeaderInteractiveTarget(host.querySelector('[data-allowed-btn]'))).toBe(false)
    expect(isHeaderInteractiveTarget(host.querySelector('[data-blocked-crumb]'))).toBe(true)
    expect(isHeaderInteractiveTarget(host)).toBe(false)

    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-1')

    function SingleHeaderHarness() {
      const dragProps = useChatLeafHeaderDragProps({
        leafId: ROOT_LEAF_ID,
        agentId: 'ag-1',
        store,
        enabled: false,
      })
      return <header data-testid="single-header" {...dragProps} />
    }

    render(<SingleHeaderHarness />)
    const singleHeader = screen.getByTestId('single-header')
    expect(singleHeader.getAttribute('draggable')).toBe('false')
    const dt = makeDataTransfer()
    const dragEvent = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragEvent, 'dataTransfer', { value: dt })
    fireEvent(singleHeader, dragEvent)
    expect(dragEvent.defaultPrevented).toBe(true)
    expect(store.getState().draggingLeafId).toBeNull()
  })

  it('preserves restored split panes while sessions load asynchronously and only prunes confirmed deleted agents', () => {
    const seedStore = createChatSplitStore()
    seedStore.getState().syncPrimaryAgent('ag-1')
    seedStore.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-2')
    const leaf2Id = listLeaves(seedStore.getState().splitTree)[1]!.id
    seedStore.getState().splitLeafWithAgent(leaf2Id, 'bottom', 'ag-deleted')
    seedStore.getState().focusLeaf(leaf2Id)

    // Simulate cold start after hard reload: sessions is still [] and primaryAgentId is null
    const ctx = new Context()
    const slots = new SlotsService(ctx)
    const sessionView = new SessionViewService(ctx)
    const useSessionView = bindSessionView(sessionView)
    slots.fill('root', () => null, {
      key: 'root-shell',
      children: { 'chat-split-pane': { kind: 'single' } },
    })
    slots.place('chat-split-pane', function FakeEmbedChat(props: SlotProps) {
      const rec = props.record as { id?: string } | undefined
      return <div data-testid={`fake-embed-${rec?.id}`}>chat:{rec?.id}</div>
    }, { key: 'fake' })

    const reloadedStore = createChatSplitStore(readStoredChatSplitState())
    const { rerender } = render(
      <ChatSplitStage
        store={reloadedStore}
        sessionSource={sessionView}
        sessionView={sessionView}
        useSessionView={useSessionView}
        primaryAgentId={null}
        slots={slots}
        onOpenInMain={vi.fn()}
      >
        <div data-testid="primary-chat-node">primary</div>
      </ChatSplitStage>,
    )

    // Before sessions finish loading, all 3 restored panes remain intact (not cleared!)
    expect(isSplitTree(reloadedStore.getState().splitTree)).toBe(true)
    expect(listLeaves(reloadedStore.getState().splitTree).map((l) => l.activeTab)).toEqual([
      'ag-1',
      'ag-2',
      'ag-deleted',
    ])
    expect(screen.getByTestId('fake-embed-ag-2')).toBeTruthy()
    expect(screen.getByTestId('fake-embed-ag-deleted')).toBeTruthy()
    expect(screen.getByTestId(`chat-split-leaf-${leaf2Id}`).getAttribute('data-focused')).toBe('true')

    // Now sessions finish loading asynchronously: ag-1 and ag-2 exist, ag-deleted is truly gone
    const replaceSession = (
      sessionView as unknown as { replace: (patch: Record<string, unknown>) => void }
    ).replace.bind(sessionView)
    act(() => {
      replaceSession({
        agentId: 'ag-1',
        sessions: [
          { id: 'ag-1', title: 'Primary', eventCount: 1, updatedAt: 10 },
          { id: 'ag-2', title: 'Secondary', eventCount: 1, updatedAt: 20 },
        ],
      })
    })
    rerender(
      <ChatSplitStage
        store={reloadedStore}
        sessionSource={sessionView}
        sessionView={sessionView}
        useSessionView={useSessionView}
        primaryAgentId="ag-1"
        slots={slots}
        onOpenInMain={vi.fn()}
      >
        <div data-testid="primary-chat-node">primary</div>
      </ChatSplitStage>,
    )

    // Deleted agent leaf was gracefully pruned; ag-1 and ag-2 split layout and focus remain intact
    expect(isSplitTree(reloadedStore.getState().splitTree)).toBe(true)
    expect(listLeaves(reloadedStore.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-1', 'ag-2'])
    expect(screen.getByTestId('fake-embed-ag-2')).toBeTruthy()
    expect(screen.queryByTestId('fake-embed-ag-deleted')).toBeNull()
    expect(reloadedStore.getState().focusedLeafId).toBe(leaf2Id)
  })

  it('decouples .chat-split-body scrolling from .chat-pane-embed-composer so composer stays fixed on overscroll bounce', () => {
    const ctx = new Context()
    const slots = new SlotsService(ctx)
    const sessionView = new SessionViewService(ctx)
    const useSessionView = bindSessionView(sessionView)
    const replaceSession = (
      sessionView as unknown as { replace: (patch: Record<string, unknown>) => void }
    ).replace.bind(sessionView)
    replaceSession({
      agentId: 'ag-1',
      sessions: [
        { id: 'ag-1', title: 'Primary', eventCount: 1, updatedAt: 10 },
        { id: 'ag-2', title: 'Secondary', eventCount: 1, updatedAt: 20 },
      ],
    })
    slots.fill('root', () => null, {
      key: 'root-shell',
      children: { 'chat-split-pane': { kind: 'single' } },
    })
    slots.place(
      'chat-split-pane',
      function FakeEmbedChat(props: SlotProps) {
        const rec = props.record as { id?: string } | undefined
        return <div data-testid={`fake-embed-${rec?.id}`}>chat:{rec?.id}</div>
      },
      { key: 'fake' },
    )

    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-1')
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-2')

    render(
      <ChatSplitStage
        store={store}
        sessionSource={sessionView}
        sessionView={sessionView}
        useSessionView={useSessionView}
        primaryAgentId="ag-1"
        slots={slots}
        onOpenInMain={vi.fn()}
      >
        <div data-testid="primary-chat-node">primary</div>
      </ChatSplitStage>,
    )

    // Secondary leaf body must not carry fsdb-right-body (which injects overflow: auto from fsdb.css)
    const splitBody = screen.getByTestId('chat-split-body-ag-2')
    expect(splitBody.classList.contains('chat-split-body')).toBe(true)
    expect(splitBody.classList.contains('fsdb-right-body')).toBe(false)

    // Verify workbench.css layer rules separate scroll container (.chat-stage) from absolute composer
    const workbenchCss = readFileSync(resolve(import.meta.dirname, './workbench.css'), 'utf8')
    const extractLayer = (css: string, layerName: string): string => {
      const marker = `@layer ${layerName} {`
      const start = css.indexOf(marker)
      if (start < 0) return ''
      let depth = 0
      for (let i = start + marker.length - 1; i < css.length; i += 1) {
        const ch = css[i]
        if (ch === '{') depth += 1
        else if (ch === '}') {
          depth -= 1
          if (depth === 0) return css.slice(start + marker.length, i)
        }
      }
      return ''
    }
    const components = extractLayer(workbenchCss, 'components')
    const utilities = extractLayer(workbenchCss, 'utilities')

    expect(components).toMatch(
      /\.chat-split-leaf\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*agent-center;/s,
    )
    expect(components).toMatch(/\.chat-split-body\s*\{[^}]*position:\s*relative;[^}]*overflow:\s*hidden;/s)
    expect(components).not.toMatch(/\.chat-split-body\s*\{[^}]*overflow-y:\s*auto;/s)
    expect(components).toMatch(
      /\.chat-split-body\s*>\s*\.chat-pane-embed\s*\{[^}]*position:\s*relative;[^}]*flex:\s*1 1 0%;[^}]*height:\s*100%;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*padding:\s*0;[^}]*border-radius:\s*0;[^}]*box-sizing:\s*border-box;/s,
    )
    expect(components).toMatch(
      /\.chat-split-body\s+\.chat-overlay-thread\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*flex:\s*1 1 0%;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/s,
    )
    expect(components).toMatch(
      /\.chat-split-body\s+\.chat-stage\s*>\s*\*\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*var\(--biu-chat-max-width\);[^}]*margin-inline:\s*auto;/s,
    )
    expect(components).toMatch(
      /\.chat-split-body\s+\.chat-pane-embed-composer\s*\{[^}]*position:\s*absolute;[^}]*left:\s*0;[^}]*right:\s*0;[^}]*bottom:\s*0;[^}]*padding:\s*0 var\(--biu-pad-page\) calc\(1rem \+ 5px\);/s,
    )
    expect(components).toMatch(
      /\.chat-split-body\s+\.chat-pane-embed-composer\s*>\s*\*\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*var\(--biu-chat-max-width\);[^}]*margin-inline:\s*auto;/s,
    )
    expect(components).toMatch(
      /@container agent-center \(max-width:\s*960px\)\s*\{[^}]*\.chat-split-body \.chat-stage,\s*\.chat-split-body \.chat-pane-embed-composer\s*\{[^}]*--biu-pad-page:\s*clamp\(32px,\s*calc\(\(100cqi - 640px\) \/ 2\),\s*80px\);/s,
    )
    expect(utilities).toMatch(
      /\.chat-split-body\s+\.chat-stage\s*\{[^}]*flex:\s*1 1 0%;[^}]*min-height:\s*0;[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;[^}]*padding-inline:\s*var\(--biu-pad-page\);[^}]*padding-top:\s*0;[^}]*padding-bottom:\s*18rem;/s,
    )

    // Verify web/style.css applies the same wide-page max-width to primary and secondary split leaves
    const styleCss = readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8')
    const styleComponents = extractLayer(styleCss, 'components')
    expect(styleComponents).toMatch(
      /html\[data-wide-page="1"\] \.app-shell-agent \[data-testid="agent-center"\],\s*html\[data-wide-page="1"\] \.app-shell-agent \.chat-split-body,\s*html\[data-wide-page="1"\] \.app-shell-agent \[data-testid="agent-center"\] \.chat-pane\s*\{[^}]*--biu-chat-max-width:\s*none;/s,
    )
  })

  it('prevents duplicate agents via sidebar drag-drop and secondary breadcrumb switch in ChatSplitStage', () => {
    const ctx = new Context()
    const slots = new SlotsService(ctx)
    const sessionView = new SessionViewService(ctx)
    const useSessionView = bindSessionView(sessionView)
    const replaceSession = (
      sessionView as unknown as { replace: (patch: Record<string, unknown>) => void }
    ).replace.bind(sessionView)
    replaceSession({
      agentId: 'ag-1',
      sessions: [
        { id: 'ag-1', title: 'Agent One', eventCount: 1, updatedAt: 10 },
        { id: 'ag-2', title: 'Agent Two', eventCount: 1, updatedAt: 20 },
      ],
    })
    slots.fill('root', () => null, {
      key: 'root-shell',
      children: { 'chat-split-pane': { kind: 'single' } },
    })
    slots.place(
      'chat-split-pane',
      function FakeEmbedChat(props: SlotProps) {
        const rec = props.record as { id?: string } | undefined
        return <div data-testid={`fake-embed-${rec?.id}`}>chat:{rec?.id}</div>
      },
      { key: 'fake' },
    )

    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-1')
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-2')
    const leaf2Id = listLeaves(store.getState().splitTree)[1]!.id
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

    const rootLeaf = screen.getByTestId(`chat-split-leaf-${ROOT_LEAF_ID}`)
    Object.defineProperty(rootLeaf, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 400, height: 600, right: 400, bottom: 600 }),
    })

    // Sidebar drag of already-open ag-2 onto ROOT_LEAF_ID's left edge moves ag-2 left instead of duplicating
    const dtMove = makeDataTransfer()
    setAgentDragPayload(dtMove, 'ag-2')
    store.getState().setDraggingAgentId('ag-2')
    fireDragEvent(rootLeaf, 'dragover', { clientX: 20, clientY: 300, dataTransfer: dtMove })
    fireDragEvent(rootLeaf, 'drop', { clientX: 20, clientY: 300, dataTransfer: dtMove })
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-2', 'ag-1'])
    expect(listLeaves(store.getState().splitTree)).toHaveLength(2)

    // Sidebar drag of already-open ag-2 onto ROOT_LEAF_ID's center swaps them and notifies onOpenInMain('ag-2')
    const dtSwap = makeDataTransfer()
    setAgentDragPayload(dtSwap, 'ag-2')
    store.getState().setDraggingAgentId('ag-2')
    fireDragEvent(rootLeaf, 'dragover', { clientX: 200, clientY: 300, dataTransfer: dtSwap })
    onOpenInMain.mockClear()
    fireDragEvent(rootLeaf, 'drop', { clientX: 200, clientY: 300, dataTransfer: dtSwap })
    expect(onOpenInMain).toHaveBeenCalledWith('ag-2')
    expect(findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-2')
    expect(findLeaf(store.getState().splitTree, leaf2Id)?.activeTab).toBe('ag-1')
    expect(listLeaves(store.getState().splitTree)).toHaveLength(2)

    // Switching secondary leaf (ag-1) to ag-2 via breadcrumb swaps with ROOT_LEAF_ID and notifies onOpenInMain('ag-1')
    onOpenInMain.mockClear()
    const leaf2El = screen.getByTestId(`chat-split-leaf-${leaf2Id}`)
    fireEvent.click(within(leaf2El).getByTestId('chat-crumb-agent'))
    fireEvent.click(screen.getByTestId('chat-crumb-option-ag-2'))
    expect(onOpenInMain).toHaveBeenCalledWith('ag-1')
    expect(findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-1')
    expect(findLeaf(store.getState().splitTree, leaf2Id)?.activeTab).toBe('ag-2')
    expect(listLeaves(store.getState().splitTree)).toHaveLength(2)
  })

  it('resolveActiveSplitSessionRoute focuses secondary/root panes without triggering primary swap', () => {
    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-a')
    // Single pane returns null
    expect(
      resolveActiveSplitSessionRoute(store.getState(), { kind: 'session', agentId: 'ag-a', view: 'chat' }),
    ).toBeNull()

    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-b')
    const leaf2Id = listLeaves(store.getState().splitTree)[1]!.id
    store.getState().focusLeaf(ROOT_LEAF_ID)

    expect(
      resolveActiveSplitSessionRoute(store.getState(), { kind: 'session', agentId: 'ag-b', view: 'chat' }),
    ).toEqual({ action: 'focus-secondary', leafId: leaf2Id })
    expect(
      resolveActiveSplitSessionRoute(store.getState(), { kind: 'session', agentId: 'ag-a', view: 'chat' }),
    ).toBeNull()
    expect(
      resolveActiveSplitSessionRoute(store.getState(), { kind: 'session', agentId: 'ag-c', view: 'chat' }),
    ).toBeNull()
    expect(
      resolveActiveSplitSessionRoute(store.getState(), { kind: 'session', agentId: 'ag-b', view: 'debug' }),
    ).toBeNull()
    expect(
      resolveActiveSplitSessionRoute(store.getState(), {
        kind: 'session',
        agentId: 'ag-b',
        view: 'chat',
        workbenchContent: { kind: 'home' },
      }),
    ).toBeNull()

    store.getState().focusLeaf(leaf2Id)
    expect(
      resolveActiveSplitSessionRoute(store.getState(), { kind: 'session', agentId: 'ag-a', view: 'chat' }),
    ).toEqual({ action: 'focus-root', leafId: ROOT_LEAF_ID })
  })

  it('clicking second split pane or sidebar link to open secondary agent never swaps panes', async () => {
    // Route dedup key must exactly match parseAppPath output including view: 'chat'
    expect(getAppRouteKey('/agents/ag-b')).toBe(JSON.stringify(parseAppPath('/agents/ag-b')))
    expect(getAppRouteKey('/agents/ag-b')).toContain('"view":"chat"')

    const ctx = new Context()
    const slots = new SlotsService(ctx)
    const sessionView = new SessionViewService(ctx)
    const useSessionView = bindSessionView(sessionView)
    const replaceSession = (
      sessionView as unknown as { replace: (patch: Record<string, unknown>) => void }
    ).replace.bind(sessionView)
    replaceSession({
      agentId: 'ag-a',
      sessions: [
        { id: 'ag-a', title: 'Agent A', eventCount: 1, updatedAt: 10 },
        { id: 'ag-b', title: 'Agent B', eventCount: 1, updatedAt: 20 },
        { id: 'ag-c', title: 'Agent C', eventCount: 1, updatedAt: 30 },
      ],
    })
    const applyRouteSpy = vi.spyOn(sessionView, 'applyRoute').mockImplementation(async (route) => {
      if (route.kind === 'session') {
        replaceSession({ agentId: route.agentId })
      }
    })
    slots.fill('root', () => null, {
      key: 'root-shell',
      children: { 'chat-split-pane': { kind: 'single' } },
    })
    slots.place(
      'chat-split-pane',
      function FakeEmbedChat(props: SlotProps) {
        const rec = props.record as { id?: string } | undefined
        return (
          <button type="button" data-testid={`fake-embed-${rec?.id}`}>
            chat:{rec?.id}
          </button>
        )
      },
      { key: 'fake' },
    )

    const store = createChatSplitStore()
    store.getState().syncPrimaryAgent('ag-a')
    store.getState().splitLeafWithAgent(ROOT_LEAF_ID, 'right', 'ag-b')
    store.getState().focusLeaf(ROOT_LEAF_ID)
    const leaf2Id = listLeaves(store.getState().splitTree)[1]!.id

    function ShellSplitRouteHarness() {
      const location = useLocation()
      const navigate = useNavigate()
      const lastAppliedRouteKeyRef = useRef<string>('')
      const primaryAgentId = useSessionViewValue(sessionView, (s) => s.agentId)

      useEffect(() => {
        const route = parseAppPath(location.pathname)
        const routeKey = getAppRouteKey(location.pathname)
        if (route.kind === 'auth' || route.kind === 'channel') {
          lastAppliedRouteKeyRef.current = routeKey
          return
        }
        if (lastAppliedRouteKeyRef.current === routeKey) return
        lastAppliedRouteKeyRef.current = routeKey
        const splitState = store.getState()
        const splitRouteAction = resolveActiveSplitSessionRoute(splitState, route)
        if (splitRouteAction?.action === 'focus-secondary') {
          if (splitState.focusedLeafId !== splitRouteAction.leafId) {
            store.getState().focusLeaf(splitRouteAction.leafId)
          }
          return
        }
        if (splitRouteAction?.action === 'focus-root') {
          store.getState().focusLeaf(splitRouteAction.leafId)
        }
        void sessionView.applyRoute(route)
      }, [location.pathname])

      const handleOpenInMain = useCallback(
        (targetAgentId: string) => {
          if (isSplitTree(store.getState().splitTree)) {
            store.getState().syncPrimaryAgent(targetAgentId)
          }
          navigate(sessionAppPath(targetAgentId))
        },
        [navigate],
      )

      const handleFocusAgent = useCallback(
        (targetAgentId: string) => {
          const splitState = store.getState()
          if (!isSplitTree(splitState.splitTree)) return
          const nextPath = sessionAppPath(targetAgentId)
          if (location.pathname === nextPath) return
          const rootAgent = findLeaf(splitState.splitTree, ROOT_LEAF_ID)?.activeTab?.trim() || ''
          const shouldSyncPrimary = targetAgentId === rootAgent && sessionView.get().agentId !== rootAgent
          if (!shouldSyncPrimary) {
            lastAppliedRouteKeyRef.current = getAppRouteKey(nextPath)
          }
          navigate(nextPath, { replace: true })
        },
        [location.pathname, navigate],
      )

      return (
        <div>
          <div data-testid="loc">{location.pathname}</div>
          <nav>
            <Link to="/agents/ag-a" data-testid="sidebar-ag-a">A</Link>
            <Link to="/agents/ag-b" data-testid="sidebar-ag-b">B</Link>
            <Link to="/agents/ag-c" data-testid="sidebar-ag-c">C</Link>
          </nav>
          <ChatSplitStage
            store={store}
            sessionSource={sessionView}
            sessionView={sessionView}
            useSessionView={useSessionView}
            primaryAgentId={primaryAgentId}
            slots={slots}
            onOpenInMain={handleOpenInMain}
            onFocusAgent={handleFocusAgent}
          >
            <button type="button" data-testid="primary-chat-node">
              primary:{primaryAgentId}
            </button>
          </ChatSplitStage>
        </div>
      )
    }

    render(
      <MemoryRouter initialEntries={['/agents/ag-a']}>
        <ShellSplitRouteHarness />
      </MemoryRouter>,
    )

    // Initial mount applies /agents/ag-a once
    expect(applyRouteSpy).toHaveBeenCalledTimes(1)
    applyRouteSpy.mockClear()

    // 1. Clicking inside second pane (ag-b) updates focus and URL to /agents/ag-b without swapping or calling applyRoute
    fireEvent.pointerDown(screen.getByTestId('fake-embed-ag-b'))
    fireEvent.focus(screen.getByTestId('fake-embed-ag-b'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(store.getState().focusedLeafId).toBe(leaf2Id)
    expect(screen.getByTestId('loc').textContent).toBe('/agents/ag-b')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-a', 'ag-b'])
    expect(findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-a')
    expect(findLeaf(store.getState().splitTree, leaf2Id)?.activeTab).toBe('ag-b')
    expect(sessionView.get().agentId).toBe('ag-a')
    expect(applyRouteSpy).not.toHaveBeenCalled()

    // 2. Repeatedly clicking back and forth between pane 1 and pane 2 keeps both panes rock solid
    for (let i = 0; i < 4; i += 1) {
      fireEvent.pointerDown(screen.getByTestId('primary-chat-node'))
      fireEvent.focus(screen.getByTestId('primary-chat-node'))
      expect(store.getState().focusedLeafId).toBe(ROOT_LEAF_ID)
      expect(screen.getByTestId('loc').textContent).toBe('/agents/ag-a')
      expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-a', 'ag-b'])

      fireEvent.pointerDown(screen.getByTestId('fake-embed-ag-b'))
      fireEvent.focus(screen.getByTestId('fake-embed-ag-b'))
      expect(store.getState().focusedLeafId).toBe(leaf2Id)
      expect(screen.getByTestId('loc').textContent).toBe('/agents/ag-b')
      expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-a', 'ag-b'])
    }
    expect(sessionView.get().agentId).toBe('ag-a')
    expect(applyRouteSpy).not.toHaveBeenCalled()

    // 3. Clicking sidebar link to root agent (ag-a) focuses ROOT_LEAF_ID without swapping
    fireEvent.click(screen.getByTestId('sidebar-ag-a'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(store.getState().focusedLeafId).toBe(ROOT_LEAF_ID)
    expect(screen.getByTestId('loc').textContent).toBe('/agents/ag-a')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-a', 'ag-b'])
    applyRouteSpy.mockClear()

    // 4. Clicking sidebar link to already-open secondary agent (ag-b) focuses leaf2 instead of swapping
    fireEvent.click(screen.getByTestId('sidebar-ag-b'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(store.getState().focusedLeafId).toBe(leaf2Id)
    expect(screen.getByTestId('loc').textContent).toBe('/agents/ag-b')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-a', 'ag-b'])
    expect(sessionView.get().agentId).toBe('ag-a')
    expect(applyRouteSpy).not.toHaveBeenCalled()

    // 5. Clicking sidebar link to a brand new agent (ag-c) replaces ROOT_LEAF_ID and leaves leaf2 (ag-b) intact
    fireEvent.click(screen.getByTestId('sidebar-ag-c'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(applyRouteSpy).toHaveBeenCalledTimes(1)
    expect(sessionView.get().agentId).toBe('ag-c')
    expect(listLeaves(store.getState().splitTree).map((l) => l.activeTab)).toEqual(['ag-c', 'ag-b'])
    expect(findLeaf(store.getState().splitTree, ROOT_LEAF_ID)?.activeTab).toBe('ag-c')
    expect(findLeaf(store.getState().splitTree, leaf2Id)?.activeTab).toBe('ag-b')
  })
})
