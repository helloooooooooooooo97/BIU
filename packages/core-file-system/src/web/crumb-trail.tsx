import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type Ref, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useT } from '@biu/public-i18n/react'
import { FS_NAMESPACE } from './locales/index.ts'
import { MagnifyingGlassIcon, PlusIcon } from '@heroicons/react/16/solid'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { overlayPortalRoot } from '@biu/biu-ui/overlay-portal'
import { delayCrumbQuery, pullCrumbRecords, recordChoicesFromRows } from './crumb-records.ts'
import { CrumbItemGlyph, TableGlyph } from './nav-glyphs.tsx'
import { crumbButtonAction, type Crumb, type CrumbChoice, type CrumbTarget } from './sidebar-nav.ts'
import { emitFsdbChange } from '@biu/type-file-system'
import { FSDB_CRUMB_LABELS_EVENT, emitFsdbEvent } from './fsdb-events.ts'
import {
  isElementInInactivePane,
  isElementInResizingSplit,
  observePaneActive,
  subscribeSplitResizeEnd,
} from './inspector-pane-cost.ts'
import { pullSavedViews } from './view-storage.ts'

function canOpenCrumbMenu(crumb: Crumb) {
  return crumb.kind === 'collection' || crumb.kind === 'scope' || crumb.kind === 'view' || crumb.kind === 'record'
}

function createKindOf(crumb: Crumb): 'view' | 'record' | null {
  if (crumb.kind === 'record') return 'record'
  if (crumb.kind === 'view') return 'view'
  return null
}

function CrumbMenu({
  crumb,
  crumbs,
  onPick,
  onOpenId,
  onCreate,
  canCreateView,
  canCreateRecord,
  trailRef,
}: {
  crumb: Crumb
  crumbs: Crumb[]
  onPick: (target: CrumbTarget) => void
  onOpenId: (id: string | null) => void
  onCreate?: (kind: 'view' | 'record') => void
  canCreateView?: boolean
  canCreateRecord?: boolean
  trailRef: RefObject<HTMLElement | null>
}) {
  const t = useT(FS_NAMESPACE)
  const [query, setQuery] = useState('')
  const [remote, setRemote] = useState<CrumbChoice[] | null>(null)
  const [loading, setLoading] = useState(crumb.kind === 'record' || crumb.kind === 'view')
  const crumbRef = useRef(crumb)
  useLayoutEffect(() => {
    crumbRef.current = crumb
  })
  const q = query.trim().toLowerCase()
  const source = remote ?? crumb.choices
  const filtered = useMemo(
    () =>
      crumb.kind === 'record'
        ? source
        : source.filter((item) => !q || item.label.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)),
    [crumb.kind, q, source],
  )
  const shown = filtered
  const recordCollection = crumb.target.kind === 'record' ? crumb.target.collection : ''
  const recordViewId = crumb.target.kind === 'record' ? crumb.target.viewId : undefined
  const viewCollection = crumb.target.kind === 'view' ? crumb.target.collection : ''
  useEffect(() => {
    let live = true
    if (crumb.kind === 'view' && viewCollection) {
      setLoading(true)
      void pullSavedViews([viewCollection])
        .then(() => {
          if (!live) return
          emitFsdbChange({ scope: 'views' })
          emitFsdbEvent(FSDB_CRUMB_LABELS_EVENT)
        })
        .finally(() => {
          if (live) setLoading(false)
        })
      return () => {
        live = false
      }
    }
    if (crumb.kind !== 'record' || !recordCollection) {
      setLoading(false)
      return
    }
    const qtext = query.trim()
    setLoading(true)
    const run = () => {
      void pullCrumbRecords({ collection: recordCollection, viewId: recordViewId, query: qtext })
        .then((rows) => {
          if (!live) return
          setRemote(recordChoicesFromRows(crumbRef.current, rows))
        })
        .catch(() => undefined)
        .finally(() => {
          if (live) setLoading(false)
        })
    }
    if (!qtext) {
      run()
      return () => {
        live = false
      }
    }
    const cancel = delayCrumbQuery(run)
    return () => {
      live = false
      cancel()
    }
  }, [crumb.kind, query, recordCollection, recordViewId, viewCollection])
  const createKind = createKindOf(crumb)
  const showCreate =
    (createKind === 'view' && canCreateView && onCreate) || (createKind === 'record' && canCreateRecord && onCreate)

  return (
    <HeadlessDismiss onDismiss={() => onOpenId(null)} insideRef={trailRef}>
    <div
      className="fsdb-crumb-menu is-fixed"
      role="menu"
      data-fsdb-crumb-menu=""
      onMouseDown={(event) => event.stopPropagation()}
    >
      <label className="fsdb-crumb-search">
        <MagnifyingGlassIcon aria-hidden className="size-[14px]" />
        <input
          value={query}
          placeholder={t('browser.search')}
          aria-label={t('browser.search')}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              onOpenId(null)
              return
            }
            if (event.key !== 'Enter' || !filtered[0]) return
            event.preventDefault()
            onPick(filtered[0].target)
            onOpenId(null)
          }}
        />
      </label>
      <div className="fsdb-crumb-menu-list">
        {loading && shown.length === 0 ? <div className="fsdb-crumb-empty">{t('browser.loading')}</div> : null}
        {!loading && shown.length === 0 ? <div className="fsdb-crumb-empty">{t('browser.noMatches')}</div> : null}
        {shown.map((choice) => {
          const viewId = crumbs.find((item) => item.kind === 'view')?.id
          const active =
            choice.target.kind === 'view'
              ? choice.target.viewId === viewId
              : choice.target.kind === 'collection'
                ? choice.target.collection === crumb.id
                : choice.id === crumb.id
          const glyphKind =
            choice.target.kind === 'view' ? 'view' : choice.target.kind === 'collection' ? 'collection' : crumb.kind
          return (
            <button
              key={choice.id}
              type="button"
              className={`fsdb-crumb-option${active ? ' is-active' : ''}`}
              role="menuitem"
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                onPick(choice.target)
                onOpenId(null)
              }}
            >
              <CrumbItemGlyph
                kind={glyphKind}
                icon={choice.icon}
                avatar={choice.avatar}
                avatarSeed={choice.avatarSeed}
                mode={choice.mode}
                emoji={choice.emoji}
                mascot={choice.mascot}
                collection={choice.target.kind === 'record' ? choice.target.collection : undefined}
                recordId={choice.target.kind === 'record' ? choice.target.recordId : undefined}
              />
              <span className="chat-view-project-name">{choice.label}</span>
            </button>
          )
        })}
      </div>
      {showCreate && createKind ? (
        <div className="fsdb-crumb-menu-foot">
          <button
            type="button"
            className="fsdb-crumb-create"
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              onCreate?.(createKind)
              onOpenId(null)
            }}
          >
            <PlusIcon aria-hidden className="size-[14px]" />
            {createKind === 'record' ? t('browser.newRecord') : t('browser.addView')}
          </button>
        </div>
      ) : null}
    </div>
    </HeadlessDismiss>
  )
}

function assignNavRef(navRef: Ref<HTMLElement> | undefined, node: HTMLElement | null) {
  if (typeof navRef === 'function') navRef(node)
  else if (navRef && typeof navRef === 'object') (navRef as { current: HTMLElement | null }).current = node
}

export function CrumbTrail({
  crumbs,
  onPick,
  onActivate,
  onCreate,
  canCreateView = false,
  canCreateRecord = false,
  navRef,
  className,
  label,
  allowMenu = true,
  onMenuOpenChange,
  lockRootCrumb = false,
  collapseToLeaf = false,
}: {
  crumbs: Crumb[]
  onPick: (target: CrumbTarget) => void
  onActivate?: () => void
  onCreate?: (kind: 'view' | 'record') => void
  canCreateView?: boolean
  canCreateRecord?: boolean
  navRef?: Ref<HTMLElement | null>
  className?: string
  label?: string
  /** 收起时只激活面板，不弹出某一级的选择菜单 */
  allowMenu?: boolean
  onMenuOpenChange?: (open: boolean) => void
  /** 右侧检查器：一级只显示类型图标；点该图标才展开父级 */
  lockRootCrumb?: boolean
  /** 宽度不够时只显示最后一级，避免顶栏挤成一排省略号 */
  collapseToLeaf?: boolean
}) {
  const t = useT(FS_NAMESPACE)
  const trailRef = useRef<HTMLElement | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [parentsOpen, setParentsOpen] = useState(false)
  const [leafOnly, setLeafOnly] = useState(false)
  const openCrumb = crumbs.find((item) => item.id === openId)
  const tableCrumb = crumbs.find((item) => item.kind === 'collection')
  const tableIcon = tableCrumb?.icon

  useEffect(() => {
    if (allowMenu) return
    setOpenId(null)
    setParentsOpen(false)
  }, [allowMenu])

  useEffect(() => {
    onMenuOpenChange?.(Boolean(allowMenu && openId))
  }, [allowMenu, onMenuOpenChange, openId])

  useEffect(() => {
    if (!openId) return
    const closeOnDrag = () => setOpenId(null)
    window.addEventListener('dragstart', closeOnDrag, true)
    return () => window.removeEventListener('dragstart', closeOnDrag, true)
  }, [openId])

  useEffect(() => {
    if (!collapseToLeaf) {
      setLeafOnly(false)
      return
    }
    const node = trailRef.current
    const host = node?.parentElement
    if (!node || !host) return
    let raf = 0
    let deferredByResize = false
    let dirtyWhileHidden = false
    let hasMeasured = false
    let lastHostWidth = -1
    let currentLeafOnly = false
    const measure = () => {
      if (isElementInInactivePane(node)) {
        dirtyWhileHidden = true
        return
      }
      if (isElementInResizingSplit(node)) {
        deferredByResize = true
        return
      }
      const nextWidth = host.clientWidth
      if (hasMeasured && nextWidth === lastHostWidth) {
        dirtyWhileHidden = false
        return
      }
      lastHostWidth = nextWidth
      dirtyWhileHidden = false
      if (currentLeafOnly) {
        currentLeafOnly = false
        setLeafOnly(false)
      }
      if (raf) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        raf = 0
        if (!trailRef.current || !host.isConnected) return
        if (isElementInInactivePane(trailRef.current)) {
          dirtyWhileHidden = true
          return
        }
        if (isElementInResizingSplit(trailRef.current)) {
          deferredByResize = true
          return
        }
        hasMeasured = true
        lastHostWidth = host.clientWidth
        const nextLeafOnly = trailRef.current.scrollWidth > lastHostWidth + 1
        currentLeafOnly = nextLeafOnly
        setLeafOnly((prev) => (prev === nextLeafOnly ? prev : nextLeafOnly))
      })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(host)
    const stopPaneActive = observePaneActive(node, () => {
      if (!hasMeasured || dirtyWhileHidden || host.clientWidth !== lastHostWidth) {
        measure()
      }
    })
    const stopResizeEnd = subscribeSplitResizeEnd(() => {
      if (!deferredByResize) return
      deferredByResize = false
      measure()
    })
    return () => {
      if (raf) cancelAnimationFrame(raf)
      ro.disconnect()
      stopPaneActive()
      stopResizeEnd()
    }
  }, [collapseToLeaf, crumbs])

  const hasMiddleParents = crumbs.length > 2
  const parentsExpanded = lockRootCrumb && parentsOpen && hasMiddleParents

  return (
    <nav
      className={`${className ?? 'fsdb-crumbs'}${leafOnly ? ' is-leaf-only' : ''}${parentsExpanded ? ' is-parents-open' : ''}`}
      aria-label={label ?? t('browser.location')}
      ref={(node) => {
        trailRef.current = node
        assignNavRef(navRef, node)
      }}
    >
      {crumbs.map((crumb, index) => {
        const rootLocked = lockRootCrumb && index === 0 && crumbs.length > 1
        const canPick = allowMenu && !rootLocked && canOpenCrumbMenu(crumb)
        const open = openId === crumb.id
        const current = crumb.choices.find((item) => item.id === crumb.id)
        const leafCrumb = crumbs[crumbs.length - 1]
        const leafCurrent = leafCrumb?.choices.find((item) => item.id === leafCrumb.id)
        const leafEmoji = leafCurrent?.emoji ?? leafCrumb?.emoji
        const resolvedEmoji = rootLocked && !parentsExpanded && leafEmoji ? leafEmoji : current?.emoji ?? crumb.emoji
        const glyph = (
          <>
            {!allowMenu && !lockRootCrumb && crumb.kind === 'view' ? <TableGlyph icon={tableIcon} /> : null}
            <CrumbItemGlyph
              kind={crumb.kind}
              icon={crumb.icon ?? current?.icon}
              avatar={crumb.avatar ?? current?.avatar}
              avatarSeed={crumb.avatarSeed ?? current?.avatarSeed}
              mode={current?.mode}
              emoji={resolvedEmoji}
              mascot={current?.mascot ?? crumb.mascot}
              collection={crumb.kind === 'record' && crumb.target.kind === 'record' ? crumb.target.collection : undefined}
              recordId={crumb.kind === 'record' && crumb.target.kind === 'record' ? crumb.target.recordId : undefined}
            />
            {rootLocked ? null : <span className="chat-view-project-name">{crumb.label}</span>}
          </>
        )
        return (
          <span key={crumb.id} className="fsdb-crumb">
            {index && !(lockRootCrumb && index === 1) ? <span className="fsdb-crumb-sep" aria-hidden>/</span> : null}
            <span className="fsdb-crumb-pick">
              <button
                type="button"
                className={`fsdb-crumb-btn${open || (rootLocked && parentsExpanded) ? ' is-open' : ''}`}
                aria-label={rootLocked ? (hasMiddleParents ? t('browser.expandParent') : crumb.label) : crumb.label}
                aria-haspopup={canPick ? 'menu' : undefined}
                aria-expanded={rootLocked ? (allowMenu && hasMiddleParents ? parentsExpanded : undefined) : canPick ? open : undefined}
                onClick={(event: MouseEvent<HTMLButtonElement>) => {
                  if (event.button !== 0) return
                  event.stopPropagation()
                  if (rootLocked) {
                    if (allowMenu && hasMiddleParents) setParentsOpen((value) => !value)
                    else onActivate?.()
                    setOpenId(null)
                    return
                  }
                  if (!allowMenu) {
                    onActivate?.()
                    setOpenId(null)
                    return
                  }
                  const action = crumbButtonAction(crumb, index ? crumbs[index - 1] : undefined)
                  if (action === 'menu') {
                    setOpenId(open ? null : crumb.id)
                    return
                  }
                  onActivate?.()
                  onPick(action)
                  setOpenId(null)
                }}
              >
                {glyph}
              </button>
            </span>
          </span>
        )
      })}
      {allowMenu && openCrumb && canOpenCrumbMenu(openCrumb) && typeof document !== 'undefined'
        ? createPortal(
            <CrumbMenu
              key={openCrumb.id}
              crumb={openCrumb}
              crumbs={crumbs}
              trailRef={trailRef}
              onPick={onPick}
              onOpenId={(id) => {
                if (!id) setOpenId(null)
              }}
              onCreate={onCreate}
              canCreateView={canCreateView}
              canCreateRecord={canCreateRecord}
            />,
            overlayPortalRoot() ?? document.body,
          )
        : null}
    </nav>
  )
}