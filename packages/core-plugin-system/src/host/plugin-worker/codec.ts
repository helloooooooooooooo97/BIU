import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StoreCapabilityError } from '@biu/host-hub'
import type { SerializedWorkerError } from '../plugin-worker-runner.ts'
import { STRIPPED_REQUEST_HEADERS } from './config.ts'

export function nextInvocationToken(): string {
  return randomBytes(16).toString('hex')
}

export function serializeHostError(error: unknown): SerializedWorkerError {
  if (error instanceof StoreCapabilityError) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      pluginId: error.pluginId,
      capability: error.capability,
    }
  }
  if (error instanceof Error) {
    const rec = error as Error & { code?: unknown }
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      stack: error.stack,
      ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
    }
  }
  return { name: 'Error', message: String(error) }
}

export function deserializeWorkerError(err: SerializedWorkerError): Error {
  if (err.name === 'StoreCapabilityError' && err.pluginId && err.capability) {
    const out = new StoreCapabilityError(err.pluginId, err.capability, err.message)
    out.message = err.message
    if (err.stack) out.stack = err.stack
    return out
  }
  const out = new Error(err.message)
  out.name = err.name || 'Error'
  if (err.stack) out.stack = err.stack
  if (err.code) (out as Error & { code?: string }).code = err.code
  return out
}

export function resolveRunnerPath(hostDir?: string): string {
  const moduleDir =
    typeof import.meta.dirname === 'string' && import.meta.dirname
      ? import.meta.dirname
      : dirname(fileURLToPath(import.meta.url))
  const searchDirs = hostDir ? [hostDir, dirname(moduleDir), moduleDir] : [dirname(moduleDir), moduleDir]
  for (const dir of searchDirs) {
    const tsPath = join(dir, 'plugin-worker-runner.ts')
    if (existsSync(tsPath)) return tsPath
    const jsPath = join(dir, 'plugin-worker-runner.js')
    if (existsSync(jsPath)) return jsPath
  }
  throw new Error(`plugin worker runner not found in ${searchDirs[0]}`)
}

export function sanitizeIncomingHeaders(
  headers: Record<string, string | string[] | undefined> | undefined,
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {}
  if (!headers) return out
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase()
    if (STRIPPED_REQUEST_HEADERS.has(lower)) continue
    out[lower] = v
  }
  return out
}
