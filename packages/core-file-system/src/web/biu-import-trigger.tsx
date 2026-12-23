import { useEffect, useRef, useState, type RefObject } from 'react'
import { ArrowUpTrayIcon } from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import { emitFsdbChange } from '@biu/type-file-system'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import type { BiuImportResponse } from '@biu/types/archive'
import { FS_NAMESPACE } from './locales/index.ts'

export interface BiuImportTriggerProps {
  targetCollection?: '/pages' | '/agents'
  variant?: 'toolbar' | 'sidebar'
  className?: string
  testId?: string
  hideTrigger?: boolean
  triggerRef?: RefObject<(() => void) | null>
  onImported?: (result: BiuImportResponse) => void
  onError?: (message: string) => void
}

export function BiuImportTrigger({
  targetCollection,
  variant = 'toolbar',
  className,
  testId = 'biu-import-trigger',
  hideTrigger = false,
  triggerRef,
  onImported,
  onError,
}: BiuImportTriggerProps) {
  const t = useT(FS_NAMESPACE)
  const inputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!triggerRef) return
    triggerRef.current = () => {
      if (!busy) inputRef.current?.click()
    }
    return () => {
      triggerRef.current = null
    }
  }, [triggerRef, busy])

  async function handleFileChange(file: File | null) {
    if (!file || busy) return
    setBusy(true)
    try {
      const qs = targetCollection ? `?targetCollection=${encodeURIComponent(targetCollection)}` : ''
      const res = await apiFetch(`/api/db/import/biu${qs}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: file,
      })
      const body = (await res.json().catch(() => ({}))) as Partial<BiuImportResponse> & { error?: string }
      if (!res.ok || !body.ok || !body.recordId || !body.collection) {
        throw new Error(body.error || t('share.import.failed'))
      }
      const imported = body as BiuImportResponse
      emitFsdbChange({ scope: 'records', path: imported.collection })
      const crossKind = Boolean(targetCollection && imported.collection !== targetCollection)
      emitAppEvent('biu:toast', {
        id: `biu-import-${imported.recordId}`,
        title: crossKind
          ? t('share.import.successCrossKind', { title: imported.title })
          : t('share.import.success', { title: imported.title }),
        level: 'success',
      })
      onImported?.(imported)
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('share.import.failed')
      emitAppEvent('biu:toast', {
        id: `biu-import-err-${Date.now()}`,
        title: msg,
        level: 'error',
      })
      onError?.(msg)
    } finally {
      setBusy(false)
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  const defaultClass =
    variant === 'sidebar'
      ? 'grid size-6 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)'
      : 'tasks-refresh tasks-rbar-btn fsdb-import-biu-btn'

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept=".biu,.zip"
        hidden
        aria-hidden="true"
        tabIndex={-1}
        data-testid={`${testId}-input`}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0] ?? null
          void handleFileChange(file)
        }}
      />
      {hideTrigger ? null : (
        <button
          type="button"
          className={className ?? defaultClass}
          disabled={busy}
          title={busy ? t('share.import.importing') : t('share.import.title')}
          aria-label={busy ? t('share.import.importing') : t('share.import.label')}
          data-testid={testId}
          onClick={(event) => {
            event.stopPropagation()
            inputRef.current?.click()
          }}
        >
          <ArrowUpTrayIcon aria-hidden className={variant === 'sidebar' ? 'size-4 shrink-0' : 'size-[15px]'} />
        </button>
      )}
    </>
  )
}
