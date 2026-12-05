import { apiFetch } from '@biu/biu-ui/api-client'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { autoUpdate, computePosition, flip, offset, shift, type VirtualElement } from '@floating-ui/dom'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ArrowPathIcon, ArrowUpIcon, SparklesIcon } from '@heroicons/react/16/solid'
import { resolveSessionMascot, SidebarMascot } from '@biu/public-mascot'
import { useCordisService } from '@biu/web-slots'
import { matchesEditorHotkey, type HotkeyEventLike } from './editor-hotkeys.ts'

type SessionListEntry = {
  id: string
  title?: string
  mascot?: { shape: string; color: string; eye?: number }
}

type SessionViewLike = {
  get?: () => { sessionId?: string | null; sessions?: SessionListEntry[] }
  subscribe?: (fn: () => void) => () => void
}

type GlobalAgentSnapshot = {
  sessionId: string
  title: string
  mascot?: { shape: string; color: string; eye?: number }
}

let boundCtx: { get?: (key: string) => unknown } | null = null

export function bindInlineEditSessionView(ctx: { get?: (key: string) => unknown } | null) {
  boundCtx = ctx
}

function getSessionView(): SessionViewLike | undefined {
  try {
    return boundCtx?.get?.('sessionView') as SessionViewLike | undefined
  } catch {
    return undefined
  }
}

function readAgentFromView(
  view: SessionViewLike | undefined,
  prev: GlobalAgentSnapshot | null,
): GlobalAgentSnapshot | null {
  const state = view?.get?.()
  const sessionId = String(state?.sessionId ?? '').trim()
  if (!sessionId) return null
  const hit = state?.sessions?.find((item) => item.id === sessionId)
  const title = String(hit?.title ?? '').trim()
  const mascot = hit?.mascot
  if (
    prev &&
    prev.sessionId === sessionId &&
    prev.title === title &&
    prev.mascot?.shape === mascot?.shape &&
    prev.mascot?.color === mascot?.color &&
    prev.mascot?.eye === mascot?.eye
  ) {
    return prev
  }
  return { sessionId, title, ...(mascot ? { mascot } : {}) }
}

function useInlineEditAgent(): GlobalAgentSnapshot | null {
  const scopedView = useCordisService<SessionViewLike>('sessionView')
  const view = scopedView ?? getSessionView()
  const cacheRef = useRef<GlobalAgentSnapshot | null>(null)
  const subscribe = useCallback(
    (fn: () => void) => {
      if (!view?.subscribe) return () => undefined
      return view.subscribe(fn)
    },
    [view],
  )
  const getSnapshot = useCallback(() => {
    const next = readAgentFromView(view, cacheRef.current)
    cacheRef.current = next
    return next
  }, [view])
  return useSyncExternalStore(subscribe, getSnapshot, () => null)
}

export function isInlineEditHotkey(event: HotkeyEventLike) {
  return matchesEditorHotkey(event, 'Mod+k')
}

export type InlineEditAnchorRect = {
  top: number
  bottom: number
  left: number
  right: number
}

export type InlineEditTarget = {
  from: number
  to: number
  selection: string
  before: string
  after: string
  top: number
  left: number
  rect?: InlineEditAnchorRect
}

export async function requestInlineEdit(
  payload: {
    instruction: string
    selection: string
    before: string
    after: string
    title?: string
    sessionId?: string
  },
  signal?: AbortSignal,
): Promise<string> {
  const res = await apiFetch('/api/editor/inline-edit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; text?: string; error?: string }
  if (!res.ok || !data.ok || typeof data.text !== 'string') {
    throw new Error(data.error || `原地修改失败 (${res.status})`)
  }
  return data.text
}

async function executeInlineEdit(
  params: Parameters<typeof requestInlineEdit>[0],
  signal: AbortSignal,
): Promise<{ status: 'ok'; text: string } | { status: 'aborted' } | { status: 'error'; error: string }> {
  try {
    const next = await requestInlineEdit(params, signal)
    if (signal.aborted) return { status: 'aborted' }
    return { status: 'ok', text: next }
  } catch (err) {
    if (signal.aborted) return { status: 'aborted' }
    return { status: 'error', error: err instanceof Error ? err.message : String(err) }
  }
}

function resolveInlineEditRect(target: InlineEditTarget): InlineEditAnchorRect {
  if (target.rect) return target.rect
  const bottom = Math.max(0, target.top - 8)
  return {
    top: Math.max(0, bottom - 20),
    bottom,
    left: target.left,
    right: target.left,
  }
}

function inlineEditWidth() {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  return Math.min(520, Math.max(280, vw - 24))
}

export function InlineEditPopover({
  target,
  title,
  anchorRef,
  onApply,
  onClose,
}: {
  target: InlineEditTarget
  title?: string
  anchorRef?: RefObject<Element | null>
  onApply: (text: string, target: InlineEditTarget) => void
  onClose: () => void
}) {
  const agent = useInlineEditAgent()
  const [instruction, setInstruction] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pos, setPos] = useState<{ top: number; left: number; width: number }>(() => ({
    top: Math.round(target.top),
    left: Math.round(target.left),
    width: inlineEditWidth(),
  }))
  const [resolvedAnchor, setResolvedAnchor] = useState<Element | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    inputRef.current?.focus()
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  useLayoutEffect(() => {
    const next = anchorRef?.current ?? null
    setResolvedAnchor((prev) => (prev === next ? prev : next))
  }, [anchorRef])

  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const rect = resolveInlineEditRect(target)
    const virtualRef: VirtualElement = {
      getBoundingClientRect: () => ({
        x: rect.left,
        y: rect.top,
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: Math.max(0, rect.right - rect.left),
        height: Math.max(0, rect.bottom - rect.top),
      }),
    }
    let cancelled = false
    const update = () => {
      const width = inlineEditWidth()
      const rootBoundary =
        typeof document !== 'undefined' &&
        typeof window !== 'undefined' &&
        (document.documentElement.clientHeight === 0 || document.documentElement.clientWidth === 0)
          ? { x: 0, y: 0, width: window.innerWidth || 1280, height: window.innerHeight || 800 }
          : undefined
      void computePosition(virtualRef, el, {
        placement: 'bottom-start',
        strategy: 'fixed',
        middleware: [
          offset(8),
          flip({ padding: 12, crossAxis: false, ...(rootBoundary ? { rootBoundary } : {}) }),
          shift({ padding: 12, ...(rootBoundary ? { rootBoundary } : {}) }),
        ],
      }).then(({ x, y }) => {
        if (cancelled) return
        const nextLeft = Math.round(x)
        const nextTop = Math.round(y)
        setPos((prev) =>
          prev.top === nextTop && prev.left === nextLeft && prev.width === width
            ? prev
            : { top: nextTop, left: nextLeft, width },
        )
      })
    }
    const stop = autoUpdate(virtualRef, el, update)
    return () => {
      cancelled = true
      stop()
    }
  }, [target])

  const submit = async () => {
    const prompt = instruction.trim()
    if (!prompt || busy) return
    setBusy(true)
    setError('')
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const result = await executeInlineEdit(
      {
        instruction: prompt,
        selection: target.selection,
        before: target.before,
        after: target.after,
        title,
        ...(agent?.sessionId ? { sessionId: agent.sessionId } : {}),
      },
      ctrl.signal,
    )
    if (result.status === 'ok') onApply(result.text, target)
    else if (result.status === 'error') setError(result.error)
    if (abortRef.current === ctrl) abortRef.current = null
    setBusy(false)
  }

  const cancel = () => {
    abortRef.current?.abort()
    onClose()
  }

  const zIndex = overlayZ(OVERLAY_Z.float, resolvedAnchor)
  const portalRoot = overlayPortalRoot(resolvedAnchor)
  const popover = (
    <HeadlessDismiss
      onDismiss={() => {
        if (!busy) cancel()
      }}
      insideRef={boxRef}
      onEscapeKeyDown={(event) => {
        if (event.isComposing || busy) event.preventDefault()
      }}
    >
      <div
        ref={boxRef}
        className="editor-inline-edit"
        data-testid="editor-inline-edit"
        role="dialog"
        aria-label="原地修改"
        style={{ top: pos.top, left: pos.left, width: pos.width, zIndex }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="editor-inline-edit-row">
          <span className="editor-inline-edit-avatar" title={agent?.title || 'AI 助手'}>
            {agent?.sessionId ? (
              <SidebarMascot
                size={20}
                sessionId={agent.sessionId}
                identity={resolveSessionMascot(agent.sessionId, agent.mascot)}
                animate={busy}
                title=""
              />
            ) : (
              <SparklesIcon className="editor-inline-edit-icon" aria-hidden />
            )}
          </span>
          <input
            ref={inputRef}
            type="text"
            className="editor-inline-edit-input"
            placeholder={target.selection ? '输入修改指令…' : '输入要生成的内容…'}
            aria-label="原地修改指令"
            value={instruction}
            disabled={busy}
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void submit()
              }
            }}
          />
          <button
            type="button"
            className="editor-inline-edit-submit"
            aria-label="发送"
            disabled={!instruction.trim() || busy}
            onClick={() => void submit()}
          >
            {busy ? (
              <ArrowPathIcon className="editor-inline-edit-spin" aria-hidden />
            ) : (
              <ArrowUpIcon className="size-[14px]" aria-hidden />
            )}
          </button>
        </div>
        {error ? <div className="editor-inline-edit-error" role="alert">{error}</div> : null}
      </div>
    </HeadlessDismiss>
  )

  return portalRoot ? createPortal(popover, portalRoot) : popover
}
