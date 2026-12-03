import { expect, vi } from 'vitest'
import { cleanup, render, type RenderOptions } from '@testing-library/react'
import { createElement, type ReactElement } from 'react'
import { RenderBoundary } from '@biu/biu-ui'

export interface RecordedRequest {
  method: string
  url: string
  pathname: string
  searchParams: URLSearchParams
  bodyText: string
  bodyJson: unknown
}

export type FetchRouteHandler = (
  req: RecordedRequest,
  rawInit?: RequestInit,
) => Response | Promise<Response> | null | undefined

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export function installJsdomPolyfills(): void {
  if (typeof window === 'undefined') return

  if (typeof window.ResizeObserver !== 'function') {
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: MockResizeObserver,
    })
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: MockResizeObserver,
    })
  }

  if (typeof window.IntersectionObserver !== 'function') {
    class MockIntersectionObserver {
      readonly root = null
      readonly rootMargin = ''
      readonly thresholds: readonly number[] = []
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] {
        return []
      }
    }
    Object.defineProperty(window, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: MockIntersectionObserver,
    })
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: MockIntersectionObserver,
    })
  }

  if (typeof window.matchMedia !== 'function') {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }),
    })
  }

  if (typeof HTMLElement !== 'undefined') {
    if (typeof HTMLElement.prototype.scrollIntoView !== 'function') {
      HTMLElement.prototype.scrollIntoView = () => undefined
    }
    if (typeof HTMLElement.prototype.scrollTo !== 'function') {
      HTMLElement.prototype.scrollTo = () => undefined
    }
    if (typeof HTMLElement.prototype.hasPointerCapture !== 'function') {
      HTMLElement.prototype.hasPointerCapture = () => false
    }
    if (typeof HTMLElement.prototype.setPointerCapture !== 'function') {
      HTMLElement.prototype.setPointerCapture = () => undefined
    }
    if (typeof HTMLElement.prototype.releasePointerCapture !== 'function') {
      HTMLElement.prototype.releasePointerCapture = () => undefined
    }
  }

  if (typeof Range !== 'undefined') {
    if (typeof Range.prototype.getClientRects !== 'function') {
      Range.prototype.getClientRects = () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList
    }
    if (typeof Range.prototype.getBoundingClientRect !== 'function') {
      Range.prototype.getBoundingClientRect = () =>
        ({
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          toJSON: () => ({}),
        }) as DOMRect
    }
  }

  if (typeof document !== 'undefined' && typeof document.elementFromPoint !== 'function') {
    document.elementFromPoint = () => document.body
  }

  if (typeof URL !== 'undefined') {
    if (typeof URL.createObjectURL !== 'function') {
      URL.createObjectURL = () => 'blob:smoke-object-url'
    }
    if (typeof URL.revokeObjectURL !== 'function') {
      URL.revokeObjectURL = () => undefined
    }
  }

  if (typeof globalThis.CSS === 'undefined' || typeof globalThis.CSS.escape !== 'function') {
    const cssEscape = (value: string) =>
      String(value).replace(/([^\w-])/g, '\\$1')
    const existingCss = typeof globalThis.CSS === 'object' && globalThis.CSS !== null ? globalThis.CSS : {}
    Object.defineProperty(globalThis, 'CSS', {
      configurable: true,
      writable: true,
      value: { ...existingCss, escape: cssEscape },
    })
  }
}

export interface SmokeFetchMock {
  requests: RecordedRequest[]
  restore: () => void
}

export function installFetchMock(handler: FetchRouteHandler): SmokeFetchMock {
  const originalFetch = globalThis.fetch
  const requests: RecordedRequest[] = []

  const mockedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    const parsed = new URL(rawUrl, 'http://localhost')
    const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase()
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : ''
    let bodyJson: unknown = undefined
    if (bodyText) {
      try {
        bodyJson = JSON.parse(bodyText)
      } catch {
        bodyJson = undefined
      }
    }
    const recorded: RecordedRequest = {
      method,
      url: rawUrl,
      pathname: parsed.pathname,
      searchParams: parsed.searchParams,
      bodyText,
      bodyJson,
    }
    requests.push(recorded)

    const custom = await handler(recorded, init)
    if (custom) return custom
    return jsonResponse({})
  })

  globalThis.fetch = mockedFetch as unknown as typeof globalThis.fetch

  return {
    requests,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

export interface SmokeRuntimeGuard {
  consoleErrors: string[]
  pageErrors: string[]
  unhandledRejections: string[]
  assertHealthy: (context?: string) => void
  dispose: () => void
}

export function createSmokeRuntimeGuard(): SmokeRuntimeGuard {
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const unhandledRejections: string[] = []

  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    const text = args
      .map((item) => (item instanceof Error ? `${item.name}: ${item.message}` : String(item)))
      .join(' ')
    consoleErrors.push(text)
  })

  const onError = (event: ErrorEvent) => {
    const msg = event.error instanceof Error ? `${event.error.name}: ${event.error.message}` : event.message
    pageErrors.push(msg || 'Unknown window error')
  }

  const onRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason
    const msg = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason)
    unhandledRejections.push(msg || 'Unknown unhandled rejection')
  }

  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)

  return {
    consoleErrors,
    pageErrors,
    unhandledRejections,
    assertHealthy: (context = 'smoke') => {
      const bodyText = document.body.textContent ?? ''
      expect(bodyText, `[${context}] unexpected RenderBoundary fallback text in DOM`).not.toContain('渲染失败')
      expect(
        document.querySelector('[data-testid="render-boundary-fallback"]'),
        `[${context}] unexpected RenderBoundary fallback element`,
      ).toBeNull()
      expect(consoleErrors, `[${context}] unexpected console.error calls`).toEqual([])
      expect(pageErrors, `[${context}] unexpected window error events`).toEqual([])
      expect(unhandledRejections, `[${context}] unexpected unhandled rejections`).toEqual([])
    },
    dispose: () => {
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onRejection)
      spy.mockRestore()
    },
  }
}

export function renderSmoke(ui: ReactElement, label = 'smoke', options?: RenderOptions) {
  return render(createElement(RenderBoundary, { label, children: ui }), options)
}

export function cleanupSmokeDom(): void {
  cleanup()
  try {
    window.localStorage.clear()
    window.sessionStorage.clear()
  } catch {
    /* ignore storage cleanup issues */
  }
}
