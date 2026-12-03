import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/react'
import { deletePlainRange, serializeComposer } from './composer-tiptap.ts'
import {
  filterSlashCatalog,
  type SlashState,
  type ToolCatalogItem,
} from './composer-helpers.ts'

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
  const [slash, setSlash] = useState<SlashState | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [keyboardNavSeq, setKeyboardNavSeq] = useState(0)
  const activeIndexRef = useRef(0)

  const filtered = useMemo(() => filterSlashCatalog(catalog, picked, slash), [catalog, picked, slash])

  useEffect(() => {
    setActiveIndex(0)
  }, [slash?.query, slash?.open, filtered.length])

  useLayoutEffect(() => {
    activeIndexRef.current = activeIndex
  })

  function pickTool(editor: Editor | null, name: string, slashState: SlashState | null = slash) {
    if (name === 'goal') {
      if (editor && slashState) {
        deletePlainRange(editor, slashState.start, slashState.end)
        editor.chain().focus().insertContent('/goal ').run()
      }
      setSlash(null)
      const packed = serializeComposer(editor)
      scheduleCanSubmit(packed.plain, picked, packed.refs.length)
      return
    }
    setPicked((prev) => {
      const nextTools = prev.includes(name) ? prev : [...prev, name]
      if (editor && slashState) deletePlainRange(editor, slashState.start, slashState.end)
      const packed = serializeComposer(editor)
      scheduleCanSubmit(packed.plain, nextTools, packed.refs.length)
      return nextTools
    })
    setSlash(null)
  }

  function stepSlashIndex(delta: number, length: number) {
    setActiveIndex((i) => (i + delta + length) % length)
    setKeyboardNavSeq((n) => n + 1)
  }

  return {
    slash,
    setSlash,
    filtered,
    activeIndex,
    setActiveIndex,
    keyboardNavSeq,
    activeIndexRef,
    pickTool,
    stepSlashIndex,
  }
}
