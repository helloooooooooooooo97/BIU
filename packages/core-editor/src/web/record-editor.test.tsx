import { fireEvent, render, waitFor } from '@testing-library/react'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { RecordEditor } from './record-editor.tsx'
import { BlockEditorService } from './service.ts'
import { resetRecordViewFileState } from '@biu/core-file-system/record-sandboxes'
import { getRecordViewCatalog, patchRecordViewCatalog } from '@biu/core-file-system/record-view-catalog'

test('page editor paints markdown headings without a chrome toolbar', async () => {
  const { container, rerender } = render(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={'# 欢迎\n\n正文'}
      writable
    />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="page-editor"]'))
  })
  assert.equal(container.querySelector('h1')?.textContent?.trim(), '欢迎')
  assert.match(container.textContent ?? '', /正文/)
  rerender(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={'# 欢迎\n\n正文\n'}
      writable
    />,
  )
  assert.equal(container.querySelector('h1')?.textContent?.trim(), '欢迎')
})

test('heading plugin skins native h1 and does not install a node view', async () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  ctx.blockEditor.replaceHeading(1, { label: 'H1', className: 'page-heading-card' })
  const { container } = render(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={'# 欢迎'}
      writable
    />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('h1[data-heading-plugin="1"]'))
  })
  const heading = container.querySelector('h1[data-heading-plugin="1"]')
  assert.equal(heading?.textContent?.trim(), '欢迎')
  assert.equal(heading?.classList.contains('page-heading-card'), true)
  assert.equal(container.querySelector('[data-node-view-wrapper]'), null)
})

test('page editor paints a registered algorithm block', async () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  ctx.blockEditor.registerBlock({
    kind: 'algorithm',
    plugin: 'page-algorithm',
    label: '算法题',
    defaults: { title: 'Two Sum' },
    View: ({ data }) => <div data-testid="algo-view">{String(data.title ?? '')}</div>,
  })
  const src = `:::editorBlock {kind=algorithm}
{"title":"Two Sum"}
:::
`
  const { container } = render(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={src}
      writable
    />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="algo-view"]'))
  })
  assert.equal(container.querySelector('[data-testid="algo-view"]')?.textContent, 'Two Sum')
})

test('page editor hydrates markdown after content fetch', async () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  ctx.blockEditor.registerBlock({
    kind: 'algorithm',
    plugin: 'page-algorithm',
    label: '算法题',
    defaults: { title: 'Two Sum' },
    View: ({ data }) => <div data-testid="algo-view">{String(data.title ?? '')}</div>,
  })
  const src = `:::editorBlock {kind=algorithm}
{"title":"Two Sum"}
:::

一段正文
`
  const { container, rerender } = render(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={null}
      writable
    />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="page-editor"]'))
  })
  assert.equal(container.querySelector('[data-testid="algo-view"]'), null)
  rerender(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={src}
      writable
    />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="algo-view"]'))
  })
  assert.equal(container.querySelector('[data-testid="algo-view"]')?.textContent, 'Two Sum')
  assert.match(container.textContent ?? '', /一段正文/)
})

test('page editor does not persist markdown when the field is not writable', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const src = await readFile(resolve(import.meta.dirname, './record-editor.tsx'), 'utf8')
  assert.match(src, /writableRef\.current = writable/)
  assert.match(src, /if \(writableRef\.current === false\) return/)
  assert.match(src, /current\.isDestroyed \|\| writableRef\.current === false/)
})

test('page editor applies later value when it is not focused and keeps source mode strictly read-only without markdown save hot path', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const src = await readFile(resolve(import.meta.dirname, './record-editor.tsx'), 'utf8')
  assert.match(src, /shouldApplyRemoteMarkdown/)
  assert.match(src, /recentlyLocal/)
  assert.match(src, /contentJumpForRecord/)
  assert.match(src, /editorHostIsLive\(editor\)/)
  assert.doesNotMatch(src, /if \(editor\.isFocused && !contentJumpForRecord\(record\.id\)\) return/)
  assert.match(src, /md === saved\.current/)
  assert.match(src, /serializeDocCleanMarkdown/)
  assert.match(src, /writable=\{false\}/)
  assert.doesNotMatch(src, /markdownWithBlockIds/)
  assert.doesNotMatch(src, /leavingSource/)
  assert.doesNotMatch(src, /restorePageScroll/)
  assert.match(src, /hidden=\{!source\}/)
})

test('page editor shows a spinner and is not editable while content loads', async () => {
  const { container, rerender } = render(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={null}
      writable
      status="loading"
    />,
  )
  assert.ok(container.querySelector('[data-testid="page-editor-loading"]'))
  const icon = container.querySelector('.page-editor-loading-icon')
  assert.equal(icon?.getAttribute('width'), '22')
  assert.equal(icon?.getAttribute('height'), '22')
  assert.equal(container.querySelector('[data-testid="page-editor"]'), null)
  assert.equal(container.querySelector('[contenteditable]'), null)
  rerender(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={''}
      writable
      status="ready"
    />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="page-editor"]'))
  })
  assert.equal(container.querySelector('[data-testid="page-editor-loading"]'), null)
  assert.equal(container.querySelector('[contenteditable="true"]')?.getAttribute('contenteditable'), 'true')
})

test('sandbox view mounts the host sandbox and skips prosemirror', async () => {
  resetRecordViewFileState()
  patchRecordViewCatalog('/pages', 'home', {
    views: [{ id: 'site1', name: '官网', kind: 'sandbox', file: 'missing-view.jsx', dataFile: 'missing-data.json' }],
  })
  patchRecordViewCatalog('/pages', 'home', { contentViewId: 'site1' })
  const { container } = render(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home', title: '演示页' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={':::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34}\n{"title":"沙箱"}\n:::\n'}
      writable
    />,
  )
  await waitFor(
    () => {
      assert.ok(container.querySelector('[data-testid="page-host-view"]'))
    },
    { timeout: 4000 },
  )
  assert.ok(container.querySelector('[data-testid="page-editor-host"]'))
  assert.equal(container.querySelector('[data-testid="page-editor"]'), null)
  assert.equal(container.querySelector('.tiptap'), null)
  patchRecordViewCatalog('/pages', 'home', { contentViewId: 'doc' })
})

test('dropping a sandbox view unmounts the host even if present still names it', async () => {
  resetRecordViewFileState()
  patchRecordViewCatalog('/pages', 'gone', {
    views: [{ id: 'site1', name: '新视图', kind: 'sandbox', file: 'missing-view.jsx', dataFile: 'missing-data.json' }],
  })
  patchRecordViewCatalog('/pages', 'gone', { contentViewId: 'site1' })
  const { container, rerender } = render(
    <RecordEditor
      path="/pages/gone"
      record={{ id: 'gone', title: '演示页' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={'# 文档\n'}
      writable
    />,
  )
  await waitFor(
    () => {
      assert.ok(container.querySelector('[data-testid="page-host-view"]'))
    },
    { timeout: 4000 },
  )
  patchRecordViewCatalog('/pages', 'gone', { views: [] })
  rerender(
    <RecordEditor
      path="/pages/gone"
      record={{ id: 'gone', title: '演示页' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={'# 文档\n'}
      writable
    />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="page-editor"]'))
  })
  assert.equal(container.querySelector('[data-testid="page-host-view"]'), null)
  assert.equal(getRecordViewCatalog('/pages', 'gone').contentViewId, 'site1')
})

test('hidden content view unmounts the editor', async () => {
  patchRecordViewCatalog('/pages', 'home', { contentViewId: 'hidden' })
  const { container } = render(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={'# 欢迎\n\n正文'}
      writable
    />,
  )
  assert.equal(container.querySelector('[data-testid="page-editor"]'), null)
  assert.equal(container.querySelector('[data-testid="page-host-view"]'), null)
  patchRecordViewCatalog('/pages', 'home', { contentViewId: 'doc' })
})

test('page editor shows retry when content failed to load', () => {
  let retries = 0
  const { container } = render(
    <RecordEditor
      path="/pages/home"
      record={{ id: 'home' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={null}
      writable
      status="failed"
      onRetry={() => {
        retries += 1
      }}
    />,
  )
  assert.ok(container.querySelector('[data-testid="page-editor-failed"]'))
  assert.equal(container.querySelector('[data-testid="page-editor"]'), null)
  fireEvent.click(container.querySelector('.page-editor-retry')!)
  assert.equal(retries, 1)
})

test('Route A: opening a page does not silently call onChange on read, and hydrates directly from structured doc AST', async () => {
  let changeCalls = 0
  const doc = {
    type: 'doc' as const,
    content: [
      { type: 'heading', attrs: { level: 1, blockId: 'head1111' }, content: [{ type: 'text', text: 'AST 直出标题' }] },
      { type: 'paragraph', attrs: { blockId: 'para2222' } },
      { type: 'paragraph', attrs: { blockId: 'para3333' }, content: [{ type: 'text', text: '    四空格缩进保留' }] },
    ],
  }
  const { container } = render(
    <RecordEditor
      path="/pages/ast1"
      record={{ id: 'ast1' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={'# AST 直出标题'}
      doc={doc}
      writable
      onChange={() => {
        changeCalls += 1
      }}
    />,
  )
  await waitFor(() => {
    assert.equal(container.querySelector('h1')?.textContent?.trim(), 'AST 直出标题')
  })
  assert.match(container.textContent ?? '', /四空格缩进保留/)
  assert.equal(changeCalls, 0)
})

test('Route A: conflict banner preserves local work and dispatches explicit resolution strategies', async () => {
  const chosen: string[] = []
  const { container } = render(
    <RecordEditor
      path="/pages/conf1"
      record={{ id: 'conf1' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value={'本地内容'}
      conflict={{
        path: '/pages/conf1',
        expectedVersion: 1,
        actualVersion: 2,
        localBody: '本地内容',
        localDoc: null,
        remoteBody: '远端内容',
        remoteDoc: null,
        conflicts: [{ blockId: 'b1111111', reason: 'both-modified' }],
        mergedPreview: {
          type: 'doc',
          content: [{ type: 'paragraph', attrs: { blockId: 'b1111111' }, content: [{ type: 'text', text: '合并内容' }] }],
        },
      }}
      onResolveConflict={(strategy) => chosen.push(strategy)}
      writable
    />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="page-editor-conflict"]'))
  })
  fireEvent.click(container.querySelector('[data-testid="page-editor-conflict-merge"]')!)
  fireEvent.click(container.querySelector('[data-testid="page-editor-conflict-keep-local"]')!)
  fireEvent.click(container.querySelector('[data-testid="page-editor-conflict-take-remote"]')!)
  assert.deepEqual(chosen, ['apply-merged', 'keep-local', 'take-remote'])
})

test('switching record.id reuses the TipTap editor instance while isolating undo history', async () => {
  const { getLivePageEditor } = await import('./editor-live-instance.ts')
  const { container, rerender } = render(
    <RecordEditor
      record={{ id: 'p-reuse-1', title: '页面一' }}
      field="notes"
      spec={{ type: 'file', label: '正文' }}
      value="第一篇正文"
      path="/pages/p-reuse-1"
      writable
    />,
  )
  await waitFor(() => {
    assert.match(container.textContent ?? '', /第一篇正文/)
  })
  const firstEditor = getLivePageEditor()
  assert.ok(firstEditor)
  firstEditor.commands.insertContent('（本地修改）')
  assert.equal(firstEditor.can().undo(), true)

  rerender(
    <RecordEditor
      record={{ id: 'p-reuse-2', title: '页面二' }}
      field="notes"
      spec={{ type: 'file', label: '正文' }}
      value="第二篇正文"
      path="/pages/p-reuse-2"
      writable
    />,
  )
  await waitFor(() => {
    assert.match(container.textContent ?? '', /第二篇正文/)
  })
  const secondEditor = getLivePageEditor()
  assert.equal(secondEditor, firstEditor)
  assert.equal(secondEditor?.can().undo(), false)
})

test('E5: remote prop update past 600ms or with pending content jump does not clobber uncommitted local edits', async () => {
  const { getLivePageEditor } = await import('./editor-live-instance.ts')
  const { CONTENT_JUMP_EVENT } = await import('@biu/type-file-system')
  const { act } = await import('@testing-library/react')
  const { vi } = await import('vitest')

  const origIdle = window.requestIdleCallback
  const origCancelIdle = window.cancelIdleCallback
  const idleQueue = new Map<number, () => void>()
  let nextIdleId = 1
  window.requestIdleCallback = ((cb: IdleRequestCallback) => {
    const id = nextIdleId++
    idleQueue.set(id, () => cb({ didTimeout: true, timeRemaining: () => 0 }))
    return id
  }) as typeof window.requestIdleCallback
  window.cancelIdleCallback = ((id: number) => {
    idleQueue.delete(id)
  }) as typeof window.cancelIdleCallback

  const committed: unknown[] = []
  try {
    const { container, rerender } = render(
      <RecordEditor
        record={{ id: 'p-e5-guard', title: '保护测试' }}
        field="notes"
        spec={{ type: 'file', label: '正文' }}
        value="初始正文"
        path="/pages/p-e5-guard"
        writable
        onChange={(payload) => committed.push(payload)}
      />,
    )
    await waitFor(() => {
      assert.match(container.textContent ?? '', /初始正文/)
    })
    const editor = getLivePageEditor()
    assert.ok(editor)

    idleQueue.clear()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      // Simulate local typing at t = 0
      act(() => {
        editor.commands.insertContent('本地未提交输入')
      })
      // Advance 400ms so debounce fires and schedules requestIdleCallback (still pending!)
      act(() => {
        vi.advanceTimersByTime(405)
      })
      assert.equal(idleQueue.size, 1)
      assert.equal(committed.length, 0)

      // Advance past 600ms LOCAL_EDIT_MS window while idle commit is STILL pending + trigger a jump
      act(() => {
        vi.advanceTimersByTime(250)
      })
      window.dispatchEvent(
        new CustomEvent(CONTENT_JUMP_EVENT, {
          detail: { path: '/pages/p-e5-guard', start_line: 1, end_line: 1 },
        }),
      )
      rerender(
        <RecordEditor
          record={{ id: 'p-e5-guard', title: '保护测试' }}
          field="notes"
          spec={{ type: 'file', label: '正文' }}
          value="远端覆盖正文"
          path="/pages/p-e5-guard"
          writable
          onChange={(payload) => committed.push(payload)}
        />,
      )

      // Uncommitted local edit MUST NOT be clobbered!
      assert.match(editor.getText(), /本地未提交输入/)
      assert.doesNotMatch(editor.getText(), /远端覆盖正文/)

      // Flush the pending idle commit -> local edit commits cleanly via onChange with structured doc and empty markdown body
      act(() => {
        for (const fn of [...idleQueue.values()]) fn()
        idleQueue.clear()
      })
      assert.equal(committed.length, 1)
      const payload = committed[0] as { __biuEditorDoc?: number; body?: string; doc?: { type?: string; content?: unknown[] } }
      assert.equal(payload.__biuEditorDoc, 1)
      assert.equal(payload.body, '')
      assert.equal(payload.doc?.type, 'doc')
      assert.match(JSON.stringify(payload.doc), /本地未提交输入/)
    } finally {
      vi.useRealTimers()
    }
  } finally {
    window.requestIdleCallback = origIdle
    window.cancelIdleCallback = origCancelIdle
  }
})

test('source mode renders a read-only clean Markdown preview with copy button and zero biu blockId comments', async () => {
  patchRecordViewCatalog('/pages', 'src-ro', { contentViewId: 'source' })
  let copiedText = ''
  const prevClipboard = navigator.clipboard
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copiedText = text
      },
    },
  })
  let changeCalls = 0
  const doc = {
    type: 'doc' as const,
    content: [
      { type: 'heading', attrs: { level: 1, blockId: 'head1111' }, content: [{ type: 'text', text: '预览标题' }] },
      { type: 'paragraph', attrs: { blockId: 'para2222' }, content: [{ type: 'text', text: '干净正文段落' }] },
    ],
  }
  try {
    const { container } = render(
      <RecordEditor
        path="/pages/src-ro"
        record={{ id: 'src-ro' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value={'# 预览标题 <!-- biu:head1111 -->\n\n干净正文段落 <!-- biu:para2222 -->'}
        doc={doc}
        writable
        onChange={() => {
          changeCalls += 1
        }}
      />,
    )
    await waitFor(() => {
      assert.ok(container.querySelector('[data-testid="page-source-readonly-bar"]'))
      assert.ok(container.querySelector('.cm-editor'))
      assert.match(container.textContent ?? '', /预览标题/)
    })
    assert.equal(container.querySelector('.cm-content')?.getAttribute('contenteditable'), 'false')
    assert.doesNotMatch(container.textContent ?? '', /<!-- biu:/)

    const copyBtn = container.querySelector('[data-testid="page-source-copy"]') as HTMLButtonElement | null
    assert.ok(copyBtn)
    fireEvent.click(copyBtn)
    await waitFor(() => {
      assert.equal(copiedText, '# 预览标题\n\n干净正文段落')
    })
    assert.equal(changeCalls, 0)
  } finally {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard })
    patchRecordViewCatalog('/pages', 'src-ro', { contentViewId: 'doc' })
  }
})

test('large doc mounts all blocks into ProseMirror single source of truth with zero spacers and record-scoped undo', async () => {
  const { getLivePageEditor } = await import('./editor-live-instance.ts')
  const { undoDepth } = await import('@tiptap/pm/history')
  const docA = {
    type: 'doc' as const,
    content: Array.from({ length: 400 }, (_, i) => ({
      type: 'paragraph',
      attrs: { blockId: `st${String(i).padStart(6, '0')}` },
      content: [{ type: 'text', text: `Single truth block ${i}` }],
    })),
  }
  const docB = {
    type: 'doc' as const,
    content: [
      { type: 'paragraph', attrs: { blockId: 'stb00001' }, content: [{ type: 'text', text: 'Second record' }] },
    ],
  }
  const { container, rerender } = render(
    <RecordEditor
      path="/pages/single-truth-a"
      record={{ id: 'single-truth-a' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value=""
      doc={docA}
      writable
    />,
  )
  await waitFor(() => {
    const editor = getLivePageEditor()
    assert.ok(editor && editor.state.doc.childCount === 400)
  })
  assert.equal(container.querySelectorAll('.editor-doc-window-spacer').length, 0)
  assert.equal(container.querySelector('.page-editor-doc')?.getAttribute('data-doc-windowed'), null)

  const editor = getLivePageEditor()!
  editor.view.dispatch(editor.state.tr.insertText('edited ', 1))
  assert.ok(undoDepth(editor.state) > 0)
  assert.match(editor.state.doc.firstChild?.textContent ?? '', /^edited Single truth block 0/)
  assert.equal(editor.commands.undo(), true)
  assert.equal(editor.state.doc.firstChild?.textContent, 'Single truth block 0')
  assert.equal(editor.commands.redo(), true)
  assert.match(editor.state.doc.firstChild?.textContent ?? '', /^edited Single truth block 0/)

  // Switching record.id on the same instance isolates the undo stack via EditorState.create
  rerender(
    <RecordEditor
      path="/pages/single-truth-b"
      record={{ id: 'single-truth-b' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value=""
      doc={docB}
      writable
    />,
  )
  await waitFor(() => {
    assert.equal(editor.state.doc.childCount, 1)
    assert.equal(editor.state.doc.firstChild?.textContent, 'Second record')
  })
  assert.equal(undoDepth(editor.state), 0)
})

test('collaborativeYjs=true boots 0 RTT from yjsSnapshot, syncs bidirectionally over multiplexed WS, and isolates sessions on path switch', async () => {
  const { Editor } = await import('@tiptap/core')
  const Y = await import('yjs')
  const {
    YJS_WIRE_MSG,
    decodeYjsWireFrame,
    encodeYjsWireFrame,
    uint8ToBase64,
  } = await import('@biu/type-file-system/yjs-wire')
  const { recordEditorExtensions } = await import('./kit.ts')
  const { getLivePageEditor } = await import('./editor-live-instance.ts')
  const { resetYjsMultiplexClientsForTest } = await import('./yjs-multiplex-provider.ts')
  const { resetYjsDraftStoreForTest } = await import('./yjs-idb-draft.ts')

  type WireFrame = NonNullable<ReturnType<typeof decodeYjsWireFrame>>
  const sockets: MockWs[] = []
  class MockWs {
    readyState = 0
    binaryType = 'arraybuffer'
    readonly url: string
    readonly sentFrames: WireFrame[] = []
    private readonly listeners = new Map<string, Set<(event: unknown) => void>>()
    constructor(url: string) {
      this.url = url
      sockets.push(this)
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(listener)
    }
    removeEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.get(type)?.delete(listener)
    }
    send(data: Uint8Array | ArrayBuffer) {
      const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data)
      const frame = decodeYjsWireFrame(bytes)
      if (frame) this.sentFrames.push(frame)
    }
    close() {
      this.readyState = 3
      this.emit('close', {})
    }
    open() {
      this.readyState = 1
      this.emit('open', {})
    }
    receiveFrame(frame: WireFrame) {
      const bytes = encodeYjsWireFrame(frame)
      this.emit('message', { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) })
    }
    private emit(type: string, event: unknown) {
      for (const listener of [...(this.listeners.get(type) ?? [])]) {
        listener(event)
      }
    }
  }

  const makeSnapshot = (html: string) => {
    const doc = new Y.Doc()
    const tmp = new Editor({ extensions: recordEditorExtensions({ collaboration: { document: doc } }) })
    tmp.commands.setContent(html)
    const update = Y.encodeStateAsUpdate(doc)
    tmp.destroy()
    return { doc, base64: uint8ToBase64(update) }
  }

  const prevWs = globalThis.WebSocket
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWs
  resetYjsMultiplexClientsForTest()
  resetYjsDraftStoreForTest()

  const seedA = makeSnapshot('<h1>零延迟首帧标题</h1><p>初始协同正文</p>')
  const seedB = makeSnapshot('<p>第二篇协同文档</p>')
  let changeCalls = 0

  try {
    const { container, rerender, unmount } = render(
      <RecordEditor
        path="/pages/collab-a"
        record={{ id: 'collab-a', title: '协同文档 A' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value={null}
        yjsSnapshot={seedA.base64}
        collaborativeYjs
        writable
        onChange={() => {
          changeCalls += 1
        }}
      />,
    )

    // 1. 0 RTT first-frame render BEFORE WebSocket even opens!
    await waitFor(() => {
      assert.equal(container.querySelector('h1')?.textContent?.trim(), '零延迟首帧标题')
    })
    assert.match(container.textContent ?? '', /初始协同正文/)
    assert.equal(sockets.length, 1)
    assert.equal(sockets[0]!.readyState, 0, 'rendered 0 RTT while WebSocket is still connecting')

    // 2. Open WS & complete SUBSCRIBED handshake
    const ws = sockets[0]!
    ws.open()
    const subA = ws.sentFrames.find((f) => f.type === YJS_WIRE_MSG.SUBSCRIBE && f.docPath === '/pages/collab-a')
    assert.ok(subA)
    ws.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath: '/pages/collab-a',
      writable: true,
      headSeq: 1,
      diffUpdate: new Uint8Array([0, 0]),
      serverStateVector: Y.encodeStateVector(seedA.doc),
    })

    // 3. Remote update arrives via WS SYNC_UPDATE -> reflects immediately in DOM
    const svBeforeRemote = Y.encodeStateVector(seedA.doc)
    const remoteEditor = new Editor({ extensions: recordEditorExtensions({ collaboration: { document: seedA.doc } }) })
    remoteEditor.commands.insertContentAt(remoteEditor.state.doc.content.size - 1, ' · 远端追加')
    const remoteDelta = Y.encodeStateAsUpdate(seedA.doc, svBeforeRemote)
    remoteEditor.destroy()

    ws.receiveFrame({
      type: YJS_WIRE_MSG.SYNC_UPDATE,
      docPath: '/pages/collab-a',
      update: remoteDelta,
    })
    await waitFor(() => {
      assert.match(container.textContent ?? '', /远端追加/)
    })

    // 4. Local edit emits SYNC_UPDATE over WS and NEVER fires HTTP onChange
    const liveA = getLivePageEditor()
    assert.ok(liveA)
    const sentBeforeLocal = ws.sentFrames.length
    liveA.commands.insertContentAt(liveA.state.doc.content.size - 1, ' · 本地输入')
    const localSyncFrames = ws.sentFrames
      .slice(sentBeforeLocal)
      .filter((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE && f.docPath === '/pages/collab-a')
    assert.ok(localSyncFrames.length >= 1)
    assert.equal(changeCalls, 0)

    // 5. Switching path remounts CollaborativeYjsSession (strict isolation of Y.Doc & y-undo)
    rerender(
      <RecordEditor
        path="/pages/collab-b"
        record={{ id: 'collab-b', title: '协同文档 B' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value={null}
        yjsSnapshot={seedB.base64}
        collaborativeYjs
        writable
      />,
    )
    await waitFor(() => {
      assert.match(container.textContent ?? '', /第二篇协同文档/)
      assert.doesNotMatch(container.textContent ?? '', /零延迟首帧标题/)
    })
    assert.ok(ws.sentFrames.some((f) => f.type === YJS_WIRE_MSG.UNSUBSCRIBE && f.docPath === '/pages/collab-a'))
    assert.ok(ws.sentFrames.some((f) => f.type === YJS_WIRE_MSG.SUBSCRIBE && f.docPath === '/pages/collab-b'))
    const liveB = getLivePageEditor()
    assert.ok(liveB && liveB !== liveA)

    unmount()
  } finally {
    seedA.doc.destroy()
    seedB.doc.destroy()
    resetYjsMultiplexClientsForTest()
    resetYjsDraftStoreForTest()
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs
  }
})

test('collaborativeYjs switches to read-only with non-destructive copyable banner on PERMISSION_ERROR(revoked)', async () => {
  const { Editor } = await import('@tiptap/core')
  const Y = await import('yjs')
  const {
    YJS_WIRE_MSG,
    decodeYjsWireFrame,
    encodeYjsWireFrame,
    uint8ToBase64,
  } = await import('@biu/type-file-system/yjs-wire')
  const { recordEditorExtensions } = await import('./kit.ts')
  const { getLivePageEditor } = await import('./editor-live-instance.ts')
  const { resetYjsMultiplexClientsForTest } = await import('./yjs-multiplex-provider.ts')
  const { resetYjsDraftStoreForTest } = await import('./yjs-idb-draft.ts')

  type WireFrame = NonNullable<ReturnType<typeof decodeYjsWireFrame>>
  const sockets: MockWs[] = []
  class MockWs {
    readyState = 0
    binaryType = 'arraybuffer'
    private readonly listeners = new Map<string, Set<(event: unknown) => void>>()
    constructor() {
      sockets.push(this)
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(listener)
    }
    removeEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.get(type)?.delete(listener)
    }
    send(_data: Uint8Array | ArrayBuffer) {}
    close() {
      this.readyState = 3
    }
    open() {
      this.readyState = 1
      for (const l of [...(this.listeners.get('open') ?? [])]) l({})
    }
    receiveFrame(frame: WireFrame) {
      const bytes = encodeYjsWireFrame(frame)
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      for (const l of [...(this.listeners.get('message') ?? [])]) l({ data })
    }
  }

  const seedDoc = new Y.Doc()
  const tmp = new Editor({ extensions: recordEditorExtensions({ collaboration: { document: seedDoc } }) })
  tmp.commands.setContent('<p>重要草稿原文</p>')
  const snapshotBase64 = uint8ToBase64(Y.encodeStateAsUpdate(seedDoc))
  tmp.destroy()

  let copied = ''
  const prevClipboard = navigator.clipboard
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied = text
      },
    },
  })

  const prevWs = globalThis.WebSocket
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWs
  resetYjsMultiplexClientsForTest()
  resetYjsDraftStoreForTest()

  try {
    const { container, unmount } = render(
      <RecordEditor
        path="/pages/collab-revoke"
        record={{ id: 'collab-revoke', title: '权限测试' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value={null}
        yjsSnapshot={snapshotBase64}
        collaborativeYjs
        writable
      />,
    )

    await waitFor(() => {
      assert.match(container.textContent ?? '', /重要草稿原文/)
    })
    const ws = sockets[0]!
    ws.open()
    ws.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath: '/pages/collab-revoke',
      writable: true,
      headSeq: 1,
      diffUpdate: new Uint8Array([0, 0]),
      serverStateVector: Y.encodeStateVector(seedDoc),
    })

    // User makes a local edit before access is revoked
    const editor = getLivePageEditor()!
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, '（本地珍贵修改）')
    assert.equal(editor.isEditable, true)

    // Server revokes access
    ws.receiveFrame({
      type: YJS_WIRE_MSG.PERMISSION_ERROR,
      docPath: '/pages/collab-revoke',
      code: 'revoked',
      message: 'Access revoked',
    })

    await waitFor(() => {
      const banner = container.querySelector('[data-testid="page-editor-collab-banner"]')
      assert.ok(banner)
      assert.equal(banner.getAttribute('data-collab-status'), 'revoked')
    })

    // Editor becomes read-only while preserving local edited content non-destructively
    assert.equal(editor.isEditable, false)
    assert.equal(container.querySelector('[data-testid="page-editor"]')?.getAttribute('contenteditable'), 'false')
    assert.match(container.textContent ?? '', /重要草稿原文（本地珍贵修改）/)

    // User can copy preserved Markdown from the banner
    fireEvent.click(container.querySelector('[data-testid="page-editor-collab-copy"]')!)
    await waitFor(() => {
      assert.match(copied, /重要草稿原文（本地珍贵修改）/)
    })

    unmount()
  } finally {
    seedDoc.destroy()
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard })
    resetYjsMultiplexClientsForTest()
    resetYjsDraftStoreForTest()
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs
  }
})

test('Cmd+K inline edit refuses silent overwrite when modifiedRemotely is true and surfaces confirmation banner', async () => {
  const { Editor } = await import('@tiptap/core')
  const Y = await import('yjs')
  const {
    YJS_WIRE_MSG,
    encodeYjsWireFrame,
    uint8ToBase64,
  } = await import('@biu/type-file-system/yjs-wire')
  const { recordEditorExtensions } = await import('./kit.ts')
  const { getLivePageEditor } = await import('./editor-live-instance.ts')
  const { getInlineEditDiffRange } = await import('./inline-edit-diff-plugin.ts')
  const { resetYjsMultiplexClientsForTest } = await import('./yjs-multiplex-provider.ts')
  const { resetYjsDraftStoreForTest } = await import('./yjs-idb-draft.ts')

  const sockets: MockWs[] = []
  class MockWs {
    readyState = 0
    binaryType = 'arraybuffer'
    private readonly listeners = new Map<string, Set<(event: unknown) => void>>()
    constructor() {
      sockets.push(this)
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(listener)
    }
    removeEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.get(type)?.delete(listener)
    }
    send() {}
    close() {
      this.readyState = 3
    }
    open() {
      this.readyState = 1
      for (const l of [...(this.listeners.get('open') ?? [])]) l({})
    }
    receiveFrame(frame: Parameters<typeof encodeYjsWireFrame>[0]) {
      const bytes = encodeYjsWireFrame(frame)
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      for (const l of [...(this.listeners.get('message') ?? [])]) l({ data })
    }
  }

  const seedDoc = new Y.Doc()
  const tmp = new Editor({ extensions: recordEditorExtensions({ collaboration: { document: seedDoc } }) })
  tmp.commands.setContent('<p>前置文本。需要润色的原句。后置文本。</p>')
  const snapshotBase64 = uint8ToBase64(Y.encodeStateAsUpdate(seedDoc))
  tmp.destroy()

  const prevWs = globalThis.WebSocket
  const prevFetch = globalThis.fetch
  const prevRangeGetClientRects = Range.prototype.getClientRects
  const prevRangeGetBoundingClientRect = Range.prototype.getBoundingClientRect
  const emptyRect = {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    toJSON: () => ({}),
  } as DOMRect
  Range.prototype.getClientRects = (() =>
    ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList)
  Range.prototype.getBoundingClientRect = () => emptyRect
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWs
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/editor/inline-edit')) {
      return new Response(JSON.stringify({ ok: true, text: 'AI 提议替换句。' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  resetYjsMultiplexClientsForTest()
  resetYjsDraftStoreForTest()

  try {
    const { container, unmount } = render(
      <RecordEditor
        path="/pages/collab-cmdk"
        record={{ id: 'collab-cmdk', title: 'Cmd+K 冲突保护' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value={null}
        yjsSnapshot={snapshotBase64}
        collaborativeYjs
        writable
      />,
    )

    await waitFor(() => {
      assert.match(container.textContent ?? '', /需要润色的原句/)
    })
    const ws = sockets[0]!
    ws.open()
    ws.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath: '/pages/collab-cmdk',
      writable: true,
      headSeq: 1,
      diffUpdate: new Uint8Array([0, 0]),
      serverStateVector: Y.encodeStateVector(seedDoc),
    })

    const editor = getLivePageEditor()!
    const from = 1 + '前置文本。'.length
    const to = from + '需要润色的原句。'.length
    editor.commands.setTextSelection({ from, to })

    // Open Cmd+K inline edit popover
    const host = container.querySelector('.page-editor')!
    fireEvent.keyDown(host, { key: 'k', metaKey: true })

    await waitFor(() => {
      assert.ok(document.querySelector('[data-testid="editor-inline-edit"]'))
    })

    // Submit prompt -> enters review phase with Accept button
    const input = document.querySelector<HTMLInputElement>('.editor-inline-edit-input')!
    fireEvent.change(input, { target: { value: '润色一下' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => {
      assert.ok(document.querySelector('[data-testid="editor-inline-edit-accept"]'))
    })

    // Remote collaborator edits INSIDE the selected range during review!
    const svBeforeRemote = Y.encodeStateVector(seedDoc)
    const remoteEditor = new Editor({ extensions: recordEditorExtensions({ collaboration: { document: seedDoc } }) })
    remoteEditor.commands.insertContentAt(from + 2, '【协作者插入】')
    const remoteDelta = Y.encodeStateAsUpdate(seedDoc, svBeforeRemote)
    remoteEditor.destroy()

    ws.receiveFrame({
      type: YJS_WIRE_MSG.SYNC_UPDATE,
      docPath: '/pages/collab-cmdk',
      update: remoteDelta,
    })

    await waitFor(() => {
      assert.equal(getInlineEditDiffRange(editor)?.modifiedRemotely, true)
    })

    // Clicking Accept MUST refuse silent overwrite and render confirmation banner!
    fireEvent.click(document.querySelector('[data-testid="editor-inline-edit-accept"]')!)

    await waitFor(() => {
      assert.ok(container.querySelector('[data-testid="page-editor-inline-conflict"]'))
    })
    assert.match(editor.getText(), /【协作者插入】/, 'remote collaborator edit must not be silently overwritten')
    assert.doesNotMatch(editor.getText(), /AI 提议替换句/)

    // Clicking Discard keeps the remote edit intact and clears the banner
    fireEvent.click(container.querySelector('[data-testid="page-editor-inline-conflict-discard"]')!)
    await waitFor(() => {
      assert.equal(container.querySelector('[data-testid="page-editor-inline-conflict"]'), null)
    })
    assert.match(editor.getText(), /【协作者插入】/)

    unmount()
  } finally {
    seedDoc.destroy()
    Range.prototype.getClientRects = prevRangeGetClientRects
    Range.prototype.getBoundingClientRect = prevRangeGetBoundingClientRect
    globalThis.fetch = prevFetch
    resetYjsMultiplexClientsForTest()
    resetYjsDraftStoreForTest()
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs
  }
})

test('collaborativeYjs=false or omitted uses ControlledLocalSession with zero WebSocket connections', async () => {
  let wsConstructed = 0
  const prevWs = globalThis.WebSocket
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = class {
    constructor() {
      wsConstructed += 1
    }
  }
  try {
    const { container } = render(
      <RecordEditor
        path="/pages/local-only"
        record={{ id: 'local-only', title: '受控模式' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value="受控本地正文"
        collaborativeYjs={false}
        writable
      />,
    )
    await waitFor(() => {
      assert.match(container.textContent ?? '', /受控本地正文/)
    })
    assert.equal(wsConstructed, 0)
  } finally {
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs
  }
})

test('dual-editor live collaboration: RecordEditor publishes workspaceProfile awareness, displays simultaneous dual cursors, syncs concurrent typing, and stays identical after hard refresh', async () => {
  const { Editor } = await import('@tiptap/core')
  const { Context } = await import('cordis')
  const { openSqlite } = await import('@biu/host-drivers-local/sqlite-raw')
  const { migrateBiu } = await import('@biu/host-drivers-local/sqlite-migrate')
  const { SqliteAsyncDriver } = await import('@biu/host-drivers-local/sqlite-driver')
  const { YjsRoomManager } = await import('@biu/host-storage/yjs-room-manager')
  const gatewayModuleUrl = new URL(
    '../../../core-file-system/src/host/yjs-ws-gateway.ts',
    import.meta.url,
  ).pathname
  const { createYjsWsGateway } = (await import(/* @vite-ignore */ gatewayModuleUrl)) as {
    createYjsWsGateway: (
      deps: { ctx: unknown; db: unknown; tags: unknown },
      opts?: { roomManager?: unknown; sqlDriver?: unknown; mountHttpWs?: boolean; projectDebounceMs?: number },
    ) => {
      attachSocket(socket: unknown, opts?: { accountId?: string; workspaceId?: string }): void
      flushPendingProjections(): void
      dispose(): void
    }
  }
  const { writeWorkspaceProfile } = await import('@biu/web-client/workspace-profile')
  const { recordEditorExtensions } = await import('./kit.ts')
  const { getLivePageEditor } = await import('./editor-live-instance.ts')
  const { BiuYjsMultiplexClient, resetYjsMultiplexClientsForTest } = await import('./yjs-multiplex-provider.ts')
  const { resetYjsDraftStoreForTest } = await import('./yjs-idb-draft.ts')
  const { uint8ToBase64 } = await import('@biu/type-file-system/yjs-wire')

  // Simulate an existing v76 database upgraded to v77
  const sqliteDb = openSqlite(':memory:')
  migrateBiu(sqliteDb, {}, 76)
  sqliteDb.exec('DROP TABLE IF EXISTS editor_yjs_updates; DROP TABLE IF EXISTS editor_yjs_snapshots;')
  migrateBiu(sqliteDb)

  const ctx = new Context()
  const sqlDriver = new SqliteAsyncDriver({ db: sqliteDb, path: ':memory:', ownsDb: false, migrate: false })
  ctx.provide('sqlDriver')
  ctx.set('sqlDriver', sqlDriver as never)
  const roomManager = new YjsRoomManager()
  const fakeSpec = {
    path: '/pages',
    schema: {
      contentBackend: 'editorContent',
      contentField: 'notes',
      columns: ['title'],
      fields: {
        title: { type: 'string' },
        notes: { type: 'file', writable: true },
      },
    },
    get: async (id: string) => (id === 'public-collab' ? { id, title: '公共页面' } : null),
    update: async () => ({}),
  }
  const gateway = createYjsWsGateway(
    {
      ctx,
      db: {
        collection: (c: string) => (c === '/pages' ? fakeSpec : undefined),
        requirePath: async () => undefined,
      } as never,
      tags: {
        driverFor: () => sqlDriver,
        isDeleted: () => false,
        isDeletedAsync: async () => false,
      } as never,
    },
    { roomManager, sqlDriver, mountHttpWs: false, projectDebounceMs: 10 },
  )

  // In-memory duplex WebSocket bridge attaching real client sockets directly to YjsWsGateway
  class DuplexBridgeWs {
    readyState = 1
    binaryType = 'arraybuffer'
    private readonly clientListeners = new Map<string, Set<(event: unknown) => void>>()
    private readonly serverListeners = new Map<string, Set<(...args: unknown[]) => void>>()
    constructor(_url: string) {
      const bridgeSelf = this
      const bridge = {
        get readyState() {
          return bridgeSelf.readyState
        },
      send: (data: Uint8Array | Buffer | string) => {
        if (this.readyState !== 1) return
        const bytes =
          typeof data === 'string'
            ? new TextEncoder().encode(data)
            : new Uint8Array(data)
        queueMicrotask(() => {
          if (this.readyState !== 1) return
          for (const fn of [...(this.clientListeners.get('message') ?? [])]) {
            fn({ data: bytes })
          }
        })
      },
        on: (event: string, listener: (...args: unknown[]) => void) => {
          let set = this.serverListeners.get(event)
          if (!set) {
            set = new Set()
            this.serverListeners.set(event, set)
          }
          set.add(listener)
        },
        close: () => this.close(),
      }
      gateway.attachSocket(bridge as never, { accountId: 'acc-97', workspaceId: 'ws-live' })
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      let set = this.clientListeners.get(type)
      if (!set) {
        set = new Set()
        this.clientListeners.set(type, set)
      }
      set.add(listener)
    }
    removeEventListener(type: string, listener: (event: unknown) => void) {
      this.clientListeners.get(type)?.delete(listener)
    }
    send(data: Uint8Array | ArrayBuffer) {
      if (this.readyState !== 1) return
      const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data)
      queueMicrotask(() => {
        if (this.readyState !== 1) return
        for (const fn of [...(this.serverListeners.get('message') ?? [])]) {
          fn(bytes, true)
        }
      })
    }
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      for (const fn of [...(this.serverListeners.get('close') ?? [])]) fn()
      for (const fn of [...(this.clientListeners.get('close') ?? [])]) fn({})
    }
  }

  const prevWs = globalThis.WebSocket
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = DuplexBridgeWs
  resetYjsMultiplexClientsForTest()
  resetYjsDraftStoreForTest()
  writeWorkspaceProfile({ name: '97', avatar: '', accountId: 'acc-97', hydrated: true })

  // Mount Peer B (Safari window) using an independent BiuYjsMultiplexClient + TipTap Editor
  const peerBClient = new BiuYjsMultiplexClient({
    endpointKey: 'peer-b',
    resolveUrl: async () => 'ws://127.0.0.1/ws/yjs',
    webSocketFactory: (url) => new DuplexBridgeWs(url),
  })
  const peerBSession = peerBClient.acquireSession('/pages/public-collab')
  peerBSession.awareness.setLocalStateField('user', { name: 'lulu', color: '#059669' })
  const peerBHost = document.createElement('div')
  document.body.appendChild(peerBHost)
  const peerBEditor = new Editor({
    element: peerBHost,
    extensions: recordEditorExtensions({
      collaboration: {
        document: peerBSession.ydoc,
        awareness: peerBSession.awareness,
        user: { name: 'lulu', color: '#059669' },
      },
    }),
  })

  try {
    // Mount Peer A (Chrome window) via the real RecordEditor component
    const viewA = render(
      <RecordEditor
        path="/pages/public-collab"
        record={{ id: 'public-collab', title: '公共页面' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value={null}
        collaborativeYjs
        writable
      />,
    )

    // Wait for both Peer A and Peer B to finish SUBSCRIBED handshake
    await waitFor(() => {
      assert.equal(peerBSession.getStatus().status, 'synced')
      assert.ok(getLivePageEditor())
    })
    const editorA = getLivePageEditor()!

    // Simulate both browser windows having active focus simultaneously
    editorA.view.hasFocus = () => true
    peerBEditor.view.hasFocus = () => true

    // Peer A seeds initial paragraph and places cursor; Peer B places cursor on same paragraph
    editorA.commands.setContent('<p>公共协同起点</p>')
    await waitFor(() => {
      assert.match(peerBEditor.getText(), /公共协同起点/)
    })

    editorA.commands.setTextSelection(2)
    editorA.view.dom.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    peerBEditor.commands.setTextSelection(peerBEditor.state.doc.content.size - 1)
    peerBEditor.view.dom.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))

    // BOTH windows MUST simultaneously display the other collaborator's live cursor & name badge!
    await waitFor(() => {
      const cursorsOnA = [...viewA.container.querySelectorAll('.ProseMirror-yjs-cursor')]
      const cursorsOnB = [...peerBEditor.view.dom.querySelectorAll('.ProseMirror-yjs-cursor')]
      assert.equal(cursorsOnA.length, 1, 'Chrome (RecordEditor) must render Safari (lulu) cursor')
      assert.equal(cursorsOnB.length, 1, 'Safari must render Chrome (97) cursor')
      assert.match(cursorsOnA[0]?.textContent ?? '', /lulu/)
      assert.match(cursorsOnB[0]?.textContent ?? '', /97/)
    })

    // Both windows type concurrently -> both converge to exact same text in real time!
    editorA.commands.insertContentAt(2, 'A端写入-')
    peerBEditor.commands.insertContentAt(peerBEditor.state.doc.content.size - 1, '-B端写入')
    await waitFor(() => {
      assert.equal(editorA.getText(), peerBEditor.getText())
      assert.match(editorA.getText(), /A端写入-/)
      assert.match(editorA.getText(), /-B端写入/)
    })
    const convergedText = editorA.getText()

    // Hard refresh simulation: unmount Chrome & Safari, clear client state, re-mount from persisted SQLite snapshot
    viewA.unmount()
    peerBEditor.destroy()
    peerBSession.release()
    peerBClient.dispose()
    resetYjsMultiplexClientsForTest()
    resetYjsDraftStoreForTest()

    gateway.flushPendingProjections()
    const persisted = await roomManager.getEncodedStateAsync(sqlDriver, '/pages', 'public-collab')
    const snapshotB64 = uint8ToBase64(persisted.state)

    const reloaded = render(
      <RecordEditor
        path="/pages/public-collab"
        record={{ id: 'public-collab', title: '公共页面' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value={null}
        yjsSnapshot={snapshotB64}
        collaborativeYjs
        writable
      />,
    )
    await waitFor(() => {
      assert.equal(reloaded.container.querySelector('.ProseMirror')?.textContent, convergedText)
    })
    reloaded.unmount()
  } finally {
    if (!peerBEditor.isDestroyed) peerBEditor.destroy()
    peerBHost.remove()
    peerBClient.dispose()
    gateway.dispose()
    sqliteDb.close()
    await ctx.fiber.dispose()
    writeWorkspaceProfile({ name: '', avatar: '', accountId: '', hydrated: false })
    resetYjsMultiplexClientsForTest()
    resetYjsDraftStoreForTest()
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs
  }
})

test('RecordEditor repairs legacy flat orderedList/bulletList doc so middle list items are selectable textblocks between headings', async () => {
  const { getLivePageEditor } = await import('./editor-live-instance.ts')
  const { Selection, TextSelection } = await import('@tiptap/pm/state')

  const legacyDoc = {
    type: 'doc' as const,
    content: [
      {
        type: 'heading',
        attrs: { blockId: '8e236ad5', level: 2 },
        content: [{ type: 'text', text: '根因与功能说明' }],
      },
      {
        type: 'orderedList',
        attrs: { blockId: '6d8172ec', start: 1, type: null },
        content: [
          {
            type: 'text',
            text: '1. **悬浮导航栏**：在 `<= 1000px` 隐藏\n2. **收藏星标**：显示黄色',
          },
        ],
      },
      {
        type: 'heading',
        attrs: { blockId: 'f3372d23', level: 2 },
        content: [{ type: 'text', text: '修复与改动说明' }],
      },
      {
        type: 'bulletList',
        attrs: { blockId: '5c36520e' },
        content: [{ type: 'text', text: '- `workbench-home.css`：新增样式' }],
      },
    ],
  }

  const { container, unmount } = render(
    <RecordEditor
      path="/pages/wmkac2f7ewb5"
      record={{ id: 'wmkac2f7ewb5' }}
      field="notes"
      spec={{ type: 'file', label: '正文', writable: true }}
      value=""
      doc={legacyDoc}
      writable
      collaborativeYjs={false}
    />,
  )

  try {
    await waitFor(() => {
      assert.ok(container.querySelector('[data-testid="page-editor"]'))
      assert.equal(container.querySelectorAll('ol > li > p').length, 2)
      assert.equal(container.querySelectorAll('ul > li > p').length, 1)
    })

    // Inline markdown rendered properly instead of literal "**" / "`"
    assert.ok(container.querySelector('ol > li strong')?.textContent === '悬浮导航栏')
    assert.ok(container.querySelector('ol > li code')?.textContent === '<= 1000px')
    assert.ok(container.querySelector('ul > li code')?.textContent === 'workbench-home.css')

    const editor = getLivePageEditor()
    assert.ok(editor)
    editor.state.doc.check()

    // Collect every non-empty textblock and verify a TextSelection can land inside each one
    const textblocks: Array<{ type: string; pos: number; text: string }> = []
    editor.state.doc.descendants((node, pos) => {
      if (node.isTextblock && node.textContent.length > 0) {
        textblocks.push({ type: node.type.name, pos, text: node.textContent })
      }
    })
    assert.deepEqual(
      textblocks.map((b) => b.type),
      ['heading', 'paragraph', 'paragraph', 'heading', 'paragraph'],
    )

    for (const tb of textblocks) {
      const targetPos = tb.pos + 2
      const sel = TextSelection.create(editor.state.doc, targetPos)
      editor.view.dispatch(editor.state.tr.setSelection(sel))
      assert.equal(editor.state.selection.from, targetPos)
      assert.equal(editor.state.selection.$from.parent.textContent, tb.text)
    }

    // Moving forward from the end of Heading 1 lands inside List Item 1 (NOT jumping to Heading 2)
    const heading1End = textblocks[0]!.pos + 1 + textblocks[0]!.text.length
    const nextSel = Selection.findFrom(editor.state.doc.resolve(heading1End + 1), 1, true)
    assert.ok(nextSel)
    assert.equal(nextSel.$from.parent.type.name, 'paragraph')
    assert.ok(nextSel.$from.parent.textContent.includes('悬浮导航栏'))
  } finally {
    unmount()
  }
})


