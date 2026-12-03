#!/usr/bin/env node
/**
 * React 19 Compiler 编译覆盖率与 Bailout 门禁（React Compiler Audit & Guardrail）
 * 扫描核心前端热路径组件，按函数粒度统计 babel-plugin-react-compiler 成功编译数、
 * 显式 `'use no memo'` 跳过数（如 TanStack Virtual 隔离叶组件）与异常 bailout 函数数。
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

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
  'packages/core-chat/src/web/channel-view.tsx',
  'packages/core-chat/src/web/channel-message-list.tsx',
  'packages/core-chat/src/web/thread.tsx',
  'packages/core-chat/src/web/composer.tsx',
  'packages/core-chat/src/web/composer-lazy-shell.tsx',
  'packages/core-editor/src/web/record-editor.tsx',
]

// Stage 5 budget: tracked by failed functions (only 2 third-party library bailouts remain)
const MAX_FAILED_FNS = Number(process.env.BIU_MAX_COMPILER_FAILED_FNS ?? 2)
const verbose = process.argv.includes('--verbose')

let totalCompiled = 0
let totalSkipped = 0
let totalFailedFns = 0
let totalErrors = 0
const missingFiles = []

console.log('=== BIU React 19 Compiler Audit ===')

for (const rel of HOT_PATH_FILES) {
  const abs = resolve(process.cwd(), rel)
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

  const status = failedFnCount === 0 ? '✅' : '⚠️'
  const skipNote = skipped.length > 0 ? `, opted-out=${skipped.length}` : ''
  console.log(`  ${status} ${rel}: compiled=${compiled.length}, bailed_fns=${failedFnCount}${skipNote}`)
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

const totalEligible = totalCompiled + totalFailedFns
const coverage = totalEligible > 0 ? ((totalCompiled / totalEligible) * 100).toFixed(1) : '100.0'
console.log(
  `\nSummary: compiled_fns=${totalCompiled}/${totalEligible} (${coverage}%), bailed_fns=${totalFailedFns} (diagnostics=${totalErrors}), opted_out=${totalSkipped}, budget=${MAX_FAILED_FNS}`,
)

if (missingFiles.length > 0) {
  console.error('\n❌ Missing audited files:')
  for (const f of missingFiles) console.error(`  - ${f}`)
  process.exit(1)
}

if (totalFailedFns > MAX_FAILED_FNS) {
  console.error(
    `\n❌ React 19 Compiler bailed functions (${totalFailedFns}) exceeds budget (${MAX_FAILED_FNS}). Run with --verbose to inspect.`,
  )
  process.exit(1)
}

console.log('\n✅ React 19 Compiler audit passed.')
