import {
  createKeybindingsHandler,
  matchKeybindingPress,
  parseKeybinding,
  type KeybindingHandler,
  type KeybindingTarget,
  type KeybindingsMap,
} from 'tinykeys'

export type HotkeyHandlerOptions = {
  ignoreComposing?: boolean
  ignoreRepeat?: boolean
  ignore?: (event: KeyboardEvent) => boolean
}

export type BindHotkeysOptions = HotkeyHandlerOptions & {
  event?: 'keydown' | 'keyup'
  capture?: boolean
}

const MOD_RE = /(?:\$mod|\bMod\b)/g

function shouldIgnore(event: KeyboardEvent, opts: HotkeyHandlerOptions): boolean {
  if ((opts.ignoreComposing ?? true) && (event.isComposing || event.keyCode === 229)) return true
  if ((opts.ignoreRepeat ?? true) && event.repeat) return true
  return Boolean(opts.ignore?.(event))
}

function expandMod(binding: string): string[] {
  if (!/\$mod|\bMod\b/.test(binding)) return [binding]
  return [binding.replace(MOD_RE, 'Meta'), binding.replace(MOD_RE, 'Control')]
}

function normalizeEvent(event: KeyboardEvent): KeyboardEvent {
  if (event.code) return event
  return new Proxy(event, {
    get(target, prop) {
      if (prop === 'code') return target.key || 'Unidentified'
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
}

/** Check whether a `KeyboardEvent` matches a hotkey pattern (supports `Mod` / `$mod`). */
export function matchesHotkey(event: KeyboardEvent, binding: string, options: HotkeyHandlerOptions = {}): boolean {
  if (shouldIgnore(event, options)) return false
  const ev = normalizeEvent(event)
  return expandMod(binding).some((variant) => {
    const seq = parseKeybinding(variant)
    return seq.length === 1 && matchKeybindingPress(ev, seq[0]!)
  })
}

export function createHotkeyHandler(bindings: KeybindingsMap, options: HotkeyHandlerOptions = {}): EventListener {
  const expanded: KeybindingsMap = {}
  let realEvent: KeyboardEvent | null = null
  for (const [pattern, handler] of Object.entries(bindings)) {
    const wrapped: KeybindingHandler = (ev) => handler(realEvent ?? ev)
    for (const variant of expandMod(pattern)) expanded[variant] = wrapped
  }
  const inner = createKeybindingsHandler(expanded, { ignore: () => false })
  return (raw) => {
    const event = raw as KeyboardEvent
    if (!event?.key || shouldIgnore(event, options)) return
    realEvent = event
    try {
      inner(normalizeEvent(event))
    } finally {
      realEvent = null
    }
  }
}

export function bindHotkeys(target: KeybindingTarget, bindings: KeybindingsMap, options: BindHotkeysOptions = {}): () => void {
  const { event = 'keydown', capture = false } = options
  const listener = createHotkeyHandler(bindings, options)
  target.addEventListener(event, listener, capture)
  return () => target.removeEventListener(event, listener, capture)
}
