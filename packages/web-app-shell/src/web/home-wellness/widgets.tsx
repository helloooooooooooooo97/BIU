/**
 * Home "Focus & Health" widgets: Focus Timer, Hydration, Stand Reminder and Move / Stretch.
 * All share the same card chrome, thin progress ring, settings view and persisted stores.
 */
import { useEffect, useId, useState } from 'react'
import { useI18n } from '@biu/public-i18n/react'
import {
  ArrowPathIcon,
  ArrowUpCircleIcon,
  ArrowUturnLeftIcon,
  BellIcon,
  CheckIcon,
  FireIcon,
  HeartIcon,
  PauseIcon,
  PlayIcon,
} from '@heroicons/react/16/solid'
import { MINUTE_MS, clamp01, formatClockTime, formatCountdown, localDateKey } from './kit.ts'
import {
  FOCUS_MINUTES_RANGE,
  FOCUS_MODES,
  FOCUS_PRESETS,
  MOVE_CUSTOM_PRESETS,
  MOVE_CUSTOM_RANGE,
  MOVE_GOAL_PRESETS,
  MOVE_GOAL_RANGE,
  MOVE_KINDS,
  STAND_GOAL_PRESETS,
  STAND_GOAL_RANGE,
  STAND_INTERVAL_PRESETS,
  STAND_INTERVAL_RANGE,
  WATER_CUP_PRESETS,
  WATER_CUP_RANGE,
  WATER_GOAL_PRESETS,
  WATER_GOAL_RANGE,
  WATER_REMIND_PRESETS,
  WATER_REMIND_RANGE,
  addWaterIntake,
  applyFocusConfig,
  checkFocusDue,
  checkStandDue,
  checkWaterDue,
  confirmStand,
  dailyCountFor,
  focusConfigStore,
  focusDoneStore,
  focusMinutes,
  focusRemainingMs,
  focusTimerStore,
  logMove,
  moveConfigStore,
  moveCountByKind,
  moveEntriesToday,
  moveMinutesFor,
  moveStore,
  moveTotal,
  normalizeFocusConfig,
  normalizeMoveConfig,
  normalizeStandConfig,
  normalizeWaterConfig,
  pauseFocus,
  pauseStand,
  rescheduleWaterReminder,
  resetFocus,
  selectFocusMode,
  standConfigStore,
  standCountToday,
  standRemainingMs,
  standStore,
  startFocus,
  startStand,
  syncFocusAlarm,
  syncStandAlarm,
  syncWaterAlarm,
  undoMove,
  undoWaterIntake,
  waterConfigStore,
  waterIntakesToday,
  waterStore,
  waterTotal,
  type FocusConfig,
  type FocusMode,
  type MoveConfig,
  type MoveKind,
  type StandConfig,
  type WaterConfig,
} from './state.ts'
import {
  WaterDropIcon,
  WellnessGearButton,
  WellnessHead,
  WellnessNumberField,
  WellnessRing,
  WellnessSettings,
  WellnessSwitch,
  useWellnessClock,
  useWellnessStore,
} from './ui.tsx'

export { WaterDropIcon }

// ---------------------------------------------------------------------------
// Focus Timer
// ---------------------------------------------------------------------------

export function HomePomodoroWidget() {
  const { t } = useI18n('shell')
  const fieldId = useId()
  const config = useWellnessStore(focusConfigStore)
  const timer = useWellnessStore(focusTimerStore)
  const doneState = useWellnessStore(focusDoneStore)
  const running = timer.status === 'running'
  const [now, refreshNow] = useWellnessClock(running)
  const [settingsOpen, setSettingsOpen] = useState(false)

  useEffect(() => {
    checkFocusDue()
    syncFocusAlarm()
  }, [])

  useEffect(() => {
    if (running && now >= timer.endsAt) checkFocusDue(now)
  }, [now, running, timer.endsAt])

  const remaining = focusRemainingMs(timer, now)
  const total = timer.durationMs > 0 ? timer.durationMs : focusMinutes(config, timer.mode) * MINUTE_MS
  const progress = timer.status === 'idle' ? 0 : clamp01(1 - remaining / total)
  const runMinutes = Math.max(1, Math.round(total / MINUTE_MS))
  const doneToday = dailyCountFor(doneState, localDateKey(new Date(now)))
  const timeText = formatCountdown(remaining)
  const modeLabel = t(`workbench.home.widgets.pomo_${timer.mode}`)

  const updateConfig = (patch: Partial<FocusConfig>) => {
    const next = focusConfigStore.set((prev) => normalizeFocusConfig({ ...prev, ...patch }))
    focusTimerStore.set((prev) => applyFocusConfig(prev, next))
  }

  const toggle = () => {
    const at = Date.now()
    focusTimerStore.set((prev) => (prev.status === 'running' ? pauseFocus(prev, at) : startFocus(prev, at, config)))
    refreshNow()
  }

  const primaryLabel = running
    ? t('workbench.home.widgets.pomoPause')
    : timer.status === 'paused'
      ? t('workbench.home.widgets.pomoResume')
      : t('workbench.home.widgets.pomoStart')

  const completedHint =
    timer.status === 'idle' && timer.lastCompleted
      ? timer.lastCompleted === 'focus'
        ? t('workbench.home.widgets.noticeFocusDoneTitle')
        : t('workbench.home.widgets.noticeBreakDoneTitle')
      : ''

  return (
    <div
      className={`workbench-home-widget workbench-home-pomo-card is-${timer.status}${settingsOpen ? ' is-settings' : ''}`}
      data-testid="workbench-home-pomodoro-widget"
    >
      <WellnessHead icon={FireIcon} title={t('workbench.home.widgets.pomodoroTitle')}>
        {settingsOpen ? null : (
          <div className="workbench-home-pomo-seg" role="tablist" aria-label={t('workbench.home.widgets.pomodoroTitle')}>
            {FOCUS_MODES.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={timer.mode === id}
                className={`workbench-home-pomo-seg-btn${timer.mode === id ? ' is-active' : ''}`}
                onClick={() => focusTimerStore.set((prev) => selectFocusMode(prev, id, config))}
              >
                {t(`workbench.home.widgets.pomo_${id}`)}
              </button>
            ))}
          </div>
        )}
        <WellnessGearButton
          open={settingsOpen}
          label={t('workbench.home.widgets.pomoSettings')}
          testId="workbench-home-pomodoro-settings-toggle"
          onToggle={() => setSettingsOpen((open) => !open)}
        />
      </WellnessHead>
      {settingsOpen ? (
        <WellnessSettings testId="workbench-home-pomodoro-settings" onDone={() => setSettingsOpen(false)}>
          {FOCUS_MODES.map((mode: FocusMode) => (
            <WellnessNumberField
              key={mode}
              id={`${fieldId}-${mode}`}
              label={t(`workbench.home.widgets.pomoLen_${mode}`)}
              value={focusMinutes(config, mode)}
              range={FOCUS_MINUTES_RANGE}
              unit={t('workbench.home.widgets.minutesUnit')}
              presets={FOCUS_PRESETS[mode]}
              testId={`workbench-home-pomodoro-minutes-${mode}`}
              onChange={(value) =>
                updateConfig(mode === 'focus' ? { focusMin: value } : mode === 'short' ? { shortMin: value } : { longMin: value })
              }
            />
          ))}
          <WellnessSwitch
            label={t('workbench.home.widgets.notifyInbox')}
            hint={t('workbench.home.widgets.notifyInboxHint')}
            checked={config.notify}
            testId="workbench-home-pomodoro-notify"
            onChange={(notify) => updateConfig({ notify })}
          />
        </WellnessSettings>
      ) : (
        <div className="workbench-home-pomo-body">
          <WellnessRing progress={progress} className="workbench-home-pomo-ring" label={t('workbench.home.widgets.pomodoroTitle')}>
            <span
              className={`workbench-home-pomo-time${timeText.length > 5 ? ' is-long' : ''}`}
              data-testid="workbench-home-pomodoro-time"
            >
              {timeText}
            </span>
            <span className="workbench-home-well-ring-caption">
              {timer.status === 'paused'
                ? t('workbench.home.widgets.pomoPaused')
                : t('workbench.home.widgets.pomoModeMinutes', { mode: modeLabel, minutes: runMinutes })}
            </span>
          </WellnessRing>
          <span className="workbench-home-pomo-divider" aria-hidden />
          <div className="workbench-home-pomo-controls">
            <div className="workbench-home-pomo-btns">
              <button
                type="button"
                className={`workbench-home-pomo-primary${running ? ' is-running' : ''}`}
                data-testid="workbench-home-pomodoro-toggle"
                onClick={toggle}
              >
                {running ? <PauseIcon className="size-3.5 shrink-0" /> : <PlayIcon className="size-3.5 shrink-0" />}
                <span>{primaryLabel}</span>
              </button>
              <button
                type="button"
                className="workbench-home-pomo-reset"
                title={t('workbench.home.widgets.reset')}
                aria-label={t('workbench.home.widgets.reset')}
                onClick={() => focusTimerStore.set((prev) => resetFocus(prev, config))}
              >
                <ArrowPathIcon className="size-3.5 shrink-0" />
              </button>
            </div>
            <span
              className={`workbench-home-pomo-meta${doneToday > 0 || running ? ' has-activity' : ''}`}
              data-testid="workbench-home-pomodoro-meta"
            >
              <span className="workbench-home-pomo-meta-dot" aria-hidden />
              <span>{t('workbench.home.widgets.pomoDoneToday', { count: doneToday })}</span>
            </span>
            {completedHint ? (
              <span className="workbench-home-pomo-hint" role="status" data-testid="workbench-home-pomodoro-hint">
                <CheckIcon className="size-3 shrink-0" />
                <span>{completedHint}</span>
              </span>
            ) : null}
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Hydration
// ---------------------------------------------------------------------------

export function HomeWaterWidget() {
  const { t } = useI18n('shell')
  const fieldId = useId()
  const config = useWellnessStore(waterConfigStore)
  const state = useWellnessStore(waterStore)
  const [now, refreshNow] = useWellnessClock(false)
  const [settingsOpen, setSettingsOpen] = useState(false)

  useEffect(() => {
    checkWaterDue()
    syncWaterAlarm()
  }, [])

  const intakes = waterIntakesToday(state, localDateKey(new Date(now)))
  const total = waterTotal(intakes)
  const pct = clamp01(total / config.goalMl)
  const percent = Math.round((total / config.goalMl) * 100)
  const reached = total >= config.goalMl
  const mlUnit = t('workbench.home.widgets.mlUnit')

  const updateConfig = (patch: Partial<WaterConfig>) => {
    const prev = waterConfigStore.get()
    const next = waterConfigStore.set(normalizeWaterConfig({ ...prev, ...patch }))
    if (next.remindEnabled !== prev.remindEnabled || next.remindMin !== prev.remindMin) {
      waterStore.set((current) => rescheduleWaterReminder(current, next, Date.now()))
    }
  }

  return (
    <div
      className={`workbench-home-widget workbench-home-well-card workbench-home-water-card${reached ? ' is-complete' : ''}`}
      data-testid="workbench-home-water-widget"
    >
      <WellnessHead icon={WaterDropIcon} title={t('workbench.home.widgets.waterTitle')}>
        <WellnessGearButton
          open={settingsOpen}
          label={t('workbench.home.widgets.waterSettings')}
          testId="workbench-home-water-settings-toggle"
          onToggle={() => setSettingsOpen((open) => !open)}
        />
      </WellnessHead>
      {settingsOpen ? (
        <WellnessSettings testId="workbench-home-water-settings" onDone={() => setSettingsOpen(false)}>
          <WellnessNumberField
            id={`${fieldId}-goal`}
            label={t('workbench.home.widgets.waterGoal')}
            value={config.goalMl}
            range={WATER_GOAL_RANGE}
            unit={mlUnit}
            presets={WATER_GOAL_PRESETS}
            testId="workbench-home-water-goal"
            onChange={(goalMl) => updateConfig({ goalMl })}
          />
          <WellnessNumberField
            id={`${fieldId}-cup`}
            label={t('workbench.home.widgets.waterCup')}
            value={config.cupMl}
            range={WATER_CUP_RANGE}
            unit={mlUnit}
            presets={WATER_CUP_PRESETS}
            testId="workbench-home-water-cup"
            onChange={(cupMl) => updateConfig({ cupMl })}
          />
          <WellnessSwitch
            label={t('workbench.home.widgets.waterRemind')}
            hint={t('workbench.home.widgets.waterRemindHint')}
            checked={config.remindEnabled}
            testId="workbench-home-water-remind"
            onChange={(remindEnabled) => updateConfig({ remindEnabled })}
          />
          {config.remindEnabled ? (
            <WellnessNumberField
              id={`${fieldId}-remind`}
              label={t('workbench.home.widgets.waterRemindEvery')}
              value={config.remindMin}
              range={WATER_REMIND_RANGE}
              unit={t('workbench.home.widgets.minutesUnit')}
              presets={WATER_REMIND_PRESETS}
              testId="workbench-home-water-remind-min"
              onChange={(remindMin) => updateConfig({ remindMin })}
            />
          ) : null}
        </WellnessSettings>
      ) : (
        <div className="workbench-home-well-body">
          <div
            className="workbench-home-water-vessel"
            role="progressbar"
            aria-label={t('workbench.home.widgets.waterTitle')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct * 100)}
          >
            <span className="workbench-home-water-fill" style={{ height: `${pct * 100}%` }} />
            <span className="workbench-home-water-marks" aria-hidden />
            {reached ? <CheckIcon className="workbench-home-water-check size-4" aria-hidden /> : null}
          </div>
          <span className="workbench-home-well-divider" aria-hidden />
          <div className="workbench-home-well-readout">
            <span className="workbench-home-well-kicker">{t('workbench.home.widgets.waterToday')}</span>
            <div className="workbench-home-well-figure">
              <span className="workbench-home-well-figure-value" data-testid="workbench-home-water-total">
                {total}
              </span>
              <span className="workbench-home-well-figure-unit">
                / {config.goalMl} {mlUnit}
              </span>
            </div>
            <div className="workbench-home-well-sub" data-testid="workbench-home-water-sub">
              {reached
                ? t('workbench.home.widgets.goalReached')
                : t('workbench.home.widgets.waterProgress', { percent })}
              <span className="workbench-home-well-sub-sep" aria-hidden>
                ·
              </span>
              {t('workbench.home.widgets.waterCups', { count: intakes.length })}
            </div>
            <div className="workbench-home-well-actions">
              <button
                type="button"
                className="workbench-home-well-primary"
                data-testid="workbench-home-water-add"
                onClick={() => {
                  waterStore.set((prev) => addWaterIntake(prev, config.cupMl, Date.now(), config))
                  refreshNow()
                }}
              >
                {t('workbench.home.widgets.waterAdd', { ml: config.cupMl })}
              </button>
              <button
                type="button"
                className="workbench-home-well-ghost"
                title={t('workbench.home.widgets.waterUndo')}
                aria-label={t('workbench.home.widgets.waterUndo')}
                data-testid="workbench-home-water-undo"
                disabled={intakes.length === 0}
                onClick={() => {
                  waterStore.set((prev) => undoWaterIntake(prev, Date.now()))
                  refreshNow()
                }}
              >
                <ArrowUturnLeftIcon className="size-3.5 shrink-0" />
              </button>
            </div>
            {config.remindEnabled && state.nextRemindAt > 0 ? (
              <span className="workbench-home-well-note" data-testid="workbench-home-water-next">
                <BellIcon className="size-3 shrink-0" />
                <span>{t('workbench.home.widgets.waterNextRemind', { time: formatClockTime(state.nextRemindAt) })}</span>
              </span>
            ) : null}
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Stand reminder
// ---------------------------------------------------------------------------

export function HomeStandWidget() {
  const { t } = useI18n('shell')
  const fieldId = useId()
  const config = useWellnessStore(standConfigStore)
  const state = useWellnessStore(standStore)
  const ticking = state.status === 'running' || state.status === 'due'
  const [now, refreshNow] = useWellnessClock(ticking)
  const [settingsOpen, setSettingsOpen] = useState(false)

  useEffect(() => {
    checkStandDue()
    syncStandAlarm()
  }, [])

  useEffect(() => {
    if (state.status === 'running' && now >= state.endsAt) checkStandDue(now)
  }, [now, state.status, state.endsAt])

  const intervalMs = config.intervalMin * MINUTE_MS
  const remaining = standRemainingMs(state, now, config)
  const due = state.status === 'due'
  const progress = state.status === 'idle' ? 0 : due ? 1 : clamp01(1 - remaining / Math.max(intervalMs, remaining))
  const count = standCountToday(state, localDateKey(new Date(now)))
  const timeText = due ? `+${formatCountdown(Math.max(0, now - state.endsAt))}` : formatCountdown(remaining)
  const caption = due
    ? t('workbench.home.widgets.standDue')
    : state.status === 'paused'
      ? t('workbench.home.widgets.standPaused')
      : state.status === 'idle'
        ? t('workbench.home.widgets.standIdle')
        : t('workbench.home.widgets.standUntil')
  const running = state.status === 'running'

  const updateConfig = (patch: Partial<StandConfig>) => {
    standConfigStore.set((prev) => normalizeStandConfig({ ...prev, ...patch }))
  }

  return (
    <div
      className={`workbench-home-widget workbench-home-well-card workbench-home-stand-card is-${state.status}`}
      data-testid="workbench-home-stand-widget"
    >
      <WellnessHead icon={ArrowUpCircleIcon} title={t('workbench.home.widgets.standTitle')}>
        <WellnessGearButton
          open={settingsOpen}
          label={t('workbench.home.widgets.standSettings')}
          testId="workbench-home-stand-settings-toggle"
          onToggle={() => setSettingsOpen((open) => !open)}
        />
      </WellnessHead>
      {settingsOpen ? (
        <WellnessSettings testId="workbench-home-stand-settings" onDone={() => setSettingsOpen(false)}>
          <WellnessNumberField
            id={`${fieldId}-interval`}
            label={t('workbench.home.widgets.standInterval')}
            value={config.intervalMin}
            range={STAND_INTERVAL_RANGE}
            unit={t('workbench.home.widgets.minutesUnit')}
            presets={STAND_INTERVAL_PRESETS}
            testId="workbench-home-stand-interval"
            onChange={(intervalMin) => updateConfig({ intervalMin })}
          />
          <WellnessNumberField
            id={`${fieldId}-goal`}
            label={t('workbench.home.widgets.standGoal')}
            value={config.goal}
            range={STAND_GOAL_RANGE}
            unit={t('workbench.home.widgets.timesUnit')}
            presets={STAND_GOAL_PRESETS}
            testId="workbench-home-stand-goal"
            onChange={(goal) => updateConfig({ goal })}
          />
          <WellnessSwitch
            label={t('workbench.home.widgets.notifyInbox')}
            hint={t('workbench.home.widgets.notifyInboxHint')}
            checked={config.notify}
            testId="workbench-home-stand-notify"
            onChange={(notify) => updateConfig({ notify })}
          />
        </WellnessSettings>
      ) : (
        <div className="workbench-home-well-body">
          <WellnessRing progress={progress} className="workbench-home-stand-ring" label={t('workbench.home.widgets.standTitle')}>
            <span className="workbench-home-well-ring-value" data-testid="workbench-home-stand-time">
              {timeText}
            </span>
            <span className="workbench-home-well-ring-caption">{caption}</span>
          </WellnessRing>
          <span className="workbench-home-well-divider" aria-hidden />
          <div className="workbench-home-well-readout">
            <span className="workbench-home-well-kicker">{t('workbench.home.widgets.standToday')}</span>
            <div className="workbench-home-well-figure">
              <span className="workbench-home-well-figure-value" data-testid="workbench-home-stand-count">
                {count}
              </span>
              <span className="workbench-home-well-figure-unit">
                / {config.goal} {t('workbench.home.widgets.timesUnit')}
              </span>
            </div>
            <div className="workbench-home-stand-dots" aria-hidden>
              {Array.from({ length: config.goal }, (_, idx) => (
                <span key={idx} className={`workbench-home-stand-dot${idx < count ? ' is-on' : ''}`} />
              ))}
            </div>
            <div className="workbench-home-well-actions">
              <button
                type="button"
                className={`workbench-home-well-primary${due ? ' is-attention' : ''}`}
                data-testid="workbench-home-stand-confirm"
                onClick={() => {
                  standStore.set((prev) => confirmStand(prev, Date.now(), config))
                  refreshNow()
                }}
              >
                <CheckIcon className="size-3.5 shrink-0" />
                <span>{t('workbench.home.widgets.standConfirm')}</span>
              </button>
              <button
                type="button"
                className="workbench-home-well-ghost"
                title={running ? t('workbench.home.widgets.pomoPause') : t('workbench.home.widgets.pomoStart')}
                aria-label={running ? t('workbench.home.widgets.pomoPause') : t('workbench.home.widgets.pomoStart')}
                data-testid="workbench-home-stand-toggle"
                disabled={due}
                onClick={() => {
                  const at = Date.now()
                  standStore.set((prev) => (prev.status === 'running' ? pauseStand(prev, at) : startStand(prev, at, config)))
                  refreshNow()
                }}
              >
                {running ? <PauseIcon className="size-3.5 shrink-0" /> : <PlayIcon className="size-3.5 shrink-0" />}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Move / Stretch
// ---------------------------------------------------------------------------

export function HomeMoveWidget() {
  const { t } = useI18n('shell')
  const fieldId = useId()
  const config = useWellnessStore(moveConfigStore)
  const state = useWellnessStore(moveStore)
  const [now, refreshNow] = useWellnessClock(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [flash, setFlash] = useState<{ kind: MoveKind; key: number; minutes: number } | null>(null)

  useEffect(() => {
    if (!flash) return
    const timer = window.setTimeout(() => setFlash(null), 900)
    return () => window.clearTimeout(timer)
  }, [flash])

  const entries = moveEntriesToday(state, localDateKey(new Date(now)))
  const total = moveTotal(entries)
  const counts = moveCountByKind(entries)
  const reached = total >= config.goalMin
  const minutesUnit = t('workbench.home.widgets.minutesUnit')

  const updateConfig = (patch: Partial<MoveConfig>) => {
    moveConfigStore.set((prev) => normalizeMoveConfig({ ...prev, ...patch }))
  }

  const log = (kind: MoveKind) => {
    const minutes = moveMinutesFor(kind, config)
    const at = Date.now()
    moveStore.set((prev) => logMove(prev, kind, minutes, at))
    setFlash({ kind, key: at, minutes })
    refreshNow()
  }

  return (
    <div
      className={`workbench-home-widget workbench-home-well-card workbench-home-move-card${reached ? ' is-complete' : ''}`}
      data-testid="workbench-home-move-widget"
    >
      <WellnessHead icon={HeartIcon} title={t('workbench.home.widgets.moveTitle')}>
        {settingsOpen ? null : (
          <button
            type="button"
            className="workbench-home-well-icon-btn"
            title={t('workbench.home.widgets.moveUndo')}
            aria-label={t('workbench.home.widgets.moveUndo')}
            data-testid="workbench-home-move-undo"
            disabled={entries.length === 0}
            onClick={() => {
              moveStore.set((prev) => undoMove(prev, Date.now()))
              refreshNow()
            }}
          >
            <ArrowUturnLeftIcon className="size-3.5 shrink-0" />
          </button>
        )}
        <WellnessGearButton
          open={settingsOpen}
          label={t('workbench.home.widgets.moveSettings')}
          testId="workbench-home-move-settings-toggle"
          onToggle={() => setSettingsOpen((open) => !open)}
        />
      </WellnessHead>
      {settingsOpen ? (
        <WellnessSettings testId="workbench-home-move-settings" onDone={() => setSettingsOpen(false)}>
          <WellnessNumberField
            id={`${fieldId}-goal`}
            label={t('workbench.home.widgets.moveGoal')}
            value={config.goalMin}
            range={MOVE_GOAL_RANGE}
            unit={minutesUnit}
            presets={MOVE_GOAL_PRESETS}
            testId="workbench-home-move-goal"
            onChange={(goalMin) => updateConfig({ goalMin })}
          />
          <WellnessNumberField
            id={`${fieldId}-custom`}
            label={t('workbench.home.widgets.moveCustom')}
            value={config.customMin}
            range={MOVE_CUSTOM_RANGE}
            unit={minutesUnit}
            presets={MOVE_CUSTOM_PRESETS}
            testId="workbench-home-move-custom"
            onChange={(customMin) => updateConfig({ customMin })}
          />
        </WellnessSettings>
      ) : (
        <div className="workbench-home-well-body">
          <WellnessRing
            progress={total / config.goalMin}
            className="workbench-home-move-ring"
            label={t('workbench.home.widgets.moveTitle')}
          >
            <span className="workbench-home-well-ring-value" data-testid="workbench-home-move-total">
              {total}
            </span>
            <span className="workbench-home-well-ring-caption">
              {t('workbench.home.widgets.moveGoalLabel', { goal: config.goalMin })}
            </span>
          </WellnessRing>
          <span className="workbench-home-well-divider" aria-hidden />
          <div className="workbench-home-well-readout workbench-home-move-side">
            <div className="workbench-home-move-grid">
              {MOVE_KINDS.map((kind) => {
                const minutes = moveMinutesFor(kind, config)
                const flashing = flash?.kind === kind
                return (
                  <button
                    key={kind}
                    type="button"
                    className={`workbench-home-move-chip${counts[kind] ? ' is-done' : ''}${flashing ? ' is-flash' : ''}`}
                    data-testid={`workbench-home-move-${kind}`}
                    onClick={() => log(kind)}
                  >
                    <span className="workbench-home-move-chip-name">{t(`workbench.home.widgets.move_${kind}`)}</span>
                    <span className="workbench-home-move-chip-meta">
                      <span className="workbench-home-move-chip-min">
                        {kind === 'custom' ? '+' : ''}
                        {t('workbench.home.widgets.minutesShort', { n: minutes })}
                      </span>
                      {counts[kind] ? <span className="workbench-home-move-chip-count">×{counts[kind]}</span> : null}
                    </span>
                    {flashing ? (
                      <span key={flash.key} className="workbench-home-move-pop" aria-hidden>
                        +{flash.minutes}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
            <span className="workbench-home-well-sub" role="status" data-testid="workbench-home-move-status">
              {reached
                ? t('workbench.home.widgets.goalReached')
                : t('workbench.home.widgets.moveRemaining', { minutes: config.goalMin - total })}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
