import { useT } from '@biu/public-i18n/react'
import { memo, useEffect, useMemo, useState } from 'react'
import {
  ArrowPathIcon,
  CheckIcon,
  DocumentTextIcon,
  LockClosedIcon,
  TrashIcon,
  ViewColumnsIcon,
} from '@heroicons/react/24/outline'
import { PAGE_I18N_NS } from '../locales/index.ts'
import { openSourcePage } from '../page-blocks-view.tsx'
import { grantRecordFromChat, submitAccessRequest } from './access-actions.ts'
import { ChatGrantMenu } from './grant-menu.tsx'
import {
  invalidateChatPreviewCache,
  loadPageRecordPreview,
  usePreviewRevision,
  useViewportVisibility,
} from './preview-cache.ts'
import {
  canManageRecord,
  extractMarkdownExcerpt,
  extractPageSummaryMeta,
  isAlreadyAuthorizedError,
  recordHeaderIcon,
  resolvePageRecordId,
} from './resolvers.ts'
import { grantRoleLabel, type ChatEmbedSlotProps, type GrantRole, type PreviewFetchResult } from './types.ts'

/** 聊天流中的 Page Record 活体预览卡（方案 A 中性无权/已删卡片 + 区分私聊个人授权与群聊动态授权）。 */
export const PageRecordPreviewCard = memo(function PageRecordPreviewCard({
  pick,
  channelId,
  isDm,
  peerAccountId,
  peerName,
}: ChatEmbedSlotProps) {
  const t = useT(PAGE_I18N_NS)
  const recordId = useMemo(() => resolvePageRecordId(pick), [pick])
  const rev = usePreviewRevision()
  const [cardNode, setCardNode] = useState<HTMLDivElement | null>(null)
  const { everVisible } = useViewportVisibility(cardNode)

  const [state, setState] = useState<PreviewFetchResult<string> | null>(null)
  const [reqPhase, setReqPhase] = useState<'idle' | 'submitting' | 'sent' | 'error'>('idle')
  const [reqError, setReqError] = useState('')
  const [grantPhase, setGrantPhase] = useState<'idle' | 'granting' | 'granted' | 'error'>('idle')
  const [grantedRole, setGrantedRole] = useState<GrantRole | null>(null)
  const [grantError, setGrantError] = useState('')

  useEffect(() => {
    if (!recordId || !everVisible) return
    let alive = true
    void loadPageRecordPreview(recordId).then((result) => {
      if (alive) setState(result)
    })
    return () => {
      alive = false
    }
  }, [recordId, everVisible, rev])

  if (!recordId) return null

  const fallbackLabel = String(pick?.label ?? pick?.title ?? '').trim()
  const grantTarget =
    isDm && peerAccountId
      ? { kind: 'account' as const, id: peerAccountId, label: peerName?.trim() || t('grant.targetPeerFallback') }
      : !isDm && channelId
        ? { kind: 'channel' as const, id: channelId, label: t('grant.targetChannel') }
        : null

  const runGrant = (role: GrantRole) => {
    if (!grantTarget) return
    setGrantPhase('granting')
    setGrantError('')
    const payload =
      grantTarget.kind === 'account'
        ? { collection: '/pages', recordId, role, accountId: grantTarget.id }
        : { collection: '/pages', recordId, role, channelId: grantTarget.id }
    void grantRecordFromChat(payload)
      .then(() => {
        setGrantedRole(role)
        setGrantPhase('granted')
      })
      .catch((err) => {
        setGrantPhase('error')
        setGrantError(err instanceof Error ? err.message : t('grant.failed'))
      })
  }

  const renderInner = () => {
    if (!state) {
      return (
        <div
          data-testid={`chat-page-preview-loading-${recordId}`}
          className="flex items-center gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2.5 text-[12px] text-(--biu-color-text-subtle)"
        >
          <DocumentTextIcon className="size-4 shrink-0 opacity-50" />
          <span className="truncate">
            {fallbackLabel ? t('preview.loadingPageWithLabel', { label: fallbackLabel }) : t('preview.loadingPage')}
          </span>
        </div>
      )
    }

    if (state.status === 'forbidden') {
      return (
        <div
          data-testid={`chat-page-preview-locked-${recordId}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2.5 text-[12.5px]"
        >
          <div className="flex min-w-0 items-center gap-2 text-(--biu-color-text-muted)">
            <LockClosedIcon className="size-4 shrink-0 text-(--biu-color-icon)" />
            <span className="truncate">{t('preview.pageLocked')}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {reqPhase === 'sent' ? (
              <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-emerald-600 dark:text-emerald-400">
                <CheckIcon className="size-3.5" />
                {t('preview.requestSent')}
              </span>
            ) : (
              <button
                type="button"
                disabled={reqPhase === 'submitting'}
                data-testid={`chat-page-preview-request-${recordId}`}
                className="cursor-pointer rounded-md border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-2.5 py-1 text-[11.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                onClick={() => {
                  setReqPhase('submitting')
                  setReqError('')
                  void submitAccessRequest('/pages', recordId)
                    .then(() => setReqPhase('sent'))
                    .catch((err) => {
                      const msg = err instanceof Error ? err.message : t('accessRequest.requestFailed')
                      if (isAlreadyAuthorizedError(msg)) {
                        setReqPhase('idle')
                        setState({ status: 'deleted' })
                        return
                      }
                      setReqPhase('error')
                      setReqError(msg)
                    })
                }}
              >
                {reqPhase === 'submitting' ? t('preview.submitting') : t('preview.requestAccess')}
              </button>
            )}
            <button
              type="button"
              data-testid={`chat-page-preview-retry-${recordId}`}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title={t('preview.recheckAccess')}
              aria-label={t('preview.recheckAccess')}
              onClick={() => invalidateChatPreviewCache()}
            >
              <ArrowPathIcon className="size-3.5" />
            </button>
          </div>
          {reqError ? (
            <div className="w-full text-[11.5px] text-(--biu-color-danger)" data-testid={`chat-page-preview-req-error-${recordId}`}>
              {reqError}
            </div>
          ) : null}
        </div>
      )
    }

    if (state.status === 'deleted') {
      return (
        <div
          data-testid={`chat-page-preview-deleted-${recordId}`}
          className="flex items-center gap-2 rounded-xl border border-dashed border-(--biu-color-border) bg-(--biu-color-bg-subtle)/70 px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)"
        >
          <TrashIcon className="size-3.5 shrink-0 opacity-70" />
          <span className="truncate">
            {t('preview.pageDeleted')}
            {fallbackLabel && fallbackLabel !== recordId ? t('preview.originalRef', { label: fallbackLabel }) : ''}
          </span>
        </div>
      )
    }

    if (state.status === 'error') {
      return (
        <div className="flex items-center gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)">
          <DocumentTextIcon className="size-3.5 shrink-0 opacity-60" />
          <span className="truncate">{t('preview.pageLoadFailed', { message: state.message })}</span>
        </div>
      )
    }

    if (state.status !== 'ok') return null

    const { record, content, schemaFields } = state
    const title = String(record.title ?? record.name ?? record.label ?? fallbackLabel ?? recordId).trim() || recordId
    const icon = recordHeaderIcon(record)
    const scopeLabel = typeof record.shareScope === 'string' ? record.shareScope.trim() : ''
    const excerpt = extractMarkdownExcerpt(content)
    const meta = extractPageSummaryMeta(record, schemaFields)
    const showGrant = Boolean(grantTarget && canManageRecord(record))

    return (
      <article
        data-testid={`chat-page-preview-${recordId}`}
        className="group/pagecard flex flex-col gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2.5 transition-colors"
      >
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left"
            onClick={() => openSourcePage(recordId)}
            title={t('preview.openPageTitle', { title })}
          >
            {icon ? (
              <span className="shrink-0 text-[15px] leading-none" aria-hidden>
                {icon}
              </span>
            ) : (
              <DocumentTextIcon className="size-4 shrink-0 text-(--biu-color-icon)" />
            )}
            <span className="truncate text-[13.5px] font-semibold text-(--biu-color-text) group-hover/pagecard:underline">
              {title}
            </span>
            <span className="shrink-0 rounded bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[10.5px] font-medium text-(--biu-color-text-subtle)">
              {t('preview.badgePage')}
            </span>
            {scopeLabel ? (
              <span className="shrink-0 text-[11px] text-(--biu-color-text-subtle)">
                · {scopeLabel}
              </span>
            ) : null}
          </button>

          <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
            {showGrant && grantTarget ? (
              <ChatGrantMenu
                targetKind={grantTarget.kind}
                phase={grantPhase}
                buttonTestId={`chat-page-preview-grant-${recordId}`}
                menuTestId={`chat-page-preview-grant-menu-${recordId}`}
                roleOptionTestId={(role) => `chat-page-preview-grant-role-${role}-${recordId}`}
                title={
                  grantTarget.kind === 'account'
                    ? t('grant.titleAccount', { target: grantTarget.label })
                    : t('grant.titleChannel')
                }
                idleLabel={t('grant.grantTo', { target: grantTarget.label })}
                grantingLabel={t('grant.granting')}
                grantedLabel={t('grant.grantedTo', {
                  target: grantTarget.label,
                  role: grantRoleLabel(grantedRole ?? 'editor'),
                })}
                menuHeader={
                  grantTarget.kind === 'account'
                    ? t('grant.menuHeaderAccount', { target: grantTarget.label })
                    : t('grant.menuHeaderChannel')
                }
                onSelectRole={runGrant}
              />
            ) : null}
            <button
              type="button"
              data-testid={`chat-page-preview-open-${recordId}`}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1.5 py-1 text-[11px] font-medium text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title={t('preview.openInInspectorTitle')}
              onClick={() => openSourcePage(recordId)}
            >
              <ViewColumnsIcon className="size-3.5" />
              <span>{t('preview.open')}</span>
            </button>
          </div>
        </div>

        {grantError ? (
          <div
            data-testid={`chat-page-preview-grant-error-${recordId}`}
            className="text-[11.5px] text-(--biu-color-danger)"
          >
            {t('grant.errorPrefix', { error: grantError })}
          </div>
        ) : null}

        {meta.props.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {meta.props.map((item) => (
              <span
                key={item.key}
                className="inline-flex max-w-[200px] items-center gap-1 rounded-md bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[11px]"
              >
                <span className="shrink-0 text-(--biu-color-text-subtle)">{item.label}</span>
                <span className="truncate font-medium text-(--biu-color-text)">{item.value}</span>
              </span>
            ))}
          </div>
        ) : null}

        {excerpt ? (
          <p className="m-0 line-clamp-2 text-[12.5px] leading-[1.5] text-(--biu-color-text-muted)">
            {excerpt}
          </p>
        ) : null}
      </article>
    )
  }

  return <div ref={setCardNode}>{renderInner()}</div>
})
