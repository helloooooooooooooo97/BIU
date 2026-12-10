import { Service, type Context } from 'cordis'
import { posixShellArgv } from './posix-shell.ts'
import { currentTenantScope } from '@biu/host-runtime/data-paths'
import { getObservabilityPort, type ObservabilityPort } from '@biu/host-runtime/ports'
import '@biu/host-runtime/tenant-state'

export const DEFAULT_JOB_HISTORY_TTL_MS = 10 * 60_000
export const DEFAULT_JOB_PRUNE_INTERVAL_MS = 60_000
export const DEFAULT_MAX_TENANT_RUNNING_JOBS = 4
export const DEFAULT_MAX_GLOBAL_RUNNING_JOBS = 32
export const DEFAULT_MAX_TENANT_RETAINED_JOBS = 20
export const DEFAULT_MAX_GLOBAL_RETAINED_JOBS = 200
export const MAX_RETAINED_JOB_OUTPUT_CHARS = 256 * 1024

function capJobOutput(text: string): string {
  if (text.length <= MAX_RETAINED_JOB_OUTPUT_CHARS) return text
  const omitted = text.length - MAX_RETAINED_JOB_OUTPUT_CHARS
  return `${text.slice(0, MAX_RETAINED_JOB_OUTPUT_CHARS)}\n...[retained job output truncated ${omitted} chars]`
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isInteger(raw) && raw > 0 ? raw : fallback
}

function jobHistoryTtlMs(): number {
  return positiveIntEnv('BIU_JOBS_HISTORY_TTL_MS', DEFAULT_JOB_HISTORY_TTL_MS)
}

function jobPruneIntervalMs(): number {
  return positiveIntEnv('BIU_JOBS_PRUNE_INTERVAL_MS', DEFAULT_JOB_PRUNE_INTERVAL_MS)
}

function maxTenantRunningJobs(): number {
  return positiveIntEnv('BIU_JOBS_MAX_TENANT_RUNNING', DEFAULT_MAX_TENANT_RUNNING_JOBS)
}

function maxGlobalRunningJobs(): number {
  return positiveIntEnv('BIU_JOBS_MAX_GLOBAL_RUNNING', DEFAULT_MAX_GLOBAL_RUNNING_JOBS)
}

function maxTenantRetainedJobs(): number {
  return positiveIntEnv('BIU_JOBS_MAX_TENANT_RETAINED', DEFAULT_MAX_TENANT_RETAINED_JOBS)
}

function maxGlobalRetainedJobs(): number {
  return positiveIntEnv('BIU_JOBS_MAX_GLOBAL_RETAINED', DEFAULT_MAX_GLOBAL_RETAINED_JOBS)
}

interface Job {
  id: string
  tenantKey: string
  accountId: string
  workspaceId: string
  argv: string[]
  status: 'running' | 'done' | 'cancelled'
  result?: { code: number | null; stdout: string; stderr: string }
  abort: AbortController
  finishedAt?: number
}

export class JobsService extends Service {
  private jobs = new Map<string, Job>()

  constructor(ctx: Context) {
    super(ctx, 'jobs')
    ctx.effect(() => {
      const disposeMatching = (predicate: (job: Job) => boolean) => {
        for (const [id, job] of [...this.jobs]) {
          if (!predicate(job)) continue
          job.abort.abort()
          this.jobs.delete(id)
        }
      }
      const offRevoked = ctx.on('tenant/revoked', (payload) => {
        disposeMatching(
          (job) =>
            job.accountId === payload.accountId &&
            (!payload.workspaceId || job.workspaceId === payload.workspaceId),
        )
      })
      const offDeleted = ctx.on('workspace/deleted', (payload) => {
        disposeMatching((job) => job.workspaceId === payload.workspaceId)
      })
      const pruneTimer = setInterval(() => {
        const obs = getObservabilityPort(ctx)
        if (obs?.runWithObsContext) {
          obs.runWithObsContext('jobs:prune', () => this.pruneFinished())
        } else {
          this.pruneFinished()
        }
      }, jobPruneIntervalMs())
      pruneTimer.unref?.()
      return () => {
        clearInterval(pruneTimer)
        offRevoked()
        offDeleted()
        for (const [id, job] of [...this.jobs]) {
          job.abort.abort()
          this.jobs.delete(id)
        }
      }
    }, 'jobs.tenant-lifecycle')

    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      detachObs = obs.registerGauge('jobs', () => this.getGaugeStats())
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'jobs.observability')
    ctx.inject(['observability'], (obsCtx) => {
      const obs = getObservabilityPort(obsCtx)
      bindObs(obs)
      return () => {
        if (attachedObs === obs) {
          detachObs?.()
          detachObs = undefined
          attachedObs = undefined
        }
      }
    })
  }

  getGaugeStats(): { active: number; retained: number } {
    let active = 0
    for (const job of this.jobs.values()) {
      if (job.status === 'running') active += 1
    }
    return { active, retained: this.jobs.size }
  }

  pruneFinished(now = Date.now()) {
    const ttlMs = jobHistoryTtlMs()
    for (const [id, job] of this.jobs) {
      if (job.status !== 'running' && job.finishedAt && now - job.finishedAt >= ttlMs) {
        this.jobs.delete(id)
      }
    }
  }

  private evictOldestFinished(tenantKey?: string): boolean {
    let oldestId: string | undefined
    let oldestFinishedAt = Infinity
    for (const [id, job] of this.jobs) {
      if (job.status === 'running') continue
      if (tenantKey !== undefined && job.tenantKey !== tenantKey) continue
      const ts = job.finishedAt ?? 0
      if (ts < oldestFinishedAt) {
        oldestFinishedAt = ts
        oldestId = id
      }
    }
    if (!oldestId) return false
    this.jobs.delete(oldestId)
    return true
  }

  private ownedJob(id: string): Job | undefined {
    const job = this.jobs.get(id)
    if (!job || job.tenantKey !== currentTenantScope().key) return undefined
    return job
  }

  async start(argv: string[]) {
    this.pruneFinished()
    const { accountId, workspaceId, key } = currentTenantScope()
    let tenantRunning = 0
    let globalRunning = 0
    let tenantTotal = 0
    for (const existing of this.jobs.values()) {
      if (existing.status === 'running') {
        globalRunning += 1
        if (existing.tenantKey === key) tenantRunning += 1
      }
      if (existing.tenantKey === key) tenantTotal += 1
    }
    const maxTenantRun = maxTenantRunningJobs()
    if (tenantRunning >= maxTenantRun) {
      throw new Error(`too many running background jobs for tenant (max ${maxTenantRun})`)
    }
    const maxGlobalRun = maxGlobalRunningJobs()
    if (globalRunning >= maxGlobalRun) {
      throw new Error(`too many running background jobs globally (max ${maxGlobalRun})`)
    }
    const maxTenantRetained = maxTenantRetainedJobs()
    while (tenantTotal >= maxTenantRetained) {
      if (!this.evictOldestFinished(key)) {
        throw new Error(`too many retained background jobs for tenant (max ${maxTenantRetained})`)
      }
      tenantTotal -= 1
    }
    const maxGlobalRetained = maxGlobalRetainedJobs()
    while (this.jobs.size >= maxGlobalRetained) {
      if (!this.evictOldestFinished()) {
        throw new Error(`too many retained background jobs globally (max ${maxGlobalRetained})`)
      }
    }

    const id = crypto.randomUUID().slice(0, 8)
    const abort = new AbortController()
    const job: Job = { id, tenantKey: key, accountId, workspaceId, argv, status: 'running', abort }
    this.jobs.set(id, job)
    void this.ctx.subprocess
      .run({ argv, timeoutMs: 60_000 }, abort.signal)
      .then((result) => {
        const bounded = {
          code: result.code,
          stdout: capJobOutput(result.stdout),
          stderr: capJobOutput(result.stderr),
        }
        if (job.status === 'cancelled' || abort.signal.aborted) {
          job.status = 'cancelled'
          job.result ??= bounded
          job.finishedAt ??= Date.now()
          return
        }
        job.status = 'done'
        job.result = bounded
        job.finishedAt = Date.now()
      })
      .catch((error) => {
        const errResult = { code: 1 as number | null, stdout: '', stderr: capJobOutput(String(error)) }
        if (job.status === 'cancelled' || abort.signal.aborted) {
          job.status = 'cancelled'
          job.result ??= { ...errResult, code: null }
          job.finishedAt ??= Date.now()
          return
        }
        job.status = 'done'
        job.result = errResult
        job.finishedAt = Date.now()
      })
    return { id, status: job.status }
  }

  list() {
    this.pruneFinished()
    const key = currentTenantScope().key
    return [...this.jobs.values()]
      .filter((job) => job.tenantKey === key)
      .map(({ id, argv, status }) => ({ id, argv, status }))
  }

  collect(id: string) {
    const job = this.ownedJob(id)
    if (!job) throw new Error(`unknown job: ${id}`)
    return { id: job.id, status: job.status, result: job.result }
  }

  cancel(id: string) {
    const job = this.ownedJob(id)
    if (!job) throw new Error(`unknown job: ${id}`)
    if (job.status === 'running') {
      job.status = 'cancelled'
      job.finishedAt = Date.now()
      job.abort.abort()
    }
    return { id, status: job.status }
  }
}

export const name = 'jobs'
export const inject = ['subprocess', 'tools']

export function apply(ctx: Context) {
  const jobs = new JobsService(ctx)
  ctx.tools.register({
    name: 'job_start',
    description: '后台启动命令，argv 为参数数组',
    parameters: {
      type: 'object',
      properties: { argv: { type: 'array', items: { type: 'string' } } },
      required: ['argv'],
    },
    execute: (args) =>
      jobs.start(
        Array.isArray(args.argv) ? args.argv.map(String) : posixShellArgv(String(args.command ?? 'true')),
      ),
  })
  ctx.tools.register({
    name: 'job_list',
    description: '列出后台任务',
    parameters: { type: 'object', properties: {} },
    execute: () => jobs.list(),
  })
  ctx.tools.register({
    name: 'job_collect',
    description: '读取后台任务结果',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    execute: (args) => jobs.collect(String(args.id)),
  })
  ctx.tools.register({
    name: 'job_cancel',
    description: '取消后台任务',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    execute: (args) => jobs.cancel(String(args.id)),
  })
}
