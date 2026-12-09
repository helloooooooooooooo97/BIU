import { readStorageString, removeStorageKey, writeStorageString } from '@biu/web-client/client-storage'
import { tEditor } from './locales/index.ts'

/** 与标签相同的色相；文字/涂亮直接用饱和色，不叠黑白墨。 */

export type EditorColorKind = 'text' | 'mark'

export type LastEditorColor = {
  kind: EditorColorKind
  value: string
}

const LAST_COLOR_KEY = 'biu-last-editor-color'
let lastColorMemory: LastEditorColor | null = null

export type InkTone = {
  readonly id: string
  readonly label: string
  readonly value: string
}

function inkTone(id: string, key: string, value: string): InkTone {
  return {
    id,
    get label() {
      return tEditor(key)
    },
    value,
  }
}

export const INK_TONES: readonly InkTone[] = [
  inkTone('default', 'color.ink.default', 'var(--biu-color-text)'),
  inkTone('gray', 'color.ink.gray', 'var(--biu-color-ink-gray)'),
  inkTone('brown', 'color.ink.brown', 'var(--biu-color-ink-brown)'),
  inkTone('orange', 'color.ink.orange', 'var(--biu-color-ink-orange)'),
  inkTone('pink', 'color.ink.pink', 'var(--biu-color-ink-pink)'),
  inkTone('gold', 'color.ink.gold', 'var(--biu-color-ink-gold)'),
  inkTone('green', 'color.ink.green', 'var(--biu-color-ink-green)'),
  inkTone('blue', 'color.ink.blue', 'var(--biu-color-ink-blue)'),
  inkTone('purple', 'color.ink.purple', 'var(--biu-color-ink-purple)'),
  inkTone('red', 'color.ink.red', 'var(--biu-color-ink-red)'),
]

export type WashTone = {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly swatch?: string
}

function washTone(id: string, key: string, value: string, swatch?: string): WashTone {
  return {
    id,
    get label() {
      return tEditor(key)
    },
    value,
    ...(swatch ? { swatch } : {}),
  }
}

export const WASH_TONES: readonly WashTone[] = [
  washTone('gray', 'color.wash.gray', 'var(--biu-color-wash-gray)'),
  washTone('cream', 'color.wash.cream', 'var(--biu-color-wash-cream)'),
  washTone('peach', 'color.wash.peach', 'var(--biu-color-wash-peach)'),
  washTone('pink', 'color.wash.pink', 'var(--biu-color-wash-pink)'),
  washTone('yellow', 'color.wash.yellow', 'var(--biu-color-wash-yellow)'),
  washTone('mint', 'color.wash.mint', 'var(--biu-color-wash-mint)'),
  washTone('sky', 'color.wash.sky', 'var(--biu-color-wash-sky)'),
  washTone('lavender', 'color.wash.lavender', 'var(--biu-color-wash-lavender)'),
  washTone('rose', 'color.wash.rose', 'var(--biu-color-wash-rose)'),
  washTone('yellow-2', 'color.wash.yellow2', 'var(--biu-color-wash-yellow-2)'),
  washTone('aqua', 'color.wash.aqua', 'var(--biu-color-wash-aqua)'),
  washTone('cyan', 'color.wash.cyan', 'var(--biu-color-wash-cyan)'),
  washTone('violet', 'color.wash.violet', 'var(--biu-color-wash-violet)'),
  washTone('coral', 'color.wash.coral', 'var(--biu-color-wash-coral)'),
  washTone('lime', 'color.wash.lime', 'var(--biu-color-wash-lime)', 'var(--biu-color-wash-lime-grad)'),
  washTone('teal', 'color.wash.teal', 'var(--biu-color-wash-teal)', 'var(--biu-color-wash-teal-grad)'),
  washTone('azure', 'color.wash.azure', 'var(--biu-color-wash-azure)', 'var(--biu-color-wash-azure-grad)'),
  washTone('magenta', 'color.wash.magenta', 'var(--biu-color-wash-magenta)', 'var(--biu-color-wash-magenta-grad)'),
  washTone('salmon', 'color.wash.salmon', 'var(--biu-color-wash-salmon)', 'var(--biu-color-wash-salmon-grad)'),
]

export const TEXT_COLORS: ReadonlyArray<{ readonly label: string; readonly value: string }> = [
  {
    get label() {
      return tEditor('color.ink.default')
    },
    value: '',
  },
  ...INK_TONES.map((item) => ({
    get label() {
      return item.label
    },
    value: item.value,
  })),
]

export const HIGHLIGHT_COLORS: ReadonlyArray<{ readonly label: string; readonly value: string }> = [
  {
    get label() {
      return tEditor('color.wash.none')
    },
    value: '',
  },
  ...WASH_TONES.map((item) => ({
    get label() {
      return item.label
    },
    value: item.value,
  })),
]

export function readLastEditorColor(): LastEditorColor | null {
  if (typeof localStorage === 'undefined') return lastColorMemory
  try {
    const raw = readStorageString(LAST_COLOR_KEY)
    if (!raw) return lastColorMemory
    const parsed = JSON.parse(raw) as LastEditorColor
    if (parsed?.kind !== 'text' && parsed?.kind !== 'mark') return lastColorMemory
    if (typeof parsed.value !== 'string' || !parsed.value) return lastColorMemory
    lastColorMemory = parsed
    return parsed
  } catch {
    return lastColorMemory
  }
}

export function writeLastEditorColor(next: LastEditorColor | null) {
  lastColorMemory = next
  if (typeof localStorage === 'undefined') return
  try {
    if (!next) removeStorageKey(LAST_COLOR_KEY)
    else writeStorageString(LAST_COLOR_KEY, JSON.stringify(next))
  } catch {
    /* ignore quota / private mode */
  }
}

export function lastColorSwatch(last: LastEditorColor | null) {
  if (!last) return ''
  if (last.kind === 'text') return last.value
  const wash = WASH_TONES.find((item) => item.value === last.value)
  return ('swatch' in (wash ?? {}) && wash?.swatch) || last.value
}
