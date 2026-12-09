import { useCallback, useEffect, useRef, useState } from 'react'
import { t as translate } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { HeadlessPopover } from './headless-popover.tsx'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'

ensureBiuUiLocales()

export type SidebarFilterOption = {
  value: string
  label: string
}

export type SidebarFilterSelectRow = {
  id: string
  label: string
  value: string
  defaultValue: string
  options: readonly SidebarFilterOption[]
  onChange: (value: string) => void
}

export type SidebarFilterToggleRow = {
  id: string
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}

export type SidebarFilterAction = {
  id: string
  label: string
  disabled?: boolean
  onSelect: () => void
}

export type SidebarFilterMenuProps = {
  testId?: string
  title?: string
  grouping?: SidebarFilterSelectRow
  ordering?: SidebarFilterSelectRow
  shows?: readonly SidebarFilterToggleRow[]
  filters?: readonly SidebarFilterSelectRow[]
  hasActiveFilters?: boolean
  onResetFilters?: () => void
  action?: SidebarFilterAction
}

export type TimeBucketKey = 'today' | 'week' | 'month' | 'older'

export const TIME_BUCKET_ORDER: ReadonlyArray<{ key: TimeBucketKey; label: string }> = [
  { key: 'today', get label() { return translate('sidebarFilter.bucket.today', undefined, { ns: BIU_UI_I18N_NS }) } },
  { key: 'week', get label() { return translate('sidebarFilter.bucket.week', undefined, { ns: BIU_UI_I18N_NS }) } },
  { key: 'month', get label() { return translate('sidebarFilter.bucket.month', undefined, { ns: BIU_UI_I18N_NS }) } },
  { key: 'older', get label() { return translate('sidebarFilter.bucket.older', undefined, { ns: BIU_UI_I18N_NS }) } },
]

const DAY_MS = 24 * 60 * 60 * 1000

export function timeBucketForTimestamp(ts?: number, now = Date.now()): TimeBucketKey {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return 'older'
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  if (ts >= startOfToday.getTime()) return 'today'
  if (ts >= startOfToday.getTime() - 6 * DAY_MS) return 'week'
  if (ts >= startOfToday.getTime() - 29 * DAY_MS) return 'month'
  return 'older'
}

type WidenPref<V> = V extends boolean ? boolean : V extends string ? string : V
type WidenedPrefs<T extends Record<string, string | boolean>> = { [K in keyof T]: WidenPref<T[K]> }

function readInitialSidebarPrefs<T extends Record<string, string | boolean>>(
  storageKey: string,
  defaults: T,
): WidenedPrefs<T> {
  try {
    const raw = readStorageString(storageKey)
    if (!raw) return defaults as WidenedPrefs<T>
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return defaults as WidenedPrefs<T>
    const merged = { ...(defaults as WidenedPrefs<T>) }
    for (const key of Object.keys(defaults) as Array<keyof T>) {
      const val = parsed[key as string]
      if (typeof val === typeof defaults[key]) {
        merged[key] = val as WidenedPrefs<T>[keyof T]
      }
    }
    return merged
  } catch {
    return defaults as WidenedPrefs<T>
  }
}

export function useSidebarViewPrefs<T extends Record<string, string | boolean>>(
  storageKey: string,
  defaults: T,
): [WidenedPrefs<T>, (patch: Partial<WidenedPrefs<T>>) => void, () => void] {
  const defaultsRef = useRef<WidenedPrefs<T>>(defaults as WidenedPrefs<T>)
  useEffect(() => {
    defaultsRef.current = defaults as WidenedPrefs<T>
  }, [defaults])

  const [prefs, setPrefs] = useState<WidenedPrefs<T>>(() => readInitialSidebarPrefs(storageKey, defaults))

  const patchPrefs = useCallback(
    (patch: Partial<WidenedPrefs<T>>) => {
      setPrefs((prev) => {
        const next = { ...prev, ...patch }
        try {
          writeStorageString(storageKey, JSON.stringify(next))
        } catch {
          /* ignore storage quota errors */
        }
        return next
      })
    },
    [storageKey],
  )

  const resetPrefs = useCallback(() => {
    const next = { ...defaultsRef.current }
    setPrefs(next)
    try {
      writeStorageString(storageKey, JSON.stringify(next))
    } catch {
      /* ignore */
    }
  }, [storageKey])

  return [prefs, patchPrefs, resetPrefs]
}

function FilterLinesGlyph({ className = 'size-3.5 shrink-0' }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path
        d="M2.5 4h11M4.5 8h7M6.5 12h3"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  )
}

function ChevronRightGlyph({ open }: { open: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={`size-3.5 shrink-0 text-(--biu-color-text-subtle) transition-transform duration-150 ${
        open ? 'rotate-90' : ''
      }`}
    >
      <path
        d="M6.25 4.25 10 8l-3.75 3.75"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

const BRIGHT_EMPHASIS_COLOR = 'color-mix(in srgb, var(--biu-color-emphasis) 72%, #ffffff)'

function CheckGlyph() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="size-3.5 shrink-0"
      style={{ color: BRIGHT_EMPHASIS_COLOR }}
    >
      <path
        d="M3.5 8.5 6.5 11.5 12.5 4.75"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * Cursor 风格的侧边栏视图控制浮窗（分组 / 排序 / 显示 / 筛选 + 一键重置）。
 * 复用于左侧边栏的「聊天 / 代理 / 文档」三个分区，所有偏好存放在本地 localStorage。
 */
export function SidebarFilterMenu({
  testId = 'sidebar-filter',
  title,
  grouping,
  ordering,
  shows,
  filters,
  hasActiveFilters,
  onResetFilters,
  action,
}: SidebarFilterMenuProps) {
  const t = useT(BIU_UI_I18N_NS)
  const resolvedTitle = title ?? t('sidebarFilter.defaultTitle')
  const [open, setOpen] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const computedFilterActive =
    hasActiveFilters ??
    Boolean(filters?.some((f) => f.value !== f.defaultValue))
  const hasNonDefaultView =
    computedFilterActive ||
    Boolean(grouping && grouping.value !== grouping.defaultValue) ||
    Boolean(ordering && ordering.value !== ordering.defaultValue)

  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next)
    if (!next) setExpandedId(null)
  }, [])

  const renderSelectSection = (row: SidebarFilterSelectRow, showDot = false) => {
    const isExpanded = expandedId === row.id
    const currentLabel = row.options.find((opt) => opt.value === row.value)?.label ?? row.value
    const isActive = row.value !== row.defaultValue
    return (
      <div key={row.id} className="min-w-0">
        <button
          type="button"
          data-testid={`${testId}-row-${row.id}`}
          aria-expanded={isExpanded}
          className="flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 bg-transparent px-2.5 text-[12.5px] text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-popover-hover)"
          onClick={() => setExpandedId((prev) => (prev === row.id ? null : row.id))}
        >
          <span className="truncate font-normal">{row.label}</span>
          <span className="flex shrink-0 items-center gap-1.5">
            {showDot && isActive ? (
              <span
                className="size-1.5 rounded-full"
                style={{ backgroundColor: BRIGHT_EMPHASIS_COLOR }}
                aria-hidden="true"
              />
            ) : !showDot ? (
              <span className="text-[12px] text-(--biu-color-text-muted)">{currentLabel}</span>
            ) : null}
            <ChevronRightGlyph open={isExpanded} />
          </span>
        </button>
        {isExpanded ? (
          <div className="my-0.5 space-y-0.5 rounded-[8px] bg-(--biu-color-bg-muted)/55 p-1">
            {row.options.map((opt) => {
              const selected = opt.value === row.value
              return (
                <button
                  key={opt.value}
                  type="button"
                  data-testid={`${testId}-opt-${row.id}-${opt.value}`}
                  className={`flex h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] border-0 px-2 text-left text-[12px] transition-colors ${
                    selected
                      ? 'bg-(--biu-color-bg-elevated) font-medium text-(--biu-color-text)'
                      : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
                  }`}
                  onClick={() => row.onChange(opt.value)}
                >
                  <span className="truncate">{opt.label}</span>
                  {selected ? <CheckGlyph /> : null}
                </button>
              )
            })}
          </div>
        ) : null}
      </div>
    )
  }

  const hasShows = Boolean(shows?.length)
  const hasFilters = Boolean(filters?.length)
  const showsExpanded = expandedId === '__shows__'

  return (
    <HeadlessPopover
      open={open}
      onOpenChange={handleOpenChange}
      side="right"
      align="start"
      sideOffset={8}
      zIndex={240}
      trigger={
        <button
          type="button"
          data-testid={`${testId}-trigger`}
          data-active={hasNonDefaultView ? 'true' : 'false'}
          title={resolvedTitle}
          aria-label={resolvedTitle}
          aria-haspopup="menu"
          aria-expanded={open}
          className={`grid size-6 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 transition-colors hover:bg-(--biu-color-bg-hover) ${
            open || hasNonDefaultView
              ? ''
              : 'text-(--biu-color-text-muted) hover:text-(--biu-color-text)'
          }`}
          style={open || hasNonDefaultView ? { color: BRIGHT_EMPHASIS_COLOR } : undefined}
          onClick={(event) => event.stopPropagation()}
        >
          <FilterLinesGlyph />
        </button>
      }
    >
      <div
        role="menu"
        data-testid={`${testId}-popover`}
        data-sidebar-flyout-keep=""
        className="w-[236px] rounded-[12px] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover)/98 p-1.5 text-(--biu-color-text) shadow-(--biu-shadow-popover) backdrop-blur-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="space-y-0.5">
          {grouping ? renderSelectSection(grouping, false) : null}
          {ordering ? renderSelectSection(ordering, false) : null}
          {hasShows ? (
            <div className="min-w-0">
              <button
                type="button"
                data-testid={`${testId}-row-shows`}
                aria-expanded={showsExpanded}
                className="flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 bg-transparent px-2.5 text-[12.5px] text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-popover-hover)"
                onClick={() => setExpandedId((prev) => (prev === '__shows__' ? null : '__shows__'))}
              >
                <span className="truncate">{t('sidebarFilter.show')}</span>
                <ChevronRightGlyph open={showsExpanded} />
              </button>
              {showsExpanded ? (
                <div className="my-0.5 space-y-0.5 rounded-[8px] bg-(--biu-color-bg-muted)/55 p-1">
                  {shows!.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`${testId}-show-${item.id}`}
                      role="menuitemcheckbox"
                      aria-checked={item.checked}
                      className="flex h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] border-0 bg-transparent px-2 text-left text-[12px] text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-popover-hover)"
                      onClick={() => item.onChange(!item.checked)}
                    >
                      <span className="truncate">{item.label}</span>
                      {item.checked ? <CheckGlyph /> : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {hasFilters ? (
          <>
            <div className="my-1.5 h-px bg-(--biu-color-border)/60" />
            <div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-medium text-(--biu-color-text-subtle)">
              <span>{t('sidebarFilter.filter')}</span>
              {onResetFilters ? (
                <button
                  type="button"
                  data-testid={`${testId}-reset`}
                  disabled={!hasNonDefaultView}
                  className={`border-0 bg-transparent p-0 text-[11px] transition-colors ${
                    hasNonDefaultView
                      ? 'cursor-pointer text-(--biu-color-text-muted) hover:text-(--biu-color-text)'
                      : 'cursor-default text-(--biu-color-text-subtle)/50'
                  }`}
                  onClick={() => {
                    onResetFilters()
                    setExpandedId(null)
                  }}
                >
                  {t('sidebarFilter.reset')}
                </button>
              ) : null}
            </div>
            <div className="space-y-0.5">
              {filters!.map((filter) => renderSelectSection(filter, true))}
            </div>
          </>
        ) : null}

        {action ? (
          <>
            <div className="my-1.5 h-px bg-(--biu-color-border)/60" />
            <button
              type="button"
              data-testid={`${testId}-action-${action.id}`}
              disabled={action.disabled}
              className={`flex h-8 w-full items-center rounded-[8px] border-0 bg-transparent px-2.5 text-left text-[12.5px] transition-colors ${
                action.disabled
                  ? 'cursor-default text-(--biu-color-text-subtle)/50'
                  : 'cursor-pointer text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)'
              }`}
              onClick={() => {
                if (action.disabled) return
                action.onSelect()
                handleOpenChange(false)
              }}
            >
              {action.label}
            </button>
          </>
        ) : null}
      </div>
    </HeadlessPopover>
  )
}
