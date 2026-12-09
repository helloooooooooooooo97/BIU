// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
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

    // Fine-grained controls update individually
    fireEvent.click(view.getByTestId('settings-font-mono'))
    fireEvent.click(view.getByTestId('settings-density-compact'))
    fireEvent.click(view.getByTestId('settings-ambient-tint-vivid'))
    fireEvent.click(view.getByTestId('settings-layout-default'))
    assert.equal(readFont(), 'mono')
    assert.equal(readDensity(), 'compact')
    assert.equal(readAmbientTint(), 'vivid')
    assert.equal(readLayout(), 'default')

    // Reset restores defaults
    fireEvent.click(view.getByTestId('settings-appearance-reset'))
    assert.equal(readTheme(), 'light')
    assert.equal(readSurface(), 'clean')
    assert.equal(readFont(), 'sans')
    assert.equal(readDensity(), 'comfortable')
    assert.equal(readAmbientTint(), 'off')
    assert.equal(readLayout(), 'inspector-left')
  })

  test('dedicated Language settings section sits above Preferences, updates locale live, and notifies Electron biuLocale bridge', async () => {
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
      assert.ok(headings.indexOf('语言') >= 0)
      assert.equal(headings.indexOf('语言') + 1, headings.indexOf('偏好设置'))

      assert.ok(view.getByTestId('settings-language-grid'))
      assert.equal(view.getByTestId('settings-language-zh-CN').getAttribute('aria-pressed'), 'true')
      assert.ok(view.container.textContent?.includes('界面语言'))

      fireEvent.click(view.getByTestId('settings-language-en-US'))
      await waitFor(() => {
        assert.equal(getLocale(), 'en-US')
        assert.ok(view.container.textContent?.includes('Language'))
        assert.ok(view.container.textContent?.includes('Clean Studio'))
        const enHeadings = [...view.container.querySelectorAll('.settings-rail-heading')].map((el) => el.textContent)
        assert.equal(enHeadings.indexOf('Language') + 1, enHeadings.indexOf('Preferences'))
      })
      assert.equal(view.getByTestId('settings-language-en-US').getAttribute('aria-pressed'), 'true')
      assert.equal(notified.includes('en-US'), true)

      fireEvent.click(view.getByTestId('settings-language-system'))
      await waitFor(() => {
        assert.equal(view.getByTestId('settings-language-system').getAttribute('aria-pressed'), 'true')
      })
      assert.ok(notified.length >= 2)
    } finally {
      win.biuLocale = prevBridge
    }
  })
})
