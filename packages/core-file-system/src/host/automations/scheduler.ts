import { allocateRecordId, type DbRecord } from '@biu/type-file-system'
import { isVitestRuntime } from '@biu/host-runtime/env'
import type { AutomationEngine } from './engine.ts'
import type { AutomationsStore, StoredAutomationRule } from './store.ts'

const SCHEDULER_POLL_INTERVAL_MS = 30_000
const SCHEDULER_LEASE_MS = 90_000
const MAX_LOOKAHEAD_MINUTES = 60 * 24 * 366

type ParsedCronField = Set<number>

export type ParsedCronExpr = {
  minutes: ParsedCronField
  hours: ParsedCronField
  doms: ParsedCronField
  months: ParsedCronField
  dows: ParsedCronField
  domWildcard: boolean
  dowWildcard: boolean
}

function parseCronField(raw: string, min: number, max: number, normalizeDow = false): ParsedCronField {
  const out = new Set<number>()
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean)
  if (!parts.length) throw new Error(`invalid cron field: ${raw}`)

  for (const part of parts) {
    const [rangePart, stepPart] = part.split('/')
    const step = stepPart !== undefined ? Number(stepPart) : 1
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`invalid cron step in field: ${part}`)
    }
    let start = min
    let end = max
    if (rangePart !== '*' && rangePart !== '') {
      if (rangePart!.includes('-')) {
        const [aRaw, bRaw] = rangePart!.split('-')
        start = Number(aRaw)
        end = Number(bRaw)
      } else {
        start = Number(rangePart)
        end = stepPart !== undefined ? max : start
      }
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`cron value out of range (${min}-${max}): ${part}`)
    }
    for (let v = start; v <= end; v += step) {
      out.add(normalizeDow && v === 7 ? 0 : v)
    }
  }
  return out
}

export function parseCronExpression(expr: string): ParsedCronExpr {
  const fields = String(expr ?? '').trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(`cron expression must have 5 fields, got ${fields.length}: "${expr}"`)
  }
  const [minStr, hourStr, domStr, monStr, dowStr] = fields as [string, string, string, string, string]
  return {
    minutes: parseCronField(minStr, 0, 59),
    hours: parseCronField(hourStr, 0, 23),
    doms: parseCronField(domStr, 1, 31),
    months: parseCronField(monStr, 1, 12),
    dows: parseCronField(dowStr, 0, 7, true),
    domWildcard: domStr === '*',
    dowWildcard: dowStr === '*',
  }
}

export function validateCronMinimumInterval(expr: string, minMinutes = 5): boolean {
  const parsed = parseCronExpression(expr)
  const sortedMins = [...parsed.minutes].sort((a, b) => a - b)
  if (sortedMins.length <= 1) return true
  for (let i = 1; i < sortedMins.length; i += 1) {
    if (sortedMins[i]! - sortedMins[i - 1]! < minMinutes) return false
  }
  if (60 - sortedMins[sortedMins.length - 1]! + sortedMins[0]! < minMinutes) return false
  return true
}

type ZonedDateParts = {
  minute: number
  hour: number
  day: number
  month: number
  dow: number
}

const dtfCache = new Map<string, Intl.DateTimeFormat>()

function getFormatter(timezone: string): Intl.DateTimeFormat {
  const tz = timezone || 'UTC'
  const cached = dtfCache.get(tz)
  if (cached) return cached
  let fmt: Intl.DateTimeFormat
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    })
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    })
  }
  dtfCache.set(tz, fmt)
  return fmt
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

function getZonedParts(ms: number, timezone: string): ZonedDateParts {
  const parts = getFormatter(timezone).formatToParts(new Date(ms))
  let minute = 0
  let hour = 0
  let day = 1
  let month = 1
  let dow = 0
  for (const p of parts) {
    if (p.type === 'minute') minute = Number(p.value)
    else if (p.type === 'hour') hour = Number(p.value) % 24
    else if (p.type === 'day') day = Number(p.value)
    else if (p.type === 'month') month = Number(p.value)
    else if (p.type === 'weekday') dow = WEEKDAY_MAP[p.value] ?? 0
  }
  return { minute, hour, day, month, dow }
}

/**
 * Computes the next firing timestamp (epoch ms, aligned to minute boundary) strictly after `fromMs`.
 */
export function computeNextCronRun(cronExpr: string, timezone = 'UTC', fromMs = Date.now()): number {
  const parsed = parseCronExpression(cronExpr)
  const startMin = Math.floor(fromMs / 60_000) * 60_000 + 60_000
  let cursor = startMin
  for (let i = 0; i < MAX_LOOKAHEAD_MINUTES; i += 1) {
    const p = getZonedParts(cursor, timezone)
    if (!parsed.months.has(p.month)) {
      cursor += 60 * 60_000
      continue
    }
    const domMatch = parsed.doms.has(p.day)
    const dowMatch = parsed.dows.has(p.dow)
    const dayMatch =
      parsed.domWildcard && parsed.dowWildcard
        ? true
        : parsed.domWildcard
          ? dowMatch
          : parsed.dowWildcard
            ? domMatch
            : domMatch || dowMatch
    if (!dayMatch) {
      cursor += 60 * 60_000
      continue
    }
    if (!parsed.hours.has(p.hour)) {
      cursor += (60 - p.minute) * 60_000
      continue
    }
    if (parsed.minutes.has(p.minute)) {
      return cursor
    }
    cursor += 60_000
  }
  return fromMs + 24 * 60 * 60_000
}

export class AutomationScheduler {
  private timer: ReturnType<typeof setInterval> | null = null
  private ticking = false
  readonly leaseOwner: string

  constructor(
    private readonly store: AutomationsStore,
    private readonly engine: AutomationEngine,
    private readonly listCollectionRecords: (
      collectionPath: string,
      limit: number,
    ) => Promise<DbRecord[]>,
    opts?: { leaseOwner?: string },
  ) {
    this.leaseOwner = opts?.leaseOwner || `sched_${process.pid}_${allocateRecordId().slice(0, 8)}`
  }

  start(): () => void {
    if (isVitestRuntime() || this.timer) return () => this.stop()
    this.timer = setInterval(() => {
      void this.tickAsync().catch(() => undefined)
    }, SCHEDULER_POLL_INTERVAL_MS)
    if (typeof this.timer.unref === 'function') this.timer.unref()
    return () => this.stop()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async tickAsync(now = Date.now()): Promise<number> {
    if (!this.store.hasSqlDriver() || this.ticking) return 0
    this.ticking = true
    let fired = 0
    try {
      const claimed = await this.store.claimDueSchedulesAsync(now, this.leaseOwner, SCHEDULER_LEASE_MS, 20)
      for (const sched of claimed) {
        const rule = await this.store.getRuleAsync(sched.automationId)
        if (!rule || rule.status !== 'enabled' || rule.trigger.type !== 'schedule.cron') {
          await this.store.deleteScheduleAsync(sched.automationId).catch(() => undefined)
          continue
        }
        const nextRunAt = computeNextCronRun(rule.trigger.cron, rule.trigger.timezone || 'UTC', now)
        await this.store.advanceScheduleNextRunAsync(rule.id, nextRunAt)
        await this.executeScheduledRuleAsync(rule, now)
        fired += 1
      }
      return fired
    } finally {
      this.ticking = false
    }
  }

  private async executeScheduledRuleAsync(rule: StoredAutomationRule, now: number): Promise<void> {
    if (rule.trigger.type !== 'schedule.cron') return
    if (rule.trigger.mode === 'per_matching_record') {
      const maxRecords = Math.max(1, Math.min(200, rule.trigger.maxRecords ?? 50))
      const records = await this.listCollectionRecords(rule.collectionPath, maxRecords)
      for (const record of records.slice(0, maxRecords)) {
        await this.engine.evaluateAndExecuteRuleAsync(rule, {
          triggerType: 'schedule.cron',
          eventId: allocateRecordId(),
          record,
          at: now,
          bypassCooldown: true,
        })
      }
      return
    }
    await this.engine.evaluateAndExecuteRuleAsync(rule, {
      triggerType: 'schedule.cron',
      eventId: allocateRecordId(),
      at: now,
      bypassCooldown: true,
    })
  }
}
