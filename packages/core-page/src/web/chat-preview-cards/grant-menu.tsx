import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, ChevronDownIcon, UserGroupIcon, UserPlusIcon } from '@heroicons/react/24/outline'
import { GRANT_ROLE_OPTIONS, type GrantRole } from './types.ts'

export function ChatGrantMenu({
  targetKind,
  phase,
  buttonTestId,
  menuTestId,
  roleOptionTestId,
  title,
  idleLabel,
  grantingLabel,
  grantedLabel,
  menuHeader,
  menuWidthClass = 'w-48',
  buttonPaddingClass = 'px-1.5 py-1',
  minFlipSpace = 190,
  onSelectRole,
}: {
  targetKind: 'account' | 'channel'
  phase: 'idle' | 'granting' | 'granted' | 'error'
  buttonTestId: string
  menuTestId: string
  roleOptionTestId: (role: GrantRole) => string
  title: string
  idleLabel: string
  grantingLabel: string
  grantedLabel: string
  menuHeader: string
  menuWidthClass?: string
  buttonPaddingClass?: string
  minFlipSpace?: number
  onSelectRole: (role: GrantRole) => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<{ top?: number; bottom?: number; right: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  const toggleMenu = () => {
    if (menuOpen) {
      setMenuOpen(false)
      return
    }
    const rect = btnRef.current?.getBoundingClientRect()
    if (rect && typeof window !== 'undefined') {
      const right = Math.max(8, window.innerWidth - rect.right)
      const spaceBelow = window.innerHeight - rect.bottom
      if (spaceBelow < minFlipSpace && rect.top > minFlipSpace) {
        setMenuPos({ bottom: Math.max(8, window.innerHeight - rect.top + 6), right })
      } else {
        setMenuPos({ top: Math.max(8, rect.bottom + 6), right })
      }
    } else {
      setMenuPos({ top: 48, right: 16 })
    }
    setMenuOpen(true)
  }

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    const onScrollOrResize = () => setMenuOpen(false)
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', onScrollOrResize, true)
    window.addEventListener('resize', onScrollOrResize)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', onScrollOrResize, true)
      window.removeEventListener('resize', onScrollOrResize)
    }
  }, [menuOpen])

  return (
    <div className="relative">
      <button
        ref={btnRef}
        type="button"
        disabled={phase === 'granting'}
        data-testid={buttonTestId}
        className={`inline-flex cursor-pointer items-center gap-1 rounded-md border-0 ${buttonPaddingClass} text-[11px] font-medium transition-colors ${
          phase === 'granted'
            ? 'bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/15 dark:text-emerald-400'
            : 'bg-transparent text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)'
        }`}
        title={title}
        onClick={toggleMenu}
      >
        {phase === 'granted' ? (
          <>
            <CheckIcon className="size-3.5" />
            <span>{grantedLabel}</span>
          </>
        ) : (
          <>
            {targetKind === 'account' ? (
              <UserPlusIcon className="size-3.5" />
            ) : (
              <UserGroupIcon className="size-3.5" />
            )}
            <span>{phase === 'granting' ? grantingLabel : idleLabel}</span>
            <ChevronDownIcon className="size-3 opacity-70" />
          </>
        )}
      </button>
      {menuOpen && menuPos && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              data-testid={menuTestId}
              style={{
                position: 'fixed',
                zIndex: 9999,
                right: menuPos.right,
                ...(menuPos.top !== undefined ? { top: menuPos.top } : {}),
                ...(menuPos.bottom !== undefined ? { bottom: menuPos.bottom } : {}),
              }}
              className={`${menuWidthClass} rounded-[var(--biu-radius-popover)] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) p-1 shadow-(--biu-shadow-popover)`}
            >
              <div className="px-2 py-1 text-[10.5px] font-medium text-(--biu-color-text-subtle)">
                {menuHeader}
              </div>
              {GRANT_ROLE_OPTIONS.map((opt) => (
                <button
                  key={opt.role}
                  type="button"
                  role="menuitem"
                  data-testid={roleOptionTestId(opt.role)}
                  className="flex w-full cursor-pointer flex-col items-start rounded-md border-0 bg-transparent px-2 py-1.5 text-left transition-colors hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    setMenuOpen(false)
                    onSelectRole(opt.role)
                  }}
                >
                  <span className="text-[12px] font-medium text-(--biu-color-text)">{opt.label}</span>
                  <span className="text-[10.5px] text-(--biu-color-text-subtle)">{opt.desc}</span>
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}
