/**
 * Domain state for the Home "Focus & Health" widgets.
 *
 * Every timer is anchored on wall-clock timestamps (`endsAt` / `nextRemindAt`) instead of
 * decrementing counters, so switching tabs, leaving Home, reloading or waking from sleep keeps
 * the remaining time exact. Reducers are pure; `check*Due` functions are idempotent completion
 * checks that claim the transition in storage *before* any side effect (notice / counters), so a
 * single completion is announced exactly once across widget instances, alarms and browser tabs.
 */
import { t } from '@biu/public-i18n'
import { isHomeWidgetVisibleInSavedLayout } from '../home-widgets.ts'
import {
  MINUTE_MS,
  asDateKey,
  asRecord,
  asTimestamp,
  clampInt,
  createRunId,
  createWellnessStore,
  localDateKey,
  scheduleWellnessAlarm,
  sendWellnessNotice,
  type IntRange,
} from './kit.ts'

function todayKey(now: number): string {
  return localDateKey(new Date(now))
}

function asBool(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback
}

// ===========================================================================
// Focus timer (Pomodoro)
// ===========================================================================

export type FocusMode = 'focus' | 'short' | 'long'
export type FocusStatus = 'idle' | 'running' | 'paused'

export const FOCUS_MODES: readonly FocusMode[] = ['focus', 'short', 'long']
export const FOCUS_MINUTES_RANGE: IntRange = { min: 1, max: 180, step: 1 }
export const FOCUS_PRESETS: Record<FocusMode, readonly number[]> = {
  focus: [15, 25, 45, 60],
  short: [3, 5, 10],
  long: [15, 20, 30],
}
/** A long break is suggested after every N completed focus sessions. */
export const FOCUS_LONG_BREAK_EVERY = 4

export interface FocusConfig {
  focusMin: number
  shortMin: number
  longMin: number
  notify: boolean
}

export const DEFAULT_FOCUS_CONFIG: FocusConfig = { focusMin: 25, shortMin: 5, longMin: 15, notify: true }

export function normalizeFocusConfig(raw: unknown): FocusConfig {
  const rec = asRecord(raw)
  return {
    focusMin: clampInt(rec.focusMin, FOCUS_MINUTES_RANGE, DEFAULT_FOCUS_CONFIG.focusMin),
    shortMin: clampInt(rec.shortMin, FOCUS_MINUTES_RANGE, DEFAULT_FOCUS_CONFIG.shortMin),
    longMin: clampInt(rec.longMin, FOCUS_MINUTES_RANGE, DEFAULT_FOCUS_CONFIG.longMin),
    notify: asBool(rec.notify, DEFAULT_FOCUS_CONFIG.notify),
  }
}

export function focusMinutes(config: FocusConfig, mode: FocusMode): number {
  return mode === 'focus' ? config.focusMin : mode === 'short' ? config.shortMin : config.longMin
}

export function focusDurationMs(config: FocusConfig, mode: FocusMode): number {
  return focusMinutes(config, mode) * MINUTE_MS
}

export interface FocusTimerState {
  mode: FocusMode
  status: FocusStatus
  /** Wall-clock end (targetEndAt) while running. */
  endsAt: number
  /** Remaining time snapshot while idle/paused. */
  remainingMs: number
  /** Total length of the current run (fixed at start so config edits never skew progress). */
  durationMs: number
  runId: string
  completedRunId: string
  /** Mode that just finished (cleared by the next user action) for a gentle completion hint. */
  lastCompleted: FocusMode | null
}

function isFocusMode(raw: unknown): raw is FocusMode {
  return raw === 'focus' || raw === 'short' || raw === 'long'
}

export function createIdleFocusState(mode: FocusMode, config: FocusConfig): FocusTimerState {
  const durationMs = focusDurationMs(config, mode)
  return {
    mode,
    status: 'idle',
    endsAt: 0,
    remainingMs: durationMs,
    durationMs,
    runId: '',
    completedRunId: '',
    lastCompleted: null,
  }
}

export function normalizeFocusTimer(raw: unknown, config: FocusConfig = DEFAULT_FOCUS_CONFIG): FocusTimerState {
  const rec = asRecord(raw)
  const mode = isFocusMode(rec.mode) ? rec.mode : 'focus'
  const base = createIdleFocusState(mode, config)
  const status: FocusStatus = rec.status === 'running' || rec.status === 'paused' ? rec.status : 'idle'
  const durationMs = asTimestamp(rec.durationMs) || base.durationMs
  const endsAt = asTimestamp(rec.endsAt)
  if (status === 'running' && !endsAt) return base
  const remainingRaw = typeof rec.remainingMs === 'number' && Number.isFinite(rec.remainingMs) ? rec.remainingMs : durationMs
  return {
    mode,
    status,
    endsAt: status === 'running' ? endsAt : 0,
    remainingMs: Math.max(0, Math.min(durationMs, remainingRaw)),
    durationMs,
    runId: typeof rec.runId === 'string' ? rec.runId : '',
    completedRunId: typeof rec.completedRunId === 'string' ? rec.completedRunId : '',
    lastCompleted: isFocusMode(rec.lastCompleted) ? rec.lastCompleted : null,
  }
}

export function focusRemainingMs(state: FocusTimerState, now: number): number {
  if (state.status !== 'running') return state.remainingMs
  return Math.max(0, Math.min(state.durationMs, state.endsAt - now))
}

export function startFocus(state: FocusTimerState, now: number, config: FocusConfig): FocusTimerState {
  if (state.status === 'running') return state
  if (state.status === 'paused' && state.remainingMs > 0) {
    return { ...state, status: 'running', endsAt: now + state.remainingMs, lastCompleted: null }
  }
  const durationMs = state.status === 'idle' && state.remainingMs > 0 ? state.durationMs : focusDurationMs(config, state.mode)
  const remainingMs = state.status === 'idle' && state.remainingMs > 0 ? state.remainingMs : durationMs
  return {
    ...state,
    status: 'running',
    durationMs,
    remainingMs,
    endsAt: now + remainingMs,
    runId: createRunId(now),
    lastCompleted: null,
  }
}

export function pauseFocus(state: FocusTimerState, now: number): FocusTimerState {
  if (state.status !== 'running') return state
  return { ...state, status: 'paused', remainingMs: focusRemainingMs(state, now), endsAt: 0 }
}

export function resetFocus(state: FocusTimerState, config: FocusConfig): FocusTimerState {
  return { ...createIdleFocusState(state.mode, config), completedRunId: state.completedRunId }
}

export function selectFocusMode(state: FocusTimerState, mode: FocusMode, config: FocusConfig): FocusTimerState {
  return { ...createIdleFocusState(mode, config), completedRunId: state.completedRunId }
}

/** Applies edited durations to an idle timer immediately; running/paused runs keep their length. */
export function applyFocusConfig(state: FocusTimerState, config: FocusConfig): FocusTimerState {
  if (state.status !== 'idle') return state
  const durationMs = focusDurationMs(config, state.mode)
  if (durationMs === state.durationMs && state.remainingMs === durationMs) return state
  return { ...state, durationMs, remainingMs: durationMs }
}

export function nextFocusMode(completed: FocusMode, focusDoneAfter: number): FocusMode {
  if (completed !== 'focus') return 'focus'
  return focusDoneAfter > 0 && focusDoneAfter % FOCUS_LONG_BREAK_EVERY === 0 ? 'long' : 'short'
}

export interface FocusTickResult {
  state: FocusTimerState
  completed: FocusMode | null
}

/**
 * Pure completion check. When the running timer has reached `endsAt` and this run has not been
 * completed yet, returns the follow-up idle state (auto-advanced to the suggested next mode).
 */
export function resolveFocusTick(
  state: FocusTimerState,
  now: number,
  config: FocusConfig,
  focusDoneBefore: number,
): FocusTickResult {
  if (state.status !== 'running' || now < state.endsAt) return { state, completed: null }
  if (state.runId && state.runId === state.completedRunId) return { state, completed: null }
  const completed = state.mode
  const doneAfter = completed === 'focus' ? focusDoneBefore + 1 : focusDoneBefore
  const next = nextFocusMode(completed, doneAfter)
  return {
    state: {
      ...createIdleFocusState(next, config),
      completedRunId: state.runId,
      lastCompleted: completed,
    },
    completed,
  }
}

export interface DailyCount {
  date: string
  count: number
}

export function normalizeDailyCount(raw: unknown): DailyCount {
  const rec = asRecord(raw)
  return {
    date: asDateKey(rec.date),
    count: typeof rec.count === 'number' && Number.isFinite(rec.count) && rec.count > 0 ? Math.floor(rec.count) : 0,
  }
}

export function dailyCountFor(state: DailyCount, today: string): number {
  return state.date === today ? state.count : 0
}

export const FOCUS_CONFIG_STORAGE_KEY = 'biu:home-widget-focus-config:v1'
export const FOCUS_TIMER_STORAGE_KEY = 'biu:home-widget-focus-timer:v1'
/** Kept from the original Pomodoro widget so existing daily counts survive the upgrade. */
export const FOCUS_DONE_STORAGE_KEY = 'biu:home-widget-pomodoro-done:v1'

export const focusConfigStore = createWellnessStore<FocusConfig>({
  key: FOCUS_CONFIG_STORAGE_KEY,
  normalize: normalizeFocusConfig,
})

export const focusTimerStore = createWellnessStore<FocusTimerState>({
  key: FOCUS_TIMER_STORAGE_KEY,
  normalize: (raw) => normalizeFocusTimer(raw, focusConfigStore.get()),
  onChange: () => syncFocusAlarm(),
})

export const focusDoneStore = createWellnessStore<DailyCount>({
  key: FOCUS_DONE_STORAGE_KEY,
  normalize: normalizeDailyCount,
})

function focusModeLabel(mode: FocusMode): string {
  return t(`shell:workbench.home.widgets.pomo_${mode}`)
}

/**
 * Idempotent completion check used by the per-second ticker, visibility changes and the
 * module alarm. Returns the completed mode when this call performed the transition.
 */
export function checkFocusDue(now: number = Date.now()): FocusMode | null {
  const current = focusTimerStore.get()
  const config = focusConfigStore.get()
  const today = todayKey(now)
  const doneBefore = dailyCountFor(focusDoneStore.get(), today)
  const { state, completed } = resolveFocusTick(current, now, config, doneBefore)
  if (!completed) return null
  // Claim first: any concurrent check now sees `completedRunId === runId` and bails out.
  focusTimerStore.set(state)
  const minutes = Math.max(1, Math.round(current.durationMs / MINUTE_MS))
  let doneAfter = doneBefore
  if (completed === 'focus') {
    doneAfter = doneBefore + 1
    focusDoneStore.set({ date: today, count: doneAfter })
  }
  if (config.notify) {
    void sendWellnessNotice(
      completed === 'focus'
        ? {
            title: t('shell:workbench.home.widgets.noticeFocusDoneTitle'),
            body: t('shell:workbench.home.widgets.noticeFocusDoneBody', { minutes, count: doneAfter }),
            level: 'success',
          }
        : {
            title: t('shell:workbench.home.widgets.noticeBreakDoneTitle'),
            body: t('shell:workbench.home.widgets.noticeBreakDoneBody', { mode: focusModeLabel(completed), minutes }),
            level: 'info',
          },
    )
  }
  return completed
}

export function syncFocusAlarm(now: number = Date.now()): void {
  const state = focusTimerStore.get()
  scheduleWellnessAlarm('focus', state.status === 'running' ? state.endsAt : null, () => checkFocusDue(), now)
}

// ===========================================================================
// Hydration
// ===========================================================================

export const WATER_GOAL_RANGE: IntRange = { min: 500, max: 6000, step: 100 }
export const WATER_CUP_RANGE: IntRange = { min: 50, max: 1000, step: 50 }
export const WATER_REMIND_RANGE: IntRange = { min: 15, max: 240, step: 5 }
export const WATER_GOAL_PRESETS = [1500, 2000, 2500, 3000] as const
export const WATER_CUP_PRESETS = [150, 250, 350, 500] as const
export const WATER_REMIND_PRESETS = [30, 45, 60, 90] as const
/** Reminders stay silent overnight (local hours, [start, end)). */
export const WATER_QUIET_HOURS = { start: 23, end: 7 } as const

export interface WaterConfig {
  goalMl: number
  cupMl: number
  remindEnabled: boolean
  remindMin: number
}

export const DEFAULT_WATER_CONFIG: WaterConfig = { goalMl: 2000, cupMl: 250, remindEnabled: false, remindMin: 60 }

export function normalizeWaterConfig(raw: unknown): WaterConfig {
  const rec = asRecord(raw)
  return {
    goalMl: clampInt(rec.goalMl, WATER_GOAL_RANGE, DEFAULT_WATER_CONFIG.goalMl),
    cupMl: clampInt(rec.cupMl, WATER_CUP_RANGE, DEFAULT_WATER_CONFIG.cupMl),
    remindEnabled: asBool(rec.remindEnabled, DEFAULT_WATER_CONFIG.remindEnabled),
    remindMin: clampInt(rec.remindMin, WATER_REMIND_RANGE, DEFAULT_WATER_CONFIG.remindMin),
  }
}

export interface WaterState {
  date: string
  intakes: number[]
  nextRemindAt: number
}

const MAX_DAILY_ENTRIES = 200

export function normalizeWaterState(raw: unknown): WaterState {
  const rec = asRecord(raw)
  const intakes = Array.isArray(rec.intakes)
    ? rec.intakes
        .filter((ml): ml is number => typeof ml === 'number' && Number.isFinite(ml) && ml > 0)
        .map((ml) => Math.round(ml))
        .slice(-MAX_DAILY_ENTRIES)
    : []
  return { date: asDateKey(rec.date), intakes, nextRemindAt: asTimestamp(rec.nextRemindAt) }
}

export function waterIntakesToday(state: WaterState, today: string): number[] {
  return state.date === today ? state.intakes : []
}

export function waterTotal(intakes: readonly number[]): number {
  return intakes.reduce((sum, ml) => sum + ml, 0)
}

function waterNextRemindAt(config: WaterConfig, now: number): number {
  return config.remindEnabled ? now + config.remindMin * MINUTE_MS : 0
}

export function addWaterIntake(state: WaterState, ml: number, now: number, config: WaterConfig): WaterState {
  const today = todayKey(now)
  const amount = clampInt(ml, WATER_CUP_RANGE, config.cupMl)
  return {
    date: today,
    intakes: [...waterIntakesToday(state, today), amount].slice(-MAX_DAILY_ENTRIES),
    nextRemindAt: waterNextRemindAt(config, now),
  }
}

export function undoWaterIntake(state: WaterState, now: number): WaterState {
  const today = todayKey(now)
  const intakes = waterIntakesToday(state, today)
  if (!intakes.length) return state
  return { ...state, date: today, intakes: intakes.slice(0, -1) }
}

/** Restarts the reminder countdown after reminder settings change. */
export function rescheduleWaterReminder(state: WaterState, config: WaterConfig, now: number): WaterState {
  const nextRemindAt = waterNextRemindAt(config, now)
  return nextRemindAt === state.nextRemindAt ? state : { ...state, nextRemindAt }
}

export function isQuietHour(now: number, quiet: { start: number; end: number } = WATER_QUIET_HOURS): boolean {
  const hour = new Date(now).getHours()
  return quiet.start > quiet.end ? hour >= quiet.start || hour < quiet.end : hour >= quiet.start && hour < quiet.end
}

export interface WaterReminderResult {
  state: WaterState
  due: boolean
}

export function resolveWaterReminder(state: WaterState, config: WaterConfig, now: number): WaterReminderResult {
  if (!config.remindEnabled) {
    return { state: state.nextRemindAt ? { ...state, nextRemindAt: 0 } : state, due: false }
  }
  if (!state.nextRemindAt) return { state: { ...state, nextRemindAt: waterNextRemindAt(config, now) }, due: false }
  if (now < state.nextRemindAt) return { state, due: false }
  const total = waterTotal(waterIntakesToday(state, todayKey(now)))
  return {
    state: { ...state, nextRemindAt: waterNextRemindAt(config, now) },
    due: total < config.goalMl && !isQuietHour(now),
  }
}

export const WATER_CONFIG_STORAGE_KEY = 'biu:home-widget-water-config:v1'
export const WATER_STATE_STORAGE_KEY = 'biu:home-widget-water:v1'
export const WATER_WIDGET_ID = 'water'

export const waterConfigStore = createWellnessStore<WaterConfig>({
  key: WATER_CONFIG_STORAGE_KEY,
  normalize: normalizeWaterConfig,
  onChange: () => syncWaterAlarm(),
})

export const waterStore = createWellnessStore<WaterState>({
  key: WATER_STATE_STORAGE_KEY,
  normalize: normalizeWaterState,
  onChange: () => syncWaterAlarm(),
})

export function checkWaterDue(now: number = Date.now()): boolean {
  if (!isHomeWidgetVisibleInSavedLayout(WATER_WIDGET_ID)) {
    scheduleWellnessAlarm('water', null, () => {})
    return false
  }
  const config = waterConfigStore.get()
  const { state, due } = resolveWaterReminder(waterStore.get(), config, now)
  waterStore.set(state)
  if (!due) return false
  const current = waterTotal(waterIntakesToday(state, todayKey(now)))
  void sendWellnessNotice({
    title: t('shell:workbench.home.widgets.noticeWaterTitle'),
    body: t('shell:workbench.home.widgets.noticeWaterBody', { current, goal: config.goalMl, cup: config.cupMl }),
    level: 'info',
  })
  return true
}

export function syncWaterAlarm(now: number = Date.now()): void {
  const config = waterConfigStore.get()
  const state = waterStore.get()
  const active = config.remindEnabled && state.nextRemindAt > 0 && isHomeWidgetVisibleInSavedLayout(WATER_WIDGET_ID)
  scheduleWellnessAlarm('water', active ? state.nextRemindAt : null, () => checkWaterDue(), now)
}

// ===========================================================================
// Stand reminder
// ===========================================================================

export type StandStatus = 'idle' | 'running' | 'paused' | 'due'

export const STAND_INTERVAL_RANGE: IntRange = { min: 20, max: 120, step: 5 }
export const STAND_GOAL_RANGE: IntRange = { min: 1, max: 16, step: 1 }
export const STAND_INTERVAL_PRESETS = [30, 45, 60, 90] as const
export const STAND_GOAL_PRESETS = [6, 8, 10, 12] as const

export interface StandConfig {
  intervalMin: number
  goal: number
  notify: boolean
}

export const DEFAULT_STAND_CONFIG: StandConfig = { intervalMin: 45, goal: 8, notify: true }

export function normalizeStandConfig(raw: unknown): StandConfig {
  const rec = asRecord(raw)
  return {
    intervalMin: clampInt(rec.intervalMin, STAND_INTERVAL_RANGE, DEFAULT_STAND_CONFIG.intervalMin),
    goal: clampInt(rec.goal, STAND_GOAL_RANGE, DEFAULT_STAND_CONFIG.goal),
    notify: asBool(rec.notify, DEFAULT_STAND_CONFIG.notify),
  }
}

export interface StandState {
  date: string
  count: number
  status: StandStatus
  endsAt: number
  remainingMs: number
  /** `endsAt` of the cycle that has already been announced (dedupe). */
  alertedEndsAt: number
}

export const IDLE_STAND_STATE: StandState = {
  date: '',
  count: 0,
  status: 'idle',
  endsAt: 0,
  remainingMs: 0,
  alertedEndsAt: 0,
}

export function normalizeStandState(raw: unknown): StandState {
  const rec = asRecord(raw)
  const status: StandStatus =
    rec.status === 'running' || rec.status === 'paused' || rec.status === 'due' ? rec.status : 'idle'
  const endsAt = asTimestamp(rec.endsAt)
  return {
    date: asDateKey(rec.date),
    count: typeof rec.count === 'number' && Number.isFinite(rec.count) && rec.count > 0 ? Math.floor(rec.count) : 0,
    status: (status === 'running' || status === 'due') && !endsAt ? 'idle' : status,
    endsAt,
    remainingMs: typeof rec.remainingMs === 'number' && Number.isFinite(rec.remainingMs) ? Math.max(0, rec.remainingMs) : 0,
    alertedEndsAt: asTimestamp(rec.alertedEndsAt),
  }
}

export function standCountToday(state: StandState, today: string): number {
  return state.date === today ? state.count : 0
}

export function standRemainingMs(state: StandState, now: number, config: StandConfig): number {
  const intervalMs = config.intervalMin * MINUTE_MS
  if (state.status === 'running') return Math.max(0, state.endsAt - now)
  if (state.status === 'paused') return state.remainingMs
  if (state.status === 'due') return 0
  return intervalMs
}

export function startStand(state: StandState, now: number, config: StandConfig): StandState {
  if (state.status === 'running') return state
  const remainingMs =
    state.status === 'paused' && state.remainingMs > 0 ? state.remainingMs : config.intervalMin * MINUTE_MS
  return { ...state, status: 'running', endsAt: now + remainingMs, remainingMs }
}

export function pauseStand(state: StandState, now: number): StandState {
  if (state.status !== 'running') return state
  return { ...state, status: 'paused', remainingMs: Math.max(0, state.endsAt - now) }
}

/** "I stood up": counts today's stand and restarts the sitting countdown. */
export function confirmStand(state: StandState, now: number, config: StandConfig): StandState {
  const today = todayKey(now)
  const intervalMs = config.intervalMin * MINUTE_MS
  return {
    date: today,
    count: standCountToday(state, today) + 1,
    status: 'running',
    endsAt: now + intervalMs,
    remainingMs: intervalMs,
    alertedEndsAt: 0,
  }
}

export interface StandTickResult {
  state: StandState
  due: boolean
}

export function resolveStandTick(state: StandState, now: number): StandTickResult {
  if (state.status !== 'running' || now < state.endsAt) return { state, due: false }
  if (state.alertedEndsAt === state.endsAt) return { state, due: false }
  return { state: { ...state, status: 'due', remainingMs: 0, alertedEndsAt: state.endsAt }, due: true }
}

export const STAND_CONFIG_STORAGE_KEY = 'biu:home-widget-stand-config:v1'
export const STAND_STATE_STORAGE_KEY = 'biu:home-widget-stand:v1'
export const STAND_WIDGET_ID = 'stand-reminder'

export const standConfigStore = createWellnessStore<StandConfig>({
  key: STAND_CONFIG_STORAGE_KEY,
  normalize: normalizeStandConfig,
})

export const standStore = createWellnessStore<StandState>({
  key: STAND_STATE_STORAGE_KEY,
  normalize: normalizeStandState,
  onChange: () => syncStandAlarm(),
})

export function checkStandDue(now: number = Date.now()): boolean {
  if (!isHomeWidgetVisibleInSavedLayout(STAND_WIDGET_ID)) {
    scheduleWellnessAlarm('stand', null, () => {})
    return false
  }
  const current = standStore.get()
  const { state, due } = resolveStandTick(current, now)
  if (!due) return false
  standStore.set(state)
  const config = standConfigStore.get()
  if (config.notify) {
    void sendWellnessNotice({
      title: t('shell:workbench.home.widgets.noticeStandTitle'),
      body: t('shell:workbench.home.widgets.noticeStandBody', {
        minutes: config.intervalMin,
        count: standCountToday(state, todayKey(now)),
        goal: config.goal,
      }),
      level: 'warning',
    })
  }
  return true
}

export function syncStandAlarm(now: number = Date.now()): void {
  const state = standStore.get()
  const active = state.status === 'running' && isHomeWidgetVisibleInSavedLayout(STAND_WIDGET_ID)
  scheduleWellnessAlarm('stand', active ? state.endsAt : null, () => checkStandDue(), now)
}

// ===========================================================================
// Move / stretch
// ===========================================================================

export type MoveKind = 'neck' | 'eyes' | 'walk' | 'custom'

export const MOVE_KINDS: readonly MoveKind[] = ['neck', 'eyes', 'walk', 'custom']
export const MOVE_PRESET_MINUTES: Record<Exclude<MoveKind, 'custom'>, number> = { neck: 3, eyes: 2, walk: 10 }
export const MOVE_GOAL_RANGE: IntRange = { min: 5, max: 240, step: 5 }
export const MOVE_CUSTOM_RANGE: IntRange = { min: 1, max: 120, step: 1 }
export const MOVE_GOAL_PRESETS = [15, 30, 45, 60] as const
export const MOVE_CUSTOM_PRESETS = [5, 15, 20, 30] as const

export interface MoveConfig {
  goalMin: number
  customMin: number
}

export const DEFAULT_MOVE_CONFIG: MoveConfig = { goalMin: 30, customMin: 15 }

export function normalizeMoveConfig(raw: unknown): MoveConfig {
  const rec = asRecord(raw)
  return {
    goalMin: clampInt(rec.goalMin, MOVE_GOAL_RANGE, DEFAULT_MOVE_CONFIG.goalMin),
    customMin: clampInt(rec.customMin, MOVE_CUSTOM_RANGE, DEFAULT_MOVE_CONFIG.customMin),
  }
}

export function moveMinutesFor(kind: MoveKind, config: MoveConfig): number {
  return kind === 'custom' ? config.customMin : MOVE_PRESET_MINUTES[kind]
}

export interface MoveEntry {
  kind: MoveKind
  min: number
  at: number
}

export interface MoveState {
  date: string
  entries: MoveEntry[]
}

function isMoveKind(raw: unknown): raw is MoveKind {
  return raw === 'neck' || raw === 'eyes' || raw === 'walk' || raw === 'custom'
}

export function normalizeMoveState(raw: unknown): MoveState {
  const rec = asRecord(raw)
  const entries: MoveEntry[] = []
  if (Array.isArray(rec.entries)) {
    for (const item of rec.entries) {
      const entry = asRecord(item)
      if (!isMoveKind(entry.kind)) continue
      const min = clampInt(entry.min, MOVE_CUSTOM_RANGE, 0)
      if (min <= 0) continue
      entries.push({ kind: entry.kind, min, at: asTimestamp(entry.at) })
    }
  }
  return { date: asDateKey(rec.date), entries: entries.slice(-MAX_DAILY_ENTRIES) }
}

export function moveEntriesToday(state: MoveState, today: string): MoveEntry[] {
  return state.date === today ? state.entries : []
}

export function moveTotal(entries: readonly MoveEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.min, 0)
}

export function moveCountByKind(entries: readonly MoveEntry[]): Record<MoveKind, number> {
  const out: Record<MoveKind, number> = { neck: 0, eyes: 0, walk: 0, custom: 0 }
  for (const entry of entries) out[entry.kind] += 1
  return out
}

export function logMove(state: MoveState, kind: MoveKind, minutes: number, now: number): MoveState {
  const today = todayKey(now)
  const min = clampInt(minutes, MOVE_CUSTOM_RANGE, 1)
  return {
    date: today,
    entries: [...moveEntriesToday(state, today), { kind, min, at: now }].slice(-MAX_DAILY_ENTRIES),
  }
}

export function undoMove(state: MoveState, now: number): MoveState {
  const today = todayKey(now)
  const entries = moveEntriesToday(state, today)
  if (!entries.length) return state
  return { date: today, entries: entries.slice(0, -1) }
}

export const MOVE_CONFIG_STORAGE_KEY = 'biu:home-widget-move-config:v1'
export const MOVE_STATE_STORAGE_KEY = 'biu:home-widget-move:v1'

export const moveConfigStore = createWellnessStore<MoveConfig>({
  key: MOVE_CONFIG_STORAGE_KEY,
  normalize: normalizeMoveConfig,
})

export const moveStore = createWellnessStore<MoveState>({
  key: MOVE_STATE_STORAGE_KEY,
  normalize: normalizeMoveState,
})
