import { Extension, type Editor as CoreEditor, type Range } from '@tiptap/core'
import { PluginKey } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import Placeholder from '@tiptap/extension-placeholder'
import type { Editor, JSONContent } from '@tiptap/react'
import Suggestion, {
  exitSuggestion,
  findSuggestionMatch,
  type SuggestionKeyDownProps,
  type SuggestionProps,
} from '@tiptap/suggestion'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { mentionPickFromAttrs } from '@biu/core-editor/mention'
import { formatPick, pickChipAttrs, pickRefFromAttrs, type PickRef } from '@biu/core-pick/web'
import type { ChannelMention } from '../shared/channel-types.ts'
import { PickChipNode } from '@biu/core-chat/composer-pick-node'
import { composerEditorReady } from '@biu/core-chat/composer-tiptap'
import { ChannelMentionNode } from './channel-mention-node.tsx'

export { exitSuggestion }

export const CHANNEL_MENTION_PLUGIN_KEY = new PluginKey('channelMentionSuggestion')

const CHANNEL_DRAFT_KEY = 'channel.draft'
const MAX_CHANNEL_DRAFT_ENTRIES = 30

export type ChannelMentionTrigger = {
  query: string
  from: number
  to: number
}

export type SerializedChannelComposer = {
  text: string
  plain: string
  mentions: ChannelMention[]
  refs: PickRef[]
  hasChips: boolean
}

export type ChannelMentionSuggestionHandlers<TItem = unknown, TSelected = unknown> = {
  getItems: (props: { query: string; signal: AbortSignal }) => TItem[] | Promise<TItem[]>
  onCommand: (props: { editor: CoreEditor; range: Range; item: TSelected }) => void
  onStart: (props: SuggestionProps<TItem, TSelected>) => void
  onUpdate: (props: SuggestionProps<TItem, TSelected>) => void
  onExit: () => void
  onKeyDown: (props: SuggestionKeyDownProps) => boolean
}

export function createChannelMentionSuggestionExtension<TItem = unknown, TSelected = unknown>(opts: {
  debounce?: number
  getHandlers: () => ChannelMentionSuggestionHandlers<TItem, TSelected>
}) {
  return Extension.create({
    name: 'channelMentionSuggestion',
    addProseMirrorPlugins() {
      return [
        Suggestion<TItem, TSelected>({
          pluginKey: CHANNEL_MENTION_PLUGIN_KEY,
          editor: this.editor,
          char: '@',
          allowSpaces: false,
          allowToIncludeChar: false,
          allowedPrefixes: [' ', '\t', '\n'],
          debounce: opts.debounce ?? 0,
          shouldResetDismissed: ({ transaction }) =>
            Boolean(transaction.getMeta(CHANNEL_MENTION_PLUGIN_KEY)?.reopen),
          items: ({ query, signal }) => opts.getHandlers().getItems({ query, signal }),
          command: ({ editor, range, props }) =>
            opts.getHandlers().onCommand({ editor, range, item: props }),
          render: () => ({
            onStart: (props) => opts.getHandlers().onStart(props),
            onUpdate: (props) => opts.getHandlers().onUpdate(props),
            onExit: () => opts.getHandlers().onExit(),
            onKeyDown: (props) => opts.getHandlers().onKeyDown(props),
          }),
        }),
      ]
    },
  })
}

/** 频道聊天输入框扩展：纯段落 + ⌘L/长粘贴 Pick 芯片 + 原子 @ 提及芯片 + 占位提示。 */
export function channelComposerExtensions(
  placeholder: () => string,
  extraExtensions: Extension[] = [],
) {
  return [
    StarterKit.configure({
      heading: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      listKeymap: false,
      blockquote: false,
      codeBlock: false,
      horizontalRule: false,
      bold: false,
      italic: false,
      strike: false,
      code: false,
      link: false,
      underline: false,
    }),
    PickChipNode,
    ChannelMentionNode,
    Placeholder.configure({
      placeholder,
    }),
    ...extraExtensions,
  ]
}

function normalizeMentionKind(raw: unknown): ChannelMention['kind'] {
  if (raw === 'everyone' || raw === 'agent' || raw === 'account') return raw
  return 'account'
}

/** 从 TipTap 文档树一次性序列化正文、结构化 mentions 与 pick 引用，彻底避免纯文本与 mentions 错位。 */
export function serializeChannelComposer(editor: Editor | null): SerializedChannelComposer {
  if (!composerEditorReady(editor)) {
    return { text: '', plain: '', mentions: [], refs: [], hasChips: false }
  }
  let text = ''
  let plain = ''
  const mentions: ChannelMention[] = []
  const mentionKeys = new Set<string>()
  const refs: PickRef[] = []
  let hasChips = false
  let block = 0

  editor.state.doc.forEach((node) => {
    if (block++ > 0) {
      text += '\n'
      plain += '\n'
    }
    node.forEach((child) => {
      if (child.isText) {
        const value = child.text ?? ''
        text += value
        plain += value
        return
      }
      if (child.type.name === 'hardBreak') {
        text += '\n'
        plain += '\n'
        return
      }
      if (child.type.name === 'channelMention') {
        const kind = normalizeMentionKind(child.attrs.kind)
        const id = String(child.attrs.id ?? '').trim()
        const label = String(child.attrs.label ?? id).trim()
        if (!id || !label) return
        hasChips = true
        const token = `@${label}`
        text += token
        plain += token
        const key = `${kind}:${id}`
        if (!mentionKeys.has(key)) {
          mentionKeys.add(key)
          mentions.push({ kind, id, label })
        }
        return
      }
      if (child.type.name === 'pickChip') {
        const ref = pickRefFromAttrs(child.attrs)
        if (!ref) return
        hasChips = true
        refs.push(ref)
        text += formatPick(ref)
      }
    })
  })

  return {
    text: text.replace(/\s+$/g, '').trim(),
    plain,
    mentions,
    refs,
    hasChips,
  }
}

/**
 * 基于 `@tiptap/suggestion` 的 `findSuggestionMatch` 精准检测光标前的 `@query`，
 * 与内联原子节点（`channelMention` / `pickChip`）共存且不产生位置偏移。
 */
export function readChannelMentionAtCursor(editor: Editor | null): ChannelMentionTrigger | null {
  if (!composerEditorReady(editor)) return null
  const { selection } = editor.state
  if (!selection.empty) return null
  const match = findSuggestionMatch({
    char: '@',
    allowSpaces: false,
    allowToIncludeChar: false,
    allowedPrefixes: [' ', '\t', '\n'],
    startOfLine: false,
    $position: selection.$from,
  })
  if (!match) return null
  return { query: match.query, from: match.range.from, to: match.range.to }
}

/** 将当前 `@query` 替换为原子 ChannelMention 芯片并自动补一个空格。 */
export function insertChannelMentionAtRange(
  editor: Editor,
  range: { from: number; to: number },
  mention: ChannelMention,
) {
  if (!composerEditorReady(editor)) return
  editor
    .chain()
    .focus()
    .insertContentAt(range, [
      {
        type: 'channelMention',
        attrs: {
          kind: mention.kind,
          id: mention.id,
          label: mention.label,
        },
      },
      { type: 'text', text: ' ' },
    ])
    .run()
}

/** 将 `@query` 替换为工作区页面/记录的 PickChip 芯片并自动补一个空格。 */
export function insertPageMentionAtRange(
  editor: Editor,
  range: { from: number; to: number },
  item: { id: string; label: string },
): PickRef | null {
  if (!composerEditorReady(editor)) return null
  const ref = mentionPickFromAttrs({ id: item.id, label: item.label })
  if (!ref) return null
  editor
    .chain()
    .focus()
    .insertContentAt(range, [
      {
        type: 'pickChip',
        attrs: pickChipAttrs(ref),
      },
      { type: 'text', text: ' ' },
    ])
    .run()
  return ref
}

/** 判断编辑器是否完全为空（无非空文本、无芯片）。 */
export function isChannelEditorEmpty(editor: Editor | null): boolean {
  if (!composerEditorReady(editor)) return true
  const packed = serializeChannelComposer(editor)
  return !packed.plain.trim() && !packed.hasChips
}

function readDraftMap(): Record<string, JSONContent> {
  try {
    const raw = readStorageString(CHANNEL_DRAFT_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, JSONContent> = {}
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && (v as JSONContent).type === 'doc') {
          out[k] = v as JSONContent
        }
      }
      return out
    }
  } catch {
    /* ignore: client storage unavailable */
  }
  return {}
}

export function readChannelDraft(channelId: string): JSONContent | null {
  if (!channelId) return null
  return readDraftMap()[channelId] ?? null
}

export function writeChannelDraft(channelId: string, doc: JSONContent) {
  if (!channelId) return
  try {
    const map = readDraftMap()
    delete map[channelId]
    map[channelId] = doc
    const keys = Object.keys(map)
    if (keys.length > MAX_CHANNEL_DRAFT_ENTRIES) {
      for (const stale of keys.slice(0, keys.length - MAX_CHANNEL_DRAFT_ENTRIES)) {
        delete map[stale]
      }
    }
    writeStorageString(CHANNEL_DRAFT_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}

export function clearChannelDraft(channelId: string) {
  if (!channelId) return
  try {
    const map = readDraftMap()
    if (!(channelId in map)) return
    delete map[channelId]
    writeStorageString(CHANNEL_DRAFT_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}
