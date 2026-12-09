import { useEffect, useState, type KeyboardEvent } from 'react'
import { useT } from '@biu/public-i18n/react'
import { EDITOR_I18N_NS } from './locales/index.ts'

export function ExpandNavTitle({
  value,
  readOnly,
  testId,
  placeholder,
  onCommit,
}: {
  value: string
  readOnly?: boolean
  testId: string
  placeholder?: string
  onCommit: (next: string) => void
}) {
  const t = useT(EDITOR_I18N_NS)
  const resolvedPlaceholder = placeholder ?? t('common.title')
  const [draft, setDraft] = useState(value)
  useEffect(() => {
    setDraft(value)
  }, [value])
  const commit = () => {
    const next = draft.trim()
    if (!next || next === value) {
      setDraft(value)
      return
    }
    onCommit(next)
  }
  return (
    <input
      className="page-block-expand-nav-title"
      data-testid={testId}
      data-biu-ignore
      readOnly={readOnly}
      value={draft}
      placeholder={resolvedPlaceholder}
      aria-label={t('common.title')}
      onMouseDown={(event) => event.stopPropagation()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          event.currentTarget.blur()
        }
        if (event.key === 'Escape') {
          setDraft(value)
          event.currentTarget.blur()
        }
      }}
    />
  )
}
