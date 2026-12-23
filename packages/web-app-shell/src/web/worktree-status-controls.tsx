import {
  memo,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { useI18n } from '@biu/public-i18n/react'
import {
  ArrowPathIcon,
  CheckIcon,
  ChevronLeftIcon,
  CodeBracketIcon,
} from '@heroicons/react/16/solid'
import { useFloatingPosition } from '@biu/biu-ui/floating-position'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { apiFetch } from '@biu/web-client/api-client'
import type { GitWorktreeStatus, SessionWorktreeGroup } from '@biu/web-session-view'
import { chromeIcon } from './chrome-icon.ts'
import './locales/index.ts'

export interface WorktreeStatusOverride {
  worktreeStatus?: GitWorktreeStatus
  targetBranch?: string
  aheadCount?: number
}

export type WorktreeMenuAnchor =
  | { kind: 'element'; element: HTMLElement }
  | { kind: 'point'; x: number; y: number }

export function formatWorktreeStatusSummary(
  status: GitWorktreeStatus,
  targetBranch: string | undefined,
  aheadCount: number | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const target = targetBranch?.trim()
  const count = typeof aheadCount === 'number' && aheadCount > 0 ? aheadCount : undefined

  if (status === 'removed') {
    return t('sidebar.worktree.status.removed')
  }
  if (status === 'dirty') {
    return target
      ? t('sidebar.worktree.status.dirtyWithTarget', { target })
      : t('sidebar.worktree.status.dirty')
  }
  if (status === 'merged') {
    return target
      ? t('sidebar.worktree.status.mergedWithTarget', { target })
      : t('sidebar.worktree.status.merged')
  }
  if (status === 'clean') {
    return target
      ? t('sidebar.worktree.status.cleanWithTarget', { target })
      : t('sidebar.worktree.status.clean')
  }
  // unmerged
  if (target && count !== undefined) {
    return t('sidebar.worktree.status.unmergedWithTargetCount', { target, count })
  }
  if (target) {
    return t('sidebar.worktree.status.unmergedWithTarget', { target })
  }
  if (count !== undefined) {
    return t('sidebar.worktree.status.unmergedCount', { count })
  }
  return t('sidebar.worktree.status.unmerged')
}

function WorktreeStatusGlyph({ status }: { status: GitWorktreeStatus }) {
  if (status === 'dirty') {
    return (
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className="sidebar-worktree-status-svg">
        <circle cx="8" cy="8" r="3.25" fill="currentColor" />
      </svg>
    )
  }
  if (status === 'unmerged') {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="sidebar-worktree-status-svg"
      >
        <path d="M8 12.25V3.75" />
        <path d="M4.5 7 8 3.5 11.5 7" />
      </svg>
    )
  }
  if (status === 'merged') {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="sidebar-worktree-status-svg"
      >
        <path d="M3.5 8.5 6.5 11.5 12.5 4.75" />
      </svg>
    )
  }
  if (status === 'removed') {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        aria-hidden="true"
        className="sidebar-worktree-status-svg"
      >
        <circle cx="8" cy="8" r="5" />
        <path d="M4.5 11.5 11.5 4.5" />
      </svg>
    )
  }
  // clean: subtle hollow ring
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      aria-hidden="true"
      className="sidebar-worktree-status-svg"
    >
      <circle cx="8" cy="8" r="3.5" />
    </svg>
  )
}

export function WorktreeMoreDotsGlyph() {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className="size-4 shrink-0">
      <circle cx="3.5" cy="8" r="1.35" />
      <circle cx="8" cy="8" r="1.35" />
      <circle cx="12.5" cy="8" r="1.35" />
    </svg>
  )
}

const TOOLTIP_CLOSE_DELAY_MS = 120

/**
 * Restrained inline worktree delivery-status icon (24×24px button, 16×16px icon, zero inline text)
 * with a rich, hoverable, Escape-dismissible floating tooltip popover showing
 * full status details, target branch, ahead count, and quick-action hint.
 */
export const WorktreeStatusBadge = memo(function WorktreeStatusBadge({
  status,
  targetBranch,
  aheadCount,
  branch,
  canConfigure,
  onOpenMenu,
}: {
  status: GitWorktreeStatus
  targetBranch?: string
  aheadCount?: number
  branch?: string
  canConfigure: boolean
  onOpenMenu?: (anchor: HTMLElement) => void
}) {
  const { t } = useI18n('shell')
  const tooltipId = useId()
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const tooltipRef = useRef<HTMLDivElement | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const [open, setOpen] = useState(false)

  const summary = formatWorktreeStatusSummary(status, targetBranch, aheadCount, t)

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const openTip = useCallback(() => {
    clearCloseTimer()
    setOpen(true)
  }, [clearCloseTimer])

  const scheduleCloseTip = useCallback(() => {
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setOpen(false)
    }, TOOLTIP_CLOSE_DELAY_MS)
  }, [clearCloseTimer])

  useEffect(() => clearCloseTimer, [clearCloseTimer])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        clearCloseTimer()
        setOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [clearCloseTimer, open])

  const pos = useFloatingPosition(open ? triggerRef.current : null, tooltipRef, {
    placement: 'right-start',
    offset: 8,
    padding: 8,
    enabled: open,
  })

  const portalRoot =
    typeof document !== 'undefined' ? (overlayPortalRoot(triggerRef.current) ?? document.body) : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`sidebar-worktree-status-indicator is-${status}`}
        data-testid="sidebar-worktree-status"
        data-worktree-status={status}
        {...(targetBranch ? { 'data-target-branch': targetBranch } : {})}
        {...(typeof aheadCount === 'number' ? { 'data-ahead-count': String(aheadCount) } : {})}
        aria-label={summary}
        aria-describedby={open ? tooltipId : undefined}
        title={summary}
        onMouseEnter={openTip}
        onMouseLeave={scheduleCloseTip}
        onFocus={openTip}
        onBlur={scheduleCloseTip}
        onClick={(event) => {
          event.stopPropagation()
          clearCloseTimer()
          setOpen(false)
          if (canConfigure && onOpenMenu) {
            onOpenMenu(event.currentTarget)
          }
        }}
      >
        <WorktreeStatusGlyph status={status} />
      </button>
      {open && portalRoot
        ? createPortal(
            <div
              ref={tooltipRef}
              id={tooltipId}
              role="tooltip"
              data-testid="sidebar-worktree-status-popover"
              data-worktree-status={status}
              className="sidebar-worktree-status-popover"
              style={{
                left: pos.left,
                top: pos.top,
                zIndex: overlayZ(240, triggerRef.current),
              }}
              onMouseEnter={openTip}
              onMouseLeave={scheduleCloseTip}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="sidebar-worktree-status-popover-head">
                <span className={`sidebar-worktree-status-popover-ico is-${status}`} aria-hidden>
                  <WorktreeStatusGlyph status={status} />
                </span>
                <span className="sidebar-worktree-status-popover-title">{summary}</span>
              </div>
              {targetBranch ? (
                <div className="sidebar-worktree-status-popover-meta">
                  {branch ? `${branch} → ${targetBranch}` : t('sidebar.worktree.targetBranch', { target: targetBranch })}
                </div>
              ) : null}
              {canConfigure ? (
                <div className="sidebar-worktree-status-popover-hint">
                  {t('sidebar.worktree.tooltipHint')}
                </div>
              ) : null}
            </div>,
            portalRoot,
          )
        : null}
    </>
  )
})

/**
 * Worktree context menu & more-actions popover:
 * - "Set target branch" (with branch candidates + custom ref input + reset-to-auto)
 * - "Refresh status"
 */
export const WorktreeActionMenu = memo(function WorktreeActionMenu({
  wt,
  effectiveTargetBranch,
  anchor,
  onClose,
  onStatusUpdated,
}: {
  wt: SessionWorktreeGroup
  effectiveTargetBranch?: string
  anchor: WorktreeMenuAnchor
  onClose: () => void
  onStatusUpdated: (worktreePath: string, next: WorktreeStatusOverride) => Promise<void> | void
}) {
  const { t } = useI18n('shell')
  const menuRef = useRef<HTMLDivElement | null>(null)
  const pointAnchorRef = useRef<HTMLSpanElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const [mode, setMode] = useState<'menu' | 'set-base'>('menu')
  const [branches, setBranches] = useState<string[]>([])
  const [configuredBase, setConfiguredBase] = useState<string | undefined>(undefined)
  const [loadingBranches, setLoadingBranches] = useState(false)
  const [draftTarget, setDraftTarget] = useState(effectiveTargetBranch ?? '')
  const [busyAction, setBusyAction] = useState<'refresh' | 'save' | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [pointAnchorEl, setPointAnchorEl] = useState<HTMLSpanElement | null>(null)
  const bindPointAnchor = useCallback((el: HTMLSpanElement | null) => {
    pointAnchorRef.current = el
    setPointAnchorEl(el)
  }, [])

  const anchorEl = anchor.kind === 'element' ? anchor.element : pointAnchorEl

  const pos = useFloatingPosition(anchorEl, menuRef, {
    placement: anchor.kind === 'point' ? 'bottom-start' : 'bottom-end',
    offset: anchor.kind === 'point' ? 2 : 6,
    padding: 8,
    enabled: Boolean(anchorEl),
  })

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (menuRef.current?.contains(target)) return
      if (anchor.kind === 'element' && anchor.element.contains(target)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    const onScroll = (event: Event) => {
      const target = event.target as Node | null
      if (target && menuRef.current?.contains(target)) return
      onClose()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [anchor, onClose])

  useEffect(() => {
    if (mode !== 'set-base') return
    let cancelled = false
    setLoadingBranches(true)
    setErrorMsg(null)
    const params = new URLSearchParams({ worktreePath: wt.path })
    if (wt.repoRoot) params.set('repoRoot', wt.repoRoot)
    if (wt.branch) params.set('branch', wt.branch)
    void apiFetch(`/api/worktrees/branches?${params.toString()}`)
      .then(async (res) => {
        if (!res.ok) return null
        return (await res.json()) as {
          branches?: string[]
          currentTarget?: string
          configuredBase?: string
        }
      })
      .then((data) => {
        if (cancelled || !data) return
        if (Array.isArray(data.branches)) setBranches(data.branches)
        if (data.configuredBase) setConfiguredBase(data.configuredBase)
        if (data.currentTarget && !draftTarget) setDraftTarget(data.currentTarget)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoadingBranches(false)
      })
    window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, wt.branch, wt.path, wt.repoRoot])

  const handleRefresh = useCallback(async () => {
    if (busyAction) return
    setBusyAction('refresh')
    setErrorMsg(null)
    try {
      const res = await apiFetch('/api/worktrees/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          worktreePath: wt.path,
          ...(wt.repoRoot ? { repoRoot: wt.repoRoot } : {}),
          ...(wt.branch ? { branch: wt.branch } : {}),
        }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        worktreeStatus?: GitWorktreeStatus
        targetBranch?: string
        aheadCount?: number
        error?: string
      }
      if (!res.ok) {
        setErrorMsg(data.error || t('sidebar.worktree.refreshFailed'))
        return
      }
      await onStatusUpdated(wt.path, {
        worktreeStatus: data.worktreeStatus,
        targetBranch: data.targetBranch,
        aheadCount: data.aheadCount,
      })
      onClose()
    } catch {
      setErrorMsg(t('sidebar.worktree.refreshFailed'))
    } finally {
      setBusyAction(null)
    }
  }, [busyAction, onClose, onStatusUpdated, t, wt.branch, wt.path, wt.repoRoot])

  const submitTargetBranch = useCallback(
    async (targetBranch: string | null) => {
      if (busyAction) return
      setBusyAction('save')
      setErrorMsg(null)
      try {
        const res = await apiFetch('/api/worktrees/base', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            worktreePath: wt.path,
            ...(wt.repoRoot ? { repoRoot: wt.repoRoot } : {}),
            ...(wt.branch ? { branch: wt.branch } : {}),
            targetBranch,
          }),
        })
        const data = (await res.json().catch(() => ({}))) as {
          worktreeStatus?: GitWorktreeStatus
          targetBranch?: string
          aheadCount?: number
          error?: string
        }
        if (!res.ok) {
          setErrorMsg(data.error || t('sidebar.worktree.updateFailed'))
          return
        }
        await onStatusUpdated(wt.path, {
          worktreeStatus: data.worktreeStatus,
          targetBranch: data.targetBranch,
          aheadCount: data.aheadCount,
        })
        onClose()
      } catch {
        setErrorMsg(t('sidebar.worktree.updateFailed'))
      } finally {
        setBusyAction(null)
      }
    },
    [busyAction, onClose, onStatusUpdated, t, wt.branch, wt.path, wt.repoRoot],
  )

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault()
    const clean = draftTarget.trim()
    void submitTargetBranch(clean || null)
  }

  if (typeof document === 'undefined') return null
  const portalRoot =
    overlayPortalRoot(anchor.kind === 'element' ? anchor.element : null) ?? document.body

  const zIndex = overlayZ(230, anchor.kind === 'element' ? anchor.element : null)

  return createPortal(
    <>
      {anchor.kind === 'point' ? (
        <span
          ref={bindPointAnchor}
          aria-hidden
          style={{
            position: 'fixed',
            left: anchor.x,
            top: anchor.y,
            width: 0,
            height: 0,
            pointerEvents: 'none',
          }}
        />
      ) : null}
      <div
        ref={menuRef}
        role={mode === 'menu' ? 'menu' : 'dialog'}
        aria-label={
          mode === 'menu'
            ? t('sidebar.worktree.moreActions', { name: wt.label })
            : t('sidebar.worktree.setTargetBranch')
        }
        data-testid={mode === 'menu' ? 'sidebar-worktree-menu' : 'worktree-base-picker'}
        className={`sidebar-row-menu sidebar-worktree-menu${mode === 'set-base' ? ' is-picker' : ''}`}
        style={{
          left: anchor.kind === 'point' && !anchorEl ? anchor.x : pos.left,
          top: anchor.kind === 'point' && !anchorEl ? anchor.y : pos.top,
          zIndex,
        }}
        onClick={(event) => event.stopPropagation()}
        onContextMenu={(event: ReactMouseEvent) => event.preventDefault()}
      >
        {mode === 'menu' ? (
          <>
            <button
              type="button"
              role="menuitem"
              data-testid="worktree-menu-set-base"
              className="sidebar-row-menu-item"
              disabled={busyAction !== null || !wt.branch}
              onClick={() => {
                setDraftTarget(effectiveTargetBranch ?? '')
                setMode('set-base')
              }}
            >
              <span className="sidebar-row-menu-ico" aria-hidden>
                <CodeBracketIcon {...chromeIcon} />
              </span>
              <span>{t('sidebar.worktree.setTargetBranch')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="worktree-menu-refresh"
              className="sidebar-row-menu-item"
              disabled={busyAction !== null}
              onClick={() => {
                void handleRefresh()
              }}
            >
              <span className="sidebar-row-menu-ico" aria-hidden>
                <ArrowPathIcon
                  className={busyAction === 'refresh' ? 'size-4 shrink-0 animate-spin' : 'size-4 shrink-0'}
                />
              </span>
              <span>
                {busyAction === 'refresh'
                  ? t('sidebar.worktree.refreshing')
                  : t('sidebar.worktree.refreshStatus')}
              </span>
            </button>
            {errorMsg ? (
              <div className="sidebar-worktree-menu-error" role="alert">
                {errorMsg}
              </div>
            ) : null}
          </>
        ) : (
          <div className="sidebar-worktree-base-panel">
            <div className="sidebar-worktree-base-head">
              <button
                type="button"
                className="sidebar-worktree-base-back"
                aria-label={t('sidebar.worktree.backToMenu')}
                onClick={() => {
                  setErrorMsg(null)
                  setMode('menu')
                }}
              >
                <ChevronLeftIcon className="size-3.5 shrink-0" />
              </button>
              <span className="sidebar-worktree-base-title">
                {t('sidebar.worktree.setTargetBranch')}
              </span>
            </div>
            <form className="sidebar-worktree-base-form" onSubmit={handleFormSubmit}>
              <input
                ref={inputRef}
                type="text"
                className="sidebar-worktree-base-input"
                data-testid="worktree-base-input"
                value={draftTarget}
                placeholder={t('sidebar.worktree.targetInputPlaceholder')}
                aria-label={t('sidebar.worktree.setTargetBranch')}
                disabled={busyAction === 'save'}
                onChange={(event) => setDraftTarget(event.target.value)}
              />
              <button
                type="submit"
                className="sidebar-worktree-base-submit"
                data-testid="worktree-base-save"
                disabled={busyAction === 'save'}
              >
                {busyAction === 'save'
                  ? t('sidebar.worktree.saving')
                  : t('sidebar.worktree.saveTarget')}
              </button>
            </form>
            {errorMsg ? (
              <div className="sidebar-worktree-menu-error" role="alert" data-testid="worktree-base-error">
                {errorMsg}
              </div>
            ) : null}
            {loadingBranches ? (
              <div className="sidebar-worktree-base-hint">
                {t('sidebar.worktree.loadingBranches')}
              </div>
            ) : branches.length > 0 ? (
              <div className="sidebar-worktree-base-list" role="listbox" aria-label={t('sidebar.worktree.setTargetBranch')}>
                {branches.map((ref) => {
                  const active = ref === effectiveTargetBranch
                  return (
                    <button
                      key={ref}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-testid="worktree-base-option"
                      data-branch={ref}
                      className={`sidebar-row-menu-item sidebar-worktree-base-option${active ? ' is-active' : ''}`}
                      disabled={busyAction === 'save'}
                      onClick={() => {
                        setDraftTarget(ref)
                        void submitTargetBranch(ref)
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">{ref}</span>
                      {active ? <CheckIcon className="size-3.5 shrink-0 text-(--biu-color-emphasis)" /> : null}
                    </button>
                  )
                })}
              </div>
            ) : null}
            {configuredBase || effectiveTargetBranch ? (
              <>
                <div role="separator" className="sidebar-row-menu-sep" />
                <button
                  type="button"
                  data-testid="worktree-base-reset"
                  className="sidebar-row-menu-item sidebar-worktree-base-reset"
                  disabled={busyAction === 'save'}
                  onClick={() => {
                    void submitTargetBranch(null)
                  }}
                >
                  {t('sidebar.worktree.resetAutoTarget')}
                </button>
              </>
            ) : null}
          </div>
        )}
      </div>
    </>,
    portalRoot,
  )
})
