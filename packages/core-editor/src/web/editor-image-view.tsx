import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { ImageLightbox } from '@biu/biu-ui'
import { useT } from '@biu/public-i18n/react'
import {
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  Bars3BottomLeftIcon,
  Bars3BottomRightIcon,
  Bars3CenterLeftIcon,
  ViewfinderCircleIcon,
} from '@heroicons/react/24/outline'
import type { NodeViewProps } from '@tiptap/react'
import { NodeViewWrapper } from '@tiptap/react'
import { clampImageWidth, pageImageAlign, type PageImageAlign } from './editor-image-attrs.ts'
import { EDITOR_I18N_NS } from './locales/index.ts'

function hold(event: MouseEvent) {
  event.preventDefault()
}

function AlignBtn({
  value,
  current,
  label,
  Icon,
  onPick,
}: {
  value: PageImageAlign
  current: PageImageAlign
  label: string
  Icon: typeof Bars3BottomLeftIcon
  onPick: (next: PageImageAlign) => void
}) {
  return (
    <button
      type="button"
      className={`page-slide-icon${current === value ? ' is-on' : ''}`}
      title={label}
      aria-label={label}
      aria-pressed={current === value}
      onMouseDown={hold}
      onClick={() => onPick(value)}
    >
      <Icon aria-hidden className="page-slide-ico" />
    </button>
  )
}

function measureImageHostWidth(editor: NodeViewProps['editor']): number {
  try {
    const dom = editor.view.dom
    const host = dom.closest('.page-editor') ?? dom
    if (host instanceof HTMLElement && host.clientWidth > 0) return host.clientWidth
  } catch {
    /* fallback when view is unavailable */
  }
  return 720
}

export function PageImageView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const t = useT(EDITOR_I18N_NS)
  const src = String(node.attrs.src ?? '')
  const alt = String(node.attrs.alt ?? '')
  const align = pageImageAlign(node.attrs.align)
  const width = clampImageWidth(node.attrs.width)
  const writable = editor.isEditable
  const [zoom, setZoom] = useState(false)
  const [bust, setBust] = useState(0)
  const [dragWidth, setDragWidth] = useState<number | null>(null)
  const displayWidth = dragWidth ?? width
  const frameRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const cleanupResizeRef = useRef<(() => void) | null>(null)
  const reloadTimerRef = useRef<number | null>(null)
  const shown = bust && src ? `${src}${src.includes('?') ? '&' : '?'}reload=${bust}` : src

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cleanupResizeRef.current?.()
      cleanupResizeRef.current = null
      if (reloadTimerRef.current != null) {
        window.clearTimeout(reloadTimerRef.current)
        reloadTimerRef.current = null
      }
    }
  }, [])

  const startResize = (event: MouseEvent<HTMLSpanElement>) => {
    if (!writable || editor.isDestroyed) return
    event.preventDefault()
    event.stopPropagation()
    cleanupResizeRef.current?.()
    const startX = event.clientX
    const startW = frameRef.current?.getBoundingClientRect().width ?? width ?? 240
    const hostWidth = measureImageHostWidth(editor)
    const max = Math.max(120, hostWidth)
    let latestWidth: number | null = null
    let rafId: number | null = null
    let cancelled = false
    const move = (next: PointerEvent) => {
      if (cancelled) return
      const raw = startW + (next.clientX - startX) * (align === 'right' ? -1 : 1)
      latestWidth = Math.min(max, clampImageWidth(raw) ?? 80)
      if (rafId != null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        if (cancelled || !mountedRef.current || editor.isDestroyed) return
        if (latestWidth != null) setDragWidth(latestWidth)
      })
    }
    const cleanup = () => {
      cancelled = true
      if (rafId != null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      if (cleanupResizeRef.current === cleanup) cleanupResizeRef.current = null
    }
    const finish = () => {
      const wasCancelled = cancelled
      cleanup()
      if (wasCancelled || !mountedRef.current || editor.isDestroyed) return
      setDragWidth(null)
      if (latestWidth != null && latestWidth !== width && !editor.isDestroyed) {
        updateAttributes({ width: latestWidth })
      }
    }
    cleanupResizeRef.current = cleanup
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }

  const lightbox =
    zoom && src ? (
      <ImageLightbox
        open
        src={src}
        alt={alt}
        aria-label={alt || t('image.label')}
        testId="page-image-lightbox"
        onClose={() => setZoom(false)}
      />
    ) : null

  return (
    <NodeViewWrapper
      className={`page-image${selected ? ' is-selected' : ''}${zoom ? ' is-zoom' : ''}`}
      data-align={align}
      contentEditable={false}
    >
      <div className="page-image-shell" style={displayWidth ? { width: displayWidth } : undefined}>
        <div className="page-slide-bar" data-biu-ignore contentEditable={false}>
          {writable ? (
            <>
              <AlignBtn
                value="left"
                current={align}
                label={t('image.alignLeft')}
                Icon={Bars3BottomLeftIcon}
                onPick={(next) => updateAttributes({ align: next })}
              />
              <AlignBtn
                value="center"
                current={align}
                label={t('image.alignCenter')}
                Icon={Bars3CenterLeftIcon}
                onPick={(next) => updateAttributes({ align: next })}
              />
              <AlignBtn
                value="right"
                current={align}
                label={t('image.alignRight')}
                Icon={Bars3BottomRightIcon}
                onPick={(next) => updateAttributes({ align: next })}
              />
              {width ? (
                <button
                  type="button"
                  className="page-slide-icon"
                  title={t('image.resetWidth')}
                  aria-label={t('image.resetWidth')}
                  onMouseDown={hold}
                  onClick={() => updateAttributes({ width: null })}
                >
                  <ViewfinderCircleIcon aria-hidden className="page-slide-ico" />
                </button>
              ) : null}
            </>
          ) : null}
          <button
            type="button"
            className="page-slide-icon"
            title={zoom ? t('image.exitZoom') : t('image.zoom')}
            aria-label={zoom ? t('image.exitZoom') : t('image.zoom')}
            onMouseDown={hold}
            onClick={() => src && setZoom((on) => !on)}
          >
            {zoom ? (
              <ArrowsPointingInIcon aria-hidden className="page-slide-ico" />
            ) : (
              <ArrowsPointingOutIcon aria-hidden className="page-slide-ico" />
            )}
          </button>
        </div>
        <div ref={frameRef} className="page-image-frame">
          {src ? (
            <img
              src={shown}
              alt={alt}
              draggable={false}
              onError={() => {
                if (!src || bust) return
                if (reloadTimerRef.current != null) window.clearTimeout(reloadTimerRef.current)
                reloadTimerRef.current = window.setTimeout(() => {
                  reloadTimerRef.current = null
                  if (mountedRef.current) setBust(Date.now())
                }, 80)
              }}
              onDoubleClick={(event) => {
                event.preventDefault()
                if (src) setZoom(true)
              }}
            />
          ) : (
            <div className="page-image-empty">{t('image.label')}</div>
          )}
          {writable ? <span className="page-image-resize" onMouseDown={startResize} /> : null}
        </div>
        <input
          className="page-image-caption"
          value={alt}
          readOnly={!writable}
          placeholder={t('image.captionPlaceholder')}
          aria-label={t('image.captionPlaceholder')}
          onChange={(event) => updateAttributes({ alt: event.target.value })}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              ;(event.target as HTMLInputElement).blur()
            }
          }}
        />
      </div>
      {lightbox}
    </NodeViewWrapper>
  )
}
