import { useState, type ChangeEvent, type MouseEvent } from 'react'
import type { Editor } from '@tiptap/core'
import { useT } from '@biu/public-i18n/react'
import { EDITOR_I18N_NS } from './locales/index.ts'
import {
  IMPORT_ACCEPT_HTML,
  IMPORT_ACCEPT_MARKDOWN,
  IMPORT_ACCEPT_TEXT,
  importFilesIntoEditor,
} from './page-file-import.ts'

type ImportActionId = 'markdown' | 'text' | 'html'

const IMPORT_ACTIONS: Array<{
  id: ImportActionId
  accept: string
  labelKey: string
  ariaKey: string
  hintKey: string
}> = [
  {
    id: 'markdown',
    accept: IMPORT_ACCEPT_MARKDOWN,
    labelKey: 'emptyImport.markdown.label',
    ariaKey: 'emptyImport.markdown.aria',
    hintKey: 'emptyImport.markdown.hint',
  },
  {
    id: 'text',
    accept: IMPORT_ACCEPT_TEXT,
    labelKey: 'emptyImport.text.label',
    ariaKey: 'emptyImport.text.aria',
    hintKey: 'emptyImport.text.hint',
  },
  {
    id: 'html',
    accept: IMPORT_ACCEPT_HTML,
    labelKey: 'emptyImport.html.label',
    ariaKey: 'emptyImport.html.aria',
    hintKey: 'emptyImport.html.hint',
  },
]

function ActionIcon({ id, busy }: { id: ImportActionId; busy: boolean }) {
  if (busy) {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        aria-hidden
        className="page-empty-import-ico is-spin"
      >
        <path d="M13.25 8a5.25 5.25 0 1 1-1.54-3.71" />
      </svg>
    )
  }
  if (id === 'markdown') {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
        className="page-empty-import-ico"
      >
        <path d="M3.75 2.5h5.5l3 3v8a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
        <path d="M9.25 2.5v3h3" />
        <path d="M5.5 11V8l1.75 1.8L9 8v3" />
      </svg>
    )
  }
  if (id === 'text') {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
        className="page-empty-import-ico"
      >
        <path d="M2.75 4.25h10.5M2.75 8h10.5M2.75 11.75h6.5" />
      </svg>
    )
  }
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="page-empty-import-ico"
    >
      <path d="M5.5 4.5 2.25 8 5.5 11.5M10.5 4.5 13.75 8l-3.25 3.5M9 3.25 7 12.75" />
    </svg>
  )
}

export function EmptyPageImportBar({
  editor,
  resourcePath,
}: {
  editor: Editor
  resourcePath?: string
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
    } finally {
      setBusyId(null)
    }
  }

  const stopBlankFocus = (event: MouseEvent) => {
    event.stopPropagation()
  }

  return (
    <div
      className="page-empty-import"
      data-testid="page-empty-import"
      data-biu-ignore
      onMouseDown={stopBlankFocus}
    >
      <div className="page-empty-import-caption">{t('emptyImport.caption')}</div>
      <div className="page-empty-import-actions" role="group" aria-label={t('emptyImport.groupAria')}>
        {IMPORT_ACTIONS.map((action) => {
          const busy = busyId === action.id
          return (
            <label
              key={action.id}
              className={`page-empty-import-btn${busy ? ' is-busy' : ''}${busyId && !busy ? ' is-disabled' : ''}`}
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
              <ActionIcon id={action.id} busy={busy} />
              <span>{busy ? t('emptyImport.importing') : t(action.labelKey)}</span>
            </label>
          )
        })}
      </div>
      {error ? (
        <div className="page-empty-import-error" data-testid="page-empty-import-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  )
}
