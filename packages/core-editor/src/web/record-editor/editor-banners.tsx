import type { FsContentProps } from '@biu/type-file-system/ui'
import { useT } from '@biu/public-i18n/react'
import { EDITOR_I18N_NS } from '../locales/index.ts'
import { BANNER_STYLE } from './editor-helpers.ts'

export interface PendingInlineEditConflict {
  text: string
  range: { from: number; to: number }
  canForceApply: boolean
}

export function InlineEditConflictBanner({
  conflict,
  onForceApply,
  onDiscard,
}: {
  conflict: PendingInlineEditConflict
  onForceApply: () => void
  onDiscard: () => void
}) {
  const t = useT(EDITOR_I18N_NS)
  return (
    <div
      className="page-editor-conflict page-editor-inline-conflict"
      data-testid="page-editor-inline-conflict"
      role="alert"
      style={BANNER_STYLE}
    >
      <span>{t('editor.inlineEditRemoteConflict')}</span>
      <div style={{ display: 'flex', gap: '6px' }}>
        {conflict.canForceApply ? (
          <button
            type="button"
            className="page-editor-retry"
            data-testid="page-editor-inline-conflict-force"
            onClick={onForceApply}
          >
            {t('editor.inlineEditForceApply')}
          </button>
        ) : null}
        <button
          type="button"
          className="page-editor-retry"
          data-testid="page-editor-inline-conflict-discard"
          onClick={onDiscard}
        >
          {t('editor.inlineEditDiscard')}
        </button>
      </div>
    </div>
  )
}

export function RecordConflictBanner({
  conflict,
  onResolveConflict,
}: {
  conflict: NonNullable<FsContentProps['conflict']>
  onResolveConflict?: FsContentProps['onResolveConflict']
}) {
  const t = useT(EDITOR_I18N_NS)
  return (
    <div
      className="page-editor-conflict"
      data-testid="page-editor-conflict"
      role="alert"
      style={BANNER_STYLE}
    >
      <span>
        {t('editor.conflictNotice', {
          count: conflict.conflicts.length || 1,
          expected: conflict.expectedVersion,
          actual: conflict.actualVersion,
        })}
      </span>
      <div style={{ display: 'flex', gap: '6px' }}>
        {conflict.mergedPreview ? (
          <button
            type="button"
            className="page-editor-retry"
            data-testid="page-editor-conflict-merge"
            onClick={() => onResolveConflict?.('apply-merged')}
          >
            {t('editor.conflictApplyMerged')}
          </button>
        ) : null}
        <button
          type="button"
          className="page-editor-retry"
          data-testid="page-editor-conflict-keep-local"
          onClick={() => onResolveConflict?.('keep-local')}
        >
          {t('editor.conflictKeepLocal')}
        </button>
        <button
          type="button"
          className="page-editor-retry"
          data-testid="page-editor-conflict-take-remote"
          onClick={() => onResolveConflict?.('take-remote')}
        >
          {t('editor.conflictTakeRemote')}
        </button>
      </div>
    </div>
  )
}

export function CollabPermissionBanner({
  status,
  copied,
  onCopyMarkdown,
}: {
  status: string
  copied: boolean
  onCopyMarkdown: () => void
}) {
  const t = useT(EDITOR_I18N_NS)
  return (
    <div
      className="page-editor-conflict page-editor-collab-banner"
      data-testid="page-editor-collab-banner"
      data-collab-status={status}
      role="alert"
      style={BANNER_STYLE}
    >
      <span>
        {status === 'revoked'
          ? t('editor.collabRevokedNotice')
          : status === 'read-only'
            ? t('editor.collabReadOnlyNotice')
            : t('editor.collabForbiddenNotice')}
      </span>
      <button
        type="button"
        className="page-editor-retry"
        data-testid="page-editor-collab-copy"
        onClick={onCopyMarkdown}
      >
        {copied ? t('source.copied') : t('source.copyMarkdown')}
      </button>
    </div>
  )
}
