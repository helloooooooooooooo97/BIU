import { flattenMessages, interpolate } from './format.ts'
import {
  DEFAULT_LOCALE,
  DEFAULT_NAMESPACE,
  LEGACY_SITE_LOCALE_KEY,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  type FlatMessages,
  type Locale,
  type LocaleDetectionEnv,
  type LocaleListener,
  type LocalePreference,
  type LocaleStorageAdapter,
  type MessageDictionary,
  type NamespaceLoaders,
  type NamespaceModule,
  type RegisterNamespaceOptions,
  type TranslateFn,
  type TranslateOptions,
  type TranslateParams,
} from './types.ts'

function matchTag(raw: string): Locale | null {
  const s = raw.trim().replace(/_/g, '-').toLowerCase()
  if (s === 'zh' || s.startsWith('zh-')) return 'zh-CN'
  if (s === 'en' || s.startsWith('en-')) return 'en-US'
  return null
}

export function tryNormalizeLocale(input?: string | null): Locale | null {
  if (!input || typeof input !== 'string') return null
  const trimmed = input.trim()
  if (!trimmed) return null
  if (!trimmed.includes(',') && !trimmed.includes(';')) return matchTag(trimmed)

  const items = trimmed
    .split(',')
    .map((part, idx) => {
      const [tag = '', ...rest] = part.trim().split(';')
      const qSeg = rest.find((p) => p.trim().toLowerCase().startsWith('q='))
      const q = qSeg ? Number(qSeg.trim().slice(2)) : 1
      return { tag: tag.trim(), q: Number.isFinite(q) ? q : 1, idx }
    })
    .filter((x) => x.tag && x.q > 0)
    .sort((a, b) => (b.q !== a.q ? b.q - a.q : a.idx - b.idx))

  for (const item of items) {
    const matched = matchTag(item.tag)
    if (matched) return matched
  }
  return null
}

export function normalizeLocale(input?: string | null, fallback: Locale = DEFAULT_LOCALE): Locale {
  return tryNormalizeLocale(input) ?? fallback
}

function parsePref(input?: string | null): LocalePreference | null {
  if (!input || typeof input !== 'string') return null
  const s = input.trim().toLowerCase()
  return s === 'system' ? 'system' : tryNormalizeLocale(s)
}

let customStorage: LocaleStorageAdapter | null | undefined = undefined

export function setLocaleStorageAdapter(adapter: LocaleStorageAdapter | null | undefined): void {
  customStorage = adapter
}

function getStorage(): LocaleStorageAdapter | null {
  if (customStorage !== undefined) return customStorage
  try {
    const s = (globalThis as { localStorage?: Storage }).localStorage
    return s && typeof s.getItem === 'function' && typeof s.setItem === 'function' ? s : null
  } catch {
    return null
  }
}

function readKey(storage: LocaleStorageAdapter | null, key: string): string | null {
  try {
    return storage ? storage.getItem(key) : null
  } catch {
    return null
  }
}

function writeKey(storage: LocaleStorageAdapter | null, key: string, value: string | null): void {
  if (!storage) return
  try {
    if (value === null) storage.removeItem?.(key)
    else storage.setItem(key, value)
  } catch {
    /* ignore */
  }
}

function readFirstLocale(primary?: string | null, list?: readonly string[] | null): Locale | null {
  const hit = tryNormalizeLocale(primary)
  if (hit) return hit
  if (Array.isArray(list)) {
    for (const lang of list) {
      const m = tryNormalizeLocale(lang)
      if (m) return m
    }
  }
  return null
}

function readNavigatorLocale(env?: LocaleDetectionEnv): Locale | null {
  if (env && ('navigatorLanguage' in env || 'navigatorLanguages' in env)) {
    return readFirstLocale(env.navigatorLanguage, env.navigatorLanguages)
  }
  if (typeof window === 'undefined' || !window.navigator) return null
  const nav = window.navigator
  if (/\bjsdom\b/i.test(nav.userAgent ?? '') && !Object.prototype.hasOwnProperty.call(nav, 'language')) {
    return null
  }
  return readFirstLocale(nav.language, nav.languages)
}

function readQueryLang(search?: string): Locale | null {
  const raw = search ?? (typeof window !== 'undefined' ? window.location?.search : '') ?? ''
  if (!raw) return null
  try {
    return tryNormalizeLocale(new URLSearchParams(raw).get('lang'))
  } catch {
    return null
  }
}

export function detectLocale(env?: LocaleDetectionEnv): {
  locale: Locale
  preference: LocalePreference
} {
  const storage = env && 'storage' in env ? env.storage ?? null : getStorage()
  const stored = parsePref(readKey(storage, LOCALE_STORAGE_KEY))
  const legacy = tryNormalizeLocale(readKey(storage, LEGACY_SITE_LOCALE_KEY))
  const query = readQueryLang(env?.search)
  const preference: LocalePreference = stored ?? legacy ?? 'system'

  if (query) return { locale: query, preference }
  if (stored && stored !== 'system') return { locale: stored, preference: stored }
  if (legacy && stored !== 'system') return { locale: legacy, preference: legacy }
  return { locale: readNavigatorLocale(env) ?? DEFAULT_LOCALE, preference }
}

let initialized = false
let currentLocale: Locale = DEFAULT_LOCALE
let currentPref: LocalePreference = 'system'
let version = 0

const localeListeners = new Set<LocaleListener>()
const storeListeners = new Set<() => void>()
const storeMessages = new Map<string, Map<Locale, FlatMessages>>()
const loadedKeys = new Set<string>()
const loadersMap = new Map<string, NamespaceLoaders>()
const inflight = new Map<string, Promise<boolean>>()
const translatorCache = new Map<string, TranslateFn>()
const serverTranslatorCache = new Map<string, TranslateFn>()

function syncDocLang(locale: Locale): void {
  try {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = locale
    }
  } catch {
    /* ignore */
  }
}

function init(): void {
  if (initialized) return
  initialized = true
  const detected = detectLocale()
  currentLocale = detected.locale
  currentPref = detected.preference
  syncDocLang(currentLocale)
}

function emitStore(): void {
  version += 1
  translatorCache.clear()
  for (const fn of [...storeListeners]) {
    try {
      fn()
    } catch {
      /* isolate */
    }
  }
}

export function getLocale(): Locale {
  init()
  return currentLocale
}

export function getLocalePreference(): LocalePreference {
  init()
  return currentPref
}

export function getStoreVersion(): number {
  init()
  return version
}

export function setLocalePreference(preference: LocalePreference): Locale {
  init()
  const nextPref: LocalePreference = preference === 'system' ? 'system' : normalizeLocale(preference)
  const storage = getStorage()
  writeKey(storage, LOCALE_STORAGE_KEY, nextPref)
  writeKey(storage, LEGACY_SITE_LOCALE_KEY, nextPref === 'system' ? null : nextPref === 'zh-CN' ? 'zh' : 'en')

  const nextLocale: Locale = nextPref === 'system' ? readNavigatorLocale() ?? DEFAULT_LOCALE : nextPref
  const changed = nextLocale !== currentLocale || nextPref !== currentPref
  currentPref = nextPref
  currentLocale = nextLocale
  syncDocLang(nextLocale)

  if (changed) {
    emitStore()
    for (const fn of [...localeListeners]) {
      try {
        fn(nextLocale, nextPref)
      } catch {
        /* isolate */
      }
    }
  }

  void ensureLocaleLoaded(nextLocale)
  return nextLocale
}

export function subscribeLocale(listener: LocaleListener): () => void {
  init()
  localeListeners.add(listener)
  return () => {
    localeListeners.delete(listener)
  }
}

export function subscribeStore(listener: () => void): () => void {
  init()
  storeListeners.add(listener)
  return () => {
    storeListeners.delete(listener)
  }
}

function mergeDict(ns: string, locale: Locale, dict: MessageDictionary): void {
  let byLocale = storeMessages.get(ns)
  if (!byLocale) {
    byLocale = new Map<Locale, FlatMessages>()
    storeMessages.set(ns, byLocale)
  }
  const prev = byLocale.get(locale)
  const flat = flattenMessages(dict)
  byLocale.set(locale, prev ? { ...prev, ...flat } : flat)
  loadedKeys.add(`${ns}::${locale}`)
}

export function registerMessages(ns: string, locale: Locale, messages: MessageDictionary): void {
  mergeDict(ns, locale, messages)
  emitStore()
}

export function registerSyncNamespace(
  ns: string,
  dictionaries: Partial<Record<Locale, MessageDictionary>>,
): void {
  let changed = false
  for (const locale of SUPPORTED_LOCALES) {
    const dict = dictionaries[locale]
    if (!dict) continue
    mergeDict(ns, locale, dict)
    changed = true
  }
  if (changed) emitStore()
}

export function registerNamespace(
  ns: string,
  loaders: NamespaceLoaders,
  options?: RegisterNamespaceOptions,
): void {
  const prev = loadersMap.get(ns)
  loadersMap.set(ns, prev ? { ...prev, ...loaders } : { ...loaders })
  const active = getLocale()
  const shouldAutoLoad =
    options?.eager === true ||
    (options?.eager !== false && Boolean(loaders[active]) && !isNamespaceLoaded(ns, active))
  if (shouldAutoLoad) void ensureNamespaceLoaded(ns, active)
}

export function getNamespaceReadySnapshot(ns?: string): boolean {
  init()
  return ns ? isNamespaceLoaded(ns, currentLocale) : true
}

/**
 * Return a store-version-bound translator function whose identity stays stable within
 * the same store version (safe for `useSyncExternalStore`) and changes whenever the
 * active locale or loaded dictionaries change (safe under React 19 Compiler memoization).
 */
export function getTranslatorSnapshot(ns?: string): TranslateFn {
  init()
  const cacheKey = ns ?? ''
  const cached = translatorCache.get(cacheKey)
  if (cached) return cached
  const activeLocale = currentLocale
  const fn: TranslateFn = (key, params, options) => {
    const merged =
      ns && !options?.ns
        ? { ...options, ns, locale: options?.locale ?? activeLocale }
        : options?.locale
          ? options
          : { ...options, locale: activeLocale }
    return t(key, params, merged)
  }
  translatorCache.set(cacheKey, fn)
  return fn
}

export function getServerTranslatorSnapshot(ns?: string): TranslateFn {
  const cacheKey = ns ?? ''
  const cached = serverTranslatorCache.get(cacheKey)
  if (cached) return cached
  const fn: TranslateFn = (key, params, options) => {
    const merged =
      ns && !options?.ns
        ? { ...options, ns, locale: options?.locale ?? DEFAULT_LOCALE }
        : options?.locale
          ? options
          : { ...options, locale: DEFAULT_LOCALE }
    return t(key, params, merged)
  }
  serverTranslatorCache.set(cacheKey, fn)
  return fn
}

export function isNamespaceLoaded(ns: string, locale: Locale = getLocale()): boolean {
  return loadedKeys.has(`${ns}::${locale}`)
}

export async function ensureNamespaceLoaded(
  ns: string,
  locale: Locale = getLocale(),
): Promise<boolean> {
  const key = `${ns}::${locale}`
  if (loadedKeys.has(key)) return true
  const active = inflight.get(key)
  if (active) return active
  const loader = loadersMap.get(ns)?.[locale]
  if (!loader) return false

  const task = (async () => {
    try {
      const mod: NamespaceModule = await loader()
      const dict =
        mod && typeof mod === 'object' && 'default' in mod && mod.default && typeof mod.default === 'object'
          ? (mod.default as MessageDictionary)
          : ((mod ?? {}) as MessageDictionary)
      registerMessages(ns, locale, dict)
      return true
    } catch {
      return false
    } finally {
      inflight.delete(key)
    }
  })()

  inflight.set(key, task)
  return task
}

export async function ensureLocaleLoaded(
  locale: Locale = getLocale(),
  namespaces?: readonly string[],
): Promise<void> {
  const targets = namespaces ?? [...loadersMap.keys()]
  if (targets.length > 0) {
    await Promise.allSettled(targets.map((ns) => ensureNamespaceLoaded(ns, locale)))
  }
}

function lookup(key: string, defaultNs: string | undefined, locale: Locale): string | undefined {
  const idx = key.indexOf(':')
  const ns = idx > 0 ? key.slice(0, idx) : defaultNs || DEFAULT_NAMESPACE
  const msgKey = idx > 0 ? key.slice(idx + 1) : key
  const byLocale = storeMessages.get(ns)
  if (!byLocale) return undefined
  return (
    byLocale.get(locale)?.[msgKey] ??
    byLocale.get('zh-CN')?.[msgKey] ??
    byLocale.get('en-US')?.[msgKey]
  )
}

export function hasMessage(key: string, options?: Pick<TranslateOptions, 'locale' | 'ns'>): boolean {
  return lookup(key, options?.ns, options?.locale ?? getLocale()) !== undefined
}

export function t(key: string, params?: TranslateParams, options?: TranslateOptions): string {
  const locale = options?.locale ?? getLocale()
  const tpl = lookup(key, options?.ns, locale)
  if (tpl !== undefined) return interpolate(tpl, params, locale)
  if (options?.fallback !== undefined) return interpolate(options.fallback, params, locale)
  return key
}

export function createTranslator(namespace?: string, fixedLocale?: Locale): TranslateFn {
  if (!namespace && !fixedLocale) return t
  return (key, params, options) =>
    t(key, params, {
      ...options,
      ns: options?.ns ?? namespace,
      locale: options?.locale ?? fixedLocale,
    })
}

export function resetI18nForTesting(opts?: {
  clearMessages?: boolean
  clearListeners?: boolean
}): void {
  initialized = false
  currentLocale = DEFAULT_LOCALE
  currentPref = 'system'
  customStorage = undefined
  inflight.clear()
  translatorCache.clear()
  if (opts?.clearListeners) {
    localeListeners.clear()
    storeListeners.clear()
  }
  if (opts?.clearMessages) {
    storeMessages.clear()
    loadedKeys.clear()
    loadersMap.clear()
  }
  version += 1
}
