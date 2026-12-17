import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import type { Editor as CoreEditor, Range } from '@tiptap/core'
import type { Editor } from '@tiptap/react'
import { collectPickKeys, composerEditorReady } from '@biu/core-chat/composer-tiptap'
import { fetchMentionItems } from '@biu/core-editor/mention'
import type { PickService } from '@biu/core-pick/web'
import { useT } from '@biu/public-i18n/react'
import type { ChannelMemberView, ChannelMention } from '../../shared/channel-types.ts'
import {
  CHANNEL_MENTION_PLUGIN_KEY,
  insertChannelMentionAtRange,
  insertPageMentionAtRange,
  readChannelMentionAtCursor,
} from '../channel-composer-tiptap.ts'
import { CHANNELS_I18N_NS } from '../locales/index.ts'
import {
  MAX_BLOCK_MENTION_ITEMS,
  MAX_PAGE_MENTION_ITEMS,
  buildMemberMentionOptions,
  toResourceOptions,
  type ChannelComposerBundle,
  type MentionSession,
  type PageMentionItem,
  type UnifiedMentionOption,
} from './types-and-helpers.ts'

export function useComposerMentions({
  editorBundle,
  editorRef,
  members,
  resolveAvatar,
  pick,
  pickKeysRef,
}: {
  editorBundle: ChannelComposerBundle
  editorRef: MutableRefObject<Editor | null>
  members: ChannelMemberView[]
  resolveAvatar: (accountId?: string, serverAvatar?: string) => string | undefined
  pick?: PickService
  pickKeysRef: MutableRefObject<Set<string>>
}) {
  const t = useT(CHANNELS_I18N_NS)
  const [mentionSession, setMentionSession] = useState<MentionSession | null>(null)
  const [mentionIdx, setMentionIdx] = useState(0)
  const [pageMentions, setPageMentions] = useState<PageMentionItem[]>([])
  const mentionKeyboardNavRef = useRef(false)
  const pickRef = useRef(pick)
  useLayoutEffect(() => {
    pickRef.current = pick
  }, [pick])

  const mentionQuery = mentionSession?.query ?? ''

  const memberOptions = useMemo(
    () => buildMemberMentionOptions(t, { members, mentionQuery, resolveAvatar }),
    [members, mentionQuery, resolveAvatar, t],
  )

  const pageOptions = useMemo(
    () => toResourceOptions(pageMentions, 'page', MAX_PAGE_MENTION_ITEMS),
    [pageMentions],
  )
  const blockOptions = useMemo(
    () => toResourceOptions(pageMentions, 'block', MAX_BLOCK_MENTION_ITEMS),
    [pageMentions],
  )

  const allMentionOptions = useMemo<UnifiedMentionOption[]>(
    () => [...memberOptions, ...pageOptions, ...blockOptions],
    [memberOptions, pageOptions, blockOptions],
  )

  useEffect(() => {
    setMentionIdx(0)
  }, [mentionSession?.query, mentionSession === null, allMentionOptions.length])

  const applyMentionOption = useCallback(
    ({ editor: coreEd, range, item: opt }: { editor: CoreEditor; range: Range; item: UnifiedMentionOption }) => {
      const ed = editorRef.current
      if (!composerEditorReady(ed) || coreEd !== ed) return
      if (opt.section === 'member') {
        insertChannelMentionAtRange(ed, range, {
          kind: opt.kind,
          id: opt.id,
          label: opt.label,
        })
      } else {
        const ref = insertPageMentionAtRange(ed, range, {
          id: opt.id,
          label: opt.label,
        })
        if (ref) {
          pickKeysRef.current = collectPickKeys(ed)
          pickRef.current?.add(ref)
        }
      }
    },
    [editorRef, pickKeysRef],
  )

  useLayoutEffect(() => {
    editorBundle.setMentionHandlers({
      getItems: ({ query, signal }) => fetchMentionItems(query, signal),
      onCommand: applyMentionOption,
      onStart: (props) => {
        setPageMentions([])
        setMentionSession({ query: props.query, range: props.range, command: props.command })
        setMentionIdx(0)
      },
      onUpdate: (props) => {
        setMentionSession({ query: props.query, range: props.range, command: props.command })
        if (!props.loading) {
          setPageMentions(props.items)
        }
      },
      onExit: () => {
        setMentionSession(null)
        setPageMentions([])
      },
      onKeyDown: ({ event }) => {
        const options = allMentionOptions
        if (options.length === 0) return false
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          mentionKeyboardNavRef.current = true
          setMentionIdx((i) => (i + 1) % options.length)
          return true
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          mentionKeyboardNavRef.current = true
          setMentionIdx((i) => (i - 1 + options.length) % options.length)
          return true
        }
        if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
          if (event.isComposing || event.keyCode === 229) return false
          event.preventDefault()
          const hit = options[mentionIdx] ?? options[0]
          if (hit) mentionSession?.command(hit)
          return true
        }
        return false
      },
    })
  }, [allMentionOptions, applyMentionOption, editorBundle, mentionIdx, mentionSession])

  const pickOption = useCallback(
    (opt: UnifiedMentionOption) => {
      mentionSession?.command(opt)
    },
    [mentionSession],
  )

  const openMentionPicker = useCallback(() => {
    const ed = editorRef.current
    if (!composerEditorReady(ed)) return
    const pluginState = CHANNEL_MENTION_PLUGIN_KEY.getState(ed.state) as { active?: boolean } | undefined
    if (pluginState?.active) {
      ed.commands.focus()
      return
    }
    const existing = readChannelMentionAtCursor(ed)
    if (existing) {
      ed.commands.focus()
      ed.view.dispatch(ed.state.tr.setMeta(CHANNEL_MENTION_PLUGIN_KEY, { reopen: true }))
      return
    }
    const { $from } = ed.state.selection
    const before = ed.state.doc.textBetween($from.start(), $from.pos, '\n', '\0')
    const needsSpace = before.length > 0 && !/[\s\0]$/.test(before)
    ed.chain().focus().insertContent(needsSpace ? ' @' : '@').run()
  }, [editorRef])

  const insertMention = useCallback(
    (mention: ChannelMention) => {
      const ed = editorRef.current
      if (!composerEditorReady(ed)) return
      const { $from } = ed.state.selection
      const before = ed.state.doc.textBetween($from.start(), $from.pos, '\n', '\0')
      const needsSpace = before.length > 0 && !/[\s\0]$/.test(before)
      ed.chain()
        .focus()
        .insertContent([
          ...(needsSpace ? [{ type: 'text', text: ' ' }] : []),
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
    },
    [editorRef],
  )

  const clearMentionSession = useCallback(() => {
    setMentionSession(null)
  }, [])

  return {
    mentionSession,
    mentionIdx,
    setMentionIdx,
    mentionKeyboardNavRef,
    memberOptions,
    pageOptions,
    blockOptions,
    allMentionOptions,
    pickOption,
    openMentionPicker,
    insertMention,
    clearMentionSession,
  }
}
