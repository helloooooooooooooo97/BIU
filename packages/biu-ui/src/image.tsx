/** ReUI 图库预览模式：缩略图 + Dialog 放大（reui.io file-upload gallery / dialog zoom）。 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ImgHTMLAttributes,
  type ReactNode,
} from 'react'
import { Button } from './button.tsx'
import { cn } from './cn.ts'
import { HeadlessDialog } from './headless-dialog.tsx'
import { useT } from '@biu/public-i18n/react'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'
import { getWorkspaceEndpoint, resolveAssetUrl, subscribeWorkspaceEndpoint } from '@biu/web-client/workspace-transport'

ensureBiuUiLocales()

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

type PreviewCtx = {
  items: string[]
  register: (src: string) => () => void
  open: (src: string) => void
}

const PreviewGroupContext = createContext<PreviewCtx | null>(null)

export type ImageLightboxProps = {
  open?: boolean
  src: string
  alt?: string
  caption?: ReactNode
  items?: readonly string[]
  zoomed?: boolean
  onZoom?: () => void
  onClose: () => void
  onActive?: (src: string) => void
  onPrev?: () => void
  onNext?: () => void
  zIndex?: number
  testId?: string
  'aria-label'?: string
}

export function ImagePreviewGroup({ children }: { children?: ReactNode }) {
  const [items, setItems] = useState<string[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [zoomed, setZoomed] = useState(false)

  const ctx = useMemo<PreviewCtx>(
    () => ({
      items,
      register(src) {
        setItems((prev) => (prev.includes(src) ? prev : [...prev, src]))
        return () => setItems((prev) => prev.filter((item) => item !== src))
      },
      open(src) {
        setZoomed(false)
        setActive(src)
      },
    }),
    [items],
  )

  return (
    <PreviewGroupContext.Provider value={ctx}>
      {children}
      {active ? (
        <ImageLightbox
          src={active}
          items={items}
          zoomed={zoomed}
          onZoom={() => setZoomed((on) => !on)}
          onClose={() => {
            setActive(null)
            setZoomed(false)
          }}
          onActive={setActive}
        />
      ) : null}
    </PreviewGroupContext.Provider>
  )
}

export function ImageLightbox({
  open = true,
  src,
  alt = '',
  caption,
  items = [],
  zoomed,
  onZoom,
  onClose,
  onActive,
  onPrev,
  onNext,
  zIndex = 280,
  testId,
  'aria-label': ariaLabel,
}: ImageLightboxProps) {
  const t = useT(BIU_UI_I18N_NS)
  const workspaceEndpoint = useSyncExternalStore(subscribeWorkspaceEndpoint, getWorkspaceEndpoint, getWorkspaceEndpoint)
  const resolvedSrc = src && workspaceEndpoint ? resolveAssetUrl(src) : src
  const resolvedAriaLabel = ariaLabel ?? t('image.previewAria')
  const [internalZoomed, setInternalZoomed] = useState(false)
  const isZoomed = zoomed ?? internalZoomed
  const toggleZoom = useCallback(() => {
    if (onZoom) onZoom()
    else setInternalZoomed((on) => !on)
  }, [onZoom])

  const index = Math.max(0, items.indexOf(src))
  const canPrev = Boolean(onPrev || (items.length > 1 && onActive))
  const canNext = Boolean(onNext || (items.length > 1 && onActive))

  const goPrev = useCallback(() => {
    if (onPrev) {
      onPrev()
      return
    }
    if (items.length > 1 && onActive) {
      onActive(items[(index - 1 + items.length) % items.length]!)
    }
  }, [index, items, onActive, onPrev])

  const goNext = useCallback(() => {
    if (onNext) {
      onNext()
      return
    }
    if (items.length > 1 && onActive) {
      onActive(items[(index + 1) % items.length]!)
    }
  }, [index, items, onActive, onNext])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft' && canPrev) {
        event.preventDefault()
        goPrev()
      } else if (event.key === 'ArrowRight' && canNext) {
        event.preventDefault()
        goNext()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [canNext, canPrev, goNext, goPrev, open])

  return (
    <HeadlessDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      role="dialog"
      aria-label={resolvedAriaLabel}
      data-testid={testId}
      zIndex={zIndex}
      overlayClassName="biu-image-preview fixed inset-0 flex items-center justify-center bg-biu-overlay"
      contentClassName="relative flex max-h-full max-w-full flex-col items-center justify-center outline-none"
    >
      {canPrev ? (
        <Button
          variant="secondary"
          className="fixed left-3 top-1/2 -translate-y-1/2"
          aria-label={t('image.prevAria')}
          onClick={goPrev}
        >
          ‹
        </Button>
      ) : null}
      <img
        src={resolvedSrc}
        alt={alt}
        className={cn(
          'biu-image-preview-shot max-h-[86vh] max-w-[86vw] rounded-[var(--biu-radius-md)] border border-biu-border object-contain transition-transform',
          isZoomed ? 'scale-150 cursor-zoom-out' : 'cursor-zoom-in',
        )}
        onClick={toggleZoom}
      />
      {caption ? (
        <div className="biu-image-preview-caption mt-2 max-w-[80vw] truncate text-center text-[length:var(--biu-font-size-2)] text-biu-bg">
          {caption}
        </div>
      ) : null}
      {canNext ? (
        <Button
          variant="secondary"
          className="fixed right-3 top-1/2 -translate-y-1/2"
          aria-label={t('image.nextAria')}
          onClick={goNext}
        >
          ›
        </Button>
      ) : null}
    </HeadlessDialog>
  )
}

function ImageRoot({
  src,
  alt = '',
  className,
  width,
  height,
  loading = 'lazy',
  decoding = 'async',
  preview = true,
  fallback,
  onClick,
  ...rest
}: ImgHTMLAttributes<HTMLImageElement> & {
  preview?: boolean | { mask?: boolean }
  fallback?: ReactNode
}) {
  const t = useT(BIU_UI_I18N_NS)
  const group = useContext(PreviewGroupContext)
  const workspaceEndpoint = useSyncExternalStore(subscribeWorkspaceEndpoint, getWorkspaceEndpoint, getWorkspaceEndpoint)
  const resolvedSrc = src && workspaceEndpoint ? resolveAssetUrl(src) : src
  const imgRef = useRef<HTMLImageElement>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(resolvedSrc ? 'loading' : 'error')
  const [soloOpen, setSoloOpen] = useState(false)
  const [zoomed, setZoomed] = useState(false)
  const canPreview = preview !== false

  useIsomorphicLayoutEffect(() => {
    if (!resolvedSrc) {
      setStatus('error')
      return
    }
    const img = imgRef.current
    if (img && img.complete && img.naturalWidth > 0) {
      setStatus('ready')
      return
    }
    setStatus('loading')
  }, [resolvedSrc])

  useEffect(() => {
    if (!resolvedSrc || !group) return
    return group.register(resolvedSrc)
  }, [group, resolvedSrc])

  function openPreview() {
    if (!resolvedSrc || !canPreview) return
    if (group) group.open(resolvedSrc)
    else {
      setZoomed(false)
      setSoloOpen(true)
    }
  }

  return (
    <span
      className={cn('biu-image relative inline-flex overflow-hidden rounded-[var(--biu-radius-md)] border border-biu-border bg-biu-muted-fill', className)}
      style={{ width, height }}
    >
      {status === 'loading' ? (
        <span className="biu-image-skeleton absolute inset-0 animate-pulse bg-biu-hover" aria-hidden />
      ) : null}
      {status === 'error' ? (
        <span className="biu-image-fallback flex h-full w-full items-center justify-center text-[length:var(--biu-font-size-1)] text-biu-text-subtle">
          {fallback ?? t('image.loadError')}
        </span>
      ) : null}
      {resolvedSrc ? (
        <img
          {...rest}
          ref={imgRef}
          src={resolvedSrc}
          alt={alt}
          width={width}
          height={height}
          loading={loading}
          decoding={decoding}
          className={cn('relative h-full w-full object-cover', status === 'ready' ? 'opacity-100' : 'opacity-0')}
          onLoad={() => setStatus('ready')}
          onError={() => setStatus('error')}
          onClick={(event) => {
            onClick?.(event)
            if (!event.defaultPrevented) openPreview()
          }}
        />
      ) : null}
      {soloOpen && resolvedSrc ? (
        <ImageLightbox
          src={resolvedSrc}
          items={[resolvedSrc]}
          zoomed={zoomed}
          onZoom={() => setZoomed((on) => !on)}
          onClose={() => setSoloOpen(false)}
          onActive={() => undefined}
        />
      ) : null}
    </span>
  )
}

export const Image = Object.assign(ImageRoot, { PreviewGroup: ImagePreviewGroup, Lightbox: ImageLightbox })
