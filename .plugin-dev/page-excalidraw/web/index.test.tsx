// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type MockExcalidrawProps = {
  initialData?: { elements?: unknown[]; appState?: Record<string, unknown>; files?: Record<string, unknown> }
  onChange?: (elements: unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) => void
  excalidrawAPI?: (api: {
    refresh: () => void
    scrollToContent: () => void
    updateScene: (data: { elements?: unknown; appState?: Record<string, unknown>; captureUpdate?: unknown }) => void
    addFiles: (files: unknown[]) => void
  } | null) => void
}

const excalidrawHarness = vi.hoisted(() => ({
  latestProps: null as MockExcalidrawProps | null,
  updateScene: vi.fn(),
  addFiles: vi.fn(),
  refresh: vi.fn(),
  scrollToContent: vi.fn(),
}))

vi.mock('@excalidraw/excalidraw/index.css', () => ({}))
vi.mock('@excalidraw/excalidraw', () => ({
  Excalidraw: (props: MockExcalidrawProps) => {
    excalidrawHarness.latestProps = props
    useEffect(() => {
      props.excalidrawAPI?.({
        refresh: excalidrawHarness.refresh,
        scrollToContent: excalidrawHarness.scrollToContent,
        updateScene: excalidrawHarness.updateScene,
        addFiles: excalidrawHarness.addFiles,
      })
      return () => {
        props.excalidrawAPI?.(null)
      }
    }, [props.excalidrawAPI])
    return <div data-testid="mock-excalidraw" />
  },
}))

import { apply } from './index.tsx'

type RegisteredSpec = {
  kind: string
  plugin: string
  View: (props: {
    data: Record<string, unknown>
    update: (p: Record<string, unknown>) => void
    writable: boolean
    selected?: boolean
  }) => unknown
}

function getRegisteredBoard(): RegisteredSpec['View'] {
  let captured: RegisteredSpec | null = null
  apply({
    blockEditor: {
      registerBlock: (spec) => {
        captured = spec
      },
    },
  })
  if (!captured) throw new Error('expected excalidraw block to be registered')
  return (captured as RegisteredSpec).View
}

function makeShape(id: string) {
  return { id, type: 'rectangle', x: 10, y: 20, width: 100, height: 60 }
}

function readHeader(headers: HeadersInit | undefined, name: string) {
  if (!headers) return ''
  return new Headers(headers).get(name) ?? ''
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

describe('page-excalidraw save and persistence', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-24T12:00:00Z'))
    excalidrawHarness.latestProps = null
    excalidrawHarness.updateScene.mockClear()
    excalidrawHarness.addFiles.mockClear()
    excalidrawHarness.refresh.mockClear()
    excalidrawHarness.scrollToContent.mockClear()
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }) as typeof requestAnimationFrame
  })

  afterEach(async () => {
    cleanup()
    await flushMicrotasks()
    vi.useRealTimers()
    globalThis.fetch = originalFetch
  })

  it('creates a new blank board via PUT /api/db/file with resource path and persists consecutive edits using JSON etag', async () => {
    const pagePath = '/pages/oruvlboxups7'
    const file = 'assets/excalidraw-new-test.json'
    let serverEtag = ''
    let serverBody = ''
    const calls: Array<{ method: string; url: string; pathHeader: string; ifMatch: string; body: string }> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const pathHeader = readHeader(init?.headers, 'x-biu-resource-path')
      const ifMatch = readHeader(init?.headers, 'If-Match')
      const body = typeof init?.body === 'string' ? init.body : ''
      calls.push({ method, url, pathHeader, ifMatch, body })

      if (method === 'GET') {
        if (!serverBody) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
        return new Response(serverBody, { status: 200, headers: { ETag: `"${serverEtag}"` } })
      }
      if (method === 'PUT') {
        if (pathHeader !== pagePath && !url.includes(`path=${encodeURIComponent(pagePath)}`)) {
          return new Response(JSON.stringify({ error: 'resource path required' }), { status: 400 })
        }
        const normalizedMatch = ifMatch.replace(/^W\//, '').replaceAll('"', '')
        if (serverEtag && normalizedMatch && normalizedMatch !== serverEtag) {
          return new Response(JSON.stringify({ error: 'etag conflict', etag: serverEtag }), { status: 409 })
        }
        serverBody = body
        serverEtag = `etag-${calls.filter((c) => c.method === 'PUT').length}`
        // Matches writeUploadedAsset: etag is returned in JSON body without an HTTP ETag header.
        return new Response(JSON.stringify({ ok: true, name: 'excalidraw-new-test.json', etag: serverEtag }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const Board = getRegisteredBoard()
    render(
      <div className="page-editor" data-page-record="oruvlboxups7" data-page-path={pagePath}>
        <Board data={{ file, title: '测试画板' }} update={vi.fn()} writable selected />
      </div>,
    )

    await act(async () => {
      await flushMicrotasks()
    })

    // 1. Initial load returned 404 and initialized via PUT /api/db/file with resource path.
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: `/api/db/file/${encodeURIComponent('excalidraw-new-test.json')}?path=${encodeURIComponent(pagePath)}`,
      pathHeader: pagePath,
    })
    expect(calls[1]).toMatchObject({
      method: 'PUT',
      url: `/api/db/file/${encodeURIComponent('excalidraw-new-test.json')}?path=${encodeURIComponent(pagePath)}`,
      pathHeader: pagePath,
      ifMatch: '',
    })
    expect(calls.every((c) => !c.url.includes('/api/page/file/'))).toBe(true)

    // Advance past initial mount ignore window and draw first shape.
    await act(async () => {
      vi.advanceTimersByTime(1300)
    })
    const rect1 = makeShape('rect-1')
    act(() => {
      excalidrawHarness.latestProps?.onChange?.([rect1], { theme: 'light' }, {})
    })
    await act(async () => {
      vi.advanceTimersByTime(450)
      await flushMicrotasks()
    })

    expect(calls[2]).toMatchObject({
      method: 'PUT',
      url: `/api/db/file/${encodeURIComponent('excalidraw-new-test.json')}?path=${encodeURIComponent(pagePath)}`,
      pathHeader: pagePath,
      ifMatch: '"etag-1"',
    })
    expect(JSON.parse(serverBody).elements).toEqual([rect1])
    // Must not reload/wipe canvas after save.
    expect(excalidrawHarness.updateScene).not.toHaveBeenCalled()
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1)

    // 2. Draw a second shape only 300ms after first save completes (inside broadcast quiet window).
    const rect2 = makeShape('rect-2')
    await act(async () => {
      vi.advanceTimersByTime(300)
      excalidrawHarness.latestProps?.onChange?.([rect1, rect2], { theme: 'light' }, {})
      vi.advanceTimersByTime(450)
      await flushMicrotasks()
    })

    expect(calls[3]).toMatchObject({
      method: 'PUT',
      url: `/api/db/file/${encodeURIComponent('excalidraw-new-test.json')}?path=${encodeURIComponent(pagePath)}`,
      pathHeader: pagePath,
      ifMatch: '"etag-2"',
    })
    expect(JSON.parse(serverBody).elements).toEqual([rect1, rect2])
    expect(excalidrawHarness.updateScene).not.toHaveBeenCalled()
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1)
  })

  it('does not reload or wipe the canvas on non-409 save failures', async () => {
    const pagePath = '/pages/oruvlboxups7'
    const file = 'assets/excalidraw-fail-test.json'
    let failPut = true
    const calls: Array<{ method: string; url: string; ifMatch: string }> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const ifMatch = readHeader(init?.headers, 'If-Match')
      calls.push({ method, url, ifMatch })

      if (method === 'GET') {
        return new Response(JSON.stringify({ elements: [], appState: {}, files: {} }), {
          status: 200,
          headers: { ETag: '"etag-init"' },
        })
      }
      if (method === 'PUT') {
        if (failPut) return new Response(JSON.stringify({ error: 'server error' }), { status: 500 })
        return new Response(JSON.stringify({ ok: true, name: 'excalidraw-fail-test.json', etag: 'etag-saved' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const Board = getRegisteredBoard()
    render(
      <div className="page-editor" data-page-record="oruvlboxups7" data-page-path={pagePath}>
        <Board data={{ file, title: '失败保留' }} update={vi.fn()} writable />
      </div>,
    )

    await act(async () => {
      await flushMicrotasks()
    })
    await act(async () => {
      vi.advanceTimersByTime(1300)
    })

    const rect1 = makeShape('rect-keep')
    await act(async () => {
      excalidrawHarness.latestProps?.onChange?.([rect1], { theme: 'light' }, {})
      vi.advanceTimersByTime(450)
      await flushMicrotasks()
    })

    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1)
    // Crucial: non-409 failure must NOT trigger reloadHost GET or updateScene wipe.
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1)
    expect(excalidrawHarness.updateScene).not.toHaveBeenCalled()

    // Retrying the exact same scene later succeeds once the server recovers.
    failPut = false
    await act(async () => {
      excalidrawHarness.latestProps?.onChange?.([rect1], { theme: 'light' }, {})
      vi.advanceTimersByTime(450)
      await flushMicrotasks()
    })

    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2)
    expect(calls.filter((c) => c.method === 'PUT')[1]?.ifMatch).toBe('"etag-init"')
    expect(excalidrawHarness.updateScene).not.toHaveBeenCalled()
  })

  it('reloads remote scene on a true 409 conflict only when there are no newer pending local edits', async () => {
    const pagePath = '/pages/oruvlboxups7'
    const file = 'assets/excalidraw-conflict-test.json'
    const remoteShape = makeShape('remote-rect')
    let getCount = 0
    let putCount = 0
    const ifMatches: string[] = []

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        getCount += 1
        if (getCount === 1) {
          return new Response(JSON.stringify({ elements: [], appState: {}, files: {} }), {
            status: 200,
            headers: { ETag: '"etag-1"' },
          })
        }
        return new Response(JSON.stringify({ elements: [remoteShape], appState: {}, files: {} }), {
          status: 200,
          headers: { ETag: '"etag-remote"' },
        })
      }
      if (method === 'PUT') {
        putCount += 1
        ifMatches.push(readHeader(init?.headers, 'If-Match'))
        if (putCount === 1) {
          return new Response(JSON.stringify({ error: 'etag conflict', etag: 'etag-remote' }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ ok: true, name: 'excalidraw-conflict-test.json', etag: 'etag-2' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const Board = getRegisteredBoard()
    render(
      <div className="page-editor" data-page-record="oruvlboxups7" data-page-path={pagePath}>
        <Board data={{ file, title: '冲突处理' }} update={vi.fn()} writable />
      </div>,
    )

    await act(async () => {
      await flushMicrotasks()
    })
    await act(async () => {
      vi.advanceTimersByTime(1300)
    })

    await act(async () => {
      excalidrawHarness.latestProps?.onChange?.([makeShape('local-stale')], { theme: 'light' }, {})
      vi.advanceTimersByTime(450)
      await flushMicrotasks()
    })

    // True 409 with no newer edit triggers reloadHost and applies remote scene.
    expect(getCount).toBe(2)
    expect(ifMatches).toEqual(['"etag-1"'])
    expect(excalidrawHarness.updateScene).toHaveBeenCalledWith(
      expect.objectContaining({
        elements: [remoteShape],
        captureUpdate: 'NEVER',
      }),
    )
  })

  it('keeps newer pending local edits on a 409 conflict and retries with the server etag', async () => {
    const pagePath = '/pages/oruvlboxups7'
    const file = 'assets/excalidraw-conflict-pending-test.json'
    let getCount = 0
    let putCount = 0
    let resolveFirstPut: ((res: Response) => void) | null = null
    const ifMatches: string[] = []
    const savedBodies: string[] = []

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        getCount += 1
        return new Response(JSON.stringify({ elements: [], appState: {}, files: {} }), {
          status: 200,
          headers: { ETag: '"etag-1"' },
        })
      }
      if (method === 'PUT') {
        putCount += 1
        ifMatches.push(readHeader(init?.headers, 'If-Match'))
        savedBodies.push(typeof init?.body === 'string' ? init.body : '')
        if (putCount === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirstPut = resolve
          })
        }
        return new Response(JSON.stringify({ ok: true, name: 'excalidraw-conflict-pending-test.json', etag: 'etag-final' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const Board = getRegisteredBoard()
    render(
      <div className="page-editor" data-page-record="oruvlboxups7" data-page-path={pagePath}>
        <Board data={{ file, title: '并发冲突保护' }} update={vi.fn()} writable />
      </div>,
    )

    await act(async () => {
      await flushMicrotasks()
    })
    await act(async () => {
      vi.advanceTimersByTime(1300)
    })

    // First edit starts PUT #1 (still in flight).
    await act(async () => {
      excalidrawHarness.latestProps?.onChange?.([makeShape('rect-1')], { theme: 'light' }, {})
      vi.advanceTimersByTime(400)
      await flushMicrotasks()
    })
    expect(putCount).toBe(1)

    // User draws a second shape while PUT #1 is still in flight.
    const rect2 = makeShape('rect-2')
    await act(async () => {
      excalidrawHarness.latestProps?.onChange?.([makeShape('rect-1'), rect2], { theme: 'light' }, {})
      vi.advanceTimersByTime(400)
      await flushMicrotasks()
    })

    // PUT #1 returns 409 with etag-remote while the newer edit is already queued.
    await act(async () => {
      resolveFirstPut?.(
        new Response(JSON.stringify({ error: 'etag conflict', etag: 'etag-remote' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      await flushMicrotasks(16)
    })

    expect(getCount).toBe(1)
    expect(excalidrawHarness.updateScene).not.toHaveBeenCalled()
    expect(putCount).toBe(2)
    expect(ifMatches).toEqual(['"etag-1"', '"etag-remote"'])
    expect(JSON.parse(savedBodies[1]!).elements).toHaveLength(2)
  })
})
