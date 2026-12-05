import { matchesHotkey } from '@biu/biu-ui/hotkeys'

type HotkeyEventInput = {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  repeat?: boolean
  code?: string
  getModifierState?: (key: string) => boolean
}

function toHotkeyEvent(event: HotkeyEventInput): KeyboardEvent {
  if (typeof event.getModifierState === 'function') return event as unknown as KeyboardEvent
  return {
    ...event,
    code: event.code ?? '',
    repeat: Boolean(event.repeat),
    getModifierState: (mod: string) => {
      if (mod === 'Meta') return Boolean(event.metaKey)
      if (mod === 'Control') return Boolean(event.ctrlKey)
      if (mod === 'Alt') return Boolean(event.altKey)
      if (mod === 'Shift') return Boolean(event.shiftKey)
      return false
    },
  } as unknown as KeyboardEvent
}

/** ⌘⇧F always opens global search. ⌘F does too, except inside the page editor. */
export function isGlobalSearchHotkey(
  event: HotkeyEventInput,
  opts?: { inPageEditor?: boolean },
) {
  const ev = toHotkeyEvent(event)
  if (matchesHotkey(ev, 'Mod+Shift+f', { ignoreRepeat: false })) return true
  if (matchesHotkey(ev, 'Mod+f', { ignoreRepeat: false })) return !opts?.inPageEditor
  return false
}
