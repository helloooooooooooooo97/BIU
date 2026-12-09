import { useCallback, useEffect, useSyncExternalStore } from 'react'
import {
  ensureNamespaceLoaded,
  getLocale,
  getLocalePreference,
  getStoreVersion,
  isNamespaceLoaded,
  setLocalePreference,
  subscribeStore,
  t,
} from './store.ts'
import {
  DEFAULT_LOCALE,
  type Locale,
  type LocalePreference,
  type TranslateFn,
} from './types.ts'

function getServerLocale(): Locale {
  return DEFAULT_LOCALE
}

function getServerLocalePreference(): LocalePreference {
  return 'system'
}

/**
 * Subscribe to the active resolved locale (`'zh-CN' | 'en-US'`).
 */
export function useLocale(): Locale {
  return useSyncExternalStore(subscribeStore, getLocale, getServerLocale)
}

/**
 * Subscribe to the user's locale preference (`'system' | 'zh-CN' | 'en-US'`).
 */
export function useLocalePreference(): LocalePreference {
  return useSyncExternalStore(subscribeStore, getLocalePreference, getServerLocalePreference)
}

/**
 * Return a namespace-scoped translation function that re-renders automatically when the
 * active locale changes or the namespace finishes loading lazily.
 */
export function useT(namespace?: string): TranslateFn {
  const version = useSyncExternalStore(subscribeStore, getStoreVersion, getStoreVersion)
  const locale = getLocale()

  useEffect(() => {
    if (namespace && !isNamespaceLoaded(namespace, locale)) {
      void ensureNamespaceLoaded(namespace, locale)
    }
  }, [namespace, locale])

  return useCallback<TranslateFn>(
    (key, params, options) => {
      // Tie callback identity and React Compiler memoization to store version.
      void version
      const merged =
        namespace && !options?.ns
          ? { ...options, ns: namespace, locale: options?.locale ?? locale }
          : options?.locale
            ? options
            : { ...options, locale }
      return t(key, params, merged)
    },
    [namespace, locale, version],
  )
}

export interface UseI18nResult {
  locale: Locale
  preference: LocalePreference
  setPreference: (preference: LocalePreference) => Locale
  t: TranslateFn
  ready: boolean
}

/**
 * Combined React hook exposing `{ locale, preference, setPreference, t, ready }`.
 */
export function useI18n(namespace?: string): UseI18nResult {
  const version = useSyncExternalStore(subscribeStore, getStoreVersion, getStoreVersion)
  const locale = getLocale()
  const preference = getLocalePreference()
  const translate = useT(namespace)
  void version
  const ready = namespace ? isNamespaceLoaded(namespace, locale) : true

  return {
    locale,
    preference,
    setPreference: setLocalePreference,
    t: translate,
    ready,
  }
}
