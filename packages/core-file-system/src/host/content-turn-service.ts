import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Service, type Context } from 'cordis'
import { dataHome } from '@biu/host-runtime/data-paths'
import { dataPath } from '@biu/host-storage/data-dir'
import { getSessionsPort, getSqlDriverPort } from '@biu/host-runtime/ports'
import { currentSessionId } from '@biu/host-sessions/scope'
import type { ContentEditSummary, ContentTurnStoreOpenOptions } from './content-turn-store.ts'
import { ContentTurnStore } from './content-turn-store.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

function sameText(left: string, right: string) {
  return left.replace(/\r\n/g, '\n') === right.replace(/\r\n/g, '\n')
}

export class ContentTurnService extends Service {
  store = new ContentTurnStore()
  private publishChains = new Map<string, Promise<void>>()

  constructor(ctx: Context) {
    super(ctx, 'contentTurns')
    const initialDriver = getSqlDriverPort(ctx)
    if (initialDriver) this.store.setSqlDriver(initialDriver)
    ctx.inject(['sqlDriver'], (inner) => {
      const next = getSqlDriverPort(inner)
      if (!next) return
      this.store.setSqlDriver(next)
      return () => {
        this.store.setSqlDriver(null)
      }
    })
    ctx.effect(() => () => {
      this.store.dispose()
    }, 'contentTurns.store-dispose')
  }

  open(target?: string | DatabaseSync, options?: ContentTurnStoreOpenOptions) {
    const driver = getSqlDriverPort(this.ctx)
    if (driver && typeof target !== 'object' && target !== ':memory:') {
      this.store.setSqlDriver(driver, options)
      return this
    }
    if (typeof target === 'string' && target !== ':memory:' && target.toLowerCase().endsWith('.json')) {
      const siblingSqlite = join(dirname(target), 'biu.sqlite')
      let shouldUseSqlite = existsSync(siblingSqlite)
      if (!shouldUseSqlite) {
        try {
          shouldUseSqlite = resolve(target) === resolve(dataPath(dataHome(), 'content-turns.json'))
        } catch {
          shouldUseSqlite = false
        }
      }
      if (shouldUseSqlite) {
        this.store.open(siblingSqlite, {
          ...options,
          legacyJsonPath: options?.legacyJsonPath ?? target,
        })
        return this
      }
    }
    this.store.open(target, options)
    return this
  }

  private scope() {
    const sessionId = String(currentSessionId() ?? '').trim()
    if (!sessionId) return null
    const turn = this.openTurn(sessionId)
    if (turn == null) return null
    return { sessionId, turn }
  }

  async recordEdit(path: string, before: string, after: string, title: string) {
    if (sameText(before, after)) return
    const scope = this.scope()
    if (!scope) return
    await this.store.recordAsync({ ...scope, path, title, before, after })
    await this.publishLatest(scope.sessionId, scope.turn)
  }

  async recordCreate(path: string, title: string, _record?: Record<string, unknown>) {
    const scope = this.scope()
    if (!scope) return
    await this.store.recordOpAsync(scope.sessionId, scope.turn, { op: 'create', path, title })
    await this.publishLatest(scope.sessionId, scope.turn)
  }

  async recordUpdate(path: string, title: string, _before?: Record<string, unknown>, _after?: Record<string, unknown>) {
    const scope = this.scope()
    if (!scope) return
    await this.store.recordOpAsync(scope.sessionId, scope.turn, { op: 'update', path, title })
    await this.publishLatest(scope.sessionId, scope.turn)
  }

  async recordDelete(path: string, title: string, _record?: Record<string, unknown>) {
    const scope = this.scope()
    if (!scope) return
    await this.store.recordOpAsync(scope.sessionId, scope.turn, { op: 'delete', path, title })
    await this.publishLatest(scope.sessionId, scope.turn)
  }

  summaries(sessionId: string, turn: number): ContentEditSummary[] {
    return this.store.summaries(sessionId, turn)
  }

  summariesAsync(sessionId: string, turn: number): Promise<ContentEditSummary[]> {
    return this.store.summariesAsync(sessionId, turn)
  }

  snapshot(sessionId: string, turn: number, path: string) {
    return this.store.snapshot(sessionId, turn, path)
  }

  snapshotAsync(sessionId: string, turn: number, path: string) {
    return this.store.snapshotAsync(sessionId, turn, path)
  }

  private openTurn(sessionId: string) {
    const events = getSessionsPort(this.ctx)?.peek?.(sessionId)?.events ?? []
    let turn: number | null = null
    for (const event of events) {
      if (event.type === 'turn/start' && typeof event.turn === 'number') turn = event.turn
      else if (event.type === 'turn/end') turn = null
    }
    return turn
  }

  private publishLatest(sessionId: string, turn: number) {
    const key = sessionId.trim() || '__default__'
    const prev = this.publishChains.get(key) ?? Promise.resolve()
    const next = prev.then(
      () => this.publish(sessionId, turn),
      () => this.publish(sessionId, turn),
    )
    const cleanup = next.then(
      () => {
        if (this.publishChains.get(key) === cleanup) this.publishChains.delete(key)
      },
      () => {
        if (this.publishChains.get(key) === cleanup) this.publishChains.delete(key)
      },
    )
    this.publishChains.set(key, cleanup)
    return next
  }

  private async publish(sessionId: string, turn: number) {
    const files = await this.store.summariesAsync(sessionId, turn)
    const sessions = getSessionsPort(this.ctx)
    if (!sessions?.append || !files.length) return
    try {
      await sessions.append(sessionId, { type: 'content/edits', turn, files })
    } catch {
      /* session 可能尚未登记 */
    }
  }
}

declare module 'cordis' {
  interface Context {
    contentTurns: ContentTurnService
  }
}
