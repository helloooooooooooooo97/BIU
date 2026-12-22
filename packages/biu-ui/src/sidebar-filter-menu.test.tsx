/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, test } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import {
  SidebarFilterMenu,
  timeBucketForTimestamp,
  useSidebarViewPrefs,
} from './sidebar-filter-menu.tsx'

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

function DemoHarness() {
  const [prefs, patch, reset] = useSidebarViewPrefs('test.sidebar.demo', {
    groupBy: 'project',
    orderBy: 'updated',
    status: 'all',
    showTime: true,
  })
  return (
    <div>
      <div data-testid="state">{JSON.stringify(prefs)}</div>
      <SidebarFilterMenu
        testId="demo-filter"
        grouping={{
          id: 'groupBy',
          label: '分组',
          value: prefs.groupBy,
          defaultValue: 'project',
          options: [
            { value: 'project', label: '项目' },
            { value: 'updated', label: '更新时间' },
          ],
          onChange: (value) => patch({ groupBy: value }),
        }}
        ordering={{
          id: 'orderBy',
          label: '排序',
          value: prefs.orderBy,
          defaultValue: 'updated',
          options: [
            { value: 'updated', label: '最近活跃' },
            { value: 'name', label: '名称' },
          ],
          onChange: (value) => patch({ orderBy: value }),
        }}
        shows={[
          {
            id: 'showTime',
            label: '显示时间',
            checked: prefs.showTime,
            onChange: (checked) => patch({ showTime: checked }),
          },
        ]}
        filters={[
          {
            id: 'status',
            label: '状态',
            value: prefs.status,
            defaultValue: 'all',
            options: [
              { value: 'all', label: '全部' },
              { value: 'busy', label: '运行中' },
            ],
            onChange: (value) => patch({ status: value }),
          },
        ]}
        onResetFilters={reset}
      />
    </div>
  )
}

test('SidebarFilterMenu updates localStorage-backed prefs and resets cleanly', () => {
  const view = render(<DemoHarness />)
  assert.equal(view.getByTestId('demo-filter-trigger').getAttribute('data-active'), 'false')

  fireEvent.click(view.getByTestId('demo-filter-trigger'))
  assert.ok(view.getByTestId('demo-filter-popover'))

  fireEvent.click(view.getByTestId('demo-filter-row-groupBy'))
  fireEvent.click(view.getByTestId('demo-filter-opt-groupBy-updated'))
  assert.equal(view.getByTestId('demo-filter-trigger').getAttribute('data-active'), 'true')

  fireEvent.click(view.getByTestId('demo-filter-row-status'))
  fireEvent.click(view.getByTestId('demo-filter-opt-status-busy'))

  const saved = JSON.parse(localStorage.getItem('test.sidebar.demo') ?? '{}') as Record<string, unknown>
  assert.equal(saved.groupBy, 'updated')
  assert.equal(saved.status, 'busy')

  // Remounting reads persisted prefs from localStorage
  view.unmount()
  const remounted = render(<DemoHarness />)
  assert.equal(remounted.getByTestId('demo-filter-trigger').getAttribute('data-active'), 'true')

  fireEvent.click(remounted.getByTestId('demo-filter-trigger'))
  fireEvent.click(remounted.getByTestId('demo-filter-reset'))
  assert.equal(remounted.getByTestId('demo-filter-trigger').getAttribute('data-active'), 'false')
})

test('SidebarFilterMenu uses global popover classes and design tokens', () => {
  const view = render(<DemoHarness />)
  fireEvent.click(view.getByTestId('demo-filter-trigger'))

  const popover = view.getByTestId('demo-filter-popover')
  assert.ok(popover.classList.contains('sidebar-filter-menu'))
  assert.equal(popover.className.includes('backdrop-blur'), false)
  assert.equal(popover.className.includes('bg-(--biu-color-bg-elevated)'), false)

  const statusRow = view.getByTestId('demo-filter-row-status')
  assert.ok(statusRow.classList.contains('sidebar-filter-menu-item'))
  fireEvent.click(statusRow)
  assert.ok(statusRow.classList.contains('is-expanded'))

  const selectedOpt = view.getByTestId('demo-filter-opt-status-all')
  assert.ok(selectedOpt.classList.contains('sidebar-filter-menu-item'))
  assert.ok(selectedOpt.classList.contains('is-active'))
  assert.equal(selectedOpt.className.includes('bg-(--biu-color-bg-elevated)'), false)
  assert.ok(selectedOpt.closest('.sidebar-filter-menu-sublist'))
  assert.ok(popover.querySelector('.sidebar-filter-menu-sep'))
  assert.ok(popover.querySelector('.sidebar-filter-menu-head'))
  assert.ok(view.getByTestId('demo-filter-reset').classList.contains('sidebar-filter-menu-reset'))

  const sidebarCss = readFileSync(resolve(import.meta.dirname, '../../../web/sidebar.css'), 'utf8')
  assert.match(
    sidebarCss,
    /\.sidebar-filter-menu\s*\{[^}]*--biu-color-bg-hover:\s*var\(--biu-color-bg-popover-hover\)[^}]*padding:\s*var\(--biu-pad-flyout\)[^}]*border:\s*var\(--biu-stroke-width\) solid var\(--biu-color-border-popover\)[^}]*border-radius:\s*var\(--biu-radius-popover\)[^}]*background:\s*var\(--biu-color-bg-popover\)[^}]*box-shadow:\s*var\(--biu-shadow-popover\)/s,
  )
  assert.match(
    sidebarCss,
    /\.sidebar-filter-menu-item\s*\{[^}]*padding:\s*var\(--biu-pad-flyout-item\)[^}]*border-radius:\s*var\(--biu-radius-md\)[^}]*font-size:\s*var\(--biu-font-size-4\)[^}]*font-weight:\s*var\(--biu-font-weight-medium\)[^}]*line-height:\s*1\.4/s,
  )
  assert.match(
    sidebarCss,
    /\.sidebar-filter-menu-item svg\s*\{[^}]*width:\s*16px[^}]*height:\s*16px/s,
  )
  assert.match(
    sidebarCss,
    /\.sidebar-filter-menu-sep\s*\{[^}]*background:\s*var\(--biu-color-divider-popover\)/s,
  )

  const styleCss = readFileSync(resolve(import.meta.dirname, '../../../web/style.css'), 'utf8')
  assert.match(styleCss, /\.sidebar-row-menu,\s*\.sidebar-filter-menu,/)
})

test('timeBucketForTimestamp classifies timestamps into today / week / month / older', () => {
  const now = new Date(2026, 10, 28, 15, 0, 0).getTime()
  const day = 24 * 60 * 60 * 1000
  assert.equal(timeBucketForTimestamp(now - 60_000, now), 'today')
  assert.equal(timeBucketForTimestamp(now - 3 * day, now), 'week')
  assert.equal(timeBucketForTimestamp(now - 15 * day, now), 'month')
  assert.equal(timeBucketForTimestamp(now - 45 * day, now), 'older')
  assert.equal(timeBucketForTimestamp(0, now), 'older')
})
