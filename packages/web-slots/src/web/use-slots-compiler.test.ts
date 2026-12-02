import { transformSync } from '@babel/core'
import reactCompiler from 'babel-plugin-react-compiler'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

function compileWithReact19(relPath: string): string {
  const absPath = resolve(import.meta.dirname, relPath)
  const src = readFileSync(absPath, 'utf8')
  const result = transformSync(src, {
    filename: absPath,
    parserOpts: { plugins: ['typescript', 'jsx'] },
    plugins: [[reactCompiler, { target: '19' }]],
  })
  return result?.code ?? ''
}

describe('React 19 Compiler compatibility for external-store hooks', () => {
  it('includes the useSyncExternalStore version in useSlotEntries memo guard', () => {
    const code = compileWithReact19('./use-slots.ts')
    expect(code).toMatch(/useSyncExternalStore\(/)
    // Memo guard around slots.snapshot/list(name) MUST include `version` so late plugin slot fills are not frozen to []
    expect(code).toMatch(/\$\[\d+\]\s*!==\s*version[\s\S]*slots\.list\(name\)/)
  })

  it('tracks version in bindAppModules and bindAppModulesNavReady', () => {
    const code = compileWithReact19('./app-modules.ts')
    expect(code).toMatch(/version\s*>=\s*0\s*\?\s*source\.list\(\)\s*:\s*\[\]/)
    expect(code).toMatch(/version\s*>=\s*0\s*\?\s*source\.isNavReady\(\)\s*:\s*false/)
  })
})
