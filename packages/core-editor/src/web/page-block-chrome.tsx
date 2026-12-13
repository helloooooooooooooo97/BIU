import { useEffect, useRef, useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import { EDITOR_I18N_NS } from './locales/index.ts'

export const field = {
  width: '100%',
  boxSizing: 'border-box' as const,
  border: 'none',
  outline: 'none',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
}

export function hold(event: { preventDefault: () => void }) {
  event.preventDefault()
}

export function cssBoxSize(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return `${Math.round(value)}px`
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text || undefined
}

export function NavTitle({
  value,
  readOnly,
  testId,
  onCommit,
}: {
  value: string
  readOnly?: boolean
  testId: string
  onCommit?: (next: string) => void
}) {
  const t = useT(EDITOR_I18N_NS)
  const [draft, setDraft] = useState(value)
  useEffect(() => {
    setDraft(value)
  }, [value])
  const commit = () => {
    const next = draft.trim()
    if (!next || next === value) {
      setDraft(value)
      return
    }
    onCommit?.(next)
  }
  return (
    <input
      className="page-block-expand-nav-title"
      data-testid={testId}
      data-biu-ignore
      readOnly={readOnly || !onCommit}
      value={draft}
      placeholder={t('common.title')}
      aria-label={t('common.title')}
      onMouseDown={(event) => event.stopPropagation()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          event.currentTarget.blur()
        }
        if (event.key === 'Escape') {
          setDraft(value)
          event.currentTarget.blur()
        }
      }}
    />
  )
}

export function HeightGrip({
  boxRef,
  onHeight,
  testId,
  label,
  minHeight = 160,
}: {
  boxRef: { current: HTMLElement | null }
  onHeight: (height: number) => void
  testId: string
  label: string
  minHeight?: number
}) {
  const onHeightRef = useRef(onHeight)
  const cleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    onHeightRef.current = onHeight
  }, [onHeight])

  useEffect(() => () => cleanupRef.current?.(), [])

  return (
    <button
      type="button"
      data-testid={testId}
      data-biu-ignore
      tabIndex={-1}
      title={label}
      aria-label={label}
      onPointerDown={(event) => {
        event.preventDefault()
        event.stopPropagation()
        const box = boxRef.current
        if (!box) return
        cleanupRef.current?.()
        const start = { y: event.clientY, h: box.offsetHeight }
        const prevInlineHeight = box.style.height
        let latestHeight: number | null = null
        const move = (moveEvent: PointerEvent) => {
          moveEvent.preventDefault()
          const next = Math.max(minHeight, Math.round(start.h + moveEvent.clientY - start.y))
          latestHeight = next
          box.style.height = `${next}px`
        }
        const finish = (commit: boolean) => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onCancel)
          cleanupRef.current = null
          if (commit && latestHeight != null) {
            onHeightRef.current(latestHeight)
          } else if (!commit && latestHeight != null) {
            box.style.height = prevInlineHeight
          }
        }
        const onUp = () => finish(true)
        const onCancel = () => finish(false)
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onCancel)
        cleanupRef.current = onCancel
      }}
      style={{
        appearance: 'none',
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 18,
        height: 10,
        margin: 0,
        padding: 0,
        cursor: 'ns-resize',
        border: 'none',
        borderRadius: 0,
        background: 'transparent',
      }}
    />
  )
}
