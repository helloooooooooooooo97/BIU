import './confirm-dialog.css'
import { useRef, type ReactNode } from 'react'
import { useT } from '@biu/public-i18n/react'
import { Button } from './button.tsx'
import { HeadlessDialog } from './headless-dialog.tsx'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'

ensureBiuUiLocales()

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = false,
  confirmDisabled = false,
  onConfirm,
  onCancel,
  icon,
  testId = 'confirm-dialog',
}: {
  title: string
  message: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  confirmDisabled?: boolean
  onConfirm: () => void
  onCancel: () => void
  icon?: ReactNode
  testId?: string
}) {
  const t = useT(BIU_UI_I18N_NS)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const resolvedConfirmLabel = confirmLabel ?? t('confirmDialog.confirm')
  const resolvedCancelLabel = cancelLabel ?? t('confirmDialog.cancel')

  return (
    <HeadlessDialog
      open
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
      role="alertdialog"
      initialFocusRef={cancelRef}
      overlayClassName="biu-confirm-overlay"
      contentClassName="biu-confirm-dialog"
      zIndex={260}
      aria-labelledby={`${testId}-title`}
      aria-describedby={`${testId}-message`}
      data-testid={testId}
    >
      <div className={`biu-confirm-mark${danger ? ' is-danger' : ''}`} aria-hidden>
        {icon ?? '!'}
      </div>
      <div className="biu-confirm-copy">
        <h2 id={`${testId}-title`}>{title}</h2>
        <div id={`${testId}-message`}>{message}</div>
      </div>
      <div className="biu-confirm-actions">
        <Button ref={cancelRef} variant="secondary" className="biu-confirm-cancel" onClick={onCancel}>
          {resolvedCancelLabel}
        </Button>
        <Button
          danger={danger}
          disabled={confirmDisabled}
          className={`biu-confirm-submit${danger ? ' is-danger' : ''}`}
          onClick={onConfirm}
        >
          {resolvedConfirmLabel}
        </Button>
      </div>
    </HeadlessDialog>
  )
}
