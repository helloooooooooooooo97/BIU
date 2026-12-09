import { tEditor } from './locales/index.ts'

const KIND_KEYS: Record<string, string> = {
  paragraph: 'kind.paragraph',
  heading: 'kind.heading',
  blockquote: 'kind.blockquote',
  bulletList: 'kind.bulletList',
  orderedList: 'kind.orderedList',
  codeBlock: 'kind.codeBlock',
  horizontalRule: 'kind.horizontalRule',
  table: 'kind.table',
  editorBlock: 'kind.editorBlock',
  pageBlock: 'kind.editorBlock',
  slide: 'kind.slide',
  columns: 'kind.columns',
  blockMath: 'kind.blockMath',
  image: 'kind.image',
}

export function kindLabel(kind: string) {
  const key = KIND_KEYS[kind]
  return key ? tEditor(key) : kind
}
