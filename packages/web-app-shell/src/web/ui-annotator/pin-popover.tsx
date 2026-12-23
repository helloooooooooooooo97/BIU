import { useEffect, useState, type FormEvent } from 'react'
import { useT } from '@biu/public-i18n/react'
import { formatUiStylesPreview, listUiAnchorScreenshots } from '@biu/type-file-system'
import {
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  CheckCircleIcon,
  PaperAirplaneIcon,
  TrashIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { ANNOTATOR_IGNORE_ATTR, describeUiAnchorTarget } from './dom-sampler.ts'
import type { UiCommentThread } from './store.ts'

const IGNORE_PROPS = { [ANNOTATOR_IGNORE_ATTR]: '1' } as const

function isColorStyleKey(key: string): boolean {
  return key === 'color' || key === 'backgroundColor'
}

export type UiPinPopoverProps = {
  thread: UiCommentThread
  left: number
  top: number
  onClose: () => void
  onToggleStatus: (id: string, nextStatus: 'open' | 'resolved') => Promise<void>
  onReply: (body: string) => Promise<boolean>
  onDelete: (id: string) => Promise<void>
  onOpenDetail: (id: string) => void
  onOpenLightbox: (src: string, items: string[], alt: string) => void
}

export function UiPinPopover({
  thread,
  left,
  top,
  onClose,
  onToggleStatus,
  onReply,
  onDelete,
  onOpenDetail,
  onOpenLightbox,
}: UiPinPopoverProps) {
  const t = useT('shell')
  const [replyDraft, setReplyDraft] = useState('')
  const [replyBusy, setReplyBusy] = useState(false)
  const [statusBusy, setStatusBusy] = useState(false)

  const { root, replies } = thread
  const isResolved = root.status === 'resolved'

  useEffect(() => {
    setReplyDraft('')
  }, [root.id])

  const handleSendReply = async (event: FormEvent) => {
    event.preventDefault()
    if (replyBusy) return
    const text = replyDraft.trim()
    if (!text) return
    setReplyBusy(true)
    try {
      const ok = await onReply(text)
      if (ok) setReplyDraft('')
    } finally {
      setReplyBusy(false)
    }
  }

  const handleToggleStatus = async () => {
    if (statusBusy) return
    setStatusBusy(true)
    try {
      await onToggleStatus(root.id, isResolved ? 'open' : 'resolved')
    } finally {
      setStatusBusy(false)
    }
  }

  const shots = listUiAnchorScreenshots(root.anchor)
  const styles = formatUiStylesPreview(root.anchor.computedStyles).slice(0, 8)
  const anchorSummary = describeUiAnchorTarget(root.anchor)

  return (
    <div
      className="ui-ann-popover"
      role="dialog"
      aria-label={root.title}
      data-testid="ui-annotator-pin-popover"
      style={{ left, top }}
      onClick={(event) => event.stopPropagation()}
      {...IGNORE_PROPS}
    >
      <div className="ui-ann-pop-head">
        <div className="ui-ann-pop-head-copy">
          <div className="ui-ann-pop-title-row">
            <span
              className={`ui-ann-status-pill is-${root.status}`}
              data-testid="ui-annotator-pin-status-badge"
            >
              {isResolved ? t('annotator.statusResolved') : t('annotator.statusOpen')}
            </span>
            <h2 className="ui-ann-pop-title" title={root.title}>
              {root.title}
            </h2>
          </div>
          <div className="ui-ann-pop-meta" title={`${root.anchor.route} · ${root.anchor.selector}`}>
            {root.author} · {anchorSummary}
          </div>
        </div>
        <button
          type="button"
          className="ui-ann-icon-btn"
          aria-label={t('settings.close')}
          onClick={onClose}
        >
          <XMarkIcon className="size-4" aria-hidden />
        </button>
      </div>

      <div className="ui-ann-pop-body">
        <div className="ui-ann-comment-body">{root.body}</div>

        {shots.length ? (
          <div className="ui-ann-shots" data-testid="ui-annotator-pin-shots">
            {shots.map((url) => (
              <button
                key={url}
                type="button"
                className="ui-ann-shot-thumb ui-ann-shot-preview-btn"
                aria-label={t('annotator.screenshotAlt')}
                onClick={() => onOpenLightbox(url, shots, t('annotator.screenshotAlt'))}
              >
                <img src={url} alt={t('annotator.screenshotAlt')} />
              </button>
            ))}
          </div>
        ) : null}

        {styles.length ? (
          <div className="ui-ann-styles-strip">
            {styles.map((item) => (
              <span key={item.key} className="ui-ann-style-chip">
                {isColorStyleKey(item.key) ? (
                  <span className="ui-ann-style-swatch" style={{ background: item.value }} aria-hidden />
                ) : null}
                {item.key}: {item.value}
              </span>
            ))}
          </div>
        ) : null}

        {replies.length ? (
          <div className="ui-ann-replies" data-testid="ui-annotator-pin-replies">
            {replies.map((reply) => (
              <div key={reply.id} className="ui-ann-reply-card">
                <div className="ui-ann-reply-meta">
                  <span>{reply.author}</span>
                </div>
                <div className="ui-ann-comment-body">{reply.body}</div>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <form className="ui-ann-reply-form" onSubmit={(event) => void handleSendReply(event)}>
        <input
          type="text"
          className="ui-ann-input"
          data-testid="ui-annotator-reply-input"
          placeholder={t('annotator.replyPlaceholder')}
          value={replyDraft}
          onChange={(event) => setReplyDraft(event.target.value)}
        />
        <button
          type="submit"
          className="ui-ann-btn is-primary"
          data-testid="ui-annotator-reply-submit"
          disabled={replyBusy || !replyDraft.trim()}
          aria-label={t('annotator.replySend')}
        >
          <PaperAirplaneIcon className="size-3.5" aria-hidden />
        </button>
      </form>

      <div className="ui-ann-pop-foot">
        <div className="ui-ann-pop-foot-left">
          <button
            type="button"
            className="ui-ann-btn is-danger"
            data-testid="ui-annotator-delete-btn"
            onClick={() => void onDelete(root.id)}
          >
            <TrashIcon className="size-3.5" aria-hidden />
            {t('annotator.delete')}
          </button>
          <button
            type="button"
            className="ui-ann-btn"
            data-testid="ui-annotator-open-detail-btn"
            onClick={() => onOpenDetail(root.id)}
          >
            <ArrowTopRightOnSquareIcon className="size-3.5" aria-hidden />
            {t('annotator.openDetail')}
          </button>
        </div>
        <button
          type="button"
          className={`ui-ann-btn${isResolved ? '' : ' is-primary'}`}
          data-testid="ui-annotator-resolve-btn"
          disabled={statusBusy}
          onClick={() => void handleToggleStatus()}
        >
          {isResolved ? (
            <>
              <ArrowPathIcon className="size-3.5" aria-hidden />
              {t('annotator.reopen')}
            </>
          ) : (
            <>
              <CheckCircleIcon className="size-3.5" aria-hidden />
              {t('annotator.markResolved')}
            </>
          )}
        </button>
      </div>
    </div>
  )
}
