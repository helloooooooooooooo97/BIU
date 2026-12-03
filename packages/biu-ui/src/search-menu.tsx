import { useEffect, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react'
import { AnchorMenu } from './index.ts'

const STYLE_ID = 'biu-database-ui-search'
const CSS = `
.db-search-menu{box-sizing:border-box;padding:var(--biu-pad-flyout);background:var(--biu-color-bg-popover);border:var(--biu-stroke-width) solid var(--biu-color-border-popover);border-radius:var(--biu-radius-popover);box-shadow:var(--biu-shadow-popover);display:flex;flex-direction:column;gap:var(--biu-gap-flyout);font-size:var(--biu-font-size-4)}
.db-search-field{display:flex;align-items:center;gap:6px;border:0;border-radius:8px;padding:4px 8px;color:var(--biu-color-text-subtle);background:transparent;font-size:var(--biu-font-size-4)}
.db-search-field input{flex:1;min-width:0;border:0;background:transparent;color:var(--biu-color-text);font-family:inherit;font-size:var(--biu-font-size-4);font-weight:var(--biu-font-weight-regular);line-height:1.4;outline:none}
.db-search-field input::placeholder{font-size:var(--biu-font-size-4);color:var(--biu-color-text-subtle)}
.db-search-list{display:flex;flex-direction:column;gap:1px;max-height:220px;overflow:auto}
.db-search-option{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;border:0;border-radius:6px;padding:5px 6px;background:transparent;color:var(--biu-color-text);font-family:inherit;font-size:var(--biu-font-size-4);cursor:pointer;text-align:left}
.db-search-option:hover,.db-search-option.is-selected,.db-search-option.is-active,.db-search-option.is-cursor{background:var(--biu-color-bg-hover);color:var(--biu-color-text)}
.db-pick{display:flex;flex-direction:column;gap:6px;min-width:0}
.db-pick-picked{display:flex;flex-wrap:wrap;gap:4px;align-items:center;align-content:flex-start;min-width:0;width:100%}
.db-pick-list{display:flex;flex-direction:column;gap:1px;max-height:240px;overflow:auto}
.db-pick-option{display:flex;align-items:center;gap:6px;min-width:0;width:100%;box-sizing:border-box;border:0;border-radius:5px;padding:4px 6px;background:transparent;color:var(--biu-color-text-muted);font-family:inherit;font-size:var(--biu-font-size-4);cursor:pointer;text-align:left}
.db-pick-option.is-on,.db-pick-option:hover,.db-pick-option.is-cursor{background:var(--biu-color-bg-hover);color:var(--biu-color-text)}
.db-search-option-main{display:inline-flex;align-items:center;gap:6px;min-width:0}
.db-search-option .fsdb-field-glyph,.db-cell-select-trigger .fsdb-field-glyph{color:var(--biu-color-icon);flex:none}
.db-search-empty{padding:8px;color:var(--biu-color-text-subtle);font-size:var(--biu-font-size-4)}
.db-search-foot{border-top:var(--biu-stroke-width) solid color-mix(in srgb,var(--biu-color-text) 12%,transparent);margin-top:4px;padding-top:4px}
.db-cell-select{display:inline-flex;position:relative;min-width:0;max-width:100%;box-sizing:border-box;vertical-align:middle}
.db-cell-select-trigger{display:inline-flex;align-items:center;gap:5px;max-width:none;height:var(--biu-size-control-sm);border:0;border-radius:4px;padding:0 6px;background:transparent;color:var(--biu-color-text);font:inherit;font-size:var(--biu-font-size-4);font-weight:var(--biu-font-weight-medium);line-height:var(--biu-size-control-sm);cursor:pointer;text-align:left}
.db-cell-select-trigger:hover,.db-cell-select-trigger[data-open]{background:transparent}
.db-cell-select-main{display:inline-flex;align-items:center;gap:6px;min-width:0}
.db-cell-select-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.db-cell-select-caret{flex:none;opacity:.55;color:var(--biu-color-text-muted)}
.db-cell-select-trigger.is-chip{background:transparent;padding:0;height:auto;max-width:none}
.db-cell-select-trigger.is-chip:hover,.db-cell-select-trigger.is-chip[data-open]{background:transparent}
.db-cell-select-trigger.is-empty{max-width:none;color:var(--biu-color-text-subtle);background:transparent;font-weight:var(--biu-font-weight-medium)}
.db-cell-select.is-field{display:block;width:100%}
.db-cell-select.is-field .db-cell-select-trigger{display:flex;justify-content:space-between;gap:6px;width:100%;max-width:none;min-height:28px;border:var(--biu-stroke-width) solid var(--biu-color-border);border-radius:7px;padding:5px 8px;background:var(--biu-color-bg-input);color:var(--biu-color-text)}
.db-cell-select.is-field .db-cell-select-trigger:hover,.db-cell-select.is-field .db-cell-select-trigger[data-open]{background:var(--biu-color-bg-hover);filter:none}
.db-cell-select.is-field .db-cell-select-trigger.is-empty{color:var(--biu-color-text-subtle)}
.db-cell-multi{position:relative;display:flex;min-width:0;width:100%;max-width:100%;vertical-align:middle}
.db-cell-multi.is-empty{display:flex;width:100%;min-width:0;align-self:stretch}
.db-cell-multi-box{display:flex;flex-wrap:wrap;align-items:center;gap:4px;width:100%;max-width:none;min-height:20px;border:0;border-radius:6px;padding:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.db-cell-multi-box.is-empty{display:flex;width:100%;min-height:var(--biu-size-control-sm);min-width:0;align-self:stretch}
.db-cell-multi-box:hover,.db-cell-multi-box[aria-expanded="true"]{background:transparent}
.db-datetime{display:inline-flex;align-items:center;gap:4px;position:relative;min-width:0;width:100%;max-width:100%;vertical-align:middle;color:inherit}
.db-datetime-trigger,.db-datetime-label{display:inline-flex;min-width:0;max-width:100%;border:0;padding:0;background:transparent;font-size:var(--biu-font-size-4);font-weight:var(--biu-font-weight-medium);color:var(--biu-color-text);outline:none;text-align:left}
.db-datetime-trigger:focus-visible{outline:none}
.db-datetime-trigger:not(:empty)::placeholder,.db-datetime .db-datetime-trigger:empty{font-size:var(--biu-font-size-4);font-weight:var(--biu-font-weight-medium);color:var(--biu-color-text-subtle)}
.db-datetime.is-overdue .db-datetime-trigger,.db-datetime.is-overdue .db-datetime-label,.db-datetime.is-overdue{color:var(--biu-color-danger)}
`

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

let installedStyleEl: HTMLStyleElement | null = null

export function ensureDbSearchStyle() {
  if (typeof document === 'undefined') return
  if (installedStyleEl?.isConnected) return
  let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = STYLE_ID
    document.head.appendChild(style)
  }
  if (style.textContent !== CSS) style.textContent = CSS
  installedStyleEl = style
}

const OPTION_SEL = [
  'button.db-pick-option',
  'button.db-search-option',
  'button.fsdb-viewcat-pick-main',
  'button.fsdb-person-option',
  'button.fsdb-ref-row',
  'button.tasks-viewdd-item-main',
  'button.tasks-sort-item',
  'button.tasks-viewdd-saveas',
].join(', ')

function optionCursorIndex(list: HTMLElement[]) {
  const i = list.findIndex(
    (el) =>
      el.classList.contains('is-active') ||
      el.classList.contains('is-selected') ||
      Boolean(el.closest('.is-active, .is-selected, .is-on')),
  )
  return i >= 0 ? i : 0
}

export function useOptionCursor(query: string) {
  const listRef = useRef<HTMLDivElement>(null)
  const cursor = useRef(0)
  const armed = useRef(false)
  const paint = () => {
    const list = [...(listRef.current?.querySelectorAll<HTMLElement>(OPTION_SEL) ?? [])]
    if (!list.length) return
    if (cursor.current < 0) cursor.current = 0
    if (cursor.current >= list.length) cursor.current = list.length - 1
    list.forEach((el, i) => {
      const on = armed.current && i === cursor.current
      el.classList.toggle('is-cursor', on)
      el.closest('.fsdb-viewcat-pick-row, .tasks-viewdd-item')?.classList.toggle('is-cursor', on)
    })
    if (armed.current) list[cursor.current]?.scrollIntoView({ block: 'nearest' })
  }
  useLayoutEffect(() => {
    armed.current = false
    const list = [...(listRef.current?.querySelectorAll<HTMLElement>(OPTION_SEL) ?? [])]
    cursor.current = optionCursorIndex(list)
    paint()
  }, [query])
  useLayoutEffect(() => {
    paint()
  })
  function onKeyDown(event: ReactKeyboardEvent, onEnter?: () => void) {
    const list = [...(listRef.current?.querySelectorAll<HTMLElement>(OPTION_SEL) ?? [])]
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      if (!list.length) return
      if (!armed.current) {
        armed.current = true
        cursor.current = optionCursorIndex(list)
      }
      const dir = event.key === 'ArrowDown' ? 1 : -1
      cursor.current = (cursor.current + dir + list.length) % list.length
      paint()
      return
    }
    if (event.key !== 'Enter') return
    event.preventDefault()
    event.stopPropagation()
    const hit = list[cursor.current] ?? list[0]
    if (hit) hit.click()
    else onEnter?.()
  }
  return { listRef, onKeyDown }
}

function SearchMark() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" width="14" height="14" fill="currentColor">
      <path
        fillRule="evenodd"
        d="M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Zm-.82 4.26a6 6 0 1 1 1.06-1.06l3.04 3.04a.75.75 0 1 1-1.06 1.06l-3.04-3.04Z"
        clipRule="evenodd"
      />
    </svg>
  )
}

export function DbMenu({
  anchor,
  onClose,
  children,
  footer,
  className,
  ...rest
}: {
  anchor: HTMLElement | null
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  className?: string
} & Record<string, unknown>) {
  useIsomorphicLayoutEffect(() => {
    ensureDbSearchStyle()
  }, [])
  return (
    <AnchorMenu
      anchor={anchor}
      onClose={onClose}
      className={className ? `db-search-menu fsdb-page ${className}` : 'db-search-menu fsdb-page'}
      {...rest}
    >
      {children}
      {footer ? <div className="db-search-foot">{footer}</div> : null}
    </AnchorMenu>
  )
}

export function DbSearchMenu({
  anchor,
  onClose,
  query,
  onQuery,
  placeholder = '搜索',
  children,
  empty,
  footer,
  onEnter,
  searchRef,
  ...rest
}: {
  anchor: HTMLElement | null
  onClose: () => void
  query: string
  onQuery: (next: string) => void
  placeholder?: string
  children: ReactNode
  empty?: ReactNode
  footer?: ReactNode
  onEnter?: () => void
  searchRef?: RefObject<HTMLInputElement | null>
} & Record<string, unknown>) {
  const innerRef = useRef<HTMLInputElement>(null)
  const inputRef = searchRef ?? innerRef
  const { listRef, onKeyDown } = useOptionCursor(query)
  useEffect(() => {
    const id = window.setTimeout(() => inputRef.current?.focus(), 0)
    return () => window.clearTimeout(id)
  }, [inputRef])
  return (
    <DbMenu
      anchor={anchor}
      onClose={onClose}
      footer={footer}
      onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Escape') return
        onKeyDown(event, onEnter)
      }}
      {...rest}
    >
      <label className="db-search-field">
        <SearchMark />
        <input
          ref={inputRef}
          value={query}
          placeholder={placeholder}
          aria-label={placeholder}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              onClose()
              return
            }
            onKeyDown(event, onEnter)
          }}
        />
      </label>
      <div className="db-search-list" ref={listRef}>
        {children}
        {empty}
      </div>
    </DbMenu>
  )
}

export function PickPanel({
  query,
  onQuery,
  placeholder = '',
  onEnter,
  picked,
  children,
  empty,
  className,
}: {
  query: string
  onQuery: (next: string) => void
  placeholder?: string
  onEnter?: () => void
  picked?: ReactNode
  children: ReactNode
  empty?: ReactNode
  className?: string
}) {
  useIsomorphicLayoutEffect(() => {
    ensureDbSearchStyle()
  }, [])
  const { listRef, onKeyDown } = useOptionCursor(query)
  return (
    <div
      className={className ? `db-pick ${className}` : 'db-pick'}
      onKeyDown={(event) => onKeyDown(event, onEnter)}
    >
      {picked ? <div className="db-pick-picked">{picked}</div> : null}
      <label className="db-search-field">
        <input
          value={query}
          autoFocus
          placeholder={placeholder}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => onKeyDown(event, onEnter)}
        />
      </label>
      <div className="db-pick-list" ref={listRef}>
        {children}
        {empty}
      </div>
    </div>
  )
}

export function PickOption({
  selected,
  onClick,
  children,
  className,
  title,
}: {
  selected?: boolean
  onClick: () => void
  children: ReactNode
  className?: string
  title?: string
}) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={selected || undefined}
      className={`db-pick-option${selected ? ' is-on' : ''}${className ? ` ${className}` : ''}`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      {children}
    </button>
  )
}

export function DbSearchOption({
  selected,
  onClick,
  children,
  mark,
}: {
  selected?: boolean
  onClick: () => void
  children: ReactNode
  mark?: ReactNode
}) {
  return (
    <button
      type="button"
      className={`db-search-option${selected ? ' is-selected' : ''}`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      <span className="db-search-option-main">{children}</span>
      {mark}
    </button>
  )
}
