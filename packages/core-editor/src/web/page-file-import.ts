import type { Editor, JSONContent } from '@tiptap/core'
import { apiFetch } from '@biu/web-client/api-client'
import { tEditor } from './locales/index.ts'
import { createPageBlockId } from '../page-block-fence.ts'
import { encodeBlankParagraphsForParse, restoreBlankParagraphs } from './block-id.ts'
import { pageResourcePath } from './editor-image.ts'
import { HTML_BLOCK_PLUGIN_NAME } from './html/register.tsx'
import { htmlNeedsShadowIsolation } from './html/sandbox.ts'
import { assetName, pageFileUrl } from './sandbox/page-file.ts'

export type PageImportKind = 'markdown' | 'text' | 'html'

export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024
export const IMPORT_ACCEPT_MARKDOWN = '.md,.markdown,.mdown,.mkd,text/markdown'
export const IMPORT_ACCEPT_TEXT = '.txt,.text,.log,text/plain'
export const IMPORT_ACCEPT_HTML = '.html,.htm,text/html'
export const IMPORT_ACCEPT_ALL = `${IMPORT_ACCEPT_MARKDOWN},${IMPORT_ACCEPT_TEXT},${IMPORT_ACCEPT_HTML}`

const HTML_UPLOAD_DEFAULT_HEIGHT = 520

export function classifyPageImportFile(file: { name?: string; type?: string }): PageImportKind | null {
  const name = String(file.name ?? '').trim().toLowerCase()
  const extMatch = /\.([a-z0-9]+)$/.exec(name)
  const ext = extMatch ? extMatch[1] : ''
  if (ext === 'md' || ext === 'markdown' || ext === 'mdown' || ext === 'mkd') return 'markdown'
  if (ext === 'html' || ext === 'htm') return 'html'
  if (ext === 'txt' || ext === 'text' || ext === 'log') return 'text'

  const mime = String(file.type ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? ''
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return 'markdown'
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html'
  if (mime === 'text/plain') return 'text'
  return null
}

export function collectPageImportFiles(files: FileList | File[] | null | undefined): File[] {
  if (!files) return []
  return Array.from(files).filter((file) => classifyPageImportFile(file) !== null)
}

export function isEditorDocEmpty(editor: Editor | null | undefined): boolean {
  if (!editor || editor.isDestroyed) return false
  const doc = editor.state.doc
  if (doc.childCount === 0) return true
  let empty = true
  doc.forEach((child) => {
    if (!empty) return
    if (child.type.name !== 'paragraph') {
      empty = false
      return
    }
    if (child.textContent.trim().length > 0) {
      empty = false
      return
    }
    child.forEach((inline) => {
      if (inline.type.name !== 'text') empty = false
    })
  })
  return empty
}

function stripFileExt(name: string) {
  return name.replace(/^.*[/\\]/, '').replace(/\.[^.]+$/, '').trim()
}

export function prepareMarkdownImport(raw: string, fileName = ''): { body: string; title: string } {
  const normalized = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  let body = normalized
  let title = ''

  if (body.startsWith('---\n')) {
    const rest = body.slice(4)
    const endMatch = /\n---(?:\n|$)/.exec(rest)
    if (endMatch && endMatch.index != null) {
      const fm = rest.slice(0, endMatch.index)
      const titleMatch = /^title\s*:\s*(.+)$/im.exec(fm)
      if (titleMatch?.[1]) {
        title = titleMatch[1].trim().replace(/^["']|["']$/g, '').trim()
      }
      body = rest.slice(endMatch.index + endMatch[0].length)
    }
  }

  if (!title) {
    const h1 = /^#\s+(.+)$/m.exec(body)
    if (h1?.[1]) title = h1[1].trim()
  }
  if (!title && fileName) {
    title = stripFileExt(fileName)
  }

  return { body: body.replace(/^\n+/, ''), title }
}

export function textToDocContent(raw: string): JSONContent[] {
  const normalized = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trimEnd()
  if (!normalized.trim()) return [{ type: 'paragraph' }]
  const blocks = normalized.split(/\n{2,}/)
  const nodes: JSONContent[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    const content: JSONContent[] = []
    lines.forEach((line, idx) => {
      if (idx > 0) content.push({ type: 'hardBreak' })
      if (line.length > 0) content.push({ type: 'text', text: line })
    })
    nodes.push(content.length ? { type: 'paragraph', content } : { type: 'paragraph' })
  }
  return nodes.length ? nodes : [{ type: 'paragraph' }]
}

export function extractHtmlTitle(html: string, fileName = ''): string {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const raw = match?.[1]?.replace(/\s+/g, ' ').trim()
  if (raw) return raw.slice(0, 120)
  return stripFileExt(fileName) || 'HTML'
}

export function htmlBlockKindForUpload(html: string): 'html' | 'htmlframe' {
  if (/<script\b/i.test(html) || htmlNeedsShadowIsolation(html)) return 'htmlframe'
  return 'html'
}

export async function uploadHtmlAsset(filePath: string, html: string, resourcePath: string): Promise<void> {
  const name = assetName(filePath)
  const cleanPath = resourcePath.trim()
  const url = pageFileUrl(name, { path: cleanPath })
  const headers: Record<string, string> = {
    'Content-Type': 'text/html; charset=utf-8',
  }
  if (cleanPath) headers['x-biu-resource-path'] = cleanPath
  const res = await apiFetch(url, {
    method: 'PUT',
    headers,
    body: html,
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(detail || tEditor('import.htmlUploadFailed', { status: res.status }))
  }
}

async function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text()
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error(tEditor('import.fileReadFailed')))
    reader.readAsText(file)
  })
}

export type PageFileImportResult = {
  imported: number
  firstTitle: string
  errors: string[]
}

function insertNodesAt(editor: Editor, nodes: JSONContent[], opts: { replaceEmpty: boolean; pos?: number }) {
  if (opts.replaceEmpty) {
    editor.commands.setContent({ type: 'doc', content: nodes }, { emitUpdate: true })
    editor.commands.focus('end', { scrollIntoView: false })
    return
  }
  const targetPos = typeof opts.pos === 'number' ? opts.pos : editor.state.selection.to
  editor.chain().focus(undefined, { scrollIntoView: false }).insertContentAt(targetPos, nodes).run()
}

function insertMarkdownContent(editor: Editor, body: string, opts: { replaceEmpty: boolean; pos?: number }) {
  const encoded = encodeBlankParagraphsForParse(body)
  if (opts.replaceEmpty) {
    editor.commands.setContent(encoded, { contentType: 'markdown', emitUpdate: true })
    restoreBlankParagraphs(editor)
    editor.commands.focus('end', { scrollIntoView: false })
    return
  }
  const parsed = editor.markdown?.parse(encoded) as JSONContent | undefined
  const nodes = Array.isArray(parsed?.content) && parsed.content.length ? parsed.content : textToDocContent(body)
  const targetPos = typeof opts.pos === 'number' ? opts.pos : editor.state.selection.to
  editor.chain().focus(undefined, { scrollIntoView: false }).insertContentAt(targetPos, nodes).run()
  restoreBlankParagraphs(editor)
}

export async function importFilesIntoEditor(
  editor: Editor,
  files: FileList | File[],
  opts?: { pos?: number; resourcePath?: string },
): Promise<PageFileImportResult> {
  const list = collectPageImportFiles(files)
  let imported = 0
  let firstTitle = ''
  const errors: string[] = []
  let nextPos = opts?.pos

  for (const file of list) {
    if (editor.isDestroyed) break
    const kind = classifyPageImportFile(file)
    if (!kind) continue
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      errors.push(tEditor('import.fileTooLarge', { name: file.name }))
      continue
    }

    try {
      const raw = await readFileAsText(file)
      if (editor.isDestroyed) break
      const replaceEmpty = imported === 0 && isEditorDocEmpty(editor)

      if (kind === 'markdown') {
        const prepared = prepareMarkdownImport(raw, file.name)
        if (!firstTitle && prepared.title) firstTitle = prepared.title
        insertMarkdownContent(editor, prepared.body, { replaceEmpty, pos: replaceEmpty ? undefined : nextPos })
        imported += 1
        nextPos = editor.state.doc.content.size
      } else if (kind === 'text') {
        const nodes = textToDocContent(raw)
        if (!firstTitle) firstTitle = stripFileExt(file.name)
        insertNodesAt(editor, nodes, { replaceEmpty, pos: replaceEmpty ? undefined : nextPos })
        imported += 1
        nextPos = editor.state.doc.content.size
      } else if (kind === 'html') {
        const assetFile = `assets/html-${createPageBlockId()}.html`
        const resourcePath = (opts?.resourcePath ?? pageResourcePath(editor)).trim()
        await uploadHtmlAsset(assetFile, raw, resourcePath)
        if (editor.isDestroyed) break
        const title = extractHtmlTitle(raw, file.name)
        if (!firstTitle && title) firstTitle = title
        const blockKind = htmlBlockKindForUpload(raw)
        const blockNode: JSONContent = {
          type: 'editorBlock',
          attrs: {
            kind: blockKind,
            plugin: HTML_BLOCK_PLUGIN_NAME,
            id: createPageBlockId(),
            data: {
              file: assetFile,
              title,
              deck: true,
              ...(blockKind === 'htmlframe' ? { height: HTML_UPLOAD_DEFAULT_HEIGHT } : {}),
            },
          },
        }
        insertNodesAt(editor, [blockNode], { replaceEmpty, pos: replaceEmpty ? undefined : nextPos })
        imported += 1
        nextPos = editor.state.doc.content.size
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(`${file.name}: ${message}`)
    }
  }

  return { imported, firstTitle, errors }
}

export function pickImportFiles(accept = IMPORT_ACCEPT_ALL): Promise<File[]> {
  return new Promise<File[]>((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.multiple = true
    input.addEventListener('change', () => {
      resolve(Array.from(input.files ?? []))
    })
    input.addEventListener('cancel', () => resolve([]))
    input.click()
  })
}
