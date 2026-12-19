import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { CheckIcon, ChevronDownIcon } from '@heroicons/react/16/solid'

export interface DetailTabBarItem {
  id: string
  label: string
  Icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
  badge?: ReactNode
}

export interface DetailTabsBarProps {
  items: DetailTabBarItem[]
  activeId: string
  ariaLabel: string
  idPrefix: string
  panelIdPrefix: string
  testIdPrefix: string
  dropdownTestId: string
  menuTestId: string
  onSelect: (id: string) => void
}

/**
 * 通用详情顶栏标签条：
 * - 宽屏下水平单行展开所有标签；
 * - 窄屏下自动折叠为单个当前激活页按钮，点击展开与面包屑对齐的悬浮窗菜单切换。
 */
export function DetailTabsBar({
  items,
  activeId,
  ariaLabel,
  idPrefix,
  panelIdPrefix,
  testIdPrefix,
  dropdownTestId,
  menuTestId,
  onSelect,
}: DetailTabsBarProps) {
  const [compact, setCompact] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const tabsRef = useRef<HTMLDivElement | null>(null)
  const menuWrapRef = useRef<HTMLDivElement | null>(null)
  const compactThreshold = items.length * 92

  useEffect(() => {
    const el = tabsRef.current
    if (!el) return
    const update = (width: number) => {
      if (!(width > 0)) return
      setCompact((prev) => {
        const next = items.length > 1 && width < compactThreshold
        return prev === next ? prev : next
      })
    }
    update(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width
      update(width)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [compactThreshold, items.length])

  useEffect(() => {
    if (!compact) setMenuOpen(false)
  }, [compact])

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (menuWrapRef.current && event.target instanceof Node && menuWrapRef.current.contains(event.target)) {
        return
      }
      setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  if (items.length === 0) return null
  const activeItem = items.find((item) => item.id === activeId) ?? items[0]!
  const ActiveIcon = activeItem.Icon

  return (
    <div className="fsdb-tag-board-tabs-wrap">
      <div
        ref={tabsRef}
        className={`fsdb-tag-board-tabs${compact ? ' is-compact' : ''}`}
        role={compact ? undefined : 'tablist'}
        aria-label={ariaLabel}
      >
        {compact ? (
          <div ref={menuWrapRef} className="fsdb-tag-board-dd-wrap">
            <button
              type="button"
              id={`${idPrefix}-${activeItem.id}`}
              className={`fsdb-tag-board-tab is-on fsdb-tag-board-dd-trigger${menuOpen ? ' is-open' : ''}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={ariaLabel}
              data-testid={dropdownTestId}
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              {ActiveIcon ? <ActiveIcon aria-hidden className="size-3.5" /> : null}
              <span>{activeItem.label}</span>
              {activeItem.badge ?? null}
              <ChevronDownIcon aria-hidden className="size-3.5 fsdb-tag-board-dd-caret" />
            </button>
            {menuOpen ? (
              <div
                className="fsdb-tag-board-dd-menu"
                role="menu"
                aria-label={ariaLabel}
                data-testid={menuTestId}
              >
                {items.map((item) => {
                  const selected = item.id === activeItem.id
                  const ItemIcon = item.Icon
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={`fsdb-tag-board-dd-item${selected ? ' is-on' : ''}`}
                      data-testid={`${menuTestId}-${item.id}`}
                      onClick={() => {
                        onSelect(item.id)
                        setMenuOpen(false)
                      }}
                    >
                      {ItemIcon ? <ItemIcon aria-hidden className="fsdb-tag-board-dd-icon" /> : null}
                      <span className="fsdb-tag-board-dd-label">{item.label}</span>
                      {item.badge ?? null}
                      {selected ? <CheckIcon aria-hidden className="fsdb-tag-board-dd-check" /> : null}
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>
        ) : (
          items.map((item) => {
            const isOn = item.id === activeItem.id
            const ItemIcon = item.Icon
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`${idPrefix}-${item.id}`}
                aria-selected={isOn}
                aria-controls={`${panelIdPrefix}-${item.id}`}
                className={`fsdb-tag-board-tab${isOn ? ' is-on' : ''}`}
                data-testid={`${testIdPrefix}-${item.id}`}
                onClick={() => onSelect(item.id)}
              >
                {ItemIcon ? <ItemIcon aria-hidden className="size-3.5" /> : null}
                <span>{item.label}</span>
                {item.badge ?? null}
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
