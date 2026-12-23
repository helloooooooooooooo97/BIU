import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { Extension, type Editor as CoreEditor, type Range } from '@tiptap/core'
import { PluginKey } from '@tiptap/pm/state'
import type { Editor } from '@tiptap/react'
import Suggestion, {
  exitSuggestion,
  type SuggestionKeyDownProps,
  type SuggestionProps,
} from '@tiptap/suggestion'
import { serializeComposer } from './composer-tiptap.ts'
import {
  filterSlashCatalog,
  type SlashState,
  type ToolCatalogItem,
} from './composer-helpers.ts'

export const COMPOSER_SLASH_PLUGIN_KEY = new PluginKey('composerSlashSuggestion')

export type SlashSession = SlashState & {
  range: Range
  command: (item: ToolCatalogItem) => void
}

type SlashBridgeHandlers = {
  getItems: (query: string) => ToolCatalogItem[]
  onCommand: (editor: CoreEditor, range: Range, item: ToolCatalogItem) => void
  onStart: (props: SuggestionProps<ToolCatalogItem, ToolCatalogItem>) => void
  onUpdate: (props: SuggestionProps<ToolCatalogItem, ToolCatalogItem>) => void
  onExit: () => void
  onKeyDown: (props: SuggestionKeyDownProps) => boolean
}

function createComposerSlashBundle() {
  let handlers: SlashBridgeHandlers = {
    getItems: () => [],
    onCommand: () => {},
    onStart: () => {},
    onUpdate: () => {},
    onExit: () => {},
    onKeyDown: () => false,
  }

  const extension = Extension.create({
    name: 'composerSlashSuggestion',
    addProseMirrorPlugins() {
      return [
        Suggestion<ToolCatalogItem, ToolCatalogItem>({
          pluginKey: COMPOSER_SLASH_PLUGIN_KEY,
          editor: this.editor,
          char: '/',
          allowSpaces: false,
          allowToIncludeChar: false,
          allowedPrefixes: [' ', '\t', '\n'],
          shouldResetDismissed: ({ transaction }) =>
            Boolean(transaction.getMeta(COMPOSER_SLASH_PLUGIN_KEY)?.reopen),
          items: ({ query }) => handlers.getItems(query),
          command: ({ editor, range, props }) => handlers.onCommand(editor, range, props),
          render: () => ({
            onStart: (props) => handlers.onStart(props),
            onUpdate: (props) => handlers.onUpdate(props),
            onExit: () => handlers.onExit(),
            onKeyDown: (props) => handlers.onKeyDown(props),
          }),
        }),
      ]
    },
  })

  return {
    extension,
    setHandlers(next: SlashBridgeHandlers) {
      handlers = next
    },
  }
}

export function useComposerSlash({
  catalog,
  picked,
  setPicked,
  scheduleCanSubmit,
}: {
  catalog: ToolCatalogItem[]
  picked: string[]
  setPicked: React.Dispatch<React.SetStateAction<string[]>>
  scheduleCanSubmit: (value: string, tools?: string[], picks?: number, imageCount?: number) => void
}) {
  const [slash, setSlash] = useState<SlashSession | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [keyboardNavSeq, setKeyboardNavSeq] = useState(0)
  const [bundle] = useState(createComposerSlashBundle)

  const filtered = useMemo(() => filterSlashCatalog(catalog, picked, slash), [catalog, picked, slash])

  useEffect(() => {
    setActiveIndex(0)
  }, [slash?.query, slash?.open, filtered.length])

  const executeCommand = useCallback(
    (editor: CoreEditor, range: Range, item: ToolCatalogItem) => {
      const ed = editor as unknown as Editor
      if (item.name === 'goal' || item.name === 'clear' || item.name === 'compact') {
        editor.chain().focus(undefined, { scrollIntoView: false }).insertContentAt(range, `/${item.name} `).run()
        const packed = serializeComposer(ed)
        scheduleCanSubmit(packed.plain, picked, packed.refs.length)
        return
      }
      editor.chain().focus(undefined, { scrollIntoView: false }).deleteRange(range).run()
      setPicked((prev) => {
        const nextTools = prev.includes(item.name) ? prev : [...prev, item.name]
        const packed = serializeComposer(ed)
        scheduleCanSubmit(packed.plain, nextTools, packed.refs.length)
        return nextTools
      })
    },
    [picked, scheduleCanSubmit, setPicked],
  )

  useLayoutEffect(() => {
    bundle.setHandlers({
      getItems: (query) => filterSlashCatalog(catalog, picked, { open: true, query }),
      onCommand: executeCommand,
      onStart: (props) => {
        setSlash({ open: true, query: props.query, range: props.range, command: props.command })
        setActiveIndex(0)
      },
      onUpdate: (props) => {
        setSlash({ open: true, query: props.query, range: props.range, command: props.command })
      },
      onExit: () => {
        setSlash(null)
      },
      onKeyDown: ({ event }) => {
        if (!filtered.length) return false
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          const delta = event.key === 'ArrowDown' ? 1 : -1
          setActiveIndex((i) => (i + delta + filtered.length) % filtered.length)
          setKeyboardNavSeq((n) => n + 1)
          return true
        }
        if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
          if (event.isComposing || event.keyCode === 229) return false
          event.preventDefault()
          const item = filtered[activeIndex] ?? filtered[0]
          if (item) slash?.command(item)
          return true
        }
        return false
      },
    })
  }, [activeIndex, bundle, catalog, executeCommand, filtered, picked, slash])

  const pickTool = useCallback(
    (name: string) => {
      const item =
        filtered.find((entry) => entry.name === name) ??
        catalog.find((entry) => entry.name === name) ?? { name, description: '' }
      slash?.command(item)
    },
    [catalog, filtered, slash],
  )

  const closeSlash = useCallback((editor: Editor | null) => {
    if (editor && !editor.isDestroyed) {
      exitSuggestion(editor.view, COMPOSER_SLASH_PLUGIN_KEY)
    }
    setSlash(null)
  }, [])

  return {
    slash,
    slashExtension: bundle.extension,
    filtered,
    activeIndex,
    setActiveIndex,
    keyboardNavSeq,
    pickTool,
    closeSlash,
  }
}
