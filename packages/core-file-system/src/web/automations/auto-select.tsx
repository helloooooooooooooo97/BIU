import { useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, ChevronDownIcon, MagnifyingGlassIcon } from '@heroicons/react/16/solid'
import { useFloatingPosition } from '@biu/biu-ui/floating-position'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'

export interface AutoSelectOption {
  value: string
  label: string
  mono?: boolean
  icon?: ReactNode
}

export function AutoSelect({
  value,
  options,
  placeholder = '请选择',
  mono = false,
  searchable,
  testId,
  onChange,
}: {
  value: string
  options: AutoSelectOption[]
  placeholder?: string
  mono?: boolean
  searchable?: boolean
  testId?: string
  onChange: (next: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [triggerEl, setTriggerEl] = useState<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const showSearch = searchable ?? options.length > 8
  const current = options.find((item) => item.value === value)
  const q = query.trim().toLowerCase()
  const filtered = useMemo(
    () => (q ? options.filter((item) => item.label.toLowerCase().includes(q) || item.value.toLowerCase().includes(q)) : options),
    [options, q],
  )

  const pos = useFloatingPosition(open ? triggerEl : null, menuRef, {
    enabled: open,
    placement: 'bottom-start',
    offset: 4,
    padding: 8,
    fallbackWidth: Math.max(triggerEl?.offsetWidth ?? 220, 200),
    fallbackHeight: Math.min(filtered.length * 32 + (showSearch ? 44 : 12), 296),
  })

  const portalRoot = typeof document !== 'undefined' ? overlayPortalRoot() : null
  const triggerWidth = triggerEl?.offsetWidth ?? 200

  const close = () => {
    setOpen(false)
    setQuery('')
  }

  return (
    <>
      <button
        ref={(node) => {
          triggerRef.current = node
          setTriggerEl(node)
        }}
        type="button"
        className={`fsdb-auto-select-trigger${mono ? ' fsdb-auto-mono' : ''}${open ? ' is-open' : ''}`}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={testId}
        title={current?.label || placeholder}
        onClick={() => {
          if (open) close()
          else setOpen(true)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.preventDefault()
            event.stopPropagation()
            close()
          }
        }}
      >
        {current?.icon ? (
          <span className="fsdb-auto-select-icon" aria-hidden>
            {current.icon}
          </span>
        ) : null}
        <span className={`fsdb-auto-select-label${current ? '' : ' is-placeholder'}`}>
          {current ? current.label : placeholder}
        </span>
        <ChevronDownIcon aria-hidden className="fsdb-auto-select-chevron size-3.5" />
      </button>
      {open && portalRoot
        ? createPortal(
            <HeadlessDismiss onDismiss={close} insideRef={triggerRef}>
              <div
                ref={menuRef}
                className="fsdb-auto-select-menu"
                role="listbox"
                style={{
                  position: 'fixed',
                  top: pos.top,
                  left: pos.left,
                  width: Math.min(Math.max(triggerWidth, 220), 360),
                  zIndex: overlayZ(OVERLAY_Z.modal) + 20,
                }}
                onMouseDown={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    close()
                    triggerRef.current?.focus()
                  }
                }}
              >
                {showSearch ? (
                  <label className="fsdb-auto-select-search">
                    <MagnifyingGlassIcon aria-hidden className="size-3.5" />
                    <input
                      type="text"
                      value={query}
                      placeholder="搜索..."
                      autoFocus
                      onChange={(event) => setQuery(event.target.value)}
                    />
                  </label>
                ) : null}
                <div className="fsdb-auto-select-list">
                  {filtered.length === 0 ? (
                    <div className="fsdb-auto-select-empty">无匹配项</div>
                  ) : (
                    filtered.map((item) => {
                      const active = item.value === value
                      return (
                        <button
                          key={item.value || '__empty__'}
                          type="button"
                          role="option"
                          aria-selected={active}
                          className={`fsdb-auto-select-option${active ? ' is-active' : ''}${item.mono ? ' fsdb-auto-mono' : ''}`}
                          title={item.label}
                          onClick={() => {
                            onChange(item.value)
                            close()
                          }}
                        >
                          {item.icon ? (
                            <span className="fsdb-auto-select-icon" aria-hidden>
                              {item.icon}
                            </span>
                          ) : null}
                          <span className="fsdb-auto-select-option-label">{item.label}</span>
                          {active ? <CheckIcon aria-hidden className="fsdb-auto-select-check size-3.5" /> : null}
                        </button>
                      )
                    })
                  )}
                </div>
              </div>
            </HeadlessDismiss>,
            portalRoot,
          )
        : null}
    </>
  )
}
