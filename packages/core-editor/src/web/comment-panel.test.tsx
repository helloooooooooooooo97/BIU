/** @vitest-environment jsdom */
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { FSDB_CHANGE_EVENT, parseFsdbChange } from '@biu/type-file-system'
import { matchesHotkey } from '@biu/biu-ui/hotkeys'
import { computePosition, type VirtualElement } from '@floating-ui/dom'
import { CommentInlinePopover, CommentPanel, INLINE_COMMENT_POPOVER_MIDDLEWARE, layoutRailCards } from './comment-panel.tsx'
import { apiUpdateComment, sortCommentThreadsByPosition, type CommentThread } from './comment-store.ts'
import { estimateTopLevelBlockTop, measurePosTopOffset } from './use-record-editor-comments.ts'

afterEach(() => {
  cleanup()
})

const THREADS: CommentThread[] = [
  {
    root: {
      id: 'cmt_1',
      body: '这里建议改成升序默认',
      targetPath: '/pages/p1',
      threadId: 'cmt_1',
      parentId: '',
      status: 'open',
      anchor: {
        blockId: 'blk1',
        quote: '默认按手动排序',
        originalQuote: '默认按手动排序',
        prefix: '',
        suffix: '',
        offset: 0,
      },
      author: 'Alice',
      createdAt: 1795160000000,
      updatedAt: 1795160000000,
    },
    replies: [
      {
        id: 'cmt_2',
        body: '收到，马上调整',
        targetPath: '/pages/p1',
        threadId: 'cmt_1',
        parentId: 'cmt_1',
        status: 'open',
        anchor: null,
        author: 'Bob',
        createdAt: 1795160060000,
        updatedAt: 1795160060000,
      },
    ],
  },
  {
    root: {
      id: 'cmt_3',
      body: '已修复的旧批注',
      targetPath: '/pages/p1',
      threadId: 'cmt_3',
      parentId: '',
      status: 'resolved',
      anchor: {
        blockId: 'blk2',
        quote: '旧文案',
        prefix: '',
        suffix: '',
        offset: 0,
      },
      author: 'Alice',
      createdAt: 1795150000000,
      updatedAt: 1795150000000,
    },
    replies: [],
  },
]

test('CommentPanel creates thread, replies, respects filter prop, shows detached tag, and resolves', async () => {
  const created: string[] = []
  const replied: Array<{ id: string; body: string }> = []
  const statuses: Array<{ id: string; status: string }> = []
  const asked: string[] = []

  const props = {
    threads: THREADS,
    activeId: 'cmt_1',
    detachedIds: new Set(['cmt_1']),
    draftAnchor: { blockId: 'blk1', quote: '选中原文', prefix: '', suffix: '', offset: 0 },
    onCancelDraft: () => undefined,
    onCreateThread: (body: string) => { created.push(body) },
    onReplyThread: (id: string, body: string) => { replied.push({ id, body }) },
    onSetStatus: (id: string, status: 'open' | 'resolved') => { statuses.push({ id, status }) },
    onDelete: () => undefined,
    onSelectThread: () => undefined,
    onAskAi: (thread: CommentThread) => { asked.push(thread.root.id) },
  }

  const { rerender } = render(<CommentPanel {...props} filter="open" />)

  // No header/tab bar inside the rail
  assert.equal(screen.queryByRole('tablist'), null)

  // Detached tag is shown when thread is in detachedIds
  assert.ok(screen.getByText('原文已变更或删除'))

  // Create new comment from draft composer: Shift+Enter keeps editing, Enter submits directly
  const textarea = screen.getByPlaceholderText(/输入批注内容/)
  fireEvent.change(textarea, { target: { value: '新增一条批注' } })
  await act(async () => {
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
  })
  assert.deepEqual(created, [])
  await act(async () => {
    fireEvent.keyDown(textarea, { key: 'Enter' })
  })
  assert.deepEqual(created, ['新增一条批注'])

  // Reply to existing thread
  const replyInput = screen.getByLabelText('回复批注')
  fireEvent.change(replyInput, { target: { value: '补充一条回复' } })
  await act(async () => {
    fireEvent.keyDown(replyInput, { key: 'Enter' })
  })
  assert.deepEqual(replied, [{ id: 'cmt_1', body: '补充一条回复' }])

  // Ask AI & Resolve
  fireEvent.click(screen.getByLabelText('交给 AI 处理'))
  assert.deepEqual(asked, ['cmt_1'])
  fireEvent.click(screen.getByLabelText('解决批注'))
  assert.deepEqual(statuses, [{ id: 'cmt_1', status: 'resolved' }])

  // Empty state (no visible threads and no draftAnchor) renders nothing
  rerender(<CommentPanel {...props} threads={[]} draftAnchor={null} filter="open" />)
  assert.equal(screen.queryByTestId('editor-comment-panel'), null)

  // Controlled filter prop shows resolved thread
  rerender(<CommentPanel {...props} filter="resolved" draftAnchor={null} />)
  assert.ok(screen.getByText('已修复的旧批注'))
})

test('apiUpdateComment posts status update under content payload and emits scoped /comments change', async () => {
  const original = globalThis.fetch
  const calls: Array<{ url: string; body: unknown }> = []
  const changes: Array<ReturnType<typeof parseFsdbChange>> = []
  const onChange = (event: Event) => {
    changes.push(parseFsdbChange(event))
  }
  window.addEventListener(FSDB_CHANGE_EVENT, onChange)
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch
  try {
    const ok = await apiUpdateComment('cmt_1', { status: 'resolved' })
    assert.equal(ok, true)
    assert.deepEqual(calls, [
      {
        url: '/api/db/update',
        body: { path: '/comments/cmt_1', content: { status: 'resolved' } },
      },
    ])
    assert.deepEqual(changes, [{ scope: 'records', path: '/comments' }])
  } finally {
    window.removeEventListener(FSDB_CHANGE_EVENT, onChange)
    globalThis.fetch = original
  }
})

test('sortCommentThreadsByPosition orders threads by document start pos, detached last', () => {
  const mk = (id: string, createdAt: number): CommentThread => ({
    root: {
      id,
      body: id,
      targetPath: '/pages/p1',
      threadId: id,
      parentId: '',
      status: 'open',
      anchor: null,
      author: 'Alice',
      createdAt,
      updatedAt: createdAt,
    },
    replies: [],
  })
  const threads = [mk('later_in_doc', 100), mk('detached', 50), mk('earlier_in_doc', 300), mk('same_start_longer', 200)]
  const positions = new Map([
    ['later_in_doc', { from: 40, to: 50 }],
    ['earlier_in_doc', { from: 10, to: 15 }],
    ['same_start_longer', { from: 10, to: 25 }],
  ])
  const sorted = sortCommentThreadsByPosition(threads, positions)
  assert.deepEqual(
    sorted.map((t) => t.root.id),
    ['earlier_in_doc', 'same_start_longer', 'later_in_doc', 'detached'],
  )
})

test('layoutRailCards aligns cards to anchor lines and prevents vertical overlap', () => {
  const { tops, totalHeight } = layoutRailCards(
    [
      { id: 'c1', desiredTop: 100, height: 120 },
      { id: 'c2', desiredTop: 150, height: 100 }, // collides with c1 (ends at 220) -> pushed to 230
      { id: 'c3', desiredTop: 500, height: 90 }, // far below -> stays at 500
      { id: 'c4', desiredTop: null, height: 80 }, // detached -> stacks after c3 at 600
    ],
    34,
    10,
  )
  assert.equal(tops.get('c1'), 100)
  assert.equal(tops.get('c2'), 230)
  assert.equal(tops.get('c3'), 500)
  assert.equal(tops.get('c4'), 600)
  assert.equal(totalHeight, 690)
})

test('comment hotkey Mod+m matches Cmd/Ctrl+M without Alt/Shift and guards isComposing', () => {
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'm', metaKey: true }), 'Mod+m'), true)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'M', ctrlKey: true }), 'Mod+m'), true)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'm', metaKey: true, isComposing: true }), 'Mod+m'), false)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'm', metaKey: true, altKey: true }), 'Mod+m'), false)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'm', metaKey: true, shiftKey: true }), 'Mod+m'), false)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'k', metaKey: true }), 'Mod+m'), false)
})

test('INLINE_COMMENT_POPOVER_MIDDLEWARE places popover below anchor like Cmd+K and flips above near bottom', async () => {
  const prevWidth = window.innerWidth
  const prevHeight = window.innerHeight
  const prevClientWidth = Object.getOwnPropertyDescriptor(document.documentElement, 'clientWidth')
  const prevClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight')
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: 1280 })
  Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 800 })
  const floating = document.createElement('div')
  document.body.appendChild(floating)
  Object.defineProperty(floating, 'offsetWidth', { configurable: true, value: 312 })
  Object.defineProperty(floating, 'offsetHeight', { configurable: true, value: 180 })
  Object.defineProperty(floating, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ x: 0, y: 0, top: 0, left: 0, right: 312, bottom: 180, width: 312, height: 180, toJSON() {} }),
  })
  const makeRef = (r: { top: number; bottom: number; left: number; right: number }): VirtualElement => ({
    getBoundingClientRect: () => ({
      x: r.left,
      y: r.top,
      top: r.top,
      bottom: r.bottom,
      left: r.left,
      right: r.right,
      width: r.right - r.left,
      height: r.bottom - r.top,
      toJSON() {},
    }),
  })
  try {
    const below = await computePosition(makeRef({ top: 360, bottom: 384, left: 220, right: 420 }), floating, {
      placement: 'bottom-start',
      strategy: 'fixed',
      middleware: INLINE_COMMENT_POPOVER_MIDDLEWARE,
    })
    assert.equal(Math.round(below.y), 384 + 8)
    assert.equal(Math.round(below.x), 220)

    const above = await computePosition(makeRef({ top: 700, bottom: 724, left: 1100, right: 1200 }), floating, {
      placement: 'bottom-start',
      strategy: 'fixed',
      middleware: INLINE_COMMENT_POPOVER_MIDDLEWARE,
    })
    assert.equal(Math.round(above.y), 700 - 180 - 8)
    assert.equal(Math.round(above.x), 1280 - 312 - 12)
  } finally {
    floating.remove()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
    if (prevClientWidth) Object.defineProperty(document.documentElement, 'clientWidth', prevClientWidth)
    else delete (document.documentElement as unknown as Record<string, unknown>).clientWidth
    if (prevClientHeight) Object.defineProperty(document.documentElement, 'clientHeight', prevClientHeight)
    else delete (document.documentElement as unknown as Record<string, unknown>).clientHeight
  }
})

test('CommentInlinePopover views a single clicked thread without rendering other threads and can open all', async () => {
  let openedAll: string | undefined
  let closed = false
  render(
    <CommentInlinePopover
      target={{ kind: 'view', threadIds: ['cmt_1'], rect: { top: 300, bottom: 320, left: 200, right: 320 } }}
      threads={THREADS}
      totalOpenCount={3}
      detachedIds={new Set()}
      onClose={() => { closed = true }}
      onOpenAll={(id) => { openedAll = id }}
      onCreateThread={() => undefined}
      onReplyThread={() => undefined}
      onSetStatus={() => undefined}
      onDelete={() => undefined}
    />,
  )
  assert.ok(screen.getByText('这里建议改成升序默认'))
  assert.equal(screen.queryByText('已修复的旧批注'), null)
  fireEvent.click(screen.getByText('查看全部批注 (3)'))
  assert.equal(openedAll, 'cmt_1')
  assert.equal(closed, false)
})

test('CommentPanel displays author avatar and name and jumps to workspace member on click', async () => {
  const revealed: Array<Record<string, unknown>> = []
  const onReveal = (e: Event) => {
    revealed.push((e as CustomEvent).detail as Record<string, unknown>)
  }
  window.addEventListener('biu:inspector-reveal', onReveal)
  try {
    let selected = ''
    const memberThread: CommentThread = {
      root: {
        id: 'cmt_member',
        body: '请确认这一段',
        targetPath: '/pages/p1',
        threadId: 'cmt_member',
        parentId: '',
        status: 'open',
        anchor: { blockId: 'b1', quote: '目标文本', prefix: '', suffix: '', offset: 0 },
        author: '文馨',
        createdBy: { kind: 'user', accountId: 'acc_wenxin', name: '文馨' },
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
      replies: [],
    }
    render(
      <CommentPanel
        threads={[memberThread]}
        filter="open"
        activeId=""
        detachedIds={new Set()}
        draftAnchor={null}
        onCancelDraft={() => undefined}
        onCreateThread={() => undefined}
        onReplyThread={() => undefined}
        onSetStatus={() => undefined}
        onDelete={() => undefined}
        onSelectThread={(id) => { selected = id }}
      />,
    )
    const authorBtn = screen.getByTestId('editor-comment-author-link')
    assert.match(authorBtn.textContent ?? '', /文馨/)
    assert.ok(authorBtn.querySelector('[data-ai-avatar="mesh"]'))
    fireEvent.click(authorBtn)
    assert.equal(selected, '')
    assert.deepEqual(revealed, [{ collection: '/workspace-members', recordId: 'acc_wenxin', unique: true }])
  } finally {
    window.removeEventListener('biu:inspector-reveal', onReveal)
  }
})

test('estimateTopLevelBlockTop and measurePosTopOffset fall back to top-level block offsetTop for off-screen content-visibility blocks', () => {
  const host = document.createElement('div')
  const tiptap = document.createElement('div')
  const block0 = document.createElement('p')
  const block1 = document.createElement('p')
  const markEl = document.createElement('span')
  markEl.className = 'editor-comment-mark'
  block1.appendChild(markEl)
  tiptap.append(block0, block1)
  host.appendChild(tiptap)

  Object.defineProperty(host, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ top: 100, bottom: 2000, left: 0, right: 800, width: 800, height: 1900, x: 0, y: 100, toJSON() {} }),
  })
  Object.defineProperty(block1, 'offsetParent', { configurable: true, value: host })
  Object.defineProperty(block1, 'offsetTop', { configurable: true, value: 1240 })

  const fakeEditor = {
    state: {
      doc: {
        content: { size: 100 },
        resolve: () => ({ index: () => 1 }),
      },
    },
    view: {
      dom: tiptap,
      // Simulate content-visibility: auto skipped block returning zero-height coords
      coordsAtPos: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
    },
  } as unknown as Parameters<typeof estimateTopLevelBlockTop>[0]

  // markEl inside off-screen block falls back to block1's offsetTop (100 + 1240 = 1340 viewport top)
  assert.equal(estimateTopLevelBlockTop(fakeEditor, host, { markEl }), 1340)
  // measurePosTopOffset subtracts baseTop (100) => 1240
  assert.equal(measurePosTopOffset(fakeEditor, 50, 100, host), 1240)
})

test('portaled comment inline popover and table cell bg popover styles are not scoped under .page-editor', () => {
  const css = readFileSync(resolve(import.meta.dirname, './editor.css'), 'utf8')
  assert.match(css, /^\.editor-comment-composer,\.editor-comment-card\{[^}]*background:var\(--biu-color-bg-popover\)/m)
  assert.match(css, /^\.editor-comment-quote\{/m)
  assert.match(css, /^\.editor-comment-actions\{/m)
  assert.match(css, /^\.editor-comment-icon-btn\{/m)
  assert.match(css, /^\.editor-comment-text\{/m)
  assert.match(css, /^\.editor-comment-input,\.editor-comment-reply-input\{[^}]*background:var\(--biu-color-bg-input\)/m)
  assert.match(css, /^\.page-table-cell-bg-pop\{[^}]*background:var\(--biu-color-bg-popover\)/m)
})
