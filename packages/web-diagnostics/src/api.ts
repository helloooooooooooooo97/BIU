import { t } from '@biu/public-i18n'
import { apiFetch } from '@biu/web-client/api-client'
import { buildContractPath, callApiResult } from '@biu/web-client/typed-api'
import { DIAGNOSTICS_CONTRACTS } from '@biu/types/api-contracts'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import type {
  CapturedCpuProfileBundle,
  ClientRouteTraceSample,
  DiagnosticsSnapshot,
  DiagnosticsTraceItem,
  DiagnosticsTraceLookupPayload,
  DiagnosticsWindow,
  SqlExplainResult,
  V8CpuProfile,
} from './types.ts'

ensureDiagnosticsLocales()

export type DiagnosticsApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; forbidden: boolean; conflict?: boolean; notFound?: boolean; error: string }

function parseContentDispositionFilename(header: string | null, fallback: string): string {
  if (!header) return fallback
  const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(header)
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1])
    } catch {
      /* fall back */
    }
  }
  const plainMatch = /filename="?([^";\n]+)"?/i.exec(header)
  return plainMatch?.[1]?.trim() || fallback
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = objectUrl
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

function pickErrorMessage(body: Record<string, unknown> | null | undefined, fallback: string): string {
  if (typeof body?.error === 'string' && body.error.trim()) return body.error.trim()
  if (typeof body?.message === 'string' && body.message.trim()) return body.message.trim()
  return fallback
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
  return pickErrorMessage(body, fallback)
}

export async function fetchDiagnosticsSnapshot(
  window: DiagnosticsWindow,
  signal?: AbortSignal,
): Promise<DiagnosticsApiResult<DiagnosticsSnapshot>> {
  try {
    const res = await callApiResult(DIAGNOSTICS_CONTRACTS.getSnapshot, {
      query: { window },
      signal,
    })
    if (!res.ok) {
      const forbidden = res.status === 401 || res.status === 403
      const fallback = forbidden
        ? t('api.forbidden', undefined, { ns: DIAGNOSTICS_I18N_NS })
        : t('api.loadFailed', { status: res.status }, { ns: DIAGNOSTICS_I18N_NS })
      return { ok: false, status: res.status, forbidden, error: pickErrorMessage(res.body, fallback) }
    }
    return { ok: true, data: res.data as unknown as DiagnosticsSnapshot }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, status: 0, forbidden: false, error: '' }
    }
    return {
      ok: false,
      status: 0,
      forbidden: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function fetchTraceById(
  traceId: string,
): Promise<DiagnosticsApiResult<DiagnosticsTraceLookupPayload>> {
  const cleanId = traceId.trim()
  if (!cleanId) {
    return { ok: false, status: 400, forbidden: false, error: t('api.traceIdRequired', undefined, { ns: DIAGNOSTICS_I18N_NS }) }
  }
  try {
    const res = await callApiResult(DIAGNOSTICS_CONTRACTS.getTrace, {
      params: { traceId: cleanId },
    })
    if (!res.ok) {
      const forbidden = res.status === 401 || res.status === 403
      const notFound = res.status === 404
      const fallback = notFound
        ? t('api.traceNotFoundHint', { traceId: cleanId }, { ns: DIAGNOSTICS_I18N_NS })
        : forbidden
          ? t('api.traceForbidden', undefined, { ns: DIAGNOSTICS_I18N_NS })
          : t('api.traceQueryFailed', { status: res.status }, { ns: DIAGNOSTICS_I18N_NS })
      return { ok: false, status: res.status, forbidden, notFound, error: pickErrorMessage(res.body, fallback) }
    }
    const raw = res.data as Record<string, unknown>
    const trace = (raw.trace as DiagnosticsTraceItem | null | undefined) ?? null
    const relatedTraces = Array.isArray(raw.relatedTraces) ? (raw.relatedTraces as DiagnosticsTraceItem[]) : []
    const routeTrace =
      raw.routeTrace && typeof raw.routeTrace === 'object'
        ? (raw.routeTrace as ClientRouteTraceSample)
        : undefined
    if (!trace && !routeTrace && relatedTraces.length === 0) {
      return {
        ok: false,
        status: 404,
        forbidden: false,
        notFound: true,
        error: t('api.traceNotFound', { traceId: cleanId }, { ns: DIAGNOSTICS_I18N_NS }),
      }
    }
    return {
      ok: true,
      data: {
        trace,
        relatedTraces,
        ...(routeTrace ? { routeTrace } : {}),
      },
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      forbidden: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function exportDiagnosticsBundle(): Promise<DiagnosticsApiResult<{ filename: string }>> {
  try {
    const res = await apiFetch(buildContractPath(DIAGNOSTICS_CONTRACTS.exportBundle.path), {
      method: DIAGNOSTICS_CONTRACTS.exportBundle.method,
    })
    if (!res.ok) {
      const forbidden = res.status === 401 || res.status === 403
      const msg = await readErrorMessage(res, t('api.exportFailed', { status: res.status }, { ns: DIAGNOSTICS_I18N_NS }))
      return { ok: false, status: res.status, forbidden, error: msg }
    }
    const fallback = `biu-diagnostics-${Date.now()}.json`
    const filename = parseContentDispositionFilename(res.headers.get('content-disposition'), fallback)
    const blob = await res.blob()
    triggerBlobDownload(blob, filename)
    return { ok: true, data: { filename } }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      forbidden: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export function downloadCpuProfileText(rawText: string, filename: string): void {
  const blob = new Blob([rawText], { type: 'application/json' })
  triggerBlobDownload(blob, filename)
}

function tryParseCpuProfile(rawText: string): V8CpuProfile | null {
  try {
    const parsed = JSON.parse(rawText) as Partial<V8CpuProfile> | null
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.nodes)) {
      return {
        nodes: parsed.nodes,
        startTime: typeof parsed.startTime === 'number' ? parsed.startTime : 0,
        endTime: typeof parsed.endTime === 'number' ? parsed.endTime : 0,
        ...(Array.isArray(parsed.samples) ? { samples: parsed.samples } : {}),
        ...(Array.isArray(parsed.timeDeltas) ? { timeDeltas: parsed.timeDeltas } : {}),
      }
    }
    return null
  } catch {
    return null
  }
}

export async function captureCpuProfile(
  durationSec = 10,
  opts?: { download?: boolean },
): Promise<DiagnosticsApiResult<CapturedCpuProfileBundle>> {
  try {
    const res = await apiFetch(buildContractPath(DIAGNOSTICS_CONTRACTS.captureCpuProfile.path), {
      method: DIAGNOSTICS_CONTRACTS.captureCpuProfile.method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ durationSec }),
    })
    if (!res.ok) {
      const forbidden = res.status === 401 || res.status === 403
      const conflict = res.status === 409
      const fallback = conflict
        ? t('api.cpuProfileConflict', undefined, { ns: DIAGNOSTICS_I18N_NS })
        : t('api.cpuProfileFailed', { status: res.status }, { ns: DIAGNOSTICS_I18N_NS })
      const msg = await readErrorMessage(res, fallback)
      return { ok: false, status: res.status, forbidden, conflict, error: msg }
    }
    const fallback = `biu-cpu-profile-${Date.now()}.cpuprofile`
    const filename = parseContentDispositionFilename(res.headers.get('content-disposition'), fallback)
    const blob = await res.blob()
    const rawText = typeof blob.text === 'function' ? await blob.text() : ''
    const profile = rawText ? tryParseCpuProfile(rawText) : null
    if (opts?.download !== false) {
      triggerBlobDownload(blob, filename)
    }
    return { ok: true, data: { filename, profile, rawText } }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      forbidden: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function explainSqlQuery(
  sql: string,
  workspaceId?: string,
): Promise<DiagnosticsApiResult<SqlExplainResult>> {
  const clean = sql.trim()
  if (!clean) {
    return { ok: false, status: 400, forbidden: false, error: 'SQL is required' }
  }
  try {
    const res = await apiFetch('/api/ops/sql/explain', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sql: clean, ...(workspaceId ? { workspaceId } : {}) }),
    })
    if (!res.ok) {
      const forbidden = res.status === 401 || res.status === 403
      const msg = await readErrorMessage(res, `HTTP ${res.status}`)
      return { ok: false, status: res.status, forbidden, error: msg }
    }
    const data = (await res.json()) as SqlExplainResult
    return { ok: true, data }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      forbidden: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function resetDiagnosticsMetrics(): Promise<DiagnosticsApiResult<{ resetAt: number }>> {
  try {
    const res = await callApiResult(DIAGNOSTICS_CONTRACTS.resetMetrics, {
      allowEmptyResponse: true,
    })
    if (!res.ok) {
      const forbidden = res.status === 401 || res.status === 403
      const fallback = t('api.resetFailed', { status: res.status }, { ns: DIAGNOSTICS_I18N_NS })
      return { ok: false, status: res.status, forbidden, error: pickErrorMessage(res.body, fallback) }
    }
    return { ok: true, data: { resetAt: typeof res.data.resetAt === 'number' ? res.data.resetAt : Date.now() } }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      forbidden: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
