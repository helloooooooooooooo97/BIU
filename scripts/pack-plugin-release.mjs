#!/usr/bin/env node
/**
 * 将 .plugin-dev/<id>/ 打包为符合 BIU 公共插件商店标准的预打包成品 .zip，
 * 计算 SHA-256 并输出可直接提交 PR 到 plugins-registry.json 的索引条目。
 *
 * 用法：
 *   npx tsx scripts/pack-plugin-release.mjs <plugin-id> [--out release-plugins] [--version 1.0.0] [--download-url https://github.com/...]
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HOST_ENTRIES,
  WEB_ENTRIES,
  bundleAndVerifyWebEntry,
  bundleStoreEntry,
  findEntry,
  parseStoreManifest,
  requireDeclaredShell,
} from '../packages/core-plugin-system/src/host/plugin-create.ts'
import { buildZipArchive } from '../packages/core-plugin-system/src/host/zip.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const args = { id: '', outDir: join(root, 'release-plugins'), version: '', downloadUrl: '', includeHost: false }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--') && !args.id) {
      args.id = token
    } else if (token === '--out' && argv[i + 1]) {
      args.outDir = resolve(argv[++i])
    } else if (token === '--version' && argv[i + 1]) {
      args.version = argv[++i]
    } else if (token === '--download-url' && argv[i + 1]) {
      args.downloadUrl = argv[++i]
    } else if (token === '--include-host') {
      args.includeHost = true
    }
  }
  return args
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.id) {
    console.error('Usage: npx tsx scripts/pack-plugin-release.mjs <plugin-id> [--out dir] [--version 1.0.0] [--download-url url] [--include-host]')
    process.exit(1)
  }
  const sandbox = join(root, '.plugin-dev', opts.id)
  const manifestFile = join(sandbox, 'manifest.json')
  if (!existsSync(manifestFile)) {
    throw new Error(`sandbox manifest.json not found: ${manifestFile}`)
  }
  const raw = JSON.parse(readFileSync(manifestFile, 'utf8'))
  const manifest = parseStoreManifest({
    ...raw,
    ...(opts.version ? { version: opts.version } : {}),
  })
  const webEntry = findEntry(sandbox, WEB_ENTRIES)
  const hostEntry = findEntry(sandbox, HOST_ENTRIES)
  if (!webEntry && !hostEntry) throw new Error('sandbox needs web/index.tsx or host/index.ts')
  requireDeclaredShell(raw.shell, Boolean(webEntry), 'pack-plugin-release', Boolean(manifest.headless))

  const entries = []
  let blocks = []
  if (webEntry) {
    const built = await bundleAndVerifyWebEntry(webEntry, { id: manifest.id, headless: manifest.headless })
    blocks = built.report.blocks
    entries.push({ path: `${manifest.id}/web.js`, data: Buffer.from(built.code, 'utf8') })
  }
  if (hostEntry && opts.includeHost) {
    const hostCode = await bundleStoreEntry(hostEntry, 'host')
    entries.push({ path: `${manifest.id}/host.js`, data: Buffer.from(hostCode, 'utf8') })
  }
  const finalManifest = {
    ...manifest,
    version: manifest.version || '1.0.0',
    minAppVersion: manifest.minAppVersion || '0.1.0',
    ...(blocks.length > 0 && !manifest.tags.includes('page') ? { tags: [...manifest.tags, 'page'] } : {}),
    contributes: manifest.contributes || {
      ...(blocks.length > 0 ? { blocks } : {}),
      ...(!manifest.headless && webEntry ? { window: true } : {}),
    },
  }
  delete finalManifest.builtin
  entries.unshift({
    path: `${manifest.id}/manifest.json`,
    data: Buffer.from(`${JSON.stringify(finalManifest, null, 2)}\n`, 'utf8'),
  })
  const readmeFile = join(sandbox, 'README.md')
  if (existsSync(readmeFile)) {
    entries.push({ path: `${manifest.id}/README.md`, data: readFileSync(readmeFile) })
  }

  const zipBuf = buildZipArchive(entries)
  const sha256 = createHash('sha256').update(zipBuf).digest('hex')
  const filename = `${manifest.id}-v${finalManifest.version}.zip`
  mkdirSync(opts.outDir, { recursive: true })
  const outPath = join(opts.outDir, filename)
  writeFileSync(outPath, zipBuf)

  const registryEntry = {
    id: finalManifest.id,
    name: finalManifest.name,
    blurb: finalManifest.blurb,
    version: finalManifest.version,
    minAppVersion: finalManifest.minAppVersion,
    author: finalManifest.author,
    authorUrl: finalManifest.authorUrl,
    license: finalManifest.license || 'MIT',
    repository: finalManifest.repository || finalManifest.authorUrl,
    downloadUrl:
      opts.downloadUrl ||
      `https://github.com/<owner>/<repo>/releases/download/v${finalManifest.version}/${filename}`,
    sha256,
    tags: finalManifest.tags,
    hasWeb: Boolean(webEntry),
    hasHost: Boolean(hostEntry && opts.includeHost),
    ...(finalManifest.headless ? { headless: true } : {}),
    ...(finalManifest.contributes ? { contributes: finalManifest.contributes } : {}),
  }

  console.log(`Packed: ${outPath} (${zipBuf.length} bytes)`)
  console.log(`SHA-256: ${sha256}`)
  console.log('\nRegistry entry (plugins-registry.json):')
  console.log(JSON.stringify(registryEntry, null, 2))
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
