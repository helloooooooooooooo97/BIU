import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import * as tools from '@biu/host-tools'
import * as fs from '@biu/host-exec/fs'
import * as sandbox from '@biu/host-exec/sandbox'
import * as subprocess from '@biu/host-exec/subprocess'
import * as shell from './shell.ts'
import * as jobs from '@biu/host-exec/jobs'
import { runWithAgent } from '@biu/host-sessions/scope'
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
    const result = await runWithAgent('sess-shot', () =>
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
    const result = await runWithAgent('sess-silent', () =>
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

test('bash routes ingested session images through mounted BlobStorePort without local artifact leaks', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cordis-sh-blob-'))
  const prev = process.cwd()
  process.chdir(base)
  try {
    const { ctx, workspace } = await runtime(join(base, 'ws'))
    const puts: Array<{ key: string; data: Buffer; contentType?: string; rootDir?: string }> = []
    class MemoryBlob extends Service implements BlobStorePort {
      readonly driver = 'memory-test'
      constructor(c: Context) {
        super(c, 'blob')
      }
      async put(key: string, data: Buffer | Uint8Array | string, opts?: { contentType?: string; rootDir?: string }) {
        const buf = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
        puts.push({ key, data: buf, contentType: opts?.contentType, rootDir: opts?.rootDir })
        return { key, size: buf.byteLength, contentType: opts?.contentType }
      }
      async get() { return null }
      async head() { return null }
      async delete() { return false }
      async list() { return [] }
      async putCas() { return { hash: '', name: '', size: 0 } }
      async getCas() { return null }
      signAssetTicket() { return { uid: '', ws: '', exp: 0, sig: '' } }
      verifyAssetTicket() { return null }
      resolveDownloadUrl(name: string) { return name }
    }
    new MemoryBlob(ctx)

    await mkdir(workspace, { recursive: true })
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    await writeFile(join(workspace, 'blob-shot.png'), png)
    const result = await runWithAgent('sess-blob', () =>
      ctx.tools.invoke('bash', { command: 'printf "%s\\n" blob-shot.png' }),
    )
    const bash = result as {
      code: number | null
      artifacts?: Array<{ name: string; url: string; mime: string }>
    }
    assert.equal(bash.code, 0)
    assert.equal(bash.artifacts?.length, 1)
    assert.equal(bash.artifacts?.[0]?.name, 'blob-shot.png')
    assert.equal(puts.length, 1)
    assert.equal(puts[0]?.key, 'blob-shot.png')
    assert.equal(puts[0]?.contentType, 'image/png')
    assert.deepEqual(puts[0]?.data, png)
    // Local disk artifact directory must remain untouched when BlobStorePort is mounted.
    const onDisk = await readArtifactFile('sess-blob', 'blob-shot.png', base)
    assert.equal(onDisk, null)
  } finally {
    process.chdir(prev)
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

test('bash and job_start descriptions clarify workspace root and argv array vs command string', async () => {
  const { ctx } = await runtime()
  const schemas = new Map(ctx.tools.schemas().map((s) => [s.function.name, s.function]))

  const bash = schemas.get('bash')
  assert.ok(bash)
  assert.match(bash.description, /\.workspace/)
  assert.match(bash.description, /而非宿主 git 仓库根目录/)
  const bashProps = bash.parameters.properties as Record<string, { description?: string }>
  assert.match(bashProps.cwd?.description ?? '', /\.workspace/)
  assert.match(bashProps.cwd?.description ?? '', /不是宿主 git 仓库根目录/)

  const jobStart = schemas.get('job_start')
  assert.ok(jobStart)
  assert.match(jobStart.description, /bash/)
  assert.match(jobStart.description, /command/)
  assert.match(jobStart.description, /argv/)
  assert.match(jobStart.description, /\["/)
  const jobProps = jobStart.parameters.properties as Record<string, { description?: string }>
  assert.match(jobProps.argv?.description ?? '', /\["/)
  assert.match(jobProps.argv?.description ?? '', /command/)

  await assert.rejects(
    () => ctx.tools.invoke('job_start', { command: 'echo hi' }),
    /missing required argument "argv" for job_start/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('job_start', { argv: [] }),
    /argv must be a non-empty string array.*command string/,
  )
})
