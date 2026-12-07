import * as Comlink from 'comlink'
import { transform } from 'sucrase'
import {
  hasForbiddenModuleSyntax,
  prepareSandboxJsx,
  slotFilePath,
  type HostSlot,
} from './sandbox-syntax.ts'

export type SandboxCompileWorkerResult =
  | { ok: true; code: string }
  | { ok: false; error: string }

export type SandboxCompileWorkerApi = {
  compile(source: string, slot: HostSlot): SandboxCompileWorkerResult
}

function runCompile(source: string, slot: HostSlot): SandboxCompileWorkerResult {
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
    const code = transform(stripped, {
      transforms: ['jsx', 'typescript'],
      jsxRuntime: 'classic',
      production: true,
      filePath: slotFilePath(slot),
    }).code
    return { ok: true, code }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export const sandboxCompileWorkerApi: SandboxCompileWorkerApi = {
  compile(source, slot) {
    return runCompile(source, slot)
  },
}

if (typeof self !== 'undefined' && typeof window === 'undefined') {
  Comlink.expose(sandboxCompileWorkerApi)
}
