/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import {
  clearGitHubRegistryCache,
  fetchGitHubPluginRegistry,
  fetchGitHubPluginZip,
  isAppVersionCompatible,
  parseGitHubPluginUrl,
  safeGitHubFetchBytes,
  sha256Hex,
  type FetchLike,
  type RegistryPluginEntry,
} from './github-registry.ts'
import { PluginStoreService } from './store.ts'
import { buildZipArchiveAsync, parseZipArchiveAsync } from './zip.ts'

function stubHub(ctx: Context) {
  const adopted = new Map<string, { id: string; web?: string }>()
  Object.defineProperty(ctx, 'hub', {
    configurable: true,
    value: {
      snapshot: () => ({
        plugins: [...adopted.values()].map((row) => ({ ...row, enabled: true, state: 'active' })),
      }),
      adopt: async (entry: { id: string; web?: string }) => {
        adopted.set(entry.id, { id: entry.id, web: entry.web })
      },
      drop: async (id: string) => {
        adopted.delete(id)
      },
    },
  })
  return { adopted }
}

function makePrebuiltPluginZip(opts: {
  id: string
  name?: string
  version?: string
  minAppVersion?: string
  builtin?: boolean
  includeHost?: boolean
}) {
  const manifest: Record<string, unknown> = {
    id: opts.id,
    name: opts.name ?? opts.id,
    blurb: 'GitHub 测试插件',
    version: opts.version ?? '1.0.0',
    ...(opts.minAppVersion ? { minAppVersion: opts.minAppVersion } : {}),
    ...(opts.builtin ? { builtin: true } : {}),
    headless: true,
    contributes: { blocks: [], views: [] },
  }
  const entries = [
    { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    {
      path: 'web.js',
      data: Buffer.from(`export const name = ${JSON.stringify(opts.id)}; export function apply() {}\n`, 'utf8'),
    },
  ]
  if (opts.includeHost) {
    entries.push({
      path: 'host.js',
      data: Buffer.from(`export const name = ${JSON.stringify(opts.id)}; export function apply() {}\n`, 'utf8'),
    })
  }
  return buildZipArchiveAsync(entries)
}

function makeRepoSubdirArchiveZip(opts: {
  topDir: string
  subdir?: string
  id: string
  builtin?: boolean
  includeHostSource?: boolean
}) {
  const prefix = opts.subdir ? `${opts.topDir}/${opts.subdir}/` : `${opts.topDir}/`
  const manifest: Record<string, unknown> = {
    id: opts.id,
    name: `Repo ${opts.id}`,
    blurb: '来自 GitHub 子目录源码',
    version: '1.2.0',
    headless: true,
    ...(opts.builtin ? { builtin: true } : {}),
  }
  const entries = [
    { path: `${opts.topDir}/README.md`, data: Buffer.from('# Repo root\n', 'utf8') },
    { path: `${prefix}manifest.json`, data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    {
      path: `${prefix}web/index.tsx`,
      data: Buffer.from(`export const name = ${JSON.stringify(opts.id)}\nexport function apply() {}\n`, 'utf8'),
    },
  ]
  if (opts.includeHostSource) {
    entries.push({
      path: `${prefix}host/index.ts`,
      data: Buffer.from(`export const name = ${JSON.stringify(opts.id)}\nexport function apply() {}\n`, 'utf8'),
    })
  }
  return buildZipArchiveAsync(entries)
}

test('parseGitHubPluginUrl parses shorthand, tree/blob subdir, release zip, codeload, and rejects non-GitHub URLs', () => {
  assert.deepEqual(parseGitHubPluginUrl('alice/biu-hello'), {
    kind: 'repo',
    owner: 'alice',
    repo: 'biu-hello',
    repoUrl: 'https://github.com/alice/biu-hello',
  })

  assert.deepEqual(parseGitHubPluginUrl('alice/biu-monorepo@v2.0:plugins/weather'), {
    kind: 'repo',
    owner: 'alice',
    repo: 'biu-monorepo',
    ref: 'v2.0',
    subdir: 'plugins/weather',
    repoUrl: 'https://github.com/alice/biu-monorepo',
  })

  assert.deepEqual(parseGitHubPluginUrl('alice/biu-monorepo/.plugin-dev/page-toc'), {
    kind: 'repo',
    owner: 'alice',
    repo: 'biu-monorepo',
    subdir: '.plugin-dev/page-toc',
    repoUrl: 'https://github.com/alice/biu-monorepo',
  })

  assert.deepEqual(
    parseGitHubPluginUrl('https://github.com/helloooooooooooooo97/BIU/tree/main/.plugin-dev/page-toc'),
    {
      kind: 'repo',
      owner: 'helloooooooooooooo97',
      repo: 'BIU',
      ref: 'main',
      subdir: '.plugin-dev/page-toc',
      repoUrl: 'https://github.com/helloooooooooooooo97/BIU',
    },
  )

  assert.deepEqual(
    parseGitHubPluginUrl(
      'https://github.com/helloooooooooooooo97/BIU/blob/main/.plugin-dev/page-toc/manifest.json',
    ),
    {
      kind: 'repo',
      owner: 'helloooooooooooooo97',
      repo: 'BIU',
      ref: 'main',
      subdir: '.plugin-dev/page-toc',
      repoUrl: 'https://github.com/helloooooooooooooo97/BIU',
    },
  )

  assert.deepEqual(
    parseGitHubPluginUrl('https://github.com/alice/biu-hello/releases/download/v1.0.0/biu-hello-1.0.0.zip'),
    {
      kind: 'release-zip',
      url: 'https://github.com/alice/biu-hello/releases/download/v1.0.0/biu-hello-1.0.0.zip',
      repo: 'alice/biu-hello',
      ref: 'v1.0.0',
    },
  )

  assert.deepEqual(parseGitHubPluginUrl('https://codeload.github.com/alice/biu-hello/zip/main'), {
    kind: 'release-zip',
    url: 'https://codeload.github.com/alice/biu-hello/zip/main',
  })

  assert.throws(() => parseGitHubPluginUrl('http://github.com/alice/biu-hello'), /仅允许通过 HTTPS/)
  assert.throws(() => parseGitHubPluginUrl('https://evil.example.com/plugin.zip'), /不允许的主机名/)
  assert.throws(() => parseGitHubPluginUrl('alice/biu-monorepo:../etc/passwd'), /非法的仓库子目录路径/)
})

test('isAppVersionCompatible compares SemVer cleanly', () => {
  assert.equal(isAppVersionCompatible('0.1.1', '0.1.0'), true)
  assert.equal(isAppVersionCompatible('0.1.1', '0.1.1'), true)
  assert.equal(isAppVersionCompatible('0.1.1', 'v0.1.1'), true)
  assert.equal(isAppVersionCompatible('0.1.1', '0.2.0'), false)
  assert.equal(isAppVersionCompatible('0.1.1', '1.0.0'), false)
  assert.equal(isAppVersionCompatible('0.1.1', ''), true)
})

test('safeGitHubFetchBytes blocks SSRF redirects and oversize responses', async () => {
  const ssrfFetcher: FetchLike = async (url) => {
    const s = String(url)
    if (s.includes('github.com')) {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/secret' } })
    }
    return new Response('should-not-reach', { status: 200 })
  }
  await assert.rejects(
    () => safeGitHubFetchBytes('https://github.com/alice/demo/releases/download/v1/demo.zip', { fetcher: ssrfFetcher }),
    /仅允许通过 HTTPS/,
  )

  const evilRedirectFetcher: FetchLike = async () =>
    new Response(null, { status: 302, headers: { location: 'https://evil.example.com/payload.zip' } })
  await assert.rejects(
    () =>
      safeGitHubFetchBytes('https://github.com/alice/demo/releases/download/v1/demo.zip', {
        fetcher: evilRedirectFetcher,
      }),
    /不允许的主机名/,
  )

  // 允许跳转到 GitHub release-assets / objects 域名，并校验体积上限
  const allowedRedirectFetcher: FetchLike = async (url) => {
    const s = String(url)
    if (s.startsWith('https://github.com/')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://release-assets.githubusercontent.com/pkg.zip' },
      })
    }
    return new Response(Buffer.alloc(2048, 1), { status: 200 })
  }
  const okBuf = await safeGitHubFetchBytes('https://github.com/alice/demo/releases/download/v1/demo.zip', {
    maxBytes: 4096,
    fetcher: allowedRedirectFetcher,
  })
  assert.equal(okBuf.length, 2048)

  await assert.rejects(
    () =>
      safeGitHubFetchBytes('https://github.com/alice/demo/releases/download/v1/demo.zip', {
        maxBytes: 1024,
        fetcher: allowedRedirectFetcher,
      }),
    /体积超限/,
  )
})

test('fetchGitHubPluginRegistry parses remote registry and falls back to repo plugins-registry.json when offline', async () => {
  clearGitHubRegistryCache()
  const remoteDoc = {
    schemaVersion: 1,
    updatedAt: '2026-12-01',
    plugins: [
      {
        id: 'hello-store',
        name: 'Hello Store',
        blurb: 'Remote item',
        version: '1.0.0',
        author: 'Alice',
        authorUrl: 'https://github.com/alice',
        repository: 'https://github.com/alice/hello-store',
        repo: 'alice/hello-store',
        tags: ['demo'],
        hasWeb: true,
        hasHost: false,
      },
      // 非 GitHub downloadUrl 应被静默过滤
      {
        id: 'evil-item',
        name: 'Evil',
        blurb: 'Bad host',
        version: '1.0.0',
        downloadUrl: 'https://evil.example.com/a.zip',
        sha256: 'a'.repeat(64),
      },
    ],
  }
  const remote = await fetchGitHubPluginRegistry({
    url: 'https://raw.githubusercontent.com/alice/biu-reg/main/plugins-registry.json',
    fetcher: async () => new Response(JSON.stringify(remoteDoc), { status: 200 }),
  })
  assert.equal(remote.source, 'remote')
  assert.equal(remote.plugins.length, 1)
  assert.equal(remote.plugins[0]?.id, 'hello-store')

  // 远端网络失败时回退到本地仓库 plugins-registry.json
  const fallback = await fetchGitHubPluginRegistry({
    url: 'https://raw.githubusercontent.com/helloooooooooooooo97/BIU/main/plugins-registry.json',
    fetcher: async () => {
      throw new Error('network down')
    },
  })
  assert.equal(fallback.source, 'local-fallback')
  assert.ok(fallback.plugins.length >= 5)
  assert.ok(fallback.plugins.some((p) => p.id === 'page-excalidraw'))
  for (const removed of ['arena-rogue', 'page-toc', 'page-code-runner', 'page-terminal', 'page-html-blocks']) {
    assert.equal(fallback.plugins.some((p) => p.id === removed), false, `${removed} should not be in plugins-registry.json`)
  }
})

test('fetchGitHubPluginZip enforces SHA-256 on prebuilt release zip and extracts repo subdir with repository metadata', async () => {
  const prebuiltZip = await makePrebuiltPluginZip({ id: 'hello-zip', version: '1.0.0' })
  const validSha = sha256Hex(prebuiltZip)
  const entry: RegistryPluginEntry = {
    id: 'hello-zip',
    name: 'Hello Zip',
    blurb: 'Prebuilt release',
    version: '1.0.0',
    author: 'Alice',
    authorUrl: 'https://github.com/alice',
    repository: 'https://github.com/alice/hello-zip',
    downloadUrl: 'https://github.com/alice/hello-zip/releases/download/v1.0.0/hello-zip.zip',
    sha256: validSha,
    tags: [],
    hasWeb: true,
    hasHost: false,
  }
  const fetcher: FetchLike = async () => new Response(new Uint8Array(prebuiltZip), { status: 200 })

  // 1. 合法 SHA-256 通过
  const ok = await fetchGitHubPluginZip(entry, { fetcher })
  assert.equal(ok.sha256, validSha)
  assert.equal(ok.fromPrebuiltRelease, true)

  // 2. 缺少 SHA-256 拒绝（公共商店预打包默认强校验）
  await assert.rejects(
    () => fetchGitHubPluginZip({ ...entry, sha256: undefined }, { fetcher }),
    /缺少必需的 sha256/,
  )

  // 3. SHA-256 不匹配拒绝
  await assert.rejects(
    () => fetchGitHubPluginZip({ ...entry, sha256: '0'.repeat(64) }, { fetcher }),
    /SHA-256 校验失败/,
  )

  // 4. 仓库子目录 archive 提取（自动尝试 main -> master，且回填 repository）
  const repoArchive = await makeRepoSubdirArchiveZip({
    topDir: 'monorepo-master',
    subdir: 'plugins/sub-demo',
    id: 'sub-demo',
  })
  const triedUrls: string[] = []
  const repoFetcher: FetchLike = async (url) => {
    const s = String(url)
    triedUrls.push(s)
    if (s.endsWith('/zip/main')) return new Response('Not Found', { status: 404 })
    return new Response(new Uint8Array(repoArchive), { status: 200 })
  }
  const extracted = await fetchGitHubPluginZip('alice/monorepo/plugins/sub-demo', { fetcher: repoFetcher })
  assert.equal(extracted.fromPrebuiltRelease, false)
  assert.deepEqual(triedUrls, [
    'https://codeload.github.com/alice/monorepo/zip/main',
    'https://codeload.github.com/alice/monorepo/zip/master',
  ])
  const entries = await parseZipArchiveAsync(extracted.zipBuffer)
  const manifestEntry = entries.find((e) => e.path === 'manifest.json')
  assert.ok(manifestEntry)
  const manifestObj = JSON.parse(manifestEntry.data.toString('utf8')) as Record<string, unknown>
  assert.equal(manifestObj.id, 'sub-demo')
  assert.equal(manifestObj.repository, 'https://github.com/alice/monorepo')
})

test('PluginStoreService installs from GitHub registry, imports from GitHub subdir, strips untrusted builtin, and enforces minAppVersion & cloud host guard', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-gh-store-'))
  const prevOnline = process.env.BIU_ONLINE
  try {
    delete process.env.BIU_ONLINE
    const ctx = new Context()
    const { adopted } = stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, '.plugin', 'store.json'),
      join(dir, '.plugin-dev'),
      join(dir, '.plugin-versions'),
    )

    const prebuiltZip = await makePrebuiltPluginZip({
      id: 'gh-prebuilt',
      name: 'GitHub 成品插件',
      version: '1.0.0',
      minAppVersion: '0.1.0',
      builtin: true, // 尝试伪造 builtin: true，必须被剥离
    })
    const prebuiltSha = sha256Hex(prebuiltZip)
    const incompatibleZip = await makePrebuiltPluginZip({
      id: 'gh-future',
      name: '未来版本插件',
      version: '2.0.0',
      minAppVersion: '99.0.0',
    })
    const incompatibleSha = sha256Hex(incompatibleZip)
    const hostZip = await makePrebuiltPluginZip({
      id: 'gh-host-only',
      name: '带服务端插件',
      version: '1.0.0',
      includeHost: true,
    })
    const hostSha = sha256Hex(hostZip)
    const subdirArchive = await makeRepoSubdirArchiveZip({
      topDir: 'community-main',
      subdir: 'plugins/gh-subdir',
      id: 'gh-subdir',
      builtin: true,
    })

    const registryPayload = {
      schemaVersion: 1,
      updatedAt: '2026-12-01',
      plugins: [
        {
          id: 'gh-prebuilt',
          name: 'GitHub 成品插件',
          blurb: '预打包 Release 演示',
          version: '1.0.0',
          minAppVersion: '0.1.0',
          author: 'Alice',
          authorUrl: 'https://github.com/alice',
          repository: 'https://github.com/alice/gh-prebuilt',
          downloadUrl: 'https://github.com/alice/gh-prebuilt/releases/download/v1.0.0/gh-prebuilt.zip',
          sha256: prebuiltSha,
          tags: ['demo'],
          hasWeb: true,
          hasHost: false,
        },
        {
          id: 'gh-future',
          name: '未来版本插件',
          blurb: '要求高版本 BIU',
          version: '2.0.0',
          minAppVersion: '99.0.0',
          author: 'Alice',
          authorUrl: 'https://github.com/alice',
          repository: 'https://github.com/alice/gh-future',
          downloadUrl: 'https://github.com/alice/gh-future/releases/download/v2.0.0/gh-future.zip',
          sha256: incompatibleSha,
          tags: ['future'],
          hasWeb: true,
          hasHost: false,
        },
        {
          id: 'gh-host-only',
          name: '带服务端插件',
          blurb: '包含 host.js',
          version: '1.0.0',
          author: 'Alice',
          authorUrl: 'https://github.com/alice',
          repository: 'https://github.com/alice/gh-host-only',
          downloadUrl: 'https://github.com/alice/gh-host-only/releases/download/v1.0.0/gh-host-only.zip',
          sha256: hostSha,
          tags: ['host'],
          hasWeb: true,
          hasHost: true,
        },
      ],
    }

    const fetcher: FetchLike = async (url) => {
      const s = String(url)
      if (s.includes('plugins-registry.json')) {
        return new Response(JSON.stringify(registryPayload), { status: 200 })
      }
      if (s.includes('gh-prebuilt.zip')) return new Response(new Uint8Array(prebuiltZip), { status: 200 })
      if (s.includes('gh-future.zip')) return new Response(new Uint8Array(incompatibleZip), { status: 200 })
      if (s.includes('gh-host-only.zip')) return new Response(new Uint8Array(hostZip), { status: 200 })
      if (s.includes('codeload.github.com/alice/community/zip/main')) {
        return new Response(new Uint8Array(subdirArchive), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }

    // 1. 列出公共市场（含兼容性标记）
    const market = await store.listPublicMarketplace({
      registryUrl: 'https://raw.githubusercontent.com/alice/reg/main/plugins-registry.json',
      fetcher,
    })
    assert.equal(market.registrySource, 'remote')
    const prebuiltItem = market.items.find((i) => i.id === 'gh-prebuilt')
    const futureItem = market.items.find((i) => i.id === 'gh-future')
    assert.equal(prebuiltItem?.compatible, true)
    assert.equal(prebuiltItem?.installed, false)
    assert.equal(futureItem?.compatible, false)
    assert.match(futureItem?.incompatibleReason ?? '', /BIU >= 99\.0\.0/)

    // 2. 从商店一键安装成品包（自动启动且伪造 builtin 被剥离）
    const installed = await store.installFromRegistry('gh-prebuilt', {
      registryUrl: 'https://raw.githubusercontent.com/alice/reg/main/plugins-registry.json',
      fetcher,
    })
    assert.equal(installed.id, 'gh-prebuilt')
    assert.equal(installed.source, 'github')
    if (installed.source === 'github') {
      assert.equal(installed.sha256, prebuiltSha)
    }
    assert.equal(adopted.has('gh-prebuilt'), true)
    const installedManifest = JSON.parse(readFileSync(join(dir, '.plugin', 'gh-prebuilt', 'manifest.json'), 'utf8'))
    assert.equal(installedManifest.builtin, undefined)

    // 3. minAppVersion 不兼容的插件拒绝安装
    await assert.rejects(
      () =>
        store.installFromRegistry('gh-future', {
          registryUrl: 'https://raw.githubusercontent.com/alice/reg/main/plugins-registry.json',
          fetcher,
        }),
      /BIU >= 99\.0\.0/,
    )

    // 4. 从 GitHub 仓库子目录导入源码插件（自动编译打包并启动，且剥离伪造 builtin）
    const fromSubdir = await store.importFromGitHub({
      url: 'https://github.com/alice/community/tree/main/plugins/gh-subdir',
      fetcher,
    })
    assert.equal(fromSubdir.id, 'gh-subdir')
    assert.equal(fromSubdir.fromPrebuiltRelease, false)
    assert.equal(existsSync(join(dir, '.plugin', 'gh-subdir', 'web.js')), true)
    assert.equal(adopted.has('gh-subdir'), true)
    const subdirManifest = JSON.parse(readFileSync(join(dir, '.plugin', 'gh-subdir', 'manifest.json'), 'utf8'))
    assert.equal(subdirManifest.builtin, undefined)
    assert.equal(subdirManifest.repository, 'https://github.com/alice/community')

    // 5. 云端模式（BIU_ONLINE=1）下，包含 host.js 的 GitHub 插件被标记不兼容且拒绝安装
    process.env.BIU_ONLINE = '1'
    const cloudMarket = await store.listPublicMarketplace({
      registryUrl: 'https://raw.githubusercontent.com/alice/reg/main/plugins-registry.json',
      fetcher,
    })
    const hostItem = cloudMarket.items.find((i) => i.id === 'gh-host-only')
    assert.equal(hostItem?.compatible, false)
    assert.match(hostItem?.incompatibleReason ?? '', /桌面端/)
    await assert.rejects(
      () =>
        store.installFromRegistry('gh-host-only', {
          registryUrl: 'https://raw.githubusercontent.com/alice/reg/main/plugins-registry.json',
          fetcher,
        }),
      /禁止.*host\.js/,
    )
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await rm(dir, { recursive: true, force: true })
  }
})
