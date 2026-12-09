export const SUPPORTED_LOCALES = ['zh-CN', 'en-US'] as const

export type Locale = (typeof SUPPORTED_LOCALES)[number]

export type LocalePreference = 'system' | Locale

export const DEFAULT_LOCALE: Locale = 'zh-CN'

export const DEFAULT_NAMESPACE = 'common'

export const LOCALE_STORAGE_KEY = 'biu.locale'

export const LEGACY_SITE_LOCALE_KEY = 'biu.site.locale'

export const ERRORS_NAMESPACE = 'errors'

export type MessageValue = string | MessageDictionary

export interface MessageDictionary {
  [key: string]: MessageValue
}

export type FlatMessages = Record<string, string>

export type NamespaceModule = MessageDictionary | { default: MessageDictionary }

export type NamespaceLoader = () => Promise<NamespaceModule>

export type NamespaceLoaders = Partial<Record<Locale, NamespaceLoader>>

export interface RegisterNamespaceOptions {
  /** When true, immediately starts loading the active locale's chunk upon registration. */
  eager?: boolean
}

export type TranslateParamValue = string | number | boolean | null | undefined

export type TranslateParams = Record<string, TranslateParamValue>

export interface TranslateOptions {
  /** Override active locale for this lookup only. */
  locale?: Locale
  /** Override namespace for keys without an explicit `ns:` prefix. */
  ns?: string
  /** Fallback text used when neither active locale nor fallback locales contain the key. */
  fallback?: string
}

export type TranslateFn = (
  key: string,
  params?: TranslateParams,
  options?: TranslateOptions,
) => string

export type LocaleListener = (locale: Locale, preference: LocalePreference) => void

export interface LocaleStorageAdapter {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem?: (key: string) => void
}

export interface LocaleDetectionEnv {
  /** Query string (e.g. `'?lang=en-US'`). */
  search?: string
  /** Storage adapter override. */
  storage?: LocaleStorageAdapter | null
  /** Explicit navigator.language value (e.g. `'en-US'`, `'zh-CN'`). */
  navigatorLanguage?: string | null
  /** Explicit navigator.languages list. */
  navigatorLanguages?: readonly string[] | null
}

export interface RelativeTimeFormatOptions {
  /** Reference timestamp in ms (defaults to `Date.now()`). */
  now?: number
  /** Locale override (defaults to active locale). */
  locale?: Locale
  /** `Intl.RelativeTimeFormat` style (`'long' | 'short' | 'narrow'`). */
  style?: Intl.RelativeTimeFormatStyle
  /** `Intl.RelativeTimeFormat` numeric mode (`'auto' | 'always'`). */
  numeric?: Intl.RelativeTimeFormatNumeric
}
