import { afterEach, describe, expect, it } from 'vitest'
import {
  LOCALE_STORAGE_KEY,
  getLocale,
  resetI18nForTesting,
  setLocalePreference,
} from '@biu/public-i18n'
import {
  SITE_LOCALE_KEY,
  fromBiuLocale,
  readSiteLocale,
  saveSiteLocale,
  toBiuLocale,
} from './locale.tsx'

afterEach(() => {
  localStorage.clear()
  document.documentElement.lang = ''
  resetI18nForTesting()
})

describe('web-marketing-site locale sync', () => {
  it('defaults to en when storage is empty', () => {
    expect(readSiteLocale()).toBe('en')
    expect(toBiuLocale('zh')).toBe('zh-CN')
    expect(toBiuLocale('en')).toBe('en-US')
    expect(fromBiuLocale('zh-CN')).toBe('zh')
    expect(fromBiuLocale('en-US')).toBe('en')
  })

  it('syncs saveSiteLocale -> biu.locale and @biu/public-i18n store', () => {
    saveSiteLocale('zh')
    expect(localStorage.getItem(SITE_LOCALE_KEY)).toBe('zh')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN')
    expect(getLocale()).toBe('zh-CN')
    expect(readSiteLocale()).toBe('zh')

    saveSiteLocale('en')
    expect(localStorage.getItem(SITE_LOCALE_KEY)).toBe('en')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en-US')
    expect(getLocale()).toBe('en-US')
    expect(readSiteLocale()).toBe('en')
  })

  it('reads from biu.locale when biu.site.locale is absent and stays synced with setLocalePreference', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN')
    expect(readSiteLocale()).toBe('zh')

    setLocalePreference('en-US')
    expect(localStorage.getItem(SITE_LOCALE_KEY)).toBe('en')
    expect(readSiteLocale()).toBe('en')

    setLocalePreference('zh-CN')
    expect(localStorage.getItem(SITE_LOCALE_KEY)).toBe('zh')
    expect(readSiteLocale()).toBe('zh')

    // system preference preserves marketing site default 'en'
    setLocalePreference('system')
    expect(localStorage.getItem(SITE_LOCALE_KEY)).toBeNull()
    expect(readSiteLocale()).toBe('en')
  })
})
