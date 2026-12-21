import { useState, type MouseEvent } from 'react'
import './appearance-studio.css'
import './locales/index.ts'
import { useT } from '@biu/public-i18n/react'
import { ArrowPathIcon, CheckIcon, MoonIcon, SunIcon } from '@heroicons/react/16/solid'
import {
  AMBIENT_TINTS,
  APPEARANCE_PRESETS,
  SHELL_LAYOUTS,
  THEME_ACCENTS,
  THEME_SURFACES,
  UI_DENSITIES,
  activeAppearancePresetId,
  applyAppearancePreset,
  type AppearancePreset,
} from './theme-catalog.ts'
import {
  applyAccent,
  applyAmbientTint,
  applyDensity,
  applyLayout,
  applySurface,
  applyTheme,
  isDefaultAppearance,
  resetAppearance,
  runAppearanceTransition,
  useThemeSnapshot,
  type AmbientTint,
  type ShellLayoutMode,
  type ThemeAccent,
  type ThemeMode,
  type ThemeSurface,
  type UiDensity,
} from './theme-core.ts'

function clickOrigin(event: MouseEvent<HTMLElement>) {
  return { x: event.clientX, y: event.clientY }
}

const ACCENT_PREVIEW_HEX: Record<ThemeMode, Record<ThemeAccent, string>> = {
  light: {
    blue: '#1a54c4',
    purple: '#4227c9',
    green: '#118a1e',
    orange: '#e15305',
    pink: '#bd0070',
    red: '#bc1123',
  },
  dark: {
    blue: '#308dbf',
    purple: '#5b41f1',
    green: '#41af5f',
    orange: '#e36921',
    pink: '#aa2b78',
    red: '#c3353b',
  },
}

const SURFACE_PREVIEW_PALETTE: Record<
  ThemeMode,
  Record<ThemeSurface, { sidebar: string; canvas: string; border: string; ink: string; subtle: string }>
> = {
  light: {
    clean: { sidebar: '#f9f8f7', canvas: '#ffffff', border: '#eceae6', ink: '#2c2c2b', subtle: '#ececec' },
    paper: { sidebar: '#f3eee4', canvas: '#fbf8f2', border: '#e6dfd1', ink: '#383028', subtle: '#ebe4d6' },
    slate: { sidebar: '#eef2f7', canvas: '#f8fafc', border: '#dde4ee', ink: '#1e293b', subtle: '#e2e8f0' },
    oled: { sidebar: '#f4f4f5', canvas: '#ffffff', border: '#d4d4d8', ink: '#18181b', subtle: '#e4e4e7' },
  },
  dark: {
    clean: { sidebar: '#202020', canvas: '#191919', border: '#323232', ink: '#d4d4d4', subtle: '#2c2c2c' },
    paper: { sidebar: '#24201c', canvas: '#1c1916', border: '#38322c', ink: '#dfd7ce', subtle: '#302a24' },
    slate: { sidebar: '#151c28', canvas: '#0f141d', border: '#263246', ink: '#d5dfee', subtle: '#1f293a' },
    oled: { sidebar: '#111114', canvas: '#09090b', border: '#27272a', ink: '#e4e4e7', subtle: '#1c1c21' },
  },
}

export function AppearanceStudioSection() {
  const t = useT('shell')
  const snap = useThemeSnapshot()
  const theme = snap.mode
  const accent = snap.accent
  const layout = snap.layout
  const surface = snap.surface
  const ambientTint = snap.ambientTint
  const density = snap.density
  const activePresetId = activeAppearancePresetId(snap)
  const isDefault = isDefaultAppearance(snap)
  const [hoveredPreset, setHoveredPreset] = useState<AppearancePreset | null>(null)

  const previewMode: ThemeMode = hoveredPreset?.mode ?? theme
  const previewSurface: ThemeSurface = hoveredPreset?.surface ?? surface
  const previewAccent: ThemeAccent = hoveredPreset?.accent ?? accent
  const previewTint: AmbientTint = hoveredPreset?.ambientTint ?? ambientTint
  const previewDensity: UiDensity = hoveredPreset?.density ?? density
  const previewColumns =
    SHELL_LAYOUTS.find((item) => item.id === layout)?.columns ?? (['sidebar', 'inspector', 'chat'] as const)

  const palette = SURFACE_PREVIEW_PALETTE[previewMode][previewSurface]
  const accentHex = ACCENT_PREVIEW_HEX[previewMode][previewAccent]
  const sidebarBg =
    previewTint === 'off'
      ? palette.sidebar
      : `color-mix(in srgb, ${accentHex} ${previewTint === 'vivid' ? (previewMode === 'dark' ? '18%' : '13%') : previewMode === 'dark' ? '9%' : '6%'}, ${palette.sidebar})`
  const activePreset = hoveredPreset ?? APPEARANCE_PRESETS.find((item) => item.id === activePresetId)
  const activePresetLabel = activePreset
    ? t(activePreset.labelKey, undefined, { fallback: activePreset.label })
    : t('appearance.customConfig')

  const surfaceItem = THEME_SURFACES.find((item) => item.id === previewSurface)
  const surfaceLabel = surfaceItem
    ? t(surfaceItem.labelKey, undefined, { fallback: surfaceItem.label })
    : t('theme.surface.clean.label')
  const tintItem = AMBIENT_TINTS.find((item) => item.id === previewTint)
  const tintLabel = tintItem
    ? t(tintItem.labelKey, undefined, { fallback: tintItem.label })
    : t('theme.ambient.off.label')
  const densityItem = UI_DENSITIES.find((item) => item.id === previewDensity)
  const densityLabel = densityItem
    ? t(densityItem.labelKey, undefined, { fallback: densityItem.label })
    : t('theme.density.comfortable.label')
  const activeAccentItem = THEME_ACCENTS.find((item) => item.id === accent)
  const activeAccentLabel = activeAccentItem
    ? t(activeAccentItem.labelKey, undefined, { fallback: activeAccentItem.label })
    : ''

  const pickTheme = (next: ThemeMode, event: MouseEvent<HTMLButtonElement>) => {
    if (next === theme) return
    runAppearanceTransition(clickOrigin(event), () => applyTheme(next))
  }

  const pickAccent = (next: ThemeAccent) => {
    applyAccent(next)
  }

  const pickSurface = (next: ThemeSurface, event: MouseEvent<HTMLButtonElement>) => {
    if (next === surface) return
    runAppearanceTransition(clickOrigin(event), () => applySurface(next))
  }

  const pickAmbientTint = (next: AmbientTint) => {
    applyAmbientTint(next)
  }

  const pickDensity = (next: UiDensity) => {
    applyDensity(next)
  }

  const pickLayout = (next: ShellLayoutMode) => {
    applyLayout(next)
  }

  return (
    <section className="settings-account settings-studio" data-testid="settings-appearance">
      <header className="settings-account-head settings-studio-head">
        <div className="settings-studio-head-copy">
          <h3 className="settings-account-title">{t('appearance.title')}</h3>
          <p className="settings-muted settings-account-lead">
            {t('appearance.lead')}
          </p>
        </div>
        {!isDefault ? (
          <button
            type="button"
            className="settings-studio-reset"
            data-testid="settings-appearance-reset"
            onClick={(event) => resetAppearance(clickOrigin(event))}
          >
            <ArrowPathIcon className="size-3.5" aria-hidden />
            <span>{t('appearance.resetDefault')}</span>
          </button>
        ) : null}
      </header>

      {/* 简洁三栏工作台预览 */}
      <div
        className={`settings-studio-stage is-density-${previewDensity}`}
        data-testid="settings-studio-preview"
        data-preview-mode={previewMode}
        data-preview-surface={previewSurface}
        style={{
          background: palette.canvas,
          borderColor: palette.border,
          color: palette.ink,
        }}
      >
        <div className="settings-studio-stage-grid" data-layout={layout}>
          {previewColumns.map((col) => {
            if (col === 'sidebar') {
              return (
                <div
                  key={col}
                  className="settings-studio-mini-sidebar"
                  style={{ background: sidebarBg, borderColor: palette.border }}
                >
                  <div className="settings-studio-mini-brand">
                    <span className="settings-studio-mini-dot" style={{ background: accentHex }} />
                    <span className="settings-studio-mini-bar w-9" style={{ background: palette.ink, opacity: 0.45 }} />
                  </div>
                  <div className="settings-studio-mini-nav">
                    <span
                      className="settings-studio-mini-nav-item is-active"
                      style={{
                        background: `color-mix(in srgb, ${accentHex} 14%, transparent)`,
                      }}
                    >
                      <span className="settings-studio-mini-bar w-10" style={{ background: accentHex }} />
                    </span>
                    <span className="settings-studio-mini-nav-item">
                      <span className="settings-studio-mini-bar w-12" style={{ background: palette.ink, opacity: 0.24 }} />
                    </span>
                    <span className="settings-studio-mini-nav-item">
                      <span className="settings-studio-mini-bar w-8" style={{ background: palette.ink, opacity: 0.18 }} />
                    </span>
                  </div>
                </div>
              )
            }
            if (col === 'inspector') {
              return (
                <div
                  key={col}
                  className="settings-studio-mini-workbench"
                  style={{ background: palette.canvas, borderColor: palette.border }}
                >
                  <div className="settings-studio-mini-tabs" style={{ borderColor: palette.border }}>
                    <span
                      className="settings-studio-mini-tab is-active"
                      style={{
                        color: accentHex,
                        borderBottomColor: accentHex,
                      }}
                    >
                      {t('appearance.previewTab.workbench')}
                    </span>
                    <span className="settings-studio-mini-tab" style={{ color: palette.ink, opacity: 0.48 }}>
                      {t('appearance.previewTab.pages')}
                    </span>
                  </div>
                  <div className="settings-studio-mini-doc">
                    <div className="settings-studio-mini-doc-title" style={{ color: palette.ink }}>
                      {t('appearance.previewDocTitle')}
                    </div>
                    <span className="settings-studio-mini-bar w-full" style={{ background: palette.subtle }} />
                    <span className="settings-studio-mini-bar w-3/4" style={{ background: palette.subtle }} />
                    <div className="settings-studio-mini-cards">
                      <span
                        className="settings-studio-mini-card"
                        style={{ borderColor: palette.border, background: palette.sidebar }}
                      />
                      <span
                        className="settings-studio-mini-card"
                        style={{
                          borderColor: `color-mix(in srgb, ${accentHex} 30%, ${palette.border})`,
                          background: `color-mix(in srgb, ${accentHex} 7%, ${palette.canvas})`,
                        }}
                      />
                    </div>
                  </div>
                </div>
              )
            }
            return (
              <div
                key={col}
                className="settings-studio-mini-chat"
                style={{ background: palette.canvas, borderColor: palette.border }}
              >
                <div className="settings-studio-mini-bubbles">
                  <span className="settings-studio-mini-bubble is-user" style={{ background: palette.subtle }} />
                  <span
                    className="settings-studio-mini-bubble is-ai"
                    style={{ background: `color-mix(in srgb, ${accentHex} 12%, ${palette.sidebar})` }}
                  />
                </div>
                <div className="settings-studio-mini-input" style={{ borderColor: palette.border, background: palette.sidebar }}>
                  <span className="settings-studio-mini-send" style={{ background: accentHex }} />
                </div>
              </div>
            )
          })}
        </div>
        <div className="settings-studio-stage-meta" style={{ borderColor: palette.border, background: sidebarBg }}>
          <span className="settings-studio-stage-badge">
            <span className="settings-studio-stage-dot" style={{ background: accentHex }} aria-hidden />
            <span className="settings-studio-stage-name">{activePresetLabel}</span>
            {hoveredPreset ? <span className="settings-studio-hover-tag">{t('appearance.previewing')}</span> : null}
          </span>
          <span className="settings-studio-stage-specs" style={{ opacity: 0.68 }}>
            {t('appearance.previewMeta', {
              mode: previewMode === 'dark' ? t('appearance.previewMode.dark') : t('appearance.previewMode.light'),
              surface: surfaceLabel,
              tint: tintLabel,
              density: densityLabel,
            })}
          </span>
        </div>
      </div>

      {/* 1. 主题预设 */}
      <div className="settings-account-row is-stacked">
        <div className="settings-account-copy">
          <p className="settings-account-label">{t('appearance.preset.label')}</p>
          <p className="settings-muted settings-account-hint">{t('appearance.preset.hint')}</p>
        </div>
        <div className="settings-preset-grid" role="group" aria-label={t('appearance.preset.ariaLabel')} data-testid="settings-preset-grid">
          {APPEARANCE_PRESETS.map((preset) => {
            const on = activePresetId === preset.id
            return (
              <button
                key={preset.id}
                type="button"
                className={`settings-preset-card${on ? ' is-on' : ''}`}
                aria-pressed={on}
                data-testid={`settings-preset-${preset.id}`}
                onMouseEnter={() => setHoveredPreset(preset)}
                onMouseLeave={() => setHoveredPreset((cur) => (cur?.id === preset.id ? null : cur))}
                onFocus={() => setHoveredPreset(preset)}
                onBlur={() => setHoveredPreset((cur) => (cur?.id === preset.id ? null : cur))}
                onClick={(event) => applyAppearancePreset(preset.id, clickOrigin(event))}
              >
                <span
                  className="settings-preset-swatch"
                  style={{ background: preset.preview.canvas }}
                  aria-hidden
                >
                  <span className="settings-preset-swatch-side" style={{ background: preset.preview.sidebar }}>
                    <span className="settings-preset-swatch-dot" style={{ background: preset.preview.accent }} />
                  </span>
                  <span className="settings-preset-swatch-body">
                    <span className="settings-preset-swatch-pill" style={{ background: preset.preview.accent }} />
                    <span className="settings-preset-swatch-line" style={{ background: preset.preview.ink }} />
                  </span>
                  {on ? (
                    <span className="settings-preset-check" style={{ background: preset.preview.accent }}>
                      <CheckIcon className="size-2.5" />
                    </span>
                  ) : null}
                </span>
                <span className="settings-preset-copy">
                  <span className="settings-preset-name">{t(preset.labelKey, undefined, { fallback: preset.label })}</span>
                  <span className="settings-preset-tagline">{t(preset.taglineKey, undefined, { fallback: preset.tagline })}</span>
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* 2. 细调外观：显示模式 / 表面材质 / 强调色 / 侧栏氛围 / 界面密度 */}
      <div className="settings-account-row is-stacked">
        <div className="settings-account-copy">
          <p className="settings-account-label">{t('appearance.customize.label')}</p>
          <p className="settings-muted settings-account-hint">{t('appearance.customize.hint')}</p>
        </div>
        <div className="settings-studio-controls">
          <div className="settings-studio-control-row">
            <span className="settings-studio-control-label">{t('appearance.mode.label')}</span>
            <div className="settings-segment" role="group" aria-label={t('appearance.mode.label')}>
              <button
                type="button"
                className={`settings-segment-btn settings-mode-btn${theme === 'light' ? ' is-on' : ''}`}
                aria-pressed={theme === 'light'}
                data-testid="settings-theme-light"
                onClick={(event) => pickTheme('light', event)}
              >
                <SunIcon className="size-3.5" aria-hidden />
                <span>{t('appearance.mode.light')}</span>
              </button>
              <button
                type="button"
                className={`settings-segment-btn settings-mode-btn${theme === 'dark' ? ' is-on' : ''}`}
                aria-pressed={theme === 'dark'}
                data-testid="settings-theme-dark"
                onClick={(event) => pickTheme('dark', event)}
              >
                <MoonIcon className="size-3.5" aria-hidden />
                <span>{t('appearance.mode.dark')}</span>
              </button>
            </div>
          </div>

          <div className="settings-studio-control-row">
            <span className="settings-studio-control-label">{t('appearance.surface.label')}</span>
            <div className="settings-surface-grid" role="group" aria-label={t('appearance.surface.ariaLabel')} data-testid="settings-surface-grid">
              {THEME_SURFACES.map((item) => {
                const swatch = theme === 'dark' ? item.darkSwatch : item.lightSwatch
                const on = surface === item.id
                const label = t(item.labelKey, undefined, { fallback: item.label })
                const hint = t(item.hintKey, undefined, { fallback: item.hint })
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`settings-surface-chip${on ? ' is-on' : ''}`}
                    aria-pressed={on}
                    data-testid={`settings-surface-${item.id}`}
                    title={`${label} · ${hint}`}
                    onClick={(event) => pickSurface(item.id, event)}
                  >
                    <span
                      className="settings-surface-swatch"
                      style={{ background: `linear-gradient(135deg, ${swatch[0]} 50%, ${swatch[1]} 50%)` }}
                      aria-hidden
                    />
                    <span className="settings-surface-name">{label}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="settings-studio-control-row">
            <span className="settings-studio-control-label">{t('appearance.accent.label')}</span>
            <div className="settings-accent-swatches" role="group" aria-label={t('appearance.accent.ariaLabel')} data-testid="settings-accent-grid">
              {THEME_ACCENTS.map((item) => {
                const label = t(item.labelKey, undefined, { fallback: item.label })
                const on = accent === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`settings-accent-swatch${on ? ' is-on' : ''}`}
                    aria-label={label}
                    aria-pressed={on}
                    title={label}
                    data-testid={`settings-accent-${item.id}`}
                    style={{ background: item.colorVar }}
                    onClick={() => pickAccent(item.id)}
                  >
                    {on ? <CheckIcon className="size-3" aria-hidden /> : null}
                  </button>
                )
              })}
              <span className="settings-accent-active-name">{activeAccentLabel}</span>
            </div>
          </div>

          <div className="settings-studio-control-row">
            <span className="settings-studio-control-label">{t('appearance.ambient.label')}</span>
            <div className="settings-segment" role="group" aria-label={t('appearance.ambient.label')} data-testid="settings-ambient-tint-grid">
              {AMBIENT_TINTS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`settings-segment-btn${ambientTint === item.id ? ' is-on' : ''}`}
                  aria-pressed={ambientTint === item.id}
                  data-testid={`settings-ambient-tint-${item.id}`}
                  title={t(item.hintKey, undefined, { fallback: item.hint })}
                  onClick={() => pickAmbientTint(item.id)}
                >
                  {t(item.labelKey, undefined, { fallback: item.label })}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-studio-control-row">
            <span className="settings-studio-control-label">{t('appearance.density.label')}</span>
            <div className="settings-segment" role="group" aria-label={t('appearance.density.label')} data-testid="settings-density-grid">
              {UI_DENSITIES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`settings-segment-btn${density === item.id ? ' is-on' : ''}`}
                  aria-pressed={density === item.id}
                  data-testid={`settings-density-${item.id}`}
                  title={t(item.hintKey, undefined, { fallback: item.hint })}
                  onClick={() => pickDensity(item.id)}
                >
                  {t(item.labelKey, undefined, { fallback: item.label })}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* 3. 三栏布局 */}
      <div className="settings-account-row is-stacked">
        <div className="settings-account-copy">
          <p className="settings-account-label">{t('appearance.layout.label')}</p>
          <p className="settings-muted settings-account-hint">{t('appearance.layout.hint')}</p>
        </div>
        <div className="settings-layout-grid" role="group" aria-label={t('appearance.layout.label')} data-testid="settings-layout-grid">
          {SHELL_LAYOUTS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`settings-layout-card${layout === item.id ? ' is-on' : ''}`}
              aria-pressed={layout === item.id}
              data-testid={`settings-layout-${item.id}`}
              onClick={() => pickLayout(item.id)}
            >
              <span className="settings-layout-preview" aria-hidden>
                {item.columns.map((col) => (
                  <span key={col} className={`settings-layout-pane is-${col}`} />
                ))}
              </span>
              <span className="settings-layout-name">{t(item.labelKey, undefined, { fallback: item.label })}</span>
              <span className="settings-layout-hint">{t(item.hintKey, undefined, { fallback: item.hint })}</span>
            </button>
          ))}
        </div>
      </div>
    </section>
  )
}
