#!/usr/bin/env node
/**
 * React 19 Compiler 编译覆盖率与 Bailout 门禁（React Compiler Audit & Guardrail）
 * 扫描核心前端热路径组件，统计 babel-plugin-react-compiler 成功优化的函数数与 bailout 数，
 * 防止新代码引入 render 期 ref 读写、Hook-as-Prop、try/finally 等导致整组件编译失败的回归。
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const require = createRequire(import.meta.url)
const babel = require('@babel/core')
const reactCompiler = require('babel-plugin-react-compiler')

const HOT_PATH_FILES = [
  'packages/core-file-system/src/web/browser.tsx',
  'packages/web-app-shell/src/web/shell-chrome.tsx',
  'packages/web-app-shell/src/web/workbench.tsx',
  'packages/web-app-shell/src/web/index.tsx',
  'packages/core-chat/src/web/channel-view.tsx',
  'packages/web-app-shell/src/web/chat-sidebar.tsx',
  'packages/core-editor/src/web/record-editor.tsx',
  'packages/core-file-system/src/web/windowed-table.tsx',
  'packages/core-file-system/src/web/data-sidebar.tsx',
  'packages/core-chat/src/web/thread.tsx',
  'packages/core-chat/src/web/channel-message-list.tsx',
  'packages/core-chat/src/web/composer.tsx',
]

// Stage 1 baseline ceiling (will be tightened down toward 0 in Stage 2)
const MAX_TOTAL_BAILOUTS = Number(process.env.BIU_MAX_COMPILER_BAILOUTS ?? 60)
const verbose = process.argv.includes('--verbose')

let totalCompiled = 0
let totalBailed = 0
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
  const bailed = []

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
              } else if (event.kind === 'CompileError' || event.kind === 'CompileSkip') {
                const detail = event.detail ?? {}
                const loc = detail.loc?.start ? `L${detail.loc.start.line}` : ''
                const reason = detail.reason ?? event.reason ?? event.kind
                bailed.push({ loc, reason })
              }
            },
          },
        },
      ],
    ],
  })

  totalCompiled += compiled.length
  totalBailed += bailed.length
  const status = bailed.length === 0 ? '✅' : '⚠️'
  console.log(`  ${status} ${rel}: compiled=${compiled.length}, bailed=${bailed.length}`)
  if (verbose && bailed.length > 0) {
    for (const item of bailed) {
      console.log(`       - ${item.loc ? `${item.loc}: ` : ''}${item.reason}`)
    }
  }
}

console.log(
  `\nSummary: compiled=${totalCompiled}, bailed=${totalBailed} (budget ceiling: ${MAX_TOTAL_BAILOUTS})`,
)

if (missingFiles.length > 0) {
  console.error('\n❌ Missing audited files:')
  for (const f of missingFiles) console.error(`  - ${f}`)
  process.exit(1)
}

if (totalBailed > MAX_TOTAL_BAILOUTS) {
  console.error(
    `\n❌ React 19 Compiler bailout count (${totalBailed}) exceeds budget (${MAX_TOTAL_BAILOUTS}). Run with --verbose to inspect.`,
  )
  process.exit(1)
}

console.log('\n✅ React 19 Compiler audit passed.')
