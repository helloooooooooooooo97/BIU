import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { undoDepth } from '@tiptap/pm/history'
import { editorNodeBlockId, type EditorDoc } from '@biu/type-file-system/editor-doc'
import { recordEditorExtensions } from './kit.ts'
import {
  editorDocSignatureIncremental,
  serializePmDocIncremental,
} from './block-id.ts'
import { setEditorComments } from './comment-plugin.ts'
import { applyEditorFind, FIND_PLUGIN } from './find-plugin.ts'
import { getLivePageEditor } from './editor-live-instance.ts'
import { RecordEditor } from './record-editor.tsx'
import {
  LARGE_DOC_HISTORY_MAX_ENTRIES,
  LARGE_DOC_WINDOW_SIZE,
  createLargeDocHistory,
  createLargeDocWindow,
  estimateBlockIndexAtOffset,
  findBlocksMatchingQuery,
  findFirstChangedBlockIndex,
  isLargeDoc,
  mergeWindowSliceIntoFullDoc,
  needsWindowSlide,
  popLargeDocRedo,
  popLargeDocUndo,
  pushLargeDocHistory,
  sliceWindowDoc,
  slideLargeDocWindow,
} from './large-doc-window.ts'
import { computeEditorDocPatchChunked } from '../../../core-file-system/src/web/use-browser-mutations.ts'
import { listEditorBlocks, writeEditorContent } from '@biu/host-storage/editor-content'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'

afterEach(() => {
  cleanup()
})

function build10kDoc(blocks = 10_000): EditorDoc {
  return {
    type: 'doc',
    content: Array.from({ length: blocks }, (_, i) =>
      i % 50 === 0
        ? {
            type: 'heading',
            attrs: { level: 2, blockId: `blk${String(i).padStart(5, '0')}` },
            content: [{ type: 'text', text: `Section ${i / 50}: 万块大文档章节` }],
          }
        : {
            type: 'paragraph',
            attrs: { blockId: `blk${String(i).padStart(5, '0')}` },
            content: [{ type: 'text', text: `Paragraph ${i}: quick brown fox jumps over lazy dog 万块文档性能测试 ${i}` }],
          },
    ),
  }
}

test('large-doc-window activates above threshold, preserves untouched refs on merge, and slides cleanly', () => {
  const smallDoc = build10kDoc(120)
  assert.equal(isLargeDoc(smallDoc), false)
  const smallWin = createLargeDocWindow(smallDoc, 0)
  assert.equal(smallWin.active, false)

  const bigDoc = build10kDoc(10_000)
  assert.equal(isLargeDoc(bigDoc), true)
  const win = createLargeDocWindow(bigDoc, 0)
  assert.equal(win.active, true)
  assert.equal(win.start, 0)
  assert.equal(win.end, LARGE_DOC_WINDOW_SIZE)
  assert.equal(win.beforeHeight, 0)
  assert.ok(win.afterHeight > 300_000)

  // Edit 1 block in slice and merge back — untouched 9,999 blocks keep reference identity
  const slice = sliceWindowDoc(win)
  assert.equal(slice.content.length, LARGE_DOC_WINDOW_SIZE)
  const editedSlice: EditorDoc = {
    type: 'doc',
    content: slice.content.map((node, i) =>
      i === 5 ? { ...node, content: [{ type: 'text', text: 'Edited paragraph 5' }] } : node,
    ),
  }
  const merged = mergeWindowSliceIntoFullDoc(win, editedSlice)
  let shared = 0
  for (let i = 0; i < 10_000; i += 1) {
    if (merged.fullDoc.content[i] === bigDoc.content[i]) shared += 1
  }
  assert.equal(shared, 9_999)

  // Slide to block 5000 (middle of 10,000-block doc)
  assert.equal(needsWindowSlide(merged, 5000), true)
  const { next: slid, changed } = slideLargeDocWindow(merged, null, 5000)
  assert.equal(changed, true)
  assert.ok(slid.start <= 5000 && slid.end > 5000)
  assert.equal(slid.end - slid.start, LARGE_DOC_WINDOW_SIZE)
  assert.ok(slid.beforeHeight > 100_000)
  assert.ok(slid.afterHeight > 100_000)

  // Scroll offset -> block index mapping
  const mappedIdx = estimateBlockIndexAtOffset(slid, slid.beforeHeight + 100)
  assert.ok(Math.abs(mappedIdx - slid.start) < 20)

  // Full-doc search across all 10,000 blocks
  const matches = findBlocksMatchingQuery(slid.fullDoc, 'quick brown fox')
  assert.equal(matches.length, 9_799) // 10000 - 200 headings - 1 edited paragraph
})

test('10,000-block windowed editor, O(1) comments, capped find & incremental backend patch benchmark', async () => {
  const BLOCKS = 10_000
  const fullDoc = build10kDoc(BLOCKS)

  // 1. Windowed mount of 10,000-block document (only 160 blocks mounted into ProseMirror!)
  const tMount = performance.now()
  let win = createLargeDocWindow(fullDoc, 5000)
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: sliceWindowDoc(win),
  })
  const windowedMountMs = performance.now() - tMount
  assert.equal(editor.state.doc.childCount, LARGE_DOC_WINDOW_SIZE)

  try {
    // 2. Attach 40 open comment threads (O(1) per-block Tier 0 fast path!)
    const threads = Array.from({ length: 40 }, (_, i) => {
      const idx = win.start + i * 3 + 1
      return {
        id: `cmt-${i}`,
        status: 'open' as const,
        anchor: {
          blockId: `blk${String(idx).padStart(5, '0')}`,
          offset: 0,
          quote: `Paragraph ${idx}`,
          originalQuote: `Paragraph ${idx}`,
          prefix: '',
          suffix: ': quick',
        },
      }
    })
    const tComments = performance.now()
    setEditorComments(editor, threads, 'cmt-0')
    const set40CommentsMs = performance.now() - tComments

    // 3. Full-doc search across 10,000 blocks + local window find highlight
    const tFind = performance.now()
    const fullMatches = findBlocksMatchingQuery(win.fullDoc, 'quick')
    const findRes = applyEditorFind(editor, 'quick', 0)
    const find10kMs = performance.now() - tFind
    assert.ok(fullMatches.length > 9_000)
    assert.ok(findRes.total > 100)

    // 4. 40 consecutive keystrokes in the middle of 10,000 blocks
    const midPos = Math.floor(editor.state.doc.content.size / 2)
    const keyTimes: number[] = []
    for (let k = 0; k < 40; k += 1) {
      const t0 = performance.now()
      editor.view.dispatch(editor.state.tr.insertText('x', midPos + k))
      keyTimes.push(performance.now() - t0)
    }
    const avgKeyMs = keyTimes.reduce((s, v) => s + v, 0) / keyTimes.length
    const p95KeyMs = [...keyTimes].sort((a, b) => a - b)[Math.floor(keyTimes.length * 0.95)]!

    // 5. Enter / block split inside the 10,000-block windowed doc
    const tSplit = performance.now()
    editor.view.dispatch(editor.state.tr.split(midPos + 10))
    const enterSplitMs = performance.now() - tSplit
    assert.equal(editor.state.doc.childCount, LARGE_DOC_WINDOW_SIZE + 1)

    // 6. Merge edited window back into 10,000-block fullDoc + incremental sig + chunked patch
    const tMerge = performance.now()
    const editedSlice = serializePmDocIncremental(editor.state.doc)
    win = mergeWindowSliceIntoFullDoc(win, editedSlice)
    const sigAfter = editorDocSignatureIncremental(win.fullDoc)
    const mergeAndSigMs = performance.now() - tMerge
    assert.equal(win.totalBlocks, BLOCKS + 1)
    assert.ok(sigAfter.length > 0)

    const tPatch = performance.now()
    const patch = await computeEditorDocPatchChunked(fullDoc, win.fullDoc)
    const patchMs = performance.now() - tPatch
    assert.ok(patch)

    // 7. Slide window to block 8500
    const tSlide = performance.now()
    const { next: slidWin, changed } = slideLargeDocWindow(win, null, 8500)
    assert.equal(changed, true)
    editor.commands.setContent(sliceWindowDoc(slidWin), { emitUpdate: false })
    const slideMs = performance.now() - tSlide
    assert.equal(editor.state.doc.childCount, LARGE_DOC_WINDOW_SIZE)

    // 8. Backend SQLite 10,000-block writeEditorContent (initial + incremental patch fast-path)
    const db = openAndMigrateBiu(':memory:')
    const tDbInit = performance.now()
    const w1 = writeEditorContent(db, '/pages', 'big-10k', '', { doc: fullDoc })
    const dbInitMs = performance.now() - tDbInit

    const tDbPatch = performance.now()
    const w2 = writeEditorContent(db, '/pages', 'big-10k', '', {
      expectedVersion: w1.version,
      patch,
    })
    const dbPatchMs = performance.now() - tDbPatch
    assert.equal(w2.version, 2)
    assert.equal(listEditorBlocks(db, '/pages', 'big-10k').length, BLOCKS + 1)
    db.close()

    console.log(
      '=== 10,000-BLOCK WINDOWED EDITOR BENCHMARK ===\n' +
        JSON.stringify(
          {
            totalBlocks: BLOCKS,
            mountedWindowBlocks: LARGE_DOC_WINDOW_SIZE,
            windowedMount10kMs: Number(windowedMountMs.toFixed(2)),
            set40CommentsMs: Number(set40CommentsMs.toFixed(2)),
            fullDocFind10kMs: Number(find10kMs.toFixed(2)),
            keystrokeAvgMs: Number(avgKeyMs.toFixed(2)),
            keystrokeP95Ms: Number(p95KeyMs.toFixed(2)),
            enterSplitMs: Number(enterSplitMs.toFixed(2)),
            mergeAndSig10kMs: Number(mergeAndSigMs.toFixed(2)),
            computePatch10kMs: Number(patchMs.toFixed(2)),
            windowSlideTo8500Ms: Number(slideMs.toFixed(2)),
            backendInitial10kMs: Number(dbInitMs.toFixed(2)),
            backendPatch10kMs: Number(dbPatchMs.toFixed(2)),
          },
          null,
          2,
        ),
    )

    assert.ok(windowedMountMs < 500, `expected <500ms windowed mount, got ${windowedMountMs.toFixed(2)}ms`)
    assert.ok(set40CommentsMs < 50, `expected <50ms comments resolve, got ${set40CommentsMs.toFixed(2)}ms`)
    assert.ok(avgKeyMs < 10, `expected <10ms avg keystroke, got ${avgKeyMs.toFixed(2)}ms`)
  } finally {
    editor.destroy()
  }
})

test('find-plugin caps rendered decorations to <=200 while preserving full hit count on large docs', () => {
  const doc = build10kDoc(600)
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: doc,
  })
  try {
    const res = applyEditorFind(editor, 'quick', 250)
    assert.equal(res.total, 588)
    assert.equal(res.index, 250)
    const state = FIND_PLUGIN.getState(editor.state)
    const decos = state?.set.find() ?? []
    assert.ok(decos.length <= 200, `expected <=200 find decorations, got ${decos.length}`)
  } finally {
    editor.destroy()
  }
})

function extractCommittedDoc(payload: unknown): EditorDoc | null {
  const rec = payload as { doc?: EditorDoc } | null | undefined
  return rec && rec.doc && rec.doc.type === 'doc' && Array.isArray(rec.doc.content) ? rec.doc : null
}

function assertUniqueBlockIds(doc: EditorDoc, expectedCount: number) {
  assert.equal(doc.content.length, expectedCount)
  const ids = doc.content.map((node) => editorNodeBlockId(node))
  const unique = new Set(ids)
  assert.equal(unique.size, expectedCount, `expected ${expectedCount} unique blockIds, got ${unique.size}`)
}

function scrollDocToBlockIndex(
  scrollHost: HTMLElement,
  docEl: HTMLElement,
  doc: EditorDoc,
  targetBlockIndex: number,
) {
  const refWin = createLargeDocWindow(doc, targetBlockIndex)
  let offsetY = 0
  for (let i = 0; i < targetBlockIndex; i += 1) {
    offsetY += refWin.heights[i] ?? 34
  }
  const blockMid = offsetY + (refWin.heights[targetBlockIndex] ?? 34) * 0.5
  Object.defineProperty(scrollHost, 'clientHeight', { configurable: true, value: 600 })
  scrollHost.getBoundingClientRect = () =>
    ({
      top: 0,
      bottom: 600,
      left: 0,
      right: 800,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect
  docEl.getBoundingClientRect = () =>
    ({
      top: 300 - blockMid,
      bottom: 300 - blockMid + 20_000,
      left: 0,
      right: 800,
      width: 800,
      height: 20_000,
      x: 0,
      y: 300 - blockMid,
      toJSON: () => ({}),
    }) as DOMRect
  fireEvent.scroll(scrollHost)
}

test('LargeDocHistory helper tracks structural snapshots, caps depth at 50, and round-trips undo/redo', () => {
  const baseDoc = build10kDoc(350)
  let history = createLargeDocHistory()
  let prev = baseDoc

  for (let i = 0; i < LARGE_DOC_HISTORY_MAX_ENTRIES + 5; i += 1) {
    const next: EditorDoc = {
      type: 'doc',
      content: prev.content.map((node, idx) =>
        idx === i ? { ...node, content: [{ type: 'text', text: `Edit #${i}` }] } : node,
      ),
    }
    const changedIdx = findFirstChangedBlockIndex(prev, next, 0, LARGE_DOC_WINDOW_SIZE)
    assert.equal(changedIdx, i)
    history = pushLargeDocHistory(history, prev, next, changedIdx)
    prev = next
  }

  assert.equal(history.undoStack.length, LARGE_DOC_HISTORY_MAX_ENTRIES)
  assert.equal(history.redoStack.length, 0)

  // Pushing identical doc is a no-op
  const unchanged = pushLargeDocHistory(history, prev, prev, 0)
  assert.equal(unchanged, history)

  // Pop undo -> redo round-trip
  const undone = popLargeDocUndo(history, prev)
  assert.ok(undone)
  assert.equal(undone.entry.focusBlockIndex, LARGE_DOC_HISTORY_MAX_ENTRIES + 4)
  assert.equal(undone.history.undoStack.length, LARGE_DOC_HISTORY_MAX_ENTRIES - 1)
  assert.equal(undone.history.redoStack.length, 1)

  const redone = popLargeDocRedo(undone.history, undone.entry.fullDoc)
  assert.ok(redone)
  assert.equal(redone.entry.fullDoc, prev)
  assert.equal(redone.entry.focusBlockIndex, LARGE_DOC_HISTORY_MAX_ENTRIES + 4)
  assert.equal(redone.history.undoStack.length, LARGE_DOC_HISTORY_MAX_ENTRIES)
  assert.equal(redone.history.redoStack.length, 0)
})

test('Bug 2 regression: Cmd+Z after sliding 350-block window never overwrites blocks 170..329 or duplicates blockIds, and cross-window undo/redo restores Block #0 cleanly', async () => {
  const initialDoc = build10kDoc(350)
  const committed: unknown[] = []

  const { container } = render(
    <div data-testid="scroll-parent" style={{ overflowY: 'auto', height: 600 }}>
      <RecordEditor
        path="/pages/bug2-undo"
        record={{ id: 'bug2-undo', title: 'Bug 2 回归' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value=""
        doc={initialDoc}
        writable
        onChange={(payload) => committed.push(payload)}
      />
    </div>,
  )

  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="page-editor"]'))
    assert.equal(container.querySelector('.page-editor-doc')?.getAttribute('data-doc-windowed'), '1')
  })

  const editor = getLivePageEditor()
  assert.ok(editor)
  assert.equal(editor.state.doc.childCount, LARGE_DOC_WINDOW_SIZE)
  assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00000')
  const originalBlock0Text = editor.state.doc.firstChild?.textContent ?? ''

  // 1. Edit Block #0 in window [0..160)
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText('EDITED-B0 ', 1))
  })
  assert.ok(undoDepth(editor.state) > 0)
  assert.equal(editor.state.doc.firstChild?.textContent, `EDITED-B0 ${originalBlock0Text}`)

  // 2. Scroll to Block #250 -> slides window from [0..160) to [170..330)
  const scrollHost = container.querySelector('[data-testid="scroll-parent"]') as HTMLElement
  const docEl = container.querySelector('.page-editor-doc') as HTMLElement
  assert.ok(scrollHost && docEl)

  act(() => {
    scrollDocToBlockIndex(scrollHost, docEl, initialDoc, 250)
  })
  await waitFor(() => {
    assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00170')
  })
  assert.equal(editor.state.doc.childCount, LARGE_DOC_WINDOW_SIZE)
  assert.equal(editor.state.doc.lastChild?.attrs.blockId, 'blk00329')

  // Window-local ProseMirror history MUST be cleanly reset on slide (zero stale ReplaceSteps from [0..160)!)
  assert.equal(undoDepth(editor.state), 0)
  assert.equal(editor.can().undo(), false)
  // Direct PM undo command cannot corrupt [170..329] with [0..159]
  assert.equal(editor.commands.undo(), false)
  assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00170')
  assert.equal(editor.state.doc.lastChild?.attrs.blockId, 'blk00329')

  // Flush the edit commit on blur first so we also inspect the post-edit 350-block fullDoc
  act(() => {
    fireEvent.blur(editor.view.dom)
  })
  await waitFor(() => {
    assert.equal(committed.length, 1)
  })
  const afterSlideDoc = extractCommittedDoc(committed[0])
  assert.ok(afterSlideDoc)
  assertUniqueBlockIds(afterSlideDoc, 350)
  assert.equal(afterSlideDoc.content[0]?.content?.[0]?.text, `EDITED-B0 ${originalBlock0Text}`)
  for (let i = 170; i < 330; i += 1) {
    assert.equal(editorNodeBlockId(afterSlideDoc.content[i]!), `blk${String(i).padStart(5, '0')}`)
  }

  // 3. Press Cmd+Z while in window [170..330) -> cross-window undo restores Block #0 cleanly!
  act(() => {
    fireEvent.keyDown(editor.view.dom, { key: 'z', code: 'KeyZ', metaKey: true })
  })
  assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00000')
  assert.equal(editor.state.doc.firstChild?.textContent, originalBlock0Text)
  assert.equal(undoDepth(editor.state), 0)

  // Flush committed doc after cross-window undo and verify ALL 350 blocks + blocks 170..329 are 100% intact
  act(() => {
    fireEvent.blur(editor.view.dom)
  })
  await waitFor(() => {
    assert.equal(committed.length, 2)
  })
  const afterUndoDoc = extractCommittedDoc(committed[1])
  assert.ok(afterUndoDoc)
  assertUniqueBlockIds(afterUndoDoc, 350)
  assert.equal(afterUndoDoc.content[0]?.content?.[0]?.text, originalBlock0Text)
  for (let i = 170; i < 330; i += 1) {
    assert.equal(editorNodeBlockId(afterUndoDoc.content[i]!), `blk${String(i).padStart(5, '0')}`)
    assert.equal(
      afterUndoDoc.content[i]?.content?.[0]?.text,
      initialDoc.content[i]?.content?.[0]?.text,
    )
  }

  // 4. Press Cmd+Shift+Z -> cross-window redo restores the Block #0 edit cleanly!
  act(() => {
    fireEvent.keyDown(editor.view.dom, { key: 'Z', code: 'KeyZ', metaKey: true, shiftKey: true })
  })
  assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00000')
  assert.equal(editor.state.doc.firstChild?.textContent, `EDITED-B0 ${originalBlock0Text}`)

  act(() => {
    fireEvent.blur(editor.view.dom)
  })
  await waitFor(() => {
    assert.equal(committed.length, 3)
  })
  const afterRedoDoc = extractCommittedDoc(committed[2])
  assert.ok(afterRedoDoc)
  assertUniqueBlockIds(afterRedoDoc, 350)
  assert.equal(afterRedoDoc.content[0]?.content?.[0]?.text, `EDITED-B0 ${originalBlock0Text}`)
  for (let i = 170; i < 330; i += 1) {
    assert.equal(editorNodeBlockId(afterRedoDoc.content[i]!), `blk${String(i).padStart(5, '0')}`)
    assert.equal(
      afterRedoDoc.content[i]?.content?.[0]?.text,
      initialDoc.content[i]?.content?.[0]?.text,
    )
  }
})

test('window-local ProseMirror undo takes priority before cross-window undo, new edits clear redo stack, and record switch resets history', async () => {
  const docA = build10kDoc(350)
  const docB = build10kDoc(350)

  const { container, rerender } = render(
    <div data-testid="scroll-parent-2" style={{ overflowY: 'auto', height: 600 }}>
      <RecordEditor
        path="/pages/bug2-priority-a"
        record={{ id: 'bug2-priority-a', title: 'Doc A' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value=""
        doc={docA}
        writable
      />
    </div>,
  )

  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="page-editor"]'))
  })
  const editor = getLivePageEditor()
  assert.ok(editor)
  const originalBlock0Text = editor.state.doc.firstChild?.textContent ?? ''

  // Edit Block #0 -> slide to Block #250 -> edit Block #170 (first block in window [170..330))
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText('EDIT-A0 ', 1))
  })
  const scrollHost = container.querySelector('[data-testid="scroll-parent-2"]') as HTMLElement
  const docEl = container.querySelector('.page-editor-doc') as HTMLElement
  act(() => {
    scrollDocToBlockIndex(scrollHost, docEl, docA, 250)
  })
  await waitFor(() => {
    assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00170')
  })
  const originalBlock170Text = editor.state.doc.firstChild?.textContent ?? ''
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText('EDIT-A170 ', 1))
  })
  assert.ok(undoDepth(editor.state) > 0)
  assert.equal(editor.state.doc.firstChild?.textContent, `EDIT-A170 ${originalBlock170Text}`)

  // 1st Mod+Z: window-local PM history handles it (stays in [170..330), reverts Block #170)
  // Note: prosemirror-keymap resolves Mod to Ctrl on non-Mac platforms (including jsdom)
  const modInit = /Mac|iPhone|iPad|iPod/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }
  act(() => {
    fireEvent.keyDown(editor.view.dom, { key: 'z', code: 'KeyZ', ...modInit })
  })
  assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00170')
  assert.equal(editor.state.doc.firstChild?.textContent, originalBlock170Text)
  assert.equal(undoDepth(editor.state), 0)

  // 2nd Mod+Z: window-local depth is 0 -> falls through to cross-window undo (jumps to Block #0 and reverts EDIT-A0)
  act(() => {
    fireEvent.keyDown(editor.view.dom, { key: 'z', code: 'KeyZ', ...modInit })
  })
  assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00000')
  assert.equal(editor.state.doc.firstChild?.textContent, originalBlock0Text)

  // Typing a new edit clears the cross-window redo stack (Mod+Shift+Z must NOT resurrect EDIT-A0)
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText('NEW-EDIT ', 1))
  })
  act(() => {
    fireEvent.keyDown(editor.view.dom, { key: 'Z', code: 'KeyZ', shiftKey: true, ...modInit })
  })
  assert.equal(editor.state.doc.firstChild?.textContent, `NEW-EDIT ${originalBlock0Text}`)

  // Slide to Block #250 so NEW-EDIT is pushed to cross-window undo stack, then switch record.id -> history MUST clear
  act(() => {
    scrollDocToBlockIndex(scrollHost, docEl, docA, 250)
  })
  await waitFor(() => {
    assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00170')
  })

  rerender(
    <div data-testid="scroll-parent-2" style={{ overflowY: 'auto', height: 600 }}>
      <RecordEditor
        path="/pages/bug2-priority-b"
        record={{ id: 'bug2-priority-b', title: 'Doc B' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value=""
        doc={docB}
        writable
      />
    </div>,
  )
  await waitFor(() => {
    assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00000')
    assert.equal(editor.state.doc.firstChild?.textContent, originalBlock0Text)
  })

  // Cmd+Z on Doc B MUST NOT resurrect Doc A's history
  act(() => {
    fireEvent.keyDown(editor.view.dom, { key: 'z', code: 'KeyZ', metaKey: true })
  })
  assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00000')
  assert.equal(editor.state.doc.firstChild?.textContent, originalBlock0Text)
})

test('cross-window undo still works when commitEditorChange flushes before sliding away from the edited window', async () => {
  const initialDoc = build10kDoc(350)
  const committed: unknown[] = []

  const { container } = render(
    <div data-testid="scroll-parent-3" style={{ overflowY: 'auto', height: 600 }}>
      <RecordEditor
        path="/pages/bug2-commit-before-slide"
        record={{ id: 'bug2-commit-before-slide', title: 'Commit before slide' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value=""
        doc={initialDoc}
        writable
        onChange={(payload) => committed.push(payload)}
      />
    </div>,
  )

  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="page-editor"]'))
  })
  const editor = getLivePageEditor()
  assert.ok(editor)
  const originalBlock0Text = editor.state.doc.firstChild?.textContent ?? ''

  // Edit Block #0 and commit BEFORE scrolling away
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText('COMMITTED-B0 ', 1))
  })
  act(() => {
    fireEvent.blur(editor.view.dom)
  })
  await waitFor(() => {
    assert.equal(committed.length, 1)
  })

  // Scroll to Block #250 after commit already merged docWindowRef.current.fullDoc
  const scrollHost = container.querySelector('[data-testid="scroll-parent-3"]') as HTMLElement
  const docEl = container.querySelector('.page-editor-doc') as HTMLElement
  act(() => {
    scrollDocToBlockIndex(scrollHost, docEl, initialDoc, 250)
  })
  await waitFor(() => {
    assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00170')
  })
  assert.equal(undoDepth(editor.state), 0)

  // Press Cmd+Z -> MUST still undo COMMITTED-B0 back to original Block #0 with all 350 blockIds unique!
  act(() => {
    fireEvent.keyDown(editor.view.dom, { key: 'z', code: 'KeyZ', metaKey: true })
  })
  assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00000')
  assert.equal(editor.state.doc.firstChild?.textContent, originalBlock0Text)

  act(() => {
    fireEvent.blur(editor.view.dom)
  })
  await waitFor(() => {
    assert.equal(committed.length, 2)
  })
  const undoneDoc = extractCommittedDoc(committed[1])
  assert.ok(undoneDoc)
  assertUniqueBlockIds(undoneDoc, 350)
  assert.equal(undoneDoc.content[0]?.content?.[0]?.text, originalBlock0Text)
  assert.equal(undoneDoc.content[250]?.content?.[0]?.text, initialDoc.content[250]?.content?.[0]?.text)

  // Press Mod+Y (alternative redo shortcut) -> redoes COMMITTED-B0 cleanly
  act(() => {
    fireEvent.keyDown(editor.view.dom, { key: 'y', code: 'KeyY', ctrlKey: true })
  })
  assert.equal(editor.state.doc.firstChild?.attrs.blockId, 'blk00000')
  assert.equal(editor.state.doc.firstChild?.textContent, `COMMITTED-B0 ${originalBlock0Text}`)
})
