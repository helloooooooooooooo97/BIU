import { transform } from 'sucrase'
import {
  hasForbiddenModuleSyntax,
  prepareSandboxJsx,
  slotFilePath,
  type HostSlot,
} from './sandbox-syntax.ts'
import {
  buildSandboxFactory,
  type HostCompileResult,
} from './sandbox-runtime.ts'

export {
  hasForbiddenModuleSyntax,
  prepareSandboxJsx,
  stripCommentsAndStrings,
  stripReactImports,
  type HostSlot,
} from './sandbox-syntax.ts'

export {
  buildSandboxFactory,
  createSandboxGlobals,
  loadSandboxComponent,
  SandboxPreview,
  type HostCompileResult,
  type SandboxComponentFactory,
} from './sandbox-runtime.ts'

export function transpileSandboxJsx(source: string, filePath = 'sandbox.tsx'): string {
  return transform(source, {
    transforms: ['jsx', 'typescript'],
    jsxRuntime: 'classic',
    production: true,
    filePath,
  }).code
}

export function compileHostSource(source: string, slot: HostSlot = 'Block'): HostCompileResult {
  const text = String(source ?? '').trim()
  if (!text) return { ok: false, error: 'empty source' }
  if (hasForbiddenModuleSyntax(text, false)) {
    return { ok: false, error: 'source cannot import or require modules' }
  }
  const stripped = prepareSandboxJsx(text)
  if (hasForbiddenModuleSyntax(stripped, true)) {
    return { ok: false, error: 'source cannot import or require modules' }
  }
  try {
    const code = transpileSandboxJsx(stripped, slotFilePath(slot))
    // Single-pass factory compilation: validates syntax AND produces the executable factory.
    const factory = buildSandboxFactory(code)
    return { ok: true, code, factory }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

if ((globalThis as { process?: { env?: { VITEST?: string } } }).process?.env?.VITEST) {
  ;(globalThis as Record<symbol, unknown>)[Symbol.for('biu.sandboxSyncHostCompiler')] = compileHostSource
}
