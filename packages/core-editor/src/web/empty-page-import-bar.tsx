import { useState, type ChangeEvent, type MouseEvent, type ReactNode } from 'react'
import type { Editor } from '@tiptap/core'
import { useT } from '@biu/public-i18n/react'
import { createPageBlockId, defaultPageBlockTitle } from '../page-block-fence.ts'
import { EDITOR_I18N_NS } from './locales/index.ts'
import { getBlockEditor } from './service.ts'
import {
  IMPORT_ACCEPT_HTML,
  IMPORT_ACCEPT_MARKDOWN,
  IMPORT_ACCEPT_TEXT,
  importFilesIntoEditor,
} from './page-file-import.ts'
import { ensureTrailingParagraph } from './trailing-paragraph.ts'

type ImportActionId = 'markdown' | 'text' | 'html'
type StarterBlockId = 'table' | 'columns' | 'sandbox' | 'html' | 'htmlframe' | 'code'

const IMPORT_ACTIONS: Array<{
  id: ImportActionId
  accept: string
  meta: string
  labelKey: string
  ariaKey: string
  hintKey: string
}> = [
  {
    id: 'markdown',
    accept: IMPORT_ACCEPT_MARKDOWN,
    meta: '.md',
    labelKey: 'emptyImport.markdown.label',
    ariaKey: 'emptyImport.markdown.aria',
    hintKey: 'emptyImport.markdown.hint',
  },
  {
    id: 'text',
    accept: IMPORT_ACCEPT_TEXT,
    meta: '.txt',
    labelKey: 'emptyImport.text.label',
    ariaKey: 'emptyImport.text.aria',
    hintKey: 'emptyImport.text.hint',
  },
  {
    id: 'html',
    accept: IMPORT_ACCEPT_HTML,
    meta: '.html',
    labelKey: 'emptyImport.html.label',
    ariaKey: 'emptyImport.html.aria',
    hintKey: 'emptyImport.html.hint',
  },
]

const STARTER_BLOCKS: Array<{ id: StarterBlockId; labelKey: string }> = [
  { id: 'table', labelKey: 'emptyImport.block.table' },
  { id: 'columns', labelKey: 'emptyImport.block.columns' },
  { id: 'sandbox', labelKey: 'emptyImport.block.sandbox' },
  { id: 'html', labelKey: 'emptyImport.block.html' },
  { id: 'htmlframe', labelKey: 'emptyImport.block.htmlframe' },
  { id: 'code', labelKey: 'emptyImport.block.code' },
]

function OutlineSvg({ children, spin = false }: { children: ReactNode; spin?: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={spin ? 'page-empty-import-ico is-spin' : 'page-empty-import-ico'}
    >
      {children}
    </svg>
  )
}

function RowIcon({ id, busy = false }: { id: 'ai' | ImportActionId | StarterBlockId; busy?: boolean }) {
  if (busy) {
    return (
      <OutlineSvg spin>
        <path d="M13.25 8a5.25 5.25 0 1 1-1.54-3.71" />
      </OutlineSvg>
    )
  }
  switch (id) {
    case 'ai':
      return (
        <OutlineSvg>
          <path d="M8 2.25 9.35 6.65 13.75 8 9.35 9.35 8 13.75 6.65 9.35 2.25 8 6.65 6.65 8 2.25Z" />
        </OutlineSvg>
      )
    case 'markdown':
      return (
        <OutlineSvg>
          <path d="M8 2.5v7.25M5.25 5.25 8 2.5l2.75 2.75" />
          <path d="M2.75 10.5v2a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-2" />
        </OutlineSvg>
      )
    case 'text':
      return (
        <OutlineSvg>
          <path d="M3.75 2.5h5.5l3 3v8a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
          <path d="M9.25 2.5v3h3M5.5 8.5h5M5.5 11h3.5" />
        </OutlineSvg>
      )
    case 'html':
      return (
        <OutlineSvg>
          <path d="M5.25 4.75 2.25 8l3 3.25M10.75 4.75 13.75 8l-3 3.25M9 3.25 7 12.75" />
        </OutlineSvg>
      )
    case 'table':
      return (
        <OutlineSvg>
          <rect x="2.25" y="3" width="11.5" height="10" rx="1.25" />
          <path d="M2.25 6.5h11.5M6.25 6.5V13M10.25 6.5V13" />
        </OutlineSvg>
      )
    case 'columns':
      return (
        <OutlineSvg>
          <rect x="2.25" y="3" width="4.75" height="10" rx="1" />
          <rect x="9" y="3" width="4.75" height="10" rx="1" />
        </OutlineSvg>
      )
    case 'sandbox':
      return (
        <OutlineSvg>
          <path d="M8 2.25 13 5.1v5.8L8 13.75 3 10.9V5.1L8 2.25Z" />
          <path d="M8 8v5.75M8 8 13 5.1M8 8 3 5.1" />
        </OutlineSvg>
      )
    case 'htmlframe':
      return (
        <OutlineSvg>
          <rect x="2.25" y="3" width="11.5" height="10" rx="1.25" />
          <path d="m6.75 6 3.5 2-3.5 2V6Z" />
        </OutlineSvg>
      )
    case 'code':
      return (
        <OutlineSvg>
          <rect x="2.25" y="3" width="11.5" height="10" rx="1.25" />
          <path d="M5.5 6.75 4.25 8 5.5 9.25M10.5 6.75 11.75 8l-1.25 1.25M8.5 6.25 7.5 9.75" />
        </OutlineSvg>
      )
  }
}

function editorPageTitle(editor: Editor) {
  const root = editor.view.dom.closest('.page-editor')
  return root instanceof HTMLElement ? String(root.dataset.liveTitle ?? '').trim() : ''
}

function insertStarterBlock(editor: Editor, id: StarterBlockId) {
  if (editor.isDestroyed) return
  if (id === 'table') {
    editor.chain().focus(undefined, { scrollIntoView: false }).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
    ensureTrailingParagraph(editor)
    return
  }
  if (id === 'columns') {
    editor.chain().focus(undefined, { scrollIntoView: false }).insertColumns(2).run()
    ensureTrailingParagraph(editor)
    return
  }
  if (id === 'code') {
    editor.chain().focus(undefined, { scrollIntoView: false }).toggleCodeBlock().run()
    ensureTrailingParagraph(editor)
    return
  }
  const spec = getBlockEditor()?.blocks().find((block) => block.kind === id)
  const plugin = spec?.plugin ?? (id === 'sandbox' ? 'page-sandbox' : 'page-html-blocks')
  const defaults = spec ? (typeof spec.defaults === 'function' ? spec.defaults() : { ...(spec.defaults ?? {}) }) : {}
  const title =
    String(defaults.title ?? '').trim() || defaultPageBlockTitle(editorPageTitle(editor), spec?.label || id)
  editor
    .chain()
    .focus(undefined, { scrollIntoView: false })
    .insertContent({
      type: 'editorBlock',
      attrs: {
        kind: id,
        plugin,
        id: createPageBlockId(),
        data: { ...defaults, title },
      },
    })
    .run()
  ensureTrailingParagraph(editor)
}

export function EmptyPageImportBar({
  editor,
  resourcePath,
  onAskAi,
}: {
  editor: Editor
  resourcePath?: string
  onAskAi?: () => void
}) {
  const t = useT(EDITOR_I18N_NS)
  const [busyId, setBusyId] = useState<ImportActionId | null>(null)
  const [error, setError] = useState('')

  const handleFiles = async (actionId: ImportActionId, files: FileList | null) => {
    if (!files?.length || editor.isDestroyed) return
    setBusyId(actionId)
    setError('')
    try {
      const result = await importFilesIntoEditor(editor, files, { resourcePath })
      if (result.errors.length) {
        setError(result.errors.join('；'))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    setBusyId(null)
  }

  const stopBlankFocus = (event: MouseEvent) => {
    event.stopPropagation()
  }

  return (
    <div
      className="page-empty-import"
      data-testid="page-empty-import"
      data-biu-ignore
      role="region"
      aria-label={t('emptyImport.groupAria')}
      onMouseDown={stopBlankFocus}
    >
      <div className="page-empty-import-group">
        {onAskAi ? (
          <button
            type="button"
            className={`page-empty-import-row${busyId ? ' is-disabled' : ''}`}
            data-testid="page-empty-import-ai"
            title={t('emptyImport.ai.hint')}
            disabled={busyId !== null}
            onMouseDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            onClick={() => {
              // Do NOT call editor.commands.focus() here: Tiptap schedules a delayed
              // requestAnimationFrame(() => view.focus()), which steals focus from the
              // InlineEditPopover input on the next frame and triggers HeadlessDismiss.
              onAskAi()
            }}
          >
            <RowIcon id="ai" />
            <span>{t('emptyImport.ai.label')}</span>
            <span className="page-empty-import-meta">⌘K</span>
          </button>
        ) : null}
        {IMPORT_ACTIONS.map((action) => {
          const busy = busyId === action.id
          return (
            <label
              key={action.id}
              className={`page-empty-import-row${busy ? ' is-busy' : ''}${busyId && !busy ? ' is-disabled' : ''}`}
              data-testid={`page-empty-import-${action.id}`}
              title={t(action.hintKey)}
            >
              <input
                type="file"
                accept={action.accept}
                multiple
                hidden
                disabled={busyId !== null}
                aria-label={t(action.ariaKey)}
                onChange={(event: ChangeEvent<HTMLInputElement>) => {
                  const files = event.target.files
                  void handleFiles(action.id, files).finally(() => {
                    event.target.value = ''
                  })
                }}
              />
              <RowIcon id={action.id} busy={busy} />
              <span>{busy ? t('emptyImport.importing') : t(action.labelKey)}</span>
              <span className="page-empty-import-meta">{action.meta}</span>
            </label>
          )
        })}
      </div>

      {error ? (
        <div className="page-empty-import-error" data-testid="page-empty-import-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="page-empty-import-section">{t('emptyImport.blocksSection')}</div>
      <div className="page-empty-import-group">
        {STARTER_BLOCKS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`page-empty-import-row${busyId ? ' is-disabled' : ''}`}
            data-testid={`page-empty-block-${item.id}`}
            disabled={busyId !== null}
            onClick={() => insertStarterBlock(editor, item.id)}
          >
            <RowIcon id={item.id} />
            <span>{t(item.labelKey)}</span>
          </button>
        ))}
      </div>
    </div>
  )
}
