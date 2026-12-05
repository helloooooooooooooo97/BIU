import { matchesEditorHotkey, type HotkeyEventLike } from './editor-hotkeys.ts'

export function isFindHotkey(event: HotkeyEventLike) {
  return matchesEditorHotkey(event, 'Mod+f')
}
