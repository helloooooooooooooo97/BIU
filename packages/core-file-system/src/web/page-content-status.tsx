export function PageContentLoading() {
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
      <span className="sr-only">正在加载正文</span>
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
  return (
    <div className="fsdb-content-failed" data-testid="page-content-failed" role="alert">
      <p>{error?.trim() || '正文加载失败'}</p>
      {onRetry ? (
        <button type="button" className="fsdb-content-retry" onClick={onRetry}>
          重试
        </button>
      ) : null}
    </div>
  )
}
