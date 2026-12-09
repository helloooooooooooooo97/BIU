import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeLocaleTag } from '@biu/host-http'

export type PluginContributes = {
  blocks?: string[]
  views?: string[]
  tab?: boolean
  tabTitle?: string
  titles?: Record<string, string>
}

export type PluginLocaleMessages = Record<string, string>
export type PluginLocaleBundles = Record<string, PluginLocaleMessages>

const SAFE_LOCALE_FILENAME_RE = /^([a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*)\.json$/
const SAFE_LOCALE_KEY_RE = /^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*$/
const PLACEHOLDER_RE = /^%([^%]+)%$/

function canonicalizeLocaleKey(raw: string): string {
  const normalized = normalizeLocaleTag(raw)
  if (normalized) return normalized
  const parts = raw.trim().replace(/_/g, '-').split('-').filter(Boolean)
  if (parts.length === 0) return ''
  return parts
    .map((part, idx) => {
      if (idx === 0) return part.toLowerCase()
      if (part.length === 2) return part.toUpperCase()
      if (part.length === 4) return part[0]!.toUpperCase() + part.slice(1).toLowerCase()
      return part.toLowerCase()
    })
    .join('-')
}

/**
 * Validate and extract a locale key from a filename under `locales/` (e.g. `en-US.json` -> `'en-US'`).
 * Returns `null` for non-JSON or unsafe filenames.
 */
export function normalizePluginLocaleFileKey(filename: string): string | null {
  const match = SAFE_LOCALE_FILENAME_RE.exec(String(filename ?? '').trim())
  if (!match?.[1]) return null
  return canonicalizeLocaleKey(match[1]) || null
}

/**
 * Flatten a plugin locale JSON object (flat dot-keys or nested objects) into a `Record<string, string>`.
 */
export function flattenLocaleObject(raw: unknown, prefix = '', depth = 0): PluginLocaleMessages {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || depth > 6) return {}
  const out: PluginLocaleMessages = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim()
    if (!cleanKey) continue
    const fullKey = prefix ? `${prefix}.${cleanKey}` : cleanKey
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) out[fullKey] = trimmed
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(out, flattenLocaleObject(value, fullKey, depth + 1))
    }
  }
  return out
}

/**
 * Parse an inline `locales` map (e.g. from `plugins-registry.json`) into normalized bundles.
 */
export function parsePluginLocalesRecord(raw: unknown): PluginLocaleBundles | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: PluginLocaleBundles = {}
  for (const [localeKey, dict] of Object.entries(raw as Record<string, unknown>)) {
    if (!SAFE_LOCALE_KEY_RE.test(localeKey.trim())) continue
    const canonical = canonicalizeLocaleKey(localeKey)
    if (!canonical) continue
    const flat = flattenLocaleObject(dict)
    if (Object.keys(flat).length > 0) {
      out[canonical] = { ...(out[canonical] ?? {}), ...flat }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Read optional `locales/<locale>.json` files alongside `manifest.json` in a plugin directory.
 * Silently ignores missing `locales/` directories or malformed JSON files so plugins always degrade safely.
 */
export async function readPluginLocales(dir: string): Promise<PluginLocaleBundles | undefined> {
  const localesDir = join(dir, 'locales')
  let names: string[]
  try {
    names = await readdir(localesDir)
  } catch {
    return undefined
  }
  const out: PluginLocaleBundles = {}
  for (const name of names.sort()) {
    const localeKey = normalizePluginLocaleFileKey(name)
    if (!localeKey) continue
    try {
      const raw = JSON.parse(await readFile(join(localesDir, name), 'utf8')) as unknown
      const flat = flattenLocaleObject(raw)
      if (Object.keys(flat).length > 0) {
        out[localeKey] = { ...(out[localeKey] ?? {}), ...flat }
      }
    } catch {
      /* ignore malformed locale file */
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function findBundleForLocale(
  bundles: PluginLocaleBundles | undefined,
  locale?: string | null,
): PluginLocaleMessages | undefined {
  if (!bundles) return undefined
  const entries = Object.entries(bundles)
  if (entries.length === 0) return undefined
  const raw = String(locale ?? '').trim()
  if (!raw) return undefined
  const rawLower = raw.replace(/_/g, '-').toLowerCase()

  // 1. Exact case-insensitive match
  for (const [k, v] of entries) {
    if (k.replace(/_/g, '-').toLowerCase() === rawLower) return v
  }
  // 2. Canonical normalized locale (e.g. en-GB -> en-US, zh-TW -> zh-CN)
  const canonical = normalizeLocaleTag(raw)
  if (canonical) {
    const canonicalLower = canonical.toLowerCase()
    for (const [k, v] of entries) {
      if (k.replace(/_/g, '-').toLowerCase() === canonicalLower) return v
    }
  }
  // 3. Base language match (e.g. en -> en-US or en.json)
  const baseLang = rawLower.split('-')[0]
  if (baseLang) {
    for (const [k, v] of entries) {
      const kLower = k.replace(/_/g, '-').toLowerCase()
      if (kLower === baseLang || kLower.startsWith(`${baseLang}-`)) return v
    }
  }
  return undefined
}

function resolvePlaceholder(
  value: string,
  bundles: PluginLocaleBundles | undefined,
  locale?: string | null,
): string {
  const match = PLACEHOLDER_RE.exec(value.trim())
  if (!match?.[1] || !bundles) return value
  const key = match[1].trim()
  const candidates = [
    findBundleForLocale(bundles, locale),
    findBundleForLocale(bundles, 'zh-CN'),
    findBundleForLocale(bundles, 'en-US'),
    ...Object.values(bundles),
  ]
  for (const bundle of candidates) {
    if (bundle && typeof bundle[key] === 'string' && bundle[key]!.trim()) {
      return bundle[key]!.trim()
    }
  }
  return value
}

export interface LocalizablePluginMetadata {
  name: string
  blurb: string
  description?: string
  contributes?: PluginContributes
  locales?: PluginLocaleBundles
}

export interface LocalizedPluginMetadata {
  name: string
  blurb: string
  description?: string
  contributes?: PluginContributes
}

/**
 * Localize plugin metadata (`name`, `blurb`/`description`, and `contributes` titles) using
 * optional `locales/<locale>.json` bundles (supports both VS Code `%key%` placeholders and
 * direct field overrides), always falling back safely to default manifest values.
 */
export function localizePluginMetadata(
  input: LocalizablePluginMetadata,
  locale?: string | null,
): LocalizedPluginMetadata {
  const bundles = input.locales
  const activeBundle = findBundleForLocale(bundles, locale)

  const resolveField = (raw: string, overrideKeys: string[]): string => {
    if (PLACEHOLDER_RE.test(raw.trim())) {
      return resolvePlaceholder(raw, bundles, locale)
    }
    if (activeBundle) {
      for (const k of overrideKeys) {
        const hit = activeBundle[k]
        if (typeof hit === 'string' && hit.trim()) return hit.trim()
      }
    }
    return raw
  }

  const name = resolveField(input.name, ['name', 'manifest.name'])
  const rawDesc = input.description ?? input.blurb
  const localizedDesc = resolveField(rawDesc, [
    'description',
    'blurb',
    'manifest.description',
    'manifest.blurb',
  ])
  const blurb = resolveField(input.blurb, [
    'blurb',
    'description',
    'manifest.blurb',
    'manifest.description',
  ])

  let contributes: PluginContributes | undefined
  if (input.contributes) {
    const base = input.contributes
    const rawTabTitle = base.tabTitle
    let tabTitle: string | undefined
    if (typeof rawTabTitle === 'string' && rawTabTitle.trim()) {
      tabTitle = resolveField(rawTabTitle, ['contributes.tabTitle', 'tabTitle'])
    } else if (activeBundle) {
      const overrideTab = activeBundle['contributes.tabTitle'] ?? activeBundle['tabTitle']
      if (typeof overrideTab === 'string' && overrideTab.trim()) {
        tabTitle = overrideTab.trim()
      }
    }

    const titles: Record<string, string> = {}
    if (base.titles) {
      for (const [k, v] of Object.entries(base.titles)) {
        titles[k] = resolveField(v, [`contributes.titles.${k}`, `titles.${k}`])
      }
    }
    if (activeBundle) {
      for (const [bundleKey, bundleVal] of Object.entries(activeBundle)) {
        if (bundleKey.startsWith('contributes.titles.')) {
          const itemKey = bundleKey.slice('contributes.titles.'.length).trim()
          if (itemKey && bundleVal.trim()) {
            titles[itemKey] = bundleVal.trim()
          }
        }
      }
    }

    contributes = {
      ...(base.blocks?.length ? { blocks: [...base.blocks] } : {}),
      ...(base.views?.length ? { views: [...base.views] } : {}),
      ...(base.tab !== undefined ? { tab: base.tab } : {}),
      ...(tabTitle ? { tabTitle } : {}),
      ...(Object.keys(titles).length > 0 ? { titles } : {}),
    }
  }

  return {
    name,
    blurb,
    ...(input.description !== undefined || localizedDesc !== blurb ? { description: localizedDesc } : {}),
    ...(contributes ? { contributes } : {}),
  }
}
