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
  assert.match(src, /restorePageScroll/)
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

