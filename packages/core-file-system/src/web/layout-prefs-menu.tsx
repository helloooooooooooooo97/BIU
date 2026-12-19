import type { ComponentType, SVGProps } from 'react'
import { useSyncExternalStore } from 'react'
import {
  ArrowsRightLeftIcon,
  BookmarkIcon,
  BookOpenIcon,
  MoonIcon,
  SunIcon,
} from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import { applyTheme, getThemeVersion, persistTheme, readTheme, subscribeTheme, type ThemeMode } from '@biu/web-app-shell/theme'
import { FS_NAMESPACE } from './locales/index.ts'
import { getPagePrefs, getPageWidthVersion, persistPagePrefs, subscribePageWidth, type PagePrefs } from './page-width.ts'

type Icon = ComponentType<SVGProps<SVGSVGElement>>

const BOOLS: { key: keyof Pick<PagePrefs, 'wide' | 'outlinePin' | 'navPin'>; labelKey: string; testId: string; icon: Icon }[] = [
  { key: 'wide', labelKey: 'layout.prefs.wide', testId: 'fsdb-layout-wide', icon: ArrowsRightLeftIcon },
  { key: 'outlinePin', labelKey: 'layout.prefs.outlinePin', testId: 'fsdb-layout-outline-pin', icon: BookmarkIcon },
  { key: 'navPin', labelKey: 'layout.prefs.navPin', testId: 'fsdb-layout-nav-pin', icon: BookOpenIcon },
]

export function LayoutPrefsMenu({
  prefs,
  testPrefix = 'fsdb-layout',
  className,
  onChange,
}: {
  prefs: PagePrefs
  testPrefix?: string
  className?: string
  onChange?: (patch: Partial<PagePrefs>) => void
}) {
  const t = useT(FS_NAMESPACE)
  const apply = onChange ?? persistPagePrefs
  const pageWidthVersion = useSyncExternalStore(subscribePageWidth, getPageWidthVersion, () => 0)
  const themeVersion = useSyncExternalStore(subscribeTheme, getThemeVersion, () => 0)
  const live = onChange ? prefs : (pageWidthVersion >= 0 ? getPagePrefs() : prefs)
  const theme = themeVersion >= 0 ? readTheme() : 'light'
  const pickTheme = (next: ThemeMode) => {
    applyTheme(next)
    void persistTheme(next).catch(() => {})
  }
  return (
    <div className={className ? `fsdb-tool-flyout fsdb-layout-menu ${className}` : 'fsdb-tool-flyout fsdb-layout-menu'} role="menu" data-testid={`${testPrefix}-menu`}>
      <div className="fsdb-layout-scale" role="group" aria-label={t('layout.prefs.theme')}>
        <span className="fsdb-layout-label">
          {theme === 'dark' ? <MoonIcon aria-hidden /> : <SunIcon aria-hidden />}
          {t('layout.prefs.theme')}
        </span>
        <div className="fsdb-layout-pills">
          <button
            type="button"
            className={`fsdb-layout-opt${theme === 'light' ? ' is-active' : ''}`}
            aria-pressed={theme === 'light'}
            data-testid={`${testPrefix}-theme-light`}
            onClick={() => pickTheme('light')}
          >
            {t('layout.prefs.themeLight')}
          </button>
          <button
            type="button"
            className={`fsdb-layout-opt${theme === 'dark' ? ' is-active' : ''}`}
            aria-pressed={theme === 'dark'}
            data-testid={`${testPrefix}-theme-dark`}
            onClick={() => pickTheme('dark')}
          >
            {t('layout.prefs.themeDark')}
          </button>
        </div>
      </div>
      {BOOLS.map((item) => {
        const on = live[item.key]
        const Icon = item.icon
        return (
          <button
            key={item.key}
            type="button"
            role="menuitemcheckbox"
            className={`fsdb-layout-row fsdb-tool-row${on ? ' is-on' : ''}`}
            aria-checked={on}
            data-testid={item.testId}
            onClick={() => apply({ [item.key]: !on })}
          >
            <span className="fsdb-layout-label">
              <Icon aria-hidden />
              {t(item.labelKey)}
            </span>
            <span className={`fsdb-group-switch${on ? ' is-on' : ''}`} aria-hidden>
              <span className="fsdb-group-switch-thumb" />
            </span>
          </button>
        )
      })}
    </div>
  )
}
