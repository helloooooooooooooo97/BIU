import { memo, useEffect, useRef } from 'react'
import { ArrowUpIcon, ForwardIcon, PlusIcon, QueueListIcon } from '@heroicons/react/16/solid'
import type { InboxQueueItem } from '@biu/web-session-view'
import { ImageThumbs } from './image-thumbs.tsx'
import type { ComposerSendMode, PendingImage, SlashState, ToolCatalogItem } from './composer-helpers.ts'
import { useT } from '@biu/public-i18n/react'
import { CHAT_I18N_NS } from './locales/index.ts'

export const ComposerSlashMenu = memo(function ComposerSlashMenu({
  slash,
  filtered,
  activeIndex,
  keyboardNavSeq,
  onHoverIndex,
  onPickTool,
}: {
  slash: SlashState | null
  filtered: ToolCatalogItem[]
  activeIndex: number
  keyboardNavSeq: number
  onHoverIndex: (index: number) => void
  onPickTool: (name: string) => void
}) {
  const t = useT(CHAT_I18N_NS)
  const menuRef = useRef<HTMLDivElement>(null)
  const lastNavSeqRef = useRef(0)

  useEffect(() => {
    if (keyboardNavSeq === lastNavSeqRef.current) return
    lastNavSeqRef.current = keyboardNavSeq
    const menu = menuRef.current
    if (!menu) return
    if (activeIndex === 0) {
      menu.scrollTop = 0
      return
    }
    const active = menu.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
    if (typeof active?.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIndex, filtered.length, keyboardNavSeq, slash?.open])

  if (!slash?.open) return null

  return (
    <div ref={menuRef} className="composer-slash" role="listbox" aria-label={t('composer.toolsListAria')}>
      <div className="composer-slash-head">{t('composer.slashHeader')}</div>
      {filtered.length === 0 ? (
        <div className="composer-slash-empty">{t('composer.slashEmpty')}</div>
      ) : (
        filtered.map((item, index) => (
          <button
            key={item.name}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            className={`composer-slash-item${index === activeIndex ? ' is-active' : ''}`}
            onMouseEnter={() => onHoverIndex(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPickTool(item.name)}
          >
            <span className="composer-slash-name">/{item.name}</span>
            <span className="composer-slash-desc">{item.description || '—'}</span>
          </button>
        ))
      )}
    </div>
  )
})

export const ComposerToolChips = memo(function ComposerToolChips({
  picked,
  onRemove,
}: {
  picked: string[]
  onRemove: (name: string) => void
}) {
  const t = useT(CHAT_I18N_NS)
  if (!picked.length) return null
  return (
    <div className="composer-tool-chips" aria-label={t('composer.extraToolsAria')}>
      {picked.map((name) => (
        <button
          key={name}
          type="button"
          className="composer-tool-chip"
          title={t('composer.removeTool', { name })}
          onClick={() => onRemove(name)}
        >
          <span>/{name}</span>
          <span aria-hidden>×</span>
        </button>
      ))}
    </div>
  )
})

export const ComposerPendingImages = memo(function ComposerPendingImages({
  images,
  onRemove,
}: {
  images: PendingImage[]
  onRemove: (index: number) => void
}) {
  if (!images.length) return null
  return (
    <ImageThumbs
      images={images.map((item) => ({
        name: item.name,
        mime: item.mime,
        url: item.previewUrl,
      }))}
      onRemove={onRemove}
    />
  )
})

export const ComposerPlusButton = memo(function ComposerPlusButton({ onClick }: { onClick: () => void }) {
  const t = useT(CHAT_I18N_NS)
  return (
    <button
      type="button"
      className="composer-plus"
      title={t('composer.addToolTitle')}
      aria-label={t('composer.addToolAria')}
      onClick={onClick}
    >
      <PlusIcon className="size-4" />
    </button>
  )
})

export const ComposerSubmitButtons = memo(function ComposerSubmitButtons({
  pending,
  canSubmit,
  inbox,
  sendMode = 'steer',
  onSendModeChange,
  onCancel,
}: {
  pending: boolean
  canSubmit: boolean
  inbox: InboxQueueItem[]
  sendMode?: ComposerSendMode
  onSendModeChange?: (mode: ComposerSendMode) => void
  onCancel: () => void
}) {
  const t = useT(CHAT_I18N_NS)
  const steering = pending && sendMode === 'steer'
  const submitLabel = !pending
    ? t('composer.send')
    : steering
      ? t('composer.steer')
      : inbox.some((item) => item.kind === 'wake')
        ? t('composer.queueInject')
        : t('composer.queue')
  const nextMode: ComposerSendMode = sendMode === 'steer' ? 'queue' : 'steer'
  const modeLabel = sendMode === 'steer' ? t('composer.steerModeOn') : t('composer.queueModeOn')
  return (
    <>
      {pending && onSendModeChange ? (
        <button
          type="button"
          className={`composer-send-mode is-${sendMode}`}
          data-testid="composer-send-mode"
          data-send-mode={sendMode}
          title={modeLabel}
          aria-label={modeLabel}
          aria-pressed={sendMode === 'steer'}
          onClick={() => onSendModeChange(nextMode)}
          onMouseDown={(event) => event.preventDefault()}
        >
          {sendMode === 'steer' ? (
            <ForwardIcon className="size-4" aria-hidden />
          ) : (
            <QueueListIcon className="size-4" aria-hidden />
          )}
        </button>
      ) : null}
      {pending ? (
        <button
          type="button"
          className="composer-stop"
          title={t('composer.stop')}
          aria-label={t('composer.stopGeneration')}
          onClick={onCancel}
          onMouseDown={(event) => event.preventDefault()}
        >
          <span className="composer-stop-square" aria-hidden />
        </button>
      ) : null}
      <button
        type="submit"
        className="composer-send"
        disabled={!canSubmit}
        aria-label={submitLabel}
        title={submitLabel}
        data-send-kind={steering ? 'steer' : pending ? 'queue' : 'send'}
      >
        <ArrowUpIcon className="size-3.5" aria-hidden />
      </button>
    </>
  )
})

