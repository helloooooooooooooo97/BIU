import { apiFetch } from '@biu/biu-ui/api-client'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowPathIcon,
  ArrowUpIcon,
  SparklesIcon,
  StopIcon,
} from '@heroicons/react/16/solid'
import { resolveSessionMascot, SidebarMascot } from '@biu/public-mascot'
import { useCordisService } from '@biu/web-slots'
import { bindFloatingRect } from './comment-panel.tsx'
import { computeInlineEditDiffStats } from './inline-edit-diff-plugin.ts'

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

export type InlineEditPreviewUpdate = {
  proposedText: string
  streaming: boolean
}

export type InlineEditRequestPayload = {
  instruction: string
  selection: string
  before: string
  after: string
  title?: string
  sessionId?: string
  previousDraft?: string
  previousInstruction?: string
  stream?: boolean
}

async function consumeSseInlineEdit(
  res: Response,
  onDelta?: (accumulated: string) => void,
): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) throw new Error('原地修改流读取失败')
  const decoder = new TextDecoder()
  let buffer = ''
  let accumulated = ''
  let doneText: string | null = null

  const processFrame = (frame: string) => {
    const lines = frame.split(/\r?\n/)
    const dataLines: string[] = []
    for (const line of lines) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (!dataLines.length) return
    const raw = dataLines.join('\n').trim()
    if (!raw) return
    let parsed: { type?: string; text?: string; error?: string } | null = null
    try {
      parsed = JSON.parse(raw) as { type?: string; text?: string; error?: string }
    } catch {
      return
    }
    if (parsed.type === 'delta' && typeof parsed.text === 'string') {
      accumulated += parsed.text
      onDelta?.(accumulated)
    } else if (parsed.type === 'done' && typeof parsed.text === 'string') {
      doneText = parsed.text
    } else if (parsed.type === 'error') {
      throw new Error(parsed.error || '原地修改失败')
    }
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let sep = buffer.indexOf('\n\n')
      while (sep >= 0) {
        const frame = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        processFrame(frame)
        sep = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) processFrame(buffer)
  } finally {
    reader.releaseLock()
  }

  if (doneText !== null) return doneText
  const trimmed = accumulated.trim()
  if (!trimmed) throw new Error('模型没有返回修改结果')
  return trimmed
}

export async function requestInlineEdit(
  payload: InlineEditRequestPayload,
  signal?: AbortSignal,
  onDelta?: (accumulated: string) => void,
): Promise<string> {
  const res = await apiFetch('/api/editor/inline-edit', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream, application/json',
    },
    body: JSON.stringify({ ...payload, stream: true }),
    signal,
  })
  const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase()
  if (res.ok && contentType.includes('text/event-stream') && res.body) {
    return consumeSseInlineEdit(res, onDelta)
  }
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; text?: string; error?: string }
  if (!res.ok || !data.ok || typeof data.text !== 'string') {
    throw new Error(data.error || `原地修改失败 (${res.status})`)
  }
  return data.text
}

async function executeInlineEdit(
  params: InlineEditRequestPayload,
  signal: AbortSignal,
  onDelta?: (accumulated: string) => void,
): Promise<{ status: 'ok'; text: string } | { status: 'aborted' } | { status: 'error'; error: string }> {
  try {
    const next = await requestInlineEdit(params, signal, onDelta)
    if (signal.aborted) return { status: 'aborted' }
    return { status: 'ok', text: next }
  } catch (err) {
    if (signal.aborted) return { status: 'aborted' }
    return { status: 'error', error: err instanceof Error ? err.message : String(err) }
  }
}

function ReturnKeyIcon() {
  return (
    <svg
      className="editor-inline-edit-kbd-icon"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.5 2.5v3.25a1.5 1.5 0 0 1-1.5 1.5H2.75" />
      <path d="M5 5 2.5 7.25 5 9.5" />
    </svg>
  )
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

/** 审阅/流式态动态读取正文内所有 diff 节点的联合包围盒，避免浮层压在展开的新增正文上。 */
function resolveLiveDiffAnchorRect(
  target: InlineEditTarget,
  anchorEl: Element | null,
  activeDiff: boolean,
): InlineEditAnchorRect {
  const base = resolveInlineEditRect(target)
  if (!activeDiff || !anchorEl) return base
  const nodes = anchorEl.querySelectorAll('[data-inline-diff], .editor-inline-diff-del-block')
  if (!nodes.length) return base
  let top = Infinity
  let left = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const node of nodes) {
    const r = node.getBoundingClientRect()
    if (r.width === 0 && r.height === 0) continue
    if (r.top < top) top = r.top
    if (r.left < left) left = r.left
    if (r.right > right) right = r.right
    if (r.bottom > bottom) bottom = r.bottom
  }
  if (!Number.isFinite(top) || !Number.isFinite(bottom)) return base
  return { top, left, right, bottom }
}

function inlineEditWidth() {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  return Math.min(520, Math.max(300, vw - 24))
}

function isMacPlatform() {
  if (typeof navigator === 'undefined') return true
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '')
}

type InlineEditPhase = 'prompt' | 'streaming' | 'review'

export function InlineEditPopover({
  target,
  title,
  anchorRef,
  onPreviewChange,
  onApply,
  onClose,
}: {
  target: InlineEditTarget
  title?: string
  anchorRef?: RefObject<Element | null>
  onPreviewChange?: (preview: InlineEditPreviewUpdate | null) => void
  onApply: (text: string, target: InlineEditTarget) => void
  onClose: () => void
}) {
  const agent = useInlineEditAgent()
  const [phase, setPhase] = useState<InlineEditPhase>('prompt')
  const [instruction, setInstruction] = useState('')
  const [lastInstruction, setLastInstruction] = useState('')
  const [proposedText, setProposedText] = useState('')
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
  const prevDraftBeforeStreamRef = useRef<string>('')
  const onPreviewChangeRef = useRef(onPreviewChange)
  useLayoutEffect(() => {
    onPreviewChangeRef.current = onPreviewChange
  }, [onPreviewChange])

  const modKey = useMemo(() => (isMacPlatform() ? '⌘' : 'Ctrl+'), [])
  const diffStats = useMemo(
    () => (phase === 'review' ? computeInlineEditDiffStats(target.selection, proposedText) : null),
    [phase, target.selection, proposedText],
  )

  useEffect(() => {
    inputRef.current?.focus()
    return () => {
      abortRef.current?.abort()
      onPreviewChangeRef.current?.(null)
    }
  }, [])

  useEffect(() => {
    if (phase === 'review' || phase === 'prompt') {
      inputRef.current?.focus()
    }
  }, [phase])

  useLayoutEffect(() => {
    const next = anchorRef?.current ?? null
    setResolvedAnchor((prev) => (prev === next ? prev : next))
  }, [anchorRef])

  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const activeDiff = phase !== 'prompt'
    return bindFloatingRect(
      () => resolveLiveDiffAnchorRect(target, resolvedAnchor, activeDiff),
      el,
      (nextLeft, nextTop) => {
        const width = inlineEditWidth()
        setPos((prev) =>
          prev.top === nextTop && prev.left === nextLeft && prev.width === width
            ? prev
            : { top: nextTop, left: nextLeft, width },
        )
      },
      activeDiff ? 'top-start' : 'bottom-start',
    )
  }, [target, resolvedAnchor, phase, proposedText])

  const accept = useCallback(() => {
    if (phase !== 'review' || !proposedText) return
    abortRef.current?.abort()
    onPreviewChangeRef.current?.(null)
    onApply(proposedText, target)
  }, [phase, proposedText, onApply, target])

  const reject = useCallback(() => {
    abortRef.current?.abort()
    onPreviewChangeRef.current?.(null)
    onClose()
  }, [onClose])

  const stopStreaming = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    const restoredDraft = prevDraftBeforeStreamRef.current
    if (restoredDraft) {
      setProposedText(restoredDraft)
      setPhase('review')
      onPreviewChangeRef.current?.({ proposedText: restoredDraft, streaming: false })
    } else {
      setProposedText('')
      setPhase('prompt')
      onPreviewChangeRef.current?.(null)
    }
  }, [])

  const agentSessionId = agent?.sessionId

  const runRequest = useCallback(
    async (
      promptText: string,
      followUp?: { previousDraft: string; previousInstruction?: string },
    ) => {
      const prompt = promptText.trim()
      if (!prompt || phase === 'streaming') return
      prevDraftBeforeStreamRef.current = followUp?.previousDraft ?? ''
      setPhase('streaming')
      setError('')
      setLastInstruction(prompt)
      setProposedText('')
      onPreviewChangeRef.current?.({ proposedText: '', streaming: true })

      const ctrl = new AbortController()
      abortRef.current = ctrl
      const result = await executeInlineEdit(
        {
          instruction: prompt,
          selection: target.selection,
          before: target.before,
          after: target.after,
          title,
          ...(agentSessionId ? { sessionId: agentSessionId } : {}),
          ...(followUp?.previousDraft ? { previousDraft: followUp.previousDraft } : {}),
          ...(followUp?.previousInstruction ? { previousInstruction: followUp.previousInstruction } : {}),
        },
        ctrl.signal,
        (accumulated) => {
          if (ctrl.signal.aborted) return
          setProposedText(accumulated)
          onPreviewChangeRef.current?.({ proposedText: accumulated, streaming: true })
        },
      )
      if (abortRef.current === ctrl) abortRef.current = null

      if (result.status === 'ok') {
        setProposedText(result.text)
        setInstruction('')
        setPhase('review')
        onPreviewChangeRef.current?.({ proposedText: result.text, streaming: false })
        return
      }
      if (result.status === 'error') {
        setError(result.error)
        const restoredDraft = prevDraftBeforeStreamRef.current
        if (restoredDraft) {
          setProposedText(restoredDraft)
          setPhase('review')
          onPreviewChangeRef.current?.({ proposedText: restoredDraft, streaming: false })
        } else {
          setProposedText('')
          setPhase('prompt')
          onPreviewChangeRef.current?.(null)
        }
      }
    },
    [phase, target, title, agentSessionId],
  )

  const submit = useCallback(() => {
    const prompt = instruction.trim()
    if (!prompt) {
      if (phase === 'review') accept()
      return
    }
    if (phase === 'review' && proposedText) {
      void runRequest(prompt, { previousDraft: proposedText, previousInstruction: lastInstruction })
    } else {
      void runRequest(prompt)
    }
  }, [instruction, phase, accept, proposedText, lastInstruction, runRequest])

  const retry = useCallback(() => {
    if (!lastInstruction || phase === 'streaming') return
    void runRequest(lastInstruction)
  }, [lastInstruction, phase, runRequest])

  // Cursor 快捷键：审阅态 ⌘↩ 接受 / ⌘⌫ 或 Esc 拒绝；流式生成中 Esc 停止
  useEffect(() => {
    if (phase === 'prompt') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return
      const mod = event.metaKey || event.ctrlKey
      if (phase === 'streaming') {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          stopStreaming()
        }
        return
      }
      if (phase === 'review') {
        if (mod && event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          accept()
          return
        }
        if ((mod && event.key === 'Backspace') || event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          reject()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [phase, accept, reject, stopStreaming])

  const busy = phase === 'streaming'
  const zIndex = overlayZ(OVERLAY_Z.float, resolvedAnchor)
  const portalRoot = overlayPortalRoot(resolvedAnchor)
  const popover = (
    <HeadlessDismiss
      onDismiss={() => {
        if (phase === 'prompt') reject()
      }}
      insideRef={boxRef}
      onEscapeKeyDown={(event) => {
        if (event.isComposing || phase !== 'prompt') event.preventDefault()
      }}
    >
      <div
        ref={boxRef}
        className={`editor-inline-edit${phase === 'review' ? ' is-review' : ''}`}
        data-testid="editor-inline-edit"
        data-phase={phase}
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
            placeholder={
              phase === 'review'
                ? '继续微调，或直接回车接受…'
                : busy
                  ? '正在生成修改…'
                  : target.selection
                    ? '输入修改指令…'
                    : '输入要生成的内容…'
            }
            aria-label="原地修改指令"
            value={instruction}
            disabled={busy}
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
                e.preventDefault()
                submit()
              }
            }}
          />
          {busy ? (
            <button
              type="button"
              className="editor-inline-edit-stop"
              aria-label="停止生成"
              title="停止生成 (Esc)"
              onClick={stopStreaming}
            >
              <StopIcon className="size-[13px]" aria-hidden />
            </button>
          ) : (
            <button
              type="button"
              className="editor-inline-edit-submit"
              aria-label={phase === 'review' ? '继续调整' : '发送'}
              disabled={!instruction.trim()}
              onClick={submit}
            >
              <ArrowUpIcon className="size-[14px]" aria-hidden />
            </button>
          )}
        </div>

        {busy ? (
          <div className="editor-inline-edit-bar" data-testid="editor-inline-edit-streaming">
            <span className="editor-inline-edit-status">
              <ArrowPathIcon className="editor-inline-edit-spin" aria-hidden />
              正在原地生成对比…
            </span>
            <button type="button" className="editor-inline-edit-btn is-reject" onClick={stopStreaming}>
              停止
              <kbd className="editor-inline-edit-kbd">Esc</kbd>
            </button>
          </div>
        ) : null}

        {phase === 'review' ? (
          <div className="editor-inline-edit-bar" data-testid="editor-inline-edit-review-bar">
            <div className="editor-inline-edit-bar-left">
              {diffStats && (diffStats.added > 0 || diffStats.removed > 0) ? (
                <span
                  className="editor-inline-edit-stats"
                  data-testid="editor-inline-edit-stats"
                  title={
                    [
                      diffStats.added > 0 ? `新增 ${diffStats.added} ${diffStats.mode === 'line' ? '段' : '字'}` : '',
                      diffStats.removed > 0 ? `删除 ${diffStats.removed} ${diffStats.mode === 'line' ? '段' : '字'}` : '',
                    ]
                      .filter(Boolean)
                      .join('，')
                  }
                >
                  {diffStats.added > 0 ? <span className="is-add">+{diffStats.added}</span> : null}
                  {diffStats.removed > 0 ? <span className="is-del">−{diffStats.removed}</span> : null}
                  <span className="is-unit">{diffStats.mode === 'line' ? '段' : '字'}</span>
                </span>
              ) : null}
              <button
                type="button"
                className="editor-inline-edit-btn is-subtle"
                aria-label="重新生成"
                onClick={retry}
              >
                <ArrowPathIcon className="size-[12px]" aria-hidden />
                重试
              </button>
            </div>
            <div className="editor-inline-edit-bar-right">
              <button
                type="button"
                className="editor-inline-edit-btn is-reject"
                data-testid="editor-inline-edit-reject"
                onClick={reject}
              >
                拒绝
                <kbd className="editor-inline-edit-kbd">Esc</kbd>
              </button>
              <button
                type="button"
                className="editor-inline-edit-btn is-accept"
                data-testid="editor-inline-edit-accept"
                onClick={accept}
              >
                接受
                <kbd className="editor-inline-edit-kbd">
                  <span>{modKey}</span>
                  <ReturnKeyIcon />
                </kbd>
              </button>
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="editor-inline-edit-error" role="alert">
            {error}
          </div>
        ) : null}
      </div>
    </HeadlessDismiss>
  )

  return portalRoot ? createPortal(popover, portalRoot) : popover
}
