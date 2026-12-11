/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Editor } from '@tiptap/core'
import { DecorationSet } from '@tiptap/pm/view'
import * as Y from 'yjs'
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness'
import {
  absolutePositionToRelativePosition,
  yCursorPluginKey,
  ySyncPluginKey,
} from '@tiptap/y-tiptap'
import { recordEditorExtensions } from './kit.ts'
import { hasRemoteAwarenessCollaborators } from './yjs-agent-awareness.ts'

function createCollabEditor(opts: {
  document: Y.Doc
  awareness?: Awareness
  user?: { name: string; color: string }
  field?: string
}) {
  return new Editor({
    extensions: recordEditorExtensions({
      collaboration: {
        document: opts.document,
        field: opts.field,
        awareness: opts.awareness,
        user: opts.user,
      },
    }),
  })
}

function bridgeDocs(docA: Y.Doc, docB: Y.Doc, originAtoB = 'ws-remote', originBtoA = 'ws-remote') {
  const onA = (update: Uint8Array, origin: unknown) => {
    if (origin === originBtoA) return
    Y.applyUpdate(docB, update, originAtoB)
  }
  const onB = (update: Uint8Array, origin: unknown) => {
    if (origin === originAtoB) return
    Y.applyUpdate(docA, update, originBtoA)
  }
  docA.on('update', onA)
  docB.on('update', onB)
  return () => {
    docA.off('update', onA)
    docB.off('update', onB)
  }
}

test('recordEditorExtensions({ collaboration }) syncs two TipTap instances cleanly and disables StarterKit undoRedo', () => {
  const docA = new Y.Doc()
  const docB = new Y.Doc()
  const unbridge = bridgeDocs(docA, docB)

  const editorA = createCollabEditor({ document: docA })
  const editorB = createCollabEditor({ document: docB })
  try {
    // StarterKit undoRedo must be disabled when collaboration is active
    assert.equal(
      editorA.extensionManager.extensions.some((ext) => ext.name === 'undoRedo'),
      false,
    )
    assert.equal(
      editorA.extensionManager.extensions.some((ext) => ext.name === 'collaboration'),
      true,
    )

    editorA.commands.setContent('<p>Hello from A</p><p>Second line</p>')
    assert.equal(editorB.getText(), editorA.getText())
    assert.match(editorB.getText(), /Hello from A/)
    assert.match(editorB.getText(), /Second line/)

    // Edits in B sync back to A
    editorB.commands.insertContentAt(editorB.state.doc.content.size - 1, ' + edited by B')
    assert.equal(editorA.getText(), editorB.getText())
    assert.match(editorA.getText(), /edited by B/)
  } finally {
    unbridge()
    editorA.destroy()
    editorB.destroy()
    docA.destroy()
    docB.destroy()
  }
})

test('agent-originated Yjs updates trigger exact .page-agent-edit highlights while non-agent remote updates do not', () => {
  const userDoc = new Y.Doc()
  const agentDoc = new Y.Doc()
  const peerDoc = new Y.Doc()

  const userEditor = createCollabEditor({ document: userDoc })
  const agentEditor = createCollabEditor({ document: agentDoc })
  const peerEditor = createCollabEditor({ document: peerDoc })
  try {
    // Seed 3 paragraphs in userDoc and sync to agentDoc & peerDoc
    userEditor.commands.setContent(
      '<p>第一段保持不变</p><p>第二段旧表述</p><p>第三段保持不变</p>',
    )
    const initial = Y.encodeStateAsUpdate(userDoc)
    Y.applyUpdate(agentDoc, initial, 'ws-remote')
    Y.applyUpdate(peerDoc, initial, 'ws-remote')

    // 1. Agent edits ONLY paragraph 2
    const svBeforeAgent = Y.encodeStateVector(userDoc)
    let p2From = 0
    let p2To = 0
    agentEditor.state.doc.descendants((node, pos) => {
      if (node.isTextblock && node.textContent === '第二段旧表述') {
        p2From = pos + 1
        p2To = pos + node.nodeSize - 1
      }
    })
    assert.ok(p2To > p2From)
    agentEditor.commands.insertContentAt({ from: p2From, to: p2To }, '第二段AI润色版')

    const agentUpdate = Y.encodeStateAsUpdate(agentDoc, svBeforeAgent)
    Y.applyUpdate(userDoc, agentUpdate, 'agent')

    const highlighted = [...userEditor.view.dom.querySelectorAll('.page-agent-edit')].map(
      (el) => el.textContent,
    )
    assert.ok(highlighted.length >= 1, 'agent edit should produce .page-agent-edit highlights')
    assert.equal(highlighted.join(''), 'AI润色版')
    assert.equal(highlighted.some((t) => (t ?? '').includes('第一段')), false)
    assert.equal(highlighted.some((t) => (t ?? '').includes('第三段')), false)

    // 2. Non-agent remote update (ws-remote) must NOT replace/trigger agent highlights
    Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(userDoc, Y.encodeStateVector(peerDoc)), 'ws-remote')
    const svBeforePeer = Y.encodeStateVector(userDoc)
    peerEditor.commands.insertContentAt(peerEditor.state.doc.content.size - 1, '（同事补充）')
    const peerUpdate = Y.encodeStateAsUpdate(peerDoc, svBeforePeer)
    Y.applyUpdate(userDoc, peerUpdate, 'ws-remote')

    const highlightedAfterPeer = [...userEditor.view.dom.querySelectorAll('.page-agent-edit')].map(
      (el) => el.textContent,
    )
    assert.equal(
      highlightedAfterPeer.some((t) => (t ?? '').includes('同事补充')),
      false,
      'ws-remote edit must not be highlighted as agent edit',
    )

    // 3. Disjoint multi-paragraph Agent edit (P1 and P3, leaving P2 untouched) highlights only P1 & P3
    Y.applyUpdate(agentDoc, Y.encodeStateAsUpdate(userDoc, Y.encodeStateVector(agentDoc)), 'ws-remote')
    const svBeforeDisjoint = Y.encodeStateVector(userDoc)
    const tr = agentEditor.state.tr
    // Insert at end of P1 and end of P3 in one ProseMirror transaction
    const p1Node = agentEditor.state.doc.child(0)
    const p1End = p1Node.nodeSize - 1
    const p3End = agentEditor.state.doc.content.size - 1
    tr.insertText('·A1', p1End)
    tr.insertText('·A3', tr.mapping.map(p3End))
    agentEditor.view.dispatch(tr)

    const disjointUpdate = Y.encodeStateAsUpdate(agentDoc, svBeforeDisjoint)
    Y.applyUpdate(userDoc, disjointUpdate, 'agent')

    const disjointMarks = [...userEditor.view.dom.querySelectorAll('.page-agent-edit')].map(
      (el) => el.textContent,
    )
    assert.deepEqual(disjointMarks, ['·A1', '·A3'])
    assert.equal(
      disjointMarks.some((t) => (t ?? '').includes('第二段')),
      false,
      'untouched middle paragraph must not be highlighted',
    )
  } finally {
    userEditor.destroy()
    agentEditor.destroy()
    peerEditor.destroy()
    userDoc.destroy()
    agentDoc.destroy()
    peerDoc.destroy()
  }
})

test('y-undo only reverts local edits and never reverts Agent or remote collaborator edits', () => {
  const userDoc = new Y.Doc()
  const agentDoc = new Y.Doc()
  const peerDoc = new Y.Doc()

  const userEditor = createCollabEditor({ document: userDoc })
  const agentEditor = createCollabEditor({ document: agentDoc })
  const peerEditor = createCollabEditor({ document: peerDoc })

  try {
    // Seed base document from remote so initial content isn't on user's local undo stack
    peerEditor.commands.setContent('<p>Paragraph One</p><p>Paragraph Two</p><p>Paragraph Three</p>')
    const seed = Y.encodeStateAsUpdate(peerDoc)
    Y.applyUpdate(userDoc, seed, 'ws-remote')
    Y.applyUpdate(agentDoc, seed, 'ws-remote')

    // 1. Local user edits Paragraph One
    const p1End = userEditor.state.doc.child(0).nodeSize - 1
    userEditor.commands.insertContentAt(p1End, ' [LocalEdit]')
    assert.match(userEditor.getText(), /Paragraph One \[LocalEdit\]/)

    // Sync user edit out to agentDoc and peerDoc
    Y.applyUpdate(agentDoc, Y.encodeStateAsUpdate(userDoc, Y.encodeStateVector(agentDoc)), 'ws-remote')
    Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(userDoc, Y.encodeStateVector(peerDoc)), 'ws-remote')

    // 2. Agent edits Paragraph Two
    const svBeforeAgent = Y.encodeStateVector(userDoc)
    let p2End = 0
    agentEditor.state.doc.descendants((node, pos) => {
      if (node.isTextblock && node.textContent === 'Paragraph Two') {
        p2End = pos + node.nodeSize - 1
      }
    })
    agentEditor.commands.insertContentAt(p2End, ' [AgentEdit]')
    Y.applyUpdate(userDoc, Y.encodeStateAsUpdate(agentDoc, svBeforeAgent), 'agent')

    // 3. Peer edits Paragraph Three
    Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(userDoc, Y.encodeStateVector(peerDoc)), 'ws-remote')
    const svBeforePeer = Y.encodeStateVector(userDoc)
    peerEditor.commands.insertContentAt(peerEditor.state.doc.content.size - 1, ' [PeerEdit]')
    Y.applyUpdate(userDoc, Y.encodeStateAsUpdate(peerDoc, svBeforePeer), 'ws-remote')

    assert.match(userEditor.getText(), /\[LocalEdit\]/)
    assert.match(userEditor.getText(), /\[AgentEdit\]/)
    assert.match(userEditor.getText(), /\[PeerEdit\]/)

    // 4. Local user triggers Undo -> ONLY [LocalEdit] is reverted!
    const undone = userEditor.commands.undo()
    assert.equal(undone, true)
    assert.doesNotMatch(userEditor.getText(), /\[LocalEdit\]/)
    assert.match(userEditor.getText(), /\[AgentEdit\]/, 'Agent edit must survive local undo')
    assert.match(userEditor.getText(), /\[PeerEdit\]/, 'Remote peer edit must survive local undo')
  } finally {
    userEditor.destroy()
    agentEditor.destroy()
    peerEditor.destroy()
    userDoc.destroy()
    agentDoc.destroy()
    peerDoc.destroy()
  }
})

test('createYjsAwarenessCursorExtension renders zero decorations in solo mode and renders remote cursors only when a peer joins', () => {
  const docA = new Y.Doc()
  const docB = new Y.Doc()
  const unbridge = bridgeDocs(docA, docB)

  const awarenessA = new Awareness(docA)
  const awarenessB = new Awareness(docB)

  const editorA = createCollabEditor({
    document: docA,
    awareness: awarenessA,
    user: { name: 'Alice', color: '#3b82f6' },
  })
  const editorB = createCollabEditor({
    document: docB,
    awareness: awarenessB,
    user: { name: 'Bob', color: '#ef4444' },
  })

  try {
    editorA.commands.setContent('<p>Collaborative paragraph for cursors</p>')

    // 1. Solo mode: awarenessA only knows about local client -> zero overhead, empty DecorationSet
    assert.equal(hasRemoteAwarenessCollaborators(awarenessA), false)
    assert.equal(yCursorPluginKey.getState(editorA.state), DecorationSet.empty)
    assert.equal(editorA.view.dom.querySelectorAll('.ProseMirror-yjs-cursor').length, 0)

    // 2. Remote peer Bob publishes cursor & selection in awarenessB -> synced into awarenessA
    const syncStateB = ySyncPluginKey.getState(editorB.state)
    assert.ok(syncStateB)
    const anchor = absolutePositionToRelativePosition(2, syncStateB.type, syncStateB.binding.mapping)
    const head = absolutePositionToRelativePosition(10, syncStateB.type, syncStateB.binding.mapping)
    awarenessB.setLocalState({
      user: { name: 'Bob', color: '#ef4444' },
      cursor: {
        anchor: Y.relativePositionToJSON(anchor),
        head: Y.relativePositionToJSON(head),
      },
    })

    const awUpdate = encodeAwarenessUpdate(awarenessB, [docB.clientID])
    applyAwarenessUpdate(awarenessA, awUpdate, 'ws-remote')

    assert.equal(hasRemoteAwarenessCollaborators(awarenessA), true)
    const cursors = [...editorA.view.dom.querySelectorAll('.ProseMirror-yjs-cursor')]
    assert.equal(cursors.length, 1)
    assert.match(cursors[0]?.textContent ?? '', /Bob/)
    assert.ok(editorA.view.dom.querySelector('.ProseMirror-yjs-selection'))

    // 3. Remote peer disconnects -> back to zero-overhead solo mode with zero cursor decorations
    removeAwarenessStates(awarenessA, [docB.clientID], 'ws-remote')
    assert.equal(hasRemoteAwarenessCollaborators(awarenessA), false)
    assert.equal(yCursorPluginKey.getState(editorA.state), DecorationSet.empty)
    assert.equal(editorA.view.dom.querySelectorAll('.ProseMirror-yjs-cursor').length, 0)
    assert.equal(editorA.view.dom.querySelectorAll('.ProseMirror-yjs-selection').length, 0)
  } finally {
    unbridge()
    editorA.destroy()
    editorB.destroy()
    awarenessA.destroy()
    awarenessB.destroy()
    docA.destroy()
    docB.destroy()
  }
})

test('simultaneous dual cursors: Alice & Bob both see each other cursors while typing concurrently on the same paragraph', () => {
  const docA = new Y.Doc({ gc: true })
  const docB = new Y.Doc({ gc: true })
  const unbridgeDocs = bridgeDocs(docA, docB)
  const awarenessA = new Awareness(docA)
  const awarenessB = new Awareness(docB)

  // Bridge awareness bidirectionally just like /ws/yjs
  const onAwA = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === 'ws-remote') return
    const changed = [...added, ...updated, ...removed]
    if (changed.length > 0) {
      applyAwarenessUpdate(awarenessB, encodeAwarenessUpdate(awarenessA, changed), 'ws-remote')
    }
  }
  const onAwB = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === 'ws-remote') return
    const changed = [...added, ...updated, ...removed]
    if (changed.length > 0) {
      applyAwarenessUpdate(awarenessA, encodeAwarenessUpdate(awarenessB, changed), 'ws-remote')
    }
  }
  awarenessA.on('update', onAwA)
  awarenessB.on('update', onAwB)

  const editorA = createCollabEditor({
    document: docA,
    awareness: awarenessA,
    user: { name: 'Alice', color: '#2563eb' },
  })
  const editorB = createCollabEditor({
    document: docB,
    awareness: awarenessB,
    user: { name: 'Bob', color: '#d97706' },
  })

  try {
    editorA.commands.setContent('<p>Hello collaborative world</p>')

    // Exchange initial user awareness so both editors leave solo mode (just like SUBSCRIBED replay)
    applyAwarenessUpdate(awarenessB, encodeAwarenessUpdate(awarenessA, [docA.clientID]), 'ws-remote')
    applyAwarenessUpdate(awarenessA, encodeAwarenessUpdate(awarenessB, [docB.clientID]), 'ws-remote')

    // Simulate both users simultaneously focused at different positions on the SAME paragraph
    const syncA = ySyncPluginKey.getState(editorA.state)!
    const syncB = ySyncPluginKey.getState(editorB.state)!
    const posA = absolutePositionToRelativePosition(6, syncA.type, syncA.binding.mapping)
    const posB = absolutePositionToRelativePosition(19, syncB.type, syncB.binding.mapping)
    awarenessA.setLocalState({
      user: { name: 'Alice', color: '#2563eb' },
      cursor: { anchor: Y.relativePositionToJSON(posA), head: Y.relativePositionToJSON(posA) },
    })
    awarenessB.setLocalState({
      user: { name: 'Bob', color: '#d97706' },
      cursor: { anchor: Y.relativePositionToJSON(posB), head: Y.relativePositionToJSON(posB) },
    })

    // Both editors MUST simultaneously render the remote collaborator's cursor & name label
    const cursorsOnA = [...editorA.view.dom.querySelectorAll('.ProseMirror-yjs-cursor')]
    const cursorsOnB = [...editorB.view.dom.querySelectorAll('.ProseMirror-yjs-cursor')]
    assert.equal(cursorsOnA.length, 1, 'Editor A must display Bob cursor')
    assert.equal(cursorsOnB.length, 1, 'Editor B must display Alice cursor')
    assert.match(cursorsOnA[0]?.textContent ?? '', /Bob/)
    assert.match(cursorsOnB[0]?.textContent ?? '', /Alice/)

    // Concurrent edits from BOTH Alice and Bob on the same paragraph converge cleanly
    editorA.commands.insertContentAt(6, ' [A]')
    editorB.commands.insertContentAt(editorB.state.doc.content.size - 1, ' [B]')
    assert.equal(editorA.getText(), editorB.getText())
    assert.match(editorA.getText(), /\[A\]/)
    assert.match(editorA.getText(), /\[B\]/)

    // Both remote cursors remain intact after concurrent typing
    assert.equal(editorA.view.dom.querySelectorAll('.ProseMirror-yjs-cursor').length, 1)
    assert.equal(editorB.view.dom.querySelectorAll('.ProseMirror-yjs-cursor').length, 1)
    assert.ok(editorA.view.dom.querySelector('.ProseMirror-yjs-cursor-label'))

    // Bob disconnects -> Alice immediately loses Bob's cursor
    removeAwarenessStates(awarenessB, [docB.clientID], 'local')
    assert.equal(editorA.view.dom.querySelectorAll('.ProseMirror-yjs-cursor').length, 0)
  } finally {
    awarenessA.off('update', onAwA)
    awarenessB.off('update', onAwB)
    unbridgeDocs()
    editorA.destroy()
    editorB.destroy()
    awarenessA.destroy()
    awarenessB.destroy()
    docA.destroy()
    docB.destroy()
  }
})

test('editor.css exempts remote collaborator cursor blocks from content-visibility clipping', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const css = readFileSync(resolve(process.cwd(), 'packages/core-editor/src/web/editor.css'), 'utf8')
  assert.match(
    css,
    /\.page-editor-doc \.tiptap>:has\([^)]*\.ProseMirror-yjs-cursor[^)]*\.ProseMirror-yjs-selection[^)]*\)[^{]*\{content-visibility:visible\}/,
  )
  assert.match(css, /\.ProseMirror-yjs-cursor-label/)
})
