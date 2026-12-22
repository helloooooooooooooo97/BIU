/**
 * Shared presentational pieces for the Home "Focus & Health" widgets: a thin SVG progress
 * ring (no filters), widget header, settings view fields (preset chips + stepper), switch row,
 * and hooks for persisted stores and a wall-clock ticker.
 */
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react'
import { useI18n } from '@biu/public-i18n/react'
import { Cog6ToothIcon, MinusIcon, PlusIcon } from '@heroicons/react/16/solid'
import { clamp01, clampInt, type IntRange, type WellnessStore } from './kit.ts'

export function useWellnessStore<T>(store: WellnessStore<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get)
}

/**
 * Wall-clock "now" that ticks every `intervalMs` while `active`, and re-syncs immediately when
 * the tab becomes visible / regains focus (after background throttling or system sleep).
 * Returns `[now, refresh]`; call `refresh()` after user actions that move timestamps.
 */
export function useWellnessClock(active: boolean, intervalMs = 1000): [number, () => void] {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const sync = () => setNow(Date.now())
    const timer = active ? window.setInterval(sync, intervalMs) : 0
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') sync()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', sync)
    window.addEventListener('pageshow', sync)
    return () => {
      if (timer) window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', sync)
      window.removeEventListener('pageshow', sync)
    }
  }, [active, intervalMs])

  return [now, () => setNow(Date.now())]
}

/** Thin, filter-free SVG ring. Size comes from CSS (`--well-ring-size`) so @container rules can adapt it. */
export function WellnessRing({
  progress,
  className = '',
  label,
  thickness = 5,
  testId,
  children,
}: {
  progress: number
  className?: string
  label: string
  thickness?: number
  testId?: string
  children?: ReactNode
}) {
  const pct = clamp01(progress)
  const radius = 50 - thickness / 2
  return (
    <div
      className={`workbench-home-well-ring${pct > 0 ? ' has-progress' : ''}${pct >= 1 ? ' is-full' : ''}${className ? ` ${className}` : ''}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct * 100)}
      data-testid={testId}
    >
      <svg className="workbench-home-well-ring-svg" viewBox="0 0 100 100" aria-hidden>
        <circle className="workbench-home-well-ring-track" cx="50" cy="50" r={radius} strokeWidth={thickness} />
        <circle
          className="workbench-home-well-ring-arc"
          cx="50"
          cy="50"
          r={radius}
          strokeWidth={thickness}
          pathLength={100}
          strokeDasharray="100 100"
          strokeDashoffset={100 - pct * 100}
        />
      </svg>
      <div className="workbench-home-well-ring-center">{children}</div>
    </div>
  )
}

export function WellnessHead({
  icon: Icon,
  title,
  children,
}: {
  icon: ComponentType<{ className?: string }>
  title: string
  children?: ReactNode
}) {
  return (
    <div className="workbench-home-widget-head">
      <span className="workbench-home-section-label">
        <Icon className="size-3.5 shrink-0" />
        <span>{title}</span>
      </span>
      {children ? <div className="workbench-home-well-head-actions">{children}</div> : null}
    </div>
  )
}

export function WellnessGearButton({
  open,
  label,
  testId,
  onToggle,
}: {
  open: boolean
  label: string
  testId?: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      className={`workbench-home-well-icon-btn${open ? ' is-active' : ''}`}
      aria-label={label}
      aria-expanded={open}
      title={label}
      data-testid={testId}
      onClick={onToggle}
    >
      <Cog6ToothIcon className="size-3.5 shrink-0" />
    </button>
  )
}

export function WellnessSettings({
  testId,
  onDone,
  children,
}: {
  testId?: string
  onDone: () => void
  children: ReactNode
}) {
  const { t } = useI18n('shell')
  return (
    <div className="workbench-home-well-settings" data-testid={testId}>
      <div className="workbench-home-well-settings-list">{children}</div>
      <div className="workbench-home-well-settings-foot">
        <button type="button" className="workbench-home-well-done" onClick={onDone}>
          {t('workbench.home.widgets.settingsDone')}
        </button>
      </div>
    </div>
  )
}

export function WellnessNumberField({
  id,
  label,
  value,
  range,
  unit,
  presets,
  testId,
  onChange,
}: {
  id: string
  label: string
  value: number
  range: IntRange
  unit: string
  presets?: readonly number[]
  testId?: string
  onChange: (next: number) => void
}) {
  const { t } = useI18n('shell')
  const step = range.step ?? 1
  const [draft, setDraft] = useState(String(value))
  const [syncedValue, setSyncedValue] = useState(value)
  if (syncedValue !== value) {
    setSyncedValue(value)
    setDraft(String(value))
  }

  const commit = (raw: unknown) => {
    const next = clampInt(raw, range, value)
    setDraft(String(next))
    if (next !== value) onChange(next)
  }

  return (
    <div className="workbench-home-well-field">
      <label className="workbench-home-well-field-label" htmlFor={id}>
        <span>{label}</span>
        <span className="workbench-home-well-field-range">
          {t('workbench.home.widgets.rangeHint', { min: range.min, max: range.max, unit })}
        </span>
      </label>
      <div className="workbench-home-well-field-controls">
        {presets?.length ? (
          <div className="workbench-home-well-chips">
            {presets.map((preset) => (
              <button
                key={preset}
                type="button"
                className={`workbench-home-well-chip${preset === value ? ' is-active' : ''}`}
                aria-pressed={preset === value}
                onClick={() => commit(preset)}
              >
                {preset}
              </button>
            ))}
          </div>
        ) : null}
        <div className="workbench-home-well-stepper">
          <button
            type="button"
            className="workbench-home-well-stepper-btn"
            aria-label={t('workbench.home.widgets.decrease')}
            disabled={value <= range.min}
            onClick={() => commit(value - step)}
          >
            <MinusIcon className="size-3 shrink-0" />
          </button>
          <input
            id={id}
            className="workbench-home-well-stepper-input"
            inputMode="numeric"
            value={draft}
            data-testid={testId}
            onChange={(event) => setDraft(event.target.value.replace(/[^\d]/g, '').slice(0, 5))}
            onBlur={() => commit(draft)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                commit(draft)
              }
            }}
          />
          <span className="workbench-home-well-stepper-unit">{unit}</span>
          <button
            type="button"
            className="workbench-home-well-stepper-btn"
            aria-label={t('workbench.home.widgets.increase')}
            disabled={value >= range.max}
            onClick={() => commit(value + step)}
          >
            <PlusIcon className="size-3 shrink-0" />
          </button>
        </div>
      </div>
    </div>
  )
}

export function WellnessSwitch({
  label,
  hint,
  checked,
  testId,
  onChange,
}: {
  label: string
  hint?: string
  checked: boolean
  testId?: string
  onChange: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className="workbench-home-well-switch-row"
      data-testid={testId}
      onClick={() => onChange(!checked)}
    >
      <span className="workbench-home-well-switch-copy">
        <span className="workbench-home-well-switch-label">{label}</span>
        {hint ? <span className="workbench-home-well-switch-hint">{hint}</span> : null}
      </span>
      <span className={`workbench-home-well-switch${checked ? ' is-on' : ''}`} aria-hidden>
        <span className="workbench-home-well-switch-knob" />
      </span>
    </button>
  )
}

/** Minimal water-drop glyph (heroicons has none), sized/colored like the 16px solid set. */
export function WaterDropIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M8 1.25c.27 0 .52.14.67.37 1.5 2.3 4.08 5.62 4.08 8.13a4.75 4.75 0 0 1-9.5 0c0-2.51 2.58-5.83 4.08-8.13A.8.8 0 0 1 8 1.25Zm-2.1 8.6a.6.6 0 0 0-1.2.1 3.3 3.3 0 0 0 2.88 3.1.6.6 0 1 0 .15-1.19A2.1 2.1 0 0 1 5.9 9.85Z" />
    </svg>
  )
}
