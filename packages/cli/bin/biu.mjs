#!/usr/bin/env node
// BIU CLI launcher.
// Prefers the prebuilt bundle (dist/index.js, produced by `npm run build:cli`), then falls back to
// running the TypeScript sources through tsx (repo dev dependency) or Node's native type stripping.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const distEntry = join(root, 'dist', 'index.js')
const srcEntry = join(root, 'src', 'index.ts')

async function loadFromSource() {
  let tsxError
  try {
    const { register } = await import('tsx/esm/api')
    register()
    return await import(pathToFileURL(srcEntry).href)
  } catch (error) {
    tsxError = error
  }
  if (process.features && process.features.typescript) {
    return import(pathToFileURL(srcEntry).href)
  }
  const detail = tsxError instanceof Error ? tsxError.message : String(tsxError)
  throw new Error(
    `biu: cannot load CLI sources (${detail}).\n` +
      'Build the bundle with `npm run build:cli`, install `tsx`, or use Node >= 22.18.',
  )
}

async function load() {
  if (existsSync(distEntry) && !process.env.BIU_CLI_FROM_SOURCE) {
    return import(pathToFileURL(distEntry).href)
  }
  return loadFromSource()
}

try {
  const mod = await load()
  const code = await mod.main(process.argv.slice(2))
  process.exitCode = typeof code === 'number' ? code : 0
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
