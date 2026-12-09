import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { registerCommonErrors } from './errors.ts'
import {
  ensureLocaleLoaded,
  registerMessages,
  registerNamespace,
  registerSyncNamespace,
  resetI18nForTesting,
  setLocalePreference,
} from './index.ts'
import { useI18n, useLocale, useLocalePreference, useT } from './react.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
  document.documentElement.lang = ''
  resetI18nForTesting({ clearMessages: true })
  registerCommonErrors()
})

function DemoWidget() {
  const locale = useLocale()
  const pref = useLocalePreference()
  const t = useT('demo')
  return (
    <div>
      <span data-testid="locale">{locale}</span>
      <span data-testid="pref">{pref}</span>
      <span data-testid="greeting">{t('greeting', { name: 'Biu' })}</span>
    </div>
  )
}

function LazyWidget() {
  const { locale, ready, t, setPreference } = useI18n('lazyPanel')
  return (
    <div>
      <span data-testid="lazy-locale">{locale}</span>
      <span data-testid="lazy-ready">{String(ready)}</span>
      <span data-testid="lazy-title">{t('title', undefined, { fallback: 'Loading...' })}</span>
      <button type="button" onClick={() => setPreference('en-US')}>
        to-en
      </button>
    </div>
  )
}

describe('@biu/public-i18n/react hooks', () => {
  it('re-renders useLocale, useLocalePreference, and useT when locale changes and updates document.documentElement.lang', () => {
    registerSyncNamespace('demo', {
      'zh-CN': { greeting: '你好，{name}' },
      'en-US': { greeting: 'Hello, {name}' },
    })

    render(<DemoWidget />)
    expect(screen.getByTestId('locale').textContent).toBe('zh-CN')
    expect(screen.getByTestId('pref').textContent).toBe('system')
    expect(screen.getByTestId('greeting').textContent).toBe('你好，Biu')

    act(() => {
      setLocalePreference('en-US')
    })

    expect(screen.getByTestId('locale').textContent).toBe('en-US')
    expect(screen.getByTestId('pref').textContent).toBe('en-US')
    expect(screen.getByTestId('greeting').textContent).toBe('Hello, Biu')
    expect(document.documentElement.lang).toBe('en-US')
  })

  it('loads lazy namespaces automatically inside useI18n and updates ready state', async () => {
    registerNamespace('lazyPanel', {
      'zh-CN': async () => ({ title: '面板标题' }),
      'en-US': async () => ({ title: 'Panel Title' }),
    })

    render(<LazyWidget />)
    expect(await screen.findByText('面板标题')).toBeTruthy()
    expect(screen.getByTestId('lazy-ready').textContent).toBe('true')

    act(() => {
      screen.getByRole('button', { name: 'to-en' }).click()
    })
    await act(async () => {
      await ensureLocaleLoaded('en-US')
    })

    expect(await screen.findByText('Panel Title')).toBeTruthy()
    expect(screen.getByTestId('lazy-locale').textContent).toBe('en-US')
    expect(document.documentElement.lang).toBe('en-US')
  })

  it('re-renders useT-only component on sync zh-CN -> lazy en-US switch and auto-loads en-US on late registration', async () => {
    registerMessages('syncZhLazyEn', 'zh-CN', { search: '搜索', settings: '设置' })
    registerNamespace('syncZhLazyEn', {
      'en-US': async () => ({ default: { search: 'Search', settings: 'Settings' } }),
    })

    function SidebarOnlyUseT() {
      const t = useT('syncZhLazyEn')
      return (
        <div>
          <span data-testid="s-search">{t('search')}</span>
          <span data-testid="s-settings">{t('settings')}</span>
        </div>
      )
    }

    render(<SidebarOnlyUseT />)
    expect(screen.getByTestId('s-search').textContent).toBe('搜索')
    expect(screen.getByTestId('s-settings').textContent).toBe('设置')

    act(() => {
      setLocalePreference('en-US')
    })

    expect(await screen.findByText('Search')).toBeTruthy()
    expect(await screen.findByText('Settings')).toBeTruthy()

    // Late plugin registration after locale is already en-US auto-loads en-US
    registerMessages('latePlugin', 'zh-CN', { heading: '延迟插件' })
    registerNamespace('latePlugin', {
      'en-US': async () => ({ default: { heading: 'Late Plugin' } }),
    })

    function LatePluginWidget() {
      const t = useT('latePlugin')
      return <span data-testid="late-heading">{t('heading')}</span>
    }

    render(<LatePluginWidget />)
    expect(await screen.findByText('Late Plugin')).toBeTruthy()
  })
})
