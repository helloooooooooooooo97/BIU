import { useT } from '@biu/public-i18n/react'
import { FS_NAMESPACE } from './locales/index.ts'

export function PageContentLoading() {
  const t = useT(FS_NAMESPACE)
  return (
    <div
      className="fsdb-content-loading"
      data-testid="page-content-loading"
      aria-busy="true"
      aria-live="polite"
    >
      <div className="fsdb-doc-skeleton" aria-hidden>
        <div className="fsdb-doc-skel-bar fsdb-doc-skel-title" />
        <div className="fsdb-doc-skel-group">
          <div className="fsdb-doc-skel-bar" style={{ width: '96%' }} />
          <div className="fsdb-doc-skel-bar" style={{ width: '88%' }} />
          <div className="fsdb-doc-skel-bar" style={{ width: '72%' }} />
        </div>
        <div className="fsdb-doc-skel-bar fsdb-doc-skel-block" />
        <div className="fsdb-doc-skel-group">
          <div className="fsdb-doc-skel-bar" style={{ width: '92%' }} />
          <div className="fsdb-doc-skel-bar" style={{ width: '80%' }} />
          <div className="fsdb-doc-skel-bar" style={{ width: '48%' }} />
        </div>
      </div>
      <span className="sr-only">{t('pageStatus.loading')}</span>
    </div>
  )
}

export function PageContentFailed({
  error,
  onRetry,
}: {
  error?: string
  onRetry?: () => void
}) {
  const t = useT(FS_NAMESPACE)
  return (
    <div className="fsdb-content-failed" data-testid="page-content-failed" role="alert">
      <p>{error?.trim() || t('pageStatus.loadFailed')}</p>
      {onRetry ? (
        <button type="button" className="fsdb-content-retry" onClick={onRetry}>
          {t('pageStatus.retry')}
        </button>
      ) : null}
    </div>
  )
}
