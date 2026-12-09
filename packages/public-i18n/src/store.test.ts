import { afterEach, describe, expect, it } from 'vitest'
import {
  COMMON_ERROR_CODES,
  COMMON_ERRORS_EN_US,
  COMMON_ERRORS_ZH_CN,
  registerCommonErrors,
} from './errors.ts'
import {
  LEGACY_SITE_LOCALE_KEY,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  createTranslator,
  detectLocale,
  ensureCommonErrorsLoaded,
  ensureLocaleLoaded,
  ensureNamespaceLoaded,
  getLocale,
  getLocalePreference,
  isNamespaceLoaded,
  normalizeLocale,
  registerMessages,
  registerNamespace,
  registerSyncNamespace,
  resetI18nForTesting,
  setLocalePreference,
  setLocaleStorageAdapter,
  subscribeLocale,
  t,
  translateErrorCode,
  tryNormalizeLocale,
  type LocaleStorageAdapter,
} from './index.ts'

function createMemoryStorage(initial: Record<string, string> = {}): LocaleStorageAdapter & {
  dump: () => Record<string, string>
} {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
    removeItem: (key) => {
      map.delete(key)
    },
    dump: () => Object.fromEntries(map.entries()),
  }
}

afterEach(() => {
  resetI18nForTesting({ clearMessages: true })
  registerCommonErrors()
})

describe('locale normalization & detection priority', () => {
  it('exports supported locales and normalizes tags + Accept-Language headers', () => {
    expect(SUPPORTED_LOCALES).toEqual(['zh-CN', 'en-US'])
    expect(normalizeLocale('zh')).toBe('zh-CN')
    expect(normalizeLocale('zh-TW')).toBe('zh-CN')
    expect(normalizeLocale('zh_Hans_CN')).toBe('zh-CN')
    expect(normalizeLocale('en')).toBe('en-US')
    expect(normalizeLocale('en-GB')).toBe('en-US')
    expect(normalizeLocale('en_US')).toBe('en-US')
    expect(normalizeLocale('fr-FR')).toBe('zh-CN')
    expect(normalizeLocale('fr-FR', 'en-US')).toBe('en-US')
    expect(tryNormalizeLocale('ja-JP')).toBeNull()

    expect(normalizeLocale('en-US,en;q=0.9,zh-CN;q=0.8')).toBe('en-US')
    expect(normalizeLocale('fr-FR;q=0.9,zh-CN;q=0.8,en-US;q=0.5')).toBe('zh-CN')
    expect(normalizeLocale('zh-CN;q=0.4,en-GB;q=0.9')).toBe('en-US')
  })

  it('follows strict priority: ?lang= > biu.locale > biu.site.locale > navigator.language > zh-CN', () => {
    const storage = createMemoryStorage({
      [LOCALE_STORAGE_KEY]: 'zh-CN',
      [LEGACY_SITE_LOCALE_KEY]: 'en',
    })

    // 1. ?lang= wins over everything
    expect(
      detectLocale({ search: '?lang=en', storage, navigatorLanguage: 'zh-CN' }),
    ).toEqual({ locale: 'en-US', preference: 'zh-CN' })

    // 2. biu.locale wins over biu.site.locale and navigator.language
    expect(
      detectLocale({ search: '', storage, navigatorLanguage: 'en-US' }),
    ).toEqual({ locale: 'zh-CN', preference: 'zh-CN' })

    // 3. biu.site.locale fallback when biu.locale is absent
    const legacyOnly = createMemoryStorage({ [LEGACY_SITE_LOCALE_KEY]: 'en' })
    expect(
      detectLocale({ search: '', storage: legacyOnly, navigatorLanguage: 'zh-CN' }),
    ).toEqual({ locale: 'en-US', preference: 'en-US' })

    // 4. Explicit biu.locale='system' uses navigator.language (ignores legacy biu.site.locale)
    const systemPref = createMemoryStorage({
      [LOCALE_STORAGE_KEY]: 'system',
      [LEGACY_SITE_LOCALE_KEY]: 'zh',
    })
    expect(
      detectLocale({ search: '', storage: systemPref, navigatorLanguage: 'en-GB' }),
    ).toEqual({ locale: 'en-US', preference: 'system' })

    // 5. Fallback to zh-CN when nothing matches
    expect(
      detectLocale({ search: '?lang=fr', storage: createMemoryStorage(), navigatorLanguage: 'de-DE' }),
    ).toEqual({ locale: 'zh-CN', preference: 'system' })
  })

  it('persists preference, syncs legacy biu.site.locale, and notifies subscribers', () => {
    const storage = createMemoryStorage()
    setLocaleStorageAdapter(storage)

    const seen: Array<[string, string]> = []
    const unsubscribe = subscribeLocale((locale, pref) => {
      seen.push([locale, pref])
    })

    expect(getLocale()).toBe('zh-CN')
    expect(getLocalePreference()).toBe('system')

    expect(setLocalePreference('en-US')).toBe('en-US')
    expect(getLocale()).toBe('en-US')
    expect(getLocalePreference()).toBe('en-US')
    expect(storage.dump()).toEqual({
      [LOCALE_STORAGE_KEY]: 'en-US',
      [LEGACY_SITE_LOCALE_KEY]: 'en',
    })

    expect(setLocalePreference('zh-CN')).toBe('zh-CN')
    expect(storage.dump()).toEqual({
      [LOCALE_STORAGE_KEY]: 'zh-CN',
      [LEGACY_SITE_LOCALE_KEY]: 'zh',
    })

    // Switching back to system clears legacy override
    setLocalePreference('system')
    expect(storage.dump()).toEqual({ [LOCALE_STORAGE_KEY]: 'system' })

    unsubscribe()
    setLocalePreference('en-US')
    expect(seen).toEqual([
      ['en-US', 'en-US'],
      ['zh-CN', 'zh-CN'],
      ['zh-CN', 'system'],
    ])
  })

  it('syncs document.documentElement.lang during initial detection as well as on setLocalePreference', () => {
    const prevDoc = globalThis.document
    const mockDoc = { documentElement: { lang: '' } }
    Object.defineProperty(globalThis, 'document', {
      value: mockDoc,
      configurable: true,
      writable: true,
    })
    try {
      setLocaleStorageAdapter(createMemoryStorage({ [LOCALE_STORAGE_KEY]: 'en-US' }))
      expect(getLocale()).toBe('en-US')
      expect(mockDoc.documentElement.lang).toBe('en-US')

      setLocalePreference('zh-CN')
      expect(mockDoc.documentElement.lang).toBe('zh-CN')
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: prevDoc,
        configurable: true,
        writable: true,
      })
    }
  })
})

describe('messages, fallback chain, and lazy namespace loaders', () => {
  it('supports synchronous registration, nested objects, scoped translators, and fallback chain', () => {
    registerSyncNamespace('shell', {
      'zh-CN': {
        nav: { home: '首页', onlyZh: '仅中文' },
        itemsCount: '共 {count} 项',
      },
      'en-US': {
        nav: { home: 'Home', onlyEn: 'English Only' },
        itemsCount: '{count, plural, one {# item} other {# items}}',
      },
    })

    expect(isNamespaceLoaded('shell', 'zh-CN')).toBe(true)
    expect(isNamespaceLoaded('shell', 'en-US')).toBe(true)

    const shellT = createTranslator('shell')
    setLocalePreference('zh-CN')
    expect(t('shell:nav.home')).toBe('首页')
    expect(shellT('nav.home')).toBe('首页')
    expect(shellT('itemsCount', { count: 3 })).toBe('共 3 项')
    // Active zh-CN misses onlyEn -> falls back to en-US
    expect(shellT('nav.onlyEn')).toBe('English Only')

    setLocalePreference('en-US')
    expect(shellT('nav.home')).toBe('Home')
    expect(shellT('itemsCount', { count: 1 })).toBe('1 item')
    expect(shellT('itemsCount', { count: 4 })).toBe('4 items')
    // Active en-US misses onlyZh -> falls back to zh-CN
    expect(shellT('nav.onlyZh')).toBe('仅中文')
    // Explicit cross-namespace key wins over scoped default namespace
    expect(shellT('errors:FORBIDDEN')).toBe(COMMON_ERRORS_EN_US.FORBIDDEN)
    // Fallback option -> key itself
    expect(shellT('missing.key', { name: 'A' }, { fallback: 'Fallback {name}' })).toBe('Fallback A')
    expect(shellT('missing.key')).toBe('missing.key')
  })

  it('loads lazy namespaces on demand, deduplicates concurrent loads, and reloads on locale switch', async () => {
    let enCalls = 0
    let zhCalls = 0

    registerNamespace('lazyMod', {
      'zh-CN': async () => {
        zhCalls += 1
        return { default: { title: '懒加载标题' } }
      },
      'en-US': async () => {
        enCalls += 1
        return { title: 'Lazy Title' }
      },
    })

    expect(isNamespaceLoaded('lazyMod', 'zh-CN')).toBe(false)
    expect(isNamespaceLoaded('lazyMod', 'en-US')).toBe(false)

    // Concurrent loads deduplicate into a single dynamic import call
    const [r1, r2] = await Promise.all([
      ensureNamespaceLoaded('lazyMod', 'en-US'),
      ensureNamespaceLoaded('lazyMod', 'en-US'),
    ])
    expect(r1).toBe(true)
    expect(r2).toBe(true)
    expect(enCalls).toBe(1)
    expect(isNamespaceLoaded('lazyMod', 'en-US')).toBe(true)

    setLocalePreference('en-US')
    expect(t('lazyMod:title')).toBe('Lazy Title')

    // Switching locale triggers ensureLocaleLoaded for zh-CN
    setLocalePreference('zh-CN')
    await ensureLocaleLoaded('zh-CN')
    expect(zhCalls).toBe(1)
    expect(t('lazyMod:title')).toBe('懒加载标题')

    // Subsequent registerMessages merges cleanly without wiping existing keys
    registerMessages('lazyMod', 'zh-CN', { extra: '额外' })
    expect(t('lazyMod:title')).toBe('懒加载标题')
    expect(t('lazyMod:extra')).toBe('额外')
  })
})

describe('built-in errors namespace', () => {
  it('has 100% key parity between zh-CN and en-US and supports both sync and lazy loading', async () => {
    expect(Object.keys(COMMON_ERRORS_ZH_CN).sort()).toEqual(
      Object.keys(COMMON_ERRORS_EN_US).sort(),
    )
    expect(COMMON_ERROR_CODES.WORKSPACE_NOT_FOUND).toBe('WORKSPACE_NOT_FOUND')

    // Test lazy loading from fresh empty store
    resetI18nForTesting({ clearMessages: true })
    setLocalePreference('zh-CN')
    await ensureCommonErrorsLoaded('zh-CN')
    expect(translateErrorCode('FORBIDDEN')).toBe(COMMON_ERRORS_ZH_CN.FORBIDDEN)
    expect(translateErrorCode('RATE_LIMITED')).toBe(COMMON_ERRORS_ZH_CN.RATE_LIMITED)

    setLocalePreference('en-US')
    await ensureCommonErrorsLoaded('en-US')
    expect(translateErrorCode('FORBIDDEN')).toBe(COMMON_ERRORS_EN_US.FORBIDDEN)
    expect(translateErrorCode('WORKSPACE_NOT_FOUND')).toBe(COMMON_ERRORS_EN_US.WORKSPACE_NOT_FOUND)
    expect(translateErrorCode('CUSTOM_UNKNOWN', 'Raw server message')).toBe('Raw server message')
  })
})
