import { apiFetch } from '@biu/web-client/api-client'
import { memo, useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import type { NodeViewProps } from '@tiptap/react'
import { NodeViewWrapper } from '@tiptap/react'
import { useT } from '@biu/public-i18n/react'
import { pageFileUrl, pageResourcePath } from './sandbox/page-file.ts'
import { blockDataUnchanged } from './page-block-meta.ts'
import { PagePluginSurface, pagePluginHostAttrs, useBindPagePlugin, usePagePluginResolve } from './page-plugin-host.tsx'
import { EDITOR_I18N_NS } from './locales/index.ts'

export { PageBlockMissing } from './page-plugin-host.tsx'

function assetName(file: string) {
  return file.replace(/^assets\//, '')
}

async function copyPageAsset(from: string, to: string) {
  const src = assetName(from)
  const dest = assetName(to)
  const path = pageResourcePath()
  const res = await apiFetch(pageFileUrl(src, { path }))
  const text = res.ok ? await res.text() : ''
  const jsonName = /\.json$/i.test(dest)
  let body = text
  let type = 'text/plain; charset=utf-8'
  if (jsonName) {
    type = 'application/json'
    if (!text) body = JSON.stringify({ elements: [], appState: { theme: 'dark' }, files: {} })
    else {
      try {
        JSON.parse(text)
        body = text
      } catch {
        body = JSON.stringify({ elements: [], appState: { theme: 'dark' }, files: {} })
      }
    }
  } else if (/\.html?$/i.test(dest)) {
    type = 'text/html; charset=utf-8'
  }
  await apiFetch(pageFileUrl(dest, { path }), {
    method: 'PUT',
    headers: { 'Content-Type': type, ...(path ? { 'x-biu-resource-path': path } : {}) },
    body,
  })
}

function samePageBlockProps(prev: NodeViewProps, next: NodeViewProps) {
  return (
    prev.selected === next.selected &&
    prev.node.attrs.kind === next.node.attrs.kind &&
    prev.node.attrs.plugin === next.node.attrs.plugin &&
    prev.node.attrs.id === next.node.attrs.id &&
    (prev.node.attrs.data === next.node.attrs.data ||
      JSON.stringify(prev.node.attrs.data) === JSON.stringify(next.node.attrs.data)) &&
    prev.editor.isEditable === next.editor.isEditable
  )
}

const DEFAULT_LAZY_BLOCK_HEIGHT = 200

function initialLazyBlockHeight(data: Record<string, unknown>): number {
  const raw = data.height
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 44) return Math.round(raw)
  if (typeof raw === 'string') {
    const match = /^(\d+(?:\.\d+)?)px$/i.exec(raw.trim())
    if (match) {
      const parsed = Number(match[1])
      if (Number.isFinite(parsed) && parsed >= 44) return Math.round(parsed)
    }
  }
  return DEFAULT_LAZY_BLOCK_HEIGHT
}

export const PageBlockView = memo(function PageBlockView({ node, updateAttributes, editor, getPos, selected }: NodeViewProps) {
  const t = useT(EDITOR_I18N_NS)
  const kind = String(node.attrs.kind ?? 'card')
  const plugin = String(node.attrs.plugin ?? '').trim()
  const data = (node.attrs.data && typeof node.attrs.data === 'object' ? node.attrs.data : {}) as Record<string, unknown>
  const cloneFrom = typeof data.cloneFrom === 'string' ? data.cloneFrom : ''
  const file = typeof data.file === 'string' ? data.file : ''
  const blockId = String(node.attrs.id ?? '').trim()
  const { spec, View, phase } = usePagePluginResolve(kind, plugin)
  const hostRef = useBindPagePlugin(plugin)
  const canObserve = typeof IntersectionObserver === 'function'
  const [inView, setInView] = useState(() => !canObserve || Boolean(selected) || Boolean(cloneFrom))
  const [placeholderHeight, setPlaceholderHeight] = useState(() => initialLazyBlockHeight(data))
  const lastHeightRef = useRef(placeholderHeight)
  const mounted = inView || Boolean(selected) || Boolean(cloneFrom) || !canObserve
  const dataRef = useRef(data)
  const updateAttributesRef = useRef(updateAttributes)
  useEffect(() => {
    dataRef.current = data
    updateAttributesRef.current = updateAttributes
  }, [data, updateAttributes])

  useEffect(() => {
    if (!canObserve) return
    const el = hostRef.current
    if (!el) return
    const observeTarget = el.closest('.react-renderer') ?? el
    const rememberHeight = () => {
      const measured = Math.round(el.getBoundingClientRect().height || el.offsetHeight || 0)
      if (measured > 0) {
        lastHeightRef.current = measured
        const outer = el.closest('.react-renderer')
        if (outer instanceof HTMLElement) {
          outer.style.setProperty('--biu-block-intrinsic-h', `${measured}px`)
        }
      }
    }
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1]
        if (!entry) return
        if (entry.isIntersecting) {
          setInView(true)
        } else {
          rememberHeight()
          setPlaceholderHeight(lastHeightRef.current)
          setInView(false)
        }
      },
      { rootMargin: '400px 0px' },
    )
    io.observe(observeTarget)
    return () => io.disconnect()
  }, [canObserve, hostRef])

  useEffect(() => {
    if (!mounted) return
    const el = hostRef.current
    if (!el) return
    const recordHeight = () => {
      const measured = Math.round(el.getBoundingClientRect().height || el.offsetHeight || 0)
      if (measured > 0) {
        lastHeightRef.current = measured
        const outer = el.closest('.react-renderer')
        if (outer instanceof HTMLElement) {
          outer.style.setProperty('--biu-block-intrinsic-h', `${measured}px`)
        }
      }
    }
    recordHeight()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(recordHeight)
    ro.observe(el)
    return () => ro.disconnect()
  }, [mounted, hostRef])

  const update = useCallback((patch: Record<string, unknown>, opts?: { replace?: boolean }) => {
    const current = dataRef.current
    const next = opts?.replace ? { ...patch } : { ...current, ...patch }
    if (!Object.prototype.hasOwnProperty.call(patch, 'title') && typeof current.title === 'string') {
      next.title = current.title
    }
    if (blockDataUnchanged(current, next)) return
    updateAttributesRef.current({ data: next })
  }, [])

  useEffect(() => {
    if (!cloneFrom || !file) return
    let gone = false
    void copyPageAsset(cloneFrom, file).then(() => {
      if (gone) return
      update({ cloneFrom: undefined })
    })
    return () => {
      gone = true
    }
  }, [cloneFrom, file, update])

  const onMouseDown = (event: MouseEvent) => {
    if (!editor.isEditable || editor.isDestroyed) return
    if (event.target instanceof Element && event.target.closest('textarea, input, select, button, a, .page-slide-bar, .page-block-expand-nav, .page-block-handle')) return
    // Pick overlay owns the click. Node selection here becomes a fence pick
    // and hides the block. Shadow internals are resolved by pick, not TipTap.
    if (document.documentElement.classList.contains('pick-mode')) return
    const pos = getPos()
    if (typeof pos !== 'number') return
    editor.chain().setNodeSelection(pos).run()
  }

  return (
    <NodeViewWrapper
      ref={hostRef}
      {...pagePluginHostAttrs({
        kind,
        plugin,
        blockId,
        label: spec?.label || kind,
        testId: `page-block-${kind}`,
      })}
      style={mounted ? undefined : { minHeight: `${placeholderHeight}px` }}
      contentEditable={false}
      onMouseDown={onMouseDown}
    >
      {mounted ? (
        <PagePluginSurface
          kind={kind}
          plugin={plugin}
          data={data}
          update={update}
          writable
          selected={selected}
          View={View}
          phase={phase}
          pending={cloneFrom ? <div className="page-block-missing">{t('plugin.copyingAsset')}</div> : null}
        />
      ) : null}
    </NodeViewWrapper>
  )
}, samePageBlockProps)
