import { apiFetch } from '@biu/web-client/api-client'
import { buildContractPath, callApiResult } from '@biu/web-client/typed-api'
import { DIAGNOSTICS_CONTRACTS } from '@biu/types/api-contracts'
import type { DiagnosticsSnapshot, DiagnosticsTraceItem, DiagnosticsWindow } from './types.ts'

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
      const fallback = forbidden ? '仅平台超级管理员可查看系统诊断面板' : `加载诊断数据失败 (HTTP ${res.status})`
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

export async function fetchTraceById(traceId: string): Promise<DiagnosticsApiResult<DiagnosticsTraceItem>> {
  const cleanId = traceId.trim()
  if (!cleanId) {
    return { ok: false, status: 400, forbidden: false, error: '请输入 Trace ID' }
  }
  try {
    const res = await callApiResult(DIAGNOSTICS_CONTRACTS.getTrace, {
      params: { traceId: cleanId },
    })
    if (!res.ok) {
      const forbidden = res.status === 401 || res.status === 403
      const notFound = res.status === 404
      const fallback = notFound
        ? `未找到 Trace：${cleanId}（可能已过期或未触发慢请求采集）`
        : forbidden
          ? '无权限查询 Trace 详情'
          : `查询 Trace 失败 (HTTP ${res.status})`
      return { ok: false, status: res.status, forbidden, notFound, error: pickErrorMessage(res.body, fallback) }
    }
    const trace = res.data.trace as DiagnosticsTraceItem | null | undefined
    if (!trace) {
      return {
        ok: false,
        status: 404,
        forbidden: false,
        notFound: true,
        error: `未找到 Trace：${cleanId}`,
      }
    }
    return { ok: true, data: trace }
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
      const msg = await readErrorMessage(res, `导出诊断包失败 (HTTP ${res.status})`)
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

export async function captureCpuProfile(durationSec = 10): Promise<DiagnosticsApiResult<{ filename: string }>> {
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
        ? '已有正在进行的 CPU Profile 抓取，请等待其结束后再试'
        : `抓取 CPU Profile 失败 (HTTP ${res.status})`
      const msg = await readErrorMessage(res, fallback)
      return { ok: false, status: res.status, forbidden, conflict, error: msg }
    }
    const fallback = `biu-cpu-profile-${Date.now()}.cpuprofile`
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

export async function resetDiagnosticsMetrics(): Promise<DiagnosticsApiResult<{ resetAt: number }>> {
  try {
    const res = await callApiResult(DIAGNOSTICS_CONTRACTS.resetMetrics, {
      allowEmptyResponse: true,
    })
    if (!res.ok) {
      const forbidden = res.status === 401 || res.status === 403
      const fallback = `重置统计失败 (HTTP ${res.status})`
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
