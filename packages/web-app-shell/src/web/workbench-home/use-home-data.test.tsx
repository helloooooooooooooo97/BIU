import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { HOME_FSDB_DEBOUNCE_MS, shouldIgnoreHomeFsdbChange, useHomeData } from './use-home-data.ts'

const { fetchHomeFeedSnapshotMock, fetchHomeNoticesSummaryMock, fetchStarredRecordMetaMock } = vi.hoisted(() => ({
  fetchHomeFeedSnapshotMock: vi.fn(),
  fetchHomeNoticesSummaryMock: vi.fn(),
  fetchStarredRecordMetaMock: vi.fn(),
}))

vi.mock('./helpers.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./helpers.ts')>()
  return {
    ...actual,
    fetchHomeFeedSnapshot: fetchHomeFeedSnapshotMock,
    fetchHomeNoticesSummary: fetchHomeNoticesSummaryMock,
    fetchStarredRecordMeta: fetchStarredRecordMetaMock,
  }
})

function HomeDataHarness({ active }: { active: boolean }) {
  useHomeData({
    leafId: 'leaf-home',
    active,
    homeOffers: [],
    sessions: [],
    onPickOffer: () => {},
  })
  return null
}

beforeEach(() => {
  vi.useFakeTimers()
  fetchHomeFeedSnapshotMock.mockResolvedValue({
    recentData: [],
    recentPages: [],
    recentViews: [],
    recentNotices: [],
    unreadNoticeCount: 0,
    agentBanners: {},
    starredViews: [],
    starredRecords: [],
    pinnedAgents: [],
  })
  fetchHomeNoticesSummaryMock.mockResolvedValue(null)
  fetchStarredRecordMetaMock.mockResolvedValue({})
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  fetchHomeFeedSnapshotMock.mockReset()
  fetchHomeNoticesSummaryMock.mockReset()
  fetchStarredRecordMetaMock.mockReset()
})

test('shouldIgnoreHomeFsdbChange filters /agents record churn and session-realtime noise while allowing other collections', () => {
  assert.equal(shouldIgnoreHomeFsdbChange({ scope: 'records', path: '/agents' }), true)
  assert.equal(shouldIgnoreHomeFsdbChange({ scope: 'records', path: '/agents/ag-1' }), true)
  assert.equal(shouldIgnoreHomeFsdbChange({ path: '/agents', source: 'session-realtime' }), true)
  assert.equal(shouldIgnoreHomeFsdbChange({ scope: 'records', path: '/pages', source: 'session-realtime' }), true)

  assert.equal(shouldIgnoreHomeFsdbChange(undefined), false)
  assert.equal(shouldIgnoreHomeFsdbChange({ scope: 'records', path: '/pages' }), false)
  assert.equal(shouldIgnoreHomeFsdbChange({ scope: 'views', path: '/agents' }), false)
  assert.equal(shouldIgnoreHomeFsdbChange({ scope: 'schema', path: '/agents' }), false)
})

test('PERF-05: useHomeData debounces fsdb:change by 1000ms, ignores /agents noise, and defers while hidden or inactive', async () => {
  const hiddenGetter = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)

  const view = render(<HomeDataHarness active={true} />)
  await act(async () => {
    await Promise.resolve()
  })
  assert.equal(fetchHomeFeedSnapshotMock.mock.calls.length, 1)

  // Noisy /agents record updates must NEVER schedule a reload
  await act(async () => {
    emitAppEvent('fsdb:change', { scope: 'records', path: '/agents' })
    emitAppEvent('fsdb:change', { scope: 'records', path: '/agents/ag-1' })
    emitAppEvent('fsdb:change', { scope: 'records', path: '/pages', source: 'session-realtime' })
    vi.advanceTimersByTime(HOME_FSDB_DEBOUNCE_MS * 2)
    await Promise.resolve()
  })
  assert.equal(fetchHomeFeedSnapshotMock.mock.calls.length, 1)

  // Rapid /pages updates coalesce into ONE reload after 1000ms
  await act(async () => {
    emitAppEvent('fsdb:change', { scope: 'records', path: '/pages' })
    vi.advanceTimersByTime(500)
    emitAppEvent('fsdb:change', { scope: 'records', path: '/pages' })
    vi.advanceTimersByTime(500)
    await Promise.resolve()
  })
  assert.equal(fetchHomeFeedSnapshotMock.mock.calls.length, 1, 'debounce timer must reset on burst')

  await act(async () => {
    vi.advanceTimersByTime(500)
    await Promise.resolve()
  })
  assert.equal(fetchHomeFeedSnapshotMock.mock.calls.length, 2)

  // While document.hidden is true, fsdb:change must defer until visibility returns
  hiddenGetter.mockReturnValue(true)
  await act(async () => {
    emitAppEvent('fsdb:change', { scope: 'records', path: '/pages' })
    vi.advanceTimersByTime(HOME_FSDB_DEBOUNCE_MS * 2)
    await Promise.resolve()
  })
  assert.equal(fetchHomeFeedSnapshotMock.mock.calls.length, 2, 'must not fetch while document.hidden')

  hiddenGetter.mockReturnValue(false)
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()
  })
  assert.equal(fetchHomeFeedSnapshotMock.mock.calls.length, 3, 'pending refresh flushes when tab becomes visible')

  // While home route is inactive (active=false), fsdb:change defers until active becomes true again
  view.rerender(<HomeDataHarness active={false} />)
  await act(async () => {
    emitAppEvent('fsdb:change', { scope: 'records', path: '/pages' })
    vi.advanceTimersByTime(HOME_FSDB_DEBOUNCE_MS * 2)
    await Promise.resolve()
  })
  assert.equal(fetchHomeFeedSnapshotMock.mock.calls.length, 3, 'must not fetch while home is inactive')

  view.rerender(<HomeDataHarness active={true} />)
  await act(async () => {
    await Promise.resolve()
  })
  assert.equal(fetchHomeFeedSnapshotMock.mock.calls.length, 4, 'pending refresh flushes when home becomes active')
})

test('PERF-05: workbench-home.css replaces per-card/per-widget backdrop-filter with semi-transparent color-mix surface', () => {
  const css = readFileSync(resolve(import.meta.dirname, '../workbench-home.css'), 'utf8')
  const cardBlockMatch = css.match(
    /\.workbench-home\.has-backdrop-image \.workbench-home-recent-card[\s\S]*?\}/,
  )
  assert.ok(cardBlockMatch, 'expected recent-card / widget backdrop rule')
  assert.equal(cardBlockMatch[0].includes('backdrop-filter'), false)
  assert.match(cardBlockMatch[0], /color-mix\(in srgb,\s*var\(--surface/)

  const starBlockMatch = css.match(/\.workbench-home-fav-unstar,\s*\n\.workbench-home-card-star\s*\{[\s\S]*?\}/)
  assert.ok(starBlockMatch, 'expected per-card star button rule')
  assert.equal(starBlockMatch[0].includes('backdrop-filter'), false)
  assert.match(starBlockMatch[0], /color-mix\(in srgb,\s*var\(--surface/)
})
