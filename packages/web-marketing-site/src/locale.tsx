import { createContext, useContext } from 'react'
import {
  LOCALE_STORAGE_KEY,
  setLocalePreference,
  tryNormalizeLocale,
  type Locale,
} from '@biu/public-i18n'

export type SiteLocale = 'en' | 'zh'

export const SITE_LOCALE_KEY = 'biu.site.locale'

export type SiteLocaleValue = {
  locale: SiteLocale
  setLocale: (locale: SiteLocale) => void
  toggleLocale: () => void
}

export const SiteLocaleContext = createContext<SiteLocaleValue>({
  locale: 'en',
  setLocale: () => {},
  toggleLocale: () => {},
})

export function toBiuLocale(locale: SiteLocale): Locale {
  return locale === 'zh' ? 'zh-CN' : 'en-US'
}

export function fromBiuLocale(locale: Locale): SiteLocale {
  return locale === 'zh-CN' ? 'zh' : 'en'
}

export function readSiteLocale(): SiteLocale {
  if (typeof window === 'undefined') return 'en'
  try {
    const siteRaw = window.localStorage.getItem(SITE_LOCALE_KEY)
    if (siteRaw === 'zh' || siteRaw === 'en') return siteRaw
    const appRaw = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (appRaw && appRaw !== 'system') {
      const normalized = tryNormalizeLocale(appRaw)
      if (normalized) return fromBiuLocale(normalized)
    }
    return 'en'
  } catch {
    return 'en'
  }
}

export function saveSiteLocale(locale: SiteLocale) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(SITE_LOCALE_KEY, locale)
  } catch {
    // Private browsing may make localStorage unavailable.
  }
  try {
    setLocalePreference(toBiuLocale(locale))
  } catch {
    // Ignore storage sync errors in restricted environments.
  }
}

export function useSiteLocale(): SiteLocaleValue {
  return useContext(SiteLocaleContext)
}
