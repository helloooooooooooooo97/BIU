/** ReUI / shadcn 风格日历（底层基于 `react-day-picker` v9），宿主 `@biu/biu-ui` 导出。 */
import { cva } from 'class-variance-authority'
import { useMemo, useState, type ButtonHTMLAttributes, type HTMLAttributes } from 'react'
import { DayPicker, type ChevronProps, type DayButtonProps } from 'react-day-picker'
import { useT } from '@biu/public-i18n/react'
import { Button } from './button.tsx'
import { cn } from './cn.ts'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'

ensureBiuUiLocales()

export function startOfDay(value: Date) {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate())
}

export function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

function monthHead(value: Date) {
  return new Date(value.getFullYear(), value.getMonth(), 1)
}

function dayKey(day: Date) {
  return `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`
}

const calendarDayVariants = cva(
  'biu-calendar-day inline-flex h-[var(--biu-size-control-md)] w-[var(--biu-size-control-md)] items-center justify-center rounded-[var(--biu-radius-md)] border text-[length:var(--biu-font-size-3)] font-medium leading-none',
  {
    variants: {
      tone: {
        idle: 'border-transparent text-biu-text hover:bg-biu-hover',
        outside: 'border-transparent text-biu-text-subtle hover:bg-biu-hover hover:text-biu-text',
        today: 'border-biu-border bg-biu-hover text-biu-text',
        selected: 'border-biu-text bg-biu-text text-biu-bg hover:bg-biu-text',
        disabled: 'cursor-default border-transparent text-biu-text-subtle opacity-40',
      },
    },
    defaultVariants: { tone: 'idle' },
  },
)

export { calendarDayVariants }

function NavMark({ dir }: { dir: 'prev' | 'next' }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6">
      {dir === 'prev' ? <path d="M10 3 5 8l5 5" /> : <path d="M6 3l5 5-5 5" />}
    </svg>
  )
}

function CalendarChevron({ orientation }: ChevronProps) {
  return <NavMark dir={orientation === 'left' ? 'prev' : 'next'} />
}

function CalendarNavButton({
  className,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <Button
      variant="ghost"
      className={cn('h-[var(--biu-size-control-md)] w-[var(--biu-size-control-md)] px-0', className)}
      {...props}
    >
      {children}
    </Button>
  )
}

function CalendarDayButton({
  day,
  modifiers,
  className,
  ...props
}: DayButtonProps) {
  const tone = modifiers.disabled
    ? 'disabled'
    : modifiers.selected
      ? 'selected'
      : modifiers.today
        ? 'today'
        : modifiers.outside
          ? 'outside'
          : 'idle'
  return (
    <button
      {...props}
      type="button"
      disabled={Boolean(modifiers.disabled)}
      aria-current={modifiers.today ? 'date' : undefined}
      aria-pressed={Boolean(modifiers.selected)}
      aria-label={dayKey(day.date)}
      className={cn(calendarDayVariants({ tone }), className)}
    >
      {day.date.getDate()}
    </button>
  )
}

const CALENDAR_COMPONENTS = {
  Chevron: CalendarChevron,
  PreviousMonthButton: CalendarNavButton,
  NextMonthButton: CalendarNavButton,
  DayButton: CalendarDayButton,
}

const CALENDAR_CLASS_NAMES = {
  root: 'relative',
  months: 'relative',
  month: 'w-full',
  month_caption: 'mb-2 flex h-[var(--biu-size-control-md)] items-center justify-center px-8',
  caption_label: 'min-w-0 truncate text-center text-[length:var(--biu-font-size-3)] font-semibold tracking-tight',
  nav: 'pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-between',
  button_previous: 'pointer-events-auto',
  button_next: 'pointer-events-auto',
  month_grid: 'w-full border-collapse',
  weekdays: 'mb-1 grid grid-cols-7 text-center text-[length:var(--biu-font-size-1)] font-medium text-biu-text-subtle',
  weekday: 'h-[22px] font-medium leading-[22px]',
  weeks: 'flex flex-col gap-y-0.5',
  week: 'grid grid-cols-7 justify-items-center',
  day: 'p-0',
}

export function Calendar({
  value,
  defaultValue,
  onChange,
  month,
  defaultMonth,
  onMonthChange,
  disabledDate,
  className,
  ...rest
}: {
  value?: Date | null
  defaultValue?: Date | null
  onChange?: (next: Date) => void
  month?: Date
  defaultMonth?: Date
  onMonthChange?: (next: Date) => void
  disabledDate?: (day: Date) => boolean
  className?: string
} & Omit<HTMLAttributes<HTMLDivElement>, 'onChange' | 'defaultValue'>) {
  const t = useT(BIU_UI_I18N_NS)
  const selected = value === undefined ? defaultValue ?? null : value
  const monthControlled = month !== undefined && typeof onMonthChange === 'function'
  const [innerMonth, setInnerMonth] = useState(() => monthHead(month ?? defaultMonth ?? selected ?? new Date()))
  const view = monthHead(monthControlled ? month! : innerMonth)

  const formatters = useMemo(
    () => ({
      formatCaption: (date: Date) =>
        t('calendar.monthTitle', {
          year: date.getFullYear(),
          month: t(`calendar.month.${date.getMonth() + 1}`),
        }),
      formatWeekdayName: (date: Date) => t(`calendar.weekday.${date.getDay()}`),
    }),
    [t],
  )

  const labels = useMemo(
    () => ({
      labelPrevious: () => t('calendar.prevMonth'),
      labelNext: () => t('calendar.nextMonth'),
      labelDayButton: (date: Date) => dayKey(date),
    }),
    [t],
  )

  function showMonth(next: Date) {
    const head = monthHead(next)
    if (!monthControlled) setInnerMonth(head)
    onMonthChange?.(head)
  }

  return (
    <div
      className={cn(
        'biu-calendar w-[252px] rounded-[var(--biu-radius-md)] border border-biu-border bg-biu-bg p-2.5 text-[length:var(--biu-font-size-3)] text-biu-text',
        className,
      )}
      {...rest}
    >
      <DayPicker
        mode="single"
        required
        weekStartsOn={1}
        showOutsideDays
        fixedWeeks
        month={view}
        onMonthChange={showMonth}
        selected={selected ?? undefined}
        disabled={disabledDate}
        onSelect={(day) => {
          if (!day) return
          const normalized = startOfDay(day)
          if (disabledDate?.(normalized)) return
          if (
            normalized.getMonth() !== view.getMonth() ||
            normalized.getFullYear() !== view.getFullYear()
          ) {
            showMonth(normalized)
          }
          onChange?.(normalized)
        }}
        components={CALENDAR_COMPONENTS}
        formatters={formatters}
        labels={labels}
        classNames={CALENDAR_CLASS_NAMES}
      />
    </div>
  )
}
