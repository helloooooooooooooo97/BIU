import { collectAssetNames } from './asset-refs.ts'
import { fsSharedT } from './shared/locales/index.ts'

export type ShareResourceStats = {
  pages: number
  plugins: number
  collections: number
  pluginIds: string[]
}

const PLUGIN_ID_RE = /(?:^|[^\w-])plugin=([A-Za-z0-9][\w.-]{0,63})/g
const PAGE_MENTION_RE = /(?:^|[^\w/])page\/([A-Za-z0-9._-]+)/g
const TAG_MENTION_RE = /(?:^|[^\w/])tag\/([A-Za-z0-9._-]+)/g
const COLLECTION_PATH_RE = /\/(?:database\/)?(pages|tasks|tags|plugins)\b/g

const CORE_PAGE_BLOCK_PLUGIN_IDS = new Set(['page-sandbox'])

export function isSharePluginId(id: string) {
  return /^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(id) && !CORE_PAGE_BLOCK_PLUGIN_IDS.has(id)
}

export function mintSharePin() {
  const buf = new Uint32Array(1)
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(buf)
  else buf[0] = Math.floor(Math.random() * 0xffffffff)
  return String(100000 + (buf[0]! % 900000))
}

export function shareClipboardText(url: string, password = '') {
  const link = String(url ?? '').trim()
  const pin = String(password ?? '').trim()
  if (!link) return pin
  if (!pin) return link
  return `${link}\n${fsSharedT('common.password')} ${pin}`
}

export function shareResourceTypeCount(stats: Pick<ShareResourceStats, 'pages' | 'plugins' | 'collections'>) {
  return Number(stats.pages > 0) + Number(stats.plugins > 0) + Number(stats.collections > 0)
}

function eatMatches(text: string, re: RegExp, into: Set<string>) {
  re.lastIndex = 0
  for (const match of text.matchAll(re)) {
    const id = String(match[1] ?? '').trim()
    if (id) into.add(id)
  }
}

export function collectShareResources(
  records: Array<Record<string, unknown>>,
  contents: Record<string, unknown>,
  opts: { skipIds?: Iterable<string>; includeRecords?: boolean } | Iterable<string> = {},
): ShareResourceStats {
  const options = isSkipList(opts) ? { skipIds: opts } : opts
  const skipPages = new Set([...(options.skipIds ?? [])].map(String))
  const pages = new Set<string>()
  const plugins = new Set<string>()
  const collections = new Set<string>()
  if (options.includeRecords) {
    for (const row of records) {
      const id = String(row.id ?? '').trim()
      if (id) pages.add(id)
    }
  }
  const blobs: unknown[] = [...records, ...Object.values(contents)]
  for (const name of collectAssetNames(...blobs)) pages.add(name)
  for (const blob of blobs) {
    if (blob == null) continue
    const text = typeof blob === 'string' ? blob : JSON.stringify(blob)
    eatMatches(text, PLUGIN_ID_RE, plugins)
    eatMatches(text, PAGE_MENTION_RE, pages)
    eatMatches(text, TAG_MENTION_RE, collections)
    eatMatches(text, COLLECTION_PATH_RE, collections)
  }
  if (!options.includeRecords) {
    for (const id of skipPages) pages.delete(id)
  }
  collections.delete('pages')
  collections.delete('plugins')
  const pluginIds = [...plugins].filter(isSharePluginId).sort()
  return {
    pages: pages.size,
    plugins: pluginIds.length,
    collections: collections.size,
    pluginIds,
  }
}

function isSkipList(value: unknown): value is Iterable<string> {
  return Array.isArray(value)
}
