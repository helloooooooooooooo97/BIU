import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { HOME_WIDGET_LAYOUT_STORAGE_KEY, isHomeWidgetVisibleInSavedLayout, listHomeWidgets, unregisterHomeWidget } from '../home-widgets.ts'
import { WorkbenchHome } from '../workbench-home.tsx'
import '../locales/index.ts'
import {
  cancelAllWellnessAlarms,
  clampInt,
  createWellnessStore,
  formatCountdown,
  hasWellnessAlarm,
  localDateKey,
  sendWellnessNotice,
} from './kit.ts'
import {
  DEFAULT_FOCUS_CONFIG,
  DEFAULT_MOVE_CONFIG,
  DEFAULT_STAND_CONFIG,
  DEFAULT_WATER_CONFIG,
  IDLE_STAND_STATE,
  addWaterIntake,
  applyFocusConfig,
  checkFocusDue,
  checkStandDue,
  checkWaterDue,
  confirmStand,
  createIdleFocusState,
  focusConfigStore,
  focusDoneStore,
  focusRemainingMs,
  focusTimerStore,
  isQuietHour,
  logMove,
  moveCountByKind,
  moveEntriesToday,
  moveTotal,
  normalizeFocusConfig,
  normalizeFocusTimer,
  normalizeMoveState,
  normalizeStandConfig,
  normalizeWaterConfig,
  pauseFocus,
  pauseStand,
  resolveFocusTick,
  resolveStandTick,
  resolveWaterReminder,
  standConfigStore,
  standCountToday,
  standRemainingMs,
  standStore,
  startFocus,
  startStand,
  undoMove,
  undoWaterIntake,
  waterConfigStore,
  waterIntakesToday,
  waterStore,
  waterTotal,
  type MoveState,
  type WaterState,
} from './state.ts'

const MIN = 60_000
// 2026-12-22 14:00 local — outside water quiet hours
const T0 = new Date(2026, 11, 22, 14, 0, 0).getTime()

type FetchCall = { url: string; body: Record<string, unknown> | null }

function mockFetch(handler?: (url: string) => Response | Promise<Response>) {
  const calls: FetchCall[] = []
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let body: Record<string, unknown> | null = null
    if (init?.body && typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>
      } catch {
        body = null
      }
    }
    calls.push({ url, body })
    if (handler) return handler(url)
    return new Response(JSON.stringify({ ok: true, items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  const notices = () => calls.filter((c) => c.url.includes('/api/db/notices/notify'))
  return { spy, calls, notices }
}

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function saveLayoutWith(...ids: string[]) {
  window.localStorage.setItem(
    HOME_WIDGET_LAYOUT_STORAGE_KEY,
    JSON.stringify(ids.map((id) => ({ id, span: 1, visible: true }))),
  )
}

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  cancelAllWellnessAlarms()
})

afterEach(() => {
  cleanup()
  cancelAllWellnessAlarms()
  window.localStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('shared kit', () => {
  test('formats countdowns, clamps ranges and keys dates locally', () => {
    expect(formatCountdown(25 * MIN)).toBe('25:00')
    expect(formatCountdown(59_001)).toBe('01:00')
    expect(formatCountdown(0)).toBe('00:00')
    expect(formatCountdown(-5)).toBe('00:00')
    expect(formatCountdown(90 * MIN)).toBe('1:30:00')
    expect(clampInt(0, { min: 1, max: 180 }, 25)).toBe(1)
    expect(clampInt('999', { min: 1, max: 180 }, 25)).toBe(180)
    expect(clampInt('abc', { min: 1, max: 180 }, 25)).toBe(25)
    expect(clampInt(42.6, { min: 1, max: 180 }, 25)).toBe(43)
    expect(localDateKey(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05')
  })

  test('persisted store caches snapshots by raw value and notifies subscribers', () => {
    const store = createWellnessStore<{ n: number }>({
      key: 'biu:test-wellness-store:v1',
      normalize: (raw) => ({ n: typeof (raw as { n?: unknown })?.n === 'number' ? (raw as { n: number }).n : 0 }),
    })
    const listener = vi.fn()
    const off = store.subscribe(listener)
    const first = store.get()
    expect(first).toEqual({ n: 0 })
    expect(store.get()).toBe(first)
    store.set((prev) => ({ n: prev.n + 2 }))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.get()).toEqual({ n: 2 })
    expect(store.get()).toBe(store.get())
    expect(JSON.parse(window.localStorage.getItem('biu:test-wellness-store:v1') ?? '{}')).toEqual({ n: 2 })
    // returning the same reference is a no-op
    store.set((prev) => prev)
    expect(listener).toHaveBeenCalledTimes(1)
    off()
  })

  test('sendWellnessNotice posts to the real notify endpoint and degrades gracefully', async () => {
    const ok = mockFetch()
    await expect(sendWellnessNotice({ title: '专注完成，休息一下吧', body: '今日第 1 次', level: 'success' })).resolves.toBe(true)
    expect(ok.notices()).toHaveLength(1)
    expect(ok.notices()[0]!.body).toEqual({
      title: '专注完成，休息一下吧',
      body: '今日第 1 次',
      level: 'success',
      kind: 'system',
      channel: 'both',
    })
    ok.spy.mockRestore()

    mockFetch(() => new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } }))
    await expect(sendWellnessNotice({ title: 'x' })).resolves.toBe(false)
    vi.restoreAllMocks()

    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network down'))
    await expect(sendWellnessNotice({ title: 'x' })).resolves.toBe(false)
    await expect(sendWellnessNotice({ title: '   ' })).resolves.toBe(false)
  })
})

describe('focus timer', () => {
  test('config is clamped to 1–180 minutes and timer state is anchored on targetEndAt', () => {
    expect(normalizeFocusConfig({ focusMin: 0, shortMin: 999, longMin: 'x', notify: false })).toEqual({
      focusMin: 1,
      shortMin: 180,
      longMin: 15,
      notify: false,
    })
    const config = { ...DEFAULT_FOCUS_CONFIG, focusMin: 45 }
    const idle = createIdleFocusState('focus', config)
    expect(idle.remainingMs).toBe(45 * MIN)

    const running = startFocus(idle, T0, config)
    expect(running.status).toBe('running')
    expect(running.endsAt).toBe(T0 + 45 * MIN)
    expect(running.runId).not.toBe('')
    // wall-clock based: a 10 min sleep/background gap is reflected exactly without ticks
    expect(focusRemainingMs(running, T0 + 10 * MIN)).toBe(35 * MIN)

    const paused = pauseFocus(running, T0 + 10 * MIN)
    expect(paused.status).toBe('paused')
    expect(focusRemainingMs(paused, T0 + 60 * MIN)).toBe(35 * MIN)
    const resumed = startFocus(paused, T0 + 60 * MIN, config)
    expect(resumed.endsAt).toBe(T0 + 95 * MIN)
    expect(resumed.runId).toBe(running.runId)

    // editing durations applies to idle timers only
    expect(applyFocusConfig(idle, { ...config, focusMin: 15 }).remainingMs).toBe(15 * MIN)
    expect(applyFocusConfig(resumed, { ...config, focusMin: 15 })).toBe(resumed)

    // persisted running state without endsAt falls back to idle
    expect(normalizeFocusTimer({ mode: 'short', status: 'running' }).status).toBe('idle')
  })

  test('resolveFocusTick completes a run once and suggests the next mode', () => {
    const config = DEFAULT_FOCUS_CONFIG
    const running = startFocus(createIdleFocusState('focus', config), T0, config)
    expect(resolveFocusTick(running, T0 + 24 * MIN, config, 0).completed).toBeNull()
    const done = resolveFocusTick(running, T0 + 25 * MIN, config, 0)
    expect(done.completed).toBe('focus')
    expect(done.state.mode).toBe('short')
    expect(done.state.status).toBe('idle')
    expect(done.state.completedRunId).toBe(running.runId)
    expect(done.state.lastCompleted).toBe('focus')
    // 4th focus session suggests a long break
    expect(resolveFocusTick(running, T0 + 25 * MIN, config, 3).state.mode).toBe('long')
    // a run marked completed never completes again
    const replay = { ...running, completedRunId: running.runId }
    expect(resolveFocusTick(replay, T0 + 99 * MIN, config, 0).completed).toBeNull()
  })

  test('checkFocusDue sends exactly one inbox notice per completion and counts today', async () => {
    const net = mockFetch()
    focusConfigStore.set(DEFAULT_FOCUS_CONFIG)
    focusTimerStore.set(startFocus(createIdleFocusState('focus', DEFAULT_FOCUS_CONFIG), T0, DEFAULT_FOCUS_CONFIG))

    expect(checkFocusDue(T0 + 10 * MIN)).toBeNull()
    expect(checkFocusDue(T0 + 25 * MIN)).toBe('focus')
    // ticker, visibility re-sync and alarm racing on the same completion are all no-ops
    expect(checkFocusDue(T0 + 25 * MIN + 500)).toBeNull()
    expect(checkFocusDue(T0 + 26 * MIN)).toBeNull()
    await flushAsync()

    expect(net.notices()).toHaveLength(1)
    expect(net.notices()[0]!.body).toMatchObject({
      title: '专注完成，休息一下吧',
      level: 'success',
      kind: 'system',
      channel: 'both',
    })
    expect(String(net.notices()[0]!.body?.body)).toContain('25')
    expect(focusDoneStore.get()).toEqual({ date: localDateKey(new Date(T0)), count: 1 })
    expect(focusTimerStore.get()).toMatchObject({ mode: 'short', status: 'idle', lastCompleted: 'focus' })

    // break completion → "back to focus" notice
    focusTimerStore.set((prev) => startFocus(prev, T0 + 30 * MIN, DEFAULT_FOCUS_CONFIG))
    expect(checkFocusDue(T0 + 35 * MIN)).toBe('short')
    await flushAsync()
    expect(net.notices()).toHaveLength(2)
    expect(net.notices()[1]!.body).toMatchObject({ title: '休息结束，继续专注', level: 'info' })
    expect(focusDoneStore.get().count).toBe(1)
  })

  test('notify switch off and API failures never block completion', async () => {
    const net = mockFetch(() => Promise.reject(new TypeError('offline')))
    focusConfigStore.set({ ...DEFAULT_FOCUS_CONFIG, notify: false })
    focusTimerStore.set(startFocus(createIdleFocusState('focus', DEFAULT_FOCUS_CONFIG), T0, DEFAULT_FOCUS_CONFIG))
    expect(checkFocusDue(T0 + 25 * MIN)).toBe('focus')
    await flushAsync()
    expect(net.notices()).toHaveLength(0)

    focusConfigStore.set({ ...DEFAULT_FOCUS_CONFIG, notify: true })
    focusTimerStore.set((prev) => startFocus(prev, T0 + 30 * MIN, DEFAULT_FOCUS_CONFIG))
    expect(() => checkFocusDue(T0 + 40 * MIN)).not.toThrow()
    await flushAsync()
    expect(net.notices()).toHaveLength(1)
    expect(focusTimerStore.get().mode).toBe('focus')
  })

  test('module alarm fires at targetEndAt even with no widget mounted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(T0)
    const net = mockFetch()
    focusConfigStore.set({ ...DEFAULT_FOCUS_CONFIG, focusMin: 1 })
    focusTimerStore.set((prev) => startFocus(applyFocusConfig(prev, focusConfigStore.get()), Date.now(), focusConfigStore.get()))
    expect(hasWellnessAlarm('focus')).toBe(true)
    await vi.advanceTimersByTimeAsync(61_000)
    expect(hasWellnessAlarm('focus')).toBe(false)
    expect(focusTimerStore.get().lastCompleted).toBe('focus')
    await vi.advanceTimersByTimeAsync(10)
    expect(net.notices()).toHaveLength(1)
  })
})

describe('hydration', () => {
  const config = DEFAULT_WATER_CONFIG

  test('adds, undoes and resets intake across days', () => {
    expect(normalizeWaterConfig({ goalMl: 10, cupMl: 5000 })).toMatchObject({ goalMl: 500, cupMl: 1000 })
    let state: WaterState = { date: '', intakes: [], nextRemindAt: 0 }
    state = addWaterIntake(state, 250, T0, config)
    state = addWaterIntake(state, 250, T0 + MIN, config)
    state = addWaterIntake(state, 500, T0 + 2 * MIN, config)
    const today = localDateKey(new Date(T0))
    expect(waterTotal(waterIntakesToday(state, today))).toBe(1000)
    state = undoWaterIntake(state, T0 + 3 * MIN)
    expect(waterIntakesToday(state, today)).toEqual([250, 250])

    // next day starts from zero; adding drops yesterday's log
    const tomorrow = T0 + 24 * 60 * MIN
    expect(waterIntakesToday(state, localDateKey(new Date(tomorrow)))).toEqual([])
    expect(undoWaterIntake(state, tomorrow)).toBe(state)
    const next = addWaterIntake(state, 250, tomorrow, config)
    expect(next.intakes).toEqual([250])
    expect(next.date).toBe(localDateKey(new Date(tomorrow)))
  })

  test('reminder schedule respects toggle, goal, quiet hours and re-arms after each drink', () => {
    const on = { ...config, remindEnabled: true, remindMin: 60 }
    const empty: WaterState = { date: '', intakes: [], nextRemindAt: 0 }
    expect(resolveWaterReminder(empty, config, T0)).toEqual({ state: empty, due: false })

    const armed = resolveWaterReminder(empty, on, T0)
    expect(armed).toEqual({ state: { ...empty, nextRemindAt: T0 + 60 * MIN }, due: false })
    expect(resolveWaterReminder(armed.state, on, T0 + 30 * MIN).due).toBe(false)
    const due = resolveWaterReminder(armed.state, on, T0 + 60 * MIN)
    expect(due.due).toBe(true)
    expect(due.state.nextRemindAt).toBe(T0 + 120 * MIN)

    // a drink pushes the next reminder out
    expect(addWaterIntake(armed.state, 250, T0 + 10 * MIN, on).nextRemindAt).toBe(T0 + 70 * MIN)

    const full = { date: localDateKey(new Date(T0)), intakes: [1000, 1000], nextRemindAt: T0 }
    expect(resolveWaterReminder(full, on, T0 + MIN).due).toBe(false)

    const night = new Date(2026, 11, 22, 23, 30).getTime()
    expect(isQuietHour(night)).toBe(true)
    expect(isQuietHour(new Date(2026, 11, 22, 6, 59).getTime())).toBe(true)
    expect(isQuietHour(T0)).toBe(false)
    expect(resolveWaterReminder({ ...empty, nextRemindAt: night - 1 }, on, night).due).toBe(false)
  })

  test('checkWaterDue only reminds when the widget is on Home and dedupes per slot', async () => {
    const net = mockFetch()
    waterConfigStore.set({ ...config, remindEnabled: true, remindMin: 30 })
    waterStore.set({ date: '', intakes: [], nextRemindAt: T0 })

    expect(isHomeWidgetVisibleInSavedLayout('water')).toBe(false)
    expect(checkWaterDue(T0 + MIN)).toBe(false)

    saveLayoutWith('clock', 'water')
    expect(checkWaterDue(T0 + MIN)).toBe(true)
    expect(checkWaterDue(T0 + MIN + 10)).toBe(false)
    expect(waterStore.get().nextRemindAt).toBe(T0 + 31 * MIN)
    await flushAsync()
    expect(net.notices()).toHaveLength(1)
    expect(net.notices()[0]!.body).toMatchObject({ title: '该喝水了', level: 'info', channel: 'both' })
    expect(String(net.notices()[0]!.body?.body)).toContain('2000')
  })
})

describe('stand reminder', () => {
  const config = DEFAULT_STAND_CONFIG

  test('countdown pauses, resumes and resets on "I stood up"', () => {
    expect(normalizeStandConfig({ intervalMin: 5, goal: 99 })).toMatchObject({ intervalMin: 20, goal: 16 })
    const running = startStand(IDLE_STAND_STATE, T0, config)
    expect(running.endsAt).toBe(T0 + 45 * MIN)
    expect(standRemainingMs(running, T0 + 15 * MIN, config)).toBe(30 * MIN)
    const paused = pauseStand(running, T0 + 15 * MIN)
    expect(standRemainingMs(paused, T0 + 99 * MIN, config)).toBe(30 * MIN)
    const resumed = startStand(paused, T0 + 100 * MIN, config)
    expect(resumed.endsAt).toBe(T0 + 130 * MIN)

    const stood = confirmStand(resumed, T0 + 101 * MIN, config)
    expect(stood).toMatchObject({ status: 'running', count: 1, endsAt: T0 + 146 * MIN })
    const again = confirmStand(stood, T0 + 150 * MIN, config)
    expect(standCountToday(again, localDateKey(new Date(T0)))).toBe(2)

    // daily reset
    const tomorrow = T0 + 24 * 60 * MIN
    expect(standCountToday(again, localDateKey(new Date(tomorrow)))).toBe(0)
    expect(confirmStand(again, tomorrow, config).count).toBe(1)
  })

  test('resolveStandTick flags due once per cycle', () => {
    const running = startStand(IDLE_STAND_STATE, T0, config)
    expect(resolveStandTick(running, T0 + 44 * MIN).due).toBe(false)
    const due = resolveStandTick(running, T0 + 45 * MIN)
    expect(due.due).toBe(true)
    expect(due.state.status).toBe('due')
    expect(resolveStandTick(due.state, T0 + 50 * MIN).due).toBe(false)
    expect(resolveStandTick({ ...due.state, status: 'running' }, T0 + 50 * MIN).due).toBe(false)
  })

  test('checkStandDue posts a "stand up" notice when enabled and stays quiet when disabled', async () => {
    const net = mockFetch()
    saveLayoutWith('stand-reminder')
    standConfigStore.set(config)
    standStore.set(confirmStand(IDLE_STAND_STATE, T0, config))
    expect(checkStandDue(T0 + 45 * MIN)).toBe(true)
    expect(checkStandDue(T0 + 46 * MIN)).toBe(false)
    await flushAsync()
    expect(net.notices()).toHaveLength(1)
    expect(net.notices()[0]!.body).toMatchObject({ title: '起来活动一下吧', channel: 'both' })
    expect(String(net.notices()[0]!.body?.body)).toContain('1 / 8')

    standConfigStore.set({ ...config, notify: false })
    standStore.set((prev) => confirmStand(prev, T0 + 50 * MIN, config))
    expect(checkStandDue(T0 + 95 * MIN)).toBe(true)
    await flushAsync()
    expect(net.notices()).toHaveLength(1)
    expect(standStore.get().status).toBe('due')
  })
})

describe('move & stretch', () => {
  test('logs quick check-ins, counts per kind, undoes and resets daily', () => {
    let state: MoveState = normalizeMoveState({ date: 'garbage', entries: [{ kind: 'jump', min: 3 }, null] })
    expect(state).toEqual({ date: '', entries: [] })
    state = logMove(state, 'neck', 3, T0)
    state = logMove(state, 'eyes', 2, T0 + MIN)
    state = logMove(state, 'neck', 3, T0 + 2 * MIN)
    state = logMove(state, 'custom', DEFAULT_MOVE_CONFIG.customMin, T0 + 3 * MIN)
    const today = localDateKey(new Date(T0))
    const entries = moveEntriesToday(state, today)
    expect(moveTotal(entries)).toBe(23)
    expect(moveCountByKind(entries)).toEqual({ neck: 2, eyes: 1, walk: 0, custom: 1 })
    state = undoMove(state, T0 + 4 * MIN)
    expect(moveTotal(moveEntriesToday(state, today))).toBe(8)

    const tomorrow = T0 + 24 * 60 * MIN
    expect(moveEntriesToday(state, localDateKey(new Date(tomorrow)))).toEqual([])
    expect(moveTotal(logMove(state, 'walk', 10, tomorrow).entries)).toBe(10)
  })
})

describe('Home integration', () => {
  test('health widgets are registered in the library without changing the default layout', () => {
    mockFetch()
    const view = render(
      <WorkbenchHome leafId="leaf-1" homeOffers={[]} homeCatalogItems={[]} sessions={[]} onPickOffer={() => {}} />,
    )
    try {
      const canvas = view.getByTestId('workbench-home-canvas')
      const ids = () => [...canvas.querySelectorAll('[data-widget-id]')].map((el) => el.getAttribute('data-widget-id'))
      expect(ids()).not.toContain('water')
      expect(ids()).not.toContain('stand-reminder')
      expect(ids()).not.toContain('move-stretch')

      fireEvent.click(view.getByTestId('workbench-home-widgets-toggle'))
      const wellnessTab = [...view.getByTestId('workbench-home-widget-library').querySelectorAll('[role="tab"]')].find(
        (el) => el.textContent === '专注与健康',
      )
      expect(wellnessTab).toBeTruthy()
      fireEvent.click(wellnessTab!)
      for (const id of ['pomodoro', 'water', 'stand-reminder', 'move-stretch']) {
        expect(view.getByTestId(`workbench-home-library-item-${id}`)).toBeTruthy()
      }
      expect(view.queryByTestId('workbench-home-library-item-clock')).toBeNull()

      // Hydration: +cup / undo
      fireEvent.click(view.getByTestId('workbench-home-library-toggle-water'))
      expect(isHomeWidgetVisibleInSavedLayout('water')).toBe(true)
      expect(view.getByTestId('workbench-home-water-total').textContent).toBe('0')
      fireEvent.click(view.getByTestId('workbench-home-water-add'))
      fireEvent.click(view.getByTestId('workbench-home-water-add'))
      expect(view.getByTestId('workbench-home-water-total').textContent).toBe('500')
      expect(view.getByTestId('workbench-home-water-sub').textContent).toContain('25%')
      fireEvent.click(view.getByTestId('workbench-home-water-undo'))
      expect(view.getByTestId('workbench-home-water-total').textContent).toBe('250')
      // cup size setting is clamped and applied
      fireEvent.click(view.getByTestId('workbench-home-water-settings-toggle'))
      const cup = view.getByTestId('workbench-home-water-cup') as HTMLInputElement
      fireEvent.change(cup, { target: { value: '5000' } })
      fireEvent.blur(cup)
      expect(waterConfigStore.get().cupMl).toBe(1000)
      fireEvent.click(view.getByTestId('workbench-home-water-remind'))
      expect(waterConfigStore.get().remindEnabled).toBe(true)
      expect(waterStore.get().nextRemindAt).toBeGreaterThan(Date.now())
      fireEvent.click(view.getByTestId('workbench-home-water-settings-toggle'))
      expect(view.getByTestId('workbench-home-water-add').textContent).toBe('+1000 ml')
      expect(view.getByTestId('workbench-home-water-next')).toBeTruthy()

      // Stand: "I stood up" counts and starts the countdown
      fireEvent.click(view.getByTestId('workbench-home-library-toggle-stand-reminder'))
      expect(view.getByTestId('workbench-home-stand-time').textContent).toBe('45:00')
      fireEvent.click(view.getByTestId('workbench-home-stand-confirm'))
      expect(view.getByTestId('workbench-home-stand-count').textContent).toBe('1')
      expect(standStore.get().status).toBe('running')
      expect(hasWellnessAlarm('stand')).toBe(true)
      fireEvent.click(view.getByTestId('workbench-home-stand-toggle'))
      expect(standStore.get().status).toBe('paused')

      // Move: quick check-ins accumulate with feedback
      fireEvent.click(view.getByTestId('workbench-home-library-toggle-move-stretch'))
      fireEvent.click(view.getByTestId('workbench-home-move-neck'))
      fireEvent.click(view.getByTestId('workbench-home-move-walk'))
      expect(view.getByTestId('workbench-home-move-total').textContent).toBe('13')
      expect(view.getByTestId('workbench-home-move-walk').className).toContain('is-flash')
      expect(view.getByTestId('workbench-home-move-status').textContent).toContain('17')
      fireEvent.click(view.getByTestId('workbench-home-move-undo'))
      expect(view.getByTestId('workbench-home-move-total').textContent).toBe('3')

      // Focus timer: configurable duration via presets, persisted
      fireEvent.click(view.getByTestId('workbench-home-library-toggle-pomodoro'))
      fireEvent.click(view.getByTestId('workbench-home-pomodoro-settings-toggle'))
      const settings = view.getByTestId('workbench-home-pomodoro-settings')
      const preset45 = [...settings.querySelectorAll('button')].find((el) => el.textContent === '45')
      fireEvent.click(preset45!)
      expect(focusConfigStore.get().focusMin).toBe(45)
      fireEvent.click(view.getByTestId('workbench-home-pomodoro-notify'))
      expect(focusConfigStore.get().notify).toBe(false)
      fireEvent.click(view.getByTestId('workbench-home-pomodoro-settings-toggle'))
      expect(view.getByTestId('workbench-home-pomodoro-time').textContent).toBe('45:00')
      fireEvent.click(view.getByTestId('workbench-home-pomodoro-toggle'))
      expect(focusTimerStore.get().status).toBe('running')
      expect(focusTimerStore.get().endsAt).toBeGreaterThan(Date.now() + 44 * MIN)
      expect(hasWellnessAlarm('focus')).toBe(true)
      fireEvent.click(view.getByTestId('workbench-home-pomodoro-toggle'))
      expect(view.getByTestId('workbench-home-pomodoro-toggle').textContent).toContain('继续')
      expect(hasWellnessAlarm('focus')).toBe(false)

      const layout = JSON.parse(
        window.localStorage.getItem(
          Object.keys(window.localStorage).find((k) => k.includes(HOME_WIDGET_LAYOUT_STORAGE_KEY))!,
        ) ?? '[]',
      ) as Array<{ id: string; visible: boolean }>
      expect(layout.filter((item) => item.visible).map((item) => item.id).slice(-4)).toEqual([
        'water',
        'stand-reminder',
        'move-stretch',
        'pomodoro',
      ])
    } finally {
      for (const def of listHomeWidgets()) unregisterHomeWidget(def.id)
    }
  })
})
