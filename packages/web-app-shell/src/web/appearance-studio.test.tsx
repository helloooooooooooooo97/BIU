// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { getLocale, setLocalePreference } from '@biu/public-i18n'
import { AppearanceStudioSection } from './appearance-studio.tsx'
import { ShellSettingsNav } from './shell-settings-panes.tsx'
import { ShellSettingsLanguage } from './shell-settings-tools.tsx'
import {
  readAccent,
  readAmbientTint,
  readDensity,
  readFont,
  readLayout,
  readSurface,
  readTheme,
  resetAppearance,
} from './theme.ts'

beforeAll(() => {
  if (typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.scrollIntoView !== 'function') {
    HTMLElement.prototype.scrollIntoView = () => {}
  }
  if (typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.hasPointerCapture !== 'function') {
    HTMLElement.prototype.hasPointerCapture = () => false
  }
  if (typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.releasePointerCapture !== 'function') {
    HTMLElement.prototype.releasePointerCapture = () => {}
  }
})

afterEach(async () => {
  cleanup()
  localStorage.clear()
  resetAppearance()
  await setLocalePreference('zh-CN')
})

describe('AppearanceStudioSection', () => {
  test('renders live preview, previews preset on hover, applies preset on click, and resets cleanly', () => {
    localStorage.clear()
    resetAppearance()
    const view = render(<AppearanceStudioSection />)

    const preview = view.getByTestId('settings-studio-preview')
    assert.equal(preview.getAttribute('data-preview-mode'), 'light')
    assert.equal(preview.getAttribute('data-preview-surface'), 'clean')
    assert.equal(view.queryByTestId('settings-appearance-reset'), null)

    // Hovering a preset updates the live mini preview without mutating stored theme yet
    const midnightBtn = view.getByTestId('settings-preset-linear-midnight')
    fireEvent.mouseEnter(midnightBtn)
    assert.equal(preview.getAttribute('data-preview-mode'), 'dark')
    assert.equal(preview.getAttribute('data-preview-surface'), 'slate')
    assert.equal(readTheme(), 'light')

    // Clicking applies the preset and reveals reset button
    fireEvent.click(midnightBtn)
    assert.equal(readTheme(), 'dark')
    assert.equal(readSurface(), 'slate')
    assert.equal(readAccent(), 'blue')
    assert.equal(readAmbientTint(), 'soft')
    assert.ok(view.getByTestId('settings-appearance-reset'))

    // Only default font is supported; no font picker is rendered
    assert.equal(view.queryByTestId('settings-font-grid'), null)

    // Fine-grained controls update individually
    fireEvent.click(view.getByTestId('settings-density-compact'))
    fireEvent.click(view.getByTestId('settings-ambient-tint-vivid'))
    fireEvent.click(view.getByTestId('settings-layout-inspector-left'))
    assert.equal(readFont(), 'sans')
    assert.equal(readDensity(), 'compact')
    assert.equal(readAmbientTint(), 'vivid')
    assert.equal(readLayout(), 'inspector-left')

    // Reset restores defaults
    fireEvent.click(view.getByTestId('settings-appearance-reset'))
    assert.equal(readTheme(), 'light')
    assert.equal(readSurface(), 'clean')
    assert.equal(readFont(), 'sans')
    assert.equal(readDensity(), 'comfortable')
    assert.equal(readAmbientTint(), 'off')
    assert.equal(readLayout(), 'default')
  })

  test('Language settings item sits under Preferences without a standalone Language group, updates locale live, and notifies Electron biuLocale bridge', async () => {
    await setLocalePreference('zh-CN')
    const notified: string[] = []
    const win = window as Window & { biuLocale?: { setLocale?: (locale: string) => void } }
    const prevBridge = win.biuLocale
    win.biuLocale = {
      setLocale: (loc: string) => {
        notified.push(loc)
      },
    }
    try {
      const view = render(
        <div>
          <ShellSettingsNav
            settingsTab="language"
            onSelectTab={() => {}}
            workspaceLocation="device"
            isSuperAdmin={false}
          />
          <ShellSettingsLanguage />
          <AppearanceStudioSection />
        </div>,
      )
      const headings = [...view.container.querySelectorAll('.settings-rail-heading')].map((el) => el.textContent)
      assert.equal(headings.includes('语言'), false)
      assert.ok(headings.includes('偏好设置'))
      const prefGroup = [...view.container.querySelectorAll('.settings-rail-group')].find(
        (el) => el.querySelector('.settings-rail-heading')?.textContent === '偏好设置',
      )
      const prefItems = [...(prefGroup?.querySelectorAll('.settings-nav-btn') ?? [])].map((el) => el.textContent?.trim())
      assert.ok(prefItems.includes('语言'))

      const trigger = view.getByTestId('settings-language-select')
      assert.ok(trigger)
      assert.ok(trigger.textContent?.includes('简体中文'))
      assert.ok(view.container.textContent?.includes('语言'))
      assert.equal(view.container.textContent?.includes('界面语言'), false)

      fireEvent.click(trigger)
      const enOption = await waitFor(() => {
        const el = document.body.querySelector('[data-testid="settings-language-en-US"]') as HTMLElement | null
        assert.ok(el)
        return el
      })
      fireEvent.click(enOption)
      await waitFor(() => {
        assert.equal(getLocale(), 'en-US')
        assert.ok(view.container.textContent?.includes('Language'))
        assert.ok(view.container.textContent?.includes('Clean Studio'))
        const enHeadings = [...view.container.querySelectorAll('.settings-rail-heading')].map((el) => el.textContent)
        assert.equal(enHeadings.includes('Language'), false)
        assert.ok(enHeadings.includes('Preferences'))
        const enPrefGroup = [...view.container.querySelectorAll('.settings-rail-group')].find(
          (el) => el.querySelector('.settings-rail-heading')?.textContent === 'Preferences',
        )
        const enPrefItems = [...(enPrefGroup?.querySelectorAll('.settings-nav-btn') ?? [])].map((el) => el.textContent?.trim())
        assert.ok(enPrefItems.includes('Language'))
      })
      assert.ok(trigger.textContent?.includes('English'))
      assert.equal(notified.includes('en-US'), true)

      fireEvent.click(trigger)
      const sysOption = await waitFor(() => {
        const el = document.body.querySelector('[data-testid="settings-language-system"]') as HTMLElement | null
        assert.ok(el)
        return el
      })
      fireEvent.click(sysOption)
      await waitFor(() => {
        assert.ok(trigger.textContent?.includes('跟随系统') || trigger.textContent?.includes('Follow System'))
      })
      assert.ok(notified.length >= 2)
    } finally {
      win.biuLocale = prevBridge
    }
  })
})
