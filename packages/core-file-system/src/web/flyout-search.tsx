import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { DbCommand, DbCommandInput, DbCommandList, useInsideDbCommand } from '@biu/biu-ui/db-search'

export function flyoutQueryMatch(text: string, q: string) {
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  return text.toLowerCase().includes(needle)
}

export function FlyoutSearch({
  value,
  onChange,
  onListKeyDown,
}: {
  value: string
  onChange: (next: string) => void
  onListKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  const insideCommand = useInsideDbCommand()
  useEffect(() => {
    const id = window.requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }))
    return () => window.cancelAnimationFrame(id)
  }, [])
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      if (!value) return
      event.preventDefault()
      event.stopPropagation()
      onChange('')
      return
    }
    onListKeyDown?.(event)
  }
  if (insideCommand) {
    return (
      <DbCommandInput
        ref={ref}
        className="tasks-sort-search font-medium"
        data-testid="tasks-sort-search"
        value={value}
        placeholder="搜索…"
        aria-label="搜索"
        onValueChange={onChange}
        onKeyDown={handleKeyDown}
      />
    )
  }
  return (
    <input
      ref={ref}
      className="tasks-sort-search font-medium"
      data-testid="tasks-sort-search"
      value={value}
      placeholder="搜索…"
      aria-label="搜索"
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={handleKeyDown}
    />
  )
}

export function FlyoutEmpty() {
  return (
    <div className="tasks-viewdd-empty" data-testid="tasks-sort-empty">
      没有匹配项
    </div>
  )
}

export function SearchableFlyout({
  className,
  defaultValue,
  children,
}: {
  className: string
  defaultValue?: string
  children: (q: string) => ReactNode
}) {
  const [q, setQ] = useState('')
  return (
    <DbCommand
      className={`fsdb-tool-flyout ${className}`}
      role="menu"
      label="搜索"
      defaultValue={defaultValue}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter') {
          event.stopPropagation()
        }
      }}
    >
      <FlyoutSearch value={q} onChange={setQ} />
      <DbCommandList className="tasks-sort-list" label="选项">
        {children(q)}
      </DbCommandList>
    </DbCommand>
  )
}
