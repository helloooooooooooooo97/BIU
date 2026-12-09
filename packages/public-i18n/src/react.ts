import { useEffect, useSyncExternalStore } from 'react'
import {
  ensureNamespaceLoaded,
  getLocale,
  getLocalePreference,
  getNamespaceReadySnapshot,
  getServerTranslatorSnapshot,
  getTranslatorSnapshot,
  isNamespaceLoaded,
  setLocalePreference,
  subscribeStore,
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

function getServerReady(): boolean {
  return true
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
 *
 * All reactive reads flow directly through `useSyncExternalStore` so React 19 Compiler
 * memoization always sees a fresh translator reference whenever the store version ticks.
 */
export function useT(namespace?: string): TranslateFn {
  const locale = useSyncExternalStore(subscribeStore, getLocale, getServerLocale)
  const translate = useSyncExternalStore(
    subscribeStore,
    () => getTranslatorSnapshot(namespace),
    () => getServerTranslatorSnapshot(namespace),
  )

  useEffect(() => {
    if (namespace && !isNamespaceLoaded(namespace, locale)) {
      void ensureNamespaceLoaded(namespace, locale)
    }
  }, [namespace, locale])

  return translate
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
  const locale = useSyncExternalStore(subscribeStore, getLocale, getServerLocale)
  const preference = useSyncExternalStore(subscribeStore, getLocalePreference, getServerLocalePreference)
  const translate = useT(namespace)
  const ready = useSyncExternalStore(
    subscribeStore,
    () => getNamespaceReadySnapshot(namespace),
    getServerReady,
  )

  return {
    locale,
    preference,
    setPreference: setLocalePreference,
    t: translate,
    ready,
  }
}
