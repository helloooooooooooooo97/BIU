/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  getPerfSnapshot,
  markPerfEnd,
  markPerfStart,
  percentile,
  recordPerfSample,
  resetPerfRum,
  startPerfRum,
  stopPerfRum,
} from './perf-rum.ts'

afterEach(() => {
  stopPerfRum()
  resetPerfRum()
})

test('percentile computes p50 and p95 accurately and handles empty arrays', () => {
  assert.equal(percentile([], 95), 0)
  const samples = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
  assert.equal(percentile(samples, 50), 50)
  assert.equal(percentile(samples, 95), 100)
})

test('markPerfStart / markPerfEnd and recordPerfSample maintain bounded rolling statistics', () => {
  assert.equal(markPerfEnd('missing'), null)

  markPerfStart('cold-boot')
  const elapsed = markPerfEnd('cold-boot')
  assert.ok(elapsed !== null && elapsed >= 0)
  assert.equal(markPerfEnd('cold-boot'), null)

  for (let i = 1; i <= 60; i += 1) {
    recordPerfSample('record-switch', i)
  }
  const snap = getPerfSnapshot()
  assert.equal(snap.marks['record-switch']?.count, 50)
  assert.equal(snap.marks['record-switch']?.lastMs, 60)
  assert.equal(snap.marks['record-switch']?.maxMs, 60)
  assert.equal(snap.marks['record-switch']?.p50Ms, 35)
  assert.equal(snap.marks['record-switch']?.p95Ms, 58)
})

test('startPerfRum is idempotent and exposes window.__BIU_PERF__ cleanly in jsdom', () => {
  const stopA = startPerfRum()
  const stopB = startPerfRum()
  assert.equal(stopA, stopB)
  const api = (window as Window & { __BIU_PERF__?: { snapshot: () => ReturnType<typeof getPerfSnapshot> } }).__BIU_PERF__
  assert.ok(api && typeof api.snapshot === 'function')
  recordPerfSample('view-switch', 12.4)
  assert.equal(api.snapshot().marks['view-switch']?.lastMs, 12.4)
})
