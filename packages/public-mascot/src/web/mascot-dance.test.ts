import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  MASCOT_DANCE_DEFAULT_MS,
  MASCOT_DANCE_MAX_MS,
  MASCOT_DANCE_MIN_MS,
  clampMascotDanceDurationMs,
  isMascotDancing,
  remainingMascotDanceMs,
  startMascotDance,
  subscribeMascotDance,
} from './mascot-dance.ts'

afterEach(() => {
  vi.useRealTimers()
})

// 同时 fake setTimeout 与 Date.now，让 dance 窗口随假时钟推进而真正过期
const useFakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

test('startMascotDance marks dancing until duration elapses', () => {
  useFakeClock()
  startMascotDance(1600)
  assert.ok(isMascotDancing())
  assert.ok(remainingMascotDanceMs() > 0)
  vi.advanceTimersByTime(2000)
  assert.equal(isMascotDancing(), false)
  assert.equal(remainingMascotDanceMs(), 0)
})

test('subscribe notifies on dance start and end', () => {
  useFakeClock()
  const ticks: boolean[] = []
  const unsub = subscribeMascotDance(() => ticks.push(isMascotDancing()))
  startMascotDance(1600)
  vi.advanceTimersByTime(2000)
  unsub()
  // 开始(→true) 与结束(→false) 都应触发通知
  assert.ok(ticks.includes(true))
  assert.ok(ticks.includes(false))
})

test('startMascotDance clamps duration boundaries to [1500, 60000] with 8000ms default', () => {
  assert.equal(MASCOT_DANCE_MIN_MS, 1500)
  assert.equal(MASCOT_DANCE_MAX_MS, 60_000)
  assert.equal(MASCOT_DANCE_DEFAULT_MS, 8000)
  assert.equal(clampMascotDanceDurationMs(undefined), 8000)
  assert.equal(clampMascotDanceDurationMs(Number.NaN), 8000)
  assert.equal(clampMascotDanceDurationMs(Number.POSITIVE_INFINITY), 8000)
  assert.equal(clampMascotDanceDurationMs(-200), 1500)
  assert.equal(clampMascotDanceDurationMs(0), 1500)
  assert.equal(clampMascotDanceDurationMs(400), 1500)
  assert.equal(clampMascotDanceDurationMs(2500), 2500)
  assert.equal(clampMascotDanceDurationMs(5000), 5000)
  assert.equal(clampMascotDanceDurationMs(60_000), 60_000)
  assert.equal(clampMascotDanceDurationMs(120_000), 60_000)

  useFakeClock()

  // < 1500 clamps up to 1500
  startMascotDance(300)
  assert.equal(remainingMascotDanceMs(), 1500)
  vi.advanceTimersByTime(1500)
  assert.equal(isMascotDancing(), false)

  // default (undefined) uses 8000
  startMascotDance()
  assert.equal(remainingMascotDanceMs(), 8000)
  vi.advanceTimersByTime(8000)
  assert.equal(isMascotDancing(), false)

  // > 60000 clamps down to 60000
  startMascotDance(90_000)
  assert.equal(remainingMascotDanceMs(), 60_000)
  vi.advanceTimersByTime(60_000)
  assert.equal(isMascotDancing(), false)

  // valid mid value stays unchanged
  startMascotDance(3000)
  assert.equal(remainingMascotDanceMs(), 3000)
  vi.advanceTimersByTime(3000)
  assert.equal(isMascotDancing(), false)
})

test('mascot-dance.css separates translate from transform, supports reduced motion, and tones down dark glow', () => {
  const css = readFileSync(resolve(import.meta.dirname, './mascot-dance.css'), 'utf8')

  // Dancer positions via independent CSS translate property so transform animations do not wipe resting coordinates
  assert.match(
    css,
    /\.mascot-dance-stage\s+\.mascot-dancer\s*\{[^}]*translate:\s*var\(--dancer-x\)\s+var\(--dancer-y\)/s,
  )

  // dancer-bob only animates relative vertical bounce/scale without re-applying --dancer-x/--dancer-y
  const bobBlock = css.match(/@keyframes\s+dancer-bob\s*\{[\s\S]*?\n\}/)?.[0]
  assert.ok(bobBlock, 'dancer-bob keyframes should exist')
  assert.doesNotMatch(bobBlock, /--dancer-x|--dancer-y/)

  // prefers-reduced-motion disables animations, preserves formation coordinates, and removes glow transition
  const reducedMotionBlock = css.match(
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/,
  )?.[0]
  assert.ok(reducedMotionBlock, 'prefers-reduced-motion media query should exist')
  assert.match(reducedMotionBlock, /\.mascot-dance-stage::before\s*\{[^}]*transition:\s*none/s)
  assert.match(
    reducedMotionBlock,
    /\.mascot-dance-stage\s+\.mascot-dancer\s*\{[^}]*animation:\s*none/s,
  )
  assert.match(
    reducedMotionBlock,
    /\.mascot-dance-stage\s+\.mascot-dancer\s*\{[^}]*translate:\s*var\(--dancer-x\)\s+var\(--dancer-y\)/s,
  )

  // dark mode tones down the bright mint radial glow
  const darkGlowRule = css.match(/html\.dark\s+\.mascot-dance-stage::before\s*\{[^}]*\}/s)?.[0]
  assert.ok(darkGlowRule, 'html.dark .mascot-dance-stage::before override should exist')
  assert.match(darkGlowRule, /radial-gradient/)
  assert.doesNotMatch(darkGlowRule, /rgba\(209,\s*250,\s*229,\s*0\.30\)/)
})
