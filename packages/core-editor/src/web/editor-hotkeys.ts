import { matchesHotkey } from '@biu/biu-ui/hotkeys'

export type HotkeyEventLike = {
  key: string
  code?: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  repeat?: boolean
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: {
    isComposing?: boolean
    keyCode?: number
    repeat?: boolean
    code?: string
  }
}

/**
 * Match a DOM `KeyboardEvent`, React `KeyboardEvent`, or plain unit-test event object
 * against a `@biu/biu-ui/hotkeys` (`tinykeys`) binding with IME composition & repeat guards.
 */
export function matchesEditorHotkey(event: HotkeyEventLike, binding: string): boolean {
  const native = event.nativeEvent
  const isComposing = Boolean(event.isComposing || native?.isComposing)
  const keyCode = event.keyCode ?? native?.keyCode ?? 0
  const repeat = Boolean(event.repeat || native?.repeat)
  const code = event.code || native?.code || ''
  const getModifierState = (mod: string) => {
    if (mod === 'Meta') return Boolean(event.metaKey)
    if (mod === 'Control') return Boolean(event.ctrlKey)
    if (mod === 'Alt') return Boolean(event.altKey)
    if (mod === 'Shift') return Boolean(event.shiftKey)
    return false
  }

  return matchesHotkey(
    {
      key: event.key,
      code,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      repeat,
      isComposing,
      keyCode,
      getModifierState,
    } as KeyboardEvent,
    binding,
  )
}
