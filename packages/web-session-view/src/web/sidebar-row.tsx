import { Fragment, useCallback, useEffect, useRef, useState, type HTMLAttributes, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useFloatingPosition } from '@biu/biu-ui/floating-position'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { useT } from '@biu/public-i18n/react'
import { SESSION_VIEW_I18N_NS, ensureSessionViewLocales } from './locales/index.ts'

ensureSessionViewLocales()

export const SIDEBAR_ROW_MAIN_CLASS =
  'chat-session-row-main flex h-full min-w-0 flex-1 items-center gap-1.5 py-0 text-left text-[14px] leading-5'

export function SidebarRowMain({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={className ? `${SIDEBAR_ROW_MAIN_CLASS} ${className}` : SIDEBAR_ROW_MAIN_CLASS} {...rest}>
      {children}
    </div>
  )
}

export type SidebarRowMenuItem = {
  id: string
  label: string
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  onSelect: () => void
}

function MoreDotsGlyph() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      className="size-4 shrink-0"
    >
      <circle cx="3.5" cy="8" r="1.35" />
      <circle cx="8" cy="8" r="1.35" />
      <circle cx="12.5" cy="8" r="1.35" />
    </svg>
  )
}

function SidebarRowMenu({
  anchor,
  items,
  deleteLabel,
  onClose,
}: {
  anchor: HTMLButtonElement
  items: SidebarRowMenuItem[]
  deleteLabel?: string
  onClose: () => void
}) {
  const menuRef = useRef<HTMLDivElement>(null)
  const pos = useFloatingPosition(anchor, menuRef, {
    placement: 'bottom-end',
    offset: 6,
    padding: 8,
    enabled: true,
  })

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (menuRef.current?.contains(target) || anchor.contains(target)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    const onScroll = () => onClose()
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [anchor, onClose])

  if (typeof document === 'undefined') return null
  const portalRoot = overlayPortalRoot(anchor) ?? document.body

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      data-testid="sidebar-row-menu"
      className="sidebar-row-menu"
      style={{
        left: pos.left,
        top: pos.top,
        zIndex: overlayZ(220, anchor),
      }}
      onClick={(event) => event.stopPropagation()}
    >
      {items.map((item) => (
        <Fragment key={item.id}>
          {item.separatorBefore ? (
            <div role="separator" className="sidebar-row-menu-sep" />
          ) : null}
          <button
            type="button"
            role="menuitem"
            data-testid={`sidebar-row-menu-${item.id}`}
            className={`sidebar-row-menu-item${item.danger ? ' is-danger' : ''}`}
            disabled={item.disabled}
            aria-label={item.id === 'delete' ? (deleteLabel ?? item.label) : item.label}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              if (item.disabled) return
              onClose()
              item.onSelect()
            }}
          >
            {item.icon ? <span className="sidebar-row-menu-ico" aria-hidden>{item.icon}</span> : null}
            <span>{item.label}</span>
          </button>
        </Fragment>
      ))}
    </div>,
    portalRoot,
  )
}

export function SidebarRow({
  active,
  pinned,
  main,
  trail,
  endTrail,
  onClick,
  onDelete,
  deleteLabel,
  deleteIcon,
  onStar,
  starOn,
  starLabel,
  starIcon,
  menuItems,
  moreLabel,
  attrs,
}: {
  active?: boolean
  pinned?: boolean
  main: ReactNode
  trail?: ReactNode
  endTrail?: ReactNode
  onClick?: (event: MouseEvent<HTMLElement>) => void
  onDelete?: () => void
  deleteLabel?: string
  deleteIcon?: ReactNode
  onStar?: () => void
  starOn?: boolean
  starLabel?: string
  starIcon?: ReactNode
  menuItems?: SidebarRowMenuItem[]
  moreLabel?: string
  attrs?: Record<string, unknown>
}) {
  const t = useT(SESSION_VIEW_I18N_NS)
  const [menuAnchor, setMenuAnchor] = useState<HTMLButtonElement | null>(null)
  const menuOpen = menuAnchor !== null
  const closeMenu = useCallback(() => setMenuAnchor(null), [])

  const hasMenu = Boolean((menuItems && menuItems.length > 0) || onDelete)
  const items: SidebarRowMenuItem[] = menuOpen
    ? [
        ...(menuItems ?? []),
        ...(onDelete
          ? [
              {
                id: 'delete',
                label: t('sidebarRow.delete'),
                icon: deleteIcon,
                danger: true,
                separatorBefore: Boolean(menuItems && menuItems.length > 0),
                onSelect: onDelete,
              },
            ]
          : []),
      ]
    : []

  return (
    <div
      className={`chat-session-row group${active ? ' is-active' : ''}${pinned ? ' is-pinned' : ''}${menuOpen ? ' is-menu-open' : ''}`}
      onClick={onClick}
      {...attrs}
    >
      {main}
      {trail}
      {onStar ? (
        <button
          type="button"
          className={`chat-session-row-star${starOn ? ' is-on' : ''}`}
          aria-pressed={Boolean(starOn)}
          aria-label={starLabel ?? (starOn ? t('sidebarRow.unstar') : t('sidebarRow.star'))}
          title={starOn ? t('sidebarRow.unstar') : t('sidebarRow.star')}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            onStar()
          }}
        >
          {starIcon}
        </button>
      ) : null}
      {hasMenu ? (
        <button
          type="button"
          className={`chat-session-row-delete chat-session-row-more${menuOpen ? ' is-open' : ''}`}
          title={t('sidebarRow.moreActions')}
          aria-label={moreLabel ?? t('sidebarRow.moreActions')}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          data-testid="sidebar-row-more"
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            const target = event.currentTarget
            setMenuAnchor((prev) => (prev ? null : target))
          }}
        >
          <MoreDotsGlyph />
        </button>
      ) : null}
      {endTrail}
      {menuAnchor ? (
        <SidebarRowMenu
          anchor={menuAnchor}
          items={items}
          deleteLabel={deleteLabel}
          onClose={closeMenu}
        />
      ) : null}
    </div>
  )
}
