import { createElement, useEffect, useRef, type ComponentType } from 'react'
import { useT } from '@biu/public-i18n/react'
import { SANDBOX_I18N_NS } from './locales/index.ts'
import { sandboxUi, type SandboxUi } from './sandbox-ui.ts'

const KEY_EVENT = /^(keydown|keyup|keypress)$/i
const SANDBOX_DISPOSE_SYM = Symbol.for('biu.sandboxGlobalsDispose')

export type SandboxComponentFactory = (
  React: unknown,
  Block: unknown,
  Field: unknown,
  biu: unknown,
  ui: unknown,
  win: unknown,
  doc: unknown,
  gThis: unknown,
  selfRef: unknown,
) => unknown

export type HostCompileResult =
  | { ok: true; code: string; factory: SandboxComponentFactory }
  | { ok: false; error: string }

export function buildSandboxFactory(code: string): SandboxComponentFactory {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(
    'React',
    'Block',
    'Field',
    'biu',
    'ui',
    'window',
    'document',
    'globalThis',
    'self',
    `"use strict";
     ${code}
     return (typeof __Component === "function" && __Component) || (typeof App === "function" && App);`,
  ) as SandboxComponentFactory
}

function isPreviewInteractive(preview: HTMLElement | null, event: Event): boolean {
  if (!preview || !preview.isConnected) return false
  const target = event.target
  if (target instanceof Node && preview.contains(target)) return true
  const active = document.activeElement
  if (active && preview.contains(active)) return true
  try {
    if (preview.matches(':hover')) return true
  } catch {
    /* ignore */
  }
  return false
}

type TrackedListener = {
  type: string
  listener: EventListenerOrEventListenerObject
  capture: boolean
}

function optionsCapture(options?: boolean | AddEventListenerOptions): boolean {
  return typeof options === 'boolean' ? options : Boolean(options?.capture)
}

function gateEventTarget<T extends object>(
  real: T,
  getPreview: () => HTMLElement | null,
  cleanups: Array<() => void>,
  isDisposed: () => boolean,
): T {
  const add = (real as EventTarget).addEventListener?.bind(real)
  const remove = (real as EventTarget).removeEventListener?.bind(real)
  const store = new WeakMap<EventListenerOrEventListenerObject, EventListener>()
  const tracked = new Set<TrackedListener>()

  if (remove) {
    cleanups.push(() => {
      for (const item of tracked) {
        try {
          remove(item.type, item.listener, item.capture)
        } catch {
          /* ignore */
        }
      }
      tracked.clear()
    })
  }

  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'addEventListener' && add) {
        return (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
          if (!listener || isDisposed()) return undefined
          const capture = optionsCapture(options)
          if (!KEY_EVENT.test(type)) {
            tracked.add({ type, listener, capture })
            return add(type, listener as EventListener, options)
          }
          let gated = store.get(listener)
          if (!gated) {
            gated = (event: Event) => {
              if (isDisposed()) return
              const preview = getPreview()
              if (!preview || !isPreviewInteractive(preview, event)) return
              if (typeof listener === 'function') return listener.call(real, event)
              return listener.handleEvent(event)
            }
            store.set(listener, gated)
          }
          tracked.add({ type, listener: gated, capture })
          return add(type, gated, options)
        }
      }
      if (prop === 'removeEventListener' && remove) {
        return (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
          if (!listener) return remove(type, listener, options)
          const actual = store.get(listener) ?? listener
          const capture = optionsCapture(options)
          for (const item of tracked) {
            if (item.type === type && item.listener === actual && item.capture === capture) {
              tracked.delete(item)
              break
            }
          }
          return remove(type, actual, options)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}

export function createSandboxGlobals(getPreview?: () => HTMLElement | null) {
  const cleanups: Array<() => void> = []
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        cleanups[i]!()
      } catch {
        /* ignore */
      }
    }
    cleanups.length = 0
  }

  if (typeof window === 'undefined' || typeof document === 'undefined' || !getPreview) {
    return {
      window: typeof window !== 'undefined' ? window : undefined,
      document: typeof document !== 'undefined' ? document : undefined,
      globalThis: typeof globalThis !== 'undefined' ? globalThis : undefined,
      self: typeof self !== 'undefined' ? self : undefined,
      dispose,
    }
  }
  const isDisposed = () => disposed
  const documentView = gateEventTarget(document, getPreview, cleanups, isDisposed)
  const windowView = gateEventTarget(window, getPreview, cleanups, isDisposed)

  const timeouts = new Set<number>()
  const intervals = new Set<number>()
  const rafs = new Set<number>()
  cleanups.push(() => {
    for (const id of timeouts) window.clearTimeout(id)
    timeouts.clear()
    for (const id of intervals) window.clearInterval(id)
    intervals.clear()
    if (typeof cancelAnimationFrame === 'function') {
      for (const id of rafs) cancelAnimationFrame(id)
    }
    rafs.clear()
  })

  const windowWithDoc = new Proxy(windowView, {
    get(target, prop, receiver) {
      if (prop === 'document') return documentView
      if (prop === 'window' || prop === 'self' || prop === 'globalThis') return receiver
      if (prop === 'setTimeout') {
        return (handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
          if (disposed) return 0
          const id = window.setTimeout((...cbArgs: unknown[]) => {
            timeouts.delete(id)
            if (disposed) return
            if (typeof handler === 'function') handler(...cbArgs)
          }, timeout, ...args)
          timeouts.add(id)
          return id
        }
      }
      if (prop === 'clearTimeout') {
        return (id?: number) => {
          if (id !== undefined) timeouts.delete(id)
          return window.clearTimeout(id)
        }
      }
      if (prop === 'setInterval') {
        return (handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
          if (disposed) return 0
          const id = window.setInterval((...cbArgs: unknown[]) => {
            if (disposed) {
              window.clearInterval(id)
              intervals.delete(id)
              return
            }
            if (typeof handler === 'function') handler(...cbArgs)
          }, timeout, ...args)
          intervals.add(id)
          return id
        }
      }
      if (prop === 'clearInterval') {
        return (id?: number) => {
          if (id !== undefined) intervals.delete(id)
          return window.clearInterval(id)
        }
      }
      if (prop === 'requestAnimationFrame' && typeof window.requestAnimationFrame === 'function') {
        return (cb: FrameRequestCallback) => {
          if (disposed) return 0
          const id = window.requestAnimationFrame((ts) => {
            rafs.delete(id)
            if (!disposed) cb(ts)
          })
          rafs.add(id)
          return id
        }
      }
      if (prop === 'cancelAnimationFrame' && typeof window.cancelAnimationFrame === 'function') {
        return (id: number) => {
          rafs.delete(id)
          return window.cancelAnimationFrame(id)
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  return {
    window: windowWithDoc,
    document: documentView,
    globalThis: windowWithDoc,
    self: windowWithDoc,
    dispose,
  }
}

export function loadSandboxComponent(
  compiledOrCode: string | { code: string; factory: SandboxComponentFactory },
  env: {
    React: unknown
    Block?: unknown
    Field?: unknown
    biu: unknown
    ui?: SandboxUi | Record<string, unknown>
    getPreview?: () => HTMLElement | null
  },
) {
  const factory =
    typeof compiledOrCode === 'string' ? buildSandboxFactory(compiledOrCode) : compiledOrCode.factory
  const globals = createSandboxGlobals(env.getPreview)
  let Component: unknown
  try {
    Component = factory(
      env.React,
      env.Block ?? (() => null),
      env.Field ?? (() => null),
      env.biu,
      env.ui ?? sandboxUi,
      globals.window,
      globals.document,
      globals.globalThis,
      globals.self,
    )
  } catch (err) {
    globals.dispose()
    throw err
  }
  if (typeof Component !== 'function') {
    globals.dispose()
    throw new Error('sandbox view must export a React component')
  }
  ;(Component as unknown as Record<symbol, () => void>)[SANDBOX_DISPOSE_SYM] = globals.dispose
  return Component as (...args: unknown[]) => unknown
}

function disposeSandboxComponent(Preview: ComponentType | null | undefined): void {
  if (!Preview) return
  const fn = (Preview as unknown as Record<symbol, (() => void) | undefined>)[SANDBOX_DISPOSE_SYM]
  try {
    fn?.()
  } catch {
    /* ignore */
  }
}

/**
 * 必须在 RenderBoundary 里渲染：用户源码顶层 hooks 会算进这个组件，不能算进宿主。
 * 注意：key 只绑定 code（源码变化才重建），数据 revision 变化只触发正常 re-render，
 * 避免改任意字段时卸载重建整个沙箱组件并丢失 useState / 焦点 / 滚动状态。
 */
export function SandboxPreview({
  code,
  load,
  errorTestId,
  revision: _revision,
}: {
  code: string
  load: () => ComponentType
  errorTestId?: string
  revision?: string
}) {
  const t = useT(SANDBOX_I18N_NS)
  const cache = useRef<{ code: string; Preview: ComponentType } | null>(null)
  useEffect(() => () => {
    disposeSandboxComponent(cache.current?.Preview)
    cache.current = null
  }, [])
  try {
    if (!cache.current || cache.current.code !== code) {
      disposeSandboxComponent(cache.current?.Preview)
      cache.current = { code, Preview: load() }
    }
    return createElement(cache.current.Preview, { key: code })
  } catch (error) {
    disposeSandboxComponent(cache.current?.Preview)
    cache.current = null
    const message = error instanceof Error ? error.message : String(error)
    return createElement('div', { className: 'page-host-error', 'data-testid': errorTestId }, message || t('error.cannotRender'))
  }
}
