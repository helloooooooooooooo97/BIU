import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { cleanup } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import { recordEditorExtensions } from './kit.ts'
import {
  editorDocSignatureIncremental,
  serializePmDocIncremental,
} from './block-id.ts'
import { setEditorComments } from './comment-plugin.ts'
import { applyEditorFind, FIND_PLUGIN } from './find-plugin.ts'
import {
  LARGE_DOC_WINDOW_SIZE,
  createLargeDocWindow,
  estimateBlockIndexAtOffset,
  findBlocksMatchingQuery,
  isLargeDoc,
  mergeWindowSliceIntoFullDoc,
  needsWindowSlide,
  sliceWindowDoc,
  slideLargeDocWindow,
} from './large-doc-window.ts'
import { computeEditorDocPatchChunked } from '../../../core-file-system/src/web/use-browser-mutations.ts'
import { listEditorBlocks, writeEditorContent } from '../../../host-plugin-loader/src/host/editor-content.ts'
import { openAndMigrateBiu } from '@biu/host-plugin-loader/data-dir'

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
