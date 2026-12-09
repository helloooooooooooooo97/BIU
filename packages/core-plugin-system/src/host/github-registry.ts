import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { findRepoRoot } from '@biu/host-plugin-loader'
import { parsePluginLocalesRecord, type PluginLocaleBundles } from '@biu/host-hub'
import { hostPluginRegistryUrl } from '@biu/host-runtime/env'
import { buildZipArchiveAsync, parseZipArchiveAsync, type ZipEntry } from './zip.ts'
import { parseContributes, type StoreManifestContributes } from './plugin-manifest-io.ts'

export const ALLOWED_GITHUB_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])

const MAX_REMOTE_ZIP_BYTES = 16 * 1024 * 1024
const MAX_REGISTRY_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 5
const DEFAULT_TIMEOUT_MS = 20_000
const REGISTRY_CACHE_TTL_MS = 5 * 60_000

const SAFE_ID_RE = /^[a-z][a-z0-9-]{1,40}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const GITHUB_SEG_RE = /^[A-Za-z0-9._-]+$/

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

export type RegistryPluginEntry = {
  id: string
  name: string
  blurb: string
  version: string
  minAppVersion?: string
  author: string
  authorUrl: string
  license?: string
  repository: string
  /** 预打包成品 .zip 的 GitHub Release 下载地址（推荐：配合 sha256 强校验）。 */
  downloadUrl?: string
  /** 预打包成品 .zip 的 64 位小写 SHA-256 校验和；downloadUrl 存在时必填。 */
  sha256?: string
  /** 仓库/子目录来源（格式 owner/repo），适合 monorepo 源码包分发。 */
  repo?: string
  ref?: string
  subdir?: string
  tags: string[]
  hasWeb: boolean
  hasHost: boolean
  headless?: boolean
  contributes?: StoreManifestContributes
  locales?: PluginLocaleBundles
}

export type PluginRegistryDocument = {
  schemaVersion: number
  updatedAt: string
  registryUrl: string
  source: 'remote' | 'local-fallback'
  plugins: RegistryPluginEntry[]
}

export type ParsedGitHubPluginSource =
  | {
      kind: 'release-zip'
      url: string
      repo?: string
      ref?: string
    }
  | {
      kind: 'repo'
      owner: string
      repo: string
      ref?: string
      subdir?: string
      repoUrl: string
    }

let cachedAppVersion: string | null = null

export function readHostAppVersion(root = findRepoRoot()): string {
  if (cachedAppVersion) return cachedAppVersion
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }
    const v = String(pkg.version ?? '').trim()
    if (v) {
      cachedAppVersion = v
      return v
    }
  } catch {
    /* ignore */
  }
  return '0.1.0'
}

export function parseSemver(raw: string): [number, number, number] | null {
  const m = String(raw ?? '')
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** 判断当前宿主版本是否满足插件声明的 minAppVersion（SemVer 比较）。 */
export function isAppVersionCompatible(currentVersion: string, minAppVersion?: string | null): boolean {
  const min = String(minAppVersion ?? '').trim()
  if (!min) return true
  const curParsed = parseSemver(currentVersion)
  const minParsed = parseSemver(min)
  if (!curParsed || !minParsed) return true
  for (let i = 0; i < 3; i++) {
    if (curParsed[i]! > minParsed[i]!) return true
    if (curParsed[i]! < minParsed[i]!) return false
  }
  return true
}

export function assertAllowedGitHubUrl(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error(`无效的 GitHub URL：${rawUrl}`)
  }
  if (url.protocol !== 'https:') {
    throw new Error(`仅允许通过 HTTPS 访问 GitHub 资源：${rawUrl}`)
  }
  const host = url.hostname.toLowerCase()
  if (!ALLOWED_GITHUB_HOSTS.has(host)) {
    throw new Error(`不允许的主机名（仅支持 GitHub 官方域名）：${host}`)
  }
  return url
}

function normalizeSubdir(raw: string): string {
  const clean = raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
  if (!clean) return ''
  const parts = clean.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..' || p.includes('\0'))) {
    throw new Error(`非法的仓库子目录路径：${raw}`)
  }
  return parts.join('/')
}

/**
 * 解析 GitHub 插件来源：
 * - `owner/repo`、`owner/repo@ref`、`owner/repo/path/to/plugin`、`owner/repo@ref:path/to/plugin`
 * - `https://github.com/owner/repo`
 * - `https://github.com/owner/repo/tree/<ref>/<subdir>`
 * - `https://github.com/owner/repo/releases/download/<tag>/<file>.zip`
 * - `https://github.com/owner/repo/archive/...zip` / `https://codeload.github.com/...`
 */
export function parseGitHubPluginUrl(rawInput: string): ParsedGitHubPluginSource {
  const input = String(rawInput ?? '').trim()
  if (!input) throw new Error('请提供 GitHub 仓库、子目录或 Release .zip 链接')

  // 1. 简写形式：owner/repo[@ref][:subdir] 或 owner/repo/subdir
  if (!/^https?:\/\//i.test(input)) {
    const cleaned = input.replace(/^github:/i, '').replace(/\.git$/i, '')
    let repoPart = cleaned
    let ref: string | undefined
    let subdir = ''
    const colonIdx = cleaned.indexOf(':')
    if (colonIdx > 0) {
      repoPart = cleaned.slice(0, colonIdx)
      subdir = normalizeSubdir(cleaned.slice(colonIdx + 1))
    }
    const atIdx = repoPart.indexOf('@')
    if (atIdx > 0) {
      ref = repoPart.slice(atIdx + 1).trim() || undefined
      repoPart = repoPart.slice(0, atIdx)
    }
    const segs = repoPart.split('/').filter(Boolean)
    if (segs.length < 2) {
      throw new Error(`无法解析 GitHub 插件地址：${input}`)
    }
    const owner = segs[0]!
    const repo = segs[1]!.replace(/\.git$/i, '')
    if (!GITHUB_SEG_RE.test(owner) || !GITHUB_SEG_RE.test(repo)) {
      throw new Error(`非法的 GitHub 仓库名称：${owner}/${repo}`)
    }
    if (!subdir && segs.length > 2) {
      subdir = normalizeSubdir(segs.slice(2).join('/'))
    }
    return {
      kind: 'repo',
      owner,
      repo,
      ...(ref ? { ref } : {}),
      ...(subdir ? { subdir } : {}),
      repoUrl: `https://github.com/${owner}/${repo}`,
    }
  }

  const url = assertAllowedGitHubUrl(input)
  const host = url.hostname.toLowerCase()
  const pathSegs = url.pathname.split('/').filter(Boolean)

  // 2. codeload / release assets / .zip 直链
  if (
    host === 'codeload.github.com' ||
    host === 'objects.githubusercontent.com' ||
    host === 'release-assets.githubusercontent.com'
  ) {
    return { kind: 'release-zip', url: url.toString() }
  }

  if (host === 'github.com') {
    if (pathSegs.length < 2) throw new Error(`无效的 GitHub 仓库链接：${input}`)
    const owner = pathSegs[0]!
    const repo = pathSegs[1]!.replace(/\.git$/i, '')
    if (!GITHUB_SEG_RE.test(owner) || !GITHUB_SEG_RE.test(repo)) {
      throw new Error(`非法的 GitHub 仓库名称：${owner}/${repo}`)
    }
    const repoUrl = `https://github.com/${owner}/${repo}`

    // Release asset .zip 或 archive .zip
    if (
      (pathSegs[2] === 'releases' && pathSegs[3] === 'download' && pathSegs.length >= 6) ||
      (pathSegs[2] === 'archive' && url.pathname.toLowerCase().endsWith('.zip'))
    ) {
      return {
        kind: 'release-zip',
        url: url.toString(),
        repo: `${owner}/${repo}`,
        ref: pathSegs[2] === 'releases' ? decodeURIComponent(pathSegs[4]!) : undefined,
      }
    }

    // /tree/<ref>/<subdir...> 或 /blob/<ref>/<subdir...>/manifest.json
    if ((pathSegs[2] === 'tree' || pathSegs[2] === 'blob') && pathSegs.length >= 4) {
      const ref = decodeURIComponent(pathSegs[3]!)
      let tail = pathSegs.slice(4).map((s) => decodeURIComponent(s))
      if (pathSegs[2] === 'blob' && tail.length > 0 && tail[tail.length - 1]!.toLowerCase() === 'manifest.json') {
        tail = tail.slice(0, -1)
      }
      const subdir = tail.length ? normalizeSubdir(tail.join('/')) : ''
      return {
        kind: 'repo',
        owner,
        repo,
        ref,
        ...(subdir ? { subdir } : {}),
        repoUrl,
      }
    }

    // 仅仓库根路径 https://github.com/owner/repo
    if (pathSegs.length === 2) {
      return { kind: 'repo', owner, repo, repoUrl }
    }
  }

  if (url.pathname.toLowerCase().endsWith('.zip')) {
    return { kind: 'release-zip', url: url.toString() }
  }

  throw new Error(`不支持的 GitHub 插件链接格式：${input}`)
}

/** 仅允许访问 GitHub 白名单域名，手工跟踪重定向并对每一跳执行 SSRF/体积/超时校验。 */
export async function safeGitHubFetchBytes(
  rawUrl: string,
  opts?: { maxBytes?: number; timeoutMs?: number; fetcher?: FetchLike },
): Promise<Buffer> {
  const fetcher = opts?.fetcher ?? globalThis.fetch
  const maxBytes = opts?.maxBytes ?? MAX_REMOTE_ZIP_BYTES
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let currentUrl = assertAllowedGitHubUrl(rawUrl).toString()

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let res: Response
    try {
      res = await fetcher(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': 'BIU-PluginStore/1.0',
          accept: 'application/octet-stream, application/zip, application/json, */*',
        },
      })
    } catch (error) {
      clearTimeout(timer)
      if ((error as { name?: string })?.name === 'AbortError') {
        throw new Error(`从 GitHub 拉取超时（>${Math.round(timeoutMs / 1000)}s）：${currentUrl}`)
      }
      throw new Error(`从 GitHub 拉取失败：${error instanceof Error ? error.message : String(error)}`)
    }
    clearTimeout(timer)

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) throw new Error(`GitHub 重定向缺少 Location 头：${currentUrl}`)
      if (hop === MAX_REDIRECTS) throw new Error('GitHub 重定向次数过多')
      const next = new URL(loc, currentUrl).toString()
      currentUrl = assertAllowedGitHubUrl(next).toString()
      continue
    }

    if (!res.ok) {
      throw new Error(`GitHub 请求失败 (HTTP ${res.status})：${currentUrl}`)
    }

    const contentLen = Number(res.headers.get('content-length') ?? 0)
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      throw new Error(`远程文件体积超限（上限 ${Math.round(maxBytes / (1024 * 1024))} MB）`)
    }

    const arrayBuf = await res.arrayBuffer()
    const buf = Buffer.from(arrayBuf)
    if (buf.length > maxBytes) {
      throw new Error(`远程文件体积超限（上限 ${Math.round(maxBytes / (1024 * 1024))} MB）`)
    }
    return buf
  }
  throw new Error('GitHub 请求超过最大重定向次数')
}

export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function normalizeRegistryEntry(raw: unknown): RegistryPluginEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = String(r.id ?? '').trim()
  const name = String(r.name ?? '').trim()
  if (!SAFE_ID_RE.test(id) || !name) return null
  const blurb = String(r.blurb ?? r.description ?? '').trim() || name
  const version = String(r.version ?? '1.0.0').trim() || '1.0.0'
  const minAppVersion = String(r.minAppVersion ?? '').trim() || undefined
  const author = String(r.author ?? '').trim()
  const authorUrl = String(r.authorUrl ?? '').trim()
  const license = String(r.license ?? '').trim() || undefined
  const downloadUrl = String(r.downloadUrl ?? '').trim() || undefined
  const sha256 = String(r.sha256 ?? '').trim().toLowerCase() || undefined
  const repo = String(r.repo ?? '').trim() || undefined
  const ref = String(r.ref ?? '').trim() || undefined
  const subdir = String(r.subdir ?? '').trim() ? normalizeSubdir(String(r.subdir)) : undefined
  const repository =
    String(r.repository ?? '').trim() ||
    (repo ? `https://github.com/${repo.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '')}` : '') ||
    authorUrl
  if (!downloadUrl && !repo) return null
  if (downloadUrl) {
    try {
      assertAllowedGitHubUrl(downloadUrl)
    } catch {
      return null
    }
  }
  if (sha256 && !SHA256_RE.test(sha256)) return null
  const tags = Array.isArray(r.tags) ? [...new Set(r.tags.map((t) => String(t).trim()).filter(Boolean))] : []
  const hasWeb = r.hasWeb !== false
  const hasHost = r.hasHost === true
  const headless = r.headless === true ? true : undefined
  const contributes = parseContributes(r.contributes)
  const locales = parsePluginLocalesRecord(r.locales)
  return {
    id,
    name,
    blurb,
    version,
    ...(minAppVersion ? { minAppVersion } : {}),
    author,
    authorUrl,
    ...(license ? { license } : {}),
    repository,
    ...(downloadUrl ? { downloadUrl } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(repo ? { repo } : {}),
    ...(ref ? { ref } : {}),
    ...(subdir ? { subdir } : {}),
    tags,
    hasWeb,
    hasHost,
    ...(headless ? { headless } : {}),
    ...(contributes ? { contributes } : {}),
    ...(locales ? { locales } : {}),
  }
}

export function parseRegistryDocument(
  raw: unknown,
  registryUrl: string,
  source: 'remote' | 'local-fallback',
): PluginRegistryDocument {
  if (!raw || typeof raw !== 'object') {
    throw new Error('plugins-registry.json 必须是 JSON 对象或数组')
  }
  const listRaw = Array.isArray(raw) ? raw : (raw as { plugins?: unknown }).plugins
  if (!Array.isArray(listRaw)) {
    throw new Error('plugins-registry.json 缺少 plugins 数组')
  }
  const seen = new Set<string>()
  const plugins: RegistryPluginEntry[] = []
  for (const item of listRaw) {
    const parsed = normalizeRegistryEntry(item)
    if (!parsed || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    plugins.push(parsed)
  }
  const doc = Array.isArray(raw) ? {} : (raw as { schemaVersion?: unknown; updatedAt?: unknown })
  return {
    schemaVersion: Number(doc.schemaVersion) || 1,
    updatedAt: String(doc.updatedAt ?? '').trim(),
    registryUrl,
    source,
    plugins,
  }
}

let registryCache: { url: string; fetchedAt: number; doc: PluginRegistryDocument } | null = null

export function clearGitHubRegistryCache() {
  registryCache = null
}

export async function fetchGitHubPluginRegistry(opts?: {
  url?: string
  refresh?: boolean
  localFallbackPath?: string
  fetcher?: FetchLike
}): Promise<PluginRegistryDocument> {
  const url = String(opts?.url ?? hostPluginRegistryUrl()).trim()
  const now = Date.now()
  if (
    !opts?.refresh &&
    !opts?.fetcher &&
    registryCache &&
    registryCache.url === url &&
    now - registryCache.fetchedAt < REGISTRY_CACHE_TTL_MS
  ) {
    return registryCache.doc
  }

  try {
    const bytes = await safeGitHubFetchBytes(url, {
      maxBytes: MAX_REGISTRY_BYTES,
      timeoutMs: 12_000,
      fetcher: opts?.fetcher,
    })
    const parsed = parseRegistryDocument(JSON.parse(bytes.toString('utf8')), url, 'remote')
    if (!opts?.fetcher) {
      registryCache = { url, fetchedAt: now, doc: parsed }
    }
    return parsed
  } catch (remoteErr) {
    const localPath = opts?.localFallbackPath ?? join(findRepoRoot(), 'plugins-registry.json')
    if (localPath) {
      try {
        const localRaw = JSON.parse(await readFile(localPath, 'utf8'))
        const fallbackDoc = parseRegistryDocument(localRaw, url, 'local-fallback')
        if (!opts?.fetcher) {
          registryCache = { url, fetchedAt: now, doc: fallbackDoc }
        }
        return fallbackDoc
      } catch {
        /* ignore missing or corrupted local fallback */
      }
    }
    throw remoteErr
  }
}

async function extractSubdirZip(archiveBuf: Buffer, subdir: string, repoUrl: string): Promise<Buffer> {
  const rawEntries = await parseZipArchiveAsync(archiveBuf)
  if (rawEntries.length === 0) throw new Error('GitHub 归档压缩包为空')

  // GitHub codeload zip 顶层总是 <repo>-<ref>/，先剥离第一层目录
  const firstSegs = new Set(rawEntries.map((e) => e.path.split('/')[0] ?? ''))
  let entries = rawEntries
  if (firstSegs.size === 1) {
    const topPrefix = `${[...firstSegs][0]}/`
    if (rawEntries.every((e) => e.path.startsWith(topPrefix))) {
      entries = rawEntries
        .map((e) => ({ path: e.path.slice(topPrefix.length), data: e.data }))
        .filter((e) => e.path)
    }
  }

  if (subdir) {
    const subPrefix = `${subdir}/`
    entries = entries
      .filter((e) => e.path.startsWith(subPrefix))
      .map((e) => ({ path: e.path.slice(subPrefix.length), data: e.data }))
      .filter((e) => e.path)
    if (entries.length === 0) {
      throw new Error(`GitHub 仓库中未找到指定插件目录：${subdir}`)
    }
  }

  const manifestIdx = entries.findIndex((e) => e.path.toLowerCase() === 'manifest.json')
  if (manifestIdx < 0) {
    throw new Error(
      subdir
        ? `目录 ${subdir} 下缺少 manifest.json，不是合法的 BIU 插件包`
        : 'GitHub 仓库根目录缺少 manifest.json；若是多插件仓库请传入 /tree/<分支>/<插件子目录> 链接',
    )
  }

  // 自动补充 repository / authorUrl 溯源信息（不覆盖原声明）
  const outEntries: ZipEntry[] = entries.map((item, idx) => {
    if (idx !== manifestIdx) return item
    try {
      const obj = JSON.parse(item.data.toString('utf8')) as Record<string, unknown>
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        let changed = false
        if (!obj.repository && repoUrl) {
          obj.repository = repoUrl
          changed = true
        }
        if (!obj.authorUrl && repoUrl) {
          obj.authorUrl = repoUrl
          changed = true
        }
        if (changed) {
          return { path: 'manifest.json', data: Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, 'utf8') }
        }
      }
    } catch {
      /* 让后续 importPluginZip 报精确 JSON 错误 */
    }
    return item
  })

  return buildZipArchiveAsync(outEntries)
}

/**
 * 从 GitHub 链接或商店索引条目下载标准插件 ZIP（支持 Release 成品包 SHA-256 强校验 + 仓库/子目录提取）。
 */
export async function fetchGitHubPluginZip(
  source: string | RegistryPluginEntry,
  opts?: {
    expectedSha256?: string
    requireSha256?: boolean
    fetcher?: FetchLike
  },
): Promise<{
  zipBuffer: Buffer
  sha256: string
  resolvedUrl: string
  fromPrebuiltRelease: boolean
}> {
  const expected = String(
    opts?.expectedSha256 ?? (typeof source === 'string' ? '' : source.sha256 ?? ''),
  )
    .trim()
    .toLowerCase()
  if (expected && !SHA256_RE.test(expected)) {
    throw new Error('sha256 必须是 64 位十六进制字符串')
  }

  // 1. 商店索引条目带预打包 Release .zip
  if (typeof source !== 'string' && source.downloadUrl) {
    if (opts?.requireSha256 !== false && !expected) {
      throw new Error(`公共商店条目 ${source.id} 缺少必需的 sha256 校验和，拒绝安装`)
    }
    const zipBuffer = await safeGitHubFetchBytes(source.downloadUrl, { fetcher: opts?.fetcher })
    const actual = sha256Hex(zipBuffer)
    if (expected && actual !== expected) {
      throw new Error(`插件包 SHA-256 校验失败（期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…），已拒绝安装`)
    }
    return { zipBuffer, sha256: actual, resolvedUrl: source.downloadUrl, fromPrebuiltRelease: true }
  }

  const parsed: ParsedGitHubPluginSource =
    typeof source === 'string'
      ? parseGitHubPluginUrl(source)
      : (() => {
          const base = parseGitHubPluginUrl(source.repo || source.repository)
          if (base.kind !== 'repo') return base
          return {
            ...base,
            ...(source.ref ? { ref: source.ref } : {}),
            ...(source.subdir ? { subdir: source.subdir } : {}),
          }
        })()

  // 2. 直接是 Release / Archive .zip
  if (parsed.kind === 'release-zip') {
    if (opts?.requireSha256 && !expected) {
      throw new Error('缺少必需的 sha256 校验和，拒绝安装')
    }
    const zipBuffer = await safeGitHubFetchBytes(parsed.url, { fetcher: opts?.fetcher })
    const actual = sha256Hex(zipBuffer)
    if (expected && actual !== expected) {
      throw new Error(`插件包 SHA-256 校验失败（期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…），已拒绝安装`)
    }
    return { zipBuffer, sha256: actual, resolvedUrl: parsed.url, fromPrebuiltRelease: true }
  }

  // 3. GitHub 仓库或子目录：经 codeload.github.com 拉取 ZIP 并提取目标目录
  const refsToTry = parsed.ref ? [parsed.ref] : ['main', 'master']
  let lastError: unknown = null
  for (const ref of refsToTry) {
    const archiveUrl = `https://codeload.github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/zip/${encodeURIComponent(ref)}`
    try {
      const archiveBuf = await safeGitHubFetchBytes(archiveUrl, { fetcher: opts?.fetcher })
      const archiveHash = sha256Hex(archiveBuf)
      if (expected && archiveHash !== expected) {
        const extracted = await extractSubdirZip(archiveBuf, parsed.subdir ?? '', parsed.repoUrl)
        const extractedHash = sha256Hex(extracted)
        if (extractedHash !== expected) {
          throw new Error(`插件包 SHA-256 校验失败（期望 ${expected.slice(0, 12)}…，实际 ${extractedHash.slice(0, 12)}…），已拒绝安装`)
        }
        return { zipBuffer: extracted, sha256: extractedHash, resolvedUrl: archiveUrl, fromPrebuiltRelease: false }
      }
      const zipBuffer = await extractSubdirZip(archiveBuf, parsed.subdir ?? '', parsed.repoUrl)
      return {
        zipBuffer,
        sha256: sha256Hex(zipBuffer),
        resolvedUrl: archiveUrl,
        fromPrebuiltRelease: false,
      }
    } catch (err) {
      lastError = err
      // 明确是业务校验错误（如缺 manifest.json / SHA-256 不匹配）时直接抛出，不再试下一个分支名
      const msg = err instanceof Error ? err.message : String(err)
      if (!/HTTP 404/.test(msg)) throw err
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`无法从 GitHub 拉取仓库：${parsed.repoUrl}`)
}
