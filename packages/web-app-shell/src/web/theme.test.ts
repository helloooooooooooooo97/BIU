import { test } from 'vitest'
import assert from 'node:assert/strict'
import { ensureLocaleLoaded, setLocalePreference } from '@biu/public-i18n'
import './locales/index.ts'
import {
  ACCENT_STORAGE_KEY,
  AMBIENT_TINTS,
  AMBIENT_TINT_STORAGE_KEY,
  APPEARANCE_PRESETS,
  DENSITY_STORAGE_KEY,
  FONT_STORAGE_KEY,
  LAYOUT_STORAGE_KEY,
  SHELL_LAYOUTS,
  SURFACE_STORAGE_KEY,
  THEME_ACCENTS,
  THEME_STORAGE_KEY,
  THEME_SURFACES,
  UI_DENSITIES,
  UI_FONTS,
  activeAppearancePresetId,
  applyAccent,
  applyAmbientTint,
  applyAppearancePreset,
  applyDensity,
  applyFont,
  applyLayout,
  applySurface,
  applyTheme,
  hydrateTheme,
  isDefaultAppearance,
  persistAccent,
  persistTheme,
  readAccent,
  readAmbientTint,
  readDensity,
  readFont,
  readLayout,
  readSurface,
  readTheme,
  resetAppearance,
} from './theme.ts'

test('appearance settings persist only to global localStorage without backend network calls', async () => {
  localStorage.clear()
  sessionStorage.clear()
  document.documentElement.classList.remove('dark', 'light')
  document.documentElement.removeAttribute('data-accent')
  document.documentElement.removeAttribute('data-shell-layout')

  const calls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`)
    return new Response('{}', { status: 200 })
  }) as typeof fetch

  try {
    // Default layout without stored preference is chat-centered ('default')
    assert.equal(readLayout(), 'default')
    assert.equal(document.documentElement.getAttribute('data-shell-layout'), null)

    await persistTheme('dark')
    assert.equal(readTheme(), 'dark')
    assert.equal(document.documentElement.classList.contains('dark'), true)
    assert.equal(localStorage.getItem(THEME_STORAGE_KEY), 'dark')

    await persistAccent('purple')
    assert.equal(readAccent(), 'purple')
    assert.equal(document.documentElement.getAttribute('data-accent'), 'purple')
    assert.equal(localStorage.getItem(ACCENT_STORAGE_KEY), 'purple')

    applyLayout('inspector-left')
    assert.equal(readLayout(), 'inspector-left')
    assert.equal(document.documentElement.getAttribute('data-shell-layout'), 'inspector-left')
    assert.equal(localStorage.getItem(LAYOUT_STORAGE_KEY), 'inspector-left')

    // Even when workspaceId is set, hydrateTheme keeps localStorage values and never hits backend
    localStorage.setItem('biu.workspaceId', 'ws-other')
    assert.equal(await hydrateTheme(), 'dark')
    assert.equal(readAccent(), 'purple')
    assert.equal(readLayout(), 'inspector-left')
    assert.deepEqual(calls, [])

    applyTheme('light')
    applyAccent('blue')
    applyLayout('default')
    assert.equal(document.documentElement.getAttribute('data-shell-layout'), null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('surface, ambient tint, density, font, presets, and reset persist cleanly in global localStorage', async () => {
  localStorage.clear()
  resetAppearance()
  assert.equal(isDefaultAppearance(), true)
  assert.equal(activeAppearancePresetId(), 'studio-light')

  applyAppearancePreset('warm-paper')
  assert.equal(readTheme(), 'light')
  assert.equal(readSurface(), 'paper')
  assert.equal(readAccent(), 'orange')
  assert.equal(readAmbientTint(), 'soft')
  assert.equal(readFont(), 'sans')
  assert.equal(readDensity(), 'spacious')
  assert.equal(activeAppearancePresetId(), 'warm-paper')
  assert.equal(isDefaultAppearance(), false)
  assert.equal(document.documentElement.getAttribute('data-surface'), 'paper')
  assert.equal(document.documentElement.getAttribute('data-ambient-tint'), 'soft')
  assert.equal(document.documentElement.getAttribute('data-font'), null)
  assert.equal(document.documentElement.getAttribute('data-density'), 'spacious')
  assert.equal(localStorage.getItem(SURFACE_STORAGE_KEY), 'paper')
  assert.equal(localStorage.getItem(AMBIENT_TINT_STORAGE_KEY), 'soft')
  assert.equal(localStorage.getItem(FONT_STORAGE_KEY), 'sans')
  assert.equal(localStorage.getItem(DENSITY_STORAGE_KEY), 'spacious')

  // Custom tweak drops preset match cleanly
  applyAmbientTint('vivid')
  assert.equal(readAmbientTint(), 'vivid')
  assert.equal(activeAppearancePresetId(), null)

  // Stale legacy non-sans font preferences always normalize back to default sans
  localStorage.setItem(FONT_STORAGE_KEY, 'serif')
  document.documentElement.setAttribute('data-font', 'serif')
  applySurface('oled')
  applyFont('sans')
  applyDensity('compact')
  assert.equal(await hydrateTheme(), 'light')
  assert.equal(readSurface(), 'oled')
  assert.equal(readFont(), 'sans')
  assert.equal(document.documentElement.getAttribute('data-font'), null)
  assert.equal(readDensity(), 'compact')
  assert.equal(UI_FONTS.length, 1)

  resetAppearance()
  assert.equal(isDefaultAppearance(), true)
  assert.equal(document.documentElement.getAttribute('data-surface'), null)
  assert.equal(document.documentElement.getAttribute('data-ambient-tint'), null)
  assert.equal(document.documentElement.getAttribute('data-font'), null)
  assert.equal(document.documentElement.getAttribute('data-density'), null)
})

test('theme option labels and preset taglines re-translate dynamically on locale switch', async () => {
  try {
    await setLocalePreference('zh-CN')
    assert.equal(SHELL_LAYOUTS[0]?.id, 'default')
    assert.equal(SHELL_LAYOUTS[0]?.label, '会话居中（默认）')
    assert.equal(SHELL_LAYOUTS[1]?.id, 'inspector-left')
    assert.equal(SHELL_LAYOUTS[1]?.label, '工作台居中')
    assert.equal(THEME_ACCENTS[0]?.label, '海蓝')
    assert.equal(THEME_SURFACES[0]?.label, '纯净')
    assert.equal(AMBIENT_TINTS[0]?.label, '关闭')
    assert.equal(UI_DENSITIES[0]?.label, '紧凑')
    assert.equal(UI_FONTS[0]?.label, '无衬线')
    assert.equal(APPEARANCE_PRESETS[0]?.label, '纯净工作室')

    await setLocalePreference('en-US')
    await ensureLocaleLoaded('en-US')
    assert.equal(SHELL_LAYOUTS[0]?.label, 'Chat Center (Default)')
    assert.equal(SHELL_LAYOUTS[1]?.label, 'Workbench Center')
    assert.equal(THEME_ACCENTS[0]?.label, 'Ocean Blue')
    assert.equal(THEME_SURFACES[0]?.label, 'Clean')
    assert.equal(AMBIENT_TINTS[0]?.label, 'Off')
    assert.equal(UI_DENSITIES[0]?.label, 'Compact')
    assert.equal(UI_FONTS[0]?.label, 'Sans')
    assert.equal(APPEARANCE_PRESETS[0]?.label, 'Clean Studio')
  } finally {
    await setLocalePreference('zh-CN')
  }
})
