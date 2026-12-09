import {
  formatDateTimeWithLocale,
  formatNumberWithLocale,
  formatRelativeTimeWithLocale,
  formatRelativeUnitWithLocale,
} from './format.ts'
import {
  ensureNamespaceLoaded,
  getLocale,
  hasMessage,
  registerNamespace,
  t,
} from './store.ts'
import {
  ERRORS_NAMESPACE,
  type Locale,
  type RelativeTimeFormatOptions,
  type TranslateParams,
} from './types.ts'

export {
  DEFAULT_LOCALE,
  DEFAULT_NAMESPACE,
  ERRORS_NAMESPACE,
  LEGACY_SITE_LOCALE_KEY,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
} from './types.ts'

export type {
  FlatMessages,
  Locale,
  LocaleDetectionEnv,
  LocaleListener,
  LocalePreference,
  LocaleStorageAdapter,
  MessageDictionary,
  MessageValue,
  NamespaceLoader,
  NamespaceLoaders,
  NamespaceModule,
  RegisterNamespaceOptions,
  RelativeTimeFormatOptions,
  TranslateFn,
  TranslateOptions,
  TranslateParams,
  TranslateParamValue,
} from './types.ts'

export { flattenMessages, interpolate } from './format.ts'

export {
  createTranslator,
  detectLocale,
  ensureLocaleLoaded,
  ensureNamespaceLoaded,
  getLocale,
  getLocalePreference,
  getStoreVersion,
  hasMessage,
  isNamespaceLoaded,
  normalizeLocale,
  registerMessages,
  registerNamespace,
  registerSyncNamespace,
  resetI18nForTesting,
  setLocalePreference,
  setLocaleStorageAdapter,
  subscribeLocale,
  subscribeStore,
  t,
  tryNormalizeLocale,
} from './store.ts'

/**
 * Register lazy per-locale loaders for the built-in `errors` namespace so error dictionaries
 * split into separate on-demand chunks rather than bloating the entry JS bundle.
 */
export function registerLazyCommonErrors(): void {
  registerNamespace(
    ERRORS_NAMESPACE,
    {
      'zh-CN': () => import('./locales/zh-CN.ts'),
      'en-US': () => import('./locales/en-US.ts'),
    },
    { eager: false },
  )
}

/**
 * Ensure the built-in `errors` namespace is loaded for `locale` (defaults to active locale).
 */
export function ensureCommonErrorsLoaded(locale: Locale = getLocale()): Promise<boolean> {
  registerLazyCommonErrors()
  return ensureNamespaceLoaded(ERRORS_NAMESPACE, locale)
}

/**
 * Translate a machine-readable API error code (e.g. `FORBIDDEN`, `WORKSPACE_NOT_FOUND`)
 * via the `errors` namespace, falling back to `fallback` (or the code itself) when unknown
 * or before the lazy `errors` chunk has resolved.
 */
export function translateErrorCode(
  code: string | undefined | null,
  fallback?: string,
  params?: TranslateParams,
  locale?: Locale,
): string {
  const activeLocale = locale ?? getLocale()
  const normalized = typeof code === 'string' ? code.trim() : ''
  if (normalized) {
    const fullKey = `${ERRORS_NAMESPACE}:${normalized}`
    if (hasMessage(fullKey, { locale: activeLocale })) {
      return t(fullKey, params, { locale: activeLocale })
    }
  }
  if (fallback) return fallback
  if (normalized) return normalized
  if (hasMessage(`${ERRORS_NAMESPACE}:UNKNOWN_ERROR`, { locale: activeLocale })) {
    return t(`${ERRORS_NAMESPACE}:UNKNOWN_ERROR`, params, { locale: activeLocale })
  }
  return activeLocale === 'en-US'
    ? 'An unknown error occurred. Please try again'
    : '发生未知错误，请稍后重试'
}

/**
 * Format a date/timestamp relative to `now` using `Intl.RelativeTimeFormat` and the active locale.
 */
export function formatRelativeTimeIntl(
  value: Date | number | string | null | undefined,
  options?: RelativeTimeFormatOptions,
): string {
  return formatRelativeTimeWithLocale(value, {
    ...options,
    locale: options?.locale ?? getLocale(),
  })
}

/**
 * Format an explicit relative unit (e.g. `(-1, 'day')` -> `'昨天'` / `'yesterday'`) using the active locale.
 */
export function formatRelativeUnitIntl(
  amount: number,
  unit: Intl.RelativeTimeFormatUnit,
  options?: {
    locale?: Locale
    style?: Intl.RelativeTimeFormatStyle
    numeric?: Intl.RelativeTimeFormatNumeric
  },
): string {
  return formatRelativeUnitWithLocale(amount, unit, {
    ...options,
    locale: options?.locale ?? getLocale(),
  })
}

/**
 * Format a date/timestamp using `Intl.DateTimeFormat` and the active locale.
 */
export function formatDateTimeIntl(
  value: Date | number | string | null | undefined,
  options?: Intl.DateTimeFormatOptions,
  locale?: Locale,
): string {
  return formatDateTimeWithLocale(value, options, locale ?? getLocale())
}

/**
 * Format a number using `Intl.NumberFormat` and the active locale.
 */
export function formatNumberIntl(
  value: number,
  options?: Intl.NumberFormatOptions,
  locale?: Locale,
): string {
  return formatNumberWithLocale(value, options, locale ?? getLocale())
}
