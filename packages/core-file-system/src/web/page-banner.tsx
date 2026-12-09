import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { ArrowsUpDownIcon, PhotoIcon, SparklesIcon, Square2StackIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import { apiFetch } from '@biu/web-client/api-client'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import {
  BANNER_STYLE_IDS,
  BANNER_STYLE_LABEL,
  findBannerPreset,
  presetsByStyle,
  searchCuratedPhotoPresets,
  type BannerPreset,
  type BannerStyleId,
} from '../banner-presets.ts'
import {
  bannerSrcDoc,
  clampBannerPositionY,
  isSafeBannerImageUrl,
  parsePageBanner,
  type BannerGalleryItem,
  type PageBanner as BannerValue,
  type PageBannerKind,
} from '../page-banner.ts'
import { readJson } from './db-client.ts'
import { FS_NAMESPACE, fsT } from './locales/index.ts'

async function runBannerWithFinally(task: () => Promise<void>, onFinally: () => void) {
  try {
    await task()
  } finally {
    onFinally()
  }
}

type GalleryTab = 'gallery' | 'stock' | 'upload' | 'link'

type StockSearchItem = {
  id: string
  title: string
  url: string
  thumbUrl: string
  credit?: string
  fallbackBg?: string
  source?: 'unsplash' | 'wikimedia' | 'openverse' | 'curated'
}

const STOCK_QUICK_TAG_IDS = [
  'featured',
  'minimal',
  'mountain',
  'architecture',
  'ocean',
  'forest',
  'stars',
  'sunset',
  'abstract',
  'city',
] as const
const MAX_BANNER_UPLOAD_BYTES = 12 * 1024 * 1024

function askNewBanner(opts: {
  path?: string
  title?: string
  kind: 'html' | 'htmlframe'
  style?: BannerStyleId
}) {
  const styleName = opts.style ? fsT(`banner.style.${opts.style}`) : ''
  const kindName = opts.kind === 'htmlframe' ? fsT('banner.kind.dynamic') : fsT('banner.kind.static')
  const scriptSuffix = opts.kind === 'htmlframe' ? fsT('banner.ai.scriptSuffix') : ''
  const path = opts.path?.trim()
  const bannerSpec = `banner:{kind:"${opts.kind}",html}`
  const draft = path
    ? fsT('banner.ai.newWithPath', {
        target: opts.title || path,
        style: styleName,
        kind: kindName,
        path,
        bannerSpec,
        scriptSuffix,
      })
    : fsT('banner.ai.newGeneric', { style: styleName, kind: kindName })
  void import('@biu/core-pick/web').then((mod) => {
    mod.getPick()?.attach(
      path
        ? [
            {
              kind: 'html',
              id: `banner:${path}`,
              action: 'banner',
              path,
              label:
                fsT('banner.ai.attachLabel', { style: styleName, kind: kindName }).trim() ||
                fsT('banner.ai.attachFallback'),
              title: opts.title,
              route: typeof window === 'undefined' ? '' : window.location.pathname,
            },
          ]
        : [],
      { text: draft },
    )
  })
}

function askRemixBanner(opts: {
  path?: string
  title?: string
  kind: 'html' | 'htmlframe'
  style?: string
  name: string
  html: string
}) {
  const styleName = opts.style && opts.style in BANNER_STYLE_LABEL ? fsT(`banner.style.${opts.style}`) : ''
  const kindName = opts.kind === 'htmlframe' ? fsT('banner.kind.dynamic') : fsT('banner.kind.static')
  const scriptSuffix = opts.kind === 'htmlframe' ? fsT('banner.ai.scriptSuffix') : ''
  const path = opts.path?.trim()
  const bannerSpec = `banner:{kind:"${opts.kind}",html}`
  const draft = path
    ? fsT('banner.ai.remixWithPath', {
        name: opts.name,
        target: opts.title || path,
        style: styleName,
        kind: kindName,
        path,
        bannerSpec,
        scriptSuffix,
      })
    : fsT('banner.ai.remixGeneric', { name: opts.name, style: styleName, kind: kindName })
  void import('@biu/core-pick/web').then((mod) => {
    mod.getPick()?.attach(
      [
        {
          kind: 'html',
          id: `banner-remix:${opts.name}`,
          action: 'banner',
          ...(path ? { path } : {}),
          label: fsT('banner.ai.remixAttachLabel', { name: opts.name }),
          title: opts.title || opts.name,
          text: opts.html,
          route: typeof window === 'undefined' ? '' : window.location.pathname,
        },
      ],
      { text: draft },
    )
  })
}

function sanitizeBannerFileName(file: File): string {
  const mime = (file.type || '').toLowerCase()
  const extFromName = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')).toLowerCase() : ''
  const ext =
    ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(extFromName)
      ? extFromName
      : mime === 'image/jpeg'
        ? '.jpg'
        : mime === 'image/webp'
          ? '.webp'
          : mime === 'image/gif'
            ? '.gif'
            : mime === 'image/svg+xml'
              ? '.svg'
              : '.png'
  return `cover-${Date.now().toString(36)}${ext}`
}

async function fileToBannerDataUrl(file: File, maxWidth = 1600): Promise<string> {
  if (file.type === 'image/svg+xml' || typeof createImageBitmap !== 'function') {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result ?? ''))
      reader.onerror = () => reject(new Error(fsT('banner.upload.readFailed')))
      reader.readAsDataURL(file)
    })
  }
  try {
    const bmp = await createImageBitmap(file)
    const scale = Math.min(1, maxWidth / Math.max(bmp.width || 1, 1))
    const w = Math.max(1, Math.round(bmp.width * scale))
    const h = Math.max(1, Math.round(bmp.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('canvas unavailable')
    ctx.drawImage(bmp, 0, 0, w, h)
    bmp.close()
    const webp = canvas.toDataURL('image/webp', 0.86)
    return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.86)
  } catch {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result ?? ''))
      reader.onerror = () => reject(new Error(fsT('banner.upload.readFailed')))
      reader.readAsDataURL(file)
    })
  }
}

async function uploadBannerImage(file: File, path?: string): Promise<string> {
  if (path) {
    const name = sanitizeBannerFileName(file)
    const endpoint = `/api/db/file/hash/${encodeURIComponent(name)}?path=${encodeURIComponent(path)}`
    try {
      const res = await apiFetch(endpoint, {
        method: 'PUT',
        headers: { 'content-type': file.type || 'application/octet-stream' },
        body: file,
      })
      if (res.ok) {
        const body = (await res.json()) as { href?: string; name?: string }
        if (body.href) return body.href
        if (body.name) return `/api/db/file/${encodeURIComponent(body.name)}`
      }
    } catch {
      // Fall back to resized inline data URL when asset upload endpoint is unavailable.
    }
  }
  return fileToBannerDataUrl(file)
}

function presetToBannerValue(preset: BannerPreset): BannerValue {
  if (preset.kind === 'image') {
    return {
      kind: 'image',
      url: preset.url ?? '',
      positionY: preset.positionY ?? 50,
      ...(preset.credit ? { credit: preset.credit } : {}),
      ...(preset.fallbackBg ? { fallbackBg: preset.fallbackBg } : {}),
    }
  }
  return { kind: preset.kind, html: preset.html ?? '' }
}

function galleryItemToBannerValue(item: BannerGalleryItem): BannerValue | null {
  if (item.kind === 'image' && item.url) {
    return {
      kind: 'image',
      url: item.url,
      positionY: item.positionY ?? 50,
      ...(item.credit ? { credit: item.credit } : {}),
      ...(item.fallbackBg ? { fallbackBg: item.fallbackBg } : {}),
    }
  }
  if ((item.kind === 'html' || item.kind === 'htmlframe') && item.html) {
    return { kind: item.kind, html: item.html }
  }
  return null
}

function BannerRemixBtn({
  kind,
  html,
  name,
  style,
  path,
  title,
}: {
  kind: 'html' | 'htmlframe'
  html: string
  name: string
  style?: string
  path?: string
  title?: string
}) {
  const t = useT(FS_NAMESPACE)
  return (
    <button
      type="button"
      className="fsdb-banner-remix"
      data-testid="fsdb-banner-remix"
      aria-label={t('banner.remix.label')}
      title={t('banner.remix.title')}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        askRemixBanner({ path, title, kind, style, name, html })
      }}
    >
      <Square2StackIcon aria-hidden className="size-[12px]" />
      {t('banner.remix.label')}
    </button>
  )
}

export function PageBanner({
  value,
  writable,
  path,
  title,
  onChange,
}: {
  value: unknown
  writable?: boolean
  path?: string
  title?: string
  onChange?: (next: BannerValue | null) => void
}) {
  const t = useT(FS_NAMESPACE)
  const banner = parsePageBanner(value)
  const story = banner ? findBannerPreset(banner) : null
  const [imgBroken, setImgBroken] = useState(false)
  const [repositioning, setRepositioning] = useState(false)
  const [draftPosY, setDraftPosY] = useState(50)
  const dragStateRef = useRef<{ pointerId: number; startY: number; startPosY: number } | null>(null)

  const bannerUrl = banner?.kind === 'image' ? banner.url : ''
  const bannerPosY = banner?.kind === 'image' ? clampBannerPositionY(banner.positionY, 50) : 50

  useEffect(() => {
    setImgBroken(false)
    setRepositioning(false)
    setDraftPosY(bannerPosY)
  }, [bannerUrl, bannerPosY])

  if (!banner && !writable) return null

  const activePosY = repositioning ? draftPosY : bannerPosY

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!repositioning) return
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragStateRef.current = { pointerId: event.pointerId, startY: event.clientY, startPosY: draftPosY }
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!repositioning || !dragStateRef.current) return
    const deltaY = event.clientY - dragStateRef.current.startY
    setDraftPosY(clampBannerPositionY(dragStateRef.current.startPosY - deltaY * 0.45, 50))
  }

  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragStateRef.current) return
    if (event.currentTarget.hasPointerCapture?.(dragStateRef.current.pointerId)) {
      event.currentTarget.releasePointerCapture?.(dragStateRef.current.pointerId)
    }
    dragStateRef.current = null
  }

  const saveReposition = () => {
    if (banner?.kind === 'image' && onChange) {
      onChange({ ...banner, positionY: clampBannerPositionY(draftPosY, 50) })
    }
    setRepositioning(false)
  }

  const cancelReposition = () => {
    setDraftPosY(bannerPosY)
    setRepositioning(false)
  }

  return (
    <div
      className={`fsdb-page-banner${banner ? '' : ' is-empty'}${repositioning ? ' is-repositioning' : ''}`}
      data-testid="fsdb-page-banner"
      data-kind={banner?.kind ?? 'empty'}
    >
      {banner ? (
        banner.kind === 'image' ? (
          <div
            className="fsdb-banner-media"
            style={{ background: banner.fallbackBg || 'linear-gradient(135deg, #dbe4ee 0%, #cbd5e1 100%)' }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onPointerCancel={onPointerEnd}
          >
            {!imgBroken && (
              <img
                className="fsdb-banner-img"
                src={banner.url}
                alt={title ? t('banner.altWithTitle', { title }) : t('banner.altDefault')}
                draggable={false}
                referrerPolicy="no-referrer"
                style={{ objectPosition: `50% ${activePosY}%` }}
                onError={() => setImgBroken(true)}
              />
            )}
            <div className="fsdb-banner-scrim" aria-hidden="true" />
            {repositioning && (
              <div className="fsdb-banner-reposition-hint" data-testid="fsdb-banner-reposition-hint">
                {t('banner.reposition.hint')}
              </div>
            )}
          </div>
        ) : (
          <iframe
            title={t('banner.iframeTitle')}
            srcDoc={bannerSrcDoc(banner.html)}
            sandbox={banner.kind === 'htmlframe' ? 'allow-scripts' : ''}
            tabIndex={-1}
          />
        )
      ) : null}

      {repositioning ? (
        <div className="fsdb-banner-right is-visible">
          <div className="fsdb-banner-reposition-bar">
            <button type="button" className="fsdb-banner-ico is-primary" onClick={saveReposition}>
              {t('banner.reposition.save')}
            </button>
            <button type="button" className="fsdb-banner-ico" onClick={cancelReposition}>
              {t('banner.reposition.cancel')}
            </button>
          </div>
        </div>
      ) : (story && banner?.kind !== 'image') || (writable && onChange) ? (
        <div className="fsdb-banner-right">
          {story && banner && banner.kind !== 'image' ? (
            <div className="fsdb-banner-story" data-testid="fsdb-banner-story">
              <div className="fsdb-banner-story-head">
                <div className="fsdb-banner-story-title">{story.title}</div>
                {writable ? (
                  <BannerRemixBtn
                    kind={banner.kind}
                    html={banner.html}
                    name={story.title}
                    style={story.style}
                    path={path}
                    title={title}
                  />
                ) : null}
              </div>
              <div className="fsdb-banner-story-note">{story.note}</div>
            </div>
          ) : null}
          {writable && onChange ? (
            <BannerTitleActions
              value={value}
              writable
              path={path}
              title={title}
              onChange={onChange}
              onStartReposition={
                banner?.kind === 'image'
                  ? () => {
                      setDraftPosY(bannerPosY)
                      setRepositioning(true)
                    }
                  : undefined
              }
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function BannerTitleActions({
  value,
  writable,
  path,
  title,
  onChange,
  onStartReposition,
}: {
  value: unknown
  writable?: boolean
  path?: string
  title?: string
  onChange: (next: BannerValue | null) => void
  onStartReposition?: () => void
}) {
  const t = useT(FS_NAMESPACE)
  const banner = parsePageBanner(value)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<GalleryTab>('gallery')
  if (!writable) return null
  return (
    <div className="fsdb-banner-title-actions" data-testid="fsdb-banner-title-actions">
      <HeadlessPopover
        open={open}
        onOpenChange={setOpen}
        side="bottom"
        align="end"
        sideOffset={6}
        trigger={
          <button
            type="button"
            className="fsdb-banner-ico"
            data-testid="fsdb-banner-open"
            aria-label={banner ? t('banner.action.change') : t('banner.action.add')}
            title={banner ? t('banner.action.change') : t('banner.action.addTitle')}
          >
            <PhotoIcon aria-hidden className="size-[14px]" />
            {banner ? t('banner.action.change') : t('banner.action.add')}
          </button>
        }
      >
        <div className="fsdb-banner-pop" role="dialog" aria-label={t('banner.gallery.dialogAria')} data-testid="fsdb-banner-gallery">
          <BannerGallery
            tab={tab}
            onTab={setTab}
            current={banner}
            path={path}
            title={title}
            onPick={(next) => {
              onChange(next)
              setOpen(false)
            }}
            onRemove={() => {
              onChange(null)
              setOpen(false)
            }}
          />
        </div>
      </HeadlessPopover>
      {banner?.kind === 'image' && onStartReposition ? (
        <button
          type="button"
          className="fsdb-banner-ico"
          data-testid="fsdb-banner-reposition"
          aria-label={t('banner.reposition.aria')}
          title={t('banner.reposition.title')}
          onClick={onStartReposition}
        >
          <ArrowsUpDownIcon aria-hidden className="size-[13px]" />
          {t('banner.reposition.button')}
        </button>
      ) : null}
    </div>
  )
}

function BannerGallery({
  tab,
  onTab,
  current,
  path,
  title,
  onPick,
  onRemove,
}: {
  tab: GalleryTab
  onTab: (next: GalleryTab) => void
  current: BannerValue | null
  path?: string
  title?: string
  onPick: (next: BannerValue) => void
  onRemove: () => void
}) {
  const t = useT(FS_NAMESPACE)
  const [mine, setMine] = useState<BannerGalleryItem[]>([])
  const [mineTick, setMineTick] = useState(0)
  const [stockQuery, setStockQuery] = useState('')
  const [stockItems, setStockItems] = useState<StockSearchItem[]>(() =>
    searchCuratedPhotoPresets('').map((p) => ({
      id: p.id,
      title: p.title,
      url: p.url ?? '',
      thumbUrl: p.thumbUrl ?? p.url ?? '',
      credit: p.credit,
      fallbackBg: p.fallbackBg,
      source: 'curated',
    })),
  )
  const [stockSource, setStockSource] = useState<'unsplash' | 'wikimedia' | 'openverse' | 'curated'>('curated')
  const [stockLoading, setStockLoading] = useState(false)

  const [linkUrl, setLinkUrl] = useState(current?.kind === 'image' ? current.url : '')
  const [linkError, setLinkError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const [dragging, setDragging] = useState(false)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const hideTip = useRef(0)
  const [tip, setTip] = useState<{
    title: string
    note: string
    x: number
    y: number
    kind: PageBannerKind
    html?: string
    style?: string
  } | null>(null)

  const keepTip = () => {
    window.clearTimeout(hideTip.current)
  }
  const scheduleHideTip = () => {
    window.clearTimeout(hideTip.current)
    hideTip.current = window.setTimeout(() => setTip(null), 160)
  }

  useEffect(() => {
    if (tab !== 'gallery') return
    let cancelled = false
    void readJson<{ items?: BannerGalleryItem[] }>('/api/db/banner-gallery')
      .then((data) => {
        if (!cancelled) setMine(Array.isArray(data.items) ? data.items : [])
      })
      .catch(() => {
        if (!cancelled) setMine([])
      })
    return () => {
      cancelled = true
    }
  }, [tab, mineTick])

  useEffect(() => {
    if (tab !== 'stock') return
    const q = stockQuery.trim()
    let cancelled = false
    const timer = window.setTimeout(() => {
      setStockLoading(true)
      void readJson<{ items?: StockSearchItem[]; source?: 'unsplash' | 'wikimedia' | 'openverse' | 'curated' }>(
        `/api/db/banner-search?q=${encodeURIComponent(q)}`,
      )
        .then((data) => {
          if (cancelled) return
          const items = Array.isArray(data.items) ? data.items : []
          setStockItems(items)
          setStockSource(data.source ?? 'curated')
        })
        .catch(() => {
          if (cancelled) return
          const fallback = searchCuratedPhotoPresets(q).map((p) => ({
            id: p.id,
            title: p.title,
            url: p.url ?? '',
            thumbUrl: p.thumbUrl ?? p.url ?? '',
            credit: p.credit,
            fallbackBg: p.fallbackBg,
            source: 'curated' as const,
          }))
          setStockItems(fallback)
          setStockSource('curated')
        })
        .finally(() => {
          if (!cancelled) setStockLoading(false)
        })
    }, q ? 280 : 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [tab, stockQuery])

  useEffect(() => () => window.clearTimeout(hideTip.current), [])

  const handleUploadFile = async (file: File | null | undefined) => {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setUploadError(t('banner.upload.invalidType'))
      return
    }
    if (file.size > MAX_BANNER_UPLOAD_BYTES) {
      setUploadError(t('banner.upload.tooLarge'))
      return
    }
    setUploadError('')
    setUploading(true)
    await runBannerWithFinally(
      async () => {
        try {
          const url = await uploadBannerImage(file, path)
          onPick({
            kind: 'image',
            url,
            positionY: 50,
            credit: t('banner.upload.localCredit'),
            fallbackBg: 'linear-gradient(135deg, #cbd5e1 0%, #94a3b8 100%)',
          })
        } catch (err) {
          setUploadError(err instanceof Error ? err.message : t('banner.upload.failed'))
        }
      },
      () => setUploading(false),
    )
  }

  const onUploadChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    void handleUploadFile(file)
  }

  const onUploadDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragging(false)
    const file = event.dataTransfer.files?.[0]
    void handleUploadFile(file)
  }

  const applyLink = () => {
    const clean = linkUrl.trim()
    if (!isSafeBannerImageUrl(clean)) {
      setLinkError(t('banner.link.invalidUrl'))
      return
    }
    setLinkError('')
    onPick({
      kind: 'image',
      url: clean,
      positionY: 50,
      fallbackBg: 'linear-gradient(135deg, #e2e8f0 0%, #cbd5e1 100%)',
    })
  }

  const isSelected = (preset: BannerPreset) => {
    if (!current || current.kind !== preset.kind) return false
    if (preset.kind === 'image' && current.kind === 'image') return current.url === preset.url
    if (preset.kind !== 'image' && current.kind !== 'image') return current.html.trim() === (preset.html ?? '').trim()
    return false
  }

  const linkPreviewValid = isSafeBannerImageUrl(linkUrl.trim())

  return (
    <>
      <div className="fsdb-banner-pop-bar">
        <div className="fsdb-banner-pop-tabs" role="tablist" aria-label={t('banner.gallery.tabsAria')}>
          <button type="button" role="tab" aria-pressed={tab === 'gallery'} aria-selected={tab === 'gallery'} onClick={() => onTab('gallery')}>
            {t('banner.gallery.tabGallery')}
          </button>
          <button type="button" role="tab" aria-pressed={tab === 'stock'} aria-selected={tab === 'stock'} onClick={() => onTab('stock')}>
            {t('banner.gallery.tabStock')}
          </button>
          <button type="button" role="tab" aria-pressed={tab === 'upload'} aria-selected={tab === 'upload'} onClick={() => onTab('upload')}>
            {t('banner.gallery.tabUpload')}
          </button>
          <button type="button" role="tab" aria-pressed={tab === 'link'} aria-selected={tab === 'link'} onClick={() => onTab('link')}>
            {t('banner.gallery.tabLink')}
          </button>
        </div>
        {current ? (
          <button type="button" className="fsdb-banner-pop-remove" onClick={onRemove}>
            {t('banner.gallery.remove')}
          </button>
        ) : null}
      </div>

      {tab === 'gallery' && (
        <div className="fsdb-banner-pop-body">
          {BANNER_STYLE_IDS.map((style) => {
            const items = presetsByStyle(style)
            if (items.length === 0) return null
            return (
              <section key={style} className="fsdb-banner-pop-sec">
                <h3>{t(`banner.style.${style}`)}</h3>
                <div className={`fsdb-banner-pop-grid${style === 'solid' ? ' is-compact' : ''}`}>
                  {items.map((item) => (
                    <BannerThumb
                      key={item.id}
                      kind={item.kind}
                      html={item.html}
                      url={item.thumbUrl ?? item.url}
                      fallbackBg={item.fallbackBg}
                      label={item.title}
                      note={item.note}
                      style={item.style}
                      active={isSelected(item)}
                      onHover={setTip}
                      onKeep={keepTip}
                      onLeave={scheduleHideTip}
                      onClick={() => onPick(presetToBannerValue(item))}
                    />
                  ))}
                </div>
              </section>
            )
          })}

          <section className="fsdb-banner-pop-sec">
            <div className="fsdb-banner-sec-head">
              <h3>{t('banner.gallery.mineTitle')}</h3>
              <div className="fsdb-banner-ai-btns">
                <button
                  type="button"
                  className="fsdb-banner-ai-btn"
                  onClick={() => askNewBanner({ path, title, kind: 'html', style: 'minimal' })}
                >
                  <SparklesIcon aria-hidden className="size-[12px]" />
                  {t('banner.gallery.aiStatic')}
                </button>
                <button
                  type="button"
                  className="fsdb-banner-ai-btn"
                  onClick={() => askNewBanner({ path, title, kind: 'htmlframe', style: 'ambient' })}
                >
                  <SparklesIcon aria-hidden className="size-[12px]" />
                  {t('banner.gallery.aiDynamic')}
                </button>
              </div>
            </div>
            {mine.length > 0 ? (
              <div className="fsdb-banner-pop-grid">
                {mine.map((item) => {
                  const val = galleryItemToBannerValue(item)
                  if (!val) return null
                  return (
                    <div key={item.id} className="fsdb-banner-mine">
                      <BannerThumb
                        kind={item.kind}
                        html={item.html}
                        url={item.url}
                        fallbackBg={item.fallbackBg}
                        label={item.title}
                        style={item.style}
                        onHover={setTip}
                        onKeep={keepTip}
                        onLeave={scheduleHideTip}
                        onClick={() => onPick(val)}
                      />
                      <button
                        type="button"
                        className="fsdb-banner-mine-del"
                        data-testid="fsdb-banner-mine-del"
                        aria-label={t('banner.gallery.deleteAria')}
                        title={t('banner.gallery.deleteTitle')}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          void readJson<{ ok?: boolean }>('/api/db/banner-gallery', {
                            method: 'POST',
                            headers: { 'content-type': 'application/json' },
                            body: JSON.stringify({ id: item.id }),
                          }).then(() => {
                            setMine((prev) => prev.filter((entry) => entry.id !== item.id))
                            setMineTick((n) => n + 1)
                          })
                        }}
                      >
                        <XMarkIcon aria-hidden className="size-[12px]" />
                      </button>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="fsdb-banner-mine-empty">{t('banner.gallery.mineEmpty')}</div>
            )}
          </section>
        </div>
      )}

      {tab === 'stock' && (
        <div className="fsdb-banner-pop-body">
          <div className="fsdb-banner-stock-bar">
            <input
              type="search"
              className="fsdb-banner-input"
              placeholder={t('banner.stock.searchPlaceholder')}
              value={stockQuery}
              onChange={(event) => setStockQuery(event.target.value)}
            />
            <div className="fsdb-banner-chips">
              {STOCK_QUICK_TAG_IDS.map((tagId) => {
                const label = t(`banner.stockTag.${tagId}`)
                const value = tagId === 'featured' ? '' : label
                const on = stockQuery.trim() === value
                return (
                  <button
                    key={tagId}
                    type="button"
                    className={`fsdb-banner-chip${on ? ' is-on' : ''}`}
                    onClick={() => setStockQuery(value)}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          </div>

          {stockLoading ? (
            <div className="fsdb-banner-stock-status">{t('banner.stock.loading')}</div>
          ) : stockItems.length === 0 ? (
            <div className="fsdb-banner-stock-status">{t('banner.stock.empty')}</div>
          ) : (
            <>
              <div className="fsdb-banner-pop-grid is-stock">
                {stockItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="fsdb-banner-card"
                    title={item.credit ? `${item.title} · ${item.credit}` : item.title}
                    onClick={() =>
                      onPick({
                        kind: 'image',
                        url: item.url,
                        positionY: 50,
                        ...(item.credit ? { credit: item.credit } : {}),
                        ...(item.fallbackBg ? { fallbackBg: item.fallbackBg } : {}),
                      })
                    }
                  >
                    <span
                      className="fsdb-banner-thumb"
                      style={{ background: item.fallbackBg || 'linear-gradient(135deg, #cbd5e1 0%, #94a3b8 100%)' }}
                    >
                      <BannerThumbImage src={item.thumbUrl || item.url} />
                    </span>
                    <span className="fsdb-banner-caption">{item.title}</span>
                  </button>
                ))}
              </div>
              <div className="fsdb-banner-stock-foot">
                {t('banner.stock.sourcePrefix')}
                {stockSource === 'unsplash'
                  ? t('banner.stock.sourceUnsplash')
                  : stockSource === 'wikimedia'
                    ? t('banner.stock.sourceWikimedia')
                    : stockSource === 'openverse'
                      ? t('banner.stock.sourceOpenverse')
                      : t('banner.stock.sourceCurated')}
              </div>
            </>
          )}
        </div>
      )}

      {tab === 'upload' && (
        <div className="fsdb-banner-pop-body">
          <div
            className={`fsdb-banner-dropzone${dragging ? ' is-drag' : ''}`}
            role="button"
            tabIndex={0}
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                fileInputRef.current?.click()
              }
            }}
            onDragOver={(event) => {
              event.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onUploadDrop}
          >
            <PhotoIcon aria-hidden className="size-[26px]" />
            <div className="fsdb-banner-drop-title">
              {uploading ? t('banner.upload.uploading') : t('banner.upload.dropPrompt')}
            </div>
            <div className="fsdb-banner-drop-hint">{t('banner.upload.hint')}</div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={onUploadChange}
            />
          </div>
          {uploadError ? <div className="fsdb-banner-err">{uploadError}</div> : null}
        </div>
      )}

      {tab === 'link' && (
        <div className="fsdb-banner-pop-body">
          <div className="fsdb-banner-link-row">
            <input
              type="url"
              className="fsdb-banner-input"
              placeholder={t('banner.link.placeholder')}
              value={linkUrl}
              onChange={(event) => {
                setLinkUrl(event.target.value)
                if (linkError) setLinkError('')
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  applyLink()
                }
              }}
            />
            <button type="button" className="fsdb-banner-apply" disabled={!linkUrl.trim()} onClick={applyLink}>
              {t('banner.link.apply')}
            </button>
          </div>
          {linkPreviewValid && (
            <div className="fsdb-banner-link-preview">
              <img src={linkUrl.trim()} alt={t('banner.link.previewAlt')} referrerPolicy="no-referrer" />
            </div>
          )}
          {linkError ? <div className="fsdb-banner-err">{linkError}</div> : null}
          <div className="fsdb-banner-drop-hint">{t('banner.link.hint')}</div>
        </div>
      )}

      {tip
        ? createPortal(
            <div
              className="fsdb-banner-fly"
              style={{ left: tip.x, top: tip.y }}
              role="tooltip"
              onMouseEnter={keepTip}
              onMouseLeave={scheduleHideTip}
            >
              <div className="fsdb-banner-fly-head">
                <div className="fsdb-banner-fly-title">{tip.title}</div>
                {tip.kind !== 'image' && tip.html ? (
                  <BannerRemixBtn
                    kind={tip.kind}
                    html={tip.html}
                    name={tip.title}
                    style={tip.style}
                    path={path}
                    title={title}
                  />
                ) : null}
              </div>
              {tip.note ? <div className="fsdb-banner-fly-note">{tip.note}</div> : null}
            </div>,
            document.body,
          )
        : null}
    </>
  )
}

function BannerThumbImage({ src }: { src: string }) {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading')
  const imgRef = useRef<HTMLImageElement>(null)

  useEffect(() => {
    const el = imgRef.current
    if (el && el.complete && el.naturalWidth > 0) {
      setStatus('loaded')
    } else {
      setStatus('loading')
    }
  }, [src])

  return (
    <>
      {status === 'loading' ? <span className="fsdb-banner-thumb-shimmer" aria-hidden /> : null}
      {status === 'error' ? (
        <span className="fsdb-banner-thumb-fallback" aria-hidden>
          <PhotoIcon className="size-4" />
        </span>
      ) : (
        <img
          ref={imgRef}
          src={src}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          className={status === 'loaded' ? 'is-loaded' : 'is-loading'}
          onLoad={() => setStatus('loaded')}
          onError={() => setStatus('error')}
        />
      )}
    </>
  )
}

function BannerThumb({
  kind,
  html,
  url,
  fallbackBg,
  label,
  note,
  style,
  active,
  onHover,
  onKeep,
  onLeave,
  onClick,
}: {
  kind: PageBannerKind
  html?: string
  url?: string
  fallbackBg?: string
  label: string
  note?: string
  style?: string
  active?: boolean
  onHover?: (next: {
    title: string
    note: string
    x: number
    y: number
    kind: PageBannerKind
    html?: string
    style?: string
  }) => void
  onKeep?: () => void
  onLeave?: () => void
  onClick: () => void
}) {
  const src = useMemo(() => (kind !== 'image' && html ? bannerSrcDoc(html) : ''), [kind, html])
  const show = (el: HTMLElement) => {
    if (!note && kind === 'image') return
    const box = el.getBoundingClientRect()
    onKeep?.()
    onHover?.({
      title: label,
      note: note ?? '',
      x: box.left + box.width / 2,
      y: box.top,
      kind,
      html,
      style,
    })
  }
  return (
    <button
      type="button"
      className={`fsdb-banner-card${active ? ' is-on' : ''}`}
      title={label}
      onClick={onClick}
      onMouseEnter={(event) => show(event.currentTarget)}
      onMouseLeave={() => onLeave?.()}
      onFocus={(event) => show(event.currentTarget)}
      onBlur={() => onLeave?.()}
    >
      <span
        className="fsdb-banner-thumb"
        style={fallbackBg ? { background: fallbackBg } : undefined}
      >
        {kind === 'image' && url ? (
          <BannerThumbImage src={url} />
        ) : src ? (
          <iframe title={label} srcDoc={src} sandbox={kind === 'htmlframe' ? 'allow-scripts' : ''} tabIndex={-1} />
        ) : null}
      </span>
      <span className="fsdb-banner-caption">{label}</span>
    </button>
  )
}
