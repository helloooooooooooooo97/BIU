import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cpus } from 'node:os'
import { Service, type Context } from 'cordis'
import { getLspEnvConfig } from '@biu/host-runtime'
import { currentTenantScope } from '@biu/host-runtime/data-paths'
import { getObservabilityPort, type ObservabilityPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import '@biu/host-runtime/tenant-state'

export const DEFAULT_LSP_RPC_TIMEOUT_MS = 15_000
const MAX_LSP_BUFFER_BYTES = 8 * 1024 * 1024
const MAX_LSP_PENDING_RPCS = 256
const MAX_LSP_STDERR_CHARS = 4000
const KILL_GRACE_MS = 1_500

const MAC_TASKPOLICY_BIN = '/usr/sbin/taskpolicy'
const USR_BIN_NICE = '/usr/bin/nice'
const BIN_NICE = '/bin/nice'

let cachedHasTaskpolicy: boolean | undefined
let cachedNiceBin: string | null | undefined

function hasTaskpolicyBinary(): boolean {
  if (cachedHasTaskpolicy === undefined) {
    cachedHasTaskpolicy = existsSync(MAC_TASKPOLICY_BIN)
  }
  return cachedHasTaskpolicy
}

function resolveNiceBinary(): string | null {
  if (cachedNiceBin === undefined) {
    if (existsSync(USR_BIN_NICE)) cachedNiceBin = USR_BIN_NICE
    else if (existsSync(BIN_NICE)) cachedNiceBin = BIN_NICE
    else cachedNiceBin = null
  }
  return cachedNiceBin
}

function sanitizeLspChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env }
  if (result.NODE_OPTIONS !== undefined) {
    const cleaned = result.NODE_OPTIONS.replace(/(?:^|\s)--preserve-symlinks(?=\s|$)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) result.NODE_OPTIONS = cleaned
    else delete result.NODE_OPTIONS
  }
  if (process.env.BIU_CHILD_CONCURRENCY_ENV === '0') {
    return result
  }
  const workers = String(Math.max(1, Math.min(2, Math.floor(Math.max(1, cpus().length) / 4))))
  result.UV_THREADPOOL_SIZE = '4'
  const defaults: Record<string, string> = {
    VITEST_MAX_WORKERS: workers,
    VITEST_MIN_THREADS: '1',
    VITEST_MAX_THREADS: workers,
    JEST_MAX_WORKERS: workers,
    RAYON_NUM_THREADS: workers,
    CARGO_BUILD_JOBS: workers,
    GOMAXPROCS: workers,
    MAKEFLAGS: `-j${workers}`,
    ESBUILD_WORKER_THREADS: workers,
    TURBO_CONCURRENCY: workers,
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
  }
  for (const [k, v] of Object.entries(defaults)) {
    result[k] ??= v
  }
  return result
}

function wrapLspArgvWithOsPriority(argv: readonly string[]): string[] {
  if (!argv.length || process.env.BIU_OS_PRIORITY_ISOLATION === '0') return [...argv]
  if (process.env.VITEST && process.env.BIU_OS_PRIORITY_ISOLATION !== '1') return [...argv]
  const head = argv[0] ?? ''
  if (head === MAC_TASKPOLICY_BIN || head === USR_BIN_NICE || head === BIN_NICE || head === 'nice') {
    return [...argv]
  }
  if (process.platform === 'darwin') {
    const hasTaskpolicy = hasTaskpolicyBinary()
    const niceBin = resolveNiceBinary()
    if (hasTaskpolicy && niceBin) {
      return [MAC_TASKPOLICY_BIN, '-c', 'utility', '--', niceBin, '-n', '8', '--', ...argv]
    }
    if (hasTaskpolicy) return [MAC_TASKPOLICY_BIN, '-c', 'utility', '--', ...argv]
    if (niceBin) return [niceBin, '-n', '8', '--', ...argv]
  } else if (process.platform === 'linux') {
    const niceBin = resolveNiceBinary()
    if (niceBin) return [niceBin, '-n', '10', '--', ...argv]
  }
  return [...argv]
}

function killLspProcessGroup(child: ChildProcessWithoutNullStreams, sig: NodeJS.Signals): void {
  const pid = child.pid
  if (pid == null) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {
      try {
        child.kill()
      } catch {
        /* already dead */
      }
    })
    return
  }
  try {
    process.kill(-pid, sig)
  } catch {
    try {
      child.kill(sig)
    } catch {
      /* already dead */
    }
  }
}

function lspRpcTimeoutMs(): number {
  return getLspEnvConfig().rpcTimeoutMs
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface LspSessionEntry {
  accountId: string
  workspaceId: string
  lsp: StdioLsp
}

class StdioLsp {
  private child?: ChildProcessWithoutNullStreams
  private buf = Buffer.alloc(0)
  private seq = 0
  private pending = new Map<number, PendingRpc>()
  private stderrTail = ''
  ready = false

  get pendingCount(): number {
    return this.pending.size
  }

  get isAlive(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null && this.child.signalCode === null)
  }

  async start(command: string, args: string[]) {
    this.stop('lsp restarted')
    const spawnArgv = wrapLspArgvWithOsPriority([command, ...args])
    const env = sanitizeLspChildEnv(process.env)
    const child = spawn(spawnArgv[0]!, spawnArgv.slice(1), {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    this.child = child
    this.stderrTail = ''
    this.buf = Buffer.alloc(0)

    child.stdin.on('error', () => {
      // Prevent unhandled EPIPE when child exits before stdin write finishes.
    })
    child.stderr.on('data', (chunk: Buffer) => {
      // Always drain stderr so noisy LSP servers cannot deadlock on a full pipe buffer.
      this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-MAX_LSP_STDERR_CHARS)
    })
    child.stdout.on('data', (chunk) => {
      if (this.child !== child) return
      this.push(chunk as Buffer)
    })
    child.on('error', (error) => {
      if (this.child !== child) return
      this.handleChildTerminated(child, `lsp process error: ${error.message}`)
    })
    child.on('close', (code, signal) => {
      if (this.child !== child) return
      const suffix = this.stderrTail.trim() ? ` (${this.stderrTail.trim().slice(-200)})` : ''
      this.handleChildTerminated(
        child,
        `lsp process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${suffix}`,
      )
    })

    try {
      await this.rpc('initialize', {
        processId: process.pid,
        rootUri: null,
        capabilities: {},
      })
      if (this.child !== child || child.killed || child.stdin.destroyed) {
        throw new Error('lsp exited during initialization')
      }
      child.stdin.write(frame({ jsonrpc: '2.0', method: 'initialized', params: {} }), () => {
        // Handled by stdin error listener / close handler.
      })
      this.ready = true
    } catch (error) {
      if (this.child === child) {
        this.stop(error instanceof Error ? error.message : String(error))
      }
      throw error
    }
  }

  async hover(uri: string, line: number, character: number) {
    if (!this.ready || !this.child) return { contents: [{ value: 'lsp not started' }] }
    return this.rpc('textDocument/hover', { textDocument: { uri }, position: { line, character } })
  }

  stop(reason = 'lsp stopped') {
    const child = this.child
    this.child = undefined
    this.ready = false
    this.buf = Buffer.alloc(0)
    this.rejectAllPending(new Error(reason))
    if (!child) return
    try {
      child.stdout.destroy()
      child.stderr.destroy()
      child.stdin.destroy()
    } catch {
      /* ignore */
    }
    if (child.exitCode === null && child.signalCode === null && !child.killed) {
      killLspProcessGroup(child, 'SIGTERM')
      const forceKill = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          killLspProcessGroup(child, 'SIGKILL')
        }
      }, KILL_GRACE_MS)
      forceKill.unref?.()
    }
  }

  private handleChildTerminated(child: ChildProcessWithoutNullStreams, reason: string) {
    if (this.child !== child) return
    this.child = undefined
    this.ready = false
    this.buf = Buffer.alloc(0)
    this.rejectAllPending(new Error(reason))
  }

  private rejectAllPending(error: Error) {
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  private rpc(method: string, params: unknown) {
    const child = this.child
    if (!child || child.killed || child.stdin.destroyed) {
      return Promise.reject(new Error('lsp not started'))
    }
    if (this.pending.size >= MAX_LSP_PENDING_RPCS) {
      return Promise.reject(new Error(`lsp pending rpc limit exceeded (max ${MAX_LSP_PENDING_RPCS})`))
    }
    const id = ++this.seq
    const timeoutMs = lspRpcTimeoutMs()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.reject(new Error(`lsp rpc timeout: ${method} (${timeoutMs}ms)`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      child.stdin.write(frame({ jsonrpc: '2.0', id, method, params }), (error) => {
        if (!error) return
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.reject(error)
      })
    })
  }

  private push(chunk: Buffer) {
    if (this.buf.length + chunk.length > MAX_LSP_BUFFER_BYTES) {
      this.stop(`lsp stdout buffer exceeded ${MAX_LSP_BUFFER_BYTES} bytes`)
      return
    }
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk])
    while (true) {
      const headerEnd = this.buf.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const header = this.buf.subarray(0, headerEnd).toString('utf8')
      const match = header.match(/Content-Length:\s*(\d+)/i)
      if (!match) {
        // Discard malformed header segment instead of stalling the stream forever.
        this.buf = this.buf.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      if (!Number.isSafeInteger(length) || length < 0 || length > MAX_LSP_BUFFER_BYTES) {
        this.stop(`lsp invalid Content-Length: ${match[1]}`)
        return
      }
      const start = headerEnd + 4
      if (this.buf.length < start + length) return
      const body = this.buf.subarray(start, start + length).toString('utf8')
      this.buf = this.buf.subarray(start + length)
      let parsed: { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } }
      try {
        parsed = JSON.parse(body) as typeof parsed
      } catch {
        // Ignore malformed JSON frame rather than crashing the host process.
        continue
      }
      if (typeof parsed.id === 'number') {
        const entry = this.pending.get(parsed.id)
        if (!entry) continue
        this.pending.delete(parsed.id)
        clearTimeout(entry.timer)
        if (parsed.error && typeof parsed.error === 'object') {
          const msg =
            typeof parsed.error.message === 'string' && parsed.error.message
              ? parsed.error.message
              : `lsp rpc error (code=${String(parsed.error.code ?? 'unknown')})`
          entry.reject(new Error(msg))
        } else {
          entry.resolve(parsed.result)
        }
      }
    }
  }
}

function frame(value: unknown) {
  const payload = JSON.stringify(value)
  return `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`
}

export class LspService extends Service {
  private sessions = new Map<string, LspSessionEntry>()

  constructor(ctx: Context) {
    super(ctx, 'lsp')
    ctx.effect(() => {
      const disposeMatching = (predicate: (entry: LspSessionEntry) => boolean, reason: string) => {
        for (const [key, entry] of [...this.sessions]) {
          if (!predicate(entry)) continue
          this.sessions.delete(key)
          entry.lsp.stop(reason)
        }
      }
      const offRevoked = ctx.on('tenant/revoked', (payload) => {
        disposeMatching(
          (entry) =>
            entry.accountId === payload.accountId &&
            (!payload.workspaceId || entry.workspaceId === payload.workspaceId),
          'lsp stopped: tenant revoked',
        )
      })
      const offDeleted = ctx.on('workspace/deleted', (payload) => {
        disposeMatching((entry) => entry.workspaceId === payload.workspaceId, 'lsp stopped: workspace deleted')
      })
      return () => {
        offRevoked()
        offDeleted()
        disposeMatching(() => true, 'lsp service disposed')
      }
    }, 'lsp.lifecycle')

    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      detachObs = obs.registerGauge('lsp', () => this.getGaugeStats())
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'lsp.observability')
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

  getGaugeStats(): { sessions: number; activeProcesses: number; pendingRpc: number } {
    let activeProcesses = 0
    let pendingRpc = 0
    for (const entry of this.sessions.values()) {
      if (entry.lsp.isAlive) activeProcesses += 1
      pendingRpc += entry.lsp.pendingCount
    }
    return { sessions: this.sessions.size, activeProcesses, pendingRpc }
  }

  private sessionForCurrentTenant() {
    const scope = currentTenantScope()
    let entry = this.sessions.get(scope.key)
    if (!entry) {
      entry = {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        lsp: new StdioLsp(),
      }
      this.sessions.set(scope.key, entry)
    }
    return entry.lsp
  }

  start(command: string, args: string[] = []) {
    if (!getRuntimePolicy().allowHostProcess) {
      throw new Error('lsp_start is disabled in cloud runtime')
    }
    return this.sessionForCurrentTenant().start(command, args)
  }

  stop() {
    const { key } = currentTenantScope()
    const entry = this.sessions.get(key)
    if (!entry) return
    this.sessions.delete(key)
    entry.lsp.stop('lsp stopped')
  }

  async hover(path: string, line: number, character: number) {
    const uri = `file://${this.ctx.fs.resolve(path)}`
    const session = this.sessions.get(currentTenantScope().key)?.lsp
    if (!session?.ready) {
      const text = await this.ctx.fs.read(path)
      const lines = text.split('\n')
      return { contents: [{ value: lines[line] ?? '' }], fallback: true }
    }
    return session.hover(uri, line, character)
  }
}

export const name = 'lsp'
export const inject = ['fs', 'tools']

export function apply(ctx: Context) {
  const lsp = new LspService(ctx)
  ctx.tools.register({
    name: 'lsp_start',
    description: '启动 LSP 进程',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' }, args: { type: 'array', items: { type: 'string' } } },
      required: ['command'],
    },
    execute: (args) => lsp.start(String(args.command), Array.isArray(args.args) ? args.args.map(String) : []),
  })
  ctx.tools.register({
    name: 'lsp_hover',
    description: '查询工作区文件某位置的 hover；未启动 LSP 时回退到该行文本',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        line: { type: 'number' },
        character: { type: 'number' },
      },
      required: ['path'],
    },
    execute: (args) => lsp.hover(String(args.path), Number(args.line ?? 0), Number(args.character ?? 0)),
  })
}
