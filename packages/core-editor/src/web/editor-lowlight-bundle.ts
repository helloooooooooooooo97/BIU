import type { LanguageFn } from 'highlight.js'
import http from 'highlight.js/lib/languages/http'
import 'highlight.js/styles/github-dark.css'
import { common, createLowlight } from 'lowlight'

export function createEditorLowlight() {
  const inner = createLowlight(common)
  inner.register('http', http as LanguageFn)
  return inner
}
