import { isLivePreview } from './active.ts'

const KEY = /^(keydown|keyup|keypress)$/i

type TrackedListener = {
  type: string
  listener: EventListenerOrEventListenerObject
  capture: boolean
}

function optionsCapture(options?: boolean | AddEventListenerOptions): boolean {
  return typeof options === 'boolean' ? options : Boolean(options?.capture)
}

function wrapListener(
  real: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject,
  live: () => boolean,
  isDisposed: () => boolean,
  store: WeakMap<EventListenerOrEventListenerObject, EventListener>,
) {
  if (!KEY.test(type)) return listener
  const prev = store.get(listener)
  if (prev) return prev
  const gated: EventListener = (event) => {
    if (isDisposed() || !live()) return
    if (typeof listener === 'function') return listener.call(real, event)
    return listener.handleEvent(event)
  }
  store.set(listener, gated)
  return gated
}

function gateTarget<T extends object>(
  real: T,
  live: () => boolean,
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
          const actual = wrapListener(real as EventTarget, type, listener, live, isDisposed, store)
          tracked.add({ type, listener: actual, capture: optionsCapture(options) })
          return add(type, actual, options)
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

export function sandboxGlobals(preview: HTMLElement | null) {
  const cleanups: Array<() => void> = []
  let disposed = false
  const isDisposed = () => disposed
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

  const live = () => !disposed && isLivePreview(preview)
  const documentView = gateTarget(document, live, cleanups, isDisposed)
  const windowView = gateTarget(window, live, cleanups, isDisposed)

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
  return { window: windowWithDoc, document: documentView, globalThis: windowWithDoc, self: windowWithDoc, dispose }
}
