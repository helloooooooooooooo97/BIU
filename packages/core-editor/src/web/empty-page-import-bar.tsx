import { useState, type ChangeEvent, type MouseEvent } from 'react'
import type { Editor } from '@tiptap/core'
import {
  ArrowPathIcon,
  CodeBracketSquareIcon,
  DocumentArrowUpIcon,
  DocumentTextIcon,
} from '@heroicons/react/16/solid'
import {
  IMPORT_ACCEPT_HTML,
  IMPORT_ACCEPT_MARKDOWN,
  IMPORT_ACCEPT_TEXT,
  importFilesIntoEditor,
} from './page-file-import.ts'

type ImportActionId = 'markdown' | 'text' | 'html'

const IMPORT_ACTIONS: Array<{
  id: ImportActionId
  label: string
  accept: string
  hint: string
}> = [
  {
    id: 'markdown',
    label: '导入 Markdown',
    accept: IMPORT_ACCEPT_MARKDOWN,
    hint: '解析 .md 文件为页面正文',
  },
  {
    id: 'text',
    label: '导入纯文本',
    accept: IMPORT_ACCEPT_TEXT,
    hint: '导入 .txt 文件为段落',
  },
  {
    id: 'html',
    label: '上传 HTML',
    accept: IMPORT_ACCEPT_HTML,
    hint: '作为附件上传并插入内置 HTML 块',
  },
]

function ActionIcon({ id }: { id: ImportActionId }) {
  if (id === 'html') return <CodeBracketSquareIcon aria-hidden className="page-empty-import-ico" />
  if (id === 'text') return <DocumentTextIcon aria-hidden className="page-empty-import-ico" />
  return <DocumentArrowUpIcon aria-hidden className="page-empty-import-ico" />
}

export function EmptyPageImportBar({
  editor,
  resourcePath,
}: {
  editor: Editor
  resourcePath?: string
}) {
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
      <div className="page-empty-import-label">快速开始</div>
      <div className="page-empty-import-actions" role="group" aria-label="导入文件到当前页面">
        {IMPORT_ACTIONS.map((action) => {
          const busy = busyId === action.id
          return (
            <label
              key={action.id}
              className={`page-empty-import-btn${busy ? ' is-busy' : ''}${busyId && !busy ? ' is-disabled' : ''}`}
              data-testid={`page-empty-import-${action.id}`}
              title={action.hint}
            >
              <input
                type="file"
                accept={action.accept}
                multiple
                hidden
                disabled={busyId !== null}
                aria-label={action.label}
                onChange={(event: ChangeEvent<HTMLInputElement>) => {
                  const files = event.target.files
                  void handleFiles(action.id, files).finally(() => {
                    event.target.value = ''
                  })
                }}
              />
              {busy ? (
                <ArrowPathIcon aria-hidden className="page-empty-import-ico is-spin" />
              ) : (
                <ActionIcon id={action.id} />
              )}
              <span>{busy ? '导入中…' : action.label}</span>
            </label>
          )
        })}
      </div>
      <div className="page-empty-import-hint">或直接将 .md、.txt、.html 文件拖拽到页面中</div>
      {error ? (
        <div className="page-empty-import-error" data-testid="page-empty-import-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  )
}
