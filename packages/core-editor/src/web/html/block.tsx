import { onAppEvent } from '@biu/web-client/app-events'
import { ReUI, Textarea } from '@biu/reui'
import {
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CodeBracketIcon,
  EyeIcon,
  PlayCircleIcon,
  ViewfinderCircleIcon,
} from '@heroicons/react/16/solid'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { compileHtmlSource } from '@biu/web-sandbox/html-compile'
import { createPageBlockId } from '../../page-block-fence.ts'
import { tEditor } from '../locales/index.ts'
import { BASIC_BLOCK_TYPE, type BlockEditorService, type PageBlockViewProps } from '../service.ts'
import {
  assetEtag,
  assetName,
  loadTextAsset,
  markFreshSandboxAssets,
  saveTextAsset,
} from '../sandbox/page-file.ts'
import {
  bindHtmlSlide,
  collectHtmlSlides,
  cssBoxSize,
  htmlDeckEnabled,
  htmlDeckIndex,
  htmlDeckKeyAction,
  htmlLooksFillLayout,
  HTML_FILL_HOST_PX,
  stepHtmlDeck,
} from './html-deck.ts'
import { htmlNeedsShadowIsolation, mountHtmlSandbox, unmountHtmlSandbox } from './sandbox.ts'
import { hashHtmlText, htmlBlockKey, stampHtmlPickSurfaces, stampHtmlSource } from './stamp-picks.ts'

export const name = 'page-html-blocks'
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8'

export function newHtmlFile() {
  const file = `assets/html-${createPageBlockId()}.html`
  markFreshSandboxAssets(file)
  return file
}

function useHtmlSource(
  data: Record<string, unknown>,
  update: (patch: Record<string, unknown>) => void,
  sample: string,
) {
  const file = typeof data.file === 'string' ? data.file.trim() : ''
  const inline = typeof data.html === 'string' ? data.html : ''
  const [html, setHtml] = useState(inline || sample)
  const [rev, setRev] = useState(0)
  const etagRef = useRef('')
  const htmlRef = useRef(html)
  const fileRef = useRef(file)
  const quietUntil = useRef(0)

  useEffect(() => {
    htmlRef.current = html
    fileRef.current = file
  }, [html, file])

  useEffect(() => {
    if (file) return
    update({ file: newHtmlFile(), html: undefined })
  }, [file, update])

  useEffect(() => {
    if (!file) return
    let gone = false
    void loadTextAsset(file, htmlRef.current || inline || sample, {
      bust: rev > 0,
      contentType: HTML_CONTENT_TYPE,
    }).then((loaded) => {
      if (gone) return
      quietUntil.current = Date.now() + 1200
      etagRef.current = loaded.etag
      setHtml(loaded.text)
      if (inline) update({ html: undefined })
    })
    return () => {
      gone = true
    }
  }, [file, rev, inline, sample, update])

  useEffect(() => {
    const onAsset = (event: Event) => {
      const detail = (event as CustomEvent<{ name?: string; etag?: string }>).detail
      const asset = String(detail?.name ?? '')
      const current = fileRef.current
      if (!asset || !current) return
      if (assetName(current) !== asset && current !== asset) return
      if (Date.now() < quietUntil.current) return
      const nextEtag = assetEtag(String(detail?.etag ?? ''))
      if (nextEtag && nextEtag === etagRef.current) return
      setRev((n) => n + 1)
    }
    return onAppEvent('biu:asset-changed', (_detail, event) => onAsset(event))
  }, [])

  const save = (next: string) => {
    setHtml(next)
    htmlRef.current = next
    const current = fileRef.current
    if (!current) {
      update({ html: next })
      return
    }
    quietUntil.current = Date.now() + 1200
    void saveTextAsset(current, next, etagRef.current, { contentType: HTML_CONTENT_TYPE }).then((etag) => {
      etagRef.current = etag
    })
  }

  return { file, html, save }
}

function mountHtmlSandboxSafe(
  root: ShadowRoot,
  html: string,
  live: boolean,
  onStamp?: (root: ShadowRoot) => void,
): string {
  try {
    mountHtmlSandbox(root, html, { live })
    onStamp?.(root)
    return ''
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

function HtmlSandbox({
  html,
  live,
  onStamp,
}: {
  html: string
  live: boolean
  onStamp?: (root: ShadowRoot) => void
}) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const onStampRef = useRef(onStamp)
  const [error, setError] = useState('')

  useEffect(() => {
    onStampRef.current = onStamp
  }, [onStamp])

  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
    setError(mountHtmlSandboxSafe(root, html, live, onStampRef.current))
    return () => unmountHtmlSandbox(root)
  }, [html, live])

  return (
    <>
      <div
        ref={hostRef}
        data-testid={live ? 'page-html-sandbox' : 'page-html-static-host'}
        data-html-sandbox=""
        data-page-block-capture=""
        style={{
          display: 'block',
          flex: 1,
          minHeight: 0,
          width: '100%',
          overflow: 'auto',
        }}
      />
      {error ? (
        <div data-testid="html-sandbox-error" style={{ color: 'var(--biu-color-danger)', fontSize: 12, padding: 8 }}>
          {error}
        </div>
      ) : null}
    </>
  )
}

function selectBorder(_on?: boolean) {
  return 'none'
}

const field = {
  width: '100%',
  boxSizing: 'border-box' as const,
  border: 'none',
  outline: 'none',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
}

/** 源码编辑区。草稿在本地，避免每次回车写回 pageBlock 把光标甩到最后。 */
function SourceEditor({
  html,
  onChange,
  compile,
}: {
  html: string
  onChange: (v: string) => void
  compile?: ReturnType<typeof compileHtmlSource>
}) {
  const [draft, setDraft] = useState(html)
  const focused = useRef(false)
  const draftRef = useRef(draft)
  const htmlRef = useRef(html)
  const onChangeRef = useRef(onChange)

  useEffect(() => {
    draftRef.current = draft
    htmlRef.current = html
    onChangeRef.current = onChange
  }, [draft, html, onChange])

  useEffect(() => {
    if (!focused.current) setDraft(html)
  }, [html])

  useEffect(
    () => () => {
      if (draftRef.current !== htmlRef.current) onChangeRef.current(draftRef.current)
    },
    [],
  )

  const flush = () => {
    if (draftRef.current !== htmlRef.current) onChangeRef.current(draftRef.current)
  }

  return (
    <>
      <Textarea
        data-testid="html-source"
        data-page-block-capture=""
        data-biu-ignore
        spellCheck={false}
        value={draft}
        onFocus={() => {
          focused.current = true
        }}
        onBlur={() => {
          focused.current = false
          flush()
        }}
        onKeyDown={(event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
          event.stopPropagation()
        }}
        onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setDraft(e.target.value)}
        placeholder={'<div style="...">…</div>'}
        style={{
          ...field,
          width: '100%',
          minHeight: 160,
          padding: 10,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          fontSize: 12,
          lineHeight: 1.55,
          color: 'var(--biu-color-text)',
          background: 'var(--biu-color-bg)',
          border: 'var(--biu-stroke-width) solid var(--biu-color-border)',
          borderRadius: 10,
          resize: 'vertical',
        }}
      />
      {compile ? (
        <div
          data-testid="html-compile"
          data-ok={compile.ok ? '1' : '0'}
          style={{ marginTop: 6, fontSize: 11, color: compile.ok ? 'var(--biu-color-ok)' : 'var(--biu-color-danger)' }}
        >
          {compile.ok ? tEditor('html.compileOk', { mode: compile.mode }) : tEditor('html.compileFailed', { error: compile.error })}
        </div>
      ) : null}
    </>
  )
}

const MAG_INK = '#0a0a0a'
const MAG_PAPER = '#ece7dc'
const MAG_BLUE = '#1c7cff'

function HtmlKindIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="var(--biu-color-ink-purple)" aria-hidden>
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M5.4 3.55 1.85 8l3.55 4.45a.75.75 0 0 1-1.18.9L.32 8.48a.75.75 0 0 1 0-.96L4.22 2.65a.75.75 0 1 1 1.18.9Zm5.2 0 3.55 4.45-3.55 4.45a.75.75 0 0 0 1.18.9l3.9-4.87a.75.75 0 0 0 0-.96L11.78 2.65a.75.75 0 1 0-1.18.9ZM9.7 2.48a.75.75 0 0 1 .32 1.01L7.08 12.7a.75.75 0 1 1-1.34-.7L8.68 2.8a.75.75 0 0 1 1.02-.32Z"
      />
    </svg>
  )
}

function hold(event: { preventDefault: () => void }) {
  event.preventDefault()
}

function htmlBlockTitle(data: Record<string, unknown>, fallback: string) {
  return String(data.title ?? '').trim() || fallback
}

function NavTitle({
  value,
  readOnly,
  testId,
  onCommit,
}: {
  value: string
  readOnly?: boolean
  testId: string
  onCommit?: (next: string) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => {
    setDraft(value)
  }, [value])
  const commit = () => {
    const next = draft.trim()
    if (!next || next === value) {
      setDraft(value)
      return
    }
    onCommit?.(next)
  }
  return (
    <input
      className="page-block-expand-nav-title"
      data-testid={testId}
      data-biu-ignore
      readOnly={readOnly || !onCommit}
      value={draft}
      placeholder={tEditor('common.title')}
      aria-label={tEditor('common.title')}
      onMouseDown={(event) => event.stopPropagation()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          event.currentTarget.blur()
        }
        if (event.key === 'Escape') {
          setDraft(value)
          event.currentTarget.blur()
        }
      }}
    />
  )
}

function HtmlDeckOverlay({
  slides,
  index,
  onIndex,
  onClose,
}: {
  slides: ReturnType<typeof collectHtmlSlides>
  index: number
  onIndex: (next: number) => void
  onClose: () => void
}) {
  const closeRef = useRef(onClose)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const slide = slides[index]
  const total = slides.length

  useEffect(() => {
    closeRef.current = onClose
  }, [onClose])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const action = htmlDeckKeyAction(event.key)
      if (action == null) return
      if (action === 'close') {
        closeRef.current()
        return
      }
      event.preventDefault()
      event.stopPropagation()
      if (action === 'first') onIndex(0)
      else if (action === 'last') onIndex(Math.max(0, total - 1))
      else onIndex(stepHtmlDeck(index, action, total))
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [index, onIndex, total])

  useEffect(() => {
    const root = document.documentElement
    let gone = false
    void Promise.resolve(root.requestFullscreen?.({ navigationUI: 'hide' })).catch(() => {})
    const onFs = () => {
      if (gone) return
      if (document.fullscreenElement) return
      closeRef.current()
    }
    document.addEventListener('fullscreenchange', onFs)
    return () => {
      gone = true
      document.removeEventListener('fullscreenchange', onFs)
      if (document.fullscreenElement) void document.exitFullscreen?.()
    }
  }, [])

  if (!slide) return null
  const useShadow = slide.kind === 'htmlframe' || htmlNeedsShadowIsolation(slide.html)
  const stamped = !useShadow ? stampHtmlSource(slide.html, `deck-${index}`, name) : ''
  const fill = {
    position: 'absolute' as const,
    inset: 0,
    width: '100%',
    height: '100%',
    maxWidth: 'none',
    maxHeight: 'none',
    minWidth: 0,
    minHeight: 0,
    border: 'none',
    boxSizing: 'border-box' as const,
  }
  return createPortal(
    <div
      ref={boxRef}
      data-testid="html-deck"
      data-biu-ignore
      tabIndex={0}
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        maxWidth: 'none',
        zIndex: 'var(--biu-z-modal)',
        display: 'flex',
        flexDirection: 'column',
        background: '#0b0b12',
        color: '#e6edf3',
        font: '13px/1.4 ui-sans-serif, system-ui, sans-serif',
      }}
    >
      <style>{`[data-testid="html-deck"]:fullscreen,[data-testid="html-deck"]:-webkit-full-screen{inset:0!important;width:100%!important;height:100%!important;max-width:none!important;max-height:none!important}[data-testid="html-deck-slide"]>*{width:100%!important;height:100%!important;max-width:none!important;box-sizing:border-box}`}</style>
      <div className="page-block-expand-nav" data-testid="html-deck-expand-nav" data-biu-ignore>
        <div className="page-block-expand-nav-type" data-testid="html-deck-type-icon" title="HTML" aria-label="HTML">
          <HtmlKindIcon />
        </div>
        <NavTitle
          value={String(slide.title ?? '').trim() || (slide.kind === 'htmlframe' ? tEditor('html.dynamicLabel') : tEditor('html.staticLabel'))}
          testId="html-deck-title"
        />
        <div className="page-block-expand-nav-tools">
          <button
            type="button"
            className="page-slide-icon"
            disabled={index <= 0}
            style={index <= 0 ? { opacity: 0.35, cursor: 'default' } : undefined}
            onClick={() => onIndex(stepHtmlDeck(index, -1, total))}
            aria-label={tEditor('html.prevSlideAria')}
          >
            <ChevronLeftIcon aria-hidden className="page-slide-ico" />
          </button>
          <span data-testid="html-deck-index" style={{ minWidth: 48, textAlign: 'center', fontSize: 12, color: 'var(--biu-color-text-muted)' }}>
            {index + 1} / {total}
          </span>
          <button
            type="button"
            className="page-slide-icon"
            disabled={index >= total - 1}
            style={index >= total - 1 ? { opacity: 0.35, cursor: 'default' } : undefined}
            onClick={() => onIndex(stepHtmlDeck(index, 1, total))}
            aria-label={tEditor('html.nextSlideAria')}
          >
            <ChevronRightIcon aria-hidden className="page-slide-ico" />
          </button>
          <button
            type="button"
            className="page-slide-icon"
            data-page-block-expand=""
            data-testid="html-deck-exit"
            title={tEditor('html.exitFullscreen')}
            aria-label={tEditor('html.exitFullscreen')}
            onClick={onClose}
          >
            <ArrowsPointingInIcon aria-hidden className="page-slide-ico" />
          </button>
        </div>
      </div>
      <div
        data-testid="html-deck-stage"
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          width: '100%',
          height: '100%',
          overflow: 'hidden',
          boxSizing: 'border-box',
        }}
      >
        {useShadow ? (
          <div data-testid="html-deck-slide" style={{ ...fill, background: slide.kind === 'htmlframe' ? MAG_INK : 'transparent' }}>
            <HtmlSandbox html={slide.html} live={slide.kind === 'htmlframe'} />
          </div>
        ) : (
          <div
            data-testid="html-deck-slide"
            style={{ ...fill, overflow: 'auto', background: 'transparent' }}
            dangerouslySetInnerHTML={{ __html: stamped }}
          />
        )}
      </div>
    </div>,
    document.body,
  )
}

function useHtmlDeck(
  hostRef: { current: HTMLElement | null },
  kind: 'html' | 'htmlframe',
  html: string,
  opts?: { width?: unknown; height?: unknown; deck?: boolean; title?: string },
) {
  const [open, setOpen] = useState(false)
  const [index, setIndex] = useState(0)
  const [slides, setSlides] = useState<ReturnType<typeof collectHtmlSlides>>([])
  const width = opts?.width
  const height = opts?.height
  const title = opts?.title
  const deck = htmlDeckEnabled(opts?.deck)

  useLayoutEffect(() => {
    const host = hostRef.current?.closest('[data-page-block]') ?? null
    bindHtmlSlide(host, {
      kind,
      html,
      deck,
      ...(title ? { title } : {}),
      ...(width != null && width !== '' ? { width: width as number | string } : {}),
      ...(height != null && height !== '' ? { height: height as number | string } : {}),
    })
    return () => bindHtmlSlide(host, null)
  }, [hostRef, html, kind, width, height, deck, title])

  const start = () => {
    const host = hostRef.current?.closest('[data-page-block]') ?? null
    const list = collectHtmlSlides(host)
    if (!list.length) return
    setSlides(list)
    setIndex(htmlDeckIndex(list, host))
    setOpen(true)
  }

  const overlay = open ? (
    <HtmlDeckOverlay
      slides={slides}
      index={index}
      onIndex={(next) => {
        const host = hostRef.current?.closest('[data-page-block]') ?? null
        setSlides(collectHtmlSlides(host))
        setIndex(next)
      }}
      onClose={() => setOpen(false)}
    />
  ) : null

  return { start, overlay }
}

function HeightGrip({
  boxRef,
  onHeight,
}: {
  boxRef: { current: HTMLElement | null }
  onHeight: (height: number) => void
}) {
  const onHeightRef = useRef(onHeight)
  const cleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    onHeightRef.current = onHeight
  }, [onHeight])

  useEffect(() => () => cleanupRef.current?.(), [])

  return (
    <button
      type="button"
      data-testid="html-size-grip"
      data-biu-ignore
      tabIndex={-1}
      title={tEditor('html.resizeHeight')}
      aria-label={tEditor('html.resizeHeight')}
      onPointerDown={(event) => {
        event.preventDefault()
        event.stopPropagation()
        const box = boxRef.current
        if (!box) return
        cleanupRef.current?.()
        const start = { y: event.clientY, h: box.offsetHeight }
        const move = (moveEvent: PointerEvent) => {
          moveEvent.preventDefault()
          onHeightRef.current(Math.max(160, Math.round(start.h + moveEvent.clientY - start.y)))
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
          cleanupRef.current = null
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
        cleanupRef.current = up
      }}
      style={{
        appearance: 'none',
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 18,
        height: 10,
        margin: 0,
        padding: 0,
        cursor: 'ns-resize',
        border: 'none',
        borderRadius: 0,
        background: 'transparent',
      }}
    />
  )
}

function HtmlSideBar({
  editing,
  setEditing,
  ro,
  onExpand,
  deck,
  onDeck,
  sized,
  onResetSize,
  title,
  onTitle,
}: {
  editing: boolean
  setEditing: (v: boolean) => void
  ro: boolean
  onExpand: () => void
  deck: boolean
  onDeck?: (next: boolean) => void
  sized?: boolean
  onResetSize?: () => void
  title: string
  onTitle: (next: string) => void
}) {
  return (
    <div className="page-block-expand-nav" data-testid="html-side-bar" data-biu-ignore>
      <div className="page-block-expand-nav-type" data-testid="html-type-icon" title="HTML" aria-label="HTML">
        <HtmlKindIcon />
      </div>
      <NavTitle value={title} readOnly={ro} testId="html-title" onCommit={onTitle} />
      <div className="page-block-expand-nav-tools">
        {ro ? null : (
          <>
            <button
              type="button"
              className={`page-slide-icon${editing ? ' is-on' : ''}`}
              title={editing ? tEditor('html.preview') : tEditor('html.edit')}
              aria-label={editing ? tEditor('html.preview') : tEditor('html.edit')}
              aria-pressed={editing}
              data-testid="html-edit"
              onMouseDown={hold}
              onClick={() => setEditing(!editing)}
            >
              {editing ? (
                <EyeIcon aria-hidden className="page-slide-ico" />
              ) : (
                <CodeBracketIcon aria-hidden className="page-slide-ico" />
              )}
            </button>
            {sized ? (
              <button
                type="button"
                className="page-slide-icon"
                data-testid="html-size-auto"
                title={tEditor('html.resetSize')}
                aria-label={tEditor('html.resetSize')}
                onMouseDown={hold}
                onClick={() => onResetSize?.()}
              >
                <ViewfinderCircleIcon aria-hidden className="page-slide-ico" />
              </button>
            ) : null}
            <button
              type="button"
              className={`page-slide-icon${deck ? ' is-on' : ''}`}
              data-testid="html-deck-toggle"
              title={deck ? tEditor('html.deckIncludedTitle') : tEditor('html.deckExcludedTitle')}
              aria-label={deck ? tEditor('html.deckRemoveAria') : tEditor('html.deckAddAria')}
              aria-pressed={deck}
              onMouseDown={hold}
              onClick={() => onDeck?.(!deck)}
            >
              <PlayCircleIcon aria-hidden className="page-slide-ico" />
            </button>
          </>
        )}
        <button
          type="button"
          className="page-slide-icon"
          data-page-block-expand=""
          data-testid="html-deck-expand"
          title={tEditor('html.expandDeck')}
          aria-label={tEditor('html.expandDeck')}
          onMouseDown={hold}
          onClick={onExpand}
        >
          <ArrowsPointingOutIcon aria-hidden className="page-slide-ico" />
        </button>
      </div>
    </div>
  )
}

/* ============================================================
   1) kind=html：静态 HTML（无脚本；含 <style>/完整文档时自动 Shadow 隔离）
   ============================================================ */

const HTML_DIRECT_SAMPLE = `<div style="box-sizing:border-box;min-height:100%;height:100%;width:100%;font-family:'Helvetica Neue','Arial',sans-serif;background:${MAG_INK};border:2px solid ${MAG_PAPER};color:${MAG_PAPER};margin:0;display:flex;flex-direction:column">
  <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid ${MAG_PAPER};padding:8px 12px;padding-right:220px;font-size:11px;letter-spacing:.15em">
    <span style="font-weight:700">现代 ・ 美式</span><span style="font-weight:800">创立 2024</span>
  </div>
  <div style="background:${MAG_BLUE};color:#fff;font-size:34px;font-weight:900;line-height:1.05;padding:16px;letter-spacing:-.02em">丰富<br>排版，<br>不跑脚本。</div>
  <div style="display:flex;gap:0;flex:1">
    <div style="flex:1.4;padding:12px;font-size:13px;line-height:1.7;font-weight:500">夜间美式杂志网格。静态富排版，不执行脚本。纯 HTML / CSS，用来做卡片、表格、配色和干净的刊头。</div>
    <div style="flex:1;border-left:2px solid ${MAG_PAPER};display:flex;flex-direction:column;gap:6px;padding:12px;font-size:10px;font-weight:800">
      <span style="background:#ffd400;color:#0a0a0a;padding:2px 6px">静态</span>
      <span style="background:#ff2a6d;color:#fff;padding:2px 6px">无脚本</span>
      <span style="border:1.5px solid ${MAG_PAPER};padding:2px 6px">直出</span>
    </div>
  </div>
</div>`

const HTML_FILL_CSS = `.html-direct-fill-inner{height:100%;min-height:100%}.html-direct-fill-inner>:first-child{height:100%!important;min-height:100%;box-sizing:border-box}`

export function HtmlDirectCard({ data, update, writable, selected }: PageBlockViewProps) {
  const ro = !writable
  const source = useHtmlSource(data, update, HTML_DIRECT_SAMPLE)
  const html = source.html
  const width = data.width
  const height = data.height
  const fill = htmlLooksFillLayout(html)
  const fillHost = fill && (height == null || height === '')
  const sized = (width != null && width !== '') || (height != null && height !== '') || fillHost
  const deckOn = htmlDeckEnabled(data.deck)
  const title = htmlBlockTitle(data, '静态HTML')
  const [editing, setEditing] = useState(false)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const deck = useHtmlDeck(hostRef, 'html', html, { width, height, deck: deckOn, title })
  const isolateShadow = htmlNeedsShadowIsolation(html)
  const stamped = useMemo(
    () => (isolateShadow ? '' : stampHtmlSource(html, `${source.file || '0'}-${hashHtmlText(html)}`, name)),
    [html, isolateShadow, source.file],
  )
  const compiled = useMemo(() => compileHtmlSource(html), [html])

  return (
    <ReUI>
      <div
        ref={hostRef}
        data-testid="page-html-direct"
        data-html-selected={selected ? '1' : undefined}
        className={fill ? 'html-direct-fill' : undefined}
        style={{
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          width: cssBoxSize(width) ?? '100%',
          height: cssBoxSize(height) ?? (fillHost ? HTML_FILL_HOST_PX : isolateShadow ? 480 : undefined),
          maxWidth: '100%',
          overflow: 'visible',
          boxSizing: 'border-box',
          border: selectBorder(selected),
          borderRadius: 0,
        }}
      >
        {fill && !isolateShadow ? <style>{HTML_FILL_CSS}</style> : null}
        <HtmlSideBar
          editing={editing}
          setEditing={setEditing}
          ro={ro}
          onExpand={deck.start}
          deck={deckOn}
          onDeck={(next) => update({ deck: next })}
          sized={sized}
          onResetSize={() => update({ width: undefined, height: undefined })}
          title={title}
          onTitle={(next) => update({ title: next })}
        />
        {editing ? (
          <SourceEditor html={html} onChange={source.save} compile={compiled} />
        ) : isolateShadow ? (
          <HtmlSandbox
            html={html}
            live={false}
            onStamp={(root) => {
              const host = hostRef.current?.closest('[data-page-block]') ?? null
              const key = htmlBlockKey(host, html)
              const body = root.querySelector('[data-html-sandbox-body]')
              if (body instanceof HTMLElement) stampHtmlPickSurfaces(body, `${key}-doc`, { plugin: name })
            }}
          />
        ) : (
          <div
            className={fill ? 'html-direct-fill-inner' : undefined}
            style={{
              flex: 1,
              minHeight: 0,
              overflow: sized ? 'auto' : undefined,
              overflowX: sized ? undefined : 'auto',
              height: fill || sized ? '100%' : undefined,
            }}
            dangerouslySetInnerHTML={{ __html: stamped }}
          />
        )}
        {ro || editing ? null : <HeightGrip boxRef={hostRef} onHeight={(nextHeight) => update({ height: nextHeight })} />}
        {deck.overlay}
      </div>
    </ReUI>
  )
}

/* ============================================================
   2) kind=htmlframe：文档内 Shadow 沙箱（可跑脚本 / React），继承全局 --biu-* 与样式表
   ============================================================ */

const HTML_FRAME_SAMPLE = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:${MAG_INK};color:${MAG_PAPER}}
@keyframes mag-pulse{50%{opacity:.35}}
@keyframes mag-rail{from{transform:translateX(0)}to{transform:translateX(-50%)}}
.mag{font-family:'Helvetica Neue',Arial,sans-serif;background:${MAG_INK};border:2px solid ${MAG_PAPER};color:${MAG_PAPER};margin:0;min-height:100%;box-sizing:border-box;display:flex;flex-direction:column}
.mag-head{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid ${MAG_PAPER};padding:8px 12px;padding-right:220px;font-size:11px;letter-spacing:.15em}
.mag-hero{background:${MAG_BLUE};color:#fff;font-size:34px;font-weight:900;line-height:1.05;padding:16px;letter-spacing:-.02em}
.mag-body{display:flex;gap:0;flex:1}
.mag-copy{flex:1.4;padding:12px;font-size:13px;line-height:1.7;font-weight:500}
.mag-side{flex:1;border-left:2px solid ${MAG_PAPER};display:flex;flex-direction:column;gap:6px;padding:12px;font-size:10px;font-weight:800}
.mag-live{display:inline-flex;align-items:center;gap:6px}
.mag-dot{width:7px;height:7px;border-radius:50%;background:#ff2a6d;animation:mag-pulse 1.1s ease-in-out infinite}
.mag-rail-wrap{overflow:hidden;border-top:2px solid ${MAG_PAPER}}
.mag-rail{display:flex;width:max-content;animation:mag-rail 12s linear infinite;font-size:10px;font-weight:800;letter-spacing:.18em;padding:6px 0}
.mag-rail span{padding:0 18px;white-space:nowrap}
.mag-hit{cursor:pointer;background:#ffd400;color:#0a0a0a;padding:2px 6px;border:0;font:inherit;font-weight:800}
</style></head><body>
<div class="mag">
  <div class="mag-head"><span style="font-weight:700">现代 ・ 美式</span><span class="mag-live"><span class="mag-dot"></span><span id="mag-clock" style="font-weight:800">创立 2024</span></span></div>
  <div class="mag-hero">丰富<br>排版，<br><span id="mag-line">会跑脚本。</span></div>
  <div class="mag-body">
    <div class="mag-copy">同一夜间刊头，沙箱里跑脚本：时钟、词条轮播、点击计数。版式与静态块一致，只是内容会动。</div>
    <div class="mag-side">
      <button type="button" class="mag-hit" id="mag-hit">动态 · 点我 <span id="mag-n">0</span></button>
      <span style="background:#ff2a6d;color:#fff;padding:2px 6px">有脚本</span>
      <span style="border:1.5px solid ${MAG_PAPER};padding:2px 6px">沙箱</span>
    </div>
  </div>
  <div class="mag-rail-wrap"><div class="mag-rail" id="mag-rail"><span>NIGHT ISSUE</span><span>LIVE TYPE</span><span>NEW YORK GRID</span><span>NIGHT ISSUE</span><span>LIVE TYPE</span><span>NEW YORK GRID</span></div></div>
</div>
<script>
(function(){
  var lines=['会跑脚本。','会动。','夜间刊。'];
  var i=0,n=0;
  var clock=document.getElementById('mag-clock');
  var line=document.getElementById('mag-line');
  var hit=document.getElementById('mag-hit');
  var count=document.getElementById('mag-n');
  function tick(){
    var d=new Date();
    var hh=String(d.getHours()).padStart(2,'0');
    var mm=String(d.getMinutes()).padStart(2,'0');
    var ss=String(d.getSeconds()).padStart(2,'0');
    if(clock) clock.textContent=hh+':'+mm+':'+ss;
  }
  tick();
  setInterval(tick,1000);
  setInterval(function(){
    i=(i+1)%lines.length;
    if(line) line.textContent=lines[i];
  },1800);
  if(hit) hit.addEventListener('click',function(){
    n+=1;
    if(count) count.textContent=String(n);
  });
})();
</script>
</body></html>`

export function HtmlFrameCard({ data, update, writable, selected }: PageBlockViewProps) {
  const ro = !writable
  const source = useHtmlSource(data, update, HTML_FRAME_SAMPLE)
  const html = source.html
  const height = Number(data.height) || 400
  const deckOn = htmlDeckEnabled(data.deck)
  const title = htmlBlockTitle(data, '动态HTML')
  const [editing, setEditing] = useState(false)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const deck = useHtmlDeck(hostRef, 'htmlframe', html, { height, deck: deckOn, title })
  const compiled = useMemo(() => compileHtmlSource(html), [html])

  return (
    <ReUI>
      <div
        ref={hostRef}
        data-testid="page-html-frame"
        data-html-selected={selected ? '1' : undefined}
        style={{
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          width: '100%',
          height,
          overflow: 'visible',
          boxSizing: 'border-box',
          border: selectBorder(selected),
          borderRadius: 0,
        }}
      >
        <HtmlSideBar
          editing={editing}
          setEditing={setEditing}
          ro={ro}
          onExpand={deck.start}
          deck={deckOn}
          onDeck={(next) => update({ deck: next })}
          title={title}
          onTitle={(next) => update({ title: next })}
        />
        {editing ? (
          <SourceEditor html={html} onChange={source.save} compile={compiled} />
        ) : (
          <HtmlSandbox
            html={html}
            live
            onStamp={(root) => {
              const host = hostRef.current?.closest('[data-page-block]') ?? null
              const key = htmlBlockKey(host, html)
              const body = root.querySelector('[data-html-sandbox-body]')
              if (body instanceof HTMLElement) stampHtmlPickSurfaces(body, `${key}-doc`, { plugin: name })
            }}
          />
        )}
        {ro || editing ? null : <HeightGrip boxRef={hostRef} onHeight={(nextHeight) => update({ height: nextHeight })} />}
        {deck.overlay}
      </div>
    </ReUI>
  )
}

export function htmlBlockAssets(data: Record<string, unknown>) {
  const out: string[] = []
  if (typeof data.file === 'string') out.push(data.file)
  const html = String(data.html ?? '')
  for (const match of html.matchAll(/<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
    out.push(match[1] ?? '')
  }
  return out
}

export function registerHtmlBlocks(blockEditor: BlockEditorService) {
  const disposeDirect = blockEditor.registerBlock({
    kind: 'html',
    plugin: name,
    get label() {
      return tEditor('html.staticLabel')
    },
    blockType: BASIC_BLOCK_TYPE,
    get blockTypeLabel() {
      return tEditor('slash.basicGroup')
    },
    get hint() {
      return tEditor('html.staticHint')
    },
    aliases: ['html', 'static html', 'html直', '静态html', '排版', '直接渲染', '静态渲染', '静态演示'],
    assets: htmlBlockAssets,
    defaults: () => ({ file: newHtmlFile(), deck: true, title: tEditor('html.staticLabel') }),
    View: HtmlDirectCard,
  })
  const disposeFrame = blockEditor.registerBlock({
    kind: 'htmlframe',
    plugin: name,
    get label() {
      return tEditor('html.dynamicLabel')
    },
    blockType: BASIC_BLOCK_TYPE,
    get blockTypeLabel() {
      return tEditor('slash.basicGroup')
    },
    get hint() {
      return tEditor('html.dynamicHint')
    },
    aliases: ['iframe', 'htmlf', 'frame', 'htmlframe', 'dynamic html', '小网页', '动态html', '动态演示'],
    assets: htmlBlockAssets,
    defaults: () => ({ file: newHtmlFile(), height: 400, deck: true, title: tEditor('html.dynamicLabel') }),
    View: HtmlFrameCard,
  })
  return () => {
    disposeDirect()
    disposeFrame()
  }
}
