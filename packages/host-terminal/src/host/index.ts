import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { Service, type Context } from 'cordis'
import { posixShellBin } from '@biu/host-subprocess'
import { currentTenantScope } from '@biu/host-plugin-loader/data-dir'
import '@biu/host-plugin-loader/tenant-state'

interface Term {
  id: string
  /** 可选命名代理：同名复用同一个 shell（页面终端和 agent 共用一条就靠它） */
  name: string
  tenantKey: string
  accountId: string
  workspaceId: string
  child: ChildProcessWithoutNullStreams
  buffer: string
  cwd: string
  startedAt: number
  /** 每次 output 自增；订阅方靠它排序、判断是否需要重新同步 */
  seq: number
  bytes: number
}

export interface TerminalInfo {
  id: string
  name: string
  cwd: string
  pid: number | undefined
  startedAt: number
  seq: number
  bytes: number
  alive: boolean
}

/** 输出事件：订阅方（如页面终端插件）用它做实时回显。 */
export interface TerminalOutputEvent {
  id: string
  name: string
  seq: number
  chunk: string
  accountId?: string
  workspaceId?: string
}

export interface TerminalExitEvent {
  id: string
  name: string
  code: number | null
  accountId?: string
  workspaceId?: string
}

declare module 'cordis' {
  interface Events {
    'internal/terminal/output'(payload: TerminalOutputEvent): void
    'internal/terminal/exit'(payload: TerminalExitEvent): void
  }
}

function info(term: Term): TerminalInfo {
  return {
    id: term.id,
    name: term.name,
    cwd: term.cwd,
    pid: term.child.pid,
    startedAt: term.startedAt,
    seq: term.seq,
    bytes: term.bytes,
    alive: term.child.exitCode == null && !term.child.killed,
  }
}

export class TerminalService extends Service {
  private terms = new Map<string, Term>()
  private byName = new Map<string, string>()

  constructor(ctx: Context) {
    super(ctx, 'terminals')
    ctx.effect(() => {
      const disposeMatching = (predicate: (term: Term) => boolean) => {
        for (const [id, term] of [...this.terms]) {
          if (!predicate(term)) continue
          this.terms.delete(id)
          if (term.name) this.byName.delete(this.nameKey(term.tenantKey, term.name))
          try {
            term.child.kill('SIGTERM')
          } catch {
            /* already dead */
          }
        }
      }
      const offRevoked = ctx.on('tenant/revoked', (payload) => {
        disposeMatching(
          (term) =>
            term.accountId === payload.accountId &&
            (!payload.workspaceId || term.workspaceId === payload.workspaceId),
        )
      })
      const offDeleted = ctx.on('workspace/deleted', (payload) => {
        disposeMatching((term) => term.workspaceId === payload.workspaceId)
      })
      return () => {
        offRevoked()
        offDeleted()
        disposeMatching(() => true)
      }
    }, 'terminals.tenant-lifecycle')
  }

  private nameKey(tenantKey: string, name: string) {
    return `${tenantKey}\0${name}`
  }

  private ownedTerm(id: string): Term | undefined {
    const term = this.terms.get(id)
    if (!term || term.tenantKey !== currentTenantScope().key) return undefined
    return term
  }

  /** name 传了就复用同租户同名代理；没传就是一条匿名代理。 */
  open(name = '') {
    const { accountId, workspaceId, key: tenantKey } = currentTenantScope()
    const wanted = name.trim()
    if (wanted) {
      const existing = this.byName.get(this.nameKey(tenantKey, wanted))
      const term = existing ? this.terms.get(existing) : undefined
      if (term && term.tenantKey === tenantKey) return { id: term.id, name: term.name, reused: true }
    }
    const tenantTerms = [...this.terms.values()].filter((t) => t.tenantKey === tenantKey)
    if (tenantTerms.length >= 16) {
      throw new Error('too many open terminals for current workspace (max 16)')
    }
    const id = crypto.randomUUID().slice(0, 8)
    const sh = posixShellBin()
    const wrapped = this.ctx.sandbox.wrap({ argv: [sh] })
    const child = spawn(wrapped.argv[0]!, wrapped.argv.slice(1), {
      cwd: wrapped.cwd,
      env: wrapped.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const term: Term = {
      id,
      name: wanted,
      tenantKey,
      accountId,
      workspaceId,
      child,
      buffer: '',
      cwd: wrapped.cwd,
      startedAt: Date.now(),
      seq: 0,
      bytes: 0,
    }
    const append = (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      term.seq += 1
      term.bytes += text.length
      term.buffer += text
      if (term.buffer.length > 32_000) term.buffer = term.buffer.slice(-16_000)
      // internal/ 前缀：绕开 hub 的 dispatch 日志与 WS 广播链（终端输出是高频流）
      this.ctx.emit('internal/terminal/output', {
        id: term.id,
        name: term.name,
        seq: term.seq,
        chunk: text,
        ...(term.accountId ? { accountId: term.accountId } : {}),
        ...(term.workspaceId ? { workspaceId: term.workspaceId } : {}),
      } satisfies TerminalOutputEvent)
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.on('error', (error) => {
      const living = this.terms.get(id)
      if (!living) return
      living.buffer += `\n[terminal spawn error: ${error.message}]\n`
      this.terms.delete(id)
      if (living.name) this.byName.delete(this.nameKey(living.tenantKey, living.name))
    })
    child.on('close', (code) => {
      const living = this.terms.get(id)
      if (!living) return
      this.ctx.emit('internal/terminal/exit', {
        id,
        name: living.name,
        code,
        ...(living.accountId ? { accountId: living.accountId } : {}),
        ...(living.workspaceId ? { workspaceId: living.workspaceId } : {}),
      } satisfies TerminalExitEvent)
      this.terms.delete(id)
      if (living.name) this.byName.delete(this.nameKey(living.tenantKey, living.name))
    })
    this.terms.set(id, term)
    if (wanted) this.byName.set(this.nameKey(tenantKey, wanted), id)
    return { id, name: wanted, reused: false }
  }

  write(id: string, data: string) {
    const term = this.ownedTerm(id)
    if (!term) throw new Error(`unknown terminal: ${id}`)
    term.child.stdin.write(data)
    return { id, ok: true }
  }

  /** since 给了就只回增量（配合 seq）；没给回整段缓冲。 */
  read(id: string, since?: number) {
    const term = this.ownedTerm(id)
    if (!term) throw new Error(`unknown terminal: ${id}`)
    const pending = since != null && since >= term.seq
    return {
      id,
      name: term.name,
      seq: term.seq,
      output: pending ? '' : term.buffer,
      cwd: term.cwd,
      alive: term.child.exitCode == null && !term.child.killed,
    }
  }

  list() {
    const { key: tenantKey } = currentTenantScope()
    return {
      terms: [...this.terms.values()].filter((term) => term.tenantKey === tenantKey).map(info),
    }
  }

  /** 查一条代理：页面按块 id 命名，agent 用同一个名字就能接上（仅限当前租户）。 */
  get(idOrName: string) {
    const direct = this.ownedTerm(idOrName)
    if (direct) return info(direct)
    const { key: tenantKey } = currentTenantScope()
    const named = this.byName.get(this.nameKey(tenantKey, idOrName.trim()))
    const term = named ? this.ownedTerm(named) : undefined
    return term ? info(term) : null
  }

  close(id: string) {
    const term = this.ownedTerm(id)
    if (!term) throw new Error(`unknown terminal: ${id}`)
    term.child.kill('SIGTERM')
    this.terms.delete(id)
    if (term.name) this.byName.delete(this.nameKey(term.tenantKey, term.name))
    return { id, closed: true }
  }
}

export const name = 'terminal'
export const inject = ['sandbox', 'tools']

export function apply(ctx: Context) {
  const terminals = new TerminalService(ctx)
  ctx.tools.register({
    name: 'terminal_open',
    description:
      '打开持久 shell。可选 name：同名代理直接复用（页面终端就是按块 id 命名的），不传则新开一条匿名代理。',
    parameters: { type: 'object', properties: { name: { type: 'string' } } },
    execute: (args) => terminals.open(args.name == null ? '' : String(args.name)),
  })
  ctx.tools.register({
    name: 'terminal_write',
    description: '向持久 shell 写入（记得命令末尾带换行）',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' }, data: { type: 'string' } },
      required: ['id', 'data'],
    },
    execute: (args) => terminals.write(String(args.id), String(args.data)),
  })
  ctx.tools.register({
    name: 'terminal_read',
    description: '读取持久 shell 缓冲（尾部 16KB 滚动窗口）',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' }, since: { type: 'number', description: '上次拿到的 seq，只取更新的部分' } },
      required: ['id'],
    },
    execute: (args) =>
      terminals.read(String(args.id), typeof args.since === 'number' ? args.since : undefined),
  })
  ctx.tools.register({
    name: 'terminal_list',
    description: '列出当前活着的 shell 代理（id / 名字 / cwd / pid）',
    parameters: { type: 'object', properties: {} },
    execute: () => terminals.list(),
  })
  ctx.tools.register({
    name: 'terminal_close',
    description: '关闭持久 shell',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    execute: (args) => terminals.close(String(args.id)),
  })
}
