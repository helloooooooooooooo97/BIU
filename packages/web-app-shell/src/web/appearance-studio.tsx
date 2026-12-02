import { useState, useSyncExternalStore, type MouseEvent } from 'react'
import './appearance-studio.css'
import { ArrowPathIcon, CheckIcon, SparklesIcon } from '@heroicons/react/16/solid'
import {
  AMBIENT_TINTS,
  APPEARANCE_PRESETS,
  SHELL_LAYOUTS,
  THEME_ACCENTS,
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
  getThemeVersion,
  isDefaultAppearance,
  readAccent,
  readAmbientTint,
  readDensity,
  readFont,
  readLayout,
  readSurface,
  readTheme,
  resetAppearance,
  runAppearanceTransition,
  subscribeTheme,
  type AmbientTint,
  type AppearancePreset,
  type ShellLayoutMode,
  type ThemeAccent,
  type ThemeMode,
  type ThemeSurface,
  type UiDensity,
  type UiFont,
} from './theme.ts'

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
  const themeVersion = useSyncExternalStore(subscribeTheme, getThemeVersion, () => 0)
  const theme = themeVersion >= 0 ? readTheme() : 'light'
  const accent = themeVersion >= 0 ? readAccent() : 'graphite'
  const layout = themeVersion >= 0 ? readLayout() : 'inspector-left'
  const surface = themeVersion >= 0 ? readSurface() : 'clean'
  const ambientTint = themeVersion >= 0 ? readAmbientTint() : 'off'
  const density = themeVersion >= 0 ? readDensity() : 'comfortable'
  const font = themeVersion >= 0 ? readFont() : 'sans'
  const activePresetId = themeVersion >= 0 ? activeAppearancePresetId() : null
  const isDefault = themeVersion >= 0 ? isDefaultAppearance() : true
  const [hoveredPreset, setHoveredPreset] = useState<AppearancePreset | null>(null)

  const previewMode: ThemeMode = hoveredPreset?.mode ?? theme
  const previewSurface: ThemeSurface = hoveredPreset?.surface ?? surface
  const previewAccent: ThemeAccent = hoveredPreset?.accent ?? accent
  const previewTint: AmbientTint = hoveredPreset?.ambientTint ?? ambientTint
  const previewFont: UiFont = hoveredPreset?.font ?? font
  const previewDensity: UiDensity = hoveredPreset?.density ?? density
  const previewColumns =
    SHELL_LAYOUTS.find((item) => item.id === layout)?.columns ?? (['sidebar', 'inspector', 'chat'] as const)

  const palette = SURFACE_PREVIEW_PALETTE[previewMode][previewSurface]
  const accentHex = ACCENT_PREVIEW_HEX[previewMode][previewAccent]
  const sidebarBg =
    previewTint === 'off'
      ? palette.sidebar
      : `color-mix(in srgb, ${accentHex} ${previewTint === 'vivid' ? (previewMode === 'dark' ? '18%' : '13%') : previewMode === 'dark' ? '9%' : '6%'}, ${palette.sidebar})`
  const activePresetLabel =
    hoveredPreset?.label ??
    APPEARANCE_PRESETS.find((item) => item.id === activePresetId)?.label ??
    '自定义配置'

  const surfaceLabel = THEME_SURFACES.find((item) => item.id === previewSurface)?.label ?? '纯净'
  const tintLabel = AMBIENT_TINTS.find((item) => item.id === previewTint)?.label ?? '关闭'
  const densityLabel = UI_DENSITIES.find((item) => item.id === previewDensity)?.label ?? '舒适'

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

  const pickFont = (next: UiFont) => {
    applyFont(next)
  }

  const pickLayout = (next: ShellLayoutMode) => {
    applyLayout(next)
  }

  return (
    <section className="settings-account settings-studio" data-testid="settings-appearance">
      <header className="settings-account-head settings-studio-head">
        <div>
          <h3 className="settings-account-title">工作台样式</h3>
          <p className="settings-muted settings-account-lead">
            实时定制主题预设、表面质感、氛围着色、排版密度与三栏布局。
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
            <span>恢复默认</span>
          </button>
        ) : null}
      </header>

      {/* 实时交互式迷你三栏工作台预览 */}
      <div
        className={`settings-studio-stage is-density-${previewDensity} is-font-${previewFont}`}
        data-testid="settings-studio-preview"
        data-preview-mode={previewMode}
        data-preview-surface={previewSurface}
        style={{
          background: palette.canvas,
          borderColor: palette.border,
          color: palette.ink,
        }}
      >
        <div
          className="settings-studio-stage-glow"
          aria-hidden
          style={{
            opacity: previewTint === 'vivid' ? 0.22 : previewTint === 'soft' ? 0.1 : 0,
            background: `radial-gradient(circle at 18% 0%, ${accentHex}, transparent 68%)`,
          }}
        />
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
                    <span className="settings-studio-mini-bar w-12" style={{ background: palette.ink, opacity: 0.55 }} />
                  </div>
                  <div className="settings-studio-mini-nav">
                    <span
                      className="settings-studio-mini-nav-item is-active"
                      style={{
                        background: `color-mix(in srgb, ${accentHex} 16%, transparent)`,
                        color: accentHex,
                      }}
                    >
                      <span className="settings-studio-mini-bar w-10" style={{ background: accentHex }} />
                    </span>
                    <span className="settings-studio-mini-nav-item">
                      <span className="settings-studio-mini-bar w-14" style={{ background: palette.ink, opacity: 0.28 }} />
                    </span>
                    <span className="settings-studio-mini-nav-item">
                      <span className="settings-studio-mini-bar w-9" style={{ background: palette.ink, opacity: 0.22 }} />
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
                        background: `color-mix(in srgb, ${accentHex} 14%, transparent)`,
                        color: accentHex,
                      }}
                    >
                      工作台
                    </span>
                    <span className="settings-studio-mini-tab" style={{ color: palette.ink, opacity: 0.45 }}>
                      页面
                    </span>
                  </div>
                  <div className="settings-studio-mini-doc">
                    <div className="settings-studio-mini-doc-title" style={{ color: palette.ink }}>
                      BIU 工作台预览
                    </div>
                    <span className="settings-studio-mini-bar w-full" style={{ background: palette.subtle }} />
                    <span className="settings-studio-mini-bar w-4/5" style={{ background: palette.subtle }} />
                    <div className="settings-studio-mini-cards">
                      <span className="settings-studio-mini-card" style={{ borderColor: palette.border, background: palette.sidebar }} />
                      <span
                        className="settings-studio-mini-card"
                        style={{
                          borderColor: `color-mix(in srgb, ${accentHex} 35%, ${palette.border})`,
                          background: `color-mix(in srgb, ${accentHex} 9%, ${palette.canvas})`,
                        }}
                      />
                    </div>
                  </div>
                  <span className="settings-studio-mini-mascot" style={{ background: accentHex }} aria-hidden />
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
                    style={{ background: `color-mix(in srgb, ${accentHex} 14%, ${palette.sidebar})` }}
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
            <SparklesIcon className="size-3" style={{ color: accentHex }} aria-hidden />
            <strong>{activePresetLabel}</strong>
            {hoveredPreset ? <em className="settings-studio-hover-tag">预览中</em> : null}
          </span>
          <span className="settings-studio-stage-specs" style={{ opacity: 0.72 }}>
            {previewMode === 'dark' ? '夜间' : '日间'} · {surfaceLabel} · 氛围{tintLabel} · {densityLabel}
          </span>
        </div>
      </div>

      {/* 1. 设计师主题预设 */}
      <div className="settings-account-row is-stacked">
        <div className="settings-account-copy">
          <p className="settings-account-label">主题预设</p>
          <p className="settings-muted settings-account-hint">悬停即可在上方预览，点击一键切换整套配色与质感。</p>
        </div>
        <div className="settings-preset-grid" role="group" aria-label="主题预设" data-testid="settings-preset-grid">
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
                <span className="settings-preset-name">{preset.label}</span>
                <span className="settings-preset-tagline">{preset.tagline}</span>
              </button>
            )
          })}
        </div>
      </div>

      {/* 2. 日间/夜间模式 + 表面材质 */}
      <div className="settings-account-row is-stacked">
        <div className="settings-account-copy">
          <p className="settings-account-label">日间与夜间模式</p>
          <p className="settings-muted settings-account-hint">切换浅色或深色基调，并可搭配不同表面材质。</p>
        </div>
        <div className="settings-theme-grid">
          <button
            type="button"
            className={`settings-theme-card${theme === 'light' ? ' is-on' : ''}`}
            data-theme-card="light"
            aria-pressed={theme === 'light'}
            data-testid="settings-theme-light"
            onClick={(event) => pickTheme('light', event)}
          >
            <span className="settings-theme-preview is-light" aria-hidden />
            日间模式
          </button>
          <button
            type="button"
            className={`settings-theme-card${theme === 'dark' ? ' is-on' : ''}`}
            data-theme-card="dark"
            aria-pressed={theme === 'dark'}
            data-testid="settings-theme-dark"
            onClick={(event) => pickTheme('dark', event)}
          >
            <span className="settings-theme-preview is-dark" aria-hidden />
            夜间模式
          </button>
        </div>
        <div className="settings-surface-grid" role="group" aria-label="表面材质" data-testid="settings-surface-grid">
          {THEME_SURFACES.map((item) => {
            const swatch = theme === 'dark' ? item.darkSwatch : item.lightSwatch
            const on = surface === item.id
            return (
              <button
                key={item.id}
                type="button"
                className={`settings-surface-chip${on ? ' is-on' : ''}`}
                aria-pressed={on}
                data-testid={`settings-surface-${item.id}`}
                onClick={(event) => pickSurface(item.id, event)}
              >
                <span
                  className="settings-surface-swatch"
                  style={{ background: `linear-gradient(135deg, ${swatch[0]} 50%, ${swatch[1]} 50%)` }}
                  aria-hidden
                />
                <span className="settings-surface-copy">
                  <span className="settings-surface-name">{item.label}</span>
                  <span className="settings-surface-hint">{item.hint}</span>
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* 3. 主题强调色 + 侧栏氛围着色 */}
      <div className="settings-account-row is-stacked">
        <div className="settings-account-copy">
          <p className="settings-account-label">主题色与侧栏氛围</p>
          <p className="settings-muted settings-account-hint">
            强调色应用于按钮、选中态与高亮；氛围着色会柔和渲染侧栏与顶栏，正文始终保持纯净高对比。
          </p>
        </div>
        <div className="settings-accent-grid" role="group" aria-label="主题色" data-testid="settings-accent-grid">
          {THEME_ACCENTS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`settings-accent-chip${accent === item.id ? ' is-on' : ''}`}
              aria-pressed={accent === item.id}
              data-testid={`settings-accent-${item.id}`}
              onClick={() => pickAccent(item.id)}
            >
              <span className="settings-accent-dot" style={{ background: item.colorVar }} aria-hidden />
              <span>{item.label}</span>
            </button>
          ))}
        </div>
        <div className="settings-segment-row">
          <span className="settings-segment-label">侧栏氛围着色</span>
          <div className="settings-segment" role="group" aria-label="侧栏氛围着色" data-testid="settings-ambient-tint-grid">
            {AMBIENT_TINTS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`settings-segment-btn${ambientTint === item.id ? ' is-on' : ''}`}
                aria-pressed={ambientTint === item.id}
                data-testid={`settings-ambient-tint-${item.id}`}
                title={item.hint}
                onClick={() => pickAmbientTint(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 4. 字体风格与界面密度 */}
      <div className="settings-account-row is-stacked">
        <div className="settings-account-copy">
          <p className="settings-account-label">排版与界面密度</p>
          <p className="settings-muted settings-account-hint">自由切换界面字体气质与信息排布紧凑度。</p>
        </div>
        <div className="settings-font-grid" role="group" aria-label="字体风格" data-testid="settings-font-grid">
          {UI_FONTS.map((item) => {
            const on = font === item.id
            return (
              <button
                key={item.id}
                type="button"
                className={`settings-font-card is-font-${item.id}${on ? ' is-on' : ''}`}
                aria-pressed={on}
                data-testid={`settings-font-${item.id}`}
                onClick={() => pickFont(item.id)}
              >
                <span className="settings-font-sample" aria-hidden>{item.sample}</span>
                <span className="settings-font-name">{item.label}</span>
                <span className="settings-font-hint">{item.hint}</span>
              </button>
            )
          })}
        </div>
        <div className="settings-segment-row">
          <span className="settings-segment-label">信息密度</span>
          <div className="settings-segment" role="group" aria-label="信息密度" data-testid="settings-density-grid">
            {UI_DENSITIES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`settings-segment-btn${density === item.id ? ' is-on' : ''}`}
                aria-pressed={density === item.id}
                data-testid={`settings-density-${item.id}`}
                title={item.hint}
                onClick={() => pickDensity(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 5. 界面布局 */}
      <div className="settings-account-row is-stacked">
        <div className="settings-account-copy">
          <p className="settings-account-label">界面布局</p>
          <p className="settings-muted settings-account-hint">切换会话与工作台的左右排布。</p>
        </div>
        <div className="settings-layout-grid" role="group" aria-label="界面布局" data-testid="settings-layout-grid">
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
              <span className="settings-layout-name">{item.label}</span>
              <span className="settings-layout-hint">{item.hint}</span>
            </button>
          ))}
        </div>
      </div>
    </section>
  )
}
