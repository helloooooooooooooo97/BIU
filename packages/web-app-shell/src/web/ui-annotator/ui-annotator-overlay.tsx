import './ui-annotator.css'
import '../locales/index.ts'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { useLocation } from 'react-router-dom'
import { useT } from '@biu/public-i18n/react'
import { ImageLightbox } from '@biu/biu-ui'
import { collectClipboardImages } from '@biu/biu-ui/clipboard-files'
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  FSDB_CHANGE_EVENT,
  extractUiRoutePath,
  formatUiStylesPreview,
  listUiAnchorScreenshots,
  normalizeUiRoute,
  type UiElementCommentAnchor,
} from '@biu/type-file-system'
import {
  CheckCircleIcon,
  PaperAirplaneIcon,
  PhotoIcon,
  TrashIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import {
  ANNOTATOR_IGNORE_ATTR,
  captureUiElementAnchor,
  computeUiPinPosition,
  extractElementHoverLabel,
  isAnnotatorIgnoredElement,
  locateUiAnchorElement,
  resolveAnnotatorTarget,
  type UiPinPosition,
} from './dom-sampler.ts'
import {
  ANNOTATOR_MAX_SCREENSHOTS,
  captureElementScreenshot,
  uploadUiAnnotatorImage,
  validateAnnotatorImage,
} from './screenshot.ts'
import {
  createUiComment,
  deleteUiComment,
  groupUiCommentThreads,
  loadUiCommentsForRoute,
  replyUiComment,
  setUiAnnotatorActive,
  setUiAnnotatorActivePin,
  toggleUiAnnotatorActive,
  updateUiCommentStatus,
  useUiAnnotatorState,
  type UiCommentThread,
} from './store.ts'

const IGNORE_PROPS = { [ANNOTATOR_IGNORE_ATTR]: '1' } as const
const POPOVER_W = 360
const POPOVER_H = 440

type HoverTarget = {
  el: HTMLElement
  label: string
  sizeText: string
  rect: { left: number; top: number; width: number; height: number }
}

type PendingShot = {
  localId: string
  blob: Blob
  filename: string
  previewUrl: string
  kind: 'auto' | 'pasted' | 'uploaded'
}

type DraftState = {
  anchor: UiElementCommentAnchor
  label: string
  sizeText: string
  clientX: number
  clientY: number
}

type LocatedPin = {
  thread: UiCommentThread
  pos: UiPinPosition
  index: number
}

export function isAnnotatorToggleShortcut(event: KeyboardEvent): boolean {
  if (event.repeat || event.isComposing) return false
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return false
  return event.code === 'Period' || event.key === '.' || event.key === '>'
}

function clampPopoverPosition(anchorX: number, anchorY: number, width = POPOVER_W, height = POPOVER_H) {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const left = Math.max(12, Math.min(vw - width - 12, anchorX + 14))
  const top = Math.max(58, Math.min(vh - height - 12, anchorY - 16))
  return { left, top }
}

function isColorStyleKey(key: string): boolean {
  return key === 'color' || key === 'backgroundColor'
}

export function openAllCommentsWorkbench() {
  emitAppEvent('biu:inspector-reveal', { collection: '/comments', unique: true })
}

export function GlobalUiAnnotatorOverlay() {
  const t = useT('shell')
  const location = useLocation()
  const { active, items, activePinId } = useUiAnnotatorState()

  const [hoverTarget, setHoverTarget] = useState<HoverTarget | null>(null)
  const [draft, setDraft] = useState<DraftState | null>(null)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftBody, setDraftBody] = useState('')
  const [draftShots, setDraftShots] = useState<PendingShot[]>([])
  const [capturingShot, setCapturingShot] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [replyDraft, setReplyDraft] = useState('')
  const [replyBusy, setReplyBusy] = useState(false)
  const [layoutTick, setLayoutTick] = useState(0)
  const [lightbox, setLightbox] = useState<{ src: string; items: string[]; alt: string } | null>(null)

  const captureSeqRef = useRef(0)
  const draftShotsRef = useRef<PendingShot[]>([])
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const currentRouteFull = normalizeUiRoute(`${location.pathname}${location.search}`, true)
  const currentRoutePath = extractUiRoutePath(location.pathname)

  const revokeUrls = useCallback((shots: PendingShot[]) => {
    for (const shot of shots) {
      if (shot.previewUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(shot.previewUrl)
        } catch {
          /* ignore */
        }
      }
    }
  }, [])

  useEffect(() => {
    draftShotsRef.current = draftShots
  }, [draftShots])

  useEffect(() => () => revokeUrls(draftShotsRef.current), [revokeUrls])

  const clearDraft = useCallback(() => {
    captureSeqRef.current += 1
    setDraft(null)
    setDraftTitle('')
    setDraftBody('')
    setSubmitError('')
    setCapturingShot(false)
    setDraftShots((prev) => {
      revokeUrls(prev)
      return []
    })
  }, [revokeUrls])

  // Global shortcut: Mod+Shift+. toggles annotator mode; Esc steps back/exits when active.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isAnnotatorToggleShortcut(event)) {
        event.preventDefault()
        if (active) {
          clearDraft()
          setHoverTarget(null)
        }
        toggleUiAnnotatorActive()
        return
      }
      if (!active || event.key !== 'Escape') return
      if (lightbox) {
        event.preventDefault()
        event.stopPropagation()
        setLightbox(null)
        return
      }
      if (draft) {
        event.preventDefault()
        clearDraft()
        return
      }
      if (activePinId) {
        event.preventDefault()
        setUiAnnotatorActivePin(null)
        return
      }
      event.preventDefault()
      setUiAnnotatorActive(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [active, activePinId, clearDraft, draft, lightbox])

  // Clear local transient UI when deactivated or route changes.
  useEffect(() => {
    setLightbox(null)
    if (!active) {
      clearDraft()
      setHoverTarget(null)
      return
    }
    clearDraft()
    setHoverTarget(null)
    const controller = new AbortController()
    void loadUiCommentsForRoute(currentRoutePath, { signal: controller.signal })
    return () => controller.abort()
  }, [active, clearDraft, currentRoutePath])

  // Keep open pins in sync with /comments mutations while active.
  useEffect(() => {
    if (!active) return
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string }>).detail
      const changed = String(detail?.path ?? '')
      if (!changed || changed === '/comments' || changed.startsWith('/comments/')) {
        void loadUiCommentsForRoute(currentRoutePath, { fresh: true })
      }
    }
    window.addEventListener(FSDB_CHANGE_EVENT, onChange)
    return () => window.removeEventListener(FSDB_CHANGE_EVENT, onChange)
  }, [active, currentRoutePath])

  // Pointer sampling & element click interception (active mode only).
  useEffect(() => {
    if (!active) return
    let rafId = 0
    const onPointerMove = (event: PointerEvent) => {
      if (draft) return
      const raw = document.elementFromPoint(event.clientX, event.clientY)
      if (!raw || isAnnotatorIgnoredElement(raw)) {
        setHoverTarget(null)
        return
      }
      const target = resolveAnnotatorTarget(raw)
      if (!target) {
        setHoverTarget(null)
        return
      }
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        const rect = target.getBoundingClientRect()
        const { label, sizeText } = extractElementHoverLabel(target)
        setHoverTarget({
          el: target,
          label,
          sizeText,
          rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        })
      })
    }

    const onClick = (event: MouseEvent) => {
      if (event.button !== 0) return
      const raw = event.target instanceof Element ? event.target : null
      if (!raw || isAnnotatorIgnoredElement(raw)) return
      const target = resolveAnnotatorTarget(raw)
      if (!target) return
      event.preventDefault()
      event.stopPropagation()

      const anchor = captureUiElementAnchor(target, currentRouteFull, event.clientX, event.clientY)
      const { label, sizeText } = extractElementHoverLabel(target)
      const seq = ++captureSeqRef.current
      setDraftShots((prev) => {
        revokeUrls(prev)
        return []
      })
      setDraft({
        anchor,
        label,
        sizeText,
        clientX: event.clientX,
        clientY: event.clientY,
      })
      setDraftTitle('')
      setDraftBody('')
      setSubmitError('')
      setHoverTarget(null)
      setUiAnnotatorActivePin(null)

      // Capture element context screenshot asynchronously without blocking the form.
      setCapturingShot(true)
      void captureElementScreenshot(target)
        .then((shot) => {
          if (captureSeqRef.current !== seq) return
          setCapturingShot(false)
          if (!shot) return
          const previewUrl =
            typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
              ? URL.createObjectURL(shot.blob)
              : ''
          setDraftShots((prev) => [
            {
              localId: `auto_${seq}`,
              blob: shot.blob,
              filename: `ui-element-${seq}.png`,
              previewUrl,
              kind: 'auto',
            },
            ...prev.filter((item) => item.kind !== 'auto'),
          ])
        })
        .catch(() => {
          if (captureSeqRef.current === seq) setCapturingShot(false)
        })
    }

    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('click', onClick, true)
    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      window.removeEventListener('pointermove', onPointerMove, true)
      window.removeEventListener('click', onClick, true)
    }
  }, [active, currentRouteFull, draft, revokeUrls])

  const openThreads = useMemo(
    () =>
      groupUiCommentThreads(items).filter(
        (thread) => thread.root.status === 'open' && thread.root.anchor.kind === 'ui-element',
      ),
    [items],
  )

  // Recompute pin coordinates on scroll/resize/DOM mutations ONLY when active.
  useEffect(() => {
    if (!active) return
    let rafId = 0
    const schedule = () => {
      if (rafId) return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        setLayoutTick((tick) => tick + 1)
      })
    }
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(schedule) : null
    observer?.observe(document.body, { childList: true, subtree: true })
    const timer = window.setTimeout(schedule, 150)
    return () => {
      window.clearTimeout(timer)
      if (rafId) cancelAnimationFrame(rafId)
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      observer?.disconnect()
    }
  }, [active, openThreads.length])

  const locatedPins = useMemo<LocatedPin[]>(() => {
    void layoutTick
    if (!active) return []
    const out: LocatedPin[] = []
    openThreads.forEach((thread, idx) => {
      const el = locateUiAnchorElement(thread.root.anchor)
      if (!el) return
      out.push({
        thread,
        pos: computeUiPinPosition(el, thread.root.anchor),
        index: idx + 1,
      })
    })
    return out
  }, [active, layoutTick, openThreads])

  const activePin = useMemo(
    () => locatedPins.find((item) => item.thread.root.id === activePinId) ?? null,
    [activePinId, locatedPins],
  )

  useEffect(() => {
    setReplyDraft('')
  }, [activePinId])

  const appendShots = useCallback((files: File[], kind: 'pasted' | 'uploaded') => {
    if (!files.length) return
    setDraftShots((prev) => {
      const remaining = Math.max(0, ANNOTATOR_MAX_SCREENSHOTS - prev.length)
      if (remaining === 0) return prev
      const added: PendingShot[] = []
      for (const file of files) {
        if (added.length >= remaining) break
        if (validateAnnotatorImage(file)) continue
        const previewUrl =
          typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(file)
            : ''
        added.push({
          localId: `${kind}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          blob: file,
          filename: file.name || `${kind}-${Date.now()}.png`,
          previewUrl,
          kind,
        })
      }
      return added.length ? [...prev, ...added] : prev
    })
  }, [])

  const removeShot = useCallback((localId: string) => {
    setDraftShots((prev) => {
      const target = prev.find((item) => item.localId === localId)
      if (target && target.previewUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(target.previewUrl)
        } catch {
          /* ignore */
        }
      }
      return prev.filter((item) => item.localId !== localId)
    })
  }, [])

  const handleDraftPaste = useCallback(
    (event: ClipboardEvent<HTMLElement>) => {
      const files = collectClipboardImages(event.clipboardData)
      if (!files.length) return
      const text = event.clipboardData?.getData('text/plain') ?? ''
      if (!text) event.preventDefault()
      appendShots(files, 'pasted')
    },
    [appendShots],
  )

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = event.target.files ? Array.from(event.target.files) : []
      event.target.value = ''
      if (files.length) appendShots(files, 'uploaded')
    },
    [appendShots],
  )

  const handleSubmitDraft = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!draft || submitting) return
    const body = draftBody.trim()
    if (!body) {
      setSubmitError(t('annotator.bodyRequired'))
      return
    }
    setSubmitting(true)
    setSubmitError('')
    try {
      const uploadedUrls: string[] = []
      for (const shot of draftShotsRef.current) {
        try {
          const url = await uploadUiAnnotatorImage(shot.blob, shot.filename)
          if (url) uploadedUrls.push(url)
        } catch {
          /* Never block comment submission if screenshot upload fails */
        }
      }
      const finalAnchor: UiElementCommentAnchor = {
        ...draft.anchor,
        ...(uploadedUrls[0] ? { screenshotUrl: uploadedUrls[0] } : {}),
        ...(uploadedUrls.length > 1 ? { screenshots: uploadedUrls } : {}),
      }
      const created = await createUiComment({
        title: draftTitle.trim() || undefined,
        body,
        targetPath: currentRoutePath,
        anchor: finalAnchor,
      })
      if (!created) {
        setSubmitError(t('annotator.submitFailed'))
        return
      }
      clearDraft()
    } catch {
      setSubmitError(t('annotator.submitFailed'))
    } finally {
      setSubmitting(false)
    }
  }

  const handleSendReply = async (event: FormEvent) => {
    event.preventDefault()
    if (!activePin || replyBusy) return
    const text = replyDraft.trim()
    if (!text) return
    setReplyBusy(true)
    try {
      const created = await replyUiComment(activePin.thread.root, text)
      if (created) setReplyDraft('')
    } finally {
      setReplyBusy(false)
    }
  }

  // Zero-interference rule: render nothing at all when annotator mode is OFF.
  if (!active || typeof document === 'undefined') return null

  const draftPos = draft ? clampPopoverPosition(draft.clientX, draft.clientY) : null
  const pinPos = activePin ? clampPopoverPosition(activePin.pos.left, activePin.pos.top) : null
  const draftStyleChips = draft ? formatUiStylesPreview(draft.anchor.computedStyles).slice(0, 6) : []

  return createPortal(
    <>
      {/* 1. Compact floating status bar */}
      <div className="ui-ann-status-host" {...IGNORE_PROPS}>
        <div
          className="ui-ann-status-bar"
          role="status"
          aria-live="polite"
          data-testid="ui-annotator-status-bar"
          {...IGNORE_PROPS}
        >
          <span className="ui-ann-status-dot" aria-hidden />
          <span className="ui-ann-status-text">{t('annotator.statusHint')}</span>
          <span className="ui-ann-status-sep" aria-hidden />
          <button
            type="button"
            className="ui-ann-status-btn"
            data-testid="ui-annotator-open-all"
            onClick={() => {
              clearDraft()
              setUiAnnotatorActive(false)
              openAllCommentsWorkbench()
            }}
          >
            {t('annotator.viewAll')}
          </button>
          <button
            type="button"
            className="ui-ann-status-btn is-primary"
            data-testid="ui-annotator-exit"
            onClick={() => {
              clearDraft()
              setUiAnnotatorActive(false)
            }}
          >
            <XMarkIcon className="size-3.5" aria-hidden />
            {t('annotator.exit')}
          </button>
        </div>
      </div>

      {/* 2. Hover highlight box */}
      {hoverTarget && !draft ? (
        <div
          className="ui-ann-hover-box"
          data-testid="ui-annotator-hover-box"
          style={{
            left: hoverTarget.rect.left,
            top: hoverTarget.rect.top,
            width: hoverTarget.rect.width,
            height: hoverTarget.rect.height,
          }}
          {...IGNORE_PROPS}
        >
          <div className={`ui-ann-hover-badge${hoverTarget.rect.top < 28 ? ' is-inside' : ''}`}>
            <span>{hoverTarget.label}</span>
            <span className="ui-ann-hover-size">{hoverTarget.sizeText}</span>
          </div>
        </div>
      ) : null}

      {/* 3. Open UI annotation pins on the current route */}
      {locatedPins.map(({ thread, pos, index }) => {
        if (!pos.inViewport) return null
        const isCurrent = thread.root.id === activePinId
        return (
          <button
            key={thread.root.id}
            type="button"
            className={`ui-ann-pin${isCurrent ? ' is-active' : ''}`}
            data-testid={`ui-annotator-pin-${thread.root.id}`}
            title={thread.root.title}
            aria-label={t('annotator.pinAria', { title: thread.root.title })}
            style={{ left: pos.left, top: pos.top }}
            onClick={(event) => {
              event.stopPropagation()
              clearDraft()
              setUiAnnotatorActivePin(isCurrent ? null : thread.root.id)
            }}
            {...IGNORE_PROPS}
          >
            {index}
          </button>
        )
      })}

      {/* 4. New annotation draft popover */}
      {draft && draftPos ? (
        <div
          className="ui-ann-popover"
          role="dialog"
          aria-label={t('annotator.draftTitle')}
          data-testid="ui-annotator-draft-popover"
          style={{ left: draftPos.left, top: draftPos.top }}
          onClick={(event) => event.stopPropagation()}
          onPaste={handleDraftPaste}
          {...IGNORE_PROPS}
        >
          <div className="ui-ann-pop-head">
            <div className="ui-ann-pop-head-copy">
              <h2 className="ui-ann-pop-title">{t('annotator.draftTitle')}</h2>
              <div className="ui-ann-pop-meta" title={draft.anchor.selector}>
                {draft.label} · {draft.sizeText}
              </div>
            </div>
            <button
              type="button"
              className="ui-ann-icon-btn"
              aria-label={t('settings.close')}
              onClick={clearDraft}
            >
              <XMarkIcon className="size-4" aria-hidden />
            </button>
          </div>

          <form onSubmit={(event) => void handleSubmitDraft(event)}>
            <div className="ui-ann-pop-body">
              {draftStyleChips.length ? (
                <div className="ui-ann-styles-strip">
                  {draftStyleChips.map((item) => (
                    <span key={item.key} className="ui-ann-style-chip" title={`${item.key}: ${item.value}`}>
                      {isColorStyleKey(item.key) ? (
                        <span className="ui-ann-style-swatch" style={{ background: item.value }} aria-hidden />
                      ) : null}
                      {item.key}: {item.value}
                    </span>
                  ))}
                </div>
              ) : null}

              <div className="ui-ann-field">
                <input
                  type="text"
                  className="ui-ann-input"
                  data-testid="ui-annotator-draft-title"
                  placeholder={t('annotator.titlePlaceholder')}
                  value={draftTitle}
                  onChange={(event) => setDraftTitle(event.target.value)}
                />
              </div>

              <div className="ui-ann-field">
                <textarea
                  className="ui-ann-textarea"
                  data-testid="ui-annotator-draft-body"
                  placeholder={t('annotator.bodyPlaceholder')}
                  value={draftBody}
                  autoFocus
                  onChange={(event) => {
                    setDraftBody(event.target.value)
                    if (submitError) setSubmitError('')
                  }}
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                      event.preventDefault()
                      void handleSubmitDraft()
                    }
                  }}
                />
              </div>

              <div className="ui-ann-shot-hint">
                <span>
                  {capturingShot ? t('annotator.capturingShot') : t('annotator.pasteShotHint')}
                </span>
                <button
                  type="button"
                  className="ui-ann-btn"
                  data-testid="ui-annotator-upload-shot"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <PhotoIcon className="size-3.5" aria-hidden />
                  {t('annotator.addImage')}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  hidden
                  onChange={handleFileChange}
                />
              </div>

              {draftShots.length ? (
                <div className="ui-ann-shots" data-testid="ui-annotator-draft-shots">
                  {(() => {
                    const previewItems = draftShots.map((item) => item.previewUrl).filter(Boolean)
                    return draftShots.map((shot) => (
                      <div key={shot.localId} className="ui-ann-shot-thumb">
                        {shot.previewUrl ? (
                          <button
                            type="button"
                            className="ui-ann-shot-preview-btn"
                            aria-label={t('annotator.screenshotAlt')}
                            onClick={() =>
                              setLightbox({
                                src: shot.previewUrl,
                                items: previewItems,
                                alt: shot.filename || t('annotator.screenshotAlt'),
                              })
                            }
                          >
                            <img src={shot.previewUrl} alt={shot.filename} />
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="ui-ann-shot-remove"
                          aria-label={t('annotator.removeImage')}
                          onClick={() => removeShot(shot.localId)}
                        >
                          <XMarkIcon className="size-3" aria-hidden />
                        </button>
                      </div>
                    ))
                  })()}
                </div>
              ) : null}

              {submitError ? <div className="ui-ann-error">{submitError}</div> : null}
            </div>

            <div className="ui-ann-pop-foot">
              <button type="button" className="ui-ann-btn" onClick={clearDraft}>
                {t('annotator.cancel')}
              </button>
              <button
                type="submit"
                className="ui-ann-btn is-primary"
                data-testid="ui-annotator-draft-submit"
                disabled={submitting || !draftBody.trim()}
              >
                {submitting ? t('annotator.submitting') : t('annotator.submit')}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* 5. Active pin detail / reply / resolve popover */}
      {activePin && pinPos ? (
        <div
          className="ui-ann-popover"
          role="dialog"
          aria-label={activePin.thread.root.title}
          data-testid="ui-annotator-pin-popover"
          style={{ left: pinPos.left, top: pinPos.top }}
          onClick={(event) => event.stopPropagation()}
          {...IGNORE_PROPS}
        >
          <div className="ui-ann-pop-head">
            <div className="ui-ann-pop-head-copy">
              <h2 className="ui-ann-pop-title" title={activePin.thread.root.title}>
                {activePin.thread.root.title}
              </h2>
              <div className="ui-ann-pop-meta" title={activePin.thread.root.anchor.selector}>
                {activePin.thread.root.author} · {activePin.thread.root.anchor.selector}
              </div>
            </div>
            <button
              type="button"
              className="ui-ann-icon-btn"
              aria-label={t('settings.close')}
              onClick={() => setUiAnnotatorActivePin(null)}
            >
              <XMarkIcon className="size-4" aria-hidden />
            </button>
          </div>

          <div className="ui-ann-pop-body">
            <div className="ui-ann-comment-body">{activePin.thread.root.body}</div>

            {(() => {
              const shots = listUiAnchorScreenshots(activePin.thread.root.anchor)
              if (!shots.length) return null
              return (
                <div className="ui-ann-shots" data-testid="ui-annotator-pin-shots">
                  {shots.map((url) => (
                    <button
                      key={url}
                      type="button"
                      className="ui-ann-shot-thumb ui-ann-shot-preview-btn"
                      aria-label={t('annotator.screenshotAlt')}
                      onClick={() =>
                        setLightbox({
                          src: url,
                          items: shots,
                          alt: t('annotator.screenshotAlt'),
                        })
                      }
                    >
                      <img src={url} alt={t('annotator.screenshotAlt')} />
                    </button>
                  ))}
                </div>
              )
            })()}

            {(() => {
              const styles = formatUiStylesPreview(activePin.thread.root.anchor.computedStyles).slice(0, 8)
              if (!styles.length) return null
              return (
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
              )
            })()}

            {activePin.thread.replies.length ? (
              <div className="ui-ann-replies" data-testid="ui-annotator-pin-replies">
                {activePin.thread.replies.map((reply) => (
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
            <button
              type="button"
              className="ui-ann-btn is-danger"
              data-testid="ui-annotator-delete-btn"
              onClick={() => void deleteUiComment(activePin.thread.root.id)}
            >
              <TrashIcon className="size-3.5" aria-hidden />
              {t('annotator.delete')}
            </button>
            <button
              type="button"
              className="ui-ann-btn is-primary"
              data-testid="ui-annotator-resolve-btn"
              onClick={() => void updateUiCommentStatus(activePin.thread.root.id, 'resolved')}
            >
              <CheckCircleIcon className="size-3.5" aria-hidden />
              {t('annotator.markResolved')}
            </button>
          </div>
        </div>
      ) : null}
      {lightbox ? (
        <ImageLightbox
          src={lightbox.src}
          alt={lightbox.alt}
          items={lightbox.items}
          zIndex={1300}
          testId="ui-annotator-lightbox"
          onActive={(nextSrc) => setLightbox((prev) => (prev ? { ...prev, src: nextSrc } : prev))}
          onClose={() => setLightbox(null)}
        />
      ) : null}
    </>,
    document.body,
  )
}
