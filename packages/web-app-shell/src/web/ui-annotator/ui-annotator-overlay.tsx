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
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import {
  FSDB_CHANGE_EVENT,
  extractUiRoutePath,
  formatUiStylesPreview,
  normalizeUiRoute,
  type UiElementCommentAnchor,
} from '@biu/type-file-system'
import {
  ExclamationTriangleIcon,
  EyeIcon,
  EyeSlashIcon,
  PhotoIcon,
  ViewfinderCircleIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import {
  ANNOTATOR_IGNORE_ATTR,
  captureUiElementAnchor,
  computeUiPinPosition,
  describeUiAnchorTarget,
  extractElementHoverLabel,
  isAnnotatorIgnoredElement,
  isPersistentShellElement,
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
  isUiCommentOnRoute,
  loadUiCommentsForRoute,
  replyUiComment,
  setUiAnnotatorActive,
  setUiAnnotatorActivePin,
  setUiAnnotatorPinsVisible,
  setUiAnnotatorStatusFilter,
  toggleUiAnnotatorActive,
  toggleUiAnnotatorPinsVisible,
  updateUiCommentStatus,
  useUiAnnotatorState,
  type UiCommentStatusFilter,
  type UiCommentThread,
} from './store.ts'
import { UiPinPopover } from './pin-popover.tsx'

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

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)
}

function isEditableOrTerminalTarget(target: EventTarget | null): boolean {
  const selector = '.xterm, input, textarea, select, [contenteditable=""], [contenteditable="true"]'
  if (target instanceof Element && target.closest(selector)) return true
  const active = typeof document !== 'undefined' ? document.activeElement : null
  if (active instanceof Element && active.closest(selector)) return true
  return false
}

export function isAnnotatorToggleShortcut(event: KeyboardEvent): boolean {
  if (event.repeat || event.isComposing) return false
  if (event.shiftKey || event.altKey) return false
  const isKeyM = event.code === 'KeyM' || event.key.toLowerCase() === 'm'
  if (!isKeyM) return false
  if (event.metaKey && !event.ctrlKey) return true
  if (event.ctrlKey && !event.metaKey && !isMacPlatform()) {
    return !isEditableOrTerminalTarget(event.target)
  }
  return false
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

export function openCommentDetailWorkbench(recordId: string) {
  emitAppEvent('biu:inspector-reveal', { collection: '/comments', recordId, unique: true })
}

export function GlobalUiAnnotatorOverlay() {
  const t = useT('shell')
  const location = useLocation()
  const { active, pinsVisible, statusFilter, items, activePinId } = useUiAnnotatorState()
  const overlayVisible = active || pinsVisible

  const [hoverTarget, setHoverTarget] = useState<HoverTarget | null>(null)
  const [draft, setDraft] = useState<DraftState | null>(null)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftBody, setDraftBody] = useState('')
  const [draftShots, setDraftShots] = useState<PendingShot[]>([])
  const [capturingShot, setCapturingShot] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [layoutTick, setLayoutTick] = useState(0)
  const [orphanPanelOpen, setOrphanPanelOpen] = useState(false)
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

  // Allow toolbar /comments "新建" (or any shell caller) to launch global UI annotator mode.
  useEffect(() => onAppEvent('biu:start-ui-annotator', () => {
    setUiAnnotatorActive(true)
  }), [])

  // Global shortcut: ⌘M (Ctrl+M off macOS, outside inputs/terminals) toggles annotator mode; Esc steps back/exits when visible.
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
      if (!overlayVisible || event.key !== 'Escape') return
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
      if (orphanPanelOpen) {
        event.preventDefault()
        setOrphanPanelOpen(false)
        return
      }
      event.preventDefault()
      if (active) {
        setUiAnnotatorActive(false)
      } else {
        setUiAnnotatorPinsVisible(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [active, activePinId, clearDraft, draft, lightbox, orphanPanelOpen, overlayVisible])

  // Clear local transient UI when deactivated or route changes, and load comments when visible.
  useEffect(() => {
    setLightbox(null)
    setOrphanPanelOpen(false)
    if (!overlayVisible) {
      clearDraft()
      setHoverTarget(null)
      return
    }
    clearDraft()
    setHoverTarget(null)
    const controller = new AbortController()
    void loadUiCommentsForRoute(currentRoutePath, { signal: controller.signal })
    return () => controller.abort()
  }, [clearDraft, currentRoutePath, overlayVisible])

  // Keep pins in sync with /comments mutations while overlay is visible.
  useEffect(() => {
    if (!overlayVisible) return
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string }>).detail
      const changed = String(detail?.path ?? '')
      if (!changed || changed === '/comments' || changed.startsWith('/comments/')) {
        void loadUiCommentsForRoute(currentRoutePath, { fresh: true })
      }
    }
    window.addEventListener(FSDB_CHANGE_EVENT, onChange)
    return () => window.removeEventListener(FSDB_CHANGE_EVENT, onChange)
  }, [currentRoutePath, overlayVisible])

  // Pointer sampling & element click interception (active annotating mode only).
  useEffect(() => {
    if (!active) {
      setHoverTarget(null)
      return
    }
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

  const allUiThreads = useMemo(
    () =>
      groupUiCommentThreads(items).filter((thread) => thread.root.anchor.kind === 'ui-element'),
    [items],
  )

  // Recompute pin coordinates on scroll/resize/DOM mutations when overlay is visible.
  useEffect(() => {
    if (!overlayVisible) return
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
  }, [allUiThreads.length, overlayVisible])

  const { locatedPins, orphanThreads, statusCounts } = useMemo(() => {
    void layoutTick
    if (!overlayVisible) {
      return {
        locatedPins: [] as LocatedPin[],
        orphanThreads: [] as UiCommentThread[],
        statusCounts: { open: 0, resolved: 0, all: 0 },
      }
    }

    const relevant: Array<{ thread: UiCommentThread; el: HTMLElement | null; onRoute: boolean }> = []
    let open = 0
    let resolved = 0

    for (const thread of allUiThreads) {
      const onRoute = isUiCommentOnRoute(thread.root, currentRoutePath)
      const el = locateUiAnchorElement(thread.root.anchor)
      const isPersistent = Boolean(el && isPersistentShellElement(el))
      if (!onRoute && !isPersistent) continue
      relevant.push({ thread, el, onRoute })
      if (thread.root.status === 'resolved') resolved += 1
      else open += 1
    }

    const located: LocatedPin[] = []
    const orphans: UiCommentThread[] = []
    let pinIndex = 0
    for (const entry of relevant) {
      if (statusFilter !== 'all' && entry.thread.root.status !== statusFilter) continue
      if (entry.el) {
        pinIndex += 1
        located.push({
          thread: entry.thread,
          pos: computeUiPinPosition(entry.el, entry.thread.root.anchor),
          index: pinIndex,
        })
      } else if (entry.onRoute) {
        orphans.push(entry.thread)
      }
    }

    return {
      locatedPins: located,
      orphanThreads: orphans,
      statusCounts: { open, resolved, all: open + resolved },
    }
  }, [allUiThreads, currentRoutePath, layoutTick, overlayVisible, statusFilter])

  useEffect(() => {
    if (orphanThreads.length === 0 && orphanPanelOpen) {
      setOrphanPanelOpen(false)
    }
  }, [orphanPanelOpen, orphanThreads.length])

  const activeLocated = useMemo(
    () => locatedPins.find((item) => item.thread.root.id === activePinId) ?? null,
    [activePinId, locatedPins],
  )

  const activeOrphan = useMemo(
    () => (activeLocated ? null : orphanThreads.find((item) => item.root.id === activePinId) ?? null),
    [activeLocated, activePinId, orphanThreads],
  )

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

  // Zero-interference rule: render nothing at all when both annotating and pins are OFF.
  if (!overlayVisible || typeof document === 'undefined') return null

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const draftPos = draft ? clampPopoverPosition(draft.clientX, draft.clientY) : null
  const activeThread = activeLocated?.thread ?? activeOrphan ?? null
  const pinPos = activeLocated
    ? clampPopoverPosition(activeLocated.pos.left, activeLocated.pos.top)
    : activeOrphan
      ? { left: Math.max(12, vw - POPOVER_W - 20), top: Math.max(58, vh - POPOVER_H - 64) }
      : null
  const draftStyleChips = draft ? formatUiStylesPreview(draft.anchor.computedStyles).slice(0, 6) : []

  const filterOptions: Array<{ key: UiCommentStatusFilter; label: string; count: number }> = [
    { key: 'open', label: t('annotator.filterOpen'), count: statusCounts.open },
    { key: 'resolved', label: t('annotator.filterResolved'), count: statusCounts.resolved },
    { key: 'all', label: t('annotator.filterAll'), count: statusCounts.all },
  ]

  return createPortal(
    <>
      {/* 1. Compact floating status & filter bar */}
      <div className="ui-ann-status-host" {...IGNORE_PROPS}>
        <div
          className="ui-ann-status-bar"
          role="status"
          aria-live="polite"
          data-testid="ui-annotator-status-bar"
          {...IGNORE_PROPS}
        >
          <span className={`ui-ann-status-dot${active ? '' : ' is-pins'}`} aria-hidden />
          <span className="ui-ann-status-text">
            {active ? t('annotator.statusHint') : t('annotator.pinsModeHint')}
          </span>
          <span className="ui-ann-status-sep" aria-hidden />

          <div
            className="ui-ann-filter-group"
            role="group"
            aria-label={t('annotator.filterAria')}
            data-testid="ui-annotator-status-filter"
          >
            {filterOptions.map((opt) => (
              <button
                key={opt.key}
                type="button"
                className={`ui-ann-filter-btn${statusFilter === opt.key ? ' is-active' : ''}`}
                data-testid={`ui-annotator-filter-${opt.key}`}
                aria-pressed={statusFilter === opt.key}
                onClick={() => setUiAnnotatorStatusFilter(opt.key)}
              >
                <span>{opt.label}</span>
                <span className="ui-ann-filter-count">{opt.count}</span>
              </button>
            ))}
          </div>

          <span className="ui-ann-status-sep" aria-hidden />

          {active ? (
            <button
              type="button"
              className="ui-ann-status-btn"
              data-testid="ui-annotator-toggle-pins"
              aria-pressed={pinsVisible}
              onClick={toggleUiAnnotatorPinsVisible}
            >
              {pinsVisible ? (
                <>
                  <EyeSlashIcon className="size-3.5" aria-hidden />
                  {t('annotator.hidePins')}
                </>
              ) : (
                <>
                  <EyeIcon className="size-3.5" aria-hidden />
                  {t('annotator.showPins')}
                </>
              )}
            </button>
          ) : (
            <button
              type="button"
              className="ui-ann-status-btn"
              data-testid="ui-annotator-enter-annotate"
              onClick={() => setUiAnnotatorActive(true)}
            >
              <ViewfinderCircleIcon className="size-3.5" aria-hidden />
              {t('annotator.startAnnotating')}
            </button>
          )}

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
              setOrphanPanelOpen(false)
              setUiAnnotatorActive(false)
              setUiAnnotatorPinsVisible(false)
            }}
          >
            <XMarkIcon className="size-3.5" aria-hidden />
            {t('annotator.exit')}
          </button>
        </div>
      </div>

      {/* 2. Hover highlight box (annotating mode only) */}
      {active && hoverTarget && !draft ? (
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

      {/* 3. UI annotation pins on the current route & persistent shell elements */}
      {pinsVisible
        ? locatedPins.map(({ thread, pos, index }) => {
            if (!pos.inViewport) return null
            const isCurrent = thread.root.id === activePinId
            const isResolved = thread.root.status === 'resolved'
            return (
              <button
                key={thread.root.id}
                type="button"
                className={`ui-ann-pin${isResolved ? ' is-resolved' : ' is-open'}${isCurrent ? ' is-active' : ''}`}
                data-testid={`ui-annotator-pin-${thread.root.id}`}
                data-status={thread.root.status}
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
          })
        : null}

      {/* 4. New annotation draft popover */}
      {active && draft && draftPos ? (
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

      {/* 5. Active pin detail / reply / resolve-reopen popover */}
      {pinsVisible && activeThread && pinPos ? (
        <UiPinPopover
          thread={activeThread}
          left={pinPos.left}
          top={pinPos.top}
          onClose={() => setUiAnnotatorActivePin(null)}
          onToggleStatus={async (id, nextStatus) => {
            await updateUiCommentStatus(id, nextStatus)
          }}
          onReply={async (body) => {
            const created = await replyUiComment(activeThread.root, body)
            return Boolean(created)
          }}
          onDelete={async (id) => {
            await deleteUiComment(id)
          }}
          onOpenDetail={(id) => {
            setUiAnnotatorActivePin(null)
            openCommentDetailWorkbench(id)
          }}
          onOpenLightbox={(src, list, alt) => setLightbox({ src, items: list, alt })}
        />
      ) : null}

      {/* 6. Unlocated / orphaned pins fallback pill & expandable list */}
      {pinsVisible && orphanThreads.length > 0 ? (
        <div className="ui-ann-orphan-host" {...IGNORE_PROPS}>
          {orphanPanelOpen ? (
            <div
              className="ui-ann-orphan-panel"
              role="region"
              aria-label={t('annotator.orphanPanelTitle', { count: orphanThreads.length })}
              data-testid="ui-annotator-orphan-panel"
            >
              <div className="ui-ann-orphan-head">
                <div className="ui-ann-orphan-head-copy">
                  <div className="ui-ann-orphan-title">
                    {t('annotator.orphanPanelTitle', { count: orphanThreads.length })}
                  </div>
                  <div className="ui-ann-orphan-hint">{t('annotator.orphanPanelHint')}</div>
                </div>
                <button
                  type="button"
                  className="ui-ann-icon-btn"
                  aria-label={t('settings.close')}
                  onClick={() => setOrphanPanelOpen(false)}
                >
                  <XMarkIcon className="size-3.5" aria-hidden />
                </button>
              </div>
              <div className="ui-ann-orphan-list">
                {orphanThreads.map((thread) => {
                  const isCurrent = thread.root.id === activePinId
                  const isResolved = thread.root.status === 'resolved'
                  return (
                    <button
                      key={thread.root.id}
                      type="button"
                      className={`ui-ann-orphan-item${isCurrent ? ' is-active' : ''}`}
                      data-testid={`ui-annotator-orphan-item-${thread.root.id}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        clearDraft()
                        setUiAnnotatorActivePin(isCurrent ? null : thread.root.id)
                      }}
                    >
                      <span
                        className={`ui-ann-orphan-dot${isResolved ? ' is-resolved' : ' is-open'}`}
                        aria-hidden
                      />
                      <span className="ui-ann-orphan-item-copy">
                        <span className="ui-ann-orphan-item-title">{thread.root.title}</span>
                        <span className="ui-ann-orphan-item-meta">
                          {describeUiAnchorTarget(thread.root.anchor)}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
          <button
            type="button"
            className="ui-ann-orphan-pill"
            data-testid="ui-annotator-orphan-pill"
            aria-expanded={orphanPanelOpen}
            onClick={(event) => {
              event.stopPropagation()
              setOrphanPanelOpen((open) => !open)
            }}
          >
            <ExclamationTriangleIcon className="size-3.5" aria-hidden />
            <span>{t('annotator.orphanPill', { count: orphanThreads.length })}</span>
          </button>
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
