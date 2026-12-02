import { transform } from 'sucrase'
import {
  hasForbiddenModuleSyntax,
  prepareSandboxJsx,
  slotFilePath,
  type HostSlot,
} from './sandbox-syntax.ts'

export type SandboxWorkerRequest = {
  id: number
  source: string
  slot: HostSlot
}

export type SandboxWorkerResponse =
  | { id: number; ok: true; code: string }
  | { id: number; ok: false; error: string }

function runCompile(source: string, slot: HostSlot): { ok: true; code: string } | { ok: false; error: string } {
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

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<SandboxWorkerRequest>) => void) | null
  postMessage: (msg: SandboxWorkerResponse) => void
}

workerScope.onmessage = (event: MessageEvent<SandboxWorkerRequest>) => {
  const { id, source, slot } = event.data
  const result = runCompile(source, slot)
  if (result.ok) {
    workerScope.postMessage({ id, ok: true, code: result.code })
  } else {
    workerScope.postMessage({ id, ok: false, error: result.error })
  }
}
