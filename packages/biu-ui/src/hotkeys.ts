import {
  createKeybindingsHandler,
  matchKeybindingPress,
  parseKeybinding,
  type KeybindingHandler,
  type KeybindingTarget,
  type KeybindingsMap,
} from 'tinykeys'

export type HotkeyHandler = KeybindingHandler
export type HotkeyMap = KeybindingsMap

export type HotkeyHandlerOptions = {
  /** Ignore IME composition events (`event.isComposing || event.keyCode === 229`). Default: `true`. */
  ignoreComposing?: boolean
  /** Ignore auto-repeated keydown events (`event.repeat`). Default: `true`. */
  ignoreRepeat?: boolean
  /** Ignore events originating inside input/textarea/select/contenteditable elements. Default: `false`. */
  ignoreInputs?: boolean
  /** Additional custom predicate returning `true` to skip handling the event. */
  ignore?: (event: KeyboardEvent) => boolean
  /** Multi-key sequence timeout in ms passed to `tinykeys`. Default: `1000`. */
  timeout?: number
}

export type BindHotkeysOptions = HotkeyHandlerOptions & {
  /** Event type to listen on. Default: `'keydown'`. */
  event?: 'keydown' | 'keyup'
  /** Listen in the capture phase (e.g. for `Mod+F` before browser/editor handlers). Default: `false`. */
  capture?: boolean
}

/** True when either Command (Meta) or Control is held. */
export function isModKey(
  event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey'>,
): boolean {
  return Boolean(event.metaKey || event.ctrlKey)
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).matches !== 'function') return false
  const el = target as Element
  return el.matches('input,textarea,select,[contenteditable],[contenteditable="true"]') ||
    Boolean(el.closest?.('[contenteditable="true"]'))
}

function shouldIgnoreEvent(event: KeyboardEvent, opts: HotkeyHandlerOptions): boolean {
  const ignoreComposing = opts.ignoreComposing ?? true
  const ignoreRepeat = opts.ignoreRepeat ?? true
  if (ignoreComposing && (event.isComposing || event.keyCode === 229)) return true
  if (ignoreRepeat && event.repeat) return true
  if (opts.ignoreInputs && event.target !== event.currentTarget && isEditableTarget(event.target)) {
    return true
  }
  if (opts.ignore?.(event)) return true
  return false
}

const MOD_TOKEN_RE = /(?:\$mod|\bMod\b)/g

/**
 * Expand `Mod` / `$mod` bindings into BOTH `Meta` and `Control` variants so bindings work
 * uniformly across macOS, Windows/Linux, and jsdom tests passing `{ ctrlKey: true }` on macOS.
 */
function expandModBinding(binding: string): string[] {
  if (!MOD_TOKEN_RE.test(binding)) {
    MOD_TOKEN_RE.lastIndex = 0
    return [binding]
  }
  MOD_TOKEN_RE.lastIndex = 0
  const metaVariant = binding.replace(MOD_TOKEN_RE, 'Meta')
  const ctrlVariant = binding.replace(MOD_TOKEN_RE, 'Control')
  return metaVariant === ctrlVariant ? [metaVariant] : [metaVariant, ctrlVariant]
}

/**
 * `tinykeys` v4's `isKeyboardEvent` requires a truthy `event.code`, whereas synthetic jsdom
 * `new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })` events leave `code === ''`.
 * Wrap only when `code` is empty so `tinykeys` matches cleanly while handlers still receive
 * the original `KeyboardEvent`.
 */
function toTinykeysEvent(event: KeyboardEvent): KeyboardEvent {
  if (event.code) return event
  return new Proxy(event, {
    get(target, prop) {
      if (prop === 'code') return target.key || 'Unidentified'
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** Check whether a single `KeyboardEvent` matches a hotkey pattern (supports `Mod` / `$mod`). */
export function matchesHotkey(
  event: KeyboardEvent,
  binding: string,
  options: Pick<HotkeyHandlerOptions, 'ignoreComposing' | 'ignoreRepeat' | 'ignoreInputs' | 'ignore'> = {},
): boolean {
  if (shouldIgnoreEvent(event, options)) return false
  const normalized = toTinykeysEvent(event)
  for (const variant of expandModBinding(binding)) {
    const sequence = parseKeybinding(variant)
    if (sequence.length === 1 && matchKeybindingPress(normalized, sequence[0]!)) {
      return true
    }
  }
  return false
}

/**
 * Create a `tinykeys`-backed `EventListener` with:
 * - `ignoreComposing: true` and `ignoreRepeat: true` defaults
 * - Cross-platform `Mod` / `$mod` matching BOTH `Meta` and `Control`
 * - Safe jsdom synthetic `KeyboardEvent` support (even without `code`)
 */
export function createHotkeyHandler(
  bindings: HotkeyMap,
  options: HotkeyHandlerOptions = {},
): EventListener {
  const expanded: KeybindingsMap = {}
  let currentRealEvent: KeyboardEvent | null = null

  for (const [pattern, handler] of Object.entries(bindings)) {
    const wrapped: KeybindingHandler = (ev) => {
      handler(currentRealEvent ?? ev)
    }
    for (const variant of expandModBinding(pattern)) {
      expanded[variant] = wrapped
    }
  }

  const inner = createKeybindingsHandler(expanded, {
    timeout: options.timeout,
    ignore: () => false,
  })

  return (rawEvent: Event) => {
    const event = rawEvent as KeyboardEvent
    if (typeof event?.key !== 'string' || !event.key) return
    if (shouldIgnoreEvent(event, options)) return
    currentRealEvent = event
    try {
      inner(toTinykeysEvent(event))
    } finally {
      currentRealEvent = null
    }
  }
}

/** Subscribe hotkey bindings on a target (`window`, `document`, or an `Element`) and return an unsubscribe function. */
export function bindHotkeys(
  target: KeybindingTarget,
  bindings: HotkeyMap,
  options: BindHotkeysOptions = {},
): () => void {
  const eventName = options.event ?? 'keydown'
  const capture = options.capture ?? false
  const listener = createHotkeyHandler(bindings, options)
  target.addEventListener(eventName, listener, capture)
  return () => {
    target.removeEventListener(eventName, listener, capture)
  }
}
