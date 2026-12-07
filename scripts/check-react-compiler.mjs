#!/usr/bin/env node
/**
 * React 19 Compiler 编译覆盖率与 Bailout 门禁（React Compiler Audit & Guardrail）
 *
 * 默认模式：扫描核心前端热路径组件（HOT_PATH_FILES），按函数粒度统计编译成功数与 bailout 函数数。
 * 全仓模式（--all）：扫描 packages 下所有 .tsx 源码（排除测试文件），同时校验：
 *   1. 全仓 bailout 函数总数 <= MAX_REPO_FAILED_FNS
 *   2. 已清零包（ZERO_BAILOUT_PACKAGES）保持 0 bailout，防止回归
 *
 * 用法：
 *   node scripts/check-react-compiler.mjs [--verbose]
 *   node scripts/check-react-compiler.mjs --all [--verbose]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const babel = require('@babel/core')
const reactCompiler = require('babel-plugin-react-compiler')

const HOT_PATH_FILES = [
  'packages/core-file-system/src/web/browser.tsx',
  'packages/core-file-system/src/web/windowed-table.tsx',
  'packages/core-file-system/src/web/data-sidebar.tsx',
  'packages/web-app-shell/src/web/index.tsx',
  'packages/web-app-shell/src/web/workbench.tsx',
  'packages/web-app-shell/src/web/workbench-tab-bar.tsx',
  'packages/web-app-shell/src/web/workbench-stage-pane.tsx',
  'packages/web-app-shell/src/web/chat-sidebar.tsx',
  'packages/web-app-shell/src/web/shell-auth-gate.tsx',
  'packages/web-app-shell/src/web/shell-workspace-switcher.tsx',
  'packages/web-app-shell/src/web/shell-notices.tsx',
  'packages/core-channels/src/web/channel-view.tsx',
  'packages/core-channels/src/web/channel-message-list.tsx',
  'packages/core-chat/src/web/thread.tsx',
  'packages/core-chat/src/web/composer.tsx',
  'packages/core-chat/src/web/composer-lazy-shell.tsx',
  'packages/core-editor/src/web/record-editor.tsx',
  'packages/core-editor/src/web/record-editor-chrome.tsx',
]

// Packages enforced at strictly 0 compiler bailouts in --all mode
const ZERO_BAILOUT_PACKAGES = new Set([
  'biu-ui',
  'core-chat',
  'core-channels',
  'core-editor',
  'core-file-system',
  'core-mcp',
  'core-skills',
  'reui',
  'core-pick',
  'core-page',
  'core-plugin-system',
  'core-notices',
  'web-app-shell',
  'web-diagnostics',
  'web-marketing-site',
  'web-sandbox',
  'web-slots',
  'web-session-view',
  'public-mascot',
])

// Hot-path budget: strictly 0 bailed functions
const MAX_FAILED_FNS = Number(process.env.BIU_MAX_COMPILER_FAILED_FNS ?? 0)
// Full-repo ceiling for --all mode: strictly 0 bailed functions across all packages
const MAX_REPO_FAILED_FNS = Number(process.env.BIU_MAX_REPO_COMPILER_FAILED_FNS ?? 0)

const scanAll = process.argv.includes('--all')
const verbose = process.argv.includes('--verbose')

function walkTsxFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkTsxFiles(full, out)
    } else if (
      entry.name.endsWith('.tsx') &&
      !entry.name.endsWith('.test.tsx') &&
      !entry.name.endsWith('.spec.tsx')
    ) {
      out.push(full)
    }
  }
  return out
}

function packageNameOf(rel) {
  const parts = rel.split('/')
  return parts[0] === 'packages' && parts[1] ? parts[1] : '<root>'
}

const cwd = process.cwd()
const targetFiles = scanAll
  ? walkTsxFiles(resolve(cwd, 'packages'))
      .map((abs) => relative(cwd, abs).replace(/\\/g, '/'))
      .sort()
  : HOT_PATH_FILES

const budget = scanAll ? MAX_REPO_FAILED_FNS : MAX_FAILED_FNS

let totalCompiled = 0
let totalSkipped = 0
let totalFailedFns = 0
let totalErrors = 0
const missingFiles = []
const byPackage = new Map()

console.log(
  scanAll
    ? `=== BIU React 19 Compiler Full-Repo Audit (${targetFiles.length} files) ===`
    : '=== BIU React 19 Compiler Audit ===',
)

for (const rel of targetFiles) {
  const abs = resolve(cwd, rel)
  if (!existsSync(abs)) {
    missingFiles.push(rel)
    continue
  }
  const source = readFileSync(abs, 'utf8')
  const compiled = []
  const skipped = []
  const failedByFn = new Map()

  babel.transformSync(source, {
    filename: abs,
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ['typescript', 'jsx'] },
    plugins: [
      [
        reactCompiler,
        {
          target: '19',
          logger: {
            logEvent(_filename, event) {
              if (event.kind === 'CompileSuccess') {
                compiled.push(event.fnName ?? '<anonymous>')
              } else if (event.kind === 'CompileSkip') {
                skipped.push(event.reason ?? 'use no memo')
              } else if (event.kind === 'CompileError') {
                const detail = event.detail ?? {}
                const fnKey = event.fnLoc?.start
                  ? `fn@L${event.fnLoc.start.line}`
                  : detail.loc?.start
                    ? `L${detail.loc.start.line}`
                    : 'unknown'
                const loc = detail.loc?.start ? `L${detail.loc.start.line}` : ''
                const reason = detail.reason ?? event.reason ?? event.kind
                if (!failedByFn.has(fnKey)) failedByFn.set(fnKey, [])
                failedByFn.get(fnKey).push({ loc, reason })
              }
            },
          },
        },
      ],
    ],
  })

  const failedFnCount = failedByFn.size
  let fileErrors = 0
  for (const list of failedByFn.values()) fileErrors += list.length

  totalCompiled += compiled.length
  totalSkipped += skipped.length
  totalFailedFns += failedFnCount
  totalErrors += fileErrors

  const pkg = packageNameOf(rel)
  const pkgStats = byPackage.get(pkg) ?? { files: 0, compiled: 0, bailed: 0, skipped: 0 }
  pkgStats.files += 1
  pkgStats.compiled += compiled.length
  pkgStats.bailed += failedFnCount
  pkgStats.skipped += skipped.length
  byPackage.set(pkg, pkgStats)

  const shouldPrintFile = !scanAll || failedFnCount > 0 || verbose
  if (shouldPrintFile) {
    const status = failedFnCount === 0 ? '✅' : '⚠️'
    const skipNote = skipped.length > 0 ? `, opted-out=${skipped.length}` : ''
    console.log(`  ${status} ${rel}: compiled=${compiled.length}, bailed_fns=${failedFnCount}${skipNote}`)
  }
  if (verbose && failedFnCount > 0) {
    for (const [fnKey, items] of failedByFn.entries()) {
      const unique = []
      const seen = new Set()
      for (const item of items) {
        const key = `${item.loc}:${item.reason}`
        if (!seen.has(key)) {
          seen.add(key)
          unique.push(item)
        }
      }
      console.log(`       [${fnKey}] (${items.length} diagnostics):`)
      for (const item of unique.slice(0, 6)) {
        console.log(`         - ${item.loc ? `${item.loc}: ` : ''}${item.reason}`)
      }
      if (unique.length > 6) console.log(`         ... (+${unique.length - 6} more)`)
    }
  }
}

if (scanAll) {
  console.log('\nPer-package breakdown:')
  for (const [pkg, stats] of [...byPackage.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const elig = stats.compiled + stats.bailed
    const pct = elig > 0 ? ((stats.compiled / elig) * 100).toFixed(1) : '100.0'
    const icon = stats.bailed === 0 ? '✅' : '⚠️'
    const guard = ZERO_BAILOUT_PACKAGES.has(pkg) ? ' [zero-bailout guard]' : ''
    console.log(
      `  ${icon} packages/${pkg}: compiled=${stats.compiled}/${elig} (${pct}%), bailed_fns=${stats.bailed}${guard}`,
    )
  }
}

const totalEligible = totalCompiled + totalFailedFns
const coverage = totalEligible > 0 ? ((totalCompiled / totalEligible) * 100).toFixed(1) : '100.0'
console.log(
  `\nSummary: compiled_fns=${totalCompiled}/${totalEligible} (${coverage}%), bailed_fns=${totalFailedFns} (diagnostics=${totalErrors}), opted_out=${totalSkipped}, budget=${budget}`,
)

if (missingFiles.length > 0) {
  console.error('\n❌ Missing audited files:')
  for (const f of missingFiles) console.error(`  - ${f}`)
  process.exit(1)
}

if (scanAll) {
  const regressedPackages = [...ZERO_BAILOUT_PACKAGES].filter((pkg) => (byPackage.get(pkg)?.bailed ?? 0) > 0)
  if (regressedPackages.length > 0) {
    console.error('\n❌ Zero-bailout packages regressed:')
    for (const pkg of regressedPackages) {
      console.error(`  - packages/${pkg}: bailed_fns=${byPackage.get(pkg).bailed}`)
    }
    process.exit(1)
  }
}

if (totalFailedFns > budget) {
  console.error(
    `\n❌ React 19 Compiler bailed functions (${totalFailedFns}) exceeds budget (${budget}). Run with --verbose to inspect.`,
  )
  process.exit(1)
}

console.log('\n✅ React 19 Compiler audit passed.')
