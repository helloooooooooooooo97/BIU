import { useT } from '@biu/public-i18n/react'
import { memo, useEffect, useMemo, useState } from 'react'
import {
  ArrowPathIcon,
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  CheckIcon,
  CursorArrowRaysIcon,
  LockClosedIcon,
  RectangleGroupIcon,
  TrashIcon,
  ViewColumnsIcon,
} from '@heroicons/react/24/outline'
import { PageBlockStage } from '@biu/core-editor/page-blocks-stage'
import { getBlockEditor, useBlockEditorVersion } from '@biu/core-editor/service'
import { parsePageBlockRecordId } from '@biu/type-file-system/page-block-fence'
import { PAGE_I18N_NS } from '../locales/index.ts'
import { openBlockInInspector, openSourcePage, pageLabelOf } from '../page-blocks-view.tsx'
import { submitAccessRequest } from './access-actions.ts'
import {
  invalidateChatPreviewCache,
  loadBlockRecordPreview,
  usePreviewRevision,
  useViewportVisibility,
} from './preview-cache.ts'
import { isAlreadyAuthorizedError, resolveBlockRecordId } from './resolvers.ts'
import type { ChatEmbedSlotProps, PreviewFetchResult } from './types.ts'

/** 聊天流中的 Page Block 活体预览卡（复用 PageBlockStage、稳定视口懒挂载防卡顿、方案 A 中性无权态与删块溯源）。 */
export const PageBlockPreviewCard = memo(function PageBlockPreviewCard({
  pick,
}: ChatEmbedSlotProps) {
  const t = useT(PAGE_I18N_NS)
  useBlockEditorVersion()
  const recordId = useMemo(() => resolveBlockRecordId(pick), [pick])
  const rev = usePreviewRevision()
  const [cardNode, setCardNode] = useState<HTMLDivElement | null>(null)
  const { everVisible, currentlyVisible } = useViewportVisibility(cardNode)

  const [state, setState] = useState<PreviewFetchResult<unknown> | null>(null)
  const [interactive, setInteractive] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [reqPhase, setReqPhase] = useState<'idle' | 'submitting' | 'sent' | 'error'>('idle')
  const [reqError, setReqError] = useState('')

  useEffect(() => {
    if (!recordId || !everVisible) return
    let alive = true
    void loadBlockRecordPreview(recordId).then((result) => {
      if (alive) setState(result)
    })
    return () => {
      alive = false
    }
  }, [recordId, everVisible, rev])

  if (!recordId) return null

  const fallbackLabel = String(pick?.label ?? pick?.title ?? '').trim()
  const parsedId = parsePageBlockRecordId(recordId)

  const renderInner = () => {
    if (!state) {
      return (
        <div
          data-testid={`chat-block-preview-loading-${recordId}`}
          className="flex items-center gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2.5 text-[12px] text-(--biu-color-text-subtle)"
        >
          <RectangleGroupIcon className="size-4 shrink-0 opacity-50" />
          <span className="truncate">
            {fallbackLabel ? t('preview.loadingBlockWithLabel', { label: fallbackLabel }) : t('preview.loadingBlock')}
          </span>
        </div>
      )
    }

    if (state.status === 'forbidden') {
      const canRequestParent = Boolean(parsedId?.collection === '/pages' && parsedId.pageId)
      return (
        <div
          data-testid={`chat-block-preview-locked-${recordId}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2.5 text-[12.5px]"
        >
          <div className="flex min-w-0 items-center gap-2 text-(--biu-color-text-muted)">
            <LockClosedIcon className="size-4 shrink-0 text-(--biu-color-icon)" />
            <span className="truncate">{t('preview.blockLocked')}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {canRequestParent && parsedId ? (
              reqPhase === 'sent' ? (
                <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-emerald-600 dark:text-emerald-400">
                  <CheckIcon className="size-3.5" />
                  {t('preview.requestSent')}
                </span>
              ) : (
                <button
                  type="button"
                  disabled={reqPhase === 'submitting'}
                  data-testid={`chat-block-preview-request-${recordId}`}
                  className="cursor-pointer rounded-md border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-2.5 py-1 text-[11.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                  onClick={() => {
                    setReqPhase('submitting')
                    setReqError('')
                    void submitAccessRequest(parsedId.collection, parsedId.pageId)
                      .then(() => setReqPhase('sent'))
                      .catch((err) => {
                        const msg = err instanceof Error ? err.message : t('accessRequest.requestFailed')
                        if (isAlreadyAuthorizedError(msg)) {
                          setReqPhase('idle')
                          setState({ status: 'removed', sourcePageAlive: true })
                          return
                        }
                        setReqPhase('error')
                        setReqError(msg)
                      })
                  }}
                >
                  {reqPhase === 'submitting' ? t('preview.submitting') : t('preview.requestSourcePage')}
                </button>
              )
            ) : null}
            <button
              type="button"
              data-testid={`chat-block-preview-retry-${recordId}`}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title={t('preview.recheckAccess')}
              aria-label={t('preview.recheckAccess')}
              onClick={() => invalidateChatPreviewCache()}
            >
              <ArrowPathIcon className="size-3.5" />
            </button>
          </div>
          {reqError ? <div className="w-full text-[11.5px] text-(--biu-color-danger)">{reqError}</div> : null}
        </div>
      )
    }

    if (state.status === 'deleted') {
      return (
        <div
          data-testid={`chat-block-preview-deleted-${recordId}`}
          className="flex items-center gap-2 rounded-xl border border-dashed border-(--biu-color-border) bg-(--biu-color-bg-subtle)/70 px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)"
        >
          <TrashIcon className="size-3.5 shrink-0 opacity-70" />
          <span className="truncate">
            {t('preview.blockDeleted')}
            {fallbackLabel && fallbackLabel !== recordId ? t('preview.originalRef', { label: fallbackLabel }) : ''}
          </span>
        </div>
      )
    }

    if (state.status === 'removed') {
      return (
        <div
          data-testid={`chat-block-preview-deleted-${recordId}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-(--biu-color-border) bg-(--biu-color-bg-subtle)/70 px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)"
        >
          <div className="flex min-w-0 items-center gap-2">
            <TrashIcon className="size-3.5 shrink-0 opacity-70" />
            <span className="truncate">
              {t('preview.blockRemoved')}
              {fallbackLabel && fallbackLabel !== recordId ? t('preview.originalRef', { label: fallbackLabel }) : ''}
            </span>
          </div>
          {parsedId?.collection === '/pages' && parsedId.pageId ? (
            <button
              type="button"
              data-testid={`chat-block-preview-source-page-${recordId}`}
              className="shrink-0 cursor-pointer rounded-md border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-2 py-0.5 text-[11.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover)"
              onClick={() => openSourcePage(parsedId.pageId)}
            >
              {t('preview.viewSourcePage')}
            </button>
          ) : null}
        </div>
      )
    }

    if (state.status === 'error') {
      return (
        <div className="flex items-center gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)">
          <RectangleGroupIcon className="size-3.5 shrink-0 opacity-60" />
          <span className="truncate">{t('preview.blockLoadFailed', { message: state.message })}</span>
        </div>
      )
    }

    const { record, content, pageTitle } = state
    const kind = String(record.blockKind ?? record.kind ?? '').trim()
    const spec = getBlockEditor()?.block(kind)
    const kindLabel = spec?.label || kind || t('preview.blockFallback')
    const rawTitle = String(record.title ?? '').trim()
    const rawBlockId = String(record.blockId ?? parsedId?.blockId ?? '').trim()
    const title = (rawTitle && rawTitle !== rawBlockId ? rawTitle : fallbackLabel || kindLabel) || kindLabel
    const pageId = String(record.pageId ?? parsedId?.pageId ?? '').trim()
    const pageLabel = pageLabelOf(record, pageTitle)

    return (
      <article
        data-testid={`chat-block-preview-${recordId}`}
        className="flex flex-col overflow-hidden rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle)"
      >
        <header className="flex items-center justify-between gap-2 border-b border-(--biu-color-border) bg-(--biu-color-bg-muted)/55 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <RectangleGroupIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
            <span className="truncate text-[12.5px] font-semibold text-(--biu-color-text)">{title}</span>
            {kindLabel && kindLabel !== title ? (
              <span className="shrink-0 rounded bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[10.5px] font-medium text-(--biu-color-text-subtle)">
                {kindLabel}
              </span>
            ) : null}
            {pageId ? (
              <button
                type="button"
                data-testid={`chat-block-preview-breadcrumb-${recordId}`}
                className="min-w-0 max-w-[140px] cursor-pointer truncate border-0 bg-transparent p-0 text-[11.5px] text-(--biu-color-text-subtle) transition-colors hover:text-(--biu-color-text) hover:underline"
                title={pageLabel ? t('preview.openSourcePageColon', { title: pageLabel }) : t('blocks.card.openSourcePage')}
                onClick={() => openSourcePage(pageId)}
              >
                · {pageLabel || t('preview.sourcePageFallback')}
              </button>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-0.5 whitespace-nowrap">
            <button
              type="button"
              data-testid={`chat-block-preview-interact-${recordId}`}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md border-0 px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                interactive
                  ? 'bg-(--biu-color-bg-hover) text-(--biu-color-text) ring-1 ring-inset ring-(--biu-color-border)'
                  : 'bg-transparent text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)'
              }`}
              title={interactive ? t('preview.interactDisableTitle') : t('preview.interactEnableTitle')}
              onClick={() => setInteractive((v) => !v)}
            >
              <CursorArrowRaysIcon className="size-3.5" />
              <span>{interactive ? t('preview.interacting') : t('preview.interact')}</span>
            </button>
            <button
              type="button"
              data-testid={`chat-block-preview-expand-${recordId}`}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title={expanded ? t('preview.collapseHeight') : t('preview.expandFullHeight')}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? <ArrowsPointingInIcon className="size-3.5" /> : <ArrowsPointingOutIcon className="size-3.5" />}
              <span>{expanded ? t('preview.collapse') : t('preview.expand')}</span>
            </button>
            <button
              type="button"
              data-testid={`chat-block-preview-open-${recordId}`}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title={t('preview.openBlockInInspector')}
              onClick={() => openBlockInInspector(recordId)}
            >
              <ViewColumnsIcon className="size-3.5" />
              <span>{t('preview.open')}</span>
            </button>
          </div>
        </header>

        <div
          className={`relative px-3 py-2.5 ${expanded ? '' : 'max-h-[340px] overflow-hidden'}`}
        >
          {currentlyVisible ? (
            <div
              className={`page-editor page-blocks-view ${interactive ? '' : 'pointer-events-none select-none'}`}
            >
              <PageBlockStage row={record} raw={content ?? record.data} writable={interactive} />
            </div>
          ) : (
            <div className="flex h-[120px] items-center justify-center text-[12px] text-(--biu-color-text-subtle)">
              {t('preview.offscreenPaused')}
            </div>
          )}

          {!expanded && currentlyVisible ? (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 bottom-0 h-7 bg-gradient-to-t from-(--biu-color-bg-subtle) to-transparent"
            />
          ) : null}
        </div>
      </article>
    )
  }

  return <div ref={setCardNode}>{renderInner()}</div>
})
