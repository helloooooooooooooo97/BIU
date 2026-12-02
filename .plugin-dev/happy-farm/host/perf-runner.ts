/** 受控性能测试 / 质检命令执行器：采集耗时或 FARM_METRIC=<number> 指标。 */
import { spawn } from 'node:child_process'
import type { FarmPerfTrend } from '../shared/types.ts'

export const MAX_PERF_HISTORY = 8

export type PerfRunResult = {
  ok: boolean
  exitCode: number | null
  durationMs: number
  metricValue: number
  stdout: string
  stderr: string
  timedOut: boolean
}

/** 往性能读数历史中追加新读数，并保留最近 MAX_PERF_HISTORY（8）条有效数值。 */
export function appendPerfHistory(existing: readonly number[] | undefined, value: number, limit = MAX_PERF_HISTORY): number[] {
  const base = Array.isArray(existing) ? existing.filter((n) => Number.isFinite(n)) : []
  if (!Number.isFinite(value)) return base.slice(-limit)
  return [...base, value].slice(-limit)
}

/** 根据最近两次性能读数计算变化趋势（up / down / flat）。 */
export function computePerfTrend(history: readonly number[] | undefined): FarmPerfTrend {
  if (!Array.isArray(history) || history.length < 2) return 'flat'
  const prev = history[history.length - 2]!
  const curr = history[history.length - 1]!
  if (!Number.isFinite(prev) || !Number.isFinite(curr)) return 'flat'
  const delta = curr - prev
  if (Math.abs(delta) <= 1e-6) return 'flat'
  return delta > 0 ? 'up' : 'down'
}

const MAX_OUTPUT_CHARS = 8_000
const DEFAULT_TIMEOUT_MS = 90_000

function clipOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n…(truncated)`
}

/** 从 stdout/stderr 提取可选的 `FARM_METRIC=<number>`，否则回退为真实执行耗时（ms）。 */
export function parseFarmMetric(stdout: string, stderr: string, durationMs: number): number {
  const combined = `${stdout}\n${stderr}`
  const match = combined.match(/FARM_METRIC\s*=\s*(-?\d+(?:\.\d+)?)/i)
  if (match) {
    const parsed = Number(match[1])
    if (Number.isFinite(parsed)) return parsed
  }
  return durationMs
}

export function runPerfCommand(
  command: string,
  options?: { cwd?: string; timeoutMs?: number },
): Promise<PerfRunResult> {
  const trimmed = command.trim()
  if (!trimmed) {
    return Promise.resolve({
      ok: false,
      exitCode: -1,
      durationMs: 0,
      metricValue: 0,
      stdout: '',
      stderr: '未配置性能测试命令（请填写标签属性「命令或目标」）',
      timedOut: false,
    })
  }
  const timeoutMs = Math.max(1000, Math.min(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, 180_000))
  const startedAt = Date.now()

  return new Promise<PerfRunResult>((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const child = spawn(trimmed, {
      cwd: options?.cwd || process.cwd(),
      shell: true,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }, timeoutMs)

    const finish = (exitCode: number | null, errText?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const durationMs = Math.max(1, Date.now() - startedAt)
      const finalStderr = errText ? `${stderr}\n${errText}`.trim() : stderr
      const metricValue = parseFarmMetric(stdout, finalStderr, durationMs)
      resolve({
        ok: !timedOut && exitCode === 0,
        exitCode,
        durationMs,
        metricValue,
        stdout: clipOutput(stdout.trim()),
        stderr: clipOutput(finalStderr.trim()),
        timedOut,
      })
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < MAX_OUTPUT_CHARS * 2) stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < MAX_OUTPUT_CHARS * 2) stderr += String(chunk)
    })
    child.on('error', (error) => finish(-1, String(error)))
    child.on('close', (code) => finish(code))
  })
}
