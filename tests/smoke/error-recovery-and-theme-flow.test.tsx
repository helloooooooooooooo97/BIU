/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { RenderBoundary } from '@biu/biu-ui'
import { AppearanceStudioSection } from '../../packages/web-app-shell/src/web/appearance-studio.tsx'
import {
  readDensity,
  readFont,
  readSurface,
  readTheme,
  resetAppearance,
} from '../../packages/web-app-shell/src/web/theme.ts'
import {
  cleanupSmokeDom,
  createSmokeRuntimeGuard,
  installJsdomPolyfills,
  renderSmoke,
  type SmokeRuntimeGuard,
} from './smoke-helpers.ts'

function HealthySiblingPane() {
  const [clicks, setClicks] = useState(0)
  return (
    <section data-testid="healthy-sibling-pane">
      <h2>Healthy Sibling Workspace</h2>
      <button
        type="button"
        data-testid="sibling-counter-btn"
        onClick={() => setClicks((count) => count + 1)}
      >
        Sibling Count: {clicks}
      </button>
    </section>
  )
}

describe('RenderBoundary error recovery & Theme / CSS Cascade Layer smoke flow', () => {
  let guard: SmokeRuntimeGuard

  beforeEach(() => {
    installJsdomPolyfills()
    resetAppearance()
    document.documentElement.classList.remove('dark', 'light')
    document.documentElement.removeAttribute('data-surface')
    document.documentElement.removeAttribute('data-density')
    document.documentElement.removeAttribute('data-font')
    document.documentElement.removeAttribute('data-accent')
    document.documentElement.removeAttribute('data-ambient-tint')
    document.documentElement.removeAttribute('data-shell-layout')
    guard = createSmokeRuntimeGuard()
  })

  afterEach(() => {
    cleanupSmokeDom()
    resetAppearance()
    guard.dispose()
  })

  test('RenderBoundary isolates a throwing pane without crashing its healthy sibling and recovers cleanly on retry', () => {
    const fault = { active: true }

    function FaultyAnalyticsPane() {
      if (fault.active) {
        throw new Error('Injected analytics widget render failure')
      }
      return <div data-testid="recovered-analytics-pane">Analytics widget restored</div>
    }

    const view = render(
      <div data-testid="split-host">
        <RenderBoundary label="analytics-pane">
          <FaultyAnalyticsPane />
        </RenderBoundary>
        <RenderBoundary label="healthy-pane">
          <HealthySiblingPane />
        </RenderBoundary>
      </div>,
    )

    // 1. Faulty pane renders fallback UI with label, error reason, and retry button
    const fallback = view.getByTestId('render-boundary-fallback')
    expect(fallback.getAttribute('data-render-boundary-label')).toBe('analytics-pane')
    expect(fallback.textContent).toContain('渲染失败')
    expect(fallback.textContent).toContain('Injected analytics widget render failure')
    const retryBtn = view.getByRole('button', { name: '重试' })
    expect(retryBtn).toBeTruthy()

    // 2. Healthy sibling pane remains mounted and fully interactive during the crash
    const siblingBtn = view.getByTestId('sibling-counter-btn')
    expect(siblingBtn.textContent).toContain('Sibling Count: 0')
    fireEvent.click(siblingBtn)
    expect(siblingBtn.textContent).toContain('Sibling Count: 1')

    // 3. Clear the underlying fault and click retry -> boundary recovers without remounting sibling
    fault.active = false
    fireEvent.click(retryBtn)

    expect(view.queryByTestId('render-boundary-fallback')).toBeNull()
    expect(view.getByTestId('recovered-analytics-pane').textContent).toContain('Analytics widget restored')
    expect(view.getByTestId('sibling-counter-btn').textContent).toContain('Sibling Count: 1')

    // 4. Only expected RenderBoundary / React boundary logs occurred, zero unhandled errors
    expect(guard.pageErrors).toEqual([])
    expect(guard.unhandledRejections).toEqual([])
    expect(guard.consoleErrors.some((line) => line.includes('[render-boundary] analytics-pane'))).toBe(true)
  })

  test('RenderBoundary isolates dynamic chunk load errors and invokes chunk reload callback without crashing sibling', () => {
    window.sessionStorage.removeItem('biu.chunkReloadAt')
    let reloadCount = 0

    function StaleChunkChild(): never {
      throw new TypeError('Failed to fetch dynamically imported module: /assets/stale-chunk.js')
    }

    const view = render(
      <div>
        <RenderBoundary
          label="lazy-plugin-pane"
          onChunkReload={() => {
            reloadCount += 1
          }}
        >
          <StaleChunkChild />
        </RenderBoundary>
        <RenderBoundary label="healthy-pane">
          <HealthySiblingPane />
        </RenderBoundary>
      </div>,
    )

    expect(reloadCount).toBe(1)
    const fallback = view.getByTestId('render-boundary-fallback')
    expect(fallback.textContent).toContain('页面资源已更新或加载失败')
    expect(view.getByTestId('healthy-sibling-pane')).toBeTruthy()

    fireEvent.click(view.getByRole('button', { name: '刷新页面' }))
    expect(reloadCount).toBe(2)
    expect(guard.pageErrors).toEqual([])
    expect(guard.unhandledRejections).toEqual([])
  })

  test('web/style.css declares CSS Cascade Layers before Tailwind and AppearanceStudio toggles theme/surface/density/font cleanly', async () => {
    // 1. Verify CSS Cascade Layer ordering in web/style.css
    const styleCssPath = resolve(import.meta.dirname, '../../web/style.css')
    const styleCss = readFileSync(styleCssPath, 'utf8')
    const layerOrderDecl = '@layer reset, theme, tokens, base, components, utilities;'
    const tailwindImport = '@import "tailwindcss";'
    const sidebarImport = '@import "./sidebar.css" layer(components);'

    const layerIdx = styleCss.indexOf(layerOrderDecl)
    const tailwindIdx = styleCss.indexOf(tailwindImport)
    const sidebarIdx = styleCss.indexOf(sidebarImport)

    expect(layerIdx).toBeGreaterThanOrEqual(0)
    expect(tailwindIdx).toBeGreaterThan(layerIdx)
    expect(sidebarIdx).toBeGreaterThan(tailwindIdx)
    expect(styleCss).toContain('@layer tokens')
    expect(styleCss).toContain('@layer base')
    expect(styleCss).toContain('@layer components')
    expect(styleCss).toContain('@layer utilities')

    // 2. Mount real AppearanceStudioSection and exercise light/dark + surface/density/font preferences
    const view = renderSmoke(<AppearanceStudioSection />, 'appearance-studio-smoke')

    expect(view.getByTestId('settings-appearance')).toBeTruthy()
    expect(view.getByTestId('settings-studio-preview').getAttribute('data-preview-mode')).toBe('light')

    // Switch to dark mode
    fireEvent.click(view.getByTestId('settings-theme-dark'))
    await waitFor(() => {
      expect(document.documentElement.classList.contains('dark')).toBe(true)
      expect(document.documentElement.classList.contains('light')).toBe(false)
      expect(readTheme()).toBe('dark')
      expect(view.getByTestId('settings-studio-preview').getAttribute('data-preview-mode')).toBe('dark')
    })

    // Switch surface, density, accent, ambient tint (font is locked to default sans)
    expect(view.queryByTestId('settings-font-grid')).toBeNull()
    fireEvent.click(view.getByTestId('settings-surface-oled'))
    fireEvent.click(view.getByTestId('settings-density-compact'))
    fireEvent.click(view.getByTestId('settings-accent-purple'))
    fireEvent.click(view.getByTestId('settings-ambient-tint-vivid'))

    await waitFor(() => {
      expect(document.documentElement.getAttribute('data-surface')).toBe('oled')
      expect(document.documentElement.getAttribute('data-density')).toBe('compact')
      expect(document.documentElement.getAttribute('data-font')).toBeNull()
      expect(document.documentElement.getAttribute('data-accent')).toBe('purple')
      expect(document.documentElement.getAttribute('data-ambient-tint')).toBe('vivid')
      expect(readSurface()).toBe('oled')
      expect(readDensity()).toBe('compact')
      expect(readFont()).toBe('sans')
    })

    // Apply a full appearance preset (warm-paper -> light + paper + default sans + spacious)
    fireEvent.click(view.getByTestId('settings-preset-warm-paper'))
    await waitFor(() => {
      expect(document.documentElement.classList.contains('dark')).toBe(false)
      expect(document.documentElement.classList.contains('light')).toBe(true)
      expect(document.documentElement.getAttribute('data-surface')).toBe('paper')
      expect(document.documentElement.getAttribute('data-font')).toBeNull()
      expect(document.documentElement.getAttribute('data-density')).toBe('spacious')
    })

    // Direct DOM dark-class toggle works cleanly alongside document preferences
    const isNowDark = document.documentElement.classList.toggle('dark')
    expect(isNowDark).toBe(true)
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    const isDarkAfterSecondToggle = document.documentElement.classList.toggle('dark')
    expect(isDarkAfterSecondToggle).toBe(false)

    // Reset back to default appearance cleanly
    fireEvent.click(view.getByTestId('settings-appearance-reset'))
    await waitFor(() => {
      expect(document.documentElement.classList.contains('light')).toBe(true)
      expect(document.documentElement.classList.contains('dark')).toBe(false)
      expect(document.documentElement.getAttribute('data-surface')).toBeNull()
      expect(document.documentElement.getAttribute('data-density')).toBeNull()
      expect(document.documentElement.getAttribute('data-font')).toBeNull()
      expect(document.documentElement.getAttribute('data-ambient-tint')).toBeNull()
    })

    guard.assertHealthy('theme-and-css-cascade-flow')
  })
})
