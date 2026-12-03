import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as fs from '@biu/host-fs'
import * as sandbox from '@biu/host-sandbox'
import * as subprocess from '@biu/host-subprocess'
import * as shell from './shell.ts'
import * as jobs from '@biu/host-subprocess/jobs'
import { runWithSession } from '@biu/host-sessions/scope'
import { readArtifactFile } from '@biu/host-sessions/artifacts'

async function runtime(root?: string) {
  const ctx = new Context()
  await ctx.plugin(tools)
  const workspace = root ?? (await mkdtemp(join(tmpdir(), 'cordis-sh-')))
  await ctx.plugin(fs, { root: workspace })
  await ctx.plugin(sandbox)
  await ctx.plugin(subprocess)
  await ctx.plugin(shell)
  await ctx.plugin(jobs)
  return { ctx, workspace }
}

test('bash and jobs run inside sandbox', async () => {
  const { ctx } = await runtime()
  const bash = (await ctx.tools.invoke('bash', { command: 'echo hi' })) as { stdout: string; code: number | null }
  assert.equal(bash.code, 0)
  assert.match(bash.stdout, /hi/)
  const started = (await ctx.tools.invoke('job_start', { argv: subprocess.posixShellArgv('echo job') })) as { id: string }
  const deadline = Date.now() + 3000
  let collected: { status: string; result?: { stdout: string } } | undefined
  while (Date.now() < deadline) {
    collected = (await ctx.tools.invoke('job_collect', { id: started.id })) as typeof collected
    if (collected?.status === 'done') break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.match(collected?.result?.stdout ?? '', /job/)
})

test('shell seam runner can be swapped without changing the bash tool', async () => {
  const { ctx } = await runtime()
  ctx.shell.setRunner(async () => ({ code: 0, stdout: 'swapped\n', stderr: '' }))
  const bash = (await ctx.tools.invoke('bash', { command: 'ignored' })) as { stdout: string }
  assert.match(bash.stdout, /swapped/)
})

test('bash copies printed image paths into session artifacts', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cordis-sh-art-'))
  const prev = process.cwd()
  process.chdir(base)
  try {
    const { ctx, workspace } = await runtime(join(base, 'ws'))
    await mkdir(workspace, { recursive: true })
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    await writeFile(join(workspace, 'shot.png'), png)
    const result = await runWithSession('sess-shot', () =>
      ctx.tools.invoke('bash', { command: 'printf "%s\\n" shot.png' }),
    )
    const bash = result as {
      code: number | null
      stdout: string
      artifacts?: Array<{ name: string; url: string; mime: string }>
    }
    assert.equal(bash.code, 0)
    assert.equal(bash.artifacts?.length, 1)
    assert.equal(bash.artifacts?.[0]?.name, 'shot.png')
    assert.equal(bash.artifacts?.[0]?.url, '/api/agents/sess-shot/artifacts/shot.png')
    const file = await readArtifactFile('sess-shot', 'shot.png', base)
    assert.ok(file)
    assert.deepEqual(file.data, png)
  } finally {
    process.chdir(prev)
  }
})

test.skipIf(process.platform === 'win32')('bash ingests silently written workspace screenshots without printing path', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cordis-sh-silent-'))
  const prev = process.cwd()
  process.chdir(base)
  try {
    const { ctx, workspace } = await runtime(join(base, 'ws'))
    const result = await runWithSession('sess-silent', () =>
      ctx.tools.invoke('bash', {
        command:
          'python3 -c "import base64,pathlib; pathlib.Path(\'silent.png\').write_bytes(base64.b64decode(\'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==\'))"',
      }),
    )
    const bash = result as { artifacts?: Array<{ name: string; url: string }> }
    assert.ok(bash.artifacts?.some((item) => item.name === 'silent.png'))
    const file = await readArtifactFile('sess-silent', 'silent.png', base)
    assert.ok(file)
    assert.equal(file.data.byteLength > 0, true)
    void workspace
  } finally {
    process.chdir(prev)
  }
})

test('shell and jobs mount cleanly without fs service and use CORDIS_WORKSPACE fallback', async () => {
  const prevWs = process.env.CORDIS_WORKSPACE
  const workspace = await mkdtemp(join(tmpdir(), 'cordis-sh-nofs-'))
  process.env.CORDIS_WORKSPACE = workspace
  try {
    const ctx = new Context()
    await ctx.plugin(tools)
    await ctx.plugin(sandbox)
    await ctx.plugin(subprocess)
    await ctx.plugin(shell)
    await ctx.plugin(jobs)

    const bash = (await ctx.tools.invoke('bash', { command: 'echo no-fs-ok' })) as {
      stdout: string
      code: number | null
    }
    assert.equal(bash.code, 0)
    assert.match(bash.stdout, /no-fs-ok/)
  } finally {
    if (prevWs === undefined) delete process.env.CORDIS_WORKSPACE
    else process.env.CORDIS_WORKSPACE = prevWs
  }
})

test('bash tool and ShellService clamp timeout_ms to hard upper bound', async () => {
  const prevMax = process.env.BIU_SHELL_MAX_TIMEOUT_MS
  process.env.BIU_SHELL_MAX_TIMEOUT_MS = '60000'
  try {
    const { ctx } = await runtime()
    let seenTimeout: number | undefined
    ctx.shell.setRunner(async (_cmd, _sig, opts) => {
      seenTimeout = opts?.timeoutMs
      return { code: 0, stdout: 'ok', stderr: '' }
    })
    await ctx.tools.invoke('bash', { command: 'echo hi', timeout_ms: 86_400_000 })
    assert.equal(seenTimeout, 60_000)
    assert.equal(shell.clampShellTimeoutMs(86_400_000), 60_000)
    assert.equal(shell.clampShellTimeoutMs(5000), 5000)
    assert.equal(shell.clampShellTimeoutMs(undefined), 15_000)
  } finally {
    if (prevMax === undefined) delete process.env.BIU_SHELL_MAX_TIMEOUT_MS
    else process.env.BIU_SHELL_MAX_TIMEOUT_MS = prevMax
  }
})

test.skipIf(process.platform === 'win32')('jobs cancel preserves cancelled status and enforces concurrency & retention caps', async () => {
  const prevRun = process.env.BIU_JOBS_MAX_TENANT_RUNNING
  const prevRet = process.env.BIU_JOBS_MAX_TENANT_RETAINED
  const prevTtl = process.env.BIU_JOBS_HISTORY_TTL_MS
  process.env.BIU_JOBS_MAX_TENANT_RUNNING = '2'
  process.env.BIU_JOBS_MAX_TENANT_RETAINED = '3'
  process.env.BIU_JOBS_HISTORY_TTL_MS = '50'
  try {
    const { ctx } = await runtime()
    const j1 = (await ctx.tools.invoke('job_start', { argv: subprocess.posixShellArgv('sleep 10') })) as { id: string }
    const j2 = (await ctx.tools.invoke('job_start', { argv: subprocess.posixShellArgv('sleep 10') })) as { id: string }
    await assert.rejects(
      () => ctx.tools.invoke('job_start', { argv: subprocess.posixShellArgv('echo third') }),
      /too many running background jobs/,
    )
    const cancelled = (await ctx.tools.invoke('job_cancel', { id: j1.id })) as { status: string }
    assert.equal(cancelled.status, 'cancelled')
    await ctx.tools.invoke('job_cancel', { id: j2.id })
    // Wait for aborted subprocesses to settle; status must remain 'cancelled' (not overwritten to 'done').
    await new Promise((r) => setTimeout(r, 300))
    const c1 = (await ctx.tools.invoke('job_collect', { id: j1.id })) as { status: string }
    assert.equal(c1.status, 'cancelled')

    // TTL pruning removes expired finished jobs
    ctx.jobs.pruneFinished(Date.now() + 100)
    assert.deepEqual(ctx.jobs.list(), [])
  } finally {
    if (prevRun === undefined) delete process.env.BIU_JOBS_MAX_TENANT_RUNNING
    else process.env.BIU_JOBS_MAX_TENANT_RUNNING = prevRun
    if (prevRet === undefined) delete process.env.BIU_JOBS_MAX_TENANT_RETAINED
    else process.env.BIU_JOBS_MAX_TENANT_RETAINED = prevRet
    if (prevTtl === undefined) delete process.env.BIU_JOBS_HISTORY_TTL_MS
    else process.env.BIU_JOBS_HISTORY_TTL_MS = prevTtl
  }
})
