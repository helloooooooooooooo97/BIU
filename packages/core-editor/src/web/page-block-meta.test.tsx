import { test } from 'vitest'
import assert from 'node:assert/strict'
import { act, render, waitFor } from '@testing-library/react'
import { blockDataUnchanged, clearPendingPageBlockEnable, ENABLE_PAGE_BLOCK_PLUGIN, formatPageBlockFence, parsePageBlockData, parsePageBlockMeta, pendingPageBlockEnableKind, readPageBlockFence, requestEnablePageBlockPlugin, setPageBlockPluginPhase, takePageBlockFence } from './page-block-meta.ts'
import { PageBlockMissing } from './page-plugin-host.tsx'
import { PageBlockView } from './page-block-view.tsx'

test('page block fence keeps plugin id in the document', () => {
  assert.deepEqual(parsePageBlockMeta('kind=excalidraw plugin=page-excalidraw'), {
    kind: 'excalidraw',
    plugin: 'page-excalidraw',
    id: '',
    extras: {},
  })
  assert.match(
    formatPageBlockFence('excalidraw', 'page-excalidraw', { file: 'assets/a.json' }, 'ab12cd34'),
    /:::editorBlock \{kind=excalidraw plugin=page-excalidraw id=ab12cd34\}/,
  )
})

test('missing block shows stored source and asks to enable the stored plugin', async () => {
  const { container } = render(
    <PageBlockMissing kind="excalidraw" plugin="page-excalidraw" data={{ file: 'assets/a.json' }} />,
  )
  await waitFor(() => assert.match(container.textContent ?? '', /assets\/a\.json/))
  const text = container.textContent ?? ''
  assert.doesNotMatch(text, /未启用「/)
  assert.doesNotMatch(text, /文档里已经存/)
  assert.match(text, /page-excalidraw/)
  assert.doesNotMatch(text, /未运行/)
  assert.doesNotMatch(text, /源码/)
  const enable = container.querySelector('[data-testid="page-block-enable"]')
  assert.equal(enable?.getAttribute('aria-label'), '启用')
  assert.ok(enable?.querySelector('svg'))
  assert.ok(container.querySelector('[data-testid="page-source-editor"]'))
})

test('sandbox pageBlock fence stores code and data as attachments', () => {
  assert.deepEqual(parsePageBlockMeta('kind=sandbox plugin=page-sandbox deck=true'), {
    kind: 'sandbox',
    plugin: 'page-sandbox',
    id: '',
    extras: { deck: true },
  })
  const src = formatPageBlockFence('sandbox', 'page-sandbox', {
    file: 'assets/sandbox-ab12cd34.jsx',
    dataFile: 'assets/sandbox-data-ab12cd34.json',
    source: 'export default function App() { return <div>爱乐之城</div> }',
    deck: true,
  })
  assert.match(src, /:::editorBlock \{kind=sandbox plugin=page-sandbox\}/)
  assert.doesNotMatch(src, /\bdeck=/)
  assert.match(src, /"file": "assets\/sandbox-ab12cd34.jsx"/)
  assert.match(src, /"dataFile": "assets\/sandbox-data-ab12cd34.json"/)
  assert.doesNotMatch(src, /export default function App/)
  assert.doesNotMatch(src, /"html":/)
  const legacy = formatPageBlockFence('sandbox', 'page-sandbox', {
    source: 'export default function App() { return <div>爱乐之城</div> }',
  })
  assert.match(legacy, /export default function App/)
  assert.match(legacy, /爱乐之城/)
  const live = formatPageBlockFence('sandbox', 'page-sandbox', {
    html: 'export default function App() { return <div>Sandbox</div> }',
    deck: true,
  })
  assert.match(live, /export default function App/)
  assert.deepEqual(parsePageBlockData('sandbox', 'export default function App() { return <div /> }', { deck: false }), {
    deck: false,
    source: 'export default function App() { return <div /> }',
  })
  assert.equal((parsePageBlockData('sandbox', '{"html":"<p>旧</p>","deck":true}') as Record<string, unknown>).source, '<p>旧</p>')
  const sized = formatPageBlockFence('sandbox', 'page-sandbox', {
    source: 'export default function App() { return <div>卡</div> }',
    deck: true,
    width: '100%',
    height: '100vh',
  })
  assert.match(sized, /width=100%/)
  assert.match(sized, /height=100vh/)
  assert.deepEqual(parsePageBlockMeta('kind=sandbox plugin=page-sandbox id=ab12cd34 deck=true'), {
    kind: 'sandbox',
    plugin: 'page-sandbox',
    id: 'ab12cd34',
    extras: { deck: true },
  })
})

test('video pageBlock fence stores the tag script, not JSON', () => {
  const src = formatPageBlockFence('video', 'page-video', {
    script: '<timeline fps=30>\n  <track><title dur=1s>Hi</title></track>\n</timeline>',
    clips: [{ kind: 'title' }],
  }, 'viddemo1')
  assert.match(src, /:::editorBlock \{kind=video plugin=page-video id=viddemo1\}/)
  assert.match(src, /<title dur=1s>Hi<\/title>/)
  assert.doesNotMatch(src, /"script":/)
  assert.deepEqual(parsePageBlockData('video', '<timeline fps=24>\n  <track><scene dur=1s>A</scene></track>\n</timeline>'), {
    script: '<timeline fps=24>\n  <track><scene dur=1s>A</scene></track>\n</timeline>',
  })
  assert.match(String((parsePageBlockData('video', '{"script":"<timeline></timeline>"}') as Record<string, unknown>).script), /<timeline><\/timeline>/)
})

test('takePageBlockFence does not close on ::: inside the registered body', () => {
  const src = `:::editorBlock {kind=video plugin=page-video id=viddemo1}
<timeline>
:::
<track />
</timeline>
:::

:::cell
`
  const taken = takePageBlockFence(src)
  assert.ok(taken)
  assert.match(taken!.body, /<timeline>\n:::\n<track \/>/)
  assert.match(taken!.raw, /<\/timeline>\n:::$/)
})

test('page block fence format then parse roundtrips kind plugin id and data', () => {
  const json = readPageBlockFence(formatPageBlockFence('excalidraw', 'page-excalidraw', { file: 'assets/a.json' }, 'ab12cd34'))
  const jsonData = json.data as Record<string, unknown>
  assert.equal(json.kind, 'excalidraw')
  assert.equal(json.plugin, 'page-excalidraw')
  assert.equal(json.id, 'ab12cd34')
  assert.equal(jsonData.file, 'assets/a.json')
  const box = readPageBlockFence(formatPageBlockFence('sandbox', 'page-sandbox', { file: 'assets/sandbox-sandbx01.jsx', dataFile: 'assets/sandbox-data-sandbx01.json', deck: true, title: '海报' }, 'sandbx01'))
  const boxData = box.data as Record<string, unknown>
  assert.equal(box.kind, 'sandbox')
  assert.equal(box.plugin, 'page-sandbox')
  assert.equal(box.id, 'sandbx01')
  assert.equal(boxData.file, 'assets/sandbox-sandbx01.jsx')
  assert.equal(boxData.dataFile, 'assets/sandbox-data-sandbx01.json')
  assert.equal(boxData.source, undefined)
  assert.equal(boxData.deck, undefined)
  assert.equal(boxData.title, '海报')
  const legacy = readPageBlockFence(formatPageBlockFence('sandbox', 'page-sandbox', { source: 'export default function App(){return <div/>}' }, 'sandbx01'))
  assert.equal((legacy.data as Record<string, unknown>).source, 'export default function App(){return <div/>}')
  const video = readPageBlockFence(formatPageBlockFence('video', 'page-video', { script: '<timeline></timeline>' }, 'viddemo1'))
  assert.equal(video.kind, 'video')
  assert.equal(video.plugin, 'page-video')
  assert.equal(video.id, 'viddemo1')
  assert.equal((video.data as Record<string, unknown>).script, '<timeline></timeline>')
})

test('sandbox pageBlock fence keeps title on the header', () => {
  const src = formatPageBlockFence('sandbox', 'page-sandbox', {
    source: 'export default function App(){return <div/>}',
    title: '海报',
  }, 'ab12cd34')
  assert.match(src, /title="海报"/)
  assert.equal(parsePageBlockMeta(src.match(/\{([^}]*)\}/)?.[1] ?? '').extras.title, '海报')
})

test('unchanged block data does not count as an edit', () => {
  assert.equal(blockDataUnchanged({ sid: 'a', n: 1 }, { sid: 'a', n: 1 }), true)
  assert.equal(blockDataUnchanged({ sid: 'a' }, { sid: 'b' }), false)
  assert.equal(blockDataUnchanged({ nested: { on: true } }, { nested: { on: true } }), true)
})

test('missing plugin keeps the fence and says it does not exist', () => {
  const { container } = render(
    <PageBlockMissing kind="geo" plugin="page-geo" data={{ title: '地球' }} phase="missing" />,
  )
  assert.equal(container.querySelector('[data-testid="page-block-missing"]')?.getAttribute('data-plugin-phase'), 'missing')
  assert.match(container.textContent ?? '', /插件不存在/)
  assert.match(container.textContent ?? '', /"title": "地球"/)
  assert.doesNotMatch(container.textContent ?? '', /:::editorBlock/)
  assert.doesNotMatch(container.textContent ?? '', /正在加载/)
  assert.ok(container.querySelector('[data-testid="page-source-editor"]'))
  assert.ok(container.querySelector('[data-testid="page-block-enable"]'))
})

test('loading plugin hides the fence and keeps the block shell', () => {
  const { container } = render(
    <PageBlockMissing kind="excalidraw" plugin="page-excalidraw" data={{ file: 'assets/a.json' }} phase="loading" />,
  )
  assert.equal(container.querySelector('[data-testid="page-block-missing"]')?.getAttribute('data-plugin-phase'), 'loading')
  assert.match(container.textContent ?? '', /正在加载/)
  assert.equal(container.querySelector('.page-block-missing-source'), null)
  assert.equal(container.querySelector('[data-testid="page-block-enable"]'), null)
})

test('deferred plugins wait for a forced enable click', () => {
  setPageBlockPluginPhase('page-excalidraw', 'deferred')
  const seen: Array<{ plugin: string; force: boolean }> = []
  const onEnable = (event: Event) => {
    const detail = (event as CustomEvent<{ plugin?: string; force?: boolean }>).detail
    seen.push({ plugin: String(detail?.plugin ?? ''), force: detail?.force === true })
  }
  window.addEventListener(ENABLE_PAGE_BLOCK_PLUGIN, onEnable)
  requestEnablePageBlockPlugin('page-excalidraw', 'excalidraw')
  assert.deepEqual(seen, [])
  requestEnablePageBlockPlugin('page-excalidraw', 'excalidraw', { force: true })
  window.removeEventListener(ENABLE_PAGE_BLOCK_PLUGIN, onEnable)
  assert.deepEqual(seen, [{ plugin: 'page-excalidraw', force: true }])
  setPageBlockPluginPhase('page-excalidraw', 'idle')
  const pending = (globalThis as typeof globalThis & { __biuPendingPageBlockEnables?: Map<string, string> }).__biuPendingPageBlockEnables
  pending?.delete('page-excalidraw')
})

test('enable button only dispatches the stored plugin id', () => {
  setPageBlockPluginPhase('page-excalidraw', 'idle')
  const seen: string[] = []
  const onEnable = (event: Event) => {
    seen.push(String((event as CustomEvent<{ plugin?: string }>).detail?.plugin ?? ''))
  }
  window.addEventListener(ENABLE_PAGE_BLOCK_PLUGIN, onEnable)
  requestEnablePageBlockPlugin('page-excalidraw', 'excalidraw')
  window.removeEventListener(ENABLE_PAGE_BLOCK_PLUGIN, onEnable)
  assert.deepEqual(seen, ['page-excalidraw'])
  assert.equal(pendingPageBlockEnableKind('page-excalidraw'), 'excalidraw')
  setPageBlockPluginPhase('page-excalidraw', 'idle')
  clearPendingPageBlockEnable('page-excalidraw')
})

test('PageBlockView lazily mounts PagePluginSurface via IntersectionObserver, remembers measured height, and mounts immediately when selected or cloning', () => {
  const origIO = globalThis.IntersectionObserver
  const observed: Array<{
    cb: IntersectionObserverCallback
    options?: IntersectionObserverInit
    target: Element | null
  }> = []
  class MockIntersectionObserver implements IntersectionObserver {
    readonly root = null
    readonly rootMargin: string
    readonly thresholds = [0]
    private record: { cb: IntersectionObserverCallback; options?: IntersectionObserverInit; target: Element | null }
    constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.rootMargin = options?.rootMargin ?? '0px'
      this.record = { cb, options, target: null }
      observed.push(this.record)
    }
    observe(target: Element) {
      this.record.target = target
    }
    unobserve() {}
    disconnect() {}
    takeRecords(): IntersectionObserverEntry[] {
      return []
    }
  }
  globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver

  const makeProps = (overrides?: { selected?: boolean; data?: Record<string, unknown> }) =>
    ({
      node: {
        attrs: {
          kind: 'card',
          plugin: 'page-card',
          id: 'blk00001',
          data: overrides?.data ?? { title: 'Demo' },
        },
      },
      updateAttributes: () => undefined,
      editor: { isEditable: true, isDestroyed: false, chain: () => ({ setNodeSelection: () => ({ run: () => true }) }) },
      getPos: () => 0,
      selected: overrides?.selected ?? false,
    }) as unknown as Parameters<typeof PageBlockView>[0]

  try {
    setPageBlockPluginPhase('page-card', 'missing')
    // 1. Off-screen unselected block renders lightweight wrapper shell with placeholder height
    const { container, rerender, unmount } = render(<PageBlockView {...makeProps()} />)
    const wrapper = container.querySelector('[data-testid="page-block-card"]') as HTMLElement | null
    assert.ok(wrapper)
    assert.equal(observed[0]?.options?.rootMargin, '400px 0px')
    assert.equal(container.querySelector('[data-testid="page-block-missing"]'), null)
    assert.equal(wrapper.style.minHeight, '200px')

    // 2. Intersecting mounts PagePluginSurface; leaving remembers real height (360px)
    Object.defineProperty(wrapper, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 0, bottom: 360, left: 0, right: 600, width: 600, height: 360, x: 0, y: 0, toJSON() {} }),
    })
    act(() => {
      observed[0]!.cb([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    assert.ok(container.querySelector('[data-testid="page-block-missing"]'))
    assert.equal(wrapper.style.minHeight, '')

    act(() => {
      observed[0]!.cb([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    assert.equal(container.querySelector('[data-testid="page-block-missing"]'), null)
    assert.equal(wrapper.style.minHeight, '360px')

    // 3. Becoming selected mounts immediately even while off-screen
    rerender(<PageBlockView {...makeProps({ selected: true })} />)
    assert.ok(container.querySelector('[data-testid="page-block-missing"]'))
    unmount()

    // 4. Cloning asset mounts immediately even when unselected & off-screen
    const cloneView = render(
      <PageBlockView {...makeProps({ selected: false, data: { cloneFrom: 'assets/a.json' } })} />,
    )
    assert.ok(cloneView.container.querySelector('.page-block-missing'))
    cloneView.unmount()
  } finally {
    globalThis.IntersectionObserver = origIO
    setPageBlockPluginPhase('page-card', 'idle')
  }
})
