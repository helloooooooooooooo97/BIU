import './comments-chrome.css'
import './locales/index.ts'
import { useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import { ImageLightbox } from '@biu/biu-ui'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import {
  formatUiAnchorSummary,
  formatUiStylesPreview,
  listUiAnchorScreenshots,
  parseUiElementCommentAnchor,
} from '@biu/type-file-system'
import type { CollectionChrome, FsCellProps, FsDetailPaneProps } from '@biu/type-file-system/ui'
import { apiUpdateComment } from './comment-store.ts'
import { listCommentsCollectionViews } from './comments-views.ts'
import { EDITOR_I18N_NS, tEditor } from './locales/index.ts'

function parseTextAnchorQuote(raw: unknown): { quote: string; blockId: string } | null {
  let obj = raw
  if (typeof obj === 'string') {
    const trimmed = obj.trim()
    if (!trimmed || trimmed[0] !== '{') return null
    try {
      obj = JSON.parse(trimmed) as unknown
    } catch {
      return null
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const data = obj as Record<string, unknown>
  if (data.kind === 'ui-element') return null
  const quote = String(data.quote ?? '').trim()
  const blockId = String(data.blockId ?? '').trim()
  if (!quote && !blockId) return null
  return { quote, blockId }
}

export function CommentAnchorCell({ value, fallback }: FsCellProps) {
  const t = useT(EDITOR_I18N_NS)
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null)
  const ui = parseUiElementCommentAnchor(value)
  if (ui) {
    const summary = formatUiAnchorSummary(ui)
    const styles = formatUiStylesPreview(ui.computedStyles)
      .slice(0, 4)
      .map((item) => `${item.key}: ${item.value}`)
      .join(' · ')
    const tip = [ui.route, ui.selector, styles].filter(Boolean).join('\n')
    const screenshots = listUiAnchorScreenshots(ui)
    const thumbSrc = ui.screenshotUrl ?? screenshots[0]
    return (
      <span className="comment-anchor-cell" data-testid="comment-ui-anchor-cell" title={tip}>
        {thumbSrc ? (
          <button
            type="button"
            className="comment-anchor-thumb-btn"
            aria-label={t('image.zoom')}
            onClick={(event) => {
              event.stopPropagation()
              setLightboxSrc(thumbSrc)
            }}
          >
            <img
              className="comment-anchor-thumb"
              src={thumbSrc}
              alt={t('comment.ui.screenshotAlt')}
              data-testid="comment-ui-anchor-thumb"
            />
          </button>
        ) : null}
        <span className="comment-anchor-badge">UI</span>
        <span className="comment-anchor-code">{summary}</span>
        {lightboxSrc ? (
          <ImageLightbox
            src={lightboxSrc}
            alt={t('comment.ui.screenshotAlt')}
            items={screenshots.length > 1 ? screenshots : [lightboxSrc]}
            zIndex={1300}
            testId="comment-image-lightbox"
            onActive={setLightboxSrc}
            onClose={() => setLightboxSrc(null)}
          />
        ) : null}
      </span>
    )
  }
  const text = parseTextAnchorQuote(value)
  if (text?.quote) {
    return (
      <span className="comment-anchor-quote" title={text.quote}>
        “{text.quote}”
      </span>
    )
  }
  return <span>{fallback}</span>
}

export function CommentContextDetailPane({ record }: FsDetailPaneProps) {
  const t = useT(EDITOR_I18N_NS)
  const [status, setStatus] = useState<'open' | 'resolved'>(record.status === 'resolved' ? 'resolved' : 'open')
  const [updating, setUpdating] = useState(false)
  const [copied, setCopied] = useState(false)
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null)

  const ui = parseUiElementCommentAnchor(record.anchor)
  const textAnchor = ui ? null : parseTextAnchorQuote(record.anchor)
  const body = String(record.body ?? '').trim()
  const screenshots = ui ? listUiAnchorScreenshots(ui) : []
  const styles = ui ? formatUiStylesPreview(ui.computedStyles) : []

  const toggleStatus = async () => {
    if (updating) return
    const next = status === 'resolved' ? 'open' : 'resolved'
    setUpdating(true)
    try {
      const ok = await apiUpdateComment(record.id, { status: next })
      if (ok) setStatus(next)
    } finally {
      setUpdating(false)
    }
  }

  const copyContext = async () => {
    const payload = ui
      ? JSON.stringify(
          {
            id: record.id,
            title: record.title,
            body,
            status,
            targetPath: record.targetPath,
            anchor: ui,
          },
          null,
          2,
        )
      : JSON.stringify({ id: record.id, body, targetPath: record.targetPath, anchor: record.anchor }, null, 2)
    await copyTextToClipboard(payload)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="comment-detail-panel" data-testid="comment-detail-context">
      {body ? (
        <div className="comment-detail-body" data-testid="comment-detail-body">
          {body}
        </div>
      ) : null}

      {ui ? (
        <>
          {screenshots.length ? (
            <div className="comment-detail-shots" data-testid="comment-detail-screenshots">
              {screenshots.map((url) => (
                <button
                  key={url}
                  type="button"
                  className="comment-detail-shot-link"
                  aria-label={t('image.zoom')}
                  onClick={() => setLightboxSrc(url)}
                >
                  <img
                    className="comment-detail-shot-img"
                    src={url}
                    alt={t('comment.ui.screenshotAlt')}
                  />
                </button>
              ))}
            </div>
          ) : null}
          {lightboxSrc ? (
            <ImageLightbox
              src={lightboxSrc}
              alt={t('comment.ui.screenshotAlt')}
              items={screenshots}
              zIndex={1300}
              testId="comment-image-lightbox"
              onActive={setLightboxSrc}
              onClose={() => setLightboxSrc(null)}
            />
          ) : null}

          <div className="comment-detail-meta-grid" data-testid="comment-detail-ui-meta">
            <div className="comment-detail-meta-item">
              <span className="comment-detail-meta-label">{t('comment.ui.route')}</span>
              <span className="comment-detail-meta-value">{ui.route}</span>
            </div>
            <div className="comment-detail-meta-item">
              <span className="comment-detail-meta-label">{t('comment.ui.selector')}</span>
              <span className="comment-detail-meta-value">{ui.selector || `<${ui.tagName}>`}</span>
            </div>
            <div className="comment-detail-meta-item">
              <span className="comment-detail-meta-label">{t('comment.ui.element')}</span>
              <span className="comment-detail-meta-value">
                &lt;{ui.tagName}&gt;
                {ui.testId ? ` · data-testid="${ui.testId}"` : ''}
                {ui.textPreview ? ` · “${ui.textPreview}”` : ''}
              </span>
            </div>
            <div className="comment-detail-meta-item">
              <span className="comment-detail-meta-label">{t('comment.ui.rect')}</span>
              <span className="comment-detail-meta-value">
                ({ui.rect.x}, {ui.rect.y}) · {ui.rect.width}×{ui.rect.height}
                {ui.rect.viewportW > 0 ? ` @ ${ui.rect.viewportW}×${ui.rect.viewportH}` : ''}
              </span>
            </div>
          </div>

          {styles.length ? (
            <div className="comment-detail-styles" data-testid="comment-detail-ui-styles">
              {styles.map((item) => (
                <span key={item.key} className="comment-detail-style-chip">
                  {item.key === 'color' || item.key === 'backgroundColor' ? (
                    <span className="comment-detail-swatch" style={{ background: item.value }} aria-hidden />
                  ) : null}
                  {item.key}: {item.value}
                </span>
              ))}
            </div>
          ) : null}
        </>
      ) : textAnchor ? (
        <div className="comment-detail-meta-grid" data-testid="comment-detail-text-meta">
          <div className="comment-detail-meta-item">
            <span className="comment-detail-meta-label">{t('comment.ui.quote')}</span>
            <span className="comment-detail-meta-value">{textAnchor.quote || '—'}</span>
          </div>
          {textAnchor.blockId ? (
            <div className="comment-detail-meta-item">
              <span className="comment-detail-meta-label">Block ID</span>
              <span className="comment-detail-meta-value">{textAnchor.blockId}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="comment-detail-actions">
        <button
          type="button"
          className="comment-detail-btn"
          disabled={updating}
          data-testid="comment-detail-status-toggle"
          onClick={() => void toggleStatus()}
        >
          {status === 'resolved' ? t('comment.reopen') : t('comment.resolve')}
        </button>
        <button
          type="button"
          className="comment-detail-btn"
          data-testid="comment-detail-copy-json"
          onClick={() => void copyContext()}
        >
          {copied ? t('comment.ui.copied') : t('comment.ui.copyJson')}
        </button>
      </div>
    </div>
  )
}

export function CommentStatusCell({ value }: FsCellProps) {
  const t = useT(EDITOR_I18N_NS)
  const resolved = value === 'resolved'
  return (
    <span
      className={`comment-status-badge${resolved ? ' is-resolved' : ' is-open'}`}
      data-testid="comment-status-cell"
      data-status={resolved ? 'resolved' : 'open'}
    >
      <span className="comment-status-dot" aria-hidden />
      {resolved ? t('comment.status.resolved') : t('comment.status.open')}
    </span>
  )
}

export const commentsChrome: CollectionChrome = {
  cells: {
    anchor: CommentAnchorCell,
    status: CommentStatusCell,
  },
  listViews: listCommentsCollectionViews,
  panes: [
    {
      id: 'comment-context',
      label: tEditor('comment.ui.contextHeading'),
      place: 'body',
      Pane: CommentContextDetailPane,
    },
  ],
}
