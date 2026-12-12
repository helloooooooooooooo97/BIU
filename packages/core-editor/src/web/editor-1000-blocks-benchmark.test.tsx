import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import * as Y from 'yjs'
import type { EditorDoc, EditorNode } from '@biu/type-file-system/editor-doc'
import { editorDocToYDoc, reconcileEditorDocIntoYDoc } from '@biu/host-storage/yjs-doc-codec'
import { assertEditorInvariants } from './invariant-checker.ts'
import { recordEditorExtensions } from './kit.ts'
import {
  editorDocSignatureIncremental,
  nodeBlockId,
  serializePmDocIncremental,
} from './block-id.ts'
import { setEditorComments } from './comment-plugin.ts'
import { applyEditorFind } from './find-plugin.ts'
import { setPageBlockPluginPhase, takePageBlockFence, usePageBlockPluginPhase } from './page-block-meta.ts'
import { injectPageBlockPlugin } from './page-block-plugin-host.ts'
import { PageBlockMissing } from './page-plugin-host.tsx'
import { hostThemeCss } from './sandbox/runtime.ts'

afterEach(() => {
  cleanup()
})

/** Legacy O(N^2) takePageBlockFence (split('\n') + full scan to EOF on every block) for before/after comparison */
function legacyTakePageBlockFence(src: string) {
  const PAGE_BLOCK_OPEN = /^:::(?:editorBlock|pageBlock)(?:\s+\{([^}]*)\})?\s*(?:<!--.*?-->\s*)?$/
  const FENCE_CLOSE = /^:::\s*(?:<!--.*?-->\s*)?$/
  const lines = src.split('\n')
  const head = PAGE_BLOCK_OPEN.exec(lines[0] ?? '')
  if (!head) return null
  const closes: number[] = []
  for (let i = 1; i < lines.length; i += 1) {
    if (FENCE_CLOSE.test(lines[i] ?? '')) closes.push(i)
  }
  if (!closes.length) return null
  const looksOuter = (closeAt: number) => {
    let i = closeAt + 1
    while (i < lines.length && !String(lines[i] ?? '').trim()) i += 1
    if (i >= lines.length) return true
    return /^(:::((editorBlock|pageBlock|cell|slide|table|row|th|td|code)\b|$)|`{3,}|#{1,6}\s)/.test(String(lines[i] ?? ''))
  }
  const end = closes.find(looksOuter) ?? closes[closes.length - 1]!
  return {
    raw: lines.slice(0, end + 1).join('\n'),
    header: head[1] ?? '',
    body: lines.slice(1, end).join('\n'),
  }
}

test('1000-block editor performance benchmark: before vs after', () => {
  const COUNT = 1000
  const blocks = Array.from(
    { length: COUNT },
    (_, i) => `:::editorBlock {kind=card plugin=plugin-${i % 10} id=blk${String(i).padStart(6, '0')}}\n{"title":"Block ${i}","value":${i}}\n:::`,
  )
  const docMd = blocks.join('\n\n')

  // 1. Markdown fence tokenizer: 1000 blocks (legacy O(N^2) vs optimized O(N))
  let posLegacy = 0
  let countLegacy = 0
  const tTokBefore = performance.now()
  while (posLegacy < docMd.length) {
    const start = docMd.indexOf(':::editorBlock', posLegacy)
    if (start < 0) break
    const taken = legacyTakePageBlockFence(docMd.slice(start))
    assert.ok(taken)
    countLegacy += 1
    posLegacy = start + taken.raw.length
  }
  const tokBeforeMs = performance.now() - tTokBefore

  let posOpt = 0
  let countOpt = 0
  const tTokAfter = performance.now()
  while (posOpt < docMd.length) {
    const start = docMd.indexOf(':::editorBlock', posOpt)
    if (start < 0) break
    const taken = takePageBlockFence(docMd.slice(start))
    assert.ok(taken)
    countOpt += 1
    posOpt = start + taken.raw.length
  }
  const tokAfterMs = performance.now() - tTokAfter
  assert.equal(countLegacy, COUNT)
  assert.equal(countOpt, COUNT)

  // 2. injectPageBlockPlugin on a 25-node subtree × 200 blocks (O(M) single DFS, 0 querySelector)
  const hosts = Array.from({ length: 200 }, (_, i) => {
    const host = document.createElement('div')
    for (let j = 0; j < 25; j += 1) {
      const child = document.createElement('div')
      child.textContent = `cell-${i}-${j}`
      host.appendChild(child)
    }
    return host
  })
  const tInject = performance.now()
  for (const host of hosts) injectPageBlockPlugin(host, 'page-card')
  const inject200Ms = performance.now() - tInject
  assert.equal(hosts[0]!.firstElementChild?.getAttribute('data-biu-plugin'), 'page-card')

  // 3. Per-plugin phase subscription: updating 1 plugin among 1000 blocks wakes only its 100 blocks (not 1000)
  let phaseRenders = 0
  function PhaseProbe({ plugin }: { plugin: string }) {
    phaseRenders += 1
    const phase = usePageBlockPluginPhase(plugin)
    return <span data-phase={phase} />
  }
  const view = render(
    <div>
      {Array.from({ length: COUNT }, (_, i) => (
        <PhaseProbe key={i} plugin={`bench-plugin-${i % 10}`} />
      ))}
    </div>,
  )
  phaseRenders = 0
  act(() => {
    setPageBlockPluginPhase('bench-plugin-0', 'loading')
    setPageBlockPluginPhase('bench-plugin-0', 'ready')
  })
  const scopedPhaseRenders = phaseRenders
  // Only the 100 blocks belonging to bench-plugin-0 re-rendered (vs 2000 under global phaseVersion!)
  assert.equal(scopedPhaseRenders, 100)
  setPageBlockPluginPhase('bench-plugin-0', 'idle')
  view.unmount()

  // 4. Lightweight PageBlockMissing: mounting 200 missing blocks without CodeMirror
  const tMissing = performance.now()
  const missingView = render(
    <div>
      {Array.from({ length: 200 }, (_, i) => (
        <PageBlockMissing key={i} kind="card" plugin="plugin-x" data={{ title: `Missing ${i}` }} phase="missing" />
      ))}
    </div>,
  )
  const missing200Ms = performance.now() - tMissing
  assert.equal(missingView.container.querySelectorAll('[data-testid="page-source-editor"]').length, 200)
  missingView.unmount()

  // 5. hostThemeCss cached across 1000 calls
  const tTheme = performance.now()
  let lastCss = ''
  for (let i = 0; i < COUNT; i += 1) lastCss = hostThemeCss()
  const theme1000Ms = performance.now() - tTheme
  assert.ok(lastCss.includes(':host'))

  console.log(
    '=== 1000-BLOCK EDITOR BENCHMARK ===\n' +
      JSON.stringify(
        {
          tokenize1000BlocksBeforeMs: Number(tokBeforeMs.toFixed(2)),
          tokenize1000BlocksAfterMs: Number(tokAfterMs.toFixed(2)),
          tokenizeSpeedup: `${(tokBeforeMs / Math.max(0.01, tokAfterMs)).toFixed(1)}x`,
          inject200SubtreesMs: Number(inject200Ms.toFixed(2)),
          phaseFanoutBefore: 2000,
          phaseFanoutAfter: scopedPhaseRenders,
          missing200BlocksMs: Number(missing200Ms.toFixed(2)),
          hostThemeCss1000CallsMs: Number(theme1000Ms.toFixed(2)),
        },
        null,
        2,
      ),
  )

  assert.ok(tokAfterMs < tokBeforeMs / 5, `expected >=5x tokenize speedup, got ${tokBeforeMs}ms -> ${tokAfterMs}ms`)
})

test('1000-block ProseMirror keystroke & incremental serialization benchmark (O(ChangedRange) plugins)', () => {
  const BLOCKS = 1000
  const content = Array.from({ length: BLOCKS }, (_, i) => ({
    type: 'paragraph',
    attrs: { blockId: `blk${String(i).padStart(5, '0')}` },
    content: [{ type: 'text', text: `Paragraph ${i}: quick brown fox jumps over lazy dog ${i}` }],
  }))
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: { type: 'doc', content },
  })
  try {
    // Attach 40 open comment highlights across the 1000-block doc
    const threads = Array.from({ length: 40 }, (_, i) => ({
      id: `cmt-${i}`,
      status: 'open' as const,
      anchor: {
        blockId: `blk${String(i * 20).padStart(5, '0')}`,
        offset: 0,
        quote: `Paragraph ${i * 20}`,
        originalQuote: `Paragraph ${i * 20}`,
        prefix: '',
        suffix: ': quick',
      },
    }))
    setEditorComments(editor, threads, 'cmt-0')
    applyEditorFind(editor, 'quick', 0)

    const initialDoc = serializePmDocIncremental(editor.state.doc)
    const initialSig = editorDocSignatureIncremental(initialDoc)
    assert.equal(initialDoc.content.length, BLOCKS)

    // Measure 40 consecutive character insertions in the middle of the 1000-block doc
    const midPos = Math.floor(editor.state.doc.content.size / 2)
    const tKeys = performance.now()
    for (let k = 0; k < 40; k += 1) {
      editor.view.dispatch(editor.state.tr.insertText('x', midPos + k))
    }
    const keysTotalMs = performance.now() - tKeys
    const avgKeystrokeMs = keysTotalMs / 40

    // Verify incremental serialization shares 999/1000 EditorNode references
    const tSer = performance.now()
    const afterDoc = serializePmDocIncremental(editor.state.doc)
    const afterSig = editorDocSignatureIncremental(afterDoc)
    const incrementalSerMs = performance.now() - tSer

    let sharedRefs = 0
    for (let i = 0; i < BLOCKS; i += 1) {
      if (initialDoc.content[i] === afterDoc.content[i]) sharedRefs += 1
    }

    // Verify blockIds remain unique after a block split (Enter) in the middle
    editor.view.dispatch(editor.state.tr.split(midPos + 10))
    assert.equal(editor.state.doc.childCount, BLOCKS + 1)
    const seenIds = new Set<string>()
    editor.state.doc.forEach((node) => {
      const id = nodeBlockId(node)
      assert.ok(id, 'every block must have a blockId')
      seenIds.add(id)
    })
    assert.equal(seenIds.size, BLOCKS + 1)

    console.log(
      '=== 1000-BLOCK PROSEMIRROR KEYSTROKE BENCHMARK ===\n' +
        JSON.stringify(
          {
            blocks: BLOCKS,
            openComments: 40,
            keystrokes: 40,
            keysTotalMs: Number(keysTotalMs.toFixed(2)),
            avgKeystrokeMs: Number(avgKeystrokeMs.toFixed(2)),
            incrementalSerAndSigMs: Number(incrementalSerMs.toFixed(2)),
            sharedEditorNodeRefs: `${sharedRefs}/${BLOCKS}`,
          },
          null,
          2,
        ),
    )

    assert.notEqual(afterSig, initialSig)
    assert.equal(sharedRefs, BLOCKS - 1)
    assert.ok(avgKeystrokeMs < 15, `expected fast O(ChangedRange) keystrokes (<15ms/key), got ${avgKeystrokeMs.toFixed(2)}ms`)
  } finally {
    editor.destroy()
  }
})

test('2000-block single-truth Yjs Collaboration cold hydration, keystroke & Agent delta benchmark gate', () => {
  const BLOCKS = 2000
  const content: EditorNode[] = []
  const paragraphEntries: Array<{ index: number; blockId: string }> = []
  const typeCounts = {
    paragraph: 0,
    heading: 0,
    codeBlock: 0,
    columns: 0,
    editorBlock: 0,
  }

  for (let i = 0; i < BLOCKS; i += 1) {
    const blockId = `blk${String(i).padStart(5, '0')}`
    if (i % 20 === 0) {
      typeCounts.heading += 1
      content.push({
        type: 'heading',
        attrs: { level: ((i / 20) % 3) + 1, blockId },
        content: [{ type: 'text', text: `Section Heading ${i}` }],
      })
    } else if (i % 25 === 0) {
      typeCounts.codeBlock += 1
      content.push({
        type: 'codeBlock',
        attrs: { language: 'typescript', blockId },
        content: [{ type: 'text', text: `export const block_${i} = ${i}` }],
      })
    } else if (i % 40 === 1) {
      typeCounts.columns += 1
      const colIdA = `col${String(i).padStart(4, '0')}a`
      const colIdB = `col${String(i).padStart(4, '0')}b`
      const paraIdA = `clp${String(i).padStart(4, '0')}a`
      const paraIdB = `clp${String(i).padStart(4, '0')}b`
      content.push({
        type: 'columns',
        attrs: { blockId },
        content: [
          {
            type: 'column',
            attrs: { blockId: colIdA },
            content: [
              {
                type: 'paragraph',
                attrs: { blockId: paraIdA },
                content: [{ type: 'text', text: `Column ${i} left cell` }],
              },
            ],
          },
          {
            type: 'column',
            attrs: { blockId: colIdB },
            content: [
              {
                type: 'paragraph',
                attrs: { blockId: paraIdB },
                content: [{ type: 'text', text: `Column ${i} right cell` }],
              },
            ],
          },
        ],
      })
    } else if (i % 50 === 2) {
      typeCounts.editorBlock += 1
      content.push({
        type: 'editorBlock',
        attrs: {
          blockId,
          id: blockId,
          kind: 'card',
          plugin: `bench-plugin-${i % 5}`,
          data: { title: `Card Block ${i}`, value: i },
        },
      })
    } else {
      typeCounts.paragraph += 1
      paragraphEntries.push({ index: i, blockId })
      content.push({
        type: 'paragraph',
        attrs: { blockId },
        content: [{ type: 'text', text: `Paragraph ${i}: quick brown fox jumps over lazy dog ${i}` }],
      })
    }
  }

  const doc2000: EditorDoc = { type: 'doc', content }
  const seedYDoc = editorDocToYDoc(doc2000)
  const snapshot = Y.encodeStateAsUpdate(seedYDoc)
  const clientYDoc = new Y.Doc({ gc: true })
  const serverYDoc = new Y.Doc({ gc: true })
  Y.applyUpdate(serverYDoc, snapshot, 'seed')

  let editor: Editor | null = null
  try {
    // 1. Cold hydration into single-truth TipTap Collaboration editor (no sliding window!)
    const tHydrate = performance.now()
    Y.applyUpdate(clientYDoc, snapshot, 'prefetch')
    editor = new Editor({
      extensions: recordEditorExtensions({ collaboration: { document: clientYDoc } }),
    })
    const coldHydrationMs = performance.now() - tHydrate

    assert.equal(editor.state.doc.childCount, BLOCKS, 'all 2000 top-level blocks must live in single-truth editor.state.doc')
    assertEditorInvariants(editor.state, { label: '2000-block-cold-hydration' })

    // 2. Attach 40 active open comment highlights + applyEditorFind highlights across the 2000-block doc
    const commentStride = Math.floor(paragraphEntries.length / 40)
    const threads = Array.from({ length: 40 }, (_, k) => {
      const entry = paragraphEntries[k * commentStride]!
      return {
        id: `cmt-2k-${k}`,
        status: 'open' as const,
        anchor: {
          blockId: entry.blockId,
          offset: 0,
          quote: `Paragraph ${entry.index}`,
          originalQuote: `Paragraph ${entry.index}`,
          prefix: '',
          suffix: ': quick',
        },
      }
    })
    setEditorComments(editor, threads, 'cmt-2k-0')
    applyEditorFind(editor, 'quick', 0)

    // 3. Measure 40 consecutive keystrokes in the middle of the 2000-block doc
    const midEntry = paragraphEntries[Math.floor(paragraphEntries.length / 2)]!
    let midTextPos = -1
    editor.state.doc.forEach((node, offset) => {
      if (midTextPos < 0 && node.attrs.blockId === midEntry.blockId) {
        midTextPos = offset + 1 + Math.min(12, node.content.size)
      }
    })
    assert.ok(midTextPos > 0, 'must locate middle paragraph position')

    const tKeys = performance.now()
    for (let k = 0; k < 40; k += 1) {
      editor.view.dispatch(editor.state.tr.insertText('x', midTextPos + k))
    }
    const keysTotalMs = performance.now() - tKeys
    const avgKeystrokeMs = keysTotalMs / 40

    assertEditorInvariants(editor.state, { label: '2000-block-after-keystrokes' })

    // 4. Server-side simulated Agent single-block targeted Yjs delta merge
    const agentTarget = paragraphEntries[Math.floor(paragraphEntries.length * 0.65)]!
    const agentMarker = ' [AGENT_PRECISION_DELTA]'
    const nextContent = doc2000.content.map((node) => {
      if (node.attrs?.blockId !== agentTarget.blockId) return node
      return {
        ...node,
        content: [
          {
            type: 'text',
            text: `Paragraph ${agentTarget.index}: quick brown fox jumps over lazy dog ${agentTarget.index}${agentMarker}`,
          },
        ],
      }
    })
    const mutation = reconcileEditorDocIntoYDoc(serverYDoc, { type: 'doc', content: nextContent }, 'agent')
    assert.equal(mutation.changed, true, 'Agent mutation must emit a Yjs delta')
    assert.ok(mutation.update && mutation.update.byteLength > 0, 'Agent delta update must be non-empty')

    const tAgentMerge = performance.now()
    Y.applyUpdate(clientYDoc, mutation.update, 'agent')
    const agentDeltaMergeMs = performance.now() - tAgentMerge

    // Verify Agent edit landed, user keystrokes preserved, and all 2000 blocks pass assertEditorInvariants
    assert.equal(editor.state.doc.childCount, BLOCKS)
    let foundMidKeystrokes = false
    let foundAgentEdit = false
    let totalAddressableBlocks = 0
    editor.state.doc.descendants((node) => {
      if (nodeBlockId(node)) totalAddressableBlocks += 1
      if (node.attrs.blockId === midEntry.blockId && node.textContent.includes('x'.repeat(40))) {
        foundMidKeystrokes = true
      }
      if (node.attrs.blockId === agentTarget.blockId && node.textContent.includes(agentMarker)) {
        foundAgentEdit = true
      }
      return true
    })
    assert.equal(foundMidKeystrokes, true, 'local 40 keystrokes must be preserved')
    assert.equal(foundAgentEdit, true, 'Agent targeted single-block Yjs delta must be visible in editor')
    assertEditorInvariants(editor.state, { label: '2000-block-after-agent-delta' })

    console.log(
      '=== 2000-BLOCK SINGLE-TRUTH YJS BENCHMARK ===\n' +
        JSON.stringify(
          {
            topLevelBlocks: BLOCKS,
            totalAddressableBlocks,
            blockTypeMix: typeCounts,
            yjsSnapshotBytes: snapshot.byteLength,
            coldHydrationMs: Number(coldHydrationMs.toFixed(2)),
            openComments: 40,
            keystrokes: 40,
            keysTotalMs: Number(keysTotalMs.toFixed(2)),
            avgKeystrokeMs: Number(avgKeystrokeMs.toFixed(2)),
            agentDeltaBytes: mutation.update.byteLength,
            agentDeltaMergeMs: Number(agentDeltaMergeMs.toFixed(2)),
            invariantsPassed: true,
          },
          null,
          2,
        ),
    )

    assert.ok(
      coldHydrationMs < 5000,
      `expected reasonable 2000-block Yjs cold hydration (<5000ms), got ${coldHydrationMs.toFixed(2)}ms`,
    )
    assert.ok(
      avgKeystrokeMs < 20,
      `expected O(ChangedRange) keystroke latency (<20ms/key), got ${avgKeystrokeMs.toFixed(2)}ms`,
    )
    assert.ok(
      agentDeltaMergeMs < 50,
      `expected fast single-block Agent Yjs delta merge (<50ms), got ${agentDeltaMergeMs.toFixed(2)}ms`,
    )
  } finally {
    editor?.destroy()
    serverYDoc.destroy()
    clientYDoc.destroy()
    seedYDoc.destroy()
  }
}, 30_000)
